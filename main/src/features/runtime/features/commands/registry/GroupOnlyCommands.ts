import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap } from '../../../runtime-types.js'
import { findPairByTGWithChatType } from '../utils/ForwardPairChatType.js'

/**
 * 「只对 QQ 群有意义」的插件命令表。
 *
 * 从 CommandsFeature 迁出（阶段 1：命令注册表集中化），行为与文案逐字不变。
 * 每条都对照过 packages/plugins/features/* 的实现与 QQ 客户端接口
 * （packages/clients/qq-client/src/interface.ts）：命令最终必须调用
 * 「带 group_id」的群接口，或依赖群内角色/群名片这类只在群里存在的概念，
 * 因此 QQ 好友会话里没有对应能力。
 *
 * 已移出集合（好友可用的说明）：
 * - poke：QQ 客户端有私聊戳一戳 sendPoke(user_id) / sendFriendPoke(friend_poke)
 * - refresh：可改用好友资料 getFriendInfo / get_stranger_info 刷新会话信息
 * - refresh_all：本身只遍历群绑定（pair.qqChatType !== 'private'），与当前会话是不是好友无关
 * - like：sendLike(user_id) 对好友同样有效（本来就不在集合里）
 */
export const QQ_GROUP_ONLY_PLUGIN_COMMANDS: ReadonlyMap<string, string> = new Map([
  ['ban', '禁言走群成员接口 banUser(set_group_ban)，好友会话没有群成员可禁言'],
  ['mute', 'mute 是 ban 的别名，同样走 banUser(set_group_ban)，好友会话没有群成员可禁言'],
  ['unban', '解禁走群成员接口 unbanUser(set_group_ban 时长归零)，好友会话没有禁言状态可解'],
  ['kick', '踢人走群成员接口 kickUser(set_group_kick)，好友会话没有可移除的群成员'],
  ['card', '群名片是群内昵称，走 setGroupCard(set_group_card)，好友没有群名片这个字段'],
  ['muteall', '全员禁言走 setGroupWholeBan(set_group_whole_ban)，好友会话没有「全员」概念'],
  ['unmuteall', '关闭全员禁言同样走 setGroupWholeBan(set_group_whole_ban)，好友会话没有「全员」概念'],
  ['admin', '群管理员身份走 setGroupAdmin(set_group_admin)，好友没有管理员角色'],
  ['groupname', '改群名走 setGroupName(set_group_name)，好友会话没有群名称'],
  ['title', '群头衔走 setGroupSpecialTitle(set_group_special_title)，好友没有群头衔'],
  ['nick', '群名片是群内昵称，走 getGroupMemberInfo/setGroupCard(set_group_card)，好友没有群名片'],
  ['honor', '群荣誉榜走 getGroupHonorInfo(get_group_honor_info)，好友会话没有荣誉榜单'],
])

/**
 * 生成「好友绑定下该命令不可用」的具体文案；命令不在群专用集合内时返回 null。
 * 文案必须带上命令名与真实原因，避免笼统的「群相关指令不可用」。
 */
export function buildGroupOnlyCommandNotice(commandName: string): string | null {
  const reason = QQ_GROUP_ONLY_PLUGIN_COMMANDS.get(String(commandName).toLowerCase())
  if (!reason)
    return null
  return `❌ /${commandName} 只对 QQ 群生效，当前是好友绑定（${reason}）`
}

/** 判断当前会话是不是非 QQ 群绑定（好友/频道绑定下群专用命令要拦） */
export async function isFriendPairChat(
  forwardMap: ForwardMap,
  msg: UnifiedMessage,
  extractThreadId: (msg: UnifiedMessage) => bigint | undefined,
): Promise<boolean> {
  if (msg.platform !== 'telegram')
    return false

  const threadId = extractThreadId(msg)
  const pair = await findPairByTGWithChatType(forwardMap, msg.chat.id, threadId, true)
  return pair?.qqChatType === 'private' || pair?.qqChatType === 'channel'
}

/** 群专用命令门禁需要的宿主能力（回复、取话题、配对查询） */
export interface GroupOnlyCommandGateDeps {
  extractThreadId: (msg: UnifiedMessage) => bigint | undefined
  replyTG: (chatId: string | number, text: string, threadId?: bigint | number) => Promise<unknown>
  isFriendPair: (msg: UnifiedMessage) => Promise<boolean>
  onBlocked?: (commandName: string) => void
}

/**
 * 好友绑定下拦截「只对群有意义」的插件命令，并给出带命令名与真实原因的提示。
 * 返回 true 表示已拦截并已回复，调用方应直接返回。
 */
export function createGroupOnlyCommandGate(deps: GroupOnlyCommandGateDeps) {
  return async function blockGroupOnlyCommand(commandName: string, msg: UnifiedMessage): Promise<boolean> {
    const notice = buildGroupOnlyCommandNotice(commandName)
    if (!notice)
      return false
    if (!await deps.isFriendPair(msg))
      return false

    const threadId = deps.extractThreadId(msg)
    await deps.replyTG(msg.chat.id, notice, threadId)
    deps.onBlocked?.(commandName)
    return true
  }
}
