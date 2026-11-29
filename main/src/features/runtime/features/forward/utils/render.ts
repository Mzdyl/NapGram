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

/** 文本里的裸 URL（http/https，到空白为止）。判定预览用，够用即可。 */
const BARE_URL_RE = /https?:\/\/\S+/g

/** 一条 t.me/qq_face 帖子链接（`?single`、锚点之类只影响尾巴，不参与判定）。 */
const QQ_FACE_POST_URL_RE = /^https?:\/\/t\.me\/qq_face\/\d+/i

/** 正文里的表情链接**连同它前面的分隔空白**，一次摘掉才不会留下双空格。 */
const QQ_FACE_LINK_WITH_GAP_RE = /[ \t]*(https?:\/\/t\.me\/qq_face\/\d+\S*)/gi

export interface SplitQqFaceLink {
  /** 摘掉全部表情链接后的正文（`[/坚强] [/贴贴]`） */
  body: string
  /** 第一条表情链接：发送层把它**写回正文**让 Telegram 自己抓预览卡；没有卡可用时为 undefined */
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
 * 把正文里的 qq_face 表情链接**摘出来**，交给发送层决定挂在哪条消息上。
 *
 * 为什么不再走 `params.media` 描述符（上一版的写法，线上没出卡）：
 * `TelegramChat.sendMessage`（telegram-client/src/chat.ts:22-30）确实认 `params.media` 并转
 * `client.sendMedia`，mtcute 也把它映射成 `inputMediaWebPage{ optional: !required }`
 * （normalize-input-media.js:175-182）。但 `optional: true` 的语义是「服务端抓不到就静默丢掉」，
 * 于是 `messages.sendMedia` 落成一条**没有预览**的纯文本 —— 用户截图里那排光秃秃的
 * `[/吃糖]`。现在改回「正文里带 URL + 不关预览」（`disableWebPreview` 不传 = `noWebpage:false`），
 * 由 Telegram 自己抓 `t.me/qq_face/<贴纸帖>` 的 og:image 出图卡（频道帖的卡确实能出：
 * 见 qfaceChannel.ts 里那张「Telegram / QQ 表情 / 349: /坚强」）。
 *
 * 三条规则：
 * 1. 一条消息只留**第一条**表情链接 —— Telegram 一条消息只出一张预览卡，第 2、3 个表情
 *    再挂链接纯属噪音，名字留在正文就够；
 * 2. 正文里已经有用户自己的链接 → 表情链接全部摘掉且**不出卡**：那张唯一的卡要留给用户的
 *    链接（`https://example.com/x 然后 [/坚强]`），表情链接既抢不到卡又只剩噪音；
 * 3. 摘完正文为空（整条消息就是一条裸链接）→ 原样返回，别把消息掏空。
 */
export function separateQqFaceLink(text: string): SplitQqFaceLink {
  if (typeof text !== 'string' || !text.includes('qq_face/'))
    return { body: text }

  let faceLink: string | undefined
  let hasOtherLink = false
  for (const url of text.match(BARE_URL_RE) ?? []) {
    if (!QQ_FACE_POST_URL_RE.test(url))
      hasOtherLink = true
    else if (faceLink === undefined)
      faceLink = url
  }
  if (faceLink === undefined)
    return { body: text }

  const body = text.replace(QQ_FACE_LINK_WITH_GAP_RE, '').trimEnd()
  if (!body.trim())
    return { body: text }

  return hasOtherLink ? { body } : { body, link: faceLink }
}

/**
 * 渲染 QQ 小黄脸。
 *
 * QQ 侧的名字自带斜杠（`/惊讶`），直接发出去在 TG 里像一条打坏的斜杠命令，
 * 所以统一套上方括号（对齐 Q2TG 的 `[/惊讶]` 观感）；命中 t.me/qq_face 频道映射时
 * 再附上**贴纸帖**直链。这里保留链接是为了让这段文本单独看也是完整信息，
 * 发送层 `sendTextChunked` 用 `separateQqFaceLink()` 把链接统一挪到消息末尾
 * （正文 = `[/坚强]` + 一条可见的 `t.me/qq_face/<贴纸帖>`），由 Telegram 抓 og:image 出图卡。
 *
 * 名字查不到时**只丢名字、不丢链接**：NapCat 的 face 段可能既没有 `faceText`
 * 又落在名称表之外（老版本上报的新表情），这种 id 只要频道里有贴纸帖，
 * 就输出 `[QQ表情401] https://t.me/qq_face/371` —— 点得动比名字好看更重要。
 *
 * 发送层只接受字符串文本（mtcute 走 entities 而不是 parseMode），
 * 因此这里不产出 HTML/Markdown，保持纯文本形态。
 */
function renderQQFace(data: any): string {
  const rawId = data?.id
  const faceId = rawId === null || rawId === undefined || rawId === '' ? undefined : Number(rawId)
  const hasId = faceId !== undefined && Number.isFinite(faceId)

  const rawText = typeof data?.text === 'string' ? data.text.trim() : ''
  const name = rawText || (hasId ? qfaceNames[faceId as number] : undefined)
  const link = hasId ? getQqFaceChannelLink(faceId as number) : undefined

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

export function renderContent(content: MessageContent): string {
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
      return '[商城表情]'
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
      return renderQQFace(content.data)
    case 'reply':
      return `(回复 ${content.data.messageId}${content.data.text ? `:${content.data.text}` : ''})`
    case 'forward': {
      // 正文可能没取到（ResID 拉取失败/超时）——那时说「有 0 条」纯属添乱，给个中性占位
      const count = content.data.messages?.length ?? 0
      return count > 0 ? `[转发消息x${count}]` : '[转发消息]'
    }
    case 'location': {
      // 坐标是 QQ 的 GCJ-02。正文里的括号保留**原始值**（和 QQ 里看到的一致），
      // 后面那行高德回链也吃 GCJ；发到 TG 的 venue/geo 才做 gcj→wgs 纠偏
      // （见 MediaSender.sendLocationToTG）。
      const title = content.data.title ?? ''
      const latitude = Number(content.data.latitude)
      const longitude = Number(content.data.longitude)
      const head = `[位置:${title} ${content.data.latitude},${content.data.longitude}${content.data.address ? ` ${content.data.address}` : ''}]`
      return appendAmapLink(head, latitude, longitude, title || content.data.address)
    }
    case 'dice':
      return `${content.data.emoji || '🎲'}${content.data.value ? ` ${content.data.value}` : ''}`
    default:
      return `[${content.type}]`
  }
}
