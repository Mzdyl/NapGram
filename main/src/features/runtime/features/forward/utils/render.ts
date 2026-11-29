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

/**
 * 这条文本的**第一个**链接是不是 qq_face 表情帖。
 *
 * 用来决定「要不要为它关掉 TG 的链接预览」：TG 只给**第一条**链接生成预览卡，
 * 所以一条「[/坚强] https://t.me/qq_face/266」的消息，卡片里全是说明帖的
 * `og:description`（`349: /坚强`）—— 一行字 + 一张大卡，正是用户截图里那张丑卡。
 * 首条链接是真链接（`https://example.com/x ... [/坚强] ...`）时不动，
 * 用户本来就想要那张卡。
 */
export function startsWithQqFaceLink(text: string): boolean {
  const first = typeof text === 'string' ? text.match(BARE_URL_RE)?.[0] : undefined
  return first ? QQ_FACE_POST_URL_RE.test(first) : false
}

/**
 * 渲染 QQ 小黄脸。
 *
 * QQ 侧的名字自带斜杠（`/惊讶`），直接发出去在 TG 里像一条打坏的斜杠命令，
 * 所以统一套上方括号（对齐 Q2TG 的 `[/惊讶]` 观感）；命中 t.me/qq_face 频道映射时
 * 再附上贴纸帖直链（链接在发送层按 `startsWithQqFaceLink` 关掉预览），
 * 于是用户在 TG 里看到的是一个可点的 `[/坚强]`，而不是「一段字 + 一张预览卡」。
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
