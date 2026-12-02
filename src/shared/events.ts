import type { CodexModel } from "./codex-models.ts";
import type { CodexConfigDefaults, DelegateSettings, ModelSource } from "./settings.ts";

export type FileChangeItem = { path: string; kind: string };
export type TokenUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
};
export type CommandTiming = { startedAt?: string; endedAt?: string };
export type CommandEvent = CommandTiming & {
  type: "command";
  id: string;
  at?: string;
  cmd: string;
  phase: "running" | "completed" | "error" | "interrupted";
  exitCode: number | null;
  durationMs?: number;
  output: string;
};
type TextEventType = "commentary" | "reasoning" | "mcp_tool_call" | "web_search" | "todo_list" | "error";
export type TimelineEvent = CommandEvent
  | { type: "file_change"; id: string; at?: string; files: FileChangeItem[] }
  | { type: TextEventType; id: string; at?: string; text: string };

export type RunMode = "exec" | "resume" | "review";
export type RunMeta = {
  runId: string;
  status: "starting" | "running" | "completed" | "failed" | "aborted" | "interrupted";
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  cwd?: string;
  mode?: RunMode;
  prompt?: string;
  model?: string;
  modelSource?: ModelSource;
  reasoningEffort?: string;
  effortSource?: ModelSource;
  conversationId?: string;
  sessionId?: string;
  resumeSession?: string;
  parentRunId?: string;
  command?: string[];
  pid?: number;
  childPid?: number;
  exitCode?: number | null;
  errorMessage?: string;
  usage?: TokenUsage;
  gitStatus?: string;
  commandTimings?: Record<string, CommandTiming>;
};
export type RunSummary = Omit<RunMeta, "commandTimings">;
export type RunDetail = RunSummary & {
  timeline: TimelineEvent[];
  changedFiles: FileChangeItem[];
  diff: string;
  finalMessage: string;
  omittedEvents: number;
};
export type MonitorState = { fingerprint: string; serverTimeMs: number } & (
  | { changed: false }
  | {
    changed: true;
    runs: RunSummary[];
    focusedRunId: string | null;
    focusedRun: RunDetail | null;
    settings: DelegateSettings;
    codexDefaults: CodexConfigDefaults;
    availableModels: CodexModel[];
    availableEfforts: string[];
  }
);

type EventState = {
  sessionId?: string;
  usage?: TokenUsage;
  finalMessage: string;
  errorMessage?: string;
  turnFailed?: boolean;
  timeline: Map<string, TimelineEvent>;
  changedFiles: Map<string, FileChangeItem>;
  commandTimings: Map<string, CommandTiming>;
  omittedEvents: number;
  lineCount: number;
};

const timelineLimit = 200;
const truncation = "\n… [truncated]";

export function createEventState(): EventState {
  return {
    finalMessage: "", timeline: new Map(), changedFiles: new Map(), commandTimings: new Map(),
    omittedEvents: 0, lineCount: 0,
  };
}

function capText(text: string, limit: number): string {
  return text.length > limit
    ? text.slice(0, limit - truncation.length).replace(/[\uD800-\uDBFF]$/u, "") + truncation
    : text;
}

function capUtf8(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const bytes = Buffer.from(text);
  let end = limit - Buffer.byteLength(truncation);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end) + truncation;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function duration(timing: CommandTiming): number | undefined {
  if (!timing.startedAt || !timing.endedAt) return;
  const elapsed = Date.parse(timing.endedAt) - Date.parse(timing.startedAt);
  if (Number.isFinite(elapsed)) return Math.max(0, elapsed);
}

function addTimeline(state: EventState, event: TimelineEvent) {
  state.timeline.set(event.id, event);
  if (state.timeline.size > timelineLimit) {
    const oldest = state.timeline.keys().next().value!;
    state.timeline.delete(oldest);
    state.omittedEvents++;
  }
}

function errorText(value: unknown): string | undefined {
  return string(value) ?? string(object(value).message);
}

export function parseEventLine(
  state: EventState, line: string, receivedAt: string | null = new Date().toISOString(),
): void {
  let record: Record<string, unknown>;
  try {
    record = object(JSON.parse(line));
  } catch {
    return;
  }
  const at = string(record.timestamp) ?? receivedAt ?? undefined;
  const lineId = `line-${++state.lineCount}`;
  function note(type: TextEventType, text: string, id = lineId) {
    addTimeline(state, { type, text, id, at: state.timeline.get(id)?.at ?? at });
  }
  function reportError(message: string, id = lineId) {
    state.errorMessage = message;
    note("error", message, id);
  }

  switch (record.type) {
    case "thread.started":
      state.sessionId = string(record.thread_id) ?? state.sessionId;
      return;
    case "turn.completed": {
      const usage = object(record.usage);
      state.usage = {
        inputTokens: number(usage.input_tokens) ?? 0,
        cachedInputTokens: number(usage.cached_input_tokens) ?? 0,
        outputTokens: number(usage.output_tokens) ?? 0,
        reasoningTokens: number(usage.reasoning_tokens) ?? 0,
      };
      return;
    }
    case "turn.failed":
      state.turnFailed = true;
      reportError(errorText(record.error) ?? string(record.message) ?? "Codex reported an error");
      return;
    case "error":
      reportError(errorText(record.error) ?? string(record.message) ?? "Codex reported an error");
      return;
    case "item.started":
    case "item.updated":
    case "item.completed":
      break;
    default:
      return;
  }

  const item = object(record.item);
  const itemId = string(item.id);
  const id = itemId ? `item-${itemId}` : lineId;
  switch (item.type) {
    case "command_execution": {
      const previous = state.timeline.get(id);
      const command = previous?.type === "command" ? previous : undefined;
      const exitCode = number(item.exit_code) ?? command?.exitCode ?? null;
      let phase: CommandEvent["phase"] = "running";
      if (item.status === "interrupted" || item.status === "cancelled") phase = "interrupted";
      else if (item.status === "failed" || (exitCode !== null && exitCode !== 0)) phase = "error";
      else if (record.type === "item.completed" || item.status === "completed") phase = "completed";

      const lastTiming = state.commandTimings.get(id);
      const timing: CommandTiming = {
        startedAt: string(item.started_at) ?? lastTiming?.startedAt ?? (phase === "running" ? at : undefined),
        endedAt: string(item.ended_at) ?? (phase === "running" ? undefined : lastTiming?.endedAt ?? at),
      };
      state.commandTimings.set(id, timing);
      if (state.commandTimings.size > timelineLimit) {
        state.commandTimings.delete(state.commandTimings.keys().next().value!);
      }
      addTimeline(state, {
        type: "command", id, at: command?.at ?? timing.startedAt ?? at,
        cmd: string(item.command) ?? command?.cmd ?? "", phase, exitCode, ...timing,
        durationMs: duration(timing),
        output: capUtf8(capText(string(item.aggregated_output) ?? command?.output ?? "", 8000), 8 * 1024),
      });
      return;
    }
    case "file_change": {
      if (!Array.isArray(item.changes)) return;
      const files: FileChangeItem[] = [];
      for (const entry of item.changes) {
        const change = object(entry);
        const path = string(change.path);
        if (!path) continue;
        const file = { path, kind: string(change.kind) ?? "update" };
        state.changedFiles.set(path, file);
        files.push(file);
      }
      addTimeline(state, { type: "file_change", id, at: state.timeline.get(id)?.at ?? at, files });
      return;
    }
    case "agent_message": {
      const text = string(item.text);
      if (text === undefined) return;
      if (item.phase === "commentary") note("commentary", text, id);
      else state.finalMessage = text;
      return;
    }
    case "reasoning":
      note("reasoning", capText(string(item.text)?.trim() ?? "", 2000), id);
      return;
    case "mcp_tool_call": {
      const name = [string(item.server), string(item.tool)].filter(Boolean).join("/");
      const status = string(item.status);
      note("mcp_tool_call", [name, status, errorText(item.error)].filter(Boolean).join(" · "), id);
      return;
    }
    case "web_search": {
      const action = object(item.action);
      const queries = Array.isArray(action.queries) ? action.queries.filter((query) => typeof query === "string") : [];
      note("web_search", string(item.query) || string(action.query) || queries.join(", ")
        || string(action.url) || "Web search", id);
      return;
    }
    case "todo_list": {
      const todos = Array.isArray(item.items) ? item.items.map(object) : [];
      note("todo_list", todos.map((todo) => `${todo.completed ? "✓" : "○"} ${string(todo.text) ?? ""}`).join("\n"), id);
      return;
    }
    case "error":
      reportError(string(item.message) ?? errorText(item.error) ?? "Codex reported an error", id);
  }
}

export function buildRunProjection(
  meta: RunMeta, eventsJsonlText: string, diffText: string, lastMessageText: string,
): RunDetail {
  const { commandTimings, ...summary } = meta;
  const state = createEventState();
  for (const line of eventsJsonlText.split(/\r?\n/)) {
    if (line) parseEventLine(state, line, null);
  }
  const timeline = [...state.timeline.values()].map((event) => {
    if (event.type !== "command") return event;
    const measured = commandTimings?.[event.id];
    const ended = meta.status !== "starting" && meta.status !== "running";
    const phase = ended && event.phase === "running" ? "interrupted" : event.phase;
    const timing = {
      startedAt: measured?.startedAt ?? event.startedAt,
      endedAt: measured?.endedAt ?? (phase === "interrupted" ? event.endedAt ?? meta.endedAt : event.endedAt),
    };
    return { ...event, ...timing, at: timing.startedAt ?? event.at, phase, durationMs: duration(timing) };
  });
  return {
    ...summary,
    sessionId: state.sessionId ?? meta.sessionId,
    usage: state.usage ?? meta.usage,
    errorMessage: meta.errorMessage ?? state.errorMessage,
    timeline,
    changedFiles: [...state.changedFiles.values()],
    omittedEvents: state.omittedEvents,
    diff: capUtf8(diffText, 120 * 1024),
    finalMessage: lastMessageText.trim() ? lastMessageText : state.finalMessage,
  };
}
