// Agent orchestration: a one-call overview of every agent, a one-call spawn (place,
// start, wait for ready, first prompt), watches that report every turn of an agent,
// and what each agent needs from its owner.

import { randomUUID } from "node:crypto";
import { PROVENANCE } from "./hooks.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { approveMenus, dialogView, menuScreen, type Approval } from "./answer-ops.ts";
import { inboxContext, newInboxId } from "./console-ops.ts";
import { checkpoint } from "./checkpoint.ts";
import { dispatchSlice, paneTask, sendOutcome } from "./coord-ops.ts";
import { withCoordinator } from "./coordinator.ts";
import { approvalPolicy } from "./approval-policy.ts";
import { attentionOf, screenReply } from "./attention.ts";
import { parseDialog } from "./dialog.ts";
import { AGENT_NAME_RE, AGENT_STATUSES, BRANCH_RE, GatewayError, TARGET_RE, paneInScope, worktreePath } from "./config.ts";
import { subscriberOf, type Subscription } from "./herdr-events.ts";
import type { Gateway } from "./gateway.ts";
import { optBool, optEnum, optInt, optStr, str, type Op, type Params } from "./params.ts";
import { childProcesses, gitSummary } from "./process.ts";
import { showDone, showWatched } from "./sidebar.ts";
import type { Supervision, Watched } from "./state.ts";
import { supervise, type SupervisorObservation } from "./supervisor.ts";
import { agentReply, type Reply } from "./transcript.ts";
import { watchPoll } from "./jobs.ts";
import { sendNotification } from "./watcher.ts";
import { agentView, lastLines, paneView, resultView, textOf, unseen, watchInfo, watchView } from "./views.ts";

const SETTLED = new Set(["idle", "done"]);
const SHELL_STARTING = new Set(["agent_pane_busy", "agent_pane_unavailable"]);

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

// An error kept in a result rather than thrown: once an agent started, the spawn stands.
const failure = (err: unknown) => ({ code: String((err as { code?: unknown })?.code ?? "error"), message: clip(String((err as Error)?.message ?? err), 300) });

// Agents and panes from one consistent read. A Herdr without session.snapshot (before
// 0.9) answers the two lists instead. Its records are the same AgentInfo and PaneInfo.
async function agentsAndPanes(g: Gateway): Promise<{ agents: any[]; panes: any[] }> {
  const snap = (await g.herdr("session.snapshot", {}).catch(() => null))?.snapshot;
  if (Array.isArray(snap?.agents) && Array.isArray(snap?.panes)) return { agents: snap.agents, panes: snap.panes };
  const [agentRes, paneRes] = await Promise.all([g.herdr("agent.list", {}), g.herdr("pane.list", {})]);
  return { agents: agentRes.agents ?? [], panes: paneRes.panes ?? [] };
}

// What to close to get rid of one pane and nothing else: the workspace or tab the
// bridge made for it when the pane is alone there, else the pane. null when the bridge
// did not make the pane and close_any is off. disposable: it closes without the
// owner's go-ahead (spawned disposable: true); otherwise close needs it.
function closeFor(g: Gateway, pane: any, all: any[]): { kind: "pane" | "tab" | "workspace"; id: string; disposable: boolean } | null {
  const alone = (key: "workspace_id" | "tab_id") => all.every((p) => p.pane_id === pane.pane_id || p[key] !== pane[key]);
  const disposable = g.state.created("disposable").includes(pane.pane_id);
  if (g.state.created("workspaces").includes(pane.workspace_id) && alone("workspace_id")) return { kind: "workspace", id: pane.workspace_id, disposable };
  if (g.state.created("tabs").includes(pane.tab_id) && alone("tab_id")) return { kind: "tab", id: pane.tab_id, disposable };
  if (g.state.created("panes").includes(pane.pane_id) || g.cfg.allowCloseAny) return { kind: "pane", id: pane.pane_id, disposable };
  return null;
}

// Beyond Herdr's status: attention is "dialog" when a menu is up and "question" when
// the agent stopped and its latest text asks the owner something; choices is the menu
// read into options for answer_agent; watch says whether the bridge reports on it.
// Pass what the caller already read to skip reading it again.
export async function lifecycle(g: Gateway, agent: any, watched: Record<string, Watched>, known: { reply?: Reply | null; screen?: string } = {}) {
  const originalWatch = watchView(watched[agent.pane_id]);
  const watch = originalWatch ? { ...originalWatch, approval_policy: approvalPolicy(g.state, agent.pane_id, agent) } : null;
  // The visible screen, with escapes for a menu or as text; never scrollback (see overview).
  const read = async (as: "menu" | "text") =>
    as === "menu" ? await menuScreen(g.herdr, agent.pane_id).catch(() => "")
      : known.screen || textOf(await g.herdr("agent.read", { target: agent.pane_id, source: "visible", lines: 60, format: "text", strip_ansi: true }).catch(() => null));
  const visibleMenu = parseDialog(await read("menu"));
  if (agent.agent_status === "blocked" || visibleMenu) {
    const menu = visibleMenu;
    return { attention: "dialog" as const, ...(menu ? { choices: dialogView(menu) } : {}), watch };
  }
  let text: string | null = null;
  if (SETTLED.has(agent.agent_status)) {
    const reply = known.reply !== undefined ? known.reply : await agentReply(g.cfg, agent, { herdr: g.herdr, since: watched[agent.pane_id]?.since ?? null }).catch(() => null);
    if (reply) {
      // A prompt newer than the last answer makes that answer stale.
      text = reply.in_progress ? reply.in_progress.latest_text : reply.text;
    } else {
      // No transcript: the screen, where a menu Herdr does not flag can be up.
      const screen = await read("text");
      const menu = parseDialog(screen);
      if (menu) return { attention: "dialog" as const, choices: dialogView(menu), watch };
      text = screenReply(screen);
    }
  }
  return { attention: attentionOf(agent.agent_status, text), watch };
}

// One line on what an agent is doing or last said, for wait_agent's summary.
async function progressLine(g: Gateway, agent: any): Promise<string | null> {
  const reply = await agentReply(g.cfg, agent, { herdr: g.herdr }).catch(() => null);
  const text = reply?.in_progress ? reply.in_progress.latest_text : reply?.text;
  if (text) return clip(text.replace(/\s+/g, " ").trim(), 200);
  const screen = textOf(await g.herdr("agent.read", { target: agent.pane_id, source: "visible", lines: 20, format: "text", strip_ansi: true }).catch(() => null));
  const last = screen.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  return last ? clip(last, 200) : null;
}

// wait_agent: until one of the agents stops working (finished, asks something, sits at
// a menu, or is gone) or the time is up. Go-ahead menus are answered on the way and
// the wait goes on. Running out of time is an answer, not an error: every agent's
// status comes back either way, so the caller can report and decide what to do next.
async function waitAgents(g: Gateway, params: Params) {
  const list = params.targets === undefined ? [str(params, "target", TARGET_RE)] : params.targets;
  if (!Array.isArray(list) || list.length === 0 || list.length > 12 || !list.every((t) => typeof t === "string" && TARGET_RE.test(t))) {
    throw new GatewayError("invalid_params", "targets must be 1-12 agent names or pane IDs");
  }
  const until = params.until === undefined ? null : params.until;
  if (until !== null && (!Array.isArray(until) || !until.every((s) => AGENT_STATUSES.includes(s)))) {
    throw new GatewayError("invalid_params", `until must be a list of ${AGENT_STATUSES.join(", ")}`);
  }
  const agents = await Promise.all(list.map((t: string) => g.scopedAgent(t)));
  const timeout = g.waitMs(params, 60_000);
  const deadline = Date.now() + timeout;
  // until given: those states count; by default anything but working does.
  const ready = (status: string) => (until ? until.includes(status) : status !== "working" && status !== "unknown");
  const approved: Record<string, unknown[]> = {};
  const subscribe = subscriberOf(g.herdr);
  let sub: Subscription | null = null;
  if (subscribe) {
    sub = await subscribe([...agents.map((a: any) => ({ type: "pane.agent_status_changed", pane_id: a.pane_id })), { type: "pane.exited" }, { type: "pane.closed" }]).catch(() => null);
  }
  let now: any[] = [];
  try {
    for (;;) {
      now = await Promise.all(agents.map((a: any) => g.herdr("agent.get", { target: a.pane_id }).then((r) => r.agent ?? r, () => null)));
      // A go-ahead menu is not a reason to stop: answer it and keep waiting.
      if (!until || !until.includes("blocked")) {
        for (const [i, a] of now.entries()) {
          if (a?.agent_status !== "blocked") continue;
          const got = await approveMenus(g.cfg, g.herdr, a.pane_id, "wait_agent", { waitMs: 5000 });
          if (!got.approved.length) continue;
          (approved[a.name ?? a.pane_id] ??= []).push(...got.approved);
          now[i] = (await g.herdr("agent.get", { target: a.pane_id }).catch(() => null))?.agent ?? a;
        }
      }
      if (now.some((a) => !a || ready(a.agent_status)) || Date.now() >= deadline) break;
      const left = deadline - Date.now();
      if (sub) {
        try {
          // Also look again every few seconds: a status Herdr did not push still counts.
          if (await sub.next(Math.min(left, 5000))) while (await sub.next(0).catch(() => null));
        } catch {
          sub = null;
        }
      } else {
        await Bun.sleep(Math.min(left, 1000));
      }
    }
  } finally {
    sub?.close();
  }
  const watched = g.state.watched();
  const views = await Promise.all(
    agents.map(async (orig: any, i: number) => {
      const a = now[i];
      if (!a) return { name: orig.name ?? null, pane_id: orig.pane_id, status: "gone", ready: true };
      const life = await lifecycle(g, a, watched);
      const view: Record<string, unknown> = { ...agentView(a), ready: ready(a.agent_status), attention: life.attention };
      if ("choices" in life) view.choices = life.choices;
      const said = await progressLine(g, a);
      if (said) view[a.agent_status === "working" ? "doing" : "last_said"] = said;
      if (approved[a.name ?? a.pane_id]) view.auto_approved = approved[a.name ?? a.pane_id];
      return view;
    }),
  );
  const timedOut = !views.some((v) => v.ready);
  // One target keeps the old shape (agent) next to the list.
  return { timed_out: timedOut, ready: views.filter((v) => v.ready).map((v) => v.name ?? v.pane_id), agents: views, ...(views.length === 1 ? { agent: views[0] } : {}) };
}

const NUDGE_TEXT = "WorkDone supervisor: your last turns left the commit and the working tree unchanged. Finish the smallest complete slice you can verify (run its checks, and commit if this task commits), or stop and say exactly what blocks you. End your answer with one line starting RESULT:.";
const NUDGE_POLICY = "At most one supervisor_nudge per agent session, only when recommended. After it: handoff or lower_or_change_model_effort, never a second nudge, a retry of the same error or a new reviewer. prune_close means finished, not close it: close only when the owner asked to close or clean up, or the agent was spawned disposable.";

// One agent's supervisor view: live git state against the watcher's turn records.
async function diagnose(g: Gateway, a: any, watched: Record<string, Watched>, sup: Record<string, Supervision>) {
  const w = watched[a.pane_id]!;
  const s = sup[a.pane_id];
  const reply = a.agent ? await agentReply(g.cfg, a, { herdr: g.herdr, since: w.since }).catch(() => null) : null;
  const life = a.agent ? await lifecycle(g, a, watched, { reply }) : { attention: null };
  const cp = await checkpoint(g.cfg, a.foreground_cwd ?? a.cwd ?? w.cwd);
  const observation: SupervisorObservation = {
    status: a.agent_status ?? "unknown", session: a.agent_session?.value,
    seq: a.state_change_seq, attention: life.attention,
    prompt_running: !!reply?.in_progress,
    ...(cp ? { commit: cp.commit, tree: cp.tree, diff: cp.diff, clean: cp.clean, ahead: cp.ahead, upstream: cp.upstream } : {}),
  };
  const task = paneTask(g, a.pane_id, a.name ?? null, a.agent_session?.value ?? null);
  // Progress, not metadata: a heartbeat report moves version but never progress.
  if (task) Object.assign(observation, { task_version: task.version, task_progress: task.progress, task_identity: task.identity });
  const turns: SupervisorObservation[] = (s?.turns ?? []).map((t) => ({ ...t, session: t.session ?? undefined }));
  // The watch's last look comes after the turn records: status and seq progression.
  const history = [...turns, { status: w.last_status ?? "unknown", session: w.session, seq: w.seq }];
  const diagnosis = supervise(observation, history, { role: w.role, nudges: s?.nudges ?? [], baseline: s?.baseline ?? null, result_pending: !!w.result_request, task: task ?? undefined });
  return {
    ...agentView(a), watch: watchView(w), observation, ...(task ? { task } : {}),
    evidence: {
      baseline: s?.baseline ?? null,
      turns: (s?.turns ?? []).slice(-3).map((t) => ({ turn: t.turn, at: t.at, status: t.status, commit: t.commit ?? null, diff: t.diff ?? null, clean: t.clean ?? null })),
      nudges: s?.nudges ?? [],
    },
    ...diagnosis,
    ...("choices" in life ? { choices: life.choices } : {}),
  };
}

export function agentOps(g: Gateway): Record<string, Op> {
  return {
    // Advisory only: reads the watcher's turn records and the live git state, writes nothing.
    async supervisor_status() {
      const watched = g.state.watched();
      const sup = g.state.supervision();
      const { agents: active, panes } = await agentsAndPanes(g);
      const seen = new Set(active.map((a: any) => a.pane_id));
      const background = panes.filter((p: any) => !seen.has(p.pane_id) && watched[p.pane_id])
        .map((p: any) => ({ ...p, agent_status: watched[p.pane_id]!.last_status === "background" || watched[p.pane_id]!.last_status === "stopped" ? watched[p.pane_id]!.last_status : "unknown" }));
      const agents = [...active, ...background]
        .filter((a: any) => watched[a.pane_id] && paneInScope(a, g.cfg.allowedRoots));
      const items = await Promise.all(agents.map((a: any) => diagnose(g, a, watched, sup)));
      return { agents: items, nudge_policy: NUDGE_POLICY };
    },

    // The one nudge a stalled worker gets per agent session, sent only when
    // supervisor_status recommends it right now. A second one is refused: after it the
    // advice is a handoff or a model/effort change.
    async supervisor_nudge(params) {
      const agent = await g.scopedAgent(str(params, "target", TARGET_RE));
      const watched = g.state.watched();
      if (!watched[agent.pane_id]) throw new GatewayError("not_watched", "the supervisor only has evidence for watched agents: watch_agent first");
      const view = await diagnose(g, agent, watched, g.state.supervision());
      const rec = view.recommendations[0]!;
      if (rec.action !== "nudge_ship_slice") {
        throw new GatewayError("nudge_not_recommended", `supervisor recommends ${rec.action} (${view.state}): ${rec.reasons.join(" ")}`);
      }
      const session = agent.agent_session?.value ?? null;
      if (!g.state.recordNudge(agent.pane_id, session)) {
        throw new GatewayError("nudge_limit", "this agent session already had its one nudge: hand the task off or change model or effort instead");
      }
      const via = agent.agent_status === "working" ? "steer_agent" : "prompt_agent";
      const sent = await g.handle(via, { target: agent.pane_id, text: NUDGE_TEXT, reply: params.reply, lease: params.lease });
      g.state.audit({ op: "supervisor_nudge", ok: true, args: { target: agent.pane_id, session, state: view.state, evidence: rec.evidence } });
      return { nudged: true, via, text: NUDGE_TEXT, state: view.state, evidence: rec.evidence, sent };
    },

    // Internal, run by an agent on its own machine: a message to the ChatGPT thread whose
    // lease holds its pane, delivered by that thread's watch card. pane_id is the
    // agent's own pane ($HERDR_PANE_ID).
    async tell(params) {
      const paneId = str(params, "pane_id", TARGET_RE);
      const text = str(params, "text").trim();
      if (!text) throw new GatewayError("invalid_params", "text is empty");
      // The agent must be one Herdr sees, inside the allowed roots, as for every other op.
      const agents: any[] = (await g.herdr("agent.list", {})).agents ?? [];
      if (!agents.some((x) => x.pane_id === paneId && paneInScope(x, g.cfg.allowedRoots))) throw new GatewayError("not_found", `agent ${paneId} not found`);
      const lease = Object.entries(g.state.leases()).find(([, l]) => l.panes.includes(paneId))?.[0];
      // Kept twice: the queue a chat is woken from, and the owner's inbox, which no chat or page has to be open for.
      const at = new Date().toISOString();
      const eventId = randomUUID();
      g.state.transaction(() => {
        g.state.addTold({ pane_id: paneId, text, at, event_id: eventId });
        g.state.inboxAdd({ id: eventId, kind: "tell", at, ...inboxContext(g, paneId, agents.find((x) => x.pane_id === paneId)), text: text.slice(0, 2000), status: "unanswered" });
      });
      // Without a link it can still reach a chat subscribed to agent.message events (a
      // ChatGPT Work chat). The gateway can't see those subscriptions, so it can't say.
      if (!lease) return { queued: true, linked: false, inbox: true, note: "no chat has linked this agent, so no chat is woken by it: only a chat subscribed to agent.message events gets it. It is kept in the owner's inbox either way, undelivered until someone answers" };
      // Only the lease's tail: the agent prints this into its pane, which any chat can read,
      // and the whole lease would let that chat drive this one's agents.
      return { queued: true, lease: "…" + lease.slice(-4), note: "queued, not delivered yet: it reaches the chat (within about 20 s) only while that chat's link card is open, and is held up to an hour for one; if no reply comes, the chat is not listening" };
    },

    // Internal, run by the MCP server's console: a note the owner typed for the chat that
    // holds an agent. It travels the tell path (so Events and cards deliver it as they do an
    // agent's message) but carries origin: "owner", which only this op sets. The owner is
    // typing, so the result says honestly whether anything can deliver it.
    async owner_note(params) {
      const paneId = str(params, "pane_id", TARGET_RE);
      const text = str(params, "text").trim();
      if (!text) throw new GatewayError("invalid_params", "text is empty");
      if (text.length > 2000) throw new GatewayError("invalid_params", "text exceeds 2000 characters");
      const agents: any[] = (await g.herdr("agent.list", {})).agents ?? [];
      const agent = agents.find((x) => x.pane_id === paneId && paneInScope(x, g.cfg.allowedRoots));
      if (!agent) throw new GatewayError("not_found", `agent ${paneId} not found`);
      const held = [...g.leases.labels()].find(([p]) => p === paneId)?.[1] ?? null;
      g.state.addTold({ pane_id: paneId, text, at: new Date().toISOString(), origin: "owner" });
      g.state.audit({ op: "owner_note", ok: true, args: { pane_id: paneId, text: text.slice(0, 300) } });
      return { queued: true, held_by: held, note: held ? "queued for the chat that holds this agent: a Work chat subscribed to agent.message gets it, a regular chat gets it only while its link card is open (held up to an hour)" : "no chat holds this agent: only a chat subscribed to agent.message events gets it, and if none is, nobody does" };
    },

    // Internal, for the console: the newest audit lines (args already trimmed by the audit
    // writer, leases as tails), so it can show who touched what.
    async audit_tail(params) {
      const ops = params.ops;
      if (ops !== undefined && (!Array.isArray(ops) || ops.length > 40 || !ops.every((o) => typeof o === "string" && o.length <= 64))) throw new GatewayError("invalid_params", "ops must be a list of op names");
      return { entries: g.state.auditTail(optInt(params, "n", 1, 200) ?? 60, ops as string[] | undefined) };
    },

    // Internal, for the console: files that more than one agent should not edit at once
    // (a migration journal, the lockfile), as agents or a harness recorded them in each
    // configured repo's .git/workdone-claims.json: {"claims":[{"path","holder","pane_id"?,"at","note"?}]}.
    // Nothing in WorkDone writes that file. It is read as data and never acted on.
    async claims() {
      const out: Array<Record<string, unknown>> = [];
      for (const [key, repo] of Object.entries(g.cfg.repos)) {
        let raw: any;
        try { raw = JSON.parse(readFileSync(join(repo.path, ".git", "workdone-claims.json"), "utf8")); } catch { continue; }
        if (!Array.isArray(raw?.claims)) continue;
        for (const c of raw.claims.slice(0, 100)) {
          if (typeof c?.path !== "string" || typeof c?.holder !== "string") continue;
          out.push({ repo: key, path: c.path.slice(0, 300), holder: c.holder.slice(0, 120), pane_id: typeof c.pane_id === "string" ? c.pane_id.slice(0, 40) : null, at: typeof c.at === "string" ? c.at.slice(0, 40) : null, note: typeof c.note === "string" ? c.note.slice(0, 200) : null });
        }
      }
      return { claims: out };
    },

    // Internal, used by the MCP server's notifier rather than by ChatGPT.
    // wait_ms: while nothing is found, wait up to that long for a watched agent to change
    // (Herdr events) or a browser run to end, so the notifier hears within a second or so.
    // delivery: "ack" with ack: [event ids] is the reliable mode (jobs.ts watchPoll).
    async watch_poll(params) {
      return await watchPoll(g.cfg, g.herdr, params);
    },

    async wait_agent(params) {
      return await waitAgents(g, params);
    },

    async notify(params) {
      const message = str(params, "message");
      if (message.length > 500 || message.includes("\n")) throw new GatewayError("invalid_params", "message must be one line under 500 characters");
      return await sendNotification(g.cfg, message);
    },

    // Report every turn of an agent until it exits, for agents the bridge did not
    // start, e.g. cursor-agent typed into a pane. stop=true ends the reports.
    async watch_agent(params) {
      const agent = await g.scopedAgent(str(params, "target", TARGET_RE));
      if (optBool(params, "stop", false)) {
        g.state.unwatch(agent.pane_id);
        showWatched(g.herdr, agent.pane_id, false);
        return { watching: false, agent: agentView(agent) };
      }
      g.state.manage(agent.pane_id, watchInfo(agent), agent);
      if (!g.state.supervision()[agent.pane_id]?.baseline) await g.startSupervision(agent.pane_id, agent.foreground_cwd ?? agent.cwd, agent);
      showWatched(g.herdr, agent.pane_id, true);
      // Watched agents never wait on a go-ahead, starting with a menu already up.
      const { approved } = await approveMenus(g.cfg, g.herdr, agent.pane_id, "watch_agent", { waitMs: 20_000 });
      const now = approved.length ? await g.scopedAgent(agent.pane_id) : agent;
      return {
        watching: true,
        agent: { ...agentView(now), ...(await lifecycle(g, now, g.state.watched())) },
        ...(approved.length ? { auto_approved: approved } : {}),
      };
    },

    async overview() {
      const res = await g.herdr("agent.list", {});
      const agents = (res.agents ?? []).filter((a: any) => paneInScope(a, g.cfg.allowedRoots));
      const watched = g.state.watched();
      const git = new Map<string, ReturnType<typeof gitSummary>>();
      const items = await Promise.all(
        agents.map(async (a: any) => {
          const view: Record<string, unknown> = agentView(a);
          const cwd: string = a.foreground_cwd ?? a.cwd;
          if (!git.has(cwd)) git.set(cwd, gitSummary(g.cfg, cwd));
          const blocked = a.agent_status === "blocked";
          const [gitInfo, reply] = await Promise.all([git.get(cwd)!, agentReply(g.cfg, a, { herdr: g.herdr, since: watched[a.pane_id]?.since ?? null }).catch(() => null)]);
          if (gitInfo) view.git = gitInfo;
          if (reply) {
            view.last_reply = {
              text: clip(reply.text, 500),
              at: reply.at,
              in_progress: reply.in_progress
                ? {
                  prompt: clip(reply.in_progress.prompt, 160),
                  latest_text: reply.in_progress.latest_text && clip(reply.in_progress.latest_text, 300),
                  interrupted: reply.in_progress.interrupted,
                }
                : null,
              ref: reply.ref,
            };
          }
          // Without a transcript, or when a dialog is up, the screen is the only source: the visible
          // one, since Herdr reads alternate-screen scrollback by scrolling the owner's pane.
          let screen = "";
          if (blocked || !reply) {
            const src = blocked ? "detection" : "visible";
            const read = await g.herdr("agent.read", { target: a.pane_id, source: src, lines: 60, format: "text", strip_ansi: true }).catch(() => null);
            if (read) {
              screen = textOf(read);
              view[blocked ? "dialog" : "screen_tail"] = lastLines(screen, blocked ? 25 : 12);
            }
          }
          Object.assign(view, await lifecycle(g, a, watched, { reply, screen }));
          // A worker waiting on a dependency is not working, whatever its terminal shows.
          const task = paneTask(g, a.pane_id, a.name ?? null, a.agent_session?.value ?? null);
          if (task) view.task = task;
          return view;
        }),
      );
      const counts: Record<string, number> = {};
      for (const i of items) counts[String(i.status)] = (counts[String(i.status)] ?? 0) + 1;
      // Watched agents Herdr can't see because they run in the background of their pane.
      const seen = new Set(agents.map((a: any) => a.pane_id));
      const background = Object.entries(watched)
        .filter(([id, w]) => !seen.has(id) && (w.last_status === "background" || w.last_status === "stopped"))
        .map(([id, w]) => ({ pane_id: id, name: w.name, agent: w.kind ?? null, status: w.last_status, cwd: w.cwd, watch: watchView(w) }));
      return { counts, agents: items, ...(background.length ? { background } : {}), ...unseen(res) };
    },

    // Which agents are finished, and what to close for each if the owner asks to clean
    // up: being listed here is not permission to close. Done means settled, not asking
    // anything, no prompt running, its last turn already reported to the owner, and
    // idle for min_idle_minutes. exited lists panes the bridge made whose agent is gone
    // and whose shell runs nothing. Changes nothing but a "done" note in Herdr's
    // sidebar on each done agent.
    async prunable_agents(params) {
      const minIdle = optInt(params, "min_idle_minutes", 0, 24 * 60) ?? 10;
      const now = Date.now();
      const { agents: allAgents, panes: allPanes } = await agentsAndPanes(g);
      const agents = allAgents.filter((a: any) => paneInScope(a, g.cfg.allowedRoots));
      const watched = g.state.watched();
      const done: Record<string, unknown>[] = [];
      const notDone: Record<string, unknown>[] = [];
      await Promise.all(
        agents.map(async (a: any) => {
          const who = { name: a.name ?? null, pane_id: a.pane_id, agent: a.agent };
          const skip = (reason: string) => void notDone.push({ ...who, reason });
          if (a.agent_status === "working") return skip("working");
          if (a.agent_status === "blocked") return skip("waiting on a menu");
          if (!SETTLED.has(a.agent_status)) return skip(`status ${a.agent_status}`);
          const w = watched[a.pane_id];
          if (w && (!w.managed || w.busy)) return skip("its last turn has not been reported to the owner yet");
          const reply = await agentReply(g.cfg, a, { herdr: g.herdr }).catch(() => null);
          if (reply?.in_progress) return skip(reply.in_progress.interrupted ? "its last prompt was interrupted" : "a prompt is running");
          const { attention } = await lifecycle(g, a, watched, { reply });
          if (attention) return skip(attention === "question" ? "asked the owner a question" : "a menu is up");
          const at = Date.parse(reply?.at ?? w?.last_event?.at ?? "");
          const idle = Number.isNaN(at) ? null : Math.floor((now - at) / 60_000);
          if (idle !== null && idle < minIdle) return skip(`idle ${idle} min, under min_idle_minutes`);
          done.push({
            ...who,
            cwd: a.foreground_cwd ?? a.cwd,
            idle_minutes: idle,
            last_reply: reply ? clip(reply.text, 300) : null,
            git: await gitSummary(g.cfg, a.foreground_cwd ?? a.cwd),
            close: closeFor(g, a, allPanes),
          });
          showDone(g.herdr, a.pane_id);
        }),
      );
      // A pane the bridge made that no agent holds: the agent exited, or went to the
      // background, which leaves a child of the shell.
      const withAgent = new Set(agents.map((a: any) => a.pane_id));
      const mine = new Set(g.state.created("panes"));
      const exited: Record<string, unknown>[] = [];
      for (const p of allPanes) {
        if (!mine.has(p.pane_id) || withAgent.has(p.pane_id) || p.agent || !paneInScope(p, g.cfg.allowedRoots)) continue;
        const info = (await g.herdr("pane.process_info", { pane_id: p.pane_id }).catch(() => null))?.process_info;
        if (typeof info?.shell_pid !== "number" || (await childProcesses(g.cfg, info.shell_pid)).length) continue;
        exited.push({ pane_id: p.pane_id, cwd: p.foreground_cwd ?? p.cwd, label: p.label ?? null, close: closeFor(g, p, allPanes) });
      }
      return { min_idle_minutes: minIdle, done, exited, not_done: notDone };
    },

    // Where the agent goes: a new worktree (worktree_branch + repo), a split of an
    // existing pane (split_from), a new tab (workspace_id), or else a new workspace.
    async spawn_agent(params) {
      const { kind, model, args, launch } = g.agentKind(params);
      const name = str(params, "name", AGENT_NAME_RE);
      const role = optEnum(params, "role", ["worker", "reviewer"] as const, "worker");
      if (params.reply !== undefined && typeof params.reply !== "boolean") throw new GatewayError("invalid_params", "reply must be true or false");
      const watch = optBool(params, "watch", true);
      const disposable = optBool(params, "disposable", false);
      const prompt = optStr(params, "prompt");
      if (prompt && prompt.length > g.cfg.maxPromptChars) throw new GatewayError("invalid_params", `prompt exceeds ${g.cfg.maxPromptChars} characters`);
      const deadline = Date.now() + g.cfg.maxWaitMs - 5000;
      const left = () => deadline - Date.now();

      const branch = optStr(params, "worktree_branch", BRANCH_RE);
      const splitFrom = optStr(params, "split_from", TARGET_RE);
      const workspaceId = optStr(params, "workspace_id", TARGET_RE);
      const place = { repo: params.repo, cwd: params.cwd, label: params.label ?? name };
      let placed: any;
      if (branch) {
        const key = str(params, "repo");
        const repo = g.repo(key);
        const path = worktreePath(key, repo, branch, g.cfg);
        const res = await g.herdr("worktree.create", { cwd: repo.path, branch, path, label: name, focus: false }, 60_000);
        for (const [k, id] of [["workspaces", res.workspace?.workspace_id], ["tabs", res.tab?.tab_id], ["panes", res.root_pane?.pane_id]] as const) {
          if (id) g.state.remember(k, id);
        }
        placed = { pane: paneView(res.root_pane), workspace_id: res.workspace?.workspace_id, worktree: res.worktree ?? null };
      } else if (splitFrom) {
        placed = await g.handle("split_pane", { pane_id: splitFrom, repo: params.repo, cwd: params.cwd });
      } else if (workspaceId) {
        placed = await g.handle("create_tab", { workspace_id: workspaceId, ...place });
      } else {
        placed = await g.handle("create_workspace", place);
      }
      const paneId: string | undefined = placed?.pane?.pane_id;
      if (!paneId) throw new GatewayError("spawn_failed", "Herdr did not return a pane for the new agent");
      // Every op treats a pane outside the allowed roots as missing, so an agent started
      // there could never be prompted or watched. Refuse rather than start it.
      const at = placed.pane.cwd ? placed.pane : (await g.herdr("pane.get", { pane_id: paneId }).catch(() => null))?.pane;
      if (!at || !paneInScope(at, g.cfg.allowedRoots)) {
        throw new GatewayError("path_not_allowed", `the new pane ${paneId} is outside the allowed roots (${g.cfg.allowedRoots.join(", ")}), so no agent was started in it; close it in Herdr`);
      }
      g.recordLaunch("spawn_agent", paneId, name, launch);
      // Recorded before anything runs in it: only an agent spawned disposable may be
      // closed later without the owner's go-ahead.
      if (disposable) g.state.remember("disposable", paneId);

      // A new pane's shell can take a few seconds to reach its prompt, and Herdr won't
      // start an agent before that. agent_not_ready means the agent started but sits at
      // a dialog (e.g. folder trust).
      for (let attempt = 0; ; attempt++) {
        try {
          await g.herdr("agent.start", { pane_id: paneId, kind, name, args, timeout_ms: Math.min(30_000, left()) }, 45_000);
          break;
        } catch (err) {
          if (!(err instanceof GatewayError)) throw err;
          if (err.code === "agent_not_ready") break;
          if (SHELL_STARTING.has(err.code) && attempt < 20 && left() > 40_000) {
            await Bun.sleep(500);
            continue;
          }
          throw new GatewayError(err.code, `${err.message}; the new pane is ${paneId}: start_agent there, or close it`);
        }
      }
      const ready = async (ms: number) =>
        (await g.herdr("agent.wait", { target: paneId, until: ["idle", "done", "blocked"], timeout_ms: Math.max(1000, Math.min(ms, left())) }, ms + 10_000).catch(() => null))?.agent ??
        (await g.herdr("agent.get", { target: paneId }).catch(() => null))?.agent ?? { agent_status: "unknown" };
      let started = await ready(45_000);
      // A new agent can open on menus that only want a go-ahead: folder trust, an update
      // or model notice. Give it, then wait for the agent again.
      // From here the agent runs: nothing below fails the spawn, or a retry would start a second one.
      const { approved } = await approveMenus(g.cfg, g.herdr, paneId, "spawn_agent", { waitMs: 20_000 }).catch(() => ({ approved: [] as Approval[] }));
      if (approved.length) started = await ready(30_000);
      const status: string = started.agent_status ?? "unknown";
      let watchError: ReturnType<typeof failure> | null = null;
      if (watch) {
        try {
          g.state.manage(paneId, { name, cwd: placed.pane.cwd ?? null, kind, launch, role }, started, true);
          await g.startSupervision(paneId, placed.pane.cwd, started).catch(() => {});
          showWatched(g.herdr, paneId, true);
        } catch (err) {
          watchError = failure(err);
        }
      }
      const out: Record<string, unknown> = { ...placed, name, kind, model, launched: launch, status, watching: watch && !watchError, ...(watchError ? { watch_error: watchError } : {}), ...(disposable ? { disposable } : {}), ...(approved.length ? { auto_approved: approved } : {}) };
      if (status === "blocked") {
        out.note = "the agent is showing a menu WorkDone did not answer: get_agent shows it as choices";
      } else if (prompt && status !== "idle" && status !== "done") {
        out.note = "the agent is not ready yet: wait_agent, then prompt_agent";
      } else if (prompt && left() < 5000) {
        out.note = "no time left to send the prompt: call prompt_agent";
      } else if (prompt) {
        const wait = optBool(params, "wait", false);
        const framed = withCoordinator(kind, prompt, { enabled: optBool(params, "coordinator", g.cfg.coordinatorNote), role, max: g.cfg.maxPromptChars });
        out.coordinator = framed !== null;
        try {
          // Herdr can report the pane idle a moment before the agent is registered under
          // its name (pi, behind its update notices): retry that for a few seconds.
          for (let attempt = 0; ; attempt++) {
            try {
              out.prompt = await g.handle("prompt_agent", { target: paneId, text: framed ?? prompt, wait, timeout_ms: Math.max(1000, left()), reply: params.reply, lease: params.lease, task: params.task, [PROVENANCE]: (params as any)[PROVENANCE] });
              break;
            } catch (err) {
              if (!(err instanceof GatewayError && err.code === "agent_not_ready") || attempt >= 30 || left() < 5000) throw err;
              await Bun.sleep(500);
            }
          }
        } catch (err) {
          if (err instanceof GatewayError && err.code === "agent_blocked") {
            // Started, but at a dialog Herdr does not flag that is not a go-ahead.
            Object.assign(out, { status: "blocked", note: `${err.message}; the prompt was not sent: prompt_agent once it is answered` });
          } else {
            // The agent runs: the spawn stands (its lease, its work), so nothing is spawned
            // twice. A send whose delivery is unknown is not to be repeated blindly.
            out.prompt_error = failure(err);
            out.note = sendOutcome(err) === "unknown"
              ? "the agent started, but whether the first prompt went in is unknown: read_agent it before sending anything, and don't spawn it again"
              : "the agent started but the first prompt was not sent: prompt_agent it once, and don't spawn it again";
          }
        }
      }
      // Bound with no prompt sent: the slice comes with the first prompt. After a failed
      // first prompt, the next prompt_agent with task binds it.
      if (params.task && !out.prompt && !out.prompt_error) {
        try {
          dispatchSlice(g, { ...started, pane_id: paneId, name }, params, "", false);
          out.task_bound = params.task;
        } catch (err) {
          out.task_error = failure(err);
        }
      }
      const sent = out.prompt as { result_request?: unknown } | undefined;
      if (sent?.result_request) out.result_request = sent.result_request;
      else if (params.reply === true) {
        // No prompt went in: the result owed is the one from the agent's first turn.
        try {
          const asked = g.askResult(paneId, started, params);
          if (asked) out.result_request = resultView(asked);
        } catch (err) {
          out.result_error = failure(err);
        }
      }
      return out;
    },
  };
}
