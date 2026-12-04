import { definePlugin } from '@napgram/sdk';
import type { NoticeEvent, PluginContext } from '@napgram/sdk';
import type { AdminIdentityValue } from '@napgram/env-kit';

const DEFAULT_COOLDOWN_MS = 1000 * 60 * 60;
const DISABLE_OFFLINE_NOTICE_FLAG = 32768;

type NotificationsConfig = {
    enabled?: boolean;
    systemOwners?: {
        qq?: AdminIdentityValue;
        tg?: AdminIdentityValue;
    };
    adminQQ?: AdminIdentityValue;
    adminTG?: AdminIdentityValue;
    alertTG?: AdminIdentityValue;
    cooldownMs?: number;
};

export function normalizePositiveId(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) {
        return undefined;
    }
    const trimmed = String(raw).trim().replace(/^tg:(?:u:)?/i, '');
    return /^\d+$/.test(trimmed) && trimmed !== '0' ? trimmed : undefined;
}

function normalizeQqId(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) {
        return undefined;
    }
    const trimmed = String(raw).trim().replace(/^qq:(?:u:)?/i, '');
    return /^\d+$/.test(trimmed) && trimmed !== '0' ? trimmed : undefined;
}

function formatAccountLabel(nativeInstance: any): string {
    const rawClientUin = nativeInstance?.qqClient?.uin;
    const hasClientUin = rawClientUin !== undefined && rawClientUin !== null && Number(rawClientUin) > 0;
    const rawQqUin = nativeInstance?.qq?.uin ?? nativeInstance?.qqAccount;
    const hasQqUin = rawQqUin !== undefined && rawQqUin !== null && Number(rawQqUin) > 0;
    const uin = hasClientUin ? String(rawClientUin) : (hasQqUin ? String(rawQqUin) : undefined);
    const nick = String((nativeInstance?.qqClient?.nickname || nativeInstance?.qq?.name) ?? '').trim();
    if (!uin && !nick) {
        return '';
    }
    if (uin && nick) {
        return ` · QQ ${uin}（${nick}）`;
    }
    return uin ? ` · QQ ${uin}` : ` · ${nick}`;
}

function normalizeCooldownMs(value?: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? value
        : DEFAULT_COOLDOWN_MS;
}

function buildBackoffIntervals(cooldownMs: number): number[] {
    return [
        0,
        Math.round(cooldownMs / 60),
        Math.round(cooldownMs / 30),
        Math.round(cooldownMs / 12),
        Math.round(cooldownMs / 6),
        Math.round(cooldownMs / 2),
        cooldownMs,
    ];
}

const plugin = definePlugin({
    id: 'notifications',
    name: 'Notifications',
    version: '1.0.0',
    author: 'NapGram Team',
    description: 'Send admin notifications for connection events',

    install: async (ctx: PluginContext, config?: NotificationsConfig) => {
        const enabled = config?.enabled !== false;
        if (!enabled) {
            ctx.logger.info('Notifications plugin disabled');
            return;
        }

        const systemOwners = config?.systemOwners ?? {
            qq: config?.adminQQ,
            tg: config?.adminTG,
        };
        const adminQQ = normalizeQqId(systemOwners.qq);
        const adminTG = normalizePositiveId(systemOwners.tg);
        const alertTG = normalizePositiveId(config?.alertTG);
        const cooldownMs = normalizeCooldownMs(config?.cooldownMs);

        const BACKOFF_INTERVALS = buildBackoffIntervals(cooldownMs);
        const RESET_THRESHOLD = cooldownMs * 2;

        type InstanceNotifyState = {
            backoffLevel: number;
            lastNotifyTime: number;
            isNotifiedDown: boolean;
        };
        const stateByInstance = new Map<number, InstanceNotifyState>();

        ctx.on('notice', async (event: NoticeEvent) => {
            if (event.noticeType !== 'connection-lost' && event.noticeType !== 'connection-restored') {
                return;
            }

            const now = Date.now();
            const instanceId = Number(event.instanceId ?? 0);

            let nativeInstance: any = (ctx as any).native?.getInstance?.(instanceId);
            if (!nativeInstance && typeof ctx.instance?.get === 'function') {
                try {
                    nativeInstance = await ctx.instance.get(instanceId);
                }
                catch (error) {
                    ctx.logger.debug(`Failed to query instance #${instanceId} metadata`, error);
                }
            }

            if ((Number(nativeInstance?.flags ?? 0) & DISABLE_OFFLINE_NOTICE_FLAG) !== 0) {
                ctx.logger.debug(`Notification skipped for instance #${instanceId} (DISABLE_OFFLINE_NOTICE)`);
                return;
            }

            const tgTarget = normalizePositiveId(alertTG)
                ?? normalizePositiveId(nativeInstance?.owner ?? nativeInstance?.ownerTgId)
                ?? normalizePositiveId(adminTG);
            const qqTarget = event.noticeType === 'connection-restored' ? adminQQ : undefined;

            if (!tgTarget && !qqTarget) {
                ctx.logger.debug(`Notification skipped for instance #${instanceId}: no notification target resolved`);
                return;
            }

            let state = stateByInstance.get(instanceId);
            if (!state) {
                state = { backoffLevel: 0, lastNotifyTime: 0, isNotifiedDown: false };
                stateByInstance.set(instanceId, state);
            }

            if (event.noticeType === 'connection-lost') {
                if (now - state.lastNotifyTime > RESET_THRESHOLD) {
                    state.backoffLevel = 0;
                }

                const requiredWait = BACKOFF_INTERVALS[Math.min(state.backoffLevel, BACKOFF_INTERVALS.length - 1)];

                if (now - state.lastNotifyTime < requiredWait) {
                    ctx.logger.debug(`Notification suppressed for instance #${instanceId} (Backoff: Level ${state.backoffLevel}, Wait ${requiredWait}ms)`);
                    state.isNotifiedDown = false;
                    return;
                }

                state.backoffLevel++;
                state.lastNotifyTime = now;
                state.isNotifiedDown = true;
            }

            if (event.noticeType === 'connection-restored') {
                if (!state.isNotifiedDown) {
                    ctx.logger.debug(`Restored notification suppressed for instance #${instanceId} because loss was silent`);
                    return;
                }
                state.isNotifiedDown = false;
            }

            const time = new Date(event.timestamp || now).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
                hour12: false,
            });
            const accountLabel = formatAccountLabel(nativeInstance);

            const message = event.noticeType === 'connection-lost'
                ? `⚠️ 实例 #${instanceId}${accountLabel} NapCat 连接已断开\n时间: ${time}\n\n系统将自动尝试重连...\n💡 可私聊当前 Bot 发送 /qqlogin 检查状态或获取扫码重登二维码`
                : `✅ 实例 #${instanceId}${accountLabel} NapCat 连接已恢复\n时间: ${time}`;

            await sendAdminNotifications(
                ctx,
                instanceId,
                event.noticeType,
                nativeInstance,
                qqTarget,
                tgTarget,
                message,
            );
        });

        ctx.onUnload?.(() => {
            stateByInstance.clear();
        });

        ctx.logger.info('Notifications plugin installed');
    },
});

async function sendAdminNotifications(
    ctx: PluginContext,
    instanceId: number,
    noticeType: 'connection-lost' | 'connection-restored',
    nativeInstance: any,
    adminQQ: string | undefined,
    tgTarget: string | undefined,
    message: string,
) {
    if (adminQQ && noticeType === 'connection-restored') {
        try {
            await ctx.message.send({
                instanceId,
                channelId: `qq:private:${adminQQ}`,
                content: message,
            });
            ctx.logger.info(`Notification sent to QQ admin: ${adminQQ}`);
        }
        catch (error) {
            ctx.logger.warn(`Failed to send QQ notification to ${adminQQ}`, error);
        }
    }

    if (tgTarget) {
        try {
            if (typeof nativeInstance?.tgBot?.sendText === 'function') {
                await nativeInstance.tgBot.sendText(Number(tgTarget), message);
            }
            else {
                await ctx.message.send({
                    instanceId,
                    channelId: `tg:${tgTarget}`,
                    content: message,
                });
            }
            ctx.logger.info(`Notification sent to TG admin: ${tgTarget}`);
        }
        catch (error) {
            ctx.logger.warn(`Failed to send TG notification to ${tgTarget}`, error);
        }
    }
}

export default plugin;
