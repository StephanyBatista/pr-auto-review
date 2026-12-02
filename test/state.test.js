import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadReposConfig,
  readState,
  writeState,
  isCommitReviewed,
  markCommitReviewed,
  acquireLock,
  releaseLock,
} from "../src/state.js";

test("loadReposConfig validates repositories and defaults to direct Copilot", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-state-"));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: ["example-org/payments-api"] }));
  assert.deepEqual(loadReposConfig(cfg), {
    repositories: ["example-org/payments-api"],
    model: "github-copilot/gpt-6.2-sol",
  });

  const badCfg = path.join(dir, "bad.json");
  fs.writeFileSync(badCfg, JSON.stringify({ repositories: ["invalid-repo-name"] }));
  assert.throws(() => loadReposConfig(badCfg), /owner\/repo/i);
});

test("loadReposConfig reads a configurable provider/model", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-model-"));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({
    repositories: ["org/repo"],
    model: "anthropic/claude-opus-5-5",
  }));
  assert.equal(loadReposConfig(cfg).model, "anthropic/claude-opus-5-5");
});

test("loadReposConfig rejects invalid model values", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-model-"));
  const cfg = path.join(dir, "repos.json");
  for (const model of ["", "  ", 42, null, "model-without-provider"]) {
    fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/repo"], model }));
    assert.throws(() => loadReposConfig(cfg), /model/i);
  }
});

test("state tracks reviewed PR by exact headSha and re-enables on new push", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-state-"));
  const state = readState(dir);
  assert.equal(isCommitReviewed(state, "example-org/payments-api", 12, "sha1"), false);
  markCommitReviewed(state, "example-org/payments-api", 12, "sha1", "REQUEST_CHANGES");
  writeState(dir, state);

  const reloaded = readState(dir);
  assert.equal(isCommitReviewed(reloaded, "example-org/payments-api", 12, "sha1"), true);
  assert.equal(isCommitReviewed(reloaded, "example-org/payments-api", 12, "sha2"), false);
});

test("acquireLock blocks when held by a live PID and reclaims dead or stale locks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-lock-"));
  const first = acquireLock(dir, { pid: 1111, nowMs: 1_000, isPidAlive: () => true });
  assert.equal(first.acquired, true);

  const blocked = acquireLock(dir, { pid: 2222, nowMs: 2_000, isPidAlive: () => true });
  assert.equal(blocked.acquired, false);

  const reclaimedDead = acquireLock(dir, { pid: 3333, nowMs: 3_000, isPidAlive: () => false });
  assert.equal(reclaimedDead.acquired, true);

  const reclaimedStale = acquireLock(dir, {
    pid: 4444,
    nowMs: 3_000 + 31 * 60_000,
    maxAgeMs: 30 * 60_000,
    isPidAlive: () => true,
  });
  assert.equal(reclaimedStale.acquired, true);

  releaseLock(reclaimedStale.lockPath);
  assert.equal(fs.existsSync(reclaimedStale.lockPath), false);
});
