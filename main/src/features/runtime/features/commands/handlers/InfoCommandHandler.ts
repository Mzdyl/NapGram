import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap } from '../../../runtime-types.js'
import type { CommandContext } from './CommandContext.js'
import { md } from '@mtcute/markdown-parser'
import { telegramMessage } from '../../../../../shared/utils/index.js'
import { and, db, desc, eq, schema } from '../../../capabilities/db.js'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { findPairByTGWithChatType, formatQqChatTypeLabel } from '../utils/ForwardPairChatType.js'

const logger = getLogger('InfoCommandHandler')

/**
 * Info 命令处理器
 * 显示当前聊天的绑定信息和消息详情
 */
export class InfoCommandHandler {
  constructor(private readonly context: CommandContext) { }

  async execute(msg: UnifiedMessage, args: string[]): Promise<void> {
    // 只在 Telegram 端处理
    if (msg.platform !== 'telegram') {
      return
    }

    const chatId = msg.chat.id
    const threadId = this.context.extractThreadId(msg, args)

    // 查找绑定关系
    const forwardMap = this.context.instance.forwardPairs as ForwardMap
    const pair = await findPairByTGWithChatType(forwardMap, chatId, threadId, true)

    if (!pair) {
      await this.context.replyTG(chatId, '❌ 当前聊天未绑定任何 QQ 聊天', threadId)
      return
    }

    // 构建绑定信息 - 使用 mtcute 的 md 标签模板（Markdown格式）
    const qqRoomId = pair.qqRoomId.toString()
    const qqLabel = formatQqChatTypeLabel(pair.qqChatType)
    const tgChatId = pair.tgChatId.toString()
    const tgThreadId = pair.tgThreadId?.toString()

    // 转发模式
    const forwardMode = pair.forwardMode || env.FORWARD_MODE
    let modeText = ''
    switch (forwardMode) {
      case '00':
        modeText = '❌ 已暂停'
        break
      case '10':
        modeText = '⬆️ 仅 QQ → TG'
        break
      case '01':
        modeText = '⬇️ 仅 TG → QQ'
        break
      case '11':
        modeText = '✅ 双向正常'
        break
      // 兼容旧的非标准格式
      case 'off':
        modeText = '❌ 已暂停'
        break
      case 'qq_only':
        modeText = '⬆️ 仅 QQ → TG'
        break
      case 'tg_only':
        modeText = '⬇️ 仅 TG → QQ'
        break
      default:
        modeText = '✅ 双向正常'
    }

    // 使用 md 标签模板构建消息（Markdown格式）
    let info = md`**📊 绑定信息**

🔗 ${qqLabel}: \`${qqRoomId}\`
🔗 TG 聊天 ID: \`${tgChatId}\``

    if (tgThreadId) {
      info = md`${info}
🔗 TG 话题 ID: \`${tgThreadId}\``
    }

    info = md`${info}

📡 转发状态: ${modeText}`

    // 昵称模式
    if (pair.nicknameMode) {
      info = md`${info}
👤 昵称模式: \`${pair.nicknameMode}\``
    }

    // 如果有ignore规则
    if (pair.ignoreRegex) {
      info = md`${info}
🚫 忽略正则: \`${pair.ignoreRegex}\``
    }
    if (pair.ignoreSenders) {
      info = md`${info}
🚫 忽略发送者: \`${pair.ignoreSenders}\``
    }

    // 检查是否回复了某条消息
    const raw = (msg.metadata as any)?.raw
    const replyId = telegramMessage.getTelegramReplyMessageId(raw)
    if (replyId) {
      info = md`${info}

**📬 回复的消息信息**
消息 ID: \`${replyId.toString()}\``

      let msgRecord: any
      try {
        if (typeof db?.query?.message?.findFirst === 'function') {
          msgRecord = await db.query.message.findFirst({
            where: and(
              eq(schema.message.tgChatId, BigInt(chatId)),
              eq(schema.message.tgMsgId, BigInt(replyId)),
              eq(schema.message.instanceId, this.context.instance.id),
            ),
            orderBy: [desc(schema.message.id)],
          })
        }
      }
      catch (error) {
        logger.debug(error, `Failed to query replied message info for TG ${chatId}:${replyId}`)
      }

      if (msgRecord) {
        if (msgRecord.qqSenderId !== undefined && msgRecord.qqSenderId !== null) {
          info = md`${info}
👤 QQ 发送者: \`${String(msgRecord.qqSenderId)}\``
        }
        if (msgRecord.nick) {
          info = md`${info}
🏷️ 昵称: \`${String(msgRecord.nick)}\``
        }
        if (msgRecord.seq !== undefined && msgRecord.seq !== null) {
          info = md`${info}
🔢 seq: \`${String(msgRecord.seq)}\``
        }
        const realSeq = (msgRecord as any)?.realSeq
        if (realSeq !== undefined && realSeq !== null) {
          info = md`${info}
🔢 realSeq: \`${String(realSeq)}\``
        }
        const rawTime = Number(msgRecord.time)
        if (Number.isFinite(rawTime) && rawTime > 0) {
          const ms = rawTime > 1e12 ? rawTime : rawTime * 1000
          const timeStr = new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
          info = md`${info}
🕒 时间: \`${timeStr}\``
        }
      }
    }

    await this.context.replyTG(chatId, info, threadId)
    logger.debug(`Info command executed for TG ${chatId}, thread ${threadId}`)
  }
}
