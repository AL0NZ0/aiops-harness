import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createAgentSession, type AgentSession, type AgentToolApi } from '../../extensions/mcp/src/agent.ts'
import { handleMcpMessage } from '../../extensions/mcp/src/protocol.ts'
import { log } from './log.ts'
import type { Platform } from './platform.ts'
import { MemoryStore, type McpSessionRecord, type Store } from './store.ts'

/**
 * 远程 DSH 接入：把 stdio 代理同一套 Agent 工具包成 MCP Streamable HTTP。
 * 认证由 http.ts 统一完成（API key 或网页会话），这里只按会话隔离任务上下文。
 *
 * 会话状态只有「当前任务号 + 是否自动任务」，落在平台存储里（MySQL 模式即 mcp_sessions 表）。
 * 每次请求按持久化状态重建 AgentSession，因此同一个 DSH 会话可以落到任意副本，
 * 多实例不再需要粘性会话；平台重启后客户端也不用重新 initialize。
 * 空闲计时器按数据库里的 last_seen_at 判断，避免旧副本用过期状态误结束任务。
 */
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60_000
const MIN_SESSION_TTL_MS = 60_000
const MAX_SESSION_TTL_MS = 7 * 24 * 60 * 60_000
const DEFAULT_MAX_SESSIONS = 200
const MAX_SESSIONS_LIMIT = 1_000
const MAX_BODY_BYTES = 1_000_000
const DEFAULT_IDLE_FINISH_MS = 120_000

export interface McpSessionLimits {
  /** 0 表示不按时间回收，只受 maxSessions 限制。 */
  ttlMs: number
  maxSessions: number
}

/** 解析会话回收参数，非法值回退默认，避免配置写错把会话立刻清光。 */
export function mcpSessionLimits(env: NodeJS.ProcessEnv = process.env): McpSessionLimits {
  const ttlRaw = env.AIOPS_MCP_SESSION_TTL_MS
  const ttl = ttlRaw === undefined ? DEFAULT_SESSION_TTL_MS : Number(ttlRaw)
  const ttlMs =
    ttlRaw !== undefined && ttl === 0
      ? 0
      : Number.isFinite(ttl) && ttl > 0
        ? Math.min(MAX_SESSION_TTL_MS, Math.max(MIN_SESSION_TTL_MS, ttl))
        : DEFAULT_SESSION_TTL_MS
  const max = Number(env.AIOPS_MCP_MAX_SESSIONS ?? DEFAULT_MAX_SESSIONS)
  const maxSessions =
    Number.isFinite(max) && max >= 1 ? Math.min(MAX_SESSIONS_LIMIT, Math.floor(max)) : DEFAULT_MAX_SESSIONS
  return { ttlMs, maxSessions }
}

function idleFinishMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.AIOPS_IDLE_FINISH_MS ?? DEFAULT_IDLE_FINISH_MS)
  return Number.isFinite(value) && value >= 1_000 ? value : DEFAULT_IDLE_FINISH_MS
}

export interface McpEndpoint {
  handle(input: { req: IncomingMessage; res: ServerResponse; actorId: string }): Promise<void>
  close(): void
}

export function createMcpEndpoint(platform: Platform): McpEndpoint {
  // 测试里的 Platform 桩没有 sessionStore；没有共享存储时退回进程内存，行为与旧版一致。
  const store: Store =
    (platform as unknown as { sessionStore?: () => Store }).sessionStore?.() ?? new MemoryStore()
  const { ttlMs, maxSessions } = mcpSessionLimits()
  const idleMs = idleFinishMs()
  /** 本进程里为哪些会话挂过空闲计时器；真正的会话状态在存储里。 */
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  function clearTimer(id: string): void {
    const timer = timers.get(id)
    if (timer) clearTimeout(timer)
    timers.delete(id)
  }

  function scheduleIdle(record: McpSessionRecord, delay = idleMs): void {
    clearTimer(record.id)
    if (!record.taskId) return
    const timer = setTimeout(() => finishIdle(record.id), delay)
    timer.unref?.()
    timers.set(record.id, timer)
  }

  /**
   * 按持久化的最后活跃时间收尾：别的副本刚有请求就顺延，避免误杀仍在用的任务。
   * 不持有数据库咨询锁：finishTask 本身幂等，跨副本极小概率重复写一条完成事件，
   * 比在池子里占着锁连接再借连接安全。
   */
  function finishIdle(id: string): void {
    timers.delete(id)
    void (async () => {
      const record = await store.getMcpSession(id)
      if (!record) return
      const idle = Date.now() - Date.parse(record.lastSeenAt)
      if (Number.isFinite(idle) && idle < idleMs) {
        scheduleIdle(record, Math.max(1_000, idleMs - idle))
        return
      }
      if (!record.taskId) return
      const session = sessionFor(record)
      await session.dispose()
      const state = session.state()
      if (state.taskId !== record.taskId || state.autoTask !== record.autoTask) {
        await store.saveMcpSession({ ...record, taskId: state.taskId, autoTask: state.autoTask })
      }
    })().catch((error) => log.warn('MCP 会话空闲收尾失败', { sessionId: id.slice(0, 8), error }))
  }

  const cleanup = (): void => {
    if (ttlMs <= 0) return
    void store
      .withAdvisoryLock('aiops:mcp-session-cleanup', async () => {
        const cutoff = new Date(Date.now() - ttlMs).toISOString()
        const removed = await store.purgeMcpSessionsBefore(cutoff)
        if (removed.length === 0) return
        log.info('MCP 会话超时回收', { count: removed.length })
        // 本进程能处理的顺手收尾；其它副本上的自动任务由平台兜底收尾接管。
        await Promise.allSettled(
          removed.map(async (record) => {
            clearTimer(record.id)
            if (!record.taskId) return
            await sessionFor(record).dispose()
          }),
        )
      })
      .catch((error) => log.warn('MCP 会话回收失败', { error }))
  }
  const timer = setInterval(cleanup, 60_000)
  timer.unref?.()

  function sessionFor(record: McpSessionRecord): AgentSession {
    return createAgentSession(platformApi(platform, record.actorId), {
      sessionId: `mcp:${record.id}`,
      initialState: { taskId: record.taskId, autoTask: record.autoTask },
      manageIdle: false,
    })
  }

  async function persistState(record: McpSessionRecord, session: AgentSession, lastSeenAt: string): Promise<void> {
    const state = session.state()
    if (state.taskId === record.taskId && state.autoTask === record.autoTask) return
    await store.saveMcpSession({ ...record, taskId: state.taskId, autoTask: state.autoTask, lastSeenAt })
  }

  async function handle(input: { req: IncomingMessage; res: ServerResponse; actorId: string }): Promise<void> {
    const { req, res, actorId } = input
    const method = req.method ?? 'POST'
    if (method === 'DELETE') {
      const id = header(req, 'mcp-session-id')
      if (id) {
        clearTimer(id)
        try {
          const record = await store.getMcpSession(id)
          if (record && record.actorId === actorId) {
            await sessionFor(record).dispose()
            await store.deleteMcpSession(id)
          }
        } catch (error) {
          log.warn('MCP 会话删除失败', { sessionId: id.slice(0, 8), error })
        }
      }
      res.writeHead(204)
      res.end()
      return
    }
    if (method !== 'POST') {
      res.writeHead(405, { allow: 'POST, DELETE' })
      res.end()
      return
    }

    let message: unknown
    try {
      message = JSON.parse(await readBody(req))
    } catch (error) {
      sendRpcError(res, 400, null, -32700, error instanceof Error ? error.message : 'Parse error')
      return
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      sendRpcError(res, 400, null, -32600, 'MCP 只接受单个 JSON-RPC 对象')
      return
    }
    const record = message as Record<string, unknown>
    const sessionId = header(req, 'mcp-session-id')

    if (record.method === 'initialize') {
      const id = randomUUID()
      const now = new Date().toISOString()
      const entry: McpSessionRecord = {
        id,
        actorId,
        taskId: '',
        autoTask: false,
        createdAt: now,
        lastSeenAt: now,
      }
      try {
        await store.saveMcpSession(entry)
      } catch (error) {
        log.error('MCP 会话创建失败', { error })
        sendRpcError(res, 500, record.id ?? null, -32603, 'MCP 会话存储不可用')
        return
      }
      res.setHeader('mcp-session-id', id)
      const session = sessionFor(entry)
      const response = await handleMcpMessage(message, session)
      await prune()
      sendRpc(
        res,
        response ?? { jsonrpc: '2.0', id: record.id ?? null, error: { code: -32600, message: 'initialize 没有响应' } },
      )
      return
    }

    if (!sessionId) {
      sendRpcError(res, 400, record.id ?? null, -32000, '缺少 Mcp-Session-Id，先发 initialize')
      return
    }
    let entry: McpSessionRecord | undefined
    try {
      entry = await store.getMcpSession(sessionId)
    } catch (error) {
      log.error('MCP 会话读取失败', { sessionId: sessionId.slice(0, 8), error })
      sendRpcError(res, 500, record.id ?? null, -32603, 'MCP 会话存储不可用')
      return
    }
    if (!entry) {
      log.warn('MCP 会话不存在或已过期', {
        sessionId: sessionId.slice(0, 8),
        method: typeof record.method === 'string' ? record.method : undefined,
        ttlMs,
      })
      sendRpcError(res, 404, record.id ?? null, -32000, 'MCP 会话不存在或已过期，请重新 initialize')
      return
    }
    if (entry.actorId !== actorId) {
      sendRpcError(res, 403, record.id ?? null, -32000, 'MCP 会话身份不一致')
      return
    }
    const now = Date.now()
    const touched = { ...entry, lastSeenAt: new Date(now).toISOString() }
    try {
      // 先刷新活跃时间，长耗时工具（审批等待、SSH）执行期间不会被空闲收尾误杀。
      await store.saveMcpSession(touched)
    } catch (error) {
      log.error('MCP 会话活跃时间更新失败', { sessionId: sessionId.slice(0, 8), error })
      sendRpcError(res, 500, record.id ?? null, -32603, 'MCP 会话存储不可用')
      return
    }
    const session = sessionFor(entry)
    const response = await handleMcpMessage(message, session)
    const state = session.state()
    if (state.taskId !== entry.taskId || state.autoTask !== entry.autoTask) {
      await persistState(touched, session, touched.lastSeenAt)
    }
    scheduleIdle({ ...touched, taskId: state.taskId, autoTask: state.autoTask })
    if (!response) {
      // 客户端通知没有响应体。
      res.writeHead(202)
      res.end()
      return
    }
    sendRpc(res, response)
  }

  /** 会话数超过上限时淘汰最久未用的；多副本下由存储层保证全局上限。 */
  async function prune(): Promise<void> {
    try {
      const removed = await store.pruneMcpSessions(maxSessions)
      for (const record of removed) {
        clearTimer(record.id)
        log.warn('MCP 会话超过上限被淘汰', { sessionId: record.id.slice(0, 8), maxSessions })
      }
    } catch (error) {
      log.warn('MCP 会话上限淘汰失败', { error })
    }
  }

  return {
    handle,
    close() {
      clearInterval(timer)
      // 会话状态已落库，重启后客户端可以继续用同一个 Mcp-Session-Id；
      // 这里只清本进程的计时器，不再结束任务。没人再用的任务由平台兜底收尾。
      for (const entry of [...timers.values()]) clearTimeout(entry)
      timers.clear()
    },
  }
}

function platformApi(platform: Platform, actorId: string): AgentToolApi {
  return {
    listTools: async () => platform.listTools(actorId),
    createTask: async (input) => ({
      task: await platform.createAgentTask(actorId, {
        prompt: input.prompt,
        title: input.title,
        skill: input.skill,
        sessionId: input.sessionId,
      }),
    }),
    finishTask: async (taskId, input) => ({
      task: await platform.finishAgentTask(actorId, taskId, {
        status: input.status,
        result: input.result,
        error: input.error,
      }),
    }),
    getTask: async (taskId) => {
      const [task, events, audit, approvals] = await Promise.all([
        platform.getTask(actorId, taskId),
        platform.listEvents(actorId, taskId),
        platform.listAudit(actorId, taskId),
        platform.listApprovals(actorId, undefined, taskId),
      ])
      return {
        task,
        events: events.slice(-100),
        eventsTotal: events.length,
        audit: audit.slice(-100),
        auditTotal: audit.length,
        approvals,
      }
    },
    cancelTask: async (taskId, input) => ({
      task: await platform.cancel(actorId, taskId, { force: input.force === true }),
    }),
    listApprovals: async (status) => {
      const approvals = await platform.listApprovals(actorId, status)
      return { approvals, total: approvals.length }
    },
    getApproval: (approvalId, waitMs) => platform.getApprovalDetail(actorId, approvalId, waitMs ?? 0),
    resumeApproval: (approvalId) => platform.resumeApproval(actorId, approvalId),
    executeTool: (input) =>
      platform.executeTool({
        actorId,
        tool: input.tool,
        args: input.args ?? {},
        ...(input.taskId ? { taskId: input.taskId } : {}),
      }),
  }
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name]
  return typeof value === 'string' ? value.trim() : ''
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体超过 1MB'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendRpc(res: ServerResponse, payload: Record<string, unknown>): void {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
  res.end(JSON.stringify(payload))
}

function sendRpcError(res: ServerResponse, status: number, id: unknown, code: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
  res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }))
}