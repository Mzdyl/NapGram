import type { AudioContent, FileContent, ImageContent, UnifiedMessage, VideoContent } from '@napgram/message-kit'
import type { MediaLogger } from '../../../../../../shared/media/types.js'
import type { MediaPrepareDeps } from './types.js'
import { basename } from '../../../../../../shared/utils/path.js'
import { detectMediaType } from '../../../../../../shared/media/index.js'
import { tgMediaCacheKey } from '../../../../../../shared/media/cache.js'
import { encodeSilkForQq } from '../../../../../../shared/media/audio.js'
import { prepareAnimationForQQ } from './animation.js'
import { resolveMediaFeature } from '../mediaSource.js'

/**
 * 通用 prepare 流程（原 `MediaPreparer.prepareMediaForQQ` 的主体，逐字搬出）。
 *
 * 一条 TG 消息里的每段内容各自走「取字节 → 落盘 / 发布 → 写回 content.data.file」，
 * 段内失败只降级这一段（文本占位），不影响同一消息的其它段。
 *
 * 行为逐字保留：分支判定顺序、`isSticker` 跳过、silk 头补全、编码失败退文件、
 * 整段失败用 `contentRenderer` 生成占位文本。缓存键只影响「同一份字节发布到哪个文件名」，
 * 不改变任何降级结果。
 */

/** mimeType → 落盘扩展名。拿不到 mime 时退回 .jpg（TG 照片实际就是 jpeg）。 */
const MEDIA_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/pjpeg': '.jpg',
  'image/png': '.png',
  'image/apng': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
}

function imageExtFromMime(mime?: string): string {
  if (!mime)
    return '.jpg'
  return MEDIA_EXT_BY_MIME[mime.toLowerCase()] || '.jpg'
}

/**
 * 「决定不做」的下载闸门（对齐 Q2TG）。
 *
 * Q2TG 在 TG→QQ 方向对超限媒体**直接不下载**：视频 >200MB、文件 >50MB 只发占位，
 * 而不是把整段拉下来再让 QQ 侧失败。体积来自 `converter.fromTelegram` 写进
 * `content.data.size` 的 `fileSize`（视频 / 文件都有）；拿不到体积时保持原逻辑。
 *
 * 阈值可配置（单位 MB，非法值回落默认）：
 *   - `TG2QQ_MAX_VIDEO_MB` 默认 200
 *   - `TG2QQ_MAX_FILE_MB`  默认 50
 */
export interface MediaDownloadLimits {
  videoBytes: number
  fileBytes: number
}

const MB = 1024 * 1024

/** 默认值就是 Q2TG 的硬阈值（ForwardService.ts:802 / :887）。 */
export const DEFAULT_MEDIA_DOWNLOAD_LIMITS: MediaDownloadLimits = {
  videoBytes: 200 * MB,
  fileBytes: 50 * MB,
}

function readMbLimit(raw: string | undefined, fallbackBytes: number): number {
  if (raw === undefined || raw.trim() === '')
    return fallbackBytes
  const mb = Number(raw)
  if (!Number.isFinite(mb) || mb <= 0)
    return fallbackBytes
  return Math.floor(mb * MB)
}

/** 每次调用都重新读 env：测试改 `process.env` 后无需重载模块。 */
export function resolveMediaDownloadLimits(source: Record<string, string | undefined> = process.env): MediaDownloadLimits {
  return {
    videoBytes: readMbLimit(source.TG2QQ_MAX_VIDEO_MB, DEFAULT_MEDIA_DOWNLOAD_LIMITS.videoBytes),
    fileBytes: readMbLimit(source.TG2QQ_MAX_FILE_MB, DEFAULT_MEDIA_DOWNLOAD_LIMITS.fileBytes),
  }
}

/** 体积候选：converter 写的 `size`，以及历史路径可能带的 `fileSize`。 */
function readContentSizeBytes(data: Record<string, any> | undefined): number | undefined {
  for (const candidate of [data?.size, data?.fileSize, data?.file?.fileSize]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0)
      return candidate
    if (typeof candidate === 'string' && /^\d+$/.test(candidate))
      return Number(candidate)
  }
  return undefined
}

function formatMb(bytes: number): string {
  return `${(bytes / MB).toFixed(1)}MB`
}

/**
 * 超限时抛错：外层 catch 会用 `contentRenderer` 生成占位（`[视频]` / `[文件:name]`），
 * 与「下载失败」走的是同一条降级路径。
 */
function assertDownloadAllowed(content: { data?: any }, kind: 'video' | 'file', limitBytes: number, logger: MediaLogger): void {
  const size = readContentSizeBytes(content.data)
  if (size === undefined || size <= limitBytes)
    return
  logger.warn?.(`[media-gate] skip ${kind} download: ${formatMb(size)} (${size}B) > ${formatMb(limitBytes)} (${limitBytes}B)`)
  throw new Error(`${kind} exceeds download limit: ${size}B > ${limitBytes}B`)
}

/** 有字节时按 magic 纠正图片扩展名（mimeType 在 TG 侧常常缺失，靠这个兜底）。 */
async function detectImageExt(buffer: Uint8Array, declaredMime: string, logger: MediaLogger): Promise<string> {
  try {
    const type = await detectMediaType(buffer)
    if (type?.ext)
      return `.${type.ext}`
  }
  catch (err) {
    logger.debug?.(err, 'file type detection failed for image, falling back to mime')
  }
  return imageExtFromMime(declaredMime)
}

/**
 * 为 QQ 侧填充媒体字节或 URL，提升兼容性。
 *
 * `deps.io` 的两个方法必须解析到 `ForwardMediaPreparer` 的实例方法（测试在这两个
 * 方法上打桩，也依赖它们作为「取字节 / 发布」的唯一入口）。
 */
export async function prepareMediaForQQ(msg: UnifiedMessage, deps: MediaPrepareDeps): Promise<void> {
  const { io, logger } = deps
  const limits = resolveMediaDownloadLimits()

  // MediaFeature 在调用时解析：core-media / core-forward 的 attach 是并发跑的，
  // 构造期快照可能还是 undefined。缺失时也要继续（下载走 instance.tgBot），
  // 否则原始 mtcute media 对象会被 NapCat 以 "uri.trim is not a function" 拒掉。
  if (!resolveMediaFeature(deps.mediaSource))
    logger.debug?.('MediaFeature unavailable, preparing media without it')

  await Promise.all(msg.content.map(async (content) => {
    try {
      // 契约新增的 'animation'（TG 动图）尚未并入 MessageContentType 联合，
      // 先用 string 承接再判定，避免 TS 对「无重叠字面量比较」报错。
      const contentType: string = content.type
      const data = (content.data ?? {}) as Record<string, any>

      if (contentType === 'animation' || (contentType === 'image' && data.isGif === true)) {
        // mtcute 把 TG 动图解析成 Video（isAnimation=true），而 QQ 认的「动图」
        // 只有真 .gif 字节 —— 必须转码，只改扩展名 QQ 仍然失败。
        await prepareAnimationForQQ(content, deps)
      }
      else if (contentType === 'image') {
        // Skip file conversion for stickers - let toNapCat handle TGS conversion
        if (data.isSticker) {
          logger.debug?.('Skipping file conversion for sticker, will be handled by toNapCat')
          // Keep the buffer/object as-is for toNapCat to process
          return
        }
        // 这里以前一律按 '.jpg' 落盘：gif/webp 被命名成 .jpg 后 NapCat 依扩展名
        // 解析必失败。改为 mimeType 优先，拿到字节后再用 magic 探测纠正一次。
        const declaredMime = typeof data.mimeType === 'string' ? data.mimeType : ''
        const raw = data.file
        const source = await io.ensureBufferOrPath(
          content as ImageContent,
          { prefer: 'url', ext: imageExtFromMime(declaredMime), prefix: 'tg-image' },
        )
        const ext = source instanceof Uint8Array
          ? await detectImageExt(source, declaredMime, logger)
          : imageExtFromMime(declaredMime)
        content.data.file = await io.ensureFilePath(
          source,
          ext,
          undefined,
          tgMediaCacheKey('tg-image', raw, logger, 'image'),
        )
      }
      else if (content.type === 'video') {
        assertDownloadAllowed(content, 'video', limits.videoBytes, logger)
        content.data.file = await io.ensureFilePath(
          await io.ensureBufferOrPath(content as VideoContent, { prefer: 'url', ext: '.mp4', prefix: 'tg-video' }),
          '.mp4',
          false,
          tgMediaCacheKey('tg-video', data.file, logger, 'video'),
        )
      }
      else if (content.type === 'audio') {
        const audio = content as AudioContent
        const raw = audio.data.file
        const oggPath = await io.ensureFilePath(
          await io.ensureBufferOrPath(audio, { forceDownload: true, prefer: 'path', ext: '.ogg', prefix: 'tg-audio' }),
          '.ogg',
          true,
          tgMediaCacheKey('tg-audio', raw, logger, 'audio'),
        )
        if (oggPath) {
          try {
            const silkBuffer = await encodeSilkForQq(oggPath, { logger })
            content.data.file = await io.ensureFilePath(
              silkBuffer,
              '.silk',
              false,
              tgMediaCacheKey('tg-silk', raw, logger, 'audio'),
            )
          }
          catch (err) {
            logger.warn?.(err, 'Audio silk encode failed, fallback to file')
            content.type = 'file'
            content.data = {
              file: oggPath,
              filename: basename(oggPath),
            } as any
          }
        }
        else {
          content.data.file = undefined
        }
      }
      else if (content.type === 'file') {
        const file = content as FileContent
        assertDownloadAllowed(content, 'file', limits.fileBytes, logger)
        const raw = file.data.file
        content.data.file = await io.ensureFilePath(
          await io.ensureBufferOrPath(file, { prefer: 'url', filename: file.data.filename, prefix: 'tg-file' }),
          undefined,
          undefined,
          tgMediaCacheKey('tg-file', raw, logger, 'file'),
        )
      }
    }
    catch (err) {
      logger.warn?.(err, 'Prepare media for QQ failed, skip media content:')
      // 先按原 type 渲染占位，再改成 text：`contentRenderer`（render.ts）是按
      // `content.type` 分支的，先改 type 会读到已丢失的 `data.text`，占位变成空串
      // —— 用户那条消息就什么都不剩了。
      const placeholder = deps.contentRenderer(content)
      content.type = 'text';
      (content as any).data = { text: placeholder }
    }
  }))
}
