# 安全策略与威胁边界（Security Policy）

TENON（榫）是一个在本机运行、协同多个 AI 编码 agent 的工具。因为它有能力读取、修改你的代码并调用外部模型 API，我们把安全边界写清楚，方便你判断是否适合你的使用场景，也方便安全研究者审查。

## 威胁模型

TENON 假设以下前提：

- **本机是可信的，网络是不可信的。** 服务仅允许绑定本机回环地址（`127.0.0.1` / `::1` / `localhost`），独立启动会拒绝任何非回环 `HOST` 配置，不设计为直接暴露在公网或不受信任的局域网上。
- **浏览器里跑的其他网页是潜在攻击者。** 任何跨站请求、恶意网页或 DNS Rebinding 都不应能驱动 TENON 读取数据或执行操作。
- **被调用的 agent（Codex / Claude Code 等）本身可能被提示注入误导。** 因此施工阶段强制限定沙箱范围，不给无沙箱全权限模式。
- **我们不假设用户会仔细阅读每一条审查意见。** 高危操作路径（`auth` / `payment` / `permission` / `deploy` 等）自动升级为 `xhigh` 审查级别，Pre-CI 审查异常时按 Fail-Closed 默认拦截，且交付前强制核对候选树指纹。

TENON **不**假设：

- 本机已经被攻陷（如果攻击者已拿到当前用户的本机执行权限，TENON 的应用层边界无法提供额外保护）
- 被调用的第三方模型 API 本身是可信且无害的（请参阅各上游服务商自己的安全与数据使用政策）

## 已实现的安全措施

### 网络层
- 独立与桌面端 HTTP 服务仅允许监听本机回环地址（`127.0.0.1` / `::1` / `localhost`），启动入口拒绝非回环 `HOST` 配置，且校验连接来源 Socket 为回环地址。
- 全量校验请求的 `Host` 回环白名单、`Origin`、`Sec-Fetch-Site`（覆盖全部 `/api/*` 方法，含 `GET` 与 SSE），阻断跨站请求伪造（CSRF）和 DNS Rebinding 攻击。
- 每进程随机生成 256-bit 会话令牌，仅向回环连接发放，通过端口隔离 `HttpOnly; SameSite=Strict` Cookie 与 `X-Tenon-Token` 请求头完成时间常量比对（`crypto.timingSafeEqual`）。
- 首页注入严格 `Content-Security-Policy`（`script-src 'self'`、`frame-ancestors 'none'`、`object-src 'none'`），且 HTML 实时预览运行在无 `allow-same-origin` 的隔离 `sandbox="allow-scripts"` iframe 中。

### 凭据与数据
- 外部 API Key：Electron 桌面端优先使用系统级 `safeStorage`（Windows DPAPI / macOS Keychain）加密存储；纯 Node Web 模式使用单一路径原子发布（`fsync` + 硬链接）的本机主密钥（`~/.tenon/master.key`，权限 `0600`）进行 `AES-256-GCM` 认证加密，自动迁移历史明文配置并在密钥无法持久化时 Fail-Closed 终止。
- 支持 `env:OPENAI_API_KEY` 或 `$OPENAI_API_KEY` 形式的运行时环境变量引用，避免密钥落地到配置文件；设置页提供「清除全部已存密钥」与「关闭本机 CLI / 端口自动探测」开关。
- 所有携带凭据的 HTTP 连接测试与模型调用均阻断跨源重定向，防止 `Authorization` / `x-api-key` / `x-goog-api-key` 随 3xx 跳转泄漏至其他源。
- 本机 CLI 配置探测（`lib/cli-detect.mjs`）**只读取** `config.toml` 中的默认模型与推理深度字段，**绝不读取或暴露** `auth.json`、API Key 或任何账号令牌。
- 所有任务历史仅保存在本地 `data/runs.json`（已加入 `.gitignore`），不上报任何遥测数据。

### 执行边界与交付完整性
- Codex 子进程强制限定沙箱模式为 `workspace-write` 或 `read-only`，禁用 `--dangerously-bypass-approvals-and-sandbox`，且默认关闭沙箱联网。
- Pre-CI 审查门禁采用 **Fail-Closed** 契约：缺失结构化结论、前后矛盾或截断时自动判定为 `[UNVERIFIED]` 拦截；审查在独立只读不可变快照目录（`tree/` + 同级 `review.patch`）中执行，避免实时目录漂移。
- 人工审批闸门绑定唯一 `gateId` 与递增 `revision`（并绑定审查快照树 OID），拒绝缺字段或跨窗口过期重放请求（HTTP `409`）。
- Git 交付严格校验候选树指纹：审查后如磁盘发生未审改动触发 `409 tree_drift` 拦截，人工强制放行需绑定用户所见的精确 `confirmedTreeOid`；提交直接由已核验树通过 `git commit-tree` + CAS `update-ref` 生成，推送直连核验后的单一 `pushUrl` 并推送确切提交 SHA，Draft PR 创建/复用均经 `--repo` 与 `gh pr view` 回读校验。
- 仓库规则文件读取（`lib/repo-rules.mjs`）使用 `realpath.native` 防止符号链接越界并阻断 `$HOME` 攀爬；HTTP API 规则注入强制校验 SHA-256 内容快照与工作区绑定。

### 更新与分发
- 安装包下载严格限制在 `https://github.com/jiuyang5354/tenon-workbench/releases/` 及 GitHub 官方资产 CDN 域名。
- 下载与启动均强制要求官方 Release 可信摘要（`asset.digest` 或 `SHA256SUMS`），串行原子发布并在 `launchInstaller()` 执行前二次重算磁盘文件 `SHA-256`。

## 外联域名白名单

工作台自身除用户主动触发的操作外不收集任何遥测。可能建立的外部网络连接如下，方便按需配置防火墙规则：

| 域名 / 地址 | 用途 | 是否必需 |
| :--- | :--- | :--- |
| `api.github.com` / `github.com` / `*.githubusercontent.com` | 版本更新检测、官方 `SHA256SUMS` 获取与安装包下载 | 可选（可在设置中关闭自动检测） |
| `fonts.googleapis.com` / `fonts.gstatic.com` | 前端排版字体加载（离线时自动降级本地字体） | 可选 |
| 用户配置的模型 API 端点（如 `api.openai.com`、`api.anthropic.com`、`generativelanguage.googleapis.com`、`api.deepseek.com`、`openrouter.ai` 等） | 外部 REST API 模型推理与连通性测试 | 可选（仅在显式配置并调用对应接入时） |
| `127.0.0.1:11434` / `127.0.0.1:1234` | 本机 Ollama / LM Studio 服务自动发现 | 可选（可在设置中关闭本机探测） |

## 已知限制

坦诚地说明安全设计覆盖不到的部分，比用户自己撞上去才发现更好：

- 如果本机已被攻陷（例如已有恶意软件在当前用户权限下运行），TENON 的沙箱、会话令牌与本地密钥边界无法提供额外保护。
- Pre-CI 审查依赖 AI 模型的判断，存在误判（漏判高危缺陷或误报正常改动）的可能，不能替代人工代码审查与自动化测试。
- 外部 CLI（`agy` / `codex` / `claude`）或第三方模型 API 自身的网络行为、日志留存与隐私策略由各自服务商控制，请以对应官方政策为准。

## 报告安全问题

如果你发现了安全漏洞，**请不要**直接开公开 Issue 或在公开讨论中贴出可利用 PoC。请通过以下私密渠道提交：

- GitHub Security Advisories：https://github.com/jiuyang5354/tenon-workbench/security/advisories/new

我们会在收到报告后尽快核实确认，并在修复发布前协调披露时间与致谢。

## 版本支持

| 版本 | 是否持续接收安全更新 |
| :--- | :--- |
| `1.0.14+`（最新稳定版） | ✅ 持续维护（含会话令牌、凭据加密、不可变快照审查与更新包 SHA-256 强制校验） |
| `<= 1.0.13` | ❌ 不再维护，建议立即升级至 `1.0.14+` |

---
最后更新：2026-12-01
