import type { ForwardMap, ForwardPairRecord, Instance } from '../../../runtime-types.js'

/** 群号可能是正数（旧数据）也可能是负数（`Pair.qqRoomId` 对群取负），统一按绝对值比较。 */
export function toAbsBigInt(value: string | number | bigint | null | undefined): bigint | undefined {
  if (value === null || value === undefined || value === '')
    return undefined
  try {
    const raw = BigInt(typeof value === 'string' ? value.trim() : value)
    return raw < BigInt(0) ? -raw : raw
  }
  catch {
    return undefined
  }
}

/**
 * 一个 QQ 群在本实例上的所有绑定。
 *
 * 同一个 QQ 群可以绑到多个 TG 会话/话题，所以事件类能力不能只取 `findByQQ()`
 * 的那一条（`findByQQ` 只保留一条），必须遍历全部。
 */
export function listGroupPairs(
  forwardMap: ForwardMap,
  instance: Instance,
  qqGroupId: string | number | bigint,
): ForwardPairRecord[] {
  const all = typeof (forwardMap as any)?.getAll === 'function' ? (forwardMap as any).getAll() : []
  if (!Array.isArray(all))
    return []

  const target = toAbsBigInt(qqGroupId)
  if (target === undefined)
    return []

  return (all as ForwardPairRecord[]).filter((pair) => {
    if (!pair)
      return false
    if (pair.instanceId !== undefined && pair.instanceId !== null && Number(pair.instanceId) !== Number(instance.id))
      return false
    // 老数据没有 qqChatType 列，按群处理（与 getForwardPairChatType 的默认值一致）
    if (String((pair as any).qqChatType ?? 'group') !== 'group')
      return false
    return toAbsBigInt(pair.qqRoomId) === target
  })
}
