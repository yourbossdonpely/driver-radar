#!/usr/bin/env bash
# DriverRadar portable launcher for macOS and Linux.
#
# Windows uses start.cmd (it needs Administrator rights for pnputil). The
# driver scan/install engine is Windows-only, so on macOS/Linux this starts
# the same local UI; the scan explains that PC drivers need a Windows build.
# Node.js 20+ is required; this script does not install it.
set -e
cd "$(dirname "$0")"
NODE="${NODE_EXE:-}"
if [ -z "$NODE" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE="$(command -v node)"
  elif [ -n "$HOME" ] && [ -x "$HOME/.local/bin/node" ]; then
    NODE="$HOME/.local/bin/node"
  elif [ -x "/usr/local/bin/node" ]; then
    NODE="/usr/local/bin/node"
  elif [ -x "/opt/homebrew/bin/node" ]; then
    NODE="/opt/homebrew/bin/node"
  fi
fi
if [ -z "$NODE" ]; then
  echo "DriverRadar needs Node.js 20 or newer. Install it, then run start.sh again."
  exit 1
fi
if ! "$NODE" --version | grep -q '^v\(2[0-9]\|[3-9][0-9]\)'; then
  echo "DriverRadar needs Node.js 20 or newer. Installed: $("$NODE" --version)"
  exit 1
fi
exec "$NODE" supervisor.js --open
