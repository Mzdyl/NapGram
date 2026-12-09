import { describe, expect, it, mock } from 'bun:test'
import plugin, { normalizePositiveId } from '../index.js'

function createMockContext(overrides: Record<string, any> = {}) {
  let noticeHandler: ((event: any) => Promise<void>) | undefined
  const sent: any[] = []
  const ctx: any = {
    pluginId: 'notifications',
    logger: { info: mock(), debug: mock(), warn: mock(), error: mock() },
    on: mock((event: string, handler: any) => {
      if (event === 'notice')
        noticeHandler = handler
      return { unsubscribe: mock() }
    }),
    onUnload: mock(),
    message: {
      send: mock(async (payload: any) => {
        sent.push(payload)
        return { messageId: 'm1', timestamp: Date.now() }
      }),
    },
    ...overrides,
  }
  return {
    ctx,
    sent,
    getNoticeHandler: () => noticeHandler,
  }
}

describe('plugin-notifications', () => {
  it('normalizePositiveId strips tg:/tg:u: prefixes and rejects 0 or non-digits', () => {
    expect(normalizePositiveId('123456')).toBe('123456')
    expect(normalizePositiveId(123456)).toBe('123456')
    expect(normalizePositiveId('tg:987654')).toBe('987654')
    expect(normalizePositiveId('tg:u:555666')).toBe('555666')
    expect(normalizePositiveId('0')).toBeUndefined()
    expect(normalizePositiveId(0)).toBeUndefined()
    expect(normalizePositiveId('tg:0')).toBeUndefined()
    expect(normalizePositiveId('')).toBeUndefined()
    expect(normalizePositiveId('-100123')).toBeUndefined()
    expect(normalizePositiveId(undefined)).toBeUndefined()
  })

  it('tracks backoff state per instanceId and includes 实例 #<id> in notifications', async () => {
    const { ctx, sent, getNoticeHandler } = createMockContext()

    await (plugin.install as any)(ctx, {
      enabled: true,
      adminTG: '999999',
      cooldownMs: 60_000,
    })

    const noticeHandler = getNoticeHandler()
    // First disconnect on instance 1 -> sent (backoff level becomes 1, wait 1000ms)
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 1, timestamp: Date.now() })
    expect(sent).toHaveLength(1)
    expect(sent[0].content).toContain('实例 #1')
    expect(sent[0].content).toContain('/qqlogin')

    // Immediate second disconnect on instance 1 -> suppressed by instance 1 backoff
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 1, timestamp: Date.now() })
    expect(sent).toHaveLength(1)

    // Immediate disconnect on instance 2 -> NOT suppressed by instance 1's backoff!
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 2, timestamp: Date.now() })
    expect(sent).toHaveLength(2)
    expect(sent[1].content).toContain('实例 #2')

    // Restore on instance 2 -> sent; restore on instance 1 -> STILL sent because instance 1's initial disconnect was notified!
    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 2, timestamp: Date.now() })
    expect(sent).toHaveLength(3)
    expect(sent[2].content).toContain('实例 #2')

    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 1, timestamp: Date.now() })
    expect(sent).toHaveLength(4)
    expect(sent[3].content).toContain('实例 #1')
    expect(sent[3].content).toContain('连接已恢复')
  })

  it('sends recovery alert even after repeated disconnects were suppressed by backoff', async () => {
    const { ctx, sent, getNoticeHandler } = createMockContext()

    await (plugin.install as any)(ctx, {
      enabled: true,
      adminTG: '999999',
      cooldownMs: 60_000,
    })

    const noticeHandler = getNoticeHandler()
    const now = Date.now()
    // 1. Initial disconnect -> sent
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 10, timestamp: now })
    expect(sent).toHaveLength(1)
    expect(sent[0].content).toContain('连接已断开')

    // 2. Repeated disconnects within backoff window -> suppressed, must NOT clear isNotifiedDown
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 10, timestamp: now + 100 })
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 10, timestamp: now + 200 })
    expect(sent).toHaveLength(1)

    // 3. Connection restored -> MUST still send recovery alert
    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 10, timestamp: now + 300 })
    expect(sent).toHaveLength(2)
    expect(sent[1].content).toContain('✅')
    expect(sent[1].content).toContain('连接已恢复')

    // 4. Duplicate restore without a new disconnect -> suppressed
    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 10, timestamp: now + 400 })
    expect(sent).toHaveLength(2)
  })

  it('installs without global adminQQ/adminTG and notifies instance.owner via tgBot.sendText', async () => {
    const sendText = mock(async (_chatId: number, _text: string) => undefined)
    const nativeInstance = {
      id: 3,
      owner: 777888,
      flags: 0,
      qqClient: { uin: 123456, nickname: '小号' },
      tgBot: { sendText },
    }
    const { ctx, sent, getNoticeHandler } = createMockContext({
      native: {
        getInstance: mock((id: number) => (id === 3 ? nativeInstance : undefined)),
      },
    })

    await (plugin.install as any)(ctx, {
      enabled: true,
      cooldownMs: 60_000,
    })

    expect(ctx.logger.warn).not.toHaveBeenCalled()
    expect(ctx.on).toHaveBeenCalledWith('notice', expect.any(Function))

    const noticeHandler = getNoticeHandler()
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 3, timestamp: Date.now() })
    expect(sendText).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(0)

    const [lostTarget, lostMessage] = sendText.mock.calls[0] as unknown as [number, string]
    expect(lostTarget).toBe(777888)
    expect(lostMessage).toContain('实例 #3')
    expect(lostMessage).toContain('QQ 123456（小号）')
    expect(lostMessage).toContain('💡 可私聊当前 Bot 发送 /qqlogin 检查状态或获取扫码重登二维码')

    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 3, timestamp: Date.now() })
    expect(sendText).toHaveBeenCalledTimes(2)
    const [restoredTarget, restoredMessage] = sendText.mock.calls[1] as unknown as [number, string]
    expect(restoredTarget).toBe(777888)
    expect(restoredMessage).toContain('实例 #3')
    expect(restoredMessage).toContain('NapCat 连接已恢复')
  })

  it('skips notifications when DISABLE_OFFLINE_NOTICE (32768) bit is set on instance.flags', async () => {
    const sendText = mock(async () => undefined)
    const nativeInstance = {
      id: 4,
      owner: 888999,
      flags: 32768,
      tgBot: { sendText },
    }
    const { ctx, sent, getNoticeHandler } = createMockContext({
      native: {
        getInstance: mock(() => nativeInstance),
      },
    })

    await (plugin.install as any)(ctx, {
      enabled: true,
      adminTG: '111222',
      adminQQ: '333444',
      cooldownMs: 60_000,
    })

    const noticeHandler = getNoticeHandler()
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 4, timestamp: Date.now() })
    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 4, timestamp: Date.now() })

    expect(sendText).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
    expect(ctx.logger.debug).toHaveBeenCalledWith(expect.stringContaining('DISABLE_OFFLINE_NOTICE'))
  })

  it('does not call QQ send on connection-lost and only sends QQ admin notification on connection-restored', async () => {
    const { ctx, sent, getNoticeHandler } = createMockContext()

    await (plugin.install as any)(ctx, {
      enabled: true,
      adminQQ: '555666',
      adminTG: 'tg:u:999888',
      cooldownMs: 60_000,
    })

    const noticeHandler = getNoticeHandler()
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 5, timestamp: Date.now() })

    expect(sent).toHaveLength(1)
    expect(sent[0].channelId).toBe('tg:999888')

    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 5, timestamp: Date.now() })

    expect(sent).toHaveLength(3)
    expect(sent.map(item => item.channelId)).toEqual([
      'tg:999888',
      'qq:private:555666',
      'tg:999888',
    ])
  })

  it('resolves TG target priority as alertTG > instance.owner > adminTG', async () => {
    const sendText = mock(async (_chatId: number, _text: string) => undefined)
    const instances = new Map<number, any>([
      [1, { id: 1, owner: 222222, flags: 0, tgBot: { sendText } }],
      [2, { id: 2, owner: 0, flags: 0, tgBot: { sendText } }],
    ])

    // 1) alertTG overrides instance.owner and adminTG
    const ctxAlert = createMockContext({
      native: { getInstance: mock((id: number) => instances.get(id)) },
    })
    await (plugin.install as any)(ctxAlert.ctx, {
      enabled: true,
      alertTG: 'tg:111111',
      adminTG: '333333',
      cooldownMs: 60_000,
    })
    await ctxAlert.getNoticeHandler()?.({ noticeType: 'connection-lost', instanceId: 1, timestamp: Date.now() })
    expect(sendText.mock.calls[0]?.[0]).toBe(111111)

    // 2) Without alertTG: instance.owner overrides adminTG; owner=0 falls back to adminTG
    sendText.mockClear()
    const ctxNoAlert = createMockContext({
      native: { getInstance: mock((id: number) => instances.get(id)) },
    })
    await (plugin.install as any)(ctxNoAlert.ctx, {
      enabled: true,
      adminTG: '333333',
      cooldownMs: 60_000,
    })
    await ctxNoAlert.getNoticeHandler()?.({ noticeType: 'connection-lost', instanceId: 1, timestamp: Date.now() })
    await ctxNoAlert.getNoticeHandler()?.({ noticeType: 'connection-lost', instanceId: 2, timestamp: Date.now() })
    expect(sendText.mock.calls[0]?.[0]).toBe(222222)
    expect(sendText.mock.calls[1]?.[0]).toBe(333333)
  })
})
