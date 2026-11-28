import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { configureQQClient } from '../deps.js'

/**
 * NapCatAdapter 的空段守卫。
 *
 * 背景：TG 的 service message（改群标题 / 置顶 / 入群 / 群通话）没有 content，
 * 转发链把它塞成 `[{ type: 'text', data: { text: '' } }]`，NapCat 的 `send_msg`
 * 对空消息直接报错，QQ 群里就冒一条 `❌ 消息发送失败`。
 * 守卫的边界必须清楚：**全空才跳过**，空 caption 的纯图片照发。
 */

const debugLogs: any[][] = []
const warnLogs: any[][] = []

const silentLogger = {
  debug: (...args: any[]) => {
    debugLogs.push(args)
  },
  info: () => {},
  // 空段守卫的日志已经从 debug 提到 warn：「转换后为空」是内容丢失，不是「没东西可发」，
  // 必须带出原始内容类型，否则整条消息静默消失、日志里连线索都没有。
  warn: (...args: any[]) => {
    warnLogs.push(args)
  },
  error: () => {},
  trace: () => {},
}

let segments: any[] = []
let sendCalls: any[] = []

class MockNapLink {
  constructor(_config: any) {}

  on() {
    return this
  }

  once() {
    return this
  }

  off() {
    return this
  }

  emit() {
    return true
  }

  async sendMessage(payload: any) {
    sendCalls.push(payload)
    return { message_id: 123, time: 1, sender_id: 1 }
  }

  async getMessage() {
    return { message_id: 123, time: 1, sender: { user_id: 1 } }
  }
}

mock.module('@naplink/naplink', () => ({ NapLink: MockNapLink }))

configureQQClient({
  messageConverter: {
    fromNapCat: ((message: any) => message) as any,
    toNapCat: (async () => segments) as any,
  },
  loggerFactory: () => silentLogger,
})

const { NapCatAdapter } = await import('../NapCatAdapter.js')

describe('napCatAdapter 空段守卫', () => {
  let adapter: InstanceType<typeof NapCatAdapter>

  beforeEach(() => {
    segments = []
    sendCalls = []
    debugLogs.length = 0
    warnLogs.length = 0
    adapter = new NapCatAdapter({ type: 'napcat', wsUrl: 'ws://127.0.0.1:1', reconnect: false } as any)
  })

  it('全空 text 段不发请求，也不返回失败（否则群里会刷「消息发送失败」）', async () => {
    segments = [{ type: 'text', data: { text: '' } }]

    const receipt = await adapter.sendMessage('100', { chat: { type: 'group' }, content: [] } as any)

    expect(sendCalls).toHaveLength(0)
    expect(receipt.success).toBe(true)
    expect(receipt.messageId).toBe('')
    expect(warnLogs.some(args => String(args[1]).includes('nothing to send'))).toBe(true)
  })

  // 「转换后为空」= 某类 media 在 fromTelegram 里没覆盖。守卫照旧不发、照旧 success:true
  // （否则群里刷「消息发送失败」），但必须 warn 并带出**原始内容类型**，让漏掉的分支可定位。
  it('转换后为空时 warn 带上原始内容类型，方便定位漏掉的 media 分支', async () => {
    segments = [{ type: 'text', data: { text: ' ' } }]

    const receipt = await adapter.sendMessage('100', {
      chat: { type: 'group' },
      content: [{ type: 'poll', data: {} }],
    } as any)

    expect(sendCalls).toHaveLength(0)
    expect(receipt.success).toBe(true)
    const guardLog = warnLogs.find(args => String(args[1]).includes('nothing to send'))
    expect(guardLog).toBeDefined()
    expect((guardLog as any[])[0]).toMatchObject({ chatId: '100', contentTypes: ['poll'] })
  })

  it('裸空数组同样跳过', async () => {
    segments = []

    const receipt = await adapter.sendMessage('100', { chat: { type: 'private' }, content: [] } as any)

    expect(sendCalls).toHaveLength(0)
    expect(receipt.success).toBe(true)
  })

  it('只有 reply 段也算空（NapCat 会当成空消息拒绝）', async () => {
    segments = [{ type: 'reply', data: { id: '1' } }]

    const receipt = await adapter.sendMessage('100', { chat: { type: 'group' }, content: [] } as any)

    expect(sendCalls).toHaveLength(0)
    expect(receipt.success).toBe(true)
  })

  it('空 caption 的纯图片照发，不能被空段守卫误杀', async () => {
    segments = [{ type: 'image', data: { file: 'i.jpg' } }]

    const receipt = await adapter.sendMessage('100', { chat: { type: 'group' }, content: [] } as any)

    expect(sendCalls).toHaveLength(1)
    expect(sendCalls[0].message).toEqual([{ type: 'image', data: { file: 'i.jpg' } }])
    expect(receipt.success).toBe(true)
    expect(receipt.messageId).toBe('123')
  })

  it('空 text 段 + 图片 → 照发', async () => {
    segments = [{ type: 'text', data: { text: '   ' } }, { type: 'image', data: { file: 'i.jpg' } }]

    await adapter.sendMessage('100', { chat: { type: 'group' }, content: [] } as any)

    expect(sendCalls).toHaveLength(1)
  })
})
