import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRunProjection, createEventState, parseEventLine } from "../src/shared/events.ts";
import type { RunMeta } from "../src/shared/events.ts";

const startedAt = "2026-12-03T01:00:00.000Z";
const endedAt = "2026-12-03T01:00:01.200Z";
const run: RunMeta = { runId: "run-sample", status: "completed", startedAt, endedAt };
const jsonl = (...records: object[]) => records.map((record) => JSON.stringify(record)).join("\n");
const item = (type: string, id: string, data: object, phase = "completed") => ({
  type: `item.${phase}`, item: { type, id, ...data },
});

test("parse incremental thread, command state updates and usage", () => {
  const state = createEventState();
  parseEventLine(state, '{"type":"thread.started","thread_id":"session-1"}', startedAt);
  parseEventLine(state, JSON.stringify(item("command_execution", "cmd", { command: "printf hi" }, "started")), startedAt);
  parseEventLine(state, JSON.stringify(item("command_execution", "cmd", { aggregated_output: "h" }, "updated")), startedAt);
  assert.deepEqual([...state.timeline.values()].map((event) => event.type), ["command"]);
  parseEventLine(state, JSON.stringify(item("command_execution", "cmd", { aggregated_output: "hi", exit_code: 0 })), endedAt);
  parseEventLine(state, '{"type":"turn.completed","usage":{"input_tokens":23,"cached_input_tokens":7,"output_tokens":13,"reasoning_tokens":3}}');
  assert.equal(state.sessionId, "session-1");
  assert.deepEqual(state.usage, { inputTokens: 23, cachedInputTokens: 7, outputTokens: 13, reasoningTokens: 3 });
  assert.deepEqual([...state.timeline.values()], [{
    type: "command", id: "item-cmd", at: startedAt, cmd: "printf hi", phase: "completed", exitCode: 0,
    startedAt, endedAt, durationMs: 1200, output: "hi",
  }]);
});

test("project commentary, reasoning, file changes, auxiliary items, errors, and final message", () => {
  const log = jsonl(
    item("agent_message", "intro", { phase: "commentary", text: "Starting…" }),
    item("reasoning", "reason", { text: "Inspect the workspace" }),
    item("file_change", "files", { changes: [{ path: "src/work.ts", kind: "update" }, { path: "new.md", kind: "add" }] }),
    item("mcp_tool_call", "mcp", { server: "files", tool: "read", status: "completed" }),
    item("web_search", "search", { action: { type: "search", queries: ["query one", "query two"] } }),
    item("todo_list", "todos", { items: [{ text: "Verify", completed: true }] }),
    item("error", "item-error", { message: "Item error" }),
    item("agent_message", "final", { phase: "final", text: "Parsed final" }),
    { type: "error", message: "Transient error" },
    { type: "turn.failed", error: { message: "Turn error" } },
  ) + "\npartial{";
  const projection = buildRunProjection(run, log, "diff", "Final message file\n");
  assert.equal(projection.finalMessage, "Final message file\n");
  assert.equal(buildRunProjection(run, log, "", "  \n").finalMessage, "Parsed final");
  assert.equal(projection.errorMessage, "Turn error");
  assert.deepEqual(projection.changedFiles, [{ path: "src/work.ts", kind: "update" }, { path: "new.md", kind: "add" }]);
  assert.deepEqual(projection.timeline.map((event) => event.type), [
    "commentary", "reasoning", "file_change", "mcp_tool_call", "web_search", "todo_list", "error", "error", "error",
  ]);
  assert.deepEqual(projection.timeline[3], {
    id: "item-mcp", at: undefined, type: "mcp_tool_call", text: "files/read · completed",
  });
  assert.equal(projection.diff, "diff");
});

test("cap timeline, command output and UTF-8 diff while retaining command timing and terminal phase", () => {
  const log = jsonl(
    ...Array.from({ length: 205 }, (_, i) => item("reasoning", `r-${i}`, { text: `step ${i}` })),
    item("command_execution", "long", { command: "cat huge", aggregated_output: "x".repeat(10_000), exit_code: 3 }),
    item("command_execution", "utf8", { command: "cat utf8", aggregated_output: "文".repeat(8000) }),
    item("command_execution", "active", { command: "sleep" }, "started"),
  );
  const projection = buildRunProjection({
    ...run, status: "aborted", commandTimings: { "item-long": { startedAt, endedAt } },
  }, log, "文".repeat(42_000), "");
  assert.equal(projection.timeline.length, 200);
  assert.equal(projection.omittedEvents, 8);
  assert.equal(projection.timeline[0].id, "item-r-8");
  assert(Buffer.byteLength(projection.diff) <= 120 * 1024);
  assert(!projection.diff.includes("\uFFFD"));
  assert.match(projection.diff, /truncated/);
  const [failed, utf8, interrupted] = projection.timeline.slice(-3);
  assert(failed.type === "command" && utf8.type === "command" && interrupted.type === "command");
  assert.equal(failed.durationMs, 1200);
  assert.equal(failed.phase, "error");
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.output.length, 8000);
  assert.match(failed.output, /truncated/);
  assert(Buffer.byteLength(utf8.output) <= 8 * 1024);
  assert(!utf8.output.includes("\uFFFD"));
  assert.equal(utf8.durationMs, undefined);
  assert.equal(interrupted.phase, "interrupted");
  assert.equal(interrupted.endedAt, endedAt);
});
