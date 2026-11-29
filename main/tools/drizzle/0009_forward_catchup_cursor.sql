-- 「上次处理到哪一条」的水位表
--
-- 已确认根因：NapCat 的 WebSocket 断开后**不回放**事件。部署停机（进程完全不存在）
-- 窗口里到达的 QQ 消息，只要启动时不主动拉历史就永久丢了 —— 线上三次丢包全部落在
-- 10~19 分钟的进程空窗内（03:34:12→03:44:29、03:58:28→04:17:26、04:17:26→04:19:52），
-- 空窗外 0 条。
--
-- 补拉需要知道「从哪之后」，所以每个 (实例, 聊天) 记一行水位：
--   lastMsgTime  最后一条**处理过**的消息时间（毫秒）
--   lastMsgId    同一条消息的 ID（同一毫秒内的多条消息靠它去重）
--
-- 没有水位行 = 这个聊天从没转发过（首次启动），补拉直接跳过：否则会把历史全部刷出来。

CREATE TABLE IF NOT EXISTS "ForwardCatchupCursor" (
	"id" serial PRIMARY KEY NOT NULL,
	"instanceId" integer NOT NULL,
	"qqChatType" text DEFAULT 'group' NOT NULL,
	"qqRoomId" bigint NOT NULL,
	"lastMsgTime" bigint NOT NULL,
	"lastMsgId" text,
	"updatedAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ForwardCatchupCursor_instanceId_Instance_id_fk'
    ) THEN
        ALTER TABLE "ForwardCatchupCursor" ADD CONSTRAINT "ForwardCatchupCursor_instanceId_Instance_id_fk"
        FOREIGN KEY ("instanceId") REFERENCES "public"."Instance"("id") ON DELETE cascade ON UPDATE no action;
    END IF;
END $$;
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "ForwardCatchupCursor_instanceId_qqChatType_qqRoomId_key" ON "ForwardCatchupCursor" ("instanceId","qqChatType","qqRoomId");
