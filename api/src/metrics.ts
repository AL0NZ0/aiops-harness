import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { AuthService } from './auth.ts'
import type { Platform, MetricsSnapshot } from './platform.ts'
import type { RedisCoordinator } from './redis.ts'
import { VERSION } from './version.ts'

/**
 * 进程内计数器注册表。只保留进程生命周期内的累计值，重启清零；
 * 需要跨重启的趋势由 Prometheus 自己按 scrape 计算。
 */
const counters = new Map<string, { name: string; labels: Record<string, string>; value: number }>()

/** 全局入模前脱敏开关（1 开启，0 关闭）；由配置加载和任务解析时刷新。 */
let modelRedactionEnabled = 1

export function setModelRedactionEnabled(enabled: boolean): void {
  modelRedactionEnabled = enabled ? 1 : 0
}

export function incCounter(name: string, labels: Record<string, string> = {}, by = 1): void {
  const key = `${name}|${Object.entries(labels).sort().map(([k, v]) => `${k}=${v}`).join(',')}`
  const found = counters.get(key)
  if (found) {
    found.value += by
    return
  }
  counters.set(key, { name, labels, value: by })
}

export function counterValue(name: string, labels: Record<string, string> = {}): number {
  const key = `${name}|${Object.entries(labels).sort().map(([k, v]) => `${k}=${v}`).join(',')}`
  return counters.get(key)?.value ?? 0
}

/** 测试用：隔离用例之间的计数。 */
export function resetCounters(): void {
  counters.clear()
  httpHistograms.clear()
  assetProbeRound = newRoundHistogram()
  loopDelay.reset()
}

/** 一轮资产探测的耗时直方图；用于判断资产规模增长后 10 分钟周期是否还够用。 */
const ASSET_PROBE_BUCKETS_SECONDS = [1, 2.5, 5, 10, 20, 30, 60, 120, 300, 600, 1200]
interface RoundHistogram {
  buckets: number[]
  sum: number
  count: number
}
const newRoundHistogram = (): RoundHistogram => ({
  buckets: ASSET_PROBE_BUCKETS_SECONDS.map(() => 0),
  sum: 0,
  count: 0,
})
let assetProbeRound = newRoundHistogram()

export function observeAssetProbeRound(durationMs: number): void {
  const seconds = Math.max(0, durationMs) / 1000
  for (let index = 0; index < ASSET_PROBE_BUCKETS_SECONDS.length; index += 1) {
    if (seconds <= ASSET_PROBE_BUCKETS_SECONDS[index]) assetProbeRound.buckets[index] += 1
  }
  assetProbeRound.sum += seconds
  assetProbeRound.count += 1
}

interface MetricLine {
  help: string
  type: 'counter' | 'gauge' | 'histogram'
  name: string
  samples: Array<{ labels?: Record<string, string | number>; value: number }>
}

/**
 * HTTP 端点的延迟直方图。Prometheus 侧用 histogram_quantile 算 p95/p99；
 * 路径做了归一化并限制序列数，避免任务号、资产名把标签基数打爆。
 */
const HTTP_BUCKETS_SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
const HTTP_MAX_SERIES = 300
interface HttpHistogram {
  method: string
  path: string
  status: string
  buckets: number[]
  sum: number
  count: number
}
const httpHistograms = new Map<string, HttpHistogram>()

export function observeHttpRequest(method: string, pathname: string, status: number, durationMs: number): void {
  const path = normalizeMetricPath(pathname)
  let key = `${method}|${path}|${status}`
  if (!httpHistograms.has(key) && httpHistograms.size >= HTTP_MAX_SERIES) {
    key = `${method}|other|${status}`
  }
  let histogram = httpHistograms.get(key)
  if (!histogram) {
    histogram = {
      method,
      path: key.split('|')[1],
      status: String(status),
      buckets: HTTP_BUCKETS_SECONDS.map(() => 0),
      sum: 0,
      count: 0,
    }
    httpHistograms.set(key, histogram)
  }
  const seconds = Math.max(0, durationMs) / 1000
  for (let index = 0; index < HTTP_BUCKETS_SECONDS.length; index += 1) {
    if (seconds <= HTTP_BUCKETS_SECONDS[index]) histogram.buckets[index] += 1
  }
  histogram.sum += seconds
  histogram.count += 1
}

const DYNAMIC_API_GROUPS = new Set([
  'tasks',
  'approvals',
  'assets',
  'users',
  'mcp-servers',
  'alert-sources',
  'model-providers',
])

export function normalizeMetricPath(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean)
  if (segments.length < 3 || segments[0] !== 'api') return pathname
  const group = segments[1]
  if (DYNAMIC_API_GROUPS.has(group)) {
    const rest = segments.slice(3).join('/')
    return `/api/${group}/:id${rest ? `/${rest}` : ''}`
  }
  // /api/auth/keys/:id 这类带二级资源的接口单独收口。
  if (group === 'auth' && segments[2] === 'keys') {
    const rest = segments.slice(4).join('/')
    return `/api/auth/keys${segments.length >= 4 ? '/:id' : ''}${rest ? `/${rest}` : ''}`
  }
  return pathname
}

const loopDelay = monitorEventLoopDelay({ resolution: 20 })
loopDelay.enable()
// 60 秒滚动窗口：Prometheus 默认 15 秒抓一次，不能每次抓取都重置，
// 否则抓取间隔内的尖峰会被下一次抓取抹掉。定时重置同时避免峰值永久累积。
const loopResetTimer = setInterval(() => loopDelay.reset(), 60_000)
loopResetTimer.unref?.()

export async function renderMetrics(
  platform: Platform,
  auth: AuthService | undefined,
  startedAt: number,
  now = Date.now(),
  redis?: RedisCoordinator,
): Promise<string> {
  const snapshot = await platform.metricsSnapshot()
  const lines: MetricLine[] = [
    { help: '平台进程存活', type: 'gauge', name: 'aiops_up', samples: [{ value: 1 }] },
    {
      help: '平台进程运行秒数',
      type: 'gauge',
      name: 'aiops_uptime_seconds',
      samples: [{ value: Math.max(0, Math.round((now - startedAt) / 1000)) }],
    },
    {
      help: '平台版本信息，恒为 1',
      type: 'gauge',
      name: 'aiops_build_info',
      samples: [{ labels: { version: VERSION }, value: 1 }],
    },
    {
      help: '入模前脱敏是否开启（1 开启，0 关闭）',
      type: 'gauge',
      name: 'aiops_model_redaction_enabled',
      samples: [{ value: modelRedactionEnabled }],
    },
    taskLines(snapshot),
    {
      help: '审批按状态计数',
      type: 'gauge',
      name: 'aiops_approvals',
      samples: APPROVAL_STATUSES.map((status) => ({
        labels: { status },
        value: snapshot.approvals[status] ?? 0,
      })),
    },
    {
      help: '挂起中的审批数',
      type: 'gauge',
      name: 'aiops_pending_approvals',
      samples: [{ value: snapshot.approvals.pending ?? 0 }],
    },
    {
      help: '已注册工具数',
      type: 'gauge',
      name: 'aiops_tools',
      samples: Object.entries(snapshot.tools).map(([risk, value]) => ({ labels: { risk }, value })),
    },
    {
      help: '上游 MCP server 是否可用（1 可用，0 摘除中）',
      type: 'gauge',
      name: 'aiops_mcp_server_up',
      samples: snapshot.mcp.map((server) => ({ labels: { server: server.name }, value: server.ok ? 1 : 0 })),
    },
    {
      help: '上游 MCP server 连续失败次数',
      type: 'gauge',
      name: 'aiops_mcp_server_failures',
      samples: snapshot.mcp.map((server) => ({ labels: { server: server.name }, value: server.failures })),
    },
    {
      help: '上游 MCP 工具集变化是否待人工复核',
      type: 'gauge',
      name: 'aiops_mcp_review_required',
      samples: snapshot.mcp.map((server) => ({ labels: { server: server.name }, value: server.reviewRequired ? 1 : 0 })),
    },
    {
      help: '进程常驻内存字节数',
      type: 'gauge',
      name: 'process_resident_memory_bytes',
      samples: [{ value: process.memoryUsage().rss }],
    },
    {
      help: 'Node 堆内存使用字节数',
      type: 'gauge',
      name: 'process_heap_bytes',
      samples: [{ value: process.memoryUsage().heapUsed }],
    },
    {
      help: '事件循环延迟（毫秒，最近 60 秒窗口）',
      type: 'gauge',
      name: 'aiops_event_loop_lag_ms',
      samples: [
        { labels: { quantile: '0.5' }, value: milliseconds(loopDelay.percentile(50)) },
        { labels: { quantile: '0.99' }, value: milliseconds(loopDelay.percentile(99)) },
        { labels: { quantile: '1' }, value: milliseconds(loopDelay.max) },
      ],
    },
  ]
  if (redis) {
    lines.push({
      help: 'Redis 协调层是否可用（1 可用，0 降级到本机兜底）',
      type: 'gauge',
      name: 'aiops_redis_up',
      samples: [{ value: redis.isReady() ? 1 : 0 }],
    })
  }
  if (snapshot.pool) {
    lines.push({
      help: 'MySQL 连接池连接数',
      type: 'gauge',
      name: 'aiops_db_pool_connections',
      samples: [
        { labels: { state: 'total' }, value: snapshot.pool.total },
        { labels: { state: 'idle' }, value: snapshot.pool.idle },
        { labels: { state: 'active' }, value: snapshot.pool.active },
        { labels: { state: 'queued' }, value: snapshot.pool.queued },
      ],
    })
    lines.push({
      help: 'MySQL 连接池上限',
      type: 'gauge',
      name: 'aiops_db_pool_limit',
      samples: [{ value: snapshot.pool.connectionLimit }],
    })
  }
  if (auth) {
    lines.push({
      help: '安全事件表累计条数',
      type: 'gauge',
      name: 'aiops_security_events_total',
      samples: [{ value: await auth.countSecurityEvents() }],
    })
  }
  for (const counter of counters.values()) {
    lines.push({
      help: COUNTER_HELP[counter.name] ?? '进程内计数器',
      type: 'counter',
      name: counter.name,
      samples: [{ labels: counter.labels, value: counter.value }],
    })
  }
  return [lines.map(renderLine).join('\n'), renderHttpHistograms(), renderAssetProbeHistogram()]
    .filter(Boolean)
    .join('\n') + '\n'
}

function renderAssetProbeHistogram(): string {
  const name = 'aiops_asset_probe_round_duration_seconds'
  const rows: string[] = [
    `# HELP ${name} 一轮资产连接测试耗时（秒），含 TCP 预检和 SSH 登录`,
    `# TYPE ${name} histogram`,
  ]
  for (let index = 0; index < ASSET_PROBE_BUCKETS_SECONDS.length; index += 1) {
    rows.push(`${name}_bucket${renderLabels({ le: ASSET_PROBE_BUCKETS_SECONDS[index] })} ${assetProbeRound.buckets[index]}`)
  }
  rows.push(`${name}_bucket${renderLabels({ le: '+Inf' })} ${assetProbeRound.count}`)
  rows.push(`${name}_sum ${assetProbeRound.sum}`)
  rows.push(`${name}_count ${assetProbeRound.count}`)
  return rows.join('\n')
}

function renderHttpHistograms(): string {
  if (httpHistograms.size === 0) return ''
  const name = 'aiops_http_request_duration_seconds'
  const rows: string[] = [`# HELP ${name} HTTP 请求耗时（秒），按端点聚合`, `# TYPE ${name} histogram`]
  for (const histogram of httpHistograms.values()) {
    const common = { method: histogram.method, path: histogram.path, status: histogram.status }
    for (let index = 0; index < HTTP_BUCKETS_SECONDS.length; index += 1) {
      rows.push(`${name}_bucket${renderLabels({ ...common, le: HTTP_BUCKETS_SECONDS[index] })} ${histogram.buckets[index]}`)
    }
    rows.push(`${name}_bucket${renderLabels({ ...common, le: '+Inf' })} ${histogram.count}`)
    rows.push(`${name}_sum${renderLabels(common)} ${histogram.sum}`)
    rows.push(`${name}_count${renderLabels(common)} ${histogram.count}`)
  }
  return rows.join('\n')
}

function milliseconds(nanoseconds: number): number {
  return Math.round(nanoseconds / 1_000_000 * 100) / 100
}

const TASK_STATUSES = ['queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled'] as const
const APPROVAL_STATUSES = ['pending', 'approved', 'rejected'] as const

function taskLines(snapshot: MetricsSnapshot): MetricLine {
  return {
    help: '任务按状态计数',
    type: 'gauge',
    name: 'aiops_tasks',
    samples: TASK_STATUSES.map((status) => ({ labels: { status }, value: snapshot.tasks[status] ?? 0 })),
  }
}

const COUNTER_HELP: Record<string, string> = {
  aiops_notifications_total: '通知投递结果计数',
  aiops_http_errors_total: 'HTTP 请求错误计数',
  aiops_http_cache_total: 'GET 列表短缓存命中/未命中计数',
  aiops_rate_limited_total: '被限流拒绝的请求计数',
  aiops_alert_hooks_total: '告警接入结果计数',
  aiops_task_queue_claims_total: '持久化任务队列领取结果计数',
  aiops_redis_fallback_total: 'Redis 不可用而降级到本机实现的次数',
  aiops_asset_probe_assets_total: '资产连接测试结果按状态计数（每轮每资产一次）',
  aiops_asset_probe_skipped_total: '上一轮未结束时被跳过的资产探测轮次',
}

function renderLine(metric: MetricLine): string {
  if (metric.samples.length === 0) return ''
  const body = metric.samples
    .map((sample) => {
      const labels = sample.labels && Object.keys(sample.labels).length > 0 ? renderLabels(sample.labels) : ''
      return `${metric.name}${labels} ${sample.value}`
    })
    .join('\n')
  return `# HELP ${metric.name} ${metric.help}\n# TYPE ${metric.name} ${metric.type}\n${body}`
}

function renderLabels(labels: Record<string, string | number>): string {
  const parts = Object.entries(labels).map(([key, value]) => `${key}="${escapeLabel(String(value))}"`)
  return `{${parts.join(',')}}`
}

function escapeLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
}