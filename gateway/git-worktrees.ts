// Worktrees made, listed and removed with git itself. list_worktrees answers:
//   {type, source: {repo_key, repo_name, repo_root, source_checkout_path},
//    worktrees: [{path, branch, is_bare, is_detached, is_prunable, is_linked_worktree, label}]}

import { basename, resolve } from "node:path";
import { GatewayError, type GatewayConfig } from "./config.ts";
import { childEnv, findBinary, runProcess } from "./process.ts";

export interface Worktree { path: string; branch: string | null; is_bare: boolean; is_detached: boolean; is_prunable: boolean; is_linked_worktree: boolean; label: string }

// As gitSummary runs it: no index.lock while an agent commits, and no fsmonitor a repo's config could start.
async function git(cfg: GatewayConfig, cwd: string, args: string[], timeoutMs = 20_000) {
  const bin = findBinary("git", cfg);
  if (!bin) throw new GatewayError("git_unavailable", "git is not installed on this machine");
  return runProcess([bin, "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args], { cwd, env: childEnv(cfg), timeoutMs, maxBytes: 2_000_000 });
}

// `git worktree list --porcelain`: a "worktree <path>" line opens each entry, the main one first.
export function parseWorktrees(porcelain: string): Worktree[] {
  const out: Worktree[] = [];
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      const path = line.slice("worktree ".length);
      out.push({ path, branch: null, is_bare: false, is_detached: false, is_prunable: false, is_linked_worktree: out.length > 0, label: basename(path) });
      continue;
    }
    const w = out.at(-1);
    if (!w) continue;
    if (line.startsWith("branch ")) w.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    else if (line === "bare") w.is_bare = true;
    else if (line === "detached") w.is_detached = true;
    else if (line === "prunable" || line.startsWith("prunable ")) w.is_prunable = true;
  }
  return out;
}

export async function listWorktrees(cfg: GatewayConfig, cwd: string) {
  const res = await git(cfg, cwd, ["worktree", "list", "--porcelain"]);
  if (res.exit_code !== 0) throw new GatewayError("not_a_repo", `${cwd} is not a git repository: ${res.stderr.trim().slice(-200)}`);
  const worktrees = parseWorktrees(res.stdout);
  const common = await git(cfg, cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((r) => (r.exit_code === 0 ? r.stdout.trim() : ""), () => "");
  const root = worktrees[0]?.path ?? cwd;
  return {
    type: "worktree_list",
    source: { repo_key: common || resolve(root, ".git"), repo_name: basename(root), repo_root: root, source_checkout_path: cwd },
    worktrees,
  };
}

// The branch checked out at path, as git worktree add makes it: a local branch as it is, one only a
// remote has tracked from there (git's own guess), and a new one from HEAD.
export async function addWorktree(cfg: GatewayConfig, cwd: string, branch: string, path: string): Promise<Worktree> {
  const has = async (args: string[]) => (await git(cfg, cwd, args)).exit_code === 0;
  const local = await has(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  const remote = !local && (await git(cfg, cwd, ["for-each-ref", "--count=1", "--format=%(refname)", `refs/remotes/*/${branch}`])).stdout.trim() !== "";
  const res = await git(cfg, cwd, local || remote ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path], 120_000);
  if (res.exit_code !== 0) throw new GatewayError("worktree_failed", res.stderr.trim().slice(-300) || "git worktree add failed");
  return { path, branch, is_bare: false, is_detached: false, is_prunable: false, is_linked_worktree: true, label: basename(path) };
}

// The linked worktree that holds `dir`, removed with git from its main checkout. Never
// forced: a worktree with changes or untracked files stays, and git says why.
export async function removeWorktree(cfg: GatewayConfig, dir: string): Promise<Worktree> {
  const top = await git(cfg, dir, ["rev-parse", "--show-toplevel"]);
  if (top.exit_code !== 0) throw new GatewayError("not_a_repo", `${dir} is not in a git worktree`);
  const path = top.stdout.trim();
  const { worktrees } = await listWorktrees(cfg, path);
  const w = worktrees.find((x) => x.path === path);
  if (!w?.is_linked_worktree) throw new GatewayError("not_a_worktree", `${path} is the repository's main checkout, not a linked worktree`);
  const res = await git(cfg, worktrees[0]!.path, ["worktree", "remove", path], 60_000);
  if (res.exit_code !== 0) throw new GatewayError("worktree_failed", res.stderr.trim().slice(-300) || "git worktree remove failed");
  return w;
}
