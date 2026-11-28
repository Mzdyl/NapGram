import * as actualMessageKit from '@napgram/message-kit'
import { describe, expect, it, mock, spyOn } from 'bun:test'
import * as actualSharedUtils from '../../../../../shared/utils/index.js'
import { PAIR_INACTIVE_FLAG } from '../../forward/services/PairLifecycleService.js'
import { AddFriendPickerHandler } from '../handlers/AddGroupPickerHandler.js'
import {
  ADD_FRIEND_CALLBACK_PREFIX,
  ADD_TARGET_PAGE_SIZE,
  AddTargetPickerSessionStore,
  parseAddGroupCallbackData,
  parseAddTargetCallbackData,
  renderAddTargetPickerPage,
  toAddFriendOptions,
  toInlineKeyboardMarkup,
} from '../services/AddGroupPicker.js'

mock.module('@napgram/message-kit', async () => {
  return {
    ...actualMessageKit,
    messageConverter: {
      fromTelegram: mock().mockReturnValue({ id: '1', content: [] }),
    },
  }
})

mock.module('../../../../../shared/utils/index.js', async () => {
  return {
    ...actualSharedUtils,
    getLogger: mock().mockReturnValue({ info: mock(), warn: mock(), error: mock(), debug: mock() }),
  }
})

const decodeCallbackData = (data: Uint8Array | string): string =>
  typeof data === 'string' ? data : new TextDecoder().decode(data)

function makeFriends(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: String(20000 + index),
    name: `好友${index + 1}`,
  }))
}

function makeHandler(overrides: Record<string, unknown> = {}, store?: any) {
  const provisioner = {
    ensurePairForQQTarget: mock().mockResolvedValue({ tgChatId: 777777n, qqRoomId: 20000n }),
    consumeInviteLink: mock().mockReturnValue('https://t.me/+friend'),
  }
  const deps: any = {
    isAdmin: mock().mockReturnValue(true),
    isPersonalMode: mock().mockReturnValue(true),
    listFriends: mock().mockResolvedValue(makeFriends(90)),
    findBoundPair: mock().mockResolvedValue(undefined),
    isBoundLocally: mock().mockReturnValue(false),
    isStaleLocally: mock().mockReturnValue(false),
    getProvisioner: mock().mockReturnValue(provisioner),
    sendPickerMessage: mock().mockResolvedValue(4242),
    replyText: mock().mockResolvedValue(undefined),
    editPickerMessage: mock().mockResolvedValue(undefined),
    ...overrides,
  }
  const handler = new AddFriendPickerHandler(deps, store)
  return { handler, deps, provisioner }
}

function makeCallbackCtx(data: string, userId = '42') {
  const answer = mock().mockResolvedValue(undefined)
  return {
    ctx: {
      dataStr: data,
      chatId: 1001,
      messageId: 55,
      userId,
      answer,
    },
    answer,
  }
}

const tgMsg = {
  id: 'm1',
  platform: 'telegram',
  chat: { id: '1001', type: 'group' },
  sender: { id: '42', name: 'admin' },
  content: [{ type: 'text', data: { text: '/addfriend' } }],
  timestamp: Date.now(),
} as any

function firstFriendButton(buttons: any[]) {
  return buttons.flat().find((button: any) => decodeCallbackData(button.data).startsWith(`${ADD_FRIEND_CALLBACK_PREFIX}:g:`))
}

describe('addFriendPicker / 纯逻辑', () => {
  it('好友列表 12 个一页、文案是「好友」而不是「群」', () => {
    const session = new AddTargetPickerSessionStore().create(toAddFriendOptions(makeFriends(90)))
    const page = renderAddTargetPickerPage({ chatType: 'private', session, page: 0 })

    expect(ADD_TARGET_PAGE_SIZE).toBe(12)
    expect(page.targetButtons).toHaveLength(12)
    expect(page.totalPages).toBe(8)
    expect(page.text).toContain('选择一个要绑定的 QQ 好友')
    expect(page.text).toContain('共 90 个')
    expect(page.text).toContain('第 1/8 页')
    expect(page.text).toContain('/addfriend <qq_user_id>')
    expect(page.text).not.toContain('QQ 群')
  })

  it('好友按钮：昵称 + QQ 号，回调前缀是 addfrn 且 ≤64 字节', () => {
    const session = new AddTargetPickerSessionStore().create(toAddFriendOptions(makeFriends(3)))
    const page = renderAddTargetPickerPage({ chatType: 'private', session, page: 0 })

    expect(page.targetButtons[0].text).toBe('好友1 (20000)')
    const data = page.targetButtons[0].data
    expect(data.startsWith(`${ADD_FRIEND_CALLBACK_PREFIX}:g:20000:`)).toBe(true)
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64)
    expect(parseAddTargetCallbackData(data)).toMatchObject({ chatType: 'private', action: 'select', value: '20000' })
    // 群链路解析器必须不认好友数据
    expect(parseAddGroupCallbackData(data)).toBeNull()
  })

  it('已绑定打 ✅，失效绑定打 ⚠️（不算已绑定），两者都不带标记的不加前缀', () => {
    const session = new AddTargetPickerSessionStore().create([
      { id: '20000', name: '甲' },
      { id: '20001', name: '乙' },
      { id: '20002', name: '丙' },
    ])
    const page = renderAddTargetPickerPage({
      chatType: 'private',
      session,
      boundIds: new Set(['20000']),
      staleIds: new Set(['20001']),
    })

    expect(page.targetButtons.map(button => button.text)).toEqual([
      '✅ 甲 (20000)',
      '⚠️ 乙 (20001)',
      '丙 (20002)',
    ])
    expect(page.text).toContain('带 ✅ 的是已绑定的好友')
    expect(page.text).toContain('带 ⚠️ 的是 TG 群已被删除/失效的好友绑定')
  })

  it('getFriendList 结果 → 选项：过滤空 id 并按 id 去重', () => {
    const options = toAddFriendOptions([
      { id: '1', name: 'a' },
      { id: '', name: 'b' },
      { id: '1', name: 'a-dup' },
    ] as any)
    expect(options).toEqual([{ id: '1', name: 'a' }])
    expect(toAddFriendOptions(undefined)).toEqual([])
  })

  it('好友选择器键盘是 inline callback 按钮', () => {
    const markup: any = toInlineKeyboardMarkup([[{ text: '好友1 (20000)', data: 'addfrn:g:20000:abc' }]])
    expect(markup.type).toBe('inline')
    expect(markup.buttons[0][0].type).toBe('callback')
    expect(decodeCallbackData(markup.buttons[0][0].data)).toBe('addfrn:g:20000:abc')
  })
})

describe('addFriendPicker / handler', () => {
  it('① /addfriend 无参：90 个好友 → 12 个按钮 + 第 1/8 页', async () => {
    const { handler, deps } = makeHandler()
    await handler.start(tgMsg, undefined)

    expect(deps.listFriends).toHaveBeenCalledTimes(1)
    expect(deps.sendPickerMessage).toHaveBeenCalledTimes(1)
    const [, text, buttons] = deps.sendPickerMessage.mock.calls[0]
    expect(String(text)).toContain('共 90 个')
    expect(String(text)).toContain('第 1/8 页')
    expect(buttons.flat().filter((button: any) => decodeCallbackData(button.data).startsWith(`${ADD_FRIEND_CALLBACK_PREFIX}:g:`)))
      .toHaveLength(12)
  })

  it('② 点好友按钮 → 以 private 建群并绑定，编辑原消息', async () => {
    const { handler, deps, provisioner } = makeHandler()
    await handler.start(tgMsg, undefined)

    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const { ctx, answer } = makeCallbackCtx(decodeCallbackData(firstFriendButton(buttons).data))
    const handled = await handler.handleCallback(ctx)

    expect(handled).toBe(true)
    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledTimes(1)
    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('20000', 'private', '好友1')
    expect(provisioner.consumeInviteLink).toHaveBeenCalledWith('private', '20000')
    expect(deps.editPickerMessage).toHaveBeenCalledWith(1001, 55, expect.stringContaining('✅ 已绑定 好友1（20000）'))
    expect(answer).toHaveBeenCalled()
  })

  it('③ 重复点击同一个好友不重复建群', async () => {
    const { handler, deps, provisioner } = makeHandler()
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const data = decodeCallbackData(firstFriendButton(buttons).data)

    await handler.handleCallback(makeCallbackCtx(data).ctx)
    const second = makeCallbackCtx(data)
    await handler.handleCallback(second.ctx)

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledTimes(1)
    expect(second.answer.mock.calls[0][0].text).toContain('已经绑定过')
  })

  it('④ 有效绑定 → 不再建群，只提示已是绑定状态', async () => {
    const { handler, deps, provisioner } = makeHandler({ findBoundPair: mock().mockResolvedValue({ tgChatId: 111n }) })
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]

    await handler.handleCallback(makeCallbackCtx(decodeCallbackData(firstFriendButton(buttons).data)).ctx)

    expect(provisioner.ensurePairForQQTarget).not.toHaveBeenCalled()
    expect(deps.editPickerMessage).toHaveBeenCalledWith(1001, 55, expect.stringContaining('✅ 已绑定'))
  })

  it('⑤ 失效绑定（PAIR_INACTIVE）：不显示 ✅、点击走重新绑定', async () => {
    const { handler, deps, provisioner } = makeHandler({
      // findBoundPair 只回有效绑定，失效的返回 undefined
      findBoundPair: mock().mockResolvedValue(undefined),
      isStaleLocally: mock().mockImplementation((id: string) => id === '20000'),
    })
    await handler.start(tgMsg, undefined)

    const [, text, buttons] = deps.sendPickerMessage.mock.calls[0]
    const labels = buttons.flat().map((button: any) => button.text)
    expect(labels).toContain('⚠️ 好友1 (20000)')
    expect(labels.some(label => label.startsWith('✅'))).toBe(false)
    expect(String(text)).toContain('带 ⚠️ 的是 TG 群已被删除/失效的好友绑定')

    const { ctx, answer } = makeCallbackCtx(decodeCallbackData(firstFriendButton(buttons).data))
    await handler.handleCallback(ctx)

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledTimes(1)
    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('20000', 'private', '好友1')
    expect(deps.editPickerMessage).toHaveBeenCalledWith(1001, 55, expect.stringContaining('♻️ 已重新绑定'))
    expect(answer.mock.calls[0][0].text).toContain('已重新绑定')
  })

  it('⑥ 翻页不触发建群', async () => {
    const { handler, deps, provisioner } = makeHandler()
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const next = buttons.flat().find((button: any) => decodeCallbackData(button.data).startsWith(`${ADD_FRIEND_CALLBACK_PREFIX}:p:`))

    await handler.handleCallback(makeCallbackCtx(decodeCallbackData(next.data)).ctx)

    expect(provisioner.ensurePairForQQTarget).not.toHaveBeenCalled()
    const [, , text, editedButtons] = deps.editPickerMessage.mock.calls[0]
    expect(String(text)).toContain('第 2/8 页')
    expect(editedButtons.flat().filter((button: any) => decodeCallbackData(button.data).startsWith(`${ADD_FRIEND_CALLBACK_PREFIX}:g:`)))
      .toHaveLength(12)
  })

  it('⑦ 非管理员点击被拒', async () => {
    const { handler, deps, provisioner } = makeHandler({ isAdmin: mock().mockReturnValue(false) })
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]

    const { ctx, answer } = makeCallbackCtx(decodeCallbackData(firstFriendButton(buttons).data), '999')
    const handled = await handler.handleCallback(ctx)

    expect(handled).toBe(true)
    expect(provisioner.ensurePairForQQTarget).not.toHaveBeenCalled()
    expect(answer.mock.calls[0][0].text).toContain('管理员')
  })

  it('⑧ 空好友列表给出手输兜底提示', async () => {
    const { handler, deps } = makeHandler({ listFriends: mock().mockResolvedValue([]) })
    await handler.start(tgMsg, undefined)

    expect(deps.sendPickerMessage).not.toHaveBeenCalled()
    expect(String(deps.replyText.mock.calls[0][1])).toContain('没拿到可选的 QQ 好友')
    expect(String(deps.replyText.mock.calls[0][1])).toContain('/addfriend <qq_user_id>')
  })

  it('⑨ 回调过期：提示重新 /addfriend 并清按钮', async () => {
    let now = 1_000
    const store = new AddTargetPickerSessionStore(10, 10, () => now)
    const { handler, deps } = makeHandler({}, store)
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const data = decodeCallbackData(buttons.flat()[0].data)

    now += 1_000
    const { ctx, answer } = makeCallbackCtx(data)
    await handler.handleCallback(ctx)

    expect(answer.mock.calls[0][0].text).toContain('过期')
    expect(answer.mock.calls[0][0].text).toContain('/addfriend')
    expect(String(deps.editPickerMessage.mock.calls.at(-1)![2])).toContain('过期')
  })

  it('⑩ 群选择器的回调数据不会被好友选择器处理', async () => {
    const { handler } = makeHandler()
    const handled = await handler.handleCallback(makeCallbackCtx('addgrp:g:123456:abcdef').ctx)
    expect(handled).toBe(false)
  })
})

describe('addFriendPicker / CommandsFeature 集成', () => {
  async function build(overrides: Record<string, unknown> = {}) {
    const { CommandsFeature } = await import('../CommandsFeature.js')
    const provisioner = {
      ensurePairForQQTarget: mock().mockResolvedValue({ tgChatId: 555n, qqRoomId: 20000n }),
      consumeInviteLink: mock().mockReturnValue('https://t.me/+xyz'),
    }
    const tgBot: any = {
      addNewMessageEventHandler: mock(),
      removeNewMessageEventHandler: mock(),
      me: { id: 9, username: 'napbot' },
      client: { getMessages: mock(), editMessage: mock().mockResolvedValue({ id: 55 }) },
      sendText: mock().mockResolvedValue({ id: 4242 }),
      dispatcher: { onCallbackQuery: mock() },
    }
    const qqClient: any = {
      on: mock(),
      off: mock(),
      uin: 10000,
      getGroupList: mock().mockResolvedValue([]),
      getFriendList: mock().mockResolvedValue(makeFriends(90)),
      ...overrides,
    }
    const instance: any = {
      id: 7,
      workMode: 'personal',
      owner: 'tg:u:42',
      config: {},
      forwardPairs: {
        reload: mock().mockResolvedValue(undefined),
        getAll: mock().mockReturnValue([]),
        findByTG: mock().mockReturnValue(undefined),
        findByQQ: mock().mockReturnValue(undefined),
        add: mock(),
      },
      ...(overrides.instance as any ?? {}),
    }

    const feature = new CommandsFeature(instance, tgBot, qqClient)
    spyOn((feature as any).permissionChecker, 'isAdmin').mockReturnValue(true)
    spyOn(feature as any, 'getPersonalPairProvisioner').mockReturnValue(provisioner)
    return { feature, tgBot, qqClient, instance, provisioner }
  }

  it('① /addfriend 无参 → 好友按钮消息；② /addfriend 123456 → 仍走手输', async () => {
    const { feature, tgBot, provisioner } = await build()

    await (feature as any).handleAddQQTargetCommand(tgMsg, [], 'private')

    const pickerCall = tgBot.sendText.mock.calls.find(([, , params]: any[]) => params?.replyMarkup)
    expect(pickerCall).toBeDefined()
    const buttons = pickerCall[2].replyMarkup.buttons.flat()
    expect(buttons).toHaveLength(ADD_TARGET_PAGE_SIZE + 1)
    expect(buttons.filter((button: any) => decodeCallbackData(button.data).startsWith(`${ADD_FRIEND_CALLBACK_PREFIX}:g:`))).toHaveLength(12)
    expect(String(pickerCall[1])).toContain('选择一个要绑定的 QQ 好友')

    const sendCountBefore = tgBot.sendText.mock.calls.length
    await (feature as any).handleAddQQTargetCommand(tgMsg, ['123456'], 'private')

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('123456', 'private')
    expect(tgBot.sendText.mock.calls.length).toBe(sendCountBefore + 1)
    expect(tgBot.sendText.mock.calls.at(-1)![2]?.replyMarkup).toBeUndefined()
  })

  it('③ 失效配对不算已绑定：列表打 ⚠️，点击走重新绑定', async () => {
    const stalePair = {
      id: 167,
      qqChatType: 'private',
      qqRoomId: 20000n,
      tgChatId: 999n,
      tgThreadId: null,
      flags: PAIR_INACTIVE_FLAG,
      instanceId: 7,
    }
    const activePair = {
      id: 168,
      qqChatType: 'private',
      qqRoomId: 20001n,
      tgChatId: 888n,
      tgThreadId: null,
      flags: 0,
      instanceId: 7,
    }
    const { feature, tgBot, provisioner } = await build()
    ;(feature as any).instance.forwardPairs.findByQQ = mock().mockImplementation((target: any) => {
      if (target?.type !== 'private')
        return undefined
      return target.id === '20000' ? stalePair : target.id === '20001' ? activePair : undefined
    })

    await (feature as any).handleAddQQTargetCommand(tgMsg, [], 'private')

    const pickerCall = tgBot.sendText.mock.calls.find(([, , params]: any[]) => params?.replyMarkup)
    const labels = pickerCall[2].replyMarkup.buttons.flat().map((button: any) => button.text)
    expect(labels).toContain('⚠️ 好友1 (20000)')
    expect(labels).toContain('✅ 好友2 (20001)')

    const staleButton = pickerCall[2].replyMarkup.buttons.flat()
      .find((button: any) => decodeCallbackData(button.data).startsWith('addfrn:g:20000:'))
    const callbackHandler = tgBot.dispatcher.onCallbackQuery.mock.calls[0][0]
    const answer = mock().mockResolvedValue(undefined)

    await callbackHandler({
      dataStr: decodeCallbackData(staleButton.data),
      chat: { id: 1001 },
      messageId: 55,
      user: { id: 42 },
      answer,
    })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledTimes(1)
    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('20000', 'private', '好友1')
    const editParams = tgBot.client.editMessage.mock.calls.at(-1)![0]
    expect(editParams.text).toContain('♻️ 已重新绑定')
  })
})
