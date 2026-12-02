// The Rex app on this machine: a focus has it show the session. A client is another program
// connected to the Rex server; client.list puts what an app says about itself (kind, and a
// Mac's name as label) under info.

import { hostname } from "node:os";
import type { RexRun } from "./rex-cli.ts";

// The Mac's name as the Rex app labels its client ("MacBook Pro"); the host name elsewhere.
export function machineName(): string {
  if (process.platform === "darwin") {
    const r = Bun.spawnSync(["/usr/sbin/scutil", "--get", "ComputerName"], { stdout: "pipe", stderr: "ignore" });
    const n = r.stdout.toString().trim();
    if (n) return n;
  }
  return hostname();
}

// The app clients named like this machine, else the only app client, show the session. A
// client with Remote Control off refuses; the focus inside Rex has happened either way.
export async function showSession(run: RexRun, sessionId: string, windowId: string | undefined, me: string) {
  const clients: any[] = await run(["api", "call", "client.list", "{}"]).then((o) => JSON.parse(o)?.clients ?? [], () => []);
  const apps = clients.filter((c) => c.info?.kind === "app");
  const mine = apps.filter((c) => c.info?.label === me);
  const targets = mine.length ? mine : apps.length === 1 ? apps : [];
  if (!targets.length) return { shown: false, reason: "no Rex app client of this machine is connected" };
  const errors: string[] = [];
  for (const c of targets) {
    await run(["-C", c.client_id, "do", "session.select", `session_id=${sessionId}`, ...(windowId ? [`window_id=${windowId}`] : [])]).catch((err) => errors.push(String((err as Error).message).slice(0, 200)));
  }
  return errors.length ? { shown: false, reason: errors[0] } : { shown: true, clients: targets.map((c) => c.info?.label ?? c.client_id) };
}
