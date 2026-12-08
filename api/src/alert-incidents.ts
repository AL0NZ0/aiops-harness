import { createHash } from 'node:crypto'
import type { NormalizedAlert } from './alert-sources.ts'

/**
 * 告警事件聚合：只按告警里真实存在的拓扑标签分组，不从资源名猜关系。
 * 同一接入源、同一分组键、在聚合窗口内收敛成一个 incident；
 * 没有 node / namespace+workload / service 标签的告警不聚合，避免把无关故障并在一起。
 */
export type IncidentGroupKind = 'node' | 'workload' | 'service'

export interface AlertIncidentGroup {
  /** 原始分组键，写事件和页面展示；Redis key 用 hash，避免标签内容进入 key。 */
  key: string
  hash: string
  kind: IncidentGroupKind
  label: string
}

export interface AlertIncidentMember {
  fingerprint: string
  name: string
  severity: number
  startsAt?: string
}

export interface AlertIncidentBucket {
  group?: AlertIncidentGroup
  alerts: NormalizedAlert[]
}

const CLUSTER_LABELS = ['cluster', 'k8s_cluster', 'cluster_name']
// host 不参与：它可能是节点，也可能是发出告警的监控主机，猜错会把不同节点并成一件事。
const NODE_LABELS = ['node', 'nodename', 'node_name']
const NAMESPACE_LABELS = ['namespace', 'ns']
const WORKLOAD_LABELS = [
  'workload',
  'deployment',
  'statefulset',
  'daemonset',
  'cronjob',
  'app',
  'app.kubernetes.io/name',
  'k8s_app',
]
const SERVICE_LABELS = ['service', 'service_name', 'svc']

/**
 * 一个告警归到哪个事件。优先 node，其次 namespace + workload，
 * 最后只带 service 的告警按 service 聚合；namespace 单独出现不聚合。
 */
export function alertIncidentGroup(alert: NormalizedAlert): AlertIncidentGroup | undefined {
  const cluster = labelOf(alert, CLUSTER_LABELS)
  const node = labelOf(alert, NODE_LABELS)
  if (node) {
    return groupOf('node', `node|${cluster}|${node}`, `节点 ${cluster ? `${cluster}/` : ''}${node}`)
  }

  const namespace = labelOf(alert, NAMESPACE_LABELS)
  const workload = labelOf(alert, WORKLOAD_LABELS)
  if (namespace && workload) {
    return groupOf(
      'workload',
      `workload|${cluster}|${namespace}|${workload}`,
      `${namespace}/${workload}`,
    )
  }

  // Prometheus 的 job 标签经常是采集器名（node-exporter 等），没有 namespace 时不能拿来聚合。
  if (namespace) {
    const job = labelOf(alert, ['job'])
    if (job) {
      return groupOf('workload', `workload|${cluster}|${namespace}|${job}`, `${namespace}/${job}`)
    }
  }

  const service = labelOf(alert, SERVICE_LABELS)
  if (service) {
    return groupOf(
      'service',
      `service|${cluster}|${namespace ?? ''}|${service}`,
      namespace ? `${namespace}/${service}` : service,
    )
  }

  return undefined
}

/**
 * 按分组键切分一个 webhook 里的告警。没有拓扑标签的告警合成一个兜底桶，
 * 保持原来「一次 webhook 一条任务」的行为，但跨 webhook 不聚合。
 */
export function groupAlertIncidents(alerts: NormalizedAlert[]): AlertIncidentBucket[] {
  const buckets = new Map<string, AlertIncidentBucket>()
  const fallback: NormalizedAlert[] = []
  for (const alert of alerts) {
    const group = alertIncidentGroup(alert)
    if (!group) {
      fallback.push(alert)
      continue
    }
    const existing = buckets.get(group.hash)
    if (existing) existing.alerts.push(alert)
    else buckets.set(group.hash, { group, alerts: [alert] })
  }
  const result = [...buckets.values()]
  if (fallback.length > 0) result.push({ alerts: fallback })
  return result
}

export function incidentMember(alert: NormalizedAlert): AlertIncidentMember {
  return {
    fingerprint: alert.fingerprint,
    name: alert.name,
    severity: alert.severity,
    ...(alert.startsAt ? { startsAt: alert.startsAt } : {}),
  }
}

/** 展示用的主告警：先按严重级别，再按开始时间；都相同时保持输入顺序。 */
export function primaryAlert(alerts: NormalizedAlert[]): NormalizedAlert {
  return [...alerts].sort((left, right) => {
    if (left.severity !== right.severity) return left.severity - right.severity
    const leftAt = left.startsAt ?? ''
    const rightAt = right.startsAt ?? ''
    if (leftAt !== rightAt) return leftAt.localeCompare(rightAt)
    return left.fingerprint.localeCompare(right.fingerprint)
  })[0]!
}

function groupOf(kind: IncidentGroupKind, key: string, label: string): AlertIncidentGroup {
  return {
    kind,
    key,
    hash: createHash('sha256').update(key).digest('hex').slice(0, 32),
    label,
  }
}

function labelOf(alert: NormalizedAlert, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = alert.labels[key]?.trim()
    if (value) return value.slice(0, 200)
  }
  return undefined
}