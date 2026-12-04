import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAutoReview } from "../src/cli.js";
import { normalizeReviewContext } from "../src/review-context.js";
import { readState } from "../src/state.js";

const model = "anthropic/claude-opus-5-5";
const evidence = [{ path: "src/a.js", line: 1, explanation: "Guard missing" }];
const finding = { classification: "new", path: "src/a.js", start_line: 1, severity: "high",
  content: "Null dereference", rationale: "New issue", evidence };
const valid = { version: 2, summary: "Review complete", findings: [finding], assessments: [] };

for (const mode of ["missing-rationale", "missing-evidence", "invalid-repair", "repair-error", "valid", "submit-error", "changed-head"]) {
  test(`review recovery: ${mode}`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-repair-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, "repos.json");
    fs.writeFileSync(configPath, JSON.stringify({ repositories: ["org/repo"], model }));
    const broken = structuredClone(valid);
    delete broken.findings[0][mode === "missing-evidence" ? "evidence" : "rationale"];
    const needsRepair = !["valid", "submit-error"].includes(mode);
    const output = JSON.stringify(needsRepair ? broken : valid);
    const context = normalizeReviewContext({ repo: "org/repo", prNumber: 7,
      inlineComments: [], threads: [], reviews: [], conversationComments: [] });
    const posted = [], logs = [], repairArgs = [];
    let reviews = 0, stateChecks = 0;
    const result = await runAutoReview({ stateDir: dir, configPath, dryRun: false }, {
      getCurrentUser: async () => "reviewer",
      listOpenPrs: async () => [{ number: 7, isDraft: false, author: { login: "alice" },
        headRefOid: "sha7", baseRefName: "main" }],
      getLastUserReview: async () => null,
      getPrState: async () => ({ state: "OPEN", isDraft: false,
        headRefOid: mode === "changed-head" && ++stateChecks > 1 ? "new-head" : "sha7" }),
      fetchReviewContext: async () => context,
      preparePrCheckout: async () => ({ workDir: dir, diffText: "" }),
      runPiReview: async () => { reviews++; return { output, costUsd: 0.1, model }; },
      runPiRepair: async args => {
        repairArgs.push(args);
        assert.equal(args.output, output);
        assert.deepEqual(args.context, context);
        assert.match(args.validationError, /findings\[0\]\.(rationale|evidence)/);
        if (mode === "repair-error") throw new Error("Repair provider unavailable");
        return { output: JSON.stringify(mode === "invalid-repair" ? broken : valid), costUsd: 0.02, model };
      },
      submitPrReview: async (_repo, _pr, payload) => {
        if (mode === "submit-error") throw new Error("GitHub unavailable");
        posted.push(payload);
      },
      log: msg => logs.push(msg), errorLog: () => {},
    });
    assert.equal(reviews, 1, "Never repeat OCR to repair its output");
    assert.equal(repairArgs.length, needsRepair ? 1 : 0, "Repair at most once and only on invalid output");
    const success = ["missing-rationale", "missing-evidence", "valid"].includes(mode);
    assert.equal(result.ok, success);
    assert.equal(posted.length, success ? 1 : 0);
    const expectedCost = needsRepair && mode !== "repair-error" ? 0.12 : 0.1;
    assert.ok(Math.abs(result.totalCostUsd - expectedCost) < 1e-9);
    if (success) {
      assert.equal(posted[0].event, "REQUEST_CHANGES", "Keep blocking findings, never approve malformed output");
      assert.match(posted[0].body, needsRepair ? /LLM spend: \$0\.1200/ : /LLM spend: \$0\.1000/);
      assert.equal(readState(dir).reviewed["org/repo#7"].event, "REQUEST_CHANGES");
    } else {
      assert.deepEqual(readState(dir).reviewed, {});
      assert.equal(result.errors.length, 1);
    }
    assert.match(logs.at(-1), /Total LLM spend:/);
  });
}
