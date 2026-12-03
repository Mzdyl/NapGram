import { describe, expect, it, mock } from 'bun:test'
import plugin from '../index.js'

describe('plugin-notifications', () => {
  it('tracks backoff state per instanceId and includes 实例 #<id> in notifications', async () => {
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
    }

    await (plugin.install as any)(ctx, {
      enabled: true,
      adminTG: '999999',
      cooldownMs: 60_000,
    })

    // First disconnect on instance 1 -> sent (backoff level becomes 1, wait 1000ms)
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 1, timestamp: Date.now() })
    expect(sent).toHaveLength(1)
    expect(sent[0].content).toContain('实例 #1')

    // Immediate second disconnect on instance 1 -> suppressed by instance 1 backoff
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 1, timestamp: Date.now() })
    expect(sent).toHaveLength(1)

    // Immediate disconnect on instance 2 -> NOT suppressed by instance 1's backoff!
    await noticeHandler?.({ noticeType: 'connection-lost', instanceId: 2, timestamp: Date.now() })
    expect(sent).toHaveLength(2)
    expect(sent[1].content).toContain('实例 #2')

    // Restore on instance 2 -> sent; restore on instance 1 -> suppressed because latest loss on #1 was silent
    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 2, timestamp: Date.now() })
    expect(sent).toHaveLength(3)
    expect(sent[2].content).toContain('实例 #2')

    await noticeHandler?.({ noticeType: 'connection-restored', instanceId: 1, timestamp: Date.now() })
    expect(sent).toHaveLength(3)
  })
})
