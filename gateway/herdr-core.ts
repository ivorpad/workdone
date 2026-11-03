// The native Herdr app's terminals, seen the way the gateway sees Herdr's panes. The app
// runs its terminals in herdr-core (`hc`), a separate program from the herdr in Ghostty
// with an API of its own (terminal.*, hc-socket.ts). coreHerdr answers the Herdr methods
// the gateway calls from hc's facts (hc-records.ts), and both-herdrs.ts puts it next to
// Ghostty's herdr behind the one HerdrCall the gateway takes, so every op serves both.
//
// What hc does not have, and what stands in:
// - agent sessions: the WorkDone hook (hooks.ts) says hello from inside the terminal with
//   the session ID, and session() hands it back here. Codex, pi and opencode transcripts
//   are found by pid or cwd as before.
// - ANSI reads: terminal.read is plain text, so "format: ansi" reads come back plain.
// - typing without Enter: terminal.send pastes and submits, and keys are named keys
//   (lowercase US characters only), so text goes in with its Enter or not at all.
// - names: hc can't rename a terminal, so an agent's WorkDone name is its workdone.name label.
// - layout: a space or tab is a label on its terminals (herdr.space, herdr.tab). The app
//   adopts a terminal whose space id it doesn't know as a new space named after the
//   folder, and keeps tab ids and names in its own layout document ("herdr-app"), which
//   only the core of the Mac running the app has. Moving panes and renaming spaces, tabs
//   or panes stay the app's: they answer "unsupported".

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_CLIS, GatewayError, type HerdrCall } from "./config.ts";
import type { Subscribe } from "./herdr-events.ts";
import type { HcClient } from "./hc-socket.ts";
import { HC_PREFIX, exe, hcId, hcRecord, isHcId, kindOf, local, placesFrom, processGroup, runsShell, statusOf, whereOf, type Place, type Proc, type SessionOf } from "./hc-records.ts";

export { HC_PREFIX, hcRecord, isHcId, kindOf, statusOf } from "./hc-records.ts";

const unsupported = (method: string) =>
  new GatewayError("unsupported", `${method} is not available for the native Herdr app's terminals; the app does that itself`);

// A word for the shell a command is typed into: bare where that is safe, quoted otherwise.
const shq = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// The app's own CLI drives its window: only on the Mac that runs it.
function findHerdrApp(): string | null {
  for (const p of [join(homedir(), ".local/bin/herdr-app"), "/Applications/Herdr.app/Contents/MacOS/Herdr"]) if (existsSync(p)) return p;
  return null;
}

// Herdr's methods answered from hc. Targets are "hc:" IDs, or a name for agent.get.
export function coreHerdr(
  hc: HcClient,
  opts: { session?: SessionOf; group?: (pgid: number) => Proc[]; app?: string | null } = {},
): HerdrCall & { subscribe: Subscribe } {
  const session: SessionOf = opts.session ?? (() => null);
  const group = opts.group ?? processGroup;
  const app = () => (opts.app !== undefined ? opts.app : findHerdrApp());
  let core: { id?: string; name?: string } | null = null;
  const coreInfo = async () => (core ??= await hc.call("server.status", {}, 3000).then((r) => r?.core ?? null, () => null));
  // The app's layout, read at most every 1.5 s, so a burst of calls reads it once.
  let layout = { at: 0, places: new Map<string, Place>() };
  const places = async () => {
    if (Date.now() - layout.at > 1500) {
      const doc = await hc.call("doc.get", { name: "herdr-app" }, 3000).then((r) => r?.value ?? null, () => null);
      layout = { at: Date.now(), places: placesFrom(doc) };
    }
    return layout.places;
  };
  const records = async (ts: any[]) => {
    await coreInfo();
    const p = await places();
    return ts.map((t) => hcRecord(t, session, core, p.get(t.address) ?? null));
  };
  const one = async (t: any) => (await records([t]))[0]!;

  // The hc terminal a target names: "hc:t11" is t11; anything else is an hc name.
  const termOf = (v: unknown) => {
    if (typeof v !== "string" || !v) throw new GatewayError("invalid_params", "target or pane_id is required");
    return { term: isHcId(v) ? v.slice(HC_PREFIX.length) : v, id: v };
  };
  const target = (params: Record<string, unknown>) => termOf(params.target ?? params.pane_id);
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
    const r = await hc.call("terminal.list", {}, timeoutMs ?? 5000);
    return (Array.isArray(r?.terminals) ? r.terminals : []).filter((t: any) => local(t) && t.state === "live");
  };
  // An agent by the name WorkDone gave it (the workdone.name label) or hc's own name.
  const byName = async (name: string) => {
    const t = (await list()).find((x: any) => kindOf(x) && (x.labels?.["workdone.name"] ?? x.name) === name);
    if (!t) throw new GatewayError("agent_not_found", `agent target ${name} not found`);
    return t;
  };
  // A shell in a new terminal, outside any parent. The labels decide where the app shows it.
  const run = (cwd: unknown, labels: Record<string, string>) =>
    hc.call("terminal.run", { ...(typeof cwd === "string" ? { cwd } : {}), labels, no_parent: true, no_notify: true }, 30_000);
  const end = async (term: string, id: string) => {
    await hc.call("terminal.kill", { terminal: term }, 20_000).catch((err) => {
      if (!(err instanceof GatewayError && err.code === "hc_finished")) throw missing(err, "pane", id);
    });
    await hc.call("terminal.rm", { terminal: term }).catch(() => {});
  };

  const call: HerdrCall = async (method, params, timeoutMs) => {
    switch (method) {
      case "ping": {
        const s = await hc.call("server.status", {}, timeoutMs ?? 5000);
        return { type: "pong", version: null, protocol: null, herdr_core: { version: s?.version ?? null, core: s?.core ?? null, live: s?.live ?? null } };
      }
      case "agent.list":
        return { type: "agent_list", agents: await records((await list(timeoutMs)).filter((t: any) => kindOf(t))) };
      case "pane.list": {
        const panes = await records(await list(timeoutMs));
        const by = (k: "workspace_id" | "tab_id") => (typeof params[k] === "string" ? (p: any) => p[k] === params[k] : () => true);
        return { type: "pane_list", panes: panes.filter(by("workspace_id")).filter(by("tab_id")) };
      }
      case "session.snapshot": {
        const panes = await records(await list(timeoutMs));
        return { type: "session_snapshot", snapshot: { agents: panes.filter((p: any) => p.agent), panes } };
      }
      // Spaces and tabs as Herdr's workspaces and tabs, from the terminals in them.
      case "workspace.list":
      case "tab.list": {
        const ts = await list(timeoutMs);
        const p = await places();
        const recs = await records(ts);
        const spaces = new Map<string, any>();
        const tabs = new Map<string, any>();
        ts.forEach((t: any, i: number) => {
          const r = recs[i];
          const named = p.get(t.address);
          const where = whereOf(t);
          if (r.workspace_id && !spaces.has(r.workspace_id)) spaces.set(r.workspace_id, { workspace_id: r.workspace_id, label: named?.space.name ?? where.space, focused: false, agent_status: null });
          if (r.tab_id && !tabs.has(r.tab_id)) tabs.set(r.tab_id, { tab_id: r.tab_id, workspace_id: r.workspace_id, label: named?.tab.name ?? where.tab, focused: false });
        });
        return method === "workspace.list" ? { type: "workspace_list", workspaces: [...spaces.values()] } : { type: "tab_list", tabs: [...tabs.values()] };
      }
      case "agent.get": {
        const { term, id } = target(params);
        return { type: "agent_info", agent: await one(isHcId(id) ? await agentOf(term, id) : await byName(id)) };
      }
      case "pane.get": {
        const { term, id } = target(params);
        return { type: "pane_info", pane: await one(await get(term, "pane", id)) };
      }
      case "agent.read":
      case "pane.read": {
        const { term, id } = target(params);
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
        const { term, id } = target(params);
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
        const { term, id } = target(params);
        const ms = typeof params.timeout_ms === "number" && params.timeout_ms > 0 ? params.timeout_ms : 60_000;
        // hc waits until the agent is not working, which is any of Herdr's idle, done and blocked.
        // Whole seconds: every probe of hc's timeout used integers.
        const r = await hc.call("terminal.wait", { terminal: term, timeout: Math.ceil(ms / 1000) }, timeoutMs ?? ms + 10_000).catch((err) => {
          throw missing(err, "agent", id);
        });
        if (r?.ended === false && r?.reason === "timeout") throw new GatewayError("timeout", `agent ${id} still ${r.status ?? "working"} after ${ms}ms`);
        return { type: "agent_info", agent: await one(await agentOf(term, id)) };
      }
      case "agent.prompt": {
        const { term, id } = target(params);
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
        const t = await get(term, "agent", id).catch(() => null);
        return {
          type: "agent_prompted",
          agent: t && kindOf(t) ? await one(t) : { pane_id: hcId(term), agent_status: "unknown" },
          hc: { started: r?.started ?? null, turn: r?.turn ?? null, ...(r?.wait ? { wait: { reason: r.wait.reason ?? null, status: r.wait.status ?? null } } : {}) },
        };
      }
      case "agent.send_keys": {
        const { term, id } = target(params);
        const keys = Array.isArray(params.keys) ? params.keys : [];
        await hc.call("terminal.keys", { terminal: term, keys }).catch((err) => {
          throw missing(err, "agent", id);
        });
        return { type: "ok" };
      }
      case "pane.send_input": {
        const { term, id } = target(params);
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
      // As hc's own cleanup: end the program, then take the finished terminal away.
      case "pane.close": {
        const { term, id } = target(params);
        await end(term, id);
        return { type: "ok" };
      }
      // A space or tab goes with its last terminal: the app drops it (seen 2026-11-03).
      case "workspace.close":
      case "tab.close": {
        const key = method === "tab.close" ? "tab_id" : "workspace_id";
        for (const p of (await records(await list())).filter((r: any) => r[key] === params[key])) await end(p.hc.address, p.pane_id);
        return { type: "ok" };
      }
      // A new space: a shell whose space id the app doesn't know yet, so the app makes the
      // space (named after the folder) and its first tab.
      case "workspace.create": {
        const space = `sp${randomBytes(16).toString("hex")}`;
        const t = await run(params.cwd, { "herdr.space": space });
        return { type: "workspace_created", workspace: { workspace_id: hcId(space), label: typeof params.cwd === "string" ? params.cwd.split("/").filter(Boolean).at(-1) ?? null : null }, root_pane: await one(t) };
      }
      // A new tab in a space: a shell with only the space's label.
      case "tab.create": {
        const t = await run(params.cwd, { "herdr.space": String(params.workspace_id).slice(HC_PREFIX.length) });
        return { type: "tab_created", root_pane: await one(t) };
      }
      // Next to a pane: a shell in the same space and tab, laid out by the app.
      case "pane.split": {
        const { term, id } = termOf(params.target_pane_id);
        const at = await one(await get(term, "pane", id));
        const labels: Record<string, string> = {};
        if (at.workspace_id) labels["herdr.space"] = at.workspace_id.slice(HC_PREFIX.length);
        if (at.tab_id) labels["herdr.tab"] = at.tab_id.slice(HC_PREFIX.length);
        return { type: "pane_split", pane: await one(await run(params.cwd ?? at.cwd, labels)) };
      }
      // An agent in a shell's terminal, typed in as Herdr's agent.start does, so the owner's
      // PATH and shell functions apply. spawn_agent retries the two codes while a new
      // terminal's shell starts.
      case "agent.start": {
        const { term, id } = target(params);
        const t = await get(term, "pane", id);
        if (!t.foreground) throw new GatewayError("agent_pane_unavailable", `pane ${id} has no program running yet`);
        const running = kindOf(t);
        if (running) throw new GatewayError("agent_pane_busy", `pane ${id} already runs ${running}`);
        if (!runsShell(t)) throw new GatewayError("agent_pane_busy", `pane ${id} runs ${t.foreground.name ?? "a program"}, not a shell`);
        const kind = String(params.kind ?? "");
        const cli = AGENT_CLIS[kind];
        if (!cli) throw new GatewayError("invalid_params", `unknown agent kind ${kind}`);
        const args = Array.isArray(params.args) ? params.args.map(String) : [];
        // hc's manual: without --no-daemon, Codex runs its commands outside the terminal.
        if (kind === "codex" && !args.includes("--no-daemon")) args.push("--no-daemon");
        if (typeof params.name === "string") await hc.call("terminal.label", { terminal: term, labels: { "workdone.name": params.name } });
        await hc.call("terminal.send", { terminal: term, text: [cli, ...args].map(shq).join(" ") }, 30_000).catch((err) => {
          throw missing(err, "pane", id);
        });
        return { type: "agent_started" };
      }
      case "agent.rename": {
        const { term, id } = target(params);
        await agentOf(term, id);
        await hc.call("terminal.label", { terminal: term, labels: { "workdone.name": typeof params.name === "string" ? params.name : "" } });
        return { type: "agent_renamed", agent: await one(await agentOf(term, id)) };
      }
      // The owner's screen: the app brings the terminal forward, on the Mac running it.
      case "agent.focus":
      case "pane.focus": {
        const { term, id } = target(params);
        await get(term, "pane", id);
        const bin = app();
        if (!bin) throw unsupported(method);
        const r = Bun.spawnSync([bin, "do", method === "agent.focus" ? "agent.focus" : "terminal.show", "--terminal", term], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
        if (r.exitCode !== 0) throw new GatewayError("focus_failed", `Herdr.app did not focus ${id}: ${(r.stdout.toString() + r.stderr.toString()).trim().slice(-200)}`);
        return { type: "ok" };
      }
      // A command run by the core, in the owner's desktop session: the keychain, ssh-agent and,
      // through `shell -l -i -c`, .zshrc are there (checked 2026-11-03). hc stops it at 600 s.
      case "exec.run": {
        const argv = Array.isArray(params.argv) ? params.argv.map(String) : [];
        const ms = typeof params.timeout_ms === "number" && params.timeout_ms > 0 ? params.timeout_ms : 60_000;
        const secs = Math.min(600, Math.max(1, Math.ceil(ms / 1000)));
        const r = await hc.call("machine.exec", {
          argv,
          ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
          ...(typeof params.input === "string" ? { input: Buffer.from(params.input).toString("base64") } : {}),
          timeout: secs,
        }, secs * 1000 + 15_000);
        return {
          type: "exec", code: typeof r?.code === "number" ? r.code : null, signal: r?.signal ?? null, timed_out: !!r?.timed_out, truncated: !!r?.truncated,
          stdout: Buffer.from(r?.stdout ?? "", "base64"), stderr: Buffer.from(r?.stderr ?? "", "base64"), capped: secs * 1000 < ms,
        };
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
        const until = Date.now() + Math.max(0, timeoutMs);
        for (;;) {
          const n = await sub.next(Math.max(0, until - Date.now()));
          if (n === null) return null;
          const e = translate(n);
          if (e && wanted(e)) return e;
          if (Date.now() >= until) return null;
        }
      },
      close: () => sub.close(),
    };
  };

  return Object.assign(call, { subscribe });
}
