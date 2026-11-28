import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'

/**
 * `/richHeader/:apiKey/:userId` 的聊天类型分流。
 *
 * 回归背景：私聊 pair 的 `qqRoomId` 是好友 QQ 号，旧实现照样调用
 * `get_group_member_info` → NapCat retcode 1200 → 被当成可重试错误每分钟刷一轮。
 *  ① 私聊 pair 不触发 `getGroupMemberInfo`
 *  ② 群 pair 仍然调用 `getGroupMemberInfo`
 *  ③ 资料全缺失时回退到简单卡片
 */

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  trace: () => {},
}

mock.module('../web-deps.js', () => ({
  env: { WEB_ENDPOINT: 'https://web.example', DATA_DIR: '/tmp' },
  getLogger: () => silentLogger,
  telemetry: { captureException: () => {} },
}))

mock.module('../web-http.js', () => ({
  formatDate: (ms: number) => `date:${ms}`,
}))

const getGroupMemberInfo = mock(async (_groupId?: string, _userId?: string): Promise<any> => null)
const getFriendInfo = mock(async (_uin?: string): Promise<any> => null)
const getUserInfo = mock(async (_userId?: string): Promise<any> => null)

const instance: any = {
  forwardPairs: { getAll: () => pairs },
  qqClient: {
    getGroupMemberInfo,
    getFriendInfo,
    getUserInfo,
  },
}

let pairs: any[] = []

mock.module('../runtime-context.js', () => ({
  createAdminQueryContext: () => ({
    listInstances: () => [instance],
  }),
}))

const registerRichHeader = (await import('../richHeader.js')).default
const { clearRichHeaderCaches } = await import('../richHeaderProfile.js')

async function requestHeader(userId = '789') {
  const app = Fastify()
  await registerRichHeader(app as any)
  const response = await app.inject({ method: 'GET', url: `/richHeader/api-key/${userId}` })
  await app.close()
  return response.body
}

describe('richHeader 聊天类型分流', () => {
  beforeEach(() => {
    getGroupMemberInfo.mockReset()
    getFriendInfo.mockReset()
    getUserInfo.mockReset()
    getGroupMemberInfo.mockResolvedValue(null)
    getFriendInfo.mockResolvedValue(null)
    getUserInfo.mockResolvedValue(null)
    clearRichHeaderCaches()
    pairs = []
  })

  it('私聊 pair 不调用 get_group_member_info，改用好友信息', async () => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 789n, qqChatType: 'private' }]
    getFriendInfo.mockResolvedValue({ id: '789', name: '好友昵称' })
    getUserInfo.mockResolvedValue({ nickname: '好友昵称', qid: 'QID-789' })

    const body = await requestHeader()

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(0)
    expect(getFriendInfo).toHaveBeenCalledTimes(1)
    expect(getFriendInfo).toHaveBeenCalledWith('789')
    expect(body).toContain('好友昵称')
    expect(body).toContain('QID-789')
    // 私聊没有"加入时间/上次发言时间"，不该渲染这两行
    expect(body).not.toContain('加入时间')
    expect(body).not.toContain('上次发言时间')
  })

  it('群 pair 仍然调用 get_group_member_info', async () => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 123456n, qqChatType: 'group' }]
    getGroupMemberInfo.mockResolvedValue({
      user_id: 789,
      nickname: '群昵称',
      card: '群名片',
      role: 'admin',
      title: '龙王',
      join_time: 1_700_000_000,
      last_sent_time: 1_700_000_500,
    })
    getUserInfo.mockResolvedValue({ nickname: '群昵称', qid: 'QID-789' })

    const body = await requestHeader()

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(1)
    expect(getGroupMemberInfo).toHaveBeenCalledWith('123456', '789')
    expect(getFriendInfo).toHaveBeenCalledTimes(0)
    expect(body).toContain('群名片')
    expect(body).toContain('龙王')
    expect(body).toContain('加入时间')
  })

  it('群 pair 缺省 qqChatType 时按群处理', async () => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 123456n }]
    getGroupMemberInfo.mockResolvedValue({ nickname: '群昵称', role: 'member', join_time: 1, last_sent_time: 2 })

    await requestHeader()

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(1)
    expect(getFriendInfo).toHaveBeenCalledTimes(0)
  })

  it('私聊资料全缺失时回退到简单卡片，且不触碰群接口', async () => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 789n, qqChatType: 'private' }]

    const body = await requestHeader()

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(0)
    expect(body).toContain('用户：')
    expect(body).toContain('789')
  })
})
