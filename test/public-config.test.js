import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadReposConfig } from "../src/state.js";

const root = new URL("../", import.meta.url);

test("git add excludes private repos.json but includes repos.EXAMPLE.json", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-public-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(new URL(".gitignore", root), path.join(dir, ".gitignore"));
  fs.writeFileSync(path.join(dir, "repos.json"), '{"repositories":["private-org/private-repo"]}');
  fs.writeFileSync(path.join(dir, "repos.EXAMPLE.json"), '{"repositories":["example-org/example-repo"]}');
  execFileSync("git", ["init", "--quiet", dir]);
  execFileSync("git", ["add", "."], { cwd: dir });
  const tracked = execFileSync("git", ["ls-files"], { cwd: dir, encoding: "utf8" }).trim().split("\n");
  assert.equal(tracked.includes("repos.json"), false);
  assert.equal(tracked.includes("repos.EXAMPLE.json"), true);
});

test("public example config is valid and contains only fictional repositories", () => {
  const file = new URL("repos.EXAMPLE.json", root);
  assert.ok(fs.existsSync(file), "Missing public example configuration");
  const config = loadReposConfig(file);
  assert.equal(config.model, "github-copilot/gpt-6.2-sol");
  assert.deepEqual(config.repositories, ["example-org/payments-api", "example-org/data-pipelines"]);
});

test("review skill path resolves from the current user's home", () => {
  const moduleUrl = new URL("src/git-cache.js", root).href;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { SKILL_PATH } from ${JSON.stringify(moduleUrl)}; process.stdout.write(SKILL_PATH);`,
  ], { encoding: "utf8", env: { ...process.env, HOME: "/tmp/pr-example-home" } });
  assert.equal(output, "/tmp/pr-example-home/.agents/skills/open-code-review-delegate");
});
