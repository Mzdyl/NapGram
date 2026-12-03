import type { QqChatType } from './ForwardPairChatType.js'
import { getLogger } from '../../../capabilities/logging.js'

const logger = getLogger('QqDisplayName')

/**
 * 解析绑定目标的 QQ 显示名：优先备注（remark），其次名称（name）。
 */
export async function resolveQqBindDisplayName(
  qqClient: unknown,
  qqTargetId: string,
  qqChatType: QqChatType,
): Promise<string | undefined> {
  const client = qqClient as {
    getFriendInfo?: (uin: string) => Promise<any>
    getGroupInfo?: (groupId: string) => Promise<any>
  } | null | undefined
  if (!client)
    return undefined

  try {
    const info = qqChatType === 'private'
      ? await client.getFriendInfo?.(qqTargetId)
      : qqChatType === 'group'
        ? await client.getGroupInfo?.(qqTargetId)
        : undefined
    const raw = info?.remark || info?.name
    if (typeof raw === 'string') {
      const cleaned = raw.trim()
      if (cleaned)
        return cleaned
    }
  }
  catch (error) {
    logger.debug(error, `Failed to resolve display name for ${qqChatType} ${qqTargetId}`)
  }

  return undefined
}
