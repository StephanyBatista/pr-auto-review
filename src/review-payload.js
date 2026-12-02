const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low"]);
const BLOCKING_SEVERITIES = new Set(["critical", "high", "medium"]);

export function parseUnifiedDiffRightHunks(diffText) {
  const hunksByFile = new Map();
  if (!diffText) return hunksByFile;

  let currentFile = null;
  let currentHunk = null;
  let rightLine = 0;

  const flushHunk = () => {
    if (currentFile && currentHunk && currentHunk.end >= currentHunk.start) {
      if (!hunksByFile.has(currentFile)) hunksByFile.set(currentFile, []);
      hunksByFile.get(currentFile).push(currentHunk);
    }
    currentHunk = null;
  };

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flushHunk();
      currentFile = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      flushHunk();
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
      } else if (target.startsWith("b/")) {
        currentFile = target.slice(2);
      } else {
        currentFile = target;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      flushHunk();
      if (!currentFile) continue;
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      rightLine = Number(match[1]);
      currentHunk = { start: rightLine, end: rightLine - 1 };
      continue;
    }
    if (!currentHunk) continue;

    if (line.startsWith("+") && !line.startsWith("+++")) {
      currentHunk.end = rightLine;
      rightLine++;
    } else if (line.startsWith(" ")) {
      currentHunk.end = rightLine;
      rightLine++;
    }
  }

  flushHunk();
  return hunksByFile;
}

function extractJsonText(rawOutput) {
  if (typeof rawOutput !== "string" || !rawOutput.trim()) {
    throw new Error("Empty pi review output: expected JSON block");
  }
  const matches = [...rawOutput.matchAll(/```json\s*([\s\S]*?)\s*```/gi)];
  if (matches.length > 0) {
    return matches[matches.length - 1][1].trim();
  }
  const trimmed = rawOutput.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }
  throw new Error("Could not find JSON block in pi review output");
}

function parseOptionalLine(value, fieldName) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid finding ${fieldName}: expected positive integer`);
  }
  return value;
}

export function parsePiReviewOutput(rawOutput) {
  const jsonText = extractJsonText(rawOutput);
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Invalid JSON in pi review output: ${err.message}`);
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.findings)) {
    throw new Error("Invalid pi review JSON: expected object with findings array");
  }

  const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
  const findings = parsed.findings.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Invalid finding at index ${idx}: expected object`);
    }
    const filePath = typeof item.path === "string" ? item.path.trim().replace(/^\.\//, "") : "";
    const content = typeof item.content === "string" ? item.content.trim() : "";
    const severity = typeof item.severity === "string" ? item.severity.trim().toLowerCase() : "";
    const category = typeof item.category === "string" ? item.category.trim().toLowerCase() : undefined;

    if (!filePath) throw new Error(`Invalid finding at index ${idx}: missing path`);
    if (!content) throw new Error(`Invalid finding at index ${idx}: missing content`);
    if (!VALID_SEVERITIES.has(severity)) {
      throw new Error(`Invalid finding severity "${item.severity}" at index ${idx}`);
    }

    return {
      path: filePath,
      start_line: parseOptionalLine(item.start_line, "start_line"),
      end_line: parseOptionalLine(item.end_line, "end_line"),
      severity,
      category: category || undefined,
      content,
    };
  });

  return { summary, findings };
}

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseContextualReviewOutput(rawOutput, context) {
  if (!Array.isArray(context?.discussions)) throw new Error("Review context is required");
  const parsed = JSON.parse(extractJsonText(rawOutput));
  if (parsed?.version !== 2 || !nonempty(parsed.summary)
    || !Array.isArray(parsed.findings) || !Array.isArray(parsed.assessments)) {
    throw new Error("Expected review contract version 2 with findings and assessments");
  }
  const discussions = new Map(context.discussions.map(d => [d.id, d]));
  const seen = new Set();
  function item(value, historical) {
    if (!value || !nonempty(value.rationale) || !Array.isArray(value.evidence)) {
      throw new Error("Invalid assessment rationale or evidence");
    }
    const allowed = historical
      ? ["existing", "fixed", "clarified", "needs_human", "not_a_finding"]
      : ["new", "needs_human"];
    if (!allowed.includes(value.classification)) throw new Error("Invalid finding classification");
    let discussion;
    if (historical) {
      discussion = discussions.get(value.discussion_id);
      if (!discussion || seen.has(value.discussion_id)) throw new Error("Unknown or duplicate discussion reference");
      seen.add(value.discussion_id);
    } else if (value.discussion_id !== undefined || value.related_ids !== undefined) {
      throw new Error("New findings cannot reference existing discussions");
    }
    const active = ["new", "existing"].includes(value.classification);
    const needsEvidence = active || ["fixed", "clarified"].includes(value.classification)
      || (value.classification === "not_a_finding" && discussion?.previousSeverity);
    if (needsEvidence && value.evidence.length === 0) throw new Error("Code evidence is required");
    for (const e of value.evidence) {
      if (!nonempty(e?.path) || !Number.isInteger(e.line) || e.line < 1 || !nonempty(e.explanation)) {
        throw new Error("Invalid code evidence");
      }
    }
    const severity = typeof value.severity === "string" ? value.severity.toLowerCase() : undefined;
    if ((active && !VALID_SEVERITIES.has(severity)) || (severity !== undefined && !VALID_SEVERITIES.has(severity))) {
      throw new Error("Invalid finding severity");
    }
    if (value.classification === "existing" && discussion.previousSeverity
      && severity !== discussion.previousSeverity && !nonempty(value.severity_change_reason)) {
      throw new Error("Changing historical severity requires a reason");
    }
    if (!historical && (!nonempty(value.content) || (value.classification === "new" && !nonempty(value.path)))) {
      throw new Error("New findings require content and path");
    }
    return { ...value, severity,
      start_line: parseOptionalLine(value.start_line, "start_line"),
      end_line: parseOptionalLine(value.end_line, "end_line") };
  }
  const findings = parsed.findings.map(v => item(v, false));
  const assessments = parsed.assessments.map(v => item(v, true));
  if (seen.size !== discussions.size) throw new Error("Missing historical assessments");
  return { version: 2, summary: parsed.summary, findings, assessments };
}

export function buildContextualReviewPayload({ commitId, findings, assessments, context, diffHunks }) {
  const active = [...findings.filter(f => f.classification === "new"),
    ...assessments.filter(a => a.classification === "existing")];
  const human = [...findings, ...assessments].filter(a => a.classification === "needs_human");
  const event = active.some(a => BLOCKING_SEVERITIES.has(a.severity))
    ? "REQUEST_CHANGES" : human.length ? "COMMENT" : "APPROVE";
  const payload = buildGitHubReviewPayload({ commitId, diffHunks,
    summary: `Automated review: ${findings.filter(f => f.classification === "new").length} new findings; ${assessments.filter(a => a.classification === "existing").length} existing findings; ${human.length} human decisions.`,
    findings: findings.filter(f => f.classification === "new") });
  payload.event = event;
  const byId = new Map(context.discussions.map(d => [d.id, d]));
  const urls = [...new Set(assessments.filter(a => a.classification === "existing").map(a => byId.get(a.discussion_id).url))];
  if (urls.length) payload.body += "\n\n### Existing findings\n" + urls.map(url => `- ${url}`).join("\n");
  if (human.length) payload.body += "\n\n### Human decision required\n" + human.map(a =>
    `- ${a.rationale}${a.discussion_id ? ` (${byId.get(a.discussion_id).url})` : ""}`).join("\n");
  return payload;
}

function formatFindingBody(finding) {
  const sev = `[${finding.severity.toUpperCase()}]`;
  const cat = finding.category ? ` (${finding.category})` : "";
  return `${sev}${cat} ${finding.content}`;
}

function findContainingHunk(hunks, line) {
  if (!hunks || !line) return null;
  return hunks.find((h) => line >= h.start && line <= h.end) ?? null;
}

export function buildGitHubReviewPayload({ commitId, summary, findings, diffHunks }) {
  const hasBlocker = findings.some((f) => BLOCKING_SEVERITIES.has(f.severity));
  const event = hasBlocker ? "REQUEST_CHANGES" : "APPROVE";

  const comments = [];
  const fallbackLines = [];

  for (const finding of findings) {
    const body = formatFindingBody(finding);
    const fileHunks = diffHunks?.get(finding.path);
    const targetLine = finding.end_line ?? finding.start_line;
    const endHunk = findContainingHunk(fileHunks, targetLine);

    if (endHunk) {
      const comment = {
        path: finding.path,
        line: targetLine,
        side: "RIGHT",
        body,
      };
      if (finding.start_line && finding.start_line < targetLine) {
        const startHunk = findContainingHunk(fileHunks, finding.start_line);
        if (startHunk === endHunk) {
          comment.start_line = finding.start_line;
          comment.start_side = "RIGHT";
        }
      }
      comments.push(comment);
    } else {
      const loc = targetLine ? `${finding.path}:${targetLine}` : finding.path;
      fallbackLines.push(`- \`${loc}\`: ${body}`);
    }
  }

  const bodyParts = [
    summary || (hasBlocker ? "Automated code review found blocking issues." : "Automated code review passed."),
  ];
  if (fallbackLines.length > 0) {
    bodyParts.push("", "### Additional Findings (outside diff hunks)", ...fallbackLines);
  }

  return {
    commit_id: commitId,
    event,
    body: bodyParts.join("\n"),
    comments,
  };
}
