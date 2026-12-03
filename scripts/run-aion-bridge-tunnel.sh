#!/bin/sh
# managed-by: com.sirius.chatgpt-aion-bridge.tunnel-launchagent
set -u
umask 077

PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd -P) || exit 70
CLIENT_PATH_FILE="$PROJECT_ROOT/data/aion-bridge-tunnel-client.path"
LOG_FILE="$PROJECT_ROOT/data/aion-bridge-tunnel-launchagent.log"
LOG_MARKER='# managed-by: com.sirius.chatgpt-aion-bridge.tunnel-launchagent'
KEY_FILE="$HOME/.config/tunnel-client/control-plane-api-key"
PROFILE_FILE="$HOME/.config/tunnel-client/aion-bridge-live.yaml"

ensure_log_file() {
  [ ! -L "$LOG_FILE" ] || return 1
  if [ ! -e "$LOG_FILE" ]; then
    (umask 077; set -C; printf '%s\n' "$LOG_MARKER" > "$LOG_FILE") 2>/dev/null || true
  fi
  [ -f "$LOG_FILE" ] || return 1
  IFS= read -r current_marker < "$LOG_FILE" || current_marker=
  [ "$current_marker" = "$LOG_MARKER" ]
}

log_line() {
  ensure_log_file || return 0
  log_size=$(/usr/bin/stat -f '%z' "$LOG_FILE" 2>/dev/null || printf '0')
  case "$log_size" in *[!0-9]*|'') log_size=0 ;; esac
  if [ "$log_size" -ge 1048576 ]; then
    suffix=1
    while [ -e "$LOG_FILE.$suffix" ]; do suffix=$((suffix + 1)); done
    if mv "$LOG_FILE" "$LOG_FILE.$suffix" 2>/dev/null; then
      (umask 077; set -C; printf '%s\n' "$LOG_MARKER" > "$LOG_FILE") 2>/dev/null || true
    fi
  fi
  ensure_log_file || return 0
  printf '[%s] %s\n' "$(/bin/date '+%Y-%m-%dT%H:%M:%S%z')" "$1" >> "$LOG_FILE"
}

fail_closed() {
  log_line "$1"
  exit 78
}

terminate() {
  log_line 'LaunchAgent requested stop.'
  exit 0
}
trap terminate TERM INT HUP

[ -n "${HOME:-}" ] || fail_closed 'HOME is unavailable; tunnel not started.'
[ -f "$KEY_FILE" ] && [ ! -L "$KEY_FILE" ] && [ -r "$KEY_FILE" ] || \
  fail_closed 'Credential file is missing, unreadable, or a symlink; tunnel not started.'
[ -s "$KEY_FILE" ] || fail_closed 'Credential file is empty; tunnel not started.'
key_mode=$(/usr/bin/stat -f '%Lp' "$KEY_FILE" 2>/dev/null || true)
key_owner=$(/usr/bin/stat -f '%u' "$KEY_FILE" 2>/dev/null || true)
[ "$key_mode" = '600' ] || fail_closed 'Credential file mode is not 600; tunnel not started.'
[ "$key_owner" = "$(/usr/bin/id -u)" ] || fail_closed 'Credential file owner is not the current user; tunnel not started.'
[ -f "$PROFILE_FILE" ] && [ -r "$PROFILE_FILE" ] || \
  fail_closed 'Tunnel profile is missing or unreadable; tunnel not started.'

path_marker=
TUNNEL_CLIENT=
{
  IFS= read -r path_marker || true
  IFS= read -r TUNNEL_CLIENT || true
} < "$CLIENT_PATH_FILE"
[ "$path_marker" = "$LOG_MARKER" ] || fail_closed 'Tunnel-client path marker is invalid; tunnel not started.'
case "$TUNNEL_CLIENT" in /*) ;; *) fail_closed 'Tunnel-client path is not absolute; tunnel not started.' ;; esac
[ -x "$TUNNEL_CLIENT" ] || fail_closed 'Tunnel-client executable is unavailable; tunnel not started.'

IFS= read -r CONTROL_PLANE_API_KEY < "$KEY_FILE" || true
[ -n "$CONTROL_PLANE_API_KEY" ] || fail_closed 'Credential file has no first-line value; tunnel not started.'
export CONTROL_PLANE_API_KEY

if ! /usr/bin/nc -z -w 2 127.0.0.1 7890 >/dev/null 2>&1; then
  log_line 'HTTP proxy 127.0.0.1:7890 is unavailable; waiting for it.'
  while ! /usr/bin/nc -z -w 2 127.0.0.1 7890 >/dev/null 2>&1; do
    sleep 30
  done
  log_line 'HTTP proxy is available; starting tunnel-client.'
fi

if /usr/bin/pgrep -x tunnel-client >/dev/null 2>&1; then
  log_line 'Another tunnel-client process is running; waiting to avoid a duplicate.'
  while /usr/bin/pgrep -x tunnel-client >/dev/null 2>&1; do
    sleep 30
  done
  log_line 'Other tunnel-client process exited; starting managed tunnel.'
fi

log_line 'Starting tunnel-client for profile aion-bridge-live.'
exec "$TUNNEL_CLIENT" run --profile aion-bridge-live \
  --control-plane.http-proxy=http://127.0.0.1:7890 >/dev/null 2>&1
exit_status=$?
log_line "Could not execute tunnel-client (status $exit_status)."
exit "$exit_status"
