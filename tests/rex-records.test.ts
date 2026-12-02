// Rex's process and program_status facts as captured on 2026-12-02 (Rex 0.1.0-preview.25/26),
// read into agent records.
import { describe, expect, test } from "bun:test";
import { kindOf, rexRecord, rootStatus, statusOf, vtToAnsi, type BlockFacts } from "../gateway/rex-records.ts";

const claude = { pid: 42765, name: "2.1.334", argv0: "claude", path: "/Users/me/.local/share/claude/versions/2.1.334", invoked_path: "/Users/me/.local/bin/claude", cwd: "/srv/allowed/app" };
const codex = { pid: 50530, name: "codex", argv0: "/Users/me/Library/pnpm/store/v11/links/@openai/codex/0.172.0/node_modules/@openai/codex/vendor/aarch64-apple-darwin/bin/codex", cwd: "/srv/allowed/app" };
const cursor = { pid: 7, name: "node", argv0: "/Users/me/.local/bin/cursor-agent", invoked_path: "/Users/me/.local/share/cursor-agent/versions/2026.11.22/node", script: "/Users/me/.local/share/cursor-agent/versions/2026.11.22/index.js" };
const pi = { pid: 8, name: "node", argv0: "pi", invoked_path: "/Users/me/.n/bin/node" };
const shell = { pid: 9, name: "zsh", argv0: "-zsh", path: "/bin/zsh" };
// A terminal of another multiplexer attached in a Rex pane: the CLI inside still reports.
const attach = { pid: 10, name: "tmux", argv0: "tmux" };

const facts = (fg: any, status: any[] = [], extra: Partial<BlockFacts> = {}): BlockFacts => ({
  block_id: "block:01a235d8-61fa-7294-8915-58ed3db90e80", label: "shell", session_id: "session:01a2", session_label: "relay",
  window_id: "window:01a2", window_label: "Window 1", focused: false, fg, status, title: "", ...extra,
});

describe("which CLI a Rex pane runs", () => {
  test("by argv0, the script, the executable, or the CLI's own status report", () => {
    expect(kindOf(claude, [])).toBe("claude");
    expect(kindOf(codex, [])).toBe("codex");
    expect(kindOf(cursor, [])).toBe("cursor");
    expect(kindOf(pi, [])).toBe("pi");
    expect(kindOf(shell, [{ state: "done", app: "claude-code" }])).toBeNull();
    expect(kindOf(attach, [{ state: "done", app: "claude-code" }])).toBe("claude");
    expect(kindOf(attach, [])).toBeNull();
    expect(kindOf(null, [])).toBeNull();
  });
});

describe("status", () => {
  test("the root report wins over its tasks, and error is a finished turn", () => {
    const records = [{ id: "task/1", state: "working", updated_at: "2026-12-02T09:20:00Z" }, { state: "blocked", kind: "question", updated_at: "2026-12-02T09:10:00Z" }];
    expect(rootStatus(records)?.state).toBe("blocked");
    expect(statusOf("claude", records)).toBe("blocked");
    expect(statusOf("codex", [{ state: "error" }])).toBe("done");
  });
  test("a CLI that reports nothing is read off its screen", () => {
    expect(statusOf("cursor", [], "⠰⠳ Working\n  → Add a follow-up                ctrl+c to stop")).toBe("working");
    expect(statusOf("cursor", [], "hi\n  → Add a follow-up\n  Auto · 6.4%")).toBe("idle");
    expect(statusOf("codex", [], "• Working (12s • esc to interrupt)")).toBe("working");
    expect(statusOf("codex", [], "› Ask Codex to do anything\n  ? for shortcuts")).toBe("idle");
    expect(statusOf("codex", [])).toBe("unknown");
  });
});

describe("the record", () => {
  test("a label WorkDone set is the name; Rex's default label is not", () => {
    const say = () => ({ session: "s-1", kind: "claude", pid: 42765 });
    const r = rexRecord(facts(claude, [{ state: "working", app: "claude-code", msg: "Running tests" }], { label: "fixer" }), say);
    expect(r).toMatchObject({ pane_id: "block:01a235d8-61fa-7294-8915-58ed3db90e80", agent: "claude", agent_status: "working", name: "fixer", cwd: "/srv/allowed/app", workspace_id: "session:01a2", tab_id: "window:01a2", label: "relay / Window 1", agent_session: { value: "s-1" }, rex: { says: "Running tests", pid: 42765 } });
    expect(rexRecord(facts(claude), say).name).toBeNull();
  });
  test("a session said by another process in the pane is not this one's", () => {
    expect(rexRecord(facts(claude), () => ({ session: "old", kind: "claude", pid: 1 })).agent_session).toBeUndefined();
    expect(rexRecord(facts(claude), () => ({ session: "x", kind: "codex", pid: 42765 })).agent_session).toBeUndefined();
  });
});

test("vt capture keeps colours and turns cursor moves into spaces", () => {
  expect(vtToAnsi("\x1b[1C\x1b[0m\x1b[38;2;153;153;153m3.\x1b[0m Remove both\r\n\x1b[5Cdim\x1b[?25l")).toBe(" \x1b[0m\x1b[38;2;153;153;153m3.\x1b[0m Remove both\n     dim");
});
