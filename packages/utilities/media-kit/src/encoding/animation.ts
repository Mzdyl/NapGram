import { Transformer } from '@napi-rs/image'
import { runtimeFileIO } from '../bun-file-io.js'
import { env, getLogger, temp } from '../shared-runtime.js'
import { runFfmpegGated } from './ffmpeg-gate.js'
import convertWithFfmpeg from './convertWithFfmpeg.js'

const logger = getLogger('AnimationConverter')

const joinPath = (...parts: string[]) => parts.filter(Boolean).join('/').replaceAll(/\/+/g, '/')

/** 产物缓存目录：与 `convert.ts` 的 gif/png 缓存同一个 `CACHE_DIR`（sweeper 按 mtime 统一回收）。 */
function cacheDir(): string | undefined {
  const dir = (env as { CACHE_DIR?: string } | undefined)?.CACHE_DIR
  return typeof dir === 'string' && dir.length > 0 ? dir : undefined
}

/**
 * Telegram 的「动图（GIF）」在 mtcute 0.32.7 里没有独立的 media 类型：
 *   highlevel/types/media/input-media/types.d.ts:164 `InputMediaVideo` + `isAnimated?: boolean`
 *   factories.js:1  `animation(file)` 也只是 `{ type: 'video', isAnimated: true }`
 * `type: 'animation'` 不在 InputMediaLike 联合里（types.d.ts:550），_normalizeInputMedia
 * 会对它走最后的兜底分支 → `inputMediaUploadedDocument`，落到聊天里就是 document（用户看到的就是
 * 一个「raw300.gif 下载」的附件）。所以动图必须转成 MP4(H.264/yuv420p) 再按 video+isAnimated 发。
 */
export interface TelegramAnimationMedia {
  data: Uint8Array
  mime: 'video/mp4'
  width: number
  height: number
  duration: number
}

export interface AnimationMeta {
  width: number
  height: number
  duration: number
}

const GIF_HEADER = [0x47, 0x49, 0x46] // "GIF"
const RIFF_HEADER = [0x52, 0x49, 0x46, 0x46] // "RIFF"
const WEBP_TAG = [0x57, 0x45, 0x42, 0x50] // "WEBP"

function startsWith(data: Uint8Array, bytes: number[], offset = 0): boolean {
  if (data.length < offset + bytes.length)
    return false
  for (let i = 0; i < bytes.length; i++) {
    if (data[offset + i] !== bytes[i])
      return false
  }
  return true
}

/** 视频宽度/高度必须是偶数（H.264 yuv420p 硬要求），返回与 scale 过滤器一致的值 */
function toEven(value: number): number {
  if (!Number.isFinite(value) || value <= 0)
    return 0
  return Math.max(2, value - (value % 2))
}

/**
 * GIF：逻辑屏幕尺寸在 offset 6..9（LE16），所有 Graphic Control Extension 的延时
 * (1/100s) 之和就是时长。
 */
function parseGifMeta(data: Uint8Array): AnimationMeta | undefined {
  if (!startsWith(data, GIF_HEADER) || data.length < 10)
    return undefined

  const width = (data[6] ?? 0) | ((data[7] ?? 0) << 8)
  const height = (data[8] ?? 0) | ((data[9] ?? 0) << 8)

  let delay = 0
  for (let i = 0; i + 7 < data.length; i++) {
    // 0x21 0xF9 0x04 <packed> <delayLo> <delayHi>
    if (data[i] === 0x21 && data[i + 1] === 0xF9 && data[i + 2] === 0x04) {
      delay += (data[i + 4] ?? 0) | ((data[i + 5] ?? 0) << 8)
      i += 7
    }
  }

  return {
    width: toEven(width),
    height: toEven(height),
    // 每帧 0/1 延时在浏览器里按 10ms 处理；总时长至少 1 秒，避免 TG 显示 0:00
    duration: delay > 0 ? Math.max(1, Math.round(delay / 100)) : 1,
  }
}

/** 动图 WebP 的 canvas 尺寸在 VP8X chunk 里（24 位 LE，减 1） */
function parseWebpMeta(data: Uint8Array): AnimationMeta | undefined {
  if (!startsWith(data, RIFF_HEADER) || !startsWith(data, WEBP_TAG, 8) || data.length < 30)
    return undefined

  let width = 0
  let height = 0
  if (startsWith(data, [0x56, 0x50, 0x38, 0x58], 12)) { // "VP8X"
    width = 1 + ((data[24] ?? 0) | ((data[25] ?? 0) << 8) | ((data[26] ?? 0) << 16))
    height = 1 + ((data[27] ?? 0) | ((data[28] ?? 0) << 8) | ((data[29] ?? 0) << 16))
  }
  else if (startsWith(data, [0x56, 0x50, 0x38, 0x20], 12)) { // "VP8 " 单帧
    width = (data[26] ?? 0) | ((data[27] ?? 0) << 8)
    height = (data[28] ?? 0) | ((data[29] ?? 0) << 8)
  }

  if (!width || !height)
    return undefined
  return { width: toEven(width), height: toEven(height), duration: 1 }
}

/** 从容器头里读动图尺寸/时长（不依赖 ffprobe） */
export function parseAnimationMeta(data: Uint8Array): AnimationMeta | undefined {
  return parseGifMeta(data) ?? parseWebpMeta(data)
}

export interface AnimationToMp4Options {
  /**
   * 稳定缓存键（`mediaCacheKey('qq-gif', …)` 那一套）。给了就把产物落
   * `CACHE_DIR/<key>.mp4`，命中**直接复用、不再跑 ffmpeg**。
   *
   * 键必须由调用方按「源的稳定身份」算（QQ 侧是 NapCat 的 file 名 / TG 侧是 fileId）；
   * 拿不到稳定键就不传 —— 一次性键写进 CACHE_DIR 只会让它单调增长。
   */
  cacheKey?: string
}

/** 读缓存产物；不存在 / 读到空 / 读失败一律当未命中（缓存永远不是失败点）。 */
async function readCachedMp4(cachePath: string): Promise<Uint8Array | undefined> {
  try {
    const bytes = new Uint8Array(await runtimeFileIO.readBytes(cachePath))
    return bytes.length > 0 ? bytes : undefined
  }
  catch {
    return undefined
  }
}

/**
 * 把 mp4 落到缓存：先写 staging 再 rename（进程中途退出不会留下一个「永远命中」的半截文件）。
 * 写缓存失败只记日志 —— 本次发送已经拿到了字节，不该因为缓存失败而失败。
 */
async function storeCachedMp4(dir: string, cachePath: string, data: Uint8Array): Promise<boolean> {
  const staging = `${cachePath}.part-${Math.random().toString(16).slice(2)}`
  try {
    await runtimeFileIO.mkdir(dir, { recursive: true })
    await runtimeFileIO.write(staging, data)
    await runtimeFileIO.rename(staging, cachePath)
    return true
  }
  catch (err) {
    try {
      await runtimeFileIO.remove(staging, { force: true })
    }
    catch {}
    logger.debug(err, `[animation] mp4 cache write failed for ${cachePath}`)
    return false
  }
}

/**
 * 动图字节（GIF / 动图 WebP）→ Telegram 能内联播放的 MP4。
 *
 * TG 对 animation 的要求：容器 MP4、H.264、yuv420p、无音轨。GIF 直接塞过去
 * 会被服务端当 document（客户端也不播），所以这里统一转码。
 *
 * 缓存：mtcute 没有 animation 类型，这条 ffmpeg 链路是绕不开的（全链路最重的一段：
 * 解码 + libx264 全量编码）。同一个动图被连发 N 次就该只转一次 —— 给了 `cacheKey`
 * 就复用 `CACHE_DIR/<key>.mp4`，**缓存产物不删**（清理交给 `shared/media/tempSweeper.ts`
 * 的 mtime TTL）；没给键就维持原行为：临时文件用完即删。
 */
export async function toTelegramAnimationMp4(
  source: Uint8Array | string,
  options: AnimationToMp4Options = {},
): Promise<TelegramAnimationMedia> {
  const buffer = typeof source === 'string'
    ? new Uint8Array(await runtimeFileIO.readBytes(source))
    : new Uint8Array(source)
  if (buffer.length === 0)
    throw new Error('animation: empty source')

  // 尺寸/时长只取决于**源**容器头，命中缓存时也一样（不必再解析 mp4）
  const meta = parseAnimationMeta(buffer) ?? { width: 0, height: 0, duration: 1 }
  if (!meta.width || !meta.height)
    logger.warn('[animation] cannot read source dimensions, animation will be sent without width/height')

  const dir = cacheDir()
  const cachePath = dir && options.cacheKey ? joinPath(dir, `${options.cacheKey}.mp4`) : undefined
  if (cachePath) {
    const cached = await readCachedMp4(cachePath)
    if (cached) {
      logger.debug(`[animation] cache hit (${cached.length}B, 0 ffmpeg): ${cachePath}`)
      return { data: cached, mime: 'video/mp4', ...meta }
    }
  }

  const input = await temp.createTempFile({ postfix: '.gif' })
  const output = await temp.createTempFile({ postfix: '.mp4' })

  try {
    await runtimeFileIO.write(input.path, buffer)
    logger.debug(`[animation] converting ${buffer.length}B → mp4`)

    // GIF/WebP → MP4 是全链路最重的转码之一（解码 + libx264），必须过闸门
    await runFfmpegGated([
      '-y',
      '-i',
      input.path,
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      // yuv420p 要求偶数宽高，与 parseAnimationMeta 的 toEven 保持一致
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      output.path,
    ])

    const mp4 = new Uint8Array(await runtimeFileIO.readBytes(output.path))
    if (mp4.length === 0)
      throw new Error('animation: ffmpeg produced an empty mp4')

    // 落缓存是 best-effort：失败只记日志，绝不影响本次发送
    if (cachePath && dir)
      await storeCachedMp4(dir, cachePath, mp4)

    logger.debug(`[animation] mp4 ready: ${mp4.length}B ${meta.width}x${meta.height} ${meta.duration}s`)
    return { data: mp4, mime: 'video/mp4', ...meta }
  }
  catch (e) {
    logger.error(e, '[animation] gif/webp → mp4 failed')
    throw e
  }
  finally {
    // 临时文件用完即删；**缓存产物不在这里删**（它在 CACHE_DIR，由 sweeper 按 TTL 回收）
    await input.cleanup()
    await output.cleanup()
  }
}

/** 判断是否动图 WebP（RIFF....WEBP 且含 ANIM/ANMF chunk）。 */
function isAnimatedWebp(data: Uint8Array): boolean {
  if (!startsWith(data, RIFF_HEADER) || !startsWith(data, WEBP_TAG, 8) || data.length < 16)
    return false
  const ANIM = [0x41, 0x4E, 0x49, 0x4D]
  const ANMF = [0x41, 0x4E, 0x4D, 0x46]
  for (let i = 12; i + 4 <= data.length; i++) {
    if (startsWith(data, ANIM, i) || startsWith(data, ANMF, i))
      return true
  }
  return false
}

/** 动图转不动（没 ffmpeg / 编码失败）时的静态兜底：取第一帧 PNG，仍然按 photo 发 */
export async function toStaticPng(source: Uint8Array | string): Promise<Uint8Array> {
  const input = await temp.createTempFile({ postfix: '.gif' })
  const output = await temp.createTempFile({ postfix: '.png' })

  try {
    const buffer = typeof source === 'string'
      ? new Uint8Array(await runtimeFileIO.readBytes(source))
      : new Uint8Array(source)
    if (buffer.length === 0)
      throw new Error('static: empty source')

    await runtimeFileIO.write(input.path, buffer)
    try {
      await convertWithFfmpeg(input.path, output.path, 'png')
      const png = new Uint8Array(await runtimeFileIO.readBytes(output.path))
      if (png.length === 0)
        throw new Error('static: ffmpeg produced an empty png')
      return png
    }
    catch (ffmpegErr) {
      if (!isAnimatedWebp(buffer))
        throw ffmpegErr
      logger.warn(ffmpegErr, '[animation] ffmpeg failed on animated WebP, extracting frame 0 with Transformer')
      const png = new Uint8Array(await new Transformer(buffer).png())
      if (png.length === 0)
        throw new Error('static: Transformer produced an empty png')
      return png
    }
  }
  finally {
    await input.cleanup()
    await output.cleanup()
  }
}
