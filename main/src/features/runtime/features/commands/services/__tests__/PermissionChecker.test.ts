import { env } from '@napgram/env-kit'
import { beforeEach, describe, expect, it, mock } from 'bun:test'

import { CommandAccessChecker } from '../CommandAccessChecker.js'

const envKitMocks = (() => {
  const env = {
    ENABLE_AUTO_RECALL: true,
    TG_MEDIA_TTL_SECONDS: undefined,
    DATA_DIR: '/tmp',
    CACHE_DIR: '/tmp/cache',
    WEB_ENDPOINT: 'http://napgram-dev:8080',
    ADMIN_QQ: undefined as number | string | null | undefined,
    ADMIN_TG: undefined as number | string | null | undefined,
  }

  return {
    env,
    getSystemOwners: () => ({
      qq: env.ADMIN_QQ,
      tg: env.ADMIN_TG,
    }),
  }
})()

// 与 @napgram/env-kit 的新约定保持一致：保留平台命名空间、0/空值视为未配置、裸身份默认 tg。
// env-kit 的 dist 在本工作区可能尚未重建，因此这里用同语义的 mock 来验证 admin-access 的接线。
function normalize(value: unknown): string {
  if (value === undefined || value === null) return ''
  const raw = String(value).trim()
  if (!raw) return ''
  const match = raw.match(/^(qq|tg):(?:u:)?/i)
  const localId = (match ? raw.slice(match[0].length) : raw).trim()
  if (!localId || /^0+$/.test(localId)) return ''
  return match ? `${match[1].toLowerCase()}:${localId}` : localId
}

function withNamespace(normalized: string, platform: string): string {
  return normalized.includes(':') ? normalized : `${platform}:${normalized}`
}

function matchIdentity(userId: string, identity: unknown, platform: string = 'tg'): boolean {
  const user = normalize(userId)
  const target = normalize(identity)
  return Boolean(user && target) && withNamespace(user, platform) === withNamespace(target, platform)
}

mock.module('@napgram/env-kit', async () => ({
  env: envKitMocks.env,
  getSystemOwners: envKitMocks.getSystemOwners,
  normalizeUserIdentity: (value: unknown) => normalize(value),
  isConfiguredIdentity: (value: unknown) => normalize(value) !== '',
  matchesUserIdentity: (userId: string, identity: unknown, platform?: string) => matchIdentity(userId, identity, platform),
  matchesAnyIdentity: (userId: string, identities: unknown[]) =>
    identities.some(identity => matchIdentity(userId, identity)),
}))

describe('permissionChecker', () => {
  beforeEach(() => {
    env.ADMIN_QQ = undefined
    env.ADMIN_TG = undefined
  })

  describe('isAdmin', () => {
    it('returns true for instance owner', () => {
      const mockInstance = { owner: '1234567890' }
      const checker = new CommandAccessChecker(mockInstance as any)
      expect(checker.isAdmin('1234567890')).toBe(true)
    })

    it('returns false for non-owner user with no env', () => {
      const mockInstance = { owner: '1234567890' }
      const checker = new CommandAccessChecker(mockInstance as any)
      expect(checker.isAdmin('9999999999')).toBe(false)
    })

    it('returns true when userId matches ADMIN_QQ', () => {
      const mockInstance = { owner: '123' }
      const checker = new CommandAccessChecker(mockInstance as any)
      env.ADMIN_QQ = 999
      expect(checker.isAdmin('qq:u:999')).toBe(true)
    })

    it('returns true when userId matches ADMIN_TG', () => {
      const mockInstance = { owner: '123' }
      const checker = new CommandAccessChecker(mockInstance as any)
      env.ADMIN_TG = 888
      expect(checker.isAdmin('tg:u:888')).toBe(true)
    })

    it('never matches across platform namespaces', () => {
      const mockInstance = { owner: '123' }
      const checker = new CommandAccessChecker(mockInstance as any)

      env.ADMIN_QQ = 777
      expect(checker.isAdmin('qq:u:777')).toBe(true)
      // QQ 号与 TG id 相同不能冒充对方
      expect(checker.isAdmin('tg:u:777')).toBe(false)

      env.ADMIN_QQ = undefined
      env.ADMIN_TG = 777
      expect(checker.isAdmin('tg:u:777')).toBe(true)
      expect(checker.isAdmin('qq:u:777')).toBe(false)
    })

    it('treats owner 0 and empty env values as unconfigured', () => {
      const mockInstance = { owner: 0 }
      const checker = new CommandAccessChecker(mockInstance as any)

      env.ADMIN_QQ = 0
      env.ADMIN_TG = '' as any

      expect(checker.isAdmin('tg:u:0')).toBe(false)
      expect(checker.isAdmin('qq:u:0')).toBe(false)
      expect(checker.isAdmin('0')).toBe(false)
    })

    it('returns true when userId matches instance owner as number', () => {
      const mockInstance = { owner: 123456 }
      const checker = new CommandAccessChecker(mockInstance as any)
      expect(checker.isAdmin('123456')).toBe(true)
    })

    it('handles different userId formats', () => {
      const mockInstance = { owner: '999' }
      const checker = new CommandAccessChecker(mockInstance as any)
      expect(checker.isAdmin('999')).toBe(true)
      expect(checker.isAdmin('123')).toBe(false)
    })
  })
})
