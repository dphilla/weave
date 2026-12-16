#!/usr/bin/env bash
# Run the Weave JSPI checks in real headless Chrome.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "$ROOT"

resolve_executable() {
  local candidate="$1" resolved
  if [[ "$candidate" == */* ]]; then
    [[ -f "$candidate" && -x "$candidate" ]] || return 1
    printf '%s\n' "$candidate"
    return 0
  fi
  resolved="$(command -v "$candidate" 2>/dev/null || true)"
  [[ -n "$resolved" && -f "$resolved" && -x "$resolved" ]] || return 1
  printf '%s\n' "$resolved"
}

NODE_BIN="$(resolve_executable "${NODE_BIN:-node}")" || {
  printf '%s\n' 'Node.js 22+ is required; set NODE_BIN to its executable' >&2
  exit 1
}
"$NODE_BIN" -e '
  if (Number(process.versions.node.split(".")[0]) < 22 || typeof WebSocket !== "function") {
    console.error("Node.js 22+ with its built-in WebSocket client is required");
    process.exit(1);
  }
'

find_chrome() {
  local candidate
  if [[ -n "${CHROME_BIN:-}" ]]; then
    resolve_executable "$CHROME_BIN"
    return $?
  fi
  if [[ "$(uname -s)" == Darwin ]]; then
    for candidate in \
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
      '/Applications/Chromium.app/Contents/MacOS/Chromium' \
      google-chrome google-chrome-stable chromium chromium-browser; do
      if resolve_executable "$candidate"; then return 0; fi
    done
  else
    for candidate in google-chrome google-chrome-stable chromium chromium-browser; do
      if resolve_executable "$candidate"; then return 0; fi
    done
  fi
  return 1
}

CHROME_BIN="$(find_chrome)" || {
  printf '%s\n' 'Chrome/Chromium is required; set CHROME_BIN to its executable' >&2
  exit 1
}

CHROME_BIN="$CHROME_BIN" "$NODE_BIN" js/test-support/browser-jspi-smoke.mjs
