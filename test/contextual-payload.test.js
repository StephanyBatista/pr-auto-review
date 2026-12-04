import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { normalizeReviewContext } from "../src/review-context.js";
import * as payloads from "../src/review-payload.js";
const context = normalizeReviewContext(JSON.parse(fs.readFileSync(new URL("./fixtures/review-context.json", import.meta.url))));
const evidence = [{ path: "src/a.js", line: 20, explanation: "Current code evidence" }];
const assessment = (classification = "existing") => ({ discussion_id: "thread:T1", classification,
  severity: "high", rationale: "Same root cause", evidence });
const review = (assessments = [assessment()], findings = []) => ({ version: 2, summary: "Texto completo do problema antigo", assessments, findings });
const parse = data => payloads.parseContextualReviewOutput(JSON.stringify(data), context);
const build = data => payloads.buildContextualReviewPayload({ commitId: "sha", ...parse(data), context,
  diffHunks: new Map([["src/a.js", [{ start: 10, end: 30 }]]]) });

test("existing medium does not block approval but keeps its thread reference", () => {
  const item = { ...assessment(), severity: "medium", severity_change_reason: "Evidence lowers impact" };
  const payload = build(review([item]));
  assert.equal(payload.event, "APPROVE");
  assert.deepEqual(payload.comments, []);
  assert.match(payload.body, /discussion_r101/);
  assert.doesNotMatch(payload.body, /Texto completo do problema antigo/);
});

test("fixed and clarified assessments need code evidence", () => {
  for (const classification of ["fixed", "clarified"]) {
    assert.equal(build(review([assessment(classification)])).event, "APPROVE");
    assert.throws(() => parse(review([{ ...assessment(classification), evidence: [] }])), /evidence/i);
  }
});

test("human decision prevents approval and blocker takes precedence", () => {
  const human = { classification: "needs_human", content: "External rollout decision", rationale: "Cannot verify", evidence: [] };
  assert.equal(build(review([assessment("fixed")], [human])).event, "COMMENT");
  assert.equal(build(review([assessment()], [human])).event, "REQUEST_CHANGES");
});

test("new findings outside the diff anchor to a reviewable hunk with their real location", () => {
  const finding = { classification: "new", path: "src/a.js", start_line: 20,
    severity: "low", content: "New issue", rationale: "Different root cause", evidence };
  const payload = build(review([assessment("fixed")], [finding, { ...finding, path: "src/b.js" }]));
  assert.equal(payload.event, "APPROVE");
  assert.equal(payload.comments.length, 2);
  assert.equal(payload.comments[0].line, 20);
  assert.deepEqual([payload.comments[1].path, payload.comments[1].line], ["src/a.js", 10]);
  assert.match(payload.comments[1].body, /src\/b.js:20, fora do trecho alterado/);
});

test("rejects missing duplicate invented and legacy assessments", () => {
  for (const data of [
    { summary: "old", findings: [] }, review([]), review([assessment(), assessment()]),
    review([{ ...assessment(), discussion_id: "thread:invented" }]),
    review([{ ...assessment(), classification: "ignored" }]),
    review([assessment()], [{ classification: "new", discussion_id: "thread:T1" }]),
    review([assessment()], [{ classification: "existing" }]),
  ]) assert.throws(() => parse(data));
  assert.throws(() => payloads.parseContextualReviewOutput(JSON.stringify(review())));
});

test("validation errors identify the collection, index and invalid field", () => {
  assert.throws(() => parse(review([{ ...assessment(), rationale: "" }])), /assessments\[0\]\.rationale/);
  assert.throws(() => parse(review([{ ...assessment(), evidence: null }])), /assessments\[0\]\.evidence/);
  assert.throws(() => parse(review([assessment()], [{ ...assessment(), rationale: undefined }])), /findings\[0\]\.rationale/);
});

test("rejects malformed optional severity", () => {
  assert.throws(() => parse(review([{ ...assessment("fixed"), severity: 42 }])), /severity/i);
});

test("rejects malformed optional category", () => {
  assert.throws(() => parse(review([assessment("fixed")], [{
    classification: "new", path: "src/a.js", severity: "low", category: {},
    content: "Issue", rationale: "New issue", evidence,
  }])), /category/i);
});

test("severity changes require an explicit explanation", () => {
  const lower = { ...assessment(), severity: "low" };
  assert.throws(() => parse(review([lower])), /severity/i);
  assert.equal(parse(review([{ ...lower, severity_change_reason: "Verified impact is low" }])).assessments[0].severity, "low");
  assert.throws(() => parse(review([{ ...assessment("not_a_finding"), evidence: [] }])), /evidence/i);
});
