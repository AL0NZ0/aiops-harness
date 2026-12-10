import { createHash } from 'node:crypto'
import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from 'dingtalk-stream'
import type { JsonDocBackend } from './json-doc.ts'
import { log } from './log.ts'
import { plaintextCodec, type SecretCodec } from './secret-box.ts'
import type { Platform } from './platform.ts'
import type { Task, TaskStatus } from './types.ts'

/**
 * 钉钉单聊机器人：Stream 模式主动连钉钉，不需要公网回调地址。
 * 只允许白名单 staffId 单聊创建平台任务；审批和写操作仍走网页，聊天里不能批准。
 * AppSecret 用 secret-box 加密落盘，任何接口、审计和日志都不回显。
 */

const ENCRYPTED_PREFIX = 'enc:v1:'
const STAFF_ID = /^[A-Za-z0-9@._:-]{1,128}$/
const APP_KEY = /^[A-Za-z0-9_-]{1,128}$/
const STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队',
  running: '执行中',
  awaiting_approval: '待审批',
  succeeded: '完成',
  failed: '失败',
  cancelled: '已取消',
}

export interface DingTalkBotConfig {
  enabled: boolean
  appKey: string
  appSecret: string
  allowedStaffIds: string[]
  actorId: string
  updatedAt?: string
}

export interface DingTalkBotView {
  enabled: boolean
  appKey: string
  hasAppSecret: boolean
  allowedStaffIds: string[]
  actorId: string
  updatedAt?: string
}

export interface DingTalkBotStatus {
  enabled: boolean
  /** 已启用但当前进程不是主副本，由主副本维持连接。 */
  standby: boolean
  running: boolean
  connected: boolean
  error?: string
  startedAt?: string
  lastMessageAt?: string
}

export interface DingTalkProbeResult {
  ok: boolean
  latencyMs: number
  message: string
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

const EMPTY_CONFIG: DingTalkBotConfig = {
  enabled: false,
  appKey: '',
  appSecret: '',
  allowedStaffIds: [],
  actorId: '',
}

const KEY_SET = new Set(['enabled', 'appKey', 'appSecret', 'allowedStaffIds', 'actorId', 'clearAppSecret'])
// updatedAt 由服务端写入，读回时必须接受；写入接口不接受客户端指定。
const STORED_KEYS = new Set([...KEY_SET, 'updatedAt'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  return value.trim()
}

function normalizeStaffIds(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('allowedStaffIds 必须是数组')
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('allowedStaffIds 只能包含字符串')
    const id = item.trim()
    if (!id) continue
    if (!STAFF_ID.test(id)) throw new Error(`staffId 不合法: ${id}`)
    seen.add(id)
    if (seen.size > 50) throw new Error('allowedStaffIds 最多 50 个')
  }
  return [...seen]
}

function toView(config: DingTalkBotConfig): DingTalkBotView {
  return {
    enabled: config.enabled,
    appKey: config.appKey,
    hasAppSecret: Boolean(config.appSecret),
    allowedStaffIds: [...config.allowedStaffIds],
    actorId: config.actorId,
    ...(config.updatedAt ? { updatedAt: config.updatedAt } : {}),
  }
}

export function defaultDingTalkBotView(): DingTalkBotView {
  return toView(EMPTY_CONFIG)
}

/** 配置文档：MySQL documents 表（无数据库时 data/dingtalk-bot.json，0600）。 */
export class DingTalkBotStore {
  private config: DingTalkBotConfig | undefined
  private version = 0
  private revision = 0
  private loadPromise: Promise<void> | undefined
  private tail: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly backend: JsonDocBackend,
    private readonly codec: SecretCodec = plaintextCodec,
  ) {}

  async view(): Promise<DingTalkBotView> {
    return toView(await this.get())
  }

  /** 内部使用：包含解密后的 AppSecret，禁止直接返回 HTTP 层。 */
  async get(): Promise<DingTalkBotConfig> {
    await this.load()
    return clone(this.config!)
  }

  async save(input: unknown): Promise<DingTalkBotView> {
    return this.enqueue(async () => {
      await this.load()
      if (!isRecord(input)) throw new Error('配置必须是对象')
      for (const key of Object.keys(input)) {
        if (!KEY_SET.has(key)) throw new Error(`配置包含未知字段 ${key}`)
      }
      const existing = this.config!
      const enabled = input.enabled === undefined ? existing.enabled : input.enabled
      if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
      const appKey = input.appKey === undefined ? existing.appKey : text(input.appKey, 'appKey')
      if (appKey && !APP_KEY.test(appKey)) throw new Error('AppKey 只能包含字母、数字、- 和 _')
      const clearSecret = input.clearAppSecret === true
      const rawSecret = input.appSecret === undefined ? '' : text(input.appSecret, 'appSecret')
      const keyChanged = appKey !== existing.appKey
      if (clearSecret && rawSecret) throw new Error('不能同时填写和清除 AppSecret')
      let appSecret = existing.appSecret
      if (clearSecret) appSecret = ''
      else if (rawSecret) appSecret = rawSecret
      else if (keyChanged) appSecret = ''
      if (keyChanged && existing.appKey && !rawSecret) {
        throw new Error('更换 AppKey 必须同时填写新的 AppSecret')
      }
      const allowedStaffIds = input.allowedStaffIds === undefined
        ? existing.allowedStaffIds
        : normalizeStaffIds(input.allowedStaffIds)
      const actorId = input.actorId === undefined ? existing.actorId : text(input.actorId, 'actorId')
      if (enabled) {
        if (!appKey) throw new Error('启用前必须填写 AppKey')
        if (!appSecret) throw new Error('启用前必须填写 AppSecret')
        if (!actorId) throw new Error('启用前必须选择任务归属账号')
      }
      const next: DingTalkBotConfig = {
        enabled,
        appKey,
        appSecret,
        allowedStaffIds,
        actorId,
        updatedAt: new Date().toISOString(),
      }
      this.revision += 1
      this.config = next
      await this.persist()
      return toView(next)
    })
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn)
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async load(): Promise<void> {
    if (this.config === undefined) {
      this.loadPromise ??= this.loadRecords()
      this.loadPromise.catch(() => {
        this.loadPromise = undefined
      })
      await this.loadPromise
      return
    }
    if (!this.backend.shared) return
    const version = await this.backend.version()
    if (version === this.version) return
    const revision = this.revision
    const before = this.version
    const doc = await this.backend.read()
    if (this.version !== before || this.revision !== revision) return
    const parsed = this.parse(doc.body)
    this.config = parsed.config
    this.version = doc.version
    if (parsed.needsMigration) await this.persist()
  }

  private async loadRecords(): Promise<void> {
    const doc = await this.backend.read()
    this.version = doc.version
    const parsed = this.parse(doc.body)
    this.config = parsed.config
    if (parsed.needsMigration) await this.persist()
  }

  private parse(raw: string | null): { config: DingTalkBotConfig; needsMigration: boolean } {
    if (raw === null) return { config: clone(EMPTY_CONFIG), needsMigration: false }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new Error(`dingtalk-bot 配置不是合法 JSON：${(error as Error).message}`)
    }
    if (!isRecord(parsed)) throw new Error('dingtalk-bot 配置必须是对象')
    for (const key of Object.keys(parsed)) {
      if (!STORED_KEYS.has(key)) throw new Error(`dingtalk-bot 配置包含未知字段 ${key}`)
    }
    let enabled = false
    if (parsed.enabled !== undefined) {
      if (typeof parsed.enabled !== 'boolean') throw new Error('dingtalk-bot.enabled 必须是布尔值')
      enabled = parsed.enabled
    }
    const appKey = parsed.appKey === undefined ? '' : text(parsed.appKey, 'dingtalk-bot.appKey')
    if (appKey && !APP_KEY.test(appKey)) throw new Error('dingtalk-bot.appKey 不合法')
    let appSecret = parsed.appSecret === undefined ? '' : text(parsed.appSecret, 'dingtalk-bot.appSecret')
    let needsMigration = false
    if (appSecret) {
      if (!appSecret.startsWith(ENCRYPTED_PREFIX)) needsMigration = true
      try {
        appSecret = this.codec.decrypt(appSecret)
      } catch (error) {
        throw new Error(`dingtalk-bot.appSecret 解密失败：${(error as Error).message}`)
      }
    }
    const allowedStaffIds = normalizeStaffIds(parsed.allowedStaffIds)
    const actorId = parsed.actorId === undefined ? '' : text(parsed.actorId, 'dingtalk-bot.actorId')
    const updatedAt = parsed.updatedAt === undefined ? undefined : text(parsed.updatedAt, 'dingtalk-bot.updatedAt')
    if (enabled && (!appKey || !appSecret || !actorId)) {
      throw new Error('dingtalk-bot 已启用但缺少 AppKey、AppSecret 或任务归属账号')
    }
    return {
      config: { enabled, appKey, appSecret, allowedStaffIds, actorId, ...(updatedAt ? { updatedAt } : {}) },
      needsMigration,
    }
  }

  private async persist(): Promise<void> {
    const config = this.config!
    const body = JSON.stringify(
      {
        ...config,
        ...(config.appSecret ? { appSecret: this.codec.encrypt(config.appSecret) } : {}),
      },
      null,
      2,
    )
    this.version = await this.backend.write(body, this.version)
  }
}

interface DingTalkIncomingMessage {
  msgtype?: string
  conversationType?: string
  senderStaffId?: string
  senderNick?: string
  sessionWebhook?: string
  text?: { content?: string }
}

interface StreamMessage {
  headers: { messageId: string; topic?: string }
  data: string
}

interface DingTalkClientLike {
  connected: boolean
  connect(): Promise<void>
  disconnect(): void
  registerCallbackListener(topic: string, callback: (message: StreamMessage | DWClientDownStream) => void): unknown
  socketCallBackResponse(messageId: string, result: unknown): void
}

type BotPlatform = Pick<Platform, 'createTask' | 'getTask' | 'requireActor'>

export interface DingTalkBotManagerOptions {
  store: DingTalkBotStore
  platform: BotPlatform
  isLeader: () => boolean
  /** 测试注入；默认 new DWClient。 */
  clientFactory?: (config: { clientId: string; clientSecret: string }) => DingTalkClientLike
  fetchImpl?: FetchLike
  now?: () => number
}

const HELP = [
  '我可以帮你创建运维任务：',
  '直接发一句话，例如「排查 checkout-api CrashLoopBackOff」',
  '查询进度发送「状态 task_xxx」',
  '只读排查自动执行；变更会生成审批，请到平台网页处理，聊天里不能批准。',
].join('\n')

/**
 * 只维持一条 Stream 连接，且只在主副本运行，避免多副本重复消费同一条消息。
 * 配置变化由 sync() 比较签名后重启连接。
 */
export class DingTalkBotManager {
  private client: DingTalkClientLike | undefined
  private signature = ''
  private generation = 0
  private running = false
  private connected = false
  private standby = false
  private error: string | undefined
  private startedAt: string | undefined
  private lastMessageAt: string | undefined
  private connectTimer: ReturnType<typeof setTimeout> | undefined
  private readonly seen = new Map<string, number>()
  private readonly rates = new Map<string, number[]>()
  private tail: Promise<unknown> = Promise.resolve()
  private readonly fetchImpl: FetchLike
  private readonly now: () => number

  constructor(private readonly options: DingTalkBotManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
  }

  /** 读取共享配置并保证只有主副本持有一条连接；可重复调用。 */
  sync(): Promise<void> {
    const next = this.tail.then(() => this.doSync(), () => this.doSync())
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  status(enabled: boolean): DingTalkBotStatus {
    return {
      enabled,
      standby: enabled && !this.options.isLeader(),
      running: this.running,
      connected: this.connected,
      ...(this.error ? { error: this.error } : {}),
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(this.lastMessageAt ? { lastMessageAt: this.lastMessageAt } : {}),
    }
  }

  async stop(): Promise<void> {
    this.stopClient()
    await this.tail.catch(() => undefined)
  }

  /**
   * 单条消息的业务处理，不直接发网络请求，方便测试。
   * 返回要回复的文本；重复消息返回 undefined。
   */
  async handleBotMessage(
    config: DingTalkBotConfig,
    message: DingTalkIncomingMessage & { msgId?: string },
  ): Promise<string | undefined> {
    if (message.msgtype !== 'text') return '目前只支持文本消息。'
    if (message.conversationType !== '1') return '只支持单聊，请私聊机器人。'
    const staffId = typeof message.senderStaffId === 'string' ? message.senderStaffId.trim() : ''
    if (!staffId) return '没有获取到你的钉钉 staffId，无法识别身份。'
    if (!config.allowedStaffIds.includes(staffId)) {
      return `你还没有访问权限。\n你的 staffId：${staffId}\n请把这一行发给平台管理员加入白名单。`
    }
    if (!this.allowRate(staffId)) return '操作太频繁，请稍后再试。'
    const raw = typeof message.text?.content === 'string' ? message.text.content.trim() : ''
    if (!raw) return HELP
    if (/^(?:\/help|help|帮助|\?|？)$/i.test(raw)) return HELP
    const statusMatch = /^(?:\/status|状态|查询)\s+(task_[A-Za-z0-9]+)$/i.exec(raw)
      ?? /^(task_[A-Za-z0-9]+)$/i.exec(raw)
    if (statusMatch) return this.taskStatus(config, statusMatch[1])
    if (raw.startsWith('/')) return `未知命令。\n\n${HELP}`
    const prompt = raw.replace(/^(?:\/task|任务|创建任务)\s+/i, '').trim()
    if (!prompt) return HELP
    if (prompt.length > 4000) return '消息太长，请控制在 4000 个字符以内。'
    let task: Task
    try {
      task = await this.options.platform.createTask(config.actorId, { prompt })
    } catch (error) {
      return `任务创建失败：${errorMessage(error)}`
    }
    this.lastMessageAt = new Date(this.now()).toISOString()
    log.info('dingtalk task created', { appKey: mask(config.appKey), staffId, taskId: task.id })
    return [
      `任务已创建：${task.id}`,
      `状态：${STATUS_LABELS[task.status] ?? task.status}`,
      `标题：${task.title}`,
      `完成后发送「状态 ${task.id}」查看结果。`,
    ].join('\n')
  }

  private async taskStatus(config: DingTalkBotConfig, taskId: string): Promise<string> {
    let task: Task
    try {
      task = await this.options.platform.getTask(config.actorId, taskId)
    } catch (error) {
      return `查不到任务 ${taskId}：${errorMessage(error)}`
    }
    const lines = [
      `任务：${task.id}`,
      `状态：${STATUS_LABELS[task.status] ?? task.status}`,
      `标题：${task.title}`,
    ]
    if (task.status === 'awaiting_approval') {
      lines.push('有变更等待审批，请到平台网页处理；聊天里不能批准。')
    } else if (task.status === 'succeeded' && task.result) {
      lines.push(`结果：\n${truncate(task.result, 1200)}`)
    } else if (task.status === 'failed' && task.error) {
      lines.push(`错误：${truncate(task.error, 800)}`)
    }
    return lines.join('\n')
  }

  private allowRate(staffId: string): boolean {
    const now = this.now()
    const windowStart = now - 60_000
    const list = (this.rates.get(staffId) ?? []).filter((at) => at > windowStart)
    if (list.length >= 10) {
      this.rates.set(staffId, list)
      return false
    }
    list.push(now)
    this.rates.set(staffId, list)
    if (this.rates.size > 200) {
      for (const [key, times] of this.rates) {
        if (times.every((at) => at <= windowStart)) this.rates.delete(key)
      }
    }
    return true
  }

  private async doSync(): Promise<void> {
    let config: DingTalkBotConfig
    try {
      config = await this.options.store.get()
    } catch (error) {
      this.error = `读取钉钉机器人配置失败：${errorMessage(error)}`
      log.warn('读取钉钉机器人配置失败', { error })
      return
    }
    const leader = this.options.isLeader()
    this.standby = config.enabled && !leader
    if (!leader || !config.enabled) {
      this.stopClient()
      return
    }
    const signature = createHash('sha256')
      .update(JSON.stringify([config.appKey, config.appSecret, config.allowedStaffIds, config.actorId]))
      .digest('hex')
    if (this.client && this.signature === signature) {
      this.connected = this.client.connected
      if (this.connected) this.error = undefined
      return
    }
    this.stopClient()
    this.start(config, signature)
  }

  private start(config: DingTalkBotConfig, signature: string): void {
    const generation = ++this.generation
    this.signature = signature
    this.running = true
    this.connected = false
    this.error = undefined
    this.startedAt = new Date(this.now()).toISOString()
    let client: DingTalkClientLike
    try {
      client = (this.options.clientFactory ?? defaultClientFactory)({
        clientId: config.appKey,
        clientSecret: config.appSecret,
      })
    } catch (error) {
      this.running = false
      this.error = `创建钉钉连接失败：${errorMessage(error)}`
      log.error('创建钉钉连接失败', { error })
      return
    }
    this.client = client
    client.registerCallbackListener(TOPIC_ROBOT, (message) => {
      if (generation !== this.generation) return
      void this.onStreamMessage(generation, config, client, message as StreamMessage)
    })
    void client.connect().catch((error) => {
      if (generation !== this.generation) return
      this.error = `连接钉钉失败：${errorMessage(error)}`
      log.warn('连接钉钉失败', { error })
    })
    this.connectTimer = setTimeout(() => {
      if (generation !== this.generation || client.connected) return
      this.connected = false
      this.error = '连接钉钉超时，请检查 AppKey/AppSecret 和网络'
      log.warn('钉钉 Stream 连接超时', { appKey: mask(config.appKey) })
    }, 20_000)
    this.connectTimer.unref?.()
    log.info('钉钉机器人已启用', {
      appKey: mask(config.appKey),
      allowedStaffIds: config.allowedStaffIds.length,
      actorId: config.actorId,
    })
  }

  private async onStreamMessage(
    generation: number,
    config: DingTalkBotConfig,
    client: DingTalkClientLike,
    message: StreamMessage,
  ): Promise<void> {
    const messageId = message.headers?.messageId
    if (!messageId) return
    if (this.seen.has(messageId)) return
    this.remember(messageId)
    try {
      client.socketCallBackResponse(messageId, { status: 'SUCCESS' })
    } catch (error) {
      log.warn('钉钉消息确认失败', { error })
    }
    let incoming: DingTalkIncomingMessage & { msgId?: string }
    try {
      incoming = JSON.parse(message.data) as DingTalkIncomingMessage & { msgId?: string }
    } catch {
      log.warn('钉钉消息不是合法 JSON')
      return
    }
    let reply: string | undefined
    try {
      reply = await this.handleBotMessage(config, incoming)
    } catch (error) {
      log.warn('处理钉钉消息失败', { error })
      reply = `处理消息失败：${errorMessage(error)}`
    }
    if (generation !== this.generation) return
    this.connected = client.connected
    if (reply && incoming.sessionWebhook) {
      try {
        await this.sendWebhook(incoming.sessionWebhook, reply)
      } catch (error) {
        log.warn('钉钉回复失败', { error })
      }
    }
  }

  private async sendWebhook(webhook: string, content: string): Promise<void> {
    let url: URL
    try {
      url = new URL(webhook)
    } catch {
      throw new Error('sessionWebhook 不是合法 URL')
    }
    // sessionWebhook 是钉钉下发的临时地址，限制协议和域名，避免被伪造消息带去任意内网地址。
    if (url.protocol !== 'https:' || !(url.hostname === 'dingtalk.com' || url.hostname.endsWith('.dingtalk.com'))) {
      throw new Error('sessionWebhook 域名不可信')
    }
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: truncate(content, 1500) } }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`钉钉回复 HTTP ${response.status}`)
  }

  private remember(messageId: string): void {
    const now = this.now()
    this.seen.set(messageId, now)
    if (this.seen.size <= 1000) return
    const cutoff = now - 10 * 60_000
    for (const [id, at] of this.seen) {
      if (at < cutoff) this.seen.delete(id)
    }
    while (this.seen.size > 1000) {
      const oldest = this.seen.keys().next().value
      if (oldest === undefined) break
      this.seen.delete(oldest)
    }
  }

  private stopClient(): void {
    this.generation += 1
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = undefined
    const client = this.client
    this.client = undefined
    this.signature = ''
    this.running = false
    this.connected = false
    this.standby = false
    if (client) {
      try {
        client.disconnect()
      } catch (error) {
        log.warn('断开钉钉连接失败', { error })
      }
    }
  }
}

function defaultClientFactory(config: { clientId: string; clientSecret: string }): DingTalkClientLike {
  return new DWClient(config)
}

/** 只验证 AppKey/AppSecret，不建立 Stream 连接，避免和运行中的机器人抢连接。 */
export async function probeDingTalkCredentials(options: {
  appKey: string
  appSecret: string
  fetchImpl?: FetchLike
}): Promise<DingTalkProbeResult> {
  const started = Date.now()
  const fetchImpl = options.fetchImpl ?? fetch
  try {
    const url = new URL('https://oapi.dingtalk.com/gettoken')
    url.searchParams.set('appkey', options.appKey)
    url.searchParams.set('appsecret', options.appSecret)
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) })
    const body = await response.json() as { errcode?: number; errmsg?: string }
    const latencyMs = Date.now() - started
    if (response.ok && body.errcode === 0) {
      return { ok: true, latencyMs, message: 'AppKey/AppSecret 有效' }
    }
    return {
      ok: false,
      latencyMs,
      message: `钉钉返回错误：${body.errmsg || `HTTP ${response.status}`}`,
    }
  } catch {
    return { ok: false, latencyMs: Date.now() - started, message: '无法连接钉钉开放平台，请检查网络或代理' }
  }
}

function clone(config: DingTalkBotConfig): DingTalkBotConfig {
  return { ...config, allowedStaffIds: [...config.allowedStaffIds] }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

function mask(value: string): string {
  if (value.length <= 8) return '***'
  return `${value.slice(0, 4)}***${value.slice(-4)}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}