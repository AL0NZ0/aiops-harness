import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createNodeServer, request as httpRequest, type Server } from 'node:http'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import type { Server as SshServer } from 'ssh2'
import os from 'node:os'
import path from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import ExcelJS from 'exceljs'
import { LocalKnowledgeProvider } from '../../extensions/knowledge/src/index.ts'
import { createUpstreamMcpTools, type McpServerConfig } from '../../extensions/ops-tools/src/index.ts'
import type { AssetProbeResult } from '../src/asset-probe.ts'
import { AssetStore } from '../src/assets.ts'
import { createAssetTools } from '../src/asset-tools.ts'
import { CredentialStore } from '../src/credentials.ts'
import { McpServerStore } from '../src/mcp-servers.ts'
import { createSshTools } from '../src/ssh-tools.ts'
import { createServer } from '../src/http.ts'
import { createKnowledgeTools } from '../src/knowledge-tools.ts'
import { Platform, type ModelResolver } from '../src/platform.ts'
import type { ChatMessage, ChatModel } from '../src/model.ts'
import { ModelProviderStore, ModelRegistry } from '../src/model-providers.ts'
import { SecretBox } from '../src/secret-box.ts'
import { VERSION } from '../src/version.ts'
import { ToolBroker } from '../src/broker.ts'
import { MemoryStore } from '../src/store.ts'
import { counterValue } from '../src/metrics.ts'
import { RedisCoordinator } from '../src/redis.ts'
import { loadSkills } from '../src/skills.ts'
import type { NotificationEvent } from '../src/notifications.ts'
import type { Actor, Approval, Task, TaskEvent, Tool } from '../src/types.ts'
import { compose } from '../src/compose.ts'

const { Server: Ssh2Server } = createRequire(import.meta.url)('ssh2') as { Server: typeof SshServer }

const actors: Actor[] = [
  { id: 'alice', name: 'Alice', roles: ['operator'] },
  { id: 'bob', name: 'Bob', roles: ['approver'] },
  { id: 'dana', name: 'Dana', roles: ['approver'] },
  { id: 'carol', name: 'Carol', roles: ['viewer'] },
  { id: 'eve', name: 'Eve', roles: ['auditor'] },
  { id: 'root', name: 'Root', roles: ['admin'] },
]

const skillsDir = path.resolve('extensions/aiops-skills')
const knowledgeRoot = path.resolve('extensions/knowledge/fixtures')

async function boot(options: {
  model?: ChatModel
  modelResolver?: ModelResolver
  modelProviders?: ModelProviderStore
  models?: ModelRegistry
  redactionMode?: () => Promise<'standard' | 'off'>
  instanceId?: string
  approvalPollMs?: number
  allowAdminSelfApproval?: boolean
  agentMaxSteps?: number
  agentMaxStepsResolver?: () => Promise<number | undefined>
  securityEvent?: (type: string, detail: Record<string, unknown>) => void
  notify?: (event: NotificationEvent) => void
  taskQueue?: boolean
  taskQueuePollMs?: number
  taskWorkerConcurrency?: number
  runnerHeartbeatMs?: number
  runnerStaleMs?: number
  taskDrainMs?: number
  workerEnabled?: boolean
  redis?: RedisCoordinator
  store?: MemoryStore
  assetProbeConcurrency?: number
  assetProbeTcpTimeoutMs?: number
} = {}) {
  const world = {
    pods: [
      { namespace: 'shop', name: 'checkout-api-7d9c', workload: 'checkout-api', ready: false, restarts: 14 },
      { namespace: 'shop', name: 'payments-api-5b2a', workload: 'payments-api', ready: true, restarts: 0 },
    ],
  }
  const knowledge = new LocalKnowledgeProvider(knowledgeRoot)
  const assets = new AssetStore(null)
  const credentials = new CredentialStore(null)
  const mcpStore = new McpServerStore(null, [])
  const baseSkills = await loadSkills(skillsDir)
  const skills = [
    {
      name: 'restart-demo',
      description: '测试用重启技能，仅用于验证审批链',
      body: '',
      priority: -1,
      keywords: ['重启', 'restart'],
      steps: [{ tool: 'demo.restart', args: { namespace: 'shop', name: 'checkout-api' } }],
    },
    ...baseSkills,
  ]
  const demoTools: Tool[] = [
    {
      name: 'demo.list_pods',
      description: '测试用 Pod 列表',
      risk: 'read',
      parameters: { type: 'object' },
      async execute() {
        return { pods: world.pods.map((pod) => ({ ...pod })) }
      },
    },
    {
      name: 'demo.restart',
      description: '测试用重启工作负载',
      risk: 'mutate',
      parameters: { type: 'object' },
      async validate(args) {
        if (typeof args.name !== 'string' || !args.name) throw new Error('name 必填')
      },
      async execute(args) {
        const pod = world.pods.find((item) => item.workload === args.name)
        if (!pod) throw new Error(`没有工作负载 ${String(args.name)}`)
        pod.ready = true
        pod.restarts += 1
        return { restarted: true, namespace: pod.namespace, name: pod.workload }
      },
    },
    {
      name: 'demo.vm_query',
      description: '测试用指标查询，模拟 MetricsQL 字符串字面量错误',
      risk: 'read',
      parameters: { type: 'object' },
      async execute() {
        throw new Error(
          'unexpected response status code 422: {"status":"error","error":"error when executing query: cannot parse string literal: invalid syntax"}',
        )
      },
    },
    {
      name: 'demo.vm_series',
      description: '测试用序列枚举，模拟无指标名选择器超过序列上限',
      risk: 'read',
      parameters: { type: 'object' },
      async execute() {
        throw new Error(
          'unexpected response status code 422: {"status":"error","error":"cannot find metric names: error when searching for metricIDs in the current indexdb: the number of matching timeseries exceeds 30000"}',
        )
      },
    },
  ]
  const assetProbes = new Map<string, AssetProbeResult>()
  const baseTools = [
    ...createKnowledgeTools(knowledge),
    ...createAssetTools(assets, { probes: assetProbes, credentials }),
    ...createSshTools(assets, credentials),
    ...demoTools,
  ]
  const buildTools = async (mcpServers?: McpServerConfig[], tolerateFailures = true) => {
    const upstream = await createUpstreamMcpTools({
      servers: mcpServers ?? (await mcpStore.list()),
      tolerateFailures,
    })
    return {
      tools: [...baseTools, ...upstream.tools],
      mcpErrors: upstream.errors,
    }
  }
  const buildServerTools = async (server: McpServerConfig) => {
    const upstream = await createUpstreamMcpTools({ servers: [server] })
    return { tools: upstream.tools, close: upstream.close }
  }
  const startup = await buildTools()
  const store = options.store ?? new MemoryStore()
  const platform = new Platform({
    actors,
    skills,
    knowledge,
    mcpStore,
    assets,
    credentials,
    assetProbes,
    ...(options.assetProbeConcurrency !== undefined ? { assetProbeConcurrency: options.assetProbeConcurrency } : {}),
    ...(options.assetProbeTcpTimeoutMs !== undefined ? { assetProbeTcpTimeoutMs: options.assetProbeTcpTimeoutMs } : {}),
    store,
    tools: startup.tools,
    mcpErrors: startup.mcpErrors,
    rebuildTools: buildTools,
    buildServerTools,
    ...(options.model ? { model: options.model } : {}),
    ...(options.modelResolver ? { modelResolver: options.modelResolver } : {}),
    ...(options.redactionMode ? { redactionMode: options.redactionMode } : {}),
    ...(options.instanceId ? { instanceId: options.instanceId } : {}),
    ...(options.approvalPollMs !== undefined ? { approvalPollMs: options.approvalPollMs } : {}),
    ...(options.allowAdminSelfApproval !== undefined ? { allowAdminSelfApproval: options.allowAdminSelfApproval } : {}),
    ...(options.agentMaxSteps !== undefined ? { agentMaxSteps: options.agentMaxSteps } : {}),
    ...(options.agentMaxStepsResolver ? { agentMaxStepsResolver: options.agentMaxStepsResolver } : {}),
    ...(options.securityEvent ? { securityEvent: options.securityEvent } : {}),
    ...(options.notify ? { notify: options.notify } : {}),
    ...(options.taskQueue ? { taskQueue: true } : {}),
    ...(options.taskQueuePollMs !== undefined ? { taskQueuePollMs: options.taskQueuePollMs } : {}),
    ...(options.taskWorkerConcurrency !== undefined ? { taskWorkerConcurrency: options.taskWorkerConcurrency } : {}),
    ...(options.runnerHeartbeatMs !== undefined ? { runnerHeartbeatMs: options.runnerHeartbeatMs } : {}),
    ...(options.runnerStaleMs !== undefined ? { runnerStaleMs: options.runnerStaleMs } : {}),
    ...(options.taskDrainMs !== undefined ? { taskDrainMs: options.taskDrainMs } : {}),
    ...(options.workerEnabled !== undefined ? { workerEnabled: options.workerEnabled } : {}),
    ...(options.redis ? { redis: options.redis } : {}),
  })
  const server = createServer(platform, {
    internalToken: 'test-token',
    ...(options.modelProviders ? { modelProviders: options.modelProviders } : {}),
    ...(options.models ? { models: options.models } : {}),
  })
  const port = await listen(server)
  return {
    platform,
    world,
    store,
    assets,
    credentials,
    assetProbes,
    base: `http://127.0.0.1:${port}`,
    close: () => close(server),
  }
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('没有端口')
      resolve(address.port)
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}

/** 起一个临时 TCP 监听地址，返回端口和关闭函数；不会连到任何真实主机。 */
async function listenTcp(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createTcpServer((socket) => socket.end())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

/**
 * 本地临时 SSH 服务：提供主机密钥，并按需接受一路密码认证。
 * 用来测试主机密钥探测和真实 SSH 登录测试，不会连到任何真实主机。
 */
async function listenSshHost(
  login?: { user: string; password: string },
): Promise<{ port: number; close: () => Promise<void> }> {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })
  const server = new Ssh2Server({ hostKeys: [String(privateKey)] }, (client) => {
    // 探测连接会在认证前断开，KEX 失败是预期行为，避免冒泡成未捕获异常。
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      if (login && ctx.method === 'password' && ctx.username === login.user && ctx.password === login.password) {
        ctx.accept()
      } else {
        ctx.reject()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** 拿一个刚释放的端口，用来验证「不可达」分支。 */
async function closedTcpPort(): Promise<number> {
  const server = await listenTcp()
  await server.close()
  return server.port
}

async function api(base: string, actor: string, method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      'x-actor-id': actor,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} }
}

/** 按顺序返回预设响应，用来验证平台模型循环而不访问真实模型。 */
function scriptedModel(...steps: Array<{ content: string; calls?: Array<{ name: string; args: string }> }>): ChatModel {
  let index = 0
  return {
    async complete() {
      const step = steps[index]
      index += 1
      if (!step) throw new Error('测试模型脚本已用尽')
      return {
        content: step.content,
        toolCalls: (step.calls ?? []).map((call, callIndex) => ({
          id: `call_${index}_${callIndex}`,
          type: 'function' as const,
          function: { name: call.name, arguments: call.args },
        })),
      }
    },
  }
}

test('只读排查会带回知识来源、集群证据和负责人', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '排查 checkout-api CrashLoopBackOff' })
    assert.equal(created.status, 201)
    assert.equal(created.body.task.skill, 'k8s-troubleshooting')
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.match(task.result ?? '', /checkout-api CrashLoopBackOff 来源 wiki\/runbooks\/checkout\.md/)
    assert.doesNotMatch(task.result ?? '', /已重启/)
    const events = await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)
    assert.equal(events.body.events.at(-1).type, 'task.completed')
  } finally {
    await ctx.close()
  }
})

test('本地知识文档可以保存、列出、删除并检索', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aiops-knowledge-'))
  try {
    const provider = new LocalKnowledgeProvider(dir)
    await provider.saveDocument({
      id: 'runbook-1',
      title: 'CPU 限流',
      source: 'wiki/cpu.md',
      content: 'CPU throttling 处理办法',
      actors: ['alice'],
    })
    const docs = await provider.listDocuments()
    assert.equal(docs.length, 1)
    assert.equal(docs[0]?.docId, 'runbook-1')
    assert.equal((await provider.search('throttling', 5, 'alice'))[0]?.docId, 'runbook-1')
    assert.equal((await provider.search('throttling', 5, 'bob')).length, 0)
    assert.equal(await provider.deleteDocument('runbook-1'), true)
    assert.equal((await provider.listDocuments()).length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('本地资产可以页面管理并被资产工具读取', async () => {
  const ctx = await boot()
  try {
    const saved = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'web-01',
      owner: 'ops-team',
      tier: 'prod',
      host: 'web-01',
      ip: '10.0.0.5',
      env: 'prod',
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.asset.name, 'web-01')
    const list = await api(ctx.base, 'carol', 'GET', '/api/assets')
    assert.ok(list.body.assets.some((item: { name: string; host: string }) => item.name === 'web-01' && item.host === 'web-01'))
    const got = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'asset.get',
      args: { name: 'web-01' },
    }, { 'x-internal-token': 'test-token' })
    assert.equal(got.body.status, 'ok')
    assert.equal(got.body.result.asset.ip, '10.0.0.5')
    assert.equal((await api(ctx.base, 'carol', 'POST', '/api/assets', { name: 'nope' })).status, 403)
    assert.equal((await api(ctx.base, 'alice', 'DELETE', '/api/assets/web-01')).body.deleted, true)
  } finally {
    await ctx.close()
  }
})

test('资产保存持久化跳板机，并拒绝不存在或自环的跳板机', async () => {
  const ctx = await boot()
  try {
    for (const name of ['jump-01', 'target-01']) {
      const created = await api(ctx.base, 'alice', 'POST', '/api/assets', { name, host: name, ip: '10.0.0.1' })
      assert.equal(created.status, 200)
    }

    const saved = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'target-01',
      host: 'target-01',
      ip: '10.0.0.2',
      sshJumpAsset: 'jump-01',
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.asset.sshJumpAsset, 'jump-01')

    const listed = await api(ctx.base, 'alice', 'GET', '/api/assets')
    const record = listed.body.assets.find((item: { name: string }) => item.name === 'target-01')
    assert.equal(record.sshJumpAsset, 'jump-01')

    const missing = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'target-01',
      host: 'target-01',
      sshJumpAsset: 'nope',
    })
    assert.equal(missing.status, 400)
    assert.match(String(missing.body.error?.message), /跳板机资产 nope 不存在/)

    const self = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'target-01',
      host: 'target-01',
      sshJumpAsset: 'target-01',
    })
    assert.equal(self.status, 400)
    assert.match(String(self.body.error?.message), /自己作为跳板机/)

    // 失败的保存不能改掉已有配置。
    const after = await api(ctx.base, 'alice', 'GET', '/api/assets')
    const kept = after.body.assets.find((item: { name: string }) => item.name === 'target-01')
    assert.equal(kept.sshJumpAsset, 'jump-01')

    const cleared = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'target-01',
      host: 'target-01',
      ip: '10.0.0.2',
      sshJumpAsset: '',
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.asset.sshJumpAsset, undefined)
  } finally {
    await ctx.close()
  }
})

test('资产连接测试只对配置齐全的资产真实登录 SSH，缺配置不探测', async () => {
  const notifications: NotificationEvent[] = []
  const ctx = await boot({ notify: (event) => notifications.push(event) })
  const probeServer = await listenSshHost({ user: 'tester', password: 'probe-secret' })
  const closedPort = await closedTcpPort()
  const fakeFingerprint = `SHA256:${Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '')}`
  try {
    const assets: Array<[string, Record<string, unknown>]> = [
      ['probe-up', { ip: '127.0.0.1', sshPort: probeServer.port, sshUser: 'tester', sshPassword: 'probe-secret' }],
      ['probe-down', { ip: '127.0.0.1', sshPort: closedPort, sshUser: 'tester', sshPassword: 'probe-secret' }],
      ['probe-nocred', { ip: '127.0.0.1', sshPort: probeServer.port, sshUser: 'tester' }],
      ['probe-untrusted', { ip: '127.0.0.1', sshPort: probeServer.port, sshUser: 'tester', sshPassword: 'probe-secret' }],
      ['probe-nohost', { sshUser: 'tester', sshPassword: 'probe-secret' }],
    ]
    for (const [name, fields] of assets) {
      const created = await api(ctx.base, 'alice', 'POST', '/api/assets', { name, ...fields })
      assert.equal(created.status, 200)
    }
    // 用服务端实际指纹信任可连接的资产；「不可达」用稳定假指纹覆盖连通性分支。
    const probed = await ctx.platform.probeAssetHostKey('root', 'probe-up')
    await ctx.assets.trustHostKey('probe-up', probed.fingerprint)
    await ctx.assets.trustHostKey('probe-down', fakeFingerprint)
    await ctx.assets.trustHostKey('probe-nocred', probed.fingerprint)

    const result = await ctx.platform.probeAssets(5000)
    const byName = Object.fromEntries(result.results.map((item) => [item.name, item]))
    // 演示资产没有 SSH 用户，也会进缓存，但只给 blockedReason，不发起连接。
    assert.match(String(byName['checkout-api']?.blockedReason), /没有配置 SSH 用户名/)
    assert.equal(byName['checkout-api']?.status, 'unknown')
    // 真实登录成功，且带延迟。
    assert.equal(byName['probe-up'].status, 'up')
    assert.equal(byName['probe-up'].target, `127.0.0.1:${probeServer.port}`)
    assert.equal(typeof byName['probe-up'].latencyMs, 'number')
    // 端口没人监听 → down。
    assert.equal(byName['probe-down'].status, 'down')
    assert.match(String(byName['probe-down'].error), /连接被拒绝|ECONNREFUSED|连接失败/)
    // 首次从非 down 变成 down 时汇总发一条通知，只列失败资产。
    const abnormal = notifications.filter((event) => event.type === 'asset.connection_abnormal')
    assert.equal(abnormal.length, 1)
    assert.match(abnormal[0].title, /资产连接异常：probe-down/)
    assert.match(abnormal[0].text, /probe-down/)
    assert.match(abnormal[0].text, new RegExp(`127\\.0\\.0\\.1:${closedPort}`))
    assert.equal(abnormal[0].detail?.assets, 'probe-down')
    assert.equal(abnormal[0].detail?.count, 1)
    // 缺凭证 / 缺信任指纹 / 缺主机：不发起连接，只给原因。
    for (const name of ['probe-nocred', 'probe-untrusted', 'probe-nohost']) {
      assert.equal(byName[name].status, 'unknown')
      assert.equal(typeof byName[name].latencyMs, 'undefined')
    }
    assert.match(String(byName['probe-nocred'].blockedReason), /没有配置 SSH 凭证/)
    assert.match(String(byName['probe-untrusted'].blockedReason), /尚未信任 SSH 主机密钥/)
    assert.match(String(byName['probe-nohost'].blockedReason), /没有 IP 或主机名/)

    const listed = await api(ctx.base, 'alice', 'GET', '/api/assets')
    assert.equal(listed.body.probes['probe-up'].status, 'up')
    assert.equal(listed.body.probes['probe-down'].status, 'down')
    assert.match(String(listed.body.probes['probe-nocred'].blockedReason), /没有配置 SSH 凭证/)

    // 模型从 asset.list 拿到的就是同一份状态：只有 up 且 configured 的才算可连接。
    const listedByTool = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'asset.list',
      args: {},
    }, { 'x-internal-token': 'test-token' })
    assert.equal(listedByTool.body.status, 'ok')
    const views = Object.fromEntries(
      (listedByTool.body.result.assets as Array<{ name: string; ssh: Record<string, unknown> }>).map((item) => [item.name, item.ssh]),
    )
    assert.equal(views['probe-up'].configured, true)
    assert.equal(views['probe-up'].status, 'up')
    assert.equal(views['probe-down'].status, 'down')
    assert.equal(views['probe-nocred'].configured, false)
    assert.match(String(views['probe-nocred'].blockedReason), /没有配置 SSH 凭证/)
    assert.equal(views['probe-untrusted'].configured, false)

    // 资产删除后，缓存里的旧结果也要一起清掉，页面不会显示幽灵状态。
    await ctx.assets.remove('probe-down')
    await ctx.platform.probeAssets(5000)
    const probes = ctx.platform.listAssetProbes('alice')
    assert.equal(probes['probe-down'], undefined)
    assert.equal(probes['probe-up'].status, 'up')
    // 持续异常不重复通知。
    assert.equal(notifications.filter((event) => event.type === 'asset.connection_abnormal').length, 1)
  } finally {
    await probeServer.close()
    await ctx.close()
  }
})

test('资产探测先做 TCP 预检，不可达主机不用等满 SSH 超时', async () => {
  const ctx = await boot({ assetProbeTcpTimeoutMs: 300 })
  const fakeFingerprint = `SHA256:${Buffer.alloc(32, 9).toString('base64').replace(/=+$/, '')}`
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'probe-blackhole',
      // TEST-NET-1：保留地址，正常网络不可达。
      ip: '192.0.2.1',
      sshPort: 22,
      sshUser: 'tester',
      sshPassword: 'probe-secret',
    })
    assert.equal(created.status, 200)
    await ctx.assets.trustHostKey('probe-blackhole', fakeFingerprint)

    const startedAt = Date.now()
    const result = await ctx.platform.probeAssets(15_000)
    const elapsed = Date.now() - startedAt
    const probe = result.results.find((item) => item.name === 'probe-blackhole')
    assert.equal(probe?.status, 'down')
    assert.match(String(probe?.error), /^TCP 连接(超时|失败)/)
    // 预检超时 300ms，远小于 15 秒 SSH 超时；宽松上限避免慢机器波动。
    assert.ok(elapsed < 3_000, `TCP 预检没有提前失败，耗时 ${elapsed}ms`)
  } finally {
    await ctx.close()
  }
})

test('资产探测记录状态计数，上一轮未结束时跳过并计数', async () => {
  const ctx = await boot()
  try {
    const skippedBefore = counterValue('aiops_asset_probe_skipped_total')
    const running = ctx.platform.probeAssets(5_000)
    const skipped = await ctx.platform.probeAssets(5_000)
    assert.equal(skipped.skipped, true)
    const result = await running
    assert.equal(result.skipped, undefined)
    assert.equal(counterValue('aiops_asset_probe_skipped_total'), skippedBefore + 1)
    // 每个资产每轮记一次状态；演示资产没有 SSH 用户，归入 unknown。
    assert.ok(counterValue('aiops_asset_probe_assets_total', { status: 'unknown' }) >= 1)
  } finally {
    await ctx.close()
  }
})

test('资产批量删除和批量设置凭证逐条返回结果', async () => {
  const ctx = await boot()
  try {
    const credential = await api(ctx.base, 'alice', 'POST', '/api/credentials', {
      name: 'batch-key',
      type: 'password',
      password: 'batch-secret',
    })
    assert.equal(credential.status, 200)
    const credentialId = credential.body.credential.id as string

    for (const name of ['jump-01', 'target-a', 'target-b']) {
      const created = await api(ctx.base, 'alice', 'POST', '/api/assets', {
        name,
        host: name,
        ip: '10.0.0.1',
      })
      assert.equal(created.status, 200)
    }
    const linked = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'target-a',
      host: 'target-a',
      ip: '10.0.0.1',
      sshJumpAsset: 'jump-01',
    })
    assert.equal(linked.status, 200)

    const assigned = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/credential', {
      names: ['target-a', 'target-b', 'ghost'],
      credentialId,
    })
    assert.equal(assigned.status, 200)
    assert.equal(assigned.body.updated.length, 2)
    assert.equal(assigned.body.failed.length, 1)
    assert.equal(assigned.body.failed[0].name, 'ghost')
    const updatedA = assigned.body.updated.find((item: { name: string }) => item.name === 'target-a')
    assert.equal(updatedA.sshCredentialId, credentialId)
    assert.equal(updatedA.sshJumpAsset, 'jump-01')
    assert.equal(updatedA.host, 'target-a')

    const missingCredential = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/credential', {
      names: ['target-a'],
      credentialId: 'cred_missing',
    })
    assert.equal(missingCredential.status, 400)
    assert.match(String(missingCredential.body.error?.message), /SSH 凭证不存在/)

    const cleared = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/credential', {
      names: ['target-b'],
      credentialId: '',
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.updated[0].sshCredentialId, undefined)

    assert.equal((await api(ctx.base, 'carol', 'POST', '/api/assets/batch/delete', { names: ['target-b'] })).status, 403)

    const removed = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/delete', {
      names: ['jump-01', 'target-b', 'ghost'],
    })
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.body.deleted, ['target-b'])
    assert.deepEqual(removed.body.failed.map((item: { name: string }) => item.name), ['jump-01', 'ghost'])
    assert.match(String(removed.body.failed[0].error), /跳板机/)

    const after = await api(ctx.base, 'alice', 'GET', '/api/assets')
    const names = after.body.assets.map((item: { name: string }) => item.name)
    assert.ok(names.includes('jump-01'))
    assert.ok(!names.includes('target-b'))
  } finally {
    await ctx.close()
  }
})

test('资产批量设置跳板机逐条校验并支持解除', async () => {
  const ctx = await boot()
  try {
    for (const name of ['jump-01', 'jump-02', 'target-a', 'target-b']) {
      const created = await api(ctx.base, 'alice', 'POST', '/api/assets', { name, host: name, ip: '10.0.0.1' })
      assert.equal(created.status, 200)
    }

    const assigned = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/jump', {
      names: ['target-a', 'target-b', 'jump-02', 'ghost'],
      jumpAsset: 'jump-01',
    })
    assert.equal(assigned.status, 200)
    assert.equal(assigned.body.updated.length, 3)
    assert.equal(assigned.body.failed.length, 1)
    assert.equal(assigned.body.failed[0].name, 'ghost')
    const targetA = assigned.body.updated.find((item: { name: string }) => item.name === 'target-a')
    assert.equal(targetA.sshJumpAsset, 'jump-01')
    assert.equal(targetA.host, 'target-a')

    const missing = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/jump', {
      names: ['target-a'],
      jumpAsset: 'ghost-jump',
    })
    assert.equal(missing.status, 400)
    assert.match(String(missing.body.error?.message), /跳板机资产不存在/)

    const self = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/jump', {
      names: ['jump-01'],
      jumpAsset: 'jump-01',
    })
    assert.equal(self.status, 200)
    assert.equal(self.body.updated.length, 0)
    assert.match(String(self.body.failed[0].error), /自己作为跳板机/)

    const cleared = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/jump', {
      names: ['target-a'],
      jumpAsset: '',
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.updated[0].sshJumpAsset, undefined)

    assert.equal(
      (await api(ctx.base, 'carol', 'POST', '/api/assets/batch/jump', { names: ['target-b'], jumpAsset: 'jump-01' })).status,
      403,
    )
  } finally {
    await ctx.close()
  }
})

test('资产表格导出空平台即模板，导入逐行记录成功和失败', async () => {
  const ctx = await boot()
  try {
    // boot 默认带两条演示资产，先清掉，验证空平台导出的是模板。
    await ctx.assets.remove('checkout-api')
    await ctx.assets.remove('payments-api')
    const empty = await fetch(`${ctx.base}/api/assets/export`, { headers: { 'x-actor-id': 'alice' } })
    assert.equal(empty.status, 200)
    assert.match(String(empty.headers.get('content-type')), /spreadsheetml/)
    const emptyBuffer = Buffer.from(await empty.arrayBuffer())
    assert.equal(emptyBuffer.subarray(0, 2).toString(), 'PK')
    const emptyBook = new ExcelJS.Workbook()
    await emptyBook.xlsx.load(emptyBuffer as unknown as ArrayBuffer)
    const emptySheet = emptyBook.worksheets[0]!
    const header = ((emptySheet.getRow(1).values as unknown[]).slice(1)).map((cell) => String(cell ?? ''))
    assert.deepEqual(header, ['名称', '主机', 'IP', '环境', '负责人', '等级', '仓库', '备注', 'SSH端口', 'SSH用户', '凭证名称', '跳板机'])
    assert.equal(emptySheet.rowCount, 1)
    assert.equal((await fetch(`${ctx.base}/api/assets/export`, { headers: { 'x-actor-id': 'carol' } })).status, 403)

    const credential = await api(ctx.base, 'alice', 'POST', '/api/credentials', {
      name: 'jump-key',
      type: 'password',
      password: 'batch-secret',
    })
    assert.equal(credential.status, 200)

    const build = async (rows: unknown[][]): Promise<Buffer> => {
      const book = new ExcelJS.Workbook()
      const sheet = book.addWorksheet('资产')
      sheet.addRow(header)
      for (const row of rows) sheet.addRow(row)
      return Buffer.from(await book.xlsx.writeBuffer())
    }
    const rows: unknown[][] = [
      ['jump-01', 'jump-01', '10.0.0.9', 'prod', '老大', 'critical', '', '跳板', 22, 'root', '', ''],
      ['target-a', '', '10.0.0.10', 'prod', '', '', '', '', '', 'ops', 'jump-key', 'jump-01'],
      ['target-a', '', '10.0.0.11', 'prod', '', '', '', '', '', '', '', ''],
      ['target-b', '', '10.0.0.12', '', '', '', '', '', '', 'ops', 'missing-key', ''],
      ['target-c', '', '10.0.0.13', '', '', '', '', '', 70000, '', '', ''],
      ['target-d', '', '10.0.0.14', '', '', '', '', '', '', '', '', 'ghost-jump'],
      ['', '', '', '', '', '', '', '', '', '', '', ''],
    ]

    const imported = await api(ctx.base, 'alice', 'POST', '/api/assets/import', {
      file: (await build(rows)).toString('base64'),
      mode: 'skip',
    })
    assert.equal(imported.status, 200)
    assert.equal(imported.body.result.total, 6)
    assert.equal(imported.body.result.imported, 2)
    assert.equal(imported.body.result.failed, 4)
    const failures = imported.body.result.entries.filter((item: { status: string }) => item.status === 'failed')
    assert.match(String(failures[0].error), /文件中重复/)
    assert.match(String(failures[1].error), /凭证不存在/)
    assert.match(String(failures[2].error), /SSH端口/)
    assert.match(String(failures[3].error), /跳板机资产不存在/)

    const listed = await api(ctx.base, 'alice', 'GET', '/api/assets')
    const jump = listed.body.assets.find((item: { name: string }) => item.name === 'jump-01')
    assert.equal(jump.note, '跳板')
    assert.equal(jump.sshUser, 'root')
    assert.equal(jump.sshPort, 22)
    const target = listed.body.assets.find((item: { name: string }) => item.name === 'target-a')
    assert.equal(target.sshJumpAsset, 'jump-01')
    assert.equal(target.sshCredentialId, credential.body.credential.id)

    // 覆盖模式：同名资产按行更新，主机密钥指纹不随表格变化。
    const fingerprint = `SHA256:${Buffer.alloc(32, 9).toString('base64').replace(/=+$/, '')}`
    await ctx.assets.trustHostKey('jump-01', fingerprint)
    rows[0]![7] = '跳板-新'
    const overwritten = await api(ctx.base, 'alice', 'POST', '/api/assets/import', {
      file: (await build(rows)).toString('base64'),
      mode: 'overwrite',
    })
    assert.equal(overwritten.status, 200)
    assert.equal(overwritten.body.result.mode, 'overwrite')
    assert.equal(overwritten.body.result.imported, 2)
    const after = await api(ctx.base, 'alice', 'GET', '/api/assets')
    const renamed = after.body.assets.find((item: { name: string }) => item.name === 'jump-01')
    assert.equal(renamed.note, '跳板-新')
    assert.equal(renamed.sshHostKeyFingerprint, fingerprint)

    // 导入后再次导出能还原凭证名和跳板机，说明表格字段可往返。
    const exported = await fetch(`${ctx.base}/api/assets/export`, { headers: { 'x-actor-id': 'alice' } })
    const exportedBook = new ExcelJS.Workbook()
    await exportedBook.xlsx.load(Buffer.from(await exported.arrayBuffer()) as unknown as ArrayBuffer)
    const exportedSheet = exportedBook.worksheets[0]!
    const exportedRows: Array<Record<string, string>> = []
    exportedSheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return
      const values = (row.values as unknown[]).slice(1)
      const record: Record<string, string> = {}
      header.forEach((key, index) => { record[key] = String(values[index] ?? '') })
      exportedRows.push(record)
    })
    const exportedTarget = exportedRows.find((item) => item['名称'] === 'target-a')
    assert.equal(exportedTarget?.['凭证名称'], 'jump-key')
    assert.equal(exportedTarget?.['跳板机'], 'jump-01')
    assert.equal(exportedRows.find((item) => item['名称'] === 'jump-01')?.['备注'], '跳板-新')

    assert.equal(
      (await api(ctx.base, 'carol', 'POST', '/api/assets/import', { file: (await build(rows)).toString('base64') })).status,
      403,
    )
  } finally {
    await ctx.close()
  }
})

test('资产批量 SSH 测试和主机密钥校验逐条返回错误', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'dead-01',
      ip: '127.0.0.1',
      sshPort: await closedTcpPort(),
      sshUser: 'probe',
    })
    assert.equal(created.status, 200)

    const tested = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/ssh-test', {
      names: ['dead-01', 'ghost'],
    })
    assert.equal(tested.status, 200)
    assert.equal(tested.body.results.length, 2)
    for (const item of tested.body.results) {
      assert.equal(item.ok, false)
      assert.equal(typeof item.error, 'string')
      assert.ok(item.error.length > 0)
    }

    const probed = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/host-key', {
      names: ['dead-01'],
    })
    assert.equal(probed.status, 200)
    assert.equal(probed.body.results[0].name, 'dead-01')
    assert.equal(probed.body.results[0].ok, false)
  } finally {
    await ctx.close()
  }
})

test('管理员批量信任主机密钥只补空白，已有指纹跳过不覆盖', async () => {
  const ctx = await boot()
  const ssh = await listenSshHost()
  try {
    for (const name of ['trust-a', 'trust-b']) {
      const created = await api(ctx.base, 'alice', 'POST', '/api/assets', {
        name,
        ip: '127.0.0.1',
        sshPort: ssh.port,
        sshUser: 'tester',
      })
      assert.equal(created.status, 200)
    }
    const known = `SHA256:${randomBytes(32).toString('base64').replace(/=+$/, '')}`
    await ctx.assets.trustHostKey('trust-b', known)

    const denied = await api(ctx.base, 'alice', 'POST', '/api/assets/batch/host-key/trust', {
      names: ['trust-a'],
    })
    assert.equal(denied.status, 403)

    const trusted = await api(ctx.base, 'root', 'POST', '/api/assets/batch/host-key/trust', {
      names: ['trust-a', 'trust-b', 'ghost'],
    })
    assert.equal(trusted.status, 200)
    assert.deepEqual(trusted.body.trusted, ['trust-a'])
    assert.equal(trusted.body.skipped[0].name, 'trust-b')
    assert.equal(trusted.body.failed[0].name, 'ghost')

    const list = await ctx.assets.list()
    assert.match(list.find((item) => item.name === 'trust-a')?.sshHostKeyFingerprint ?? '', /^SHA256:/)
    assert.equal(list.find((item) => item.name === 'trust-b')?.sshHostKeyFingerprint, known)
  } finally {
    await ssh.close()
    await ctx.close()
  }
})

test('SSH 只读日志路径只有管理员能改，普通保存不会清空已有配置', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'log-01',
      host: 'log-01',
      ip: '10.0.0.9',
    })
    assert.equal(created.status, 200)

    const denied = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'log-01',
      host: 'log-01',
      ip: '10.0.0.9',
      sshReadPaths: ['/var/log/nginx'],
    })
    assert.equal(denied.status, 403)
    assert.match(String(denied.body.error?.message), /只有管理员/)

    const granted = await api(ctx.base, 'root', 'POST', '/api/assets', {
      name: 'log-01',
      host: 'log-01',
      ip: '10.0.0.9',
      sshReadPaths: ['/var/log/nginx/', '/srv/app/logs'],
    })
    assert.equal(granted.status, 200)
    assert.deepEqual(granted.body.asset.sshReadPaths, ['/srv/app/logs', '/var/log/nginx'])

    const bad = await api(ctx.base, 'root', 'POST', '/api/assets', {
      name: 'log-01',
      host: 'log-01',
      sshReadPaths: ['/var/log/../etc'],
    })
    assert.equal(bad.status, 400)

    // operator 不带 sshReadPaths 的保存不算修改，已有配置必须保留。
    const touched = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'log-01',
      host: 'log-01',
      ip: '10.0.0.9',
      owner: 'ops-team',
    })
    assert.equal(touched.status, 200)
    assert.deepEqual(touched.body.asset.sshReadPaths, ['/srv/app/logs', '/var/log/nginx'])

    const narrowing = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'log-01',
      host: 'log-01',
      ip: '10.0.0.9',
      sshReadPaths: [],
    })
    assert.equal(narrowing.status, 403)

    // 管理员显式传空数组等于清空，不能因为「没变化就保留」被吃掉。
    const cleared = await api(ctx.base, 'root', 'POST', '/api/assets', {
      name: 'log-01',
      host: 'log-01',
      ip: '10.0.0.9',
      sshReadPaths: [],
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.asset.sshReadPaths, undefined)
    const listed = await api(ctx.base, 'alice', 'GET', '/api/assets')
    const record = listed.body.assets.find((item: { name: string }) => item.name === 'log-01')
    assert.equal(record.sshReadPaths, undefined)
  } finally {
    await ctx.close()
  }
})

test('资产 SSH 连接测试接口按角色放行并检查资产存在', async () => {
  const ctx = await boot()
  try {
    assert.equal((await api(ctx.base, 'carol', 'POST', '/api/assets/demo/ssh-test')).status, 403)
    const missing = await api(ctx.base, 'alice', 'POST', '/api/assets/demo/ssh-test')
    assert.equal(missing.status, 404)
    assert.match(String(missing.body.error?.message), /资产不存在/)
  } finally {
    await ctx.close()
  }
})

test('MCP 配置可以在线校验和保存', async () => {
  const ctx = await boot()
  try {
    assert.equal((await api(ctx.base, 'carol', 'GET', '/api/mcp-servers')).status, 403)
    const server = {
      name: 'probe',
      system: 'prometheus',
      url: 'http://127.0.0.1:1/mcp',
      readOnly: true,
    }
    // 不可达的 server 不能落盘。
    assert.equal((await api(ctx.base, 'root', 'POST', '/api/mcp-servers', { servers: [server] })).status, 502)
    assert.equal((await api(ctx.base, 'alice', 'GET', '/api/mcp-servers')).body.servers.length, 0)
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', {
      servers: [server, server],
    })).status, 400)
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', {
      servers: [{ ...server, url: 'ftp://127.0.0.1/mcp' }],
    })).status, 400)
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', {
      servers: [{ ...server, extra: true }],
    })).status, 400)
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', {
      servers: 'not-an-array',
    })).status, 400)
  } finally {
    await ctx.close()
  }
})

test('MCP 配置先探测后落盘，失败时保留旧配置和旧工具', async () => {
  const mock = await startMcpMock()
  const ctx = await boot()
  try {
    const good = { name: 'probe', system: 'prometheus', url: mock.url, readOnly: true }
    const saved = await api(ctx.base, 'root', 'POST', '/api/mcp-servers', { servers: [good] })
    assert.equal(saved.status, 200)
    const toolsAfterSave = (await api(ctx.base, 'alice', 'GET', '/api/tools')).body.tools.map((item: { name: string }) => item.name)
    assert.ok(toolsAfterSave.includes('mcp.probe.echo'))

    const dead = { ...good, url: 'http://127.0.0.1:1/mcp' }
    const failed = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', { servers: [dead] })
    assert.equal(failed.status, 502)
    assert.match(failed.body.error.message, /未保存/)

    const list = await api(ctx.base, 'alice', 'GET', '/api/mcp-servers')
    assert.equal(list.body.servers.length, 1)
    assert.equal(list.body.servers[0].url, mock.url)
    const toolsAfterFail = (await api(ctx.base, 'alice', 'GET', '/api/tools')).body.tools.map((item: { name: string }) => item.name)
    assert.ok(toolsAfterFail.includes('mcp.probe.echo'))
  } finally {
    await ctx.close()
    await mock.close()
  }
})

test('MCP headers 不回显，空值保留原值，clearHeaders 显式删除', async () => {
  process.env.AIOPS_TEST_MCP_TOKEN = 'test-token'
  const mock = await startMcpMock({ requireAuth: 'Bearer test-token' })
  const ctx = await boot()
  try {
    const server = {
      name: 'probe',
      system: 'prometheus',
      url: mock.url,
      readOnly: true,
      headers: { Authorization: 'Bearer ${AIOPS_TEST_MCP_TOKEN}', 'X-Trace': 'trace-123' },
    }
    const saved = await api(ctx.base, 'root', 'POST', '/api/mcp-servers', { servers: [server] })
    assert.equal(saved.status, 200)
    assert.deepEqual(saved.body.servers[0].headerNames.sort(), ['Authorization', 'X-Trace'])
    assert.deepEqual(saved.body.servers[0].headers, { Authorization: '', 'X-Trace': '' })
    assert.equal(JSON.stringify(saved.body).includes('test-token'), false)
    assert.equal(JSON.stringify(saved.body).includes('trace-123'), false)
    assert.ok(mock.seenAuth.every((value) => value === 'Bearer test-token'))

    // 页面原样提交掩码值：空值表示保留，探测仍能通过。
    const list = await api(ctx.base, 'alice', 'GET', '/api/mcp-servers')
    assert.deepEqual(list.body.servers[0].headers, { Authorization: '', 'X-Trace': '' })
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', { servers: list.body.servers })).status, 200)

    // 显式删除一个 header；Authorization 保留，探测继续通过。
    const cleared = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', {
      servers: [{ ...list.body.servers[0], clearHeaders: ['X-Trace'] }],
    })
    assert.equal(cleared.status, 200)
    assert.deepEqual(cleared.body.servers[0].headerNames, ['Authorization'])

    // clearHeaders=true 会删掉认证，探测失败返回 502，旧配置和旧 header 保持不动。
    const denied = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', {
      servers: [{ ...list.body.servers[0], clearHeaders: true }],
    })
    assert.equal(denied.status, 502)
    const kept = await api(ctx.base, 'alice', 'GET', '/api/mcp-servers')
    assert.deepEqual(kept.body.servers[0].headerNames, ['Authorization'])
  } finally {
    delete process.env.AIOPS_TEST_MCP_TOKEN
    await ctx.close()
    await mock.close()
  }
})

test('后台健康巡检：连续失败三次摘除工具，恢复后自动注册', async () => {
  const mock = await startMcpMock()
  const ctx = await boot()
  try {
    const server = { name: 'probe', system: 'prometheus', url: mock.url, readOnly: true }
    assert.equal((await api(ctx.base, 'root', 'POST', '/api/mcp-servers', { servers: [server] })).status, 200)
    const toolNames = async () => (await api(ctx.base, 'alice', 'GET', '/api/tools')).body.tools.map((item: { name: string }) => item.name)

    const first = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(first.status, 200)
    assert.deepEqual(first.body.health.map((item: { name: string; ok: boolean }) => [item.name, item.ok]), [['probe', true]])
    assert.ok((await toolNames()).includes('mcp.probe.echo'))

    mock.setFail(true)
    for (let i = 0; i < 2; i += 1) {
      const result = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
      assert.equal(result.body.health[0].ok, true)
      assert.equal(result.body.health[0].failures, i + 1)
    }
    // 未到阈值：工具保留，避免一次抖动就下线。
    assert.ok((await toolNames()).includes('mcp.probe.echo'))

    const dropped = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(dropped.body.health[0].ok, false)
    assert.equal(dropped.body.health[0].failures, 3)
    assert.match(dropped.body.health[0].error, /503|upstream down/)
    assert.equal((await toolNames()).includes('mcp.probe.echo'), false)
    const errors = (await api(ctx.base, 'alice', 'GET', '/api/mcp-servers')).body.errors
    assert.equal(errors.length, 1)
    assert.equal(errors[0].name, 'probe')

    mock.setFail(false)
    const recovered = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(recovered.body.health[0].ok, true)
    assert.equal(recovered.body.health[0].failures, 0)
    assert.ok((await toolNames()).includes('mcp.probe.echo'))
    assert.equal((await api(ctx.base, 'alice', 'GET', '/api/mcp-servers')).body.errors.length, 0)
  } finally {
    await ctx.close()
    await mock.close()
  }
})

test('上游工具集变化会标记待复核，确认后清除', async () => {
  const mock = await startMcpMock()
  const ctx = await boot()
  try {
    const server = { name: 'probe', system: 'prometheus', url: mock.url, readOnly: true }
    assert.equal((await api(ctx.base, 'root', 'POST', '/api/mcp-servers', { servers: [server] })).status, 200)

    // 首次巡检只建立基线，不把已有工具当成变化。
    const first = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(first.body.health[0].reviewRequired, undefined)
    assert.equal(first.body.health[0].changedTools, undefined)

    mock.setTools([{ name: 'echo' }, { name: 'drain', description: 'drain node' }])
    const changed = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(changed.body.health[0].ok, true)
    assert.equal(changed.body.health[0].reviewRequired, true)
    assert.deepEqual(changed.body.health[0].changedTools.added, ['mcp.probe.drain'])
    assert.deepEqual(changed.body.health[0].changedTools.removed, [])
    assert.ok((await api(ctx.base, 'alice', 'GET', '/api/tools')).body.tools.some((tool: { name: string }) => tool.name === 'mcp.probe.drain'))

    // 未确认前重复巡检仍保持待复核；查看者不能复核。
    const again = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(again.body.health[0].reviewRequired, true)
    assert.deepEqual(again.body.health[0].changedTools.added, ['mcp.probe.drain'])
    // MCP 配置重存会整体重建工具，不能冲掉待复核状态。
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/mcp-servers', { servers: [server] })).status, 200)
    const afterReload = await api(ctx.base, 'alice', 'GET', '/api/mcp-servers')
    assert.equal(afterReload.body.health[0].reviewRequired, true)
    assert.deepEqual(afterReload.body.health[0].changedTools.added, ['mcp.probe.drain'])
    assert.equal((await api(ctx.base, 'carol', 'POST', '/api/mcp-servers/probe/review')).status, 403)
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/nope/review')).status, 404)

    const reviewed = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/probe/review')
    assert.equal(reviewed.status, 200)
    assert.equal(reviewed.body.health[0].reviewRequired, undefined)
    const stable = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(stable.body.health[0].reviewRequired, undefined)

    // 描述变化算 updated；确认后再次变化会重新标记。
    mock.setTools([{ name: 'echo', description: 'echo v2' }, { name: 'drain', description: 'drain node' }])
    const updated = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(updated.body.health[0].reviewRequired, true)
    assert.deepEqual(updated.body.health[0].changedTools.updated, ['mcp.probe.echo'])
    assert.deepEqual(updated.body.health[0].changedTools.added, [])

    // 上游改回基线后没有可复核项，标记自动清除。
    mock.setTools([{ name: 'echo', description: 'echo' }, { name: 'drain', description: 'drain node' }])
    const reverted = await api(ctx.base, 'alice', 'POST', '/api/mcp-servers/health')
    assert.equal(reverted.body.health[0].reviewRequired, undefined)
  } finally {
    await ctx.close()
    await mock.close()
  }
})

test('上游 MCP 不可达时平台仍能启动并暴露错误', async () => {
  const store = new MemoryStore()
  const running = await compose('config/platform.json', {
    store,
    mcpServers: [{ name: 'down', system: 'prometheus', url: 'http://127.0.0.1:1/mcp', readOnly: true }],
  })
  try {
    const errors = running.platform.listMcpErrors('alice')
    assert.equal(errors.length, 1)
    assert.equal(errors[0]?.name, 'down')
  } finally {
    await store.close()
  }
})

test('密码私钥凭证独立管理，资产只引用一个凭证', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/credentials', {
      name: 'prod-password',
      type: 'password',
      password: 'secret-pass',
    })
    assert.equal(created.status, 200)
    assert.equal(created.body.credential.hasSecret, true)
    assert.equal('password' in created.body.credential, false)
    const id = created.body.credential.id as string
    const list = await api(ctx.base, 'alice', 'GET', '/api/credentials')
    assert.equal('password' in list.body.credentials[0], false)
    const asset = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'web-cred',
      ip: '10.0.0.9',
      sshUser: 'ops',
      sshCredentialId: id,
    })
    assert.equal(asset.status, 200)
    assert.equal(asset.body.asset.sshCredentialId, id)
    const both = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'web-cred',
      ip: '10.0.0.9',
      sshUser: 'ops',
      sshCredentialId: id,
      sshPassword: 'also-a-password',
    })
    assert.equal(both.status, 400)
    assert.equal((await api(ctx.base, 'alice', 'DELETE', `/api/credentials/${id}`)).status, 409)
    await api(ctx.base, 'alice', 'DELETE', '/api/assets/web-cred')
    assert.equal((await api(ctx.base, 'alice', 'DELETE', `/api/credentials/${id}`)).body.deleted, true)
  } finally {
    await ctx.close()
  }
})

test('SSH 工具注册为变更审批，资产凭证不回显', async () => {
  const ctx = await boot()
  try {
    const saved = await api(ctx.base, 'alice', 'POST', '/api/assets', {
      name: 'ssh-01',
      ip: '127.0.0.1',
      sshUser: 'ops',
      sshPort: 2222,
      sshPassword: 'secret-pass',
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.asset.hasPassword, true)
    assert.equal('sshPassword' in saved.body.asset, false)
    const list = await api(ctx.base, 'carol', 'GET', '/api/assets')
    assert.equal('sshPassword' in list.body.assets[0], false)
    const got = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'asset.get',
      args: { name: 'ssh-01' },
    }, { 'x-internal-token': 'test-token' })
    assert.equal(got.body.result.asset.hasPassword, true)
    assert.equal('sshPassword' in got.body.result.asset, false)
    const tools = await api(ctx.base, 'alice', 'GET', '/api/tools')
    assert.equal(tools.body.tools.find((item: { name: string }) => item.name === 'ssh.exec').risk, 'mutate')
    assert.equal(tools.body.tools.find((item: { name: string }) => item.name === 'ssh.test').risk, 'read')
    const missing = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'ssh.exec',
      args: { asset: 'ssh-01' },
    }, { 'x-internal-token': 'test-token' })
    assert.equal(missing.body.status, 'error')
    assert.match(missing.body.error, /command/)
  } finally {
    await ctx.close()
  }
})

test('CPU 技能只报告超阈值的序列', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: 'payments-api CPU 飙高' })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.equal(task.skill, 'monitoring-analysis')
    assert.match(task.result ?? '', /payments-api CPU 升高 来源 wiki\/runbooks\/cpu\.md/)
    assert.doesNotMatch(task.result ?? '', /checkout-api/)
    const stream = await fetch(`${ctx.base}/api/tasks/${task.id}/events?stream=1`, { headers: { 'x-actor-id': 'alice' } })
    const text = await stream.text()
    assert.match(text, /event: task\.completed/)
  } finally {
    await ctx.close()
  }
})

test('诊断故障不会自动重启', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '诊断 checkout-api 故障' })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.equal(task.skill, 'k8s-troubleshooting')
    const approvals = await api(ctx.base, 'bob', 'GET', '/api/approvals')
    assert.equal(approvals.body.approvals.length, 0)
    assert.equal(ctx.world.pods.find((pod) => pod.workload === 'checkout-api')?.restarts, 14)
  } finally {
    await ctx.close()
  }
})

test('配置模型后平台任务走模型循环，工具结果回填给模型', async () => {
  const model = scriptedModel(
    {
      content: '',
      calls: [{ name: 'demo_list_pods', args: '{"namespace":"shop"}' }],
    },
    {
      content: 'checkout-api 未就绪，证据来自 demo.list_pods。',
    },
  )
  const ctx = await boot({ model })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', {
      prompt: '诊断 checkout-api 为什么没起来',
    })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.match(task.result ?? '', /checkout-api 未就绪/)
    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)).body.events
    const types = events.map((event: { type: string }) => event.type)
    assert.ok(types.includes('model.step'))
    assert.ok(types.includes('tool.called'))
    assert.equal(events.find((event: { type: string }) => event.type === 'task.started')?.data.mode, 'agent')
  } finally {
    await ctx.close()
  }
})

test('入模前脱敏：prompt 和工具结果里的秘密只替换发给模型的内容，原事件保持不变', async () => {
  const requests: ChatMessage[][] = []
  let index = 0
  const model: ChatModel = {
    async complete(input) {
      requests.push(structuredClone(input.messages))
      index += 1
      return index === 1
        ? {
            content: '',
            toolCalls: [
              { id: 'call_1', type: 'function', function: { name: 'demo_list_pods', arguments: '{"namespace":"shop"}' } },
            ],
          }
        : { content: 'checkout-api 未就绪', toolCalls: [] }
    },
  }
  const ctx = await boot({ model })
  try {
    ctx.world.pods[0].name = 'checkout-api password=pod-secret'
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', {
      prompt: '排查 checkout-api，password=prompt-secret，Authorization: Bearer abcdefghijklmnop',
    })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.equal(requests.length, 2)
    const first = JSON.stringify(requests[0])
    assert.equal(first.includes('prompt-secret'), false)
    assert.equal(first.includes('abcdefghijklmnop'), false)
    assert.match(first, /\[\[REDACTED:SECRET#\d+\]\]/)
    assert.match(first, /\[\[REDACTED:AUTHORIZATION#\d+\]\]/)

    const second = JSON.stringify(requests[1])
    assert.equal(second.includes('pod-secret'), false)
    assert.match(second, /\[\[REDACTED:SECRET#\d+\]\]/)

    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)).body.events
    const started = events.find((event: { type: string }) => event.type === 'task.started')
    assert.equal(started?.data.redaction, 'standard')
    const steps = events.filter((event: { type: string }) => event.type === 'model.step')
    assert.equal(steps[0]?.data.redactions.secret_value >= 1, true)
    assert.equal(steps[0]?.data.redactions.authorization, 1)
    const toolRedaction = events.find((event: { type: string }) => event.type === 'tool.redaction')
    assert.equal(toolRedaction?.data.tool, 'demo.list_pods')
    assert.equal(toolRedaction?.data.redactions.secret_value, 1)
    // 原始工具结果不脱敏落库，保证事后排查仍能看到真实内容。
    const toolResult = events.find((event: { type: string }) => event.type === 'tool.result')
    assert.match(JSON.stringify(toolResult?.data), /pod-secret/)
  } finally {
    await ctx.close()
  }
})

test('关闭入模脱敏后模型请求保留原文，也不再产生脱敏事件', async () => {
  const requests: ChatMessage[][] = []
  const model: ChatModel = {
    async complete(input) {
      requests.push(input.messages)
      return { content: '完成', toolCalls: [] }
    },
  }
  const ctx = await boot({ model, redactionMode: async () => 'off' })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '排查 password=plain-secret' })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    const sent = JSON.stringify(requests[0])
    assert.match(sent, /plain-secret/)
    assert.equal(sent.includes('REDACTED'), false)
    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)).body.events
    assert.equal(events.find((event: { type: string }) => event.type === 'task.started')?.data.redaction, 'off')
    assert.equal(events.some((event: { type: string }) => event.type === 'tool.redaction'), false)
    assert.equal(events.some((event: { data?: { redactions?: unknown } }) => event.data?.redactions), false)
  } finally {
    await ctx.close()
  }
})

test('模型流式输出按步骤合并成一条 model.delta，不再逐段落库', async () => {
  const model: ChatModel = {
    async complete(input) {
      input.onDelta?.('第一段')
      input.onDelta?.('第二段')
      return { content: '第一段第二段', toolCalls: [] }
    },
  }
  const ctx = await boot({ model })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '流式输出测试' })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded', 5000)
    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)).body.events
    const deltas = events.filter((event: { type: string }) => event.type === 'model.delta')
    assert.equal(deltas.length, 1)
    assert.equal(deltas[0].data.text, '第一段第二段')
  } finally {
    await ctx.close()
  }
})

test('运行中的 model.delta 从内存合并返回，结束后落成正式事件', async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const model: ChatModel = {
    async complete(input) {
      input.onDelta?.('实时')
      await new Promise((resolve) => setTimeout(resolve, 600))
      input.onDelta?.('输出')
      await gate
      return { content: '实时输出', toolCalls: [] }
    },
  }
  const ctx = await boot({ model })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '实时输出测试' })
    const taskId = created.body.task.id as string
    let live: TaskEvent | undefined
    for (let index = 0; index < 100 && !live; index += 1) {
      const events = await ctx.platform.listEvents('alice', taskId)
      live = events.find((event) => (event.data as { live?: boolean } | undefined)?.live === true)
      if (!live) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal((live?.data as { text?: string } | undefined)?.text, '实时输出')
    release?.()
    const task = await ctx.platform.waitUntil(taskId, (item) => item.status === 'succeeded', 5000)
    const events = await ctx.platform.listEvents('alice', task.id)
    const deltas = events.filter((event) => event.type === 'model.delta')
    assert.equal(deltas.length, 1)
    assert.equal((deltas[0]?.data as { text?: string } | undefined)?.text, '实时输出')
    assert.equal(events.some((event) => (event.data as { live?: boolean } | undefined)?.live === true), false)
  } finally {
    await ctx.close()
  }
})

test('实时模型增量写 Redis，另一个副本也能看到', {
  skip: process.env.AIOPS_TEST_REDIS_URL ? false : '未设置 AIOPS_TEST_REDIS_URL',
}, async () => {
  const url = process.env.AIOPS_TEST_REDIS_URL
  if (!url) return
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const model: ChatModel = {
    async complete(input) {
      input.onDelta?.('实时')
      await new Promise((resolve) => setTimeout(resolve, 600))
      input.onDelta?.('输出')
      await gate
      return { content: '实时输出', toolCalls: [] }
    },
  }
  const config = {
    url,
    prefix: `aiops-test:${randomUUID().slice(0, 8)}:`,
    required: true,
    connectTimeoutMs: 1_000,
    commandTimeoutMs: 1_000,
  }
  const redisA = new RedisCoordinator(config)
  const redisB = new RedisCoordinator(config)
  assert.equal(await redisA.connect(), true)
  assert.equal(await redisB.connect(), true)
  // 两个 Platform 共用一个存储，模拟 API 和 worker 分进程。
  const store = new MemoryStore()
  const a = await boot({ model, store, redis: redisA })
  const b = await boot({ store, redis: redisB })
  try {
    const created = await api(a.base, 'alice', 'POST', '/api/tasks', { prompt: '跨副本实时输出测试' })
    const taskId = created.body.task.id as string
    let live: TaskEvent | undefined
    for (let index = 0; index < 100 && !live; index += 1) {
      const events = await b.platform.listEvents('alice', taskId)
      live = events.find((event) => (event.data as { live?: boolean } | undefined)?.live === true)
      if (!live) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal((live?.data as { text?: string } | undefined)?.text, '实时输出')
    release?.()
    const task = await a.platform.waitUntil(taskId, (item) => item.status === 'succeeded', 5000)
    const events = await b.platform.listEvents('alice', task.id)
    const deltas = events.filter((event) => event.type === 'model.delta')
    assert.equal(deltas.length, 1)
    assert.equal((deltas[0]?.data as { text?: string } | undefined)?.text, '实时输出')
    assert.equal(events.some((event) => (event.data as { live?: boolean } | undefined)?.live === true), false)
  } finally {
    await a.close()
    await b.close()
    await redisA.close()
    await redisB.close()
  }
})

test('GET JSON 响应带 ETag，未变化时返回 304', async () => {
  const ctx = await boot()
  try {
    const path = '/api/tasks?limit=20'
    const first = await fetch(`${ctx.base}${path}`, { headers: { 'x-actor-id': 'alice' } })
    assert.equal(first.status, 200)
    const etag = first.headers.get('etag')
    assert.ok(etag)
    await first.json()
    const second = await fetch(`${ctx.base}${path}`, {
      headers: { 'x-actor-id': 'alice', 'if-none-match': etag },
    })
    assert.equal(second.status, 304)
    assert.equal(await second.text(), '')
  } finally {
    await ctx.close()
  }
})

test('模型任务的变更也等审批，通过后继续同一条循环', async () => {
  const model = scriptedModel(
    {
      content: '',
      calls: [{ name: 'demo_restart', args: '{"namespace":"shop","name":"checkout-api"}' }],
    },
    {
      content: '已按审批结果重启 checkout-api。',
    },
  )
  const ctx = await boot({ model })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', {
      prompt: '请重启 checkout-api',
    })
    const taskId = created.body.task.id as string
    await ctx.platform.waitUntil(taskId, (item) => item.status === 'awaiting_approval')
    assert.equal(ctx.world.pods.find((pod) => pod.workload === 'checkout-api')?.restarts, 14)
    const pending = (await api(ctx.base, 'alice', 'GET', '/api/approvals?status=pending')).body.approvals
    const approvalId = pending.find((item: { taskId: string }) => item.taskId === taskId).id as string
    assert.equal((await api(ctx.base, 'bob', 'POST', `/api/approvals/${approvalId}`, {
      decision: 'approved',
      comment: '窗口内',
    })).status, 200)
    const task = await ctx.platform.waitUntil(taskId, (item) => item.status === 'succeeded')
    assert.match(task.result ?? '', /已按审批结果重启/)
    assert.equal(ctx.world.pods.find((pod) => pod.workload === 'checkout-api')?.restarts, 15)
    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}/events`)).body.events
    const types = events.map((event: { type: string }) => event.type)
    assert.ok(types.filter((type: string) => type === 'model.step').length >= 2)
  } finally {
    await ctx.close()
  }
})

test('模型步骤上限没有 50 轮硬上限，页面配置优先于 fallback', async () => {
  const steps = Array.from({ length: 60 }, () => ({
    content: '',
    calls: [{ name: 'demo_list_pods', args: '{}' }],
  }))
  const model = scriptedModel(...steps, { content: '60 轮工具调用后完成' })
  // agentMaxSteps 作为兜底 40，页面 resolver 返回 75；实际应按 75 执行。
  const ctx = await boot({ model, agentMaxSteps: 40, agentMaxStepsResolver: async () => 75 })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', {
      prompt: '连续查询 Pod 列表',
    })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.match(task.result ?? '', /60 轮工具调用后完成/)
    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)).body.events
    const stepCount = events.filter((event: { type: string }) => event.type === 'model.step').length
    assert.equal(stepCount, 61)
  } finally {
    await ctx.close()
  }
})

test('模型最大步骤配置 0 表示不限，不受 fallback 约束', async () => {
  const steps = Array.from({ length: 12 }, () => ({
    content: '',
    calls: [{ name: 'demo_list_pods', args: '{}' }],
  }))
  const model = scriptedModel(...steps, { content: '不限步骤后完成' })
  // fallback 只有 5 轮；如果 0 被当成非法值或 0 轮，任务都会失败。
  const ctx = await boot({ model, agentMaxSteps: 5, agentMaxStepsResolver: async () => 0 })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '连续查询 Pod 列表' })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.match(task.result ?? '', /不限步骤后完成/)
    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)).body.events
    const stepCount = events.filter((event: { type: string }) => event.type === 'model.step').length
    assert.equal(stepCount, 13)
  } finally {
    await ctx.close()
  }
})

test('MetricsQL 字符串字面量错误会附带转义提示', async () => {
  const seen: ChatMessage[][] = []
  let calls = 0
  const model: ChatModel = {
    async complete(input) {
      seen.push(input.messages.map((message) => ({ ...message })))
      calls += 1
      if (calls === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'call_vm',
              type: 'function' as const,
              function: { name: 'demo_vm_query', arguments: '{}' },
            },
          ],
        }
      }
      return { content: '已按提示修正查询', toolCalls: [] }
    },
  }
  const ctx = await boot({ model })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', {
      prompt: '查询 node_filesystem_avail_bytes',
    })
    await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    const toolMessage = seen[1]?.find((message) => message.role === 'tool')
    const content = String(toolMessage?.content ?? '')
    assert.ok(content.includes('cannot parse string literal'))
    assert.ok(content.includes('MetricsQL 语法提示'))
    assert.ok(content.includes('instance=~".*17\\\\.(10|11|12)"'))
    assert.ok(content.includes('[.]'))
  } finally {
    await ctx.close()
  }
})

test('VictoriaMetrics 序列数超限会附带收窄选择器提示', async () => {
  const seen: ChatMessage[][] = []
  let calls = 0
  const model: ChatModel = {
    async complete(input) {
      seen.push(input.messages.map((message) => ({ ...message })))
      calls += 1
      if (calls === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'call_vm_series',
              type: 'function' as const,
              function: { name: 'demo_vm_series', arguments: '{}' },
            },
          ],
        }
      }
      return { content: '已收窄选择器', toolCalls: [] }
    },
  }
  const ctx = await boot({ model })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', {
      prompt: '枚举 10.51.19.50 的指标',
    })
    await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    const toolMessage = seen[1]?.find((message) => message.role === 'tool')
    const content = String(toolMessage?.content ?? '')
    assert.ok(content.includes('the number of matching timeseries exceeds 30000'))
    assert.ok(content.includes('VictoriaMetrics 序列上限提示'))
    assert.ok(content.includes('指标名'))
    assert.ok(content.includes('label_values'))
  } finally {
    await ctx.close()
  }
})

test('模型 provider 选择会传给解析器，并在任务事件里留快照', async () => {
  const seen: Array<{ provider?: string; model?: string }> = []
  const ctx = await boot({
    modelResolver: {
      async resolve(selection) {
        seen.push(selection)
        return {
          model: scriptedModel({ content: 'provider 模型返回的结论' }),
          provider: selection.provider ?? 'default',
          modelName: selection.model ?? 'default-model',
        }
      },
    },
  })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', {
      prompt: '排查 checkout-api',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
    })
    const task = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'succeeded')
    assert.match(task.result ?? '', /provider 模型返回的结论/)
    assert.deepEqual(seen[0], { provider: 'deepseek', model: 'deepseek-reasoner' })
    const events = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events`)).body.events
    const started = events.find((event: { type: string }) => event.type === 'task.started')
    assert.equal(started?.data.mode, 'agent')
    assert.equal(started?.data.provider, 'deepseek')
    assert.equal(started?.data.model, 'deepseek-reasoner')
  } finally {
    await ctx.close()
  }
})

test('模型 provider 配置接口：列表可读、只有 admin 能写、key 不回显', async () => {
  const { dir, cleanup } = await mkdtemp(path.join(os.tmpdir(), 'aiops-model-http-')).then((value) => ({
    dir: value,
    cleanup: () => rm(value, { recursive: true, force: true }),
  }))
  try {
    const store = new ModelProviderStore(path.join(dir, 'model-providers.json'), SecretBox.fromKey(Buffer.alloc(32, 5).toString('base64')))
    const ctx = await boot({ modelProviders: store, models: new ModelRegistry(store) })
    try {
      assert.deepEqual((await api(ctx.base, 'alice', 'GET', '/api/model-providers')).body.providers, [])
      assert.equal((await api(ctx.base, 'alice', 'GET', '/api/model-providers')).body.redaction, 'standard')
      assert.equal((await api(ctx.base, 'alice', 'PUT', '/api/model-redaction', {
        redaction: 'off',
      })).status, 403)
      assert.equal((await api(ctx.base, 'root', 'PUT', '/api/model-redaction', {
        redaction: 'strict',
      })).status, 400)
      const switched = await api(ctx.base, 'root', 'PUT', '/api/model-redaction', { redaction: 'off' })
      assert.equal(switched.status, 200)
      assert.equal(switched.body.redaction, 'off')
      assert.equal((await api(ctx.base, 'alice', 'GET', '/api/model-providers')).body.redaction, 'off')
      assert.equal((await api(ctx.base, 'root', 'PUT', '/api/model-redaction', { redaction: 'standard' })).body.redaction, 'standard')

      // 最大步骤：只有 admin 能写，不设上限，0 表示不限；null 清除页面配置。
      assert.equal((await api(ctx.base, 'alice', 'PUT', '/api/model-max-steps', { maxSteps: 50 })).status, 403)
      assert.equal((await api(ctx.base, 'root', 'PUT', '/api/model-max-steps', { maxSteps: -1 })).status, 400)
      assert.equal((await api(ctx.base, 'root', 'PUT', '/api/model-max-steps', { maxSteps: 1.5 })).status, 400)
      assert.equal((await api(ctx.base, 'root', 'PUT', '/api/model-max-steps', { maxSteps: '50' })).status, 400)
      const changedSteps = await api(ctx.base, 'root', 'PUT', '/api/model-max-steps', { maxSteps: 120 })
      assert.equal(changedSteps.status, 200)
      assert.deepEqual(changedSteps.body.agent, { maxSteps: 120, source: 'page', configured: 120 })
      assert.deepEqual((await api(ctx.base, 'alice', 'GET', '/api/model-providers')).body.agent, {
        maxSteps: 120,
        source: 'page',
        configured: 120,
      })
      const unlimitedSteps = await api(ctx.base, 'root', 'PUT', '/api/model-max-steps', { maxSteps: 0 })
      assert.equal(unlimitedSteps.status, 200)
      assert.deepEqual(unlimitedSteps.body.agent, { maxSteps: 0, source: 'page', configured: 0 })
      assert.equal((await api(ctx.base, 'root', 'PUT', '/api/model-max-steps', { maxSteps: null })).status, 200)
      assert.deepEqual((await api(ctx.base, 'root', 'GET', '/api/model-providers')).body.agent, {
        maxSteps: 8,
        source: 'default',
        configured: null,
      })

      assert.equal((await api(ctx.base, 'alice', 'POST', '/api/model-providers', {
        name: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-NEVER-ECHO',
        defaultModel: 'deepseek-chat',
      })).status, 403)

      const saved = await api(ctx.base, 'root', 'POST', '/api/model-providers', {
        name: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-NEVER-ECHO',
        models: ['deepseek-chat'],
        defaultModel: 'deepseek-chat',
        isDefault: true,
      })
      assert.equal(saved.status, 200)
      assert.equal(saved.body.provider.hasApiKey, true)
      assert.equal(JSON.stringify(saved.body).includes('sk-NEVER-ECHO'), false)

      const listed = await api(ctx.base, 'alice', 'GET', '/api/model-providers')
      assert.equal(listed.body.providers.length, 1)
      assert.equal(listed.body.providers[0].name, 'deepseek')
      assert.equal('apiKey' in listed.body.providers[0], false)
      assert.equal(JSON.stringify(listed.body).includes('sk-NEVER-ECHO'), false)

      const updated = await api(ctx.base, 'root', 'PUT', '/api/model-providers/deepseek', {
        baseUrl: 'https://api.deepseek.com/v1',
        apiKeyEnv: 'AIOPS_DEEPSEEK_KEY',
        defaultModel: 'deepseek-chat',
      })
      assert.equal(updated.status, 200)
      assert.equal(updated.body.provider.hasApiKey, false)
      assert.equal(updated.body.provider.apiKeyEnv, 'AIOPS_DEEPSEEK_KEY')

      assert.equal((await api(ctx.base, 'root', 'DELETE', '/api/model-providers/deepseek')).status, 200)
      assert.deepEqual((await api(ctx.base, 'alice', 'GET', '/api/model-providers')).body.providers, [])
    } finally {
      await ctx.close()
    }
  } finally {
    await cleanup()
  }
})

test('对外 v1 任务 API 支持创建、工具调用、事件和结束', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/v1/tasks', {
      prompt: '排查 checkout-api',
      sessionId: 'workbuddy-session-1',
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.task.origin, 'api')
    assert.equal(created.body.task.status, 'running')
    const taskId = created.body.task.id as string

    const read = await api(ctx.base, 'alice', 'POST', `/api/v1/tasks/${taskId}/tool-calls`, {
      tool: 'demo.list_pods',
      args: { namespace: 'shop' },
    })
    assert.equal(read.body.outcome.status, 'ok')

    const events = await api(ctx.base, 'alice', 'GET', `/api/v1/tasks/${taskId}/events`)
    assert.ok(events.body.events.some((event: { type: string }) => event.type === 'tool.result'))

    const finished = await api(ctx.base, 'alice', 'POST', `/api/v1/tasks/${taskId}/finish`, {
      status: 'succeeded',
      result: 'checkout-api 未就绪',
    })
    assert.equal(finished.status, 200)
    assert.equal(finished.body.task.result, 'checkout-api 未就绪')

    const list = await api(ctx.base, 'alice', 'GET', '/api/v1/tasks')
    assert.equal(list.body.total, 1)
    assert.equal(list.body.tasks[0].origin, 'api')
    assert.equal((await api(ctx.base, 'alice', 'GET', '/api/v1/tools')).body.tools.length > 0, true)
    const spec = await fetch(`${ctx.base}/openapi.json`)
    assert.equal(spec.status, 200)
    const specBody = await spec.json() as { openapi: string; info: { version: string } }
    assert.equal(specBody.openapi, '3.1.0')
    assert.equal(specBody.info.version, VERSION)

    const health = await fetch(`${ctx.base}/health`).then((response) => response.json()) as { version: string }
    assert.equal(health.version, VERSION)
  } finally {
    await ctx.close()
  }
})

test('重启必须等另一位审批人，通过后只执行一次', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '请重启 checkout-api' })
    const taskId = created.body.task.id as string
    await ctx.platform.waitUntil(taskId, (item) => item.status === 'awaiting_approval')
    const pod = ctx.world.pods.find((item) => item.workload === 'checkout-api')
    assert.equal(pod?.ready, false)
    assert.equal(pod?.restarts, 14)
    const pending = await api(ctx.base, 'alice', 'GET', '/api/approvals?status=pending')
    const approvalId = pending.body.approvals[0].id as string
    const self = await api(ctx.base, 'alice', 'POST', `/api/approvals/${approvalId}`, { decision: 'approved' })
    assert.equal(self.status, 403)
    const approved = await api(ctx.base, 'bob', 'POST', `/api/approvals/${approvalId}`, { decision: 'approved', comment: '变更窗口内' })
    assert.equal(approved.status, 200)
    const task = await ctx.platform.waitUntil(taskId, (item) => item.status === 'succeeded')
    assert.equal(pod?.ready, true)
    assert.equal(pod?.restarts, 15)
    const audit = await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}/audit`)
    assert.ok(audit.body.audit.some((item: { approvalId?: string; decision: string }) => item.approvalId === approvalId && item.decision === 'approved'))
    const events = await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}/events`)
    const types = events.body.events.map((event: { type: string }) => event.type)
    assert.ok(types.indexOf('approval.required') < types.indexOf('approval.decided'))
    assert.ok(types.indexOf('approval.decided') < types.indexOf('task.completed'))
    const again = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'demo.restart',
      args: { namespace: 'shop', name: 'checkout-api' },
      taskId,
      approvalId,
    }, { 'x-internal-token': 'test-token' })
    assert.equal(again.status, 409)
    assert.equal(pod?.restarts, 15)
  } finally {
    await ctx.close()
  }
})

test('DSH 任务从创建到审批续跑走同一条链', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/agent/tasks', {
      prompt: '请重启 checkout-api',
      title: 'DSH 重启',
      sessionId: 'dsh-session-1',
    }, { 'x-internal-token': 'test-token' })
    assert.equal(created.status, 201)
    const taskId = created.body.task.id as string
    assert.equal(created.body.task.origin, 'dsh')
    assert.equal(created.body.task.status, 'running')

    const read = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'demo.list_pods',
      args: { namespace: 'shop' },
      taskId,
    }, { 'x-internal-token': 'test-token' })
    assert.equal(read.body.status, 'ok')

    const mutate = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'demo.restart',
      args: { namespace: 'shop', name: 'checkout-api' },
      taskId,
    }, { 'x-internal-token': 'test-token' })
    assert.equal(mutate.body.status, 'awaiting_approval')
    const approvalId = mutate.body.approvalId as string
    assert.equal((await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}`)).body.task.status, 'awaiting_approval')
    assert.equal((await api(ctx.base, 'alice', 'POST', `/api/agent/tasks/${taskId}/finish`, {
      status: 'succeeded',
      result: '太早结束',
    }, { 'x-internal-token': 'test-token' })).status, 409)

    assert.equal((await api(ctx.base, 'alice', 'POST', `/api/approvals/${approvalId}`, { decision: 'approved' })).status, 403)
    assert.equal((await api(ctx.base, 'bob', 'POST', `/api/approvals/${approvalId}`, {
      decision: 'approved',
      comment: '窗口内',
    })).status, 200)

    // DSH 没有本地 runner；审批通过后平台自动执行，任务不再是待审批。
    assert.equal(ctx.world.pods.find((pod) => pod.workload === 'checkout-api')?.restarts, 15)
    assert.equal((await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}`)).body.task.status, 'running')
    const approval = (await api(ctx.base, 'bob', 'GET', '/api/approvals?status=approved')).body.approvals
      .find((item: { id: string }) => item.id === approvalId)
    assert.equal(approval.consumed, true)
    const eventsAfter = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}/events`)).body.events
    assert.ok(eventsAfter.some((event: { type: string }) => event.type === 'tool.result'))
    const detail = await api(ctx.base, 'bob', 'GET', `/api/approvals/${approvalId}`)
    assert.equal(detail.body.execution.status, 'succeeded')
    assert.ok(detail.body.execution.result)
    assert.equal(typeof detail.body.execution.auditId, 'string')

    const resumed = await api(ctx.base, 'alice', 'POST', `/api/approvals/${approvalId}/resume`, undefined, {
      'x-internal-token': 'test-token',
    })
    assert.equal(resumed.status, 409, '自动执行后审批不能再消费一次')

    const finished = await api(ctx.base, 'alice', 'POST', `/api/agent/tasks/${taskId}/finish`, {
      status: 'succeeded',
      result: '已重启 checkout-api',
    }, { 'x-internal-token': 'test-token' })
    assert.equal(finished.status, 200)
    assert.equal(finished.body.task.status, 'succeeded')
    assert.equal(finished.body.task.result, '已重启 checkout-api')

    const types = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}/events`)).body.events.map(
      (event: { type: string }) => event.type,
    )
    assert.ok(types.includes('tool.called'))
    assert.ok(types.includes('approval.required'))
    assert.ok(types.includes('approval.decided'))
    assert.ok(types.includes('task.completed'))
    const audit = await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}/audit`)
    assert.ok(audit.body.audit.some((item: { approvalId?: string; decision: string }) => item.approvalId === approvalId && item.decision === 'approved'))

    const again = await api(ctx.base, 'alice', 'POST', `/api/approvals/${approvalId}/resume`, undefined, {
      'x-internal-token': 'test-token',
    })
    assert.equal(again.status, 409)
  } finally {
    await ctx.close()
  }
})

test('审批详情支持 waitMs 等待结论和执行结果', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/agent/tasks', {
      prompt: '请重启 checkout-api',
      sessionId: 'dsh-session-wait',
    }, { 'x-internal-token': 'test-token' })
    const taskId = created.body.task.id as string
    const mutate = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'demo.restart',
      args: { namespace: 'shop', name: 'checkout-api' },
      taskId,
    }, { 'x-internal-token': 'test-token' })
    const approvalId = mutate.body.approvalId as string

    assert.equal((await api(ctx.base, 'alice', 'GET', `/api/approvals/${approvalId}?waitMs=-1`)).status, 400)
    assert.equal((await api(ctx.base, 'alice', 'GET', `/api/approvals/${approvalId}?waitMs=abc`)).status, 400)

    const started = Date.now()
    const pending = await api(ctx.base, 'alice', 'GET', `/api/approvals/${approvalId}?waitMs=200`)
    assert.ok(Date.now() - started >= 150, 'waitMs 应该阻塞到超时')
    assert.equal(pending.body.timedOut, true)
    assert.equal(pending.body.approval.status, 'pending')
    assert.equal(pending.body.execution.status, 'pending')

    assert.equal((await api(ctx.base, 'bob', 'POST', `/api/approvals/${approvalId}`, {
      decision: 'approved',
    })).status, 200)

    // 审批和执行都已完成时立即返回，不再等待。
    const startedDone = Date.now()
    const done = await api(ctx.base, 'alice', 'GET', `/api/approvals/${approvalId}?waitMs=5000`)
    assert.ok(Date.now() - startedDone < 4000)
    assert.equal(done.body.timedOut, undefined)
    assert.equal(done.body.execution.status, 'succeeded')
    assert.ok(done.body.execution.result)
  } finally {
    await ctx.close()
  }
})

test('DSH 审批被拒绝后任务标失败且不改集群', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/agent/tasks', {
      prompt: '请重启 checkout-api',
      sessionId: 'dsh-session-reject',
    }, { 'x-internal-token': 'test-token' })
    const taskId = created.body.task.id as string
    const mutate = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', {
      tool: 'demo.restart',
      args: { namespace: 'shop', name: 'checkout-api' },
      taskId,
    }, { 'x-internal-token': 'test-token' })
    assert.equal(mutate.body.status, 'awaiting_approval')
    const approvalId = mutate.body.approvalId as string

    assert.equal((await api(ctx.base, 'dana', 'POST', `/api/approvals/${approvalId}`, {
      decision: 'rejected',
      comment: '不在窗口内',
    })).status, 200)

    const task = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}`)).body.task
    assert.equal(task.status, 'failed')
    assert.equal(task.error, '审批被拒绝')
    assert.equal(ctx.world.pods.find((pod) => pod.workload === 'checkout-api')?.restarts, 14)
    const types = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}/events`)).body.events.map(
      (event: { type: string }) => event.type,
    )
    assert.ok(types.includes('approval.decided'))
    assert.ok(types.includes('task.failed'))
    const detail = await api(ctx.base, 'alice', 'GET', `/api/approvals/${approvalId}`)
    assert.equal(detail.body.execution.status, 'rejected')
    assert.equal(detail.body.execution.error, '不在窗口内')
  } finally {
    await ctx.close()
  }
})

test('拒绝和取消都不会改集群', async () => {
  const rejected = await boot()
  try {
    const created = await api(rejected.base, 'alice', 'POST', '/api/tasks', { prompt: 'restart checkout-api' })
    const taskId = created.body.task.id as string
    await rejected.platform.waitUntil(taskId, (item) => item.status === 'awaiting_approval')
    const approvalId = (await api(rejected.base, 'dana', 'GET', '/api/approvals?status=pending')).body.approvals[0].id as string
    assert.equal((await api(rejected.base, 'dana', 'POST', `/api/approvals/${approvalId}`, { decision: 'rejected' })).status, 200)
    const task = await rejected.platform.waitUntil(taskId, (item) => item.status === 'failed')
    assert.equal(task.error, '审批被拒绝')
    assert.equal(rejected.world.pods.find((pod) => pod.workload === 'checkout-api')?.restarts, 14)
  } finally {
    await rejected.close()
  }

  const cancelled = await boot()
  try {
    const created = await api(cancelled.base, 'alice', 'POST', '/api/tasks', { prompt: '请重启 checkout-api' })
    const taskId = created.body.task.id as string
    await cancelled.platform.waitUntil(taskId, (item) => item.status === 'awaiting_approval')
    const pendingBefore = await api(cancelled.base, 'bob', 'GET', '/api/approvals?status=pending')
    assert.equal(pendingBefore.body.approvals.length, 1)
    assert.equal((await api(cancelled.base, 'carol', 'POST', `/api/tasks/${taskId}/cancel`, { force: true })).status, 403)
    // 有挂起审批时必须显式 force，避免 Agent 在等审批时误取消。
    const refused = await api(cancelled.base, 'bob', 'POST', `/api/tasks/${taskId}/cancel`)
    assert.equal(refused.status, 409)
    assert.match(refused.body.error.message, /待审批/)
    assert.equal((await api(cancelled.base, 'bob', 'GET', '/api/approvals?status=pending')).body.approvals.length, 1)
    assert.equal(
      (await api(cancelled.base, 'bob', 'POST', `/api/tasks/${taskId}/cancel`, { force: true })).body.task.status,
      'cancelled',
    )
    const task = await cancelled.platform.waitUntil(taskId, (item: Task) => item.status === 'cancelled')
    assert.equal(task.status, 'cancelled')
    assert.equal(cancelled.world.pods.find((pod) => pod.workload === 'checkout-api')?.restarts, 14)
    assert.equal((await api(cancelled.base, 'bob', 'GET', '/api/approvals?status=pending')).body.approvals.length, 0)
    const voided = await api(cancelled.base, 'bob', 'GET', '/api/approvals?status=rejected')
    assert.equal(voided.body.approvals[0]?.comment, '任务已取消，审批作废')
  } finally {
    await cancelled.close()
  }
})

test('身份、知识和工具权限', async () => {
  const ctx = await boot()
  try {
    assert.equal((await api(ctx.base, 'carol', 'POST', '/api/tasks', { prompt: '排查 pod' })).status, 403)
    assert.equal((await api(ctx.base, 'nobody', 'GET', '/api/tasks')).status, 401)
    const aliceHits = await api(ctx.base, 'alice', 'POST', '/api/knowledge/search', { query: 'CHG-88', top_k: 5 })
    assert.equal(aliceHits.body.hits.length, 0)
    const bobHits = await api(ctx.base, 'bob', 'POST', '/api/knowledge/search', { query: 'CHG-88', top_k: 5 })
    assert.equal(bobHits.body.hits[0].source, 'wiki/changes/CHG-88.md')
    assert.equal((await api(ctx.base, 'alice', 'POST', '/api/knowledge/documents', { doc_id: 'secret-change' })).status, 404)
    const doc = await api(ctx.base, 'bob', 'POST', '/api/knowledge/documents', { doc_id: 'secret-change' })
    assert.match(doc.body.document.content, /CHG-88/)
    const missing = await api(ctx.base, 'alice', 'POST', '/api/tool-calls', { tool: 'demo.list_pods', args: { namespace: 'shop' } })
    assert.equal(missing.status, 401)
    const denied = await api(ctx.base, 'carol', 'POST', '/api/tool-calls', { tool: 'demo.list_pods', args: { namespace: 'shop' } }, { 'x-internal-token': 'test-token' })
    assert.equal(denied.body.status, 'denied')
  } finally {
    await ctx.close()
  }
})

test('控制台页面提供任务、审批和知识入口', async () => {
  const ctx = await boot()
  try {
    const page = await fetch(`${ctx.base}/`)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /提交任务/)
    assert.match(html, /审批/)
    assert.match(html, /检索知识库/)
    assert.match(html, /标题（可选）/)
    assert.match(html, /提交人/)
    assert.match(html, /条数/)
    assert.match(html, /资产/)
    assert.match(html, /文档/)
    const actors = await fetch(`${ctx.base}/api/actors`)
    const body = await actors.json() as { actors: Array<{ id: string }> }
    assert.ok(body.actors.some((person) => person.id === 'bob'))
    const favicon = await fetch(`${ctx.base}/favicon.png`)
    assert.equal(favicon.status, 200)
    assert.equal(favicon.headers.get('content-type'), 'image/png')
    assert.ok((await favicon.arrayBuffer()).byteLength > 200)
    assert.match(html, /rel="icon"/)
    const touchIcon = await fetch(`${ctx.base}/apple-touch-icon.png`)
    assert.equal(touchIcon.status, 200)
    assert.equal(touchIcon.headers.get('content-type'), 'image/png')
    const script = await fetch(`${ctx.base}/app.js`)
    assert.equal(script.status, 200)
    const js = await script.text()
    assert.match(js, /ownerId/)
    assert.match(js, /top_k/)
    assert.match(js, /data-open-approval/)
    assert.match(js, /\/api\/assets/)
    assert.match(js, /\/api\/knowledge\/docs/)
    // 通知里的审批深链和未登录回跳。
    assert.ok(js.includes('#/approvals'))
    assert.match(js, /login\?next=/)
    const loginScript = await fetch(`${ctx.base}/login.js`)
    assert.equal(loginScript.status, 200)
    assert.match(await loginScript.text(), /nextTarget/)
  } finally {
    await ctx.close()
  }
})

test('静态资源按 Accept-Encoding 压缩，ETag 按编码区分且支持 304', async () => {
  const ctx = await boot()
  try {
    const raw = (headers: Record<string, string>) =>
      new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = httpRequest(new URL('/app.js', ctx.base), { headers }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
        })
        req.on('error', reject)
        req.end()
      })
    const identity = await raw({ 'accept-encoding': 'identity' })
    const gz = await raw({ 'accept-encoding': 'gzip' })
    const br = await raw({ 'accept-encoding': 'br' })
    assert.equal(identity.headers['content-encoding'], undefined)
    assert.equal(gz.headers['content-encoding'], 'gzip')
    assert.equal(br.headers['content-encoding'], 'br')
    assert.equal(gz.headers.vary, 'Accept-Encoding')
    assert.deepEqual(gunzipSync(gz.body), identity.body)
    assert.deepEqual(brotliDecompressSync(br.body), identity.body)
    assert.ok(gz.body.length < identity.body.length)
    assert.ok(br.body.length < gz.body.length)
    assert.notEqual(gz.headers.etag, identity.headers.etag)
    const again = await raw({ 'accept-encoding': 'gzip', 'if-none-match': gz.headers.etag ?? '' })
    assert.equal(again.status, 304)
    // q=0 表示明确拒绝该编码，退回未压缩。
    const refused = await raw({ 'accept-encoding': 'gzip;q=0, identity' })
    assert.equal(refused.headers['content-encoding'], undefined)
  } finally {
    await ctx.close()
  }
})

test('工具集可以热替换，旧工具立即失效', async () => {
  const store = new MemoryStore()
  const actors: Actor[] = [{ id: 'alice', name: 'Alice', roles: ['operator'] }]
  const makeTool = (name: string) => ({
    name,
    description: name,
    risk: 'read' as const,
    parameters: { type: 'object' },
    async execute() {
      return name
    },
  })
  const broker = new ToolBroker([makeTool('old.tool')], store, actors)
  try {
    assert.equal((await broker.execute({
      actorId: 'alice',
      ownerId: 'alice',
      taskId: 'adhoc:alice',
      tool: 'old.tool',
      args: {},
    })).status, 'ok')
    broker.replaceTools([makeTool('new.tool')])
    assert.equal((await broker.execute({
      actorId: 'alice',
      ownerId: 'alice',
      taskId: 'adhoc:alice',
      tool: 'old.tool',
      args: {},
    })).status, 'denied')
    assert.equal((await broker.execute({
      actorId: 'alice',
      ownerId: 'alice',
      taskId: 'adhoc:alice',
      tool: 'new.tool',
      args: {},
    })).status, 'ok')
  } finally {
    await store.close()
  }
})

test('启动时回收中断的网页任务，外部 Agent 任务不动', async () => {
  const ctx = await boot()
  try {
    const now = new Date().toISOString()
    const makeTask = (id: string, origin: 'web' | 'dsh' | 'api', status: Task['status']): Task => ({
      id,
      sessionId: `local:${id}`,
      ownerId: 'alice',
      title: id,
      prompt: id,
      skill: 'monitoring-analysis',
      status,
      origin,
      createdAt: now,
      updatedAt: now,
    })
    await ctx.store.saveTask(makeTask('task_web', 'web', 'running'))
    await ctx.store.saveTask(makeTask('task_dsh', 'dsh', 'running'))
    await ctx.store.saveTask(makeTask('task_api', 'api', 'running'))
    await ctx.store.saveTask(makeTask('task_done', 'web', 'succeeded'))
    const approval: Approval = {
      id: 'apr_web',
      taskId: 'task_web',
      ownerId: 'alice',
      tool: 'demo.restart',
      args: {},
      argsHash: '{}',
      status: 'pending',
      requestedBy: 'alice',
      requestedAt: now,
      consumed: false,
    }
    await ctx.store.saveApproval(approval)
    assert.equal(await ctx.platform.recoverInterruptedTasks(), 1)
    const web = await ctx.store.getTask('task_web')
    assert.equal(web?.status, 'failed')
    assert.match(web?.error ?? '', /平台重启/)
    assert.equal((await ctx.store.getTask('task_dsh'))?.status, 'running')
    assert.equal((await ctx.store.getTask('task_api'))?.status, 'running')
    assert.equal((await ctx.store.getTask('task_done'))?.status, 'succeeded')
    const decided = await ctx.store.getApproval('apr_web')
    assert.equal(decided?.status, 'rejected')
    assert.equal(decided?.decidedBy, 'system')
    assert.ok((await ctx.store.eventsFor('task_web')).some((event) => event.type === 'task.failed'))
  } finally {
    await ctx.close()
  }
})

test('多实例启动回收只处理本实例执行的 web 任务', async () => {
  const ctx = await boot({ instanceId: 'pod-a' })
  try {
    const now = new Date().toISOString()
    const makeTask = (id: string, runnerId?: string): Task => ({
      id,
      sessionId: `local:${id}`,
      ownerId: 'alice',
      title: id,
      prompt: id,
      skill: 'monitoring-analysis',
      status: 'running',
      origin: 'web',
      ...(runnerId ? { runnerId } : {}),
      createdAt: now,
      updatedAt: now,
    })
    await ctx.store.saveTask(makeTask('task_own', 'pod-a'))
    await ctx.store.saveTask(makeTask('task_other', 'pod-b'))
    await ctx.store.saveTask(makeTask('task_legacy'))
    assert.equal(await ctx.platform.recoverInterruptedTasks(), 1)
    assert.equal((await ctx.store.getTask('task_own'))?.status, 'failed')
    assert.equal((await ctx.store.getTask('task_other'))?.status, 'running')
    // 未标记 runnerId 的历史任务属于单实例模式，多实例启动不能猜归属。
    assert.equal((await ctx.store.getTask('task_legacy'))?.status, 'running')
  } finally {
    await ctx.close()
  }
})

test('外部任务长时间没有活动时兜底收尾，挂起审批和网页任务不动', async () => {
  const ctx = await boot()
  try {
    const now = new Date('2026-11-24T03:00:00.000Z')
    const staleAt = new Date(now.getTime() - 10 * 60_000).toISOString()
    const makeTask = (id: string, origin: 'web' | 'dsh' | 'api', status: Task['status'], updatedAt: string): Task => ({
      id,
      sessionId: `local:${id}`,
      ownerId: 'alice',
      title: id,
      prompt: id,
      skill: 'monitoring-analysis',
      status,
      origin,
      createdAt: updatedAt,
      updatedAt,
    })
    await ctx.store.saveTask(makeTask('task_dsh_stale', 'dsh', 'running', staleAt))
    await ctx.store.saveTask(makeTask('task_api_stale', 'api', 'running', staleAt))
    await ctx.store.saveTask(makeTask('task_dsh_fresh', 'dsh', 'running', now.toISOString()))
    await ctx.store.saveTask(makeTask('task_web_stale', 'web', 'running', staleAt))
    await ctx.store.saveTask(makeTask('task_dsh_waiting', 'dsh', 'awaiting_approval', staleAt))
    await ctx.store.saveTask(makeTask('task_dsh_approved', 'dsh', 'running', staleAt))
    const approval: Approval = {
      id: 'apr_pending',
      taskId: 'task_dsh_approved',
      ownerId: 'alice',
      tool: 'demo.restart',
      args: {},
      argsHash: '{}',
      status: 'pending',
      requestedBy: 'alice',
      requestedAt: staleAt,
      consumed: false,
    }
    await ctx.store.saveApproval(approval)
    assert.equal(await ctx.platform.reapStaleExternalTasks(now, 240_000), 2)
    const dsh = await ctx.store.getTask('task_dsh_stale')
    assert.equal(dsh?.status, 'succeeded')
    assert.match(dsh?.result ?? '', /平台自动结束/)
    assert.ok((await ctx.store.eventsFor('task_dsh_stale')).some((event) => event.type === 'task.completed'))
    assert.equal((await ctx.store.getTask('task_api_stale'))?.status, 'succeeded')
    assert.equal((await ctx.store.getTask('task_dsh_fresh'))?.status, 'running')
    assert.equal((await ctx.store.getTask('task_web_stale'))?.status, 'running')
    assert.equal((await ctx.store.getTask('task_dsh_waiting'))?.status, 'awaiting_approval')
    assert.equal((await ctx.store.getTask('task_dsh_approved'))?.status, 'running')
    // 已收尾的任务是终态，下一轮不会重复计数。
    assert.equal(await ctx.platform.reapStaleExternalTasks(now, 240_000), 0)
  } finally {
    await ctx.close()
  }
})

test('任务分页 total 在可见性过滤后统计，offset 越界返回空页', async () => {
  const ctx = await boot()
  try {
    for (let index = 0; index < 3; index += 1) {
      await ctx.store.saveTask({
        id: `task_page_${index}`,
        sessionId: `local:${index}`,
        ownerId: 'alice',
        title: `page-${index}`,
        prompt: '排查',
        skill: 'monitoring-analysis',
        status: 'succeeded',
        origin: 'web',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      })
    }
    const page = await api(ctx.base, 'alice', 'GET', '/api/tasks?limit=2&offset=2')
    assert.equal(page.body.total, 3)
    assert.equal(page.body.tasks.length, 1)
    const beyond = await api(ctx.base, 'alice', 'GET', '/api/tasks?limit=2&offset=10')
    assert.equal(beyond.body.total, 3)
    assert.deepEqual(beyond.body.tasks, [])
    const carol = await api(ctx.base, 'carol', 'GET', '/api/tasks?limit=2')
    assert.equal(carol.body.total, 0)
  } finally {
    await ctx.close()
  }
})

test('任务搜索覆盖 ID、标题、内容、技能、提交人，多词 AND，越权结果不出现', async () => {
  const ctx = await boot()
  try {
    const at = new Date(Date.UTC(2026, 0, 2, 0, 0)).toISOString()
    const common = {
      sessionId: 'local:search',
      skill: 'k8s-troubleshooting',
      status: 'succeeded' as const,
      origin: 'web' as const,
      createdAt: at,
      updatedAt: at,
    }
    await ctx.store.saveTask({
      ...common,
      id: 'task_search_alpha',
      ownerId: 'alice',
      title: 'checkout-api 502 排查',
      prompt: '排查 shop 命名空间的 checkout-api 502',
      provider: 'qwen',
      model: 'qwen3-max',
    })
    await ctx.store.saveTask({
      ...common,
      id: 'task_search_beta',
      ownerId: 'bob',
      title: '节点磁盘告警',
      prompt: '排查 node-17 磁盘写满',
      skill: 'monitoring-analysis',
    })

    const byId = await api(ctx.base, 'alice', 'GET', '/api/tasks?q=task_search_alpha')
    assert.equal(byId.body.total, 1)
    assert.deepEqual(byId.body.tasks.map((task: Task) => task.id), ['task_search_alpha'])

    // 多词是 AND：两个词必须同时命中（可以落在不同字段），大小写不敏感。
    const and = await api(ctx.base, 'alice', 'GET', '/api/tasks?q=CHECKOUT%20502')
    assert.equal(and.body.total, 1)
    const wrongAnd = await api(ctx.base, 'alice', 'GET', '/api/tasks?q=checkout%20Node-17')
    assert.equal(wrongAnd.body.total, 0)

    // prompt、skill、provider 都能搜；可见性仍然生效：alice 搜不到 bob 的任务。
    assert.equal((await api(ctx.base, 'alice', 'GET', '/api/tasks?q=shop')).body.total, 1)
    assert.equal((await api(ctx.base, 'alice', 'GET', '/api/tasks?q=monitoring-analysis')).body.total, 0)
    assert.equal((await api(ctx.base, 'root', 'GET', '/api/tasks?q=monitoring-analysis')).body.total, 1)
    assert.equal((await api(ctx.base, 'root', 'GET', '/api/tasks?q=qwen3-max')).body.total, 1)
    assert.equal((await api(ctx.base, 'root', 'GET', '/api/tasks?q=bob')).body.total, 1)

    // 状态筛选和搜索叠加。
    const combined = await api(ctx.base, 'root', 'GET', '/api/tasks?q=node&status=failed')
    assert.equal(combined.body.total, 0)

    // 空白 q 等于不搜索，超长 q 直接 400。
    assert.equal((await api(ctx.base, 'root', 'GET', '/api/tasks?q=%20%20')).body.total, 2)
    const tooLong = await api(ctx.base, 'root', 'GET', `/api/tasks?q=${'a'.repeat(201)}`)
    assert.equal(tooLong.status, 400)
  } finally {
    await ctx.close()
  }
})

test('compose 启动时自动回收中断任务', async () => {
  const store = new MemoryStore()
  const now = new Date().toISOString()
  await store.saveTask({
    id: 'task_stale',
    sessionId: 'local:task_stale',
    ownerId: 'alice',
    title: 'stale',
    prompt: 'stale',
    skill: 'monitoring-analysis',
    status: 'running',
    origin: 'web',
    createdAt: now,
    updatedAt: now,
  })
  try {
    await compose('config/platform.json', { store, mcpServers: [] })
    const task = await store.getTask('task_stale')
    assert.equal(task?.status, 'failed')
    assert.match(task?.error ?? '', /平台重启/)
  } finally {
    await store.close()
  }
})

test('队列模式任务落库后由 worker 原子领取执行，并保留 provider/model', async () => {
  const ctx = await boot({ taskQueue: true, taskQueuePollMs: 100 })
  try {
    const task = await ctx.platform.createTask('alice', {
      prompt: '排查 checkout-api CrashLoopBackOff',
      provider: 'p1',
      model: 'm1',
    })
    const stored = await ctx.store.getTask(task.id)
    assert.equal(stored?.provider, 'p1')
    assert.equal(stored?.model, 'm1')
    const done = await ctx.platform.waitUntil(task.id, (item) => item.status === 'succeeded', 5000)
    assert.match(done.result ?? '', /checkout-api/)
    assert.equal((await ctx.store.getTask(task.id))?.runnerId, 'local')
  } finally {
    await ctx.platform.stopTaskWorkers()
    await ctx.close()
  }
})

test('队列模式启动回收保留 queued 任务，worker 会继续执行', async () => {
  const ctx = await boot({ taskQueue: true, taskQueuePollMs: 100 })
  try {
    const now = new Date().toISOString()
    await ctx.store.saveTask({
      id: 'task_queued_restart',
      sessionId: 'local:task_queued_restart',
      ownerId: 'alice',
      title: 'queued restart',
      prompt: '排查 checkout-api CrashLoopBackOff',
      skill: 'k8s-troubleshooting',
      status: 'queued',
      origin: 'web',
      createdAt: now,
      updatedAt: now,
    })
    assert.equal(await ctx.platform.recoverInterruptedTasks(), 0)
    assert.equal((await ctx.store.getTask('task_queued_restart'))?.status, 'queued')
    ctx.platform.startTaskWorkers()
    const done = await ctx.platform.waitUntil(
      'task_queued_restart',
      (item) => item.status === 'succeeded',
      5000,
    )
    assert.equal(done.status, 'succeeded')
  } finally {
    await ctx.platform.stopTaskWorkers()
    await ctx.close()
  }
})

test('队列模式下等待审批的任务不占 worker 并发', async () => {
  const model: ChatModel = {
    async complete(input) {
      const prompt = input.messages
        .filter((message) => message.role === 'user')
        .map((message) => String(message.content ?? ''))
        .join('\n')
      if (prompt.includes('需要审批的重启')) {
        const done = input.messages.some((message) => message.role === 'tool')
        if (!done) {
          return {
            content: '',
            toolCalls: [{
              id: 'call_restart',
              type: 'function',
              function: { name: 'demo_restart', arguments: '{"namespace":"shop","name":"checkout-api"}' },
            }],
          }
        }
        return { content: '重启完成', toolCalls: [] }
      }
      return { content: '只读完成', toolCalls: [] }
    },
  }
  // 并发设为 1：如果等审批的任务占着额度，后一个只读任务会一直排队到超时。
  const ctx = await boot({ model, taskQueue: true, taskQueuePollMs: 100, taskWorkerConcurrency: 1 })
  try {
    const blocked = await ctx.platform.createTask('alice', { prompt: '需要审批的重启' })
    await ctx.platform.waitUntil(blocked.id, (item) => item.status === 'awaiting_approval', 5000)
    const passthrough = await ctx.platform.createTask('alice', { prompt: '只读检查' })
    await ctx.platform.waitUntil(passthrough.id, (item) => item.status === 'succeeded', 5000)

    const pending = (await api(ctx.base, 'alice', 'GET', '/api/approvals?status=pending')).body.approvals
    const approvalId = pending.find((item: { taskId: string }) => item.taskId === blocked.id).id as string
    assert.equal((await api(ctx.base, 'bob', 'POST', `/api/approvals/${approvalId}`, {
      decision: 'approved',
    })).status, 200)
    await ctx.platform.waitUntil(blocked.id, (item) => item.status === 'succeeded', 5000)
  } finally {
    await ctx.platform.stopTaskWorkers()
    await ctx.close()
  }
})

test('demo 配置能检索本地知识库', async () => {
  const running = await compose('config/platform.json', { store: new MemoryStore(), mcpServers: [] })
  const hits = await running.platform.searchKnowledge('alice', 'CrashLoop', 3)
  assert.ok(hits.some((hit) => hit.source === 'wiki/runbooks/checkout.md'))
  const task = await running.platform.createTask('alice', { prompt: 'CPU 故障，payments 限流' })
  assert.equal(task.skill, 'monitoring-analysis')
  await running.platform.waitUntil(task.id, (item) => item.status === 'succeeded')
})

/** 最小可用的 Streamable HTTP MCP mock，只实现 initialize / tools/list / tools/call。 */
async function startMcpMock(options: { requireAuth?: string } = {}): Promise<{
  url: string
  setFail: (value: boolean) => void
  setTools: (tools: Array<{ name: string; description?: string }>) => void
  seenAuth: Array<string | undefined>
  close: () => Promise<void>
}> {
  let failing = false
  let listedTools = [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }]
  const seenAuth: Array<string | undefined> = []
  const server = createNodeServer((req, res) => {
    seenAuth.push(req.headers.authorization)
    if (options.requireAuth && req.headers.authorization !== options.requireAuth) {
      res.statusCode = 401
      res.end('unauthorized')
      return
    }
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      if (failing) {
        res.statusCode = 503
        res.end('upstream down')
        return
      }
      let message: { method?: string; id?: unknown } = {}
      try {
        message = JSON.parse(raw || '{}') as { method?: string; id?: unknown }
      } catch {
        // 空请求体按通知处理。
      }
      if (message.method === 'notifications/initialized') {
        res.statusCode = 202
        res.end()
        return
      }
      let result: unknown = {}
      if (message.method === 'initialize') {
        result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '0' } }
      } else if (message.method === 'tools/list') {
        result = { tools: listedTools }
      } else if (message.method === 'tools/call') {
        result = { content: [{ type: 'text', text: 'ok' }] }
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock 没有端口')
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    setFail: (value: boolean) => {
      failing = value
    },
    setTools: (tools) => {
      listedTools = tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? tool.name,
        inputSchema: { type: 'object' },
      }))
    },
    seenAuth,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('任务可见性按角色收口：owner、审批相关、admin', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '排查 checkout-api CrashLoopBackOff' })
    const taskId = created.body.task.id as string
    await ctx.platform.waitUntil(taskId, (item) => item.status === 'succeeded')

    const alice = await api(ctx.base, 'alice', 'GET', '/api/tasks')
    assert.ok(alice.body.tasks.some((task: Task) => task.id === taskId))
    assert.equal((await api(ctx.base, 'alice', 'GET', `/api/tasks/${taskId}`)).status, 200)

    const carol = await api(ctx.base, 'carol', 'GET', '/api/tasks')
    assert.equal(carol.body.tasks.length, 0)
    assert.equal((await api(ctx.base, 'carol', 'GET', `/api/tasks/${taskId}`)).status, 404)

    const bob = await api(ctx.base, 'bob', 'GET', '/api/tasks')
    assert.equal(bob.body.tasks.some((task: Task) => task.id === taskId), false)

    const root = await api(ctx.base, 'root', 'GET', '/api/tasks')
    assert.ok(root.body.tasks.some((task: Task) => task.id === taskId))
    assert.equal((await api(ctx.base, 'root', 'GET', `/api/tasks/${taskId}`)).status, 200)

    // 审计员全局只读：能看所有任务和审计，不能提交、执行或审批。
    const eve = await api(ctx.base, 'eve', 'GET', '/api/tasks')
    assert.ok(eve.body.tasks.some((task: Task) => task.id === taskId))
    assert.equal((await api(ctx.base, 'eve', 'GET', `/api/tasks/${taskId}`)).status, 200)
    assert.equal((await api(ctx.base, 'eve', 'GET', `/api/tasks/${taskId}/audit`)).status, 200)
    assert.equal((await api(ctx.base, 'eve', 'POST', '/api/tasks', { prompt: '审计员不能提交' })).status, 403)
    const eveTool = await api(ctx.base, 'eve', 'POST', '/api/tool-calls', { tool: 'demo.list_pods', args: {} }, { 'x-internal-token': 'test-token' })
    assert.equal(eveTool.body.status, 'denied')

    const adminTask = await api(ctx.base, 'root', 'POST', '/api/tasks', { prompt: '排查 checkout-api CrashLoopBackOff' })
    assert.equal(adminTask.status, 201)
  } finally {
    await ctx.close()
  }
})

test('总览按当前身份汇总任务、审批和能力状态', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '请重启 checkout-api' })
    const taskId = created.body.task.id as string
    await ctx.platform.waitUntil(taskId, (item) => item.status === 'awaiting_approval')

    const alice = await api(ctx.base, 'alice', 'GET', '/api/overview')
    assert.equal(alice.status, 200)
    assert.ok(alice.body.tasks.total >= 1)
    assert.ok((alice.body.tasks.byStatus.awaiting_approval ?? 0) >= 1)
    assert.ok(alice.body.tasks.recent.some((task: Task) => task.id === taskId))
    assert.ok(alice.body.approvals.pending >= 1)
    assert.ok(alice.body.approvals.recent.some((approval: Approval) => approval.taskId === taskId))
    assert.equal(typeof alice.body.knowledge.documents, 'number')
    assert.equal(alice.body.mcp.servers, 0)
    assert.ok(alice.body.tools.mutate >= 1)
    assert.equal(typeof alice.body.assets.total, 'number')

    const bob = await api(ctx.base, 'bob', 'GET', '/api/overview')
    assert.ok(bob.body.tasks.total >= 1)
    assert.ok(bob.body.approvals.pending >= 1)

    // viewer 只看自己的：既看不到 Alice 的任务数，也看不到知识管理和 MCP 统计。
    const carol = await api(ctx.base, 'carol', 'GET', '/api/overview')
    assert.equal(carol.body.tasks.total, 0)
    assert.equal(carol.body.approvals.pending, 0)
    assert.equal(carol.body.knowledge, null)
    assert.equal(carol.body.mcp, null)
  } finally {
    await ctx.close()
  }
})

test('总览汇总资产连接状态并列出有问题的机器', async () => {
  const ctx = await boot()
  try {
    const fingerprint = `SHA256:${Buffer.alloc(32, 1).toString('base64').replace(/=+$/, '')}`
    await ctx.assets.upsert({
      name: 'web01', ip: '10.0.1.11', sshUser: 'root', sshPassword: 'x', sshHostKeyFingerprint: fingerprint,
    })
    await ctx.assets.upsert({
      name: 'db01', ip: '10.0.1.12', sshUser: 'root', sshPassword: 'x', sshHostKeyFingerprint: fingerprint,
    })
    // 缺指纹：不发起探测，直接标缺配置。
    await ctx.assets.upsert({ name: 'cache01', ip: '10.0.1.13', sshUser: 'root', sshPassword: 'x' })
    // 配置齐全但还没探测过：计入待检测。
    await ctx.assets.upsert({
      name: 'ops01', ip: '10.0.1.14', sshUser: 'root', sshPassword: 'x', sshHostKeyFingerprint: fingerprint,
    })

    ctx.assetProbes.set('web01', {
      name: 'web01', status: 'down', checkedAt: '2026-01-01T00:00:00.000Z',
      target: 'root@10.0.1.11:22', error: 'connect ECONNREFUSED 10.0.1.11:22',
    })
    ctx.assetProbes.set('db01', {
      name: 'db01', status: 'up', checkedAt: '2026-01-01T00:00:00.000Z', target: 'root@10.0.1.12:22', latencyMs: 12,
    })

    const alice = await api(ctx.base, 'alice', 'GET', '/api/overview')
    assert.equal(alice.status, 200)
    const assets = alice.body.assets
    // 空存储会带两个演示资产（checkout-api / payments-api），它们都缺 SSH 配置。
    assert.equal(assets.total, 6)
    assert.equal(assets.up, 1)
    assert.equal(assets.down, 1)
    assert.equal(assets.blocked, 3)
    assert.equal(assets.unchecked, 1)
    assert.equal(assets.untrusted, 3)
    assert.equal(assets.problemTotal, 4)
    assert.deepEqual(assets.problems.map((item: { name: string; status: string }) => [item.name, item.status]), [
      ['web01', 'down'],
      ['cache01', 'blocked'],
      ['checkout-api', 'blocked'],
      ['payments-api', 'blocked'],
    ])
    assert.match(assets.problems[0].reason, /ECONNREFUSED/)
    assert.match(assets.problems[1].reason, /主机密钥/)
  } finally {
    await ctx.close()
  }
})

test('审批人能看到有审批记录的任务，admin 也不能自批', async () => {
  const ctx = await boot()
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '请重启 checkout-api' })
    const taskId = created.body.task.id as string
    await ctx.platform.waitUntil(taskId, (item) => item.status === 'awaiting_approval')

    const bob = await api(ctx.base, 'bob', 'GET', '/api/tasks')
    assert.ok(bob.body.tasks.some((task: Task) => task.id === taskId))
    const carol = await api(ctx.base, 'carol', 'GET', '/api/tasks')
    assert.equal(carol.body.tasks.some((task: Task) => task.id === taskId), false)

    const pending = await api(ctx.base, 'bob', 'GET', '/api/approvals?status=pending')
    const approval = pending.body.approvals.find((item: Approval) => item.taskId === taskId)
    assert.ok(approval)
    const evePending = await api(ctx.base, 'eve', 'GET', '/api/approvals?status=pending')
    assert.ok(evePending.body.approvals.some((item: Approval) => item.id === approval.id))
    const eveApprove = await api(ctx.base, 'eve', 'POST', `/api/approvals/${approval.id}`, { decision: 'approved' })
    assert.equal(eveApprove.status, 403)
    const rootApprove = await api(ctx.base, 'root', 'POST', `/api/approvals/${approval.id}`, { decision: 'approved' })
    assert.equal(rootApprove.status, 200)
  } finally {
    await ctx.close()
  }

  const second = await boot()
  try {
    const own = await api(second.base, 'root', 'POST', '/api/tasks', { prompt: '请重启 checkout-api' })
    const ownTaskId = own.body.task.id as string
    await second.platform.waitUntil(ownTaskId, (item) => item.status === 'awaiting_approval')
    const ownPending = await api(second.base, 'root', 'GET', '/api/approvals?status=pending')
    const ownApproval = ownPending.body.approvals.find((item: Approval) => item.taskId === ownTaskId)
    assert.ok(ownApproval)
    const self = await api(second.base, 'root', 'POST', `/api/approvals/${ownApproval.id}`, { decision: 'approved' })
    assert.equal(self.status, 403)
  } finally {
    await second.close()
  }
})

test('显式开启后 admin 可以自批，approver 仍然不行，执行只能一次', async () => {
  const ctx = await boot({ allowAdminSelfApproval: true })
  try {
    assert.equal(ctx.platform.adminSelfApprovalAllowed, true)
    // approver 自己名下的任务即使在开关开启时也不能自批。
    const bobTask = await api(ctx.base, 'bob', 'POST', '/api/tasks', { prompt: '请重启 checkout-api' })
    const bobTaskId = bobTask.body.task.id as string
    await ctx.platform.waitUntil(bobTaskId, (item) => item.status === 'awaiting_approval')
    const bobPending = await api(ctx.base, 'bob', 'GET', '/api/approvals?status=pending')
    const bobApproval = bobPending.body.approvals.find((item: Approval) => item.taskId === bobTaskId)
    assert.ok(bobApproval)
    const bobSelf = await api(ctx.base, 'bob', 'POST', `/api/approvals/${bobApproval.id}`, { decision: 'approved' })
    assert.equal(bobSelf.status, 403)
    const approvedByDana = await api(ctx.base, 'dana', 'POST', `/api/approvals/${bobApproval.id}`, { decision: 'approved' })
    assert.equal(approvedByDana.status, 200)
    await ctx.platform.waitUntil(bobTaskId, (item) => item.status === 'succeeded')

    // admin 自己发起的变更可以自己批，执行一次后审批不能再消费。
    const own = await api(ctx.base, 'root', 'POST', '/api/tasks', { prompt: '请重启 checkout-api' })
    const ownTaskId = own.body.task.id as string
    await ctx.platform.waitUntil(ownTaskId, (item) => item.status === 'awaiting_approval')
    const ownPending = await api(ctx.base, 'root', 'GET', '/api/approvals?status=pending')
    const ownApproval = ownPending.body.approvals.find((item: Approval) => item.taskId === ownTaskId)
    assert.ok(ownApproval)
    const pod = ctx.world.pods.find((item) => item.workload === 'checkout-api')
    const before = pod?.restarts ?? 0
    const self = await api(ctx.base, 'root', 'POST', `/api/approvals/${ownApproval.id}`, { decision: 'approved', comment: '单人值守窗口' })
    assert.equal(self.status, 200)
    await ctx.platform.waitUntil(ownTaskId, (item) => item.status === 'succeeded')
    assert.equal(pod?.restarts, before + 1)
    const events = await api(ctx.base, 'root', 'GET', `/api/tasks/${ownTaskId}/events`)
    const decided = events.body.events.find((event: { type: string; data?: { selfApproved?: boolean } }) => event.type === 'approval.decided')
    assert.equal(decided?.data?.selfApproved, true)
    const again = await api(ctx.base, 'root', 'POST', `/api/tool-calls`, {
      tool: 'demo.restart',
      args: { namespace: 'shop', name: 'checkout-api' },
      taskId: ownTaskId,
      approvalId: ownApproval.id,
    }, { 'x-internal-token': 'test-token' })
    assert.equal(again.status, 409)
    assert.equal(pod?.restarts, before + 1)
  } finally {
    await ctx.close()
  }
})

test('失败的平台任务可以重试，外部任务和未失败任务不行', async () => {
  let failures = 2
  const model: ChatModel = {
    async complete() {
      if (failures > 0) {
        failures -= 1
        throw new Error('模型暂不可用')
      }
      return { content: '重试后排查完成', toolCalls: [] }
    },
  }
  const seen: Array<{ type: string; detail: Record<string, unknown> }> = []
  const ctx = await boot({ model, securityEvent: (type, detail) => seen.push({ type, detail }) })
  try {
    const created = await api(ctx.base, 'alice', 'POST', '/api/tasks', { prompt: '排查 checkout-api CrashLoopBackOff' })
    const failed = await ctx.platform.waitUntil(created.body.task.id, (item) => item.status === 'failed')
    assert.match(failed.error ?? '', /模型暂不可用/)

    // owner 重试仍然失败（第二次模型调用也失败），事件记录操作者和原 owner。
    const firstRetry = await api(ctx.base, 'alice', 'POST', `/api/tasks/${failed.id}/retry`)
    assert.equal(firstRetry.status, 201)
    assert.notEqual(firstRetry.body.task.id, failed.id)
    assert.equal(firstRetry.body.task.origin, 'web')
    assert.equal(firstRetry.body.task.prompt, failed.prompt)
    assert.equal(firstRetry.body.task.skill, failed.skill)
    const secondFailed = await ctx.platform.waitUntil(firstRetry.body.task.id, (item) => item.status === 'failed')
    const firstEvents = (await api(ctx.base, 'alice', 'GET', `/api/tasks/${secondFailed.id}/events`)).body.events
    const firstMarker = firstEvents.find((event: { type: string }) => event.type === 'task.retried')
    assert.equal(firstMarker.data.fromTaskId, failed.id)
    assert.equal(firstMarker.data.actorId, 'alice')
    assert.equal(firstMarker.data.fromOwnerId, 'alice')
    assert.equal(firstMarker.data.fromRejectedApproval, undefined)

    // admin 可以代重试别人的失败任务；新任务归 admin，事件保留原 owner。
    const rootRetry = await api(ctx.base, 'root', 'POST', `/api/tasks/${secondFailed.id}/retry`)
    assert.equal(rootRetry.status, 201)
    assert.equal(rootRetry.body.task.ownerId, 'root')
    const succeeded = await ctx.platform.waitUntil(rootRetry.body.task.id, (item) => item.status === 'succeeded')
    assert.match(succeeded.result ?? '', /重试后排查完成/)
    const rootEvents = (await api(ctx.base, 'root', 'GET', `/api/tasks/${succeeded.id}/events`)).body.events
    const rootMarker = rootEvents.find((event: { type: string }) => event.type === 'task.retried')
    assert.equal(rootMarker.data.actorId, 'root')
    assert.equal(rootMarker.data.fromOwnerId, 'alice')
    // 原任务保持失败，不被重试改写。
    const original = await api(ctx.base, 'alice', 'GET', `/api/tasks/${failed.id}`)
    assert.equal(original.body.task.status, 'failed')

    // 安全事件记录重试动作，只含任务号和身份，不含 prompt。
    assert.equal(seen.length, 2)
    assert.ok(seen.every((item) => item.type === 'task.retried'))
    assert.equal(seen[1].detail.userId, 'root')
    assert.equal(seen[1].detail.fromTaskId, secondFailed.id)
    assert.equal(seen[1].detail.fromOwnerId, 'alice')
    assert.doesNotMatch(JSON.stringify(seen), /CrashLoopBackOff/)

    // 只有 failed 能重试；alice 看不到 root 的任务，用 root 验证 409。
    const again = await api(ctx.base, 'root', 'POST', `/api/tasks/${succeeded.id}/retry`)
    assert.equal(again.status, 409)

    // 外部 Agent 任务由调用方自己重试，平台拒绝代跑。
    const agent = await api(ctx.base, 'alice', 'POST', '/api/agent/tasks', {
      prompt: 'DSH 任务',
      sessionId: 'sess-retry',
    }, { 'x-internal-token': 'test-token' })
    const agentId = agent.body.task.id as string
    await api(ctx.base, 'alice', 'POST', `/api/agent/tasks/${agentId}/finish`, {
      status: 'failed',
      error: '外部结束',
    }, { 'x-internal-token': 'test-token' })
    const externalRetry = await api(ctx.base, 'alice', 'POST', `/api/tasks/${agentId}/retry`)
    assert.equal(externalRetry.status, 409)
    assert.match(externalRetry.body.error.message, /平台网页任务/)
  } finally {
    await ctx.close()
  }
})

test('任务、审批、事件和审计支持分页，单条审批有可见性校验', async () => {
  const ctx = await boot()
  try {
    const created: Task[] = []
    for (let index = 0; index < 5; index += 1) {
      created.push(await ctx.platform.createTask('alice', { title: `paging-${index}`, prompt: '排查', skill: 'monitoring-analysis' }))
    }
    const first = await api(ctx.base, 'alice', 'GET', '/api/tasks?limit=2&offset=0')
    const second = await api(ctx.base, 'alice', 'GET', '/api/tasks?limit=2&offset=2')
    assert.equal(first.body.total, 5)
    assert.equal(first.body.tasks.length, 2)
    assert.equal(second.body.tasks.length, 2)
    assert.equal(first.body.tasks.some((task: Task) => second.body.tasks.some((other: Task) => other.id === task.id)), false)

    const task = created[0]
    const now = new Date().toISOString()
    await ctx.store.appendEvent({ id: 'evt_page_1', taskId: task.id, type: 'x.one', at: now, data: {} })
    await ctx.store.appendEvent({ id: 'evt_page_2', taskId: task.id, type: 'x.two', at: now, data: {} })
    const events = await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events?limit=1`)
    assert.equal(events.body.events.length, 1)
    assert.ok(events.body.total >= 2)
    assert.equal(events.body.events[0].id, 'evt_page_2')

    const approval: Approval = {
      id: 'apr_page',
      taskId: task.id,
      ownerId: 'alice',
      tool: 'demo.restart',
      args: {},
      argsHash: '{}',
      status: 'pending',
      requestedBy: 'alice',
      requestedAt: now,
      consumed: false,
    }
    await ctx.store.saveApproval(approval)
    const page = await api(ctx.base, 'bob', 'GET', `/api/approvals?taskId=${task.id}&limit=1`)
    assert.equal(page.body.total, 1)
    assert.equal(page.body.approvals[0].id, approval.id)
    assert.equal((await api(ctx.base, 'bob', 'GET', '/api/approvals/apr_page')).body.approval.id, approval.id)
    assert.equal((await api(ctx.base, 'carol', 'GET', '/api/approvals/apr_page')).status, 403)
    assert.equal((await api(ctx.base, 'bob', 'GET', '/api/approvals?limit=500')).status, 400)
  } finally {
    await ctx.close()
  }
})

test('事件预览截断大工具返回，完整内容按事件号按需读取', async () => {
  const ctx = await boot()
  try {
    const task = await ctx.platform.createTask('alice', { title: 'big-result', prompt: '排查', skill: 'monitoring-analysis' })
    const now = new Date().toISOString()
    const big = 'x'.repeat(20_000)
    await ctx.store.appendEvent({
      id: 'evt_big',
      taskId: task.id,
      type: 'tool.result',
      at: now,
      data: { tool: 'demo.pods', result: { items: [big] } },
    })
    const preview = await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events?limit=10&preview=1`)
    const truncated = preview.body.events.find((event: TaskEvent) => event.id === 'evt_big')
    const truncatedData = truncated.data as { result: string; resultTruncated?: boolean; resultBytes?: number }
    assert.equal(truncatedData.resultTruncated, true)
    assert.equal(truncatedData.result.length, 12_000)
    assert.ok(truncatedData.resultBytes! > 20_000)
    // 不带 preview 的调用（外部 Agent / API）保持原文。
    const plain = await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events?limit=10`)
    const plainData = plain.body.events.find((event: TaskEvent) => event.id === 'evt_big').data as { resultTruncated?: boolean }
    assert.equal(plainData.resultTruncated, undefined)
    // 完整内容按事件号单独拉，仍受任务可见性约束。
    const full = await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events/evt_big`)
    assert.equal(full.body.event.data.result.items[0].length, 20_000)
    assert.equal((await api(ctx.base, 'bob', 'GET', `/api/tasks/${task.id}/events/evt_big`)).status, 404)
    assert.equal((await api(ctx.base, 'alice', 'GET', `/api/tasks/${task.id}/events/evt_missing`)).status, 404)
  } finally {
    await ctx.close()
  }
})

test('大型 JSON 响应按 Accept-Encoding 压缩，解压后与原文一致', async () => {
  const ctx = await boot()
  try {
    for (let index = 0; index < 5; index += 1) {
      await ctx.platform.createTask('alice', { title: `payload-${index}`, prompt: '排查', skill: 'monitoring-analysis' })
    }
    const raw = (headers: Record<string, string>) =>
      new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = httpRequest(new URL('/api/tasks', ctx.base), { headers: { 'x-actor-id': 'alice', ...headers } }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
        })
        req.on('error', reject)
        req.end()
      })
    const identity = await raw({ 'accept-encoding': 'identity' })
    const gz = await raw({ 'accept-encoding': 'gzip' })
    const br = await raw({ 'accept-encoding': 'br' })
    assert.equal(identity.status, 200)
    assert.equal(gz.headers['content-encoding'], 'gzip')
    assert.equal(br.headers['content-encoding'], 'br')
    assert.match(String(gz.headers.vary), /Accept-Encoding/)
    assert.deepEqual(gunzipSync(gz.body), identity.body)
    assert.deepEqual(brotliDecompressSync(br.body), identity.body)
    assert.ok(gz.body.length < identity.body.length)
    assert.ok(br.body.length < identity.body.length)
    assert.equal(JSON.parse(identity.body.toString()).total, 5)
  } finally {
    await ctx.close()
  }
})

test('挂起审批超时自动拒绝，DSH 任务标失败并写审计和事件', async () => {
  const ctx = await boot()
  try {
    const now = new Date()
    const old = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString()
    const task: Task = {
      id: 'task_expire',
      sessionId: 'dsh:task_expire',
      ownerId: 'alice',
      title: 'expire',
      prompt: 'expire',
      skill: 'monitoring-analysis',
      status: 'awaiting_approval',
      origin: 'dsh',
      createdAt: old,
      updatedAt: old,
    }
    await ctx.store.saveTask(task)
    await ctx.store.saveApproval({
      id: 'apr_expire',
      taskId: task.id,
      ownerId: 'alice',
      tool: 'demo.restart',
      args: { namespace: 'shop' },
      argsHash: '{}',
      status: 'pending',
      requestedBy: 'alice',
      requestedAt: old,
      consumed: false,
    })

    assert.equal(await ctx.platform.expireApprovals(now), 1)
    const approval = await ctx.store.getApproval('apr_expire')
    assert.equal(approval?.status, 'rejected')
    assert.equal(approval?.decidedBy, 'system')
    assert.match(approval?.comment ?? '', /超时/)
    const updated = await ctx.store.getTask(task.id)
    assert.equal(updated?.status, 'failed')
    assert.match(updated?.error ?? '', /审批超时/)
    const audit = await ctx.store.auditsFor(task.id)
    assert.equal(audit.at(-1)?.actorId, 'system')
    assert.equal(audit.at(-1)?.decision, 'rejected')
    const events = await ctx.store.eventsFor(task.id)
    assert.ok(events.some((event) =>
      event.type === 'approval.decided' &&
      (event.data as { decidedBy?: string } | undefined)?.decidedBy === 'system',
    ))
    assert.ok(events.some((event) => event.type === 'task.failed'))
  } finally {
    await ctx.close()
  }
})

test('清理只删除过期终态任务及其事件、审批、审计和安全事件', async () => {
  const ctx = await boot()
  try {
    const old = '2026-01-01T00:00:00.000Z'
    const now = new Date().toISOString()
    await ctx.store.saveTask({
      id: 'task_old_done', sessionId: 'web:old', ownerId: 'alice', title: 'old', prompt: 'old',
      skill: 'monitoring-analysis', status: 'succeeded', origin: 'web', createdAt: old, updatedAt: old,
    })
    await ctx.store.saveTask({
      id: 'task_old_running', sessionId: 'web:old', ownerId: 'alice', title: 'running', prompt: 'running',
      skill: 'monitoring-analysis', status: 'running', origin: 'web', createdAt: old, updatedAt: old,
    })
    await ctx.store.appendEvent({ id: 'evt_old', taskId: 'task_old_done', type: 'x', at: old, data: {} })
    await ctx.store.appendAudit({
      id: 'aud_old', taskId: 'task_old_done', actorId: 'alice', tool: 'x', risk: 'read',
      args: {}, decision: 'allowed', at: old,
    })
    await ctx.store.saveApproval({
      id: 'apr_old', taskId: 'task_old_done', ownerId: 'alice', tool: 'x', args: {}, argsHash: '{}',
      status: 'approved', requestedBy: 'alice', requestedAt: old, consumed: true,
    })
    await ctx.store.appendSecurityEvent({ id: 'sec_old', at: old, type: 'auth.login_failed' })
    await ctx.store.appendSecurityEvent({ id: 'sec_new', at: now, type: 'auth.login_succeeded' })

    assert.equal(await ctx.platform.cleanupTasks(now), 1)
    assert.equal(await ctx.store.getTask('task_old_done'), undefined)
    assert.equal((await ctx.store.getTask('task_old_running'))?.status, 'running')
    assert.equal((await ctx.store.eventsFor('task_old_done')).length, 0)
    assert.equal((await ctx.store.auditsFor('task_old_done')).length, 0)
    assert.equal(await ctx.store.getApproval('apr_old'), undefined)
    assert.equal(await ctx.store.purgeSecurityEvents(now), 1)
    const securityEvents = await ctx.store.listSecurityEvents(10)
    assert.deepEqual(securityEvents.map((event) => event.id), ['sec_new'])
  } finally {
    await ctx.close()
  }
})

test('孤儿任务回收只处理心跳过期的执行实例', async () => {
  const ctx = await boot({ instanceId: 'pod-self' })
  try {
    const now = new Date('2026-06-01T12:00:00.000Z')
    const old = new Date(now.getTime() - 120_000).toISOString()
    const fresh = new Date(now.getTime() - 5_000).toISOString()
    await ctx.store.heartbeatTaskRunner('pod-dead', old)
    await ctx.store.heartbeatTaskRunner('pod-alive', fresh)
    // 本实例的心跳也过期，但回收必须跳过自己，避免时钟偏差误杀。
    await ctx.store.heartbeatTaskRunner('pod-self', old)
    const makeTask = (id: string, runnerId?: string, status: Task['status'] = 'running'): Task => ({
      id,
      sessionId: `local:${id}`,
      ownerId: 'alice',
      title: id,
      prompt: id,
      skill: 'monitoring-analysis',
      status,
      origin: 'web',
      ...(runnerId ? { runnerId } : {}),
      createdAt: old,
      updatedAt: old,
    })
    await ctx.store.saveTask(makeTask('task_dead', 'pod-dead'))
    await ctx.store.saveTask(makeTask('task_alive', 'pod-alive'))
    await ctx.store.saveTask(makeTask('task_legacy'))
    await ctx.store.saveTask(makeTask('task_self', 'pod-self', 'awaiting_approval'))
    await ctx.store.saveApproval({
      id: 'apr_dead',
      taskId: 'task_dead',
      ownerId: 'alice',
      tool: 'demo.restart',
      args: {},
      argsHash: '{}',
      status: 'pending',
      requestedBy: 'alice',
      requestedAt: old,
      consumed: false,
    })

    assert.equal(await ctx.platform.reapOrphanTasks(now), 1)
    const dead = await ctx.store.getTask('task_dead')
    assert.equal(dead?.status, 'failed')
    assert.match(dead?.error ?? '', /心跳超时/)
    assert.equal((await ctx.store.getApproval('apr_dead'))?.status, 'rejected')
    assert.equal((await ctx.store.getApproval('apr_dead'))?.decidedBy, 'system')
    assert.equal((await ctx.store.getTask('task_alive'))?.status, 'running')
    // 没有心跳记录的旧版本任务不猜归属，留给启动回收或审批过期处理。
    assert.equal((await ctx.store.getTask('task_legacy'))?.status, 'running')
    assert.equal((await ctx.store.getTask('task_self'))?.status, 'awaiting_approval')
    assert.ok((await ctx.store.eventsFor('task_dead')).some((event) => event.type === 'task.failed'))
    // 幂等：同一批任务再次回收不会重复写失败事件。
    assert.equal(await ctx.platform.reapOrphanTasks(now), 0)
    assert.equal((await ctx.store.eventsFor('task_dead')).filter((event) => event.type === 'task.failed').length, 1)
  } finally {
    await ctx.close()
  }
})

test('执行实例心跳正常退出才清理，仍有任务时保留给孤儿回收', async () => {
  const withTask = await boot({ taskQueue: true, instanceId: 'pod-hb' })
  const idle = await boot({ taskQueue: true, instanceId: 'pod-idle' })
  try {
    withTask.platform.startRunnerHeartbeat()
    idle.platform.startRunnerHeartbeat()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok((await withTask.store.listTaskRunners()).some((runner) => runner.runnerId === 'pod-hb'))
    assert.ok((await idle.store.listTaskRunners()).some((runner) => runner.runnerId === 'pod-idle'))

    const now = new Date().toISOString()
    await withTask.store.saveTask({
      id: 'task_running',
      sessionId: 'local:task_running',
      ownerId: 'alice',
      title: 'running',
      prompt: 'running',
      skill: 'monitoring-analysis',
      status: 'running',
      origin: 'web',
      runnerId: 'pod-hb',
      createdAt: now,
      updatedAt: now,
    })
    await withTask.platform.close()
    // 还有本实例的任务在跑时保留心跳，让主副本在过期后回收。
    assert.ok((await withTask.store.listTaskRunners()).some((runner) => runner.runnerId === 'pod-hb'))

    await idle.platform.close()
    assert.ok(!(await idle.store.listTaskRunners()).some((runner) => runner.runnerId === 'pod-idle'))
  } finally {
    await withTask.close()
    await idle.close()
  }
})

test('停机时中止的任务标记失败，不按用户取消处理', async () => {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const model: ChatModel = {
    async complete() {
      await gate
      throw new Error('模型调用被中止')
    },
  }
  const ctx = await boot({
    model,
    taskQueue: true,
    instanceId: 'pod-shutdown',
    taskQueuePollMs: 50,
  })
  try {
    const task = await ctx.platform.createTask('alice', { prompt: '检查集群', skill: 'monitoring-analysis' })
    await ctx.platform.waitUntil(task.id, (item) => item.status === 'running', 3000)
    const shutdown = ctx.platform.shutdownTasks(20)
    setTimeout(release, 80)
    assert.equal(await shutdown, 1)
    const final = await ctx.store.getTask(task.id)
    assert.equal(final?.status, 'failed')
    assert.match(final?.error ?? '', /平台停止/)
    const events = await ctx.store.eventsFor(task.id)
    assert.ok(events.some((event) => event.type === 'task.failed'))
    assert.ok(!events.some((event) => event.type === 'task.cancelled'))
  } finally {
    await ctx.close()
  }
})
