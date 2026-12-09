import type { UnifiedMessage } from '@napgram/message-kit'
import type { Instance, IQQClient } from '../../../runtime-types.js'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { env } from '../../../capabilities/env.js'
import { getLogger } from '../../../capabilities/logging.js'
import { resolveSelfQqUin } from '../senders/TelegramSender.js'
import { formatInstanceIdentityLabel } from './OwnerActionButtons.js'
import { isPairInactive } from './PairLifecycleService.js'

const logger = getLogger('UnboundGroupAlert')

const AT_ME_COOLDOWN_MS = 60_000
const DEFAULT_BROAD_COOLDOWN_MS = 600_000
const GROUP_NAME_CACHE_TTL_MS = 10 * 60 * 1000
const GROUP_NAME_CACHE_MAX_ENTRIES = 500
const BUFFER_TTL_MS = 24 * 60 * 60 * 1000
const BUFFER_MAX_ENTRIES = 100
const PREVIEW_MAX_LENGTH = 150

export type UnboundGroupAlertReason = 'at-me' | 'at-all' | 'keyword'

export interface UnboundGroupAlert {
  qqGroupId: string
  groupName: string
  text: string
  reason: UnboundGroupAlertReason
}

export interface UnboundGroupAlertOptions {
  dataDir?: string
  storagePath?: string
  now?: () => number
}

type DetectedTrigger =
  | { kind: 'at-me' }
  | { kind: 'at-all' }
  | { kind: 'keyword', keyword: string }

function parseAlertKeywords(): string[] {
  const raw = process.env.UNBOUND_GROUP_ALERT_KEYWORDS
  if (!raw)
    return []
  return raw
    .split(/[,|\n]/)
    .map(item => item.trim())
    .filter(Boolean)
}

function resolveBroadCooldownMs(): number {
  const parsed = Number(process.env.UNBOUND_GROUP_ALERT_COOLDOWN_MS)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BROAD_COOLDOWN_MS
}

function extractPlainText(msg: UnifiedMessage): string {
  return (msg.content || [])
    .filter(seg => seg?.type === 'text')
    .map(seg => String((seg.data as any)?.text ?? ''))
    .join('')
}

function buildMessagePreview(msg: UnifiedMessage): string {
  const parts: string[] = []
  for (const seg of msg.content || []) {
    if (!seg)
      continue
    const data: any = seg.data ?? {}
    switch (String(seg.type)) {
      case 'text': {
        const text = String(data.text ?? '')
        if (text)
          parts.push(text)
        break
      }
      case 'at': {
        const rawId = String(data.userId ?? data.qq ?? data.targetId ?? '').trim()
        if (data.isAll === true || rawId.toLowerCase() === 'all' || rawId === '-1') {
          parts.push('@全体成员')
        }
        else {
          const label = String(data.userName ?? rawId).trim()
          parts.push(label ? `@${label}` : '@')
        }
        break
      }
      case 'image':
        parts.push('[图片]')
        break
      case 'video':
        parts.push('[视频]')
        break
      case 'audio':
        parts.push('[语音]')
        break
      case 'file':
        parts.push(data.filename ? `[文件:${data.filename}]` : '[文件]')
        break
      case 'face':
        parts.push(data.text ? `[表情:${data.text}]` : '[表情]')
        break
      case 'forward':
        parts.push('[合并转发]')
        break
      case 'location':
        parts.push('[位置]')
        break
      case 'dice':
        parts.push('[骰子]')
        break
      case 'rps':
        parts.push('[猜拳]')
        break
      case 'poke':
        parts.push('[戳一戳]')
        break
      case 'reply':
        break
      default:
        break
    }
  }

  const normalized = parts.join('').replace(/\s+/g, ' ').trim() || '[消息]'
  if (normalized.length <= PREVIEW_MAX_LENGTH)
    return normalized
  return `${normalized.slice(0, PREVIEW_MAX_LENGTH - 1)}…`
}

export class UnboundGroupAlertService {
  private readonly ignoredGroups = new Set<string>()
  private readonly cooldowns = new Map<string, number>()
  private readonly bufferedMessages = new Map<string, { msg: UnifiedMessage, expiresAt: number }>()
  private readonly groupNameCache = new Map<string, { name: string, expiresAt: number }>()
  private readonly storagePath: string
  private readonly now: () => number
  private loadPromise?: Promise<void>

  constructor(
    private readonly instance: Instance,
    private readonly qqClient: IQQClient,
    options: UnboundGroupAlertOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now())
    if (options.storagePath) {
      this.storagePath = options.storagePath
    }
    else {
      const dataDir = options.dataDir ?? String((env as any)?.DATA_DIR || '/app/data')
      this.storagePath = path.join(dataDir, `ignored-unbound-groups-${instance.id}.json`)
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = this.loadIgnoredFromDisk()
    }
    await this.loadPromise
  }

  private async loadIgnoredFromDisk(): Promise<void> {
    try {
      const content = await readFile(this.storagePath, 'utf8')
      const parsed = JSON.parse(content)
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.groups)
          ? parsed.groups
          : []
      for (const item of list) {
        const id = String(item ?? '').trim()
        if (id)
          this.ignoredGroups.add(id)
      }
    }
    catch (error: any) {
      if (error?.code !== 'ENOENT') {
        logger.debug({ error, storagePath: this.storagePath }, '[UnboundGroupAlert] failed to load ignored groups file')
      }
    }
  }

  private async persistIgnoredToDisk(): Promise<void> {
    try {
      await mkdir(path.dirname(this.storagePath), { recursive: true })
      const payload = JSON.stringify([...this.ignoredGroups], null, 2)
      const tmpPath = `${this.storagePath}.tmp-${process.pid}-${this.now()}`
      await writeFile(tmpPath, payload, 'utf8')
      try {
        await rename(tmpPath, this.storagePath)
      }
      catch {
        await writeFile(this.storagePath, payload, 'utf8')
      }
    }
    catch (error) {
      logger.debug({ error, storagePath: this.storagePath }, '[UnboundGroupAlert] failed to persist ignored groups file')
    }
  }

  isIgnored(qqGroupId: string): boolean {
    const id = String(qqGroupId ?? '').trim()
    return Boolean(id) && this.ignoredGroups.has(id)
  }

  async ignoreGroup(qqGroupId: string): Promise<void> {
    const id = String(qqGroupId ?? '').trim()
    if (!id)
      return
    await this.ensureLoaded()
    this.ignoredGroups.add(id)
    this.bufferedMessages.delete(id)
    await this.persistIgnoredToDisk()
  }

  consumeBufferedMessage(qqGroupId: string): UnifiedMessage | undefined {
    const id = String(qqGroupId ?? '').trim()
    if (!id)
      return undefined
    const entry = this.bufferedMessages.get(id)
    this.bufferedMessages.delete(id)
    if (!entry)
      return undefined
    if (entry.expiresAt <= this.now())
      return undefined
    return entry.msg
  }

  private storeBufferedMessage(qqRoomId: string, msg: UnifiedMessage): void {
    const current = this.now()
    if (this.bufferedMessages.size >= BUFFER_MAX_ENTRIES) {
      for (const [key, entry] of this.bufferedMessages) {
        if (entry.expiresAt <= current)
          this.bufferedMessages.delete(key)
      }
      while (this.bufferedMessages.size >= BUFFER_MAX_ENTRIES) {
        const oldest = this.bufferedMessages.keys().next()
        if (oldest.done)
          break
        this.bufferedMessages.delete(oldest.value)
      }
    }
    this.bufferedMessages.delete(qqRoomId)
    this.bufferedMessages.set(qqRoomId, { msg, expiresAt: current + BUFFER_TTL_MS })
  }

  private detectTrigger(msg: UnifiedMessage): DetectedTrigger | null {
    const selfUin = resolveSelfQqUin(this.instance) || resolveSelfQqUin({ qqClient: this.qqClient })
    const plainText = extractPlainText(msg)
    const segments = Array.isArray(msg.content) ? msg.content : []

    if (selfUin) {
      for (const seg of segments) {
        if (seg?.type !== 'at')
          continue
        const data: any = seg.data ?? {}
        if (data.isAll === true)
          continue
        const raw = data.userId ?? data.qq ?? data.targetId
        if (raw === undefined || raw === null)
          continue
        const target = String(raw).trim()
        if (target && target.toLowerCase() !== 'all' && target !== '-1' && target === selfUin) {
          return { kind: 'at-me' }
        }
      }
      if (plainText.includes(`[CQ:at,qq=${selfUin}]`)) {
        return { kind: 'at-me' }
      }
    }

    for (const seg of segments) {
      if (seg?.type !== 'at')
        continue
      const data: any = seg.data ?? {}
      const rawId = String(data.userId ?? data.qq ?? '').trim().toLowerCase()
      if (data.isAll === true || rawId === 'all' || rawId === '-1') {
        return { kind: 'at-all' }
      }
    }
    if (plainText.includes('@全体成员')) {
      return { kind: 'at-all' }
    }

    const keywords = parseAlertKeywords()
    if (keywords.length > 0 && plainText) {
      const lowerText = plainText.toLowerCase()
      for (const keyword of keywords) {
        if (lowerText.includes(keyword.toLowerCase())) {
          return { kind: 'keyword', keyword }
        }
      }
    }

    return null
  }

  private async resolveGroupDisplayName(qqRoomId: string, msg: UnifiedMessage): Promise<string> {
    const current = this.now()
    const cached = this.groupNameCache.get(qqRoomId)
    if (cached && cached.expiresAt > current) {
      return cached.name
    }
    if (cached)
      this.groupNameCache.delete(qqRoomId)

    let resolved = ''
    try {
      const info = await (this.qqClient as any)?.getGroupInfo?.(qqRoomId)
      const remark = String(info?.remark ?? '').trim()
      const name = String(info?.name ?? '').trim()
      resolved = remark || name
    }
    catch (error) {
      logger.debug({ error, qqRoomId }, '[UnboundGroupAlert] getGroupInfo failed')
    }

    const fallback = String(msg.chat?.name ?? '').trim() || qqRoomId
    const displayName = resolved || fallback

    if (this.groupNameCache.size >= GROUP_NAME_CACHE_MAX_ENTRIES) {
      for (const [key, entry] of this.groupNameCache) {
        if (entry.expiresAt <= current)
          this.groupNameCache.delete(key)
      }
      while (this.groupNameCache.size >= GROUP_NAME_CACHE_MAX_ENTRIES) {
        const oldest = this.groupNameCache.keys().next()
        if (oldest.done)
          break
        this.groupNameCache.delete(oldest.value)
      }
    }
    this.groupNameCache.set(qqRoomId, { name: displayName, expiresAt: current + GROUP_NAME_CACHE_TTL_MS })
    return displayName
  }

  private async getSiblingInstances(): Promise<any[]> {
    try {
      const { instanceRegistry } = await import('../../../instance-registry.js')
      const all = instanceRegistry?.getAll?.() ?? []
      const selfId = Number(this.instance.id)
      return (all as any[]).filter(inst => inst && Number(inst.id) !== selfId && inst.status !== 'stopped')
    }
    catch {
      return []
    }
  }

  private isSiblingQqSender(senderId: string, siblings: any[]): boolean {
    const normalized = senderId.trim()
    if (!normalized || normalized === '0')
      return false
    for (const inst of siblings) {
      const candidates = [inst?.qqClient?.uin, inst?.qq?.uin, inst?.qqUin]
      for (const raw of candidates) {
        const uin = raw !== undefined && raw !== null ? String(raw).trim() : ''
        if (uin && uin !== '0' && uin === normalized)
          return true
      }
    }
    return false
  }

  private isGroupBoundBySibling(qqRoomId: string, siblings: any[]): boolean {
    for (const inst of siblings) {
      const map = inst?.forwardPairs
      if (!map)
        continue
      let pair: any
      if (typeof map.findByQQ === 'function') {
        pair = map.findByQQ({ type: 'group', id: qqRoomId })
          ?? map.findByQQ(qqRoomId)
      }
      if (!pair && typeof map.getAll === 'function') {
        const all = map.getAll()
        if (Array.isArray(all)) {
          pair = all.find((p: any) =>
            p
            && String(p.qqRoomId) === qqRoomId
            && (p.qqChatType === undefined || p.qqChatType === null || p.qqChatType === 'group'),
          )
        }
      }
      if (pair && !isPairInactive(pair))
        return true
    }
    return false
  }

  async evaluate(msg: UnifiedMessage): Promise<UnboundGroupAlert | null> {
    if (!msg || msg.chat?.type !== 'group')
      return null

    const qqRoomId = String(msg.chat?.id ?? '').trim()
    if (!qqRoomId)
      return null

    const siblings = await this.getSiblingInstances()
    if (this.isSiblingQqSender(String(msg.sender?.id ?? ''), siblings))
      return null

    await this.ensureLoaded()
    if (this.isIgnored(qqRoomId))
      return null

    const trigger = this.detectTrigger(msg)
    if (!trigger)
      return null

    if ((trigger.kind === 'at-all' || trigger.kind === 'keyword') && this.isGroupBoundBySibling(qqRoomId, siblings))
      return null

    const current = this.now()
    const cooldownKey = `${qqRoomId}:${trigger.kind}`
    const cooldownMs = trigger.kind === 'at-me' ? AT_ME_COOLDOWN_MS : resolveBroadCooldownMs()
    const lastAlertAt = this.cooldowns.get(cooldownKey)
    if (lastAlertAt !== undefined && current - lastAlertAt < cooldownMs) {
      return null
    }

    this.cooldowns.set(cooldownKey, current)
    this.storeBufferedMessage(qqRoomId, msg)

    const groupName = await this.resolveGroupDisplayName(qqRoomId, msg)
    const rawSender = (msg.metadata as any)?.raw?.sender
    const senderId = String(msg.sender?.id ?? '').trim() || '未知'
    const senderName = String(
      rawSender?.card || rawSender?.nickname || msg.sender?.name || senderId,
    ).trim()
    const preview = buildMessagePreview(msg)

    const reasonLabel = trigger.kind === 'at-me'
      ? '有人 @了你'
      : trigger.kind === 'at-all'
        ? '@全体成员'
        : `命中关键词「${trigger.keyword}」`

    const instanceLabel = formatInstanceIdentityLabel(this.instance as any, this.qqClient as any)
    const text = [
      `🔔 未绑定 QQ 群提醒（${reasonLabel}）`,
      `🤖 账号：${instanceLabel}`,
      `📍 群聊：${groupName} (${qqRoomId})`,
      `👤 发送者：${senderName} (${senderId})`,
      `💬 内容：${preview}`,
    ].join('\n')

    return {
      qqGroupId: qqRoomId,
      groupName,
      text,
      reason: trigger.kind,
    }
  }
}
