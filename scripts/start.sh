#!/bin/sh
# 启动桥接服务（后台），并把 PID 写入 data/bridge.pid
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$DIR"

PORT=$(node --input-type=module -e "import {loadConfig} from './src/config.mjs'; console.log(loadConfig({create:false}).port)")

if [ -f data/bridge.pid ] && kill -0 "$(cat data/bridge.pid)" 2>/dev/null; then
  echo "bridge 已在运行 (pid $(cat data/bridge.pid), port $PORT)"
  exit 0
fi

mkdir -p data
nohup node bridge.mjs serve >> data/serve.log 2>&1 &
echo $! > data/bridge.pid
sleep 1

if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo "bridge 已启动: http://127.0.0.1:$PORT  (pid $(cat data/bridge.pid))"
  echo "日志: $DIR/data/serve.log"
else
  echo "启动失败，最近日志："
  tail -n 20 data/serve.log || true
  rm -f data/bridge.pid
  exit 1
fi
