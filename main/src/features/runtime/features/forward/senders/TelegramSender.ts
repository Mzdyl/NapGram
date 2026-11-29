/* eslint-disable eslint-comments/no-unlimited-disable */
/* eslint-disable */
import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import type { Instance } from '../../../runtime-types.js'
import type { MediaFeatureSource } from './mediaSource.js'
import type { NormalizedFile } from './FileNormalizer.js'
import { basename, parsePath } from '../../../../../shared/utils/path.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import {
  describeMediaSource,
  IMAGE_FETCH_FAILED_TEXT,
  isMediaFetchError,
  MediaFetchError,
} from '../../../../../shared/utils/qqMediaFetch.js'
import { isAnimatedStickerSource, toStaticPng, toTelegramAnimationMp4, toTelegramStickerWebp } from '@napgram/media-kit'
import { db, schema } from '../../../capabilities/db.js'
import { env, flags } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { formatSenderLabel } from '../utils/emoji.js'
import { formatForwardBrief } from '../utils/forwardBrief.js'
import { isTextTooLongError, renderContent, splitTelegramText, startsWithQqFaceLink, TELEGRAM_TEXT_LIMIT, unescapeLiteralNewlines } from '../utils/render.js'
import { AudioConverter } from './AudioConverter.js'
import { FileNormalizer } from './FileNormalizer.js'
import { MediaSender } from './MediaSender.js'
import { RichHeaderBuilder } from './RichHeaderBuilder.js'

const ALLOWED_TELEGRAM_DICE = new Set(['🎲', '🎯', '🏀', '⚽️', '🎳', '🎰'])

/**
 * Telegram 的媒体 caption 上限（服务端超了直接 MEDIA_CAPTION_TOO_LONG）。
 * 昵称 + 正文超出这个长度时不能硬塞：切一段留在 caption 上，剩下的另发一条文本。
 */
const TG_CAPTION_MAX_LENGTH = 1024

/**
 * 昵称卡片那条消息的**正文**：零宽空格（U+200B）。
 *
 * 为什么不是昵称：卡片本身就是身份（小字站点名 + 大字昵称 + 方头像），再把 `🔴昵称:`
 * 当正文写一遍，Telegram 会渲染成「预览卡在上、`🔴昵称:` 在下」——用户截图里的重复。
 * 为什么不是空串：`TelegramChat.sendMessage` 走 sendMedia 时正文就是 caption，
 * 而 TG 不会给「没有正文」的消息挂网页预览，空串会直接退成 sendText（预览没了），
 * 所以留一个不可见字符当唯一载体。纯文本消息不经过这里，正文仍是用户自己的内容。
 */
export const HEADER_CARD_BODY = '\u200B'

/**
 * 合并转发的取内容预算。超过就不等了：正文保持空，渲染成 `[转发消息]`，
 * 别让一条拉不动的转发把后续消息全堵住（NapCat 侧的真超时由 adapter 兜）。
 */
const FORWARD_FETCH_BUDGET_MS = 8_000

/** 取不到正文时的占位文案。带 `x0` 的旧文案已经没人要看「有 0 条」。 */
const FORWARD_PLACEHOLDER_TEXT = '[转发消息]'

/** 给 `get_forward_msg` 兜一个总预算（含 adapter 内部的媒体水合） */
function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`forward content fetch timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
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
  const raw = instance?.qqClient?.uin ?? instance?.qqUin ?? instance?.qq?.uin
  if (raw === undefined || raw === null)
    return ''
  return String(raw).trim()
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
 * QQ 里 @ 了本实例 → 转发到 TG 时追加的**真提及**。
 *
 * Q2TG 的做法（`main/src/services/ForwardService.ts:591-595`）：在正文末尾追加
 * `@<bot 用户名>`，Telegram 会把纯文本里的 `@username` 自动解析成 mention 实体，
 * 被提及的账号才会收到推送。
 *
 * 这里**不拼 HTML/Markdown**：mtcute 走 entities 而不是 parseMode，拼 `<b>@x</b>`
 * 只会把标签原样发出去。
 *
 * 兜底顺序：bot 自己的 username（`tgBot.me.username`）→ 所有者用户会话的 username
 * （`tgUserBot.me.username`，即 pair 的 TG 所有者；pair 记录上若带 owner 字段也认）
 * → 纯文本 `（@了你）`。
 */
export function resolveSelfMentionSuffix(instance: any, pair: any, content: MessageContent[]): string {
  const selfUin = resolveSelfQqUin(instance)
  if (!selfUin || !Array.isArray(content))
    return ''
  if (!content.some(item => isSelfAtSegment(item, selfUin)))
    return ''

  const botUsername = normalizeUsername(instance?.tgBot?.me?.username)
  if (botUsername)
    return `@${botUsername}`

  const ownerUsername = normalizeUsername(
    instance?.tgUserBot?.me?.username
    ?? pair?.tgOwnerUsername
    ?? pair?.ownerUsername
    ?? pair?.tgUsername,
  )
  if (ownerUsername)
    return `@${ownerUsername}`

  // 所有 username 都拿不到：@ 不出实体，至少让人看懂「这条是在叫你」
  return '（@了你）'
}

export class TelegramSender {
  private readonly logger = getLogger('ForwardFeature')
  private readonly audioConverter: AudioConverter
  private readonly fileNormalizer: FileNormalizer
  private readonly richHeaderBuilder: RichHeaderBuilder
  private readonly mediaSender: MediaSender

  constructor(
    private readonly instance: Instance,
    private readonly mediaSource?: MediaFeatureSource,
    private readonly contentRenderer: (content: MessageContent) => string = renderContent,
  ) {
    this.audioConverter = new AudioConverter()
    this.fileNormalizer = new FileNormalizer(mediaSource)
    this.richHeaderBuilder = new RichHeaderBuilder()
    this.mediaSender = new MediaSender(this.fileNormalizer, this.richHeaderBuilder)
  }

  async sendToTelegram(chat: any, msg: UnifiedMessage, pair: any, replyToMsgId: number | undefined, nicknameMode: string) {
    this.logger.debug(`Forwarding message to TG (sendToTelegram):\n${JSON.stringify(msg, null, 2)}`)
    // 好友配对（pair.qqChatType === 'private'）的头没有任何信息量 → 整体关掉：
    // 文本、媒体 caption、富头卡片都不带。
    // 注意不能只看 TG 会话类型：好友配对的 TG 侧是自动建的 supergroup（不是私聊），
    // 只看 chat.type 会把好友会话误判成群，于是又冒出「发来一张图片」的卡片。
    const isFriendPair = String((pair as any)?.qqChatType ?? '').toLowerCase() === 'private'
    const isPrivateTarget = isFriendPair || this.isPrivateChat(chat)
    // QQ 里有人 @ 本实例 → 末尾追加一个**真提及**（Q2TG 同款），TG 才会推通知。
    // 好友配对（DM）里没有「群里 @ 你」这回事，Q2TG 也只在非私聊时追加（ForwardService.ts:591 `!event.dm`）。
    const selfMentionSuffix = isPrivateTarget ? '' : resolveSelfMentionSuffix(this.instance, pair, msg.content)
    const showQQToTGNickname = nicknameMode[0] === '1' && !isPrivateTarget
    // 昵称后不再挂 QQ 号（`张三 (123456789):` 又长又难读）：改成按 UIN 取色的固定圆点，
    // 同一个人永远同一个色，群里扫一眼就能跟住一个人。取不到名字/号码时整行不发。
    const senderLabel = formatSenderLabel(msg.sender.name, msg.sender.id)
    // 昵称头**只允许**一种落地形态：网页预览卡片（见 sendHeaderCard）。
    //
    // `pendingLabel` 是「昵称还没有落地的地方」的**唯一真相**（昵称头上唯一的共享状态）：
    //   - 非空 = 卡片还没发出去，昵称只能以 `🔴昵称:` 的文字头回到正文；
    //   - 空   = 身份已经由卡片承担（或已经作为文字头发过一次）。
    // 任何出口（卡片正文 / 媒体 caption / 纯文本 / 合并转发简报 / 位置 / 骰子）都不自己判断，
    // 一律走 takeFallbackLabel() —— 一条 QQ 消息里 `🔴昵称:` 最多出现一次，而且只在卡片失败时出现。
    let pendingLabel = showQQToTGNickname && senderLabel ? `${senderLabel}:` : ''
    let textParts: string[] = []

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
    const takeCaption = async (): Promise<string> => {
      await sendHeaderCard()
      const body = textParts.join(' ').trim()
      const label = takeFallbackLabel()
      textParts = []
      richHeaderUrl = undefined
      return [label, body].filter(Boolean).join('\n')
    }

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

    const sendPlainText = async (text: string, richHeader?: string): Promise<void> => {
      if (!text)
        return
      const { text: out, params } = this.richHeaderBuilder.applyRichHeader(text, richHeader)
      const body = typeof out === 'string' ? out : String((out as any)?.text ?? '')
      const sent = await this.sendTextChunked(chat, body, params, replyTo)
      if (sent)
        lastSent = sent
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
     * 正文：只放**用户自己的正文**，没有正文就放 `HEADER_CARD_BODY`（零宽空格）。
     * 以前这里是 `body || label`：任何「正文为空」的消息（空的 content、空文本段、
     * 只剩被吃掉的 reply 段）都会把 `🔴昵称:` 写成卡片那条的正文 —— 卡片（网页预览）在上、
     * 这行正文在下，就是用户截图那个重复。身份已经在卡片里，正文只需要一个不可见载体。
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
      try {
        await sendPlainText(body || HEADER_CARD_BODY, card)
        headerCardDelivered = true
        pendingLabel = ''
        return true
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
     */
    const flushPending = async (): Promise<void> => {
      if (mediaBatch.length === 0) {
        const body = textParts.join(' ').trim()
        if (!body && !pendingLabel) {
          // 走到这里 = 这一整套 content 一个可发送的东西都没算出：
          // 段全是 `placeholder` 哨兵（`:578` 直接 break）、或只剩被 `replyTo` 吃掉的
          // reply 段。以前这里直接 return —— 调用方拿到 null，`if (sentMsg)` 没有 else，
          // 于是**零日志零提示**，消息无声消失（审计里的 D15 / D20）。
          // 这里至少留一条带 id 与段型的 warn，让人能反推是哪条消息、哪几种段。
          const segmentTypes = (msg.content ?? []).map(item => item.type)
          this.logger.warn(
            `[Forward] 空正文，未发送任何内容（qqMsgId=${msg.id || '-'}, `
            + `chat=${(msg.chat as any)?.id ?? '-'}, segments=${segmentTypes.length}, `
            + `types=${segmentTypes.join(',') || 'none'}, nicknameMode=${nicknameMode}）`,
          )
          return
        }
        textParts = []
        // 纯文本：卡片就挂在这一条上（正文在上、预览卡在下）→ 总共 1 个气泡。
        // 正文为空（空 content / 空文本段）时卡片那条的正文是零宽字符：昵称已经在卡片里，
        // 绝不写成正文（那正是「卡片 + `🔴昵称:`」的重复）。
        if (richHeaderUrl && pendingLabel && await sendHeaderCard(body))
          return
        // 到这里只有两种情形：压根没有卡片（没配 WEB_ENDPOINT / 富头被关掉），
        // 或者卡片发不出去 —— 昵称退回文字头，和正文同一条气泡（正文为空时只剩昵称，
        // 但绝不写进卡片那条）。这是**唯一**允许 `🔴昵称:` 进正文的路径。
        richHeaderUrl = undefined
        await sendPlainText([takeFallbackLabel(), body].filter(Boolean).join('\n'))
        return
      }

      const items = mediaBatch.splice(0, mediaBatch.length)
      // 卡片先落地，媒体后发：takeCaption 内部保证这个顺序（await 串行，TG 不保证并发落地顺序）。
      // 卡片成功即消费掉昵称 → 下面的 caption 只剩用户自己的正文。
      const { caption, overflow } = splitCaption(await takeCaption())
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
        this.sendMediaToTG.bind(this),
      )
      if (sent)
        lastSent = sent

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
            textParts.push(this.contentRenderer(content))
          }
          break

        case 'text':
        case 'at':
        case 'face':
          // 占位符哨兵改成**内部字段**（`data.placeholder === true`），不再匹配正文：
          // 以前正文恰好等于 `[图片]`/`[视频]`/`[语音]` 就整段吞掉，用户手打这三个字也会消失。
          if ((content.data as any)?.placeholder === true)
            break

          // 文本不再抢在媒体前面单发：它并进本条消息里媒体的 caption，
          // 由 invert 保证「文字在上、图片在下」，整条只占 1 个气泡。
          textParts.push(this.contentRenderer(content))
          break

        case 'image':
        case 'video': {
          // 相册里混进不可成组的成员（闪照）时先把已攒的相册落盘
          if (mediaBatch.length > 0 && (!isAlbumItem(content) || !isAlbumItem(mediaBatch[0]))) {
            await flushPending()
          }
          mediaBatch.push(content)
          break
        }

        case 'sticker': {
          // R6: QQ 商城表情（mface）以前落到 default，被 renderContent 变成 "[sticker]" 文本。
          const stickerSrc = (content as any).data?.file || (content as any).data?.url
          if (!stickerSrc) {
            // 没有媒体源（NapCat 只给了 emoji/summary）时退回文本，别让整条消息消失
            textParts.push(this.contentRenderer(content))
            break
          }
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          mediaBatch.push(content)
          break
        }

        case 'audio':
        case 'file':
          // 相册只为图片/视频服务：先把相册落盘，语音/文件自己带上 caption
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          // 卡片口径和图片一致：身份单独一条，语音/文件的 caption 只放用户正文
          // （takeCaption 内部先发卡片，卡片成功就不会把昵称写进 caption）
          lastSent = (await this.sendMediaToTG(chat, await takeCaption(), content, replyToMsgId, pair, msg.id)) || lastSent
          break

        case 'forward': {
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          // 合并转发同样走卡片头：卡片 1 条 + 简报（带按钮）1 条，简报里不再有 `🔴昵称:`
          const caption = await takeCaption()
          lastSent = (await this.sendForwardToTG(chat, content, pair, replyToMsgId, caption ? `${caption}\n` : '')) || lastSent
          break
        }

        case 'location':
          if (mediaBatch.length > 0) {
            await flushPending()
          }
          // 位置卡片支持 caption + invert（文字在上、地图在下）；身份同理走卡片
          lastSent = (await this.mediaSender.sendLocationToTG(chat, content, replyTo, topicId, await takeCaption())) || lastSent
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
          lastSent = (await this.mediaSender.sendDiceToTG(chat, content, replyTo, topicId, '')) || lastSent
          break

        default:
          textParts.push(this.contentRenderer(content))
          break
      }
    }

    // 「@ 我」的提及落在正文末尾（Q2TG 也是追加在最后）：@全体成员和 @别人 根本不会算到这里，
    // 所以它们的文本仍是原来的 `@全体成员` / `@名字`，不会多出一次提及通知。
    if (selfMentionSuffix)
      textParts.push(selfMentionSuffix)

    // 收尾：剩下的媒体/文本一次发完
    await flushPending()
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
        this.logger.warn('[Forward] QQ sticker is animated (gif/webp): Telegram 动图贴纸只认 TGS，改走 animation（gif→mp4）')
        return undefined
      }
      const webp = await toTelegramStickerWebp(normalized.data)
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
   */
  private async toAnimationMedia(normalized: NormalizedFile) {
    return await toTelegramAnimationMp4(normalized.data)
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
   */
  private async sendTextChunked(
    chat: any,
    text: string,
    baseParams: any = {},
    replyTo?: number,
  ): Promise<any> {
    const chunks = splitTelegramText(text)
    if (chunks.length > 1) {
      this.logger.info(
        `[Forward][QQ->TG] 文本 ${text.length} 字符超过单条上限 ${TELEGRAM_TEXT_LIMIT}，切 ${chunks.length} 段串行发送`,
      )
    }
    let last: any = null
    for (let i = 0; i < chunks.length; i++) {
      const params: any = i === 0
        ? { ...telegramSend.applyTelegramReplyTo(baseParams, replyTo) }
        : { disableWebPreview: true }
      // 首条链接是 QQ 表情帖（`[/坚强] https://t.me/qq_face/266`）时关掉网页预览：
      // 不关的话 TG 会按说明帖的 `og:description` 生成「Telegram / QQ 表情 / 349: /坚强」
      // 那张大卡片，用户看到的是「一行字 + 一张卡」而不是一个可点的表情标记。
      //
      // 字段名必须是 mtcute 的 `disableWebPreview`（send-text.js 里映射成 TL 的 `noWebpage`）。
      // Bot API 那套写法 `linkPreview: { disable: true }` 在这条路径上是未知字段，会被
      // 静默忽略 —— 预览卡照出，就是这个 bug 的根。首条链接是真链接时就别动，那张卡用户要看。
      if (startsWithQqFaceLink(chunks[i]))
        params.disableWebPreview = true
      try {
        const sent = await chat.sendMessage(chunks[i], params)
        if (sent)
          last = sent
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
          const sent = await chat.sendMessage(smaller[j], { disableWebPreview: true })
          if (sent)
            last = sent
        }
      }
    }
    return last
  }

  /**
   * 单条媒体（图片/视频/语音/文件/贴纸）。
   *
   * `captionInput` 是**已经合成好的** caption（`takeCaption()` 的产物）：卡片落地时它只有用户
   * 自己的正文，卡片失败时开头才有 `🔴昵称:` 文字头。这里不再接收 `richHeaderUsed/Url` ——
   * 「卡片发过没有」的判断只允许在 `takeCaption()` 里做一次，多一个入参就多一个漏昵称的口子。
   */
  private async sendMediaToTG(chat: any, captionInput: string, content: MessageContent, replyToMsgId?: number, pair?: any, qqMsgId?: string) {
    let fileSrc: any

    try {
      fileSrc = await this.fileNormalizer.resolveMediaInput(content, this.instance.tgBot.downloadMedia.bind(this.instance.tgBot))
    }
    catch (err) {
      this.logger.warn(err, 'Failed to process media, fallback to placeholder:')
      fileSrc = (content as any).data?.file || (content as any).data?.url
    }

    if (typeof fileSrc === 'string' && fileSrc.startsWith('/')) {
      this.logger.debug(`Using local file path for mtcute: ${fileSrc}`)
      const fileName = basename(fileSrc);
      (content as any).data.fileName = fileName
    }

    const commonParams: any = telegramSend.applyTelegramReplyTo({}, this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId))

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
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'image'), qqMsgId, captionInput)

        const asGif = this.fileNormalizer.isGifMedia(normalized)
        // gif 与动图 webp 都是「会动的图」：TG 动图只认 TGS 贴纸，动画表情只能走 animation。
        const animated = asGif || await isAnimatedStickerSource(normalized.data)
        // R5: QQ 闪照 → mtcute 的 spoiler。
        // mtcute 0.32.7 只有 photo / video 支持 spoiler
        // (highlevel/types/media/input-media/types.d.ts:131-133 / :213-215，
        //  highlevel/methods/files/normalize-input-media.js:292-313)，动图会丢这个语义。
        const spoiler = !animated && (content as any).data.isSpoiler === true
        const base = parsePath(normalized.fileName).name || 'image'

        // ① 动图：GIF / 动图 webp → MP4，再按 mtcute 的 video + isAnimated 发（= Telegram 的 animation）
        const buildAnimationMedia = async () => {
          const anim = await this.toAnimationMedia(normalized)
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
        chain.push({ label: 'photo', build: buildPhotoMedia })
        chain.push({ label: 'document', build: buildDocumentMedia })
        if (spoiler)
          this.logger.debug(`[Forward] sending spoiler media to TG for QQ msg ${qqMsgId || ''}`)
      }
      else if (content.type === 'video') {
        const fileName = (content as any).data.fileName || (typeof (content as any).data.file === 'string' ? basename((content as any).data.file) : 'video.mp4')
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, fileName || 'video.mp4')
        if (!normalized)
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'video'), qqMsgId, captionInput)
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
          return await this.sendMediaFailureNotice(chat, content, commonParams, mediaUnavailableError(content, 'audio'), qqMsgId, captionInput)
        chain.push({ label: 'voice', build: () => this.audioConverter.prepareVoiceMedia(normalized) })
      }
      else if (content.type === 'file') {
        const filename = (content as any).data.filename
        const normalized = await this.fileNormalizer.normalizeInputFile(fileSrc, filename || 'file')
        if (!normalized) {
          this.logger.warn(`File source not available, sending placeholder. src=${fileSrc}`)
          try {
            // 降级也要保住昵称和正文：它们本来在 caption 上，媒体没了不能一起消失
            await chat.sendMessage([captionInput?.trim(), `[文件不可用] ${filename || ''}`.trim()].filter(Boolean).join('\n'), commonParams)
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

      if (chain.length > 0) {
        const ttlSeconds = env.TG_MEDIA_TTL_SECONDS && env.TG_MEDIA_TTL_SECONDS > 0 ? env.TG_MEDIA_TTL_SECONDS : undefined
        // mtcute 0.32.7 没有 animation 类型：动图是 video+isAnimated，TTL 走 video
        const ttlAllowedTypes = new Set(['photo', 'video', 'voice'])

        const params: any = {
          ...commonParams,
          ...formattingParams,
          caption: captionText, // 昵称 + 正文与媒体同一条消息
          // 文字在上、媒体在下。mtcute 这个名字不统一：
          // sendMedia 的这个参数叫 `invert`（send-media.d.ts:44，实现里映射到 TL 的 invertMedia，
          // send-media.js:63），sendMediaGroup 那边才叫 `invertMedia`。写错就静默失效。
          ...(captionText ? { invert: true } : {}),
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
      return await this.sendMediaFailureNotice(chat, content, commonParams, e, qqMsgId, captionInput)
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
  ): Promise<null> {
    // 媒体挂掉的降级提示，昵称/正文仍要跟着出现（否则用户只看到「[图片发送失败]」）
    const text = [caption?.trim(), this.mediaFailureText(content, reason)].filter(Boolean).join('\n')
    const elapsedMs = isMediaFetchError(reason) && reason.elapsedMs > 0 ? reason.elapsedMs : undefined
    // 失败必须可查：qqMsgId + 源地址 + 耗时，一个都不能少（以前这里只有一句 warn，图就没了）
    this.logger.warn(
      reason,
      `[Forward] media unavailable (type=${content.type}, qqMsgId=${qqMsgId || '-'}, `
      + `source=${describeMediaSource((content as any).data)}`
      + `${elapsedMs !== undefined ? `, elapsed=${elapsedMs}ms` : ''}), degrade to text: ${text}`,
    )
    try {
      await chat.sendMessage(text, params)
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

    const resId = data?.id ? String(data.id) : ''
    const qqClient: any = (this.instance as any)?.qqClient
    if (!resId || typeof qqClient?.getForwardMsg !== 'function')
      return existing

    try {
      const nodes = await withDeadline(
        qqClient.getForwardMsg(resId, undefined, { timeoutMs: FORWARD_FETCH_BUDGET_MS }),
        FORWARD_FETCH_BUDGET_MS,
      )
      const messages = forwardNodesToUnifiedMessages(nodes, resId)
      if (messages.length === 0) {
        this.logger.warn(`[Forward] get_forward_msg returned no messages (resId=${resId}), degrade to placeholder`)
        return []
      }
      data.messages = messages
      return messages
    }
    catch (e) {
      this.logger.warn(e, `[Forward] get_forward_msg failed or timed out (resId=${resId}), degrade to placeholder`)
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
    const forwardText = formatForwardBrief(forwardMessages) ?? FORWARD_PLACEHOLDER_TEXT
    let messageText = `${header}${forwardText}`
    const replyTo = this.richHeaderBuilder.buildReplyTo(pair, replyToMsgId)
    // 「📃查看」按钮只是个装饰：web 记录行写不进去就不带按钮，正文照发。
    const webEntryId = await this.recordForwardEntry(content, pair)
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

    if (!baseUrl && !miniAppUrl) {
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
