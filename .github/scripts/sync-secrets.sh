#!/usr/bin/env bash
# 同步 Worker secrets：TOKEN_ENC_KEY 只在缺失时生成（覆盖会让已保存的
# PAT / Webhook 地址无法解密），ADMIN_PASSWORD 每次从 GitHub secret 同步。
# pipefail：secret list 失败时中止，防止 EXISTING 误为空导致 TOKEN_ENC_KEY 被覆盖。
set -eo pipefail
EXISTING=$(npx wrangler secret list | jq -r '.[].name')

if ! echo "$EXISTING" | grep -qx 'TOKEN_ENC_KEY'; then
  openssl rand -hex 32 | npx wrangler secret put TOKEN_ENC_KEY
fi

if [ -n "${ADMIN_PASSWORD:-}" ]; then
  printf '%s' "$ADMIN_PASSWORD" | npx wrangler secret put ADMIN_PASSWORD
else
  echo "::warning::ADMIN_PASSWORD secret is not set"
fi
