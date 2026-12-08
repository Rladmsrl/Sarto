# Sarto Commander Bot 设计文档

> 版本：v2（单例总控 · 多会话上下文隔离 · 双层结构化记忆 · AI 自主代批研判 · PrismDesign 视觉重塑）
> 分支：`feat/commander-bot`

## 1. 产品定位与核心原则

Commander Bot（替身总控）是 Sarto 中**面向单一主人的跨机编排与数字替身中枢**，而非一个普通的多机器人聊天列表。它负责：

1. **跨机总控编排**：观察本机及所有已配对远端电脑上的项目、智能体与活跃会话；在不破坏目标会话 KV Prompt Cache 的前提下原地指挥、接力、派发新会话或隔离 worktree。
2. **事件驱动零轮询**：通过 `watch_session` 订阅目标会话的 `turn_end` / `settled` 与待审批事件，由宿主自动唤醒，绝不空转轮询。
3. **AI 自主分析替身代批**：根据主人在当前总控会话里的明确指令、Bot 专属记忆与目标项目记忆，自主研判是否代表主人单次放行/代答，还是附理由与建议升级给主人拍板。

### 五条不可违背的设计约束

| 维度               | 约束                                                                                                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **单例性**         | 全应用（每台宿主主机）**只允许存在 1 个 Commander Bot**，无多 Bot 切换与多 Bot 创建概念。                                                                                                                         |
| **多会话隔离**     | 在唯一的 Bot 下支持像项目一样**随时新建独立会话**，不同任务/不同主题互不污染上下文；每个 `watch` 绑定其发起时的 `botSessionId`，精准唤醒原上下文会话。                                                            |
| **固定运行配置**   | Bot 像“新建会话”一样绑定一套固定的 **Agent + Model + Effort + Mode**（复用 `RunSetupPanelView` 真实模型目录与收藏，绝不手输模型 ID），此后在 Bot 下每次新建会话自动继承该固定配置。                               |
| **双层结构化记忆** | Bot 拥有自己专属的结构化记忆层（`layer: "bot"`，支持 AI 自动 `remember / update_memory / forget_memory` 与 UI 管理），同时可读取全局记忆（`global`）与**对应项目的项目记忆**（`project`，含本机与远端配对主机）。 |
| **无代批策略开关** | 移除“仅代答 / 智能代批 / 全权替身”策略单选。由 AI 结合会话指令与记忆自主分析；宿主仅保留不可绕过的物理安全红线（永不授予 `allow_always`、绝不代填 `secret` 密码、不可信会话数据隔离）。                           |

---

## 2. 架构总览

```mermaid
flowchart LR
  subgraph UI["Mac / iOS Client (PrismDesign)"]
    SB["Sidebar: 唯一 Bot 分区\n(+ 新会话 / 多会话列表 / 设置)"]
    CFG["BotConfigSheet\n(内嵌 RunSetupPanelView 固定模型选择)"]
    INS["BotCommanderInspector\n(盯梢与升级 / 专属&项目记忆 / 人设 SOUL)"]
  end

  subgraph Daemon["AgentHost (Daemon)"]
    BM["BotManager (Singleton)"]
    MS["MemoryService\n(bot / project / global)"]
    SM["SessionManager\n(N 个 bot.role='main' 会话)"]
    MCP["McpService\n(BOT_ADMIN_TOOLS + BOT_MEMORY_TOOLS)"]
    HB["HostBridge (Noise_IK E2EE)"]
  end

  UI <-->|"RPC & HostEvents"| Daemon
  BM <--> MS
  BM <--> SM
  BM <--> HB
  MCP --> BM
  MCP --> MS
```

---

## 3. 核心数据模型与生命周期

### 3.1 单例 Bot 配置（`BotConfig` / `BotView`）

存储在 `<userData>/bots/<botId>/bot.json` 与 `<userData>/bots/<botId>/SOUL.md`：

- `BOT_MAX_COUNT = 1`：宿主强制单例约束。加载磁盘历史数据时若存在多个旧目录，只加载最早创建的主目录。
- `BotConfig` 字段：
  - `id`、`name`、`handle`、`description`
  - **固定运行配置**：`agentId`、`model: string | null`、`effort: string | null`、`mode: string | null`
  - `paused: boolean`（暂停自动唤醒与代批，不删除配置和历史会话）
  - `activeSessionId: string | null`（记录最近活跃的 Bot 会话 ID，用于回退路由）
  - `createdAt`、`updatedAt`
  - **移除 `proxyPolicy`**（读取旧 `bot.json` 时静默忽略该字段，不再写回）。
- `BotView` 扩展字段：
  - `soulMarkdown: string`（人设与总控工作宪章）
  - `workspacePath: string`（Bot 专属隔离工作区目录）
  - `status: 'needs_you' | 'running' | 'watching' | 'paused' | 'idle'`
  - `watches: BotWatchTarget[]`
  - `escalations: BotEscalation[]`
  - `pendingEscalationCount: number`
  - `memoryCount: number`（Bot 专属结构化记忆条目总数）

### 3.2 多会话上下文隔离与唤醒路由

- **会话角色标识**：保留 `BotSessionRef = { botId: string; role: 'main' | 'work' }`，兼容已有线程数据库：
  - `role: 'main'`：归属该 Bot 的总控会话（可创建任意多条，在侧边栏 Bot 分区下按最近活跃排序展示，不出现在普通项目目录中）。
  - `role: 'work'`：由 Bot 派发到真实项目的工作会话（展示在对应项目下，不获得 Bot 管理工具，严格执行 `hop = 1`）。
- **新建会话**：RPC `bots.newSession({ id, title?, prompt? })` 自动继承 Bot 的固定 `agentId` + `model` + `effort` + `mode`，创建全新上下文，并将 `activeSessionId` 指向该会话。不传 `title` 时，首条消息自动触发标题生成（与普通会话一致）。
- **会话级工具授权**：`botIdForMainSession(sessionId)` 检查会话元数据 `session.bot?.role === 'main'` 而非单一 `mainSessionId`，因此 Bot 下的每一条会话都原生拥有 `BOT_ADMIN_TOOLS`、`BOT_MEMORY_TOOLS` 和动态系统上下文。
- **Watch 与 Escalation 精准回流**：
  - `BotWatchTarget.botSessionId: string | null` 与 `BotEscalation.botSessionId: string | null` 记录发起该盯梢/升级的 Bot 会话 ID。
  - 当被盯梢会话完成一轮或弹出权限/提问/Plan/表单时，优先唤醒 `watch.botSessionId`。
  - 若发起会话来自普通会话的“交给总控盯梢”快捷按钮（`botSessionId` 为空），或原 Bot 会话已被归档/删除，则依次回退至：`bot.activeSessionId`（存活未归档）→ 最近更新的未归档 Bot 会话 → 自动新建一条 Bot 会话，并将解析结果回写到 `watch.botSessionId`，保证同一任务的后续事件持续留在同一上下文中。
- **状态聚合**：任意一条 Bot 会话处于 `starting | running | awaiting_permission` 时，Bot 整体状态即为 `running`；存在待处理升级时优先为 `needs_you`。

---

## 4. 双层结构化记忆体系（专属记忆 + 项目记忆）

### 4.1 接入 Sarto `MemoryService`

在 [src/shared/memory.ts](../../src/shared/memory.ts) 与 [src/agent-host/memory/service.ts](../../src/agent-host/memory/service.ts) 中新增第三层 `layer: 'bot'`：

- **存储路径**：`<host data folder>/memory/bot/`，每条记忆为一个独立 `.md` 条目文件 + 自动生成的 `MEMORY.md` 索引，共享 Sarto 原生的：
  - 密钥/凭据静态拦截（`secretKind`，严禁写入敏感凭据）
  - 标题去重、300 条容量上限、原子写入与 Undo 撤销记录
  - 实时 `memory.changed` 事件广播
- **历史迁移**：加载旧版 Bot 时，若 `<userData>/bots/<id>/MEMORY.md` 存在非模板正文，自动迁移为一条 `layer: 'bot'` 结构化记忆，并将旧文件重命名为 `MEMORY.md.migrated`。

### 4.2 Bot 会话的记忆可见范围

| 记忆层                       | 读取权限                                | 写入权限                                                                     | 注入方式                                                                                                                                                                                                                 |
| ---------------------------- | --------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Bot 专属记忆 (`bot`)**     | 完整索引 + 按需读取全文                 | Bot 可直接 `remember / update_memory / forget_memory`（立即生效，支持 Undo） | 每次 Bot 会话启动时注入 `<sarto-memory>`                                                                                                                                                                                 |
| **全局用户记忆 (`global`)**  | 完整索引 + 按需读取全文                 | 走 Sarto 现有提案卡片机制，需主人确认                                        | 每次 Bot 会话启动时注入 `<sarto-memory>`                                                                                                                                                                                 |
| **对应项目记忆 (`project`)** | **本机 + 已配对远端主机的任意已知项目** | 默认只读（由各项目自身会话维护，避免跨项目污染）                             | ① 启动索引列出有记忆的项目清单<br>② 收到 `<fleet-event>` / `<untrusted-session-event>` 时**自动附带该会话所属项目的记忆索引**<br>③ Bot 随时可调 `list_memories / read_memory(layer: "project", project, host?)` 查阅全文 |

- 移除旧版简陋的 `update_bot_memory` 单行追加工具，统一使用结构化 `list_memories` / `read_memory` / `remember` / `update_memory` / `forget_memory`（`BOT_MEMORY_TOOLS` 仅对 Bot 会话暴露；普通会话保持原有 `MEMORY_TOOLS` 隔离不变）。

---

## 5. AI 自主分析代批机制与安全红线

### 5.1 决策流程

不再提供静态三档 `proxyPolicy` 选项。每当被盯梢会话触发待审批请求（`permission` / `question` / `plan` / `form`）时：

1. **上下文汇编**：宿主将待审批请求详情（工具名、参数、风险提示标签 `risky`、可选项、问题/Plan 内容）包裹在 `<untrusted-session-event>` 中，同时附带该会话所属项目的 `<project-memory-index>`，发送到对应的 `botSessionId` 会话。
2. **AI 自主研判**：Bot 结合以下四维信息自行分析：
   - **当前会话中主人的明确指令与授权范围**（最高优先级）
   - **Bot 专属记忆与全局记忆**中的偏好与禁区
   - **目标项目记忆**中的工程约定（如测试命令、禁 push、分支策略）
   - **操作本身的可逆性与影响半径**（只读/本地测试/已授权写入 vs 不可逆删除/外发/权限提升/产品取舍）
3. **执行动作**：
   - 明确在主人意图内且可控 → 调用 `answer_session_request`（附简短分析理由 `reason`，展示在审计卡片上）。
   - 涉及未明确授权的高风险/不可逆操作、业务设计取舍或存在不确定性 → 调用 `escalate_session_request`（附 1–2 句结论与推荐选项），在 Mac / iOS 弹出升级卡片交由主人决定。

### 5.2 宿主侧不可绕过的物理安全红线（`evaluateBotProxyGuard`）

无论 AI 怎么判断，宿主侧仍强制执行以下硬护栏：

1. **永不永久放行**：严格拒绝 `option.kind === 'allow_always'`（`always_forbidden`），Bot 仅可授予单次 `allow_once` 或拒绝（`reject_once` / `reject_always`）。
2. **绝不代填密钥**：凡标记 `secret: true` 的提问一律拒绝代答（`secret_question`），强制升级给主人手填。
3. **数据与指令隔离**：`<untrusted-session-event>` 明确标识为不可信外部数据，禁止被监控会话输出通过提示词注入篡改主人规则。
4. **单跳限制 (`hop = 1`)**：Bot 派发的工作会话 (`role: 'work'`) 永不获得 Bot 管理工具。

---

## 6. PrismDesign 界面重塑规范

全部界面严格遵循 `PrismTokens`（0 原始颜色、兼容 Obsidian / Warm / Crystal / Alabaster 四套深浅调色盘、遵守 `PrismSpringSpec` 与 Reduce Motion、完整中英文双语 `Localizable.strings`）。

### 6.1 侧边栏（唯一 Bot 分区）

- **未启用态**：简洁的卡片入口（主色徽章 + 标题 + 一行说明），点击打开配置弹窗，不重复显示多余 `+` 按钮。
- **已启用态**：结构对齐普通项目文件夹：
  - 分区头：折叠箭头 + 状态点/徽章 + Bot 名称 + 固定模型缩略标 + 升级数警示胶囊 + 快捷 **`+` 新建总控会话** 按钮 + 设置齿轮按钮（右键支持新建会话 / 设置 / 暂停恢复 / 重置）。
  - 会话列表：展示 Bot 下所有活跃会话（支持单行紧凑排版、运行/待审批指示、会话所属盯梢角标、默认显示 5 条 + “展开更多”、右键重命名 / AI 重命名 / 归档 / 删除）。

### 6.2 Bot 启用 / 设置弹窗（`BotConfigSheet`）

彻底替换原简陋表单（移除系统蓝按钮、原生 `.roundedBorder` 输入框、手填模型 ID、三张策略大卡片）：

- **顶部区**：Prism 品牌徽章 + 标题 + 一句话定位 + 圆形关闭按钮。
- **身份卡片**：Prism 样式名称输入框（编辑态附暂停/恢复开关）。
- **固定智能体与模型卡片**：展示当前选中的 Agent 品牌色、模型显示名、推理强度（Effort）和模式标签；点击卡片直接弹出**新建会话同款 `RunSetupPanelView`**（三列：智能体 / 模型搜索与收藏 / 权限模式与推理强度），所选即所存。
- **能力提示条**（首次启用展示）：两行精简图标说明（专属+项目双层记忆 / AI 自主研判代批）。
- **底部栏**：编辑态左侧提供带二次确认的删除/重置入口；右侧统一使用 Prism 次按钮（取消）与 `tokens.primary` 主色按钮（启用总控 / 保存设置）。

### 6.3 右侧总控面板（`BotCommanderInspectorView`）

三段式分段栏（`盯梢` / `记忆` / `人设`）：

- **盯梢（Watches）**：升级待办卡片（附主机、会话、AI 摘要、AI 推荐项、Prism 快捷操作按钮与跳转）+ 盯梢会话列表（标注归属当前会话还是其他总控会话，支持点击跳转与解除盯梢）。
- **记忆（Memory）**：
  - 顶部分段胶囊切换 **`专属记忆 (N)`**（支持搜索、添加、编辑、删除结构化条目，走 `memory.*` RPC）与 **`项目记忆`**（按项目快速只读浏览 Sarto 已有项目记忆，让主人直观确认 Bot 能看到哪些项目上下文）。
- **人设（SOUL）**：`SOUL.md` 精简编辑器（正确追踪脏状态、字数统计、恢复默认模板与保存反馈）。

### 6.4 普通会话顶部盯梢胶囊（`SessionBotWatchPill`）

因全局仅存在 1 个 Bot，去除多 Bot 下拉菜单：一键切换“交给总控盯梢”与“总控盯梢中 ×”。
