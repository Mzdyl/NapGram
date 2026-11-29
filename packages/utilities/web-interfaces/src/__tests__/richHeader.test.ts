import { beforeEach, describe, expect, it, mock } from 'bun:test'
import Fastify from 'fastify'

/**
 * `/richHeader/:apiKey/:userId` 的聊天类型分流 + OG 标签。
 *
 * 回归背景（三条线上事故，一条都不能复发）：
 *  ① 私聊 pair 的 `qqRoomId` 是好友 QQ 号，旧实现照样调用 `get_group_member_info`
 *     → NapCat retcode 1200 → 被当成可重试错误每分钟刷一轮。
 *  ② `get_group_member_info` 返回空（人退群 / Bot 不在群 / 群号过期）时旧实现整体
 *     返回 null，页面只剩 `og:title=<QQ号>`，**没有 description / site_name**，
 *     Telegram 于是不生成预览 → `Forward` 侧 5 分钟 5 次补不上昵称头。
 *  ③ apiKey 失效（重建配对换 key / 实例没加载 / 同群多话题把记录覆盖）时同样掉进
 *     那个纯号码兜底页。
 *
 * 结论：**任何**出口（正常 / 降级 / 无 pair / 无 qqClient）都必须有
 * `og:title` + `og:description` + `og:site_name`，且标题永远不是纯号码。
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
const callApi = mock(async (_method?: string, _params?: any): Promise<any> => null)

/** `getAll()` 能看到的记录（线上被 `byQQ` 覆盖掉的那部分在这里会缺失）。 */
let pairs: any[] = []
/** `ForwardMap` 的两张内部表：`byQQ` 会丢记录，`byTG` 不丢。 */
let byQQ: Map<string, any> | undefined
let byTG: Map<string, any> | undefined
/** 实例在线且挂着 qqClient 吗（停机的实例没有）。 */
let online = true

const instance: any = {
  get forwardPairs() {
    return { getAll: () => pairs, byQQ, byTG }
  },
  get qqClient() {
    return online ? { getGroupMemberInfo, getFriendInfo, getUserInfo, callApi } : null
  },
}

mock.module('../runtime-context.js', () => ({
  createAdminQueryContext: () => ({
    listInstances: () => [instance],
  }),
}))

const registerRichHeader = (await import('../richHeader.js')).default
const { clearRichHeaderCaches } = await import('../richHeaderProfile.js')

async function requestHeader(userId = '789', apiKey = 'api-key') {
  const app = Fastify()
  await registerRichHeader(app as any)
  const response = await app.inject({ method: 'GET', url: `/richHeader/${apiKey}/${userId}` })
  await app.close()
  return response.body
}

/** 从渲染出的 HTML 里取一个 meta 的 content（Telegram 预览真正显示的那几行）。 */
function metaContent(body: string, property: string): string {
  const match = body.match(new RegExp(`<meta property="${property}" content="([^"]*)"`))
  return match?.[1] ?? ''
}

function hasMeta(body: string, property: string): boolean {
  return new RegExp(`<meta property="${property}" `).test(body)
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

/** Telegram 生成预览的硬条件：title + description + site_name 一个都不能少。 */
function expectPreviewable(body: string) {
  expect(metaContent(body, 'og:title')).toMatch(/\S/)
  expect(metaContent(body, 'og:description')).toMatch(/\S/)
  expect(metaContent(body, 'og:site_name')).toMatch(/\S/)
  // 标题绝不允许只有 QQ 号
  expect(metaContent(body, 'og:title')).not.toMatch(/^\d+$/)
}

beforeEach(() => {
  getGroupMemberInfo.mockReset()
  getFriendInfo.mockReset()
  getUserInfo.mockReset()
  callApi.mockReset()
  getGroupMemberInfo.mockResolvedValue(null)
  getFriendInfo.mockResolvedValue(null)
  getUserInfo.mockResolvedValue(null)
  callApi.mockResolvedValue(null)
  clearRichHeaderCaches()
  pairs = []
  byQQ = undefined
  byTG = undefined
  online = true
})

describe('richHeader 聊天类型分流', () => {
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

  /**
   * 线上事故 ②：`No profile for userId=1020864007 (chatType=group, roomId=924225889)`
   * → 旧实现整体 null → 纯号码页 → Telegram 不出卡。
   */
  it('群成员资料取不到时降级成陌生人资料，页面仍然可预览', async () => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 924225889n, qqChatType: 'group' }]
    getUserInfo.mockResolvedValue({ nickname: '陌生人昵称', qid: 'QID-789' })

    const body = await requestHeader('789')

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(1)
    // 诊断：适配器把 retcode 吞成 null 之后，再用原始 RPC 探一次错误码
    expect(callApi).toHaveBeenCalledWith('get_group_member_info', { group_id: '924225889', user_id: '789' })
    expect(metaContent(body, 'og:title')).toBe('陌生人昵称')
    expect(metaContent(body, 'og:description')).toBe('成员 · 群 924225889')
    expect(metaContent(body, 'og:site_name')).toBe('成员')
    expectPreviewable(body)
  })

  it('私聊资料全缺失时仍然出完整卡片，标题不是纯号码', async () => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 789n, qqChatType: 'private' }]

    const body = await requestHeader()

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(0)
    expect(metaContent(body, 'og:title')).toBe('QQ用户')
    expectPreviewable(body)
    expect(body).toContain('789')
  })
})

/**
 * 线上事故 ③：`Pair not found for apiKey=...`（7 个 apiKey 查不到配对）。
 * 两种成因都能复现：
 *  - `ForwardMap.getAll()` 只返回 `byQQ.values()`，同群多话题时后写入的记录会把前面的覆盖掉；
 *  - 实例停机 / apiKey 被重建替换后，内存里根本没有这条记录。
 * 无论哪种，页面都不能退化成纯号码页。
 */
describe('richHeader 配对查找', () => {
  it('被 byQQ 覆盖掉的 apiKey 仍能通过 byTG 命中', async () => {
    // 同一个 QQ 群绑了两个 TG 话题：byQQ 只剩第二条，第一条只在 byTG 里
    const second = { apiKey: 'topic-key-2', qqRoomId: 123456n, qqChatType: 'group' }
    const first = { apiKey: 'topic-key-1', qqRoomId: 123456n, qqChatType: 'group' }
    pairs = [second]
    byQQ = new Map([['group:123456', second]])
    byTG = new Map([['-100123:5', first], ['-100123:6', second]])
    getGroupMemberInfo.mockResolvedValue({ nickname: '群昵称', card: '群名片', role: 'member' })

    const body = await requestHeader('789', 'topic-key-1')

    // 命中了 pair 才会带群号去查成员资料
    expect(getGroupMemberInfo).toHaveBeenCalledWith('123456', '789')
    expect(metaContent(body, 'og:title')).toBe('群名片')
    expect(metaContent(body, 'og:site_name')).toBe('成员')
  })

  it('apiKey 大小写/空白不敏感', async () => {
    pairs = [{ apiKey: 'ABCDEF-1234', qqRoomId: 123456n, qqChatType: 'group' }]
    getGroupMemberInfo.mockResolvedValue({ nickname: '群昵称', role: 'member' })

    const body = await requestHeader('789', 'abcdef-1234')

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(1)
    expect(metaContent(body, 'og:site_name')).toBe('成员')
  })

  it('apiKey 完全找不到时用陌生人资料出卡，而不是纯号码页', async () => {
    getUserInfo.mockResolvedValue({ nickname: '陌生人昵称' })

    const body = await requestHeader('1020864007', 'stale-api-key')

    expect(getGroupMemberInfo).toHaveBeenCalledTimes(0)
    expect(metaContent(body, 'og:title')).toBe('陌生人昵称')
    expect(metaContent(body, 'og:description')).toBe('QQ 会话 · QQ 1020864007')
    expect(metaContent(body, 'og:site_name')).toBe('QQ 用户')
    expectPreviewable(body)
  })

  it('实例全停机（没有 qqClient）时兜底页也带满 OG 标签', async () => {
    online = false

    const body = await requestHeader('1020864007', 'stale-api-key')

    expect(metaContent(body, 'og:title')).toBe('QQ用户')
    expect(metaContent(body, 'og:description')).toBe('QQ 会话')
    expect(metaContent(body, 'og:site_name')).toBe('QQ 用户')
    expectPreviewable(body)
  })
})

/**
 * `og:image` 是 qlogo 的代理地址，userId 不是号码时它只会 404；
 * 给 Telegram 一个 404 的图会让预览降级。所以拿不准就**省略标签**。
 */
describe('richHeader 头像标签', () => {
  it('正常 QQ 号才输出 og:image', async () => {
    getUserInfo.mockResolvedValue({ nickname: '昵称' })

    const body = await requestHeader('1020864007', 'stale-api-key')

    expect(metaContent(body, 'og:image')).toBe('https://web.example/qqAvatar/1020864007')
  })

  it('userId 不是号码时省略 og:image，其余 OG 不变', async () => {
    getUserInfo.mockResolvedValue({ nickname: '昵称' })

    const body = await requestHeader('not-a-uin', 'stale-api-key')

    expect(hasMeta(body, 'og:image')).toBe(false)
    expectPreviewable(body)
  })
})

/**
 * 身份本地化：NapCat 的 `role` 是英文枚举（owner/admin/member），旧实现直接把它
 * 拼进 `og:site_name` 和卡片徽章，用户在 Telegram 的网页预览里就看到 `member`。
 * 身份本身有用，只做中文化，不允许任何英文枚举泄露到页面上。
 */
describe('richHeader 身份中文化', () => {
  beforeEach(() => {
    pairs = [{ apiKey: 'api-key', qqRoomId: 123456n, qqChatType: 'group' }]
  })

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
      // 身份同时也要落进 description，Telegram 才认这张卡
      expect(metaContent(body, 'og:description')).toBe(`${label} · 群 123456`)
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
