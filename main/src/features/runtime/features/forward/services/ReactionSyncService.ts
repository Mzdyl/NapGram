import type { ForwardMap, Instance, IQQClient, Telegram } from '../../../runtime-types.js'
import type { ForwardMapper } from './MessageMapper.js'
import flags from '../../../../../domain/constants/flags.js'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { findPairByQQWithChatType, findPairByTGWithChatType } from '../../commands/utils/ForwardPairChatType.js'
import { resolveSelfQqUin } from '../senders/TelegramSender.js'
import { normalizeTgEmoji, qqEmojiIdToTgEmoji, tgEmojiToQqEmojiId } from './EmojiReactionMap.js'
import { isPairInactive } from './PairLifecycleService.js'

const logger = getLogger('ReactionSync')

const TG2QQ_DEDUP_TTL_MS = 5_000
const ECHO_SUPPRESSION_TTL_MS = 15_000
const MAX_TTL_MAP_ENTRIES = 500

export interface TgReactionEvent {
  chatId: bigint | number | string
  messageId: number
  actorId?: bigint | number | string
  added: string[]
  removed: string[]
}

export interface QqEmojiLikeItem {
  emojiId: string | number
  count: number
}

export interface QqEmojiLikeEvent {
  groupId: string | number
  messageId: string | number
  userId?: string | number
  isAdd: boolean
  likes: QqEmojiLikeItem[]
}

export interface ReactionSyncServiceDeps {
  instance: Instance
  forwardMap: ForwardMap
  qqClient: IQQClient
  tgBot: Telegram
  messageMapper: ForwardMapper
  now?: () => number
}

export class ReactionSyncService {
  private readonly instance: Instance
  private readonly forwardMap: ForwardMap
  private readonly qqClient: IQQClient
  private readonly tgBot: Telegram
  private readonly messageMapper: ForwardMapper
  private readonly now: () => number

  private started = false
  private tgBotAttached = false
  private qqAttached = false
  private attachedUserBot?: any

  private readonly tg2qqDedup = new Map<string, number>()
  private readonly echoKeys = new Map<string, number>()

  constructor(deps: ReactionSyncServiceDeps) {
    this.instance = deps.instance
    this.forwardMap = deps.forwardMap
    this.qqClient = deps.qqClient
    this.tgBot = deps.tgBot
    this.messageMapper = deps.messageMapper
    this.now = deps.now ?? (() => Date.now())
  }

  start(): void {
    if (this.started) {
      this.rebindUserBot()
      return
    }
    this.started = true

    if (typeof (this.tgBot as any)?.addReactionEventHandler === 'function') {
      try {
        ;(this.tgBot as any).addReactionEventHandler(this.handleTgReaction)
        this.tgBotAttached = true
      }
      catch (error) {
        logger.debug({ error }, '[ReactionSync] failed to attach tgBot reaction handler')
      }
    }

    this.rebindUserBot()

    if (typeof (this.qqClient as any)?.on === 'function') {
      try {
        ;(this.qqClient as any).on('emoji_like', this.handleQqEmojiLike)
        this.qqAttached = true
      }
      catch (error) {
        logger.debug({ error }, '[ReactionSync] failed to attach QQ emoji_like listener')
      }
    }
  }

  rebindUserBot(): void {
    const userBot = (this.instance as any)?.tgUserBot
    if (userBot === this.attachedUserBot)
      return

    if (this.attachedUserBot) {
      try {
        this.attachedUserBot.removeReactionEventHandler?.(this.handleTgReaction)
      }
      catch (error) {
        logger.debug({ error }, '[ReactionSync] failed to detach previous tgUserBot reaction handler')
      }
      this.attachedUserBot = undefined
    }

    if (userBot && userBot !== this.tgBot && typeof userBot.addReactionEventHandler === 'function') {
      try {
        userBot.addReactionEventHandler(this.handleTgReaction)
        this.attachedUserBot = userBot
      }
      catch (error) {
        logger.debug({ error }, '[ReactionSync] failed to attach tgUserBot reaction handler')
      }
    }
  }

  destroy(): void {
    if (this.tgBotAttached) {
      try {
        ;(this.tgBot as any)?.removeReactionEventHandler?.(this.handleTgReaction)
      }
      catch (error) {
        logger.debug({ error }, '[ReactionSync] failed to detach tgBot reaction handler')
      }
      this.tgBotAttached = false
    }

    if (this.attachedUserBot) {
      try {
        this.attachedUserBot.removeReactionEventHandler?.(this.handleTgReaction)
      }
      catch (error) {
        logger.debug({ error }, '[ReactionSync] failed to detach tgUserBot reaction handler')
      }
      this.attachedUserBot = undefined
    }

    if (this.qqAttached) {
      try {
        ;(this.qqClient as any)?.off?.('emoji_like', this.handleQqEmojiLike)
      }
      catch (error) {
        logger.debug({ error }, '[ReactionSync] failed to detach QQ emoji_like listener')
      }
      this.qqAttached = false
    }

    this.tg2qqDedup.clear()
    this.echoKeys.clear()
    this.started = false
  }

  private setTtlKey(store: Map<string, number>, key: string, ttlMs: number): void {
    const current = this.now()
    if (store.size >= MAX_TTL_MAP_ENTRIES) {
      for (const [entryKey, expiresAt] of store) {
        if (expiresAt <= current)
          store.delete(entryKey)
      }
      while (store.size >= MAX_TTL_MAP_ENTRIES) {
        const oldest = store.keys().next()
        if (oldest.done)
          break
        store.delete(oldest.value)
      }
    }
    store.set(key, current + ttlMs)
  }

  private hasTtlKey(store: Map<string, number>, key: string): boolean {
    const expiresAt = store.get(key)
    if (expiresAt === undefined)
      return false
    if (expiresAt <= this.now()) {
      store.delete(key)
      return false
    }
    return true
  }

  private getForwardMode(pair: any): string {
    return String(pair?.forwardMode || (env as any)?.FORWARD_MODE || '11')
  }

  readonly handleTgReaction = async (event: TgReactionEvent): Promise<void> => {
    try {
      if (!event)
        return

      const botId = (this.tgBot as any)?.me?.id
      if (event.actorId !== undefined && event.actorId !== null && botId !== undefined && botId !== null) {
        if (String(event.actorId) === String(botId))
          return
      }

      let tgChatId: bigint
      try {
        tgChatId = BigInt(event.chatId)
      }
      catch {
        return
      }

      const hasChatBinding = typeof (this.forwardMap as any)?.getAll === 'function'
        ? (this.forwardMap as any).getAll().some((p: any) => p && String(p.tgChatId) === String(tgChatId))
        : typeof (this.forwardMap as any)?.findByTG === 'function'
          ? Boolean(this.forwardMap.findByTG(tgChatId, undefined, true))
          : true
      if (!hasChatBinding)
        return

      const messageId = Number(event.messageId)
      if (!Number.isFinite(messageId) || messageId <= 0)
        return

      const source = await this.messageMapper.findQqSource(
        this.instance.id,
        tgChatId,
        BigInt(Math.trunc(messageId)),
      )
      if (!source?.seq)
        return

      let pair: any
      if (source.qqRoomId !== undefined && source.qqRoomId !== null) {
        const qqChatType = source.qqChatType === 'private'
          ? 'private'
          : source.qqChatType === 'channel'
            ? 'channel'
            : 'group'
        pair = await findPairByQQWithChatType(
          this.forwardMap,
          this.instance.id,
          source.qqRoomId,
          qqChatType,
        )
      }
      else {
        pair = await findPairByTGWithChatType(this.forwardMap, tgChatId, undefined, true)
      }
      if (!pair || isPairInactive(pair))
        return

      const mergedFlags = Number((pair as any)?.flags ?? 0) | Number((this.instance as any)?.flags ?? 0)
      if ((mergedFlags & (flags.DISABLE_FORWARD | flags.DISABLE_TG2Q)) !== 0)
        return

      if (this.getForwardMode(pair)[1] === '0')
        return

      if (pair.qqChatType !== 'group')
        return

      const added = Array.isArray(event.added) ? event.added : []
      const removed = Array.isArray(event.removed) ? event.removed : []
      const changes: Array<{ emoji: string, isAdd: boolean }> = [
        ...added.map(emoji => ({ emoji, isAdd: true })),
        ...removed.map(emoji => ({ emoji, isAdd: false })),
      ]

      for (const { emoji, isAdd } of changes) {
        const cleanEmoji = normalizeTgEmoji(emoji)
        if (!cleanEmoji)
          continue

        const dedupKey = `tg2qq:${String(event.chatId)}:${Math.trunc(messageId)}:${cleanEmoji}:${isAdd}`
        if (this.hasTtlKey(this.tg2qqDedup, dedupKey))
          continue
        this.setTtlKey(this.tg2qqDedup, dedupKey, TG2QQ_DEDUP_TTL_MS)

        const qqEmojiId = tgEmojiToQqEmojiId(cleanEmoji)
        if (!qqEmojiId)
          continue

        const echoKey = `qq:${source.seq}:${qqEmojiId}:${isAdd}`
        this.setTtlKey(this.echoKeys, echoKey, ECHO_SUPPRESSION_TTL_MS)

        try {
          await (this.qqClient as any).setMsgEmojiLike?.(String(source.seq), qqEmojiId, isAdd)
        }
        catch (error) {
          logger.debug(
            { error, seq: source.seq, qqEmojiId, isAdd },
            '[ReactionSync][TG->QQ] setMsgEmojiLike failed',
          )
        }
      }
    }
    catch (error) {
      logger.debug({ error }, '[ReactionSync][TG->QQ] failed to process TG reaction')
    }
  }

  readonly handleQqEmojiLike = async (event: QqEmojiLikeEvent): Promise<void> => {
    try {
      if (!event || !Array.isArray(event.likes) || event.likes.length === 0)
        return

      const groupId = String(event.groupId ?? '').trim()
      if (!groupId)
        return

      const pair = await findPairByQQWithChatType(this.forwardMap, this.instance.id, groupId, 'group')
      if (!pair || isPairInactive(pair))
        return

      const mergedFlags = Number((pair as any)?.flags ?? 0) | Number((this.instance as any)?.flags ?? 0)
      if ((mergedFlags & flags.DISABLE_FORWARD) !== 0)
        return

      if (this.getForwardMode(pair)[0] === '0')
        return

      const selfUin = resolveSelfQqUin(this.instance) || resolveSelfQqUin({ qqClient: this.qqClient })
      const isAdd = Boolean(event.isAdd)

      let targetLoaded = false
      let target: { tgChatId: bigint, tgMsgId: bigint } | undefined
      let tgMsgId = 0

      for (const like of event.likes) {
        if (!like)
          continue

        const echoKey = `qq:${String(event.messageId)}:${String(like.emojiId)}:${isAdd}`
        if (selfUin && String(event.userId ?? '').trim() === selfUin && this.hasTtlKey(this.echoKeys, echoKey)) {
          continue
        }

        const tgEmoji = qqEmojiIdToTgEmoji(like.emojiId)
        if (!tgEmoji)
          continue

        if (!targetLoaded) {
          targetLoaded = true
          const seq = Number(event.messageId)
          if (!Number.isFinite(seq))
            return

          target = await this.messageMapper.findTgTargetByQqSeq(this.instance.id, groupId, seq, 'group')
          if (!target)
            return

          tgMsgId = Number(target.tgMsgId)
          if (!Number.isFinite(tgMsgId) || tgMsgId <= 0)
            return
        }

        if (!target)
          return

        if (isAdd) {
          await this.sendTgReaction(target.tgChatId, tgMsgId, tgEmoji)
        }
        else {
          let shouldClear = false
          const getEmojiLikes = (this.qqClient as any)?.getEmojiLikes
          if (typeof getEmojiLikes === 'function') {
            try {
              const resp = await getEmojiLikes.call(this.qqClient, {
                message_id: String(event.messageId),
                emoji_id: String(like.emojiId),
                count: 1,
              })
              const list = Array.isArray(resp?.emoji_like_list)
                ? resp.emoji_like_list
                : Array.isArray(resp?.data?.emoji_like_list)
                  ? resp.data.emoji_like_list
                  : null
              shouldClear = list !== null ? list.length === 0 : Number(like.count) <= 0
            }
            catch (error) {
              logger.debug(
                { error, messageId: String(event.messageId), emojiId: String(like.emojiId) },
                '[ReactionSync][QQ->TG] getEmojiLikes failed, falling back to like.count',
              )
              shouldClear = Number(like.count) <= 0
            }
          }
          else {
            shouldClear = Number(like.count) <= 0
          }

          if (shouldClear) {
            await this.sendTgReaction(target.tgChatId, tgMsgId, null)
          }
        }
      }
    }
    catch (error) {
      logger.debug({ error }, '[ReactionSync][QQ->TG] failed to process QQ emoji_like')
    }
  }

  private async sendTgReaction(tgChatId: bigint, tgMsgId: number, emoji: string | null): Promise<void> {
    try {
      const bot: any = this.tgBot
      if (typeof bot?.sendReaction === 'function') {
        await bot.sendReaction(tgChatId, tgMsgId, emoji)
        return
      }
      if (typeof bot?.client?.sendReaction === 'function') {
        await bot.client.sendReaction({
          chatId: Number(tgChatId),
          message: tgMsgId,
          emoji,
        })
      }
    }
    catch (error) {
      logger.debug(
        { error, tgChatId: String(tgChatId), tgMsgId, emoji },
        '[ReactionSync][QQ->TG] sendReaction failed',
      )
    }
  }
}
