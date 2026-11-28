import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'bun:test'

/**
 * 结构守卫：媒体流水线的依赖方向。
 *
 * 这不是功能测试，而是把「两条并行流水线」这个技术债钉死 —— 一旦有人把
 * `MediaFeature` 重新 import 回 senders，或者在底包里 import 业务层，这里就红。
 *
 * 改造前的环（用 import 图跑出来的实际路径）：
 *   features/MediaFeature.ts
 *     → features/runtime/runtime-types.ts
 *     → domain/models/Instance.ts            （import 了 features/runtime 的 barrel）
 *     → features/runtime/index.ts            （barrel）
 *     → features/runtime/runtime.ts
 *     → features/runtime/features/forward/ForwardFeature.ts
 *     → features/runtime/features/forward/senders/mediaSource.ts
 *     → features/MediaFeature.ts             （回到起点）
 */

const SRC = resolve(import.meta.dir, '../../..')
const MEDIA_KIT = join(SRC, 'shared/media')
const SENDERS = join(SRC, 'features/runtime/features/forward/senders')

/** 底包可以依赖的东西：同一层（shared）与外部包 —— 绝不向业务层要东西。 */
const FORBIDDEN_IN_MEDIA_KIT = [
  /(^|\/)features\//,
  /(^|\/)domain\//,
  /(^|\/)capabilities\//,
  /(^|\/)infrastructure\//,
  /runtime-types\.js$/,
]

/** sender 侧不允许再出现的直接耦合。 */
const FORBIDDEN_IN_SENDERS = [
  /features\/MediaFeature\.js$/,
  /(^|\/)MediaFeature\.js$/,
]

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry !== '__tests__' && entry !== 'node_modules')
        walk(full, out)
      continue
    }
    if (entry.endsWith('.ts'))
      out.push(full)
  }
  return out
}

function importSpecifiers(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const specs: string[] = []
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]*?\sfrom\s+)?['"]([^'"]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source))) specs.push(match[1])
  return specs
}

describe('media pipeline layering', () => {
  it('shared/media 只依赖 shared/*、外部包与 node 内置（无业务层 import）', () => {
    const offenders: string[] = []
    for (const file of walk(MEDIA_KIT)) {
      for (const spec of importSpecifiers(file)) {
        if (!spec.startsWith('.'))
          continue
        if (FORBIDDEN_IN_MEDIA_KIT.some(re => re.test(spec)))
          offenders.push(`${relative(SRC, file)} -> ${spec}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('forward/senders 不再 import MediaFeature（环已断）', () => {
    const offenders: string[] = []
    for (const file of walk(SENDERS)) {
      for (const spec of importSpecifiers(file)) {
        if (FORBIDDEN_IN_SENDERS.some(re => re.test(spec)))
          offenders.push(`${relative(SRC, file)} -> ${spec}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('两个方向的唯一入口都在底包里各有一个', async () => {
    const kit = await import('../index.js')
    expect(typeof kit.resolveQqMedia).toBe('function')
    expect(typeof kit.resolveTgMediaSource).toBe('function')

    // 底包里只有这两处「向 NapCat 要字节」和「HTTP 下载」的实现
    const napcat = readFileSync(join(MEDIA_KIT, 'napcat.ts'), 'utf8')
    const download = readFileSync(join(MEDIA_KIT, 'download.ts'), 'utf8')
    const callSites = walk(MEDIA_KIT)
      .filter(file => !file.endsWith('napcat.ts') && !file.endsWith('download.ts'))

    const getFileOffenders = callSites.filter(file => /['"]get_file['"]|['"]get_record['"]/.test(readFileSync(file, 'utf8')))
    expect(getFileOffenders).toEqual([])
    expect(napcat).toContain('\'get_record\'')
    expect(download).toContain('QQ_MEDIA_DIRECT_TIMEOUT_MS')
  })
})
