import type { AdminIdentityValue } from '@napgram/env-kit'
import { getSystemOwners, matchesAnyIdentity, normalizeUserIdentity } from '@napgram/env-kit'

/**
 * 给裸身份补上平台命名空间。
 * 已带命名空间的值（`qq:u:777` / `tg:u:777`）原样保留，显式声明优先；
 * 未配置的 0 / 空值归一化为空串，交给 matchesAnyIdentity 忽略。
 */
function scopeIdentity(platform: 'qq' | 'tg', value: AdminIdentityValue): string {
  const normalized = normalizeUserIdentity(value)
  if (!normalized) {
    return ''
  }

  return normalized.includes(':') ? normalized : `${platform}:u:${normalized}`
}

/**
 * 实例管理员判定。
 *
 * - `instance.owner` 是 TG 账号 id，裸值按 tg 命名空间解释
 * - `ADMIN_QQ` 只匹配 `qq:u:*`，`ADMIN_TG` 只匹配 `tg:u:*`，QQ 号与 TG id 相同也不再互相冒充
 * - owner 的数据库默认值 0、空串、undefined 均视为未配置，不匹配任何身份
 */
export function isInstanceAdmin(userId: string, owner?: AdminIdentityValue): boolean {
  const systemOwners = getSystemOwners()
  return matchesAnyIdentity(userId, [
    scopeIdentity('tg', owner),
    scopeIdentity('qq', systemOwners.qq),
    scopeIdentity('tg', systemOwners.tg),
  ])
}
