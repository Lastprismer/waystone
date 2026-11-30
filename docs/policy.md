# 全局 policy 的边界

## 发现的问题

首版生成的全局 `AGENTS.md` 混入了 Waystone 的目标名、本机工具入口、知识目录和共享发布规则。这些信息会进入普通 agent 会话，但大部分只在维护 Waystone 或使用特定工具时才有意义，让日常工作无端依赖系统内部概念。

另外，首版的共享正文过于简略，没有充分保留用户已经形成的工作方式，例如讨论重要取舍、根据改动选择验证范围，以及用有信息量的方式沟通进度。

## 如何修正

- 通用约定放 `scope: "all"` 的片段，只在确实需要时按机器或 harness 分叉（`scope: ["gpu-host"]`、`harness: ["codex"]`）。
- policy 条目声明保存模板与片段登记。目标配置保存机器路径、入口和 harness 标签。 [Policy 声明](../items/policy/global/ITEM.json) · [示例目标](../targets/example.json)
- 生成的全局 `AGENTS.md` 不再附加 Waystone 的目标名或本机目录说明。
- Waystone 自身的维护和本机数据边界留在[设计说明](design.md)；`session-view` 的使用方式留在[它自己的 skill](../items/skill/session-view/SKILL.md)。
- GPU、代理、机器路径这类本机事实放机器专属片段，不放进通用正文。

## 三个 harness 的入口

Codex、DSH、Antigravity CLI 的入口分别指向该目标构建出的 `rendered/codex.md`、`rendered/dsh.md`、`rendered/agy.md`。三个 harness 共享沟通与并行约定，各自加载本 harness 的实现片段。AGY 另加载本地文件约定，示例入口是 `/home/you/.gemini/AGENTS.md`。接管时保留原有 policy 文件和入口备份。 [发布与验收](release.md) · [AGY 接入](agy.md)

片段声明的 harness 必须出现在当前目标的入口标签中。减少目标里的 harness 时，要同步调整 policy 片段声明。
