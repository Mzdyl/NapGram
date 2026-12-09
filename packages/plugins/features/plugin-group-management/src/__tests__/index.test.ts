import { describe, expect, it, mock } from 'bun:test'
import plugin from '../index.js'

describe('plugin-group-management', () => {
  it('resolves reply target QQ UIN from ctx.database first and treats botUin === "0" as empty', async () => {
    const commands = new Map<string, any>()
    const banUser = mock(async () => {})
    const getGroupMemberInfo = mock(async (_g: string, u: string) => ({
      role: u === '10000' ? 'owner' : 'member',
      nickname: 'Member',
    }))

    const ctx: any = {
      pluginId: 'group-management',
      logger: { info: mock(), debug: mock(), warn: mock(), error: mock() },
      database: {
        query: {
          message: {
            findFirst: mock(async () => ({ qqSenderId: 55555n })),
          },
        },
      },
      command: (cfg: any) => {
        commands.set(cfg.name, cfg)
        return ctx
      },
    }

    await (plugin.install as any)(ctx)
    const banCmd = commands.get('ban')!

    const makeEvent = (botUin: string | number) => ({
      platform: 'tg',
      instanceId: 1,
      channelId: '-1001',
      sender: { userId: 'tg:u:1', userName: 'admin' },
      message: { id: '10', text: '/ban', segments: [{ type: 'reply', data: { messageId: '99', senderId: '77777777' } }], timestamp: 0 },
      raw: { replyToMessage: { id: 99, senderId: 77777777 } },
      qq: { uin: botUin, banUser, getGroupMemberInfo },
      instance: {
        id: 1,
        forwardPairs: { findByTG: () => ({ qqRoomId: 20002n }) },
      },
      reply: mock(async () => ({ messageId: '1', timestamp: 0 })),
    })

    // botUin === '0' is treated as empty
    const zeroEvent = makeEvent('0')
    await banCmd.handler(zeroEvent, [])
    expect(banUser).not.toHaveBeenCalled()
    expect(zeroEvent.reply).toHaveBeenCalledWith(expect.stringContaining('无法获取机器人 QQ 号'))

    // Valid botUin resolves targetUin from DB (55555), NOT reply.senderId (77777777)
    const okEvent = makeEvent('10000')
    await banCmd.handler(okEvent, [])
    expect(banUser).toHaveBeenCalledWith('20002', '55555', 1800)
  })

  it('passes !event.threadId to findByTG, rejects non-group bindings, and falls back to explicit UIN when reply cannot resolve', async () => {
    const commands = new Map<string, any>()
    const setGroupCard = mock(async () => {})
    const setGroupAdmin = mock(async () => {})
    const getGroupMemberInfo = mock(async (_g: string, _u: string) => ({
      role: 'owner',
      nickname: 'Owner',
    }))

    const ctx: any = {
      pluginId: 'group-management',
      logger: { info: mock(), debug: mock(), warn: mock(), error: mock() },
      database: {
        query: {
          message: {
            findFirst: mock(async () => null),
          },
        },
      },
      command: (cfg: any) => {
        commands.set(cfg.name, cfg)
        return ctx
      },
    }

    await (plugin.install as any)(ctx)

    // 1. Forum topic passes allowFallback = false; non-group binding is rejected
    const findByTG = mock(() => ({ qqRoomId: 10001n, qqChatType: 'private' }))
    const privateEvent: any = {
      platform: 'tg',
      instanceId: 1,
      channelId: '-1001',
      threadId: 42,
      sender: { userId: 'tg:u:1', userName: 'admin' },
      message: { id: '1', text: '/card 123456 新名片', segments: [], timestamp: 0 },
      raw: {},
      qq: { uin: '10000', setGroupCard, getGroupMemberInfo },
      instance: { id: 1, forwardPairs: { findByTG } },
      reply: mock(async () => ({ messageId: '1', timestamp: 0 })),
    }

    await commands.get('card')!.handler(privateEvent, ['123456', '新名片'])
    expect(findByTG).toHaveBeenCalledWith('-1001', 42, false)
    expect(setGroupCard).not.toHaveBeenCalled()
    expect(privateEvent.reply).toHaveBeenCalledWith(expect.stringContaining('仅支持 QQ 群绑定'))

    // 2. When reply target resolution returns null, /card and /admin fall through to explicit UIN in args
    const groupFindByTG = mock(() => ({ qqRoomId: 20002n, qqChatType: 'group' }))
    const makeUnmappedReplyEvent = () => ({
      platform: 'tg',
      instanceId: 1,
      channelId: '-1001',
      threadId: undefined,
      sender: { userId: 'tg:u:1', userName: 'admin' },
      message: { id: '2', text: '/card 123456 新名片', segments: [{ type: 'reply', data: { messageId: '88' } }], timestamp: 0 },
      raw: { replyToMessage: { id: 88, sender: { id: 999 }, entities: [] } },
      qq: { uin: '10000', setGroupCard, setGroupAdmin, getGroupMemberInfo },
      instance: { id: 1, forwardPairs: { findByTG: groupFindByTG } },
      reply: mock(async () => ({ messageId: '1', timestamp: 0 })),
    })

    await commands.get('card')!.handler(makeUnmappedReplyEvent(), ['123456', '新名片'])
    expect(groupFindByTG).toHaveBeenCalledWith('-1001', undefined, true)
    expect(setGroupCard).toHaveBeenCalledWith('20002', '123456', '新名片')

    await commands.get('admin')!.handler(makeUnmappedReplyEvent(), ['123456', 'on'])
    expect(setGroupAdmin).toHaveBeenCalledWith('20002', '123456', true)
  })
})
