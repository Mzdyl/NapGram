/* eslint-disable eslint-comments/no-unlimited-disable */
/* eslint-disable */
/**
 * 停机补拉（catch-up）回归。
 *
 * 已确认根因：NapCat 的 WebSocket 断开后**不回放**事件，进程完全不存在的那十几分钟里
 * 到达的 QQ 消息只能靠启动时 `get_group_msg_history` / `get_friend_msg_history` 拉回来。
 *
 * 这里钉死四件事：
 *   ① 有水位 + 期间有 N 条新消息 → 补发 N 条
 *   ② 没有水位（首次启动）→ 一条都不补（否则整段历史会被刷进 TG）
 *   ③ 超过 50 条 → 只补最近 50 条
 *   ④ 自己发的消息（senderId === uin）被过滤掉
 */
import { beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'

/* ---------- 可变的测试状态（mock 工厂里读它） ---------- */
const state = (() => ({
  /** 水位表里的行（每个用例自己塞）。 */
  cursors: [] as any[],
  /** 水位 upsert 记录，断言用。 */
  upserts: [] as any[],
  /** `findPairByQQWithChatType` 的返回值。 */
  pair: undefined as any,
  /** `getLogger()` 的 spy。 */
  logger: { debug: mock(), info: mock(), warn: mock(), error: mock() },
  /** `TelegramSender` / `ForwardMapper` 实例，断言调用次数用。 */
  senders: [] as any[],
  mappers: [] as any[],
  /** `TelegramMessageHandler` 实例（断线队列的持有者）。 */
  handlers: [] as any[],
}))()

/* ---------- drizzle 的 thenable 查询链 ---------- */
function makeSelectChain(rows: any[]): any {
  const chain: any = {
    from: () => makeSelectChain(rows),
    where: () => makeSelectChain(rows),
    orderBy: () => makeSelectChain(rows),
    limit: (n: number) => Promise.resolve(rows.slice(0, n)),
    then: (resolve: any, reject?: any) => Promise.resolve(rows).then(resolve, reject),
    catch: (reject: any) => Promise.resolve(rows).catch(reject),
  }
  return chain
}

const schemaMock: any = {
  forwardPair: { id: 'forwardPair.id', instanceId: 'forwardPair.instanceId' },
  message: {
    instanceId: 'message.instanceId',
    tgChatId: 'message.tgChatId',
    tgMsgId: 'message.tgMsgId',
    seq: 'message.seq',
  },
  forwardCatchupCursor: {
    __table: 'ForwardCatchupCursor',
    instanceId: 'forwardCatchupCursor.instanceId',
    qqChatType: 'forwardCatchupCursor.qqChatType',
    qqRoomId: 'forwardCatchupCursor.qqRoomId',
    lastMsgTime: 'forwardCatchupCursor.lastMsgTime',
    lastMsgId: 'forwardCatchupCursor.lastMsgId',
    updatedAt: 'forwardCatchupCursor.updatedAt',
  },
}

mock.module('@napgram/db-kit', async () => ({
  db: {
    select: () => makeSelectChain(state.cursors),
    insert: (table: any) => ({
      values: (values: any) => {
        if (table?.__table === 'ForwardCatchupCursor')
          state.upserts.push(values)
        const result: any = {
          onConflictDoUpdate: (conflict: any) => {
            if (table?.__table === 'ForwardCatchupCursor')
              state.upserts.push({ ...values, conflict })
            return Promise.resolve(undefined)
          },
          returning: () => Promise.resolve([{ id: 1 }]),
          then: (resolve: any, reject?: any) => Promise.resolve(undefined).then(resolve, reject),
        }
        return result
      },
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve(undefined) }) }),
    delete: () => ({ where: () => Promise.resolve(undefined) }),
    execute: () => Promise.resolve({ rows: [], rowCount: 1 }),
  },
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings: [...strings], values }),
  count: () => ({ count: true }),
  desc: (col: any) => ({ desc: col }),
  eq: (a: any, b: any) => ({ a, b }),
  and: (...conditions: any[]) => ({ and: conditions }),
  or: (...conditions: any[]) => ({ or: conditions }),
  gt: (a: any, b: any) => ({ gt: [a, b] }),
  gte: (a: any, b: any) => ({ gte: [a, b] }),
  lt: (a: any, b: any) => ({ lt: [a, b] }),
  lte: (a: any, b: any) => ({ lte: [a, b] }),
  inArray: (a: any, b: any) => ({ inArray: [a, b] }),
  isNull: (a: any) => ({ isNull: a }),
  isNotNull: (a: any) => ({ isNotNull: a }),
  like: (a: any, b: any) => ({ like: [a, b] }),
  ForwardMap: class {},
  schema: schemaMock,
}))

mock.module('@napgram/logger-kit', async () => ({
  getLogger: mock(() => state.logger),
}))

const eventPublisherMocks = {
  publishMessage: mock(),
  publishMessageCreated: mock(),
  publishNotice: mock(),
}

mock.module('@napgram/plugin-kit', async () => ({
  getEventPublisher: mock(() => eventPublisherMocks),
}))

mock.module('@napgram/infra-kit', async () => ({
  performanceMonitor: { recordMessage: mock(), recordError: mock() },
}))

mock.module('@napgram/env-kit', async () => ({
  env: { FORWARD_MODE: '11', SHOW_NICKNAME_MODE: '11' },
  flags: { DISABLE_RICH_HEADER: 1, HIDE_ALL_QQ_NUMBER: 65536 },
}))

mock.module('../../../work-mode-gate.js', () => ({
  hasConfiguredWorkMode: mock().mockReturnValue(true),
  CONFIGURED_WORK_MODES: new Set(['group', 'personal', 'public']),
}))

mock.module('@napgram/message-kit', () => ({
  messageConverter: {
    // 真实转换器（NapCatConverter）自己有单测；这里只要「raw → 统一消息」的形状对得上。
    fromNapCat: (raw: any) => ({
      id: String(raw.message_id),
      platform: 'qq',
      sender: { id: String(raw.sender?.user_id ?? raw.user_id), name: raw.sender?.nickname ?? 'User' },
      chat: {
        id: String(raw.group_id ?? raw.user_id),
        type: raw.message_type === 'group' ? 'group' : 'private',
      },
      content: raw.message ?? [],
      timestamp: Number(raw.time) * 1000,
      metadata: { raw },
    }),
    fromTelegram: mock(() => undefined),
  },
}))

mock.module('../../../../../shared/utils/index.js', () => ({
  telegramSend: {
    normalizeTelegramChatId: (id: any) => Number(id),
    normalizeTelegramMessageId: (id: any) => (id ? Number(id) : undefined),
  },
}))

mock.module('../../commands/services/ThreadIdExtractor.js', () => ({
  ThreadIdExtractor: class {
    extractFromRaw() {
      return undefined
    }
  },
}))

mock.module('../../commands/utils/ForwardPairChatType.js', () => ({
  findPairByTGWithChatType: mock().mockResolvedValue(undefined),
  findPairByQQWithChatType: mock(async () => state.pair),
  invalidateForwardPairByQQCache: mock(),
  // ForwardFeature 现在会在 `chat_migrate_to` 服务消息上调用它（超级群迁移自愈）
  applyTgChatMigration: mock().mockResolvedValue({ updated: [], failed: [] }),
}))

mock.module('../handlers/MediaGroupHandler.js', () => ({
  MediaGroupHandler: class {
    destroy = mock()
  },
}))

const classifySendFailure = (error: any) => {
  const text = String(error?.message ?? error ?? '').toUpperCase()
  return ['CHANNEL_PRIVATE', 'CHAT_WRITE_FORBIDDEN', 'USER_BANNED', 'PEER_ID_INVALID']
    .find(code => text.includes(code)) ?? null
}

mock.module('../handlers/TelegramMessageHandler.js', () => ({
  TelegramMessageHandler: class {
    handleTGMessage = mock().mockResolvedValue(undefined)
    // 断线期间排队的 TG→QQ 消息：由 ForwardFeature 在 connection:restored 上重放
    flushReconnectQueue = mock().mockResolvedValue(0)
    clearReconnectQueue = mock()

    constructor() {
      state.handlers.push(this)
    }
  },
  NON_RETRYABLE_SEND_ERRORS: ['CHANNEL_PRIVATE', 'CHAT_WRITE_FORBIDDEN', 'USER_BANNED', 'PEER_ID_INVALID'],
  classifySendFailure,
  createTgFailureNotice: () => async () => 'failed',
  // 迁移识别：mock 必须镜像真实导出，否则模块链接阶段就报 Export not found
  extractChatMigration: () => undefined,
}))

mock.module('../senders/MediaPreparer.js', () => ({
  ForwardMediaPreparer: class {
    prepareMediaForQQ = mock()
  },
}))

mock.module('../senders/TelegramSender.js', () => ({
  TelegramSender: class {
    sendToTelegram = mock().mockResolvedValue({ id: 999 })

    constructor() {
      state.senders.push(this)
    }
  },
  withFloodWaitRetry: (chat: any) => chat,
  extractSentTelegramMessages: (sent: any) => (sent ? (Array.isArray(sent) ? sent : [sent]) : []),
  resolveSelfQqUin: (instance: any) => {
    for (const raw of [instance?.qqClient?.uin, instance?.qqUin, instance?.qq?.uin]) {
      if (raw === undefined || raw === null)
        continue
      const uin = String(raw).trim()
      if (uin && uin !== '0')
        return uin
    }
    return ''
  },
}))

mock.module('../services/MessageMapper.js', () => ({
  ForwardMapper: class {
    saveMessage = mock().mockResolvedValue(undefined)
    findQqSource = mock().mockResolvedValue(undefined)
    findTgTargetByQqSeq = mock().mockResolvedValue(undefined)

    constructor() {
      state.mappers.push(this)
    }
  },
  extractTgTextAndFileId: () => ({ tgMessageText: null, tgFileId: null }),
}))

mock.module('../services/PersonalPairProvisioner.js', () => ({
  PersonalPairProvisioner: class {
    ensurePairForQQMessage = mock().mockResolvedValue(undefined)
  },
}))

mock.module('../services/PersonalSyncService.js', () => ({
  PersonalSyncService: class {
    start = mock()
    stop = mock()
  },
  getPersonalSyncService: () => undefined,
  isNameLocked: () => false,
}))

mock.module('../services/GroupMemberNoticeService.js', () => ({
  GroupMemberNoticeService: {
    attach: () => ({ stop: mock() }),
  },
}))

mock.module('../services/GroupMetaSyncService.js', () => ({
  GroupMetaSyncService: {
    attach: () => ({ stop: mock() }),
  },
}))

mock.module('../services/ReplyResolver.js', () => ({
  ReplyResolver: class {
    resolveQQReply = mock().mockResolvedValue(undefined)
  },
}))

mock.module('../utils/MessageUtils.js', () => ({
  MessageUtils: {
    populateAtDisplayNames: mock().mockResolvedValue(undefined),
    replyTG: mock().mockResolvedValue(undefined),
    isAdmin: mock().mockReturnValue(true),
  },
}))

/* ---------- 夹具 ---------- */

let ForwardFeature: any
let PAIR_INACTIVE_FLAG: number
/** 构造函数里 `scheduleStartupCatchUp` 被调用的次数（真定时器在测试里一律不挂）。 */
let startupHookCalls = 0

const ROOM = '20002'
const UIN = '88888'
const NOW = Date.now()

function createInstance(pairs: any[]) {
  return {
    id: 1,
    owner: 'owner-tg-123',
    flags: 0,
    workMode: 'group',
    forwardPairs: {
      getAll: () => pairs,
      findByQQ: () => pairs[0],
      findByTG: () => pairs[0],
      reload: mock().mockResolvedValue(undefined),
      add: mock(),
      remove: mock(),
    },
    tgBot: undefined,
  } as any
}

function createTgBot() {
  return {
    addNewMessageEventHandler: mock(),
    removeNewMessageEventHandler: mock(),
    addEditedMessageEventHandler: mock(),
    removeEditedMessageEventHandler: mock(),
    getChat: mock().mockResolvedValue({
      sendMessage: mock().mockResolvedValue({ id: 500 }),
      deleteMessages: mock().mockResolvedValue(undefined),
      setTyping: mock().mockResolvedValue(undefined),
    }),
  } as any
}

function createQqClient(overrides: Record<string, unknown> = {}) {
  const handlers: Record<string, Function[]> = {}
  return {
    uin: UIN,
    nickname: 'BotNick',
    on: (event: string, handler: Function) => {
      handlers[event] ??= []
      handlers[event].push(handler)
    },
    off: (event: string, handler: Function) => {
      handlers[event] = (handlers[event] ?? []).filter(item => item !== handler)
    },
    emit: (event: string, ...args: any[]) => (handlers[event] ?? []).forEach(handler => handler(...args)),
    sendMessage: mock().mockResolvedValue({ messageId: 'qq-sent-1' }),
    recallMessage: mock().mockResolvedValue(undefined),
    getGroupMsgHistory: mock().mockResolvedValue({ messages: [] }),
    getFriendMsgHistory: mock().mockResolvedValue({ messages: [] }),
    setInputStatus: mock().mockResolvedValue(undefined),
    ...overrides,
  } as any
}

function createPair(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    instanceId: 1,
    qqChatType: 'group',
    qqRoomId: ROOM,
    tgChatId: '-100400',
    tgThreadId: null,
    flags: 0,
    apiKey: 'key',
    forwardMode: null,
    nicknameMode: null,
    ignoreSenders: null,
    ignoreRegex: null,
    ...overrides,
  } as any
}

/** 一条 NapCat 历史消息（`get_group_msg_history` 的元素就是这个形状）。 */
function historyMessage(id: number, timeMs: number, options: { userId?: string, type?: 'group' | 'private' } = {}) {
  const type = options.type ?? 'group'
  return {
    post_type: 'message',
    message_type: type,
    group_id: type === 'group' ? ROOM : undefined,
    user_id: options.userId ?? '10001',
    message_id: id,
    time: Math.floor(timeMs / 1000),
    sender: { user_id: String(options.userId ?? '10001'), nickname: `User${options.userId ?? '10001'}` },
    message: [{ type: 'text', data: { text: `m${id}` } }],
  }
}

function buildFeature(
  pairs: any[],
  qqOverrides: Record<string, unknown> = {},
  instanceOverrides: Record<string, unknown> = {},
) {
  const instance = { ...createInstance(pairs), ...instanceOverrides }
  const tgBot = createTgBot()
  const qqClient = createQqClient(qqOverrides)
  instance.tgBot = tgBot
  state.pair = pairs[0]
  return { feature: new ForwardFeature(instance, tgBot, qqClient), instance, tgBot, qqClient }
}

const sentIds = () => state.mappers.flatMap(mapper =>
  mapper.saveMessage.mock.calls.map((call: any[]) => String(call[0]?.id ?? '')),
)
/** 真正发到 TG（= 走过 `mapper.saveMessage`）的条数。 */
const sentCount = () => state.mappers
  .reduce((total, mapper) => total + mapper.saveMessage.mock.calls.length, 0)

beforeAll(async () => {
  ({ ForwardFeature } = await import('../ForwardFeature.js'));
  ({ PAIR_INACTIVE_FLAG } = await import('../services/PairLifecycleService.js'));
  // 把「启动时挂 5s 定时器」换成计数：测试里自己调 `catchUpMissedMessages` 更可控，
  // 也避免上一批用例挂的定时器在文件跑完之后突然补拉（会污染后面用例的断言）。
  ForwardFeature.prototype.scheduleStartupCatchUp = function scheduleStartupCatchUp() {
    startupHookCalls += 1
  };
})

beforeEach(() => {
  startupHookCalls = 0
  state.cursors = []
  state.upserts = []
  state.pair = undefined
  state.senders = []
  state.mappers = []
  state.handlers = []
  state.logger.debug.mockClear?.()
  state.logger.info.mockClear?.()
  state.logger.warn.mockClear?.()
})

describe('startup catch-up', () => {
  it('wires the startup hook when the feature is constructed (instance is running)', () => {
    buildFeature([createPair()])

    // 构造完成 = 实例刚 running（配对已 load、NapCat 已连上），补拉就是从这里起算的。
    expect(startupHookCalls).toBe(1)
  })

  it('replays the N messages newer than the watermark, oldest first', async () => {
    const watermarkAt = NOW - 10 * 60 * 1000
    state.cursors = [{ lastMsgTime: watermarkAt, lastMsgId: '100' }]
    const history = [
      historyMessage(101, watermarkAt + 60_000),
      historyMessage(102, watermarkAt + 120_000),
      historyMessage(103, watermarkAt + 180_000),
    ]
    const { feature, qqClient } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockResolvedValue({ messages: history }),
    })

    const replayed = await feature.catchUpMissedMessages('startup')

    expect(replayed).toBe(3)
    expect(qqClient.getGroupMsgHistory).toHaveBeenCalledTimes(1)
    expect(qqClient.getGroupMsgHistory).toHaveBeenCalledWith({ group_id: ROOM, message_seq: 0, count: 50 })
    expect(state.senders[0].sendToTelegram).toHaveBeenCalledTimes(3)
    expect(sentIds()).toEqual(['101', '102', '103'])
    // 补拉期间必须留一行 info（线上靠它确认「补了多少、从什么时候起」）
    expect(state.logger.info.mock.calls.some((call: any[]) =>
      String(call[0]).includes('catch-up: 3 messages since'),
    )).toBe(true)
  })

  it('does not catch up at all when there is no watermark (first start)', async () => {
    // 首次启动：水位表里没有这个聊天。补拉就是把历史全刷出来，必须一条都不拉。
    const { feature, qqClient } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockResolvedValue({
        messages: [historyMessage(1, NOW - 60_000), historyMessage(2, NOW - 30_000)],
      }),
    })

    const replayed = await feature.catchUpMissedMessages('startup')

    expect(replayed).toBe(0)
    expect(qqClient.getGroupMsgHistory).not.toHaveBeenCalled()
    expect(sentCount()).toBe(0)
  })

  it('caps the replay at the newest 50 messages', async () => {
    state.cursors = [{ lastMsgTime: NOW - 20 * 60 * 1000, lastMsgId: undefined }]
    const history = Array.from({ length: 80 }, (_, index) =>
      historyMessage(index + 1, NOW - 20 * 60 * 1000 + (index + 1) * 1000),
    )
    const { feature } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockResolvedValue({ messages: history }),
    })

    const replayed = await feature.catchUpMissedMessages('startup')

    expect(replayed).toBe(50)
    // 只补**最新**的 50 条：1..30 被丢掉，第一条是 31
    expect(sentIds()).toHaveLength(50)
    expect(sentIds()[0]).toBe('31')
    expect(sentIds().at(-1)).toBe('80')
  })

  it('never replays messages the bot sent itself (senderId === uin)', async () => {
    const watermarkAt = NOW - 5 * 60 * 1000
    state.cursors = [{ lastMsgTime: watermarkAt, lastMsgId: undefined }]
    const history = [
      historyMessage(201, watermarkAt + 60_000, { userId: '10001' }),
      historyMessage(202, watermarkAt + 120_000, { userId: UIN }),
      historyMessage(203, watermarkAt + 180_000, { userId: UIN }),
      historyMessage(204, watermarkAt + 240_000, { userId: '10001' }),
    ]
    const { feature } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockResolvedValue({ messages: history }),
    })

    const replayed = await feature.catchUpMissedMessages('startup')

    expect(replayed).toBe(4) // 4 条都进了链路
    expect(sentIds()).toEqual(['201', '204']) // 但自己发的两条没有转发
  })

  it('skips the watermark message itself, so a re-fetch cannot duplicate it', async () => {
    const watermarkAt = NOW - 5 * 60 * 1000
    state.cursors = [{ lastMsgTime: watermarkAt, lastMsgId: '300' }]
    const { feature } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockResolvedValue({
        messages: [historyMessage(300, watermarkAt), historyMessage(301, watermarkAt + 1000)],
      }),
    })

    expect(await feature.catchUpMissedMessages('startup')).toBe(1)
    expect(sentIds()).toEqual(['301'])
  })

  it('uses get_friend_msg_history for a private pair', async () => {
    state.cursors = [{ lastMsgTime: NOW - 5 * 60 * 1000, lastMsgId: undefined }]
    const privatePair = createPair({ qqChatType: 'private', qqRoomId: '77777', tgChatId: '-100777' })
    const { feature, qqClient } = buildFeature([privatePair], {
      getFriendMsgHistory: mock().mockResolvedValue({
        messages: [historyMessage(401, NOW - 60_000, { type: 'private', userId: '77777' })],
      }),
    })

    expect(await feature.catchUpMissedMessages('startup')).toBe(1)
    expect(qqClient.getFriendMsgHistory).toHaveBeenCalledWith({ user_id: '77777', message_seq: 0, count: 50 })
    expect(qqClient.getGroupMsgHistory).not.toHaveBeenCalled()
    expect(sentIds()).toEqual(['401'])
  })

  it('ignores inactive pairs (PAIR_INACTIVE_FLAG)', async () => {
    state.cursors = [{ lastMsgTime: NOW - 5 * 60 * 1000, lastMsgId: undefined }]
    const { feature, qqClient } = buildFeature([createPair({ flags: PAIR_INACTIVE_FLAG })], {
      getGroupMsgHistory: mock().mockResolvedValue({
        messages: [historyMessage(501, NOW - 60_000)],
      }),
    })

    expect(await feature.catchUpMissedMessages('startup')).toBe(0)
    expect(qqClient.getGroupMsgHistory).not.toHaveBeenCalled()
  })

  it('swallows history failures: a failed catch-up must not break startup', async () => {
    state.cursors = [{ lastMsgTime: NOW - 5 * 60 * 1000, lastMsgId: undefined }]
    const { feature } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockRejectedValue(new Error('napcat is down')),
    })

    await expect(feature.catchUpMissedMessages('startup')).resolves.toBe(0)
    expect(state.logger.warn.mock.calls.length).toBeGreaterThan(0)
  })

  it('flushes the outbound reconnect queue on connection:restored, before catch-up', async () => {
    // 断线期间的**出站**消息靠队列，catch-up 只管进站 —— 两者必须都挂在同一个重连事件上，
    // 而且队列先跑（用户刚在 TG 里说的话比补历史更急）。
    const order: string[] = []
    const { feature, qqClient } = buildFeature([createPair()])
    const handler = state.handlers[0]
    handler.flushReconnectQueue = mock(async () => {
      order.push('flush')
      return 2
    })
    feature.catchUpMissedMessages = mock(async () => {
      order.push('catchup')
      return 0
    })

    qqClient.emit('connection:restored', { timestamp: Date.now() })
    // 监听器是 async 的，emit 不会 await，等一拍
    await new Promise(resolve => setTimeout(resolve, 5))

    expect(handler.flushReconnectQueue).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['flush', 'catchup'])
  })

  it('never lets a failing queue flush break catch-up', async () => {
    const { feature, qqClient } = buildFeature([createPair()])
    const handler = state.handlers[0]
    handler.flushReconnectQueue = mock().mockRejectedValue(new Error('boom'))
    feature.catchUpMissedMessages = mock().mockResolvedValue(0)

    qqClient.emit('connection:restored', { timestamp: Date.now() })
    await new Promise(resolve => setTimeout(resolve, 5))

    expect(feature.catchUpMissedMessages).toHaveBeenCalledTimes(1)
    expect(state.logger.warn.mock.calls.some((call: any[]) =>
      String(call[1] ?? call[0]).includes('重连后重发排队消息失败'),
    )).toBe(true)
  })

  it('records the watermark when a live message is handled', async () => {
    const { feature } = buildFeature([createPair()])
    const live = {
      id: 'live-1',
      platform: 'qq',
      sender: { id: '10001', name: 'User' },
      chat: { id: ROOM, type: 'group' },
      content: [{ type: 'text', data: { text: 'hello' } }],
      timestamp: NOW,
      metadata: { raw: {} },
    }

    await (feature as any).handleQQMessage(live)

    const written = state.upserts.find(entry => entry.lastMsgId === 'live-1')
    expect(written).toBeDefined()
    expect(written.instanceId).toBe(1)
    expect(written.qqChatType).toBe('group')
    expect(written.qqRoomId).toBe(BigInt(ROOM))
    expect(written.lastMsgTime).toBe(NOW)
  })

  it('does not advance watermark when sendToTelegram fails', async () => {
    const { feature } = buildFeature([createPair()])
    state.senders[0].sendToTelegram.mockRejectedValueOnce(new Error('send failed'))
    const live = {
      id: 'live-fail-1',
      platform: 'qq',
      sender: { id: '10001', name: 'User' },
      chat: { id: ROOM, type: 'group' },
      content: [{ type: 'text', data: { text: 'hello' } }],
      timestamp: NOW,
      metadata: { raw: {} },
    }

    await (feature as any).handleQQMessage(live)

    const written = state.upserts.find(entry => entry.lastMsgId === 'live-fail-1')
    expect(written).toBeUndefined()
  })

  it('replays messages at timestamp === since unless id matches lastMsgId or already in Message table', async () => {
    const watermarkAt = Math.floor((NOW - 5 * 60 * 1000) / 1000) * 1000
    state.cursors = [{ lastMsgTime: watermarkAt, lastMsgId: '300' }]
    const { feature } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockResolvedValue({
        messages: [
          historyMessage(300, watermarkAt),
          historyMessage(301, watermarkAt),
          historyMessage(302, watermarkAt),
        ],
      }),
    })
    state.mappers[0].existsQqMessage = mock(async (_inst: number, _t: string, _r: bigint, seq: number) => seq === 301)

    expect(await feature.catchUpMissedMessages('startup')).toBe(1)
    expect(sentIds()).toEqual(['302'])
  })

  it('skips pre-watermark messages before conversion and skips raw-less empty history messages (gray tips)', async () => {
    const { messageConverter } = await import('@napgram/message-kit')
    const fromNapCatSpy = spyOn(messageConverter, 'fromNapCat')
    const watermarkAt = Math.floor((NOW - 5 * 60 * 1000) / 1000) * 1000
    state.cursors = [{ lastMsgTime: watermarkAt, lastMsgId: '500' }]

    const preWatermark = historyMessage(499, watermarkAt - 60_000)
    const rawLessEmptyGrayTip = {
      post_type: 'message',
      message_type: 'group',
      group_id: ROOM,
      user_id: '10001',
      message_id: 501,
      time: Math.floor((watermarkAt + 30_000) / 1000),
      sender: { user_id: '10001', nickname: 'User10001' },
      raw_message: '',
      message: [],
    }
    const validNew = historyMessage(502, watermarkAt + 60_000)

    const { feature } = buildFeature([createPair()], {
      getGroupMsgHistory: mock().mockResolvedValue({
        messages: [preWatermark, rawLessEmptyGrayTip, validNew],
      }),
    })

    try {
      expect(await feature.catchUpMissedMessages('startup')).toBe(1)
      expect(sentIds()).toEqual(['502'])
      // Neither pre-watermark (499) nor raw-less empty history item (501) should reach fromNapCat
      expect(fromNapCatSpy).toHaveBeenCalledTimes(1)
    }
    finally {
      fromNapCatSpy.mockRestore()
    }
  })

  it('skips catch-up when instance has DISABLE_FORWARD or pair has DISABLE_FORWARD / forwardMode[0] === 0', async () => {
    const flags = (await import('../../../../../domain/constants/flags.js')).default
    const watermarkAt = NOW - 5 * 60 * 1000
    state.cursors = [{ lastMsgTime: watermarkAt, lastMsgId: '600' }]

    // 1. Instance-level DISABLE_FORWARD skips everything
    const getGroupHistoryDisabledInst = mock().mockResolvedValue({ messages: [historyMessage(601, NOW - 1000)] })
    const { feature: instDisabledFeature } = buildFeature(
      [createPair()],
      { getGroupMsgHistory: getGroupHistoryDisabledInst },
      { flags: flags.DISABLE_FORWARD },
    )
    expect(await instDisabledFeature.catchUpMissedMessages('startup')).toBe(0)
    expect(getGroupHistoryDisabledInst).not.toHaveBeenCalled()

    // 2. Pair-level DISABLE_FORWARD and forwardMode '01' are both filtered out
    const getGroupHistoryFilteredPairs = mock().mockResolvedValue({ messages: [historyMessage(602, NOW - 1000)] })
    const { feature: pairFilteredFeature } = buildFeature(
      [
        createPair({ id: 10, flags: flags.DISABLE_FORWARD }),
        createPair({ id: 11, forwardMode: '01' }),
      ],
      { getGroupMsgHistory: getGroupHistoryFilteredPairs },
    )
    expect(await pairFilteredFeature.catchUpMissedMessages('startup')).toBe(0)
    expect(getGroupHistoryFilteredPairs).not.toHaveBeenCalled()
  })
})
