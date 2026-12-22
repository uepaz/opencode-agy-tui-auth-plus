# OpenCode agy TUI Plus

基于 [Magpie Community 的 agy-tui 0.1.102](https://github.com/magpie-community/plugins/tree/779f44064431c1752c67c9b1d73ed519c608ef0c/packages/agy-tui) 维护的独立插件版本。通过 Antigravity CLI 交互终端处理模型请求，重点改善工具等待、流式中断和宿主切换后的会话续接。

**[下载 v0.1.102-resume.7](https://github.com/uepaz/opencode-agy-tui-auth-plus/releases/tag/v0.1.102-resume.7)** · [版本记录](../CHANGELOG.md) · [中文使用说明](../README.md) · [English manual](../README.en.md)

## 安装与校验

需要 Magpie 0.1.5538 或更高版本，以及 Antigravity CLI 1.5.19 或更高版本。

1. 在 [GitHub Release](https://github.com/uepaz/opencode-agy-tui-auth-plus/releases/tag/v0.1.102-resume.7) 的 Assets 中下载 `.tgz` 和 `SHA256SUMS`。
2. 在下载目录运行下方校验命令。Windows 下将输出与 `SHA256SUMS` 中的值比较。
3. 在独立的长期存放目录解压安装包。首次本地安装时，在该目录运行 `magpie plugin add ./package`。已有安装请沿用原来的本地更新方式。插件标识为 `agy-tui`，包名沿用 `@magpie-community/opencode-agy-tui-auth`。按[使用说明](../README.md#用法)配置账号。

**PowerShell**

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath ./magpie-community-opencode-agy-tui-auth-0.1.102-resume.7.tgz
```

**Linux**

```sh
sha256sum -c SHA256SUMS
```

## 恢复条件

工具调用返回前，插件在账号目录保存短期恢复凭证。原宿主和 helper 已退出，且账号、会话、模型、工具、历史及调用批次校验通过时，新宿主可以恢复上一次完整回答的快照，并按顺序补入后续消息和工具结果。需要同一台机器上的共享账号目录与进程命名空间。首轮缺少快照、历史发生压缩或配对有歧义时，插件按客户端历史处理。

| 环境变量 | 用途 |
| --- | --- |
| `AGY_TUI_TRACE_RESUME=1` | 追踪工具交接、进程退出、恢复凭证及原生用量 |
| `AGY_TUI_TRACE_CARRY=1` | 追踪跨轮匹配、快照恢复和回放原因 |
| `AGY_TUI_RECOVERY=0` | 关闭默认启用的跨宿主恢复 |

在宿主标准错误日志中，用 `request` 和 `previous_request` 关联请求。先查 `host_changed`、`checkpoint_restored`、`checkpoint_rejected` 和 `rebuild_reason`，再查 `native_usage_detail` 的原生索引与缓存读数。统计真实生成时排除 `tool_handoff` 占位请求。原生会话连续时，上游仍可能报告零缓存。

## 本地验证

使用 Linux 和 Bun 1.4.2，在仓库根目录运行离线测试。真实模型测试需要单独配置测试环境。

```sh
bun test
```

代码采用 [MIT 许可证](../LICENSE)。仓库保留上游版权及测试素材的归属说明。
