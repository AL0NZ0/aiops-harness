import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConnection } from 'mysql2/promise'
import { DocumentConflictError } from '../src/json-doc.ts'
import { MySqlStore, type MySqlConfig } from '../src/mysql-store.ts'
import { nid } from '../src/ids.ts'
import type { Task } from '../src/types.ts'

test('连接池统计读的是 mysql2 内部回调池，不依赖真实连接', async () => {
  const store = new MySqlStore({
    host: '127.0.0.1',
    port: 1,
    user: 'nobody',
    password: 'nobody',
    database: 'nobody',
    connectionLimit: 7,
    queueLimit: 11,
  })
  try {
    const stats = store.poolStats()
    assert.equal(stats.connectionLimit, 7)
    assert.equal(stats.total, 0)
    assert.equal(stats.idle, 0)
    assert.equal(stats.active, 0)
    assert.equal(stats.queued, 0)
  } finally {
    await store.close()
  }
})

const config: MySqlConfig | undefined = process.env.AIOPS_DB_HOST
  ? {
      host: process.env.AIOPS_DB_HOST,
      port: Number(process.env.AIOPS_DB_PORT ?? 3306),
      user: process.env.AIOPS_DB_USER ?? '',
      password: process.env.AIOPS_DB_PASSWORD ?? '',
      database: process.env.AIOPS_DB_NAME ?? '',
    }
  : undefined

test(
  'MySQL 持久化任务/事件/审批，并保证审批只消费一次',
  { skip: config ? false : '未设置 AIOPS_DB_*，跳过 MySQL 集成测试' },
  async () => {
    assert.ok(config)
    const store = new MySqlStore(config)
    const taskId = nid('task')
    const approvalId = nid('apr')
    let closed = false
    try {
      await store.init()
      const now = new Date().toISOString()
      const task: Task = {
        id: taskId,
        sessionId: `test:${taskId}`,
        ownerId: 'alice',
        title: 'MySQL 持久化测试',
        prompt: 'test',
        skill: 'k8s-troubleshooting',
        status: 'awaiting_approval',
        origin: 'web',
        createdAt: now,
        updatedAt: now,
      }
      await store.saveTask(task)
      await store.appendEvent({ id: nid('evt'), taskId, type: 'task.started', at: now, data: { ok: true } })
      await store.saveApproval({
        id: approvalId,
        taskId,
        ownerId: 'alice',
        tool: 'k8s.restart_workload',
        args: { namespace: 'shop', name: 'checkout-api' },
        argsHash: '{}',
        status: 'pending',
        requestedBy: 'alice',
        requestedAt: now,
        consumed: false,
      })
      assert.equal(await store.decideApproval(approvalId, 'approved', 'bob', now, '窗口内'), true)
      assert.equal(await store.decideApproval(approvalId, 'approved', 'bob', now), false)
      assert.equal(await store.consumeApproval(approvalId), true)
      assert.equal(await store.consumeApproval(approvalId), false)
      await store.appendAudit({
        id: nid('aud'),
        taskId,
        actorId: 'bob',
        tool: 'k8s.restart_workload',
        risk: 'mutate',
        args: { namespace: 'shop', name: 'checkout-api' },
        decision: 'approved',
        approvalId,
        at: now,
      })

      const rollbackId = nid('task')
      await assert.rejects(
        () =>
          store.transaction(async (tx) => {
            await tx.saveTask({ ...task, id: rollbackId, title: 'rollback' })
            throw new Error('rollback')
          }),
        /rollback/,
      )
      assert.equal(await store.getTask(rollbackId), undefined)
      await store.close()
      closed = true

      const reopened = new MySqlStore(config)
      await reopened.init()
      assert.equal((await reopened.getTask(taskId))?.status, 'awaiting_approval')
      assert.equal((await reopened.getApproval(approvalId))?.consumed, true)
      assert.equal((await reopened.eventsFor(taskId)).length, 1)
      assert.equal((await reopened.auditsFor(taskId)).length, 1)
      // 最近 N 条要能在大 JSON 行上工作：先取 seq 再按区间读回，不能对整行做 filesort。
      const big = 'x'.repeat(200_000)
      for (let index = 0; index < 3; index += 1) {
        await reopened.appendEvent({
          id: nid('evt'),
          taskId,
          type: 'tool.result',
          at: now,
          data: { tool: 'demo.pods', result: { index, big } },
        })
      }
      assert.equal(await reopened.countEvents(taskId), 4)
      const recent = await reopened.recentEvents(taskId, 2)
      assert.equal(recent.length, 2)
      assert.equal((recent[1]?.data as { result: { index: number } }).result.index, 2)
      assert.equal((await reopened.eventById(taskId, recent[0]!.id))?.type, 'tool.result')
      await reopened.close()
    } finally {
      // 断言失败时也要释放连接池，否则测试进程会一直挂着。
      if (!closed) await store.close().catch(() => undefined)
      const conn = await createConnection(config)
      try {
        await conn.query('DELETE FROM task_events WHERE task_id = ?', [taskId])
        await conn.query('DELETE FROM audit_records WHERE task_id = ?', [taskId])
        await conn.query('DELETE FROM approvals WHERE task_id = ?', [taskId])
        await conn.query('DELETE FROM tasks WHERE id = ?', [taskId])
      } finally {
        await conn.end()
      }
    }
  },
)
test(
  'MySQL 队列原子领取只取 web/alert 任务，且同一条不会被领两次',
  { skip: config ? false : '未设置 AIOPS_DB_*，跳过 MySQL 集成测试' },
  async () => {
    assert.ok(config)
    const store = new MySqlStore(config)
    const webId = nid('task')
    const webId2 = nid('task')
    const dshId = nid('task')
    const stamp = new Date().toISOString()
    const makeTask = (id: string, origin: Task['origin']): Task => ({
      id,
      sessionId: `test:${id}`,
      ownerId: 'alice',
      title: `queue-${id}`,
      prompt: 'queue test',
      skill: 'k8s-troubleshooting',
      status: 'queued',
      origin,
      createdAt: stamp,
      updatedAt: stamp,
    })
    try {
      await store.init()
      await store.saveTask({ ...makeTask(webId, 'web'), provider: 'p1', model: 'm1' })
      await store.saveTask(makeTask(webId2, 'web'))
      await store.saveTask(makeTask(dshId, 'dsh'))

      // 两个 worker 并发领取两条 web 任务：SKIP LOCKED 保证各拿各的，不会重复。
      const [first, second] = await Promise.all([
        store.claimQueuedTask('runner-a', stamp),
        store.claimQueuedTask('runner-b', stamp),
      ])
      const claimedIds = [first?.id, second?.id].sort()
      assert.deepEqual(claimedIds, [webId, webId2].sort())
      assert.equal(first?.status, 'running')
      assert.equal(second?.status, 'running')
      const primary = first?.id === webId ? first : second
      assert.equal(primary?.provider, 'p1')
      assert.equal(primary?.model, 'm1')
      assert.equal((await store.getTask(webId))?.status, 'running')
      // 已经领过的任务不会再被第三个 worker 领到；dsh 任务不会进平台队列。
      assert.equal(await store.claimQueuedTask('runner-c', stamp), undefined)
      assert.equal((await store.getTask(dshId))?.status, 'queued')
    } finally {
      const conn = await createConnection(config)
      try {
        await conn.query('DELETE FROM tasks WHERE id IN (?, ?, ?)', [webId, webId2, dshId])
      } finally {
        await conn.end()
      }
      await store.close().catch(() => undefined)
    }
  },
)

test(
  'MySQL 远程会话落库可覆盖可删除，并按活跃时间回收',
  { skip: config ? false : '未设置 AIOPS_DB_*，跳过 MySQL 集成测试' },
  async () => {
    assert.ok(config)
    const store = new MySqlStore(config)
    const stamp = Date.now().toString(36)
    const oldId = `mcp_${stamp}_old`
    const newId = `mcp_${stamp}_new`
    const record = (id: string, lastSeenAt: string) => ({
      id,
      actorId: 'alice',
      taskId: '',
      autoTask: true,
      createdAt: lastSeenAt,
      lastSeenAt,
    })
    try {
      await store.init()
      await store.saveMcpSession(record(oldId, '2024-01-01T00:00:00.000Z'))
      await store.saveMcpSession(record(newId, '2099-01-01T00:00:00.000Z'))
      // 同一会话更新任务上下文时覆盖原记录。
      await store.saveMcpSession({
        ...record(newId, '2099-01-01T00:00:01.000Z'),
        taskId: 'task_queue_test',
        autoTask: false,
      })
      const loaded = await store.getMcpSession(newId)
      assert.equal(loaded?.taskId, 'task_queue_test')
      assert.equal(loaded?.autoTask, false)

      // 只回收早于 cutoff 的记录，正常会话不受影响。
      const purged = await store.purgeMcpSessionsBefore('2025-01-01T00:00:00.000Z')
      assert.ok(purged.some((item) => item.id === oldId))
      assert.equal(await store.getMcpSession(oldId), undefined)
      assert.equal((await store.getMcpSession(newId))?.id, newId)

      await store.deleteMcpSession(newId)
      assert.equal(await store.getMcpSession(newId), undefined)
    } finally {
      const conn = await createConnection(config)
      try {
        await conn.query('DELETE FROM mcp_sessions WHERE id IN (?, ?)', [oldId, newId])
      } finally {
        await conn.end()
      }
      await store.close().catch(() => undefined)
    }
  },
)

test(
  'MySQL 登录失败按用户名聚合和清除，不误伤相似用户名',
  { skip: config ? false : '未设置 AIOPS_DB_*，跳过 MySQL 集成测试' },
  async () => {
    assert.ok(config)
    const store = new MySqlStore(config)
    const username = `lock_${Date.now().toString(36)}`
    const lookalike = `${username.replace('_', 'X')}|10.0.0.1`
    try {
      await store.init()
      await store.recordLoginFailure(`${username}|10.0.0.1`, '2026-11-19T00:00:00.000Z')
      await store.recordLoginFailure(`${username}|10.0.0.1`, '2026-11-19T00:00:01.000Z')
      await store.recordLoginFailure(`${username}|-`, '2026-11-19T00:00:02.000Z')
      await store.recordLoginFailure(lookalike, '2026-11-19T00:00:03.000Z')

      const summaries = await store.listLoginFailureSummaries('2026-11-19T00:00:00.000Z')
      const sameIp = summaries.find((item) => item.attemptKey === `${username}|10.0.0.1`)
      assert.equal(sameIp?.failures, 2)
      assert.equal(sameIp?.lastAt, '2026-11-19T00:00:01.000Z')

      assert.equal(await store.clearLoginFailuresForUsername(username), 3)
      const remaining = await store.listLoginFailureSummaries('2026-11-19T00:00:00.000Z')
      assert.equal(remaining.some((item) => item.attemptKey === lookalike), true)
    } finally {
      await store.clearLoginFailuresForUsername(username).catch(() => undefined)
      await store.clearLoginFailures(lookalike).catch(() => undefined)
      await store.close()
    }
  },
)

test(
  'MySQL 文档表支持版本 CAS、租约互斥和资产探测结果共享',
  { skip: config ? false : '未设置 AIOPS_DB_*，跳过 MySQL 集成测试' },
  async () => {
    assert.ok(config)
    const store = new MySqlStore(config)
    const stamp = Date.now().toString(36)
    const docName = `test-doc-${stamp}`
    const leaseName = `test-lease-${stamp}`
    const probeName = `probe-${stamp}`
    try {
      await store.init()
      const backend = store.documentBackend(docName)
      assert.equal(await backend.version(), 0)
      assert.equal(await backend.write('{"a":1}', 0), 1)
      assert.deepEqual(await backend.read(), { body: '{"a":1}', version: 1 })
      await assert.rejects(backend.write('{"a":2}', 0), DocumentConflictError)
      assert.equal(await backend.write('{"a":2}', 1), 2)
      assert.deepEqual(await backend.read(), { body: '{"a":2}', version: 2 })

      assert.equal(await store.tryAcquireLease(leaseName, 'a', 80), true)
      assert.equal(await store.tryAcquireLease(leaseName, 'b', 80), false)
      // 持有者续约成功，未过期前别人拿不到。
      assert.equal(await store.tryAcquireLease(leaseName, 'a', 80), true)
      await new Promise((resolve) => setTimeout(resolve, 120))
      assert.equal(await store.tryAcquireLease(leaseName, 'b', 80), true)
      assert.equal(await store.tryAcquireLease(leaseName, 'a', 80), false)

      const probe = {
        name: probeName,
        status: 'up' as const,
        checkedAt: new Date().toISOString(),
        target: '10.0.0.1:22',
        latencyMs: 12,
      }
      await store.saveAssetProbe(probe)
      assert.deepEqual((await store.listAssetProbes()).find((item) => item.name === probeName), probe)
      await store.saveAssetProbe({ ...probe, status: 'down', error: 'timeout' })
      assert.equal((await store.listAssetProbes()).find((item) => item.name === probeName)?.status, 'down')
      await store.deleteAssetProbe(probeName)
      assert.equal((await store.listAssetProbes()).some((item) => item.name === probeName), false)
    } finally {
      const conn = await createConnection(config)
      try {
        await conn.query('DELETE FROM documents WHERE name = ?', [docName])
        await conn.query('DELETE FROM leases WHERE name = ?', [leaseName])
        await conn.query('DELETE FROM asset_probes WHERE name = ?', [probeName])
      } finally {
        await conn.end()
      }
      await store.close().catch(() => undefined)
    }
  },
)

test(
  'MySQL 任务搜索多词 AND、大小写不敏感，NULL 列不参与命中但不出错',
  { skip: config ? false : '未设置 AIOPS_DB_*，跳过 MySQL 集成测试' },
  async () => {
    assert.ok(config)
    const store = new MySqlStore(config)
    const stamp = Date.now().toString(36)
    const firstId = `task_search_${stamp}_a`
    const secondId = `task_search_${stamp}_b`
    try {
      await store.init()
      const now = new Date().toISOString()
      await store.saveTask({
        id: firstId,
        sessionId: `test:${firstId}`,
        ownerId: 'alice',
        title: `Checkout-API 502 ${stamp}`,
        prompt: '排查 shop 命名空间的 checkout-api',
        skill: 'k8s-troubleshooting',
        status: 'succeeded',
        origin: 'web',
        createdAt: now,
        updatedAt: now,
      })
      await store.saveTask({
        id: secondId,
        sessionId: `test:${secondId}`,
        ownerId: 'bob',
        title: '磁盘告警',
        prompt: '排查 node-17 磁盘写满',
        skill: 'monitoring-analysis',
        status: 'failed',
        createdAt: now,
        updatedAt: now,
      })

      const and = await store.queryTasks({ seeAll: true, q: `${stamp} checkout`, limit: 50 })
      assert.deepEqual(and.items.map((task) => task.id), [firstId])
      assert.equal(and.total, 1)
      // 大小写不敏感；NULL 的 origin / incident_id 等列按空串处理，不报错。
      const upper = await store.queryTasks({ seeAll: true, q: `${stamp} NODE-17`, limit: 50 })
      assert.deepEqual(upper.items.map((task) => task.id), [secondId])
      // 少一个词就不命中，证明是 AND 而不是 OR。
      assert.equal((await store.queryTasks({ seeAll: true, q: `${stamp} node-17 checkout`, limit: 50 })).total, 0)
      // 分页和 total 一起过滤。
      const page = await store.queryTasks({ seeAll: true, q: stamp, limit: 1, offset: 0 })
      assert.equal(page.total, 2)
      assert.equal(page.items.length, 1)
    } finally {
      const conn = await createConnection(config)
      try {
        await conn.query('DELETE FROM tasks WHERE id IN (?, ?)', [firstId, secondId])
      } finally {
        await conn.end()
      }
      await store.close().catch(() => undefined)
    }
  },
)
