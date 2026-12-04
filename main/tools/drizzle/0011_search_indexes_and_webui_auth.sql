ALTER TABLE "QqBot" ADD COLUMN IF NOT EXISTS "webuiUrl" text;
--> statement-breakpoint
ALTER TABLE "QqBot" ADD COLUMN IF NOT EXISTS "webuiToken" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "Message_instanceId_seq_idx" ON "Message" USING btree ("instanceId", "seq");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "Message_instanceId_qqRoomId_realSeq_idx" ON "Message" USING btree ("instanceId", "qqRoomId", "realSeq") WHERE "realSeq" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "Message_instanceId_time_idx" ON "Message" USING btree ("instanceId", "time" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "Message_instanceId_tgChatId_time_idx" ON "Message" USING btree ("instanceId", "tgChatId", "time" DESC);
