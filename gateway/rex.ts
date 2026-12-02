// The gateway's terminals: the Rex server on this machine, driven through the rex CLI
// (`rex --autostart=false`, so the gateway never starts a server of its own). Rex sessions
// are WorkDone's workspaces, windows its tabs and terminal blocks its panes; an agent is a
// block whose foreground program is an agent CLI. Every op calls one RexCall with the
// method names below (agent.list, pane.read, agent.prompt, ...), answered from Rex's facts
// (rex-records.ts).
//
// What Rex does not have, and what stands in:
// - agent sessions: the WorkDone hook (hooks.ts) says hello from inside the block with
//   REX_BLOCK and the session ID, and session() hands it back here.
// - a status counter: Rex keeps each record's updated_at, which moves on every report, not
//   on every change, so records carry no state_change_seq. Claude Code and Codex hold
//   "done" until the next prompt, and turns WorkDone starts are tracked as busy.
// - Cursor's status: it reports none, so its screen decides (rex-records.ts).

import { hostname } from "node:os";
import { claudeSessionOf, cursorSessionOf, startedAt } from "./agent-sessions.ts";
import { AGENT_CLIS, AGENT_NAME_RE, GatewayError, type GatewayConfig, type RexCall } from "./config.ts";
import { addWorktree, listWorktrees, removeWorktree } from "./git-worktrees.ts";
import { isRexId, processGroup, rexRecord, rootStatus, runsShell, vtToAnsi, type BlockFacts, type Proc, type SessionOf, type StatusRecord } from "./rex-records.ts";
import { findRex, pool, rexCli, type RexRun } from "./rex-cli.ts";
import { rexSubscribe, type Subscribe } from "./rex-events.ts";
import { StateStore } from "./state.ts";

export { subscriberOf, type Subscribe, type Subscription } from "./rex-events.ts";
export { findRex, rexCli, rexError, type RexRun } from "./rex-cli.ts";

const json = (s: string) => (s.trim() ? JSON.parse(s) : null);
const shq = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const TERMINAL = "com.superlogical.terminal";
const SETTLED = new Set(["idle", "done", "blocked"]);


export interface RexOpts {
  // The rex binary, for the event stream (rexCli has its own).
  bin?: string;
  session?: SessionOf;
  group?: (pgid: number) => Proc[];
  // The Rex app clients a focus brings the session to: those named like this machine.
  machineName?: () => string;
  worktrees?: { list(cwd: string): Promise<unknown>; add(cwd: string, branch: string, path: string): Promise<{ path: string }>; remove(path: string): Promise<unknown> };
  pollMs?: number;
}

export function rexBackend(run: RexRun, opts: RexOpts = {}): RexCall & { subscribe: Subscribe } {
  const session: SessionOf = opts.session ?? (() => null);
  const group = opts.group ?? processGroup;
  const pollMs = opts.pollMs ?? 400;
  const api = async (method: string, args: Record<string, unknown> = {}, scope?: string, timeoutMs?: number) =>
    json(await run(["api", "call", ...(scope ? ["-s", scope] : []), method, JSON.stringify(args)], { timeoutMs }));
  // A full block ID names its session too, so -s and -b take the same value.
  const blockCall = async (block: string, method: string, args?: Record<string, unknown>, timeoutMs?: number) =>
    json(await run(["block", "call", "-s", block, "-b", block, method, ...(args ? [JSON.stringify(args)] : [])], { timeoutMs }));

  let hostId: string | null | undefined;
  const localHost = async () => (hostId === undefined ? (hostId = (await api("server.status").catch(() => null))?.host_id ?? null) : hostId);

  // Every terminal block on this machine's server, placed in a window, with its facts.
  // withScreen: also the visible screen of a block that reports no status (Cursor).
  const blocks = async (timeoutMs?: number): Promise<BlockFacts[]> => {
    const sessions: any[] = (await api("session.list", {}, undefined, timeoutMs))?.sessions ?? [];
    const host = await localHost();
    const views = await pool(sessions, 8, (s) => api("session.view", {}, s.session_id, timeoutMs).catch(() => null));
    const found: Omit<BlockFacts, "fg" | "status" | "title">[] = [];
    views.forEach((v, i) => {
      if (!v) return;
      for (const w of v.windows ?? []) {
        for (const layer of w.layers ?? []) {
          for (const b of layer.blocks ?? []) {
            if (b.creator_name !== TERMINAL || (host && b.host_id && b.host_id !== host)) continue;
            found.push({
              block_id: b.block_id, label: b.label ?? null,
              session_id: sessions[i].session_id, session_label: v.label ?? sessions[i].label ?? null,
              window_id: w.window_id, window_label: w.label ?? null,
              focused: v.active_window_id === w.window_id && w.focused_block_id === b.block_id,
            });
          }
        }
      }
    });
    return pool(found, 12, (b) => facts(b));
  };
  const facts = async (b: Omit<BlockFacts, "fg" | "status" | "title">): Promise<BlockFacts> => {
    const [p, st, t] = await Promise.all([
      blockCall(b.block_id, "process").catch(() => null),
      blockCall(b.block_id, "program_status").catch(() => null),
      blockCall(b.block_id, "title").catch(() => null),
    ]);
    const out: BlockFacts = { ...b, fg: p?.foreground ?? null, status: (st?.records ?? []) as StatusRecord[], title: typeof t?.title === "string" ? t.title : "" };
    // Cursor reports no status: its screen says whether it works.
    if (!out.status.length && out.fg && /cursor-agent/.test(`${out.fg.argv0} ${out.fg.script}`)) out.screen = await screen(b.block_id, "visible").catch(() => "");
    return out;
  };
  const records = async (timeoutMs?: number) => (await blocks(timeoutMs)).map((b) => rexRecord(b, session));

  // One block by ID, as a record; not_found when Rex has no such block here.
  const one = async (id: string, what: "agent" | "pane") => {
    const all = await records();
    const r = all.find((x) => x.pane_id === id);
    if (!r) throw new GatewayError(`${what}_not_found`, `${what} ${id} not found`);
    return r;
  };
  const agentRec = async (target: unknown) => {
    if (typeof target !== "string" || !target) throw new GatewayError("invalid_params", "target is required");
    const all = await records();
    const r = isRexId(target) ? all.find((x) => x.pane_id === target) : all.find((x) => x.agent && x.name === target);
    if (!r) throw new GatewayError("agent_not_found", `agent ${target} not found`);
    if (!r.agent) throw new GatewayError("agent_not_found", `agent ${target} not found (no agent runs in that pane)`);
    return r;
  };
  const paneId = (params: Record<string, unknown>, key = "pane_id") => {
    const v = params[key] ?? params.target;
    if (!isRexId(v)) throw new GatewayError("invalid_params", `${key} must be a Rex block ID (block:…)`);
    return v;
  };
  const missing = (err: unknown, what: "agent" | "pane", id: string) =>
    err instanceof GatewayError && err.code === "rex_not_found" ? new GatewayError(`${what}_not_found`, `${what} ${id} not found`) : err;

  // The screen as text: "visible" is the last screenful, otherwise the scrollback too.
  const screen = async (block: string, source: string, ansi = false) => {
    const raw = await run(["capture", "-s", block, "-b", block, "--trim", ...(ansi ? ["--format=vt"] : [])]);
    const text = (ansi ? vtToAnsi(raw) : raw).replace(/\s+$/, "");
    if (source !== "visible" && source !== "detection") return text;
    const rows = (await blockCall(block, "size").catch(() => null))?.rows;
    return typeof rows === "number" && rows > 0 ? text.split("\n").slice(-rows).join("\n") : text;
  };
  const status = async (block: string) => {
    const [p, st] = await Promise.all([blockCall(block, "process"), blockCall(block, "program_status").catch(() => null)]);
    const r = rexRecord({ block_id: block, label: null, session_id: "", session_label: null, window_id: "", window_label: null, focused: false, fg: p?.foreground ?? null, status: st?.records ?? [], title: "" }, session);
    if (r.agent === "cursor") return rexRecord({ block_id: block, label: null, session_id: "", session_label: null, window_id: "", window_label: null, focused: false, fg: p?.foreground ?? null, status: [], title: "", screen: await screen(block, "visible") }, session).agent_status ?? "unknown";
    return r.agent ? r.agent_status ?? "unknown" : "gone";
  };
  // Until the agent's status is one of `until`, or the time is up.
  const waitFor = async (block: string, until: Set<string>, ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
      const s = await status(block);
      if (until.has(s) || s === "gone") return s;
      if (Date.now() >= end) return null;
      await Bun.sleep(pollMs);
    }
  };
  const keys = async (block: string, ks: string[]) => {
    for (const k of ks) await run(["send-key", "-s", block, "-b", block, k]);
  };
  // Text as typed, or as one bracketed paste when it has a line break, so a prompt's
  // lines are not sent one by one.
  const type = async (block: string, text: string) => {
    if (!text) return;
    if (text.includes("\n")) await api("block.event", { block_id: block, event: { type: "paste", payload: { text } } }, block);
    else await run(["send", "-s", block, "-b", block, text]);
  };
  // A shell in a new pane, window or session. Rex answers with the block's ID.
  const created = (r: any) => {
    const id = r?.block_ids?.[0] ?? r?.initial_windows?.[0]?.block_ids?.[0];
    if (!isRexId(id)) throw new GatewayError("rex_error", "Rex did not return the new pane");
    return id as string;
  };
  const waitShell = async (block: string) => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const p = await blockCall(block, "process").catch(() => null);
      if (p?.foreground) return;
      await Bun.sleep(150);
    }
  };
  const newSession = async (cwd: unknown, label: unknown) => {
    const name = typeof label === "string" && label ? label : typeof cwd === "string" ? cwd.split("/").filter(Boolean).at(-1) ?? "workdone" : "workdone";
    const r = json(await run(["new", name, ...(typeof cwd === "string" ? ["-c", cwd] : []), "--json"], { timeoutMs: 30_000 }));
    const block = created(r);
    await waitShell(block);
    return { session_id: r.session_id as string, label: name, block };
  };

  const call: RexCall = async (method, params, timeoutMs) => {
    switch (method) {
      case "ping": {
        const [s, v] = await Promise.all([api("server.status", {}, undefined, timeoutMs ?? 5000), api("server.version", {}, undefined, timeoutMs ?? 5000).catch(() => null)]);
        return { type: "pong", rex: { version: v?.rex_version ?? null, api_revision: s?.api_revision ?? null, sessions: s?.session_count ?? null } };
      }
      case "agent.list":
        return { type: "agent_list", agents: (await records(timeoutMs)).filter((r) => r.agent) };
      case "pane.list": {
        const panes = await records(timeoutMs);
        const by = (k: "workspace_id" | "tab_id") => (typeof params[k] === "string" ? (p: any) => p[k] === params[k] : () => true);
        return { type: "pane_list", panes: panes.filter(by("workspace_id")).filter(by("tab_id")) };
      }
      case "session.snapshot": {
        const panes = await records(timeoutMs);
        return { type: "session_snapshot", snapshot: { agents: panes.filter((p) => p.agent), panes } };
      }
      case "workspace.list":
      case "tab.list": {
        const sessions: any[] = (await api("session.list", {}, undefined, timeoutMs))?.sessions ?? [];
        if (method === "workspace.list") return { type: "workspace_list", workspaces: sessions.map((s) => ({ workspace_id: s.session_id, label: s.label ?? null, focused: false })) };
        const views = await pool(sessions, 8, (s) => api("session.view", {}, s.session_id, timeoutMs).catch(() => null));
        const tabs = views.flatMap((v, i) => (v?.windows ?? []).map((w: any) => ({ tab_id: w.window_id, workspace_id: sessions[i].session_id, label: w.label ?? null, focused: v.active_window_id === w.window_id })));
        return { type: "tab_list", tabs: typeof params.workspace_id === "string" ? tabs.filter((t) => t.workspace_id === params.workspace_id) : tabs };
      }
      case "agent.get":
        return { type: "agent_info", agent: await agentRec(params.target) };
      case "agent.explain": {
        // What Rex knows that decided the status: the CLI's own reports and the foreground program.
        const a = await agentRec(params.target);
        const [p, st] = await Promise.all([blockCall(a.pane_id, "process"), blockCall(a.pane_id, "program_status")]);
        return { type: "agent_explain", explain: { status: a.agent_status, source: st?.records?.length ? "osc7501" : a.agent === "cursor" ? "screen" : "none", root: rootStatus(st?.records ?? []), records: st?.records ?? [], foreground: p?.foreground ?? null } };
      }
      case "pane.get":
        return { type: "pane_info", pane: await one(paneId(params), "pane") };
      case "agent.read":
      case "pane.read": {
        const what = method === "agent.read" ? "agent" : "pane";
        const id = method === "agent.read" ? (await agentRec(params.target)).pane_id : paneId(params);
        const source = typeof params.source === "string" ? params.source : "recent";
        const n = typeof params.lines === "number" && params.lines > 0 ? Math.min(Math.floor(params.lines), 5000) : 120;
        const ansi = params.format === "ansi" && params.strip_ansi === false;
        const text = await screen(id, source, ansi).catch((err) => {
          throw missing(err, what, id);
        });
        return { type: "pane_read", read: { pane_id: id, source, format: ansi ? "ansi" : "text", truncated: false, text: text.split("\n").slice(-n).join("\n") } };
      }
      case "pane.process_info": {
        const id = paneId(params);
        const p = await blockCall(id, "process").catch((err) => {
          throw missing(err, "pane", id);
        });
        const fg = p?.foreground;
        const leader: Proc | null = typeof fg?.pid === "number"
          ? { pid: fg.pid, name: fg.argv0 ? String(fg.argv0).split("/").at(-1)! : fg.name, argv0: fg.argv0 ?? fg.name, argv: [fg.argv0 ?? fg.name], cmdline: fg.argv0 ?? fg.name, cwd: fg.cwd }
          : null;
        const rest = leader ? group(leader.pid).filter((x) => x.pid !== leader.pid) : [];
        return { type: "pane_process_info", process_info: { shell_pid: p?.child?.pid ?? null, foreground_process_group_id: leader?.pid ?? null, foreground_processes: leader ? [leader, ...rest] : [] } };
      }
      case "agent.wait": {
        const a = await agentRec(params.target);
        const ms = typeof params.timeout_ms === "number" && params.timeout_ms > 0 ? params.timeout_ms : 60_000;
        const until = new Set(Array.isArray(params.until) ? params.until.map(String) : [...SETTLED]);
        const got = await waitFor(a.pane_id, until, ms);
        if (got === null) throw new GatewayError("timeout", `agent ${a.pane_id} still working after ${ms}ms`);
        return { type: "agent_info", agent: await agentRec(a.pane_id).catch(() => ({ pane_id: a.pane_id, agent: null, agent_status: "unknown" })) };
      }
      case "agent.prompt": {
        const a = await agentRec(params.target);
        if (typeof params.text !== "string") throw new GatewayError("invalid_params", "text is required");
        // Typing into a menu would answer it.
        if (a.agent_status === "blocked") throw new GatewayError("agent_blocked", `agent ${a.pane_id} is waiting on a menu; answer it first`);
        await type(a.pane_id, params.text);
        await Bun.sleep(150);
        await keys(a.pane_id, ["enter"]);
        const w = params.wait && typeof params.wait === "object" ? (params.wait as { timeout_ms?: unknown }) : null;
        if (w) {
          const ms = typeof w.timeout_ms === "number" && w.timeout_ms > 0 ? w.timeout_ms : 60_000;
          // The turn starts first: a fast CLI may already be done when we look.
          await waitFor(a.pane_id, new Set(["working", "blocked", "done"]), Math.min(5000, ms));
          const got = await waitFor(a.pane_id, SETTLED, ms);
          if (got === null) throw new GatewayError("timeout", `the prompt went in; agent ${a.pane_id} still working after ${ms}ms`);
        }
        return { type: "agent_prompted", agent: await agentRec(a.pane_id).catch(() => ({ pane_id: a.pane_id, agent_status: "unknown" })) };
      }
      case "agent.send_keys": {
        const a = await agentRec(params.target);
        await keys(a.pane_id, Array.isArray(params.keys) ? params.keys.map(String) : []);
        return { type: "ok" };
      }
      case "pane.send_input": {
        const id = paneId(params);
        if (typeof params.text === "string" && params.text) await run(["send", "-s", id, "-b", id, params.text]).catch((err) => {
          throw missing(err, "pane", id);
        });
        const ks = Array.isArray(params.keys) ? params.keys.map(String) : [];
        if (ks.length) {
          if (params.text) await Bun.sleep(100);
          await keys(id, ks);
        }
        return { type: "ok" };
      }
      case "pane.close": {
        const id = paneId(params);
        await run(["block", "close", "-s", id, id], { timeoutMs: 20_000 }).catch((err) => {
          throw missing(err, "pane", id);
        });
        return { type: "ok" };
      }
      case "tab.close": {
        const id = String(params.tab_id ?? "");
        const owner = (await records()).find((r) => r.tab_id === id)?.workspace_id;
        if (!owner) throw new GatewayError("tab_not_found", `tab ${id} not found`);
        await run(["window", "close", "-s", owner, id], { timeoutMs: 20_000 });
        return { type: "ok" };
      }
      case "workspace.close": {
        const id = String(params.workspace_id ?? "");
        await run(["kill", id], { timeoutMs: 20_000 }).catch((err) => {
          throw err instanceof GatewayError && err.code === "rex_not_found" ? new GatewayError("workspace_not_found", `workspace ${id} not found`) : err;
        });
        return { type: "ok" };
      }
      case "workspace.create": {
        const s = await newSession(params.cwd, params.label);
        return { type: "workspace_created", workspace: { workspace_id: s.session_id, label: s.label }, root_pane: await one(s.block, "pane") };
      }
      case "tab.create": {
        const ws = String(params.workspace_id ?? "");
        const label = typeof params.label === "string" && params.label ? params.label : "workdone";
        const r = json(await run(["window", "new", label, "-s", ws, ...(typeof params.cwd === "string" ? ["-c", params.cwd] : []), `--focus=${params.focus === true}`, "--json"], { timeoutMs: 30_000 }));
        const block = created(r);
        await waitShell(block);
        return { type: "tab_created", tab: { tab_id: r.window_id, workspace_id: ws, label }, root_pane: await one(block, "pane") };
      }
      case "pane.split": {
        const at = paneId(params, "target_pane_id");
        const dir = params.direction === "down" || params.direction === "below" ? "below" : params.direction === "left" ? "left" : params.direction === "up" ? "above" : "right";
        const r = json(await run(["split", "-s", at, "-b", at, `--split=${dir}`, ...(typeof params.cwd === "string" ? ["-c", params.cwd] : []), `--focus=${params.focus === true}`, "--json"], { timeoutMs: 30_000 }).catch((err) => {
          throw missing(err, "pane", at);
        }));
        const block = created(r);
        await waitShell(block);
        return { type: "pane_split", pane: await one(block, "pane") };
      }
      // Beside the focused pane of a tab in its own workspace; or alone in a new tab (in any
      // workspace) or a new workspace. Rex moves the block itself, so its ID stays.
      case "pane.move": {
        const id = paneId(params);
        const at = await one(id, "pane");
        const from = at.workspace_id;
        const d = (params.destination ?? {}) as Record<string, unknown>;
        const label = typeof d.label === "string" && d.label ? d.label : "workdone";
        // A new window in the pane's workspace holding only it: a shell to anchor it, then that shell closed.
        const alone = async () => {
          const r = json(await run(["window", "new", label, "-s", from, "--focus=false", "--json"], { timeoutMs: 30_000 }));
          const shell = created(r);
          await api("session.move_block", { block_id: id, anchor_block_id: shell }, from);
          await run(["block", "close", "-s", shell, shell]);
          return r.window_id as string;
        };
        if (d.type === "tab") {
          const win = (await api("session.view", {}, from))?.windows?.find((w: any) => w.window_id === d.tab_id);
          if (!win) throw new GatewayError("unsupported", `tab ${String(d.tab_id)} is not in the pane's workspace: Rex moves a pane beside another only within one workspace (move it to=new_tab with that workspace_id instead)`);
          const anchor = win.focused_block_id ?? win.layers?.[0]?.blocks?.[0]?.block_id;
          if (!isRexId(anchor)) throw new GatewayError("tab_not_found", `tab ${String(d.tab_id)} has no pane to move beside`);
          await api("session.move_block", { block_id: id, anchor_block_id: anchor, direction: d.split === "down" ? "vertical" : "horizontal", side: "after" }, from);
        } else if (d.type === "new_tab") {
          const to = typeof d.workspace_id === "string" && d.workspace_id ? d.workspace_id : from;
          const w = await alone();
          if (to !== from) await api("session.transfer_window", { window_id: w, to_session_id: to }, from);
        } else if (d.type === "new_workspace") {
          const s = await newSession(at.cwd, d.label);
          const w = await alone();
          await api("session.transfer_window", { window_id: w, to_session_id: s.session_id, focus: true }, from);
          await run(["block", "close", "-s", s.block, s.block]);
        } else {
          throw new GatewayError("invalid_params", "destination.type must be tab, new_tab or new_workspace");
        }
        return { type: "pane_moved", move_result: { pane: await one(id, "pane") } };
      }
      // An agent typed into a shell, as the owner would: their PATH and shell functions apply.
      // spawn_agent retries the two codes while a new pane's shell starts.
      case "agent.start": {
        const id = paneId(params);
        const p = await blockCall(id, "process").catch((err) => {
          throw missing(err, "pane", id);
        });
        const fg = p?.foreground ?? null;
        if (!fg) throw new GatewayError("agent_pane_unavailable", `pane ${id} has no program running yet`);
        if (!runsShell(fg)) throw new GatewayError("agent_pane_busy", `pane ${id} runs ${fg.argv0 ?? fg.name ?? "a program"}, not a shell`);
        const kind = String(params.kind ?? "");
        const cli = AGENT_CLIS[kind];
        if (!cli) throw new GatewayError("invalid_params", `unknown agent kind ${kind}`);
        const args = Array.isArray(params.args) ? params.args.map(String) : [];
        if (typeof params.name === "string" && AGENT_NAME_RE.test(params.name)) await api("session.set_block_label", { block_id: id, label: params.name }, id);
        await run(["send", "-s", id, "-b", id, [cli, ...args].map(shq).join(" ")]);
        await keys(id, ["enter"]);
        return { type: "agent_started" };
      }
      case "agent.rename":
      case "pane.rename": {
        const id = method === "agent.rename" ? (await agentRec(params.target)).pane_id : paneId(params);
        const label = typeof params.name === "string" ? params.name : typeof params.label === "string" ? params.label : "";
        await api("session.set_block_label", { block_id: id, label: label || "shell" }, id);
        return method === "agent.rename" ? { type: "agent_renamed", agent: await agentRec(id) } : { type: "pane_renamed", pane: await one(id, "pane") };
      }
      case "workspace.rename":
        await api("session.set_label", { label: String(params.label ?? "") }, String(params.workspace_id));
        return { type: "ok" };
      case "tab.rename": {
        const id = String(params.tab_id ?? "");
        const owner = (await call("tab.list", {}))?.tabs?.find((t: any) => t.tab_id === id)?.workspace_id;
        if (!owner) throw new GatewayError("tab_not_found", `tab ${id} not found`);
        await api("session.set_window_label", { window_id: id, label: String(params.label ?? "") }, owner);
        return { type: "ok" };
      }
      // The owner's screen: Rex focuses the block, and the Rex app on this machine shows its session.
      case "agent.focus":
      case "pane.focus":
      case "tab.focus":
      case "workspace.focus": {
        let sessionId: string;
        let windowId: string | undefined;
        if (method === "workspace.focus") sessionId = String(params.workspace_id ?? "");
        else if (method === "tab.focus") {
          const id = String(params.tab_id ?? "");
          const t = (await call("tab.list", {}))?.tabs?.find((x: any) => x.tab_id === id);
          if (!t) throw new GatewayError("tab_not_found", `tab ${id} not found`);
          sessionId = t.workspace_id;
          windowId = id;
          await api("session.focus_window", { window_id: id }, sessionId);
        } else {
          const r = method === "agent.focus" ? await agentRec(params.target) : await one(paneId(params), "pane");
          sessionId = r.workspace_id;
          windowId = r.tab_id;
          await api("session.focus_block", { block_id: r.pane_id }, r.pane_id);
        }
        const shown = await showOnApp(sessionId, windowId);
        return { type: "ok", app: shown };
      }
      case "worktree.list":
        if (!opts.worktrees) throw new GatewayError("unsupported", "worktrees are not available here");
        return opts.worktrees.list(String(params.cwd));
      // git makes the worktree, and a new session with a shell in it, which spawn_agent starts its agent in.
      case "worktree.create": {
        if (!opts.worktrees) throw new GatewayError("unsupported", "worktrees are not available here");
        const worktree = await opts.worktrees.add(String(params.cwd), String(params.branch), String(params.path));
        const s = await newSession(worktree.path, params.label ?? worktree.path.split("/").at(-1));
        return { type: "worktree_created", worktree, workspace: { workspace_id: s.session_id, label: s.label }, root_pane: await one(s.block, "pane") };
      }
      // The worktree the session's panes are in, removed by git (never forced), then the session.
      case "worktree.remove": {
        if (!opts.worktrees) throw new GatewayError("unsupported", "worktrees are not available here");
        const id = String(params.workspace_id ?? "");
        const panes = (await records()).filter((r) => r.workspace_id === id);
        const dir = panes.map((p) => p.cwd).find((c): c is string => typeof c === "string");
        if (!dir) throw new GatewayError("workspace_not_found", `workspace ${id} has no pane with a folder`);
        const removed = await opts.worktrees.remove(dir);
        await run(["kill", id], { timeoutMs: 20_000 }).catch(() => {});
        return { type: "worktree_removed", worktree: removed };
      }
      default:
        throw new GatewayError("unsupported", `${method} is not available on Rex`);
    }
  };

  // The Rex app clients of this machine (by label), else the only app client, show the session.
  // A client with Remote Control off refuses; the focus inside Rex still happened.
  const showOnApp = async (sessionId: string, windowId?: string) => {
    const clients: any[] = (await api("client.list").catch(() => null))?.clients ?? [];
    // client.list puts what an app says about itself (kind, label: the Mac's name) under info.
    const apps = clients.filter((c) => c.info?.kind === "app");
    const me = (opts.machineName ?? machineName)();
    const mine = apps.filter((c) => c.info?.label === me);
    const targets = mine.length ? mine : apps.length === 1 ? apps : [];
    if (!targets.length) return { shown: false, reason: "no Rex app client of this machine is connected" };
    const errors: string[] = [];
    for (const c of targets) {
      await run(["-C", c.client_id, "do", "session.select", `session_id=${sessionId}`, ...(windowId ? [`window_id=${windowId}`] : [])]).catch((err) => errors.push(String((err as Error).message).slice(0, 200)));
    }
    return errors.length ? { shown: false, reason: errors[0] } : { shown: true, clients: targets.map((c) => c.info?.label ?? c.client_id) };
  };

  return Object.assign(call, { subscribe: rexSubscribe(opts.bin ?? "rex") });
}

// The Mac's name as the Rex app labels its client ("MacBook Pro"); the host name elsewhere.
function machineName(): string {
  if (process.platform === "darwin") {
    const r = Bun.spawnSync(["/usr/sbin/scutil", "--get", "ComputerName"], { stdout: "pipe", stderr: "ignore" });
    const n = r.stdout.toString().trim();
    if (n) return n;
  }
  return hostname();
}

// The Rex a gateway process talks to. The session Rex doesn't know comes from the hook's
// hello, else from what Claude Code or Cursor wrote for its process (agent-sessions.ts).
export function gatewayRex(cfg: GatewayConfig): RexCall & { subscribe: Subscribe } {
  const bin = findRex(cfg);
  const store = new StateStore(cfg.stateDir);
  const rex = rexBackend(rexCli(bin), {
    bin,
    session: (paneId, pid, kind, cwd) => {
      const said = store.hooks()[paneId];
      if (said && said.kind === kind && (said.pid == null || said.pid === pid)) return said;
      if (typeof pid !== "number") return null;
      const own = kind === "claude" ? claudeSessionOf(cfg.transcriptRoots, pid)
        : kind === "cursor" && cwd ? cursorSessionOf(cfg.cursorTranscriptRoots, cwd, startedAt(pid))
        : null;
      return own ? { session: own, kind, pid } : null;
    },
    worktrees: {
      list: (cwd) => listWorktrees(cfg, cwd),
      add: (cwd, branch, path) => addWorktree(cfg, cwd, branch, path),
      remove: (path) => removeWorktree(cfg, path),
    },
  });
  return rex;
}

