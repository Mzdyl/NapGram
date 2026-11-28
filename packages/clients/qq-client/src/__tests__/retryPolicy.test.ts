import { describe, expect, it, mock } from 'bun:test'
import {
  callWithRetry,
  getNapCatRetcode,
  isPermanentNapCatError,
  isRetryableNapCatError,
  NAPCAT_API_ERROR_CODE,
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

/**
 * 鸭子类型的 ApiError 替身。
 *
 * 不 `import { ApiError } from '@naplink/naplink'`：该类型在 1.3.0 的
 * `.d.ts` 里还在，但运行时入口已经不导出，直接 import 会让整个测试文件
 * 在加载期就报 `Export named 'ApiError' not found`。
 * 这里只复刻 retryPolicy 真正读取的字段（code / details.retcode / message / name）。
 */
function apiError(method: string, retcode: number, message: string) {
  return Object.assign(new Error(message), {
    name: 'ApiError',
    code: NAPCAT_API_ERROR_CODE,
    method,
    details: { method, retcode },
  })
}

function networkError(code = 'ECONNRESET', message = 'socket hang up') {
  return Object.assign(new Error(message), { code })
}

describe('retcode 分类', () => {
  it('从 NapLink 的 ApiError 里读出 retcode', () => {
    const error = apiError('get_group_member_info', 1200, '参数错误')
    expect(getNapCatRetcode(error)).toBe(1200)
    expect(isPermanentNapCatError(error)).toBe(true)
    expect(isRetryableNapCatError(error)).toBe(false)
  })

  it('1200 在永久错误集合里', () => {
    expect(PERMANENT_NAPCAT_RETCODES.has(1200)).toBe(true)
  })

  it('网络错误可重试，永久错误不可重试，未知 retcode 保留重试语义', () => {
    expect(isRetryableNapCatError(networkError())).toBe(true)
    expect(isRetryableNapCatError(apiError('get_group_member_info', 1200, '参数错误'))).toBe(false)
    expect(isRetryableNapCatError(apiError('send_group_msg', 1500, '服务端繁忙'))).toBe(true)
    expect(isRetryableNapCatError(new Error('unexpected'))).toBe(false)
  })
})

describe('callWithRetry', () => {
  it('retcode 1200 不重试，只尝试一次', async () => {
    const fn = mock(async () => {
      throw apiError('get_group_member_info', 1200, '参数错误')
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
