import { createHash, randomUUID } from 'node:crypto'
import type { AlertIncidentGroup, AlertIncidentMember } from './alert-incidents.ts'
import { PlatformError } from './errors.ts'
import { nid } from './ids.ts'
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
/** 创建任务期间的占位最多保留这么久；创建者崩溃后由后续告警重新接管。 */
const INCIDENT_CREATING_TTL_MS = 5_000
/** 事件状态在聚合窗口结束后再多留一分钟，覆盖最后一个告警的关联时间。 */
const INCIDENT_GRACE_MS = 60_000
/**
 * 事件脚本同时读写「分组状态」和「事件号索引」两个 key。Redis Cluster 要求
 * 一次 EVAL 的所有 key 落在同一 slot，用固定 hash tag 强制同 slot；事件量级很小，
 * 全部集中到一个分片可以接受，换成动态 tag 反而无法按 incidentId 反查。
 */
const INCIDENT_SLOT = '{aiops-incident}'

export type IncidentStatus = 'creating' | 'open'

export interface IncidentState {
  incidentId: string
  taskId?: string
  status: IncidentStatus
  reservation?: string
  groupKey: string
  groupKind: string
  groupLabel: string
  createdAt: number
  updatedAt: number
  /** 创建事件时的聚合窗口；commit 时用它续 TTL，避免取调用方当前配置。 */
  windowMs: number
  members: AlertIncidentMember[]
  count: number
}

export interface IncidentClaimInput {
  sourceId: string
  group: AlertIncidentGroup
  members: AlertIncidentMember[]
  windowMs: number
  maxMembers: number
}

export type IncidentClaim =
  | { kind: 'created'; state: IncidentState; storageKey: string }
  | { kind: 'joined'; state: IncidentState; storageKey: string; added: number }
  | { kind: 'busy' }

/**
 * 原子地加入已有事件，或在没有事件时抢到一个创建权。
 * 返回 1=创建，2=创建中（调用方短暂等待），3=已加入。
 */
const INCIDENT_JOIN = `
local raw = redis.call('GET', KEYS[1])
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local maxMembers = tonumber(ARGV[9])
local state = nil
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' then state = decoded end
end
if state and state.status == 'creating' and now - tonumber(state.updatedAt) <= ${INCIDENT_CREATING_TTL_MS} then
  return {2}
end
if state and (state.status ~= 'open' or now - tonumber(state.createdAt) > window) then
  state = nil
end
local members = cjson.decode(ARGV[8])
if not state then
  local initial = {}
  for i = 1, math.min(#members, maxMembers) do table.insert(initial, members[i]) end
  local created = {
    status = 'creating',
    reservation = ARGV[3],
    incidentId = ARGV[4],
    groupKey = ARGV[5],
    groupKind = ARGV[6],
    groupLabel = ARGV[7],
    createdAt = now,
    updatedAt = now,
    windowMs = window,
    members = initial,
    count = #members
  }
  redis.call('SET', KEYS[1], cjson.encode(created), 'PX', window + ${INCIDENT_GRACE_MS})
  -- 创建时就登记事件号 → 分组 key，commit 失败或进程崩溃后仍能按事件号关闭。
  redis.call('SET', KEYS[2], ARGV[10], 'PX', window + ${INCIDENT_GRACE_MS})
  return {1, cjson.encode(created), #initial}
end
local added = 0
for i = 1, #members do
  if #state.members < maxMembers then
    table.insert(state.members, members[i])
    added = added + 1
  end
end
state.count = tonumber(state.count) + #members
state.updatedAt = now
local ttl = tonumber(state.createdAt) + window + ${INCIDENT_GRACE_MS} - now
if ttl < 1000 then ttl = 1000 end
redis.call('SET', KEYS[1], cjson.encode(state), 'PX', ttl)
return {3, cjson.encode(state), added}
`

/** 任务创建成功后再把事件从 creating 切成 open，并登记 incidentId → 分组 key。 */
const INCIDENT_COMMIT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local state = cjson.decode(raw)
if state.status ~= 'creating' or state.reservation ~= ARGV[1] then return 0 end
local now = tonumber(ARGV[3])
state.status = 'open'
state.taskId = ARGV[2]
state.reservation = nil
state.updatedAt = now
local ttl = tonumber(state.createdAt) + tonumber(ARGV[4]) + ${INCIDENT_GRACE_MS} - now
if ttl < 1000 then ttl = 1000 end
redis.call('SET', KEYS[1], cjson.encode(state), 'PX', ttl)
redis.call('SET', KEYS[2], ARGV[5], 'PX', ttl)
return 1
`

/** 任务创建失败时撤销占位，允许下一条告警重新创建。 */
const INCIDENT_ABORT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local state = cjson.decode(raw)
if state.status ~= 'creating' or state.reservation ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`

/** 任务结束或心跳回收时关闭事件；只删还属于这个 incident 的状态，避免误删新事件。 */
const INCIDENT_CLOSE = `
local raw = redis.call('GET', KEYS[1])
if raw then
  local state = cjson.decode(raw)
  if state.incidentId == ARGV[1] then redis.call('DEL', KEYS[1]) end
end
redis.call('DEL', KEYS[2])
return 1
`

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
  /** 没有 Redis 时的事件聚合状态；多副本各自独立，语义和现有去重降级一致。 */
  private readonly localIncidents = new Map<string, IncidentState>()
  private readonly localIncidentIndex = new Map<string, string>()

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

  /**
   * 加入已有事件，或抢到创建权。创建中最多等 1 秒，避免同一批告警并发时
   * 多个副本各自建任务；等待超时返回 busy，由调用方退回单条任务，保证告警不丢。
   */
  async claimIncident(input: IncidentClaimInput): Promise<IncidentClaim> {
    const storageKey = `alert:incident:${INCIDENT_SLOT}:${input.sourceId}:${input.group.hash}`
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const claim = await this.tryClaimIncident(storageKey, input)
      if (claim.kind !== 'busy') return claim
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return { kind: 'busy' }
  }

  /** 任务已落库：把 creating 占位换成 open，并登记 incidentId 方便任务结束时关闭。 */
  async commitIncident(claim: Extract<IncidentClaim, { kind: 'created' }>, taskId: string): Promise<boolean> {
    const reservation = claim.state.reservation
    if (!reservation) return false
    const redis = this.redis
    if (!redis?.isReady()) {
      if (redis) redis.recordFallback('alert_incident')
      return this.localCommitIncident(claim, taskId)
    }
    try {
      const raw = await redis.eval(
        INCIDENT_COMMIT,
        [redis.key(claim.storageKey), redis.key(this.incidentIdKey(claim.state.incidentId))],
        [reservation, taskId, this.now(), claim.state.windowMs, claim.storageKey],
      )
      if (Number(raw) === 1) return true
      // 事件已被别的告警接管或过期：任务照常执行，但不再登记为可加入事件。
      return false
    } catch {
      redis.recordFallback('alert_incident')
      return this.localCommitIncident(claim, taskId)
    }
  }

  /** 任务创建失败：撤销 creating 占位，允许监控重试。 */
  async abortIncident(claim: Extract<IncidentClaim, { kind: 'created' }>): Promise<void> {
    const reservation = claim.state.reservation
    if (!reservation) return
    const redis = this.redis
    if (!redis?.isReady()) {
      if (redis) redis.recordFallback('alert_incident')
      this.localAbortIncident(claim, reservation)
      return
    }
    try {
      await redis.eval(
        INCIDENT_ABORT,
        [redis.key(claim.storageKey)],
        [reservation],
      )
    } catch {
      redis.recordFallback('alert_incident')
      this.localAbortIncident(claim, reservation)
    }
  }

  /** 任务终态后关闭事件；窗口内后续同类告警会重新建事件，不会加入已完成任务。 */
  async closeIncident(incidentId: string): Promise<void> {
    const localKey = this.localIncidentIndex.get(incidentId)
    if (localKey) {
      const state = this.localIncidents.get(localKey)
      if (state?.incidentId === incidentId) this.localIncidents.delete(localKey)
      this.localIncidentIndex.delete(incidentId)
    }
    const redis = this.redis
    if (!redis?.isReady()) return
    try {
      const storageKey = await redis.get(this.incidentIdKey(incidentId))
      if (!storageKey) return
      await redis.eval(
        INCIDENT_CLOSE,
        [redis.key(storageKey), redis.key(this.incidentIdKey(incidentId))],
        [incidentId],
      )
    } catch {
      redis.recordFallback('alert_incident')
    }
  }

  private async tryClaimIncident(storageKey: string, input: IncidentClaimInput): Promise<IncidentClaim> {
    const redis = this.redis
    if (!redis) return this.localClaimIncident(storageKey, input)
    if (!redis.isReady()) {
      this.useLocal('alert_incident')
      return this.localClaimIncident(storageKey, input)
    }
    try {
      const now = this.now()
      const reservation = randomUUID()
      const incidentId = nid('inc')
      const members = input.members.slice(0, Math.max(1, input.maxMembers))
      const raw = await redis.eval(
        INCIDENT_JOIN,
        [redis.key(storageKey), redis.key(this.incidentIdKey(incidentId))],
        [
          now,
          input.windowMs,
          reservation,
          incidentId,
          input.group.key,
          input.group.kind,
          input.group.label,
          JSON.stringify(members),
          Math.max(1, input.maxMembers),
          storageKey,
        ],
      )
      if (!Array.isArray(raw) || raw.length < 1) throw new Error('告警事件脚本返回格式不正确')
      const mode = Number(raw[0])
      if (mode === 2) return { kind: 'busy' }
      const state = JSON.parse(String(raw[1])) as IncidentState
      if (mode === 1) return { kind: 'created', state, storageKey }
      if (mode === 3) return { kind: 'joined', state, storageKey, added: Number(raw[2] ?? 0) }
      throw new Error('告警事件脚本返回未知状态')
    } catch (error) {
      if (error instanceof PlatformError) throw error
      this.useLocal('alert_incident')
      return this.localClaimIncident(storageKey, input)
    }
  }

  private localClaimIncident(storageKey: string, input: IncidentClaimInput): IncidentClaim {
    const now = this.now()
    const window = Math.max(1, input.windowMs)
    const maxMembers = Math.max(1, input.maxMembers)
    const existing = this.localIncidents.get(storageKey)
    if (existing?.status === 'creating' && now - existing.updatedAt <= INCIDENT_CREATING_TTL_MS) {
      return { kind: 'busy' }
    }
    if (existing && (existing.status !== 'open' || now - existing.createdAt > window)) {
      this.localIncidents.delete(storageKey)
      this.localIncidentIndex.delete(existing.incidentId)
    }
    const state = this.localIncidents.get(storageKey)
    if (!state) {
      const created: IncidentState = {
        incidentId: nid('inc'),
        status: 'creating',
        reservation: randomUUID(),
        groupKey: input.group.key,
        groupKind: input.group.kind,
        groupLabel: input.group.label,
        createdAt: now,
        updatedAt: now,
        windowMs: window,
        members: input.members.slice(0, maxMembers),
        count: input.members.length,
      }
      this.localIncidents.set(storageKey, created)
      return { kind: 'created', state: structuredClone(created), storageKey }
    }
    let added = 0
    for (const member of input.members) {
      if (state.members.length >= maxMembers) break
      state.members.push(member)
      added += 1
    }
    state.count += input.members.length
    state.updatedAt = now
    this.pruneLocalIncidents(now, window)
    return { kind: 'joined', state: structuredClone(state), storageKey, added }
  }

  private localCommitIncident(claim: Extract<IncidentClaim, { kind: 'created' }>, taskId: string): boolean {
    const state = this.localIncidents.get(claim.storageKey)
    if (!state || state.status !== 'creating' || state.reservation !== claim.state.reservation) return false
    state.status = 'open'
    state.taskId = taskId
    state.reservation = undefined
    state.updatedAt = this.now()
    this.localIncidentIndex.set(state.incidentId, claim.storageKey)
    return true
  }

  private localAbortIncident(claim: Extract<IncidentClaim, { kind: 'created' }>, reservation: string): void {
    const state = this.localIncidents.get(claim.storageKey)
    if (!state || state.status !== 'creating' || state.reservation !== reservation) return
    this.localIncidents.delete(claim.storageKey)
    this.localIncidentIndex.delete(state.incidentId)
  }

  private pruneLocalIncidents(now: number, window: number): void {
    if (this.localIncidents.size <= 1000) return
    for (const [key, state] of this.localIncidents) {
      if (now - state.createdAt > window + INCIDENT_GRACE_MS) {
        this.localIncidents.delete(key)
        this.localIncidentIndex.delete(state.incidentId)
      }
    }
  }

  private incidentIdKey(incidentId: string): string {
    return `alert:incident:id:${INCIDENT_SLOT}:${incidentId}`
  }

  /** 接入源删除时清掉进程内状态；Redis 的冷却键会按自身 TTL 自然过期。 */
  forgetSource(sourceId: string): void {
    this.rate.delete(sourceId)
    const prefix = `${sourceId}|`
    for (const key of this.seen.keys()) {
      if (key.startsWith(prefix)) this.seen.delete(key)
    }
    const incidentPrefix = `alert:incident:${sourceId}:`
    for (const [key, state] of this.localIncidents) {
      if (key.startsWith(incidentPrefix)) {
        this.localIncidents.delete(key)
        this.localIncidentIndex.delete(state.incidentId)
      }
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