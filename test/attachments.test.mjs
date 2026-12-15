// 附件纯逻辑单测：/pocket/say 附件校验、/pocket/attachment 参数校验、
// content-disposition 编码、messages 附件摘要、错误码映射。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ATTACHMENT_LIMITS,
  AttachmentInputError,
  attachmentChunks,
  attachmentReadErrorStatus,
  attachmentSubmitErrorStatus,
  contentDisposition,
  literalPlusFileName,
  parseAttachmentQuery,
  parseSayAttachments,
  summarizeContentAttachments,
} from '../lib/attachments.js'
import { summarizeSessionEvent } from '../lib/pocket-core.js'

const b64 = (value) => Buffer.from(value).toString('base64')
const ID = `sha256:${'a'.repeat(64)}`

function limits(overrides = {}) {
  return { ...ATTACHMENT_LIMITS, ...overrides }
}

function expectError(fn, status, code) {
  assert.throws(fn, (error) => {
    assert.equal(error instanceof AttachmentInputError, true)
    assert.equal(error.status, status)
    assert.equal(error.code, code)
    return true
  })
}

// ---------------------------------------------------------------------------
// parseSayAttachments
// ---------------------------------------------------------------------------

test('say 附件：省略/null/空数组都合法', () => {
  assert.deepEqual(parseSayAttachments(undefined), [])
  assert.deepEqual(parseSayAttachments(null), [])
  assert.deepEqual(parseSayAttachments([]), [])
})

test('say 附件：图片 + 文件解码、名字 trim、文件 mediaType 默认 octet-stream', () => {
  const parsed = parseSayAttachments([
    { kind: 'image', name: ' 照片.jpg ', mediaType: 'image/jpeg', dataBase64: b64('jpeg-bytes') },
    { kind: 'file', name: ' note.txt ', dataBase64: b64('hello') },
    { kind: 'file', name: 'report.pdf', mediaType: 'application/pdf', dataBase64: b64('pdf') },
  ])
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].kind, 'image')
  assert.equal(parsed[0].name, '照片.jpg')
  assert.equal(parsed[0].mediaType, 'image/jpeg')
  assert.equal(parsed[0].data.toString(), 'jpeg-bytes')
  assert.equal(Buffer.isBuffer(parsed[0].data), true)

  assert.equal(parsed[1].kind, 'file')
  assert.equal(parsed[1].name, 'note.txt')
  assert.equal(parsed[1].mediaType, 'application/octet-stream')
  assert.equal(parsed[1].data.toString(), 'hello')

  assert.equal(parsed[2].mediaType, 'application/pdf')
  assert.equal(parsed[2].data.toString(), 'pdf')
})

test('say 附件：最多 8 个（图片 ≤4、文件 ≤4）', () => {
  const image = (i) => ({ kind: 'image', name: `i${i}.jpg`, mediaType: 'image/jpeg', dataBase64: b64('x') })
  const file = (i) => ({ kind: 'file', name: `f${i}.txt`, dataBase64: b64('x') })

  const full = parseSayAttachments([image(1), image(2), image(3), image(4), file(1), file(2), file(3), file(4)])
  assert.equal(full.length, 8)

  expectError(() => parseSayAttachments([image(1), image(2), image(3), image(4), file(1), file(2), file(3), file(4), file(5)]), 400, 'too-many-attachments')
  expectError(() => parseSayAttachments([image(1), image(2), image(3), image(4), image(5)]), 400, 'too-many-images')
  expectError(() => parseSayAttachments([file(1), file(2), file(3), file(4), file(5)]), 400, 'too-many-files')
})

test('say 附件：结构、kind、name、mediaType、base64 校验', () => {
  expectError(() => parseSayAttachments({}), 400, 'bad-attachments')
  expectError(() => parseSayAttachments('x'), 400, 'bad-attachments')
  expectError(() => parseSayAttachments([null]), 400, 'bad-attachment')
  expectError(() => parseSayAttachments(['x']), 400, 'bad-attachment')
  expectError(() => parseSayAttachments([{ kind: 'video', name: 'a', dataBase64: b64('x') }]), 400, 'bad-attachment-kind')

  const base = { kind: 'image', name: 'a.jpg', mediaType: 'image/jpeg', dataBase64: b64('x') }
  expectError(() => parseSayAttachments([{ ...base, name: undefined }]), 400, 'bad-image-name')
  expectError(() => parseSayAttachments([{ ...base, name: '   ' }]), 400, 'bad-image-name')
  expectError(() => parseSayAttachments([{ ...base, name: 'a\nb.jpg' }]), 400, 'bad-image-name')
  expectError(() => parseSayAttachments([{ ...base, name: 'x'.repeat(256) + '.jpg' }]), 400, 'bad-image-name')
  expectError(() => parseSayAttachments([{ kind: 'file', name: '', dataBase64: b64('x') }]), 400, 'bad-file-name')

  expectError(() => parseSayAttachments([{ ...base, mediaType: undefined }]), 400, 'unsupported-image-type')
  expectError(() => parseSayAttachments([{ ...base, mediaType: 'image/bmp' }]), 400, 'unsupported-image-type')
  expectError(() => parseSayAttachments([{ ...base, mediaType: 'image/jpeg; charset=x' }]), 400, 'unsupported-image-type')

  expectError(() => parseSayAttachments([{ kind: 'file', name: 'a.txt', mediaType: 'bad media', dataBase64: b64('x') }]), 400, 'bad-media-type')
  expectError(() => parseSayAttachments([{ kind: 'file', name: 'a.txt', mediaType: 5, dataBase64: b64('x') }]), 400, 'bad-media-type')
  expectError(() => parseSayAttachments([{ kind: 'file', name: 'a.txt', mediaType: 'x'.repeat(128), dataBase64: b64('x') }]), 400, 'bad-media-type')

  const file = { kind: 'file', name: 'a.txt', dataBase64: b64('x') }
  for (const bad of [undefined, null, 5, '', 'abc', 'ab cd', '!!!!', 'AAAA=', 'A===', 'AA=A']) {
    expectError(() => parseSayAttachments([{ ...file, dataBase64: bad }]), 400, 'bad-attachment-data')
  }
})

test('say 附件：大小限制（单图/单文件/总大小）按解码后字节算并回 413', () => {
  const image = (bytes) => ({ kind: 'image', name: 'a.jpg', mediaType: 'image/jpeg', dataBase64: Buffer.alloc(bytes).toString('base64') })
  const file = (bytes) => ({ kind: 'file', name: 'a.bin', dataBase64: Buffer.alloc(bytes).toString('base64') })

  assert.equal(parseSayAttachments([image(8)], limits({ maxImageBytes: 8 })).length, 1)
  expectError(() => parseSayAttachments([image(9)], limits({ maxImageBytes: 8 })), 413, 'image-too-large')

  assert.equal(parseSayAttachments([file(8)], limits({ maxFileBytes: 8 })).length, 1)
  expectError(() => parseSayAttachments([file(9)], limits({ maxFileBytes: 8 })), 413, 'file-too-large')

  // 单条都合法，但相加超总上限。
  expectError(
    () => parseSayAttachments([file(6), file(6)], limits({ maxFileBytes: 8, maxTotalBytes: 10 })),
    413,
    'attachments-too-large',
  )
  assert.equal(parseSayAttachments([file(5), file(5)], limits({ maxFileBytes: 8, maxTotalBytes: 10 })).length, 2)
})

// ---------------------------------------------------------------------------
// parseAttachmentQuery
// ---------------------------------------------------------------------------

function query(params) {
  return new URLSearchParams(params)
}

test('attachment 查询：图片引用（含/不含 name）与文件引用', () => {
  const image = parseAttachmentQuery(query({
    sessionId: 's1', kind: 'image', attachmentId: ID, mediaType: 'image/jpeg',
    bytes: '1234', width: '1600', height: '900', name: ' 照片.jpg ',
  }))
  assert.equal(image.kind, 'image')
  assert.equal(image.sessionId, 's1')
  assert.deepEqual(image.ref, {
    attachmentId: ID, mediaType: 'image/jpeg', width: 1600, height: 900, bytes: 1234, name: '照片.jpg',
  })

  const noName = parseAttachmentQuery(query({
    sessionId: 's1', kind: 'image', attachmentId: ID, mediaType: 'image/png',
    bytes: '10', width: '1', height: '1', name: '',
  }))
  assert.equal('name' in noName.ref, false)

  const file = parseAttachmentQuery(query({
    sessionId: 's1', kind: 'file', attachmentId: ID, name: '报告 1.txt', bytes: '0',
  }))
  assert.equal(file.kind, 'file')
  assert.deepEqual(file.ref, { attachmentId: ID, name: '报告 1.txt', bytes: 0 })
})

test('attachment 查询：参数缺失/非法回 400', () => {
  const base = {
    sessionId: 's1', kind: 'image', attachmentId: ID, mediaType: 'image/jpeg',
    bytes: '10', width: '10', height: '10',
  }
  expectError(() => parseAttachmentQuery(query({ ...base, sessionId: '' })), 400, 'missing-sessionId')
  expectError(() => parseAttachmentQuery(query({ ...base, kind: 'audio' })), 400, 'bad-kind')
  expectError(() => parseAttachmentQuery(query({ ...base, attachmentId: 'sha256:abc' })), 400, 'bad-attachment-id')
  expectError(() => parseAttachmentQuery(query({ ...base, attachmentId: `sha256:${'A'.repeat(64)}` })), 400, 'bad-attachment-id')
  expectError(() => parseAttachmentQuery(query({ ...base, attachmentId: 'a'.repeat(64) })), 400, 'bad-attachment-id')

  expectError(() => parseAttachmentQuery(query({ ...base, mediaType: 'image/bmp' })), 400, 'bad-mediaType')
  expectError(() => parseAttachmentQuery(query({ ...base, mediaType: '' })), 400, 'bad-mediaType')
  expectError(() => parseAttachmentQuery(query({ ...base, bytes: '0' })), 400, 'bad-bytes')
  expectError(() => parseAttachmentQuery(query({ ...base, bytes: '-1' })), 400, 'bad-bytes')
  expectError(() => parseAttachmentQuery(query({ ...base, bytes: '1.5' })), 400, 'bad-bytes')
  expectError(() => parseAttachmentQuery(query({ ...base, bytes: '9999999999999999' })), 400, 'bad-bytes')
  expectError(() => parseAttachmentQuery(query({ ...base, width: '0' })), 400, 'bad-width')
  expectError(() => parseAttachmentQuery(query({ ...base, height: 'x' })), 400, 'bad-height')
  expectError(() => parseAttachmentQuery(query({ ...base, name: 'a\nb' })), 400, 'bad-name')

  const file = { sessionId: 's1', kind: 'file', attachmentId: ID, name: 'a.txt', bytes: '5' }
  expectError(() => parseAttachmentQuery(query({ ...file, name: '' })), 400, 'bad-name')
  expectError(() => parseAttachmentQuery(query({ ...file, name: 'a\u0000b' })), 400, 'bad-name')
  // 真正缺失字段（URLSearchParams 会把 undefined 变成字符串 "undefined"）
  expectError(() => parseAttachmentQuery(query({ sessionId: 's1', kind: 'file', attachmentId: ID, bytes: '5' })), 400, 'bad-name')
  expectError(() => parseAttachmentQuery(query({ sessionId: 's1', kind: 'file', attachmentId: ID, name: 'a.txt' })), 400, 'bad-bytes')
  expectError(() => parseAttachmentQuery(query({ ...file, bytes: '-1' })), 400, 'bad-bytes')
})

// ---------------------------------------------------------------------------
// contentDisposition / 分块 / 摘要
// ---------------------------------------------------------------------------

test('content-disposition：ASCII 与中文/RFC 5987 编码，杜绝头注入', () => {
  assert.equal(
    contentDisposition('report.txt'),
    'attachment; filename="report.txt"; filename*=UTF-8\'\'report.txt',
  )
  const chinese = contentDisposition('报告 1.txt')
  assert.match(chinese, /filename="__ 1\.txt"/)
  assert.match(chinese, /filename\*=UTF-8''%E6%8A%A5%E5%91%8A%201\.txt/)
  assert.equal(/[\r\n]/.test(chinese), false)

  const tricky = contentDisposition('a"b\\c(1)*.txt')
  assert.match(tricky, /filename="a_b_c\(1\)\*\.txt"/)
  assert.match(tricky, /filename\*=UTF-8''a%22b%5Cc%281%29%2A\.txt/)
})

test('literalPlusFileName：Swift 不编码字面 + 时给出候选名；标准 %2B 不重复尝试', () => {
  // Swift URLComponents 输出：+ 保持字面量、空格编码成 %20
  assert.equal(
    literalPlusFileName('?sessionId=s1&name=report+final%201.txt&bytes=5', 'report final 1.txt'),
    'report+final 1.txt',
  )
  // 标准编码（+ 已编码为 %2B）：两种解码一致，无需重试
  assert.equal(literalPlusFileName('?name=report%2Bfinal%201.txt', 'report+final 1.txt'), null)
  // 没有 name 或 name 里没有歧义
  assert.equal(literalPlusFileName('?sessionId=s1', 'a.txt'), null)
  assert.equal(literalPlusFileName('?foo=a+b&name=plain.txt', 'plain.txt'), null)
  // 其它参数里的 + 不影响
  assert.equal(
    literalPlusFileName('?foo=a+b&name=a+b.txt', 'a b.txt'),
    'a+b.txt',
  )
  // 不合法的候选名（控制字符/超长/编码坏）直接放弃
  assert.equal(literalPlusFileName('?name=a%0Ab', 'a b'), null)
  assert.equal(literalPlusFileName('?name=a%ZZ', 'a b'), null)
  assert.equal(literalPlusFileName(`?name=${'x'.repeat(256)}`, 'other'), null)
  assert.equal(literalPlusFileName('', 'a.txt'), null)
  assert.equal(literalPlusFileName(undefined, 'a.txt'), null)
})

test('attachmentChunks：按块切分且顺序/内容不变', async () => {
  const data = Buffer.from('0123456789')
  const chunks = []
  for await (const chunk of attachmentChunks(data, 3)) chunks.push(Buffer.from(chunk))
  assert.deepEqual(chunks.map((chunk) => chunk.toString()), ['012', '345', '678', '9'])
  assert.equal(Buffer.concat(chunks).toString(), '0123456789')

  const empty = []
  for await (const chunk of attachmentChunks(Buffer.alloc(0))) empty.push(chunk)
  assert.deepEqual(empty, [])
})

test('summarizeContentAttachments：image/file block → 扁平附件，跳过坏形状', () => {
  const content = [
    { type: 'text', text: '看看' },
    {
      type: 'image',
      attachment: { attachmentId: ID, mediaType: 'image/jpeg', width: 1600, height: 900, bytes: 123, name: 'photo.jpg' },
    },
    {
      type: 'image',
      attachment: { attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png', width: 10, height: 20, bytes: 30 },
    },
    { type: 'file', attachment: { attachmentId: `sha256:${'c'.repeat(64)}`, name: '报告.pdf', bytes: 456 } },
    { type: 'image' },
    { type: 'image', attachment: { attachmentId: '', mediaType: 'image/jpeg', width: 1, height: 1, bytes: 1 } },
    { type: 'file', attachment: { attachmentId: `sha256:${'d'.repeat(64)}`, bytes: 1 } },
    { type: 'unknown', attachment: { attachmentId: ID, name: 'x', bytes: 1 } },
    null,
  ]
  const list = summarizeContentAttachments(content)
  assert.deepEqual(list, [
    { kind: 'image', attachmentId: ID, mediaType: 'image/jpeg', bytes: 123, width: 1600, height: 900, name: 'photo.jpg' },
    { kind: 'image', attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png', bytes: 30, width: 10, height: 20 },
    { kind: 'file', attachmentId: `sha256:${'c'.repeat(64)}`, name: '报告.pdf', bytes: 456 },
  ])
  assert.deepEqual(summarizeContentAttachments(undefined), [])
})

test('summarizeSessionEvent：user 消息带附件；纯文本/系统注入/旧消息兼容', () => {
  const imageRef = { attachmentId: ID, mediaType: 'image/jpeg', width: 1600, height: 900, bytes: 123, name: 'photo.jpg' }
  const fileRef = { attachmentId: `sha256:${'c'.repeat(64)}`, name: 'report.txt', bytes: 456 }

  // 文本 + 图片 + 文件
  const withText = summarizeSessionEvent({
    type: 'user/message',
    seq: 7,
    time: 100,
    data: {
      source: { kind: 'user' },
      content: [
        { type: 'text', text: '看下这两个附件' },
        { type: 'image', attachment: imageRef },
        { type: 'file', attachment: fileRef },
      ],
    },
  })
  assert.equal(withText.kind, 'user')
  assert.equal(withText.text, '看下这两个附件')
  assert.deepEqual(withText.attachments, [
    { kind: 'image', attachmentId: ID, mediaType: 'image/jpeg', bytes: 123, width: 1600, height: 900, name: 'photo.jpg' },
    { kind: 'file', attachmentId: `sha256:${'c'.repeat(64)}`, name: 'report.txt', bytes: 456 },
  ])

  // 只有附件、没有文本：也必须返回（否则 App 看不到这条消息）
  const attachmentOnly = summarizeSessionEvent({
    type: 'user/message',
    seq: 8,
    data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: imageRef }] },
  })
  assert.equal(attachmentOnly.kind, 'user')
  assert.equal(attachmentOnly.text, '')
  assert.equal(attachmentOnly.attachments.length, 1)
  assert.equal(attachmentOnly.attachments[0].kind, 'image')

  // 旧消息（纯文本）保持原样，不凭空多出 attachments 字段
  const oldMessage = summarizeSessionEvent({
    type: 'user/message',
    seq: 9,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧消息' }] },
  })
  assert.deepEqual(oldMessage, { kind: 'user', text: '旧消息', seq: 9, time: null })
  assert.equal('attachments' in oldMessage, false)

  // 系统注入即使带图片也不显示
  const system = summarizeSessionEvent({
    type: 'user/message',
    seq: 10,
    data: { source: { kind: 'runtime-context' }, content: [{ type: 'image', attachment: imageRef }] },
  })
  assert.equal(system, null)

  // 只有损坏的 image block + 无文本 → 视为空消息
  const broken = summarizeSessionEvent({
    type: 'user/message',
    seq: 11,
    data: { source: { kind: 'user' }, content: [{ type: 'image' }] },
  })
  assert.equal(broken, null)
})

// ---------------------------------------------------------------------------
// 错误码映射
// ---------------------------------------------------------------------------

test('错误状态码映射：附件读取/提交错误', () => {
  assert.equal(attachmentReadErrorStatus(new AttachmentInputError(413, 'image-too-large')), 413)
  assert.equal(attachmentReadErrorStatus({ code: 'INVALID_ATTACHMENT_REF' }), 400)
  assert.equal(attachmentReadErrorStatus({ code: 'ATTACHMENT_NOT_FOUND' }), 404)
  assert.equal(attachmentReadErrorStatus({ code: 'ATTACHMENT_FILES_UNSUPPORTED' }), 503)
  assert.equal(attachmentReadErrorStatus({ code: 'ATTACHMENT_CORRUPT' }), 500)
  assert.equal(attachmentReadErrorStatus(new Error('boom')), 500)

  assert.equal(attachmentSubmitErrorStatus(new AttachmentInputError(413, 'file-too-large')), 413)
  assert.equal(attachmentSubmitErrorStatus({ code: 'session/attachment-invalid', message: 'bad image' }), 400)
  assert.equal(attachmentSubmitErrorStatus({ code: 'gateway/internal', details: { reason: 'IMAGE_TOO_LARGE' } }), 400)
  assert.equal(attachmentSubmitErrorStatus({ code: 'gateway/internal', details: {} }), 500)
  assert.equal(attachmentSubmitErrorStatus(new Error('boom')), 500)
})
