import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * `senderHeader.ts` 的回归测试：**两个方向的默认值**。
 *
 * 背景（用户用自己的 QQ 号做 userbot）：
 * - QQ→TG 的 rich header 必须留（QQ 群里很多人，转发到 TG 后全显示成 bot）；
 * - TG→QQ 的 `名字：` 文字头默认关（消息从他自己号发出，QQ 原生就显示本人）；
 * - 头像卡（`QQ_HEADER_IMAGE` = 524288）默认关，置位才出图头。
 *
 * 另外盯两条容器实测：没有 emoji 字体（画之前要剔 emoji）、头像取不到要 warn 带原因。
 */

const logMocks = {
  debug: mock(),
  info: mock(),
  warn: mock(),
  error: mock(),
  trace: mock(),
}

mock.module('../../../../capabilities/logging.js', () => ({
  getLogger: mock(() => logMocks),
}))

mock.module('@napgram/message-kit', () => ({
  messageConverter: {
    // 冒充真实 converter：unified content 原样翻成 NapCat 段
    toNapCat: mock().mockImplementation(async (msg: any) =>
      (msg?.content ?? []).map((c: any) => ({ type: c.type, data: { ...(c.data ?? {}) } })),
    ),
  },
}))

/** `ForwardPair.flags` 里的头像卡位（与 `domain/constants/flags.ts` 的 QQ_HEADER_IMAGE 一致）。 */
const QQ_HEADER_IMAGE = 524288

let senderHeader: any

beforeAll(async () => {
  senderHeader = await import('../senderHeader.js')
})

beforeEach(() => {
  logMocks.warn.mockClear()
})

function unified(over: Record<string, any> = {}) {
  return {
    id: 'u1',
    platform: 'telegram',
    sender: { id: '100', name: 'Alice' },
    chat: { id: '-100', type: 'group' },
    content: [{ type: 'image', data: { file: 'a.jpg' } }],
    ...over,
  } as any
}

function imageStub(render: (input: any) => Promise<Uint8Array | undefined>) {
  return { render: mock(render) } as any
}

/** nicknameMode 第 2 位 = TG→QQ 文字头/图头开关。 */
const nickname = (mode: string) => mock(() => mode)

function warnText() {
  return logMocks.warn.mock.calls.map((args: any[]) => String(args[0])).join('\n')
}

describe('shouldUseHeaderImage', () => {
  it('默认关闭：群配对 flags 未置 QQ_HEADER_IMAGE 就不出图头', () => {
    expect(senderHeader.shouldUseHeaderImage({ qqChatType: 'group', flags: 0 })).toBe(false)
  })

  it('pair 或 instance 任一置位就打开', () => {
    expect(senderHeader.shouldUseHeaderImage({ qqChatType: 'group', flags: QQ_HEADER_IMAGE })).toBe(true)
    expect(senderHeader.shouldUseHeaderImage({ qqChatType: 'group', flags: 0 }, { flags: QQ_HEADER_IMAGE })).toBe(true)
  })

  it('好友/频道配对即使置位也不出图头', () => {
    expect(senderHeader.shouldUseHeaderImage({ qqChatType: 'private', flags: QQ_HEADER_IMAGE })).toBe(false)
    expect(senderHeader.shouldUseHeaderImage({ qqChatType: 'channel', flags: QQ_HEADER_IMAGE })).toBe(false)
  })
})

describe('buildPairSenderHeader', () => {
  it('① 默认（flags=0）群配对：只发文字头，永不渲染头像卡', async () => {
    const headerImage = imageStub(async () => new Uint8Array([1]))

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: 0 },
      unified: unified(),
      actionText: '发来一张图片',
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(headerImage.render).not.toHaveBeenCalled()
    expect(header.imageSegment).toBeUndefined()
    expect(header.text).toBe('Alice：\n发来一张图片')
  })

  it('② QQ_HEADER_IMAGE 置位：走图头，且不再有文字头', async () => {
    const headerPng = new Uint8Array([9, 9, 9])
    const headerImage = imageStub(async () => headerPng)

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified(),
      actionText: '发来一张图片',
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(headerImage.render).toHaveBeenCalledTimes(1)
    expect(header.imageSegment).toEqual({ type: 'image', data: { file: headerPng, mimeType: 'image/png' } })
    expect(header.text).toBe('')
  })

  it('③ 好友配对置位也不出头像卡（只有文字头）', async () => {
    const headerImage = imageStub(async () => new Uint8Array([1]))

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'private', flags: QQ_HEADER_IMAGE },
      unified: unified(),
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(headerImage.render).not.toHaveBeenCalled()
    expect(header.imageSegment).toBeUndefined()
    expect(header.text).toBe('Alice：\n')
  })

  it('nicknameMode 第 2 位为 0（新默认）：整个头都不出', async () => {
    const headerImage = imageStub(async () => new Uint8Array([1]))

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified(),
      getNicknameMode: nickname('10'),
      headerImage,
    })

    expect(headerImage.render).not.toHaveBeenCalled()
    expect(header.imageSegment).toBeUndefined()
    expect(header.text).toBe('')
  })
})

describe('回退与日志', () => {
  it('④ 渲染抛错：退回文字头，并留一条 warn', async () => {
    const headerImage = imageStub(async () => {
      throw new Error('canvas boom')
    })

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified({ sender: { id: '404', name: 'Alice' } }),
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(header.text).toBe('Alice：\n')
    expect(warnText()).toContain('header image segment failed')
  })

  it('头像取不到：退回文字头，warn 里带原因（以前是 debug，查不到）', async () => {
    const headerImage = imageStub(async (input: any) => {
      const avatar = await input.avatarProvider()
      return avatar?.length ? new Uint8Array([1]) : undefined
    })

    // 没有 instance → 没有 telegram 客户端 → 拿不到头像
    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified({ sender: { id: '777', name: 'Alice' } }),
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(header.text).toBe('Alice：\n')
    expect(warnText()).toContain('header image skipped')
    expect(warnText()).toContain('实例没有 telegram 客户端')
  })

  it('render 返回空 PNG（有头像但画不出来）：warn 里点明去看 canvas 的 warn', async () => {
    const headerImage = imageStub(async () => undefined)

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified({
        sender: { id: '888', name: 'Alice' },
      }),
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(header.text).toBe('Alice：\n')
    expect(warnText()).toContain('render 返回空 PNG')
  })
})

describe('emoji（容器没有 emoji 字体）', () => {
  it('画之前剔掉 emoji，数字和中文保留', () => {
    expect(senderHeader.stripEmojiForHeader('若木🌸')).toBe('若木')
    expect(senderHeader.stripEmojiForHeader('Mzdyl🍥🍥')).toBe('Mzdyl')
    expect(senderHeader.stripEmojiForHeader('若木 🌸 木头')).toBe('若木 木头')
    expect(senderHeader.stripEmojiForHeader('数字123')).toBe('数字123')
    expect(senderHeader.stripEmojiForHeader('🇨🇳 阿中')).toBe('阿中')
  })

  it('render 收到的是剔除后的名字（豆腐块不再出现）', async () => {
    const seen: string[] = []
    const headerImage = imageStub(async (input: any) => {
      seen.push(String(input.name))
      return new Uint8Array([1, 2, 3])
    })

    await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified({ sender: { id: '1001', name: '若木🌸' } }),
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(seen).toEqual(['若木'])
  })

  it('昵称只有 emoji：剔完为空 → 退回文字头并 warn', async () => {
    const headerImage = imageStub(async () => new Uint8Array([1]))

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified({ sender: { id: '1002', name: '🌸🍥' } }),
      getNicknameMode: nickname('01'),
      headerImage,
    })

    // 文字头保留 emoji 原文：QQ 自己会渲染
    expect(header.text).toBe('🌸🍥：\n')
    expect(headerImage.render).not.toHaveBeenCalled()
    expect(warnText()).toContain('剔除 emoji 后为空')
  })
})

/**
 * 头衔（群主 / 管理员）。
 *
 * 背景：`QQHeaderImageInput.title` 和绘制代码一直都在，但**从没传过值**，
 * QQ 端看不出谁是管理员。角色只能问 TG（发送者是 TG 账号，全仓没有
 * TG user id → QQ 号的映射），1 小时缓存，取不到就只是没有头衔。
 */
describe('头衔：群主 / 管理员', () => {
  /** 冒充 TelegramChat：`getChat(id).getMember(user)` → mtcute ChatMember 形状。 */
  function tgInstance(member: any, opts: { throws?: Error } = {}) {
    const getMember = mock(async () => {
      if (opts.throws)
        throw opts.throws
      return member
    })
    const getChat = mock(async () => ({ getMember }))
    return { instance: { tgBot: { getChat } } as any, getChat, getMember }
  }

  beforeEach(() => {
    senderHeader.clearSenderTitleCache()
  })

  it('creator → 群主、admin → 管理员、普通成员 → 不显示', () => {
    const map = senderHeader.mapMemberStatusToTitle
    expect(map('creator')).toBe('群主')
    expect(map('admin')).toBe('管理员')
    // Bot API / 别的客户端写 administrator，也收
    expect(map('administrator')).toBe('管理员')
    expect(map('member')).toBeUndefined()
    expect(map('left')).toBeUndefined()
    expect(map(undefined)).toBeUndefined()
  })

  it('自定义头衔（TG 的 rank）优先于默认文案', () => {
    expect(senderHeader.mapMemberStatusToTitle('admin', ' 巡查 ')).toBe('巡查')
    expect(senderHeader.mapMemberStatusToTitle('creator', '')).toBe('群主')
  })

  it('② 群主发消息：render 收到 title=群主', async () => {
    const { instance } = tgInstance({ status: 'creator', title: null })
    const headerImage = imageStub(async () => new Uint8Array([1]))

    await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE, tgChatId: '-1001234' },
      unified: unified({ sender: { id: '55', name: 'Alice' } }),
      getNicknameMode: nickname('01'),
      instance,
      headerImage,
    })

    expect(headerImage.render).toHaveBeenCalledTimes(1)
    expect(headerImage.render.mock.calls[0][0].title).toBe('群主')
  })

  it('③ 普通成员：同一个人的头衔是空，render 不收到 title', async () => {
    const { instance } = tgInstance({ status: 'member', title: null })
    const headerImage = imageStub(async () => new Uint8Array([1]))

    await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE, tgChatId: '-1001234' },
      unified: unified({ sender: { id: '56', name: 'Bob' } }),
      getNicknameMode: nickname('01'),
      instance,
      headerImage,
    })

    expect(headerImage.render).toHaveBeenCalledTimes(1)
    expect('title' in headerImage.render.mock.calls[0][0]).toBe(false)
  })

  it('④ 取角色抛错：图头照出（不阻断发送），只是没有头衔', async () => {
    const { instance } = tgInstance(null, { throws: new Error('CHAT_ADMIN_REQUIRED') })
    const headerImage = imageStub(async () => new Uint8Array([1]))

    const header = await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE, tgChatId: '-1001234' },
      unified: unified({ sender: { id: '57', name: 'Carol' } }),
      getNicknameMode: nickname('01'),
      instance,
      headerImage,
    })

    expect(header.imageSegment).toBeDefined()
    expect(headerImage.render).toHaveBeenCalledTimes(1)
    expect('title' in headerImage.render.mock.calls[0][0]).toBe(false)
  })

  it('⑤ 缓存 1 小时：同一个人连发两条只查一次角色', async () => {
    const { instance, getMember } = tgInstance({ status: 'admin', title: null })
    const headerImage = imageStub(async () => new Uint8Array([1]))
    const pair = { qqChatType: 'group', flags: QQ_HEADER_IMAGE, tgChatId: '-1001234' }
    const msg = unified({ sender: { id: '58', name: 'Dave' } })

    for (let i = 0; i < 3; i++) {
      await senderHeader.buildPairSenderHeader({ pair, unified: msg, getNicknameMode: nickname('01'), instance, headerImage })
    }

    expect(getMember).toHaveBeenCalledTimes(1)
    expect(headerImage.render.mock.calls[0][0].title).toBe('管理员')
  })

  it('⑥ 失败也缓存（60s）：查不到角色时不会每条消息都打一次 API', async () => {
    const { instance, getMember } = tgInstance(null, { throws: new Error('boom') })
    const headerImage = imageStub(async () => new Uint8Array([1]))
    const pair = { qqChatType: 'group', flags: QQ_HEADER_IMAGE, tgChatId: '-1001234' }
    const msg = unified({ sender: { id: '59', name: 'Eve' } })

    for (let i = 0; i < 3; i++) {
      await senderHeader.buildPairSenderHeader({ pair, unified: msg, getNicknameMode: nickname('01'), instance, headerImage })
    }

    expect(getMember).toHaveBeenCalledTimes(1)
  })

  it('⑦ 没有 tgChatId / 没有 TG 客户端：直接不出头衔，也不报错', async () => {
    const headerImage = imageStub(async () => new Uint8Array([1]))

    await senderHeader.buildPairSenderHeader({
      pair: { qqChatType: 'group', flags: QQ_HEADER_IMAGE },
      unified: unified({ sender: { id: '60', name: 'Frank' } }),
      getNicknameMode: nickname('01'),
      headerImage,
    })

    expect(headerImage.render).toHaveBeenCalledTimes(1)
    expect('title' in headerImage.render.mock.calls[0][0]).toBe(false)
  })

  it('HIDE_ALL_QQ_NUMBER 置位时回退匿名而不暴露 QQ 号', async () => {
    const pair = { qqChatType: 'group', flags: 65536 }
    const msg = unified({ sender: { id: '123456789', name: '' } })
    const header = await senderHeader.buildPairSenderHeader({
      pair,
      unified: msg,
      getNicknameMode: nickname('01'),
    })
    expect(header.text).toBe('未知用户：\n')
    expect(header.text).not.toContain('123456789')
  })
})
