import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { formatTelegramError, MessageUtils, resetTelegramReplyFailureState } from '../MessageUtils.js'

const envKitEnv = {
  ENABLE_AUTO_RECALL: true,
  TG_MEDIA_TTL_SECONDS: undefined as number | undefined,
  DATA_DIR: '/tmp',
  CACHE_DIR: '/tmp/cache',
  WEB_ENDPOINT: 'http://napgram-dev:8080',
  ADMIN_QQ: undefined as number | string | null | undefined,
  ADMIN_TG: undefined as number | string | null | undefined,
}

mock.module('@napgram/env-kit', () => ({
  env: envKitEnv,
  getSystemOwners: () => ({ qq: envKitEnv.ADMIN_QQ, tg: envKitEnv.ADMIN_TG }),
  normalizeUserIdentity: (value: unknown) => String(value ?? '').trim().replace(/^(?:tg|qq):u:/i, ''),
  isConfiguredIdentity: (value: unknown) => value !== undefined && value !== null && String(value).trim() !== '',
  matchesUserIdentity: (userId: string, identity: unknown) => {
    const normalize = (value: unknown) => String(value ?? '').trim().replace(/^(?:tg|qq):u:/i, '')
    return String(userId ?? '') !== '' && normalize(userId) === normalize(identity)
  },
  matchesAnyIdentity: (userId: string, identities: unknown[]) => {
    const normalize = (value: unknown) => String(value ?? '').trim().replace(/^(?:tg|qq):u:/i, '')
    return String(userId ?? '') !== '' && identities.some(identity => normalize(userId) === normalize(identity))
  },
}))

/** 单例：`getLogger('MessageUtils')` 每次返回同一个对象，测试才能 spyOn 到模块真正用的 logger */
const sharedLogger = { debug: mock(), info: mock(), warn: mock(), error: mock(), trace: mock() }
mock.module('@napgram/logger-kit', () => ({
  getLogger: () => sharedLogger,
}))

/**
 * `CHANNEL_PRIVATE` 的处置要落到 `ForwardPair.flags`（`markPairInactive`）上：
 * 这里只关心「有没有按 tgChatId 反查 + 有没有写 flags」，所以把 db 换成记录调用的小替身。
 */
const dbCalls: { selected: number, executed: number, lastWhere: unknown } = { selected: 0, executed: 0, lastWhere: null }
const pairRows = [{ id: 7, flags: 0, tgChatId: 123n, tgThreadId: null, qqRoomId: 99n, qqChatType: 'group', instanceId: 1 }]

mock.module('@napgram/db-kit', () => ({
  db: {
    select: () => {
      dbCalls.selected += 1
      return {
        from: () => ({
          where: (condition: unknown) => {
            dbCalls.lastWhere = condition
            return Promise.resolve(pairRows)
          },
        }),
      }
    },
    execute: async () => {
      dbCalls.executed += 1
      return { rows: [{ id: 7 }] }
    },
  },
  schema: {
    forwardPair: {
      id: 'id',
      flags: 'flags',
      tgChatId: 'tgChatId',
      tgThreadId: 'tgThreadId',
      qqRoomId: 'qqRoomId',
      qqChatType: 'qqChatType',
      instanceId: 'instanceId',
    },
  },
  eq: (a: unknown, b: unknown) => ({ op: 'eq', a, b }),
  and: (...conditions: unknown[]) => ({ op: 'and', conditions }),
  sql: (...args: unknown[]) => ({ args }),
}))

describe('messageUtils', () => {
  beforeEach(() => {})

  describe('populateAtDisplayNames', () => {
    it('skips processing for non-group chats', async () => {
      const msg: any = { chat: { type: 'private', id: '123' }, content: [{ type: 'at', data: { userId: '111' } }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('skips non-at content types', async () => {
      const msg: any = { chat: { type: 'group', id: '456' }, content: [{ type: 'text', data: { text: 'hello' } }, { type: 'image', data: {} }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('skips at-all mentions', async () => {
      const msg: any = { chat: { type: 'group', id: '456' }, content: [{ type: 'at', data: { userId: 'all' } }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    // @全体成员 没有名片可查：直接盖中文文案，别让下游把 `all` 当名字发出去
    it('labels at-all mentions as 全体成员 without a member lookup', async () => {
      const msg: any = { chat: { type: 'group', id: '456' }, content: [{ type: 'at', data: { userId: 'all' } }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('全体成员')
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('labels at-all mentions marked with isAll', async () => {
      const msg: any = { chat: { type: 'group', id: '456' }, content: [{ type: 'at', data: { userId: 'all', isAll: true } }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('全体成员')
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('skips at mentions with missing userId', async () => {
      const msg: any = { chat: { type: 'group', id: '456' }, content: [{ type: 'at', data: {} }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('uses cached names for repeated mentions', async () => {
      const msg: any = { chat: { type: 'group', id: '789' }, content: [{ type: 'at', data: { userId: '111', userName: 'Alice' } }, { type: 'at', data: { userId: '111' } }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('Alice')
      expect(msg.content[1].data.userName).toBe('Alice')
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('uses provided userName when available', async () => {
      const msg: any = { chat: { type: 'group', id: '789' }, content: [{ type: 'at', data: { userId: '222', userName: 'Bob' } }] }
      const qqClient: any = { getGroupMemberInfo: mock() }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('Bob')
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('fetches member info when userName is missing', async () => {
      const msg: any = { chat: { type: 'group', id: '789' }, content: [{ type: 'at', data: { userId: '333' } }] }
      const qqClient: any = { getGroupMemberInfo: mock().mockResolvedValue({ card: 'Charlie Card', nickname: 'Charlie Nick' }) }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(qqClient.getGroupMemberInfo).toHaveBeenCalledWith('789', '333')
      expect(msg.content[0].data.userName).toBe('Charlie Card')
    })

    it('uses nickname when card is empty', async () => {
      const msg: any = { chat: { type: 'group', id: '789' }, content: [{ type: 'at', data: { userId: '444' } }] }
      const qqClient: any = { getGroupMemberInfo: mock().mockResolvedValue({ card: '', nickname: 'David' }) }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('David')
    })

    it('falls back to userId when member info is unavailable', async () => {
      const msg: any = { chat: { type: 'group', id: '789' }, content: [{ type: 'at', data: { userId: '555' } }] }
      const qqClient: any = { getGroupMemberInfo: mock().mockResolvedValue({ card: '', nickname: '' }) }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('555')
    })

    it('handles error when fetching member info', async () => {
      const msg: any = { chat: { type: 'group', id: '789' }, content: [{ type: 'at', data: { userId: '666', userName: '666' } }] }
      const qqClient: any = { getGroupMemberInfo: mock().mockRejectedValue(new Error('Network error')) }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('666')
    })

    it('falls back to userId when error occurs and userName is empty', async () => {
      const msg: any = { chat: { type: 'group', id: '789' }, content: [{ type: 'at', data: { userId: '777', userName: '   ' } }] }
      const qqClient: any = { getGroupMemberInfo: mock().mockRejectedValue(new Error('Network error')) }
      await MessageUtils.populateAtDisplayNames(msg, qqClient)
      expect(msg.content[0].data.userName).toBe('777')
    })
  })

  describe('isAdmin', () => {
    const mockInstance: any = { owner: '1234567890' }

    it('returns true for instance owner', () => {
      expect(MessageUtils.isAdmin('1234567890', mockInstance)).toBe(true)
    })

    it('returns true if matches ADMIN_QQ', () => {
      envKitEnv.ADMIN_QQ = '1111'
      expect(MessageUtils.isAdmin('1111', mockInstance)).toBe(true)
      envKitEnv.ADMIN_QQ = null
    })

    it('returns true if matches ADMIN_TG', () => {
      envKitEnv.ADMIN_TG = '2222'
      expect(MessageUtils.isAdmin('2222', mockInstance)).toBe(true)
      envKitEnv.ADMIN_TG = null
    })

    it('returns false for non-admin user', () => {
      expect(MessageUtils.isAdmin('9999999999', mockInstance)).toBeFalsy()
    })
  })

  describe('formatTelegramError', () => {
    it('formats an mtcute RpcError as "code: text", never as a source frame', () => {
      // 线上日志把 Bun 的 stack（第一行是 `19 |   is(text) {`）当成了错误信息，
      // 真正的 `400 CHANNEL_PRIVATE` 被埋在最底下，grep 都搜不到。
      const error: any = new Error('Telegram API error 400: CHANNEL_PRIVATE')
      error.code = 400
      error.text = 'CHANNEL_PRIVATE'
      error.stack = '19 |   is(text) {\n20 |     return this.text === text;'
      expect(formatTelegramError(error)).toBe('400 CHANNEL_PRIVATE')
      expect(formatTelegramError(error)).not.toContain('19 |')
    })

    it('keeps retryable codes readable too (429 FLOOD_WAIT)', () => {
      expect(formatTelegramError({ code: 429, text: 'FLOOD_WAIT_30' })).toBe('429 FLOOD_WAIT_30')
    })

    it('falls back to the message, then to a plain string', () => {
      expect(formatTelegramError(new Error('boom'))).toBe('boom')
      expect(formatTelegramError('  plain   text ')).toBe('plain text')
      expect(formatTelegramError(undefined)).toBe('unknown error')
    })
  })

  describe('replyTG', () => {
    beforeEach(() => {
      resetTelegramReplyFailureState()
      dbCalls.selected = 0
      dbCalls.executed = 0
    })

    it('marks the pair inactive on CHANNEL_PRIVATE and then stops retrying', async () => {
      // 日志文案由 `formatTelegramError` 的用例钉住（一行 `400 CHANNEL_PRIVATE`）；
      // 这里钉的是**副作用**：pair 落 `PAIR_INACTIVE_FLAG` + 冷却窗口内不再发送。
      const error: any = new Error('Telegram API error 400: CHANNEL_PRIVATE')
      error.code = 400
      error.text = 'CHANNEL_PRIVATE'
      const mockTgBot: any = { sendText: mock().mockRejectedValue(error) }

      await MessageUtils.replyTG(mockTgBot, '-1006010789213', '第一句')

      // 永久错误 → 按 tgChatId 反查配对并写 PAIR_INACTIVE_FLAG
      expect(dbCalls.selected).toBe(1)
      expect(dbCalls.executed).toBe(1)

      // 冷却窗口内不再撞同一个死目标
      await MessageUtils.replyTG(mockTgBot, '-1006010789213', '第二句')
      expect(mockTgBot.sendText).toHaveBeenCalledTimes(1)
      expect(dbCalls.executed).toBe(1)
    })

    it('scopes pair invalidation by instanceId when provided to replyTG', async () => {
      const error: any = new Error('Telegram API error 400: CHANNEL_PRIVATE')
      error.code = 400
      error.text = 'CHANNEL_PRIVATE'
      const mockTgBot: any = { sendText: mock().mockRejectedValue(error) }

      await MessageUtils.replyTG(mockTgBot, '-1006010789214', 'scoped', undefined, 42)

      expect(dbCalls.selected).toBe(1)
      expect(dbCalls.lastWhere).toEqual({
        op: 'and',
        conditions: [
          { op: 'eq', a: 'tgChatId', b: -1006010789214n },
          { op: 'eq', a: 'instanceId', b: 42 },
        ],
      })
    })

    it('keeps a transient failure retryable and does not touch the pair', async () => {
      const mockTgBot: any = { sendText: mock().mockRejectedValue({ code: 429, text: 'FLOOD_WAIT_30' }) }
      await MessageUtils.replyTG(mockTgBot, '-1009999999999', 'hi')
      expect(dbCalls.selected).toBe(0)
      expect(dbCalls.executed).toBe(0)

      mockTgBot.sendText.mockResolvedValue({})
      await MessageUtils.replyTG(mockTgBot, '-1009999999999', 'hi again')
      expect(mockTgBot.sendText).toHaveBeenCalledTimes(2)
    })

    it('sends message to Telegram chat', async () => {
      const mockTgBot: any = { sendText: mock().mockResolvedValue({}) }
      await MessageUtils.replyTG(mockTgBot, '123456', 'Test message')
      expect(mockTgBot.sendText).toHaveBeenCalledWith(123456, 'Test message', { linkPreview: { disable: true } })
    })

    it('converts string chat ID to number', async () => {
      const mockTgBot: any = { sendText: mock().mockResolvedValue({}) }
      await MessageUtils.replyTG(mockTgBot, '-100123456789', 'Message')
      expect(mockTgBot.sendText).toHaveBeenCalledWith(-100123456789, 'Message', { linkPreview: { disable: true } })
    })

    it('sends message with replyTo parameter', async () => {
      const mockTgBot: any = { sendText: mock().mockResolvedValue({}) }
      await MessageUtils.replyTG(mockTgBot, 123456, 'Reply message', 789)
      expect(mockTgBot.sendText).toHaveBeenCalledWith(123456, 'Reply message', { linkPreview: { disable: true }, replyTo: 789 })
    })

    it('handles error when sending message', async () => {
      const mockTgBot: any = { sendText: mock().mockRejectedValue(new Error('Chat not found')) }
      await expect(MessageUtils.replyTG(mockTgBot, 'invalid-chat', 'Message')).resolves.toBeUndefined()
    })

    it('keeps non-numeric string chatId as-is', async () => {
      const mockTgBot: any = { sendText: mock().mockResolvedValue({}) }
      await MessageUtils.replyTG(mockTgBot, '@username', 'Message to username')
      expect(mockTgBot.sendText).toHaveBeenCalledWith('@username', 'Message to username', { linkPreview: { disable: true } })
    })
  })
})
