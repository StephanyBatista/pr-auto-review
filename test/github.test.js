import test from "node:test";
import assert from "node:assert/strict";
import {
  getPrState,
  getCurrentUser,
  listOpenPrs,
  getLastUserReview,
  filterEligiblePrs,
  resolveReviewThread,
  submitPrReview,
} from "../src/github.js";

test("getPrState returns open draft and head metadata", async () => {
  const state = { state: "OPEN", isDraft: false, headRefOid: "sha7" };
  assert.deepEqual(await getPrState("org/repo", 7, async () => ({ stdout: JSON.stringify(state) })), state);
  await assert.rejects(getPrState("org/repo", 7, async () => ({ stdout: "{}" })));
});

test("getLastUserReview returns the author's latest submitted review, case-insensitively", async () => {
  const exec = async () => ({
    stdout: JSON.stringify([
      [
        { user: { login: "examplereviewer" }, commit_id: "sha-1", state: "CHANGES_REQUESTED" },
        { user: { login: "otherdev" }, commit_id: "sha-2", state: "APPROVED" },
        { user: { login: "ExampleReviewer" }, commit_id: "sha-3", state: "DISMISSED" },
        { user: { login: "ExampleReviewer" }, commit_id: "sha-4", state: "COMMENTED" },
      ],
    ]),
  });
  assert.equal((await getLastUserReview("org/repo", 7, "ExampleReviewer", exec)).commit_id, "sha-4");
  assert.equal(await getLastUserReview("org/repo", 7, "nobody", exec), null);
});

test("filterEligiblePrs skips drafts and own PRs, runs OCR only without a bot review, and follows up after CHANGES_REQUESTED", async () => {
  const prs = [
    { number: 1, isDraft: true, author: { login: "alice" } },
    { number: 2, isDraft: false, author: { login: "ExampleReviewer" } },
    { number: 3, isDraft: false, author: { login: "alice" } },
    { number: 4, isDraft: false, author: { login: "bob" } },
    { number: 5, isDraft: false, author: { login: "carol" } },
    { number: 6, isDraft: false, author: { login: "dan" } },
  ];
  const reviews = {
    4: { state: "CHANGES_REQUESTED", commit_id: "old4" },
    5: { state: "APPROVED", commit_id: "s5" },
    6: { state: "COMMENTED", commit_id: "s6" },
  };
  const eligible = await filterEligiblePrs({
    prs,
    currentUser: "ExampleReviewer",
    getLastReview: async (pr) => reviews[pr.number] ?? null,
  });
  assert.deepEqual(eligible.map((e) => [e.pr.number, e.mode]), [[3, "ocr"], [4, "follow"]]);
  assert.equal(eligible[1].reviewCommitId, "old4");
});

test("resolveReviewThread resolves by node id and fails when GitHub does not confirm it", async () => {
  const calls = [];
  const resolved = async (_cmd, args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: "T1", isResolved: true } } } }) };
  };
  await resolveReviewThread("T1", resolved);
  assert.ok(calls[0].includes("id=T1"));
  assert.ok(calls[0].some((a) => a.includes("resolveReviewThread(input")));
  const notResolved = async () => ({
    stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: "T1", isResolved: false } } } }),
  });
  await assert.rejects(resolveReviewThread("T1", notResolved), /resolve/i);
});

test("submitPrReview posts JSON payload via gh api --input -", async () => {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    return { stdout: "{}" };
  };
  await submitPrReview("org/repo", 42, { commit_id: "sha", event: "APPROVE", body: "ok", comments: [] }, exec);
  assert.equal(calls[0].cmd, "gh");
  assert.deepEqual(calls[0].args, ["api", "--method", "POST", "repos/org/repo/pulls/42/reviews", "--input", "-"]);
  assert.equal(JSON.parse(calls[0].input).event, "APPROVE");
});

test("getCurrentUser and listOpenPrs parse gh stdout", async () => {
  assert.equal(await getCurrentUser(async () => ({ stdout: "ExampleReviewer\n" })), "ExampleReviewer");
  const prs = await listOpenPrs("org/repo", async () => ({ stdout: '[{"number":10}]' }));
  assert.deepEqual(prs, [{ number: 10 }]);
});
