import { existsSync } from 'node:fs'
import { md5Hex } from '../../../capabilities/hashing.js'
import { getLogger } from '../../../capabilities/logging.js'

const logger = getLogger('ForwardFeature')

/**
 * TG → QQ 的「头像头」：把「圆头像 + bold45 彩色名 + 26 灰头衔」合成一张
 * 450×150 的 PNG，当成 QQ 消息的**第一个图片段**塞进同一条消息。
 *
 * 对应 Q2TG 的实现（research/q2tg/main/src/helpers/makeHeaderImage.ts）：
 *  - 画布 450×150，头像 110px 圆形，画在 (0,20)
 *  - 名字 bold 45px，起点 x=125 / 基线 y=92，超宽截断加 `...`
 *  - 头衔 26px `#777`，基线 y=40
 *
 * 有一条硬约束：**本模块不能静态 import `@napi-rs/canvas`**。
 * main 的 bundle 只把 `main/package.json` 里的依赖（和 build.ts 的
 * `@napi-rs/image`）列为 external，静态引用会让 `bun build` 去打包一个
 * 32MB 的 native 包；这里用「运行时拼出来的模块名 + 动态 import」，
 * Bun 会原样保留成运行时 import（实测 bun 1.4.5：输出里是
 * `await import(CANVAS_MODULE)`），装不上/加载失败就降级成文本头。
 */
const CANVAS_MODULE = '@napi-rs/' + 'canvas'

/**
 * 失败原因摘要：日志里要能一眼分出「包没进镜像」（ERR_MODULE_NOT_FOUND）
 * 和「包在、原生二进制不对」（Cannot find module ... skia.*.node / invalid ELF）。
 */
function describeError(e: unknown): string {
  if (!e || typeof e !== 'object')
    return String(e)
  const err = e as { code?: string, message?: string }
  return `${err.code ? `${err.code}: ` : ''}${err.message ?? String(e)}`
}

/** 默认加载器：模块名是运行时拼的（见文件头），这里只是 try/catch 的收口。 */
async function defaultCanvasLoader(): Promise<any | undefined> {
  try {
    return await import(CANVAS_MODULE)
  }
  catch (e) {
    // 这条是「降级成纯文字头」的最强信号，必须是 warn 且带原因，
    // 否则线上只看到文字头却查不出是缺包还是缺原生二进制。
    logger.warn(`[Forward][TG->QQ] header canvas unavailable (${CANVAS_MODULE}: ${describeError(e)}), falling back to plain text header`)
    return undefined
  }
}

export const QQ_HEADER_WIDTH = 450
export const QQ_HEADER_HEIGHT = 150

const AVATAR_SIZE = 110
const AVATAR_X = 0
const AVATAR_Y = 20
const NAME_X = AVATAR_SIZE + 15
const NAME_BASELINE = 92
const TITLE_BASELINE = 40
const NAME_FONT = 45
const TITLE_FONT = 26
const MAX_TEXT_WIDTH = QQ_HEADER_WIDTH - AVATAR_SIZE - 30

/** 名字颜色：照抄 Q2TG 的七色调色板（research/q2tg/main/src/constants/nameColor.ts）。 */
const NAME_COLORS = ['#FC5C51', '#FA790F', '#895DD5', '#0FB297', '#0FC9D6', '#3CA5EC', '#D54FAF']

/** 基础镜像里 `font-wqy-zenhei` 装到的位置（Alpine 包内容就是这个路径）。 */
const FONT_PATHS = [
  '/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/usr/share/fonts/wqy-microhei/wqy-microhei.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
]
const FONT_FAMILIES = ['WenQuanYi Zen Hei', 'WenQuanYi Micro Hei', 'Noto Sans CJK SC', 'DejaVu Sans', 'sans-serif']

const CACHE_LIMIT = 128
const AVATAR_TTL_MS = 10 * 60 * 1000
const AVATAR_CACHE_LIMIT = 256

export interface QQHeaderImageInput {
  /** 显示名（QQ 端看到的彩色大字）。 */
  name: string
  /** 发送者标识：决定名字颜色 + PNG 缓存键（TG 侧就是 TG user id）。 */
  uin: string | number
  /** 可选头衔，26px 灰字。 */
  title?: string
  /** 头像来源一：调用方直接给 buffer（TG 头像走这里）。 */
  avatar?: Uint8Array | null
  /** 头像来源二：按需下载（懒加载，命中 PNG 缓存就不会被调用）。 */
  avatarProvider?: () => Promise<Uint8Array | null | undefined> | Uint8Array | null | undefined
  /** 头像来源三：QQ 头像 URL（QQ 号场景），与 avatar/avatarProvider 二选一即可。 */
  avatarUrl?: string
}

/** 按 uin 取七色之一；非数字 id 用字符串哈希，保证同一发送者颜色稳定。 */
export function qqHeaderColor(uin: string | number): string {
  const raw = String(uin ?? '')
  const numeric = Number(raw)
  let seed: number
  if (raw && Number.isFinite(numeric) && Number.isSafeInteger(numeric))
    seed = Math.abs(numeric)
  else
    seed = [...raw].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7)
  return NAME_COLORS[seed % NAME_COLORS.length]
}

/** QQ 号 → 头像 URL（qlogo，和 PersonalPairProvisioner.ts:395 用的是同一套域名）。 */
export function qqAvatarUrl(uin: string | number, size = 640): string {
  const id = String(uin ?? '').replace(/^0+(?=\d)/, '')
  return `https://q.qlogo.cn/g?b=qq&nk=${encodeURIComponent(id)}&s=${size}`
}

/** 下载任意 http(s) 头像；失败返回 undefined（不抛）。 */
export async function fetchAvatarBuffer(url: string, timeoutMs = 5000): Promise<Uint8Array | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) {
      logger.warn(`[Forward][TG->QQ] header avatar fetch failed: ${res.status} ${url}`)
      return undefined
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    return bytes.length ? bytes : undefined
  }
  catch (e) {
    logger.warn('[Forward][TG->QQ] header avatar fetch error:', e)
    return undefined
  }
}

/** QQ 号头像的便捷入口（QQ→QQ 场景用；TG 发送者请传 TG 头像 buffer，别拿 TG id 当 QQ 号）。 */
export async function fetchQQAvatarBuffer(uin: string | number, size = 640): Promise<Uint8Array | undefined> {
  return fetchAvatarBuffer(qqAvatarUrl(uin, size))
}

function drawTextWithEllipsis(ctx: any, text: string, maxWidth: number, x: number, y: number) {
  let value = text
  if (ctx.measureText(value).width <= maxWidth) {
    ctx.fillText(value, x, y)
    return
  }
  const ellipsis = '...'
  const ellipsisWidth = ctx.measureText(ellipsis).width
  while (value.length > 0 && ctx.measureText(value).width + ellipsisWidth > maxWidth)
    value = value.slice(0, -1)
  ctx.fillText(`${value}${ellipsis}`, x, y)
}

/**
 * 头像头渲染器。一个实例一份缓存（ForwardFeature 里跟着 handler 走），
 * 同一个人反复发图只画一次；头像按 uin 缓存 10 分钟，过期才回源。
 */
export class QQHeaderImage {
  private readonly pngCache = new Map<string, Uint8Array>()
  private readonly avatarCache = new Map<string, { bytes: Uint8Array, at: number }>()
  private canvasPromise?: Promise<any | undefined>
  private fontFamily?: string

  /** `canvasLoader` 只为测试注入（默认走动态 import 的 @napi-rs/canvas）。 */
  constructor(private readonly canvasLoader: () => Promise<any | undefined> = defaultCanvasLoader) {}

  get cacheSize(): number {
    return this.pngCache.size
  }

  clearCache(): void {
    this.pngCache.clear()
    this.avatarCache.clear()
  }

  /** 主入口：成功返回 PNG（Uint8Array），任何失败都返回 undefined 让调用方退回文本头。 */
  async render(input: QQHeaderImageInput): Promise<Uint8Array | undefined> {
    const name = String(input.name ?? '').trim()
    if (!name)
      return undefined

    const uin = String(input.uin ?? '')
    try {
      const avatar = await this.resolveAvatar(uin, input)
      if (!avatar?.length) {
        logger.debug(`[Forward][TG->QQ] header image skipped (no avatar): uin=${uin}`)
        return undefined
      }

      const cacheKey = [uin, name, input.title ?? '', md5Hex(Buffer.from(avatar))].join('\u0000')
      const cached = this.pngCache.get(cacheKey)
      if (cached)
        return cached

      const png = await this.draw({ ...input, name }, avatar)
      if (!png?.length)
        return undefined

      this.cachePut(cacheKey, png)
      return png
    }
    catch (e) {
      logger.warn(`[Forward][TG->QQ] header image render failed, falling back to text header: uin=${uin}`, e)
      return undefined
    }
  }

  private cachePut(key: string, png: Uint8Array) {
    if (this.pngCache.size >= CACHE_LIMIT) {
      const oldest = this.pngCache.keys().next().value
      if (oldest !== undefined)
        this.pngCache.delete(oldest)
    }
    this.pngCache.set(key, png)
  }

  private async resolveAvatar(uin: string, input: QQHeaderImageInput): Promise<Uint8Array | undefined> {
    if (input.avatar?.length)
      return input.avatar

    const cached = this.avatarCache.get(uin)
    if (cached && Date.now() - cached.at < AVATAR_TTL_MS)
      return cached.bytes

    let bytes: Uint8Array | undefined
    if (input.avatarUrl)
      bytes = await fetchAvatarBuffer(input.avatarUrl)
    if (!bytes?.length && input.avatarProvider) {
      try {
        const provided = await input.avatarProvider()
        if (provided?.length)
          bytes = provided
      }
      catch (e) {
        logger.debug('[Forward][TG->QQ] header avatar provider failed:', e)
      }
    }
    if (!bytes?.length)
      return undefined

    if (this.avatarCache.size >= AVATAR_CACHE_LIMIT) {
      const oldest = this.avatarCache.keys().next().value
      if (oldest !== undefined)
        this.avatarCache.delete(oldest)
    }
    this.avatarCache.set(uin, { bytes, at: Date.now() })
    return bytes
  }

  private async loadCanvas(): Promise<any | undefined> {
    if (!this.canvasPromise) {
      this.canvasPromise = (async () => {
        try {
          const mod = await this.canvasLoader()
          if (!mod)
            return undefined
          this.registerFonts(mod.GlobalFonts)
          this.fontFamily = this.pickFontFamily(mod.GlobalFonts)
          return mod
        }
        catch (e) {
          logger.warn(`[Forward][TG->QQ] header canvas init failed (${describeError(e)}), falling back to plain text header`)
          return undefined
        }
      })()
    }
    return this.canvasPromise
  }

  /**
   * 基础镜像带了 `font-wqy-zenhei`，但 canvas 的字体库不一定扫到它
   * （musl 镜像没有 fontconfig 的缓存），所以显式注册一遍；路径不存在就跳过。
   */
  private registerFonts(globalFonts: any) {
    if (!globalFonts || typeof globalFonts.registerFromPath !== 'function')
      return
    for (const path of FONT_PATHS) {
      try {
        if (existsSync(path))
          globalFonts.registerFromPath(path)
      }
      catch (e) {
        logger.debug(`[Forward][TG->QQ] register font failed: ${path}`, e)
      }
    }
  }

  private pickFontFamily(globalFonts: any): string {
    let families: string[] = []
    try {
      families = (globalFonts?.families ?? []).map((f: any) => String(f?.family ?? f))
    }
    catch {
      families = []
    }
    const hit = FONT_FAMILIES.find(candidate =>
      families.some(family => family.toLowerCase() === candidate.toLowerCase()),
    )
    return hit ?? 'sans-serif'
  }

  private async draw(input: QQHeaderImageInput & { name: string }, avatar: Uint8Array): Promise<Uint8Array | undefined> {
    const canvasMod = await this.loadCanvas()
    if (!canvasMod?.createCanvas || !canvasMod?.loadImage) {
      // 模块 import 成功但导出不全（典型是原生二进制没加载上）——以前这里静默返回，
      // 现在显式 warning，免得降级成文字头却查不到原因。
      logger.warn(`[Forward][TG->QQ] header canvas incomplete (createCanvas=${typeof canvasMod?.createCanvas}, loadImage=${typeof canvasMod?.loadImage}), falling back to plain text header`)
      return undefined
    }

    const image = await canvasMod.loadImage(Buffer.from(avatar))
    const canvas = canvasMod.createCanvas(QQ_HEADER_WIDTH, QQ_HEADER_HEIGHT)
    const ctx = canvas.getContext('2d')

    this.drawCircleAvatar(ctx, image)
    const family = this.fontFamily ?? 'sans-serif'

    ctx.fillStyle = qqHeaderColor(input.uin)
    ctx.font = `bold ${NAME_FONT}px ${family}`
    // 没有任何可用字体时 measureText 返回 0，画出来是空白图 → 直接降级
    if (!(ctx.measureText(input.name).width > 0)) {
      logger.warn(`[Forward][TG->QQ] header image skipped (no usable font, family=${family})`)
      return undefined
    }
    drawTextWithEllipsis(ctx, input.name, MAX_TEXT_WIDTH, NAME_X, NAME_BASELINE)

    const title = String(input.title ?? '').trim()
    if (title) {
      ctx.fillStyle = '#777777'
      ctx.font = `${TITLE_FONT}px ${family}`
      drawTextWithEllipsis(ctx, title, MAX_TEXT_WIDTH, NAME_X, TITLE_BASELINE)
    }

    const png = await canvas.encode('png')
    return png instanceof Uint8Array ? png : new Uint8Array(png)
  }

  /** 110px 圆形头像：clip 成圆再按 cover 比例居中裁切，非正方形头像不会拉扁。 */
  private drawCircleAvatar(ctx: any, image: any) {
    const width = Number(image?.width) || AVATAR_SIZE
    const height = Number(image?.height) || AVATAR_SIZE
    const scale = Math.max(AVATAR_SIZE / width, AVATAR_SIZE / height)
    const drawWidth = width * scale
    const drawHeight = height * scale
    const dx = AVATAR_X + (AVATAR_SIZE - drawWidth) / 2
    const dy = AVATAR_Y + (AVATAR_SIZE - drawHeight) / 2

    ctx.save()
    ctx.beginPath()
    ctx.arc(AVATAR_X + AVATAR_SIZE / 2, AVATAR_Y + AVATAR_SIZE / 2, AVATAR_SIZE / 2, 0, Math.PI * 2)
    ctx.closePath()
    ctx.clip()
    ctx.drawImage(image, dx, dy, drawWidth, drawHeight)
    ctx.restore()
  }
}

export default QQHeaderImage
