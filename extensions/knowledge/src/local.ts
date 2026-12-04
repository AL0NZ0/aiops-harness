import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  KnowledgeDocument,
  KnowledgeDocumentInput,
  KnowledgeDocumentRecord,
  KnowledgeHit,
  KnowledgeManager,
  KnowledgeProvider,
} from './types.ts'

interface LocalDoc {
  id: string
  title: string
  source: string
  content: string
  actors: string[]
}

const SNIPPET = 180

export interface LocalKnowledgeOptions {
  /**
   * 其他副本改了共享目录后，本进程多久重新核对一次文件签名。
   * 多副本挂同一个 RWX/PV 时靠它看到别人的修改，默认 1 秒；0 表示每次读取都核对。
   */
  refreshMs?: number
  now?: () => number
}

export class LocalKnowledgeProvider implements KnowledgeProvider, KnowledgeManager {
  private docs: LocalDoc[] | undefined
  private signature: string | undefined
  private lastCheck = 0
  private readonly refreshMs: number
  private readonly now: () => number

  constructor(private readonly root: string, options: LocalKnowledgeOptions = {}) {
    this.refreshMs = Math.max(0, options.refreshMs ?? 1_000)
    this.now = options.now ?? Date.now
  }

  async search(query: string, topK: number, actorId: string): Promise<KnowledgeHit[]> {
    const docs = await this.load()
    const scored = docs
      .filter((doc) => visible(doc, actorId))
      .map((doc) => ({ doc, score: scoreDoc(doc, query) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id))
      .slice(0, topK)
    return scored.map(({ doc, score }) => ({
      docId: doc.id,
      title: doc.title,
      snippet: snippet(doc.content, query),
      source: doc.source,
      score: round(score),
    }))
  }

  async getDocument(docId: string, actorId: string): Promise<KnowledgeDocument> {
    const docs = await this.load()
    const doc = docs.find((item) => item.id === docId && visible(item, actorId))
    if (!doc) throw new Error('文档不存在')
    return {
      content: doc.content,
      source: doc.source,
      meta: { docId: doc.id, title: doc.title },
    }
  }

  async listDocuments(): Promise<KnowledgeDocumentRecord[]> {
    const docs = await this.load()
    return docs.map((doc) => ({
      docId: doc.id,
      title: doc.title,
      source: doc.source,
      actors: [...doc.actors],
      content: doc.content,
    }))
  }

  async saveDocument(input: KnowledgeDocumentInput): Promise<void> {
    const doc = normalizeDocument(input)
    await mkdir(this.root, { recursive: true })
    const target = path.join(this.root, `${doc.id}.md`)
    // 先写同目录临时文件再原子 rename，其他副本/读者不会看到写了一半的文档。
    const temp = path.join(this.root, `.${doc.id}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await writeFile(temp, renderDocument(doc), { mode: 0o644 })
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => undefined)
      throw error
    }
    this.invalidate()
  }

  async deleteDocument(id: string): Promise<boolean> {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('文档 id 只能包含小写字母、数字和连字符')
    try {
      await unlink(path.join(this.root, `${id}.md`))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    this.invalidate()
    return true
  }

  private invalidate(): void {
    this.docs = undefined
    this.signature = undefined
    this.lastCheck = 0
  }

  private async load(): Promise<LocalDoc[]> {
    const now = this.now()
    // 多副本共用同一个目录时，进程内缓存最多保留 refreshMs，之后用文件签名判断是否变化。
    if (this.docs && now - this.lastCheck < this.refreshMs) return this.docs
    this.lastCheck = now
    let entries
    try {
      entries = await readdir(this.root, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.docs = []
        this.signature = ''
        return this.docs
      }
      throw error
    }
    const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md')).map((entry) => entry.name).sort()
    const stats = await Promise.all(names.map(async (name) => {
      try {
        return await stat(path.join(this.root, name))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    }))
    const signature = names
      .map((name, index) => {
        const value = stats[index]
        return value ? `${name}:${value.mtimeMs}:${value.size}` : `${name}:missing`
      })
      .join('|')
    if (this.docs && signature === this.signature) return this.docs
    const docs: LocalDoc[] = []
    for (const [index, name] of names.entries()) {
      if (!stats[index]) continue
      let raw: string
      try {
        raw = await readFile(path.join(this.root, name), 'utf8')
      } catch (error) {
        // 文件在这两次调用之间被别的副本删掉，按不存在处理。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      docs.push(parseDoc(name, raw))
    }
    const ids = new Set<string>()
    for (const doc of docs) {
      if (ids.has(doc.id)) throw new Error(`知识文档 id 重复: ${doc.id}`)
      ids.add(doc.id)
    }
    this.docs = docs
    this.signature = signature
    return docs
  }
}

function parseDoc(filename: string, raw: string): LocalDoc {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) throw new Error(`${filename} 缺少 frontmatter`)
  const fm = match[1] ?? ''
  const content = (match[2] ?? '').trim()
  const id = field(fm, 'id') || filename.replace(/\.md$/, '')
  const title = field(fm, 'title') || id
  const source = field(fm, 'source') || filename
  const actors = field(fm, 'actors')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return { id, title, source, content, actors }
}

function field(frontmatter: string, key: string): string {
  return frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim() ?? ''
}

function normalizeDocument(input: KnowledgeDocumentInput): KnowledgeDocumentInput {
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('文档 id 只能包含小写字母、数字和连字符')
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title || /[\r\n]/.test(title)) throw new Error('title 必填且不能换行')
  const source = typeof input.source === 'string' ? input.source.trim() : ''
  if (!source || /[\r\n]/.test(source)) throw new Error('source 必填且不能换行')
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  if (!content) throw new Error('content 必填')
  const actors = Array.isArray(input.actors)
    ? input.actors.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : []
  return { id, title, source, content, actors }
}

function renderDocument(doc: KnowledgeDocumentInput): string {
  const lines = ['---', `id: ${doc.id}`, `title: ${doc.title}`, `source: ${doc.source}`]
  if (doc.actors && doc.actors.length > 0) lines.push(`actors: ${doc.actors.join(',')}`)
  lines.push('---', '', doc.content, '')
  return lines.join('\n')
}

function visible(doc: LocalDoc, actorId: string): boolean {
  return doc.actors.length === 0 || doc.actors.includes(actorId)
}

function scoreDoc(doc: LocalDoc, query: string): number {
  const tokens = tokenize(query)
  if (tokens.length === 0) return 0
  const title = doc.title.toLowerCase()
  const body = doc.content.toLowerCase()
  const phrase = query.trim().toLowerCase()
  let score = 0
  if (phrase && title.includes(phrase)) score += 3
  if (phrase && body.includes(phrase)) score += 2
  for (const token of tokens) {
    if (title.includes(token)) score += 1
    if (body.includes(token)) score += 0.5
  }
  return score
}

function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[\s,，。；;、]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

function snippet(content: string, query: string): string {
  const flat = content.replace(/\s+/g, ' ').trim()
  const needle = query.trim().toLowerCase().slice(0, 40)
  const idx = needle ? flat.toLowerCase().indexOf(needle) : -1
  if (idx < 0) return flat.slice(0, SNIPPET)
  const start = Math.max(0, idx - 40)
  return flat.slice(start, start + SNIPPET)
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}
