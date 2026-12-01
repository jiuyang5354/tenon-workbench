# 更新日志（Changelog）

本项目 **TENON（榫）** 的所有重要变更都会记录在这个文件中。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 新增
- 补充开源协作与社区治理文档：[CONTRIBUTING.md](CONTRIBUTING.md)、`.github/PULL_REQUEST_TEMPLATE.md` 以及 `.github/ISSUE_TEMPLATE/`（Bug 报告、功能建议与安全私密上报引导）。
- 新增零依赖 GitHub Actions CI 工作流（`.github/workflows/ci.yml`），在 `windows-latest` 与 `ubuntu-latest` 双平台自动运行发布自检（`scripts/verify-release-readiness.mjs`）与全量 41 项测试套件。
- 补充工作台主界面与多 Agent 节点画布高分实机截图（`docs/screenshots/`）并嵌入 [README.md](README.md)。

### 改进
- 升级 [README.md](README.md) 顶部导语、CI 与状态徽章及适用人群说明，并同步 [SECURITY.md](SECURITY.md) 威胁模型、外联域名白名单与已知限制披露。

---

## [1.0.14] - 2026-12-01

### Pre-Release Adversarial Hardening (Codex Audit Sign-Off)
- **Immutable Review Snapshots & Exact-Tree Git Delivery**: Materialized isolated read-only tree snapshots (`tree/` + sibling `review.patch`) for Pre-CI review, locked `git commit-tree` + CAS `update-ref` + non-clobbering 2-way `read-tree -m`, bound explicit drift overrides to exact `confirmedTreeOid`, pushed exact delivered SHA directly to a verified single `pushUrl`, verified created/reused Draft PR metadata via `--repo` + `gh pr view`, and pinned active run snapshots under `refs/tenon/snapshots/*` against `git gc`.
- **Fail-Closed Updater, Loopback Isolation & Credential Safety**: Required trusted GitHub Release digests (`asset.digest` / `SHA256SUMS`) for both download and launch with serialized file publication, enforced loopback-only server binding and socket peer checks, blocked cross-origin credential redirects across all HTTP providers, and switched `AES-256-GCM` master key creation to single-path atomic `fsync` + `linkSync`.
- **Process-Tree Write-Lock Safety, Draft Conflict Recovery & Graceful Flush**: Held workspace write locks until child process-tree exit is confirmed (fail-closed on Windows `taskkill /T` races), co-locked `DELETE /api/runs/:id` with delivery operations, preserved unsynced canvas edits across refreshes and conflicts, enforced mandatory SHA-256 + workspace binding on HTTP repo-rule injection, and closed HTTP servers prior to awaiting final `RunStore` / `WorkflowStore` flushes in both standalone and Electron desktop shutdowns.

### Phase 3 — Durable Persistence, Concurrency Governance, Snapshot Recovery & Release Verifier
- **Unified Windows-Safe Atomic Persistence (`lib/atomic-fs.mjs`)**: Consolidated `RunStore`, `WorkflowStore`, and `ProviderStore` onto a single `fs.open('wx')` → `fsync` → `close` → bounded `fs.rename` retry pipeline (zero non-atomic `copyFile` fallback), with bounded retry scheduling in `RunStore` and `0o600` mode on `providers.json`.
- **Workflow Optimistic Concurrency (`lib/workflows.mjs`, `server.mjs`, `public/node-canvas.js`)**: Added monotonic `version` stamps to drafts and named workflows with end-to-end serialized mutations (`PUT`/`POST /api/workflows/draft` + `POST /api/workflows` + `PATCH /api/workflows/:id`) returning `409 version_conflict` on stale `expectedVersion` and pausing cross-tab auto-overwrite safely.
- **SSE Event Sequencing & `Last-Event-ID` Replay (`lib/store.mjs`, `server.mjs`, `public/app.js`)**: Persisted monotonic `eventSeq` per run, emitted standard `id: <seq>` SSE frames, added synchronous `Last-Event-ID` / `?lastEventId=` replay + `replay_gap` recovery notifications, and deduplicated replayed events in the frontend Events pane.
- **Workspace Write-Exclusion & Concurrency Governor (`lib/orchestrator.mjs`, `server.mjs`)**: Added synchronous slot reservation (`429 concurrency_limit`, configurable via `TENON_MAX_CONCURRENT_RUNS`), canonicalized `realpath.native` write-exclusion locks (`409 workspace_busy`) for concurrent non-worktree mutating runs, and live pool telemetry in `GET /api/health`.
- **Snapshot Recovery Worktree (`lib/git-delivery.mjs`, `server.mjs`, `public/app.js`)**: Added `POST /api/runs/:id/recover-worktree` and Inspector action to open a brand-new isolated Git worktree (`~/.tenon/worktrees/rec-*`) directly from any persisted `commitSha`, `reviewedTreeOid`, or `candidateTreeOid` (returning `410 snapshot_pruned` if pruned), without altering active branches or workspaces.
- **Zero-Dependency Release Verifier (`scripts/verify-release-readiness.mjs`)**: Added `npm run check:release` to verify zero runtime npm dependencies, `package.json` `build.files` static import coverage, governance files, and full `node --check` syntax validation.

### Phase 2 — Verifiable Git Delivery, Portable Handoff, Scoped Repo Rules & Read-Only MCP
- **Cryptographic Candidate Tree & Idempotent Git Delivery (`lib/git-delivery.mjs`)**: Isolated `GIT_INDEX_FILE` tree snapshotting (`captureCandidateTree`) covering tracked, untracked (>15), and binary files without mutating `.git/index`; dedicated `tenon/<runId>` worktree task branches; non-destructive `git commit-tree` + `update-ref` in-place commits; `409 tree_drift` post-review modification guard; ancestor + tree OID idempotent `Commit`, separate `Push`, and `gh pr list`-checked idempotent `Draft PR` (`POST /api/runs/:id/deliver`), plus standalone Stage 05 summary retry (`POST /api/runs/:id/retry-summary`).
- **Budgeted Portable Handoff (`lib/handoff.mjs`)**: Versioned `tenon.handoff.v1` cross-model handoff packet (`GET /api/runs/:id/handoff`) with codepoint-safe UTF-8 byte budgeting (`16,000 B` default), strict separation of verified governance facts (`approvedContract`, `reviewedTreeOid`, `reviewOverridden`) from `modelInterpretation`, and explicit `omittedTurns` / `omittedFields` citations; integrated into cross-engine `continueChat` and workflow `规划 → 施工` edges.
- **Scoped Repo Rules Inspector (`lib/repo-rules.mjs`)**: NTFS case-deduplicated, `realpath.native`-jailed discovery of `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `GEMINI.md` (`GET /api/workspace/rules`), with just-in-time `realpath.native` re-verification when injecting user-selected rules into HTTP REST API providers (never duplicating native CLI rule loading).
- **Read-Only `stdio` MCP Adapter (`scripts/tenon-mcp-stdio.mjs`)**: Zero-dependency JSON-RPC 2.0 MCP server (`npm run mcp`) exposing `tenon_list_runs`, `tenon_get_run_status`, `tenon_get_handoff`, and workspace-allowlisted `tenon_list_repo_rules` with Electron `%APPDATA%` auto-discovery and torn-read retry protection.
- **Inspector Delivery & Handoff Tab (`public/index.html`, `public/app.js`, `public/css/06-inspector.css`)**: Added `交付交接` Inspector tab displaying base commit, approved contract hash/spec, `VERIFIED` / `OVERRIDE` / `TREE DRIFT` badges, commit/push/PR controls, 16KB handoff preview, and repo rule selector.

### Security & Reliability (P0 Hardening)
- **Session Token & Anti-DNS-Rebinding Guard**: Added per-boot 256-bit `sessionToken` verification (`X-Tenon-Token` + `HttpOnly; SameSite=Strict` cookie via `crypto.timingSafeEqual`), loopback `Host` header enforcement on every request, cross-site `Sec-Fetch-Site` / `Origin` blocking across all `/api/*` methods (including `GET` and SSE), and strict `Content-Security-Policy` headers on `/`.
- **Fail-Closed Pre-CI Review Gate**: Hardened `parseReviewVerdict()` so malformed, unmarked, truncated, or contradictory (`passed: true` with non-empty `blocking`) review outputs fail closed as `unverified` instead of silently passing.
- **Gate Revision & Concurrency Lock**: Stamped every human approval gate with a unique `gateId` and monotonic `revision`; stale or duplicate `/approve` submissions return HTTP `409` (`gate_mismatch` / `revision_mismatch`) without consuming the active gate.
- **Encrypted API Key Storage & Env References**: Encrypted stored provider API keys at rest via Electron `safeStorage` (OS DPAPI/Keychain) with `AES-256-GCM` fallback (`~/.tenon/master.key`), added `env:VAR_NAME` / `$VAR_NAME` runtime environment variable resolution, one-click secret wipe (`POST /api/providers/clear-secrets`), and a local CLI/port probe privacy toggle.
- **Updater SHA-256 Verification**: Verified downloaded release installers against GitHub Release `asset.digest` / `SHA256SUMS` before atomic rename, and re-verified on-disk `SHA-256` inside `launchInstaller()` prior to spawning the installer.
- **Deterministic Run Cleanup & DAG Sanitization**: Awaited child process termination in `cleanupRun()` before removing Git worktrees, checked post-removal worktree existence in `removeManagedWorktree()`, decoupled final summary reporting errors from completed build/review stages, and enforced node ID deduplication + multi-node cycle stripping in `WorkflowStore.sanitizeGraph()`.

### Documentation & Open-Source Governance
- Added root `LICENSE` (MIT), `SECURITY.md`, and `CHANGELOG.md`.
- Updated `README.md` with conservative CLI integration wording, credential encryption details, and explicit network domain disclosures.

## [1.0.13] - 2026-11-26

### Added
- Bundled offline Three.js r187 interactive mortise-and-tenon welcome assembly (`public/welcome-joint.js`).
- ComfyUI/Blender-inspired infinite multi-agent workflow canvas (`public/node-canvas.js`) with named workflow persistence (`/api/workflows`), mid-run steer/interrupt (`/api/runs/:id/steer`), and unified Provider Hub (`lib/providers.mjs`).
- Windows NSIS desktop packaging (`electron/main.mjs`) with in-app GitHub Releases updater (`lib/updater.mjs`).

[未发布]: https://github.com/jiuyang5354/tenon-workbench/compare/v1.0.14...HEAD
[1.0.14]: https://github.com/jiuyang5354/tenon-workbench/releases/tag/v1.0.14
[1.0.13]: https://github.com/jiuyang5354/tenon-workbench/releases/tag/v1.0.13
