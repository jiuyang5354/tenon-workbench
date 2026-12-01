<p align="left">
  <img src="public/brand/tenon-lockup-horizontal-light.svg" alt="TENON logo" height="54" />
</p>

# TENON（榫）

**本地优先的多模型编程助手协作台 —— 让 Gemini、Codex、Claude Code 像榫卯一样严密咬合，共同完成一次代码交付。**

[![CI](https://github.com/jiuyang5354/tenon-workbench/actions/workflows/ci.yml/badge.svg)](https://github.com/jiuyang5354/tenon-workbench/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Zero npm deps](https://img.shields.io/badge/npm%20deps-zero-brightgreen)
![Node](https://img.shields.io/badge/node-%3E%3D18-green)

> **Many models. One exact joint.** — 一次完整的交付：Gemini 只读规划接口契约 → 你在线拍板或打回重来 → Codex 在沙箱里动手实现 → 自动分级代码审查 → Gemini 把 diff 翻译成一句你能看懂的人话汇报。全程零第三方运行依赖、秒级冷启动，原生协同 **Gemini (`agy`)**、**Codex (`codex`)**、**Claude Code (`claude`)**、**Ollama / LM Studio** 及 **OpenAI / Anthropic / Gemini REST 流式 API**，所有凭据只留在你自己的机器上。

> 为什么叫“榫”？因为多模型协作最怕的就是“各说各话、接不上口”——TENON 要做的，就是让每个模型的产出严丝合缝地咬进下一个环节，不多一分，也不少一分。

---

## 这是给谁用的

- 想同时驾驭 **Gemini + Codex + Claude Code**，但不想在三个终端窗口之间来回切换的人
- 在意**本地隐私**：不想把代码或凭据交给任何第三方服务器中转的人
- 需要一个**强审批关卡**（人工拍板 + 自动代码审查）来约束 AI 自主施工范围的团队

## 界面一览

**对话流与协同工作台首页** — 一键切换自由对话、全链路协同开发与只读审查门禁：

![TENON 工作台主界面](docs/screenshots/workbench-home.png)

**多 Agent 节点画布** — 可视化编排「需求分析与规划 → 代码实现 → 代码审查 → 总结复述」DAG 流水线，每个节点独立切换模型与规则：

![TENON 多 Agent 节点画布](docs/screenshots/workflow-canvas.png)

## 核心特性

桌面欢迎页的榫卯模型使用随应用分发的 three.js r187（MIT，见 `public/vendor/three/`），可离线渲染。

* **零第三方 npm 依赖，秒级冷启动**：纯 Node.js 原生 HTTP + SSE 实时流式推送，开箱即用。
* **标准公开 CLI 参数调用与严格沙箱边界**：通过公开命令行参数调用本机已安装的 `agy --print --output-format stream-json` 与 `codex exec --json`，不读取客户端私有凭据文件，禁用无沙箱全权限模式（强制限定 `workspace-write` / `read-only`）；各上游工具的使用条款与额度计费请以对应服务商官方政策为准。
* **五种实战协同模式**：
  1. **全链路协同**：`01 Gemini 只读规划` → `02 人工拍板闸门（可在线修改指令或打回重来）` → `03 Codex 沙箱施工` → `04 Pre-CI 分级审查（最多 2 轮，高危文件自动升 xhigh）` → `05 Gemini 人话交付汇报`
  2. **独立规划**：仅用 Gemini 输出接口契约与验收清单
  3. **Codex 直派**：指定接口契约直接下发 Codex 施工，支持 Git Worktree 隔离与 `--resume` 会话续跑
  4. **审查门禁**：针对工作区 Git 变更运行两级审查（`BLOCKING` vs `SUGGESTION`），命中 auth / payment / permission / deploy 等路径自动升档 `xhigh`
  5. **文案顾问**：请 Gemini 4 Neon 去除界面文案与交互说明中的 AI 解释腔
* **附带独立 CLI 脚本、只读 MCP 协调服务与规则模板**：即使不开网页，也可以在终端或外部 IDE 中直接调用 `gemini-ask.mjs`、`codex-worker.mjs`、`codex-review.mjs`，或通过 `npm run mcp`（`scripts/tenon-mcp-stdio.mjs`）启动零依赖只读 `stdio` MCP 协调服务查询运行台账、定额交接包与仓库规则；内置 `templates/GEMINI.md` 与 `templates/CODEX.md`。
* **可校验 Git 候选树指纹、定额便携交接包（`tenon.handoff.v1`）与仓库规则预览**：
  * **不污染 `.git/index` 的候选树指纹与幂等本地交付（`lib/git-delivery.mjs`）**：通过临时 `GIT_INDEX_FILE` 快照锁定包含二进制与未追踪文件的 40 位 Git Tree OID（`candidateTreeOid` / `reviewedTreeOid`），审查后若磁盘发生未审改动自动 `409 tree_drift` 拦截；支持在托管分支 `tenon/<runId>` 上幂等单次 `Commit`、独立 `Push` 与防重复 `Draft PR`；
  * **16KB 定额便携交接包（`lib/handoff.mjs`）**：跨模型续聊与画布 `规划 → 施工` 连线传递严格遵守 UTF-8 字节上限（零截断乱码），分离「拍板契约与门禁事实」和「模型解释性摘要」，并显式记录被省略轮次引用；
  * **作用域仓库规则预览（`lib/repo-rules.mjs`）**：自动展示当前工作区生效的 `AGENTS.md` / `AGENTS.override.md` / `CLAUDE.md` / `GEMINI.md`（`realpath.native` 防符号链接越界 + 阻断 `$HOME` 攀爬），并支持为纯 HTTP REST 模型按需勾选 SHA-256 锁定注入。
* **Codex 桌面端聊天流式界面 + 三节点交互画布 + ThinkingOrbs + 连续曲率圆角体系**：以 Awwwards SOTD 7.37 标杆 **DeepBook** 为视觉基调，全站统一采用**连续曲率圆角（Squircle 阶梯：`10px / 18px / 24px / 999px`）** 与胶囊按键几何呼应，原生融合：
  * **全局自定义黑曜石模型选择器**：彻底替换原生操作系统 `<select>`，提供分组展示（`Gemini 4 Neon / Series / Orchestrator / 3.8 Flash`）、实时搜索、内联刷新与 Codex 自定义模型输入；
  * **3D Fibonacci `ThinkingOrbs` 活体点球状态引擎（`public/thinking-orbs.js`）**：根据真实阶段自动切换 `reasoning-twins`（规划思考）、`working-gyro`（沙箱施工）、`searching-lighthouse`（Pre-CI 扫描）、`waiting`（等待拍板）与 `compacting-fuse`（汇报汇总），零依赖纯 SVG 矢量渲染；
  * **Blender 风格全屏无限 Agent 集群画布（`public/node-canvas.js`，顶栏一键切至 `节点画布`）**：支持**空白区无限拖拽平移、鼠标指针中心滚轮缩放（`25%–200%`）、自由拖拽任意节点卡片（按住 `Shift` 吸附网格）、端口拖拽实时拉线连结（内置 DAG 防环检测与悬停断线）、Blender 风格右键上下文菜单与 `Shift+A` 快捷新建（含 `Shift+D` 复制、`M` 静音跳过、`L` 自动拓扑整理、空白画布与自定义模板持久化）、每个节点卡片内直接切换专属模型与推理深度、卡片内嵌树状思考工作流（`Chain of Thought #28391`）、画布底部集群任务指令栏以及运行后自动滑出的右侧「集群总汇报 / 当前节点详情」成果与追问抽屉**；内置 `5 节点集群`、`9 节点双集群二级合并`、`3 节点精简` 与 `空白自定义` 预设；
  * **左下角 21st.dev 5 模式声学遥测音波台（`Audio Visualizer #44800`）**：支持 `BAR`（频谱柱）/ `GRD`（LED 矩阵）/ `WAV`（双轨示波）/ `DOT`（能量珠串）/ `RAD`（环形频谱）一键切换、鼠标悬停声学波纹感应，并与真实引擎/集群状态实时联动；
  * **FLIP 分支思路卡组（`Branching Reasoning Deck`）**：Gemini 规划阶段动态扇形展开 3 条架构路线并评分，完成后丝滑收拢为采纳路线卡片，可随时点击展开切换备选思路；
  * **Ink-Orbit 动态三联 SVG 架构图 & Liquid Metal（`metal-fx` WebGL2 边环）& `ai-thinking-and-tool-calls` SVG 树状思考轨**：以及 `Chat Sidebar`、`Conversation`、`Rich Prompt Input`（`/` + `@`）、`Diff Viewer`（Unified/Split）、`Border Beam`、`Segmented Tabs` 与右下角可完全收起的 **Tweaks 调参台**（快捷键 `T`）。

---

## 协同架构

```mermaid
flowchart LR
    U["人类（提需求 / 中间拍板）"] --> G1["CH.01 Gemini (agy · 只读)<br/>需求拆解 / 接口契约 / 文案顾问"]
    G1 --> GATE{"人工拍板闸门<br/>可改任务书 / 打回重规划"}
    GATE -->|放行| C1["CH.02 Codex (codex exec)<br/>workspace-write 沙箱 / 可选 Worktree"]
    C1 --> R1["Pre-CI 审查门禁 (read-only)<br/>BLOCKING / SUGGESTION · ≤2轮"]
    R1 -->|高危自动升 xhigh| R1
    R1 -->|第1轮拦截| C1
    R1 -->|通过或人工确认| G2["Gemini 核实 Diff<br/>输出 10 秒看懂的人话汇报"]
    G2 --> U
```

---

## 快速启动

### 前置依赖
* Node.js `>= 18`（已验证 `v24.14.0`）
* 本机已安装并登录 [Antigravity CLI (`agy`)](https://antigravity.google/) 与 OpenAI `codex` CLI
* Git（用于查看实时 Diff、风险路径检测与可选 Worktree 隔离）

### 启动可视化工作台
* **Windows 安装版（推荐）**：直接运行 [Releases](https://github.com/jiuyang5354/tenon-workbench/releases) 中的 `TENON-Setup-1.0.14.exe` 安装到本机（含桌面/开始菜单图标、双阶段 SHA-256 校验与设置内一键检测更新）；或运行 `npm run build:win` 本地重新打包。
* **Windows 免安装脚本**：双击 `启动工作台.bat` 或运行 `.\start.ps1`
* **命令行启动（零依赖 Web 模式）**：
  ```bash
  node server.mjs
  # 浏览器访问 http://127.0.0.1:4177
  ```

### 运行内置测试
```bash
node --test tests/orchestrator.test.mjs
```

---

## 独立 CLI 脚本用法

```bash
# 1. Gemini 只读独立规划
node scripts/gemini-ask.mjs --dir "D:\your-project" --model gemini-4-neon-high --mode plan "设计订单幂等重试模块"

# 2. Gemini 界面文案与交互润色
node scripts/gemini-ask.mjs --model gemini-4-neon-high --copy "选中对话里的一段话，点侧边问就能在这顺便问一句"

# 3. Codex 安全沙箱施工（支持 --worktree 隔离与 --resume 续跑）
node scripts/codex-worker.mjs --dir "D:\your-project" --effort high "按接口契约实现模块并补全单元测试"

# 4. Pre-CI 代码审查门禁（退出码 0=通过 / 2=检出 BLOCKING 拦截 / 1=执行异常）
node scripts/codex-review.mjs --dir "D:\your-project"

# 5. 只读 stdio MCP 协调服务（供外部 IDE / Agent 查询台账、16KB 交接包与仓库规则）
npm run mcp

# 6. 发版与打包完备性自检（校验零第三方运行依赖、打包覆盖率与全量语法）
npm run check:release
```

---

## 目录结构

```text
├── server.mjs               # Node HTTP + SSE 服务入口
├── start.ps1 / 启动工作台.bat # Windows 一键启动器
├── lib/
│   ├── atomic-fs.mjs        # 统一 Windows 严格原子落盘（fsync + 重命名重试，禁用非原子覆盖）
│   ├── cli-detect.mjs       # 本机 agy / codex / claude / git 探测与 config.toml 只读解析
│   ├── runners.mjs          # agy stream-json & codex exec --json 子进程流式执行器
│   ├── orchestrator.mjs     # 五模式调度状态机、并发限流与工作区写互斥锁、人工拍板溯源
│   ├── git-delivery.mjs     # 隔离 GIT_INDEX_FILE 候选树指纹、409 漂移拦截、幂等交付与快照恢复工作树
│   ├── handoff.mjs          # 16KB UTF-8 定额便携交接包 (tenon.handoff.v1) 与省略引用声明
│   ├── repo-rules.mjs       # realpath.native 沙箱仓库规则预览与 HTTP REST 按需注入
│   ├── workflows.mjs        # 多节点集群 DAG 拓扑校验、执行前预检与草稿/工作流乐观锁
│   ├── workspace.mjs        # Git 探测、托管分支 Worktree 隔离与高危路径自动升档判断
│   └── store.mjs            # 本地台账持久化 (data/runs.json)、SSE Last-Event-ID 序号重放与广播
├── scripts/                 # 独立 CLI 封装脚本与 tenon-mcp-stdio.mjs 只读 MCP 协调服务
├── templates/               # 可直接复用的 GEMINI.md 与 CODEX.md 双模型规则模板
├── public/                  # DeepBook 精密工程风前端与 Tweaks 实时调参台
└── tests/                   # 零依赖 node:test 单元与接口集成测试
```

---

## 安全与隐私说明

完整威胁模型与外联域名白名单请参阅 [SECURITY.md](SECURITY.md)，贡献规范请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)，版本演进记录请参阅 [CHANGELOG.md](CHANGELOG.md)，开源许可协议请参阅 [LICENSE](LICENSE)（MIT）。

* **本地回环 + 会话令牌双重隔离**：服务仅绑定 `127.0.0.1`，全量校验 `Host` 回环白名单、`Sec-Fetch-Site`、`Origin` 以及每进程随机生成的 256-bit 会话令牌（`HttpOnly; SameSite=Strict` Cookie + `X-Tenon-Token`），阻断跨站请求与 DNS Rebinding。
* **凭据加密落盘与环境变量引用**：外部 API Key 在桌面端通过系统级 `safeStorage`（Windows DPAPI / macOS Keychain）加密存储，Web 模式采用本机独立密钥 `AES-256-GCM` 加密，支持 `env:OPENAI_API_KEY` 动态环境变量引用与一键清空密钥；设置页可随时关闭本机 CLI 与端口（`11434` / `1234`）自动探测。
* **本地台账不外传**：所有任务历史仅保存在本地 `data/runs.json`（已在 `.gitignore` 忽略），不设任何后台遥测上报。
* **只读非敏感 CLI 配置探测**：`lib/cli-detect.mjs` 仅读取 `config.toml` 中的默认模型与推理深度字段，**绝不读取或暴露 `auth.json`、API Key 或任何账号令牌**。
* **沙箱边界、门禁默认拒绝与更新包哈希校验**：`codex-worker` 强制限定沙箱为 `workspace-write` 或 `read-only`，Pre-CI 审查异常时默认拒绝（Fail-Closed）并带 `gateId` 版本锁转交人工拍板；应用内更新下载与启动前执行双阶段 `SHA-256` 完整性校验。
