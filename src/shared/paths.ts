import os from "node:os";
import path from "node:path";

export function getDataDir(): string {
  return process.env.CODEX_DELEGATE_DATA_DIR
    || path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "codex-delegate");
}

export function getRunsDir(): string {
  return path.join(getDataDir(), "runs");
}

export function getSettingsPath(): string {
  return process.env.CODEX_DELEGATE_SETTINGS_PATH
    || path.join(os.homedir(), ".gemini", "config", "plugins", "codex-delegate", "settings.json");
}

export function getCodexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}
