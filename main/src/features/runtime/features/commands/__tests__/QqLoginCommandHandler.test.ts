import type { UnifiedMessage } from '@napgram/message-kit'
import type { CommandContext } from '../handlers/CommandContext.js'
import { Buffer } from 'node:buffer'
import { describe, expect, it, mock } from 'bun:test'
import { parseQqLoginCallbackData, QqLoginCommandHandler } from '../handlers/QqLoginCommandHandler.js'
import { deriveNapCatWebUiUrl, NapCatWebUiClient } from '../services/NapCatWebUiClient.js'

function makeMsg(overrides: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return {
    id: '100',
    platform: 'telegram',
    chat: { id: '99999', type: 'private' },
    sender: { id: '99999', name: 'Owner' },
    content: [{ type: 'text', data: { text: '/qqlogin' } }],
    timestamp: Date.now(),
    ...overrides,
  } as UnifiedMessage
}

function makeContext(overrides: Partial<any> = {}): CommandContext {
  return {
    instance: {
      id: 2,
      owner: 99999,
      qqBotId: 10,
      qq: { id: 10, wsUrl: 'ws://napcat2:3001', uin: 123456n, name: 'Bot2' },
      ...overrides.instance,
    },
    tgBot: {
      sendText: mock().mockResolvedValue({ id: 501 }),
      client: {
        sendMedia: mock().mockResolvedValue({ id: 502 }),
      },
      ...overrides.tgBot,
    },
    qqClient: {
      uin: 123456,
      nickname: 'Bot2',
      ...overrides.qqClient,
    },
    permissionChecker: {
      isAdmin: mock().mockImplementation((uid: string) => uid === 'tg:u:99999'),
      ...overrides.permissionChecker,
    },
    extractThreadId: mock().mockReturnValue(undefined),
    replyTG: mock().mockResolvedValue(501),
  } as unknown as CommandContext
}

describe('deriveNapCatWebUiUrl', () => {
  it('derives port 6099 HTTP/HTTPS URLs from ws/wss/http URLs', () => {
    expect(deriveNapCatWebUiUrl('ws://napcat2:3001')).toBe('http://napcat2:6099')
    expect(deriveNapCatWebUiUrl('wss://napcat.example.com:3001/onebot')).toBe('https://napcat.example.com:6099')
    expect(deriveNapCatWebUiUrl('http://127.0.0.1:3001')).toBe('http://127.0.0.1:6099')
    expect(deriveNapCatWebUiUrl('')).toBeUndefined()
    expect(deriveNapCatWebUiUrl('not-a-url')).toBeUndefined()
  })
})

describe('NapCatWebUiClient', () => {
  it('authenticates with sha256(token + ".napcat"), caches credential, and retries once on 401', async () => {
    let authCalls = 0
    let statusCalls = 0
    const fetchMock = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      if (target.endsWith('/api/auth/login')) {
        authCalls++
        const body = JSON.parse(String(init?.body))
        expect(body.hash).toMatch(/^[a-f0-9]{64}$/)
        return new Response(JSON.stringify({ code: 0, data: { Credential: `cred-${authCalls}` } }), { status: 200 })
      }
      if (target.endsWith('/api/QQLogin/CheckLoginStatus')) {
        statusCalls++
        if (statusCalls === 2) {
          return new Response(JSON.stringify({ code: -1, message: 'Unauthorized' }), { status: 401 })
        }
        return new Response(JSON.stringify({
          code: 0,
          data: { isLogin: true, isOffline: false, loginPhase: 'ready', coreReady: true, qrcodeurl: '' },
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const client = new NapCatWebUiClient({ fetchImpl: fetchMock as unknown as typeof fetch })
    const s1 = await client.checkLoginStatus('http://napcat2:6099', 'secret-token')
    expect(s1.isLogin).toBe(true)
    expect(authCalls).toBe(1)

    // Second call hits 401 -> re-authenticates once and succeeds
    const s2 = await client.checkLoginStatus('http://napcat2:6099', 'secret-token')
    expect(s2.isLogin).toBe(true)
    expect(authCalls).toBe(2)
    expect(statusCalls).toBe(3)
  })

  it('waits 3500ms and retries once when refreshQrCode returns restarting=true', async () => {
    let refreshCalls = 0
    const sleepMock = mock().mockResolvedValue(undefined)
    const fetchMock = mock(async (url: string | URL | Request) => {
      const target = String(url)
      if (target.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ code: 0, data: { Credential: 'c1' } }), { status: 200 })
      }
      if (target.endsWith('/api/QQLogin/RefreshQRcode')) {
        refreshCalls++
        if (refreshCalls === 1) {
          return new Response(JSON.stringify({ code: 0, data: { qrcodeurl: '', restarting: true } }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 0, data: { qrcodeurl: 'https://qr.example/2', restarting: false } }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const client = new NapCatWebUiClient({
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleep: sleepMock,
    })
    const res = await client.refreshQrCode('http://napcat2:6099', 'tok')
    expect(sleepMock).toHaveBeenCalledWith(3500)
    expect(refreshCalls).toBe(2)
    expect(res.qrcodeurl).toBe('https://qr.example/2')
  })

  it('getQuickLoginList returns [] on failure', async () => {
    const fetchMock = mock(async () => new Response('boom', { status: 500 }))
    const client = new NapCatWebUiClient({ fetchImpl: fetchMock as unknown as typeof fetch })
    expect(await client.getQuickLoginList('http://napcat2:6099', 'tok')).toEqual([])
  })
})

describe('QqLoginCommandHandler', () => {
  it('refuses setting WebUI token in group chat and never echoes the token', async () => {
    const ctx = makeContext()
    const saveToken = mock().mockResolvedValue(undefined)
    const handler = new QqLoginCommandHandler(ctx, { saveQqBotToken: saveToken })

    await handler.execute(makeMsg({ chat: { id: '-1001234', type: 'group' } }), ['my-super-secret-token'])

    expect(saveToken).not.toHaveBeenCalled()
    expect(ctx.tgBot.sendText).toHaveBeenCalledTimes(1)
    const [, sentText] = (ctx.tgBot.sendText as any).mock.calls[0]
    expect(sentText).toContain('私聊 Bot')
    expect(sentText).not.toContain('my-super-secret-token')
  })

  it('rejects group /qqlogin when instance owner is not configured', async () => {
    const ctx = makeContext({ instance: { id: 2, owner: 0, qqBotId: 10 } })
    const handler = new QqLoginCommandHandler(ctx)

    await handler.execute(makeMsg({ chat: { id: '-1001234', type: 'group' } }), [])

    expect(ctx.tgBot.sendText).toHaveBeenCalledTimes(1)
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toContain('未配置实例所有者')
  })

  it('sends QR photo only to owner DM when triggered from group chat', async () => {
    const ctx = makeContext()
    const webUiClient = {
      checkLoginStatus: mock().mockResolvedValue({
        isLogin: false,
        isOffline: true,
        loginPhase: 'waiting',
        coreReady: false,
        qrcodeurl: 'https://ssl.ptlogin2.qq.com/qr?x=1',
      }),
      refreshQrCode: mock(),
      getQuickLoginList: mock().mockResolvedValue(['123456', '654321']),
      setQuickLogin: mock(),
    } as unknown as NapCatWebUiClient
    const fakePng = Buffer.from([0x89, 0x50, 0x4E, 0x47])
    const handler = new QqLoginCommandHandler(ctx, {
      webUiClient,
      renderQrPng: mock().mockResolvedValue(fakePng),
      loadQqBot: mock().mockResolvedValue({
        id: 10,
        wsUrl: 'ws://napcat2:3001',
        webuiToken: 'saved-tok',
        uin: 123456n,
        name: 'Bot2',
      }),
    })

    await handler.execute(makeMsg({ chat: { id: '-1001234', type: 'group' } }), [])

    // Photo sent to owner DM (99999), NOT group (-1001234)
    expect(ctx.tgBot.client.sendMedia).toHaveBeenCalledTimes(1)
    const [mediaChatId, mediaPayload, mediaOpts] = (ctx.tgBot.client.sendMedia as any).mock.calls[0]
    expect(mediaChatId).toBe(99999)
    expect(mediaPayload.type).toBe('photo')
    expect(mediaPayload.file).toBe(fakePng)
    const btnTexts = mediaOpts.replyMarkup.buttons.flat().map((b: any) => b.text)
    expect(btnTexts).toContain('🔄 刷新二维码')
    expect(btnTexts).toContain('📡 检查登录状态')
    expect(btnTexts).toContain('⚡ 快速登录 123456')

    // Group gets only a safe redirect notice
    expect(ctx.tgBot.sendText).toHaveBeenCalledTimes(1)
    expect((ctx.tgBot.sendText as any).mock.calls[0][0]).toBe(-1001234)
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toBe('🔒 登录状态/二维码已私聊发送给实例所有者。')
  })

  it('saves token in private DM without echoing it and shows online message when already logged in', async () => {
    const ctx = makeContext()
    const saveToken = mock().mockResolvedValue(undefined)
    const webUiClient = {
      checkLoginStatus: mock().mockResolvedValue({
        isLogin: true,
        isOffline: false,
        loginPhase: 'ready',
        coreReady: true,
        qrcodeurl: '',
      }),
      refreshQrCode: mock(),
      getQuickLoginList: mock().mockResolvedValue([]),
      setQuickLogin: mock(),
    } as unknown as NapCatWebUiClient
    const handler = new QqLoginCommandHandler(ctx, {
      webUiClient,
      loadQqBot: mock().mockResolvedValue({ id: 10, wsUrl: 'ws://napcat2:3001', webuiToken: null, uin: 123456n, name: 'Bot2' }),
      saveQqBotToken: saveToken,
    })

    await handler.execute(makeMsg(), ['fresh-token-xyz'])

    expect(saveToken).toHaveBeenCalledWith(10, 'fresh-token-xyz')
    expect(ctx.tgBot.sendText).toHaveBeenCalledTimes(2)
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toContain('已保存')
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).not.toContain('fresh-token-xyz')
    expect((ctx.tgBot.sendText as any).mock.calls[1][1]).toContain('当前已在线')
    expect(ctx.tgBot.client.sendMedia).not.toHaveBeenCalled()
  })

  it('handles callbacks r/s/q, rejects non-admin, and ignores other instances', async () => {
    const ctx = makeContext()
    const webUiClient = {
      checkLoginStatus: mock()
        .mockResolvedValueOnce({ isLogin: false, isOffline: true, qrcodeurl: 'https://qr.example/1', coreReady: false })
        .mockResolvedValueOnce({ isLogin: true, isOffline: false, loginPhase: 'ready', coreReady: true }),
      refreshQrCode: mock().mockResolvedValue({ qrcodeurl: 'https://qr.example/2' }),
      getQuickLoginList: mock().mockResolvedValue(['123456']),
      setQuickLogin: mock().mockResolvedValue(undefined),
    } as unknown as NapCatWebUiClient

    const handler = new QqLoginCommandHandler(ctx, {
      webUiClient,
      renderQrPng: mock().mockResolvedValue(Buffer.from('png')),
      loadQqBot: mock().mockResolvedValue({ id: 10, wsUrl: 'ws://napcat2:3001', webuiToken: 'tok', uin: 123456n, name: 'Bot2' }),
    })

    await handler.execute(makeMsg(), [])
    const mediaOpts = (ctx.tgBot.client.sendMedia as any).mock.calls[0][2]
    const rawData = new TextDecoder().decode(mediaOpts.replyMarkup.buttons[0][0].data)
    const parsed = parseQqLoginCallbackData(rawData)!
    expect(parsed.action).toBe('r')
    expect(parsed.nonce.startsWith('2_')).toBe(true)

    // Other instance nonce -> ignored (returns false)
    const answerOther = mock().mockResolvedValue(undefined)
    const ignored = await handler.handleCallback({
      dataStr: 'qqlogin:s:99_abcdef123456',
      chatId: 99999,
      messageId: 1,
      userId: '99999',
      answer: answerOther,
    })
    expect(ignored).toBe(false)
    expect(answerOther).not.toHaveBeenCalled()

    // Non-admin -> denied
    const answerNonAdmin = mock().mockResolvedValue(undefined)
    expect(await handler.handleCallback({
      dataStr: `qqlogin:s:${parsed.nonce}`,
      chatId: 99999,
      messageId: 1,
      userId: '11111',
      answer: answerNonAdmin,
    })).toBe(true)
    expect(answerNonAdmin).toHaveBeenCalledWith({ text: '❌ 只有管理员能操作', alert: true })

    // Quick login callback
    const answerQuick = mock().mockResolvedValue(undefined)
    await handler.handleCallback({
      dataStr: `qqlogin:q:123456:${parsed.nonce}`,
      chatId: 99999,
      messageId: 1,
      userId: '99999',
      answer: answerQuick,
    })
    expect(webUiClient.setQuickLogin).toHaveBeenCalledWith('http://napcat2:6099', 'tok', '123456')

    // Refresh callback -> sends new QR photo
    const answerRefresh = mock().mockResolvedValue(undefined)
    await handler.handleCallback({
      dataStr: `qqlogin:r:${parsed.nonce}`,
      chatId: 99999,
      messageId: 1,
      userId: '99999',
      answer: answerRefresh,
    })
    expect(ctx.tgBot.client.sendMedia).toHaveBeenCalledTimes(2)

    // Status callback -> online
    const answerStatus = mock().mockResolvedValue(undefined)
    await handler.handleCallback({
      dataStr: `qqlogin:s:${parsed.nonce}`,
      chatId: 99999,
      messageId: 1,
      userId: '99999',
      answer: answerStatus,
    })
    expect(answerStatus).toHaveBeenCalledWith({ text: '✅ QQ 已在线', alert: false })
  })

  it('never offers or accepts quick-login for a different UIN when the instance already has a bound UIN', async () => {
    const ctx = makeContext({
      instance: {
        id: 2,
        owner: 99999,
        qqBotId: 3,
        qq: { id: 3, wsUrl: 'ws://napcat3:3001', uin: 1020864007n, name: '若木' },
      },
      qqClient: { uin: 1020864007, nickname: '若木' },
    })
    const webUiClient = {
      checkLoginStatus: mock().mockResolvedValue({
        isLogin: false,
        isOffline: false,
        loginPhase: 'waiting_qrcode',
        coreReady: false,
        qrcodeurl: 'https://txz.qq.com/p?k=abc',
      }),
      refreshQrCode: mock(),
      // NapCat returned another instance's UIN (477048063) instead of 1020864007
      getQuickLoginList: mock().mockResolvedValue(['477048063']),
      setQuickLogin: mock().mockResolvedValue(undefined),
    } as unknown as NapCatWebUiClient

    const handler = new QqLoginCommandHandler(ctx, {
      webUiClient,
      renderQrPng: mock().mockResolvedValue(Buffer.from('png')),
      loadQqBot: mock().mockResolvedValue({
        id: 3,
        wsUrl: 'ws://napcat3:3001',
        webuiToken: 'tok',
        uin: 1020864007n,
        name: '若木',
      }),
    })

    await handler.execute(makeMsg(), [])
    const mediaOpts = (ctx.tgBot.client.sendMedia as any).mock.calls[0][2]
    const btnTexts = mediaOpts.replyMarkup.buttons.flat().map((b: any) => b.text)
    expect(btnTexts.some((t: string) => t.includes('快速登录'))).toBe(false)

    // Even a direct callback targeting mismatched UIN must be rejected
    const rawRefresh = new TextDecoder().decode(mediaOpts.replyMarkup.buttons[0][0].data)
    const parsed = parseQqLoginCallbackData(rawRefresh)!
    const answerMismatch = mock().mockResolvedValue(undefined)
    await handler.handleCallback({
      dataStr: `qqlogin:q:477048063:${parsed.nonce}`,
      chatId: 99999,
      messageId: 1,
      userId: '99999',
      answer: answerMismatch,
    })
    expect(webUiClient.setQuickLogin).not.toHaveBeenCalled()
    expect(answerMismatch).toHaveBeenCalledWith(expect.objectContaining({ alert: true }))

    // Unbound instance (no UIN) still offers quickList[0]
    const unboundCtx = makeContext({
      instance: { id: 3, owner: 99999, qqBotId: 9, qq: { id: 9, wsUrl: 'ws://napcat4:3001', uin: 0n, name: '' } },
      qqClient: { uin: 0, nickname: '' },
    })
    const unboundHandler = new QqLoginCommandHandler(unboundCtx, {
      webUiClient,
      renderQrPng: mock().mockResolvedValue(Buffer.from('png')),
      loadQqBot: mock().mockResolvedValue({ id: 9, wsUrl: 'ws://napcat4:3001', webuiToken: 'tok', uin: 0n, name: '' }),
    })
    await unboundHandler.execute(makeMsg(), [])
    const unboundOpts = (unboundCtx.tgBot.client.sendMedia as any).mock.calls[0][2]
    const unboundBtns = unboundOpts.replyMarkup.buttons.flat().map((b: any) => b.text)
    expect(unboundBtns).toContain('⚡ 快速登录 477048063')
  })

  it('handles help/-h/--help without treating them as tokens, validates token before persisting, locks concurrent refresh, deduplicates napcat reconnect, and filters sibling UINs', async () => {
    const saveToken = mock().mockResolvedValue(undefined)
    const ctx = makeContext({
      qqClient: {
        uin: 123456,
        nickname: 'Bot2',
        clientType: 'napcat',
        isConnected: () => false,
        login: mock().mockImplementation(() => new Promise(resolve => setTimeout(resolve, 20))),
      },
    })
    const webUiClient = {
      checkLoginStatus: mock().mockRejectedValue(new Error('401 Unauthorized')),
      refreshQrCode: mock(),
      getQuickLoginList: mock().mockResolvedValue([]),
      setQuickLogin: mock(),
    } as unknown as NapCatWebUiClient

    const handler = new QqLoginCommandHandler(ctx, {
      webUiClient,
      loadQqBot: mock().mockResolvedValue({ id: 10, wsUrl: 'ws://napcat2:3001', webuiToken: 'good-existing-token', uin: 123456n, name: 'Bot2' }),
      saveQqBotToken: saveToken,
    })

    // 1) help / -h / --help replies usage without saving token
    for (const arg of ['help', '-h', '--help']) {
      ;(ctx.tgBot.sendText as any).mockClear()
      await handler.execute(makeMsg({ chat: { id: '-1001234', type: 'group' } }), [arg])
      expect(saveToken).not.toHaveBeenCalled()
      expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toContain('/qqlogin [WebUI_Token|refresh|status|force]')
    }

    // 2) Bad token fails validation BEFORE persist and preserves existing saved token
    ;(ctx.tgBot.sendText as any).mockClear()
    await handler.execute(makeMsg(), ['bad-new-token'])
    expect(saveToken).not.toHaveBeenCalled()
    expect((ctx.tgBot.sendText as any).mock.calls[0][1]).toContain('未被覆盖')

    // 3) Reconnect deduplication & napcat-only guard
    ;(webUiClient.checkLoginStatus as any).mockResolvedValue({ isLogin: true, isOffline: false, loginPhase: 'ready', coreReady: true })
    await handler.execute(makeMsg(), ['status'])
    await handler.execute(makeMsg(), ['status'])
    expect((ctx.qqClient as any).login).toHaveBeenCalledTimes(1)

    // Non-napcat client must NOT trigger reconnect
    const officialCtx = makeContext({
      qqClient: {
        uin: 123456,
        nickname: 'Official',
        clientType: 'qqofficial',
        isConnected: () => false,
        login: mock().mockResolvedValue(undefined),
      },
    })
    const officialHandler = new QqLoginCommandHandler(officialCtx, {
      webUiClient,
      loadQqBot: mock().mockResolvedValue({ id: 10, wsUrl: 'ws://napcat2:3001', webuiToken: 'tok', uin: 123456n, name: 'Official' }),
    })
    await officialHandler.execute(makeMsg(), ['status'])
    expect((officialCtx.qqClient as any).login).not.toHaveBeenCalled()

    // 4) Unbound instance filters out UINs already active on sibling instances
    const { instanceRegistry } = await import('../../../instance-registry.js')
    const prevGetAll = instanceRegistry.getAll
    ;(instanceRegistry as any).getAll = () => [
      { id: 1, qqClient: { uin: 477048063 } },
    ]
    try {
      const qrWebUi = {
        checkLoginStatus: mock().mockResolvedValue({ isLogin: false, isOffline: true, qrcodeurl: 'https://qr.example/x', coreReady: false }),
        refreshQrCode: mock().mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ qrcodeurl: 'https://qr.example/y' }), 30))),
        getQuickLoginList: mock().mockResolvedValue(['477048063', '999888777']),
        setQuickLogin: mock(),
      } as unknown as NapCatWebUiClient
      const unboundCtx = makeContext({
        instance: { id: 3, owner: 99999, qqBotId: 9, qq: { id: 9, wsUrl: 'ws://napcat4:3001', uin: 0n, name: '' } },
        qqClient: { uin: 0, nickname: '' },
      })
      const unboundHandler = new QqLoginCommandHandler(unboundCtx, {
        webUiClient: qrWebUi,
        renderQrPng: mock().mockResolvedValue(Buffer.from('png')),
        loadQqBot: mock().mockResolvedValue({ id: 9, wsUrl: 'ws://napcat4:3001', webuiToken: 'tok', uin: 0n, name: '' }),
      })
      await unboundHandler.execute(makeMsg(), [])
      const mediaOpts = (unboundCtx.tgBot.client.sendMedia as any).mock.calls[0][2]
      const btns = mediaOpts.replyMarkup.buttons.flat().map((b: any) => b.text)
      expect(btns).not.toContain('⚡ 快速登录 477048063')
      expect(btns).toContain('⚡ 快速登录 999888777')

      // 5) Concurrent refresh callback is locked by refreshingNonces
      const rawRefresh = new TextDecoder().decode(mediaOpts.replyMarkup.buttons[0][0].data)
      const a1 = mock().mockResolvedValue(undefined)
      const a2 = mock().mockResolvedValue(undefined)
      await Promise.all([
        unboundHandler.handleCallback({ dataStr: rawRefresh, chatId: 99999, messageId: 1, userId: '99999', answer: a1 }),
        unboundHandler.handleCallback({ dataStr: rawRefresh, chatId: 99999, messageId: 1, userId: '99999', answer: a2 }),
      ])
      expect(qrWebUi.refreshQrCode).toHaveBeenCalledTimes(1)
      expect(a2).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('请勿重复点击') }))
    }
    finally {
      ;(instanceRegistry as any).getAll = prevGetAll
    }
  })
})
