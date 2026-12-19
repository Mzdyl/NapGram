import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaIoDeps, MediaKind, NapCatFileResult, NapCatMediaClient } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import {
  bytesFromBase64,
  describeNapCatResponse,
  isNapCatThumbnailPath,
  looksLikeStillImage,
  mediaFileCodeCandidates,
  napCatMediaPathCandidates,
  pickBase64FromResponse,
} from '../utils/napcatMedia.js'
import {
  normalizeMediaUrl,
  QQ_MEDIA_MAX_DOWNLOAD_BYTES,
  QQ_MEDIA_NAPCAT_TIMEOUT_MS,
  resolveNapCatFileId,
  withTimeout,
} from '../utils/qqMediaFetch.js'
import { errorMessage } from '../utils/errors.js'
import { downloadMediaDirect } from './download.js'

/**
 * 向 NapCat 要字节的**唯一实现**（QQ→TG 方向）。
 *
 * 改造前这些函数全是 `MediaFeature` 的私有方法，`forward/senders` 只能通过
 * `media.fetchFileById(...)` / `media.processAudio(...)` 这类**整个网关**的入口间接用到，
 * 于是任何一处想「自己也取一次」就只能复制一遍 —— 复制品之间已经出现过不一致。
 *
 * 现在它们在这里，`MediaFeature` 与 senders 都只是调用方。
 *
 * 铁律（照抄原注释，别改）：
 *  - `get_file` 在 NapCat 侧会走 `downloadRichMedia`，NTEvent 卡死时单次要 33s、
 *    Naplink 还会重试 3 次（≈2 分钟）。所以强制 8s 预算 + 只调用 1 次。
 *  - 语音段**只有**容器内 `.amr` 路径（没有直链），必须用 `get_record(out_format=mp3)`
 *    回问；视频段拿不到 CDN 时给的是缩略图路径，**绝不把缩略图当本体**。
 */

function isNapLinkStreamTempFile(filePath: string | undefined): filePath is string {
  return typeof filePath === 'string' && filePath.startsWith('/tmp/') && filePath.endsWith('-naplink.download')
}

async function cleanupNapLinkStreamTempFile(fileIO: BunFileIO, filePath: string | undefined): Promise<void> {
  if (!isNapLinkStreamTempFile(filePath))
    return
  await fileIO.remove(filePath, { force: true }).catch(() => {})
}

async function readLocalFileBytesWithLimit(fileIO: BunFileIO, filePath: string): Promise<Uint8Array> {
  const stat = await fileIO.stat(filePath).catch(() => undefined)
  if (stat && typeof stat.size === 'number' && stat.size > QQ_MEDIA_MAX_DOWNLOAD_BYTES) {
    throw new Error(`Local media file exceeds max size (${stat.size} > ${QQ_MEDIA_MAX_DOWNLOAD_BYTES} bytes): ${filePath}`)
  }
  const bytes = new Uint8Array(await fileIO.readBytes(filePath))
  if (bytes.byteLength > QQ_MEDIA_MAX_DOWNLOAD_BYTES) {
    throw new Error(`Local media file exceeds max size (${bytes.byteLength} > ${QQ_MEDIA_MAX_DOWNLOAD_BYTES} bytes): ${filePath}`)
  }
  return bytes
}

/** 原路径 + 挂载点换前缀，第一个可读的就返回。 */
export async function findReadableNapCatPath(
  path: string,
  deps: MediaIoDeps = {},
): Promise<string | undefined> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  for (const candidate of napCatMediaPathCandidates(path)) {
    try {
      await fileIO.access(candidate)
      return candidate
    }
    catch {
      // try next candidate
    }
  }
  return undefined
}

/** 一次带 8s 预算的 NapCat 媒体调用；抛错保留 NapCat 的原始原因。 */
export async function callNapCatMediaApi(
  client: NapCatMediaClient,
  method: string,
  params: Record<string, any>,
  label: string,
): Promise<any> {
  const qq: any = client as any
  const budget = { timeoutMs: QQ_MEDIA_NAPCAT_TIMEOUT_MS, retries: 0 }

  if (typeof qq.callApiWithOptions === 'function')
    return await withTimeout(Promise.resolve(qq.callApiWithOptions(method, params, budget)), budget.timeoutMs, label)

  if (method === 'get_record' && typeof qq.getRecord === 'function')
    return await withTimeout(Promise.resolve(qq.getRecord(params.file, params.out_format, budget)), budget.timeoutMs, label)

  if (method === 'get_file' && typeof qq.getFile === 'function') {
    // get_file 在 NapCatAdapter 里会吞错返回 null，这里把「空响应」也变成一次失败记录
    const response = await withTimeout(Promise.resolve(qq.getFile(params.file, budget)), budget.timeoutMs, label)
    if (!response)
      throw new Error('get_file returned null')
    return response
  }

  if (typeof qq.callApi === 'function')
    return await withTimeout(Promise.resolve(qq.callApi(method, params)), budget.timeoutMs, label)

  throw new Error(`qq client has no ${method} channel`)
}

/** 有些封装会把回包再包一层 `{ status, retcode, data }`。 */
export function unwrapNapCatPayload(response: any): any {
  if (
    response
    && typeof response === 'object'
    && !(response instanceof Uint8Array)
    && response.data
    && typeof response.data === 'object'
    && !(response.data instanceof Uint8Array)
  ) {
    return response.data
  }
  return response
}

/** NapCat 回包 → 字节或可读路径；每种失败都往 failures 里留一句真实原因。 */
export async function sourceFromNapCatResponse(
  response: any,
  kind: 'audio' | 'video',
  label: string,
  failures: string[],
  deps: MediaIoDeps = {},
): Promise<Uint8Array | string | undefined> {
  const { logger } = deps
  const payload = unwrapNapCatPayload(response)

  if (!payload || typeof payload !== 'object') {
    failures.push(`${label}: empty response`)
    return undefined
  }

  const base64 = pickBase64FromResponse(payload)
  if (base64) {
    const bytes = bytesFromBase64(base64)
    if (bytes && bytes.length > 0) {
      // 视频拿到的若是静帧（PNG/JPEG），那是缩略图不是本体，宁可报错也不发出去
      if (kind === 'video' && looksLikeStillImage(bytes)) {
        failures.push(`${label}: NapCat returned a still image (thumbnail), not the video body`)
      }
      else {
        logger?.info?.(`[${kind}] ${label} → ${bytes.length} bytes (base64)`)
        return bytes
      }
    }
    else {
      failures.push(`${label}: undecodable base64 (${base64.length} chars)`)
    }
  }

  const httpUrl = normalizeMediaUrl(payload.url)
  if (httpUrl) {
    try {
      const buffer = await downloadMediaDirect(httpUrl, deps)
      logger?.info?.(`[${kind}] ${label} → ${buffer.length} bytes (url ${httpUrl.slice(0, 80)})`)
      return buffer
    }
    catch (error) {
      failures.push(`${label} url: ${errorMessage(error)}`)
    }
  }

  for (const key of ['file', 'path', 'url'] as const) {
    const value = (payload as any)[key]
    if (typeof value !== 'string' || !value.startsWith('/'))
      continue
    // 缩略图目录/命名不进视频候选：`.../Thumb/xxx_0.png` 不是视频本体
    if (kind === 'video' && isNapCatThumbnailPath(value)) {
      failures.push(`${label}: ${key}=${value} is a thumbnail, not the video body`)
      continue
    }
    const readable = await findReadableNapCatPath(value, deps)
    if (readable) {
      logger?.info?.(`[${kind}] ${label} → local ${readable}`)
      return readable
    }
    failures.push(
      `${label}: ${key}=${value} not readable from this container `
      + `(mount NapCat nt_data at NAPCAT_NT_DATA_MOUNT to use it)`,
    )
  }

  failures.push(`${label}: no base64/http/readable path in response (${describeNapCatResponse(payload)})`)
  return undefined
}

/**
 * 按 NapCat 文件码取语音 / 视频本体。
 *
 * 语音：`get_record(file, out_format='mp3')` —— NapCat 4.5.20 的 `GetRecord` 在有
 * `out_format` 时会 silk 解码 + ffmpeg 转码，并**无条件**把结果放进 `base64`
 * （不需要开 `enableLocalFile2Url`）。拿到 mp3 字节后由 AudioConverter 转 ogg/opus。
 * 视频：`get_file(file)` —— 返回 CDN 直链 / （开了 enableLocalFile2Url 时的）base64 /
 * 容器内真实视频路径（可配合 nt_data 只读挂载读出来）。**绝不把缩略图当本体**。
 */
export async function fetchMediaByCode(
  client: NapCatMediaClient,
  kind: 'audio' | 'video',
  code: string,
  failures: string[],
  deps: MediaIoDeps = {},
): Promise<Uint8Array | string | undefined> {
  const attempts = kind === 'audio'
    ? [
        { method: 'get_record', params: { file: code, out_format: 'mp3' }, label: `get_record(${code}, mp3)` },
        { method: 'get_record', params: { file: code }, label: `get_record(${code})` },
        { method: 'get_file', params: { file: code }, label: `get_file(${code})` },
      ]
    : [
        { method: 'get_file', params: { file: code }, label: `get_file(${code})` },
        { method: 'get_record', params: { file: code }, label: `get_record(${code})` },
      ]

  for (const attempt of attempts) {
    let response: any
    try {
      response = await callNapCatMediaApi(client, attempt.method, attempt.params, attempt.label)
    }
    catch (error) {
      failures.push(`${attempt.label}: ${errorMessage(error)}`)
      continue
    }

    const source = await sourceFromNapCatResponse(response, kind, attempt.label, failures, deps)
    if (source)
      return source
  }

  // 兜底：跨容器部署（如 napcat2 / napcat3 无共享挂载且未开 enableLocalFile2Url）走流式下载
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  const qq: any = client as any
  const { logger } = deps

  const readStreamResult = async (streamed: any, label: string): Promise<Uint8Array | undefined> => {
    const local = streamed?.path
    if (!local || typeof local !== 'string')
      return undefined
    if (kind === 'video' && isNapCatThumbnailPath(local)) {
      failures.push(`${label}: stream returned thumbnail path (${local}), not the video body`)
      return undefined
    }
    try {
      const readable = (await findReadableNapCatPath(local, deps)) ?? local
      const bytes = await readLocalFileBytesWithLimit(fileIO, readable)
      if (bytes.length === 0)
        return undefined
      if (kind === 'video' && looksLikeStillImage(bytes)) {
        failures.push(`${label}: stream returned a still image (thumbnail), not the video body`)
        return undefined
      }
      logger?.info?.(`[${kind}] ${label} → ${bytes.length} bytes (stream)`)
      return bytes
    }
    finally {
      await cleanupNapLinkStreamTempFile(fileIO, local)
    }
  }

  if (kind === 'audio' && typeof qq.downloadFileRecordStreamToFile === 'function') {
    const label = `downloadFileRecordStreamToFile(${code})`
    try {
      const streamed = await withTimeout(
        Promise.resolve(qq.downloadFileRecordStreamToFile(code, 'mp3', { chunkSize: 64 * 1024 })),
        QQ_MEDIA_NAPCAT_TIMEOUT_MS,
        label,
      )
      const bytes = await readStreamResult(streamed, label)
      if (bytes)
        return bytes
    }
    catch (error) {
      failures.push(`${label}: ${errorMessage(error)}`)
    }
  }

  if (typeof qq.downloadFileStreamToFile === 'function') {
    const label = `downloadFileStreamToFile(${code})`
    try {
      const streamed = await withTimeout(
        Promise.resolve(qq.downloadFileStreamToFile(code, { chunkSize: 64 * 1024 })),
        QQ_MEDIA_NAPCAT_TIMEOUT_MS,
        label,
      )
      const bytes = await readStreamResult(streamed, label)
      if (bytes)
        return bytes
    }
    catch (error) {
      failures.push(`${label}: ${errorMessage(error)}`)
    }
  }
  else if (typeof qq.callApi === 'function') {
    const label = `download_file_stream(${code})`
    try {
      const response = await callNapCatMediaApi(
        client,
        'download_file_stream',
        { file: code, chunk_size: 64 * 1024 },
        label,
      )
      const source = await sourceFromNapCatResponse(response, kind, label, failures, deps)
      if (source)
        return source
    }
    catch (error) {
      failures.push(`${label}: ${errorMessage(error)}`)
    }
  }

  return undefined
}

/**
 * 通过 NapCat file_id 获取文件（兜底：naplink get_file / download_file）。
 *
 * 8s 预算 + 只调用 1 次，超时就当失败交给调用方发占位，绝不让转发链路陪着卡
 * （见文件头铁律）。
 */
export async function fetchNapCatFileById(
  client: NapCatMediaClient,
  fileId: string,
  deps: MediaIoDeps = {},
): Promise<NapCatFileResult> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  const { logger } = deps
  const normalizedId = fileId.replace(/^\//, '')
  const qq: any = client as any
  try {
    let res: any = null
    if (typeof qq.getFile === 'function') {
      res = await withTimeout(
        Promise.resolve(qq.getFile(normalizedId, { timeoutMs: QQ_MEDIA_NAPCAT_TIMEOUT_MS, retries: 0 })),
        QQ_MEDIA_NAPCAT_TIMEOUT_MS,
        `get_file(${normalizedId})`,
      )
    }
    else if (typeof qq.callApi === 'function') {
      res = await withTimeout(
        Promise.resolve(qq.callApi('get_file', { file: normalizedId })).catch(() => null),
        QQ_MEDIA_NAPCAT_TIMEOUT_MS,
        `get_file(${normalizedId})`,
      )
    }

    if (res) {
      if (res.data instanceof Uint8Array) {
        return { buffer: res.data }
      }

      const payload = unwrapNapCatPayload(res)
      if (payload && typeof payload === 'object') {
        if (payload.data instanceof Uint8Array) {
          return { buffer: payload.data }
        }

        const base64 = pickBase64FromResponse(payload)
        if (base64) {
          const bytes = bytesFromBase64(base64)
          if (bytes && bytes.length > 0) {
            return { buffer: bytes }
          }
        }

        const fileUrl = payload.url || payload.file || payload.path
        if (fileUrl) {
          // http 直链：优先直接下载；失败再尝试 download_file（要求传入 url，而不是 file_id）
          if (typeof fileUrl === 'string' && /^https?:\/\//.test(fileUrl)) {
            try {
              return { buffer: await downloadMediaDirect(fileUrl, deps), url: fileUrl }
            }
            catch (error) {
              const downloaded
                = typeof qq.downloadFile === 'function'
                  ? await qq.downloadFile(fileUrl, 3).catch(() => null)
                  : typeof qq.callApi === 'function'
                    ? await qq.callApi('download_file', { url: fileUrl, thread_count: 3 }).catch(() => null)
                    : null
              const downloadedPayload = unwrapNapCatPayload(downloaded)
              const local = downloadedPayload?.file || downloadedPayload?.path
              if (local && typeof local === 'string') {
                const readable = (await findReadableNapCatPath(local, deps)) ?? local
                try {
                  return { buffer: await readLocalFileBytesWithLimit(fileIO, readable), path: readable }
                }
                catch {
                  // ignore
                }
              }
              throw error
            }
          }

          // 本地路径（兼容跨容器挂载路径映射；忽略 Thumb 缩略图避免把预览图当成文件/视频本体）
          if (typeof fileUrl === 'string' && fileUrl.startsWith('/') && !isNapCatThumbnailPath(fileUrl)) {
            const readable = await findReadableNapCatPath(fileUrl, deps)
            if (readable) {
              try {
                const stat = await fileIO.stat(readable).catch(() => undefined)
                if (stat && typeof stat.size === 'number' && stat.size > QQ_MEDIA_MAX_DOWNLOAD_BYTES) {
                  // 大文件不读进内存，直接返回路径交给上层做磁盘流式上传或超限提示
                  return { path: readable }
                }
                return { buffer: await readLocalFileBytesWithLimit(fileIO, readable), path: readable }
              }
              catch {
                // fallthrough
              }
            }
          }
        }
      }
    }

    // 最后兜底：NapCat 流式下载（不依赖外部 URL 可达）
    if (typeof qq.downloadFileStreamToFile === 'function') {
      const streamed = await withTimeout(
        Promise.resolve(qq.downloadFileStreamToFile(normalizedId, { chunkSize: 64 * 1024 })),
        QQ_MEDIA_NAPCAT_TIMEOUT_MS,
        `downloadFileStreamToFile(${normalizedId})`,
      ).catch(() => null)
      const local = streamed?.path
      if (local && typeof local === 'string') {
        try {
          const readable = (await findReadableNapCatPath(local, deps)) ?? local
          return { buffer: await readLocalFileBytesWithLimit(fileIO, readable), path: readable }
        }
        catch {
          // ignore
        }
        finally {
          await cleanupNapLinkStreamTempFile(fileIO, local)
        }
      }
    }
    else if (typeof qq.callApi === 'function') {
      const streamRes = await withTimeout(
        Promise.resolve(qq.callApi('download_file_stream', { file: normalizedId, chunk_size: 64 * 1024 })).catch(() => null),
        QQ_MEDIA_NAPCAT_TIMEOUT_MS,
        `download_file_stream(${normalizedId})`,
      )
      const streamPayload = unwrapNapCatPayload(streamRes)
      const base64 = pickBase64FromResponse(streamPayload)
      if (base64) {
        const bytes = bytesFromBase64(base64)
        if (bytes && bytes.length > 0)
          return { buffer: bytes }
      }
      const local = streamPayload?.path || streamPayload?.file
      if (local && typeof local === 'string') {
        try {
          const readable = (await findReadableNapCatPath(local, deps)) ?? local
          return { buffer: await readLocalFileBytesWithLimit(fileIO, readable), path: readable }
        }
        catch {
          // ignore
        }
        finally {
          await cleanupNapLinkStreamTempFile(fileIO, local)
        }
      }
    }
  }
  catch (err) {
    logger?.warn?.(err, `Failed to fetch file by id=${fileId}`)
  }
  return {}
}

/** 段里的文件码候选（语音 / 视频取本体用）；导出给调用方的失败信息共用。 */
export { mediaFileCodeCandidates, resolveNapCatFileId }

/** QQ→TG 取字节时「这条段到底带了什么」的日志描述。 */
export type { MediaKind }
