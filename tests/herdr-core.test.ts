// The native Herdr app's terminals (herdr-core, `hc`) next to Ghostty's herdr behind one
// HerdrCall: a fake hc core on a real Unix socket, speaking JSON-RPC as hc 0.1.17 does,
// and a Herdr in memory.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { timing } from "../gateway/answer-ops.ts";
import { GatewayError, loadConfig, type HerdrCall } from "../gateway/config.ts";
import { Gateway } from "../gateway/gateway.ts";
import { bothHerdrs, offHerdr } from "../gateway/both-herdrs.ts";
import { addWorktree, listWorktrees } from "../gateway/git-worktrees.ts";
import { coreHerdr, hcRecord } from "../gateway/herdr-core.ts";
import { hcClient } from "../gateway/hc-socket.ts";

timing.key = timing.text = timing.settle = 0;
const screen = (name: string) => readFileSync(join(import.meta.dir, "fixtures/screens", `${name}.txt`), "utf8");

const dirs: string[] = [];
const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "hc-"));
  dirs.push(d);
  return d;
};

const claude = () => ({
  address: "t11", state: "live", pid: 4200, cwd: "/srv/allowed", title: "Fix the login", turn: 3, status_ms: 1000,
  foreground: { argv: ["claude", "--effort", "max"], cwd: "/srv/allowed/app", name: "2.1.317", pid: 4242 },
  labels: { "herdr.space": "sp1", "herdr.tab": "tb1", where: "app / fix" },
  status: { app: "claude-code", state: "working", msg: "Reading x.ts" },
});

// hc's side: one JSON-RPC request per line, answered from terminals; every request is kept.
// doc is the app's layout document; a terminal it starts runs a shell until a CLI is typed in.
function fakeCore(terminals: any[], screens: Record<string, string> = {}, opts: { doc?: unknown } = {}) {
  const path = join(tmp(), "hc.sock");
  const got: any[] = [];
  let next = 20;
  const find = (name: string) => terminals.find((t) => t.address === name || t.name === name);
  const answer = (req: any): { result?: unknown; error?: unknown } => {
    const p = req.params ?? {};
    const notFound = { error: { code: -32000, message: `no terminal "${p.terminal}"`, data: { kind: "not_found" } } };
    switch (req.method) {
      case "server.status":
        return { result: { version: "0.1.17", core: { id: "c0re", name: "macbook" }, live: terminals.length } };
      case "terminal.list":
        return { result: { terminals, machines: [] } };
      case "terminal.get":
        return find(p.terminal) ? { result: find(p.terminal) } : notFound;
      case "terminal.read":
        return find(p.terminal) ? { result: { text: screens[p.terminal] ?? "", how: "screen", complete: true } } : notFound;
      case "terminal.send": {
        const t = find(p.terminal);
        if (!t) return notFound;
        if (t.status?.state === "blocked" && !p.force) return { error: { code: -32000, message: `${p.terminal} is blocked (permission)`, data: { kind: "blocked" } } };
        // Typed at a shell's prompt: the CLI starts and reports itself ready.
        if (t.foreground?.name === "zsh" && /^claude\b/.test(p.text)) {
          t.foreground = { argv: p.text.split(" "), cwd: t.cwd, name: "2.1.317", pid: t.pid + 1 };
          t.status = { app: "claude-code", state: "idle" };
        }
        return { result: { started: true, status: t.status?.state ?? null, turn: t.turn } };
      }
      case "terminal.run": {
        const t = { address: `t${next++}`, state: "live", pid: 5000 + next, cwd: p.cwd, labels: { ...(p.labels ?? {}) }, name: p.name ?? null, foreground: { argv: ["/bin/zsh", "-l"], cwd: p.cwd, name: "zsh", pid: 5000 + next }, status: null, turn: 0 };
        terminals.push(t);
        return { result: t };
      }
      case "terminal.label": {
        const t = find(p.terminal);
        if (!t) return notFound;
        for (const [k, v] of Object.entries(p.labels ?? {})) v === "" ? delete t.labels[k] : (t.labels[k] = v);
        return { result: {} };
      }
      case "terminal.wait": {
        const t = find(p.terminal);
        return t ? { result: { ended: true, reason: "status", status: t.status?.state ?? null, terminal: p.terminal, turn: t.turn } } : notFound;
      }
      case "terminal.kill": {
        const t = find(p.terminal);
        if (!t) return notFound;
        t.state = "finished";
        return { result: { exit_code: null } };
      }
      case "terminal.rm": {
        const i = terminals.findIndex((t) => t.address === p.terminal);
        if (i >= 0) terminals.splice(i, 1);
        return { result: {} };
      }
      case "doc.get":
        return { result: { value: opts.doc ?? null, version: opts.doc ? 1 : 0 } };
      case "machine.exec":
        return { result: { code: 0, signal: null, stdout: Buffer.from("hi\n").toString("base64"), stderr: "", truncated: false, timed_out: false, ms: 5 } };
      case "terminal.keys": {
        const t = find(p.terminal);
        if (!t) return notFound;
        // A menu answered: the agent works again.
        if (t.status?.state === "blocked") {
          t.status = { app: "claude-code", state: "working" };
          screens[p.terminal] = screen("claude-steer");
        }
        return { result: { status: t.status?.state ?? null, turn: t.turn } };
      }
      default:
        return { error: { code: -32601, message: "no such method", data: { kind: "invalid_params" } } };
    }
  };
  servers.push(Bun.listen<{ buf: Buffer }>({
    unix: path,
    socket: {
      open(s) {
        s.data = { buf: Buffer.alloc(0) };
      },
      data(s, chunk) {
        s.data.buf = Buffer.concat([s.data.buf, chunk]);
        let nl: number;
        while ((nl = s.data.buf.indexOf(0x0a)) >= 0) {
          const req = JSON.parse(s.data.buf.subarray(0, nl).toString("utf8"));
          s.data.buf = s.data.buf.subarray(nl + 1);
          got.push(req);
          s.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...answer(req) }) + "\n");
        }
      },
    },
  }));
  return { path, got, screens };
}

// Ghostty's herdr, in memory: one Claude agent at w1:p1, or not running at all.
function fakeHerdr(state: { status: string; down?: boolean }): HerdrCall {
  const agent = () => ({ pane_id: "w1:p1", agent: "claude", agent_status: state.status, name: "fixer", cwd: "/srv/allowed/app", foreground_cwd: "/srv/allowed/app" });
  return async (method, params) => {
    if (state.down) throw new GatewayError("herdr_unavailable", "connect ENOENT", { unsent: true });
    switch (method) {
      case "agent.list":
        return { agents: [agent()] };
      case "pane.list":
        return { panes: [agent()] };
      case "agent.get":
        if (params.target !== "w1:p1" && params.target !== "fixer") throw new GatewayError("agent_not_found", `agent target ${params.target} not found`);
        return { agent: agent() };
      case "agent.read":
        return { read: { text: "" } };
      default:
        return {};
    }
  };
}

function gateway(herdr: HerdrCall, extra: Record<string, unknown> = {}) {
  const state = tmp();
  return { state, gw: new Gateway(loadConfig({ allowedRoots: ["/srv/allowed"], stateDir: state, cursorTranscriptRoots: [state], codexSessionRoots: [state], opencodeDb: null, piSessionRoots: [state], ...extra }), herdr) };
}

describe("the native app's terminals as Herdr panes", () => {
  test("its agents join Herdr's; other machines' terminals, finished ones, a shell under a stale status and an attached herdr pane do not", async () => {
    const core = fakeCore([
      claude(),
      // Claude exited and left its last report: the shell in the foreground decides.
      { address: "t12", state: "live", pid: 4300, cwd: "/srv/allowed", foreground: { argv: ["/bin/zsh", "-l"], cwd: "/srv/allowed/app", name: "zsh", pid: 4300 }, labels: {}, status: { app: "claude-code", state: "idle" }, turn: 1 },
      // A Ghostty herdr pane shown in the app through `herdr terminal attach`: that herdr reports its agent.
      { ...claude(), address: "t13", foreground: { argv: ["/opt/homebrew/bin/herdr", "terminal", "attach", "term_65f5f05f968d7e9"], cwd: "/srv/allowed/app", name: "herdr", pid: 4400 } },
      // The Mac's core lists the machines it dials too: their gateways report those.
      { ...claude(), address: "ovh/t1" },
      { ...claude(), address: "t9", state: "finished" },
    ]);
    const { gw } = gateway(bothHerdrs(fakeHerdr({ status: "idle" }), coreHerdr(hcClient(core.path))));
    const agents = ((await gw.handle("list_agents", {})) as any).agents;
    expect(agents.map((a: any) => a.pane_id)).toEqual(["w1:p1", "hc:t11"]);
    expect(agents[1]).toMatchObject({ agent: "claude", status: "working", cwd: "/srv/allowed/app", label: "app / fix", title: "Fix the login", workspace_id: "hc:sp1" });
    const panes = ((await gw.handle("list_panes", {})) as any).panes;
    expect(panes.map((p: any) => [p.pane_id, p.agent])).toEqual([["w1:p1", "claude"], ["hc:t11", "claude"], ["hc:t12", null], ["hc:t13", null]]);
    // A target is routed by its ID: an hc ID never reaches Herdr.
    expect(((await gw.handle("get_agent", { target: "hc:t11" })) as any).pane_id).toBe("hc:t11");
    await expect(gw.handle("get_agent", { target: "hc:t12" })).rejects.toMatchObject({ code: "agent_not_found" });
  });

  test("a Herdr that does not answer leaves its watched agents watched, not gone", async () => {
    const herdrState = { status: "idle", down: false };
    const core = fakeCore([claude()]);
    let coreUp = false;
    const client = hcClient(core.path);
    const flaky = { ...client, call: (m: string, p: Record<string, unknown>, t?: number) => (coreUp ? client.call(m, p, t) : Promise.reject(new GatewayError("herdr_unavailable", "connect ENOENT", { absent: true }))) };
    const { gw, state } = gateway(bothHerdrs(fakeHerdr(herdrState), coreHerdr(flaky)));
    const since = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(join(state, "watch.json"), JSON.stringify({
      "w1:p1": { name: "fixer", cwd: "/srv/allowed/app", since, last_status: "working" },
      "hc:t11": { name: null, cwd: "/srv/allowed/app", since, last_status: "working", kind: "claude" },
    }));
    // hc down: Herdr's agent finished, and hc's is not reported at all.
    const first: any = await gw.handle("watch_poll", {});
    expect(first.messages).toEqual(["fixer finished in app"]);
    expect(Object.keys(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")))).toEqual(["hc:t11"]);
    // Herdr down, hc back: hc's agent is still working, and nothing is said of it.
    herdrState.down = true;
    coreUp = true;
    expect(((await gw.handle("watch_poll", {})) as any).messages).toEqual([]);
    // Both down: the pass fails, as with Herdr alone.
    coreUp = false;
    await expect(gw.handle("watch_poll", {})).rejects.toMatchObject({ code: "herdr_unavailable" });
  });

  test("steering pastes the text once, with its Enter: no second Enter that could answer a menu", async () => {
    const core = fakeCore([claude()], { t11: screen("claude-steer") });
    const { gw } = gateway(bothHerdrs(fakeHerdr({ status: "idle" }), coreHerdr(hcClient(core.path))));
    expect(await gw.handle("steer_agent", { target: "hc:t11", text: "Also check the Cursor path" })).toMatchObject({ steered: true });
    const typed = core.got.filter((r) => r.method === "terminal.send" || r.method === "terminal.keys");
    expect(typed.map((r) => [r.method, r.params])).toEqual([["terminal.send", { terminal: "t11", text: "Also check the Cursor path", force: true }]]);
  });

  test("a menu: a prompt is refused, and the answer goes as the option's key", async () => {
    const t = { ...claude(), status: { app: "claude-code", state: "blocked", kind: "permission" } };
    const core = fakeCore([t], { t11: screen("claude-perm") });
    const { gw } = gateway(bothHerdrs(fakeHerdr({ status: "idle" }), coreHerdr(hcClient(core.path))));
    expect(await gw.handle("get_agent", { target: "hc:t11" })).toMatchObject({ status: "blocked", attention: "dialog" });
    await expect(gw.handle("prompt_agent", { target: "hc:t11", text: "go on" })).rejects.toMatchObject({ code: "agent_blocked" });
    expect(await gw.handle("answer_agent", { target: "hc:t11", option: 1 })).toMatchObject({ answered: { options: [1], labels: ["Yes"] } });
    expect(core.got.filter((r) => r.method === "terminal.keys").map((r) => r.params.keys)).toEqual([["1"]]);
  });
});

describe("the session hc doesn't know", () => {
  test("the hook's session belongs to the process that said hello, not to a later one in the terminal", () => {
    const said = () => ({ session: "6f1c2e0a-1b2c-4d3e-8f90-123456789abc", kind: "claude", pid: 4242 });
    expect(hcRecord(claude(), said).agent_session).toMatchObject({ kind: "id", value: said().session });
    const restarted = { ...claude(), foreground: { ...claude().foreground, pid: 5555 } };
    expect(hcRecord(restarted, said).agent_session).toBeUndefined();
  });
});

describe("a machine without Ghostty's herdr: the native app does its part", () => {
  const down = () => fakeHerdr({ status: "idle", down: true });
  const run = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };

  test("exec runs through the app's core in the owner's login shell, and bridge_status says so", async () => {
    const root = realpathSync(tmp());
    const core = fakeCore([]);
    const { gw } = gateway(bothHerdrs(down(), coreHerdr(hcClient(core.path))), { allowedRoots: [root], allowExec: true, execInPane: true, shell: "/bin/zsh" });
    expect(await gw.handle("exec", { command: "gh auth status", stdin: "x" })).toMatchObject({ via: "hc", exit_code: 0, stdout: "hi\n", timed_out: false });
    expect(core.got.find((r) => r.method === "machine.exec").params).toEqual({ argv: ["/bin/zsh", "-l", "-i", "-c", "gh auth status"], cwd: root, input: Buffer.from("x").toString("base64"), timeout: 60 });
    expect(await gw.handle("bridge_status", {})).toMatchObject({ herdr_running: false, runs_on: { exec: "hc", agents: "hc", worktrees: "git" } });
  });

  test("a Ghostty herdr that timed out is not redone in the app: no second workspace", async () => {
    const core = fakeCore([]);
    const slow: HerdrCall = async (method) => {
      throw new GatewayError("herdr_timeout", `herdr ${method} timed out after 20000ms`);
    };
    const { gw } = gateway(bothHerdrs(slow, coreHerdr(hcClient(core.path))));
    await expect(gw.handle("create_workspace", { cwd: "/srv/allowed/app" })).rejects.toMatchObject({ code: "herdr_timeout" });
    expect(core.got.some((r) => r.method === "terminal.run")).toBe(false);
  });

  test("workspaces and tabs come from the app's layout, and the list says Ghostty's herdr did not answer", async () => {
    const t = { ...claude(), labels: { "herdr.space": "sp1", where: "app / fix" } };
    const doc = { spaces: [{ id: "sp1", name: "app", folder: "/srv/allowed/app", tabs: [{ id: "tb1", name: "fix", root: { type: "row", children: [{ type: "block", content: { terminal: "t11" } }] } }] }] };
    const core = fakeCore([t], {}, { doc });
    const { gw } = gateway(bothHerdrs(down(), coreHerdr(hcClient(core.path))));
    const res: any = await gw.handle("list_workspaces", {});
    expect(res.workspaces).toMatchObject([{ workspace_id: "hc:sp1", label: "app", tabs: [{ tab_id: "hc:tb1", label: "fix", panes: [{ pane_id: "hc:t11" }] }] }]);
    expect(res.unavailable).toEqual(["herdr"]);
    expect((await gw.handle("overview", {}) as any).unavailable).toEqual(["herdr"]);
  });

  test(`"herdr": false: lists don't call Ghostty's herdr missing, exec still runs in the app, and its old watches close`, async () => {
    const root = realpathSync(tmp());
    const core = fakeCore([claude()]);
    const { gw, state } = gateway(bothHerdrs(offHerdr, coreHerdr(hcClient(core.path))), { allowedRoots: [root, "/srv/allowed"], allowExec: true, execInPane: true, shell: "/bin/zsh" });
    expect(loadConfig({ herdr: false, allowedRoots: [root] } as any).herdrOff).toBe(true);
    const list: any = await gw.handle("list_agents", {});
    expect(list.agents.map((a: any) => a.pane_id)).toEqual(["hc:t11"]);
    expect(list.unavailable).toBeUndefined();
    expect(list.unavailable_note).toBeUndefined();
    expect(await gw.handle("bridge_status", {})).toMatchObject({ herdr_running: false, herdr_off: true, runs_on: { exec: "hc", agents: "hc" } });
    expect(await gw.handle("exec", { command: "true" })).toMatchObject({ via: "hc", exit_code: 0 });
    const since = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(join(state, "watch.json"), JSON.stringify({ "w1:p1": { name: "fixer", cwd: "/srv/allowed/app", since, last_status: "working" } }));
    await gw.handle("watch_poll", {});
    expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8"))).toEqual({});
  });

  test("worktrees are listed and made with git, the new one in a space of the app", async () => {
    const root = realpathSync(tmp());
    const repo = join(root, "app");
    mkdirSync(repo);
    run(repo, "init", "-q", "-b", "main");
    run(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const core = fakeCore([]);
    const cfg = loadConfig({ allowedRoots: [root], stateDir: tmp() });
    const worktrees = { list: (cwd: string) => listWorktrees(cfg, cwd), add: (cwd: string, branch: string, path: string) => addWorktree(cfg, cwd, branch, path) };
    const { gw } = gateway(bothHerdrs(down(), coreHerdr(hcClient(core.path)), { worktrees }), { allowedRoots: [root], repos: { app: { path: repo } } });
    const made: any = await gw.handle("create_worktree", { repo: "app", branch: "feat" });
    expect(made.worktree).toMatchObject({ branch: "feat", is_linked_worktree: true });
    expect(made.root_pane).toMatchObject({ cwd: made.worktree.path, workspace_id: expect.stringMatching(/^hc:sp[0-9a-f]{32}$/) });
    const listed: any = await gw.handle("list_worktrees", { repo: "app" });
    expect(listed.source.repo_root).toBe(repo);
    expect(listed.worktrees.map((w: any) => [w.branch, w.is_linked_worktree])).toEqual([["main", false], ["feat", true]]);
  });

  test("spawn_agent starts the agent in a new space of the app, typed into its shell, then prompts and closes it", async () => {
    const root = realpathSync(tmp());
    mkdirSync(join(root, "app"));
    const core = fakeCore([]);
    const { gw } = gateway(bothHerdrs(down(), coreHerdr(hcClient(core.path))), { allowedRoots: [root], repos: { app: { path: join(root, "app") } }, agentKinds: ["claude"] });
    const res: any = await gw.handle("spawn_agent", { kind: "claude", name: "fixer", repo: "app", prompt: "Reply PONG", watch: false });
    expect(res).toMatchObject({ name: "fixer", status: "idle", pane: { pane_id: "hc:t20" } });
    const started = core.got.find((r) => r.method === "terminal.run").params;
    expect(started).toMatchObject({ cwd: join(root, "app"), labels: { "herdr.space": expect.stringMatching(/^sp[0-9a-f]{32}$/) }, no_parent: true });
    expect(started.argv).toBeUndefined();
    const sends = core.got.filter((r) => r.method === "terminal.send").map((r) => r.params.text);
    expect(sends[0]).toBe("claude");
    expect(sends[1]).toContain("Reply PONG");
    // The name WorkDone gave it, though hc can't rename a terminal.
    expect(((await gw.handle("get_agent", { target: "fixer" })) as any).pane_id).toBe("hc:t20");
    expect(await gw.handle("close", { kind: "pane", id: "hc:t20", confirm: true })).toMatchObject({ outcome: "closed" });
  });
});
