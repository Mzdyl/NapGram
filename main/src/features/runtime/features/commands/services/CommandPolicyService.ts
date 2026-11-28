import type { Message } from '@mtcute/core'
import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap, Instance } from '../../../runtime-types.js'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { findPairByQQWithChatType, findPairByTGWithChatType, qqChatTypeFromMessage } from '../utils/ForwardPairChatType.js'

/**
 * 命令策略（/cmdpolicy）：多机器人群下控制斜线命令何时生效。
 *
 * 从 CommandsFeature 抽出的原因：策略解析（读 pair.commandPolicy → 回落 env）、
 * 自己是否被 @、门禁判定、以及写回 pair，是完整的一条链，和命令分发无关。
 *
 * 行为约束（拆分前后必须逐字一致）：
 * - 优先级 pair.commandPolicy > env.COMMAND_POLICY（默认 slash）
 * - 解析异常只 debug，按 slash 放行（不因策略查询失败锁死命令）
 * - /cmdpolicy 的回执文案与写回成功判定逐字保留
 */

const logger = getLogger('CommandsFeature')

/**
 * 命令策略下始终放行的命令：恢复通道，避免 off/mention 配置误锁后无法自救。
 */
export const COMMAND_POLICY_ALWAYS_ALLOWED = new Set(['start', 'workmode', 'cmdpolicy', 'help'])

/**
 * 命令策略纯判定：返回 true 表示拦截。
 * slash: 全部放行；off: 仅放行恢复通道；mention: 需 @ 到本机器人。
 */
export function evaluateCommandGate(policy: string | null | undefined, commandName: string, isSelfMentioned: boolean): boolean {
  const name = commandName.toLowerCase()
  if (COMMAND_POLICY_ALWAYS_ALLOWED.has(name))
    return false
  if (policy === 'off')
    return true
  if (policy === 'mention')
    return !isSelfMentioned
  return false
}

/** 门禁上下文（TG 侧带 tgMsg/parts，QQ 侧带 msg） */
export interface CommandPolicyGateContext {
  platform: 'qq' | 'tg'
  chatId: string | number
  msg?: UnifiedMessage
  tgMsg?: Message
  parts?: string[]
  threadId?: bigint | number
}

export interface CommandPolicyDeps {
  getInstance: () => Instance
  /** 本机器人 TG 用户名（未登录时可能为 null） */
  getBotUsername: () => string | null | undefined
  getQqUin: () => string
  /** 消息里显式 @ 的 bot 集合（含 entity 解析） */
  extractMentionedBots: (tgMsg: Message, parts: string[]) => Set<string>
  extractThreadId: (msg: UnifiedMessage, args: string[]) => bigint | undefined
  reply: (msg: UnifiedMessage, text: string) => Promise<void>
}

export class CommandPolicyService {
  constructor(private readonly deps: CommandPolicyDeps) {}

  async block(commandName: string, ctx: CommandPolicyGateContext): Promise<boolean> {
    try {
      const policy = await this.resolvePolicy(ctx)
      return evaluateCommandGate(policy, commandName, this.isSelfMentioned(ctx))
    }
    catch (error) {
      logger.debug(`[Commands] command policy check failed, falling back to slash: ${error}`)
      return false
    }
  }

  async resolvePolicy(ctx: {
    platform: 'qq' | 'tg'
    chatId: string | number
    msg?: UnifiedMessage
    threadId?: bigint | number
  }): Promise<string> {
    const fallback = env.COMMAND_POLICY
    const instance = this.deps.getInstance()
    const forwardMap = instance.forwardPairs as ForwardMap | undefined
    if (!forwardMap || typeof (forwardMap as any).findByQQ !== 'function')
      return fallback
    const pair = ctx.platform === 'tg'
      ? await findPairByTGWithChatType(forwardMap, ctx.chatId, ctx.threadId as bigint | undefined, true)
      : await findPairByQQWithChatType(forwardMap, instance.id, ctx.chatId, qqChatTypeFromMessage(ctx.msg!))
    const raw = pair?.commandPolicy
    return raw === 'slash' || raw === 'mention' || raw === 'off' ? raw : fallback
  }

  isSelfMentioned(ctx: { platform: 'qq' | 'tg', msg?: UnifiedMessage, tgMsg?: Message, parts?: string[] }): boolean {
    if (ctx.platform === 'tg') {
      const myUsername = this.deps.getBotUsername()?.toLowerCase()
      if (!myUsername || !ctx.tgMsg)
        return false
      return this.deps.extractMentionedBots(ctx.tgMsg, ctx.parts ?? []).has(myUsername)
    }
    const uin = this.deps.getQqUin()
    if (!uin || !ctx.msg)
      return false
    return (ctx.msg.content || []).some((c: any) => c?.type === 'at' && String(c?.data?.userId ?? '') === uin)
  }

  /**
   * 切换本会话的命令触发策略（admin only）：写入 pair.commandPolicy 并热更新。
   */
  async handleCommand(msg: UnifiedMessage, args: string[]): Promise<void> {
    const value = String(args[0] ?? '').trim().toLowerCase()
    if (value !== 'slash' && value !== 'mention' && value !== 'off') {
      await this.deps.reply(msg, [
        '用法: /cmdpolicy <slash|mention|off>',
        '- slash: 默认，/ 命令即生效',
        '- mention: 仅 @本机器人 时命令生效（多机器人群防误触）',
        '- off: 本会话禁用斜线命令',
      ].join('\n'))
      return
    }

    const instance = this.deps.getInstance()
    const forwardMap = instance.forwardPairs as ForwardMap | undefined
    if (!forwardMap || typeof (forwardMap as any).findByQQ !== 'function') {
      await this.deps.reply(msg, '当前实例没有可用的转发绑定，无法设置会话级命令策略（可用环境变量 COMMAND_POLICY 设全局默认）。')
      return
    }

    let pair: any
    if (msg.platform === 'telegram') {
      const threadId = this.deps.extractThreadId(msg, [])
      pair = await findPairByTGWithChatType(forwardMap, msg.chat.id, threadId, true)
    }
    else {
      pair = await findPairByQQWithChatType(forwardMap, instance.id, msg.chat.id, qqChatTypeFromMessage(msg))
    }
    if (!pair) {
      await this.deps.reply(msg, '未找到本会话对应的转发绑定（请先绑定后再设置）。')
      return
    }

    const updated = await forwardMap.add({
      qqRoomId: String(pair.qqRoomId),
      qqChatType: pair.qqChatType === 'private' ? 'private' : pair.qqChatType === 'channel' ? 'channel' : 'group',
      tgChatId: pair.tgChatId,
      tgThreadId: pair.tgThreadId ? BigInt(pair.tgThreadId) : undefined,
      commandPolicy: value,
    })
    if ((updated as any)?.commandPolicy === value) {
      await this.deps.reply(msg, `✅ 本会话命令策略已设置为 ${value}`)
    }
    else {
      logger.warn(`[Commands] commandPolicy not persisted: expected ${value}, got ${(updated as any)?.commandPolicy}`)
      await this.deps.reply(msg, '⚠️ 策略设置未生效，请重试或检查日志。')
    }
  }
}
