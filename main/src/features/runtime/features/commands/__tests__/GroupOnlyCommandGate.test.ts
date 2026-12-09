import type { UnifiedMessage } from '@napgram/message-kit'
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as actualForwardPairChatType from '../utils/ForwardPairChatType.js'

// 只替换配对查询：让 isFriendPairCommand 走真实实现，但不需要数据库。
mock.module('../utils/ForwardPairChatType.js', async () => {
  return {
    ...actualForwardPairChatType,
    findPairByTGWithChatType: mock().mockResolvedValue(undefined),
    findPairByQQWithChatType: mock().mockResolvedValue(undefined),
  }
})

const { buildGroupOnlyCommandNotice, CommandsFeature, QQ_GROUP_ONLY_PLUGIN_COMMANDS } = await import('../CommandsFeature.js')

/** 保留在集合里的命令：只有在群里才有意义的操作 */
const EXPECTED_GROUP_ONLY_COMMANDS = [
  'admin',
  'ban',
  'card',
  'groupname',
  'honor',
  'kick',
  'mute',
  'muteall',
  'nick',
  'title',
  'unban',
  'unmuteall',
]

/** 好友会话里同样可用的命令，必须放行到 handler */
const FRIEND_SAFE_COMMANDS = ['poke', 'refresh', 'refresh_all', 'like']

const FRIEND_PAIR = { id: 1, qqRoomId: 10001n, tgChatId: 20002n, qqChatType: 'private' }
const GROUP_PAIR = { id: 2, qqRoomId: 30003n, tgChatId: 20002n, qqChatType: 'group' }

function makeTelegramMessage(commandName: string, platform: 'telegram' | 'qq' = 'telegram'): UnifiedMessage {
  return {
    id: 'cmd-1',
    platform,
    chat: { id: platform === 'telegram' ? '20002' : '30003', type: 'group' },
    sender: { id: '42', name: 'tester' },
    content: [{ type: 'text', data: { text: `/${commandName}` } }],
    timestamp: Date.now(),
    metadata: {},
  } as unknown as UnifiedMessage
}

async function makeFeature() {
  const instance = {
    id: 1,
    config: {},
    workMode: 'group',
    forwardPairs: {
      findByTG: mock(),
      findByQQ: mock(),
      getAll: mock().mockReturnValue([]),
      add: mock(),
    },
  } as any
  const tgBot = {
    on: mock(),
    addNewMessageEventHandler: mock(),
    sendText: mock().mockResolvedValue({ id: 1 }),
    me: { id: 999, username: 'napbot' },
  } as any
  const qqClient = { on: mock(), off: mock(), uin: 1000 } as any

  const feature = new CommandsFeature(instance, tgBot, qqClient) as any
  // 让构造期异步的默认命令注册先跑完，避免与断言互相干扰
  await Promise.resolve()
  return { feature, instance, tgBot, qqClient }
}

/** 通过真实的插件命令注册入口挂一个命令，返回它的 handler mock */
function registerPluginCommand(feature: any, name: string) {
  const handler = mock().mockResolvedValue(undefined)
  feature.registerPluginCommand({ name, handler }, { getCommands: () => new Map(), logger: undefined })
  return handler
}

describe('QQ_GROUP_ONLY_PLUGIN_COMMANDS 名单', () => {
  it('只保留真正只对群有意义的命令', () => {
    expect([...QQ_GROUP_ONLY_PLUGIN_COMMANDS.keys()].sort()).toEqual(EXPECTED_GROUP_ONLY_COMMANDS)
  })

  it('好友可用的命令（poke / refresh / refresh_all / like）不在集合里', () => {
    for (const name of FRIEND_SAFE_COMMANDS) {
      expect(QQ_GROUP_ONLY_PLUGIN_COMMANDS.has(name)).toBe(false)
      expect(buildGroupOnlyCommandNotice(name)).toBeNull()
    }
  })

  it('拦截文案带命令名和具体原因，而不是笼统的“群相关指令不可用”', () => {
    for (const [name, reason] of QQ_GROUP_ONLY_PLUGIN_COMMANDS) {
      const notice = buildGroupOnlyCommandNotice(name)
      expect(notice).not.toBeNull()
      expect(notice!).toContain(`/${name}`)
      expect(notice!).toContain('只对 QQ 群生效')
      expect(notice!).toContain('当前是好友绑定')
      expect(notice!).toContain(reason)
      expect(notice!).not.toContain('QQ 群相关指令不可用')
    }
  })

  it('命令名大小写不敏感', () => {
    const notice = buildGroupOnlyCommandNotice('MuteAll')
    expect(notice).not.toBeNull()
    expect(notice!).toContain('只对 QQ 群生效')
    expect(notice).toContain(QQ_GROUP_ONLY_PLUGIN_COMMANDS.get('muteall')!)
  })
})

describe('好友绑定下的插件命令门禁', () => {
  let feature: any
  let pairLookup: any

  beforeEach(async () => {
    ;({ feature } = await makeFeature())
    ;({ findPairByTGWithChatType: pairLookup } = await import('../utils/ForwardPairChatType.js') as any)
    pairLookup.mockReset()
    pairLookup.mockResolvedValue(FRIEND_PAIR)
    spyOn(feature.commandContext, 'replyTG').mockResolvedValue(1)
  })

  it('集合里的命令在好友配对下被拦，文案含命令名与真实原因', async () => {
    for (const name of EXPECTED_GROUP_ONLY_COMMANDS) {
      feature.commandContext.replyTG.mockClear()
      const handler = registerPluginCommand(feature, name)

      const command = feature.registry.get(name)
      expect(command).toBeDefined()
      await command.handler(makeTelegramMessage(name), [])

      expect(handler).not.toHaveBeenCalled()
      expect(feature.commandContext.replyTG).toHaveBeenCalledTimes(1)
      const [chatId, text] = feature.commandContext.replyTG.mock.calls[0]
      expect(String(chatId)).toBe('20002')
      expect(text).toContain(`/${name}`)
      expect(text).toContain('只对 QQ 群生效')
      expect(text).toContain(QQ_GROUP_ONLY_PLUGIN_COMMANDS.get(name)!)
    }
  })

  it('移出集合的命令在好友配对下不被拦，能进 handler', async () => {
    for (const name of FRIEND_SAFE_COMMANDS) {
      feature.commandContext.replyTG.mockClear()
      const handler = registerPluginCommand(feature, name)

      const command = feature.registry.get(name)
      expect(command).toBeDefined()
      await command.handler(makeTelegramMessage(name), ['arg'])

      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler.mock.calls[0][1]).toEqual(['arg'])
      expect(feature.commandContext.replyTG).not.toHaveBeenCalled()
    }
  })

  it('群绑定时群专用命令照常执行', async () => {
    pairLookup.mockResolvedValue(GROUP_PAIR)
    const handler = registerPluginCommand(feature, 'muteall')

    await feature.registry.get('muteall').handler(makeTelegramMessage('muteall'), [])

    expect(handler).toHaveBeenCalledTimes(1)
    expect(feature.commandContext.replyTG).not.toHaveBeenCalled()
  })

  it('频道绑定时群专用命令同样被拦截', async () => {
    pairLookup.mockResolvedValue({ id: 3, qqRoomId: 40004n, tgChatId: 20002n, qqChatType: 'channel' })
    const handler = registerPluginCommand(feature, 'muteall')

    await feature.registry.get('muteall').handler(makeTelegramMessage('muteall'), [])

    expect(handler).not.toHaveBeenCalled()
    expect(feature.commandContext.replyTG).toHaveBeenCalledTimes(1)
  })

  it('未绑定（找不到 pair）时不拦截', async () => {
    pairLookup.mockResolvedValue(undefined)
    const handler = registerPluginCommand(feature, 'muteall')

    await feature.registry.get('muteall').handler(makeTelegramMessage('muteall'), [])

    expect(handler).toHaveBeenCalledTimes(1)
    expect(feature.commandContext.replyTG).not.toHaveBeenCalled()
  })

  it('QQ 侧发起的命令不走好友门禁', async () => {
    const handler = registerPluginCommand(feature, 'honor')

    await feature.registry.get('honor').handler(makeTelegramMessage('honor', 'qq'), [])

    expect(handler).toHaveBeenCalledTimes(1)
    expect(feature.commandContext.replyTG).not.toHaveBeenCalled()
  })
})
