import { describe, expect, it } from 'bun:test'
import { describeError, errorMessage } from '../errors'

describe('errorMessage', () => {
  it('unwraps Error#message', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage(new TypeError('bad type'))).toBe('bad type')
  })

  it('stringifies non-Error values as-is', () => {
    expect(errorMessage('plain string')).toBe('plain string')
    expect(errorMessage(42)).toBe('42')
    expect(errorMessage(null)).toBe('null')
    expect(errorMessage(undefined)).toBe('undefined')
  })

  it('keeps the old behaviour for message-carrying non-Errors ([object Object])', () => {
    // 收口前 `qqMediaFetch.errorMessage` 就是 `instanceof Error` 才取 message，
    // 这里锁住「不会偷偷变聪明」，否则失败原因列表的文案会变。
    expect(errorMessage({ message: 'nope' })).toBe('[object Object]')
  })
})

describe('describeError', () => {
  it('prefixes the code when present', () => {
    const error = Object.assign(new Error('Cannot find module @napi-rs/canvas'), { code: 'ERR_MODULE_NOT_FOUND' })
    expect(describeError(error)).toBe('ERR_MODULE_NOT_FOUND: Cannot find module @napi-rs/canvas')
  })

  it('falls back to the bare message when there is no code', () => {
    expect(describeError(new Error('canvas skia.node invalid ELF'))).toBe('canvas skia.node invalid ELF')
  })

  it('handles non-object throwables the way both old copies did', () => {
    expect(describeError('timeout')).toBe('timeout')
    expect(describeError(42)).toBe('42')
    expect(describeError(null)).toBe('null')
    expect(describeError(undefined)).toBe('undefined')
  })

  it('falls back to String() for objects without a message', () => {
    expect(describeError({ code: 'EACCES' })).toBe('EACCES: [object Object]')
    expect(describeError({})).toBe('[object Object]')
  })
})
