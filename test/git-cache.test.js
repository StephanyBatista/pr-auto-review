import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  repoCacheDir,
  preparePrCheckout,
  buildReviewPrompt,
  runPiReview,
  SKILL_PATH,
} from "../src/git-cache.js";

test("repoCacheDir maps owner/repo into isolated cache path", () => {
  assert.equal(
    repoCacheDir("/tmp/state", "example-org/payments-api"),
    "/tmp/state/cache/example-org__payments-api"
  );
});

test("preparePrCheckout clones when missing, force-fetches PR ref, detaches HEAD, and returns diff", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-cache-"));
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd });
    if (cmd === "gh" && args[0] === "repo") {
      fs.mkdirSync(path.join(args[3], ".git"), { recursive: true });
    }
    if (cmd === "git" && args.includes("diff")) {
      return { stdout: "diff --git a/x.js b/x.js\n+++ b/x.js\n@@ -1 +1 @@\n+hi\n" };
    }
    return { stdout: "" };
  };

  const result = await preparePrCheckout({
    stateDir,
    repo: "example-org/review-service",
    prNumber: 9,
    baseRefName: "main",
    exec,
  });

  assert.equal(result.workDir, path.join(stateDir, "cache", "example-org__review-service"));
  assert.equal(calls[0].cmd, "gh");
  assert.deepEqual(calls[0].args.slice(0, 3), ["repo", "clone", "example-org/review-service"]);
  assert.ok(calls.some((c) => c.cmd === "git" && c.args.includes("+pull/9/head:refs/pr/9")));
  assert.ok(calls.some((c) => c.cmd === "git" && c.args.includes("--detach") && c.args.includes("refs/pr/9")));
  assert.match(result.diffText, /diff --git/);
});

test("runPiReview passes the selected model explicitly with the review skill", async () => {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { stdout: '```json\n{"summary":"ok","findings":[]}\n```' };
  };
  const prompt = buildReviewPrompt({
    repo: "example-org/payments-api",
    pr: { number: 3, title: "Fix bug", body: "Details" },
    baseRefName: "main",
  });
  assert.match(prompt, /origin\/main/);
  assert.match(prompt, /"findings"/);

  const out = await runPiReview({ workDir: "/tmp/work", prompt, model: "github-copilot/gpt-6.2-sol", timeoutMs: 60_000, exec });
  assert.equal(calls[0].args[calls[0].args.indexOf("--model") + 1], "github-copilot/gpt-6.2-sol");
  assert.equal(calls[0].cmd, "pi");
  assert.ok(calls[0].args.includes("-p"));
  assert.ok(calls[0].args.includes("--no-session"));
  assert.ok(calls[0].args.includes(SKILL_PATH));
  assert.equal(calls[0].opts.cwd, "/tmp/work");
  assert.match(out, /findings/);

  await runPiReview({ workDir: "/tmp/work", prompt, model: "anthropic/claude-opus-5-5", exec });
  assert.equal(calls[1].args[calls[1].args.indexOf("--model") + 1], "anthropic/claude-opus-5-5");
});
