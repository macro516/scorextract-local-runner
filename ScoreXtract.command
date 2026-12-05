#!/bin/sh
# Finder opens .command files in Terminal. Linux can execute this script as well.
set -eu
cd "$(dirname "$0")"
if command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  exec node start.mjs --launch
fi
case "$(uname -s)" in Darwin) platform=darwin ;; Linux) platform=linux ;; *) exit 1 ;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; amd64|x86_64) arch=x64 ;; *) echo "Unsupported CPU"; exit 1 ;; esac
runtime="node-v24.22.3-$platform-$arch"
cache="${XDG_DATA_HOME:-$HOME/.local/share}/score-scope/runtime"
mkdir -p "$cache"
if [ ! -x "$cache/$runtime/bin/node" ]; then
  echo "ScoreXtract: Preparing Node.js…"
  tmp=$(mktemp -d "$cache/install.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  archive="$runtime.tar.gz"
  curl -fL --retry 2 --connect-timeout 20 "https://nodejs.org/dist/v24.22.3/$archive" -o "$tmp/$archive"
  expected=$(awk -v name="$archive" '$2 == name {print $1}' launcher/node-sha256.txt)
  if command -v sha256sum >/dev/null; then actual=$(sha256sum "$tmp/$archive"); else actual=$(shasum -a 256 "$tmp/$archive"); fi
  [ "${actual%% *}" = "$expected" ] || { echo "Node.js checksum mismatch"; exit 1; }
  tar -xzf "$tmp/$archive" -C "$tmp"
  # Publish only a fully extracted runtime, including during simultaneous starts.
  "$tmp/$runtime/bin/node" -e 'try {require("fs").renameSync(process.argv[1],process.argv[2])} catch(e){if(!["ENOTEMPTY","EEXIST"].includes(e.code))throw e}' "$tmp/$runtime" "$cache/$runtime"
  rm -rf "$tmp"
  trap - EXIT
fi
exec "$cache/$runtime/bin/node" start.mjs --launch
