import { createHash } from 'node:crypto'
import { createPool, type Pool, type PoolConnection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'
import type {
  ApiKeyRecord,
  AuthStore,
  LoginFailureSummary,
  SecurityEventRecord,
  SessionRecord,
  UserRecord,
} from './auth-store.ts'
import type {
  ApprovalDecision,
  ApprovalQuery,
  McpSessionRecord,
  QueryPage,
  Store,
  StoreTx,
  TaskQuery,
  TaskRunnerRecord,
  TaskVisibility,
} from './store.ts'
import { taskSearchTerms } from './store.ts'
import type { AssetProbeResult } from './asset-probe.ts'
import { DocumentConflictError, MySqlDocumentBackend, type DocSnapshot, type JsonDocBackend } from './json-doc.ts'
import { isTransientDbError } from './db-errors.ts'
import { incCounter } from './metrics.ts'
import type {
  Approval,
  AuditDecision,
  AuditRecord,
  Risk,
  Role,
  Task,
  TaskEvent,
  TaskNotificationRecord,
  TaskOrigin,
  TaskStatus,
  TaskUsage,
} from './types.ts'

/** 不传 limit 时用一个足够大的定值，保持 ORDER BY 稳定性。 */
const ALL_ROWS = 4_294_967_295

/**
 * 任务搜索覆盖的列：固定白名单，列名直接拼进 SQL，新增字段要同步内存实现。
 * 不搜 result/error（MEDIUMTEXT，全表扫描代价太高）。
 */
const TASK_SEARCH_COLUMNS = [
  'id',
  'title',
  'prompt',
  'skill',
  'owner_id',
  'origin',
  'incident_id',
  'alert_source_id',
  'provider',
  'model',
] as const

/**
 * 任务可见性 SQL 片段。列表和总览计数必须共用这段逻辑，
 * 否则页面上的数字会和列表对不上，甚至把别人的任务数暴露出来。
 */
function taskVisibilityClause(query: TaskVisibility): {
  where: string[]
  params: unknown[]
  deny: boolean
} {
  if (query.seeAll) return { where: [], params: [], deny: false }
  if (!query.actorId) return { where: [], params: [], deny: true }
  if (query.approver) {
    return {
      where: ['(owner_id = ? OR EXISTS (SELECT 1 FROM approvals a WHERE a.task_id = tasks.id))'],
      params: [query.actorId],
      deny: false,
    }
  }
  return { where: ['owner_id = ?'], params: [query.actorId], deny: false }
}

function statusCounts(rows: RowDataPacket[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const row of rows) counts[String(row.status)] = Number(row.total ?? 0)
  return counts
}

export interface MySqlConfig {
  host: string
  port: number
  user: string
  password: string
  database: string
  /** 单进程连接池上限，默认 20；多副本时要结合 MySQL max_connections 留余量。 */
  connectionLimit?: number
  /** 池满后最多排队多少个请求，默认 100；0 表示不限制（过载时会无限等待）。 */
  queueLimit?: number
}

type Executor = Pool | PoolConnection

class MySqlBase implements StoreTx {
  /**
   * retryReads 只在连接池实例上开启；事务里的连接出错后事务已经不可继续，不能重试。
   */
  constructor(
    protected readonly db: Executor,
    private readonly retryReads = false,
  ) {}

  async saveTask(task: Task): Promise<void> {
    await this.run(
      `INSERT INTO tasks
        (id, session_id, owner_id, title, prompt, skill, status, origin, runner_id, alert_source_id,
         incident_id, provider, model, created_at, updated_at, result, error, \`usage\`)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        session_id=VALUES(session_id), owner_id=VALUES(owner_id), title=VALUES(title),
        prompt=VALUES(prompt), skill=VALUES(skill), status=VALUES(status), origin=VALUES(origin),
        runner_id=VALUES(runner_id), alert_source_id=VALUES(alert_source_id),
        incident_id=VALUES(incident_id),
        provider=VALUES(provider), model=VALUES(model),
        created_at=VALUES(created_at), updated_at=VALUES(updated_at),
        result=VALUES(result), error=VALUES(error), \`usage\`=VALUES(\`usage\`)`,
      [
        task.id,
        task.sessionId,
        task.ownerId,
        task.title,
        task.prompt,
        task.skill,
        task.status,
        task.origin ?? null,
        task.runnerId ?? null,
        task.alertSourceId ?? null,
        task.incidentId ?? null,
        task.provider ?? null,
        task.model ?? null,
        task.createdAt,
        task.updatedAt,
        task.result ?? null,
        task.error ?? null,
        task.usage ? JSON.stringify(task.usage) : null,
      ],
    )
  }

  async getTask(id: string): Promise<Task | undefined> {
    const rows = await this.rows('SELECT * FROM tasks WHERE id = ? LIMIT 1', [id])
    return rows[0] ? taskOf(rows[0]) : undefined
  }

  async listTasks(): Promise<Task[]> {
    const rows = await this.rows('SELECT * FROM tasks')
    return rows.map(taskOf)
  }

  async appendEvent(event: TaskEvent): Promise<void> {
    await this.run(
      'INSERT INTO task_events (id, task_id, type, at, data) VALUES (?, ?, ?, ?, ?)',
      [event.id, event.taskId, event.type, event.at, JSON.stringify(event.data ?? null)],
    )
  }

  async eventsFor(taskId: string): Promise<TaskEvent[]> {
    const rows = await this.rows('SELECT * FROM task_events WHERE task_id = ? ORDER BY seq ASC', [taskId])
    return rows.map(eventOf)
  }

  async recentEvents(taskId: string, limit: number): Promise<TaskEvent[]> {
    // 先只用索引取最近 N 条 seq，再按 seq 区间正序读回整行。
    // 不能在派生表里对包含 JSON 大字段的行排序：数据行一大会直接撞上 sort buffer 上限。
    const seqRows = await this.rows(
      'SELECT seq FROM task_events WHERE task_id = ? ORDER BY seq DESC LIMIT ?',
      [taskId, limit],
    )
    if (seqRows.length === 0) return []
    const oldest = seqRows[seqRows.length - 1]?.seq
    const rows = await this.rows(
      'SELECT * FROM task_events WHERE task_id = ? AND seq >= ? ORDER BY seq ASC',
      [taskId, oldest],
    )
    return rows.map(eventOf)
  }

  async countEvents(taskId: string): Promise<number> {
    const rows = await this.rows('SELECT COUNT(*) AS n FROM task_events WHERE task_id = ?', [taskId])
    return Number(rows[0]?.n ?? 0)
  }

  async eventById(taskId: string, id: string): Promise<TaskEvent | undefined> {
    const rows = await this.rows('SELECT * FROM task_events WHERE task_id = ? AND id = ? LIMIT 1', [taskId, id])
    return rows[0] ? eventOf(rows[0]) : undefined
  }

  async saveApproval(approval: Approval): Promise<void> {
    await this.run(
      `INSERT INTO approvals
        (id, task_id, owner_id, tool, args, args_hash, status, requested_by, requested_at, decided_by, decided_at, comment, consumed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        task_id=VALUES(task_id), owner_id=VALUES(owner_id), tool=VALUES(tool), args=VALUES(args),
        args_hash=VALUES(args_hash), status=VALUES(status), requested_by=VALUES(requested_by),
        requested_at=VALUES(requested_at), decided_by=VALUES(decided_by), decided_at=VALUES(decided_at),
        comment=VALUES(comment), consumed=VALUES(consumed)`,
      [
        approval.id,
        approval.taskId,
        approval.ownerId,
        approval.tool,
        JSON.stringify(approval.args ?? {}),
        approval.argsHash,
        approval.status,
        approval.requestedBy,
        approval.requestedAt,
        approval.decidedBy ?? null,
        approval.decidedAt ?? null,
        approval.comment ?? null,
        approval.consumed ? 1 : 0,
      ],
    )
  }

  async getApproval(id: string): Promise<Approval | undefined> {
    const rows = await this.rows('SELECT * FROM approvals WHERE id = ? LIMIT 1', [id])
    return rows[0] ? approvalOf(rows[0]) : undefined
  }

  async listApprovals(): Promise<Approval[]> {
    const rows = await this.rows('SELECT * FROM approvals')
    return rows.map(approvalOf)
  }

  async queryTasks(query: TaskQuery): Promise<QueryPage<Task>> {
    const visibility = taskVisibilityClause(query)
    if (visibility.deny) return { items: [], total: 0 }
    const where = [...visibility.where]
    const params = [...visibility.params]
    if (query.status) {
      where.push('status = ?')
      params.push(query.status)
    }
    if (query.ownerId) {
      where.push('owner_id = ?')
      params.push(query.ownerId)
    }
    if (query.origin) {
      where.push('origin = ?')
      params.push(query.origin)
    }
    // 每个词单独一组 OR：同一词可命中任一字段，词与词之间是 AND。
    // 表用 utf8mb4_0900_ai_ci，LOCATE 本身就不区分大小写；用占位符传值，不做字符串拼接。
    for (const term of taskSearchTerms(query.q)) {
      where.push(`(${TASK_SEARCH_COLUMNS.map((column) => `LOCATE(?, COALESCE(${column}, '')) > 0`).join(' OR ')})`)
      params.push(...TASK_SEARCH_COLUMNS.map(() => term))
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const countRows = await this.rows(`SELECT COUNT(*) AS total FROM tasks ${clause}`, params)
    const total = Number(countRows[0]?.total ?? 0)
    const limit = query.limit ?? ALL_ROWS
    const rows = await this.rows(
      `SELECT * FROM tasks ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, Math.max(0, query.offset ?? 0)],
    )
    return { items: rows.map(taskOf), total }
  }

  async queryApprovals(query: ApprovalQuery): Promise<QueryPage<Approval>> {
    const where: string[] = []
    const params: unknown[] = []
    if (query.status) {
      where.push('status = ?')
      params.push(query.status)
    }
    if (query.taskId) {
      where.push('task_id = ?')
      params.push(query.taskId)
    }
    if (!query.seeAll) {
      if (!query.actorId) return { items: [], total: 0 }
      where.push(
        '(requested_by = ? OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = approvals.task_id AND t.owner_id = ?))',
      )
      params.push(query.actorId, query.actorId)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const countRows = await this.rows(`SELECT COUNT(*) AS total FROM approvals ${clause}`, params)
    const total = Number(countRows[0]?.total ?? 0)
    const limit = query.limit ?? ALL_ROWS
    const rows = await this.rows(
      `SELECT * FROM approvals ${clause} ORDER BY requested_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, Math.max(0, query.offset ?? 0)],
    )
    return { items: rows.map(approvalOf), total }
  }

  async decideApproval(
    id: string,
    decision: ApprovalDecision,
    decidedBy: string,
    decidedAt: string,
    comment?: string,
  ): Promise<boolean> {
    const result = await this.run(
      `UPDATE approvals
       SET status = ?, decided_by = ?, decided_at = ?, comment = ?
       WHERE id = ? AND status = 'pending'`,
      [decision, decidedBy, decidedAt, comment?.trim() || null, id],
    )
    return result.affectedRows === 1
  }

  async consumeApproval(id: string): Promise<boolean> {
    const result = await this.run(
      `UPDATE approvals SET consumed = 1
       WHERE id = ? AND status = 'approved' AND consumed = 0`,
      [id],
    )
    return result.affectedRows === 1
  }

  async appendAudit(audit: AuditRecord): Promise<void> {
    await this.run(
      `INSERT INTO audit_records
        (id, task_id, actor_id, tool, risk, args, decision, approval_id, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        audit.id,
        audit.taskId,
        audit.actorId,
        audit.tool,
        audit.risk,
        JSON.stringify(audit.args ?? {}),
        audit.decision,
        audit.approvalId ?? null,
        audit.at,
      ],
    )
  }

  async auditsFor(taskId: string): Promise<AuditRecord[]> {
    const rows = await this.rows('SELECT * FROM audit_records WHERE task_id = ? ORDER BY seq ASC', [taskId])
    return rows.map(auditOf)
  }

  async updateAudit(id: string, decision: AuditRecord['decision']): Promise<void> {
    await this.run('UPDATE audit_records SET decision = ? WHERE id = ?', [decision, id])
  }

  protected async rows(sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
    try {
      const [result] = await this.db.query(sql, params)
      return result as RowDataPacket[]
    } catch (error) {
      // 只读查询遇到故障切换/连接被关可以安全重试一次；写路径不重试，交给 HTTP 503。
      if (!this.retryReads || !isTransientDbError(error)) throw error
      incCounter('aiops_db_read_retries_total', {})
      await new Promise((resolve) => setTimeout(resolve, 100))
      const [result] = await this.db.query(sql, params)
      return result as RowDataPacket[]
    }
  }

  protected async run(sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
    const [result] = await this.db.query(sql, params)
    return result as ResultSetHeader
  }
}

class MySqlTx extends MySqlBase {}

export class MySqlStore extends MySqlBase implements Store, AuthStore {
  private readonly pool: Pool

  constructor(config: MySqlConfig) {
    const connectionLimit = Number.isInteger(config.connectionLimit) && config.connectionLimit! > 0
      ? config.connectionLimit!
      : 50
    const queueLimit = Number.isInteger(config.queueLimit) && config.queueLimit! >= 0
      ? config.queueLimit!
      : 500
    const pool = createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      charset: 'utf8mb4',
      waitForConnections: true,
      connectionLimit,
      queueLimit,
      connectTimeout: 5_000,
      timezone: 'Z',
    })
    super(pool, true)
    this.pool = pool
  }

  /**
   * mysql2 没有公开池统计接口，只能读内部队列。字段名在 3.x 稳定；
   * 任何字段缺失都按 0 处理，绝不能让 /metrics 因为统计失败而 500。
   */
  poolStats(): { connectionLimit: number; total: number; idle: number; active: number; queued: number } {
    // mysql2/promise 的 Pool 只是包装层，真正的连接队列在 pool.pool 上。
    const internals = (this.pool as unknown as { pool?: unknown }).pool as
      | {
          _allConnections?: { length?: number }
          _freeConnections?: { length?: number }
          _connectionQueue?: { length?: number }
          config?: { connectionLimit?: number }
        }
      | undefined
    const total = internals?._allConnections?.length ?? 0
    const idle = internals?._freeConnections?.length ?? 0
    return {
      connectionLimit: internals?.config?.connectionLimit ?? 0,
      total,
      idle,
      active: Math.max(0, total - idle),
      queued: internals?._connectionQueue?.length ?? 0,
    }
  }

  /**
   * 原子领取排队任务：事务里 SELECT ... FOR UPDATE SKIP LOCKED 拿到一行后立即标 running。
   * SKIP LOCKED 让多个副本各领各的，不会互相等锁；所有写操作同一事务提交，进程崩溃时
   * 未提交的领取自动回滚，任务仍是 queued，重启后会再次被领取。
   */
  async claimQueuedTask(runnerId: string, now: string): Promise<Task | undefined> {
    const conn = await this.pool.getConnection()
    try {
      await conn.beginTransaction()
      const [rows] = await conn.query(
        `SELECT * FROM tasks
         WHERE status = 'queued' AND origin IN ('web', 'alert')
         ORDER BY created_at ASC, id ASC
         LIMIT 1 FOR UPDATE SKIP LOCKED`,
      )
      const row = Array.isArray(rows) ? (rows[0] as RowDataPacket | undefined) : undefined
      if (!row) {
        await conn.commit()
        return undefined
      }
      const task = taskOf(row)
      await conn.query(
        'UPDATE tasks SET status = ?, runner_id = ?, updated_at = ? WHERE id = ?',
        ['running', runnerId, now, task.id],
      )
      await conn.commit()
      task.status = 'running'
      task.runnerId = runnerId
      task.updatedAt = now
      return task
    } catch (error) {
      await conn.rollback().catch(() => undefined)
      throw error
    } finally {
      conn.release()
    }
  }

  async heartbeatTaskRunner(runnerId: string, now: string): Promise<void> {
    await this.run(
      `INSERT INTO task_runners (runner_id, started_at, last_seen_at) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE last_seen_at = VALUES(last_seen_at)`,
      [runnerId, now, now],
    )
  }

  async deleteTaskRunner(runnerId: string): Promise<void> {
    await this.run('DELETE FROM task_runners WHERE runner_id = ?', [runnerId])
  }

  async listTaskRunners(): Promise<TaskRunnerRecord[]> {
    const rows = await this.rows('SELECT runner_id, started_at, last_seen_at FROM task_runners')
    return rows.map((row) => ({
      runnerId: String(row.runner_id),
      startedAt: String(row.started_at),
      lastSeenAt: String(row.last_seen_at),
    }))
  }

  async pruneTaskRunnersBefore(cutoff: string): Promise<number> {
    const result = await this.run('DELETE FROM task_runners WHERE last_seen_at < ?', [cutoff])
    return result.affectedRows
  }

  async listActiveRunnerTasks(): Promise<Task[]> {
    const rows = await this.rows(
      `SELECT * FROM tasks
       WHERE status IN ('running', 'awaiting_approval') AND origin IN ('web', 'alert') AND runner_id IS NOT NULL`,
    )
    return rows.map(taskOf)
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS tasks (
        id VARCHAR(64) PRIMARY KEY,
        session_id VARCHAR(128) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        title VARCHAR(255) NOT NULL,
        prompt TEXT NOT NULL,
        skill VARCHAR(128) NOT NULL,
        status VARCHAR(32) NOT NULL,
        origin VARCHAR(16) NULL,
        runner_id VARCHAR(64) NULL,
        created_at VARCHAR(32) NOT NULL,
        updated_at VARCHAR(32) NOT NULL,
        result MEDIUMTEXT NULL,
        error TEXT NULL,
        KEY idx_tasks_status_created (status, created_at),
        KEY idx_tasks_owner_created (owner_id, created_at),
        KEY idx_tasks_runner_status (runner_id, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS task_events (
        seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        id VARCHAR(64) NOT NULL UNIQUE,
        task_id VARCHAR(64) NOT NULL,
        type VARCHAR(64) NOT NULL,
        at VARCHAR(32) NOT NULL,
        data JSON NULL,
        KEY idx_events_task_seq (task_id, seq)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS approvals (
        id VARCHAR(64) PRIMARY KEY,
        task_id VARCHAR(64) NOT NULL,
        owner_id VARCHAR(64) NOT NULL,
        tool VARCHAR(128) NOT NULL,
        args JSON NOT NULL,
        args_hash TEXT NOT NULL,
        status VARCHAR(16) NOT NULL,
        requested_by VARCHAR(64) NOT NULL,
        requested_at VARCHAR(32) NOT NULL,
        decided_by VARCHAR(64) NULL,
        decided_at VARCHAR(32) NULL,
        comment TEXT NULL,
        consumed TINYINT(1) NOT NULL DEFAULT 0,
        KEY idx_approvals_status_requested (status, requested_at),
        KEY idx_approvals_task (task_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS audit_records (
        seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        id VARCHAR(64) NOT NULL UNIQUE,
        task_id VARCHAR(64) NOT NULL,
        actor_id VARCHAR(64) NOT NULL,
        tool VARCHAR(128) NOT NULL,
        risk VARCHAR(16) NOT NULL,
        args JSON NOT NULL,
        decision VARCHAR(32) NOT NULL,
        approval_id VARCHAR(64) NULL,
        at VARCHAR(32) NOT NULL,
        KEY idx_audit_task_seq (task_id, seq)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INT PRIMARY KEY,
        applied_at VARCHAR(32) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(
      'INSERT IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?)',
      [new Date().toISOString()],
    )
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(64) PRIMARY KEY,
        username VARCHAR(64) NOT NULL UNIQUE,
        display_name VARCHAR(128) NOT NULL,
        password_hash VARCHAR(255) NULL,
        roles JSON NOT NULL,
        status VARCHAR(16) NOT NULL,
        source VARCHAR(16) NOT NULL DEFAULT 'local',
        external_id VARCHAR(255) NULL,
        email VARCHAR(255) NULL,
        must_change_password TINYINT(1) NOT NULL DEFAULT 0,
        created_at VARCHAR(32) NOT NULL,
        updated_at VARCHAR(32) NOT NULL,
        last_login_at VARCHAR(32) NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash VARCHAR(64) PRIMARY KEY,
        id VARCHAR(64) NULL,
        user_id VARCHAR(64) NOT NULL,
        csrf_token VARCHAR(128) NOT NULL,
        created_at VARCHAR(32) NOT NULL,
        expires_at VARCHAR(32) NOT NULL,
        last_seen_at VARCHAR(32) NOT NULL,
        ip VARCHAR(64) NULL,
        user_agent VARCHAR(512) NULL,
        UNIQUE KEY uk_sessions_id (id),
        KEY idx_sessions_user (user_id),
        KEY idx_sessions_expires (expires_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS login_failures (
        seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        attempt_key VARCHAR(200) NOT NULL,
        at VARCHAR(32) NOT NULL,
        KEY idx_login_failures_key_at (attempt_key, at),
        KEY idx_login_failures_at (at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id VARCHAR(64) PRIMARY KEY,
        user_id VARCHAR(64) NOT NULL,
        name VARCHAR(128) NOT NULL,
        token_hash VARCHAR(64) NOT NULL UNIQUE,
        scopes JSON NOT NULL,
        created_at VARCHAR(32) NOT NULL,
        expires_at VARCHAR(32) NULL,
        last_used_at VARCHAR(32) NULL,
        revoked_at VARCHAR(32) NULL,
        KEY idx_api_keys_user (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS security_events (
        seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        id VARCHAR(64) NOT NULL UNIQUE,
        at VARCHAR(32) NOT NULL,
        type VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NULL,
        username VARCHAR(128) NULL,
        ip VARCHAR(64) NULL,
        detail JSON NULL,
        KEY idx_security_events_at (at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS mcp_sessions (
        id VARCHAR(64) PRIMARY KEY,
        actor_id VARCHAR(64) NOT NULL,
        task_id VARCHAR(64) NOT NULL DEFAULT '',
        auto_task TINYINT(1) NOT NULL DEFAULT 0,
        created_at VARCHAR(32) NOT NULL,
        last_seen_at VARCHAR(32) NOT NULL,
        KEY idx_mcp_sessions_last_seen (last_seen_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    // 运行数据从 data/*.json 迁到数据库：整份文档一行，写入带版本号做 CAS。
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS documents (
        name VARCHAR(128) PRIMARY KEY,
        body LONGTEXT NOT NULL,
        version BIGINT NOT NULL DEFAULT 1,
        updated_at VARCHAR(32) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    // 后台任务选主：过期的租约可以被其他副本抢占，持有者按 TTL 续约。
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS leases (
        name VARCHAR(128) PRIMARY KEY,
        owner VARCHAR(200) NOT NULL,
        expires_at BIGINT NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    // 资产连接探测结果落库，选主副本探测，其他副本读同一份结果。
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS asset_probes (
        name VARCHAR(255) PRIMARY KEY,
        body TEXT NOT NULL,
        updated_at VARCHAR(32) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    // 任务终态回推：机器人创建任务时登记，任务结束后由主副本发送并写 notified_at。
    // 只存任务号、机器人、接收人 staffId 和 robotCode，不存通知正文。
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS task_notifications (
        task_id VARCHAR(64) PRIMARY KEY,
        channel VARCHAR(16) NOT NULL,
        bot_id VARCHAR(64) NOT NULL,
        recipient_id VARCHAR(128) NOT NULL,
        robot_code VARCHAR(128) NULL,
        created_at VARCHAR(32) NOT NULL,
        notified_at VARCHAR(32) NULL,
        approval_notified_id VARCHAR(64) NULL,
        KEY idx_task_notifications_pending (notified_at, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    // 任务执行实例心跳：主副本据此回收执行进程已经消失的 running/awaiting_approval 任务。
    // 只存实例号和心跳时间，不含任务内容；正常退出时删除，异常退出留给孤儿清理。
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS task_runners (
        runner_id VARCHAR(128) PRIMARY KEY,
        started_at VARCHAR(32) NOT NULL,
        last_seen_at VARCHAR(32) NOT NULL,
        KEY idx_task_runners_last_seen (last_seen_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `)
    await this.pool.query(
      'INSERT IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?)',
      [new Date().toISOString()],
    )
    await this.migrate()
  }

  /**
   * 版本化迁移只做 additive 变更，保证回滚一个版本时旧代码仍能读写。
   * GET_LOCK 防止多副本同时启动时并发改表；拿不到锁直接失败，不静默跳过。
   */
  private async migrate(): Promise<void> {
    const [lockRows] = await this.pool.query('SELECT GET_LOCK(?, 30) AS ok', ['aiops_schema_migrate'])
    const locked = Array.isArray(lockRows) && (lockRows[0] as { ok?: number | null } | undefined)?.ok === 1
    if (!locked) throw new Error('获取数据库迁移锁超时，另一个实例可能正在迁移')
    try {
      const [appliedRows] = await this.pool.query('SELECT version FROM schema_migrations')
      const applied = new Set(
        (Array.isArray(appliedRows) ? appliedRows : []).map((row) => Number((row as { version: unknown }).version)),
      )
      const migrations: Array<{ version: number; run: () => Promise<void> }> = [
        {
          version: 3,
          run: async () => {
            await this.ensureColumn('tasks', 'origin', 'VARCHAR(16) NULL')
            await this.ensureColumn('approvals', 'consumed', 'TINYINT(1) NOT NULL DEFAULT 0')
          },
        },
        {
          version: 4,
          run: async () => {
            await this.ensureColumn('users', 'source', "VARCHAR(16) NOT NULL DEFAULT 'local'")
            await this.ensureColumn('users', 'external_id', 'VARCHAR(255) NULL')
            await this.ensureColumn('users', 'email', 'VARCHAR(255) NULL')
            await this.ensureColumn('users', 'must_change_password', 'TINYINT(1) NOT NULL DEFAULT 0')
          },
        },
        {
          version: 5,
          run: async () => {
            await this.ensureColumn('api_keys', 'expires_at', 'VARCHAR(32) NULL')
            await this.ensureColumn('api_keys', 'last_used_at', 'VARCHAR(32) NULL')
            await this.ensureColumn('api_keys', 'revoked_at', 'VARCHAR(32) NULL')
          },
        },
        {
          version: 6,
          run: async () => {
            await this.ensureColumn('tasks', 'runner_id', 'VARCHAR(64) NULL')
            await this.ensureIndex('tasks', 'idx_tasks_runner_status', '(runner_id, status)')
          },
        },
        {
          version: 7,
          run: async () => {
            await this.ensureColumn('sessions', 'id', 'VARCHAR(64) NULL')
            await this.pool.query("UPDATE sessions SET id = SHA2(token_hash, 256) WHERE id IS NULL OR id = ''")
            await this.ensureIndex('sessions', 'uk_sessions_id', '(id)', true)
          },
        },
        {
          version: 8,
          run: async () => {
            await this.ensureColumn('tasks', 'usage', 'JSON NULL')
          },
        },
        {
          version: 9,
          run: async () => {
            await this.ensureColumn('tasks', 'alert_source_id', 'VARCHAR(64) NULL')
            await this.ensureIndex('tasks', 'idx_tasks_alert_source', '(alert_source_id, created_at)')
          },
        },
        {
          version: 10,
          run: async () => {
            // 审批列表按发起人 + 时间排序；安全事件导出常用 type + 时间过滤。
            await this.ensureIndex('approvals', 'idx_approvals_requested', '(requested_by, requested_at)')
            await this.ensureIndex('security_events', 'idx_security_events_type_at', '(type, at)')
            // 终态任务清理按状态 + updated_at；任务列表仍走已有的状态/创建时间索引。
            await this.ensureIndex('tasks', 'idx_tasks_status_updated', '(status, updated_at)')
          },
        },
        {
          version: 11,
          run: async () => {
            // 持久化队列需要重启后仍按原 provider/model 执行，不能只靠进程内闭包。
            await this.ensureColumn('tasks', 'provider', 'VARCHAR(64) NULL')
            await this.ensureColumn('tasks', 'model', 'VARCHAR(128) NULL')
          },
        },
        {
          version: 12,
          run: async () => {
            // 告警事件聚合：同一事件可能跨多个 webhook，事件号随任务落库便于展示和关闭。
            await this.ensureColumn('tasks', 'incident_id', 'VARCHAR(64) NULL')
            await this.ensureIndex('tasks', 'idx_tasks_incident', '(incident_id)')
          },
        },
        {
          version: 13,
          run: async () => {
            // 待审批提醒去重：记录已提醒过的审批 id，任务完成后仍由 notified_at 收口。
            await this.ensureColumn('task_notifications', 'approval_notified_id', 'VARCHAR(64) NULL')
          },
        },
      ]
      for (const migration of migrations) {
        if (applied.has(migration.version)) continue
        await migration.run()
        await this.pool.query(
          'INSERT IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          [migration.version, new Date().toISOString()],
        )
      }
    } finally {
      await this.pool.query('SELECT RELEASE_LOCK(?)', ['aiops_schema_migrate']).catch(() => undefined)
    }
  }

  private async ensureColumn(table: string, column: string, definition: string): Promise<void> {
    const [rows] = await this.pool.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
      [table, column],
    )
    if (Array.isArray(rows) && rows.length > 0) return
    // 表名和列名来自本文件常量，不走用户输入；definition 同理。
    await this.pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`)
  }

  private async ensureIndex(table: string, index: string, columns: string, unique = false): Promise<void> {
    const [rows] = await this.pool.query(
      `SELECT 1 FROM information_schema.statistics
       WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1`,
      [table, index],
    )
    if (Array.isArray(rows) && rows.length > 0) return
    // 表名、索引名和列定义来自本文件常量，不走用户输入。
    await this.pool.query(
      `ALTER TABLE \`${table}\` ADD ${unique ? 'UNIQUE ' : ''}INDEX \`${index}\` ${columns}`,
    )
  }

  async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection()
    try {
      await conn.beginTransaction()
      const tx = new MySqlTx(conn)
      const result = await fn(tx)
      await conn.commit()
      return result
    } catch (error) {
      await conn.rollback()
      throw error
    } finally {
      conn.release()
    }
  }

  async createUser(user: UserRecord): Promise<void> {
    await this.run(
      `INSERT INTO users
        (id, username, display_name, password_hash, roles, status, source, external_id, email,
         must_change_password, created_at, updated_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        user.id,
        user.username,
        user.displayName,
        user.passwordHash ?? null,
        JSON.stringify(user.roles),
        user.status,
        user.source,
        user.externalId ?? null,
        user.email ?? null,
        user.mustChangePassword ? 1 : 0,
        user.createdAt,
        user.updatedAt,
        user.lastLoginAt ?? null,
      ],
    )
  }

  async getUser(id: string): Promise<UserRecord | undefined> {
    const rows = await this.rows('SELECT * FROM users WHERE id = ? LIMIT 1', [id])
    return rows[0] ? userOf(rows[0]) : undefined
  }

  async getUserByUsername(username: string): Promise<UserRecord | undefined> {
    const rows = await this.rows('SELECT * FROM users WHERE username = ? LIMIT 1', [username])
    return rows[0] ? userOf(rows[0]) : undefined
  }

  async listUsers(): Promise<UserRecord[]> {
    return (await this.rows('SELECT * FROM users ORDER BY username ASC')).map(userOf)
  }

  async saveUser(user: UserRecord): Promise<void> {
    await this.run(
      `UPDATE users SET
        username = ?, display_name = ?, password_hash = ?, roles = ?, status = ?, source = ?,
        external_id = ?, email = ?, must_change_password = ?, created_at = ?, updated_at = ?, last_login_at = ?
       WHERE id = ?`,
      [
        user.username,
        user.displayName,
        user.passwordHash ?? null,
        JSON.stringify(user.roles),
        user.status,
        user.source,
        user.externalId ?? null,
        user.email ?? null,
        user.mustChangePassword ? 1 : 0,
        user.createdAt,
        user.updatedAt,
        user.lastLoginAt ?? null,
        user.id,
      ],
    )
  }

  async createSession(session: SessionRecord): Promise<void> {
    await this.run(
      `INSERT INTO sessions (token_hash, id, user_id, csrf_token, created_at, expires_at, last_seen_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        session.tokenHash,
        session.id,
        session.userId,
        session.csrfToken,
        session.createdAt,
        session.expiresAt,
        session.lastSeenAt,
        session.ip ?? null,
        session.userAgent ?? null,
      ],
    )
  }

  async getSession(tokenHash: string): Promise<SessionRecord | undefined> {
    const rows = await this.rows('SELECT * FROM sessions WHERE token_hash = ? LIMIT 1', [tokenHash])
    return rows[0] ? sessionOf(rows[0]) : undefined
  }

  async touchSession(tokenHash: string, lastSeenAt: string): Promise<void> {
    await this.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', [lastSeenAt, tokenHash])
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash])
  }

  async listSessionsForUser(userId: string): Promise<SessionRecord[]> {
    const rows = await this.rows('SELECT * FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC', [userId])
    return rows.map(sessionOf)
  }

  async deleteSessionsForUser(userId: string): Promise<void> {
    await this.run('DELETE FROM sessions WHERE user_id = ?', [userId])
  }

  async deleteSessionForUser(userId: string, sessionId: string): Promise<boolean> {
    const result = await this.run('DELETE FROM sessions WHERE user_id = ? AND id = ?', [userId, sessionId])
    return result.affectedRows > 0
  }

  async deleteOtherSessionsForUser(userId: string, keepTokenHash: string): Promise<number> {
    const result = await this.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [
      userId,
      keepTokenHash,
    ])
    return result.affectedRows
  }

  async recordLoginFailure(attemptKey: string, at: string): Promise<void> {
    await this.run('INSERT INTO login_failures (attempt_key, at) VALUES (?, ?)', [attemptKey, at])
  }

  async listLoginFailures(attemptKey: string, since: string, limit: number): Promise<string[]> {
    const rows = await this.rows(
      'SELECT at FROM login_failures WHERE attempt_key = ? AND at >= ? ORDER BY at DESC LIMIT ?',
      [attemptKey, since, limit],
    )
    return rows.map((row) => String(row.at))
  }

  async listLoginFailureSummaries(since: string): Promise<LoginFailureSummary[]> {
    const rows = await this.rows(
      `SELECT attempt_key, COUNT(*) AS failures, MAX(at) AS last_at
         FROM login_failures
        WHERE at >= ?
        GROUP BY attempt_key
        ORDER BY last_at DESC
        LIMIT 500`,
      [since],
    )
    return rows.map((row) => ({
      attemptKey: String(row.attempt_key),
      failures: Number(row.failures),
      lastAt: String(row.last_at),
    }))
  }

  async clearLoginFailures(attemptKey: string): Promise<void> {
    await this.run('DELETE FROM login_failures WHERE attempt_key = ?', [attemptKey])
  }

  async clearLoginFailuresForUsername(username: string): Promise<number> {
    // 用户名只允许 [a-z0-9._-]，这里用精确前缀而不是 LIKE，避免 _ 被当成通配符。
    const result = await this.run(
      'DELETE FROM login_failures WHERE LEFT(attempt_key, CHAR_LENGTH(?) + 1) = CONCAT(?, \'|\')',
      [username, username],
    )
    return result.affectedRows
  }

  async purgeLoginFailures(before: string): Promise<number> {
    const result = await this.run('DELETE FROM login_failures WHERE at < ?', [before])
    return result.affectedRows
  }

  async purgeExpiredSessions(now: string): Promise<void> {
    await this.run('DELETE FROM sessions WHERE expires_at <= ?', [now])
  }

  async createApiKey(key: ApiKeyRecord): Promise<void> {
    await this.run(
      `INSERT INTO api_keys
        (id, user_id, name, token_hash, scopes, created_at, expires_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        key.id,
        key.userId,
        key.name,
        key.tokenHash,
        JSON.stringify(key.scopes),
        key.createdAt,
        key.expiresAt ?? null,
        key.lastUsedAt ?? null,
        key.revokedAt ?? null,
      ],
    )
  }

  async getApiKey(id: string): Promise<ApiKeyRecord | undefined> {
    const rows = await this.rows('SELECT * FROM api_keys WHERE id = ? LIMIT 1', [id])
    return rows[0] ? apiKeyOf(rows[0]) : undefined
  }

  async getApiKeyByHash(tokenHash: string): Promise<ApiKeyRecord | undefined> {
    const rows = await this.rows('SELECT * FROM api_keys WHERE token_hash = ? LIMIT 1', [tokenHash])
    return rows[0] ? apiKeyOf(rows[0]) : undefined
  }

  async listApiKeys(userId?: string): Promise<ApiKeyRecord[]> {
    const rows = userId
      ? await this.rows('SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC', [userId])
      : await this.rows('SELECT * FROM api_keys ORDER BY created_at DESC')
    return rows.map(apiKeyOf)
  }

  async revokeApiKey(id: string, at: string): Promise<boolean> {
    const result = await this.run(
      'UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      [at, id],
    )
    return result.affectedRows > 0
  }

  async touchApiKey(id: string, lastUsedAt: string): Promise<void> {
    await this.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [lastUsedAt, id])
  }

  async purgeApiKeys(before: string): Promise<number> {
    const result = await this.run(
      `DELETE FROM api_keys
       WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
          OR (expires_at IS NOT NULL AND expires_at < ?)`,
      [before, before],
    )
    return result.affectedRows
  }

  async appendSecurityEvent(event: SecurityEventRecord): Promise<void> {
    await this.run(
      `INSERT INTO security_events (id, at, type, user_id, username, ip, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        event.id,
        event.at,
        event.type,
        event.userId ?? null,
        event.username ?? null,
        event.ip ?? null,
        event.detail ? JSON.stringify(event.detail) : null,
      ],
    )
  }

  async listSecurityEvents(
    limit: number,
    offset = 0,
    filter: { since?: string; until?: string; type?: string } = {},
  ): Promise<SecurityEventRecord[]> {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.since) {
      where.push('at >= ?')
      params.push(filter.since)
    }
    if (filter.until) {
      where.push('at <= ?')
      params.push(filter.until)
    }
    if (filter.type) {
      where.push('type = ?')
      params.push(filter.type)
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const rows = await this.rows(
      `SELECT * FROM security_events ${clause} ORDER BY seq DESC LIMIT ? OFFSET ?`,
      [...params, limit, Math.max(0, offset)],
    )
    return rows.map(securityEventOf)
  }

  async countSecurityEvents(): Promise<number> {
    const rows = await this.rows('SELECT COUNT(*) AS total FROM security_events')
    return Number(rows[0]?.total ?? 0)
  }

  async purgeSecurityEvents(before: string): Promise<number> {
    const result = await this.run('DELETE FROM security_events WHERE at < ?', [before])
    return result.affectedRows
  }

  async countTasksByStatus(filter?: TaskVisibility): Promise<Record<string, number>> {
    if (!filter) return this.countBy('tasks')
    const visibility = taskVisibilityClause(filter)
    if (visibility.deny) return {}
    const clause = visibility.where.length > 0 ? `WHERE ${visibility.where.join(' AND ')}` : ''
    const rows = await this.rows(
      `SELECT status, COUNT(*) AS total FROM tasks ${clause} GROUP BY status`,
      visibility.params,
    )
    return statusCounts(rows)
  }

  async countApprovalsByStatus(): Promise<Record<string, number>> {
    return this.countBy('approvals')
  }

  private async countBy(table: 'tasks' | 'approvals'): Promise<Record<string, number>> {
    const rows = await this.rows(`SELECT status, COUNT(*) AS total FROM ${table} GROUP BY status`)
    return statusCounts(rows)
  }

  /**
 * GET_LOCK 是连接级的，必须固定在一条连接上执行并在 finally 里释放；
 * 拿不到锁（另一个实例正在跑）返回 undefined，不排队等待。
 */
  async withAdvisoryLock<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
    const conn = await this.pool.getConnection()
    try {
      const [rows] = await conn.query('SELECT GET_LOCK(?, 0) AS ok', [name])
      const ok = Array.isArray(rows) && (rows[0] as { ok?: number | null } | undefined)?.ok === 1
      if (!ok) return undefined
      try {
        return await fn()
      } finally {
        await conn.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => undefined)
      }
    } finally {
      conn.release()
    }
  }

  /** 运行数据文档：读取整份 JSON，version 用于多副本写入 CAS。 */
  async readDocument(name: string): Promise<DocSnapshot | undefined> {
    const rows = await this.rows('SELECT body, version FROM documents WHERE name = ?', [name])
    const row = rows[0] as { body?: unknown; version?: unknown } | undefined
    if (!row) return undefined
    return { body: String(row.body ?? ''), version: Number(row.version ?? 0) }
  }

  async documentVersion(name: string): Promise<number> {
    const rows = await this.rows('SELECT version FROM documents WHERE name = ?', [name])
    return Number((rows[0] as { version?: unknown } | undefined)?.version ?? 0)
  }

  async writeDocument(name: string, body: string, expectedVersion: number): Promise<number> {
    const now = new Date().toISOString()
    if (expectedVersion <= 0) {
      try {
        await this.run('INSERT INTO documents (name, body, version, updated_at) VALUES (?, ?, 1, ?)', [
          name,
          body,
          now,
        ])
        return 1
      } catch (error) {
        if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw new DocumentConflictError(name)
        throw error
      }
    }
    const result = await this.run(
      'UPDATE documents SET body = ?, version = version + 1, updated_at = ? WHERE name = ? AND version = ?',
      [body, now, name, expectedVersion],
    )
    if (result.affectedRows === 0) throw new DocumentConflictError(name)
    return expectedVersion + 1
  }

  documentBackend(name: string): JsonDocBackend {
    return new MySqlDocumentBackend(this, name)
  }

  /** 租约：同一时刻只有一个副本持有；持有者按 TTL 续约。 */
  async tryAcquireLease(name: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = Date.now()
    const expiresAt = now + ttlMs
    await this.run(
      `INSERT INTO leases (name, owner, expires_at) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         owner = IF(owner = VALUES(owner) OR expires_at < ?, VALUES(owner), owner),
         expires_at = IF(owner = VALUES(owner) OR expires_at < ?, VALUES(expires_at), expires_at)`,
      [name, owner, expiresAt, now, now],
    )
    const rows = await this.rows('SELECT owner, expires_at FROM leases WHERE name = ?', [name])
    const row = rows[0] as { owner?: unknown; expires_at?: unknown } | undefined
    return Boolean(row) && String(row?.owner) === owner && Number(row?.expires_at) > Date.now()
  }

  async saveAssetProbe(result: AssetProbeResult): Promise<void> {
    await this.run(
      `INSERT INTO asset_probes (name, body, updated_at) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE body = VALUES(body), updated_at = VALUES(updated_at)`,
      [result.name, JSON.stringify(result), result.checkedAt],
    )
  }

  async listAssetProbes(): Promise<AssetProbeResult[]> {
    const rows = await this.rows('SELECT body FROM asset_probes')
    const results: AssetProbeResult[] = []
    for (const row of rows) {
      try {
        const value: unknown = JSON.parse(String((row as { body?: unknown }).body ?? ''))
        if (value && typeof value === 'object' && typeof (value as AssetProbeResult).name === 'string') {
          results.push(value as AssetProbeResult)
        }
      } catch {
        // 单条脏数据不影响整批，页面上该资产按「未检测」处理。
      }
    }
    return results
  }

  async deleteAssetProbe(name: string): Promise<void> {
    await this.run('DELETE FROM asset_probes WHERE name = ?', [name])
  }

  async pruneAssetProbes(keep: string[]): Promise<void> {
    if (keep.length === 0) {
      await this.run('DELETE FROM asset_probes')
      return
    }
    const marks = keep.map(() => '?').join(',')
    await this.run(`DELETE FROM asset_probes WHERE name NOT IN (${marks})`, keep)
  }

  async purgeTerminalTasksBefore(cutoff: string): Promise<number> {
    const rows = await this.rows(
      `SELECT id FROM tasks
       WHERE updated_at < ? AND status IN ('succeeded', 'failed', 'cancelled')`,
      [cutoff],
    )
    const ids = rows.map((row) => String(row.id))
    if (ids.length === 0) return 0
    const marks = ids.map(() => '?').join(',')
    for (const table of ['task_events', 'audit_records', 'approvals', 'task_notifications']) {
      await this.run(`DELETE FROM ${table} WHERE task_id IN (${marks})`, ids)
    }
    const result = await this.run(`DELETE FROM tasks WHERE id IN (${marks})`, ids)
    return result.affectedRows
  }

  async saveTaskNotification(record: TaskNotificationRecord): Promise<void> {
    await this.run(
      `INSERT IGNORE INTO task_notifications
        (task_id, channel, bot_id, recipient_id, robot_code, created_at, notified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        record.taskId,
        record.channel,
        record.botId,
        record.recipientId,
        record.robotCode ?? null,
        record.createdAt,
        record.notifiedAt ?? null,
      ],
    )
  }

  async listPendingTaskNotifications(limit: number): Promise<TaskNotificationRecord[]> {
    const rows = await this.rows(
      `SELECT * FROM task_notifications
       WHERE notified_at IS NULL
       ORDER BY created_at ASC, task_id ASC
       LIMIT ?`,
      [Math.max(0, Math.floor(limit))],
    )
    return rows.map(taskNotificationOf)
  }

  async markTaskNotificationSent(taskId: string, sentAt: string): Promise<void> {
    await this.run(
      'UPDATE task_notifications SET notified_at = ? WHERE task_id = ? AND notified_at IS NULL',
      [sentAt, taskId],
    )
  }

  async markTaskNotificationApproval(taskId: string, approvalId: string): Promise<void> {
    await this.run(
      'UPDATE task_notifications SET approval_notified_id = ? WHERE task_id = ? AND notified_at IS NULL',
      [approvalId, taskId],
    )
  }

  async saveMcpSession(record: McpSessionRecord): Promise<void> {
    await this.run(
      `INSERT INTO mcp_sessions (id, actor_id, task_id, auto_task, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE actor_id = VALUES(actor_id), task_id = VALUES(task_id),
         auto_task = VALUES(auto_task), last_seen_at = VALUES(last_seen_at)`,
      [record.id, record.actorId, record.taskId, record.autoTask ? 1 : 0, record.createdAt, record.lastSeenAt],
    )
  }

  async getMcpSession(id: string): Promise<McpSessionRecord | undefined> {
    const rows = await this.rows('SELECT * FROM mcp_sessions WHERE id = ?', [id])
    const row = rows[0]
    return row ? mcpSessionOf(row) : undefined
  }

  async deleteMcpSession(id: string): Promise<void> {
    await this.run('DELETE FROM mcp_sessions WHERE id = ?', [id])
  }

  async pruneMcpSessions(keep: number): Promise<McpSessionRecord[]> {
    const rows = await this.rows(
      'SELECT * FROM mcp_sessions ORDER BY last_seen_at ASC, id ASC',
    )
    const stale = rows.slice(0, Math.max(0, rows.length - keep))
    if (stale.length === 0) return []
    const ids = stale.map((row) => String(row.id))
    const marks = ids.map(() => '?').join(',')
    await this.run(`DELETE FROM mcp_sessions WHERE id IN (${marks})`, ids)
    return stale.map(mcpSessionOf)
  }

  async purgeMcpSessionsBefore(cutoff: string): Promise<McpSessionRecord[]> {
    const rows = await this.rows('SELECT * FROM mcp_sessions WHERE last_seen_at < ?', [cutoff])
    if (rows.length === 0) return []
    const ids = rows.map((row) => String(row.id))
    const marks = ids.map(() => '?').join(',')
    await this.run(`DELETE FROM mcp_sessions WHERE id IN (${marks})`, ids)
    return rows.map(mcpSessionOf)
  }

  async close(): Promise<void> {
    await this.pool.end()
  }
}

function taskNotificationOf(row: RowDataPacket): TaskNotificationRecord {
  return {
    taskId: String(row.task_id),
    channel: String(row.channel) as TaskNotificationRecord['channel'],
    botId: String(row.bot_id),
    recipientId: String(row.recipient_id),
    ...(row.robot_code ? { robotCode: String(row.robot_code) } : {}),
    createdAt: String(row.created_at),
    ...(row.notified_at ? { notifiedAt: String(row.notified_at) } : {}),
    ...(row.approval_notified_id ? { approvalNotifiedId: String(row.approval_notified_id) } : {}),
  }
}

function mcpSessionOf(row: RowDataPacket): McpSessionRecord {
  return {
    id: String(row.id),
    actorId: String(row.actor_id),
    taskId: row.task_id ? String(row.task_id) : '',
    autoTask: Number(row.auto_task) === 1,
    createdAt: String(row.created_at),
    lastSeenAt: String(row.last_seen_at),
  }
}

function eventOf(row: RowDataPacket): TaskEvent {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    type: String(row.type),
    at: String(row.at),
    data: parseJson(row.data),
  }
}

function taskOf(row: RowDataPacket): Task {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    ownerId: String(row.owner_id),
    title: String(row.title),
    prompt: String(row.prompt),
    skill: String(row.skill),
    status: String(row.status) as TaskStatus,
    ...(row.origin ? { origin: String(row.origin) as TaskOrigin } : {}),
    ...(row.runner_id ? { runnerId: String(row.runner_id) } : {}),
    ...(row.alert_source_id ? { alertSourceId: String(row.alert_source_id) } : {}),
    ...(row.incident_id ? { incidentId: String(row.incident_id) } : {}),
    ...(row.provider ? { provider: String(row.provider) } : {}),
    ...(row.model ? { model: String(row.model) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.result !== null && row.result !== undefined ? { result: String(row.result) } : {}),
    ...(row.error !== null && row.error !== undefined ? { error: String(row.error) } : {}),
    ...(usageOf(row.usage) ? { usage: usageOf(row.usage)! } : {}),
  }
}

function usageOf(value: unknown): TaskUsage | undefined {
  const parsed = parseJson(value)
  if (!isRecord(parsed)) return undefined
  const number = (key: string) => {
    const item = parsed[key]
    return typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : undefined
  }
  const calls = number('calls')
  const promptTokens = number('promptTokens')
  const completionTokens = number('completionTokens')
  const totalTokens = number('totalTokens')
  if (calls === undefined && promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined
  }
  return {
    calls: calls ?? 0,
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    totalTokens: totalTokens ?? 0,
    ...(number('cost') !== undefined ? { cost: number('cost')! } : {}),
    ...(typeof parsed.currency === 'string' ? { currency: parsed.currency } : {}),
  }
}

function approvalOf(row: RowDataPacket): Approval {
  const args = parseJson(row.args)
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    ownerId: String(row.owner_id),
    tool: String(row.tool),
    args: isRecord(args) ? args : {},
    argsHash: String(row.args_hash),
    status: String(row.status) as Approval['status'],
    requestedBy: String(row.requested_by),
    requestedAt: String(row.requested_at),
    ...(row.decided_by ? { decidedBy: String(row.decided_by) } : {}),
    ...(row.decided_at ? { decidedAt: String(row.decided_at) } : {}),
    ...(row.comment !== null && row.comment !== undefined ? { comment: String(row.comment) } : {}),
    consumed: Boolean(row.consumed),
  }
}

function auditOf(row: RowDataPacket): AuditRecord {
  const args = parseJson(row.args)
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    actorId: String(row.actor_id),
    tool: String(row.tool),
    risk: String(row.risk) as Risk,
    args: isRecord(args) ? args : {},
    decision: String(row.decision) as AuditDecision,
    ...(row.approval_id ? { approvalId: String(row.approval_id) } : {}),
    at: String(row.at),
  }
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function stringArray<T extends string>(value: unknown): T[] {
  const parsed = parseJson(value)
  return Array.isArray(parsed) ? parsed.filter((item): item is T => typeof item === 'string') : []
}

function userOf(row: RowDataPacket): UserRecord {
  return {
    id: String(row.id),
    username: String(row.username),
    displayName: String(row.display_name),
    ...(row.password_hash ? { passwordHash: String(row.password_hash) } : {}),
    roles: stringArray<Role>(row.roles),
    status: row.status === 'disabled' ? 'disabled' : 'active',
    source: row.source ? String(row.source) : 'local',
    ...(row.external_id ? { externalId: String(row.external_id) } : {}),
    ...(row.email ? { email: String(row.email) } : {}),
    mustChangePassword: Boolean(row.must_change_password),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.last_login_at ? { lastLoginAt: String(row.last_login_at) } : {}),
  }
}

function sessionOf(row: RowDataPacket): SessionRecord {
  return {
    // 兼容滚动升级期间旧实例写入的、尚未回填 id 的会话行。与迁移里的 SHA2(token_hash) 一致。
    id: row.id ? String(row.id) : createHash('sha256').update(String(row.token_hash)).digest('hex'),
    tokenHash: String(row.token_hash),
    userId: String(row.user_id),
    csrfToken: String(row.csrf_token),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    lastSeenAt: String(row.last_seen_at),
    ...(row.ip ? { ip: String(row.ip) } : {}),
    ...(row.user_agent ? { userAgent: String(row.user_agent) } : {}),
  }
}

function apiKeyOf(row: RowDataPacket): ApiKeyRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    tokenHash: String(row.token_hash),
    scopes: stringArray<ApiKeyRecord['scopes'][number]>(row.scopes),
    createdAt: String(row.created_at),
    ...(row.expires_at ? { expiresAt: String(row.expires_at) } : {}),
    ...(row.last_used_at ? { lastUsedAt: String(row.last_used_at) } : {}),
    ...(row.revoked_at ? { revokedAt: String(row.revoked_at) } : {}),
  }
}

function securityEventOf(row: RowDataPacket): SecurityEventRecord {
  const detail = parseJson(row.detail)
  return {
    id: String(row.id),
    at: String(row.at),
    type: String(row.type),
    ...(row.user_id ? { userId: String(row.user_id) } : {}),
    ...(row.username ? { username: String(row.username) } : {}),
    ...(row.ip ? { ip: String(row.ip) } : {}),
    ...(isRecord(detail) ? { detail } : {}),
  }
}