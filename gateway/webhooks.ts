// Webhooks this machine calls for ChatGPT (send_webhook), such as a Cursor automation's
// trigger. They live in gateway.json "webhooks" and need allowWebhookSend. The gateway is one
// process per ssh call, so a webhook added or removed there is live on the next call.
// The POST goes out from this machine because herdr-mcp's egress is pinned to fixed
// addresses, and targets behind short-TTL DNS can't be pinned.
//
// "webhooks": { "cursorbot": { "description": "...", "url": "https://...",
//                              "authorizationFile": "~/.config/herdr-chatgpt/webhooks/cursorbot.token" } }
//
// The URL and the token file are the credentials: the file holds the bearer token alone,
// mode 600, and neither is ever returned.

import { readFileSync } from "node:fs";
import { GatewayError, expandHome, type GatewayConfig } from "./config.ts";
import { str, type Op, type Params } from "./params.ts";

export interface WebhookTarget { description: string; url: string; authorizationFile: string | null }

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MAX_BODY = 64 * 1024;
const MAX_RESPONSE = 4000;
const TIMEOUT_MS = 10_000;

export function parseWebhooks(raw: unknown): Record<string, WebhookTarget> {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("webhooks must be an object keyed by name");
  const out: Record<string, WebhookTarget> = {};
  for (const [name, w] of Object.entries(raw as Record<string, any>)) {
    if (!NAME.test(name)) throw new Error(`webhook name ${name} must be lowercase letters, digits, - or _`);
    if (typeof w?.description !== "string" || !w.description.trim() || w.description.length > 500) throw new Error(`webhooks.${name}.description must be 1 to 500 characters`);
    let url: URL;
    try { url = new URL(w.url); } catch { throw new Error(`webhooks.${name}.url must be an https URL`); }
    if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error(`webhooks.${name}.url must be an https URL without credentials or fragment`);
    const file = w.authorizationFile ?? null;
    if (file !== null && (typeof file !== "string" || !(file.startsWith("/") || file.startsWith("~/")))) throw new Error(`webhooks.${name}.authorizationFile must be an absolute or ~/ path`);
    out[name] = { description: w.description.trim(), url: url.href, authorizationFile: file === null ? null : expandHome(file) };
  }
  return out;
}

export function webhookOps(cfg: GatewayConfig, send: typeof fetch = fetch): Record<string, Op> {
  return {
    send_webhook: async (params: Params) => {
      if (!cfg.allowWebhookSend) throw new GatewayError("capability_disabled", "sending webhooks is disabled in the gateway config");
      const name = str(params, "target");
      const target = Object.hasOwn(cfg.webhooks, name) ? cfg.webhooks[name] : undefined;
      if (!target) throw new GatewayError("unknown_target", `no webhook ${name.slice(0, 64)} on this machine; configured: ${Object.keys(cfg.webhooks).join(", ") || "none"}`);
      const payload = params.payload ?? {};
      if (typeof payload !== "object" || Array.isArray(payload) || payload === null) throw new GatewayError("invalid_params", "payload must be a JSON object");
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body) > MAX_BODY) throw new GatewayError("invalid_params", `payload is over ${MAX_BODY} bytes`);
      const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
      if (target.authorizationFile) {
        let token: string;
        try { token = readFileSync(target.authorizationFile, "utf8").trim(); } catch { token = ""; }
        if (!token || /\s/.test(token)) throw new GatewayError("webhook_misconfigured", `the token file for ${name} is missing, empty or holds more than a token`);
        headers.authorization = `Bearer ${token}`;
      }
      let res: Response;
      try {
        res = await send(target.url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (e) {
        const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
        throw new GatewayError(timeout ? "webhook_timeout" : "webhook_unreachable", timeout ? `${name} did not answer in ${TIMEOUT_MS / 1000} s` : `${name} could not be reached`);
      }
      // A redirect would send the token somewhere the owner never configured.
      if (res.status >= 300 && res.status < 400) throw new GatewayError("webhook_redirect", `${name} answered with a redirect (${res.status}); not followed`);
      const text = await res.text().catch(() => "");
      let response: unknown = text.slice(0, MAX_RESPONSE);
      try { if (text.length <= MAX_RESPONSE) response = JSON.parse(text); } catch {}
      return { target: name, status: res.status, delivered: res.ok, response, ...(text.length > MAX_RESPONSE ? { response_truncated: true } : {}) };
    },
  };
}
