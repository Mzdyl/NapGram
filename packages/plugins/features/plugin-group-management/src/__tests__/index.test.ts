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
})
