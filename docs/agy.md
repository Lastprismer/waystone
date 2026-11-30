# 接入 Antigravity CLI

Waystone 用现有的 skill 安装机制向 `~/.gemini/antigravity-cli/skills/` 建立目录软链接。打开 `agy` 后用 `/skills` 查看来源，已打开的 CLI 可用 `/skills reload` 刷新。Google 将这个目录列为 CLI 专用。 [三 harness 示例目标](../targets/example.json) · [Google 的 skill 发现规则](https://antigravity.google/docs/skills#cli-skill-locations)

| CLI 中的 skill | 用途 |
| --- | --- |
| `knowledge` | 查当前目标已发布的知识卡，例如工作区研究与协作文档的目录约定。 |
| `session-view` | 按用户指定的任务查本机 Codex、DSH、Kimi、Antigravity (agy) 会话。工具返回的正文会进入当前 agy 对话。 |
| `secrets` | 需要凭据时用 `secret-run` 把一个受管变量交给指定子进程。加载 skill 时只发现名称和说明，实际调用按任务授权执行。 |

**找回 agy 自己的会话**可在 CLI 内用 `/resume` 按标题、首条提示的第一行或 ID 选择。在 shell 用 `agy -c` 继续当前工作区的最近会话，用 `agy --conversation <ID>` 打开指定会话。 [Google 会话恢复说明](https://antigravity.google/docs/cli/commands/resume)

## CLI 启动器与状态栏

`laptop` 和 `gpu-host` 可通过 `setup:agy` 安装 500K 启动器与自定义状态栏。`doctor` 在该条目下核对 CLI 的通用设置并报告已安装的指南路径。首次接管入口或合并机器现有设置时，按指南操作。 [安装与验收指南](../items/setup/agy/INSTALL.md)

## 本机验证

上游于 2026-11-24 在 macOS 上使用 `agy 1.5.16` 验证，`verify` 和 `doctor` 均通过。复现时，以 `targets/example.json` 为模板配置实际目标。要单独核对 agy 入口，查看 `doctor` 输出的 `matrix.agy`，其中有 policy 和三个 skill。

加载测试使用 `agy acp --gemini-dir <临时目录>/.gemini` 和单独的 Git 工作区。将临时 CLI 入口链接到实际安装的三个 skill 后，新会话的 `available_commands_update` 列出了三者。问“顾问答复原文和自己的核验记录各放哪里”时，模型自行选择了 `knowledge`，成功读到 skill 正文和随附知识卡，分别答出 `consultation/` 与 `summary/`。`secrets` 和 `session-view` 在 agy 内验证到加载器发现。

规则另用随机标记验证。新会话在没有调用工具的情况下，能复述工作区 `AGENTS.md`、全局 `~/.gemini/AGENTS.md` 和 `~/.gemini/config/rules/*.md` 内各自的标记。放在 `~/.gemini/antigravity-cli/` 下的同类规则未通过相同测试，包括单独命名的普通文件和软链接。 [Google 的规则目录](https://antigravity.google/docs/rules/)

测试环境的 CLI 设置为 `allowNonWorkspaceAccess: true`，允许在工具权限和运行模式约束下读写工作区外的文件。上游使用合成对话验证加载器和会话访问。 [Google 的 CLI 设置说明](https://antigravity.google/docs/cli/reference.md)

另在独立的临时数据目录放入一份已结束的合成会话。ACP 的 `session/list` 返回该会话的 ID、标题、工作目录和更新时间，`session/load` 成功回放用户消息、助手答复和工具调用。分别启动新 ACP 进程做这两项操作后，副本的摘要库均出现实际字段变化，包括状态和时间。会话正文主库的哈希与修改时间在测试前后一致。若要求保全现有历史，应在一致的快照上调用 ACP。 [Antigravity 的 ACP 支持](https://antigravity.google/docs/ide/extensions/acp)

## 需要决定的扩展

- [x] **全局协作约定也在 Desktop 生效吗？** 已确认接入，并将生成的 `rendered/agy.md` 安装到 `~/.gemini/AGENTS.md`（CLI 与 Desktop 共享）。当前项目自己的 `AGENTS.md` 同样在 CLI 生效。 [全局规则的作用域](https://antigravity.google/docs/rules/#global-rules)
- [x] **其他 harness 是否需要检索 agy 历史正文？** 已在 `skill:session-view` 中新增纯只读 `agy:` / `conversation://` 适配器，直接流式读取 `antigravity-cli/brain/<UUID>/.system_generated/logs/transcript_full.jsonl` 与 `antigravity/brain/<UUID>/.system_generated/logs/transcript_full.jsonl`（不存在时回退 `transcript.jsonl`），避免触发 ACP 改写 SQLite 摘要库。
- [ ] **后台命令结束后是否必须主动唤醒原 agy 会话？** 暂不适配。agy 自身已支持后台任务结束后的主动唤醒与 `/tasks`，现有 `bg-bash` 仅留给 Codex 使用。 [后台任务](https://antigravity.google/docs/subagents?tab=cli) · [bg-bash 安装与验收](../items/tool/bg-bash/INSTALL.md)
