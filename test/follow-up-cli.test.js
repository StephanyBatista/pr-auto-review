import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAutoReview } from "../src/cli.js";
import { normalizeReviewContext, createContextFile } from "../src/review-context.js";
import { readState } from "../src/state.js";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/review-context.json", import.meta.url)));
const PR = { number: 7, title: "Example", body: "", url: "u", isDraft: false, author: { login: "author" },
  headRefOid: "head", baseRefName: "main", headRefName: "f" };
const evidence = [{ path: "src/a.js", line: 21, explanation: "Null check present" }];

function scenario({ dir, mutate = () => {}, decisions = [], dryRun = false, reviewState = "CHANGES_REQUESTED", costUsd = 0.0035, model = "github-copilot/gpt-6.2-sol", malformed = false }) {
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: [fixture.repo] }));
  const f = structuredClone(fixture);
  mutate(f);
  const context = normalizeReviewContext(f);
  const out = { submitted: [], resolved: [], logs: [], followUps: 0, ocrCalls: 0, repairs: 0 };
  return runAutoReview({ configPath: cfg, stateDir: dir, dryRun }, {
    getCurrentUser: async () => "reviewer",
    listOpenPrs: async () => [PR],
    getPrState: async () => ({ state: "OPEN", isDraft: false, headRefOid: PR.headRefOid }),
    getLastUserReview: async () => (reviewState ? { state: reviewState, commit_id: "old-commit" } : null),
    fetchReviewContext: async () => context,
    createContextFile: ctx => createContextFile(ctx, { tmpRoot: dir }),
    preparePrCheckout: async () => ({ workDir: dir, diffText: "" }),
    runPiReview: async () => { out.ocrCalls++; throw new Error("OCR must not run after the first review"); },
    runPiFollowUp: async ({ prompt }) => {
      out.followUps++;
      const contextPath = /context file at: (\S+)/.exec(prompt)[1];
      out.openThreads = JSON.parse(fs.readFileSync(contextPath, "utf8")).openThreads.map(t => t.id);
      return { output: malformed ? "not JSON" : JSON.stringify({ version: 1, resolutions: decisions }), costUsd, model };
    },
    runPiRepair: async ({ context }) => {
      out.repairs++;
      assert.deepEqual(context.openThreads.map(t => t.id), ["thread:T1"]);
      return { output: JSON.stringify({ version: 1, resolutions: decisions }), costUsd: 0.001, model };
    },
    resolveReviewThread: async id => out.resolved.push(id),
    submitPrReview: async (_repo, _number, payload) => out.submitted.push(payload),
    log: message => out.logs.push(message),
    errorLog: () => {},
  }).then(result => ({ result, ...out }));
}

const setup = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-follow-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const resolveT1 = { discussion_id: "thread:T1", decision: "resolved", rationale: "Guard added", evidence };
const stillOpenT1 = { discussion_id: "thread:T1", decision: "still_open", rationale: "Not fixed", evidence: [] };

test("follow-up approves without any LLM call when every bot critical/high thread is already resolved", async t => {
  const dir = setup(t);
  const r = await scenario({ dir });
  assert.equal(r.ocrCalls, 0);
  assert.equal(r.followUps, 0);
  assert.equal(r.submitted.length, 1);
  assert.equal(r.submitted[0].event, "APPROVE");
  assert.ok(r.submitted[0].body.endsWith("\n\nLLM spend: $0.0000 (no LLM call)"));
  assert.match(r.logs[0], /\(LLM: \$0\.0000, no LLM call\)/);
  assert.equal(r.logs.at(-1), "Total LLM spend: $0.0000 (no LLM call)");
  assert.equal(r.result.totalCostUsd, 0);
  assert.deepEqual(r.result.modelsUsed, []);
  assert.equal(readState(dir).reviewed["example-org/example#7"].event, "APPROVE");
});

test("follow-up sends only open bot threads to the LLM, resolves the proven ones and approves", async t => {
  const dir = setup(t);
  const r = await scenario({ dir, mutate: f => { f.threads[0].isResolved = false; }, decisions: [resolveT1] });
  assert.equal(r.ocrCalls, 0);
  assert.deepEqual(r.openThreads, ["thread:T1"]);
  assert.deepEqual(r.resolved, ["T1"]);
  assert.equal(r.submitted[0].event, "APPROVE");
  assert.ok(r.submitted[0].body.endsWith("\n\nLLM spend: $0.0035 (github-copilot/gpt-6.2-sol)"));
  assert.match(r.logs[0], /\(LLM: \$0\.0035, github-copilot\/gpt-6\.2-sol\)/);
  assert.equal(r.logs.at(-1), "Total LLM spend: $0.0035 (github-copilot/gpt-6.2-sol)");
  assert.equal(r.result.totalCostUsd, 0.0035);
  assert.deepEqual(r.result.modelsUsed, ["github-copilot/gpt-6.2-sol"]);
  assert.equal(readState(dir).reviewed["example-org/example#7"].event, "APPROVE");
});

test("follow-up stays silent on GitHub when a thread is still open, logs cost locally, and skips the LLM on the next run", async t => {
  const dir = setup(t);
  const mutate = f => { f.threads[0].isResolved = false; };
  const first = await scenario({ dir, mutate, decisions: [stillOpenT1], costUsd: 0.002 });
  assert.equal(first.followUps, 1);
  assert.deepEqual(first.submitted, []);
  assert.deepEqual(first.resolved, []);
  assert.match(first.logs[0], /\(LLM: \$0\.0020, github-copilot\/gpt-6\.2-sol\)/);
  assert.equal(first.logs.at(-1), "Total LLM spend: $0.0020 (github-copilot/gpt-6.2-sol)");
  const second = await scenario({ dir, mutate, decisions: [stillOpenT1], costUsd: 0.002 });
  assert.equal(second.followUps, 0);
  assert.deepEqual(second.submitted, []);
  assert.deepEqual(second.logs, []);
});

test("follow-up in dry-run calls the LLM but resolves, approves and writes nothing", async t => {
  const dir = setup(t);
  const r = await scenario({ dir, dryRun: true, mutate: f => { f.threads[0].isResolved = false; }, decisions: [resolveT1] });
  assert.equal(r.followUps, 1);
  assert.deepEqual(r.resolved, []);
  assert.deepEqual(r.submitted, []);
  assert.match(r.logs[0], /\[dry-run\].*\(LLM: \$0\.0035, github-copilot\/gpt-6\.2-sol\)/);
  assert.equal(r.logs.at(-1), "Total LLM spend: $0.0035 (github-copilot/gpt-6.2-sol)");
  assert.deepEqual(readState(dir).reviewed, {});
});

for (const proven of [true, false]) {
  test(`follow-up repairs malformed JSON and ${proven ? "resolves only with evidence" : "rejects resolution without evidence"}`, async t => {
    const r = await scenario({ dir: setup(t), malformed: true,
      mutate: f => { f.threads[0].isResolved = false; },
      decisions: [{ ...resolveT1, evidence: proven ? evidence : [] }] });
    assert.equal(r.followUps, 1);
    assert.equal(r.repairs, 1);
    assert.equal(r.result.ok, proven);
    assert.deepEqual(r.resolved, proven ? ["T1"] : []);
    assert.equal(r.submitted.length, proven ? 1 : 0);
    assert.ok(Math.abs(r.result.totalCostUsd - 0.0045) < 1e-9);
  });
}

test("follow-up never approves a changes-requested PR without a bot critical/high thread", async t => {
  const r = await scenario({ dir: setup(t), mutate: f => { f.inlineComments[0].body = "[MEDIUM] Prior issue"; } });
  assert.equal(r.followUps, 0);
  assert.equal(r.ocrCalls, 0);
  assert.deepEqual(r.submitted, []);
  assert.equal(r.logs.length, 1);
  assert.match(r.logs[0], /ignorado$/);
});
