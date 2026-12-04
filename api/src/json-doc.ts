import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { log } from './log.ts'

/** 一份完整 JSON 文档的快照；version 用于多副本写入 CAS。 */
export interface DocSnapshot {
  body: string | null
  version: number
}

export class DocumentConflictError extends Error {
  constructor(readonly document: string) {
    super(`配置 ${document} 已被其他实例修改，请刷新页面后重试`)
    this.name = 'DocumentConflictError'
  }
}

/**
 * 运行数据（资产、凭证、MCP、通知等）的持久化后端。
 * 文件后端只服务单进程和测试；MySQL 后端被多个副本共享，写入必须带版本校验，
 * 避免后保存的旧快照覆盖别人刚写入的数据。
 */
export interface JsonDocBackend {
  /** 是否被多个进程共享。共享时 store 每次访问前校验版本，不能把内存当权威。 */
  readonly shared: boolean
  read(): Promise<DocSnapshot>
  version(): Promise<number>
  /** expectedVersion 不匹配时抛 DocumentConflictError，返回新版本。 */
  write(body: string, expectedVersion: number): Promise<number>
}

/** file 为 null 时只存在内存里，供测试和无数据库模式使用。 */
export class FileJsonDocBackend implements JsonDocBackend {
  readonly shared = false
  private current = 0

  constructor(private readonly file: string | null) {}

  async read(): Promise<DocSnapshot> {
    if (!this.file) return { body: null, version: this.current }
    try {
      return { body: await readFile(this.file, 'utf8'), version: this.current }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { body: null, version: this.current }
      throw error
    }
  }

  async version(): Promise<number> {
    return this.current
  }

  async write(body: string): Promise<number> {
    if (this.file) {
      await mkdir(path.dirname(this.file), { recursive: true })
      // 临时文件必须独占，批量写入不能共用同一个名字互相覆盖。
      const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temp, body, { mode: 0o600 })
      await rename(temp, this.file)
      await chmod(this.file, 0o600)
    }
    this.current += 1
    return this.current
  }
}

/** MySqlStore 暴露给文档后端的最小接口，避免反向依赖整个 Store。 */
export interface DocumentDatabase {
  readDocument(name: string): Promise<DocSnapshot | undefined>
  documentVersion(name: string): Promise<number>
  writeDocument(name: string, body: string, expectedVersion: number): Promise<number>
}

export class MySqlDocumentBackend implements JsonDocBackend {
  readonly shared = true

  constructor(
    private readonly db: DocumentDatabase,
    private readonly name: string,
  ) {}

  read(): Promise<DocSnapshot> {
    return this.db.readDocument(this.name).then((doc) => doc ?? { body: null, version: 0 })
  }

  version(): Promise<number> {
    return this.db.documentVersion(this.name)
  }

  write(body: string, expectedVersion: number): Promise<number> {
    return this.db.writeDocument(this.name, body, expectedVersion)
  }
}

/**
 * 首次切到 MySQL 时把旧的 data/*.json 导入数据库。
 * 只在数据库里还没有这份文档时读旧文件，导入成功后旧文件原样保留，作为回滚线索。
 */
export class LegacyImportBackend implements JsonDocBackend {
  readonly shared: boolean
  private imported = false
  private readonly legacy: FileJsonDocBackend

  constructor(
    private readonly primary: JsonDocBackend,
    file: string,
    private readonly label: string,
  ) {
    this.shared = primary.shared
    this.legacy = new FileJsonDocBackend(file)
  }

  async read(): Promise<DocSnapshot> {
    const doc = await this.primary.read()
    if (doc.body !== null || this.imported) return doc
    const old = await this.legacy.read()
    if (old.body === null) {
      this.imported = true
      return doc
    }
    try {
      const version = await this.primary.write(old.body, 0)
      this.imported = true
      log.info('已将旧 JSON 数据导入 MySQL', { document: this.label })
      return { body: old.body, version }
    } catch (error) {
      // 另一个副本同时导入时以数据库版本为准，不重复报错。
      if (error instanceof DocumentConflictError) {
        const again = await this.primary.read()
        if (again.body !== null) {
          this.imported = true
          return again
        }
      }
      // 数据库暂时不可用等错误不置 imported，下次读取继续尝试导入。
      throw error
    }
  }

  version(): Promise<number> {
    return this.primary.version()
  }

  write(body: string, expectedVersion: number): Promise<number> {
    return this.primary.write(body, expectedVersion)
  }
}