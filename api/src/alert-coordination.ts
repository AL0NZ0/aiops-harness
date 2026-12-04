import { createHash, randomUUID } from 'node:crypto'
import { PlatformError } from './errors.ts'
import type { RedisCoordinator } from './redis.ts'

/**
 * 告警去重、频率和并发槽的多副本协调。
 *
 * 配了 Redis 时：冷却和频率用 Redis 原子操作，并发用 ZSET 准入，多副本共用同一份额度；
 * 没配或 Redis 临时不可用时退回进程内实现（单副本语义）。
 * AIOPS_REDIS_REQUIRED=1 且 Redis 不可用时直接 503，让监控稍后重试，
 * 避免每个副本各自放行把告警风暴放大。
 */
const ALERT_RATE_WINDOW_MS = 60_000
const ALERT_RATE_MAX = 60
/** 崩溃副本留下的并发槽最多占用这么久，之后由下一次准入自动清理。 */
const ALERT_SLOT_STALE_MS = 30 * 60 * 1000

// 准入：清理过期槽位，未满则加入 reservation；返回 {1|0, 当前数量}。
const ADMIT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local count = redis.call('ZCARD', KEYS[1])
if count >= tonumber(ARGV[2]) then return {0, count} end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
return {1, count + 1}
`

// 入队成功后把 reservation 换成真实任务号，后续按任务号释放。
const COMMIT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[3])
return 1
`

const RELEASE = `
redis.call('ZREM', KEYS[1], ARGV[1])
return 1
`

function seenKey(key: string): string {
  // fingerprint 可能很长，落 Redis 前固定长度，避免 key 无界增长。
  return `alert:seen:${createHash('sha256').update(key).digest('hex')}`
}

export class AlertCoordinator {
  private readonly seen = new Map<string, number>()
  private readonly rate = new Map<string, { count: number; resetAt: number }>()
  /** 进程内兜底：已占用的槽位，值和 Redis 里的成员一样是 reservation 或任务号。 */
  private readonly localMembers = new Set<string>()

  constructor(
    private readonly redis: RedisCoordinator | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  async assertRate(sourceId: string): Promise<void> {
    const redis = this.redis
    if (!redis) {
      this.localRate(sourceId)
      return
    }
    if (!redis.isReady()) {
      this.useLocal('alert_rate')
      this.localRate(sourceId)
      return
    }
    try {
      const result = await redis.fixedWindow(`alert:rate:${sourceId}`, ALERT_RATE_WINDOW_MS, ALERT_RATE_MAX)
      if (!result.allowed) throw new PlatformError('告警请求过于频繁', 429, 'too_many_requests')
    } catch (error) {
      if (error instanceof PlatformError) throw error
      this.useLocal('alert_rate')
      this.localRate(sourceId)
    }
  }

  /** true 表示同一指纹还在冷却窗口内；首次出现的指纹会占用冷却键。 */
  async isDuplicate(key: string, cooldownMs: number): Promise<boolean> {
    if (cooldownMs <= 0) return false
    const redis = this.redis
    if (!redis) return this.localDuplicate(key, cooldownMs)
    if (!redis.isReady()) {
      this.useLocal('alert_dedupe')
      return this.localDuplicate(key, cooldownMs)
    }
    try {
      return !(await redis.setIfAbsent(seenKey(key), '1', cooldownMs))
    } catch {
      this.useLocal('alert_dedupe')
      return this.localDuplicate(key, cooldownMs)
    }
  }

  /** 入队失败时撤销冷却，允许监控下一轮重试。 */
  async forget(key: string): Promise<void> {
    this.seen.delete(key)
    const redis = this.redis
    if (!redis?.isReady()) return
    try {
      await redis.del(seenKey(key))
    } catch {
      redis.recordFallback('alert_dedupe')
    }
  }

  /** 抢占一个告警并发槽；返回 reservation，满了返回 undefined。 */
  async reserve(capacity: number): Promise<string | undefined> {
    const redis = this.redis
    if (!redis) return this.localReserve(capacity)
    if (!redis.isReady()) {
      this.useLocal('alert_concurrency')
      return this.localReserve(capacity)
    }
    try {
      const at = this.now()
      const member = `res:${randomUUID()}`
      const raw = await redis.eval(
        ADMIT,
        [redis.key('alert:active')],
        [at - ALERT_SLOT_STALE_MS, capacity, at, member],
      )
      if (!Array.isArray(raw) || Number(raw[0]) !== 1) return undefined
      return member
    } catch {
      this.useLocal('alert_concurrency')
      return this.localReserve(capacity)
    }
  }

  /** 任务已入库：把 reservation 换成任务号；之后运行结束按任务号释放。 */
  async commit(reservation: string, taskId: string): Promise<void> {
    if (this.localMembers.delete(reservation)) {
      this.localMembers.add(taskId)
      return
    }
    const redis = this.redis
    if (!redis?.isReady()) return
    try {
      await redis.eval(COMMIT, [redis.key('alert:active')], [reservation, this.now(), taskId])
    } catch {
      redis.recordFallback('alert_concurrency')
    }
  }

  /** 释放槽位；幂等，重复调用无副作用。 */
  async release(member: string): Promise<void> {
    if (this.localMembers.delete(member)) return
    const redis = this.redis
    if (!redis?.isReady()) return
    try {
      await redis.eval(RELEASE, [redis.key('alert:active')], [member])
    } catch {
      redis.recordFallback('alert_concurrency')
    }
  }

  /** 接入源删除时清掉进程内状态；Redis 的冷却键会按自身 TTL 自然过期。 */
  forgetSource(sourceId: string): void {
    this.rate.delete(sourceId)
    const prefix = `${sourceId}|`
    for (const key of this.seen.keys()) {
      if (key.startsWith(prefix)) this.seen.delete(key)
    }
  }

  private useLocal(feature: string): void {
    const redis = this.redis
    if (redis?.required) {
      throw new PlatformError('Redis 不可用，告警去重和并发控制无法生效', 503, 'alert_coordination_unavailable')
    }
    redis?.recordFallback(feature)
  }

  private localRate(sourceId: string): void {
    const now = this.now()
    const bucket = this.rate.get(sourceId)
    if (!bucket || now >= bucket.resetAt) {
      this.rate.set(sourceId, { count: 1, resetAt: now + ALERT_RATE_WINDOW_MS })
      return
    }
    if (bucket.count >= ALERT_RATE_MAX) {
      throw new PlatformError('告警请求过于频繁', 429, 'too_many_requests')
    }
    bucket.count += 1
  }

  private localDuplicate(key: string, cooldownMs: number): boolean {
    const now = this.now()
    const previous = this.seen.get(key)
    if (previous !== undefined && now - previous < cooldownMs) return true
    this.seen.set(key, now)
    if (this.seen.size > 1000) {
      for (const [seen, at] of this.seen) {
        if (now - at > 60 * 60 * 1000) this.seen.delete(seen)
      }
    }
    return false
  }

  private localReserve(capacity: number): string | undefined {
    if (this.localMembers.size >= capacity) return undefined
    const member = `local:${randomUUID()}`
    this.localMembers.add(member)
    return member
  }
}