import crypto from 'node:crypto';
import fsCb from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { runAgy, runCodex, killProcessTree } from './runners.mjs';
import { runProvider } from './providers.mjs';
import {
  inspectWorkspace,
  getWorkspaceDiff,
  createManagedWorktree,
  removeManagedWorktree,
} from './workspace.mjs';
import {
  inspectGitBaseline,
  captureCandidateTree,
  createInitialDeliveryLedger,
  diffTreeAgainstBase,
  createReadOnlyTreeSnapshot,
  removeReadOnlyTreeSnapshot,
  pinRunSnapshotRef,
  unpinRunSnapshotRefs,
} from './git-delivery.mjs';
import { buildPortableHandoff } from './handoff.mjs';
import { resolveSelectedRepoRulesForPrompt } from './repo-rules.mjs';

const realpathNativeAsync =
  typeof fsCb.realpath?.native === 'function' ? promisify(fsCb.realpath.native) : fs.realpath;

function stripWinVerbatimPrefix(p) {
  if (process.platform !== 'win32' || typeof p !== 'string') return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(p)) return p.slice(4);
  return p;
}

async function resolveCanonicalWorkspaceKey(dirPath) {
  if (!dirPath) return '';
  let resolved = path.resolve(stripWinVerbatimPrefix(String(dirPath)));
  try {
    resolved = path.resolve(stripWinVerbatimPrefix(await realpathNativeAsync(resolved)));
  } catch {
    // Fall back to lexical resolution if directory was removed
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const VALID_MODES = new Set([
  'agent-chat',
  'full-pipeline',
  'plan-only',
  'codex-exec',
  'codex-review',
  'copy-polish',
  'custom-agent',
]);

export function parseProviderRef(ref = '') {
  const s = String(ref || '').trim();
  if (!s.startsWith('provider:')) return null;
  const rest = s.slice('provider:'.length);
  const sepIdx = rest.indexOf(':');
  if (sepIdx < 0) return { providerId: rest, model: '' };
  return {
    providerId: rest.slice(0, sepIdx),
    model: rest.slice(sepIdx + 1),
  };
}

function abortActiveHandle(proc) {
  if (!proc) return;
  if (typeof proc.abort === 'function') {
    try { proc.abort(); } catch { /* ignore */ }
  } else {
    killProcessTree(proc);
  }
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

/**
 * Parses Codex's structured Pre-CI review verdict (two-tier severity: BLOCKING vs SUGGESTION).
 * Matches the LAST valid fenced JSON block carrying verdict fields to avoid earlier prose snippets
 * accidentally bypassing the review gate.
 *
 * Fail-closed contract:
 * - Any non-empty `blocking` list forces `passed: false` even if `obj.passed === true`.
 * - Without a valid JSON verdict block, ONLY an explicit `VERDICT: PASS` marker with zero
 *   blocking items passes; malformed, empty, or unmarked outputs return `passed: false, unverified: true`.
 */
export function parseReviewVerdict(text = '') {
  const source = String(text || '');
  const extractBulletItems = (raw, tag) =>
    raw
      .split(/\r?\n/)
      .filter((l) => new RegExp(`^\\s*(?:[-*]|\\d+\\.)\\s*\\[${tag}\\]`, 'i').test(l))
      .map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s*/, '').trim());

  const allSuggestions = extractBulletItems(source, 'SUGGESTION');

  // Detect unclosed trailing ```json fence (truncated output) -> fail closed immediately
  const jsonFenceRegex = /```json\b([\s\S]*?)```/gi;
  const jsonMatches = Array.from(source.matchAll(jsonFenceRegex));
  const lastClosedEnd =
    jsonMatches.length > 0
      ? jsonMatches[jsonMatches.length - 1].index + jsonMatches[jsonMatches.length - 1][0].length
      : 0;
  const trailingSlice = source.slice(lastClosedEnd);
  if (/```json\b/i.test(trailingSlice)) {
    return {
      passed: false,
      unverified: true,
      blocking: ['[UNVERIFIED] 审查末尾 JSON 结论块被截断未闭合，门禁按严格闭合原则拦截'],
      suggestions: allSuggestions,
      summary: '审查 JSON 结论块未闭合，已按严格闭合原则拦截',
    };
  }

  if (jsonMatches.length > 0) {
    const lastMatch = jsonMatches[jsonMatches.length - 1];
    let obj = null;
    try {
      obj = JSON.parse(lastMatch[1]);
    } catch {
      return {
        passed: false,
        unverified: true,
        blocking: ['[UNVERIFIED] 审查最终 JSON 结论块语法损坏，门禁按严格闭合原则拦截'],
        suggestions: allSuggestions,
        summary: '审查最终 JSON 解析失败，已按严格闭合原则拦截',
      };
    }

    if (
      !obj ||
      typeof obj !== 'object' ||
      Array.isArray(obj) ||
      typeof obj.passed !== 'boolean' ||
      (obj.blocking !== undefined && !Array.isArray(obj.blocking))
    ) {
      return {
        passed: false,
        unverified: true,
        blocking: ['[UNVERIFIED] 审查最终 JSON 缺少布尔型 passed 或数组型 blocking 字段，门禁按严格闭合原则拦截'],
        suggestions: allSuggestions,
        summary: '审查 JSON 结构不符合门禁契约，已按严格闭合原则拦截',
      };
    }

    const blocking = Array.isArray(obj.blocking)
      ? obj.blocking.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const suggestions = Array.isArray(obj.suggestions)
      ? obj.suggestions.map((x) => String(x || '').trim()).filter(Boolean)
      : allSuggestions;

    // Also guard against trailing explicit BLOCK markers after the JSON block
    const trailingBlockingLines = extractBulletItems(trailingSlice, 'BLOCKING');
    const trailingBlockVerdict = /^\s*(?:[-*#>]+\s*)?VERDICT\s*[:：]\s*BLOCK\s*$/im.test(trailingSlice);
    if (trailingBlockingLines.length > 0) {
      blocking.push(...trailingBlockingLines);
    } else if (trailingBlockVerdict && blocking.length === 0) {
      blocking.push('[BLOCKING] 审查结论块后附带 VERDICT: BLOCK 拦截标记');
    }

    const contradictory = obj.passed === true && blocking.length > 0;
    const passed = obj.passed === true && blocking.length === 0 && !trailingBlockVerdict;
    return {
      passed,
      unverified: false,
      blocking: !passed && blocking.length === 0
        ? ['[BLOCKING] 审查判定未通过（passed: false），请核查审查报告修复问题']
        : blocking,
      suggestions,
      summary: contradictory
        ? `审查结论自相矛盾（存在 ${blocking.length} 项阻塞缺陷），门禁按严格闭合原则拦截`
        : (typeof obj.summary === 'string' && obj.summary.trim()
            ? obj.summary.trim()
            : (passed ? '审查通过，无阻塞级风险' : `拦截 ${blocking.length || 1} 项阻塞级问题`)),
    };
  }

  // Fallback marker parsing (strictly requires standalone line `VERDICT: PASS` to pass — never substring)
  const hasPassMarker = /^\s*(?:[-*#>]+\s*)?VERDICT\s*[:：]\s*PASS\s*$/im.test(source);
  const hasBlockMarker = /^\s*(?:[-*#>]+\s*)?VERDICT\s*[:：]\s*BLOCK\s*$/im.test(source);
  const blockingLines = extractBulletItems(source, 'BLOCKING');

  if (hasPassMarker && !hasBlockMarker && blockingLines.length === 0) {
    return {
      passed: true,
      unverified: false,
      blocking: [],
      suggestions: allSuggestions,
      summary: '审查通过，未检出阻塞上线级问题',
    };
  }

  if (hasBlockMarker || blockingLines.length > 0) {
    const finalBlocking = blockingLines.length > 0
      ? blockingLines
      : ['[BLOCKING] 审查标记为 BLOCK，请核查审查原文修复阻塞项'];
    return {
      passed: false,
      unverified: false,
      blocking: finalBlocking,
      suggestions: allSuggestions,
      summary: `发现 ${finalBlocking.length} 项阻塞级问题，建议修复后复审`,
    };
  }

  return {
    passed: false,
    unverified: true,
    blocking: ['[UNVERIFIED] 审查输出缺少有效结构化结论（JSON 或独占行 VERDICT: PASS），门禁按严格闭合原则拒绝自动放行'],
    suggestions: allSuggestions,
    summary: '审查输出未包含可验证的通过结论，已按严格闭合原则拦截',
  };
}

export class Orchestrator {
  constructor(store, options = {}) {
    this.store = store;
    this.providerStore = options.providerStore || null;
    this.activeProcesses = new Map(); // runId -> { handle, gen }
    this.pendingGates = new Map();
    this.runGenerations = new Map(); // runId -> integer generation token
    this.gateSequence = 0;
    const rawCap = options.maxConcurrentRuns ?? process.env.TENON_MAX_CONCURRENT_RUNS ?? 4;
    this.maxConcurrentRuns = Math.max(1, Number.parseInt(String(rawCap), 10) || 4);
    this.activeRunSlots = new Map(); // runId -> { gen, workspaceLockKey, workspaceDir }
    this.workspaceWriteLocks = new Map(); // canonWorkspaceKey -> runId
    this._pendingExitPromises = new Map(); // runId -> Promise waiting for cancelled child process exit
  }

  getPoolStatus() {
    return {
      activeRuns: this.activeRunSlots.size,
      maxConcurrentRuns: this.maxConcurrentRuns,
      lockedWorkspaces: Array.from(this.workspaceWriteLocks.entries()).map(([key, runId]) => ({
        key,
        runId,
      })),
    };
  }

  isMutatingExecution(mode, config = {}, isGitRepo = false) {
    if (config.useWorktree && isGitRepo) return false;
    if (mode === 'full-pipeline' || mode === 'codex-exec') return true;
    if (mode === 'plan-only' || mode === 'codex-review' || mode === 'copy-polish') return false;
    if (mode === 'agent-chat' || mode === 'custom-agent') {
      if (config.sandbox === 'read-only') return false;
      if (config.providerKind === 'api') return false;
      return true;
    }
    return false;
  }

  acquireRunSlot(runId, gen, { workspaceLockKey = '', workspaceDir = '' } = {}) {
    if (this.activeRunSlots.has(runId)) {
      const err = new ValidationError('当前回复或任务仍在执行中，请等待完成或先点击停止');
      err.statusCode = 409;
      err.code = 'run_active';
      throw err;
    }
    if (this.activeRunSlots.size >= this.maxConcurrentRuns) {
      const err = new Error(
        `当前并发运行数已达上限（${this.activeRunSlots.size}/${this.maxConcurrentRuns}），请等待任一任务完成或手动停止后再启动`
      );
      err.statusCode = 429;
      err.code = 'concurrency_limit';
      err.payload = {
        activeRuns: this.activeRunSlots.size,
        maxConcurrentRuns: this.maxConcurrentRuns,
      };
      throw err;
    }

    if (workspaceLockKey) {
      const holderRunId = this.workspaceWriteLocks.get(workspaceLockKey);
      if (holderRunId && holderRunId !== runId) {
        const err = new Error(
          `工作目录正被运行 ${holderRunId} 独占写入中；请等待其结束，或勾选「启用 Git Worktree 隔离」并行执行`
        );
        err.statusCode = 409;
        err.code = 'workspace_busy';
        err.payload = {
          activeRunId: holderRunId,
          workspaceDir,
        };
        throw err;
      }
      this.workspaceWriteLocks.set(workspaceLockKey, runId);
    }

    this.activeRunSlots.set(runId, {
      gen,
      workspaceLockKey: workspaceLockKey || '',
      workspaceDir: workspaceDir || '',
    });
  }

  escalateWorkspaceWriteLock(runId, workspaceLockKey, workspaceDir = '') {
    if (!workspaceLockKey) return false;
    const slot = this.activeRunSlots.get(runId);
    if (!slot) return false;
    const holderRunId = this.workspaceWriteLocks.get(workspaceLockKey);
    if (holderRunId && holderRunId !== runId) {
      const err = new Error(
        `工作目录正被运行 ${holderRunId} 独占写入中，无法中途切换为写入模式；请等待其结束后重试`
      );
      err.statusCode = 409;
      err.code = 'workspace_busy';
      err.payload = {
        activeRunId: holderRunId,
        workspaceDir,
      };
      throw err;
    }
    this.workspaceWriteLocks.set(workspaceLockKey, runId);
    slot.workspaceLockKey = workspaceLockKey;
    if (workspaceDir) slot.workspaceDir = workspaceDir;
    return true;
  }

  rebindRunSlotGen(runId, newGen) {
    const slot = this.activeRunSlots.get(runId);
    if (slot) {
      slot.gen = newGen;
    }
  }

  releaseRunSlot(runId, gen = null) {
    const slot = this.activeRunSlots.get(runId);
    if (!slot) return;
    if (gen !== null && slot.gen !== gen) return;
    this.activeRunSlots.delete(runId);
    if (slot.workspaceLockKey && this.workspaceWriteLocks.get(slot.workspaceLockKey) === runId) {
      this.workspaceWriteLocks.delete(slot.workspaceLockKey);
    }
  }

  nextGeneration(runId) {
    const next = (this.runGenerations.get(runId) || 0) + 1;
    this.runGenerations.set(runId, next);
    return next;
  }

  isExecutionActive(runId, gen) {
    if (gen !== undefined && gen !== null && this.runGenerations.get(runId) !== gen) {
      return false;
    }
    const run = this.store.get(runId);
    return Boolean(run && run.status !== 'cancelled' && run.status !== 'interrupted');
  }

  setActiveProcess(runId, child, gen = null) {
    if (child) {
      if (gen !== null && !this.isExecutionActive(runId, gen)) {
        abortActiveHandle(child);
        return false;
      }
      this.activeProcesses.set(runId, { handle: child, gen });
      return true;
    }
    const cur = this.activeProcesses.get(runId);
    if (!cur) return true;
    if (gen === null || cur.gen === gen) {
      this.activeProcesses.delete(runId);
    }
    return true;
  }

  shutdown() {
    for (const runId of this.runGenerations.keys()) {
      this.nextGeneration(runId);
    }
    for (const [, entry] of this.activeProcesses) {
      abortActiveHandle(entry?.handle || entry);
    }
    this.activeProcesses.clear();
    this.activeRunSlots.clear();
    this.workspaceWriteLocks.clear();
    this._pendingExitPromises.clear();
    for (const [, gate] of this.pendingGates) {
      gate.resolve({ action: 'cancel' });
    }
    this.pendingGates.clear();
    if (typeof this.store.closeAllStreams === 'function') {
      this.store.closeAllStreams();
    }
  }

  async cleanupRun(runId) {
    const run = this.store.get(runId);
    const worktreePath = run?.worktreePath || null;
    const workspaceDir = run?.workspaceDir || '';
    const repoRoot = run?.delivery?.repoRoot || workspaceDir;
    const taskBranch = run?.delivery?.taskBranch || null;
    const baseCommit = run?.delivery?.baseCommit || null;
    const preserveBranch = Boolean(run?.delivery?.commitSha);
    const procEntry = this.activeProcesses.get(runId);
    const procExited = procEntry?.handle?.exited || null;
    this.cancelRun(runId);
    const pendingExit = this._pendingExitPromises.get(runId) || procExited;
    if (pendingExit && typeof pendingExit.then === 'function') {
      let exitConfirmed = false;
      const waitOutcome = await Promise.race([
        pendingExit.then(
          () => {
            exitConfirmed = true;
            return 'exited';
          },
          () => 'rejected'
        ),
        new Promise((r) => {
          const t = setTimeout(() => r('timeout'), 3000);
          if (typeof t.unref === 'function') t.unref();
        }),
      ]);
      if (!exitConfirmed) {
        return {
          ok: false,
          reason:
            waitOutcome === 'timeout'
              ? '子进程在 3 秒内尚未完全退出，写锁与运行台账已保留，请稍后重试删除'
              : '无法确认子进程已退出，写锁与运行台账已保留，请稍后重试删除',
        };
      }
    }
    this.releaseRunSlot(runId);
    this.runGenerations.delete(runId);
    let wtResult = { ok: true };
    if (worktreePath) {
      wtResult = await removeManagedWorktree(workspaceDir, worktreePath, {
        taskBranch,
        baseCommit,
        preserveBranch,
      }).catch((err) => ({ ok: false, reason: err?.message || 'removeManagedWorktree failed' }));
    }
    if (wtResult.ok && repoRoot) {
      await unpinRunSnapshotRefs(repoRoot, runId).catch(() => {});
    }
    return wtResult;
  }

  cancelRun(runId) {
    const run = this.store.get(runId);
    if (!run) return false;

    const procEntry = this.activeProcesses.get(runId);
    const gate = this.pendingGates.get(runId);
    const isActiveStatus = run.status === 'running' || run.status === 'awaiting_approval';

    if (!isActiveStatus && !procEntry && !gate) {
      return false;
    }

    // Invalidate all in-flight callbacks & pending retries immediately
    this.nextGeneration(runId);

    const slot = this.activeRunSlots.get(runId);
    const slotGen = slot ? slot.gen : null;
    const procExited = procEntry?.handle?.exited || null;

    if (procEntry) {
      abortActiveHandle(procEntry.handle || procEntry);
      this.activeProcesses.delete(runId);
    }

    if (procExited && typeof procExited.then === 'function') {
      // Hold workspace write lock / run slot strictly until child process exit is confirmed (NEVER release on timeout while alive!)
      const exitWait = procExited.then(
        () => {
          if (this._pendingExitPromises.get(runId) === exitWait) {
            this._pendingExitPromises.delete(runId);
          }
          this.releaseRunSlot(runId, slotGen);
        },
        () => {
          // Exit confirmation failed: keep write lock held until process truly exits or shutdown
          if (this._pendingExitPromises.get(runId) === exitWait) {
            this._pendingExitPromises.delete(runId);
          }
        }
      );
      this._pendingExitPromises.set(runId, exitWait);
    } else {
      this.releaseRunSlot(runId);
    }

    if (gate) {
      this.pendingGates.delete(runId);
      gate.resolve({ action: 'cancel' });
    }

    this.store.update(runId, (r) => {
      r.status = 'cancelled';
      r.gate = null;
      r.pendingSteer = null;
      if (r.gemini && r.gemini.status === 'running') {
        r.gemini.status = 'cancelled';
      }
      if (r.codex && r.codex.status === 'running') {
        r.codex.status = 'cancelled';
      }
      if (Array.isArray(r.messages)) {
        for (const msg of r.messages) {
          if (!msg || typeof msg !== 'object') continue;
          if (msg.status === 'running') {
            msg.status = 'cancelled';
            msg.liveStep = null;
          }
          if (Array.isArray(msg.trace)) {
            for (const step of msg.trace) {
              if (step && step.status === 'running') {
                step.status = 'cancelled';
              }
            }
          }
        }
      }
    });
    this.store.appendEvent(runId, {
      source: 'system',
      kind: 'cancelled',
      text: '任务已被用户手动中止',
    });
    return true;
  }

  waitForHumanGate(runId, gateMeta, gen = null) {
    if (!this.isExecutionActive(runId, gen)) {
      return Promise.resolve({ action: 'cancel' });
    }
    this.gateSequence += 1;
    const gateId = gateMeta?.gateId || `gate_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const revision = this.gateSequence;
    const stampedGate = {
      ...gateMeta,
      gateId,
      revision,
      createdAt: new Date().toISOString(),
    };
    return new Promise((resolve) => {
      this.store.update(runId, (r) => {
        r.status = 'awaiting_approval';
        r.gate = stampedGate;
      });
      this.store.appendEvent(runId, {
        source: 'system',
        kind: 'gate',
        gateId,
        revision,
        text: stampedGate.message,
      });
      this.pendingGates.set(runId, { resolve, gen, gateId, revision });
    });
  }

  resolveGateDetailed(runId, decision = {}, options = {}) {
    const gate = this.pendingGates.get(runId);
    if (!gate) {
      return { ok: false, code: 'no_pending_gate', error: '当前任务不处于等待拍板状态' };
    }
    const action = decision?.action || 'approve';
    const requireIdentity =
      options.requireGateIdentity === true ||
      (options.requireGateIdentity !== false && action !== 'abort' && action !== 'cancel');

    const expectedGateId = typeof decision?.gateId === 'string' ? decision.gateId.trim() : '';
    if (expectedGateId && expectedGateId !== gate.gateId) {
      return {
        ok: false,
        code: 'gate_mismatch',
        error: '审批闸门标识已过期或已被其他窗口处理，请刷新状态后重试',
      };
    }
    if (requireIdentity && !expectedGateId) {
      return {
        ok: false,
        code: 'gate_id_required',
        error: '审批请求缺少闸门标识 gateId，已拒绝以防跨闸门重放，请刷新页面后重试',
      };
    }

    const hasRevision = decision?.revision !== undefined && decision?.revision !== null && String(decision.revision).trim() !== '';
    if (hasRevision) {
      const revNum = Number(decision.revision);
      if (!Number.isInteger(revNum) || revNum !== gate.revision) {
        return {
          ok: false,
          code: 'revision_mismatch',
          error: '审批闸门版本不匹配，请刷新后重试',
        };
      }
    } else if (requireIdentity) {
      return {
        ok: false,
        code: 'revision_required',
        error: '审批请求缺少闸门版本号 revision，已拒绝以防跨闸门重放，请刷新页面后重试',
      };
    }

    this.pendingGates.delete(runId);
    const currentRun = this.store.get(runId);
    const gateType = currentRun?.gate?.type;
    const isCancel = action === 'cancel' || (action === 'abort' && gateType !== 'review_escalation');
    const isBlockedAbort = action === 'abort' && gateType === 'review_escalation';

    if (isCancel) {
      this.nextGeneration(runId);
    }

    this.store.update(runId, (r) => {
      r.gate = null;
      if (isCancel) {
        r.status = 'cancelled';
      } else if (isBlockedAbort) {
        r.status = 'blocked';
      } else {
        r.status = 'running';
      }
    });
    if (isCancel) {
      this.store.appendEvent(runId, {
        source: 'system',
        kind: 'cancelled',
        text: '用户在审批闸门中止了任务',
      });
    }
    gate.resolve(decision);
    return { ok: true, gateId: gate.gateId, revision: gate.revision };
  }

  resolveGate(runId, decision) {
    return this.resolveGateDetailed(runId, decision).ok;
  }

  async startRun(payload = {}) {
    const id = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const mode = String(payload.mode || 'agent-chat').trim();
    if (!VALID_MODES.has(mode)) {
      throw new ValidationError(`不支持的运行模式：${mode}`);
    }
    const workspaceDir = payload.workspaceDir || process.cwd();
    const prompt = String(payload.prompt || '').trim();
    if (!prompt) {
      throw new ValidationError('请输入任务需求或对话内容');
    }

    const ws = await inspectWorkspace(workspaceDir);
    if (!ws.ok) {
      throw new ValidationError(`工作目录不可用：${ws.error}`);
    }

    const parsedRef = parseProviderRef(payload.geminiModel);
    const resolvedProviderId = String(payload.providerId || parsedRef?.providerId || '').trim();
    const resolvedProvider = resolvedProviderId && this.providerStore
      ? this.providerStore.get(resolvedProviderId)
      : null;

    const usesPrimaryEngine =
      mode !== 'codex-exec' &&
      mode !== 'codex-review' &&
      !(mode === 'agent-chat' && payload.geminiModel === 'codex:chat');

    if (mode === 'custom-agent' || (usesPrimaryEngine && (parsedRef || resolvedProviderId))) {
      if (!resolvedProvider) {
        throw new ValidationError('未找到指定的外部 Agent / API 接入，请先在「设置 → Agent 与 API 接入」中配置并启用');
      }
      if (!resolvedProvider.enabled) {
        throw new ValidationError(`接入「${resolvedProvider.name}」当前处于停用状态，请先启用后再运行`);
      }
    }

    const config = {
      geminiModel: payload.geminiModel || 'gemini-4-neon-high',
      codexModel: payload.codexModel ?? '',
      codexReviewModel: payload.codexReviewModel ?? '',
      codexEffort: payload.codexEffort || 'high',
      sandbox: payload.sandbox === 'read-only' ? 'read-only' : 'workspace-write',
      allowCodexNetwork: Boolean(payload.allowCodexNetwork),
      timeoutMode: String(payload.timeoutMode || 'none').trim() || 'none',
      useWorktree: Boolean(payload.useWorktree),
      requireApproval: payload.requireApproval !== false,
      maxReviewRounds: Math.min(3, Math.max(1, Number(payload.maxReviewRounds) || 2)),
      codexHome: String(payload.codexHome || '').trim(),
      // Only honor resumeThreadId in direct codex-exec mode
      resumeThreadId: mode === 'codex-exec' ? String(payload.resumeThreadId || '').trim() : '',
      providerId: resolvedProvider ? resolvedProvider.id : '',
      providerName: resolvedProvider ? resolvedProvider.name : '',
      providerProtocol: resolvedProvider ? resolvedProvider.protocol : '',
      providerKind: resolvedProvider ? resolvedProvider.kind : '',
      providerModel: resolvedProvider
        ? String(payload.providerModel || parsedRef?.model || resolvedProvider.defaultModel || '').trim()
        : '',
      selectedRulePaths: Array.isArray(payload.selectedRulePaths)
        ? payload.selectedRulePaths.slice(0, 12)
        : [],
    };

    const gitBaseline = ws.isGitRepo ? await inspectGitBaseline(ws.path) : {};
    const willIsolateWorktree = Boolean(
      config.useWorktree && ws.isGitRepo && (mode === 'full-pipeline' || mode === 'codex-exec')
    );
    const needsWriteLock = this.isMutatingExecution(mode, { ...config, useWorktree: willIsolateWorktree }, ws.isGitRepo);
    const workspaceLockKey = needsWriteLock
      ? await resolveCanonicalWorkspaceKey(gitBaseline.repoRoot || ws.path)
      : '';

    const gen = this.nextGeneration(id);
    // Synchronously reserve concurrency slot + workspace write lock BEFORE any async worktree/store I/O
    this.acquireRunSlot(id, gen, { workspaceLockKey, workspaceDir: ws.path });

    let effectiveWorkDir = ws.path;
    let worktreePath = null;
    let taskBranch = null;
    let run;

    try {
      if (willIsolateWorktree) {
        const wt = await createManagedWorktree(ws.path, id);
        if (!wt.ok) {
          throw new ValidationError(wt.error);
        }
        effectiveWorkDir = wt.path;
        worktreePath = wt.path;
        taskBranch = wt.branch || null;
      }

      run = this.store.create({
        id,
        mode,
        title: prompt.slice(0, 64),
        prompt,
        workspaceDir: ws.path,
        effectiveWorkDir,
        worktreePath,
        isGitRepo: ws.isGitRepo,
        branch: ws.branch,
        status: 'running',
        activeStage: 'init',
        config,
        gate: null,
        approvedContract: null,
        delivery: createInitialDeliveryLedger(gitBaseline, { worktreePath, taskBranch }),
        pendingSteer: null,
        goalHistory: [],
        reviewRound: 0,
        reviewVerdict: null,
        gemini: {
          status: 'idle',
          conversationId: null,
          planText: '',
          summaryText: '',
          copyText: '',
          durationMs: 0,
          usage: null,
          error: null,
        },
        codex: {
          status: 'idle',
          threadId: config.resumeThreadId || null,
          execText: '',
          reviewText: '',
          durationMs: 0,
          usage: null,
          error: null,
          diff: '',
          diffStat: '',
        },
        metrics: {
          totalDurationMs: 0,
          geminiTokens: 0,
          codexTokens: 0,
        },
        messages: [],
        events: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      this.releaseRunSlot(id, gen);
      if (worktreePath) {
        await removeManagedWorktree(ws.path, worktreePath, {
          taskBranch,
          baseCommit: gitBaseline.baseCommit || null,
          preserveBranch: false,
        }).catch(() => {});
      }
      throw err;
    }

    if (worktreePath) {
      this.store.appendEvent(id, {
        source: 'system',
        kind: 'worktree',
        text: `已创建隔离 Git Worktree：${worktreePath}（施工、Diff 与审查均在此隔离目录执行）`,
      });
    }

    if (mode === 'agent-chat') {
      this.executeChatTurn(id, prompt, gen).catch((err) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.update(id, (r) => {
          if (r.status !== 'cancelled') {
            r.status = 'failed';
            r.activeStage = 'failed';
          }
          const last = Array.isArray(r.messages) ? r.messages[r.messages.length - 1] : null;
          if (last && last.role === 'assistant' && last.status === 'running') {
            last.status = 'failed';
            last.liveStep = null;
            last.error = err.message;
            if (Array.isArray(last.trace)) {
              last.trace.forEach((t) => {
                if (t && t.status === 'running') t.status = 'error';
              });
            }
          }
        });
      });
      return run;
    }

    this.executePipeline(run, gen).catch((err) => {
      if (!this.isExecutionActive(id, gen)) return;
      this.store.update(id, (r) => {
        if (r.status !== 'cancelled') {
          r.status = 'failed';
          r.activeStage = 'failed';
        }
      });
      this.store.appendEvent(id, {
        source: 'system',
        kind: 'error',
        text: `管线异常：${err.message}`,
      });
    });

    return run;
  }

  async executePipeline(run, gen) {
    const startedAt = Date.now();
    const id = run.id;

    try {
      if (run.mode === 'custom-agent') {
        await this.stageCustomAgent(run, gen);
      } else if (run.mode === 'plan-only') {
        await this.stageGeminiPlan(run, null, gen);
      } else if (run.mode === 'copy-polish') {
        await this.stageGeminiCopy(run, gen);
      } else if (run.mode === 'codex-exec') {
        await this.stageCodexExec(run, run.prompt, '', gen);
      } else if (run.mode === 'codex-review') {
        await this.stageCodexReviewLoop(run, false, gen);
      } else {
        let currentPrompt = run.prompt;
        let codexSpec = '';
        let approvedGateMeta = null;

        while (true) {
          const planRes = await this.stageGeminiPlan(run, currentPrompt, gen);
          if (!planRes.ok || !this.isExecutionActive(id, gen)) return;
          codexSpec = planRes.text;

          if (!run.config.requireApproval) {
            approvedGateMeta = {
              gateId: 'auto_unattended',
              revision: 0,
              editedByHuman: false,
            };
            break;
          }

          const planGateId = `gate_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
          const decision = await this.waitForHumanGate(id, {
            gateId: planGateId,
            type: 'plan_approval',
            title: '02 人工拍板闸门 — 确认派发给 Codex 施工',
            message: 'Gemini 已输出实施方案与接口契约。你可以直接修改下方派单指令后放行给 Codex，或提出意见让 Gemini 重出方案。',
            editableSpec: codexSpec,
          }, gen);

          if (decision.action === 'cancel' || decision.action === 'abort' || decision.action === 'steer' || !this.isExecutionActive(id, gen)) {
            return;
          }
          if (decision.action === 'replan') {
            currentPrompt = `${run.prompt}\n\n【人工拍板打回意见】\n${decision.feedback || '请重新梳理方案细节与边界。'}`;
            this.store.appendEvent(id, {
              source: 'system',
              kind: 'replan',
              text: '已收到打回意见，交回 Gemini 重新规划',
            });
            continue;
          }
          const editedByHuman = Boolean(
            decision.spec && decision.spec.trim() && decision.spec.trim() !== String(planRes.text || '').trim()
          );
          if (decision.spec && decision.spec.trim()) {
            codexSpec = decision.spec.trim();
          }
          approvedGateMeta = {
            gateId: decision.gateId || planGateId,
            revision: decision.revision ?? this.gateSequence,
            editedByHuman,
          };
          break;
        }

        const steerBeforeExec = this.consumePendingSteer(id);
        if (steerBeforeExec) {
          codexSpec = `${codexSpec}\n\n【运行中用户更新的最新目标（最高优先级）】\n${steerBeforeExec.prompt}`;
        }

        // Persist the exact approved contract (sha256 + gateId + full spec) so restarts & handoffs never confuse drafts with approved contracts
        const approvedSha = crypto.createHash('sha256').update(codexSpec, 'utf8').digest('hex').slice(0, 16);
        this.store.update(id, (r) => {
          r.approvedContract = {
            text: codexSpec,
            sha256: approvedSha,
            gateId: approvedGateMeta?.gateId || null,
            revision: approvedGateMeta?.revision ?? null,
            approvedAt: new Date().toISOString(),
            editedByHuman: Boolean(approvedGateMeta?.editedByHuman),
          };
        });

        const execRes = await this.stageCodexExec(this.store.get(id) || run, codexSpec, '', gen);
        if (!execRes.ok || !this.isExecutionActive(id, gen)) return;

        const steerBeforeReview = this.consumePendingSteer(id);
        if (steerBeforeReview) {
          const followSpec = `用户在刚才施工期间补充/修改了目标，请在当前代码改动基础上继续落实以下最新要求：\n${steerBeforeReview.prompt}`;
          const extraExec = await this.stageCodexExec(this.store.get(id) || run, followSpec, '', gen);
          if (!extraExec.ok || !this.isExecutionActive(id, gen)) return;
        }

        const reviewOk = await this.stageCodexReviewLoop(this.store.get(id) || run, true, gen);
        if (!reviewOk || !this.isExecutionActive(id, gen)) return;

        this.consumePendingSteer(id);
        const summaryRes = await this.stageGeminiSummary(this.store.get(id) || run, gen);
        if (!this.isExecutionActive(id, gen)) return;
        if (!summaryRes.ok) {
          // Do not wipe out already-verified Codex execution & Pre-CI pass just because prose summary failed
          this.store.update(id, (r) => {
            if (r.status !== 'cancelled') {
              r.status = 'completed';
              r.activeStage = 'done';
              if (!r.gemini.summaryText) {
                r.gemini.summaryText = '代码施工与 Pre-CI 审查均已完成，但最终人话汇总生成未成功；请直接核对右侧 Git Diff 与审查结论。';
              }
            }
          });
          this.store.appendEvent(id, {
            source: 'system',
            kind: 'warning',
            text: `05 交付汇报生成失败（${summaryRes.error || 'unknown'}），已保留施工成果与审查结论`,
          });
        }
      }

      const latest = this.store.get(id);
      if (latest && latest.status === 'running' && this.isExecutionActive(id, gen)) {
        this.store.update(id, (r) => {
          r.status = 'completed';
          r.activeStage = 'done';
          r.metrics.totalDurationMs = Date.now() - startedAt;
        });
        this.store.appendEvent(id, {
          source: 'system',
          kind: 'completed',
          text: `协同管线完成，总耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
        });
      }
    } finally {
      this.setActiveProcess(id, null, gen);
      this.releaseRunSlot(id, gen);
    }
  }

  resolveTimeoutPolicy(mode = 'none') {
    const clean = String(mode || 'none').trim();
    if (clean === 'idle-10m') return { timeoutMs: 0, idleTimeoutMs: 600_000 };
    if (clean === 'max-15m') return { timeoutMs: 900_000, idleTimeoutMs: 0 };
    if (clean === 'max-30m') return { timeoutMs: 1_800_000, idleTimeoutMs: 0 };
    return { timeoutMs: 0, idleTimeoutMs: 0 };
  }

  resolveSteerProvider(payload = {}) {
    const requestedModel = String(payload.geminiModel || '').trim();
    const parsedRef = parseProviderRef(requestedModel);
    const resolvedProviderId = String(payload.providerId || parsedRef?.providerId || '').trim();
    const resolvedProvider = resolvedProviderId && this.providerStore
      ? this.providerStore.get(resolvedProviderId)
      : null;
    const isCodexChat = requestedModel === 'codex:chat';
    if (!isCodexChat && (parsedRef || resolvedProviderId)) {
      if (!resolvedProvider) {
        throw new ValidationError('未找到指定的外部 Agent / API 接入，请先在「设置 → Agent 与 API 接入」中配置并启用');
      }
      if (!resolvedProvider.enabled) {
        throw new ValidationError(`接入「${resolvedProvider.name}」当前处于停用状态，请先启用后再运行`);
      }
    }
    return { requestedModel, parsedRef, resolvedProvider };
  }

  applyConfigOverrides(r, payload = {}, providerCtx = null) {
    if (!r.config) r.config = {};
    const { requestedModel, parsedRef, resolvedProvider } = providerCtx || this.resolveSteerProvider(payload);
    if (requestedModel) r.config.geminiModel = requestedModel;
    if (payload.codexModel !== undefined) r.config.codexModel = payload.codexModel;
    if (payload.codexEffort) r.config.codexEffort = payload.codexEffort;
    if (payload.codexHome !== undefined) r.config.codexHome = payload.codexHome;
    if (payload.sandbox) r.config.sandbox = payload.sandbox === 'read-only' ? 'read-only' : 'workspace-write';
    if (payload.allowCodexNetwork !== undefined) {
      r.config.allowCodexNetwork = Boolean(payload.allowCodexNetwork);
    }
    if (payload.timeoutMode !== undefined) {
      r.config.timeoutMode = String(payload.timeoutMode || 'none').trim() || 'none';
    }
    if (requestedModel || payload.providerId !== undefined) {
      r.config.providerId = resolvedProvider ? resolvedProvider.id : '';
      r.config.providerName = resolvedProvider ? resolvedProvider.name : '';
      r.config.providerProtocol = resolvedProvider ? resolvedProvider.protocol : '';
      r.config.providerKind = resolvedProvider ? resolvedProvider.kind : '';
      r.config.providerModel = resolvedProvider
        ? String(payload.providerModel || parsedRef?.model || resolvedProvider.defaultModel || '').trim()
        : '';
    }
  }

  consumePendingSteer(runId) {
    const run = this.store.get(runId);
    if (!run || !run.pendingSteer || !run.pendingSteer.prompt) return null;
    const queued = run.pendingSteer;
    this.store.update(runId, (r) => {
      if (!Array.isArray(r.goalHistory)) r.goalHistory = [];
      r.goalHistory.push({
        at: new Date().toISOString(),
        prevGoal: r.prompt || '',
        nextGoal: queued.prompt,
        strategy: 'next-step',
      });
      r.prompt = queued.prompt;
      r.pendingSteer = null;
      if (queued.overrides) {
        try {
          this.applyConfigOverrides(r, queued.overrides);
        } catch {
          // Keep current config if queued provider was removed
        }
      }
    });
    this.store.appendEvent(runId, {
      source: 'system',
      kind: 'steer_applied',
      text: `已切换至排队的新目标：${queued.prompt.slice(0, 120)}`,
    });
    return queued;
  }

  clearPendingSteer(runId) {
    const run = this.store.get(runId);
    if (!run) return false;
    if (!run.pendingSteer) return false;
    this.store.update(runId, (r) => {
      r.pendingSteer = null;
    });
    this.store.appendEvent(runId, {
      source: 'system',
      kind: 'steer_cleared',
      text: '已取消排队中的目标修改',
    });
    return true;
  }

  /**
   * Mid-run Interrupt & Goal Modification mechanism:
   * - strategy === 'interrupt' (default): immediately aborts the active CLI/API step (preserving partial output),
   *   records goalHistory, and pivots the same session/run directly onto the new goal.
   * - strategy === 'next-step': keeps the active step running without losing progress, queues the new goal,
   *   and automatically applies it as soon as the current step/turn completes.
   */
  async steerRun(runId, payload = {}) {
    const run = this.store.get(runId);
    if (!run) {
      const err = new ValidationError('找不到该运行记录');
      err.statusCode = 404;
      throw err;
    }
    const prompt = String(payload.prompt || '').trim();
    if (!prompt) {
      throw new ValidationError('请输入修改后的新目标或中途指令');
    }
    const strategy = payload.strategy === 'next-step' ? 'next-step' : 'interrupt';
    const providerCtx = this.resolveSteerProvider(payload);

    const isActive = run.status === 'running' || run.status === 'awaiting_approval';
    if (!isActive) {
      const updated = await this.continueChat(runId, payload);
      return { run: updated, action: 'continued' };
    }

    // Check workspace write-lock escalation BEFORE mutating state or bumping generation
    const useChatPivot = run.mode === 'agent-chat' || (Array.isArray(run.messages) && run.messages.length > 0);
    const targetMode = useChatPivot || run.activeStage === 'chat' ? 'agent-chat' : run.mode;
    const nextSandbox = payload.sandbox
      ? (payload.sandbox === 'read-only' ? 'read-only' : 'workspace-write')
      : (run.config?.sandbox || 'workspace-write');
    const nextProviderKind = (providerCtx.requestedModel || payload.providerId !== undefined)
      ? (providerCtx.resolvedProvider ? providerCtx.resolvedProvider.kind : '')
      : (run.config?.providerKind || '');
    const needsSteerWriteLock = !run.worktreePath && this.isMutatingExecution(
      targetMode,
      { sandbox: nextSandbox, providerKind: nextProviderKind, useWorktree: Boolean(run.worktreePath) },
      Boolean(run.isGitRepo)
    );
    const curSlot = this.activeRunSlots.get(runId);
    if (needsSteerWriteLock && !curSlot?.workspaceLockKey) {
      const steerLockKey = await resolveCanonicalWorkspaceKey(run.delivery?.repoRoot || run.workspaceDir);
      const freshRun = this.store.get(runId);
      if (!freshRun || (freshRun.status !== 'running' && freshRun.status !== 'awaiting_approval')) {
        const updated = await this.continueChat(runId, payload);
        return { run: updated, action: 'continued' };
      }
      this.escalateWorkspaceWriteLock(runId, steerLockKey, freshRun.workspaceDir);
    }

    if (strategy === 'next-step') {
      const queued = {
        id: `steer_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        prompt,
        strategy: 'next-step',
        createdAt: new Date().toISOString(),
        overrides: {
          geminiModel: payload.geminiModel,
          providerId: payload.providerId,
          providerModel: payload.providerModel,
          codexModel: payload.codexModel,
          codexEffort: payload.codexEffort,
          codexHome: payload.codexHome,
          sandbox: payload.sandbox,
          allowCodexNetwork: payload.allowCodexNetwork,
          timeoutMode: payload.timeoutMode,
        },
      };
      this.store.update(runId, (r) => {
        r.pendingSteer = queued;
      });
      this.store.appendEvent(runId, {
        source: 'system',
        kind: 'steer_queued',
        text: `已登记运行中目标修改（当前步完成后自动生效）：${prompt.slice(0, 120)}`,
      });
      return { run: this.store.get(runId), action: 'queued' };
    }

    // Immediate mid-run interrupt + pivot onto new goal
    const gen = this.nextGeneration(runId);

    const procEntry = this.activeProcesses.get(runId);
    if (procEntry) {
      abortActiveHandle(procEntry.handle || procEntry);
      this.activeProcesses.delete(runId);
    }

    const gate = this.pendingGates.get(runId);
    if (gate) {
      this.pendingGates.delete(runId);
      gate.resolve({ action: 'steer' });
    }

    this.store.update(runId, (r) => {
      if (!Array.isArray(r.goalHistory)) r.goalHistory = [];
      r.goalHistory.push({
        at: new Date().toISOString(),
        prevGoal: r.prompt || '',
        nextGoal: prompt,
        strategy: 'interrupt',
      });
      r.prompt = prompt;
      r.pendingSteer = null;
      r.gate = null;
      r.status = 'running';
      r.activeStage = useChatPivot ? 'chat' : 'steer';
      this.applyConfigOverrides(r, payload, providerCtx);

      if (r.gemini && r.gemini.status === 'running') r.gemini.status = 'interrupted';
      if (r.codex && r.codex.status === 'running') r.codex.status = 'interrupted';

      if (Array.isArray(r.messages)) {
        for (const msg of r.messages) {
          if (!msg || typeof msg !== 'object') continue;
          if (msg.status === 'running') {
            msg.status = 'interrupted';
            msg.interruptedBySteer = true;
            msg.liveStep = null;
            if (!msg.error) msg.error = '已被中途打断并切换至新目标';
          }
          if (Array.isArray(msg.trace)) {
            for (const step of msg.trace) {
              if (step && step.status === 'running') step.status = 'cancelled';
            }
          }
        }
      }
    });

    // Rebind active concurrency slot to the newly bumped generation so interrupted old run's finally doesn't drop it
    this.rebindRunSlotGen(runId, gen);

    this.store.appendEvent(runId, {
      source: 'system',
      kind: 'steer',
      text: `已中途打断当前执行，并立即切换至新目标：${prompt.slice(0, 120)}`,
    });

    if (useChatPivot) {
      this.executeChatTurn(runId, prompt, gen, {
        steered: true,
        steerReason: 'interrupt',
      }).catch((err) => {
        if (!this.isExecutionActive(runId, gen)) return;
        this.store.update(runId, (r) => {
          if (r.status !== 'cancelled') {
            r.status = 'failed';
            r.activeStage = 'failed';
          }
          const last = Array.isArray(r.messages) ? r.messages[r.messages.length - 1] : null;
          if (last && last.role === 'assistant' && last.status === 'running') {
            last.status = 'failed';
            last.liveStep = null;
            last.error = err.message;
          }
        });
      });
    } else {
      const latestRun = this.store.get(runId);
      this.executePipeline(latestRun, gen).catch((err) => {
        if (!this.isExecutionActive(runId, gen)) return;
        this.store.update(runId, (r) => {
          if (r.status !== 'cancelled') {
            r.status = 'failed';
            r.activeStage = 'failed';
          }
        });
        this.store.appendEvent(runId, {
          source: 'system',
          kind: 'error',
          text: `管线改目标重跑异常：${err.message}`,
        });
      });
    }

    return { run: this.store.get(runId), action: 'interrupted' };
  }

  async continueChat(runId, payload = {}) {
    const run = this.store.get(runId);
    if (!run) {
      const err = new ValidationError('找不到该对话会话');
      err.statusCode = 404;
      throw err;
    }
    if (run.status === 'running' || run.status === 'awaiting_approval') {
      const err = new ValidationError('当前回复仍在生成中，请等待完成或先点击停止');
      err.statusCode = 409;
      throw err;
    }

    const prompt = String(payload.prompt || '').trim();
    if (!prompt) {
      throw new ValidationError('请输入要发送的消息内容');
    }

    const explicitResumeThreadId = String(payload.resumeThreadId || '').trim();
    const forceCodexResume = Boolean(explicitResumeThreadId || payload.forceCodexResume);
    const requestedModel = forceCodexResume
      ? 'codex:chat'
      : String(payload.geminiModel || (run.mode === 'codex-exec' ? 'codex:chat' : '')).trim();

    // Allow switching active engine/model mid-conversation cleanly
    const parsedRef = parseProviderRef(requestedModel);
    const resolvedProviderId = forceCodexResume
      ? ''
      : String(payload.providerId || parsedRef?.providerId || '').trim();
    const resolvedProvider = resolvedProviderId && this.providerStore
      ? this.providerStore.get(resolvedProviderId)
      : null;

    const isSwitchingToCodex = requestedModel === 'codex:chat';
    if (!isSwitchingToCodex && (parsedRef || resolvedProviderId)) {
      if (!resolvedProvider) {
        throw new ValidationError('未找到指定的外部 Agent / API 接入，请先在「设置 → Agent 与 API 接入」中配置并启用');
      }
      if (!resolvedProvider.enabled) {
        throw new ValidationError(`接入「${resolvedProvider.name}」当前处于停用状态，请先启用后再运行`);
      }
    }

    const nextSandbox = payload.sandbox
      ? (payload.sandbox === 'read-only' ? 'read-only' : 'workspace-write')
      : (run.config?.sandbox || 'workspace-write');
    const nextProviderKind = (requestedModel || payload.providerId !== undefined)
      ? (resolvedProvider ? resolvedProvider.kind : '')
      : (run.config?.providerKind || '');
    const needsChatLock = !run.worktreePath && this.isMutatingExecution('agent-chat', {
      sandbox: nextSandbox,
      providerKind: nextProviderKind,
      useWorktree: Boolean(run.worktreePath),
    }, Boolean(run.isGitRepo));
    const chatLockKey = needsChatLock
      ? await resolveCanonicalWorkspaceKey(run.delivery?.repoRoot || run.workspaceDir)
      : '';

    // Re-verify run idle state synchronously after async realpath to close TOCTOU race
    const freshRun = this.store.get(runId);
    if (!freshRun || freshRun.status === 'running' || freshRun.status === 'awaiting_approval' || this.activeRunSlots.has(runId)) {
      const err = new ValidationError('当前回复仍在生成中，请等待完成或先点击停止');
      err.statusCode = 409;
      err.code = 'run_active';
      throw err;
    }

    const gen = this.nextGeneration(runId);
    this.acquireRunSlot(runId, gen, { workspaceLockKey: chatLockKey, workspaceDir: freshRun.workspaceDir });

    this.store.update(runId, (r) => {
      if (!r.config) r.config = {};
      if (!r.codex) r.codex = { status: 'idle', execText: '', reviewText: '', diff: '', diffStat: '', threadId: '', durationMs: 0, error: null };
      if (!r.gemini) r.gemini = { status: 'idle', planText: '', summaryText: '', copyText: '', conversationId: '', durationMs: 0, error: null };
      if (!r.metrics) r.metrics = { geminiTokens: 0, codexTokens: 0, totalDurationMs: 0 };

      if (requestedModel) r.config.geminiModel = requestedModel;
      if (payload.codexModel !== undefined) r.config.codexModel = payload.codexModel;
      if (payload.codexEffort) r.config.codexEffort = payload.codexEffort;
      if (payload.codexHome !== undefined) r.config.codexHome = payload.codexHome;
      if (payload.sandbox) r.config.sandbox = payload.sandbox === 'read-only' ? 'read-only' : 'workspace-write';
      if (payload.allowCodexNetwork !== undefined) {
        r.config.allowCodexNetwork = Boolean(payload.allowCodexNetwork);
      }
      if (payload.timeoutMode !== undefined) {
        r.config.timeoutMode = String(payload.timeoutMode || 'none').trim() || 'none';
      }
      if (Array.isArray(payload.selectedRulePaths)) {
        r.config.selectedRulePaths = payload.selectedRulePaths.slice(0, 12);
      }
      if (explicitResumeThreadId) {
        r.codex.threadId = explicitResumeThreadId;
      }
      if (requestedModel || payload.providerId !== undefined) {
        r.config.providerId = resolvedProvider ? resolvedProvider.id : '';
        r.config.providerName = resolvedProvider ? resolvedProvider.name : '';
        r.config.providerProtocol = resolvedProvider ? resolvedProvider.protocol : '';
        r.config.providerKind = resolvedProvider ? resolvedProvider.kind : '';
        r.config.providerModel = resolvedProvider
          ? String(payload.providerModel || parsedRef?.model || resolvedProvider.defaultModel || '').trim()
          : '';
      }
      r.status = 'running';
      r.activeStage = 'chat';
    });

    this.executeChatTurn(runId, prompt, gen, {
      explicitResumeThreadId,
      forceCodexResume,
    }).catch((err) => {
      if (!this.isExecutionActive(runId, gen)) return;
      this.store.update(runId, (r) => {
        if (r.status !== 'cancelled') {
          r.status = 'failed';
          r.activeStage = 'failed';
        }
        const last = Array.isArray(r.messages) ? r.messages[r.messages.length - 1] : null;
        if (last && last.role === 'assistant' && last.status === 'running') {
          last.status = 'failed';
          last.liveStep = null;
          last.error = err.message;
          if (Array.isArray(last.trace)) {
            last.trace.forEach((t) => {
              if (t && t.status === 'running') t.status = 'error';
            });
          }
        }
      });
    });

    return this.store.get(runId);
  }

  buildChatContextPrompt(priorMessages, latestPrompt, run = null, opts = {}) {
    if (
      run &&
      (run.approvedContract ||
        run.delivery?.candidateTreeOid ||
        run.delivery?.commitSha ||
        (Array.isArray(priorMessages) && priorMessages.length > 6) ||
        opts.crossEngine)
    ) {
      try {
        // Spend the full 16KB portable handoff budget strictly on historical context,
        // then append the complete, untruncated current turn request separately!
        const { markdown } = buildPortableHandoff(
          { ...run, messages: priorMessages || run.messages || [] },
          {
            maxBytes: opts.maxBytes || 16_000,
            latestPrompt: '',
            targetEngine: opts.targetEngine || '',
          }
        );
        const cleanLatest = String(latestPrompt || '').trim();
        return cleanLatest
          ? `${markdown}\n\n【当前待办最新请求】\n${cleanLatest}`
          : markdown;
      } catch {
        // Fall back to compact inline context if handoff builder throws
      }
    }
    const contextChunks = [];
    if (run && run.mode !== 'agent-chat') {
      if (run.prompt) {
        contextChunks.push(`用户（初始任务）：${String(run.prompt).slice(0, 1200)}`);
      }
      if (run.gemini?.planText) {
        contextChunks.push(`规划输出摘要：${String(run.gemini.planText).slice(0, 1600)}`);
      }
      if (run.codex?.execText) {
        contextChunks.push(`Codex 执行回报摘要：${String(run.codex.execText).slice(0, 1600)}`);
      }
      if (run.gemini?.summaryText) {
        contextChunks.push(`阶段总结：${String(run.gemini.summaryText).slice(0, 1200)}`);
      }
    }
    const recent = (priorMessages || [])
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content && m.status !== 'failed')
      .slice(-10);
    recent.forEach((m) => {
      contextChunks.push(`${m.role === 'user' ? '用户' : '助手'}：${m.content}`);
    });
    if (contextChunks.length === 0) return latestPrompt;
    return `【本会话之前的对话与上下文】\n${contextChunks.join('\n\n')}\n\n【用户最新消息】\n${latestPrompt}`;
  }

  async executeChatTurn(runId, userPrompt, gen = null, turnOpts = {}) {
    const run = this.store.get(runId);
    if (!run || !this.isExecutionActive(runId, gen)) return;
    const startedAt = Date.now();

    const explicitResumeThreadId = String(turnOpts.explicitResumeThreadId || '').trim();
    const isCodexChat = Boolean(turnOpts.forceCodexResume || explicitResumeThreadId) || run.config.geminiModel === 'codex:chat';
    const provider = !isCodexChat && run.config.providerId && this.providerStore
      ? this.providerStore.get(run.config.providerId)
      : null;

    const engineName = isCodexChat
      ? 'Codex'
      : provider
        ? provider.name
        : 'Gemini';
    const engineModel = isCodexChat
      ? (run.config.codexModel || 'codex-default')
      : provider
        ? (run.config.providerModel || provider.defaultModel || provider.protocol)
        : (run.config.geminiModel || 'gemini-4-neon-high');

    const priorMessages = Array.isArray(run.messages) ? run.messages.slice() : [];
    const userMsgId = `msg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const asstMsgId = `msg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

    this.store.update(runId, (r) => {
      if (!Array.isArray(r.messages)) r.messages = [];
      r.status = 'running';
      r.activeStage = 'chat';
      r.messages.push({
        id: userMsgId,
        role: 'user',
        content: userPrompt,
        status: 'done',
        steered: Boolean(turnOpts.steered),
        steerReason: turnOpts.steerReason || '',
        createdAt: new Date().toISOString(),
      });
      r.messages.push({
        id: asstMsgId,
        role: 'assistant',
        content: '',
        thinkingText: '',
        trace: [],
        thinkingTokens: 0,
        status: 'running',
        engine: engineName,
        model: engineModel,
        durationMs: 0,
        tokens: 0,
        error: null,
        createdAt: new Date().toISOString(),
      });
      r.gemini.status = isCodexChat ? r.gemini.status : 'running';
      if (isCodexChat) r.codex.status = 'running';
    });

    const isReadOnly = run.config.sandbox === 'read-only';
    const systemPrompt = [
      '你是 TENON（榫）工作台中的本地开发 Agent，正在与用户进行自然、高效的多轮对话。',
      `当前工作目录：${run.effectiveWorkDir}${run.isGitRepo && run.branch ? `（Git 分支：${run.branch}）` : ''}。`,
      '对话原则：',
      '- 像真实的编程 Agent 一样直接、简洁、自然地回答；寒暄或简单问题一两句直答，绝不主动展开冗长的“实施方案 / 巡检报告 / 验收清单”。',
      isReadOnly
        ? '- 当前处于只读对话护栏：仅做只读问答与分析，不修改文件、不执行写操作命令。'
        : '- 当用户明确让你检查 git / gh 状态、查看文件或执行工作区操作时，可以直接调用沙箱内可用工具完成并简明回报真实结果。',
    ].join('\n');

    const updateAssistant = (mutator) => {
      if (!this.isExecutionActive(runId, gen)) return;
      this.store.update(runId, (r) => {
        if (!this.isExecutionActive(runId, gen)) return;
        const msg = (r.messages || []).find((m) => m.id === asstMsgId);
        if (msg && msg.status !== 'cancelled') mutator(msg, r);
      });
    };

    const upsertTraceItem = (msg, item) => {
      if (!Array.isArray(msg.trace)) msg.trace = [];
      const idx = msg.trace.findIndex((t) => t.id === item.id);
      if (idx >= 0) {
        msg.trace[idx] = { ...msg.trace[idx], ...item };
      } else {
        msg.trace.push(item);
        if (msg.trace.length > 36) msg.trace = msg.trace.slice(-36);
      }
    };

    const handleChatTraceEvent = (ev) => {
      if (!ev || !ev.kind || !this.isExecutionActive(runId, gen)) return;
      if (ev.kind === 'init') {
        if (ev.source === 'codex' && ev.threadId) {
          this.store.update(runId, (r) => {
            if (this.isExecutionActive(runId, gen)) {
              r.codex.threadId = ev.threadId;
            }
          });
        } else if (ev.source === 'gemini' && ev.conversationId) {
          this.store.update(runId, (r) => {
            if (this.isExecutionActive(runId, gen)) {
              r.gemini.conversationId = ev.conversationId;
            }
          });
        }
        return;
      }
      if (ev.kind === 'reasoning' && ev.text) {
        updateAssistant((m) => {
          const id = ev.itemId ? `reason_${ev.itemId}` : (ev.stepIndex != null ? `reason_${ev.stepIndex}` : 'reason_stream');
          if (ev.source === 'codex') {
            upsertTraceItem(m, {
              id,
              kind: 'thinking',
              title: '推理思考',
              detail: ev.text.split(/\r?\n/)[0].slice(0, 120),
              body: ev.text.slice(0, 4000),
              status: 'done',
            });
            m.thinkingText = (m.thinkingText ? `${m.thinkingText}\n` : '') + ev.text;
          } else {
            m.thinkingText = `${m.thinkingText || ''}${ev.text}`.slice(-8000);
            upsertTraceItem(m, {
              id,
              kind: 'thinking',
              title: '推理思考',
              detail: m.thinkingText.trim().split(/\r?\n/)[0].slice(0, 120),
              body: m.thinkingText.slice(-4000),
              status: ev.state === 'DONE' ? 'done' : 'running',
            });
          }
        });
      } else if (ev.kind === 'thinking_step') {
        updateAssistant((m) => {
          const tok = Number(ev.thinkingTokens) || 0;
          const durMs = Number(ev.durationMs) || 0;
          if (tok) m.thinkingTokens = (Number(m.thinkingTokens) || 0) + tok;
          const bits = [];
          if (tok > 0) bits.push(`${tok} thinking tokens`);
          if (durMs > 0) bits.push(`${(durMs / 1000).toFixed(1)}s`);
          upsertTraceItem(m, {
            id: `think_step_${ev.stepIndex ?? Date.now()}`,
            kind: 'thinking',
            title: '深度思考',
            detail: bits.join(' · ') || '已完成推理',
            thinkingTokens: tok,
            durationMs: durMs,
            status: 'done',
          });
        });
      } else if (ev.kind === 'tool') {
        updateAssistant((m) => {
          const id = ev.itemId ? `tool_${ev.itemId}` : `tool_${ev.stepIndex ?? Date.now()}`;
          const paramPreview = ev.params && Object.keys(ev.params).length
            ? JSON.stringify(ev.params, null, 2).slice(0, 800)
            : '';
          const bodyParts = [];
          if (paramPreview) bodyParts.push(`参数:\n${paramPreview}`);
          if (ev.output) bodyParts.push(`输出:\n${ev.output}`);
          upsertTraceItem(m, {
            id,
            kind: 'tool',
            title: ev.toolName || 'tool',
            detail: ev.summary || ev.toolName || '',
            body: bodyParts.join('\n\n'),
            durationMs: Number(ev.durationMs) || 0,
            status: ev.state === 'error' ? 'error' : ev.state === 'done' ? 'done' : 'running',
          });
          m.liveStep = ev.state === 'running' ? (ev.toolName || 'tool') : null;
        });
      } else if (ev.kind === 'tool_result' && ev.itemId) {
        updateAssistant((m) => {
          const id = `tool_${ev.itemId}`;
          const existing = (m.trace || []).find((t) => t.id === id);
          const prevBody = existing?.body ? `${existing.body}\n\n` : '';
          upsertTraceItem(m, {
            id,
            kind: 'tool',
            title: existing?.title || 'tool',
            detail: existing?.detail || '',
            body: ev.output ? `${prevBody}输出:\n${ev.output}` : (existing?.body || ''),
            status: ev.state === 'error' ? 'error' : 'done',
          });
          m.liveStep = null;
        });
      } else if (ev.kind === 'command') {
        updateAssistant((m) => {
          const id = ev.itemId ? `cmd_${ev.itemId}` : `cmd_${String(ev.command || '').slice(0, 40)}`;
          const failed = ev.status === 'failed' || ev.status === 'declined' || (ev.exitCode != null && ev.exitCode > 0);
          const done = failed || ev.status === 'completed' || ev.status === 'item.completed' || ev.exitCode != null;
          upsertTraceItem(m, {
            id,
            kind: 'tool',
            title: 'run_command',
            detail: ev.command || 'command',
            body: ev.output || '',
            exitCode: ev.exitCode ?? null,
            status: failed ? 'error' : done ? 'done' : 'running',
          });
          m.liveStep = done ? null : 'run_command';
        });
      } else if (ev.kind === 'file_change') {
        updateAssistant((m) => {
          const id = ev.itemId ? `fc_${ev.itemId}` : `fc_${Date.now()}`;
          const files = (ev.changes || []).map((c) => `${c.kind || 'edit'} ${c.path || ''}`.trim());
          upsertTraceItem(m, {
            id,
            kind: 'file_change',
            title: 'file_change',
            detail: files.slice(0, 3).join(', ') || '工作区文件变更',
            body: files.join('\n'),
            status: 'done',
          });
        });
      } else if (ev.kind === 'step' && ev.stepType) {
        updateAssistant((m) => {
          m.liveStep = ev.state === 'DONE' ? null : ev.stepType;
        });
      }
    };

    try {
      let res;
      const engineKey = isCodexChat ? 'codex' : provider ? `provider:${provider.id}` : 'gemini';
      const sameEngineAsLast = !run.lastChatEngine || run.lastChatEngine === engineKey;
      const priorLastAsst = [...priorMessages].reverse().find((m) => m.role === 'assistant');
      const lastTurnIncomplete = Boolean(priorLastAsst && priorLastAsst.status !== 'done');
      const agyFlagMode = isReadOnly ? 'plan' : 'sandbox';
      const codexSandbox = run.config.sandbox || 'workspace-write';
      const { timeoutMs, idleTimeoutMs } = this.resolveTimeoutPolicy(run.config?.timeoutMode);

      const effectiveTurnPrompt = turnOpts.steered && turnOpts.steerReason === 'interrupt'
        ? `【中途打断 · 目标已调整】用户刚才中途打断了上一条未完成的输出，并改为以下新目标，请直接按新目标响应：\n${userPrompt}`
        : userPrompt;

      if (isCodexChat) {
        const targetCodexThreadId = explicitResumeThreadId || run.codex?.threadId || '';
        const canResume = Boolean(targetCodexThreadId) && (
          Boolean(explicitResumeThreadId || turnOpts.forceCodexResume) ||
          (
            sameEngineAsLast &&
            !lastTurnIncomplete &&
            (!run.codex?.lastSandbox || run.codex.lastSandbox === codexSandbox)
          )
        );
        const promptForCodex = canResume
          ? effectiveTurnPrompt
          : `${systemPrompt}\n\n${this.buildChatContextPrompt(priorMessages, effectiveTurnPrompt, run)}`;
        res = await runCodex({
          prompt: promptForCodex,
          cwd: run.effectiveWorkDir || run.workspaceDir,
          model: run.config.codexModel,
          reasoningEffort: run.config.codexEffort || 'medium',
          sandbox: codexSandbox,
          allowCodexNetwork: Boolean(run.config.allowCodexNetwork),
          isGitRepo: run.isGitRepo,
          resumeThreadId: canResume ? targetCodexThreadId : '',
          codexHome: run.config.codexHome,
          timeoutMs,
          idleTimeoutMs,
          onProcess: (p) => this.setActiveProcess(runId, p, gen),
          onDelta: (_delta, full) => {
            updateAssistant((m) => {
              m.content = full;
              m.liveStep = null;
            });
          },
          onEvent: (ev) => {
            if (!this.isExecutionActive(runId, gen)) return;
            this.store.appendEvent(runId, ev);
            handleChatTraceEvent(ev);
          },
        });
      } else if (provider && provider.enabled) {
        const contextualPrompt = this.buildChatContextPrompt(priorMessages, effectiveTurnPrompt, run, {
          crossEngine: !sameEngineAsLast,
          targetEngine: provider.name,
        });
        let effectiveSystemPrompt = systemPrompt;
        if (provider.kind === 'api' && Array.isArray(run.config?.selectedRulePaths) && run.config.selectedRulePaths.length > 0) {
          const ruleInj = await resolveSelectedRepoRulesForPrompt(
            run.effectiveWorkDir || run.workspaceDir,
            run.config.selectedRulePaths,
            24_000,
            { requireShaPin: true, requireWorkspaceBinding: true }
          ).catch(() => ({ promptBlock: '', skippedChanged: [], skippedOverBudget: [] }));
          if (ruleInj.promptBlock) {
            effectiveSystemPrompt = `${systemPrompt}\n\n${ruleInj.promptBlock}`;
          }
          if (ruleInj.skippedChanged?.length > 0 || ruleInj.skippedOverBudget?.length > 0) {
            const notes = [];
            if (ruleInj.skippedChanged?.length > 0) {
              notes.push(`预览后内容已变更而跳过：${ruleInj.skippedChanged.map((x) => x.relPath).join(', ')}`);
            }
            if (ruleInj.skippedOverBudget?.length > 0) {
              notes.push(`超出 24KB 规则注入预算而跳过：${ruleInj.skippedOverBudget.map((x) => x.relPath).join(', ')}`);
            }
            this.store.appendEvent(runId, {
              source: 'system',
              kind: 'rule_notice',
              text: `仓库规则注入提示：${notes.join('；')}`,
            });
          }
        }
        res = await runProvider(provider, {
          prompt: contextualPrompt,
          systemPrompt: effectiveSystemPrompt,
          model: run.config.providerModel || provider.defaultModel,
          cwd: run.effectiveWorkDir || run.workspaceDir,
          timeoutMs,
          onProcess: (p) => this.setActiveProcess(runId, p, gen),
          onReasoning: (_chunk, fullReasoning) => {
            updateAssistant((m) => {
              m.thinkingText = String(fullReasoning || '').slice(-8000);
              upsertTraceItem(m, {
                id: 'reason_stream',
                kind: 'thinking',
                title: '推理思考',
                detail: m.thinkingText.trim().split(/\r?\n/)[0].slice(0, 120) || '正在推演...',
                body: m.thinkingText.slice(-4000),
                status: 'running',
              });
            });
          },
          onDelta: (_delta, full) => {
            updateAssistant((m) => {
              m.content = full;
              m.liveStep = null;
              const rs = (m.trace || []).find((t) => t.id === 'reason_stream');
              if (rs && rs.status === 'running') rs.status = 'done';
            });
          },
          onEvent: (ev) => {
            if (!this.isExecutionActive(runId, gen)) return;
            this.store.appendEvent(runId, {
              ...ev,
              source: ev.source === 'provider' ? 'gemini' : (ev.source || 'gemini'),
            });
            if (ev.kind !== 'reasoning') handleChatTraceEvent(ev);
          },
        });
      } else {
        const canResumeAgy =
          sameEngineAsLast &&
          !lastTurnIncomplete &&
          Boolean(run.gemini?.conversationId) &&
          run.gemini?.lastFlagMode === agyFlagMode;
        const promptForAgy = canResumeAgy
          ? effectiveTurnPrompt
          : `${systemPrompt}\n\n${this.buildChatContextPrompt(priorMessages, effectiveTurnPrompt, run)}`;
        res = await runAgy({
          prompt: promptForAgy,
          model: run.config.geminiModel,
          cwd: run.effectiveWorkDir || run.workspaceDir,
          mode: isReadOnly ? 'plan' : '',
          sandbox: !isReadOnly,
          conversationId: canResumeAgy ? run.gemini.conversationId : '',
          timeoutMs,
          idleTimeoutMs,
          onProcess: (p) => this.setActiveProcess(runId, p, gen),
          onDelta: (_delta, full) => {
            updateAssistant((m) => {
              m.content = full;
              m.liveStep = null;
            });
          },
          onEvent: (ev) => {
            if (!this.isExecutionActive(runId, gen)) return;
            this.store.appendEvent(runId, ev);
            handleChatTraceEvent(ev);
          },
        });
      }

      this.setActiveProcess(runId, null, gen);
      if (!this.isExecutionActive(runId, gen)) return;

      const tok = res.usage?.total_tokens
        || ((res.usage?.input_tokens || 0) + (res.usage?.output_tokens || 0))
        || 0;
      const finalThinkingTok = Number(res.usage?.thinking_tokens || 0);

      this.store.update(runId, (r) => {
        if (!this.isExecutionActive(runId, gen)) return;
        if (res.ok) r.lastChatEngine = engineKey;
        const msg = (r.messages || []).find((m) => m.id === asstMsgId);
        if (msg && msg.status !== 'cancelled') {
          msg.status = res.ok ? 'done' : 'failed';
          msg.content = res.text || msg.content;
          msg.liveStep = null;
          msg.durationMs = res.durationMs || (Date.now() - startedAt);
          msg.tokens = tok;
          if (finalThinkingTok > (Number(msg.thinkingTokens) || 0)) {
            msg.thinkingTokens = finalThinkingTok;
          }
          if (Array.isArray(msg.trace)) {
            msg.trace.forEach((t) => {
              if (t && t.status === 'running') t.status = res.ok ? 'done' : 'error';
            });
          }
          msg.error = res.error || null;
        }

        if (isCodexChat) {
          r.codex.status = res.ok ? 'done' : 'failed';
          r.codex.threadId = res.threadId || r.codex.threadId;
          if (res.ok) r.codex.lastSandbox = codexSandbox;
          r.codex.durationMs += res.durationMs || 0;
          if (tok) r.metrics.codexTokens += tok;
        } else {
          r.gemini.status = res.ok ? 'done' : 'failed';
          if (res.ok) {
            r.gemini.conversationId = res.conversationId || r.gemini.conversationId;
            r.gemini.lastFlagMode = agyFlagMode;
          }
          r.gemini.durationMs += res.durationMs || 0;
          if (tok) r.metrics.geminiTokens += tok;
        }

        r.metrics.totalDurationMs += res.durationMs || (Date.now() - startedAt);
        const hasQueuedSteer = Boolean(r.pendingSteer && r.pendingSteer.prompt);
        if (r.status !== 'cancelled') {
          if (hasQueuedSteer) {
            r.status = 'running';
            r.activeStage = 'chat';
          } else {
            r.status = res.ok ? 'completed' : 'failed';
            r.activeStage = res.ok ? 'done' : 'failed';
          }
        }
      });

      // If Codex ran with workspace-write in chat mode, refresh live diff & candidate tree (invalidating stale reviewedTreeOid on change)
      if (isCodexChat && res.ok && run.isGitRepo && this.isExecutionActive(runId, gen)) {
        const [diffInfo, cand] = await Promise.all([
          getWorkspaceDiff(run.effectiveWorkDir).catch(() => null),
          !isReadOnly
            ? captureCandidateTree(run.effectiveWorkDir, { pinRunId: runId, pinSlot: 'candidate' }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (this.isExecutionActive(runId, gen)) {
          this.store.update(runId, (r) => {
            if (diffInfo?.ok) {
              r.codex.diff = diffInfo.diff || '';
              r.codex.diffStat = diffInfo.stat || '';
            }
            if (cand?.ok && r.delivery) {
              r.delivery.candidateTreeOid = cand.treeOid;
              r.delivery.candidateFiles = cand.files || [];
              // Keep `r.delivery.reviewedTreeOid` intact so any post-review modification triggers `tree_drift`!
            }
          });
        }
      }

      // Auto-trigger queued mid-run goal modification seamlessly once this turn finishes
      if (this.isExecutionActive(runId, gen)) {
        const queuedSteer = this.consumePendingSteer(runId);
        if (queuedSteer) {
          await this.executeChatTurn(runId, queuedSteer.prompt, gen, {
            steered: true,
            steerReason: 'next-step',
            _isNested: true,
          });
        }
      }
    } finally {
      this.setActiveProcess(runId, null, gen);
      if (!turnOpts._isNested) {
        this.releaseRunSlot(runId, gen);
      }
    }
  }

  async invokePrimaryEngine(run, { prompt, systemPrompt = '', onDelta, gen = null }) {
    const id = run.id;
    const safeDelta = (delta, full) => {
      if (!this.isExecutionActive(id, gen)) return;
      if (onDelta) onDelta(delta, full);
    };

    const { timeoutMs, idleTimeoutMs } = this.resolveTimeoutPolicy(run.config?.timeoutMode);
    const providerId = run.config.providerId;
    if (providerId && this.providerStore) {
      const provider = this.providerStore.get(providerId);
      if (provider && provider.enabled) {
        let effectiveSys = systemPrompt;
        if (provider.kind === 'api' && Array.isArray(run.config?.selectedRulePaths) && run.config.selectedRulePaths.length > 0) {
          const ruleInj = await resolveSelectedRepoRulesForPrompt(
            run.effectiveWorkDir,
            run.config.selectedRulePaths,
            24_000,
            { requireShaPin: true, requireWorkspaceBinding: true }
          ).catch(() => ({ promptBlock: '', skippedChanged: [], skippedOverBudget: [] }));
          if (ruleInj.promptBlock) {
            effectiveSys = effectiveSys ? `${effectiveSys}\n\n${ruleInj.promptBlock}` : ruleInj.promptBlock;
          }
          if (ruleInj.skippedChanged?.length > 0 || ruleInj.skippedOverBudget?.length > 0) {
            const notes = [];
            if (ruleInj.skippedChanged?.length > 0) {
              notes.push(`预览后内容已变更而跳过：${ruleInj.skippedChanged.map((x) => x.relPath).join(', ')}`);
            }
            if (ruleInj.skippedOverBudget?.length > 0) {
              notes.push(`超出 24KB 规则注入预算而跳过：${ruleInj.skippedOverBudget.map((x) => x.relPath).join(', ')}`);
            }
            this.store.appendEvent(id, {
              source: 'system',
              kind: 'rule_notice',
              text: `仓库规则注入提示：${notes.join('；')}`,
            });
          }
        }
        return runProvider(provider, {
          prompt,
          systemPrompt: effectiveSys,
          model: run.config.providerModel || provider.defaultModel,
          cwd: run.effectiveWorkDir,
          timeoutMs,
          onProcess: (p) => this.setActiveProcess(id, p, gen),
          onDelta: safeDelta,
          onEvent: (ev) => {
            if (!this.isExecutionActive(id, gen)) return;
            this.store.appendEvent(id, {
              ...ev,
              source: ev.source === 'provider' ? 'gemini' : (ev.source || 'gemini'),
            });
          },
        });
      }
    }

    return runAgy({
      prompt: systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt,
      model: run.config.geminiModel,
      cwd: run.effectiveWorkDir,
      mode: 'plan',
      timeoutMs,
      idleTimeoutMs,
      onProcess: (p) => this.setActiveProcess(id, p, gen),
      onDelta: safeDelta,
      onEvent: (ev) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.appendEvent(id, ev);
        if (ev?.source === 'gemini' && ev.kind === 'init' && ev.conversationId) {
          this.store.update(id, (r) => {
            if (this.isExecutionActive(id, gen)) {
              r.gemini.conversationId = ev.conversationId;
            }
          });
        }
      },
    });
  }

  async stageCustomAgent(run, gen = null) {
    const id = run.id;
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const provider = this.providerStore?.get(run.config.providerId);
    const engineLabel = provider
      ? `${provider.name}${run.config.providerModel ? ` (${run.config.providerModel})` : ''}`
      : '外部 Agent';

    this.store.update(id, (r) => {
      r.activeStage = 'plan';
      r.gemini.status = 'running';
      r.gemini.error = null;
      r.gemini.planText = '';
    });
    this.store.appendEvent(id, {
      source: 'gemini',
      kind: 'stage',
      text: `启动外部接入引擎 · ${engineLabel} [${provider?.protocol || 'custom'}]`,
    });

    const wsContext = await inspectWorkspace(run.effectiveWorkDir).catch(() => null);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const dirSummary = wsContext?.topFiles?.length
      ? wsContext.topFiles.slice(0, 20).map((f) => `${f.type === 'dir' ? '[DIR]' : '[FILE]'} ${f.name}`).join(', ')
      : '';
    const systemPrompt = dirSummary
      ? `你正在 TENON（榫）多模型协同工作台中运行。当前工作目录：${run.effectiveWorkDir}；顶层结构：${dirSummary}。请用清晰、准确、无废话的中文作答。`
      : `你正在 TENON（榫）多模型协同工作台中运行。当前工作目录：${run.effectiveWorkDir}。请用清晰、准确、无废话的中文作答。`;

    const res = await this.invokePrimaryEngine(run, {
      prompt: run.prompt,
      systemPrompt,
      gen,
      onDelta: (_delta, full) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.update(id, (r) => {
          r.gemini.planText = full;
        });
      },
    });

    this.setActiveProcess(id, null, gen);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    this.store.update(id, (r) => {
      r.gemini.status = res.ok ? 'done' : 'failed';
      r.gemini.planText = res.text || r.gemini.planText;
      r.gemini.durationMs += res.durationMs || 0;
      r.gemini.usage = res.usage || null;
      r.gemini.error = res.error || null;
      if (res.usage) {
        const tok = res.usage.total_tokens || ((res.usage.input_tokens || 0) + (res.usage.output_tokens || 0));
        if (tok) r.metrics.geminiTokens += tok;
      }
      if (!res.ok && r.status !== 'cancelled') {
        r.status = 'failed';
        r.activeStage = 'failed';
      }
    });
    return res;
  }

  async stageGeminiPlan(run, promptOverride = null, gen = null) {
    const id = run.id;
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const task = promptOverride || run.prompt;
    const plannerLabel = run.config.providerName
      ? `${run.config.providerName} (${run.config.providerModel || 'default'})`
      : `Gemini (${run.config.geminiModel})`;
    this.store.update(id, (r) => {
      r.activeStage = 'plan';
      r.gemini.status = 'running';
      r.gemini.error = null;
      r.gemini.planText = '';
    });
    this.store.appendEvent(id, {
      source: 'gemini',
      kind: 'stage',
      text: `01 启动 ${plannerLabel} 进行需求拆解与独立规划（只读）`,
    });

    const wsContext = await inspectWorkspace(run.effectiveWorkDir).catch(() => null);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const dirSummary = wsContext?.topFiles?.length
      ? wsContext.topFiles.slice(0, 24).map((f) => `${f.type === 'dir' ? '[DIR]' : '[FILE]'} ${f.name}`).join(', ')
      : '（无顶层文件概览）';

    const structuredPrompt = [
      '你是 TENON（榫）多模型协同工作台的【总指挥与架构规划师】。',
      '【严格约束】当前处于无头只读规划模式：绝对不要调用任何终端命令工具（run_command），不要修改任何文件；如需了解项目可直接基于下方已提供的目录结构直接推理回答，或仅做纯文本分析。',
      '请针对下方用户需求，用清晰、克制、无黑话的中文输出一份可直接交付给下游 Codex 工程师施工的《实施方案与派单契约》，包含：',
      '1. 核心目标与业务边界（3 条以内）',
      '2. 涉及文件与模块拆解（明确接口输入输出）',
      '3. 验收标准与机械检查项（类型/测试/边界条件）',
      '4. 潜在风险与需要特别留意的同类联动处',
      '',
      `【工作目录】${run.effectiveWorkDir}`,
      `【目录顶层结构】${dirSummary}`,
      '【用户原始需求】',
      task,
    ].join('\n');

    const res = await this.invokePrimaryEngine(run, {
      prompt: structuredPrompt,
      gen,
      onDelta: (_delta, full) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.update(id, (r) => {
          r.gemini.planText = full;
        });
      },
    });

    this.setActiveProcess(id, null, gen);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    this.store.update(id, (r) => {
      r.gemini.status = res.ok ? 'done' : 'failed';
      r.gemini.conversationId = res.conversationId || r.gemini.conversationId;
      r.gemini.planText = res.text || r.gemini.planText;
      r.gemini.durationMs += res.durationMs || 0;
      r.gemini.usage = res.usage || null;
      r.gemini.error = res.error || null;
      const tok = res.usage?.total_tokens || ((res.usage?.input_tokens || 0) + (res.usage?.output_tokens || 0));
      if (tok) r.metrics.geminiTokens += tok;
      if (!res.ok && r.status !== 'cancelled') {
        r.status = 'failed';
        r.activeStage = 'failed';
      }
    });
    return res;
  }

  async stageGeminiCopy(run, gen = null) {
    const id = run.id;
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const advisorLabel = run.config.providerName
      ? `${run.config.providerName} (${run.config.providerModel || 'default'})`
      : `Gemini (${run.config.geminiModel})`;
    this.store.update(id, (r) => {
      r.activeStage = 'copy';
      r.gemini.status = 'running';
      r.gemini.error = null;
      r.gemini.copyText = '';
    });
    this.store.appendEvent(id, {
      source: 'gemini',
      kind: 'stage',
      text: `启动 ${advisorLabel} 担任界面文案与交互顾问`,
    });

    const copyPrompt = [
      '你是顶级产品文案与交互设计师（无头只读顾问：绝对不要调用终端命令工具或修改任何本地文件，直接基于文本作答）。',
      '请审阅用户提供的界面文案/交互说明，彻底去除“AI 解释腔”和冗余字句，遵循“说人话、短句、动词明确、零废话”的原则。',
      '输出格式：',
      '1. 问题诊断（直指哪里别扭、多余）',
      '2. 改写前后对照表（原句 | 推荐改写 | 改动理由）',
      '3. 交互状态补充建议（空状态 / 加载 / 错误提示）',
      '',
      '【待审阅的文案与页面上下文】',
      run.prompt,
    ].join('\n');

    const res = await this.invokePrimaryEngine(run, {
      prompt: copyPrompt,
      gen,
      onDelta: (_delta, full) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.update(id, (r) => {
          r.gemini.copyText = full;
        });
      },
    });

    this.setActiveProcess(id, null, gen);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    this.store.update(id, (r) => {
      r.gemini.status = res.ok ? 'done' : 'failed';
      r.gemini.conversationId = res.conversationId || r.gemini.conversationId;
      r.gemini.copyText = res.text || r.gemini.copyText;
      r.gemini.durationMs += res.durationMs || 0;
      r.gemini.usage = res.usage || null;
      r.gemini.error = res.error || null;
      const tok = res.usage?.total_tokens || ((res.usage?.input_tokens || 0) + (res.usage?.output_tokens || 0));
      if (tok) r.metrics.geminiTokens += tok;
      if (!res.ok && r.status !== 'cancelled') {
        r.status = 'failed';
        r.activeStage = 'failed';
      }
    });
    return res;
  }

  async stageCodexExec(run, taskSpec, resumeThreadId = '', gen = null) {
    const id = run.id;
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const latestRun = this.store.get(id);
    const threadToResume = resumeThreadId || latestRun?.config?.resumeThreadId || '';
    const allowCodexNetwork = Boolean(latestRun?.config?.allowCodexNetwork ?? run.config.allowCodexNetwork);

    this.store.update(id, (r) => {
      r.activeStage = 'exec';
      r.codex.status = 'running';
      r.codex.error = null;
    });
    this.store.appendEvent(id, {
      source: 'codex',
      kind: 'stage',
      text: `03 派发给 Codex (${run.config.codexModel || '本机默认'} · ${run.config.codexEffort} · sandbox=${run.config.sandbox}${allowCodexNetwork && run.config.sandbox !== 'read-only' ? ' · network=on' : ''})`,
    });

    const codexPrompt = [
      '你是 TENON（榫）多模型协同工作台的【后端与代码实现工程师（Codex）】。',
      '请严格按以下任务契约和验收标准在当前工作目录内严谨实现，不要顺手改无关模块，不要跳过验证。',
      '完成后请简明汇报：改动文件清单、核心实现点、已跑过的测试命令与结果。',
      '',
      '【派单任务与验收标准】',
      taskSpec,
    ].join('\n');

    const { timeoutMs, idleTimeoutMs } = this.resolveTimeoutPolicy(latestRun?.config?.timeoutMode ?? run.config?.timeoutMode);
    const res = await runCodex({
      prompt: codexPrompt,
      cwd: run.effectiveWorkDir,
      model: run.config.codexModel,
      reasoningEffort: run.config.codexEffort,
      sandbox: run.config.sandbox,
      allowCodexNetwork,
      isGitRepo: run.isGitRepo,
      resumeThreadId: threadToResume,
      codexHome: run.config.codexHome,
      timeoutMs,
      idleTimeoutMs,
      onProcess: (p) => this.setActiveProcess(id, p, gen),
      onDelta: (_d, full) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.update(id, (r) => {
          r.codex.execText = full;
        });
      },
      onEvent: (ev) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.appendEvent(id, ev);
        if (ev?.source === 'codex' && ev.kind === 'init' && ev.threadId) {
          this.store.update(id, (r) => {
            if (this.isExecutionActive(id, gen)) {
              r.codex.threadId = ev.threadId;
            }
          });
        }
      },
    });

    this.setActiveProcess(id, null, gen);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const [diffInfo, candidate] = await Promise.all([
      getWorkspaceDiff(run.effectiveWorkDir).catch(() => ({ diff: '', stat: '' })),
      run.isGitRepo
        ? captureCandidateTree(run.effectiveWorkDir, { pinRunId: id, pinSlot: 'candidate' }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    this.store.update(id, (r) => {
      r.codex.status = res.ok ? 'done' : 'failed';
      r.codex.threadId = res.threadId || r.codex.threadId;
      r.codex.execText = res.text || r.codex.execText;
      r.codex.durationMs += res.durationMs || 0;
      r.codex.usage = res.usage || null;
      r.codex.error = res.error || null;
      r.codex.diff = diffInfo.diff || '';
      r.codex.diffStat = diffInfo.stat || '';
      if (candidate?.ok && r.delivery) {
        r.delivery.candidateTreeOid = candidate.treeOid;
        r.delivery.candidateFiles = candidate.files || [];
        // Preserve prior `reviewedTreeOid` (if any) so follow-up unreviewed edits trigger `tree_drift` until re-reviewed!
      }
      if (res.usage) {
        const tok = res.usage.total_tokens || ((res.usage.input_tokens || 0) + (res.usage.output_tokens || 0));
        if (tok) r.metrics.codexTokens += tok;
      }
      if (!res.ok && r.status !== 'cancelled') {
        r.status = 'failed';
        r.activeStage = 'failed';
      }
    });
    return res;
  }

  async stageCodexReviewLoop(run, allowAutoFix = true, gen = null) {
    const id = run.id;
    const effectiveMaxRounds = allowAutoFix ? (run.config.maxReviewRounds || 2) : 1;

    for (let round = 1; round <= effectiveMaxRounds; round += 1) {
      if (!this.isExecutionActive(id, gen)) return false;

      // Re-inspect workspace on EVERY round so high-risk files touched during Round-1 fix escalate Round-2 to xhigh
      const ws = await inspectWorkspace(run.effectiveWorkDir);
      if (!this.isExecutionActive(id, gen)) return false;

      const reviewEffort = ws.recommendedReviewEffort || 'high';
      const highRiskNote = ws.highRiskFiles && ws.highRiskFiles.length > 0
        ? `检测到高危敏感文件变更（${ws.highRiskFiles.join(', ')}），自动将审查深度提升至 xhigh。`
        : '未触发高危路径规则，审查深度保持 high。';

      this.store.update(id, (r) => {
        r.activeStage = 'review';
        r.reviewRound = round;
        r.codex.status = 'running';
        r.codex.error = null;
      });
      this.store.appendEvent(id, {
        source: 'codex',
        kind: 'stage',
        text: `04 启动前置代码审查门禁 · 第 ${round}/${effectiveMaxRounds} 轮（model=${run.config.codexReviewModel || run.config.codexModel || '默认'} · effort=${reviewEffort}）。${highRiskNote}`,
      });

      const roundCandidate = run.isGitRepo
        ? await captureCandidateTree(run.effectiveWorkDir, { pinRunId: id, pinSlot: 'candidate' }).catch(() => null)
        : null;
      if (!this.isExecutionActive(id, gen)) return false;

      if (run.isGitRepo && (!roundCandidate || !roundCandidate.ok || !roundCandidate.treeOid)) {
        const errMsg =
          roundCandidate?.error ||
          '无法采集当前 Git 候选树快照，已中止 Pre-CI 审查以防止审查内容与交付树脱钩';
        this.store.update(id, (r) => {
          r.codex.status = 'failed';
          r.codex.error = errMsg;
          if (r.status !== 'cancelled') {
            r.status = 'failed';
            r.activeStage = 'failed';
          }
        });
        this.store.appendEvent(id, {
          source: 'system',
          kind: 'error',
          text: errMsg,
        });
        return false;
      }

      // Generate review diff strictly from the immutable `roundCandidate.treeOid` and fail closed on diff error!
      const diffInfo = run.isGitRepo
        ? await diffTreeAgainstBase(run.effectiveWorkDir, roundCandidate.headTreeOid, roundCandidate.treeOid)
        : await getWorkspaceDiff(run.effectiveWorkDir);
      if (!this.isExecutionActive(id, gen)) return false;

      if (run.isGitRepo && !diffInfo.ok) {
        const errMsg = '无法基于候选树快照生成审查 Diff，已按严格闭合原则中止 Pre-CI 审查';
        this.store.update(id, (r) => {
          r.codex.status = 'failed';
          r.codex.error = errMsg;
          if (r.status !== 'cancelled') {
            r.status = 'failed';
            r.activeStage = 'failed';
          }
        });
        this.store.appendEvent(id, { source: 'system', kind: 'error', text: errMsg });
        return false;
      }

      // Materialize an isolated read-only directory from the exact immutable `roundCandidate.treeOid`
      // so the reviewer can NEVER observe live workspace mutations during review!
      let reviewSnapDir = null;
      if (run.isGitRepo) {
        const snapRes = await createReadOnlyTreeSnapshot(run.effectiveWorkDir, roundCandidate.treeOid);
        if (!this.isExecutionActive(id, gen)) {
          if (snapRes.dir) await removeReadOnlyTreeSnapshot(snapRes.dir);
          return false;
        }
        if (!snapRes.ok || !snapRes.dir) {
          const errMsg = snapRes.error || '无法展开候选树只读快照目录，已中止 Pre-CI 审查';
          this.store.update(id, (r) => {
            r.codex.status = 'failed';
            r.codex.error = errMsg;
            if (r.status !== 'cancelled') {
              r.status = 'failed';
              r.activeStage = 'failed';
            }
          });
          this.store.appendEvent(id, { source: 'system', kind: 'error', text: errMsg });
          return false;
        }
        reviewSnapDir = snapRes.dir;
        // Write the complete, untruncated diff OUTSIDE `tree/` as sibling `review.patch`
        // so it can NEVER overwrite or collide with any file inside the candidate tree!
        if (diffInfo.diff) {
          const patchFile = path.join(reviewSnapDir, 'review.patch');
          const patchContent = `${diffInfo.stat ? `${diffInfo.stat}\n\n` : ''}${diffInfo.diff}`;
          await fs.writeFile(patchFile, patchContent, 'utf8');
        }
      }

      const diffTruncated = Boolean(diffInfo.diff && diffInfo.diff.length > 60_000);
      const reviewPrompt = [
        '你是 TENON 工作台的【Pre-CI 代码审查门神（只读模式）】。不要修改任何文件。',
        reviewSnapDir
          ? '当前工作目录的 `tree/` 子目录是与待审树指纹字节级完全一致的不可变只读快照（同级 `review.patch` 包含完整未截断补丁），请严格按两级标准分类：'
          : '请检查当前工作目录的代码变更（你可直接读取文件或参考下方 diff），严格按两级标准分类：',
        '- BLOCKING（阻塞上线）：仅限会导致算错钱、丢数据、越权/登录漏洞、发错对外消息、发布崩溃事故且能清晰说出触发路径的真实缺陷。',
        '- SUGGESTION（非阻塞建议）：代码风格、极端巧合场景、可后续优化项。',
        '',
        '请务必在回复末尾附带如下严格 JSON 代码块：',
        '```json',
        '{',
        '  "passed": true,',
        '  "summary": "一句话结论",',
        '  "blocking": ["[文件:行号] 问题描述 + 触发路径"],',
        '  "suggestions": ["[文件:行号] 优化建议"]',
        '}',
        '```',
        '',
        diffInfo.diff
          ? `【当前 Git Diff（基于快照 tree=${roundCandidate?.treeOid?.slice(0, 10) || 'live'}${diffTruncated ? ` · 完整未截断补丁含全部删除与旧内容见同级 review.patch，总长 ${diffInfo.diff.length} 字符` : ''}）】\n${diffInfo.diff.slice(0, 60_000)}`
          : `【审查目标说明】\n${run.prompt}`,
      ].join('\n');

      const latestConfig = this.store.get(id)?.config || run.config;
      const { timeoutMs, idleTimeoutMs } = this.resolveTimeoutPolicy(latestConfig.timeoutMode);
      let res;
      try {
        res = await runCodex({
          prompt: reviewPrompt,
          cwd: reviewSnapDir || run.effectiveWorkDir,
          model: run.config.codexReviewModel || run.config.codexModel,
          reasoningEffort: reviewEffort,
          sandbox: 'read-only',
          allowCodexNetwork: Boolean(latestConfig.allowCodexNetwork),
          isGitRepo: reviewSnapDir ? false : run.isGitRepo,
          codexHome: run.config.codexHome,
          timeoutMs,
          idleTimeoutMs,
          onProcess: (p) => this.setActiveProcess(id, p, gen),
          onDelta: (_d, full) => {
            if (!this.isExecutionActive(id, gen)) return;
            this.store.update(id, (r) => {
              r.codex.reviewText = full;
            });
          },
          onEvent: (ev) => {
            if (!this.isExecutionActive(id, gen)) return;
            this.store.appendEvent(id, ev);
            if (ev?.source === 'codex' && ev.kind === 'init' && ev.threadId) {
              this.store.update(id, (r) => {
                // Preserve stageCodexExec's threadId in full-pipeline so Round-1 auto-fix resumes the right exec thread
                if (this.isExecutionActive(id, gen) && !r.codex.threadId) {
                  r.codex.threadId = ev.threadId;
                }
              });
            }
          },
        });
      } finally {
        if (reviewSnapDir) {
          await removeReadOnlyTreeSnapshot(reviewSnapDir).catch(() => {});
        }
      }

      this.setActiveProcess(id, null, gen);
      if (!this.isExecutionActive(id, gen)) return false;

      if (!res.ok) {
        this.store.update(id, (r) => {
          r.codex.status = 'failed';
          r.codex.durationMs += res.durationMs || 0;
          r.codex.error = res.error || null;
          if (r.status !== 'cancelled') {
            r.status = 'failed';
            r.activeStage = 'failed';
          }
        });
        return false;
      }

      const verdict = parseReviewVerdict(res.text);
      this.store.update(id, (r) => {
        r.codex.status = 'done';
        if (!r.codex.threadId && res.threadId) r.codex.threadId = res.threadId;
        r.codex.reviewText = res.text;
        r.codex.durationMs += res.durationMs || 0;
        r.codex.usage = res.usage || r.codex.usage;
        r.codex.diff = diffInfo.diff || r.codex.diff;
        r.codex.diffStat = diffInfo.stat || r.codex.diffStat;
        r.reviewVerdict = verdict;
        if (res.usage) {
          const tok = res.usage.total_tokens || ((res.usage.input_tokens || 0) + (res.usage.output_tokens || 0));
          if (tok) r.metrics.codexTokens += tok;
        }
      });

      if (verdict.passed) {
        const postReviewCand = run.isGitRepo
          ? await captureCandidateTree(run.effectiveWorkDir, { pinRunId: id, pinSlot: 'candidate' }).catch(() => null)
          : null;
        if (!this.isExecutionActive(id, gen)) return false;
        const reviewedTree = roundCandidate?.ok ? roundCandidate.treeOid : null;
        if (run.isGitRepo && !reviewedTree) {
          this.store.update(id, (r) => {
            if (r.status !== 'cancelled') {
              r.status = 'failed';
              r.activeStage = 'failed';
              r.codex.error = 'Pre-CI 审查缺少有效候选树指纹 OID，按严格闭合原则拒绝放行';
            }
          });
          return false;
        }
        if (run.isGitRepo && reviewedTree) {
          const pinRes = await pinRunSnapshotRef(run.effectiveWorkDir, id, reviewedTree, 'reviewed');
          if (!this.isExecutionActive(id, gen)) return false;
          if (!pinRes.ok) {
            this.store.update(id, (r) => {
              if (r.status !== 'cancelled') {
                r.status = 'failed';
                r.activeStage = 'failed';
                r.codex.error = '无法固定已审快照引用 refs/tenon/snapshots，已拒绝签发审查通过';
              }
            });
            return false;
          }
        }
        if (!this.isExecutionActive(id, gen)) return false;
        const driftedDuringReview = Boolean(
          run.isGitRepo &&
          reviewedTree &&
          (!postReviewCand?.ok || postReviewCand.treeOid !== reviewedTree)
        );
        this.store.update(id, (r) => {
          if (r.delivery) {
            r.delivery.reviewedTreeOid = reviewedTree;
            r.delivery.candidateTreeOid = postReviewCand?.ok ? postReviewCand.treeOid : reviewedTree;
            r.delivery.candidateFiles = postReviewCand?.ok
              ? (postReviewCand.files || [])
              : (roundCandidate?.files || []);
            r.delivery.reviewedAt = new Date().toISOString();
            r.delivery.reviewOverridden = false;
            r.delivery.overrideGateId = null;
          }
        });
        this.store.appendEvent(id, {
          source: 'codex',
          kind: driftedDuringReview ? 'review_drift' : 'review_pass',
          reviewedTreeOid: reviewedTree,
          candidateTreeOid: postReviewCand?.ok ? postReviewCand.treeOid : null,
          text: driftedDuringReview
            ? `审查门禁第 ${round} 轮针对 tree=${reviewedTree.slice(0, 10)} 通过，但审查期间工作区发生变更${postReviewCand?.treeOid ? `（当前 ${postReviewCand.treeOid.slice(0, 10)}）` : ''}；提交交付前需复审或显式放行漂移`
            : `审查门禁第 ${round} 轮通过${reviewedTree ? `（tree=${reviewedTree.slice(0, 10)}）` : ''}：${verdict.summary}`,
        });
        return true;
      }

      this.store.appendEvent(id, {
        source: 'codex',
        kind: 'review_block',
        text: `第 ${round} 轮拦截 ${verdict.blocking.length} 项阻塞级问题：${verdict.summary}`,
      });

      if (round < effectiveMaxRounds && allowAutoFix) {
        const fixSpec = [
          `以下是 Pre-CI 第 ${round} 轮审查拦截的 BLOCKING 缺陷，请在同一处根治，并在可能时补上对应守卫测试或类型检查：`,
          ...verdict.blocking.map((item, idx) => `${idx + 1}. ${item}`),
        ].join('\n');
        const current = this.store.get(id);
        const fixRes = await this.stageCodexExec(run, fixSpec, current?.codex?.threadId || '', gen);
        if (!fixRes.ok || !this.isExecutionActive(id, gen)) return false;
      } else if (!allowAutoFix) {
        // Standalone codex-review mode ends directly in blocked state without promising a summary stage
        this.store.update(id, (r) => {
          if (r.status !== 'cancelled') r.status = 'blocked';
        });
        return false;
      } else {
        let pinnedTreeOid = roundCandidate?.ok ? roundCandidate.treeOid : null;
        let pinnedFiles = roundCandidate?.ok ? (roundCandidate.files || []) : [];
        let driftWarning = '';

        while (true) {
          const escGateId = `gate_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
          const decision = await this.waitForHumanGate(id, {
            gateId: escGateId,
            type: 'review_escalation',
            treeOid: pinnedTreeOid,
            title: `审查门禁已达上限（${effectiveMaxRounds} 轮）— 等待人工决策`,
            message: `${driftWarning}Codex 审查仍标记了 ${verdict.blocking.length} 项阻塞问题${pinnedTreeOid ? `（绑定快照 tree=${pinnedTreeOid.slice(0, 10)}）` : ''}。请核实后决定：强制放行进入 Gemini 汇总，或停止并保持拦截。`,
            blocking: verdict.blocking,
            suggestions: verdict.suggestions,
          }, gen);
          if (decision.action === 'cancel' || !this.isExecutionActive(id, gen)) {
            return false;
          }
          if (decision.action === 'override') {
            if (run.isGitRepo) {
              const liveCand = await captureCandidateTree(run.effectiveWorkDir, {
                pinRunId: id,
                pinSlot: 'candidate',
              }).catch(() => null);
              if (!this.isExecutionActive(id, gen)) return false;
              if (!liveCand || !liveCand.ok || !liveCand.treeOid) {
                this.store.update(id, (r) => {
                  if (r.status !== 'cancelled') {
                    r.status = 'blocked';
                    r.codex.error = liveCand?.error || '人工放行时无法采集当前候选树快照，已保持门禁拦截';
                  }
                });
                return false;
              }
              if (pinnedTreeOid && liveCand.treeOid !== pinnedTreeOid) {
                // Workspace mutated while waiting for human approval — refuse to stamp new tree B without fresh confirmation!
                this.store.appendEvent(id, {
                  source: 'system',
                  kind: 'gate_drift',
                  previousTreeOid: pinnedTreeOid,
                  liveTreeOid: liveCand.treeOid,
                  text: `等待人工审批期间工作区已变更（原绑定 ${pinnedTreeOid.slice(0, 10)} → 当前 ${liveCand.treeOid.slice(0, 10)}），请重新核实并确认放行`,
                });
                pinnedTreeOid = liveCand.treeOid;
                pinnedFiles = liveCand.files || [];
                driftWarning = `【检测到快照漂移：等待审批期间代码树已变更为 ${pinnedTreeOid.slice(0, 10)}，请重新确认】`;
                continue;
              }
              pinnedTreeOid = liveCand.treeOid;
              pinnedFiles = liveCand.files || [];
              const pinRes = await pinRunSnapshotRef(run.effectiveWorkDir, id, pinnedTreeOid, 'reviewed');
              if (!this.isExecutionActive(id, gen)) return false;
              if (!pinRes.ok) {
                this.store.update(id, (r) => {
                  if (r.status !== 'cancelled') {
                    r.status = 'blocked';
                    r.codex.error = '人工放行时无法固定快照引用 refs/tenon/snapshots，已保持门禁拦截';
                  }
                });
                return false;
              }
            }
            if (!this.isExecutionActive(id, gen)) return false;

            const overriddenTree = pinnedTreeOid || null;
            this.store.update(id, (r) => {
              if (r.delivery) {
                r.delivery.reviewedTreeOid = overriddenTree;
                if (overriddenTree) {
                  r.delivery.candidateTreeOid = overriddenTree;
                  r.delivery.candidateFiles = pinnedFiles;
                }
                r.delivery.reviewedAt = new Date().toISOString();
                r.delivery.reviewOverridden = true;
                r.delivery.overrideGateId = decision.gateId || escGateId;
              }
            });
            this.store.appendEvent(id, {
              source: 'system',
              kind: 'override',
              reviewedTreeOid: overriddenTree,
              text: `用户已人工确认强制放行审查门禁${overriddenTree ? `（tree=${overriddenTree.slice(0, 10)}）` : ''}`,
            });
            return true;
          }
          this.store.update(id, (r) => {
            if (r.status !== 'cancelled') r.status = 'blocked';
          });
          return false;
        }
      }
    }
    return true;
  }

  async stageGeminiSummary(run, gen = null) {
    const id = run.id;
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    const latest = this.store.get(id);
    this.store.update(id, (r) => {
      r.activeStage = 'summary';
      r.gemini.status = 'running';
      r.gemini.error = null;
    });
    this.store.appendEvent(id, {
      source: 'gemini',
      kind: 'stage',
      text: '05 Gemini 正在核实改动与审查结论，生成面向人类的简明交付汇报',
    });

    const delivery = latest?.delivery || {};
    const approved = latest?.approvedContract || null;
    const summaryPrompt = [
      '你是 TENON（榫）多模型协同工作台的【总指挥（Gemini）】。当前处于无头只读汇总模式：绝对不要调用任何终端命令工具或修改文件，直接基于下方已验证台账事实用简明中文作答。',
      '请把下游的已批准契约、候选代码树、审查结论与交付状态，翻译成一段让项目负责人 10 秒看懂的简短中文汇报：',
      '- 先说做成了什么、使用者会看到什么变化',
      '- 必须如实报告门禁状态（若 reviewOverridden=true，必须明确写出「本次经人工强制放行跳过阻塞项」）',
      '- 不堆技术黑话与长篇日志，末尾附一行推荐的 Git Commit 标题',
      '',
      `【原始需求】${run.prompt}`,
      `【工作路径与任务分支】${run.effectiveWorkDir}${delivery.taskBranch ? `（任务分支 ${delivery.taskBranch} · base=${(delivery.baseCommit || '').slice(0, 10) || 'N/A'}）` : ''}`,
      approved?.text ? `【人工拍板契约 (gate:${approved.gateId || 'auto'})】\n${approved.text.slice(0, 2400)}` : '',
      `【候选树与文件清单】candidateTree=${delivery.candidateTreeOid || 'N/A'} | reviewedTree=${delivery.reviewedTreeOid || 'N/A'} | reviewOverridden=${Boolean(delivery.reviewOverridden)} | files=${(delivery.candidateFiles || []).map((f) => `${f.code}:${f.file}${f.binary ? '[bin]' : ''}`).slice(0, 25).join(', ') || '无'}`,
      `【Codex 施工回报】\n${(latest?.codex?.execText || '').slice(0, 4500)}`,
      `【Git Diff 摘要】\n${(latest?.codex?.diffStat || '无变更统计')}`,
      `【审查结论】${latest?.reviewVerdict ? JSON.stringify(latest.reviewVerdict) : '未执行'}`,
    ]
      .filter(Boolean)
      .join('\n');

    const res = await this.invokePrimaryEngine(run, {
      prompt: summaryPrompt,
      gen,
      onDelta: (_d, full) => {
        if (!this.isExecutionActive(id, gen)) return;
        this.store.update(id, (r) => {
          r.gemini.summaryText = full;
        });
      },
    });

    this.setActiveProcess(id, null, gen);
    if (!this.isExecutionActive(id, gen)) return { ok: false, cancelled: true, text: '', error: null, durationMs: 0 };

    this.store.update(id, (r) => {
      r.gemini.status = res.ok ? 'done' : 'failed';
      r.gemini.conversationId = res.conversationId || r.gemini.conversationId;
      r.gemini.summaryText = res.text || r.gemini.summaryText;
      r.gemini.durationMs += res.durationMs || 0;
      r.gemini.usage = res.usage || r.gemini.usage;
      r.gemini.error = res.error || null;
      const tok = res.usage?.total_tokens || ((res.usage?.input_tokens || 0) + (res.usage?.output_tokens || 0));
      if (tok) r.metrics.geminiTokens += tok;
      if (!res.ok && r.status !== 'cancelled' && r.mode !== 'full-pipeline') {
        r.status = 'failed';
        r.activeStage = 'failed';
      }
    });
    return res;
  }

  /**
   * Retries Stage 05 human summary independently without re-running Codex build or Pre-CI review.
   */
  async retrySummary(runId) {
    const run = this.store.get(runId);
    if (!run) {
      const err = new ValidationError('找不到该运行记录');
      err.statusCode = 404;
      throw err;
    }
    if (run.status === 'running' || run.status === 'awaiting_approval') {
      const err = new ValidationError('当前任务仍在执行中，请等待完成后再重试汇报');
      err.statusCode = 409;
      throw err;
    }
    if (run.status !== 'completed') {
      const err = new ValidationError('仅允许对已完成施工与门禁校验的任务单独重试阶段 05 汇报');
      err.statusCode = 409;
      throw err;
    }
    const gen = this.nextGeneration(runId);
    this.acquireRunSlot(runId, gen, { workspaceLockKey: '', workspaceDir: run.workspaceDir });
    this.store.update(runId, (r) => {
      r.status = 'running';
      r.activeStage = 'summary';
    });
    try {
      const res = await this.stageGeminiSummary(run, gen);
      return { ok: Boolean(res.ok), run: this.store.get(runId), error: res.error || null };
    } finally {
      this.setActiveProcess(runId, null, gen);
      this.releaseRunSlot(runId, gen);
      if (this.isExecutionActive(runId, gen)) {
        this.store.update(runId, (r) => {
          if (r.status !== 'cancelled') {
            r.status = 'completed';
            r.activeStage = 'done';
          }
        });
      }
    }
  }
}
