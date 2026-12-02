#!/bin/sh
# One-time move of an OVH install made before WorkDone moved to Rex to the workdone names:
# /etc/herdr-mcp, /var/lib/herdr-mcp, /opt/herdr-chatgpt-bridge, the tunnel profiles and
# the units become /etc/workdone-mcp, /var/lib/workdone-mcp, /opt/workdone,
# workdone-mcp, workdone-tunnel and workdone-events-tunnel, run by a new workdone-mcp
# system user. The herdr-mcp account is left as it is: its uid can be shared with
# container processes (postgres and redis images run as 999), so it is not renamed.
#
# Run as root on OVH from a staged copy of the repo (scripts/deploy-ovh.sh copies one to
# ~/workdone-staging); afterwards scripts/deploy-ovh.sh works as usual. The tunnel profiles
# keep their tunnel ids and keys, so ChatGPT's apps see no change. The MCP server and the
# tunnels are down for a few seconds while the units switch. A failed step rolls back.
#
# usage: sudo sh scripts/ovh-migrate-names.sh            (migrate)
#        sudo sh scripts/ovh-migrate-names.sh --rollback (back to the herdr-mcp names)
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
SD=${SYSTEMD_DIR:-/etc/systemd/system}
deps="workdone-mcp-bridge.socket workdone-hooks-bridge.socket"
old_units="herdr-mcp.service openai-herdr-tunnel.service openai-herdr-events-tunnel.service"
new_units="workdone-mcp.service workdone-tunnel.service workdone-events-tunnel.service"

# Back where everything is called herdr-mcp, from wherever the move got to.
rollback() {
  set +e
  for u in $deps $new_units; do systemctl stop "$u" 2>/dev/null; done
  systemctl disable $new_units 2>/dev/null
  if [ -d /etc/workdone-mcp ] && [ ! -e /etc/herdr-mcp ]; then
    tc=/etc/workdone-mcp/tunnel-client
    [ -e "$tc/workdone-mcp.yaml" ] && mv "$tc/workdone-mcp.yaml" "$tc/herdr-mcp.yaml"
    [ -e "$tc/workdone-mcp-events.yaml" ] && mv "$tc/workdone-mcp-events.yaml" "$tc/herdr-mcp-events.yaml"
    [ -e /etc/workdone-mcp/ovh.json.pre-rename ] && cp -p /etc/workdone-mcp/ovh.json.pre-rename /etc/workdone-mcp/ovh.json
    [ -e /etc/workdone-mcp/event-sources.json.pre-rename ] && cp -p /etc/workdone-mcp/event-sources.json.pre-rename /etc/workdone-mcp/event-sources.json
    mv /etc/workdone-mcp /etc/herdr-mcp
  fi
  [ -d /var/lib/workdone-mcp ] && [ ! -e /var/lib/herdr-mcp ] && mv /var/lib/workdone-mcp /var/lib/herdr-mcp
  if getent group herdr-mcp >/dev/null; then
    chown -R herdr-mcp:herdr-mcp /var/lib/herdr-mcp /etc/herdr-mcp/ssh /etc/herdr-mcp/tunnel-client /etc/herdr-mcp/tunnel.env 2>/dev/null
    getent group workdone-mcp >/dev/null && find /etc/herdr-mcp -group workdone-mcp -exec chgrp herdr-mcp {} + 2>/dev/null
  fi
  [ -d $SD/workdone-mcp.service.d ] && [ ! -e $SD/herdr-mcp.service.d ] && mv $SD/workdone-mcp.service.d $SD/herdr-mcp.service.d
  for f in workdone-mcp-bridge.service workdone-hooks-bridge.service; do [ -e "$SD/$f.pre-rename" ] && mv "$SD/$f.pre-rename" "$SD/$f"; done
  systemctl daemon-reload
  systemctl enable herdr-mcp.service openai-herdr-tunnel.service 2>/dev/null
  [ "${ev:-0}" = 1 ] && systemctl enable openai-herdr-events-tunnel.service 2>/dev/null
  systemctl start herdr-mcp.service
  i=0; until curl -fsS -o /dev/null -m 1 http://127.0.0.1:8787/healthz; do i=$((i+1)); [ "$i" -ge 30 ] && break; sleep 1; done
  systemctl start openai-herdr-tunnel.service
  [ "${ev:-0}" = 1 ] && systemctl start openai-herdr-events-tunnel.service
  for u in $deps; do systemctl is-enabled --quiet "$u" 2>/dev/null && systemctl start "$u"; done
  systemctl --no-pager is-active herdr-mcp.service openai-herdr-tunnel.service
  echo "rolled back to the herdr-mcp names (the units run /opt/herdr-chatgpt-bridge; /opt/workdone and the workdone-mcp user are left)" >&2
}

if [ "${1:-}" = --rollback ]; then
  ev=0; systemctl is-enabled --quiet workdone-events-tunnel.service 2>/dev/null && ev=1
  rollback
  exit 0
fi

# Everything checked before anything stops.
fail() { echo "preflight: $*" >&2; exit 1; }
[ -d /etc/herdr-mcp ] || fail "no /etc/herdr-mcp: already moved or never installed"
[ ! -e /etc/workdone-mcp ] || fail "/etc/workdone-mcp exists"
[ ! -e /var/lib/workdone-mcp ] || fail "/var/lib/workdone-mcp exists"
[ -d /var/lib/herdr-mcp ] || fail "no /var/lib/herdr-mcp"
[ -e /etc/herdr-mcp/tunnel-client/herdr-mcp.yaml ] || fail "no tunnel profile herdr-mcp.yaml"
for f in $new_units workdone-mcp-bridge.service workdone-hooks-bridge.service; do [ -e "$here/deploy/systemd/$f" ] || fail "no deploy/systemd/$f in $here"; done
[ -x /usr/local/bin/bun ] || fail "no /usr/local/bin/bun"
! getent group workdone-mcp >/dev/null || [ "$(getent passwd workdone-mcp | cut -d: -f6)" = /var/lib/workdone-mcp ] || fail "a workdone-mcp account exists with another home"
ev=0; systemctl is-enabled --quiet openai-herdr-events-tunnel.service 2>/dev/null && ev=1

# The new code first, tested, while the old service still runs.
if [ ! -d /opt/workdone ]; then
  rm -rf /opt/workdone.new
  cp -r "$here" /opt/workdone.new
  chown -R root:root /opt/workdone.new
  (cd /opt/workdone.new/mcp && /usr/local/bin/bun install --frozen-lockfile >/dev/null && /usr/local/bin/bun test 2>&1 | tail -3)
  mv /opt/workdone.new /opt/workdone
fi
getent group workdone-mcp >/dev/null || addgroup --system workdone-mcp >/dev/null
getent passwd workdone-mcp >/dev/null || adduser --system --ingroup workdone-mcp --home /var/lib/workdone-mcp --no-create-home --shell /usr/sbin/nologin workdone-mcp >/dev/null

trap 'echo "a step failed: rolling back" >&2; rollback' EXIT
for u in $deps openai-herdr-events-tunnel.service openai-herdr-tunnel.service herdr-mcp.service; do systemctl stop "$u" 2>/dev/null || true; done
systemctl disable $old_units 2>/dev/null || true

mv /var/lib/herdr-mcp /var/lib/workdone-mcp
mv /etc/herdr-mcp /etc/workdone-mcp
tc=/etc/workdone-mcp/tunnel-client
mv "$tc/herdr-mcp.yaml" "$tc/workdone-mcp.yaml"
[ ! -e "$tc/herdr-mcp-events.yaml" ] || mv "$tc/herdr-mcp-events.yaml" "$tc/workdone-mcp-events.yaml"
# What herdr-mcp owned or could read, now workdone-mcp's.
chown -R workdone-mcp:workdone-mcp /var/lib/workdone-mcp /etc/workdone-mcp/ssh "$tc" /etc/workdone-mcp/tunnel.env
find /etc/workdone-mcp -group herdr-mcp -exec chgrp workdone-mcp {} +
# Paths inside the configs: ssh keys, known_hosts, the events database, hook secrets.
for f in /etc/workdone-mcp/ovh.json /etc/workdone-mcp/event-sources.json; do
  [ -e "$f" ] || continue
  cp -p "$f" "$f.pre-rename"
  sed -i -e 's#/etc/herdr-mcp/#/etc/workdone-mcp/#g' -e 's#/var/lib/herdr-mcp/#/var/lib/workdone-mcp/#g' "$f"
done

# The events egress drop-in goes with its unit; the bridges now Require= the new name.
[ ! -d $SD/herdr-mcp.service.d ] || mv $SD/herdr-mcp.service.d $SD/workdone-mcp.service.d
for f in workdone-mcp-bridge.service workdone-hooks-bridge.service; do
  [ -e "$SD/$f" ] || continue
  cp -p "$SD/$f" "$SD/$f.pre-rename"
  install -m 644 "$here/deploy/systemd/$f" "$SD/$f"
done
for f in $new_units; do install -m 644 "$here/deploy/systemd/$f" "$SD/$f"; done
systemctl daemon-reload
systemctl enable workdone-mcp.service workdone-tunnel.service
[ "$ev" = 0 ] || systemctl enable workdone-events-tunnel.service
systemctl start workdone-mcp.service
i=0; until curl -fsS -o /dev/null -m 1 http://127.0.0.1:8787/healthz; do i=$((i+1)); [ "$i" -lt 30 ] || { echo "workdone-mcp did not answer on 8787" >&2; exit 1; }; sleep 1; done
systemctl start workdone-tunnel.service
[ "$ev" = 0 ] || systemctl start workdone-events-tunnel.service
for u in $deps; do ! systemctl is-enabled --quiet "$u" 2>/dev/null || systemctl start "$u"; done
sleep 3
for u in workdone-mcp.service workdone-tunnel.service $( [ "$ev" = 0 ] || echo workdone-events-tunnel.service ); do
  systemctl is-active --quiet "$u" || { echo "$u is not running" >&2; exit 1; }
done
trap - EXIT
echo "moved. The old unit files are disabled and left in $SD, /opt/herdr-chatgpt-bridge and the herdr-mcp account are left. Roll back with: sudo sh $0 --rollback"
