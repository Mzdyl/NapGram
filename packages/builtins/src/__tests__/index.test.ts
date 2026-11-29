import { describe, expect, it, mock } from 'bun:test'

/**
 * 内建注册表的回归测试。
 *
 * 好友申请曾经让 owner 收到两条通知：`request-handler` 的 `📬 好友申请 … /approve <flag>`
 * 文本通知，和 ForwardFeature 的 `👤 收到好友申请 … [同意] [拒绝]` 按钮通知。
 *
 * 查证结论：`request-handler` 并不只是「发通知」，它还负责
 *   1) 把申请写进 `qqRequest`（`/pending`、`/approve`、`/reject`、`/reqstats` 与 Web 面板都读这张表）；
 *   2) 跑 `RequestAutomationService` 的自动同意/拒绝规则 + 7 天过期清理；
 *   3) 跟随实例状态增删自动化服务。
 * 所以选 B：保留插件与默认启用，只删掉那段重复的待处理通知。
 * 下面钉住这个决定，避免以后有人为了「去重」直接把插件默认关掉而连带失去自动化规则。
 */

mock.module('@napgram/env-kit', () => ({
    env: {},
    flags: {},
    getSystemOwners: () => ['10000'],
}))

import { builtins } from '../index.js'

function byId(id: string) {
    return builtins.find(plugin => plugin.id === id)
}

describe('builtins 注册表', () => {
    it('request-handler 仍然默认启用（功能是落库 + 自动化规则，不只是发通知）', () => {
        const plugin = byId('request-handler')

        expect(plugin).toBeDefined()
        expect(plugin!.enabled).toBe(true)
        expect(plugin!.load).toBeFunction()
    })

    it('/approve、/reject 由 request-management 定义并默认启用（不是死命令）', () => {
        const plugin = byId('request-management')

        expect(plugin).toBeDefined()
        expect(plugin!.enabled).toBe(true)
    })

    it('每个默认启用的条目都指向一个真实的模块加载器', () => {
        const missing = builtins.filter(plugin => plugin.enabled && typeof plugin.load !== 'function')

        expect(missing.map(plugin => plugin.id)).toEqual([])
    })
})
