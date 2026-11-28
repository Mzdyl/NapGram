import type { UnifiedMessage } from '@napgram/message-kit'
import type { Instance } from '../../../runtime-types.js'
import type { WorkMode } from '../../../work-mode-gate.js'
import { buildWorkModePrompt, hasConfiguredWorkMode, parseWorkMode, WORK_MODE_LABELS } from '../../../work-mode-gate.js'

/**
 * 工作模式（/start、/workmode）相关命令。
 *
 * 从 CommandsFeature 抽出的原因：这三件事是一组 —— 读当前模式、提示未设置、写入并热切换，
 * 全部围绕 instance.workMode，和命令分发无关。
 *
 * 行为约束（拆分前后必须逐字一致）：
 * - 无参数 → 回复工作模式提示（buildWorkModePrompt 原文）
 * - 非管理员 → 「您没有权限设置工作模式」
 * - 成功 → 「工作模式已设置为 X。\n现在可以继续使用绑定、转发和其他功能。」
 * - 未设置模式且不是 workmode 命令 → 拦在 handler 之前并回复同一份提示
 *
 * 依赖按「调用时读取」提供：测试会整体替换 instance / permissionChecker，
 * 也会 spyOn CommandsFeature 上的 reply 包装。
 */
export interface WorkModeCommandDeps {
  getInstance: () => Instance
  isAdmin: (userId: string) => boolean
  reply: (msg: UnifiedMessage, text: string) => Promise<void>
}

export class WorkModeCommands {
  constructor(private readonly deps: WorkModeCommandDeps) {}

  isConfigured(): boolean {
    return hasConfiguredWorkMode(this.deps.getInstance())
  }

  resolveMode(value: string | undefined): WorkMode | undefined {
    return parseWorkMode(value)
  }

  prompt(): string {
    return buildWorkModePrompt(this.deps.getInstance())
  }

  async handle(msg: UnifiedMessage, args: string[]): Promise<void> {
    const mode = this.resolveMode(args[0])
    if (!mode) {
      await this.deps.reply(msg, this.prompt())
      return
    }

    const userId = msg.platform === 'telegram'
      ? `tg:u:${msg.sender.id}`
      : `qq:u:${msg.sender.id}`
    if (!this.deps.isAdmin(userId)) {
      await this.deps.reply(msg, '您没有权限设置工作模式')
      return
    }

    await this.applyMode(mode)
    await this.deps.reply(
      msg,
      `工作模式已设置为 ${WORK_MODE_LABELS[mode]}。\n现在可以继续使用绑定、转发和其他功能。`,
    )
  }

  /** 优先走 instance.setWorkMode（会连带启停 UserBot），否则直接写字段 */
  async applyMode(mode: WorkMode): Promise<void> {
    const instance = this.deps.getInstance() as any
    const setWorkMode = instance.setWorkMode
    if (typeof setWorkMode === 'function') {
      await setWorkMode.call(instance, mode)
      return
    }

    instance.workMode = mode
    if (mode === 'personal' && typeof instance.startUserBot === 'function') {
      await instance.startUserBot()
    }
    else if (mode !== 'personal' && typeof instance.stopUserBot === 'function') {
      await instance.stopUserBot()
    }
  }
}
