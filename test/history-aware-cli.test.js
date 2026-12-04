import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAutoReview } from "../src/cli.js";
import { normalizeReviewContext, createContextFile } from "../src/review-context.js";
import { readState } from "../src/state.js";
const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/review-context.json", import.meta.url)));
const evidence = [{ path: "src/a.js", line: 20, explanation: "Still present despite the answer" }];

for (const mode of ["existing", "human", "dry-run", "human-dry-run", "review-error", "submit-error", "missing-assessment", "api-error", "oversized", "sha-changed", "closed", "draft", "reply-changed", "resolved-changed"]) {
  test(`history-aware CLI: ${mode}`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-history-cli-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, "repos.json");
    fs.writeFileSync(configPath, JSON.stringify({ repositories: [fixture.repo] }));
    const context = normalizeReviewContext(structuredClone(fixture));
    const submitted = [], logs = [], files = [], attempted = [];
    const counts = { state: 0, context: 0 };
    const continueCase = ["api-error", "oversized", "missing-assessment"].includes(mode);
    const prs = (continueCase ? [7, 8] : [7]).map(number => ({ number, title: "Example", body: "", url: "url", author: { login: "author" },
      isDraft: false, headRefOid: `sha${number}`, baseRefName: "main" }));
    const result = await runAutoReview({ stateDir: dir, configPath, dryRun: mode.endsWith("dry-run") }, {
      runPiRepair: async () => { throw new Error("Repair unavailable in this fixture"); },
      getCurrentUser: async () => "reviewer",
      listOpenPrs: async () => prs,
      getLastUserReview: async () => null,
      getPrState: async (_repo, number) => {
        const last = ++counts.state > 1 && number === 7;
        return { state: last && mode === "closed" ? "CLOSED" : "OPEN", isDraft: last && mode === "draft",
          headRefOid: last && mode === "sha-changed" ? "other" : `sha${number}` };
      },
      fetchReviewContext: async (_repo, number) => {
        attempted.push(number);
        if (number === 8) return normalizeReviewContext({ ...fixture, prNumber: 8, inlineComments: [], threads: [] });
        if (mode === "api-error") throw new Error("Incomplete history");
        if (mode === "oversized") return { ...context, padding: "x".repeat(128 * 1024) };
        if (++counts.context > 1 && ["reply-changed", "resolved-changed"].includes(mode)) {
          const changed = structuredClone(fixture);
          if (mode === "reply-changed") changed.inlineComments[1].body = "Edited explanation";
          else changed.threads[0].isResolved = false;
          return normalizeReviewContext(changed);
        }
        return context;
      },
      createContextFile: ctx => {
        const file = createContextFile(ctx, { tmpRoot: dir });
        files.push(file.filePath);
        return file;
      },
      preparePrCheckout: async ({ expectedHeadSha, prNumber }) => {
        assert.equal(expectedHeadSha, `sha${prNumber}`);
        return { workDir: dir, diffText: "" };
      },
      runPiReview: async ({ prompt }) => {
        if (mode === "review-error") throw new Error("Pi failed");
        const file = files.at(-1);
        assert.match(prompt, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        const ctx = JSON.parse(fs.readFileSync(file, "utf8"));
        if (ctx.prNumber === 7) assert.equal(ctx.discussions[0].messages[1].body, "Corrected; see code");
        return {
          output: JSON.stringify({ version: 2, summary: "Summary", findings: [],
            assessments: mode === "missing-assessment" || ctx.prNumber === 8 ? [] : [{ discussion_id: "thread:T1",
              classification: mode.startsWith("human") ? "needs_human" : "existing", severity: "high",
              rationale: "Need verified evidence", evidence }] }),
          costUsd: 0.01,
          model: "github-copilot/gpt-6.2-sol",
        };
      },
      submitPrReview: async (_repo, number, payload) => {
        if (mode === "submit-error") throw new Error("GitHub failed");
        submitted.push({ number, payload });
      },
      log: message => logs.push(message), errorLog: () => {},
    });
    for (const file of files) assert.equal(fs.existsSync(file), false);
    const state = readState(dir).reviewed;
    if (["existing", "human"].includes(mode)) {
      const event = mode === "human" ? "COMMENT" : "REQUEST_CHANGES";
      assert.equal(result.ok, true);
      assert.equal(submitted[0].payload.event, event);
      assert.deepEqual(submitted[0].payload.comments, []);
      assert.match(submitted[0].payload.body, /discussion_r101/);
      assert.match(submitted[0].payload.body, /LLM spend: \$0\.0100 \(github-copilot\/gpt-6\.2-sol\)/);
      assert.equal(state[`${fixture.repo}#7`].event, event);
      if (mode === "human") assert.match(logs[0], /NÃO APROVADO — revisão humana necessária/);
    } else if (mode.endsWith("dry-run")) {
      assert.equal(result.ok, true);
      assert.deepEqual(submitted, []);
      assert.deepEqual(state, {});
      assert.match(logs[0], /dry-run/);
      if (mode === "human-dry-run") assert.match(logs[0], /revisão humana seria necessária/);
    } else {
      assert.equal(result.ok, false);
      assert.equal(state[`${fixture.repo}#7`], undefined);
      assert.deepEqual(submitted.map(s => s.number), continueCase ? [8] : []);
      if (continueCase) assert.ok(attempted.includes(8));
    }
  });
}
