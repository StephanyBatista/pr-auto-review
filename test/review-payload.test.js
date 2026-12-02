import test from "node:test";
import assert from "node:assert/strict";
import {
  parseUnifiedDiffRightHunks,
  parsePiReviewOutput,
  buildGitHubReviewPayload,
} from "../src/review-payload.js";

const SAMPLE_DIFF = [
  "diff --git a/src/a.js b/src/a.js",
  "--- a/src/a.js",
  "+++ b/src/a.js",
  "@@ -10,3 +10,5 @@",
  " const x = 1;",
  "+const y = 2;",
  "+const z = 3;",
  " return x;",
  "@@ -50,2 +52,2 @@",
  "-old();",
  "+newFn();",
].join("\n");

test("parseUnifiedDiffRightHunks records right-side line ranges per file", () => {
  const hunks = parseUnifiedDiffRightHunks(SAMPLE_DIFF);
  assert.deepEqual(hunks.get("src/a.js"), [
    { start: 10, end: 13 },
    { start: 52, end: 52 },
  ]);
});

test("parsePiReviewOutput extracts last fenced JSON block and rejects invalid output", () => {
  const raw =
    'Reviewing...\n```json\n{"summary":"Found bug","findings":[{"path":"src/a.js","start_line":11,"end_line":12,"severity":"high","category":"bug","content":"Null crash"}]}\n```';
  const parsed = parsePiReviewOutput(raw);
  assert.equal(parsed.summary, "Found bug");
  assert.equal(parsed.findings.length, 1);

  assert.throws(() => parsePiReviewOutput("no json here"), /json/i);
  assert.throws(
    () =>
      parsePiReviewOutput(
        '```json\n{"summary":"x","findings":[{"path":"a.js","severity":"blocker","content":"bad"}]}\n```'
      ),
    /severity/i
  );
});

test("buildGitHubReviewPayload requests changes on critical/high/medium and approves on low/empty", () => {
  const diffHunks = parseUnifiedDiffRightHunks(SAMPLE_DIFF);

  const blocked = buildGitHubReviewPayload({
    commitId: "abc123",
    summary: "1 medium issue",
    diffHunks,
    findings: [
      { path: "src/a.js", start_line: 11, end_line: 12, severity: "medium", category: "bug", content: "Check null" },
      { path: "src/a.js", start_line: 11, end_line: 52, severity: "low", category: "style", content: "Cross-hunk note" },
      { path: "src/a.js", start_line: 99, end_line: 99, severity: "high", category: "security", content: "Outside diff" },
    ],
  });

  assert.equal(blocked.commit_id, "abc123");
  assert.equal(blocked.event, "REQUEST_CHANGES");
  assert.equal(blocked.comments.length, 2);
  assert.deepEqual(blocked.comments[0], {
    path: "src/a.js",
    start_line: 11,
    start_side: "RIGHT",
    line: 12,
    side: "RIGHT",
    body: "[MEDIUM] (bug) Check null",
  });
  assert.equal(blocked.comments[1].start_line, undefined);
  assert.equal(blocked.comments[1].line, 52);
  assert.match(blocked.body, /Outside diff/);

  const approved = buildGitHubReviewPayload({
    commitId: "abc123",
    summary: "Looks good",
    diffHunks,
    findings: [
      { path: "src/a.js", start_line: 11, end_line: 11, severity: "low", category: "style", content: "Minor nit" },
    ],
  });
  assert.equal(approved.event, "APPROVE");
  assert.equal(approved.comments.length, 1);

  const clean = buildGitHubReviewPayload({
    commitId: "abc123",
    summary: "No issues found",
    diffHunks,
    findings: [],
  });
  assert.equal(clean.event, "APPROVE");
  assert.equal(clean.comments.length, 0);
});
