import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import type { IQQClient } from '../../../runtime-types.js'
import { getLogger } from '../../../capabilities/logging.js'

/**
 * QQ 闪照（阅后即焚图片）在 NapCat 里的实际形态。
 *
 * 现象：QQ NT 协议（NapCat 走的就是它）不会把闪照原图下发给 PC 客户端，
 * 事件里只有一段**纯文本**：
 *   { type: 'text', data: { text: '[闪照]请使用新版手机QQ查看闪照。' } }
 * 既没有 image 段，也没有 `flash` 段（NapCat 4.5.20 的 rawToOb11Converters
 * 里根本没有 flash 这个 key，`convertFlash` 对 NapCat 是死分支）。
 *
 * 但 `get_msg` 是与事件同一套 `MsgApi.parseMessage` 解析的（NapCat dist
 * `GetMsg._handle` → `parseMessage(msg, config.messagePostFormat)`），所以正常
 * 情况下它也只回同样一行文本。仍然做一次**运行时探测**，理由：
 *   - 成本低（一个 API，命中一次就记住，带超时）；
 *   - NapCat 换版本 / 换实现后 `get_msg` 可能多带 image / flash / mface 段，
 *     那时无需改代码就能拿回图；
 *   - 探测失败只 warn，绝不重试、绝不阻塞转发。
 *
 * 探测不到图时把文案收敛成 `[闪照]`，去掉「请使用新版手机QQ查看」这种
 * 对 TG 用户毫无意义的客户端提示。
 */

/** 占位文本前缀（兼容全角括号与前置空白）。 */
const FLASH_TEXT_PREFIX = /^\s*[[［]\s*闪照\s*[\]］]/
/** QQ 自带的客户端提示，对 TG 侧没有意义。 */
const FLASH_CLIENT_HINT = /请?使用新版(?:手机)?QQ(?:客户端)?查看闪照[。.!！]?/g
/** CQ 码里的媒体标签：`[CQ:image,file=...,url=...]`（flash/mface 同理）。 */
const CQ_MEDIA_TAG = /\[CQ:(?:image|flash|mface|sticker)((?:,[^\]]*)?)\]/g
/** 一个消息最多探测一次，避免重复事件造成 get_msg 风暴。 */
const PROBE_CACHE_LIMIT = 200
const DEFAULT_TIMEOUT_MS = 5000

/** 探测结果，便于日志与单测断言。 */
export type FlashPlaceholderOutcome = 'image' | 'text' | 'skipped'

export interface FlashPlaceholderLogger {
  warn: (...args: any[]) => void
  debug?: (...args: any[]) => void
}

export interface FlashPlaceholderOptions {
  /** get_msg 超时（毫秒）；超时按「拿不到图」处理。 */
  timeoutMs?: number
  /** 便于测试注入；默认走 capabilities/logging。 */
  logger?: FlashPlaceholderLogger
}

interface ImageSource {
  url: string
  file?: string
}

const logger = getLogger('FlashPlaceholder')
const probedKeys = new Set<string>()

/** 单测用：清空「本消息已探测过」的幂等标记。 */
export function __resetFlashProbeCache(): void {
  probedKeys.clear()
}

/** 该文本是否是 QQ 闪照占位文案。 */
export function isFlashPlaceholderText(text: unknown): boolean {
  return typeof text === 'string' && FLASH_TEXT_PREFIX.test(text)
}

/** 把 `[闪照]请使用新版手机QQ查看闪照。` 收敛成 `[闪照]`。 */
export function cleanFlashPlaceholderText(text: string): string {
  if (!isFlashPlaceholderText(text))
    return text
  const rest = text
    .replace(FLASH_TEXT_PREFIX, '')
    .replace(FLASH_CLIENT_HINT, '')
    .replace(/\s+/g, ' ')
    .trim()
  return rest ? `[闪照] ${rest}` : '[闪照]'
}

/**
 * 探测 QQ 闪照占位消息，能拿到图就替换成**普通图片**（不做 spoiler，
 * 用户只想看图），拿不到就退干净文案。
 *
 * - 幂等：同一 chat+messageId 只调一次 get_msg；已有媒体段的消息直接跳过。
 * - 超时：get_msg 超时/抛错都只 warn，然后走文本回退。
 */
export async function resolveQQFlashPlaceholder(
  msg: UnifiedMessage,
  qqClient: Pick<IQQClient, 'getMessage'> | null | undefined,
  options: FlashPlaceholderOptions = {},
): Promise<FlashPlaceholderOutcome> {
  const log = options.logger ?? logger
  const content: MessageContent[] = Array.isArray(msg?.content) ? msg.content : []

  // 已经有媒体段 = 要么不是闪照，要么已经被解析过 → 不碰（幂等）。
  if (content.length === 0 || hasMediaSegment(content))
    return 'skipped'

  const text = contentText(content)
  if (!isFlashPlaceholderText(text))
    return 'skipped'

  const key = probeKey(msg)
  if (probedKeys.has(key)) {
    msg.content = cleanFlashContent(content)
    return 'text'
  }
  rememberProbe(key)

  if (!qqClient || typeof qqClient.getMessage !== 'function') {
    msg.content = cleanFlashContent(content)
    log.debug?.(`[闪照] QQ client has no getMessage for ${msg.id}; keeping text placeholder`)
    return 'text'
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  let fetched: UnifiedMessage | null = null
  try {
    fetched = await withTimeout(
      qqClient.getMessage(String(msg.id)),
      timeoutMs,
      `get_msg(${msg.id})`,
    )
  }
  catch (error) {
    // 只 warn 一次：这条消息已进 probedKeys，不会再有第二次 get_msg。
    log.warn(error, `[闪照] get_msg probe failed for message ${msg.id}, falling back to text`)
    msg.content = cleanFlashContent(content)
    return 'text'
  }

  const image = extractImageSource(fetched)
  if (image) {
    // 普通图片即可：用户要的是「能看到图」，不保留闪照语义。
    msg.content = [{
      type: 'image',
      data: { url: image.url, file: image.file ?? image.url, isSpoiler: false },
    }]
    log.debug?.(`[闪照] recovered image from get_msg for ${msg.id}`)
    return 'image'
  }

  msg.content = cleanFlashContent(content)
  log.debug?.(`[闪照] get_msg returned no image for ${msg.id}; keeping text placeholder`)
  return 'text'
}

function hasMediaSegment(content: MessageContent[]): boolean {
  return content.some(segment => segment?.type === 'image'
    || segment?.type === 'video'
    || segment?.type === 'audio'
    || segment?.type === 'file'
    || segment?.type === 'sticker')
}

function contentText(content: MessageContent[]): string {
  return content
    .filter(segment => segment?.type === 'text')
    .map(segment => String((segment.data as any)?.text ?? ''))
    .join('')
    .trim()
}

function cleanFlashContent(content: MessageContent[]): MessageContent[] {
  return content.map((segment) => {
    if (segment?.type !== 'text')
      return segment
    const text = String((segment.data as any)?.text ?? '')
    if (!isFlashPlaceholderText(text))
      return segment
    return { type: 'text', data: { ...(segment.data as any), text: cleanFlashPlaceholderText(text) } }
  })
}

function probeKey(msg: UnifiedMessage): string {
  return `${msg.platform ?? 'qq'}:${msg.chat?.id ?? ''}:${msg.id}`
}

function rememberProbe(key: string): void {
  probedKeys.add(key)
  if (probedKeys.size <= PROBE_CACHE_LIMIT)
    return
  const oldest = probedKeys.values().next().value
  if (oldest !== undefined)
    probedKeys.delete(oldest)
}

/**
 * 从 get_msg 的返回里找图片地址。
 * 先看已转换的 content（`image`/`flash`/`sticker`），再兜底扫 metadata.raw 的
 * 原始段与 CQ 字符串 —— 换 NapCat 版本时把新段结构也覆盖上。
 */
function extractImageSource(fetched: UnifiedMessage | null | undefined): ImageSource | null {
  if (!fetched)
    return null

  const content = Array.isArray(fetched.content) ? fetched.content : []
  for (const segment of content) {
    const type = String(segment?.type ?? '')
    if (type !== 'image' && type !== 'flash' && type !== 'sticker')
      continue
    const source = sourceFromData(segment?.data)
    if (source)
      return source
  }

  const raw: any = (fetched.metadata as any)?.raw
  const rawSegments = Array.isArray(raw?.message) ? raw.message : []
  for (const segment of rawSegments) {
    const type = String(segment?.type ?? '')
    if (type !== 'image' && type !== 'flash' && type !== 'mface' && type !== 'sticker')
      continue
    const source = sourceFromData(segment?.data)
    if (source)
      return source
  }

  const rawText = typeof raw?.raw_message === 'string' ? raw.raw_message : ''
  return sourceFromCq(rawText)
}

function sourceFromData(data: any): ImageSource | null {
  if (!data || typeof data !== 'object')
    return null
  const url = normalizeHttpUrl(data.url)
    ?? normalizeHttpUrl(data.file)
    ?? normalizeHttpUrl(data.path)
  if (!url)
    return null
  const file = typeof data.file === 'string' && data.file ? data.file : undefined
  return { url, file: file && /^https?:/i.test(file) ? file : url }
}

function sourceFromCq(rawText: string): ImageSource | null {
  if (!rawText)
    return null
  CQ_MEDIA_TAG.lastIndex = 0
  let match = CQ_MEDIA_TAG.exec(rawText)
  while (match) {
    const body = match[1] ?? ''
    const candidate = /(?:^|,)url=([^,\]]+)/.exec(body)?.[1]
      ?? /(?:^|,)file=([^,\]]+)/.exec(body)?.[1]
    const url = normalizeHttpUrl(candidate)
    if (url)
      return { url, file: url }
    match = CQ_MEDIA_TAG.exec(rawText)
  }
  return null
}

function normalizeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim().replace(/&amp;/g, '&')
  if (!trimmed)
    return undefined
  if (/^https?:\/\//i.test(trimmed))
    return trimmed
  // 协议相对地址（`//host/path`）补成 https。
  if (trimmed.startsWith('//'))
    return `https:${trimmed}`
  return undefined
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    return promise

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
    // 超时后不让计时器拖住进程（bun/node 都支持 unref）。
    ;(timer as any)?.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
