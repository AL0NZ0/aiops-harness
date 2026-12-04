/**
 * MySQL 瞬时故障识别：故障切换、连接被对端关闭、连接池打满属于「稍后重试可能成功」，
 * 不应该当成业务错误或 500。只用于读重试一次和 HTTP 503 映射，写路径不自动重试，
 * 避免在故障切换期间重复执行变更（审批消费、任务状态写入都必须只成功一次）。
 */
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'POOL_CLOSED',
  // MySQL 服务端错误：连接数打满、服务关闭、只读切换、查询被中断、死锁。
  'ER_CON_COUNT_ERROR',
  'ER_SERVER_SHUTDOWN',
  'ER_OPTION_PREVENTS_STATEMENT',
  'ER_QUERY_INTERRUPTED',
  'ER_LOCK_DEADLOCK',
])

const TRANSIENT_MESSAGES = [
  /queue limit reached/i,
  /pool is closed/i,
  /connection lost/i,
  /connection is in closed state/i,
  /server has gone away/i,
  /read-only/i,
]

/** 是否是「数据库暂时不可用、可以重试」的错误。 */
export function isTransientDbError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && TRANSIENT_MESSAGES.some((pattern) => pattern.test(message))
}