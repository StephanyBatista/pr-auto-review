# LLM Cost Reporting Design

**Date:** 2026-12-04
**Status:** Approved (updated with user requirement to also show the model used)
**Size:** Small change

## Intent and Why

Show how much USD money was spent running Pi's LLMs and which model was used, both in the runner logs (per PR and total at the end of a run) and in the GitHub review summary comment for each review.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Read Pi's reported USD cost (`usage.cost.total`) and used model (`provider` + `responseModel ?? model`, falling back to configured `model`) for every completed `runPiReview` and `runPiFollowUp` invocation.
  - Show the PR's LLM spend and model on its log line and print the run's total LLM spend and model(s) used at the end of `runAutoReview` (including `--dry-run`, follow-ups, and runs where post-LLM parsing or GitHub submission fails).
  - Append that single review's LLM spend and model used to the GitHub review summary comment (`payload.body` for OCR reviews and `approve()` review body for follow-up approvals).
- **Non-Goals / Anti-Goals:**
  - Do not accumulate or persist per-PR costs across separate runs in `state.json` (GitHub comments show the cost of that single review only).
  - Do not post GitHub comments when a follow-up check leaves threads `still_open` (keep unresolved follow-ups silent on GitHub; log cost locally only).
  - Do not put cost in inline diff comments, change `repos.json`, add npm dependencies, or maintain a manual token pricing table.
  - Do not treat Pi's catalog estimate for subscription providers (e.g., `github-copilot`) as real subscription billing; display Pi's reported USD estimate as-is.

## Constraints

- Keep `--no-session` on `pi` calls so conversation transcripts and private PR context are never saved to disk.
- Parse Pi `--mode json` stdout by splitting strictly on `\n` (stripping optional trailing `\r`), not `readline`.
- Sum `usage.cost.total` only from `message_end` (`assistant` and `toolResult`), `compaction_end` (`result.usage`), and `entry_appended` (`usage`, `branch_summary`, `compaction`) — never `message_update` or `agent_end` — to avoid double counting.
- Preserve Pi text-mode failure checks in JSON mode: reject if no completed assistant `message_end` was emitted or if the final assistant `stopReason` is `error`, `aborted`, or `length`.
- Keep quiet runs (zero LLM calls and zero reviewed PRs) silent at the end of `runAutoReview`.

## Approaches Considered

1. **Approach A — Switch Pi calls to `--mode json` (chosen):** Pass `--mode json` alongside `--no-session` in `runPiReview` and `runPiFollowUp` (`src/git-cache.js`), parse JSONL events in memory to sum `usage.cost.total` and extract the final assistant text + `stopReason`, and return `{ output, costUsd }`. Keeps `--no-session` (zero disk writes) and needs minimal code. Trade-off: partial cost from a `pi` crash or timeout is not recovered without modifying `runCommand`.
2. **Approach B — Write a temporary Pi session file (`--session`):** Keep `pi -p` in text mode and read cost from a temporary `.jsonl` session file on disk. Rejected because it writes repository code and private PR context to disk and adds temp-file lifecycle management.
3. **Local pricing table (rejected):** Text mode does not output tokens and a manual table goes stale.

## Design Decisions

- **Return shape (`src/git-cache.js`):** `runPiReview` and `runPiFollowUp` return `{ output, costUsd, model }` (defaulting `costUsd` to `0` if usage fields are absent/non-numeric, and `model` to the Pi-reported `provider/responseModel` or `provider/model` when present, falling back to the requested `model`). `runAutoReview` returns `{ ok, reviewed, totalCostUsd, modelsUsed, errors }`.
- **USD formatting:** Format amounts with 4 decimal places (`$0.0000`, e.g., `$0.0421`) so small follow-up checks remain visible without rounding to `$0.00`.
- **GitHub review body (`src/review-payload.js`, `src/cli.js`):**
  - When an LLM ran: append `\n\nLLM spend: $X.XXXX (<model>)` at the end of `payload.body`.
  - On fast-path approvals that made zero LLM calls: append `\n\nLLM spend: $0.0000 (no LLM call)`.
- **Runner logs (`src/cli.js`):**
  - Include `(LLM: $X.XXXX, <model>)` on PR result lines where Pi ran, and `(LLM: $0.0000, no LLM call)` on fast-path approvals (skip the `sem threads CRITICAL/HIGH da automação; ignorado` line since no LLM or review ran).
  - For non-dry-run follow-ups where threads remain `still_open`, log `${repo}#${pr.number}: ${resolvedIds.size} thread(s) resolvida(s); ${remaining.length} continuam abertas (LLM: $X.XXXX, <model>)` locally while keeping GitHub silent.
  - Count `costUsd` and the used `model` into the run total immediately when `runReview` or `runFollowUpReview` returns, so post-LLM validation or GitHub submission errors still include that spend and model in the run total.
  - At the end of `runAutoReview`, if `llmCalls > 0 || reviewed > 0`, log `Total LLM spend: $X.XXXX (<models>)` (joining unique used models with `, `, or `no LLM call` if only fast-path approvals ran).

## Left to Implementation

- Exact helper naming in `src/git-cache.js` (e.g., `parsePiJsonOutput`), updating `README.md` log examples if needed, and updating/adding unit and CLI tests in `test/` using `node:test`.
