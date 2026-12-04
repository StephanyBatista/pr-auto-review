import test from "node:test";
import assert from "node:assert/strict";
import {
  parseUnifiedDiffRightHunks,
  parseContextualReviewOutput,
  buildContextualReviewPayload,
  formatUsd,
  formatLlmFooter,
  formatLlmLogTag,
} from "../src/review-payload.js";
const context = { discussions: [] };
const evidence = [{ path: "src/a.js", line: 11, explanation: "Current code" }];
const finding = values => ({ classification: "new", rationale: "Not previously reported", evidence,
  path: "src/a.js", content: "Issue", ...values });
const SAMPLE_DIFF = [
  "diff --git a/src/a.js b/src/a.js", "--- a/src/a.js", "+++ b/src/a.js", "@@ -10,3 +10,5 @@",
  " const x = 1;", "+const y = 2;", "+const z = 3;", " return x;",
  "@@ -50,2 +52,2 @@", "-old();", "+newFn();",
].join("\n");

test("parseUnifiedDiffRightHunks records right-side line ranges per file", () => {
  assert.deepEqual(parseUnifiedDiffRightHunks(SAMPLE_DIFF).get("src/a.js"), [
    { start: 10, end: 13 }, { start: 52, end: 52 },
  ]);
});

test("parseContextualReviewOutput extracts last fenced JSON block and rejects invalid output", () => {
  const data = { version: 2, summary: "Found bug", assessments: [], findings: [finding({ severity: "high" })] };
  const raw = `Reviewing...\n\x60\x60\x60json\n${JSON.stringify(data)}\n\x60\x60\x60`;
  const parsed = parseContextualReviewOutput(raw, context);
  assert.equal(parsed.summary, "Found bug");
  assert.equal(parsed.findings.length, 1);
  assert.throws(() => parseContextualReviewOutput("no json here", context), /json/i);
  assert.throws(() => parseContextualReviewOutput(JSON.stringify({ ...data,
    findings: [finding({ severity: "blocker" })] }), context), /severity/i);
});

test("buildContextualReviewPayload blocks only critical and high and keeps inline placement", () => {
  const build = findings => buildContextualReviewPayload({
    commitId: "abc123", context, assessments: [], findings,
    diffHunks: parseUnifiedDiffRightHunks(SAMPLE_DIFF),
  });
  const blocked = build([
    finding({ start_line: 11, end_line: 12, severity: "medium", category: "bug", content: "Check null" }),
    finding({ start_line: 11, end_line: 52, severity: "low", category: "style", content: "Cross-hunk note" }),
    finding({ start_line: 99, end_line: 99, severity: "high", category: "security", content: "Outside diff" }),
  ]);
  assert.equal(blocked.commit_id, "abc123");
  assert.equal(blocked.event, "REQUEST_CHANGES");
  assert.equal(blocked.comments.length, 3);
  assert.deepEqual(blocked.comments[0], {
    path: "src/a.js", start_line: 11, start_side: "RIGHT", line: 12, side: "RIGHT", body: "[MEDIUM] (bug) Check null",
  });
  assert.equal(blocked.comments[1].start_line, undefined);
  assert.equal(blocked.comments[1].line, 52);
  assert.deepEqual(blocked.comments[2], {
    path: "src/a.js", line: 10, side: "RIGHT", body: "[HIGH] (security) (src/a.js:99, fora do trecho alterado) Outside diff",
  });
  const medium = build([finding({ start_line: 11, end_line: 11, severity: "medium", category: "bug", content: "Check null" })]);
  assert.equal(medium.event, "APPROVE");
  assert.equal(medium.comments.length, 1);
  const approved = build([finding({ start_line: 11, end_line: 11, severity: "low", category: "style", content: "Minor nit" })]);
  assert.equal(approved.event, "APPROVE");
  const clean = build([]);
  assert.equal(clean.event, "APPROVE");
  assert.equal(clean.comments.length, 0);
});

test("outside-diff findings anchor to the first hunk of the PR when their file is not in the diff", () => {
  const payload = buildContextualReviewPayload({
    commitId: "abc123", context, assessments: [], diffHunks: parseUnifiedDiffRightHunks(SAMPLE_DIFF),
    findings: [finding({ path: "src/other.js", start_line: 5, end_line: 5, severity: "high", content: "Elsewhere" })],
  });
  assert.deepEqual(payload.comments, [{
    path: "src/a.js", line: 10, side: "RIGHT", body: "[HIGH] (src/other.js:5, fora do trecho alterado) Elsewhere",
  }]);
});

test("outside-diff findings fall back to the summary only when the diff has no hunks", () => {
  const payload = buildContextualReviewPayload({
    commitId: "abc123", context, assessments: [], diffHunks: new Map(),
    findings: [finding({ path: "src/other.js", start_line: 5, end_line: 5, severity: "high", content: "Elsewhere" })],
  });
  assert.equal(payload.comments.length, 0);
  assert.match(payload.body, /Additional Findings/);
});

test("formatUsd, formatLlmFooter, and formatLlmLogTag format USD to 4 decimals with model or no-LLM label", () => {
  assert.equal(formatUsd(0.04214), "$0.0421");
  assert.equal(formatUsd(0), "$0.0000");
  assert.equal(formatUsd(Number.NaN), "$0.0000");
  assert.equal(formatUsd(-1), "$0.0000");
  assert.equal(formatLlmFooter({ costUsd: 0.0421, model: "github-copilot/gpt-6.2-sol" }), "LLM spend: $0.0421 (github-copilot/gpt-6.2-sol)");
  assert.equal(formatLlmFooter({ costUsd: 0, model: null }), "LLM spend: $0.0000 (no LLM call)");
  assert.equal(formatLlmLogTag({ costUsd: 0.0421, model: "github-copilot/gpt-6.2-sol" }), "(LLM: $0.0421, github-copilot/gpt-6.2-sol)");
  assert.equal(formatLlmLogTag({ costUsd: 0, model: null }), "(LLM: $0.0000, no LLM call)");
});

test("buildContextualReviewPayload appends LLM spend and model footer when provided", () => {
  const withCost = buildContextualReviewPayload({
    commitId: "abc123",
    context,
    assessments: [],
    findings: [],
    diffHunks: parseUnifiedDiffRightHunks(SAMPLE_DIFF),
    costUsd: 0.0123,
    model: "github-copilot/gpt-6.2-sol",
  });
  assert.ok(withCost.body.endsWith("\n\nLLM spend: $0.0123 (github-copilot/gpt-6.2-sol)"));

  const withoutCost = buildContextualReviewPayload({
    commitId: "abc123",
    context,
    assessments: [],
    findings: [],
    diffHunks: parseUnifiedDiffRightHunks(SAMPLE_DIFF),
  });
  assert.doesNotMatch(withoutCost.body, /LLM spend:/);
});
