import type { MessageContent } from '@napgram/message-kit'
import qface from '../../../../../domain/constants/qface.js'
import { getQqFaceChannelLink } from './qfaceChannel.js'

/** QQ 小黄脸名称表（id → `/惊讶`）。NapCat 没给 faceText 时用它兜底取名 */
const qfaceNames = qface as unknown as Record<number, string>

/**
 * 渲染 QQ 小黄脸。
 *
 * QQ 侧的名字自带斜杠（`/惊讶`），直接发出去在 TG 里像一条打坏的斜杠命令，
 * 所以统一套上方括号（对齐 Q2TG 的 `[/惊讶]` 观感）；命中 t.me/qq_face 频道映射时
 * 再附上表情包直链，TG 客户端会把裸 URL 识别成可点链接。
 * 发送层目前只接受字符串文本（RichHeaderBuilder 走纯文本 + 关闭预览），
 * 因此这里不产出 HTML/entity，保持纯文本形态。
 */
function renderQQFace(data: any): string {
  const rawId = data?.id
  const faceId = rawId === null || rawId === undefined || rawId === '' ? undefined : Number(rawId)
  const hasId = faceId !== undefined && Number.isFinite(faceId)

  const rawText = typeof data?.text === 'string' ? data.text.trim() : ''
  const name = rawText || (hasId ? qfaceNames[faceId as number] : undefined)

  if (!name)
    return hasId ? `[QQ表情${faceId}]` : '[表情]'

  // 已经是方括号形式就别再套一层
  const label = name.startsWith('[') && name.endsWith(']') ? name : `[${name}]`
  const link = hasId ? getQqFaceChannelLink(faceId as number) : undefined

  return link ? `${label} ${link}` : label
}

export function renderContent(content: MessageContent): string {
  switch (content.type) {
    case 'text':
      // NapCat sometimes encodes newlines as literal "\n"
      return (content.data.text || '').replace(/\\n/g, '\n')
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
      const name = (content.data.userName || '').trim() || content.data.userId
      return `@${name}`
    }
    case 'face':
      return renderQQFace(content.data)
    case 'reply':
      return `(回复 ${content.data.messageId}${content.data.text ? `:${content.data.text}` : ''})`
    case 'forward':
      return `[转发消息x${content.data.messages?.length ?? 0}]`
    case 'location':
      return `[位置:${content.data.title ?? ''} ${content.data.latitude},${content.data.longitude}${content.data.address ? ` ${content.data.address}` : ''}]`
    case 'dice':
      return `${content.data.emoji || '🎲'}${content.data.value ? ` ${content.data.value}` : ''}`
    default:
      return `[${content.type}]`
  }
}
