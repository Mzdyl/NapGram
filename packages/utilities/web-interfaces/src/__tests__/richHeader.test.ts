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

/**
 * 身份本地化：NapCat 的 `role` 是英文枚举（owner/admin/member），旧实现直接把它
 * 拼进 `og:site_name` 和卡片徽章，用户在 Telegram 的网页预览里就看到 `member`。
 * 身份本身有用，只做中文化，不允许任何英文枚举泄露到页面上。
 */
describe('richHeader 身份中文化', () => {
  beforeEach(() => {
    getGroupMemberInfo.mockReset()
    getFriendInfo.mockReset()
    getUserInfo.mockReset()
    getGroupMemberInfo.mockResolvedValue(null)
    getFriendInfo.mockResolvedValue(null)
    getUserInfo.mockResolvedValue(null)
    clearRichHeaderCaches()
    pairs = [{ apiKey: 'api-key', qqRoomId: 123456n, qqChatType: 'group' }]
  })

  /** 从渲染出的 HTML 里取一个 meta 的 content（Telegram 预览真正显示的那几行）。 */
  function metaContent(body: string, property: string): string {
    const match = body.match(new RegExp(`<meta property="${property}" content="([^"]*)"`))
    return match?.[1] ?? ''
  }

  /** 页面上真正可见的文字：去掉样式块和标签，只剩用户/Telegram 读到的字符。 */
  function visibleText(body: string): string {
    return body
      .replace(/<style>[\s\S]*?<\/style>/g, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  /** 徽章（卡片左上角那个彩色小块）里的文字。 */
  function badgeText(body: string): string {
    return body.match(/<span class="badge[^"]*">([^<]*)<\/span>/)?.[1] ?? ''
  }

  const cases: Array<{ role: string, label: string }> = [
    { role: 'owner', label: '群主' },
    { role: 'admin', label: '管理员' },
    { role: 'member', label: '成员' },
  ]

  for (const { role, label } of cases) {
    it(`role=${role} 渲染成「${label}」且不含英文枚举`, async () => {
      getGroupMemberInfo.mockResolvedValue({
        nickname: '群昵称',
        card: '群名片',
        role,
        join_time: 1,
        last_sent_time: 2,
      })

      const body = await requestHeader()
      const text = visibleText(body)

      // 无头衔：站点名就是身份本身，徽章也一样
      expect(metaContent(body, 'og:site_name')).toBe(label)
      expect(badgeText(body)).toBe(label)
      expect(text).toContain(label)
      expect(text).not.toMatch(/\b(owner|admin|member)\b/i)
      expect(metaContent(body, 'og:site_name')).not.toMatch(/\b(owner|admin|member)\b/i)
    })
  }

  it('群主/管理员带头衔时站点名是「身份「头衔」」，成员也保留身份', async () => {
    getGroupMemberInfo.mockResolvedValue({ nickname: '群昵称', role: 'owner', title: '龙王' })
    let body = await requestHeader()
    expect(metaContent(body, 'og:site_name')).toBe('群主「龙王」')
    expect(badgeText(body)).toBe('龙王')

    clearRichHeaderCaches()
    getGroupMemberInfo.mockResolvedValue({ nickname: '群昵称', role: 'member', title: '龙王' })
    body = await requestHeader()
    expect(metaContent(body, 'og:site_name')).toBe('成员「龙王」')
    expect(badgeText(body)).toBe('龙王')
    expect(visibleText(body)).not.toMatch(/\b(owner|admin|member)\b/i)
  })

  it('role 缺失时回退成「成员」而不是空白或英文', async () => {
    getGroupMemberInfo.mockResolvedValue({ nickname: '群昵称', join_time: 1, last_sent_time: 2 })

    const body = await requestHeader()

    expect(metaContent(body, 'og:site_name')).toBe('成员')
    expect(badgeText(body)).toBe('成员')
  })

  it('私聊仍然是「好友」', async () => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 789n, qqChatType: 'private' }]
    getFriendInfo.mockResolvedValue({ id: '789', name: '好友昵称' })
    getUserInfo.mockResolvedValue({ nickname: '好友昵称' })

    const body = await requestHeader()

    expect(metaContent(body, 'og:site_name')).toBe('好友')
    expect(badgeText(body)).toBe('好友')
    expect(visibleText(body)).not.toMatch(/\b(owner|admin|member)\b/i)
  })
})
