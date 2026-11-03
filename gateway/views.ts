// The subset of Herdr's pane and agent objects the gateway returns.

import type { WatchInfo, Watched } from "./state.ts";

export function agentView(a: any) {
  return {
    name: a.name ?? null,
    pane_id: a.pane_id,
    agent: a.agent,
    status: a.agent_status,
    cwd: a.foreground_cwd ?? a.cwd,
    title: a.terminal_title_stripped ?? null,
    label: a.label ?? null,
    workspace_id: a.workspace_id,
    tab_id: a.tab_id,
    // Herdr's counters: completion_seq moves when a turn completes, state_change_seq on
    // any status change. A change is the reliable sign that something happened; null when Herdr has none.
    completion_seq: typeof a.completion_seq === "number" ? a.completion_seq : null,
    state_change_seq: typeof a.state_change_seq === "number" ? a.state_change_seq : null,
    // The pane Herdr has focused: what the owner sees on that machine's screen.
    ...(a.focused ? { focused: true } : {}),
    ...hcView(a),
  };
}

// A native Herdr app terminal (herdr-core.ts): its address and core, to act on it with hc,
// and what the agent itself says it is doing.
function hcView(r: any) {
  return r?.hc ? { hc: { address: r.hc.address ?? null, core: r.hc.core ?? null, says: r.hc.says ?? null } } : {};
}

export function paneView(p: any) {
  return {
    pane_id: p.pane_id,
    agent: p.agent ?? null,
    status: p.agent ? p.agent_status : null,
    cwd: p.foreground_cwd ?? p.cwd,
    title: p.terminal_title_stripped ?? null,
    label: p.label ?? null,
    workspace_id: p.workspace_id,
    tab_id: p.tab_id,
    ...(p.focused ? { focused: true } : {}),
    ...hcView(p),
  };
}

// Whether the bridge reports on this agent: "turn" until the turn prompt_agent started
// is reported, "managed" for every turn until it exits. last_event is the last report.
export function watchView(w: Watched | undefined) {
  if (!w) return null;
  return {
    mode: w.managed ? "managed" : "turn", since: w.since, last_event: w.last_event ?? null,
    ...(w.last_status === "background" || w.last_status === "stopped" ? { state: w.last_status } : {}),
    ...(w.launch ? { launch: w.launch } : {}),
    ...(w.role === "reviewer" ? { role: w.role } : {}),
    ...(w.result_request ? { result_pending: w.result_request.id } : {}),
    ...(w.last_result ? { last_result: w.last_result } : {}),
  };
}

// A watched pane keeps its watch in pane listings: an agent that went to the background
// shows up there as a pane with agent null.
export function withWatch<T extends { pane_id: string }>(view: T, watched: Record<string, Watched>) {
  const w = watched[view.pane_id];
  return w ? { ...view, watch: watchView(w) } : view;
}

export function watchInfo(a: any): WatchInfo {
  return { name: a.name ?? null, cwd: a.foreground_cwd ?? a.cwd ?? null, kind: a.agent ?? null };
}

// Which Herdr on the machine did not answer a list (both-herdrs.ts): its agents are missing
// from it, not gone. Empty when both answered.
export function unseen(res: any): { unavailable?: string[]; unavailable_note?: string } {
  const u: string[] = Array.isArray(res?.unavailable) ? res.unavailable.filter((b: unknown) => b === "herdr" || b === "hc") : [];
  if (!u.length) return {};
  const say = (b: string) => (b === "hc" ? "the native Herdr app's core (hc) did not answer" : "Ghostty's herdr did not answer");
  return { unavailable: u, unavailable_note: `${u.map(say).join(" and ")} on this machine, so its agents are missing from this list` };
}

export function textOf(res: any): string {
  const t = res?.text ?? res?.read?.text;
  return typeof t === "string" ? t : "";
}

export function lastLines(text: string, n: number): string {
  const lines = text.replace(/\s+$/, "").split("\n");
  return lines.slice(-n).join("\n");
}

// What a caller that asked for the result is told about its delivery.
export function resultView(asked: { result_id: string; already_pending: boolean }) {
  return {
    result_id: asked.result_id,
    ...(asked.already_pending ? { already_pending: true } : {}),
    delivery: "once, when the agent next finishes or exits: agent.finished carries data.result with this result_id (native Events), and a linked watch card wakes with it as the reply",
  };
}
