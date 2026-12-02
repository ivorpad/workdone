// Menus that agent CLIs draw at the bottom of their screen: approvals, questions,
// folder trust, update prompts. parseDialog reads one into numbered options, and
// selectKeys says what to press for each, because the CLIs differ:
//
//   Claude Code  ❯ 1. Yes            digit picks it, and submits a single question
//                ❯ No, exit          no numbers (folder trust): arrows, then enter
//                ❯ 1. [ ] Cheese     a multi-select: digits toggle, tab moves on
//   Codex        › 1. Trust ...      digit picks it
//   Cursor       → Run (once) (y)    the key in parentheses
//                ▶ [a] Trust ...     the letter in brackets
//   Pi           → Yes               arrows, then enter (extension UI selector)
//   OpenCode     Allow once ...       horizontal arrows, then enter; selection is ANSI color
//
// The CLIs report most of these to Rex as blocked, but not all: Codex's folder trust, update and
// model notices, and Cursor's folder trust, read as idle. goAhead says which menus
// only ask for a go-ahead, and which option gives it.

import { gatedBy } from "./gated.ts";
import { stripVTControlCharacters } from "node:util";

export interface Choice {
  n: number;
  label: string;
  // The cursor is on it.
  current?: boolean;
  // Multi-select only.
  checked?: boolean;
  // Choosing it opens a text field: "Type something", "tell the agent what to do instead".
  free_text?: boolean;
}

export interface Dialog {
  // The dialog as drawn, from its first line to its hints.
  text: string;
  options: Choice[];
  multi: boolean;
  free_text: boolean;
  style: "numbered" | "lettered" | "hinted" | "plain" | "horizontal";
  // Per option: letters go in as typed text, anything else as a Rex key.
  keys: string[][];
  // Labels plus wrapped continuation lines, for policy checks. Question descriptions
  // stay separate from the short labels shown in choices.
  optionText?: string[];
}

// Characters a CLI draws in front of the option the cursor is on.
const MARK = "[❯›>▶→]";
const NUM_RE = new RegExp(`^(${MARK}\\s*)?(\\d{1,2})\\.\\s+(?:\\[([ ✔✓xX])\\]\\s+)?(\\S.*)$`);
const LET_RE = new RegExp(`^(${MARK}\\s*)?\\[([a-z])\\]\\s+(\\S.*)$`);
const HINT_RE = new RegExp(`^(${MARK}\\s*)?(\\S.*?)\\s+\\(([a-z+ ]+)\\)$`);
const MARKED_RE = new RegExp(`^${MARK}\\s+(\\S.*)$`);
// Hint lines under a menu. Idle input boxes and status lines never say these.
const FOOTER_RE = /enter to (?:select|confirm)|press enter to confirm|enter continue|enter\/esc confirm|arrow keys to navigate|↑\/↓ to navigate|↑↓ navigate|\benter (?:select|confirm)\b|esc to cancel/i;
const RULE_RE = /^[─━═▄▀]{10,}$/;
const HEADER_RE = /^(?:Bash command|Create file|Edit file|Delete file|Overwrite file|Would you like to (?:run the following command|make the following edits)\?)$/i;
const FREE_TEXT_RE = /^type something\.?$|tell (?:the agent|codex|claude)? ?what to (?:do|change)|what to do (?:instead|differently)/i;

// A screen line without the box it may be drawn in.
function unbox(line: string): string {
  return line.replace(/^\s*[│┃║]\s?/, "").replace(/\s*[│┃║]\s*$/, "").trim();
}

function region(lines: string[], first: number, last: number): string {
  let start = first;
  for (let i = first - 1; i >= 0; i--) {
    if (RULE_RE.test(lines[i]!) || /^[╭┌]/.test(lines[i]!)) break;
    start = i;
    if (HEADER_RE.test(lines[i]!)) break;
  }
  let end = last;
  for (let i = last + 1; i < lines.length; i++) {
    if (RULE_RE.test(lines[i]!) || /^[╰└╭┌]/.test(lines[i]!)) break;
    if (lines[i]) end = i;
    if (FOOTER_RE.test(lines[i]!)) break;
  }
  return lines.slice(start, end + 1).filter((l) => l && !RULE_RE.test(l) && !/^[╭╮╰╯└┘┌┐─]+$/.test(l)).join("\n");
}

type Found = { d: Dialog; last: number } | null;

// OpenCode's Prompt colors exactly one button with theme.warning and the other
// two with theme.backgroundMenu. Both left and right wrap; no fixed key selects
// "once". Keep the raw ANSI until the selected background can be distinguished.
// Source: anomalyco/opencode, packages/tui/src/routes/session/permission.tsx.
function backgroundBefore(raw: string, label: string): string | undefined {
  const at = raw.indexOf(label);
  if (at < 0) return undefined;
  let background: string | undefined;
  for (const m of raw.slice(0, at).matchAll(/\x1b\[([\d;:]*)m/g)) {
    const p = m[1] ? m[1].split(/[;:]/).filter((s) => s !== "").map(Number) : [0];
    for (let i = 0; i < p.length; i++) {
      const code = p[i];
      if (code === 0 || code === 49) background = undefined;
      else if ((code! >= 40 && code! <= 47) || (code! >= 100 && code! <= 107)) background = `ansi:${code}`;
      else if (code === 38 || code === 48) {
        const size = p[i + 1] === 5 ? 2 : p[i + 1] === 2 ? 4 : 0;
        if (code === 48 && size && p.slice(i + 1, i + size + 1).length === size) background = p.slice(i + 1, i + size + 1).join(":");
        i += size;
      }
    }
  }
  return background;
}

function horizontal(lines: string[], raw: string[]): Found {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    if (!/^Allow once\s+Allow always\s+Reject$/.test(lines[i]!)) continue;
    const end = lines.slice(i + 1, i + 5).findIndex((l) => /⇆\s+select/.test(l) && /\benter\s+confirm\b/.test(l));
    if (end < 0) continue;
    const header = lines.slice(0, i).findLastIndex((l) => /^(?:△\s+)?Permission required$/.test(l));
    if (header < 0) continue;
    const labels = ["Allow once", "Allow always", "Reject"];
    const backgrounds = labels.map((label) => backgroundBefore(raw[i]!, label));
    const current = backgrounds.findIndex((bg, idx) => bg !== undefined && backgrounds.every((other) => other !== undefined) && backgrounds.filter((_, n) => n !== idx).every((other) => other !== bg) && backgrounds[(idx + 1) % 3] === backgrounds[(idx + 2) % 3]);
    const options = labels.map((label, idx) => ({ n: idx + 1, label, ...(idx === current ? { current: true } : {}) }));
    // Escape rejects directly, regardless of selection. Missing color evidence
    // must never turn Enter into an accidental session-wide permission grant.
    const keys = options.map((_, idx) => idx === 2 ? ["esc"] : current < 0 ? [] : [...Array(Math.abs(idx - current)).fill(idx > current ? "right" : "left"), "enter"]);
    const last = i + end + 1;
    return { last, d: { text: lines.slice(header, last + 1).filter(Boolean).join("\n"), options, multi: false, free_text: false, style: "horizontal", keys } };
  }
  return null;
}

function numbered(lines: string[]): Found {
  // The last "1." with a cursor on one of its options, then 2, 3, ... below it.
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i]!.match(NUM_RE);
    if (!m || m[2] !== "1") continue;
    const found: Array<{ at: number; m: RegExpMatchArray }> = [{ at: i, m }];
    for (let j = i + 1; j < lines.length; j++) {
      const k = lines[j]!.match(NUM_RE);
      if (k && Number(k[2]) === found.length + 1) found.push({ at: j, m: k });
    }
    if (found.length < 2 || !found.some((f) => f.m[1])) return null;
    const multi = found.some((f) => f.m[3] !== undefined);
    const options = found.map(({ m }, idx) => {
      const c: Choice = { n: idx + 1, label: m[4]!.trim() };
      if (m[1]) c.current = true;
      if (multi && m[3] !== undefined) c.checked = m[3] !== " ";
      if (FREE_TEXT_RE.test(c.label.replace(/\s*\((?:esc|[a-z])\)$/, ""))) c.free_text = true;
      return c;
    });
    const last = found.at(-1)!.at;
    const optionText = found.map(({ at, m }, idx) => {
      const following = found[idx + 1]?.at ?? lines.length;
      const continuation: string[] = [];
      for (let j = at + 1; j < following; j++) {
        const line = lines[j]!;
        if (FOOTER_RE.test(line) || RULE_RE.test(line) || /^[╰└]/.test(line) || INPUT_RE.test(line)) break;
        if (line) continuation.push(line);
      }
      return [m[4]!.trim(), ...continuation].join(" ");
    });
    return {
      last,
      d: {
        text: region(lines, i, last), options, multi, free_text: options.some((o) => o.free_text),
        style: "numbered", keys: options.map((o) => [String(o.n)]), optionText,
      },
    };
  }
  return null;
}

function lettered(lines: string[]): Found {
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i--) if (LET_RE.test(lines[i]!)) { last = i; break; }
  if (last < 0) return null;
  let first = last;
  while (first > 0 && LET_RE.test(lines[first - 1]!)) first--;
  const block = lines.slice(first, last + 1).map((l) => l.match(LET_RE)!);
  if (block.length < 2) return null;
  const options = block.map((m, idx) => ({ n: idx + 1, label: m[3]!.trim(), ...(m[1] ? { current: true } : {}) }));
  return {
    last,
    d: { text: region(lines, first, last), options, multi: false, free_text: false, style: "lettered", keys: block.map((m) => [m[2]!]) },
  };
}

// Cursor's approval: "→ Run (once) (y)", one option per line, the key at the end.
function hinted(lines: string[]): Found {
  let last = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) if (HINT_RE.test(lines[i]!)) { last = i; break; }
  if (last < 0) return null;
  let first = last;
  while (first > 0 && HINT_RE.test(lines[first - 1]!)) first--;
  const block = lines.slice(first, last + 1).map((l) => l.match(HINT_RE)!);
  if (block.length < 2 || !block.some((m) => m[1])) return null;
  const options = block.map((m, idx) => {
    const c: Choice = { n: idx + 1, label: m[2]!.trim() };
    if (m[1]) c.current = true;
    if (FREE_TEXT_RE.test(c.label)) c.free_text = true;
    return c;
  });
  // "esc or n": prefer the letter, which cannot also cancel something else.
  const keyOf = (hint: string) => {
    const alts = hint.split(/\s+or\s+/).map((s) => s.trim());
    return alts.find((a) => /^[a-z]$/.test(a)) ?? alts[0]!;
  };
  return {
    last,
    d: {
      text: region(lines, first, last), options, multi: false, free_text: options.some((o) => o.free_text),
      style: "hinted", keys: block.map((m) => [keyOf(m[3]!)]),
    },
  };
}

// Claude Code's folder trust: "❯ No, exit" over "  Yes, I trust this folder", no numbers.
function plain(lines: string[]): Found {
  const footer = lines.findLastIndex((l) => FOOTER_RE.test(l));
  if (footer < 0) return null;
  const cur = lines.slice(0, footer).findLastIndex((l) => MARKED_RE.test(l));
  if (cur < 0 || footer - cur > 8) return null;
  let first = cur;
  while (first > 0 && lines[first - 1] && !/[?:]$/.test(lines[first - 1]!)) first--;
  let last = cur;
  while (last + 1 < footer && lines[last + 1]) last++;
  const block = lines.slice(first, last + 1);
  if (block.length < 2) return null;
  const now = cur - first;
  const options = block.map((l, idx) => ({ n: idx + 1, label: l.replace(new RegExp(`^${MARK}\\s+`), ""), ...(idx === now ? { current: true } : {}) }));
  const keys = options.map((_, idx) => [...Array(Math.abs(idx - now)).fill(idx > now ? "down" : "up"), "enter"]);
  return { last, d: { text: region(lines, first, footer), options, multi: false, free_text: false, style: "plain", keys } };
}

// ---------- the input box ----------

// What sits in the agent's input box, and whether the agent put it there. After a
// turn Claude Code fills its own box with a suggested next prompt drawn dim
// (ESC[2m … ESC[0m): "commit it", "close #842 with pnpm issues:finish 842". On a
// plain-text read that is indistinguishable from something the owner typed and never
// sent, and an enter would send the agent's words as the owner's. So this reads the
// raw screen (agent.read with format ansi) and reports ghost: true when every visible
// character after the marker is dim. A menu's cursor line (❯ 1. Yes) is not an input
// box: null, parseDialog has it. Without the escapes (a text read, or Rex's
// detection source) a suggestion reads as typed: callers pass only ansi reads.
export interface InputLine {
  text: string;
  ghost: boolean;
}

const INPUT_MARK_RE = /^[❯›→]/;
// A Cursor menu option ends with its key: "Run (once) (y)", "Trust (shift+tab)".
const KEY_HINT_RE = /\s\((?:[a-z]|[a-z]+(?:\+[a-z]+)+)\)$/;
// One SGR sequence, any other escape sequence (cursor moves, OSC titles), or one character.
const CELL_RE = /\x1b\[([\d;:]*)m|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|[\s\S]/g;

// The line's visible characters, each with whether it was drawn dim.
function cells(raw: string): Array<{ ch: string; dim: boolean }> {
  const out: Array<{ ch: string; dim: boolean }> = [];
  let dim = false;
  for (const m of raw.matchAll(CELL_RE)) {
    if (m[1] !== undefined) {
      const codes = m[1] === "" ? [0] : m[1].split(/[;:]/).map(Number);
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i]!;
        if (code === 0 || code === 22) dim = false;
        else if (code === 2) dim = true;
        // Extended colors carry 2 or 4 more parameters that are not attributes.
        else if (code === 38 || code === 48 || code === 58) i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
      }
    } else if (m[0].length === 1 && m[0] !== "\x1b") out.push({ ch: m[0], dim });
  }
  return out;
}

export function inputLine(rawScreen: string): InputLine | null {
  const lines = rawScreen.replace(/\s+$/, "").split("\n");
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    const visible = unbox(stripVTControlCharacters(lines[i]!.replace(/\x1b\[[\d;:]*m/g, "")));
    if (!INPUT_MARK_RE.test(visible)) continue;
    if (NUM_RE.test(visible) || LET_RE.test(visible) || KEY_HINT_RE.test(visible)) return null;
    // Past the box edge, the marker and the space after it.
    const all = cells(lines[i]!);
    let at = 0;
    while (at < all.length && /[\s│┃║]/.test(all[at]!.ch)) at++;
    at++;
    while (at < all.length && all[at]!.ch === " ") at++;
    const rest = all.slice(at);
    while (rest.length && /\s/.test(rest.at(-1)!.ch)) rest.pop();
    const text = rest.map((c) => c.ch).join("").replace(/\s*[│┃║]\s*$/, "").trimEnd();
    const shown = rest.filter((c) => /\S/.test(c.ch) && !/[│┃║]/.test(c.ch));
    return { text, ghost: shown.length > 0 && shown.every((c) => c.dim) };
  }
  return null;
}

// An empty input box, or one with a CLI's placeholder in it.
const INPUT_RE = /^[❯›→]\s*$|^[❯›→] (?:Try "|Ask Codex|Add a follow-up|Plan, search)/;

// The menu at the bottom of the screen, or null. An input box below the last option
// means the menu was answered and is only scrollback.
export function parseDialog(screen: string): Dialog | null {
  const raw = screen.replace(/\s+$/, "").split("\n");
  // node:util's stripper does not understand colon-delimited SGR in every
  // runtime. Remove that complete control sequence before the general pass.
  const lines = raw.map((line) => unbox(stripVTControlCharacters(line.replace(/\x1b\[[\d;:]*m/g, ""))));
  const found = horizontal(lines, raw) ?? numbered(lines) ?? hinted(lines) ?? lettered(lines) ?? plain(lines);
  if (!found) return null;
  if (lines.slice(found.last + 1).some((l) => INPUT_RE.test(l))) return null;
  return found.d;
}

// Keys for one answer: the option's own keys, or for a multi-select the digits that
// flip each option whose box is not already as wanted, then tab to the next step.
export function answerKeys(d: Dialog, pick: number[]): string[] {
  if (!d.multi) {
    const keys = d.keys[pick[0]! - 1];
    if (!keys?.length) throw new Error("This menu's selected option is unavailable; no safe approval keys can be determined.");
    return keys;
  }
  const want = new Set(pick);
  const flips = d.options.filter((o) => o.checked !== undefined && o.checked !== want.has(o.n)).map((o) => String(o.n));
  return [...flips, "tab"];
}

// ---------- go-ahead menus ----------

// Most menus only ask for a go-ahead: run this command, make this edit, trust this
// folder, update now. WorkDone gives it so an agent never waits on one, and leaves
// questions (the owner's decisions) alone. The option taken is the one that lets the
// agent carry on and changes nothing else: allow once, not "don't ask again" or an
// allowlist; skip an update rather than install it; keep the model an alias pins.
export type GoAheadKind = "permission" | "trust" | "notice";

export interface GoAhead {
  kind: GoAheadKind;
  option: number;
}

// Claude's questions offer "Type something" and "Chat about this" and end in a review
// step; Codex's say "submit answer".
const QUESTION_OPTION_RE = /^(?:type something|chat about this|submit answers?)\b/i;
const QUESTION_TEXT_RE = /submit (?:answer|all)|review your answers/i;
const TRUST_TEXT_RE = /\btrust this (?:folder|workspace)\b|do you trust the (?:contents|files)|one you trust\?/i;
const TRUST_OPTION_RE = /^(?:yes, i trust|(?:\[[a-z]\] )?trust)\b/i;
const PERMISSION_TEXT_RE =
  /\b(?:do you want|would you like) to (?:proceed|make|create|allow|run|write|delete|overwrite|apply|edit)\b|\b(?:run this command|write to this file|allow command|run a dynamic workflow)\?|\bPermission required\b|\bDangerous command:\s.*\bAllow\?/i;
export const APPROVE_RE = /^(?:yes\b|proceed\b|run \(once\)|allow\b|approve\b)/i;
const DECLINE_RE = /^(?:no\b|skip\b|reject\b|deny\b|decline\b|cancel\b)/i;
// Answers that outlast this one request.
const PERSIST_RE = /don['’]t ask again|allowlist|always allow|allow always|run everything|\b(?:use|switch to) auto mode\b|\bbypass permissions\b|\b(?:auto[ -]accept|accept all) edits\b/i;

function questionDialog(d: Dialog): boolean {
  return d.multi || d.options.some((o) => QUESTION_OPTION_RE.test(o.label)) || QUESTION_TEXT_RE.test(d.text.replace(/\s+/g, " "));
}

// Wording alone is not permission evidence: "Do you want to create another
// example?" is an ordinary decision. Require a known operational UI context.
// This also distinguishes an unreadable OpenCode selection from a question.
export function isPermissionDialog(d: Dialog): boolean {
  if (questionDialog(d)) return false;
  const text = d.text.replace(/\s+/g, " ");
  const context = /^(?:Bash command|Create file|Edit file|Delete file|Overwrite file)\s*$/im.test(d.text)
    || /\b(?:run this command|write to this file|allow command|run a dynamic workflow)\?/i.test(text)
    || /\bWould you like to (?:run the following command|make the following edits)\?/i.test(text)
    || /\bClaude has written up a plan and is ready to execute\b/i.test(text)
    || /\bPermission required\b|\bDangerous command:\s.*\bAllow\?/i.test(text);
  return context && PERMISSION_TEXT_RE.test(text)
    && d.options.some((o) => DECLINE_RE.test(o.label) || o.free_text)
    && d.options.some((o) => APPROVE_RE.test(o.label));
}

export function goAhead(d: Dialog, options: { includeGated?: boolean } = {}): GoAhead | null {
  const text = d.text.replace(/\s+/g, " ");
  const labels = d.options.map((o) => o.label);
  const find = (re: RegExp) => d.options.find((o) => re.test(o.label))?.n ?? null;
  if (questionDialog(d)) return null;
  if (TRUST_TEXT_RE.test(text)) {
    const n = find(TRUST_OPTION_RE);
    return n ? { kind: "trust", option: n } : null;
  }
  // Codex at startup: an update, or a model about to retire.
  if (labels.some((l) => /^update now\b/i.test(l))) {
    const n = find(/^skip\b/i);
    return n ? { kind: "notice", option: n } : null;
  }
  if (labels.some((l) => /^try new model\b/i.test(l))) {
    const n = find(/^use existing model\b/i);
    return n ? { kind: "notice", option: n } : null;
  }
  if (!isPermissionDialog(d)) return null;
  // A push, merge, deletion or deploy is the owner's call, whatever the menu looks like.
  if (!options.includeGated && gatedBy(d.text)) return null;
  const n = d.options.find((o) => APPROVE_RE.test(o.label) && !PERSIST_RE.test(d.optionText?.[o.n - 1] ?? o.label) && d.keys[o.n - 1]?.length)?.n;
  return n ? { kind: "permission", option: n } : null;
}
