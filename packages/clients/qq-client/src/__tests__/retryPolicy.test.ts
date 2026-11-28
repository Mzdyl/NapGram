import { describe, expect, it, mock } from 'bun:test'
import { ApiError } from '@naplink/naplink'
import {
  callWithRetry,
  getNapCatRetcode,
  isPermanentNapCatError,
  isRetryableNapCatError,
  PERMANENT_NAPCAT_RETCODES,
} from '../retryPolicy.js'

/**
 * retcode 分类与重试策略。
 *
 * 回归背景：NapLink 内建重试对所有 ApiError 一视同仁，`1200`（参数错误）也被重试 3 次，
 * 于是每分钟一轮的定时任务里打出持续失败 + `API调用失败，重试 x/3`。
 *  ① 1200 这类永久错误只尝试 1 次
 *  ② 网络类错误仍然重试到 3 次
 */

const noDelay = async () => {}

function networkError(code = 'ECONNRESET', message = 'socket hang up') {
  return Object.assign(new Error(message), { code })
}

describe('retcode 分类', () => {
  it('从 NapLink 的 ApiError 里读出 retcode', () => {
    const error = new ApiError('get_group_member_info', 1200, '参数错误')
    expect(getNapCatRetcode(error)).toBe(1200)
    expect(isPermanentNapCatError(error)).toBe(true)
    expect(isRetryableNapCatError(error)).toBe(false)
  })

  it('1200 在永久错误集合里', () => {
    expect(PERMANENT_NAPCAT_RETCODES.has(1200)).toBe(true)
  })

  it('网络错误可重试，永久错误不可重试，未知 retcode 保留重试语义', () => {
    expect(isRetryableNapCatError(networkError())).toBe(true)
    expect(isRetryableNapCatError(new ApiError('get_group_member_info', 1200, '参数错误'))).toBe(false)
    expect(isRetryableNapCatError(new ApiError('send_group_msg', 1500, '服务端繁忙'))).toBe(true)
    expect(isRetryableNapCatError(new Error('unexpected'))).toBe(false)
  })
})

describe('callWithRetry', () => {
  it('retcode 1200 不重试，只尝试一次', async () => {
    const fn = mock(async () => {
      throw new ApiError('get_group_member_info', 1200, '参数错误')
    })

    await expect(callWithRetry(fn, { attempts: 3, method: 'get_group_member_info', delay: noDelay }))
      .rejects
      .toThrow('参数错误')

    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('网络错误重试到 3 次上限', async () => {
    const fn = mock(async () => {
      throw networkError()
    })

    await expect(callWithRetry(fn, { attempts: 3, method: 'get_stranger_info', delay: noDelay }))
      .rejects
      .toThrow('socket hang up')

    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('网络错误后恢复则返回结果', async () => {
    let attempt = 0
    const fn = mock(async () => {
      attempt++
      if (attempt < 3) throw networkError()
      return { ok: true }
    })

    const result = await callWithRetry(fn, { attempts: 3, method: 'get_stranger_info', delay: noDelay })

    expect(result).toEqual({ ok: true })
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('成功调用不触发重试', async () => {
    const fn = mock(async () => 'done')

    await expect(callWithRetry(fn, { attempts: 3, delay: noDelay })).resolves.toBe('done')
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
