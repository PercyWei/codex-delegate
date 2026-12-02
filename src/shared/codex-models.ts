import { readFileSync } from "node:fs";
import path from "node:path";
import { getCodexHome } from "./paths.ts";
import { readCodexConfigDefaults } from "./settings.ts";
import type { DelegateSettings } from "./settings.ts";

export type CodexModel = { slug: string; displayName: string; efforts: string[] };
const standardEfforts = ["low", "medium", "high", "xhigh", "ultra", "max"];
const nameOrder = new Intl.Collator("en", { numeric: true });

function optionalText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

function sortEfforts(values: Iterable<string>): string[] {
  const efforts = new Set(values);
  return [
    ...standardEfforts.filter((effort) => efforts.delete(effort)),
    ...[...efforts].sort(nameOrder.compare),
  ];
}

export function listAvailableCodexModels(codexHome = getCodexHome(), settings?: DelegateSettings): {
  models: CodexModel[];
  efforts: string[];
} {
  const models = new Map<string, CodexModel>();
  const efforts = new Set(standardEfforts);
  function add(slug: unknown, name?: unknown, levels: string[] = []) {
    if (typeof slug !== "string") return;
    const key = slug.trim();
    if (!key) return;
    const previous = models.get(key);
    models.set(key, {
      slug: key,
      displayName: (typeof name === "string" && name.trim()) || previous?.displayName || key,
      efforts: sortEfforts([...(previous?.efforts ?? []), ...levels]),
    });
    levels.forEach((level) => efforts.add(level));
  }

  const cacheText = optionalText(path.join(codexHome, "models_cache.json"));
  let cache: { models?: Array<{
    slug?: unknown;
    display_name?: unknown;
    supported_reasoning_levels?: unknown;
  }> } | null = null;
  if (cacheText) {
    try {
      cache = JSON.parse(cacheText);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (Array.isArray(cache?.models)) {
    for (const model of cache.models) {
      if (!model) continue;
      const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
      add(model.slug, model.display_name, levels
        .map((level: unknown) => typeof level === "string" ? level : (level as { effort?: unknown } | null)?.effort)
        .filter((level): level is string => typeof level === "string" && Boolean(level.trim()))
        .map((level) => level.trim()));
    }
  }

  const defaults = readCodexConfigDefaults(codexHome);
  add(defaults.model);
  defaults.availableNuxModels.forEach((model) => add(model));
  defaults.enabledEfforts.forEach((effort) => efforts.add(effort));
  const globalState = optionalText(path.join(codexHome, ".codex-global-state.json"));
  for (const [slug] of globalState.matchAll(/gpt-[0-9a-zA-Z._-]+/g)) {
    if (/-wm(?:$|[._-])|^gpt-(?:sidebar|migration|work)(?:$|-)/i.test(slug)) continue;
    add(slug);
  }
  add(settings?.default_model);
  return { models: [...models.values()].sort((a, b) => nameOrder.compare(a.slug, b.slug)), efforts: sortEfforts(efforts) };
}
