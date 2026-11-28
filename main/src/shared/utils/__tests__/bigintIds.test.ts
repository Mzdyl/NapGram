import { describe, expect, it } from 'bun:test'
import { toAbsBigInt, toBigInt } from '../bigintIds'

describe('toBigInt', () => {
  it('parses string / number / bigint and keeps the sign', () => {
    expect(toBigInt('123')).toBe(BigInt(123))
    expect(toBigInt(' -1001234567890 ')).toBe(BigInt('-1001234567890'))
    expect(toBigInt(42)).toBe(BigInt(42))
    expect(toBigInt(-42)).toBe(BigInt(-42))
    expect(toBigInt(BigInt('-100123'))).toBe(BigInt('-100123'))
  })

  it('gives undefined for the values the old local copies rejected', () => {
    expect(toBigInt(null)).toBeUndefined()
    expect(toBigInt(undefined)).toBeUndefined()
    expect(toBigInt('')).toBeUndefined()
    expect(toBigInt('abc')).toBeUndefined()
    expect(toBigInt(1.5)).toBeUndefined()
    expect(toBigInt(Number.NaN)).toBeUndefined()
  })

  it('keeps BigInt coercion quirks the callers already live with', () => {
    // `'  '` trim 成空串，`BigInt('')` 是 0n —— 收口前两份实现都是这个结果，别在这里「修」。
    expect(toBigInt('  ')).toBe(BigInt(0))
  })
})

describe('toAbsBigInt', () => {
  it('drops the sign so 旧数据的正群号 and 新数据的负群号 compare equal', () => {
    expect(toAbsBigInt('123456')).toBe(BigInt(123456))
    expect(toAbsBigInt('-123456')).toBe(BigInt(123456))
    expect(toAbsBigInt('-1001234567890')).toBe(toAbsBigInt(1001234567890))
    expect(toAbsBigInt(BigInt(-7))).toBe(BigInt(7))
  })

  it('gives undefined for unparsable values', () => {
    expect(toAbsBigInt(null)).toBeUndefined()
    expect(toAbsBigInt(undefined)).toBeUndefined()
    expect(toAbsBigInt('')).toBeUndefined()
    expect(toAbsBigInt('abc')).toBeUndefined()
  })
})
