import test from "node:test";
import assert from "node:assert/strict";
import { selectBlockingThreads, threadsFingerprint, parseFollowUpOutput, buildFollowUpPrompt } from "../src/follow-up.js";

const thread = (id, { author = "ExampleReviewer", severity = "high", resolved = false, replies = [] } = {}) => ({
  id: `thread:${id}`, kind: "thread", url: `https://github.com/org/repo/pull/7#discussion_r${id}`,
  path: "src/a.js", line: 20, isResolved: resolved, isOutdated: false, previousSeverity: severity,
  messages: [{ id: Number(id), author, body: `[${severity.toUpperCase()}] Issue`, createdAt: "t1", updatedAt: "t1" }, ...replies],
});
const reply = { id: 2, author: "alice", body: "Fixed", createdAt: "t2", updatedAt: "t2" };
const raw = data => "```json\n" + JSON.stringify(data) + "\n```";

test("selectBlockingThreads keeps only the automation's critical and high threads, resolved or not", () => {
  const context = { discussions: [
    thread("1"), thread("2", { severity: "medium" }), thread("3", { author: "bob" }),
    { id: "review:9", kind: "review", messages: [], previousSeverity: "high" }, thread("4", { resolved: true }),
  ] };
  assert.deepEqual(selectBlockingThreads(context, "examplereviewer").map(t => t.id), ["thread:1", "thread:4"]);
});

test("threadsFingerprint is stable for the same threads and changes when a reply arrives", () => {
  assert.equal(threadsFingerprint([thread("1")]), threadsFingerprint([thread("1")]));
  assert.notEqual(threadsFingerprint([thread("1")]), threadsFingerprint([thread("1", { replies: [reply] })]));
});

test("parseFollowUpOutput requires code evidence for resolved threads and full coverage", () => {
  const threads = [thread("1"), thread("4")];
  const ok = { version: 1, resolutions: [
    { discussion_id: "thread:1", decision: "resolved", rationale: "Guard added",
      evidence: [{ path: "src/a.js", line: 21, explanation: "Null check" }] },
    { discussion_id: "thread:4", decision: "still_open", rationale: "Not fixed", evidence: [] },
  ] };
  assert.deepEqual(parseFollowUpOutput(raw(ok), threads).map(d => d.decision), ["resolved", "still_open"]);

  const noEvidence = structuredClone(ok); noEvidence.resolutions[0].evidence = [];
  assert.throws(() => parseFollowUpOutput(raw(noEvidence), threads), /evidence/i);
  assert.throws(() => parseFollowUpOutput(raw({ ...ok, resolutions: [ok.resolutions[0]] }), threads), /Missing/);
  assert.throws(() => parseFollowUpOutput(raw({ ...ok, resolutions: [ok.resolutions[0], ok.resolutions[0]] }), threads), /duplicate/);
  assert.throws(() => parseFollowUpOutput(raw({ ...ok, resolutions: [{ ...ok.resolutions[0], discussion_id: "thread:x" }, ok.resolutions[1]] }), threads), /Unknown/);
  assert.throws(() => parseFollowUpOutput(raw({ ...ok, version: 2 }), threads), /version/);
  assert.throws(() => parseFollowUpOutput(raw({ ...ok, resolutions: [{ ...ok.resolutions[0], decision: "maybe" }, ok.resolutions[1]] }), threads), /decision/);
});

test("buildFollowUpPrompt points to the private context and forbids OCR, edits and new findings", () => {
  const prompt = buildFollowUpPrompt({ repo: "org/repo", pr: { number: 7, title: "T" }, contextPath: "/tmp/ctx/context.json" });
  assert.match(prompt, /context file at: \/tmp\/ctx\/context\.json/);
  assert.match(prompt, /Do NOT use OCR/);
  assert.match(prompt, /Do NOT edit/);
  assert.match(prompt, /Do NOT report new findings/);
});
