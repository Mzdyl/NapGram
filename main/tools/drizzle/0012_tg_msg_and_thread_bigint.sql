DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'ForwardPair'
      AND column_name = 'tgThreadId'
      AND data_type <> 'bigint'
  ) THEN
    DROP INDEX IF EXISTS "ForwardPair_tgChatId_instanceId_nullThread_key";
    ALTER TABLE "ForwardPair" ALTER COLUMN "tgThreadId" TYPE bigint;
    CREATE UNIQUE INDEX IF NOT EXISTS "ForwardPair_tgChatId_instanceId_nullThread_key"
      ON "ForwardPair" USING btree ("tgChatId", "instanceId")
      WHERE "tgThreadId" IS NULL;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'Message'
      AND column_name = 'tgMsgId'
      AND data_type <> 'bigint'
  ) THEN
    ALTER TABLE "Message" ALTER COLUMN "tgMsgId" TYPE bigint;
  END IF;
END $$;
