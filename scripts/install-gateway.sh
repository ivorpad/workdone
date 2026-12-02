#!/bin/sh
# Install or update the gateway on this machine (macOS or Linux). Never overwrites an
# existing gateway.json. BUN=/path/to/bun picks the runtime; default ~/.bun/bin/bun.
# The gateway drives this machine's Rex server with the rex CLI (~/.local/bin/rex).
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd)
dest="$HOME/.local/libexec/workdone"
conf="$HOME/.config/workdone/gateway.json"
bun=${BUN:-$HOME/.bun/bin/bun}
[ -x "$bun" ] || { echo "no bun at $bun; set BUN=/path/to/bun" >&2; exit 1; }
[ -x "$HOME/.local/bin/rex" ] || command -v rex >/dev/null 2>&1 || echo "no rex CLI here: install Rex before the gateway can see any pane" >&2

# A machine set up before WorkDone moved to Rex keeps its config and state under
# herdr-chatgpt. They are copied, not moved, so the earlier gateway still has them to
# roll back to; what the new one writes after the switch stays only here.
old_conf="$HOME/.config/herdr-chatgpt"
old_state="$HOME/.local/state/herdr-chatgpt"
if [ ! -e "$conf" ] && [ -e "$old_conf/gateway.json" ]; then
  install -d -m 700 "$(dirname "$conf")"
  cp -Rp "$old_conf/." "$(dirname "$conf")/"
  "$bun" -e '
    const fs = await import("node:fs");
    const p = process.argv[1];
    const c = JSON.parse(fs.readFileSync(p, "utf8").replaceAll("herdr-chatgpt", "workdone"));
    for (const k of ["herdr", "herdrCore", "herdrSocketPath", "hcSocketPath"]) delete c[k];
    fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  ' "$conf"
  echo "copied $old_conf to $(dirname "$conf") (paths now under workdone)"
fi

install -d -m 700 "$dest" "$(dirname "$conf")"
# Replace the whole module set so a file removed from the repo does not linger.
rm -f "$dest"/*.ts
for f in "$repo"/gateway/*.ts; do
  install -m 600 "$f" "$dest/$(basename "$f")"
done
install -m 700 "$repo/gateway/workdone-gateway-launcher.sh" "$dest/workdone-gateway-launcher.sh"
printf '%s\n' "$bun" > "$dest/bun-path"
chmod 600 "$dest/bun-path"

if [ ! -e "$conf" ]; then
  install -m 600 "$repo/config/mac-gateway.example.json" "$conf"
  echo "wrote $conf from the example; edit allowedRoots and repos"
fi
chmod 600 "$conf"
# Agents in any repo message their linked ChatGPT chat with: workdone-tell "message"
install -d -m 755 "$HOME/.local/bin"
install -m 755 "$repo/scripts/tell.sh" "$HOME/.local/bin/workdone-tell"
# and report their coordination task with: workdone-task '{"status":"executing"}'
install -m 755 "$repo/scripts/task.sh" "$HOME/.local/bin/workdone-task"
# Claude Code hooks: an agent learns who sent what WorkDone typed into its pane, without a
# footer in the text, and hands over its exact answer (gateway/hooks.ts).
install -m 755 "$repo/scripts/hook.sh" "$HOME/.local/bin/workdone-hook"
# The hook checks a flag file here before it starts anything.
"$bun" -e 'const { loadConfig } = await import(process.argv[1]); const fs = await import("node:fs"); process.stdout.write(loadConfig(JSON.parse(fs.readFileSync(process.argv[2], "utf8"))).stateDir)' "$dest/config.ts" "$conf" > "$dest/state-dir.tmp" &&
  mv "$dest/state-dir.tmp" "$dest/state-dir" && chmod 600 "$dest/state-dir" || { rm -f "$dest/state-dir.tmp"; echo "could not read stateDir from $conf: workdone-hook stays idle" >&2; }
state=$(cat "$dest/state-dir" 2>/dev/null || true)
if [ "$state" = "$HOME/.local/state/workdone" ] && [ ! -e "$state" ] && [ -d "$old_state" ]; then
  cp -Rp "$old_state" "$state"
  echo "copied $old_state to $state"
fi
echo "installed gateway to $dest (bun: $bun), and workdone-tell, workdone-task and workdone-hook to ~/.local/bin"

# Add the hooks to Claude Code's user settings, once, when Claude Code is set up here.
# WORKDONE_NO_CLAUDE_HOOKS=1 leaves the settings alone (the footer then stays on every message).
settings="$HOME/.claude/settings.json"
hook="$HOME/.local/bin/workdone-hook"
if [ -n "${WORKDONE_NO_CLAUDE_HOOKS:-}" ] || [ ! -d "$HOME/.claude" ]; then
  :
elif ! command -v jq >/dev/null 2>&1; then
  echo "no jq here: add workdone-hook to $settings by hand (SessionStart, UserPromptSubmit, Stop)" >&2
else
  [ -e "$settings" ] || printf '{}\n' > "$settings"
  # An event that already runs this exact command keeps its list as it is. Otherwise drop
  # any earlier workdone-hook entries and add one at the end.
  next=$(jq --arg hook "$hook" '
    def mine: (.hooks // []) | any(.command? // "" | contains("workdone-hook"));
    def has($cmd): (.hooks // []) | any(.command? == $cmd);
    def entry($event; $timeout): { hooks: [{ type: "command", command: "\($hook) \($event)", timeout: $timeout }] };
    .hooks //= {}
    | reduce (["SessionStart", 10], ["UserPromptSubmit", 10], ["Stop", 10]) as [$e, $t] (.;
        if any((.hooks[$e] // [])[]; has("\($hook) \($e)")) then .
        else .hooks[$e] = ([(.hooks[$e] // [])[] | select(mine | not)] + [entry($e; $t)]) end)
  ' "$settings") || { echo "could not read $settings as JSON: hooks not added" >&2; next=""; }
  if [ -n "$next" ] && [ "$next" != "$(jq . "$settings")" ]; then
    cp -p "$settings" "$settings.bak-workdone-$(date +%Y%m%d%H%M%S)"
    printf '%s\n' "$next" > "$settings.tmp" && mv "$settings.tmp" "$settings"
    echo "added workdone-hook to $settings (SessionStart, UserPromptSubmit, Stop)"
  fi
fi

# The same for Codex, in ~/.codex/hooks.json. Codex runs a hook only once someone trusts it
# (/hooks in Codex), by its position in the file: so the entries go at the end of each
# event, where they move no hook already trusted, and an entry already there stays where it
# is, since moving it asks for the review again. Until trusted, Codex panes keep the footer.
codex_hooks="$HOME/.codex/hooks.json"
if [ -n "${WORKDONE_NO_CODEX_HOOKS:-}" ] || [ ! -d "$HOME/.codex" ]; then
  :
elif ! command -v jq >/dev/null 2>&1; then
  echo "no jq here: add workdone-hook to $codex_hooks by hand (SessionStart, UserPromptSubmit, Stop, with codex)" >&2
else
  [ -e "$codex_hooks" ] || printf '{"hooks":{}}\n' > "$codex_hooks"
  next=$(jq --arg hook "$hook" '
    def mine: (.hooks // []) | any(.command? // "" | contains("workdone-hook"));
    def has($cmd): (.hooks // []) | any(.command? == $cmd);
    def entry($event): { hooks: [{ type: "command", command: "\($hook) \($event) codex", timeout: 10 }] };
    .hooks //= {}
    | reduce ("SessionStart", "UserPromptSubmit", "Stop") as $e (.;
        if any((.hooks[$e] // [])[]; has("\($hook) \($e) codex")) then .
        else .hooks[$e] = ([(.hooks[$e] // [])[] | select(mine | not)] + [entry($e)]) end)
  ' "$codex_hooks") || { echo "could not read $codex_hooks as JSON: Codex hooks not added" >&2; next=""; }
  if [ -n "$next" ] && [ "$next" != "$(jq . "$codex_hooks")" ]; then
    cp -p "$codex_hooks" "$codex_hooks.bak-workdone-$(date +%Y%m%d%H%M%S)"
    printf '%s\n' "$next" > "$codex_hooks.tmp" && mv "$codex_hooks.tmp" "$codex_hooks"
    echo "added workdone-hook to $codex_hooks: open Codex once and trust the three WorkDone hooks in /hooks"
  fi
fi
