#!/bin/sh
# Deploy the bridge to OVH, run from the Mac. Copies the repo, installs the OVH
# gateway for debian, gives the MCP service a forced-command key to it (usable
# only from 127.0.0.1), deploys the MCP server with both machines and restarts it.
# Safe to rerun: each step checks before it changes anything and backs up what it
# edits. It never touches the capability flags in OVH's gateway.json.
#
# --mcp-only skips the OVH gateway, its key and authorized_keys, and only replaces the
# MCP server: for a change under mcp/ alone. Adding or removing a hook needs no deploy at
# all (scripts/event-hook.sh).
#
# usage: scripts/deploy-ovh.sh [--mcp-only] [ssh-host]      (default: ovh)
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd)
mcp_only=0
if [ "${1:-}" = --mcp-only ]; then mcp_only=1; shift; fi
host=${1:-ovh}

echo "== copying $repo to $host:~/workdone-staging"
COPYFILE_DISABLE=1 tar -C "$repo" --no-xattrs --exclude=node_modules --exclude=.git --exclude=dist -czf - . |
  ssh "$host" 'rm -rf ~/workdone-staging && mkdir -m 700 ~/workdone-staging && tar -C ~/workdone-staging -xzf -'

ssh "$host" "MCP_ONLY=$mcp_only bash -s" <<'REMOTE'
set -euo pipefail
stage=$HOME/workdone-staging
launcher=$HOME/.local/libexec/workdone/workdone-gateway-launcher.sh
key=/etc/workdone-mcp/ssh/id_ed25519_ovh
kh=/etc/workdone-mcp/ssh/known_hosts
cfg=/etc/workdone-mcp/ovh.json
ts=$(date +%Y%m%d%H%M%S)

if [ "$MCP_ONLY" != 1 ]; then
echo "== gateway for $USER"
install -d -m 700 ~/.config/workdone
[ -e ~/.config/workdone/gateway.json ] || install -m 600 "$stage/config/ovh-gateway.example.json" ~/.config/workdone/gateway.json
BUN=/usr/local/bin/bun sh "$stage/scripts/install-gateway.sh"
# This gateway sends the phone notifications for every machine, through the notify
# skill's apprise gateway. Set it only when nothing is configured yet.
gw=~/.config/workdone/gateway.json
if [ -r ~/.agents/skills/notify/scripts/notify.sh ] && [ -z "$(jq -r '.notifyCommand // empty' "$gw")" ]; then
  cp -p "$gw" "$gw.bak-$ts"
  jq '.notifyCommand = ["/bin/bash", "~/.agents/skills/notify/scripts/notify.sh", "send", "-k", "phone", "-t", "WorkDone", "-m"]' "$gw.bak-$ts" > "$gw.tmp"
  chmod 600 "$gw.tmp"
  mv "$gw.tmp" "$gw"
  echo "notifyCommand: notify.sh send -k phone"
fi

echo "== key for workdone-mcp"
sudo test -e "$key" || sudo -u workdone-mcp ssh-keygen -q -t ed25519 -a 100 -N "" -C workdone-ovh-local -f "$key"
sudo ssh-keygen -lf "$key.pub"

echo "== authorized_keys"
pub=$(sudo cat "$key.pub")
if grep -qF "$(echo "$pub" | awk '{print $2}')" ~/.ssh/authorized_keys; then
  # A line from before the move to Rex forces the old launcher: point it at this one.
  sh "$stage/scripts/repoint-authorized-key.sh" "$(echo "$pub" | awk '{print $2}')" "$launcher"
else
  cp -p ~/.ssh/authorized_keys ~/.ssh/authorized_keys.bak-"$ts"
  tmp=$(mktemp)
  echo "$pub" > "$tmp"
  sh "$stage/scripts/render-authorized-key.sh" 127.0.0.1 "$launcher" "$tmp" >> ~/.ssh/authorized_keys
  rm -f "$tmp"
  echo "added; backup in ~/.ssh/authorized_keys.bak-$ts"
fi

echo "== host key for 127.0.0.1"
hk="127.0.0.1 $(awk '{print $1" "$2}' /etc/ssh/ssh_host_ed25519_key.pub)"
sudo grep -qxF "$hk" "$kh" || echo "$hk" | sudo -u workdone-mcp tee -a "$kh" >/dev/null

echo "== bridge_status through the new key"
printf '%s\n' '{"id":"1","op":"bridge_status","params":{}}' |
  sudo -u workdone-mcp /usr/bin/ssh -F /dev/null -T -i "$key" -o BatchMode=yes -o IdentitiesOnly=yes \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$kh" -o GlobalKnownHostsFile=/dev/null \
    -o ClearAllForwardings=yes -o RequestTTY=no -l "$USER" 127.0.0.1 |
  jq -ec 'select(.ok) | {rex: .result.rex.version, roots: .result.allowed_roots}'
fi

echo "== MCP server"
sudo rm -rf /opt/workdone.new
sudo cp -r "$stage" /opt/workdone.new
sudo chown -R root:root /opt/workdone.new
(cd /opt/workdone.new/mcp && sudo /usr/local/bin/bun install --frozen-lockfile >/dev/null && sudo /usr/local/bin/bun test 2>&1 | tail -3)
sudo mv /opt/workdone /opt/workdone.old-"$ts"
sudo mv /opt/workdone.new /opt/workdone

echo "== MCP config"
if sudo jq -e '.machines.ovh' "$cfg" >/dev/null; then
  echo "machines.ovh already set"
else
  sudo cp -p "$cfg" "$cfg.bak-$ts"
  sudo jq --arg user "$USER" --arg key "$key" --arg kh "$kh" '
    (.machines // {mac: .ssh}) as $m
    | del(.ssh)
    | .machines = ($m + {ovh: {binary: "/usr/bin/ssh", user: $user, host: "127.0.0.1", port: 22,
                              identityFile: $key, knownHostsFile: $kh, connectTimeoutSeconds: 5}})
    | .defaultMachine = (.defaultMachine // "mac")' "$cfg.bak-$ts" | sudo tee "$cfg.new" >/dev/null
  sudo chown root:workdone-mcp "$cfg.new"
  sudo chmod 640 "$cfg.new"
  sudo mv "$cfg.new" "$cfg"
fi

if ! sudo jq -e '.notify' "$cfg" >/dev/null; then
  sudo cp -p "$cfg" "$cfg.bak-notify-$ts"
  sudo jq '.notify = {machine: "ovh"}' "$cfg.bak-notify-$ts" | sudo tee "$cfg.new" >/dev/null
  sudo chown root:workdone-mcp "$cfg.new"
  sudo chmod 640 "$cfg.new"
  sudo mv "$cfg.new" "$cfg"
  echo "notifier on, sending through ovh"
fi

echo "== restart"
sudo systemctl restart workdone-mcp
sleep 2
systemctl is-active workdone-mcp
# A restart takes the units that Require= workdone-mcp along; report any that did not come back.
for u in workdone-tunnel workdone-events-tunnel workdone-mcp-bridge.socket workdone-hooks-bridge.socket; do
  if systemctl is-enabled --quiet "$u" 2>/dev/null && ! systemctl is-active --quiet "$u"; then echo "WARNING: $u is enabled but not active: sudo systemctl start $u"; fi
done
curl -s 127.0.0.1:8787/healthz
echo
curl -s -X POST 127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bridge_status","arguments":{}}}' |
  jq -r '.result.content[0].text' |
  jq -c 'to_entries[] | {machine: .key, rex: .value.rex.version, capabilities: .value.capabilities, error: .value.error.code}'
echo "rollback: sudo mv /opt/workdone.old-$ts /opt/workdone (after moving the new one aside), restore $cfg.bak-$ts if it exists, then sudo systemctl restart workdone-mcp"
REMOTE
