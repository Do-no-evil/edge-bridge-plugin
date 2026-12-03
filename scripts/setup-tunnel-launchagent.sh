#!/bin/sh
# Install/manage the user LaunchAgent for the Aion Bridge tunnel-client.
set -u
umask 077

LABEL='com.sirius.aion-bridge-tunnel'
MARKER='com.sirius.chatgpt-aion-bridge.tunnel-launchagent'
WRAPPER_MARKER='# managed-by: com.sirius.chatgpt-aion-bridge.tunnel-launchagent'
PATH_MARKER='# managed-by: com.sirius.chatgpt-aion-bridge.tunnel-launchagent'
LOG_MARKER='# managed-by: com.sirius.chatgpt-aion-bridge.tunnel-launchagent'

PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd -P) || {
  printf '%s\n' 'Unable to locate the project directory.' >&2
  exit 1
}
WRAPPER="$PROJECT_ROOT/scripts/run-aion-bridge-tunnel.sh"
CLIENT_PATH_FILE="$PROJECT_ROOT/data/aion-bridge-tunnel-client.path"
LOG_FILE="$PROJECT_ROOT/data/aion-bridge-tunnel-launchagent.log"

USER_HOME=${HOME:-}
if [ -z "$USER_HOME" ] || [ "${USER_HOME#/}" = "$USER_HOME" ]; then
  printf '%s\n' 'HOME must be set to an absolute path.' >&2
  exit 1
fi
PLIST_DIR="$USER_HOME/Library/LaunchAgents"
PLIST="$PLIST_DIR/$LABEL.plist"
KEY_FILE="$USER_HOME/.config/tunnel-client/control-plane-api-key"
PROFILE_FILE="$USER_HOME/.config/tunnel-client/aion-bridge-live.yaml"
DOMAIN="gui/$(/usr/bin/id -u)"

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

usage() {
  cat <<EOF
Usage: $0 {install|start|status|stop|uninstall|help}

  install    Write the wrapper and user LaunchAgent, then start it when safe.
  start      Load/start the LaunchAgent if no manual tunnel-client is running.
  status     Show this LaunchAgent and tunnel-client process status.
  stop       Stop only this LaunchAgent; never signal an unrelated PID.
  uninstall  Stop this LaunchAgent and remove only files carrying our marker.
  help       Show this help.

The tunnel credential is read at runtime from:
  $KEY_FILE
It is never written to the plist or the project logs.
EOF
}

check_managed_file() {
  file=$1
  marker=$2
  [ -f "$file" ] && [ ! -L "$file" ] || return 1
  IFS= read -r first_line < "$file" || first_line=
  [ "$first_line" = "$marker" ]
}

plist_is_managed() {
  [ -f "$PLIST" ] && [ ! -L "$PLIST" ] && /usr/bin/grep -Fq "<string>$MARKER</string>" "$PLIST"
}

wrapper_is_managed() {
  [ -f "$WRAPPER" ] && [ ! -L "$WRAPPER" ] || return 1
  {
    IFS= read -r first_line || return 1
    IFS= read -r second_line || return 1
  } < "$WRAPPER"
  [ "$first_line" = '#!/bin/sh' ] && [ "$second_line" = "$WRAPPER_MARKER" ]
}

client_path_is_managed() {
  check_managed_file "$CLIENT_PATH_FILE" "$PATH_MARKER"
}

verify_installation() {
  plist_is_managed || fail "the target plist is missing or is not managed by this script: $PLIST"
  wrapper_is_managed || fail "the target wrapper is missing or is not managed by this script: $WRAPPER"
  client_path_is_managed || fail "the tunnel-client path file is missing or is not managed by this script"
  /usr/bin/plutil -lint "$PLIST" >/dev/null 2>&1 || fail "the installed plist does not pass plutil -lint"
}

check_key_and_profile() {
  [ -f "$KEY_FILE" ] && [ ! -L "$KEY_FILE" ] && [ -r "$KEY_FILE" ] || \
    fail "credential file is missing, unreadable, or a symlink: $KEY_FILE"
  [ -s "$KEY_FILE" ] || fail 'credential file is empty'
  key_mode=$(/usr/bin/stat -f '%Lp' "$KEY_FILE" 2>/dev/null || true)
  key_owner=$(/usr/bin/stat -f '%u' "$KEY_FILE" 2>/dev/null || true)
  current_uid=$(/usr/bin/id -u)
  [ "$key_mode" = '600' ] || fail 'credential file must have mode 600'
  [ "$key_owner" = "$current_uid" ] || fail 'credential file must be owned by the current user'
  [ -f "$PROFILE_FILE" ] && [ -r "$PROFILE_FILE" ] || \
    fail "profile file is missing or unreadable: $PROFILE_FILE"
}

read_tunnel_client_path() {
  client_marker=
  TUNNEL_CLIENT=
  {
    IFS= read -r client_marker || true
    IFS= read -r TUNNEL_CLIENT || true
  } < "$CLIENT_PATH_FILE"
  [ "$client_marker" = "$PATH_MARKER" ] || return 1
  case "$TUNNEL_CLIENT" in
    /*) ;;
    *) return 1 ;;
  esac
  [ -x "$TUNNEL_CLIENT" ]
}

get_loaded_job() {
  LOADED=0
  LOADED_PID=
  found_pid=$(launchctl list 2>/dev/null | /usr/bin/awk -v label="$LABEL" \
    '$3 == label { print $1; found = 1; exit } END { if (!found) exit 1 }') || return 0
  LOADED=1
  LOADED_PID=$found_pid
}

manual_tunnel_pids() {
  /usr/bin/pgrep -x tunnel-client 2>/dev/null || true
}

has_unmanaged_tunnel_process() {
  allowed_pid=$1
  process_pids=$(manual_tunnel_pids)
  [ -n "$process_pids" ] || return 1
  while IFS= read -r process_pid; do
    [ -n "$process_pid" ] || continue
    [ "$process_pid" = "$allowed_pid" ] && continue
    return 0
  done <<EOF
$process_pids
EOF
  return 1
}

print_unmanaged_tunnel_processes() {
  process_pids=$(manual_tunnel_pids)
  if [ -n "$process_pids" ]; then
    printf 'Found tunnel-client process(es): %s\n' "$(printf '%s' "$process_pids" | tr '\n' ' ')"
  fi
}

start_job() {
  verify_installation
  check_key_and_profile
  read_tunnel_client_path || fail 'the configured tunnel-client absolute path is invalid or not executable'
  get_loaded_job
  if [ "$LOADED" -eq 1 ]; then
    if [ "$LOADED_PID" != '-' ] && [ -n "$LOADED_PID" ]; then
      if has_unmanaged_tunnel_process "$LOADED_PID"; then
        print_unmanaged_tunnel_processes
        fail 'another tunnel-client process is running; refusing to start a second instance'
      fi
      printf 'LaunchAgent is already running (pid %s).\n' "$LOADED_PID"
      return 0
    fi
    if has_unmanaged_tunnel_process '-'; then
      print_unmanaged_tunnel_processes
      fail 'a manual or unrelated tunnel-client process is running; refusing to start a second instance'
    fi
    launchctl kickstart "$DOMAIN/$LABEL" || fail 'launchctl could not start the loaded LaunchAgent'
    printf 'Started LaunchAgent %s.\n' "$LABEL"
    return 0
  fi

  if has_unmanaged_tunnel_process '-'; then
    print_unmanaged_tunnel_processes
    fail 'a manual or unrelated tunnel-client process is running; refusing to start a second instance'
  fi
  launchctl bootstrap "$DOMAIN" "$PLIST" || fail 'launchctl bootstrap failed'
  printf 'Loaded and started LaunchAgent %s.\n' "$LABEL"
}

write_wrapper() {
  wrapper_tmp="$WRAPPER.tmp.$$"
  cat > "$wrapper_tmp" <<'WRAPPER_EOF'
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
WRAPPER_EOF
  chmod 700 "$wrapper_tmp" || fail 'could not set wrapper permissions'
  mv -f "$wrapper_tmp" "$WRAPPER" || fail 'could not install wrapper'
}

write_client_path() {
  resolved_client=$1
  client_path_tmp="$CLIENT_PATH_FILE.tmp.$$"
  {
    printf '%s\n' "$PATH_MARKER"
    printf '%s\n' "$resolved_client"
  } > "$client_path_tmp" || fail 'could not write tunnel-client path file'
  chmod 600 "$client_path_tmp" || fail 'could not secure tunnel-client path file'
  mv -f "$client_path_tmp" "$CLIENT_PATH_FILE" || fail 'could not install tunnel-client path file'
}

xml_escape() {
  printf '%s' "$1" | /usr/bin/sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g' \
    -e "s/'/\&apos;/g"
}

write_plist() {
  plist_tmp="$PLIST.tmp.$$"
  wrapper_xml=$(xml_escape "$WRAPPER")
  project_xml=$(xml_escape "$PROJECT_ROOT")
  home_xml=$(xml_escape "$USER_HOME")
  cat > "$plist_tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>Comment</key>
  <string>$MARKER</string>
  <key>ProgramArguments</key>
  <array>
    <string>$wrapper_xml</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$project_xml</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$home_xml</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>45</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
EOF
  /usr/bin/plutil -lint "$plist_tmp" || fail 'generated plist failed plutil -lint'
  chmod 600 "$plist_tmp" || fail 'could not secure plist permissions'
  mv -f "$plist_tmp" "$PLIST" || fail 'could not install plist'
}

install_agent() {
  [ -x /usr/bin/pgrep ] || fail 'pgrep is required to avoid starting a duplicate tunnel-client'
  [ -x /usr/bin/nc ] || fail 'macOS netcat (/usr/bin/nc) is required for the proxy readiness check'
  check_key_and_profile
  client_bin=$(command -v tunnel-client 2>/dev/null || true)
  [ -n "$client_bin" ] || fail 'tunnel-client was not found in PATH; install it or add it to PATH before running install'
  case "$client_bin" in
    /*) ;;
    *) fail 'command -v did not return an absolute tunnel-client path' ;;
  esac
  [ -x "$client_bin" ] || fail 'the resolved tunnel-client path is not executable'

  get_loaded_job
  if [ "$LOADED" -eq 1 ]; then
    if plist_is_managed && wrapper_is_managed && client_path_is_managed; then
      if [ "$LOADED_PID" != '-' ] && [ -n "$LOADED_PID" ] && has_unmanaged_tunnel_process "$LOADED_PID"; then
        print_unmanaged_tunnel_processes
        fail 'the managed LaunchAgent and another tunnel-client process are both present; left the current setup unchanged'
      fi
      printf 'LaunchAgent %s is already loaded; left its running state and files unchanged.\n' "$LABEL"
      return 0
    fi
    fail "LaunchAgent label $LABEL is already loaded from an unrecognized installation; left it untouched"
  fi

  if [ -e "$PLIST" ] && ! plist_is_managed; then
    fail "refusing to overwrite an existing unrecognized plist: $PLIST"
  fi
  if [ -e "$WRAPPER" ] && ! wrapper_is_managed; then
    fail "refusing to overwrite an existing unrecognized wrapper: $WRAPPER"
  fi
  if [ -e "$CLIENT_PATH_FILE" ] && ! client_path_is_managed; then
    fail "refusing to overwrite an existing unrecognized path file: $CLIENT_PATH_FILE"
  fi

  mkdir -p "$PLIST_DIR" "$PROJECT_ROOT/data" || fail 'could not create LaunchAgents or project data directory'
  write_client_path "$client_bin"
  write_wrapper
  write_plist
  printf 'Installed wrapper and validated plist: %s\n' "$PLIST"

  if has_unmanaged_tunnel_process '-'; then
    print_unmanaged_tunnel_processes
    printf '%s\n' 'Files are installed, but the LaunchAgent was not loaded to avoid a duplicate. Stop the manual tunnel yourself, then run this script with start.'
    return 0
  fi
  start_job
}

status_agent() {
  if plist_is_managed; then
    printf 'plist: installed and managed (%s)\n' "$PLIST"
    if /usr/bin/plutil -lint "$PLIST" >/dev/null 2>&1; then
      printf '%s\n' 'plist validation: OK'
    else
      printf '%s\n' 'plist validation: FAILED'
    fi
  elif [ -e "$PLIST" ]; then
    printf 'plist: exists but is not managed by this script (%s)\n' "$PLIST"
  else
    printf '%s\n' 'plist: not installed'
  fi
  get_loaded_job
  if [ "$LOADED" -eq 1 ]; then
    printf 'LaunchAgent: loaded (pid %s)\n' "$LOADED_PID"
  else
    printf '%s\n' 'LaunchAgent: not loaded'
  fi
  process_pids=$(manual_tunnel_pids)
  if [ -n "$process_pids" ]; then
    printf 'tunnel-client process PID(s): %s\n' "$(printf '%s' "$process_pids" | tr '\n' ' ')"
  else
    printf '%s\n' 'tunnel-client process: not found'
  fi
}

stop_agent() {
  if [ ! -e "$PLIST" ]; then
    printf '%s\n' 'No target plist is installed; no process was signaled.'
    return 0
  fi
  verify_installation
  get_loaded_job
  if [ "$LOADED" -eq 0 ]; then
    printf '%s\n' 'LaunchAgent is not loaded; no process was signaled.'
    print_unmanaged_tunnel_processes
    return 0
  fi
  launchctl bootout "$DOMAIN" "$PLIST" || fail 'launchctl bootout failed; no PID was signaled directly'
  get_loaded_job
  [ "$LOADED" -eq 0 ] || fail 'LaunchAgent still appears loaded after bootout'
  printf 'Stopped LaunchAgent %s.\n' "$LABEL"
  print_unmanaged_tunnel_processes
}

uninstall_agent() {
  if [ -e "$WRAPPER" ] && ! wrapper_is_managed; then
    fail "wrapper exists but is not managed by this script; left it untouched: $WRAPPER"
  fi
  if [ -e "$CLIENT_PATH_FILE" ] && ! client_path_is_managed; then
    fail 'tunnel-client path file is not managed by this script; left it untouched'
  fi
  get_loaded_job
  if [ -e "$PLIST" ]; then
    verify_installation
    if [ "$LOADED" -eq 1 ]; then
      launchctl bootout "$DOMAIN" "$PLIST" || fail 'launchctl bootout failed; files were preserved'
      get_loaded_job
      [ "$LOADED" -eq 0 ] || fail 'LaunchAgent still appears loaded; files were preserved'
    fi
    rm -f "$PLIST" || fail 'could not remove managed plist'
  elif [ "$LOADED" -eq 1 ]; then
    fail "label $LABEL is loaded but its managed plist is absent; left it untouched"
  fi
  if [ -e "$WRAPPER" ]; then
    rm -f "$WRAPPER" || fail 'could not remove managed wrapper'
  fi
  if [ -e "$CLIENT_PATH_FILE" ]; then
    rm -f "$CLIENT_PATH_FILE" || fail 'could not remove managed tunnel-client path file'
  fi
  printf '%s\n' 'Uninstalled the managed LaunchAgent and wrapper. Project logs were retained.'
  print_unmanaged_tunnel_processes
}

command_name=${1:-help}
case "$command_name" in
  install) install_agent ;;
  start) start_job ;;
  status) status_agent ;;
  stop) stop_agent ;;
  uninstall) uninstall_agent ;;
  help|-h|--help) usage ;;
  *) usage >&2; exit 2 ;;
esac
