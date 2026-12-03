ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "realSeq" text;
--> statement-breakpoint
DROP INDEX IF EXISTS "QQRequest_flag_key";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "QQRequest_instanceId_flag_key" ON "QQRequest" ("instanceId","flag");
