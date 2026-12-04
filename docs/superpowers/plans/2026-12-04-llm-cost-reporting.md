# LLM Cost and Model Reporting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Capture Pi's reported USD cost and model used for every LLM call, and display them in both runner logs (per PR and run total) and GitHub review comments.

**Architecture:** Switch `runPiReview` and `runPiFollowUp` in `src/git-cache.js` from text mode to `pi --mode json` while keeping `--no-session`, parse the JSONL stream in memory to sum `usage.cost.total` and extract the assistant text + model, format the cost/model footer in `src/review-payload.js`, and wire per-PR and run-total logging plus GitHub comment footers in `src/cli.js`.

**Tech Stack:** Node.js 24 ESM, native `node:test`, `pi --mode json`, no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-04-llm-cost-reporting-design.md`

## Global Constraints

- Keep `--no-session` on all `pi` invocations; never persist conversation transcripts to disk.
- No new npm dependencies, no `state.json` schema changes, no local token price table.
- Split Pi JSONL output strictly on `\n` (stripping optional trailing `\r`), not `readline`.
- Sum `usage.cost.total` only from `message_end` (`assistant` and `toolResult`), `compaction_end` (`result.usage`), and `entry_appended` (`usage`, `branch_summary`, `compaction`) — never `message_update` or `agent_end`.
- Fail if Pi emits no completed assistant `message_end` or if its `stopReason` is `error`, `aborted`, or `length`.
- Format USD with 4 decimal places (`$0.0000`).
- Keep unresolved follow-up checks silent on GitHub (log locally only) and keep idle runs with no LLM calls or reviews silent.
- Always run `npm test` (full suite) before claiming a task complete.

## Review Focus

1. **Double-counting usage across JSON events:** `message_update` and `agent_end` repeat usage already in `message_end`; only authoritative completion events may be summed (Task 1).
2. **Unicode line separators inside JSON strings:** `\u2028`/`\u2029` are legal inside JSON text and must not split JSONL records (Task 1).
3. **Missing or non-finite usage/cost fields:** Providers or custom models may omit `usage.cost.total`; treat missing/NaN/negative values as `0` without crashing (Task 1 & Task 2).
4. **Post-LLM failures still spent money:** When Pi returns valid output with cost > 0, but JSON schema validation or GitHub submission fails afterward, the run total must still include that spend and model (Task 3).
5. **Fast-path approval (zero LLM calls) vs idle run:** A fast-path approval posts `LLM spend: $0.0000 (no LLM call)` on GitHub and logs the total, while an idle run with no eligible/acted PRs prints nothing (Task 3).

---

### Task 1: Parse Pi JSONL output for text, USD cost, and model

**Files:**
- Modify: `src/git-cache.js:98-113`
- Test: `test/git-cache.test.js`

**Interfaces:**
- Consumes: `runCommand` from `src/github.js`
- Produces:
  - `parsePiJsonOutput(stdout, fallbackModel = null) -> { output: string, costUsd: number, model: string | null }`
  - `runPiReview({ workDir, prompt, model, timeoutMs = 10 * 60_000, exec = runCommand }) -> Promise<{ output: string, costUsd: number, model: string | null }>`
  - `runPiFollowUp({ workDir, prompt, model, timeoutMs = 10 * 60_000, exec = runCommand }) -> Promise<{ output: string, costUsd: number, model: string | null }>`

- [ ] **Step 1: Write failing tests in `test/git-cache.test.js`**

Add tests for `parsePiJsonOutput` and update `runPiReview` / add `runPiFollowUp` tests:
- `parsePiJsonOutput sums authoritative usage costs, returns final assistant text and response model, and ignores message_update and agent_end`: feed JSONL with `session`, `message_update` (cost `9.99`, must be ignored), first assistant `message_end` (`stopReason: "toolUse"`, cost `0.01`, `provider: "github-copilot"`, `model: "gpt-6.2-sol"`), `toolResult` `message_end` (cost `0.002`), `compaction_end` (`result.usage.cost.total: 0.003`), `entry_appended` (`entry.type: "usage"`, cost `0.004`), final assistant `message_end` (`stopReason: "stop"`, two text blocks containing `\u2028`, cost `0.02`, `provider: "github-copilot"`, `model: "gpt-6.2-sol"`, `responseModel: "gpt-6.2-sol-2026"`), and `agent_end` (repeating messages, must be ignored). Assert `output` joins the two text blocks with `\n`, `costUsd` is within `1e-9` of `0.039`, and `model === "github-copilot/gpt-6.2-sol-2026"`.
- `parsePiJsonOutput falls back to requested model and zero cost when usage or model metadata is missing`: assistant `message_end` with no `usage`/`provider`/`model` returns `{ output, costUsd: 0, model: "openai/gpt-5" }` when `fallbackModel` is `"openai/gpt-5"`. Also check negative/NaN cost values are treated as `0`.
- `parsePiJsonOutput rejects missing assistant message, error/aborted/length stopReason, and invalid JSON`: assert `assert.throws` for empty stream, `stopReason: "error"` (surfaces `errorMessage`), `stopReason: "aborted"`, `stopReason: "length"`, and a malformed JSON line.
- Update `runPiReview passes the selected model explicitly with the review skill` and add `runPiFollowUp runs pi in json mode without the OCR skill`: mock `exec` to return JSONL stdout, assert `--mode` followed by `json`, `-p`, `--no-session`, `--no-context-files`, `--model`, and assert returned `{ output, costUsd, model }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/git-cache.test.js`
Expected: FAIL because `parsePiJsonOutput` is not exported and `runPiReview` does not pass `--mode json` or return `{ output, costUsd, model }`.

- [ ] **Step 3: Implement `parsePiJsonOutput` and update `runPiReview` / `runPiFollowUp` in `src/git-cache.js`**

- Export `parsePiJsonOutput(stdout, fallbackModel = null)`:
  - Split `stdout` strictly with `stdout.split("\n")`; strip optional trailing `\r`; skip blank lines.
  - Parse each non-empty line with `JSON.parse`.
  - Helper `costOf(usage)`: returns `usage.cost.total` when finite and `>= 0`, else `0`.
  - Accumulate `costUsd` from:
    - `event.type === "message_end"` when `event.message?.role === "assistant"` or `"toolResult"`.
    - `event.type === "compaction_end"` from `event.result?.usage`.
    - `event.type === "entry_appended"` when `["usage", "branch_summary", "compaction"].includes(event.entry?.type)` from `event.entry.usage`.
  - Track `lastAssistant` on `event.type === "message_end"` with `event.message?.role === "assistant"`.
  - Validate `lastAssistant` exists and `stopReason` is not `"error"`, `"aborted"`, or `"length"` (throw descriptive `Error`).
  - Extract `output` by joining all `{ type: "text", text }` blocks in `lastAssistant.content` with `"\n"`.
  - Extract `usedModel`: from `lastAssistant`, take `modelId = lastAssistant.responseModel || lastAssistant.model`; if `lastAssistant.provider && modelId`, use `` `${lastAssistant.provider}/${modelId}` ``, else `modelId || fallbackModel`.
  - Return `{ output, costUsd, model: usedModel }`.
- Update `runPiReview` and `runPiFollowUp` to add `"--mode", "json"` to `pi` args and return `parsePiJsonOutput(stdout, model)`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/git-cache.test.js`
Expected: PASS (all tests in `test/git-cache.test.js`).

- [ ] **Step 5: Commit**

```bash
git add src/git-cache.js test/git-cache.test.js
git commit -m "feat: parse Pi JSON output for cost and model"
```

---

### Task 2: Format LLM spend and model footer for GitHub reviews

**Files:**
- Modify: `src/review-payload.js:136-152`
- Test: `test/review-payload.test.js`, `test/contextual-payload.test.js`

**Interfaces:**
- Consumes: none
- Produces:
  - `formatUsd(costUsd) -> string` (e.g. `"$0.0421"`, `"$0.0000"`)
  - `formatLlmLogTag({ costUsd, model }) -> string` (e.g. `"(LLM: $0.0421, github-copilot/gpt-6.2-sol)"` or `"(LLM: $0.0000, no LLM call)"`)
  - `formatLlmFooter({ costUsd, model }) -> string` (e.g. `"LLM spend: $0.0421 (github-copilot/gpt-6.2-sol)"` or `"LLM spend: $0.0000 (no LLM call)"`)
  - `buildContextualReviewPayload({ commitId, summary, findings, assessments, context, diffHunks, costUsd, model }) -> GitHubReviewPayload`

- [ ] **Step 1: Write failing tests in `test/review-payload.test.js`**

Add tests:
- `formatUsd, formatLlmFooter, and formatLlmLogTag format USD to 4 decimals with model or no-LLM label`:
  - `formatUsd(0.04214) === "$0.0421"`, `formatUsd(0) === "$0.0000"`, `formatUsd(NaN) === "$0.0000"`, `formatUsd(-1) === "$0.0000"`.
  - `formatLlmFooter({ costUsd: 0.0421, model: "github-copilot/gpt-6.2-sol" }) === "LLM spend: $0.0421 (github-copilot/gpt-6.2-sol)"`.
  - `formatLlmFooter({ costUsd: 0, model: null }) === "LLM spend: $0.0000 (no LLM call)"`.
  - `formatLlmLogTag({ costUsd: 0.0421, model: "github-copilot/gpt-6.2-sol" }) === "(LLM: $0.0421, github-copilot/gpt-6.2-sol)"`.
  - `formatLlmLogTag({ costUsd: 0, model: null }) === "(LLM: $0.0000, no LLM call)"`.
- `buildContextualReviewPayload appends LLM spend and model footer when provided`:
  - With `{ costUsd: 0.0123, model: "github-copilot/gpt-6.2-sol" }`, assert `payload.body.endsWith("\n\nLLM spend: $0.0123 (github-copilot/gpt-6.2-sol)")`.
  - Without `costUsd` and `model`, assert `payload.body` does not contain `LLM spend:`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/review-payload.test.js`
Expected: FAIL because `formatUsd` / `formatLlmFooter` are not exported and `buildContextualReviewPayload` ignores `costUsd`/`model`.

- [ ] **Step 3: Implement formatting helpers and payload footer in `src/review-payload.js`**

- Export `formatUsd(costUsd)`: clamp non-finite or `< 0` to `0`, return `` `$${value.toFixed(4)}` ``.
- Export `formatLlmFooter({ costUsd = 0, model = null } = {})`: return `` `LLM spend: ${formatUsd(costUsd)} (${model || "no LLM call"})` ``.
- Export `formatLlmLogTag({ costUsd = 0, model = null } = {})`: return `` `(LLM: ${formatUsd(costUsd)}, ${model || "no LLM call"})` ``.
- In `buildContextualReviewPayload`, accept optional `costUsd` and `model`; when `costUsd !== undefined || model !== undefined`, append `` `\n\n${formatLlmFooter({ costUsd, model })}` `` to `payload.body`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/review-payload.test.js test/contextual-payload.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/review-payload.js test/review-payload.test.js
git commit -m "feat: include LLM spend and model in review payload footer"
```

---

### Task 3: Report per-PR and run-total cost + model in CLI logs and GitHub reviews

**Files:**
- Modify: `src/cli.js:80-220`
- Modify: `README.md` (log example lines)
- Test: `test/cli.test.js`, `test/follow-up-cli.test.js`, `test/history-aware-cli.test.js`

**Interfaces:**
- Consumes:
  - `runPiReview`, `runPiFollowUp` returning `{ output, costUsd, model }` from `src/git-cache.js`
  - `buildContextualReviewPayload`, `formatLlmFooter`, `formatLlmLogTag`, `formatUsd` from `src/review-payload.js`
- Produces:
  - `runAutoReview(opts, deps = {}) -> Promise<{ ok: boolean, reviewed: number, totalCostUsd: number, modelsUsed: string[], errors: string[], skippedLock?: boolean }>`

- [ ] **Step 1: Update existing CLI mocks and write failing tests in `test/cli.test.js`, `test/follow-up-cli.test.js`, and `test/history-aware-cli.test.js`**

- Update mocked `runPiReview` / `runPiFollowUp` in those 3 test files to return `{ output, costUsd, model }` instead of raw strings.
- Update expected log assertions in `test/cli.test.js` (`runAutoReview logs only the final result for ...`) to expect `(LLM: $0.0125, github-copilot/gpt-6.2-sol)` on the PR line and `Total LLM spend: $0.0125 (github-copilot/gpt-6.2-sol)` at the end (and on `submission error`, expect ONLY the total line `Total LLM spend: $0.0125 (github-copilot/gpt-6.2-sol)` since the PR failed before logging approval, proving post-LLM errors still count spend!).
- Add test in `test/cli.test.js`: `runAutoReview sums cost across multiple PRs, includes cost in GitHub review body, and stays silent when no PRs run`:
  - Multi-PR run (2 PRs with costs `0.0100` and `0.0250`, plus a 3rd PR whose `runPiReview` returns invalid JSON with cost `0.0050`): assert `result.totalCostUsd` is within `1e-9` of `0.04`, `result.modelsUsed` is `["github-copilot/gpt-6.2-sol"]`, each submitted review `payload.body` ends with `LLM spend: $... (github-copilot/gpt-6.2-sol)`, and final log line is `Total LLM spend: $0.0400 (github-copilot/gpt-6.2-sol)`.
  - Empty PR list run: assert `logs` is `[]`, `result.totalCostUsd === 0`, `result.modelsUsed` is `[]`.
- Add assertions/tests in `test/follow-up-cli.test.js`:
  - Fast-path approve (zero LLM calls): submitted `payload.body` ends with `\n\nLLM spend: $0.0000 (no LLM call)`, PR log includes `(LLM: $0.0000, no LLM call)`, final log line is `Total LLM spend: $0.0000 (no LLM call)`.
  - Follow-up LLM approve: submitted `payload.body` ends with `\n\nLLM spend: $0.0035 (github-copilot/gpt-6.2-sol)`, PR log includes `(LLM: $0.0035, github-copilot/gpt-6.2-sol)`, final log line is `Total LLM spend: $0.0035 (github-copilot/gpt-6.2-sol)`.
  - Follow-up `still_open` (non-dry-run): GitHub stays silent (`submitted` is `[]`), local log includes `(LLM: $0.0020, github-copilot/gpt-6.2-sol)` and `Total LLM spend: $0.0020 (github-copilot/gpt-6.2-sol)`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/cli.test.js test/follow-up-cli.test.js test/history-aware-cli.test.js`
Expected: FAIL because `src/cli.js` expects raw strings from `runReview`/`runFollowUpReview` and does not log or attach cost/model.

- [ ] **Step 3: Implement cost + model tracking, logging, and GitHub comment footer in `src/cli.js` and update `README.md`**

In `src/cli.js`:
- Import `formatLlmFooter`, `formatLlmLogTag`, `formatUsd` from `./review-payload.js`.
- Return `{ ok: true, skippedLock: true, reviewed: 0, totalCostUsd: 0, modelsUsed: [], errors: [] }` when lock is not acquired.
- Track `let totalCostUsd = 0`, `let hadActivity = false`, `const modelsUsed = new Set()`, and helper `recordLlmUsage(costUsd, usedModel)` that adds non-negative finite `costUsd` to `totalCostUsd`, marks `hadActivity = true`, and adds `usedModel` to `modelsUsed` if truthy.
- Update `approve(reason, { costUsd = 0, model: usedModel = null } = {})`:
  - Mark `hadActivity = true`.
  - Set `body: \`Automated review: \${reason}.\n\n\${formatLlmFooter({ costUsd, model: usedModel })}\``.
  - Include `${formatLlmLogTag({ costUsd, model: usedModel })}` in both dry-run and normal approval log lines.
- In `followUp()`:
  - Fast-path approve calls `approve("todas as threads CRITICAL/HIGH da automação estão resolvidas", { costUsd: 0, model: null })`.
  - After `const followResult = await runFollowUpReview({ workDir, prompt, model });`, resolve `usedModel = followResult.model ?? model` and `costUsd = followResult.costUsd ?? 0`, immediately call `recordLlmUsage(costUsd, usedModel)`, then parse `followResult.output`.
  - In dry-run, log `[dry-run] ${repo}#${pr.number}: ${resolvedIds.size} thread(s) seriam resolvidas; ${remaining.length} continuariam abertas ${formatLlmLogTag({ costUsd, model: usedModel })}`.
  - When `remaining.length === 0`, call `approve("todas as threads CRITICAL/HIGH da automação foram resolvidas", { costUsd, model: usedModel })`.
  - When `remaining.length > 0` (non-dry-run), save checkpoint silently on GitHub and log `${repo}#${pr.number}: ${resolvedIds.size} thread(s) resolvida(s); ${remaining.length} continuam abertas ${formatLlmLogTag({ costUsd, model: usedModel })}`.
- In the OCR path:
  - After `const reviewResult = await runReview({ workDir, prompt, model });`, resolve `usedModel = reviewResult.model ?? model` and `costUsd = reviewResult.costUsd ?? 0`, immediately call `recordLlmUsage(costUsd, usedModel)`, then parse `reviewResult.output`.
  - Pass `costUsd, model: usedModel` to `buildContextualReviewPayload(...)`.
  - Append ` ${formatLlmLogTag({ costUsd, model: usedModel })}` to dry-run and normal result log lines.
- After the repo loop, if `hadActivity`:
  - `const modelsLabel = modelsUsed.size > 0 ? [...modelsUsed].join(", ") : "no LLM call";`
  - `log(\`Total LLM spend: \${formatUsd(totalCostUsd)} (\${modelsLabel})\`);`
- Return `{ ok: errors.length === 0, reviewed, totalCostUsd, modelsUsed: [...modelsUsed], errors }`.
- Update the log example in `README.md` to show the `(LLM: $..., model)` suffix and `Total LLM spend:` line.

- [ ] **Step 4: Run the full test suite to verify pass**

Run: `npm test`
Expected: PASS (all tests in `test/*.test.js` pass with 0 failures).

- [ ] **Step 5: Commit**

```bash
git add src/cli.js README.md test/cli.test.js test/follow-up-cli.test.js test/history-aware-cli.test.js
git commit -m "feat: report LLM cost and model in logs and GitHub reviews"
```
