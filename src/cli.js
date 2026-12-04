#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireLock,
  loadReposConfig,
  markCommitReviewed,
  readState,
  releaseLock,
  writeState,
} from "./state.js";
import {
  buildContextualReviewPayload,
  formatLlmFooter,
  formatLlmLogTag,
  formatUsd,
  parseContextualReviewOutput,
  parseUnifiedDiffRightHunks,
} from "./review-payload.js";
import {
  filterEligiblePrs,
  getPrState,
  getCurrentUser,
  getLastUserReview,
  listOpenPrs,
  resolveReviewThread,
  submitPrReview,
} from "./github.js";
import { buildReviewPrompt, preparePrCheckout, runPiFollowUp, runPiReview, runPiRepair } from "./git-cache.js";
import { buildFollowUpPrompt, parseFollowUpOutput, selectBlockingThreads, threadsFingerprint } from "./follow-up.js";
import { fetchReviewContext, createContextFile } from "./review-context.js";

const DEFAULT_CONFIG_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "repos.json");
const DEFAULT_STATE_DIR = path.join(os.homedir(), ".local", "state", "pr-auto-review");

export function parseArgs(argv) {
  const opts = {
    dryRun: false,
    configPath: DEFAULT_CONFIG_PATH,
    stateDir: DEFAULT_STATE_DIR,
    repoFilter: null,
    prFilter: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--config") {
      opts.configPath = argv[++i];
    } else if (arg === "--state-dir") {
      opts.stateDir = argv[++i];
    } else if (arg === "--repo") {
      opts.repoFilter = argv[++i];
    } else if (arg === "--pr") {
      const prNum = Number(argv[++i]);
      if (!Number.isInteger(prNum) || prNum < 1) {
        throw new Error(`Invalid --pr value: expected positive integer`);
      }
      opts.prFilter = prNum;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

export async function runAutoReview(opts, deps = {}) {
  const {
    getPrState: getState = getPrState,
    fetchReviewContext: fetchContext = fetchReviewContext,
    createContextFile: contextFile = createContextFile,
    getCurrentUser: getUser = getCurrentUser,
    listOpenPrs: listPrs = listOpenPrs,
    getLastUserReview: getLastReview = getLastUserReview,
    preparePrCheckout: prepareCheckout = preparePrCheckout,
    runPiReview: runReview = runPiReview,
    runPiFollowUp: runFollowUpReview = runPiFollowUp,
    runPiRepair: repairReview = runPiRepair,
    resolveReviewThread: resolveThread = resolveReviewThread,
    submitPrReview: submitReview = submitPrReview,
    log = console.log,
    errorLog = console.error,
  } = deps;

  const lock = acquireLock(opts.stateDir);
  if (!lock.acquired) {
    log("Another pr-auto-review run is active; skipping.");
    return { ok: true, skippedLock: true, reviewed: 0, totalCostUsd: 0, modelsUsed: [], errors: [] };
  }

  const errors = [];
  let reviewed = 0;
  let totalCostUsd = 0;
  let hadActivity = false;
  const modelsUsed = new Set();
  const recordLlmUsage = (costUsd, usedModel) => {
    const safe = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0;
    totalCostUsd += safe;
    hadActivity = true;
    if (usedModel) modelsUsed.add(usedModel);
  };

  const parseWithRepair = async (result, parse, args) => {
    const usedModel = result.model ?? args.model;
    recordLlmUsage(result.costUsd, usedModel);
    try {
      return { parsed: parse(result.output), costUsd: result.costUsd, model: usedModel };
    } catch (err) {
      log(`${args.tag}: resposta inválida; tentando reparar o JSON sem repetir a revisão (${err.message})`);
      const repaired = await repairReview({ ...args, output: result.output, validationError: err.message });
      const repairModel = repaired.model ?? args.model;
      recordLlmUsage(repaired.costUsd, repairModel);
      return {
        parsed: parse(repaired.output),
        costUsd: (result.costUsd ?? 0) + (repaired.costUsd ?? 0),
        model: [...new Set([usedModel, repairModel])].join(", "),
      };
    }
  };

  try {
    const { repositories: allRepos, model } = loadReposConfig(opts.configPath);
    const repos = opts.repoFilter ? allRepos.filter((r) => r === opts.repoFilter) : allRepos;
    const state = readState(opts.stateDir);
    const currentUser = await getUser();

    for (const repo of repos) {
      let eligible;
      try {
        const prs = await listPrs(repo);
        const scopedPrs = opts.prFilter ? prs.filter((p) => p.number === opts.prFilter) : prs;
        eligible = await filterEligiblePrs({
          prs: scopedPrs,
          currentUser,
          getLastReview: (pr) => getLastReview(repo, pr.number, currentUser),
        });
      } catch (err) {
        const msg = `Failed to query PRs for ${repo}: ${err.message}`;
        errorLog(msg);
        errors.push(msg);
        continue;
      }

      for (const { pr, mode, reviewCommitId } of eligible) {
        const tag = `${repo}#${pr.number} (${pr.headRefOid.slice(0, 7)})`;
        let privateContext;
        const checkState = state => {
          if (state.state !== "OPEN" || state.isDraft || state.headRefOid !== pr.headRefOid) {
            throw new Error("PR changed during review; waiting for next run");
          }
        };
        const approve = async (reason, { costUsd = 0, model: usedModel = null } = {}) => {
          const llmTag = formatLlmLogTag({ costUsd, model: usedModel });
          const payload = {
            commit_id: pr.headRefOid,
            event: "APPROVE",
            body: `Automated review: ${reason}.\n\n${formatLlmFooter({ costUsd, model: usedModel })}`,
            comments: [],
          };
          if (opts.dryRun) {
            hadActivity = true;
            return log(`[dry-run] ${repo}#${pr.number}: SERIA APROVADO — ${reason} ${llmTag}`);
          }
          await submitReview(repo, pr.number, payload);
          hadActivity = true;
          markCommitReviewed(state, repo, pr.number, pr.headRefOid, "APPROVE");
          writeState(opts.stateDir, state);
          log(`${repo}#${pr.number}: APROVADO — ${reason} ${llmTag}`);
        };
        // Follow-up after CHANGES_REQUESTED: no OCR, only the automation's open critical/high threads.
        const followUp = async () => {
          const context = await fetchContext(repo, pr.number);
          const blocking = selectBlockingThreads(context, currentUser);
          if (blocking.length === 0) return log(`${repo}#${pr.number}: sem threads CRITICAL/HIGH da automação; ignorado`);
          const open = blocking.filter((t) => !t.isResolved);
          if (open.length === 0) return approve("todas as threads CRITICAL/HIGH da automação estão resolvidas", { costUsd: 0, model: null });

          const key = `${repo}#${pr.number}`;
          const fingerprint = threadsFingerprint(open);
          const hasNewCommit = reviewCommitId !== pr.headRefOid;
          const hasReply = open.some((t) => t.messages.some((m) => m.author.toLowerCase() !== currentUser.toLowerCase()));
          const checkpoint = state.reviewed[key];
          if (!hasNewCommit && !hasReply) return;
          if (checkpoint?.lastCheckedHeadSha === pr.headRefOid && checkpoint?.lastCheckedThreadsFingerprint === fingerprint) return;

          privateContext = contextFile({ version: 1, repo, prNumber: pr.number, openThreads: open });
          const { workDir } = await prepareCheckout({
            stateDir: opts.stateDir, repo, prNumber: pr.number,
            expectedHeadSha: pr.headRefOid, baseRefName: pr.baseRefName,
          });
          const prompt = buildFollowUpPrompt({ repo, pr, contextPath: privateContext.filePath });
          const followResult = await runFollowUpReview({ workDir, prompt, model });
          const { parsed: decisions, costUsd, model: usedModel } = await parseWithRepair(
            followResult, output => parseFollowUpOutput(output, open),
            { workDir, prompt, context: { openThreads: open }, model, tag }
          );

          const freshContext = await fetchContext(repo, pr.number);
          checkState(await getState(repo, pr.number));
          if (freshContext.fingerprint !== context.fingerprint) {
            throw new Error("PR discussion changed during review; waiting for next run");
          }
          const resolvedIds = new Set(decisions.filter((d) => d.decision === "resolved").map((d) => d.discussion_id));
          const remaining = open.filter((t) => !resolvedIds.has(t.id));
          const llmTag = formatLlmLogTag({ costUsd, model: usedModel });
          if (opts.dryRun) {
            return log(`[dry-run] ${repo}#${pr.number}: ${resolvedIds.size} thread(s) seriam resolvidas; ${remaining.length} continuariam abertas ${llmTag}`);
          }
          for (const t of open) if (resolvedIds.has(t.id)) await resolveThread(t.id.slice("thread:".length));
          if (remaining.length === 0) return approve("todas as threads CRITICAL/HIGH da automação foram resolvidas", { costUsd, model: usedModel });
          // Silent by design: an unresolved thread gets no new comment; the checkpoint stops re-asking the LLM.
          state.reviewed[key] = { ...checkpoint, lastCheckedHeadSha: pr.headRefOid, lastCheckedThreadsFingerprint: threadsFingerprint(remaining) };
          writeState(opts.stateDir, state);
          log(`${repo}#${pr.number}: ${resolvedIds.size} thread(s) resolvida(s); ${remaining.length} continuam abertas ${llmTag}`);
        };
        try {
          checkState(await getState(repo, pr.number));
          if (mode === "follow") {
            await followUp();
            continue;
          }
          const context = await fetchContext(repo, pr.number);
          privateContext = contextFile(context);
          const { workDir, diffText } = await prepareCheckout({
            stateDir: opts.stateDir,
            repo,
            prNumber: pr.number,
            expectedHeadSha: pr.headRefOid,
            baseRefName: pr.baseRefName,
          });
          const diffHunks = parseUnifiedDiffRightHunks(diffText);
          const prompt = buildReviewPrompt({ repo, pr, baseRefName: pr.baseRefName, contextPath: privateContext.filePath });
          const reviewResult = await runReview({ workDir, prompt, model });
          const { parsed: { summary, findings, assessments }, costUsd, model: usedModel } = await parseWithRepair(
            reviewResult, output => parseContextualReviewOutput(output, context),
            { workDir, prompt, context, model, tag }
          );
          const payload = buildContextualReviewPayload({
            commitId: pr.headRefOid,
            summary,
            findings,
            assessments,
            context,
            diffHunks,
            costUsd,
            model: usedModel,
          });

          const freshContext = await fetchContext(repo, pr.number);
          checkState(await getState(repo, pr.number));
          if (freshContext.fingerprint !== context.fingerprint) {
            throw new Error("PR discussion changed during review; waiting for next run");
          }

          const llmTag = formatLlmLogTag({ costUsd, model: usedModel });
          if (opts.dryRun) {
            const status = payload.event === "APPROVE"
              ? "SERIA APROVADO"
              : payload.event === "COMMENT"
                ? "NÃO SERIA APROVADO — revisão humana seria necessária"
                : "NÃO SERIA APROVADO — alterações seriam solicitadas";
            log(`[dry-run] ${repo}#${pr.number}: ${status} ${llmTag}`);
          } else {
            await submitReview(repo, pr.number, payload);
            markCommitReviewed(state, repo, pr.number, pr.headRefOid, payload.event);
            writeState(opts.stateDir, state);
            const status = payload.event === "APPROVE"
              ? "APROVADO"
              : payload.event === "COMMENT"
                ? "NÃO APROVADO — revisão humana necessária"
                : "NÃO APROVADO — alterações solicitadas";
            log(`${repo}#${pr.number}: ${status} ${llmTag}`);
          }
          reviewed++;
        } catch (err) {
          const msg = `Failed to review ${tag}: ${err.message}`;
          errorLog(msg);
          errors.push(msg);
        } finally {
          privateContext?.cleanup();
        }
      }
    }

    if (hadActivity) {
      const modelsLabel = modelsUsed.size > 0 ? [...modelsUsed].join(", ") : "no LLM call";
      log(`Total LLM spend: ${formatUsd(totalCostUsd)} (${modelsLabel})`);
    }

    return { ok: errors.length === 0, reviewed, totalCostUsd, modelsUsed: [...modelsUsed], errors };
  } finally {
    releaseLock(lock.lockPath);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runAutoReview(parseArgs(process.argv.slice(2)))
    .then((result) => {
      if (!result.ok) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
