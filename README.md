<div align="center">

<img src="./docs/sarto-brand-kit/svg/sarto-symbol-color.svg" alt="Sarto — Code While You Idle in a Native Multi-Agent ADE" width="112">

<h1>Sarto</h1>

**Code while you idle. The native multi-agent ADE for macOS.**

Direct Claude Code, Codex, Gemini CLI and 43 more coding agents in parallel — with a built-in **Pixel Arcade** idle game that turns real coding turns and Todo milestones into live pixel battles, 5-slot chip combos and boss runs while you wait.

Pure SwiftUI & Metal · Notch Dynamic Island · Remote Claude Code · Zero Electron · Zero Telemetry & E2EE

[![ADE](https://img.shields.io/badge/ADE-Multi--Agent%20macOS-0F172A)](#the-dual-loop-ship-code-level-up)
[![Pixel Arcade](https://img.shields.io/badge/vibe%20coding-Pixel%20Arcade-D97706)](#pixel-arcade-grind-while-you-code)
[![macOS 15+](https://img.shields.io/badge/macOS-15%2B%20Native-111111?logo=apple&logoColor=white)](#pure-mac-craft-prism-notch-and-quotas)
[![iOS TestFlight](https://img.shields.io/badge/iOS-TestFlight%20Beta-0A84FF?logo=apple&logoColor=white)](https://testflight.apple.com/join/U477bmyH)
[![Agents](https://img.shields.io/badge/agents-46-2F80ED)](#supported-agents)
[![Telemetry](https://img.shields.io/badge/telemetry-none-2EA043)](./PRIVACY.md)
[![Version](https://img.shields.io/badge/version-0.3.6-7C5CFF)](https://sarto.1o.ink/releases/latest)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue)](./LICENSE)

[Download](https://sarto.1o.ink/releases/latest) · [iOS TestFlight](https://testflight.apple.com/join/U477bmyH) · [How It Works](#the-dual-loop-ship-code-level-up) · [46 Agents](#main-stage-a-serious-multi-agent-ade) · [Pixel Arcade](#pixel-arcade-grind-while-you-code) · [Security](./SECURITY.md) · [Privacy](./PRIVACY.md) · [简体中文](./README.zh-CN.md)

<br/>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/mac-workbench-dark.webp">
  <img src="./docs/screenshots/mac-workbench-light.webp" alt="Sarto on macOS: sessions across projects and worktrees, a Claude Code thread with its plan, diffs and test run, and the running rail with quotas, plan progress and the Pixel Arcade" width="100%">
</picture>

<sub>Real Sarto screens with demo data. Obsidian Dark or Daylight Crystal follows your GitHub theme.</sub>

</div>

> [!NOTE]
> Sarto is in early, active development: v0.3.6 for macOS 15+ (Apple silicon), a standalone headless daemon for macOS & Linux (`x64` / `arm64`, glibc 2.28+), and **Sarto for iOS** (iOS 18+, now open in [public TestFlight beta](https://testflight.apple.com/join/U477bmyH)).

## The dual loop: ship code, level up

Running three or four coding agents at once creates a new rhythm: bursts of architecture, diff review and approvals separated by two-minute waits while models think and run tests. **Sarto** is an **Agentic Development Environment (ADE)** tailored (_sarto_ in Italian) for both halves of that loop:

```mermaid
flowchart LR
    subgraph ADE["Main Workbench · Serious Shipping"]
        W1["46 Coding Agents<br/>Claude Code · Codex · Gemini · ACP"]
        W2["Git Worktrees · Unified Diffs<br/>Markdown, Browser & Mobile Previews"]
        W3["Notch Dynamic Island<br/>Cross-Mac Approvals & Plan Quotas"]
        W1 --> W2 --> W3
    end
    subgraph GAME["Pixel Arcade · Live"]
        G1["7-Chapter Pixel Battlefield & Bosses<br/>Custom Avatar · Todo Orbital Strikes"]
        G2["5-Slot Chip Combos & Idle Vault<br/>3-Pick-1 Airdrops · Arcade Runs"]
        G1 --> G2
    end
    ADE -. "Opt-in sanitized work facts<br/>(zero code or prompts sent)" .-> GAME
```

## Main stage: a serious multi-agent ADE

- **46 coding agents, your own accounts**: dedicated SDK, server and RPC drivers for **Claude Code**, **Codex**, **OpenCode**, **Pi**, **DeepSeek Harness** and **Cline** (OpenCode and Cline fall back to ACP), plus 40 **Agent Client Protocol (ACP)** agents including **Google Antigravity** (with full context telemetry, subagents, steering and plugins), **Gemini CLI**, **Cursor**, **GitHub Copilot**, **Qwen Code** and **Kimi Code**.
- **Switch or parallelize at will**: isolate parallel agent runs in **Git worktrees**, hand a session to another agent mid-conversation with optional summary, import history from your existing CLIs, or rewind a message and its file edits together.
- **Full workbench around the thread**: two-tier floating composer (`@` files/sessions, `/` commands, model-accurate effort & Codex `/fast`/`/ultrafast` speed picker, live context & prompt-cache popovers), per-reply cost & model breakdown, inline passage comments, unified folder-settings trust card, offline interactive Mermaid/SVG diagram inspector, per-file Git staging and PR drafting, fast file search and a conflict-safe editor with live Markdown HTML preview, take-over PTY terminals with a secure password input modal, and side-by-side **web browser, iOS simulator and Android emulator** previews.
- **Remote Claude Code**: run Claude Code's model turn on another signed-in Mac of your account while project files, shell commands and permissions stay on the Mac in front of you.
- **Shared memory & MCP Hub**: one global and per-project memory across all agents (with inline approval for proposed global entries), OAuth-ready MCP Hub stored in macOS Keychain, and plugin management for Claude Code, Codex and Antigravity.

<p align="center">
  <img src="./docs/screenshots/mac-palettes.webp" alt="The same Sarto workbench in the four Prism palettes: Obsidian Dark, Warm Charcoal, Daylight Crystal and Warm Alabaster" width="100%">
</p>

## Pixel Arcade: grind while you code

Now live (opt-in from **Settings → Idle Game**), Sarto pairs your running-sessions rail, Dynamic Island, and companion **Expedition** window with a live pixel-art idle RPG fueled by real shipping:

- **Custom pixel commander & multi-surface arena**: design a 16×22 modular pixel avatar with a unique `#xxxx` BattleTag and watch your agents fight as custom pixel sprites across the Expedition window, right running rail, and collapsed Dynamic Island (with thermal- and battery-aware frame pacing).
- **7-chapter campaign & 5-slot chip combos**: push through 7 chapters (16 enemies and bosses) with left-to-right 5-slot chip synergies (Blueprint clone, Retrigger, Foil/Holo/Poly editions, 3-to-1 synthesis with pre-merge power preview, batch salvage, and 3-slot chip shop), an **Idle Vault** that pays out accumulated progress, daily bounties, non-expiring midboss perk picks, and 3-round **Arcade Runs**.
- **Todo-powered strikes & zero-stat cosmetics**: every completed Todo plan step fires an energy conduit orbital strike into the battlefield and builds toward 3-pick-1 **Todo Airdrops**; completing full plans unlocks cosmetic Attack VFX skins and titles without skewing combat balance.
- **Opt-in and strictly private**: off by default per Mac, gated by an explicit consent sheet before anything is sent, transmitting only minimal sanitized work facts (timing, step counts, bucketed token counts and harness type — never source code, prompts, file names or repo paths), with a local upload log you can inspect and instant deletion of unsent facts when turned off.

<table>
<tr>
<td width="42%" valign="top" align="center">

<img src="./docs/screenshots/mac-arcade.gif" alt="Pixel Arcade in the running rail: the commander clears bugs, a Todo strike lands, then the Arcade Dragon boss fight with a SHIP IT! ultimate" width="100%"><br/>
<sub>Live battle in the running rail: kills, a Todo strike and a boss ultimate</sub>

</td>
<td width="58%" valign="top" align="center">

<img src="./docs/screenshots/mac-arcade-build.webp" alt="The Sarto Arcade window: chapter boss progress, daily bounties, the left-to-right chip rail, bench chips with merge hints and the chip shop" width="100%"><br/>
<sub>The Arcade window: chip rail, 3-to-1 merges, bounties and shop</sub>

</td>
</tr>
</table>

## Pure Mac craft: Prism, notch and quotas

<table>
<tr>
<td width="68%" valign="top" align="center">

<img src="./docs/screenshots/mac-island.gif" alt="The Dynamic Island grows from the notch into a permission request: Deny, Allow once or Always allow, then folds back" width="100%"><br/>
<sub>Approve a command from the notch, without leaving what you are doing</sub>

</td>
<td width="32%" valign="top" align="center">

<img src="./docs/screenshots/mac-menubar.webp" alt="The menu bar usage panel: today's spend, liquid quota tubes for Claude Code, Codex and Antigravity, today's models and the 30-day trend" width="100%"><br/>
<sub>Liquid quotas in the menu bar</sub>

</td>
</tr>
</table>

<table>
<tr>
<td width="33%" valign="top">

**Notch Dynamic Island**<br/>
Concave-shoulder island under the MacBook notch or on chosen displays. Focuses on what needs your attention: live plan progress, usage tab, and cross-Mac permission, question and plan approvals, while honoring Reduce Motion, fullscreen Spaces and display changes.

</td>
<td width="33%" valign="top">

**Menu bar liquid quotas**<br/>
Liquid quota tubes, plan rings, live session banner, model rankings and 7/30/90-day spend & token charts across your agents and Macs. Keeps agents alive when windows close; `⌘Q` confirms twice.

</td>
<td width="33%" valign="top">

**Metal Prism palettes**<br/>
`Obsidian Dark`, `Warm Charcoal`, `Daylight Crystal` and `Warm Alabaster` rendered with Metal, each switching a matching Dock icon at runtime, with thermal- and battery-aware frame pacing. Fully bilingual (EN / 简体中文).

</td>
</tr>
</table>

- **Zero Electron, zero third-party Swift packages**: pure Swift 6, SwiftUI, AppKit and Metal, with Ed25519 + Apple code-signed delta updates (keeping the daemon and running sessions alive on app-only updates), one-click remote updates for paired Macs and standalone daemons, and a headless `sarto` CLI daemon.

## Sarto for iOS: your agents in your pocket

Pair an iPhone or iPad through your account to follow every Mac and Linux host on the go: live threads with diffs and tool calls, one-tap approvals right from the session list, quota rings per agent, a Home Screen quota widget and a Live Activity for the turn that is running, all end-to-end encrypted.

<table>
<tr>
<td width="33%" align="center"><img src="./docs/screenshots/ios-chats.webp" alt="Sarto for iOS: the Chats list with sessions that need you, an inline Allow, Deny and View, pinned sessions and projects" width="100%"><br/><sub>Approve from the list</sub></td>
<td width="33%" align="center"><img src="./docs/screenshots/ios-thread.webp" alt="Sarto for iOS: a Claude Code thread with the agent's answer, a changed file, a running build and the composer" width="100%"><br/><sub>Follow and steer a thread</sub></td>
<td width="33%" align="center"><img src="./docs/screenshots/ios-quota.webp" alt="Sarto for iOS: quota rings for Claude Code, Codex, Antigravity and OpenCode, today's spend, the 24-hour pulse and synced Macs" width="100%"><br/><sub>Quotas across agents and Macs</sub></td>
</tr>
</table>

<p align="center">
  <img src="./docs/screenshots/ios-widgets.webp" alt="Sarto for iOS: the running turn as a Live Activity in the Dynamic Island above the Home Screen quota widget" width="62%"><br/>
  <sub>The running turn as a Live Activity, above the Home Screen quota widget</sub>
</p>

## Private by design, across Macs, Linux hosts and iOS

Sarto runs agents with shell access, so **you never have to trust a server with your work**:

- **Local-first**: source code, threads and agent sign-ins stay on your own machines. Zero telemetry, zero analytics, optional account.
- **End-to-end encrypted (`Noise_IK` + `AES-256-GCM`)**: one sidebar connects all trusted Macs, headless Linux hosts (over SSH or relay, `sarto login` device code) and **Sarto for iOS** (iPhone & iPad, iPhone Duo foldable-ready, available now via [TestFlight public beta](https://testflight.apple.com/join/U477bmyH)) — automatically preferring encrypted **LAN / VPN direct connections** for lower latency and falling back to padded ciphertext relays, with sealed push notifications (decrypted on-device by the notification extension, auto-paused while your Mac is active).
- **Verifiable to the wire**: AGPL-3.0 app and daemon, Apache-2.0 wire spec in [`packages/sarto-wire`](./packages/sarto-wire/PROTOCOL.md), and public [GitHub Actions](./.github/workflows/release-mac.yml) builds with SLSA provenance and `SHA256SUMS.txt`. See [SECURITY.md](./SECURITY.md) and [PRIVACY.md](./PRIVACY.md).

## Tailored from the best

| From                                                        | What Sarto took                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| [Kettu](https://github.com/KettuAI/Kettu)                   | The daemon and its hosts, which Sarto runs without Electron and extends  |
| [Cindy](https://github.com/makecindy/cindy)                 | The menu bar usage panel and the conversation timeline rail              |
| [Obsidian Prism](https://github.com/RMvdesi/obsidian-prism) | The palettes and the motion of the Prism visual system                   |
| [Code Island](https://github.com/wxtsky/CodeIsland)         | The Dynamic Island's silhouette                                          |
| 46 coding agents                                            | Each one driven in the way it works best, through its SDK, server or ACP |

Full notices live in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## Install

- **Mac app** (macOS 15+, Apple silicon, bundles daemon & Node.js): download `Sarto-<version>-arm64.dmg` from [`sarto.1o.ink/releases/latest`](https://sarto.1o.ink/releases/latest) and drag to Applications.
- **iOS / iPadOS companion app** (iOS 18+, public TestFlight beta): join via [TestFlight](https://testflight.apple.com/join/U477bmyH) to monitor live agent threads, review diffs, approve tool permissions, track quota rings and receive E2EE push notifications from your paired Macs.
- **Standalone headless daemon** (macOS Apple silicon & Linux x64/arm64, glibc 2.28+, zero root, bundles Node.js):
  ```sh
  curl -fsSL https://sarto.1o.ink/releases/latest/download/install.sh | sh
  ```
  Installs to `~/.local/share/sarto`, links `~/.local/bin/sarto` and sets up a user service (launchd on macOS, `systemd --user` with linger on Linux; pass `sh -s -- --channel beta` for beta or `sh -s -- --no-service` in containers), then run `sarto login` (or add the host over SSH from Sarto on macOS).
- **From source** (Xcode 16+, Node.js 22.13+, pnpm 10 — see [CONTRIBUTING.md](./CONTRIBUTING.md)):
  ```sh
  pnpm install && pnpm build:daemon && open apps/apple/Sarto.xcodeproj
  ```

## Supported agents

<details>
<summary><b>All 46 agents</b></summary>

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

## Topics

`ade` · `agentic-development-environment` · `vibe-coding` · `idle-game` · `gamified-coding` · `code-and-chill` · `multi-agent` · `coding-agents` · `macos` · `ios` · `testflight` · `swiftui` · `metal` · `claude-code` · `codex` · `gemini-cli` · `cursor` · `opencode` · `cline` · `antigravity` · `acp` · `mcp` · `git-worktree` · `dynamic-island` · `end-to-end-encryption`

## Feedback & License

Open an [issue](https://github.com/Rladmsrl/Sarto/issues/new/choose) in any language; report security vulnerabilities privately per [SECURITY.md](./SECURITY.md). Licensed under [AGPL-3.0](./LICENSE) ([`packages/sarto-wire`](./packages/sarto-wire) is Apache-2.0; third-party notices in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)). Independent project, not affiliated with Anthropic, OpenAI, Google, Apple or any agent vendor.
