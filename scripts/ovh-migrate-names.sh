#!/bin/sh
# One-time rename of an OVH install made before WorkDone moved to Rex: the herdr-mcp user,
# /etc/herdr-mcp, /var/lib/herdr-mcp, /opt/herdr-chatgpt-bridge, the tunnel profiles and the
# units become workdone-mcp, /opt/workdone, workdone-tunnel and workdone-events-tunnel.
# Run as root on OVH from a staged copy of the repo (scripts/deploy-ovh.sh copies one to
# ~/workdone-staging); afterwards scripts/deploy-ovh.sh works as usual. The tunnel
# profiles keep their tunnel ids and keys, so ChatGPT's apps see no change. The MCP
# server and the tunnels are down for a few seconds while the units switch.
#
# usage: sudo sh scripts/ovh-migrate-names.sh            (migrate)
#        sudo sh scripts/ovh-migrate-names.sh --rollback (back to the herdr-mcp names)
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
sd=/etc/systemd/system
tc=/etc/workdone-mcp/tunnel-client
# Units that Require= the MCP service; they come back with it.
deps="workdone-mcp-bridge.socket workdone-hooks-bridge.socket"
paths() { for f in /etc/workdone-mcp/ovh.json /etc/workdone-mcp/event-sources.json; do [ -e "$f" ] && sed -i "$@" "$f"; done; return 0; }
up() { # the MCP unit, then the units that start once it answers on 8787
  mcp=$1; shift
  systemctl start "$mcp"
  i=0; until curl -fsS -o /dev/null -m 1 http://127.0.0.1:8787/healthz; do i=$((i+1)); [ "$i" -ge 30 ] && { echo "$mcp did not answer on 8787" >&2; return 1; }; sleep 1; done
  for u in "$@" $deps; do systemctl is-enabled --quiet "$u" 2>/dev/null && systemctl start "$u"; done
  systemctl --no-pager is-active "$mcp" "$@" || true
}

if [ "${1:-}" = --rollback ]; then
  [ -d /etc/workdone-mcp ] && [ ! -e /etc/herdr-mcp ] || { echo "nothing to roll back" >&2; exit 1; }
  for u in $deps workdone-events-tunnel.service workdone-tunnel.service workdone-mcp.service; do systemctl stop "$u" 2>/dev/null || true; done
  ev=0; systemctl is-enabled --quiet workdone-events-tunnel.service 2>/dev/null && ev=1
  systemctl disable workdone-mcp.service workdone-tunnel.service workdone-events-tunnel.service 2>/dev/null || true
  paths -e 's#/etc/workdone-mcp/#/etc/herdr-mcp/#g' -e 's#/var/lib/workdone-mcp/#/var/lib/herdr-mcp/#g'
  mv "$tc/workdone-mcp.yaml" "$tc/herdr-mcp.yaml"
  [ -e "$tc/workdone-mcp-events.yaml" ] && mv "$tc/workdone-mcp-events.yaml" "$tc/herdr-mcp-events.yaml"
  mv /etc/workdone-mcp /etc/herdr-mcp
  mv /var/lib/workdone-mcp /var/lib/herdr-mcp
  usermod -l herdr-mcp -d /var/lib/herdr-mcp workdone-mcp
  groupmod -n herdr-mcp workdone-mcp
  [ -d $sd/workdone-mcp.service.d ] && mv $sd/workdone-mcp.service.d $sd/herdr-mcp.service.d
  for f in workdone-mcp-bridge.service workdone-hooks-bridge.service; do [ -e "$sd/$f.pre-rename" ] && mv "$sd/$f.pre-rename" "$sd/$f"; done
  systemctl daemon-reload
  systemctl enable herdr-mcp.service openai-herdr-tunnel.service
  [ "$ev" = 1 ] && systemctl enable openai-herdr-events-tunnel.service
  up herdr-mcp.service openai-herdr-tunnel.service $( [ "$ev" = 1 ] && echo openai-herdr-events-tunnel.service )
  echo "rolled back to the herdr-mcp names (code in /opt/herdr-chatgpt-bridge; /opt/workdone is left)"
  exit 0
fi

[ -d /etc/herdr-mcp ] || { echo "no /etc/herdr-mcp: already migrated or never installed" >&2; exit 1; }
[ ! -e /etc/workdone-mcp ] && [ ! -e /var/lib/workdone-mcp ] || { echo "/etc/workdone-mcp or /var/lib/workdone-mcp exists: stopping" >&2; exit 1; }
ev=0; systemctl is-enabled --quiet openai-herdr-events-tunnel.service 2>/dev/null && ev=1

# The new code first, tested, while the old service still runs.
if [ ! -d /opt/workdone ]; then
  rm -rf /opt/workdone.new
  cp -r "$here" /opt/workdone.new
  chown -R root:root /opt/workdone.new
  (cd /opt/workdone.new/mcp && /usr/local/bin/bun install --frozen-lockfile >/dev/null && /usr/local/bin/bun test 2>&1 | tail -3)
  mv /opt/workdone.new /opt/workdone
fi

for u in $deps openai-herdr-events-tunnel.service openai-herdr-tunnel.service herdr-mcp.service; do systemctl stop "$u" 2>/dev/null || true; done
systemctl disable herdr-mcp.service openai-herdr-tunnel.service openai-herdr-events-tunnel.service 2>/dev/null || true

groupmod -n workdone-mcp herdr-mcp
usermod -l workdone-mcp -d /var/lib/workdone-mcp herdr-mcp
mv /var/lib/herdr-mcp /var/lib/workdone-mcp
mv /etc/herdr-mcp /etc/workdone-mcp
cp -p /etc/workdone-mcp/ovh.json /etc/workdone-mcp/ovh.json.pre-rename
mv "$tc/herdr-mcp.yaml" "$tc/workdone-mcp.yaml"
[ -e "$tc/herdr-mcp-events.yaml" ] && mv "$tc/herdr-mcp-events.yaml" "$tc/workdone-mcp-events.yaml"
# Paths inside the configs: ssh keys, known_hosts, the events database, hook secrets.
paths -e 's#/etc/herdr-mcp/#/etc/workdone-mcp/#g' -e 's#/var/lib/herdr-mcp/#/var/lib/workdone-mcp/#g'

# The events egress drop-in goes with the unit it belongs to; the bridges now Require= the new name.
[ -d $sd/herdr-mcp.service.d ] && mv $sd/herdr-mcp.service.d $sd/workdone-mcp.service.d
for f in workdone-mcp-bridge.service workdone-hooks-bridge.service; do
  [ -e "$sd/$f" ] || continue
  cp -p "$sd/$f" "$sd/$f.pre-rename"
  install -m 644 "$here/deploy/systemd/$f" "$sd/$f"
done
for f in workdone-mcp.service workdone-tunnel.service workdone-events-tunnel.service; do install -m 644 "$here/deploy/systemd/$f" "$sd/$f"; done
systemctl daemon-reload
systemctl enable workdone-mcp.service workdone-tunnel.service
[ "$ev" = 1 ] && systemctl enable workdone-events-tunnel.service
up workdone-mcp.service workdone-tunnel.service $( [ "$ev" = 1 ] && echo workdone-events-tunnel.service ) || { echo "roll back with: sudo sh $0 --rollback" >&2; exit 1; }
echo "renamed. The old unit files are disabled and left in $sd, /opt/herdr-chatgpt-bridge is left. Roll back with: sudo sh $0 --rollback"
