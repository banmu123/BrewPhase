#!/bin/bash
# R2K9 Inspector live acceptance — runs in a real Terminal.app TTY.
export CIMD_URL="https://cdn.jsdelivr.net/gh/banmu123/BrewPhase@r2k7-inspector/Desktop/docs/remote-mcp/r2k7/inspector-client.json"
export HOME="/tmp/r2k9-home"
mkdir -p "$HOME"
echo "=== R2K9 inspector start $(date '+%H:%M:%S') HOME=$HOME ==="
test -t 0 && echo "stdin TTY: yes" || echo "stdin TTY: no"
test -t 2 && echo "stderr TTY: yes" || echo "stderr TTY: no"
# 用 PIPESTATUS 保留 Inspector 的真实退出码，别让 tee 的 0 掩盖失败。
set -o pipefail
MCP_AUTO_OPEN_ENABLED=true npx -y @modelcontextprotocol/inspector@2.18.0 --cli \
  https://api.phase.commitbrew.com/mcp \
  --method tools/list \
  --client-metadata-url "$CIMD_URL" \
  --callback-url "http://127.0.0.1:6276/oauth/callback" 2>&1 | tee /tmp/r2k9-inspector.log
STATUS=$?
echo "=== exit=$STATUS $(date '+%H:%M:%S') ==="
exit $STATUS
