import { definePlugin } from '@napgram/sdk'
import type { MessageEvent, PluginContext } from '@napgram/sdk'

/**
 * `/refresh`、`/refresh_all` —— 把当前 TG 会话的「QQ 侧资料」重新拉一遍。
 *
 * - QQ **群**绑定：QQ 群名 → TG 标题，QQ 群头像 → 会话头像，QQ 群公告 → TG 简介。
 * - QQ **好友**绑定：QQ 昵称 → `QQ 好友 <昵称>`，QQ 好友头像 → 会话头像；
 *   好友没有「群公告」这个概念，简介保持不动。
 *
 * 好友为什么有意义（不是硬凑）：个人模式的 `PersonalPairProvisioner.provision()` 走的是
 * `client.createSupergroup()` 建群（title = `QQ 好友 <昵称>`，带 description），建完再
 * `setProfilePhoto()` 写 QQ 好友头像；`PersonalSyncService.syncPair()` 每小时还会对
 * `qqChatType === 'private'` 的 pair 再跑一次 `editTitle` / `setProfilePhoto`。
 * 也就是说好友绑定的 TG 侧本来就是一个可以改标题和头像的**群**，`/refresh` 只是把
 * 「每小时自动同步」提前到现在做一次。因此标题格式必须和 `PersonalSyncService` 逐字一致，
 * 否则手动刷新和每小时同步会互相覆盖，标题来回跳。
 *
 * 唯一没有意义的场景是「好友绑在 TG 私聊里」（`/bindfriend` 在私聊里执行）：私聊没有群名、
 * 没有群头像，此时给出准确提示而不是去调注定失败的接口。
 */

const MAX_TITLE_LENGTH = 120
const NAME_LOCKED_FLAG = 131072
const AVATAR_MIN_SIDE = 512
const AVATAR_MAX_SIDE = 2560

type PairKind = 'group' | 'friend' | 'channel'

type StepState = 'ok' | 'failed' | 'skipped'

interface RefreshPairLike {
  id?: number | string
  flags?: number | null
  qqRoomId: string | number | bigint
  qqChatType?: string | null
  qqDisplayName?: string | null
  tgChatId?: string | number | bigint
}

interface TgProfileChat {
  editTitle?: (title: string) => Promise<unknown>
  setProfilePhoto?: (photo: Uint8Array) => Promise<unknown>
  editAbout?: (about: string) => Promise<unknown>
}

interface TgChatAgent {
  getChat: (chatId: unknown) => Promise<unknown>
}

type ProfileMethod = 'editTitle' | 'setProfilePhoto' | 'editAbout'

const STEP_LABELS: Record<StepState, string> = {
  ok: '已更新',
  failed: '更新失败（缺少权限或网络错误）',
  skipped: '已跳过（当前会话不支持）',
}

function cleanDisplayName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/**
 * 与 `PersonalSyncService.syncPair()` 的 `expectedTitle` 公式逐字一致：
 * 先压空白，再拼 `QQ 好友 ` / `QQ 群 ` 前缀，最后剥掉 `<>` 并截断到 120 字。
 */
function buildFriendTitle(displayName: string): string {
  return `QQ 好友 ${displayName}`.replace(/[<>]/g, '').slice(0, MAX_TITLE_LENGTH).trim()
}

function buildGroupTitle(displayName: string): string {
  return `QQ 群 ${displayName}`.replace(/[<>]/g, '').slice(0, MAX_TITLE_LENGTH).trim()
}

function isNameLockedForPair(pair: RefreshPairLike, event: MessageEvent, args: string[]): boolean {
  const force = args.some(arg => String(arg).trim().toLowerCase() === 'force')
  if (force)
    return false
  const instanceFlags = Number((event as { instance?: { flags?: number | null } }).instance?.flags ?? 0)
  const pairFlags = Number(pair.flags ?? 0)
  return ((pairFlags | instanceFlags) & NAME_LOCKED_FLAG) !== 0
}

async function loadNapiImage(): Promise<{ Transformer: any, ResizeFilterType: any, ResizeFit: any } | null> {
  const pkgName = '@napi-rs/image'
  try {
    return await import(pkgName)
  }
  catch {
    try {
      const localMainImage = new URL('../../../../../main/node_modules/@napi-rs/image/index.js', import.meta.url).href
      return await import(localMainImage)
    }
    catch {
      return null
    }
  }
}

async function normalizeAvatarForTelegram(source: Uint8Array, logger: PluginContext['logger']): Promise<Uint8Array> {
  const img = await loadNapiImage()
  if (!img?.Transformer)
    return source

  try {
    const meta = await new img.Transformer(source).metadata()
    const width = Number(meta?.width) || 0
    const height = Number(meta?.height) || 0
    if (!width || !height)
      return source

    const shortSide = Math.min(width, height)
    if (shortSide >= AVATAR_MIN_SIDE)
      return source

    const scale = AVATAR_MIN_SIDE / shortSide
    const targetWidth = Math.max(AVATAR_MIN_SIDE, Math.ceil(width * scale))
    const targetHeight = Math.max(AVATAR_MIN_SIDE, Math.ceil(height * scale))
    const transformer = new img.Transformer(source)

    if (Math.max(targetWidth, targetHeight) > AVATAR_MAX_SIDE) {
      transformer.resize(AVATAR_MIN_SIDE, AVATAR_MIN_SIDE, img.ResizeFilterType.Lanczos3, img.ResizeFit.Cover)
    }
    else {
      transformer.resize(targetWidth, targetHeight, img.ResizeFilterType.Lanczos3, img.ResizeFit.Inside)
    }

    return new Uint8Array(await transformer.png())
  }
  catch (error) {
    logger.debug('Avatar upscale skipped:', error)
    return source
  }
}

async function persistQqDisplayName(ctx: PluginContext, pair: RefreshPairLike, displayName: string): Promise<void> {
  pair.qqDisplayName = displayName
  if (!ctx.database || pair.id === undefined || pair.id === null)
    return

  const pairId = Number(pair.id)
  if (!Number.isFinite(pairId))
    return

  try {
    const dbClient = ctx.database as {
      $client?: ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>)
      update?: (table: unknown) => { set: (values: Record<string, unknown>) => { where: (cond: unknown) => Promise<unknown> } }
    }
    if (typeof dbClient.$client === 'function') {
      await dbClient.$client`UPDATE "ForwardPair" SET "qqDisplayName" = ${displayName} WHERE "id" = ${pairId}`
      return
    }
    if (typeof dbClient.update === 'function') {
      const pkg = '@napgram/db-kit'
      const dbKit = await import(pkg).catch(() => null)
      if (dbKit?.schema?.forwardPair && typeof dbKit.eq === 'function') {
        await dbClient.update(dbKit.schema.forwardPair)
          .set({ qqDisplayName: displayName })
          .where(dbKit.eq(dbKit.schema.forwardPair.id, pairId))
      }
    }
  }
  catch (error) {
    ctx.logger.warn('Failed to persist qqDisplayName:', error)
  }
}

function buildQqGroupAvatarUrl(groupId: string, size: 40 | 100 | 140 | 640 = 640): string {
  const gid = String(groupId || '').trim()
  return `https://p.qlogo.cn/gh/${gid}/${gid}/${size}/`
}

function buildQqFriendAvatarUrl(userId: string, size = 640): string {
  const uid = String(userId || '').trim()
  return `https://q.qlogo.cn/g?b=qq&nk=${uid}&s=${size}`
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url)
  if (!res.ok)
    throw new Error(`Fetch failed: ${res.status} ${res.statusText}`)
  return new Uint8Array(await res.arrayBuffer())
}

function resolvePairKind(pair: RefreshPairLike | null | undefined): PairKind {
  const raw = String(pair?.qqChatType ?? '').trim().toLowerCase()
  if (raw === 'private' || raw === 'friend')
    return 'friend'
  if (raw === 'channel')
    return 'channel'
  return 'group'
}

/** TG 侧是不是私聊（私聊没有群名/群头像可同步）。 */
function isPrivateChat(event: MessageEvent): boolean {
  return String((event as { channelType?: string }).channelType ?? '') === 'private'
}

/**
 * 可用 agent 顺序：UserBot 优先。个人模式的自动建群是 UserBot 建的，它才是群主，
 * `changeInfo` 一定够；Bot 只是被邀进群的管理员，建群时提权失败就没法改标题。
 * 群模式没有 UserBot 时自然退化到 Bot（与 `/refresh` 改造前一致）。
 */
function getChatAgents(event: MessageEvent): TgChatAgent[] {
  const instance = (event as { instance?: { tgUserBot?: unknown } }).instance
  const candidates = [instance?.tgUserBot, (event as { tg?: unknown }).tg]
  const agents: TgChatAgent[] = []
  for (const candidate of candidates) {
    const agent = candidate as TgChatAgent | null | undefined
    if (!agent || typeof agent.getChat !== 'function' || agents.includes(agent))
      continue
    agents.push(agent)
  }
  return agents
}

/**
 * 每次命令调用内按 chatId 记忆化：同一个会话的标题/头像/简介三步只 `getChat` 一次，
 * 而 `/refresh_all` 里每个 pair 也只需解析一次。
 */
function createChatResolver(event: MessageEvent): (tgChatId: number) => Promise<TgProfileChat[]> {
  const agents = getChatAgents(event)
  const cache = new Map<number, Promise<TgProfileChat[]>>()

  return async (tgChatId: number) => {
    const cached = cache.get(tgChatId)
    if (cached)
      return await cached

    const pending = (async () => {
      const resolved = await Promise.all(agents.map(async (agent) => {
        try {
          const chat = await agent.getChat(tgChatId)
          return chat && typeof chat === 'object' ? chat as TgProfileChat : null
        }
        catch {
          // 该 agent 不在这个会话里（群模式没有 UserBot / UserBot 没被邀进自动建的群）
          return null
        }
      }))
      return resolved.filter((chat): chat is TgProfileChat => Boolean(chat))
    })()

    cache.set(tgChatId, pending)
    return await pending
  }
}

/**
 * 在候选 chat 上执行一个资料步骤，返回结果状态。
 * 第一个 agent 失败（多半是 Bot 没有 changeInfo）就换下一个，全部失败才算 `failed`。
 */
async function applyProfileStep(
  chats: TgProfileChat[],
  method: ProfileMethod,
  value: string | Uint8Array,
): Promise<StepState> {
  const capable = chats.filter(chat => typeof chat[method] === 'function')
  if (!capable.length)
    return 'skipped'

  for (const chat of capable) {
    const fn = chat[method] as ((arg: string | Uint8Array) => Promise<unknown>) | undefined
    if (!fn)
      continue
    try {
      await fn.call(chat, value)
      return 'ok'
    }
    catch {
      // 权限不足 / 会话类型不支持 → 换下一个 agent
    }
  }

  return 'failed'
}

/**
 * 取 QQ 侧显示名：优先备注，其次昵称/群名，最后退回绑定时存下的名字。
 * 好友优先 `remark || nickname`（`getFriendInfo` + `get_friend_list` + `get_stranger_info`），
 * 群优先 `group_remark || group_name`（`getGroupInfo` + `get_group_info`）。
 */
async function resolveQqDisplayName(
  qq: unknown,
  kind: 'group' | 'friend',
  qqRoomId: string,
  fallbackName?: string | null,
): Promise<string | null> {
  const client = qq as {
    getFriendInfo?: (uin: string) => Promise<{ name?: string, remark?: string, nickname?: string } | null>
    getFriendList?: () => Promise<Array<{ id?: string | number, user_id?: string | number, name?: string, nickname?: string, remark?: string }>>
    getGroupInfo?: (groupId: string) => Promise<{ name?: string, remark?: string, group_remark?: string, group_name?: string } | null>
    callApi?: (method: string, params?: Record<string, unknown>) => Promise<any>
  } | null | undefined
  const fallback = cleanDisplayName(fallbackName)

  if (kind === 'friend') {
    let nickname = ''
    let remark = ''

    try {
      const info = await client?.getFriendInfo?.(qqRoomId)
      remark = cleanDisplayName(info?.remark)
      nickname = cleanDisplayName(info?.name ?? info?.nickname)
      if (remark)
        return remark
    }
    catch {
      // 退回其他路径
    }

    try {
      const rawList = await client?.callApi?.('get_friend_list')
      const entries = Array.isArray(rawList)
        ? rawList
        : Array.isArray(rawList?.data)
          ? rawList.data
          : []
      const match = entries.find((entry: any) => {
        const id = entry?.uin ?? entry?.user_id ?? entry?.userId ?? entry?.id
        return id !== undefined && id !== null && String(id) === qqRoomId
      })
      if (match) {
        remark = cleanDisplayName(match.remark)
        nickname = nickname || cleanDisplayName(match.nickname ?? match.name)
        if (remark)
          return remark
      }
    }
    catch {
      // 忽略 get_friend_list 失败
    }

    if (!remark && typeof client?.getFriendList === 'function') {
      try {
        const list = await client.getFriendList()
        const match = (Array.isArray(list) ? list : []).find((entry: any) => {
          const id = entry?.uin ?? entry?.user_id ?? entry?.userId ?? entry?.id
          return id !== undefined && id !== null && String(id) === qqRoomId
        })
        if (match) {
          remark = cleanDisplayName(match.remark)
          nickname = nickname || cleanDisplayName(match.nickname ?? match.name)
          if (remark)
            return remark
        }
      }
      catch {
        // 忽略 getFriendList 失败
      }
    }

    try {
      const raw = await client?.callApi?.('get_stranger_info', { user_id: Number(qqRoomId), no_cache: true })
      const data = raw?.data ?? raw
      remark = remark || cleanDisplayName(data?.remark)
      nickname = nickname || cleanDisplayName(data?.nickname ?? data?.name)
      if (remark)
        return remark
    }
    catch {
      // 两条路都拿不到 → 用已有昵称或绑定时缓存的名字
    }

    return nickname || fallback || null
  }

  let groupName = ''
  try {
    const info = await client?.getGroupInfo?.(qqRoomId)
    const remark = cleanDisplayName(info?.group_remark ?? info?.remark)
    if (remark)
      return remark
    groupName = cleanDisplayName(info?.group_name ?? info?.name)
  }
  catch {
    // 退回 callApi 兜底
  }

  try {
    const raw = await client?.callApi?.('get_group_info', { group_id: Number(qqRoomId) })
    const data = raw?.data ?? raw
    const remark = cleanDisplayName(data?.group_remark ?? data?.remark)
    if (remark)
      return remark
    groupName = groupName || cleanDisplayName(data?.group_name ?? data?.name)
  }
  catch {
    // 两条路都拿不到 → 用已有群名或绑定时缓存的名字
  }

  return groupName || fallback || null
}

function pickGroupDescription(notice: any): string | null {
  const data = notice?.data ?? notice
  if (!data)
    return null
  const notices = Array.isArray(data?.notices) ? data.notices : Array.isArray(data?.data) ? data.data : []
  const first = notices && notices.length ? notices[0] : null
  const text = first?.text || first?.content || first?.msg || first?.notice || ''
  const s = String(text || '').trim()
  return s ? s.slice(0, 255) : null
}

async function readGroupAbout(qq: unknown, qqRoomId: string): Promise<string | null> {
  const client = qq as { callApi?: (method: string, params?: Record<string, unknown>) => Promise<any> } | null | undefined
  try {
    const notice = await client?.callApi?.('get_group_notice', { group_id: Number(qqRoomId) })
    return pickGroupDescription(notice)
  }
  catch {
    return null
  }
}

/** `/refresh`：当前会话。 */
async function refreshCurrentPair(ctx: PluginContext, event: MessageEvent, pair: RefreshPairLike, args: string[] = []): Promise<void> {
  const kind = resolvePairKind(pair)

  if (kind === 'channel') {
    await event.reply('❌ 当前绑定是 QQ 频道，/refresh 暂不支持频道资料同步')
    return
  }

  if (kind === 'friend' && isPrivateChat(event)) {
    await event.reply([
      'ℹ️ 当前是 QQ 好友绑定，但 TG 侧是私聊：私聊没有群名、没有群头像可同步。',
      '把这位好友绑到一个群（/bindfriend <QQ号>）或个人模式自动建的群，再用 /refresh。',
    ].join('\n'))
    return
  }

  await event.reply(kind === 'friend' ? '🔄 正在刷新好友资料...' : '🔄 正在刷新群组信息...')

  const qqRoomId = String(pair.qqRoomId)
  const tgChatId = Number(event.channelId)
  const chats = await createChatResolver(event)(tgChatId)
  if (!chats.length) {
    await event.reply('❌ 无法操作当前 TG 会话：机器人和 UserBot 都不在这个会话里')
    return
  }

  const displayName = await resolveQqDisplayName((event as { qq?: unknown }).qq, kind, qqRoomId, pair.qqDisplayName)
  if (!displayName) {
    await event.reply(kind === 'friend' ? '❌ 获取 QQ 好友资料失败' : '❌ 获取 QQ 群信息失败')
    return
  }

  await persistQqDisplayName(ctx, pair, displayName)
  const nameLocked = isNameLockedForPair(pair, event, args)

  if (kind === 'friend') {
    const title = buildFriendTitle(displayName)
    const titleState: StepState = nameLocked ? 'skipped' : await applyProfileStep(chats, 'editTitle', title)

    let photoState: StepState = 'skipped'
    try {
      const rawPhoto = await fetchBytes(buildQqFriendAvatarUrl(qqRoomId))
      if (rawPhoto.length) {
        const photo = await normalizeAvatarForTelegram(rawPhoto, ctx.logger)
        photoState = await applyProfileStep(chats, 'setProfilePhoto', photo)
      }
    }
    catch (error) {
      ctx.logger.warn('Failed to load QQ friend avatar:', error)
      photoState = 'failed'
    }

    const titleLine = nameLocked
      ? '标题: 已跳过（NAME_LOCKED 已锁定，使用 /refresh force 强制覆盖）'
      : `标题: ${titleState === 'ok' ? title : STEP_LABELS[titleState]}`

    await event.reply([
      `${(nameLocked || titleState === 'ok') && photoState === 'ok' ? '✅' : '⚠️'} 已刷新好友资料: ${displayName}`,
      titleLine,
      `头像: ${STEP_LABELS[photoState]}`,
      '(QQ 好友没有群公告，简介未改动)',
    ].join('\n'))
    return
  }

  const title = buildGroupTitle(displayName)
  const titleState: StepState = nameLocked ? 'skipped' : await applyProfileStep(chats, 'editTitle', title)

  let photoState: StepState = 'skipped'
  try {
    const rawPhoto = await fetchBytes(buildQqGroupAvatarUrl(qqRoomId))
    if (rawPhoto.length) {
      const photo = await normalizeAvatarForTelegram(rawPhoto, ctx.logger)
      photoState = await applyProfileStep(chats, 'setProfilePhoto', photo)
    }
  }
  catch (error) {
    ctx.logger.warn('Failed to load QQ group avatar:', error)
    photoState = 'failed'
  }

  let aboutState: StepState = 'skipped'
  const description = await readGroupAbout((event as { qq?: unknown }).qq, qqRoomId)
  if (description)
    aboutState = await applyProfileStep(chats, 'editAbout', description)

  const failures: string[] = []
  if (titleState === 'failed')
    failures.push('标题')
  if (photoState === 'failed')
    failures.push('头像')
  if (aboutState === 'failed')
    failures.push('简介')

  const head = failures.length ? '⚠️' : '✅'
  const lockedNote = nameLocked ? '\n标题: 已跳过（NAME_LOCKED 已锁定，使用 /refresh force 强制覆盖）' : ''
  const tail = failures.length ? `\n未成功: ${failures.join('、')}` : ''
  await event.reply(`${head} 已刷新群组信息: ${displayName}${lockedNote}${tail}`)
}

/** `/refresh_all`：本实例全部 pair。 */
async function refreshAllPairs(ctx: PluginContext, event: MessageEvent, args: string[] = []): Promise<void> {
  const instance = (event as { instance?: { forwardPairs?: { getAll?: () => unknown[] } } }).instance
  const all = typeof instance?.forwardPairs?.getAll === 'function' ? instance.forwardPairs.getAll() : []
  const pairs = (Array.isArray(all) ? all as RefreshPairLike[] : [])
    .filter(pair => resolvePairKind(pair) !== 'channel')

  await event.reply('🔄 正在异步刷新所有绑定的群组/好友信息...')

  const resolveChats = createChatResolver(event)
  let success = 0
  let fail = 0

  for (const pair of pairs) {
    try {
      const kind = resolvePairKind(pair) === 'friend' ? 'friend' : 'group'
      const qqRoomId = String(pair.qqRoomId)
      const tgChatId = Number(pair.tgChatId)
      if (!Number.isFinite(tgChatId)) {
        fail++
        continue
      }

      const displayName = await resolveQqDisplayName((event as { qq?: unknown }).qq, kind, qqRoomId, pair.qqDisplayName)
      if (!displayName) {
        fail++
        continue
      }

      await persistQqDisplayName(ctx, pair, displayName)

      if (isNameLockedForPair(pair, event, args)) {
        success++
        continue
      }

      const title = kind === 'friend' ? buildFriendTitle(displayName) : buildGroupTitle(displayName)
      const chats = await resolveChats(tgChatId)
      const state = await applyProfileStep(chats, 'editTitle', title)
      if (state === 'ok')
        success++
      else
        fail++
    }
    catch (error) {
      ctx.logger.warn('Failed to refresh pair:', error)
      fail++
    }
  }

  await event.reply(`✅ 刷新完成\n成功: ${success}\n失败: ${fail}\n总计: ${pairs.length}`)
}

const plugin = definePlugin({
  id: 'refresh',
  name: 'Refresh Plugin',
  version: '1.1.0',
  author: 'NapGram Team',
  description: 'Syncs QQ group / QQ friend profile (title, avatar, about) into the bound Telegram chat',

  permissions: {
    instances: [],
  },

  install: async (ctx: PluginContext, _config?: any) => {
    ctx.logger.info('Refresh plugin installed')

    // Command: /refresh
    ctx.command({
      name: 'refresh',
      description: '刷新当前会话的 QQ 侧资料 (群名/好友昵称、头像、群公告)',
      // 会改写绑定会话的标题/头像/简介（群内可见），按管理操作收紧到版主级
      permission: { level: 2 },
      handler: async (event: MessageEvent, args: string[]) => {
        if (event.platform !== 'tg') {
          await event.reply('❌ 此命令仅在 Telegram 端使用')
          return
        }

        const instance = (event as { instance?: { forwardPairs?: { findByTG?: (...args: any[]) => unknown } } }).instance
        const pair = instance?.forwardPairs?.findByTG?.(event.channelId, event.threadId, !event.threadId) as RefreshPairLike | undefined

        if (!pair) {
          await event.reply('❌ 当前聊天未绑定任何 QQ 群或好友')
          return
        }

        try {
          await refreshCurrentPair(ctx, event, pair, args)
        }
        catch (error) {
          ctx.logger.error('Failed to refresh chat profile:', error)
          await event.reply('❌ 刷新过程出错')
        }
      },
    })

    // Command: /refresh_all
    ctx.command({
      name: 'refresh_all',
      description: '刷新所有已绑定的群组/好友标题',
      adminOnly: true,
      handler: async (event: MessageEvent, args: string[]) => {
        if (event.platform !== 'tg') {
          await event.reply('❌ 此命令仅在 Telegram 端使用')
          return
        }

        try {
          await refreshAllPairs(ctx, event, args)
        }
        catch (error) {
          ctx.logger.error('Failed to refresh all:', error)
          await event.reply('❌ 批量刷新失败')
        }
      },
    })
  },

  uninstall: async () => {
  },
})

export default plugin
