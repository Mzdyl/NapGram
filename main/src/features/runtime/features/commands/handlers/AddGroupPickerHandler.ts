import type { Chat, UnifiedMessage } from '@napgram/message-kit'
import type { PersonalPairProvisioner } from '../../forward/services/PersonalPairProvisioner.js'
import type { AddTargetChatType, AddTargetOption, AddTargetPickerButton, AddTargetPickerSession } from '../services/AddGroupPicker.js'
import { getLogger } from '../../../capabilities/logging.js'
import {
  ADD_GROUP_MAX_SESSIONS,
  ADD_GROUP_SESSION_TTL_MS,
  ADD_TARGET_PAGE_SIZE,
  AddTargetPickerSessionStore,
  parseAddTargetCallbackData,
  parseNonceInstanceId,
  renderAddTargetPickerPage,
  targetPickerCopy,
  toAddTargetOptions,
} from '../services/AddGroupPicker.js'

const logger = getLogger('AddTargetPickerHandler')

/** 回调查询的最小结构（由 CommandsFeature 从 mtcute CallbackQueryContext 适配而来） */
export interface AddTargetCallbackContext {
  dataStr: string | null
  chatId: number | string | bigint
  messageId: number
  userId: string
  answer: (params?: { text?: string, alert?: boolean }) => Promise<void>
}

/** /addgroup 的旧名字 */
export type AddGroupCallbackContext = AddTargetCallbackContext

/**
 * 群 / 好友两条链路共用的依赖。
 *
 * 「是否已绑定」拆成三份，是因为**失效配对**（TG 群被删，配对带 PAIR_INACTIVE）
 * 在语义上等于没绑定：
 *  - `findBoundPair` 只返回「仍然可用」的配对 → 失效的会继续走建群流程；
 *  - `isBoundLocally` 只给「仍然可用」的配对打 ✅；
 *  - `isStaleLocally` 给失效配对打 ⚠️（仍可点，点了就是重新绑定）。
 */
export interface AddTargetPickerDeps {
  chatType: AddTargetChatType
  /** 所属实例 ID：存在时用于为 nonce 加前缀，避免同 Bot Token 的其他实例误抢回调 */
  instanceId?: number
  /** 判断 TG 用户是否管理员（复用 CommandsFeature 的权限判定） */
  isAdmin: (userId: string) => boolean
  isPersonalMode: () => boolean
  /** 拉当前实例的候选列表（群或好友，已归一化成 {id,name}） */
  listTargets: () => Promise<AddTargetOption[]>
  /** 可用配对查询（异步、落库）：只把「有效」的绑定算绑定 */
  findBoundPair: (qqId: string) => Promise<{ tgChatId: bigint | number } | undefined>
  /** 可用绑定（同步、内存 forwardMap）：用来打 ✅ */
  isBoundLocally?: (qqId: string) => boolean
  /** 已失效绑定（同步、内存 forwardMap）：用来打 ⚠️ */
  isStaleLocally?: (qqId: string) => boolean
  getProvisioner: () => PersonalPairProvisioner | undefined
  /** 发带 inline keyboard 的消息 */
  sendPickerMessage: (
    chatId: number | string | bigint,
    text: string,
    buttons: AddTargetPickerButton[][],
    threadId?: bigint | number,
  ) => Promise<number | undefined>
  /** 普通文本回复（走现有的回复通道，TG/QQ 自动分流） */
  replyText: (msg: UnifiedMessage, text: string) => Promise<void>
  /** 编辑原消息；不传 buttons 时清掉键盘（绑定完成后用），传 buttons 时替换键盘（翻页用） */
  editPickerMessage: (
    chatId: number | string | bigint,
    messageId: number,
    text: string,
    buttons?: AddTargetPickerButton[][],
  ) => Promise<void>
}

/**
 * `/addgroup`（选群）与 `/addfriend`（选好友）共用的按钮选择流程：
 *   命令无参 → 拉列表 → 按钮分页 → 点击 → 建群并绑定 → 编辑原消息
 *   命令带号 → 原有直连流程（在 CommandsFeature 里）
 *
 * 两条链路唯一的差别是 `chatType`：
 *   - `group`   → `ensurePairForQQTarget(qqGroupId, 'group', 群名)`
 *   - `private` → `ensurePairForQQTarget(qqUserId, 'private', 昵称)`
 *
 * 幂等：
 *   1) 每个按钮对应 `nonce + qqId`，同一次点击在处理中被标记 pending，完成后标记 done；
 *   2) 建群前再查一次绑定关系，**仍有效**的绑定直接编辑消息、不再调用 provisioner；
 *   3) PersonalPairProvisioner 自身按 `chatType:qqRoomId` 合并并发请求；
 *   4) 失效配对（PAIR_INACTIVE）不算已绑定：provisioner 会重新建群、把原配对的
 *      tgChatId 改过去并清掉失效位（不新增重复配对）。
 */
export class AddTargetPickerHandler {
  private readonly store: AddTargetPickerSessionStore
  private readonly pending = new Set<string>()
  private readonly completed = new Set<string>()

  constructor(
    private readonly deps: AddTargetPickerDeps,
    store?: AddTargetPickerSessionStore,
  ) {
    this.store = store ?? new AddTargetPickerSessionStore(
      ADD_GROUP_SESSION_TTL_MS,
      ADD_GROUP_MAX_SESSIONS,
      undefined,
      deps.instanceId,
    )
  }

  private get chatType(): AddTargetChatType {
    return this.deps.chatType
  }

  /** 命令无参入口 */
  async start(msg: UnifiedMessage, threadId?: bigint | number): Promise<void> {
    const copy = targetPickerCopy(this.chatType)

    if (!this.deps.isPersonalMode()) {
      await this.deps.replyText(msg, '该命令仅在个人模式下可用')
      return
    }

    let targets: AddTargetOption[] = []
    try {
      targets = await this.deps.listTargets()
    }
    catch (error) {
      logger.warn(error, `/${copy.command}: list failed`)
    }

    if (!targets.length) {
      await this.deps.replyText(msg, copy.emptyHint)
      return
    }

    const session = this.store.create(targets)
    const page = this.renderPageForSession(session, 0)

    const sentId = await this.deps.sendPickerMessage(msg.chat.id, page.text, page.buttons, threadId)
    if (!sentId)
      logger.warn(`/${copy.command}: picker message not sent to ${msg.chat.id}`)
  }

  /**
   * 处理按钮点击。
   * @returns true 表示是我们这条链路的数据（已 answerCallbackQuery），调用方可直接返回
   */
  async handleCallback(ctx: AddTargetCallbackContext): Promise<boolean> {
    const payload = parseAddTargetCallbackData(ctx.dataStr)
    if (!payload || payload.chatType !== this.chatType)
      return false

    if (this.deps.instanceId !== undefined) {
      const nonceInstanceId = parseNonceInstanceId(payload.nonce)
      if (nonceInstanceId !== undefined && nonceInstanceId !== this.deps.instanceId)
        return false
    }

    const copy = targetPickerCopy(this.chatType)

    if (!this.deps.isAdmin(ctx.userId)) {
      await this.safeAnswer(ctx, { text: '❌ 只有管理员能操作', alert: true })
      return true
    }

    const session = this.store.get(payload.nonce)
    if (!session) {
      await this.safeAnswer(ctx, { text: `⌛ 这个选择已经过期，请重新发送 /${copy.command}`, alert: true })
      await this.deps.editPickerMessage(
        ctx.chatId,
        ctx.messageId,
        `⌛ 选择已过期，请重新发送 /${copy.command} 获取最新${copy.noun}列表。`,
      )
      return true
    }

    if (payload.action === 'page') {
      await this.renderPage(ctx, session, Number(payload.value))
      return true
    }

    await this.selectTarget(ctx, session, payload.value)
    return true
  }

  private renderPageForSession(session: AddTargetPickerSession, page: number) {
    return renderAddTargetPickerPage({
      chatType: this.chatType,
      session,
      page,
      boundIds: this.collectIds(session, id => this.deps.isBoundLocally?.(id) === true),
      staleIds: this.collectIds(session, id => this.deps.isStaleLocally?.(id) === true),
    })
  }

  private async renderPage(ctx: AddTargetCallbackContext, session: AddTargetPickerSession, page: number): Promise<void> {
    const rendered = this.renderPageForSession(session, page)
    await this.deps.editPickerMessage(ctx.chatId, ctx.messageId, rendered.text, rendered.buttons)
    await this.safeAnswer(ctx)
  }

  private async selectTarget(ctx: AddTargetCallbackContext, session: AddTargetPickerSession, qqId: string): Promise<void> {
    const copy = targetPickerCopy(this.chatType)
    const target = session.options.find(item => item.id === qqId)
    if (!target) {
      await this.safeAnswer(ctx, { text: `❌ 这个${copy.noun}不在本次列表中，请重新 /${copy.command}`, alert: true })
      return
    }

    const key = `${session.nonce}:${qqId}`

    if (this.completed.has(key)) {
      await this.safeAnswer(ctx, { text: `已经绑定过 ${this.targetLabel(target)} 了` })
      return
    }
    if (this.pending.has(key)) {
      await this.safeAnswer(ctx, { text: '正在创建，请稍候…' })
      return
    }

    this.pending.add(key)
    try {
      // 失效配对（TG 群被删）不算已绑定：findBoundPair 只回「有效」的那一份，
      // 失效的会落到下面的建群流程 → 重新建群 + 改绑原配对。
      const existing = await this.findBoundPair(target.id)
      if (existing) {
        this.completed.add(key)
        await this.deps.editPickerMessage(
          ctx.chatId,
          ctx.messageId,
          `✅ 已绑定 ${this.targetLabel(target)}（TG 群 ${existing.tgChatId}）`,
        )
        await this.safeAnswer(ctx, { text: `这个${copy.noun}本来就是已绑定状态` })
        return
      }

      const stale = this.deps.isStaleLocally?.(target.id) === true
      const provisioner = this.deps.getProvisioner()
      if (!provisioner) {
        await this.safeAnswer(ctx, { text: '❌ 转发表未初始化，无法创建绑定', alert: true })
        return
      }

      const pair = await provisioner.ensurePairForQQTarget(target.id, this.chatType, target.name)
      if (!pair) {
        await this.safeAnswer(ctx, { text: '❌ 建群失败，请查看日志', alert: true })
        await this.deps.editPickerMessage(
          ctx.chatId,
          ctx.messageId,
          `❌ 为 ${this.targetLabel(target)} 创建 Telegram 群失败（检查 UserBot/Bot 是否在线、转发表是否就绪）。\n`
          + `可以重新发送 /${copy.command} 再试一次。`,
        )
        return
      }

      this.completed.add(key)
      const inviteLink = provisioner.consumeInviteLink?.(this.chatType, target.id)
      const headline = stale ? `♻️ 已重新绑定 ${this.targetLabel(target)}` : `✅ 已绑定 ${this.targetLabel(target)}`
      await this.deps.editPickerMessage(
        ctx.chatId,
        ctx.messageId,
        `${headline}\nTG: ${pair.tgChatId}${inviteLink ? `\n邀请链接: ${inviteLink}` : ''}`,
      )
      await this.safeAnswer(ctx, { text: `${stale ? '已重新绑定' : '已绑定'} ${target.name || target.id}` })
    }
    catch (error) {
      logger.warn(error, `/${copy.command}: select failed for ${target.id}`)
      await this.safeAnswer(ctx, { text: '❌ 处理失败，请查看日志', alert: true })
    }
    finally {
      this.pending.delete(key)
    }
  }

  private collectIds(session: AddTargetPickerSession, match: (qqId: string) => boolean): Set<string> {
    const ids = new Set<string>()
    for (const option of session.options) {
      if (match(option.id))
        ids.add(option.id)
    }
    return ids
  }

  private async findBoundPair(qqId: string): Promise<{ tgChatId: bigint | number } | undefined> {
    try {
      return await this.deps.findBoundPair(qqId)
    }
    catch (error) {
      logger.debug(error, `/${targetPickerCopy(this.chatType).command}: findBoundPair failed for ${qqId}`)
      return undefined
    }
  }

  private targetLabel(target: { id: string, name?: string }): string {
    return target.name?.trim() ? `${target.name}（${target.id}）` : target.id
  }

  private async safeAnswer(ctx: AddTargetCallbackContext, params?: { text?: string, alert?: boolean }): Promise<void> {
    try {
      await ctx.answer(params)
    }
    catch (error) {
      logger.debug(error, 'answerCallbackQuery failed')
    }
  }
}

/**
 * /addgroup 的群列表选择器：把「群」语义固定下来，其余全部复用上面的通用实现。
 * 保留这个类是为了不动 /addgroup 的调用点与既有测试。
 */
export interface AddGroupPickerDeps {
  instanceId?: number
  isAdmin: (userId: string) => boolean
  isPersonalMode: () => boolean
  /** 拉当前实例 QQ 号的群列表 */
  listGroups: () => Promise<Chat[]>
  /** 走 group 语义：只把有效绑定算绑定 */
  findBoundPair: (qqGroupId: string) => Promise<{ tgChatId: bigint | number } | undefined>
  isBoundLocally?: (qqGroupId: string) => boolean
  /** 失效配对（TG 群被删）→ ⚠️ + 点击重新绑定 */
  isStaleLocally?: (qqGroupId: string) => boolean
  getProvisioner: () => PersonalPairProvisioner | undefined
  sendPickerMessage: AddTargetPickerDeps['sendPickerMessage']
  replyText: AddTargetPickerDeps['replyText']
  editPickerMessage: AddTargetPickerDeps['editPickerMessage']
}

export class AddGroupPickerHandler extends AddTargetPickerHandler {
  constructor(deps: AddGroupPickerDeps, store?: AddTargetPickerSessionStore) {
    super({
      ...deps,
      chatType: 'group',
      listTargets: async () => toAddTargetOptions(await deps.listGroups()),
    }, store)
  }
}

/** /addfriend 的好友列表选择器：同一套实现，chatType 固定 'private' */
export interface AddFriendPickerDeps {
  instanceId?: number
  isAdmin: (userId: string) => boolean
  isPersonalMode: () => boolean
  /** 拉当前实例 QQ 号的好友列表（`getFriendList()` → Sender[]） */
  listFriends: () => Promise<Array<{ id: string, name?: string }>>
  /** 走 private 语义：只把有效绑定算绑定 */
  findBoundPair: (qqUserId: string) => Promise<{ tgChatId: bigint | number } | undefined>
  isBoundLocally?: (qqUserId: string) => boolean
  /** 失效配对（TG 群被删）→ ⚠️ + 点击重新绑定 */
  isStaleLocally?: (qqUserId: string) => boolean
  getProvisioner: () => PersonalPairProvisioner | undefined
  sendPickerMessage: AddTargetPickerDeps['sendPickerMessage']
  replyText: AddTargetPickerDeps['replyText']
  editPickerMessage: AddTargetPickerDeps['editPickerMessage']
}

export class AddFriendPickerHandler extends AddTargetPickerHandler {
  constructor(deps: AddFriendPickerDeps, store?: AddTargetPickerSessionStore) {
    super({
      ...deps,
      chatType: 'private',
      listTargets: async () => toAddTargetOptions(await deps.listFriends()),
    }, store)
  }
}

/** 供测试/外部断言页大小 */
export const ADD_GROUP_PICKER_PAGE_SIZE = ADD_TARGET_PAGE_SIZE
