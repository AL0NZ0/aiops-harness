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
import type { Actor, Task } from '../src/types.ts'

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

test('钉钉机器人配置：AppSecret 加密落盘、视图不回显，留空保持原值', async () => {
  const { file, cleanup } = await tempFile()
  try {
    const store = storeAt(file)
    const saved = await store.save({
      enabled: true,
      appKey: 'ding-app-key',
      appSecret: 'ding-SECRET',
      allowedStaffIds: ['staff-1', 'staff-1', 'staff-2'],
      actorId: 'alice',
    })
    assert.equal(saved.hasAppSecret, true)
    assert.equal('appSecret' in saved, false)
    assert.deepEqual(saved.allowedStaffIds, ['staff-1', 'staff-2'])
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const raw = await readFile(file, 'utf8')
    assert.equal(raw.includes('ding-SECRET'), false)
    assert.match(raw, /enc:v1:/)

    // 重新加载后仍是同一份明文（只在内存里），留空保存不会清掉已保存的 Secret。
    const reopened = storeAt(file)
    assert.equal((await reopened.get()).appSecret, 'ding-SECRET')
    const kept = await reopened.save({ allowedStaffIds: ['staff-1'] })
    assert.equal(kept.hasAppSecret, true)
    assert.equal((await reopened.get()).appSecret, 'ding-SECRET')

    // 换 AppKey 必须带新 Secret；显式清除会同时让启用状态缺 Secret。
    await assert.rejects(() => reopened.save({ appKey: 'another-key' }), /必须同时填写新的 AppSecret/)
    const changed = await reopened.save({ appKey: 'another-key', appSecret: 'new-SECRET' })
    assert.equal(changed.hasAppSecret, true)
    assert.equal((await reopened.get()).appSecret, 'new-SECRET')
    const cleared = await reopened.save({ appSecret: '', clearAppSecret: true, enabled: false })
    assert.equal(cleared.hasAppSecret, false)
    assert.equal((await reopened.get()).appSecret, '')
  } finally {
    await cleanup()
  }
})

test('钉钉机器人配置校验：启用缺字段、未知字段和 staffId 非法都拒绝', async () => {
  const { file, cleanup } = await tempFile()
  try {
    const store = storeAt(file)
    await assert.rejects(
      () => store.save({ enabled: true, appKey: 'key', appSecret: 'secret' }),
      /必须选择任务归属账号/,
    )
    await assert.rejects(
      () => store.save({ enabled: true, appKey: 'key', actorId: 'alice' }),
      /必须填写 AppSecret/,
    )
    await assert.rejects(() => store.save({ appKey: 'bad key!' }), /AppKey 只能包含/)
    await assert.rejects(() => store.save({ allowedStaffIds: ['bad id!'] }), /staffId 不合法/)
    await assert.rejects(() => store.save({ allowedStaffIds: Array.from({ length: 51 }, (_, i) => `s${i}`) }), /最多 50 个/)
    await assert.rejects(() => store.save({ foo: true }), /未知字段/)
    await assert.rejects(() => store.save({ appSecret: 'x', clearAppSecret: true }), /不能同时填写和清除/)

    // 配置损坏必须报错，不能静默重置。
    await writeFile(file, '{not json', 'utf8')
    await assert.rejects(() => storeAt(file).get(), /不是合法 JSON/)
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
  clientFactory?: DingTalkBotManagerOptions['clientFactory']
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
      requireActor: () => ({ id: 'alice', name: 'Alice', roles: ['operator'] }),
    } as never,
    isLeader: () => options.allowLeader ?? true,
    ...(options.clientFactory ? { clientFactory: options.clientFactory } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
  return { store, bot, created }
}

const CONFIG = {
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

test('钉钉管理器：只在主副本建立一条连接，禁用和换配置时重建', async () => {
  const clients: Array<{ connected: boolean; disconnectCalls: number; messages: unknown[] }> = []
  const { store, bot } = manager({
    clientFactory: () => {
      const state = { connected: false, disconnectCalls: 0, messages: [] as unknown[] }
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
  await store.save(CONFIG)
  await bot.sync()
  assert.equal(clients.length, 1)
  // 连接状态由下一次同步从客户端读取。
  await bot.sync()
  assert.equal(bot.status(true).connected, true)
  // 配置未变时重复同步不重建连接。
  assert.equal(clients.length, 1)
  await store.save({ allowedStaffIds: ['staff-2'] })
  await bot.sync()
  assert.equal(clients.length, 2)
  assert.equal(clients[0]?.disconnectCalls, 1)
  await store.save({ enabled: false })
  await bot.sync()
  assert.equal(clients[1]?.disconnectCalls, 1)
  assert.equal(bot.status(false).running, false)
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
  await store.save(CONFIG)
  await bot.sync()
  assert.equal(created, 0)
  assert.deepEqual(bot.status(true), {
    enabled: true,
    standby: true,
    running: false,
    connected: false,
  })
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
test('钉钉机器人 HTTP：只允许管理员网页会话，响应和审计都不回显 AppSecret', async () => {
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
    const anonymous = await fetch(`${base}/api/dingtalk-bot`)
    assert.equal(anonymous.status, 401)

    const alice = await login('alice')
    const forbidden = await fetch(`${base}/api/dingtalk-bot`, { headers: { cookie: alice.cookie } })
    assert.equal(forbidden.status, 403)

    const root = await login('root')
    const empty = await fetch(`${base}/api/dingtalk-bot`, { headers: { cookie: root.cookie } })
    assert.equal(empty.status, 200)
    assert.deepEqual((await empty.json() as any).config, {
      enabled: false,
      appKey: '',
      hasAppSecret: false,
      allowedStaffIds: [],
      actorId: '',
    })

    const save = async (body: Record<string, unknown>) => {
      const response = await fetch(`${base}/api/dingtalk-bot`, {
        method: 'POST',
        headers: {
          cookie: root.cookie,
          'x-csrf-token': root.csrfToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return { status: response.status, text: await response.text() }
    }
    const viewerDenied = await save({
      enabled: true,
      appKey: 'ding-app-key',
      appSecret: 'ding-SECRET',
      allowedStaffIds: [],
      actorId: viewer.id,
    })
    assert.equal(viewerDenied.status, 400)
    assert.match(viewerDenied.text, /operator 或 admin/)

    const saved = await save({
      enabled: true,
      appKey: 'ding-app-key',
      appSecret: 'ding-SECRET',
      allowedStaffIds: ['staff-1'],
      actorId: operator.id,
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.text.includes('ding-SECRET'), false)
    const view = JSON.parse(saved.text).config
    assert.equal(view.hasAppSecret, true)
    assert.equal('appSecret' in view, false)
    // 审计只记是否配置，不记 Secret 明文。
    const events = await authStore.listSecurityEvents(50, 0, { type: 'config.dingtalk_bot_saved' })
    assert.equal(events.length, 1)
    assert.equal(JSON.stringify(events).includes('ding-SECRET'), false)
    assert.equal(events[0]?.detail?.hasAppSecret, true)

    const read = await fetch(`${base}/api/dingtalk-bot`, { headers: { cookie: root.cookie } })
    assert.equal(read.status, 200)
    assert.equal((await read.text()).includes('ding-SECRET'), false)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    await cleanup()
  }
})
