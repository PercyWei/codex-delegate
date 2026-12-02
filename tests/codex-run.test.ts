import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { RunMeta } from "../src/shared/events.ts";

const bundle = resolve("plugin/dist/codex-run.mjs");
const mockCodex = String.raw`#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const lastMessage = args[args.indexOf("-o") + 1];
writeFileSync(join(dirname(lastMessage), "invocation.json"), JSON.stringify({ args, prompt, cwd: process.cwd() }));
const emit = (record, terminator = "\n") => process.stdout.write(JSON.stringify(record) + terminator);
if (process.env.MOCK_CODEX_IGNORE_SIGTERM === "yes") process.on("SIGTERM", () => {});
emit({ type: "thread.started", thread_id: "test-session" });
emit({ type: "item.started", item: { type: "command_execution", id: "command-1", command: "echo test", status: "in_progress" } });
if (process.env.MOCK_CODEX_BLOCK === "yes") setInterval(() => {}, 1000);
else if (process.env.MOCK_CODEX_FAIL) {
  process.stderr.write("mock Codex diagnostic\n");
  emit({ type: "turn.failed", error: { message: "fixture rejected the task" } });
  process.exitCode = process.env.MOCK_CODEX_FAIL === "zero" ? 0 : 12;
} else {
  await new Promise(resolve => setTimeout(resolve, 20));
  emit({ type: "item.completed", item: { type: "command_execution", id: "command-1", command: "echo test", status: "completed", aggregated_output: "test\n", exit_code: 0 } });
  if (process.env.MOCK_CODEX_EDIT === "yes") appendFileSync("note.txt", "codex changed this\n");
  emit({ type: "item.completed", item: { type: "agent_message", id: "message-1", text: "response from events" } });
  if (process.env.MOCK_CODEX_OMIT_LAST_MESSAGE !== "yes") writeFileSync(lastMessage, "response from last-message file\n");
  emit({ type: "turn.completed", usage: { input_tokens: 42, cached_input_tokens: 12, output_tokens: 11, reasoning_tokens: 3 } }, "");
}
`;

function fixture(t: TestContext) {
  const root = mkdtempSync(resolve(".codex-run-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  const codexHome = join(root, "codex-home");
  const settingsPath = join(root, "settings.json");
  const binary = join(root, "codex");
  mkdirSync(cwd);
  mkdirSync(codexHome);
  writeFileSync(binary, mockCodex, { mode: 0o755 });
  writeFileSync(join(codexHome, "config.toml"), 'model = "configured-model"\nmodel_reasoning_effort = "high"\nsandbox_mode = "workspace-write"\napproval_policy = "on-request"\n');
  const env = {
    ...process.env,
    CODEX_DELEGATE_CODEX_PATH: binary,
    CODEX_DELEGATE_DATA_DIR: join(root, "data"),
    CODEX_DELEGATE_SETTINGS_PATH: settingsPath,
    CODEX_HOME: codexHome,
    GIT_CEILING_DIRECTORIES: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
  const runDir = (runId: string) => join(env.CODEX_DELEGATE_DATA_DIR, "runs", runId);
  const meta = (runId: string): RunMeta => JSON.parse(readFileSync(join(runDir(runId), "meta.json"), "utf8"));
  const invocation = (runId: string): { args: string[]; prompt: string; cwd: string } =>
    JSON.parse(readFileSync(join(runDir(runId), "invocation.json"), "utf8"));
  const run = (args: string[], input = "", extraEnv: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [bundle, "--cwd", cwd, ...args], {
      env: { ...env, ...extraEnv }, input, encoding: "utf8", timeout: 15_000,
    });
  function git(...args: string[]): void {
    const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  function initGit(): void {
    git("init", "-q");
    writeFileSync(join(cwd, "note.txt"), "before\n");
    git("add", "note.txt");
    git("-c", "user.name=Codex Delegate Test", "-c", "user.email=codex-test@example.invalid", "commit", "-qm", "fixture");
  }
  return { root, cwd, settingsPath, binary, env, runDir, meta, invocation, run, git, initGit };
}

test("exec passes -C and independent explicit/plugin overrides, and records JSONL and Git changes", t => {
  const f = fixture(t);
  f.initGit();
  writeFileSync(f.settingsPath, JSON.stringify({ default_model: "plugin-model", default_reasoning_effort: " ultra " }));
  const runId = "exec-git";
  const result = f.run([
    "--run-id", runId, "--conversation-id", "test-conversation", "--model", " explicit-model ", "implement a change",
  ], "", { MOCK_CODEX_EDIT: "yes" });
  assert.equal(result.status, 0, result.stderr);
  const lastMessagePath = join(f.runDir(runId), "last-message.md");
  assert.deepEqual(f.invocation(runId), {
    cwd: f.cwd,
    prompt: "implement a change",
    args: ["exec", "--json", "-C", f.cwd, "-m", "explicit-model", "-c", 'model_reasoning_effort="ultra"',
      "-o", lastMessagePath, "-"],
  });
  const meta = f.meta(runId);
  assert.equal(meta.status, "completed");
  assert.equal(meta.runId, runId);
  assert.equal(meta.conversationId, "test-conversation");
  assert.equal(meta.sessionId, "test-session");
  assert.equal(meta.prompt, "implement a change");
  assert.equal(meta.model, "explicit-model");
  assert.equal(meta.modelSource, "explicit");
  assert.equal(meta.reasoningEffort, "ultra");
  assert.equal(meta.effortSource, "plugin_default");
  assert.deepEqual(meta.command, [f.binary, ...f.invocation(runId).args]);
  assert.deepEqual(meta.usage, { inputTokens: 42, cachedInputTokens: 12, outputTokens: 11, reasoningTokens: 3 });
  assert.ok(meta.pid && meta.childPid && meta.durationMs && meta.endedAt);
  const commandTiming = meta.commandTimings?.["item-command-1"];
  assert.ok(commandTiming?.startedAt && commandTiming.endedAt);
  assert.ok(Date.parse(commandTiming.endedAt) > Date.parse(commandTiming.startedAt));
  assert.equal(meta.gitStatus, " M note.txt");
  const eventsText = readFileSync(join(f.runDir(runId), "events.jsonl"), "utf8");
  assert.ok(eventsText.endsWith("\n"));
  assert.deepEqual(eventsText.trimEnd().split("\n").map(line => JSON.parse(line).type),
    ["thread.started", "item.started", "item.completed", "item.completed", "turn.completed"]);
  assert.match(readFileSync(join(f.runDir(runId), "diff.patch"), "utf8"), /\+codex changed this/);
  assert.match(result.stdout, /^RUN_ID: exec-git\nSESSION_ID: test-session\nSTATUS: completed\nEXIT_CODE: 0\nMODEL: explicit-model\nEFFORT: ultra\nDURATION: \d+ms\nLAST_MESSAGE_FILE: /);
  assert.match(result.stdout, /response from last-message file/);
});

test("resume passes only the spawn cwd and inherits Codex config when plugin overrides are empty", t => {
  const f = fixture(t);
  writeFileSync(f.settingsPath, '{"default_model":"  ","default_reasoning_effort":null}');
  const promptPath = join(f.root, "resume.md");
  writeFileSync(promptPath, "follow-up\nwith details\n");
  const runId = "resume-explicit";
  const result = f.run(["--mode", "resume", "--run-id", runId, "--resume-session", "old-session",
    "--parent-run-id", "old-run", "--prompt-file", promptPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.invocation(runId), {
    cwd: f.cwd,
    prompt: "follow-up\nwith details\n",
    args: ["exec", "resume", "--json", "--skip-git-repo-check", "-o", join(f.runDir(runId), "last-message.md"), "old-session", "-"],
  });
  const meta = f.meta(runId);
  assert.equal(meta.mode, "resume");
  assert.equal(meta.parentRunId, "old-run");
  assert.equal(meta.resumeSession, "old-session");
  assert.equal(meta.model, "configured-model");
  assert.equal(meta.modelSource, "codex_config");
  assert.equal(meta.reasoningEffort, "high");
  assert.equal(meta.effortSource, "codex_config");
  assert.equal(readFileSync(join(f.runDir(runId), "diff.patch"), "utf8"), "");

  writeFileSync(f.settingsPath, '{"default_model":" plugin-model ","default_reasoning_effort":"medium"}');
  const last = f.run(["--mode", "resume", "--effort", " low ", "-"], "piped follow-up");
  assert.equal(last.status, 0, last.stderr);
  const autoId = last.stdout.match(/^RUN_ID: (run-\d{8}-\d{6}-[a-f0-9]{4})/m)?.[1];
  assert.ok(autoId);
  assert.deepEqual(f.invocation(autoId).args, ["exec", "resume", "--json", "-m", "plugin-model", "-c",
    'model_reasoning_effort="low"', "--skip-git-repo-check", "-o", join(f.runDir(autoId), "last-message.md"), "--last", "-"]);
  assert.equal(f.invocation(autoId).prompt, "piped follow-up");
  assert.equal(f.meta(autoId).modelSource, "plugin_default");
  assert.equal(f.meta(autoId).effortSource, "explicit");
});

test("review uses the correct target flags, omits -C and only passes stdin marker when there is a prompt", t => {
  const f = fixture(t);
  const base = f.run(["--run-id", "review-base", "--mode", "review", "--review-base", "main"], "", {
    CODEX_DELEGATE_CODEX_PATH: undefined, PATH: `${f.root}${delimiter}${process.env.PATH ?? ""}`,
  });
  assert.equal(base.status, 0, base.stderr);
  assert.deepEqual(f.invocation("review-base"), {
    cwd: f.cwd,
    prompt: "",
    args: ["exec", "review", "--json", "--base", "main", "--skip-git-repo-check", "-o",
      join(f.runDir("review-base"), "last-message.md")],
  });
  const commit = f.run(["--run-id", "review-commit", "--mode", "review", "--review-commit", "abc123"], "inspect this commit",
    { MOCK_CODEX_OMIT_LAST_MESSAGE: "yes" });
  assert.equal(commit.status, 0, commit.stderr);
  assert.deepEqual(f.invocation("review-commit"), {
    cwd: f.cwd,
    prompt: "inspect this commit",
    args: ["exec", "review", "--json", "--commit", "abc123", "--skip-git-repo-check", "-o",
      join(f.runDir("review-commit"), "last-message.md"), "-"],
  });
  assert.match(commit.stdout, /response from events/);
  const uncommitted = f.run(["--run-id", "review-uncommitted", "--mode", "review", "--review-uncommitted"]);
  assert.equal(uncommitted.status, 0, uncommitted.stderr);
  assert.deepEqual(f.invocation("review-uncommitted").args.slice(0, 4), ["exec", "review", "--json", "--uncommitted"]);
});

test("caps a large Git diff at 200 KiB and includes staged and unstaged changes in a normal patch", t => {
  const f = fixture(t);
  f.initGit();
  writeFileSync(join(f.cwd, "staged.txt"), "staged fixture\n");
  f.git("add", "staged.txt");
  writeFileSync(join(f.cwd, "note.txt"), "unstaged fixture\n");
  let result = f.run(["--run-id", "staged", "inspect"], "");
  assert.equal(result.status, 0, result.stderr);
  const diff = readFileSync(join(f.runDir("staged"), "diff.patch"), "utf8");
  assert.match(diff, /\+unstaged fixture/);
  assert.match(diff, /\+staged fixture/);

  writeFileSync(join(f.cwd, "note.txt"), `${"超".repeat(300)}\n`.repeat(1000));
  result = f.run(["--run-id", "large-diff", "inspect"]);
  assert.equal(result.status, 0, result.stderr);
  const patch = join(f.runDir("large-diff"), "diff.patch");
  assert.ok(statSync(patch).size <= 200 * 1024);
  assert.ok(statSync(patch).size > 190 * 1024);
  assert.match(readFileSync(patch, "utf8"), /\[git output truncated\]\n$/);
});

test("reports Codex failure and spawn failure while retaining actual exit status and stderr", t => {
  const f = fixture(t);
  const result = f.run(["--run-id", "child-failure", "fail"], "", { MOCK_CODEX_FAIL: "yes" });
  assert.equal(result.status, 12, result.stderr);
  assert.match(result.stdout, /STATUS: failed\nEXIT_CODE: 12/);
  assert.match(result.stdout, /fixture rejected the task/);
  assert.equal(f.meta("child-failure").errorMessage, "fixture rejected the task");
  assert.equal(f.meta("child-failure").exitCode, 12);
  assert.match(readFileSync(join(f.runDir("child-failure"), "stderr.log"), "utf8"), /mock Codex diagnostic/);

  const zero = f.run(["--run-id", "failed-turn", "fail"], "", { MOCK_CODEX_FAIL: "zero" });
  assert.equal(zero.status, 0, zero.stderr);
  assert.match(zero.stdout, /STATUS: failed\nEXIT_CODE: 0/);
  assert.equal(f.meta("failed-turn").errorMessage, "fixture rejected the task");

  const missing = f.run(["--run-id", "spawn-failure", "fail"], "", { CODEX_DELEGATE_CODEX_PATH: join(f.root, "missing-codex") });
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(f.meta("spawn-failure").status, "failed");
  assert.match(f.meta("spawn-failure").errorMessage ?? "", /ENOENT/);
});

async function checkActiveRun(t: TestContext, stopFromMonitor: boolean): Promise<void> {
  const f = fixture(t);
  const runId = "active-run";
  const dir = f.runDir(runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({
    runId, status: "starting", startedAt: new Date().toISOString(), conversationId: "from-placeholder",
  }));
  const runner = spawn(process.execPath, [bundle, "--cwd", f.cwd, "--run-id", runId, "stay active"], {
    env: { ...f.env, MOCK_CODEX_BLOCK: "yes", ...(stopFromMonitor ? { MOCK_CODEX_IGNORE_SIGTERM: "yes" } : {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  runner.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  runner.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const launched = new Promise<number | null>((done, reject) => {
    runner.once("error", reject);
    runner.once("close", done);
  });
  const timeout = AbortSignal.timeout(10_000);
  try {
    while (!existsSync(join(dir, "events.jsonl")) || f.meta(runId).sessionId !== "test-session" || !f.meta(runId).childPid) {
      await delay(20, undefined, { signal: timeout });
    }
    assert.equal(f.meta(runId).status, "running");
    assert.equal(f.meta(runId).conversationId, "from-placeholder");
    const duplicate = f.run(["--run-id", runId, "replace an active task"]);
    assert.equal(duplicate.status, 1);
    assert.equal(f.invocation(runId).prompt, "stay active");
    if (stopFromMonitor) {
      const stop = spawnSync(process.execPath, ["--input-type=module", "-e",
        'import { stopRun } from "./src/shared/run-store.ts"; await stopRun(process.argv[1]);', runId], {
        env: f.env, encoding: "utf8", timeout: 5000,
      });
      assert.equal(stop.status, 0, stop.stderr);
    } else {
      assert.ok(runner.kill("SIGINT"));
    }
    while (runner.exitCode === null && runner.signalCode === null) {
      await delay(20, undefined, { signal: timeout });
    }
    const exitCode = stopFromMonitor ? 137 : 130;
    assert.equal(await launched, exitCode, stderr);
    assert.equal(f.meta(runId).status, "aborted");
    assert.equal(f.meta(runId).exitCode, exitCode);
    if (stopFromMonitor) assert.equal(f.meta(runId).errorMessage, "Stopped by user from Monitor panel");
    assert.match(stdout, /STATUS: aborted/);
    const after = f.run(["--run-id", runId, "replace an aborted task"]);
    assert.equal(after.status, 1);
    assert.equal(f.meta(runId).status, "aborted");
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) {
      const codexPid = f.meta(runId).childPid;
      if (codexPid) {
        try { process.kill(process.platform === "win32" ? codexPid : -codexPid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      runner.kill("SIGKILL");
      await launched;
    }
  }
}

test("rejects duplicate run IDs and forwards SIGINT with metadata visible mid-run", async t => {
  await checkActiveRun(t, false);
});

test("Monitor stop escalates ignored SIGTERM and keeps the stop reason through runner finalization", async t => {
  await checkActiveRun(t, true);
});
