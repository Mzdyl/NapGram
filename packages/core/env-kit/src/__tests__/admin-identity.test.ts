import { describe, expect, it } from 'bun:test'

describe('admin-identity', () => {
  describe('normalizeUserIdentity', () => {
    it('should return empty string for undefined', async () => {
      const { normalizeUserIdentity } = await import('../admin-identity.js')
      expect(normalizeUserIdentity(undefined)).toBe('')
    })

    it('should return empty string for null', async () => {
      const { normalizeUserIdentity } = await import('../admin-identity.js')
      expect(normalizeUserIdentity(null)).toBe('')
    })

    it('should trim whitespace', async () => {
      const { normalizeUserIdentity } = await import('../admin-identity.js')
      expect(normalizeUserIdentity('  12345  ')).toBe('12345')
    })

    it('should keep the tg namespace instead of stripping it', async () => {
      const { normalizeUserIdentity } = await import('../admin-identity.js')
      expect(normalizeUserIdentity('tg:u:12345')).toBe('tg:12345')
      expect(normalizeUserIdentity('tg:12345')).toBe('tg:12345')
    })

    it('should keep the qq namespace case-insensitively', async () => {
      const { normalizeUserIdentity } = await import('../admin-identity.js')
      expect(normalizeUserIdentity('QQ:U:12345')).toBe('qq:12345')
      expect(normalizeUserIdentity('qq:u:12345')).toBe('qq:12345')
      expect(normalizeUserIdentity('qq:12345')).toBe('qq:12345')
    })

    it('should normalize zero identities to empty string', async () => {
      const { normalizeUserIdentity } = await import('../admin-identity.js')
      expect(normalizeUserIdentity(0)).toBe('')
      expect(normalizeUserIdentity('0')).toBe('')
      expect(normalizeUserIdentity('qq:u:0')).toBe('')
      expect(normalizeUserIdentity('tg:u:0')).toBe('')
    })

    it('should handle numeric input', async () => {
      const { normalizeUserIdentity } = await import('../admin-identity.js')
      expect(normalizeUserIdentity(12345)).toBe('12345')
    })
  })

  describe('isConfiguredIdentity', () => {
    it('should return false for undefined', async () => {
      const { isConfiguredIdentity } = await import('../admin-identity.js')
      expect(isConfiguredIdentity(undefined)).toBe(false)
    })

    it('should return false for null', async () => {
      const { isConfiguredIdentity } = await import('../admin-identity.js')
      expect(isConfiguredIdentity(null)).toBe(false)
    })

    it('should return false for empty string', async () => {
      const { isConfiguredIdentity } = await import('../admin-identity.js')
      expect(isConfiguredIdentity('')).toBe(false)
    })

    it('should return false for whitespace-only string', async () => {
      const { isConfiguredIdentity } = await import('../admin-identity.js')
      expect(isConfiguredIdentity('   ')).toBe(false)
    })

    it('should return false for the default owner value 0', async () => {
      const { isConfiguredIdentity } = await import('../admin-identity.js')
      expect(isConfiguredIdentity(0)).toBe(false)
      expect(isConfiguredIdentity('0')).toBe(false)
      expect(isConfiguredIdentity('tg:u:0')).toBe(false)
    })

    it('should return true for valid string', async () => {
      const { isConfiguredIdentity } = await import('../admin-identity.js')
      expect(isConfiguredIdentity('12345')).toBe(true)
    })

    it('should return true for valid number', async () => {
      const { isConfiguredIdentity } = await import('../admin-identity.js')
      expect(isConfiguredIdentity(12345)).toBe(true)
    })
  })

  describe('matchesUserIdentity', () => {
    it('should return false if identity is not configured', async () => {
      const { matchesUserIdentity } = await import('../admin-identity.js')
      expect(matchesUserIdentity('12345', undefined)).toBe(false)
      expect(matchesUserIdentity('12345', null)).toBe(false)
      expect(matchesUserIdentity('12345', '')).toBe(false)
      // owner 的数据库默认值 0 不是「QQ/TG 号为 0 的管理员」
      expect(matchesUserIdentity('0', 0)).toBe(false)
      expect(matchesUserIdentity('tg:u:0', 0)).toBe(false)
      expect(matchesUserIdentity('12345', 0)).toBe(false)
    })

    it('should match exact identities', async () => {
      const { matchesUserIdentity } = await import('../admin-identity.js')
      expect(matchesUserIdentity('12345', '12345')).toBe(true)
      expect(matchesUserIdentity('12345', '99999')).toBe(false)
      expect(matchesUserIdentity('tg:u:12345', 'tg:u:12345')).toBe(true)
      expect(matchesUserIdentity('qq:u:12345', 'qq:u:12345')).toBe(true)
    })

    it('should never match across platform namespaces', async () => {
      const { matchesUserIdentity } = await import('../admin-identity.js')
      // QQ 号与 TG id 相同也不能互相冒充
      expect(matchesUserIdentity('qq:u:777', 'tg:u:777')).toBe(false)
      expect(matchesUserIdentity('tg:u:777', 'qq:u:777')).toBe(false)
      // 裸配置（ADMIN_QQ / ADMIN_TG）的命名空间由 platform 参数声明
      expect(matchesUserIdentity('qq:u:777', 777, 'qq')).toBe(true)
      expect(matchesUserIdentity('tg:u:777', 777, 'qq')).toBe(false)
      expect(matchesUserIdentity('tg:u:777', 777, 'tg')).toBe(true)
      expect(matchesUserIdentity('qq:u:777', 777, 'tg')).toBe(false)
    })

    it('should treat a bare identity as the default tg namespace', async () => {
      const { matchesUserIdentity } = await import('../admin-identity.js')
      expect(matchesUserIdentity('qq:u:777', 777)).toBe(false)
      expect(matchesUserIdentity('tg:u:777', 777)).toBe(true)
    })

    it('should match case-insensitively for prefixes', async () => {
      const { matchesUserIdentity } = await import('../admin-identity.js')
      expect(matchesUserIdentity('TG:U:12345', 'tg:u:12345')).toBe(true)
      expect(matchesUserIdentity('QQ:U:12345', 'qq:u:12345')).toBe(true)
      expect(matchesUserIdentity('QQ:U:12345', 'TG:U:12345')).toBe(false)
    })
  })

  describe('matchesAnyIdentity', () => {
    it('should return false for empty array', async () => {
      const { matchesAnyIdentity } = await import('../admin-identity.js')
      expect(matchesAnyIdentity('12345', [])).toBe(false)
    })

    it('should return false if no match', async () => {
      const { matchesAnyIdentity } = await import('../admin-identity.js')
      expect(matchesAnyIdentity('12345', ['99999', '88888'])).toBe(false)
    })

    it('should return true if any match', async () => {
      const { matchesAnyIdentity } = await import('../admin-identity.js')
      expect(matchesAnyIdentity('12345', ['99999', '12345', '88888'])).toBe(true)
    })

    it('should keep platform namespaces apart', async () => {
      const { matchesAnyIdentity } = await import('../admin-identity.js')
      expect(matchesAnyIdentity('qq:u:777', ['tg:u:777'])).toBe(false)
      expect(matchesAnyIdentity('tg:u:777', ['qq:u:777'])).toBe(false)
      expect(matchesAnyIdentity('qq:u:777', ['qq:u:777'])).toBe(true)
      expect(matchesAnyIdentity('tg:u:777', ['qq:u:777', 'tg:u:777'])).toBe(true)
    })

    it('should ignore unconfigured identities', async () => {
      const { matchesAnyIdentity } = await import('../admin-identity.js')
      expect(matchesAnyIdentity('12345', [0, '', undefined, null])).toBe(false)
      expect(matchesAnyIdentity('12345', [undefined, null, '', '12345'])).toBe(true)
    })
  })

  describe('getSystemOwners', () => {
    it('should return owners from env', async () => {
      const { getSystemOwners } = await import('../admin-identity.js')
      const owners = getSystemOwners()
      expect(owners).toHaveProperty('qq')
      expect(owners).toHaveProperty('tg')
    })
  })
})
