import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListToolsRequestSchema, McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { listAvailableCodexModels } from "../shared/codex-models.ts";
import type { MonitorState } from "../shared/events.ts";
import {
  computeMonitorFingerprint, createOrTouchRunPlaceholder, deleteRun, getRunDetail, listRuns, stopRun,
  validateRunId,
} from "../shared/run-store.ts";
import { readCodexConfigDefaults, readSettings, resolveEffectiveModel, writeSettings } from "../shared/settings.ts";

const resourceUri = "ui://codex-delegate/monitor.html";
const mimeType = "text/html;profile=mcp-app";
const resourceMeta = { ui: { prefersBorder: false } };
const appOnly = { ui: { visibility: ["app"] } };
const server = new Server(
  { name: "codex-delegate", version: "0.2.0" },
  { capabilities: { tools: {}, resources: {} } },
);

const openInput = z.object({
  run_id: z.string().optional(),
  cwd: z.string().optional(),
  prompt: z.string().optional(),
  mode: z.enum(["exec", "resume", "review"]).optional(),
  model: z.string().optional(),
  reasoning_effort: z.string().optional(),
  conversation_id: z.string().optional(),
});
const stateInput = z.object({
  focus_run_id: z.string().optional(),
  fingerprint: z.string().optional(),
  limit: z.number().int().min(1).optional(),
});
const runInput = z.object({ run_id: z.string() });
const settingsInput = z.object({
  default_model: z.string().nullable().optional(),
  default_reasoning_effort: z.string().nullable().optional(),
});

function inputSchema(schema: z.ZodObject) {
  return { ...z.toJSONSchema(schema, { io: "input" }), type: "object" as const };
}

server.setRequestHandler(ListResourcesRequestSchema, () => ({
  resources: [{
    uri: resourceUri,
    name: "Codex Monitor",
    mimeType,
    _meta: resourceMeta,
  }],
}));

server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => {
  if (params.uri !== resourceUri) throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${params.uri}`);
  const appHtml = process.env.CODEX_DELEGATE_APP_HTML
    || path.join(path.dirname(fileURLToPath(import.meta.url)), "monitor.html");
  return {
    contents: [{
      uri: resourceUri, mimeType, text: readFileSync(appHtml, "utf8"), _meta: resourceMeta,
    }],
  };
});

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: "open_codex_monitor",
      description: "Open the Codex Monitor. Supply the same run_id as the launcher to follow a delegated run.",
      inputSchema: inputSchema(openInput),
      _meta: {
        ui: { resourceUri, visibility: ["model", "app"] },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Codex Monitor" },
            { type: "global", title: "Codex Monitor" },
          ],
        },
      },
    },
    {
      name: "get_monitor_state",
      description: "Read current monitor state or check a previous fingerprint.",
      inputSchema: inputSchema(stateInput),
      _meta: appOnly,
    },
    {
      name: "stop_codex_run",
      description: "Stop an active delegated run.",
      inputSchema: inputSchema(runInput),
      _meta: appOnly,
    },
    {
      name: "delete_codex_run",
      description: "Delete a finished delegated run from Monitor history.",
      inputSchema: inputSchema(runInput),
      _meta: appOnly,
    },
    {
      name: "update_delegate_settings",
      description: "Update plugin model and reasoning defaults. Use null to inherit Codex settings.",
      inputSchema: inputSchema(settingsInput),
      _meta: appOnly,
    },
  ],
}));

function monitorState(options: z.infer<typeof stateInput> = {}): MonitorState {
  const limit = Math.min(options.limit ?? 30, 100);
  const runs = listRuns(limit);
  const focusedRunId = options.focus_run_id === undefined
    ? runs[0]?.runId ?? null
    : validateRunId(options.focus_run_id);
  const settings = readSettings();
  const fingerprint = computeMonitorFingerprint(runs, focusedRunId, settings);
  const common = { fingerprint, serverTimeMs: Date.now() };
  if (options.fingerprint === fingerprint) return { ...common, changed: false };
  const focusedRun = focusedRunId ? getRunDetail(focusedRunId) : null;
  const { models, efforts } = listAvailableCodexModels(undefined, settings);
  return {
    ...common, changed: true, runs: listRuns(limit), focusedRunId, focusedRun, settings,
    codexDefaults: readCodexConfigDefaults(), availableModels: models, availableEfforts: efforts,
  };
}

function result(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

server.setRequestHandler(CallToolRequestSchema, async ({ params }): Promise<CallToolResult> => {
  const args = params.arguments ?? {};
  try {
    switch (params.name) {
      case "open_codex_monitor": {
        const input = openInput.parse(args);
        if (input.run_id !== undefined) {
          const resolved = resolveEffectiveModel({ explicitModel: input.model, explicitEffort: input.reasoning_effort });
          createOrTouchRunPlaceholder({
            runId: input.run_id, cwd: input.cwd, prompt: input.prompt, mode: input.mode,
            conversationId: input.conversation_id, model: resolved.displayModel, modelSource: resolved.modelSource,
            reasoningEffort: resolved.displayEffort, effortSource: resolved.effortSource,
          });
        }
        return result(
          input.run_id ? `Codex Monitor opened for ${input.run_id}.` : "Codex Monitor opened.",
          monitorState({ focus_run_id: input.run_id }),
        );
      }
      case "get_monitor_state": {
        const state = monitorState(stateInput.parse(args));
        return result(state.changed ? "Monitor state updated." : "Monitor state unchanged.", state);
      }
      case "stop_codex_run": {
        const stopped = await stopRun(runInput.parse(args).run_id);
        return result(`Stopped ${stopped.run_id}.`, stopped);
      }
      case "delete_codex_run": {
        const deleted = deleteRun(runInput.parse(args).run_id);
        return result(`Deleted ${deleted.run_id}.`, deleted);
      }
      case "update_delegate_settings": {
        const settings = writeSettings(settingsInput.parse(args));
        return result("Delegate settings updated.", settings);
      }
      default:
        throw new Error(`Unknown tool: ${params.name}`);
    }
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
  }
});

await server.connect(new StdioServerTransport());
