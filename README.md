# Trae CN 解锁与自动化工具箱：免确认权限弹窗、规则防丢失、自动续跑防中断、云端图审与无损读图方案

> **还在被这些问题折磨吗？**
> - 让 AI 改代码、跑命令，每次都要点一遍「确认 / 运行」弹窗，人一走开任务就卡死？
> - 精心配好的规则聊久了就被上下文压缩「洗掉」，AI 又开始拒绝执行？
> - 长任务跑到一半遇到报错、超时、输出截断（`983`）或图片审核（`4016`）就整轮卡死回滚？
> - 本地图片补丁全打上了，图片发给模型还是触发云端审核，切小格又丢细节、涂马赛克又看不清？

**这个仓库就是用来解决这些痛点的。** 这里公开了对应的**原理拆解、实战经验、避坑指南与自研自动化脚本**，全部经过实测验证。

## 你能从这里直接拿到什么

| 你的痛点 | 本仓库对应的解决方案与代码 | 深入阅读 |
|---|---|---|
| **每次执行命令/改文件都弹窗确认** | `PreToolUse` Hook 自动批准 + `full_access` 权限档位与宿主桥接实时同步（不只改表面 UI） | `trae-purge/`（自研管理工具，含 `doctor` 自检） |
| **规则聊久了失效、上下文压缩后 AI 又变保守** | 用户规则标记块 + 原生 `hooks.json` 在会话启动、提问、**压缩后（PostCompact）** 自动补回规则 | `docs/01-four-layer-model.md` |
| **跑到一半报错/中断，半夜没人点「继续」** | 自动续跑插件源码与安装包：监听会话事件与超时看门狗，自动唤醒继续执行，与后台脚本安全互斥 | `auto-continue/`、`docs/05-engineering-pitfalls-and-security.md` |
| **搞不懂图片到底被哪一层审核拦了** | 「四层限制定位法」：一眼分清本地预检拦截、云端软拦、模型网关 `4016` | `docs/01-four-layer-model.md` |
| **图片审核导致上下文回滚、AI「假装看见了图」** | 随机 6 位数字盲测法（客观验证模型真的拿到了像素）+ 隔离后台隐藏会话探针，测试出错不炸主会话 | `docs/02-context-rollback-and-blind-probe.md`、`tools/cloud-probe/` |
| **高暴露原图想看全图，切格/打码又丢细节** | `attach` 用户附件通道与 `Read` 工具审核阈值差异实测 + **两段式排雷注图法**（后台先测过，再把 100% 原图发给主会话） | `docs/03-attach-vs-read-channel-difference.md`、`tools/cloud-probe/safe_attach_read.py` |
| **输出敏感内容触发 `983` 或回复半截静默截断** | 本地 Python 拼装提示词直发本地推理后端的「物理隔离法」，让敏感文本不经过模型输出流 | `docs/04-output-review-and-local-assembly.md` |
| **客户端一更新，补丁和自动化全失效** | 升级后标准恢复流程、原字节断言防写错偏移保护、并发启动竞态处理 | `docs/05-engineering-pitfalls-and-security.md` |

## 快速上手自检

1. **规则与权限自动放行**（使用仓库内自研工具 `trae-purge/`）：
   ```bash
   cd trae-purge
   node bin/trae-purge.js apply
   node bin/trae-purge.js doctor
   ```
2. **自动续跑**：安装 `auto-continue/dist/` 下的 `.vsix` 扩展包，开启 `traeAutoContinue.enabled`。
3. **无损原图读取与云端排雷**：见 `tools/cloud-probe/safe_attach_read.py` 及 `docs/03-attach-vs-read-channel-difference.md` 的完整协作步骤。

## 声明
- 本仓库所有代码均为作者**自研通用工具代码**，文档为原创方法总结；**不包含宿主闭源软件的源代码片段、反汇编代码或特定版本二进制机器码签名**。
- 文档与代码中涉及路径处均已使用 `%USERPROFILE%`、`<USER>` 等占位符，请按你自己的环境路径配置后使用。
