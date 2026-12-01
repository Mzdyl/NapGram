/**
 * 「可重试的连接错误」判定（`../qqConnectionErrors.ts`）。
 *
 * 判据不能靠关键字直觉：断线期间 NapCat 抛的每一种形状都要认出来，
 * 而真正发不出去的错误（被禁言 / 参数错 / 资源不存在）一条都不能误判 ——
 * 误判成连接错误会把一次失败拖成「排队两分钟再失败一次」。
 */
import { describe, expect, it } from 'bun:test'
import { TRANSIENT_QQ_CLOSE_CODES, isTransientQQConnectionError } from '../qqConnectionErrors.js'

describe('isTransientQQConnectionError', () => {
  it('recognises the shapes NapLink actually throws', () => {
    // NapCatAdapter 把异常压成字符串回执，转发链路只能看到这句话（线上原文）
    expect(isTransientQQConnectionError('连接未建立，请先调用 connect() (code: -1)')).toBe(true)
    expect(isTransientQQConnectionError('连接已关闭: 连接未建立，请先调用 connect() (code: -1)')).toBe(true)
    expect(isTransientQQConnectionError('WebSocket 错误 (code: 1006)')).toBe(true)
    expect(isTransientQQConnectionError('连接已断开')).toBe(true)
  })

  it('recognises the error objects (code / details.code / name)', () => {
    expect(isTransientQQConnectionError({ message: 'boom', code: 'E_CONNECTION_CLOSED' })).toBe(true)
    expect(isTransientQQConnectionError({ message: 'boom', code: 'ECONNRESET' })).toBe(true)
    expect(isTransientQQConnectionError({ message: 'boom', name: 'WebSocketError' })).toBe(true)
    // NapLink 的 ConnectionClosedError(-1, ...) 把关闭码放在 details.code
    expect(isTransientQQConnectionError({ message: 'boom', details: { code: -1 } })).toBe(true)
    expect(isTransientQQConnectionError({ message: 'boom', code: 1006 })).toBe(true)
    expect(TRANSIENT_QQ_CLOSE_CODES.has(-1)).toBe(true)
    expect(TRANSIENT_QQ_CLOSE_CODES.has(1006)).toBe(true)
  })

  it('does NOT queue genuine failures', () => {
    // 被禁言 / 权限 / 参数错误：排队两分钟也发不出去，必须当场告诉用户
    expect(isTransientQQConnectionError('你已被禁言，无法发言')).toBe(false)
    expect(isTransientQQConnectionError({ message: '参数错误', details: { retcode: 1200 } })).toBe(false)
    expect(isTransientQQConnectionError({ message: 'CHANNEL_PRIVATE' })).toBe(false)
    // 正常关闭（1000）/ 策略拒绝（1008）：重连也不会变好
    expect(isTransientQQConnectionError({ message: 'boom', code: 1000 })).toBe(false)
    expect(isTransientQQConnectionError({ message: 'boom', code: 1008 })).toBe(false)
    expect(isTransientQQConnectionError(undefined)).toBe(false)
    expect(isTransientQQConnectionError('')).toBe(false)
  })
})
