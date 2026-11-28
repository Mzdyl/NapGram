import { ResizeFilterType, ResizeFit, Transformer } from '@napi-rs/image'
import { fileTypeFromBuffer } from 'file-type'
import { runtimeFileIO } from './bun-file-io.js'
import convertWithFfmpeg from './encoding/convertWithFfmpeg.js'
import { env, getLogger, temp } from './shared-runtime.js'
import tgsToGif from './encoding/tgsToGif.js'

const joinPath = (...parts: string[]) => parts.filter(Boolean).join('/').replaceAll(/\/+/g, '/')

const CACHE_PATH = env.CACHE_DIR
let cacheDirInitialized = false
async function ensureCacheDir() {
    if (!cacheDirInitialized) {
        await runtimeFileIO.mkdir(CACHE_PATH, { recursive: true })
        cacheDirInitialized = true
    }
}

// 同一个 key 正在转换时复用同一个 Promise：两条消息在转换完成前并发到达（同一条动图被连发两次、
// 或 TG 侧同一 fileId 重投递）时，原来的实现会让两路 ffmpeg 同时跑、同时写同一个输出文件。
// ffmpeg 直写目标文件，并发写会互相截断，最后拿到的是半个 gif。
const inFlightConversions = new Map<string, Promise<string>>()

// 首先查找缓存，要是缓存中没有的话执行第二个参数的方法转换到缓存的文件
async function cachedConvert(key: string, convert: (outputPath: string) => Promise<any>) {
    await ensureCacheDir()
    const convertedPath = joinPath(CACHE_PATH, key)
    if (await runtimeFileIO.exists(convertedPath)) {
        return convertedPath
    }

    const running = inFlightConversions.get(convertedPath)
    if (running)
        return running

    const job = (async () => {
        try {
            // 拿到「执行权」后再确认一次：上一路可能刚好在这一刻写完
            if (!await runtimeFileIO.exists(convertedPath)) {
                await convert(convertedPath)
            }
            return convertedPath
        }
        finally {
            inFlightConversions.delete(convertedPath)
        }
    })()

    inFlightConversions.set(convertedPath, job)
    return job
}

// ── Telegram 原生贴纸（static sticker）──────────────────────────────────────
// TG 静态贴纸的硬约束（服务端校验，客户端不补）：
//   1) 一边必须正好 512px，另一边 ≤512px；
//   2) 体积 ≤512KB；
//   3) mime / 扩展名必须是 image/webp。
// mtcute 0.32.7 的 { type: 'sticker' } 会把 mime 覆写成 image/webp（isAnimated=true 时是
// application/x-tgsticker），所以这里只需要产出「合规的 webp 字节」。
const TELEGRAM_STICKER_SIDE = 512
const TELEGRAM_STICKER_MAX_BYTES = 512 * 1024
// 体积超标时逐级降质量重编码，仍超标才抛错交给调用方降级
const TELEGRAM_STICKER_WEBP_QUALITIES = [95, 85, 75, 60, 45, 30] as const

// QQ is fine with a 320px, 12 fps animation and the upload finishes in a second;
// anything bigger is what makes a forwarded gif feel like it "arrives later".
const GIF_MAX_FILTER = 'fps=12,scale=min(320\\,iw):-2:flags=lanczos'
// 体积兜底：宽/帧率上限只管「每秒像素量」，管不住「时长」——一段 30 s 的动图在 320px/12fps 下
// 仍能到 4 MB 以上。超过预算就再降一档重转（每次重转都是完整一遍 ffmpeg，所以最多 3 档）。
const GIF_SIZE_BUDGET_BYTES = 1_500_000
const GIF_ATTEMPTS = [
    { filter: GIF_MAX_FILTER, label: '320px@12fps' },
    { filter: 'fps=10,scale=min(240\\,iw):-2:flags=lanczos', label: '240px@10fps' },
    { filter: 'fps=8,scale=min(180\\,iw):-2:flags=lanczos', label: '180px@8fps' },
] as const

/**
 * 按体积预算转 gif。ffmpeg 的 gif 编码器是单线程的，palettegen/paletteuse 又要把整段
 * 解码两遍，所以「源有多大、转出来就有多大」是延迟的主项 —— 先用 320px/12fps 转，
 * 超预算再逐档降，不让一段长动图产出 8 MB 的文件去堵上传。
 */
async function convertGifWithBudget(sourcePath: string, targetPath: string, srcFormat?: string) {
    const logger = getLogger('convertWithFfmpeg')
    for (const [index, attempt] of GIF_ATTEMPTS.entries()) {
        await convertWithFfmpeg(sourcePath, targetPath, 'gif', srcFormat, attempt.filter)

        let size = 0
        try {
            size = (await runtimeFileIO.stat(targetPath)).size
        }
        catch {
            // 拿不到体积就按「已产出」处理，交给上层判空
            return
        }

        const isLast = index === GIF_ATTEMPTS.length - 1
        if (size <= GIF_SIZE_BUDGET_BYTES || isLast) {
            logger.info(`[gif] ${attempt.label} -> ${size} bytes`)
            return
        }
        logger.info(`[gif] ${attempt.label} -> ${size} bytes exceeds ${GIF_SIZE_BUDGET_BYTES}, retrying smaller`)
    }
}

/**
 * 判断图片源是不是「多帧/动图」。动图不能当 TG 静态贴纸用：
 * 动画贴纸只认 TGS（gzip 的 Lottie JSON），webp 动图 / gif / webm 都塞不进去。
 */
export async function isAnimatedStickerSource(data: Uint8Array): Promise<boolean> {
    let mime: string | undefined
    try {
        mime = (await fileTypeFromBuffer(data))?.mime
    }
    catch {
        return false
    }
    if (!mime)
        return false
    if (mime === 'image/gif' || mime === 'image/apng')
        return true
    if (mime === 'image/webp') {
        // RIFF(4) + size(4) + WEBP(4) = 12，VP8X chunk 紧接着出现；flags 字节在 offset 20，
        // bit1(0x02) = 有动画帧。
        return data.length >= 21 && ((data[20] ?? 0) & 0x02) === 0x02
    }
    return false
}

/** 把任意静态图（jpg/png/webp…）编码成 Telegram 静态贴纸规格的 webp */
export async function toTelegramStickerWebp(source: Uint8Array | string): Promise<Uint8Array> {
    const buffer = typeof source === 'string'
        ? new Uint8Array(await runtimeFileIO.readBytes(source))
        : new Uint8Array(source)
    if (buffer.length === 0)
        throw new Error('sticker: empty image source')

    const image = new Transformer(buffer)
    const meta = image.metadataSync()
    if (!meta?.width || !meta?.height)
        throw new Error('sticker: cannot read image dimensions')

    // 长边拉到 512（TG 只要求「一边 512」，不要求方形），短边按比例且至少 1px
    const longest = Math.max(meta.width, meta.height)
    const scale = TELEGRAM_STICKER_SIDE / longest
    const width = Math.max(1, Math.min(TELEGRAM_STICKER_SIDE, Math.round(meta.width * scale)))
    const height = Math.max(1, Math.min(TELEGRAM_STICKER_SIDE, Math.round(meta.height * scale)))
    image.resize(width, height, ResizeFilterType.Lanczos3, ResizeFit.Fill)

    let webp: Uint8Array = new Uint8Array(0)
    for (const quality of TELEGRAM_STICKER_WEBP_QUALITIES) {
        webp = new Uint8Array(await image.webp(quality))
        if (webp.length > 0 && webp.length <= TELEGRAM_STICKER_MAX_BYTES)
            return webp
    }
    throw new Error(`sticker: webp is ${webp.length}B, exceeds Telegram limit of ${TELEGRAM_STICKER_MAX_BYTES}B`)
}

const convert = {
    cached: cachedConvert,
    // 只查不转：调用方能在「下载源」之前就知道缓存命不命中。
    // 动图源常是几 MB 的 mp4，命中缓存还去下一遍是最容易白花的一段延迟。
    cachedGifPath: async (key: string): Promise<string | undefined> => {
        await ensureCacheDir()
        const convertedPath = joinPath(CACHE_PATH, `${key}.gif`)
        return await runtimeFileIO.exists(convertedPath) ? convertedPath : undefined
    },
    cachedBuffer: (key: string, buf: () => Promise<Uint8Array | string>) =>
        cachedConvert(key, async (convertedPath) => {
            await runtimeFileIO.write(convertedPath, await buf())
        }),
    // webp2png，这里 webpData 是方法因为不需要的话就不获取了
    png: (key: string, webpData: () => Promise<Uint8Array | string>) =>
        cachedConvert(`${key}.png`, async (convertedPath) => {
            const source = await webpData()
            const buffer = typeof source === 'string' ? await runtimeFileIO.readBytes(source) : new Uint8Array(source)
            const image = new Transformer(buffer)
            await runtimeFileIO.write(convertedPath, await image.png())
        }),
    video2gif: (key: string, webmData: () => Promise<Uint8Array | string>, webm = false) =>
        cachedConvert(`${key}.gif`, async (convertedPath) => {
            const t = await temp.createTempFile()
            try {
                await runtimeFileIO.write(t.path, await webmData())
                // Cap the resolution and frame rate before building the palette:
                // a full-size, full-fps gif easily reaches 8 MB, and QQ then needs
                // far longer to upload it than the conversion itself saved.
                await convertGifWithBudget(t.path, convertedPath, webm ? 'libvpx-vp9' : undefined)
            }
            finally {
                // 转换抛错时也要清掉临时源，否则 /data/temp 会随失败次数长胖
                await t.cleanup()
            }
        }),
    tgs2gif: (key: string, tgsData: () => Promise<Uint8Array | string>) =>
        cachedConvert(`${key}.gif`, async (convertedPath) => {
            const logger = getLogger('TGSConverter')
            const src = await tgsData()

            logger.debug(`[tgs2gif] Start conversion for key: ${key}, dest: ${convertedPath}`)
            logger.debug(`[tgs2gif] src type: ${typeof src}, isBuffer: ${src instanceof Uint8Array}`)

            if (src instanceof Uint8Array) {
                logger.debug(`[tgs2gif] Processing buffer, size: ${src.length}`)
                const tempDir = joinPath(env.DATA_DIR, 'temp')
                await runtimeFileIO.mkdir(tempDir, { recursive: true })

                const tempTgsPath = joinPath(tempDir, `sticker-${Date.now()}-${Math.random().toString(16).slice(2)}.tgs`)

                try {
                    logger.debug(`[tgs2gif] Writing TGS buffer to: ${tempTgsPath}`)
                    await runtimeFileIO.write(tempTgsPath, src)
                    logger.info(`[tgs2gif] TGS file written successfully, calling tgsToGif...`)

                    await tgsToGif(tempTgsPath, convertedPath)
                    logger.info(`[tgs2gif] tgsToGif completed, checking output...`)

                    // Verify output file exists
                    try {
                        const stats = await runtimeFileIO.stat(convertedPath)
                        logger.info(`[tgs2gif] GIF created successfully, size: ${stats.size}`)
                    }
                    catch {
                        logger.error(`[tgs2gif] Output GIF file not found: ${convertedPath}`)
                        throw new Error('TGS to GIF conversion produced no output file')
                    }

                    // Cleanup temp files
                    try {
                        await runtimeFileIO.unlink(tempTgsPath)
                        logger.debug(`[tgs2gif] Cleaned up temp TGS file: ${tempTgsPath}`)
                    }
                    catch (cleanupErr) {
                        logger.warn(cleanupErr, '[tgs2gif] Failed to cleanup temp TGS file')
                    }
                }
                catch (e) {
                    logger.error(e, `[tgs2gif] Conversion failed for key: ${key}`)
                    logger.error(`[tgs2gif] Error details: ${e instanceof Error ? e.stack : String(e)}`)
                    throw e
                }
            }
            else if (typeof src === 'string' && /\.tgs$/i.test(src)) {
                logger.debug(`[tgs2gif] Processing TGS file path: ${src}`)
                try {
                    await tgsToGif(src, convertedPath)
                    logger.info(`[tgs2gif] Direct file conversion completed for key: ${key}`)
                }
                catch (e) {
                    logger.error(e, `[tgs2gif] Direct file conversion failed for key: ${key}`)
                    throw e
                }
            }
            else {
                const errMsg = `Unsupported sticker source type for key ${key}: ${typeof src}`
                logger.error(`[tgs2gif] ${errMsg}`)
                throw new Error(errMsg)
            }
        }),
    // Telegram photo compatibility: normalize static images to PNG.
    webp: (key: string, imageData: () => Promise<Uint8Array | string>) =>
        cachedConvert(`${key}.png`, async (convertedPath) => {
            const source = await imageData()
            const buffer = typeof source === 'string' ? await runtimeFileIO.readBytes(source) : new Uint8Array(source)
            const image = new Transformer(buffer)
            await runtimeFileIO.write(convertedPath, await image.png())
        }),
    webm: (key: string, filePath: string) =>
        cachedConvert(`${key}.webm`, async (convertedPath) => {
            await convertWithFfmpeg(filePath, convertedPath, 'webm')
        }),
    webpOrWebm: async (key: string, imageData: () => Promise<Uint8Array>) => {
        const filePath = await convert.cachedBuffer(key, imageData)
        const buf = new Uint8Array(await runtimeFileIO.readBytes(filePath))
        const fileType = await fileTypeFromBuffer(buf)
        if (fileType && fileType.mime === 'image/gif') {
            return await convert.webm(key, filePath)
        }
        else {
            return await convert.webp(key, async () => filePath)
        }
    },
    customEmoji: async (key: string, imageData: () => Promise<Uint8Array | string>, useSmallSize: boolean) => {
        if (useSmallSize) {
            const pathPng = joinPath(CACHE_PATH, `${key}@50.png`)
            const pathGif = joinPath(CACHE_PATH, `${key}@50.gif`)
            if (await runtimeFileIO.exists(pathPng))
                return pathPng
            if (await runtimeFileIO.exists(pathGif))
                return pathGif
        }
        else {
            const pathPng = joinPath(CACHE_PATH, `${key}.png`)
            const pathGif = joinPath(CACHE_PATH, `${key}.gif`)
            if (await runtimeFileIO.exists(pathPng))
                return pathPng
            if (await runtimeFileIO.exists(pathGif))
                return pathGif
        }
        // file not found
        const data = await imageData() as Uint8Array
        const fileType = (await fileTypeFromBuffer(data))?.mime || 'image/'
        let pathPngOrig = ''
        let pathGifOrig = ''
        if (fileType.startsWith('image/')) {
            pathPngOrig = await convert.png(key, () => Promise.resolve(data))
        }
        else {
            pathGifOrig = await convert.tgs2gif(key, () => Promise.resolve(data))
        }
        if (!useSmallSize)
            return pathPngOrig || pathGifOrig
        if (pathPngOrig) {
            return await cachedConvert(`${key}@50.png`, async (convertedPath) => { // 缩小到50x50px
                const buffer = new Uint8Array(await runtimeFileIO.readBytes(pathPngOrig))
                const image = new Transformer(buffer)
                const metadata = image.metadataSync()
                const height = Math.max(1, Math.round(metadata.height * 50 / metadata.width))
                image.resize(50, height, undefined, ResizeFit.Fill)
                await runtimeFileIO.write(convertedPath, await image.png())
            })
        }
        else {
            return await cachedConvert(`${key}@50.gif`, async (convertedPath) => {
                await convertWithFfmpeg(pathGifOrig, convertedPath, 'gif', undefined, 'scale=50:-1')
            })
        }
    },
}

export default convert
