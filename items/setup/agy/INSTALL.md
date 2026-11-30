# 安装与验收 Antigravity CLI 的本机定制

`setup:agy` 安装将自动压缩阈值设为 500K 的 `agy` 启动器和自定义状态栏 `bin/statusline.py`，并用 `doctor` 核对 `settings.json` 中的通用设置。`agy` 1.5.16 和 1.5.17 为已验证版本，供参考。

## 安装启动器

首次安装时，先核对目标配置中的 `agy_bin` 指向实际的 CLI 可执行文件。Linux 官方二进制可自更新，应放在 `destinations.bin` 目录之外，避免更新覆盖 Waystone 启动器。可以在 `gpu-host` 上使用 `/home/you/software/antigravity-cli/agy`。

如果目标 bin 目录已有 `agy` 启动器，先用 `python3 script/waystone.py check --target "$target" --item setup:agy --takeover` 预览接管。确认入口与备份安排后，用 `python3 script/waystone.py apply --target "$target" --item setup:agy --takeover` 安装。没有现有入口时，直接用 `apply` 即可。这里的 `target` 设为你配置的目标名，例如 `laptop` 或 `gpu-host`。

## 合并 CLI 设置

打开当前目标 `items["setup:agy"].settings` 指定的 `settings.json`。在 `python3 script/waystone.py doctor --target "$target"` 输出中查找 `setup:agy`，其 `guide` 路径所在目录就是活跃 item 目录。把下列值合并进原 JSON 对象，将 `command` 替换为该目录下 `bin/statusline.py` 的绝对路径。

```json
{
  "statusLine": {
    "type": "command",
    "command": "<活跃目录>/bin/statusline.py",
    "enabled": true,
    "stack_with_default": true
  },
  "toolPermission": "always-proceed",
  "allowNonWorkspaceAccess": true,
  "showThinking": true
}
```

逐字段更新，保留原文件里的 `trustedWorkspaces`、`permissions` 及其他未列出的字段，包括 `statusLine` 下已有的其他键。如果 Antigravity 会话内置的写入保护拦截了修改，请用户手动合并，或在另一个有权限的 shell 或工具中合并。

## 验收

1. 运行 `python3 script/waystone.py doctor --target "$target"`，确认通过且 `setup:agy` 无问题。
2. 从日常 shell 运行 `agy --version`，确认已接管的入口能启动 CLI 并返回版本。
3. 将 `item_dir` 设为上述活跃 item 目录，通过 stdin 给状态栏传入合成会话。

   ```sh
   "$item_dir/bin/statusline.py" <<'JSON'
   {
     "context_window": {"current_tokens": 12345, "total_input_tokens": 15000, "total_output_tokens": 2000},
     "model": {"id": "gemini"},
     "quota": {"gemini-5h": {"remaining_fraction": 0.5}, "gemini-weekly": {"remaining_fraction": 0.8}},
     "conversation_id": "00000000-0000-4000-8000-000000000000"
   }
   JSON
   ```

   确认同一行显示 `ctx`、`Σ`、`5h`、`wk` 和 `id`。
