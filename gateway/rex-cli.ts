// The rex CLI as the gateway runs it: `rex --autostart=false`, so the gateway never
// starts a server of its own, and without the caller's REX_* variables, so a gateway run
// from inside a Rex pane is not confined to that pane's session.

import { existsSync } from "node:fs";
import { GatewayError, expandHome, type GatewayConfig } from "./config.ts";

// One rex CLI run: stdout, or a GatewayError. unsent marks a failure before Rex got the request.
export type RexRun = (args: string[], opts?: { input?: string; timeoutMs?: number }) => Promise<string>;

export function rexError(stderr: string, code: number | null): GatewayError {
  const msg = stderr.replace(/^Error:\s*/, "").trim().slice(-400) || `rex exited ${code}`;
  if (/no Rex server is running|could not connect|connection refused|no such file/i.test(msg)) return new GatewayError("rex_unavailable", msg, { unsent: true });
  if (/not found|not_found/i.test(msg)) return new GatewayError("rex_not_found", msg);
  if (/timed out|deadline/i.test(msg)) return new GatewayError("rex_timeout", msg);
  return new GatewayError("rex_error", msg);
}

// Rex installs itself in ~/.local/bin; an ssh forced command has a bare PATH.
export function findRex(cfg: Pick<GatewayConfig, "rexPath" | "extraPath">): string {
  if (cfg.rexPath) return cfg.rexPath;
  for (const dir of ["~/.local/bin", ...cfg.extraPath, "/opt/homebrew/bin", "/usr/local/bin"]) {
    const p = `${expandHome(dir)}/rex`;
    if (existsSync(p)) return p;
  }
  return "rex";
}

export function rexCli(bin: string): RexRun {
  return async (args, opts = {}) => {
    // A gateway run from inside a Rex pane would otherwise act in that pane's session only.
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("REX_")) env[k] = v;
    const timeoutMs = opts.timeoutMs ?? 20_000;
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([bin, "--autostart=false", "--color=never", `--timeout=${Math.ceil(timeoutMs / 1000)}s`, ...args], {
        stdin: opts.input !== undefined ? new Blob([opts.input]) : "ignore", stdout: "pipe", stderr: "pipe", env,
      });
    } catch (err) {
      throw new GatewayError("rex_unavailable", `rex could not be run (${bin}): ${(err as Error).message}`, { unsent: true });
    }
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      proc.kill();
    }, timeoutMs + 2000);
    const [out, err, code] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text(), proc.exited]);
    clearTimeout(timer);
    if (killed) throw new GatewayError("rex_timeout", `rex ${args.slice(0, 3).join(" ")} timed out after ${timeoutMs}ms`);
    if (code === 0) return out;
    throw rexError(err || out, code);
  };
}

// Several at once, at most `limit` running: a listing reads three facts per block.
export async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}


// A failure before Rex got the request: nothing was delivered, whatever the error code says.
export const unsent = (err: unknown) => err instanceof GatewayError && (err.details as { unsent?: unknown } | undefined)?.unsent === true;
