import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { runCommand } from "./github.js";

function requireValue(condition, message = "Incomplete GitHub review context") {
  if (!condition) throw new Error(message);
}

function unique(records) {
  requireValue(Array.isArray(records));
  const map = new Map();
  for (const record of records) {
    requireValue(record && (typeof record.id === "string" || Number.isInteger(record.id)));
    const old = map.get(record.id);
    requireValue(!old || JSON.stringify(old) === JSON.stringify(record), "Conflicting GitHub context records");
    map.set(record.id, record);
  }
  return [...map.values()];
}

export function normalizeReviewContext({ repo, prNumber, inlineComments, reviews, conversationComments, threads }) {
  const prefix = `https://github.com/${repo}/pull/${prNumber}`;
  function url(value, kind) {
    const suffix = { thread: "discussion_r", review: "pullrequestreview-", conversation: "issuecomment-" }[kind];
    requireValue(typeof value === "string" && value.startsWith(`${prefix}#${suffix}`)
      && /^\d+$/.test(value.slice(`${prefix}#${suffix}`.length)), "Invalid discussion URL");
    return value;
  }
  function message(c) {
    requireValue(typeof c.body === "string" && typeof c.user?.login === "string"
      && typeof c.created_at === "string" && typeof c.updated_at === "string");
    return { id: c.id, author: c.user.login, createdAt: c.created_at, updatedAt: c.updated_at,
      body: c.body, commitId: c.commit_id ?? null, originalCommitId: c.original_commit_id ?? null,
      path: c.path ?? null, line: c.line ?? null, originalLine: c.original_line ?? null };
  }
  const comments = new Map(unique(inlineComments).map(c => [c.id, c]));
  const groups = new Map();
  for (const c of comments.values()) {
    url(c.html_url, "thread");
    const seen = new Set([c.id]);
    let root = c;
    while (root.in_reply_to_id != null) {
      requireValue(!seen.has(root.in_reply_to_id), "Cyclic comment replies");
      seen.add(root.in_reply_to_id);
      root = comments.get(root.in_reply_to_id);
      requireValue(root, "Orphan comment reply");
    }
    if (!groups.has(root.id)) groups.set(root.id, []);
    groups.get(root.id).push(message(c));
  }
  const discussions = [];
  for (const thread of unique(threads)) {
    const rootId = thread.comments?.nodes?.[0]?.databaseId;
    const root = comments.get(rootId);
    requireValue(root && root.in_reply_to_id == null && groups.has(rootId)
      && typeof thread.isResolved === "boolean" && typeof thread.isOutdated === "boolean");
    const messages = groups.get(rootId);
    groups.delete(rootId);
    messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || String(a.id).localeCompare(String(b.id)));
    discussions.push({ id: `thread:${thread.id}`, kind: "thread", url: url(root.html_url, "thread"),
      path: thread.path, line: thread.line ?? null, originalLine: thread.originalLine ?? null,
      isResolved: thread.isResolved, isOutdated: thread.isOutdated, messages,
      previousSeverity: /^\[(critical|high|medium|low)\]/i.exec(root.body)?.[1].toLowerCase() ?? null });
  }
  requireValue(groups.size === 0, "Comments missing thread metadata");
  for (const [kind, records] of [["review", reviews], ["conversation", conversationComments]]) {
    for (const c of unique(records)) {
      requireValue(typeof c.body === "string");
      if (!c.body.trim()) continue;
      // Reviews expose submitted_at rather than created_at/updated_at.
      const normalized = kind === "review"
        ? { ...c, created_at: c.submitted_at, updated_at: c.submitted_at }
        : c;
      discussions.push({ id: `${kind}:${c.id}`, kind, url: url(c.html_url, kind),
        messages: [message(normalized)], state: c.state ?? null,
        previousSeverity: /^\[(critical|high|medium|low)\]/i.exec(c.body)?.[1].toLowerCase() ?? null });
    }
  }
  discussions.sort((a, b) => a.id.localeCompare(b.id));
  const context = { version: 1, repo, prNumber, discussions };
  return { ...context, fingerprint: createHash("sha256").update(JSON.stringify(context)).digest("hex") };
}

const THREAD_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String) {
  repository(owner:$owner,name:$name) { pullRequest(number:$number) {
    reviewThreads(first:100,after:$cursor) { pageInfo { hasNextPage endCursor }
      nodes { id path line originalLine isResolved isOutdated comments(first:1) { nodes { databaseId } } }
    }
  } }
}`;

export async function fetchReviewContext(repo, prNumber, exec = runCommand) {
  async function rest(endpoint) {
    const { stdout } = await exec("gh", ["api", "--paginate", "--slurp", `${endpoint}?per_page=100`]);
    const pages = JSON.parse(stdout);
    requireValue(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray));
    return pages.flat();
  }
  const inlineComments = await rest(`repos/${repo}/pulls/${prNumber}/comments`);
  const reviews = await rest(`repos/${repo}/pulls/${prNumber}/reviews`);
  const conversationComments = await rest(`repos/${repo}/issues/${prNumber}/comments`);
  const [owner, name] = repo.split("/");
  const threads = [];
  const cursors = new Set();
  let cursor;
  do {
    const args = ["api", "graphql", "-f", `query=${THREAD_QUERY}`, "-f", `owner=${owner}`,
      "-f", `name=${name}`, "-F", `number=${prNumber}`];
    if (cursor) args.push("-f", `cursor=${cursor}`);
    const response = JSON.parse((await exec("gh", args)).stdout);
    requireValue(!response.errors?.length, "GraphQL failed loading review context");
    const page = response.data?.repository?.pullRequest?.reviewThreads;
    requireValue(page && Array.isArray(page.nodes) && typeof page.pageInfo?.hasNextPage === "boolean");
    threads.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
    requireValue(typeof cursor === "string" && cursor.length > 0 && !cursors.has(cursor), "Incomplete thread pagination");
    cursors.add(cursor);
  } while (true);
  return normalizeReviewContext({ repo, prNumber, inlineComments, reviews, conversationComments, threads });
}

export function createContextFile(context, { tmpRoot = os.tmpdir() } = {}) {
  const data = JSON.stringify(context);
  if (Buffer.byteLength(data) > 128 * 1024) throw new Error("Review context exceeds 128 KiB; refusing partial history");
  const dir = fs.mkdtempSync(path.join(tmpRoot, "pr-review-context-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  const filePath = path.join(dir, "context.json");
  try {
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(filePath, data, { mode: 0o600, flag: "wx" });
    return { filePath, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
