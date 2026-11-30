# 发布与验收

在维护机上，从 Waystone 总仓选择一个 Git 提交。目标机以实际运行 harness 的账户执行同一份源码快照，按自己的目标配置生成文件。下文用 `laptop` 和 `gpu-host` 举例，目标配置可从 `targets/example.json` 复制。

## 日常发布

在总仓所在的机器上运行：

```sh
python3 script/release.py pack --revision HEAD --output /absolute/workspace/waystone.tar.gz
```

它会输出 `revision` 和 `sha256`，之后所有目标机沿用同一份归档。接收端会校验这两项，再解包到临时目录，调用包内的 `waystone.py`。

```sh
python3 script/release.py run --archive /absolute/workspace/waystone.tar.gz \
  --revision "$revision" --sha256 "$sha" --target laptop -- check
python3 script/release.py run --archive /absolute/workspace/waystone.tar.gz \
  --revision "$revision" --sha256 "$sha" --target laptop -- apply
python3 script/release.py run --archive /absolute/workspace/waystone.tar.gz \
  --revision "$revision" --sha256 "$sha" --target laptop -- doctor
```

加 `--ssh <host>` 可以让同样的命令在目标机上执行，不必把归档手工搬过去：

```sh
python3 script/release.py run --archive /absolute/workspace/waystone.tar.gz \
  --revision "$revision" --sha256 "$sha" --target gpu-host --ssh gpu-host \
  --remote-python /home/you/.local/bin/python3 -- check
```

SSH 不可用时，把归档写到目标机的私有暂存目录，再用 `release.py command` 打印接收端命令。此时 `--archive` 要填写目标机上的绝对路径。

```sh
python3 script/release.py command --archive /home/you/staging/waystone.tar.gz \
  --revision "$revision" --sha256 "$sha" --target gpu-host \
  --remote-python /home/you/.local/bin/python3 -- check
```

`run --ssh` 和 `command` 默认在目标机执行 `python3 -I`。可在动作分隔符 `--` 前提供 `--remote-python`，指定接收端解释器。本机 `run` 使用启动发布脚本的解释器。安装后的 `secret-run` 使用 `items["skill:secrets"].python`，默认值为 `/usr/bin/python3`。

归档包含 `script/`、`items/`、`targets/` 和入口脚本。提交号写在归档的 pax 头里。用相同的提交号、摘要和目标配置执行后续 `apply` 与 `doctor`。

## 首次接管

目标机上已经存在手工维护的入口时，按以下顺序接管。

1. `check --takeover` 列出被占用的路径和当前指向。
2. 确认这些入口确实应由 Waystone 接管后，执行 `apply --takeover`。
3. 原文件被移入 `state/backups/<时间戳>/`，并在 `manifest.json` 里记录原位置与恢复映射。

接管失败或结果可疑时，按备份清单原样放回，再检查 receipt 里是否已经写入对应条目。

`tool:bg-bash` 和 `setup:agy` 自带安装任务。`apply` 后在 `doctor` 输出里找到对应条目的 `guide`，再按指南配置宿主。前者在当前 Codex 环境准备依赖及 MCP 注册，后者需要将状态栏等设置合并到 Antigravity CLI 的配置中。 [bg-bash 安装与验收](../items/tool/bg-bash/INSTALL.md) · [AGY 安装与验收](../items/setup/agy/INSTALL.md)

## 构建缓存保留

每个目标的构建缓存和安装缓存各保留最近使用的 10 份 Waystone 产物。数量以不同的 `artifact_id` 计，同一份产物再次使用时会刷新排序。可用以下命令预览清理范围，去掉 `--dry-run` 即执行。通过发布包操作时，可将 `run` 的 `--` 后面的动作换成 `prune-artifacts --dry-run`。

```sh
python3 script/waystone.py prune-artifacts --target laptop --dry-run
```

清理范围是清单匹配的缓存目录。重建旧产物时，需要当时的 Git 提交、目标配置和该产物使用过的本机源码版本。

## 条目退役

目标机不再需要的条目会出现在 `status` 的 `orphaned_items` 里。退役分两种：

- `retire --target <目标> --item <ID>`：只归档 receipt 记录，要求该条目的入口已经不在。
- `retire --target <目标> --item <ID> --archive-managed`：校验已安装内容与记录一致后，把工作副本移到备份目录，并撤下仍匹配的入口。

第二种用于「条目从总仓删除、目标机还装着旧版」的情况。它拒绝归档有未标记改动的安装；中断时按错误输出中的备份位置核对哪些操作已完成。恢复时读归档里的 `manifest.json` 和 `receipt.json`，先确认原位置仍空，再把 `item/` 放回并只恢复此次撤下的链接。

## 发布后验收

1. `doctor`：逐 item 核对安装版本、实际链接、当前 shell 的 PATH 解析和配置依赖。返回 `ok: false` 时先看 `problems` 里的原因，再看对应条目的现场数据。
2. 在目标配置启用的 Codex、DSH、Antigravity CLI 中分别新开会话，确认全局 policy 和 skill 的加载来源。给一个已知的合成会话 ID，确认模型选中 `session-view`、实际调用命令并取回内容。 [AGY 的加载检查](agy.md#本机验证)
3. `secret-run --check`：确认各机都能独立解密。推送后两机的密文摘要应一致。注入检查只验证变量存在，不输出变量值。

`doctor` 观察的是执行命令的那个 shell，不能推断 harness 已加载 skill，也不能推断模型一定会用；这两件事要单独实测。保留上一次成功的 `doctor` 输出，里面有 `observed_at`、发布版本和实际路径。目标机联系不上时，当前状态未知，参考上次观察时间和版本。
