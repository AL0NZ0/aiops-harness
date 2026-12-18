import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { AuthService } from '../src/auth.ts'
import { MemoryAuthStore } from '../src/auth-store.ts'
import {
  DingTalkBotManager,
  DingTalkBotStore,
  probeDingTalkCredentials,
  type DingTalkBotManagerOptions,
  type FetchLike,
} from '../src/dingtalk-bot.ts'
import { createServer } from '../src/http.ts'
import { FileJsonDocBackend } from '../src/json-doc.ts'
import type { Platform } from '../src/platform.ts'
import { SecretBox } from '../src/secret-box.ts'
import { MemoryStore } from '../src/store.ts'
import type { Actor, Task, TaskEvent, TaskStatus } from '../src/types.ts'

const KEY = Buffer.alloc(32, 33).toString('base64')

async function tempFile(): Promise<{ file: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiops-dingtalk-'))
  return {
    file: path.join(dir, 'dingtalk-bot.json'),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

function storeAt(file: string): DingTalkBotStore {
  return new DingTalkBotStore(new FileJsonDocBackend(file), SecretBox.fromKey(KEY))
}

const INPUT = {
  name: '运维助手',
  enabled: true,
  appKey: 'ding-app-key',
  appSecret: 'ding-SECRET',
  allowedStaffIds: ['staff-1', 'staff-1', 'staff-2'],
  actorId: 'alice',
}

test('钉钉机器人配置：名称由管理员填写，AppSecret 加密落盘且视图不回显', async () => {
  const { file, cleanup } = await tempFile()
  try {
    const store = storeAt(file)
    const created = await store.create(INPUT)
    assert.match(created.id, /^bot_[a-f0-9]{12}$/)
    assert.equal(created.name, '运维助手')
    assert.equal(created.hasAppSecret, true)
    assert.equal('appSecret' in created, false)
    assert.deepEqual(created.allowedStaffIds, ['staff-1', 'staff-2'])
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const raw = await readFile(file, 'utf8')
    assert.equal(raw.includes('ding-SECRET'), false)
    assert.match(raw, /enc:v1:/)
    assert.match(raw, /"bots":/)

    // 重新加载后仍能拿到明文（只在内存里），留空保存不会清掉已保存的 Secret。
    const reopened = storeAt(file)
    assert.equal((await reopened.getConfig(created.id))?.appSecret, 'ding-SECRET')
    const kept = await reopened.update(created.id, { name: '运维助手 2', allowedStaffIds: ['staff-1'] })
    assert.equal(kept.name, '运维助手 2')
    assert.equal(kept.hasAppSecret, true)
    assert.equal((await reopened.getConfig(created.id))?.appSecret, 'ding-SECRET')

    // 换 AppKey 必须带新 Secret；显式清除会同时让启用状态缺 Secret。
    await assert.rejects(
      () => reopened.update(created.id, { appKey: 'another-key' }),
      /必须同时填写新的 AppSecret/,
    )
    const changed = await reopened.update(created.id, { appKey: 'another-key', appSecret: 'new-SECRET' })
    assert.equal(changed.hasAppSecret, true)
    assert.equal((await reopened.getConfig(created.id))?.appSecret, 'new-SECRET')
    const cleared = await reopened.update(created.id, {
      appSecret: '',
      clearAppSecret: true,
      enabled: false,
    })
    assert.equal(cleared.hasAppSecret, false)
    assert.equal((await reopened.getConfig(created.id))?.appSecret, '')

    // 多个机器人各自保存，删除不影响其它条目。
    const second = await reopened.create({ ...INPUT, name: '发布助手', appKey: 'ding-second-key' })
    assert.equal((await reopened.listViews()).length, 2)
    assert.equal(await reopened.remove(created.id), true)
    assert.equal(await reopened.remove(created.id), false)
    assert.deepEqual((await reopened.listViews()).map((bot) => bot.id), [second.id])
  } finally {
    await cleanup()
  }
})

test('钉钉机器人配置校验：名称、AppKey、白名单、重复和损坏数据都拒绝', async () => {
  const { file, cleanup } = await tempFile()
  try {
    const store = storeAt(file)
    await assert.rejects(() => store.create({ ...INPUT, name: '' }), /名称不能为空/)
    await assert.rejects(() => store.create({ ...INPUT, name: 'x'.repeat(41) }), /最多 40 个字符/)
    await assert.rejects(() => store.create({ ...INPUT, appKey: '' }), /必须填写 AppKey/)
    await assert.rejects(() => store.create({ ...INPUT, appSecret: '' }), /必须填写 AppSecret/)
    await assert.rejects(() => store.create({ ...INPUT, appKey: 'bad key!' }), /AppKey 只能包含/)
    await assert.rejects(() => store.create({ ...INPUT, enabled: true, actorId: '' }), /必须选择任务归属账号/)
    await assert.rejects(() => store.create({ ...INPUT, allowedStaffIds: ['bad id!'] }), /staffId 不合法/)
    await assert.rejects(
      () => store.create({ ...INPUT, allowedStaffIds: Array.from({ length: 51 }, (_, i) => `s${i}`) }),
      /最多 50 个/,
    )
    await assert.rejects(() => store.create({ ...INPUT, foo: true }), /未知字段/)

    await store.create(INPUT)
    await assert.rejects(() => store.create({ ...INPUT, name: '另一个' }), /AppKey 已被机器人「运维助手」使用/)

    // 配置损坏必须报错，不能静默重置。
    await writeFile(file, '{not json', 'utf8')
    await assert.rejects(() => storeAt(file).listConfigs(), /不是合法 JSON/)
  } finally {
    await cleanup()
  }
})

test('钉钉机器人配置：0.5.0 单机器人文档自动迁移成列表', async () => {
  const { file, cleanup } = await tempFile()
  try {
    const box = SecretBox.fromKey(KEY)
    await writeFile(file, JSON.stringify({
      enabled: true,
      appKey: 'legacy-key',
      appSecret: box.encrypt('legacy-SECRET'),
      allowedStaffIds: ['staff-1'],
      actorId: 'alice',
      updatedAt: '2026-12-10T00:00:00.000Z',
    }), { mode: 0o600 })
    const store = storeAt(file)
    const [bot] = await store.listConfigs()
    assert.ok(bot)
    assert.equal(bot.name, '默认机器人')
    assert.equal(bot.appKey, 'legacy-key')
    assert.equal(bot.appSecret, 'legacy-SECRET')
    const raw = await readFile(file, 'utf8')
    assert.match(raw, /"bots":/)
    assert.equal(raw.includes('legacy-SECRET'), false)
  } finally {
    await cleanup()
  }
})

function fakeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task_abc',
    ownerId: 'alice',
    origin: 'web',
    status: 'running',
    title: '排查 checkout-api',
    prompt: '排查 checkout-api',
    events: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as unknown as Task
}

function manager(options: {
  allowLeader?: boolean
  createTask?: (actorId: string, input: { prompt: string }) => Promise<Task>
  getTask?: (actorId: string, id: string) => Promise<Task>
  listEvents?: (actorId: string, id: string) => Promise<TaskEvent[]>
  clientFactory?: DingTalkBotManagerOptions['clientFactory']
  taskNotifications?: MemoryStore
  fetchImpl?: FetchLike
  publicUrl?: string
  now?: () => number
}) {
  const store = new DingTalkBotStore(new FileJsonDocBackend(null), SecretBox.fromKey(KEY))
  const created: Array<{ actorId: string; prompt: string }> = []
  const bot = new DingTalkBotManager({
    store,
    platform: {
      createTask: async (actorId: string, input: { prompt: string }) => {
        created.push({ actorId, prompt: input.prompt })
        return options.createTask ? options.createTask(actorId, input) : fakeTask()
      },
      getTask: async (actorId: string, id: string) => {
        if (options.getTask) return options.getTask(actorId, id)
        return fakeTask({ id })
      },
      listEvents: async (actorId: string, id: string) => {
        if (options.listEvents) return options.listEvents(actorId, id)
        return []
      },
      requireActor: () => ({ id: 'alice', name: 'Alice', roles: ['operator'] }),
    } as never,
    isLeader: () => options.allowLeader ?? true,
    ...(options.clientFactory ? { clientFactory: options.clientFactory } : {}),
    ...(options.taskNotifications ? { taskNotifications: options.taskNotifications } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  return { store, bot, created }
}

const CONFIG = {
  id: 'bot_0123456789ab',
  name: '运维助手',
  enabled: true,
  appKey: 'ding-app-key',
  appSecret: 'secret',
  allowedStaffIds: ['staff-1'],
  actorId: 'alice',
}

test('钉钉消息：只处理白名单单聊文本，未授权回复自己的 staffId', async () => {
  const { bot, created } = manager({})
  const base = { msgtype: 'text', conversationType: '1', senderStaffId: 'staff-1', text: { content: '排查 checkout-api' } }

  assert.equal(await bot.handleBotMessage(CONFIG, { ...base, senderStaffId: 'staff-9' }), [
    '你还没有访问权限。',
    '你的 staffId：staff-9',
    '请把这一行发给平台管理员加入白名单。',
  ].join('\n'))
  assert.match(String(await bot.handleBotMessage(CONFIG, { ...base, conversationType: '2' })), /只支持单聊/)
  assert.match(String(await bot.handleBotMessage(CONFIG, { ...base, msgtype: 'image' })), /只支持文本/)
  assert.match(String(await bot.handleBotMessage(CONFIG, { ...base, senderStaffId: '' })), /没有获取到你的钉钉 staffId/)
  assert.deepEqual(created, [])

  const help = await bot.handleBotMessage(CONFIG, { ...base, text: { content: '帮助' } })
  assert.match(String(help), /排查 checkout-api CrashLoopBackOff/)
  assert.equal(created.length, 0)

  const reply = await bot.handleBotMessage(CONFIG, base)
  assert.match(String(reply), /任务已创建：task_abc/)
  assert.match(String(reply), /状态：执行中/)
  assert.match(String(reply), /状态 task_abc/)
  assert.deepEqual(created, [{ actorId: 'alice', prompt: '排查 checkout-api' }])
})

test('钉钉消息：任务状态查询涵盖待审批、完成和失败', async () => {
  const { bot } = manager({
    getTask: async (_actorId, id) => fakeTask({
      id,
      status: id === 'task_await' ? 'awaiting_approval' : id === 'task_ok' ? 'succeeded' : 'failed',
      result: id === 'task_ok' ? '根因是镜像拉取失败' : undefined,
      error: id === 'task_bad' ? '模型超时' : undefined,
    }),
  })
  const message = (content: string) => ({ msgtype: 'text', conversationType: '1', senderStaffId: 'staff-1', text: { content } })
  assert.match(String(await bot.handleBotMessage(CONFIG, message('/status task_await'))), /到平台网页处理/)
  assert.match(String(await bot.handleBotMessage(CONFIG, message('task_ok'))), /根因是镜像拉取失败/)
  assert.match(String(await bot.handleBotMessage(CONFIG, message('状态 task_bad'))), /模型超时/)
})

test('钉钉消息：单用户每分钟最多 10 条，任务太长和未知命令拒绝', async () => {
  let now = 1_000_000
  const { bot, created } = manager({ now: () => now })
  const message = (content: string) => ({ msgtype: 'text', conversationType: '1', senderStaffId: 'staff-1', text: { content } })
  for (let i = 0; i < 10; i += 1) {
    assert.match(String(await bot.handleBotMessage(CONFIG, message('帮助'))), /我可以帮你创建运维任务/)
  }
  assert.match(String(await bot.handleBotMessage(CONFIG, message('排查'))), /操作太频繁/)
  now += 61_000
  assert.match(String(await bot.handleBotMessage(CONFIG, message('/unknown'))), /未知命令/)
  assert.match(String(await bot.handleBotMessage(CONFIG, message('x'.repeat(4001)))), /4000 个字符以内/)
  assert.equal(created.length, 0)
})

test('钉钉管理器：每个机器人一条连接，改配置只重连受影响的那个', async () => {
  const clients: Array<{ key: string; connected: boolean; disconnectCalls: number }> = []
  const { store, bot } = manager({
    clientFactory: ({ clientId }) => {
      const state = { key: clientId, connected: false, disconnectCalls: 0 }
      clients.push(state)
      return {
        get connected() { return state.connected },
        connect: async () => { state.connected = true },
        disconnect: () => { state.connected = false; state.disconnectCalls += 1 },
        registerCallbackListener: () => undefined,
        socketCallBackResponse: () => undefined,
      }
    },
  })
  const first = await store.create(INPUT)
  const second = await store.create({ ...INPUT, name: '发布助手', appKey: 'ding-second-key' })
  await bot.sync()
  assert.equal(clients.length, 2)
  // 连接状态由下一次同步从客户端读取。
  await bot.sync()
  assert.equal(bot.status(first.id, true).connected, true)
  assert.equal(bot.status(second.id, true).connected, true)

  await store.update(second.id, { allowedStaffIds: ['staff-2'] })
  await bot.sync()
  assert.equal(clients.length, 3)
  assert.equal(clients[0]?.disconnectCalls, 0)
  assert.equal(clients[2]?.key, 'ding-second-key')
  assert.equal(bot.status(second.id, true).running, true)

  await store.update(first.id, { enabled: false })
  await bot.sync()
  assert.equal(clients[0]?.disconnectCalls, 1)
  assert.equal(bot.status(first.id, false).running, false)
  await bot.stop()
})

test('钉钉管理器：非主副本只报告 standby，不建立连接', async () => {
  let created = 0
  const { store, bot } = manager({
    allowLeader: false,
    clientFactory: () => {
      created += 1
      return {
        connected: false,
        connect: async () => undefined,
        disconnect: () => undefined,
        registerCallbackListener: () => undefined,
        socketCallBackResponse: () => undefined,
      }
    },
  })
  const saved = await store.create(INPUT)
  await bot.sync()
  assert.equal(created, 0)
  assert.deepEqual(bot.status(saved.id, true), {
    enabled: true,
    standby: true,
    running: false,
    connected: false,
  })
})

test('钉钉任务结果：任务结束后主动发给发起人，发送成功才清登记', async () => {
  const notifications = new MemoryStore()
  let status: TaskStatus = 'running'
  let result: string | undefined
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    if (url === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
      return new Response(JSON.stringify({ accessToken: 'ding-token', expireIn: 7200 }), { status: 200 })
    }
    if (url === 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend') {
      return new Response(JSON.stringify({ processQueryKey: 'query-1' }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const { store, bot } = manager({
    taskNotifications: notifications,
    fetchImpl,
    getTask: async () => fakeTask({ status, result }),
  })
  const saved = await store.create(INPUT)
  const config = await store.getConfig(saved.id)
  assert.ok(config)
  const reply = await bot.handleBotMessage(config, {
    msgtype: 'text',
    conversationType: '1',
    senderStaffId: 'staff-1',
    robotCode: 'robot-abc',
    text: { content: '排查 checkout-api' },
  })
  assert.match(String(reply), /完成后我会把结果发给你/)
  assert.equal((await notifications.listPendingTaskNotifications(10)).length, 1)

  // 运行中不发；结束后一轮内推送给发起人。
  await bot.pollTaskNotifications()
  assert.equal(calls.length, 0)
  status = 'succeeded'
  result = '根因是镜像拉取失败'
  await bot.pollTaskNotifications()
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.url, 'https://api.dingtalk.com/v1.0/oauth2/accessToken')
  const send = calls[1]
  assert.equal(send?.url, 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend')
  const headers = new Headers(send?.init?.headers)
  assert.equal(headers.get('x-acs-dingtalk-access-token'), 'ding-token')
  const body = JSON.parse(String(send?.init?.body)) as {
    robotCode: string
    userIds: string[]
    msgKey: string
    msgParam: string
  }
  assert.equal(body.robotCode, 'robot-abc')
  assert.deepEqual(body.userIds, ['staff-1'])
  assert.equal(body.msgKey, 'sampleText')
  assert.match(body.msgParam, /根因是镜像拉取失败/)
  assert.equal((await notifications.listPendingTaskNotifications(10)).length, 0)
  await bot.stop()
})

test('钉钉任务：待审批提醒一次并带审批链接，长结果截断后仍带任务链接', async () => {
  const notifications = new MemoryStore()
  let status: TaskStatus = 'awaiting_approval'
  let result: string | undefined
  const contents: string[] = []
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input)
    if (url === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
      return new Response(JSON.stringify({ accessToken: 'ding-token', expireIn: 7200 }), { status: 200 })
    }
    if (url === 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend') {
      const body = JSON.parse(String(init?.body)) as { msgParam: string }
      contents.push((JSON.parse(body.msgParam) as { content: string }).content)
      return new Response(JSON.stringify({ processQueryKey: 'query-1' }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const { store, bot } = manager({
    taskNotifications: notifications,
    fetchImpl,
    publicUrl: 'https://aiops.example.com/',
    getTask: async () => fakeTask({ status, result }),
    listEvents: async () => status === 'awaiting_approval'
      ? [{
          id: 'evt_1',
          taskId: 'task_abc',
          type: 'approval.required',
          at: new Date().toISOString(),
          data: { approvalId: 'appr_1', tool: 'k8s.scale' },
        }]
      : [],
  })
  const saved = await store.create(INPUT)
  const config = await store.getConfig(saved.id)
  assert.ok(config)
  await bot.handleBotMessage(config, {
    msgtype: 'text',
    conversationType: '1',
    senderStaffId: 'staff-1',
    text: { content: '扩容 checkout-api' },
  })

  await bot.pollTaskNotifications()
  assert.equal(contents.length, 1)
  assert.match(contents[0] ?? '', /任务待审批/)
  assert.match(contents[0] ?? '', /k8s\.scale/)
  assert.match(contents[0] ?? '', /https:\/\/aiops\.example\.com\/#\/approvals\/appr_1/)
  assert.match(contents[0] ?? '', /聊天里不能批准/)
  assert.equal((await notifications.listPendingTaskNotifications(10))[0]?.approvalNotifiedId, 'appr_1')

  // 同一个审批不重复提醒。
  await bot.pollTaskNotifications()
  assert.equal(contents.length, 1)

  status = 'succeeded'
  result = 'x'.repeat(5_000)
  await bot.pollTaskNotifications()
  assert.equal(contents.length, 2)
  assert.match(contents[1] ?? '', /已截断/)
  assert.match(contents[1] ?? '', /https:\/\/aiops\.example\.com\/#\/tasks\/task_abc/)
  assert.ok((contents[1] ?? '').length <= 3_500)
  assert.equal((await notifications.listPendingTaskNotifications(10)).length, 0)
  await bot.stop()
})

test('钉钉任务结果：主动接口失败时用 sessionWebhook 兜底', async () => {
  const notifications = new MemoryStore()
  const urls: string[] = []
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input)
    urls.push(url)
    if (url === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
      return new Response(JSON.stringify({ accessToken: 'ding-token', expireIn: 7200 }), { status: 200 })
    }
    if (url === 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend') {
      return new Response('permission denied', { status: 403 })
    }
    if (url.startsWith('https://oapi.dingtalk.com/robot/sendBySession')) {
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const { store, bot } = manager({
    taskNotifications: notifications,
    fetchImpl,
    getTask: async () => fakeTask({ status: 'failed', error: '模型超时' }),
  })
  const saved = await store.create(INPUT)
  const config = await store.getConfig(saved.id)
  assert.ok(config)
  await bot.handleBotMessage(config, {
    msgtype: 'text',
    conversationType: '1',
    senderStaffId: 'staff-1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
    sessionWebhookExpiredTime: Date.now() + 60_000,
    text: { content: '排查 checkout-api' },
  })
  await bot.pollTaskNotifications()
  // accessToken 被 403 判定失效后会再取一次，然后才走兜底。
  assert.deepEqual(urls, [
    'https://api.dingtalk.com/v1.0/oauth2/accessToken',
    'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend',
    'https://api.dingtalk.com/v1.0/oauth2/accessToken',
    'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend',
    'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
  ])
  assert.equal((await notifications.listPendingTaskNotifications(10)).length, 0)
  await bot.stop()
})

test('钉钉凭据探测：成功和失败都返回结果，不抛异常', async () => {
  const ok = await probeDingTalkCredentials({
    appKey: 'key',
    appSecret: 'secret',
    fetchImpl: (async () => new Response(JSON.stringify({ errcode: 0 }), { status: 200 })) as FetchLike,
  })
  assert.equal(ok.ok, true)
  assert.match(ok.message, /有效/)

  const denied = await probeDingTalkCredentials({
    appKey: 'key',
    appSecret: 'secret',
    fetchImpl: (async () => new Response(JSON.stringify({ errcode: 40089, errmsg: 'invalid appkey' }), { status: 200 })) as FetchLike,
  })
  assert.equal(denied.ok, false)
  assert.match(denied.message, /invalid appkey/)

  const offline = await probeDingTalkCredentials({
    appKey: 'key',
    appSecret: 'secret',
    fetchImpl: (async () => { throw new Error('network down') }) as FetchLike,
  })
  assert.equal(offline.ok, false)
  assert.match(offline.message, /无法连接钉钉开放平台/)
})

test('钉钉机器人 HTTP：管理员可增删改查，响应和审计都不回显 AppSecret', async () => {
  const { file, cleanup } = await tempFile()
  const password = 'correct horse battery staple'
  const authStore = new MemoryAuthStore()
  const auth = new AuthService(authStore, { now: () => new Date('2026-12-10T00:00:00.000Z') })
  const admin = await auth.createUser({ username: 'root', password, roles: ['admin'] })
  const operator = await auth.createUser({ username: 'alice', password, roles: ['operator'] })
  const viewer = await auth.createUser({ username: 'carol', password, roles: ['viewer'] })
  const actors: Actor[] = [
    { id: admin.id, name: 'Root', roles: ['admin'] },
    { id: operator.id, name: 'Alice', roles: ['operator'] },
    { id: viewer.id, name: 'Carol', roles: ['viewer'] },
  ]
  const platform = {
    requireActor: (id: string) => {
      const actor = actors.find((item) => item.id === id)
      if (!actor) throw new Error('no actor')
      return actor
    },
  } as unknown as Platform
  const store = storeAt(file)
  const server = createServer(platform, { internalToken: 'test-token', auth, dingtalkBot: store })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('没有端口')
  const base = `http://127.0.0.1:${address.port}`
  const login = async (username: string) => {
    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
      redirect: 'manual',
    })
    assert.equal(response.status, 200)
    const body = await response.json() as { csrfToken: string }
    const cookie = (response.headers.getSetCookie?.() ?? []).find((item) => item.startsWith('aiops_session='))
    assert.ok(cookie)
    return { cookie: cookie.split(';')[0], csrfToken: body.csrfToken }
  }
  try {
    const anonymous = await fetch(`${base}/api/dingtalk-bots`)
    assert.equal(anonymous.status, 401)

    const alice = await login('alice')
    const forbidden = await fetch(`${base}/api/dingtalk-bots`, { headers: { cookie: alice.cookie } })
    assert.equal(forbidden.status, 403)

    const root = await login('root')
    const request = async (method: string, pathname: string, body?: Record<string, unknown>) => {
      const response = await fetch(`${base}${pathname}`, {
        method,
        headers: {
          cookie: root.cookie,
          'x-csrf-token': root.csrfToken,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: response.status, text: await response.text() }
    }

    const empty = await request('GET', '/api/dingtalk-bots')
    assert.equal(empty.status, 200)
    assert.deepEqual(JSON.parse(empty.text), { bots: [] })

    const viewerDenied = await request('POST', '/api/dingtalk-bots', {
      ...INPUT,
      actorId: viewer.id,
    })
    assert.equal(viewerDenied.status, 400)
    assert.match(viewerDenied.text, /operator 或 admin/)

    const created = await request('POST', '/api/dingtalk-bots', { ...INPUT, actorId: operator.id })
    assert.equal(created.status, 201)
    assert.equal(created.text.includes('ding-SECRET'), false)
    const bot = JSON.parse(created.text).bot
    assert.equal(bot.name, '运维助手')
    assert.equal(bot.hasAppSecret, true)
    assert.equal('appSecret' in bot, false)
    assert.equal(bot.status.enabled, true)

    const updated = await request('PUT', `/api/dingtalk-bots/${bot.id}`, { name: '新名称', enabled: false })
    assert.equal(updated.status, 200)
    assert.equal(JSON.parse(updated.text).bot.name, '新名称')
    assert.equal(JSON.parse(updated.text).bot.enabled, false)

    const listed = await request('GET', '/api/dingtalk-bots')
    assert.equal(listed.text.includes('ding-SECRET'), false)
    assert.equal(JSON.parse(listed.text).bots.length, 1)

    // 审计只记是否配置，不记 Secret 明文。
    const events = await authStore.listSecurityEvents(50, 0, { type: 'config.dingtalk_bot_created' })
    assert.equal(events.length, 1)
    assert.equal(JSON.stringify(events).includes('ding-SECRET'), false)
    assert.equal(events[0]?.detail?.hasAppSecret, true)

    const removed = await request('DELETE', `/api/dingtalk-bots/${bot.id}`)
    assert.equal(removed.status, 200)
    const missing = await request('DELETE', `/api/dingtalk-bots/${bot.id}`)
    assert.equal(missing.status, 404)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    await cleanup()
  }
})