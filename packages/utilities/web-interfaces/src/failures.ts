import type { FastifyInstance } from 'fastify'
import { requirePermission } from '@napgram/auth-kit'
import { runtimeFileIO } from '@napgram/runtime-kit'
import { joinPath } from './path-utils.js'
import { env } from './web-deps.js'

/**
 * 转发失败记录 API。
 *
 * 数据来源是 main 侧 `recordFailure()` 落下的 `data/failures/<YYYY-MM-DD>.jsonl`
 * （一行一条、正文只留前 100 字）。这里只读：
 *  ① 按日期文件名倒序扫文件；
 *  ② 文件内从尾部往前读（追加写，越靠后越新）；
 *  ③ 汇总后按 `ts` 倒序，`limit` 截断。
 * 供管理端「图没过来」自查，不用再翻整份运行日志。
 *
 *   GET /api/admin/failures?limit=50&since=<iso>
 */

export interface FailureLogRecord {
  ts: string
  instanceId: number | string | null
  pairId: number | string | null
  direction: 'tg2qq' | 'qq2tg'
  code: string | null
  message: string | null
  summary: string | null
  srcMsgId?: string
  /** 同一节流键在上一次落盘后被吞掉的条数。 */
  suppressed?: number
}

/**
 * 目录名与文件名规则必须与写入侧
 * `main/src/shared/utils/failureLog.ts` 的 `FAILURE_LOG_DIRNAME` /
 * `FAILURE_LOG_FILE_RE` 一致。
 *
 * 本包是独立发包的叶子包（`publishConfig` 会单独发 npm），既不能反向 import
 * app 侧源码，app 侧也没有本包的依赖链接，两边无法共享模块；所以这里只镜像
 * 这两个字面量，一致性由 main 侧
 * `shared/utils/__tests__/failureLog.test.ts` 的漂移校验守住。
 */
const FAILURE_LOG_DIRNAME = 'failures'
const FAILURE_LOG_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

/** 与写入侧同一口径：文件名倒序（新的一天在前）。 */
function compareFileNamesDesc(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0
}

/** 与写入侧同一口径：`ts` 倒序（新的在前）；解析不出的 ts 视为最旧。 */
function compareRecordsDesc(a: { ts?: string | null }, b: { ts?: string | null }): number {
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

/** 落日志的最小接口：传 fastify.log 即可，测试里可以传 undefined。 */
type FailureLogDebug = (context: Record<string, unknown>, message: string) => void

function resolveLimit(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0)
    return DEFAULT_LIMIT
  return Math.min(Math.floor(parsed), MAX_LIMIT)
}

function resolveSince(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim())
    return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseRecord(line: string, debug?: FailureLogDebug): FailureLogRecord | undefined {
  if (!line.trim())
    return undefined
  try {
    const parsed = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ts !== 'string')
      return undefined
    return parsed as FailureLogRecord
  }
  catch (error) {
    // 半行 / 写坏的行：跳过，不影响其它记录。
    debug?.({ error, linePreview: line.slice(0, 120) }, '[failures] 跳过无法解析的记录行')
    return undefined
  }
}

async function listFailureFiles(dir: string, debug?: FailureLogDebug): Promise<string[]> {
  try {
    const names = await runtimeFileIO.readdir(dir)
    return names.filter(name => FAILURE_LOG_FILE_RE.test(name)).sort(compareFileNamesDesc)
  }
  catch (error) {
    // 还没有任何失败记录（目录未创建）：按空结果处理。
    debug?.({ error, dir }, '[failures] 失败记录目录不可读，按空结果处理')
    return []
  }
}

async function readFailureRecords(
  dir: string,
  limit: number,
  since: number | undefined,
  debug?: FailureLogDebug,
): Promise<FailureLogRecord[]> {
  const records: FailureLogRecord[] = []
  for (const name of await listFailureFiles(dir, debug)) {
    let content = ''
    try {
      content = await runtimeFileIO.readText(joinPath(dir, name))
    }
    catch (error) {
      debug?.({ error, file: joinPath(dir, name) }, '[failures] 读取失败记录文件失败，跳过该文件')
      continue
    }
    // 追加写：文件尾部最新，从后往前读。
    const lines = content.split('\n')
    for (let index = lines.length - 1; index >= 0; index--) {
      const record = parseRecord(lines[index], debug)
      if (!record)
        continue
      const at = Date.parse(record.ts)
      if (since !== undefined && Number.isFinite(at) && at < since)
        continue
      records.push(record)
      if (records.length >= limit)
        return records.sort(compareRecordsDesc)
    }
  }
  return records.sort(compareRecordsDesc)
}

export default async function (fastify: FastifyInstance) {
  /**
   * GET /api/admin/failures
   * 最近的转发失败记录（倒序）。权限沿用运行日志：logs:read。
   */
  fastify.get('/api/admin/failures', {
    preHandler: requirePermission('logs:read'),
  }, async (request, reply) => {
    const query = (request.query ?? {}) as { limit?: unknown, since?: unknown }
    const limit = resolveLimit(query.limit)
    const since = resolveSince(query.since)
    const debug: FailureLogDebug = (context, message) => {
      fastify.log.debug(context, message)
    }

    try {
      const dir = joinPath(env.DATA_DIR, FAILURE_LOG_DIRNAME)
      const records = await readFailureRecords(dir, limit, since, debug)
      return {
        success: true,
        data: records,
        total: records.length,
        limit,
        since: since !== undefined ? new Date(since).toISOString() : null,
      }
    }
    catch (error) {
      fastify.log.error(error, 'Failed to read failure logs')
      return reply.code(500).send({ success: false, message: 'Failed to read failure logs' })
    }
  })
}
