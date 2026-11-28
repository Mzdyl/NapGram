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
 *
 * 三条约定：
 *  ① 追加写：每条只 append 一行，不再 read-modify-write 整份文件（旧实现是 O(N²)）；
 *  ② 节流：同一 `(instanceId, pairId, direction, code)` 在 10 分钟内只落一条，
 *     被吞掉的条数累计在内存里，下一次真正落盘时写成 `suppressed: N`，信息不丢；
 *  ③ 旁路：任何异常只 warn/debug，绝不影响转发主流程；返回值只表达「落盘成功/失败」。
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
  /** 本次落盘之前，同一节流键被吞掉的条数（>0 才写进记录）。 */
  suppressed?: number
}

// ─────────────────────────────────────────────────────────────────────────────
// 失败记录的「单一事实来源」：目录名、文件名规则、路径拼接、排序口径都只在这里定义。
// 读取侧 packages/utilities/web-interfaces/src/failures.ts 是独立发包的叶子包，
// 不能反向 import app 侧源码，所以它镜像这几个常量 —— 由
// shared/utils/__tests__/failureLog.test.ts 里的漂移校验钉住两边一致。
// ─────────────────────────────────────────────────────────────────────────────
export const FAILURE_LOG_DIRNAME = 'failures'
export const FAILURE_LOG_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
/** 只保留最近 7 天（今天 + 前 6 天），更早的日期文件在写入时顺手删掉。 */
export const FAILURE_LOG_RETENTION_DAYS = 7
export const FAILURE_SUMMARY_MAX_CHARS = 100
/** 同一 `(instanceId, pairId, direction, code)` 在这个窗口内只记一条。 */
export const FAILURE_LOG_THROTTLE_WINDOW_MS = 10 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000
/** 节流表超过这个规模就顺手清理窗口外的键，避免长期运行无限增长。 */
const THROTTLE_PRUNE_THRESHOLD = 512
const logger = getLogger('FailureLog')

let formatterCache: { timeZone: string, formatter: Intl.DateTimeFormat } | undefined
/** 写盘串行化：追加 + 节流计数 + 清理都要按调用顺序生效。 */
let writeQueue: Promise<void> = Promise.resolve()

interface ThrottleBucket {
  /** 上一次真正落盘的时间（ms）。 */
  lastWriteAt: number
  /** 上次落盘之后被节流掉的次数。 */
  suppressed: number
}

/** 节流状态：key = (instanceId, pairId, direction, code)。 */
const throttleBuckets = new Map<string, ThrottleBucket>()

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

/** 失败记录目录：`<DATA_DIR>/failures`。 */
export function failureLogDir(dataDir: string = env.DATA_DIR): string {
  return joinPath(dataDir, FAILURE_LOG_DIRNAME)
}

/** 某一天的失败记录文件：`<DATA_DIR>/failures/<YYYY-MM-DD>.jsonl`。 */
export function failureLogFilePath(dateKey: string = failureLogDateKey(), dataDir: string = env.DATA_DIR): string {
  return joinPath(failureLogDir(dataDir), `${dateKey}.jsonl`)
}

/** 唯一的文件名排序口径：倒序（新的一天在前）。 */
export function compareFailureLogFileNames(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0
}

export function sortFailureLogFileNames(names: readonly string[]): string[] {
  return [...names].sort(compareFailureLogFileNames)
}

/** 唯一的记录排序口径：`ts` 倒序（新的在前）；解析不出的 ts 视为最旧。 */
export function compareFailureLogRecords(a: { ts?: string | null }, b: { ts?: string | null }): number {
  const at = Date.parse(String(a?.ts ?? ''))
  const bt = Date.parse(String(b?.ts ?? ''))
  const aOk = Number.isFinite(at)
  const bOk = Number.isFinite(bt)
  if (aOk && bOk)
    return at === bt ? 0 : bt - at
  if (aOk !== bOk)
    return aOk ? -1 : 1
  return 0
}

export function sortFailureLogRecords<T extends { ts?: string | null }>(records: readonly T[]): T[] {
  return [...records].sort(compareFailureLogRecords)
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
    return sortFailureLogFileNames(names.filter(name => FAILURE_LOG_FILE_RE.test(name)))
  }
  catch (error) {
    // 目录还没建（第一条失败还没写）/ 不可读：没有文件可清。
    logger.debug({ error, dir }, '[FailureLog] 读取失败记录目录失败（按空目录处理）')
    return []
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
      logger.warn({ error, file: name, dir }, '[FailureLog] 删除过期失败记录失败（忽略）')
    }
  }
  return removed
}

async function cleanupQuietly(now: Date): Promise<void> {
  try {
    await cleanupFailureLogs(now)
  }
  catch (error) {
    logger.warn({ error, ts: now.toISOString() }, '[FailureLog] 清理过期失败记录失败（忽略）')
  }
}

/**
 * 追加一行到日期文件。
 *
 * runtime-kit 只有 `openWrite`（它会先 unlink 再写，等于截断），没有追加原语；
 * 而「读全量 → 拼一行 → 重写全量」正是要修掉的 O(N²)。
 * 这里用 `tee -a` 把一行交给文件，单条 O(1)，已有内容原样保留。
 */
async function appendLine(filePath: string, line: string): Promise<void> {
  const proc = Bun.spawn(['tee', '-a', filePath], {
    stdin: new Blob([line]),
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const exitCode = await proc.exited
  if (exitCode !== 0) {
    let detail = ''
    try {
      detail = (await new Response(proc.stderr).text()).trim()
    }
    catch (error) {
      logger.debug({ error, filePath }, '[FailureLog] 读取追加失败的原因失败（忽略）')
    }
    throw new Error(`append failed (exit ${exitCode}) ${filePath}${detail ? `: ${detail}` : ''}`)
  }
}

function throttleKeyOf(entry: FailureLogEntry): string {
  // JSON 化元组：数字 / 字符串 / null 不会互相粘成同一个键。
  return JSON.stringify([
    entry.instanceId ?? null,
    entry.pairId ?? null,
    entry.direction ?? null,
    entry.code ?? null,
  ])
}

/** 清空节流状态（测试与运维手动重置用）。 */
export function resetFailureLogThrottle(): void {
  throttleBuckets.clear()
}

function pruneThrottleBuckets(nowMs: number): void {
  if (throttleBuckets.size < THROTTLE_PRUNE_THRESHOLD)
    return
  for (const [key, bucket] of throttleBuckets) {
    if (nowMs - bucket.lastWriteAt >= FAILURE_LOG_THROTTLE_WINDOW_MS)
      throttleBuckets.delete(key)
  }
}

async function writeRecord(entry: FailureLogEntry): Promise<boolean> {
  const nowMs = Date.now()
  const key = throttleKeyOf(entry)
  const bucket = throttleBuckets.get(key)

  // 窗口内重复：不落盘，只把次数记在内存里，等下一次真正写入时一起带上。
  if (bucket && nowMs - bucket.lastWriteAt < FAILURE_LOG_THROTTLE_WINDOW_MS) {
    bucket.suppressed += 1
    logger.debug({
      direction: entry.direction,
      instanceId: entry.instanceId ?? null,
      pairId: entry.pairId ?? null,
      code: entry.code ?? null,
      suppressed: bucket.suppressed,
    }, '[FailureLog] 同一错误在节流窗口内重复，本次不落盘')
    return true
  }

  const now = new Date(nowMs)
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
  if (bucket && bucket.suppressed > 0)
    record.suppressed = bucket.suppressed

  const dir = failureLogDir()
  const filePath = failureLogFilePath(failureLogDateKey(now), env.DATA_DIR)
  await runtimeFileIO.mkdir(dir, { recursive: true })
  await appendLine(filePath, `${JSON.stringify(record)}\n`)

  throttleBuckets.set(key, { lastWriteAt: nowMs, suppressed: 0 })
  pruneThrottleBuckets(nowMs)

  // 每写一条顺手清一次：目录里最多 7 个文件，比单独排定时任务省事。
  await cleanupQuietly(now)
  return true
}

/**
 * 记一条转发失败。永不 throw，绝不影响主流程。
 * 调用方一行 `void recordFailure({...})` 即可；需要知道落盘结果时才看返回值：
 *  - `true`  → 已写进文件，或按 10 分钟窗口正常节流（信息已计入下一次的 suppressed）；
 *  - `false` → 写盘失败（目录/权限/磁盘），已 warn 过，主流程照旧。
 */
export function recordFailure(entry: FailureLogEntry): Promise<boolean> {
  const task = writeQueue
    .then(() => writeRecord(entry), () => writeRecord(entry))
    .catch((error) => {
      logger.warn({
        error,
        direction: entry?.direction,
        pairId: entry?.pairId,
        instanceId: entry?.instanceId,
        code: entry?.code,
      }, '[FailureLog] 写入失败记录失败（主流程不受影响）')
      return false
    })
  writeQueue = task.then(() => {}, () => {})
  return task
}
