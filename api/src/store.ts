import type { AssetProbeResult } from './asset-probe.ts'
import { MemoryAuthStore } from './auth-store.ts'
import type { Approval, AuditRecord, Task, TaskEvent, TaskNotificationRecord } from './types.ts'

export type ApprovalDecision = 'approved' | 'rejected'

/**
 * 任务分页查询。可见性在这里下推：seeAll=false 时只返回 actorId 自己的任务；
 * approver=true 时额外包含存在审批记录的任务（与页面可见性规则一致）。
 */
export interface TaskQuery {
  status?: string
  ownerId?: string
  origin?: string
  /** 自由文本搜索：按空白拆词，每个词都要命中至少一个字段（AND），字段之间是 OR。 */
  q?: string
  actorId?: string
  seeAll?: boolean
  approver?: boolean
  limit?: number
  offset?: number
}

/** 任务可见性过滤；概览和列表必须使用同一套规则，不能把别人的任务数漏出去。 */
export type TaskVisibility = Pick<TaskQuery, 'actorId' | 'seeAll' | 'approver'>

/** 搜索词上限：太长或词太多会变成全表扫描的负担，前端同步限制 200 字符。 */
export const TASK_SEARCH_MAX_CHARS = 200
export const TASK_SEARCH_MAX_TERMS = 8

/**
 * 把搜索串拆成小写词：同一段空白算一个分隔符，重复词去掉，最多 8 个。
 * 多词是 AND 语义（页面输入「shop 502」表示两个词都要出现），单词内部不做分词。
 */
export function taskSearchTerms(q: string | undefined): string[] {
  if (!q) return []
  const seen = new Set<string>()
  const terms: string[] = []
  for (const term of q.toLowerCase().split(/\s+/)) {
    if (!term || seen.has(term)) continue
    seen.add(term)
    terms.push(term)
    if (terms.length >= TASK_SEARCH_MAX_TERMS) break
  }
  return terms
}

/** 可搜索字段与顺序保持一致；结果和错误不参与搜索，避免对 MEDIUMTEXT 做全表扫描。 */
const TASK_SEARCH_TEXT = (task: Task): string =>
  [
    task.id,
    task.title,
    task.prompt,
    task.skill,
    task.ownerId,
    task.origin,
    task.alertSourceId,
    task.incidentId,
    task.provider,
    task.model,
  ]
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .join('\n')
    .toLowerCase()

function taskMatchesSearch(task: Task, terms: string[]): boolean {
  if (terms.length === 0) return true
  const text = TASK_SEARCH_TEXT(task)
  return terms.every((term) => text.includes(term))
}

export interface ApprovalQuery {
  status?: string
  taskId?: string
  /** admin/auditor/approver 看全部；其他人只看自己发起或自己任务下的审批。 */
  actorId?: string
  seeAll?: boolean
  limit?: number
  offset?: number
}

export interface QueryPage<T> {
  items: T[]
  total: number
}

/**
 * 远程 /mcp 会话的最小持久化状态。
 * 会话本身不保存模型上下文，只有当前任务号和是否自动任务；
 * 落库后任意副本都能接续同一个 DSH 会话，多实例不再要求粘性。
 */
export interface McpSessionRecord {
  id: string
  actorId: string
  taskId: string
  autoTask: boolean
  createdAt: string
  lastSeenAt: string
}

/**
 * 任务执行实例的存活心跳。每个能领取任务的进程定期续写 last_seen_at；
 * 主副本据此判断某条 running/awaiting_approval 任务的执行者是否已经消失。
 * 心跳只用于判定孤儿任务，不承担任务归属或调度职责。
 */
export interface TaskRunnerRecord {
  runnerId: string
  startedAt: string
  lastSeenAt: string
}

/** 一个事务或连接内的存储操作。 */
export interface StoreTx {
  saveTask(task: Task): Promise<void>
  getTask(id: string): Promise<Task | undefined>
  listTasks(): Promise<Task[]>
  appendEvent(event: TaskEvent): Promise<void>
  eventsFor(taskId: string): Promise<TaskEvent[]>
  saveApproval(approval: Approval): Promise<void>
  getApproval(id: string): Promise<Approval | undefined>
  listApprovals(): Promise<Approval[]>
  decideApproval(
    id: string,
    decision: ApprovalDecision,
    decidedBy: string,
    decidedAt: string,
    comment?: string,
  ): Promise<boolean>
  consumeApproval(id: string): Promise<boolean>
  appendAudit(audit: AuditRecord): Promise<void>
  auditsFor(taskId: string): Promise<AuditRecord[]>
  updateAudit(id: string, decision: AuditRecord['decision']): Promise<void>
}

export interface Store extends StoreTx {
  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T>
  /**
   * 任务队列：原子领取一条排队的平台任务（origin=web/alert），标成 running 并写 runnerId。
   * MySQL 用 FOR UPDATE SKIP LOCKED，多副本并发领取不会重复执行；没有可领取任务返回 undefined。
   * 外部 Agent 任务（dsh/api）不经过平台 worker，永远不会被领取。
   */
  claimQueuedTask(runnerId: string, now: string): Promise<Task | undefined>
  /**
   * 执行实例心跳：runnerId 和任务里的 runnerId 一致。有任务能力的进程定期续写；
   * 主副本根据 last_seen_at 回收孤儿任务。内存实现只保留进程内状态。
   */
  heartbeatTaskRunner(runnerId: string, now: string): Promise<void>
  /** 实例正常退出时删除心跳；仅在确认没有未结束任务时调用。 */
  deleteTaskRunner(runnerId: string): Promise<void>
  listTaskRunners(): Promise<TaskRunnerRecord[]>
  /** 清理已下线实例的历史心跳，避免表无限增长。 */
  pruneTaskRunnersBefore(cutoff: string): Promise<number>
  /** 回收孤儿任务用：只取平台本地执行中的任务，不拉整表。 */
  listActiveRunnerTasks(): Promise<Task[]>
  /**
   * 任务终态回推登记：机器人创建任务时写入，主副本轮询未发送记录，成功后标记。
   * 只存 botId/staffId 和任务号，不含消息正文。
   */
  saveTaskNotification(record: TaskNotificationRecord): Promise<void>
  listPendingTaskNotifications(limit: number): Promise<TaskNotificationRecord[]>
  markTaskNotificationSent(taskId: string, sentAt: string): Promise<void>
  /** 待审批提醒按审批 id 去重；同一任务后续产生新审批时再次提醒。 */
  markTaskNotificationApproval(taskId: string, approvalId: string): Promise<void>
  /** /mcp 会话：落库的只有任务上下文和最后活跃时间，任意副本都能接续。 */
  saveMcpSession(record: McpSessionRecord): Promise<void>
  getMcpSession(id: string): Promise<McpSessionRecord | undefined>
  deleteMcpSession(id: string): Promise<void>
  /** 超出会话数上限时删除最久未用的记录，返回被删除的记录供本进程收尾。 */
  pruneMcpSessions(keep: number): Promise<McpSessionRecord[]>
  /** 回收闲置超过 cutoff 的会话记录，返回被删除的记录供本进程收尾。 */
  purgeMcpSessionsBefore(cutoff: string): Promise<McpSessionRecord[]>
  /**
   * 跨副本租约：同一时刻只允许一个副本持有。持有者应在过期前续约；
   * 内存实现按进程内状态模拟，单进程部署永远拿得到。
   */
  tryAcquireLease(name: string, owner: string, ttlMs: number): Promise<boolean>
  /** 资产后台探测结果：选主副本写入，所有副本读取同一份，重启不清空。 */
  saveAssetProbe(result: AssetProbeResult): Promise<void>
  listAssetProbes(): Promise<AssetProbeResult[]>
  deleteAssetProbe(name: string): Promise<void>
  pruneAssetProbes(keep: string[]): Promise<void>
  /** 服务端分页：过滤、可见性、排序、COUNT 都在存储层完成。 */
  queryTasks(query: TaskQuery): Promise<QueryPage<Task>>
  queryApprovals(query: ApprovalQuery): Promise<QueryPage<Approval>>
  /**
   * 任务详情首屏只需要最近 N 条事件：MySQL 用 ORDER BY seq DESC LIMIT 下推，
   * 不把整段过程（工具返回可能几 MB）全部读进内存；内存实现等价切片。
   */
  recentEvents(taskId: string, limit: number): Promise<TaskEvent[]>
  countEvents(taskId: string): Promise<number>
  /** 单条事件详情：预览被截断时，页面按事件号按需拉完整内容。 */
  eventById(taskId: string, id: string): Promise<TaskEvent | undefined>
  /**
   * 跨实例互斥：拿到锁才执行 fn，拿不到返回 undefined。
   * MySQL 用 GET_LOCK；内存实现只保证单进程内互斥。
   */
  withAdvisoryLock<T>(name: string, fn: () => Promise<T>): Promise<T | undefined>
  /** 删除终态且 updatedAt 早于 cutoff 的任务及其事件、审批、审计。 */
  purgeTerminalTasksBefore(cutoff: string): Promise<number>
  /** /metrics 和总览用：按状态聚合，不把整表任务拉进内存。传 filter 时按可见性收口。 */
  countTasksByStatus(filter?: TaskVisibility): Promise<Record<string, number>>
  countApprovalsByStatus(): Promise<Record<string, number>>
  /** /metrics 用：MySQL 连接池用量；内存实现不提供。 */
  poolStats?(): DbPoolStats
  close(): Promise<void>
}

export interface DbPoolStats {
  connectionLimit: number
  total: number
  idle: number
  active: number
  queued: number
}

/** 测试和本地无数据库时的内存实现。 */
export class MemoryStore extends MemoryAuthStore implements Store {
  private tasks = new Map<string, Task>()
  private events: TaskEvent[] = []
  private approvals = new Map<string, Approval>()
  private audits: AuditRecord[] = []
  private locks = new Set<string>()
  private mcpSessions = new Map<string, McpSessionRecord>()
  private taskNotifications = new Map<string, TaskNotificationRecord>()
  private taskRunners = new Map<string, TaskRunnerRecord>()
  private leases = new Map<string, { owner: string; expiresAt: number }>()
  private assetProbes = new Map<string, AssetProbeResult>()

  async saveTask(task: Task): Promise<void> {
    this.tasks.set(task.id, structuredClone(task))
  }

  async getTask(id: string): Promise<Task | undefined> {
    const task = this.tasks.get(id)
    return task ? structuredClone(task) : undefined
  }

  async listTasks(): Promise<Task[]> {
    return [...this.tasks.values()].map((task) => structuredClone(task))
  }

  /** 内存实现没有并发事务，单进程内按创建时间取最早一条排队任务即可。 */
  async claimQueuedTask(runnerId: string, now: string): Promise<Task | undefined> {
    const queued = [...this.tasks.values()]
      .filter((task) => task.status === 'queued' && (task.origin === 'web' || task.origin === 'alert'))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    const task = queued[0]
    if (!task) return undefined
    task.status = 'running'
    task.runnerId = runnerId
    task.updatedAt = now
    return structuredClone(task)
  }

  async heartbeatTaskRunner(runnerId: string, now: string): Promise<void> {
    const current = this.taskRunners.get(runnerId)
    this.taskRunners.set(runnerId, {
      runnerId,
      startedAt: current?.startedAt ?? now,
      lastSeenAt: now,
    })
  }

  async deleteTaskRunner(runnerId: string): Promise<void> {
    this.taskRunners.delete(runnerId)
  }

  async listTaskRunners(): Promise<TaskRunnerRecord[]> {
    return [...this.taskRunners.values()].map((record) => structuredClone(record))
  }

  async pruneTaskRunnersBefore(cutoff: string): Promise<number> {
    let count = 0
    for (const [runnerId, record] of [...this.taskRunners]) {
      if (record.lastSeenAt < cutoff) {
        this.taskRunners.delete(runnerId)
        count += 1
      }
    }
    return count
  }

  async listActiveRunnerTasks(): Promise<Task[]> {
    return [...this.tasks.values()]
      .filter(
        (task) =>
          (task.origin === 'web' || task.origin === 'alert') &&
          (task.status === 'running' || task.status === 'awaiting_approval'),
      )
      .map((task) => structuredClone(task))
  }

  async saveTaskNotification(record: TaskNotificationRecord): Promise<void> {
    if (this.taskNotifications.has(record.taskId)) return
    this.taskNotifications.set(record.taskId, structuredClone(record))
  }

  async listPendingTaskNotifications(limit: number): Promise<TaskNotificationRecord[]> {
    return [...this.taskNotifications.values()]
      .filter((record) => !record.notifiedAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.taskId.localeCompare(b.taskId))
      .slice(0, Math.max(0, limit))
      .map((record) => structuredClone(record))
  }

  async markTaskNotificationSent(taskId: string, sentAt: string): Promise<void> {
    const record = this.taskNotifications.get(taskId)
    if (!record || record.notifiedAt) return
    record.notifiedAt = sentAt
    this.taskNotifications.set(taskId, record)
  }

  async markTaskNotificationApproval(taskId: string, approvalId: string): Promise<void> {
    const record = this.taskNotifications.get(taskId)
    if (!record || record.notifiedAt) return
    record.approvalNotifiedId = approvalId
    this.taskNotifications.set(taskId, record)
  }

  async saveMcpSession(record: McpSessionRecord): Promise<void> {
    this.mcpSessions.set(record.id, structuredClone(record))
  }

  async getMcpSession(id: string): Promise<McpSessionRecord | undefined> {
    const record = this.mcpSessions.get(id)
    return record ? structuredClone(record) : undefined
  }

  async deleteMcpSession(id: string): Promise<void> {
    this.mcpSessions.delete(id)
  }

  async pruneMcpSessions(keep: number): Promise<McpSessionRecord[]> {
    const oldest = [...this.mcpSessions.values()].sort(
      (a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt) || a.id.localeCompare(b.id),
    )
    const removed: McpSessionRecord[] = []
    while (oldest.length > keep) {
      const record = oldest.shift()
      if (!record) break
      this.mcpSessions.delete(record.id)
      removed.push(structuredClone(record))
    }
    return removed
  }

  async purgeMcpSessionsBefore(cutoff: string): Promise<McpSessionRecord[]> {
    const removed: McpSessionRecord[] = []
    for (const record of [...this.mcpSessions.values()]) {
      if (record.lastSeenAt < cutoff) {
        this.mcpSessions.delete(record.id)
        removed.push(structuredClone(record))
      }
    }
    return removed
  }

  async tryAcquireLease(name: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = Date.now()
    const current = this.leases.get(name)
    if (current && current.expiresAt >= now && current.owner !== owner) return false
    this.leases.set(name, { owner, expiresAt: now + ttlMs })
    return true
  }

  async saveAssetProbe(result: AssetProbeResult): Promise<void> {
    this.assetProbes.set(result.name, structuredClone(result))
  }

  async listAssetProbes(): Promise<AssetProbeResult[]> {
    return [...this.assetProbes.values()].map((item) => structuredClone(item))
  }

  async deleteAssetProbe(name: string): Promise<void> {
    this.assetProbes.delete(name)
  }

  async pruneAssetProbes(keep: string[]): Promise<void> {
    const names = new Set(keep)
    for (const name of [...this.assetProbes.keys()]) {
      if (!names.has(name)) this.assetProbes.delete(name)
    }
  }

  async appendEvent(event: TaskEvent): Promise<void> {
    this.events.push(structuredClone(event))
  }

  async eventsFor(taskId: string): Promise<TaskEvent[]> {
    return this.events.filter((event) => event.taskId === taskId).map((event) => structuredClone(event))
  }

  async recentEvents(taskId: string, limit: number): Promise<TaskEvent[]> {
    return this.events
      .filter((event) => event.taskId === taskId)
      .slice(-limit)
      .map((event) => structuredClone(event))
  }

  async countEvents(taskId: string): Promise<number> {
    return this.events.filter((event) => event.taskId === taskId).length
  }

  async eventById(taskId: string, id: string): Promise<TaskEvent | undefined> {
    const event = this.events.find((item) => item.taskId === taskId && item.id === id)
    return event ? structuredClone(event) : undefined
  }

  async saveApproval(approval: Approval): Promise<void> {
    this.approvals.set(approval.id, structuredClone(approval))
  }

  async getApproval(id: string): Promise<Approval | undefined> {
    const approval = this.approvals.get(id)
    return approval ? structuredClone(approval) : undefined
  }

  async listApprovals(): Promise<Approval[]> {
    return [...this.approvals.values()].map((approval) => structuredClone(approval))
  }

  async decideApproval(
    id: string,
    decision: ApprovalDecision,
    decidedBy: string,
    decidedAt: string,
    comment?: string,
  ): Promise<boolean> {
    const approval = this.approvals.get(id)
    if (!approval || approval.status !== 'pending') return false
    approval.status = decision
    approval.decidedBy = decidedBy
    approval.decidedAt = decidedAt
    if (comment?.trim()) approval.comment = comment.trim()
    return true
  }

  async consumeApproval(id: string): Promise<boolean> {
    const approval = this.approvals.get(id)
    if (!approval || approval.status !== 'approved' || approval.consumed) return false
    approval.consumed = true
    return true
  }

  async appendAudit(audit: AuditRecord): Promise<void> {
    this.audits.push(structuredClone(audit))
  }

  async auditsFor(taskId: string): Promise<AuditRecord[]> {
    return this.audits.filter((audit) => audit.taskId === taskId).map((audit) => structuredClone(audit))
  }

  async updateAudit(id: string, decision: AuditRecord['decision']): Promise<void> {
    const audit = this.audits.find((item) => item.id === id)
    if (audit) audit.decision = decision
  }

  async queryTasks(query: TaskQuery): Promise<QueryPage<Task>> {
    const approvalTaskIds = new Set([...this.approvals.values()].map((approval) => approval.taskId))
    const terms = taskSearchTerms(query.q)
    const filtered = [...this.tasks.values()].filter((task) => {
      if (query.status && task.status !== query.status) return false
      if (query.ownerId && task.ownerId !== query.ownerId) return false
      if (query.origin && task.origin !== query.origin) return false
      if (!taskMatchesSearch(task, terms)) return false
      if (query.seeAll) return true
      if (!query.actorId) return false
      if (task.ownerId === query.actorId) return true
      return query.approver === true && approvalTaskIds.has(task.id)
    })
    filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    const offset = Math.max(0, query.offset ?? 0)
    const items = query.limit === undefined ? filtered.slice(offset) : filtered.slice(offset, offset + query.limit)
    return { items: items.map((task) => structuredClone(task)), total: filtered.length }
  }

  async queryApprovals(query: ApprovalQuery): Promise<QueryPage<Approval>> {
    const ownedTaskIds = new Set(
      [...this.tasks.values()]
        .filter((task) => query.actorId !== undefined && task.ownerId === query.actorId)
        .map((task) => task.id),
    )
    const filtered = [...this.approvals.values()].filter((approval) => {
      if (query.status && approval.status !== query.status) return false
      if (query.taskId && approval.taskId !== query.taskId) return false
      if (query.seeAll) return true
      if (!query.actorId) return false
      return approval.requestedBy === query.actorId || ownedTaskIds.has(approval.taskId)
    })
    filtered.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt) || b.id.localeCompare(a.id))
    const offset = Math.max(0, query.offset ?? 0)
    const items = query.limit === undefined ? filtered.slice(offset) : filtered.slice(offset, offset + query.limit)
    return { items: items.map((approval) => structuredClone(approval)), total: filtered.length }
  }

  async withAdvisoryLock<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
    // 单进程内存实现没有其它实例，但同一进程的后台任务仍可能重叠；
    // 语义与 MySQL GET_LOCK(..., 0) 一致：拿不到锁直接返回 undefined。
    if (this.locks.has(name)) return undefined
    this.locks.add(name)
    try {
      return await fn()
    } finally {
      this.locks.delete(name)
    }
  }

  async countTasksByStatus(filter?: TaskVisibility): Promise<Record<string, number>> {
    const approvalTaskIds = filter && !filter.seeAll && filter.approver
      ? new Set([...this.approvals.values()].map((approval) => approval.taskId))
      : undefined
    const counts: Record<string, number> = {}
    for (const task of this.tasks.values()) {
      if (filter && !filter.seeAll) {
        if (!filter.actorId) continue
        if (task.ownerId !== filter.actorId && !approvalTaskIds?.has(task.id)) continue
      }
      counts[task.status] = (counts[task.status] ?? 0) + 1
    }
    return counts
  }

  async countApprovalsByStatus(): Promise<Record<string, number>> {
    const counts: Record<string, number> = {}
    for (const approval of this.approvals.values()) {
      counts[approval.status] = (counts[approval.status] ?? 0) + 1
    }
    return counts
  }

  async purgeTerminalTasksBefore(cutoff: string): Promise<number> {
    const terminal = new Set<Task['status']>(['succeeded', 'failed', 'cancelled'])
    const ids = new Set(
      [...this.tasks.values()]
        .filter((task) => terminal.has(task.status) && task.updatedAt < cutoff)
        .map((task) => task.id),
    )
    if (ids.size === 0) return 0
    for (const id of ids) this.tasks.delete(id)
    for (const id of ids) this.taskNotifications.delete(id)
    this.events = this.events.filter((event) => !ids.has(event.taskId))
    this.audits = this.audits.filter((audit) => !ids.has(audit.taskId))
    for (const [id, approval] of this.approvals) {
      if (ids.has(approval.taskId)) this.approvals.delete(id)
    }
    return ids.size
  }

  async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const tasks = new Map([...this.tasks].map(([key, value]) => [key, structuredClone(value)]))
    const events = structuredClone(this.events)
    const approvals = new Map([...this.approvals].map(([key, value]) => [key, structuredClone(value)]))
    const audits = structuredClone(this.audits)
    try {
      return await fn(this)
    } catch (error) {
      this.tasks = tasks
      this.events = events
      this.approvals = approvals
      this.audits = audits
      throw error
    }
  }

  async close(): Promise<void> {
    // 内存实现没有需要释放的资源。
  }
}