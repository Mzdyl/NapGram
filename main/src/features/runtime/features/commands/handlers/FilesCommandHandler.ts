import type { UnifiedMessage } from '@napgram/message-kit'
import type { ForwardMap } from '../../../runtime-types.js'
import type { AddTargetCallbackContext } from './AddGroupPickerHandler.js'
import type { CommandContext } from './CommandContext.js'
import type { AddTargetPickerButton } from '../services/AddGroupPicker.js'
import { Buffer } from 'node:buffer'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createTempFile } from '../../../../../infrastructure/temp.js'
import { findReadableNapCatPath, unwrapNapCatPayload } from '../../../../../shared/media/napcat.js'
import { napCatMediaMountRoot } from '../../../../../shared/utils/napcatMedia.js'
import { telegramSend } from '../../../../../shared/utils/index.js'
import { getLogger } from '../../../capabilities/logging.js'
import { parseNonceInstanceId, toInlineKeyboardMarkup } from '../services/AddGroupPicker.js'
import { findPairByTGWithChatType } from '../utils/ForwardPairChatType.js'

const logger = getLogger('FilesCommandHandler')

export const QFILE_CALLBACK_PREFIX = 'qfile'

const PAGE_SIZE = 8
const MAX_SESSIONS = 100
const SESSION_TTL_MS = 30 * 60 * 1000
const MAX_FILE_SIZE_BYTES = 1500 * 1024 * 1024 // 1.5 GB
const LARGE_FILE_GET_FILE_SKIP_BYTES = 32 * 1024 * 1024 // 32 MB
const API_LIST_TIMEOUT_MS = 15_000
const API_GET_FILE_TIMEOUT_MS = 120_000
const HTTP_DOWNLOAD_TIMEOUT_MS = 300_000

export interface GroupFolderItem {
  folder_id: string
  folder_name: string
  total_file_count?: number
  create_time?: number
}

export interface GroupFileItem {
  file_id: string
  file_name: string
  file_size: number
  busid?: number
  upload_time?: number
  modify_time?: number
  uploader_name?: string
}

export interface GroupFileSystemInfo {
  file_count?: number
  limit_count?: number
  used_space?: number
  total_space?: number
}

interface FolderStackFrame {
  folderId?: string
  folderName: string
}

interface FileBrowserSession {
  nonce: string
  groupId: string
  groupName: string
  chatId: string | number | bigint
  threadId?: bigint
  currentFolderId?: string
  currentFolderName: string
  stack: FolderStackFrame[]
  folders: GroupFolderItem[]
  files: GroupFileItem[]
  fsInfo?: GroupFileSystemInfo
  page: number
  navigating?: boolean
  createdAt: number
  expiresAt: number
}

export interface FilesHandlerDeps {
  fetchImpl?: typeof fetch
  createTempFile?: typeof createTempFile
  findReadableNapCatPath?: (filePath: string) => Promise<string | undefined>
  hasLocalNapCatMount?: () => Promise<boolean>
  now?: () => number
}

interface ParsedFileCallback {
  action: 'd' | 'f' | 'p' | 'u' | 'r'
  index: number
  nonce: string
}

function createInstanceNonce(instanceId: number): string {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${instanceId}_${hex}`
}

export function parseFileCallbackData(data: string | null | undefined): ParsedFileCallback | null {
  if (typeof data !== 'string' || !data.startsWith(`${QFILE_CALLBACK_PREFIX}:`))
    return null

  const parts = data.split(':')
  if (parts.length !== 4)
    return null

  const [, action, indexStr, nonce] = parts
  if (!nonce || !/^\d+$/.test(indexStr))
    return null
  if (action !== 'd' && action !== 'f' && action !== 'p' && action !== 'u' && action !== 'r')
    return null

  return {
    action,
    index: Number(indexStr),
    nonce,
  }
}

export function formatBytes(bytes: number | undefined | null): string {
  const value = Number(bytes ?? 0)
  if (!Number.isFinite(value) || value <= 0)
    return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let unitIdx = 0
  while (size >= 1024 && unitIdx < units.length - 1) {
    size /= 1024
    unitIdx++
  }
  return unitIdx === 0 ? `${Math.round(size)} B` : `${size.toFixed(size >= 100 ? 0 : 1)} ${units[unitIdx]}`
}

function truncateLabel(text: string, maxLen: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxLen)
    return trimmed
  return `${trimmed.slice(0, Math.max(1, maxLen - 1))}…`
}

function safeExtFromFilename(filename: string): string {
  const ext = path.extname(filename).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16)
  return ext && ext.startsWith('.') ? ext : '.bin'
}

function normalizeFolderList(raw: unknown): GroupFolderItem[] {
  if (!Array.isArray(raw))
    return []
  const out: GroupFolderItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object')
      continue
    const folderId = String((item as any).folder_id ?? '').trim()
    const folderName = String((item as any).folder_name ?? folderId).trim()
    if (!folderId)
      continue
    out.push({
      folder_id: folderId,
      folder_name: folderName || folderId,
      total_file_count: typeof (item as any).total_file_count === 'number' ? (item as any).total_file_count : undefined,
      create_time: typeof (item as any).create_time === 'number' ? (item as any).create_time : undefined,
    })
  }
  out.sort((a, b) => a.folder_name.localeCompare(b.folder_name, 'zh-CN'))
  return out
}

function normalizeFileList(raw: unknown): GroupFileItem[] {
  if (!Array.isArray(raw))
    return []
  const out: GroupFileItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object')
      continue
    const fileId = String((item as any).file_id ?? '').trim()
    const fileName = String((item as any).file_name ?? fileId).trim()
    if (!fileId)
      continue
    out.push({
      file_id: fileId,
      file_name: fileName || fileId,
      file_size: Number((item as any).file_size ?? 0) || 0,
      busid: typeof (item as any).busid === 'number' ? (item as any).busid : undefined,
      upload_time: typeof (item as any).upload_time === 'number' ? (item as any).upload_time : undefined,
      modify_time: typeof (item as any).modify_time === 'number' ? (item as any).modify_time : undefined,
      uploader_name: typeof (item as any).uploader_name === 'string' ? (item as any).uploader_name : undefined,
    })
  }
  out.sort((a, b) => {
    const timeB = b.modify_time ?? b.upload_time ?? 0
    const timeA = a.modify_time ?? a.upload_time ?? 0
    return timeB - timeA
  })
  return out
}

function toAsyncIterable(streamRes: any): AsyncIterable<any> | undefined {
  if (!streamRes)
    return undefined
  if (streamRes.packets && typeof streamRes.packets[Symbol.asyncIterator] === 'function')
    return streamRes.packets as AsyncIterable<any>
  if (typeof streamRes[Symbol.asyncIterator] === 'function')
    return streamRes as AsyncIterable<any>
  return undefined
}

async function defaultHasLocalNapCatMount(): Promise<boolean> {
  const candidates = [napCatMediaMountRoot(), '/app/.config/QQ']
  for (const dir of candidates) {
    try {
      await fs.promises.access(dir)
      return true
    }
    catch {
      // not mounted
    }
  }
  return false
}

export class FilesCommandHandler {
  private readonly sessions = new Map<string, FileBrowserSession>()
  private readonly fetchImpl: typeof fetch
  private readonly createTempFileFn: typeof createTempFile
  private readonly findReadableNapCatPathFn: (filePath: string) => Promise<string | undefined>
  private readonly hasLocalNapCatMountFn: () => Promise<boolean>
  private readonly now: () => number
  private activeDownloads = 0

  constructor(
    private readonly context: CommandContext,
    deps: FilesHandlerDeps = {},
  ) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch
    this.createTempFileFn = deps.createTempFile ?? createTempFile
    this.findReadableNapCatPathFn = deps.findReadableNapCatPath ?? (filePath => findReadableNapCatPath(filePath))
    this.hasLocalNapCatMountFn = deps.hasLocalNapCatMount ?? defaultHasLocalNapCatMount
    this.now = deps.now ?? (() => Date.now())
  }

  async execute(msg: UnifiedMessage, _args: string[]): Promise<void> {
    if (msg.platform !== 'telegram')
      return

    const threadId = this.context.extractThreadId(msg, [])
    const forwardMap = this.context.instance.forwardPairs as ForwardMap | undefined
    const pair = forwardMap
      ? await findPairByTGWithChatType(forwardMap, msg.chat.id, threadId, true)
      : undefined

    if (!pair || pair.qqChatType !== 'group') {
      await this.sendPlainText(msg.chat.id, '❌ /files 仅支持在已绑定 QQ 群的会话中使用', threadId)
      return
    }

    const groupId = String(pair.qqRoomId)
    const groupName = String(pair.qqDisplayName || groupId)

    try {
      const [{ folders, files }, fsInfo] = await Promise.all([
        this.fetchDirectory(groupId, undefined),
        this.fetchFileSystemInfo(groupId),
      ])

      const session = this.createSession({
        groupId,
        groupName,
        chatId: msg.chat.id,
        threadId,
        currentFolderId: undefined,
        currentFolderName: '根目录',
        stack: [],
        folders,
        files,
        fsInfo,
        page: 0,
      })

      const rendered = this.renderSession(session)
      await this.sendPlainText(msg.chat.id, rendered.text, threadId, rendered.buttons)
    }
    catch (error) {
      logger.warn(error, `[files] Failed to load root files for group ${groupId}`)
      const message = error instanceof Error ? error.message : String(error)
      await this.sendPlainText(msg.chat.id, `❌ 获取群文件列表失败：${message}`, threadId)
    }
  }

  async handleCallback(ctx: AddTargetCallbackContext): Promise<boolean> {
    const parsed = parseFileCallbackData(ctx.dataStr)
    if (!parsed)
      return false

    const nonceInstanceId = parseNonceInstanceId(parsed.nonce)
    if (nonceInstanceId !== undefined && nonceInstanceId !== this.context.instance.id)
      return false

    const session = this.getSession(parsed.nonce)
    if (!session) {
      await this.safeAnswer(ctx, { text: '⌛ 文件列表已过期，请重新发送 /files', alert: true })
      return true
    }

    session.expiresAt = this.now() + SESSION_TTL_MS

    if (parsed.action === 'p') {
      session.page = parsed.index
      const rendered = this.renderSession(session)
      await this.editBrowserMessage(ctx.chatId, ctx.messageId, rendered.text, rendered.buttons)
      await this.safeAnswer(ctx)
      return true
    }

    if (parsed.action === 'd' || parsed.action === 'u' || parsed.action === 'r') {
      if (session.navigating) {
        await this.safeAnswer(ctx, { text: '⏳ 正在加载目录，请稍候…' })
        return true
      }
      session.navigating = true
      try {
        if (parsed.action === 'd') {
          const folder = session.folders[parsed.index]
          if (!folder) {
            await this.safeAnswer(ctx, { text: '❌ 文件夹不存在，请刷新列表', alert: true })
            return true
          }
          try {
            const listing = await this.fetchDirectory(session.groupId, folder.folder_id)
            session.stack.push({
              folderId: session.currentFolderId,
              folderName: session.currentFolderName,
            })
            session.currentFolderId = folder.folder_id
            session.currentFolderName = folder.folder_name
            session.folders = listing.folders
            session.files = listing.files
            session.page = 0
            const rendered = this.renderSession(session)
            await this.editBrowserMessage(ctx.chatId, ctx.messageId, rendered.text, rendered.buttons)
            await this.safeAnswer(ctx)
          }
          catch (error) {
            logger.warn(error, `[files] Failed to open folder ${folder.folder_id}`)
            await this.safeAnswer(ctx, { text: '❌ 打开文件夹失败，请重试', alert: true })
          }
          return true
        }

        if (parsed.action === 'u') {
          const parent = session.stack[session.stack.length - 1]
          const targetFolderId = parent?.folderId
          const targetFolderName = parent?.folderName ?? '根目录'
          try {
            const listing = await this.fetchDirectory(session.groupId, targetFolderId)
            if (session.stack.length > 0) {
              session.stack.pop()
            }
            session.currentFolderId = targetFolderId
            session.currentFolderName = targetFolderName
            session.folders = listing.folders
            session.files = listing.files
            session.page = 0
            const rendered = this.renderSession(session)
            await this.editBrowserMessage(ctx.chatId, ctx.messageId, rendered.text, rendered.buttons)
            await this.safeAnswer(ctx)
          }
          catch (error) {
            logger.warn(error, `[files] Failed to navigate up to folder ${targetFolderId ?? 'root'}`)
            await this.safeAnswer(ctx, { text: '❌ 返回上级失败，请重试', alert: true })
          }
          return true
        }

        if (parsed.action === 'r') {
          try {
            const listing = await this.fetchDirectory(session.groupId, session.currentFolderId)
            session.folders = listing.folders
            session.files = listing.files
            const rendered = this.renderSession(session)
            await this.editBrowserMessage(ctx.chatId, ctx.messageId, rendered.text, rendered.buttons)
            await this.safeAnswer(ctx, { text: '🔄 已刷新' })
          }
          catch (error) {
            logger.warn(error, `[files] Failed to refresh folder ${session.currentFolderId ?? 'root'}`)
            await this.safeAnswer(ctx, { text: '❌ 刷新失败，请重试', alert: true })
          }
          return true
        }
      }
      finally {
        session.navigating = false
      }
    }

    if (parsed.action === 'f') {
      const file = session.files[parsed.index]
      if (!file) {
        await this.safeAnswer(ctx, { text: '❌ 文件不存在，请刷新列表', alert: true })
        return true
      }
      await this.pullAndSendFile(ctx, session, file)
      return true
    }

    return true
  }

  /**
   * 512MB OOM-safe streaming file pull and Telegram upload.
   * Streams HTTP or NapCat download_file_stream chunks straight to a temp file
   * and uploads using `file:<localPath>` so @mtcute streams from disk in 512KB parts.
   */
  private async pullAndSendFile(
    ctx: AddTargetCallbackContext,
    session: FileBrowserSession,
    file: GroupFileItem,
  ): Promise<void> {
    if (file.file_size > MAX_FILE_SIZE_BYTES) {
      await this.safeAnswer(ctx, { text: '❌ 文件超过 1.5GB 上限，无法通过 Bot 发送', alert: true })
      return
    }

    if (this.activeDownloads >= 1) {
      await this.safeAnswer(ctx, { text: '⏳ 当前已有文件正在拉取，请稍后再试', alert: true })
      return
    }

    await this.safeAnswer(ctx, { text: '⏳ 正在拉取文件，请稍候…' })
    this.activeDownloads++

    let tempFile: Awaited<ReturnType<typeof createTempFile>> | undefined
    try {
      tempFile = await this.createTempFileFn({
        prefix: 'qfile-',
        postfix: safeExtFromFilename(file.file_name),
      })
      let localPath: string | undefined

      // Path 1: get_group_file_url -> streaming HTTP download straight to disk
      const directUrl = await this.fetchGroupFileUrl(session.groupId, file)
      if (directUrl) {
        try {
          const bytesWritten = await this.streamHttpToFile(directUrl, tempFile.path)
          if (bytesWritten > 0) {
            localPath = tempFile.path
          }
        }
        catch (error) {
          logger.warn(error, `[files] Path 1 HTTP stream failed for ${file.file_name}, trying fallback`)
        }
      }

      // Path 2 (fallback): get_file local zero-copy path OR download_file_stream chunk-by-chunk
      if (!localPath) {
        const shouldSkipGetFile = file.file_size > LARGE_FILE_GET_FILE_SKIP_BYTES
          && !(await this.hasLocalNapCatMountFn())

        if (!shouldSkipGetFile) {
          const fileRes = await this.fetchGetFile(file.file_id)
          const remoteFilePath = typeof fileRes?.file === 'string' ? fileRes.file : undefined
          if (remoteFilePath && remoteFilePath.startsWith('/')) {
            const readable = await this.findReadableNapCatPathFn(remoteFilePath)
            if (readable) {
              localPath = readable
            }
          }

          if (!localPath) {
            const fallbackUrl = typeof fileRes?.url === 'string' && /^https?:\/\//i.test(fileRes.url)
              ? fileRes.url
              : undefined
            if (fallbackUrl && fallbackUrl !== directUrl) {
              try {
                const bytesWritten = await this.streamHttpToFile(fallbackUrl, tempFile.path)
                if (bytesWritten > 0) {
                  localPath = tempFile.path
                }
              }
              catch (error) {
                logger.debug(error, `[files] get_file URL fallback failed for ${file.file_name}`)
              }
            }
          }
        }

        if (!localPath) {
          const bytesWritten = await this.streamNapCatFileToDisk(file.file_id, tempFile.path)
          if (bytesWritten > 0) {
            localPath = tempFile.path
          }
        }
      }

      if (!localPath) {
        await this.sendPlainText(
          session.chatId,
          `❌ 拉取文件失败：${file.file_name}（无法获取下载链接或文件流）`,
          session.threadId,
        )
        return
      }

      // CRITICAL: prefix with `file:` so @mtcute streams from disk in 512KB parts
      // instead of treating a bare `/path` as a Telegram `file_id`.
      await this.context.tgBot.client.sendMedia(
        telegramSend.normalizeTelegramChatId(session.chatId) as any,
        { type: 'document', file: `file:${localPath}`, fileName: file.file_name } as any,
        {
          ...telegramSend.applyTelegramReplyTo({}, session.threadId ? Number(session.threadId) : undefined),
          caption: `📄 ${file.file_name} (${formatBytes(file.file_size)})`,
        } as any,
      )
    }
    catch (error) {
      logger.warn(error, `[files] pullAndSendFile failed for ${file.file_name}`)
      const message = error instanceof Error ? error.message : String(error)
      await this.sendPlainText(
        session.chatId,
        `❌ 发送文件失败：${file.file_name}\n原因：${message}`,
        session.threadId,
      )
    }
    finally {
      try {
        await tempFile?.cleanup()
      }
      finally {
        this.activeDownloads = Math.max(0, this.activeDownloads - 1)
      }
    }
  }

  private async streamHttpToFile(url: string, targetPath: string): Promise<number> {
    const response = await this.fetchImpl(url, {
      signal: AbortSignal.timeout(HTTP_DOWNLOAD_TIMEOUT_MS),
    })
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`)
    }

    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (contentLength > MAX_FILE_SIZE_BYTES) {
      await response.body.cancel().catch(() => {})
      throw new Error('文件超过 1.5GB 上限')
    }

    const reader = response.body.getReader()
    const fh = await fs.promises.open(targetPath, 'w')
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        if (!value || value.byteLength === 0)
          continue
        totalBytes += value.byteLength
        if (totalBytes > MAX_FILE_SIZE_BYTES) {
          await reader.cancel().catch(() => {})
          throw new Error('文件超过 1.5GB 上限')
        }
        await fh.write(value)
      }
      return totalBytes
    }
    finally {
      reader.releaseLock()
      await fh.close()
    }
  }

  private async streamNapCatFileToDisk(fileId: string, targetPath: string): Promise<number> {
    const naplink: any = (this.context.qqClient as any)?.client
    const streamRes
      = typeof naplink?.callStream === 'function'
        ? naplink.callStream('download_file_stream', { file: fileId, chunk_size: 65536 }, { timeout: API_GET_FILE_TIMEOUT_MS })
        : typeof naplink?.apiClient?.callStream === 'function'
          ? naplink.apiClient.callStream('download_file_stream', { file: fileId, chunk_size: 65536 }, { timeout: API_GET_FILE_TIMEOUT_MS })
          : typeof naplink?.api?.downloadFileStream === 'function'
            ? naplink.api.downloadFileStream(fileId, { chunkSize: 65536 })
            : undefined

    if (streamRes && typeof (streamRes as any).result?.catch === 'function') {
      (streamRes as any).result.catch(() => {})
    }

    const packets = toAsyncIterable(streamRes)
    if (!packets)
      return 0

    const fh = await fs.promises.open(targetPath, 'w')
    let totalBytes = 0
    try {
      for await (const packet of packets) {
        if (packet?.type === 'error' || packet?.data_type === 'error') {
          const errMsg = packet?.message || packet?.error || packet?.data || 'NapCat file stream error'
          throw new Error(typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg))
        }
        if (packet?.data_type === 'file_chunk' && typeof packet.data === 'string' && packet.data.length > 0) {
          const chunk = Buffer.from(packet.data, 'base64')
          if (chunk.byteLength === 0)
            continue
          totalBytes += chunk.byteLength
          if (totalBytes > MAX_FILE_SIZE_BYTES) {
            throw new Error('文件超过 1.5GB 上限')
          }
          await fh.write(chunk)
        }
      }
      return totalBytes
    }
    finally {
      try {
        (packets as any)?.close?.()
      }
      catch {
        // ignore close errors
      }
      await fh.close()
    }
  }

  private async fetchDirectory(
    groupId: string,
    folderId?: string,
  ): Promise<{ folders: GroupFolderItem[], files: GroupFileItem[] }> {
    const qq: any = this.context.qqClient as any
    let raw: any

    if (folderId) {
      if (typeof qq.callApiWithOptions === 'function') {
        raw = await qq.callApiWithOptions(
          'get_group_files_by_folder',
          { group_id: groupId, folder_id: folderId, folder: folderId, file_count: 200 },
          { timeoutMs: API_LIST_TIMEOUT_MS, retries: 0 },
        )
      }
      else if (typeof qq.getGroupFilesByFolder === 'function') {
        raw = await qq.getGroupFilesByFolder(groupId, folderId)
      }
    }
    else {
      if (typeof qq.callApiWithOptions === 'function') {
        raw = await qq.callApiWithOptions(
          'get_group_root_files',
          { group_id: groupId, file_count: 200 },
          { timeoutMs: API_LIST_TIMEOUT_MS, retries: 0 },
        )
      }
      else if (typeof qq.getGroupRootFiles === 'function') {
        raw = await qq.getGroupRootFiles(groupId)
      }
    }

    const payload = unwrapNapCatPayload(raw)
    return {
      folders: normalizeFolderList(payload?.folders),
      files: normalizeFileList(payload?.files),
    }
  }

  private async fetchFileSystemInfo(groupId: string): Promise<GroupFileSystemInfo | undefined> {
    const qq: any = this.context.qqClient as any
    try {
      let raw: any
      if (typeof qq.callApiWithOptions === 'function') {
        raw = await qq.callApiWithOptions(
          'get_group_file_system_info',
          { group_id: groupId },
          { timeoutMs: API_LIST_TIMEOUT_MS, retries: 0 },
        )
      }
      else if (typeof qq.getGroupFileSystemInfo === 'function') {
        raw = await qq.getGroupFileSystemInfo(groupId)
      }
      const payload = unwrapNapCatPayload(raw)
      if (!payload || typeof payload !== 'object')
        return undefined
      return {
        file_count: typeof payload.file_count === 'number' ? payload.file_count : undefined,
        limit_count: typeof payload.limit_count === 'number' ? payload.limit_count : undefined,
        used_space: typeof payload.used_space === 'number' ? payload.used_space : undefined,
        total_space: typeof payload.total_space === 'number' ? payload.total_space : undefined,
      }
    }
    catch {
      return undefined
    }
  }

  private async fetchGroupFileUrl(groupId: string, file: GroupFileItem): Promise<string | undefined> {
    const qq: any = this.context.qqClient as any
    try {
      let raw: any
      if (typeof qq.callApiWithOptions === 'function') {
        raw = await qq.callApiWithOptions(
          'get_group_file_url',
          {
            group_id: groupId,
            file_id: file.file_id,
            ...(file.busid !== undefined ? { busid: file.busid } : {}),
          },
          { timeoutMs: API_LIST_TIMEOUT_MS, retries: 0 },
        )
      }
      else if (typeof qq.getGroupFileUrl === 'function') {
        raw = await qq.getGroupFileUrl(groupId, file.file_id, file.busid)
      }
      const payload = unwrapNapCatPayload(raw)
      const url = typeof payload === 'string' ? payload : payload?.url
      return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : undefined
    }
    catch (error) {
      logger.debug(error, `[files] get_group_file_url failed for ${file.file_id}`)
      return undefined
    }
  }

  private async fetchGetFile(fileId: string): Promise<Record<string, any> | undefined> {
    const qq: any = this.context.qqClient as any
    try {
      let raw: any
      if (typeof qq.callApiWithOptions === 'function') {
        raw = await qq.callApiWithOptions(
          'get_file',
          { file: fileId },
          { timeoutMs: API_GET_FILE_TIMEOUT_MS, retries: 0 },
        )
      }
      else if (typeof qq.getFile === 'function') {
        raw = await qq.getFile(fileId, { timeoutMs: API_GET_FILE_TIMEOUT_MS, retries: 0 })
      }
      const payload = unwrapNapCatPayload(raw)
      return payload && typeof payload === 'object' ? payload : undefined
    }
    catch (error) {
      logger.debug(error, `[files] get_file failed for ${fileId}`)
      return undefined
    }
  }

  private renderSession(session: FileBrowserSession): { text: string, buttons: AddTargetPickerButton[][] } {
    type Entry
      = | { kind: 'folder', idx: number, folder: GroupFolderItem }
        | { kind: 'file', idx: number, file: GroupFileItem }

    const entries: Entry[] = [
      ...session.folders.map((folder, idx): Entry => ({ kind: 'folder', idx, folder })),
      ...session.files.map((file, idx): Entry => ({ kind: 'file', idx, file })),
    ]

    const totalPages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE))
    const page = Math.min(Math.max(0, Math.trunc(session.page)), totalPages - 1)
    session.page = page

    const slice = entries.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
    const buttons: AddTargetPickerButton[][] = slice.map((entry) => {
      if (entry.kind === 'folder') {
        return [{
          text: `📁 ${truncateLabel(entry.folder.folder_name, 36)}`,
          data: `${QFILE_CALLBACK_PREFIX}:d:${entry.idx}:${session.nonce}`,
        }]
      }
      return [{
        text: `📄 ${truncateLabel(entry.file.file_name, 28)} (${formatBytes(entry.file.file_size)})`,
        data: `${QFILE_CALLBACK_PREFIX}:f:${entry.idx}:${session.nonce}`,
      }]
    })

    if (totalPages > 1) {
      const navRow: AddTargetPickerButton[] = []
      if (page > 0) {
        navRow.push({ text: '⬅️ 上一页', data: `${QFILE_CALLBACK_PREFIX}:p:${page - 1}:${session.nonce}` })
      }
      if (page < totalPages - 1) {
        navRow.push({ text: '➡️ 下一页', data: `${QFILE_CALLBACK_PREFIX}:p:${page + 1}:${session.nonce}` })
      }
      if (navRow.length > 0)
        buttons.push(navRow)
    }

    const actionRow: AddTargetPickerButton[] = []
    if (session.stack.length > 0) {
      actionRow.push({ text: '⬆️ 返回上级', data: `${QFILE_CALLBACK_PREFIX}:u:0:${session.nonce}` })
    }
    actionRow.push({ text: '🔄 刷新', data: `${QFILE_CALLBACK_PREFIX}:r:0:${session.nonce}` })
    buttons.push(actionRow)

    const breadcrumb = [...session.stack.map(f => f.folderName), session.currentFolderName].join(' / ')
    const lines = [
      `📂 群文件：${session.groupName}（${session.groupId}）`,
      `📍 路径：${breadcrumb}`,
    ]
    if (session.fsInfo && (session.fsInfo.total_space || session.fsInfo.limit_count)) {
      const spacePart = session.fsInfo.total_space
        ? `${formatBytes(session.fsInfo.used_space)} / ${formatBytes(session.fsInfo.total_space)}`
        : ''
      const countPart = session.fsInfo.limit_count
        ? `${session.fsInfo.file_count ?? 0}/${session.fsInfo.limit_count}`
        : ''
      lines.push(`💾 容量：${[spacePart, countPart ? `(${countPart})` : ''].filter(Boolean).join(' ')}`)
    }
    lines.push(`共 ${session.folders.length} 个文件夹，${session.files.length} 个文件（第 ${page + 1}/${totalPages} 页）`)
    if (entries.length === 0) {
      lines.push('（当前目录暂无文件）')
    }

    return { text: lines.join('\n'), buttons }
  }

  private createSession(input: Omit<FileBrowserSession, 'nonce' | 'createdAt' | 'expiresAt'>): FileBrowserSession {
    this.pruneSessions()
    const now = this.now()
    const session: FileBrowserSession = {
      ...input,
      nonce: createInstanceNonce(this.context.instance.id),
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    }
    this.sessions.set(session.nonce, session)
    return session
  }

  private getSession(nonce: string): FileBrowserSession | undefined {
    const session = this.sessions.get(nonce)
    if (!session)
      return undefined
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(nonce)
      return undefined
    }
    return session
  }

  private pruneSessions(): void {
    const now = this.now()
    for (const [nonce, session] of this.sessions) {
      if (session.expiresAt <= now)
        this.sessions.delete(nonce)
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next()
      if (oldest.done)
        break
      this.sessions.delete(oldest.value)
    }
  }

  private async sendPlainText(
    chatId: string | number | bigint,
    text: string,
    threadId?: bigint | number,
    buttons?: AddTargetPickerButton[][],
  ): Promise<void> {
    const normalizedChatId = telegramSend.normalizeTelegramChatId(chatId)
    const params: Record<string, any> = {
      ...telegramSend.buildTelegramTextSendParams(threadId),
    }
    if (buttons && buttons.length > 0) {
      params.replyMarkup = toInlineKeyboardMarkup(buttons)
    }
    await this.context.tgBot.sendText(normalizedChatId, text, params)
  }

  private async editBrowserMessage(
    chatId: string | number | bigint,
    messageId: number,
    text: string,
    buttons: AddTargetPickerButton[][],
  ): Promise<void> {
    try {
      await this.context.tgBot.client.editMessage({
        chatId: telegramSend.normalizeTelegramChatId(chatId) as any,
        message: messageId,
        text,
        replyMarkup: toInlineKeyboardMarkup(buttons),
      })
    }
    catch (error) {
      logger.warn(error, `[files] Failed to edit browser message ${messageId} in ${chatId}`)
    }
  }

  private async safeAnswer(
    ctx: AddTargetCallbackContext,
    params?: { text?: string, alert?: boolean },
  ): Promise<void> {
    try {
      await ctx.answer(params)
    }
    catch (error) {
      logger.debug(error, '[files] answerCallbackQuery failed')
    }
  }
}
