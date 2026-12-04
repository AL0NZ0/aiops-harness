import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { AlertCoordinator } from '../src/alert-coordination.ts'
import { AuthService } from '../src/auth.ts'
import { publishAuthInvalidation, subscribeAuthInvalidation } from '../src/auth-redis.ts'
import { MemoryAuthStore } from '../src/auth-store.ts'
import { PlatformError } from '../src/errors.ts'
import { counterValue, resetCounters } from '../src/metrics.ts'
import { redisConfig, RedisCoordinator } from '../src/redis.ts'
import { RedisBackedLimiter } from '../src/rate-limit.ts'

const TEST_REDIS_URL = process.env.AIOPS_TEST_REDIS_URL

test('Redis 配置：未设置 URL 时不启用，前缀自动补冒号', () => {
  assert.equal(redisConfig({}), undefined)
  const config = redisConfig({
    AIOPS_REDIS_URL: 'redis://127.0.0.1:6379/0',
    AIOPS_REDIS_PREFIX: 'custom',
    AIOPS_REDIS_REQUIRED: '1',
  })
  assert.equal(config?.prefix, 'custom:')
  assert.equal(config?.required, true)
  assert.equal(redisConfig({ AIOPS_REDIS_URL: 'redis://x', AIOPS_REDIS_PREFIX: 'aiops:' })?.prefix, 'aiops:')
  // 编排只给 host/密码时也能拼出 URL，密码要 URL 编码。
  const built = redisConfig({ AIOPS_REDIS_HOST: 'redis', AIOPS_REDIS_PASSWORD: 'p@ss:word', AIOPS_REDIS_DB: '2' })
  assert.equal(built?.url, 'redis://:p%40ss%3Aword@redis:6379/2')
})

test('Redis Sentinel 配置：优先于单实例地址，解析主机端口和密码', () => {
  const config = redisConfig({
    AIOPS_REDIS_SENTINELS: '10.0.0.1:26379, [2001:db8::1]:26380',
    AIOPS_REDIS_SENTINEL_NAME: 'aiops-master',
    AIOPS_REDIS_SENTINEL_PASSWORD: 'sentinel-pass',
    AIOPS_REDIS_PASSWORD: 'master-pass',
    AIOPS_REDIS_DB: '3',
    // 同时存在时按高可用拓扑处理，忽略单实例 URL。
    AIOPS_REDIS_URL: 'redis://ignored:6379/0',
  })
  assert.equal(config?.url, undefined)
  assert.deepEqual(config?.sentinels, [
    { host: '10.0.0.1', port: 26379 },
    { host: '2001:db8::1', port: 26380 },
  ])
  assert.equal(config?.sentinelName, 'aiops-master')
  assert.equal(config?.sentinelPassword, 'sentinel-pass')
  assert.equal(config?.password, 'master-pass')
  assert.equal(config?.db, 3)
  // 默认 master 名和库号。
  const defaults = redisConfig({ AIOPS_REDIS_SENTINELS: '127.0.0.1:26379' })
  assert.equal(defaults?.sentinelName, 'mymaster')
  assert.equal(defaults?.db, 0)
  assert.equal(defaults?.password, undefined)
  // 只配置单实例时行为不变。
  assert.equal(redisConfig({ AIOPS_REDIS_HOST: 'redis' })?.sentinels, undefined)
  assert.throws(() => redisConfig({ AIOPS_REDIS_SENTINELS: 'bad' }), /格式不正确/)
  assert.throws(() => redisConfig({ AIOPS_REDIS_SENTINELS: 'host:99999' }), /格式不正确/)
})

test('未配置 Redis 时限流使用进程内固定窗口', async () => {
  resetCounters()
  const limiter = new RedisBackedLimiter(10_000)
  assert.equal((await limiter.check('local', 2)).allowed, true)
  assert.equal((await limiter.check('local', 2)).allowed, true)
  assert.equal((await limiter.check('local', 2)).allowed, false)
  assert.equal(counterValue('aiops_redis_fallback_total', { feature: 'rate_limit' }), 0)
})

test('Redis 连不上且非强制时启动不失败，限流退回本机', async () => {
  resetCounters()
  const redis = new RedisCoordinator({
    url: 'redis://127.0.0.1:1/0',
    prefix: 'aiops-test:',
    required: false,
    connectTimeoutMs: 100,
    commandTimeoutMs: 100,
  })
  try {
    assert.equal(await redis.connect(), false)
    assert.equal(redis.isReady(), false)
    const limiter = new RedisBackedLimiter(10_000, redis)
    assert.equal((await limiter.check('down', 1)).allowed, true)
    assert.equal((await limiter.check('down', 1)).allowed, false)
    assert.ok(counterValue('aiops_redis_fallback_total', { feature: 'rate_limit' }) >= 2)
  } finally {
    await redis.close()
  }
})

test('真实 Redis：多副本共享限流、pub/sub 和会话吊销广播', { skip: TEST_REDIS_URL ? false : '未设置 AIOPS_TEST_REDIS_URL' }, async () => {
  const url = TEST_REDIS_URL
  if (!url) return
  resetCounters()
  const prefix = `aiops-test:${randomUUID().slice(0, 8)}:`
  const base = {
    url,
    prefix,
    required: true,
    connectTimeoutMs: 1_000,
    commandTimeoutMs: 1_000,
  }
  const a = new RedisCoordinator(base)
  const b = new RedisCoordinator(base)
  try {
    assert.equal(await a.connect(), true)
    assert.equal(await b.connect(), true)
    assert.equal(await a.ping(), true)

    // 两个副本共用同一个固定窗口计数：合计超过上限就被拒绝。
    const limiterA = new RedisBackedLimiter(5_000, a)
    const limiterB = new RedisBackedLimiter(5_000, b)
    const key = `shared-${randomUUID()}`
    assert.equal((await limiterA.check(key, 2)).allowed, true)
    assert.equal((await limiterB.check(key, 2)).allowed, true)
    const blocked = await limiterA.check(key, 2)
    assert.equal(blocked.allowed, false)
    assert.ok(blocked.retryAfterSec >= 1)
    assert.equal(counterValue('aiops_redis_fallback_total', { feature: 'rate_limit' }), 0)

    // 广播：发布端和订阅端是两个连接，消息能跨副本到达。
    const received: string[] = []
    await b.subscribe('test:channel', (message) => received.push(message))
    await a.publish('test:channel', 'hello')
    await waitFor(async () => received.length > 0, 2_000)
    assert.deepEqual(received, ['hello'])

    // 会话吊销：A 退出后广播，B 不能继续用进程内缓存放行旧会话。
    const store = new MemoryAuthStore()
    const serviceA = new AuthService(store, {
      sessionCacheMs: 60_000,
      onInvalidate: (change) => publishAuthInvalidation(a, change),
    })
    const serviceB = new AuthService(store, { sessionCacheMs: 60_000 })
    await subscribeAuthInvalidation(serviceB, b)
    await serviceA.createUser({
      username: 'revoked-user',
      displayName: 'Revoked User',
      password: 'correct horse battery staple',
      roles: ['operator'],
    })
    const login = await serviceA.login('revoked-user', 'correct horse battery staple')
    assert.ok(await serviceB.verifySession(login.token))
    await serviceA.logout(login.token)
    await waitFor(async () => (await serviceB.verifySession(login.token)) === undefined, 2_000)
    assert.equal(await serviceB.verifySession(login.token), undefined)
  } finally {
    await a.close()
    await b.close()
  }
})


test('未配置 Redis 时告警协调用进程内实现', async () => {
  const coordinator = new AlertCoordinator(undefined)
  for (let index = 0; index < 60; index += 1) await coordinator.assertRate('source-a')
  await assert.rejects(() => coordinator.assertRate('source-a'), (error) => error instanceof PlatformError && error.status === 429)

  assert.equal(await coordinator.isDuplicate('source-a|fp-1', 60_000), false)
  assert.equal(await coordinator.isDuplicate('source-a|fp-1', 60_000), true)
  await coordinator.forget('source-a|fp-1')
  assert.equal(await coordinator.isDuplicate('source-a|fp-1', 60_000), false)
  // 冷却配置为 0 表示不去重。
  assert.equal(await coordinator.isDuplicate('source-a|fp-1', 0), false)
  assert.equal(await coordinator.isDuplicate('source-a|fp-1', 0), false)

  const first = await coordinator.reserve(2)
  const second = await coordinator.reserve(2)
  assert.ok(first && second)
  assert.equal(await coordinator.reserve(2), undefined)
  await coordinator.commit(first!, 'task-local-1')
  await coordinator.commit(second!, 'task-local-2')
  await coordinator.release('task-local-1')
  assert.ok(await coordinator.reserve(2))
  await coordinator.release('task-local-2')
  await coordinator.release('task-local-1')
})

test('Redis 强制模式不可用时告警直接拒绝，不各自放行', async () => {
  const redis = new RedisCoordinator({
    url: 'redis://127.0.0.1:1/0',
    prefix: 'aiops-test:',
    required: true,
    connectTimeoutMs: 100,
    commandTimeoutMs: 100,
  })
  try {
    assert.equal(await redis.connect(), false)
    const coordinator = new AlertCoordinator(redis)
    await assert.rejects(
      () => coordinator.assertRate('source-a'),
      (error) => error instanceof PlatformError && error.status === 503,
    )
  } finally {
    await redis.close()
  }
})

test('真实 Redis：告警去重、频率和并发槽跨副本共享', { skip: TEST_REDIS_URL ? false : '未设置 AIOPS_TEST_REDIS_URL' }, async () => {
  const url = TEST_REDIS_URL
  if (!url) return
  const prefix = `aiops-test:${randomUUID().slice(0, 8)}:`
  const config = { url, prefix, required: true, connectTimeoutMs: 1_000, commandTimeoutMs: 1_000 }
  const a = new RedisCoordinator(config)
  const b = new RedisCoordinator(config)
  await a.connect()
  await b.connect()
  try {
    const coordA = new AlertCoordinator(a)
    const coordB = new AlertCoordinator(b)
    const source = `src-${randomUUID()}`
    const fingerprint = `${source}|fp-${randomUUID()}`

    assert.equal(await coordA.isDuplicate(fingerprint, 60_000), false)
    assert.equal(await coordB.isDuplicate(fingerprint, 60_000), true)
    await coordA.forget(fingerprint)
    assert.equal(await coordB.isDuplicate(fingerprint, 60_000), false)

    // 频率窗口跨副本共用：A 打满 60 次，B 的下一次立即 429。
    for (let index = 0; index < 60; index += 1) await coordA.assertRate(source)
    await assert.rejects(
      () => coordB.assertRate(source),
      (error) => error instanceof PlatformError && error.status === 429,
    )

    // 并发槽：两个副本共用同一份 ZSET，容量 2。
    const reserveA = await coordA.reserve(2)
    const reserveB = await coordB.reserve(2)
    assert.ok(reserveA && reserveB)
    assert.equal(await coordA.reserve(2), undefined)
    await coordA.commit(reserveA!, 'task-cross-1')
    await coordB.commit(reserveB!, 'task-cross-2')
    // 另一个副本按任务号释放后立刻能再抢到。
    await coordB.release('task-cross-1')
    const reserveC = await coordA.reserve(2)
    assert.ok(reserveC)
    await coordA.release(reserveC!)
    await coordA.release('task-cross-2')
  } finally {
    await a.close()
    await b.close()
  }
})

async function waitFor(check: () => Promise<boolean>, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}