#!/bin/sh
# Point the bridge key's authorized_keys line at a new gateway launcher, leaving every
# other line and the key's options as they are. A machine set up before WorkDone moved to
# Rex forces ~/.local/libexec/herdr-chatgpt/...; this is the switch to the new gateway, and
# the backup it prints is the switch back. Nothing happens when the key is not there or
# already points at the launcher.
# usage: repoint-authorized-key.sh <public-key-blob> <launcher-absolute-path>
set -eu
[ $# -eq 2 ] || { echo "usage: $0 <public-key-blob> <launcher-absolute-path>" >&2; exit 2; }
blob=$1 launcher=$2 f=$HOME/.ssh/authorized_keys
case $launcher in /*) ;; *) echo "launcher path must be absolute" >&2; exit 2 ;; esac
case $launcher in *'"'*|*' '*|*'\'*|*'&'*) echo "launcher path must not contain quotes, spaces, backslashes or &" >&2; exit 2 ;; esac
grep -qF "$blob" "$f" 2>/dev/null || exit 0
if grep -F "$blob" "$f" | grep -qF "command=\"$launcher\""; then echo "already forced to $launcher"; exit 0; fi
ts=$(date +%Y%m%d%H%M%S)
cp -p "$f" "$f.bak-$ts"
awk -v b="$blob" -v l="$launcher" 'index($0, b) { sub(/command="[^"]*"/, "command=\"" l "\"") } { print }' "$f.bak-$ts" > "$f.tmp"
chmod 600 "$f.tmp"
mv "$f.tmp" "$f"
echo "forced to $launcher; to switch back: cp -p $f.bak-$ts $f"
