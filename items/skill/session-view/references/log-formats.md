# 日志格式与覆盖范围

Codex 和 DSH 压缩日志支持普通 Zstandard 帧的串接。读取到 skippable frame 会返回 `INVALID_SNAPSHOT`。查找时最多读取 16 MiB 压缩输入，首条 JSONL（含换行）的解压上限为 8 MiB。读到首行即停止。打开会话建立完整快照时按原有 64 MiB 单帧和记录上限验证整个文件。

## Codex

- 从配置的 `sessions/` 和 `archived_sessions/` 读取 `rollout-*.jsonl` 和 `rollout-*.jsonl.zst`，标题来自 `session_index.jsonl`。通过文件名定位后核对 `session_meta.payload.id`。
- 压缩文件按 Zstandard 帧解压，记录可跨帧。单帧的压缩大小、解压大小及单条 JSONL 记录各有 64 MiB 上限。`verify` 校验磁盘上的压缩字节。普通文件与压缩文件同 ID 时可按路径分别读取。
- 若 Codex 将已打开的普通文件替换为同目录的同名 `.jsonl.zst`，原 `Next` 和 `Replay` 游标仍可读已有缓存快照。原游标的 `verify` 和 `updates` 会返回 `SNAPSHOT_CHANGED`；用错误中的 `reopen_path` 打开压缩文件以建立新快照。
- 一个任务 ID 可能对应多个接续 rollout。`history_base.thread_id` 指父 rollout 文件名末尾的 UUID，`end_ordinal_exclusive` 和 `end_byte_offset` 是继承切点。需要判断先后关系时，将 `find` 或候选错误切到 `--format json` 查看 `lineage.edges` 和 `candidate_heads`。关系只覆盖返回的候选和声明的引用，实际继承切点和客户端活动分支需另行核对。子代理用会话头的 `source.subagent` 标识。
- 每次 `info`、`read` 和 `updates` 都针对选定文件。核对历史时沿引用边界分别读取相关文件，子代理关系也不能用于推定继承历史。需要确认任务完整历史或正在使用的分支时，用可用的原生线程工具交叉核对。
- 正文和工具视图使用 `response_item`，并标注 `user` 角色可能来自 harness。`instructions` 还读取记录中的基础指令及 system/developer 消息。`operations` 使用明确记录的 `event_msg.item_completed`，例如命令执行和动态工具事件。

## DSH

- 支持 `session.v3.jsonl.zstd` 和 `session.v4.jsonl.zstd`，按 Zstandard frame 流式读取。标题来自 `storages/session_projcache/sessions`。同 ID 同时有 v3/v4 时须选文件。旧版 `session.jsonl.zstd` 属于其他格式。
- 正文仅将 `source.kind=user` 的对应记录纳入用户消息。工具统计使用明确记录的 `tool/call` 和 `tool/result`，指令视图使用 `system/message`。使用 `--seq` 定位事件，源文件损坏或末帧不完整会报错。
- 代理关系使用 `origin=subagent` 的 `parentSession`，并补充 `subagent/catalog` 的已知子会话。`isSeeded` 表示存在需单独核对的继承历史。

## Kimi Code

- 支持 `state.json` v2 和 wire protocol 1.5。日志位于 `session_<UUID>/agents/<agent-id>/wire.jsonl`，标题和代理关系取自会话的 `state.json`。遇到 `INVALID_HEADER` 或 `INVALID_SNAPSHOT` 时先核对这两个格式版本和文件位置。
- `kimi:<UUID>` 指主代理。子代理标识在会话内唯一，读取时使用 `kimi:session_<UUID>/agent-0`。工具结果若被 Kimi 截断，保留原有提示和文件位置，按需另行检查源文件。
- `verify` 的校验对象是目标代理的 `wire.jsonl`。另行核对 `state.json` 和工具结果引用的外部文件。重新打开目标会刷新元数据，已有游标固定原快照。

## Antigravity (agy)

- 支持 CLI（`antigravity-cli/brain/<UUID>/.system_generated/logs/`）和 Desktop（`antigravity/brain/<UUID>/.system_generated/logs/`）直接落盘的纯文本 JSONL 日志，纯只读不触发 ACP 或 SQLite 写入。
- `find` 与 `agy:<UUID>` / `conversation://<UUID>` 默认优先打开未截断的 `transcript_full.jsonl`（若不存在则回退到 `transcript.jsonl`）；也可直接传精确文件路径打开 `transcript.jsonl`。标题取自首条 `USER_INPUT` 的 `<USER_REQUEST>` 首行摘录。
- `find` 和 `info` 用本机 `conversation_summaries.db` 的父 ID 和深度判断子会话。仅以只读方式打开可稳定读取的库。库缺失、活动中的 SQLite 日志、记录冲突或读取错误时，无法确认的关系显示为未知。设置 `SESSION_VIEW_AGY_SUMMARIES=0` 可关闭摘要读取。AGY 日志当前不提供可信的 cwd，仍可按标题或 ID 查找。
- 正文视图读取 `USER_INPUT`（标注可能含 harness 元数据）与含正文的 `PLANNER_RESPONSE`；`SYSTEM_MESSAGE` 与 `ERROR_MESSAGE` 进入 `instructions`；`CHECKPOINT` 作为压缩标记进入 `outline`。`PLANNER_RESPONSE.tool_calls` 仅在同一回合内与后续 `GENERIC` 结果按顺序合成 `step:<step_index>:<idx>` 调用 ID 配对并进入 `tools` 与 `stats`；失败回合（`status=ERROR`）或新回合开始时会清空上轮未消费的待配对队列，避免跨回合错位。
