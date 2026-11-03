import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWebhooks, webhookOps } from "../gateway/webhooks.ts";
import type { GatewayConfig } from "../gateway/config.ts";

const dir = mkdtempSync(join(tmpdir(), "webhooks-"));
const tokenFile = join(dir, "bot.token");
writeFileSync(tokenFile, "crsr_secret\n", { mode: 0o600 });
const webhooks = parseWebhooks({ bot: { description: "Starts the bot.", url: "https://api.example.com/automations/webhook/abc", authorizationFile: tokenFile } });

function ops(answer: (url: string, init: RequestInit) => Response | Promise<Response>, allow = true) {
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const send = (async (url: string, init: RequestInit) => { sent.push({ url, init }); return answer(url, init); }) as unknown as typeof fetch;
  return { sent, op: webhookOps({ webhooks, allowWebhookSend: allow } as GatewayConfig, send).send_webhook! };
}

describe("send_webhook", () => {
  test("posts the payload with the bearer token from the file and returns the answer, never the URL or token", async () => {
    const o = ops(() => Response.json({ id: "run_1" }, { status: 202 }));
    const res = await o.op({ target: "bot", payload: { message: "fix the build" } });
    expect(res).toEqual({ target: "bot", status: 202, delivered: true, response: { id: "run_1" } });
    expect(o.sent[0]!.url).toBe("https://api.example.com/automations/webhook/abc");
    expect((o.sent[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer crsr_secret");
    expect(o.sent[0]!.init.redirect).toBe("manual");
    expect(JSON.stringify(res)).not.toContain("crsr_");
  });
  test("a redirect is refused, not followed", async () => {
    const o = ops(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com" } }));
    await expect(o.op({ target: "bot" })).rejects.toMatchObject({ code: "webhook_redirect" });
  });
  test("off without the capability, and an unknown target names the configured ones", async () => {
    await expect(ops(() => new Response(), false).op({ target: "bot" })).rejects.toMatchObject({ code: "capability_disabled" });
    await expect(ops(() => new Response()).op({ target: "nope" })).rejects.toThrow("configured: bot");
  });
  test("refuses http URLs and arrays as payload", async () => {
    expect(() => parseWebhooks({ bot: { description: "x", url: "http://api.example.com/x" } })).toThrow("https");
    await expect(ops(() => new Response()).op({ target: "bot", payload: [1] })).rejects.toMatchObject({ code: "invalid_params" });
  });
});
