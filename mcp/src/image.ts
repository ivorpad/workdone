// show_image, screenshot and record_screen: an image both the model and the owner see. read_file already
// hands the model an image as MCP image content, but ChatGPT shows the owner nothing of it.
// These return the same content and render image.html, which draws the picture in the chat.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { registerCard } from "./confirm.ts";
import type { CallGateway } from "./gateway-client.ts";
import { SEE_IMAGE, type render as renderResult } from "./render.ts";

// Versioned: ChatGPT caches a card by URI, so a changed card needs a new one.
export const IMAGE_URI = "ui://workdone/image-2.html";
// Where the card finds the bytes: _meta reaches the card only. structuredContent goes to
// the model too, which already has the image block, so the base64 stays out of it.
export const IMAGE_META = "workdone/image";
const HTML = await Bun.file(new URL("./image.html", import.meta.url)).text();

export function registerImage(server: McpServer, machines: string[], defaultMachine: string, call: CallGateway, render: typeof renderResult) {
  registerCard(server, "image", [IMAGE_URI], { title: "Image", description: "Shows an image from a machine in the chat." }, HTML);

  const machine = z.string().optional();
  // The model gets the image content as from read_file; the card gets the bytes.
  async function shown(m: string, op: string, params: Record<string, unknown>) {
    if (!machines.includes(m)) return render({ ok: false, error: { code: "unknown_machine", message: `machine ${m} is not configured; machines: ${machines.join(", ")}` } });
    const res = await call(m, op, params);
    // A recording's clip goes to the card only: the model takes no video, and the base64
    // would flood its text.
    const r0 = res.ok ? (res.result as any) : null;
    const clip = r0?.video && typeof r0.video.data === "string" ? r0.video : null;
    const r = clip ? { ...r0, video: { path: clip.path, size: clip.size, mime: clip.mime, shown: "to the owner on the card; you get the frames image" } } : r0;
    const out = render(clip && res.ok ? { ...res, result: r } : res);
    if (!r || typeof r.image?.data !== "string") return out;
    return {
      ...out,
      structuredContent: { machine: m, path: r.path, size: r.size, mime: r.image.mime, ...(r.video ? { video: { path: r.video.path, size: r.video.size } } : {}), see: SEE_IMAGE },
      _meta: { [IMAGE_META]: { mime: r.image.mime, data: r.image.data, ...(clip ? { video: { mime: clip.mime, data: clip.data } } : {}) } },
    };
  }

  server.registerTool(
    "show_image",
    {
      title: "Show an image",
      description:
        "Show an image file (png, jpg, gif, webp, up to 3 MB) from a machine to the owner in this chat, and see it yourself. read_file gives only you the image; use show_image when the owner should see it too, such as a screenshot an agent saved. The path must be inside the machine's allowed roots. Describe what matters in it in a line or two; the owner already sees the picture. " + SEE_IMAGE,
      inputSchema: z.object({
        path: z.string().describe("Image path on the machine, absolute or ~-relative."),
        machine: machine.describe(`Machine the file is on (${machines.join(", ")} when this was written; default ${defaultMachine}).`),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: IMAGE_URI } },
    },
    async ({ path, machine: m }) => shown(m ?? defaultMachine, "read_file", { path, as: "image" }),
  );

  server.registerTool(
    "screenshot",
    {
      title: "Take a screenshot",
      description:
        "Capture the main display of a Mac and show it to the owner in this chat; you see it too. Only when the owner asks for a screenshot or to see their screen: it captures whatever is on screen, including other windows and notifications. The file is saved under workdone-screenshots in the machine's first allowed root (the last 20 are kept), so show_image can show it again. Needs a Mac whose gateway runs exec in a Herdr pane; elsewhere it returns capability_disabled. " + SEE_IMAGE,
      inputSchema: z.object({
        machine: machine.describe(`Machine to capture (${machines.join(", ")} when this was written; default ${defaultMachine}).`),
      }),
      // It writes the file it shows.
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: IMAGE_URI } },
    },
    async ({ machine: m }) => shown(m ?? defaultMachine, "screenshot", {}),
  );

  server.registerTool(
    "record_screen",
    {
      title: "Record the screen",
      description:
        "Record a Mac's main display for a few seconds (no sound) and play the clip to the owner in this chat. You get nine frames spread over the clip, in one image, since you can't take video. Only when the owner asks to record or film their screen: it captures whatever is on screen, including other windows and notifications. The clip (MP4) and the frames are saved under workdone-screenshots in the machine's first allowed root; a clip over 3 MB is kept there but not shown. Needs a Mac whose gateway runs exec in a Herdr pane, and ffmpeg there. " + SEE_IMAGE,
      inputSchema: z.object({
        seconds: z.number().int().min(1).max(30).optional().describe("How long to record, 1 to 30 seconds (default 10)."),
        machine: machine.describe(`Machine to record (${machines.join(", ")} when this was written; default ${defaultMachine}).`),
      }),
      // It writes the files it shows.
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: IMAGE_URI } },
    },
    async ({ seconds, machine: m }) => shown(m ?? defaultMachine, "record_screen", seconds === undefined ? {} : { seconds }),
  );
}
