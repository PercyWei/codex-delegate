import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { MonitorState } from "../src/shared/events.ts";

const dist = join(import.meta.dirname, "..", "plugin", "dist");
const resourceUri = "ui://codex-delegate/monitor.html";
const resourceType = "text/html;profile=mcp-app";

async function fixture(t: TestContext, overrideHtml = false) {
  const directory = mkdtempSync(join(import.meta.dirname, ".mcp-test-"));
  const dataDir = join(directory, "data");
  const codexHome = join(directory, "codex");
  const settingsPath = join(directory, "settings.json");
  const htmlPath = join(directory, "override.html");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-config"\nmodel_reasoning_effort = "medium"\n');
  writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({
    models: [{ slug: "gpt-cached", display_name: "Cached Model", supported_reasoning_levels: [{ effort: "ultra" }] }],
  }));
  const env = {
    CODEX_DELEGATE_DATA_DIR: dataDir,
    CODEX_DELEGATE_SETTINGS_PATH: settingsPath,
    CODEX_HOME: codexHome,
    CODEX_DELEGATE_APP_HTML: overrideHtml ? htmlPath : "",
  };
  const client = new Client({ name: "codex-delegate-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(dist, "mcp-server.mjs")], env, stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  t.after(async () => {
    await client.close();
    rmSync(directory, { force: true, recursive: true });
    assert.equal(stderr, "");
  });
  await client.connect(transport);
  return { client, runsDir: join(dataDir, "runs"), settingsPath, htmlPath };
}

test("stdio initialize, low-level tool metadata, and self-contained MCP App resource", { timeout: 10_000 }, async (t) => {
  const { client } = await fixture(t);
  assert.deepEqual(client.getServerVersion(), { name: "codex-delegate", version: "0.2.0" });
  assert.deepEqual(client.getServerCapabilities(), { tools: {}, resources: {} });

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), [
    "open_codex_monitor", "get_monitor_state", "stop_codex_run", "delete_codex_run", "update_delegate_settings",
  ]);
  const [open, ...appOnly] = tools;
  assert.deepEqual(open._meta, {
    ui: { resourceUri, visibility: ["model", "app"] },
    "com.google.antigravity/ui": {
      entrypoints: [{ type: "aux_pane", title: "Codex Monitor" }, { type: "global", title: "Codex Monitor" }],
    },
  });
  assert.deepEqual(Object.keys(open.inputSchema.properties ?? {}).sort(), [
    "conversation_id", "cwd", "mode", "model", "prompt", "reasoning_effort", "run_id",
  ]);
  assert.deepEqual(open.inputSchema.required ?? [], []);
  appOnly.forEach((tool) => assert.deepEqual(tool._meta, { ui: { visibility: ["app"] } }));

  assert.deepEqual((await client.listResources()).resources, [{
    uri: resourceUri, name: "Codex Monitor", mimeType: resourceType, _meta: { ui: { prefersBorder: false } },
  }]);
  const [resource] = (await client.readResource({ uri: resourceUri })).contents;
  assert.equal(resource.mimeType, resourceType);
  assert.deepEqual(resource._meta, { ui: { prefersBorder: false } });
  assert("text" in resource);
  const html = resource.text;
  assert.equal(html, readFileSync(join(dist, "monitor.html"), "utf8"));
  assert(Buffer.byteLength(html) < 2 * 1024 * 1024);
  assert.match(html, /Codex Monitor/);
  assert.equal((html.match(/<script>/g) ?? []).length, 1);
  assert.equal((html.match(/<style>/g) ?? []).length, 1);
  assert(!/<(?:script|link|img)\b[^>]*(?:src|href)=/i.test(html));
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert(style && script);
  assert(!/@import|url\(/i.test(style));
  assert(!/\b(?:localStorage|IndexedDB|indexedDB)\b/.test(script));
  const hash = (source: string) => createHash("sha256").update(source).digest("base64");
  assert(html.includes(`default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'`));
});

test("resource path override is read on each request", { timeout: 10_000 }, async (t) => {
  const { client, htmlPath } = await fixture(t, true);
  for (const text of ["<html>first</html>", "<html>second</html>"]) {
    writeFileSync(htmlPath, text);
    assert.deepEqual((await client.readResource({ uri: resourceUri })).contents, [{
      uri: resourceUri, mimeType: resourceType, text, _meta: { ui: { prefersBorder: false } },
    }]);
  }
});

test("monitor placeholder, fingerprint invalidation, model settings, and deletion over stdio", { timeout: 10_000 }, async (t) => {
  const { client, runsDir, settingsPath } = await fixture(t);
  async function state(tool: string, args: Record<string, unknown> = {}): Promise<MonitorState> {
    const reply = await client.callTool({ name: tool, arguments: args });
    assert(!reply.isError, JSON.stringify(reply.content));
    return reply.structuredContent as MonitorState;
  }
  const empty = await state("open_codex_monitor");
  assert(empty.changed);
  assert.deepEqual(empty.runs, []);
  assert.equal(empty.focusedRun, null);
  const runId = "run-integration";
  const runDir = join(runsDir, runId);
  const opened = await state("open_codex_monitor", {
    run_id: runId, cwd: "/workspace", prompt: "Inspect the source", mode: "exec",
    model: " gpt-explicit ", conversation_id: "conversation-1",
  });
  assert(opened.changed && opened.focusedRun);
  assert.equal(opened.focusedRunId, runId);
  assert.equal(opened.focusedRun.status, "starting");
  assert.equal(opened.focusedRun.model, "gpt-explicit");
  assert.equal(opened.focusedRun.modelSource, "explicit");
  assert.equal(opened.focusedRun.reasoningEffort, "medium");
  assert.equal(opened.focusedRun.effortSource, "codex_config");
  assert.equal(opened.focusedRun.conversationId, "conversation-1");
  assert(opened.availableModels.some((model) => model.slug === "gpt-cached"));
  assert(existsSync(join(runDir, "meta.json")));

  const unchanged = await state("get_monitor_state", { focus_run_id: runId, fingerprint: opened.fingerprint });
  assert.deepEqual(unchanged, { changed: false, fingerprint: opened.fingerprint, serverTimeMs: unchanged.serverTimeMs });
  assert(unchanged.serverTimeMs >= opened.serverTimeMs);
  appendFileSync(join(runDir, "events.jsonl"), '{"type":"thread.started","thread_id":"codex-session"}\n');
  const updated = await state("get_monitor_state", { focus_run_id: runId, fingerprint: unchanged.fingerprint });
  assert(updated.changed);
  assert.notEqual(updated.fingerprint, unchanged.fingerprint);
  assert.equal(updated.focusedRun?.sessionId, "codex-session");

  const settings = await client.callTool({
    name: "update_delegate_settings", arguments: { default_model: " custom-model ", default_reasoning_effort: " " },
  });
  assert(!settings.isError);
  assert.deepEqual(settings.structuredContent, { default_model: "custom-model", default_reasoning_effort: null });
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), settings.structuredContent);
  const newSettings = await state("get_monitor_state", { fingerprint: updated.fingerprint });
  assert(newSettings.changed);
  assert.equal(newSettings.settings.default_model, "custom-model");
  assert(newSettings.availableModels.some((model) => model.slug === "custom-model"));

  const metaPath = join(runDir, "meta.json");
  const prior = JSON.parse(readFileSync(metaPath, "utf8"));
  writeFileSync(metaPath, JSON.stringify({ ...prior, status: "completed" }));
  const reopened = await state("open_codex_monitor", { run_id: runId, prompt: "different" });
  assert(reopened.changed);
  assert.equal(reopened.focusedRun?.status, "completed");
  assert.equal(reopened.focusedRun?.prompt, "Inspect the source");
  const invalid = await client.callTool({ name: "delete_codex_run", arguments: { run_id: "../invalid" } });
  assert.equal(invalid.isError, true);
  const removed = await client.callTool({ name: "delete_codex_run", arguments: { run_id: runId } });
  assert(!removed.isError);
  assert.deepEqual(removed.structuredContent, { run_id: runId });
  assert(!existsSync(runDir));
  const after = await state("get_monitor_state", { fingerprint: reopened.fingerprint });
  assert(after.changed);
  assert.deepEqual(after.runs, []);
  assert.equal(after.focusedRun, null);
});
