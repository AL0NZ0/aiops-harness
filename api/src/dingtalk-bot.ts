import { createHash, randomBytes } from 'node:crypto'
import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from 'dingtalk-stream'
import { PlatformError } from './errors.ts'
import type { JsonDocBackend } from './json-doc.ts'
import { log } from './log.ts'
import { approvalDeepLink } from './notifications.ts'
import { plaintextCodec, type SecretCodec } from './secret-box.ts'
import type { Platform } from './platform.ts'
import type { Store } from './store.ts'
import type { Task, TaskNotificationRecord, TaskStatus } from './types.ts'

/**
 * 钉钉单聊机器人：Stream 模式主动连钉钉，不需要公网回调地址。
 * 机器人名称、AppKey/AppSecret 都由管理员在页面填写，平台不预设品牌或名称；
 * 只允许白名单 staffId 单聊创建平台任务，审批和写操作仍走网页。
 * AppSecret 用 secret-box 加密落盘，任何接口、审计和日志都不回显。
 */

const ENCRYPTED_PREFIX = 'enc:v1:'
const STAFF_ID = /^[A-Za-z0-9@._:-]{1,128}$/
const APP_KEY = /^[A-Za-z0-9_-]{1,128}$/
const BOT_ID = /^bot_[a-f0-9]{12}$/
const NAME_MAX = 40
const TERMINAL = new Set<TaskStatus>(['succeeded', 'failed', 'cancelled'])
const ACCESS_TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken'
const ROBOT_SEND_URL = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend'
const NOTIFY_POLL_MS = 3_000
/** 单条消息上限；钉钉 msgParam 限制 15000 字节，3500 字符留足 JSON 转义余量。 */
const MESSAGE_MAX_CHARS = 3_500
const RESULT_MAX_CHARS = 3_000
const STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队',
  running: '执行中',
  awaiting_approval: '待审批',
  succeeded: '完成',
  failed: '失败',
  cancelled: '已取消',
}

export interface DingTalkBotConfig {
  id: string
  name: string
  enabled: boolean
  appKey: string
  appSecret: string
  allowedStaffIds: string[]
  actorId: string
  updatedAt?: string
}

export interface DingTalkBotView {
  id: string
  name: string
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

const INPUT_KEYS = new Set(['name', 'enabled', 'appKey', 'appSecret', 'allowedStaffIds', 'actorId', 'clearAppSecret'])
// id/updatedAt 由服务端写入，读回时必须接受；写入接口不接受客户端指定。
const STORED_KEYS = new Set([...INPUT_KEYS, 'id', 'updatedAt'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  return value.trim()
}

function normalizeName(value: unknown): string {
  const name = text(value, '名称')
  if (!name) throw new Error('名称不能为空')
  if (name.length > NAME_MAX) throw new Error(`名称最多 ${NAME_MAX} 个字符`)
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('名称不能包含控制字符')
  return name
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

function newBotId(): string {
  return `bot_${randomBytes(6).toString('hex')}`
}

function toView(config: DingTalkBotConfig): DingTalkBotView {
  return {
    id: config.id,
    name: config.name,
    enabled: config.enabled,
    appKey: config.appKey,
    hasAppSecret: Boolean(config.appSecret),
    allowedStaffIds: [...config.allowedStaffIds],
    actorId: config.actorId,
    ...(config.updatedAt ? { updatedAt: config.updatedAt } : {}),
  }
}

/**
 * 配置文档：MySQL documents 表（无数据库时 data/dingtalk-bot.json，0600）。
 * 文档结构为 `{ bots: [...] }`；旧版单机器人对象在读取时自动迁移。
 */
export class DingTalkBotStore {
  private bots: DingTalkBotConfig[] | undefined
  private version = 0
  private revision = 0
  private loadPromise: Promise<void> | undefined
  private tail: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly backend: JsonDocBackend,
    private readonly codec: SecretCodec = plaintextCodec,
  ) {}

  async listViews(): Promise<DingTalkBotView[]> {
    return (await this.listConfigs()).map(toView)
  }

  /** 内部使用：包含解密后的 AppSecret，禁止直接返回 HTTP 层。 */
  async listConfigs(): Promise<DingTalkBotConfig[]> {
    await this.load()
    return this.bots!.map(clone)
  }

  async getConfig(id: string): Promise<DingTalkBotConfig | undefined> {
    await this.load()
    const found = this.bots!.find((bot) => bot.id === id)
    return found ? clone(found) : undefined
  }

  async getView(id: string): Promise<DingTalkBotView | undefined> {
    const config = await this.getConfig(id)
    return config ? toView(config) : undefined
  }

  async create(input: unknown): Promise<DingTalkBotView> {
    return this.enqueue(async () => {
      await this.load()
      const body = this.validateInput(input, 'create')
      const bots = this.bots!
      const appKey = body.appKey!
      if (bots.some((bot) => bot.appKey === appKey)) {
        throw new Error(`AppKey 已被机器人「${bots.find((bot) => bot.appKey === appKey)!.name}」使用`)
      }
      const bot: DingTalkBotConfig = {
        id: newBotId(),
        name: body.name!,
        enabled: body.enabled ?? false,
        appKey,
        appSecret: body.appSecret!,
        allowedStaffIds: body.allowedStaffIds ?? [],
        actorId: body.actorId ?? '',
        updatedAt: new Date().toISOString(),
      }
      this.assertEnabled(bot)
      bots.push(bot)
      this.revision += 1
      await this.persist()
      return toView(bot)
    })
  }

  async update(id: string, input: unknown): Promise<DingTalkBotView> {
    return this.enqueue(async () => {
      await this.load()
      const bots = this.bots!
      const index = bots.findIndex((bot) => bot.id === id)
      if (index < 0) throw new Error('机器人不存在')
      const existing = bots[index]!
      const body = this.validateInput(input, 'update')
      const appKey = body.appKey ?? existing.appKey
      const owner = bots.find((bot) => bot.id !== id && bot.appKey === appKey)
      if (owner) throw new Error(`AppKey 已被机器人「${owner.name}」使用`)
      const rawSecret = body.appSecret ?? ''
      const keyChanged = appKey !== existing.appKey
      if (body.clearAppSecret && rawSecret) throw new Error('不能同时填写和清除 AppSecret')
      let appSecret = existing.appSecret
      if (body.clearAppSecret) appSecret = ''
      else if (rawSecret) appSecret = rawSecret
      else if (keyChanged) appSecret = ''
      if (keyChanged && existing.appKey && !rawSecret) {
        throw new Error('更换 AppKey 必须同时填写新的 AppSecret')
      }
      const next: DingTalkBotConfig = {
        ...existing,
        name: body.name ?? existing.name,
        enabled: body.enabled ?? existing.enabled,
        appKey,
        appSecret,
        allowedStaffIds: body.allowedStaffIds ?? existing.allowedStaffIds,
        actorId: body.actorId ?? existing.actorId,
        updatedAt: new Date().toISOString(),
      }
      this.assertEnabled(next)
      bots[index] = next
      this.revision += 1
      await this.persist()
      return toView(next)
    })
  }

  async remove(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      const bots = this.bots!
      const index = bots.findIndex((bot) => bot.id === id)
      if (index < 0) return false
      bots.splice(index, 1)
      this.revision += 1
      await this.persist()
      return true
    })
  }

  private validateInput(input: unknown, mode: 'create' | 'update'): Partial<DingTalkBotConfig> & { clearAppSecret?: boolean } {
    if (!isRecord(input)) throw new Error('配置必须是对象')
    for (const key of Object.keys(input)) {
      if (!INPUT_KEYS.has(key)) throw new Error(`配置包含未知字段 ${key}`)
    }
    const body: Partial<DingTalkBotConfig> & { clearAppSecret?: boolean } = {}
    if (input.name !== undefined) body.name = normalizeName(input.name)
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
      body.enabled = input.enabled
    }
    if (input.appKey !== undefined) {
      const appKey = text(input.appKey, 'appKey')
      if (appKey && !APP_KEY.test(appKey)) throw new Error('AppKey 只能包含字母、数字、- 和 _')
      body.appKey = appKey
    }
    if (input.appSecret !== undefined) body.appSecret = text(input.appSecret, 'appSecret')
    if (input.clearAppSecret !== undefined) {
      if (typeof input.clearAppSecret !== 'boolean') throw new Error('clearAppSecret 必须是布尔值')
      body.clearAppSecret = input.clearAppSecret
    }
    if (input.allowedStaffIds !== undefined) body.allowedStaffIds = normalizeStaffIds(input.allowedStaffIds)
    if (input.actorId !== undefined) body.actorId = text(input.actorId, 'actorId')
    if (mode === 'create') {
      if (!body.name) throw new Error('名称不能为空')
      if (!body.appKey) throw new Error('必须填写 AppKey')
      if (!body.appSecret) throw new Error('必须填写 AppSecret')
      if (body.clearAppSecret) throw new Error('新建机器人不能清除 AppSecret')
    } else if (body.clearAppSecret && body.appSecret) {
      throw new Error('不能同时填写和清除 AppSecret')
    }
    return body
  }

  private assertEnabled(bot: DingTalkBotConfig): void {
    if (!bot.enabled) return
    if (!bot.appKey) throw new Error('启用前必须填写 AppKey')
    if (!bot.appSecret) throw new Error('启用前必须填写 AppSecret')
    if (!bot.actorId) throw new Error('启用前必须选择任务归属账号')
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
    if (this.bots === undefined) {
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
    this.bots = parsed.bots
    this.version = doc.version
    if (parsed.needsMigration) await this.persist()
  }

  private async loadRecords(): Promise<void> {
    const doc = await this.backend.read()
    this.version = doc.version
    const parsed = this.parse(doc.body)
    this.bots = parsed.bots
    if (parsed.needsMigration) await this.persist()
  }

  private parse(raw: string | null): { bots: DingTalkBotConfig[]; needsMigration: boolean } {
    if (raw === null) return { bots: [], needsMigration: false }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new Error(`dingtalk-bot 配置不是合法 JSON：${(error as Error).message}`)
    }
    if (!isRecord(parsed)) throw new Error('dingtalk-bot 配置必须是对象')
    // 0.5.0 的单机器人文档：迁移成列表，名称用通用占位，不在代码里预设品牌。
    if (!('bots' in parsed)) {
      return { bots: [this.parseBot(parsed, newBotId(), true)], needsMigration: true }
    }
    for (const key of Object.keys(parsed)) {
      if (key !== 'bots') throw new Error(`dingtalk-bot 配置包含未知字段 ${key}`)
    }
    if (!Array.isArray(parsed.bots)) throw new Error('dingtalk-bot.bots 必须是数组')
    const ids = new Set<string>()
    const appKeys = new Set<string>()
    const bots = parsed.bots.map((item, index) => {
      if (!isRecord(item)) throw new Error(`dingtalk-bot.bots[${index}] 必须是对象`)
      const id = item.id === undefined ? newBotId() : text(item.id, `dingtalk-bot.bots[${index}].id`)
      if (!BOT_ID.test(id)) throw new Error(`dingtalk-bot.bots[${index}].id 不合法`)
      if (ids.has(id)) throw new Error(`dingtalk-bot 机器人 id 重复：${id}`)
      ids.add(id)
      const bot = this.parseBot(item, id, false)
      if (bot.appKey) {
        if (appKeys.has(bot.appKey)) throw new Error(`dingtalk-bot AppKey 重复：${bot.appKey}`)
        appKeys.add(bot.appKey)
      }
      return bot
    })
    return { bots, needsMigration: false }
  }

  private parseBot(parsed: Record<string, unknown>, id: string, legacy: boolean): DingTalkBotConfig {
    for (const key of Object.keys(parsed)) {
      if (!STORED_KEYS.has(key)) throw new Error(`dingtalk-bot 配置包含未知字段 ${key}`)
    }
    const name = legacy
      ? (parsed.name === undefined ? '默认机器人' : normalizeName(parsed.name))
      : normalizeName(parsed.name)
    let enabled = false
    if (parsed.enabled !== undefined) {
      if (typeof parsed.enabled !== 'boolean') throw new Error('dingtalk-bot.enabled 必须是布尔值')
      enabled = parsed.enabled
    }
    const appKey = parsed.appKey === undefined ? '' : text(parsed.appKey, 'dingtalk-bot.appKey')
    if (appKey && !APP_KEY.test(appKey)) throw new Error('dingtalk-bot.appKey 不合法')
    let appSecret = parsed.appSecret === undefined ? '' : text(parsed.appSecret, 'dingtalk-bot.appSecret')
    if (appSecret) {
      if (appSecret.startsWith(ENCRYPTED_PREFIX)) {
        try {
          appSecret = this.codec.decrypt(appSecret)
        } catch (error) {
          throw new Error(`dingtalk-bot.appSecret 解密失败：${(error as Error).message}`)
        }
      }
    }
    const allowedStaffIds = normalizeStaffIds(parsed.allowedStaffIds)
    const actorId = parsed.actorId === undefined ? '' : text(parsed.actorId, 'dingtalk-bot.actorId')
    const updatedAt = parsed.updatedAt === undefined ? undefined : text(parsed.updatedAt, 'dingtalk-bot.updatedAt')
    const bot: DingTalkBotConfig = {
      id,
      name,
      enabled,
      appKey,
      appSecret,
      allowedStaffIds,
      actorId,
      ...(updatedAt ? { updatedAt } : {}),
    }
    this.assertEnabled(bot)
    return bot
  }

  private async persist(): Promise<void> {
    const body = JSON.stringify(
      {
        bots: this.bots!.map((bot) => ({
          ...bot,
          appSecret: bot.appSecret ? this.codec.encrypt(bot.appSecret) : '',
        })),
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
  sessionWebhookExpiredTime?: number
  robotCode?: string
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

type BotPlatform = Pick<Platform, 'createTask' | 'getTask' | 'listEvents' | 'requireActor'>

export interface DingTalkBotManagerOptions {
  store: DingTalkBotStore
  platform: BotPlatform
  /**
   * 任务终态回推登记。生产环境传平台 Store，任务结束结果跨重启、跨主副本切换补发；
   * 不传时只保存在本进程，供测试和单进程临时使用。
   */
  taskNotifications?: Pick<
    Store,
    'saveTaskNotification' | 'listPendingTaskNotifications' | 'markTaskNotificationSent' | 'markTaskNotificationApproval'
  >
  /** 平台对外地址，用于结果和审批深链；不传时不带链接。 */
  publicUrl?: string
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

function taskDeepLink(publicUrl: string | undefined, taskId: string): string | undefined {
  if (!publicUrl) return undefined
  return `${publicUrl.replace(/\/+$/, '')}/#/tasks/${encodeURIComponent(taskId)}`
}

/** 终态任务回推文本：带结果摘要和平台深链，超出钉钉消息上限的部分不硬塞。 */
function formatTaskResult(task: Task, publicUrl?: string): string {
  const label = STATUS_LABELS[task.status] ?? task.status
  const lines = [`任务${label}：${task.title}`, `任务号：${task.id}`]
  if (task.status === 'succeeded') {
    const result = task.result || '任务完成'
    lines.push(`结果：\n${truncate(result, RESULT_MAX_CHARS)}${result.length > RESULT_MAX_CHARS ? '\n…（结果较长，已截断）' : ''}`)
  } else if (task.status === 'failed') {
    const error = task.error || '未知错误'
    lines.push(`错误：\n${truncate(error, RESULT_MAX_CHARS)}${error.length > RESULT_MAX_CHARS ? '\n…（错误较长，已截断）' : ''}`)
  } else {
    lines.push('任务已取消，未产生变更。')
  }
  const link = taskDeepLink(publicUrl, task.id)
  if (link) lines.push(`查看任务：${link}`)
  return lines.join('\n')
}

function formatApprovalNotice(task: Task, approvalId: string, tool: string | undefined, publicUrl?: string): string {
  const lines = [`任务待审批：${task.title}`, `任务号：${task.id}`]
  if (tool) lines.push(`变更工具：${tool}`)
  const link = publicUrl ? approvalDeepLink(publicUrl, approvalId) : undefined
  lines.push(link ? `请到平台处理审批：${link}` : '请到平台审批页处理。')
  lines.push('审批必须登录平台操作，聊天里不能批准。')
  return lines.join('\n')
}

interface BotRuntime {
  client: DingTalkClientLike
  signature: string
  generation: number
  connectTimer?: ReturnType<typeof setTimeout>
}

/**
 * 每个启用的机器人维持一条 Stream 连接，且只在主副本运行，避免多副本重复消费。
 * 配置变化由 sync() 比较每个机器人的签名后单独重连，互不影响。
 */
export class DingTalkBotManager {
  private readonly runtimes = new Map<string, BotRuntime>()
  private readonly generations = new Map<string, number>()
  private readonly errors = new Map<string, string>()
  private readonly startedAt = new Map<string, string>()
  private readonly lastMessageAt = new Map<string, string>()
  private loadError: string | undefined
  private readonly seen = new Map<string, number>()
  private readonly rates = new Map<string, number[]>()
  /** 钉钉回调里的临时回复地址，只作为主动接口失败后的兜底，不落库。 */
  private readonly webhooks = new Map<string, { url: string; expiresAt: number }>()
  /** 没有注入共享 Store 时的进程内回推登记。 */
  private readonly localNotifications = new Map<string, TaskNotificationRecord>()
  /** 主动接口失败后的退避，避免每轮轮询都打钉钉。 */
  private readonly notifyBackoff = new Map<string, { until: number; attempts: number }>()
  /** 已发出但还没成功标记的记录；标记失败时避免下一轮重复发送。 */
  private readonly delivered = new Set<string>()
  /** 待审批提醒也是先发后标记；按任务记最新审批 id，避免标记失败时重复提醒。 */
  private readonly approvalDelivered = new Map<string, string>()
  /** accessToken 按 AppKey + Secret 摘要缓存；Secret 轮换后自然失效。 */
  private readonly accessTokens = new Map<string, { token: string; expiresAt: number }>()
  private notifyTimer?: ReturnType<typeof setInterval>
  private notifyPolling = false
  private tail: Promise<unknown> = Promise.resolve()
  private readonly fetchImpl: FetchLike
  private readonly now: () => number

  constructor(private readonly options: DingTalkBotManagerOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    // 启动即轮询：进程重启后还能补发上次没来得及发出的任务结果；非主副本只等待。
    this.notifyTimer = setInterval(() => {
      void this.pollTaskNotifications().catch((error) => log.warn('钉钉任务结果回推失败', { error }))
    }, NOTIFY_POLL_MS)
    this.notifyTimer.unref?.()
  }

  /** 读取共享配置并保证每个启用的机器人只有主副本持有一条连接；可重复调用。 */
  sync(): Promise<void> {
    const next = this.tail.then(() => this.doSync(), () => this.doSync())
    this.tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  status(id: string, enabled: boolean): DingTalkBotStatus {
    const runtime = this.runtimes.get(id)
    const error = this.errors.get(id) ?? (enabled ? this.loadError : undefined)
    const startedAt = this.startedAt.get(id)
    const lastMessageAt = this.lastMessageAt.get(id)
    return {
      enabled,
      standby: enabled && !this.options.isLeader(),
      running: Boolean(runtime),
      connected: runtime?.client.connected ?? false,
      ...(error ? { error } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(lastMessageAt ? { lastMessageAt } : {}),
    }
  }

  async stop(): Promise<void> {
    if (this.notifyTimer) clearInterval(this.notifyTimer)
    this.notifyTimer = undefined
    for (const id of [...this.runtimes.keys()]) this.stopClient(id)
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
    if (!this.allowRate(`${config.id}:${staffId}`)) return '操作太频繁，请稍后再试。'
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
    this.lastMessageAt.set(config.id, new Date(this.now()).toISOString())
    await this.trackTask(config, staffId, task.id, message)
    log.info('dingtalk task created', { bot: config.id, appKey: mask(config.appKey), staffId, taskId: task.id })
    return [
      `任务已创建：${task.id}`,
      `状态：${STATUS_LABELS[task.status] ?? task.status}`,
      `标题：${task.title}`,
      `完成后我会把结果发给你；也可以发送「状态 ${task.id}」查看。`,
    ].join('\n')
  }

  /** 登记任务终态回推；登记失败不影响任务创建，用户仍可发送状态命令查询。 */
  private async trackTask(
    config: DingTalkBotConfig,
    staffId: string,
    taskId: string,
    message: DingTalkIncomingMessage,
  ): Promise<void> {
    const now = this.now()
    if (message.sessionWebhook) {
      const expiresAt =
        typeof message.sessionWebhookExpiredTime === 'number' && message.sessionWebhookExpiredTime > now
          ? message.sessionWebhookExpiredTime
          : now + 30 * 60_000
      this.webhooks.set(taskId, { url: message.sessionWebhook, expiresAt })
      this.pruneMap(this.webhooks, 200, now, (item) => item.expiresAt)
    }
    const record: TaskNotificationRecord = {
      taskId,
      channel: 'dingtalk',
      botId: config.id,
      recipientId: staffId,
      ...(typeof message.robotCode === 'string' && message.robotCode ? { robotCode: message.robotCode } : {}),
      createdAt: new Date(now).toISOString(),
    }
    try {
      if (this.options.taskNotifications) await this.options.taskNotifications.saveTaskNotification(record)
      else if (!this.localNotifications.has(taskId)) this.localNotifications.set(taskId, record)
    } catch (error) {
      log.warn('登记钉钉任务结果回推失败', { bot: config.id, taskId, error })
    }
  }

  /**
   * 主副本轮询未发送的回推登记。任务结束（成功/失败/取消）后用机器人主动接口发给发起人；
   * 主动接口失败时，若 sessionWebhook 还在有效期内则兜底回复。发送成功才标记，失败退避重试。
   */
  async pollTaskNotifications(): Promise<void> {
    if (!this.options.isLeader() || this.notifyPolling) return
    this.notifyPolling = true
    try {
      const pending = await this.pendingNotifications(50)
      for (const record of pending) {
        const now = this.now()
        if (this.delivered.has(record.taskId)) {
          // 上一次已经发出，只是标记数据库失败；本轮只补标记，不重复发消息。
          try {
            await this.markNotified(record.taskId, now)
            this.forget(record.taskId)
          } catch (error) {
            log.warn('补记钉钉任务结果发送状态失败', { taskId: record.taskId, error })
          }
          continue
        }
        const backoff = this.notifyBackoff.get(record.taskId)
        if (backoff && backoff.until > now) continue
        let config: DingTalkBotConfig | undefined
        try {
          config = await this.options.store.getConfig(record.botId)
        } catch (error) {
          log.warn('读取钉钉机器人配置失败，暂缓任务结果回推', { bot: record.botId, taskId: record.taskId, error })
          this.backoff(record.taskId, now)
          continue
        }
        if (!config || !config.enabled || !config.appSecret) {
          // 机器人已删除或停用：不再发送，也不能让登记永远留着。
          await this.discardNotification(record.taskId, now)
          continue
        }
        let task: Task
        try {
          task = await this.options.platform.getTask(config.actorId, record.taskId)
        } catch (error) {
          if (error instanceof PlatformError && error.status === 404) {
            await this.discardNotification(record.taskId, now)
            continue
          }
          log.warn('读取任务失败，暂缓钉钉结果回推', { taskId: record.taskId, error })
          this.backoff(record.taskId, now)
          continue
        }
        if (task.status === 'awaiting_approval') {
          let approval: { id: string; tool?: string } | undefined
          try {
            approval = await this.pendingApproval(config.actorId, task.id)
          } catch (error) {
            log.warn('读取任务审批信息失败，暂缓钉钉审批提醒', { taskId: task.id, error })
            this.backoff(task.id, now)
            continue
          }
          if (!approval || record.approvalNotifiedId === approval.id) continue
          if (this.approvalDelivered.get(task.id) === approval.id) {
            // 上一次已发出，只是标记失败；本轮只补标记。
            try {
              await this.markApprovalNotified(task.id, approval.id)
              this.approvalDelivered.delete(task.id)
            } catch (error) {
              log.warn('补记钉钉审批提醒发送状态失败', { taskId: task.id, error })
            }
            continue
          }
          const content = formatApprovalNotice(task, approval.id, approval.tool, this.options.publicUrl)
          try {
            const via = await this.sendWithFallback(config, record, content)
            await this.completeApprovalDelivery(record, approval.id, via)
          } catch (error) {
            this.backoff(task.id, now)
            log.warn('钉钉审批提醒发送失败', { bot: record.botId, taskId: task.id, error })
          }
          continue
        }
        if (!TERMINAL.has(task.status)) continue
        const content = formatTaskResult(task, this.options.publicUrl)
        try {
          const via = await this.sendWithFallback(config, record, content)
          await this.completeDelivery(record, now, via === 'webhook' ? '钉钉任务结果已通过会话地址回推' : '钉钉任务结果已回推')
        } catch (error) {
          this.backoff(record.taskId, now)
          log.warn('钉钉任务结果回推失败', { bot: record.botId, taskId: record.taskId, error })
        }
      }
    } finally {
      this.notifyPolling = false
    }
  }

  private async pendingNotifications(limit: number): Promise<TaskNotificationRecord[]> {
    if (this.options.taskNotifications) return this.options.taskNotifications.listPendingTaskNotifications(limit)
    return [...this.localNotifications.values()]
      .filter((record) => !record.notifiedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.taskId.localeCompare(b.taskId))
      .slice(0, limit)
      .map((record) => ({ ...record }))
  }

  /** 从任务事件里找最近一次待审批的工具和审批号；状态确认后再发提醒。 */
  private async pendingApproval(actorId: string, taskId: string): Promise<{ id: string; tool?: string } | undefined> {
    const events = await this.options.platform.listEvents(actorId, taskId)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (!event || event.type !== 'approval.required') continue
      const data = event.data as { approvalId?: unknown; tool?: unknown } | undefined
      if (typeof data?.approvalId !== 'string' || !data.approvalId) return undefined
      return {
        id: data.approvalId,
        ...(typeof data.tool === 'string' && data.tool ? { tool: data.tool } : {}),
      }
    }
    return undefined
  }

  /** 先走机器人主动接口，失败再试本次会话的临时地址；两者都失败才抛错。 */
  private async sendWithFallback(
    config: DingTalkBotConfig,
    record: TaskNotificationRecord,
    content: string,
  ): Promise<'robot' | 'webhook'> {
    try {
      await this.sendRobotText(config, record.robotCode ?? config.appKey, record.recipientId, content)
      return 'robot'
    } catch (error) {
      const webhook = this.webhooks.get(record.taskId)
      if (webhook && webhook.expiresAt > this.now()) {
        try {
          await this.sendWebhook(webhook.url, content)
          return 'webhook'
        } catch (fallbackError) {
          log.warn('钉钉结果兜底回复失败', { taskId: record.taskId, error: fallbackError })
        }
      }
      throw error
    }
  }

  private async markApprovalNotified(taskId: string, approvalId: string): Promise<void> {
    if (this.options.taskNotifications) {
      await this.options.taskNotifications.markTaskNotificationApproval(taskId, approvalId)
      return
    }
    const record = this.localNotifications.get(taskId)
    if (record) record.approvalNotifiedId = approvalId
  }

  private async markNotified(taskId: string, now: number): Promise<void> {
    const sentAt = new Date(now).toISOString()
    if (this.options.taskNotifications) await this.options.taskNotifications.markTaskNotificationSent(taskId, sentAt)
    else {
      const record = this.localNotifications.get(taskId)
      if (record) record.notifiedAt = sentAt
    }
  }

  /** 主动发送 1:1 机器人消息；accessToken 失败或过期时清缓存重试一次。 */
  private async sendRobotText(
    config: DingTalkBotConfig,
    robotCode: string,
    staffId: string,
    content: string,
  ): Promise<void> {
    let token = await this.accessToken(config, false)
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.fetchImpl(ROBOT_SEND_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify({
          robotCode,
          userIds: [staffId],
          msgKey: 'sampleText',
          msgParam: JSON.stringify({ content: truncate(content, MESSAGE_MAX_CHARS) }),
        }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        // 钉钉对无效 token 有时返回 400（invalidParameter.token.invalid），不能只在 401/403 时刷新。
        const tokenProblem = response.status === 401 || response.status === 403 || /token/i.test(detail)
        if (tokenProblem && attempt === 0) {
          token = await this.accessToken(config, true)
          continue
        }
        throw new Error(`钉钉主动消息 HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`)
      }
      const body = (await response.json().catch(() => ({}))) as {
        invalidStaffIdList?: unknown
        flowControlledStaffIdList?: unknown
      }
      const invalid = Array.isArray(body.invalidStaffIdList) ? body.invalidStaffIdList : []
      if (invalid.length > 0) {
        // staffId 不在企业或应用可见范围内，重试也不会成功；记录后结束。
        log.warn('钉钉主动消息接收人无效', { robotCode: mask(robotCode), recipients: invalid.length })
      }
      return
    }
  }

  private async accessToken(config: DingTalkBotConfig, force: boolean): Promise<string> {
    const cacheKey = createHash('sha256').update(`${config.appKey}\0${config.appSecret}`).digest('hex')
    const now = this.now()
    const cached = this.accessTokens.get(cacheKey)
    if (!force && cached && cached.expiresAt > now) return cached.token
    const response = await this.fetchImpl(ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: config.appKey, appSecret: config.appSecret }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`获取钉钉 accessToken HTTP ${response.status}`)
    const body = (await response.json()) as { accessToken?: unknown; expireIn?: unknown }
    if (typeof body.accessToken !== 'string' || !body.accessToken) throw new Error('钉钉 accessToken 响应缺少 accessToken')
    const expireIn = typeof body.expireIn === 'number' && body.expireIn > 0 ? body.expireIn : 7200
    this.accessTokens.set(cacheKey, { token: body.accessToken, expiresAt: now + Math.max(60, expireIn - 60) * 1000 })
    this.pruneMap(this.accessTokens, 20, now, (item) => item.expiresAt)
    return body.accessToken
  }

  private backoff(taskId: string, now: number): void {
    const attempts = (this.notifyBackoff.get(taskId)?.attempts ?? 0) + 1
    const delay = Math.min(5 * 60_000, 15_000 * 2 ** Math.min(attempts - 1, 5))
    this.notifyBackoff.set(taskId, { until: now + delay, attempts })
    this.pruneMap(this.notifyBackoff, 500, now, (item) => item.until)
  }

  /** 不再需要发送（机器人删除/停用、任务已不存在）：标记掉登记，标记失败下轮重试。 */
  private async discardNotification(taskId: string, now: number): Promise<void> {
    try {
      await this.markNotified(taskId, now)
      this.forget(taskId)
    } catch (error) {
      log.warn('清理钉钉任务结果登记失败', { taskId, error })
    }
  }

  /**
   * 消息已经发出：先记在进程内，再标记持久化登记。
   * 标记失败时保留登记，下一轮只补标记，不重复发消息。
   */
  private async completeDelivery(record: TaskNotificationRecord, now: number, message: string): Promise<void> {
    this.delivered.add(record.taskId)
    this.pruneDelivered()
    try {
      await this.markNotified(record.taskId, now)
    } catch (error) {
      log.warn('钉钉结果已发送但标记失败，下一轮只补标记', { taskId: record.taskId, error })
      return
    }
    this.forget(record.taskId)
    log.info(message, { bot: record.botId, taskId: record.taskId })
  }

  /** 审批提醒已发出：先记进程内，再写去重标记；标记失败下一轮只补标记。 */
  private async completeApprovalDelivery(
    record: TaskNotificationRecord,
    approvalId: string,
    via: 'robot' | 'webhook',
  ): Promise<void> {
    this.approvalDelivered.set(record.taskId, approvalId)
    try {
      await this.markApprovalNotified(record.taskId, approvalId)
    } catch (error) {
      log.warn('钉钉审批提醒已发送但标记失败，下一轮只补标记', { taskId: record.taskId, error })
      return
    }
    this.approvalDelivered.delete(record.taskId)
    // 任务还没结束，不能 forget，否则结果回推的登记和退避状态会一起丢掉。
    this.notifyBackoff.delete(record.taskId)
    log.info(via === 'webhook' ? '钉钉审批提醒已通过会话地址发送' : '钉钉审批提醒已发送', {
      bot: record.botId,
      taskId: record.taskId,
      approvalId,
    })
  }

  private pruneDelivered(): void {
    while (this.delivered.size > 500) {
      const oldest = this.delivered.values().next().value
      if (oldest === undefined) break
      this.delivered.delete(oldest)
    }
  }

  private forget(taskId: string): void {
    this.webhooks.delete(taskId)
    this.notifyBackoff.delete(taskId)
    this.delivered.delete(taskId)
    this.approvalDelivered.delete(taskId)
    this.localNotifications.delete(taskId)
  }

  /** 清理超过上限的临时缓存；先移除已过期项，再按插入顺序淘汰最旧的。 */
  private pruneMap<T>(map: Map<string, T>, max: number, now: number, expiresAt: (item: T) => number): void {
    if (map.size <= max) return
    for (const [key, item] of map) {
      if (expiresAt(item) <= now) map.delete(key)
    }
    while (map.size > max) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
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
    const link = taskDeepLink(this.options.publicUrl, task.id)
    if (task.status === 'awaiting_approval') {
      lines.push('有变更等待审批，请到平台网页处理；聊天里不能批准。')
      const approval = await this.pendingApproval(config.actorId, task.id).catch(() => undefined)
      if (approval && this.options.publicUrl) {
        lines.push(`审批链接：${approvalDeepLink(this.options.publicUrl, approval.id)}`)
      }
    } else if (task.status === 'succeeded' && task.result) {
      lines.push(
        `结果：\n${truncate(task.result, RESULT_MAX_CHARS)}${task.result.length > RESULT_MAX_CHARS ? '\n…（结果较长，已截断）' : ''}`,
      )
    } else if (task.status === 'failed' && task.error) {
      lines.push(
        `错误：\n${truncate(task.error, RESULT_MAX_CHARS)}${task.error.length > RESULT_MAX_CHARS ? '\n…（错误较长，已截断）' : ''}`,
      )
    }
    if (link) lines.push(`查看任务：${link}`)
    return lines.join('\n')
  }

  private allowRate(key: string): boolean {
    const now = this.now()
    const windowStart = now - 60_000
    const list = (this.rates.get(key) ?? []).filter((at) => at > windowStart)
    if (list.length >= 10) {
      this.rates.set(key, list)
      return false
    }
    list.push(now)
    this.rates.set(key, list)
    if (this.rates.size > 200) {
      for (const [rateKey, times] of this.rates) {
        if (times.every((at) => at <= windowStart)) this.rates.delete(rateKey)
      }
    }
    return true
  }

  private async doSync(): Promise<void> {
    let bots: DingTalkBotConfig[]
    try {
      bots = await this.options.store.listConfigs()
      this.loadError = undefined
    } catch (error) {
      this.loadError = `读取钉钉机器人配置失败：${errorMessage(error)}`
      log.warn('读取钉钉机器人配置失败', { error })
      return
    }
    const leader = this.options.isLeader()
    const alive = new Set<string>()
    for (const bot of bots) {
      if (!bot.enabled || !leader) {
        this.stopClient(bot.id)
        continue
      }
      alive.add(bot.id)
      const signature = createHash('sha256')
        .update(JSON.stringify([bot.appKey, bot.appSecret, bot.allowedStaffIds, bot.actorId]))
        .digest('hex')
      const runtime = this.runtimes.get(bot.id)
      if (runtime && runtime.signature === signature) {
        if (runtime.client.connected) this.errors.delete(bot.id)
        continue
      }
      this.stopClient(bot.id)
      this.start(bot, signature)
    }
    for (const id of [...this.runtimes.keys()]) {
      if (!alive.has(id)) this.stopClient(id)
    }
  }

  private start(bot: DingTalkBotConfig, signature: string): void {
    const generation = (this.generations.get(bot.id) ?? 0) + 1
    this.generations.set(bot.id, generation)
    this.errors.delete(bot.id)
    let client: DingTalkClientLike
    try {
      client = (this.options.clientFactory ?? defaultClientFactory)({
        clientId: bot.appKey,
        clientSecret: bot.appSecret,
      })
    } catch (error) {
      this.errors.set(bot.id, `创建钉钉连接失败：${errorMessage(error)}`)
      log.error('创建钉钉连接失败', { bot: bot.id, error })
      return
    }
    const runtime: BotRuntime = { client, signature, generation }
    this.runtimes.set(bot.id, runtime)
    this.startedAt.set(bot.id, new Date(this.now()).toISOString())
    client.registerCallbackListener(TOPIC_ROBOT, (message) => {
      if (generation !== this.generations.get(bot.id)) return
      void this.onStreamMessage(bot, runtime, message as StreamMessage)
    })
    void client.connect().catch((error) => {
      if (generation !== this.generations.get(bot.id)) return
      this.errors.set(bot.id, `连接钉钉失败：${errorMessage(error)}`)
      log.warn('连接钉钉失败', { bot: bot.id, error })
    })
    runtime.connectTimer = setTimeout(() => {
      if (generation !== this.generations.get(bot.id) || client.connected) return
      this.errors.set(bot.id, '连接钉钉超时，请检查 AppKey/AppSecret 和网络')
      log.warn('钉钉 Stream 连接超时', { bot: bot.id, appKey: mask(bot.appKey) })
    }, 20_000)
    runtime.connectTimer.unref?.()
    log.info('钉钉机器人已启用', {
      bot: bot.id,
      appKey: mask(bot.appKey),
      allowedStaffIds: bot.allowedStaffIds.length,
      actorId: bot.actorId,
    })
  }

  private async onStreamMessage(
    bot: DingTalkBotConfig,
    runtime: BotRuntime,
    message: StreamMessage,
  ): Promise<void> {
    const messageId = message.headers?.messageId
    if (!messageId) return
    if (this.seen.has(messageId)) return
    this.remember(messageId)
    try {
      runtime.client.socketCallBackResponse(messageId, { status: 'SUCCESS' })
    } catch (error) {
      log.warn('钉钉消息确认失败', { error })
    }
    let incoming: DingTalkIncomingMessage & { msgId?: string }
    try {
      incoming = JSON.parse(message.data) as DingTalkIncomingMessage & { msgId?: string }
    } catch {
      log.warn('钉钉消息不是合法 JSON', { bot: bot.id })
      return
    }
    let reply: string | undefined
    try {
      reply = await this.handleBotMessage(bot, incoming)
    } catch (error) {
      log.warn('处理钉钉消息失败', { error })
      reply = `处理消息失败：${errorMessage(error)}`
    }
    if (runtime.generation !== this.generations.get(bot.id)) return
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
      body: JSON.stringify({ msgtype: 'text', text: { content: truncate(content, MESSAGE_MAX_CHARS) } }),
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

  private stopClient(id: string): void {
    const runtime = this.runtimes.get(id)
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    if (!runtime) return
    if (runtime.connectTimer) clearTimeout(runtime.connectTimer)
    this.runtimes.delete(id)
    this.errors.delete(id)
    try {
      runtime.client.disconnect()
    } catch (error) {
      log.warn('断开钉钉连接失败', { bot: id, error })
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