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
  buildGitHubReviewPayload,
  parsePiReviewOutput,
  parseUnifiedDiffRightHunks,
} from "./review-payload.js";
import {
  filterEligiblePrs,
  getCurrentUser,
  hasUserReviewedCommit,
  listOpenPrs,
  submitPrReview,
} from "./github.js";
import { buildReviewPrompt, preparePrCheckout, runPiReview } from "./git-cache.js";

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
    getCurrentUser: getUser = getCurrentUser,
    listOpenPrs: listPrs = listOpenPrs,
    hasUserReviewedCommit: checkReviewed = hasUserReviewedCommit,
    preparePrCheckout: prepareCheckout = preparePrCheckout,
    runPiReview: runReview = runPiReview,
    submitPrReview: submitReview = submitPrReview,
    log = console.log,
    errorLog = console.error,
  } = deps;

  const lock = acquireLock(opts.stateDir);
  if (!lock.acquired) {
    log("Another pr-auto-review run is active; skipping.");
    return { ok: true, skippedLock: true, reviewed: 0, errors: [] };
  }

  const errors = [];
  let reviewed = 0;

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
          repo,
          prs: scopedPrs,
          currentUser,
          state,
          hasReviewedOnGitHub: (pr) => checkReviewed(repo, pr.number, currentUser, pr.headRefOid),
        });
      } catch (err) {
        const msg = `Failed to query PRs for ${repo}: ${err.message}`;
        errorLog(msg);
        errors.push(msg);
        continue;
      }

      for (const pr of eligible) {
        const tag = `${repo}#${pr.number} (${pr.headRefOid.slice(0, 7)})`;
        try {
          const { workDir, diffText } = await prepareCheckout({
            stateDir: opts.stateDir,
            repo,
            prNumber: pr.number,
            expectedHeadSha: pr.headRefOid,
            baseRefName: pr.baseRefName,
          });
          const diffHunks = parseUnifiedDiffRightHunks(diffText);
          const prompt = buildReviewPrompt({ repo, pr, baseRefName: pr.baseRefName });
          const rawOutput = await runReview({ workDir, prompt, model });
          const { summary, findings } = parsePiReviewOutput(rawOutput);
          const payload = buildGitHubReviewPayload({
            commitId: pr.headRefOid,
            summary,
            findings,
            diffHunks,
          });

          if (opts.dryRun) {
            const status = payload.event === "APPROVE"
              ? "SERIA APROVADO"
              : "NÃO SERIA APROVADO — alterações seriam solicitadas";
            log(`[dry-run] ${repo}#${pr.number}: ${status}`);
          } else {
            await submitReview(repo, pr.number, payload);
            markCommitReviewed(state, repo, pr.number, pr.headRefOid, payload.event);
            writeState(opts.stateDir, state);
            const status = payload.event === "APPROVE"
              ? "APROVADO"
              : "NÃO APROVADO — alterações solicitadas";
            log(`${repo}#${pr.number}: ${status}`);
          }
          reviewed++;
        } catch (err) {
          const msg = `Failed to review ${tag}: ${err.message}`;
          errorLog(msg);
          errors.push(msg);
        }
      }
    }

    return { ok: errors.length === 0, reviewed, errors };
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
