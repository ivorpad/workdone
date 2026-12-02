// One Rex terminal block as the pane or agent record the gateway reads. Pure: facts in,
// record out. rex.ts gathers the facts (session.view, process, program_status, title).
//
// A pane ID is the block's full ID ("block:01a2…"), a workspace a Rex session
// ("session:…") and a tab a window ("window:…"). No agent name has a colon, so a target
// that is an ID is told from a name by its prefix.

import { basename } from "node:path";
import { AGENT_NAME_RE } from "./config.ts";

export const isRexId = (v: unknown): v is string => typeof v === "string" && /^(block|session|window):[0-9a-f-]{8,}$/.test(v);

// The agent session in a block: what the WorkDone hook said from inside it (REX_BLOCK), or
// what the CLI itself records for its process. pid is the block's foreground process
// when it said so: another process there now (the agent restarted without hooks) is
// another session.
export type SessionOf = (paneId: string, pid: number | null, kind: string, cwd: string | null) => { session: string; kind: string; pid?: number | null } | null | undefined;

export interface Proc { pid: number; name: string; argv0: string; argv: string[]; cmdline: string; cwd?: string }

// The foreground process as Rex's process method reports it. Rex never returns argv past
// argv0, so a CLI is named by argv0, the script an interpreter runs, or the executable.
export interface Fg { pid: number; name: string; argv0?: string; path?: string; invoked_path?: string; script?: string; cwd?: string }

// One OSC 7501 record from program_status. Claude Code, Codex, opencode and pi report
// these themselves; Cursor reports none.
export interface StatusRecord { id?: string | null; state?: string; kind?: string | null; app?: string; effective_app?: string; msg?: string | null; updated_at?: string }

// The facts rex.ts gathers for one terminal block.
export interface BlockFacts {
  block_id: string;
  label: string | null;
  session_id: string;
  session_label: string | null;
  window_id: string;
  window_label: string | null;
  focused: boolean;
  fg: Fg | null;
  status: StatusRecord[];
  title: string;
  // The visible screen, read only for a CLI that reports no status (Cursor).
  screen?: string;
}

const EXE_KINDS: Record<string, string> = { claude: "claude", codex: "codex", "cursor-agent": "cursor", pi: "pi", opencode: "opencode" };
const APP_KINDS: Record<string, string> = { "claude-code": "claude", claude: "claude", codex: "codex", cursor: "cursor", "cursor-agent": "cursor", pi: "pi", opencode: "opencode" };
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "login"]);

export const exe = (v: unknown) => (typeof v === "string" ? basename(v).replace(/^-/, "").replace(/\.(m?js|cjs|ts)$/, "") : "");

// A shell at its prompt or running a job: a pane without an agent.
export const runsShell = (fg: Fg | null) => !!fg && (SHELLS.has(exe(fg.argv0)) || SHELLS.has(exe(fg.name)));

// The root record (no id) is the program's own; children are its tasks. Without a root,
// the newest record.
export function rootStatus(records: StatusRecord[]): StatusRecord | null {
  const root = records.find((r) => !r.id);
  if (root) return root;
  return [...records].sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))[0] ?? null;
}

export function kindOf(fg: Fg | null, status: StatusRecord[]): string | null {
  if (!fg) return null;
  for (const v of [fg.argv0, fg.script, fg.invoked_path, fg.name]) {
    const k = EXE_KINDS[exe(v)];
    if (k) return k;
  }
  if (runsShell(fg)) return null;
  // A wrapper in front (an attach client, a node launcher): the status report names the CLI.
  const app = rootStatus(status)?.app ?? rootStatus(status)?.effective_app;
  return typeof app === "string" ? APP_KINDS[app.toLowerCase()] ?? null : null;
}

// A CLI that reports no status to Rex (Cursor, Codex before about 0.170) is read off its
// screen: while it works it offers to stop, "esc to interrupt" (Codex, Claude Code) or
// "ctrl+c to stop" (Cursor).
const WORKING_SCREEN = /esc to interrupt|ctrl\+c to stop/i;

// Rex's words are idle, working, done, blocked and error. done is a finished turn nobody
// has looked at; error is a turn that ended on one, also finished. A CLI that reports
// nothing is read off its screen, else unknown.
export function statusOf(kind: string | null, status: StatusRecord[], screen?: string): string {
  const s = rootStatus(status)?.state;
  if (s === "idle" || s === "working" || s === "blocked" || s === "done") return s;
  if (s === "error") return "done";
  if (kind && typeof screen === "string") return WORKING_SCREEN.test(screen) ? "working" : "idle";
  return "unknown";
}

const stripTitle = (t: string) => t.replace(/^[^\p{L}\p{N}]+\s+/u, "").trim() || null;

// One block as an agent or pane record: the fields views.ts, the watcher and the
// transcript readers use, plus Rex's own under "rex".
export function rexRecord(b: BlockFacts, session: SessionOf) {
  const kind = kindOf(b.fg, b.status);
  const fgPid = typeof b.fg?.pid === "number" ? b.fg.pid : null;
  const cwd = typeof b.fg?.cwd === "string" && b.fg.cwd ? b.fg.cwd : null;
  const said = kind ? session(b.block_id, fgPid, kind, cwd) : null;
  const sessionOk = !!said && said.kind === kind && typeof said.session === "string" && (said.pid == null || said.pid === fgPid);
  const root = rootStatus(b.status);
  // A label WorkDone set is the agent's name; Rex's default label ("shell") is not one.
  const name = b.label && b.label !== "shell" && AGENT_NAME_RE.test(b.label) ? b.label : null;
  return {
    pane_id: b.block_id,
    terminal_id: b.block_id,
    agent: kind,
    ...(kind ? { agent_status: statusOf(kind, b.status, b.screen) } : {}),
    ...(sessionOk ? { agent_session: { agent: kind, kind: "id", source: "workdone:hook", value: said!.session } } : {}),
    cwd,
    foreground_cwd: cwd,
    name,
    label: [b.session_label, b.window_label].filter(Boolean).join(" / ") || null,
    terminal_title: b.title,
    terminal_title_stripped: stripTitle(b.title),
    workspace_id: b.session_id,
    tab_id: b.window_id,
    ...(b.focused ? { focused: true } : {}),
    rex: {
      block_label: b.label,
      // What the agent says it is doing, and what a block waits on (permission, question, auth).
      says: typeof root?.msg === "string" ? root.msg : null,
      blocked_on: typeof root?.kind === "string" ? root.kind : null,
      pid: fgPid,
    },
  };
}

// Rex's vt capture as lines of text with their SGR styling: cursor-forward runs become
// spaces, carriage returns and every other control sequence go.
export function vtToAnsi(vt: string): string {
  return vt
    .replace(/\x1b\[(\d*)C/g, (_m, n) => " ".repeat(Math.max(1, Number(n || 1))))
    .replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, (m) => (m.endsWith("m") && !m.includes("?") ? m : ""))
    .replace(/\x1b[\]P_^][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[()][A-Za-z0-9]/g, "")
    .replace(/\r/g, "");
}

// The foreground process group, as pane.process_info lists it: Codex's transcript is found
// by the pid of a codex process in it, which can be the child of a node wrapper.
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
