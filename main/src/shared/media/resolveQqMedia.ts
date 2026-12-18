import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaIoDeps, MediaKind, MediaSource } from './types.js'
import type { NapCatMediaClient } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import {
  describeMediaSource,
  fetchQqMedia,
  MediaFetchError,
  normalizeMediaUrl,
  QQ_MEDIA_DIRECT_TIMEOUT_MS,
  QQ_MEDIA_VIDEO_TIMEOUT_MS,
  resolveNapCatFileId,
} from '../utils/qqMediaFetch.js'
import { errorMessage } from '../utils/errors.js'
import { isNapCatThumbnailPath, mediaFileCodeCandidates, napCatVideoOriCandidates } from '../utils/napcatMedia.js'
import { downloadMediaDirect } from './download.js'
import { fetchMediaByCode, fetchNapCatFileById, findReadableNapCatPath } from './napcat.js'

/**
 * **QQ → TG 方向取媒体的唯一入口。**
 *
 * 一条消息里的图片 / 视频 / 语音，无论从 `MediaFeature.processImage` 进来，还是从
 * `forward/senders/FileNormalizer.resolveMediaInput` 进来，最终都落到这一个函数上。
 * 以前这套顺序（直连 → 挂载路径 → NapCat 文件码 → 放弃）只在 `MediaFeature` 里，
 * 而 senders 侧另有一条「MediaFeature 不在就自己 fetch」的分支 —— 于是语音的
 * `get_record(out_format=mp3)` 修在一边、线上走另一边。
 *
 * 取字节顺序（**与改造前逐字一致**）：
 *   ① 段内公网直链 → fetch（图片/语音 8s、视频 20s），成功即完全绕过 NapCat
 *   ② NapCat 与 NapGram 共卷/挂载时可读的本地路径（容器内前缀会换成挂载点再试）
 *   ③ 语音 / 视频：按 NapCat 文件码要本体
 *      语音 `get_record`（带 `out_format=mp3`，NapCat 一定回 base64）
 *      视频 `get_file`（CDN 直链 / base64 / 容器内真实视频路径）
 *      图片 `get_file`（8s 超时、只试 1 次）
 *   ④ 放弃：抛 MediaFetchError，由上层发可见占位 + warn（绝不静默丢图）
 */
export interface QqMediaSourceDeps extends MediaIoDeps {
  /** NapCat / IQQClient：只做特性探测，不假设方法齐全。 */
  client: NapCatMediaClient
}

export async function resolveQqMedia(
  content: { data?: Record<string, any> } & Record<string, any>,
  kind: MediaKind,
  source: QqMediaSourceDeps,
): Promise<MediaSource> {
  const fileIO: BunFileIO = source.fileIO ?? runtimeFileIO
  const deps: MediaIoDeps = { fileIO, logger: source.logger, label: source.label }
  const client = source.client
  const { logger } = deps
  const data = (content.data ?? {}) as Record<string, any>
  const startedAt = Date.now()
  const failures: string[] = []

  if (data.file instanceof Uint8Array && data.file.length > 0)
    return data.file

  // 视频体积比图片大一个量级，直连预算放宽到 20s（图片/语音仍是 8s）
  const directTimeoutMs = kind === 'video' ? QQ_MEDIA_VIDEO_TIMEOUT_MS : QQ_MEDIA_DIRECT_TIMEOUT_MS

  // ① 段内公网直链（NapCat 容器内的 file 路径与本进程无关，直链才是通用解）
  const directUrl = normalizeMediaUrl(data.url) ?? normalizeMediaUrl(data.file) ?? normalizeMediaUrl(data.path)
  if (directUrl) {
    try {
      const buffer = await fetchQqMedia(directUrl, {
        timeoutMs: directTimeoutMs,
        logger: logger as any,
        label: kind,
      })
      return buffer
    }
    catch (error) {
      failures.push(`direct: ${errorMessage(error)}`)
      const hasFallback = Boolean(resolveNapCatFileId(data))
        || [data.file, data.url, data.path].some(v => typeof v === 'string' && v.startsWith('/'))
      logger?.warn?.(
        hasFallback
          ? `[${kind}] direct download failed after ${Date.now() - startedAt}ms (${describeMediaSource(data)}), falling back to NapCat get_file`
          : `[${kind}] direct download failed after ${Date.now() - startedAt}ms (${describeMediaSource(data)})`,
      )
    }
  }

  // NapCat 录音会生成 .amr 与 .amr.wav，优先用可读的 wav
  // （挂载兜底时 url 里是 NapCat 的容器内路径，也要一起试）
  if (kind === 'audio') {
    for (const candidate of [data.file, data.url]) {
      if (typeof candidate !== 'string' || !candidate.endsWith('.amr'))
        continue
      const wavPath = `${candidate}.wav`
      try {
        await fileIO.access(wavPath)
        return wavPath
      }
      catch {
        // try the next candidate
      }
    }
  }

  // ② 本地可读路径：先原样读，再按 `NAPCAT_NT_DATA_MOUNT` 换前缀读
  //    （NapCat 与 NapGram 共卷时命中；未挂载时这里必然失败，直接进 ③）
  const thumbCandidates: string[] = []
  for (const candidate of [data.file, data.url, data.path]) {
    if (typeof candidate !== 'string' || !candidate.startsWith('/'))
      continue
    // 绝不把 NapCat 缩略图（如 Video/.../Thumb/<hash>_0.png 或 File/Thumb/..._750.jpg）直接当本体读出
    if (isNapCatThumbnailPath(candidate)) {
      thumbCandidates.push(candidate)
      failures.push(`local: ${candidate} skipped (thumbnail path)`)
      continue
    }
    const readable = await findReadableNapCatPath(candidate, deps)
    if (readable)
      return readable
    failures.push(`local: ${candidate} unreadable (mount nt_data at NAPCAT_NT_DATA_MOUNT?)`)
  }

  // ③ 语音 / 视频：段里只有 NapCat 容器内的路径或缩略图，本体得回问 NapCat
  if (kind === 'audio' || kind === 'video') {
    const codes = mediaFileCodeCandidates(data, kind)
    if (codes.length === 0)
      failures.push('segment carries no NapCat file code')
    for (const code of codes) {
      const found = await fetchMediaByCode(client, kind, code, failures, deps)
      if (found)
        return found
    }
    // 兜底：get_file 也拿不到时，尝试从视频缩略图路径推导同目录 Ori/<hash>.mp4
    if (kind === 'video') {
      for (const thumb of thumbCandidates) {
        for (const oriCandidate of napCatVideoOriCandidates(thumb)) {
          const readableOri = await findReadableNapCatPath(oriCandidate, deps)
          if (readableOri)
            return readableOri
        }
      }
    }
  }
  else {
    // ③ NapCat get_file（8s、1 次）
    const fileId = resolveNapCatFileId(data)
    if (fileId && fileId !== directUrl) {
      const fetched = await fetchNapCatFileById(client, fileId, deps)
      if (fetched.buffer && fetched.buffer.length > 0)
        return fetched.buffer
      if (fetched.path)
        return fetched.path
      if (fetched.url) {
        try {
          return await downloadMediaDirect(fetched.url, deps)
        }
        catch (error) {
          failures.push(`napcat-url: ${errorMessage(error)}`)
        }
      }
      failures.push(`napcat get_file(${fileId}): no usable source`)
    }
  }

  const elapsedMs = Date.now() - startedAt
  const target = directUrl ?? resolveNapCatFileId(data) ?? describeMediaSource(data)
  const reason = failures.join(' | ') || 'no source'
  logger?.warn?.(
    `[${kind}] media source unavailable after ${elapsedMs}ms: ${target} (${reason})`,
  )
  // 真实原因必须一路带到 MediaFetchError 上：上层日志只会打这一行
  throw new MediaFetchError(`No ${kind} source available: ${target} (${reason})`, { url: target, elapsedMs })
}
