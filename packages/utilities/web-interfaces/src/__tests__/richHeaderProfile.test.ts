import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { clearRichHeaderCaches, loadRichHeaderView } from '../richHeaderProfile.js'

/**
 * `loadRichHeaderView` 的缓存层。
 *
 * 回归背景：资料卡是被消息里的链接触发的，Telegram 抓一次预览就会打一次
 * `/richHeader/...`（实测每条消息 2 次），而旧实现每次都现打
 * `get_group_member_info` + `get_stranger_info` 两个 RPC，失败还退避重试 ×3。
 */

function createClient(overrides: Record<string, any> = {}) {
  return {
    getGroupMemberInfo: mock(async (_groupId: string, _userId: string): Promise<any> => ({
      nickname: '群昵称',
      card: '群名片',
      role: 'member',
      join_time: 1,
      last_sent_time: 2,
    })),
    getFriendInfo: mock(async (_uin: string): Promise<any> => null),
    getUserInfo: mock(async (_userId: string): Promise<any> => ({ nickname: '群昵称', qid: 'QID' })),
    ...overrides,
  } as any
}

describe('loadRichHeaderView 缓存', () => {
  beforeEach(() => {
    clearRichHeaderCaches()
  })

  it('同一 (chatType, roomId, userId) 在 60 秒窗口内只打一次 QQ RPC', async () => {
    const client = createClient()
    const input = { chatType: 'group', roomId: '123456', userId: '789' }

    await loadRichHeaderView(client, input)
    await loadRichHeaderView(client, input)

    expect(client.getGroupMemberInfo).toHaveBeenCalledTimes(1)
    expect(client.getUserInfo).toHaveBeenCalledTimes(1)
  })

  it('不同 userId / roomId 各自独立缓存', async () => {
    const client = createClient()

    await loadRichHeaderView(client, { chatType: 'group', roomId: '123456', userId: '789' })
    await loadRichHeaderView(client, { chatType: 'group', roomId: '123456', userId: '790' })

    expect(client.getGroupMemberInfo).toHaveBeenCalledTimes(2)
  })

  it('失败的那次不进缓存（下一次仍然会重试）', async () => {
    const boom = mock(async (): Promise<any> => {
      throw new Error('napcat down')
    })
    const client = createClient({ getGroupMemberInfo: boom })

    await expect(loadRichHeaderView(client, { chatType: 'group', roomId: '1', userId: '2' })).rejects.toThrow('napcat down')
    await expect(loadRichHeaderView(client, { chatType: 'group', roomId: '1', userId: '2' })).rejects.toThrow('napcat down')

    expect(boom).toHaveBeenCalledTimes(2)
  })
})
