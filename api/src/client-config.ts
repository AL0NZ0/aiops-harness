import type { IncomingMessage } from 'node:http'

/** 生成给 DSH / WorkBuddy 的配置；token 只在这里拼进文本，调用方不得落日志或审计。 */
export interface ClientConfig {
  baseUrl: string
  mcpUrl: string
  dsh: string
  workbuddy: string
  guide: string
}

/** 只接受 http(s) 地址，去掉路径、查询和尾斜杠；Host 头不能直接信任。 */
export function normalizeBaseUrl(value: string | undefined): string | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return undefined
    return url.origin
  } catch {
    return undefined
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  return raw?.split(',')[0]?.trim() || undefined
}

function isLoopbackUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.toLowerCase()
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

/**
 * 配置里的平台地址优先用非回环的 AIOPS_PUBLIC_URL；如果它还是默认的 127.0.0.1，
 * 就用管理员当前访问的地址，避免生成一份发给别人打不开的配置。
 */
export function clientBaseUrl(req: IncomingMessage): string {
  const configured = normalizeBaseUrl(process.env.AIOPS_PUBLIC_URL)

  const trustProxy = process.env.AIOPS_TRUST_PROXY === '1'
  const host = (trustProxy ? headerValue(req.headers['x-forwarded-host']) : undefined)
    ?? headerValue(req.headers.host)
  const forwardedProto = trustProxy ? headerValue(req.headers['x-forwarded-proto']) : undefined
  const encrypted = Boolean((req.socket as { encrypted?: boolean }).encrypted)
  const proto = forwardedProto === 'https' || forwardedProto === 'http'
    ? forwardedProto
    : encrypted
      ? 'https'
      : 'http'
  const fromRequest = host ? normalizeBaseUrl(`${proto}://${host}`) : undefined

  if (configured && !isLoopbackUrl(configured)) return configured
  if (fromRequest) return fromRequest
  if (configured) return configured

  const port = Number(process.env.AIOPS_PORT ?? 8787)
  return `http://127.0.0.1:${Number.isFinite(port) && port > 0 ? port : 8787}`
}

export function buildClientConfig(input: { baseUrl: string; token: string; username: string; keyName?: string }): ClientConfig {
  const baseUrl = normalizeBaseUrl(input.baseUrl) ?? 'http://127.0.0.1:8787'
  const mcpUrl = `${baseUrl}/mcp`
  const bearer = `Bearer ${input.token}`

  const dsh = [
    '- id: mcp-manager',
    '  config:',
    '    servers:',
    '      aiops:',
    '        transport: streamable-http',
    `        url: ${mcpUrl}`,
    '        headers:',
    `          Authorization: ${bearer}`,
    '        enabled: true',
  ].join('\n')

  const workbuddy = JSON.stringify({
    mcpServers: {
      'aiops-harness': {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: bearer },
      },
    },
  }, null, 2)

  const accountLine = input.keyName
    ? `账号：${input.username}（API key：${input.keyName}）`
    : `账号：${input.username}`
  const guide = [
    '# AIOps Harness AiOps MCP 接入配置',
    '',
    `平台地址：${baseUrl}`,
    accountLine,
    '',
    '## DSH 桌面版',
    '',
    '把下面这段合并到 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `mcp-manager.servers` 下。',
    '文件里已经有 mcp-manager 或其他 server 时，只添加 `aiops` 这一段，不要覆盖原文件。',
    '',
    '```yaml',
    dsh,
    '```',
    '',
    '## WorkBuddy',
    '',
    '把 `aiops-harness` 这一段合并到 `~/.workbuddy/mcp.json` 的 `mcpServers` 里。',
    '文件里已有其他 MCP 时只添加这一段，不要覆盖原文件。',
    '',
    '```json',
    workbuddy,
    '```',
    '',
    '## 验证',
    '',
    '先确认端点可达（不带 key 应返回 401，说明网络和路由正常）：',
    '',
    '```sh',
    `curl -sS -X POST ${mcpUrl} \\`,
    "  -H 'content-type: application/json' \\",
    "  -H 'accept: application/json, text/event-stream' \\",
    `  -H 'authorization: ${bearer}' \\`,
    `  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'`,
    '```',
    '',
    '客户端连接后，工具列表应包含 `task.*`、`approval.*`、`knowledge.*`、`asset.*`、`ssh.*` 和 `mcp.<server>.*`。',
    '变更工具会返回 `awaiting_approval`，到平台审批通过后自动执行，客户端用 `approval.get` 取结果。',
    '',
    '> 这份配置里包含 API key 明文，只发给对应账号的使用者；key 泄漏后请到「账号 → API Key」轮换或吊销。',
  ].join('\n')

  return { baseUrl, mcpUrl, dsh, workbuddy, guide }
}