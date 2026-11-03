// The native Herdr app's terminals, seen the way the gateway sees Herdr's panes. The app
// runs its terminals in herdr-core (`hc`), a separate program from the herdr in Ghostty
// with an API of its own (terminal.*, hc-socket.ts). coreHerdr answers the Herdr methods
// the gateway calls from hc's facts, and bothHerdrs puts it next to Ghostty's herdr behind
// the one HerdrCall the gateway takes, so every op serves both.
//
// An hc terminal's pane ID is "hc:" + its address on this machine's core ("hc:t11"). No
// Herdr pane ID looks like that ("wRY:p39"), and no agent name has a colon, so a target is
// routed by its prefix alone. Terminals of machines this core dials (addresses with a "/")
// are left out: each machine's gateway reports its own.
//
// What hc does not have, and what stands in:
// - agent sessions: the WorkDone hook (hooks.ts) says hello from inside the terminal with
//   the session ID, and session() hands it back here. Codex, pi and opencode transcripts
//   are found by pid or cwd as before.
// - ANSI reads: terminal.read is plain text, so "format: ansi" reads come back plain.
// - typing without Enter: terminal.send pastes and submits, and keys are named keys
//   (lowercase US characters only), so text goes in with its Enter or not at all.
// - layout (workspaces, tabs, splits, moves, renames, worktrees) and agent.start: the app
//   owns those, through its own commands. They answer "unsupported" for hc IDs.

import { basename } from "node:path";
import { AGENT_NAME_RE, GatewayError, type GatewayConfig, type HerdrCall } from "./config.ts";
import { subscriberOf, type Subscribe, type Subscription } from "./herdr-events.ts";
import { herdrSocket } from "./herdr-socket.ts";
import { hcClient, type HcClient } from "./hc-socket.ts";
import { StateStore } from "./state.ts";

export const HC_PREFIX = "hc:";
export const isHcId = (v: unknown): v is string => typeof v === "string" && v.startsWith(HC_PREFIX);
const hcId = (address: string) => HC_PREFIX + address;
const local = (t: any) => typeof t?.address === "string" && !t.address.includes("/");

// What the agent's hook said from inside the terminal, if anything: hc keeps no session IDs.
// pid is the terminal's foreground process when it said so: another process there now
// (the agent restarted without hooks) is another session.
export type SessionOf = (paneId: string) => { session: string; kind: string; pid?: number | null } | null | undefined;

export interface Proc { pid: number; name: string; argv0: string; argv: string[]; cmdline: string; cwd?: string }

// The CLI an hc terminal runs, in Herdr's words. The foreground program decides: a shell
// there means the agent has exited, whatever its last status report said. Otherwise the
// status report's app ("claude-code") names it.
const EXE_KINDS: Record<string, string> = { claude: "claude", codex: "codex", "cursor-agent": "cursor", pi: "pi", opencode: "opencode" };
const APP_KINDS: Record<string, string> = { "claude-code": "claude", claude: "claude", codex: "codex", cursor: "cursor", "cursor-agent": "cursor", pi: "pi", opencode: "opencode" };
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "login"]);
const RUNTIMES = new Set(["node", "bun", "deno"]);

const exe = (v: unknown) => (typeof v === "string" ? basename(v).replace(/^-/, "").replace(/\.(m?js|cjs|ts)$/, "") : "");

export function kindOf(t: any): string | null {
  if (t?.state !== "live" || !t.foreground) return null;
  const argv: unknown[] = Array.isArray(t.foreground.argv) ? t.foreground.argv : [];
  let name = exe(argv[0]);
  // A CLI that is a script: node /path/to/pi, bun ~/.bun/bin/opencode.
  if (RUNTIMES.has(name)) name = exe(argv.slice(1).find((a) => typeof a === "string" && !a.startsWith("-")));
  if (EXE_KINDS[name]) return EXE_KINDS[name]!;
  if (SHELLS.has(name) || SHELLS.has(exe(t.foreground.name))) return null;
  // Ghostty's herdr client (`herdr terminal attach`, how a pane is shown in the app): the
  // agent it shows lives in that herdr, which reports it under its own pane ID.
  if (name === "herdr") return null;
  const app = typeof t.status?.app === "string" ? APP_KINDS[t.status.app.toLowerCase()] : undefined;
  return app ?? null;
}

// hc's words are idle, working, done, blocked and error. done is a finished turn nobody
// has looked at, as in Herdr. error is a turn that ended on one: also finished.
export function statusOf(t: any): string {
  const s = t?.status?.state;
  if (s === "idle" || s === "working" || s === "blocked" || s === "done") return s;
  if (s === "error") return "done";
  return "unknown";
}

const stripTitle = (t: string) => t.replace(/^[^\p{L}\p{N}]+\s+/u, "").trim() || null;

// One hc terminal as a Herdr agent or pane record: the fields views.ts, the watcher and
// the transcript readers use, plus hc's own under "hc".
export function hcRecord(t: any, session: SessionOf, core: { id?: string; name?: string } | null = null) {
  const pane_id = hcId(t.address);
  const kind = kindOf(t);
  const fgPid = typeof t.foreground?.pid === "number" ? t.foreground.pid : null;
  // Where it runs now: the foreground program's folder follows a cd, the terminal's is where it started.
  const cwd = typeof t.foreground?.cwd === "string" && t.foreground.cwd ? t.foreground.cwd : t.cwd;
  const said = kind ? session(pane_id) : null;
  const sessionOk = !!said && said.kind === kind && typeof said.session === "string" && (said.pid == null || said.pid === fgPid);
  const space = t.labels?.["herdr.space"];
  const tab = t.labels?.["herdr.tab"];
  const title = typeof t.title === "string" ? t.title : "";
  return {
    pane_id,
    terminal_id: pane_id,
    agent: kind,
    ...(kind ? { agent_status: statusOf(t) } : {}),
    ...(sessionOk ? { agent_session: { agent: kind, kind: "id", source: "workdone:hook", value: said!.session } } : {}),
    cwd,
    foreground_cwd: cwd,
    name: typeof t.name === "string" && AGENT_NAME_RE.test(t.name) ? t.name : null,
    // The app's space and tab ("relay / ui-check"), what the owner sees it under.
    label: typeof t.labels?.where === "string" ? t.labels.where : null,
    terminal_title: title,
    terminal_title_stripped: stripTitle(title),
    workspace_id: typeof space === "string" ? hcId(space) : null,
    tab_id: typeof tab === "string" ? hcId(tab) : null,
    // status_ms moves with every change of the status word, turn each time it leaves
    // working: the watcher's state_change_seq and completion_seq.
    ...(typeof t.status_ms === "number" ? { state_change_seq: t.status_ms } : {}),
    ...(typeof t.turn === "number" ? { completion_seq: t.turn } : {}),
    hc: {
      address: t.address,
      core: core?.id ?? null,
      machine: core?.name ?? null,
      state: t.state ?? null,
      // What the agent says it is doing, and what a block waits on (permission, question, auth).
      says: typeof t.status?.msg === "string" ? t.status.msg : null,
      blocked_on: typeof t.status?.kind === "string" ? t.status.kind : null,
      pid: fgPid,
    },
  };
}

// The foreground process group, as Herdr's pane.process_info lists it: Codex's transcript
// is found by the pid of a codex process in it, which can be the child of a node wrapper.
export function processGroup(pgid: number): Proc[] {
  try {
    const r = Bun.spawnSync(["/bin/ps", "-A", "-o", "pid=,pgid=,args="], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
    const out: Proc[] = [];
    for (const line of r.stdout.toString().split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!m || Number(m[2]) !== pgid) continue;
      const argv = m[3]!.trim().split(/\s+/);
      out.push({ pid: Number(m[1]), name: exe(argv[0]), argv0: exe(argv[0]), argv, cmdline: m[3]!.trim() });
    }
    return out;
  } catch {
    return [];
  }
}

const unsupported = (method: string) =>
  new GatewayError("unsupported", `${method} is not available for the native Herdr app's terminals; the app does that itself`);

// Herdr's methods answered from hc. Targets are "hc:" IDs, or a name for agent.get.
export function coreHerdr(hc: HcClient, opts: { session?: SessionOf; group?: (pgid: number) => Proc[] } = {}): HerdrCall & { subscribe: Subscribe } {
  const session: SessionOf = opts.session ?? (() => null);
  const group = opts.group ?? processGroup;
  let core: { id?: string; name?: string } | null = null;
  const coreInfo = async () => (core ??= await hc.call("server.status", {}, 3000).then((r) => r?.core ?? null, () => null));
  const record = (t: any) => hcRecord(t, session, core);

  // The hc terminal a target names: "hc:t11" is t11; anything else is an hc name.
  const termOf = (params: Record<string, unknown>) => {
    const v = params.target ?? params.pane_id;
    if (typeof v !== "string" || !v) throw new GatewayError("invalid_params", "target or pane_id is required");
    return { term: isHcId(v) ? v.slice(HC_PREFIX.length) : v, id: v };
  };
  const missing = (err: unknown, what: "agent" | "pane", id: string) =>
    err instanceof GatewayError && err.code === "hc_not_found" ? new GatewayError(`${what}_not_found`, `${what} ${id} not found`) : err;
  // A finished terminal is gone, as a closed Herdr pane is: pane.list leaves it out too.
  const get = (term: string, what: "agent" | "pane", id: string) =>
    hc.call("terminal.get", { terminal: term }).then(
      (t) => {
        if (!local(t) || t.state !== "live") throw new GatewayError(`${what}_not_found`, `${what} ${id} not found`);
        return t;
      },
      (err) => {
        throw missing(err, what, id);
      },
    );
  const agentOf = async (term: string, id: string) => {
    const t = await get(term, "agent", id);
    if (!kindOf(t)) throw new GatewayError("agent_not_found", `agent ${id} not found (no agent runs in that terminal)`);
    return t;
  };
  const list = async (timeoutMs?: number) => {
    await coreInfo();
    const r = await hc.call("terminal.list", {}, timeoutMs ?? 5000);
    return (Array.isArray(r?.terminals) ? r.terminals : []).filter((t: any) => local(t) && t.state === "live");
  };

  const call: HerdrCall = async (method, params, timeoutMs) => {
    switch (method) {
      case "ping": {
        const s = await hc.call("server.status", {}, timeoutMs ?? 5000);
        return { type: "pong", version: null, protocol: null, herdr_core: { version: s?.version ?? null, core: s?.core ?? null, live: s?.live ?? null } };
      }
      case "agent.list":
        return { type: "agent_list", agents: (await list(timeoutMs)).filter((t: any) => kindOf(t)).map(record) };
      case "pane.list": {
        const panes = (await list(timeoutMs)).map(record);
        return { type: "pane_list", panes: typeof params.workspace_id === "string" ? panes.filter((p: any) => p.workspace_id === params.workspace_id) : panes };
      }
      case "session.snapshot": {
        const panes = (await list(timeoutMs)).map(record);
        return { type: "session_snapshot", snapshot: { agents: panes.filter((p: any) => p.agent), panes } };
      }
      case "agent.get": {
        const { term, id } = termOf(params);
        await coreInfo();
        return { type: "agent_info", agent: record(await agentOf(term, id)) };
      }
      case "pane.get": {
        const { term, id } = termOf(params);
        await coreInfo();
        return { type: "pane_info", pane: record(await get(term, "pane", id)) };
      }
      case "agent.read":
      case "pane.read": {
        const { term, id } = termOf(params);
        const source = typeof params.source === "string" ? params.source : "recent";
        const n = typeof params.lines === "number" && params.lines > 0 ? Math.min(Math.floor(params.lines), 5000) : 120;
        // Herdr's visible and detection sources are the screen; hc's lines are history on top of it.
        const screenOnly = source === "visible" || source === "detection";
        const r = await hc.call("terminal.read", { terminal: term, lines: screenOnly ? 0 : n }, timeoutMs).catch((err) => {
          throw missing(err, method === "agent.read" ? "agent" : "pane", id);
        });
        const text = (typeof r?.text === "string" ? r.text : "").replace(/\s+$/, "").split("\n").slice(-n).join("\n");
        return { type: "pane_read", read: { pane_id: hcId(term), source, format: "text", truncated: r?.complete === false, text } };
      }
      case "pane.process_info": {
        const { term, id } = termOf(params);
        const t = await get(term, "pane", id);
        const fg = t.foreground;
        const leader: Proc | null = typeof fg?.pid === "number"
          ? { pid: fg.pid, name: typeof fg.name === "string" ? fg.name : exe(fg.argv?.[0]), argv0: exe(fg.argv?.[0]), argv: Array.isArray(fg.argv) ? fg.argv : [], cmdline: (Array.isArray(fg.argv) ? fg.argv : []).join(" "), cwd: fg.cwd }
          : null;
        const rest = leader ? group(leader.pid).filter((p) => p.pid !== leader.pid) : [];
        return {
          type: "pane_process_info",
          process_info: { shell_pid: typeof t.pid === "number" ? t.pid : null, foreground_process_group_id: leader?.pid ?? null, foreground_processes: leader ? [leader, ...rest] : [] },
        };
      }
      case "agent.wait": {
        const { term, id } = termOf(params);
        const ms = typeof params.timeout_ms === "number" && params.timeout_ms > 0 ? params.timeout_ms : 60_000;
        // hc waits until the agent is not working, which is any of Herdr's idle, done and blocked.
        // Whole seconds: every probe of hc's timeout used integers.
        const r = await hc.call("terminal.wait", { terminal: term, timeout: Math.ceil(ms / 1000) }, timeoutMs ?? ms + 10_000).catch((err) => {
          throw missing(err, "agent", id);
        });
        if (r?.ended === false && r?.reason === "timeout") throw new GatewayError("timeout", `agent ${id} still ${r.status ?? "working"} after ${ms}ms`);
        await coreInfo();
        return { type: "agent_info", agent: record(await agentOf(term, id)) };
      }
      case "agent.prompt": {
        const { term, id } = termOf(params);
        if (typeof params.text !== "string") throw new GatewayError("invalid_params", "text is required");
        const w = params.wait && typeof params.wait === "object" ? (params.wait as { timeout_ms?: unknown }) : null;
        const ms = w && typeof w.timeout_ms === "number" && w.timeout_ms > 0 ? w.timeout_ms : 60_000;
        // Without force: hc refuses a blocked agent, since typing would answer its menu.
        const r = await hc.call("terminal.send", { terminal: term, text: params.text, ...(w ? { wait: true, timeout: Math.ceil(ms / 1000) } : {}) }, timeoutMs ?? (w ? ms + 15_000 : 30_000)).catch((err) => {
          if (err instanceof GatewayError && err.code === "hc_blocked") throw new GatewayError("agent_blocked", err.message);
          throw missing(err, "agent", id);
        });
        // The prompt went in and the turn is still going: Herdr says timeout here too.
        if (w && r?.wait?.ended === false && r.wait.reason === "timeout") throw new GatewayError("timeout", `the prompt went in; agent ${id} still working after ${ms}ms`);
        await coreInfo();
        const t = await get(term, "agent", id).catch(() => null);
        return {
          type: "agent_prompted",
          agent: t && kindOf(t) ? record(t) : { pane_id: hcId(term), agent_status: "unknown" },
          hc: { started: r?.started ?? null, turn: r?.turn ?? null, ...(r?.wait ? { wait: { reason: r.wait.reason ?? null, status: r.wait.status ?? null } } : {}) },
        };
      }
      case "agent.send_keys": {
        const { term, id } = termOf(params);
        const keys = Array.isArray(params.keys) ? params.keys : [];
        await hc.call("terminal.keys", { terminal: term, keys }).catch((err) => {
          throw missing(err, "agent", id);
        });
        return { type: "ok" };
      }
      case "pane.send_input": {
        const { term, id } = termOf(params);
        const text = typeof params.text === "string" ? params.text : "";
        const keys = Array.isArray(params.keys) ? (params.keys as string[]) : [];
        if (text) {
          // hc pastes text and submits it in one step; it has no way to leave it typed.
          if (keys[0] !== "enter") throw new GatewayError("unsupported", "the native Herdr app's terminals take text only with its Enter: send it with keys [\"enter\"]");
          // force: raw input, as Herdr's send_input, even into a menu's text field.
          await hc.call("terminal.send", { terminal: term, text, force: true }, 30_000).catch((err) => {
            throw missing(err, "pane", id);
          });
          if (keys.length > 1) await hc.call("terminal.keys", { terminal: term, keys: keys.slice(1) });
        } else if (keys.length) {
          await hc.call("terminal.keys", { terminal: term, keys }).catch((err) => {
            throw missing(err, "pane", id);
          });
        }
        return { type: "ok" };
      }
      case "pane.close": {
        const { term, id } = termOf(params);
        // As hc's own cleanup: end the program, then take the finished terminal away.
        await hc.call("terminal.kill", { terminal: term }, 20_000).catch((err) => {
          if (!(err instanceof GatewayError && err.code === "hc_finished")) throw missing(err, "pane", id);
        });
        await hc.call("terminal.rm", { terminal: term }).catch(() => {});
        return { type: "ok" };
      }
      // Herdr's sidebar tokens ("watched"): the app has no place for them.
      case "pane.report_metadata":
        return { type: "ok" };
      default:
        throw unsupported(method);
    }
  };

  // hc's events as Herdr's, for callers that wake on them and read again: status and
  // turn changes as pane.agent_status_changed, an exit as pane.exited, a removal as
  // pane.closed, a new or restarted terminal as pane.agent_detected.
  const translate = (n: any): any | null => {
    if (n?.method === "missed") return { event: "missed", data: {} };
    const p = n?.params;
    if (n?.method !== "event" || typeof p?.terminal !== "string" || p.terminal.includes("/")) return null;
    const pane_id = hcId(p.terminal);
    switch (p.type) {
      case "status":
        return { event: "pane.agent_status_changed", data: { pane_id, agent_status: statusOf({ status: p.data?.status }) } };
      case "turn":
        return { event: "pane.agent_status_changed", data: { pane_id, agent_status: statusOf({ status: { state: p.data?.state } }) } };
      case "finished":
      case "lost":
        return { event: "pane.exited", data: { pane_id } };
      case "removed":
        return { event: "pane.closed", data: { pane_id } };
      case "created":
      case "restarted":
        return { event: "pane.agent_detected", data: { pane_id } };
      default:
        return null;
    }
  };
  const subscribe: Subscribe = async (subscriptions, ackTimeoutMs) => {
    const { sub } = await hc.subscribe({}, ackTimeoutMs);
    // Status changes only for the panes asked about, when some were named.
    const named = new Set(subscriptions.filter((s) => s.type === "pane.agent_status_changed" && isHcId(s.pane_id)).map((s) => s.pane_id as string));
    const types = new Set(subscriptions.map((s) => s.type as string));
    const wanted = (e: any) => e.event === "missed" || (types.has(e.event) && (e.event !== "pane.agent_status_changed" || !named.size || named.has(e.data.pane_id)));
    return {
      async next(timeoutMs) {
        const end = Date.now() + Math.max(0, timeoutMs);
        for (;;) {
          const n = await sub.next(Math.max(0, end - Date.now()));
          if (n === null) return null;
          const e = translate(n);
          if (e && wanted(e)) return e;
          if (Date.now() >= end) return null;
        }
      },
      close: () => sub.close(),
    };
  };

  return Object.assign(call, { subscribe });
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

// Ghostty's herdr and the native app's core behind one HerdrCall. Lists are both, a
// target goes where its ID says, and a name is Herdr's first, then hc's. A list from
// only one of them carries unavailable: ["herdr"] or ["hc"], so a caller can tell an agent
// that is gone from one whose Herdr did not answer; only both failing fails the call.
export function bothHerdrs(legacy: HerdrCall, core: HerdrCall & { subscribe?: Subscribe }): HerdrCall & { subscribe: Subscribe } {
  const both = async (method: string, params: Record<string, unknown>, key: string, timeoutMs?: number) => {
    const [l, c] = await Promise.allSettled([legacy(method, params, timeoutMs), core(method, params, timeoutMs)]);
    if (l.status === "rejected" && c.status === "rejected") throw l.reason;
    const unavailable = [...(l.status === "rejected" ? ["herdr"] : []), ...(c.status === "rejected" ? ["hc"] : [])];
    const base = l.status === "fulfilled" ? l.value : c.status === "fulfilled" ? c.value : {};
    return { ...base, [key]: [...(l.status === "fulfilled" ? l.value?.[key] ?? [] : []), ...(c.status === "fulfilled" ? c.value?.[key] ?? [] : [])], ...(unavailable.length ? { unavailable } : {}) };
  };

  const call: HerdrCall = async (method, params, timeoutMs) => {
    if (isHcId(params.target) || isHcId(params.pane_id) || isHcId(params.workspace_id) || isHcId(params.tab_id)) return core(method, params, timeoutMs);
    switch (method) {
      case "agent.list":
        return both(method, params, "agents", timeoutMs);
      case "pane.list":
        return params.workspace_id === undefined ? both(method, params, "panes", timeoutMs) : legacy(method, params, timeoutMs);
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
        return { ...pong, herdr_core: c.status === "fulfilled" ? c.value.herdr_core : null };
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
  const legacy = herdrSocket(cfg.herdrSocketPath);
  if (cfg.hcSocketPath === null) return legacy;
  const store = new StateStore(cfg.stateDir);
  const core = coreHerdr(hcClient(cfg.hcSocketPath), { session: (paneId) => store.hooks()[paneId] ?? null });
  return bothHerdrs(legacy, core);
}
