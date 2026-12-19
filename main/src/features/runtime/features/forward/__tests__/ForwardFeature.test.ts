/* eslint-disable eslint-comments/no-unlimited-disable */
/* eslint-disable */
import type { UnifiedMessage } from '@napgram/message-kit'
import { afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { bunEnv } from '../../../../../shared/utils/runtime.js'



const waitFor = async (assertion: () => void, timeout = 1000) => {
  const deadline = Date.now() + timeout
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      assertion()
      return
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  throw lastError
}

/* ---------- hoisted mocks ---------- */
const loggerMocks = (() => ({
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
}))()

const eventPublisherMocks = (() => ({
  publishMessage: mock(),
  publishMessageCreated: mock(),
}))()

const performanceMonitorMocks = (() => ({
  recordMessage: mock(),
  recordError: mock(),
}))()

const personalPairProvisionerMocks = (() => ({
  instances: [] as any[],
}))()

const mapperMocks = (() => ({
  instances: [] as any[],
}))()

const telegramMessageHandlerMocks = (() => ({
  instances: [] as any[],
}))()

const telegramSenderMocks = (() => ({
  wrapChat: mock((chat: any) => chat),
}))()

const dbMocks = (() => ({
  selectRows: [] as any[],
}))()

mock.module('@napgram/db-kit', async () => ({
    db: {
    execute: mock().mockResolvedValue({ rows: [], rowCount: 1 }),
    select: mock(() => ({
      from: mock(() => ({
        where: mock(() => Promise.resolve(dbMocks.selectRows)),
      })),
    })),
    update: mock().mockReturnValue({ set: mock().mockReturnValue({ where: mock().mockResolvedValue(undefined) }) }),
    delete: mock().mockReturnValue({ where: mock().mockResolvedValue(undefined) }),
  },
  sql: mock((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings: [...strings], values })),
  count: mock(() => ({ count: true })),
  desc: mock((col: any) => ({ desc: col })),
  gt: mock((a: any, b: any) => ({ gt: [a, b] })),
  gte: mock((a: any, b: any) => ({ gte: [a, b] })),
  inArray: mock((a: any, b: any) => ({ inArray: [a, b] })),
  isNotNull: mock((a: any) => ({ isNotNull: a })),
  isNull: mock((a: any) => ({ isNull: a })),
  like: mock((a: any, b: any) => ({ like: [a, b] })),
  lt: mock((a: any, b: any) => ({ lt: [a, b] })),
  lte: mock((a: any, b: any) => ({ lte: [a, b] })),
  ForwardMap: class {},
  eq: mock((a: any, b: any) => ({ a, b })),
  and: mock((...conditions: any[]) => ({ and: conditions })),
  // PairLifecycleService (wired into ForwardFeature) imports `or` from db-kit;
  // the mock has to mirror the real surface or the module fails to link.
  or: mock((...conditions: any[]) => ({ or: conditions })),
  schema: {
    forwardPair: {
      id: 'forwardPair.id',
      instanceId: 'forwardPair.instanceId',
      tgChatId: 'forwardPair.tgChatId',
      tgThreadId: 'forwardPair.tgThreadId',
      qqRoomId: 'forwardPair.qqRoomId',
      qqChatType: 'forwardPair.qqChatType',
      flags: 'forwardPair.flags',
      qqDisplayName: 'forwardPair.qqDisplayName',
    },
    message: {
      instanceId: 'message.instanceId',
      tgChatId: 'message.tgChatId',
      tgMsgId: 'message.tgMsgId',
      seq: 'message.seq',
    },
    qqRequest: {
      instanceId: 'qqRequest.instanceId',
      flag: 'qqRequest.flag',
      status: 'qqRequest.status',
    },
  },
}))

mock.module('@napgram/logger-kit', async () => ({
    getLogger: mock(() => loggerMocks),
}))

mock.module('@napgram/plugin-kit', async () => ({
    getEventPublisher: mock(() => eventPublisherMocks),
}))

mock.module('@napgram/infra-kit', async () => ({
    performanceMonitor: performanceMonitorMocks,
}))

mock.module('@napgram/env-kit', async () => ({
    env: { FORWARD_MODE: '11', SHOW_NICKNAME_MODE: '11' },
    flags: {},
}))

mock.module('../../../work-mode-gate.js', () => ({
  hasConfiguredWorkMode: mock().mockReturnValue(true),
  CONFIGURED_WORK_MODES: new Set(['group', 'personal', 'public']),
}))

mock.module('@napgram/message-kit', () => ({
  messageConverter: {
    fromTelegram: mock().mockReturnValue({
      id: 'converted-1',
      platform: 'telegram',
      content: [{ type: 'text', data: { text: 'converted' } }],
      sender: { id: '100', name: 'TgUser' },
      chat: { id: '-100', type: 'group' },
    }),
  },
}))

mock.module('../../../../../shared/utils/index.js', () => ({
  telegramSend: {
    normalizeTelegramChatId: mock((id: any) => Number(id)),
    normalizeTelegramMessageId: mock((id: any) => id ? Number(id) : undefined),
  },
}))

/* ThreadIdExtractor 的返回值：默认“不是话题消息”，个别用例改成话题 id */
const threadIdExtractorState = (() => ({
  threadId: undefined as bigint | undefined,
}))()

mock.module('../../commands/services/ThreadIdExtractor.js', () => ({
  ThreadIdExtractor: class { extractFromRaw() { return threadIdExtractorState.threadId } },
}))

mock.module('../../commands/utils/ForwardPairChatType.js', () => ({
  findPairByTGWithChatType: mock().mockResolvedValue(undefined),
  findPairByQQWithChatType: mock().mockResolvedValue(undefined),
  // PairLifecycleService（被 ForwardFeature 装上）会导入这个失效钩子，mock 必须镜像真实导出
  invalidateForwardPairByQQCache: mock(),
  // ForwardFeature 现在会在 `chat_migrate_to` 服务消息上调用它（超级群迁移自愈）
  applyTgChatMigration: mock().mockResolvedValue({ updated: [], failed: [] }),
}))

mock.module('../handlers/MediaGroupHandler.js', () => ({
  MediaGroupHandler: class {
    destroy = mock()
  },
}))

mock.module('../handlers/TelegramMessageHandler.js', () => ({
  TelegramMessageHandler: class {
    handleTGMessage = mock().mockResolvedValue(undefined)

    constructor() {
      telegramMessageHandlerMocks.instances.push(this)
    }
  },
  // ForwardFeature 用同一个分类器处理 QQ→TG 的发送失败；mock 必须镜像真实导出，
  // 否则模块链接阶段就会报 "Export named 'classifySendFailure' not found"。
  NON_RETRYABLE_SEND_ERRORS: ['CHANNEL_PRIVATE', 'CHAT_WRITE_FORBIDDEN', 'USER_BANNED', 'PEER_ID_INVALID'],
  classifySendFailure: (error: any) => {
    const text = String(error?.message ?? error ?? '').toUpperCase()
    return ['CHANNEL_PRIVATE', 'CHAT_WRITE_FORBIDDEN', 'USER_BANNED', 'PEER_ID_INVALID']
      .find(code => text.includes(code)) ?? null
  },
  // TG 侧失败 / 未就绪提示出口。真实实现（reply 原消息 + 5 分钟会话窗口）在
  // handlers/TelegramMessageHandler.ts，由 handlers/__tests__ 直接覆盖；这里必须镜像
  // 同一份契约，否则 ForwardFeature 链接阶段会报 "Export named ... not found"。
  createTgFailureNotice: (tgBot: any, options: { windowMs?: number } = {}) => {
    const windowMs = options.windowMs ?? 5 * 60 * 1000
    const hintedAt = new Map<string, number>()
    return async (params: any) => {
      const chatId = params?.chatId
      if (chatId === undefined || chatId === null || chatId === '')
        return 'failed'
      const key = params.throttleKey ?? `${params.direction}:${chatId}`
      const now = Date.now()
      const last = hintedAt.get(key)
      if (last !== undefined && now - last < windowMs)
        return 'throttled'
      hintedAt.set(key, now)
      try {
        const sendParams = params.messageId === undefined ? {} : { replyTo: Number(params.messageId) }
        if (typeof tgBot?.sendMessage === 'function')
          await tgBot.sendMessage(Number(chatId), params.text, sendParams)
        else
          await (await tgBot.getChat(Number(chatId))).sendMessage(params.text, sendParams)
        return 'sent'
      }
      catch {
        hintedAt.delete(key)
        return 'failed'
      }
    }
  },
  // 迁移识别：mock 必须镜像真实导出（ForwardFeature 在 service message 分支上用它）。
  // 这里保留真实判定逻辑（识别 `chat_migrate_to`），迁移分支才测得到。
  extractChatMigration: (msg: any) => {
    if (!msg || msg.isService !== true || msg.action?.type !== 'chat_migrate_to')
      return undefined
    return { fromChatId: BigInt(msg.chat.id), toChatId: BigInt(msg.action.id) }
  },
}))

mock.module('../senders/MediaPreparer.js', () => ({
  ForwardMediaPreparer: class {
    prepareMediaForQQ = mock()
  },
}))

mock.module('../senders/TelegramSender.js', () => ({
  TelegramSender: class {
    sendToTelegram = mock().mockResolvedValue({ id: 999 })
  },
  // ForwardFeature 用它在传输层套「单次调用」的 FLOOD_WAIT 重试；mock 必须镜像真实导出，
  // 否则模块链接阶段就会报 "Export named 'withFloodWaitRetry' not found"。
  withFloodWaitRetry: (chat: any, retry: any) => telegramSenderMocks.wrapChat(chat, retry),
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
      mapperMocks.instances.push(this)
    }
  },
  extractTgTextAndFileId: (tgMsg: any) => ({
    tgMessageText: tgMsg?.text ?? tgMsg?.caption ?? null,
    tgFileId: tgMsg?.media?.id ? BigInt(tgMsg.media.id) : null,
  }),
}))

mock.module('../services/PersonalPairProvisioner.js', () => ({
  PersonalPairProvisioner: class {
    ensurePairForQQMessage = mock().mockResolvedValue(undefined)
    // owner 通知上的「创建关联群」按钮：与 /addfriend 无参选择器同一条链路
    ensurePairForQQTarget = mock().mockResolvedValue({ tgChatId: '-100999' })
    consumeInviteLink = mock().mockReturnValue('https://t.me/+invite')

    constructor() {
      personalPairProvisionerMocks.instances.push(this)
    }
  },
}))

mock.module('../services/PersonalSyncService.js', () => ({
  PersonalSyncService: class {
    start = mock()
    stop = mock()
  },
  getPersonalSyncService: mock(() => undefined),
  isNameLocked: mock(() => false),
}))

mock.module('../services/GroupMemberNoticeService.js', () => ({
  GroupMemberNoticeService: {
    attach: mock(() => ({
      stop: mock(),
      handleMemberIncrease: mock().mockResolvedValue(0),
      handleMemberDecrease: mock().mockResolvedValue(0),
    })),
  },
}))

mock.module('../services/GroupMetaSyncService.js', () => ({
  GroupMetaSyncService: {
    attach: mock(() => ({
      stop: mock(),
      handleGroupNameChange: mock().mockResolvedValue(0),
      handleGroupAvatarChange: mock().mockResolvedValue(0),
    })),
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

/* ---------- helpers ---------- */
function createInstance(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    owner: 'owner-tg-123',
    flags: 0,
    forwardPairs: {
      findByQQ: mock(),
      findByTG: mock(),
      getAll: mock().mockReturnValue([]),
      reload: mock().mockResolvedValue(undefined),
      add: mock(),
      remove: mock().mockResolvedValue(true),
    },
    tgBot: createTgBot(),
    ...overrides,
  } as any
}

function createTgBot() {
  const callbackHandlers: Function[] = []
  return {
    addNewMessageEventHandler: mock(),
    removeNewMessageEventHandler: mock(),
    addEditedMessageEventHandler: mock(),
    removeEditedMessageEventHandler: mock(),
    // owner 通知（新好友 / 申请）走 sendText + inline keyboard
    sendText: mock().mockResolvedValue({ id: 4321 }),
    client: { editMessage: mock().mockResolvedValue(undefined) },
    // mtcute dispatcher：CommandsFeature 之外的第二份 callback_query 监听（本特征自己摘）
    dispatcher: (() => {
      const dispatcher = {
        onCallbackQuery: mock((handler: Function) => {
          callbackHandlers.push(handler)
          return handler
        }),
        removeUpdateHandler: mock(),
      }
      return dispatcher
    })(),
    _callbackHandlers: callbackHandlers,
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
    uin: '88888',
    nickname: 'BotNick',
    on: mock((event: string, handler: Function) => {
      if (!handlers[event])
        handlers[event] = []
      handlers[event].push(handler)
    }),
    off: mock((event: string, handler: Function) => {
      if (handlers[event])
        handlers[event] = handlers[event].filter(h => h !== handler)
    }),
    emit: (event: string, ...args: any[]) => {
      (handlers[event] || []).forEach(h => h(...args))
    },
    sendMessage: mock().mockResolvedValue({ messageId: 'qq-sent-1' }),
    recallMessage: mock().mockResolvedValue(undefined),
    getGroupMemberInfo: mock().mockResolvedValue({ card: 'Card', nickname: 'Nick' }),
    getGroupInfo: mock().mockResolvedValue({ name: 'TestGroup' }),
    getFriendInfo: mock().mockResolvedValue({ name: 'FriendName' }),
    getStrangerInfo: mock().mockResolvedValue({ nickname: 'StrangerNick' }),
    handleFriendRequest: mock().mockResolvedValue(undefined),
    handleGroupRequest: mock().mockResolvedValue(undefined),
    setInputStatus: mock().mockResolvedValue(undefined),
    _handlers: handlers,
    ...overrides,
  } as any
}

function createPair(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    instanceId: 1,
    qqRoomId: '20002',
    tgChatId: '-100400',
    tgThreadId: null,
    flags: 0,
    apiKey: 'key',
    forwardMode: null,
    nicknameMode: null,
    ignoreSenders: null,
    ignoreRegex: null,
    qqChatType: 'group',
    ...overrides,
  } as any
}

function createQqMessage(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: 'qq-msg-1',
    platform: 'qq',
    sender: { id: '10001', name: 'TestUser' },
    chat: { id: '20002', type: 'group', name: 'TestGroup' },
    content: [{ type: 'text', data: { text: 'hello world' } }],
    timestamp: Date.now(),
    metadata: { raw: {} },
    ...overrides,
  } as UnifiedMessage
}

function createTgMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 1001,
    text: 'hello from tg',
    chat: { id: -100400 },
    sender: { id: 100, displayName: 'TgUser', username: 'tguser' },
    date: Date.now(),
    raw: {},
    ...overrides,
  } as any
}

function buildFeature(instance?: any, tgBot?: any, qqClient?: any) {
  const inst = instance ?? createInstance()
  const bot = tgBot ?? inst.tgBot ?? createTgBot()
  const qq = qqClient ?? createQqClient()
  return { feature: new ForwardFeature(inst, bot, qq), instance: inst, tgBot: bot, qqClient: qq }
}

/* ---------- tests ---------- */


let db: any
let eq: any
let schema: any
let hasConfiguredWorkMode: any
let findPairByQQWithChatType: any
let findPairByTGWithChatType: any
let applyTgChatMigration: any
let ForwardFeature: any
let MessageUtils: any
let PAIR_INACTIVE_FLAG: number
let isPairInactive: (pair: any) => boolean
let clearPairInactive: (pair: any) => Promise<boolean>

beforeAll(async () => {
  ({ db, eq, schema } = await import('@napgram/db-kit'));
  ({ hasConfiguredWorkMode } = await import('../../../work-mode-gate.js'));
  ({ applyTgChatMigration, findPairByQQWithChatType, findPairByTGWithChatType } = await import('../../commands/utils/ForwardPairChatType.js'));
  ({ ForwardFeature } = await import('../ForwardFeature.js'));
  ({ MessageUtils } = await import('../utils/MessageUtils.js'));
  ({ PAIR_INACTIVE_FLAG, isPairInactive, clearPairInactive } = await import('../services/PairLifecycleService.js'));
})

describe('forwardFeature', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    dbMocks.selectRows = []
    hasConfiguredWorkMode.mockReturnValue(true)
    findPairByTGWithChatType.mockResolvedValue(undefined)
    findPairByQQWithChatType.mockResolvedValue(undefined)
    applyTgChatMigration.mockResolvedValue({ updated: [], failed: [] })
    MessageUtils.isAdmin.mockReturnValue(true)
    MessageUtils.replyTG.mockResolvedValue(undefined)
    MessageUtils.populateAtDisplayNames.mockResolvedValue(undefined)
    personalPairProvisionerMocks.instances.length = 0
    mapperMocks.instances.length = 0
    telegramMessageHandlerMocks.instances.length = 0
    threadIdExtractorState.threadId = undefined
  })


  /* ---- constructor ---- */
  describe('constructor', () => {
    it('initializes with a valid ForwardMap and registers listeners', () => {
      const { qqClient, tgBot } = buildFeature()
      expect(qqClient.on).toHaveBeenCalledWith('message', expect.any(Function))
      expect(qqClient.on).toHaveBeenCalledWith('poke', expect.any(Function))
      expect(qqClient.on).toHaveBeenCalledWith('friend.increase', expect.any(Function))
      expect(qqClient.on).toHaveBeenCalledWith('friend.decrease', expect.any(Function))
      expect(qqClient.on).toHaveBeenCalledWith('group.increase', expect.any(Function))
      expect(qqClient.on).toHaveBeenCalledWith('group.decrease', expect.any(Function))
      expect(qqClient.on).toHaveBeenCalledWith('input.status', expect.any(Function))
      expect(tgBot.addEditedMessageEventHandler).toHaveBeenCalledWith(expect.any(Function))
    })

    it('throws when forwardPairs is not a ForwardMap', () => {
      const inst = createInstance({ forwardPairs: [] })
      expect(() => new ForwardFeature(inst, createTgBot(), createQqClient()))
        .toThrow('Forward map is not initialized')
    })

    it('does not register /mode itself and exposes the handler for CommandsFeature', () => {
      // /mode 的定义在 registry/CommandCatalog.ts。以前这里用 instance.commandsFeature 的
      // 值快照内联 registerCommand，core-forward 与 core-commands 并发 attach 时会静默丢失。
      const commands = { registerCommand: mock() }
      const feature = new ForwardFeature(createInstance(), createTgBot(), createQqClient(), undefined, commands as any)
      expect(commands.registerCommand).not.toHaveBeenCalled()
      // 执行体仍然在本类里；CommandsFeature 调用时经 instance.forwardFeature 解析
      expect(typeof (feature as any).modeCommandHandler).toBe('function')
    })
  })

  /* ---- QQ → TG forwarding ---- */
  describe('handleQQMessage (QQ→TG)', () => {
    it('skips when work mode is not configured', async () => {
      hasConfiguredWorkMode.mockReturnValue(false)
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage())
      await waitFor(() => {
        expect(performanceMonitorMocks.recordMessage).not.toHaveBeenCalled()
      })
    })

    it('warns only once when the work mode is not configured', async () => {
      // 以前这里是裸 return：默认 LOG_LEVEL=info 时「QQ 消息一条都不转」没有任何线索。
      hasConfiguredWorkMode.mockReturnValue(false)
      const { qqClient } = buildFeature()

      qqClient.emit('message', createQqMessage({ id: 'nomode-1' }))
      qqClient.emit('message', createQqMessage({ id: 'nomode-2' }))
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ instanceId: 1 }),
          expect.stringContaining('未配置工作模式'),
        )
      })
      const workModeWarns = loggerMocks.warn.mock.calls
        .filter((call: any[]) => String(call[1] ?? '').includes('未配置工作模式'))
      expect(workModeWarns).toHaveLength(1)
    })

    it('warns without sending any unsolicited notice back to the QQ chat when the message produced nothing to send', async () => {
      // 严禁向 QQ 会话/私聊对象主动发送「⚠️ 消息内容为空，未发送」——
      // 桥接故障只能落日志告警，不能在用户不知情时给对方发消息。
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })
      ;(feature as any).telegramSender.sendToTelegram.mockResolvedValue(null)

      qqClient.emit('message', createQqMessage({ id: 'empty-1' }))

      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ qqMsgId: 'empty-1', qqRoomId: '20002' }),
          expect.stringContaining('produced nothing to send'),
        )
      })
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ qqRoomId: '20002' }),
          expect.stringContaining('without notifying QQ chat'),
        )
      })
      expect(qqClient.sendMessage).not.toHaveBeenCalled()
      expect(mapperMocks.instances[0].saveMessage).not.toHaveBeenCalled()
    })

    it('throttles empty-body warnings per pair within the window and never messages QQ', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })
      ;(feature as any).telegramSender.sendToTelegram.mockResolvedValue(null)

      qqClient.emit('message', createQqMessage({ id: 'empty-2' }))
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ qqMsgId: 'empty-2' }),
          expect.stringContaining('produced nothing to send'),
        )
      })
      qqClient.emit('message', createQqMessage({ id: 'empty-3' }))
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ qqMsgId: 'empty-3' }),
          expect.stringContaining('produced nothing to send'),
        )
      })
      const throttledWarns = loggerMocks.warn.mock.calls
        .filter((call: any[]) => String(call[1] ?? '').includes('without notifying QQ chat'))
      expect(throttledWarns).toHaveLength(1)
      expect(qqClient.sendMessage).not.toHaveBeenCalled()
    })

    // 真实报文：群 1018676581 的 QQ 红包 533998329 / 418192458。NapCat 把
    // `ElementType.WALLET (9)` 整个丢掉，OneBot 层给的 `message` 是 `[]`、
    // `raw_message` 是 `""`，`get_msg` 回同样的空结构 —— 转换器补了文案，但
    // `@napgram/message-kit` 吃的是 dist，这里必须自己兜住，否则又只剩一张昵称卡片。
    it('空 content（QQ 红包被 NapCat 丢弃）时补一条 `[红包]` 文案并真的发出去', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient } = buildFeature()
      const send = (feature as any).telegramSender.sendToTelegram

      qqClient.emit('message', createQqMessage({
        id: '533998329',
        content: [],
        metadata: { raw: { msgType: 10, elements: [{ elementType: 9, walletElement: {} }] } },
      }))

      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      const sent = send.mock.calls[0][1]
      expect(sent.content).toHaveLength(1)
      expect(String(sent.content[0].data.text)).toContain('[红包]')
      // 兜底文案必须落到日志里（线上要能按 messageId 反查是哪种元素丢了）
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({ qqMsgId: '533998329' }),
        expect.stringContaining('空 content'),
      )
      // 发得出去，就不该再触发「消息内容为空，未发送」的 QQ 侧提示
      expect(qqClient.sendMessage).not.toHaveBeenCalled()
    })

    it('content 缺失（畸形适配器）时补通用文案，绝不让发送层拿到空消息', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient } = buildFeature()
      const send = (feature as any).telegramSender.sendToTelegram

      qqClient.emit('message', createQqMessage({ id: 'no-content-1', content: undefined as any }))

      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      const sent = send.mock.calls[0][1]
      expect(sent.content).toHaveLength(1)
      // 连「是红包」都不知道时不许硬说红包
      expect(String(sent.content[0].data.text)).not.toContain('[红包]')
      expect(String(sent.content[0].data.text)).toContain('[消息]')
    })

    it('skips self QQ messages', async () => {
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage({ sender: { id: '88888', name: 'Self' } }))
      await waitFor(() => {
        expect(findPairByQQWithChatType).not.toHaveBeenCalled()
      })
    })

    it('skips QQ messages carrying q2tgSkip loopback marker', async () => {
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage({
        id: 'skip-loopback-1',
        metadata: {
          raw: {
            message: [
              { type: 'mirai', data: JSON.stringify({ q2tgSkip: true }) },
            ],
          },
        },
      }))

      await waitFor(() => {
        expect(findPairByQQWithChatType).not.toHaveBeenCalled()
      })
    })

    it('deduplicates QQ messages with same id', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })

      const msg = createQqMessage({ id: 'dup-1' })
      qqClient.emit('message', msg)
      qqClient.emit('message', { ...msg })
      await waitFor(() => {
        // findPairByQQWithChatType should be called only once (second is dedup)
        expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('Duplicate'))
      })
    })

    it('lets a failed QQ message be retried instead of eating it as a duplicate', async () => {
      // 以前是「先标后发」：发送失败的那条在 30s 内被重投时会被自己的标记当重复吃掉
      // → 一次失败 = 永久丢。现在只在发送成功之后才落标。
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })
      const send = (feature as any).telegramSender.sendToTelegram as any
      send.mockRejectedValueOnce(new Error('boom'))

      const msg = createQqMessage({ id: 'retry-1' })
      qqClient.emit('message', msg)
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))

      // 重投同一条：必须真的再发一次
      qqClient.emit('message', { ...msg })
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
      expect(loggerMocks.info).not.toHaveBeenCalledWith(expect.stringContaining('Duplicate'))
    })

    it('deduplicates only after a successful send (third delivery is dropped)', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })
      const send = (feature as any).telegramSender.sendToTelegram as any

      const msg = createQqMessage({ id: 'ok-then-dup-1' })
      qqClient.emit('message', msg)
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(performanceMonitorMocks.recordMessage).toHaveBeenCalledTimes(1))

      qqClient.emit('message', { ...msg })
      await waitFor(() => expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('Duplicate')))
      expect(send).toHaveBeenCalledTimes(1)
    })

    it('resolves a QQ flash placeholder via get_msg before publishing and forwarding', async () => {
      // 没有 pair → 走到 publish 之后就返回，只验证「解析后」的内容
      findPairByQQWithChatType.mockResolvedValue(undefined)
      const qqClient = createQqClient({
        getMessage: mock().mockResolvedValue({
          id: 'flash-qq-1',
          content: [{ type: 'image', data: { url: 'https://gchat.qpic.cn/forwarded-flash.jpg' } }],
        }),
      })
      buildFeature(createInstance(), createTgBot(), qqClient)

      qqClient.emit('message', createQqMessage({
        id: 'flash-qq-1',
        content: [{ type: 'text', data: { text: '[闪照]请使用新版手机QQ查看闪照。' } }],
      }))

      await waitFor(() => {
        expect(qqClient.getMessage).toHaveBeenCalledWith('flash-qq-1')
      })
      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalled()
      })

      const published = eventPublisherMocks.publishMessage.mock.calls[0][0]
      expect(published.message.segments).toHaveLength(1)
      expect(published.message.segments[0].type).toBe('image')
      expect(published.message.segments[0].data.url).toBe('https://gchat.qpic.cn/forwarded-flash.jpg')
    })

    it('falls back to a clean [闪照] caption when get_msg yields no image', async () => {
      findPairByQQWithChatType.mockResolvedValue(undefined)
      const qqClient = createQqClient({
        getMessage: mock().mockResolvedValue({
          id: 'flash-qq-2',
          content: [{ type: 'text', data: { text: '[闪照]请使用新版手机QQ查看闪照。' } }],
        }),
      })
      buildFeature(createInstance(), createTgBot(), qqClient)

      qqClient.emit('message', createQqMessage({
        id: 'flash-qq-2',
        content: [{ type: 'text', data: { text: '[闪照]请使用新版手机QQ查看闪照。' } }],
      }))

      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalled()
      })

      const published = eventPublisherMocks.publishMessage.mock.calls[0][0]
      expect(published.message.segments[0].type).toBe('text')
      expect(published.message.segments[0].data.text).toBe('[闪照]')
    })

    it('does not deduplicate same QQ message id from different chats', async () => {
      findPairByQQWithChatType
        .mockResolvedValueOnce(createPair({ qqRoomId: '20002', tgChatId: '-100400' }))
        .mockResolvedValueOnce(createPair({ qqRoomId: '30003', tgChatId: '-100500' }))

      const { qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })

      qqClient.emit('message', createQqMessage({
        id: 'shared-qq-id',
        chat: { id: '20002', type: 'group', name: 'GroupA' },
      }))
      qqClient.emit('message', createQqMessage({
        id: 'shared-qq-id',
        chat: { id: '30003', type: 'group', name: 'GroupB' },
      }))

      await waitFor(() => {
        expect(findPairByQQWithChatType).toHaveBeenCalledTimes(2)
      })
      expect(findPairByQQWithChatType).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        1,
        '30003',
        'group',
      )
    })

    it('skips command messages starting with /', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage({
        content: [{ type: 'text', data: { text: '/help' } }],
      }))
      await waitFor(() => {
        expect(loggerMocks.debug).toHaveBeenCalledWith(
          expect.objectContaining({ text: '/help' }),
          expect.stringContaining('Skipping command'),
        )
      })
    })

    it('skips when no pair mapping found', async () => {
      findPairByQQWithChatType.mockResolvedValue(undefined)
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage())
      // 以前这里只打 debug：默认 LOG_LEVEL=info 时「找不到配对」= 静默丢包。
      // 现在必须留下 warn + qqRoomId，且**不**往 QQ 群发回执（会刷屏）。
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ qqRoomId: '20002', qqChatType: 'group', qqMsgId: 'qq-msg-1', droppedTotal: 1 }),
          expect.stringContaining('no TG pair for QQ chat 20002'),
        )
      })
      expect(qqClient.sendMessage).not.toHaveBeenCalled()
    })

    it('auto provisions unbound QQ group messages in personal mode', async () => {
      const pair = createPair({ qqChatType: 'group' })
      findPairByQQWithChatType.mockResolvedValue(undefined)
      const { qqClient } = buildFeature(createInstance({ workMode: 'personal' }))
      const provisioner = personalPairProvisionerMocks.instances[0]
      provisioner.ensurePairForQQMessage.mockResolvedValueOnce(pair)

      qqClient.emit('message', createQqMessage({ id: 'personal-group-1' }))

      await waitFor(() => {
        expect(provisioner.ensurePairForQQMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            chat: expect.objectContaining({ id: '20002', type: 'group' }),
          }),
          'group',
        )
        expect(performanceMonitorMocks.recordMessage).toHaveBeenCalled()
      })
    })

    it('skips when forward mode QQ→TG is disabled', async () => {
      const pair = createPair({ forwardMode: '01' }) // QQ→TG disabled, TG→QQ enabled
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage())
      await waitFor(() => {
        expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('disabled'))
      })
    })

    it('filters messages by ignoreSenders blocklist', async () => {
      const pair = createPair({ ignoreSenders: '10001,10002' })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage({ sender: { id: '10001', name: 'Blocked' } }))
      await waitFor(() => {
        expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('blocklist'))
      })
    })

    it('filters messages by ignoreRegex', async () => {
      const pair = createPair({ ignoreRegex: '^hello' })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage({
        content: [{ type: 'text', data: { text: 'hello world' } }],
      }))
      await waitFor(() => {
        expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('matched regex'))
      })
    })

    it('handles invalid ignoreRegex gracefully', async () => {
      const pair = createPair({ ignoreRegex: '[invalid' })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('message', createQqMessage())
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.stringContaining('Invalid ignoreRegex'),
          expect.anything(),
        )
      })
    })

    it('forwards QQ message to TG and records performance', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient, tgBot } = buildFeature()
      const chatMock = { sendMessage: mock().mockResolvedValue({ id: 501 }) }
      tgBot.getChat.mockResolvedValue(chatMock)

      qqClient.emit('message', createQqMessage({ id: 'fwd-1' }))
      await waitFor(() => {
        expect(performanceMonitorMocks.recordMessage).toHaveBeenCalled()
      })
    })

    it('caches the Telegram chat so two messages do not trigger two getChat RPCs', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })

      qqClient.emit('message', createQqMessage({ id: 'chat-cache-1' }))
      await waitFor(() => {
        expect(performanceMonitorMocks.recordMessage).toHaveBeenCalledTimes(1)
      })
      qqClient.emit('message', createQqMessage({ id: 'chat-cache-2' }))
      await waitFor(() => {
        expect(performanceMonitorMocks.recordMessage).toHaveBeenCalledTimes(2)
      }, 2000)

      // 第二条消息复用同一个 chat 对象：不再多打一次 getChat RPC
      expect(tgBot.getChat).toHaveBeenCalledTimes(1)
      expect(feature.telegramSender.sendToTelegram).toHaveBeenCalledTimes(2)
    })

    it('records error on forwarding failure', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockRejectedValue(new Error('TG unavailable'))

      qqClient.emit('message', createQqMessage({ id: 'err-1' }))
      await waitFor(() => {
        expect(performanceMonitorMocks.recordError).toHaveBeenCalled()
      })
    })

    it('publishes plugin events for QQ messages', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 502 }) })

      qqClient.emit('message', createQqMessage({ id: 'plugin-1' }))
      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalled()
        const call = eventPublisherMocks.publishMessage.mock.calls[0][0]
        expect(call.platform).toBe('qq')
        expect(call.eventId).toBe('qq:plugin-1')
      })
    })

    /* ---- QQ→TG 发送失败（CHANNEL_PRIVATE 就是从这条路径冒出来的）---- */

    it('marks the pair degraded and logs warning once for CHANNEL_PRIVATE without messaging QQ', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient } = buildFeature()
      ;(feature as any).telegramSender.sendToTelegram.mockRejectedValue(
        new Error('CHANNEL_PRIVATE: the channel is private'),
      )

      qqClient.emit('message', createQqMessage({ id: 'tg-dead-1' }))
      await waitFor(() => {
        expect(performanceMonitorMocks.recordError).toHaveBeenCalled()
      })
      qqClient.emit('message', createQqMessage({ id: 'tg-dead-2' }))
      await new Promise(resolve => setTimeout(resolve, 10))

      // 1) 配对落了 flags 位（不可重试才落）
      const statements = db.execute.mock.calls.map((call: any[]) => String(call[0]?.strings?.join('?') ?? ''))
      expect(statements.some((sql: string) => sql.includes('UPDATE "ForwardPair"') && sql.includes('"flags"'))).toBe(true)
      // 2) 严禁主动给 QQ 会话/私聊对象发错误回执
      expect(qqClient.sendMessage).not.toHaveBeenCalled()
      // 3) 告警带上了错误码与「不可重试」
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({ cause: 'CHANNEL_PRIVATE', retryable: false }),
        expect.stringContaining('CHANNEL_PRIVATE'),
      )
    })
  })

  /* ---- TG → QQ forwarding ---- */
  describe('handleTgMessage (TG→QQ)', () => {
    function getTgHandler(tgBot: any): Function {
      return tgBot.addNewMessageEventHandler.mock.calls[0][0]
    }

    function getEditedTgHandler(tgBot: any): Function {
      return tgBot.addEditedMessageEventHandler.mock.calls[0][0]
    }

    it('skips forwarding when work mode is not configured', async () => {
      hasConfiguredWorkMode.mockReturnValue(false)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)
      await handler(createTgMessage())
      expect(findPairByTGWithChatType).not.toHaveBeenCalled()
    })

    it('tells the TG sender it is still initializing instead of swallowing the message', async () => {
      hasConfiguredWorkMode.mockReturnValue(false)
      const sendMessage = mock().mockResolvedValue({ id: 1 })
      const tgBot = { ...createTgBot(), sendMessage } as any
      const { tgBot: bot } = buildFeature(createInstance(), tgBot)
      const handler = getTgHandler(bot)

      await handler(createTgMessage({ id: 4242, chat: { id: -100400 } }))

      // 以前这里是裸 return：工作模式没配好时用户发消息零反馈，以为自己被踢了。
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(String(sendMessage.mock.calls[0][0])).toBe('-100400')
      expect(String(sendMessage.mock.calls[0][1])).toContain('正在初始化')
      // 提示挂在那条消息上，用户看得清是哪条没发出去
      expect(sendMessage.mock.calls[0][2]).toMatchObject({ replyTo: 4242 })
      // 转发本身仍然不执行
      expect(findPairByTGWithChatType).not.toHaveBeenCalled()
    })

    it('throttles the not-ready hint to once per chat inside the 5-minute window', async () => {
      hasConfiguredWorkMode.mockReturnValue(false)
      const sendMessage = mock().mockResolvedValue({ id: 1 })
      const tgBot = { ...createTgBot(), sendMessage } as any
      const { tgBot: bot } = buildFeature(createInstance(), tgBot)
      const handler = getTgHandler(bot)

      await handler(createTgMessage({ id: 1 }))
      await handler(createTgMessage({ id: 2 }))
      await handler(createTgMessage({ id: 3 }))

      // 冷启动期间一串消息只提示一次，不是三条
      expect(sendMessage).toHaveBeenCalledTimes(1)
    })

    it('skips when no pair mapping found for TG chat', async () => {
      findPairByTGWithChatType.mockResolvedValue(undefined)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)
      await handler(createTgMessage())
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: '-100400', droppedTotal: 1 }),
        expect.stringContaining('no QQ pair'),
      )
    })

    /* ---- 话题（topic）消息：配对是整群绑定的，按 <chatId>:<threadId> 查必然 miss ---- */

    it('delivers a topic message when the chat only has a chat-level pair', async () => {
      const pair = createPair()
      threadIdExtractorState.threadId = 4731n
      // 只有群级 key：带 threadId 的精确查找 miss，回落查找（threadId=undefined）命中
      findPairByTGWithChatType.mockImplementation(async (_map: any, _chatId: any, thread: any) => (
        thread === undefined ? pair : undefined
      ))
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)

      await handler(createTgMessage({ id: 9001, chat: { id: -1002417838700 } }))

      // 1) 先用 `<chatId>:<threadId>` 精确查，再用去掉 threadId 的群级 key 回落
      expect(findPairByTGWithChatType).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        -1002417838700n,
        4731n,
        false,
      )
      expect(findPairByTGWithChatType).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        -1002417838700n,
        undefined,
        true,
      )
      // 2) 回落命中 → 消息没被当成「无配对」丢掉，进了 TG→QQ 发送流程
      expect(telegramMessageHandlerMocks.instances.at(-1).handleTGMessage).toHaveBeenCalledTimes(1)
      expect(loggerMocks.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('no QQ pair'),
      )
      // 3) 回落命中打 debug，带原 key 与回落 key
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          originalKey: '-1002417838700:4731',
          fallbackKey: '-1002417838700',
          pairId: pair.id,
        }),
        expect.stringContaining('fell back to the chat-level pair'),
      )
    })

    it('still drops a topic message when neither the topic nor the chat is paired', async () => {
      threadIdExtractorState.threadId = 4731n
      findPairByTGWithChatType.mockResolvedValue(undefined)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)

      await handler(createTgMessage({ id: 9002, chat: { id: -1002417838700 } }))

      // 两次查找都 miss：精确 key + 群级 key
      expect(findPairByTGWithChatType).toHaveBeenCalledTimes(2)
      expect(telegramMessageHandlerMocks.instances.at(-1).handleTGMessage).not.toHaveBeenCalled()
      expect(loggerMocks.debug).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('fell back to the chat-level pair'),
      )
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: '-1002417838700',
          threadId: '4731',
          msgId: '9002',
          allowFallback: false,
          topicChatFallbackTried: true,
          droppedTotal: 1,
        }),
        expect.stringContaining('no QQ pair'),
      )
    })

    it('keeps the plain-reply path unchanged when the message carries no topic', async () => {
      const pair = createPair()
      threadIdExtractorState.threadId = undefined
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)

      await handler(createTgMessage({ id: 9003 }))

      // 没有话题语义 → 只查一次，参数与修复前完全一致（allowFallback = !threadId = true）
      expect(findPairByTGWithChatType).toHaveBeenCalledTimes(1)
      expect(findPairByTGWithChatType).toHaveBeenCalledWith(
        expect.anything(),
        -100400n,
        undefined,
        true,
      )
      // 也不该出现「回落」的 debug
      expect(loggerMocks.debug).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('fell back to the chat-level pair'),
      )
      expect(telegramMessageHandlerMocks.instances.at(-1).handleTGMessage).toHaveBeenCalledTimes(1)
    })

    /* ---- 无配对不再静默丢弃 ---- */

    function createHintTgBot(options: { sendFails?: boolean, reaction?: any } = {}) {
      const sendMessage = options.sendFails
        ? mock().mockRejectedValue(new Error('CHAT_WRITE_FORBIDDEN'))
        : mock().mockResolvedValue({ id: 1 })
      const tgBot = {
        ...createTgBot(),
        getChat: mock().mockResolvedValue({ sendMessage }),
        ...(options.reaction ? { client: { sendReaction: options.reaction } } : {}),
      } as any
      return { tgBot, sendMessage }
    }

    it('warns with full context and sends a visible receipt when no pair is bound', async () => {
      findPairByTGWithChatType.mockResolvedValue(undefined)
      const { tgBot, sendMessage } = createHintTgBot()
      const { tgBot: bot } = buildFeature(createInstance(), tgBot)
      const handler = getTgHandler(bot)

      await handler(createTgMessage({
        id: 66127,
        chat: { id: -1002658577865 },
        sender: { id: 7, displayName: 'YG', username: 'yg' },
      }))

      // 1) 默认 LOG_LEVEL=info 下也能看见：warn + 定位字段
      expect(loggerMocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: '-1002658577865',
          msgId: '66127',
          threadId: 'none',
          senderId: '7',
          senderName: 'YG',
          allowFallback: true,
          droppedTotal: 1,
        }),
        expect.stringContaining('no QQ pair'),
      )
      // 2) 发送者拿到回执
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(String(sendMessage.mock.calls[0][0])).toContain('未绑定 QQ 群')
      // 3) 回执挂在原消息上，上下文不丢
      expect(sendMessage.mock.calls[0][1]).toMatchObject({ replyTo: 66127 })
    })

    it('hints at most once per chat inside the 5-minute window, but keeps warning', async () => {
      findPairByTGWithChatType.mockResolvedValue(undefined)
      const { tgBot, sendMessage } = createHintTgBot()
      const { tgBot: bot } = buildFeature(createInstance(), tgBot)
      const handler = getTgHandler(bot)

      await handler(createTgMessage({ id: 1 }))
      await handler(createTgMessage({ id: 2 }))
      await handler(createTgMessage({ id: 3 }))

      expect(sendMessage).toHaveBeenCalledTimes(1)
      // 日志不跟着用户提示去重：三条丢弃都有记录（第三条带 droppedTotal: 3）
      const warns = loggerMocks.warn.mock.calls.filter((call: any[]) => String(call[1]).includes('no QQ pair'))
      expect(warns).toHaveLength(3)
      expect(warns.at(-1)[0]).toMatchObject({ droppedTotal: 3 })
    })

    it('hints again once the 5-minute window has passed', async () => {
      findPairByTGWithChatType.mockResolvedValue(undefined)
      const { tgBot, sendMessage } = createHintTgBot()
      const { tgBot: bot } = buildFeature(createInstance(), tgBot)
      const handler = getTgHandler(bot)

      const realNow = Date.now
      try {
        let now = realNow()
        Date.now = () => now

        await handler(createTgMessage({ id: 1 }))
        await handler(createTgMessage({ id: 2 }))
        expect(sendMessage).toHaveBeenCalledTimes(1)

        now += (5 * 60 * 1000) + 1
        await handler(createTgMessage({ id: 3 }))
        expect(sendMessage).toHaveBeenCalledTimes(2)
      }
      finally {
        Date.now = realNow
      }
    })

    it('falls back to a reaction when the receipt cannot be replied', async () => {
      findPairByTGWithChatType.mockResolvedValue(undefined)
      const sendReaction = mock().mockResolvedValue(undefined)
      const { tgBot } = createHintTgBot({ sendFails: true, reaction: sendReaction })
      const { tgBot: bot } = buildFeature(createInstance(), tgBot)
      const handler = getTgHandler(bot)

      await handler(createTgMessage({ id: 55 }))

      expect(sendReaction).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: -100400, message: 55, emoji: '❌' }),
      )
    })

    it('skips command messages starting with /', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)
      await handler(createTgMessage({ text: '/help args' }))
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({ text: '/help args' }),
        expect.stringContaining('Skipping command'),
      )
    })

    it('skips when forward mode TG→QQ is disabled', async () => {
      const pair = createPair({ forwardMode: '10' }) // QQ→TG enabled, TG→QQ disabled
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)
      await handler(createTgMessage())
      expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('TG->QQ disabled'))
    })

    it('publishes plugin and gateway events for TG messages', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)
      await handler(createTgMessage())
      expect(eventPublisherMocks.publishMessage).toHaveBeenCalled()
      expect(eventPublisherMocks.publishMessageCreated).toHaveBeenCalled()
    })

    it('recalls mapped QQ message before reposting edited TG messages', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot, qqClient } = buildFeature()
      const mapper = mapperMocks.instances[0]
      mapper.findQqSource.mockResolvedValueOnce({ seq: 4321 })

      const handler = getEditedTgHandler(tgBot)
      await handler(createTgMessage({ id: 1001, text: 'edited' }))

      expect(qqClient.recallMessage).toHaveBeenCalledWith('4321')
      expect(db.update).toHaveBeenCalledWith(schema.message)
    })

    it('treats edited /rm as recall command without reposting to QQ', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot, qqClient } = buildFeature()
      const mapper = mapperMocks.instances[0]
      mapper.findQqSource.mockResolvedValueOnce({ seq: 4321 })
      const deleteMessages = mock().mockResolvedValue(undefined)
      tgBot.getChat.mockResolvedValueOnce({ deleteMessages })

      const handler = getEditedTgHandler(tgBot)
      await handler(createTgMessage({ id: 1001, text: '/rm@bot' }))

      expect(qqClient.recallMessage).toHaveBeenCalledWith('4321')
      expect(deleteMessages).toHaveBeenCalledWith([1001])
      expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
    })
  })

  /* ---- poke event ---- */
  describe('handlePokeEvent', () => {
    it('skips when work mode not configured', async () => {
      hasConfiguredWorkMode.mockReturnValue(false)
      const { qqClient } = buildFeature()
      qqClient.emit('poke', '20002', '10001', '10002')
      await waitFor(() => {
        expect(MessageUtils.replyTG).not.toHaveBeenCalled()
      })
    })

    it('skips when no pair for the group', async () => {
      findPairByQQWithChatType.mockResolvedValue(undefined)
      const { qqClient } = buildFeature()
      qqClient.emit('poke', '20002', '10001', '10002')
      await waitFor(() => {
        expect(MessageUtils.replyTG).not.toHaveBeenCalled()
      })
    })

    it('skips when forward mode QQ→TG is disabled', async () => {
      const pair = createPair({ forwardMode: '01' })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('poke', '20002', '10001', '10002')
      await waitFor(() => {
        expect(MessageUtils.replyTG).not.toHaveBeenCalled()
      })
    })

    it('forwards poke event with member names', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('poke', '20002', '10001', '10002')
      await waitFor(() => {
        expect(MessageUtils.replyTG).toHaveBeenCalledWith(
          expect.anything(),
          BigInt('-100400'),
          expect.stringContaining('戳了戳'),
          undefined,
          1,
        )
      })
    })

    it('uses the QQ-supplied action word instead of a hard-coded 戳了戳', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('poke', '20002', '10001', '10002', { subType: 'poke', action: '拍了拍' })
      await waitFor(() => {
        expect(MessageUtils.replyTG).toHaveBeenCalledWith(
          expect.anything(),
          BigInt('-100400'),
          expect.stringContaining('拍了拍'),
          undefined,
          1,
        )
      })
      const sent = (MessageUtils.replyTG as any).mock.calls.at(-1)[2] as string
      expect(sent).not.toContain('戳了戳')
    })

    it('falls back to the raw action text when the word is unknown', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('poke', '20002', '10001', '10002', { action: '咚咚咚' })
      await waitFor(() => {
        expect(MessageUtils.replyTG).toHaveBeenCalledWith(
          expect.anything(),
          BigInt('-100400'),
          expect.stringContaining('咚咚咚'),
          undefined,
          1,
        )
      })
    })

    it('maps 抱了抱 / 摸了摸头 and defaults to 戳了戳 without any meta', () => {
      const { feature } = buildFeature()
      const word = (meta?: any) => (feature as any).resolvePokeActionWord(meta)

      expect(word({ action: '抱了抱' })).toBe('抱了抱')
      expect(word({ action: '摸了摸头' })).toBe('摸了摸头')
      expect(word({ subType: 'poked' })).toBe('戳了戳')
      expect(word(undefined)).toBe('戳了戳')
      expect(word({ action: '' })).toBe('戳了戳')
    })

    it('shows self-poke text when operator equals target', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.emit('poke', '20002', '10001', '10001')
      await waitFor(() => {
        expect(MessageUtils.replyTG).toHaveBeenCalledWith(
          expect.anything(),
          BigInt('-100400'),
          expect.stringContaining('poked themselves'),
          undefined,
          1,
        )
      })
    })
  })

  /* ---- friend increase ---- */
  describe('handleFriendIncrease', () => {
    it('notifies owner in personal mode with buttons instead of a command', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('friend.increase', { id: '55555', name: 'NewFriend' })
      await waitFor(() => {
        expect(tgBot.sendText).toHaveBeenCalled()
      })

      const [chatId, text, params] = tgBot.sendText.mock.calls.at(-1)!
      expect(String(chatId)).toBe(String(Number('owner-tg-123')))
      expect(text).toContain('新 QQ 好友')
      expect(text).toContain('55555')
      // 正文里不再要求用户手打命令
      expect(text).not.toContain('/addfriend')
      // 按钮与 /addgroup /addfriend 选择器同一套 inline keyboard
      const labels = params.replyMarkup.buttons.map((row: any[]) => row[0].text)
      expect(labels).toEqual(['创建关联群', '忽略'])
      const data = new TextDecoder().decode(params.replyMarkup.buttons[0][0].data)
      expect(data.startsWith('qqown:1:bind:')).toBe(true)
    })

    it('skips in non-personal mode', async () => {
      const inst = createInstance({ workMode: 'group' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('friend.increase', { id: '55555' })
      await waitFor(() => {
        expect(tgBot.sendText).not.toHaveBeenCalled()
      })
    })

    it('skips when no owner is set', async () => {
      const inst = createInstance({ workMode: 'personal', owner: undefined })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('friend.increase', { id: '55555' })
      await waitFor(() => {
        expect(tgBot.sendText).not.toHaveBeenCalled()
      })
    })
  })

  /* ---- group increase ---- */
  describe('handleGroupIncrease', () => {
    it('notifies owner when bot itself joins a new group', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('group.increase', '30003', { id: '88888' }) // self uin
      await waitFor(() => {
        expect(tgBot.sendText).toHaveBeenCalled()
      })

      const [, text, params] = tgBot.sendText.mock.calls.at(-1)!
      expect(text).toContain('新 QQ 群')
      expect(text).toContain('30003')
      expect(text).not.toContain('/addgroup')
      const labels = params.replyMarkup.buttons.map((row: any[]) => row[0].text)
      expect(labels).toEqual(['创建关联群', '忽略'])
    })

    it('skips when a non-self member joins', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('group.increase', '30003', { id: '99999' })
      await waitFor(() => {
        expect(tgBot.sendText).not.toHaveBeenCalled()
      })
    })

    it('skips in non-personal mode', async () => {
      const inst = createInstance({ workMode: 'group' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('group.increase', '30003', { id: '88888' })
      await waitFor(() => {
        expect(tgBot.sendText).not.toHaveBeenCalled()
      })
    })
  })

  describe('personal lifecycle cleanup (delegated to PairLifecycleService)', () => {
    it('deletes personal friend binding via PairLifecycleService when the QQ friend is deleted', async () => {
      dbMocks.selectRows = [{
        id: 10,
        qqChatType: 'private',
        qqRoomId: BigInt(55555),
        tgChatId: BigInt(-100555),
        tgThreadId: null,
        flags: 0,
        qqDisplayName: 'Friend555',
      }]
      const inst = createInstance({ workMode: 'personal', owner: 123456 })
      const { qqClient, tgBot } = buildFeature(inst)
      ;(db.execute as any).mockResolvedValueOnce([{ id: 10 }])

      qqClient.emit('friend.decrease', '55555')

      await waitFor(() => {
        expect(db.execute).toHaveBeenCalled()
        expect(inst.forwardPairs.reload).toHaveBeenCalled()
        expect(tgBot.sendText).toHaveBeenCalledWith(
          123456,
          expect.stringContaining('55555'),
          expect.anything(),
        )
      })
    })

    it('deletes personal group binding via PairLifecycleService only when the bot itself leaves or group disbands', async () => {
      dbMocks.selectRows = [{
        id: 11,
        qqChatType: 'group',
        qqRoomId: BigInt(30003),
        tgChatId: BigInt(-10030003),
        tgThreadId: null,
        flags: 0,
        qqDisplayName: 'Group30003',
      }]
      const inst = createInstance({ workMode: 'personal', owner: 123456 })
      const { qqClient, tgBot } = buildFeature(inst)
      ;(db.execute as any).mockResolvedValueOnce([{ id: 11 }])

      qqClient.emit('group.decrease', '30003', '99999')
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(db.execute).not.toHaveBeenCalled()

      qqClient.emit('group.decrease', '30003', '88888')

      await waitFor(() => {
        expect(db.execute).toHaveBeenCalled()
        expect(inst.forwardPairs.reload).toHaveBeenCalled()
        expect(tgBot.sendText).toHaveBeenCalledWith(
          123456,
          expect.stringContaining('30003'),
          expect.anything(),
        )
      })
    })

    it('skips friend decrease when no pair is found in DB', async () => {
      dbMocks.selectRows = []
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient } = buildFeature(inst)

      qqClient.emit('friend.decrease', '55555')
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(db.execute).not.toHaveBeenCalled()
    })

    it('handles friend decrease DB error gracefully', async () => {
      dbMocks.selectRows = [{
        id: 10,
        qqChatType: 'private',
        qqRoomId: BigInt(55555),
        tgChatId: BigInt(-100555),
        tgThreadId: null,
        flags: 0,
        qqDisplayName: 'Friend',
      }]
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient } = buildFeature(inst)
      ;(db.execute as any).mockRejectedValueOnce(new Error('DB error'))

      qqClient.emit('friend.decrease', '55555')
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ uin: '55555' }),
          '[PairLifecycle] friend decrease cleanup failed',
        )
      })
    })

    it('skips group decrease when no pair is found in DB', async () => {
      dbMocks.selectRows = []
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient } = buildFeature(inst)

      qqClient.emit('group.decrease', '30003', '88888')
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(db.execute).not.toHaveBeenCalled()
    })

    it('handles group decrease DB error gracefully', async () => {
      dbMocks.selectRows = [{
        id: 11,
        qqChatType: 'group',
        qqRoomId: BigInt(30003),
        tgChatId: BigInt(-10030003),
        tgThreadId: null,
        flags: 0,
        qqDisplayName: 'Group',
      }]
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient } = buildFeature(inst)
      ;(db.execute as any).mockRejectedValueOnce(new Error('DB error'))

      qqClient.emit('group.decrease', '30003', '88888')
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.objectContaining({ groupId: '30003' }),
          '[PairLifecycle] group decrease cleanup failed',
        )
      })
    })
  })

  describe('handleInputStatus', () => {
    it('forwards QQ typing status to the mapped Telegram chat', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const tgChat = { setTyping: mock().mockResolvedValue(undefined) }
      const { qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue(tgChat)

      qqClient.emit('input.status', { chatId: '20002', chatType: 'group', typing: true })

      await waitFor(() => {
        expect(tgChat.setTyping).toHaveBeenCalledWith('typing')
      })

      qqClient.emit('input.status', { chatId: '20002', chatType: 'group', typing: false })

      await waitFor(() => {
        expect(tgChat.setTyping).toHaveBeenCalledWith('cancel')
      })
    })

    it('skips when work mode is not configured', async () => {
      hasConfiguredWorkMode.mockReturnValue(false)
      const { qqClient } = buildFeature()
      qqClient.emit('input.status', { chatId: '20002', chatType: 'private', typing: true })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(findPairByQQWithChatType).not.toHaveBeenCalled()
    })

    it('skips when pair is not found', async () => {
      findPairByQQWithChatType.mockResolvedValue(undefined)
      const { qqClient, tgBot } = buildFeature()
      qqClient.emit('input.status', { chatId: '20002', chatType: 'private', typing: true })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(tgBot.getChat).not.toHaveBeenCalled()
    })

    it('skips when QQ to TG forward is disabled', async () => {
      const pair = createPair({ forwardMode: '01' })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient, tgBot } = buildFeature()
      qqClient.emit('input.status', { chatId: '20002', chatType: 'private', typing: true })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(tgBot.getChat).not.toHaveBeenCalled()
    })

    it('handles error gracefully when getChat fails', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockRejectedValue(new Error('Network error'))

      qqClient.emit('input.status', { chatId: '20002', chatType: 'group', typing: true })

      await waitFor(() => {
        expect(loggerMocks.debug).toHaveBeenCalledWith(
          expect.any(Error),
          expect.stringContaining('Failed to forward QQ input status to TG')
        )
      })
    })
  })

  /* ---- renderContent ---- */
  describe('renderContent', () => {
    it('renders various content types', () => {
      const { feature } = buildFeature()
      const render = (feature as any).renderContent.bind(feature)

      expect(render({ type: 'text', data: { text: 'hello\\nworld' } })).toBe('hello\nworld')
      expect(render({ type: 'image', data: {} })).toBe('[图片]')
      expect(render({ type: 'video', data: {} })).toBe('[视频]')
      expect(render({ type: 'audio', data: {} })).toBe('[语音]')
      expect(render({ type: 'file', data: { filename: 'test.pdf' } })).toBe('[文件:test.pdf]')
      expect(render({ type: 'file', data: {} })).toBe('[文件:文件]')
      expect(render({ type: 'at', data: { userName: 'Alice' } })).toBe('@Alice')
      expect(render({ type: 'at', data: { userId: '123' } })).toBe('@123')
      // 与 QQ→TG 同一套判定：@全体成员 不是真实 UIN，别把 `all`/`-1` 当地址发出去
      expect(render({ type: 'at', data: { userId: 'all', userName: '全体成员', isAll: true } })).toBe('@全体成员')
      expect(render({ type: 'at', data: { userId: '-1' } })).toBe('@全体成员')
      // 表情名走共享名字表（旧私有副本只认 data.text），TG→QQ 一侧不挂 t.me 链接
      expect(render({ type: 'face', data: { text: '😊' } })).toBe('[😊]')
      expect(render({ type: 'face', data: { id: 349 } })).toBe('[/坚强]')
      expect(render({ type: 'face', data: {} })).toBe('[表情]')
      // 引用只出「昵称 + 摘要」，**绝不印数字 id**：旧私有副本这里是 `(回复 42:ref)` / `(回复 42)`
      expect(render({ type: 'reply', data: { messageId: '42', text: 'ref' } })).toBe('(回复：ref…)')
      expect(render({ type: 'reply', data: { messageId: '42' } })).toBe('(回复了一条消息)')
      expect(render({ type: 'reply', data: { messageId: '42', senderName: '张三', text: 'ref' } })).toBe('(回复 张三：ref…)')
      expect(render({ type: 'forward', data: { messages: [1, 2, 3] } })).toBe('[转发消息x3]')
      expect(render({ type: 'forward', data: { id: 'resid', messages: [] } })).toBe('[转发消息]')
      expect(render({ type: 'forward', data: {} })).toBe('[转发消息]')
      expect(render({ type: 'location', data: { title: 'Home', latitude: 30.5, longitude: 120.1 } })).toBe('[位置:Home 30.5,120.1]')
      expect(render({ type: 'unknown', data: {} })).toBe('[unknown]')
    })

    it('输出里不出现任何消息数字 id（引用/未知段全覆盖）', () => {
      const { feature } = buildFeature()
      const render = (feature as any).renderContent.bind(feature)
      const OUT = [
        render({ type: 'reply', data: { messageId: '728491635', senderName: '张三', text: '你好' } }),
        render({ type: 'reply', data: { messageId: '728491635' } }),
        render({ type: 'text', data: { text: '' } }),
        render({ type: 'face', data: {} }),
      ]
      for (const out of OUT) {
        expect(out).not.toContain('728491635')
        expect(out).not.toMatch(/回复\s*\d/)
      }
    })
  })

  /* ---- getForwardMode / getNicknameMode ---- */
  describe('mode helpers', () => {
    it('uses pair forwardMode when set, otherwise env default', () => {
      const { feature } = buildFeature()
      const getMode = (feature as any).getForwardMode.bind(feature)
      expect(getMode(createPair({ forwardMode: '01' }))).toBe('01')
      expect(getMode(createPair({ forwardMode: null }))).toBe('11') // env default
    })

    it('uses personal mode default for nicknameMode when unset', () => {
      const inst = createInstance({ workMode: 'personal' })
      const { feature } = buildFeature(inst)
      const getMode = (feature as any).getNicknameMode.bind(feature)
      // '10' = QQ→TG rich header 开（TG 侧全显示成 bot，必须标原发言人）
      //      / TG→QQ 文字头关（userbot 自己的号发消息，QQ 原生就显示本人）
      expect(getMode(createPair({ nicknameMode: null }))).toBe('10')
      expect(getMode(createPair({ nicknameMode: '01' }))).toBe('01')
    })
  })

  /* ---- isSelfQQMessage ---- */
  describe('isSelfQQMessage', () => {
    it('identifies self messages by uin match', () => {
      const { feature } = buildFeature()
      const isSelf = (feature as any).isSelfQQMessage.bind(feature)
      expect(isSelf(createQqMessage({ sender: { id: '88888', name: 'Bot' } }))).toBe(true)
      expect(isSelf(createQqMessage({ sender: { id: '99999', name: 'Other' } }))).toBe(false)
      expect(isSelf(createQqMessage({ sender: { id: '', name: '' } }))).toBe(false)
    })
  })

  /* ---- extractFloodWaitSeconds ---- */
  describe('extractFloodWaitSeconds', () => {
    it('extracts seconds from FLOOD_WAIT error messages', () => {
      const { feature } = buildFeature()
      const extract = (feature as any).extractFloodWaitSeconds.bind(feature)
      expect(extract(new Error('FLOOD_WAIT_30'))).toBe(30)
      expect(extract(new Error('A wait of 15 seconds'))).toBe(15)
      expect(extract(new Error('Some other error'))).toBeNull()
      expect(extract(null)).toBeNull()
    })
  })

  /* ---- toPluginSegments ---- */
  describe('toPluginSegments', () => {
    it('converts various content types to plugin segments', () => {
      const { feature } = buildFeature()
      const convert = (feature as any).toPluginSegments.bind(feature)

      const result = convert([
        { type: 'text', data: { text: 'hi' } },
        { type: 'at', data: { userId: '123', userName: 'Alice' } },
        { type: 'reply', data: { messageId: '42' } },
        { type: 'image', data: { url: 'https://img.test/a.jpg' } },
        { type: 'video', data: { file: '/tmp/v.mp4' } },
        { type: 'audio', data: { url: 'https://audio.test/a.mp3' } },
        { type: 'file', data: { url: 'https://f.test/f.zip', filename: 'f.zip' } },
        { type: 'forward', data: { messages: [{ sender: { id: '1', name: 'A' }, content: [{ type: 'text', data: { text: 'nested' } }] }] } },
        { type: 'custom', data: { foo: 'bar' } },
        null,
      ], 'qq')

      expect(result).toHaveLength(9) // null is skipped
      expect(result[0]).toEqual({ type: 'text', data: { text: 'hi' } })
      expect(result[1].type).toBe('at')
      expect(result[1].data.userName).toBe('Alice')
      expect(result[2]).toEqual({ type: 'reply', data: { messageId: '42' } })
      expect(result[3].type).toBe('image')
      expect(result[4].type).toBe('video')
      expect(result[5].type).toBe('audio')
      expect(result[6].type).toBe('file')
      expect(result[6].data.name).toBe('f.zip')
      expect(result[7].type).toBe('forward')
      expect(result[7].data.messages).toHaveLength(1)
      expect(result[8]).toEqual({ type: 'raw', data: { platform: 'qq', content: { type: 'custom', data: { foo: 'bar' } } } })
    })
  })

  /* ---- contentToText ---- */
  describe('contentToText', () => {
    it('converts string content directly', () => {
      const { feature } = buildFeature()
      const toText = (feature as any).contentToText.bind(feature)
      expect(toText('plain text')).toBe('plain text')
    })

    it('converts array of segments to text', () => {
      const { feature } = buildFeature()
      const toText = (feature as any).contentToText.bind(feature)
      expect(toText([
        { type: 'text', data: { text: 'hello ' } },
        { type: 'at', data: { userName: 'Bob' } },
        'raw string',
        null,
      ])).toBe('hello @Bobraw string')
    })

    it('handles non-array non-string content', () => {
      const { feature } = buildFeature()
      const toText = (feature as any).contentToText.bind(feature)
      expect(toText(undefined)).toBe('')
      expect(toText(42)).toBe('42')
    })
  })

  /* ---- destroy ---- */
  describe('destroy', () => {
    it('removes all listeners and stops services', () => {
      const { feature, qqClient, tgBot } = buildFeature()
      feature.destroy()
      expect(qqClient.off).toHaveBeenCalledWith('message', expect.any(Function))
      expect(qqClient.off).toHaveBeenCalledWith('poke', expect.any(Function))
      expect(qqClient.off).toHaveBeenCalledWith('friend.increase', expect.any(Function))
      expect(qqClient.off).toHaveBeenCalledWith('friend.decrease', expect.any(Function))
      expect(qqClient.off).toHaveBeenCalledWith('group.increase', expect.any(Function))
      expect(qqClient.off).toHaveBeenCalledWith('group.decrease', expect.any(Function))
      expect(qqClient.off).toHaveBeenCalledWith('input.status', expect.any(Function))
      expect(tgBot.removeNewMessageEventHandler).toHaveBeenCalled()
      expect(tgBot.removeEditedMessageEventHandler).toHaveBeenCalled()
    })
  })

  /* ---- sleep / getMinSendIntervalMs ---- */
  describe('internal utilities', () => {
    it('sleep resolves immediately for ms <= 0', async () => {
      const { feature } = buildFeature()
      const sleep = (feature as any).sleep.bind(feature)
      await expect(sleep(0)).resolves.toBeUndefined()
      await expect(sleep(-1)).resolves.toBeUndefined()
    })

    it('getMinSendIntervalMs returns 0 in test environment', () => {
      const { feature } = buildFeature()
      const getInterval = (feature as any).getMinSendIntervalMs.bind(feature)
      expect(getInterval()).toBe(0)
    })
  })

  /* ---- handleModeCommand ---- */
  describe('handleModeCommand', () => {
    function buildModeCommandMsg(overrides: Record<string, unknown> = {}) {
      return {
        id: 'mode-msg-1',
        platform: 'telegram',
        chat: { id: '-100400', type: 'group' },
        sender: { id: '100', name: 'Admin' },
        content: [{ type: 'text', data: { text: '/mode nickname 10' } }],
        timestamp: Date.now(),
        metadata: { raw: {} },
        ...overrides,
      } as any
    }

    it('rejects non-admin users', async () => {
      MessageUtils.isAdmin.mockReturnValue(false)
      const { feature } = buildFeature()
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), ['nickname', '10'])
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('没有权限'),
        undefined,
        1,
      )
    })

    it('shows usage when args are missing', async () => {
      const { feature } = buildFeature()
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), [])
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('用法'),
        undefined,
        1,
      )
    })

    it('shows usage when value format is invalid', async () => {
      const { feature } = buildFeature()
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), ['nickname', '99'])
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('用法'),
        undefined,
        1,
      )
    })

    it('reports error when pair not found', async () => {
      const inst = createInstance()
      inst.forwardPairs.findByTG = mock().mockReturnValue(undefined)
      const { feature } = buildFeature(inst)
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), ['nickname', '10'])
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('未找到'),
        undefined,
        1,
      )
    })

    it('updates nickname mode successfully', async () => {
      const pair = createPair({ forwardMode: '11', nicknameMode: '11' })
      const inst = createInstance()
      inst.forwardPairs.findByTG = mock().mockReturnValue(pair)
      const { feature } = buildFeature(inst)
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), ['nickname', '10'])
      expect(pair.nicknameMode).toBe('10')
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('昵称显示模式已更新为: 10'),
        undefined,
        1,
      )
    })

    it('updates forward mode successfully', async () => {
      const pair = createPair({ forwardMode: '11', nicknameMode: '11' })
      const inst = createInstance()
      inst.forwardPairs.findByTG = mock().mockReturnValue(pair)
      const { feature } = buildFeature(inst)
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), ['forward', '01'])
      expect(pair.forwardMode).toBe('01')
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('转发模式已更新为: 01'),
        undefined,
        1,
      )
    })

    it('rejects unknown mode type', async () => {
      const pair = createPair()
      const inst = createInstance()
      inst.forwardPairs.findByTG = mock().mockReturnValue(pair)
      const { feature } = buildFeature(inst)
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), ['unknown', '10'])
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('未知模式类型'),
        undefined,
        1,
      )
    })

    it('handles db update error', async () => {
      const pair = createPair({ forwardMode: '11' })
      const inst = createInstance()
      inst.forwardPairs.findByTG = mock().mockReturnValue(pair)
      const { feature } = buildFeature(inst)
      // Make db.update().set().where() throw
      const { db: dbMock } = await import('@napgram/db-kit')
      ;(dbMock.update as any).mockReturnValueOnce({
        set: mock().mockReturnValue({
          where: mock().mockRejectedValue(new Error('DB error')),
        }),
      })
      const handleMode = (feature as any).handleModeCommand.bind(feature)
      await handleMode(buildModeCommandMsg(), ['nickname', '10'])
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        '-100400',
        expect.stringContaining('更新失败'),
        undefined,
        1,
      )
    })
  })

  /* ---- executeTelegramSendWithRetry ---- */
  describe('executeTelegramSendWithRetry', () => {
    it('retries on FLOOD_WAIT errors', async () => {
      const { feature } = buildFeature()
      // Mock sleep to avoid real delays
      const sleepSpy = spyOn(feature as any, 'sleep').mockResolvedValue(undefined)
      const exec = (feature as any).executeTelegramSendWithRetry.bind(feature)
      let callCount = 0
      const task = mock().mockImplementation(async () => {
        callCount++
        if (callCount < 3)
          throw new Error('FLOOD_WAIT_5')
        return 'ok'
      })
      const result = await exec(task)
      expect(result).toBe('ok')
      expect(task).toHaveBeenCalledTimes(3)
      expect(sleepSpy).toHaveBeenCalled()
      sleepSpy.mockRestore()
    })

    it('throws after max attempts on FLOOD_WAIT', async () => {
      const { feature } = buildFeature()
      spyOn(feature as any, 'sleep').mockResolvedValue(undefined)
      const exec = (feature as any).executeTelegramSendWithRetry.bind(feature)
      const task = mock().mockRejectedValue(new Error('FLOOD_WAIT_30'))
      await expect(exec(task)).rejects.toThrow('FLOOD_WAIT_30')
      expect(task).toHaveBeenCalledTimes(3)
    })

    it('throws immediately on non-FLOOD errors', async () => {
      const { feature } = buildFeature()
      const exec = (feature as any).executeTelegramSendWithRetry.bind(feature)
      const task = mock().mockRejectedValue(new Error('Network error'))
      await expect(exec(task)).rejects.toThrow('Network error')
      expect(task).toHaveBeenCalledTimes(1)
    })
  })

  /* ---- 重试边界：单次 API 调用，不是整条消息 ---- */
  describe('FLOOD_WAIT 重试边界（只重放失败的那一次调用）', () => {
    it('enqueueTelegramSend 不再整条重跑：任务只执行一次', async () => {
      const { feature } = buildFeature()
      spyOn(feature as any, 'sleep').mockResolvedValue(undefined)
      const task = mock().mockRejectedValue(new Error('FLOOD_WAIT_5'))

      await expect((feature as any).enqueueTelegramSend(task)).rejects.toThrow('FLOOD_WAIT_5')
      // 以前这里会被 executeTelegramSendWithRetry 重跑 3 次 → 整条消息（卡片/相册）重发 3 遍
      expect(task).toHaveBeenCalledTimes(1)
    })

    it('wrapTelegramChatWithFloodRetry 把「单次调用重试」交给 withFloodWaitRetry', async () => {
      const { feature } = buildFeature()
      spyOn(feature as any, 'sleep').mockResolvedValue(undefined)
      const chat = { id: -100, sendMessage: mock() }
      telegramSenderMocks.wrapChat.mockImplementation((target: any) => target)

      const wrapped = (feature as any).wrapTelegramChatWithFloodRetry(chat)

      expect(wrapped).toBe(chat)
      expect(telegramSenderMocks.wrapChat).toHaveBeenCalledTimes(1)
      expect(telegramSenderMocks.wrapChat.mock.calls[0][0]).toBe(chat)

      // 传下去的 retry 就是 executeTelegramSendWithRetry：FLOOD_WAIT 会重试，其它错误直接抛
      const retry = telegramSenderMocks.wrapChat.mock.calls[0][1]
      const floodTask = mock()
        .mockRejectedValueOnce(new Error('FLOOD_WAIT_3'))
        .mockResolvedValue({ id: 7 })
      await expect(retry(floodTask)).resolves.toEqual({ id: 7 })
      expect(floodTask).toHaveBeenCalledTimes(2)

      const brokenTask = mock().mockRejectedValue(new Error('NETWORK_TIMEOUT'))
      await expect(retry(brokenTask)).rejects.toThrow('NETWORK_TIMEOUT')
      expect(brokenTask).toHaveBeenCalledTimes(1)
    })

    it('handleQQMessage 用套了重试的 chat 调 sendToTelegram', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient } = buildFeature()
      const wrappedMarker = { id: -100, marker: 'wrapped' }
      telegramSenderMocks.wrapChat.mockImplementation(() => wrappedMarker)

      qqClient.emit('message', createQqMessage({ id: 'wrapped-chat-1' }))
      await waitFor(() => {
        expect(feature.telegramSender.sendToTelegram).toHaveBeenCalled()
      })

      // 真正发消息的 chat 必须是套过重试的那一个（不是裸 chat）
      expect(feature.telegramSender.sendToTelegram.mock.calls[0][0]).toBe(wrappedMarker)
    })
  })

  /* ---- handleFriendIncrease error path ---- */
  describe('handleFriendIncrease errors', () => {
    it('warns when the owner notice cannot be sent', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      tgBot.sendText.mockRejectedValueOnce(new Error('TG down'))
      qqClient.emit('friend.increase', { id: '55555', name: 'NewFriend' })
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('通知发送失败'),
        )
      })
    })

    it('degrades to 未知好友 when the QQ friend lookup fails', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst, undefined, createQqClient({
        getFriendInfo: mock().mockRejectedValue(new Error('napcat down')),
      }))
      qqClient.emit('friend.increase', { id: '55555' })
      await waitFor(() => {
        expect(tgBot.sendText).toHaveBeenCalled()
        expect(tgBot.sendText.mock.calls.at(-1)![1]).toContain('未知好友')
      })
    })
  })

  /* ---- handleGroupIncrease error paths ---- */
  describe('handleGroupIncrease edge cases', () => {
    it('skips when work mode is not configured', async () => {
      hasConfiguredWorkMode.mockReturnValue(false)
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('group.increase', '30003', { id: '88888' })
      await waitFor(() => {
        expect(tgBot.sendText).not.toHaveBeenCalled()
      })
    })

    it('skips when no owner is set', async () => {
      const inst = createInstance({ workMode: 'personal', owner: undefined })
      const { qqClient } = buildFeature(inst)
      qqClient.emit('group.increase', '30003', { id: '88888' })
      await waitFor(() => {
        expect(MessageUtils.replyTG).not.toHaveBeenCalled()
      })
    })

    it('warns when the owner notice cannot be sent', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      tgBot.sendText.mockRejectedValueOnce(new Error('TG down'))
      qqClient.emit('group.increase', '30003', { id: '88888' })
      await waitFor(() => {
        expect(loggerMocks.warn).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('通知发送失败'),
        )
      })
    })

    it('uses getPersonalModeDiagnostics when workMode is not direct property', async () => {
      const inst = createInstance({
        workMode: undefined,
        getPersonalModeDiagnostics: mock().mockReturnValue({ workMode: 'personal' }),
      })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('group.increase', '30003', { id: '88888' })
      await waitFor(() => {
        expect(tgBot.sendText).toHaveBeenCalled()
        expect(tgBot.sendText.mock.calls.at(-1)![1]).toContain('新 QQ 群')
      })
    })
  })

  /* ---- 好友申请 / 入群邀请：按钮 + 审批 ---- */
  describe('request notifications with buttons', () => {
    function sentMarkup(tgBot: any) {
      const call = tgBot.sendText.mock.calls.at(-1)!
      return {
        chatId: call[0],
        text: call[1] as string,
        buttons: (call[2].replyMarkup.buttons as any[][]).map(row => ({
          text: row[0].text as string,
          data: new TextDecoder().decode(row[0].data as Uint8Array),
        })),
      }
    }

    function callbackHandler(tgBot: any): Function {
      return tgBot.dispatcher.onCallbackQuery.mock.calls[0][0]
    }

    function buildCallbackCtx(dataStr: string, userId = 'owner-tg-123') {
      return {
        dataStr,
        chat: { id: -1001 },
        messageId: 4321,
        user: { id: userId },
        answer: mock().mockResolvedValue(undefined),
      } as any
    }

    it('sends a friend request notice with 同意 / 拒绝 buttons', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-1', userId: '66666', comment: '我是小王', nickname: '小王', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const sent = sentMarkup(tgBot)
      expect(sent.text).toContain('收到好友申请')
      expect(sent.text).toContain('昵称: 小王')
      expect(sent.text).toContain('账号: 66666')
      expect(sent.text).toContain('附言: 我是小王')
      expect(sent.buttons.map(b => b.text)).toEqual(['同意', '拒绝'])
      expect(sent.buttons[0].data.startsWith('qqown:1:approve:')).toBe(true)
      expect(sent.buttons[1].data.startsWith('qqown:1:reject:')).toBe(true)
      // flag 不进 callback data（长 flag 会撞 64 字节上限）
      expect(sent.buttons[0].data).not.toContain('flag-1')
    })

    it('falls back to get_stranger_info for the nickname', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-2', userId: '77777', comment: '', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())
      expect(qqClient.getStrangerInfo).toHaveBeenCalledWith('77777')
      expect(sentMarkup(tgBot).text).toContain('昵称: StrangerNick')
    })

    it('approves a friend request when the owner clicks 同意', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-1', userId: '66666', comment: 'hi', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const approve = sentMarkup(tgBot).buttons[0]
      const ctx = buildCallbackCtx(approve.data)
      await callbackHandler(tgBot)(ctx)

      expect(qqClient.handleFriendRequest).toHaveBeenCalledWith('flag-1', true)
      expect(tgBot.client.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        message: 4321,
        text: expect.stringContaining('✅ 已同意'),
      }))
      // 处理完键盘被清掉（避免重复点击）
      expect(tgBot.client.editMessage.mock.calls.at(-1)![0].replyMarkup).toEqual({ type: 'inline', buttons: [] })
    })

    it('rejects a friend request when the owner clicks 拒绝', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-9', userId: '66666', comment: 'hi', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      await callbackHandler(tgBot)(buildCallbackCtx(sentMarkup(tgBot).buttons[1].data))

      expect(qqClient.handleFriendRequest).toHaveBeenCalledWith('flag-9', false)
      expect(tgBot.client.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining('❌ 已拒绝'),
      }))
    })

    it('ignores a second click on the same button', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-1', userId: '66666', comment: '', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const data = sentMarkup(tgBot).buttons[0].data
      const handler = callbackHandler(tgBot)
      await handler(buildCallbackCtx(data))
      const second = buildCallbackCtx(data)
      await handler(second)

      expect(qqClient.handleFriendRequest).toHaveBeenCalledTimes(1)
      expect(second.answer).toHaveBeenCalledWith({ text: '已经处理过了' })
    })

    it('refuses clicks from anyone but the instance owner', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-1', userId: '66666', comment: '', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const ctx = buildCallbackCtx(sentMarkup(tgBot).buttons[0].data, 'someone-else')
      await callbackHandler(tgBot)(ctx)

      expect(qqClient.handleFriendRequest).not.toHaveBeenCalled()
      expect(ctx.answer).toHaveBeenCalledWith({ text: '❌ 只有实例主人能操作', alert: true })
    })

    it('sends a group invite notice and approves it', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.group', {
        flag: 'grp-1',
        groupId: '30003',
        userId: '66666',
        subType: 'invite',
        comment: '进群吧',
        nickname: '小王',
        timestamp: Date.now(),
      })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const sent = sentMarkup(tgBot)
      expect(sent.text).toContain('收到入群邀请')
      expect(sent.text).toContain('群号: 30003')
      expect(sent.buttons.map(b => b.text)).toEqual(['同意', '拒绝'])

      await callbackHandler(tgBot)(buildCallbackCtx(sent.buttons[0].data))
      expect(qqClient.handleGroupRequest).toHaveBeenCalledWith('grp-1', 'invite', true)
      expect(tgBot.client.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining('✅ 已同意'),
      }))
    })

    it('skips request notices outside personal mode', async () => {
      const inst = createInstance({ workMode: 'group' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-1', userId: '66666', comment: '', timestamp: Date.now() })
      qqClient.emit('request.group', { flag: 'grp-1', groupId: '30003', userId: '66666', subType: 'add', comment: '', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).not.toHaveBeenCalled())
    })

    it('creates the pair when the owner clicks 创建关联群 on a new friend', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('friend.increase', { id: '55555', name: 'NewFriend' })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const bind = sentMarkup(tgBot).buttons[0]
      await callbackHandler(tgBot)(buildCallbackCtx(bind.data))

      const provisioner = personalPairProvisionerMocks.instances.at(-1) as any
      expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('55555', 'private', 'NewFriend')
      expect(tgBot.client.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining('已创建关联群'),
      }))
    })

    it('marks the notice as ignored and hides the keyboard', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('group.increase', '30003', { id: '88888' })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const ignore = sentMarkup(tgBot).buttons[1]
      await callbackHandler(tgBot)(buildCallbackCtx(ignore.data))

      expect(tgBot.client.editMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining('已忽略'),
        replyMarkup: { type: 'inline', buttons: [] },
      }))
    })

    it('leaves foreign callback data to other handlers', async () => {
      const inst = createInstance({ workMode: 'personal' })
      const { qqClient, tgBot } = buildFeature(inst)
      qqClient.emit('request.friend', { flag: 'flag-1', userId: '66666', comment: '', timestamp: Date.now() })
      await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())

      const ctx = buildCallbackCtx('addgrp:g:1234:abcdef')
      await callbackHandler(tgBot)(ctx)

      expect(ctx.answer).not.toHaveBeenCalled()
      expect(tgBot.client.editMessage).not.toHaveBeenCalled()
    })
  })

  /* ---- handleTgMessage error paths ---- */
  describe('handleTgMessage edge cases', () => {
    function getTgHandler(tgBot: any): Function {
      return tgBot.addNewMessageEventHandler.mock.calls[0][0]
    }

    it('handles messageConverter.fromTelegram throwing', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const messageConverter = (await import('@napgram/message-kit')).messageConverter as any
      messageConverter.fromTelegram.mockImplementationOnce(() => { throw new Error('convert error') })
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)
      // Should not throw, just logs debug
      await handler(createTgMessage())
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Failed to convert'),
      )
    })

    it('handles publishMessageCreated throwing', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      eventPublisherMocks.publishMessageCreated.mockRejectedValueOnce(new Error('publish error'))
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)
      await handler(createTgMessage())
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('publishMessageCreated (TG) failed'),
      )
    })
  })

  /* ---- remaining paths ---- */
  describe('remaining paths', () => {
    function getTgHandler(bot: any): Function {
      return bot.addNewMessageEventHandler.mock.calls[0][0]
    }
    function getEditedTgHandler(bot: any): Function {
      return bot.addEditedMessageEventHandler.mock.calls[0][0]
    }

    it('no longer registers /mode through the deprecated commands feature', () => {
      const commands = { registerCommand: mock() }
      // 第 5 个参数是为调用点签名兼容保留的弃用位：/mode 的定义已搬进
      // CommandCatalog（binding: 'mode'），执行体是 modeCommandHandler，
      // 由 CommandsFeature 在调用时惰性解析 —— 这里再 registerCommand 就是重复注册。
      const feature = new ForwardFeature(createInstance(), createTgBot(), createQqClient(), undefined, commands)
      expect(commands.registerCommand).not.toHaveBeenCalled()
      expect(typeof (feature as any).modeCommandHandler).toBe('function')
    })

    it('ignores the bot\'s own TG messages before any mapping work', async () => {
      const bot = { ...createTgBot(), me: { id: 55 } }
      const { tgBot } = buildFeature(createInstance(), bot)
      const handler = getTgHandler(tgBot)
      const msg = createTgMessage({ sender: { id: 55, displayName: 'Self' } })
      await handler(msg)
      expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('Ignored self TG message'))
      expect(findPairByTGWithChatType).not.toHaveBeenCalled()
    })

    it('forwards messages from other bots by default (RSS bot / other bridges)', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)

      await handler(createTgMessage({ sender: { id: 55, isBot: true, displayName: 'RSSBot' } }))

      // 只挡自己：其他 bot 的消息默认照转
      expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).toHaveBeenCalled()
      expect(loggerMocks.debug).not.toHaveBeenCalledWith(expect.stringContaining('Ignored other-bot'))
    })

    it('drops other bots only when DISABLE_FORWARD_OTHER_BOT is set on the pair', async () => {
      const pair = createPair({ flags: 512 })
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)

      await handler(createTgMessage({ sender: { id: 55, isBot: true, displayName: 'RSSBot' } }))

      expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
      expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('Ignored other-bot TG message'))
    })

    it('drops other bots when the instance-wide flag is set', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const instance = createInstance({ flags: 512 })
      const { tgBot } = buildFeature(instance)
      const handler = getTgHandler(tgBot)

      await handler(createTgMessage({ sender: { id: 55, isBot: true, displayName: 'RSSBot' } }))

      expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
    })

    it('silently skips TG service messages (chat title / pin) before any pair lookup', async () => {
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)

      // mtcute 的 service message：raw._ === 'messageService'，没有 content
      await handler(createTgMessage({ isService: true, text: undefined, sender: { id: 7, displayName: 'YG' } }))

      expect(findPairByTGWithChatType).not.toHaveBeenCalled()
      expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
      expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('Ignored TG service message'))
      // 也不能触发「未绑定 QQ 群」提示（否则改个群名就在 TG 里刷一条）
      expect(tgBot.getChat).not.toHaveBeenCalled()
    })

    it('TG 群升级成超级群：自动把配对改指新群，且不往 QQ 发任何东西', async () => {
      const { tgBot, qqClient } = buildFeature()
      const handler = getTgHandler(tgBot)
      applyTgChatMigration.mockResolvedValue({
        updated: [{ pairId: 3, instanceId: 1, qqRoomId: '20002', oldChatId: '-123456', newChatId: '-1001234567890' }],
        failed: [],
      })

      // 老群里的 `chat_migrate_to`：chat.id 还是旧群，action.id 指向新超级群
      await handler(createTgMessage({
        isService: true,
        text: undefined,
        chat: { id: -123456 },
        action: { type: 'chat_migrate_to', id: -1001234567890 },
        sender: { id: 7, displayName: 'YG' },
      }))

      expect(applyTgChatMigration).toHaveBeenCalledWith(expect.anything(), -123456n, -1001234567890n, { instanceId: 1 })
      expect(loggerMocks.info).toHaveBeenCalledWith(expect.stringContaining('已迁移到超级群'))
      // 服务消息本身没有正文：一条 QQ 消息都不该发出，也不该进普通转发链路
      expect(qqClient.sendMessage).not.toHaveBeenCalled()
      expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
    })

    it('迁移后自动更新失败：warn 一次，并回一条「请 /addgroup 重绑」的提示', async () => {
      const { tgBot, qqClient } = buildFeature()
      const handler = getTgHandler(tgBot)
      applyTgChatMigration.mockResolvedValue({
        updated: [],
        failed: [{ pairId: 3, error: '该 TG 会话已被实例 #9 绑定' }],
      })

      await handler(createTgMessage({
        isService: true,
        text: undefined,
        chat: { id: -123456 },
        action: { type: 'chat_migrate_to', id: -1001234567890 },
        sender: { id: 7, displayName: 'YG' },
      }))

      // 回执发到**新群**（旧群马上就要变成只读的历史），并点明人工怎么救。
      // 这个 tgBot 替身没有 sendMessage，出口会退回 `getChat(id).sendMessage()`。
      expect(tgBot.getChat).toHaveBeenCalledWith(-1001234567890)
      const chat = await tgBot.getChat.mock.results[0].value
      expect(String(chat.sendMessage.mock.calls[0][0])).toContain('/addgroup')
      expect(qqClient.sendMessage).not.toHaveBeenCalled()
    })

    it('edited /rm with no QQ mapping only deletes the command message', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getEditedTgHandler(tgBot)

      await handler(createTgMessage({ text: '/rm' }))

      const chat = await tgBot.getChat(-100400)
      expect(chat.deleteMessages).toHaveBeenCalledWith([1001])
      expect(loggerMocks.debug).toHaveBeenCalledWith(expect.stringContaining('has no QQ mapping to recall'))
    })

    it('edited /rm tolerates a failing QQ recall', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot, qqClient } = buildFeature()
      mapperMocks.instances[0].findQqSource.mockResolvedValue({ seq: '55' })
      qqClient.recallMessage.mockRejectedValue(new Error('recall boom'))
      const handler = getEditedTgHandler(tgBot)

      await handler(createTgMessage({ text: '/rm' }))

      expect(loggerMocks.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('failed to recall old QQ message'))
    })

    it('edited /rm tolerates a failing command-message deletion', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      tgBot.getChat.mockRejectedValue(new Error('chat boom'))
      const handler = getEditedTgHandler(tgBot)

      await handler(createTgMessage({ text: '/rm' }))

      expect(loggerMocks.debug).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('failed to delete edited /rm command'))
    })

    it('skips command-message deletion when the message id is not normalizable', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getEditedTgHandler(tgBot)

      await handler(createTgMessage({ text: '/rm', id: 0 }))

      const chat = await tgBot.getChat(-100400)
      expect(chat.deleteMessages).not.toHaveBeenCalled()
    })

    it('sends plugin messages through the telegram sender with a synthetic pair', async () => {
      const { feature } = buildFeature()
      const chat = { sendMessage: mock() }
      const msg = createQqMessage({ id: 'plugin-send-1' })

      const result = await (feature as any).sendPluginMessageToTelegram(chat, msg, { threadId: 7, replyToMsgId: 9 })

      expect(result).toEqual({ id: 999 })
    })

    it('exposes working reply/send/recall callbacks on published TG events', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      const handler = getTgHandler(tgBot)

      await handler(createTgMessage({ id: 1001, text: 'hello tg' }))
      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalledWith(expect.objectContaining({ platform: 'tg' }))
      })
      const event = eventPublisherMocks.publishMessage.mock.calls.find((c: any[]) => c[0].platform === 'tg')[0]

      const stringReply = await event.reply('plain text')
      expect(stringReply.messageId).toContain('tg:')

      const arrayReply = await event.reply([{ type: 'text', data: { text: 'segment text' } }])
      expect(arrayReply.messageId).toContain('tg:')

      const sent = await event.send('broadcast')
      expect(sent.messageId).toContain('tg:')

      await event.recall()
      const chat = await tgBot.getChat(-100400)
      expect(chat.deleteMessages).toHaveBeenCalledWith([1001])
    })

    it('skips the TG recall callback when the message id is not normalizable', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      await getTgHandler(tgBot)(createTgMessage({ id: 0, text: 'no id' }))
      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'tg:0' }))
      })
      const event = eventPublisherMocks.publishMessage.mock.calls.find((c: any[]) => c[0].eventId === 'tg:0')[0]

      await event.recall()
      const chat = await tgBot.getChat(-100400)
      expect(chat.deleteMessages).not.toHaveBeenCalled()
    })

    it('keeps forwarding working when the TG plugin event publish throws', async () => {
      const pair = createPair()
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()
      eventPublisherMocks.publishMessage.mockImplementationOnce(() => {
        throw new Error('publish boom')
      })

      await getTgHandler(tgBot)(createTgMessage({ id: 2001, text: 'boom' }))

      expect(loggerMocks.debug).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('publishMessage (TG) failed'))
    })

    it('expires processed QQ message keys from the dedup cache', async () => {
      const originalSetTimeout = globalThis.setTimeout
      ;(globalThis as any).setTimeout = ((fn: any, _ms?: any, ...rest: any[]) =>
        originalSetTimeout(fn, 5, ...rest)) as any
      const { feature, qqClient } = buildFeature()
      try {
        qqClient.emit('message', createQqMessage({ id: 'dedup-exp-1' }))
        await new Promise(resolve => originalSetTimeout(resolve, 40))
        const key = ['1', 'qq', 'group', '20002', 'dedup-exp-1'].join(':')
        expect((feature as any).processedMsgIds.has(key)).toBe(false)
      }
      finally {
        ;(globalThis as any).setTimeout = originalSetTimeout
      }
    })

    it('maps private and other QQ chat types onto plugin channel types', async () => {
      findPairByQQWithChatType.mockResolvedValue(createPair())
      const { qqClient } = buildFeature()

      qqClient.emit('message', createQqMessage({ id: 'chan-priv-1', chat: { id: '20002', type: 'private', name: 'p' } as any }))
      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'qq:chan-priv-1', channelType: 'private' }))
      })

      qqClient.emit('message', createQqMessage({ id: 'chan-other-1', chat: { id: '20002', type: 'discuss', name: 'd' } as any }))
      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'qq:chan-other-1', channelType: 'channel' }))
      })
    })

    it('exposes working reply/send/recall callbacks on published QQ events', async () => {
      findPairByQQWithChatType.mockResolvedValue(createPair())
      const { qqClient } = buildFeature()

      qqClient.emit('message', createQqMessage({ id: 'cb-1' }))
      await waitFor(() => {
        expect(eventPublisherMocks.publishMessage).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'qq:cb-1' }))
      })
      const event = eventPublisherMocks.publishMessage.mock.calls.find((c: any[]) => c[0].eventId === 'qq:cb-1')[0]

      const stringReply = await event.reply('plain')
      expect(stringReply.messageId).toBe('qq:qq-sent-1')

      const arrayReply = await event.reply([
        { type: 'text', data: { text: 'hi ' } },
        { type: 'at', data: { userName: 'you' } },
      ])
      expect(arrayReply.messageId).toBe('qq:qq-sent-1')

      const sent = await event.send([{ type: 'text', data: { text: 'broadcast' } }])
      expect(sent.messageId).toBe('qq:qq-sent-1')

      await event.recall()
      expect(qqClient.recallMessage).toHaveBeenCalledWith('cb-1')
    })

    it('keeps forwarding working when the QQ plugin event publish throws', async () => {
      findPairByQQWithChatType.mockResolvedValue(createPair())
      const { qqClient } = buildFeature()
      eventPublisherMocks.publishMessage.mockImplementationOnce(() => {
        throw new Error('publish boom')
      })

      qqClient.emit('message', createQqMessage({ id: 'cb-boom-1' }))

      await waitFor(() => {
        expect(loggerMocks.debug).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('publishMessage (QQ) failed'))
      })
    })

    it('keeps forwarding working when the gateway event publish fails', async () => {
      findPairByQQWithChatType.mockResolvedValue(createPair())
      const { qqClient } = buildFeature()
      eventPublisherMocks.publishMessageCreated.mockRejectedValueOnce(new Error('gateway boom'))

      qqClient.emit('message', createQqMessage({ id: 'gw-boom-1' }))

      await waitFor(() => {
        expect(loggerMocks.debug).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('publishMessageCreated (QQ) failed'))
      })
    })

    it('falls back to raw ids and survives poke lookup failures', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()
      qqClient.getGroupMemberInfo.mockRejectedValue(new Error('member lookup boom'))

      qqClient.emit('poke', '20002', '10001', '10002')
      await waitFor(() => {
        expect(MessageUtils.replyTG).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.stringContaining('👉 User 10001 poked 10002'),
          undefined,
          1,
        )
      })

      MessageUtils.replyTG.mockRejectedValueOnce(new Error('tg boom'))
      qqClient.emit('poke', '20002', '10003', '10004')
      await waitFor(() => {
        expect(loggerMocks.error).toHaveBeenCalledWith('Failed to handle poke event:', expect.anything())
      })
    })

    it('ignores friend increase outside personal mode and delegates decrease to PairLifecycleService', async () => {
      const { qqClient } = buildFeature()
      qqClient.emit('friend.increase', { id: 'u1', name: 'n' })
      await waitFor(() => {
        expect(findPairByQQWithChatType).not.toHaveBeenCalled()
      })

      dbMocks.selectRows = []
      const personal = createInstance({ workMode: 'personal' })
      const { qqClient: qq2 } = buildFeature(personal)
      qq2.emit('friend.decrease', 'ghost-uin')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(db.execute).not.toHaveBeenCalled()

      // group decrease with a foreign uin returns before any DB lookup
      qq2.emit('group.decrease', '20002', '99999')
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(db.execute).not.toHaveBeenCalled()
    })

    it('removes the personal pair through PairLifecycleService DB delete + reload', async () => {
      dbMocks.selectRows = [{
        id: 10,
        qqChatType: 'private',
        qqRoomId: BigInt(55555),
        tgChatId: BigInt(-100555),
        tgThreadId: null,
        flags: 0,
        qqDisplayName: 'Ghost',
      }]
      const inst = createInstance({ workMode: 'personal', owner: 123456 })
      const { qqClient, tgBot } = buildFeature(inst)
      ;(db.execute as any).mockResolvedValueOnce([{ id: 10 }])

      qqClient.emit('friend.decrease', '55555')

      await waitFor(() => {
        expect(db.execute).toHaveBeenCalled()
        expect(inst.forwardPairs.reload).toHaveBeenCalled()
        expect(tgBot.sendText).toHaveBeenCalledWith(
          123456,
          expect.stringContaining('55555'),
          expect.anything(),
        )
      })
    })

    it('paces TG sends through the queue and honors the configured interval', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient } = buildFeature()
      ;(feature as any).telegramSendQueue.nextAvailableAt = Date.now() + 25
      const originalNodeEnv = bunEnv.NODE_ENV
      bunEnv.NODE_ENV = 'development'
      try {
        qqClient.emit('message', createQqMessage({ id: 'paced-1' }))
        await waitFor(() => {
          expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalled()
        })
        expect((feature as any).telegramSendQueue.nextAvailableAt).toBeGreaterThan(Date.now() + 100)
      }
      finally {
        bunEnv.NODE_ENV = originalNodeEnv
      }
    }, 5000)
  })

  /* ---- 失效配对闸门：PAIR_INACTIVE_FLAG 置位后三个发送路径都必须停 ---- */
  describe('inactive pair gate (PAIR_INACTIVE_FLAG)', () => {
    function qqMessageHandler(qqClient: any): Function {
      return qqClient.on.mock.calls.find((call: any[]) => call[0] === 'message')[1]
    }

    function tgMessageHandler(bot: any): Function {
      return bot.addNewMessageEventHandler.mock.calls[0][0]
    }

    it('drops the QQ→TG send for an inactive pair and only logs at debug', async () => {
      const pair = createPair({ flags: PAIR_INACTIVE_FLAG })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()

      await qqMessageHandler(qqClient)(createQqMessage({ id: 'inactive-1' }))

      // 发送、chat 解析、性能指标都不该发生：目标已经不在了
      expect((feature as any).telegramSender.sendToTelegram).not.toHaveBeenCalled()
      expect(tgBot.getChat).not.toHaveBeenCalled()
      expect(performanceMonitorMocks.recordMessage).not.toHaveBeenCalled()
      // 只打 debug（每条一条 warn 又变成噪音），带 pairId / tgChatId / 累计次数
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          pairId: 10,
          tgChatId: '-100400',
          direction: 'qq2tg',
          qqMsgId: 'inactive-1',
          skippedTotal: 1,
        }),
        expect.stringContaining('pair is marked inactive'),
      )
      expect(loggerMocks.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('pair is marked inactive'),
      )
    })

    it('still forwards a healthy pair', async () => {
      const pair = createPair()
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })

      await qqMessageHandler(qqClient)(createQqMessage({ id: 'healthy-1' }))

      expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalledTimes(1)
      expect(loggerMocks.debug).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('pair is marked inactive'),
      )
    })

    it('drops TG→QQ for an inactive pair without reaching the QQ handler', async () => {
      const pair = createPair({ flags: PAIR_INACTIVE_FLAG })
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { tgBot } = buildFeature()

      await tgMessageHandler(tgBot)(createTgMessage({ id: 7001 }))

      expect(telegramMessageHandlerMocks.instances.at(-1).handleTGMessage).not.toHaveBeenCalled()
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          pairId: 10,
          tgChatId: '-100400',
          direction: 'tg2qq',
          tgMsgId: '7001',
          skippedTotal: 1,
        }),
        expect.stringContaining('pair is marked inactive'),
      )
    })

    it('drops plugin sends whose TG chat resolves to an inactive pair', async () => {
      const pair = createPair({ flags: PAIR_INACTIVE_FLAG })
      findPairByTGWithChatType.mockResolvedValue(pair)
      const { feature } = buildFeature()

      const result = await (feature as any).sendPluginMessageToTelegram(
        { id: -100400, sendMessage: mock() },
        createQqMessage({ id: 'plugin-inactive-1' }),
      )

      expect(result).toBeUndefined()
      expect((feature as any).telegramSender.sendToTelegram).not.toHaveBeenCalled()
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({ pairId: 10, tgChatId: '-100400', direction: 'plugin', skippedTotal: 1 }),
        expect.stringContaining('pair is marked inactive'),
      )
    })

    it('keeps plugin sends working when the chat has no id or no pair', async () => {
      findPairByTGWithChatType.mockResolvedValue(undefined)
      const { feature } = buildFeature()

      const result = await (feature as any).sendPluginMessageToTelegram(
        { sendMessage: mock() },
        createQqMessage({ id: 'plugin-healthy-1' }),
      )

      expect(result).toEqual({ id: 999 })
      expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalledTimes(1)
    })

    it('resumes forwarding after a rebind clears the bit', async () => {
      const pair = createPair({ flags: PAIR_INACTIVE_FLAG })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, qqClient, tgBot } = buildFeature()
      tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 501 }) })

      await qqMessageHandler(qqClient)(createQqMessage({ id: 'before-rebind' }))
      expect((feature as any).telegramSender.sendToTelegram).not.toHaveBeenCalled()

      // 重新绑定只需清这一位：markPairInactive 没有叠 DISABLE_FORWARD，
      // 所以 clearPairInactive 的硬停用护栏不会把它判成「不可复活」。
      await clearPairInactive(pair)
      expect(isPairInactive(pair)).toBe(false)

      await qqMessageHandler(qqClient)(createQqMessage({ id: 'after-rebind' }))
      expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalledTimes(1)
    })

    it('skips poke events for an inactive pair without calling replyTG', async () => {
      const pair = createPair({ flags: PAIR_INACTIVE_FLAG })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { qqClient } = buildFeature()

      qqClient.emit('poke', '20002', '10001', '10002')
      await waitFor(() => {
        expect(loggerMocks.debug).toHaveBeenCalledWith(
          expect.objectContaining({ pairId: 10, tgChatId: '-100400', direction: 'qq2tg', event: 'poke' }),
          expect.stringContaining('pair is marked inactive'),
        )
      })
      expect(MessageUtils.replyTG).not.toHaveBeenCalled()
      expect(qqClient.getGroupMemberInfo).not.toHaveBeenCalled()
    })

    it('skips input status events for an inactive pair without calling getChat', async () => {
      const pair = createPair({ flags: PAIR_INACTIVE_FLAG })
      findPairByQQWithChatType.mockResolvedValue(pair)
      const { feature, tgBot } = buildFeature()

      await (feature as any).handleInputStatus({ chatId: '20002', chatType: 'group', typing: true })

      expect(tgBot.getChat).not.toHaveBeenCalled()
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({ pairId: 10, tgChatId: '-100400', direction: 'qq2tg', event: 'input_status' }),
        expect.stringContaining('pair is marked inactive'),
      )
    })
  })
})

/* ------------------------------------------------------------------ *
 * 优雅退出（SIGTERM）：接收入口必须能关掉，在途消息必须能被等
 * ------------------------------------------------------------------ */
describe('graceful shutdown intake gate', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    dbMocks.selectRows = []
    hasConfiguredWorkMode.mockReturnValue(true)
    findPairByQQWithChatType.mockResolvedValue(undefined)
    findPairByTGWithChatType.mockResolvedValue(undefined)
  })

  it('stopAccepting 之后 QQ 新消息不再进入转发链路（幂等）', async () => {
    const { inFlightTracker } = await import('../../../../../shared/utils/inFlight.js')
    findPairByQQWithChatType.mockResolvedValue(createPair())
    const { feature, qqClient, tgBot } = buildFeature()
    tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 601 }) })

    // 对照：关门之前走完整条链路
    qqClient.emit('message', createQqMessage({ id: 'gate-before-1' }))
    await waitFor(() => expect(tgBot.getChat).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(inFlightTracker.size).toBe(0))

    feature.stopAccepting()
    feature.stopAccepting() // 重复信号（SIGINT + SIGTERM）只打一条日志
    expect(
      loggerMocks.info.mock.calls.filter((call: any[]) => String(call[0]).includes('已停止接收新消息')),
    ).toHaveLength(1)

    qqClient.emit('message', createQqMessage({ id: 'gate-after-1' }))
    qqClient.emit('message', createQqMessage({ id: 'gate-after-2' }))
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(tgBot.getChat).toHaveBeenCalledTimes(1)
    expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalledTimes(1)
    expect((feature as any).processingMsgIds.size).toBe(0)
  })

  it('在途消息计入 inFlightTracker，跑完后归零（drain 据此判断）', async () => {
    const { inFlightTracker } = await import('../../../../../shared/utils/inFlight.js')
    findPairByQQWithChatType.mockResolvedValue(createPair())
    const { feature, qqClient, tgBot } = buildFeature()
    let releaseChat: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseChat = resolve
    })
    tgBot.getChat.mockImplementation(() => gate.then(() => ({ sendMessage: mock().mockResolvedValue({ id: 602 }) })))

    qqClient.emit('message', createQqMessage({ id: 'gate-inflight-1' }))
    await waitFor(() => expect(inFlightTracker.size).toBeGreaterThanOrEqual(1))

    feature.stopAccepting()
    // 门还压着：排空超时返回 false，调用方据此继续退出而不是无限等
    await expect(inFlightTracker.drain(20)).resolves.toBe(false)

    releaseChat()
    await waitFor(() => expect(inFlightTracker.size).toBe(0))
  })
})

describe('ForwardFeature — regression fixes (edits, flags, userBot bots, owner actions, migration)', () => {
  beforeEach(() => {
    mock.clearAllMocks()
    dbMocks.selectRows = []
    hasConfiguredWorkMode.mockReturnValue(true)
    findPairByTGWithChatType.mockResolvedValue(undefined)
    findPairByQQWithChatType.mockResolvedValue(undefined)
    applyTgChatMigration.mockResolvedValue({ updated: [], failed: [] })
    MessageUtils.isAdmin.mockReturnValue(true)
    MessageUtils.replyTG.mockResolvedValue(undefined)
    MessageUtils.populateAtDisplayNames.mockResolvedValue(undefined)
    personalPairProvisionerMocks.instances.length = 0
    mapperMocks.instances.length = 0
    telegramMessageHandlerMocks.instances.length = 0
    threadIdExtractorState.threadId = undefined
  })

  it('ignores unmapped TG edits and invalid no-op edits, and does not re-emit plugin/gateway events on edit', async () => {
    const pair = createPair()
    findPairByTGWithChatType.mockResolvedValue(pair)
    const { tgBot, qqClient } = buildFeature()
    const mapper = mapperMocks.instances[0]
    const editedHandler = tgBot.addEditedMessageEventHandler.mock.calls[0][0]

    // 1) Unmapped edit -> ignored completely
    mapper.findQqSource.mockResolvedValueOnce(undefined)
    await editedHandler(createTgMessage({ id: 2001, text: 'hello' }))
    expect(qqClient.recallMessage).not.toHaveBeenCalled()
    expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
    expect(eventPublisherMocks.publishMessage).not.toHaveBeenCalled()
    expect(eventPublisherMocks.publishMessageCreated).not.toHaveBeenCalled()

    // 2) No-op edit (WebPage preview attached, text & fileId unchanged) -> ignored
    mapper.findQqSource.mockResolvedValueOnce({ seq: 4321, tgMessageText: 'same text', tgFileId: null })
    await editedHandler(createTgMessage({ id: 2002, text: 'same text' }))
    expect(qqClient.recallMessage).not.toHaveBeenCalled()
    expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()

    // 3) Valid edit -> does NOT re-emit publishMessage / publishMessageCreated
    mapper.findQqSource.mockResolvedValueOnce({ seq: 4321, tgMessageText: 'old text', tgFileId: null })
    await editedHandler(createTgMessage({ id: 2003, text: 'new text' }))
    expect(qqClient.recallMessage).toHaveBeenCalledWith('4321')
    expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).toHaveBeenCalledTimes(1)
    expect(eventPublisherMocks.publishMessage).not.toHaveBeenCalled()
    expect(eventPublisherMocks.publishMessageCreated).not.toHaveBeenCalled()
  })

  it('marks ignoreDelete=true and prefixes [编辑] when QQ recall throws on edit', async () => {
    const pair = createPair()
    findPairByTGWithChatType.mockResolvedValue(pair)
    const { tgBot, qqClient } = buildFeature()
    const mapper = mapperMocks.instances[0]
    mapper.findQqSource.mockResolvedValueOnce({ seq: 4321, tgMessageText: 'before', tgFileId: null })
    qqClient.recallMessage.mockRejectedValueOnce(new Error('recall timeout > 2min'))

    const editedHandler = tgBot.addEditedMessageEventHandler.mock.calls[0][0]
    await editedHandler(createTgMessage({ id: 2004, text: 'after' }))

    expect(db.update).toHaveBeenCalledWith(schema.message)
    const repostCall = telegramMessageHandlerMocks.instances[0].handleTGMessage.mock.calls[0]
    const repostUnified = repostCall[2]
    expect(repostUnified.content[0].data.text).toContain('[编辑] ')
  })

  it('honors DISABLE_FORWARD, DISABLE_TG2Q, DISABLE_POKE, and DISABLE_AUTO_CREATE_PM flags', async () => {
    const { feature, qqClient, tgBot } = buildFeature(createInstance({ flags: 0 }))
    const qqHandler = qqClient.on.mock.calls.find((c: any[]) => c[0] === 'message')[1]
    const tgHandler = tgBot.addNewMessageEventHandler.mock.calls[0][0]

    // DISABLE_FORWARD (1) blocks QQ->TG, TG->QQ, poke
    findPairByQQWithChatType.mockResolvedValue(createPair({ flags: 1 }))
    findPairByTGWithChatType.mockResolvedValue(createPair({ flags: 1 }))
    await qqHandler(createQqMessage({ id: 'df-1' }))
    await tgHandler(createTgMessage({ id: 3001 }))
    qqClient.emit('poke', '20002', '10001', '10002')
    await new Promise(resolve => setTimeout(resolve, 15))
    expect((feature as any).telegramSender.sendToTelegram).not.toHaveBeenCalled()
    expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
    expect(MessageUtils.replyTG).not.toHaveBeenCalled()

    // DISABLE_TG2Q (2) blocks TG->QQ
    findPairByTGWithChatType.mockResolvedValue(createPair({ flags: 2 }))
    await tgHandler(createTgMessage({ id: 3002 }))
    expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()

    // DISABLE_POKE (8) blocks poke
    findPairByQQWithChatType.mockResolvedValue(createPair({ flags: 8 }))
    qqClient.emit('poke', '20002', '10001', '10002')
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(MessageUtils.replyTG).not.toHaveBeenCalled()

    // DISABLE_AUTO_CREATE_PM (32) blocks auto-provisioning private chat
    const instPm = createInstance({ workMode: 'personal', flags: 32 })
    const { qqClient: qqPm } = buildFeature(instPm)
    findPairByQQWithChatType.mockResolvedValue(undefined)
    const qqPmHandler = qqPm.on.mock.calls.find((c: any[]) => c[0] === 'message')[1]
    await qqPmHandler(createQqMessage({ id: 'pm-1', chat: { id: '77777', type: 'private' } as any }))
    expect(personalPairProvisionerMocks.instances.at(-1).ensurePairForQQMessage).not.toHaveBeenCalled()
  })

  it('falls back to private pair in handlePokeEvent when group lookup misses', async () => {
    const privatePair = createPair({ qqChatType: 'private', qqRoomId: '55555', tgChatId: '-100555' })
    findPairByQQWithChatType
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(privatePair)
    const { qqClient } = buildFeature()

    qqClient.emit('poke', '55555', '55555', '88888', { action: '戳了戳' })
    await waitFor(() => {
      expect(MessageUtils.replyTG).toHaveBeenCalledWith(
        expect.anything(),
        BigInt('-100555'),
        expect.stringContaining('FriendName'),
        undefined,
        1,
      )
    })
  })

  it('attaches tgUserBot newMessage listener for other TG bots with dedup', async () => {
    const pair = createPair()
    findPairByTGWithChatType.mockResolvedValue(pair)
    const userBot = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
    }
    const inst = createInstance({ tgUserBot: userBot })
    const tgBot = { ...createTgBot(), me: { id: 999 } }
    const { feature } = buildFeature(inst, tgBot)

    expect(userBot.addNewMessageEventHandler).toHaveBeenCalledTimes(1)
    const ubHandler = userBot.addNewMessageEventHandler.mock.calls[0][0]

    // Non-bot, self-bot, private DM, or unbound-chat messages via userBot are ignored silently
    await ubHandler(createTgMessage({ id: 5001, sender: { id: 100, isBot: false } }))
    await ubHandler(createTgMessage({ id: 5002, sender: { id: 999, isBot: true } }))
    await ubHandler(createTgMessage({ id: 50020, chat: { id: 2119025709, type: 'private' }, sender: { id: 888, isBot: true } }))
    findPairByTGWithChatType.mockResolvedValueOnce(null)
    await ubHandler(createTgMessage({ id: 50021, chat: { id: -1001982510431, type: 'supergroup' }, sender: { id: 888, isBot: true } }))
    expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()
    expect(tgBot.getChat).not.toHaveBeenCalled()

    // Another bot message is forwarded once (deduped if received again)
    const otherBotMsg = createTgMessage({ id: 5003, sender: { id: 888, isBot: true, displayName: 'OtherBot' } })
    await ubHandler(otherBotMsg)
    await ubHandler(otherBotMsg)
    expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).toHaveBeenCalledTimes(1)

    feature.destroy()
    expect(userBot.removeNewMessageEventHandler).toHaveBeenCalledWith(ubHandler)
  })

  it('ignores qqown callback queries from another instanceId, updates qqRequest on approve, and skips unbound add group requests', async () => {
    const inst = createInstance({ id: 1, workMode: 'personal' })
    const { qqClient, tgBot } = buildFeature(inst)
    const cbHandler = tgBot.dispatcher.onCallbackQuery.mock.calls[0][0]

    // Callback addressed to instance 2 -> ignored without answering
    const foreignCtx = {
      dataStr: 'qqown:2:approve:abc',
      chat: { id: -1001 },
      messageId: 4321,
      user: { id: 'owner-tg-123' },
      answer: mock(),
    }
    await cbHandler(foreignCtx)
    expect(foreignCtx.answer).not.toHaveBeenCalled()

    // Friend request approve updates schema.qqRequest
    qqClient.emit('request.friend', { flag: 'flag-req-1', userId: '66666', comment: 'hi' })
    await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())
    const markup = tgBot.sendText.mock.calls.at(-1)![2].replyMarkup
    const approveData = new TextDecoder().decode(markup.buttons[0][0].data)
    await cbHandler({
      dataStr: approveData,
      chat: { id: -1001 },
      messageId: 4321,
      user: { id: 'owner-tg-123' },
      answer: mock().mockResolvedValue(undefined),
    })
    expect(db.update).toHaveBeenCalledWith((schema as any).qqRequest)

    // Unbound group 'add' request does NOT DM owner; bound group 'add' request DOES DM owner
    tgBot.sendText.mockClear()
    findPairByQQWithChatType.mockResolvedValueOnce(undefined)
    qqClient.emit('request.group', { flag: 'grp-add-1', groupId: '40004', userId: '66666', subType: 'add' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(tgBot.sendText).not.toHaveBeenCalled()

    findPairByQQWithChatType.mockResolvedValueOnce(createPair({ qqRoomId: '40004' }))
    qqClient.emit('request.group', { flag: 'grp-add-2', groupId: '40004', userId: '66666', subType: 'add' })
    await waitFor(() => expect(tgBot.sendText).toHaveBeenCalledTimes(1))
  })

  it('preserves tgThreadId and re-promotes tgBot on TG chat migration in personal mode', async () => {
    const userClient = {
      addChatMembers: mock().mockResolvedValue(undefined),
      editAdminRights: mock().mockResolvedValue(undefined),
    }
    const inst = createInstance({
      workMode: 'personal',
      tgUserBot: { isOnline: true, client: userClient },
      forwardPairs: {
        findByQQ: mock(),
        findByTG: mock(),
        getAll: mock().mockReturnValue([{ id: 3, tgChatId: BigInt(-123456), tgThreadId: BigInt(77) }]),
        reload: mock().mockResolvedValue(undefined),
        add: mock(),
        remove: mock(),
      },
    })
    const tgBot = { ...createTgBot(), me: { id: 99, username: 'NapBot' } }
    buildFeature(inst, tgBot)
    const tgHandler = tgBot.addNewMessageEventHandler.mock.calls[0][0]

    applyTgChatMigration.mockResolvedValueOnce({
      updated: [{ pairId: 3, instanceId: 1, qqRoomId: '20002', oldChatId: '-123456', newChatId: '-1001234567890' }],
      failed: [],
    })

    await tgHandler(createTgMessage({
      isService: true,
      text: undefined,
      chat: { id: -123456 },
      action: { type: 'chat_migrate_to', id: -1001234567890 },
      sender: { id: 7, displayName: 'YG' },
    }))

    expect(db.update).toHaveBeenCalledWith(schema.forwardPair)
    expect(inst.forwardPairs.reload).toHaveBeenCalled()
    expect(userClient.editAdminRights).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -1001234567890,
      userId: 'NapBot',
    }))
  })

  it('skips slash commands in unbound TG chats silently without warning or no-pair notice', async () => {
    findPairByTGWithChatType.mockResolvedValue(undefined)
    const { tgBot } = buildFeature()
    const handler = tgBot.addNewMessageEventHandler.mock.calls[0][0]
    loggerMocks.warn.mockClear()
    loggerMocks.debug.mockClear()

    await handler(createTgMessage({ id: 301, text: '/search hello' }))

    expect(loggerMocks.warn).not.toHaveBeenCalled()
    expect(tgBot.getChat).not.toHaveBeenCalled()
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: '-100400', text: '/search hello' }),
      '[Forward][TG->QQ] skipping slash command in unbound chat',
    )
  })

  it('alerts owner on unbound QQ group @me in personal mode, logs drop at debug, and forwards buffered message on bind', async () => {
    findPairByQQWithChatType.mockResolvedValue(undefined)
    const inst = createInstance({ workMode: 'personal', owner: '777777' })
    const { feature, qqClient, tgBot } = buildFeature(inst)
    inst.qqClient = qqClient
    const provisioner = personalPairProvisionerMocks.instances[0]
    provisioner.ensurePairForQQMessage.mockResolvedValue(undefined)
    provisioner.ensurePairForQQTarget.mockResolvedValue({
      id: 42,
      instanceId: 1,
      qqRoomId: BigInt(90123),
      tgChatId: BigInt(-100999),
      qqChatType: 'group',
    })
    qqClient.getGroupInfo.mockResolvedValue({ name: 'AlertGroup' })
    loggerMocks.warn.mockClear()
    loggerMocks.debug.mockClear()

    const alertMsg = createQqMessage({
      id: 'unbound-at-me-1',
      chat: { id: '90123', type: 'group', name: 'AlertGroup' },
      content: [
        { type: 'at', data: { userId: String(qqClient.uin), userName: 'BotSelf' } },
        { type: 'text', data: { text: ' 紧急看下' } },
      ],
    })
    qqClient.emit('message', alertMsg)

    await waitFor(() => {
      expect(tgBot.sendText).toHaveBeenCalledTimes(1)
    })

    // Unbound group drop in personal mode is debug, not warn
    expect(loggerMocks.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ qqRoomId: '90123' }),
      expect.stringContaining('no TG pair'),
    )
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.objectContaining({ qqRoomId: '90123', qqChatType: 'group' }),
      expect.stringContaining('no TG pair'),
    )

    // Extract bind button callback data from inline keyboard
    const sendCall = tgBot.sendText.mock.calls[0]
    expect(sendCall[1]).toContain('🔔 未绑定 QQ 群提醒（有人 @了你）')
    const buttons = sendCall[2].replyMarkup.buttons.flat()
    const bindBtn = buttons.find((b: any) => b.text.includes('一键建群并绑定'))
    expect(bindBtn).toBeDefined()
    const dataStr = Buffer.from(bindBtn.data).toString('utf8')

    // Click bind -> creates pair AND forwards buffered triggering message
    const cbHandler = tgBot._callbackHandlers[0]
    const answer = mock().mockResolvedValue(undefined)
    await cbHandler({
      dataStr,
      chat: { id: 777777 },
      messageId: 4321,
      user: { id: 777777 },
      answer,
    })

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('90123', 'group', 'AlertGroup')
    expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalledTimes(1)
    expect((feature as any).telegramSender.sendToTelegram.mock.calls[0][1].id).toBe('unbound-at-me-1')
  })

  it('allows non-personal unbound group alert with ignore button only and persists mute on ignore click', async () => {
    findPairByQQWithChatType.mockResolvedValue(undefined)
    const inst = createInstance({ workMode: 'group', owner: '777777' })
    const { feature, qqClient, tgBot } = buildFeature(inst)
    inst.qqClient = qqClient
    qqClient.getGroupInfo.mockResolvedValue({ name: 'PublicGroup' })
    const ignoreSpy = spyOn((feature as any).unboundGroupAlerts, 'ignoreGroup').mockResolvedValue(undefined)

    qqClient.emit('message', createQqMessage({
      id: 'unbound-at-all-1',
      chat: { id: '90456', type: 'group', name: 'PublicGroup' },
      content: [{ type: 'text', data: { text: '@全体成员 放假通知' } }],
    }))

    await waitFor(() => {
      expect(tgBot.sendText).toHaveBeenCalledTimes(1)
    })

    const sendCall = tgBot.sendText.mock.calls[0]
    expect(sendCall[1]).toContain('🔔 未绑定 QQ 群提醒（@全体成员）')
    const buttons = sendCall[2].replyMarkup.buttons.flat()
    expect(buttons.length).toBe(1)
    expect(buttons[0].text).toContain('忽略此群')

    const dataStr = Buffer.from(buttons[0].data).toString('utf8')
    const cbHandler = tgBot._callbackHandlers[0]
    const answer = mock().mockResolvedValue(undefined)
    await cbHandler({
      dataStr,
      chat: { id: 777777 },
      messageId: 4321,
      user: { id: 777777 },
      answer,
    })

    expect(ignoreSpy).toHaveBeenCalledWith('90456')
    expect(answer).toHaveBeenCalledWith({ text: '已忽略此群' })
    expect(tgBot.client.editMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining('🙈 已忽略此群（后续不再提醒）'),
    }))
  })

  it('wires reactionSync start, userbot-online rebind, and destroy cleanup', () => {
    const instanceListeners = new Map<string, Set<Function>>()
    const inst = createInstance({
      on: mock((event: string, fn: Function) => {
        if (!instanceListeners.has(event))
          instanceListeners.set(event, new Set())
        instanceListeners.get(event)!.add(fn)
      }),
      off: mock((event: string, fn: Function) => {
        instanceListeners.get(event)?.delete(fn)
      }),
    })
    const tgBot = {
      ...createTgBot(),
      addReactionEventHandler: mock(),
      removeReactionEventHandler: mock(),
    }
    const { feature } = buildFeature(inst, tgBot)
    expect(tgBot.addReactionEventHandler).toHaveBeenCalledTimes(1)

    const userBot = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      addReactionEventHandler: mock(),
      removeReactionEventHandler: mock(),
    }
    inst.tgUserBot = userBot
    for (const listener of instanceListeners.get('userbot-online') ?? []) {
      listener()
    }
    expect(userBot.addReactionEventHandler).toHaveBeenCalledTimes(1)

    feature.destroy()
    expect(tgBot.removeReactionEventHandler).toHaveBeenCalledTimes(1)
    expect(userBot.removeReactionEventHandler).toHaveBeenCalledTimes(1)
    expect(inst.off).toHaveBeenCalledWith('userbot-online', expect.any(Function))
  })

  it('forwards file-receipt gray-tip messages as 📥 对方已成功接收文件 and skips non-actionable gray-tips without sending empty-body error to QQ', async () => {
    const pair = createPair({ qqChatType: 'private', qqRoomId: 1020864007n })
    findPairByQQWithChatType.mockResolvedValue(pair)
    const { feature, qqClient, tgBot } = buildFeature()
    tgBot.getChat.mockResolvedValue({ sendMessage: mock().mockResolvedValue({ id: 701 }) })

    // 1. File-receipt gray tip -> forwarded to Telegram with readable notice
    const fileReceiptMsg = createQqMessage({
      id: '168897606',
      chat: { id: '1020864007', type: 'private' },
      content: [],
      metadata: {
        raw: {
          msgType: 5,
          elements: [{ elementType: 8, grayTipElement: { subElementType: 10 } }],
        },
      },
    })
    await (feature as any).processQQMessage(fileReceiptMsg)
    expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalledTimes(1)
    expect(fileReceiptMsg.content).toEqual([{ type: 'text', data: { text: '📥 对方已成功接收文件' } }])

    // 2. Non-actionable gray tip (e.g. revoke/system gray tip) -> skipped cleanly, never calls sendToTelegram or notifyEmptyBodyDropped
    const nonActionableGrayTip = createQqMessage({
      id: '168897607',
      chat: { id: '1020864007', type: 'private' },
      content: [],
      metadata: {
        raw: {
          msgType: 5,
          elements: [{ elementType: 8, grayTipElement: { subElementType: 1 } }],
        },
      },
    })
    await (feature as any).processQQMessage(nonActionableGrayTip)
    expect((feature as any).telegramSender.sendToTelegram).toHaveBeenCalledTimes(1)
    expect(qqClient.sendMessage).not.toHaveBeenCalled()
  })

  it('registers callback_query descriptor via addUpdateHandler, returns continue for foreign/non-qqown callbacks, and detaches exact descriptor on destroy', async () => {
    const inst = createInstance({ id: 1, workMode: 'personal' })
    const tgBot = createTgBot()
    tgBot.dispatcher = {
      addUpdateHandler: mock(),
      removeUpdateHandler: mock(),
    }
    const { feature, qqClient } = buildFeature(inst, tgBot)

    const descriptors = tgBot.dispatcher.addUpdateHandler.mock.calls.map((c: any[]) => c[0])
    const descriptor = descriptors.find((d: any) => d?.name === 'callback_query')
    const chatMemberDescriptor = descriptors.find((d: any) => d?.name === 'chat_member')
    expect(descriptor).toBeDefined()
    expect(chatMemberDescriptor).toBeDefined()
    expect(typeof descriptor.callback).toBe('function')

    // Non-qqown callback -> returns 'continue' so CommandsFeature / other handlers can receive it
    const nonOwnerResult = await descriptor.callback({
      dataStr: 'addgrp:g:1234:nonce1',
      chat: { id: -1001 },
      messageId: 10,
      user: { id: 'owner-tg-123' },
      answer: mock(),
    })
    expect(nonOwnerResult).toBe('continue')

    // Foreign instanceId callback -> returns 'continue'
    const foreignResult = await descriptor.callback({
      dataStr: 'qqown:2:approve:abc123',
      chat: { id: -1001 },
      messageId: 11,
      user: { id: 'owner-tg-123' },
      answer: mock(),
    })
    expect(foreignResult).toBe('continue')

    // Own callback -> returns undefined after handling
    qqClient.emit('request.friend', { flag: 'flag-desc-1', userId: '66666', comment: 'hi' })
    await waitFor(() => expect(tgBot.sendText).toHaveBeenCalled())
    const markup = tgBot.sendText.mock.calls.at(-1)![2].replyMarkup
    const approveData = new TextDecoder().decode(markup.buttons[0][0].data)
    const ownResult = await descriptor.callback({
      dataStr: approveData,
      chat: { id: -1001 },
      messageId: 12,
      user: { id: 'owner-tg-123' },
      answer: mock().mockResolvedValue(undefined),
    })
    expect(ownResult).toBeUndefined()

    feature.destroy()
    expect(tgBot.dispatcher.removeUpdateHandler).toHaveBeenCalledWith(descriptor)
    expect(tgBot.dispatcher.removeUpdateHandler).toHaveBeenCalledWith(chatMemberDescriptor)
  })

  it('prevents sibling instance double-forwarding on topic fallback, suppresses sibling no-pair hints, and skips no-pair hints on edits', async () => {
    const { instanceRegistry } = await import('../../../instance-registry.js')
    const inst = createInstance({ id: 1 })
    const { tgBot } = buildFeature(inst)
    const handler = tgBot.addNewMessageEventHandler.mock.calls[0][0]
    const editHandler = tgBot.addEditedMessageEventHandler.mock.calls[0][0]

    // Sibling instance #2 owns topic 42 in chat -100400; instance #1 owns chat-level fallback
    const siblingMap = {
      findByTG: mock((chatId: bigint, threadId?: bigint) => {
        if (chatId === -100400n && threadId === 42n)
          return { id: 22, instanceId: 2, tgChatId: -100400n, tgThreadId: 42n, qqRoomId: 99999n }
        if (chatId === -100555n && threadId === undefined)
          return { id: 23, instanceId: 2, tgChatId: -100555n, tgThreadId: null, qqRoomId: 88888n }
        return undefined
      }),
    }
    const registrySpy = spyOn(instanceRegistry, 'getAll').mockReturnValue([
      inst,
      { id: 2, forwardPairs: siblingMap },
    ] as any)

    try {
      // Topic 42 owned by sibling -> must NOT fall back to instance #1's chat-level pair
      threadIdExtractorState.threadId = 42n
      findPairByTGWithChatType.mockImplementation(async (_map: any, _chatId: any, threadId: any) =>
        threadId ? undefined : createPair({ id: 1, tgChatId: '-100400' }),
      )
      await handler(createTgMessage({
        id: 7001,
        chat: { id: -100400 },
        text: 'in sibling topic',
      }))
      expect(telegramMessageHandlerMocks.instances[0].handleTGMessage).not.toHaveBeenCalled()

      // Chat -100555 owned by sibling -> must NOT warn or send no-pair hint
      threadIdExtractorState.threadId = undefined
      findPairByTGWithChatType.mockResolvedValue(undefined)
      loggerMocks.warn.mockClear()
      tgBot.getChat.mockClear()
      await handler(createTgMessage({
        id: 7002,
        chat: { id: -100555 },
        text: 'in sibling group',
      }))
      expect(loggerMocks.warn).not.toHaveBeenCalled()
      expect(tgBot.getChat).not.toHaveBeenCalled()

      // Unbound chat -100999 on edit -> must NOT send no-pair hint
      await editHandler(createTgMessage({
        id: 7003,
        chat: { id: -100999 },
        text: 'edited in unbound chat',
      }))
      expect(tgBot.getChat).not.toHaveBeenCalled()
    }
    finally {
      threadIdExtractorState.threadId = undefined
      registrySpy.mockRestore()
    }
  })
})
