# Codex 委托规则

- 涉及至少 50 行源代码的任务，或用户明确要求使用 Codex 的任务，交给本机 Codex CLI。文档任务和少于 50 行的源代码修改由 Antigravity 直接处理，用户明确要求使用 Codex 时优先遵从。
- Plan Mode 只读取文件、搜索和分析。进入执行阶段后再启动会修改工作区的委托。
- 模型和推理强度各自按任务明确指定、插件 `settings.json`、`~/.codex/config.toml` 的顺序选择。沙箱、审批及其他 Codex 配置继承 `~/.codex/config.toml`。
- 委托时按 `codex-delegate` skill 并行调用 `open_codex_monitor` 和启动 `dist/codex-run.mjs`，让 Codex Monitor 自动打开在右侧面板。面板在本地轮询执行记录，额外消耗的 Antigravity 模型额度为 0。等待原生命令完成通知，禁止用 `schedule` 轮询。
- 收到完成通知后独立检查工作区改动和相关测试。有问题时使用该任务的 Codex session ID 执行 `resume`，修正后重新验证，再向用户报告结果。
