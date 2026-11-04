// Ghostty's herdr and the native Herdr app's core (herdr-core.ts) behind the one HerdrCall
// the gateway takes. Lists are both, a target goes where its ID says, and a name is
// Herdr's first, then hc's. A list only one of them answered carries unavailable:
// ["herdr"] or ["hc"], so a caller can tell an agent that is gone from one whose Herdr did
// not answer; only both failing fails the call.
//
// Where Ghostty's herdr isn't running at all (herdr_unavailable before anything was sent),
// the native app makes what it would have made: a workspace, and a worktree with git
// (git-worktrees.ts). A call Ghostty's herdr did or may have answered (a timeout, a closed
// connection) is never redone there: that would run a command or start an agent twice.

import { AGENT_NAME_RE, GatewayError, type GatewayConfig, type HerdrCall } from "./config.ts";
import { addWorktree, listWorktrees } from "./git-worktrees.ts";
import { subscriberOf, type Subscribe, type Subscription } from "./herdr-events.ts";
import { coreHerdr } from "./herdr-core.ts";
import { herdrSocket, unsent } from "./herdr-socket.ts";
import { hcClient } from "./hc-socket.ts";
import { isHcId } from "./hc-records.ts";
import { StateStore } from "./state.ts";

// Ghostty's herdr is not running here: nothing reached it.
export const herdrAbsent = (err: unknown) => err instanceof GatewayError && err.code === "herdr_unavailable" && unsent(err);
// Turned off in the config ("herdr": false): absent, and not worth a note on every list.
const herdrOff = (err: unknown) => herdrAbsent(err) && ((err as GatewayError).details as { off?: unknown } | undefined)?.off === true;
export const offHerdr: HerdrCall = async () => {
  throw new GatewayError("herdr_unavailable", "Ghostty's herdr is turned off on this machine (\"herdr\": false in gateway.json)", { unsent: true, off: true });
};

// Worktrees without Ghostty's herdr. Tests leave it out.
export interface LocalOps {
  worktrees?: { list(cwd: string): Promise<unknown>; add(cwd: string, branch: string, path: string): Promise<{ path: string }> };
}

// Several subscriptions as one: the first event from any, and it ends when all have.
function mergeSubscriptions(subs: Subscription[]): Subscription {
  const queue: any[] = [];
  let open = subs.length;
  let failure: unknown = null;
  let waiter: (() => void) | null = null;
  let closed = false;
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  for (const s of subs) {
    void (async () => {
      try {
        while (!closed) {
          const e = await s.next(60_000);
          if (e) {
            queue.push(e);
            wake();
          }
        }
      } catch (err) {
        failure ??= err;
      } finally {
        open--;
        wake();
      }
    })();
  }
  return {
    next(timeoutMs) {
      if (queue.length) return Promise.resolve(queue.shift());
      if (!open) return Promise.reject(failure ?? new GatewayError("herdr_closed", "subscription closed"));
      return new Promise((res, rej) => {
        const t = setTimeout(() => {
          waiter = null;
          res(null);
        }, Math.max(0, timeoutMs));
        waiter = () => {
          clearTimeout(t);
          if (queue.length) res(queue.shift());
          else if (!open) rej(failure ?? new GatewayError("herdr_closed", "subscription closed"));
          else res(null);
        };
      });
    },
    close() {
      closed = true;
      for (const s of subs) s.close();
    },
  };
}

export function bothHerdrs(legacy: HerdrCall, core: HerdrCall & { subscribe?: Subscribe }, local: LocalOps = {}): HerdrCall & { subscribe: Subscribe } {
  const both = async (method: string, params: Record<string, unknown>, key: string, timeoutMs?: number) => {
    const [l, c] = await Promise.allSettled([legacy(method, params, timeoutMs), core(method, params, timeoutMs)]);
    if (l.status === "rejected" && c.status === "rejected") throw l.reason;
    const unavailable = [...(l.status === "rejected" && !herdrOff(l.reason) ? ["herdr"] : []), ...(c.status === "rejected" ? ["hc"] : [])];
    const base = l.status === "fulfilled" ? l.value : c.status === "fulfilled" ? c.value : {};
    return { ...base, [key]: [...(l.status === "fulfilled" ? l.value?.[key] ?? [] : []), ...(c.status === "fulfilled" ? c.value?.[key] ?? [] : [])], ...(unavailable.length ? { unavailable } : {}) };
  };
  // Ghostty's herdr first; only where it isn't running, the fallback.
  const orElse = (method: string, params: Record<string, unknown>, timeoutMs: number | undefined, fallback: (() => Promise<any>) | null) =>
    legacy(method, params, timeoutMs).catch((err) => {
      if (!fallback || !herdrAbsent(err)) throw err;
      return fallback();
    });

  const call: HerdrCall = async (method, params, timeoutMs) => {
    if ([params.target, params.pane_id, params.target_pane_id, params.workspace_id, params.tab_id].some(isHcId)) return core(method, params, timeoutMs);
    switch (method) {
      case "agent.list":
        return both(method, params, "agents", timeoutMs);
      case "pane.list":
        return params.workspace_id === undefined && params.tab_id === undefined ? both(method, params, "panes", timeoutMs) : legacy(method, params, timeoutMs);
      case "workspace.list":
        return both(method, params, "workspaces", timeoutMs);
      case "tab.list":
        return both(method, params, "tabs", timeoutMs);
      case "session.snapshot": {
        // One consistent read of Herdr's, with hc's added. Herdr without it: the caller reads the two lists.
        const [snap, c] = await Promise.all([legacy(method, params, timeoutMs), core(method, params, timeoutMs).catch(() => null)]);
        const s = snap?.snapshot;
        if (!Array.isArray(s?.agents) || !Array.isArray(s?.panes)) return snap;
        return { ...snap, snapshot: { ...s, agents: [...s.agents, ...(c?.snapshot?.agents ?? [])], panes: [...s.panes, ...(c?.snapshot?.panes ?? [])] }, ...(c ? {} : { unavailable: ["hc"] }) };
      }
      case "ping": {
        const [l, c] = await Promise.allSettled([legacy(method, params, timeoutMs), core(method, params, timeoutMs)]);
        if (l.status === "rejected" && c.status === "rejected") throw l.reason;
        const pong = l.status === "fulfilled" ? l.value : { type: "pong", version: null, protocol: null, herdr_unavailable: true };
        return { ...pong, ...(l.status === "rejected" && herdrOff(l.reason) ? { herdr_off: true } : {}), herdr_core: c.status === "fulfilled" ? c.value.herdr_core : null };
      }
      case "agent.get":
        return legacy(method, params, timeoutMs).catch(async (err) => {
          // A name Herdr does not know (or no Herdr here): an hc terminal of that name.
          const t = params.target;
          if (typeof t !== "string" || !AGENT_NAME_RE.test(t) || !(err instanceof GatewayError) || !["agent_not_found", "herdr_unavailable"].includes(err.code)) throw err;
          return core(method, params, timeoutMs).catch(() => {
            throw err;
          });
        });
      case "workspace.create":
        return orElse(method, params, timeoutMs, () => core(method, params, timeoutMs));
      case "worktree.list":
        return orElse(method, params, timeoutMs, local.worktrees ? () => local.worktrees!.list(String(params.cwd)) : null);
      // git makes the worktree and the app a space with a shell in it, which spawn_agent starts its agent in.
      case "worktree.create":
        return orElse(method, params, timeoutMs, local.worktrees ? async () => {
          const worktree = await local.worktrees!.add(String(params.cwd), String(params.branch), String(params.path));
          const ws = await core("workspace.create", { cwd: worktree.path }, timeoutMs);
          return { type: "worktree_created", worktree, workspace: ws.workspace, root_pane: ws.root_pane };
        } : null);
      // Only ever the native app's: exec in a Ghostty herdr pane is pane-exec.ts's own path.
      case "exec.run":
        return core(method, params, timeoutMs);
      default:
        return legacy(method, params, timeoutMs);
    }
  };

  const subscribe: Subscribe = async (subscriptions, ackTimeoutMs) => {
    const legacySub = subscriberOf(legacy);
    const coreSub = core.subscribe;
    const forHerdr = subscriptions.filter((s) => !isHcId(s.pane_id));
    const [l, c] = await Promise.allSettled([
      legacySub ? legacySub(forHerdr, ackTimeoutMs) : Promise.reject(new GatewayError("herdr_unavailable", "this Herdr client has no events")),
      coreSub ? coreSub(subscriptions, ackTimeoutMs) : Promise.reject(new GatewayError("herdr_unavailable", "no herdr-core events")),
    ]);
    const subs = [l, c].filter((r): r is PromiseFulfilledResult<Subscription> => r.status === "fulfilled").map((r) => r.value);
    if (!subs.length) throw (l as PromiseRejectedResult).reason;
    return subs.length === 1 ? subs[0]! : mergeSubscriptions(subs);
  };

  return Object.assign(call, { subscribe });
}

// The Herdr a gateway process talks to: Ghostty's herdr and, unless the config turns it
// off, the native app's core. The session hc doesn't know comes from the hook's hello.
export function gatewayHerdr(cfg: GatewayConfig): HerdrCall {
  const legacy = cfg.herdrOff ? offHerdr : herdrSocket(cfg.herdrSocketPath);
  if (cfg.hcSocketPath === null) return legacy;
  const store = new StateStore(cfg.stateDir);
  const core = coreHerdr(hcClient(cfg.hcSocketPath), { session: (paneId) => store.hooks()[paneId] ?? null });
  return bothHerdrs(legacy, core, {
    worktrees: { list: (cwd) => listWorktrees(cfg, cwd), add: (cwd, branch, path) => addWorktree(cfg, cwd, branch, path) },
  });
}
