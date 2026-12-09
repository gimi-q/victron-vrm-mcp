#!/usr/bin/env bash
# MCP conformance subset against the stateless HTTP transport, at both protocol eras.
#
#   npm run build && test/conformance/run.sh
#
# Starts dist/bin.js with MCP_TRANSPORT=http on 127.0.0.1:$CONFORMANCE_PORT (default 3917) and a
# dummy VRM token (no scenario reaches VRM), runs each scenario with the expected-failures baseline
# next to this script, and exits non-zero on any unexpected failure or stale baseline entry.
# Results land in $CONFORMANCE_OUT (default: a new temp dir), one checks.json per scenario.
set -euo pipefail

SUITE_VERSION="0.2.0-alpha.12"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PORT="${CONFORMANCE_PORT:-3917}"
URL="http://127.0.0.1:${PORT}/mcp"
OUT="${CONFORMANCE_OUT:-$(mktemp -d)}"
BASELINE="$HERE/expected-failures.yml"
mkdir -p "$OUT"

# Scenarios per protocol era. The plan's subset: init/discover, tools list, tool-call errors,
# DNS rebinding, resources and prompts, plus the 2026-07-28 header and resource-not-found checks.
MODERN=(server-stateless tools-list tools-call-error dns-rebinding-protection http-header-validation
  resources-list resources-read-text resources-templates-read sep-2164-resource-not-found
  prompts-list prompts-get-simple prompts-get-with-args)
LEGACY=(server-initialize tools-list tools-call-error dns-rebinding-protection
  resources-list resources-read-text resources-templates-read
  prompts-list prompts-get-simple prompts-get-with-args)

if [ ! -f "$ROOT/dist/bin.js" ]; then
  echo "dist/bin.js is missing: run npm run build first" >&2
  exit 2
fi

env -i PATH="$PATH" HOME="${HOME:-/tmp}" MCP_TRANSPORT=http MCP_HTTP_PORT="$PORT" \
  VRM_TOKEN=conformance-dummy-token VRM_TOOLSETS=all LOG_LEVEL=warn \
  node "$ROOT/dist/bin.js" > "$OUT/server.log" 2>&1 &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2> /dev/null || true' EXIT

for _ in $(seq 1 50); do
  if curl -s -o /dev/null "http://127.0.0.1:${PORT}/"; then break; fi
  sleep 0.2
done

failed=()
run() {
  local era="$1" scenario="$2"
  if npx --yes "@modelcontextprotocol/conformance@${SUITE_VERSION}" server --url "$URL" \
    --scenario "$scenario" --spec-version "$era" --expected-failures "$BASELINE" \
    -o "$OUT/$era" > "$OUT/$era-$scenario.txt" 2>&1; then
    echo "ok    $era $scenario"
  else
    echo "FAIL  $era $scenario (see $OUT/$era-$scenario.txt)"
    failed+=("$era $scenario")
  fi
}
for scenario in "${MODERN[@]}"; do run 2026-07-28 "$scenario"; done
for scenario in "${LEGACY[@]}"; do run 2025-11-25 "$scenario"; done

echo "results: $OUT"
if [ "${#failed[@]}" -ne 0 ]; then
  echo "${#failed[@]} scenario(s) failed against the baseline: ${failed[*]}" >&2
  exit 1
fi
echo "conformance subset: all scenarios match the baseline"
