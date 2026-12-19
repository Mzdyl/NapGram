/* eslint-disable eslint-comments/no-unlimited-disable */
/* eslint-disable */
import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import type { Instance, IQQClient } from '../../../runtime-types.js'
import type { MediaFeatureSource } from './mediaSource.js'
import type { NormalizedFile } from './FileNormalizer.js'
import type { SelfAtMentionTarget, TelegramMentionEntity } from '../utils/render.js'
import { basename, parsePath } from '../../../../../shared/utils/path.js'
import { errorMessage } from '../../../../../shared/utils/errors.js'
import { looksLikeStillImage } from '../../../../../shared/utils/napcatMedia.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import {
  describeMediaSource,
  IMAGE_FETCH_FAILED_TEXT,
  isMediaFetchError,
  MediaFetchError,
  TG_MTPROTO_MAX_UPLOAD_BYTES,
} from '../../../../../shared/utils/qqMediaFetch.js'
import { isAnimatedStickerSource, toStaticPng, toTelegramAnimationMp4, toTelegramStickerWebp } from '@napgram/media-kit'
import { Transformer } from '@napi-rs/image'
import { normalizeUserIdentity } from '@napgram/env-kit'
import { and, db, eq, schema } from '../../../capabilities/db.js'
import { env, flags } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { formatSenderLabel } from '../utils/emoji.js'
import { formatForwardBrief } from '../utils/forwardBrief.js'
import { containsQqFaceLink, describeHeaderCardBody, isTextTooLongError, materializeSelfAtMention, normalizeQqFaceLinks, renderContent, splitTelegramText, TELEGRAM_TEXT_LIMIT, unescapeLiteralNewlines, wrapSelfAtMention } from '../utils/render.js'
import { AudioConverter } from './AudioConverter.js'
import { FileNormalizer, isStreamableLocalFile } from './FileNormalizer.js'
import { HeaderCardSelfHealer } from './HeaderCardSelfHeal.js'
import { attachSentTelegramMessages, extractSentTelegramMessages, MediaSender } from './MediaSender.js'
import { RichHeaderBuilder } from './RichHeaderBuilder.js'
import { createMediaBytesCache, qqMediaCacheKey } from '../../../../../shared/media/cache.js'

export { extractSentTelegramMessages }

const ALLOWED_TELEGRAM_DICE = new Set(['🎲', '🎯', '🏀', '⚽️', '🎳', '🎰'])

/**
 * Telegram 的媒体 caption 上限（服务端超了直接 MEDIA_CAPTION_TOO_LONG）。
 * 昵称 + 正文超出这个长度时不能硬塞：切一段留在 caption 上，剩下的另发一条文本。
 */
const TG_CAPTION_MAX_LENGTH = 1024

/**
 * Telegram photo 档的入链前预检（与 Q2TG 同口径，ForwardService.ts:376 / forwardHelper.ts:52-61）：
 *   - 体积 >10MB → photo 一定被拒；
 *   - 宽高比 >20（任一边）或 `w+h > 10000` → photo 尺寸校验不过。
 * 以前是「整图上传 photo → 被拒 → 再退 document」，白传一次；这里在 build 之前判掉。
 * 读不到尺寸（非图片字节 / 损坏文件）时不做任何假设 —— 保持原逻辑，不阻断。
 */
const TG_PHOTO_MAX_BYTES = 10 * 1024 * 1024
const TG_PHOTO_MAX_EDGE_RATIO = 20
const TG_PHOTO_MAX_WIDTH_HEIGHT_SUM = 10_000

function readImageDimensions(source: Uint8Array): { width: number, height: number } | undefined {
  try {
    const meta = new Transformer(source).metadataSync()
    if (!meta?.width || !meta?.height)
      return undefined
    return { width: meta.width, height: meta.height }
  }
  catch {
    // 读不到尺寸（不是图片 / 截断 / 不支持的容器）就交回原逻辑
    return undefined
  }
}

/** 返回跳过 photo 档的原因；`undefined` = 照常发 photo。 */
function describePhotoBudgetSkip(source: Uint8Array): string | undefined {
  if (source.length > TG_PHOTO_MAX_BYTES)
    return `体积 ${(source.length / 1024 / 1024).toFixed(1)}MB > ${TG_PHOTO_MAX_BYTES / 1024 / 1024}MB`
  const dims = readImageDimensions(source)
  if (!dims)
    return undefined
  const ratio = Math.max(dims.width, dims.height) / Math.min(dims.width, dims.height)
  if (ratio > TG_PHOTO_MAX_EDGE_RATIO)
    return `宽高比 ${dims.width}x${dims.height} (${ratio.toFixed(1)}:1) > ${TG_PHOTO_MAX_EDGE_RATIO}:1`
  if (dims.width + dims.height > TG_PHOTO_MAX_WIDTH_HEIGHT_SUM)
    return `宽+高 ${dims.width + dims.height} > ${TG_PHOTO_MAX_WIDTH_HEIGHT_SUM}`
  return undefined
}

/**
 * 昵称卡片那条消息的正文：由 `describeHeaderCardBody(msg.content)` 给一句**可见**的话
 * （`[发送了图片]` / `[转发了消息]` …，见 forward/utils/render.ts）。
 *
 * 历史（别再走回去）：`U+200B` 零宽空格 → `U+3164` Hangul Filler 两版都被 Telegram 判空，
 * 线上实测 `400 MESSAGE_EMPTY`（2026-11-29T13:30:44Z，QQ 报文 `"message": []`，
 * 卡片正文就是那个不可见字符）。
 *
 * 逐层查过之后，判空发生在**服务端**，不是我们自己的代码：
 *   - mtcute 不 trim 纯字符串正文：`_normalizeInputText` 对 string 直接 `return [input, undefined]`
 *     （normalize-text.js:20-25），只有 `{text, entities}` 才走 `trimStart()/trimEnd()`（同文件 :47-56）；
 *   - 就算走 JS 的 `trim()`，六个候选（U+200B/U+3164/U+2800/U+00AD/U+2063/U+115F）实测
 *     裁剪后长度都还是 1，NFKC 也不改它们 —— 所以「换个更隐蔽的字符就能过」这条推理站不住；
 *   - 结论：Telegram 对「整条正文没有任何可见字形」有自己的判据，不可见字符一律算空。
 *     因此正文必须是用户**看得见**的字。
 */

/**
 * 合并转发的取内容预算。超过就不等了：正文保持空，渲染成 `[转发消息]`，
 * 别让一条拉不动的转发把后续消息全堵住（NapCat 侧的真超时由 adapter 兜）。
 */
const FORWARD_FETCH_BUDGET_MS = 8_000

/**
 * 取不到正文时的占位文案。带 `x0` 的旧文案已经没人要看「有 0 条」。
 *
 * 必须**自己说清是「取不到」**：以前的 `[转发消息]` 和「转发里确实什么都没有」长得一模一样，
 * 线上 2026-12-01T15:02:03Z / 19:00:57Z 两条（chat=924225889）就是这样 —— 气泡发出去了，
 * 用户看到的却是光秃秃一个 `[转发消息]`，没人能判断内容到底丢没丢。
 */
const FORWARD_PLACEHOLDER_TEXT = '[转发消息] 内容无法获取'

/** 给 `get_forward_msg` 兜一个总预算（含 adapter 内部的媒体水合） */
function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`forward content fetch timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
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

/** 看是不是一个 object 记录（报文可能来自任何适配器） */
function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null
}

/**
 * 把 `get_forward_msg` 返回的节点（`ForwardMessage`：`{ user_id, nickname, time, message }`，
 * 来自 `napcatConvert.napCatForwardMultiple`）归一成 `UnifiedMessage`。
 *
 * `content.data.messages` 的既定形态是 `UnifiedMessage[]`（见 `ForwardContent` 与
 * `ForwardFeature.toPluginSegments`），`formatForwardBrief` 也按 `{ sender, content }` 读，
 * 所以这里补成完整形状，而不是塞 `{ userId, userName, segments }` 那种插件段。
 */
function forwardNodesToUnifiedMessages(nodes: unknown, chatId: string): UnifiedMessage[] {
  if (!Array.isArray(nodes))
    return []

  const out: UnifiedMessage[] = []
  nodes.forEach((node, index) => {
    if (!isRecord(node))
      return

    // 已经是统一形态（`{ sender, content }`）就原样透传，只补 id/chat
    const isUnified = isRecord(node.sender) && (Array.isArray(node.content) || Array.isArray(node.segments))
    const sender = isUnified
      ? { id: String(node.sender.id ?? ''), name: String(node.sender.name ?? '') }
      : {
          id: String(node.user_id ?? node.senderId ?? ''),
          name: String(node.nickname ?? node.userName ?? node.sender_name ?? ''),
        }

    const rawSegments = Array.isArray(node.message)
      ? node.message
      : Array.isArray(node.segments)
        ? node.segments
        : Array.isArray(node.content)
          ? node.content
          : []

    const content = rawSegments
      .map((segment: unknown) => forwardElemToContent(segment))
      .filter((segment: MessageContent | null): segment is MessageContent => segment !== null)

    // 有正文但一个段都提不出来（纯引用/未知段）：留一条纯文本占位，别让它变成空行
    if (content.length === 0) {
      const fallback = typeof node.raw_message === 'string' ? node.raw_message.trim() : ''
      content.push({ type: 'text', data: { text: fallback } })
    }

    out.push({
      id: String(node.seq ?? node.message_id ?? node.id ?? `${chatId}-${index}`),
      platform: 'qq',
      sender,
      chat: { id: chatId, type: 'group' },
      content,
      timestamp: Number(node.time) > 0 ? Number(node.time) * 1000 : Date.now(),
    })
  })
  return out
}

/**
 * 单个转发节点里的消息段 → `MessageContent`。
 *
 * `ForwardMessage.message` 的元素是「摊平」的（`{ type: 'text', text: 'hi' }`），
 * 既可能带 `data` 也可能字段在顶层，统一按「payload = data ?? 元素本身」处理，
 * 再映射成 `{ type, data }` —— 简报只认 `data.text`，可直接读。
 */
function forwardElemToContent(segment: unknown): MessageContent | null {
  if (typeof segment === 'string')
    return { type: 'text', data: { text: segment } }
  if (!isRecord(segment))
    return null

  const type = typeof segment.type === 'string' ? segment.type : ''
  const payload: Record<string, any> = isRecord(segment.data) ? segment.data : segment

  switch (type) {
    case 'text':
      return { type: 'text', data: { text: String(payload.text ?? '') } }
    case 'at': {
      const uid = payload.userId ?? payload.qq
      const name = String(payload.userName ?? '').trim()
        || String(payload.text ?? '').replace(/^@/, '').trim()
        || String(uid ?? '')
      return { type: 'at', data: { userId: String(uid ?? ''), userName: name } }
    }
    case 'reply':
      return null
    case 'face':
    case 'sface':
      return { type: 'face', data: { id: payload.id, text: payload.text ?? '' } }
    case 'image':
    case 'mface':
      return { type: 'image', data: { url: payload.url, file: payload.file ?? payload.url } }
    case 'video':
      return { type: 'video', data: { url: payload.url, file: payload.file ?? payload.url } }
    case 'record':
      return { type: 'audio', data: { url: payload.url, file: payload.file ?? payload.url } }
    case 'file':
      return { type: 'file', data: { name: payload.name ?? payload.file, file: payload.file, url: payload.url } }
    case 'dice':
    case 'rps':
      return { type: 'dice', data: { value: payload.result } }
    case 'json':
    case 'markdown': {
      const text = typeof payload.data === 'string' ? payload.data : (payload.text ?? '[卡片消息]')
      return { type: 'text', data: { text: String(text) } }
    }
    case 'forward':
    // 嵌套转发不再递归拉取（会把 8s 预算吃成指数）：简报里显示 `[转发消息]`
      return { type: 'forward', data: { messages: [] } }
    default:
      return { type: 'text', data: { text: String(payload.text ?? '') } }
  }
}

/**
 * 「一次 Telegram API 调用」的重试器。由 ForwardFeature 注入（即 `executeTelegramSendWithRetry`，
 * 只认 FLOOD_WAIT，最多 3 次）。
 */
export type TelegramCallRetry = <T>(call: () => Promise<T>) => Promise<T>

/** `chat.client.*` 里每个方法各自就是一次 TG API 调用，失败即整体没落地 → 可以单独重放。 */
const RETRYABLE_CLIENT_CALLS = new Set(['sendMedia', 'sendMediaGroup'])
const FLOOD_RETRY_WRAPPED = Symbol.for('napgram.telegramChatFloodRetry')

/**
 * 把 FLOOD_WAIT 重试的**边界**收窄到「一次 API 调用」：只重放失败的那一次
 * `chat.sendMessage` / `chat.client.sendMedia` / `chat.client.sendMediaGroup`。
 *
 * 为什么必须收窄：以前重试包在 `sendToTelegram` 外面，等于把整条 QQ 消息重跑一遍。
 * 而卡片状态（`headerCardTried` / `headerCardDelivered`）是**每次调用**的局部变量，
 * 重跑时又回到 false → 再发一张昵称卡；相册 / 语音 / 位置这些已经有回执的出口也会重发。
 * 触发面是「卡片成功后某个出口抛 FLOOD_WAIT」：溢出文本、`[语音, 文本]` 的第二段、
 * dice / location（后两者在 MediaSender 里没有 try/catch）。
 *
 * 现在这些出口的失败只影响自己那一次调用：重试回到同一个 await 点，宿主循环的
 * `headerCardTried` / `mediaBatch` / `lastSent` 全都还是原来那份状态，卡片一条消息最多一张。
 *
 * 安全性：只重放 FLOOD_WAIT —— 服务端**拒绝**了这次请求、什么都没落地，重发不会多出消息；
 * 「可能已经落地」的失败（网络超时等）仍然原样抛出，不由这里重试。
 *
 * 其它属性/方法原样转发，函数一律 bind 到**真实对象**上（`this` 不被 Proxy 换掉，
 * mtcute 包装类的私有字段才不会炸）。返回的 facade 可重复套用（有幂等标记）。
 */
export function withFloodWaitRetry(chat: any, retry: TelegramCallRetry): any {
  if (!chat || typeof chat !== 'object' || chat[FLOOD_RETRY_WRAPPED])
    return chat

  const retryingSendMessage = (...args: any[]) =>
    retry(() => chat.sendMessage.apply(chat, args))

  const rawClient = chat.client
  const client = rawClient && typeof rawClient === 'object'
    ? new Proxy(rawClient, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target)
          if (typeof value !== 'function')
            return value
          if (typeof prop === 'string' && RETRYABLE_CLIENT_CALLS.has(prop))
            return (...args: any[]) => retry(() => value.apply(target, args))
          return value.bind(target)
        },
      })
    : rawClient

  return new Proxy(chat, {
    get(target, prop) {
      if (prop === FLOOD_RETRY_WRAPPED)
        return true
      if (prop === 'client')
        return client
      if (prop === 'sendMessage' && typeof target.sendMessage === 'function')
        return retryingSendMessage
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * 本实例自己的 QQ 号。NapCat 的 at 段里 `qq` 可能是字符串也可能是数字，这里统一成字符串比。
 * `Instance.qqUin` 本身就是 `qqClient?.uin` 的 getter，但测试/插件可能只给其中一个，所以都试。
 */
export function resolveSelfQqUin(instance: any): string {
  for (const raw of [instance?.qqClient?.uin, instance?.qqUin, instance?.qq?.uin]) {
    if (raw === undefined || raw === null)
      continue
    const uin = String(raw).trim()
    if (uin && uin !== '0')
      return uin
  }
  return ''
}

/**
 * at 段是不是「@ 我」。
 *
 * Q2TG 在 QQ 侧直接用事件自带的 `atme`（q2tg `main/src/client/OicqClient.ts:193`），
 * NapGram 的 `UnifiedMessage` 没有这个字段，只能自己拿本账号 UIN 比 at 段的 `userId`。
 *
 * @全体成员 不是真实 QQ 号（`all` / `-1`）：它有自己的文本 `@全体成员`，绝不能算成「@我」，
 * 否则每条公告都会让 bot 自己弹一次提及。
 */
export function isSelfAtSegment(content: any, selfUin: string): boolean {
  if (!content || content.type !== 'at' || !selfUin)
    return false
  const data: any = content.data ?? {}
  if (data.isAll === true)
    return false
  const raw = data.userId ?? data.qq
  if (raw === undefined || raw === null)
    return false
  const userId = String(raw).trim()
  if (!userId || userId.toLowerCase() === 'all' || userId === '-1')
    return false
  return userId === selfUin
}

/** username 只认合法形态：去空白、去前导 `@`，带空格/怪字符的一律当没有 */
function normalizeUsername(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim().replace(/^@+/, '').trim() : ''
  return /^[\w.]{1,32}$/.test(value) ? value : ''
}

/**
 * 把 owner 身份值解析成 **TG** user id。
 *
 * 平台命名空间不许自己剥：`tg:u:123` 和 `qq:u:123` 只差三个字母，剥错就把一个 QQ 号
 * 当成 TG id 去提及陌生人。归一化统一交给 env-kit 的 `normalizeUserIdentity`
 * （`packages/core/env-kit/src/admin-identity.ts`），本函数只补一层「命名空间必须是 tg、
 * 裸值按 tg 解释」的判断（和 `admin-access.ts` 的 `scopeIdentity` 同一口径）。
 *
 * 测试里 `@napgram/env-kit` 常被半 mock（只桩 `env`/`flags`）：拿不到函数时判为未配置，
 * 宁可退化成 `@username` 文本提及，也不在这里手搓第二套前缀解析。
 */
function toTelegramUserId(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '')
    return undefined
  if (typeof normalizeUserIdentity !== 'function')
    return undefined
  const normalized = normalizeUserIdentity(value as any) // 'tg:123' | 'qq:123' | '123'
  if (!normalized || normalized.startsWith('qq:'))
    return undefined
  const localId = normalized.startsWith('tg:') ? normalized.slice(3) : normalized
  if (!/^\d+$/.test(localId))
    return undefined
  const userId = Number(localId)
  return Number.isSafeInteger(userId) && userId > 0 ? userId : undefined
}

/**
 * 「@ 本实例」在 TG 侧指向的人：**pair 的 TG 所有者本人**，绝不是转发机器人。
 *
 * id 来源（先到先得）：
 * 1. `instance.tgUserBot.me.id` —— 个人模式下登录的那个用户会话就是所有者本人，最可靠；
 * 2. `instance.owner` —— 实例记录里的 TG 账号 id（`admin-access.ts`：owner 是 TG id，
 *    裸值按 tg 命名空间解释），可能是 `tg:u:123` 形态，统一走 `normalizeUserIdentity`；
 * 3. `pair.ownerTgId` —— `ForwardPairRecord` 里没有这个字段（pair 只存 tgChatId/threadId），
 *    部署侧若给 pair 补了 owner 也认。
 */
export function resolveOwnerTgId(instance: any, pair: any): number | undefined {
  return toTelegramUserId(instance?.tgUserBot?.me?.id)
    ?? toTelegramUserId(instance?.owner)
    ?? toTelegramUserId(pair?.ownerTgId)
}

/**
 * QQ 里 @ 了本实例 → TG 侧**原地**换成的提及目标。
 *
 * 以前的实现是在正文**末尾追加** `@<bot 用户名>`（Q2TG `ForwardService.ts:591-595` 的做法），
 * 落到真实群里就是用户截图那一幕：`@Mzdyl 666 @ml_qq2tg_bot` —— 位置跑到末尾，而且 @ 的是
 * 机器人账号本身，不是所有者。现在改成「原位置的 at 段换成指向所有者的提及」：
 *
 * - 有 username → 文本 `@owner` + `messageEntityMention`（真提及，会推送）；
 * - 只有 id → 文本保留 QQ 原文（`@Mzdyl`）+ `messageEntityMentionName`（text_mention，
 *   TL 里按 id 指人，显示什么由正文决定）；
 * - 两样都没有 → 返回 undefined，调用方保留 `@Mzdyl` 原文，一个实体都不加。
 *
 * 注意：**绝不回退到 `tgBot.me.username`** —— 那正是「@ 到机器人」这个 bug 的来源。
 */
export function resolveOwnerAtMention(instance: any, pair: any): SelfAtMentionTarget | undefined {
  const username = normalizeUsername(instance?.tgUserBot?.me?.username)
    || normalizeUsername(pair?.tgOwnerUsername)
    || normalizeUsername(pair?.ownerUsername)
    || normalizeUsername(pair?.tgUsername)
  const userId = resolveOwnerTgId(instance, pair)

  if (username)
    return { text: `@${username}`, userId }
  if (userId)
    return { text: '', userId }
  return undefined
}

export class TelegramSender {
  private readonly logger = getLogger('ForwardFeature')
  private readonly audioConverter: AudioConverter
  private readonly fileNormalizer: FileNormalizer
  private readonly richHeaderBuilder: RichHeaderBuilder
  private readonly mediaSender: MediaSender
  /**
   * 卡片**发出之后**的回读校验（「发送 ≠ 成功」，见 `HeaderCardSelfHeal.ts`）。
   *
   * 放在实例上而不是模块级单例：熔断状态跟着「一个实例一条 TG 通道」走，
   * 一条通道挂了不该顺带把别的实例的自愈也关掉。
   */
  private readonly headerCardSelfHealer: HeaderCardSelfHealer
  /**
   * QQ 表情 → TG 原生贴纸的**字节**缓存（`CACHE_DIR/qq-sticker-<id>.webp`）。
   *
   * `toTelegramStickerWebp` 一次要跑 sharp 解码 + 最多 6 次 webp 重编码（512px / 512KB 约束），
   * 而 QQ 表情在群里被连发 N 次是常态 —— 键拿的是 NapCat 的 `elem.file`（md5/uuid），
   * 同一张表情的第二次发送就该是 0 次编码（Q2TG 的 `convert.webp(elem.file, …)` 同理）。
   */
  private readonly stickerCache = createMediaBytesCache({
    dir: env.CACHE_DIR,
    logger: getLogger('TelegramSender'),
  })

  constructor(
    private readonly instance: Instance,
    private readonly mediaSource?: MediaFeatureSource,
    private readonly contentRenderer: (content: MessageContent) => string = renderContent,
    /**
     * 取合并转发正文用的 QQ 客户端。
     *
     * **必须由构造方注入**（`ForwardFeature` 手里那个 `IQQClient`），不能只读 `instance.qqClient`：
     * `instance.qqClient` 是宿主在 `ConnectionSupervisor` 里挂上去的可选字段（断开时会被置
     * `undefined`），而未注入时 `ensureForwardMessages` 会**静默**提前 return —— 线上 13 小时
     * 日志里 `get_forward_msg` 一次都没被调用过，两条合并转发直接渲染成占位（见
     * `FORWARD_PLACEHOLDER_TEXT` 的注释）。
     */
    private readonly qqClient?: IQQClient,
  ) {
    this.audioConverter = new AudioConverter()
    this.fileNormalizer = new FileNormalizer(mediaSource)
    this.richHeaderBuilder = new RichHeaderBuilder()
    this.mediaSender = new MediaSender(
      this.fileNormalizer,
      this.richHeaderBuilder,
      () => this.instance?.tgBot?.downloadMedia?.bind(this.instance.tgBot),
    )
    this.headerCardSelfHealer = new HeaderCardSelfHealer({ logger: this.logger })
  }

  async sendToTelegram(chat: any, msg: UnifiedMessage, pair: any, replyToMsgId: number | undefined, nicknameMode: string) {
    this.logger.debug(`Forwarding message to TG (sendToTelegram):\n${JSON.stringify(msg, null, 2)}`)
    // 好友配对（pair.qqChatType === 'private'）的头没有任何信息量 → 整体关掉：
    // 文本、媒体 caption、富头卡片都不带。
    // 注意不能只看 TG 会话类型：好友配对的 TG 侧是自动建的 supergroup（不是私聊），
    // 只看 chat.type 会把好友会话误判成群，于是又冒出「发来一张图片」的卡片。
    const isFriendPair = String((pair as any)?.qqChatType ?? '').toLowerCase() === 'private'
    const isPrivateTarget = isFriendPair || this.isPrivateChat(chat)
    // QQ 里有人 @ 本实例 → **原地**把那段 at 换成指向 TG 所有者的提及（不是末尾追加，
    // 也不能 @ 机器人账号 —— 见 resolveOwnerAtMention）。
    // 好友配对（DM）里没有「群里 @ 你」这回事，保持 QQ 原文（Q2TG 也只在非私聊时处理）。
    const selfUin = resolveSelfQqUin(this.instance)
    const selfAtMention = isPrivateTarget ? undefined : resolveOwnerAtMention(this.instance, pair)
    const mergedFlags = (Number(pair?.flags ?? 0) | Number(this.instance?.flags ?? 0))
    const hideQqNumber = (mergedFlags & flags.HIDE_ALL_QQ_NUMBER) !== 0
    /**
     * at 段渲染：只有「@ 本账号」换成占位符（`wrapSelfAtMention`），
     * @全体 / @别人 原样输出（`@全体成员` / `@名字`），一个字都不动。
     * 占位符的落地在 `sendTextChunked`（文本 + entities）和 `takeCaption`（纯文本）里。
     */
    const renderSegment = (content: MessageContent): string => {
      if (selfAtMention && content.type === 'at' && isSelfAtSegment(content, selfUin))
        return wrapSelfAtMention(this.contentRenderer(content))
      if (hideQqNumber && content.type === 'at') {
        const data: any = content.data ?? {}
        const uid = String(data.userId ?? data.qq ?? '').trim()
        const uname = String(data.userName ?? '').trim()
        if (data.isAll !== true && uid.toLowerCase() !== 'all' && uid !== '-1' && (!uname || uname === uid))
          return '@某成员'
      }
      return this.contentRenderer(content)
    }
    /** caption / 合并转发简报只能带纯文本：占位符在这里就落成 `@owner`，不带走任何实体 */
    const toPlainMentionText = (text: string): string =>
      selfAtMention ? materializeSelfAtMention(text, selfAtMention).text : text
    const showQQToTGNickname = nicknameMode[0] === '1' && !isPrivateTarget
    // 昵称后不再挂 QQ 号（`张三 (123456789):` 又长又难读）：改成按 UIN 取色的固定圆点，
    // 同一个人永远同一个色，群里扫一眼就能跟住一个人。取不到名字/号码时整行不发。
    const effectiveSenderName = hideQqNumber && !String(msg.sender.name ?? '').trim()
      ? (msg.sender.id ? '匿名用户' : '')
      : msg.sender.name
    const senderLabel = formatSenderLabel(effectiveSenderName, msg.sender.id)
    // 昵称头**只允许**一种落地形态：网页预览卡片（见 sendHeaderCard）。
    //
    // `pendingLabel` 是「昵称还没有落地的地方」的**唯一真相**（昵称头上唯一的共享状态）：
    //   - 非空 = 卡片还没发出去，昵称只能以 `🔴昵称:` 的文字头回到正文；
    //   - 空   = 身份已经由卡片承担（或已经作为文字头发过一次）。
    // 任何出口（卡片正文 / 媒体 caption / 纯文本 / 合并转发简报 / 位置 / 骰子）都不自己判断，
    // 一律走 takeFallbackLabel() —— 一条 QQ 消息里 `🔴昵称:` 最多出现一次，而且只在卡片失败时出现。
    let pendingLabel = showQQToTGNickname && senderLabel ? `${senderLabel}:` : ''
    let textParts: string[] = []
    /** 当前待发媒体批次之前是否已出现可见用户文本（`[text, image]` = true，`[image, text]` = false） */
    let textBeforeMedia = false

    const disableFlag = pair ? ((pair.flags | this.instance.flags) & flags.DISABLE_RICH_HEADER) : 0
    const useRichHeader = pair && env.WEB_ENDPOINT && !disableFlag && showQQToTGNickname

    // 富头卡片（small web preview）挂在一条**独立的文本消息**上：
    // - 纯文本 QQ 消息 → 卡片 + 正文仍合成 1 条（和以前一样）；
    // - 带媒体的 QQ 消息 → 卡片单独 1 条 + 媒体 1 条（用户要的是网页预览的观感一致性，
    //   明确接受多这一个气泡）。
    let richHeaderUrl: string | undefined
    if (useRichHeader) {
      richHeaderUrl = this.richHeaderBuilder.generateRichHeaderUrl(pair.apiKey, msg.sender.id, showQQToTGNickname ? (msg.sender.name || '') : ' ')
    }

    const replyTo = this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)
    const topicId = pair?.tgThreadId ? Number(pair.tgThreadId) : undefined
    if (topicId) {
      this.logger.info(`[Forward][QQ->TG] Sending to thread: ${topicId}`)
    }
    else {
      this.logger.info('[Forward][QQ->TG] Sending to General (no thread ID)')
    }

    let lastSent: any = null
    const sentMessages: any[] = []
    const recordSent = (sent: any): void => {
      for (const item of extractSentTelegramMessages(sent)) {
        if (item && !sentMessages.includes(item))
          sentMessages.push(item)
      }
      if (sent)
        lastSent = sent
    }
    /**
     * 「这次真被某个分支接住」的段数。
     *
     * 收尾那条 `空正文` warn 的唯一判据（见 `flushPending`）：语音 / 文件 / 位置 / 骰子 /
     * 合并转发都不写 `textParts`，用「正文是否为空」判必然误报。
     */
    let meaningfulSegments = 0
    // 同一条 QQ 消息里的图片/视频攒成一个相册（Telegram 的 media group 只收 photo/video）
    const mediaBatch: MessageContent[] = []

    /**
     * 头部状态机：**一条 QQ 消息最多一张卡片**，卡片落地后昵称就只属于那张卡片。
     *
     * 以前这里靠「发完卡片顺手把 pendingLabel 清空」——只要哪个分支忘了清、或者
     * 先取 caption 再补卡片，`🔴昵称:` 就会又跑进媒体的 caption（用户实测到的
     * 「卡片 + caption 里还有昵称」）。现在把「卡片是否已落地」做成显式状态：
     * 文字头只在卡片**压根发不出去**时才允许出现，任何分支都改不动这条规则。
     */
    let headerCardDelivered = false
    /** 卡片尝试过就不再试：一条 QQ 消息最多一张卡，失败也只退回文字头 */
    let headerCardTried = false

    /**
     * 昵称退回文字头的**唯一判定点**：返回空串 = 卡片已经承担了身份，正文里不许再有昵称。
     *
     * 取走即消费（`pendingLabel = ''`），所以同一条 QQ 消息里 `🔴昵称:` 最多出现一次。
     * 以前每个出口各写一遍 `headerCardDelivered ? '' : pendingLabel`，漏一处就漏一行昵称
     * （合并转发简报、骰子、空正文卡片都各漏过一次），现在只有这一处。
     */
    const takeFallbackLabel = (): string => {
      const label = headerCardDelivered ? '' : pendingLabel
      pendingLabel = ''
      return label
    }

    /**
     * 取媒体 / 位置 / 合并转发要用的正文。
     *
     * **先发卡片、再取正文**：顺序焊死在这个函数里，任何调用点都不可能「先拿 caption
     * 再补卡片」——那正是「卡片 + `🔴昵称:`」的成因。
     * 卡片成功 → 昵称已经由卡片承担，返回值只剩用户自己的正文；
     * 卡片失败（或压根没配富头）→ `🔴昵称:` 作为文字头退回，身份信息不丢。
     */
    const takeCaptionWithLayout = async (): Promise<{ text: string, aboveMedia: boolean }> => {
      await sendHeaderCard()
      const hadTextBeforeMedia = textBeforeMedia
      // caption 走不了 entities（mtcute 媒体 caption 这条路径这里只传字符串），
      // 所以「@ 我」的占位符在这里落成 `@owner` 纯文本，位置保持不变
      const body = toPlainMentionText(textParts.join(' ').trim())
      const label = takeFallbackLabel()
      textParts = []
      textBeforeMedia = false
      richHeaderUrl = undefined
      return {
        text: [label, body].filter(Boolean).join('\n'),
        // 仅当 caption 顶部带有退回的 `🔴昵称:` 文字头，或 QQ 原消息本就是「字在前、图在后」时才置顶 caption；
        // 对 QQ 默认的「图在前、字在后」（如 `[image, text]`）保持图片在上、文字在下。
        aboveMedia: Boolean(label) || (Boolean(body) && hadTextBeforeMedia),
      }
    }
    const takeCaption = async (): Promise<string> => (await takeCaptionWithLayout()).text

    /**
     * caption 上限 1024（服务端 MEDIA_CAPTION_TOO_LONG）。
     * 超出的部分切出来单发：宁可多一个气泡，也不能吞字。尽量切在换行/空格处，别把词劈开。
     */
    const splitCaption = (text: string): { caption: string, overflow: string } => {
      if (text.length <= TG_CAPTION_MAX_LENGTH)
        return { caption: text, overflow: '' }
      const head = text.slice(0, TG_CAPTION_MAX_LENGTH)
      const cut = Math.max(head.lastIndexOf('\n'), head.lastIndexOf(' '))
      const keep = cut >= Math.floor(TG_CAPTION_MAX_LENGTH / 2) ? head.slice(0, cut) : head
      return { caption: keep.trimEnd(), overflow: text.slice(keep.length).trim() }
    }

    /**
     * @param onFirstSent 第一段真正发出去的消息（自愈要用它的 id 回读；
     *   `sendTextChunked` 返回的是**最后一段**，正文超长切段时那是续篇，不是挂卡片的那条）
     */
    const sendPlainText = async (
      text: string,
      richHeader?: string,
      onFirstSent?: (sent: any) => void,
    ): Promise<void> => {
      if (!text)
        return
      const { text: out, params } = this.richHeaderBuilder.applyRichHeader(text, richHeader)
      const body = typeof out === 'string' ? out : String((out as any)?.text ?? '')
      // 占位符 → `@owner` + entities 在 sendTextChunked 里做：**必须**等文本定型
      // （富头 unescape 过一遍、超长会切段）之后再算 offset，否则实体会指到半句话上。
      const sent = await this.sendTextChunked(
        chat,
        body,
        params,
        replyTo,
        selfAtMention,
        onFirstSent,
        chunkSent => recordSent(chunkSent),
      )
      if (sent)
        recordSent(sent)
    }

    /**
     * 卡片发出去 ≠ 卡片渲染成了卡片 —— 把「哪条消息、补什么文字头」交给自愈器。
     *
     * 线上事故（2026-11-29T13:30:44Z）：卡片正文是不可见字符时 Telegram 回
     * `400 MESSAGE_EMPTY`，**整条被拒**，但发送侧认为已经落地；富头描述符又带
     * `required: false`，服务端抓不到卡就静默降级成一条纯文本 —— 两种情况下用户都只有
     * 「没有卡片、只剩一行昵称」可看，而代码里没有任何一处会去确认。
     *
     * 所以卡片落地之后 3 秒把那条消息读回来，确认 `media` 是 webpage；
     * 不是就 edit 成 `🔴昵称:` 文字头（身份不丢），读不回来就只 warn（不重试、不补发）。
     * 判定 / 熔断 / 定时器全在 `HeaderCardSelfHeal.ts`，这里只负责交出「哪条消息、什么文字头」。
     */
    const scheduleHeaderCardVerify = (sent: any, caption: string, label: string): void => {
      try {
        const chatId = (sent as any)?.chat?.id ?? (chat as any)?.chat?.id ?? (chat as any)?.id
        const messageId = (sent as any)?.id
        this.headerCardSelfHealer.scheduleVerify({
          client: (chat as any)?.client,
          chatId,
          messageId,
          // 文字头 = 昵称 + 卡片那条原来的正文：身份回来了，
          // 原来的内容（`[发送了图片]` / 用户自己的话）也一个字不丢
          fallbackText: [label, caption].filter(Boolean).join('\n'),
          shouldHeal: async () => {
            if (typeof (db as any)?.select !== 'function' || !schema?.message)
              return true
            try {
              const tgChatId = BigInt(String(chatId))
              const tgMsgId = BigInt(messageId)
              const conditions = [
                eq(schema.message.tgChatId, tgChatId),
                eq(schema.message.tgMsgId, tgMsgId),
              ]
              if (this.instance?.id !== undefined)
                conditions.push(eq(schema.message.instanceId, this.instance.id))
              const rows = await db
                .select({ ignoreDelete: schema.message.ignoreDelete })
                .from(schema.message)
                .where(and(...conditions))
                .limit(1)
              return rows?.[0]?.ignoreDelete !== true
            }
            catch {
              return true
            }
          },
          context: `qqMsgId=${msg.id || '-'}, nicknameMode=${nicknameMode}`,
        })
      }
      catch (e) {
        // 自愈排队失败绝不影响发送：卡片这时候已经发出去了
        this.logger.warn(e, '[Forward] 卡片校验排队失败（不影响已发出的消息）')
      }
    }

    /**
     * 昵称头**唯一**的落地形态：一条带网页预览卡片的独立文本消息。
     *
     * 为什么单独一条：网页预览卡片（小字站点名 + 大字昵称 + 方头像）是用户唯一认可的观感，
     * 而 caption 只放纯文本、塞不进卡片 —— 硬塞会变成一张超大卡片。
     * 所以带媒体时固定两条：卡片承担身份，媒体的 caption 里不再有 `🔴昵称:`。
     *
     * 幂等：`headerCardTried` 保证一条 QQ 消息只发一张卡，后面无论还有几张图/几段语音
     * 都不会再补一张。成功时置 `headerCardDelivered` —— 这个标记是「昵称还能不能出现在
     * caption / 正文里」的唯一真相，不依赖某个分支记得清变量。
     * 失败隔离：卡片发不出去只 warn，昵称退回文字头，媒体照发（绝不让身份信息一起消失）。
     *
     * 正文：**用户自己的正文**；用户这条消息没有可见文字时，用 `describeHeaderCardBody()`
     * 按内容类型给一句人话（`[发送了图片]` / `[转发了消息]` …）。
     * 以前这里是 `body || label`：任何「正文为空」的消息（空的 content、空文本段、
     * 只剩被吃掉的 reply 段）都会把 `🔴昵称:` 写成卡片那条的正文 —— 卡片（网页预览）在上、
     * 这行正文在下，就是用户截图那个重复。
     * 上一版又改用不可见字符（U+200B → U+3164）当占位，两版都被 Telegram 判空
     * （`messages.sendMedia` 的 caption 裁完是空串 → `400 MESSAGE_EMPTY`，卡片整条不落地）。
     * 可见文案既不可能被判空，用户也不用猜「这条为什么只有一张卡」。
     *
     * @param body 卡片那条消息要带的正文字（纯文本消息把自己的正文挂上来；带媒体时留空）
     * @returns 卡片是否落地 —— false 时调用方按「昵称退回文字头」处理，本函数不碰正文
     */
    const sendHeaderCard = async (body: string = ''): Promise<boolean> => {
      const card = richHeaderUrl
      if (headerCardTried || !card || !pendingLabel)
        return false
      headerCardTried = true
      richHeaderUrl = undefined
      /** 卡片落地后昵称就归卡片所有：清掉 `pendingLabel`，后面任何正文都不许再写一遍 */
      const deliver = async (caption: string): Promise<boolean> => {
        // 清空前先留一份：真没渲染成卡片时，它就是补上去的那行文字头
        const cardLabel = pendingLabel
        // 挂预览的是**第一段**（`sendTextChunked` 只给第一段带 media），所以只认它
        let cardMessage: any
        // `media = { type:'webpage', url:richHeaderUrl, size:'small', required:false }`
        // → `TelegramChat.sendMessage` 转给 `client.sendMedia`
        // → TL `inputMediaWebPage{url, force_small_media, optional:true}`
        // （`normalize-input-media.js:175-183`）。**唯一**被线上验证能出卡的形态：
        // az-server 的 access.log 里 TelegramBot 每次都对 richHeader 与 `/qqAvatar/<uin>`
        // 各抓一次（抓缩略图 = 服务端真的把预览建出来了）。
        //
        // `required` 必须是 **false**：`optional = !required`（同上），而 TL 里「不设 optional」
        // 的语义是「建不出预览就回 `WEBPAGE_NOT_FOUND`，整条消息发送失败」—— 不是「强制出卡」。
        // 设成 true 只会把「没有卡片」升级成「连正文都没有」。
        //
        // 不做「失败后退回正文带 URL 重发」：超时那种失败可能消息其实已经落地，
        // 重发就是用户最讨厌的重复气泡；失败就让昵称退回文字头（调用方已有这条路）。
        this.logger.debug(`[Forward] 昵称卡片走 webpage 描述符：${card}`)
        await sendPlainText(caption, card, (sent) => {
          cardMessage = sent
        })
        headerCardDelivered = true
        pendingLabel = ''
        // 「发送 ≠ 成功」：8 秒后回读这条消息，确认描述符到底落没落地（见 HeaderCardSelfHeal）
        scheduleHeaderCardVerify(cardMessage, caption, cardLabel)
        return true
      }
      try {
        return await deliver(body || describeHeaderCardBody(msg.content))
      }
      catch (e) {
        // 卡片没落地 → `pendingLabel` 原样留着，昵称退回文字头（caption / 正文 / 简报）
        this.logger.warn(e, '[Forward] 昵称卡片发送失败，昵称退回文字头（caption / 正文），媒体继续发送')
        return false
      }
    }

    /**
     * 把攒下的「文本 + 媒体」一次发完：
     * - 只有文本：1 条消息（富头卡片也挂这条）→ 1 个气泡
     * - 有媒体：**先**一条带卡片的文本（身份），**再**一条媒体（caption 只留用户正文）→ 2 个气泡
     * - caption 装不下：媒体照发，溢出的文本在媒体之后补一条
     *
     * @param options.final 循环结束后的**收尾**调用。只有收尾才允许打「空正文」那条 warn：
     *   循环中途的调用经常只是「先把攒着的相册落盘」，此时 `textParts` 天然是空的。
     */
    const flushPending = async (options: { final?: boolean } = {}): Promise<void> => {
      if (mediaBatch.length === 0) {
        const body = textParts.join(' ').trim()
        if (!body && !pendingLabel) {
          // 走到这里 = 这一整套 content 一个可发送的东西都没算出：
          // 段全是 `placeholder` 哨兵（`:578` 直接 break）、或只剩被 `replyTo` 吃掉的
          // reply 段。以前这里直接 return —— 调用方拿到 null，`if (sentMsg)` 没有 else，
          // 于是**零日志零提示**，消息无声消失（审计里的 D15 / D20）。
          // 这里至少留一条带 id 与段型的 warn，让人能反推是哪条消息、哪几种段。
          //
          // **但只有当「一个段都没被任何分支接住」时才算空正文**：语音 / 文件 / 位置 /
          // 骰子 / 合并转发这些分支根本不往 `textParts` 里写东西，它们发完以后收尾调用
          // 必然看到「body 空 + 没有昵称头」。以前这里无条件 warn，于是 2026-12-01 的
          // 语音（17:00:31，TG id=3719 已发出）和两条合并转发（15:02:03 / 19:00:57，
          // 简报 id=3632 / 3819 已发出）全被记成「未发送任何内容」—— 日志在说谎，
          // 真出问题时反而没法靠它定位。
          if (options.final && meaningfulSegments === 0) {
            const segmentTypes = (msg.content ?? []).map(item => item.type)
            this.logger.warn(
              `[Forward] 空正文，未发送任何内容（qqMsgId=${msg.id || '-'}, `
              + `chat=${(msg.chat as any)?.id ?? '-'}, segments=${segmentTypes.length}, `
              + `types=${segmentTypes.join(',') || 'none'}, nicknameMode=${nicknameMode}）`,
            )
          }
          return
        }
        textParts = []
        textBeforeMedia = false
        // 纯文本：卡片就挂在这一条上（正文在上、预览卡在下）→ 总共 1 个气泡。
        // 正文为空（空 content / 空文本段）时卡片那条的正文是**可见的类型文案**
        // （`[发送了图片]` / `[发送了消息]` …）：昵称已经在卡片里，绝不写成正文
        // （那正是「卡片 + `🔴昵称:`」的重复），也不再赌不可见字符（会被 Telegram 判空）。
        if (richHeaderUrl && pendingLabel) {
          // 正文里带着 QQ 表情贴纸链接时，这条消息**唯一的预览位**必须留给 Telegram
          // 自己抓的表情卡：富头描述符（`media: webpage`）会把它占掉，卡片就永远出不来
          // （v4 用户截图：卡片下面只有一排光秃秃的 `[/doge]`）。
          // 昵称卡片本来就是另一条消息，这里让它单独落地（正文 = 类型文案），
          // 正文那条干净发出去：可见 URL + 预览开着 = TG 出表情卡。
          if (containsQqFaceLink(body)) {
            await sendHeaderCard()
          }
          else if (await sendHeaderCard(body)) {
            return
          }
        }
        // 到这里只有两种情形：压根没有卡片（没配 WEB_ENDPOINT / 富头被关掉），
        // 或者卡片发不出去 —— 昵称退回文字头，和正文同一条气泡（正文为空时只剩昵称，
        // 但绝不写进卡片那条）。这是**唯一**允许 `🔴昵称:` 进正文的路径。
        richHeaderUrl = undefined
        await sendPlainText([takeFallbackLabel(), body].filter(Boolean).join('\n'))
        return
      }

      const items = mediaBatch.splice(0, mediaBatch.length)
      // 卡片先落地，媒体后发：takeCaptionWithLayout 内部保证这个顺序（await 串行，TG 不保证并发落地顺序）。
      // 卡片成功即消费掉昵称 → 下面的 caption 只剩用户自己的正文。
      const { text: rawCaption, aboveMedia } = await takeCaptionWithLayout()
      const { caption, overflow } = splitCaption(rawCaption)
      // 单张也走 sendMediaGroup：它内部会把单张转给 sendMediaToTG（caption 一路传下去），
      // 保证「1 张」和「1 组」是同一条代码路径，不会各自漂移。
      // caption 是**已经合成好的**（含卡片失败时的文字头）—— MediaSender 不认识昵称，
      // 也就没有第二个能把 `🔴昵称:` 拼进 caption 的地方。
      const sent = await this.mediaSender.sendMediaGroup(
        chat,
        items,
        caption,
        replyToMsgId,
        pair,
        msg.id,
        (targetChat, cap, item, replyId, targetPair, targetQqMsgId) =>
          this.sendMediaToTG(targetChat, cap, item, replyId, targetPair, targetQqMsgId, recordSent, aboveMedia),
        undefined,
        aboveMedia,
      )
      if (sent)
        recordSent(sent)

      if (overflow) {
        this.logger.warn(`[Forward] caption 超过 ${TG_CAPTION_MAX_LENGTH} 字符，多出的 ${overflow.length} 字符另发一条文本（qqMsgId=${msg.id || '-'}）`)
        await sendPlainText(overflow)
      }
    }

    // 相册成员判定：只有图片/视频能进 Telegram 相册；闪照不带 spoiler 语义，必须单发。
    const isAlbumItem = (item: MessageContent): boolean => {
      if (item.type !== 'image' && item.type !== 'video')
        return false
      return !(item.type === 'image' && (item as any).data?.isSpoiler === true)
    }

    for (const content of msg.content) {
      switch (content.type) {
        case 'reply':
          if (!replyToMsgId) {
            textParts.push(renderSegment(content))
          }
          break

        case 'text':
        case 'at':
        case 'face': {
          // 占位符哨兵改成**内部字段**（`data.placeholder === true`），不再匹配正文：
          // 以前正文恰好等于 `[图片]`/`[视频]`/`[语音]` 就整段吞掉，用户手打这三个字也会消失。
          if ((content.data as any)?.placeholder === true)
            break

          // 文本不再抢在媒体前面单发：并进本条消息里媒体的 caption，整条只占 1 个气泡；
          // 并记录是否出现在媒体之前，供 invert 还原 QQ 原始「字在前 / 图在前」布局。
          const rendered = renderSegment(content)
          if (mediaBatch.length === 0 && rendered.trim())
            textBeforeMedia = true
          textParts.push(rendered)
          meaningfulSegments += 1
          break
        }

        case 'image':
        case 'video': {
          // 相册里混进不可成组的成员（闪照）时先把已攒的相册落盘
          if (mediaBatch.length > 0 && (!isAlbumItem(content) || !isAlbumItem(mediaBatch[0]))) {
            await flushPending()
          }
          mediaBatch.push(content)
          meaningfulSegments += 1
          break
        }

        case 'sticker': {
          // R6: QQ 商城表情（mface）以前落到 default，被 renderContent 变成 "[sticker]" 文本。
          const stickerSrc = (content as any).data?.file || (content as any).data?.url
          if (!stickerSrc) {
            // 没有媒体源（NapCat 只给了 emoji/summary）时退回文本，别让整条消息消失
            const rendered = renderSegment(content)
            if (mediaBatch.length === 0 && rendered.trim())
              textBeforeMedia = true
            textParts.push(rendered)
            break
          }
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          mediaBatch.push(content)
          meaningfulSegments += 1
          break
        }

        case 'audio':
        case 'file': {
          // 相册只为图片/视频服务：先把相册落盘，语音/文件自己带上 caption
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          meaningfulSegments += 1
          // 卡片口径和图片一致：身份单独一条，语音/文件的 caption 只放用户正文
          // （takeCaptionWithLayout 内部先发卡片，卡片成功就不会把昵称写进 caption）
          const { text: mediaCaption, aboveMedia } = await takeCaptionWithLayout()
          recordSent(await this.sendMediaToTG(chat, mediaCaption, content, replyToMsgId, pair, msg.id, recordSent, aboveMedia))
          break
        }

        case 'forward': {
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          // 合并转发和其他消息**同一条卡片路径**：卡片 1 条（身份）+ 简报 1 条（带「📃查看」）。
          // 卡片必须排在简报前面，而且必须真的落地 —— 否则昵称会以 `🔴昵称:` 的文字头
          // 顶上简报（用户截图），这一条消息就成了唯一「没有卡片」的异类。
          const caption = await takeCaption()
          meaningfulSegments += 1
          recordSent(await this.sendForwardToTG(chat, content, pair, replyToMsgId, caption ? `${caption}\n` : ''))
          break
        }

        case 'location':
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          // 位置：**头部在前**。`takeCaption()` 会先把昵称卡片单独发一条（await 在参数位置
          // 求值，串行落地，所以卡片一定排在地图之前），正文再跟着地图走：
          //   卡片 1 条（身份） → 位置 1 条（caption = 用户正文 + 高德回链）
          // 卡片落地后 caption 里不会再有 `🔴昵称:`，地图那条只剩用户自己的话和高德回链。
          meaningfulSegments += 1
          recordSent(await this.mediaSender.sendLocationToTG(chat, content, replyTo, topicId, await takeCaption()))
          break

        case 'dice':
          // 骰子没有 caption 通道：有正文就先落一条（顺序优先）
          if (mediaBatch.length > 0 || textParts.length > 0) {
            await flushPending()
          }
          // 身份只能靠卡片；卡片发不出去时宁可不显示昵称，也不额外发一条只有
          // `🔴昵称:` 的气泡（用户明确要求去掉文字头，骰子这条没有地方挂它）。
          // 取走即消费：这条消息的昵称到此为止，不会再漏进后面任何正文。
          await sendHeaderCard()
          takeFallbackLabel()
          meaningfulSegments += 1
          recordSent(await this.mediaSender.sendDiceToTG(chat, content, replyTo, topicId, ''))
          break

        default: {
          const rendered = renderSegment(content)
          if (mediaBatch.length === 0 && rendered.trim())
            textBeforeMedia = true
          textParts.push(rendered)
          break
        }
      }
    }

    // 收尾：剩下的媒体/文本一次发完（只有这一次允许判「空正文」）
    await flushPending({ final: true })
    if (lastSent && sentMessages.length > 0)
      attachSentTelegramMessages(lastSent, sentMessages)
    return lastSent
  }

  /**
   * 目标会话是不是 TG 私聊（一对一）。
   * mtcute 的私聊 peer 是 User（type='user'），群/频道是 Chat（type='chat'，另有 chatType）；
   * 兼容测试/插件传进来的裸对象（type/chatType 为 'private'）。
   */
  private isPrivateChat(chat: any): boolean {
    if (!chat)
      return false
    if (chat.isPrivate === true)
      return true
    // `chat` is usually a TelegramChat wrapper: the actual mtcute Chat (and its
    // type) lives one level down, so a bare `chat.type` check always came back
    // empty and private chats kept their header and "sent a picture" card.
    const inner = chat.chat ?? chat.parent?.chat ?? chat
    const kind = String(
      chat.chatType ?? chat.type ?? inner?.type ?? inner?.chatType ?? '',
    ).toLowerCase()
    return kind === 'user' || kind === 'bot' || kind === 'private'
  }

  /**
   * QQ 表情包 → Telegram 原生贴纸（static sticker），返回 undefined 表示「不走贴纸」。
   *
   * mtcute 0.32.7 的真实签名（不要凭记忆）：
   * - `InputMediaSticker { type:'sticker'; file; isAnimated?; alt? }` + FileMixin(fileName/fileMime/fileSize/ttlSeconds)
   *   （node_modules/@mtcute/core/highlevel/types/media/input-media/types.d.ts:140）
   *   没有 `isVideo`，emoji 字段叫 `alt`（→ documentAttributeSticker.alt，normalize-input-media.js:416）。
   * - 上传 mime 被硬编码：isAnimated ? application/x-tgsticker : image/webp
   *   （normalize-input-media.js:219-223）→ webm 视频贴纸塞不进去；
   *   动图贴纸只认 TGS（gzip 的 Lottie JSON），所以动图表情一律降级成图片/动图。
   */
  private async buildStickerMedia(normalized: NormalizedFile, content: MessageContent): Promise<any | undefined> {
    const data: any = (content as any).data || {}
    const stickerLike = content.type === 'sticker' || data.isSticker === true
    if (!stickerLike)
      return undefined

    // 闪照的 spoiler 语义比贴纸重要，走图片路径
    if (data.isSpoiler === true)
      return undefined

    if (data.isAnimated === true) {
      this.logger.debug('[Forward] QQ animated sticker → mtcute 贴纸只认 TGS，改走动图 animation（video+isAnimated）')
      return undefined
    }

    try {
      if (await isAnimatedStickerSource(normalized.data)) {
        this.logger.debug('[Forward] QQ sticker is animated (gif/webp): Telegram 动图贴纸只认 TGS，改走 animation（gif→mp4）')
        return undefined
      }
      const webp = await this.stickerWebpCached(normalized, data)
      const base = parsePath(normalized.fileName).name || 'sticker'
      const sticker: any = {
        type: 'sticker',
        file: webp,
        fileName: `${base}.webp`,
        fileMime: 'image/webp',
      }
      const emoji = this.pickStickerEmoji(data)
      if (emoji)
        sticker.alt = emoji
      this.logger.debug(`[Forward] QQ sticker → native TG sticker (${webp.length}B webp)`)
      return sticker
    }
    catch (e) {
      this.logger.warn(e, '[Forward] QQ sticker → webp failed, fall back to animation/photo')
      return undefined
    }
  }

  /**
   * 尝试在拉取远端媒体之前直接命中本地成品缓存（`qq-gif-*.mp4` / `qq-sticker-*.webp`）：
   * 同一张商城表情已经转码落盘时直接复用，避免无意义请求抖动的腾讯 CDN。
   */
  private async trySendCachedStickerOrAnimation(
    chat: any,
    content: MessageContent,
    captionText: any,
    sendMediaWithTtlRetry: (input: any) => Promise<any>,
    qqMsgId?: string,
  ): Promise<any | undefined> {
    const data: any = (content as any).data || {}
    const keySource = data.file ?? data.url
    if (!keySource || !env.CACHE_DIR)
      return undefined

    const stickerLike = content.type === 'sticker' || data.isSticker === true
    const isSpoiler = data.isSpoiler === true
    const gifKey = qqMediaCacheKey('qq-gif', keySource)
    if (gifKey && !isSpoiler) {
      const cachedMp4 = await this.stickerCache.get(gifKey, '.mp4')
      if (cachedMp4 && cachedMp4.length > 0) {
        try {
          this.logger.debug(`[Forward] QQ animation cache hit before download (${cachedMp4.length}B): ${gifKey}`)
          return await sendMediaWithTtlRetry({
            type: 'video',
            isAnimated: true,
            file: cachedMp4,
            fileName: 'animation.mp4',
            fileMime: 'video/mp4',
            supportsStreaming: false,
          })
        }
        catch (err) {
          this.logger.warn(err, `[Forward] Cached qq-gif send failed, falling back to normal download (QQ msg ${qqMsgId || ''})`)
        }
      }
    }

    if (stickerLike && !captionText && data.isAnimated !== true && !isSpoiler) {
      const stickerKey = qqMediaCacheKey('qq-sticker', keySource)
      if (stickerKey) {
        const cachedWebp = await this.stickerCache.get(stickerKey, '.webp')
        if (cachedWebp && cachedWebp.length > 0) {
          try {
            const sticker: any = {
              type: 'sticker',
              file: cachedWebp,
              fileName: 'sticker.webp',
              fileMime: 'image/webp',
            }
            const emoji = this.pickStickerEmoji(data)
            if (emoji)
              sticker.alt = emoji
            this.logger.debug(`[Forward] QQ sticker cache hit before download (${cachedWebp.length}B): ${stickerKey}`)
            return await sendMediaWithTtlRetry(sticker)
          }
          catch (err) {
            this.logger.warn(err, `[Forward] Cached qq-sticker send failed, falling back to normal download (QQ msg ${qqMsgId || ''})`)
          }
        }
      }
    }

    return undefined
  }

  /**
   * 静态贴纸的 webp 字节：先查 `CACHE_DIR/qq-sticker-<id>.webp`，命中就**一次编码都不跑**。
   *
   * 键来自 NapCat 的 `elem.file`（md5/uuid：同一条表情重复转发是同一串）。取不到稳定键
   * （源是内存字节 / 没有 file 字段）就走原逻辑不缓存 —— 缓存永远不是失败点。
   */
  private async stickerWebpCached(normalized: NormalizedFile, data: any): Promise<Uint8Array> {
    const cacheKey = qqMediaCacheKey('qq-sticker', data?.file ?? data?.url)
    if (!cacheKey)
      return await toTelegramStickerWebp(normalized.data)

    const cached = await this.stickerCache.get(cacheKey, '.webp')
    if (cached) {
      this.logger.debug(`[Forward] QQ sticker → cached TG sticker (${cached.length}B webp, 0 encode): ${cacheKey}`)
      return cached
    }

    const webp = await toTelegramStickerWebp(normalized.data)
    const stored = await this.stickerCache.put(cacheKey, '.webp', webp)
    if (!stored)
      this.logger.debug(`[Forward] QQ sticker webp cache write skipped: ${cacheKey}`)
    return webp
  }

  /** sticker 的 alt 必须是一个 emoji；拿不到就不传，交给 mtcute 用空串 */
  private pickStickerEmoji(data: any): string | undefined {
    const raw: string = typeof data?.emoji === 'string' ? String(data.emoji).trim() : ''
    if (!raw)
      return undefined
    const first: string | undefined = Array.from(raw)[0]
    return first && /\p{Extended_Pictographic}/u.test(first) ? first : undefined
  }

  /**
   * 动图字节（GIF / 动图 webp）→ Telegram 能内联播放的 MP4。
   *
   * mtcute 0.32.7 里根本没有 `InputMediaAnimation`：
   * - `InputMediaLike` 联合（highlevel/types/media/input-media/types.d.ts:550）只有
   *   photo/video/audio/voice/document/sticker/…；`type: 'animation'` 不在其中，
   *   `_normalizeInputMedia` 就会落到最后的兜底分支 → `inputMediaUploadedDocument`
   *   → 聊天里显示成 document（就是用户看到的「raw300.gif · 下载」）。
   * - 官方 animation 写法是 `{ type: 'video', isAnimated: true }`
   *   （同目录 factories.js:1 `animation()` 只做 `ret.type='video'; ret.isAnimated=true`），
   *   normalize 时补 `documentAttributeAnimated`（normalize-input-media.js:402-404）。
   * 所以动图必须先转成 MP4（H.264/yuv420p，无音轨）再这么发。
   *
   * 缓存：转码是全链路最重的一段（libx264 全量重编码），而 QQ 动图在群里被连发是常态。
   * 键用 `qq-gif-<NapCat file 名>`（`mediaPrepare/animation.ts` 的 T→Q 方向同理），
   * 产物落 `CACHE_DIR/<key>.mp4`，命中直接复用、且**不删缓存产物**（`encoding/animation.ts`）。
   */
  private async toAnimationMedia(normalized: NormalizedFile, content?: MessageContent) {
    const data: any = (content as any)?.data ?? {}
    const cacheKey = qqMediaCacheKey('qq-gif', data.file ?? data.url)
    return await toTelegramAnimationMp4(normalized.data, cacheKey ? { cacheKey } : undefined)
  }

  /** 动图转不出 MP4 时取第一帧当静态图（photo 兜底），比直接掉 document 对用户友好 */
  private async toStaticFrame(normalized: NormalizedFile): Promise<Uint8Array> {
    return await toStaticPng(normalized.data)
  }

  /**
   * 文本发送的**唯一出口**：按 Telegram 单条上限切段、串行发完，一段都不许丢。
   *
   * - 超 4096 字符服务端回 `TEXT_TOO_LONG`（mtcute 侧叫 `MESSAGE_TOO_LONG`），整条消息直接消失，
   *   所以这里先切：断点优先 `\n\n` → `\n` → 句读标点 → 硬切，按**码点**计长（emoji 不会被劈成两半），
   *   同时盯 UTF-16 码元数（TG 真正数的是它：4096 个 emoji = 8192 码元）；
   * - `replyTo` / 富头卡片只挂**第一段**：续篇每段再挂一遍就是 N 个回复头 + N 张预览卡；
   * - `await` 串行：Telegram 不保证并发请求的落地顺序，切段一旦并发就会乱序。
   *
   * @param onFirstSent 第一段真正落地的消息（挂卡片的那条）—— 返回值是**最后一段**，
   *   卡片自愈要回读的却是第一段，所以单独把这个回调交出去
   */
  private async sendTextChunked(
    chat: any,
    text: string,
    baseParams: any = {},
    replyTo?: number,
    atMention?: SelfAtMentionTarget,
    onFirstSent?: (sent: any) => void,
    onEachSent?: (sent: any) => void,
  ): Promise<any> {
    // QQ 表情转发的形态：正文里**必须有一条可见的** `t.me/qq_face/<贴纸帖>`。
    // 四版线上实测（别再走回头路）：v1 可见链接 → 出卡；v2 顺手 `disableWebPreview`
    // → 卡没了；v3 改挂 `params.media` 的 webpage 描述符（`required:false` → TL
    // `optional:true`）→ 服务端抓不到就静默丢弃，一条预览都没有；v4 把链接摘出正文
    // → Telegram 无内容可抓，压根没卡。所以这里**只去重、不搬家**：
    // 第一个表情的链接留在原位，第 2 条起的表情链接摘掉（一条消息只有一张卡）。
    const normalized = normalizeQqFaceLinks(text)
    text = normalized.body
    if (normalized.link && baseParams?.media) {
      // 兜底：带 webpage 描述符的那条会走 `client.sendMedia`，预览位被描述符占掉，
      // 正文 URL 再可见也不会出第二张卡。表情这条宁可让描述符让位（调用方已在
      // flushPending 里把富头卡片拆成单独一条，正常不会走到这里）。
      this.logger.debug('[Forward][QQ->TG] 表情消息带 media 描述符，摘掉描述符给 Telegram 抓表情卡')
      delete baseParams.media
      delete baseParams.invert
    }
    const faceLink = normalized.link

    // 「@ 我」的占位符落成真文本 + 真实体：**必须**等文本彻底定型之后再算 offset
    // （上面的表情链接调整、富头 unescape、紧接着的切段都会改长度）。
    // mtcute 走 entities 而不是 parseMode：`chat.sendMessage` 的入参是
    // `InputText = string | { text, entities }`
    // （@mtcute/core/highlevel/types/misc/send-text.d.ts → types/misc/entities.d.ts）。
    const mention = atMention
      ? materializeSelfAtMention(text, atMention)
      : { text, entities: [] as TelegramMentionEntity[] }
    text = mention.text

    const chunks = splitTelegramText(text)
    // 实体跟着段走：段内 offset 从 0 重新计。被切点劈开的（理论上切点正好落在 `@name` 中间）
    // 直接丢 —— 那段的文本仍然是 `@name`，客户端照样会认成提及。
    const chunkEntities: TelegramMentionEntity[][] = []
    let chunkStart = 0
    for (const chunk of chunks) {
      const chunkEnd = chunkStart + chunk.length
      chunkEntities.push(
        mention.entities
          .filter(entity => entity.offset >= chunkStart && entity.offset + entity.length <= chunkEnd)
          .map(entity => ({ ...entity, offset: entity.offset - chunkStart })),
      )
      chunkStart = chunkEnd
    }
    if (chunks.length > 1) {
      this.logger.info(
        `[Forward][QQ->TG] 文本 ${text.length} 字符超过单条上限 ${TELEGRAM_TEXT_LIMIT}，切 ${chunks.length} 段串行发送`,
      )
    }
    let last: any = null
    const allSent: any[] = []
    /**
     * 第一段落地的消息只报一次（被判超长重切后第一段可能落成好几条）。
     * 回调失败只 warn：消息这时候已经在 Telegram 上了，不能因为旁路报错就把它算成失败。
     */
    let firstReported = false
    const reportFirst = (index: number, sent: any): void => {
      if (sent) {
        allSent.push(sent)
        onEachSent?.(sent)
      }
      if (index !== 0 || firstReported || !sent)
        return
      firstReported = true
      try {
        onFirstSent?.(sent)
      }
      catch (e) {
        this.logger.warn(e, '[Forward] 首段消息回调失败（消息已发出）')
      }
    }
    // 表情链接所在的那一段：预览必须开着（TG 从可见 URL 自己抓卡）。
    // 第 2 段以后默认关预览 —— 否则每段都可能抓出第二张卡。
    const faceChunk = faceLink ? chunks.findIndex(chunk => chunk.includes(faceLink!)) : -1
    for (let i = 0; i < chunks.length; i++) {
      const params: any = i === 0
        ? { ...telegramSend.applyTelegramReplyTo(baseParams, replyTo) }
        : (i === faceChunk ? {} : { disableWebPreview: true })
      // 只有带提及的那一段才发 `{ text, entities }`，其余仍是纯字符串
      const entities = chunkEntities[i] ?? []
      const payload: any = entities.length ? { text: chunks[i], entities } : chunks[i]
      try {
        const sent = await chat.sendMessage(payload, params)
        if (sent)
          last = sent
        reportFirst(i, sent)
      }
      catch (e) {
        // 我们算的长度和 TG 的真实上限（UTF-16 + 实体）可能差一点：仍被判超长就砍半重切一次，
        // 宁可多一个气泡也不让整条消息消失。
        if (!isTextTooLongError(e) || chunks[i].length <= TELEGRAM_TEXT_LIMIT / 2)
          throw e
        this.logger.warn(
          `[Forward][QQ->TG] Telegram 仍判超长（${chunks[i].length} 字符），按半长重切：${String((e as any)?.message ?? e)}`,
        )
        const smaller = splitTelegramText(chunks[i], Math.max(1, Math.floor(TELEGRAM_TEXT_LIMIT / 2)))
        for (let j = 0; j < smaller.length; j++) {
          // 重切后带着表情链接的那一小段同样不许关预览，否则砍半一次卡就没了
          const retryParams: any = faceLink && smaller[j].includes(faceLink)
            ? {}
            : { disableWebPreview: true }
          const sent = await chat.sendMessage(smaller[j], retryParams)
          if (sent)
            last = sent
          reportFirst(i, sent)
        }
      }
    }
    if (last && allSent.length > 0)
      attachSentTelegramMessages(last, allSent)
    return last
  }

  /**
   * 单条媒体（图片/视频/语音/文件/贴纸）。
   *
   * `captionInput` 是**已经合成好的** caption（`takeCaption()` 的产物）：卡片落地时它只有用户
   * 自己的正文，卡片失败时开头才有 `🔴昵称:` 文字头。这里不再接收 `richHeaderUsed/Url` ——
   * 「卡片发过没有」的判断只允许在 `takeCaption()` 里做一次，多一个入参就多一个漏昵称的口子。
   */
  private async sendMediaToTG(
    chat: any,
    captionInput: string,
    content: MessageContent,
    replyToMsgId?: number,
    pair?: any,
    qqMsgId?: string,
    onNoticeSent?: (sent: any) => void,
    captionAboveMedia: boolean = false,
  ) {
    const commonParams: any = telegramSend.applyTelegramReplyTo({}, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId))
    const ttlSeconds = env.TG_MEDIA_TTL_SECONDS && env.TG_MEDIA_TTL_SECONDS > 0 ? env.TG_MEDIA_TTL_SECONDS : undefined
    // mtcute 0.32.7 没有 animation 类型：动图是 video+isAnimated，TTL 走 video
    const ttlAllowedTypes = new Set(['photo', 'video', 'voice'])

    // caption = 用户正文（卡片落地后昵称只在卡片上；卡片失败时 takeCaption 已把文字头并进来）。
    // 只在媒体上挂纯文本 —— 带 web preview 的富头卡片塞进 caption 会变成一张超大卡片。
    let captionText: any
    let formattingParams: any = {}

    if (captionInput && captionInput.trim()) {
      const { text, params } = this.richHeaderBuilder.applyRichHeader(captionInput, undefined)
      // mtcute InputText check: if string and empty, or TextWithEntities and text empty
      const isEmpty = typeof text === 'string' ? !text.trim() : !text.text.trim()
      if (!isEmpty) {
        captionText = text
        formattingParams = params
        this.logger.debug(`Using caption for media: ${typeof text === 'string' ? text : text.text}`)
      }
    }

    const params: any = {
      ...commonParams,
      ...formattingParams,
      caption: captionText, // 昵称 + 正文与媒体同一条消息
      // 仅在「文字在前」或「昵称退回文字头」时置顶 caption。mtcute 这个名字不统一：
      // sendMedia 的这个参数叫 `invert`（send-media.d.ts:44，实现里映射到 TL 的 invertMedia，
      // send-media.js:63），sendMediaGroup 那边才叫 `invertMedia`。写错就静默失效。
      ...(captionText && captionAboveMedia ? { invert: true } : {}),
    }

    const sendMediaWithTtlRetry = async (input: any) => {
      if (ttlSeconds && typeof input?.type === 'string' && ttlAllowedTypes.has(input.type)) {
        input.ttlSeconds = ttlSeconds
      }
      try {
        // mtcute handles string (path) and Uint8Array automatically
        return await chat.client.sendMedia(chat.id, input, params)
      }
      catch (e) {
        if (input?.ttlSeconds) {
          this.logger.warn(e, 'sendMedia failed with ttlSeconds, retrying without ttlSeconds')
          delete input.ttlSeconds
          return await chat.client.sendMedia(chat.id, input, params)
        }
        throw e
      }
    }

    const isStickerLike = content.type === 'sticker'
      || (content.type === 'image' && (content as any).data?.isSticker === true)
    if (isStickerLike) {
      const cachedSent = await this.trySendCachedStickerOrAnimation(
        chat,
        content,
        captionText,
        sendMediaWithTtlRetry,
        qqMsgId,
      )
      if (cachedSent)
        return cachedSent
    }

    let fileSrc: any

    try {
      fileSrc = await this.fileNormalizer.resolveMediaInput(content, this.instance?.tgBot?.downloadMedia?.bind(this.instance.tgBot))
    }
    catch (err) {
      if (isMediaFetchError(err)) {
        if (!isStickerLike && content.type === 'image') {
          const cachedSent = await this.trySendCachedStickerOrAnimation(
            chat,
            content,
            captionText,
            sendMediaWithTtlRetry,
            qqMsgId,
          )
          if (cachedSent)
            return cachedSent
        }
        return await this.sendMediaFailureNotice(chat, content, commonParams, err, qqMsgId, captionInput, onNoticeSent)
      }
      this.logger.warn(`Failed to process media, fallback to placeholder: ${errorMessage(err)}`)
      fileSrc = (content as any).data?.file || (content as any).data?.url
    }

    if (typeof fileSrc === 'string' && fileSrc.startsWith('/')) {
      this.logger.debug(`Using local file path for mtcute: ${fileSrc}`)
      const fileName = basename(fileSrc);
      (content as any).data.fileName = fileName
    }

    try {
      // 媒体降级链：从「最接近原意」的形态开始，失败逐级后退，document 只能是最后一档。
      // 每一档独立 build()：准备失败 / 发送失败都只丢这一档，不丢整条消息。
      const chain: Array<{ label: string, build: () => Promise<any> | any }> = []

      if (content.type === 'image' || content.type === 'sticker') {
        // QQ 表情包优先发 TG 原生贴纸（Q2TG 行为），转不出来再退回图片/动图。
        // normalizeInputFile 不做 webp→png：贴纸分支要的是原始字节，图片分支自己再转。
        const fileName = (content as any).data.fileName || (typeof (content as any).data.file === 'string' ? basename((content as any).data.file) : 'image.jpg')
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName || 'image.jpg')
        if (!normalized)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'image'), qqMsgId, captionInput, onNoticeSent)

        const asGif = this.fileNormalizer.isGifMedia(normalized)
        // gif 与动图 webp 都是「会动的图」：TG 动图只认 TGS 贴纸，动画表情只能走 animation。
        const animated = asGif || await isAnimatedStickerSource(normalized.data)
        // R5: QQ 闪照 → mtcute 的 spoiler。
        // mtcute 0.32.7 只有 photo / video 支持 spoiler
        // (highlevel/types/media/input-media/types.d.ts:131-133 / :213-215，
        //  highlevel/methods/files/normalize-input-media.js:292-313)，动图会丢这个语义。
        const spoiler = !animated && (content as any).data.isSpoiler === true
        const base = parsePath(normalized.fileName).name || 'image'

        // photo 档预检：超 10MB / 极端比例时 TG 必拒，别再白传一次整图（下一档是 animation / document）。
        const photoSkipReason = describePhotoBudgetSkip(normalized.data)
        if (photoSkipReason)
          this.logger.warn(`[Forward] photo 档预检不通过，跳过：${photoSkipReason}（QQ msg ${qqMsgId || ''}）`)

        // ① 动图：GIF / 动图 webp → MP4，再按 mtcute 的 video + isAnimated 发（= Telegram 的 animation）
        const buildAnimationMedia = async () => {
          const anim = await this.toAnimationMedia(normalized, content)
          return {
            type: 'video',
            isAnimated: true,
            file: anim.data,
            fileName: `${base}.mp4`,
            fileMime: anim.mime,
            width: anim.width,
            height: anim.height,
            duration: anim.duration,
            supportsStreaming: false,
          }
        }

        // ② 静态图：webp → png；动图转不出来时取第一帧，仍然当 photo 发
        const buildPhotoMedia = async () => {
          const photoNormalized = animated
            ? { fileName: `${base}.png`, data: await this.toStaticFrame(normalized), fileMime: 'image/png' }
            : await this.fileNormalizer.ensureTelegramPhotoCompatible(normalized)
          return {
            type: 'photo',
            file: photoNormalized.data,
            fileName: photoNormalized.fileName,
            ...(spoiler ? { spoiler: true } : {}),
          }
        }

        // ③ 最后一档：原始字节当文件（用户会看到一个「下载」附件），只有上面全挂时才允许
        const buildDocumentMedia = () => ({
          type: 'document',
          file: normalized.data,
          fileName: normalized.fileName,
        })

        const stickerMedia = await this.buildStickerMedia(normalized, content)
        if (stickerMedia && captionText) {
          // TG 贴纸没有 caption 通道（Bot API 的 sendSticker 也没有 caption 参数）：
          // 要挂「昵称 + 正文」就只能退成图片/动图 —— 这样文字能随 caption 贴在同一个气泡里，
          // 而且 invert 保证文字在上。宁可换形态，也不让图跑到文字上面去。
          this.logger.debug(`[Forward] sticker 不能带 caption，改走图片/动图以携带昵称与正文（QQ msg ${qqMsgId || ''}）`)
        }
        else if (stickerMedia) {
          chain.push({ label: 'sticker', build: () => stickerMedia })
        }
        if (animated)
          chain.push({ label: 'animation', build: buildAnimationMedia })
        if (!photoSkipReason)
          chain.push({ label: 'photo', build: buildPhotoMedia })
        chain.push({ label: 'document', build: buildDocumentMedia })
        if (spoiler)
          this.logger.debug(`[Forward] sending spoiler media to TG for QQ msg ${qqMsgId || ''}`)
      }
      else if (content.type === 'video') {
        const fileName = (content as any).data.fileName || (typeof (content as any).data.file === 'string' ? basename((content as any).data.file) : 'video.mp4')
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName || 'video.mp4')
        if (!normalized)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'video'), qqMsgId, captionInput, onNoticeSent)
        if (looksLikeStillImage(normalized.data) || normalized.fileMime?.startsWith('image/')) {
          this.logger.warn(`[Forward] refused to send still thumbnail as video (qqMsgId=${qqMsgId || ''}, name=${normalized.fileName}, mime=${normalized.fileMime || ''})`)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'video'), qqMsgId, captionInput, onNoticeSent)
        }
        chain.push({
          label: 'video',
          build: () => ({
            type: 'video',
            file: normalized.data,
            fileName: normalized.fileName,
            // R5: 防御性——QQ 侧目前没有带 spoiler 的视频，但 mtcute 的 video 支持该字段
            ...((content as any).data.isSpoiler === true ? { spoiler: true } : {}),
          }),
        })
      }
      else if (content.type === 'audio') {
        const fileName = (content as any).data.fileName
          || (typeof (content as any).data.file === 'string' ? basename((content as any).data.file).replace(/\.amr$/, '.ogg') : 'audio.ogg')
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName || 'audio.ogg')
        if (!normalized)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'audio'), qqMsgId, captionInput, onNoticeSent)
        chain.push({ label: 'voice', build: () => this.audioConverter.prepareVoiceMedia(normalized) })
      }
      else if (content.type === 'file') {
        const filename = (content as any).data.filename
        const declaredSize = Number((content as any).data.size)
        const formatMb = (bytes: number) => Math.max(1, Math.round(bytes / (1024 * 1024)))
        const maxUploadMb = Math.round(TG_MTPROTO_MAX_UPLOAD_BYTES / (1024 * 1024))

        if (isStreamableLocalFile(fileSrc)) {
          if (fileSrc.fileSize > TG_MTPROTO_MAX_UPLOAD_BYTES) {
            const sizeMb = formatMb(fileSrc.fileSize)
            this.logger.warn(`[Forward] file exceeds Telegram MTProto upload limit (${fileSrc.fileSize} > ${TG_MTPROTO_MAX_UPLOAD_BYTES} bytes): ${fileSrc.fileName}`)
            const noticeText = [captionInput?.trim(), `[文件过大 ${sizeMb}MB > ${maxUploadMb}MB，请直接查看 QQ] ${fileSrc.fileName}`.trim()].filter(Boolean).join('\n')
            try {
              const sentNotice = await chat.sendMessage(noticeText, commonParams)
              if (sentNotice) {
                onNoticeSent?.(sentNotice)
                return sentNotice
              }
            }
            catch (e) {
              this.logger.warn(e, 'Failed to send oversized file notice:')
            }
            return null
          }
          const sizeMb = formatMb(fileSrc.fileSize)
          this.logger.info(`[Forward] streaming large file to TG: name=${fileSrc.fileName}, size=${sizeMb}MB, path=${fileSrc.streamPath}`)
          chain.push({
            label: 'document',
            build: () => ({
              type: 'document',
              file: `file:${fileSrc.streamPath}`,
              fileName: fileSrc.fileName,
              fileSize: fileSrc.fileSize,
            }),
          })
        }
        else {
          const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, filename || 'file')
          const isVideoFilename = typeof filename === 'string' && /\.(?:mp4|mov|mkv|webm|avi|flv|m4v)$/i.test(filename)
          const isStillThumbnail = normalized && (looksLikeStillImage(normalized.data) || normalized.fileMime?.startsWith('image/'))
          if (!normalized || (isVideoFilename && isStillThumbnail)) {
            const sourceSummary = describeMediaSource((content as any).data)
            const isOverLimit = Number.isFinite(declaredSize) && declaredSize > TG_MTPROTO_MAX_UPLOAD_BYTES
            const reasonLine = isOverLimit
              ? `[文件过大 ${formatMb(declaredSize)}MB > ${maxUploadMb}MB，请直接查看 QQ] ${filename || ''}`.trim()
              : `[文件不可用] ${filename || ''}`.trim()
            this.logger.warn(
              isStillThumbnail
                ? `[Forward] refused to send thumbnail image for video file ${filename} (source=${sourceSummary}, bytes=${normalized.data.byteLength})`
                : `File source not available, sending placeholder. source=${sourceSummary}`,
            )
            // 若拿到了视频文件的静态缩略图，先发预览图并附带说明，避免直接丢掉封面；
            // 返回实际已发送的消息对象，防止上层误判为「空正文未发送」。
            if (isVideoFilename && isStillThumbnail) {
              const previewCaption = [
                captionInput?.trim(),
                isOverLimit ? reasonLine : `${reasonLine}（仅获取到预览图）`,
              ].filter(Boolean).join('\n')
              try {
                const sentPreview = await chat.client.sendMedia(
                  chat.id,
                  {
                    type: 'photo',
                    file: normalized.data,
                    fileName: normalized.fileName || 'preview.jpg',
                  },
                  {
                    ...commonParams,
                    ...formattingParams,
                    caption: previewCaption,
                  },
                )
                if (sentPreview) {
                  onNoticeSent?.(sentPreview)
                  return sentPreview
                }
              }
              catch (e) {
                this.logger.warn(e, 'Failed to send video file preview thumbnail, falling back to text placeholder:')
              }
            }
            try {
              // 降级也要保住昵称和正文：它们本来在 caption 上，媒体没了不能一起消失
              const sentNotice = await chat.sendMessage([captionInput?.trim(), reasonLine].filter(Boolean).join('\n'), commonParams)
              if (sentNotice) {
                onNoticeSent?.(sentNotice)
                return sentNotice
              }
            }
            catch (e) {
              this.logger.warn(e, 'Failed to send file placeholder:')
            }
            return null
          }
          chain.push({
            label: 'document',
            build: () => ({
              type: 'document',
              file: normalized.data,
              fileName: normalized.fileName,
            }),
          })
        }
      }

      if (chain.length > 0) {
        let sentMsg: any
        const failures: Array<{ label: string, error: any }> = []
        for (const step of chain) {
          let input: any
          try {
            input = await step.build()
          }
          catch (e) {
            failures.push({ label: step.label, error: e })
            this.logger.warn(e, `[Forward] ${step.label} media preparation failed, trying next form`)
            continue
          }
          try {
            sentMsg = await sendMediaWithTtlRetry(input)
          }
          catch (e) {
            failures.push({ label: step.label, error: e })
            this.logger.warn(e, `[Forward] ${step.label} send failed, trying next form`)
            continue
          }

          // document 是兜底档：只有在上面每一档都失败时才允许落到这里，并把原因讲清楚
          if (step.label === 'document' && failures.length > 0) {
            const reason = failures.map(f => `${f.label}: ${f.error?.message || String(f.error)}`).join(' | ')
            this.logger.warn(`[Forward] 所有图片/动图通道都失败（${reason}），降级为 document 发送（TG 侧会显示成文件附件而不是图片）`)
          }
          break
        }

        if (!sentMsg) {
          const first = failures[0]
          throw first ? first.error : new Error('media chain produced no input')
        }

        this.logger.debug(`[Forward] QQ message ${qqMsgId || ''} -> TG ${chat.id} (id: ${sentMsg.id})${captionText ? ' with caption' : ''}`)
        return sentMsg // Return the sent message
      }
    }
    catch (e) {
      // 契约「失败降级」：媒体任一步失败都不许整条丢弃 → 降级成一条文本提示 + logger.warn
      return await this.sendMediaFailureNotice(chat, content, commonParams, e, qqMsgId, captionInput, onNoticeSent)
    }
    return null
  }

  /**
   * 媒体降级提示文案（发不出去时用户至少能看到一句说明）。
   * 「取不到原图」和「取到了但 TG 拒收」是两种故障，文案要能区分。
   */
  private mediaFailureText(content: MessageContent, reason?: unknown): string {
    const fetchFailed = isMediaFetchError(reason)
    switch (content.type) {
      case 'image':
        return fetchFailed ? IMAGE_FETCH_FAILED_TEXT : '[图片发送失败]'
      case 'video':
        return fetchFailed ? '[视频获取失败]' : '[视频发送失败]'
      case 'audio':
        return fetchFailed ? '[语音获取失败]' : '[语音发送失败]'
      case 'sticker':
        return fetchFailed ? IMAGE_FETCH_FAILED_TEXT : '[表情发送失败]'
      case 'file':
        return `[文件不可用] ${(content as any).data?.filename || ''}`.trim()
      default:
        return `[${(content as any).type}发送失败]`
    }
  }

  private async sendMediaFailureNotice(
    chat: any,
    content: MessageContent,
    params: any,
    reason: unknown,
    qqMsgId?: string,
    caption?: string,
    onNoticeSent?: (sent: any) => void,
  ): Promise<null> {
    // 媒体挂掉的降级提示，昵称/正文仍要跟着出现（否则用户只看到「[图片发送失败]」）
    const text = [caption?.trim(), this.mediaFailureText(content, reason)].filter(Boolean).join('\n')
    const elapsedMs = isMediaFetchError(reason) && reason.elapsedMs > 0 ? reason.elapsedMs : undefined
    // 失败必须可查：qqMsgId + 源地址 + 耗时，一个都不能少（以前这里只有一句 warn，图就没了）
    this.logger.warn(
      `[Forward] media unavailable (type=${content.type}, qqMsgId=${qqMsgId || '-'}, `
      + `source=${describeMediaSource((content as any).data)}`
      + `${elapsedMs !== undefined ? `, elapsed=${elapsedMs}ms` : ''}, `
      + `reason=${errorMessage(reason)}), degrade to text: ${text}`,
    )
    try {
      const sentNotice = await chat.sendMessage(text, params)
      if (sentNotice)
        onNoticeSent?.(sentNotice)
    }
    catch (e) {
      this.logger.warn(e, 'Failed to send media failure notice:')
    }
    return null
  }

  /**
   * 合并转发的正文：QQ 只给 ResID，真正内容要调 `get_forward_msg` 现取。
   *
   * - 已经有 `messages`（插件路径 / 老数据）就直接用，不重复拉；
   * - 取回来的节点归一成 `UnifiedMessage[]`（`{ sender, content:[{type,data}] }`），
   *   这样 `formatForwardBrief` 和 `toPluginSegments` 两边都能直接吃；
   * - 失败/超时（8s 预算）保持 `messages` 原样（空），渲染层降级成 `[转发消息]`；
   * - 幂等靠 `NapCatAdapter.getForwardMsg` 的 ResID 缓存 + 并发去重，这里只管「填没填」。
   */
  private async ensureForwardMessages(content: MessageContent): Promise<UnifiedMessage[]> {
    const data = content.data as any
    const existing: UnifiedMessage[] = Array.isArray(data?.messages) ? data.messages : []
    if (existing.length > 0)
      return existing

    const tryInlineFallback = (chatKey: string): UnifiedMessage[] => {
      const inlineNodes = Array.isArray(data?.content)
        ? data.content
        : Array.isArray(data?.nodes)
          ? data.nodes
          : null
      if (!inlineNodes || inlineNodes.length === 0)
        return []
      const converted = forwardNodesToUnifiedMessages(inlineNodes, chatKey)
      if (converted.length > 0) {
        data.messages = converted
        this.logger.debug(`[Forward] resolved merged-forward content from inline nodes (resId=${chatKey || '-'}, nodes=${converted.length})`)
      }
      return converted
    }

    const resId = data?.id ? String(data.id) : ''
    if (!resId) {
      const inline = tryInlineFallback('')
      if (inline.length > 0)
        return inline
      // 以前这一支和下面那一支都是 `return existing` 的**静默**返回：调用方只看到空数组，
      // 正文降级成占位，日志里一个字都没有，谁都查不出「为什么内容没拉到」。
      this.logger.warn(
        `[Forward] 合并转发段没有 resid，无法拉取内容（qqMsgId=${String((content as any)?.data?.qqMsgId ?? '-')}, `
        + `dataKeys=${Object.keys(data ?? {}).join(',') || '-'}），降级为占位`,
      )
      return existing
    }

    // 注入的客户端优先：它就是本 feature 一直在用的那个（`ForwardFeature.qqClient`）。
    const injected = this.qqClient as any
    const fromInstance = (this.instance as any)?.qqClient
    const qqClient = typeof injected?.getForwardMsg === 'function' ? injected : fromInstance
    if (typeof qqClient?.getForwardMsg !== 'function') {
      const inline = tryInlineFallback(resId)
      if (inline.length > 0)
        return inline
      this.logger.warn(
        `[Forward] 取不到合并转发内容：QQ 客户端没有 getForwardMsg（resId=${resId}, `
        + `injected=${injected ? typeof injected.getForwardMsg : 'none'}, `
        + `instanceClient=${fromInstance ? typeof fromInstance.getForwardMsg : 'none'}），降级为占位`,
      )
      return existing
    }

    try {
      const nodes = await withDeadline(
        qqClient.getForwardMsg(resId, undefined, { timeoutMs: FORWARD_FETCH_BUDGET_MS }),
        FORWARD_FETCH_BUDGET_MS + 1500,
      )
      const messages = forwardNodesToUnifiedMessages(nodes, resId)
      if (messages.length === 0) {
        const inline = tryInlineFallback(resId)
        if (inline.length > 0)
          return inline
        this.logger.warn(`[Forward] get_forward_msg returned no messages (resId=${resId}), degrade to placeholder`)
        return []
      }
      data.messages = messages
      // 成功也要留一行（debug）：以前的成功路径**完全静默**，配上降级时只剩一句 warn，
      // 「内容拉到了没有」在日志里根本对不上号。
      this.logger.debug(`[Forward] get_forward_msg ok (resId=${resId}, nodes=${messages.length})`)
      return messages
    }
    catch (e) {
      this.logger.warn(`[Forward] get_forward_msg failed for ${resId}: ${e instanceof Error ? e.message : String(e)}`)
      const inline = tryInlineFallback(resId)
      if (inline.length > 0)
        return inline
      return []
    }
  }

  /**
   * 合并转发：一条简报 + 一个「查看」按钮。
   *
   * `header` 是**卡片发不出去时**才非空的文字头（调用方 `takeCaption` 产出的
   * `🔴昵称:` / 正文）。正常路径身份已经在那张网页预览卡片上，这里只发简报，
   * 所以简报第一行永远是「转发的消息记录」，不会再多一行昵称。
   *
   * 只有 `header` 一个入口：不再有 `richHeaderUsed` 那种「调用方自报卡片发过了」的参数
   * —— 那个布尔一旦和真实状态漂移，简报就会既带卡片又带 `🔴昵称:`。
   */
  private async sendForwardToTG(chat: any, content: MessageContent, pair: any, replyToMsgId?: number, header: string = '') {
    // 诊断用：NapCat 的真实段结构是 `data: { id: msg.msgId }`（4.5.20 的
    // multiForwardMsgElement），`parseMultMsg` 打开时还会带 `data.content`（节点数组）。
    // 真出问题时不打日志就只能靠猜「id 到底有没有值」。
    this.logger.debug(
      `[Forward] sendForwardToTG entry: type=${content.type} `
      + `dataKeys=${Object.keys((content.data as any) ?? {}).join(',') || '-'} `
      + `id=${String((content.data as any)?.id ?? '') || '-'} `
      + `msgCount=${Array.isArray((content.data as any)?.messages) ? (content.data as any).messages.length : 0}`,
    )

    if (content.type !== 'forward' || !content.data.id) {
      // 合并转发摊出来的简报可能很长：走切分出口，别在 4096 处整条丢
      const rendered = unescapeLiteralNewlines(this.contentRenderer(content))
      return await this.sendTextChunked(
        chat,
        // 正常路径 header 为空（身份在卡片上）；只有卡片发不出去时才带着文字头进来
        header ? `${header}${rendered}` : rendered,
        {},
        this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId),
      )
    }

    // QQ 只给一个 ResID，正文必须现取。取不到就保持空数组，下面渲染成 `[转发消息]`。
    const forwardMessages = await this.ensureForwardMessages(content)

    // 正文先定死：简报（或占位）跟 db / 按钮无关，任何一步挂了都不能把它带走。
    // `header` 只在**卡片发不出去**时才非空：那时它是 `🔴昵称:` 文字头（外加用户正文）；
    // 卡片成功时调用方已经把它消费掉，这里拿到的就只剩简报 —— 用户要的是「卡片 + 简报」。
    // 简报为空（null / 空串 / 全空白）一律换成可读占位：这条路径**结构上**不允许空正文，
    // 一个字节都算不出来也必须让收件人看到「这里本来有一条没拉到的合并转发」。
    const brief = formatForwardBrief(forwardMessages)
    const forwardText = brief && brief.trim() ? brief : FORWARD_PLACEHOLDER_TEXT
    let messageText = `${header}${forwardText}`
    const replyTo = this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)
    // 「📃查看」按钮只在真的拉到合并转发内容时才落库并挂载，避免为空占位创建死记录与无效按钮。
    const hasForwardContent = forwardMessages.length > 0
    const webEntryId = hasForwardContent ? await this.recordForwardEntry(content, pair) : null
    const baseUrl = env.WEB_ENDPOINT
    // Q2TG 的做法（q2tg main/src/services/ForwardService.ts:197）：**普通 url 按钮**，
    // 「小程序」靠 URL 深链表达 —— `${CRV_VIEWER_APP}?startapp=${hash}`。
    // 这里对应 TG_MINIAPP_URL（形如 https://t.me/<bot>/<app>）：配了就用深链，
    // 没配就回退本站 /chatRecord?tgWebAppStartParam=<id>（现状）。
    // 不要用 `type:'webview'`：Bot API 的 `web_app` 只在私聊 + https 可用，群聊必被拒。
    const miniAppUrl = String(env.TG_MINIAPP_URL ?? '').trim()
    const viewUrl = !webEntryId
      ? ''
      : miniAppUrl
        ? `${miniAppUrl}?startapp=${webEntryId}`
        : baseUrl
          ? `${baseUrl}/chatRecord?tgWebAppStartParam=${webEntryId}&uuid=${webEntryId}`
          : ''

    if (hasForwardContent && !baseUrl && !miniAppUrl) {
      this.logger.warn('[Forward] WEB_ENDPOINT is not set, sending the brief without the "查看合并转发" button.')
      messageText += '\n(未配置 WEB_ENDPOINT，无法生成查看按钮)'
    }

    // mtcute 0.32 的 inline 按钮是**判别联合**，`type` 必须写全。
    // 只写 `{ text, url }` 会落到 `_toInlineButton()` 的 default 分支，
    // 抛 `MtArgumentError: "undefined" buttons can only be used in reply keyboards`
    // —— 这里以前就是这么抛的，于是整个 sendMessage 失败、简报被下面的 catch 吞成 `[转发消息xN]`。
    const buttons = viewUrl
      ? [[{ type: 'url' as const, text: '📃查看', url: viewUrl }]]
      : null

    const send = async (markup: any) => await chat.sendMessage(messageText, telegramSend.applyTelegramReplyTo(markup, replyTo))

    try {
      return await send(buttons
        ? { replyMarkup: { type: 'inline', buttons }, linkPreview: { disable: true } }
        : { linkPreview: { disable: true } })
    }
    catch (e) {
      // 第一跳失败（按钮格式 / TG 侧拒绝 markup）时，简报必须还在：去掉按钮重试一次。
      this.logger.warn(e, `[Forward] sendMessage with inline button failed (url=${viewUrl || '-'}), retrying as plain text`)
      try {
        return await send({ linkPreview: { disable: true } })
      }
      catch (e2) {
        this.logger.error(e2, '[Forward] plain send failed too, falling back to chunked text')
        // 最后兜底也只发简报文本，绝不退回 `[转发消息xN]` 那种把正文丢掉的占位
        return await this.sendTextChunked(chat, unescapeLiteralNewlines(messageText), {}, replyTo)
      }
    }
  }

  /**
   * 写一行 `ForwardMultiple` 供 Web 端「查看合并转发」用，返回它拿到的 uuid。
   *
   * 这一步失败（主键默认值 / 外键 / returning 空数组）都**不许**影响正文：
   * 记一条 warn、返回 `null`，调用方就不带按钮。
   */
  private async recordForwardEntry(content: MessageContent, pair: any): Promise<string | null> {
    try {
      const entryArr = await db.insert(schema.forwardMultiple).values({
        resId: String(content.data.id),
        fileName: 'Forwarded Message',
        fromPairId: (pair as any)?.id,
      }).returning()
      const entryId = (entryArr?.[0] as any)?.id
      if (!entryId) {
        this.logger.warn(`[Forward] forwardMultiple insert returned no row (resId=${String(content.data.id)}), sending brief without button`)
        return null
      }
      return String(entryId)
    }
    catch (e) {
      this.logger.warn(e, `[Forward] failed to record the forward entry (resId=${String(content.data.id)}), sending brief without button`)
      return null
    }
  }
}

/** 媒体源彻底不可用 → 带源信息与耗时的 MediaFetchError（日志/占位都用它）。 */
function mediaUnavailableError(content: MessageContent, kind: 'image' | 'video' | 'audio'): MediaFetchError {
  const source = describeMediaSource((content as any)?.data)
  return new MediaFetchError(`No ${kind} source available: ${source}`, { url: source })
}
