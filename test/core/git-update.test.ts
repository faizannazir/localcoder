import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyGitUpdate, checkForGitUpdates } from "../../src/cli/update";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function setupGitFixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), "lc-git-update-"));
  const remoteDir = path.join(base, "remote.git");
  const upstreamWork = path.join(base, "upstream");
  const localClone = path.join(base, "local");
  const cachePath = path.join(base, "cache", "update-check.json");

  execFileSync("git", ["init", "--bare", "-b", "main", remoteDir], { stdio: "ignore" });
  execFileSync("git", ["clone", remoteDir, upstreamWork], { stdio: "ignore" });
  writeFileSync(path.join(upstreamWork, "version.txt"), "v1\n");
  git(upstreamWork, "add", "version.txt");
  git(upstreamWork, "commit", "-m", "initial commit");
  git(upstreamWork, "push", "-u", "origin", "main");

  execFileSync("git", ["clone", remoteDir, localClone], { stdio: "ignore" });

  return {
    base,
    remoteDir,
    upstreamWork,
    localClone,
    cachePath,
    pushUpstreamCommit: (content: string, msg: string) => {
      writeFileSync(path.join(upstreamWork, "version.txt"), content);
      git(upstreamWork, "add", "version.txt");
      git(upstreamWork, "commit", "-m", msg);
      git(upstreamWork, "push", "origin", "main");
    },
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test("checkForGitUpdates detects up_to_date, update_available (ls-remote & fetch), caching, and disabled mode", async () => {
  const f = setupGitFixture();
  try {
    const clean = await checkForGitUpdates({ repoDir: f.localClone, cachePath: f.cachePath, force: true });
    assert.equal(clean.status, "up_to_date");
    assert.equal(clean.cached, false);

    // Repeated non-forced check should hit cache
    const cached = await checkForGitUpdates({ repoDir: f.localClone, cachePath: f.cachePath });
    assert.equal(cached.status, "up_to_date");
    assert.equal(cached.cached, true);

    // Push a new commit to the bare remote
    f.pushUpstreamCommit("v2\n", "feat: add v2");

    // Disabled env var skips check
    const disabled = await checkForGitUpdates({
      repoDir: f.localClone,
      cachePath: f.cachePath,
      env: { ...process.env, LOCALCODER_NO_UPDATE_CHECK: "1" },
    });
    assert.equal(disabled.status, "disabled");

    // Fast ls-remote forced check detects update_available
    const fast = await checkForGitUpdates({ repoDir: f.localClone, cachePath: f.cachePath, force: true, fetch: false });
    assert.equal(fast.status, "update_available");
    assert.notEqual(fast.currentSha, fast.remoteSha);

    // Full fetch check reports behind count and commit subject
    const full = await checkForGitUpdates({ repoDir: f.localClone, cachePath: f.cachePath, force: true, fetch: true });
    assert.equal(full.status, "update_available");
    assert.equal(full.behind, 1);
    assert.ok(full.commits?.some((c) => c.includes("feat: add v2")));
  } finally {
    f.cleanup();
  }
});

test("applyGitUpdate refuses dirty trees, fast-forwards clean trees, and refreshes cache", async () => {
  const f = setupGitFixture();
  try {
    f.pushUpstreamCommit("v2\n", "feat: upstream v2");

    // Dirty tree must be refused safely
    writeFileSync(path.join(f.localClone, "dirty.txt"), "local change\n");
    const dirtyRes = await applyGitUpdate({ repoDir: f.localClone, cachePath: f.cachePath, skipBuild: true, skipInstall: true });
    assert.equal(dirtyRes.ok, false);
    assert.match(dirtyRes.message, /uncommitted changes/i);
    assert.equal(readFileSync(path.join(f.localClone, "version.txt"), "utf8"), "v1\n");

    // Clean tree fast-forwards cleanly
    rmSync(path.join(f.localClone, "dirty.txt"));
    const okRes = await applyGitUpdate({ repoDir: f.localClone, cachePath: f.cachePath, skipBuild: true, skipInstall: true });
    assert.equal(okRes.ok, true, okRes.message);
    assert.equal(readFileSync(path.join(f.localClone, "version.txt"), "utf8"), "v2\n");

    const after = await checkForGitUpdates({ repoDir: f.localClone, cachePath: f.cachePath });
    assert.equal(after.status, "up_to_date");
    assert.equal(after.cached, true);
  } finally {
    f.cleanup();
  }
});

test("checkForGitUpdates reports not_git_repo for non-git directories", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lc-no-git-"));
  try {
    const res = await checkForGitUpdates({ repoDir: dir, force: true });
    assert.equal(res.status, "not_git_repo");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
