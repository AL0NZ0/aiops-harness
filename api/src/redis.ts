import { Redis } from 'ioredis'
import { log } from './log.ts'
import { incCounter } from './metrics.ts'

/**
 * Redis 只承载「多副本之间必须共享、丢了也能降级」的瞬时状态：
 * 全局限流计数、会话/API key 吊销广播、模型流式增量、告警去重和并发槽。
 * 任务、审批、配置、审计仍然以 MySQL 为权威，Redis 不可用时平台按本机模式继续服务
 * （AIOPS_REDIS_REQUIRED=1 时启动和 /ready 改为强依赖）。
 */
export interface RedisSentinel {
  host: string
  port: number
}

/**
 * 单实例用 url；Redis Sentinel 高可用用 sentinels + sentinelName，
 * 由 ioredis 向 Sentinel 查询当前 master 并跟随故障切换。
 */
export interface RedisConfig {
  url?: string
  sentinels?: RedisSentinel[]
  sentinelName?: string
  sentinelPassword?: string
  /** Sentinel 模式下 master 的密码和库号。 */
  password?: string
  db?: number
  prefix: string
  required: boolean
  connectTimeoutMs: number
  commandTimeoutMs: number
}

/**
 * AIOPS_REDIS_URL 优先；没配时用 HOST/PORT/PASSWORD/DB 拼，
 * 编排文件就能把密码单独放 Secret，不用把完整 URL 写进环境变量。
 */
function redisUrl(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.AIOPS_REDIS_URL?.trim()
  if (explicit) return explicit
  const host = env.AIOPS_REDIS_HOST?.trim()
  if (!host) return undefined
  const port = positiveInt(env.AIOPS_REDIS_PORT, 6379)
  const db = nonNegativeInt(env.AIOPS_REDIS_DB, 0)
  const password = env.AIOPS_REDIS_PASSWORD ?? ''
  const auth = password ? `:${encodeURIComponent(password)}@` : ''
  return `redis://${auth}${host}:${port}/${db}`
}

/** AIOPS_REDIS_SENTINELS=host:port[,host:port...]；配置后优先于单实例 URL。 */
function sentinelList(value: string | undefined): RedisSentinel[] | undefined {
  const text = value?.trim()
  if (!text) return undefined
  const sentinels: RedisSentinel[] = []
  for (const item of text.split(',')) {
    const entry = item.trim()
    if (!entry) continue
    const index = entry.lastIndexOf(':')
    const host = index > 0 ? entry.slice(0, index).replace(/^\[(.*)\]$/, '$1') : ''
    const port = index > 0 ? Number(entry.slice(index + 1)) : NaN
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`AIOPS_REDIS_SENTINELS 格式不正确：${entry}（应为 host:port）`)
    }
    sentinels.push({ host, port })
  }
  if (sentinels.length === 0) throw new Error('AIOPS_REDIS_SENTINELS 没有有效地址')
  return sentinels
}

export function redisConfig(env: NodeJS.ProcessEnv = process.env): RedisConfig | undefined {
  // Sentinel 模式优先：同一份环境变量里既有 URL 又有 SENTINELS 时，按高可用拓扑处理。
  const sentinels = sentinelList(env.AIOPS_REDIS_SENTINELS)
  const url = redisUrl(env)
  if (!sentinels && !url) return undefined
  const prefix = env.AIOPS_REDIS_PREFIX?.trim() || 'aiops:'
  const sentinelName = env.AIOPS_REDIS_SENTINEL_NAME?.trim() || 'mymaster'
  const sentinelPassword = env.AIOPS_REDIS_SENTINEL_PASSWORD ?? ''
  return {
    ...(sentinels
      ? {
          sentinels,
          sentinelName,
          ...(sentinelPassword ? { sentinelPassword } : {}),
          ...(env.AIOPS_REDIS_PASSWORD ? { password: env.AIOPS_REDIS_PASSWORD } : {}),
          db: nonNegativeInt(env.AIOPS_REDIS_DB, 0),
        }
      : { url: url! }),
    // 统一以冒号结尾，避免 aiops 和 aiopsx 互相串键。
    prefix: prefix.endsWith(':') ? prefix : `${prefix}:`,
    required: env.AIOPS_REDIS_REQUIRED === '1',
    connectTimeoutMs: positiveInt(env.AIOPS_REDIS_CONNECT_TIMEOUT_MS, 3_000),
    commandTimeoutMs: positiveInt(env.AIOPS_REDIS_COMMAND_TIMEOUT_MS, 1_000),
  }
}

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function nonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback
}

type MessageHandler = (message: string) => void

/** 固定窗口计数：INCR 和首次 PEXPIRE 原子完成，多个副本并发也不会出现「先过期再计数」的窗口。 */
const FIXED_WINDOW = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
if current > tonumber(ARGV[2]) then return {0, 0, ttl} end
return {1, tonumber(ARGV[2]) - current, ttl}
`

export interface FixedWindowResult {
  allowed: boolean
  remaining: number
  ttlMs: number
}

export class RedisCoordinator {
  private readonly client: Redis
  private subscriber?: Redis
  private readonly handlers = new Map<string, MessageHandler>()
  private readonly subscribed = new Set<string>()
  private retryTimer?: NodeJS.Timeout
  private subscribeRetryTimer?: NodeJS.Timeout
  private ensuring?: Promise<void>
  private lastConnectLog = 0
  private lastErrorLog = 0
  private closed = false

  constructor(readonly config: RedisConfig) {
    this.client = this.createClient()
    // 首次连接失败时 ioredis 不会自动重试；连接恢复后补订阅。
    this.client.on('ready', () => {
      this.clearRetry()
      void this.ensureSubscriptions().catch((error) => {
        if (!this.closed) log.warn('Redis 恢复后重新订阅失败', { error })
      })
    })
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): RedisCoordinator | undefined {
    const config = redisConfig(env)
    return config ? new RedisCoordinator(config) : undefined
  }

  get required(): boolean {
    return this.config.required
  }

  private createClient(): Redis {
    const common = {
      lazyConnect: true,
      // Redis 短暂不可用时立刻失败，让调用方走本机兜底，而不是把请求堆积在离线队列里。
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: this.config.connectTimeoutMs,
      commandTimeout: this.config.commandTimeoutMs,
      retryStrategy: (times: number) => Math.min(200 * times, 2_000),
    }
    // Sentinel 模式由 ioredis 自动询问 master 地址并在故障切换后重连；
    // 普通模式保持单个 URL，不引入额外连接。
    const client = this.config.sentinels
      ? new Redis({
          ...common,
          sentinels: this.config.sentinels,
          name: this.config.sentinelName ?? 'mymaster',
          db: this.config.db ?? 0,
          ...(this.config.password ? { password: this.config.password } : {}),
          ...(this.config.sentinelPassword ? { sentinelPassword: this.config.sentinelPassword } : {}),
        })
      : new Redis(this.config.url!, common)
    client.on('error', (error) => this.onError(error))
    return client
  }

  private onError(error: Error): void {
    if (this.closed) return
    // 断连期间 ioredis 会持续重试并反复触发 error，日志按 30 秒节流。
    const now = Date.now()
    if (now - this.lastErrorLog < 30_000) return
    this.lastErrorLog = now
    log.warn('Redis 连接异常，相关能力暂用本机兜底', { error: error.message })
  }

  /** 建立初始连接；失败返回 false，由调用方决定是否按 AIOPS_REDIS_REQUIRED 退出。 */
  async connect(): Promise<boolean> {
    if (this.closed) return false
    if (this.client.status === 'ready') return true
    try {
      await this.client.connect()
    } catch (error) {
      const now = Date.now()
      if (now - this.lastConnectLog >= 30_000) {
        this.lastConnectLog = now
        log.warn('Redis 连接失败，后台持续重试', {
          prefix: this.config.prefix,
          required: this.config.required,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      // ioredis 在 lazyConnect 的首次连接失败后不会继续重试；自己补一个后台重连，
      // 这样 Redis 晚于平台启动时不用重启平台。
      this.scheduleReconnect()
      return false
    }
    if (!this.isReady()) {
      this.scheduleReconnect()
      return false
    }
    log.info('Redis 已连接', { prefix: this.config.prefix, required: this.config.required })
    return true
  }

  private scheduleReconnect(): void {
    if (this.closed || this.retryTimer) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      if (this.closed) return
      void this.connect().catch(() => this.scheduleReconnect())
    }, 1_000)
    this.retryTimer.unref?.()
  }

  private clearRetry(): void {
    if (!this.retryTimer) return
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  isReady(): boolean {
    return !this.closed && this.client.status === 'ready'
  }

  /** readiness 探测：强依赖模式下要真的 ping 一次，避免半开连接被当成正常。 */
  async ping(): Promise<boolean> {
    if (!this.isReady()) return false
    try {
      return (await this.client.ping()) === 'PONG'
    } catch {
      return false
    }
  }

  /** 业务 key 统一带前缀；调用方只传后缀，避免漏加前缀串到别的环境。 */
  key(suffix: string): string {
    return `${this.config.prefix}${suffix}`
  }

  async eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown> {
    if (!this.isReady()) throw new Error('Redis 未连接')
    return this.client.eval(script, keys.length, ...keys, ...args.map(String))
  }

  /** 跨副本固定窗口计数；限流和告警频率共用同一套语义。 */
  async fixedWindow(key: string, windowMs: number, max: number): Promise<FixedWindowResult> {
    if (!this.isReady()) throw new Error('Redis 未连接')
    const raw = await this.client.eval(FIXED_WINDOW, 1, this.key(key), String(windowMs), String(max))
    if (!Array.isArray(raw) || raw.length < 3) throw new Error('Redis 固定窗口脚本返回格式不正确')
    const remaining = Number(raw[1])
    const ttlMs = Number(raw[2])
    return {
      allowed: Number(raw[0]) === 1,
      remaining: Number.isFinite(remaining) ? Math.max(0, remaining) : 0,
      ttlMs: Number.isFinite(ttlMs) ? ttlMs : windowMs,
    }
  }

  async get(key: string): Promise<string | null> {
    if (!this.isReady()) throw new Error('Redis 未连接')
    return this.client.get(this.key(key))
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    if (!this.isReady()) throw new Error('Redis 未连接')
    await this.client.set(this.key(key), value, 'PX', Math.max(1, Math.trunc(ttlMs)))
  }

  async del(key: string): Promise<void> {
    if (!this.isReady()) throw new Error('Redis 未连接')
    await this.client.del(this.key(key))
  }

  /** 只在 key 不存在时写入，用于告警去重冷却：true 表示这次抢到了。 */
  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    if (!this.isReady()) throw new Error('Redis 未连接')
    const result = await this.client.set(this.key(key), value, 'PX', Math.max(1, Math.trunc(ttlMs)), 'NX')
    return result === 'OK'
  }

  async publish(channel: string, message: string): Promise<void> {
    if (!this.isReady()) throw new Error('Redis 未连接')
    await this.client.publish(this.key(channel), message)
  }

  /** 每个频道一个 handler；订阅连接必须独立，不能和普通命令共用（Redis 协议限制）。 */
  async subscribe(channel: string, handler: MessageHandler): Promise<void> {
    if (this.closed) throw new Error('Redis 已关闭')
    this.handlers.set(this.key(channel), handler)
    await this.ensureSubscriptions()
  }

  /**
 * 主连接恢复后把还没订阅成功的频道补上；已订阅的不会重复 SUBSCRIBE。
 * 多个触发源（启动订阅、ready 事件、重试）共用同一个进行中的 Promise，
 * 避免并发对同一个订阅连接调用 connect()/subscribe()。
 */
  private ensureSubscriptions(): Promise<void> {
    if (!this.handlers.size || this.closed) return Promise.resolve()
    if (!this.ensuring) {
      this.ensuring = this.doEnsureSubscriptions()
        .then(() => this.clearSubscribeRetry())
        .catch((error) => {
          this.scheduleSubscribeRetry()
          throw error
        })
        .finally(() => {
          this.ensuring = undefined
        })
    }
    return this.ensuring
  }

  private async doEnsureSubscriptions(): Promise<void> {
    if (!this.handlers.size || this.closed) return
    if (!this.subscriber) {
      const subscriber = this.createClient()
      subscriber.on('message', (incoming: string, message: string) => {
        const target = this.handlers.get(incoming)
        if (!target) return
        try {
          target(message)
        } catch (error) {
          log.warn('Redis 订阅消息处理失败', { channel: incoming, error })
        }
      })
      this.subscriber = subscriber
    }
    if (this.subscriber.status !== 'ready') await this.subscriber.connect()
    for (const channel of this.handlers.keys()) {
      if (this.subscribed.has(channel)) continue
      await this.subscriber.subscribe(channel)
      this.subscribed.add(channel)
    }
  }

  private scheduleSubscribeRetry(): void {
    if (this.closed || this.subscribeRetryTimer) return
    this.subscribeRetryTimer = setTimeout(() => {
      this.subscribeRetryTimer = undefined
      void this.ensureSubscriptions().catch((error) => {
        if (!this.closed) log.warn('Redis 重新订阅失败，继续重试', { error })
      })
    }, 1_000)
    this.subscribeRetryTimer.unref?.()
  }

  private clearSubscribeRetry(): void {
    if (!this.subscribeRetryTimer) return
    clearTimeout(this.subscribeRetryTimer)
    this.subscribeRetryTimer = undefined
  }

  /** 记录一次降级，方便 Prometheus 观察 Redis 故障影响面。 */
  recordFallback(feature: string): void {
    incCounter('aiops_redis_fallback_total', { feature })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.clearRetry()
    this.clearSubscribeRetry()
    this.handlers.clear()
    this.subscribed.clear()
    const clients = [this.subscriber, this.client].filter((item): item is Redis => Boolean(item))
    await Promise.all(
      clients.map(async (client) => {
        try {
          if (client.status === 'ready') await client.quit()
          else client.disconnect()
        } catch {
          client.disconnect()
        }
      }),
    )
  }
}