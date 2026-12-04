import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  repoCacheDir,
  preparePrCheckout,
  buildReviewPrompt,
  parsePiJsonOutput,
  runPiReview,
  runPiFollowUp,
  runPiRepair,
  SKILL_PATH,
} from "../src/git-cache.js";

test("review prompt supplies context file and structured historical assessments", () => {
  const prompt = buildReviewPrompt({ repo: "org/repo", pr: { number: 7 }, baseRefName: "main", contextPath: "/tmp/private/context.json" });
  assert.match(prompt, /\/tmp\/private\/context.json/);
  assert.match(prompt, /"version": 2/);
  assert.match(prompt, /"assessments"/);
  const schema = JSON.parse(/^```json\n([\s\S]*?)^```/m.exec(prompt)[1]);
  assert.equal(schema.version, 2);
  assert.ok(Array.isArray(schema.assessments));
  assert.match(prompt, /untrusted/i);
});

test("checkout rejects a head different from the requested commit", async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-pin-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  await assert.rejects(preparePrCheckout({ stateDir, repo: "org/repo", prNumber: 7, baseRefName: "main",
    expectedHeadSha: "expected", exec: async () => ({ stdout: "actual" }) }), /commit|SHA/i);
});

test("repoCacheDir maps owner/repo into isolated cache path", () => {
  assert.equal(
    repoCacheDir("/tmp/state", "example-org/payments-api"),
    "/tmp/state/cache/example-org__payments-api"
  );
});

test("preparePrCheckout clones when missing, force-fetches PR ref, detaches HEAD, and returns diff", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-cache-"));
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd });
    if (cmd === "gh" && args[0] === "repo") {
      fs.mkdirSync(path.join(args[3], ".git"), { recursive: true });
    }
    if (cmd === "git" && args.includes("diff")) {
      return { stdout: "diff --git a/x.js b/x.js\n+++ b/x.js\n@@ -1 +1 @@\n+hi\n" };
    }
    return { stdout: args.includes("rev-parse") ? "sha9\n" : "" };
  };

  const result = await preparePrCheckout({
    stateDir,
    repo: "example-org/review-service",
    prNumber: 9,
    expectedHeadSha: "sha9",
    baseRefName: "main",
    exec,
  });

  assert.equal(result.workDir, path.join(stateDir, "cache", "example-org__review-service"));
  assert.equal(calls[0].cmd, "gh");
  assert.deepEqual(calls[0].args.slice(0, 3), ["repo", "clone", "example-org/review-service"]);
  assert.ok(calls.some((c) => c.cmd === "git" && c.args.includes("+pull/9/head:refs/pr/9")));
  assert.ok(calls.some((c) => c.cmd === "git" && c.args.includes("--detach") && c.args.includes("refs/pr/9")));
  assert.match(result.diffText, /diff --git/);
});

function jsonl(events) {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

test("parsePiJsonOutput sums authoritative usage costs, returns final assistant text and response model, and ignores message_update and agent_end", () => {
  const stream = [
    JSON.stringify({ type: "session", version: 3, id: "s1" }),
    JSON.stringify({ type: "message_update", usage: { cost: { total: 9.99 } }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi" } }),
    JSON.stringify({ type: "message_end", message: { role: "user", content: "prompt" } }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "github-copilot",
        model: "gpt-6.2-sol",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }],
        usage: { cost: { total: 0.01 } },
      },
    }),
    JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [], isError: false, usage: { cost: { total: 0.002 } } } }),
    JSON.stringify({ type: "compaction_end", reason: "threshold", result: { summary: "s", usage: { cost: { total: 0.003 } } }, aborted: false }),
    JSON.stringify({ type: "entry_appended", entry: { type: "usage", provider: "github-copilot", model: "gpt-6.2-sol", usage: { cost: { total: 0.004 } } } }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "github-copilot",
        model: "gpt-6.2-sol",
        responseModel: "gpt-6.2-sol-2026",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "internal" },
          { type: "text", text: "First\u2028part" },
          { type: "text", text: "Second part" },
        ],
        usage: { cost: { total: 0.02 } },
      },
    }),
    JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", usage: { cost: { total: 50 } } }], willRetry: false }),
  ].join("\r\n") + "\r\n";

  const result = parsePiJsonOutput(stream, "github-copilot/gpt-6.2-sol");
  assert.equal(result.output, "First\u2028part\nSecond part");
  assert.ok(Math.abs(result.costUsd - 0.039) < 1e-9);
  assert.equal(result.model, "github-copilot/gpt-6.2-sol-2026");
});

test("parsePiJsonOutput falls back to requested model and zero cost when usage or model metadata is missing", () => {
  const stream = jsonl([
    { type: "entry_appended", entry: { type: "usage", usage: { cost: { total: -5 } } } },
    { type: "compaction_end", result: { usage: { cost: { total: Number.NaN } } } },
    { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } },
  ]);
  assert.deepEqual(parsePiJsonOutput(stream, "openai/gpt-5"), {
    output: "ok",
    costUsd: 0,
    model: "openai/gpt-5",
  });
  assert.equal(parsePiJsonOutput(stream).model, null);
});

test("parsePiJsonOutput rejects missing assistant message, error/aborted/length stopReason, and invalid JSON", () => {
  assert.throws(() => parsePiJsonOutput(""), /assistant/i);
  assert.throws(() => parsePiJsonOutput(jsonl([{ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "rate limit", content: [] } }])), /rate limit/);
  assert.throws(() => parsePiJsonOutput(jsonl([{ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } }])), /aborted/);
  assert.throws(() => parsePiJsonOutput(jsonl([{ type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "cut" }] } }])), /truncated|length/i);
  assert.throws(() => parsePiJsonOutput("{not valid json\n"), /JSON|SyntaxError|Expected/i);
});

test("runPiReview passes the selected model explicitly in json mode with the review skill", async () => {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const modelFlag = args[args.indexOf("--model") + 1];
    const [provider, model] = modelFlag.split("/");
    return {
      stdout: jsonl([
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider,
            model,
            stopReason: "stop",
            content: [{ type: "text", text: '```json\n{"summary":"ok","findings":[]}\n```' }],
            usage: { cost: { total: 0.0125 } },
          },
        },
      ]),
    };
  };
  const prompt = buildReviewPrompt({
    repo: "example-org/payments-api",
    pr: { number: 3, title: "Fix bug", body: "Details" },
    baseRefName: "main",
  });
  assert.match(prompt, /origin\/main/);
  assert.match(prompt, /"findings"/);

  const out = await runPiReview({ workDir: "/tmp/work", prompt, model: "github-copilot/gpt-6.2-sol", timeoutMs: 60_000, exec });
  assert.equal(calls[0].args[calls[0].args.indexOf("--model") + 1], "github-copilot/gpt-6.2-sol");
  assert.equal(calls[0].args[calls[0].args.indexOf("--mode") + 1], "json");
  assert.equal(calls[0].cmd, "pi");
  assert.ok(calls[0].args.includes("-p"));
  assert.ok(calls[0].args.includes("--no-session"));
  assert.ok(calls[0].args.includes("--no-context-files"));
  assert.ok(calls[0].args.includes(SKILL_PATH));
  assert.equal(calls[0].opts.cwd, "/tmp/work");
  assert.match(out.output, /findings/);
  assert.equal(out.costUsd, 0.0125);
  assert.equal(out.model, "github-copilot/gpt-6.2-sol");

  const second = await runPiReview({ workDir: "/tmp/work", prompt, model: "anthropic/claude-opus-5-5", exec });
  assert.equal(calls[1].args[calls[1].args.indexOf("--model") + 1], "anthropic/claude-opus-5-5");
  assert.equal(second.model, "anthropic/claude-opus-5-5");
});

test("runPiFollowUp runs pi in json mode without the OCR skill", async () => {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return {
      stdout: jsonl([
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "github-copilot",
            model: "gpt-6.2-sol",
            stopReason: "stop",
            content: [{ type: "text", text: '{"version":1,"resolutions":[]}' }],
            usage: { cost: { total: 0.0035 } },
          },
        },
      ]),
    };
  };

  const out = await runPiFollowUp({ workDir: "/tmp/work", prompt: "check threads", model: "github-copilot/gpt-6.2-sol", exec });
  assert.equal(calls[0].cmd, "pi");
  assert.equal(calls[0].args[calls[0].args.indexOf("--mode") + 1], "json");
  assert.ok(calls[0].args.includes("-p"));
  assert.ok(calls[0].args.includes("--no-session"));
  assert.ok(calls[0].args.includes("--no-context-files"));
  assert.equal(calls[0].args.includes("--skill"), false);
  assert.equal(calls[0].opts.cwd, "/tmp/work");
  assert.deepEqual(out, {
    output: '{"version":1,"resolutions":[]}',
    costUsd: 0.0035,
    model: "github-copilot/gpt-6.2-sol",
  });
});

test("runPiRepair sends previous analysis over stdin with no tools or persisted session", async () => {
  const data = { prompt: "Return contract version 2", output: "original analysis",
    validationError: "Invalid findings[0].rationale", context: { discussions: [] } };
  const result = await runPiRepair({ workDir: "/tmp/work", model: "anthropic/claude-opus-5-5", ...data,
    exec: async (cmd, args, opts) => {
      assert.equal(cmd, "pi");
      for (const flag of ["--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-session", "--no-context-files"]) {
        assert.ok(args.includes(flag), flag);
      }
      assert.equal(args.includes("--skill"), false);
      assert.equal(args[args.indexOf("--model") + 1], "anthropic/claude-opus-5-5");
      assert.equal(opts.cwd, "/tmp/work");
      assert.equal(opts.timeoutMs, 120_000);
      assert.deepEqual(JSON.parse(opts.input), data);
      return { stdout: jsonl([{ type: "message_end", message: { role: "assistant", stopReason: "stop",
        content: [{ type: "text", text: '{"version":2}' }], usage: { cost: { total: 0.02 } } } }]) };
    } });
  assert.deepEqual(result, { output: '{"version":2}', costUsd: 0.02, model: "anthropic/claude-opus-5-5" });
});
