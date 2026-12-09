import type { CommandConfig } from '@napgram/sdk'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import plugin from '../index.js'

type AnyRecord = Record<string, any>

interface FakeChat {
  chat?: { title?: string, type?: string }
  editTitle: ReturnType<typeof mock>
  setProfilePhoto: ReturnType<typeof mock>
  editAbout: ReturnType<typeof mock>
}

function makeChat(title = 'Old title'): FakeChat {
  return {
    chat: { title, type: 'supergroup' },
    editTitle: mock().mockResolvedValue(undefined),
    setProfilePhoto: mock().mockResolvedValue(undefined),
    editAbout: mock().mockResolvedValue(undefined),
  }
}

function makePair(overrides: Partial<AnyRecord> = {}): AnyRecord {
  return {
    id: 1,
    instanceId: 7,
    qqRoomId: '12345',
    qqChatType: 'group',
    qqDisplayName: 'Bound name',
    tgChatId: '-1001234567890',
    ...overrides,
  }
}

interface HarnessOptions {
  pair?: AnyRecord
  pairs?: AnyRecord[]
  userbotChat?: FakeChat
  botChat?: FakeChat
  database?: AnyRecord
}

interface Harness {
  commands: Map<string, CommandConfig>
  fetchUrls: string[]
  botChat: FakeChat
  userbotChat?: FakeChat
  instance: AnyRecord
  event: (overrides?: AnyRecord) => AnyRecord
  run: (name: string, event: AnyRecord) => Promise<void>
}

const originalFetch = globalThis.fetch

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const commands = new Map<string, CommandConfig>()
  const fetchUrls: string[] = []

  const ctx: AnyRecord = {
    pluginId: 'refresh',
    logger: { info: mock(), debug: mock(), warn: mock(), error: mock() },
    database: options.database,
    command: mock((config: CommandConfig) => {
      commands.set(config.name, config)
      return ctx
    }),
  }
  await (plugin.install as unknown as (context: unknown, config?: unknown) => Promise<void>)(ctx)

  const botChat = options.botChat ?? makeChat()
  const userbotChat = options.userbotChat

  const tgBot = {
    getChat: mock(async (chatId: number) => {
      if (!Number.isFinite(chatId))
        throw new Error('bad chat id')
      return botChat
    }),
  }

  const instance: AnyRecord = {
    id: 7,
    tgBot,
    forwardPairs: {
      findByTG: mock(() => options.pair),
      getAll: mock(() => options.pairs ?? []),
    },
  }
  if (userbotChat)
    instance.tgUserBot = { getChat: mock(async () => userbotChat) }

  globalThis.fetch = mock(async (url: string) => {
    fetchUrls.push(String(url))
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    } as unknown as Response
  }) as unknown as typeof fetch

  const event = (overrides: AnyRecord = {}): AnyRecord => {
    const replies: string[] = []
    return {
      platform: 'tg',
      channelId: '-1001234567890',
      channelType: 'group',
      threadId: undefined,
      reply: mock(async (text: string) => {
        replies.push(text)
        return { messageId: 'm1', timestamp: 0 }
      }),
      ...overrides,
      instance,
      tg: tgBot,
      replies,
    }
  }

  const run = async (name: string, evt: AnyRecord) => {
    const command = commands.get(name)
    if (!command)
      throw new Error(`command ${name} not registered`)
    await command.handler(evt as any, [])
  }

  return { commands, fetchUrls, botChat, userbotChat, instance, event, run }
}

describe('plugin-refresh', () => {
  beforeEach(() => {
    mock.clearAllMocks()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('registers refresh and refresh_all commands', async () => {
    const harness = await createHarness({ pair: makePair() })
    expect([...harness.commands.keys()].sort()).toEqual(['refresh', 'refresh_all'])
    expect(harness.commands.get('refresh_all')?.adminOnly).toBe(true)
  })

  it('rejects non-telegram platforms', async () => {
    const harness = await createHarness({ pair: makePair() })
    const evt = harness.event({ platform: 'qq' })
    await harness.run('refresh', evt)
    expect(evt.replies[0]).toContain('仅在 Telegram 端使用')
  })

  it('rejects when the chat has no bound pair', async () => {
    const harness = await createHarness({ pair: undefined })
    const evt = harness.event()
    await harness.run('refresh', evt)
    expect(evt.replies[0]).toContain('未绑定任何 QQ 群或好友')
    expect(harness.instance.forwardPairs.findByTG).toHaveBeenCalledWith('-1001234567890', undefined, true)
  })

  it('passes allowFallback = false to findByTG when invoked inside a Forum Topic', async () => {
    const harness = await createHarness({ pair: undefined })
    const evt = harness.event({ threadId: 77 })
    await harness.run('refresh', evt)
    expect(harness.instance.forwardPairs.findByTG).toHaveBeenCalledWith('-1001234567890', 77, false)
    expect(evt.replies[0]).toContain('未绑定任何 QQ 群或好友')
  })

  it('syncs a QQ friend pair: title "QQ 好友 <name>" + friend avatar, no about', async () => {
    const harness = await createHarness({
      pair: makePair({ qqChatType: 'private', qqRoomId: '55555', qqDisplayName: 'Old' }),
    })
    const evt = harness.event({
      qq: { getFriendInfo: mock(async () => ({ name: '  张三  ' })) },
    })

    await harness.run('refresh', evt)

    expect(harness.botChat.editTitle).toHaveBeenCalledWith('QQ 好友 张三')
    expect(harness.botChat.setProfilePhoto).toHaveBeenCalledTimes(1)
    expect(harness.botChat.editAbout).not.toHaveBeenCalled()
    expect(harness.fetchUrls[0]).toBe('https://q.qlogo.cn/g?b=qq&nk=55555&s=640')
    expect(evt.replies[1]).toContain('已刷新好友资料: 张三')
    expect(evt.replies[1]).toContain('标题: QQ 好友 张三')
    expect(evt.replies[1]).toContain('QQ 好友没有群公告')
  })

  it('tells the user there is nothing to sync when the friend is bound to a TG private chat', async () => {
    const harness = await createHarness({ pair: makePair({ qqChatType: 'private' }) })
    const evt = harness.event({
      channelType: 'private',
      qq: { getFriendInfo: mock(async () => ({ name: '张三' })) },
    })

    await harness.run('refresh', evt)

    expect(harness.botChat.editTitle).not.toHaveBeenCalled()
    expect(harness.botChat.setProfilePhoto).not.toHaveBeenCalled()
    expect(evt.replies[0]).toContain('TG 侧是私聊')
    expect(evt.replies[0]).toContain('没有群名、没有群头像可同步')
    expect(harness.fetchUrls).toHaveLength(0)
  })

  it('matches the PersonalSyncService title formula (whitespace collapsed, <> stripped, 120 chars)', async () => {
    const harness = await createHarness({ pair: makePair({ qqChatType: 'private' }) })
    const longName = `  A   <b>   ${'x'.repeat(200)}  `
    const expected = `QQ 好友 A b ${'x'.repeat(200)}`.replace(/[<>]/g, '').slice(0, 120).trim()
    const evt = harness.event({ qq: { getFriendInfo: mock(async () => ({ name: longName })) } })

    await harness.run('refresh', evt)

    expect(harness.botChat.editTitle).toHaveBeenCalledWith(expected)
    expect(expected.length).toBeLessThanOrEqual(120)
  })

  it('uses "QQ 群 <name>" title matching TgTitle.buildQqGroupTitle, group avatar url, notice as about', async () => {
    const harness = await createHarness({ pair: makePair() })
    const evt = harness.event({
      qq: {
        getGroupInfo: mock(async () => ({ name: '测试群' })),
        callApi: mock(async (method: string) => method === 'get_group_notice'
          ? { data: { notices: [{ text: '群公告正文' }] } }
          : null),
      },
    })

    await harness.run('refresh', evt)

    expect(harness.botChat.editTitle).toHaveBeenCalledWith('QQ 群 测试群')
    expect(harness.botChat.setProfilePhoto).toHaveBeenCalledTimes(1)
    expect(harness.botChat.editAbout).toHaveBeenCalledWith('群公告正文')
    expect(harness.fetchUrls[0]).toBe('https://p.qlogo.cn/gh/12345/12345/640/')
    expect(evt.replies[1]).toBe('✅ 已刷新群组信息: 测试群')
  })

  it('falls back to the UserBot when the Bot has no changeInfo rights', async () => {
    const botChat = makeChat()
    const userbotChat = makeChat()
    botChat.editTitle.mockRejectedValue(new Error('CHAT_ADMIN_REQUIRED'))

    const harness = await createHarness({ pair: makePair({ qqChatType: 'private' }), botChat, userbotChat })
    const evt = harness.event({ qq: { getFriendInfo: mock(async () => ({ name: '张三' })) } })

    await harness.run('refresh', evt)

    expect(userbotChat.editTitle).toHaveBeenCalledWith('QQ 好友 张三')
    expect(userbotChat.setProfilePhoto).toHaveBeenCalledTimes(1)
    expect(evt.replies[1]).toContain('✅ 已刷新好友资料: 张三')
  })

  it('reports a failure without touching the chat when QQ returns no friend name', async () => {
    const harness = await createHarness({ pair: makePair({ qqChatType: 'private', qqDisplayName: null }) })
    const evt = harness.event({ qq: { getFriendInfo: mock(async () => null) } })

    await harness.run('refresh', evt)

    expect(harness.botChat.editTitle).not.toHaveBeenCalled()
    expect(evt.replies[1]).toContain('获取 QQ 好友资料失败')
  })

  it('refresh_all includes friend pairs (QQ 好友 prefix) and group pairs, skips channels', async () => {
    const harness = await createHarness({
      pair: makePair(),
      pairs: [
        makePair({ id: 1, qqRoomId: '55555', qqChatType: 'private', tgChatId: '-1001111111111' }),
        makePair({ id: 2, qqRoomId: '88888', qqChatType: 'group', tgChatId: '-1002222222222' }),
        makePair({ id: 3, qqRoomId: '99999', qqChatType: 'channel', tgChatId: '-1003333333333' }),
      ],
    })
    const evt = harness.event({
      qq: {
        getFriendInfo: mock(async () => ({ name: '张三' })),
        getGroupInfo: mock(async () => ({ name: '测试群' })),
      },
    })

    await harness.run('refresh_all', evt)

    expect(harness.botChat.editTitle).toHaveBeenCalledWith('QQ 好友 张三')
    expect(harness.botChat.editTitle).toHaveBeenCalledWith('QQ 群 测试群')
    expect(harness.botChat.editTitle).toHaveBeenCalledTimes(2)
    expect(evt.replies[1]).toBe('✅ 刷新完成\n成功: 2\n失败: 0\n总计: 2')
  })

  it('prefers remark/group_remark, skips editTitle on NAME_LOCKED unless forced, upscales <512px PNG, and persists qqDisplayName', async () => {
    const sqlClient = mock(async (..._args: unknown[]) => undefined)
    const harness = await createHarness({
      pair: makePair({
        qqRoomId: '55555',
        qqChatType: 'private',
        qqDisplayName: 'Old Name',
        flags: 131072, // NAME_LOCKED
      }),
      database: { $client: sqlClient },
    })
    // Valid 1x1 PNG bytes
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    globalThis.fetch = mock(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: async () => tinyPng.buffer.slice(tinyPng.byteOffset, tinyPng.byteOffset + tinyPng.byteLength),
    }) as unknown as Response) as unknown as typeof fetch

    const evt = harness.event({
      qq: {
        getFriendList: mock(async () => [{ uin: '55555', remark: '好友备注', nick: '好友昵称' }]),
        getFriendInfo: mock(async () => ({ name: '好友昵称' })),
      },
    })

    // Locked without force -> editTitle skipped, qqDisplayName persisted
    await harness.run('refresh', evt)
    expect(harness.botChat.editTitle).not.toHaveBeenCalled()
    expect(harness.botChat.setProfilePhoto).toHaveBeenCalledTimes(1)
    const uploadedPhoto = harness.botChat.setProfilePhoto.mock.calls[0][0] as Uint8Array
    expect(uploadedPhoto).toBeInstanceOf(Uint8Array)
    expect(uploadedPhoto.byteLength).toBeGreaterThan(tinyPng.byteLength)
    expect(sqlClient).toHaveBeenCalledTimes(1)
    expect(sqlClient.mock.calls[0].slice(1)).toEqual(['好友备注', 1])

    // With force arg -> editTitle called
    const refreshCmd = harness.commands.get('refresh')!
    await refreshCmd.handler(evt as any, ['force'])
    expect(harness.botChat.editTitle).toHaveBeenCalledWith('QQ 好友 好友备注')
  })
})
