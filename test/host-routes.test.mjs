/**
 * 宿主侧路由的集成测试：真插件 apply() + 假 ctx + 真 HTTP。
 * 覆盖审批全链路（真实无 id 请求 → 手机卡片 → /pocket/answer 解阻塞）、
 * /pocket/model 投影读取、/pocket/sessions running、提问 TTL sweep、发现响应 lanPort。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '0.0.0.0', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4')
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', () => {
      const { port } = socket.address()
      socket.close(() => resolve(port))
    })
  })
}

function openSse(response) {
  const events = []
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = response.body.getReader()
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue
            try { events.push(JSON.parse(line.slice(6))) } catch {}
          }
        }
      }
    } catch {}
  })()
  return {
    events,
    async waitFor(predicate, timeoutMs = 2500) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const hit = events.find(predicate)
        if (hit) return hit
        if (Date.now() > deadline) return null
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
    async close() {
      try { await reader.cancel() } catch {}
      await pump.catch(() => {})
    },
  }
}

async function mountPlugin({
  hooks = {},
  lan = false,
  lanPort,
  discoveryPort,
  pendingTtlMs,
  questionTickMs,
  devices,
} = {}) {
  const home = tmpdir('pocket-host-home-')
  process.env.DSH_HOME = home
  if (devices) fs.writeFileSync(path.join(home, 'pocket-devices.json'), JSON.stringify(devices), { mode: 0o600 })
  process.env.DSH_POCKET_LAN = lan ? '1' : '0'
  process.env.DSH_POCKET_DISCOVERY = '0'
  if (lan && lanPort) process.env.DSH_POCKET_LAN_PORT = String(lanPort)
  if (discoveryPort) {
    process.env.DSH_POCKET_DISCOVERY_PORT = String(discoveryPort)
    delete process.env.DSH_POCKET_DISCOVERY
  }
  if (pendingTtlMs) process.env.DSH_POCKET_PENDING_TTL_MS = String(pendingTtlMs)
  if (questionTickMs) process.env.DSH_POCKET_QUESTION_TICK_MS = String(questionTickMs)

  const routes = new Map()
  const routeAuth = new Map()
  const listeners = new Map()
  const logs = []
  // webServer.port 必须是非 0 值：发现响应用它做 reachability 判断（0 会被当成"宿主未就绪"）
  const hostPort = 47311
  const defaultSessions = [
    { header: { id: 'session-a', title: '会话 A', cwd: '/tmp/a', updatedAt: 20 }, live: true, persisted: true },
    { header: { id: 'session-b', title: '会话 B', cwd: '/tmp/b', updatedAt: 10 }, live: true, persisted: true },
  ]

  const sessionControllerBase = {
    async state() { return { active: false, running: false } },
    async projections() { return null },
    async create() { return { sessionId: 'session-new' } },
    async prompt() { return { accepted: true } },
  }
  const sessionController = hooks.sessionController === null
    ? undefined
    : { ...sessionControllerBase, ...(hooks.sessionController ?? {}) }

  const sessionQueryBase = {
    async listSessions() { return hooks.sessions ?? defaultSessions },
    async readSession(id) {
      return {
        session: { id },
        events: [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }],
      }
    },
    async readTitle(id) { return `标题-${id}` },
  }
  const sessionQuery = hooks.sessionQuery === null
    ? undefined
    : { ...sessionQueryBase, ...(hooks.sessionQuery ?? {}) }

  const ctx = {
    logger: {
      info() {},
      warn(...args) { logs.push(args.map((arg) => String(arg?.message ?? arg)).join(' ')) },
    },
    webServer: {
      port: hostPort,
      register(route) {
        routes.set(route.path, route.handler)
        if (route.auth) routeAuth.set(route.path, route.auth)
        return () => { routes.delete(route.path); routeAuth.delete(route.path) }
      },
      getOrigin() { return null },
    },
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'modelController') return hooks.modelController
      if (name === 'agentDefaultModel') return hooks.agentDefaultModel
      return undefined
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    async waterfall() { return 'unavailable' },
  }

  const { apply } = await import('../index.js')
  const dispose = apply(ctx)
  for (const key of ['DSH_POCKET_PENDING_TTL_MS', 'DSH_POCKET_QUESTION_TICK_MS', 'DSH_POCKET_LAN_PORT', 'DSH_POCKET_DISCOVERY_PORT']) {
    delete process.env[key]
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://test.local')
    const handler = routes.get(url.pathname)
    if (!handler) {
      res.writeHead(404)
      res.end('no route')
      return
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(error))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  return {
    base,
    logs,
    routeAuth,
    listener: (event) => listeners.get(event),
    async close() {
      await new Promise((resolve) => server.close(resolve))
      dispose?.()
    },
  }
}

async function getJson(url, options) {
  const res = await fetch(url, options)
  return { status: res.status, body: await res.json() }
}

async function postJson(url, body) {
  return getJson(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
}

async function discover(port, timeoutMs = 3000) {
  const socket = dgram.createSocket('udp4')
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('discovery timeout')), timeoutMs)
      socket.once('message', (message) => {
        clearTimeout(timer)
        resolve(JSON.parse(message.toString('utf8')))
      })
      socket.send('POCKETWHALE/1 DISCOVER', port, '127.0.0.1', (error) => {
        if (error) {
          clearTimeout(timer)
          reject(error)
        }
      })
    })
  } finally {
    socket.close()
  }
}

// ---------------------------------------------------------------------------
// /pocket/sessions running
// ---------------------------------------------------------------------------

test('/pocket/sessions：controller.state 传 AbortSignal，running 反映真实运行状态，失败记录 warn', async () => {
  const stateCalls = []
  const mounted = await mountPlugin({
    hooks: {
      sessions: [
        { header: { id: 's1', title: '跑着的', cwd: '/tmp/1', updatedAt: 30 }, live: true, persisted: true },
        { header: { id: 's2', title: '驻留但空闲', cwd: '/tmp/2', updatedAt: 20 }, live: true, persisted: true },
        { header: { id: 's3', title: '状态读不到', cwd: '/tmp/3', updatedAt: 10 }, live: true, persisted: true },
      ],
      sessionController: {
        async state(request, signal) {
          stateCalls.push({ request, signal })
          if (request.sessionId === 's1') return { active: true, running: true }
          if (request.sessionId === 's2') return { active: true, running: false }
          throw new Error('state boom')
        },
      },
    },
  })
  try {
    const res = await getJson(`${mounted.base}/pocket/sessions`)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const byId = Object.fromEntries(res.body.sessions.map((row) => [row.id, row]))
    assert.equal(byId.s1.running, true)
    assert.equal(byId.s2.running, false, 'live 只代表 Agent 驻留，不能当作 running')
    assert.equal(byId.s2.live, true)
    assert.equal(byId.s3.running, false, 'state 读失败时保守地按未运行处理')

    assert.equal(stateCalls.length, 3)
    for (const call of stateCalls) {
      assert.equal(call.request.sessionId.length > 0, true)
      assert.ok(call.signal instanceof AbortSignal, 'controller.state 的第二个参数必须是 AbortSignal')
      assert.equal(typeof call.signal.aborted, 'boolean')
    }
    assert.equal(mounted.logs.some((line) => line.includes('session state unavailable') && line.includes('state boom')), true, 'state 失败要记 warn')
  } finally {
    await mounted.close()
  }
})

// ---------------------------------------------------------------------------
// /pocket/model
// ---------------------------------------------------------------------------

test('/pocket/model：用 sessionController.projections 的 sequenced baseline 读 next ?? lastUsed', async () => {
  const lastUsed = { provider: 'deepseek-official', model: 'deepseek-chat' }
  const next = { provider: 'openai', model: 'gpt-4.1', reasoningEffort: 'high' }
  const calls = []
  const mounted = await mountPlugin({
    hooks: {
      sessionController: {
        async projections(request, signal) {
          calls.push({ request, signal })
          if (request.sessionId === 's-next') {
            return { kind: 'sequenced', asOfSeq: 9, values: { modelSelection: { lastUsed, next } } }
          }
          if (request.sessionId === 's-last') {
            return { kind: 'sequenced', asOfSeq: 4, values: { modelSelection: { lastUsed, next: null } } }
          }
          return null
        },
      },
    },
  })
  try {
    const pending = await getJson(`${mounted.base}/pocket/model?sessionId=s-next`)
    assert.equal(pending.status, 200, JSON.stringify(pending.body))
    assert.deepEqual(pending.body.selection, next, 'pending/next 存在时优先返回它')

    const last = await getJson(`${mounted.base}/pocket/model?sessionId=s-last`)
    assert.deepEqual(last.body.selection, lastUsed, '没有 pending 时退回 lastUsed')

    const none = await getJson(`${mounted.base}/pocket/model?sessionId=s-missing`)
    assert.equal(none.status, 200)
    assert.equal(none.body.selection, null)

    const missingId = await getJson(`${mounted.base}/pocket/model`)
    assert.equal(missingId.status, 400)

    assert.equal(calls.length, 3)
    assert.deepEqual(calls.map((call) => call.request), [
      { sessionId: 's-next' }, { sessionId: 's-last' }, { sessionId: 's-missing' },
    ])
    assert.ok(calls.every((call) => call.signal instanceof AbortSignal), 'projections 读取要带 AbortSignal')
  } finally {
    await mounted.close()
  }
})

test('/pocket/model：projections 不可用/失败时退回 sessionQuery.observeSession 的投影快照', async () => {
  let disposed = 0
  const mounted = await mountPlugin({
    hooks: {
      sessionController: { projections: undefined },
      sessionQuery: {
        async observeSession(sessionId, options) {
          assert.equal(sessionId, 's-obs')
          assert.equal(options?.projectionMode, 'all')
          return {
            projections: {
              asOfSeq: 3,
              values: { modelSelection: { lastUsed: null, next: { provider: 'anthropic', model: 'claude-sonnet-4-5' } } },
            },
            [Symbol.dispose]() { disposed += 1 },
          }
        },
      },
    },
  })
  try {
    const res = await getJson(`${mounted.base}/pocket/model?sessionId=s-obs`)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(res.body.selection, { provider: 'anthropic', model: 'claude-sonnet-4-5' })
    assert.equal(disposed, 1, 'observation lease 必须释放')
  } finally {
    await mounted.close()
  }
})

test('/pocket/model：projections 抛错时记录 warn 并继续走观察回退', async () => {
  const mounted = await mountPlugin({
    hooks: {
      sessionController: {
        async projections() { throw new Error('projection boom') },
      },
      sessionQuery: {
        async observeSession() {
          return {
            projections: { asOfSeq: 1, values: { modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' }, next: null } } },
            dispose() {},
          }
        },
      },
    },
  })
  try {
    const res = await getJson(`${mounted.base}/pocket/model?sessionId=s-err`)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(res.body.selection, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(mounted.logs.some((line) => line.includes('model projection read failed') && line.includes('projection boom')), true)
  } finally {
    await mounted.close()
  }
})

test('/pocket/model：没有任何投影来源时返回 503', async () => {
  const mounted = await mountPlugin({ hooks: { sessionController: null, sessionQuery: null } })
  try {
    const res = await getJson(`${mounted.base}/pocket/model?sessionId=s1`)
    assert.equal(res.status, 503)
    assert.equal(res.body.error, 'session-projection unavailable')
  } finally {
    await mounted.close()
  }
})

// ---------------------------------------------------------------------------
// 审批：真实 DSH 形状（无 id）→ SSE 卡片 → /pocket/answer 解阻塞
// ---------------------------------------------------------------------------

test('审批全链路：真实无 id 请求生成 id，手机收到可解码卡片，/pocket/answer 解开 waterfall', async () => {
  const mounted = await mountPlugin()
  const sseController = new AbortController()
  let sse
  try {
    await postJson(`${mounted.base}/pocket/presence`, { foreground: true })
    const response = await fetch(`${mounted.base}/pocket/events`, { signal: sseController.signal })
    assert.equal(response.status, 200)
    sse = openSse(response)

    const handle = mounted.listener('approval/request')
    assert.equal(typeof handle, 'function')

    // 真实 ApprovalRequestEvent（dsh-user-approval/types.ts）：没有 id/requestId
    const first = handle({
      agent: { session: { id: 'session-a' } },
      toolName: 'bash',
      callId: 'call-1',
      reason: 'needs network',
      displayReason: { en: 'Needs network access', zh: '需要网络访问' },
      signal: new AbortController().signal,
    }, async () => 'desktop')

    const cardEvent = await sse.waitFor((event) => event.type === 'approval/requested')
    assert.ok(cardEvent, '手机没有收到 approval/requested 卡片')
    const card = cardEvent.request
    assert.match(card.id, /^ap-/, '缺少 id 时必须生成审批 id')
    assert.equal(card.tool, 'bash')
    assert.equal(card.reason, 'needs network')
    assert.equal(card.displayReason, '需要网络访问', '本地化 displayReason 要变成字符串，否则 iOS 整卡解码失败')
    assert.equal(card.callId, 'call-1')
    for (const field of ['id', 'tool', 'reason', 'displayReason', 'callId']) {
      assert.ok(card[field] === null || typeof card[field] === 'string', `PocketApproval.${field} 必须是 String?`)
    }

    const status = await getJson(`${mounted.base}/pocket/status`)
    assert.equal(status.body.pending, 1)

    const answer = await postJson(`${mounted.base}/pocket/answer`, { id: card.id, decision: 'allow' })
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(answer.body.outcome, 'allowed-once')
    assert.equal(await first, 'allowed-once', 'waterfall 必须拿到 allowed-once')

    const settled = await sse.waitFor((event) => event.type === 'approval/settled')
    assert.equal(settled.id, card.id, 'settled 的 id 要与卡片 id 对应')
    assert.equal(settled.outcome, 'allowed-once')

    // 第二张卡：拒绝路径，且 id 与第一张不同
    const second = handle({
      agent: { session: { id: 'session-a' } },
      toolName: 'write',
      callId: 'call-2',
      displayReason: { en: 'Write file' },
      signal: new AbortController().signal,
    }, async () => 'desktop')
    const secondCardEvent = await sse.waitFor((event) => event.type === 'approval/requested' && event.request.callId === 'call-2')
    assert.ok(secondCardEvent)
    assert.notEqual(secondCardEvent.request.id, card.id, '每次审批都要有独立 id')
    assert.equal(secondCardEvent.request.displayReason, 'Write file')

    const deny = await postJson(`${mounted.base}/pocket/answer`, { id: secondCardEvent.request.id, decision: 'deny' })
    assert.equal(deny.status, 200)
    assert.equal(await second, 'rejected')
    assert.equal((await getJson(`${mounted.base}/pocket/status`)).body.pending, 0)
  } finally {
    sseController.abort()
    await sse?.close()
    await mounted.close()
  }
})

test('审批 signal abort：立即 cancelled 并广播 settled，不等到 20s tick', async () => {
  const mounted = await mountPlugin()
  const sseController = new AbortController()
  let sse
  try {
    await postJson(`${mounted.base}/pocket/presence`, { foreground: true })
    const response = await fetch(`${mounted.base}/pocket/events`, { signal: sseController.signal })
    sse = openSse(response)
    const handle = mounted.listener('approval/request')
    const controller = new AbortController()
    const started = Date.now()
    const pending = handle({
      agent: { session: { id: 'session-a' } },
      toolName: 'bash',
      callId: 'call-abort',
      signal: controller.signal,
    }, async () => 'desktop')
    const card = await sse.waitFor((event) => event.type === 'approval/requested')
    assert.ok(card)
    assert.equal((await getJson(`${mounted.base}/pocket/status`)).body.pending, 1)

    controller.abort()
    assert.equal(await pending, 'cancelled')
    assert.ok(Date.now() - started < 500, 'abort 必须立即收盘')

    const settled = await sse.waitFor((event) => event.type === 'approval/settled' && event.id === card.request.id)
    assert.ok(settled, '没有广播 approval/settled cancelled')
    assert.equal(settled.outcome, 'cancelled')
    assert.equal((await getJson(`${mounted.base}/pocket/status`)).body.pending, 0)
  } finally {
    sseController.abort()
    await sse?.close()
    await mounted.close()
  }
})

test('提问 signal abort：立即 cancelled、广播 settled、清理待答表，迟到答案 409 question-cancelled', async () => {
  const mounted = await mountPlugin({ questionTickMs: 60_000 })
  const sseController = new AbortController()
  let sse
  try {
    await postJson(`${mounted.base}/pocket/presence`, { foreground: true })
    const response = await fetch(`${mounted.base}/pocket/events`, { signal: sseController.signal })
    sse = openSse(response)
    const handle = mounted.listener('user-questions/request')
    const controller = new AbortController()
    const started = Date.now()
    const pending = handle({
      questions: [{ id: 'q1', question: '要取消吗？', options: [{ label: '是' }, { label: '否' }] }],
      wait: { callId: 'call-abort-q' },
      signal: controller.signal,
      agent: { session: { id: 'session-a' } },
    }, async () => 'desktop')
    const requested = await sse.waitFor((event) => event.type === 'question/requested')
    assert.ok(requested)

    controller.abort()
    await assert.rejects(pending, (error) => error?.name === 'AbortError')
    assert.ok(Date.now() - started < 500, 'abort 必须立即收盘，而不是等 20s tick')

    const settled = await sse.waitFor((event) => event.type === 'question/settled' && event.id === 'call-abort-q')
    assert.ok(settled, '没有广播 question/settled cancelled')
    assert.equal(settled.outcome, 'cancelled')
    const status = await getJson(`${mounted.base}/pocket/status`)
    assert.equal(status.body.questions.pending, 0)

    const late = await postJson(`${mounted.base}/pocket/question`, {
      id: 'call-abort-q',
      answers: [{ id: 'q1', selected: ['是'] }],
    })
    assert.equal(late.status, 409)
    assert.equal(late.body.error, 'question-cancelled')
  } finally {
    sseController.abort()
    await sse?.close()
    await mounted.close()
  }
})

// ---------------------------------------------------------------------------
// 提问 TTL：/pocket/sweep 到期 fail closed、广播 settled unavailable、清理待答表
// ---------------------------------------------------------------------------

test('提问 TTL：/pocket/sweep 到期广播 settled unavailable、清理待答表、迟到答案 409', async () => {
  const mounted = await mountPlugin({ pendingTtlMs: 80, questionTickMs: 60_000 })
  const sseController = new AbortController()
  let sse
  try {
    await postJson(`${mounted.base}/pocket/presence`, { foreground: true })
    const response = await fetch(`${mounted.base}/pocket/events`, { signal: sseController.signal })
    sse = openSse(response)

    const handle = mounted.listener('user-questions/request')
    const pending = handle({
      questions: [{
        id: 'q1',
        question: '要继续吗？',
        options: [{ label: '继续' }, { label: '停下' }],
      }],
      wait: { callId: 'call-expire' },
      agent: { session: { id: 'session-a' } },
    }, async () => 'desktop')

    const requested = await sse.waitFor((event) => event.type === 'question/requested')
    assert.ok(requested)
    assert.equal(requested.request.id, 'call-expire')
    assert.equal((await getJson(`${mounted.base}/pocket/status`)).body.questions.pending, 1)

    await new Promise((resolve) => setTimeout(resolve, 120))
    const sweep = await postJson(`${mounted.base}/pocket/sweep`, {})
    assert.equal(sweep.status, 200, JSON.stringify(sweep.body))
    assert.deepEqual(sweep.body.questions, ['call-expire'])
    assert.equal(sweep.body.questionsPending, 0, '到期后待答表要立即清理')

    assert.equal(await pending, 'unavailable', '到期必须 fail closed')
    const settled = await sse.waitFor((event) => event.type === 'question/settled' && event.id === 'call-expire')
    assert.ok(settled, '没有广播 question/settled unavailable')
    assert.equal(settled.outcome, 'unavailable')
    const settledEvents = sse.events.filter((event) => event.type === 'question/settled' && event.id === 'call-expire')
    assert.equal(settledEvents.length, 1, '同一次到期只广播一次 settled')

    const status = await getJson(`${mounted.base}/pocket/status`)
    assert.equal(status.body.questions.pending, 0)

    const late = await postJson(`${mounted.base}/pocket/question`, {
      id: 'call-expire',
      answers: [{ id: 'q1', selected: ['继续'] }],
    })
    assert.equal(late.status, 409, '到期后迟到的答案不能再塞回 waterfall')
  } finally {
    sseController.abort()
    await sse?.close()
    await mounted.close()
  }
})

// ---------------------------------------------------------------------------
// 发现响应 lanPort
// ---------------------------------------------------------------------------

test('发现响应：LAN 网关未启动时 lanPort 为 null（不回退配置端口）', async () => {
  const discoveryPort = await freeUdpPort()
  const mounted = await mountPlugin({ lan: false, discoveryPort })
  try {
    const status = await getJson(`${mounted.base}/pocket/status`)
    assert.equal(status.body.lanPort, null)
    const reply = await discover(discoveryPort)
    assert.equal(reply.service, 'pocket-whale')
    assert.equal(reply.lanPort, null, '网关没起来就必须是 null，不能拿 LAN_PORT 默认值冒充')
    assert.equal(reply.port, 47311)
  } finally {
    await mounted.close()
  }
})

test('发现响应：lanPort 是实际监听成功的网关端口', async () => {
  const gatewayPort = await freeTcpPort()
  const discoveryPort = await freeUdpPort()
  const mounted = await mountPlugin({ lan: true, lanPort: gatewayPort, discoveryPort })
  try {
    let status = null
    for (let i = 0; i < 60; i += 1) {
      const res = await getJson(`${mounted.base}/pocket/status`)
      if (res.body.lanPort) { status = res.body; break }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(status, 'LAN 网关没有启动')
    assert.equal(status.lanPort, gatewayPort)

    const reply = await discover(discoveryPort)
    assert.equal(reply.lanPort, status.lanPort, '发现响应与状态接口必须报同一个实际端口')

    // 这个端口确实在监听管理接口（回环来源 + 无 Origin 的 iOS 式请求）
    const pending = await getJson(`http://127.0.0.1:${status.lanPort}/lan/pending`)
    assert.equal(pending.status, 200)
  } finally {
    await mounted.close()
  }
})


test('DSH 0.3 路由准入：有效的 Pocket 设备 token 可按匿名放行，其余请求仍要求 DSH 登录', async (t) => {
  const token = 'pocket-device-token-for-route-auth-test'
  const env = await mountPlugin({
    lan: true,
    lanPort: await freeTcpPort(),
    devices: { [token]: { id: 'test-device', name: 'iPhone' } },
  })
  t.after(() => env.close())
  const auth = env.routeAuth.get('/pocket/status')
  assert.equal(typeof auth, 'function', '/pocket/status 应带上 DSH 0.3 的 auth 规则')
  assert.equal(auth({ headers: { authorization: `Bearer ${token}` } }), 'anonymous', '手机配对 token 应放行')
  assert.equal(auth({ headers: { authorization: `Bearer ${token}-wrong` } }), 'required', '错误 token 不得放行')
  assert.equal(auth({ headers: {} }), 'required', '无凭据仍走 DSH 登录')
  assert.equal(auth({ headers: new Headers({ authorization: `Bearer ${token}` }) }), 'anonymous', '应支持 Headers 对象')
  // 所有注册的 /pocket 路由都要有同样规则（否则手机在 0.3 上会 401）。
  const missing = [...env.routeAuth.keys()].filter((path) => !path.startsWith('/pocket/'))
  assert.deepEqual(missing, [], '插件 Web 路由都应有 pocket token 准入规则')
})


test('模型目录：DSH 0.3 走 modelController.catalog；旧宿主回退 sessionController.modelCatalog', async (t) => {
  const catalog = {
    default: { provider: 'deepseek-account', model: 'deepseek-flash' },
    routableProviders: ['deepseek-account'],
    groups: [{ id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
    failures: [],
  }
  const env = await mountPlugin({ hooks: { modelController: { async catalog() { return catalog } } } })
  t.after(() => env.close())
  const newer = await getJson(`${env.base}/pocket/models`)
  assert.equal(newer.status, 200)
  assert.equal(newer.body.ok, true)
  assert.equal(newer.body.version, undefined)
  assert.deepEqual(newer.body.groups, catalog.groups)
  assert.deepEqual(newer.body.default, catalog.default)

  // 旧 DSH（0.2.x）只有 sessionController.modelCatalog
  const old = await mountPlugin({ hooks: { sessionController: { async modelCatalog() { return catalog } } } })
  t.after(() => old.close())
  const fallback = await getJson(`${old.base}/pocket/models`)
  assert.equal(fallback.status, 200)
  assert.deepEqual(fallback.body.groups, catalog.groups)
  assert.deepEqual(fallback.body.default, catalog.default)

  // 两者都没有时仍然是明确的 503（iOS 会显示可重试而不是空目录）。
  const none = await mountPlugin({ hooks: { sessionController: null } })
  t.after(() => none.close())
  const missing = await getJson(`${none.base}/pocket/models`)
  assert.equal(missing.status, 503)
  assert.equal(missing.body.error, 'model-controller unavailable')
})
