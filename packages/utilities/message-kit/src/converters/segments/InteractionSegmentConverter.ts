import type { MessageContent } from '../../types.js'
import { qface } from '../../shared-runtime.js'

/**
 * 「@全体成员」在 NapCat 的 at 段里不是真实 UIN：`qq` 是字符串 `all`
 * （部分实现给 `-1`），并且 `name` 永远是 undefined。Q2TG 把它显示成 `@全体成员`，
 * 这里保持同一语义：`userId` 保留 `all` 当标记，`userName` 直接写中文字面量，
 * 这样所有读 `userName` 的下游（渲染、转发摘要、命令回显）都不必各判一次。
 */
export const AT_ALL_USER_ID = 'all'
export const AT_ALL_DISPLAY_NAME = '全体成员'

/**
 * 判断 at 段（或已转换的 `at` content.data）是不是 @全体成员。
 * 同时认 `isAll` 标记与原始 `qq` 字段，方便别处直接拿裸数据来判。
 */
export function isAtAllMention(data: any): boolean {
  if (!data)
    return false
  if (data.isAll === true)
    return true
  const raw = data.userId ?? data.qq
  if (raw === undefined || raw === null)
    return false
  const userId = String(raw).trim().toLowerCase()
  return userId === AT_ALL_USER_ID || userId === '-1'
}

/**
 * 交互类型消息段转换器（@、表情、骰子等）
 */
export class InteractionSegmentConverter {
  convertAt(data: any): MessageContent {
    if (isAtAllMention(data)) {
      return {
        type: 'at',
        data: {
          userId: AT_ALL_USER_ID,
          userName: AT_ALL_DISPLAY_NAME,
          isAll: true,
        },
      }
    }

    return {
      type: 'at',
      data: {
        userId: String(data?.qq ?? data?.userId ?? ''),
        userName: data?.name || '',
      },
    }
  }

  convertFace(data: any): MessageContent {
    const faceTextRaw = (data.raw?.faceText || '').toString()
    const isDiceFace = /骰/.test(faceTextRaw)
    const isRpsFace = /猜拳|石头|剪刀|[布✊✌✋]/.test(faceTextRaw)

    if (isDiceFace) {
      return {
        type: 'dice',
        data: {
          emoji: '🎲',
        },
      }
    }
    if (isRpsFace) {
      return {
        type: 'dice',
        data: {
          emoji: '✊✋✌️',
        },
      }
    }

    const faceId = Number(data.id)
    const faceText = typeof data.raw?.faceText === 'string'
      ? data.raw.faceText
      : (qface as Record<number, string>)[faceId]
    return {
      type: 'face',
      data: {
        id: faceId,
        text: faceText,
      },
    }
  }

  convertDice(data: any): MessageContent {
    return {
      type: 'dice',
      data: {
        emoji: '🎲',
        value: Number(data.result),
      },
    }
  }

  convertRps(data: any): MessageContent {
    return {
      type: 'dice',
      data: {
        emoji: '✊✋✌️',
        value: Number(data.result),
      },
    }
  }

  convertLocation(data: any): MessageContent {
    return {
      type: 'location',
      data: {
        latitude: Number(data.lat ?? data.latitude ?? 0),
        longitude: Number(data.lng ?? data.longitude ?? 0),
        title: data.title,
        address: data.address,
      },
    }
  }

  convertReply(data: any): MessageContent {
    return {
      type: 'reply',
      data: {
        messageId: String(data.id),
        senderId: '',
        senderName: '',
      },
    }
  }
}
