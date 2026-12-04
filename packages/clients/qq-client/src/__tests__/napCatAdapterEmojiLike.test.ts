import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { configureQQClient } from '../deps.js'

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  trace: () => {},
}

let apiMethodMock: ReturnType<typeof mock> | undefined
const apiClientCallMock = mock(async () => ({ status: 'ok' }))
const callApiMock = mock(async () => ({ status: 'ok' }))

class MockNapLink {
  api: Record<string, any> = {}
  apiClient = { call: apiClientCallMock }

  constructor(_config: any) {
    if (apiMethodMock) {
      this.api.setMsgEmojiLike = apiMethodMock
    }
  }

  on() { return this }
  once() { return this }
  off() { return this }
  emit() { return true }
  callApi = callApiMock
}

mock.module('@naplink/naplink', () => ({ NapLink: MockNapLink }))

configureQQClient({
  messageConverter: {
    fromNapCat: ((message: any) => message) as any,
    toNapCat: (async () => []) as any,
  },
  loggerFactory: () => silentLogger,
})

const { NapCatAdapter } = await import('../NapCatAdapter.js')

describe('NapCatAdapter.setMsgEmojiLike', () => {
  beforeEach(() => {
    apiMethodMock = undefined
    apiClientCallMock.mockClear()
    callApiMock.mockClear()
  })

  it('uses client.api.setMsgEmojiLike when available', async () => {
    apiMethodMock = mock(async () => ({ result: 0 }))
    const adapter = new NapCatAdapter({ type: 'napcat', wsUrl: 'ws://127.0.0.1:3001' })

    const res = await adapter.setMsgEmojiLike(12345, 76, false)
    expect(res).toEqual({ result: 0 })
    expect(apiMethodMock).toHaveBeenCalledWith(12345, '76', false)
    expect(apiClientCallMock).not.toHaveBeenCalled()
  })

  it('falls back to callApiWithOptions(set_msg_emoji_like) with 10s timeout and 0 retries', async () => {
    const adapter = new NapCatAdapter({ type: 'napcat', wsUrl: 'ws://127.0.0.1:3001' })

    const res = await adapter.setMsgEmojiLike('999', 128077)
    expect(res).toEqual({ status: 'ok' })
    expect(apiClientCallMock).toHaveBeenCalledWith(
      'set_msg_emoji_like',
      { message_id: '999', emoji_id: '128077', set: true },
      { timeout: 10_000, retries: 0 },
    )
  })
})
