#!/bin/bash
# Turns on the RPS Discord bot. Run it once; run it again to replace the token.
#   ~/.duelingbook-rpc/setup-bot.sh
# The token is typed here (hidden), stored in secrets.json readable only by you, and never printed.
# Everyone needs their OWN Discord application for this — the bot's identity comes from the token.
set -uo pipefail

APP="$HOME/.duelingbook-rpc"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
[ -f "$APP/lib/bot.js" ] || APP="$HERE"
if [ ! -f "$APP/lib/bot.js" ]; then
  echo "This install predates the bot. Re-run the installer first:" >&2
  echo "  curl -fsSL https://raw.githubusercontent.com/ProgrammerSweettart/duelingbook-rpc/main/install.sh | bash" >&2
  exit 1
fi

NODE=""
for c in "$APP/node/bin/node" "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -n "$c" ] && [ -x "$c" ] && NODE="$c" && break
done
[ -n "$NODE" ] || { echo "Node not found — re-run the installer." >&2; exit 1; }
[ -d "$APP/node_modules/discord.js" ] || { echo "The Discord library isn't installed — re-run the installer." >&2; exit 1; }

PORT="$("$NODE" -p "require('$APP/config.json').port || 41337" 2>/dev/null || echo 41337)"
OS="$(uname -s)"
openurl() { if [ "$OS" = "Darwin" ]; then open "$1" >/dev/null 2>&1; elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$1" >/dev/null 2>&1; fi; true; }
b() { printf '\033[1m%s\033[0m\n' "$*"; }

b "RPS bot setup"
cat <<'EOF'

In the Discord Developer Portal (https://discord.com/developers/applications):
  1. "New Application" (or open one of yours) → the "Bot" tab.
  2. "Reset Token", confirm, and copy the token.
  3. Under "Privileged Gateway Intents", switch ON  MESSAGE CONTENT INTENT  (lets it see pasted links).
  4. Switch OFF  PUBLIC BOT  (so nobody else can add your bot to their server). Save.

EOF
openurl "https://discord.com/developers/applications"

TOKEN=""
for _ in 1 2 3; do
  printf 'Paste the bot token (it stays hidden), then press Enter: '
  IFS= read -rs TOKEN || TOKEN=""
  echo
  TOKEN="$(printf '%s' "$TOKEN" | tr -d '[:space:]')"
  if printf '%s' "$TOKEN" | grep -Eq '^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$'; then break; fi
  echo "  That doesn't look like a bot token (three parts separated by dots). Try again."
  TOKEN=""
done
[ -n "$TOKEN" ] || { echo "No token saved." >&2; exit 1; }

# The first part of a bot token is the bot's application id, base64url-encoded.
APP_ID="$(printf '%s' "$TOKEN" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=s.split(".")[0].replace(/-/g,"+").replace(/_/g,"/");const id=Buffer.from(p,"base64").toString("utf8");process.stdout.write(/^\d{15,22}$/.test(id)?id:"")})')"
[ -n "$APP_ID" ] || { echo "Couldn't read the application id from that token — copy it again from the Bot tab." >&2; exit 1; }

( umask 077; printf '{"botToken":"%s"}\n' "$TOKEN" > "$APP/secrets.json" )
chmod 600 "$APP/secrets.json"
unset TOKEN
echo "  saved (only your user can read it) — bot application $APP_ID"

if [ "$OS" = "Darwin" ]; then launchctl kickstart -k "gui/$(id -u)/com.duelingbook.rpc" >/dev/null 2>&1 || true
else systemctl --user restart duelingbook-rpc >/dev/null 2>&1 || true; fi

printf '  connecting'
STATUS=""
for _ in $(seq 1 25); do
  sleep 1; printf '.'
  STATUS="$(curl -fsS "http://127.0.0.1:$PORT/health" 2>/dev/null | sed -n 's/.*"bot":{"status":"\([a-z-]*\)".*/\1/p' || true)"
  case "$STATUS" in ready|invalid-token) break ;; esac
done
echo
LOGHINT="tail -20 ~/Library/Logs/duelingbook-rpc.log"; [ "$OS" = "Darwin" ] || LOGHINT="journalctl --user -u duelingbook-rpc -n 20"
case "$STATUS" in
  ready) echo "  the bot is online" ;;
  invalid-token) echo "Discord rejected that token. Reset it again in the portal and re-run this." >&2; exit 1 ;;
  *) echo "  couldn't confirm the bot came online yet (status: ${STATUS:-unknown}). If it stays offline, the log says why:"
     echo "  $LOGHINT" ;;
esac

INVITE="https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot%20applications.commands&permissions=84992"
cat <<EOF

$(b "Last step: add the bot to your server")
  $INVITE
  (pick your server and click Authorize)

Then in Discord:  paste a replay link, or  /rps user name:<someone>
The bot only answers you — the Discord account that owns this application.
EOF
openurl "$INVITE"
