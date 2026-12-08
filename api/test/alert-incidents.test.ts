import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  alertIncidentGroup,
  groupAlertIncidents,
  primaryAlert,
} from '../src/alert-incidents.ts'
import type { NormalizedAlert } from '../src/alert-sources.ts'

function alert(
  fingerprint: string,
  labels: Record<string, string>,
  severity = 2,
  name = '测试告警',
): NormalizedAlert {
  return {
    fingerprint,
    name,
    severity,
    status: 'firing',
    labels,
    annotations: {},
  }
}

test('事件分组优先节点，其次 namespace + workload，再退到 service', () => {
  const node = alertIncidentGroup(alert('1', { cluster: 'prod', node: 'node-1', namespace: 'shop' }))
  assert.equal(node?.kind, 'node')
  assert.equal(node?.label, '节点 prod/node-1')

  const workload = alertIncidentGroup(alert('2', { cluster: 'prod', namespace: 'shop', workload: 'checkout' }))
  assert.equal(workload?.kind, 'workload')
  assert.equal(workload?.label, 'shop/checkout')

  const job = alertIncidentGroup(alert('3', { namespace: 'shop', job: 'checkout-api' }))
  assert.equal(job?.kind, 'workload')
  assert.equal(job?.label, 'shop/checkout-api')

  const service = alertIncidentGroup(alert('4', { namespace: 'shop', service: 'checkout-svc' }))
  assert.equal(service?.kind, 'service')
  assert.equal(service?.label, 'shop/checkout-svc')

  // 只有 namespace 或只有 job 不够，不能靠猜测聚合。
  assert.equal(alertIncidentGroup(alert('5', { namespace: 'shop' })), undefined)
  assert.equal(alertIncidentGroup(alert('6', { job: 'node-exporter' })), undefined)
  assert.equal(alertIncidentGroup(alert('7', {})), undefined)
  // host 可能是告警来源主机而不是故障节点，不能当节点标签用。
  assert.equal(alertIncidentGroup(alert('8', { host: 'n9e-server-1' })), undefined)
})

test('同一分组收敛、不同节点不合并，无拓扑标签走兜底桶', () => {
  const buckets = groupAlertIncidents([
    alert('a', { namespace: 'shop', workload: 'checkout' }),
    alert('b', { namespace: 'shop', workload: 'checkout' }),
    alert('c', { namespace: 'shop', workload: 'payment' }),
    alert('d', { node: 'node-1' }),
    alert('e', { node: 'node-2' }),
    alert('f', { pod: 'demo-pod' }),
    alert('g', { pod: 'other-pod' }),
  ])
  const groups = buckets.filter((bucket) => bucket.group).map((bucket) => bucket.group!.label).sort()
  assert.deepEqual(groups, ['shop/checkout', 'shop/payment', '节点 node-1', '节点 node-2'])
  assert.equal(buckets.find((bucket) => bucket.group?.label === 'shop/checkout')?.alerts.length, 2)
  // 无标签告警只在一个兜底桶里，保持在单个 webhook 内的原有批量行为。
  const fallback = buckets.find((bucket) => !bucket.group)
  assert.deepEqual(fallback?.alerts.map((item) => item.fingerprint), ['f', 'g'])
})

test('主告警按严重级别、开始时间和指纹稳定选择', () => {
  const primary = primaryAlert([
    alert('later', { node: 'n1' }, 2, '后出现'),
    alert('critical', { node: 'n1' }, 1, '严重'),
    alert('earlier', { node: 'n1' }, 2, '先出现'),
  ])
  assert.equal(primary.fingerprint, 'critical')

  const tie = primaryAlert([
    { ...alert('b', { node: 'n1' }), startsAt: '2026-12-07T10:00:00Z' },
    { ...alert('a', { node: 'n1' }), startsAt: '2026-12-07T09:00:00Z' },
  ])
  assert.equal(tie.fingerprint, 'a')
})