import { definePlugin } from '@napgram/sdk';
import type { PluginContext } from '@napgram/sdk';
import { sendPoke, handleNick, sendLike, getGroupHonor } from './helpers/qq-helpers.js';

const plugin = definePlugin({
    id: 'qq-interaction',
    name: 'QQ Interaction Plugin',
    version: '1.0.0',
    author: 'NapGram Team',
    description: 'Provides QQ interaction commands (poke, nick, like, honor)',

    permissions: {
        // 可以指定允许的实例 ID，留空表示所有实例
        instances: [],
    },

    install: async (ctx: PluginContext, _config?: any) => {
        ctx.logger.info('QQ Interaction plugin installed');

        // === 注册命令 ===

        // 注册 /poke 命令
        ctx.command({
            name: 'poke',
            aliases: ['戳一戳'],
            description: '戳一戳（群 / 好友均可，需要 NapCat 拍一拍支持）',
            // 互动类命令：群成员即可使用
            permission: { level: 3 },
            handler: async (event, args) => {
                ctx.logger.info(`Poke command received from ${event.sender.userName}`);
                // 群绑定：戳指定/被回复成员；好友绑定：默认戳当前绑定的好友
                const result = await sendPoke(event, args, ctx.database);
                if (!result.success) {
                    await event.reply(result.message);
                }
            },
        });

        // 注册 /nick 命令
        ctx.command({
            name: 'nick',
            aliases: ['群名片'],
            description: '获取/设置群名片',
            // 会改动机器人的群名片（群内可见），按管理操作收紧到版主级
            permission: { level: 2 },
            handler: async (event, args) => {
                ctx.logger.info(`Nick command received from ${event.sender.userName}`);
                const result = await handleNick(event, args);
                await event.reply(result.message);
            },
        });

        // 注册 /like 命令
        ctx.command({
            name: 'like',
            aliases: ['点赞'],
            description: '给用户点赞',
            // 互动类命令：群成员即可使用
            permission: { level: 3 },
            handler: async (event, args) => {
                ctx.logger.info(`Like command received from ${event.sender.userName}`);
                const result = await sendLike(event, args, ctx.database);
                await event.reply(result.message);
            },
        });

        // 注册 /honor 命令
        ctx.command({
            name: 'honor',
            aliases: ['群荣誉'],
            description: '查看群荣誉榜单',
            // 只读查询，群成员可用
            permission: { level: 3 },
            handler: async (event, args) => {
                ctx.logger.info(`Honor command received from ${event.sender.userName}`);
                const result = await getGroupHonor(event, args);
                await event.reply(result.message);
            },
        });

        ctx.logger.info('QQ Interaction plugin: All commands registered');
    },

    uninstall: async () => {
        // 清理工作（如果需要）
    },
});

export default plugin;