-- 修复三处「把函数写成字符串」的列默认值
--
-- 0000 迁移里这三列写的是 DEFAULT 'gen_random_uuid()'（带引号），落库后是一个**字符串字面量**：
-- 任何省略该列的 INSERT 都会写入同一串文本 'gen_random_uuid()'，第二条就撞主键/唯一索引。
--
--   ForwardPair.apiKey   → ForwardPair_apiKey_key         （web 端建配对 / ForwardMap.add 都省略它）
--   ForwardMultiple.id   → ForwardMultiple_pkey           （合并转发每条都炸：Failed to send forward message）
--   AdminSession.id      → AdminSession_pkey              （登录会话第二条起冲突）
--
-- 这里改成真正的函数调用（不带引号）。

-- gen_random_uuid() 在 PG 13+ 是内置函数；更老的库需要 pgcrypto 提供同名函数。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'gen_random_uuid') THEN
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
  END IF;
END
$$;
--> statement-breakpoint

ALTER TABLE "ForwardPair" ALTER COLUMN "apiKey" SET DEFAULT gen_random_uuid();
--> statement-breakpoint

ALTER TABLE "ForwardMultiple" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
--> statement-breakpoint

ALTER TABLE "AdminSession" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
--> statement-breakpoint

-- 已经被字面量污染的行换回真 UUID（主键/唯一索引保证每张表最多一行中招）。
UPDATE "ForwardPair" SET "apiKey" = gen_random_uuid() WHERE "apiKey" = 'gen_random_uuid()';
--> statement-breakpoint

UPDATE "ForwardMultiple" SET "id" = gen_random_uuid() WHERE "id" = 'gen_random_uuid()';
--> statement-breakpoint

UPDATE "AdminSession" SET "id" = gen_random_uuid() WHERE "id" = 'gen_random_uuid()';
