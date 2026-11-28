#!/bin/bash
set -euo pipefail

# 确保必要的目录存在
mkdir -p /app/.config/QQ /app/data /app/data/logs

# 如果未提供 ADMIN_TOKEN，自动生成一个随机 Token 并打印（使用内置 crypto 保证可用）
if [ -z "${ADMIN_TOKEN:-}" ]; then
  export ADMIN_TOKEN="$(bun -e 'const bytes = crypto.getRandomValues(new Uint8Array(32)); console.log([...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(""))')"
  if [ "${SHOW_FULL_TOKEN:-}" = "true" ]; then
    echo "已生成随机 ADMIN_TOKEN（请妥善保存）：${ADMIN_TOKEN}"
  else
    # Same masking rule as bootstrap.ts: never print the whole secret by default.
    echo "已生成随机 ADMIN_TOKEN：${ADMIN_TOKEN:0:8}…(length=${#ADMIN_TOKEN})"
    echo "需查看完整值请设置 SHOW_FULL_TOKEN=true，或自行指定 ADMIN_TOKEN。"
  fi
fi

# 尝试运行数据库迁移
echo "正在运行数据库迁移..."
if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: DATABASE_URL is not set"
  exit 1
fi

MIGRATION_SCRIPT="/app/main/tools/run-drizzle-migrations.sh"
if [ ! -x "${MIGRATION_SCRIPT}" ]; then
  echo "ERROR: migration script not found: ${MIGRATION_SCRIPT}"
  exit 1
fi

if ! "${MIGRATION_SCRIPT}"; then
  echo "Database migration failed; aborting."
  exit 1
fi

echo "数据库迁移完成，启动应用..."
exec bun --enable-source-maps main/build/index.js
