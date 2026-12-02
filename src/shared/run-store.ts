import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { buildRunProjection } from "./events.ts";
import type { RunDetail, RunMeta, RunSummary } from "./events.ts";
import { getRunsDir, getSettingsPath } from "./paths.ts";
import type { DelegateSettings } from "./settings.ts";

const stopMessage = "Stopped by user from Monitor panel";

export function validateRunId(runId: string): string {
  if (typeof runId !== "string" || !/^[A-Za-z0-9._-]+$/.test(runId) || runId.includes("..") || runId === ".") {
    throw new Error("Invalid run ID");
  }
  return runId;
}

function runDirectory(runId: string): string {
  return path.join(getRunsDir(), validateRunId(runId));
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function readOptional(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return null;
  }
}

function targetAlive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "EPERM") return true;
    if (errorCode(error) === "ESRCH") return false;
    throw error;
  }
}

export function isPidAlive(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 2_147_483_647 && targetAlive(pid);
}

export function readRunMeta(runDir: string): RunMeta | null {
  const json = readOptional(path.join(runDir, "meta.json"));
  return json === null ? null : JSON.parse(json) as RunMeta;
}

function removeEmptyLock(lock: string) {
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
  }
}

function withMetaLock<T>(runDir: string, update: () => T): T {
  const owner = `${process.pid}-${randomUUID()}`;
  const lock = path.join(runDir, ".meta-lock");
  const candidate = path.join(runDir, `.meta-lock-${owner}`);
  mkdirSync(candidate);
  let acquired = false;
  try {
    // A non-empty directory cannot be replaced by another process acquiring the lock.
    mkdirSync(path.join(candidate, owner));
    const deadline = Date.now() + 2000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try {
        renameSync(candidate, lock);
        acquired = true;
        return update();
      } catch (error) {
        if (acquired || !["ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
      }
      let owners: string[];
      try {
        owners = readdirSync(lock);
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        throw error;
      }
      for (const stale of owners) {
        const pid = Number(stale.split("-")[0]);
        if (!isPidAlive(pid)) rmSync(path.join(lock, stale), { recursive: true, force: true });
      }
      removeEmptyLock(lock);
      if (Date.now() >= deadline) throw new Error("Timed out updating run metadata");
      Atomics.wait(sleeper, 0, 0, 10);
    }
  } finally {
    if (acquired) {
      rmSync(path.join(lock, owner), { recursive: true, force: true });
      removeEmptyLock(lock);
    } else {
      rmSync(candidate, { recursive: true, force: true });
    }
  }
}

function saveMeta(runDir: string, meta: RunMeta): void {
  const temporary = path.join(runDir, `.meta-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(meta, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, path.join(runDir, "meta.json"));
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function writeMetaAtomic(runDir: string, meta: RunMeta): void {
  withMetaLock(runDir, () => {
    const previous = readRunMeta(runDir);
    const next = { ...previous, ...nonemptyFields(meta) };
    if (previous?.status === "aborted" && previous.startedAt === meta.startedAt) {
      next.status = "aborted";
      next.errorMessage = previous.errorMessage ?? meta.errorMessage;
      next.endedAt = previous.endedAt ?? meta.endedAt;
      next.durationMs = previous.durationMs ?? meta.durationMs;
    }
    saveMeta(runDir, next);
  });
}

function nonemptyFields<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== "")) as T;
}

export function claimRun(runDir: string, meta: RunMeta): RunMeta {
  mkdirSync(runDir, { mode: 0o700, recursive: true });
  return withMetaLock(runDir, () => {
    const previous = readRunMeta(runDir);
    if (previous && previous.status !== "starting") throw new Error(`Run ID already exists: ${meta.runId}`);
    const next = { ...previous, ...nonemptyFields(meta) };
    saveMeta(runDir, next);
    return next;
  });
}

type Placeholder = Pick<RunMeta, "runId"> & Partial<Pick<RunMeta,
  "startedAt" | "cwd" | "prompt" | "mode" | "conversationId" | "model" | "modelSource"
  | "reasoningEffort" | "effortSource"
>>;

export function createOrTouchRunPlaceholder(partial: Placeholder): RunMeta {
  const runDir = runDirectory(partial.runId);
  mkdirSync(runDir, { mode: 0o700, recursive: true });
  return withMetaLock(runDir, () => {
    const previous = readRunMeta(runDir);
    if (!previous) {
      const meta: RunMeta = { startedAt: new Date().toISOString(), ...nonemptyFields(partial), status: "starting" };
      saveMeta(runDir, meta);
      return meta;
    }
    const missing = Object.fromEntries(Object.entries(nonemptyFields(partial)).filter(([key]) => {
      const existing = previous[key as keyof RunMeta];
      return existing === undefined || existing === null || existing === "";
    }));
    if (!Object.keys(missing).length) return previous;
    const next = { ...previous, ...missing };
    saveMeta(runDir, next);
    return next;
  });
}

function isOrphan(meta: RunMeta): boolean {
  const expired = Date.now() - Date.parse(meta.startedAt) > 60_000;
  return (meta.status === "running" || (meta.status === "starting" && expired)) && !isPidAlive(meta.pid ?? 0);
}

function reconcileRun(runDir: string): RunMeta | null {
  const previous = readRunMeta(runDir);
  if (!previous || !isOrphan(previous)) return previous;
  try {
    return withMetaLock(runDir, () => {
      const meta = readRunMeta(runDir);
      if (!meta || !isOrphan(meta)) return meta;
      const now = Date.now();
      const updated: RunMeta = {
        ...meta, status: "interrupted", endedAt: new Date(now).toISOString(),
        durationMs: Math.max(0, now - Date.parse(meta.startedAt)),
        errorMessage: meta.errorMessage || "Codex runner is no longer active",
      };
      saveMeta(runDir, updated);
      return updated;
    });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return null;
  }
}

export function listRuns(limit = 30): RunSummary[] {
  const runsDir = getRunsDir();
  let names: string[];
  try {
    names = readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[A-Za-z0-9._-]+$/.test(entry.name) && !entry.name.includes(".."))
      .map((entry) => entry.name);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return [];
  }
  return names.map((name) => reconcileRun(path.join(runsDir, name)))
    .filter((meta): meta is RunMeta => meta !== null)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId))
    .slice(0, Math.max(0, limit))
    .map(({ commandTimings: _timings, ...summary }) => summary);
}

export function getRunDetail(runId: string): RunDetail | null {
  const runDir = runDirectory(runId);
  const meta = reconcileRun(runDir);
  if (!meta) return null;
  return buildRunProjection(
    meta,
    readOptional(path.join(runDir, "events.jsonl")) ?? "",
    readOptional(path.join(runDir, "diff.patch")) ?? "",
    readOptional(path.join(runDir, "last-message.md")) ?? "",
  );
}

export function computeMonitorFingerprint(
  runs: RunSummary[], focusedRunId: string | null | undefined, settings: DelegateSettings,
): string {
  const hash = createHash("sha256");
  function addFile(file: string) {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    hash.update(stat ? `${stat.mtimeNs}:${stat.size};` : "-;");
  }
  hash.update(JSON.stringify([focusedRunId, runs.map((run) => run.runId), settings]));
  const runIds = new Set(runs.map((run) => run.runId));
  if (focusedRunId) runIds.add(focusedRunId);
  for (const runId of runIds) {
    const runDir = runDirectory(runId);
    for (const name of ["meta.json", "events.jsonl", "diff.patch"]) addFile(path.join(runDir, name));
  }
  addFile(getSettingsPath());
  return hash.digest("hex");
}

function sendSignal(target: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    throw error;
  }
}

function childSignalTarget(pid?: number): number | undefined {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return;
  const target = process.platform === "win32" ? pid : -pid;
  if (targetAlive(target)) return target;
}

export async function stopRun(runId: string): Promise<{ run_id: string }> {
  const runDir = runDirectory(runId);
  const meta = readRunMeta(runDir);
  if (!meta || meta.status !== "running") throw new Error(`Run is not running: ${runId}`);
  const runnerPid = meta.pid && isPidAlive(meta.pid) ? meta.pid : undefined;
  let target = childSignalTarget(meta.childPid) ?? runnerPid;
  if (!target || !sendSignal(target, "SIGTERM")) throw new Error(`Run is no longer active: ${runId}`);
  if (runnerPid && runnerPid !== target && runnerPid !== meta.childPid) sendSignal(runnerPid, "SIGTERM");

  const deadline = Date.now() + 2000;
  while (targetAlive(target) && Date.now() < deadline) {
    await setTimeout(100);
    if (target === runnerPid && !meta.childPid) {
      const child = childSignalTarget(readRunMeta(runDir)?.childPid);
      if (child && sendSignal(child, "SIGTERM")) target = child;
    }
  }
  if (targetAlive(target)) sendSignal(target, "SIGKILL");

  try {
    withMetaLock(runDir, () => {
      const current = readRunMeta(runDir);
      if (!current || current.startedAt !== meta.startedAt) return;
      const endedAt = current.endedAt ?? new Date().toISOString();
      saveMeta(runDir, {
        ...current, status: "aborted", endedAt,
        durationMs: current.durationMs ?? Math.max(0, Date.parse(endedAt) - Date.parse(current.startedAt)),
        errorMessage: stopMessage,
      });
    });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  return { run_id: runId };
}

export function deleteRun(runId: string): { run_id: string } {
  const runDir = runDirectory(runId);
  try {
    withMetaLock(runDir, () => {
      const meta = readRunMeta(runDir);
      const unfinished = meta?.status === "running" || (meta?.status === "aborted" && meta.exitCode === undefined);
      if (unfinished && (isPidAlive(meta.pid ?? 0) || isPidAlive(meta.childPid ?? 0))) {
        throw new Error(`Cannot delete an active run: ${runId}`);
      }
      rmSync(runDir, { recursive: true, force: true });
    });
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  return { run_id: runId };
}
