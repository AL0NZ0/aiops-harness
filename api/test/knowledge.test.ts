import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { LocalKnowledgeProvider } from '../../extensions/knowledge/src/index.ts'

test('共享目录里一个副本保存/删除，另一个副本经过刷新间隔后能看到', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aiops-knowledge-shared-'))
  try {
    const a = new LocalKnowledgeProvider(dir, { refreshMs: 0 })
    const b = new LocalKnowledgeProvider(dir, { refreshMs: 0 })
    assert.deepEqual(await b.listDocuments(), [])

    await a.saveDocument({ id: 'runbook-1', title: 'CPU 限流', source: 'wiki/cpu.md', content: 'CPU throttling', actors: [] })
    assert.equal((await b.listDocuments())[0]?.docId, 'runbook-1')
    assert.equal((await b.search('throttling', 5, 'anyone'))[0]?.docId, 'runbook-1')

    // 覆盖写也要整体可见，不能读到两次写入拼接的内容。
    await a.saveDocument({ id: 'runbook-1', title: 'CPU 限流', source: 'wiki/cpu.md', content: 'CPU throttling 新版本', actors: [] })
    assert.equal((await b.getDocument('runbook-1', 'anyone')).content, 'CPU throttling 新版本')

    assert.equal(await b.deleteDocument('runbook-1'), true)
    assert.deepEqual(await a.listDocuments(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('知识目录不存在时按空知识库处理，保存时自动创建', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'aiops-knowledge-missing-'))
  const dir = path.join(base, 'nested', 'knowledge')
  try {
    const provider = new LocalKnowledgeProvider(dir)
    assert.deepEqual(await provider.listDocuments(), [])
    await provider.saveDocument({ id: 'doc-1', title: '标题', source: 'wiki/a.md', content: '内容', actors: [] })
    assert.equal((await provider.listDocuments())[0]?.docId, 'doc-1')
    // 原子写用的临时文件不能留在目录里。
    const entries = await readdir(dir)
    assert.deepEqual(entries.filter((name) => name.endsWith('.tmp')), [])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})