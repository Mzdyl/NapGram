import type { ReplyMarkup } from '@mtcute/core'
import type { Chat, Sender } from '@napgram/message-kit'

/**
 * QQ 目标选择器（/addgroup 选群、/addfriend 选好友共用的按钮分页机制）。
 *
 * 历史：这个文件最初只为 /addgroup 写死「群」语义；/addfriend 需要同一套
 * 按钮选择后，把「群」相关的措辞/前缀/建绑定类型抽成 `chatType` 参数，
 * 群、好友两条链路共用同一份 nonce/TTL/分页/幂等实现，不再各写一套。
 *
 * 设计要点：
 * - 回调数据只放「动作 + 群号/QQ 号 + 页码 + 一次性 nonce」，不放任何敏感信息；
 * - nonce 只在本进程内有效、有 TTL、有容量上限，用来把「按钮」和「当时拉到的那份列表」绑起来；
 * - 目标 id 必须出现在该 nonce 对应的会话列表里才允许建群/绑定，防止伪造回调数据凭空建群。
 */

/** 候选目标类型：群走 group（建群 + 绑群），好友走 private（建群 + 绑好友） */
export type AddTargetChatType = 'group' | 'private'

/** 每页候选数（Q2TG 同款 12 个/页） */
export const ADD_TARGET_PAGE_SIZE = 12

/** 群选择器每页群数量（保留旧名字，=/addgroup 链路用） */
export const ADD_GROUP_PAGE_SIZE = ADD_TARGET_PAGE_SIZE

/** 选择会话有效期：15 分钟 */
export const ADD_GROUP_SESSION_TTL_MS = 15 * 60 * 1000

/** 同时保留的选择会话上限，超出按最旧淘汰 */
export const ADD_GROUP_MAX_SESSIONS = 200

/** 按钮文案里名字的最大长度 */
const ADD_TARGET_NAME_MAX = 32

/** 群按钮的回调前缀（/addgroup） */
export const ADD_GROUP_CALLBACK_PREFIX = 'addgrp'

/** 好友按钮的回调前缀（/addfriend） */
export const ADD_FRIEND_CALLBACK_PREFIX = 'addfrn'

const CALLBACK_PREFIX_BY_CHAT_TYPE: Record<AddTargetChatType, string> = {
  group: ADD_GROUP_CALLBACK_PREFIX,
  private: ADD_FRIEND_CALLBACK_PREFIX,
}

const CHAT_TYPE_BY_CALLBACK_PREFIX: Record<string, AddTargetChatType> = {
  [ADD_GROUP_CALLBACK_PREFIX]: 'group',
  [ADD_FRIEND_CALLBACK_PREFIX]: 'private',
}

export type AddTargetCallbackAction = 'select' | 'page'

export interface AddTargetCallbackPayload {
  /** 这条回调属于哪条链路（群 / 好友），用于把 addgrp 与 addfrn 分开解析 */
  chatType: AddTargetChatType
  action: AddTargetCallbackAction
  /** select: qqGroupId/qqUserId；page: 页码（0 基） */
  value: string
  nonce: string
}

/** /addgroup 的旧名字（= AddTargetCallbackPayload，一定来自 addgrp 前缀） */
export type AddGroupCallbackAction = AddTargetCallbackAction
export interface AddGroupCallbackPayload {
  action: AddGroupCallbackAction
  value: string
  nonce: string
}

export interface AddTargetPickerButton {
  text: string
  /** 回调数据（UTF-8 后必须 ≤64 字节） */
  data: string
}

export interface AddTargetOption {
  id: string
  name?: string
}

export interface AddTargetPickerSession {
  nonce: string
  /** 当时拉到的候选快照（群或好友） */
  options: AddTargetOption[]
  createdAt: number
  expiresAt: number
}

export interface AddTargetPickerPage {
  text: string
  /** 完整的键盘行（含翻页行） */
  buttons: AddTargetPickerButton[][]
  /** 仅候选按钮，便于断言「≤ pageSize」 */
  targetButtons: AddTargetPickerButton[]
  /** 旧名字，与 targetButtons 同一份数组 */
  groupButtons: AddTargetPickerButton[]
  page: number
  totalPages: number
}

export function callbackPrefixFor(chatType: AddTargetChatType): string {
  return CALLBACK_PREFIX_BY_CHAT_TYPE[chatType]
}

/** 回调数据：`addgrp|addfrn:g:<qqId>:<nonce>` */
export function buildTargetSelectCallbackData(chatType: AddTargetChatType, qqId: string | number, nonce: string): string {
  return `${callbackPrefixFor(chatType)}:g:${String(qqId)}:${nonce}`
}

/** 回调数据：`addgrp|addfrn:p:<page>:<nonce>` */
export function buildTargetPageCallbackData(chatType: AddTargetChatType, page: number, nonce: string): string {
  return `${callbackPrefixFor(chatType)}:p:${page}:${nonce}`
}

/** 群链路旧名字：`addgrp:g:<qqGroupId>:<nonce>` */
export function buildSelectCallbackData(qqGroupId: string | number, nonce: string): string {
  return buildTargetSelectCallbackData('group', qqGroupId, nonce)
}

/** 群链路旧名字：`addgrp:p:<page>:<nonce>` */
export function buildPageCallbackData(page: number, nonce: string): string {
  return buildTargetPageCallbackData('group', page, nonce)
}

/**
 * 解析任意一条选择器回调数据（群 / 好友都认）。
 * 非本机制的数据返回 null，调用方据此放手。
 */
export function parseAddTargetCallbackData(data: string | null | undefined): AddTargetCallbackPayload | null {
  if (typeof data !== 'string' || !data)
    return null

  const parts = data.split(':')
  if (parts.length !== 4)
    return null

  const [prefix, kind, value, nonce] = parts
  const chatType = CHAT_TYPE_BY_CALLBACK_PREFIX[prefix]
  if (!chatType || !value || !nonce)
    return null
  if (kind === 'g')
    return { chatType, action: 'select', value, nonce }
  if (kind === 'p') {
    if (!/^\d+$/.test(value))
      return null
    return { chatType, action: 'page', value, nonce }
  }
  return null
}

/** 群链路旧名字：只认 `addgrp:` 前缀，其它一律当外部数据 */
export function parseAddGroupCallbackData(data: string | null | undefined): AddGroupCallbackPayload | null {
  const payload = parseAddTargetCallbackData(data)
  if (!payload || payload.chatType !== 'group')
    return null
  return { action: payload.action, value: payload.value, nonce: payload.nonce }
}

function truncateName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length <= ADD_TARGET_NAME_MAX)
    return trimmed
  return `${trimmed.slice(0, ADD_TARGET_NAME_MAX - 1)}…`
}

/** 从 nonce 中解析可选的 `instanceId_` 前缀；无前缀时返回 undefined */
export function parseNonceInstanceId(nonce: string): number | undefined {
  const match = nonce.match(/^(-?\d+)_/)
  if (!match)
    return undefined
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

/**
 * 会话存储：nonce → 当时拉到的候选快照。
 * 只放内存，进程重启后旧按钮自然失效（用户重新发命令即可）。
 */
export class AddTargetPickerSessionStore {
  private readonly sessions = new Map<string, AddTargetPickerSession>()

  constructor(
    private readonly ttlMs: number = ADD_GROUP_SESSION_TTL_MS,
    private readonly maxSessions: number = ADD_GROUP_MAX_SESSIONS,
    private readonly now: () => number = () => Date.now(),
    private readonly instanceId?: number,
  ) {}

  create(options: AddTargetOption[], nonce?: string): AddTargetPickerSession {
    this.prune()
    const createdAt = this.now()
    const session: AddTargetPickerSession = {
      nonce: nonce ?? createNonce(this.instanceId),
      options: options.map(option => ({ id: String(option.id), name: option.name })),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
    }
    this.sessions.set(session.nonce, session)
    return session
  }

  get(nonce: string): AddTargetPickerSession | undefined {
    const session = this.sessions.get(nonce)
    if (!session)
      return undefined
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(nonce)
      return undefined
    }
    return session
  }

  prune(): void {
    const now = this.now()
    for (const [nonce, session] of this.sessions) {
      if (session.expiresAt <= now)
        this.sessions.delete(nonce)
    }
    // Map 保持插入顺序：超限时删最早创建的
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next()
      if (oldest.done)
        break
      this.sessions.delete(oldest.value)
    }
  }

  get size(): number {
    return this.sessions.size
  }
}

/** 旧名字（/addgroup 链路与既有测试用） */
export const AddGroupPickerSessionStore = AddTargetPickerSessionStore
export type AddGroupPickerSessionStore = AddTargetPickerSessionStore

function createNonce(instanceId?: number): string {
  const bytes = new Uint8Array(6)
  const webCrypto = (globalThis as any)?.crypto
  if (webCrypto?.getRandomValues) {
    webCrypto.getRandomValues(bytes)
  }
  else {
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Math.floor(Math.random() * 256)
  }
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return instanceId !== undefined ? `${instanceId}_${hex}` : hex
}

/** 两条链路各自的中文措辞：命令名、手动兜底占位符、空列表提示、已绑定说明 */
export interface AddTargetPickerCopy {
  noun: string
  command: string
  idPlaceholder: string
  emptyHint: string
  boundNote: string
  staleNote: string
}

export function targetPickerCopy(chatType: AddTargetChatType): AddTargetPickerCopy {
  if (chatType === 'private') {
    return {
      noun: '好友',
      command: 'addfriend',
      idPlaceholder: 'qq_user_id',
      emptyHint: '❌ 没拿到可选的 QQ 好友：当前实例的 QQ 号好友列表为空，或 QQ 客户端未就绪。\n'
        + '可以直接用 /addfriend <qq_user_id> 手动指定 QQ 号。',
      boundNote: '带 ✅ 的是已绑定的好友，重复点击不会重复建群',
      staleNote: '带 ⚠️ 的是 TG 群已被删除/失效的好友绑定，点一下会重新建群并改绑到原配对',
    }
  }
  return {
    noun: '群',
    command: 'addgroup',
    idPlaceholder: 'qq_group_id',
    emptyHint: '❌ 没拿到可选的 QQ 群：当前实例的 QQ 号还没有加入任何群，或 QQ 客户端未就绪。\n'
      + '可以直接用 /addgroup <qq_group_id> 手动指定群号。',
    boundNote: '带 ✅ 的是已绑定的群，重复点击不会重复建群',
    staleNote: '带 ⚠️ 的是 TG 群已被删除/失效的群绑定，点一下会重新建群并改绑到原配对',
  }
}

/**
 * 渲染一页候选列表。
 *
 * @param boundIds 已绑定的 QQ 号/群号，按钮上打 ✅ 标记（仍可点，靠幂等兜住重复点击）
 * @param staleIds 配对仍在但已失效（PAIR_INACTIVE，TG 群被删）的目标，打 ⚠️ 且**不算已绑定**：
 *   点了会重新建群并把原配对的 tgChatId 改过去、清掉失效位
 */
export function renderAddTargetPickerPage(params: {
  chatType: AddTargetChatType
  session: AddTargetPickerSession
  page?: number
  pageSize?: number
  boundIds?: Set<string>
  staleIds?: Set<string>
}): AddTargetPickerPage {
  const { chatType, session } = params
  const copy = targetPickerCopy(chatType)
  const pageSize = params.pageSize ?? ADD_TARGET_PAGE_SIZE
  const options = session.options
  const totalPages = Math.max(1, Math.ceil(options.length / pageSize))
  const page = Math.min(Math.max(0, Math.trunc(params.page ?? 0)), totalPages - 1)
  const slice = options.slice(page * pageSize, page * pageSize + pageSize)
  const boundIds = params.boundIds ?? new Set<string>()
  const staleIds = params.staleIds ?? new Set<string>()

  const targetButtons: AddTargetPickerButton[] = slice.map((option) => {
    const name = option.name?.trim() ? truncateName(option.name) : option.id
    // 失效配对既不是 ✅ 也不是空白：⚠️ 明确告诉用户「这条绑定已经废了，点一下能救」
    const marker = boundIds.has(option.id) ? '✅ ' : staleIds.has(option.id) ? '⚠️ ' : ''
    return {
      text: `${marker}${name} (${option.id})`,
      data: buildTargetSelectCallbackData(chatType, option.id, session.nonce),
    }
  })

  const navRow: AddTargetPickerButton[] = []
  if (page > 0) {
    navRow.push({ text: '« 上一页', data: buildTargetPageCallbackData(chatType, page - 1, session.nonce) })
  }
  if (page < totalPages - 1) {
    navRow.push({ text: '下一页 »', data: buildTargetPageCallbackData(chatType, page + 1, session.nonce) })
  }

  const lines = [
    `选择一个要绑定的 QQ ${copy.noun}（共 ${options.length} 个，第 ${page + 1}/${totalPages} 页）`,
    `点下面的按钮直接建群并绑定；也可以直接发送 /${copy.command} <${copy.idPlaceholder}>`,
  ]
  if (boundIds.size > 0)
    lines.push(copy.boundNote)
  if (staleIds.size > 0)
    lines.push(copy.staleNote)

  const buttons = targetButtons.map(button => [button])
  if (navRow.length)
    buttons.push(navRow)

  return {
    text: lines.join('\n'),
    buttons,
    targetButtons,
    groupButtons: targetButtons,
    page,
    totalPages,
  }
}

/** 群链路旧名字：固定 group 语义渲染 */
export function renderAddGroupPickerPage(params: {
  session: AddTargetPickerSession
  page?: number
  pageSize?: number
  boundIds?: Set<string>
}): AddTargetPickerPage {
  return renderAddTargetPickerPage({ ...params, chatType: 'group' })
}

/** 把选择器按钮转成 mtcute 的 inline keyboard（callback 按钮的 data 是字节） */
export function toInlineKeyboardMarkup(buttons: AddTargetPickerButton[][]): ReplyMarkup {
  return {
    type: 'inline',
    buttons: buttons.map(row => row.map(button => ({
      type: 'callback' as const,
      text: button.text,
      data: new TextEncoder().encode(button.data),
    }))),
  }
}

/** 清空键盘（编辑消息时用来移除按钮） */
export function emptyInlineKeyboardMarkup(): ReplyMarkup {
  return { type: 'inline', buttons: [] }
}

/**
 * `getFriendList()` / `getGroupList()` 的返回结构 → 选择器选项。
 * 两种结构都只有 `{ id, name? }` 有用，按 id 去重并过滤空 id。
 */
export function toAddTargetOptions(items: Array<AddTargetOption | Chat | Sender> | undefined | null): AddTargetOption[] {
  if (!Array.isArray(items))
    return []

  const options: AddTargetOption[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || item.id === undefined || item.id === null)
      continue
    const id = String(item.id)
    if (!id || seen.has(id))
      continue
    seen.add(id)
    options.push({ id, name: item.name })
  }
  return options
}

/** 群链路旧名字：`getGroupList()` 结果 → 群选项 */
export function toAddGroupOptions(groups: Chat[] | undefined | null): AddTargetOption[] {
  return toAddTargetOptions(groups)
}

/** 好友链路：`getFriendList()` 结果 → 好友选项 */
export function toAddFriendOptions(friends: Sender[] | undefined | null): AddTargetOption[] {
  return toAddTargetOptions(friends)
}
