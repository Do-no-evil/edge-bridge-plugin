#!/bin/sh
# 启动桥接服务（后台），并把 PID 写入 data/bridge.pid
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$DIR"

PORT=$(node --input-type=module -e "import {loadConfig} from './src/config.mjs'; console.log(loadConfig({create:false}).port)")

# 判断「已经在跑」不能只看 data/bridge.pid：这个文件只在用本脚本启动时才会写，
# LaunchAgent（com.sirius.chatgpt-aion-bridge）拉起的进程根本不写它，文件里可能
# 躺着一个早就死掉的 PID。过去就因此照常再起一份，抢 8765 端口失败（serve.log
# 里的 EADDRINUSE 就是这么来的）。进程存在性以端口和进程表为准。
port_in_use() {
  curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1
}
running_pid() {
  if [ -f data/bridge.pid ] && kill -0 "$(cat data/bridge.pid)" 2>/dev/null; then
    cat data/bridge.pid
    return 0
  fi
  ps -axo pid,command | grep "[b]ridge.mjs serve" | awk 'NR==1{print $1}'
}

if port_in_use; then
  EXISTING=$(running_pid || true)
  echo "bridge 已在运行（pid ${EXISTING:-未知}），端口 $PORT 已被占用，不再启动第二份。"
  echo "若这份是 LaunchAgent 拉起的，请用: launchctl kickstart -k gui/\$(id -u)/com.sirius.chatgpt-aion-bridge"
  exit 0
fi

mkdir -p data
nohup node bridge.mjs serve >> data/serve.log 2>&1 &
echo $! > data/bridge.pid
sleep 1

if port_in_use; then
  echo "bridge 已启动: http://127.0.0.1:$PORT  (pid $(cat data/bridge.pid))"
  echo "日志: $DIR/data/serve.log"
else
  echo "启动失败，最近日志："
  tail -n 20 data/serve.log || true
  rm -f data/bridge.pid
  exit 1
fi
