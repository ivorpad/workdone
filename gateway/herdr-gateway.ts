// Herdr ChatGPT gateway. Runs on the Mac as the forced command of the bridge SSH key.
//
// Protocol: newline-delimited JSON on stdin, one response line per request on stdout.
//   request:  {"id": "...", "op": "list_agents", "params": {...}}
//   response: {"id": "...", "ok": true, "result": ...}
//             {"id": "...", "ok": false, "error": {"code": "...", "message": "..."}}
//
// Every operation is a named, typed Herdr socket API call. Nothing here builds a
// shell command line; raw pane execution is a separate capability, off by default.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GatewayError, loadConfig, type GatewayConfig } from "./config.ts";
import { Gateway } from "./gateway.ts";
import { gatewayHerdr } from "./both-herdrs.ts";
import { StateStore } from "./state.ts";

// Fields worth keeping in the audit log. Commands are kept in full-ish: with exec
// on, the log is the record of what ran.
const AUDIT_FIELDS = ["target", "pane_id", "repo", "task", "kind", "id", "name", "path", "from", "to", "cwd", "workspace_id", "tab_id", "branch", "origin_chat", "origin", "work_id", "outcome"];

// Read-only ops the console calls every few seconds (read_agent also serves ChatGPT, but
// a read changes nothing worth a line).
export const CONSOLE_READS = new Set(["console_snapshot", "inbox_list", "lease_list", "claims", "audit_tail", "read_agent"]);

export function auditDetail(params: Record<string, any>) {
  const d: Record<string, unknown> = {};
  for (const k of AUDIT_FIELDS) if (typeof params[k] === "string") d[k] = params[k].slice(0, 300);
  if (typeof params.command === "string") d.command = params.command.slice(0, 2000);
  // The lease lets its holder drive a chat's agents: only its tail, enough to match a chat.
  if (typeof params.lease === "string") d.lease = "…" + params.lease.slice(-4);
  for (const k of ["text", "prompt"]) if (typeof params[k] === "string") d[k] = params[k].slice(0, 300);
  // The menu option answer_agent picked.
  for (const k of ["option", "options"]) if (params[k] !== undefined) d[k] = params[k];
  // A gated call that went ahead: the owner's yes, in chat or by the approval card.
  if (params.confirm === true) d.confirm = true;
  // A lease takeover: the console's feed flags it, since it moves an agent between controllers.
  if (params.take_over === true) d.take_over = true;
  if (typeof params.expected_dialog_id === "string" && /^[a-f0-9]{64}$/.test(params.expected_dialog_id)) d.expected_dialog_id = params.expected_dialog_id;
  if (["ask", "permissions", "all_permissions", "default"].includes(params.mode)) d.mode = params.mode;
  if (typeof params.ttl_seconds === "number") d.ttl_seconds = params.ttl_seconds;
  // close: what the caller said it meant, and an owner's go-ahead to stop a working agent.
  if (Array.isArray(params.expect)) d.expect = params.expect.slice(0, 10).map((e: any) => ({ pane_id: String(e?.pane_id ?? "").slice(0, 64), ...(e?.agent !== undefined ? { agent: e.agent } : {}), ...(e?.name !== undefined ? { name: e.name } : {}) }));
  if (params.even_if_working === true) d.even_if_working = true;
  return d;
}

// A successful request can be a no-op when the notifier already answered. Keep
// menu identities and the observed outcome without copying reply or menu text.
export function auditOutcome(op: string, result: any): Record<string, unknown> {
  // What a close actually took, as Herdr confirmed it: the record a mistaken close is traced by.
  if (op === "close" && typeof result?.outcome === "string") {
    return { outcome: { result: result.outcome, panes: (Array.isArray(result.panes) ? result.panes : []).slice(0, 20).map((p: any) => ({ pane_id: p?.pane_id ?? null, agent: p?.agent ?? null, name: p?.name ?? null })) } };
  }
  if (op !== "answer_agent") return {};
  const outcome: Record<string, unknown> = { answered: Boolean(result?.answered) };
  if (typeof result?.status === "string") outcome.status = result.status;
  if (typeof result?.answered?.dialog_id === "string" && /^[a-f0-9]{64}$/.test(result.answered.dialog_id)) outcome.dialog_id = result.answered.dialog_id;
  if (typeof result?.dialog?.dialog_id === "string" && /^[a-f0-9]{64}$/.test(result.dialog.dialog_id)) outcome.next_dialog_id = result.dialog.dialog_id;
  if (typeof result?.dialog?.kind === "string") outcome.next_kind = result.dialog.kind;
  return { outcome };
}

// The details an error carries over the wire, each checked: a menu's identity and text for a
// held answer, and for close the panes it would take or took (pane IDs and identity strings,
// so the approval card can bind its click to them) and those still open. Nothing else leaves.
export function wireDetails(details: unknown): Record<string, unknown> | undefined {
  const d = details as Record<string, unknown> | undefined;
  if (!d || typeof d !== "object") return undefined;
  const out: Record<string, unknown> = {};
  if (typeof d.dialog_id === "string" && /^[a-f0-9]{64}$/.test(d.dialog_id)) {
    out.dialog_id = d.dialog_id;
    if (typeof d.menu === "string") out.menu = d.menu;
  }
  const ids = (v: unknown) => Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === "string" && x.length <= 64);
  for (const k of ["panes", "still_open"]) if (ids(d[k])) out[k] = d[k];
  const keys = ["pane_id", "terminal_id", "agent", "name", "session"];
  if (Array.isArray(d.targets) && d.targets.length <= 50 && d.targets.every((t) => !!t && typeof t === "object" && typeof t.pane_id === "string")) {
    out.targets = d.targets.map((t: any) => Object.fromEntries(keys.map((k) => [k, typeof t[k] === "string" ? t[k].slice(0, 200) : null])));
  }
  return Object.keys(out).length ? out : undefined;
}

function audit(cfg: GatewayConfig | undefined, entry: Record<string, unknown>) {
  if (cfg) new StateStore(cfg.stateDir).audit(entry);
}

function respond(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main() {
  const configPath = process.env.HERDR_GATEWAY_CONFIG ?? resolve(process.env.HOME ?? "/", ".config/herdr-chatgpt/gateway.json");
  let cfg: GatewayConfig;
  try {
    cfg = loadConfig(JSON.parse(readFileSync(configPath, "utf8")));
  } catch (err) {
    respond({ id: null, ok: false, error: { code: "config_error", message: (err as Error).message } });
    process.exit(78);
  }
  if (process.env.SSH_ORIGINAL_COMMAND) {
    audit(cfg, { op: "ssh_command_ignored", ok: true, command: process.env.SSH_ORIGINAL_COMMAND.slice(0, 200) });
  }
  // Ghostty's herdr and the native Herdr app's core, as one Herdr (herdr-core.ts).
  const gateway = new Gateway(cfg, gatewayHerdr(cfg));
  // Room for a write_file of maxFileBytes after JSON escaping.
  const maxLine = Math.max(256 * 1024, cfg.maxFileBytes * 2 + 64 * 1024);

  let handled = 0;
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    if (buf.length > maxLine && !buf.includes("\n")) {
      respond({ id: null, ok: false, error: { code: "request_too_large", message: "request line too large" } });
      process.exit(65);
    }
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        handled++;
        await handleLine(gateway, cfg, line);
      }
    }
  }
  if (buf.trim()) {
    handled++;
    await handleLine(gateway, cfg, buf.trim());
  }
  if (handled === 0) {
    respond({ id: null, ok: false, error: { code: "empty_input", message: "expected one JSON request per line on stdin" } });
    process.exit(65);
  }
}

async function handleLine(gateway: Gateway, cfg: GatewayConfig, line: string) {
  let req: any;
  try {
    req = JSON.parse(line);
  } catch {
    audit(cfg, { op: null, ok: false, code: "invalid_json" });
    return respond({ id: null, ok: false, error: { code: "invalid_json", message: "request is not valid JSON" } });
  }
  const id = typeof req?.id === "string" || typeof req?.id === "number" ? req.id : null;
  const op = req?.op;
  const params = req?.params && typeof req.params === "object" && !Array.isArray(req.params) ? req.params : {};
  const started = Date.now();
  try {
    if (typeof op !== "string") throw new GatewayError("invalid_request", "op must be a string");
    const result: any = await gateway.request(op, params);
    // The notifier polls every few seconds; only polls that found something are worth a line.
    // The console's own reads would fill the log (and the window audit_tail reads) while a page is open.
    if (CONSOLE_READS.has(op)) { /* not audited */ }
    else if (op !== "watch_poll" || result?.messages?.length) audit(cfg, { id, op, ok: true, args: auditDetail(params), ...auditOutcome(op, result), ms: Date.now() - started });
    respond({ id, ok: true, result });
  } catch (err) {
    const e = err instanceof GatewayError ? err : new GatewayError("internal_error", (err as Error).message ?? String(err));
    const details = e.details as { dialog_id?: unknown; menu?: unknown } | undefined;
    audit(cfg, { id, op: typeof op === "string" ? op.slice(0, 64) : null, ok: false, code: e.code, args: auditDetail(params), ...(typeof details?.dialog_id === "string" && /^[a-f0-9]{64}$/.test(details.dialog_id) ? { dialog_id: details.dialog_id } : {}), ms: Date.now() - started });
    const wired = wireDetails(e.details);
    respond({ id, ok: false, error: { code: e.code, message: e.message, ...(wired ? { details: wired } : {}) } });
  }
}

if (import.meta.main) {
  await main();
}
