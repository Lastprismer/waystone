# 读取与排错

## 定位和视图

- 标题索引可能不全，未命中时用 ID 或本机允许目录下的精确文件路径。CLI 也接受加引号的 `codex://threads/<UUID>?hostId=...`，只取 UUID 查本机日志。若用原生工具跨主机读取，将链接中的 UUID 和解码后的 `hostId` 分别传入对应参数。
- `find [QUERY] [--cwd DIR] [--include-subagents]` 默认在截断前过滤已确认的子代理。加 `--include-subagents` 可一起列出，文本用 `[subagent]` 标记。完整 ID（含 Kimi 的 `kimi:session_<UUID>/agent-0`）、会话链接和精确文件路径仍可直达子代理。
- `find` 候选和 `info` 的 JSON 包含 `is_subagent`（`true`、`false` 或未知时的 `null`）和 `parent_session`（可直接用于读取的 harness ID 或 `null`）。默认发现保留元数据不足的候选。
- `--last N` 选择末尾 N 条记录。`read` 可用 `--index`（从 0 开始的视图内编号）、`--line`（从 1 开始的源文件行号）或 `--seq`（DSH 事件序号）从指定记录读到末尾。`around` 用相同的位置参数读取局部窗口，也可指定 `--before` 和 `--after`。一次使用一种位置参数。

| 视图 | 内容 |
| --- | --- |
| `text` | 默认视图，读取对话正文并标明记录角色和来源位置。 |
| `outline` | 每条正文一行，包含源行号、可用的时间和 DSH 事件序号、角色、正文长度及首行摘录。Codex 的 `compacted` 记录显示为压缩标记。 |
| `tools` | 保留工具名、调用 ID 与文本参数和结果。非文本载荷有省略标记。 |
| `instructions` | 读取日志记录的指令及注入消息，完整性取决于来源格式。 |
| `operations` | Codex 和 Kimi 日志单独记录的执行信息。DSH 的工具调用使用 `tools`。 |

使用 `session-view read 'codex:<UUID>' --view tools --call-id '<CALL_ID>'` 展开一笔调用。`--call-id` 已固定工具视图和过滤条件，无需另加位置参数。

提纲中的正文行号可传给 `session-view around '<目标>' --line N`，压缩标记可用 `around --view outline --line N` 定位。提纲的 `chars` 是对应正文的 UTF-16 长度，提纲分页按完整行计入预算。`info` 的 `last_time` 对应源文件最后一条记录，`view_last_line` 和 `view_last_time` 对应当前视图最后一条记录（时间为 Unix 毫秒）。搜索页给一条 `Context` 命令，替换其中的 `--line` 可查看同页其他命中。

## 子代理和工具统计

- `agents <目标>` 依据本地文件头和已有目录缓存展示代理关系及最后观察到的活动，仅用于查看历史。出现 `CHILD_CATALOG_NOT_INDEXED` 或 `CHILD_CATALOG_STALE` 时，按需运行 `stats <目标> --include-children` 刷新并汇总已定位的本机子树。
- `stats <目标>` 默认只统计选定文件。检查 `coverage` 和警告，留意缺失、多个候选和父关系冲突。子树汇总覆盖能明确选择的文件，接续和继承历史仍需单独核对。
- 工具调用与执行操作分别计数。调用通过 ID 配对，缺少结果和已配对但成败未知各有标记。执行次数和耗时只取日志明确记录的值。查看单次调用可使用报告给出的 `example_command`。

## 分页与校验

- 输出命令已包含调用方 `scope`。CLI 默认从 `CODEX_THREAD_ID`、`DSH_SESSION_ID` 或 `ANTIGRAVITY_CONVERSATION_ID` 识别调用方，均缺失时使用 `manual:terminal`。多个同时存在时，用 `--scope` 明确选定调用方，例如 `--scope manual:review`。
- `Next` 固定快照、视图和位置。长消息可以跨页，`continues` 或 JSON 的 `has_more_in_message` 表示这条消息还有内容。`--budget-chars` 默认 5000、范围 256–64000，按 UTF-16 字符单元计量，页头和命令另计。统计页的预算用于报告行，`BUDGET_TOO_SMALL` 会给出单行所需的最小值。
- `Updates` 检查文件身份和旧前缀边界，再解析追加的记录。`appended_events` 是这次检查观察到的源记录数增量，即使当前视图没有新增条目也会报告。按返回的 `Next` 读完本轮，保留新的 `Updates` 供下次检查。`search` 和 `around` 无更新书签。
- 需要验证旧快照与源文件一致时，运行 `session-view verify <目标>` 校验现有快照，或用 `session-view verify --cursor '<阅读或更新游标>'` 校验指定游标的源前缀。它逐块校验旧前缀并给出其 SHA-256。`Updates` 只检查边界，旧前缀中部改写并同时追加的情形需要 `verify`。增量快照的块清单 `fingerprint` 与源前缀 SHA-256 含义不同。
- 脚本使用 `--format json`，先检查退出码。成功结果在 stdout，运行错误在 stderr。JSON 对应字段为 `start_command`、`replay_command`、`next_command`、`update_command`。`--version` 始终输出 JSON，可用 `implementation_id` 核对实际运行实现。

## 常见恢复

| 错误 | 处理 |
| --- | --- |
| `NOT_FOUND` / `NOT_A_FILE` | 改用 ID 或精确会话文件路径。 |
| `AMBIGUOUS_SESSION` | 查看候选及来源关系，明确选择文件。 |
| `CURSOR_NOT_FOUND` | 复用原命令的调用方 `--scope`。状态已清理时重新打开目标。 |
| `INVALID_CURSOR` / `CACHE_MISSING` / `SNAPSHOT_CHANGED` | 重新打开目标生成快照。源变更后，如仍需旧快照，保留其已有的阅读游标和缓存。 |
| `CACHE_CORRUPT` | 有权限清理缓存时，按错误所示的 `cache_directory` 清理该源文件的缓存，再重新打开。一个快照可能引用较早代次的文本，清理以单文件缓存目录为单位。 |
| `SOURCE_BUSY` / `INCOMPLETE_SNAPSHOT` | 待写入稳定后重试，保留原日志供核对。 |

部署后的 `config/homes.json` 指定会话根目录、状态和缓存路径。状态保存游标与统计快照，缓存保存对话和工具文本。两者均留在本机，且当前没有自动到期回收。
