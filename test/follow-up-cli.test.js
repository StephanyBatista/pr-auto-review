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

function scenario({ dir, mutate = () => {}, decisions = [], dryRun = false, reviewState = "CHANGES_REQUESTED" }) {
  const cfg = path.join(dir, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repositories: [fixture.repo] }));
  const f = structuredClone(fixture);
  mutate(f);
  const context = normalizeReviewContext(f);
  const out = { submitted: [], resolved: [], followUps: 0, ocrCalls: 0 };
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
      return JSON.stringify({ version: 1, resolutions: decisions });
    },
    resolveReviewThread: async id => out.resolved.push(id),
    submitPrReview: async (_repo, _number, payload) => out.submitted.push(payload),
    log: () => {},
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
  assert.equal(readState(dir).reviewed["example-org/example#7"].event, "APPROVE");
});

test("follow-up sends only open bot threads to the LLM, resolves the proven ones and approves", async t => {
  const dir = setup(t);
  const r = await scenario({ dir, mutate: f => { f.threads[0].isResolved = false; }, decisions: [resolveT1] });
  assert.equal(r.ocrCalls, 0);
  assert.deepEqual(r.openThreads, ["thread:T1"]);
  assert.deepEqual(r.resolved, ["T1"]);
  assert.equal(r.submitted[0].event, "APPROVE");
  assert.equal(readState(dir).reviewed["example-org/example#7"].event, "APPROVE");
});

test("follow-up stays silent when a thread is still open and skips the LLM on the next run", async t => {
  const dir = setup(t);
  const mutate = f => { f.threads[0].isResolved = false; };
  const first = await scenario({ dir, mutate, decisions: [stillOpenT1] });
  assert.equal(first.followUps, 1);
  assert.deepEqual(first.submitted, []);
  assert.deepEqual(first.resolved, []);
  const second = await scenario({ dir, mutate, decisions: [stillOpenT1] });
  assert.equal(second.followUps, 0);
  assert.deepEqual(second.submitted, []);
});

test("follow-up in dry-run calls the LLM but resolves, approves and writes nothing", async t => {
  const dir = setup(t);
  const r = await scenario({ dir, dryRun: true, mutate: f => { f.threads[0].isResolved = false; }, decisions: [resolveT1] });
  assert.equal(r.followUps, 1);
  assert.deepEqual(r.resolved, []);
  assert.deepEqual(r.submitted, []);
  assert.deepEqual(readState(dir).reviewed, {});
});

test("follow-up never approves a changes-requested PR without a bot critical/high thread", async t => {
  const r = await scenario({ dir: setup(t), mutate: f => { f.inlineComments[0].body = "[MEDIUM] Prior issue"; } });
  assert.equal(r.followUps, 0);
  assert.equal(r.ocrCalls, 0);
  assert.deepEqual(r.submitted, []);
});
