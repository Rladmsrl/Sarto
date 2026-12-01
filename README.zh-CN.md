<div align="center">

<img src="./docs/sarto-brand-kit/svg/sarto-symbol-color.svg" alt="Sarto — 边 Coding 边挂机的原生多 Agent ADE" width="112">

<h1>Sarto</h1>

**边 Coding 边挂机。生于 macOS 的原生多 Agent 智能体开发环境（ADE）。**

同时调度 Claude Code、Codex、Gemini CLI 等 46 个编程 Agent 并行交付代码；内置正式上线的 **像素街机（Pixel Arcade）** 挂机游戏，让日常编码与 Todo 推进实时驱动像素战场、5 槽芯片构筑与 Boss 闯关。

纯原生 SwiftUI + Metal · 刘海灵动岛 · 远程 Claude Code · 零 Electron · 零遥测端到端加密

[![ADE](https://img.shields.io/badge/ADE-Multi--Agent%20macOS-0F172A)](#双循环左边硬核交付右边轻松挂机)
[![Pixel Arcade](https://img.shields.io/badge/vibe%20coding-像素街机%20Pixel%20Arcade-D97706)](#像素街机边-coding-边挂机)
[![macOS 15+](https://img.shields.io/badge/macOS-15%2B%20Native-111111?logo=apple&logoColor=white)](#纯血-mac-质感prism灵动岛与液态额度)
[![iOS TestFlight](https://img.shields.io/badge/iOS-TestFlight%20公测-0A84FF?logo=apple&logoColor=white)](https://testflight.apple.com/join/U477bmyH)
[![Agents](https://img.shields.io/badge/agents-46-2F80ED)](#支持的-agent)
[![Telemetry](https://img.shields.io/badge/telemetry-none-2EA043)](./PRIVACY.zh-CN.md)
[![Version](https://img.shields.io/badge/version-0.3.7-7C5CFF)](https://sarto.1o.ink/releases/latest)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue)](./LICENSE)

[下载](https://sarto.1o.ink/releases/latest) · [iOS TestFlight](https://testflight.apple.com/join/U477bmyH) · [双循环理念](#双循环左边硬核交付右边轻松挂机) · [46 个 Agent](#主舞台严肃硬核的多-agent-ade) · [像素街机](#像素街机边-coding-边挂机) · [安全](./SECURITY.zh-CN.md) · [隐私](./PRIVACY.zh-CN.md) · [English](./README.md)

<br/>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/mac-workbench-dark.webp">
  <img src="./docs/screenshots/mac-workbench-light.webp" alt="macOS 上的 Sarto：按项目与 Worktree 组织的会话、带计划、Diff 与测试结果的 Claude Code 对话，以及展示额度、计划进度与像素街机的运行栏" width="100%">
</picture>

<sub>Sarto 真实界面 + 演示数据；Obsidian Dark / Daylight Crystal 随 GitHub 深浅色主题自动切换。</sub>

</div>

> [!NOTE]
> Sarto 处于早期快速开发阶段：当前版本 v0.3.7，支持 macOS 15+（Apple 芯片）、支持 macOS 与 Linux（`x64` / `arm64`，glibc 2.28+）的独立无头 daemon，以及现已开放 [TestFlight 公开测试](https://testflight.apple.com/join/U477bmyH) 的 **Sarto for iOS**（iOS 18+）。

## 双循环：左边硬核交付，右边轻松挂机

同时开着三四个 Agent 写代码时，工作节奏变成了「密集拆解需求、审 Diff、批权限」与「等模型思考、跑单测的两分钟空档」交替出现。**Sarto**（意大利语「裁缝」）是专为这两种状态量身缝合的 **智能体开发环境（ADE）**：

```mermaid
flowchart LR
    subgraph ADE["左侧主工作台 · 硬核工程交付"]
        W1["46 个编程 Agent<br/>Claude Code · Codex · Gemini · ACP"]
        W2["Git Worktree 隔离 · 统一 Diff<br/>Markdown、浏览器与移动端预览"]
        W3["MacBook 刘海灵动岛<br/>跨机实时审批与套餐额度"]
        W1 --> W2 --> W3
    end
    subgraph GAME["像素街机 · 正式上线"]
        G1["7 章像素战场与 Boss 挑战<br/>自定义形象 · Todo 能量打击"]
        G2["5 槽芯片构筑与挂机金库<br/>三选一空投 · 3 轮街机闯关"]
        G1 --> G2
    end
    ADE -. "可选脱敏工作事实驱动<br/>（绝不上传源码与 Prompt）" .-> GAME
```

## 主舞台：严肃硬核的多 Agent ADE

- **46 个编程 Agent，复用自有账号**：为 **Claude Code**、**Codex**、**OpenCode**、**Pi**、**DeepSeek Harness** 与 **Cline** 提供专门的 SDK、Server 与 RPC 原生驱动（OpenCode 与 Cline 可回退至 ACP），另通过 **ACP（Agent Client Protocol）** 接入 40 个 Agent，含深度适配的 **Google Antigravity**（上下文明细、逐请求遥测、子 Agent、插话与插件）、**Gemini CLI**、**Cursor**、**GitHub Copilot**、**Qwen Code** 与 **Kimi Code**。
- **自由并行与中途接力**：用 **Git Worktree** 隔离并行跑多个 Agent；两轮之间带上下文把会话交给另一个 Agent；一键导入各 CLI 历史会话；编辑已发消息即可连同文件改动一起回退，反悔还能恢复。
- **围绕对话的完整开发台**：双层悬浮输入框（`@` 引用文件/会话、`/` 命令、思考深度与 Codex `/fast` `/ultrafast` 速度档位、实时上下文与缓存浮窗）、每条回复费用与分模型明细、段落内联评论、统一项目配置信任卡片、离线交互式 Mermaid/SVG 图表查看器、按文件暂存提交与 AI 起草 PR、快速文件检索与防冲突文件编辑器（内置 Markdown HTML 实时预览）、可随时接管再交还的 PTY 终端（遇密码提示弹出安全密码输入面板），以及并排的 **内置浏览器、iOS 模拟器与 Android 模拟器/真机** 预览。
- **远程 Claude Code**：让 Claude Code 的模型回合跑在你账号下另一台已登录的 Mac 上，而项目文件、Shell 命令与权限全部留在眼前这台 Mac。
- **跨 Agent 记忆与 MCP Hub**：所有 Agent 共享全局与项目记忆（支持内联确认 Agent 提议的全局记忆）；MCP 密钥存入 macOS 钥匙串；集中管理 Claude Code、Codex 与 Antigravity 插件。

<p align="center">
  <img src="./docs/screenshots/mac-palettes.webp" alt="同一个 Sarto 工作台在四套 Prism 主题下：Obsidian Dark、Warm Charcoal、Daylight Crystal 与 Warm Alabaster" width="100%">
</p>

## 像素街机：边 Coding 边挂机

**现已正式上线**（可在 **设置 → 挂机游戏** 主动开启）：Sarto 将右侧运行栏、刘海灵动岛与独立的「远征」窗口打通，用真实交付驱动一套原生的像素挂机玩法：

- **自定义像素指挥官与多端战场**：通过浏览器捏出专属 16×22 模块化像素形象并分配唯一 `#xxxx` 编号，各编程 Agent 化身专属像素战机，在远征窗口、右侧运行栏与空闲灵动岛同步参战（全程遵循低电量与发热降帧纪律）。
- **7 章战役与 5 槽芯片构筑**：横跨 7 个章节（16 种敌人与 Boss），支持从左到右联动触发的 5 槽芯片构筑（蓝图复制、二次触发、闪卡/全息/多彩版本、三合一合成前战力预览、批量分解与 3 槽商店）、**挂机金库**累计收益一键收获、每日赏金、永久保留待选的中 Boss 三选一增益，以及 3 轮制的**街机模式**闯关。
- **Todo 联动演出与零数值外观解锁**：每完成一个 Todo 节点都会向上方战场发射能量光束打击并累计三选一**Todo 空投**；全部完成整套计划还能解锁不影响战力平衡的专属攻击特效皮肤与称号。
- **主动开启，绝不泄密**：每台 Mac 默认关闭，开启前先弹出完整告知页；仅上传脱敏工作事实（耗时、步骤计数、Token 桶与 Agent 类型，源代码、Prompt、文件名与仓库路径永不离开本机），本机保留可审计上传日志，关闭即清空未发队列。

<table>
<tr>
<td width="42%" valign="top" align="center">

<img src="./docs/screenshots/mac-arcade.gif" alt="右侧运行栏里的像素街机：指挥官清剿 Bug、Todo 能量打击落下，随后迎战 Boss Arcade Dragon 并释放 SHIP IT! 大招" width="100%"><br/>
<sub>运行栏实时战斗：击杀、Todo 能量打击与 Boss 大招</sub>

</td>
<td width="58%" valign="top" align="center">

<img src="./docs/screenshots/mac-arcade-build.webp" alt="Sarto 街机窗口：章节 Boss 进度、每日赏金、从左到右联动的芯片槽、带合成提示的备用芯片与芯片商店" width="100%"><br/>
<sub>街机窗口：芯片构筑、三合一合成、赏金与商店</sub>

</td>
</tr>
</table>

## 纯血 Mac 质感：Prism、灵动岛与液态额度

<table>
<tr>
<td width="68%" valign="top" align="center">

<img src="./docs/screenshots/mac-island.gif" alt="灵动岛从刘海展开为权限请求：拒绝、允许一次或始终允许，处理后自动收回" width="100%"><br/>
<sub>在刘海下直接批准命令，不打断手头的事</sub>

</td>
<td width="32%" valign="top" align="center">

<img src="./docs/screenshots/mac-menubar.webp" alt="菜单栏用量面板：今日花费、Claude Code、Codex 与 Antigravity 的液态额度柱、今日模型与近 30 天趋势" width="100%"><br/>
<sub>菜单栏液态额度</sub>

</td>
</tr>
</table>

<table>
<tr>
<td width="33%" valign="top">

**刘海凹肩灵动岛**<br/>
从 MacBook 刘海或指定显示器顶部自然生长，专注呈现需要你处理的事项：实时计划进度、用量面板与跨 Mac 权限/提问/计划审批，完整适配无刘海屏、全屏避让与减弱动态效果。

</td>
<td width="33%" valign="top">

**菜单栏液态额度面板**<br/>
液态额度柱、套餐圆环、实时会话横幅、模型排行与跨 Agent、跨 Mac 的 7/30/90 天用量图。关窗后后台常驻，`⌘Q` 双重确认防误退。

</td>
<td width="33%" valign="top">

**Metal 光学主题**<br/>
`Obsidian Dark`、`Warm Charcoal`、`Daylight Crystal`、`Warm Alabaster` 四套 Metal 主题，实时切换配套 Dock 图标，低电量与发热自动降帧，完整中英双语。

</td>
</tr>
</table>

- **零 Electron，零第三方 Swift 依赖**：纯 Swift 6、SwiftUI、AppKit 与 Metal 打造；支持 Ed25519 + Apple 代码签名增量热更新（仅更应用时不断 daemon 与会话）及设置页远程一键升级已配对 Mac 与独立 daemon，并提供无界面 `sarto` CLI。

## Sarto for iOS：把 Agent 装进口袋

用账号配对 iPhone 或 iPad，随时跟进每台 Mac 与 Linux 主机：实时查看带 Diff 与工具调用的对话、在会话列表里一键审批、按 Agent 查看额度圆环，还有桌面额度小组件与正在运行回合的实时活动（Live Activity），全程端到端加密。

<table>
<tr>
<td width="33%" align="center"><img src="./docs/screenshots/ios-chats.webp" alt="Sarto iOS 版：会话列表，待处理会话可直接允许、拒绝或查看，下方为置顶会话与项目" width="100%"><br/><sub>在列表里直接审批</sub></td>
<td width="33%" align="center"><img src="./docs/screenshots/ios-thread.webp" alt="Sarto iOS 版：Claude Code 对话，含 Agent 回复、改动文件、正在运行的构建与输入框" width="100%"><br/><sub>跟进并指挥对话</sub></td>
<td width="33%" align="center"><img src="./docs/screenshots/ios-quota.webp" alt="Sarto iOS 版：Claude Code、Codex、Antigravity 与 OpenCode 的额度圆环，今日花费、24 小时脉搏与已同步的 Mac" width="100%"><br/><sub>跨 Agent、跨 Mac 的额度</sub></td>
</tr>
</table>

<p align="center">
  <img src="./docs/screenshots/ios-widgets.webp" alt="Sarto iOS 版：灵动岛里正在运行的回合实时活动，下方为桌面额度小组件" width="62%"><br/>
  <sub>灵动岛实时活动与桌面额度小组件</sub>
</p>

## 隐私为本，跨 Mac、Linux 主机与 iOS 端到端加密

Sarto 驱动拥有 Shell 权限的 Agent，因此**从设计上保证你无需信任任何服务器**：

- **本地优先**：代码、对话与各 Agent 登录态只留在你自己的机器上；零遥测、零统计、账号可选。
- **端到端加密（`Noise_IK` + `AES-256-GCM`）**：一个侧栏串起账号下全部受信任的 Mac、无头 Linux 主机（支持 SSH 直连或 `sarto login` 设备码接入中继）以及 **Sarto for iOS**（支持 iPhone / iPad 与 iPhone Duo 折叠屏，现已开放 [TestFlight 公开测试](https://testflight.apple.com/join/U477bmyH)）；同局域网或 VPN 下优先建立点对点加密直连以降低延迟，跨网走填充密文中继，推送逐设备密封并在手机本地解密（电脑活跃时可自动暂停手机推送）。
- **协议与构建全程可验证**：应用与 daemon 采用 AGPL-3.0 开源，通信协议在 Apache-2.0 的 [`packages/sarto-wire`](./packages/sarto-wire/PROTOCOL.md) 完整公开，发布包由 [GitHub Actions](./.github/workflows/release-mac.yml) 构建并附 SLSA 溯源证明与 `SHA256SUMS.txt`。详见 [SECURITY.zh-CN.md](./SECURITY.zh-CN.md) 与 [PRIVACY.zh-CN.md](./PRIVACY.zh-CN.md)。

## 博采众长

| 来自                                                        | Sarto 取了什么                                  |
| ----------------------------------------------------------- | ----------------------------------------------- |
| [Kettu](https://github.com/KettuAI/Kettu)                   | daemon 与各进程架构，Sarto 去掉 Electron 并扩展 |
| [Cindy](https://github.com/makecindy/cindy)                 | 菜单栏用量面板与对话时间轴                      |
| [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) | Prism 视觉系统的调色板与动效                    |
| [Code Island](https://github.com/wxtsky/CodeIsland)         | 灵动岛的轮廓                                    |
| 46 个编程 Agent                                             | 各按最适合的方式驱动：SDK、Server 或 ACP        |

完整出处与许可见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

## 安装

- **Mac 应用**（macOS 15+、Apple 芯片，内置 daemon 与 Node.js）：前往 [`sarto.1o.ink/releases/latest`](https://sarto.1o.ink/releases/latest) 下载 `Sarto-<版本>-arm64.dmg`，拖入「应用程序」。
- **iOS / iPadOS 伴侣端**（iOS 18+，TestFlight 公开测试中）：点击加入 [TestFlight](https://testflight.apple.com/join/U477bmyH)，即可在 iPhone / iPad 上经端到端加密连接你的 Mac，实时查看会话与 Diff、随时审批权限、查看额度面板并接收端到端加密 APNs 锁屏推送。
- **独立无界面 daemon**（支持 macOS Apple 芯片与 Linux x64/arm64，glibc 2.28+，免 root，内置 Node.js）：
  ```sh
  curl -fsSL https://sarto.1o.ink/releases/latest/download/install.sh | sh
  ```
  安装至 `~/.local/share/sarto`、链接 `~/.local/bin/sarto` 并注册用户级服务（macOS 使用 launchd，Linux 使用 `systemd --user` + linger；传 `sh -s -- --channel beta` 安装 Beta 版，容器环境传 `sh -s -- --no-service` 跳过服务注册），随后运行 `sarto login`（或直接在 macOS 版 Sarto 中通过 SSH 添加该主机）。
- **从源码构建**（Xcode 16+、Node.js 22.13+、pnpm 10，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)）：
  ```sh
  pnpm install && pnpm build:daemon && open apps/apple/Sarto.xcodeproj
  ```

## 支持的 Agent

<details>
<summary><b>全部 46 个 Agent</b></summary>

|                                                                     |                                                                                     |                                                          |                                                                             |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------- |
| [Claude Code](https://github.com/anthropics/claude-code)            | [Codex](https://github.com/openai/codex)                                            | [OpenCode](https://opencode.ai)                          | [Pi](https://pi.dev)                                                        |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | [Cline](https://cline.bot/cli)                                                      | [Google Antigravity](https://antigravity.google)         | [Gemini CLI](https://github.com/google-gemini/gemini-cli)                   |
| [Cursor](https://cursor.com/docs/cli/acp)                           | [GitHub Copilot](https://github.com/github/copilot-cli)                             | [Qwen Code](https://github.com/QwenLM/qwen-code)         | [Kimi Code](https://github.com/MoonshotAI/kimi-code)                        |
| [Grok](https://x.ai/cli)                                            | [Amp](https://ampcode.com)                                                          | [goose](https://block.github.io/goose/)                  | [Kilo Code](https://kilo.ai)                                                |
| [Factory Droid](https://factory.ai/product/cli)                     | [OMP (Oh My Pi)](https://omp.sh)                                                    | [Hermes Agent](https://hermes-agent.nousresearch.com)    | [Devin](https://docs.devin.ai/cli)                                          |
| [Mistral Vibe](https://github.com/mistralai/mistral-vibe)           | [Junie](https://junie.jetbrains.com)                                                | [Auggie CLI](https://github.com/augmentcode/auggie)      | [VT Code](https://github.com/vinhnx/VTCode)                                 |
| [Qoder CLI](https://qoder.com)                                      | [Qoder CN](https://qoder.cn)                                                        | [Codebuddy Code](https://www.codebuddy.cn/cli/)          | [DeepAgents](https://docs.langchain.com/oss/javascript/deepagents/overview) |
| [DimCode](https://dimagent.cn/)                                     | [Dirac](https://dirac.run)                                                          | [GLM Agent](https://github.com/stefandevo/glm-acp-agent) | [Nova](https://www.compassap.ai/portfolio/nova.html)                        |
| [siGit Code](https://github.com/getsigit/sigit)                     | [Agoragentic](https://agoragentic.com)                                              | [Autohand Code](https://www.autohand.ai/cli/)            | [Muse Code](https://dev.meta.ai)                                            |
| [CodeWhale](https://codewhale.net)                                  | [Bob](https://bob.ibm.com)                                                          | [MiniMax Code](https://agent.minimax.io)                 | [Harn](https://harnlang.com)                                                |
| [Kimchi](https://kimchi.dev)                                        | [Cortex Code](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli) | [Corust Agent](https://corust.ai)                        | [crow-cli](https://github.com/crow-cli/crow-cli)                            |
| [Poolside](https://poolside.ai)                                     | [Stakpak](https://stakpak.dev)                                                      |                                                          |                                                                             |

</details>

## 搜索标签

`ade` · `agentic-development-environment` · `边 coding 边挂机` · `边写代码边挂机` · `编程挂机游戏` · `Vibe Coding` · `智能体开发环境` · `多 Agent 协同` · `原生 macOS` · `iOS TestFlight` · `SwiftUI` · `Metal` · `Claude Code 客户端` · `Codex` · `Gemini CLI` · `Cursor` · `OpenCode` · `Cline` · `Antigravity` · `ACP` · `MCP` · `Git Worktree` · `Mac 灵动岛` · `端到端加密`

## 反馈与许可证

欢迎用任何语言提交 [Issue](https://github.com/Rladmsrl/Sarto/issues/new/choose)；安全问题请按 [SECURITY.zh-CN.md](./SECURITY.zh-CN.md) 私密上报。采用 [AGPL-3.0](./LICENSE) 开源（[`packages/sarto-wire`](./packages/sarto-wire) 为 Apache-2.0；第三方声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）。Sarto 为独立项目，与 Anthropic、OpenAI、Google、Apple 及各 Agent 开发方均无关联。
