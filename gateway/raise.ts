// A focus picks the session in the Rex app (rex.ts); on macOS it also brings the app to the
// front, which is gateway.json's terminalApp, else Rex.

import type { GatewayConfig } from "./config.ts";

export interface Raised { raised: boolean; app?: string; reason?: string }

export async function raiseTerminal(cfg: Pick<GatewayConfig, "terminalApp">): Promise<Raised> {
  if (process.platform !== "darwin") return { raised: false, reason: "raising an app window is only done on macOS" };
  const app = cfg.terminalApp ?? "Rex";
  const proc = Bun.spawn(["/usr/bin/open", "-a", app], { stdout: "ignore", stderr: "ignore", env: { PATH: "/usr/bin:/bin" } });
  const code = await proc.exited;
  return code === 0 ? { raised: true, app } : { raised: false, app, reason: `open -a failed (${code})` };
}
