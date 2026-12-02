// The agent session in a Rex pane when the WorkDone hook has not said hello there: what
// the CLI itself left on disk for its process. Rex knows programs, not their sessions.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

// Claude Code writes <config dir>/sessions/<pid>.json with the session it runs, next to
// the projects folder its transcripts go in (transcriptRoots).
export function claudeSessionOf(transcriptRoots: string[], pid: number): string | null {
  for (const root of transcriptRoots) {
    try {
      const s = JSON.parse(readFileSync(join(dirname(root), "sessions", `${pid}.json`), "utf8"));
      if (s?.pid === pid && typeof s.sessionId === "string") return s.sessionId;
    } catch {}
  }
  return null;
}

// When a process started, from ps (macOS and Linux both print lstart).
export function startedAt(pid: number): number | null {
  const r = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", env: { LC_ALL: "C", PATH: "/usr/bin:/bin" } });
  const t = Date.parse(r.stdout.toString().trim().replace(/\s+/g, " "));
  return Number.isNaN(t) ? null : t;
}

// Cursor keeps <root>/<cwd slug>/agent-transcripts/<id>/<id>.jsonl and names no session
// anywhere a terminal can see: the newest one written since its process started is its.
export function cursorSessionOf(roots: string[], cwd: string, since: number | null): string | null {
  const slug = cwd.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  let best: { id: string; at: number } | null = null;
  for (const root of roots) {
    const dir = join(root, slug, "agent-transcripts");
    let ids: string[] = [];
    try {
      ids = readdirSync(dir);
    } catch {
      continue;
    }
    for (const id of ids) {
      try {
        const at = statSync(join(dir, id, `${id}.jsonl`)).mtimeMs;
        if ((since === null || at >= since - 5000) && (!best || at > best.at)) best = { id, at };
      } catch {}
    }
  }
  return best?.id ?? null;
}
