import fs from "node:fs";
import path from "node:path";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_LOCK_MAX_AGE_MS = 30 * 60_000;

export function loadReposConfig(configPath) {
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!raw || !Array.isArray(raw.repositories) || raw.repositories.length === 0) {
    throw new Error(`Invalid repos config at ${configPath}: expected non-empty repositories array`);
  }
  for (const repo of raw.repositories) {
    if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
      throw new Error(`Invalid repository "${repo}": expected owner/repo format`);
    }
  }
  const model = raw.model === undefined ? "github-copilot/gpt-6.2-sol" : raw.model;
  if (typeof model !== "string" || !/^[^\s/]+\/[^\s]+$/.test(model)) {
    throw new Error("Invalid model: expected provider/model format");
  }
  return { repositories: raw.repositories, model };
}

export function readState(stateDir) {
  const filePath = path.join(stateDir, "state.json");
  if (!fs.existsSync(filePath)) {
    return { reviewed: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return {
    reviewed: parsed && typeof parsed.reviewed === "object" && parsed.reviewed !== null ? parsed.reviewed : {},
  };
}

export function writeState(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  const filePath = path.join(stateDir, "state.json");
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function isCommitReviewed(state, repo, prNumber, headSha) {
  const entry = state?.reviewed?.[`${repo}#${prNumber}`];
  return Boolean(entry && entry.headSha === headSha);
}

export function markCommitReviewed(state, repo, prNumber, headSha, event) {
  state.reviewed[`${repo}#${prNumber}`] = {
    headSha,
    event,
    reviewedAt: new Date().toISOString(),
  };
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function acquireLock(
  stateDir,
  {
    maxAgeMs = DEFAULT_LOCK_MAX_AGE_MS,
    pid = process.pid,
    isPidAlive = defaultIsPidAlive,
    nowMs = Date.now(),
  } = {}
) {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "lock.json");
  const payload = JSON.stringify({ pid, createdAtMs: nowMs }) + "\n";

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, lockPath };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;

      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      } catch {
        // Corrupt lock file is treated as stale.
      }

      const ageMs = existing && typeof existing.createdAtMs === "number" ? nowMs - existing.createdAtMs : Infinity;
      const alive = existing && typeof existing.pid === "number" ? isPidAlive(existing.pid) : false;

      if (alive && ageMs <= maxAgeMs) {
        return { acquired: false, lockPath };
      }

      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr.code !== "ENOENT") throw unlinkErr;
      }
    }
  }

  return { acquired: false, lockPath };
}

export function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}
