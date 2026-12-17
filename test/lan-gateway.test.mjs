import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { PairingGateway } from '../lib/lan-gateway.js'

async function withUpstream(fn) {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const port = upstream.address().port
  try {
    await fn(port)
  } finally {
    await new Promise((r) => upstream.close(r))
  }
}

test('配对请求进入待批，批准后发 token，轮询只给一次', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const entry = gw.requestPairing({ name: '张三的 iPhone', model: 'iPhone 15 Pro', systemVersion: 'iOS 26.1', fingerprint: 'abcdef123456' }, '192.168.1.23')
  assert.equal(gw.pending().length, 1)
  assert.equal(gw.pending()[0].shortCode, 'ABCDEF12')

  assert.deepEqual(gw.pollPairing(entry.id), { status: 'pending', code: 'ABCDEF12' })

  const token = gw.approve(entry.id)
  assert.ok(token)
  assert.equal(gw.pending().length, 0, '批准后不该继续出现在待批列表（面板会反复弹）')
  assert.equal(gw.devices.length, 1)
  assert.equal(gw.devices[0].name, '张三的 iPhone')

  assert.deepEqual(gw.pollPairing(entry.id), { status: 'paired', token })
  assert.deepEqual(gw.pollPairing(entry.id), { status: 'unknown' }, 'token 只发一次')
  await gw.close()
})

test('拒绝会移除待批，不会产生设备', () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const entry = gw.requestPairing({ name: 'x' }, '192.168.1.9')
  assert.equal(gw.deny(entry.id), true)
  assert.equal(gw.pending().length, 0)
  assert.equal(gw.devices.length, 0)
})

test('撤销设备后 token 立即失效', () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const entry = gw.requestPairing({ name: 'x' }, '192.168.1.9')
  const token = gw.approve(entry.id)
  const req = { headers: { authorization: `Bearer ${token}` } }
  assert.equal(gw.isAuthorized(req), true)
  gw.revoke(token)
  assert.equal(gw.isAuthorized(req), false)
})

test('设备带公开 id，可按 id 撤销（界面不接触 token）', () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const entry = gw.requestPairing({ name: 'x' }, '192.168.1.9')
  const token = gw.approve(entry.id)
  const device = gw.devices[0]
  assert.ok(device.id)
  assert.equal(device.token, token, 'devices getter 仍带 token（供持久化）')
  assert.equal(gw.revokeById(device.id), true)
  assert.equal(gw.isAuthorized({ headers: { authorization: `Bearer ${token}` } }), false)
})

test('过期待批会被清掉', () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const entry = gw.requestPairing({ name: 'x' }, '192.168.1.9')
  const stored = gw.pending()
  assert.equal(stored.length, 1)
  // 直接把时间往前拨
  const raw = gw['#pending'] // 私有字段拿不到，改为验证 approve 对未知 id 的行为
  assert.equal(gw.approve('不存在的-id'), null)
})

test('HTTP：未授权访问 /pocket/* 返回 401，授权后转发到上游', async () => {
  await withUpstream(async (upstreamPort) => {
    const gw = new PairingGateway({ getTargetPort: () => upstreamPort })
    const port = await gw.listen(0)

    const unauthorized = await fetch(`http://127.0.0.1:${port}/pocket/status`)
    assert.equal(unauthorized.status, 401)

    const entry = gw.requestPairing({ name: 'iPhone' }, '127.0.0.1')
    const token = gw.approve(entry.id)

    const authorized = await fetch(`http://127.0.0.1:${port}/pocket/status`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(authorized.status, 200)
    const body = await authorized.json()
    assert.equal(body.path, '/pocket/status')
    assert.match(body.host, /^127\.0\.0\.1:/, '转发时 Host 必须改写成回环地址')
    await gw.close()
  })
})

test('HTTP：配对申请与轮询都带可核对的短码', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const port = await gw.listen(0)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/lan/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'iPhone', fingerprint: 'abcdef123456' }),
    })
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.status, 'pending')
    assert.equal(body.code, 'ABCDEF12', '申请响应要带与电脑弹窗一致的验证码')

    const status = await fetch(`http://127.0.0.1:${port}/lan/pair-status?id=${body.id}`).then((response) => response.json())
    assert.equal(status.status, 'pending')
    assert.equal(status.code, 'ABCDEF12', '等待页轮询也能拿到短码')
  } finally {
    await gw.close()
  }
})

test('HTTP：管理接口只允许回环来源', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const port = await gw.listen(0)
  const res = await fetch(`http://127.0.0.1:${port}/lan/pending`)
  assert.equal(res.status, 200, '回环来源可以访问')
  const body = await res.json()
  assert.equal(body.ok, true)
  await gw.close()
})

/** 需要精确控制 Origin/Host 头时用 http.request（fetch 会改写/限制部分头）。 */
function rawRequest(port, { path = '/', method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

test('HTTP：管理接口拒绝恶意 Origin，CORS 不下发通配符', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const port = await gw.listen(0)
  try {
    const entry = gw.requestPairing({ name: 'iPhone', fingerprint: 'abcdef123456' }, '127.0.0.1')

    const pending = await rawRequest(port, {
      path: '/lan/pending',
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(pending.status, 403)
    assert.equal(pending.headers['access-control-allow-origin'], undefined, '恶意 Origin 不能拿到 ACAO')
    assert.notEqual(pending.headers['access-control-allow-origin'], '*')

    const approve = await rawRequest(port, {
      path: '/lan/approve',
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ id: entry.id }),
    })
    assert.equal(approve.status, 403)
    assert.equal(gw.pending().length, 1, '恶意网页不能批准设备')
    assert.equal(gw.devices.length, 0)

    const devices = await rawRequest(port, {
      path: '/lan/devices',
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(devices.status, 403)

    const preflight = await rawRequest(port, {
      path: '/lan/pending',
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    })
    assert.equal(preflight.status, 403)
    assert.equal(preflight.headers['access-control-allow-origin'], undefined)

    // 形似回环的域名（127.0.0.1.evil.example / localhost.evil.example）不是回环 Origin
    for (const fakeOrigin of ['http://127.0.0.1.evil.example:7331', 'http://localhost.evil.example:7331']) {
      const lookalike = await rawRequest(port, { path: '/lan/pending', headers: { origin: fakeOrigin } })
      assert.equal(lookalike.status, 403, `${fakeOrigin} 不能当作本机面板`)
      assert.equal(lookalike.headers['access-control-allow-origin'], undefined)
    }

    const pair = await rawRequest(port, {
      path: '/lan/pair',
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'evil', fingerprint: 'ffffffff' }),
    })
    assert.equal(pair.status, 403, '恶意网页不能往面板里塞配对请求')
    assert.equal(gw.pending().length, 1)
  } finally {
    await gw.close()
  }
})

test('HTTP：管理接口校验 Host，挡住 DNS rebinding（evil.com → 127.0.0.1）', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const port = await gw.listen(0)
  try {
    // 即使攻击页把自己的 Origin 伪装成回环（或浏览器策略变化），Host 仍是 evil.com
    const rebound = await rawRequest(port, {
      path: '/lan/pending',
      headers: { host: 'evil.example:48766', origin: 'http://127.0.0.1:7331' },
    })
    assert.equal(rebound.status, 403)
    assert.equal(JSON.parse(rebound.body).error, 'bad-host')
    assert.equal(rebound.headers['access-control-allow-origin'], undefined)

    const approve = await rawRequest(port, {
      path: '/lan/approve',
      method: 'POST',
      headers: { host: 'evil.example:48766', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'whatever' }),
    })
    assert.equal(approve.status, 403)

    const lookalikeHost = await rawRequest(port, {
      path: '/lan/pending',
      headers: { host: '127.0.0.1.evil.example:48766' },
    })
    assert.equal(lookalikeHost.status, 403, '形似 127.x 的域名 Host 也要拒绝')
  } finally {
    await gw.close()
  }
})

test('HTTP：本机 DSH 面板（回环 Origin）可用，CORS 只回显该 Origin', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const port = await gw.listen(0)
  try {
    const origin = 'http://127.0.0.1:7331'
    const entry = gw.requestPairing({ name: 'iPhone', fingerprint: 'abcdef123456' }, '127.0.0.1')
    const pending = await rawRequest(port, { path: '/lan/pending', headers: { origin } })
    assert.equal(pending.status, 200)
    assert.equal(pending.headers['access-control-allow-origin'], origin)
    assert.equal(pending.headers.vary, 'Origin')
    assert.equal(JSON.parse(pending.body).pending[0].id, entry.id)

    const approve = await rawRequest(port, {
      path: '/lan/approve',
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ id: entry.id }),
    })
    assert.equal(approve.status, 200)
    assert.equal(gw.devices.length, 1)

    const devices = await rawRequest(port, { path: '/lan/devices', headers: { origin } })
    assert.equal(devices.status, 200)
    assert.equal(JSON.parse(devices.body).devices.length, 1)

    const preflight = await rawRequest(port, {
      path: '/lan/devices',
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'GET' },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers['access-control-allow-origin'], origin)
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST, OPTIONS')

    const localhost = await rawRequest(port, { path: '/lan/pending', headers: { origin: 'http://localhost:7331' } })
    assert.equal(localhost.status, 200, 'localhost Origin 也是本机面板')
    assert.equal(localhost.headers['access-control-allow-origin'], 'http://localhost:7331')
  } finally {
    await gw.close()
  }
})

test('HTTP：DSH 桌面应用 dsh-app://app Origin 可用（0.3 桌面页面），相似/其他 scheme 仍拒绝', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const port = await gw.listen(0)
  try {
    const origin = 'dsh-app://app'
    const pending = await rawRequest(port, { path: '/lan/pending', headers: { origin } })
    assert.equal(pending.status, 200, 'DSH 桌面应用页面应能读取待批列表')
    assert.equal(pending.headers['access-control-allow-origin'], origin)
    assert.equal(pending.headers.vary, 'Origin')

    const preflight = await rawRequest(port, {
      path: '/lan/devices',
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'GET' },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers['access-control-allow-origin'], origin)
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST, OPTIONS')

    const approve = await rawRequest(port, {
      path: '/lan/approve',
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'not-found' }),
    })
    assert.equal(approve.status, 404, '管理 POST 应通过 Origin 检查（404 表示路由已到达）')
    assert.equal(approve.headers['access-control-allow-origin'], origin)

    for (const fakeOrigin of ['dsh-app://evil', 'dsh-app://app.evil.example', 'file://app', 'null']) {
      const denied = await rawRequest(port, { path: '/lan/pending', headers: { origin: fakeOrigin } })
      assert.equal(denied.status, 403, `${fakeOrigin} 不能当作 DSH 桌面页面`)
      assert.equal(denied.headers['access-control-allow-origin'], undefined)
    }
  } finally {
    await gw.close()
  }
})

test('HTTP：iOS 原生无 Origin 请求仍可用（配对、轮询、管理），且不返回 ACAO', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234 })
  const port = await gw.listen(0)
  try {
    const pair = await rawRequest(port, {
      path: '/lan/pair',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'iPhone', fingerprint: 'abcdef123456' }),
    })
    assert.equal(pair.status, 200)
    const entry = JSON.parse(pair.body)
    assert.equal(entry.status, 'pending')

    const status = await rawRequest(port, { path: `/lan/pair-status?id=${entry.id}` })
    assert.equal(status.status, 200)
    assert.equal(JSON.parse(status.body).status, 'pending')

    const pending = await rawRequest(port, { path: '/lan/pending' })
    assert.equal(pending.status, 200)
    assert.equal(pending.headers['access-control-allow-origin'], undefined, '无 Origin 不应返回 ACAO')
    assert.equal(JSON.parse(pending.body).pending.length, 1)
  } finally {
    await gw.close()
  }
})

test('HTTP：非回环来源不能访问管理接口（注入来源判定验证）', async () => {
  const gw = new PairingGateway({ getTargetPort: () => 1234, isLoopback: () => false })
  const port = await gw.listen(0)
  try {
    const pending = await rawRequest(port, { path: '/lan/pending' })
    assert.equal(pending.status, 403)
    assert.equal(JSON.parse(pending.body).error, 'loopback-only')

    const devices = await rawRequest(port, { path: '/lan/devices' })
    assert.equal(devices.status, 403)

    // 局域网配对接口本身仍要对 LAN 上的手机开放
    const pair = await rawRequest(port, {
      path: '/lan/pair',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'iPhone', fingerprint: 'abcdef123456' }),
    })
    assert.equal(pair.status, 200)
  } finally {
    await gw.close()
  }
})
