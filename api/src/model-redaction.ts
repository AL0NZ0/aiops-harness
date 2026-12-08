/**
 * 入模前脱敏：排除发送给模型请求里的明文秘密，原始数据（事件、审计、存储）保持不变。
 *
 * 只做高置信度匹配，不碰 Pod UID、容器 ID、镜像 digest、IP 这类排查证据。
 * 占位符不可逆，同一任务内同值同号，方便模型判断「两处是同一个秘密」。
 */
import type { ChatMessage } from './model.ts'

export type RedactionMode = 'standard' | 'off'

export type RedactionKind = 'private_key' | 'authorization' | 'secret_value' | 'dsn' | 'token'

export type RedactionCounts = Partial<Record<RedactionKind, number>>

const LABELS: Record<RedactionKind, string> = {
  private_key: 'PRIVATE_KEY',
  authorization: 'AUTHORIZATION',
  secret_value: 'SECRET',
  dsn: 'DSN',
  token: 'TOKEN',
}

/** 单条消息上限；超过直接失败，宁可任务中断也不把未扫描的内容发出去。 */
const MAX_TEXT_CHARS = 1_000_000
/** 占位符映射上限，避免恶意/异常输入把内存吃满。 */
const MAX_MAPPINGS = 2_000

const PLACEHOLDER = /^\[\[REDACTED:[A-Z_]+#\d+\]\]$/

/** 精确的敏感字段名（去掉 -_. 后比较）。 */
const SECRET_KEYS = new Set([
  'password',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'xapikey',
  'accesskey',
  'accesskeyid',
  'secretkey',
  'privatekey',
  'clientsecret',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'sessionkey',
  'signingkey',
  'clientkeydata',
  'cookie',
  'requirepass',
  'masterauth',
])

/** 全大写下划线风格的变量名，允许常见前缀（DB_PASSWORD、MYSQL_ROOT_PASSWORD）。 */
const SECRET_SUFFIXES = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'accesskey',
  'secretkey',
  'privatekey',
  'clientsecret',
]

/** 中文标点也要算分隔符，否则「，password=xxx」这种中文上下文会漏掉。 */
const SEPARATOR = '，。；：、！？（）【】「」《》“”‘’'
const AUTH = new RegExp(
  `(\\bauthorization\\s*["']?\\s*[:=]\\s*["']?)((?:bearer|basic|digest|token)\\s+)?([^\\s"',;}${SEPARATOR}]{4,})`,
  'gi',
)
const SECRET_KV = new RegExp(
  `(^|[\\s,{;(&\\[?'"\`${SEPARATOR}])(-*[A-Za-z0-9_.-]+)(\\s*["']?\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s"'\`,;&}\\]${SEPARATOR}]{3,})`,
  'g',
)
/** 只匹配 scheme，authority 和密码在 maskUrlCredentials 里按 host 结构逐个解析。 */
const URL_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\//gi
const NEXT_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\//i
/** host 到空白、引号、反引号、尖括号或常见日志标点为止，避免吞掉后文。 */
const URL_TOKEN_END = /[\s"'`<>，。；：、！？（）【】「」《》“”‘’]/
const JWT = /\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g

const FLAG_VALUE = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s;&|]+)/.source
/** 命令行的长选项：--password value / --password=value。 */
const LONG_SECRET_FLAG = new RegExp(
  `((?:^|[\\s;|&])--(?:passphrase|password|passwd|pass|api-key|apikey|access-key|accesskey|secret-key|secretkey|client-secret|clientsecret|auth-token|authtoken|token|secret)(?:=|\\s+))${FLAG_VALUE}`,
  'gi',
)
/** 只在对应命令上下文里认短选项，避免把 docker -p、ssh -p、grep -a 误杀。 */
const MYSQL_PASSWORD = new RegExp(
  `(\\b(?:mysql|mariadb|mysqldump|mariadb-dump|mysqladmin)\\b[^;\\n|&]*?\\s(?:-p(?:=|\\s+)?|--password(?:=|\\s+)))${FLAG_VALUE}`,
  'gi',
)
const REDIS_PASSWORD = new RegExp(
  `(\\bredis-cli\\b[^;\\n|&]*?\\s(?:-a(?:=|\\s+)|--pass(?:=|\\s+)))${FLAG_VALUE}`,
  'gi',
)
const CURL_USER = new RegExp(
  `(\\bcurl\\b[^;\\n|&]*?\\s(?:-u(?:=|\\s+)?|--user(?:=|\\s+)|--proxy-user(?:=|\\s+)))${FLAG_VALUE}`,
  'gi',
)
const SSHPASS_PASSWORD = new RegExp(
  `(\\bsshpass\\b[^;\\n|&]*?\\s-p(?:=|\\s+)?)${FLAG_VALUE}`,
  'gi',
)

const JSON_ENV_NAME_VALUE =
  /("name"\s*:\s*")([^"]+)("\s*,\s*"value"\s*:\s*")((?:[^"\\]|\\.)*)(")/g
const JSON_ENV_VALUE_NAME =
  /("value"\s*:\s*")((?:[^"\\]|\\.)*)("\s*,\s*"name"\s*:\s*")([^"]+)(")/g
const KNOWN_TOKENS: Array<{ pattern: RegExp; kind: RedactionKind }> = [
  { pattern: /\b(aiops_[a-z0-9]+_[A-Za-z0-9_-]{8,})\b/g, kind: 'token' },
  { pattern: /\b(sk-[A-Za-z0-9_-]{16,})\b/g, kind: 'token' },
  { pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, kind: 'token' },
  { pattern: /\b(github_pat_[A-Za-z0-9_]{20,})\b/g, kind: 'token' },
  { pattern: /\b(glpat-[A-Za-z0-9_-]{16,})\b/g, kind: 'token' },
  { pattern: /\b(AKIA[0-9A-Z]{16})\b/g, kind: 'token' },
  { pattern: /\b(xox[abprs]-[A-Za-z0-9-]{10,})\b/g, kind: 'token' },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER.test(value.trim())
}

function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_.]/g, '')
  if (!normalized) return false
  if (SECRET_KEYS.has(normalized)) return true
  // 只对全大写变量名做后缀匹配，避免 serviceAccountToken、secretName 这类 K8s 字段被误杀。
  if (/^[A-Z0-9_]+$/.test(key)) return SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  return false
}

/** 环境变量名是明确的凭据上下文，允许任意大小写和常见前缀（db_password 也算）。 */
function isSecretEnvName(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[-_.]/g, '')
  if (!normalized) return false
  return SECRET_KEYS.has(normalized) || SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

function isBenignValue(value: string): boolean {
  const text = value.trim()
  if (!text) return true
  if (isPlaceholder(text)) return true
  if (/^(null|nil|none|true|false|undefined|\*+|<[^>]*>|\[[^\]]*\])$/i.test(text)) return true
  if (/^\$\{?[A-Z_][A-Z0-9_]*\}?$/.test(text)) return true
  return false
}

function unwrapValue(value: string): { quote: string; inner: string } {
  const first = value[0]
  if ((first === '"' || first === "'") && value.length >= 2 && value.endsWith(first)) {
    return { quote: first, inner: value.slice(1, -1) }
  }
  return { quote: '', inner: value }
}

/** YAML 行尾注释从空白后的 # 开始，引号里的 # 不算。 */
function yamlCommentIndex(raw: string): number {
  let quote = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1
      } else if (ch === quote) {
        quote = ''
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return i
  }
  return -1
}

function mergeCounts(target: RedactionCounts, source: RedactionCounts): RedactionCounts {
  for (const [kind, count] of Object.entries(source) as Array<[RedactionKind, number]>) {
    target[kind] = (target[kind] ?? 0) + count
  }
  return target
}

export function mergeRedactionCounts(left: RedactionCounts, right: RedactionCounts): RedactionCounts {
  return mergeCounts({ ...left }, right)
}

export function redactionTotal(counts: RedactionCounts): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0)
}

export class ModelRedactor {
  private readonly mappings = new Map<string, string>()
  private readonly sequence: Partial<Record<RedactionKind, number>> = {}
  private counts: RedactionCounts = {}

  constructor(readonly mode: RedactionMode) {}

  get enabled(): boolean {
    return this.mode !== 'off'
  }

  /** 返回新的 messages；占位符已存在时不会重复打码。 */
  redactMessages(messages: ChatMessage[]): ChatMessage[] {
    if (!this.enabled) return messages
    let changed = false
    const output = messages.map((message) => {
      if (message.role === 'assistant') {
        const content = typeof message.content === 'string' ? this.redactText(message.content) : message.content
        const toolCalls = message.tool_calls?.map((call) => ({
          ...call,
          function: { ...call.function, arguments: this.redactText(call.function.arguments) },
        }))
        const contentChanged = content !== message.content
        const callsChanged = toolCalls
          ? message.tool_calls?.some((call, index) => call.function.arguments !== toolCalls[index]?.function.arguments)
          : false
        if (!contentChanged && !callsChanged) return message
        changed = true
        return {
          ...message,
          content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        }
      }
      const content = this.redactText(message.content)
      if (content === message.content) return message
      changed = true
      return { ...message, content }
    })
    return changed ? output : messages
  }

  redactText(text: string): string {
    if (!this.enabled || !text) return text
    if (text.length > MAX_TEXT_CHARS) throw new Error('模型输入过长，入模脱敏已中止')
    let output = text
    output = this.maskPrivateKeys(output)
    output = this.maskAuthorization(output)
    output = this.maskUrlCredentials(output)
    output = this.maskEnvPairs(output)
    output = this.maskKeyValues(output)
    output = this.maskCommandLineSecrets(output)
    output = this.maskKnownTokens(output)
    return output
  }

  /** 取出并清空累计计数；一次模型步骤调用一次。 */
  takeCounts(): RedactionCounts {
    const counts = this.counts
    this.counts = {}
    return counts
  }

  private mask(kind: RedactionKind, value: string): string {
    const key = `${kind}\u0000${value}`
    let id = this.mappings.get(key)
    if (!id) {
      if (this.mappings.size < MAX_MAPPINGS) {
        const next = (this.sequence[kind] ?? 0) + 1
        this.sequence[kind] = next
        id = String(next)
        this.mappings.set(key, id)
      } else {
        id = '?'
      }
    }
    this.counts[kind] = (this.counts[kind] ?? 0) + 1
    return `[[REDACTED:${LABELS[kind]}#${id}]]`
  }

  /** PEM 私钥（含被截断、没有 END 的）整块替换；用字符串扫描避免正则回溯。 */
  private maskPrivateKeys(text: string): string {
    let cursor = 0
    let output = ''
    for (;;) {
      const begin = text.indexOf('-----BEGIN ', cursor)
      if (begin < 0) {
        output += text.slice(cursor)
        return output
      }
      const labelEnd = text.indexOf('-----', begin + '-----BEGIN '.length)
      if (labelEnd < 0) {
        output += text.slice(cursor)
        return output
      }
      const label = text.slice(begin + '-----BEGIN '.length, labelEnd)
      if (!label.endsWith('PRIVATE KEY')) {
        output += text.slice(cursor, begin + '-----BEGIN '.length)
        cursor = begin + '-----BEGIN '.length
        continue
      }
      let bodyStart = labelEnd + '-----'.length
      if (text[bodyStart] === '\r') bodyStart += 1
      if (text[bodyStart] === '\n') bodyStart += 1
      if (text.startsWith('\\n', bodyStart)) bodyStart += 2
      const endMarker = `-----END ${label}-----`
      const end = text.indexOf(endMarker, bodyStart)
      // 未闭合时只吃到连续 base64（或 PEM 头）行，别把后面的 Pod 事件和堆栈一起吞掉。
      const stop = end < 0 ? this.unclosedPemEnd(text, bodyStart) : end + endMarker.length
      output += text.slice(cursor, begin)
      output += this.mask('private_key', text.slice(begin, stop))
      cursor = stop
    }
  }

  /**
   * 被日志轮转截断的 PEM 很常见，没有 END 时不能按 text.length 吃到底。
   * 逐行接受 base64 正文（至少 16 字符，避免把 `OOMKilled` 这类短词当正文）
   * 和旧式 PEM 的 Proc-Type/DEK-Info 头，遇到空行、普通日志行或非 base64 字符就停。
   * 同时兼容真实换行和被 JSON 转义成字面量的 `\n`。
   */
  private unclosedPemEnd(text: string, bodyStart: number): number {
    let cursor = bodyStart
    let end = bodyStart
    for (;;) {
      let lineStart = cursor
      while (text[lineStart] === ' ' || text[lineStart] === '\t') lineStart += 1
      if (lineStart >= text.length) return end
      if (text[lineStart] === '\n' || text[lineStart] === '\r' || text.startsWith('\\n', lineStart)) return end
      let lineEnd = lineStart
      while (
        lineEnd < text.length &&
        text[lineEnd] !== '\n' &&
        text[lineEnd] !== '\r' &&
        !text.startsWith('\\n', lineEnd)
      ) {
        lineEnd += 1
      }
      let contentEnd = lineEnd
      while (contentEnd > lineStart && (text[contentEnd - 1] === ' ' || text[contentEnd - 1] === '\t')) {
        contentEnd -= 1
      }
      const line = text.slice(lineStart, contentEnd)
      const isBody = line.length >= 16 && /^[A-Za-z0-9+/]+={0,2}$/.test(line)
      const isHeader = /^(?:Proc-Type|DEK-Info):[^\r\n]*$/.test(line)
      if (!isBody && !isHeader) return end
      end = contentEnd
      if (text.startsWith('\\n', lineEnd)) cursor = lineEnd + 2
      else if (text[lineEnd] === '\r' && text[lineEnd + 1] === '\n') cursor = lineEnd + 2
      else if (text[lineEnd] === '\n' || text[lineEnd] === '\r') cursor = lineEnd + 1
      else cursor = lineEnd
    }
  }

  private maskAuthorization(text: string): string {
    return text.replace(AUTH, (match, prefix: string, scheme: string | undefined, value: string) => {
      if (isBenignValue(value)) return match
      return `${prefix}${scheme ?? ''}${this.mask('authorization', value)}`
    })
  }

  /**
   * 逐个 scheme 解析 URL。密码里可能有 @、#、?、/，所以不能简单按最后一个 @ 切；
   * 从第一个 @ 开始往右找「后面确实像 host[:port]」的那个分隔符，密码里的 @ 会因为
   * 后面紧跟 @ 或其它非 host 结构被跳过。这样一行里逗号/分号分隔的多个 URL 不会并成
   * 一条，query 里的邮箱也不会把 host 顶掉。
   */
  private maskUrlCredentials(text: string): string {
    let output = ''
    let cursor = 0
    URL_SCHEME.lastIndex = 0
    for (;;) {
      const match = URL_SCHEME.exec(text)
      if (!match) break
      const start = match.index
      if (start < cursor) continue
      const parsed = this.parseUrlCredentials(text, start + match[0].length)
      output += text.slice(cursor, start)
      if (!parsed) {
        output += match[0]
        cursor = start + match[0].length
        continue
      }
      output += text.slice(start, parsed.passwordStart)
      output += this.mask('dsn', text.slice(parsed.passwordStart, parsed.passwordEnd))
      output += text.slice(parsed.passwordEnd, parsed.urlEnd)
      cursor = parsed.urlEnd
      URL_SCHEME.lastIndex = parsed.urlEnd
    }
    return output + text.slice(cursor)
  }

  private parseUrlCredentials(
    text: string,
    authorityStart: number,
  ): { passwordStart: number; passwordEnd: number; urlEnd: number } | null {
    let limit = this.urlTokenEnd(text, authorityStart)
    // 同一行可能有逗号/分号分隔的多个 URL，后一个 scheme 之前不属于当前 URL。
    const next = text.slice(authorityStart, limit).search(NEXT_SCHEME)
    if (next >= 0) limit = authorityStart + next
    const firstAt = text.indexOf('@', authorityStart)
    if (firstAt < 0 || firstAt >= limit) return null
    // 第一个 @ 之前没有冒号说明这条 URL 没有密码，不能拿后面 URL 里的冒号硬凑。
    const colon = text.indexOf(':', authorityStart)
    if (colon < 0 || colon >= firstAt) return null
    // 选最后一个「后面像 host」且不在 query 值里的 @：
    // - 密码含 @ 时，前面的假 host 会紧跟着另一个 @，被 urlHostEnd 排除；
    // - query 里的邮箱（?email=ops@corp.com）被 isQueryValueAt 排除；
    // - 一行两个 URL 时，limit 已经挡在下一个 scheme 之前。
    let best = -1
    for (let at = firstAt; at >= 0 && at < limit; at = text.indexOf('@', at + 1)) {
      if (this.urlHostEnd(text, at + 1, limit) === null) continue
      if (this.isQueryValueAt(text, firstAt + 1, at)) continue
      best = at
    }
    if (best < 0) return null
    const password = text.slice(colon + 1, best)
    if (isBenignValue(password) || isPlaceholder(password)) return null
    const urlEnd = this.urlHostEnd(text, best + 1, limit)!
    return { passwordStart: colon + 1, passwordEnd: best, urlEnd }
  }

  /**
   * @ 位于 ?/&/#/路径分隔的参数值里（前面有 `=`），当作邮箱而不是 userinfo 分隔符。
   * 只从第一个 @ 之后找 query 起点：第一个 @ 之前属于 userinfo，`?`/`&` 可能是密码字符。
   */
  private isQueryValueAt(text: string, start: number, at: number): boolean {
    for (let i = at - 1; i >= start; i -= 1) {
      const ch = text[i]
      if (ch === '?' || ch === '&' || ch === '#' || ch === '/') {
        return text.slice(i + 1, at).includes('=')
      }
    }
    return false
  }

  /** scheme:// 后面的硬边界；逗号和分号留给 host 解析判断，可能是密码字符。 */
  private urlTokenEnd(text: string, start: number): number {
    for (let i = start; i < text.length; i += 1) {
      if (URL_TOKEN_END.test(text[i]!)) return i
    }
    return text.length
  }

  /**
   * 从 @ 后面解析 host[:port]，返回 authority 结束位置；不像 host 就返回 null。
   * 不要求后续字符属于白名单，只要不是另一个 @ 即可——路径、query、Markdown 括号、
   * 逗号分号都可能紧跟在 host 后面。
   */
  private urlHostEnd(text: string, start: number, limit: number): number | null {
    let cursor = start
    if (text[cursor] === '[') {
      const close = text.indexOf(']', cursor + 1)
      if (close < 0 || close >= limit) return null
      if (!/^[0-9A-Fa-f:.]+$/.test(text.slice(cursor + 1, close))) return null
      cursor = close + 1
    } else {
      const hostStart = cursor
      while (cursor < limit && /[A-Za-z0-9._~-]/.test(text[cursor]!)) cursor += 1
      if (cursor === hostStart) return null
    }
    if (text[cursor] === ':' && cursor < limit) {
      const portStart = cursor + 1
      cursor = portStart
      while (cursor < limit && /[0-9]/.test(text[cursor]!)) cursor += 1
      if (cursor === portStart) cursor = portStart - 1 // 没有数字，冒号留给外层
    }
    if (cursor < limit && text[cursor] === '@') return null
    return cursor
  }

  /** K8s env 的 `- name: DB_PASSWORD` / `value: xxx` 配对，以及 kubectl JSON 输出。 */
  private maskEnvPairs(text: string): string {
    if (!text.includes('name') || !text.includes('value')) return text
    let output = text.replace(
      JSON_ENV_NAME_VALUE,
      (match, head: string, name: string, mid: string, value: string, tail: string) => {
        if (!isSecretEnvName(name) || isPlaceholder(value) || isBenignValue(value)) return match
        return `${head}${name}${mid}${this.mask('secret_value', value)}${tail}`
      },
    )
    output = output.replace(
      JSON_ENV_VALUE_NAME,
      (match, head: string, value: string, mid: string, name: string, tail: string) => {
        if (!isSecretEnvName(name) || isPlaceholder(value) || isBenignValue(value)) return match
        return `${head}${this.mask('secret_value', value)}${mid}${name}${tail}`
      },
    )
    return this.maskYamlEnvPairs(output)
  }

  private maskYamlEnvPairs(text: string): string {
    if (!/^[ \t]*-[ \t]*name[ \t]*:/m.test(text)) return text
    const lines = text.split('\n')
    let changed = false
    for (let i = 0; i < lines.length; i += 1) {
      const header = /^([ \t]*-[ \t]*name[ \t]*:[ \t]*)(["']?)([A-Za-z0-9_.-]+)\2[ \t]*(?:#.*)?\r?$/.exec(lines[i])
      if (!header) continue
      const name = header[3]
      if (!isSecretEnvName(name)) continue
      const dashIndent = header[1].search(/\S/)
      // 值必须在同一个列表项里：只向后看几行，遇到同级/更浅缩进就停，避免串到下一条 env。
      for (let j = i + 1; j < lines.length && j <= i + 5; j += 1) {
        const line = lines[j]
        if (!line.trim()) continue
        const indent = line.search(/\S/)
        if (indent <= dashIndent) break
        const field = /^([ \t]*value[ \t]*:[ \t]*)(.*?)\r?$/.exec(line)
        if (!field) continue
        const raw = field[2]
        const hash = yamlCommentIndex(raw)
        const valuePart = (hash < 0 ? raw : raw.slice(0, hash)).trim()
        const comment = hash < 0 ? '' : raw.slice(hash)
        if (!valuePart) break
        const { quote, inner } = unwrapValue(valuePart)
        if (isPlaceholder(inner) || isBenignValue(inner)) break
        const cr = line.endsWith('\r') ? '\r' : ''
        lines[j] = `${field[1]}${quote}${this.mask('secret_value', inner)}${quote}${comment ? ` ${comment.trimStart()}` : ''}${cr}`
        changed = true
        break
      }
    }
    return changed ? lines.join('\n') : text
  }

  /** 命令行里的密码：mysql -p、redis-cli -a、curl -u、sshpass -p 和常见长选项。 */
  private maskCommandLineSecrets(text: string): string {
    let output = this.maskFlagValues(text, MYSQL_PASSWORD, /-P(?:=|\s+)?$/)
    output = this.maskFlagValues(output, REDIS_PASSWORD, /-A(?:=|\s+)?$/)
    output = this.maskCurlUsers(output)
    output = this.maskFlagValues(output, SSHPASS_PASSWORD, /-P(?:=|\s+)?$/)
    return this.maskFlagValues(output, LONG_SECRET_FLAG)
  }

  private maskFlagValues(text: string, pattern: RegExp, rejectUpperCase?: RegExp): string {
    pattern.lastIndex = 0
    return text.replace(pattern, (match, prefix: string, value: string) => {
      const { quote, inner } = unwrapValue(value)
      if (!inner || isPlaceholder(inner) || isBenignValue(inner)) return match
      if (rejectUpperCase?.test(prefix)) return match
      // 空格分隔时，下一个 -x 是另一个选项而不是密码；连写形式（-pVALUE）照常处理。
      if (inner.startsWith('-') && /\s$/.test(prefix)) return match
      return `${prefix}${quote}${this.mask('secret_value', inner)}${quote}`
    })
  }

  private maskCurlUsers(text: string): string {
    CURL_USER.lastIndex = 0
    return text.replace(CURL_USER, (match, prefix: string, value: string) => {
      const { quote, inner } = unwrapValue(value)
      const colon = inner.indexOf(':')
      if (colon < 0) return match
      const password = inner.slice(colon + 1)
      if (!password || isPlaceholder(password) || isBenignValue(password)) return match
      return `${prefix}${quote}${inner.slice(0, colon + 1)}${this.mask('secret_value', password)}${quote}`
    })
  }

  private maskKeyValues(text: string): string {
    // 不能用 replace 一次性替换：非敏感键的值可能是下一个键（如 "redis.conf: requirepass = ..."），
    // 整段匹配会把它吞掉。这里遇到非敏感键只前进到键末尾，让后面的键还能被扫描到。
    const pattern = new RegExp(SECRET_KV.source, 'g')
    let output = ''
    let cursor = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text))) {
      const [full, boundary, key, separator, value] = match
      const keyStart = match.index + boundary.length
      if (!isSecretKey(key)) {
        output += text.slice(cursor, keyStart + key.length)
        cursor = keyStart + key.length
        pattern.lastIndex = cursor
        continue
      }
      const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
      const inner = quoted ? value.slice(1, -1) : value
      output += text.slice(cursor, match.index)
      if (isBenignValue(inner) || inner.startsWith('[[REDACTED:')) {
        output += full
      } else {
        const quote = quoted ? value[0] : ''
        output += `${boundary}${key}${separator}${quote}${this.mask('secret_value', inner)}${quote}`
      }
      cursor = match.index + full.length
    }
    return output + text.slice(cursor)
  }

  private maskKnownTokens(text: string): string {
    let output = text.replace(JWT, (match) => this.mask('token', match))
    for (const rule of KNOWN_TOKENS) {
      output = output.replace(rule.pattern, (match) => (isPlaceholder(match) ? match : this.mask(rule.kind, match)))
    }
    return output
  }
}

/** 提示模型正确理解占位符，而不是尝试还原或编造。 */
export const REDACTION_PROMPT_HINT =
  '工具输出和用户输入里的密码、token、私钥等敏感值可能被替换成 [[REDACTED:KIND#n]] 占位符（同值同号）。不要尝试还原或猜测原文；如果关键证据被脱敏，在结论里明确说明是哪类字段被脱敏、还需要什么信息。'