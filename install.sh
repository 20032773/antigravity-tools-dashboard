#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if command -v node >/dev/null 2>&1; then
  node "$SCRIPT_DIR/install.mjs"
else
  echo "[錯誤] 找不到 node 指令，請先安裝 Node.js 22.13 或以上版本。" >&2
  exit 1
fi

echo ""
echo "[完成] 已安裝到：$HOME/.gemini/config/plugins/usage-dashboard"
echo "若 Antigravity 正在執行，請重新載入視窗即可看到「用量總覽」與「用量儀表板」。"
