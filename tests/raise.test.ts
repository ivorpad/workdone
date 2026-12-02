import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../gateway/config.ts";
import { Gateway } from "../gateway/gateway.ts";

describe("the app focus raises", () => {
  test("terminalApp in the config is validated", () => {
    expect(loadConfig({ allowedRoots: ["/srv/a"], terminalApp: "Ghostty" }).terminalApp).toBe("Ghostty");
    expect(loadConfig({ allowedRoots: ["/srv/a"], terminalApp: "/Applications/Ghostty.app" }).terminalApp).toBe("/Applications/Ghostty.app");
    expect(loadConfig({ allowedRoots: ["/srv/a"] }).terminalApp).toBeNull();
    expect(() => loadConfig({ allowedRoots: ["/srv/a"], terminalApp: "x; rm -rf /" })).toThrow(/terminalApp/);
  });
});

describe("focus raises the terminal", () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "raise-"));
    const agents = [{ pane_id: "w1:p1", agent: "claude", agent_status: "idle", cwd: root, foreground_cwd: root }];
    const sent: Array<[string, any]> = [];
    const rex = async (method: string, params: any) => { sent.push([method, params]); return method === "agent.get" ? { agent: agents[0] } : method === "agent.list" ? { agents } : {}; };
    const gw = new Gateway(loadConfig({ allowedRoots: [root], stateDir: join(root, "s"), terminalApp: "Ghostty" }), rex);
    const raised: unknown[] = [];
    gw.raiser = async (cfg) => { raised.push(cfg.terminalApp); return { raised: true, app: String(cfg.terminalApp) }; };
    return { gw, sent, raised };
  }
  test("focus switches the pane in Rex and raises the app, reporting both", async () => {
    const { gw, sent, raised } = setup();
    const res: any = await gw.handle("focus", { kind: "agent", id: "w1:p1" });
    expect(sent.some(([m]) => m === "agent.focus")).toBe(true);
    expect(raised).toEqual(["Ghostty"]);
    expect(res).toEqual({ focused: "agent", id: "w1:p1", terminal: { raised: true, app: "Ghostty" } });
  });
  test("raise: false only switches the pane", async () => {
    const { gw, raised } = setup();
    const res: any = await gw.handle("focus", { kind: "agent", id: "w1:p1", raise: false });
    expect(raised).toEqual([]);
    expect(res.terminal).toBeUndefined();
  });
  test("a raise that throws still leaves the pane focused and says why", async () => {
    const { gw, sent } = setup();
    gw.raiser = async () => { throw new Error("no display"); };
    const res: any = await gw.handle("focus", { kind: "agent", id: "w1:p1" });
    expect(sent.some(([m]) => m === "agent.focus")).toBe(true);
    expect(res.terminal).toEqual({ raised: false, reason: "no display" });
  });
});
