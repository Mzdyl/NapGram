import type { MessageEvent } from '@napgram/sdk';

/**
 * QQ 交互 Helper 函数
 * 
 * 提供高级封装，避免插件重复实现逻辑
 */

/**
 * 读取运行环境变量：Bun 下用 Bun.env，其它运行时回退 process.env
 * （避免模块加载期直接解引用 globalThis.Bun 导致非 Bun 环境报错）
 */
function getRuntimeEnv(): Record<string, string | undefined> {
    const bun = (globalThis as typeof globalThis & { Bun?: { env: Record<string, string | undefined> } }).Bun;
    if (bun?.env) {
        return bun.env;
    }
    const proc = (globalThis as typeof globalThis & { process?: { env: Record<string, string | undefined> } }).process;
    return proc?.env ?? {};
}

export interface QQInteractionResult {
    success: boolean;
    message: string;
    data?: any;
}

/**
 * 解析目标用户
 * 优先从数据库 Message 表（tgChatId + tgMsgId + instanceId ORDER BY id DESC LIMIT 1）解析 QQ 发送者，
 * 数据库未命中时再回退到 RichHeader 链接解析，最后尝试命令参数
 */
export async function resolveTargetUser(
    event: MessageEvent,
    args: string[],
    database?: unknown,
): Promise<string | undefined> {
    let targetUin: string | undefined;

    // 1. 尝试从回复消息中提取
    const replySegment = event.message.segments.find((c: any) => c.type === 'reply');
    // 优先使用我们手动补全的 rawReply
    const repliedMsg = event.raw?.rawReply || event.raw?.replyToMessage;

    if (repliedMsg || replySegment || event.raw?.replyTo) {
        const replyMsgIdCandidate = (repliedMsg as any)?.id
            ?? (event.raw as any)?.replyTo?.replyToMsgId
            ?? (event.raw as any)?.replyTo?.id
            ?? (replySegment as any)?.data?.messageId;
        const replyMsgId = replyMsgIdCandidate !== undefined && replyMsgIdCandidate !== null && /^\d+$/.test(String(replyMsgIdCandidate))
            ? String(replyMsgIdCandidate)
            : undefined;

        const db = (database ?? (event as any).database) as {
            query?: {
                message?: {
                    findFirst?: (opts: any) => Promise<any>;
                };
            };
        } | null | undefined;

        if (replyMsgId && event.channelId && db?.query?.message?.findFirst) {
            try {
                const instanceId = Number((event as any).instanceId ?? (event as any).instance?.id ?? 0);
                const record = await db.query.message.findFirst({
                    where: (msg: any, ops: any) => ops.and(
                        ops.eq(msg.tgChatId, BigInt(event.channelId)),
                        ops.eq(msg.tgMsgId, BigInt(replyMsgId)),
                        ops.eq(msg.instanceId, instanceId),
                    ),
                    orderBy: (msg: any, ops: any) => [ops.desc(msg.id)],
                });
                const dbUin = record?.qqSenderId !== undefined && record?.qqSenderId !== null
                    ? String(record.qqSenderId).trim()
                    : '';
                if (dbUin && dbUin !== '0' && /^\d+$/.test(dbUin)) {
                    targetUin = dbUin;
                }
            } catch {
                // DB lookup failure falls back to RichHeader URL below
            }
        }

        // B. 数据库未命中时回退到 RichHeader 链接解析
        const entities = (repliedMsg as any)?.entities || [];

        if (!targetUin && entities.length > 0) {
            for (const entity of entities) {
                // 兼容 mtcute 的不同结构
                const type = (entity as any).type || (entity as any).kind;
                const url = (entity as any).url || (entity as any).params?.url;

                if ((type === 'text_link' || type === 'url' || url) && url) {
                    if (url.includes('/richHeader/')) {
                        const parts = url.split('/');
                        const uin = parts.pop()?.split('?')[0];
                        if (uin && /^\d+$/.test(uin) && uin !== '0') {
                            targetUin = uin;
                            break;
                        }
                    }
                }
            }
        }
    }

    // 2. 尝试从命令参数提取
    if (!targetUin && args.length > 0) {
        // 参数可能是 QQ 号
        const arg = args[0];
        if (/^\d+$/.test(arg) && arg !== '0') {
            targetUin = arg;
        }
    }

    return targetUin;
}

export type BoundQQChatType = 'group' | 'private' | 'channel';

export interface BoundQQChat {
    /** 绑定的 QQ 会话 ID：群号、好友 QQ 号或频道 ID */
    qqRoomId?: string;
    /** 绑定的 QQ 会话类型，缺省视为群 */
    qqChatType?: BoundQQChatType;
    apiKey?: string;
    error?: string;
}

function normalizeChatType(pair: any): BoundQQChatType {
    const raw = pair?.qqChatType;
    if (raw === 'private' || raw === 'channel' || raw === 'group') {
        return raw;
    }
    return 'group';
}

function chatTypeLabel(chatType: BoundQQChatType): string {
    return chatType === 'private' ? 'QQ 好友' : chatType === 'channel' ? 'QQ 频道' : 'QQ 群';
}

/**
 * 查找当前聊天绑定的 QQ 会话（群 / 好友 / 频道都返回，由调用方决定是否支持）
 */
export function findBoundQQChat(event: MessageEvent): BoundQQChat {
    // 只在 Telegram 端处理
    if (event.platform !== 'tg') {
        return { error: '此命令仅在 Telegram 端使用' };
    }

    // 检查 API 可用性
    if (!event.instance || !event.instance.forwardPairs) {
        return { error: 'Instance API 不可用' };
    }

    // 查找绑定
    const forwardMap = event.instance.forwardPairs;
    const pair = forwardMap.findByTG?.(event.channelId, event.threadId, true);

    if (!pair) {
        const allPairs = forwardMap.getAll?.() || [];
        const pairInfo = allPairs.slice(0, 5).map((p: any) => `[TG:${p.tgChatId}:${p.tgThreadId}]`).join(', ');
        return { error: `❌ 当前聊天未绑定任何 QQ 会话 (ID: ${event.channelId}, Topic: ${event.threadId ?? 'none'})\n已加载 ${allPairs.length} 个绑定: ${pairInfo}` };
    }

    return {
        qqRoomId: pair.qqRoomId.toString(),
        qqChatType: normalizeChatType(pair),
        apiKey: pair.apiKey,
    };
}

/**
 * 查找当前聊天绑定的 QQ 群（仅群会话可用；好友/频道给出准确原因）
 */
export function findBoundQQGroup(
    event: MessageEvent,
    options: { commandLabel?: string } = {}
): { qqGroupId?: string; apiKey?: string; error?: string } {
    const bound = findBoundQQChat(event);
    if (bound.error) {
        return { error: bound.error };
    }

    const chatType = bound.qqChatType ?? 'group';
    if (chatType !== 'group') {
        const label = options.commandLabel ? `/${options.commandLabel}` : '该指令';
        return { error: `❌ ${label} 仅支持 QQ 群绑定，当前绑定是 ${chatTypeLabel(chatType)}` };
    }

    return { qqGroupId: bound.qqRoomId, apiKey: bound.apiKey };
}

/**
 * 私聊拍一拍
 *
 * NapCat / OneBot 语义（NapCat 4.x `send_poke` 实现）：
 * - `send_poke` 带 group_id → 群戳一戳（GroupPoke(group_id, user_id)）
 * - `send_poke` 不带 group_id → 好友戳一戳（FriendPoke(user_id)）
 * - `friend_poke` 只有 user_id → 好友戳一戳，与上面等价
 */
async function pokeFriend(
    event: MessageEvent,
    targetUin: string
): Promise<QQInteractionResult> {
    const qq = event.qq;
    const userId = Number(targetUin);

    if (typeof qq.sendFriendPoke === 'function') {
        await qq.sendFriendPoke(targetUin);
        return { success: true, message: `👉 已戳一戳 QQ 好友 ${targetUin}` };
    }

    if (typeof qq.sendPoke === 'function') {
        // 不传 groupId，适配器会发 { user_id }
        await qq.sendPoke(targetUin);
        return { success: true, message: `👉 已戳一戳 QQ 好友 ${targetUin}` };
    }

    if (typeof qq.callApi === 'function') {
        let lastError: unknown;
        for (const [method, params] of [
            ['friend_poke', { user_id: userId }],
            ['send_poke', { user_id: userId }],
        ] as const) {
            try {
                await qq.callApi(method, params);
                return { success: true, message: `👉 已戳一戳 QQ 好友 ${targetUin}` };
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }

    return {
        success: false,
        message: '❌ 当前 QQ 客户端不支持私聊拍一拍（缺少 friend_poke / send_poke）'
    };
}

async function pokeGroup(
    event: MessageEvent,
    groupId: string,
    targetUin: string
): Promise<QQInteractionResult> {
    const qq = event.qq;

    if (typeof qq.sendGroupPoke === 'function') {
        await qq.sendGroupPoke(groupId, targetUin);
        return { success: true, message: `👉 已戳一戳 ${targetUin}` };
    }

    if (typeof qq.callApi === 'function') {
        const gid = Number(groupId);
        const userId = Number(targetUin);

        let lastError: unknown;
        for (const method of ['send_group_poke', 'group_poke']) {
            try {
                await qq.callApi(method, { group_id: gid, user_id: userId });
                return { success: true, message: `👉 已戳一戳 ${targetUin}` };
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }

    return { success: false, message: '❌ 当前 QQ 客户端不支持群戳一戳' };
}

/**
 * 戳一戳
 *
 * - 群绑定：需要目标用户（回复消息或显式 QQ 号）
 * - 好友绑定：默认戳当前绑定的好友，也可回复/显式指定好友
 */
export async function sendPoke(
    event: MessageEvent,
    args: string[],
    database?: unknown,
): Promise<QQInteractionResult> {
    // 查找绑定（群 / 好友都允许）
    const bound = findBoundQQChat(event);
    if (bound.error) {
        return { success: false, message: bound.error };
    }

    // 检查 QQ API
    if (!event.qq) {
        return { success: false, message: '❌ QQ Client API 不可用' };
    }

    const chatType = bound.qqChatType ?? 'group';

    // 解析目标用户（显式 QQ 号或回复消息里的 QQ 号）
    const explicitTarget = await resolveTargetUser(event, args, database);

    if (chatType === 'private') {
        // 好友会话：默认戳当前绑定的好友
        const targetUin = explicitTarget || bound.qqRoomId!;
        try {
            return await pokeFriend(event, targetUin);
        } catch (error: any) {
            return {
                success: false,
                message: `❌ 好友拍一拍失败：${error?.message || error}`
            };
        }
    }

    if (chatType === 'channel') {
        return { success: false, message: '❌ QQ 频道暂不支持拍一拍' };
    }

    if (!explicitTarget) {
        return {
            success: false,
            message: `❌ 无法识别目标用户\n\n使用方式：\n• 回复目标用户消息：/poke\n• 直接指定：/poke 123456789`
        };
    }

    try {
        return await pokeGroup(event, bound.qqRoomId!, explicitTarget);
    } catch (error: any) {
        return {
            success: false,
            message: `❌ 群戳一戳失败：${error?.message || error}`
        };
    }
}

/**
 * 获取/设置群名片
 */
export async function handleNick(
    event: MessageEvent,
    args: string[]
): Promise<QQInteractionResult> {
    // 查找绑定的 QQ 群
    const { qqGroupId, error } = findBoundQQGroup(event, { commandLabel: 'nick 群名片' });
    if (error) {
        return { success: false, message: error };
    }

    // 检查 QQ API
    if (!event.qq) {
        return { success: false, message: '❌ QQ Client API 不可用' };
    }

    const rawBotUin = String(event.qq.uin ?? '').trim();
    const botUin = !rawBotUin || rawBotUin === '0' ? '' : rawBotUin;
    if (!botUin) {
        return { success: false, message: '❌ 无法获取机器人 QQ 号' };
    }

    try {
        if (args.length === 0) {
            // 获取当前昵称
            const memberInfo = await event.qq.getGroupMemberInfo?.(qqGroupId!, botUin);
            const card = memberInfo?.card || memberInfo?.nickname || '未设置';
            return {
                success: true,
                message: `📝 当前群名片: \`${card}\`\n\n使用 \`/nick 新名片\` 修改`
            };
        } else {
            // 设置新昵称
            const newCard = args.join(' ');

            if (!event.qq.setGroupCard) {
                return { success: false, message: '❌ 当前QQ客户端不支持修改群名片' };
            }

            await event.qq.setGroupCard(qqGroupId!, botUin, newCard);

            return {
                success: true,
                message: `✅ 已修改群名片为: \`${newCard}\``
            };
        }
    } catch {
        return {
            success: false,
            message: '❌ 获取/设置群名片失败'
        };
    }
}

/**
 * 点赞
 */
export async function sendLike(
    event: MessageEvent,
    args: string[],
    database?: unknown,
): Promise<QQInteractionResult> {
    // 只在 Telegram 端处理
    if (event.platform !== 'tg') {
        return { success: false, message: '此命令仅在 Telegram 端使用' };
    }

    // 检查 QQ API
    if (!event.qq) {
        return { success: false, message: '❌ QQ Client API 不可用' };
    }

    // 解析参数：支持 /like QQ号 次数 或 /like 次数 QQ号
    let targetUin: string | undefined;
    let times = 1;

    // 从回复消息中提取
    const hasReply = event.raw?.rawReply || event.raw?.replyToMessage;
    if (hasReply) {
        targetUin = await resolveTargetUser(event, [], database);
        // 第一个参数是次数
        if (args.length > 0 && /^\d+$/.test(args[0])) {
            times = Math.min(Math.max(parseInt(args[0]), 1), 10);
        }
    } else {
        // 从参数中解析
        for (const arg of args) {
            if (/^\d{5,}$/.test(arg)) {
                // 长数字是 QQ 号
                targetUin = arg;
            } else if (/^\d{1,2}$/.test(arg)) {
                // 短数字是次数
                times = Math.min(Math.max(parseInt(arg), 1), 10);
            }
        }
    }

    if (!targetUin) {
        return {
            success: false,
            message: `❌ 无法识别目标用户\n\n使用方式：\n• 回复目标用户的消息：/like [次数]\n• 直接指定：/like 123456789 [次数]\n• 参数顺序可互换：/like 10 123456789`
        };
    }

    // 执行点赞
    try {
        if (!event.qq.sendLike) {
            return { success: false, message: '❌ 当前QQ客户端不支持点赞功能' };
        }

        await event.qq.sendLike(targetUin, times);

        return {
            success: true,
            message: `✅ 已给 ${targetUin} 点赞 x${times}`
        };
    } catch (error: any) {
        return {
            success: false,
            message: `❌ 点赞失败：${error.message || error}`
        };
    }
}

/**
 * 群荣誉
 */
export async function getGroupHonor(
    event: MessageEvent,
    args: string[]
): Promise<QQInteractionResult> {
    // 查找绑定的 QQ 群
    const { qqGroupId, apiKey, error } = findBoundQQGroup(event, { commandLabel: 'honor 群荣誉' });
    if (error) {
        return { success: false, message: error };
    }

    // 检查 QQ API
    if (!event.qq) {
        return { success: false, message: '❌ QQ Client API 不可用' };
    }

    const type = args[0] || 'all';
    const validTypes = ['talkative', 'performer', 'legend', 'strong_newbie', 'emotion', 'all'];

    if (!validTypes.includes(type)) {
        return {
            success: false,
            message: `❌ 无效的类型：${type}\n\n可用类型：${validTypes.join(', ')}`
        };
    }

    try {
        if (!event.qq.getGroupHonorInfo) {
            return { success: false, message: '❌ 当前QQ客户端不支持查询群荣誉' };
        }

        const honorInfo = await event.qq.getGroupHonorInfo(qqGroupId!, type);

        if (!honorInfo || typeof honorInfo !== 'object') {
            return { success: true, message: `🏆 群荣誉榜单\n\n暂无数据` };
        }

        const baseUrl = getRuntimeEnv().WEB_ENDPOINT || 'https://posts.link';
        // 调试 key
        if (!apiKey) {
            event.logger?.warn(`[Honor] No apiKey found for pair. Links will fallback to /richHeader/qq/...`);
        }

        // 如果能获取到 apiKey，则使用主程序的 RichHeader 逻辑
        const getLink = (userId: string | number) => {
            if (apiKey) {
                return `${baseUrl}/richHeader/${apiKey}/${userId}`;
            }
            return `${baseUrl}/richHeader/qq/${userId}`;
        };

        let message = `🏆 **群荣誉榜单**\n\n`;

        // 龙王 (current_talkative)
        if (honorInfo.current_talkative) {
            const user = honorInfo.current_talkative;
            message += `👑 **本周龙王**\n`;
            message += `└ [${user.nickname}](${getLink(user.user_id)}) (${user.description})\n\n`;
        }

        // 龙王列表 (talkative_list)
        if (honorInfo.talkative_list && honorInfo.talkative_list.length > 0) {
            message += `💬 **历史龙王**\n`;
            honorInfo.talkative_list.slice(0, 3).forEach((user: any) => {
                message += `• [${user.nickname}](${getLink(user.user_id)}) - ${user.description}\n`;
            });
            message += `\n`;
        }

        // 表演者 (performer_list - 群聊之火)
        if (honorInfo.performer_list && honorInfo.performer_list.length > 0) {
            message += `🔥 **群聊之火**\n`;
            honorInfo.performer_list.slice(0, 3).forEach((user: any) => {
                message += `• [${user.nickname}](${getLink(user.user_id)}) - ${user.description}\n`;
            });
            message += `\n`;
        }

        // 传奇 (legend_list - 群霸)
        if (honorInfo.legend_list && honorInfo.legend_list.length > 0) {
            message += `💪 **群霸**\n`;
            honorInfo.legend_list.slice(0, 3).forEach((user: any) => {
                message += `• [${user.nickname}](${getLink(user.user_id)}) - ${user.description}\n`;
            });
            message += `\n`;
        }

        // 冒泡新人 (strong_newbie_list)
        if (honorInfo.strong_newbie_list && honorInfo.strong_newbie_list.length > 0) {
            message += `✨ **冒泡新人**\n`;
            honorInfo.strong_newbie_list.slice(0, 3).forEach((user: any) => {
                message += `• [${user.nickname}](${getLink(user.user_id)}) - ${user.description}\n`;
            });
            message += `\n`;
        }

        // 快乐源泉 (emotion_list)
        if (honorInfo.emotion_list && honorInfo.emotion_list.length > 0) {
            message += `😂 **快乐源泉**\n`;
            honorInfo.emotion_list.slice(0, 3).forEach((user: any) => {
                message += `• [${user.nickname}](${getLink(user.user_id)}) - ${user.description}\n`;
            });
            message += `\n`;
        }

        return {
            success: true,
            message,
            data: honorInfo
        };
    } catch (error: any) {
        return {
            success: false,
            message: `❌ 查询群荣誉失败：${error.message || error}`
        };
    }
}
