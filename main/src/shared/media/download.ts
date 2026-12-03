import type { BunFileIO } from '@napgram/runtime-kit'
import type { MediaDownloader, MediaIoDeps } from './types.js'
import { runtimeFileIO } from '@napgram/runtime-kit'
import {
  fetchQqMedia,
  isQqMediaUrl,
  normalizeMediaUrl,
  QQ_MEDIA_DIRECT_TIMEOUT_MS,
  QQ_MEDIA_MAX_DOWNLOAD_BYTES,
  readResponseBytesWithLimit,
} from '../utils/qqMediaFetch.js'

/**
 * HTTP(S) 取字节的**唯一实现**。
 *
 * 以前有三份：
 *   ① `MediaFeature.downloadMedia`（本地路径 / 30s 裸 fetch）
 *   ② `MediaFeature.downloadDirect`（QQ CDN → 8s 带 Referer 重试，其余走 ①）
 *   ③ `FileNormalizer.downloadHttp` + `MediaPreparer` 里的 `new Uint8Array(await (await fetch(url)).arrayBuffer())`
 * 三份的超时、Referer、错误文案都不同，修一份漏两份。现在全部收敛到本文件，
 * 三条语义各保留一个入口（**行为与改造前逐字一致**）：
 *   - `downloadMediaBytes`   = ①（非 QQ CDN 的慢通道 / 本地路径）
 *   - `downloadMediaDirect`  = ②（QQ CDN 8s，失败不重试其它通道）
 *   - `fetchRemoteMediaBytes` = ③（FileNormalizer 的「有网关走慢通道、没网关走 8s 直连」）
 *   - `fetchMediaBytesLoose` = ③里那个没有超时/状态码检查的裸 fetch（历史兜底）
 */

/** ① 的慢通道预算：30s。TG 侧临时文件 URL 走这里，不能被 8s 掐断。 */
export const MEDIA_HTTP_TIMEOUT_MS = 30_000

/**
 * ① 原 `MediaFeature.downloadMedia`：本地绝对路径直接读（`.amr` 空文件时优先 `.amr.wav`），
 * 其余按 30s 裸 fetch 下载。错误原样抛出（调用方靠 catch 决定占位文案）。
 */
export async function downloadMediaBytes(url: string, deps: MediaIoDeps = {}): Promise<Uint8Array> {
  const fileIO: BunFileIO = deps.fileIO ?? runtimeFileIO
  const { logger } = deps
  try {
    logger?.debug?.(`Downloading media from: ${url}`)

    // Handle local file paths
    if (url.startsWith('/')) {
      try {
        const stat = await fileIO.stat(url)
        if (stat.size === 0 && url.endsWith('.amr')) {
          const wavPath = `${url}.wav`
          try {
            const wavStat = await fileIO.stat(wavPath)
            if (wavStat.size > 0) {
              return new Uint8Array(await fileIO.readBytes(wavPath))
            }
          }
          catch {
            // ignore
          }
        }
        return new Uint8Array(await fileIO.readBytes(url))
      }
      catch (error) {
        logger?.warn?.(`Local file not accessible: ${url}`, error)
        // Fallback to fetch if it's somehow a URL starting with / (unlikely but safe)
        // Actually, if it starts with /, fetch will fail. So just throw.
        throw error
      }
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), MEDIA_HTTP_TIMEOUT_MS)

    try {
      const response = await fetch(url, {
        signal: controller.signal,
      })

      if (!response.ok) {
        throw new Error(`Download failed: ${response.status} ${response.statusText}`)
      }

      return await readResponseBytesWithLimit(response, QQ_MEDIA_MAX_DOWNLOAD_BYTES)
    }
    finally {
      clearTimeout(timeoutId)
    }
  }
  catch (error) {
    logger?.error?.('Failed to download media:', error)
    throw error
  }
}

/**
 * ② 原 `MediaFeature.downloadDirect`：QQ 系 CDN 走 8s 直连（403 补 Referer 再试一次），
 * 其它地址（TG 一侧的临时文件 URL）保持 ① 的 30s 慢通道。
 */
export async function downloadMediaDirect(url: string, deps: MediaIoDeps = {}): Promise<Uint8Array> {
  if (!isQqMediaUrl(url))
    return await downloadMediaBytes(url, deps)
  return await fetchQqMedia(url, {
    timeoutMs: QQ_MEDIA_DIRECT_TIMEOUT_MS,
    logger: deps.logger as any,
    label: deps.label ?? 'MediaFeature',
  })
}

/**
 * ③ 原 `FileNormalizer.downloadHttp`：先归一化，再「非 QQ CDN 且有网关 → 慢通道，
 * 其余 → 8s 直连」。
 *
 * `slowChannel` 就是原来的 `Boolean(media)`：网关缺失时连 `downloadMedia` 都调不到，
 * 只能退回 8s 直连 —— 这个差异必须保留（少了它，插件加载顺序一变就会多出 22s 等待）。
 */
export async function fetchRemoteMediaBytes(
  url: string,
  deps: MediaIoDeps & { slowChannel?: boolean, download?: MediaDownloader } = {},
): Promise<Uint8Array> {
  const target = normalizeMediaUrl(url) ?? url
  // 慢通道永远是「调用方给的下载器」（线上就是 MediaFeature.downloadMedia，
  // 也就是本文件的 downloadMediaBytes）；没给才用底包自己那份。
  const slowChannel = deps.download ?? ((target: string) => downloadMediaBytes(target, deps))
  if (deps.slowChannel && !isQqMediaUrl(target))
    return await slowChannel(target)
  return await fetchQqMedia(target, {
    timeoutMs: QQ_MEDIA_DIRECT_TIMEOUT_MS,
    logger: deps.logger as any,
    label: deps.label ?? 'FileNormalizer',
  })
}

/**
 * ③的裸 fetch 兜底（原来散在 `MediaPreparer.loadAnimationSource` /
 * `ensureBufferOrPath` 里）：没有超时、没有状态码检查、错误也不包装。
 * 语义难看但**线上就是这条**，结构改造不动它。
 */
export async function fetchMediaBytesLoose(url: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetch(url)).arrayBuffer())
}
