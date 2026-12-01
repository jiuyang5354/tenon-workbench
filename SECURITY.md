# 安全策略与威胁边界（Security Policy）

## 支持版本

| 版本 | 安全维护状态 |
| :--- | :--- |
| `1.0.14+` | 持续维护（包含会话鉴权、DPAPI/AES-256-GCM 凭据加密与安装包 SHA-256 校验） |
| `<= 1.0.13` | 建议立即升级至 `1.0.14+` |

## 安全架构边界

1. **本地回环与会话令牌双重隔离**
   - 内嵌与独立 HTTP 服务默认仅监听 `127.0.0.1` 回环网卡，并对全部请求强制校验 `Host` 回环白名单（`127.0.0.1` / `localhost` / `[::1]`），阻断 DNS Rebinding 攻击。
   - 桌面端与独立 CLI 启动时自动生成每进程 256-bit 随机 `sessionToken`，通过 `HttpOnly; SameSite=Strict` 会话 Cookie 与 `X-Tenon-Token` 请求头完成时间常量比对（`crypto.timingSafeEqual`），同时对全部 `/api/*`（含 `GET` 与 SSE）执行 `Sec-Fetch-Site` 与 `Origin` 跨站拦截。
   - 首页注入严格 `Content-Security-Policy`（`script-src 'self'`、`frame-ancestors 'none'`、`object-src 'none'`）。

2. **凭据零明文落盘与环境变量引用**
   - 外部 API Key 在 Electron 桌面端优先通过操作系统凭据链（Windows DPAPI / macOS Keychain `safeStorage`）加密后写入 `providers.json`；纯 Node Web 模式使用独立本机密钥文件（`~/.tenon/master.key`，权限 `0600`）进行 `AES-256-GCM` 认证加密，自动迁移历史明文配置。
   - 支持直接填写 `env:OPENAI_API_KEY` 或 `$OPENAI_API_KEY` 在运行时动态读取环境变量，无需在工作台存储任何密钥。
   - 设置页提供「清除全部已存密钥」与「关闭本机 CLI / 端口自动探测」开关。

3. **子进程沙箱与门禁默认拒绝（Fail-Closed）**
   - `codex` 子进程强制限定在 `workspace-write` 或 `read-only` 沙箱，禁用 `--dangerously-bypass-approvals-and-sandbox`，且默认关闭沙箱联网。
   - Pre-CI 审查门禁采用默认拒绝（Fail-Closed）契约：当审查输出缺失结构化 JSON、前后矛盾或截断时自动判定为 `[UNVERIFIED]` 拦截并转交人工闸门，严禁静默放行。
   - 人工审批闸门绑定唯一 `gateId` 与递增 `revision`，拒绝跨窗口过期拍板请求（HTTP `409`）。

4. **更新包域名白名单与双阶段 SHA-256 校验**
   - 安装包下载严格限制在 `https://github.com/jiuyang5354/tenon-workbench/releases/` 及 GitHub 官方资产 CDN 域名。
   - 下载流实时计算 `SHA-256` 并核对 GitHub Release `asset.digest` 或 `SHA256SUMS` 清单；启动安装器前二次重算磁盘文件哈希，防止落盘后篡改。

## 外联域名清单

工作台自身除用户主动触发的操作外不收集任何遥测。可能建立的外部网络连接仅限：
- `https://api.github.com` / `https://github.com` / `https://*.githubusercontent.com`：版本更新检测与安装包下载（可在设置中关闭自动检测）；
- `https://fonts.googleapis.com` / `https://fonts.gstatic.com`：前端排版字体加载；
- 用户在「Agent 与 API 接入」中显式配置并调用的模型 API 端点（如 OpenAI、Anthropic、DeepSeek、OpenRouter、Google Gemini REST 或本机 `127.0.0.1:11434` / `127.0.0.1:1234`）。

## 漏洞上报

如发现潜在安全问题，请勿在公开 Issue 中直接披露可利用 PoC，请通过 GitHub Security Advisories（`https://github.com/jiuyang5354/tenon-workbench/security/advisories`）私密提交，维护者将在核实后发布补丁与致谢。
