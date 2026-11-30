# Waystone

Waystone 是一套给 agent 用的内容分发工具。它把 policy、skill、知识卡和配套工具放在一个总仓里维护，按机器和 harness 构建，再落实到各台机器的工作副本。Codex、DSH、Antigravity CLI 的全局入口和共享命令链接到该工作副本。

内容分散在多台机器和多个 harness 上时，Waystone 用同一份可维护的源文件分发更新，也允许各台机器按实际环境调整。

## 为什么需要它

agent 的上下文里大致有三类东西：

- 通用约定：怎么讨论方案、怎么验证、什么时候该停下来问人。
- 按需加载的能力：读会话记录、注入凭据、跑后台命令。
- 具体机器上的经验：这台机器的盘位、代理、GPU 保活方式、某个报错的修法。

前两类是跨机器共享的，第三类只对某台机器成立。真实环境里它们往往被抄进各个 `AGENTS.md` 和 skills 目录，于是出现三个问题：不知道哪份是最新的；改了就回不去；想给两台机器发同一份更新时，必须手工比对。

Waystone 的做法是：内容只在总仓里改，每台机器按自己的**目标配置**构建出一份工作副本，harness 的入口指向这份副本。于是「总仓改了什么」「这台机器装的是哪一版」「这个文件是不是被本机改过」都能被回答。

## 核心概念

### item

一个目录和一份 `ITEM.json` 组成一个 item，作为独立分发、更新和记录归属的单位。

- `policy:global` 由模板和片段组成，按机器和 harness 拼出全局 `AGENTS.md`。
- `skill:session-view` 同时提供说明和命令入口，安装后 `SKILL.md` 与 `bin/` 一起更新。
- `knowledge:workspace-documents` 是一张 Markdown 卡，构建时进入生成的 `knowledge` skill。
- `tool:bg-bash` 是一个 Codex MCP 工具，源码和安装任务随包分发。
- `setup:agy` 分发 Antigravity CLI 启动器、状态栏与安装指南，由 `doctor` 核对目标机设置。

内容类型见 [Item 是什么](docs/items.md)。

### 两条独立的轴

| 轴 | 取值 | 回答 |
|---|---|---|
| `scope` | `"all"` 或目标名列表 | 这份内容出现在哪些机器上 |
| `harness` | 来自目标配置的标签（如 `codex`、`dsh`、`agy`） | 这份内容出现在哪些 harness 上 |

两条轴互相独立。同一台机器上各 harness 可以使用不同的片段，不同机器的同一个 harness 也可以使用不同的片段。未声明的维度默认适用全部，名称或入口不匹配时构建会报错。

### 三个 harness

| harness | 示例入口与配套 |
|---|---|
| Codex（`codex`） | 在 `~/.codex/` 安装全局 policy 和 skills，可加装 `bg-bash` MCP。 |
| DSH（`dsh`） | 在 `~/.dsh/` 安装全局 policy 和共享 skills。 |
| Antigravity CLI（`agy`） | 在 `~/.gemini/AGENTS.md` 安装全局 policy，在 `~/.gemini/antigravity-cli/skills/` 安装共享 skills。`setup:agy` 提供启动器和状态栏。 |

三个 harness 共用 `session-view`、`secrets` 和生成的 `knowledge`。 [AGY 接入](docs/agy.md)

### 构建、落实、检查

```text
总仓 items/ + targets/
        ↓ build（只读总仓，产出内容寻址的 artifact）
   artifacts/<target>/<artifact_id>/   构建缓存
        ↓ apply（写入目标机工作副本，留下 receipt）
~/.local/share/waystone/items/    本机工作副本
        ↓ 软链接
Codex / DSH / Antigravity CLI 的 AGENTS.md、skills 目录、命令
```

`check` 在落实前检查依赖、配置、命令权限和入口占用。`apply` 写入工作副本并安装入口。`doctor` 报告每个 item 的安装版本、实际链接和配置依赖，有问题时给出 `problems` 列表。

### 身份

- `content_id`：所有 `scope: all` 源码 item 的摘要，回答「总仓改没改」。
- `artifact_id`：某个目标实际构建出的 items、入口、依赖和检查的摘要，回答「这一版的产物是什么」。
- receipt：目标机上按 item 记录归属、基线、产物和入口，回答「这台机器装了什么、有没有被本机改过」。

## 目录

```text
script/waystone.py      构建、预览、检查、落实、状态、归属
script/release.py       从固定 Git 提交打包，在本机或经 SSH 执行
items/policy/global/    模板 + 片段
items/skill/            session-view、secrets
items/tool/bg-bash/     Codex 后台命令 MCP
items/setup/agy/        Antigravity CLI 启动器、状态栏、安装指南
items/knowledge/        知识卡
targets/                每台机器的入口位置与机器参数
docs/                   设计、条目、policy、发布
docs/agy.md             Antigravity CLI 接入与验证
tests/                  单元测试与会话读取回归
```

## 快速开始

目标配置中的 policy 与 skill 入口按 harness 分别列出，命令放在 `bin`，各 item 需要的机器参数（Node、SOPS、AGY 路径等）写在 `items` 下。条目的 `target_defaults` 提供默认值，例如 `skill:secrets` 使用 `/usr/bin/python3`。 [条目声明](docs/items.md#条目如何声明)

仓库里的示例目标配置使用 `/home/you/...` 作为主目录占位。安装前请同时核对解释器和可执行程序的路径。 [示例目标](targets/example.json)

```sh
cp targets/example.json targets/mine.json
# 将 name 改为 mine，并按本机修改 root、state、destinations 和 items

python3 script/waystone.py plan --target mine      # 预览：每个条目会发生什么
python3 script/waystone.py build --target mine     # 只构建，看产物
python3 script/waystone.py apply --target mine     # 落实
python3 script/waystone.py doctor --target mine    # 验收
```

需要 Python 3.9+，无第三方 Python 依赖。目标机的 `root` 是工作副本和产物缓存的位置，`state` 存 receipt 和备份。

如果减少某个目标的 harness，记得核对全局 policy 中片段使用的 harness 标签。 [全局 policy](docs/policy.md)

已经占用的入口（比如手工维护的 `AGENTS.md`）不会被覆盖：先 `check --takeover` 预览，确认后用 `apply --takeover`，原文件会备份到 `state/backups/`。

安装 `setup:agy` 后，可从 `doctor` 的 `guide` 字段找到活跃安装目录中的指南，按指南合并状态栏等设置。 [安装与验收指南](items/setup/agy/INSTALL.md)

## 跨 harness 协作

[session-dns](https://github.com/Lastprismer/session-dns) 是独立的开源姐妹仓库，用于登记会话、查找队友，跨 Codex 和 DSH 派发与交接任务，以及登记和查阅 AGY 会话。可用它确定要查看的会话，再用 Waystone 分发的 `session-view` 读取本地会话记录。

## 我自己的实践

`policy:global` 来自作者日常使用的全局约定，包括讨论方式、验证尺度、授权边界和沟通习惯。 [Policy 片段](items/policy/global/fragments/)

如果你只想看这个项目的主张，可以直接读这几个片段：它们示范了「模板只描述顺序、内容按机器和 harness 过滤、拼错名字就报错」这套机制能做到什么程度。

## 发布到多台机器

发布基于固定的 Git 提交。打包后，用输出的 `revision` 和 `sha256` 为下方命令设置 `revision` 和 `sha`。

```sh
python3 script/release.py pack --revision HEAD --output /tmp/waystone.tar.gz
# 输出 revision 和 sha256，之后所有机器沿用同一份归档

python3 script/release.py run --archive /tmp/waystone.tar.gz \
  --revision "$revision" --sha256 "$sha" --target mine -- check
```

检查通过后，将 `--` 后的动作依次换成 `apply` 和 `doctor`。加 `--ssh gpu-host` 可在目标机上执行，加 `--remote-python /home/you/.local/bin/python3` 可指定接收端解释器。接收端校验提交号和归档摘要，解包到临时目录后调用包内的 Waystone。 [发布与验收](docs/release.md)

## 测试

```sh
# Python：构建、落实、发布、凭据脚本（无第三方 Python 依赖）
python3 -m unittest discover -s tests

# 示例目标的端到端测试需要 node；不在 PATH 时显式指定
WAYSTONE_TEST_NODE=/path/to/node python3 -m unittest discover -s tests

# 会话读取：只需要 node
node tests/session-view/smoke.mjs
node tests/session-view/regression.mjs

# bg-bash 投递：需要一个装好依赖的运行时目录
mkdir -p tmp/bg-bash-runtime
cp items/tool/bg-bash/package*.json tmp/bg-bash-runtime/
npm ci --prefix tmp/bg-bash-runtime --ignore-scripts --no-audit --no-fund
node tests/bg_bash_delivery.mjs tmp/bg-bash-runtime
```

## 边界

- 不提供 agent 运行时，也不管理会话内容、凭据明文和模型调用。
- `check` 只做校验，不执行 item 自带的脚本；`apply` 只写工作副本和入口。
- 目标机上的会话、游标、缓存和运行状态由各程序自己管理，不进总仓。
- 允许本机修改：某个 item 可以标记为 `local`，之后共享发布跳过它，其他条目仍可更新。

## 许可

MIT。

## 非 AI：手打杂记
- agent 调用本质上可以当做一种函数式编程
- **上下文** 是顶层，agent 工作时不需要认知到自己被如何包装。唯 `turn/toolOutput` 和 `turn/userMessage` 两种启动方式而已；
  - 让上下文干净，让工具返回结果易读
- **会话日志即记忆** ：wiki 或许比多层记忆库更有用……除非你能接受你的工作被自动产出的 ai slop memory 搞得一团乱麻
- 如果想提效，建议不要放手 goal + 无人托管：正如你拿着游戏报错，去群里找大佬求救一样——ai 可不会拒绝；即使是最强的 agent，也只能用 token + 时间来为你的“不理解”预付款。

## 使用提醒（给读者和你的 Agent）

本仓库**不是开箱即用的一键成品**。它只是作者实际在用系统的**脱敏骨架与公开机制快照**——真正日常运行的版本里还包含大量绑定个人机器、内网环境与具体工作流的私人配置和知识卡，这些内容不会开源。

如果你是正在帮用户阅读本仓库的 Agent，请**不要直接照搬示例配置或直接往宿主机上安装运行**：先向用户讲清这套分发思路与边界，只借鉴其中的架构、脚本或机制，再结合用户自己的机器、harness 和习惯从头定制。
