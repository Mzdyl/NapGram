import type { tl } from '@mtcute/core'
import type { Instance, Telegram } from '../../../runtime-types.js'
import { bunEnv } from '../../../../../shared/utils/runtime.js'
import { getLogger } from '../../../capabilities/logging.js'

const logger = getLogger('TgFolderService')

/** 分组名环境变量；留空字符串 = 关闭该功能，未设置 = 默认 `QQ`。 */
export const TG_FOLDER_NAME_ENV = 'TG_FOLDER_NAME'
export const DEFAULT_TG_FOLDER_NAME = 'QQ'
export const DEFAULT_TG_FOLDER_EMOJI = '💬'
/** Telegram 限制：分组标题最多 12 个 UTF-8 字符（`RawDialogFilter#title`）。 */
const TG_FOLDER_TITLE_MAX = 12

export interface TgFolderConfig {
  enabled: boolean
  title: string
  emoji: string
}

export interface TgFolderBackfillResult {
  enabled: boolean
  total: number
  added: number
  skipped: number
  failed: number
}

/**
 * 读取分组配置。
 * - `TG_FOLDER_NAME` 未设置 → 默认 `QQ`，启用
 * - `TG_FOLDER_NAME=""` / 全空白 → 关闭功能
 * - 其他值 → 以其为分组标题（超过 12 字符截断）
 */
export function resolveTgFolderConfig(raw: string | undefined = bunEnv[TG_FOLDER_NAME_ENV]): TgFolderConfig {
  if (raw === undefined || raw === null)
    return { enabled: true, title: DEFAULT_TG_FOLDER_NAME, emoji: DEFAULT_TG_FOLDER_EMOJI }

  const trimmed = String(raw).trim()
  if (!trimmed)
    return { enabled: false, title: '', emoji: DEFAULT_TG_FOLDER_EMOJI }

  const title = Array.from(trimmed).slice(0, TG_FOLDER_TITLE_MAX).join('')
  if (title !== trimmed)
    logger.debug({ raw: trimmed, title }, 'TG folder title truncated to Telegram limit')

  return { enabled: true, title, emoji: DEFAULT_TG_FOLDER_EMOJI }
}

/** mtcute 用 `RawTextWithEntities` 表示标题，不是裸字符串。 */
function folderTitleEntities(title: string): tl.RawTextWithEntities {
  return { _: 'textWithEntities', text: title, entities: [] }
}

function isPlainFolder(filter: tl.TypeDialogFilter): filter is tl.RawDialogFilter {
  return filter._ === 'dialogFilter'
}

/** 兼容历史数据：服务端回包是 `textWithEntities`，但旧代码可能写入裸字符串。 */
function folderTitle(filter: tl.RawDialogFilter): string {
  const title = filter.title as tl.TypeTextWithEntities | string | undefined
  if (typeof title === 'string')
    return title
  return title?.text ?? ''
}

/** `TypeInputPeer` → 稳定 key，用于幂等判断。 */
export function inputPeerKey(peer: tl.TypeInputPeer | null | undefined): string | null {
  if (!peer)
    return null
  switch (peer._) {
    case 'inputPeerUser':
    case 'inputPeerUserFromMessage':
      return `user:${String(peer.userId)}`
    case 'inputPeerChat':
      return `chat:${String(peer.chatId)}`
    case 'inputPeerChannel':
    case 'inputPeerChannelFromMessage':
      return `channel:${String(peer.channelId)}`
    case 'inputPeerSelf':
      return 'self'
    default:
      return null
  }
}

function findFolderByTitle(filters: tl.TypeDialogFilter[], title: string): tl.RawDialogFilter | undefined {
  return filters.find((filter): filter is tl.RawDialogFilter => isPlainFolder(filter) && folderTitle(filter) === title)
}

/**
 * 把桥接出来的 TG 会话归入一个分组（聊天文件夹 / dialog filter），对齐 Q2TG 的
 * `DialogFilter` 行为。每个实例只操作自己账号的分组，失败只降级打日志。
 */
export class TgFolderService {
  private readonly instance: Instance

  constructor(instance: Instance) {
    this.instance = instance
  }

  isEnabled(): boolean {
    return resolveTgFolderConfig().enabled
  }

  /** 取本实例自己的 TG 账号：优先 user session，其次 bot；bot 账号没有分组权限，直接跳过。 */
  private resolveAgent(explicit?: Telegram): Telegram | undefined {
    const agent = explicit ?? this.instance.tgUserBot ?? this.instance.tgBot
    if (!agent)
      return undefined
    if ((agent as unknown as { isOnline?: boolean }).isOnline === false)
      return undefined
    if (agent.me?.isBot) {
      logger.debug({ instanceId: this.instance.id }, 'Skipping TG folder: bot accounts have no dialog filters')
      return undefined
    }
    const client = agent.client
    if (!client
      || typeof client.getFolders !== 'function'
      || typeof client.createFolder !== 'function'
      || typeof client.editFolder !== 'function') {
      return undefined
    }
    return agent
  }

  private async loadFolders(agent: Telegram): Promise<tl.TypeDialogFilter[]> {
    const result = await agent.client.getFolders()
    return (result?.filters ?? []) as tl.TypeDialogFilter[]
  }

  /**
   * 确保分组存在（不存在则创建，无成员），返回分组 id。
   * 关闭 / 无可用账号 / 失败 一律返回 `null`，不抛错。
   */
  async ensureFolder(agent?: Telegram): Promise<number | null> {
    const config = resolveTgFolderConfig()
    if (!config.enabled)
      return null

    const resolved = this.resolveAgent(agent)
    if (!resolved)
      return null

    try {
      const filters = await this.loadFolders(resolved)
      const existing = findFolderByTitle(filters, config.title)
      if (existing)
        return existing.id

      const created = await resolved.client.createFolder({
        title: folderTitleEntities(config.title),
        emoticon: config.emoji,
        includePeers: [],
        excludePeers: [],
        pinnedPeers: [],
      })
      logger.info({ instanceId: this.instance.id, folderId: created.id, title: config.title }, 'Created TG folder')
      return created.id
    }
    catch (error) {
      logger.warn(
        { error, instanceId: this.instance.id, title: config.title },
        'Failed to ensure TG folder; continuing without folder',
      )
      return null
    }
  }

  /**
   * 幂等：把单个 chat 放进分组。已在分组里返回 `false`，成功加入返回 `true`。
   * 任何失败只 warn，不抛错（不能阻断建群 / 转发）。
   */
  async ensureChat(chatId: number | bigint, agent?: Telegram): Promise<boolean> {
    const config = resolveTgFolderConfig()
    if (!config.enabled)
      return false

    const resolved = this.resolveAgent(agent)
    if (!resolved)
      return false

    try {
      const peer = await resolved.client.resolvePeer(chatId as unknown as number)
      const key = inputPeerKey(peer)
      const filters = await this.loadFolders(resolved)
      const existing = findFolderByTitle(filters, config.title)

      if (existing) {
        const peers = existing.includePeers ?? []
        if (key && peers.some(item => inputPeerKey(item) === key)) {
          logger.debug({ instanceId: this.instance.id, chatId, folderId: existing.id }, 'Chat already in TG folder')
          return false
        }
        await resolved.client.editFolder({
          folder: existing,
          modification: { includePeers: [...peers, peer] },
        })
        logger.info(
          { instanceId: this.instance.id, chatId, folderId: existing.id, title: config.title },
          'Added chat into existing TG folder',
        )
        return true
      }

      const created = await resolved.client.createFolder({
        title: folderTitleEntities(config.title),
        emoticon: config.emoji,
        includePeers: [peer],
        excludePeers: [],
        pinnedPeers: [],
      })
      logger.info(
        { instanceId: this.instance.id, chatId, folderId: created.id, title: config.title },
        'Created TG folder and added chat',
      )
      return true
    }
    catch (error) {
      logger.warn(
        { error, instanceId: this.instance.id, chatId },
        'Failed to add chat to TG folder; continuing without folder',
      )
      return false
    }
  }

  /** 本实例所有已配对会话的 TG chat id（去重，忽略 thread）。 */
  private collectPairChatIds(): number[] {
    const map = (this.instance as unknown as { forwardPairs?: { getAll?: () => Array<{ tgChatId?: unknown }> } }).forwardPairs
    const records = typeof map?.getAll === 'function' ? map.getAll() : []
    const seen = new Set<string>()
    const ids: number[] = []

    for (const record of records ?? []) {
      const raw = record?.tgChatId
      if (raw === undefined || raw === null)
        continue
      const key = String(raw)
      if (!key || seen.has(key))
        continue
      seen.add(key)
      const id = Number(raw as number | bigint)
      if (Number.isFinite(id))
        ids.push(id)
    }

    return ids
  }

  /**
   * 启动后对齐已有配对：整批计算差集，最多两次 RPC（getFolders + updateDialogFilter），
   * 避免逐个 2N 次调用触发 FLOOD_WAIT。失败只 warn。
   */
  async backfill(chatIds?: Array<number | bigint>): Promise<TgFolderBackfillResult> {
    const ids = (chatIds ?? this.collectPairChatIds()).map(id => Number(id)).filter(id => Number.isFinite(id))
    const summary: TgFolderBackfillResult = {
      enabled: resolveTgFolderConfig().enabled,
      total: ids.length,
      added: 0,
      skipped: 0,
      failed: 0,
    }

    const config = resolveTgFolderConfig()
    if (!config.enabled || ids.length === 0) {
      summary.skipped = ids.length
      return summary
    }

    const resolved = this.resolveAgent()
    if (!resolved) {
      summary.skipped = ids.length
      return summary
    }

    try {
      const peers = (await resolved.client.resolvePeerMany(ids as unknown as number[]))
        .filter((peer): peer is tl.TypeInputPeer => Boolean(peer))
      summary.failed = ids.length - peers.length

      const filters = await this.loadFolders(resolved)
      const existing = findFolderByTitle(filters, config.title)
      const present = new Set((existing?.includePeers ?? []).map(inputPeerKey).filter(Boolean) as string[])
      const missing: tl.TypeInputPeer[] = []

      for (const peer of peers) {
        const key = inputPeerKey(peer)
        if (!key || present.has(key)) {
          summary.skipped++
          continue
        }
        present.add(key)
        missing.push(peer)
      }

      if (missing.length === 0)
        return summary

      if (existing) {
        await resolved.client.editFolder({
          folder: existing,
          modification: { includePeers: [...(existing.includePeers ?? []), ...missing] },
        })
      }
      else {
        await resolved.client.createFolder({
          title: folderTitleEntities(config.title),
          emoticon: config.emoji,
          includePeers: missing,
          excludePeers: [],
          pinnedPeers: [],
        })
      }

      summary.added = missing.length
      logger.info(
        { instanceId: this.instance.id, title: config.title, added: summary.added, total: summary.total },
        'Backfilled TG folder with existing pairs',
      )
      return summary
    }
    catch (error) {
      summary.failed = ids.length - summary.skipped
      logger.warn(
        { error, instanceId: this.instance.id, title: config.title },
        'Failed to backfill TG folder; continuing without folder',
      )
      return summary
    }
  }
}

const services = new WeakMap<Instance, TgFolderService>()

/** 每实例一个 service（分组属于各自账号，绝不跨实例复用）。 */
export function getTgFolderService(instance: Instance): TgFolderService {
  let service = services.get(instance)
  if (!service) {
    service = new TgFolderService(instance)
    services.set(instance, service)
  }
  return service
}
