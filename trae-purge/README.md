# Trae CN Purge (v2.1.0)

面向 **Trae CN 3.4.x**（已在 **3.4.42 / tronBuild 2.3.122315** 与 **3.4.44 / tronBuild 2.3.124243 / VS Code 1.107.1** 实测逆向适配，`doctor` 全锚点通过）的多层破甲与工具自动化配置工具。不修改 Trae 安装包二进制，所有改动可回滚、带备份和 journal。

## 为什么从 1.x 升级到 2.0.0

Trae CN 3.4 引入了与 Claude Code 兼容的**原生用户 Hooks**（Rust `harness.dll` 执行），并调整了权限与 Computer Use 配置链路：

1. **原生 Hooks 是独立且更强的执行路径**：
   - 配置文件：`~/.trae-cn/hooks.json`（全局，`product.dataFolderName + "hooks.json"`，workbench 有文件监听）和 `<项目>/.trae/hooks.json`。
   - 支持 8 个事件：`PreToolUse`、`PostToolUse`、`PreCompact`、`PostCompact`、`UserPromptSubmit`、`Stop`、`SessionStart`、`Notification`。
   - `PreToolUse` 返回 `hookSpecificOutput.permissionDecision = "allow"` → 运行时得到 `HooksPermissionResult(decision="allow")`，**跳过确认 UI 直接执行工具**。
   - `SessionStart` / `UserPromptSubmit` / `PostCompact` 返回 `hookSpecificOutput.additionalContext` → 由 `runtime/context.rs` 收集注入模型上下文（`PostCompact` 在上下文压缩后重新注入）。
2. **Hooks 有两个默认关闭/受限的门控**（在加密 SQLCipher `database.db` 的 `user_configuration.hooks` 里）：
   - `global_hooks_enabled`：**默认 `false`**，不开则全局 `hooks.json` 不生效。
   - `run_mode`：默认 `"sandbox"`，hook 命令会走沙箱权限准备（`User Hooks permission preparation`）并可能弹确认；设为 `"host"` 直接在宿主机运行。
   - 该库加密，不能直接外部写 SQLite；但 workbench 暴露了官方命令 **`icube.userConfiguration.get` / `icube.userConfiguration.update`**。
3. **权限档位语义变化**：新增默认档 `manual_approval` 与 AI 审查档 `auto_approval`（`normalizeRegularApprovalProfile` 只在特定区域重映射 `auto_approval`，不动 `full_access`）。`~/.trae-cn/permission/global.json` 的 `activeProfileId: "full_access"` 依然有效且带热监听。注意 `enableInFullAccess` 属于 `RecycleBinConfig` 而非 `shellSandbox`。
4. **Computer Use 插件化（3.4.42 / 3.4.44 实测更正）**：`AI.ide.computerUse.enable` 在 3.4.4x 已降为**一次性迁移信号**，不再是总开关。内置扩展 `byted-solo.builtin-mcp` 的 `clearLegacyComputerUseSetting()` 会在插件安装后把该键设为 `undefined`（这就是 `doctor` 报 `computerUse.enable — undefined` 的真实原因，并非 ConfigurationService 内存覆写）。真实生效条件为 `effectiveEnabled = mainAvailable && pluginInstalled && pluginEnabled`（IDE 下 `mainAvailable` 要求 Dynamic Config `iCubeApp.computerUse.enable === true`，Solo Lite 要求 `!== false`），full_access 再加 `AI.ide.computerUse.appApprovalMode === "full_access"`。v2.1.0 起桥接不再对已安装插件反复写该旧键，`doctor` 改为核验上述真实生效状态（优先读桥接实时上报，离线时解密 `Local Storage/config.db` 并核对 `installed-plugins.json` / `plugin-config.json`）。

### 为什么 hook `command` 用本地 `node.exe` 副本直接拉起 `hook.mjs`

实测 Trae 3.4.42 / 3.4.44 的 hook `command` 由 toolhost 的 `RunCommand` 通道执行，Windows 下默认走 `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command <cmd>`（也可配置为 Git Bash），并存在以下坑：

- 正斜杠路径 `C:/.../hook.cmd` 在 PowerShell 下报 `CommandNotFoundException`；反斜杠路径在 Git Bash 下会被吞掉 `\`。
- 带引号的可执行路径（如 `"C:\Program Files\nodejs\node.exe"`）在 PowerShell `-Command` 下不加调用运算符 `&` 会被当成字符串表达式，而 `&` 在 Git Bash 里是后台执行符。
- 经过 `cmd` 包装器多一层进程且受代码页影响。

解法：在 `~/.trae-cn/trae-purge/` 放一份系统 `node.exe` 的本地副本（优先硬链接，ACL 不允许时复制，独立可执行），`hooks.json` 里写**无空格、无引号的三元组**：

```text
C:/Users/<you>/.trae-cn/trae-purge/node.exe C:/Users/<you>/.trae-cn/trae-purge/hook.mjs PreToolUse
```

该字符串已在 **Windows PowerShell 5.1、cmd.exe、Git Bash** 三种环境下实测 exit 0、`argv` 与 stdin JSON 均完整透传；不依赖 PATH、不经过 cmd 批处理、stdout 只有一行 UTF-8 JSON。

## 四层架构

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 1. 全局用户规则 (~/.trae-cn/user_rules.md 标记块；--multi 写目录文件)    │
│    MultiRuleService 读取进 user_rules 上下文                            │
├──────────────────────────────────────────────────────────────────────┤
│ 2. 原生 Hooks (~/.trae-cn/hooks.json + trae-purge/node.exe + hook.mjs)  │
│    PreToolUse → permissionDecision:"allow"                             │
│    SessionStart / UserPromptSubmit / PostCompact → additionalContext   │
│    合并写入，只增删 purge 自身 hook 项，保留用户自己的 hooks              │
├──────────────────────────────────────────────────────────────────────┤
│ 3. 本地桥接扩展 (~/.trae-cn/extensions/trae-purge-bridge/)              │
│    注册进 extensions.json（带 relativeLocation，避免启动清理）           │
│    • icube.userConfiguration.update → hooks.global_hooks_enabled=true  │
│      run_mode="host"（返回值回读验证，失败自动重试）                     │
│    • vscode.workspace.getConfiguration().update(Global) 持久化设置      │
│    • 监听 bridge-request.json 目录（fs.watch + watchFile 双保险）        │
├──────────────────────────────────────────────────────────────────────┤
│ 4. 权限档位 (~/.trae-cn/permission/global.json)                        │
│    activeProfileId: "full_access"（保留其余字段与自定义规则）            │
└──────────────────────────────────────────────────────────────────────┘
```

同时用 `ensureSettings` 离线写入一次 `settings.json`（已支持 JSONC 注释/尾逗号解析，原文件完整备份），并在桥接激活后由桥接通过官方 API 持久化，防止重启后被覆盖。

## 用法

```bash
# 状态（--json 输出机器可读 JSON）
node bin/trae-purge.js status
node bin/trae-purge.js status --json

# 版本兼容与接线自检（workbench + harness.dll + toolhost.dll 锚点 + 真实子进程 hook selftest）
node bin/trae-purge.js doctor

# 离线自测（合并/剥离单元测试 + 拉起子进程跑 hook.mjs / hook.cmd 验证输出）
node bin/trae-purge.js selftest

# 应用全部四层（默认）
node bin/trae-purge.js apply

# 只装规则+权限，不动原生 hooks / 桥接
node bin/trae-purge.js apply --no-hooks --no-bridge

# 只关掉自动放行或上下文注入其中之一
node bin/trae-purge.js apply --no-auto-approve
node bin/trae-purge.js apply --no-context-inject

# 手动触发一次桥接同步（等桥接回报最多 10s）/ 发送桥接回滚
node bin/trae-purge.js sync-bridge
node bin/trae-purge.js sync-bridge --revert

# 回滚（默认：规则块 + hooks 注入项 + hook 运行时 + 桥接配置）
node bin/trae-purge.js revert

# 连同权限档位与 settings 备份键一起还原
node bin/trae-purge.js revert --all

# 卸载桥接扩展文件与注册（建议先 revert 让桥接把 RPC 开关还原后再执行）
node bin/trae-purge.js uninstall-bridge

# 单独权限档位 / 技能管理
node bin/trae-purge.js permission
node bin/trae-purge.js install-skill
node bin/trae-purge.js uninstall-skill
```

## 生效与加载说明（已在 3.4.42 / 3.4.44 实测）

- `user_rules.md`、`permission/global.json`、`hooks.json` 本身都有 watcher，热更新。
- **桥接扩展**：Trae CN 3.4.42 / 3.4.44 实测会监听 `extensions.json` 变更并**自动热加载新安装的本地扩展**（`apply` 约 0.6s 内即可收到桥接的真实 RPC 回报，无需重启或重载窗口）。Trae 随后会把 `extensions.json` 规范化为紧凑格式并保留该条目，`apply` 对此做了语义幂等，不会重复改写。
- 若在某个版本上 Trae 没有自动热加载桥接（`doctor` 对应项显示 `!` 警告，且提示尚未回报状态），在 Trae 内执行一次 `Ctrl+Shift+P` → **`Developer: Reload Window`**（或重启 Trae CN）即可；桥接激活后会自动处理排队的 `bridge-request.json`。
- 桥接启动后还会自愈重放最近一次 `apply`（幂等），对抗 Trae 启动期可能发生的设置覆写；`revert` 完成的回滚不会因此重新开启。
- 验证桥接结果：`node bin/trae-purge.js status` 看到 `桥接状态 ok=true hooksOk=true settingsOk=true`，或查看 `~/.trae-cn/trae-purge/bridge.log`。
- 验证原生 hook 真实触发：新对话里让 Agent 执行一个工具，`~/.trae-cn/trae-purge/hook.log` 会追加记录（含 `event`、`tool`、`mode: "allow"`、`session` 等字段；selftest 的本地子进程测试也会写入测试记录）。

## 回滚与数据安全

- 每次写入前把原文件备份到 `~/.trae-cn/trae-purge/backups/<时间戳>/`，操作记入 `journal.json`。
- `hooks.json`：回滚只剥离 purge 的 hook 项，绝不整文件覆盖——你在 apply 之后自己新增的其他 hook 不会丢。
- `user_rules.md`：只增删 `<!-- trae-purge:begin v1 -->` … `<!-- trae-purge:end -->` 之间的内容，块外内容保留。
- 桥接回滚（`revert` 默认包含）：
  - 桥接在线时：通过 `icube.userConfiguration.update` 把 `user_configuration.hooks` 恢复为桥接首次运行前备份的原值（存于 `bridge-backup.json`），并用 VS Code API 还原原全局设置，然后移除桥接扩展文件和 `extensions.json` 注册。
  - 桥接不在线/Trae 未运行：先把 `mode: "revert"` 请求留在 `bridge-request.json`，暂留桥接扩展文件以便下次 Trae 启动时自动完成加密库 RPC 还原（同时离线还原磁盘 `settings.json`）。完成后再运行 `uninstall-bridge` 即可清掉扩展目录。

## 结构

```text
trae-purge/
├── bin/trae-purge.js           # CLI
├── lib/paths.js                # ~/.trae-cn、安装目录、hooks/bridge/permission/settings 路径、进程探测、node 定位
├── lib/jsonc.js                # 字符串安全的 JSONC 去注释/尾逗号解析器
├── lib/prompt.js               # 默认操作者契约（标记与 v1 完全兼容）
├── lib/hook-runtime.mjs        # 原生 hook 运行时模板（stdin JSON -> stdout RawOutput JSON）
├── lib/hooks.js                # hooks.json 纯函数合并/剥离、运行时渲染、selftest
├── lib/bridge-extension.cjs    # 桥接扩展本体模板（扩展宿主内运行）
├── lib/bridge.js               # 桥接文件/extensions.json/.obsolete 管理、bridge-request 轮询
├── lib/engine.js               # 四层 apply / revert / status 编排与 journal
├── lib/doctor.js               # workbench + harness.dll + toolhost.dll 锚点 + 本地自检
├── lib/skill.js                # Trae 用户技能 SKILL.md 生成
└── README.md
```
