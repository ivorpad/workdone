#!/bin/sh
# Prepare a Linux machine to be a WorkDone machine. Runs ON the machine, as the
# user the agents will run as (not root), with passwordless sudo. Safe to rerun.
#
# Installs Bun at ~/.bun/bin/bun and Tailscale, creates the work root, and checks that
# this user's Rex server answers. It does not install Rex (`rex server install ssh://HOST`
# from the Mac does, see SKILL.md) and does not join the tailnet (that needs a login link
# a human approves).
#
# usage: sh linux-prep.sh ROOT [TAILNET_HOSTNAME]
#   ROOT              work root to create, e.g. /data/workspace or ~/src
#   TAILNET_HOSTNAME  when given, starts `tailscale up` and prints the login link
set -eu
root=${1:?usage: linux-prep.sh ROOT [TAILNET_HOSTNAME]}
ts_name=${2:-}

say() { printf '== %s\n' "$*"; }

say "work root $root"
case $root in "~"*) root="$HOME${root#\~}" ;; esac
if [ ! -d "$root" ]; then
  mkdir -p "$root" 2>/dev/null || { sudo mkdir -p "$root" && sudo chown "$(id -un):$(id -gn)" "$root"; }
fi

say "bun"
if [ ! -x "$HOME/.bun/bin/bun" ]; then
  curl -fsSL https://bun.sh/install | bash >/dev/null
fi
"$HOME/.bun/bin/bun" --version

say "tailscale"
if ! command -v tailscale >/dev/null; then
  curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
fi
tailscale version | head -1
[ -c /dev/net/tun ] || echo "warning: no /dev/net/tun; tailscale would fall back to userspace mode and from= on the OVH key stops working" >&2

say "sshd"
sudo sshd -T 2>/dev/null | grep -iE '^(pubkeyauthentication|authorizedkeysfile|authorizedkeyscommand) ' || echo "warning: sshd -T failed; is openssh-server installed?" >&2
test -r /etc/ssh/ssh_host_ed25519_key.pub || echo "warning: no readable /etc/ssh/ssh_host_ed25519_key.pub; add-machine.sh needs it" >&2
install -d -m 700 "$HOME/.ssh"; touch "$HOME/.ssh/authorized_keys"; chmod 600 "$HOME/.ssh/authorized_keys"

say "claude code first-run dialogs"
# Agents start in Rex panes that nobody watches. Without these, Claude Code stops on
# its login picker, the Bypass Permissions warning, or the fullscreen-renderer offer.
"$HOME/.bun/bin/bun" -e '
const fs = require("fs"), h = process.env.HOME;
const merge = (p, add) => {
  let j = {}; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
  fs.mkdirSync(require("path").dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ ...j, ...add }, null, 2), { mode: 0o600 });
};
merge(h + "/.claude.json", { hasCompletedOnboarding: true });
merge(h + "/.claude/settings.json", { skipDangerousModePermissionPrompt: true, tui: "fullscreen" });
console.log("ok");'

say "rex server"
# The gateway runs rex with --autostart=false: the server must already be running as this user.
rex=$HOME/.local/bin/rex
# A fresh ssh session may have no XDG_RUNTIME_DIR, where a systemd user socket lives.
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
if [ ! -x "$rex" ]; then
  echo "warning: no Rex at $rex yet; run rex server install ssh://HOST from the Mac, then rerun this" >&2
elif "$rex" --autostart=false ls >/dev/null 2>&1; then
  "$rex" version 2>/dev/null | head -1
  echo "rex server ok"
else
  echo "warning: no Rex server answers for $(id -un); run rex server install ssh://HOST from the Mac" >&2
fi

if [ -n "$ts_name" ]; then
  say "tailscale login for $ts_name"
  if tailscale ip -4 >/dev/null 2>&1; then
    echo "already on the tailnet as $(tailscale ip -4 | head -1)"
  else
    # tailscale up blocks until approved; the link stays valid after the timeout.
    sudo timeout 15 tailscale up --hostname="$ts_name" 2>&1 | grep -o 'https://login.tailscale.com/[^ ]*' | head -1 || true
  fi
fi
