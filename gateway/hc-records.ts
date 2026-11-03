// One herdr-core (`hc`) terminal as the Herdr pane or agent record the gateway reads. Pure:
// facts in, record out. herdr-core.ts answers Herdr's methods with these records.
//
// An hc terminal's pane ID is "hc:" + its address on this machine's core ("hc:t11"). No
// Herdr pane ID looks like that ("wRY:p39"), and no agent name has a colon, so a target is
// routed by its prefix alone. Terminals of machines this core dials (addresses with a "/")
// are left out: each machine's gateway reports its own.

import { basename } from "node:path";
import { AGENT_NAME_RE } from "./config.ts";

export const HC_PREFIX = "hc:";
export const isHcId = (v: unknown): v is string => typeof v === "string" && v.startsWith(HC_PREFIX);
export const hcId = (address: string) => HC_PREFIX + address;
export const local = (t: any) => typeof t?.address === "string" && !t.address.includes("/");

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

export const exe = (v: unknown) => (typeof v === "string" ? basename(v).replace(/^-/, "").replace(/\.(m?js|cjs|ts)$/, "") : "");

// A shell at its prompt or running a job: what Herdr calls a pane without an agent.
export const runsShell = (t: any) => !!t?.foreground && (SHELLS.has(exe(t.foreground.argv?.[0])) || SHELLS.has(exe(t.foreground.name)));

export function kindOf(t: any): string | null {
  if (t?.state !== "live" || !t.foreground) return null;
  const argv: unknown[] = Array.isArray(t.foreground.argv) ? t.foreground.argv : [];
  let name = exe(argv[0]);
  // A CLI that is a script: node /path/to/pi, bun ~/.bun/bin/opencode.
  if (RUNTIMES.has(name)) name = exe(argv.slice(1).find((a) => typeof a === "string" && !a.startsWith("-")));
  if (EXE_KINDS[name]) return EXE_KINDS[name]!;
  if (runsShell(t)) return null;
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

// Where the app shows a terminal: its space and tab, as the app's layout document has them.
export interface Place { space: { id: string; name: string | null; folder: string | null }; tab: { id: string; name: string | null } }

// The app's "herdr-app" document, as read on 2026-11-03: spaces[] with id, name, folder and
// tabs[], each tab a tree whose blocks hold {content: {terminal: "t11"}}.
export function placesFrom(doc: any): Map<string, Place> {
  const out = new Map<string, Place>();
  const walk = (node: any, place: Place) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.content?.terminal === "string") out.set(node.content.terminal, place);
    for (const child of Array.isArray(node.children) ? node.children : []) walk(child, place);
  };
  for (const s of Array.isArray(doc?.spaces) ? doc.spaces : []) {
    for (const tab of Array.isArray(s?.tabs) ? s.tabs : []) {
      if (typeof s.id !== "string" || typeof tab?.id !== "string") continue;
      walk(tab.root, { space: { id: s.id, name: s.name || null, folder: s.folder ?? null }, tab: { id: tab.id, name: tab.name || null } });
    }
  }
  return out;
}

// The space and tab names the app wrote on a terminal: where = "relay / ui-check".
export function whereOf(t: any): { space: string | null; tab: string | null } {
  const parts = typeof t?.labels?.where === "string" ? t.labels.where.split(" / ") : [];
  return { space: parts[0] || null, tab: parts.length > 1 ? parts.slice(1).join(" / ") : null };
}

// One hc terminal as a Herdr agent or pane record: the fields views.ts, the watcher and
// the transcript readers use, plus hc's own under "hc".
export function hcRecord(t: any, session: SessionOf, core: { id?: string; name?: string } | null = null, place: Place | null = null) {
  const pane_id = hcId(t.address);
  const kind = kindOf(t);
  const fgPid = typeof t.foreground?.pid === "number" ? t.foreground.pid : null;
  // Where it runs now: the foreground program's folder follows a cd, the terminal's is where it started.
  const cwd = typeof t.foreground?.cwd === "string" && t.foreground.cwd ? t.foreground.cwd : t.cwd;
  const said = kind ? session(pane_id) : null;
  const sessionOk = !!said && said.kind === kind && typeof said.session === "string" && (said.pid == null || said.pid === fgPid);
  // The app labels the space; the tab only its document has, on the Mac running the app.
  const space = t.labels?.["herdr.space"] ?? place?.space.id;
  const tab = t.labels?.["herdr.tab"] ?? place?.tab.id;
  // hc can't rename a terminal: a name WorkDone gave lives in a label.
  const name = t.labels?.["workdone.name"] ?? t.name;
  const title = typeof t.title === "string" ? t.title : "";
  return {
    pane_id,
    terminal_id: pane_id,
    agent: kind,
    ...(kind ? { agent_status: statusOf(t) } : {}),
    ...(sessionOk ? { agent_session: { agent: kind, kind: "id", source: "workdone:hook", value: said!.session } } : {}),
    cwd,
    foreground_cwd: cwd,
    name: typeof name === "string" && AGENT_NAME_RE.test(name) ? name : null,
    // The app's space and tab ("relay / ui-check"), what the owner sees it under.
    label: typeof t.labels?.where === "string" ? t.labels.where : place ? [place.space.name, place.tab.name].filter(Boolean).join(" / ") || null : null,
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
