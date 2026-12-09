import { definePlugin } from '@napgram/sdk';
import type { FriendRequestEvent, GroupRequestEvent, InstanceInfo, InstanceStatusEvent, PluginContext } from '@napgram/sdk';
import { db, schema, eq, RequestAutomationService } from '@napgram/request-kit';
import type { RequestActionGateway } from '@napgram/request-kit';

const automationServices = new Map<number, RequestAutomationService>();

const plugin = definePlugin({
    id: 'request-handler',
    name: 'Request Handler',
    version: '1.0.0',
    author: 'NapGram Team',
    description: 'Handle incoming QQ friend/group requests with optional automation',

    permissions: {
        instances: [],
    },

    install: async (ctx: PluginContext) => {
        ctx.logger.info('Request handler plugin installed');

        const ensureAutomationService = (instance: InstanceInfo | null) => {
            if (!instance || !instance.hasQqClient) return;
            if (automationServices.has(instance.id)) return automationServices.get(instance.id);
            const service = new RequestAutomationService(instance.id);
            automationServices.set(instance.id, service);
            return service;
        };

        const destroyAutomationService = (instanceId: number) => {
            const service = automationServices.get(instanceId);
            if (!service) return;
            service.destroy();
            automationServices.delete(instanceId);
        };

        const parseBigInt = (value: string | number | undefined | null) => {
            const raw = String(value ?? '').trim();
            if (!raw) return BigInt(0);
            try {
                return BigInt(raw);
            } catch {
                return BigInt(0);
            }
        };

        /**
         * 这里**不再**为「待处理申请」发通知。
         *
         * 待处理申请的 owner 通知由 ForwardFeature 承担（`👤 收到好友申请 … [同意] [拒绝]`
         * 按钮版，见 main/src/features/runtime/features/forward/services/OwnerActionButtons.ts）。
         * 本插件历史上还会另发一条 `📬 好友申请 … /approve <flag>` 文本通知，导致 owner
         * 收到两条重复通知，且第二条把操作入口指向命令而不是新按钮。现在只保留
         * 「自动化规则已生效」这一条各自独立的信息（见 formatAutomationNotification）。
         */
        const formatAutomationNotification = (request: any): string => {
            const time = new Date(request.createdAt).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
            });
            const typeText = request.type === 'friend' ? '好友' : '加群';
            const actionText = request.status === 'approved' ? '自动同意' : '自动拒绝';
            const reasonText = request.rejectReason ? `\n📝 理由：${request.rejectReason}` : '';
            const groupLine = request.type === 'group' ? `\n🏠 群号：${request.groupId}` : '';

            return `🤖 ${typeText}申请已${actionText}\n━━━━━━━━━━━━━━━━\n👤 用户：${request.userId}${groupLine}\n💬 验证消息：${request.comment || '(无)'}${reasonText}\n⏰ 时间：${time}`;
        };

        const normalizeOwnerTgId = (raw: unknown): string | undefined => {
            if (raw === undefined || raw === null) return undefined;
            const trimmed = String(raw).trim().replace(/^tg:(?:u:)?/i, '');
            return trimmed && trimmed !== '0' ? trimmed : undefined;
        };

        const sendTelegramNotification = async (instance: InstanceInfo | null, message: string) => {
            if (!instance) {
                ctx.logger.warn('Instance not found for request notification');
                return;
            }

            const ownerTgId = normalizeOwnerTgId(instance.ownerTgId);
            if (!ownerTgId) {
                ctx.logger.warn({ instanceId: instance.id }, 'Instance owner not set, cannot send request notification');
                return;
            }

            if (!instance.hasTgBot) {
                ctx.logger.warn({ instanceId: instance.id }, 'Telegram bot not available for request notification');
                return;
            }

            await ctx.message.send({
                instanceId: instance.id,
                channelId: `tg:${ownerTgId}`,
                content: message,
            });
            ctx.logger.info({ instanceId: instance.id }, 'Request notification sent');
        };

        const createActionGateway = (
            event: FriendRequestEvent | GroupRequestEvent,
        ): RequestActionGateway => ({
            approveFriendRequest: async (requestId: string) => {
                if (requestId !== event.requestId) {
                    throw new Error(`Mismatched request id: ${requestId}`);
                }
                await event.approve();
            },
            rejectFriendRequest: async (requestId: string, reason?: string) => {
                if (requestId !== event.requestId) {
                    throw new Error(`Mismatched request id: ${requestId}`);
                }
                await event.reject(reason);
            },
            approveGroupRequest: async (requestId: string, subType: 'add' | 'invite') => {
                if (requestId !== event.requestId) {
                    throw new Error(`Mismatched request id: ${requestId}`);
                }
                if ('subType' in event && event.subType && event.subType !== subType) {
                    ctx.logger.warn({ requestId, expected: subType, actual: event.subType }, 'Group request subType mismatch');
                }
                await event.approve();
            },
            rejectGroupRequest: async (requestId: string, subType: 'add' | 'invite', reason?: string) => {
                if (requestId !== event.requestId) {
                    throw new Error(`Mismatched request id: ${requestId}`);
                }
                if ('subType' in event && event.subType && event.subType !== subType) {
                    ctx.logger.warn({ requestId, expected: subType, actual: event.subType }, 'Group request subType mismatch');
                }
                await event.reject(reason);
            },
        });

        const handleRequest = async (event: FriendRequestEvent | GroupRequestEvent, type: 'friend' | 'group') => {
            if (event.platform !== 'qq') return;

            const instance = await ctx.instance.get(event.instanceId);

            try {
                const requestArr = await db.insert(schema.qqRequest).values({
                    instanceId: event.instanceId,
                    flag: event.requestId,
                    type,
                    subType: type === 'group' ? (event as GroupRequestEvent).subType : undefined,
                    userId: parseBigInt(event.userId),
                    groupId: type === 'group' ? parseBigInt((event as GroupRequestEvent).groupId) : undefined,
                    comment: event.comment,
                    status: 'pending',
                }).returning()
                const request = requestArr[0];

                const automation = ensureAutomationService(instance);
                if (automation) {
                    const autoHandled = await automation.applyAutomationRules(request, createActionGateway(event));
                    if (autoHandled) {
                        const updated = await db.query.qqRequest.findFirst({ where: eq(schema.qqRequest.id, request.id) });
                        if (updated) {
                            await sendTelegramNotification(instance, formatAutomationNotification(updated));
                        }
                    }
                }

                // 未命中自动化规则时不再发通知：那条通知由 ForwardFeature 的按钮版承载，
                // 否则 owner 会同时收到两条（其中一条还是 /approve 命令文案）。
            } catch (error) {
                ctx.logger.error('Failed to handle request:', error);
            }
        };

        const attachAutomation = async (event: InstanceStatusEvent) => {
            if (event.status === 'stopping' || event.status === 'stopped' || event.status === 'error') {
                destroyAutomationService(event.instanceId);
                return;
            }

            if (event.status !== 'starting' && event.status !== 'running') return;
            const instance = await ctx.instance.get(event.instanceId);
            ensureAutomationService(instance);
        };

        const instances = await ctx.instance.list();
        instances.forEach((instance) => {
            ensureAutomationService(instance);
        });

        ctx.on('friend-request', async (event: FriendRequestEvent) => {
            await handleRequest(event, 'friend');
        });

        ctx.on('group-request', async (event: GroupRequestEvent) => {
            await handleRequest(event, 'group');
        });

        ctx.on('instance-status', async (event: InstanceStatusEvent) => {
            await attachAutomation(event);
        });
    },

    uninstall: async () => {
        for (const service of automationServices.values()) {
            service.destroy();
        }
        automationServices.clear();
    },
});

export default plugin;