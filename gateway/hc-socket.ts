// Client for herdr-core (`hc`), the terminal runtime under the native Herdr app. It is a
// separate program from the herdr that runs in Ghostty, with its own socket and API:
// JSON-RPC 2.0, one message per line. Like herdr-socket.ts this opens one connection per
// call, and events.subscribe keeps a connection of its own.
//
// Probed on hc 0.1.17 (2026-11-03): no hello is needed; errors are
//   {"error":{"code":-32000,"message":"no terminal \"t99\"","data":{"kind":"not_found","hint":"..."}}}
// with kinds such as not_found, blocked, invalid_params; a subscription answers
// {"result":{"seq":530,"terminals":[...]}} and then sends
//   {"method":"event","params":{"type":"status","terminal":"t11","seq":531,"data":{"status":{...}}}}
//   {"method":"heartbeat","params":{"seq":531}}   (every 15 s)

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { GatewayError } from "./config.ts";
import type { Subscription } from "./herdr-events.ts";

export interface HcEvents {
  // The terminals as the subscription began.
  terminals: any[];
  // Each later notification ({method, params}) in order; null when none came in time.
  // Rejects once the connection is gone and nothing is left.
  sub: Subscription;
}

export interface HcClient {
  // The socket of this machine's default core, or null when none is running.
  socket(): string | null;
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  subscribe(params?: Record<string, unknown>, ackTimeoutMs?: number): Promise<HcEvents>;
}

// hc writes its socket's path as the first line of core.lock in its state folder: on
// the Mac ~/.local/state/herdr-core/default/default.sock, on OVH under $XDG_RUNTIME_DIR
// (/run/user/1000/herdr-core/default.sock), on the Synology in the state folder again.
// Only the default session: another HC_SESSION is a separate core WorkDone doesn't serve.
export function findHcSocket(env: Record<string, string | undefined> = process.env): string | null {
  const state = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  try {
    const first = readFileSync(join(state, "herdr-core", "default", "core.lock"), "utf8").split("\n")[0]?.trim();
    if (first && first.startsWith("/") && existsSync(first)) return first;
  } catch { /* no lock: look where hc puts it */ }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const candidates = [
    ...(env.XDG_RUNTIME_DIR ? [join(env.XDG_RUNTIME_DIR, "herdr-core", "default.sock")] : []),
    ...(process.platform === "linux" && uid !== null ? [`/run/user/${uid}/herdr-core/default.sock`] : []),
    join(state, "herdr-core", "default", "default.sock"),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

// A failure that says nothing ran here: no core, or nothing listening on its socket.
export const hcAbsent = (err: unknown) => err instanceof GatewayError && (err.details as { absent?: unknown } | undefined)?.absent === true;

function rpcError(method: string, e: any): GatewayError {
  const kind = typeof e?.data?.kind === "string" ? e.data.kind : null;
  const msg = typeof e?.message === "string" ? e.message : `hc ${method} failed`;
  return new GatewayError(kind ? `hc_${kind}` : "hc_error", msg, { kind, hint: typeof e?.data?.hint === "string" ? e.data.hint : null });
}

// configured: a socket path from the gateway config; undefined finds the default core's
// on every call (it may start after the gateway did); null turns hc off.
export function hcClient(configured?: string | null): HcClient {
  const socket = () => (configured === null ? null : configured ?? findHcSocket());
  let seq = 0;

  const call: HcClient["call"] = (method, params, timeoutMs = 20_000) =>
    new Promise((resolvePromise, reject) => {
      const path = socket();
      if (!path) return reject(new GatewayError("herdr_unavailable", "no herdr-core (native Herdr app) is running on this machine", { absent: true, unsent: true }));
      const id = ++seq;
      const request = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      let written = 0;
      const chunks: Buffer[] = [];
      let settled = false;
      let sock: { end(): void; write(d: Uint8Array): number } | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      // As in herdr-socket.ts: short of the JSON's last byte, hc can't have parsed it.
      const failure = (code: string, message: string, extra: Record<string, unknown> = {}) =>
        written < request.length - 1
          ? new GatewayError(code, `${message}; the request was not sent whole (${written} of ${request.length} bytes), so nothing was delivered`, { unsent: true, ...extra })
          : new GatewayError(code, message, extra);
      const flush = (s: { write(d: Uint8Array): number }) => {
        while (written < request.length) {
          const n = s.write(request.subarray(written));
          if (n <= 0) return;
          written += n;
        }
      };
      const timer = setTimeout(() => {
        finish(() => reject(failure("herdr_timeout", `hc ${method} timed out after ${timeoutMs}ms`)));
        sock?.end();
      }, timeoutMs);
      Bun.connect({
        unix: path,
        socket: {
          open(s) {
            sock = s;
            flush(s);
          },
          drain(s) {
            flush(s);
          },
          data(s, chunk) {
            chunks.push(chunk);
            if (!chunk.includes(0x0a)) return;
            const bytes = Buffer.concat(chunks);
            finish(() => {
              let msg: any;
              try {
                msg = JSON.parse(bytes.subarray(0, bytes.indexOf(0x0a)).toString("utf8"));
              } catch {
                return reject(new GatewayError("herdr_bad_response", "hc returned invalid JSON"));
              }
              if (msg.error) return reject(rpcError(method, msg.error));
              resolvePromise(msg.result);
            });
            s.end();
          },
          close() {
            finish(() => reject(failure("herdr_closed", `hc closed the connection without answering ${method}`)));
          },
          error(_s, err) {
            finish(() => reject(failure("herdr_unavailable", `hc: ${err.message}`)));
          },
        },
      }).catch((err: Error) => finish(() => reject(failure("herdr_unavailable", `hc: ${err.message}`, { absent: true }))));
    });

  const subscribe: HcClient["subscribe"] = (params = {}, ackTimeoutMs = 5000) =>
    new Promise((resolveAck, rejectAck) => {
      const path = socket();
      if (!path) return rejectAck(new GatewayError("herdr_unavailable", "no herdr-core (native Herdr app) is running on this machine", { absent: true }));
      const events: any[] = [];
      let pending: Buffer[] = [];
      let acked = false;
      let closed: GatewayError | null = null;
      let waiter: (() => void) | null = null;
      let sock: { end(): void; write(d: string): number } | undefined;
      const wake = () => {
        const w = waiter;
        waiter = null;
        w?.();
      };
      const fail = (err: GatewayError) => {
        if (closed) return;
        closed = err;
        clearTimeout(timer);
        if (!acked) rejectAck(err);
        wake();
      };
      const timer = setTimeout(() => {
        fail(new GatewayError("herdr_timeout", `hc events.subscribe was not answered within ${ackTimeoutMs}ms`));
        sock?.end();
      }, ackTimeoutMs);
      const sub: Subscription = {
        next(timeoutMs) {
          if (events.length) return Promise.resolve(events.shift());
          if (closed) return Promise.reject(closed);
          return new Promise((res, rej) => {
            const t = setTimeout(() => {
              waiter = null;
              res(null);
            }, Math.max(0, timeoutMs));
            waiter = () => {
              clearTimeout(t);
              if (events.length) res(events.shift());
              else rej(closed);
            };
          });
        },
        close() {
          fail(new GatewayError("herdr_closed", "subscription closed"));
          sock?.end();
        },
      };
      const line = (bytes: Buffer) => {
        let msg: any;
        try {
          msg = JSON.parse(bytes.toString("utf8"));
        } catch {
          return fail(new GatewayError("herdr_bad_response", "hc returned invalid JSON"));
        }
        if (!acked) {
          if (msg.error) return fail(rpcError("events.subscribe", msg.error));
          acked = true;
          clearTimeout(timer);
          return resolveAck({ terminals: Array.isArray(msg.result?.terminals) ? msg.result.terminals : [], sub });
        }
        if (typeof msg.method !== "string" || msg.method === "heartbeat") return;
        events.push({ method: msg.method, params: msg.params ?? {} });
        wake();
      };
      Bun.connect({
        unix: path,
        socket: {
          open(s) {
            sock = s;
            if (closed) return void s.end();
            s.write(JSON.stringify({ jsonrpc: "2.0", id: `sub:${++seq}`, method: "events.subscribe", params }) + "\n");
          },
          data(s, chunk) {
            pending.push(chunk);
            if (!chunk.includes(0x0a)) return;
            let bytes = Buffer.concat(pending);
            let nl: number;
            while ((nl = bytes.indexOf(0x0a)) >= 0 && !closed) {
              const one = bytes.subarray(0, nl);
              bytes = bytes.subarray(nl + 1);
              if (one.length) line(one);
            }
            pending = bytes.length ? [bytes] : [];
            if (closed) s.end();
          },
          close() {
            fail(new GatewayError("herdr_closed", "hc closed the event subscription"));
          },
          error(_s, err) {
            fail(new GatewayError("herdr_unavailable", `hc: ${err.message}`));
          },
        },
      }).catch((err: Error) => fail(new GatewayError("herdr_unavailable", `hc: ${err.message}`, { absent: true })));
    });

  return { socket, call, subscribe };
}
