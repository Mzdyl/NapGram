import type { MessageContent } from '@napgram/message-kit'
import qface from '../../../../../domain/constants/qface.js'
import { appendAmapLink } from './geo.js'
import { getQqFaceChannelLink } from './qfaceChannel.js'

/** QQ 小黄脸名称表（id → `/惊讶`）。NapCat 没给 faceText 时用它兜底取名 */
const qfaceNames = qface as unknown as Record<number, string>

/**
 * NapCat 有时把换行编码成字面量 `\n`（反斜杠 + n），直接发出去在 TG 里就是一串 `\n`。
 * QQ→TG 的每条文本路径（文本渲染 / 富头 / 合并转发回退）都要过一遍，所以收敛在这里，
 * 避免同一条正则在 4 个文件里各写一遍、改一处漏三处。
 */
export function unescapeLiteralNewlines(text: string): string {
  return text.replace(/\\n/g, '\n')
}

/**
 * Telegram 单条文本上限（UTF-16 码元）。超过就 400 `TEXT_TOO_LONG`，整条消息消失。
 * mtcute 报的是 TL 侧的 `MESSAGE_TOO_LONG`，Bot API 那边叫 `TEXT_TOO_LONG`，两种都要认。
 */
export const TELEGRAM_TEXT_LIMIT = 4096

/** 是否「文本太长」类错误：发送侧据此切分重发，分类器据此别把它当成权限问题。 */
export function isTextTooLongError(error: unknown): boolean {
  if (!error)
    return false
  const parts = typeof error === 'string'
    ? [error]
    : [
        String((error as any)?.message ?? ''),
        String((error as any)?.text ?? ''),
        String((error as any)?.error ?? ''),
      ]
  const text = parts.join(' ').toUpperCase()
  return text.includes('TEXT_TOO_LONG') || text.includes('MESSAGE_TOO_LONG')
}

/** 切分点候选：段落 > 换行 > 句读标点（中英文都算）。 */
const TELEGRAM_SOFT_BREAKS = new Set(['。', '！', '？', '；', '，', '、', '.', '!', '?', ';', ','])

/**
 * 找 `[start, end)` 里最靠后的自然断点，返回**切点后一位**；找不到返回 `end`（硬切）。
 * 断点只是「更好看」，所以不设最小长度：宁可在换行处切短一段，也不截断句子中间。
 */
function findSoftBreak(chars: string[], start: number, end: number): number {
  for (let i = end - 1; i > start; i--) {
    if (chars[i] === '\n' && chars[i - 1] === '\n')
      return i + 1
  }
  for (let i = end - 1; i > start; i--) {
    if (chars[i] === '\n')
      return i + 1
  }
  for (let i = end - 1; i > start; i--) {
    if (TELEGRAM_SOFT_BREAKS.has(chars[i]))
      return i + 1
  }
  return end
}

/**
 * 按 Telegram 单条上限切分文本，永不丢字。
 *
 * - 长度用 `Array.from` 按**码点**累加：emoji（代理对）不会被劈成两半；
 * - 同时盯 UTF-16 码元数（TG 真正数的就是这个：4096 个 emoji = 8192 码元），
 *   任一上限先到就切；
 * - 断点优先级 `\n\n` → `\n` → 句读标点 → 硬切；
 * - 返回的段拼回去必须等于原文（测试守着这条）。
 */
export function splitTelegramText(text: string, limit: number = TELEGRAM_TEXT_LIMIT): string[] {
  const chars = Array.from(text)
  if (chars.length === 0)
    return []
  const maxUnits = Math.max(1, limit)
  const maxChars = Math.max(1, limit)
  const chunks: string[] = []
  let start = 0
  while (start < chars.length) {
    let end = start
    let units = 0
    while (end < chars.length) {
      const size = chars[end].length
      // 至少要吐出一个码点，否则单码点 > limit 时会死循环
      if (end > start && (end - start >= maxChars || units + size > maxUnits))
        break
      units += size
      end++
    }
    if (end < chars.length)
      end = findSoftBreak(chars, start, end)
    chunks.push(chars.slice(start, end).join(''))
    start = end
  }
  return chunks
}

/** 一条 t.me/qq_face 帖子链接（`?single`、锚点之类只影响尾巴，不参与判定）。 */
const QQ_FACE_POST_URL_RE = /https?:\/\/t\.me\/qq_face\/\d+/i

/** 正文里的第 2 条起表情链接**连同它前面的分隔空白**，摘掉时才不会留下双空格。 */
const QQ_FACE_LINK_WITH_GAP_RE = /[ \t]*(https?:\/\/t\.me\/qq_face\/\d+\S*)/gi

/** 这段文本里有没有 qq_face 贴纸帖链接（发送层据此把这条消息的预览位留给 Telegram 抓卡）。 */
export function containsQqFaceLink(text: string): boolean {
  return typeof text === 'string' && QQ_FACE_POST_URL_RE.test(text)
}

export interface NormalizedQqFaceLinks {
  /** 最终正文：第一条表情链接**原样留在原位**（可见 URL 是唯一能出卡的方式），第 2 条起摘掉 */
  body: string
  /** 正文里保留的那一条表情链接；文本里没有表情链接时为 undefined */
  link?: string
}

/**
 * 昵称卡片那条消息的**可见正文**：按内容类型给一句人话。
 *
 * 为什么必须是可见文字（不能再赌不可见字符）：
 * - `TelegramChat.sendMessage` 见到 `params.media` 就走 `client.sendMedia`，正文成了 caption，
 *   服务端对「只有空白/不可见字符」的 caption 直接回 `400 MESSAGE_EMPTY`（线上日志实测：
 *   U+200B 与 U+3164 两版都整条卡片落地失败，2026-11-29T13:30:44Z）；
 * - 本地实测（bun）：六个候选 U+200B/U+3164/U+2800/U+00AD/U+2063/U+115F 经 JS `trim()`
 *   与 `NFKC` 都不会变空 —— 也就是说「换一个 Unicode 类别更安全的不可见字符」推断不出
 *   服务端会不会放行，只能靠线上试，而线上两次都是 400。别再把消息落地赌在不可见字符上。
 * 换成一句可见的话（含字母/标点，任何裁剪逻辑都裁不掉），用户还看得懂。
 *
 * 口径：取**第一个非文本段**的类型（`[发送了图片]` 而不是 `[发送了消息]`）；
 * 纯文本消息由调用方把用户正文当卡片正文，返回值只在这条消息「没有可见文字」时才用到。
 */
export function describeHeaderCardBody(content: MessageContent[] | undefined): string {
  const items = Array.isArray(content) ? content : []
  for (const item of items) {
    const type = String((item as any)?.type ?? '')
    const data: any = (item as any)?.data ?? {}
    switch (type) {
      case 'image': {
        // `isAnimated` 只有部分适配器会标；NapCat 的普通 gif 图片没有这个字段，
        // 所以再按文件名兜一次（`.gif` 就是动图，卡片正文不该写「图片」）。
        const name = String(data.file ?? data.url ?? data.fileName ?? '')
        const animated = data.isAnimated === true || data.isAnimated === 'true' || /\.gif(?:$|[?#])/i.test(name)
        return animated ? '[发送了动图]' : '[发送了图片]'
      }
      case 'video': {
        const animated = data.isAnimated === true || data.isAnimated === 'true'
        return animated ? '[发送了动图]' : '[发送了视频]'
      }
      case 'face':
      case 'sticker':
        return '[发送了表情]'
      case 'audio':
        return '[发送了语音]'
      case 'file':
        return '[发送了文件]'
      case 'location':
        return '[发送了地址]'
      case 'forward':
        return '[转发了消息]'
      case 'dice':
        return '[发送了骰子]'
      // 卡片类段落（红包 / 转账 / 小程序 / xml·json 卡片）：正文与简报的标签体系一致
      case 'xml':
      case 'json':
      case 'miniapp':
      case 'card':
      case 'redbag':
      case 'red_packet':
      case 'hongbao':
      case 'transfer':
        return '[发送了卡片]'
      // 文本 / at / reply / placeholder 不决定卡片正文：继续看下一个段
      default:
        continue
    }
  }
  // 一个可描述的段都没有（QQ 只推了一条空报文、或整条只剩 reply 段）：
  // 仍然给一句可见的话 —— 卡片正文永远不是空串，MESSAGE_EMPTY 从源头消失。
  return '[发送了消息]'
}

/**
 * 正文里的 qq_face 表情链接：**只去重、不搬家**。
 *
 * 为什么一条链接都不许从正文里摘走（四版线上实测，别走回头路）：
 * - v1 正文 `[/坚强] https://t.me/qq_face/265` → **出卡**（可见 URL 让 Telegram 自己抓 og:image）；
 * - v2 帖号修对了，但同时传了 `disableWebPreview` → `noWebpage:true` → 卡没了；
 * - v3 把链接藏进 `params.media` 的 webpage 描述符（`required:false` → TL `optional:true`）
 *   → 服务端抓不到就**静默丢弃**，落成一条没有预览的纯文本；
 * - v4 改成「摘出正文、挂到卡片上」→ 正文里没有 URL，Telegram 无内容可抓 → 压根没卡。
 * 结论：**正文里必须有一条可见的 `t.me/qq_face/<贴纸帖>`**，且这条消息不设
 * `disableWebPreview`、不带 `media` 描述符，让 Telegram 自己去抓。
 *
 * 唯一动的只有第 2 条起重复的链接（一条消息只出一张卡，多挂只是噪音）：
 * 名字全留，链接只留第一个，且**留在它原来的位置**（`[/坚强] <url> [/贴贴] [/流泪]`）。
 */
export function normalizeQqFaceLinks(text: string): NormalizedQqFaceLinks {
  if (!containsQqFaceLink(text))
    return { body: text }

  let keptLink: string | undefined
  let removed = 0
  const body = text.replace(QQ_FACE_LINK_WITH_GAP_RE, (match: string, url: string) => {
    // 第一条原样留在正文里（它就是那张卡的唯一凭证）
    if (keptLink === undefined) {
      keptLink = url
      return match
    }
    removed++
    return ''
  })
  if (keptLink === undefined)
    return { body: text }

  return { body: removed > 0 ? body.trimEnd() : text, link: keptLink }
}

/**
 * 渲染 QQ 小黄脸。
 *
 * QQ 侧的名字自带斜杠（`/惊讶`），直接发出去在 TG 里像一条打坏的斜杠命令，
 * 所以统一套上方括号（对齐 Q2TG 的 `[/惊讶]` 观感）；命中 t.me/qq_face 频道映射时
 * 再在同一行附上**贴纸帖**直链：`[/坚强] https://t.me/qq_face/266`。
 * 链接就留在正文里（发送层 `normalizeQqFaceLinks()` 只在多个表情时把第 2 条起去重），
 * 由 Telegram 抓 og:image 出预览卡 —— 可见 URL 是唯一被线上验证过能出卡的方式。
 *
 * 名字查不到时**只丢名字、不丢链接**：NapCat 的 face 段可能既没有 `faceText`
 * 又落在名称表之外（老版本上报的新表情），这种 id 只要频道里有贴纸帖，
 * 就输出 `[QQ表情401] https://t.me/qq_face/371` —— 点得动比名字好看更重要。
 *
 * 发送层只接受字符串文本（mtcute 走 entities 而不是 parseMode），
 * 因此这里不产出 HTML/Markdown，保持纯文本形态。
 *
 * `withLink=false` 是 TG→QQ 方向：那边正文进的是 QQ，`t.me/qq_face` 直链在 QQ 里
 * 既点不开也不是卡片凭证，只是一串噪音，所以只留名字、不留链接。
 */
function renderQQFace(data: any, withLink = true): string {
  const rawId = data?.id
  const faceId = rawId === null || rawId === undefined || rawId === '' ? undefined : Number(rawId)
  const hasId = faceId !== undefined && Number.isFinite(faceId)

  const rawText = typeof data?.text === 'string' ? data.text.trim() : ''
  const name = rawText || (hasId ? qfaceNames[faceId as number] : undefined)
  const link = hasId && withLink ? getQqFaceChannelLink(faceId as number) : undefined

  if (!name) {
    const fallback = hasId ? `[QQ表情${faceId}]` : '[表情]'
    return link ? `${fallback} ${link}` : fallback
  }

  // 已经是方括号形式就别再套一层
  const label = name.startsWith('[') && name.endsWith(']') ? name : `[${name}]`

  return link ? `${label} ${link}` : label
}

/**
 * 「@ 本实例」在 TG 侧的**原地占位符**（私用区字符包住 QQ 里的原写法）。
 *
 * at 段必须留在**原来的位置**（用户要的是「把那个 @ 换成 @ 我的 TG 账号」，不是末尾追加），
 * 但渲染的那一刻还不知道整条正文的最终形态：`textParts.join(' ')` 会插空格、昵称文字头会
 * 往前拼一行、超长会切段——每一处都在改长度，提前算好 offset 必然漂移。
 * 所以先渲染成 `\uE000@Mzdyl\uE001` 这一对不可见包边，等**最终文本**定型、真要发出去的那一刻
 * 再 `materializeSelfAtMention()` 换成 `@owner` 并就地算出实体的 offset/length（UTF-16 码元）。
 *
 * 私用区字符在正常 QQ 正文里不会出现；万一哪个出口忘了落成真文本，`\uE001` 也保证
 * 那段原文还能被找回来，不会整段消失。
 */
export const SELF_AT_MENTION_OPEN = '\uE000'
export const SELF_AT_MENTION_CLOSE = '\uE001'

/** 把 QQ 里渲染出来的 `@名字` 包成占位符，位置信息随文本走 */
export function wrapSelfAtMention(original: string): string {
  return `${SELF_AT_MENTION_OPEN}${original}${SELF_AT_MENTION_CLOSE}`
}

/**
 * 「@ 本实例」要指向的 TG 账号。
 *
 * - `text` 非空 = 拿得到 username，渲染成 `@username` 文本提及（`messageEntityMention`）；
 * - `text` 为空 + `userId` 有值 = 只知道 id，保留 QQ 原文但挂 `messageEntityMentionName`
 *   （TL 里的 text_mention，显示的是原文、点下去是这个 TG 账号）；
 * - 两者都空 = 压根没配置 owner，调用方保留 QQ 原文，不加任何实体。
 */
export interface SelfAtMentionTarget {
  text: string
  userId?: number
}

/** mtcute 的 `TextWithEntities.entities` 元素（TL 结构，见 @mtcute/core tl/index.d.ts）。 */
export interface TelegramMentionEntity {
  _: 'messageEntityMention' | 'messageEntityMentionName'
  offset: number
  length: number
  userId?: number
}

/**
 * 把占位符落成真文本，并给出配套的 mention 实体。
 *
 * 实体走 **entities 而不是 parseMode**：mtcute 的 `chat.sendMessage` 入参是
 * `InputText = string | { text, entities }`（`@mtcute/core/highlevel/types/misc/send-text.d.ts`
 * → `types/misc/entities.d.ts`），拼 `<b>@x</b>` 只会把标签原样发出去。
 *
 * offset/length 用的是 **UTF-16 码元**（TL 的 `api/entities#entity-length` 定义），
 * 正好等于 JS 的 `string.length`，所以这里直接数 `out.length`。
 */
export function materializeSelfAtMention(
  text: string,
  target?: SelfAtMentionTarget,
): { text: string, entities: TelegramMentionEntity[] } {
  if (!target || !text || !text.includes(SELF_AT_MENTION_OPEN))
    return { text, entities: [] }

  let out = ''
  const entities: TelegramMentionEntity[] = []
  let cursor = 0
  while (cursor < text.length) {
    const open = text.indexOf(SELF_AT_MENTION_OPEN, cursor)
    if (open < 0) {
      out += text.slice(cursor)
      break
    }
    out += text.slice(cursor, open)
    const close = text.indexOf(SELF_AT_MENTION_CLOSE, open + 1)
    const original = text.slice(open + 1, close < 0 ? text.length : close)
    const replacement = target.text || original
    const offset = out.length
    out += replacement
    if (replacement) {
      if (target.text) {
        entities.push({ _: 'messageEntityMention', offset, length: replacement.length })
      }
      else if (target.userId) {
        entities.push({
          _: 'messageEntityMentionName',
          offset,
          length: replacement.length,
          userId: target.userId,
        })
      }
    }
    cursor = close < 0 ? text.length : close + 1
  }
  return { text: out, entities }
}

/**
 * 「被回复的那条消息」的预览：**发送者昵称 + 前 N 字正文**。
 *
 * 背景（审计 cmp-message-semantics）：QQ 的 reply 段只带一个内部 `message_id`，以前正文里直接
 * 印成 `(回复 728491635)` —— 用户看不懂的数字 id。Q2TG 的做法（`NapCatClient/client.ts:105-112`）
 * 是收到 reply 段就用 `get_msg` 把被引用消息取回来，拿昵称 + 摘要。这里把「取」和「渲染」拆开：
 * 取是异步的（`MessageMapper.resolveReplyPreview`），渲染是同步纯函数，中间用这张进程内缓存接上。
 *
 * 缓存 key 是 QQ 的 `message_id`（全局唯一，不是按会话自增的 seq），value 为 `null` 表示
 * **取过了但没取到** —— 同样要缓存，否则一条取不回来的引用会被这次转发里每个渲染点重复请求。
 */
export interface ReplyPreview {
  /** 发送者昵称（群名片优先） */
  name: string
  /** 正文摘要，已按 {@link REPLY_PREVIEW_TEXT_LIMIT} 截断 */
  text: string
}

/** 引用摘要的字符上限：够认出「在回哪句」，又不至于把整条消息再贴一遍 */
export const REPLY_PREVIEW_TEXT_LIMIT = 20
const REPLY_PREVIEW_CACHE_LIMIT = 500

const replyPreviewCache = new Map<string, ReplyPreview | null>()

/** 测试用：清空引用预览缓存 */
export function clearReplyPreviewCache(): void {
  replyPreviewCache.clear()
}

function replyPreviewKey(messageId: unknown): string {
  return String(messageId ?? '').trim()
}

/**
 * 记一条引用预览。传 `null` = 「这条取不到」，同样会挡住后续重复请求。
 */
export function rememberReplyPreview(messageId: unknown, preview: ReplyPreview | null): void {
  const key = replyPreviewKey(messageId)
  if (!key)
    return
  // Map 保持插入顺序：超限就丢最早的那条，够用且无需 setInterval
  if (replyPreviewCache.size >= REPLY_PREVIEW_CACHE_LIMIT && !replyPreviewCache.has(key)) {
    const oldest = replyPreviewCache.keys().next()
    if (!oldest.done)
      replyPreviewCache.delete(oldest.value)
  }
  replyPreviewCache.set(key, preview)
}

/** 查引用预览：`undefined` = 没查过，`null` = 查过但没有 */
export function lookupReplyPreview(messageId: unknown): ReplyPreview | null | undefined {
  const key = replyPreviewKey(messageId)
  if (!key)
    return undefined
  return replyPreviewCache.get(key)
}

/**
 * 摘要化：换行 / 连续空白压成一个空格，按**码点**截断到 N 字（emoji 不会被拦腰切断）。
 */
export function summarizeReplyText(raw: unknown, limit: number = REPLY_PREVIEW_TEXT_LIMIT): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  if (!text)
    return ''
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit).join('') : text
}

/**
 * 把一条取回来的消息（`get_msg` 的结果 / UnifiedMessage）压成引用预览。
 * 只要昵称和正文，reply / forward 段跳过 —— reply 段会再触发一次预览渲染，没意义还可能套娃。
 */
export function buildReplyPreviewFromMessage(message: any): ReplyPreview | null {
  if (!message || typeof message !== 'object')
    return null

  const rawSender = message.metadata?.raw?.sender ?? {}
  const name = String(message.sender?.name ?? '').trim()
    || String(rawSender.card ?? '').trim()
    || String(rawSender.nickname ?? '').trim()
    || String(rawSender.name ?? '').trim()

  const parts: string[] = []
  for (const segment of (Array.isArray(message.content) ? message.content : [])) {
    if (!segment || segment.type === 'reply' || segment.type === 'forward')
      continue
    const piece = renderContent(segment as MessageContent).trim()
    if (piece)
      parts.push(piece)
    if (parts.join(' ').length > REPLY_PREVIEW_TEXT_LIMIT + 10)
      break
  }

  const text = summarizeReplyText(parts.join(' '))
  if (!name && !text)
    return null
  return { name, text }
}

/**
 * 引用回复的正文文案 —— **绝不出现数字 id**：
 * - 有昵称 + 内容：`(回复 张三：你好…)`
 * - 只有昵称：`(回复 张三 的消息)`
 * - 只有内容：`(回复：你好…)`
 * - 都没有（`get_msg` 失败 / 库里也没记录）：`(回复了一条消息)`
 */
export function renderReplyPreview(
  data: { messageId?: unknown, senderName?: string, text?: string } | undefined | null,
  options: { useCache?: boolean } = {},
): string {
  const inlineName = String(data?.senderName ?? '').trim()
  const inlineText = summarizeReplyText(data?.text)
  // TG→QQ 方向的 `messageId` 是 **Telegram** 的 id，而这张缓存是按 **QQ** message_id 建的
  // （只有 `MessageMapper.resolveReplyPreview` 往里写）。两个 id 空间互不相干，撞号就会
  // 把「别人在 QQ 里引用过的另一条消息」的预览贴到这条上 —— 宁可只说「回复了一条消息」。
  const cached = options.useCache === false ? undefined : lookupReplyPreview(data?.messageId)

  const name = inlineName || cached?.name || ''
  const text = inlineText || cached?.text || ''

  if (name && text)
    return `(回复 ${name}：${text}…)`
  if (name)
    return `(回复 ${name} 的消息)`
  if (text)
    return `(回复：${text}…)`
  return '(回复了一条消息)'
}

/**
 * 「@全体成员」判定：NapCat 的 at 段 `qq` 是 `all`（部分实现 `-1`），转换后统一落成
 * `userId: 'all'` + `isAll: true`。插件手搓的段可能只有裸 `userId`，这里一并认。
 */
function isAtAllMention(data: any): boolean {
  if (!data)
    return false
  if (data.isAll === true)
    return true
  const raw = data.userId ?? data.qq
  if (raw === undefined || raw === null)
    return false
  const userId = String(raw).trim().toLowerCase()
  return userId === 'all' || userId === '-1'
}

/** 渲染方向：QQ 段 → TG 正文（默认），或 TG 段 → QQ 正文。 */
export type RenderDirection = 'qq2tg' | 'tg2qq'

export interface RenderContentOptions {
  /** 不传按 `qq2tg` 处理（历史默认，所有既有调用点行为不变） */
  direction?: RenderDirection
}

/**
 * **唯一一份** `MessageContent` 文本渲染。
 *
 * 两个方向吃的是同一个 `MessageContent` 结构（同一个 `@napgram/message-kit` 类型，
 * 字段完全相同），所以它们**不是**「两份各自合理的实现」，而是「同一份实现的两次拷贝」：
 * 曾经 `ForwardFeature` 里那份私有副本就是旧的 QQ 渲染逻辑，于是 QQ→TG 修好的
 * @全体成员 / 表情名 / 引用预览全都没跟过去，TG→QQ 的摘要里还留着 `(回复 728491635)`。
 * 现在只有这一份，方向差异**只在真正受方向约束的分支上**开一个开关（见下）。
 *
 * 与方向无关、两个方向共用的行为：
 * - `text`：`\n` 字面量还原；
 * - `at`：@全体成员 识别（`all` / `-1` / `isAll`），其余 `@昵称`；
 * - `reply`：**绝不出现数字 id**，只出 `(回复 昵称：摘要…)` 或 `(回复了一条消息)`；
 * - `forward` / `image` / `video` / `audio` / `file` / `dice` / `default`。
 *
 * 真正受方向约束、只在这里分叉的三处：
 * - `face`：QQ→TG 要挂 `t.me/qq_face` 直链（TG 抓卡用），TG→QQ 不留 Telegram 链接；
 * - `sticker`：QQ 的 mface 叫「商城表情」，TG 的 sticker 就是「贴纸」；
 * - `location`：高德回链是给 TG 用户点的，TG→QQ 的摘要不进 QQ 正文（旧行为保持不变）。
 */
export function renderContent(content: MessageContent, options: RenderContentOptions = {}): string {
  const direction = options.direction ?? 'qq2tg'
  const isQqToTg = direction !== 'tg2qq'
  // 入口容错：调用方（handler 的 `(content: any) => string`）可能塞进空段
  if (!content || typeof content !== 'object')
    return ''

  switch (content.type) {
    case 'text':
      // NapCat sometimes encodes newlines as literal "\n"
      return unescapeLiteralNewlines(content.data.text || '')
    case 'image':
      return '[图片]'
    case 'video':
      return '[视频]'
    case 'audio':
      return '[语音]'
    case 'sticker':
      // 商城表情（mface）正常路径由 TelegramSender 当图片/动画发出，
      // 只有拿不到媒体源时才会落到这里——给个中文占位，别露出 "[sticker]"
      return isQqToTg ? '[商城表情]' : '[贴纸]'
    case 'file':
      return `[文件:${content.data.filename || '文件'}]`
    case 'at': {
      // @全体成员 不是真实 UIN：Q2TG 显示 `@全体成员`，别把 `all` 当地址发出去
      if (isAtAllMention(content.data))
        return '@全体成员'
      const name = (content.data.userName || '').trim() || content.data.userId
      return `@${name}`
    }
    case 'face':
      return renderQQFace(content.data, isQqToTg)
    case 'reply':
      // 被引用消息由 MessageMapper.resolveReplyPreview 预取进缓存；取不到也只会是
      // 「(回复了一条消息)」，**不印任何内部 message_id**（QQ 的、TG 的都不印）
      return renderReplyPreview(content.data, { useCache: isQqToTg })
    case 'forward': {
      // 正文可能没取到（ResID 拉取失败/超时）——那时说「有 0 条」纯属添乱，给个中性占位
      const count = content.data.messages?.length ?? 0
      return count > 0 ? `[转发消息x${count}]` : '[转发消息]'
    }
    case 'location': {
      // 坐标是 QQ 的 GCJ-02。正文里的括号保留**原始值**（和 QQ 里看到的一致），
      // 后面那行高德回链也吃 GCJ；发到 TG 的 venue/geo 才做 gcj→wgs 纠偏
      // （见 MediaSender.sendLocationToTG）。回链只给 TG 侧。
      const title = content.data.title ?? ''
      const latitude = Number(content.data.latitude)
      const longitude = Number(content.data.longitude)
      const head = isQqToTg
        ? `[位置:${title} ${content.data.latitude},${content.data.longitude}${content.data.address ? ` ${content.data.address}` : ''}]`
        : `[位置:${title} ${content.data.latitude},${content.data.longitude}]`
      if (!isQqToTg)
        return head
      return appendAmapLink(head, latitude, longitude, title || content.data.address)
    }
    case 'dice':
      return `${content.data.emoji || '🎲'}${content.data.value ? ` ${content.data.value}` : ''}`
    default:
      return `[${content.type}]`
  }
}

/**
 * TG→QQ 方向的渲染入口：同一个 `renderContent`，只把方向钉成 `tg2qq`。
 * 存在意义是让 `ForwardFeature` 那一处既不用知道 options 的名字，也没法忘记传。
 */
export function renderTgToQqContent(content: MessageContent): string {
  return renderContent(content, { direction: 'tg2qq' })
}

