/**
 * 合并转发简报。
 *
 * QQ 的「合并转发」到 TG 侧只剩一条人手写不出来的消息，如果正文就一句
 * `[转发消息]`，收件人无从判断里面丢了什么。这里对齐 Q2TG 的
 * `helper.generateForwardBrief`（research/q2tg/main/src/helpers/forwardHelper.ts:217）
 * 的做法：标题 + 最多 4 行「昵称: 前 10 字…」+ 总条数。
 *
 * ```
 * 转发的消息记录
 * 张三: 明天几点集合…
 * 李四: 我带相机
 * 共 12 条
 * ```
 *
 * 纯函数：不碰 db / env / logger，输入就是 `content.data.messages`。
 * 两种形态都能吃（不同层产出的结构不一样，见下）：
 *   - message-kit `UnifiedMessage[]`：`{ id, sender: { id, name }, content: MessageContent[] }`
 *   - ForwardFeature 转出的插件段：`{ userId, userName, segments: MessageSegment[] }`
 * 兜底再认 `raw_message` / `text` / `message` 之类的纯文本字段。
 */

/** 简报首行。与 Q2TG 文案一致，方便老用户对照 */
export const FORWARD_BRIEF_TITLE = '转发的消息记录'
/** 最多列几条（Q2TG 取前 4 条） */
export const FORWARD_BRIEF_MAX_LINES = 4
/** 每条正文最多留几个字，超出补省略号 */
export const FORWARD_BRIEF_PREVIEW_LENGTH = 10
/** 中文字符场景下的省略号：一个字符，不占两个宽度 */
export const FORWARD_BRIEF_ELLIPSIS = '…'
/** 正文里一个字都提不出来（纯贴纸/闪照之类）时的占位 */
export const FORWARD_BRIEF_EMPTY_PREVIEW = '[消息]'
/** 昵称与号码都取不到时的名字占位 */
export const FORWARD_BRIEF_UNKNOWN_NAME = '未知用户'

/** 非文本段在简报里的短标签：只在预览里占几个字，不带链接、不做富文本 */
const SEGMENT_PLACEHOLDERS: Record<string, string> = {
  image: '[图片]',
  animation: '[动图]',
  video: '[视频]',
  audio: '[语音]',
  sticker: '[表情]',
  face: '[表情]',
  file: '[文件]',
  forward: '[转发消息]',
  location: '[位置]',
  dice: '[骰子]',
}

export interface ForwardBriefLine {
  /** 发送者昵称（取不到就退到号码，再取不到就是「未知用户」） */
  name: string
  /** 已折叠换行、已按 previewLength 截断的正文预览 */
  preview: string
}

export interface ForwardBriefOptions {
  /** 最多几行，默认 FORWARD_BRIEF_MAX_LINES */
  maxLines?: number
  /** 每行正文最多几个字，默认 FORWARD_BRIEF_PREVIEW_LENGTH */
  previewLength?: number
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null
}

/** 取第一个「有内容」的字符串候选（数字也认，字符串化） */
function firstText(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim()
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate)
    }
    if (typeof candidate === 'bigint') {
      return candidate.toString()
    }
  }
  return ''
}

/**
 * 单个消息段 → 预览里的几个字。
 * 只做「这行里有什么」的极简表达：文本原样，其余给中文短标签，
 * 引用段不占正文（简报里再套一层「回复 xxx」会把每行挤满）。
 */
function renderSegment(segment: unknown): string {
  if (typeof segment === 'string') {
    return segment
  }
  if (!isRecord(segment)) {
    return ''
  }
  const type = typeof segment.type === 'string' ? segment.type : ''
  const data = isRecord(segment.data) ? segment.data : {}

  switch (type) {
    case 'text':
      return typeof data.text === 'string' ? data.text : ''
    case 'at': {
      const name = firstText(data.userName, data.userId)
      return name ? `@${name}` : ''
    }
    case 'reply':
      return ''
    default:
      return SEGMENT_PLACEHOLDERS[type] ?? ''
  }
}

/** 一条转发消息的可见正文（未折叠、未截断） */
function messageText(entry: unknown): string {
  if (typeof entry === 'string') {
    return entry
  }
  if (typeof entry === 'number' || typeof entry === 'bigint') {
    return String(entry)
  }
  if (!isRecord(entry)) {
    return ''
  }

  const segments = Array.isArray(entry.segments)
    ? entry.segments
    : Array.isArray(entry.content)
      ? entry.content
      : undefined
  if (segments) {
    return segments.map(renderSegment).join('')
  }
  if (typeof entry.content === 'string') {
    return entry.content
  }
  return firstText(entry.raw_message, entry.text, entry.message, entry.summary, entry.title)
}

/** 一条转发消息的发送者名：昵称优先，昵称缺失时用号码兜（号码比「未知」有信息量） */
function senderName(entry: unknown): string {
  if (!isRecord(entry)) {
    return FORWARD_BRIEF_UNKNOWN_NAME
  }
  const sender = isRecord(entry.sender) ? entry.sender : {}
  const from = isRecord(entry.from) ? entry.from : {}
  return firstText(
    entry.userName,
    entry.nickname,
    sender.name,
    from.name,
    entry.name,
  ) || firstText(
    entry.userId,
    sender.id,
    from.id,
    entry.id,
  ) || FORWARD_BRIEF_UNKNOWN_NAME
}

/** 换行/连续空白压成单个空格：简报必须每条一行 */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 按「字」截断（不是 UTF-16 码元）：`Array.from` 走码点，
 * 避免把 emoji 从代理对中间劈开，截出来半个乱码。
 */
function truncate(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) {
    return text
  }
  return chars.slice(0, max).join('') + FORWARD_BRIEF_ELLIPSIS
}

/** 把 `content.data.messages` 归一成「名字 + 预览」列表（与是否展示无关，便于单测） */
export function normalizeForwardMessages(
  messages: unknown,
  previewLength: number = FORWARD_BRIEF_PREVIEW_LENGTH,
): ForwardBriefLine[] {
  if (!Array.isArray(messages)) {
    return []
  }
  const max = Math.max(1, Math.floor(previewLength))
  return messages.map((entry) => {
    const body = collapse(messageText(entry))
    return {
      name: senderName(entry),
      preview: body ? truncate(body, max) : FORWARD_BRIEF_EMPTY_PREVIEW,
    }
  })
}

/**
 * 生成简报正文；拿不到任何 message（缺字段、空数组、非数组）时返回 `null`，
 * 调用方据此回退到老的 `[转发消息]` 占位。
 */
export function formatForwardBrief(
  messages: unknown,
  options: ForwardBriefOptions = {},
): string | null {
  if (!Array.isArray(messages) || messages.length === 0) {
    return null
  }
  const maxLines = Math.max(0, Math.floor(options.maxLines ?? FORWARD_BRIEF_MAX_LINES))
  const previewLength = Math.max(1, Math.floor(options.previewLength ?? FORWARD_BRIEF_PREVIEW_LENGTH))
  const lines = normalizeForwardMessages(messages, previewLength).slice(0, maxLines)

  return [
    FORWARD_BRIEF_TITLE,
    ...lines.map(line => `${line.name}: ${line.preview}`),
    // 总条数按真实长度算（不是列出来的行数），12 条的转发只列 4 行也说得清
    `共 ${messages.length} 条`,
  ].join('\n')
}
