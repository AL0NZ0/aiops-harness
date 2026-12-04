/**
 * GET 列表响应的进程内短缓存。
 *
 * 500 人同时在线时，浏览器轮询、刷新页面和多标签页会让同一账号在很短时间内
 * 重复请求同一份列表。缓存命中时不再查库、不再序列化，`If-None-Match` 一致
 * 直接返回 304。缓存只在这个进程内有效，多副本不共享；写请求会清掉该账号
 * 的全部缓存，避免用户操作后看到旧数据。
 */

export interface CachedResponse {
  body: string
  etag: string
}

interface CacheEntry extends CachedResponse {
  expiresAt: number
}

/**
 * 只缓存轮询最频繁、响应体较大的列表接口。任务详情、审批详情等按单条读取的
 * 接口不在这里，避免把实时状态拖慢。
 */
const CACHEABLE_PATHS = new Set(['/api/tasks', '/api/approvals', '/api/overview'])

export function isCacheableGetPath(pathname: string): boolean {
  return CACHEABLE_PATHS.has(pathname)
}

/** `AIOPS_HTTP_CACHE_MS`：默认 0（关闭），范围 100-60000 毫秒。 */
export function responseCacheTtl(raw = process.env.AIOPS_HTTP_CACHE_MS): number {
  if (raw === undefined || raw === '') return 0
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.max(Math.round(value), 100), 60_000)
}

export class ResponseCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(ttlMs: number, maxEntries = 1000, now: () => number = Date.now) {
    this.ttlMs = Math.max(0, ttlMs)
    this.maxEntries = Math.max(1, maxEntries)
    this.now = now
  }

  get(key: string): CachedResponse | undefined {
    if (this.ttlMs <= 0) return undefined
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key)
      return undefined
    }
    // 命中的条目移到队尾，配合淘汰时从队头删除，近似 LRU。
    this.entries.delete(key)
    this.entries.set(key, entry)
    return { body: entry.body, etag: entry.etag }
  }

  set(key: string, body: string, etag: string): void {
    if (this.ttlMs <= 0) return
    if (this.entries.size >= this.maxEntries) this.evict()
    this.entries.set(key, { body, etag, expiresAt: this.now() + this.ttlMs })
  }

  /** 写操作后清掉该账号的缓存；key 前缀固定是 `actorId\n`。 */
  clearActor(actorId: string): void {
    const prefix = `${actorId}\n`
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key)
    }
  }

  get size(): number {
    return this.entries.size
  }

  private evict(): void {
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key)
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done) return
      this.entries.delete(oldest.value)
    }
  }
}

export function cacheKey(actorId: string, pathname: string, search: string): string {
  return `${actorId}\n${pathname}${search}`
}