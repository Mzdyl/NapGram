import type { Message } from '@mtcute/core'
import type { MessageContent, UnifiedMessage } from '@napgram/message-kit'
import type { Instance, IQQClient } from '../../../runtime-types.js'
import type { ReplyResolver } from '../services/ReplyResolver.js'
import type { MediaGroupHandler } from './MediaGroupHandler.js'
import { messageConverter } from '@napgram/message-kit'
import { getLogger } from '../../../capabilities/logging.js'
import { performanceMonitor } from '../../../capabilities/observability.js'
import { ForwardMapper } from '../services/MessageMapper.js'

const logger = getLogger('ForwardFeature')

/**
 * Handles Telegram->QQ message forwarding
 */
export class TelegramMessageHandler {
  constructor(
    private readonly qqClient: IQQClient,
    private readonly mediaGroupHandler: MediaGroupHandler,
    private readonly replyResolver: ReplyResolver,
    private readonly prepareMediaForQQ: (msg: UnifiedMessage) => Promise<void>,
    private readonly renderContent: (content: any) => string,
    private readonly getNicknameMode: (pair: any) => string,
    private readonly mapper = new ForwardMapper(renderContent),
    /**
     * 消息所属实例。贴纸这类 mtcute 媒体对象只能用**收到消息的那个实例**的 TG 客户端下载：
     * `messageConverter.setInstance()` 是跨实例共享的全局单例（最后初始化的实例赢），
     * 靠它下载别的实例的贴纸必然拿到 FILE_REFERENCE_EXPIRED（file reference 绑定账号）。
     */
    private readonly instance?: Instance,
  ) { }

  /** 传给 converter 的下载上下文：钉住当前实例，不让贴纸下载回落到全局单例。 */
  private get convertCtx() {
    return this.instance ? { instance: this.instance } : undefined
  }

  private getQqChatType(pair: any): 'private' | 'group' | 'channel' {
    return pair?.qqChatType === 'private' ? 'private' : pair?.qqChatType === 'channel' ? 'channel' : 'group'
  }

  private getReplyChatType(pair: any) {
    return this.getQqChatType(pair) === 'private' ? 1 : 2
  }

  private createQqMessage(base: UnifiedMessage, pair: any, content: any[]): UnifiedMessage {
    const qqChatType = this.getQqChatType(pair)
    const msg: UnifiedMessage = {
      ...base,
      platform: 'qq',
      chat: {
        ...(base.chat || {}),
        id: String(pair.qqRoomId),
        type: qqChatType,
      },
      content: content as any,
    }
    ;(msg as any).__napCatSegments = true
    return msg
  }

  private normalizeReceipt(result: any) {
    if (!result)
      return { success: false, messageId: '', error: 'empty result' }
    if (typeof result.success === 'boolean')
      return result
    return {
      success: true,
      messageId: String(result.message_id || result.messageId || result.id || ''),
      timestamp: Date.now(),
    }
  }

  private async sendForwardSegments(pair: any, node: any, fallbackMsg: UnifiedMessage) {
    const qqRoomId = String(pair.qqRoomId)
    if (this.getQqChatType(pair) === 'group') {
      return this.qqClient.sendGroupForwardMsg(qqRoomId, [node])
    }

    const sendPrivateForwardMessage = (this.qqClient as any).sendPrivateForwardMessage
    if (typeof sendPrivateForwardMessage === 'function') {
      const result = await sendPrivateForwardMessage.call(this.qqClient, {
        user_id: qqRoomId,
        messages: [node],
      })
      return this.normalizeReceipt(result)
    }

    return this.qqClient.sendMessage(qqRoomId, fallbackMsg)
  }

  /** R7: 统一拼昵称标签，带上「转发自 X」（来源由 converter 写进 metadata.forwardedFrom）。 */
  private senderLabel(msg: UnifiedMessage): string {
    const forwardedFrom = (msg.metadata?.forwardedFrom ?? (msg as any).senderLabel) as string | undefined
    return forwardedFrom ? `${msg.sender.name} 转发自 ${forwardedFrom}` : msg.sender.name
  }

  /** 提示语（「发来一个视频/文件」）。失败不影响主流程。 */
  private async sendHint(pair: any, unified: UnifiedMessage, actionText: string): Promise<void> {
    try {
      const hintMsg: UnifiedMessage = {
        id: `${unified.id}_hint`,
        platform: 'qq',
        sender: unified.sender,
        chat: { id: String(pair.qqRoomId), type: this.getQqChatType(pair) },
        content: [{ type: 'text', data: { text: `${this.senderLabel(unified)}：\n${actionText}` } }],
        timestamp: Date.now(),
      }
      await this.qqClient.sendMessage(String(pair.qqRoomId), hintMsg)
    }
    catch (e) {
      logger.warn('Failed to send hint message:', e)
    }
  }

  /** 把整条消息塞进一个合并转发节点（R2 的 video 回退、R3 的上传失败回退共用）。 */
  private async sendMergedForward(pair: any, unified: UnifiedMessage, replySegment: any[]) {
    const showTGToQQNickname = this.getNicknameMode(pair)[1] === '1'
    const mediaSegments = [
      ...replySegment.map(r => ({ type: r.type, data: r.data })),
      ...(await messageConverter.toNapCat(unified, this.convertCtx)),
    ]
    const node = {
      type: 'node',
      data: {
        name: showTGToQQNickname ? unified.sender.name : 'Anonymous',
        uin: this.qqClient.uin,
        content: mediaSegments,
      },
    }
    const fallbackMsg = this.createQqMessage(unified, pair, mediaSegments)
    return this.sendForwardSegments(pair, node, fallbackMsg)
  }

  /**
   * R12: 带 prompt 的合并转发。
   * prompt / summary / source 是 NapCat `send_*_forward_msg` 的**顶层**参数
   * （napcat-4.5.20: `handleSendMsg` → `handleForwardedNodesPacket(peer, messages, payload.source,
   * payload.news, payload.summary, payload.prompt)`），NapCatAdapter 的
   * `sendGroupForwardMsg` 只透传 messages，所以这里优先走 raw callApi。
   * 拿不到 raw 通道时退回普通合并转发：卡片还在，只是 prompt 变成默认的 `[聊天记录]`。
   */
  private async sendSpoilerForward(pair: any, nodes: any[], meta: Record<string, string>): Promise<any | null> {
    const qqRoomId = String(pair.qqRoomId)
    const isPrivate = this.getQqChatType(pair) === 'private'
    const params = isPrivate
      ? { user_id: qqRoomId, messages: nodes, ...meta }
      : { group_id: qqRoomId, messages: nodes, ...meta }

    const callApi = (this.qqClient as any).callApi
    if (typeof callApi === 'function') {
      try {
        return await callApi.call(
          this.qqClient,
          isPrivate ? 'send_private_forward_msg' : 'send_group_forward_msg',
          params,
        )
      }
      catch (e) {
        logger.warn('[Forward][TG->QQ] spoiler card via callApi failed, retrying the plain forward path:', e)
      }
    }

    const sendPrivateForwardMessage = (this.qqClient as any).sendPrivateForwardMessage
    if (isPrivate) {
      if (typeof sendPrivateForwardMessage === 'function')
        return sendPrivateForwardMessage.call(this.qqClient, params)
      return null
    }

    return this.qqClient.sendGroupForwardMsg(qqRoomId, nodes)
  }

  /**
   * R12: TG 遮罩图 → QQ「闪照」。
   * NapCat 4.5.20 没有出站闪照：OB11 的 image 只认 file/url/path/name/summary/sub_type，
   * `type:'flash'` 被静默忽略并降级成普通图片（图还在，遮罩没了）。所以照 Q2TG 的做法
   * （research/q2tg/main/src/client/NapCatClient/entity.ts:10-30）用合并转发 + prompt
   * `[Spoiler 图片]` 模拟：QQ 端把它渲染成一张「点击查看」的卡片。
   * 失败一律退回直发普通图片 —— 宁可丢遮罩，不能丢图。
   */
  private async sendSpoilerCard(
    pair: any,
    unified: UnifiedMessage,
    spoilerImages: MessageContent[],
    tgId: string | number = '',
  ): Promise<any> {
    const qqRoomId = String(pair.qqRoomId)
    const name = this.getNicknameMode(pair)[1] === '1' ? unified.sender.name : 'Anonymous'
    let segments: any[] = []
    let card: any = { success: false, messageId: '', error: 'spoiler card not attempted' }

    try {
      segments = await messageConverter.toNapCat({ ...unified, content: spoilerImages } as UnifiedMessage, this.convertCtx)
      const nodes = [{
        type: 'node',
        data: {
          name,
          uin: this.qqClient.uin,
          content: segments,
        },
      }]
      // 措辞照 Q2TG：prompt 是卡片首行，summary 是副标题，source 是「来源」。
      card = this.normalizeReceipt(await this.sendSpoilerForward(pair, nodes, {
        prompt: '[Spoiler 图片]',
        summary: '点击查看闪照',
        source: `${name}:`,
      }))
      if (card?.success !== false)
        return card
      logger.warn(
        `[Forward][TG->QQ] spoiler card rejected (${card?.error ?? 'unknown'}), falling back to a plain image: tg=${tgId}`,
      )
    }
    catch (e) {
      logger.warn(`[Forward][TG->QQ] spoiler card failed, falling back to a plain image: tg=${tgId}`, e)
    }

    if (segments.length === 0)
      return card

    try {
      return await this.qqClient.sendMessage(qqRoomId, this.createQqMessage(unified, pair, segments))
    }
    catch (e) {
      logger.warn(`[Forward][TG->QQ] spoiler image fallback failed: tg=${tgId}`, e)
      return { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
    }
  }

  /** R3: 上传一个文件到 QQ（群文件 / 好友文件）。返回 false 表示应退回合并转发。 */
  private async uploadFileToQQ(pair: any, content: MessageContent): Promise<boolean> {
    const qqRoomId = String(pair.qqRoomId)
    const name = content?.data?.filename || 'file'
    const src = content?.data?.file || content?.data?.url
    if (typeof src !== 'string' || !src) {
      logger.warn(`[Forward][TG->QQ] file upload skipped, no usable source: ${name}`)
      return false
    }

    const isPrivate = this.getQqChatType(pair) === 'private'
    const upload = isPrivate ? this.qqClient.uploadPrivateFile : this.qqClient.uploadGroupFile
    if (typeof upload !== 'function') {
      logger.warn(`[Forward][TG->QQ] ${isPrivate ? 'uploadPrivateFile' : 'uploadGroupFile'} unavailable, fallback to merged forward: ${name}`)
      return false
    }

    try {
      // MediaPreparer 产出的 file 是本服务 WEB_ENDPOINT 的绝对 URL，
      // 交给 NapCat 自己下载（与图片同一条通路，不依赖共享卷）。
      await upload.call(this.qqClient, qqRoomId, src, name)
      logger.info(`[Forward][TG->QQ] file uploaded to QQ ${qqRoomId}: ${name}`)
      return true
    }
    catch (e) {
      logger.warn(e, `[Forward][TG->QQ] file upload failed, fallback to merged forward: ${name}`)
      return false
    }
  }

  /** 失败降级：至少回一条文本，绝不静默丢弃整条消息。 */
  private async sendFailureHint(pair: any, unified: UnifiedMessage, text: string): Promise<void> {
    try {
      const segments = [{ type: 'text', data: { text } }]
      await this.qqClient.sendMessage(String(pair.qqRoomId), this.createQqMessage(unified, pair, segments))
    }
    catch (e) {
      logger.warn(`[Forward][TG->QQ] failed to send failure hint "${text}"`, e)
    }
  }

  async handleTGMessage(tgMsg: Message, pair: any, preUnified?: UnifiedMessage): Promise<void> {
    const startTime = Date.now()
    try {
      // Check if this is a Media Group message
      const isMediaGroup = await this.mediaGroupHandler.handleMediaGroup(tgMsg, pair)
      if (isMediaGroup) {
        // Message is buffered, skip normal processing
        return
      }

      const unified = preUnified ?? messageConverter.fromTelegram(tgMsg as any)
      await this.prepareMediaForQQ(unified)

      // 如果是回复，尝试找到对应的 QQ 消息 ID，构造 QQ 的 reply 段
      const qqReply = await this.replyResolver.resolveTGReply(
        tgMsg as any,
        pair.instanceId,
        BigInt(pair.tgChatId),
      )

      const replySegment = qqReply
        ? [{
            type: 'reply' as const,
            data: {
              id: String(qqReply.seq),
              seq: qqReply.seq,
              rand: qqReply.rand !== undefined ? String(qqReply.rand) : undefined,
              pktnum: qqReply.pktnum,
              time: qqReply.time,
              senderUin: qqReply.senderUin,
              peer: {
                chatType: qqReply.qqChatType === 'private' ? 1 : this.getReplyChatType(pair),
                peerUid: String(qqReply.qqRoomId),
              },
            },
          }]
        : []

      // CRITICAL: Remove TG reply segments (contain TG message IDs like 637)
      // We'll add our own QQ reply segment with QQ message ID instead
      unified.content = unified.content.filter(c => c.type !== 'at' && c.type !== 'reply')

      // Strip explicit @mention from the beginning of the text if present
      const firstTextIndex = unified.content.findIndex(c => c.type === 'text')
      if (firstTextIndex !== -1) {
        const textData = unified.content[firstTextIndex].data as any
        if (textData.text) {
          const originalText = textData.text
          // Remove @username or @userid at the start, allowing for whitespace
          textData.text = textData.text.replace(/^\s*@\S+\s*/, '')
          if (originalText !== textData.text) {
            logger.debug(`Stripped mention from text: "${originalText}" -> "${textData.text}"`)
          }
        }
      }

      // R12: TG 遮罩图片先单独发成「闪照」卡片，其余内容照旧走下面的直发路径。
      let receipt
      let handledBySpoilerCard = false
      const spoilerImages = unified.content.filter(
        c => String(c.type) === 'image' && c.data?.isSpoiler === true,
      )
      if (spoilerImages.length > 0) {
        receipt = await this.sendSpoilerCard(pair, unified, spoilerImages, tgMsg.id)
        const remaining = unified.content.filter(c => !spoilerImages.includes(c))
        if (remaining.length === 0) {
          // 纯图片消息：卡片已经是全部内容，不再重复直发一次普通图。
          handledBySpoilerCard = true
        }
        else {
          // 混合消息（文本 / 普通图 / 视频 / 文件 …）：遮罩图已经进卡片，
          // 剩下的内容继续走原路径 —— 普通媒体保留内联预览，遮罩图也不会漏成普通图片。
          logger.debug(`[Forward][TG->QQ] spoiler card sent separately, ${remaining.length} segment(s) continue on the direct path`)
          unified.content = remaining
        }
      }

      // R2: video 不再走合并转发 —— Q2TG 把 video 当「不可链式」元素单独发一条，
      // QQ 端可内联播放；NapGram 的相册路径（MediaGroupHandler.ts:99-101）也早就在
      // 非 node 场景发 video 段，所以这是既有能力而不是新路径。
      // 仍然进合并转发的只剩 file（NapCat 的 send_*_msg 没有可靠的 file 元素承载），
      // 而 file 现在优先走上传 API（R3），合并转发只是它的回退。
      // 用 String(c.type) 比较：animation 是 message-kit 新增的内容类型，
      // 这里不 import 任何可能还不存在的类型。
      const hasMedia = unified.content.some(c => ['file'].includes(String(c.type)))
      const hasSplitMedia = unified.content.some(c =>
        ['audio', 'image', 'animation', 'video'].includes(String(c.type)),
      )
      const nicknameMode = this.getNicknameMode(pair)
      const showTGToQQNickname = nicknameMode[1] === '1'

      if (handledBySpoilerCard) {
        // R12: 纯遮罩图消息，卡片已经承载了全部内容（receipt 就是卡片回执）。
      }
      else if (hasMedia) {
        // R3: 文件优先走 QQ 群文件 / 好友文件上传（可预览、可下载、长期留在文件列表），
        // 只有上传失败的文件才退回合并转发。Q2TG 的做法见 ForwardService.ts:880-910。
        const fileContents = unified.content.filter(c => ['file'].includes(String(c.type)))
        const notUploaded: MessageContent[] = []
        for (const file of fileContents) {
          const uploaded = await this.uploadFileToQQ(pair, file)
          if (!uploaded)
            notUploaded.push(file)
        }
        // 同一条消息里若还夹着图片/视频等其它媒体，上传成功后也还得把它们发出去，
        // 这种情况统一走合并转发（老行为），避免「只发了说明文本、媒体消失」。
        const otherMediaPresent = unified.content.some(c =>
          ['audio', 'image', 'animation', 'video'].includes(String(c.type)),
        )

        if (notUploaded.length === 0 && !otherMediaPresent) {
          // 全部上传成功：聊天气泡里补一条文本说明（对齐 Q2TG 的「文件：名 / 大小」），
          // 同时给这条消息映射一个 message_id。
          const summary = fileContents.map((c) => {
            const name = c.data?.filename || 'file'
            const size = typeof c.data?.size === 'number' ? ` (${c.data.size} B)` : ''
            return `文件：${name}${size}`
          }).join('\n')
          const label = showTGToQQNickname ? `${this.senderLabel(unified)}：\n` : ''
          const segments = [
            ...replySegment.map(r => ({ type: r.type, data: r.data })),
            { type: 'text', data: { text: `${label}${summary}` } },
          ]
          receipt = await this.qqClient.sendMessage(
            String(pair.qqRoomId),
            this.createQqMessage(unified, pair, segments),
          )
        }
        else {
          // 有文件上传失败（或还夹着其它媒体）：把「没上传成功的文件 + 所有非文件内容」
          // 塞进一个转发节点，保证不丢（这就是原来的行为，只是不再是默认路径）。
          logger.warn(
            `[Forward][TG->QQ] ${notUploaded.length}/${fileContents.length} file(s) not uploaded (otherMedia=${otherMediaPresent}), fallback to merged forward: tg=${tgMsg.id}`,
          )
          if (showTGToQQNickname)
            await this.sendHint(pair, unified, '发来一个文件')

          const forwardUnified: UnifiedMessage = {
            ...unified,
            content: unified.content.filter(c => !fileContents.includes(c) || notUploaded.includes(c)),
          }
          try {
            receipt = await this.sendMergedForward(pair, forwardUnified, replySegment)
          }
          catch (e) {
            logger.warn('[Forward][TG->QQ] merged-forward fallback for file failed:', e)
            receipt = { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
          }

          // 连回退的合并转发都失败：文件真的没送到，回一条文本而不是静默丢弃。
          if (receipt && receipt.success === false) {
            const hintText = notUploaded
              .map(c => `[文件发送失败: ${c.data?.filename || 'file'}]`)
              .join('\n')
            await this.sendFailureHint(pair, unified, hintText)
          }
        }
      }
      else if (hasSplitMedia) {
        // 语音、图片、动图、视频消息特殊处理：分两次调用 API 发送
        let actionText = ''
        if (showTGToQQNickname) {
          if (unified.content.some(c => ['image', 'animation'].includes(String(c.type))))
            actionText = '发来一张图片'
          else if (unified.content.some(c => String(c.type) === 'audio'))
            actionText = '发来一条语音'
          else if (unified.content.some(c => String(c.type) === 'video'))
            actionText = '发来一个视频'
        }

        const headerText = showTGToQQNickname
          ? (actionText ? `${this.senderLabel(unified)}：\n${actionText}` : `${this.senderLabel(unified)}：\n`)
          : ''
        const splitMediaTypes = ['audio', 'image', 'animation', 'video']
        const textSegments = unified.content.filter(c =>
          !splitMediaTypes.includes(String(c.type))
          && !(c.type === 'text' && !c.data.text),
        )

        const hasContentToSend = headerText || textSegments.length > 0 || replySegment.length > 0

        if (hasContentToSend) {
          // Convert text segments to NapCat format first
          const textNapCatSegments = await messageConverter.toNapCat({
            ...unified,
            content: textSegments,
          }, this.convertCtx)

          // Build final segments with reply
          const headerSegments = [
            ...replySegment.map(r => ({ type: r.type, data: r.data })),
            { type: 'text', data: { text: headerText } },
            ...textNapCatSegments,
          ]

          const headerMsg = this.createQqMessage(unified, pair, headerSegments)

          // 发送 Header
          await this.qqClient.sendMessage(String(pair.qqRoomId), headerMsg)
        }

        // 2. 发送媒体 (Audio, Image, Animation, Video)
        const mediaSegments = unified.content.filter(c =>
          ['audio', 'image', 'animation', 'video'].includes(String(c.type)),
        )
        const mediaMsg: UnifiedMessage = {
          ...unified,
          chat: { ...unified.chat, id: String(pair.qqRoomId), type: this.getQqChatType(pair) },
          content: mediaSegments,
        }

        receipt = await this.qqClient.sendMessage(String(pair.qqRoomId), mediaMsg)

        // R2: 内联 video 被 QQ 拒（超大小/超时长/上传超时）时，退回原来的合并转发，
        // 宁可变成聊天记录也不丢消息；连转发都失败才回 `[视频发送失败]`。
        if (unified.content.some(c => String(c.type) === 'video') && receipt && receipt.success === false) {
          logger.warn(
            `[Forward][TG->QQ] inline video rejected (${receipt.error ?? 'unknown'}), falling back to merged forward: tg=${tgMsg.id}`,
          )
          try {
            receipt = await this.sendMergedForward(pair, unified, replySegment)
          }
          catch (e) {
            logger.warn('[Forward][TG->QQ] merged-forward fallback for video failed:', e)
            receipt = { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
          }
          if (receipt && receipt.success === false)
            await this.sendFailureHint(pair, unified, '[视频发送失败]')
        }
      }
      else {
        // 普通文本消息，保持原样
        const headerText = showTGToQQNickname ? `${this.senderLabel(unified)}:\n` : ''
        // Convert to NapCat segments first, then add reply
        const baseSegments = await messageConverter.toNapCat(unified, this.convertCtx)

        logger.debug('[Debug] replySegment before map:', JSON.stringify(replySegment, null, 2))

        const segments = [
          ...replySegment.map(r => ({ type: r.type, data: r.data })),
          { type: 'text', data: { text: headerText } },
          ...baseSegments,
        ]

        const qqMsg = this.createQqMessage(unified, pair, segments)
        receipt = await this.qqClient.sendMessage(String(pair.qqRoomId), qqMsg)

        // R2 兜底：视频若因内容组合落到这里（例如同时带 file 之外的边界情况），
        // 内联失败同样回退合并转发，不让整条消息消失。
        if (unified.content.some(c => String(c.type) === 'video') && receipt && receipt.success === false) {
          logger.warn(
            `[Forward][TG->QQ] inline video rejected (${receipt.error ?? 'unknown'}), falling back to merged forward: tg=${tgMsg.id}`,
          )
          try {
            receipt = await this.sendMergedForward(pair, unified, replySegment)
          }
          catch (e) {
            logger.warn('[Forward][TG->QQ] merged-forward fallback for video failed:', e)
            receipt = { success: false, messageId: '', error: (e as any)?.message ?? String(e) }
          }
          if (receipt && receipt.success === false)
            await this.sendFailureHint(pair, unified, '[视频发送失败]')
        }
      }

      if (receipt.success) {
        const msgId = receipt.messageId || (receipt as any).data?.message_id || (receipt as any).id
        logger.info(`[Forward][TG->QQ] message ${tgMsg.id} -> QQ ${pair.qqRoomId} (seq: ${msgId})`)
        // 📊 记录成功 - 计算处理延迟
        const latency = Date.now() - startTime
        performanceMonitor.recordMessage(latency)

        await this.mapper.saveTgToQqMapping(unified, tgMsg, receipt, pair)
      }
      else if (receipt.error) {
        logger.warn(`TG message ${tgMsg.id} forwarded to QQ ${pair.qqRoomId} failed: ${receipt.error}`)
      }
    }
    catch (error) {
      // 📊 记录错误
      performanceMonitor.recordError()
      logger.error('Failed to forward TG message:', error)
    }
  }
}
