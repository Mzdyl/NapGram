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
  // 卡片类：红包 / 转账 / 小程序 / 其它 xml·json 卡片。少这几个键，一行里就只剩
  // 空字符串，简报会把这条消息写成 `[消息]`，和正文里那条 `[红包] …` 对不上。
  xml: '[卡片消息]',
  json: '[卡片消息]',
  miniapp: '[QQ小程序]',
  card: '[卡片消息]',
  redbag: '[红包]',
  red_packet: '[红包]',
  hongbao: '[红包]',
  transfer: '[转账]',
}

/**
 * 卡片段落的标签（与 message-kit `NapCatConverter` 的
 * `[红包]/[转账]/[QQ音乐]/[分享]/[QQ小程序]/[卡片消息]` 对齐）。
 * 正文和简报对同一条卡片必须是同一个标签，否则用户看到「两副面孔」。
 */
const CARD_LABELS = {
  redpacket: '[红包]',
  transfer: '[转账]',
  music: '[QQ音乐]',
  share: '[分享]',
  miniapp: '[QQ小程序]',
  card: '[卡片消息]',
} as const

/** 音乐分享：QQ音乐 / 网易云 / 酷狗 / 酷我 的落地域名或品牌名（与 NapCatConverter 一致） */
const MUSIC_SHARE_HINT = /qqmusic|y\.qq\.com|music\.163\.com|kugou|kuwo|QQ音乐|网易云音乐|酷狗音乐|酷我音乐/i

/** 内容分享（视频 / 音乐 / 图文）：落地域名属于内容平台（与 NapCatConverter 一致） */
const CONTENT_SHARE_HINT = /bili2233\.cn|bilibili\.com|b23\.tv|acg\.tv|douyin|iesdouyin|kuaishou|xhslink|xiaohongshu|weibo\.|youtu\.be|youtube\.com|v\.qq\.com|iqiyi|zhihu\.com|share_medium=/i

/**
 * 卡片原文（xml / json 字符串）→ `[红包] 恭喜发财`。
 *
 * 合并转发里的卡片有两条来路：
 *   - 段本身是 `xml` / `json` / `miniapp`（插件段、`raw` 段）；
 *   - 上游把卡片摊成了**纯文本**（json 段常常直接塞原文，xml 段可能被摊成空串）。
 * 前一种在这里认类型，后一种靠这段「像不像卡片原文」的嗅探，两边都不至于只剩 `[消息]`。
 */
function describeCard(payload: string, fallbackKind: keyof typeof CARD_LABELS = 'card'): string | null {
  const text = typeof payload === 'string' ? payload : ''
  if (!text.trim()) {
    return null
  }

  const looksLikeCard = /^\s*<\?xml|^\s*<msg\b/i.test(text)
    || /^\s*\{\s*"(app|appid|meta|prompt|view)"/i.test(text)
  if (!looksLikeCard) {
    return null
  }

  // 转账先判：QQ 钱包转账卡片的 brief 也是 `[QQ红包] 转账 ￥90`
  let kind: keyof typeof CARD_LABELS = fallbackKind
  if (/转账|收款|付款|点击收取|transfer/i.test(text)) {
    kind = 'transfer'
  }
  else if (/红包|redpacket|red_packet|redbag|hongbao|qianbao\.qq\.com/i.test(text)) {
    kind = 'redpacket'
  }
  // 音乐 / 内容分享排在 miniapp 之前：B 站分享卡片的 `app` 也是 `com.tencent.miniapp_01`，
  // 先按小程序判就会把一条分享叫成 `[QQ小程序]`。
  else if (MUSIC_SHARE_HINT.test(text)) {
    kind = 'music'
  }
  else if (CONTENT_SHARE_HINT.test(text)) {
    kind = 'share'
  }
  else if (/com\.tencent\.miniapp|QQ小程序|mini_?app|com\.tencent\.news|com\.tencent\.structmsg/i.test(text)) {
    kind = 'miniapp'
  }

  const title = extractCardTitle(text)
  const label = CARD_LABELS[kind]
  return title ? `${label} ${title}` : label
}

/** 卡片标题：xml `<title>` → `brief` 属性 → json `prompt` / `meta.*.title`。取不到返回 '' */
function extractCardTitle(payload: string): string {
  const candidates: string[] = []

  const xmlTitle = payload.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
  if (xmlTitle) {
    candidates.push(xmlTitle)
  }
  const brief = payload.match(/\bbrief\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
  if (brief) {
    candidates.push(brief[1] ?? brief[2] ?? '')
  }

  const trimmed = payload.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      const meta = parsed?.meta ?? {}
      const detail = meta.detail_1 || meta.news || meta.detail || meta.card || meta.miniapp || meta.mini_app || {}
      candidates.push(
        asText(parsed.prompt),
        asText(detail?.title),
        asText(detail?.desc),
        asText(meta?.title),
      )
    }
    catch {
      // 半截 JSON 就当没有标题，标签本身已经够用
    }
  }

  for (const candidate of candidates) {
    const cleaned = cleanCardTitle(asText(candidate))
    if (cleaned) {
      return cleaned
    }
  }
  return ''
}

/** 卡片标题清洗：CDATA / xml 实体 / JSON 转义斜杠 / 前置 `[QQ红包]` 标签 / 换行 */
function cleanCardTitle(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    return ''
  }
  return raw
    .replace(/^\s*<!\[CDATA\[/, '')
    .replace(/\]\]>\s*$/, '')
    .replace(/\\\//g, '/')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, '\'')
    .replace(/&amp;/g, '&')
    // `[QQ红包]恭喜发财` → `恭喜发财`：标签由 `[红包]` 提供
    .replace(/^\s*[[［][^\]］]{1,12}[\]］]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function asText(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return ''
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

/** 只有 type=text 却一个字都没有的段：卡片被上游摊平的痕迹 */
function isEmptyTextSegment(segment: unknown): boolean {
  if (!isRecord(segment) || segment.type !== 'text') {
    return false
  }
  const text = isRecord(segment.data) ? segment.data.text : undefined
  return typeof text === 'string' && text.trim() === ''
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
    case 'text': {
      const text = typeof data.text === 'string' ? data.text : ''
      if (!text) {
        return ''
      }
      // 卡片被摊成纯文本的情况（json 段塞原文、message-kit 之前的旧报文）：
      // 认出来就给 `[红包] …`，别让简报里出现 `{"app":"com.tencent…` 这种预览
      return describeCard(text) ?? text
    }
    case 'at': {
      const name = firstText(data.userName, data.userId)
      return name ? `@${name}` : ''
    }
    case 'reply':
      return ''
    case 'xml':
    case 'json':
    case 'miniapp':
    case 'card':
    case 'redbag':
    case 'red_packet':
    case 'hongbao':
    case 'transfer': {
      const kind: keyof typeof CARD_LABELS = type === 'miniapp'
        ? 'miniapp'
        : type === 'transfer'
          ? 'transfer'
          : type === 'redbag' || type === 'red_packet' || type === 'hongbao'
            ? 'redpacket'
            : 'card'
      const payload = typeof data.data === 'string'
        ? data.data
        : data.data && typeof data.data === 'object'
          ? JSON.stringify(data.data)
          : ''
      const fromPayload = describeCard(payload, kind)
      if (fromPayload) {
        return fromPayload
      }
      // 段里没有原文、只有标题字段（`miniapp` 段常见）：照样给 `[QQ小程序] 标题`
      const title = cleanCardTitle(firstText(data.title, data.desc))
      return title ? `${CARD_LABELS[kind]} ${title}` : CARD_LABELS[kind]
    }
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
    const rendered = segments.map(renderSegment).join('')
    if (rendered.trim()) {
      return rendered
    }
    // 段都在、却一个字都提不出来：先看原始字段
    const raw = firstText(entry.raw_message, entry.title, entry.summary)
    if (raw) {
      return raw
    }
    // 空文本段基本只有一种来源：合并转发的节点映射把 xml / miniapp 这类卡片摊成了
    // `{ type: 'text', data: { text: '' } }`（正文本身会渲染成 `[红包] …`）。
    // 普通文本不可能一个字都没有，所以这里按卡片认，别让简报写 `[消息]`、正文写 `[红包]`。
    return segments.some(isEmptyTextSegment) ? CARD_LABELS.card : ''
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
