import { describe, expect, it, mock } from 'bun:test'
import flags from '../../../../../domain/constants/flags.js'
import { CommandsFeature } from '../CommandsFeature.js'
import { PAIR_HARD_STOP_FLAGS, PAIR_LIFECYCLE_HARD_STOP_FLAG, isPairRebindable, isPairStillBound } from '../utils/PairBindingState.js'
import { PAIR_INACTIVE_FLAG } from '../../forward/services/PairLifecycleService.js'

describe('CommandsFeature & PairBindingState regression fixes', () => {
  it('passes exact callback descriptor/handler to removeUpdateHandler instead of "callback_query"', () => {
    const added: any[] = []
    const removed: any[] = []
    const dispatcher = {
      addUpdateHandler: mock((handler: any) => added.push(handler)),
      onCallbackQuery: mock(),
      removeUpdateHandler: mock((handler: any) => removed.push(handler)),
    }
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      dispatcher,
    }
    const qqClient: any = { on: mock(), off: mock() }
    const instance: any = { id: 1, config: {} }

    const feature = new CommandsFeature(instance, tgBot, qqClient)
    expect(added).toHaveLength(1)
    expect(added[0].name).toBe('callback_query')

    feature.destroy()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toBe(added[0])
    expect(removed[0]).not.toBe('callback_query')
  })

  it('honors flags.DISABLE_SLASH_COMMAND on TG and QQ', async () => {
    const handler = mock().mockResolvedValue(undefined)
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      me: { id: 9, username: 'napbot' },
    }
    const qqClient: any = { on: mock(), off: mock(), uin: '10000' }
    const instance: any = {
      id: 1,
      workMode: 'group',
      flags: flags.DISABLE_SLASH_COMMAND,
      config: {},
      forwardPairs: {
        findByTG: mock().mockReturnValue(undefined),
        findByQQ: mock().mockReturnValue(undefined),
      },
    }

    const feature = new CommandsFeature(instance, tgBot, qqClient)
    feature.registerCommand({ name: 'status', description: 'status', permission: { level: 3 }, handler })

    const tgRes = await feature.processTgMessage({
      id: 101,
      text: '/status',
      chat: { id: -1001, type: 'group' },
      sender: { id: 42, displayName: 'User', isBot: false },
    })
    expect(tgRes).toBe(false)
    expect(handler).not.toHaveBeenCalled()

    await (feature as any).handleQqMessage({
      id: 'qq-1',
      platform: 'qq',
      chat: { id: '20002', type: 'group' },
      sender: { id: '30003', name: 'User' },
      content: [{ type: 'text', data: { text: '/status' } }],
      timestamp: Date.now(),
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it('uses dedicated PAIR_LIFECYCLE_HARD_STOP_FLAG = 1 << 23 so user DISABLE_FORWARD/DISABLE_TG2Q flags stay rebindable', () => {
    expect(PAIR_LIFECYCLE_HARD_STOP_FLAG).toBe(1 << 23)
    expect(PAIR_HARD_STOP_FLAGS).toBe(PAIR_LIFECYCLE_HARD_STOP_FLAG)

    const userDisabledPair = { flags: PAIR_INACTIVE_FLAG | flags.DISABLE_FORWARD | flags.DISABLE_TG2Q }
    expect(isPairRebindable(userDisabledPair)).toBe(true)
    expect(isPairStillBound(userDisabledPair)).toBe(false)

    const hardStoppedPair = { flags: PAIR_INACTIVE_FLAG | PAIR_LIFECYCLE_HARD_STOP_FLAG }
    expect(isPairRebindable(hardStoppedPair)).toBe(false)
    expect(isPairStillBound(hardStoppedPair)).toBe(true)
  })

  it('returns "continue" from callback_query handler for foreign prefixes (e.g. qqown:) and cross-instance nonces, and undefined for handled callbacks', async () => {
    const added: any[] = []
    const dispatcher = {
      addUpdateHandler: mock((handler: any) => added.push(handler)),
      removeUpdateHandler: mock(),
    }
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      dispatcher,
      sendText: mock().mockResolvedValue({ id: 1 }),
    }
    const qqClient: any = { on: mock(), off: mock() }
    const instance: any = { id: 1, config: {}, workMode: 'personal', owner: 999 }

    const feature = new CommandsFeature(instance, tgBot, qqClient) as any
    const callbackHandler = added[0].callback
    expect(typeof callbackHandler).toBe('function')

    // Foreign prefix (e.g. qqown:...) must propagate via 'continue'
    const foreignAnswer = mock().mockResolvedValue(undefined)
    expect(await callbackHandler({ dataStr: 'qqown:approve:123', chat: { id: 1 }, messageId: 1, user: { id: 999 }, answer: foreignAnswer })).toBe('continue')
    expect(foreignAnswer).not.toHaveBeenCalled()

    // Cross-instance nonce on addgrp must propagate via 'continue'
    expect(await callbackHandler({ dataStr: 'addgrp:p:99_abcdef:1', chat: { id: 1 }, messageId: 1, user: { id: 999 }, answer: mock() })).toBe('continue')

    // Handled qqlogin: / qfile: / addgrp: callbacks return undefined (stop propagation)
    feature.qqLoginHandler = { handleCallback: mock().mockResolvedValue(true) }
    expect(await callbackHandler({ dataStr: 'qqlogin:s:1_abcdef', chat: { id: 1 }, messageId: 1, user: { id: 999 }, answer: mock() })).toBeUndefined()

    // Unhandled qqlogin: (e.g. wrong instance returning false) propagates via 'continue'
    feature.qqLoginHandler = { handleCallback: mock().mockResolvedValue(false) }
    expect(await callbackHandler({ dataStr: 'qqlogin:s:2_abcdef', chat: { id: 1 }, messageId: 1, user: { id: 999 }, answer: mock() })).toBe('continue')

    feature.filesHandler = { handleCallback: mock().mockResolvedValue(true) }
    expect(await callbackHandler({ dataStr: 'qfile:r:0:1_abcdef', chat: { id: 1 }, messageId: 1, user: { id: 999 }, answer: mock() })).toBeUndefined()

    const mockPicker = { handleCallback: mock().mockResolvedValue(true) }
    feature.addGroupPicker = mockPicker
    expect(await callbackHandler({ dataStr: 'addgrp:p:1_abcdef:0', chat: { id: 1 }, messageId: 1, user: { id: 999 }, answer: mock() })).toBeUndefined()
  })

  it('passes tgThreadId to blockCommandByPolicy and permission-denied replyTG, ignores Forum Topic root headers as replies, and falls back to plain text on malformed markdown', async () => {
    const sendText = mock().mockResolvedValue({ id: 55 })
    const getMessages = mock().mockResolvedValue([{ id: 777, text: 'topic header' }])
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      sendText,
      me: { id: 9, username: 'napbot' },
      client: { getMessages },
    }
    const qqClient: any = { on: mock(), off: mock(), uin: '10000' }
    const topicPair = { id: 1, qqRoomId: 100n, tgChatId: -1001n, tgThreadId: 777n, commandPolicy: 'off' }
    const instance: any = {
      id: 1,
      workMode: 'group',
      config: {},
      forwardPairs: {
        findByTG: mock((_chatId: any, threadId: any) => (threadId === 777n ? topicPair : undefined)),
        findByQQ: mock(),
      },
    }

    const feature = new CommandsFeature(instance, tgBot, qqClient) as any
    const statusHandler = mock().mockResolvedValue(undefined)
    feature.registerCommand({ name: 'status', description: 'status', permission: { level: 3 }, handler: statusHandler })

    // Forum Topic with commandPolicy='off' should block /status because threadId=777n is passed
    const blocked = await feature.processTgMessage({
      id: 102,
      text: '/status',
      date: new Date(),
      chat: { id: -1001, type: 'supergroup' },
      sender: { id: 42, displayName: 'User', isBot: false },
      raw: { replyTo: { forumTopic: true, replyToTopId: 777 } },
    })
    expect(blocked).toBe(false)
    expect(statusHandler).not.toHaveBeenCalled()

    // Permission denied reply includes tgThreadId (replyTo = 777)
    topicPair.commandPolicy = 'slash'
    feature.registerCommand({ name: 'secret', description: 'secret', permission: { level: 1 }, handler: mock() })
    feature.commandAccess.checkPermission = mock().mockResolvedValue({ allowed: false, reason: '权限不足' })
    const denied = await feature.processTgMessage({
      id: 103,
      text: '/secret',
      date: new Date(),
      chat: { id: -1001, type: 'supergroup' },
      sender: { id: 42, displayName: 'User', isBot: false },
      raw: { replyTo: { forumTopic: true, replyToTopId: 777 } },
    })
    expect(denied).toBe(true)
    expect(sendText).toHaveBeenCalledWith(-1001, expect.anything(), expect.objectContaining({ replyTo: 777 }))

    // Pure Forum Topic root header (replyToMessage.isForumTopic && !raw.replyTo.replyToTopId) must NOT fetch/populate rawReply
    feature.commandAccess.checkPermission = mock().mockResolvedValue({ allowed: true })
    let capturedMsg: any
    feature.registerCommand({
      name: 'echo',
      description: 'echo',
      permission: { level: 3 },
      handler: mock(async (uMsg: any) => { capturedMsg = uMsg }),
    })
    await feature.processTgMessage({
      id: 104,
      text: '/echo hi',
      date: new Date(),
      chat: { id: -1001, type: 'supergroup' },
      sender: { id: 42, displayName: 'User', isBot: false },
      replyToMessage: { id: 777, isForumTopic: true },
      raw: { forumTopicId: 777, replyTo: { forumTopic: true, replyToMsgId: 777 } },
    })
    expect(getMessages).not.toHaveBeenCalled()
    expect(capturedMsg?.metadata?.rawReply).toBeUndefined()

    // replyTG falls back to plain text when markdown has unclosed ```
    sendText.mockClear()
    const malformed = 'hello ```unclosed code block'
    await feature.replyTG(-1001, malformed, 777n)
    expect(sendText).toHaveBeenCalledTimes(1)
  })

  it('ignores TG group commands owned by a sibling instance in instanceRegistry', async () => {
    const { instanceRegistry } = await import('../../../instance-registry.js')
    const prevGetAll = instanceRegistry.getAll
    const handler = mock().mockResolvedValue(undefined)
    const sendText = mock().mockResolvedValue({ id: 1 })
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      sendText,
      me: { id: 9, username: 'napbot' },
    }
    const qqClient: any = { on: mock(), off: mock() }
    const instance1: any = {
      id: 1,
      workMode: 'group',
      config: {},
      forwardPairs: { findByTG: mock().mockReturnValue(undefined), findByQQ: mock() },
    }
    const instance2: any = {
      id: 2,
      workMode: 'group',
      forwardPairs: { findByTG: mock().mockReturnValue({ id: 99, tgChatId: -100222n }), findByQQ: mock() },
    }
    ;(instanceRegistry as any).getAll = () => [instance1, instance2]

    try {
      const feature = new CommandsFeature(instance1, tgBot, qqClient)
      feature.registerCommand({ name: 'status', description: 'status', permission: { level: 3 }, handler })

      const res = await feature.processTgMessage({
        id: 201,
        text: '/status',
        chat: { id: -100222, type: 'supergroup' },
        sender: { id: 42, displayName: 'User', isBot: false },
      })
      expect(res).toBe(false)
      expect(handler).not.toHaveBeenCalled()
      expect(sendText).not.toHaveBeenCalled()
    }
    finally {
      ;(instanceRegistry as any).getAll = prevGetAll
    }
  })
})
