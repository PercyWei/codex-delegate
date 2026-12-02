import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { getRunsDir, getSettingsPath } from "../src/shared/paths.ts";
import {
  claimRun, computeMonitorFingerprint, createOrTouchRunPlaceholder, deleteRun, getRunDetail,
  isPidAlive, listRuns, readRunMeta, stopRun, validateRunId, writeMetaAtomic,
} from "../src/shared/run-store.ts";
import { readSettings, writeSettings } from "../src/shared/settings.ts";
import type { RunMeta } from "../src/shared/events.ts";

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(import.meta.dirname, ".store-test-"));
  const paths = {
    CODEX_DELEGATE_DATA_DIR: join(directory, "data"),
    CODEX_DELEGATE_SETTINGS_PATH: join(directory, "settings.json"),
  };
  for (const [key, value] of Object.entries(paths)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }));
}

test("run IDs reject traversal, empty IDs, and unsupported characters", () => {
  for (const invalid of ["", ".", "..", "../one", "a..b", "a/b", "a\\b", "a b", "á", "x\n"]) {
    assert.throws(() => validateRunId(invalid), /Invalid run ID/);
    assert.throws(() => getRunDetail(invalid), /Invalid run ID/);
    assert.throws(() => deleteRun(invalid), /Invalid run ID/);
  }
  assert.equal(validateRunId("run-0123.Y_z"), "run-0123.Y_z");
});

test("placeholder retains established metadata and fills missing fields across all statuses", (t) => {
  fixture(t);
  const runId = "run-main";
  const runDir = join(getRunsDir(), runId);
  const initial = createOrTouchRunPlaceholder({ runId, cwd: "/project", prompt: "original" });
  assert.equal(initial.status, "starting");
  assert.equal(createOrTouchRunPlaceholder({ runId, prompt: "new" }).prompt, "original");
  const running = claimRun(runDir, { ...initial, status: "running", pid: process.pid });
  assert.throws(() => claimRun(runDir, running), /already exists/);
  assert.throws(() => deleteRun(runId), /active run/);
  assert.equal(createOrTouchRunPlaceholder({ runId, conversationId: "conversation", prompt: "replacement" }).status, "running");
  assert.equal(readRunMeta(runDir)?.prompt, "original");
  assert.equal(readRunMeta(runDir)?.conversationId, "conversation");
  writeMetaAtomic(runDir, { ...running, prompt: "" });
  assert.equal(readRunMeta(runDir)?.prompt, "original");
  for (const status of ["completed", "failed", "interrupted", "aborted"] as const) {
    writeMetaAtomic(runDir, { ...running, status, exitCode: 0 });
    assert.equal(createOrTouchRunPlaceholder({ runId, model: "gpt-from-monitor" }).status, status);
  }
  assert.equal(readRunMeta(runDir)?.model, "gpt-from-monitor");
  deleteRun(runId);
  assert(!existsSync(runDir));
  assert.equal(getRunDetail(runId), null);
});

test("listRuns orders, limits, and persists orphan status without interrupting a live PID", (t) => {
  fixture(t);
  assert.deepEqual(listRuns(), []);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  assert(!isPidAlive(dead));
  assert(isPidAlive(process.pid));
  assert(!isPidAlive(-1));
  assert(!isPidAlive(2 ** 40));
  const oldTime = new Date(Date.now() - 120_000).toISOString();
  const laterTime = new Date(Date.now() - 90_000).toISOString();
  createOrTouchRunPlaceholder({ runId: "old", startedAt: oldTime });
  createOrTouchRunPlaceholder({ runId: "new" });
  writeMetaAtomic(join(getRunsDir(), "new"), {
    runId: "new", startedAt: laterTime, status: "running", pid: dead,
  });
  const live: RunMeta = { runId: "live", startedAt: oldTime, status: "starting", pid: process.pid };
  createOrTouchRunPlaceholder({ runId: live.runId });
  writeMetaAtomic(join(getRunsDir(), live.runId), live);
  createOrTouchRunPlaceholder({ runId: "recent" });
  assert.deepEqual(listRuns(2).map((run) => [run.runId, run.status]), [["recent", "starting"], ["new", "interrupted"]]);
  assert.equal(readRunMeta(join(getRunsDir(), "old"))?.status, "interrupted");
  assert.equal(readRunMeta(join(getRunsDir(), "new"))?.status, "interrupted");
  assert.equal(getRunDetail("live")?.status, "starting");
});

test("fingerprints track focus, the three run files, and settings independently", (t) => {
  fixture(t);
  createOrTouchRunPlaceholder({ runId: "watch" });
  const runDir = join(getRunsDir(), "watch");
  const runs = listRuns();
  const fingerprint = (focus = "watch") => computeMonitorFingerprint(runs, focus, readSettings());
  let before = fingerprint();
  assert.equal(before, fingerprint());
  assert.notEqual(before, fingerprint("other"));
  for (const name of ["events.jsonl", "diff.patch", "meta.json"]) {
    if (name === "meta.json") createOrTouchRunPlaceholder({ runId: "watch", conversationId: "changed" });
    else writeFileSync(join(runDir, name), "changed");
    const changed = fingerprint();
    assert.notEqual(changed, before);
    before = changed;
  }
  writeSettings({ default_model: null });
  assert(existsSync(getSettingsPath()));
  assert.notEqual(fingerprint(), before);
  assert.equal(getRunDetail("watch")?.diff, "changed");
});

test("stopRun signals an actual process and saves an aborted run", { timeout: 6000 }, async (t) => {
  fixture(t);
  const child = spawn(process.execPath, ["-e",
    "process.on('SIGTERM', () => process.exit(7)); console.log('ready'); setInterval(() => {}, 1000);",
  ], { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  await once(child.stdout!, "data");
  const runId = "stoppable";
  const runDir = join(getRunsDir(), runId);
  const initial = createOrTouchRunPlaceholder({ runId });
  writeMetaAtomic(runDir, { ...initial, status: "running", pid: child.pid, childPid: child.pid });
  assert.deepEqual(await stopRun(runId), { run_id: runId });
  const [code, signal] = await exited;
  if (process.platform === "win32") assert.equal(signal, "SIGTERM");
  else assert.equal(code, 7);
  assert.equal(readRunMeta(runDir)?.status, "aborted");
  assert.equal(readRunMeta(runDir)?.errorMessage, "Stopped by user from Monitor panel");
  assert.equal(isPidAlive(child.pid!), false);
  assert.deepEqual(deleteRun(runId), { run_id: runId });
  assert(!existsSync(runDir));
});

test("stopRun picks up a child process attached during launcher startup", { timeout: 6000 }, async (t) => {
  if (process.platform === "win32") return;
  fixture(t);
  const launcher = spawn(process.execPath, ["-e",
    "process.on('SIGTERM', () => console.log('received')); console.log('ready'); setInterval(() => {}, 1000);",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => launcher.kill("SIGKILL"));
  await once(launcher.stdout!, "data");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    detached: true, stdio: "ignore",
  });
  t.after(() => child.kill("SIGKILL"));
  const exited = once(child, "exit");
  const runId = "starting-child";
  const runDir = join(getRunsDir(), runId);
  const initial = createOrTouchRunPlaceholder({ runId });
  const active = claimRun(runDir, { ...initial, status: "running", pid: launcher.pid });
  const linked = once(launcher.stdout!, "data").then(() => writeMetaAtomic(runDir, { ...active, childPid: child.pid }));
  await Promise.all([stopRun(runId), linked]);
  assert.deepEqual(await exited, [null, "SIGTERM"]);
  assert(isPidAlive(launcher.pid!));
  assert.equal(getRunDetail(runId)?.status, "aborted");
});
