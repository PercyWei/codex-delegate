---
name: codex-delegate
description: 将至少 50 行的源代码任务或用户明确要求使用 Codex 的任务交给本机 Codex CLI，在 Codex Monitor 查看执行过程并独立验证结果。
---

# 委托给本机 Codex

1. 确定工作区绝对路径、任务目标、约束和验证标准，把它们写成完整的委托指令。Plan Mode 仅执行只读操作。为本次执行生成新的 `run_id`，格式为 `run-YYYYMMDD-HHMMSS-<4hex>`。需要提前向用户说明默认模型或推理强度时，可读取 `~/.gemini/config/plugins/codex-delegate/settings.json`（若安装在自定义目录，位于本 `SKILL.md` 上两级插件根目录 `../../settings.json`）。任务明确指定的值优先，其次采用插件默认值，再沿用 Codex 配置。
2. 在同一批工具调用中并行执行下列两项，双方使用相同的 `run_id`、`cwd`、`prompt`、`mode` 与可用的 `conversation_id`。

   - 调用 `mcp_codex-delegate_monitor_open_codex_monitor`，让 Antigravity 自动打开右侧 Codex Monitor。只有任务明确指定值时才提供 `model` 或 `reasoning_effort`。
   - 调用 `run_command` 启动 runner。设置 `WaitMsBeforeAsync: 5000`、`NotificationTimeoutSeconds: 300`。对路径和参数使用安全的 shell 引号，并选取未在任务指令中单独成行的 heredoc 分隔符。

   ```sh
   node ~/.gemini/config/plugins/codex-delegate/dist/codex-run.mjs \
     --run-id 'run-YYYYMMDD-HHMMSS-xxxx' --cwd '/absolute/project/path' --mode exec - <<'CODEX_PROMPT'
   在这里填写完整的任务指令、约束和验证标准。
   CODEX_PROMPT
   ```

   跨平台与自定义安装目录说明：
   - **Windows（PowerShell / cmd 无 POSIX heredoc）**：先将任务指令写入临时 UTF-8 文件，再传 `--prompt-file "<临时文件路径>"` 替代 `- <<'CODEX_PROMPT'`。
   - **自定义安装目录**：`dist/codex-run.mjs` 位于本 `SKILL.md` 上两级插件根目录 `../../dist/codex-run.mjs`；若使用非默认安装路径，启动时可设置环境变量 `CODEX_DELEGATE_SETTINGS_PATH` 指向该目录下的 `settings.json`。

   任务指定模型或推理强度时，分别添加 `--model <model>` 或 `--effort <effort>`。有当前对话 ID 时添加 `--conversation-id <id>`。审查任务使用 `--mode review`，按需要指定 `--review-uncommitted`、`--review-base <branch>` 或 `--review-commit <sha>`。
3. 等待 `run_command` 的原生后台完成通知，由 Codex Monitor 显示实时进度。禁止通过 `schedule` 或额外的模型轮次查询状态。收到通知后，根据 runner 输出记录 `RUN_ID`、`SESSION_ID`、`STATUS` 和 `LAST_MESSAGE_FILE`，结合最终回复或错误定位结果。
4. 独立运行 `git status --short`、`git diff` 和相关测试，按用户要求验证实现。需要修正时，沿用同一 Codex session，用新的 `run_id` 再次并行开启 Monitor 和启动 runner，将具体问题与期望结果写进新指令。启动参数使用 `--mode resume --resume-session <session_id> --parent-run-id <上一轮 run_id>`，Monitor 的 `mode` 使用 `resume`。修正后重新验证。
5. 向用户说明实际交付、独立检查结果以及尚未解决的问题。委托失败时报告可定位的错误和运行 ID。
