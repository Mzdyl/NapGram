import env from './env.js'

export type AdminIdentityValue = string | number | null | undefined

/**
 * 身份所属的平台命名空间。
 * 配置项（ADMIN_QQ / ADMIN_TG）与 userId（qq:u:123 / tg:u:123）必须落在同一命名空间才允许相等，
 * 否则「QQ 号恰好等于某个 TG id」就能跨平台冒充管理员。
 */
export type IdentityPlatform = 'qq' | 'tg'

export interface SystemOwners {
  qq?: number
  tg?: number
}

/**
 * 默认命名空间：本仓库里的裸身份都来自 TG 侧
 * （Instance.owner、ADMIN_TG、RecallCommandHandler 里的 TG sender id）。
 * QQ 侧身份必须带 qq: 前缀，或用 platform 参数显式声明。
 */
const DEFAULT_PLATFORM: IdentityPlatform = 'tg'

const PLATFORM_PREFIX = /^(qq|tg):(?:u:)?/i
const ZERO_IDENTITY = /^0+$/

/**
 * 归一化身份，**保留**平台命名空间：
 * - `qq:u:777` / `QQ:U:777` / `qq:777` → `qq:777`
 * - `tg:u:777` / `tg:777` → `tg:777`
 * - `777` → `777`（裸身份不携带平台，平台由比较方声明）
 * - `0` / `'0'` / `''` / 纯空白 / `undefined` / `null` → `''`（视为未配置）
 */
export function normalizeUserIdentity(value: AdminIdentityValue): string {
  if (value === undefined || value === null) {
    return ''
  }

  const raw = String(value).trim()
  if (!raw) {
    return ''
  }

  const match = raw.match(PLATFORM_PREFIX)
  const localId = (match ? raw.slice(match[0].length) : raw).trim()
  if (!localId || ZERO_IDENTITY.test(localId)) {
    return ''
  }

  return match ? `${match[1].toLowerCase()}:${localId}` : localId
}

/**
 * 是否为「已配置」的身份。
 * `0`、`'0'`、空串、纯空白、`undefined`、`null` 一律判为未配置，不匹配任何身份。
 * 实例 owner 的数据库默认值就是 0，不能把它当成「QQ/TG 号为 0 的管理员」。
 */
export function isConfiguredIdentity(value: AdminIdentityValue): boolean {
  return normalizeUserIdentity(value) !== ''
}

/** 裸身份补上平台命名空间；已带命名空间的值原样保留（显式声明优先）。 */
function withNamespace(normalized: string, platform: IdentityPlatform): string {
  return normalized.includes(':') ? normalized : `${platform}:${normalized}`
}

/**
 * 比较 userId 与某个配置身份。
 *
 * - `matchesUserIdentity('qq:u:777', 777, 'qq') === true`
 * - `matchesUserIdentity('tg:u:777', 777, 'qq') === false`（跨平台冒充被拒绝）
 * - `matchesUserIdentity('qq:u:777', 777) === false`（裸配置默认按 TG 解释）
 * - `matchesUserIdentity('tg:u:777', 777) === true`
 * - `matchesUserIdentity('qq:u:777', 'tg:u:777') === false`（带命名空间的值永不跨平台）
 * - 未配置（0 / 空值）恒为 false
 */
export function matchesUserIdentity(
  userId: string,
  identity: AdminIdentityValue,
  platform: IdentityPlatform = DEFAULT_PLATFORM,
): boolean {
  const normalizedUser = normalizeUserIdentity(userId)
  const normalizedIdentity = normalizeUserIdentity(identity)
  if (!normalizedUser || !normalizedIdentity) {
    return false
  }

  return withNamespace(normalizedUser, platform) === withNamespace(normalizedIdentity, platform)
}

/**
 * 任一身份命中即返回 true。
 * 调用方应传入已带平台命名空间的身份（如 `qq:u:777` / `tg:u:777`），
 * 裸值按 `matchesUserIdentity` 的默认 TG 命名空间解释。
 */
export function matchesAnyIdentity(userId: string, identities: AdminIdentityValue[]): boolean {
  return identities.some(identity => matchesUserIdentity(userId, identity))
}

export function getSystemOwners(): SystemOwners {
  return {
    qq: env.ADMIN_QQ,
    tg: env.ADMIN_TG,
  }
}
