import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchReviewContext, normalizeReviewContext, createContextFile } from "../src/review-context.js";
const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/review-context.json", import.meta.url)));
const copy = () => structuredClone(fixture);
const page = (nodes, more = false, cursor = null) => ({ data: { repository: { pullRequest: {
  reviewThreads: { nodes, pageInfo: { hasNextPage: more, endCursor: cursor } }
} } } });

test("collects every page and joins author replies to resolved outdated threads", async () => {
  const calls = [];
  let graph = 0;
  const exec = async (_cmd, args) => {
    calls.push(args);
    if (args[1] === "graphql") return { stdout: JSON.stringify(
      graph++ === 0 ? page(fixture.threads, true, "next") : page([])) };
    if (args.some(a => a.includes("/pulls/7/comments?"))) return { stdout: JSON.stringify([
      fixture.inlineComments.slice(0, 1), fixture.inlineComments.slice(1)
    ]) };
    return { stdout: "[[]]" };
  };
  const ctx = await fetchReviewContext(fixture.repo, 7, exec);
  assert.equal(ctx.discussions.length, 1);
  assert.equal(ctx.discussions[0].id, "thread:T1");
  assert.equal(ctx.discussions[0].messages.length, 3);
  assert.equal(ctx.discussions[0].isResolved, true);
  assert.equal(ctx.discussions[0].isOutdated, true);
  assert.equal(ctx.discussions[0].previousSeverity, "high");
  assert.equal(graph, 2);
  assert.ok(calls.filter(a => a[1] !== "graphql").every(a => a.includes("--paginate") && a.includes("--slurp")));
  assert.ok(calls.some(a => a.includes("cursor=next")));
});

test("rejects incomplete or inconsistent GitHub context", async () => {
  const mutations = [
    f => { f.inlineComments[1].in_reply_to_id = 999; },
    f => { f.inlineComments[0].in_reply_to_id = 102; },
    f => { f.threads = []; },
    f => { f.inlineComments[0].html_url = "https://evil.example/"; },
    f => { f.inlineComments.push({ ...f.inlineComments[0], body: "conflicting edit" }); },
  ];
  for (const mutate of mutations) {
    const f = copy(); mutate(f);
    assert.throws(() => normalizeReviewContext(f));
  }
  for (const response of [
    { errors: [{ message: "denied" }] },
    page([], true, null),
  ]) {
    await assert.rejects(fetchReviewContext(fixture.repo, 7, async (_cmd, args) => ({
      stdout: args[1] === "graphql" ? JSON.stringify(response) : "[[]]"
    })));
  }
  await assert.rejects(fetchReviewContext(fixture.repo, 7, async (_cmd, args) => ({
    stdout: args[1] === "graphql" ? JSON.stringify(page([], true, "same")) : "[[]]"
  })));
  await assert.rejects(fetchReviewContext(fixture.repo, 7, async () => ({ stdout: "{}" })));
});

test("fingerprint changes on a reply edit or resolution but not page ordering", () => {
  const before = normalizeReviewContext(copy());
  const changed = copy(); changed.inlineComments[1].body = "new evidence";
  assert.notEqual(before.fingerprint, normalizeReviewContext(changed).fingerprint);
  const resolved = copy(); resolved.threads[0].isResolved = false;
  assert.notEqual(before.fingerprint, normalizeReviewContext(resolved).fingerprint);
  const reordered = copy(); reordered.inlineComments.reverse();
  assert.equal(before.fingerprint, normalizeReviewContext(reordered).fingerprint);
});

test("context file is private outside checkout and enforces 128 KiB", t => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "context-test-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const ctx = normalizeReviewContext(copy());
  const file = createContextFile(ctx, { tmpRoot });
  assert.deepEqual(JSON.parse(fs.readFileSync(file.filePath)), ctx);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file.filePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file.filePath)).mode & 0o777, 0o700);
  }
  file.cleanup(); file.cleanup();
  assert.equal(fs.existsSync(file.filePath), false);
  const length = 128 * 1024 - Buffer.byteLength(JSON.stringify({ value: "" }));
  const boundary = createContextFile({ value: "x".repeat(length) }, { tmpRoot });
  assert.equal(fs.statSync(boundary.filePath).size, 128 * 1024);
  boundary.cleanup();
  assert.throws(() => createContextFile({ value: "x".repeat(length + 1) }, { tmpRoot }), /128 KiB/);
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});
