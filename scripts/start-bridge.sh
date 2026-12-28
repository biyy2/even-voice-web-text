#!/usr/bin/env sh
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"
if [ ! -f "$ROOT/bridge/dist/src/index.js" ]; then
  echo "Building bridge..."
  npm --prefix bridge run build
fi
exec npm --prefix bridge start
