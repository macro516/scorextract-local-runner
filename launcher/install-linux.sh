#!/bin/sh
set -eu
umask 077
systemctl --user show-environment >/dev/null || {
  echo "Open a terminal in a Linux desktop session with systemd user services." >&2
  exit 1
}
source_dir=$(cd "$(dirname "$0")/.." && pwd)
base="$HOME/.local/share/ScoreXtract"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit=scorextract-runner.service
mkdir -p "$base" "$units"
if [ ! -f "$base/scorextract.config.json" ]; then
  cp "$source_dir/scorextract.config.json" "$base/"
fi
release=$(mktemp -d "$base/runner.XXXXXX")
cp -R "$source_dir/." "$release/"
chmod u+x "$release/ScoreXtract.command"
cat > "$units/$unit" <<UNIT
[Unit]
Description=ScoreXtract local runner

[Service]
ExecStart="%h/.local/share/ScoreXtract/${release##*/}/ScoreXtract.command"
Environment="SCOREXTRACT_CONFIG_DIR=%h/.local/share/ScoreXtract"
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user stop "$unit"
rm -f "$base/runner-port.txt"
systemctl --user start "$unit"
echo "Starting ScoreXtract. The first run may take a few minutes to download tools."
count=0
while [ "$count" -lt 180 ]; do
  port=$(head -n 1 "$base/runner-port.txt" 2>/dev/null || true)
  case "$port" in ''|*[!0-9]*) port= ;; esac
  if [ -n "$port" ] && curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/api/runner-status" 2>/dev/null | grep -q '"scorextract-v2"'; then
    url="https://scorextract.pages.dev/?port=$port"
    printf 'Runner ready on port %s. Open %s\n' "$port" "$url"
    if command -v xdg-open >/dev/null 2>&1; then xdg-open "$url" >/dev/null 2>&1 & fi
    exit 0
  fi
  count=$((count + 1))
  sleep 2
done
echo "No ready Local Runner. In Terminal, run: journalctl --user -u scorextract-runner.service -n 30" >&2
exit 1
