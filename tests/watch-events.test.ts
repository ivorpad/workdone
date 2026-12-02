import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../gateway/config.ts";
import { Gateway } from "../gateway/gateway.ts";
import { rexSubscribe, type Subscribe } from "../gateway/rex-events.ts";
import type { Watched } from "../gateway/state.ts";

// Stands in for Rex's event stream: push() delivers one event to the open subscription.
function fakeEvents() {
  const opened: Array<Array<Record<string, unknown>>> = [];
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  let closed = 0;
  let gone = false;
  const subscribe: Subscribe = async (subscriptions) => {
    opened.push(subscriptions);
    return {
      next: (ms) =>
        new Promise((res, rej) => {
          if (queue.length) return res(queue.shift());
          if (gone) return rej(new Error("closed"));
          const t = setTimeout(() => {
            wake = null;
            res(null);
          }, ms);
          wake = () => {
            clearTimeout(t);
            queue.length ? res(queue.shift()) : rej(new Error("closed"));
          };
        }),
      close: () => void closed++,
    };
  };
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  return {
    subscribe, opened,
    closed: () => closed,
    push: (e: any) => (queue.push(e), poke()),
    hangUp: () => ((gone = true), poke()),
  };
}

function setup() {
  const state = mkdtempSync(join(tmpdir(), "workdone-wait-"));
  const agents: any[] = [{ pane_id: "w1:p1", agent: "claude", agent_status: "working", cwd: "/srv/allowed/app", state_change_seq: 1 }];
  let lists = 0;
  const events = fakeEvents();
  const rex = Object.assign(
    async (method: string) => {
      if (method === "agent.list") {
        lists++;
        return { agents };
      }
      return {};
    },
    { subscribe: events.subscribe },
  );
  const gw = new Gateway(loadConfig({ allowedRoots: ["/srv/allowed"], stateDir: state, cursorTranscriptRoots: [state], codexSessionRoots: [state], opencodeDb: null, piSessionRoots: [state] }), rex);
  const watch = (entries: Record<string, Partial<Watched>>) => writeFileSync(join(state, "watch.json"), JSON.stringify(entries));
  const entry = { name: "fixer", cwd: null, since: new Date(Date.now() - 60_000).toISOString(), last_status: "working", managed: true, busy: true, seq: 1 };
  return { gw, agents, events, watch, entry, lists: () => lists };
}

const status = (pane_id: string, agent_status: string) => ({ event: "pane.agent_status_changed", data: { agent: "claude", agent_status, pane_id, workspace_id: "w1" } });

describe("watch_poll with wait_ms", () => {
  test("wakes on the watched agent's event and reports it", async () => {
    const { gw, agents, events, watch, entry } = setup();
    watch({ "w1:p1": entry });
    setTimeout(() => {
      agents[0].agent_status = "idle";
      agents[0].state_change_seq = 2;
      events.push(status("w1:p1", "idle"));
    }, 50);
    const t0 = Date.now();
    expect(await gw.handle("watch_poll", { wait_ms: 20_000 })).toMatchObject({ messages: ["fixer finished"], remaining: 1 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(events.opened).toEqual([
      [{ type: "pane.agent_status_changed", pane_id: "w1:p1" }, { type: "pane.exited" }, { type: "pane.closed" }, { type: "pane.agent_detected" }],
    ]);
    expect(events.closed()).toBe(1);
  });
  test("events for panes nobody watches do not wake it", async () => {
    const { gw, events, watch, entry, lists } = setup();
    watch({ "w1:p1": entry });
    setTimeout(() => events.push({ event: "pane_agent_detected", data: { agent: "cursor", pane_id: "w9:p1", type: "pane_agent_detected", workspace_id: "w9" } }), 20);
    expect(await gw.handle("watch_poll", { wait_ms: 300 })).toEqual({ messages: [], remaining: 1 });
    // The first pass and the one at the deadline.
    expect(lists()).toBe(2);
  });
  test("with nothing happening it returns at wait_ms with the same shape", async () => {
    const { gw, events, watch, entry } = setup();
    watch({ "w1:p1": entry });
    const t0 = Date.now();
    expect(await gw.handle("watch_poll", { wait_ms: 300 })).toEqual({ messages: [], remaining: 1 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    expect(events.closed()).toBe(1);
  });
  test("an event that changes nothing reportable goes back to waiting", async () => {
    const { gw, agents, events, watch, entry, lists } = setup();
    watch({ "w1:p1": entry });
    setTimeout(() => {
      agents[0].agent_status = "blocked";
      agents[0].state_change_seq = 2;
      events.push(status("w1:p1", "blocked"));
      events.push(status("w1:p1", "working"));
    }, 20);
    setTimeout(() => {
      agents[0].agent_status = "working";
      agents[0].state_change_seq = 3;
    }, 21);
    setTimeout(() => {
      agents[0].agent_status = "done";
      agents[0].state_change_seq = 4;
      events.push(status("w1:p1", "done"));
    }, 150);
    const res: any = await gw.handle("watch_poll", { wait_ms: 5000 });
    expect(res.messages).toEqual(["fixer finished"]);
    // Queued events are skipped: one pass per wake, not one per event.
    expect(lists()).toBe(3);
    expect(events.opened).toHaveLength(1);
  });
  test("nothing watched: no subscription, one pass, back at once", async () => {
    const { gw, events } = setup();
    expect(await gw.handle("watch_poll", { wait_ms: 20_000 })).toEqual({ messages: [], remaining: 0 });
    expect(events.opened).toHaveLength(0);
  });
  test("without wait_ms it is the plain poll", async () => {
    const { gw, events, watch, entry } = setup();
    watch({ "w1:p1": entry });
    expect(await gw.handle("watch_poll", {})).toEqual({ messages: [], remaining: 1 });
    expect(events.opened).toHaveLength(0);
  });
  test("a Rex without subscriptions is polled once", async () => {
    const { gw, watch, entry, lists } = setup();
    (gw.rex as any).subscribe = async () => {
      throw new Error("unknown method");
    };
    watch({ "w1:p1": entry });
    expect(await gw.handle("watch_poll", { wait_ms: 20_000 })).toEqual({ messages: [], remaining: 1 });
    expect(lists()).toBe(1);
  });
  test("Rex going away ends the wait with one more pass", async () => {
    const { gw, events, watch, entry, lists } = setup();
    watch({ "w1:p1": entry });
    setTimeout(() => events.hangUp(), 30);
    const t0 = Date.now();
    expect(await gw.handle("watch_poll", { wait_ms: 20_000 })).toEqual({ messages: [], remaining: 1 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(lists()).toBe(2);
  });
  test("a watch added during the wait is subscribed to", async () => {
    const { gw, agents, events, watch, entry } = setup();
    watch({ "w1:p1": entry });
    agents.push({ pane_id: "w2:p1", agent: "claude", agent_status: "working", cwd: "/srv/allowed/app", state_change_seq: 1 });
    setTimeout(() => watch({ "w1:p1": entry, "w2:p1": { ...entry, name: "second" } }), 50);
    setTimeout(() => {
      agents[1].agent_status = "idle";
      agents[1].state_change_seq = 2;
      events.push(status("w2:p1", "idle"));
    }, 2500);
    expect(await gw.handle("watch_poll", { wait_ms: 10_000 })).toMatchObject({ messages: ["second finished"], remaining: 2 });
    expect(events.opened).toHaveLength(2);
    expect(events.opened[1][1]).toEqual({ type: "pane.agent_status_changed", pane_id: "w2:p1" });
  });
});

describe("rexSubscribe over `rex events --all --json`", () => {
  // Lines as Rex 0.1.0-preview.25 printed them on 2026-12-02, trimmed.
  const line = (block: string, name: string, payload: unknown = {}) =>
    JSON.stringify({ type: "session_event", payload: { session_id: "session:01a2", event: { type: "block_event", payload: { block_id: block, creator_name: "com.superlogical.terminal", name, payload } } } });
  test("status reports, exits and new programs become the watcher's events, for the panes asked about", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-events-"));
    const bin = join(dir, "rex");
    const lines = [
      JSON.stringify({ type: "session_event", payload: { session_id: "session:01a2", event: { type: "client_connected", payload: {} } } }),
      line("block:01a2-aaaa-0001", "title_changed", { title: "x" }),
      line("block:01a2-bbbb-0002", "program_status_changed", { id: "", record: { state: "working" }, reason: "report" }),
      line("block:01a2-aaaa-0001", "program_status_changed", { id: "", record: { state: "done" }, reason: "report" }),
      // The same state again with only a new message: no second event.
      line("block:01a2-aaaa-0001", "program_status_changed", { id: "", record: { state: "done", msg: "still done" }, reason: "report" }),
      line("block:01a2-bbbb-0002", "child_exited", { exit_code: 0 }),
      "not json",
    ];
    writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${lines.join("\n")}\nEOF\nsleep 5\n`, { mode: 0o755 });
    const sub = await rexSubscribe(bin)([{ type: "pane.agent_status_changed", pane_id: "block:01a2-aaaa-0001" }, { type: "pane.exited" }]);
    try {
      expect(await sub.next(2000)).toEqual({ event: "pane.agent_status_changed", data: { pane_id: "block:01a2-aaaa-0001" } });
      expect(await sub.next(2000)).toEqual({ event: "pane.exited", data: { pane_id: "block:01a2-bbbb-0002" } });
      expect(await sub.next(50)).toBeNull();
    } finally {
      sub.close();
    }
    await Bun.sleep(20);
    await expect(sub.next(10)).rejects.toMatchObject({ code: "rex_closed" });
  });
});
