import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from '../src/http.ts'
import { cacheKey, isCacheableGetPath, ResponseCache, responseCacheTtl } from '../src/http-cache.ts'
import { resetCounters } from '../src/metrics.ts'
import type { Platform } from '../src/platform.ts'

test('短缓存按 TTL 过期，并清理指定账号的条目', () => {
  let now = 1_000
  const cache = new ResponseCache(2_000, 10, () => now)
  const alice = cacheKey('alice', '/api/tasks', '?limit=20')
  const bob = cacheKey('bob', '/api/tasks', '?limit=20')
  cache.set(alice, '{"tasks":[]}', '"etag-a"')
  now += 500
  cache.set(bob, '{"tasks":[]}', '"etag-b"')
  assert.deepEqual(cache.get(alice), { body: '{"tasks":[]}', etag: '"etag-a"' })

  now = 3_000
  assert.equal(cache.get(alice), undefined)
  assert.ok(cache.get(bob), '两个账号的过期时间互不影响')
  now = 3_500
  assert.equal(cache.get(bob), undefined)

  cache.clearActor('bob')
  assert.equal(cache.get(bob), undefined)
  assert.equal(cache.size, 0)
})

test('短缓存有容量上限，超过后淘汰最旧条目', () => {
  const cache = new ResponseCache(10_000, 2)
  cache.set('a\n/api/tasks', 'a', '"a"')
  cache.set('b\n/api/tasks', 'b', '"b"')
  cache.get('a\n/api/tasks')
  cache.set('c\n/api/tasks', 'c', '"c"')
  assert.equal(cache.size, 2)
  assert.equal(cache.get('b\n/api/tasks'), undefined)
  assert.ok(cache.get('a\n/api/tasks'))
  assert.ok(cache.get('c\n/api/tasks'))
})

test('缓存开关和可缓存路径只覆盖列表接口', () => {
  assert.equal(responseCacheTtl(undefined), 0)
  assert.equal(responseCacheTtl(''), 0)
  assert.equal(responseCacheTtl('0'), 0)
  assert.equal(responseCacheTtl('2000'), 2_000)
  assert.equal(responseCacheTtl('10'), 100)
  assert.equal(responseCacheTtl('90000'), 60_000)
  assert.ok(isCacheableGetPath('/api/tasks'))
  assert.ok(isCacheableGetPath('/api/approvals'))
  assert.ok(isCacheableGetPath('/api/overview'))
  assert.equal(isCacheableGetPath('/api/tasks/t1'), false)
  assert.equal(isCacheableGetPath('/api/assets'), false)
})

test('开启缓存后命中不重复查库，ETag 一致返回 304，不同账号隔离', async () => {
  const previous = process.env.AIOPS_HTTP_CACHE_MS
  process.env.AIOPS_HTTP_CACHE_MS = '2000'
  resetCounters()
  let calls = 0
  const platform = {
    listTasksPage: async () => {
      calls += 1
      return { tasks: [], total: 0 }
    },
  } as unknown as Platform
  const server = createServer(platform, { internalToken: 'test-token' })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  try {
    const first = await fetch(`${base}/api/tasks?limit=20`, { headers: { 'x-actor-id': 'alice' } })
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')
    assert.ok(etag)
    assert.equal(calls, 1)

    const second = await fetch(`${base}/api/tasks?limit=20`, { headers: { 'x-actor-id': 'alice' } })
    assert.equal(second.status, 200)
    assert.equal(second.headers.get('etag'), etag)
    assert.equal(calls, 1, '第二次命中缓存，不再调用平台')

    const notModified = await fetch(`${base}/api/tasks?limit=20`, {
      headers: { 'x-actor-id': 'alice', 'if-none-match': etag! },
    })
    assert.equal(notModified.status, 304)
    assert.equal(calls, 1)

    const bob = await fetch(`${base}/api/tasks?limit=20`, { headers: { 'x-actor-id': 'bob' } })
    assert.equal(bob.status, 200)
    assert.equal(calls, 2, '不同账号不能共用缓存')

    const differentQuery = await fetch(`${base}/api/tasks?limit=10`, { headers: { 'x-actor-id': 'alice' } })
    assert.equal(differentQuery.status, 200)
    assert.equal(calls, 3, '查询参数不同要分开缓存')

    // 写请求即使参数不合法也会先清掉当前账号缓存，不能因为失败把旧数据留下来。
    await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'x-actor-id': 'alice', 'content-type': 'application/json' },
      body: '{}',
    })
    const afterWrite = await fetch(`${base}/api/tasks?limit=20`, { headers: { 'x-actor-id': 'alice' } })
    assert.equal(afterWrite.status, 200)
    assert.equal(calls, 4, '写操作后必须回源')
  } finally {
    if (previous === undefined) delete process.env.AIOPS_HTTP_CACHE_MS
    else process.env.AIOPS_HTTP_CACHE_MS = previous
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})

test('默认不开启缓存时每次都回源', async () => {
  const previous = process.env.AIOPS_HTTP_CACHE_MS
  delete process.env.AIOPS_HTTP_CACHE_MS
  let calls = 0
  const platform = {
    listTasksPage: async () => {
      calls += 1
      return { tasks: [], total: 0 }
    },
  } as unknown as Platform
  const server = createServer(platform, { internalToken: 'test-token' })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  try {
    await fetch(`${base}/api/tasks?limit=20`, { headers: { 'x-actor-id': 'alice' } })
    await fetch(`${base}/api/tasks?limit=20`, { headers: { 'x-actor-id': 'alice' } })
    assert.equal(calls, 2)
  } finally {
    if (previous !== undefined) process.env.AIOPS_HTTP_CACHE_MS = previous
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})