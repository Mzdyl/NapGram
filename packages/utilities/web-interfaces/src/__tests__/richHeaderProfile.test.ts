import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { clearRichHeaderCaches, loadRichHeaderView, richHeaderRoleLabel } from '../richHeaderProfile.js'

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

  /**
   * 线上事故：`get_group_member_info` 抛错时旧实现整个 view 变成 null，
   * 页面退化成"只有 QQ 号"的兜底页 → Telegram 不出卡片。
   * 现在成员 RPC 怎么坏都只降级，陌生人资料照样把卡撑起来。
   */
  it('成员 RPC 抛错时降级成陌生人资料，而不是整体失败', async () => {
    const boom = mock(async (): Promise<any> => {
      throw new Error('napcat down')
    })
    const client = createClient({ getGroupMemberInfo: boom })

    const view = await loadRichHeaderView(client, { chatType: 'group', roomId: '123456', userId: '789' })

    expect(boom).toHaveBeenCalledTimes(1)
    expect(view.degraded).toBe(true)
    expect(view.profileSource).toBe('stranger')
    expect(view.displayName).toBe('群昵称')
    expect(view.roleLabel).toBe('成员')
  })

  it('成员 RPC 返回空（退群/Bot 不在群）时也用陌生人资料出卡，并在有 callApi 时探原始错误', async () => {
    const callApi = mock(async (): Promise<any> => null)
    const client = createClient({
      getGroupMemberInfo: mock(async (): Promise<any> => null),
      callApi,
    })

    const view = await loadRichHeaderView(client, { chatType: 'group', roomId: '924225889', userId: '1020864007' })

    expect(callApi).toHaveBeenCalledWith('get_group_member_info', { group_id: '924225889', user_id: '1020864007' })
    expect(view.degraded).toBe(true)
    expect(view.displayName).toBe('群昵称')
  })

  it('没有 pair（roomId 为空）时只查陌生人资料，也仍然出 view', async () => {
    const client = createClient()

    const view = await loadRichHeaderView(client, { chatType: 'stranger', roomId: '', userId: '1020864007' })

    expect(client.getGroupMemberInfo).toHaveBeenCalledTimes(0)
    expect(client.getFriendInfo).toHaveBeenCalledTimes(0)
    expect(view.chatType).toBe('stranger')
    expect(view.displayName).toBe('群昵称')
    expect(view.identityLabel).toBe('QQ 用户')
  })

  it('资料全缺时 displayName 是「QQ用户」而不是 QQ 号', async () => {
    const client = createClient({
      getGroupMemberInfo: mock(async (): Promise<any> => null),
      getUserInfo: mock(async (): Promise<any> => null),
    })

    const view = await loadRichHeaderView(client, { chatType: 'group', roomId: '123456', userId: '1020864007' })

    expect(view.displayName).toBe('QQ用户')
    expect(view.profileSource).toBe('none')
  })

  it('displayName 优先级：card > remark > friendInfo.name > memberInfo.nickname > strangerInfo.nickname', async () => {
    const client = createClient({
      getGroupMemberInfo: mock(async () => null),
      getFriendInfo: mock(async () => ({ id: '1', name: '好友名', remark: '好友备注' })),
      getUserInfo: mock(async () => ({ nickname: '陌生人昵称', remark: '陌生人备注' })),
    })
    const privateView = await loadRichHeaderView(client, { chatType: 'private', roomId: '1', userId: '1' })
    expect(privateView.displayName).toBe('好友备注')

    clearRichHeaderCaches()
    const groupClient = createClient({
      getGroupMemberInfo: mock(async () => ({ nickname: '群昵称', card: '', role: 'member' })),
      getUserInfo: mock(async () => ({ nickname: '陌生人昵称', remark: '陌生人备注' })),
    })
    const groupView = await loadRichHeaderView(groupClient, { chatType: 'group', roomId: '2', userId: '2' })
    expect(groupView.displayName).toBe('陌生人备注')
  })

  it('isolates viewCache, memberInfoCache, and strangerInfoCache across instances/apiKeys/UINs', async () => {
    const clientA = createClient({
      uin: '10001',
      getGroupMemberInfo: mock(async () => ({ nickname: 'NickA', card: 'CardA', role: 'member' })),
      getUserInfo: mock(async () => ({ nickname: 'StrangerA' })),
    })
    const clientB = createClient({
      uin: '10002',
      getGroupMemberInfo: mock(async () => ({ nickname: 'NickB', card: 'CardB', role: 'admin' })),
      getUserInfo: mock(async () => ({ nickname: 'StrangerB' })),
    })

    const viewA = await loadRichHeaderView(clientA, { instanceId: 1, chatType: 'group', roomId: '123456', userId: '789' })
    const viewB = await loadRichHeaderView(clientB, { instanceId: 2, chatType: 'group', roomId: '123456', userId: '789' })

    expect(viewA.displayName).toBe('CardA')
    expect(viewB.displayName).toBe('CardB')
    expect(clientA.getGroupMemberInfo).toHaveBeenCalledTimes(1)
    expect(clientB.getGroupMemberInfo).toHaveBeenCalledTimes(1)
    expect(clientA.getUserInfo).toHaveBeenCalledTimes(1)
    expect(clientB.getUserInfo).toHaveBeenCalledTimes(1)
  })
})

/**
 * 身份本地化：NapCat 的 `role` 是英文枚举，任何情况下都不能原样回显给用户，
 * 但身份信息要保留（群主/管理员/成员一眼可辨）。
 */
describe('richHeaderRoleLabel 身份中文化', () => {
  it('三种枚举各自映射成中文', () => {
    expect(richHeaderRoleLabel('owner')).toBe('群主')
    expect(richHeaderRoleLabel('admin')).toBe('管理员')
    expect(richHeaderRoleLabel('member')).toBe('成员')
  })

  it('大小写/空白/缺失都归一到中文，绝不回显英文枚举', () => {
    expect(richHeaderRoleLabel(' ADMIN ')).toBe('管理员')
    expect(richHeaderRoleLabel(undefined)).toBe('成员')
    expect(richHeaderRoleLabel('')).toBe('成员')
    expect(richHeaderRoleLabel('somethingElse')).toBe('成员')
  })

  it('群视图的 badgeText / roleLabel 只用中文，role 原始枚举另外保留', async () => {
    const client = createClient()

    const view = await loadRichHeaderView(client, { chatType: 'group', roomId: '123456', userId: '789' })

    expect(view).not.toBeNull()
    expect(view!.role).toBe('member')
    expect(view!.roleLabel).toBe('成员')
    expect(view!.badgeText).toBe('成员')
  })
})
