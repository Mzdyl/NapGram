import type { CommandPermission } from '../types.js'
import type { QqChatType } from '../utils/ForwardPairChatType.js'

/**
 * 命令表（唯一数据源）。
 *
 * 阶段 1 的目标：把「命令定义」从 CommandsFeature 里搬出来，集中成一份数据。
 * CommandsFeature 只负责遍历这张表、把 binding 解析成 handler 再注册进 CommandRegistry，
 * 命令的名字 / 别名 / 描述 / usage / 权限等级必须与拆分前逐字一致（有测试兜底）。
 *
 * 约定：
 * - 这里只放「数据」，不放任何行为；handler 本体仍然在 handlers/* 里。
 * - binding 描述「这条命令交给谁处理」，由 CommandHandlerBinder 解析成真正的 handler。
 */

/** 转发控制命令的动作，与 ForwardControlCommandHandler.execute 的第三个参数一一对应 */
export type ForwardControlAction =
  | 'forwardoff'
  | 'forwardon'
  | 'disable_qq_forward'
  | 'enable_qq_forward'
  | 'disable_tg_forward'
  | 'enable_tg_forward'

/** 撤回命令模式：默认双向，支持仅 TG（rmt）或仅 QQ（rmq） */
export type RecallMode = 'both' | 'tg' | 'qq'

/** 命令 → handler 的绑定方式（行为留在 CommandsFeature / handlers） */
export type CommandBinding =
  | { readonly kind: 'workmode' }
  | { readonly kind: 'cmdpolicy' }
  | { readonly kind: 'help' }
  | { readonly kind: 'status' }
  | { readonly kind: 'info' }
  | { readonly kind: 'unbind' }
  | { readonly kind: 'recall', readonly mode?: RecallMode }
  /** chatType 省略时沿用 BindCommandHandler.execute 的默认值（group） */
  | { readonly kind: 'bind', readonly chatType?: QqChatType }
  | { readonly kind: 'addQQTarget', readonly chatType: QqChatType }
  | { readonly kind: 'forwardControl', readonly action: ForwardControlAction }
  /**
   * `/mode` 的执行体在 core-forward（`ForwardFeature.modeCommandHandler`）里：
   * 命令定义进表，行为留在原处，handler 由 CommandsFeature **调用时**解析。
   */
  | { readonly kind: 'mode' }
  | { readonly kind: 'qqlogin' }
  | { readonly kind: 'files' }
  | { readonly kind: 'search' }

/** 内置命令定义 */
export interface BuiltinCommandDefinition {
  readonly name: string
  readonly aliases?: readonly string[]
  readonly description: string
  readonly usage?: string
  readonly permission: CommandPermission
  /** 向后兼容：adminOnly 自动映射为 level: 1 (ADMIN) */
  readonly adminOnly?: boolean
  readonly binding: CommandBinding
}

/**
 * 内置命令表：顺序与拆分前 registerDefaultCommands 的注册顺序一致
 * （HelpCommandHandler 直接按注册顺序输出，顺序变了帮助内容就会变）。
 */
export const BUILTIN_COMMAND_DEFINITIONS: readonly BuiltinCommandDefinition[] = [
  {
    name: 'start',
    aliases: ['开始'],
    description: '设置或查看工作模式',
    usage: '/start <group|personal|public>',
    permission: { level: 3 },
    binding: { kind: 'workmode' },
  },
  {
    name: 'workmode',
    aliases: ['工作模式'],
    description: '设置或查看工作模式',
    usage: '/workmode <group|personal|public>',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'workmode' },
  },
  {
    name: 'help',
    aliases: ['h', '帮助'],
    description: '显示帮助信息',
    permission: { level: 3 },
    binding: { kind: 'help' },
  },
  {
    name: 'status',
    aliases: ['状态'],
    description: '显示机器人状态',
    permission: { level: 3 },
    binding: { kind: 'status' },
  },
  {
    name: 'bind',
    aliases: ['绑定'],
    description: '绑定指定 QQ 群到当前 TG 聊天',
    usage: '/bind <qq_group_id> [thread_id]',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'bind' },
  },
  {
    name: 'bindgroup',
    aliases: ['绑定群'],
    description: '绑定指定 QQ 群到当前 TG 聊天',
    usage: '/bindgroup <qq_group_id> [thread_id]',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'bind', chatType: 'group' },
  },
  {
    name: 'bindfriend',
    aliases: ['绑定好友'],
    description: '绑定指定 QQ 好友到当前 TG 聊天',
    usage: '/bindfriend <qq_user_id> [thread_id]',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'bind', chatType: 'private' },
  },
  {
    name: 'addfriend',
    aliases: ['添加好友'],
    description: '为 QQ 好友创建 Telegram 群并绑定（不带 QQ 号时列出可选好友）',
    usage: '/addfriend [qq_user_id]',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'addQQTarget', chatType: 'private' },
  },
  {
    name: 'addgroup',
    aliases: ['添加群'],
    description: '为 QQ 群创建 Telegram 群并绑定（不带群号时列出可选群）',
    usage: '/addgroup [qq_group_id]',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'addQQTarget', chatType: 'group' },
  },
  {
    name: 'unbind',
    aliases: ['解绑'],
    description: '解除当前 TG 聊天的绑定',
    usage: '/unbind [group|friend] [qq_id]',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'unbind' },
  },
  {
    name: 'rm',
    aliases: ['撤回', 'recall'],
    description: '撤回消息',
    usage: '/rm [count]',
    permission: { level: 2 },
    binding: { kind: 'recall' },
  },
  {
    name: 'rmt',
    description: '仅撤回 Telegram 消息',
    usage: '/rmt [count]',
    permission: { level: 2 },
    binding: { kind: 'recall', mode: 'tg' },
  },
  {
    name: 'rmq',
    description: '仅撤回 QQ 消息',
    usage: '/rmq [count]',
    permission: { level: 2 },
    binding: { kind: 'recall', mode: 'qq' },
  },
  {
    name: 'forwardoff',
    description: '暂停双向转发',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'forwardControl', action: 'forwardoff' },
  },
  {
    name: 'forwardon',
    description: '恢复双向转发',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'forwardControl', action: 'forwardon' },
  },
  {
    name: 'disable_qq_forward',
    description: '停止 QQ → TG 的转发',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'forwardControl', action: 'disable_qq_forward' },
  },
  {
    name: 'enable_qq_forward',
    description: '恢复 QQ → TG 的转发',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'forwardControl', action: 'enable_qq_forward' },
  },
  {
    name: 'disable_tg_forward',
    description: '停止 TG → QQ 的转发',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'forwardControl', action: 'disable_tg_forward' },
  },
  {
    name: 'enable_tg_forward',
    description: '恢复 TG → QQ 的转发',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'forwardControl', action: 'enable_tg_forward' },
  },
  {
    name: 'info',
    aliases: ['信息'],
    description: '查看本群或选定消息的详情',
    permission: { level: 2 },
    adminOnly: true,
    binding: { kind: 'info' },
  },
  {
    // 门禁早就实装（COMMAND_POLICY_ALWAYS_ALLOWED 里已给恢复通道留位），但命令本身一直没注册，
    // 属于「有闸门没把手」。按实例管理员开放：只有管理员能改本会话策略。
    name: 'cmdpolicy',
    description: '设置本会话的命令触发策略（slash / mention / off）',
    usage: '/cmdpolicy <slash|mention|off>',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'cmdpolicy' },
  },
  {
    // 以前由 ForwardFeature 在自己的构造函数里内联 registerCommand：core-forward 与
    // core-commands 由事件总线**并发** attach，forward 先到时 `instance.commandsFeature`
    // 还是 undefined → 这条命令永远不会注册，`setMyCommands` 也漏它。定义搬进命令表后
    // 「注册」与「谁先 attach」解耦，执行体仍由 ForwardFeature 提供（见 binding: 'mode'）。
    name: 'mode',
    aliases: ['模式'],
    description: '控制昵称显示和转发开关 (QQ->TG/TG->QQ)',
    usage: '/mode <nickname|forward> <00|01|10|11>',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'mode' },
  },
  {
    name: 'qqlogin',
    aliases: ['扫码登录'],
    description: '查看 QQ 登录状态或获取扫码登录二维码',
    usage: '/qqlogin [WebUI_Token|refresh|force]',
    permission: { level: 1 },
    adminOnly: true,
    binding: { kind: 'qqlogin' },
  },
  {
    name: 'files',
    aliases: ['群文件'],
    description: '浏览并下载当前绑定 QQ 群的群文件',
    usage: '/files',
    permission: { level: 3 },
    binding: { kind: 'files' },
  },
  {
    name: 'search',
    aliases: ['搜索'],
    description: '搜索已转发的历史消息',
    usage: '/search <关键词> [页码]',
    permission: { level: 3 },
    binding: { kind: 'search' },
  },
]

/** 命令名列表（不含别名），顺序同注册顺序 */
export function listCommandNames(): string[] {
  return BUILTIN_COMMAND_DEFINITIONS.map(definition => definition.name)
}

/** 全部别名（扁平列表，不含命令名） */
export function listCommandAliases(): string[] {
  return BUILTIN_COMMAND_DEFINITIONS.flatMap(definition => (definition.aliases ? [...definition.aliases] : []))
}

/** 按名字取定义（含别名解析），未找到返回 undefined */
export function findCommandDefinition(name: string): BuiltinCommandDefinition | undefined {
  const normalized = String(name).toLowerCase()
  return BUILTIN_COMMAND_DEFINITIONS.find((definition) => {
    if (definition.name.toLowerCase() === normalized)
      return true
    return (definition.aliases ?? []).some(alias => alias.toLowerCase() === normalized)
  })
}

/** 命令表规模统计：注册后 registry 的 key 数 = commands + aliases */
export function getCommandCatalogStats(): { commands: number, aliases: number, registryKeys: number } {
  const commands = BUILTIN_COMMAND_DEFINITIONS.length
  const aliases = listCommandAliases().length
  return { commands, aliases, registryKeys: commands + aliases }
}
