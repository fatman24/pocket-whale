/**
 * 附件协议的路由集成测试：真插件 apply() + 假 ctx（补 fileUploads/attachments）+ 真 HTTP。
 * 覆盖 /pocket/say 附件上传与校验、/pocket/attachment 图片/文件下载、
 * /pocket/messages 附件摘要、纯文本兼容与错误码映射。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sha256Id(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function mountPlugin({ hooks = {} } = {}) {
  const home = tmpdir('pocket-att-route-home-')
  process.env.DSH_HOME = home
  process.env.DSH_POCKET_LAN = '0'
  process.env.DSH_POCKET_DISCOVERY = '0'
  delete process.env.DSH_POCKET_LOCAL_HOST
  delete process.env.DSH_POCKET_INBOX

  const routes = new Map()
  const listeners = new Map()
  const logs = []
  const promptCalls = []
  const uploadsCalls = []
  const imageReads = []
  const fileReads = []
  const hostPort = 47312

  const sessionControllerBase = {
    async state() { return { active: false, running: false } },
    async projections() { return null },
    async create() { return { sessionId: 'session-new' } },
    async prompt(request, signal) {
      promptCalls.push({ request, signal })
      return { accepted: true }
    },
  }
  const sessionController = hooks.sessionController === null
    ? undefined
    : { ...sessionControllerBase, ...(hooks.sessionController ?? {}) }

  const sessionQueryBase = {
    async listSessions() { return [] },
    async readSession(id) {
      return {
        session: { id },
        events: [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }],
      }
    },
    async readTitle() { return null },
  }
  const sessionQuery = hooks.sessionQuery === null
    ? undefined
    : { ...sessionQueryBase, ...(hooks.sessionQuery ?? {}) }

  const fileUploadsBase = {
    async uploadImageStream(request) {
      const bytes = await collect(request.data)
      uploadsCalls.push({
        kind: 'image',
        sessionId: request.sessionId,
        mediaType: request.mediaType,
        name: request.name,
        bytes,
        signal: request.signal,
        isAsyncIterable: typeof request.data?.[Symbol.asyncIterator] === 'function',
      })
      return {
        receiptId: `receipt-image-${uploadsCalls.length}`,
        image: {
          attachmentId: sha256Id(bytes),
          mediaType: request.mediaType,
          width: 1600,
          height: 900,
          bytes: bytes.byteLength,
          ...(request.name ? { name: request.name } : {}),
        },
      }
    },
    async uploadStream(request) {
      const bytes = await collect(request.data)
      uploadsCalls.push({
        kind: 'file',
        sessionId: request.sessionId,
        name: request.name,
        bytes,
        signal: request.signal,
        isAsyncIterable: typeof request.data?.[Symbol.asyncIterator] === 'function',
      })
      return {
        receiptId: `receipt-file-${uploadsCalls.length}`,
        file: {
          attachmentId: sha256Id(bytes),
          name: request.name,
          bytes: bytes.byteLength,
        },
      }
    },
  }
  const fileUploads = hooks.fileUploads === null
    ? undefined
    : { ...fileUploadsBase, ...(hooks.fileUploads ?? {}) }

  const defaultFileChunks = [Buffer.from('hello '), Buffer.from('世界')]
  const attachmentsBase = {
    async readImage(ref, signal) {
      imageReads.push({ ref, signal })
      return { ref, data: new Uint8Array(Buffer.from('fake-image-bytes')) }
    },
    readFileStream(ref, signal) {
      fileReads.push({ ref, signal })
      return (async function* () {
        for (const chunk of defaultFileChunks) yield chunk
      })()
    },
  }
  const attachments = hooks.attachments === null
    ? undefined
    : { ...attachmentsBase, ...(hooks.attachments ?? {}) }

  const ctx = {
    logger: {
      info() {},
      warn(...args) { logs.push(args.map((arg) => String(arg?.message ?? arg)).join(' ')) },
    },
    webServer: {
      port: hostPort,
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      getOrigin() { return null },
    },
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'fileUploads') return fileUploads
      if (name === 'attachments') return attachments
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
    promptCalls,
    uploadsCalls,
    imageReads,
    fileReads,
    async close() {
      await new Promise((resolve) => server.close(resolve))
      dispose?.()
    },
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
  })
  return { status: res.status, body: await res.json() }
}

async function getJson(url) {
  const res = await fetch(url)
  return { status: res.status, body: await res.json() }
}

function imageBody(overrides = {}) {
  const bytes = Buffer.from('jpeg-fixture')
  return {
    kind: 'image',
    name: 'photo.jpg',
    mediaType: 'image/jpeg',
    dataBase64: bytes.toString('base64'),
    ...overrides,
  }
}

function fileBody(overrides = {}) {
  const bytes = Buffer.from('file-fixture')
  return {
    kind: 'file',
    name: 'note.txt',
    mediaType: 'text/plain',
    dataBase64: bytes.toString('base64'),
    ...overrides,
  }
}

function attachmentUrl(base, params) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value))
  }
  return `${base}/pocket/attachment?${query.toString()}`
}

function fakeAttachmentError(code, message) {
  const error = new Error(message ?? code)
  error.name = 'AttachmentError'
  error.code = code
  return error
}

function fakeRemoteError(code, message, details = {}) {
  const error = new Error(message)
  error.name = 'RemoteError'
  error.code = code
  error.details = details
  return error
}

// ---------------------------------------------------------------------------
// /pocket/say：纯文本兼容
// ---------------------------------------------------------------------------

test('/pocket/say：纯文本消息保持旧行为，不需要 fileUploads，响应带空 attachments', async () => {
  const mounted = await mountPlugin({ hooks: { fileUploads: null } })
  try {
    const res = await postJson(`${mounted.base}/pocket/say`, { sessionId: 's1', text: '你好' })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.deepEqual(res.body.value, { accepted: true })
    assert.deepEqual(res.body.attachments, [])
    assert.equal(mounted.promptCalls.length, 1)
    const { request, signal } = mounted.promptCalls[0]
    assert.equal(request.sessionId, 's1')
    assert.equal(request.mode, 'queue')
    assert.match(request.requestId, /^pocket-s1-\d+$/)
    assert.deepEqual(request.content, [{ type: 'text', text: '你好' }])
    assert.equal(signal instanceof AbortSignal, true)
  } finally {
    await mounted.close()
  }
})

test('/pocket/say：mode/clientTimeZone 原样透传给 controller.prompt', async () => {
  const mounted = await mountPlugin()
  try {
    const res = await postJson(`${mounted.base}/pocket/say`, {
      sessionId: 's2',
      text: 'hi',
      mode: 'steer',
      clientTimeZone: 'Asia/Shanghai',
    })
    assert.equal(res.status, 200)
    const request = mounted.promptCalls[0].request
    assert.equal(request.mode, 'steer')
    assert.equal(request.clientTimeZone, 'Asia/Shanghai')
  } finally {
    await mounted.close()
  }
})

// ---------------------------------------------------------------------------
// /pocket/say：附件
// ---------------------------------------------------------------------------

test('/pocket/say：图片走 uploadImageStream、文件走 uploadStream，收据按顺序写进 prompt content', async () => {
  const mounted = await mountPlugin()
  try {
    // 路由测试只验证协议传递；图片字节由 mock fileUploads 接收，不需要真 JPEG。
    const imageBytes = Buffer.from('fake-jpeg-image-bytes')
    const fileBytes = Buffer.from('hello file')
    const res = await postJson(`${mounted.base}/pocket/say`, {
      sessionId: 's1',
      text: '看看这两个附件',
      attachments: [
        { kind: 'image', name: 'photo.jpg', mediaType: 'image/jpeg', dataBase64: imageBytes.toString('base64') },
        { kind: 'file', name: 'note.txt', mediaType: 'text/plain', dataBase64: fileBytes.toString('base64') },
      ],
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.ok, true)
    assert.deepEqual(res.body.value, { accepted: true })

    // 上传调用：顺序、参数、字节、signal、AsyncIterable
    assert.equal(mounted.uploadsCalls.length, 2)
    const [imageCall, fileCall] = mounted.uploadsCalls
    assert.equal(imageCall.kind, 'image')
    assert.equal(imageCall.sessionId, 's1')
    assert.equal(imageCall.mediaType, 'image/jpeg')
    assert.equal(imageCall.name, 'photo.jpg')
    assert.equal(imageCall.bytes.equals(imageBytes), true)
    assert.equal(imageCall.isAsyncIterable, true)
    assert.equal(imageCall.signal instanceof AbortSignal, true)

    assert.equal(fileCall.kind, 'file')
    assert.equal(fileCall.sessionId, 's1')
    assert.equal(fileCall.name, 'note.txt')
    assert.equal(fileCall.bytes.equals(fileBytes), true)
    assert.equal(fileCall.isAsyncIterable, true)
    assert.equal(fileCall.signal instanceof AbortSignal, true)

    // 响应附件与 prompt content
    const expectedImage = {
      attachmentId: sha256Id(imageBytes), mediaType: 'image/jpeg', width: 1600, height: 900, bytes: imageBytes.byteLength, name: 'photo.jpg',
    }
    const expectedFile = { attachmentId: sha256Id(fileBytes), name: 'note.txt', bytes: fileBytes.byteLength }
    assert.deepEqual(res.body.attachments, [
      { kind: 'image', receiptId: 'receipt-image-1', attachment: expectedImage },
      { kind: 'file', receiptId: 'receipt-file-2', attachment: expectedFile },
    ])
    assert.equal(mounted.promptCalls.length, 1)
    assert.deepEqual(mounted.promptCalls[0].request.content, [
      { type: 'text', text: '看看这两个附件' },
      { type: 'file', receiptId: 'receipt-image-1' },
      { type: 'file', receiptId: 'receipt-file-2' },
    ])
  } finally {
    await mounted.close()
  }
})

test('/pocket/say：text 可为空或纯空白，只发附件；content 不含空 text part', async () => {
  const mounted = await mountPlugin()
  try {
    const first = await postJson(`${mounted.base}/pocket/say`, {
      sessionId: 's1',
      attachments: [imageBody()],
    })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.deepEqual(mounted.promptCalls[0].request.content, [{ type: 'file', receiptId: 'receipt-image-1' }])
    assert.equal(first.body.attachments.length, 1)

    const second = await postJson(`${mounted.base}/pocket/say`, {
      sessionId: 's1',
      text: '   ',
      attachments: [fileBody()],
    })
    assert.equal(second.status, 200, JSON.stringify(second.body))
    assert.deepEqual(mounted.promptCalls[1].request.content, [{ type: 'file', receiptId: 'receipt-file-2' }])

    const third = await postJson(`${mounted.base}/pocket/say`, {
      sessionId: 's1',
      text: '',
      attachments: [fileBody({ name: 'second.txt' })],
    })
    assert.equal(third.status, 200, JSON.stringify(third.body))
    assert.deepEqual(mounted.promptCalls[2].request.content, [{ type: 'file', receiptId: 'receipt-file-3' }])
  } finally {
    await mounted.close()
  }
})

test('/pocket/say：只发 4 图 + 4 文件（上限 8）可行', async () => {
  const mounted = await mountPlugin()
  try {
    const attachments = []
    for (let i = 0; i < 4; i += 1) attachments.push(imageBody({ name: `p${i}.jpg` }))
    for (let i = 0; i < 4; i += 1) attachments.push(fileBody({ name: `f${i}.txt` }))
    const res = await postJson(`${mounted.base}/pocket/say`, { sessionId: 's1', attachments })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.attachments.length, 8)
    assert.equal(mounted.promptCalls.length, 1)
    assert.deepEqual(mounted.promptCalls[0].request.content, [
      { type: 'file', receiptId: 'receipt-image-1' },
      { type: 'file', receiptId: 'receipt-image-2' },
      { type: 'file', receiptId: 'receipt-image-3' },
      { type: 'file', receiptId: 'receipt-image-4' },
      { type: 'file', receiptId: 'receipt-file-5' },
      { type: 'file', receiptId: 'receipt-file-6' },
      { type: 'file', receiptId: 'receipt-file-7' },
      { type: 'file', receiptId: 'receipt-file-8' },
    ])
  } finally {
    await mounted.close()
  }
})

test('/pocket/say：校验与限制错误回 400/413 JSON，且不上传/不提交', async () => {
  const mounted = await mountPlugin()
  const bigBase64 = Buffer.alloc(8 * 1024 * 1024 + 1, 0x41).toString('base64')
  try {
    const cases = [
      ['缺 sessionId', { text: 'hi' }, 400, 'missing-sessionId'],
      ['文本与附件都空', { sessionId: 's1', text: '  ' }, 400, 'empty-text'],
      ['text 不是字符串', { sessionId: 's1', text: 5 }, 400, 'bad-text'],
      ['attachments 不是数组', { sessionId: 's1', text: 'x', attachments: {} }, 400, 'bad-attachments'],
      ['未知 kind', { sessionId: 's1', attachments: [imageBody({ kind: 'video' })] }, 400, 'bad-attachment-kind'],
      ['图片缺名字', { sessionId: 's1', attachments: [imageBody({ name: undefined })] }, 400, 'bad-image-name'],
      ['base64 非法', { sessionId: 's1', attachments: [imageBody({ dataBase64: 'abc' })] }, 400, 'bad-attachment-data'],
      ['图片类型不支持', { sessionId: 's1', attachments: [imageBody({ mediaType: 'image/bmp' })] }, 400, 'unsupported-image-type'],
      ['超过 4 张图', { sessionId: 's1', attachments: [1, 2, 3, 4, 5].map((i) => imageBody({ name: `p${i}.jpg` })) }, 400, 'too-many-images'],
      ['超过 4 个文件', { sessionId: 's1', attachments: [1, 2, 3, 4, 5].map((i) => fileBody({ name: `f${i}.txt` })) }, 400, 'too-many-files'],
      ['超过 8 个附件', { sessionId: 's1', attachments: [...[1, 2, 3, 4].map((i) => imageBody({ name: `p${i}.jpg` })), ...[1, 2, 3, 4, 5].map((i) => fileBody({ name: `f${i}.txt` }))] }, 400, 'too-many-attachments'],
      ['单图超过 8MiB', { sessionId: 's1', attachments: [imageBody({ name: 'big.jpg', dataBase64: bigBase64 })] }, 413, 'image-too-large'],
    ]
    for (const [label, body, status, error] of cases) {
      const res = await postJson(`${mounted.base}/pocket/say`, body)
      assert.equal(res.status, status, label)
      assert.equal(res.body.ok, false, label)
      assert.equal(res.body.error, error, label)
    }
    assert.equal(mounted.uploadsCalls.length, 0, '非法请求不应触发任何上传')
    assert.equal(mounted.promptCalls.length, 0, '非法请求不应提交 prompt')

    const badJson = await postJson(`${mounted.base}/pocket/say`, '{')
    assert.equal(badJson.status, 400)
    assert.equal(badJson.body.ok, false)
  } finally {
    await mounted.close()
  }
})

test('/pocket/say：fileUploads 不可用时带附件回 503，纯文本仍可用', async () => {
  const mounted = await mountPlugin({ hooks: { fileUploads: null } })
  try {
    const withAttachment = await postJson(`${mounted.base}/pocket/say`, {
      sessionId: 's1',
      text: '看图',
      attachments: [imageBody()],
    })
    assert.equal(withAttachment.status, 503)
    assert.deepEqual(withAttachment.body, { ok: false, error: 'file-uploads unavailable' })
    assert.equal(mounted.promptCalls.length, 0)

    const textOnly = await postJson(`${mounted.base}/pocket/say`, { sessionId: 's1', text: 'plain' })
    assert.equal(textOnly.status, 200)
  } finally {
    await mounted.close()
  }
})

test('/pocket/say：请求体超过 64MiB 回 413 JSON 并关闭连接', async () => {
  const mounted = await mountPlugin()
  try {
    const body = 'x'.repeat(64 * 1024 * 1024 + 1024)
    const res = await fetch(`${mounted.base}/pocket/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    assert.equal(res.status, 413)
    assert.deepEqual(await res.json(), { ok: false, error: 'body-too-large' })
    assert.equal(mounted.promptCalls.length, 0)
    assert.equal(mounted.uploadsCalls.length, 0)
  } finally {
    await mounted.close()
  }
})

test('/pocket/say：上传/提交失败按错误来源映射 400/500', async () => {
  // 图片内容错误（DSH RemoteError session/attachment-invalid）→ 400
  const badImage = await mountPlugin({
    hooks: {
      fileUploads: {
        async uploadImageStream() {
          throw fakeRemoteError('session/attachment-invalid', 'Image normalization did not produce a single-frame 8-bit sRGB image.', { reason: 'ATTACHMENT_WRITE_FAILED' })
        },
      },
    },
  })
  try {
    const res = await postJson(`${badImage.base}/pocket/say`, {
      sessionId: 's1',
      attachments: [imageBody()],
    })
    assert.equal(res.status, 400)
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /Image normalization/)
    assert.equal(badImage.promptCalls.length, 0)
  } finally {
    await badImage.close()
  }

  // 文件上传内部错误 → 500
  const brokenUpload = await mountPlugin({
    hooks: {
      fileUploads: {
        async uploadStream() { throw new Error('disk exploded') },
      },
    },
  })
  try {
    const res = await postJson(`${brokenUpload.base}/pocket/say`, {
      sessionId: 's1',
      attachments: [fileBody()],
    })
    assert.equal(res.status, 500)
    assert.deepEqual(res.body, { ok: false, error: 'disk exploded' })
    assert.equal(brokenUpload.promptCalls.length, 0)
  } finally {
    await brokenUpload.close()
  }

  // prompt 准入失败（模型不支持图片）→ 400
  const badPrompt = await mountPlugin({
    hooks: {
      sessionController: {
        async prompt() {
          throw fakeRemoteError('session/attachment-invalid', 'Model "deepseek-chat" does not support image input.', { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' })
        },
      },
    },
  })
  try {
    const res = await postJson(`${badPrompt.base}/pocket/say`, {
      sessionId: 's1',
      attachments: [imageBody()],
    })
    assert.equal(res.status, 400)
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /does not support image input/)
  } finally {
    await badPrompt.close()
  }

  // prompt 其它错误 → 500（保持旧行为）
  const promptBoom = await mountPlugin({
    hooks: {
      sessionController: {
        async prompt() { throw new Error('prompt explode') },
      },
    },
  })
  try {
    const res = await postJson(`${promptBoom.base}/pocket/say`, { sessionId: 's1', text: 'x' })
    assert.equal(res.status, 500)
    assert.deepEqual(res.body, { ok: false, error: 'prompt explode' })
  } finally {
    await promptBoom.close()
  }
})

test('/pocket/say：上传返回缺收据/缺附件时报 500 且不提交 prompt', async () => {
  const mounted = await mountPlugin({
    hooks: {
      fileUploads: {
        async uploadImageStream() { return { receiptId: '', image: null } },
      },
    },
  })
  try {
    const res = await postJson(`${mounted.base}/pocket/say`, {
      sessionId: 's1',
      attachments: [imageBody()],
    })
    assert.equal(res.status, 500)
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /upload returned no attachment receipt/)
    assert.equal(mounted.promptCalls.length, 0)
  } finally {
    await mounted.close()
  }
})

// ---------------------------------------------------------------------------
// /pocket/attachment：图片
// ---------------------------------------------------------------------------

test('GET /pocket/attachment?kind=image：返回图片字节、缓存头与 content-length', async () => {
  const mounted = await mountPlugin()
  try {
    const query = {
      sessionId: 's1',
      kind: 'image',
      attachmentId: `sha256:${'a'.repeat(64)}`,
      mediaType: 'image/jpeg',
      bytes: '16',
      width: '1600',
      height: '900',
      name: 'photo.jpg',
    }
    const res = await fetch(attachmentUrl(mounted.base, query))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/jpeg')
    assert.equal(res.headers.get('cache-control'), 'private, max-age=3600')
    assert.equal(res.headers.get('content-length'), '16')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    const body = Buffer.from(await res.arrayBuffer())
    assert.equal(body.toString(), 'fake-image-bytes')
    assert.equal(mounted.imageReads.length, 1)
    assert.deepEqual(mounted.imageReads[0].ref, {
      attachmentId: `sha256:${'a'.repeat(64)}`,
      mediaType: 'image/jpeg',
      width: 1600,
      height: 900,
      bytes: 16,
      name: 'photo.jpg',
    })
    assert.equal(mounted.imageReads[0].signal instanceof AbortSignal, true)
  } finally {
    await mounted.close()
  }
})

test('GET /pocket/attachment?kind=image：name 可省略；坏参数 400 且不读存储', async () => {
  const mounted = await mountPlugin()
  try {
    const noName = await fetch(attachmentUrl(mounted.base, {
      sessionId: 's1',
      kind: 'image',
      attachmentId: `sha256:${'b'.repeat(64)}`,
      mediaType: 'image/png',
      bytes: '16',
      width: '10',
      height: '20',
      name: '',
    }))
    assert.equal(noName.status, 200)
    assert.equal('name' in mounted.imageReads[0].ref, false)

    const badCases = [
      [{ kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '1', height: '1' }, 'missing-sessionId'],
      [{ sessionId: 's1', kind: 'audio', attachmentId: `sha256:${'a'.repeat(64)}` }, 'bad-kind'],
      [{ sessionId: 's1', kind: 'image', attachmentId: 'nope', mediaType: 'image/jpeg', bytes: '16', width: '1', height: '1' }, 'bad-attachment-id'],
      [{ sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/bmp', bytes: '16', width: '1', height: '1' }, 'bad-mediaType'],
      [{ sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '0', width: '1', height: '1' }, 'bad-bytes'],
      [{ sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '0', height: '1' }, 'bad-width'],
      [{ sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '1', height: 'x' }, 'bad-height'],
      [{ sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '1', height: '1', name: 'a\nb' }, 'bad-name'],
    ]
    for (const [params, error] of badCases) {
      const res = await getJson(attachmentUrl(mounted.base, params))
      assert.equal(res.status, 400, error)
      assert.equal(res.body.ok, false)
      assert.equal(res.body.error, error)
    }
    assert.equal(mounted.imageReads.length, 1, '坏参数不应调用 readImage')
  } finally {
    await mounted.close()
  }
})

test('GET /pocket/attachment?kind=image：存储错误映射 404/400/500，缺服务 503，非 GET 405', async () => {
  const notFound = await mountPlugin({
    hooks: { attachments: { async readImage() { throw fakeAttachmentError('ATTACHMENT_NOT_FOUND', 'Attachment object is missing.') } } },
  })
  try {
    const res = await getJson(attachmentUrl(notFound.base, {
      sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '1', height: '1',
    }))
    assert.equal(res.status, 404)
    assert.deepEqual(res.body, { ok: false, error: 'Attachment object is missing.' })
  } finally {
    await notFound.close()
  }

  const invalid = await mountPlugin({
    hooks: { attachments: { async readImage() { throw fakeAttachmentError('INVALID_ATTACHMENT_REF', 'Attachment reference is invalid.') } } },
  })
  try {
    const res = await getJson(attachmentUrl(invalid.base, {
      sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '1', height: '1',
    }))
    assert.equal(res.status, 400)
    assert.equal(res.body.ok, false)
  } finally {
    await invalid.close()
  }

  const corrupt = await mountPlugin({
    hooks: { attachments: { async readImage() { throw fakeAttachmentError('ATTACHMENT_CORRUPT', 'Stored attachment failed integrity verification.') } } },
  })
  try {
    const res = await getJson(attachmentUrl(corrupt.base, {
      sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '1', height: '1',
    }))
    assert.equal(res.status, 500)
    assert.equal(res.body.ok, false)
  } finally {
    await corrupt.close()
  }

  const noService = await mountPlugin({ hooks: { attachments: null } })
  try {
    const res = await getJson(attachmentUrl(noService.base, {
      sessionId: 's1', kind: 'image', attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/jpeg', bytes: '16', width: '1', height: '1',
    }))
    assert.equal(res.status, 503)
    assert.deepEqual(res.body, { ok: false, error: 'attachments unavailable' })

    const post = await postJson(attachmentUrl(noService.base, { sessionId: 's1' }), {})
    assert.equal(post.status, 405)
  } finally {
    await noService.close()
  }
})

// ---------------------------------------------------------------------------
// /pocket/attachment：文件
// ---------------------------------------------------------------------------

test('GET /pocket/attachment?kind=file：分块流式返回，octet-stream + content-disposition + 缓存头', async () => {
  const mounted = await mountPlugin()
  try {
    const params = {
      sessionId: 's1',
      kind: 'file',
      attachmentId: `sha256:${'c'.repeat(64)}`,
      name: '报告 1.txt',
      bytes: '12',
    }
    const res = await fetch(attachmentUrl(mounted.base, params))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/octet-stream')
    assert.equal(res.headers.get('content-length'), '12')
    assert.equal(res.headers.get('cache-control'), 'private, max-age=3600')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(
      res.headers.get('content-disposition'),
      `attachment; filename="__ 1.txt"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%201.txt`,
    )
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'hello 世界')
    assert.equal(mounted.fileReads.length, 1)
    assert.deepEqual(mounted.fileReads[0].ref, {
      attachmentId: `sha256:${'c'.repeat(64)}`,
      name: '报告 1.txt',
      bytes: 12,
    })
    assert.equal(mounted.fileReads[0].signal instanceof AbortSignal, true)
  } finally {
    await mounted.close()
  }
})

test('GET /pocket/attachment?kind=file：0 字节文件正常返回空体', async () => {
  const mounted = await mountPlugin({
    hooks: {
      attachments: {
        readFileStream(ref) {
          return (async function* () {})()
        },
      },
    },
  })
  try {
    const params = {
      sessionId: 's1', kind: 'file', attachmentId: `sha256:${'d'.repeat(64)}`, name: 'empty.txt', bytes: '0',
    }
    const res = await fetch(attachmentUrl(mounted.base, params))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-length'), '0')
    assert.equal((await res.arrayBuffer()).byteLength, 0)
  } finally {
    await mounted.close()
  }
})

test('GET /pocket/attachment?kind=file：首块前就失败（不存在/非法引用）仍回 JSON 错误', async () => {
  const notFound = await mountPlugin({
    hooks: {
      attachments: {
        readFileStream() {
          return (async function* () {
            throw fakeAttachmentError('ATTACHMENT_NOT_FOUND', 'File attachment object is missing.')
          })()
        },
      },
    },
  })
  try {
    const res = await getJson(attachmentUrl(notFound.base, {
      sessionId: 's1', kind: 'file', attachmentId: `sha256:${'e'.repeat(64)}`, name: 'missing.txt', bytes: '10',
    }))
    assert.equal(res.status, 404)
    assert.deepEqual(res.body, { ok: false, error: 'File attachment object is missing.' })
  } finally {
    await notFound.close()
  }

  const invalid = await mountPlugin({
    hooks: {
      attachments: {
        readFileStream() {
          return (async function* () {
            throw fakeAttachmentError('INVALID_ATTACHMENT_REF', 'File attachment reference is invalid.')
          })()
        },
      },
    },
  })
  try {
    const res = await getJson(attachmentUrl(invalid.base, {
      sessionId: 's1', kind: 'file', attachmentId: `sha256:${'e'.repeat(64)}`, name: 'a.txt', bytes: '10',
    }))
    assert.equal(res.status, 400)
    assert.equal(res.body.ok, false)
  } finally {
    await invalid.close()
  }
})

test('GET /pocket/attachment?kind=file：Swift URLComponents 不编码 "+" 的文件名仍能下载', async () => {
  const attempts = []
  const storedName = 'report+final 1.txt'
  const mounted = await mountPlugin({
    hooks: {
      attachments: {
        readFileStream(ref) {
          attempts.push(ref.name)
          if (ref.name !== storedName) {
            return (async function* () {
              throw fakeAttachmentError('ATTACHMENT_NOT_FOUND', 'File attachment object is missing.')
            })()
          }
          return (async function* () {
            yield Buffer.from('hello')
          })()
        },
      },
    },
  })
  try {
    // Swift URLComponents 生成：+ 保持字面量、空格是 %20；标准 URLSearchParams 会把 + 解成空格。
    const url = `${mounted.base}/pocket/attachment?sessionId=s1&kind=file&attachmentId=${encodeURIComponent(`sha256:${'9'.repeat(64)}`)}&name=report+final%201.txt&bytes=5`
    const res = await fetch(url)
    assert.equal(res.status, 200)
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'hello')
    assert.equal(
      res.headers.get('content-disposition'),
      `attachment; filename="report+final 1.txt"; filename*=UTF-8''report%2Bfinal%201.txt`,
    )
    assert.deepEqual(attempts, ['report final 1.txt', 'report+final 1.txt'])
  } finally {
    await mounted.close()
  }
})

test('GET /pocket/attachment?kind=file：带 "+" 的文件不存在时两次尝试后仍回 404', async () => {
  const attempts = []
  const mounted = await mountPlugin({
    hooks: {
      attachments: {
        readFileStream(ref) {
          attempts.push(ref.name)
          return (async function* () {
            throw fakeAttachmentError('ATTACHMENT_NOT_FOUND', 'File attachment object is missing.')
          })()
        },
      },
    },
  })
  try {
    const url = `${mounted.base}/pocket/attachment?sessionId=s1&kind=file&attachmentId=${encodeURIComponent(`sha256:${'8'.repeat(64)}`)}&name=no+such%20file.txt&bytes=5`
    const res = await getJson(url)
    assert.equal(res.status, 404)
    assert.equal(res.body.ok, false)
    assert.deepEqual(attempts, ['no such file.txt', 'no+such file.txt'])
  } finally {
    await mounted.close()
  }
})

test('GET /pocket/attachment?kind=file：响应头发出后读失败会中断连接，不伪装成功', async () => {
  const mounted = await mountPlugin({
    hooks: {
      attachments: {
        readFileStream() {
          return (async function* () {
            yield Buffer.from('four')
            // 等响应头与首块真正刷到客户端后再失败，模拟读到一半出错。
            await new Promise((resolve) => setTimeout(resolve, 20))
            throw new Error('disk read failed mid-stream')
          })()
        },
      },
    },
  })
  try {
    const res = await fetch(attachmentUrl(mounted.base, {
      sessionId: 's1', kind: 'file', attachmentId: `sha256:${'f'.repeat(64)}`, name: 'a.txt', bytes: '10',
    }))
    assert.equal(res.status, 200)
    await assert.rejects(() => res.arrayBuffer())
    assert.equal(mounted.logs.some((line) => line.includes('disk read failed mid-stream')), true)
  } finally {
    await mounted.close()
  }
})

test('GET /pocket/attachment?kind=file：参数校验与非 GET 方法', async () => {
  const mounted = await mountPlugin()
  try {
    const badCases = [
      [{ kind: 'file', attachmentId: `sha256:${'a'.repeat(64)}`, name: 'a.txt', bytes: '1' }, 'missing-sessionId'],
      [{ sessionId: 's1', kind: 'file', attachmentId: 'nope', name: 'a.txt', bytes: '1' }, 'bad-attachment-id'],
      [{ sessionId: 's1', kind: 'file', attachmentId: `sha256:${'a'.repeat(64)}`, name: '', bytes: '1' }, 'bad-name'],
      [{ sessionId: 's1', kind: 'file', attachmentId: `sha256:${'a'.repeat(64)}`, bytes: '1' }, 'bad-name'],
      [{ sessionId: 's1', kind: 'file', attachmentId: `sha256:${'a'.repeat(64)}`, name: 'a.txt' }, 'bad-bytes'],
      [{ sessionId: 's1', kind: 'file', attachmentId: `sha256:${'a'.repeat(64)}`, name: 'a.txt', bytes: '-1' }, 'bad-bytes'],
    ]
    for (const [params, error] of badCases) {
      const res = await getJson(attachmentUrl(mounted.base, params))
      assert.equal(res.status, 400, error)
      assert.equal(res.body.error, error)
    }
    assert.equal(mounted.fileReads.length, 0)

    const post = await postJson(attachmentUrl(mounted.base, { sessionId: 's1' }), {})
    assert.equal(post.status, 405)
  } finally {
    await mounted.close()
  }
})

// ---------------------------------------------------------------------------
// /pocket/messages：附件摘要
// ---------------------------------------------------------------------------

test('/pocket/messages：user 消息汇总 image/file block；附件-only 也出现；旧消息与系统注入兼容', async () => {
  const imageId = `sha256:${'1'.repeat(64)}`
  const fileId = `sha256:${'2'.repeat(64)}`
  const events = [
    {
      type: 'user/message',
      seq: 1,
      time: 10,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧消息' }] },
    },
    {
      type: 'user/message',
      seq: 2,
      time: 20,
      data: {
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '看附件' },
          { type: 'image', attachment: { attachmentId: imageId, mediaType: 'image/jpeg', width: 1600, height: 900, bytes: 1234, name: 'photo.jpg' } },
          { type: 'file', attachment: { attachmentId: fileId, name: '报告.pdf', bytes: 5678 } },
        ],
      },
    },
    {
      type: 'user/message',
      seq: 3,
      time: 30,
      data: {
        source: { kind: 'user' },
        content: [{ type: 'image', attachment: { attachmentId: imageId, mediaType: 'image/jpeg', width: 1600, height: 900, bytes: 1234 } }],
      },
    },
    {
      type: 'user/message',
      seq: 4,
      time: 40,
      data: {
        source: { kind: 'runtime-context' },
        content: [{ type: 'image', attachment: { attachmentId: imageId, mediaType: 'image/jpeg', width: 1600, height: 900, bytes: 1234 } }],
      },
    },
    {
      type: 'assistant/message',
      seq: 5,
      time: 50,
      data: { message: { content: [{ type: 'text', text: '收到' }] } },
    },
  ]
  const mounted = await mountPlugin({
    hooks: {
      sessionQuery: {
        async readSession() { return { session: { id: 's1' }, events } },
      },
    },
  })
  try {
    const res = await getJson(`${mounted.base}/pocket/messages?sessionId=s1`)
    assert.equal(res.status, 200)
    assert.equal(res.body.total, events.length)
    assert.equal(res.body.items.length, 4, '系统注入的 runtime-context 应被过滤')
    assert.deepEqual(res.body.items.map((item) => item.kind), ['user', 'user', 'user', 'assistant'])

    const oldMessage = res.body.items[0]
    assert.deepEqual(oldMessage, { kind: 'user', text: '旧消息', seq: 1, time: 10 })
    assert.equal('attachments' in oldMessage, false)

    const withAttachments = res.body.items[1]
    assert.equal(withAttachments.text, '看附件')
    assert.deepEqual(withAttachments.attachments, [
      { kind: 'image', attachmentId: imageId, mediaType: 'image/jpeg', bytes: 1234, width: 1600, height: 900, name: 'photo.jpg' },
      { kind: 'file', attachmentId: fileId, name: '报告.pdf', bytes: 5678 },
    ])

    const attachmentOnly = res.body.items[2]
    assert.equal(attachmentOnly.text, '')
    assert.deepEqual(attachmentOnly.attachments, [
      { kind: 'image', attachmentId: imageId, mediaType: 'image/jpeg', bytes: 1234, width: 1600, height: 900 },
    ])

    assert.deepEqual(res.body.items[3], { kind: 'assistant', text: '收到', seq: 5, time: 50 })
  } finally {
    await mounted.close()
  }
})

test('/pocket/status：features.attachments 与 services 暴露附件能力', async () => {
  const mounted = await mountPlugin()
  try {
    const res = await getJson(`${mounted.base}/pocket/status`)
    assert.equal(res.status, 200)
    assert.equal(res.body.features.attachments, true)
    assert.equal(res.body.services.attachments, true)
    assert.equal(res.body.services.fileUploads, true)
  } finally {
    await mounted.close()
  }

  const noServices = await mountPlugin({ hooks: { attachments: null, fileUploads: null } })
  try {
    const res = await getJson(`${noServices.base}/pocket/status`)
    assert.equal(res.body.features.attachments, true)
    assert.equal(res.body.services.attachments, false)
    assert.equal(res.body.services.fileUploads, false)
  } finally {
    await noServices.close()
  }
})
