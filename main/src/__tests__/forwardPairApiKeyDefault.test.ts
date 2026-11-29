import { describe, expect, it } from 'bun:test'

/**
 * 回归：把 SQL 函数写进 `DEFAULT '...'` 字符串字面量。
 *
 * 0000 迁移里三列都中招，落库后默认值是文本 `gen_random_uuid()`：
 *
 *   ForwardPair.apiKey   → ForwardPair_apiKey_key   「Pair already exists」
 *   ForwardMultiple.id   → ForwardMultiple_pkey     合并转发每条都炸
 *   AdminSession.id      → AdminSession_pkey        第二条会话起冲突
 *
 * 应用层自己生成了 UUID 才让这个问题潜伏到现在。这个文件把三列都钉死：
 * 新建库（0000）与已上线库（0008）两条路径都必须是函数调用。
 */

const mainDir = new URL('../../', import.meta.url)
const repoDir = new URL('../../../', import.meta.url)
const drizzleDir = new URL('tools/drizzle/', mainDir)
const schemaPath = new URL('packages/clients/database/src/schema/main.ts', repoDir)

const readSql = async (name: string) => await Bun.file(new URL(name, drizzleDir)).text()

/** 只留可执行语句：注释里提到旧写法是应该的，不能当作命中。 */
const stripLineComments = (sql: string) => sql
  .split('\n')
  .filter(line => !line.trimStart().startsWith('--'))
  .join('\n')

/** 三处必须被修掉的列默认值。 */
const FUNCTION_DEFAULTS = [
  { table: 'ForwardPair', column: 'apiKey', ddl: '"apiKey" text DEFAULT gen_random_uuid() NOT NULL' },
  { table: 'ForwardMultiple', column: 'id', ddl: '"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL' },
  { table: 'AdminSession', column: 'id', ddl: '"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL' },
] as const

describe('gen_random_uuid() 列默认值', () => {
  it('0008 迁移覆盖三列，并修正已被污染的行', async () => {
    const sql = stripLineComments(await readSql('0008_forward_pair_api_key_default.sql'))

    for (const { table, column } of FUNCTION_DEFAULTS) {
      expect(sql).toContain(`ALTER TABLE "${table}" ALTER COLUMN "${column}" SET DEFAULT gen_random_uuid();`)
      expect(sql).toContain(`WHERE "${column}" = 'gen_random_uuid()'`)
    }
    // 不允许任何一列再写回字面量默认值
    expect(sql).not.toMatch(/DEFAULT\s+'gen_random_uuid\(\)'/)
  })

  it('0000 建库脚本三列都写函数调用', async () => {
    const sql = stripLineComments(await readSql('0000_futuristic_tarot.sql'))

    expect(sql.match(/"id" text PRIMARY KEY DEFAULT gen_random_uuid\(\) NOT NULL/g)).toHaveLength(2)
    expect(sql).toContain('"apiKey" text DEFAULT gen_random_uuid() NOT NULL')
    expect(sql).not.toMatch(/DEFAULT\s+'gen_random_uuid\(\)'/)
    // 唯一索引还在：字面量默认值就是撞在这里
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "ForwardPair_apiKey_key" ON "ForwardPair" USING btree ("apiKey");')
  })

  it('journal 与 snapshot 与 0008 保持一致', async () => {
    const journal: { entries: { idx: number, tag: string }[] } = await Bun.file(new URL('meta/_journal.json', drizzleDir)).json()
    // 0008 不必是最后一条：后续迁移（如 0009 的补拉水位表）会接在它后面。
    const entry = journal.entries.find(entry => entry.tag === '0008_forward_pair_api_key_default')

    expect(entry).toBeDefined()
    expect(entry?.idx).toBe(journal.entries.findIndex(item => item === entry))
    expect(journal.entries.map(entry => entry.idx)).toEqual(journal.entries.map((_, index) => index))

    const snapshot: any = await Bun.file(new URL('meta/0008_snapshot.json', drizzleDir)).json()
    for (const { table, column } of FUNCTION_DEFAULTS)
      expect(snapshot.tables[`public.${table}`].columns[column].default).toBe('gen_random_uuid()')
  })

  it('drizzle schema 三列都用 sql 模板', async () => {
    const schema = await Bun.file(schemaPath).text()

    expect(schema).toContain('apiKey: text(\'apiKey\').default(sql`gen_random_uuid()`).notNull()')
    expect(schema.match(/id: text\('id'\)\.primaryKey\(\)\.default\(sql`gen_random_uuid\(\)`\)/g)).toHaveLength(2)
  })

  it('schema 里没有其它把函数写成字符串的默认值', async () => {
    const schema = await Bun.file(schemaPath).text()

    // 只认 `default('...()')` 这种带括号的函数式字面量；'' / 'group' / '{}'::jsonb 这类合法字面量不算。
    const offenders = [...schema.matchAll(/\.default\((['"])[^'"\n]*\([^)'"\n]*\)[^'"\n]*\1\)/g)]
      .map(match => match[0])
    expect(offenders).toEqual([])
  })

  it('命令行绑定路径仍然显式传 apiKey', async () => {
    const source = await Bun.file(new URL(
      'src/features/runtime/features/commands/utils/ForwardPairChatType.ts',
      mainDir,
    )).text()

    expect(source).toContain('"apiKey"')
    expect(source).toContain('${crypto.randomUUID()}')
  })
})
