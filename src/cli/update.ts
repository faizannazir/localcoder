import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { installRoot, userDataDir } from "../util/paths";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const INTERACTIVE_COMMANDS = new Set<string | undefined>([
  "chat",
  "agent",
  "orchestrate",
  "doctor",
  "index",
  "search",
  "symbols",
  "context",
  "models",
  "serve",
  "start",
  "status",
  "help",
  undefined,
]);

export type UpdateStatus =
  | "up_to_date"
  | "update_available"
  | "ahead"
  | "diverged"
  | "not_git_repo"
  | "disabled"
  | "offline_or_error";

export interface UpdateCheckOptions {
  repoDir?: string;
  cachePath?: string;
  force?: boolean;
  fetch?: boolean;
  remote?: string;
  branch?: string;
  timeoutMs?: number;
  ttlMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface UpdateCheckResult {
  status: UpdateStatus;
  currentSha?: string;
  remoteSha?: string;
  remote?: string;
  branch?: string;
  ahead?: number;
  behind?: number;
  dirty?: boolean;
  commits?: string[];
  cached?: boolean;
  message: string;
}

export interface ApplyUpdateOptions {
  repoDir?: string;
  cachePath?: string;
  remote?: string;
  branch?: string;
  skipBuild?: boolean;
  skipInstall?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface ApplyUpdateResult {
  ok: boolean;
  beforeSha?: string;
  afterSha?: string;
  message: string;
}

interface UpdateCacheEntry {
  checkedAt: number;
  status: UpdateStatus;
  currentSha: string;
  remoteSha?: string;
  remote: string;
  branch: string;
  ahead?: number;
  behind?: number;
  commits?: string[];
}

function safeRefName(name: string, label: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.startsWith("-") || !/^[A-Za-z0-9._/@-]+$/.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${name}"`);
  }
  return trimmed;
}

function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" };
}

function runGit(repoDir: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): string {
  return execFileSync("git", args, {
    cwd: repoDir,
    env: gitEnv(env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    windowsHide: true,
  }).trim();
}

export function isGitCheckout(dir: string): boolean {
  return existsSync(path.join(dir, ".git"));
}

function readCache(cachePath: string): UpdateCacheEntry | null {
  try {
    if (!existsSync(cachePath)) return null;
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<UpdateCacheEntry>;
    if (typeof raw.checkedAt !== "number" || typeof raw.status !== "string" || typeof raw.currentSha !== "string") {
      return null;
    }
    return raw as UpdateCacheEntry;
  } catch {
    return null;
  }
}

function writeCache(cachePath: string, entry: UpdateCacheEntry): void {
  try {
    mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(entry, null, 2) + "\n", "utf8");
    renameSync(tmp, cachePath);
  } catch {
    // Non-fatal: cache write failure must not break CLI usage.
  }
}

function resolveRemoteAndBranch(
  repoDir: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  explicitRemote?: string,
  explicitBranch?: string
): { remote: string; branch: string; currentBranch: string } {
  const currentBranch = runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"], env, timeoutMs);
  if (explicitRemote || explicitBranch) {
    const remote = safeRefName(explicitRemote ?? "origin", "remote");
    const branch = safeRefName(explicitBranch ?? (currentBranch !== "HEAD" ? currentBranch : "main"), "branch");
    return { remote, branch, currentBranch };
  }
  try {
    const upstream = runGit(repoDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], env, timeoutMs);
    const slash = upstream.indexOf("/");
    if (slash > 0) {
      return {
        remote: safeRefName(upstream.slice(0, slash), "remote"),
        branch: safeRefName(upstream.slice(slash + 1), "branch"),
        currentBranch,
      };
    }
  } catch {
    // Fall back to origin + currentBranch/main when no tracking branch is configured.
  }
  return {
    remote: "origin",
    branch: safeRefName(currentBranch !== "HEAD" ? currentBranch : "main", "branch"),
    currentBranch,
  };
}

export async function checkForGitUpdates(opts: UpdateCheckOptions = {}): Promise<UpdateCheckResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const repoDir = opts.repoDir ?? installRoot();
  const cachePath = opts.cachePath ?? path.join(userDataDir(env), "update-check.json");

  if (!opts.force && (env.LOCALCODER_NO_UPDATE_CHECK === "1" || env.LOCALCODER_NO_UPDATE_CHECK === "true")) {
    return { status: "disabled", message: "Update checks are disabled via LOCALCODER_NO_UPDATE_CHECK." };
  }

  if (!isGitCheckout(repoDir)) {
    return { status: "not_git_repo", message: "LocalCoder is not running from a git checkout; update via your package manager or GitHub Releases." };
  }

  let currentSha = "";
  let remote = "origin";
  let branch = "main";
  let dirty = false;

  try {
    currentSha = runGit(repoDir, ["rev-parse", "HEAD"], env, timeoutMs);
    const resolved = resolveRemoteAndBranch(repoDir, env, timeoutMs, opts.remote, opts.branch);
    remote = resolved.remote;
    branch = resolved.branch;
    dirty = runGit(repoDir, ["status", "--porcelain"], env, timeoutMs).length > 0;
  } catch (err) {
    return {
      status: "offline_or_error",
      currentSha: currentSha || undefined,
      remote,
      branch,
      dirty,
      message: `Unable to inspect local git state: ${(err as Error).message}`,
    };
  }

  if (!opts.force && !opts.fetch) {
    const cached = readCache(cachePath);
    if (
      cached &&
      cached.currentSha === currentSha &&
      cached.remote === remote &&
      cached.branch === branch &&
      now() - cached.checkedAt < ttlMs
    ) {
      return {
        status: cached.status,
        currentSha,
        remoteSha: cached.remoteSha,
        remote,
        branch,
        ahead: cached.ahead,
        behind: cached.behind,
        dirty,
        commits: cached.commits,
        cached: true,
        message: cached.status === "update_available"
          ? `Update available (${currentSha.slice(0, 7)} → ${cached.remoteSha?.slice(0, 7) ?? "remote"} on ${remote}/${branch}).`
          : cached.status === "up_to_date"
            ? `LocalCoder is up to date (${currentSha.slice(0, 7)}).`
            : `LocalCoder status: ${cached.status}.`,
      };
    }
  }

  try {
    if (opts.fetch) {
      runGit(repoDir, ["fetch", "--quiet", remote, branch], env, Math.max(timeoutMs, 15_000));
      const remoteRef = `refs/remotes/${remote}/${branch}`;
      const remoteSha = runGit(repoDir, ["rev-parse", remoteRef], env, timeoutMs);
      const counts = runGit(repoDir, ["rev-list", "--left-right", "--count", `HEAD...${remoteRef}`], env, timeoutMs);
      const [aheadStr, behindStr] = counts.split(/\s+/);
      const ahead = Number.parseInt(aheadStr, 10) || 0;
      const behind = Number.parseInt(behindStr, 10) || 0;

      let status: UpdateStatus = "up_to_date";
      let commits: string[] = [];
      let message = `LocalCoder is up to date (${currentSha.slice(0, 7)} on ${remote}/${branch}).`;

      if (behind > 0 && ahead > 0) {
        status = "diverged";
        message = `Local checkout has diverged from ${remote}/${branch} (+${ahead} ahead, -${behind} behind). Resolve manually with git.`;
      } else if (behind > 0) {
        status = "update_available";
        const logOut = runGit(repoDir, ["log", "--oneline", "-n", "10", `HEAD..${remoteRef}`], env, timeoutMs);
        commits = logOut ? logOut.split("\n").filter(Boolean) : [];
        message = `Update available: ${behind} new commit${behind === 1 ? "" : "s"} on ${remote}/${branch} (${currentSha.slice(0, 7)} → ${remoteSha.slice(0, 7)}).`;
      } else if (ahead > 0) {
        status = "ahead";
        message = `Local checkout is ${ahead} commit${ahead === 1 ? "" : "s"} ahead of ${remote}/${branch}.`;
      }

      writeCache(cachePath, { checkedAt: now(), status, currentSha, remoteSha, remote, branch, ahead, behind, commits });
      return { status, currentSha, remoteSha, remote, branch, ahead, behind, dirty, commits, cached: false, message };
    }

    // Fast read-only remote check without modifying local refs
    const lsOut = runGit(repoDir, ["ls-remote", remote, `refs/heads/${branch}`], env, timeoutMs);
    const remoteSha = lsOut.split(/\s+/)[0] || "";
    if (!remoteSha || !/^[a-f0-9]{40}$/i.test(remoteSha)) {
      return {
        status: "offline_or_error",
        currentSha,
        remote,
        branch,
        dirty,
        message: `Remote branch ${remote}/${branch} could not be resolved.`,
      };
    }

    let status: UpdateStatus;
    let message: string;
    if (remoteSha === currentSha) {
      status = "up_to_date";
      message = `LocalCoder is up to date (${currentSha.slice(0, 7)}).`;
    } else {
      let isAncestor = false;
      try {
        runGit(repoDir, ["merge-base", "--is-ancestor", remoteSha, "HEAD"], env, timeoutMs);
        isAncestor = true;
      } catch {
        isAncestor = false;
      }
      if (isAncestor) {
        status = "ahead";
        message = `Local checkout is ahead of ${remote}/${branch}.`;
      } else {
        status = "update_available";
        message = `Update available (${currentSha.slice(0, 7)} → ${remoteSha.slice(0, 7)} on ${remote}/${branch}).`;
      }
    }

    writeCache(cachePath, { checkedAt: now(), status, currentSha, remoteSha, remote, branch });
    return { status, currentSha, remoteSha, remote, branch, dirty, cached: false, message };
  } catch (err) {
    return {
      status: "offline_or_error",
      currentSha,
      remote,
      branch,
      dirty,
      message: `Unable to check remote updates (${remote}/${branch}): ${(err as Error).message}`,
    };
  }
}

export async function applyGitUpdate(opts: ApplyUpdateOptions = {}): Promise<ApplyUpdateResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const repoDir = opts.repoDir ?? installRoot();
  const cachePath = opts.cachePath ?? path.join(userDataDir(env), "update-check.json");

  if (!isGitCheckout(repoDir)) {
    return { ok: false, message: "LocalCoder is not running from a git checkout." };
  }

  let beforeSha = "";
  let remote = "origin";
  let branch = "main";
  try {
    beforeSha = runGit(repoDir, ["rev-parse", "HEAD"], env, timeoutMs);
    const resolved = resolveRemoteAndBranch(repoDir, env, timeoutMs, opts.remote, opts.branch);
    remote = resolved.remote;
    branch = resolved.branch;
    const dirty = runGit(repoDir, ["status", "--porcelain"], env, timeoutMs).length > 0;
    if (dirty) {
      return {
        ok: false,
        beforeSha,
        afterSha: beforeSha,
        message: "LocalCoder checkout has uncommitted changes. Commit or stash them before updating.",
      };
    }

    runGit(repoDir, ["pull", "--ff-only", remote, branch], env, timeoutMs);
    const afterSha = runGit(repoDir, ["rev-parse", "HEAD"], env, timeoutMs);

    const changedFiles = beforeSha !== afterSha
      ? runGit(repoDir, ["diff", "--name-only", `${beforeSha}..${afterSha}`], env, timeoutMs).split("\n").filter(Boolean)
      : [];
    const depsChanged = changedFiles.includes("package.json") || changedFiles.includes("package-lock.json");

    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    if (!opts.skipInstall && depsChanged) {
      try {
        execFileSync(npmCmd, ["ci"], { cwd: repoDir, env, stdio: "inherit", timeout: 180_000, windowsHide: true });
      } catch {
        execFileSync(npmCmd, ["install"], { cwd: repoDir, env, stdio: "inherit", timeout: 180_000, windowsHide: true });
      }
    }

    if (!opts.skipBuild) {
      execFileSync(npmCmd, ["run", "build"], { cwd: repoDir, env, stdio: "inherit", timeout: 120_000, windowsHide: true });
    }

    writeCache(cachePath, {
      checkedAt: now(),
      status: "up_to_date",
      currentSha: afterSha,
      remoteSha: afterSha,
      remote,
      branch,
      ahead: 0,
      behind: 0,
    });

    const msg = beforeSha === afterSha
      ? `Already up to date at ${afterSha.slice(0, 7)}.`
      : `Updated LocalCoder: ${beforeSha.slice(0, 7)} → ${afterSha.slice(0, 7)} on ${remote}/${branch}.`;
    return { ok: true, beforeSha, afterSha, message: msg };
  } catch (err) {
    return {
      ok: false,
      beforeSha: beforeSha || undefined,
      afterSha: beforeSha || undefined,
      message: `Update failed: ${(err as Error).message}`,
    };
  }
}

async function promptYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

export async function runUpdate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      check: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      remote: { type: "string" },
      branch: { type: "string" },
      "skip-build": { type: "boolean" },
      "skip-install": { type: "boolean" },
    },
  });

  const check = await checkForGitUpdates({
    force: true,
    fetch: true,
    remote: values.remote,
    branch: values.branch,
  });

  console.log(check.message);
  if (check.commits && check.commits.length > 0) {
    console.log("\nIncoming commits:");
    for (const c of check.commits) console.log(`  ${c}`);
    console.log("");
  }

  if (check.status === "offline_or_error" || check.status === "diverged") {
    process.exitCode = 1;
    return;
  }
  if (values.check || check.status !== "update_available") {
    return;
  }
  if (check.dirty) {
    console.error("Refusing to pull because the LocalCoder checkout has uncommitted changes.");
    process.exitCode = 1;
    return;
  }

  if (!values.yes) {
    if (!stdin.isTTY || !stdout.isTTY) {
      console.log("Non-interactive terminal detected. Re-run with `localcoder update --yes` to apply the update.");
      return;
    }
    const confirmed = await promptYesNo("Update LocalCoder now? [y/N] ");
    if (!confirmed) {
      console.log("Update skipped.");
      return;
    }
  }

  const applied = await applyGitUpdate({
    remote: check.remote,
    branch: check.branch,
    skipBuild: values["skip-build"],
    skipInstall: values["skip-install"],
  });
  console.log(applied.message);
  if (!applied.ok) {
    process.exitCode = 1;
    return;
  }
  console.log("If a background server is running, restart it with `localcoder restart`.");
}

export async function maybePromptForUpdate(command: string | undefined): Promise<void> {
  if (!INTERACTIVE_COMMANDS.has(command)) return;
  if (!stdin.isTTY || !stdout.isTTY) return;
  if (process.env.CI) return;
  if (process.env.LOCALCODER_NO_UPDATE_CHECK === "1" || process.env.LOCALCODER_NO_UPDATE_CHECK === "true") return;

  const res = await checkForGitUpdates({ fetch: false, timeoutMs: 2500 });
  if (res.status !== "update_available") return;

  console.log(`\nLocalCoder update available (${res.currentSha?.slice(0, 7) ?? "local"} → ${res.remoteSha?.slice(0, 7) ?? "remote"} on ${res.remote}/${res.branch}).`);
  if (res.dirty) {
    console.log("  (Uncommitted local changes detected; run `localcoder update` after stashing/committing.)\n");
    return;
  }
  const confirmed = await promptYesNo("Update LocalCoder from git now? [y/N] ");
  if (confirmed) {
    const applied = await applyGitUpdate({ remote: res.remote, branch: res.branch });
    console.log(applied.message + "\n");
  } else {
    console.log("  Skipped. Run `localcoder update` anytime (set LOCALCODER_NO_UPDATE_CHECK=1 to disable).\n");
  }
}
