#!/bin/sh
# 用 Cloudflare 快速隧道把本地桥接服务暴露为 HTTPS 地址，供 ChatGPT 自定义连接器调用。
# 注意：这会把本机 127.0.0.1:8765 暴露到公网，凭据是 URL 中的 secret 或 Bearer token。
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$DIR"

PORT=$(node --input-type=module -e "import {loadConfig} from './src/config.mjs'; console.log(loadConfig({create:false}).port)")

if ! command -v cloudflared >/dev/null 2>&1; then
  cat <<EOF
未找到 cloudflared。任选一种安装方式：

  brew install cloudflared

或直接下载官方二进制：
  https://github.com/cloudflare/cloudflared/releases/latest

安装后重新运行本脚本。隧道必须使用 --protocol http2（避免 QUIC 被网络阻断导致 530）。
EOF
  exit 1
fi

echo "本地服务: http://127.0.0.1:$PORT"
echo "MCP 路径: /mcp  （带鉴权）或 /mcp/<secretPath>（无鉴权备用）"
echo "运行后把输出的 https://<随机>.trycloudflare.com 地址填入 ChatGPT 自定义连接器。"
echo
exec cloudflared tunnel --protocol http2 --url "http://127.0.0.1:$PORT"
