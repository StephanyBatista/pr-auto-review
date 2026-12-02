import test from "node:test";
import assert from "node:assert/strict";
import {
  getPrState,
  getCurrentUser,
  listOpenPrs,
  hasUserReviewedCommit,
  filterEligiblePrs,
  submitPrReview,
} from "../src/github.js";

test("getPrState returns open draft and head metadata", async () => {
  const state = { state: "OPEN", isDraft: false, headRefOid: "sha7" };
  assert.deepEqual(await getPrState("org/repo", 7, async () => ({ stdout: JSON.stringify(state) })), state);
  await assert.rejects(getPrState("org/repo", 7, async () => ({ stdout: "{}" })));
});

test("hasUserReviewedCommit matches case-insensitively on exact commit_id", async () => {
  const exec = async () => ({
    stdout: JSON.stringify([
      [
        { user: { login: "examplereviewer" }, commit_id: "sha-1", state: "APPROVED" },
        { user: { login: "otherdev" }, commit_id: "sha-2", state: "COMMENTED" },
      ],
    ]),
  });
  assert.equal(await hasUserReviewedCommit("org/repo", 7, "ExampleReviewer", "sha-1", exec), true);
  assert.equal(await hasUserReviewedCommit("org/repo", 7, "ExampleReviewer", "sha-2", exec), false);
});

test("filterEligiblePrs skips drafts, own PRs, local state hits, and GitHub already-reviewed commits", async () => {
  const prs = [
    { number: 1, isDraft: true, author: { login: "alice" }, headRefOid: "s1" },
    { number: 2, isDraft: false, author: { login: "ExampleReviewer" }, headRefOid: "s2" },
    { number: 3, isDraft: false, author: { login: "alice" }, headRefOid: "s3" },
    { number: 4, isDraft: false, author: { login: "bob" }, headRefOid: "s4" },
    { number: 5, isDraft: false, author: { login: "carol" }, headRefOid: "s5" },
  ];
  const state = { reviewed: { "org/repo#3": { headSha: "s3", event: "APPROVE" } } };
  const eligible = await filterEligiblePrs({
    repo: "org/repo",
    prs,
    currentUser: "ExampleReviewer",
    state,
    hasReviewedOnGitHub: async (pr) => pr.number === 4,
  });
  assert.deepEqual(
    eligible.map((p) => p.number),
    [5]
  );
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
