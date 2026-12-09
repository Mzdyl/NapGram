import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import flags from '../../../../../../domain/constants/flags.js'
import { PAIR_INACTIVE_FLAG } from '../PairLifecycleService.js'

const findPairByTGWithChatType = mock()
const findPairByQQWithChatType = mock()

mock.module('../../../commands/utils/ForwardPairChatType.js', () => ({
  findPairByTGWithChatType,
  findPairByQQWithChatType,
}))

const { ReactionSyncService } = await import('../ReactionSyncService.js')

function createMockTgAgent(meId = 999001) {
  const handlers: Array<(e: any) => any> = []
  return {
    me: { id: meId },
    addReactionEventHandler: mock((h: any) => handlers.push(h)),
    removeReactionEventHandler: mock((h: any) => {
      const idx = handlers.indexOf(h)
      if (idx >= 0)
        handlers.splice(idx, 1)
    }),
    sendReaction: mock().mockResolvedValue(undefined),
    client: {
      sendReaction: mock().mockResolvedValue(undefined),
    },
    _handlers: handlers,
    async emitReaction(event: any) {
      for (const h of handlers.slice())
        await h(event)
    },
  }
}

describe('ReactionSyncService', () => {
  let nowValue: number
  let qqClient: EventEmitter & { uin: string, setMsgEmojiLike: ReturnType<typeof mock> }
  let tgBot: ReturnType<typeof createMockTgAgent>
  let tgUserBot: ReturnType<typeof createMockTgAgent>
  let messageMapper: { findQqSource: ReturnType<typeof mock>, findTgTargetByQqSeq: ReturnType<typeof mock> }
  let instance: any
  let forwardMap: any

  beforeEach(() => {
    nowValue = 1_700_000_000_000
    findPairByTGWithChatType.mockReset()
    findPairByQQWithChatType.mockReset()

    const emitter = new EventEmitter() as any
    emitter.uin = '10086'
    emitter.setMsgEmojiLike = mock().mockResolvedValue(undefined)
    qqClient = emitter

    tgBot = createMockTgAgent(999001)
    tgUserBot = createMockTgAgent(888001)
    messageMapper = {
      findQqSource: mock().mockResolvedValue({ seq: 4242 }),
      findTgTargetByQqSeq: mock().mockResolvedValue({ tgChatId: BigInt(-100500), tgMsgId: BigInt(77) }),
    }
    instance = { id: 1, flags: 0, qqClient, tgBot, tgUserBot }
    forwardMap = {}
  })

  function buildService() {
    const service = new ReactionSyncService({
      instance,
      forwardMap,
      qqClient: qqClient as any,
      tgBot: tgBot as any,
      messageMapper: messageMapper as any,
      now: () => nowValue,
    })
    service.start()
    return service
  }

  it('subscribes on start, rebinds tgUserBot dynamically, and detaches all on destroy', () => {
    instance.tgUserBot = undefined
    const service = buildService()

    expect(tgBot.addReactionEventHandler).toHaveBeenCalledTimes(1)
    expect(qqClient.listenerCount('emoji_like')).toBe(1)

    instance.tgUserBot = tgUserBot
    service.rebindUserBot()
    expect(tgUserBot.addReactionEventHandler).toHaveBeenCalledTimes(1)

    const tgUserBot2 = createMockTgAgent(888002)
    instance.tgUserBot = tgUserBot2
    service.rebindUserBot()
    expect(tgUserBot.removeReactionEventHandler).toHaveBeenCalledTimes(1)
    expect(tgUserBot2.addReactionEventHandler).toHaveBeenCalledTimes(1)

    service.destroy()
    expect(tgBot.removeReactionEventHandler).toHaveBeenCalledTimes(1)
    expect(tgUserBot2.removeReactionEventHandler).toHaveBeenCalledTimes(1)
    expect(qqClient.listenerCount('emoji_like')).toBe(0)
  })

  describe('TG -> QQ', () => {
    it('forwards added and removed TG reactions to QQ setMsgEmojiLike', async () => {
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      const service = buildService()

      await tgBot.emitReaction({
        chatId: -100500,
        messageId: 77,
        actorId: 12345,
        added: ['👍', '❤️'],
        removed: ['🔥'],
      })

      expect(qqClient.setMsgEmojiLike).toHaveBeenCalledTimes(3)
      expect(qqClient.setMsgEmojiLike).toHaveBeenNthCalledWith(1, '4242', '128077', true)
      expect(qqClient.setMsgEmojiLike).toHaveBeenNthCalledWith(2, '4242', '10084', true)
      expect(qqClient.setMsgEmojiLike).toHaveBeenNthCalledWith(3, '4242', '128293', false)
      service.destroy()
    })

    it('deduplicates dual delivery from tgBot and tgUserBot within 5s window', async () => {
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      const service = buildService()

      const evt = { chatId: -100500, messageId: 77, actorId: 12345, added: ['👍'], removed: [] }
      await tgBot.emitReaction(evt)
      await tgUserBot.emitReaction(evt)
      expect(qqClient.setMsgEmojiLike).toHaveBeenCalledTimes(1)

      nowValue += 5_001
      await tgBot.emitReaction(evt)
      expect(qqClient.setMsgEmojiLike).toHaveBeenCalledTimes(2)
      service.destroy()
    })

    it('ignores self bot reactions, inactive/disabled pairs, and non-group pairs', async () => {
      const service = buildService()

      // Self bot actor
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      await tgBot.emitReaction({ chatId: -100500, messageId: 77, actorId: 999001, added: ['👍'], removed: [] })
      expect(qqClient.setMsgEmojiLike).not.toHaveBeenCalled()

      // Inactive pair
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: PAIR_INACTIVE_FLAG })
      await tgBot.emitReaction({ chatId: -100500, messageId: 77, actorId: 12345, added: ['👍'], removed: [] })
      expect(qqClient.setMsgEmojiLike).not.toHaveBeenCalled()

      // DISABLE_TG2Q pair
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: flags.DISABLE_TG2Q })
      await tgBot.emitReaction({ chatId: -100500, messageId: 77, actorId: 12345, added: ['👍'], removed: [] })
      expect(qqClient.setMsgEmojiLike).not.toHaveBeenCalled()

      // Private pair (setMsgEmojiLike is group-only)
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'private', flags: 0 })
      await tgBot.emitReaction({ chatId: -100500, messageId: 77, actorId: 12345, added: ['👍'], removed: [] })
      expect(qqClient.setMsgEmojiLike).not.toHaveBeenCalled()

      // forwardMode TG->QQ disabled ('10')
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0, forwardMode: '10' })
      await tgBot.emitReaction({ chatId: -100500, messageId: 77, actorId: 12345, added: ['👍'], removed: [] })
      expect(qqClient.setMsgEmojiLike).not.toHaveBeenCalled()

      service.destroy()
    })

    it('syncs TG -> QQ reactions for Forum Topic bindings (tgThreadId != null) by resolving pair from messageMapper.findQqSource', async () => {
      forwardMap = {
        getAll: mock().mockReturnValue([
          { id: 10, tgChatId: BigInt(-100500), tgThreadId: BigInt(42), qqRoomId: BigInt(20002), qqChatType: 'group', flags: 0 },
        ]),
        findByTG: mock().mockReturnValue(undefined),
      }
      messageMapper.findQqSource.mockResolvedValue({
        seq: 4242,
        qqRoomId: BigInt(20002),
        qqChatType: 'group',
      })
      findPairByTGWithChatType.mockResolvedValue(undefined)
      findPairByQQWithChatType.mockResolvedValue({
        id: 10,
        tgChatId: BigInt(-100500),
        tgThreadId: BigInt(42),
        qqRoomId: BigInt(20002),
        qqChatType: 'group',
        flags: 0,
      })

      const service = buildService()
      await tgBot.emitReaction({
        chatId: -100500,
        messageId: 77,
        actorId: 12345,
        added: ['👍'],
        removed: [],
      })

      expect(messageMapper.findQqSource).toHaveBeenCalledWith(1, BigInt(-100500), BigInt(77))
      expect(findPairByQQWithChatType).toHaveBeenCalledWith(forwardMap, 1, BigInt(20002), 'group')
      expect(qqClient.setMsgEmojiLike).toHaveBeenCalledWith('4242', '128077', true)
      service.destroy()
    })
  })

  describe('QQ -> TG', () => {
    it('forwards QQ emoji_like add to TG using pure DB lookup', async () => {
      findPairByQQWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      const service = buildService()

      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: true,
        likes: [{ emojiId: '76', count: 1 }],
      })

      expect(messageMapper.findTgTargetByQqSeq).toHaveBeenCalledWith(1, '20002', 4242, 'group')
      expect(tgBot.sendReaction).toHaveBeenCalledWith(BigInt(-100500), 77, '👍')
      service.destroy()
    })

    it('falls back to tgBot.client.sendReaction when tgBot.sendReaction is missing', async () => {
      findPairByQQWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      ;(tgBot as any).sendReaction = undefined
      const service = buildService()

      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: true,
        likes: [{ emojiId: '128293', count: 1 }],
      })

      expect(tgBot.client.sendReaction).toHaveBeenCalledWith({
        chatId: -100500,
        message: 77,
        emoji: '🔥',
      })
      service.destroy()
    })

    it('clears TG reaction only when isAdd=false and count <= 0', async () => {
      findPairByQQWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      const service = buildService()

      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: false,
        likes: [{ emojiId: '76', count: 2 }],
      })
      expect(tgBot.sendReaction).not.toHaveBeenCalled()

      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: false,
        likes: [{ emojiId: '76', count: 0 }],
      })
      expect(tgBot.sendReaction).toHaveBeenCalledWith(BigInt(-100500), 77, null)
      service.destroy()
    })

    it('suppresses self QQ echo within 15s of TG->QQ reaction but allows other users and expired echo', async () => {
      findPairByTGWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      findPairByQQWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0 })
      const service = buildService()

      await tgBot.emitReaction({
        chatId: -100500,
        messageId: 77,
        actorId: 12345,
        added: ['👍'],
        removed: [],
      })

      // Self QQ echo within 15s -> suppressed
      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '10086',
        isAdd: true,
        likes: [{ emojiId: '128077', count: 1 }],
      })
      expect(tgBot.sendReaction).not.toHaveBeenCalled()

      // Other QQ user -> NOT suppressed
      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: true,
        likes: [{ emojiId: '128077', count: 2 }],
      })
      expect(tgBot.sendReaction).toHaveBeenCalledTimes(1)

      // After 15s TTL -> self user reaction allowed again
      nowValue += 15_001
      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '10086',
        isAdd: true,
        likes: [{ emojiId: '128077', count: 2 }],
      })
      expect(tgBot.sendReaction).toHaveBeenCalledTimes(2)

      service.destroy()
    })

    it('processes all likes in event.likes, respects forwardMode[0], and verifies removal via getEmojiLikes', async () => {
      // forwardMode[0] === '0' skips QQ -> TG
      findPairByQQWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0, forwardMode: '01' })
      const service = buildService()
      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: true,
        likes: [{ emojiId: '76', count: 1 }],
      })
      expect(tgBot.sendReaction).not.toHaveBeenCalled()

      // Multiple likes in a single event
      findPairByQQWithChatType.mockResolvedValue({ id: 1, qqChatType: 'group', flags: 0, forwardMode: '11' })
      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: true,
        likes: [{ emojiId: '76', count: 1 }, { emojiId: '128293', count: 1 }],
      })
      expect(tgBot.sendReaction).toHaveBeenCalledTimes(2)
      expect(tgBot.sendReaction).toHaveBeenNthCalledWith(1, BigInt(-100500), 77, '👍')
      expect(tgBot.sendReaction).toHaveBeenNthCalledWith(2, BigInt(-100500), 77, '🔥')

      // Removal with getEmojiLikes returning non-empty list -> do NOT clear
      tgBot.sendReaction.mockClear()
      const getEmojiLikes = mock()
        .mockResolvedValueOnce({ emoji_like_list: [{ tinyId: '1' }] })
        .mockResolvedValueOnce({ data: { emoji_like_list: [] } })
      ;(qqClient as any).getEmojiLikes = getEmojiLikes

      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: false,
        likes: [{ emojiId: '76', count: 1 }],
      })
      expect(getEmojiLikes).toHaveBeenCalledWith({ message_id: '4242', emoji_id: '76', count: 1 })
      expect(tgBot.sendReaction).not.toHaveBeenCalled()

      // Removal with getEmojiLikes returning empty list (even when like.count === 1) -> clear TG reaction!
      await service.handleQqEmojiLike({
        groupId: '20002',
        messageId: '4242',
        userId: '55501',
        isAdd: false,
        likes: [{ emojiId: '76', count: 1 }],
      })
      expect(tgBot.sendReaction).toHaveBeenCalledWith(BigInt(-100500), 77, null)
      service.destroy()
    })
  })
})
