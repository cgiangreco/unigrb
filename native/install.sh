#!/usr/bin/env bash
# Registers the yt-dlp helper with Brave / Chrome / Chromium (Linux, current user).
# Re-run it if you move this folder. Remove with: ./install.sh --uninstall
set -euo pipefail

NAME="com.unigrb.ytdlp"
EXT_ID="ifngahlaebgempilfomgonfedmpenfgb"   # fixed by the "key" in manifest.json
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST="$HERE/unigrb_host.py"

DIRS=(
  "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Browser-Beta/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Browser-Nightly/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Origin/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Origin-Nightly/NativeMessagingHosts"
  "$HOME/.config/google-chrome/NativeMessagingHosts"
  "$HOME/.config/chromium/NativeMessagingHosts"
)

for d in "${DIRS[@]}"; do
  parent="$(dirname "$d")"
  [ -d "$parent" ] || continue
  if [ "${1:-}" = "--uninstall" ]; then
    rm -f "$d/$NAME.json" && echo "removed $d/$NAME.json"
    continue
  fi
  mkdir -p "$d"
  cat > "$d/$NAME.json" <<EOF
{
  "name": "$NAME",
  "description": "unigrb yt-dlp helper",
  "path": "$HOST",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
  echo "installed $d/$NAME.json"
done

[ "${1:-}" = "--uninstall" ] || chmod +x "$HOST"
