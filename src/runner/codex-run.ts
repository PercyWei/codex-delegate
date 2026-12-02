import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync, appendFileSync, constants, existsSync, readFileSync,
  readdirSync, statSync, writeFileSync,
} from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createEventState, parseEventLine } from "../shared/events.ts";
import { getRunsDir } from "../shared/paths.ts";
import { claimRun, readRunMeta, validateRunId, writeMetaAtomic } from "../shared/run-store.ts";
import { resolveEffectiveModel } from "../shared/settings.ts";

const PATCH_LIMIT = 200 * 1024;
const OUTPUT_TRUNCATED = Buffer.from("\n[git output truncated]\n");

function truncateGitOutput(output: Buffer): Buffer {
  let end = Math.min(output.length, PATCH_LIMIT - OUTPUT_TRUNCATED.length);
  while ((output[end] & 0xc0) === 0x80) end--;
  return Buffer.concat([output.subarray(0, end), OUTPUT_TRUNCATED]);
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveCodexBinary(): string | undefined {
  const override = process.env.CODEX_DELEGATE_CODEX_PATH;
  if (override) return resolve(override);

  const executable = process.platform === "win32" ? "codex.exe" : "codex";
  for (const directory of process.env.PATH?.split(delimiter) ?? []) {
    const candidate = resolve(directory, executable);
    if (isExecutable(candidate)) return candidate;
  }

  const nvm = join(homedir(), ".nvm", "versions", "node");
  const versions = existsSync(nvm) ? readdirSync(nvm) : [];
  return [
    ...versions
      .filter(version => /^v\d+\.\d+\.\d+$/.test(version))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map(version => join(nvm, version, "bin", executable)),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  ].find(isExecutable);
}

function defaultRunId(): string {
  const timestamp = new Date().toISOString();
  const date = timestamp.slice(0, 10).replaceAll("-", "");
  const time = timestamp.slice(11, 19).replaceAll(":", "");
  return `run-${date}-${time}-${randomBytes(2).toString("hex")}`;
}

async function readPrompt(promptFile: string | undefined, positionals: string[]): Promise<string> {
  if (promptFile !== undefined) {
    if (positionals.length) throw new Error("Choose either --prompt-file or a positional prompt.");
    return readFileSync(promptFile, "utf8");
  }
  if (positionals.length && !(positionals.length === 1 && positionals[0] === "-")) {
    return positionals.join(" ");
  }
  if (!positionals.length && process.stdin.isTTY) return "";
  let prompt = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) prompt += chunk;
  return prompt;
}

function gitOutput(cwd: string, args: string[], stderrPath: string): Buffer {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: PATCH_LIMIT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error && "code" in result.error && result.error.code === "ENOBUFS") {
    return truncateGitOutput(result.stdout);
  }
  if (result.status !== 0) {
    const message = result.error?.message ?? result.stderr.toString("utf8").trim();
    appendFileSync(stderrPath, `\ngit ${args[0]}: ${message}\n`);
    return Buffer.alloc(0);
  }
  return result.stdout;
}

function captureGit(cwd: string, diffPath: string, stderrPath: string): string {
  const status = gitOutput(cwd, ["status", "--short"], stderrPath).toString("utf8").trimEnd();
  const hasHead = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "HEAD"], { stdio: "ignore" }).status === 0;
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  const diff = gitOutput(cwd, [...diffArgs, ...(hasHead ? ["HEAD"] : []), "--"], stderrPath);
  if (hasHead || diff.length >= PATCH_LIMIT) {
    writeFileSync(diffPath, diff);
  } else {
    const staged = gitOutput(cwd, [...diffArgs, "--cached", "--"], stderrPath);
    const combined = Buffer.concat([staged, diff]);
    writeFileSync(diffPath, combined.length <= PATCH_LIMIT ? combined : truncateGitOutput(combined));
  }
  return status;
}

async function run(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "run-id": { type: "string" }, cwd: { type: "string" }, mode: { type: "string" },
      "resume-session": { type: "string" }, "parent-run-id": { type: "string" },
      "review-base": { type: "string" }, "review-commit": { type: "string" },
      "review-uncommitted": { type: "boolean" }, model: { type: "string" }, effort: { type: "string" },
      "conversation-id": { type: "string" }, "prompt-file": { type: "string" },
    },
  });
  const mode = values.mode ?? "exec";
  if (mode !== "exec" && mode !== "resume" && mode !== "review") throw new Error(`Invalid mode: ${mode}`);
  const runId = validateRunId(values["run-id"] ?? defaultRunId());
  const parentRunId = values["parent-run-id"];
  if (parentRunId !== undefined) validateRunId(parentRunId);
  const resumeSession = values["resume-session"];
  if (resumeSession !== undefined && mode !== "resume") throw new Error("--resume-session requires --mode resume.");
  const reviewFlags = [
    ...(values["review-base"] === undefined ? [] : ["--base", values["review-base"]]),
    ...(values["review-commit"] === undefined ? [] : ["--commit", values["review-commit"]]),
    ...(values["review-uncommitted"] ? ["--uncommitted"] : []),
  ];
  if (reviewFlags.length && mode !== "review") throw new Error("Review flags require --mode review.");
  if ([values["review-base"], values["review-commit"], values["review-uncommitted"]]
    .filter(value => value !== undefined).length > 1) throw new Error("Choose one review target.");

  const cwd = resolve(values.cwd ?? process.cwd());
  const prompt = await readPrompt(values["prompt-file"], positionals);
  const { cliModel, displayModel, modelSource, cliEffort, displayEffort, effortSource } = resolveEffectiveModel({
    explicitModel: values.model, explicitEffort: values.effort,
  });
  let isGit = false;
  try {
    isGit = execFileSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim() === "true";
  } catch {
    // Codex can run in a directory without a Git worktree.
  }

  const runDir = resolve(getRunsDir(), runId);
  const eventsPath = join(runDir, "events.jsonl");
  const lastMessagePath = join(runDir, "last-message.md");
  const diffPath = join(runDir, "diff.patch");
  const stderrPath = join(runDir, "stderr.log");
  const sharedArgs = [
    ...(cliModel ? ["-m", cliModel] : []),
    ...(cliEffort ? ["-c", `model_reasoning_effort=${JSON.stringify(cliEffort)}`] : []),
    ...(isGit ? [] : ["--skip-git-repo-check"]),
    "-o", lastMessagePath,
  ];
  const args = mode === "resume" ? ["exec", "resume", "--json", ...sharedArgs, resumeSession || "--last", "-"]
    : mode === "review" ? ["exec", "review", "--json", ...reviewFlags, ...sharedArgs, ...(prompt ? ["-"] : [])]
    : ["exec", "--json", "-C", cwd, ...sharedArgs, "-"];
  const binary = resolveCodexBinary();
  const startedAt = new Date();
  let child: ChildProcessWithoutNullStreams | undefined;
  let abortedSignal: NodeJS.Signals | undefined;
  function signalChild(signal: NodeJS.Signals): void {
    if (!child?.pid) return;
    try {
      process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  function onSignal(signal: NodeJS.Signals): void {
    abortedSignal ??= signal;
    signalChild(signal);
  }
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let timer: NodeJS.Timeout | undefined;
  try {
    const meta = claimRun(runDir, {
      runId, status: "running", pid: process.pid, cwd, mode, prompt,
      model: displayModel, modelSource, reasoningEffort: displayEffort, effortSource,
      startedAt: startedAt.toISOString(),
      ...(binary ? { command: [binary, ...args] } : {}),
      ...(values["conversation-id"] === undefined ? {} : { conversationId: values["conversation-id"] }),
      ...(parentRunId === undefined ? {} : { parentRunId }),
      ...(resumeSession === undefined ? {} : { resumeSession }),
    });
    for (const file of [eventsPath, lastMessagePath, diffPath, stderrPath]) writeFileSync(file, "", { mode: 0o600 });
    const state = createEventState();
    let lastFlush = Date.now();
    let errorMessage = binary ? undefined : "Codex CLI not found. Set CODEX_DELEGATE_CODEX_PATH.";
    let stderrTail = Buffer.alloc(0);
    let exitCode = 1;
    let storageFailed = false;
    function persistOutput(write: () => void): void {
      if (storageFailed) return;
      try {
        write();
      } catch (error) {
        storageFailed = true;
        errorMessage ??= `Cannot record Codex output: ${String(error)}`;
        signalChild("SIGKILL");
      }
    }
    function flushEvents(): void {
      clearTimeout(timer);
      timer = undefined;
      Object.assign(meta, {
        sessionId: state.sessionId,
        errorMessage: state.errorMessage,
        usage: state.usage,
        commandTimings: Object.fromEntries(state.commandTimings),
      });
      persistOutput(() => writeMetaAtomic(runDir, meta));
      lastFlush = Date.now();
    }

    if (binary) {
      child = spawn(binary, args, {
        cwd, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"],
      });
      const currentChild = child;
      const finished = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
        currentChild.once("close", (code, signal) => done({ code, signal }));
      });
      currentChild.on("error", error => { errorMessage ??= error.message; });
      currentChild.stdin.on("error", error => {
        if ((error as NodeJS.ErrnoException).code !== "EPIPE") errorMessage ??= error.message;
      });
      if (child.pid) {
        meta.childPid = child.pid;
        writeMetaAtomic(runDir, meta);
      }
      if (abortedSignal) signalChild(abortedSignal);
      currentChild.stderr.on("data", (chunk: Buffer) => {
        persistOutput(() => appendFileSync(stderrPath, chunk));
        stderrTail = Buffer.concat([stderrTail, chunk.subarray(-4000)]).subarray(-4000);
      });
      const lines = createInterface({ input: currentChild.stdout, crlfDelay: Infinity });
      lines.on("line", line => {
        persistOutput(() => appendFileSync(eventsPath, `${line}\n`));
        parseEventLine(state, line);
        const remaining = 250 - (Date.now() - lastFlush);
        if (remaining <= 0 || meta.sessionId !== state.sessionId
          || meta.usage !== state.usage || meta.errorMessage !== state.errorMessage) {
          flushEvents();
        } else {
          timer ??= setTimeout(flushEvents, remaining);
        }
      });
      currentChild.stdin.end(prompt);
      const { code, signal } = await finished;
      child = undefined;
      exitCode = signal ? 128 + osConstants.signals[signal] : code !== null && code >= 0 ? code : 1;
      if (signal === "SIGINT" || signal === "SIGTERM") abortedSignal ??= signal;
      else if (signal && !abortedSignal) errorMessage ??= `Codex terminated by ${signal}`;
    }
    clearTimeout(timer);
    const lastMessage = existsSync(lastMessagePath) ? readFileSync(lastMessagePath, "utf8").trim() : "";
    const gitStatus = isGit ? captureGit(cwd, diffPath, stderrPath) : undefined;
    const endedAt = new Date();
    const status = abortedSignal ? "aborted" : exitCode === 0 && !errorMessage && !state.turnFailed ? "completed" : "failed";
    Object.assign(meta, {
      status, exitCode, gitStatus,
      sessionId: state.sessionId,
      usage: state.usage,
      commandTimings: Object.fromEntries(state.commandTimings),
      endedAt: endedAt.toISOString(),
      durationMs: endedAt.getTime() - startedAt.getTime(),
      errorMessage: abortedSignal ? `Stopped by ${abortedSignal}`
        : errorMessage ?? state.errorMessage ?? (exitCode ? stderrTail.toString("utf8").trim() || `Codex exited with code ${exitCode}` : undefined),
    });
    writeMetaAtomic(runDir, meta);
    const saved = readRunMeta(runDir) ?? meta;
    const message = lastMessage || state.finalMessage;
    process.stdout.write([
      `RUN_ID: ${runId}`, `SESSION_ID: ${saved.sessionId ?? ""}`, `STATUS: ${saved.status}`,
      `EXIT_CODE: ${exitCode}`, `MODEL: ${saved.model}`, `EFFORT: ${saved.reasoningEffort}`,
      `DURATION: ${saved.durationMs}ms`, `LAST_MESSAGE_FILE: ${lastMessagePath}`, "",
      saved.status === "completed" ? message : saved.errorMessage || message,
    ].join("\n") + "\n");
    return exitCode;
  } catch (error) {
    signalChild("SIGKILL");
    throw error;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

try {
  process.exitCode = await run();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
