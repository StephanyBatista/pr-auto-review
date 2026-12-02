import { spawn } from "node:child_process";
import { isCommitReviewed } from "./state.js";

export function runCommand(cmd, args, { cwd, input, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${cmd} ${args.join(" ")}`));
      } else if (code !== 0) {
        reject(new Error(`Command failed (exit ${code}): ${cmd} ${args.join(" ")}\n${stderr.trim() || stdout.trim()}`));
      } else {
        resolve({ stdout, stderr });
      }
    });

    if (input !== undefined) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

export async function getCurrentUser(exec = runCommand) {
  const { stdout } = await exec("gh", ["api", "user", "--jq", ".login"]);
  const login = stdout.trim();
  if (!login) throw new Error("Could not determine authenticated GitHub user");
  return login;
}

export async function getPrState(repo, prNumber, exec = runCommand) {
  const { stdout } = await exec("gh", ["pr", "view", String(prNumber), "--repo", repo, "--json", "state,isDraft,headRefOid"]);
  const state = JSON.parse(stdout);
  if (!["OPEN", "CLOSED", "MERGED"].includes(state?.state)
    || typeof state.isDraft !== "boolean" || typeof state.headRefOid !== "string" || !state.headRefOid) {
    throw new Error("Incomplete PR state");
  }
  return state;
}

export async function listOpenPrs(repo, exec = runCommand) {
  const { stdout } = await exec("gh", [
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--limit",
    "50",
    "--json",
    "number,title,body,url,isDraft,author,headRefOid,baseRefName,headRefName",
  ]);
  const prs = JSON.parse(stdout || "[]");
  if (!Array.isArray(prs)) throw new Error(`Unexpected gh pr list output for ${repo}`);
  return prs;
}

const REVIEWED_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

export async function hasUserReviewedCommit(repo, prNumber, user, headSha, exec = runCommand) {
  const { stdout } = await exec("gh", [
    "api",
    "--paginate",
    "--slurp",
    `repos/${repo}/pulls/${prNumber}/reviews`,
  ]);
  const parsed = JSON.parse(stdout || "[]");
  const reviews = Array.isArray(parsed[0]) ? parsed.flat() : parsed;
  const targetUser = user.toLowerCase();

  return reviews.some(
    (r) =>
      r &&
      r.commit_id === headSha &&
      REVIEWED_STATES.has(r.state) &&
      typeof r.user?.login === "string" &&
      r.user.login.toLowerCase() === targetUser
  );
}

export async function filterEligiblePrs({ repo, prs, currentUser, state, hasReviewedOnGitHub }) {
  const me = currentUser.toLowerCase();
  const eligible = [];

  for (const pr of prs) {
    if (pr.isDraft) continue;
    const author = typeof pr.author?.login === "string" ? pr.author.login.toLowerCase() : "";
    if (author === me) continue;
    if (isCommitReviewed(state, repo, pr.number, pr.headRefOid)) continue;
    if (await hasReviewedOnGitHub(pr)) continue;
    eligible.push(pr);
  }

  return eligible;
}

export async function submitPrReview(repo, prNumber, payload, exec = runCommand) {
  await exec("gh", ["api", "--method", "POST", `repos/${repo}/pulls/${prNumber}/reviews`, "--input", "-"], {
    input: JSON.stringify(payload),
  });
}
