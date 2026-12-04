import type { UnifiedMessage } from '@napgram/message-kit'
import { describe, expect, it, mock } from 'bun:test'
import { createCommandHandler } from '../registry/CommandHandlerBinder'
import type { CommandHandlerTargets } from '../registry/CommandHandlerBinder'
import {
  BUILTIN_COMMAND_DEFINITIONS,
  findCommandDefinition,
  getCommandCatalogStats,
  listCommandAliases,
  listCommandNames,
} from '../registry/CommandCatalog'
import { registerCatalogCommands } from '../registry/CommandRegistrar'
import { CommandRegistry } from '../services/CommandRegistry'

/**
 * 命令表完整性测试（阶段 1 的护栏）。
 *
 * 这张 EXPECTED 表就是拆分前 CommandsFeature.registerDefaultCommands 里那 18 条内置命令的
 * 逐字快照：名字、别名、描述、usage、权限等级、adminOnly 一个字符都不许漂。
 * 任何一次「顺手改文案 / 改权限」都会在这里失败。
 */
const EXPECTED_COMMANDS: Array<{
  name: string
  aliases: string[]
  description: string
  usage?: string
  level: number
  adminOnly: boolean
}> = [
  { name: 'start', aliases: ['开始'], description: '设置或查看工作模式', usage: '/start <group|personal|public>', level: 3, adminOnly: false },
  { name: 'workmode', aliases: ['工作模式'], description: '设置或查看工作模式', usage: '/workmode <group|personal|public>', level: 1, adminOnly: true },
  { name: 'help', aliases: ['h', '帮助'], description: '显示帮助信息', level: 3, adminOnly: false },
  { name: 'status', aliases: ['状态'], description: '显示机器人状态', level: 3, adminOnly: false },
  { name: 'bind', aliases: ['绑定'], description: '绑定指定 QQ 群到当前 TG 聊天', usage: '/bind <qq_group_id> [thread_id]', level: 1, adminOnly: true },
  { name: 'bindgroup', aliases: ['绑定群'], description: '绑定指定 QQ 群到当前 TG 聊天', usage: '/bindgroup <qq_group_id> [thread_id]', level: 1, adminOnly: true },
  { name: 'bindfriend', aliases: ['绑定好友'], description: '绑定指定 QQ 好友到当前 TG 聊天', usage: '/bindfriend <qq_user_id> [thread_id]', level: 1, adminOnly: true },
  { name: 'addfriend', aliases: ['添加好友'], description: '为 QQ 好友创建 Telegram 群并绑定（不带 QQ 号时列出可选好友）', usage: '/addfriend [qq_user_id]', level: 1, adminOnly: true },
  { name: 'addgroup', aliases: ['添加群'], description: '为 QQ 群创建 Telegram 群并绑定（不带群号时列出可选群）', usage: '/addgroup [qq_group_id]', level: 1, adminOnly: true },
  { name: 'unbind', aliases: ['解绑'], description: '解除当前 TG 聊天的绑定', usage: '/unbind [group|friend] [qq_id]', level: 1, adminOnly: true },
  { name: 'rm', aliases: ['撤回', 'recall'], description: '撤回消息', usage: '/rm [count]', level: 2, adminOnly: false },
  { name: 'rmt', aliases: [], description: '仅撤回 Telegram 消息', usage: '/rmt [count]', level: 2, adminOnly: false },
  { name: 'rmq', aliases: [], description: '仅撤回 QQ 消息', usage: '/rmq [count]', level: 2, adminOnly: false },
  { name: 'forwardoff', aliases: [], description: '暂停双向转发', level: 1, adminOnly: true },
  { name: 'forwardon', aliases: [], description: '恢复双向转发', level: 1, adminOnly: true },
  { name: 'disable_qq_forward', aliases: [], description: '停止 QQ → TG 的转发', level: 1, adminOnly: true },
  { name: 'enable_qq_forward', aliases: [], description: '恢复 QQ → TG 的转发', level: 1, adminOnly: true },
  { name: 'disable_tg_forward', aliases: [], description: '停止 TG → QQ 的转发', level: 1, adminOnly: true },
  { name: 'enable_tg_forward', aliases: [], description: '恢复 TG → QQ 的转发', level: 1, adminOnly: true },
  { name: 'info', aliases: ['信息'], description: '查看本群或选定消息的详情', level: 2, adminOnly: true },
  // 阶段 2 新增：门禁早已实装但命令不可达，这里补上注册（权限=实例管理员）
  { name: 'cmdpolicy', aliases: [], description: '设置本会话的命令触发策略（slash / mention / off）', usage: '/cmdpolicy <slash|mention|off>', level: 1, adminOnly: true },
  // 回归修复：`/mode` 原本由 ForwardFeature 内联注册（依赖 commandsFeature 值快照，
  // 并发 attach 时会静默丢失），现在进表，注册与 attach 顺序解耦。
  { name: 'mode', aliases: ['模式'], description: '控制昵称显示和转发开关 (QQ->TG/TG->QQ)', usage: '/mode <nickname|forward> <00|01|10|11>', level: 1, adminOnly: true },
  { name: 'qqlogin', aliases: ['扫码登录'], description: '查看 QQ 登录状态或获取扫码登录二维码', usage: '/qqlogin [WebUI_Token|refresh|force]', level: 1, adminOnly: true },
  { name: 'files', aliases: ['群文件'], description: '浏览并下载当前绑定 QQ 群的群文件', usage: '/files', level: 3, adminOnly: false },
  { name: 'search', aliases: ['搜索'], description: '搜索已转发的历史消息', usage: '/search <关键词> [页码]', level: 3, adminOnly: false },
]

const asMessage = { id: '1', platform: 'telegram', chat: { id: '1', type: 'group' }, sender: { id: '9', name: 'tester' }, content: [], timestamp: 0 } as unknown as UnifiedMessage

function makeTargets() {
  return {
    workmode: mock().mockResolvedValue(undefined),
    cmdpolicy: mock().mockResolvedValue(undefined),
    help: mock().mockResolvedValue(undefined),
    status: mock().mockResolvedValue(undefined),
    info: mock().mockResolvedValue(undefined),
    unbind: mock().mockResolvedValue(undefined),
    recall: mock().mockResolvedValue(undefined),
    bind: mock().mockResolvedValue(undefined),
    addQQTarget: mock().mockResolvedValue(undefined),
    forwardControl: mock().mockResolvedValue(undefined),
    mode: mock().mockResolvedValue(undefined),
    qqlogin: mock().mockResolvedValue(undefined),
    files: mock().mockResolvedValue(undefined),
    search: mock().mockResolvedValue(undefined),
  } satisfies CommandHandlerTargets
}

describe('命令表 CommandCatalog', () => {
  it('① 命令总数 = 25（含 rmt/rmq/qqlogin/files/search，顺序不变）', () => {
    expect(BUILTIN_COMMAND_DEFINITIONS).toHaveLength(25)
    expect(listCommandNames()).toEqual(EXPECTED_COMMANDS.map(command => command.name))
  })

  it('② 别名总数是 18，且每条命令的别名逐字一致', () => {
    expect(listCommandAliases()).toHaveLength(18)
    for (const expected of EXPECTED_COMMANDS) {
      const definition = BUILTIN_COMMAND_DEFINITIONS.find(item => item.name === expected.name)
      expect(definition).toBeDefined()
      expect([...(definition!.aliases ?? [])]).toEqual(expected.aliases)
    }
  })

  it('③ 每条命令都有非空 description 与数字 permission level', () => {
    for (const definition of BUILTIN_COMMAND_DEFINITIONS) {
      expect(typeof definition.description).toBe('string')
      expect(definition.description.length).toBeGreaterThan(0)
      expect(typeof definition.permission.level).toBe('number')
      expect(definition.permission.level).toBeGreaterThanOrEqual(0)
      expect(definition.permission.level).toBeLessThanOrEqual(4)
      // 表里每条都必须能解析出 handler，否则注册时会静默丢命令
      expect(definition.binding).toBeDefined()
    }
  })

  it('描述 / usage / 权限等级 / adminOnly 与拆分前逐字一致', () => {
    const actual = BUILTIN_COMMAND_DEFINITIONS.map(definition => ({
      name: definition.name,
      aliases: definition.aliases ? [...definition.aliases] : [],
      description: definition.description,
      usage: definition.usage,
      level: definition.permission.level,
      adminOnly: definition.adminOnly === true,
    }))
    expect(actual).toEqual(EXPECTED_COMMANDS)
  })

  it('④ 别名不冲突：别名不重复、不撞命令名、大小写不敏感下注册键唯一', () => {
    const aliases = listCommandAliases()
    expect(new Set(aliases).size).toBe(aliases.length)

    const names = listCommandNames().map(name => name.toLowerCase())
    expect(new Set(names).size).toBe(names.length)
    for (const alias of aliases) {
      expect(names).not.toContain(alias.toLowerCase())
    }

    const registryKeys = [...names, ...aliases.map(alias => alias.toLowerCase())]
    expect(new Set(registryKeys).size).toBe(registryKeys.length)
    expect(registryKeys).toHaveLength(43)
  })

  it('统计接口：25 条命令 + 18 个别名 = 43 个注册键', () => {
    expect(getCommandCatalogStats()).toEqual({ commands: 25, aliases: 18, registryKeys: 43 })
  })

  it('findCommandDefinition 能按命令名和别名双向命中', () => {
    expect(findCommandDefinition('rm')?.name).toBe('rm')
    expect(findCommandDefinition('撤回')?.name).toBe('rm')
    expect(findCommandDefinition('RECALL')?.name).toBe('rm')
    expect(findCommandDefinition('扫码登录')?.name).toBe('qqlogin')
    expect(findCommandDefinition('群文件')?.name).toBe('files')
    expect(findCommandDefinition('搜索')?.name).toBe('search')
    expect(findCommandDefinition('不存在')).toBeUndefined()
  })
})

describe('命令表注册 CommandRegistrar', () => {
  it('遍历命令表注册：25 条命令 + 18 个别名 → registry 里 43 个键', () => {
    const registry = new CommandRegistry()
    const registered: string[] = []
    const count = registerCatalogCommands(
      (command) => {
        registered.push(command.name)
        registry.register(command)
      },
      () => mock().mockResolvedValue(undefined),
    )

    expect(count).toBe(25)
    expect(registered).toEqual(EXPECTED_COMMANDS.map(command => command.name))
    expect(registry.getUniqueCommandCount()).toBe(25)
    expect(registry.getAll().size).toBe(43)
  })

  it('别名解析到对应命令，description/usage/permission/adminOnly 原样带过去', () => {
    const registry = new CommandRegistry()
    registerCatalogCommands(command => registry.register(command), () => mock().mockResolvedValue(undefined))

    const byAlias = registry.get('撤回')!
    expect(byAlias.name).toBe('rm')
    expect(byAlias.description).toBe('撤回消息')
    expect(byAlias.usage).toBe('/rm [count]')
    expect(byAlias.permission?.level).toBe(2)

    const addgroup = registry.get('addgroup')!
    expect(addgroup.description).toBe('为 QQ 群创建 Telegram 群并绑定（不带群号时列出可选群）')
    expect(addgroup.adminOnly).toBe(true)
    expect(addgroup.permission?.level).toBe(1)

    // 字符级回环：注册出来的 description 必须与命令表完全一致
    for (const definition of BUILTIN_COMMAND_DEFINITIONS) {
      expect(registry.get(definition.name)!.description).toBe(definition.description)
    }
  })

  it('注册时不共享别名数组（registry 内的 alias 改动不会污染命令表）', () => {
    const registry = new CommandRegistry()
    registerCatalogCommands(command => registry.register(command), () => mock().mockResolvedValue(undefined))
    registry.get('help')!.aliases!.push('污染')
    expect([...(BUILTIN_COMMAND_DEFINITIONS.find(item => item.name === 'help')!.aliases ?? [])]).toEqual(['h', '帮助'])
  })
})

describe('binding → handler 解析 CommandHandlerBinder', () => {
  it('每条命令都解析出可调用 handler，且路由到对应 target', async () => {
    const targets = makeTargets()
    for (const definition of BUILTIN_COMMAND_DEFINITIONS) {
      const handler = createCommandHandler(definition.binding, targets)
      expect(typeof handler).toBe('function')
    }

    await createCommandHandler({ kind: 'help' }, targets)(asMessage, [])
    expect(targets.help).toHaveBeenCalledWith(asMessage, [])

    await createCommandHandler({ kind: 'recall' }, targets)(asMessage, ['2'])
    expect(targets.recall).toHaveBeenCalledWith(asMessage, ['2'])
  })

  it('cmdpolicy 已接线：命令表 → registry → /cmdpolicy 处理器可达', async () => {
    const targets = makeTargets()
    const definition = findCommandDefinition('cmdpolicy')!
    expect(definition.permission.level).toBe(1)
    expect(definition.adminOnly).toBe(true)

    const registry = new CommandRegistry()
    registerCatalogCommands(
      command => registry.register(command),
      binding => createCommandHandler(binding, targets),
    )
    const command = registry.get('cmdpolicy')!
    await command.handler(asMessage, ['mention'])
    expect(targets.cmdpolicy).toHaveBeenCalledWith(asMessage, ['mention'])
  })

  it('bind 透传 chatType（bind 省略时保持 handler 默认分组语义）', async () => {
    const targets = makeTargets()
    await createCommandHandler({ kind: 'bind' }, targets)(asMessage, ['123'])
    expect(targets.bind).toHaveBeenCalledWith(asMessage, ['123'], undefined)

    await createCommandHandler({ kind: 'bind', chatType: 'private' }, targets)(asMessage, ['123'])
    expect(targets.bind).toHaveBeenLastCalledWith(asMessage, ['123'], 'private')
  })

  it('addQQTarget / forwardControl 透传动作参数', async () => {
    const targets = makeTargets()
    await createCommandHandler({ kind: 'addQQTarget', chatType: 'group' }, targets)(asMessage, ['456'])
    expect(targets.addQQTarget).toHaveBeenCalledWith(asMessage, ['456'], 'group')

    await createCommandHandler({ kind: 'forwardControl', action: 'enable_tg_forward' }, targets)(asMessage, [])
    expect(targets.forwardControl).toHaveBeenCalledWith(asMessage, [], 'enable_tg_forward')
  })

  it('forward 控制命令的 6 个动作都能被命令表覆盖到', () => {
    const actions = BUILTIN_COMMAND_DEFINITIONS
      .filter(definition => definition.binding.kind === 'forwardControl')
      .map(definition => (definition.binding as { action: string }).action)
      .sort()
    expect(actions).toEqual([
      'disable_qq_forward',
      'disable_tg_forward',
      'enable_qq_forward',
      'enable_tg_forward',
      'forwardoff',
      'forwardon',
    ])
  })
})
