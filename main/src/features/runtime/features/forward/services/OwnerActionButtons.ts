import type { AddTargetPickerButton } from '../../commands/services/AddGroupPicker.js'
import { emptyInlineKeyboardMarkup, toInlineKeyboardMarkup } from '../../commands/services/AddGroupPicker.js'

/**
 * owner 通知（新好友 / 新群 / 好友申请 / 入群邀请）上按钮的统一实现。
 *
 * 为什么复用 `/addgroup` `/addfriend` 那一套，而不是另起一套：
 *  - 键盘构造直接用 `AddGroupPicker.toInlineKeyboardMarkup()`，按钮外观、callback 按钮
 *    的 `data` 编码方式（UTF-8 字节）与选择器**完全一致**，不会出现「选择器能点、
 *    通知点不动」这种两套实现分叉；
 *  - callback data 同样只放「动作 + 一次性 nonce」，真实请求参数（`flag` / 群号 /
 *    QQ 号）留在进程内的 session 表里，因此不受 Telegram callback data 64 字节限制，
 *    也不用把 `flag` 这种长串塞进按钮。
 *
 * 与选择器唯一的差别：这里的 nonce 有效期按「人肉审批」的节奏给到 24h（好友申请可能
 * 隔天才看），且 session 里额外保存了原通知正文，处理完直接在原文后面追加结果行。
 */

/** 回调前缀（与 `addgrp` / `addfrn` 区分开，互不抢数据） */
export const OWNER_ACTION_CALLBACK_PREFIX = 'qqown'

/** session 有效期：24h（申请类消息可能隔天才处理） */
export const OWNER_ACTION_TTL_MS = 24 * 60 * 60 * 1000

/** 同时保留的 session 上限，超出按最旧淘汰 */
export const OWNER_ACTION_MAX_SESSIONS = 200

/** 按钮动作 */
export type OwnerActionName = 'bind' | 'ignore' | 'approve' | 'reject'

export interface OwnerActionButtonSpec {
  action: OwnerActionName
  text: string
}

const OWNER_ACTION_NAMES: readonly OwnerActionName[] = ['bind', 'ignore', 'approve', 'reject']

/** 通知对应的 QQ 侧对象 */
export type OwnerActionSubject =
  | { kind: 'friend', qqUserId: string, name?: string }
  | { kind: 'group', qqGroupId: string, name?: string }
  | { kind: 'friendRequest', qqUserId: string, name?: string, flag: string, comment?: string }
  | {
    kind: 'groupRequest'
    qqGroupId: string
    qqUserId: string
    name?: string
    groupName?: string
    flag: string
    subType: 'add' | 'invite'
    comment?: string
  }

export interface OwnerActionSession {
  nonce: string
  subject: OwnerActionSubject
  /** 原通知正文：处理完在它后面追加结果行，保留上下文 */
  text: string
  createdAt: number
  expiresAt: number
}

export interface OwnerActionCallbackPayload {
  instanceId?: number
  action: OwnerActionName
  nonce: string
}

/** 回调数据：`qqown:<instanceId>:<action>:<nonce>`（无 instanceId 时为 `qqown:<action>:<nonce>`） */
export function buildOwnerActionCallbackData(
  action: OwnerActionName,
  nonce: string,
  instanceId?: number,
): string {
  if (instanceId !== undefined && instanceId !== null && Number.isFinite(Number(instanceId)))
    return `${OWNER_ACTION_CALLBACK_PREFIX}:${Number(instanceId)}:${action}:${nonce}`
  return `${OWNER_ACTION_CALLBACK_PREFIX}:${action}:${nonce}`
}

/** 解析回调数据；非本机制的数据返回 null（调用方据此放手） */
export function parseOwnerActionCallbackData(data: string | null | undefined): OwnerActionCallbackPayload | null {
  if (typeof data !== 'string' || !data)
    return null

  const parts = data.split(':')
  let instanceId: number | undefined
  let action: string | undefined
  let nonce: string | undefined

  if (parts.length === 4) {
    const [prefix, rawInstanceId, rawAction, rawNonce] = parts
    if (prefix !== OWNER_ACTION_CALLBACK_PREFIX)
      return null
    if (!/^\d+$/.test(rawInstanceId))
      return null
    instanceId = Number(rawInstanceId)
    action = rawAction
    nonce = rawNonce
  }
  else if (parts.length === 3) {
    const [prefix, rawAction, rawNonce] = parts
    if (prefix !== OWNER_ACTION_CALLBACK_PREFIX)
      return null
    action = rawAction
    nonce = rawNonce
  }
  else {
    return null
  }

  if (!action || !OWNER_ACTION_NAMES.includes(action as OwnerActionName))
    return null
  if (!nonce || nonce.length > 32 || !/^[0-9a-z]+$/i.test(nonce))
    return null

  return instanceId !== undefined
    ? { instanceId, action: action as OwnerActionName, nonce }
    : { action: action as OwnerActionName, nonce }
}

function createNonce(): string {
  const bytes = new Uint8Array(6)
  const webCrypto = (globalThis as any)?.crypto
  if (webCrypto?.getRandomValues) {
    webCrypto.getRandomValues(bytes)
  }
  else {
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/** nonce → 通知快照（只在进程内有效，重启后旧按钮失效） */
export class OwnerActionSessionStore {
  private readonly sessions = new Map<string, OwnerActionSession>()

  constructor(
    private readonly ttlMs: number = OWNER_ACTION_TTL_MS,
    private readonly maxSessions: number = OWNER_ACTION_MAX_SESSIONS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  create(subject: OwnerActionSubject, text: string, nonce?: string): OwnerActionSession {
    this.prune()
    const createdAt = this.now()
    const session: OwnerActionSession = {
      nonce: nonce ?? createNonce(),
      subject,
      text,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
    }
    this.sessions.set(session.nonce, session)
    return session
  }

  get(nonce: string): OwnerActionSession | undefined {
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

/** 一行按钮（每行一个，和选择器的一列按钮同一观感） */
export function buildOwnerActionButtons(specs: OwnerActionButtonSpec[], nonce: string, instanceId?: number): AddTargetPickerButton[][] {
  return specs.map(spec => [{
    text: spec.text,
    data: buildOwnerActionCallbackData(spec.action, nonce, instanceId),
  }])
}

/** 通知用键盘：复用选择器的 mtcute inline keyboard 转换 */
export function toOwnerActionKeyboard(specs: OwnerActionButtonSpec[], nonce: string, instanceId?: number) {
  return toInlineKeyboardMarkup(buildOwnerActionButtons(specs, nonce, instanceId))
}

/** 处理完清空键盘 */
export function emptyOwnerActionKeyboard() {
  return emptyInlineKeyboardMarkup()
}

/** 新好友通知按钮 */
export const NEW_FRIEND_ACTIONS: OwnerActionButtonSpec[] = [
  { action: 'bind', text: '创建关联群' },
  { action: 'ignore', text: '忽略' },
]

/** 新群通知按钮 */
export const NEW_GROUP_ACTIONS: OwnerActionButtonSpec[] = [
  { action: 'bind', text: '创建关联群' },
  { action: 'ignore', text: '忽略' },
]

/** 好友申请按钮 */
export const FRIEND_REQUEST_ACTIONS: OwnerActionButtonSpec[] = [
  { action: 'approve', text: '同意' },
  { action: 'reject', text: '拒绝' },
]

/** 入群邀请 / 加群申请按钮 */
export const GROUP_REQUEST_ACTIONS: OwnerActionButtonSpec[] = [
  { action: 'approve', text: '同意' },
  { action: 'reject', text: '拒绝' },
]

/** 文本里留空时统一显示 `（无）`，避免出现 `附言: ` 这种半截行 */
function orDash(value?: string): string {
  const text = String(value ?? '').trim()
  return text || '（无）'
}

/** 格式化实例身份标签（多 QQ 账号场景下区分通知来源实例）。 */
export function formatInstanceIdentityLabel(
  instance?: { id?: number | string | null, qq?: { uin?: string | number | null, nickname?: string | null }, qqClient?: { uin?: string | number | null, nickname?: string | null } } | null,
  qqClient?: { uin?: string | number | null, nickname?: string | null } | null,
): string {
  const id = instance?.id
  const base = id !== undefined && id !== null && String(id).trim() !== ''
    ? `实例 #${id}`
    : '实例'
  const rawNickname = qqClient?.nickname ?? instance?.qqClient?.nickname ?? instance?.qq?.nickname
  const nickname = typeof rawNickname === 'string' ? rawNickname.trim() : ''
  const rawUin = qqClient?.uin ?? instance?.qqClient?.uin ?? instance?.qq?.uin
  const uinStr = rawUin !== undefined && rawUin !== null ? String(rawUin).trim() : ''
  const uin = uinStr && uinStr !== '0' ? uinStr : ''
  if (nickname && uin)
    return `${base}（${nickname} / ${uin}）`
  if (nickname)
    return `${base}（${nickname}）`
  if (uin)
    return `${base}（${uin}）`
  return base
}

export function formatNewFriendNotice(params: { qqUserId: string, name?: string, instanceLabel?: string }): string {
  return [
    '👤 【个人模式】发现新 QQ 好友：',
    ...(params.instanceLabel ? [`实例: ${params.instanceLabel}`] : []),
    `QQ: ${params.qqUserId}`,
    `昵称: ${orDash(params.name)}`,
  ].join('\n')
}

export function formatNewGroupNotice(params: { qqGroupId: string, name?: string, instanceLabel?: string }): string {
  return [
    '👥 【个人模式】发现新 QQ 群：',
    ...(params.instanceLabel ? [`实例: ${params.instanceLabel}`] : []),
    `群号: ${params.qqGroupId}`,
    `群名: ${orDash(params.name)}`,
  ].join('\n')
}

export function formatFriendRequestNotice(params: { qqUserId: string, name?: string, comment?: string, instanceLabel?: string }): string {
  return [
    '👤 收到好友申请',
    ...(params.instanceLabel ? [`实例: ${params.instanceLabel}`] : []),
    `昵称: ${orDash(params.name)}`,
    `账号: ${params.qqUserId}`,
    `附言: ${orDash(params.comment)}`,
  ].join('\n')
}

export function formatGroupRequestNotice(params: {
  qqGroupId: string
  qqUserId: string
  name?: string
  groupName?: string
  comment?: string
  subType: 'add' | 'invite'
  instanceLabel?: string
}): string {
  const headline = params.subType === 'invite' ? '👥 收到入群邀请' : '👥 收到加群申请'
  return [
    headline,
    ...(params.instanceLabel ? [`实例: ${params.instanceLabel}`] : []),
    `群号: ${params.qqGroupId}`,
    `群名: ${orDash(params.groupName)}`,
    `申请人: ${params.name ? `${params.name}（${params.qqUserId}）` : params.qqUserId}`,
    `附言: ${orDash(params.comment)}`,
  ].join('\n')
}

/** 处理结果行 */
export function ownerActionResultLine(action: OwnerActionName, extra?: string): string {
  switch (action) {
    case 'approve':
      return extra ? `✅ 已同意（${extra}）` : '✅ 已同意'
    case 'reject':
      return extra ? `❌ 已拒绝（${extra}）` : '❌ 已拒绝'
    case 'ignore':
      return '🙈 已忽略'
    case 'bind':
      return extra ? `✅ 已创建关联群（TG: ${extra}）` : '✅ 已创建关联群'
  }
}
