#!/usr/bin/env bash
# Registers the unigrb yt-dlp helper with Chromium-based browsers (Brave, Chrome,
# Chromium, Vivaldi, Edge) and Firefox-based ones (Firefox, LibreWolf, Floorp),
# for the current user on Linux.
# Re-run it if you move this folder or install another browser.
# Remove with: ./install.sh --uninstall
set -euo pipefail

NAME="com.unigrb.ytdlp"
CHROME_ID="ifngahlaebgempilfomgonfedmpenfgb"   # fixed by the "key" in manifest.json
GECKO_ID="unigrb@cgiangreco"                  # browser_specific_settings.gecko.id (Firefox build)
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST="$HERE/unigrb_host.py"

# Chromium-style folders: written only if the browser's config folder exists.
CHROMIUM_DIRS=(
  "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Browser-Beta/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Browser-Nightly/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Origin/NativeMessagingHosts"
  "$HOME/.config/BraveSoftware/Brave-Origin-Nightly/NativeMessagingHosts"
  "$HOME/.config/google-chrome/NativeMessagingHosts"
  "$HOME/.config/chromium/NativeMessagingHosts"
  "$HOME/.config/vivaldi/NativeMessagingHosts"
  "$HOME/.config/microsoft-edge/NativeMessagingHosts"
)
# Firefox-style folders. ~/.mozilla is always written (Firefox, and forks that
# reuse it); the others only if that browser is present.
FIREFOX_DIRS=(
  "$HOME/.mozilla/native-messaging-hosts"
  "$HOME/.librewolf/native-messaging-hosts"
  "$HOME/.floorp/native-messaging-hosts"
)

uninstall=false
[ "${1:-}" = "--uninstall" ] && uninstall=true

write() { # dir, "allowed" json line
  local d="$1" allowed="$2"
  if $uninstall; then
    [ -f "$d/$NAME.json" ] && rm -f "$d/$NAME.json" && echo "removed $d/$NAME.json"
    return 0
  fi
  mkdir -p "$d"
  cat > "$d/$NAME.json" <<EOF
{
  "name": "$NAME",
  "description": "unigrb yt-dlp helper",
  "path": "$HOST",
  "type": "stdio",
  $allowed
}
EOF
  echo "installed $d/$NAME.json"
}

for d in "${CHROMIUM_DIRS[@]}"; do
  [ -d "$(dirname "$d")" ] || continue
  write "$d" "\"allowed_origins\": [\"chrome-extension://$CHROME_ID/\"]"
done

for d in "${FIREFOX_DIRS[@]}"; do
  if [ "$d" != "$HOME/.mozilla/native-messaging-hosts" ] && [ ! -d "$(dirname "$d")" ]; then continue; fi
  write "$d" "\"allowed_extensions\": [\"$GECKO_ID\"]"
done

$uninstall || chmod +x "$HOST"
