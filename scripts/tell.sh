#!/bin/sh
# Send a message to the ChatGPT thread linked with this agent (watch_here). Run it from
# the agent's own Herdr pane ($HERDR_PANE_ID) or native Herdr app terminal (hc:$HC_TERMINAL_ID,
# gateway/herdr-core.ts; hc doesn't set HERDR_PANE_ID). The linked chat's
# card brings it in within about 20 s, and the thread answers with prompt_agent.
#
# usage: scripts/tell.sh "message"      (any length)
set -eu
usage='usage: workdone-tell "message"   (sends one message to the ChatGPT chat linked with this Herdr pane)'
# Agents probe with --help: that must print usage, not reach the chat as a message.
case "${1:-}" in -h|--help|help) echo "$usage"; exit 0 ;; esac
pane=${HERDR_PANE_ID:-}
[ -n "$pane" ] || [ -z "${HC_TERMINAL_ID:-}" ] || pane="hc:$HC_TERMINAL_ID"
[ -n "$pane" ] || { echo "tell: not in a Herdr pane (HERDR_PANE_ID and HC_TERMINAL_ID are unset)" >&2; exit 2; }
[ $# -eq 1 ] || { echo "$usage" >&2; exit 2; }
launcher=${HERDR_GATEWAY_LAUNCHER:-$HOME/.local/libexec/herdr-chatgpt/herdr-gateway-launcher.sh}
bun=$(cat "$(dirname "$launcher")/bun-path" 2>/dev/null || command -v bun)
"$bun" -e 'process.stdout.write(JSON.stringify({ id: "tell", op: "tell", params: { pane_id: process.argv[2], text: process.argv[1] } }) + "\n")' "$1" "$pane" | "$launcher"
