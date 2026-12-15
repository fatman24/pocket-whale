/**
 * 附件协议的纯逻辑部分：/pocket/say 的附件校验、/pocket/attachment 的参数校验、
 * /pocket/messages 的附件摘要、以及错误状态码映射。不依赖 Cordis / http，方便单测。
 */

import { Buffer } from 'node:buffer'

/** /pocket/say 与附件路由的硬限制（与 iOS App 侧的预算对齐）。 */
export const ATTACHMENT_LIMITS = Object.freeze({
  /** 一条消息最多几个附件（图片 + 文件）。 */
  maxAttachments: 8,
  /** 一条消息最多几张图片。 */
  maxImages: 4,
  /** 一条消息最多几个文件。 */
  maxFiles: 4,
  /** 单张图片解码后的字节上限。 */
  maxImageBytes: 8 * 1024 * 1024,
  /** 单个文件解码后的字节上限。 */
  maxFileBytes: 24 * 1024 * 1024,
  /** 一条消息所有附件解码后的总字节上限。 */
  maxTotalBytes: 40 * 1024 * 1024,
  /** /pocket/say 请求体（JSON，含 base64）读取上限。 */
  maxBodyBytes: 64 * 1024 * 1024,
})

/** DSH 附件服务接受的图片类型（与 dsh-attachment 的 mediaTypes 对齐）。 */
export const IMAGE_MEDIA_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

/** DSH 图片准入错误码：这些错误是调用方内容问题，应回 400 而不是 500。 */
const IMAGE_ADMISSION_ERROR_CODES = new Set([
  'TOO_MANY_IMAGES',
  'IMAGES_TOO_LARGE',
  'UNSUPPORTED_IMAGE_TYPE',
  'INVALID_IMAGE_BASE64',
  'INVALID_IMAGE',
  'IMAGE_TYPE_MISMATCH',
  'IMAGE_TOO_LARGE',
  'IMAGE_TOO_MANY_PIXELS',
  'IMAGE_DIMENSION_TOO_LARGE',
])

const MAX_NAME_LENGTH = 255
const REFERENCE_ID_PATTERN = /^sha256:[a-f0-9]{64}$/
// 注意：不要用嵌套量词写 base64 正则（(?:xxxx{4})* 在 8MiB+ 字符串上会
// 触发 V8 "Maximum call stack size exceeded"）。这里用线性字符类 + 长度/填充校验。
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/** 带 HTTP 状态码的附件请求校验错误（响应体是 { ok:false, error: code }）。 */
export class AttachmentInputError extends Error {
  /**
   * @param {number} status - 400 或 413。
   * @param {string} code - 稳定的错误码。
   */
  constructor(status, code) {
    super(code)
    this.name = 'AttachmentInputError'
    this.status = status
    this.code = code
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function base64DecodedLength(value) {
  let padding = 0
  if (value.endsWith('==')) padding = 2
  else if (value.endsWith('=')) padding = 1
  return (value.length / 4) * 3 - padding
}

function validateName(raw, code) {
  if (typeof raw !== 'string') throw new AttachmentInputError(400, code)
  const name = raw.trim()
  if (!name || name.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(name)) {
    throw new AttachmentInputError(400, code)
  }
  return name
}

function validateFileMediaType(raw) {
  if (raw === undefined || raw === null || raw === '') return 'application/octet-stream'
  if (typeof raw !== 'string' || raw.length > 127 || !/^[\x21-\x7e]+$/.test(raw)) {
    throw new AttachmentInputError(400, 'bad-media-type')
  }
  return raw
}

/**
 * 校验并解码 /pocket/say 的 attachments。
 *
 * 先把所有条目的结构、类型、base64 形状与大小上限查一遍（不提前解码大块数据），
 * 全部通过后才真正解码，这样坏请求不会在内存里留下半截大 buffer。
 *
 * @param {unknown} raw - 请求体里的 attachments 字段。
 * @param {typeof ATTACHMENT_LIMITS} [limits] - 测试可注入更小的上限。
 * @returns {Array<{kind: 'image'|'file', name: string, mediaType: string, data: Buffer}>}
 * @throws {AttachmentInputError} 400（结构/类型/名字/base64）或 413（大小超限）。
 */
export function parseSayAttachments(raw, limits = ATTACHMENT_LIMITS) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new AttachmentInputError(400, 'bad-attachments')
  if (raw.length > limits.maxAttachments) throw new AttachmentInputError(400, 'too-many-attachments')

  // 第一遍：只做校验与大小估算，不解码。
  const checked = []
  let imageCount = 0
  let fileCount = 0
  let totalBytes = 0
  for (const entry of raw) {
    if (!isPlainObject(entry)) throw new AttachmentInputError(400, 'bad-attachment')
    const { kind } = entry
    if (kind !== 'image' && kind !== 'file') throw new AttachmentInputError(400, 'bad-attachment-kind')
    if (kind === 'image') {
      imageCount += 1
      if (imageCount > limits.maxImages) throw new AttachmentInputError(400, 'too-many-images')
    } else {
      fileCount += 1
      if (fileCount > limits.maxFiles) throw new AttachmentInputError(400, 'too-many-files')
    }

    const name = validateName(entry.name, kind === 'image' ? 'bad-image-name' : 'bad-file-name')
    let mediaType
    if (kind === 'image') {
      if (typeof entry.mediaType !== 'string' || !IMAGE_MEDIA_TYPES.includes(entry.mediaType)) {
        throw new AttachmentInputError(400, 'unsupported-image-type')
      }
      mediaType = entry.mediaType
    } else {
      mediaType = validateFileMediaType(entry.mediaType)
    }

    if (typeof entry.dataBase64 !== 'string' || entry.dataBase64.length === 0) {
      throw new AttachmentInputError(400, 'bad-attachment-data')
    }
    if (entry.dataBase64.length % 4 !== 0 || !BASE64_PATTERN.test(entry.dataBase64)) {
      throw new AttachmentInputError(400, 'bad-attachment-data')
    }
    const decodedLength = base64DecodedLength(entry.dataBase64)
    if (!Number.isSafeInteger(decodedLength) || decodedLength <= 0) {
      throw new AttachmentInputError(400, 'bad-attachment-data')
    }
    if (kind === 'image' && decodedLength > limits.maxImageBytes) {
      throw new AttachmentInputError(413, 'image-too-large')
    }
    if (kind === 'file' && decodedLength > limits.maxFileBytes) {
      throw new AttachmentInputError(413, 'file-too-large')
    }
    totalBytes += decodedLength
    if (totalBytes > limits.maxTotalBytes) throw new AttachmentInputError(413, 'attachments-too-large')

    checked.push({ kind, name, mediaType, dataBase64: entry.dataBase64, decodedLength })
  }

  // 第二遍：结构/大小都合法后才解码。
  return checked.map((item) => {
    const data = Buffer.from(item.dataBase64, 'base64')
    if (data.byteLength !== item.decodedLength) {
      throw new AttachmentInputError(400, 'bad-attachment-data')
    }
    return { kind: item.kind, name: item.name, mediaType: item.mediaType, data }
  })
}

/**
 * 把解码后的附件字节切成有界块，喂给 DSH 的流式上传接口。
 * @param {Uint8Array} data - 附件完整字节。
 * @param {number} [chunkSize] - 每块最大字节数。
 * @returns {AsyncGenerator<Uint8Array>}
 */
export async function* attachmentChunks(data, chunkSize = 64 * 1024) {
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    yield data.subarray(offset, Math.min(offset + chunkSize, data.byteLength))
  }
}

/**
 * 把持久化的 user/message content 里的 image/file block 压成手机端可解码的扁平附件列表。
 * 字段严格对齐 DSH 的 ImageBlock / FileBlock（attachment: ImageAttachmentRef / FileAttachmentRef）；
 * 认不出来的形状（缺 attachmentId 等）直接跳过，宁可不显示也不给 App 发坏数据。
 *
 * @param {unknown} content - user/message 的 content 数组。
 * @returns {Array<object>} 扁平附件项。
 */
export function summarizeContentAttachments(content) {
  if (!Array.isArray(content)) return []
  const attachments = []
  for (const block of content) {
    if (!isPlainObject(block)) continue
    const ref = block.attachment
    if (!isPlainObject(ref)) continue
    if (typeof ref.attachmentId !== 'string' || !ref.attachmentId) continue
    if (block.type === 'image') {
      if (typeof ref.mediaType !== 'string'
        || !Number.isFinite(ref.width)
        || !Number.isFinite(ref.height)
        || !Number.isFinite(ref.bytes)) continue
      const item = {
        kind: 'image',
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
      }
      if (typeof ref.name === 'string' && ref.name) item.name = ref.name
      attachments.push(item)
    } else if (block.type === 'file') {
      if (typeof ref.name !== 'string' || !ref.name || !Number.isFinite(ref.bytes)) continue
      attachments.push({
        kind: 'file',
        attachmentId: ref.attachmentId,
        name: ref.name,
        bytes: ref.bytes,
      })
    }
  }
  return attachments
}

function parseCount(raw, code, minimum) {
  if (typeof raw !== 'string' || !/^[0-9]{1,16}$/.test(raw)) throw new AttachmentInputError(400, code)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum) throw new AttachmentInputError(400, code)
  return value
}

/**
 * 解析并校验 GET /pocket/attachment 的查询参数，构造 DSH 附件引用。
 *
 * 图片引用形状：{ attachmentId, mediaType, width, height, bytes, name? }
 * 文件引用形状：{ attachmentId, name, bytes }
 * 引用是否真实存在、字段是否和存储对象一致由 dsh-attachment 的 readImage/readFileStream 校验。
 *
 * @param {URLSearchParams} params - 查询参数。
 * @returns {{kind: 'image'|'file', sessionId: string, ref: object}}
 * @throws {AttachmentInputError} 400。
 */
export function parseAttachmentQuery(params) {
  const sessionId = params.get('sessionId') ?? ''
  if (!sessionId) throw new AttachmentInputError(400, 'missing-sessionId')
  const kind = params.get('kind') ?? ''
  if (kind !== 'image' && kind !== 'file') throw new AttachmentInputError(400, 'bad-kind')
  const attachmentId = params.get('attachmentId') ?? ''
  if (!REFERENCE_ID_PATTERN.test(attachmentId)) throw new AttachmentInputError(400, 'bad-attachment-id')

  if (kind === 'image') {
    const mediaType = params.get('mediaType') ?? ''
    if (!IMAGE_MEDIA_TYPES.includes(mediaType)) throw new AttachmentInputError(400, 'bad-mediaType')
    const bytes = parseCount(params.get('bytes'), 'bad-bytes', 1)
    const width = parseCount(params.get('width'), 'bad-width', 1)
    const height = parseCount(params.get('height'), 'bad-height', 1)
    let name
    const rawName = params.get('name')
    if (rawName !== null && rawName !== '') {
      name = validateName(rawName, 'bad-name')
    }
    return {
      kind,
      sessionId,
      ref: { attachmentId, mediaType, width, height, bytes, ...(name !== undefined ? { name } : {}) },
    }
  }

  const bytes = parseCount(params.get('bytes'), 'bad-bytes', 0)
  const rawName = params.get('name')
  if (typeof rawName !== 'string') throw new AttachmentInputError(400, 'bad-name')
  const name = validateName(rawName, 'bad-name')
  return { kind, sessionId, ref: { attachmentId, name, bytes } }
}

/**
 * 当文件名里有字面 `+` 时给出候选名。
 *
 * Swift 的 URLComponents 不会把查询里的 `+` 编码成 `%2B`（空格编成 `%20`），
 * 而标准 URLSearchParams 会把 `+` 解成空格。为了同时兼容两种客户端，
 * 文件下载失败（找不到/引用非法）时会再用「`+` 保持字面量」的解码结果试一次。
 *
 * @param {string} rawSearch - 原始查询串（含或不含开头 `?`）。
 * @param {string} currentName - 标准解码后已经校验过的文件名。
 * @returns {string|null} 不同的候选文件名，或 null（无需重试）。
 */
export function literalPlusFileName(rawSearch, currentName) {
  if (typeof rawSearch !== 'string') return null
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch
  for (const pair of query.split('&')) {
    if (!pair) continue
    const equals = pair.indexOf('=')
    const rawKey = equals < 0 ? pair : pair.slice(0, equals)
    let key
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '))
    } catch {
      continue
    }
    if (key !== 'name') continue
    const rawValue = equals < 0 ? '' : pair.slice(equals + 1)
    let literal
    try {
      literal = decodeURIComponent(rawValue)
    } catch {
      return null
    }
    const candidate = literal.trim()
    if (!candidate || candidate === currentName) return null
    if (candidate.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(candidate)) return null
    return candidate
  }
  return null
}

/** 把文件名编码成安全的 Content-Disposition（ASCII 回退 + RFC 5987 UTF-8）。 */
export function contentDisposition(name) {
  const raw = typeof name === 'string' ? name : 'file'
  // ASCII 回退：引号/反斜杠/控制字符与所有非 ASCII 都换成下划线。
  let fallback = ''
  for (const char of raw) {
    const code = char.codePointAt(0)
    fallback += code >= 0x20 && code <= 0x7e && char !== '"' && char !== '\\' ? char : '_'
  }
  fallback = fallback.slice(0, 120) || 'file'
  const encoded = encodeURIComponent(raw).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/** 附件存储/读取错误 → HTTP 状态码。 */
export function attachmentReadErrorStatus(error) {
  if (error instanceof AttachmentInputError) return error.status
  switch (error?.code) {
    case 'INVALID_ATTACHMENT_REF':
      return 400
    case 'ATTACHMENT_NOT_FOUND':
      return 404
    case 'ATTACHMENT_FILES_UNSUPPORTED':
      return 503
    default:
      return 500
  }
}

/**
 * 上传/提交阶段的错误 → HTTP 状态码。
 * DSH 的 uploadImageStream/uploadStream 把内容问题包成 RemoteError('session/attachment-invalid')；
 * prompt 准入（例如模型不支持图片）也走同一个码。这些都属于调用方 400。
 */
export function attachmentSubmitErrorStatus(error) {
  if (error instanceof AttachmentInputError) return error.status
  if (error?.code === 'session/attachment-invalid') return 400
  const reason = error?.details?.reason
  if (typeof reason === 'string' && IMAGE_ADMISSION_ERROR_CODES.has(reason)) return 400
  return 500
}
