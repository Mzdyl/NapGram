/**
 * NapCat 媒体取字节的共用小工具（语音 / 视频 / 文件）。
 *
 * 实证（NapCat 4.5.20，`research/_napcat_dist/napcat-4.5.20.mjs`）：
 *   - `pttElement` → `{ type:'record', data:{ file: <fileName>, path: <容器内 .amr 路径>, file_size } }`
 *     语音段**永远没有 http 直链**，`file` 是 `FileNapCatOneBotUUID` 的 key。
 *   - `videoElement` → `{ type:'video', data:{ file: <文件码>, path: url|缩略图路径, url: 同上 } }`
 *     取不到 CDN 直链时 `path` 是 `nt_data/Video/<月>/Thumb/<hash>_0.png` —— **缩略图，不是视频本体**。
 *   - 两者给的路径都在 **NapCat 容器**内（`/app/.config/QQ/<nt_qq_*>/nt_data/...`），
 *     NapGram 容器读不到。所以要么问 NapCat 要 base64（`get_record` + `out_format` 一定回 base64），
 *     要么把 `nt_data` 只读挂进 NapGram，再把前缀换成挂载点。
 */

import { bunEnv } from './runtime.js'

/** NapCat `nt_data` 目录在本容器的默认只读挂载点（compose 里同一份约定）。 */
export const DEFAULT_NAPCAT_MEDIA_MOUNT = '/app/napcat-data'

/** 容器内路径里 `nt_data` 那一层的标记。 */
const NT_DATA_MARKER = '/nt_data/'
/** NapCat 把 QQ 数据放在这个前缀下（`/app/.config/QQ/nt_qq_*`）。 */
const NAPCAT_QQ_PREFIX = '/app/.config/QQ'

/** NapCat 容器内的缩略图目录/命名（如 `nt_data/Video/2026-12/Thumb/xxx_0.png` 或 `nt_data/File/Thumb/xxx_750.jpg`），绝非媒体本体。 */
export function isNapCatThumbnailPath(value: unknown): boolean {
  if (typeof value !== 'string')
    return false
  const normalized = value.trim().replace(/\\/g, '/')
  if (!normalized)
    return false
  if (/\/(?:Thumb|ThumbTemp|\.thumb)\//i.test(normalized))
    return true
  return /\/nt_data\/Video\//i.test(normalized) && /_\d+\.(?:png|jpe?g|webp)$/i.test(normalized)
}

/** 若是视频缩略图路径（`.../nt_data/Video/<月>/Thumb/<hash>_0.png`），推导出同目录下的原视频候选路径（`.../Ori/<hash>.mp4`）。 */
export function napCatVideoOriCandidates(thumbPath: unknown): string[] {
  if (typeof thumbPath !== 'string')
    return []
  const normalized = thumbPath.trim().replace(/\\/g, '/')
  const match = /^(.*\/nt_data\/Video\/[^/]+)\/(?:Thumb|ThumbTemp)\/([0-9A-Za-z]{16,})(?:_\d+)?\.(?:png|jpe?g|webp)$/i.exec(normalized)
  if (!match)
    return []
  return [`${match[1]}/Ori/${match[2]}.mp4`]
}

/**
 * 挂载点：`NAPCAT_NT_DATA_MOUNT` 优先（可指向 bind 或命名卷），否则用默认值。
 * 未挂载时这里只是「多试一次读不到」，不会让链路失败。
 */
export function napCatMediaMountRoot(): string {
  const configured = bunEnv?.NAPCAT_NT_DATA_MOUNT?.trim()
  if (configured && configured.startsWith('/'))
    return configured.replace(/\/+$/, '')
  return DEFAULT_NAPCAT_MEDIA_MOUNT
}

/**
 * 一个 NapCat 容器内路径的可读候选（按尝试顺序，去重）：
 *   ① 原路径（同路径挂载 / 命名卷共享时直接可读）
 *   ② `.../nt_data/...` 之后的部分拼到挂载点 —— **把 nt_data 目录挂进来**的推荐写法
 *      `/app/.config/QQ/nt_qq_x/nt_data/Ptt/2026-11/Ori/a.amr`
 *        → `/app/napcat-data/Ptt/2026-11/Ori/a.amr`
 *   ③ 整个 `/app/.config/QQ` 被挂到挂载点时：`<mount>/nt_qq_x/nt_data/Ptt/...`
 *
 * ② 和 ③ 都生成、都试一次：两种挂法都有人用，多一次 stat 比取不到媒体便宜得多。
 */
export function napCatMediaPathCandidates(path: unknown, mountRoot = napCatMediaMountRoot()): string[] {
  if (typeof path !== 'string' || !path.startsWith('/'))
    return []

  const candidates = [path]
  const markerIndex = path.indexOf(NT_DATA_MARKER)
  if (markerIndex >= 0) {
    // marker 末尾的 `/` 就是 `nt_data` 后的分隔符，mountRoot + `/Ptt/...`
    candidates.push(`${mountRoot}${path.slice(markerIndex + NT_DATA_MARKER.length - 1)}`)
  }
  if (path.startsWith(NAPCAT_QQ_PREFIX)) {
    // mountRoot ↔ `/app/.config/QQ`（整目录只读挂载）
    candidates.push(`${mountRoot}${path.slice(NAPCAT_QQ_PREFIX.length)}`)
  }

  return [...new Set(candidates)]
}

/**
 * 单个值 → NapCat 文件码（OneBot 段里 `file` 那种「不含目录、不含 scheme」的串）。
 * 传路径时取 basename —— NapCat 的回归目录里文件名就是文件码本身。
 */
export function mediaFileCodeOf(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim()
  if (!trimmed)
    return undefined
  // http(s)://、file://、data: 都不是文件码
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed))
    return undefined
  const base = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  if (!base || /\s/.test(base))
    return undefined
  return base
}

/**
 * 段里所有可能的文件码（按可信度排序）：
 *   `qq_file_code`（事件桥写回的原始值） → `file_id` → `file` → `path` 的 basename。
 * 视频额外猜一次「缩略图 → 本体」：`.../Thumb/<hash>_0.png` → `<hash>.mp4`
 * （NapCat 的 `element.fileName` 就是 `<hash>.mp4`）。
 * 视频的缩略图文件名本身**不进候选**：它永远不可能是视频本体，问了只会白跑一次 RPC。
 */
export function mediaFileCodeCandidates(
  data: Record<string, any> | undefined,
  kind: 'audio' | 'video' | 'file' | 'image' = 'file',
): string[] {
  if (!data)
    return []

  /** 缩略图命名：`<hash>_0.png` / `<hash>.jpg` 这类静态帧。 */
  const isStillThumb = (code: string) => /(?:_\d+)?\.(?:png|jpe?g|webp|gif|bmp)$/i.test(code)

  const codes: string[] = []
  const push = (value: unknown) => {
    const code = mediaFileCodeOf(value)
    if (!code)
      return
    if (kind === 'video' && isStillThumb(code))
      return
    if (!codes.includes(code))
      codes.push(code)
  }

  push(data.qq_file_code)
  push(data.file_id)
  push(data.fileId)
  push(data.file)
  push(data.path)

  if (kind === 'video') {
    for (const value of [data.path, data.file, data.url]) {
      if (typeof value !== 'string')
        continue
      const match = /([0-9A-Za-z]{16,})_\d+\.(?:png|jpe?g|webp)$/i.exec(value)
        ?? /([0-9A-Za-z]{16,})\.(?:png|jpe?g|webp)$/i.exec(value)
      if (match)
        push(`${match[1]}.mp4`)
    }
  }

  return codes
}

export const MAX_BASE64_DECODED_BYTES = 25 * 1024 * 1024

/** base64（含 `base64://`、`data:` 前缀）→ 字节；解不出或超过 25MB 上限返回 undefined。 */
export function bytesFromBase64(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || !value)
    return undefined

  let payload = value
  if (payload.startsWith('base64://')) {
    payload = payload.slice('base64://'.length)
  }
  else if (payload.startsWith('data:')) {
    const commaIndex = payload.indexOf(',')
    if (commaIndex < 0)
      return undefined
    payload = payload.slice(commaIndex + 1)
  }

  const normalized = payload.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!normalized || normalized.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized))
    return undefined

  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  const estimatedBytes = Math.floor((normalized.length * 3) / 4) - padding
  if (estimatedBytes <= 0 || estimatedBytes > MAX_BASE64_DECODED_BYTES)
    return undefined

  try {
    const bytes = new Uint8Array(Buffer.from(normalized, 'base64'))
    if (bytes.length === 0 || bytes.length > MAX_BASE64_DECODED_BYTES)
      return undefined
    return bytes
  }
  catch {
    return undefined
  }
}

/** NapCat 回包里的 base64 字段（`get_record` 的 `out_format` 分支一定带）。 */
export function pickBase64FromResponse(response: any): string | undefined {
  if (!response || typeof response !== 'object')
    return undefined

  for (const key of ['base64', 'data_base64', 'file_base64'] as const) {
    const value = (response as any)[key]
    // 短语音的 base64 本身就可能只有几十个字符，长度不做门槛，交给解码结果判定
    if (typeof value === 'string' && value.length > 0)
      return value
  }
  return undefined
}

/** 回包摘要（日志用）：不打印 base64 全文，只报关键字段。 */
export function describeNapCatResponse(response: any, limit = 120): string {
  if (response === null || response === undefined)
    return 'null'
  if (typeof response !== 'object')
    return typeof response

  const parts: string[] = []
  for (const [key, value] of Object.entries(response)) {
    if (typeof value === 'string')
      parts.push(`${key}=${value.length > limit ? `${value.slice(0, limit)}…(${value.length})` : value}`)
    else if (typeof value === 'number' || typeof value === 'boolean')
      parts.push(`${key}=${value}`)
    else if (value === null)
      parts.push(`${key}=null`)
    else
      parts.push(`${key}=<${Array.isArray(value) ? 'array' : typeof value}>`)
  }
  return parts.join(' ') || '{}'
}

const PNG_MAGIC = [0x89, 0x50, 0x4E, 0x47]
const JPEG_MAGIC = [0xFF, 0xD8, 0xFF]

/** 字节是不是图片（NapCat 有时把视频缩略图当「本体」回给调用方）。 */
export function looksLikeStillImage(bytes: Uint8Array | undefined): boolean {
  if (!bytes || bytes.length < 4)
    return false
  const startsWith = (magic: number[]) => magic.every((value, index) => bytes[index] === value)
  return startsWith(PNG_MAGIC) || startsWith(JPEG_MAGIC)
}
