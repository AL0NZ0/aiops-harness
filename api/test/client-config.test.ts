import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import { test } from 'node:test'
import { buildClientConfig, clientBaseUrl, normalizeBaseUrl } from '../src/client-config.ts'

function fakeRequest(headers: Record<string, string>, encrypted = false): IncomingMessage {
  return { headers, socket: { encrypted } } as unknown as IncomingMessage
}

test('normalizeBaseUrl 只接受不带凭据的 http(s) origin', () => {
  assert.equal(normalizeBaseUrl('http://10.0.0.10:8787/'), 'http://10.0.0.10:8787')
  assert.equal(normalizeBaseUrl('https://aiops.example.com/base?x=1'), 'https://aiops.example.com')
  assert.equal(normalizeBaseUrl('ftp://10.0.0.10'), undefined)
  assert.equal(normalizeBaseUrl('http://user:pass@10.0.0.10'), undefined)
  assert.equal(normalizeBaseUrl('not a url'), undefined)
})

test('buildClientConfig 生成可直接粘贴的 DSH 和 WorkBuddy 配置', () => {
  const token = 'aiops_keydeadbeef_abcdefghijklmnop'
  const config = buildClientConfig({ baseUrl: 'http://10.0.0.10:8787/', token, username: 'dsh-agent' })

  assert.equal(config.baseUrl, 'http://10.0.0.10:8787')
  assert.equal(config.mcpUrl, 'http://10.0.0.10:8787/mcp')
  assert.match(config.dsh, /transport: streamable-http/)
  assert.match(config.dsh, new RegExp(`Authorization: Bearer ${token}`))
  assert.match(config.dsh, /url: http:\/\/10\.0\.0\.10:8787\/mcp/)

  const workbuddy = JSON.parse(config.workbuddy) as {
    mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }>
  }
  assert.equal(workbuddy.mcpServers['aiops-harness']?.type, 'http')
  assert.equal(workbuddy.mcpServers['aiops-harness']?.url, config.mcpUrl)
  assert.equal(workbuddy.mcpServers['aiops-harness']?.headers.Authorization, `Bearer ${token}`)

  assert.match(config.guide, /DSH 桌面版/)
  assert.match(config.guide, /WorkBuddy/)
  assert.match(config.guide, /dsh-agent/)
  assert.ok(config.guide.includes(token))
})

test('clientBaseUrl 优先 AIOPS_PUBLIC_URL，未配置时用管理员访问的 Host', () => {
  const previous = process.env.AIOPS_PUBLIC_URL
  try {
    process.env.AIOPS_PUBLIC_URL = 'https://aiops.example.com/'
    assert.equal(clientBaseUrl(fakeRequest({ host: '127.0.0.1:8787' })), 'https://aiops.example.com')

    process.env.AIOPS_PUBLIC_URL = 'http://127.0.0.1:8787'
    assert.equal(clientBaseUrl(fakeRequest({ host: '10.51.16.59:8787' })), 'http://10.51.16.59:8787')
    assert.equal(clientBaseUrl(fakeRequest({ host: '127.0.0.1:8787' })), 'http://127.0.0.1:8787')

    delete process.env.AIOPS_PUBLIC_URL
    assert.equal(clientBaseUrl(fakeRequest({ host: '10.51.16.59:8787' })), 'http://10.51.16.59:8787')
    assert.equal(clientBaseUrl(fakeRequest({ host: 'aiops.example.com' }, true)), 'https://aiops.example.com')
  } finally {
    if (previous === undefined) delete process.env.AIOPS_PUBLIC_URL
    else process.env.AIOPS_PUBLIC_URL = previous
  }
})