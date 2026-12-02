import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { z } from "zod/v4";
import type { FileChangeItem, MonitorState, RunDetail, RunSummary, TimelineEvent } from "../shared/events.ts";
import type { DelegateSettings, ModelSource } from "../shared/settings.ts";
import { parseDiff } from "./diff.ts";

const labels: Record<RunSummary["status"], [string, string]> = {
  starting: ["启动中", "active"],
  running: ["运行中", "active"],
  completed: ["已完成", "active"],
  failed: ["失败", "error"],
  aborted: ["已停止", "warning"],
  interrupted: ["已中断", "warning"],
};

const sourceLabels: Record<ModelSource, string> = {
  explicit: "任务指定",
  plugin_default: "插件默认",
  codex_config: "config.toml",
};

const eventLabels: Record<TimelineEvent["type"], string> = {
  command: "Shell",
  commentary: "进度",
  reasoning: "推理",
  file_change: "文件变更",
  mcp_tool_call: "MCP 工具",
  web_search: "网页搜索",
  todo_list: "任务清单",
  error: "错误",
};

const commandLabels = {
  running: ["运行中", "active"],
  completed: ["完成", "active"],
  error: ["失败", "error"],
  interrupted: ["已中断", "warning"],
};

const builtinEfforts = ["low", "medium", "high", "xhigh", "ultra", "max"];
const formatter = new Intl.NumberFormat();
const timeOfDay = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const isStandalone = window.parent === window;
const demo = isStandalone && new URLSearchParams(location.search).get("demo") === "1";
let app: App;

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text: string, className = "quiet"): HTMLButtonElement {
  const node = element("button", className, text);
  node.type = "button";
  return node;
}

const historyList = byId("history-list");
const timelineViewport = byId("timeline-viewport");
const followTimeline = byId<HTMLInputElement>("follow-timeline");
const modelSelect = byId<HTMLSelectElement>("model-select");
const effortSelect = byId<HTMLSelectElement>("effort-select");
const customModel = byId<HTMLInputElement>("custom-model");
const settingsToggle = byId<HTMLButtonElement>("settings-toggle");
const settingsPanel = byId("settings");
const refreshButton = byId<HTMLButtonElement>("refresh");
const stopButton = byId<HTMLButtonElement>("stop");
const saveSettingsButton = byId<HTMLButtonElement>("save-settings");
const resetSettingsButton = byId<HTMLButtonElement>("reset-settings");

type FullMonitorState = Extract<MonitorState, { changed: true }>;
let state: FullMonitorState | undefined;
let detail: RunDetail | null = null;
let focusId: string | null = null;
let pinned = false;
let activeIds = new Set<string>();
let fingerprint: string | undefined;
let epoch = 0;
let serverOffsetMs = 0;
let connected = false;
let connectionError = false;
let connectionFailedPermanently = false;
let inFlight = false;
let refreshRequested = false;
let pollTimer: number | undefined;
let noticeTimer: number | undefined;
let settingsDirty = false;
let savingSettings = false;
let settingsKey = "";
let historyKey = "";
let metaKey = "";
let timelineKey = "";
let filesKey = "";
let expandedPrompt = false;
let openedOutputs = new Map<string, boolean>();
let openedDiffs = new Map<string, boolean>();
let stoppingId: string | null = null;
const deletingIds = new Set<string>();

function isActive(run: RunSummary): boolean {
  return run.status === "running" || run.status === "starting";
}

function projectName(run: RunSummary): string {
  return run.cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? "未指定目录";
}

function displayDuration(milliseconds: number): string {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return (clock[0] ? clock : clock.slice(1)).map((part) => String(part).padStart(2, "0")).join(":");
}

function displayCommandDuration(milliseconds: number): string {
  return milliseconds < 1000 ? milliseconds + " ms" : (milliseconds / 1000).toFixed(1) + " s";
}

function updateElapsed(): void {
  if (!detail) return;
  const started = Date.parse(detail.startedAt);
  const ended = detail.endedAt ? Date.parse(detail.endedAt) : started;
  const elapsed = detail.durationMs ?? (isActive(detail) ? Date.now() + serverOffsetMs - started : ended - started);
  byId("elapsed").textContent = Number.isFinite(elapsed) ? displayDuration(elapsed) : "—";
}

function showNotice(text: string, error = false): void {
  const notice = byId("notice");
  notice.textContent = text;
  notice.dataset.error = String(error);
  notice.hidden = false;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { notice.hidden = true; }, 5200);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function confirmAction(text: string, action: string): Promise<boolean> {
  const dialog = byId<HTMLDialogElement>("confirm");
  if (dialog.open) return Promise.resolve(false);
  byId("confirm-text").textContent = text;
  byId("confirm-submit").textContent = action;
  dialog.returnValue = "";
  const closed = new Promise<boolean>((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "accept"), { once: true });
  });
  dialog.showModal();
  return closed;
}

function structuredObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function copyText(text: string): Promise<void> {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const previous = document.activeElement;
    const buffer = element("textarea", "clipboard-buffer");
    buffer.value = text;
    buffer.readOnly = true;
    document.body.append(buffer);
    buffer.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      // The iframe can deny clipboard APIs.
    } finally {
      buffer.remove();
      if (previous instanceof HTMLElement) previous.focus();
    }
    if (!copied) {
      showNotice("无法写入剪贴板，请选择文本后手动复制。", true);
      return;
    }
  }
  showNotice("已复制");
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const result = await app.callServerTool({ name, arguments: args }, { timeout: 6000 });
  if (result.isError) {
    const error = result.content.find((part) => part.type === "text");
    throw new Error(error?.type === "text" ? error.text : name);
  }
  return structuredObject(result.structuredContent);
}

function fileUri(path: string, cwd?: string): string {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i;
  if (windows.test(cwd ?? "") || windows.test(path)) {
    path = path.replaceAll("\\", "/");
    cwd = cwd?.replaceAll("\\", "/");
  }
  const resolved = /^(?:\/|[a-z]:\/)/i.test(path) ? path : (cwd ?? "") + "/" + path;
  if (!cwd && !/^(?:\/|[a-z]:\/)/i.test(path)) throw new Error("运行记录尚无工作目录");
  const encoded = resolved.split("/").map((part, index) =>
    index === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part),
  ).join("/");
  const slashes = resolved.startsWith("//") ? "file:" : resolved.startsWith("/") ? "file://" : "file:///";
  return new URL(slashes + encoded).href;
}

async function openFile(path: string, cwd?: string): Promise<void> {
  if (!connected) {
    showNotice("请在 Antigravity 内打开文件。");
    return;
  }
  try {
    await app.request({
      method: "com.google.antigravity/toggle-aux-pane",
      params: { tabType: "fileView", uri: fileUri(path, cwd) },
    }, z.unknown(), { timeout: 3000 });
  } catch (error) {
    showNotice("打开文件失败 · " + describeError(error), true);
  }
}

function renderConnection(): void {
  const active = state?.runs?.some(isActive) ?? false;
  byId("live").dataset.tone = connectionError ? "error" : active && connected ? "active" : "idle";
  byId("live-label").textContent = demo ? "演示" : connectionError ? "连接异常" : connected ? active ? "实时监控" : "空闲" : isStandalone ? "未连接" : "连接中";
  refreshButton.disabled = !connected && !demo && !connectionFailedPermanently;
  settingsToggle.disabled = !state?.settings;
}

function renderHistory(runs: RunSummary[]): void {
  const key = JSON.stringify([focusId, pinned, demo, runs.map(({ runId, status, cwd, prompt, model }) =>
    [runId, status, cwd, prompt, model, deletingIds.has(runId)],
  )]);
  if (key === historyKey) return;
  historyKey = key;
  const scroll = historyList.scrollLeft;
  const priorFocus = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.historyControl : undefined;
  const cards = runs.map((run) => {
    const card = element("div", "history-card");
    card.dataset.selected = String(run.runId === focusId);
    const select = button("", "history-open");
    select.dataset.historyControl = run.runId + "/open";
    if (run.runId === focusId) select.setAttribute("aria-current", "true");
    const project = projectName(run);
    const [status, tone] = labels[run.status];
    select.setAttribute("aria-label", project + " · " + status);
    const line = element("span", "history-line");
    const dot = element("span", "dot");
    dot.dataset.tone = tone;
    dot.title = status;
    line.append(dot, element("strong", "history-project", project));
    select.append(line, element("span", "history-preview", run.prompt?.replace(/\s+/g, " ").trim() || "未记录指令"));
    if (run.model) select.append(element("span", "badge", run.model));
    select.addEventListener("click", () => selectRun(run.runId, run.runId !== preferredRun(runs)?.runId));
    card.append(select);
    if (!isActive(run) && !demo) {
      const remove = button("×", "quiet history-delete");
      remove.dataset.historyControl = run.runId + "/delete";
      remove.setAttribute("aria-label", "删除运行 " + run.runId);
      remove.title = "删除记录";
      remove.disabled = deletingIds.has(run.runId);
      remove.addEventListener("click", () => { void removeRun(run.runId); });
      card.append(remove);
    }
    return card;
  });
  historyList.replaceChildren(...cards);
  historyList.scrollLeft = scroll;
  if (priorFocus) {
    Array.from(historyList.querySelectorAll<HTMLButtonElement>("button"))
      .find((control) => control.dataset.historyControl === priorFocus)?.focus({ preventScroll: true });
  }
  byId("history-count").textContent = String(runs.length);
  byId("follow-runs").hidden = !pinned;
}

function renderSettings(): void {
  const settings = state?.settings;
  if (!settings) return;
  const badge = byId("default-badge");
  const badgeText = [settings.default_model, settings.default_reasoning_effort].filter(Boolean).join(" · ");
  badge.hidden = !badgeText;
  badge.textContent = badgeText;
  badge.title = badgeText;

  const models = state?.availableModels ?? [];
  const efforts = state?.availableEfforts ?? builtinEfforts;
  const defaults = state?.codexDefaults;
  const key = JSON.stringify([settings, models, efforts, defaults]);
  if (key === settingsKey) return;
  settingsKey = key;

  const model = settingsDirty ? getModelSelection() : settings.default_model ?? "";
  const effort = settingsDirty ? effortSelect.value : settings.default_reasoning_effort ?? "";
  modelSelect.replaceChildren(
    new Option("沿用 ~/.codex/config.toml", ""),
    ...models.map(({ slug, displayName }) => new Option(displayName === slug ? slug : displayName + " · " + slug, slug)),
    new Option("自定义模型…"),
  );
  modelSelect.value = model;
  if (modelSelect.selectedIndex === -1) {
    modelSelect.selectedIndex = modelSelect.options.length - 1;
    customModel.value = model;
  } else {
    customModel.value = "";
  }
  customModel.hidden = !usesCustomModel();

  const effortChoices = Array.from(new Set([...builtinEfforts, ...efforts, ...(effort ? [effort] : [])]));
  effortSelect.replaceChildren(new Option("沿用 ~/.codex/config.toml", ""), ...effortChoices.map((value) => new Option(value, value)));
  effortSelect.value = effort;
  byId("config-defaults").textContent = "~/.codex/config.toml · 模型 " + (defaults?.model ?? "未设置")
    + " · 推理强度 " + (defaults?.reasoningEffort ?? "未设置");
}

function usesCustomModel(): boolean {
  return modelSelect.selectedIndex >= 0 && modelSelect.selectedIndex === modelSelect.options.length - 1;
}

function getModelSelection(): string {
  return usesCustomModel() ? customModel.value : modelSelect.value;
}

function renderMeta(run: RunDetail): void {
  const status = byId("status-badge");
  [status.textContent, status.dataset.tone] = labels[run.status];
  byId("project").textContent = projectName(run);
  byId("cwd").textContent = run.cwd ?? "";
  stopButton.hidden = !isActive(run) || demo;
  stopButton.disabled = stoppingId === run.runId || run.status !== "running";
  stopButton.textContent = stopButton.disabled && stoppingId === run.runId ? "正在停止…" : "停止运行";
  updateElapsed();

  const key = JSON.stringify([run.model, run.modelSource, run.reasoningEffort, run.effortSource, run.mode, run.sessionId, run.usage]);
  if (key === metaKey) return;
  metaKey = key;
  const fields = byId("meta-fields");
  fields.replaceChildren();
  function addField(name: string, value: string | Node, source?: ModelSource): void {
    const group = element("div");
    const label = element("dt", "", name);
    const content = element("dd");
    content.append(value);
    if (source) content.append(element("span", "badge", sourceLabels[source]));
    group.append(label, content);
    fields.append(group);
  }
  addField("模型", run.model ?? "—", run.modelSource);
  addField("推理强度", run.reasoningEffort ?? "—", run.effortSource);
  addField("模式", run.mode ?? "—");
  const sessionId = run.sessionId;
  if (sessionId) {
    const copy = button(sessionId);
    copy.title = "复制会话 ID";
    copy.setAttribute("aria-label", "复制会话 ID " + sessionId);
    copy.addEventListener("click", () => { void copyText(sessionId); });
    addField("会话 ID", copy);
  }
  if (run.usage) {
    const { inputTokens, cachedInputTokens, outputTokens } = run.usage;
    addField("Token", "in " + formatter.format(inputTokens) + " / cached " + formatter.format(cachedInputTokens) + " / out " + formatter.format(outputTokens));
  }
}

function renderPrompt(prompt: string): void {
  const lines = prompt.split(/\r?\n/);
  const expandable = lines.length > 8;
  const expand = byId("expand-prompt");
  expand.hidden = !expandable;
  expand.textContent = expandedPrompt ? "收起指令" : "展开完整指令（" + lines.length + " 行）";
  expand.setAttribute("aria-expanded", String(expandedPrompt));
  const text = byId("prompt-text");
  text.dataset.empty = String(!prompt);
  text.textContent = prompt ? expandable && !expandedPrompt ? lines.slice(0, 8).join("\n") : prompt : "尚未记录指令。";
  byId<HTMLButtonElement>("copy-prompt").disabled = !prompt;
}

function scrollTimeline(): void {
  timelineViewport.scrollTop = timelineViewport.scrollHeight;
}

function renderTimeline(run: RunDetail): void {
  const key = JSON.stringify([run.timeline, run.omittedEvents]);
  if (key === timelineKey) return;
  timelineKey = key;
  const previousScroll = timelineViewport.scrollTop;
  const items = byId("timeline-items");
  items.replaceChildren();
  if (run.omittedEvents) {
    items.append(element("p", "omitted-events", "更早的 " + formatter.format(run.omittedEvents) + " 条事件已省略。"));
  }
  if (!run.timeline.length) items.append(element("p", "empty-section", "尚无执行事件。"));
  for (const entry of run.timeline) {
    const row = element("article", "event");
    row.dataset.type = entry.type;
    const dot = element("span", "dot");
    dot.setAttribute("aria-hidden", "true");
    const body = element("div", "event-body");
    const heading = element("div", "event-head");
    heading.append(element("strong", "", eventLabels[entry.type]));
    if (entry.at && Number.isFinite(Date.parse(entry.at))) {
      const stamp = element("time", "", timeOfDay.format(new Date(entry.at)));
      stamp.dateTime = entry.at;
      heading.append(stamp);
    }
    body.append(heading);

    if (entry.type === "command") {
      const [phase, tone] = commandLabels[entry.phase];
      const status = element("span", "badge status", phase);
      status.dataset.tone = tone;
      heading.append(status);
      if (entry.exitCode != null) heading.append(element("span", "muted", "退出码 " + entry.exitCode));
      if (entry.durationMs != null) heading.append(element("span", "muted", displayCommandDuration(entry.durationMs)));
      body.append(element("div", "command", "$ " + entry.cmd));
      if (entry.output) {
        const output = element("details", "command-output");
        output.open = openedOutputs.get(entry.id) ?? false;
        output.addEventListener("toggle", () => {
          if (output.isConnected) openedOutputs.set(entry.id, output.open);
        });
        output.append(element("summary", "", "命令输出"), element("pre", "prose", entry.output));
        body.append(output);
      }
    } else if (entry.type === "file_change") {
      const changes = element("ul", "event-files");
      changes.append(...entry.files.map(({ path, kind }) => element("li", "prose", kind + " · " + path)));
      body.append(changes);
    } else {
      body.append(element("div", "prose", entry.text));
    }
    row.append(dot, body);
    items.append(row);
  }
  if (followTimeline.checked) scrollTimeline();
  else timelineViewport.scrollTop = previousScroll;
}

function renderFiles(run: RunDetail): void {
  const key = JSON.stringify([run.changedFiles, run.diff, run.cwd, run.gitStatus]);
  if (key === filesKey) return;
  filesKey = key;
  const diffs = parseDiff(run.diff);
  const changed = new Map(run.changedFiles.map((item) => [item.path, item]));
  const fileList = byId("file-list");
  const diffList = byId("diff-list");
  fileList.replaceChildren();
  diffList.replaceChildren();

  for (const [index, file] of diffs.entries()) {
    const path = file.newPath ?? file.oldPath;
    if (path && !changed.has(path)) {
      const kind = !file.oldPath ? "add" : !file.newPath ? "delete" : file.oldPath !== file.newPath ? "rename" : "modify";
      changed.set(path, { path, kind });
    }
    const section = element("details", "diff-file");
    const sectionId = path ?? String(index);
    section.open = openedDiffs.get(sectionId) ?? index === 0;
    section.addEventListener("toggle", () => {
      if (section.isConnected) openedDiffs.set(sectionId, section.open);
    });
    const title = element("summary");
    title.append(element("code", "", path ?? "Diff"));
    if (file.additions || file.deletions) title.append(element("span", "muted", "  +" + file.additions + " / −" + file.deletions));
    const viewport = element("div", "diff-scroll");
    viewport.tabIndex = 0;
    viewport.setAttribute("aria-label", (path ?? "") + " Diff");
    const table = element("table", "diff-table");
    const tableBody = element("tbody");
    const rows = document.createDocumentFragment();
    for (const line of file.lines) {
      const row = element("tr", line.kind);
      const oldNumber = element("td", "line-no", line.oldLine?.toString() ?? "");
      const newNumber = element("td", "line-no", line.newLine?.toString() ?? "");
      oldNumber.setAttribute("aria-label", "旧行 " + (line.oldLine ?? "—"));
      newNumber.setAttribute("aria-label", "新行 " + (line.newLine ?? "—"));
      row.append(oldNumber, newNumber, element("td", "diff-text", line.text));
      rows.append(row);
    }
    tableBody.append(rows);
    table.append(tableBody);
    viewport.append(table);
    section.append(title, viewport);
    diffList.append(section);
  }

  const kinds: Record<string, string> = { add: "新增", delete: "删除", modify: "修改", update: "修改", rename: "重命名" };
  for (const item of changed.values()) {
    const row = element("li");
    const kind = element("span", "badge change-kind", kinds[item.kind] ?? item.kind);
    kind.dataset.kind = item.kind;
    const open = button(item.path);
    open.title = "在 Antigravity 中打开 " + item.path;
    open.addEventListener("click", () => { void openFile(item.path, run.cwd); });
    row.append(kind, open);
    fileList.append(row);
  }
  byId("file-count").textContent = String(changed.size);
  if (!changed.size && !diffs.length && !run.gitStatus) diffList.append(element("p", "empty-section", "尚无文件变更。"));
  if (!diffs.length && run.gitStatus) diffList.append(element("pre", "prose", run.gitStatus));
}

function renderResult(run: RunDetail): void {
  const error = byId("result-error");
  const errorMessage = run.errorMessage ?? "";
  const reply = run.finalMessage || "";
  error.hidden = !errorMessage;
  error.textContent = errorMessage;
  const text = byId("result-text");
  text.hidden = !!errorMessage && !reply;
  text.dataset.empty = String(!reply);
  text.textContent = reply || (isActive(run) ? "正在等待 Codex 回复。" : "Codex 未返回文本。");
  byId<HTMLButtonElement>("copy-result").disabled = !reply && !errorMessage;
}

function render(): void {
  renderConnection();
  renderSettings();
  renderHistory(state?.runs ?? []);
  const nextDetail = state?.focusedRun?.runId === focusId ? state?.focusedRun ?? null : null;
  if (nextDetail?.runId !== detail?.runId) {
    metaKey = timelineKey = filesKey = "";
    expandedPrompt = false;
    openedOutputs = new Map();
    openedDiffs = new Map();
  }
  detail = nextDetail;
  byId("dashboard").hidden = !detail;
  byId("empty").hidden = !!detail;
  if (!detail) {
    byId("empty-title").textContent = focusId ? "正在加载运行" : state ? "还没有委派记录" : connectionError ? "监控连接异常" : isStandalone ? "等待 Antigravity" : "正在连接监控";
    byId("empty-body").textContent = state && !focusId ? "委派 Codex 后，运行状态和执行流会显示在这里。" : isStandalone && !demo ? "可在本页地址添加 ?demo=1 预览界面。" : "";
    return;
  }
  renderMeta(detail);
  renderPrompt(detail.prompt ?? "");
  renderTimeline(detail);
  renderFiles(detail);
  renderResult(detail);
}

function preferredRun(runs: RunSummary[]): RunSummary | undefined {
  return runs.find(isActive) ?? runs[0];
}

function applyState(next: MonitorState, suggestedFocus?: string | null): void {
  serverOffsetMs = next.serverTimeMs - Date.now();
  if (!next.changed) return;
  const runs = next.runs ?? [];
  const arriving = runs.find((run) => isActive(run) && !activeIds.has(run.runId));
  activeIds = new Set(runs.filter(isActive).map((run) => run.runId));
  const hasFocused = runs.some((run) => run.runId === focusId) || !!focusId && next.focusedRun?.runId === focusId;
  if (pinned && !hasFocused) pinned = false;
  focusId = pinned ? focusId : suggestedFocus ?? arriving?.runId ?? (hasFocused ? focusId : preferredRun(runs)?.runId ?? null);
  state = next;
  if ((next.focusedRunId ?? null) === focusId) {
    fingerprint = next.fingerprint;
  } else {
    fingerprint = undefined;
    requestPoll();
  }
  render();
}

function selectRun(id: string | null, pin: boolean): void {
  if (id === focusId && pin === pinned) return;
  focusId = id;
  pinned = pin;
  epoch += 1;
  if (demo) {
    showDemo();
    return;
  }
  fingerprint = undefined;
  render();
  requestPoll();
}

function requestPoll(): void {
  if (!connected) return;
  refreshRequested = true;
  window.clearTimeout(pollTimer);
  if (!inFlight) pollTimer = window.setTimeout(() => { void poll(); }, 0);
}

async function poll(): Promise<void> {
  if (!connected || inFlight) return;
  const startedEpoch = epoch;
  refreshRequested = false;
  inFlight = true;
  const args = {
    ...(focusId ? { focus_run_id: focusId } : {}),
    ...(fingerprint ? { fingerprint } : {}),
  };
  try {
    const reply = await callTool("get_monitor_state", args);
    if (!reply || typeof reply.changed !== "boolean") throw new Error("服务器未返回监控状态");
    connectionError = false;
    if (startedEpoch === epoch) applyState(reply as MonitorState);
  } catch (error) {
    if (!connectionError) showNotice("读取运行状态失败 · " + describeError(error), true);
    connectionError = true;
  } finally {
    inFlight = false;
    renderConnection();
    window.clearTimeout(pollTimer);
    const live = state?.runs?.some(isActive) ?? false;
    pollTimer = window.setTimeout(() => { void poll(); }, refreshRequested ? 0 : live ? 800 : 3000);
  }
}

async function stopRun(id: string): Promise<void> {
  if (!connected || stoppingId) return;
  if (!await confirmAction("停止该 Codex 运行？已写入的文件会保留。", "停止运行")) return;
  stoppingId = id;
  render();
  try {
    await callTool("stop_codex_run", { run_id: id });
    showNotice("已停止运行");
    reload();
  } catch (error) {
    showNotice("停止失败 · " + describeError(error), true);
  } finally {
    stoppingId = null;
    render();
  }
}

async function removeRun(id: string): Promise<void> {
  if (!connected || deletingIds.has(id)) return;
  if (!await confirmAction("删除运行记录 " + id + "？", "删除记录")) return;
  deletingIds.add(id);
  render();
  try {
    await callTool("delete_codex_run", { run_id: id });
    if (focusId === id) {
      const remaining = state?.runs?.filter((run) => run.runId !== id) ?? [];
      selectRun(preferredRun(remaining)?.runId ?? null, false);
    }
    showNotice("已删除运行记录");
    reload();
  } catch (error) {
    showNotice("删除失败 · " + describeError(error), true);
  } finally {
    deletingIds.delete(id);
    render();
  }
}

function reload(): void {
  fingerprint = undefined;
  epoch += 1;
  requestPoll();
}

async function saveSettings(next: DelegateSettings): Promise<void> {
  if (savingSettings || !state?.settings) return;
  savingSettings = true;
  saveSettingsButton.disabled = resetSettingsButton.disabled = true;
  try {
    if (demo) {
      demoSettings = next;
      settingsDirty = false;
      settingsKey = "";
      showDemo();
    } else {
      const result = await callTool("update_delegate_settings", next);
      settingsDirty = false;
      settingsKey = "";
      if (result) state.settings = result as DelegateSettings;
      renderSettings();
      reload();
    }
    showNotice("已保存默认设置");
  } catch (error) {
    showNotice("保存失败 · " + describeError(error), true);
  } finally {
    savingSettings = false;
    saveSettingsButton.disabled = resetSettingsButton.disabled = false;
  }
}

settingsToggle.addEventListener("click", () => {
  settingsPanel.hidden = !settingsPanel.hidden;
  settingsToggle.setAttribute("aria-expanded", String(!settingsPanel.hidden));
});
function submitSettings(): void {
  const model = getModelSelection().trim();
  if (usesCustomModel() && !model) {
    customModel.focus();
    showNotice("请输入模型名称。", true);
    return;
  }
  void saveSettings({ default_model: model || null, default_reasoning_effort: effortSelect.value || null });
}
saveSettingsButton.addEventListener("click", submitSettings);
customModel.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) submitSettings();
});
byId("confirm-cancel").addEventListener("click", () => byId<HTMLDialogElement>("confirm").close("cancel"));
byId("confirm-submit").addEventListener("click", () => byId<HTMLDialogElement>("confirm").close("accept"));
resetSettingsButton.addEventListener("click", () => {
  void saveSettings({ default_model: null, default_reasoning_effort: null });
});
modelSelect.addEventListener("change", () => {
  settingsDirty = true;
  customModel.hidden = !usesCustomModel();
  if (!customModel.hidden) customModel.focus();
});
effortSelect.addEventListener("change", () => { settingsDirty = true; });
customModel.addEventListener("input", () => { settingsDirty = true; });
refreshButton.addEventListener("click", () => {
  if (demo) showDemo();
  else if (connectionFailedPermanently) location.reload();
  else reload();
});
byId("follow-runs").addEventListener("click", () => selectRun(preferredRun(state?.runs ?? [])?.runId ?? null, false));
byId("expand-prompt").addEventListener("click", () => {
  expandedPrompt = !expandedPrompt;
  renderPrompt(detail?.prompt ?? "");
});
byId("copy-prompt").addEventListener("click", () => { void copyText(detail?.prompt ?? ""); });
byId("copy-result").addEventListener("click", () => {
  if (detail) void copyText([detail.errorMessage, detail.finalMessage].filter(Boolean).join("\n\n"));
});
followTimeline.addEventListener("change", () => { if (followTimeline.checked) scrollTimeline(); });
stopButton.addEventListener("click", () => { if (detail) void stopRun(detail.runId); });

let demoSettings: DelegateSettings = { default_model: null, default_reasoning_effort: null };

function showDemo(): void {
  const start = new Date(Date.now() - 68000).toISOString();
  const files: FileChangeItem[] = [{ path: "src/report.ts", kind: "modify" }];
  const run: RunDetail = {
    runId: "demo-report",
    startedAt: start,
    endedAt: new Date(Date.parse(start) + 68000).toISOString(),
    status: "completed",
    durationMs: 68000,
    cwd: "/workspace/weekly-report",
    mode: "exec",
    prompt: "在周报中补充每周的活动用户数。\n沿用现有时间窗口，并用测试验证汇总结果。",
    model: "gpt-5.4",
    reasoningEffort: "high",
    modelSource: "explicit",
    effortSource: "codex_config",
    sessionId: "demo-session",
    usage: { inputTokens: 4302, cachedInputTokens: 2048, outputTokens: 734, reasoningTokens: 220 },
    changedFiles: files,
    timeline: [
      { id: "demo-1", at: start, type: "reasoning", text: "先检查周报的数据查询与既有测试。" },
      { id: "demo-2", at: start, type: "command", cmd: "node --test", phase: "completed", exitCode: 0, durationMs: 480, output: "✔ weekly activity counts\nℹ tests 1\nℹ pass 1" },
      { id: "demo-3", at: start, type: "file_change", files },
      { id: "demo-4", at: start, type: "commentary", text: "汇总逻辑已更新，测试通过。" },
    ],
    diff: "diff --git a/src/report.ts b/src/report.ts\n--- a/src/report.ts\n+++ b/src/report.ts\n@@ -9,3 +9,4 @@\n export function summarize(rows) {\n-  return { total: rows.length };\n+  const activeUsers = new Set(rows.map((row) => row.userId)).size;\n+  return { total: rows.length, activeUsers };\n }\n",
    finalMessage: "周报现在按现有时间窗口统计去重后的活动用户数。测试通过。",
    omittedEvents: 0,
  };
  const earlier: RunDetail = {
    ...run,
    runId: "demo-validate",
    startedAt: new Date(Date.parse(start) - 84000).toISOString(),
    cwd: "/workspace/weekly-report",
    prompt: "核对周报测试覆盖范围。",
    sessionId: "demo-earlier-session",
    changedFiles: [],
    timeline: [],
    diff: "",
    finalMessage: "现有测试覆盖总记录数。活动用户数需要单独断言。",
  };
  const selected = focusId === earlier.runId ? earlier : run;
  applyState({
    changed: true,
    fingerprint: "demo",
    serverTimeMs: Date.now(),
    runs: [run, earlier],
    focusedRunId: selected.runId,
    focusedRun: selected,
    settings: demoSettings,
    codexDefaults: {
      model: "gpt-5.4",
      reasoningEffort: "high",
      sandboxMode: null,
      approvalPolicy: null,
      enabledEfforts: [],
      availableNuxModels: [],
    },
    availableModels: [{ slug: "gpt-5.4", displayName: "GPT-5.4", efforts: ["low", "medium", "high"] }],
    availableEfforts: builtinEfforts,
  }, selected.runId);
}

async function connect(): Promise<void> {
  try {
    // The SDK creates schemas on import, before the App constructor can disable JIT.
    z.config({ jitless: true });
    const { App, applyDocumentTheme, applyHostStyleVariables } = await import("@modelcontextprotocol/ext-apps");
    app = new App({ name: "Codex Monitor", version: "0.2.0" }, {}, { strict: true, autoResize: false });
    function applyHostContext(context?: McpUiHostContext): void {
      if (context?.theme) applyDocumentTheme(context.theme);
      if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
    }
    app.ontoolinput = ({ arguments: args }) => {
      if (!pinned && typeof args?.run_id === "string") selectRun(args.run_id, false);
    };
    app.ontoolresult = (result) => {
      const reply = structuredObject(result.structuredContent);
      if (!reply || reply.changed !== true) return;
      epoch += 1;
      const next = reply as FullMonitorState;
      applyState(next, next.focusedRunId);
    };
    app.onhostcontextchanged = applyHostContext;
    await app.connect();
    connected = true;
    applyHostContext(app.getHostContext());
    render();
    requestPoll();
  } catch (error) {
    connectionError = connectionFailedPermanently = true;
    render();
    showNotice("无法连接 Antigravity · " + describeError(error), true);
  }
}

if (demo) showDemo();
else {
  render();
  if (!isStandalone) {
    window.setInterval(updateElapsed, 1000);
    void connect();
  }
}
