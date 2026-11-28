import type { MessageContent, UnifiedMessage } from '../types.js'
import { BaseConverter } from './BaseConverter.js'
import { InteractionSegmentConverter } from './segments/InteractionSegmentConverter.js'
import { JsonCardConverter } from './segments/JsonCardConverter.js'
import { MediaSegmentConverter } from './segments/MediaSegmentConverter.js'
import { TextSegmentConverter } from './segments/TextSegmentConverter.js'

export class NapCatConverter extends BaseConverter {
  private textConverter = new TextSegmentConverter()
  private mediaConverter = new MediaSegmentConverter()
  private interactionConverter = new InteractionSegmentConverter()
  private jsonCardConverter = new JsonCardConverter()

  /**
   * 从 NapCat 消息转换为统一格式
   */
  fromNapCat(napCatMsg: any): UnifiedMessage {
    this.logger.debug(`[Forward][QQ->TG] Converting from NapCat: ${napCatMsg.message_id}`)
    this.logger.debug(`Converting NapCat message segments:\n${JSON.stringify(napCatMsg.message, null, 2)}`)

    const content: MessageContent[] = []

    // 解析消息内容
    if (napCatMsg.message) {
      for (const segment of napCatMsg.message) {
        const converted = this.convertNapCatSegment(segment, napCatMsg)
        if (!converted)
          continue
        if (Array.isArray(converted)) {
          content.push(...converted)
        }
        else {
          content.push(converted)
        }
      }
    }

    // 提取发送者名称：优先使用群名片，如果为空则使用昵称
    const senderCard = napCatMsg.sender?.card?.trim()
    const senderNickname = napCatMsg.sender?.nickname?.trim()
    const senderName = (senderCard && senderCard.length > 0) ? senderCard : (senderNickname || 'Unknown')

    return {
      id: String(napCatMsg.message_id),
      platform: 'qq',
      sender: {
        id: String(napCatMsg.sender?.user_id || napCatMsg.user_id),
        name: senderName,
        avatar: napCatMsg.sender?.avatar,
      },
      chat: {
        id: String(napCatMsg.group_id || napCatMsg.user_id),
        type: napCatMsg.message_type === 'group' ? 'group' : 'private',
        name: napCatMsg.group_name,
      },
      content,
      timestamp: napCatMsg.time * 1000,
      metadata: {
        raw: napCatMsg,
        messageType: napCatMsg.message_type,
        subType: napCatMsg.sub_type,
      },
    }
  }

  private convertNapCatSegment(segment: any, rawMsg?: any): MessageContent | MessageContent[] | null {
    this.logger.debug(`Converting segment:\n${JSON.stringify(segment, null, 2)}`)
    const data: any = segment?.data || {}
    const type = (segment?.type || '') as string
    const rawMessage: string | undefined = rawMsg?.raw_message

    switch (type) {
      // Text types
      case 'text':
        return this.textConverter.convertText(data)

      case 'share':
        return this.textConverter.convertShare(data, rawMessage)

      case 'poke':
        return this.textConverter.convertPoke(data)

      case 'markdown':
        return this.textConverter.convertMarkdown(data, segment)

        // Media types
      case 'image': {
        // NapCat often reports a path inside *its own* container
        // (e.g. /app/.config/QQ/.../nt_data/Pic/...), which a separate bridge
        // container cannot read. The same CQ payload still carries a public
        // URL, so prefer it whenever the file value is a local path.
        const imageData: any = { ...data }
        if (typeof imageData.file === 'string' && imageData.file.startsWith('/') && typeof rawMessage === 'string') {
          const matched = rawMessage.match(/url=([^,\]]+)/)
          if (matched && /^https?:\/\//.test(matched[1])) {
            const realUrl = matched[1].replace(/&amp;/g, '&')
            imageData.url = realUrl
            imageData.file = realUrl
          }
        }
        return this.mediaConverter.convertImage(imageData)
      }

      case 'video':
        return this.mediaConverter.convertVideo(data, rawMessage)

      case 'record':
        return this.mediaConverter.convertAudio(data)

      case 'flash':
        return this.mediaConverter.convertFlash(data)

      case 'file':
        return this.mediaConverter.convertFile(data, rawMessage)

      case 'mface':
        return this.mediaConverter.convertSticker(data)

        // Interaction types
      case 'at':
        return this.interactionConverter.convertAt(data)

      case 'face':
        return this.interactionConverter.convertFace(data)

      case 'location':
        return this.interactionConverter.convertLocation(data)

      case 'dice':
        return this.interactionConverter.convertDice(data)

      case 'rps':
        return this.interactionConverter.convertRps(data)

      case 'reply':
        return this.interactionConverter.convertReply(data)

        // Complex types
      case 'json': {
        const converted = this.jsonCardConverter.convertJsonCard(data)
        if (converted) {
          return converted
        }
        const fallback = typeof data.data === 'string' ? data.data : JSON.stringify(segment.data)
        return {
          type: 'text',
          data: {
            text: this.truncateText(fallback),
          },
        }
      }

      case 'forward':
        // 合并转发：QQ 只发一个 ResID，这里保持同步、不碰网络。
        // 正文由转发的处理路径现取 —— TelegramSender.ensureForwardMessages() 拿到
        // `data.id` 后调 `get_forward_msg`，把结果填回 `data.messages`（UnifiedMessage[]）；
        // 拉不到时保持空数组，渲染层降级成 `[转发消息]`。
        return {
          type: 'forward',
          data: {
            id: data.id, // ResID for get_forward_msg
            messages: [], // 待 TelegramSender.ensureForwardMessages() 填充
          },
        }

      default: {
        // NapCat 的段类型枚举里还有 xml / miniapp / contact / music / node 等卡片，
        // 以前这里 return null 让整段静默消失——消息里只有这一段时，整条消息就空了。
        // 现在一律降级成占位文本：TG 侧「至少知道有这么条消息」，也不影响同消息里的其它段。
        // 注意不要打 `data.placeholder = true`：那个标记在发送侧表示「跳过这一段」。
        const placeholder = this.buildUnsupportedSegmentText(type, data)
        this.logger.debug({ type, data }, 'Unsupported NapCat segment type, using placeholder text')
        return {
          type: 'text',
          data: {
            text: placeholder,
          },
        }
      }
    }
  }

  /** 未支持段的占位文案：`[不支持的消息类型: xml]`，能取到卡片标题就附在后面。 */
  private buildUnsupportedSegmentText(type: string, data: any): string {
    const label = `不支持的消息类型: ${type || '未知'}`
    const title = this.extractUnsupportedSegmentTitle(type, data)
    return title ? `[${label}] ${title}` : `[${label}]`
  }

  /**
   * 卡片标题比裸占位有用得多：xml 段取 `<title>`（可能包 CDATA、带实体转义），
   * 其余段（miniapp / music 等）看 data.title。取不到就返回 undefined。
   */
  private extractUnsupportedSegmentTitle(type: string, data: any): string | undefined {
    const directTitle = typeof data?.title === 'string' ? data.title.trim() : ''
    if (directTitle) {
      return this.truncateText(directTitle, 60)
    }

    if (type !== 'xml' || typeof data?.data !== 'string') {
      return undefined
    }

    const matched = data.data.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    const rawTitle = matched?.[1]
    if (!rawTitle) {
      return undefined
    }

    const withoutCdata = rawTitle.replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '')
    const title = this.decodeXmlEntities(withoutCdata).trim()
    return title ? this.truncateText(title, 60) : undefined
  }

  /** 只处理标题里常见的几个实体，够用且不引依赖。`&amp;` 必须最后还原。 */
  private decodeXmlEntities(text: string): string {
    return text
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, '\'')
      .replace(/&amp;/g, '&')
  }

  private truncateText(text: string, maxLength = 500): string {
    if (!text)
      return ''
    if (text.length <= maxLength)
      return text
    return `${text.slice(0, maxLength - 3)}...`
  }
}
