import * as actualMessageKit from '@napgram/message-kit'
import { describe, expect, it, mock, spyOn } from 'bun:test'
import * as actualSharedUtils from '../../../../../shared/utils/index.js'
import { ADD_GROUP_PAGE_SIZE, AddGroupPickerSessionStore, buildPageCallbackData, buildSelectCallbackData, parseAddGroupCallbackData, renderAddGroupPickerPage, toAddGroupOptions, toInlineKeyboardMarkup } from '../services/AddGroupPicker.js'
import { AddGroupPickerHandler } from '../handlers/AddGroupPickerHandler.js'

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

function makeGroups(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: String(100000 + index),
    type: 'group' as const,
    name: `测试群${index + 1}`,
  }))
}

function makeHandler(overrides: Partial<Parameters<typeof AddGroupPickerHandler.prototype.constructor>[0]> = {} as any, store?: any) {
  const provisioner = {
    ensurePairForQQTarget: mock().mockResolvedValue({ tgChatId: 987654n, qqRoomId: 100000n }),
    consumeInviteLink: mock().mockReturnValue('https://t.me/+invite'),
  }
  const deps: any = {
    isAdmin: mock().mockReturnValue(true),
    isPersonalMode: mock().mockReturnValue(true),
    listGroups: mock().mockResolvedValue(makeGroups(20)),
    findBoundPair: mock().mockResolvedValue(undefined),
    isBoundLocally: mock().mockReturnValue(false),
    getProvisioner: mock().mockReturnValue(provisioner),
    sendPickerMessage: mock().mockResolvedValue(4242),
    replyText: mock().mockResolvedValue(undefined),
    editPickerMessage: mock().mockResolvedValue(undefined),
    ...overrides,
  }
  const handler = new AddGroupPickerHandler(deps, store)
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
  content: [{ type: 'text', data: { text: '/addgroup' } }],
  timestamp: Date.now(),
} as any

describe('addGroupPicker / 纯逻辑', () => {
  it('每页最多 12 个群按钮，第 1 页有上一页/下一页', () => {
    const session = new AddGroupPickerSessionStore().create(makeGroups(25).map(g => ({ id: g.id, name: g.name })))
    const page = renderAddGroupPickerPage({ session, page: 0 })

    expect(ADD_GROUP_PAGE_SIZE).toBe(12)
    expect(page.groupButtons).toHaveLength(12)
    expect(page.totalPages).toBe(3)
    expect(page.text).toContain('共 25 个')
    expect(page.text).toContain('第 1/3 页')

    const navRow = page.buttons[page.buttons.length - 1]
    expect(navRow.map(button => button.text)).toEqual(['下一页 »'])
  })

  it('翻页后群按钮与导航行同步变化', () => {
    const session = new AddGroupPickerSessionStore().create(makeGroups(25).map(g => ({ id: g.id, name: g.name })))
    const last = renderAddGroupPickerPage({ session, page: 2 })

    expect(last.groupButtons).toHaveLength(1)
    expect(last.page).toBe(2)
    expect(last.buttons[last.buttons.length - 1].map(button => button.text)).toEqual(['« 上一页'])
  })

  it('已绑定的群带 ✅ 标记', () => {
    const session = new AddGroupPickerSessionStore().create([{ id: '100000', name: '甲群' }, { id: '100001', name: '乙群' }])
    const page = renderAddGroupPickerPage({ session, page: 0, boundIds: new Set(['100001']) })

    expect(page.groupButtons[0].text).toBe('甲群 (100000)')
    expect(page.groupButtons[1].text).toBe('✅ 乙群 (100001)')
  })

  it('回调数据往返解析，且阴影数据长度不超过 64 字节', () => {
    const select = buildSelectCallbackData('1234567890', 'abcdef123456')
    const page = buildPageCallbackData(3, 'abcdef123456')

    expect(parseAddGroupCallbackData(select)).toEqual({ action: 'select', value: '1234567890', nonce: 'abcdef123456' })
    expect(parseAddGroupCallbackData(page)).toEqual({ action: 'page', value: '3', nonce: 'abcdef123456' })
    expect(new TextEncoder().encode(select).length).toBeLessThanOrEqual(64)
    expect(new TextEncoder().encode(page).length).toBeLessThanOrEqual(64)
    expect(parseAddGroupCallbackData('other:g:1:x')).toBeNull()
    expect(parseAddGroupCallbackData('addgrp:g:1')).toBeNull()
    expect(parseAddGroupCallbackData(null)).toBeNull()
  })

  it('按钮转成 mtcute inline keyboard（callback + 字节 data）', () => {
    const markup: any = toInlineKeyboardMarkup([[{ text: '选择', data: 'addgrp:g:1:abc' }]])
    expect(markup.type).toBe('inline')
    expect(markup.buttons[0][0].type).toBe('callback')
    expect(markup.buttons[0][0].text).toBe('选择')
    expect(decodeCallbackData(markup.buttons[0][0].data)).toBe('addgrp:g:1:abc')
  })

  it('getGroupList 结果 → 选项，过滤空 id', () => {
    const options = toAddGroupOptions([{ id: '1', type: 'group', name: 'a' }, { id: '' as any, type: 'group', name: 'b' } as any])
    expect(options).toEqual([{ id: '1', name: 'a' }])
    expect(toAddGroupOptions(undefined)).toEqual([])
  })

  it('会话过期后取不到', () => {
    let now = 1_000
    const store = new AddGroupPickerSessionStore(50, 10, () => now)
    const session = store.create([{ id: '1', name: 'x' }])
    expect(store.get(session.nonce)).toBeDefined()
    now += 100
    expect(store.get(session.nonce)).toBeUndefined()
  })
})

describe('addGroupPicker / handler', () => {
  it('① 无参数：发出带按钮的消息，群按钮 ≤12', async () => {
    const { handler, deps } = makeHandler()
    await handler.start(tgMsg, undefined)

    expect(deps.sendPickerMessage).toHaveBeenCalledTimes(1)
    const [, text, buttons] = deps.sendPickerMessage.mock.calls[0]
    expect(String(text)).toContain('共 20 个')
    expect(buttons.flat().filter((button: any) => decodeCallbackData(button.data).startsWith('addgrp:g:')).length)
      .toBeLessThanOrEqual(12)
  })

  it('② 点击按钮：建群一次并编辑原消息', async () => {
    const { handler, deps, provisioner } = makeHandler()
    await handler.start(tgMsg, undefined)

    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const first = buttons.flat().find((button: any) => decodeCallbackData(button.data).startsWith('addgrp:g:'))
    const { ctx, answer } = makeCallbackCtx(decodeCallbackData(first.data))

    const handled = await handler.handleCallback(ctx)

    expect(handled).toBe(true)
    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledTimes(1)
    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('100000', 'group', '测试群1')
    expect(deps.editPickerMessage).toHaveBeenCalledWith(1001, 55, expect.stringContaining('✅ 已绑定'))
    expect(answer).toHaveBeenCalled()
  })

  it('③ 重复点击不重复建群', async () => {
    const { handler, deps, provisioner } = makeHandler()
    await handler.start(tgMsg, undefined)

    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const data = decodeCallbackData(buttons.flat().find((b: any) => decodeCallbackData(b.data).startsWith('addgrp:g:')).data)

    const first = makeCallbackCtx(data)
    await handler.handleCallback(first.ctx)
    const second = makeCallbackCtx(data)
    await handler.handleCallback(second.ctx)

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledTimes(1)
    expect(second.answer.mock.calls[0][0].text).toContain('已经绑定过')
  })

  it('③b 已绑定的群：不再调用建群', async () => {
    const { handler, deps, provisioner } = makeHandler({ findBoundPair: mock().mockResolvedValue({ tgChatId: 111n }) } as any)
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const data = decodeCallbackData(buttons.flat().find((b: any) => decodeCallbackData(b.data).startsWith('addgrp:g:')).data)

    await handler.handleCallback(makeCallbackCtx(data).ctx)

    expect(provisioner.ensurePairForQQTarget).not.toHaveBeenCalled()
    expect(deps.editPickerMessage).toHaveBeenCalledWith(1001, 55, expect.stringContaining('✅ 已绑定'))
  })

  it('④ 翻页编辑原消息，不重复建群', async () => {
    const { handler, deps, provisioner } = makeHandler()
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const next = buttons.flat().find((b: any) => decodeCallbackData(b.data).startsWith('addgrp:p:'))

    await handler.handleCallback(makeCallbackCtx(decodeCallbackData(next.data)).ctx)

    expect(provisioner.ensurePairForQQTarget).not.toHaveBeenCalled()
    const [, , text, editedButtons] = deps.editPickerMessage.mock.calls[0]
    expect(String(text)).toContain('第 2/2 页')
    expect(editedButtons.flat()).toHaveLength(8 + 1) // 20 群 → 第 2 页 8 个 + 上一页
  })

  it('⑤ 非管理员点击被拒', async () => {
    const { handler, deps, provisioner } = makeHandler({ isAdmin: mock().mockReturnValue(false) } as any)
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const data = decodeCallbackData(buttons.flat().find((b: any) => decodeCallbackData(b.data).startsWith('addgrp:g:')).data)

    const { ctx, answer } = makeCallbackCtx(data, '999')
    const handled = await handler.handleCallback(ctx)

    expect(handled).toBe(true)
    expect(provisioner.ensurePairForQQTarget).not.toHaveBeenCalled()
    expect(answer.mock.calls[0][0]).toEqual({ text: expect.stringContaining('管理员'), alert: true })
    expect(deps.editPickerMessage).not.toHaveBeenCalled()
  })

  it('群列表为空给出明确提示', async () => {
    const { handler, deps } = makeHandler({ listGroups: mock().mockResolvedValue([]) } as any)
    await handler.start(tgMsg, undefined)

    expect(deps.sendPickerMessage).not.toHaveBeenCalled()
    expect(String(deps.replyText.mock.calls[0][1])).toContain('没拿到可选的 QQ 群')
  })

  it('回调过期：提示重开并清掉按钮', async () => {
    let now = 1_000
    const store = new AddGroupPickerSessionStore(10, 10, () => now)
    const { handler, deps } = makeHandler({}, store)
    await handler.start(tgMsg, undefined)
    const [, , buttons] = deps.sendPickerMessage.mock.calls[0]
    const data = decodeCallbackData(buttons.flat()[0].data)

    now += 1_000
    const { ctx, answer } = makeCallbackCtx(data)
    await handler.handleCallback(ctx)

    expect(answer.mock.calls[0][0].text).toContain('过期')
    const editCall = deps.editPickerMessage.mock.calls.at(-1)
    expect(String(editCall![2])).toContain('过期')
  })

  it('非本链路的回调数据不处理', async () => {
    const { handler } = makeHandler()
    const handled = await handler.handleCallback(makeCallbackCtx('other:thing').ctx)
    expect(handled).toBe(false)
  })
})

describe('addGroupPicker / CommandsFeature 集成', () => {
  async function build() {
    const { CommandsFeature } = await import('../CommandsFeature.js')
    const provisioner = {
      ensurePairForQQTarget: mock().mockResolvedValue({ tgChatId: 555n, qqRoomId: 100000n }),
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
      getGroupList: mock().mockResolvedValue(makeGroups(20)),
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
    }

    const feature = new CommandsFeature(instance, tgBot, qqClient)
    spyOn((feature as any).permissionChecker, 'isAdmin').mockReturnValue(true)
    spyOn(feature as any, 'getPersonalPairProvisioner').mockReturnValue(provisioner)
    return { feature, tgBot, qqClient, instance, provisioner }
  }

  it('订阅了 callback query 事件', async () => {
    const { tgBot } = await build()
    expect(tgBot.dispatcher.onCallbackQuery).toHaveBeenCalledWith(expect.any(Function))
  })

  it('① /addgroup 无参 → 发按钮消息；④ /addgroup 123456 → 仍走手输建群', async () => {
    const { feature, tgBot, provisioner } = await build()

    await (feature as any).handleAddQQTargetCommand(tgMsg, [], 'group')

    const pickerCall = tgBot.sendText.mock.calls.find(([, , params]: any[]) => params?.replyMarkup)
    expect(pickerCall).toBeDefined()
    const buttons = pickerCall[2].replyMarkup.buttons.flat()
    expect(buttons.length).toBeLessThanOrEqual(ADD_GROUP_PAGE_SIZE + 1)
    expect(buttons.filter((b: any) => decodeCallbackData(b.data).startsWith('addgrp:g:'))).toHaveLength(12)
    expect(pickerCall[2].replyMarkup.type).toBe('inline')

    const sendCountBefore = tgBot.sendText.mock.calls.length
    await (feature as any).handleAddQQTargetCommand(tgMsg, ['123456'], 'group')

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledWith('123456', 'group')
    expect(tgBot.sendText.mock.calls.length).toBe(sendCountBefore + 1)
    const manualReply = tgBot.sendText.mock.calls.at(-1)!
    expect(manualReply[2]?.replyMarkup).toBeUndefined()
  })

  it('② 点击真实按钮 → 建群一次 + 编辑原消息清掉按钮', async () => {
    const { feature, tgBot, provisioner } = await build()
    await (feature as any).handleAddQQTargetCommand(tgMsg, [], 'group')

    const pickerCall = tgBot.sendText.mock.calls.find(([, , params]: any[]) => params?.replyMarkup)
    const groupButton = pickerCall[2].replyMarkup.buttons.flat()
      .find((b: any) => decodeCallbackData(b.data).startsWith('addgrp:g:'))
    const callbackHandler = tgBot.dispatcher.onCallbackQuery.mock.calls[0][0]
    const answer = mock().mockResolvedValue(undefined)

    await callbackHandler({
      dataStr: decodeCallbackData(groupButton.data),
      chat: { id: 1001 },
      messageId: 55,
      user: { id: 42 },
      answer,
    })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(provisioner.ensurePairForQQTarget).toHaveBeenCalledTimes(1)
    expect(tgBot.client.editMessage).toHaveBeenCalledTimes(1)
    const editParams = tgBot.client.editMessage.mock.calls[0][0]
    expect(editParams.message).toBe(55)
    expect(editParams.text).toContain('✅ 已绑定')
    expect(editParams.replyMarkup).toEqual({ type: 'inline', buttons: [] })
    expect(answer).toHaveBeenCalled()
  })

  it('③ prefixes nonce with instanceId and ignores callbacks from other instances', async () => {
    const { feature, tgBot } = await build()
    await (feature as any).handleAddQQTargetCommand(tgMsg, [], 'group')

    const pickerCall = tgBot.sendText.mock.calls.find(([, , params]: any[]) => params?.replyMarkup)
    const groupButton = pickerCall[2].replyMarkup.buttons.flat()
      .find((b: any) => decodeCallbackData(b.data).startsWith('addgrp:g:'))
    expect(decodeCallbackData(groupButton.data)).toMatch(/^addgrp:g:\d+:7_/)

    const callbackHandler = tgBot.dispatcher.onCallbackQuery.mock.calls[0][0]
    const answer = mock().mockResolvedValue(undefined)
    await callbackHandler({
      dataStr: 'addgrp:g:100000:99_abcdef123456',
      chat: { id: 1001 },
      messageId: 55,
      user: { id: 42 },
      answer,
    })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(answer).not.toHaveBeenCalled()
    expect(tgBot.client.editMessage).not.toHaveBeenCalled()
  })
})
