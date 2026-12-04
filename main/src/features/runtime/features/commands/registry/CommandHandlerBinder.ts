import type { UnifiedMessage } from '@napgram/message-kit'
import type { CommandHandler } from '../types.js'
import type { QqChatType } from '../utils/ForwardPairChatType.js'
import type { CommandBinding, ForwardControlAction, RecallMode } from './CommandCatalog.js'

/**
 * binding → handler 的解析目标。
 *
 * CommandsFeature 拥有全部 handler 实例，这里只声明「命令表需要一个怎样的处理入口」，
 * 从而让命令表保持为纯数据。
 */
export interface CommandHandlerTargets {
  workmode: CommandHandler
  cmdpolicy: CommandHandler
  help: CommandHandler
  status: CommandHandler
  info: CommandHandler
  unbind: CommandHandler
  recall: (msg: UnifiedMessage, args: string[], mode?: RecallMode) => Promise<void>
  bind: (msg: UnifiedMessage, args: string[], chatType?: QqChatType) => Promise<void>
  addQQTarget: (msg: UnifiedMessage, args: string[], chatType: QqChatType) => Promise<void>
  forwardControl: (msg: UnifiedMessage, args: string[], action: ForwardControlAction) => Promise<void>
  /**
   * `/mode` 的执行体不在 CommandsFeature 里（属于 core-forward 的 ForwardFeature）。
   * 这里只给出「调用时去解析」的入口，构造期的先后顺序因此不影响命令注册。
   */
  mode: CommandHandler
  qqlogin: CommandHandler
  files: CommandHandler
  search: CommandHandler
}

/**
 * 把一条命令定义的 binding 解析成可直接注册的 handler。
 * 每次调用返回新的闭包，行为与拆分前 registerDefaultCommands 里内联的箭头函数一致。
 */
export function createCommandHandler(binding: CommandBinding, targets: CommandHandlerTargets): CommandHandler {
  switch (binding.kind) {
    case 'workmode':
      return (msg, args) => targets.workmode(msg, args)
    case 'cmdpolicy':
      return (msg, args) => targets.cmdpolicy(msg, args)
    case 'help':
      return (msg, args) => targets.help(msg, args)
    case 'status':
      return (msg, args) => targets.status(msg, args)
    case 'info':
      return (msg, args) => targets.info(msg, args)
    case 'unbind':
      return (msg, args) => targets.unbind(msg, args)
    case 'recall':
      return binding.mode
        ? (msg, args) => targets.recall(msg, args, binding.mode)
        : (msg, args) => targets.recall(msg, args)
    case 'bind':
      return (msg, args) => targets.bind(msg, args, binding.chatType)
    case 'addQQTarget':
      return (msg, args) => targets.addQQTarget(msg, args, binding.chatType)
    case 'forwardControl':
      return (msg, args) => targets.forwardControl(msg, args, binding.action)
    case 'mode':
      return (msg, args) => targets.mode(msg, args)
    case 'qqlogin':
      return (msg, args) => targets.qqlogin(msg, args)
    case 'files':
      return (msg, args) => targets.files(msg, args)
    case 'search':
      return (msg, args) => targets.search(msg, args)
  }
}
