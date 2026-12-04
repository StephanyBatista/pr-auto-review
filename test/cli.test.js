import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, runAutoReview as runActualAutoReview } from "../src/cli.js";
import { normalizeReviewContext } from "../src/review-context.js";

// External GitHub boundaries are controlled; the real CLI/context/payload logic still runs.
function runAutoReview(opts, deps) {
  return runActualAutoReview(opts, {
    runPiRepair: async () => { throw new Error("Repair unavailable in this fixture"); },
    fetchReviewContext: async (repo, prNumber) => normalizeReviewContext({
      repo, prNumber, inlineComments: [], threads: [], reviews: [], conversationComments: [],
    }),
    getPrState: async (repo, number) => {
      const pr = (await deps.listOpenPrs(repo)).find(pr => pr.number === number);
      return { state: "OPEN", isDraft: pr.isDraft, headRefOid: pr.headRefOid };
    },
    ...deps,
  });
}
import { acquireLock, readState } from "../src/state.js";

test("parseArgs parses --dry-run, --repo, --pr, --config, --state-dir", () => {
  const opts = parseArgs(["--dry-run", "--repo", "org/a", "--pr", "12", "--config", "/tmp/c.json", "--state-dir", "/tmp/s"]);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.repoFilter, "org/a");
  assert.equal(opts.prFilter, 12);
  assert.equal(opts.configPath, "/tmp/c.json");
  assert.equal(opts.stateDir, "/tmp/s");
});

test("runAutoReview posts review and persists state on valid pi output, and never approves or persists on invalid output", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-cli-"));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/repo"] }));

  const submitted = [];
  const result = await runAutoReview(
    { configPath: cfg, stateDir: dir, dryRun: false },
    {
      getCurrentUser: async () => "ExampleReviewer",
      listOpenPrs: async () => [
        { number: 1, title: "Good PR", body: "", url: "u1", isDraft: false, author: { login: "alice" }, headRefOid: "sha1", baseRefName: "main", headRefName: "f1" },
        { number: 2, title: "Broken Pi PR", body: "", url: "u2", isDraft: false, author: { login: "bob" }, headRefOid: "sha2", baseRefName: "main", headRefName: "f2" },
      ],
      getLastUserReview: async () => null,
      preparePrCheckout: async () => ({
        workDir: dir,
        diffText: "diff --git a/a.js b/a.js\n+++ b/a.js\n@@ -1,1 +1,2 @@\n line1\n+line2\n",
      }),
      runPiReview: async ({ prompt }) => {
        if (prompt.includes("PR #1")) {
          return {
            output: '```json\n{"version":2,"summary":"Clean","findings":[],"assessments":[]}\n```',
            costUsd: 0.01,
            model: "github-copilot/gpt-6.2-sol",
          };
        }
        return {
          output: "not valid json output",
          costUsd: 0.005,
          model: "github-copilot/gpt-6.2-sol",
        };
      },
      submitPrReview: async (repo, prNumber, payload) => {
        submitted.push({ repo, prNumber, payload });
      },
      log: () => {},
      errorLog: () => {},
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.reviewed, 1);
  assert.ok(Math.abs(result.totalCostUsd - 0.015) < 1e-9);
  assert.deepEqual(result.modelsUsed, ["github-copilot/gpt-6.2-sol"]);
  assert.equal(result.errors.length, 1);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].prNumber, 1);
  assert.equal(submitted[0].payload.event, "APPROVE");
  assert.ok(submitted[0].payload.body.endsWith("\n\nLLM spend: $0.0100 (github-copilot/gpt-6.2-sol)"));

  const state = readState(dir);
  assert.equal(state.reviewed["org/repo#1"].headSha, "sha1");
  assert.equal(state.reviewed["org/repo#2"], undefined);
});

test("runAutoReview dry-run uses the configured model without posting or writing state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-dry-"));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({
    repositories: ["org/repo"],
    model: "github-copilot/gpt-6.2-sol",
  }));

  let reviewModel;
  let submitCalled = false;
  const result = await runAutoReview(
    { configPath: cfg, stateDir: dir, dryRun: true },
    {
      getCurrentUser: async () => "ExampleReviewer",
      listOpenPrs: async () => [
        { number: 5, title: "Test", body: "", url: "u", isDraft: false, author: { login: "alice" }, headRefOid: "sha5", baseRefName: "main", headRefName: "f" },
      ],
      getLastUserReview: async () => null,
      preparePrCheckout: async () => ({ workDir: dir, diffText: "" }),
      runPiReview: async ({ model }) => {
        reviewModel = model;
        return {
          output: '```json\n{"version":2,"summary":"ok","findings":[],"assessments":[]}\n```',
          costUsd: 0.02,
          model,
        };
      },
      submitPrReview: async () => {
        submitCalled = true;
      },
      log: () => {},
      errorLog: () => {},
    }
  );
  assert.equal(result.ok, true);
  assert.equal(result.reviewed, 1);
  assert.equal(submitCalled, false);
  assert.equal(reviewModel, "github-copilot/gpt-6.2-sol");
  assert.deepEqual(readState(dir).reviewed, {});
});

for (const scenario of [
  { name: "approval", findings: [], dryRun: false, expected: "org/repo#7: APROVADO" },
  { name: "medium comment without blocker", findings: [{ path: "a.js", severity: "medium", content: "Minor detail" }], dryRun: false, expected: "org/repo#7: APROVADO" },
  {
    name: "requested changes",
    findings: [{ path: "a.js", severity: "high", content: "Issue details should not appear in the log" }],
    dryRun: false,
    expected: "org/repo#7: NÃO APROVADO — alterações solicitadas",
  },
  { name: "simulated approval", findings: [], dryRun: true, expected: "[dry-run] org/repo#7: SERIA APROVADO" },
  {
    name: "simulated requested changes",
    findings: [{ path: "a.js", severity: "high", content: "Issue details should not appear in the log" }],
    dryRun: true,
    expected: "[dry-run] org/repo#7: NÃO SERIA APROVADO — alterações seriam solicitadas",
  },
  { name: "submission error", findings: [], dryRun: false, failSubmission: true },
]) {
  test(`runAutoReview logs only the final result for ${scenario.name}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-result-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cfg = path.join(dir, "repos.json");
    fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/repo"] }));
    const messages = [];
    const errors = [];

    const result = await runAutoReview(
      { configPath: cfg, stateDir: dir, dryRun: scenario.dryRun },
      {
        getCurrentUser: async () => "ExampleReviewer",
        listOpenPrs: async () => [{
          number: 7, title: "PR title", body: "", url: "https://github.com/org/repo/pull/7",
          isDraft: false, author: { login: "alice" }, headRefOid: "sha7",
          baseRefName: "main", headRefName: "feature",
        }],
        getLastUserReview: async () => null,
        preparePrCheckout: async () => ({ workDir: dir, diffText: "" }),
        runPiReview: async () => ({
          output: JSON.stringify({ version: 2, summary: "Review details", assessments: [], findings: scenario.findings.map(f => ({ ...f, classification: "new", rationale: "New issue", evidence: [{ path: f.path, line: 1, explanation: "Code evidence" }] })) }),
          costUsd: 0.0125,
          model: "github-copilot/gpt-6.2-sol",
        }),
        submitPrReview: async () => {
          assert.equal(scenario.dryRun, false);
          assert.deepEqual(messages, [], "Do not log an approval before GitHub accepts it");
          if (scenario.failSubmission) throw new Error("GitHub unavailable");
        },
        log: (message) => messages.push(message),
        errorLog: (message) => errors.push(message),
      }
    );

    assert.equal(result.ok, !scenario.failSubmission);
    assert.deepEqual(
      messages,
      scenario.expected
        ? [`${scenario.expected} (LLM: $0.0125, github-copilot/gpt-6.2-sol)`, "Total LLM spend: $0.0125 (github-copilot/gpt-6.2-sol)"]
        : ["Total LLM spend: $0.0125 (github-copilot/gpt-6.2-sol)"]
    );
    if (scenario.failSubmission) {
      assert.equal(errors.length, 1);
      assert.match(errors[0], /GitHub unavailable/);
      assert.deepEqual(readState(dir).reviewed, {});
    } else {
      assert.deepEqual(errors, []);
    }
  });
}

for (const failSecond of [false, true]) {
  const name = failSecond
    ? "runAutoReview continues the sequential PR loop after a review fails"
    : "runAutoReview reviews all eligible PRs one at a time";
  test(name, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-loop-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cfg = path.join(dir, "repos.json");
    fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/repo"] }));
    const events = [];
    let active = 0;
    let maxActive = 0;

    const result = await runAutoReview(
      { configPath: cfg, stateDir: dir, dryRun: false },
      {
        getCurrentUser: async () => "ExampleReviewer",
        listOpenPrs: async () => [1, 2, 3].map(number => ({
          number, title: `PR ${number}`, body: "", url: `https://github.com/org/repo/pull/${number}`,
          isDraft: false, author: { login: "alice" }, headRefOid: `sha${number}`,
          baseRefName: "main", headRefName: `feature-${number}`,
        })),
        getLastUserReview: async () => null,
        preparePrCheckout: async ({ prNumber }) => {
          events.push(`checkout:${prNumber}`);
          return { workDir: path.join(dir, String(prNumber)), diffText: "" };
        },
        runPiReview: async ({ workDir }) => {
          const number = path.basename(workDir);
          events.push(`start:${number}`);
          maxActive = Math.max(maxActive, ++active);
          await new Promise(resolve => setImmediate(resolve));
          active--;
          events.push(`end:${number}`);
          if (failSecond && number === "2") throw new Error("Review failed");
          return {
            output: JSON.stringify({ version: 2, summary: "Reviewed", findings: [], assessments: [] }),
            costUsd: 0.01,
            model: "github-copilot/gpt-6.2-sol",
          };
        },
        submitPrReview: async (_repo, number) => {
          events.push(`submit:${number}`);
        },
        log: () => {},
        errorLog: () => {},
      }
    );

    assert.equal(maxActive, 1);
    assert.deepEqual(events, failSecond ? [
      "checkout:1", "start:1", "end:1", "submit:1",
      "checkout:2", "start:2", "end:2",
      "checkout:3", "start:3", "end:3", "submit:3",
    ] : [
      "checkout:1", "start:1", "end:1", "submit:1",
      "checkout:2", "start:2", "end:2", "submit:2",
      "checkout:3", "start:3", "end:3", "submit:3",
    ]);
    assert.equal(result.reviewed, failSecond ? 2 : 3);
    assert.equal(result.errors.length, failSecond ? 1 : 0);
    assert.equal(result.ok, !failSecond);
    assert.deepEqual(Object.keys(readState(dir).reviewed), failSecond
      ? ["org/repo#1", "org/repo#3"]
      : ["org/repo#1", "org/repo#2", "org/repo#3"]);
  });
}

test("runAutoReview skips cleanly when another live process holds the lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-locked-"));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/repo"] }));
  acquireLock(dir, { pid: process.pid });

  const result = await runAutoReview(
    { configPath: cfg, stateDir: dir, dryRun: false },
    { log: () => {}, errorLog: () => {} }
  );
  assert.equal(result.ok, true);
  assert.equal(result.skippedLock, true);
  assert.equal(result.reviewed, 0);
});

test("runAutoReview continues to remaining repos when checking existing reviews fails for one repo", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-err-"));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/bad", "org/good"] }));

  const submitted = [];
  const result = await runAutoReview(
    { configPath: cfg, stateDir: dir, dryRun: false },
    {
      getCurrentUser: async () => "ExampleReviewer",
      listOpenPrs: async (repo) => [
        { number: 1, title: repo, body: "", url: "u", isDraft: false, author: { login: "alice" }, headRefOid: "sha1", baseRefName: "main", headRefName: "f" },
      ],
      getLastUserReview: async (repo) => {
        if (repo === "org/bad") throw new Error("network timeout");
        return false;
      },
      preparePrCheckout: async () => ({ workDir: dir, diffText: "" }),
      runPiReview: async () => ({
        output: '```json\n{"version":2,"summary":"ok","findings":[],"assessments":[]}\n```',
        costUsd: 0.01,
        model: "github-copilot/gpt-6.2-sol",
      }),
      submitPrReview: async (repo, prNumber, payload) => submitted.push({ repo, prNumber, payload }),
      log: () => {},
      errorLog: () => {},
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.reviewed, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].repo, "org/good");
});

test("runAutoReview sums cost across multiple PRs, includes cost in GitHub review body, and stays silent when no PRs run", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-cost-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/repo"] }));

  const submitted = [];
  const logs = [];
  const costs = { 1: 0.01, 2: 0.025, 3: 0.005 };
  const result = await runAutoReview(
    { configPath: cfg, stateDir: dir, dryRun: false },
    {
      getCurrentUser: async () => "ExampleReviewer",
      listOpenPrs: async () => [1, 2, 3].map((number) => ({
        number,
        title: `PR ${number}`,
        body: "",
        url: `u${number}`,
        isDraft: false,
        author: { login: "alice" },
        headRefOid: `sha${number}`,
        baseRefName: "main",
        headRefName: `f${number}`,
      })),
      getLastUserReview: async () => null,
      preparePrCheckout: async ({ prNumber }) => ({ workDir: path.join(dir, String(prNumber)), diffText: "" }),
      runPiReview: async ({ workDir }) => {
        const number = Number(path.basename(workDir));
        return {
          output: number === 3
            ? "invalid json"
            : JSON.stringify({ version: 2, summary: "ok", findings: [], assessments: [] }),
          costUsd: costs[number],
          model: "github-copilot/gpt-6.2-sol",
        };
      },
      submitPrReview: async (_repo, prNumber, payload) => submitted.push({ prNumber, payload }),
      log: (m) => logs.push(m),
      errorLog: () => {},
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.reviewed, 2);
  assert.ok(Math.abs(result.totalCostUsd - 0.04) < 1e-9);
  assert.deepEqual(result.modelsUsed, ["github-copilot/gpt-6.2-sol"]);
  assert.ok(submitted[0].payload.body.endsWith("\n\nLLM spend: $0.0100 (github-copilot/gpt-6.2-sol)"));
  assert.ok(submitted[1].payload.body.endsWith("\n\nLLM spend: $0.0250 (github-copilot/gpt-6.2-sol)"));
  assert.equal(logs.at(-1), "Total LLM spend: $0.0400 (github-copilot/gpt-6.2-sol)");

  const emptyLogs = [];
  const emptyResult = await runAutoReview(
    { configPath: cfg, stateDir: dir, dryRun: false },
    {
      getCurrentUser: async () => "ExampleReviewer",
      listOpenPrs: async () => [],
      log: (m) => emptyLogs.push(m),
      errorLog: () => {},
    }
  );
  assert.deepEqual(emptyLogs, []);
  assert.equal(emptyResult.totalCostUsd, 0);
  assert.deepEqual(emptyResult.modelsUsed, []);
});

test("runAutoReview reports actual Pi response models and joins multiple models in the run total", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-models-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: ["org/repo"], model: "github-copilot/gpt-6.2-sol" }));

  const submitted = [];
  const logs = [];
  const models = { 1: "github-copilot/gpt-6.2-sol-2026", 2: "anthropic/claude-sonnet-4-6" };
  const result = await runAutoReview(
    { configPath: cfg, stateDir: dir, dryRun: false },
    {
      getCurrentUser: async () => "ExampleReviewer",
      listOpenPrs: async () => [1, 2].map((number) => ({
        number,
        title: `PR ${number}`,
        body: "",
        url: `u${number}`,
        isDraft: false,
        author: { login: "alice" },
        headRefOid: `sha${number}`,
        baseRefName: "main",
        headRefName: `f${number}`,
      })),
      getLastUserReview: async () => null,
      preparePrCheckout: async ({ prNumber }) => ({ workDir: path.join(dir, String(prNumber)), diffText: "" }),
      runPiReview: async ({ workDir }) => {
        const number = Number(path.basename(workDir));
        return {
          output: JSON.stringify({ version: 2, summary: "ok", findings: [], assessments: [] }),
          costUsd: 0.01,
          model: models[number],
        };
      },
      submitPrReview: async (_repo, prNumber, payload) => submitted.push({ prNumber, payload }),
      log: (m) => logs.push(m),
      errorLog: () => {},
    }
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.modelsUsed, ["github-copilot/gpt-6.2-sol-2026", "anthropic/claude-sonnet-4-6"]);
  assert.ok(submitted[0].payload.body.endsWith("\n\nLLM spend: $0.0100 (github-copilot/gpt-6.2-sol-2026)"));
  assert.ok(submitted[1].payload.body.endsWith("\n\nLLM spend: $0.0100 (anthropic/claude-sonnet-4-6)"));
  assert.equal(logs.at(-1), "Total LLM spend: $0.0200 (github-copilot/gpt-6.2-sol-2026, anthropic/claude-sonnet-4-6)");
});
