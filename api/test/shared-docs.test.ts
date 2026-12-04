import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { AssetStore } from '../src/assets.ts'
import {
  DocumentConflictError,
  LegacyImportBackend,
  MySqlDocumentBackend,
  type DocSnapshot,
  type DocumentDatabase,
  type JsonDocBackend,
} from '../src/json-doc.ts'
import { MemoryStore } from '../src/store.ts'

/** 模拟 MySQL documents 表：两个 store 共用一个数据库实例，验证跨副本读取和 CAS。 */
class FakeDocDb implements DocumentDatabase {
  readonly docs = new Map<string, { body: string; version: number }>()

  async readDocument(name: string): Promise<DocSnapshot | undefined> {
    const row = this.docs.get(name)
    return row ? { body: row.body, version: row.version } : undefined
  }

  async documentVersion(name: string): Promise<number> {
    return this.docs.get(name)?.version ?? 0
  }

  async writeDocument(name: string, body: string, expectedVersion: number): Promise<number> {
    const current = this.docs.get(name)?.version ?? 0
    if (current !== expectedVersion) throw new DocumentConflictError(name)
    this.docs.set(name, { body, version: current + 1 })
    return current + 1
  }
}

test('共享文档后端：一个副本写入后另一个副本读取前自动刷新', async () => {
  const db = new FakeDocDb()
  const a = new AssetStore(null, [], undefined, new MySqlDocumentBackend(db, 'assets'))
  const b = new AssetStore(null, [], undefined, new MySqlDocumentBackend(db, 'assets'))

  await a.upsert({ name: 'host-a', host: '10.0.0.1' })
  const seenByB = await b.list()
  assert.deepEqual(seenByB.map((item) => item.name), ['host-a'])

  await b.upsert({ name: 'host-b', host: '10.0.0.2' })
  const seenByA = await a.list()
  assert.deepEqual(seenByA.map((item) => item.name).sort(), ['host-a', 'host-b'])

  // 本地删除了也要刷新掉。
  await a.remove('host-a')
  assert.deepEqual((await b.list()).map((item) => item.name), ['host-b'])
})

test('共享文档后端：基于旧版本的写入被拒绝，不会静默覆盖', async () => {
  const db = new FakeDocDb()
  await db.writeDocument('assets', JSON.stringify({ assets: [] }), 0)
  // 另一个副本先写入，版本已经前进；用旧版本号再写必须失败。
  await assert.rejects(
    () => db.writeDocument('assets', JSON.stringify({ assets: [] }), 0),
    (error: unknown) => error instanceof DocumentConflictError,
  )

  // store 的写入冲突要原样抛给调用方，不能假装成功。
  const backend = new MySqlDocumentBackend(db, 'assets')
  const conflicting = {
    shared: true,
    read: () => backend.read(),
    version: () => backend.version(),
    write: async () => {
      throw new DocumentConflictError('assets')
    },
  }
  const store = new AssetStore(null, [], undefined, conflicting)
  await assert.rejects(
    () => store.upsert({ name: 'host-b', host: '10.0.0.2' }),
    (error: unknown) => error instanceof DocumentConflictError,
  )
})

test('旧 JSON 导入：数据库暂时失败时下次读取继续重试，成功后不再读文件', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiops-doc-'))
  const file = path.join(dir, 'assets.json')
  let body: string | null = null
  let writes = 0
  const flaky: JsonDocBackend = {
    shared: true,
    read: async () => ({ body, version: body === null ? 0 : 1 }),
    version: async () => (body === null ? 0 : 1),
    write: async (next: string) => {
      writes += 1
      if (writes === 1) throw new Error('db down')
      body = next
      return 1
    },
  }
  try {
    await writeFile(file, '{"assets":[{"name":"legacy"}]}')
    const backend = new LegacyImportBackend(flaky, file, 'assets')
    await assert.rejects(() => backend.read(), /db down/)
    assert.equal((await backend.read()).body, '{"assets":[{"name":"legacy"}]}')
    assert.equal(writes, 2)
    // 导入成功后再读数据库，不再重复读旧文件。
    await writeFile(file, '{"assets":[]}\n')
    assert.equal((await backend.read()).body, '{"assets":[{"name":"legacy"}]}')
    assert.equal(writes, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('租约：同一时刻只有一个持有者，过期后其他副本可以接管', async () => {
  const store = new MemoryStore()
  assert.equal(await store.tryAcquireLease('background', 'a', 80), true)
  assert.equal(await store.tryAcquireLease('background', 'b', 80), false)
  // 持有者续约不受 TTL 影响。
  assert.equal(await store.tryAcquireLease('background', 'a', 80), true)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(await store.tryAcquireLease('background', 'b', 80), true)
  assert.equal(await store.tryAcquireLease('background', 'a', 80), false)
})

test('资产探测结果落库后其他副本和重启都能读到，删除资产后清理', async () => {
  const store = new MemoryStore()
  await store.saveAssetProbe({ name: 'host-a', status: 'up', checkedAt: '2026-12-04T00:00:00.000Z' })
  await store.saveAssetProbe({ name: 'host-b', status: 'down', checkedAt: '2026-12-04T00:00:00.000Z', error: 'timeout' })
  assert.equal((await store.listAssetProbes()).length, 2)

  await store.pruneAssetProbes(['host-a'])
  assert.deepEqual((await store.listAssetProbes()).map((item) => item.name), ['host-a'])

  await store.deleteAssetProbe('host-a')
  assert.equal((await store.listAssetProbes()).length, 0)
})