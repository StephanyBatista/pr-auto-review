import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runCommand } from "./github.js";

export const SKILL_PATH = path.join(os.homedir(), ".agents", "skills", "open-code-review-delegate");

export function repoCacheDir(stateDir, repo) {
  return path.join(stateDir, "cache", repo.replace("/", "__"));
}

export async function preparePrCheckout({ stateDir, repo, prNumber, baseRefName, exec = runCommand }) {
  const workDir = repoCacheDir(stateDir, repo);
  fs.mkdirSync(path.dirname(workDir), { recursive: true });

  if (!fs.existsSync(path.join(workDir, ".git"))) {
    await exec("gh", ["repo", "clone", repo, workDir], { timeoutMs: 5 * 60_000 });
  }

  await exec(
    "git",
    [
      "fetch",
      "--no-tags",
      "origin",
      `+refs/heads/${baseRefName}:refs/remotes/origin/${baseRefName}`,
      `+pull/${prNumber}/head:refs/pr/${prNumber}`,
    ],
    { cwd: workDir, timeoutMs: 2 * 60_000 }
  );

  await exec("git", ["checkout", "--force", "--detach", `refs/pr/${prNumber}`], { cwd: workDir });
  await exec("git", ["clean", "-fd"], { cwd: workDir });

  const { stdout: diffText } = await exec(
    "git",
    ["--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--no-color", `origin/${baseRefName}...HEAD`],
    { cwd: workDir }
  );

  return { workDir, diffText };
}

export function buildReviewPrompt({ repo, pr, baseRefName }) {
  const bodySnippet = (pr.body || "").trim().slice(0, 1500);
  return [
    `Use the open-code-review-delegate skill to review PR #${pr.number} in ${repo}.`,
    `PR title: ${pr.title || "(no title)"}`,
    bodySnippet ? `PR description:\n${bodySnippet}` : "PR description: (empty)",
    "",
    `Run the delegation workflow against range: --from origin/${baseRefName} --to HEAD`,
    "Do NOT edit any files. Review every reviewable file using ocr delegate preview, ocr delegate rule, and git diff.",
    "Only report real, concrete issues; discard likely false positives.",
    "",
    "At the very end of your response, output ONLY one final ```json code block matching this exact schema:",
    "```json",
    "{",
    '  "summary": "Short summary of the review and coverage",',
    '  "findings": [',
    "    {",
    '      "path": "relative/path/to/file.ext",',
    '      "start_line": 10,',
    '      "end_line": 12,',
    '      "severity": "critical | high | medium | low",',
    '      "category": "bug | security | performance | maintainability | test | style | documentation | other",',
    '      "content": "Clear explanation of the issue and how to fix it"',
    "    }",
    "  ]",
    "}",
    "```",
    'If there are no issues, return "findings": [].',
  ].join("\n");
}

export async function runPiReview({ workDir, prompt, model, timeoutMs = 10 * 60_000, exec = runCommand }) {
  const { stdout } = await exec(
    "pi",
    ["-p", "--no-session", "--no-context-files", "--model", model, "--skill", SKILL_PATH, prompt],
    { cwd: workDir, timeoutMs }
  );
  return stdout;
}
