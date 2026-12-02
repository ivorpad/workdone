#!/bin/sh
# Send a message to the ChatGPT thread linked with this agent (watch_here). Run it from
# the agent's own Rex pane ($REX_BLOCK). The linked chat's
# card brings it in within about 20 s, and the thread answers with prompt_agent.
#
# usage: scripts/tell.sh "message"      (any length)
set -eu
usage='usage: workdone-tell "message"   (sends one message to the ChatGPT chat linked with this Rex pane)'
# Agents probe with --help: that must print usage, not reach the chat as a message.
case "${1:-}" in -h|--help|help) echo "$usage"; exit 0 ;; esac
pane=${REX_BLOCK:-}
[ -n "$pane" ] || { echo "tell: not in a Rex pane (REX_BLOCK is unset)" >&2; exit 2; }
[ $# -eq 1 ] || { echo "$usage" >&2; exit 2; }
launcher=${WORKDONE_GATEWAY_LAUNCHER:-$HOME/.local/libexec/workdone/workdone-gateway-launcher.sh}
bun=$(cat "$(dirname "$launcher")/bun-path" 2>/dev/null || command -v bun)
"$bun" -e 'process.stdout.write(JSON.stringify({ id: "tell", op: "tell", params: { pane_id: process.argv[2], text: process.argv[1] } }) + "\n")' "$1" "$pane" | "$launcher"
