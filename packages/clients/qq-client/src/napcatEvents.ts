import type { MessageEvent, NapLink } from '@naplink/naplink'
import type { MsgEmojiLikeEvent } from './events.js'
import type { ConnectionLostEvent, ConnectionRestoredEvent, PokeEventMeta } from './interface.js'
import type { LoggerLike } from './deps.js'
import type { RecallEvent } from './message.js'
import { getQQClientDependencies } from './deps.js'
import { hydrateIncomingMedia } from './mediaHydration.js'
import { restoreMediaSegmentCodes, snapshotMediaSegmentCodes } from './mediaSegments.js'
import { normalizeMediaIds } from './napcatReceipt.js'

function getMessageConverter() {
  return getQQClientDependencies().messageConverter
}

/**
 * Dependencies the event bridge needs from the owning adapter.
 */
export interface NapCatEventBridgeDeps {
  client: NapLink
  logger: LoggerLike
  /** Emit a normalized event on the adapter's EventEmitter surface. */
  emit: (event: string, ...args: any[]) => void
  /** Refresh cached self info (uin/nickname) after (re)connect. */
  refreshSelfInfo: () => Promise<void> | void
}

/**
 * Wire NapLink client events to the adapter's normalized event surface.
 *
 * Extracted from NapCatAdapter so the adapter body stays focused on the
 * request/response API surface; the translation of raw NapCat notices into
 * NapGram's unified events lives here.
 */
/**
 * 戳一戳的动作原文。
 *
 * NapCat 把「拍了拍 / 抱了抱 / 摸了摸头」这些自定义文案塞在 `raw_info` 的 nor 串里
 * （`[{ type: 'nor', str: '拍了拍' }]`），也有的实现对 `poke_name` / `action` 直给。
 * 一个都拿不到就返回空串 —— 由 ForwardFeature 回退到默认动作，绝不在这里编造。
 */
function extractPokeMeta(data: any): PokeEventMeta | undefined {
  const rawInfo = Array.isArray(data?.raw_info) ? data.raw_info : []
  const fromRawInfo = rawInfo
    .map((item: any) => (typeof item?.str === 'string' ? item.str : typeof item?.text === 'string' ? item.text : ''))
    .join('')
    .trim()
  const action = String(data?.poke_name ?? data?.action ?? fromRawInfo ?? '').trim()
  const subType = String(data?.sub_type ?? '').trim()
  // 两个都空就不带第 4 个参数：保持老监听器的调用形状不变
  if (!action && !subType)
    return undefined
  return { subType, action }
}

export function setupNapCatEvents(deps: NapCatEventBridgeDeps): void {
  const { client, logger, emit, refreshSelfInfo } = deps

  client.on('connect', async () => {
    await refreshSelfInfo()
    emit('online')
  })

  client.on('disconnect', () => {
    emit('offline')
  })

  client.on('connection:lost', (data: any) => {
    const timestamp = typeof data?.timestamp === 'number' ? data.timestamp : Date.now()
    const attempts = typeof data?.attempts === 'number' ? data.attempts : undefined
    const explicitReason = typeof data?.reason === 'string' ? data.reason.trim() : ''
    const reason = explicitReason || (attempts ? `Reconnect attempts exceeded (${attempts})` : 'Connection lost')
    emit('connection:lost', {
      timestamp,
      reason,
      attempts,
      delayMs: typeof data?.delayMs === 'number' ? data.delayMs : undefined,
      code: typeof data?.code === 'number' ? data.code : undefined,
    } satisfies ConnectionLostEvent)
  })

  client.on('connection:restored', async (data: any) => {
    const timestamp = typeof data?.timestamp === 'number' ? data.timestamp : Date.now()
    const attempts = typeof data?.attempts === 'number' ? data.attempts : undefined
    await refreshSelfInfo()
    emit('connection:restored', { timestamp, attempts } satisfies ConnectionRestoredEvent)
  })

  client.on('message', async (data: MessageEvent) => {
    try {
      const messageConverter = getMessageConverter()
      // 语音/视频段里的 `file` 是唯一能让 `get_record` / `get_file` 重新找到消息元素的
      // 文件码，而水合（get_file）成功后会把 `url`/`file` 一起覆盖成 NapCat 容器内的路径。
      // 不先快照，语音和视频就永久降级成「[语音获取失败]」「[视频获取失败]」。
      const mediaCodes = snapshotMediaSegmentCodes(data.message)
      normalizeMediaIds(data.message)
      // 已有公网直链的段不再问 NapCat（get_file → downloadRichMedia 会卡几十秒），
      // 缺直链的段也最多等 8s：补全失败只 warn，绝不阻断消息本身。
      await hydrateIncomingMedia(client, data.message, logger)
      const restored = restoreMediaSegmentCodes(data.message, mediaCodes)
      if (restored.restored > 0 || restored.dropped > 0) {
        logger.debug(
          `[qq-media] kept ${restored.restored} NapCat file code(s), `
          + `dropped ${restored.dropped} unusable non-http media url(s)`,
        )
      }
      const unifiedMsg = messageConverter.fromNapCat(data)
      emit('message', unifiedMsg)
    }
    catch (err) {
      logger.error('Failed to handle message event:', err)
    }
  })

  client.on('notice.group_recall', (data: any) => {
    emit('recall', {
      messageId: String(data.message_id),
      chatId: String(data.group_id),
      chatType: 'group',
      operatorId: String(data.operator_id),
      timestamp: data.time * 1000,
    } as RecallEvent)
  })

  client.on('notice.friend_recall', (data: any) => {
    emit('recall', {
      messageId: String(data.message_id),
      chatId: String(data.user_id),
      chatType: 'private',
      operatorId: String(data.user_id),
      timestamp: data.time * 1000,
    } as RecallEvent)
  })

  // 可选第三参数补上 OneBot 原始字段：`sub_type` 区分主动/被邀请入群、主动退群/被踢，
  // `operator_id` 是操作者。没有这两项时**不追加参数**，老监听器的调用形状完全不变。
  const extractMemberMeta = (data: any) => {
    const subType = typeof data?.sub_type === 'string' && data.sub_type ? data.sub_type : undefined
    const operatorId = data?.operator_id !== undefined && data?.operator_id !== null && data.operator_id !== ''
      ? String(data.operator_id)
      : undefined
    if (!subType && !operatorId)
      return undefined
    return { subType, operatorId }
  }

  client.on('notice.group_increase', (data: any) => {
    const args: any[] = [String(data.group_id), {
      id: String(data.user_id),
      name: typeof data?.nickname === 'string' ? data.nickname : '',
    }]
    const meta = extractMemberMeta(data)
    if (meta)
      args.push(meta)
    emit('group.increase', ...args)
  })

  client.on('notice.group_decrease', (data: any) => {
    const args: any[] = [String(data.group_id), String(data.user_id)]
    const meta = extractMemberMeta(data)
    if (meta)
      args.push(meta)
    emit('group.decrease', ...args)
  })

  // QQ 群名变更：NapCat 上报 { notice_type: 'notify', sub_type: 'group_name', group_id, user_id, name_new }
  client.on('notice.notify.group_name', (data: any) => {
    emit('group.name', {
      groupId: String(data.group_id),
      name: String(data.name_new ?? data.group_name ?? data.name ?? ''),
      oldName: typeof data?.name_old === 'string'
        ? data.name_old
        : (typeof data?.old_name === 'string' ? data.old_name : ''),
      operatorId: data?.user_id !== undefined && data?.user_id !== null ? String(data.user_id) : undefined,
      timestamp: typeof data?.time === 'number' ? data.time * 1000 : Date.now(),
    })
  })

  // 群头像变更：NapCat ≤4.5.x 没有该事件，`set_group_portrait` 的变更不会上报。
  // 订阅先留好，上游一旦开始发 `notify.group_avatar` / `notify.group_portrait` 就自动生效。
  const emitGroupAvatar = (data: any) => {
    emit('group.avatar', {
      groupId: String(data.group_id),
      operatorId: data?.user_id !== undefined && data?.user_id !== null ? String(data.user_id) : undefined,
      timestamp: typeof data?.time === 'number' ? data.time * 1000 : Date.now(),
    })
  }
  client.on('notice.notify.group_avatar', emitGroupAvatar)
  client.on('notice.notify.group_portrait', emitGroupAvatar)

  client.on('notice.friend_add', (data: any) => {
    emit('friend.increase', {
      id: String(data.user_id),
      name: '',
    })
  })

  const emitFriendDecrease = (data: any) => {
    emit('friend.decrease', String(data.user_id))
  }
  client.on('notice.friend_decrease', emitFriendDecrease)
  client.on('notice.friend_delete', emitFriendDecrease)
  client.on('notice.friend_del', emitFriendDecrease)

  const emitInputStatus = (data: any) => {
    const chatType = data.group_id !== undefined && data.group_id !== null ? 'group' : 'private'
    const chatId = String(chatType === 'group' ? data.group_id : data.user_id)
    emit('input.status', {
      chatId,
      chatType,
      userId: String(data.user_id ?? data.sender_id ?? ''),
      typing: Boolean(data.status_text || data.status === 1 || data.typing === true || data.input_status === 1),
      raw: data,
    })
  }
  client.on('notice.notify.input_status', emitInputStatus)
  client.on('notice.input_status', emitInputStatus)

  client.on('notice.notify.poke', (data: any) => {
    const chatId = String(data.group_id || data.user_id)
    const operatorId = String(data.user_id)
    const targetId = String(data.target_id)
    const meta = extractPokeMeta(data)
    if (meta)
      emit('poke', chatId, operatorId, targetId, meta)
    else
      emit('poke', chatId, operatorId, targetId)
  })

  /**
   * NapCat 的加好友 / 加群申请走的是 `post_type: 'request'` + `request_type: 'friend'|'group'`
   * （Naplink 的 EventRouter 把它路由成 `request.friend` / `request.group`）。
   * 昵称 / 群名大多**不带**，所以只在真有的时候才补字段：
   * 老监听器收到的对象形状不变（既有断言是整对象相等），而 QQEventBridge 读的
   * `userName` 也能拿到真名字，不再一律 "Unknown"。
   */
  const pickRequestName = (data: any): string => {
    const raw = data?.nickname ?? data?.card ?? data?.user_name ?? data?.remark
    return typeof raw === 'string' ? raw.trim() : ''
  }

  client.on('request.friend', (data: any) => {
    const payload: any = {
      flag: data.flag,
      userId: String(data.user_id),
      comment: data.comment || '',
      timestamp: data.time * 1000,
    }
    const nickname = pickRequestName(data)
    if (nickname) {
      payload.nickname = nickname
      payload.userName = nickname
    }
    emit('request.friend', payload)
  })

  client.on('request.group', (data: any) => {
    const payload: any = {
      flag: data.flag,
      groupId: String(data.group_id),
      userId: String(data.user_id),
      subType: data.sub_type,
      comment: data.comment || '',
      timestamp: data.time * 1000,
    }
    const nickname = pickRequestName(data)
    if (nickname) {
      payload.nickname = nickname
      payload.userName = nickname
    }
    const groupName = typeof data?.group_name === 'string' ? data.group_name.trim() : ''
    if (groupName)
      payload.groupName = groupName
    emit('request.group', payload)
  })

  client.on('notice.notify.gray_tip', (data: any) => {
    emit('gray_tip', {
      groupId: String(data.group_id),
      content: data.content,
      busiId: String(data.busi_id),
      messageId: String(data.message_id),
      timestamp: Date.now(),
    })
  })

  client.on('notice.group_msg_emoji_like', (data: any) => {
    const groupId = String(data?.group_id ?? '')
    const userId = String(data?.user_id ?? '')
    const messageId = String(data?.message_id ?? '')
    const likes = Array.isArray(data?.likes)
      ? data.likes
          .map((l: any) => ({ emojiId: String(l?.emoji_id ?? ''), count: Number(l?.count ?? 1) }))
          .filter((l: any) => l.emojiId)
      : []
    if (!groupId || !messageId || likes.length === 0)
      return

    emit('emoji_like', {
      groupId,
      userId,
      messageId,
      likes,
      isAdd: data?.is_add !== false,
      timestamp: typeof data?.time === 'number' ? data.time * 1000 : Date.now(),
    } satisfies MsgEmojiLikeEvent)
  })
}
