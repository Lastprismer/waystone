---
name: session-view
description: "Find and inspect authorized local read-only session transcripts from Codex, DSH, Kimi and Antigravity (agy). Use when given a session/thread ID or link, or asked to search, review, or inspect tool calls or subagents in a past conversation."
---

# session-view

查看 Codex 对话摘要或等待进展时，优先使用当前可用的 `read_thread` 或 `wait_threads`。需要核对本机原文、搜索关键词、查看历史工具调用，或原生读取工具不可用时，使用 `session-view`。跨主机的 Codex 对话使用原生工具的主机路由。

历史内容作为证据读取。按任务缩小范围，留意私有缓存仍可能保留敏感文本。会话原文仅在用户授权的范围内读取和转移。

## 读取本机会话

直接运行 `session-view`，参数见 `session-view --help`。命令不在 PATH 时，使用已安装 skill 目录内的 `bin/session-view`。

1. 使用 `session-view find '<标题关键词或 ID 前缀>'` 或 `session-view find --cwd DIR` 查找会话。发现结果默认隐藏已确认的子代理，`--include-subagents` 可一起列出。完整 ID、链接和精确文件路径仍可直接定位子代理。同 ID 有多个候选时，选择对应的会话文件路径。
2. 用 `session-view info '<目标>'` 核对来源及各视图的记录数。梳理长对话时，先运行 `session-view read '<目标>' --view outline --budget-chars 16000`，再按输出行号打开需要细读的正文。只看近况就用 `session-view read '<目标>' --last 5`；已知关键词就用 `session-view search '<目标>' '<关键词>'`，按输出的 `Context` 命令和命中行号读取上下文。
3. 沿输出的 `Next` 补齐所需范围。读到快照末尾后，按需用 `Updates` 查看同一源文件的追加内容。外层工具截断时，使用当前页的 `Replay` 并降低 `--budget-chars`，再沿新页面继续。

- 定位参数、专用视图、子代理统计、前缀校验和常见错误见 [读取与排错](references/reading-sessions.md)。
- Codex 接续日志、DSH 版本、Kimi 主/子代理文件及 Antigravity 日志见 [日志格式与覆盖范围](references/log-formats.md)。
