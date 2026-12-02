import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { listAvailableCodexModels } from "../src/shared/codex-models.ts";
import {
  readCodexConfigDefaults, readSettings, resolveEffectiveModel, writeSettings,
} from "../src/shared/settings.ts";

function fixture(t: TestContext): string {
  const directory = mkdtempSync(join(import.meta.dirname, ".settings-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("settings tolerate missing or invalid JSON, normalize fields, and patch atomically", (t) => {
  const directory = fixture(t);
  const file = join(directory, "plugin", "settings.json");
  const empty = { default_model: null, default_reasoning_effort: null };
  assert.deepEqual(readSettings(file), empty);
  assert.deepEqual(writeSettings({ default_model: "  gpt-5.4\t", default_reasoning_effort: " high " }, file), {
    default_model: "gpt-5.4", default_reasoning_effort: "high",
  });
  assert.deepEqual(writeSettings({ default_model: " " }, file), {
    default_model: null, default_reasoning_effort: "high",
  });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), readSettings(file));
  assert.deepEqual(readdirSync(join(directory, "plugin")), ["settings.json"]);
  writeFileSync(file, "{broken");
  assert.deepEqual(readSettings(file), empty);
  writeFileSync(file, "null");
  assert.deepEqual(readSettings(file), empty);
  writeFileSync(file, '{"default_model":12,"default_reasoning_effort":"   "}');
  assert.deepEqual(readSettings(file), empty);
});

test("reads the four top-level Codex defaults and the two relevant sections", (t) => {
  const codexHome = fixture(t);
  const file = join(codexHome, "config.toml");
  const text = `
# ignored
model = "gpt-5.4#beta" # retain quoted hash
model_reasoning_effort = 'high'
sandbox_mode = "workspace-write"
approval_policy = "on-request"
[profiles.custom]
model = "section-scoped"
model_reasoning_effort = "section-scoped"
[desktop] # trailing comment
enabled-reasoning-efforts = [
  "high", # trailing comment
  'extra', "fast]#test",
]
[tui.model_availability_nux]
"gpt-5.3-codex" = 1
'gpt-5.4' = 2
gpt-5-beta = 3
[tui]
unrelated = true
`;
  writeFileSync(file, text);
  assert.deepEqual(readCodexConfigDefaults(codexHome), {
    model: "gpt-5.4#beta", reasoningEffort: "high", sandboxMode: "workspace-write",
    approvalPolicy: "on-request", enabledEfforts: ["high", "extra", "fast]#test"],
    availableNuxModels: ["gpt-5.3-codex", "gpt-5.4", "gpt-5-beta"],
  });
  assert.equal(readFileSync(file, "utf8"), text);
});

test("model and effort resolve independently and let the CLI inherit Codex config", (t) => {
  const codexHome = fixture(t);
  const settingsPath = join(codexHome, "settings.json");
  const opts = { codexHome, settingsPath };
  assert.equal(resolveEffectiveModel(opts).displayModel, "(codex default)");
  writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-config"\nmodel_reasoning_effort = "medium"\n');
  const config = resolveEffectiveModel(opts);
  assert.deepEqual([config.cliModel, config.displayModel, config.modelSource], [null, "gpt-config", "codex_config"]);
  assert.deepEqual([config.cliEffort, config.displayEffort, config.effortSource], [null, "medium", "codex_config"]);

  writeSettings({ default_model: "gpt-plugin", default_reasoning_effort: "high" }, settingsPath);
  const explicitModel = resolveEffectiveModel({ ...opts, explicitModel: " gpt-explicit ", explicitEffort: " " });
  assert.deepEqual([explicitModel.cliModel, explicitModel.displayModel, explicitModel.modelSource],
    ["gpt-explicit", "gpt-explicit", "explicit"]);
  assert.deepEqual([explicitModel.cliEffort, explicitModel.displayEffort, explicitModel.effortSource],
    ["high", "high", "plugin_default"]);
  const explicitEffort = resolveEffectiveModel({ ...opts, explicitEffort: " xhigh " });
  assert.deepEqual([explicitEffort.cliModel, explicitEffort.modelSource], ["gpt-plugin", "plugin_default"]);
  assert.deepEqual([explicitEffort.cliEffort, explicitEffort.effortSource], ["xhigh", "explicit"]);
});

test("model discovery merges sources, keeps cached names and efforts, and excludes global UI keys", (t) => {
  const codexHome = fixture(t);
  writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({
    models: [
      { slug: "gpt-5.10", display_name: "GPT 5.10", supported_reasoning_levels: ["high", { effort: "extra" }] },
      { slug: "gpt-5.10", supported_reasoning_levels: [{ effort: "low" }, { effort: "extra" }] },
      { slug: "gpt-5.2", supported_reasoning_levels: [] },
    ],
  }));
  writeFileSync(join(codexHome, "config.toml"), `
model = "gpt-5.10"
[desktop]
enabled-reasoning-efforts = ["high", "super"]
[tui.model_availability_nux]
"gpt-5.4" = 1
`);
  writeFileSync(join(codexHome, ".codex-global-state.json"),
    '["gpt-5.3", "gpt-5.4-wm", "gpt-5.4-wm-test", "gpt-sidebar-mode", "gpt-migration-name", "gpt-work-pane"]');
  const result = listAvailableCodexModels(codexHome, {
    default_model: "custom-model", default_reasoning_effort: null,
  });
  assert.deepEqual(result.models.map((model) => model.slug), ["custom-model", "gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-5.10"]);
  assert.deepEqual(result.models[4], { slug: "gpt-5.10", displayName: "GPT 5.10", efforts: ["low", "high", "extra"] });
  assert.deepEqual(result.efforts, ["low", "medium", "high", "xhigh", "ultra", "max", "extra", "super"]);
});
