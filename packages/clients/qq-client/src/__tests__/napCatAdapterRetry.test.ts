import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { configureQQClient } from '../deps.js'

/**
 * NapCatAdapter 侧的重试行为（NapLink 被替换为可控 mock）。
 *
 *  ① retcode 1200（对好友调用 get_group_member_info）→ 只调用一次，返回 null
 *  ② 网络错误（ECONNRESET）→ 重试到 3 次
 */

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  trace: () => {},
}

let behavior: 'permanent' | 'network' | 'ok' = 'ok'
const calls = { groupMemberInfo: 0 }

function apiError(retcode: number, message = '参数错误') {
  return Object.assign(new Error(`API调用失败: get_group_member_info`), {
    code: 'E_API_FAILED',
    details: { method: 'get_group_member_info', retcode, message },
  })
}

class MockNapLink {
  constructor(_config: any) {}
  on() { return this }
  once() { return this }
  off() { return this }
  emit() { return true }

  async getGroupMemberInfo(_groupId: string, _userId: string) {
    calls.groupMemberInfo++
    if (behavior === 'permanent') throw apiError(1200)
    if (behavior === 'network') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    return { user_id: 1, nickname: 'n', role: 'member' }
  }
}

mock.module('@naplink/naplink', () => ({ NapLink: MockNapLink }))

configureQQClient({
  messageConverter: {
    fromNapCat: ((message: any) => message) as any,
    toNapCat: ((message: any) => message) as any,
  },
  loggerFactory: () => silentLogger,
})

const { NapCatAdapter } = await import('../NapCatAdapter.js')

describe('napCatAdapter 重试策略', () => {
  let adapter: InstanceType<typeof NapCatAdapter>

  beforeEach(() => {
    calls.groupMemberInfo = 0
    behavior = 'ok'
    adapter = new NapCatAdapter({ type: 'napcat', wsUrl: 'ws://127.0.0.1:1', reconnect: false } as any)
  })

  it('retcode 1200 不再重试，只调用一次底层 API', async () => {
    behavior = 'permanent'

    const result = await adapter.getGroupMemberInfo('789', '789')

    expect(result).toBeNull()
    expect(calls.groupMemberInfo).toBe(1)
  })

  it('网络错误仍然重试到 3 次', async () => {
    behavior = 'network'

    const result = await adapter.getGroupMemberInfo('123456', '789')

    expect(result).toBeNull()
    expect(calls.groupMemberInfo).toBe(3)
  })
})
