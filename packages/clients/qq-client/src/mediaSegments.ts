/**
 * 入站媒体段的「NapCat 文件码」保护（语音 / 视频 / 文件）。
 *
 * 实证（NapCat 4.5.20，`research/_napcat_dist/napcat-4.5.20.mjs`）：
 *   - `pttElement` → `{ type:'record', data:{ file: <fileName>, path: <容器内 .amr 路径>, file_size } }`
 *     `file` 是 `FileNapCatOneBotUUID` 的 key（登记的就是 `element.fileName`），
 *     **只有这个值能让 `get_record` 重新找到消息元素**；`path` 指向 NapCat 容器内的
 *     `/app/.config/QQ/<nt_qq_*>/nt_data/Ptt/<月>/Ori/<fileName>`，别的容器读不到。
 *   - `videoElement` → `{ type:'video', data:{ file: <文件码>, path: <CDN 直链 或 缩略图路径>, url: 同上 } }`。
 *     `FileApi.getVideoUrl` 失败时 `path`/`url` 退成 `nt_data/Video/<月>/Thumb/<hash>_0.png`
 *     —— **缩略图不是视频本体**，拿它当视频发必然失败。
 *   - `image` 段通常自带公网直链（`multimedia.nt.qq.com.cn` / `gchat.qpic.cn`），不在本文件范围。
 *
 * 问题：NapLink 的 `hydrateMessage()`（= `hydrateMedia()`）对缺直链的段调 `get_file`，
 * 成功后把 **`data.url` 和 `data.file` 一起覆盖成 `get_file` 返回的容器内路径**。
 * 于是 `file` 里的文件码被抹掉 —— 之后 `get_record` / `get_file` 再也找不到元素，
 * 语音/视频只能永久降级成「[语音获取失败]」「[视频获取失败]」。
 *
 * 本文件在转换前快照文件码，水合之后再写回去：
 *   - `record`：`file = 文件码`，容器内路径放 `url`（转换器会同时保留 url/file 两个槽，
 *     挂载兜底时用得到）；
 *   - `video`：`file = 文件码`，非 http 的 `url` 一律丢掉 —— 那要么是缩略图、要么读不到，
 *     留着只会把缩略图当视频本体；
 *   - `file`：只补文件码，`url` 保持原样。
 * 有 http(s) 直链的段完全不碰（直连永远优先）。
 */

import { isHttpMediaUrl } from './mediaHydration.js'

/** 原始文件码写在段数据的哪个键上（下游取字节时优先用它）。 */
export const MEDIA_FILE_CODE_KEY = 'qq_file_code'
/** NapCat 容器内路径（挂载兜底用）。 */
export const MEDIA_LOCAL_PATH_KEY = 'qq_local_path'

/** 需要保护文件码的段类型（图片自带直链，不动）。 */
const CODE_TYPES = new Set(['record', 'audio', 'video', 'file'])

export interface MediaSegmentCodeSnapshot {
  type: string
  /** NapCat 文件码（`get_record` / `get_file` 的 `file` 参数）。 */
  code?: string
  /** 文件码是从哪个字段读出来的：只有 `file` 直给 / `path` 是 NapCat 容器路径时才写回。 */
  codeSource?: 'file' | 'file_id' | 'path'
  /** 段里原本的容器内路径（可能读不到）。 */
  localPath?: string
}

export interface RestoreMediaCodesResult {
  /** 写回文件码的段数。 */
  restored: number
  /** 被丢掉的、不可用的非 http 地址数（视频缩略图路径居多）。 */
  dropped: number
}

function basenameOf(value: string): string {
  return value.slice(value.lastIndexOf('/') + 1)
}

/** 是不是 NapCat 文件码：不含目录、不含 scheme、不含空白。 */
export function isMediaFileCode(value: unknown): boolean {
  if (typeof value !== 'string')
    return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('/') || /\s/.test(trimmed))
    return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed))
    return false
  return true
}

function isLocalPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !isHttpMediaUrl(value)
}

/** 段里最可信的文件码：`file`/`file_id` 直给，或 `path`/`file`/`url` 的 basename。 */
export function resolveMediaSegmentCode(data: Record<string, any> | undefined): string | undefined {
  return resolveMediaSegmentCodeWithSource(data).code
}

type MediaCodeSource = 'file' | 'file_id' | 'path'

function resolveMediaSegmentCodeWithSource(
  data: Record<string, any> | undefined,
): { code?: string, source?: MediaCodeSource } {
  if (!data)
    return {}

  for (const key of ['file', 'file_id', 'fileId'] as const) {
    const value = (data as any)[key]
    if (isMediaFileCode(value))
      return { code: (value as string).trim(), source: key === 'file' ? 'file' : 'file_id' }
  }
  for (const key of ['path', 'file', 'url'] as const) {
    const value = (data as any)[key]
    if (typeof value !== 'string' || !value)
      continue
    const base = basenameOf(value)
    if (isMediaFileCode(base))
      return { code: base, source: 'path' }
  }
  return {}
}

function resolveSegmentLocalPath(data: Record<string, any>): string | undefined {
  for (const key of ['path', 'file', 'url'] as const) {
    const value = (data as any)[key]
    if (isLocalPath(value))
      return value
  }
  return undefined
}

/**
 * `file` 是否已经被水合覆盖成 NapCat 容器内的绝对路径（或干脆没了）。
 * 只看绝对路径：段里本来给相对路径 / 本来就是文件码的，一律不动。
 */
function wasClobberedByHydration(value: unknown): boolean {
  if (typeof value === 'string' && value.startsWith('/'))
    return true
  return value === undefined || value === null || value === ''
}

/**
 * 转换（+ 水合）之前快照文件码。返回以段对象为键的 Map —— 水合是就地改
 * `segment.data`，段对象本身不变，所以调用方可以拿同一批对象写回。
 */
export function snapshotMediaSegmentCodes(
  segments: any[] | undefined,
): Map<any, MediaSegmentCodeSnapshot> {
  const snapshot = new Map<any, MediaSegmentCodeSnapshot>()
  if (!Array.isArray(segments))
    return snapshot

  for (const segment of segments) {
    const type = segment?.type
    const data = segment?.data
    if (typeof type !== 'string' || !CODE_TYPES.has(type) || !data || typeof data !== 'object')
      continue

    const { code, source } = resolveMediaSegmentCodeWithSource(data)
    const localPath = resolveSegmentLocalPath(data)
    if (!code && !localPath)
      continue

    snapshot.set(segment, { type, code, codeSource: source, localPath })
  }
  return snapshot
}

/**
 * 水合之后把文件码写回（就地修改段数据），并清掉不能用的非 http 地址。
 * 有 http(s) 直链的段直接跳过：直连永远优先，没必要动。
 */
export function restoreMediaSegmentCodes(
  segments: any[] | undefined,
  snapshot: Map<any, MediaSegmentCodeSnapshot>,
): RestoreMediaCodesResult {
  const result: RestoreMediaCodesResult = { restored: 0, dropped: 0 }
  if (!Array.isArray(segments) || snapshot.size === 0)
    return result

  for (const segment of segments) {
    const saved = snapshot.get(segment)
    if (!saved)
      continue
    const data = segment?.data
    if (!data || typeof data !== 'object')
      continue

    // 水合拿到了公网直链：直连优先，什么都不动
    if (isHttpMediaUrl(data.url) || isHttpMediaUrl(data.file))
      continue

    if (saved.localPath)
      (data as any)[MEDIA_LOCAL_PATH_KEY] = saved.localPath

    // 只在「文件码确实被水合覆盖成容器内绝对路径」时写回：
    //   - 段里本来就是文件码 → 不写（避免把老数据改形）；
    //   - 段里本来给的是相对路径 / 普通本地路径（不是 NapCat 的 nt_data 路径）→ 不写；
    //   - 只有 `file` 直给的文件码（语音/视频的真实情形），或 `path` 是 nt_data 容器路径时，
    //     才把被抹掉的码写回 `file`。
    const clobbered = wasClobberedByHydration((data as any).file)
    const fromFile = saved.codeSource === 'file'
    const fromNtDataPath = saved.codeSource === 'path' && Boolean(saved.localPath?.includes('/nt_data/'))
    if (saved.code && clobbered && (fromFile || fromNtDataPath)) {
      ;(data as any).file = saved.code
      result.restored += 1
    }
    if (saved.code)
      (data as any)[MEDIA_FILE_CODE_KEY] = saved.code

    if (saved.type === 'file')
      continue

    if (saved.type === 'record' || saved.type === 'audio') {
      // 语音：url 槽留给容器内路径（挂载兜底），file 槽留给文件码
      if (saved.localPath) {
        ;(data as any).url = saved.localPath
      }
      else if (!isHttpMediaUrl(data.url)) {
        delete (data as any).url
        result.dropped += 1
      }
      continue
    }

    // 视频：只剩「url + file 同一个槽」的语义，槽里必须是文件码。
    // 非 http 的 url（缩略图路径 / 容器内路径）留着就会被当成视频本体。
    if (!isHttpMediaUrl(data.url)) {
      delete (data as any).url
      result.dropped += 1
    }
  }

  return result
}
