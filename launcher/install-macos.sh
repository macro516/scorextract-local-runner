#!/bin/sh
# Install the unpacked, verified release as a per-user launch agent.
set -eu
umask 077
[ "$(uname -s)" = Darwin ] || { echo "This installer requires macOS." >&2; exit 1; }
source_dir=$(cd "$(dirname "$0")/.." && pwd)
base="$HOME/Library/Application Support/ScoreXtract"
label=dev.scorextract.runner
agents="$HOME/Library/LaunchAgents"
plist="$agents/$label.plist"
domain="gui/$(id -u)"
mkdir -p "$base/releases" "$agents"
if [ ! -f "$base/scorextract.config.json" ]; then
  cp -n "$source_dir/scorextract.config.json" "$base/scorextract.config.json"
fi
release=$(mktemp -d "$base/releases/runner.XXXXXX")
cp -R "$source_dir/." "$release/"
config=$(mktemp "$base/agent.XXXXXX")
trap 'rm -f "$config"' EXIT
/usr/bin/plutil -create xml1 "$config"
/usr/bin/plutil -insert Label -string "$label" "$config"
/usr/bin/plutil -insert ProgramArguments -xml '<array/>' "$config"
/usr/bin/plutil -insert ProgramArguments.0 -string "$release/ScoreXtract.command" "$config"
/usr/bin/plutil -insert EnvironmentVariables -xml '<dict/>' "$config"
/usr/bin/plutil -insert EnvironmentVariables.SCOREXTRACT_CONFIG_DIR -string "$base" "$config"
/usr/bin/plutil -insert RunAtLoad -bool YES "$config"
/usr/bin/plutil -insert KeepAlive -xml '<dict><key>SuccessfulExit</key><false/></dict>' "$config"
/usr/bin/plutil -insert ThrottleInterval -integer 30 "$config"
/usr/bin/plutil -insert StandardOutPath -string "$base/runner.log" "$config"
/usr/bin/plutil -insert StandardErrorPath -string "$base/runner.log" "$config"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
fi
rm -f "$base/runner-port.txt"
mv -f "$config" "$plist"
launchctl enable "$domain/$label"
launchctl bootstrap "$domain" "$plist"
echo "Starting ScoreXtract. The first run may take a few minutes to download tools."
count=0
while [ "$count" -lt 180 ]; do
  port=$(head -n 1 "$base/runner-port.txt" 2>/dev/null || true)
  case "$port" in ''|*[!0-9]*) port= ;; esac
  if [ -n "$port" ] && curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/api/runner-status" 2>/dev/null | grep -q '"scorextract-v2"'; then
    url="https://scorextract.pages.dev/?port=$port"
    printf 'Runner ready on port %s. Open %s\n' "$port" "$url"
    /usr/bin/open "$url" || true
    exit 0
  fi
  count=$((count + 1))
  sleep 2
done
echo "The agent is installed but has not reported ready. See $base/runner.log for setup progress." >&2
exit 1
