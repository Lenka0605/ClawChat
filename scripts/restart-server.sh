#!/bin/bash
# 用 npm start 跑的 ClawChat 重启（Mac、Linux）：等旧服务退出后起一个新的。
# 刚升级过的话，等新版本起来；起不来就退回原来的版本再起一次
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$ROOT/scripts/update-guard.sh"
NODE="${CLAWCHAT_NODE:-node}"
cd "$ROOT" || exit 1
sleep 1
"$NODE" server.js &
PID=$!
if [ -f "$PREV" ]; then
  if wait_new_version; then
    rm -f "$PREV"
  else
    from="$(field from)"
    kill "$PID" 2>/dev/null
    for _ in $(seq 1 10); do rollback_stopped && break; sleep 0.2; done
    if roll_back; then
      "$NODE" server.js &
      wait_commit "$from" || echo "[$(date '+%F %T')] 已经退回旧版本，但健康检查没有对上原来的提交"
    fi
  fi
fi
