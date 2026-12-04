import { FileJsonDocBackend, type JsonDocBackend } from './json-doc.ts'
import {
  decryptFields,
  encryptFields,
  hasPlaintextSecret,
  plaintextCodec,
  type SecretCodec,
} from './secret-box.ts'
import { normalizeReadPaths } from './ssh-read.ts'

export interface AssetRecord {
  name: string
  owner?: string
  tier?: string
  host?: string
  ip?: string
  env?: string
  repo?: string
  note?: string
  sshPort?: number
  sshUser?: string
  sshCredentialId?: string
  sshPassword?: string
  sshKey?: string
  sshPassphrase?: string
  /** SHA256:<base64 无填充>；为空表示尚未信任主机密钥，SSH 拒绝连接。 */
  sshHostKeyFingerprint?: string
  /** 跳板机资产名；连接目标前先经这些主机转发。 */
  sshJumpAsset?: string
  /**
   * `ssh.logs` 允许读取的绝对路径（文件或目录前缀）。只有 admin 能改；
   * 为空表示该资产不开放文件日志读取，仍需 ssh.exec 走审批。
   */
  sshReadPaths?: string[]
}

export interface AssetView {
  name: string
  owner?: string
  tier?: string
  host?: string
  ip?: string
  env?: string
  repo?: string
  note?: string
  sshPort?: number
  sshUser?: string
  sshCredentialId?: string
  hasPassword: boolean
  hasKey: boolean
  sshHostKeyFingerprint?: string
  sshJumpAsset?: string
  sshReadPaths?: string[]
}

const SECRETS = ['sshPassword', 'sshKey', 'sshPassphrase'] as const

const DEMO_ASSETS: AssetRecord[] = [
  {
    name: 'checkout-api',
    owner: 'shop-team',
    tier: 'critical',
    host: 'checkout-api-7d9c',
    env: 'demo',
    repo: 'git.example/shop/checkout',
  },
  {
    name: 'payments-api',
    owner: 'pay-team',
    tier: 'critical',
    host: 'payments-api-5b2a',
    env: 'demo',
    repo: 'git.example/pay/payments',
  },
]

const NAME = /^[a-z0-9][a-z0-9._-]*$/

/**
 * 本地资产/机器信息。CMDB 接不进来时，这就是 CMDB 的替身。
 * file 为 null 时只放在内存里，测试用。
 */
export class AssetStore {
  private records: AssetRecord[] | undefined
  /** 写盘串行队列：批量操作会并发 upsert，不能共用一个临时文件互相覆盖。 */
  private writeChain: Promise<void> = Promise.resolve()
  /** 文档版本：MySQL 模式下每次访问前比对，别的副本改过就从数据库重读。 */
  private version = 0
  /** 内存修改计数：后台重读期间发生过本地写入时丢弃这次重读，避免覆盖内存里的新值。 */
  private revision = 0
  /** 首次加载只跑一次，并发调用共用同一个 Promise，避免后完成的加载覆盖已有修改。 */
  private loadPromise: Promise<void> | undefined

  constructor(
    private readonly file: string | null,
    private readonly seed: AssetRecord[] = DEMO_ASSETS,
    private readonly codec: SecretCodec = plaintextCodec,
    private readonly backend: JsonDocBackend = new FileJsonDocBackend(file),
  ) {}

  async list(): Promise<AssetRecord[]> {
    await this.load()
    return this.records!.map((item) => ({ ...item }))
  }

  async get(name: string): Promise<AssetRecord | undefined> {
    await this.load()
    return this.records!.find((item) => item.name === name)
  }

  async upsert(input: AssetRecord): Promise<AssetRecord> {
    const record = normalize(input)
    await this.load()
    this.revision += 1
    if (record.sshJumpAsset) this.validateJump(record)
    const index = this.records!.findIndex((item) => item.name === record.name)
    const existing = index >= 0 ? this.records![index] : undefined
    if (existing) {
      for (const key of SECRETS) {
        if (!record[key] && existing[key]) record[key] = existing[key]
      }
      const endpointChanged =
        (record.host ?? '') !== (existing.host ?? '') ||
        (record.ip ?? '') !== (existing.ip ?? '') ||
        (record.sshPort ?? 22) !== (existing.sshPort ?? 22)
      // 主机或端口变了，旧指纹不再代表目标，必须重新探测/信任。
      if (endpointChanged) record.sshHostKeyFingerprint = undefined
      else if (!record.sshHostKeyFingerprint && existing.sshHostKeyFingerprint) {
        record.sshHostKeyFingerprint = existing.sshHostKeyFingerprint
      }
      // 未显式提供时保留原列表，避免普通编辑把管理员配置的只读路径清空。
      if (record.sshReadPaths === undefined && existing.sshReadPaths) {
        record.sshReadPaths = existing.sshReadPaths
      }
    }
    if (record.sshCredentialId) {
      record.sshPassword = undefined
      record.sshKey = undefined
      record.sshPassphrase = undefined
    }
    if (index >= 0) this.records![index] = record
    else this.records!.push(record)
    await this.persist()
    return { ...record }
  }

  async remove(name: string): Promise<boolean> {
    await this.load()
    this.revision += 1
    if (this.records!.some((item) => item.sshJumpAsset === name)) {
      throw new Error('该资产正被其他资产用作跳板机，请先解除引用')
    }
    const before = this.records!.length
    this.records = this.records!.filter((item) => item.name !== name)
    if (this.records.length === before) return false
    await this.persist()
    return true
  }

  /**
   * 信任主机密钥。已有指纹且要替换时，必须带上当前指纹，防止旧页面或并发操作静默覆盖。
   */
  async trustHostKey(name: string, fingerprint: string, previousFingerprint?: string): Promise<AssetRecord> {
    const normalized = normalizeFingerprint(fingerprint)
    await this.load()
    this.revision += 1
    const index = this.records!.findIndex((item) => item.name === name)
    if (index < 0) throw new Error('资产不存在')
    const current = this.records![index].sshHostKeyFingerprint
    if (current && current !== normalized && previousFingerprint !== current) {
      throw new Error('主机密钥已变化，请刷新资产后重新确认')
    }
    const record = { ...this.records![index], sshHostKeyFingerprint: normalized }
    this.records![index] = record
    await this.persist()
    return { ...record }
  }

  /** 跳板机必须存在，最多 4 层，且不能成环。 */
  private validateJump(record: AssetRecord): void {
    const seen = new Set([record.name])
    let cursor = record.sshJumpAsset
    let depth = 0
    while (cursor) {
      if (seen.has(cursor)) throw new Error('SSH 跳板机链路存在循环')
      seen.add(cursor)
      const jump = this.records!.find((item) => item.name === cursor)
      if (!jump) throw new Error(`跳板机资产 ${cursor} 不存在`)
      depth += 1
      if (depth > 4) throw new Error('SSH 跳板机最多 4 层')
      cursor = jump.sshJumpAsset
    }
  }

  private async load(): Promise<void> {
    if (this.records === undefined) {
      this.loadPromise ??= this.loadRecords()
      this.loadPromise.catch(() => {
        this.loadPromise = undefined
      })
      await this.loadPromise
      return
    }
    if (!this.backend.shared) return
    // 多副本共享存储：数据可能已被别的副本修改，版本变了就重新读。
    const version = await this.backend.version()
    if (version === this.version) return
    const revision = this.revision
    const before = this.version
    const doc = await this.backend.read()
    if (this.version !== before || this.revision !== revision) return
    this.records = this.parse(doc.body)
    this.version = doc.version
  }

  private async loadRecords(): Promise<void> {
    const doc = await this.backend.read()
    this.version = doc.version
    this.records = this.parse(doc.body)
    if (this.records.some((item) => hasPlaintextSecret(this.codec, item as unknown as Record<string, unknown>, SECRETS))) {
      await this.persist()
    }
  }

  private parse(raw: string | null): AssetRecord[] {
    if (raw === null) return this.seed.map((item) => ({ ...item }))
    const parsed: unknown = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { assets?: unknown })?.assets) ? (parsed as { assets: unknown[] }).assets : []
    return list
      .map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? normalize(item as AssetRecord) : undefined))
      .filter((item): item is AssetRecord => item !== undefined)
      .map((item, index) => decryptFields(this.codec, item as unknown as Record<string, unknown>, SECRETS, `资产[${index}]`) as unknown as AssetRecord)
  }

  private persist(): Promise<void> {
    const run = async (): Promise<void> => {
      // 串行执行时再取快照，保证最后落盘的一定是包含全部已完成修改的版本。
      const records = (this.records ?? []).map((item) =>
        encryptFields(this.codec, item as unknown as Record<string, unknown>, SECRETS),
      )
      this.version = await this.backend.write(JSON.stringify({ assets: records }, null, 2), this.version)
    }
    // 一次写入失败不能卡死后续写入：队列继续推进，错误仍然抛给当前调用方。
    const next = this.writeChain.then(run, run)
    this.writeChain = next.catch(() => undefined)
    return next
  }
}

export function toAssetView(asset: AssetRecord): AssetView {
  const view: AssetView = {
    name: asset.name,
    hasPassword: Boolean(asset.sshPassword),
    hasKey: Boolean(asset.sshKey),
  }
  for (const key of ['owner', 'tier', 'host', 'ip', 'env', 'repo', 'note', 'sshUser', 'sshCredentialId'] as const) {
    if (asset[key]) view[key] = asset[key]!
  }
  if (asset.sshPort) view.sshPort = asset.sshPort
  if (asset.sshHostKeyFingerprint) view.sshHostKeyFingerprint = asset.sshHostKeyFingerprint
  if (asset.sshJumpAsset) view.sshJumpAsset = asset.sshJumpAsset
  if (asset.sshReadPaths?.length) view.sshReadPaths = [...asset.sshReadPaths]
  return view
}

function normalize(input: AssetRecord): AssetRecord {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!NAME.test(name)) throw new Error('资产名只能包含小写字母、数字、点、下划线和连字符')
  const record: AssetRecord = { name }
  for (const key of ['owner', 'tier', 'host', 'ip', 'env', 'repo', 'note', 'sshUser'] as const) {
    const value = typeof input[key] === 'string' ? input[key]!.trim() : ''
    if (value) record[key] = value
  }
  const port = input.sshPort
  if (port !== undefined) {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('SSH 端口必须是 1 到 65535 的整数')
    }
    record.sshPort = port
  }
  const credentialId = typeof input.sshCredentialId === 'string' ? input.sshCredentialId.trim() : ''
  if (credentialId) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(credentialId)) throw new Error('sshCredentialId 不合法')
    record.sshCredentialId = credentialId
  }
  for (const key of SECRETS) {
    const value = typeof input[key] === 'string' ? input[key]! : ''
    if (value.trim()) record[key] = value
  }
  if (input.sshHostKeyFingerprint) record.sshHostKeyFingerprint = normalizeFingerprint(input.sshHostKeyFingerprint)
  // 显式传空数组表示清空；只有完全没传才会在 upsert 时保留原值。
  if (input.sshReadPaths !== undefined) record.sshReadPaths = normalizeReadPaths(input.sshReadPaths)
  const jump = typeof input.sshJumpAsset === 'string' ? input.sshJumpAsset.trim() : ''
  if (jump) {
    if (!NAME.test(jump)) throw new Error('sshJumpAsset 不合法')
    if (jump === name) throw new Error('资产不能把自己作为跳板机')
    record.sshJumpAsset = jump
  }
  return record
}

/** 统一成 OpenSSH 的 SHA256:<base64 无填充> 形式。 */
export function normalizeFingerprint(value: string): string {
  const text = value.trim()
  if (!text) throw new Error('主机密钥指纹不能为空')
  let body = text.startsWith('SHA256:') ? text.slice('SHA256:'.length) : text
  if (body.includes('=')) throw new Error('SHA256 指纹不能带 base64 填充')
  const decoded = Buffer.from(body, 'base64')
  if (body.length !== 43 || decoded.length !== 32) throw new Error('主机密钥指纹必须是 SHA256 base64（43 个字符）')
  const canonical = decoded.toString('base64').replace(/=+$/, '')
  if (canonical !== body) throw new Error('主机密钥指纹不是合法的 base64')
  return `SHA256:${canonical}`
}