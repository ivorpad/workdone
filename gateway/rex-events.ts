// Rex's event stream as the watcher's events. `rex events --all --json` streams every
// session's block events; a status report becomes pane.agent_status_changed, an exit
// pane.exited, a closed block pane.closed and a new foreground program pane.agent_detected.

import { GatewayError, type RexCall } from "./config.ts";
import { isRexId } from "./rex-records.ts";

export interface Subscription {
  // The next event, or null when none arrives within timeoutMs. Rejects once the stream
  // is gone (Rex restarting) and no event is left.
  next(timeoutMs: number): Promise<any | null>;
  close(): void;
}

export type Subscribe = (subscriptions: Array<Record<string, unknown>>, ackTimeoutMs?: number) => Promise<Subscription>;

// A RexCall without subscribe (a test fake) cannot wait for events, and callers poll instead.
export function subscriberOf(rex: RexCall): Subscribe | undefined {
  const s = (rex as RexCall & { subscribe?: Subscribe }).subscribe;
  return typeof s === "function" ? s : undefined;
}

export const translate = (e: any): any | null => {
  const inner = e?.payload?.event;
  if (e?.type !== "session_event" || !inner) return null;
  if (inner.type === "block_closed") return { event: "pane.closed", data: { pane_id: inner.payload?.block_id } };
  if (inner.type !== "block_event") return null;
  const b = inner.payload;
  const pane_id = b?.block_id;
  switch (b?.name) {
    case "program_status_changed":
    case "program_status_removed":
      return { event: "pane.agent_status_changed", data: { pane_id } };
    case "child_exited":
      return { event: "pane.exited", data: { pane_id } };
    case "process_changed":
      return { event: "pane.agent_detected", data: { pane_id } };
    default:
      return null;
  }
};
export const rexSubscribe = (rexBin: string): Subscribe => async (subscriptions) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("REX_")) env[k] = v;
  const named = new Set(subscriptions.filter((s) => s.type === "pane.agent_status_changed" && isRexId(s.pane_id)).map((s) => s.pane_id as string));
  const types = new Set(subscriptions.map((s) => s.type as string));
  const wanted = (e: any) => types.has(e.event) && (e.event !== "pane.agent_status_changed" || !named.size || named.has(e.data.pane_id));
  const proc = Bun.spawn([rexBin, "--autostart=false", "events", "--all", "--json"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env });
  const queue: any[] = [];
  let ended = false;
  let waiter: (() => void) | null = null;
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  void (async () => {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let e: any;
          try {
            e = translate(JSON.parse(line));
          } catch {
            continue;
          }
          if (e && wanted(e)) {
            queue.push(e);
            wake();
          }
        }
      }
    } catch {}
    ended = true;
    wake();
  })();
  return {
    next(timeoutMs) {
      if (queue.length) return Promise.resolve(queue.shift());
      if (ended) return Promise.reject(new GatewayError("rex_closed", "Rex's event stream ended"));
      return new Promise((res, rej) => {
        const t = setTimeout(() => {
          waiter = null;
          res(null);
        }, Math.max(0, timeoutMs));
        waiter = () => {
          clearTimeout(t);
          if (queue.length) res(queue.shift());
          else if (ended) rej(new GatewayError("rex_closed", "Rex's event stream ended"));
          else res(null);
        };
      });
    },
    close() {
      ended = true;
      proc.kill();
    },
  };
};
