#!/bin/sh
# 停止桥接服务。正在运行的 Codex 子进程会被终止，任务在下次启动时标记为 interrupted。
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$DIR"

if [ ! -f data/bridge.pid ]; then
  echo "没有 data/bridge.pid，bridge 可能未通过 scripts/start.sh 启动"
  if ps -axo pid,command | grep -q "[b]ridge.mjs serve"; then
    echo "但进程表里有 bridge 在跑（可能是 LaunchAgent 拉起的）。本脚本不会停它，请用："
    echo "  launchctl kickstart -k gui/\$(id -u)/com.sirius.chatgpt-aion-bridge   # 重启"
    echo "  launchctl bootout gui/\$(id -u)/com.sirius.chatgpt-aion-bridge          # 停止"
  fi
  exit 0
fi

PID=$(cat data/bridge.pid)
if ! kill -0 "$PID" 2>/dev/null; then
  echo "进程 $PID 已不存在"
  rm -f data/bridge.pid
  exit 0
fi

kill "$PID" 2>/dev/null || true
i=0
while kill -0 "$PID" 2>/dev/null && [ $i -lt 50 ]; do
  sleep 0.1
  i=$((i + 1))
done
if kill -0 "$PID" 2>/dev/null; then
  kill -9 "$PID" 2>/dev/null || true
fi
rm -f data/bridge.pid
echo "bridge 已停止"
