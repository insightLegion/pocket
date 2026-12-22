#!/usr/bin/env bash
# Installs Pocket for the user who runs it: copies it to ~/pocket, installs its packages, and starts it as a service.
# Options (environment): POCKET_DIR (default ~/pocket), PORT (default 8123), SERVICE (default pocket).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=${POCKET_DIR:-$HOME/pocket}; port=${PORT:-8123}; svc=${SERVICE:-pocket}; me=$(id -un)
say() { printf '\n== %s\n' "$*"; }
die() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

say "Checking what Pocket needs"
command -v node >/dev/null || die "Node.js is not installed (version 20 or newer is needed)."
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || die "Node.js $(node -v) is too old; version 20 or newer is needed."
command -v npm >/dev/null || die "npm is not installed."
claude=$(command -v claude || true); [ -n "$claude" ] || [ ! -x "$HOME/.local/bin/claude" ] || claude=$HOME/.local/bin/claude
[ -n "$claude" ] || die "Claude Code is not installed for $me. Install it, sign in once by running 'claude', then run this again."
command -v systemctl >/dev/null || die "systemd is not available on this machine."
sudo -n true 2>/dev/null || sudo true || die "sudo is needed to install the service."
command -v zip >/dev/null || echo "Note: 'zip' is not installed; downloading folders from the file browser will not work until it is (sudo apt install zip)."
if systemctl list-unit-files "$svc.service" >/dev/null 2>&1 && systemctl cat "$svc" 2>/dev/null | grep -q "^WorkingDirectory=" && ! systemctl cat "$svc" | grep -q "^WorkingDirectory=$dir$"; then
  die "A service called '$svc' already exists for another folder. Run again with SERVICE=another-name."
fi
if (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null && ! systemctl is-active -q "$svc"; then die "Port $port is in use. Run again with PORT=another-number."; fi

say "Copying Pocket to $dir"
mkdir -p "$dir"
if [ "$here" != "$dir" ]; then cp -r "$here"/. "$dir"/; fi
cd "$dir"; npm ci --omit=dev --no-audit --no-fund --loglevel=error

say "Installing the service '$svc'"
sudo tee /etc/systemd/system/$svc.service >/dev/null <<UNIT
[Unit]
Description=Pocket: phone front end for Claude Code
After=network.target
[Service]
User=$me
WorkingDirectory=$dir
Environment=HOME=$HOME PORT=$port CLAUDE_BIN=$claude PATH=$(dirname "$claude"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=MALLOC_ARENA_MAX=2
ExecStart=$(command -v node) --optimize-for-size --max-semi-space-size=1 --expose-gc server.mjs
ExecReload=/bin/kill -USR2 \$MAINPID
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable -q "$svc"
sudo systemctl restart "$svc"
for i in $(seq 50); do curl -sf -o /dev/null "http://127.0.0.1:$port/" && break; sleep .2; done
curl -sf -o /dev/null "http://127.0.0.1:$port/" || { journalctl -u "$svc" -n 20 --no-pager; die "Pocket did not start. The log is above."; }

say "Pocket is running on 127.0.0.1:$port (only this machine can reach it)"
if [ -n "${VSCODE_PROXY_URI:-}" ]; then echo "Open: ${VSCODE_PROXY_URI//\{\{port\}\}/$port}"
else echo "Open it through code-server: <your code-server address>/proxy/$port/   (or: ssh -L $port:127.0.0.1:$port this-machine, then http://127.0.0.1:$port/)"; fi
echo "Update later: copy new files into $dir, then: sudo systemctl reload $svc   (waits until no chat is working)"
echo "Remove: sudo systemctl disable --now $svc && sudo rm /etc/systemd/system/$svc.service && rm -r $dir"
