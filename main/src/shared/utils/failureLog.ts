import type { UnifiedMessage } from '@napgram/message-kit'
import { env } from '@napgram/env-kit'
import { getLogger } from '@napgram/logger-kit'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { joinPath } from './path.js'
import { bunEnv } from './runtime.js'

/**
 * 转发失败的可自查记录。
 *
 * 「图没过来」这种投诉，以前只能翻 jsonl 日志：日志里有 pairId 但没有出口、
 * 没有方向、也没有「正文是什么」。这里把失败单独落一份，一行一条，按天分文件：
 *   data/failures/<YYYY-MM-DD>.jsonl
 *
 * 只记定位问题所需的最小信息：正文只留前 100 字（`summary`），不存全文。
 * 写盘是旁路：任何异常只 warn，绝不影响转发主流程。
 */
export type FailureDirection = 'tg2qq' | 'qq2tg'

export interface FailureLogEntry {
  direction: FailureDirection
  instanceId?: number | string | null
  pairId?: number | string | null
  /** 不可重试错误码（CHANNEL_PRIVATE 等）；可重试失败为 null。 */
  code?: string | null
  /** 错误原文，排查用。 */
  message?: string | null
  /** 正文前 100 字；没有正文时由调用方给一个内容标记。 */
  summary?: string | null
  /** 源消息 id（TG 侧消息 id）；QQ→TG 出口拿不到时省略。 */
  srcMsgId?: string | number | null
  ts?: string
}

export interface FailureLogRecord {
  ts: string
  instanceId: number | string | null
  pairId: number | string | null
  direction: FailureDirection
  code: string | null
  message: string | null
  summary: string | null
  srcMsgId?: string
}

export const FAILURE_LOG_DIRNAME = 'failures'
/** 只保留最近 7 天（今天 + 前 6 天），更早的日期文件在写入时顺手删掉。 */
export const FAILURE_LOG_RETENTION_DAYS = 7
export const FAILURE_SUMMARY_MAX_CHARS = 100

const DAY_MS = 24 * 60 * 60 * 1000
const FAILURE_LOG_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const logger = getLogger('FailureLog')

let formatterCache: { timeZone: string, formatter: Intl.DateTimeFormat } | undefined
/** 写盘串行化：read-modify-write 不能互相覆盖。 */
let writeQueue: Promise<void> = Promise.resolve()

function dateKeyFormatter(): Intl.DateTimeFormat {
  const timeZone = bunEnv?.TZ || 'Asia/Shanghai'
  if (formatterCache?.timeZone !== timeZone) {
    formatterCache = {
      timeZone,
      formatter: new Intl.DateTimeFormat('sv-SE', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }),
    }
  }
  return formatterCache.formatter
}

/** `YYYY-MM-DD`（与日志文件同口径：默认 Asia/Shanghai）。 */
export function failureLogDateKey(at: Date = new Date()): string {
  return dateKeyFormatter().format(at)
}

export function failureLogDir(dataDir: string = env.DATA_DIR): string {
  return joinPath(dataDir, FAILURE_LOG_DIRNAME)
}

/** 正文截断：压平空白后取前 100 个字符（按码点，不切坏 emoji）。 */
export function summarizeFailureText(
  text?: string | null,
  maxChars: number = FAILURE_SUMMARY_MAX_CHARS,
): string | null {
  if (text === undefined || text === null)
    return null
  const flat = String(text).replace(/\s+/g, ' ').trim()
  if (!flat)
    return null
  const chars = Array.from(flat)
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : flat
}

/** 从统一消息里取正文前 100 字；纯图片/文件没有正文时返回 null。 */
export function summarizeUnifiedMessage(message?: Pick<UnifiedMessage, 'content'> | null): string | null {
  const content = message?.content
  if (!Array.isArray(content))
    return null
  const text = content
    .map((segment: any) => (segment?.type === 'text' ? String(segment?.data?.text ?? '') : ''))
    .join('')
  return summarizeFailureText(text)
}

async function listFailureFiles(dir: string): Promise<string[]> {
  try {
    const names = await runtimeFileIO.readdir(dir)
    return names.filter(name => FAILURE_LOG_FILE_RE.test(name)).sort()
  }
  catch {
    // 目录还不存在 / 不可读：没有文件可清。
    return []
  }
}

async function readExisting(filePath: string): Promise<string> {
  try {
    if (!await runtimeFileIO.exists(filePath))
      return ''
    return await runtimeFileIO.readText(filePath)
  }
  catch {
    return ''
  }
}

/**
 * 删除早于保留窗口的日期文件，返回被删掉的文件名。
 * 文件名是 `YYYY-MM-DD.jsonl`，字典序即时间序，不必解析 Date。
 */
export async function cleanupFailureLogs(
  now: Date = new Date(),
  dataDir: string = env.DATA_DIR,
): Promise<string[]> {
  const dir = failureLogDir(dataDir)
  const names = await listFailureFiles(dir)
  if (!names.length)
    return []

  const cutoff = failureLogDateKey(new Date(now.getTime() - (FAILURE_LOG_RETENTION_DAYS - 1) * DAY_MS))
  const removed: string[] = []
  for (const name of names) {
    if (name.slice(0, name.indexOf('.')) >= cutoff)
      continue
    try {
      await runtimeFileIO.unlink(joinPath(dir, name))
      removed.push(name)
    }
    catch (error) {
      logger.warn({ error, file: name }, '[FailureLog] 删除过期失败记录失败（忽略）')
    }
  }
  return removed
}

async function cleanupQuietly(now: Date): Promise<void> {
  try {
    await cleanupFailureLogs(now)
  }
  catch (error) {
    logger.warn({ error }, '[FailureLog] 清理过期失败记录失败（忽略）')
  }
}

async function writeRecord(entry: FailureLogEntry): Promise<void> {
  const now = new Date()
  const record: FailureLogRecord = {
    ts: entry.ts ?? now.toISOString(),
    instanceId: entry.instanceId ?? null,
    pairId: entry.pairId ?? null,
    direction: entry.direction,
    code: entry.code ?? null,
    message: entry.message ?? null,
    summary: summarizeFailureText(entry.summary),
  }
  if (entry.srcMsgId !== undefined && entry.srcMsgId !== null)
    record.srcMsgId = String(entry.srcMsgId)

  const dir = failureLogDir()
  const filePath = joinPath(dir, `${failureLogDateKey(now)}.jsonl`)
  await runtimeFileIO.mkdir(dir, { recursive: true })

  const existing = await readExisting(filePath)
  const head = existing && !existing.endsWith('\n') ? `${existing}\n` : existing
  await runtimeFileIO.write(filePath, `${head}${JSON.stringify(record)}\n`)

  // 每写一条顺手清一次：目录里最多 7 个文件，比单独排定时任务省事。
  await cleanupQuietly(now)
}

/**
 * 记一条转发失败。永不 throw：写不进去只 warn，主流程照旧。
 * 调用方一行 `void recordFailure({...})` 即可。
 */
export function recordFailure(entry: FailureLogEntry): Promise<void> {
  const task = writeQueue
    .then(() => writeRecord(entry), () => writeRecord(entry))
    .catch((error) => {
      logger.warn(
        { error, direction: entry?.direction, pairId: entry?.pairId, instanceId: entry?.instanceId },
        '[FailureLog] 写入失败记录失败（忽略）',
      )
    })
  writeQueue = task
  return task
}
