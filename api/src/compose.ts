import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { HttpKnowledgeProvider, LocalKnowledgeProvider, type KnowledgeProvider } from '../../extensions/knowledge/src/index.ts'
import { AlertSourceStore } from './alert-sources.ts'
import { AssetStore } from './assets.ts'
import type { AssetProbeResult } from './asset-probe.ts'
import { createAssetTools } from './asset-tools.ts'
import { CredentialStore } from './credentials.ts'
import { DingTalkBotManager, DingTalkBotStore } from './dingtalk-bot.ts'
import { McpServerStore, validateMcpServers } from './mcp-servers.ts'
import { MySqlStore, type MySqlConfig } from './mysql-store.ts'
import type { Store } from './store.ts'
import { createSshTools } from './ssh-tools.ts'
import { createUpstreamMcpTools, type McpServerConfig } from '../../extensions/ops-tools/src/index.ts'
import { AuthService } from './auth.ts'
import { publishAuthInvalidation, subscribeAuthInvalidation } from './auth-redis.ts'
import { isAuthStore } from './auth-store.ts'
import { createKnowledgeTools } from './knowledge-tools.ts'
import { FileJsonDocBackend, LegacyImportBackend, type JsonDocBackend } from './json-doc.ts'
import { LeaderElector } from './leader.ts'
import { log } from './log.ts'
import { setModelRedactionEnabled } from './metrics.ts'
import { OpenAiCompatibleModel, type ChatModel } from './model.ts'
import { ModelProviderStore, ModelRegistry } from './model-providers.ts'
import { approvalDeepLink, NotificationStore, Notifier, type NotificationEvent } from './notifications.ts'
import { Platform, type BuildToolsResult } from './platform.ts'
import { RedisCoordinator } from './redis.ts'
import { SecretBox, type SecretCodec } from './secret-box.ts'
import { loadSkills } from './skills.ts'
import { ToolPolicyStore } from './tool-policies.ts'
import type { Actor, Role } from './types.ts'

export type ProcessRole = 'all' | 'api' | 'worker'

export interface RunningConfig {
  platform: Platform
  /** all = 单进程（默认）；api = 只接 HTTP；worker = 只消费任务队列。 */
  role: ProcessRole
  host: string
  port: number
  internalToken: string
  auth?: AuthService
  allowActorHeader: boolean
  secureCookies: boolean
  modelProviders: ModelProviderStore
  models: ModelRegistry
  /** 页面未配置最大步骤时的兜底值（model 配置/环境变量/默认 8）。 */
  agentMaxStepsFallback?: number
  notifications: NotificationStore
  notifier: Notifier
  dingtalkBot: DingTalkBotStore
  dingtalkBotManager: DingTalkBotManager
  /** 配置了 AIOPS_REDIS_URL 时存在；不配置则所有协调能力退回单进程。 */
  redis?: RedisCoordinator
}

export async function compose(
  configPath: string,
  options: { store?: Store; mcpServers?: McpServerConfig[] } = {},
): Promise<RunningConfig> {
  const parsed: unknown = JSON.parse(await readFile(configPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置文件必须是对象')
  const config = parsed as Record<string, unknown>
  // K8s 用 Secret 注入 AIOPS_INTERNAL_TOKEN；配置文件里的值只作为本地兜底。
  const internalToken =
    process.env.AIOPS_INTERNAL_TOKEN?.trim() || text(config.internalToken, 'internalToken')
  const actors = parseActors(config.actors)
  const knowledge = await buildKnowledge(config.knowledge)
  const skills = await loadSkills(resolvePath(text(config.skillsDir, 'skillsDir')))
  // 编码密钥只用于 data/ 下的敏感字段；环境变量优先，否则读/生成 data/secret.key。
  const secretBox = await SecretBox.open({
    ...(process.env.AIOPS_SECRET_KEY ? { envKey: process.env.AIOPS_SECRET_KEY } : {}),
    keyFile: resolvePath(process.env.AIOPS_SECRET_KEY_FILE ?? 'data/secret.key'),
  })
  // 运行数据优先落 MySQL；没有数据库（内存 Store / 本机 header 模式）时保持 JSON 文件。
  const store = options.store ?? (await createMySqlStore(config))
  // Redis 可选：配置后限流和会话吊销跨副本共享。强依赖模式启动时等它就绪，
  // 避免容器启动顺序导致反复退出；可选模式连不上就按本机兜底继续服务。
  const redis = RedisCoordinator.fromEnv()
  if (redis) {
    const connected = await redis.connect()
    if (!connected && redis.required) {
      const startupMs = Number(process.env.AIOPS_REDIS_STARTUP_TIMEOUT_MS ?? 30_000)
      const deadline = Date.now() + (Number.isFinite(startupMs) && startupMs >= 0 ? startupMs : 30_000)
      while (!redis.isReady() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      if (!redis.isReady()) {
        await redis.close()
        throw new Error('AIOPS_REDIS_REQUIRED=1 但 Redis 在启动超时前不可用')
      }
    }
  }
  const sharedDocs = store as Store & { documentBackend?: (name: string) => JsonDocBackend }
  const docBackend = (name: string, file: string): JsonDocBackend => {
    if (typeof sharedDocs.documentBackend !== 'function') return new FileJsonDocBackend(file)
    // 首次切换：数据库里没有这份文档时自动导入旧 JSON，之后数据库是权威。
    return new LegacyImportBackend(sharedDocs.documentBackend(name), file, name)
  }
  const mcpServersFile = options.mcpServers
    ? null
    : resolvePath(optionalText(config.mcpServersFile) ?? 'data/mcp-servers.json')
  const mcpStore = new McpServerStore(
    mcpServersFile,
    options.mcpServers ?? validateMcpServers(config.mcpServers),
    secretBox,
    mcpServersFile ? docBackend('mcp-servers', mcpServersFile) : new FileJsonDocBackend(null),
  )
  // 逐工具审批策略是用户运行数据；文件损坏必须阻断启动，不能静默清空管理员设置。
  const toolPoliciesFile = resolvePath(process.env.AIOPS_TOOL_POLICIES_FILE ?? 'data/tool-policies.json')
  const toolPolicies = new ToolPolicyStore(toolPoliciesFile, docBackend('tool-policies', toolPoliciesFile))
  // 告警接入源是用户运行数据（含 token 的 SHA-256）；文件损坏必须阻断启动，不能静默清空。
  const alertSourcesFile = resolvePath(process.env.AIOPS_ALERT_SOURCES_FILE ?? 'data/alert-sources.json')
  const alertSources = new AlertSourceStore(alertSourcesFile, docBackend('alert-sources', alertSourcesFile))
  await alertSources.list()
  // 钉钉机器人配置：AppSecret 加密落盘，文件损坏必须阻断启动。
  const dingtalkBotFile = resolvePath(process.env.AIOPS_DINGTALK_BOT_FILE ?? 'data/dingtalk-bot.json')
  const dingtalkBot = new DingTalkBotStore(docBackend('dingtalk-bot', dingtalkBotFile), secretBox)
  await dingtalkBot.listConfigs()
  const assetsFile = resolvePath(optionalText(config.assetsFile) ?? 'data/assets.json')
  const assets = new AssetStore(assetsFile, undefined, secretBox, docBackend('assets', assetsFile))
  const credentialsFile = resolvePath(optionalText(config.credentialsFile) ?? 'data/credentials.json')
  const credentials = new CredentialStore(
    credentialsFile,
    secretBox,
    docBackend('credentials', credentialsFile),
  )
  // 启动时触发一次加载，把旧明文敏感字段就地迁移成密文；解密失败直接启动失败，不清空数据。
  await assets.list()
  await credentials.list()
  // SSH 连接测试缓存由 Platform 写入，asset.list/asset.get 读取，两边必须共用同一个 Map。
  const assetProbes = new Map<string, AssetProbeResult>()
  const baseTools = [
    ...createKnowledgeTools(knowledge),
    ...createAssetTools(assets, { probes: assetProbes, credentials }),
    ...createSshTools(assets, credentials),
  ]
  const buildTools = async (
    mcpServers?: McpServerConfig[],
    tolerateFailures = true,
  ): Promise<BuildToolsResult> => {
    const upstream = await createUpstreamMcpTools({
      servers: mcpServers ?? (await mcpStore.list()),
      tolerateFailures,
    })
    return {
      tools: [...baseTools, ...upstream.tools],
      mcpErrors: upstream.errors,
      dispose: upstream.close,
    }
  }
  const buildServerTools = async (server: McpServerConfig) => {
    const upstream = await createUpstreamMcpTools({ servers: [server] })
    return { tools: upstream.tools, close: upstream.close }
  }
  const startup = await buildTools()
  const auth = await buildAuth(store, actors, redis)
  if (redis && auth.service) {
    try {
      await subscribeAuthInvalidation(auth.service, redis)
    } catch (error) {
      if (redis.required) throw error
      log.warn('Redis 订阅失败，跨副本吊销只能依赖会话缓存 TTL 兜底', { error })
    }
  }
  const approvalTtlMs = Number(process.env.AIOPS_APPROVAL_TTL_MS ?? 24 * 60 * 60 * 1000)
  const modelProvidersFile = resolvePath(process.env.AIOPS_MODEL_PROVIDERS_FILE ?? 'data/model-providers.json')
  const modelProviders = new ModelProviderStore(
    modelProvidersFile,
    secretBox,
    docBackend('model-providers', modelProvidersFile),
  )
  // 启动时加载一次，校验并迁移旧明文 apiKey；解析失败直接启动失败，不清空文件。
  await modelProviders.list()
  setModelRedactionEnabled((await modelProviders.getRedaction()) !== 'off')
  const agent = buildAgentModel(config.model)
  // 页面「能力 → 模型」里的最大步骤优先；未配置时用环境变量/model 配置兜底，
  // 再没有才用硬编码的 8 步。输出上限仍走环境变量。
  const agentLimits = resolveAgentLimits(agent)
  const models = new ModelRegistry(
    modelProviders,
    agent.model
      ? {
          model: agent.model,
          provider: 'env',
          modelName: agent.name ?? 'default',
          ...(agent.inputCostPer1M !== undefined ? { inputCostPer1M: agent.inputCostPer1M } : {}),
          ...(agent.outputCostPer1M !== undefined ? { outputCostPer1M: agent.outputCostPer1M } : {}),
          ...(agent.currency ? { currency: agent.currency } : {}),
        }
      : undefined,
  )
  const notificationsFile = resolvePath(process.env.AIOPS_NOTIFICATIONS_FILE ?? 'data/notifications.json')
  const notifications = new NotificationStore(
    notificationsFile,
    secretBox,
    docBackend('notifications', notificationsFile),
  )
  // 启动时加载一次，校验并迁移旧明文 webhook URL；解析失败直接启动失败，不清空文件。
  await notifications.list()
  const notifier = new Notifier(notifications)
  // 通知里的深链必须是审批人浏览器能访问的地址；反代/公网部署时用 AIOPS_PUBLIC_URL 覆盖。
  const publicUrl = (
    process.env.AIOPS_PUBLIC_URL?.trim() || `http://127.0.0.1:${Number(process.env.AIOPS_PORT || config.port || 8787)}`
  ).replace(/\/+$/, '')
  const notify = (event: NotificationEvent) => {
    const approvalId = event.detail?.approvalId
    notifier.notify(
      typeof approvalId === 'string' && approvalId
        ? { ...event, link: approvalDeepLink(publicUrl, approvalId) }
        : event,
    )
  }
  const audit = (action: string, detail: Record<string, unknown>) => {
    if (!auth.service) return
    void auth.service
      .recordConfigEvent(`config.${action}`, { source: 'mcp-health', ...detail })
      .catch((error) => log.warn('后台状态审计写入失败', { action, error }))
  }
  // 任务级特权操作（如 admin 代重试）写入 security_events；detail 只放任务号和身份，不放 prompt。
  const securityEvent = (type: string, detail: Record<string, unknown>) => {
    if (!auth.service) return
    void auth.service
      .recordConfigEvent(type, detail)
      .catch((error) => log.warn('任务安全事件写入失败', { type, error }))
  }
  // 告警结果只推回接入源显式选中的通知渠道；由 Platform 记录投递结果，失败不影响任务结果。
  const notifyTargets = (webhookIds: string[], event: NotificationEvent) =>
    notifier.sendTo(webhookIds, event)
  const alertMaxConcurrency = Number(process.env.AIOPS_ALERT_MAX_CONCURRENCY ?? 3)
  // 运行中模型增量的 Redis TTL；每次收到增量都会续期。
  const liveDeltaTtlMs = Number(process.env.AIOPS_LIVE_DELTA_TTL_MS ?? 120_000)
  // 多实例部署时每个副本设置唯一值（K8s 可用 POD_NAME），启动回收只处理本实例的任务。
  const instanceId = process.env.AIOPS_INSTANCE_ID?.trim() || undefined
  // 进程角色：api 只接 HTTP、不跑任务；worker 只消费队列、不监听端口；all 保持单进程旧行为。
  const role = parseRole(process.env.AIOPS_ROLE)
  if (role !== 'all' && process.env.AIOPS_TASK_QUEUE !== '1') {
    log.warn('拆分角色必须开启持久化任务队列，已按开启处理', { role })
  }
  const approvalPollMs = Number(process.env.AIOPS_APPROVAL_POLL_MS ?? 2000)
  // 默认禁止自批；只有显式设置 AIOPS_ALLOW_ADMIN_SELF_APPROVAL=1 才允许 admin 自批。
  const allowAdminSelfApproval = process.env.AIOPS_ALLOW_ADMIN_SELF_APPROVAL === '1'
  // 持久化任务队列：默认关闭保持旧行为；api/worker 拆分时强制开启，API 只入队不执行。
  const taskQueue = role === 'api' || role === 'worker' ? true : process.env.AIOPS_TASK_QUEUE === '1'
  const taskWorkerConcurrency = Number(process.env.AIOPS_TASK_WORKER_CONCURRENCY ?? 8)
  const taskQueuePollMs = Number(process.env.AIOPS_TASK_QUEUE_POLL_MS ?? 1000)
  // 执行实例心跳：worker 进程定期续写，主副本据此回收执行者已经消失的孤儿任务。
  const runnerHeartbeatMs = Number(process.env.AIOPS_RUNNER_HEARTBEAT_MS ?? 10_000)
  const runnerStaleMs = Number(process.env.AIOPS_RUNNER_STALE_MS ?? 60_000)
  // 优雅退出等待任务自然结束的时间；超时后中止并标失败。
  const taskDrainMs = Number(process.env.AIOPS_TASK_DRAIN_MS ?? 15_000)
  // 资产探测并发和 TCP 预检超时：资产变多时调大并发，预检 0 关闭（直接走 SSH）。
  const assetProbeConcurrency = Number(process.env.AIOPS_ASSET_PROBE_CONCURRENCY ?? 8)
  const assetProbeTcpTimeoutMs = Number(process.env.AIOPS_ASSET_PROBE_TCP_MS ?? 3_000)
  // 后台选主：资产探测、健康事件和通知去重只由主副本产生。
  const leader = new LeaderElector(
    store,
    'aiops:background-leader',
    `${instanceId ?? 'local'}:${process.pid}:${randomUUID().slice(0, 8)}`,
  )
  await leader.start()
  const platform = new Platform({
    actors: auth.actors,
    skills,
    tools: startup.tools,
    knowledge,
    mcpStore,
    assets,
    credentials,
    assetProbes,
    ...(Number.isFinite(assetProbeConcurrency) ? { assetProbeConcurrency } : {}),
    ...(Number.isFinite(assetProbeTcpTimeoutMs) ? { assetProbeTcpTimeoutMs } : {}),
    store,
    rebuildTools: buildTools,
    buildServerTools,
    mcpErrors: startup.mcpErrors,
    toolPolicies,
    alertSources,
    publicUrl,
    notifyTargets,
    ...(redis ? { redis } : {}),
    ...(Number.isFinite(liveDeltaTtlMs) ? { liveDeltaTtlMs } : {}),
    ...(Number.isFinite(alertMaxConcurrency) ? { alertMaxConcurrency } : {}),
    ...(Number.isFinite(approvalTtlMs) ? { approvalTtlMs } : {}),
    ...(instanceId ? { instanceId } : {}),
    ...(Number.isFinite(approvalPollMs) ? { approvalPollMs } : {}),
    allowAdminSelfApproval,
    workerEnabled: role !== 'api',
    isLeader: () => leader.isLeader(),
    ...(taskQueue
      ? {
          taskQueue: true,
          ...(Number.isFinite(taskWorkerConcurrency) ? { taskWorkerConcurrency } : {}),
          ...(Number.isFinite(taskQueuePollMs) ? { taskQueuePollMs } : {}),
          ...(Number.isFinite(runnerHeartbeatMs) ? { runnerHeartbeatMs } : {}),
          ...(Number.isFinite(runnerStaleMs) ? { runnerStaleMs } : {}),
        }
      : {}),
    ...(Number.isFinite(taskDrainMs) ? { taskDrainMs } : {}),
    ...(process.env.AIOPS_MODEL_DISABLE === '1' ? {} : { modelResolver: models }),
    redactionMode: () => models.redaction(),
    agentMaxStepsResolver: () => modelProviders.getAgentMaxSteps(),
    ...(agentLimits.maxSteps !== undefined ? { agentMaxSteps: agentLimits.maxSteps } : {}),
    ...(agentLimits.toolOutputChars !== undefined ? { agentToolOutputChars: agentLimits.toolOutputChars } : {}),
    notify,
    audit,
    securityEvent,
  })
  await platform.loadToolPolicies()
  // 钉钉单聊机器人：只在主副本维持 Stream 连接；非主副本和停用状态都保持断开。
  const dingtalkBotManager = new DingTalkBotManager({
    store: dingtalkBot,
    platform,
    taskNotifications: store,
    publicUrl,
    isLeader: () => leader.isLeader(),
  })
  const syncDingTalk = (): void => {
    void dingtalkBotManager.sync().catch((error) => log.warn('同步钉钉机器人配置失败', { error }))
  }
  void syncDingTalk()
  const dingtalkSyncTimer = setInterval(syncDingTalk, 5_000)
  dingtalkSyncTimer.unref?.()
  if (role !== 'api') {
    // 队列模式先回收 running/等审批的中断任务，再启动 worker 继续消费残留的 queued 任务。
    // worker 没设实例号时回收会覆盖所有副本的任务，必须跳过；单进程 all 保持原来的全量回收。
    if (role === 'worker' && !instanceId) {
      log.warn('worker 未设置 AIOPS_INSTANCE_ID，已跳过启动回收以免误杀其他副本的任务')
    } else {
      await platform.recoverInterruptedTasks()
    }
    platform.startTaskWorkers()
    // 心跳必须在启动回收之后才开始，否则中断任务可能被当成仍有执行者。
    platform.startRunnerHeartbeat()
  }
  // 孤儿任务回收：只有主副本执行，咨询锁避免选主切换瞬间重复处理。
  // 定时器所有角色都挂：选主结果可能是 api 进程，不能假设 leader 一定是 worker。
  const orphanReapMs = orphanReaperIntervalMs(taskQueue, process.env.AIOPS_ORPHAN_REAP_MS)
  if (orphanReapMs !== undefined) {
    const reapOrphans = () => {
      if (!leader.isLeader()) return
      void exclusive('aiops:orphan-reap', () => platform.reapOrphanTasks()).catch((error) =>
        log.error('孤儿任务回收失败', { error }),
      )
    }
    const timer = setInterval(reapOrphans, orphanReapMs)
    timer.unref?.()
  }
  // 多副本配置同步：其他副本改了 MCP 连接或工具策略，本进程按签名变化重建。
  const syncMs = Number(process.env.AIOPS_CONFIG_SYNC_MS ?? 10_000)
  if (Number.isFinite(syncMs) && syncMs > 0) {
    const sync = () =>
      platform.syncSharedConfig().catch((error) => log.warn('多副本配置同步失败', { error }))
    void sync()
    const timer = setInterval(sync, Math.max(2_000, syncMs))
    timer.unref?.()
  }
  // 非主副本从数据库刷新资产探测结果；主副本自己探测，避免刷新覆盖本轮中间结果。
  const refreshProbes = () => {
    if (leader.isLeader()) return
    void platform.refreshAssetProbes().catch((error) => log.warn('资产探测结果同步失败', { error }))
  }
  void refreshProbes()
  const probeSyncTimer = setInterval(refreshProbes, 10_000)
  probeSyncTimer.unref?.()
  // 后台任务在多实例下用 MySQL 咨询锁串行化；拿不到锁就直接跳过，不排队。
  const exclusive = async (name: string, fn: () => Promise<unknown>) => {
    await store.withAdvisoryLock(name, fn)
  }
  // 挂起审批过期：启动先跑一次，之后每分钟一次；AIOPS_APPROVAL_TTL_MS=0 关闭。
  if (Number.isFinite(approvalTtlMs) && approvalTtlMs > 0) {
    void exclusive('aiops:approval-expiry', () => platform.expireApprovals()).catch((error) =>
      log.error('审批过期检查失败', { error }),
    )
    const timer = setInterval(() => {
      void exclusive('aiops:approval-expiry', () => platform.expireApprovals()).catch((error) =>
        log.error('审批过期检查失败', { error }),
      )
    }, 60_000)
    timer.unref?.()
  }
  // 外部会话兜底收尾：客户端断开时进程内空闲计时器会丢，按最后活动时间补一次；
  // 阈值取空闲结束时间的 2 倍（默认 240 秒），每 30 秒扫一次，多实例用咨询锁串行。
  const idleFinishMs = Number(process.env.AIOPS_IDLE_FINISH_MS ?? 120_000)
  const staleIdleMs = Number.isFinite(idleFinishMs) && idleFinishMs > 0 ? Math.max(idleFinishMs * 2, 60_000) : 240_000
  const reapStale = () =>
    exclusive('aiops:stale-task-reap', () => platform.reapStaleExternalTasks(new Date(), staleIdleMs)).catch((error) =>
      log.error('外部任务兜底收尾失败', { error }),
    )
  void reapStale()
  const reapTimer = setInterval(() => {
    void reapStale()
  }, 30_000)
  reapTimer.unref?.()
  // 保留期清理：默认任务 30 天、安全事件 90 天、API key 30 天，每 6 小时一次；设 0 关闭对应清理。
  const taskRetentionDays = Number(process.env.AIOPS_TASK_RETENTION_DAYS ?? 30)
  const eventRetentionDays = Number(process.env.AIOPS_EVENT_RETENTION_DAYS ?? 90)
  const apiKeyRetentionDays = Number(process.env.AIOPS_API_KEY_RETENTION_DAYS ?? 30)
  const apiKeyRemindDays = Number(process.env.AIOPS_API_KEY_REMIND_DAYS ?? 7)
  // 提醒只在进程内去重；多实例由咨询锁保证同一轮只有一个实例发送。
  const remindedKeys = new Set<string>()
  const cleanup = async () => {
    if (Number.isFinite(taskRetentionDays) && taskRetentionDays > 0) {
      await platform.cleanupTasks(new Date(Date.now() - taskRetentionDays * 86_400_000).toISOString())
    }
    if (!auth.service) return
    if (Number.isFinite(eventRetentionDays) && eventRetentionDays > 0) {
      await auth.service.cleanupSecurityEvents(new Date(Date.now() - eventRetentionDays * 86_400_000).toISOString())
    }
    await auth.service.cleanupSessions()
    await auth.service.cleanupLoginFailures()
    if (Number.isFinite(apiKeyRetentionDays) && apiKeyRetentionDays > 0) {
      await auth.service.cleanupApiKeys(new Date(Date.now() - apiKeyRetentionDays * 86_400_000).toISOString())
    }
    if (Number.isFinite(apiKeyRemindDays) && apiKeyRemindDays > 0) {
      const usernames = new Map((await auth.service.listUsers()).map((user) => [user.id, user.username]))
      for (const key of await auth.service.expiringApiKeys(apiKeyRemindDays)) {
        if (remindedKeys.has(key.id)) continue
        remindedKeys.add(key.id)
        notify({
          type: 'api_key.expiring',
          title: 'API key 即将过期',
          text: `用户 ${usernames.get(key.userId) ?? key.userId} 的 API key「${key.name}」将在 ${key.expiresAt} 过期，请轮换或重新签发。`,
          dedupeKey: `api_key.expiring:${key.id}`,
          detail: {
            keyId: key.id,
            keyName: key.name,
            username: usernames.get(key.userId) ?? key.userId,
            expiresAt: key.expiresAt ?? '',
          },
        })
      }
    }
  }
  void exclusive('aiops:retention-cleanup', cleanup).catch((error) => log.error('保留期清理失败', { error }))
  const cleanupTimer = setInterval(() => {
    void exclusive('aiops:retention-cleanup', cleanup).catch((error) => log.error('保留期清理失败', { error }))
  }, 6 * 60 * 60 * 1000)
  cleanupTimer.unref?.()
  // 后台巡检：默认 30 秒一次；AIOPS_MCP_HEALTH_MS=0 可关闭。
  const healthIntervalMs = Number(process.env.AIOPS_MCP_HEALTH_MS ?? 30_000)
  if (Number.isFinite(healthIntervalMs) && healthIntervalMs > 0) {
    void platform.checkMcpHealth().catch(() => undefined)
    const timer = setInterval(() => {
      void platform.checkMcpHealth().catch(() => undefined)
    }, healthIntervalMs)
    timer.unref?.()
  }
  // 资产连接测试：对配置齐全的资产真实登录一次 SSH（含跳板机和主机密钥校验），
  // 默认 10 分钟一次，最低 1 分钟；=0 关闭。
  const probeEnv = Number(process.env.AIOPS_ASSET_PROBE_MS ?? 600_000)
  const assetProbeMs = Number.isFinite(probeEnv) && probeEnv > 0 ? Math.max(60_000, probeEnv) : 0
  if (assetProbeMs > 0) {
    const probe = (): boolean => {
      // 只有主副本发起真实 SSH，结果落库后其他副本按 10 秒周期读取。
      if (!leader.isLeader()) return false
      void platform.probeAssets().catch((error) => log.warn('资产连接测试失败', { error }))
      return true
    }
    // 重启后旧租约可能还没过期（TTL 30 秒），15 秒时不一定已经是主副本；
    // 前 5 分钟每 15 秒补一次，拿到主身份就立刻跑首轮，不用等满 10 分钟周期。
    let attempts = 0
    const bootstrap = setInterval(() => {
      attempts += 1
      if (probe() || attempts >= 20) clearInterval(bootstrap)
    }, 15_000)
    bootstrap.unref?.()
    const timer = setInterval(() => {
      probe()
    }, assetProbeMs)
    timer.unref?.()
  }
  const host = process.env.AIOPS_HOST || text(config.host ?? '127.0.0.1', 'host')
  const port = Number(process.env.AIOPS_PORT || config.port || 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port 不合法')
  return {
    platform,
    role,
    host,
    port,
    internalToken,
    ...(auth.service ? { auth: auth.service } : {}),
    allowActorHeader: process.env.AIOPS_ALLOW_ACTOR_HEADER === '1',
    secureCookies: process.env.AIOPS_COOKIE_SECURE === '1',
    modelProviders,
    models,
    ...(agentLimits.maxSteps !== undefined ? { agentMaxStepsFallback: agentLimits.maxSteps } : {}),
    notifications,
    notifier,
    dingtalkBot,
    dingtalkBotManager,
    ...(redis ? { redis } : {}),
  }
}

/**
 * AIOPS_AUTH=local 时启用账号认证：用户从 MySQL 读取，空库时可用
 * AIOPS_ADMIN_USERNAME / AIOPS_ADMIN_PASSWORD 建第一个管理员。
 * 不设置时保持原来的 x-actor-id 本机模式。
 */
async function buildAuth(
  store: Store,
  fallbackActors: Actor[],
  redis?: RedisCoordinator,
): Promise<{ actors: Actor[]; service?: AuthService }> {
  if (process.env.AIOPS_AUTH !== 'local') return { actors: fallbackActors }
  if (!isAuthStore(store)) throw new Error('AIOPS_AUTH=local 需要 MySQL 认证存储')
  const service = new AuthService(store, {
    ...(process.env.AIOPS_SESSION_IDLE_MS ? { sessionIdleMs: Number(process.env.AIOPS_SESSION_IDLE_MS) } : {}),
    ...(process.env.AIOPS_SESSION_ABSOLUTE_MS ? { sessionAbsoluteMs: Number(process.env.AIOPS_SESSION_ABSOLUTE_MS) } : {}),
    ...(process.env.AIOPS_SESSION_CACHE_MS ? { sessionCacheMs: Number(process.env.AIOPS_SESSION_CACHE_MS) } : {}),
    ...(process.env.AIOPS_LOGIN_MAX_FAILURES ? { maxLoginFailures: Number(process.env.AIOPS_LOGIN_MAX_FAILURES) } : {}),
    ...(redis ? { onInvalidate: (change) => publishAuthInvalidation(redis, change) } : {}),
  })
  let users = await service.listUsers()
  if (users.length === 0) {
    const password = process.env.AIOPS_ADMIN_PASSWORD
    if (!password) {
      log.warn('没有本地用户，无法登录账号模式；请设置 AIOPS_ADMIN_USERNAME / AIOPS_ADMIN_PASSWORD 后重启')
    } else {
      try {
        await service.createUser({
          username: process.env.AIOPS_ADMIN_USERNAME ?? 'admin',
          displayName: 'Administrator',
          password,
          roles: ['admin', 'operator', 'approver'],
          mustChangePassword: true,
        })
      } catch (error) {
        // API 和 worker 同时启动时只有一方能建出管理员，另一方按已有账号继续。
        log.warn('初始化管理员失败，按已有账号继续', { error })
      }
      users = await service.listUsers()
      if (users.length === 0) throw new Error('没有本地用户，且管理员初始化失败')
    }
  }
  return {
    service,
    actors: users
      .filter((user) => user.status === 'active')
      .map((user) => ({ id: user.id, name: user.displayName, roles: [...user.roles] })),
  }
}

async function createMySqlStore(config: Record<string, unknown>): Promise<Store> {
  const database = isRecord(config.database) ? config.database : {}
  const host = process.env.AIOPS_DB_HOST ?? text(database.host ?? '127.0.0.1', 'database.host')
  const port = Number(process.env.AIOPS_DB_PORT ?? database.port ?? 3306)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('database.port 不合法')
  const user = process.env.AIOPS_DB_USER ?? text(database.user, 'database.user')
  const password = process.env.AIOPS_DB_PASSWORD ?? text(database.password, 'database.password')
  const name = process.env.AIOPS_DB_NAME ?? text(database.database, 'database.database')
  const connectionLimit = Number(process.env.AIOPS_DB_POOL_SIZE ?? 50)
  if (!Number.isInteger(connectionLimit) || connectionLimit < 1) throw new Error('AIOPS_DB_POOL_SIZE 必须是正整数')
  const queueLimit = Number(process.env.AIOPS_DB_QUEUE_LIMIT ?? 500)
  if (!Number.isInteger(queueLimit) || queueLimit < 0) throw new Error('AIOPS_DB_QUEUE_LIMIT 必须是非负整数')
  const store = new MySqlStore({ host, port, user, password, database: name, connectionLimit, queueLimit })
  // 容器编排里 MySQL 往往比平台晚就绪；有限重试，超时才退出，避免容器反复重启。
  const timeoutMs = Number(process.env.AIOPS_DB_CONNECT_TIMEOUT_MS ?? 60_000)
  const retryMs = Number(process.env.AIOPS_DB_RETRY_MS ?? 1_000)
  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 60_000)
  for (;;) {
    try {
      await store.init()
      return store
    } catch (error) {
      if (Date.now() >= deadline) {
        await store.close().catch(() => undefined)
        throw error
      }
      log.warn('MySQL 未就绪，稍后重试', {
        host,
        port,
        database: name,
        error: error instanceof Error ? error.message : String(error),
      })
      await new Promise((resolve) => setTimeout(resolve, Number.isFinite(retryMs) && retryMs > 0 ? retryMs : 1000))
    }
  }
}

function parseRole(value: string | undefined): ProcessRole {
  const role = value?.trim()
  if (!role || role === 'all') return 'all'
  if (role === 'api' || role === 'worker') return role
  throw new Error('AIOPS_ROLE 只能是 all、api 或 worker')
}

/**
 * 孤儿回收定时器只取决于持久化队列，不区分角色：选主结果可能是 api 进程，
 * 如果只有 worker 挂定时器，api 当主时孤儿任务就永远没人回收。
 * 返回 undefined 表示关闭，否则是实际使用的扫描间隔。
 */
export function orphanReaperIntervalMs(taskQueue: boolean, raw: string | undefined): number | undefined {
  const ms = Number(raw ?? 15_000)
  if (!taskQueue || !Number.isFinite(ms) || ms <= 0) return undefined
  return Math.max(5_000, ms)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 平台任务执行器是可选的：配置了 OpenAI 兼容端点就走模型循环，否则维持 playbook。
 * API key 只从环境变量读，避免明文进 config；AIOPS_MODEL_DISABLE=1 可强制关闭。
 */
function buildAgentModel(value: unknown): {
  model?: ChatModel
  name?: string
  maxSteps?: number
  toolOutputChars?: number
  inputCostPer1M?: number
  outputCostPer1M?: number
  currency?: string
} {
  if (process.env.AIOPS_MODEL_DISABLE === '1') return {}
  const raw = isRecord(value) ? value : undefined
  if (value !== undefined && !raw) throw new Error('model 配置必须是对象')
  const baseUrl = process.env.AIOPS_MODEL_BASE_URL ?? optionalText(raw?.baseUrl)
  const name = process.env.AIOPS_MODEL_NAME ?? optionalText(raw?.name)
  if (!baseUrl && !name) return {}
  if (!baseUrl || !name) {
    throw new Error('model 配置不完整：baseUrl 和 name 必须同时设置')
  }
  const keyEnv = process.env.AIOPS_MODEL_API_KEY_ENV ?? optionalText(raw?.apiKeyEnv) ?? 'AIOPS_MODEL_API_KEY'
  const apiKey = process.env[keyEnv]
  if (!apiKey) {
    log.warn('平台任务执行器缺少模型 API key，将不带 Authorization 调用端点', { keyEnv })
  }
  const timeoutMs = Number(process.env.AIOPS_MODEL_TIMEOUT_MS ?? raw?.timeoutMs ?? 120_000)
  const maxTokens = Number(process.env.AIOPS_MODEL_MAX_TOKENS ?? raw?.maxTokens ?? 4096)
  const temperature = Number(process.env.AIOPS_MODEL_TEMPERATURE ?? raw?.temperature ?? 0.2)
  const envMaxSteps = process.env.AIOPS_MODEL_MAX_STEPS?.trim()
  const maxSteps = envMaxSteps ? Number(envMaxSteps) : Number(raw?.maxSteps ?? 8)
  const toolOutputChars = Number(
    process.env.AIOPS_MODEL_TOOL_OUTPUT_CHARS ?? raw?.toolOutputChars ?? 12_000,
  )
  const stream = process.env.AIOPS_MODEL_STREAM !== '0' && raw?.stream !== false
  const maxRetries = Number(process.env.AIOPS_MODEL_MAX_RETRIES ?? raw?.maxRetries ?? 2)
  const retryBackoffMs = Number(process.env.AIOPS_MODEL_RETRY_BACKOFF_MS ?? raw?.retryBackoffMs ?? 500)
  const inputCostPer1M = optionalCost(process.env.AIOPS_MODEL_INPUT_COST_PER_1M ?? raw?.inputCostPer1M)
  const outputCostPer1M = optionalCost(process.env.AIOPS_MODEL_OUTPUT_COST_PER_1M ?? raw?.outputCostPer1M)
  const currency = process.env.AIOPS_MODEL_CURRENCY ?? optionalText(raw?.currency)
  return {
    model: new OpenAiCompatibleModel({
      baseUrl,
      model: name,
      ...(apiKey ? { apiKey } : {}),
      ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
      ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
      ...(Number.isFinite(temperature) ? { temperature } : {}),
      stream,
      ...(Number.isFinite(maxRetries) && maxRetries >= 0 ? { maxRetries } : {}),
      ...(Number.isFinite(retryBackoffMs) && retryBackoffMs >= 0 ? { retryBackoffMs } : {}),
    }),
    name,
    ...(Number.isFinite(maxSteps) ? { maxSteps } : {}),
    ...(Number.isFinite(toolOutputChars) ? { toolOutputChars } : {}),
    ...(inputCostPer1M !== undefined ? { inputCostPer1M } : {}),
    ...(outputCostPer1M !== undefined ? { outputCostPer1M } : {}),
    ...(currency ? { currency } : {}),
  }
}

/**
 * 平台任务的步骤上限和工具输出截断：优先用模型配置里的值，其次用环境变量。
 * provider 模式没有 `model` 配置，环境变量是唯一来源。
 */
export function resolveAgentLimits(
  agent: { maxSteps?: number; toolOutputChars?: number },
  env: NodeJS.ProcessEnv = process.env,
): { maxSteps?: number; toolOutputChars?: number } {
  // 环境变量 0 与页面一致，表示不限制步骤。
  const envMaxSteps = env.AIOPS_MODEL_MAX_STEPS?.trim()
  const maxSteps = agent.maxSteps ?? (envMaxSteps === '0' ? 0 : optionalPositiveInt(envMaxSteps))
  const toolOutputChars = agent.toolOutputChars ?? optionalPositiveInt(env.AIOPS_MODEL_TOOL_OUTPUT_CHARS)
  return {
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(toolOutputChars !== undefined ? { toolOutputChars } : {}),
  }
}

function optionalPositiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !value.trim()) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function optionalCost(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : undefined
  return number !== undefined && Number.isFinite(number) && number >= 0 ? number : undefined
}

async function buildKnowledge(value: unknown): Promise<KnowledgeProvider> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('knowledge 配置不合法')
  const knowledge = value as Record<string, unknown>
  const provider = text(knowledge.provider, 'knowledge.provider')
  if (provider === 'local') {
    // 共享存储（NFS/OSS/PV）挂载点通常由部署环境决定，用环境变量覆盖配置文件。
    const root = resolvePath(optionalText(process.env.AIOPS_KNOWLEDGE_ROOT) ?? text(knowledge.root, 'knowledge.root'))
    const seed = optionalText(process.env.AIOPS_KNOWLEDGE_SEED) ?? optionalText(knowledge.seed)
    if (seed) await seedKnowledge(root, resolvePath(seed))
    return new LocalKnowledgeProvider(root)
  }
  if (provider !== 'ragflow' && provider !== 'dify' && provider !== 'generic') {
    throw new Error(`不支持的知识库 provider: ${provider}`)
  }
  return new HttpKnowledgeProvider({
    kind: provider,
    baseUrl: text(knowledge.baseUrl, 'knowledge.baseUrl'),
    apiKey: optionalText(knowledge.apiKey),
    datasetId: optionalText(knowledge.datasetId),
  })
}

async function seedKnowledge(root: string, seed: string): Promise<void> {
  await mkdir(root, { recursive: true })
  const existing = await readdir(root)
  if (existing.some((name) => name.endsWith('.md'))) return
  let names: string[]
  try {
    names = await readdir(seed)
  } catch {
    // seed 目录不存在时允许从空知识库开始。
    return
  }
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    try {
      // 多个副本同时首次启动时，同一个文件只让一个副本创建，避免互相覆盖。
      await copyFile(path.join(seed, name), path.join(root, name), constants.COPYFILE_EXCL)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
  }
}

function parseActors(value: unknown): Actor[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('actors 不能为空')
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('actor 不合法')
    const actor = item as Record<string, unknown>
    const roles = Array.isArray(actor.roles)
      ? actor.roles.filter((role): role is Role =>
          role === 'viewer' || role === 'operator' || role === 'approver' || role === 'auditor' || role === 'admin')
      : []
    if (roles.length === 0) throw new Error(`actor ${String(actor.id)} 缺少角色`)
    return { id: text(actor.id, 'actor.id'), name: text(actor.name, 'actor.name'), roles }
  })
}

function resolvePath(value: string): string {
  return path.resolve(process.cwd(), value)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`)
  return value.trim()
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) return undefined
  return value.trim()
}
