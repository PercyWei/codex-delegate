import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getCodexHome, getSettingsPath } from "./paths.ts";

export type DelegateSettings = {
  default_model: string | null;
  default_reasoning_effort: string | null;
};

export type CodexConfigDefaults = {
  model: string | null;
  reasoningEffort: string | null;
  sandboxMode: string | null;
  approvalPolicy: string | null;
  enabledEfforts: string[];
  availableNuxModels: string[];
};

export type ModelSource = "explicit" | "plugin_default" | "codex_config";
export type ResolvedModelConfig = {
  cliModel: string | null;
  displayModel: string;
  modelSource: ModelSource;
  cliEffort: string | null;
  displayEffort: string;
  effortSource: ModelSource;
  codexDefaults: CodexConfigDefaults;
};

function normalized(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

export function readSettings(settingsPath = getSettingsPath()): DelegateSettings {
  let settings: Partial<DelegateSettings> | null = null;
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return {
    default_model: normalized(settings?.default_model),
    default_reasoning_effort: normalized(settings?.default_reasoning_effort),
  };
}

export function writeSettings(next: Partial<DelegateSettings>, settingsPath = getSettingsPath()): DelegateSettings {
  const merged = { ...readSettings(settingsPath), ...next };
  const settings = {
    default_model: normalized(merged.default_model),
    default_reasoning_effort: normalized(merged.default_reasoning_effort),
  };
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  const temporary = `${settingsPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, settingsPath);
  } finally {
    rmSync(temporary, { force: true });
  }
  return settings;
}

const quotedString = /"(?:\\.|[^"\\])*"|'[^']*'/g;
const assignment = /^("(?:\\.|[^"\\])*"|'[^']*'|[\w-]+)\s*=\s*(.*)$/;

function tomlString(token: string): string | null {
  if (token[0] === "'" && token.endsWith("'")) return normalized(token.slice(1, -1));
  if (token[0] === '"') {
    try {
      return normalized(JSON.parse(token));
    } catch {
      return null;
    }
  }
  return null;
}

export function readCodexConfigDefaults(codexHome = getCodexHome()): CodexConfigDefaults {
  const defaults: CodexConfigDefaults = {
    model: null, reasoningEffort: null, sandboxMode: null, approvalPolicy: null,
    enabledEfforts: [], availableNuxModels: [],
  };
  let config: string;
  try {
    config = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return defaults;
  }
  const topLevelKeys = new Map<string, "model" | "reasoningEffort" | "sandboxMode" | "approvalPolicy">([
    ["model", "model"], ["model_reasoning_effort", "reasoningEffort"],
    ["sandbox_mode", "sandboxMode"], ["approval_policy", "approvalPolicy"],
  ] as const);
  let section = "";
  let effortArray: string | null = null;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.replace(/"(?:\\.|[^"\\])*"|'[^']*'|#.*/g,
      (token) => token.startsWith("#") ? "" : token).trim();
    if (!line) continue;
    if (effortArray === null && line.startsWith("[")) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const match = line.match(assignment);
    if (effortArray !== null || (section === "desktop" && match
      && (tomlString(match[1]) ?? match[1]) === "enabled-reasoning-efforts" && match[2].startsWith("["))) {
      effortArray = effortArray === null ? match![2] : `${effortArray}\n${line}`;
      if (line.replace(quotedString, "").includes("]")) {
        defaults.enabledEfforts = [...effortArray.matchAll(quotedString)]
          .map(([token]) => tomlString(token)).filter((value) => value !== null);
        effortArray = null;
      }
      continue;
    }
    if (!match) continue;
    const [, rawKey, value] = match;
    const key = tomlString(rawKey) ?? rawKey;
    const field = topLevelKeys.get(key);
    if (section === "" && field) defaults[field] = tomlString(value);
    if (section === "tui.model_availability_nux") defaults.availableNuxModels.push(key);
  }
  return defaults;
}

export function resolveEffectiveModel(opts: {
  explicitModel?: string | null;
  explicitEffort?: string | null;
  settingsPath?: string;
  codexHome?: string;
} = {}): ResolvedModelConfig {
  const settings = readSettings(opts.settingsPath);
  const codexDefaults = readCodexConfigDefaults(opts.codexHome);

  function resolve(explicit: unknown, plugin: string | null, fallback: string | null) {
    const first = normalized(explicit);
    const cli = first ?? plugin;
    const source: ModelSource = first ? "explicit" : plugin ? "plugin_default" : "codex_config";
    return { cli, display: cli ?? fallback ?? "(codex default)", source };
  }

  const model = resolve(opts.explicitModel, settings.default_model, codexDefaults.model);
  const effort = resolve(opts.explicitEffort, settings.default_reasoning_effort, codexDefaults.reasoningEffort);
  return {
    cliModel: model.cli, displayModel: model.display, modelSource: model.source,
    cliEffort: effort.cli, displayEffort: effort.display, effortSource: effort.source,
    codexDefaults,
  };
}
