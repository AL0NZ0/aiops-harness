import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import type {
  ApiKeyRecord,
  ApiScope,
  AuthStore,
  SecurityEventRecord,
  SessionRecord,
  UserRecord,
} from './auth-store.ts'
import type { Role } from './types.ts'

const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SCRYPT_OPTIONS: ScryptOptions = {
  N: SCRYPT_N,
  r: SCRYPT_R,
  p: SCRYPT_P,
  // N=2^15, r=8 需要约 16MB；留出余量，避免 Node 默认 32MB 上限。
  maxmem: 64 * 1024 * 1024,
}

const ROLES: Role[] = ['viewer', 'operator', 'approver', 'auditor', 'admin']
const SCOPES: ApiScope[] = [
  'tasks:read',
  'tasks:write',
  'approvals:read',
  'approvals:write',
  'tools:execute',
  'knowledge:read',
  'admin',
]

export class AuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

export interface PublicUser {
  id: string
  username: string
  displayName: string
  roles: Role[]
  status: 'active' | 'disabled'
  source: string
  email?: string
  mustChangePassword: boolean
  /** 是否设置了网页登录密码；false 表示只能走 API key。 */
  hasPassword: boolean
  createdAt: string
  updatedAt: string
  lastLoginAt?: string
}

export interface ApiKeyView {
  id: string
  userId: string
  name: string
  scopes: ApiScope[]
  createdAt: string
  expiresAt?: string
  lastUsedAt?: string
  revokedAt?: string
  /** 未吊销且在提醒窗口内过期；只用于页面/接口提示，不代表 key 已失效。 */
  expiringSoon?: boolean
}

/** 会话列表视图；不包含 token 哈希和 CSRF token。 */
export interface SessionView {
  id: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  ip?: string
  userAgent?: string
}

export interface LoginResult {
  user: PublicUser
  token: string
  csrfToken: string
  expiresAt: string
}

export interface AuthContext {
  ip?: string
  userAgent?: string
}

export interface ApiKeyAuthResult {
  user: UserRecord
  key: ApiKeyRecord
}

/** 管理员视角的登录失败聚合；lockedUntil 存在表示当前仍在锁定中。 */
export interface LoginLockView {
  username: string
  ip?: string
  failures: number
  lastFailureAt: string
  lockedUntil?: string
}

/**
 * 会话/API key 缓存失效事件。多副本通过 Redis pub/sub 广播，
 * 只带 token 的 SHA-256 或 key id，不带明文凭据。
 */
export type AuthCacheInvalidation =
  | { kind: 'session'; tokenHash?: string }
  | { kind: 'apiKeys'; keyId?: string }

export interface AuthServiceOptions {
  sessionIdleMs?: number
  sessionAbsoluteMs?: number
  sessionTouchMs?: number
  /** 已验证会话的进程内缓存时间；0 表示每次请求都回源。默认 3 秒。 */
  sessionCacheMs?: number
  /** 同一 API key 两次使用事件的最小间隔；持续调用只会在闲置超过该间隔后的首次使用时记一条。 */
  apiKeyEventMs?: number
  maxLoginFailures?: number
  failureWindowMs?: number
  lockoutMs?: number
  /** 本地缓存失效后通知其他副本；多副本用 Redis 发布，单副本不设置。 */
  onInvalidate?: (change: AuthCacheInvalidation) => void
  now?: () => Date
}


export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

function scrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const key = await scrypt(password, salt)
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${key.toString('base64url')}`
}

export async function verifyPassword(password: string, encoded: string | undefined): Promise<boolean> {
  if (!encoded) return false
  const parts = encoded.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, rawN, rawR, rawP, rawSalt, rawHash] = parts
  const n = Number(rawN)
  const r = Number(rawR)
  const p = Number(rawP)
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  if (n < 1024 || n > 1_048_576 || r < 1 || r > 32 || p < 1 || p > 16) return false
  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(rawSalt ?? '', 'base64url')
    expected = Buffer.from(rawHash ?? '', 'base64url')
  } catch {
    return false
  }
  if (salt.length === 0 || expected.length === 0) return false
  let actual: Buffer
  try {
    actual = await new Promise<Buffer>((resolve, reject) => {
      scryptCallback(password, salt, expected.length, { N: n, r, p, maxmem: 128 * 1024 * 1024 }, (error, key) => {
        if (error) reject(error)
        else resolve(key)
      })
    })
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function validatePassword(password: unknown): asserts password is string {
  if (typeof password !== 'string' || password.length < 12) {
    throw new AuthError('密码至少 12 个字符', 'weak_password')
  }
  if (password.length > 256) throw new AuthError('密码不能超过 256 个字符', 'weak_password')
}

export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase()
}

function validateUsername(username: string): void {
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(username)) {
    throw new AuthError('用户名只能是小写字母、数字、点、下划线或短横线，长度 3-64', 'invalid_username')
  }
}

function validateRoles(roles: Role[]): void {
  if (roles.length === 0) throw new AuthError('至少需要一个角色', 'invalid_roles')
  if (roles.some((role) => !ROLES.includes(role))) throw new AuthError('角色不合法', 'invalid_roles')
}

function validateScopes(scopes: ApiScope[]): void {
  if (scopes.length === 0) throw new AuthError('至少需要一个 scope', 'invalid_scopes')
  if (scopes.some((scope) => !SCOPES.includes(scope))) throw new AuthError('scope 不合法', 'invalid_scopes')
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    roles: [...user.roles],
    status: user.status,
    source: user.source,
    ...(user.email ? { email: user.email } : {}),
    mustChangePassword: user.mustChangePassword,
    hasPassword: Boolean(user.passwordHash),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    ...(user.lastLoginAt ? { lastLoginAt: user.lastLoginAt } : {}),
  }
}

export function toApiKeyView(key: ApiKeyRecord): ApiKeyView {
  return {
    id: key.id,
    userId: key.userId,
    name: key.name,
    scopes: [...key.scopes],
    createdAt: key.createdAt,
    ...(key.expiresAt ? { expiresAt: key.expiresAt } : {}),
    ...(key.lastUsedAt ? { lastUsedAt: key.lastUsedAt } : {}),
    ...(key.revokedAt ? { revokedAt: key.revokedAt } : {}),
  }
}

export class AuthService {
  private readonly sessionIdleMs: number
  private readonly sessionAbsoluteMs: number
  private readonly sessionTouchMs: number
  private readonly sessionCacheMs: number
  private readonly sessionCache = new Map<
    string,
    { user: UserRecord; session: SessionRecord; expiresAt: number }
  >()
  /**
   * 同一 token 的并发校验共用一次存储读取。首屏和轮询会同时发出多个请求，
   * 缓存刚过期时如果各查各的，会把一次会话查询放大成每个请求两次。
   */
  private readonly sessionInflight = new Map<
    string,
    Promise<{ user: UserRecord; session: SessionRecord } | undefined>
  >()
  private readonly apiKeyCache = new Map<string, { result: ApiKeyAuthResult; expiresAt: number }>()
  private readonly apiKeyEventMs: number
  private readonly maxLoginFailures: number
  private readonly failureWindowMs: number
  private readonly lockoutMs: number
  private readonly now: () => Date
  private readonly onInvalidate?: (change: AuthCacheInvalidation) => void

  constructor(
    private readonly store: AuthStore,
    options: AuthServiceOptions = {},
  ) {
    this.sessionIdleMs = options.sessionIdleMs ?? 12 * 60 * 60 * 1000
    this.sessionAbsoluteMs = options.sessionAbsoluteMs ?? 7 * 24 * 60 * 60 * 1000
    this.sessionTouchMs = options.sessionTouchMs ?? 60 * 1000
    const cacheMs = options.sessionCacheMs ?? 3_000
    this.sessionCacheMs = Number.isFinite(cacheMs) ? Math.min(Math.max(0, cacheMs), 60_000) : 3_000
    this.apiKeyEventMs = options.apiKeyEventMs ?? 60 * 60 * 1000
    this.maxLoginFailures = options.maxLoginFailures ?? 5
    this.failureWindowMs = options.failureWindowMs ?? 15 * 60 * 1000
    this.lockoutMs = options.lockoutMs ?? 15 * 60 * 1000
    this.now = options.now ?? (() => new Date())
    this.onInvalidate = options.onInvalidate
  }

  async login(username: string, password: string, context: AuthContext = {}): Promise<LoginResult> {
    const normalized = normalizeUsername(username)
    const key = this.failureKey(normalized, context.ip)
    await this.assertNotLocked(key)
    const user = await this.store.getUserByUsername(normalized)
    const ok = await verifyPassword(password, user?.passwordHash)
    if (!user || !ok || user.status !== 'active') {
      await this.recordFailure(key)
      await this.recordEvent('auth.login_failed', context, {
        username: normalized,
        ...(user?.id ? { userId: user.id } : {}),
      })
      throw new AuthError('用户名或密码错误', 'invalid_credentials', 401)
    }
    await this.store.clearLoginFailures(key)
    const now = this.now()
    const token = randomToken()
    const csrfToken = randomToken(24)
    const createdAt = now.toISOString()
    const expiresAt = new Date(now.getTime() + this.sessionAbsoluteMs).toISOString()
    await this.store.createSession({
      id: `sess_${randomBytes(12).toString('hex')}`,
      tokenHash: hashToken(token),
      userId: user.id,
      csrfToken,
      createdAt,
      expiresAt,
      lastSeenAt: createdAt,
      ...(context.ip ? { ip: context.ip } : {}),
      ...(context.userAgent ? { userAgent: context.userAgent.slice(0, 512) } : {}),
    })
    user.lastLoginAt = createdAt
    user.updatedAt = createdAt
    await this.store.saveUser(user)
    await this.recordEvent('auth.login_succeeded', context, { userId: user.id, username: user.username })
    return { user: toPublicUser(user), token, csrfToken, expiresAt }
  }

  async verifySession(token: string): Promise<{ user: UserRecord; session: SessionRecord } | undefined> {
    if (!token) return undefined
    const tokenHash = hashToken(token)
    const now = this.now()
    const nowMs = now.getTime()
    const cached = this.sessionCache.get(tokenHash)
    if (cached && cached.expiresAt > nowMs) {
      const { user, session } = cached
      if (session.expiresAt <= now.toISOString() || Date.parse(session.lastSeenAt) + this.sessionIdleMs <= nowMs) {
        this.sessionCache.delete(tokenHash)
        await this.store.deleteSession(tokenHash)
        return undefined
      }
      if (nowMs - Date.parse(session.lastSeenAt) >= this.sessionTouchMs) {
        const lastSeenAt = now.toISOString()
        await this.store.touchSession(tokenHash, lastSeenAt)
        session.lastSeenAt = lastSeenAt
      }
      return { user, session }
    }
    if (cached) this.sessionCache.delete(tokenHash)
    const inflight = this.sessionInflight.get(tokenHash)
    if (inflight) return inflight
    const load = this.loadSession(tokenHash).finally(() => {
      if (this.sessionInflight.get(tokenHash) === load) this.sessionInflight.delete(tokenHash)
    })
    this.sessionInflight.set(tokenHash, load)
    return load
  }

  /** 缓存未命中时真正查库；同一 token 的并发请求由 verifySession 合并成一次。 */
  private async loadSession(tokenHash: string): Promise<{ user: UserRecord; session: SessionRecord } | undefined> {
    const now = this.now()
    const session = await this.store.getSession(tokenHash)
    if (!session) return undefined
    if (session.expiresAt <= now.toISOString() || Date.parse(session.lastSeenAt) + this.sessionIdleMs <= now.getTime()) {
      await this.store.deleteSession(tokenHash)
      return undefined
    }
    const user = await this.store.getUser(session.userId)
    if (!user || user.status !== 'active') {
      await this.store.deleteSession(tokenHash)
      return undefined
    }
    if (now.getTime() - Date.parse(session.lastSeenAt) >= this.sessionTouchMs) {
      const lastSeenAt = now.toISOString()
      await this.store.touchSession(tokenHash, lastSeenAt)
      session.lastSeenAt = lastSeenAt
    }
    this.cacheSession(tokenHash, user, session, now.getTime())
    return { user, session }
  }

  private cacheSession(tokenHash: string, user: UserRecord, session: SessionRecord, nowMs: number): void {
    if (this.sessionCacheMs <= 0) return
    if (this.sessionCache.size >= 5_000) {
      for (const [key, entry] of this.sessionCache) {
        if (entry.expiresAt <= nowMs) this.sessionCache.delete(key)
      }
      if (this.sessionCache.size >= 5_000) {
        const oldest = this.sessionCache.keys().next().value
        if (oldest) this.sessionCache.delete(oldest)
      }
    }
    this.sessionCache.set(tokenHash, { user, session, expiresAt: nowMs + this.sessionCacheMs })
  }

  /** 会话/用户状态变化后清缓存；不传 tokenHash 时整表清空，避免跨实例和批量操作的旧快照。 */
  private invalidateSessionCache(tokenHash?: string): void {
    if (tokenHash) this.sessionCache.delete(tokenHash)
    else this.sessionCache.clear()
    this.onInvalidate?.(tokenHash ? { kind: 'session', tokenHash } : { kind: 'session' })
  }

  /**
   * 其他副本通过 Redis 广播过来的失效事件。只清缓存，不再向外发布，
   * 避免多个副本互相回环；消息格式不合法时忽略。
   */
  applyRemoteInvalidation(change: unknown): void {
    if (!change || typeof change !== 'object') return
    const event = change as { kind?: unknown; tokenHash?: unknown; keyId?: unknown }
    if (event.kind === 'session') {
      const tokenHash = typeof event.tokenHash === 'string' && event.tokenHash ? event.tokenHash : undefined
      if (tokenHash) this.sessionCache.delete(tokenHash)
      else this.sessionCache.clear()
      return
    }
    if (event.kind === 'apiKeys') {
      const keyId = typeof event.keyId === 'string' && event.keyId ? event.keyId : undefined
      if (keyId) {
        for (const [hash, entry] of this.apiKeyCache) {
          if (entry.result.key.id === keyId) this.apiKeyCache.delete(hash)
        }
      } else {
        this.apiKeyCache.clear()
      }
    }
  }

  async logout(token: string, context: AuthContext = {}): Promise<void> {
    if (!token) return
    const tokenHash = hashToken(token)
    const session = await this.store.getSession(tokenHash)
    await this.store.deleteSession(tokenHash)
    this.invalidateSessionCache(tokenHash)
    if (session) await this.recordEvent('auth.logout', context, { userId: session.userId })
  }

  /** 列出仍有效的网页会话；currentTokenHash 对应的会话标记 current。 */
  async listActiveSessions(
    userId: string,
    currentTokenHash?: string,
  ): Promise<Array<SessionView & { current: boolean }>> {
    const now = this.now()
    const nowIso = now.toISOString()
    const sessions = await this.store.listSessionsForUser(userId)
    return sessions
      .filter(
        (session) =>
          session.expiresAt > nowIso && Date.parse(session.lastSeenAt) + this.sessionIdleMs > now.getTime(),
      )
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((session) => ({
        id: session.id,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt,
        expiresAt: session.expiresAt,
        ...(session.ip ? { ip: session.ip } : {}),
        ...(session.userAgent ? { userAgent: session.userAgent } : {}),
        current: session.tokenHash === currentTokenHash,
      }))
  }

  /** 注销指定会话；只能注销自己的会话。返回 false 表示不存在或不属于该用户。 */
  async revokeSession(userId: string, sessionId: string, context: AuthContext = {}): Promise<boolean> {
    const removed = await this.store.deleteSessionForUser(userId, sessionId)
    if (removed) {
      this.invalidateSessionCache()
      await this.recordEvent('auth.session_revoked', context, { userId, sessionId })
    }
    return removed
  }

  /** 保留当前会话，注销该用户其它所有会话。 */
  async revokeOtherSessions(
    userId: string,
    currentToken: string,
    context: AuthContext = {},
  ): Promise<number> {
    const removed = await this.store.deleteOtherSessionsForUser(userId, hashToken(currentToken))
    if (removed > 0) {
      this.invalidateSessionCache()
      await this.recordEvent('auth.sessions_revoked', context, { userId, count: removed })
    }
    return removed
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    nextPassword: string,
    keepToken?: string,
  ): Promise<void> {
    const user = await this.store.getUser(userId)
    if (!user) throw new AuthError('用户不存在', 'not_found', 404)
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      throw new AuthError('当前密码不正确', 'invalid_credentials', 401)
    }
    validatePassword(nextPassword)
    if (nextPassword === currentPassword) throw new AuthError('新密码不能和旧密码相同', 'weak_password')
    const current = keepToken ? await this.store.getSession(hashToken(keepToken)) : undefined
    user.passwordHash = await hashPassword(nextPassword)
    user.mustChangePassword = false
    user.updatedAt = this.now().toISOString()
    await this.store.saveUser(user)
    await this.store.deleteSessionsForUser(user.id)
    this.invalidateSessionCache()
    if (current && current.userId === user.id) await this.store.createSession(current)
    await this.recordEvent('auth.password_changed', {}, { userId: user.id })
  }

  async resetPassword(userId: string, nextPassword: string): Promise<void> {
    const user = await this.store.getUser(userId)
    if (!user) throw new AuthError('用户不存在', 'not_found', 404)
    validatePassword(nextPassword)
    user.passwordHash = await hashPassword(nextPassword)
    user.mustChangePassword = true
    user.updatedAt = this.now().toISOString()
    await this.store.saveUser(user)
    await this.store.deleteSessionsForUser(user.id)
    this.invalidateSessionCache()
    // 重置密码视为管理员主动干预，一并清掉该用户的登录失败记录，避免改完密码仍被锁在门外。
    const locksCleared = await this.store.clearLoginFailuresForUsername(user.username)
    await this.recordEvent('auth.password_reset', {}, { userId: user.id, locksCleared })
  }

  async createUser(input: {
    username: string
    displayName?: string
    password?: string
    roles: Role[]
    email?: string
    mustChangePassword?: boolean
  }): Promise<UserRecord> {
    const username = normalizeUsername(input.username)
    validateUsername(username)
    validateRoles(input.roles)
    // 不传密码表示只能通过 API key 使用的账号（DSH/WorkBuddy 这类客户端）。
    const hasPassword = input.password !== undefined
    if (hasPassword) validatePassword(input.password)
    const now = this.now().toISOString()
    const user: UserRecord = {
      id: `usr_${randomBytes(8).toString('hex')}`,
      username,
      displayName: input.displayName?.trim() || username,
      ...(hasPassword ? { passwordHash: await hashPassword(input.password!) } : {}),
      roles: [...new Set(input.roles)],
      status: 'active',
      source: 'local',
      ...(input.email ? { email: input.email } : {}),
      mustChangePassword: hasPassword ? (input.mustChangePassword ?? false) : false,
      createdAt: now,
      updatedAt: now,
    }
    await this.store.createUser(user)
    await this.recordEvent('auth.user_created', {}, { userId: user.id, username: user.username })
    return user
  }

  async updateUser(
    userId: string,
    patch: { displayName?: string; roles?: Role[]; status?: 'active' | 'disabled' },
  ): Promise<UserRecord> {
    const user = await this.store.getUser(userId)
    if (!user) throw new AuthError('用户不存在', 'not_found', 404)
    const losingAdmin =
      user.roles.includes('admin') &&
      user.status === 'active' &&
      (patch.status === 'disabled' || (patch.roles !== undefined && !patch.roles.includes('admin')))
    if (losingAdmin) {
      const others = (await this.store.listUsers()).filter(
        (item) => item.id !== user.id && item.status === 'active' && item.roles.includes('admin'),
      )
      if (others.length === 0) throw new AuthError('不能停用或降级最后一个管理员', 'last_admin', 409)
    }
    if (patch.displayName !== undefined) user.displayName = patch.displayName.trim() || user.username
    if (patch.roles !== undefined) {
      validateRoles(patch.roles)
      user.roles = [...new Set(patch.roles)]
    }
    if (patch.status !== undefined) user.status = patch.status
    user.updatedAt = this.now().toISOString()
    await this.store.saveUser(user)
    this.invalidateSessionCache()
    this.invalidateApiKeyCache()
    if (user.status === 'disabled') await this.store.deleteSessionsForUser(user.id)
    await this.recordEvent('auth.user_updated', {}, { userId: user.id, username: user.username })
    return user
  }

  async listUsers(): Promise<UserRecord[]> {
    return (await this.store.listUsers()).sort((a, b) => a.username.localeCompare(b.username))
  }

  async createApiKey(
    userId: string,
    input: { name: string; scopes: ApiScope[]; expiresAt?: string; issuedBy?: string },
  ): Promise<{ key: ApiKeyView; token: string }> {
    const user = await this.store.getUser(userId)
    if (!user) throw new AuthError('用户不存在', 'not_found', 404)
    const name = input.name.trim()
    if (!name) throw new AuthError('key 名称不能为空', 'bad_request')
    validateScopes(input.scopes)
    // 未显式指定时按 AIOPS_API_KEY_TTL_DAYS 给默认有效期；0/未设置表示不自动过期。
    const ttlDays = Number(process.env.AIOPS_API_KEY_TTL_DAYS ?? 0)
    const defaultExpiresAt =
      Number.isFinite(ttlDays) && ttlDays > 0
        ? new Date(this.now().getTime() + ttlDays * 86_400_000).toISOString()
        : undefined
    const expiresAt = input.expiresAt ?? defaultExpiresAt
    if (expiresAt && Date.parse(expiresAt) <= this.now().getTime()) {
      throw new AuthError('过期时间必须晚于现在', 'bad_request')
    }
    const id = `key${randomBytes(8).toString('hex')}`
    const token = `aiops_${id}_${randomToken()}`
    const record: ApiKeyRecord = {
      id,
      userId,
      name,
      tokenHash: hashToken(token),
      scopes: [...new Set(input.scopes)],
      createdAt: this.now().toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
    }
    await this.store.createApiKey(record)
    await this.recordEvent('auth.api_key_created', {}, {
      userId,
      keyId: id,
      keyName: name,
      ...(input.issuedBy ? { issuedBy: input.issuedBy } : {}),
    })
    return { key: toApiKeyView(record), token }
  }

  async listApiKeys(userId?: string): Promise<ApiKeyView[]> {
    const soon = this.now().getTime() + 7 * 86_400_000
    return (await this.store.listApiKeys(userId)).map((key) => ({
      ...toApiKeyView(key),
      ...(key.expiresAt && !key.revokedAt && Date.parse(key.expiresAt) <= soon ? { expiringSoon: true } : {}),
    }))
  }

  /** 到期提醒：未吊销且将在 withinDays 天内过期的 key。 */
  async expiringApiKeys(withinDays: number): Promise<Array<ApiKeyView & { userId: string }>> {
    const now = this.now().getTime()
    const deadline = now + withinDays * 86_400_000
    return (await this.store.listApiKeys())
      .filter((key) => {
        if (!key.expiresAt || key.revokedAt) return false
        const expiresAt = Date.parse(key.expiresAt)
        // 已经过期的 key 不再提醒，等保留期清理。
        return expiresAt > now && expiresAt <= deadline
      })
      .map((key) => ({ ...toApiKeyView(key), expiringSoon: true }))
  }

  /** 清理过期/吊销的 key 行；保留期内仍可在页面看到历史。 */
  async cleanupApiKeys(before: string): Promise<number> {
    return this.store.purgeApiKeys(before)
  }

  /**
   * 轮换：按旧 key 的名称、scope 和原始有效期签发新 key，再吊销旧 key。
   * 旧 key 已吊销或不存在时报错；新 token 只在这里返回一次。
   */
  async rotateApiKey(id: string, issuedBy?: string): Promise<{ key: ApiKeyView; token: string }> {
    const old = await this.store.getApiKey(id)
    if (!old) throw new AuthError('API key 不存在', 'not_found', 404)
    if (old.revokedAt) throw new AuthError('已吊销的 key 不能轮换', 'bad_request')
    const lifetime = old.expiresAt ? Date.parse(old.expiresAt) - Date.parse(old.createdAt) : undefined
    const expiresAt =
      lifetime && Number.isFinite(lifetime) && lifetime > 0
        ? new Date(this.now().getTime() + lifetime).toISOString()
        : undefined
    const created = await this.createApiKey(old.userId, {
      name: old.name,
      scopes: old.scopes,
      ...(expiresAt ? { expiresAt } : {}),
      ...(issuedBy ? { issuedBy } : {}),
    })
    await this.revokeApiKey(old.id)
    await this.recordEvent('auth.api_key_rotated', {}, {
      userId: old.userId,
      keyId: created.key.id,
      replacedKeyId: old.id,
      ...(issuedBy ? { issuedBy } : {}),
    })
    return created
  }

  async revokeApiKey(id: string): Promise<boolean> {
    const key = await this.store.getApiKey(id)
    if (!key) return false
    const revoked = await this.store.revokeApiKey(id, this.now().toISOString())
    if (revoked) {
      this.invalidateApiKeyCache(id)
      await this.recordEvent('auth.api_key_revoked', {}, { userId: key.userId, keyId: id })
    }
    return revoked
  }

  async resolveApiKey(token: string, context: AuthContext = {}): Promise<ApiKeyAuthResult | undefined> {
    const match = /^aiops_(key[0-9a-f]+)_(.+)$/.exec(token)
    if (!match) return undefined
    const [, id, secret] = match
    if (!secret) return undefined
    const tokenHash = hashToken(token)
    const now = this.now()
    const nowMs = now.getTime()
    const cached = this.apiKeyCache.get(tokenHash)
    if (cached && cached.expiresAt > nowMs) {
      const { result } = cached
      if (result.key.revokedAt || (result.key.expiresAt && result.key.expiresAt <= now.toISOString())) {
        this.apiKeyCache.delete(tokenHash)
        return undefined
      }
      await this.touchCachedApiKey(result.key, now, nowMs)
      return result
    }
    if (cached) this.apiKeyCache.delete(tokenHash)
    const key = await this.store.getApiKey(id)
    if (!key) return undefined
    const digest = Buffer.from(tokenHash, 'hex')
    const expected = Buffer.from(key.tokenHash, 'hex')
    if (digest.length !== expected.length || !timingSafeEqual(digest, expected)) return undefined
    if (key.revokedAt) return undefined
    if (key.expiresAt && key.expiresAt <= now.toISOString()) return undefined
    const user = await this.store.getUser(key.userId)
    if (!user || user.status !== 'active') return undefined
    const previousMs = key.lastUsedAt ? Date.parse(key.lastUsedAt) : Number.NaN
    const gap = Number.isFinite(previousMs) ? nowMs - previousMs : Number.POSITIVE_INFINITY
    if (gap >= this.sessionTouchMs) {
      const lastUsedAt = now.toISOString()
      await this.store.touchApiKey(key.id, lastUsedAt)
      key.lastUsedAt = lastUsedAt
    }
    // 使用事件降噪：同一 key 闲置超过 apiKeyEventMs 后的首次使用才记一条，持续调用不刷屏。
    if (gap >= this.apiKeyEventMs) {
      await this.recordEvent('auth.api_key_used', context, { userId: user.id, keyId: key.id })
    }
    this.cacheApiKey(tokenHash, { user, key }, nowMs)
    return { user, key }
  }

  private async touchCachedApiKey(key: ApiKeyRecord, now: Date, nowMs: number): Promise<void> {
    const previousMs = key.lastUsedAt ? Date.parse(key.lastUsedAt) : Number.NaN
    if (Number.isFinite(previousMs) && nowMs - previousMs < this.sessionTouchMs) return
    const lastUsedAt = now.toISOString()
    await this.store.touchApiKey(key.id, lastUsedAt)
    key.lastUsedAt = lastUsedAt
  }

  private cacheApiKey(tokenHash: string, result: ApiKeyAuthResult, nowMs: number): void {
    if (this.sessionCacheMs <= 0) return
    if (this.apiKeyCache.size >= 5_000) {
      for (const [hash, entry] of this.apiKeyCache) {
        if (entry.expiresAt <= nowMs) this.apiKeyCache.delete(hash)
      }
      if (this.apiKeyCache.size >= 5_000) {
        const oldest = this.apiKeyCache.keys().next().value
        if (oldest) this.apiKeyCache.delete(oldest)
      }
    }
    this.apiKeyCache.set(tokenHash, { result, expiresAt: nowMs + this.sessionCacheMs })
  }

  /** 吊销/轮换后立即失效；不传 id 时整表清空。 */
  private invalidateApiKeyCache(id?: string): void {
    if (!id) {
      this.apiKeyCache.clear()
    } else {
      for (const [hash, entry] of this.apiKeyCache) {
        if (entry.result.key.id === id) this.apiKeyCache.delete(hash)
      }
    }
    this.onInvalidate?.(id ? { kind: 'apiKeys', keyId: id } : { kind: 'apiKeys' })
  }

  async listSecurityEvents(
    limit = 100,
    offset = 0,
    filter: { since?: string; until?: string; type?: string } = {},
  ): Promise<SecurityEventRecord[]> {
    return this.store.listSecurityEvents(Math.min(Math.max(limit, 1), 500), Math.max(0, offset), filter)
  }

  /** 导出专用：允许大于页面分页上限，但仍限制单次条数，避免一次拉爆内存。 */
  async exportSecurityEvents(
    limit: number,
    filter: { since?: string; until?: string; type?: string } = {},
  ): Promise<SecurityEventRecord[]> {
    return this.store.listSecurityEvents(Math.min(Math.max(limit, 1), 5000), 0, filter)
  }

  async countSecurityEvents(): Promise<number> {
    return this.store.countSecurityEvents()
  }

  /** 保留期清理；返回删除条数。 */
  async cleanupSecurityEvents(before: string): Promise<number> {
    return this.store.purgeSecurityEvents(before)
  }

  /** 配置类变更和登录/账号事件共用同一张事件表；detail 禁止放密码、token、私钥。 */
  async recordConfigEvent(
    type: string,
    detail: Record<string, unknown>,
    context: AuthContext = {},
  ): Promise<void> {
    await this.recordEvent(type, context, detail)
  }

  async cleanupSessions(): Promise<void> {
    await this.store.purgeExpiredSessions(this.now().toISOString())
  }

  /** 登录失败记录只保留一个失败窗口，过期行定期清掉。 */
  async cleanupLoginFailures(): Promise<number> {
    return this.store.purgeLoginFailures(new Date(this.now().getTime() - this.failureWindowMs).toISOString())
  }

  /** 管理页展示最近一个失败窗口内的所有用户名 + IP，并标出仍在锁定的条目。 */
  async listLoginLocks(): Promise<LoginLockView[]> {
    if (this.maxLoginFailures <= 0) return []
    const now = this.now().getTime()
    const since = new Date(now - this.failureWindowMs).toISOString()
    const rows = await this.store.listLoginFailureSummaries(since)
    return rows.map(({ attemptKey, failures, lastAt }) => {
      const separator = attemptKey.indexOf('|')
      const username = separator === -1 ? attemptKey : attemptKey.slice(0, separator)
      const ip = separator === -1 ? '' : attemptKey.slice(separator + 1)
      const lastFailure = Date.parse(lastAt)
      const lockedUntil =
        failures >= this.maxLoginFailures && Number.isFinite(lastFailure) && now < lastFailure + this.lockoutMs
          ? new Date(lastFailure + this.lockoutMs).toISOString()
          : undefined
      return {
        username,
        ...(ip && ip !== '-' ? { ip } : {}),
        failures,
        lastFailureAt: lastAt,
        ...(lockedUntil ? { lockedUntil } : {}),
      }
    })
  }

  /** 解锁按用户名清掉所有来源 IP 的失败记录；返回删除的失败条数。 */
  async clearLoginLocks(usernameInput: string, context: AuthContext = {}): Promise<number> {
    const username = normalizeUsername(usernameInput)
    validateUsername(username)
    const cleared = await this.store.clearLoginFailuresForUsername(username)
    await this.recordEvent('auth.login_locks_cleared', context, { username, failures: cleared })
    return cleared
  }

  private failureKey(username: string, ip?: string): string {
    return `${username}|${ip ?? '-'}`
  }

  /**
   * 失败计数落在共享存储里，多实例共用同一把锁。
   * 窗口内失败达到阈值后，从最近一次失败起锁定 lockoutMs；锁定期间的尝试直接拒绝，
   * 不再记录失败，也不会延长锁定时间。
   */
  private async assertNotLocked(key: string): Promise<void> {
    if (this.maxLoginFailures <= 0) return
    const now = this.now().getTime()
    const since = new Date(now - this.failureWindowMs).toISOString()
    const recent = await this.store.listLoginFailures(key, since, this.maxLoginFailures)
    if (recent.length < this.maxLoginFailures) return
    const newest = Date.parse(recent[0] ?? '')
    if (Number.isFinite(newest) && now < newest + this.lockoutMs) {
      throw new AuthError('登录失败次数过多，请稍后再试', 'locked', 429)
    }
  }

  private async recordFailure(key: string): Promise<void> {
    await this.store.recordLoginFailure(key, this.now().toISOString())
  }

  private async recordEvent(type: string, context: AuthContext, detail: Record<string, unknown>): Promise<void> {
    await this.store.appendSecurityEvent({
      id: `sec_${randomBytes(8).toString('hex')}`,
      at: this.now().toISOString(),
      type,
      ...(typeof detail.userId === 'string' ? { userId: detail.userId } : {}),
      ...(typeof detail.username === 'string' ? { username: detail.username } : {}),
      ...(context.ip ? { ip: context.ip } : {}),
      detail,
    })
  }
}