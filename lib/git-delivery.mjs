import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const GIT_EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_STAGEABLE_FILE_BYTES = 32 * 1024 * 1024; // 32 MB safety cap against unignored build artifacts

function stripWinVerbatimPrefix(p) {
  if (process.platform !== 'win32' || typeof p !== 'string') return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(p)) return p.slice(4);
  return p;
}

/**
 * Spawns git or gh with optional stdin text, non-interactive env, and timeout.
 */
export function execProcessWithInput(bin, args = [], { cwd, input = '', env = {}, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const stdoutChunks = [];
    const stderrChunks = [];

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GH_PROMPT_DISABLED: '1',
          NO_COLOR: '1',
          ...env,
        },
      });
    } catch (err) {
      resolve({ ok: false, code: -1, stdout: '', stderr: err.message || `${bin} spawn failed` });
      return;
    }

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish({
          ok: false,
          code: -1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: `${bin} timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));

    if (child.stdin) {
      child.stdin.on('error', () => {});
      try {
        if (input) child.stdin.write(String(input), 'utf8');
        child.stdin.end();
      } catch {
        // ignore premature close
      }
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        code: -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: err.message || `${bin} error`,
      });
    });

    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish({
        ok: code === 0,
        code: code ?? -1,
        stdout,
        stderr,
      });
    });
  });
}

export function runGitCmd(cwd, args, opts = {}) {
  return execProcessWithInput('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    ...opts,
  });
}

export function sanitizeTaskBranchSuffix(runId = '') {
  let clean = String(runId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/^[-._]+/, '')
    .replace(/\.lock$/i, '')
    .replace(/[-.]+$/, '');
  if (!clean) clean = `task-${Date.now().toString(36)}`;
  return clean.slice(0, 56);
}

export function formatTaskBranchName(runId = '') {
  return `tenon/${sanitizeTaskBranchSuffix(runId)}`;
}

function parsePorcelainStatusZ(stdout = '') {
  const tokens = String(stdout || '').split('\0');
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const code = xy.trim() || '??';
    const file = entry.slice(3);
    out.push({ code, file });
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
  }
  return out;
}

async function detectBinaryOrOversizeFiles(workDir, files = []) {
  const skippedLarge = [];
  const embeddedGitDirs = [];
  const enriched = [];

  for (const item of files) {
    const abs = path.resolve(workDir, item.file);
    let st = null;
    try {
      st = await fs.lstat(abs);
    } catch {
      // Deleted file
      enriched.push({ ...item, binary: false, sizeBytes: 0 });
      continue;
    }

    if (st.isDirectory()) {
      const innerGit = await fs.stat(path.join(abs, '.git')).catch(() => null);
      if (innerGit) embeddedGitDirs.push(item.file);
      continue;
    }

    if (!st.isFile()) {
      enriched.push({ ...item, binary: false, sizeBytes: 0 });
      continue;
    }

    if (st.size > MAX_STAGEABLE_FILE_BYTES) {
      skippedLarge.push({ file: item.file, sizeBytes: st.size });
      continue;
    }

    let isBinary = false;
    if (st.size > 0) {
      let fh = null;
      try {
        const probeLen = Math.min(st.size, 8192);
        fh = await fs.open(abs, 'r');
        const buf = Buffer.allocUnsafe(probeLen);
        const { bytesRead } = await fh.read(buf, 0, probeLen, 0);
        isBinary = buf.subarray(0, bytesRead).includes(0);
      } catch {
        isBinary = false;
      } finally {
        if (fh) await fh.close().catch(() => {});
      }
    }
    enriched.push({ ...item, binary: isBinary, sizeBytes: st.size });
  }

  return { files: enriched, skippedLarge, embeddedGitDirs };
}

/**
 * Inspects baseline Git repository identity (root, symbolic branch, HEAD commit & tree).
 */
export async function inspectGitBaseline(targetDir) {
  const resolved = path.resolve(stripWinVerbatimPrefix(String(targetDir || process.cwd())));
  const topRes = await runGitCmd(resolved, ['rev-parse', '--show-toplevel'], { timeoutMs: 5000 });
  if (!topRes.ok || !topRes.stdout.trim()) {
    return {
      isGitRepo: false,
      repoRoot: null,
      baseBranch: null,
      baseCommit: null,
      baseTreeOid: null,
    };
  }
  const repoRoot = path.resolve(stripWinVerbatimPrefix(topRes.stdout.trim()));
  const [symRes, headRes, treeRes] = await Promise.all([
    runGitCmd(resolved, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: 4000 }),
    runGitCmd(resolved, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 4000 }),
    runGitCmd(resolved, ['rev-parse', '--verify', 'HEAD^{tree}'], { timeoutMs: 4000 }),
  ]);

  return {
    isGitRepo: true,
    repoRoot,
    baseBranch: symRes.ok && symRes.stdout.trim() ? symRes.stdout.trim() : null,
    baseCommit: headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null,
    baseTreeOid: treeRes.ok && treeRes.stdout.trim() ? treeRes.stdout.trim() : GIT_EMPTY_TREE,
  };
}

const VALID_GIT_OID_RE = /^[0-9a-f]{40,64}$/i;
const ZERO_GIT_OID = '0000000000000000000000000000000000000000';

export function formatSnapshotRefName(runId = '', slot = 'candidate') {
  const safeRun = sanitizeTaskBranchSuffix(runId);
  const safeSlot = String(slot || 'candidate').replace(/[^a-zA-Z0-9_-]/g, '') || 'candidate';
  return `refs/tenon/snapshots/${safeRun}/${safeSlot}`;
}

export async function pinRunSnapshotRef(repoDir, runId, treeOid, slot = 'candidate') {
  if (!repoDir || !runId || !VALID_GIT_OID_RE.test(String(treeOid || '').trim())) {
    return { ok: false };
  }
  const refName = formatSnapshotRefName(runId, slot);
  const res = await runGitCmd(repoDir, ['update-ref', refName, String(treeOid).trim()], { timeoutMs: 5000 });
  return { ok: res.ok, refName };
}

export async function unpinRunSnapshotRefs(repoDir, runId) {
  if (!repoDir || !runId) return { ok: false, removed: 0 };
  const prefix = `refs/tenon/snapshots/${sanitizeTaskBranchSuffix(runId)}/`;
  const listRes = await runGitCmd(repoDir, ['for-each-ref', '--format=%(refname)', prefix], { timeoutMs: 5000 });
  const refs = listRes.ok
    ? listRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.startsWith(prefix))
    : [formatSnapshotRefName(runId, 'candidate'), formatSnapshotRefName(runId, 'reviewed')];
  let removed = 0;
  for (const ref of refs) {
    const delRes = await runGitCmd(repoDir, ['update-ref', '-d', ref], { timeoutMs: 4000 });
    if (delRes.ok) removed += 1;
  }
  return { ok: true, removed };
}

/**
 * Generates unified diff & stat strictly between two immutable Git tree OIDs
 * so Pre-CI review material is mathematically bound to the exact reviewed tree.
 */
export async function diffTreeAgainstBase(workDir, baseTreeOid, targetTreeOid) {
  const target = String(targetTreeOid || '').trim();
  if (!workDir || !VALID_GIT_OID_RE.test(target)) {
    return { ok: false, diff: '', stat: '' };
  }
  const base = VALID_GIT_OID_RE.test(String(baseTreeOid || '').trim())
    ? String(baseTreeOid).trim()
    : GIT_EMPTY_TREE;
  const [diffRes, statRes] = await Promise.all([
    runGitCmd(workDir, ['diff', '--no-ext-diff', base, target], { timeoutMs: 12_000 }),
    runGitCmd(workDir, ['diff', '--stat', '--no-ext-diff', base, target], { timeoutMs: 8000 }),
  ]);
  return {
    ok: Boolean(diffRes.ok),
    diff: diffRes.stdout || '',
    stat: statRes.stdout || '',
  };
}

/**
 * Materializes an exact, isolated read-only snapshot directory from an immutable Git tree OID
 * using a temporary index (`git read-tree` + `git checkout-index`) without mutating `.git/index`
 * or creating branches/worktrees. Used to guarantee Pre-CI reviewers read the exact tree being stamped.
 */
export async function createReadOnlyTreeSnapshot(repoDir, treeOid) {
  const oid = String(treeOid || '').trim();
  if (!repoDir || !VALID_GIT_OID_RE.test(oid)) {
    return { ok: false, dir: null, treeDir: null, error: '无效的快照树 OID' };
  }
  const snapRoot = path.join(os.tmpdir(), `tenon-rev-${crypto.randomUUID()}`);
  const treeDir = path.join(snapRoot, 'tree');
  const tmpIdx = path.join(os.tmpdir(), `tenon-revidx-${crypto.randomUUID()}`);
  try {
    await fs.mkdir(treeDir, { recursive: true });
    const env = { GIT_INDEX_FILE: tmpIdx };
    const readRes = await runGitCmd(repoDir, ['read-tree', oid], { env, timeoutMs: 12_000 });
    if (!readRes.ok) {
      await fs.rm(snapRoot, { recursive: true, force: true }).catch(() => {});
      return { ok: false, dir: null, treeDir: null, error: `读取审查快照树失败：${readRes.stderr.trim().slice(0, 200)}` };
    }
    const prefix = `${treeDir.replace(/\\/g, '/')}/`;
    const coRes = await runGitCmd(repoDir, ['checkout-index', '-a', '-f', `--prefix=${prefix}`], {
      env,
      timeoutMs: 25_000,
    });
    if (!coRes.ok) {
      await fs.rm(snapRoot, { recursive: true, force: true }).catch(() => {});
      return { ok: false, dir: null, treeDir: null, error: `展开审查只读快照失败：${coRes.stderr.trim().slice(0, 200)}` };
    }
    return { ok: true, dir: snapRoot, treeDir, error: null };
  } catch (err) {
    await fs.rm(snapRoot, { recursive: true, force: true }).catch(() => {});
    return { ok: false, dir: null, treeDir: null, error: err?.message || '创建审查快照失败' };
  } finally {
    await fs.unlink(tmpIdx).catch(() => {});
    await fs.unlink(`${tmpIdx}.lock`).catch(() => {});
  }
}

export async function removeReadOnlyTreeSnapshot(snapDir) {
  if (!snapDir) return;
  const resolved = path.resolve(stripWinVerbatimPrefix(String(snapDir)));
  const tmpRoot = path.resolve(os.tmpdir());
  const base = path.basename(resolved);
  const normTmp = process.platform === 'win32' ? tmpRoot.toLowerCase() : tmpRoot;
  const normRes = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const prefix = normTmp.endsWith(path.sep) ? normTmp : `${normTmp}${path.sep}`;
  if (!normRes.startsWith(prefix) || !base.startsWith('tenon-rev-')) return;
  await fs.rm(resolved, { recursive: true, force: true }).catch(() => {});
}

function extractGithubSlugFromUrl(raw = '') {
  const match = String(raw || '').trim().match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  return match ? match[1] : '';
}

export async function resolveRemoteRepoInfo(repoDir, remote = 'origin') {
  const [fetchRes, pushRes] = await Promise.all([
    runGitCmd(repoDir, ['remote', 'get-url', '--all', remote], { timeoutMs: 4000 }),
    runGitCmd(repoDir, ['remote', 'get-url', '--all', '--push', remote], { timeoutMs: 4000 }),
  ]);
  const fetchUrls = fetchRes.ok
    ? fetchRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const rawPushUrls = pushRes.ok
    ? pushRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const pushUrls = rawPushUrls.length > 0 ? rawPushUrls : fetchUrls;
  const fetchUrl = fetchUrls[0] || '';
  const pushUrl = pushUrls[0] || fetchUrl;
  const fetchSlug = extractGithubSlugFromUrl(fetchUrl);
  const pushSlug = extractGithubSlugFromUrl(pushUrl);
  const multiplePushTargets = new Set(pushUrls).size > 1;
  const multipleFetchTargets = new Set(fetchUrls).size > 1;
  const slugDiverged = Boolean(
    fetchUrl &&
    pushUrl &&
    fetchUrl !== pushUrl &&
    (!fetchSlug || !pushSlug || fetchSlug.toLowerCase() !== pushSlug.toLowerCase())
  );
  const mismatch = multiplePushTargets || multipleFetchTargets || slugDiverged;
  return {
    fetchUrl,
    pushUrl,
    fetchUrls,
    pushUrls,
    fetchSlug,
    pushSlug,
    slug: pushSlug || fetchSlug || '',
    mismatch,
  };
}

export async function resolveGithubRepoSlug(repoDir, remote = 'origin') {
  const info = await resolveRemoteRepoInfo(repoDir, remote);
  return info.slug;
}

/**
 * Computes an exact, deterministic Git tree OID covering ALL tracked modifications,
 * deletions, untracked files (including >15 files), and binary files WITHOUT mutating
 * the repository's real `.git/index`!
 */
export async function captureCandidateTree(workDir, options = {}) {
  const resolved = path.resolve(stripWinVerbatimPrefix(String(workDir || process.cwd())));
  const [topRes, gitPathRes] = await Promise.all([
    runGitCmd(resolved, ['rev-parse', '--show-toplevel'], { timeoutMs: 5000 }),
    runGitCmd(resolved, ['rev-parse', '--git-path', 'index'], { timeoutMs: 5000 }),
  ]);
  if (!topRes.ok || !topRes.stdout.trim() || !gitPathRes.ok || !gitPathRes.stdout.trim()) {
    return {
      ok: false,
      isGitRepo: false,
      treeOid: null,
      headCommit: null,
      headTreeOid: null,
      hasChanges: false,
      files: [],
      skippedLarge: [],
      embeddedGitDirs: [],
      error: '当前目录不是有效的 Git 工作树',
    };
  }

  const repoRoot = path.resolve(stripWinVerbatimPrefix(topRes.stdout.trim()));
  const realIndexPath = path.resolve(resolved, gitPathRes.stdout.trim());
  const tmpIndexPath = path.join(os.tmpdir(), `tenon-idx-${crypto.randomUUID()}`);

  const [headRes, headTreeRes, statusRes] = await Promise.all([
    runGitCmd(repoRoot, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 4000 }),
    runGitCmd(repoRoot, ['rev-parse', '--verify', 'HEAD^{tree}'], { timeoutMs: 4000 }),
    runGitCmd(repoRoot, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=all'], {
      timeoutMs: 8000,
    }),
  ]);

  const headCommit = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null;
  const headTreeOid = headTreeRes.ok && headTreeRes.stdout.trim() ? headTreeRes.stdout.trim() : GIT_EMPTY_TREE;
  const rawFiles = parsePorcelainStatusZ(statusRes.stdout);
  const { files, skippedLarge, embeddedGitDirs } = await detectBinaryOrOversizeFiles(repoRoot, rawFiles);

  if (skippedLarge.length > 0) {
    return {
      ok: false,
      isGitRepo: true,
      treeOid: null,
      headCommit,
      headTreeOid,
      hasChanges: true,
      files,
      skippedLarge,
      embeddedGitDirs,
      error: `存在超过 32MB 的未忽略大文件（${skippedLarge[0].file}），请先加入 .gitignore 后再生成候选树`,
    };
  }

  try {
    // Seed temporary index from existing index if one exists
    await fs.copyFile(realIndexPath, tmpIndexPath).catch(() => {});

    const idxEnv = { GIT_INDEX_FILE: tmpIndexPath };
    const addArgs = ['add', '-A'];
    if (embeddedGitDirs.length > 0) {
      addArgs.push('--', '.', ...embeddedGitDirs.map((d) => `:(exclude)${d.replace(/\\/g, '/')}`));
    }
    const addRes = await runGitCmd(repoRoot, addArgs, { env: idxEnv, timeoutMs: 20_000 });
    if (!addRes.ok) {
      return {
        ok: false,
        isGitRepo: true,
        treeOid: null,
        headCommit,
        headTreeOid,
        hasChanges: files.length > 0,
        files,
        skippedLarge,
        embeddedGitDirs,
        error: `暂存候选快照失败：${addRes.stderr.trim().slice(0, 240)}`,
      };
    }

    const treeRes = await runGitCmd(repoRoot, ['write-tree'], { env: idxEnv, timeoutMs: 10_000 });
    if (!treeRes.ok || !treeRes.stdout.trim()) {
      return {
        ok: false,
        isGitRepo: true,
        treeOid: null,
        headCommit,
        headTreeOid,
        hasChanges: files.length > 0,
        files,
        skippedLarge,
        embeddedGitDirs,
        error: `计算候选树 OID 失败：${treeRes.stderr.trim().slice(0, 240)}`,
      };
    }

    const treeOid = treeRes.stdout.trim();
    if (options?.pinRunId && VALID_GIT_OID_RE.test(treeOid)) {
      const pinRes = await pinRunSnapshotRef(repoRoot, options.pinRunId, treeOid, options.pinSlot || 'candidate');
      if (!pinRes.ok) {
        return {
          ok: false,
          isGitRepo: true,
          treeOid: null,
          headCommit,
          headTreeOid,
          hasChanges: treeOid !== headTreeOid,
          files,
          skippedLarge,
          embeddedGitDirs,
          error: `无法固定快照防回收引用 (${pinRes.refName || 'refs/tenon/snapshots'})，已拒绝报告候选快照成功`,
        };
      }
    }
    return {
      ok: true,
      isGitRepo: true,
      treeOid,
      headCommit,
      headTreeOid,
      hasChanges: treeOid !== headTreeOid,
      files,
      skippedLarge,
      embeddedGitDirs,
      capturedAt: new Date().toISOString(),
    };
  } finally {
    await fs.unlink(tmpIndexPath).catch(() => {});
    await fs.unlink(`${tmpIndexPath}.lock`).catch(() => {});
  }
}

export function createInitialDeliveryLedger(baseline = {}, { worktreePath = null, taskBranch = null } = {}) {
  return {
    repoRoot: baseline.repoRoot || null,
    baseBranch: baseline.baseBranch || null,
    baseCommit: baseline.baseCommit || null,
    baseTreeOid: baseline.baseTreeOid || null,
    taskBranch: taskBranch || null,
    worktreePath: worktreePath || null,
    candidateTreeOid: null,
    candidateFiles: [],
    reviewedTreeOid: null,
    reviewedAt: null,
    reviewOverridden: false,
    overrideGateId: null,
    commitSha: null,
    commitTreeOid: null,
    commitMessage: '',
    committedBranch: null,
    committedAt: null,
    pushedBranch: null,
    pushedRemote: null,
    pushedSha: null,
    pushedAt: null,
    prUrl: null,
    prNumber: null,
  };
}

export function buildDefaultCommitMessage(run) {
  const rawTitle = String(run?.title || run?.prompt || 'update workspace')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  const subject = /^feat|fix|chore|refactor|docs|test/i.test(rawTitle)
    ? rawTitle
    : `feat: ${rawTitle}`;
  const lines = [subject, ''];
  if (run?.id) lines.push(`TENON-Run: ${run.id}`);
  if (run?.delivery?.reviewedTreeOid) {
    lines.push(
      `TENON-Reviewed-Tree: ${run.delivery.reviewedTreeOid}${run.delivery.reviewOverridden ? ' (human-override)' : ''}`
    );
  }
  if (run?.approvedContract?.gateId) {
    lines.push(`TENON-Approved-Gate: ${run.approvedContract.gateId}`);
  }
  return lines.join('\n');
}

async function resolveGitAuthorEnv(cwd) {
  const [nameRes, emailRes] = await Promise.all([
    runGitCmd(cwd, ['config', 'user.name'], { timeoutMs: 3000 }),
    runGitCmd(cwd, ['config', 'user.email'], { timeoutMs: 3000 }),
  ]);
  const env = {};
  if (!nameRes.ok || !nameRes.stdout.trim()) {
    env.GIT_AUTHOR_NAME = 'TENON Workbench';
    env.GIT_COMMITTER_NAME = 'TENON Workbench';
  }
  if (!emailRes.ok || !emailRes.stdout.trim()) {
    env.GIT_AUTHOR_EMAIL = 'tenon@localhost';
    env.GIT_COMMITTER_EMAIL = 'tenon@localhost';
  }
  return env;
}

/**
 * Inspects live delivery status (including post-review tree drift detection) for a run.
 */
export async function inspectRunDeliveryStatus(run) {
  const workDir = run?.effectiveWorkDir || run?.workspaceDir;
  const delivery = run?.delivery || {};
  let workDirExists = false;
  if (workDir) {
    try {
      const st = await fs.stat(workDir);
      workDirExists = st.isDirectory();
    } catch {
      workDirExists = false;
    }
  }

  // Even if temporary worktree was cleaned up after committing, commit still lives in workspaceDir!
  const repoDir = workDirExists ? workDir : run?.workspaceDir;
  if (!repoDir) {
    return { ok: false, error: '未配置工作区目录' };
  }

  const candidate = workDirExists
    ? await captureCandidateTree(workDir)
    : { ok: true, isGitRepo: Boolean(run?.isGitRepo), treeOid: delivery.commitTreeOid || null, hasChanges: false, files: [] };

  const reviewedTreeOid = delivery.reviewedTreeOid || null;
  const reviewBlocked = Boolean(
    run?.status === 'blocked' ||
    (run?.reviewVerdict && run.reviewVerdict.passed === false && !delivery.reviewOverridden)
  );
  const captureFailed = Boolean(workDirExists && !candidate.ok && (candidate.isGitRepo || run?.isGitRepo));
  if (captureFailed) {
    return {
      ok: false,
      liveCaptureOk: false,
      error: candidate.error || '无法读取当前 Git 候选树状态，核验不可用',
      liveCaptureError: candidate.error || '无法读取当前 Git 候选树状态，核验不可用',
      workDirExists,
      isGitRepo: true,
      liveTreeOid: null,
      hasUncommittedChanges: Boolean(candidate.hasChanges),
      liveFiles: candidate.files || [],
      reviewedTreeOid,
      reviewBlocked,
      treeVerified: false,
      treeDrift: false,
      suggestedCommitMessage: delivery.commitMessage || buildDefaultCommitMessage(run),
      delivery,
    };
  }

  const liveTreeOid = candidate.ok ? (candidate.treeOid || null) : null;
  const treeDrift = Boolean(
    workDirExists &&
    candidate.ok &&
    reviewedTreeOid &&
    liveTreeOid &&
    liveTreeOid !== reviewedTreeOid &&
    (!delivery.commitSha || liveTreeOid !== delivery.commitTreeOid)
  );

  return {
    ok: true,
    liveCaptureOk: Boolean(candidate.ok),
    liveCaptureError: null,
    workDirExists,
    isGitRepo: Boolean(candidate.isGitRepo),
    liveTreeOid,
    hasUncommittedChanges: Boolean(candidate.hasChanges),
    liveFiles: candidate.files || [],
    reviewedTreeOid,
    reviewBlocked,
    treeVerified: Boolean(
      candidate.ok && !reviewBlocked && reviewedTreeOid && liveTreeOid && reviewedTreeOid === liveTreeOid
    ),
    treeDrift,
    suggestedCommitMessage: delivery.commitMessage || buildDefaultCommitMessage(run),
    delivery,
  };
}

/**
 * Commits verified changes to the run's isolated task branch (`tenon/<runId>`) idempotently.
 * - If running inside a managed worktree on `tenon/<runId>`, commits directly in the worktree.
 * - If running in-place (`!run.worktreePath`), writes a commit via `git commit-tree` + `git update-ref`
 *   onto `refs/heads/tenon/<runId>` WITHOUT switching the user's live IDE branch (unless `checkoutBranch: true`)!
 */
export async function commitRunDeliverable(run, options = {}) {
  const workDir = run?.effectiveWorkDir || run?.workspaceDir;
  if (!workDir) {
    const err = new Error('找不到任务对应的工作目录');
    err.statusCode = 400;
    err.code = 'missing_workdir';
    throw err;
  }

  const delivery = { ...(run.delivery || {}) };
  const taskBranch =
    String(options.branchName || delivery.taskBranch || formatTaskBranchName(run.id)).trim();

  const refCheck = await runGitCmd(workDir, ['check-ref-format', '--branch', taskBranch], { timeoutMs: 4000 });
  if (!refCheck.ok) {
    const err = new Error(`任务分支名不合法：${taskBranch}`);
    err.statusCode = 400;
    err.code = 'invalid_branch';
    throw err;
  }

  // Lock expected branch tip & symbolic HEAD BEFORE capturing candidate tree so no later commit can sneak in as parent!
  const [symHead, existingBranchTip] = await Promise.all([
    runGitCmd(workDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: 4000 }),
    runGitCmd(workDir, ['rev-parse', '--verify', `refs/heads/${taskBranch}`], { timeoutMs: 4000 }),
  ]);
  const currentBranch = symHead.ok ? symHead.stdout.trim() : '';
  const isWorktreeOnTaskBranch = Boolean(run.worktreePath) && currentBranch === taskBranch;
  const oldTip = existingBranchTip.ok && existingBranchTip.stdout.trim() ? existingBranchTip.stdout.trim() : '';

  const candidate = await captureCandidateTree(workDir);
  if (!candidate.ok) {
    const err = new Error(candidate.error || '无法读取当前 Git 候选树状态');
    err.statusCode = 400;
    err.code = 'candidate_tree_failed';
    throw err;
  }

  if (isWorktreeOnTaskBranch && oldTip && candidate.headCommit && candidate.headCommit !== oldTip) {
    const err = new Error('采集候选快照期间任务分支尖端发生并发变更，已中止提交，请重试');
    err.statusCode = 409;
    err.code = 'branch_ref_conflict';
    throw err;
  }

  // 1. Strict Idempotency Check: if `commitSha` already exists, is still on `refs/heads/<taskBranch>`,
  //    AND its tree matches `candidate.treeOid`, return idempotently without creating a duplicate commit!
  if (delivery.commitSha) {
    const [ancRes, commitTreeRes] = await Promise.all([
      runGitCmd(workDir, ['merge-base', '--is-ancestor', delivery.commitSha, `refs/heads/${taskBranch}`], {
        timeoutMs: 4000,
      }),
      runGitCmd(workDir, ['rev-parse', '--verify', `${delivery.commitSha}^{tree}`], { timeoutMs: 4000 }),
    ]);
    const committedTree = commitTreeRes.ok ? commitTreeRes.stdout.trim() : '';
    if (ancRes.ok && committedTree && committedTree === candidate.treeOid) {
      return {
        ok: true,
        idempotent: true,
        commitSha: delivery.commitSha,
        commitTreeOid: committedTree,
        branch: taskBranch,
        delivery,
      };
    }
  }

  // 2. Enforce Pre-CI Gate & Reviewed-Tree Integrity (block rejected, missing OID, or post-review mutated trees unless explicitly confirmed FOR THIS EXACT TREE OID!)
  const allowUnreviewedDrift = options.allowUnreviewedDrift === true;
  const confirmedTreeOid = typeof options.confirmedTreeOid === 'string' ? options.confirmedTreeOid.trim() : '';
  const isReviewBlocked = Boolean(
    run?.status === 'blocked' ||
    (run?.reviewVerdict && run.reviewVerdict.passed === false && !delivery.reviewOverridden)
  );
  const requiresReviewedTree = Boolean(
    run?.mode === 'full-pipeline' ||
    run?.mode === 'codex-review' ||
    run?.reviewVerdict?.passed === true
  );
  const missingReviewedTree = Boolean(requiresReviewedTree && !delivery.reviewedTreeOid);
  const hasTreeDrift = Boolean(delivery.reviewedTreeOid && candidate.treeOid !== delivery.reviewedTreeOid);
  const needsExplicitOverride = isReviewBlocked || missingReviewedTree || hasTreeDrift;

  if (needsExplicitOverride) {
    if (!allowUnreviewedDrift) {
      if (isReviewBlocked) {
        const err = new Error('当前变更未通过 Pre-CI 审查门禁且未经人工强制放行，请先修复阻塞项或勾选确认放行后再提交');
        err.statusCode = 409;
        err.code = 'review_blocked';
        err.liveTreeOid = candidate.treeOid;
        throw err;
      }
      if (missingReviewedTree) {
        const err = new Error(
          '当前已过审或完整流水线任务缺少有效已审树指纹 OID，已拒绝交付；请重新运行 Pre-CI 审查或显式确认放行未审变更'
        );
        err.statusCode = 409;
        err.code = 'unreviewed_tree';
        err.liveTreeOid = candidate.treeOid;
        throw err;
      }
      const err = new Error(
        `候选代码树在 Pre-CI 审查后发生了未审变更（已审树 ${delivery.reviewedTreeOid.slice(0, 10)} ≠ 当前树 ${candidate.treeOid.slice(0, 10)}）。请重新运行审查，或显式确认放行未审变更。`
      );
      err.statusCode = 409;
      err.code = 'tree_drift';
      err.reviewedTreeOid = delivery.reviewedTreeOid;
      err.liveTreeOid = candidate.treeOid;
      throw err;
    }

    // Bind explicit unreviewed override strictly to the exact tree OID the user saw and confirmed!
    if (!VALID_GIT_OID_RE.test(confirmedTreeOid) || confirmedTreeOid !== candidate.treeOid) {
      const err = new Error(
        `人工放行未绑定或未匹配当前最新候选树（确认树 ${confirmedTreeOid ? confirmedTreeOid.slice(0, 10) : '未提供'} ≠ 当前树 ${candidate.treeOid.slice(0, 10)}），请刷新核验后重新确认`
      );
      err.statusCode = 409;
      err.code = 'confirmed_tree_mismatch';
      err.liveTreeOid = candidate.treeOid;
      throw err;
    }
  }

  if (!candidate.hasChanges) {
    const err = new Error('当前工作目录没有可提交的文件变更');
    err.statusCode = 400;
    err.code = 'nothing_to_commit';
    throw err;
  }

  const message = String(options.message || buildDefaultCommitMessage(run)).trim();
  if (!message) {
    const err = new Error('请填写 Commit 提交说明');
    err.statusCode = 400;
    err.code = 'empty_message';
    throw err;
  }

  const authorEnv = await resolveGitAuthorEnv(workDir);
  const parentSha = oldTip || candidate.headCommit;
  const parentTreeRes = parentSha
    ? await runGitCmd(workDir, ['rev-parse', '--verify', `${parentSha}^{tree}`], { timeoutMs: 4000 })
    : { ok: false, stdout: '' };
  const parentTreeOid = parentTreeRes.ok ? parentTreeRes.stdout.trim() : '';

  // Prevent zero-diff duplicate commit if branch tip already has exact same tree
  if (parentSha && parentTreeOid && parentTreeOid === candidate.treeOid) {
    // Always re-verify `refs/heads/<taskBranch>` regardless of whether worktree is checked out on another branch!
    const curTipRes = await runGitCmd(workDir, ['rev-parse', '--verify', `refs/heads/${taskBranch}`], { timeoutMs: 4000 });
    const curTip = curTipRes.ok ? curTipRes.stdout.trim() : '';
    if (oldTip ? curTip !== oldTip : Boolean(curTip && curTip !== parentSha)) {
      const err = new Error(`任务分支 refs/heads/${taskBranch} 已发生并发变更，已中止同树复用`);
      err.statusCode = 409;
      err.code = 'branch_ref_conflict';
      throw err;
    }
    return {
      ok: true,
      idempotent: true,
      commitSha: parentSha,
      commitTreeOid: candidate.treeOid,
      branch: taskBranch,
      delivery: {
        ...delivery,
        taskBranch,
        commitSha: parentSha,
        commitTreeOid: candidate.treeOid,
        committedBranch: taskBranch,
      },
    };
  }

  const ctArgs = ['commit-tree', candidate.treeOid];
  if (parentSha) ctArgs.push('-p', parentSha);
  ctArgs.push('-F', '-');
  const ctRes = await runGitCmd(workDir, ctArgs, {
    input: message,
    env: authorEnv,
    timeoutMs: 15_000,
  });
  if (!ctRes.ok || !ctRes.stdout.trim()) {
    throw new Error(`git commit-tree 失败：${ctRes.stderr.trim().slice(0, 280)}`);
  }
  const commitSha = ctRes.stdout.trim();

  const updArgs = ['update-ref', `refs/heads/${taskBranch}`, commitSha, oldTip || ZERO_GIT_OID];
  const updRes = await runGitCmd(workDir, updArgs, { timeoutMs: 6000 });
  if (!updRes.ok) {
    const err = new Error(`分支引用 refs/heads/${taskBranch} 并发变更，CAS 更新失败：${updRes.stderr.trim().slice(0, 240)}`);
    err.statusCode = 409;
    err.code = 'branch_ref_conflict';
    throw err;
  }

  // Read back actual tree OID from the committed object before stamping the ledger
  const verifyTreeRes = await runGitCmd(workDir, ['rev-parse', '--verify', `${commitSha}^{tree}`], {
    timeoutMs: 4000,
  });
  const actualCommitTree = verifyTreeRes.ok ? verifyTreeRes.stdout.trim() : '';
  if (!actualCommitTree || actualCommitTree !== candidate.treeOid) {
    throw new Error(
      `提交完整性校验失败：实际提交树 (${actualCommitTree.slice(0, 10) || 'empty'}) 与已核验候选树 (${candidate.treeOid.slice(0, 10)}) 不一致`
    );
  }

  // Sync ONLY `.git/index` via 2-way non-clobbering `git read-tree -m <oldTree> <newTree>`
  // (NEVER moves HEAD/branch ref and refuses to clobber conflicting concurrent index entries!)
  if (isWorktreeOnTaskBranch) {
    const tipCheck = await runGitCmd(workDir, ['rev-parse', '--verify', `refs/heads/${taskBranch}`], { timeoutMs: 4000 });
    if (tipCheck.ok && tipCheck.stdout.trim() === commitSha) {
      const mergeBaseTree = parentTreeOid || GIT_EMPTY_TREE;
      await runGitCmd(workDir, ['read-tree', '-m', mergeBaseTree, actualCommitTree], { timeoutMs: 8000 }).catch(() => {});
    }
  }

  const now = new Date().toISOString();
  const nextDelivery = {
    ...delivery,
    taskBranch,
    candidateTreeOid: candidate.treeOid,
    candidateFiles: candidate.files,
    commitSha,
    commitTreeOid: actualCommitTree,
    commitMessage: message,
    committedBranch: taskBranch,
    committedAt: now,
    ...(needsExplicitOverride
      ? {
          unreviewedCommitAccepted: true,
          unreviewedCommitTreeOid: actualCommitTree,
        }
      : {}),
  };

  return {
    ok: true,
    idempotent: false,
    commitSha,
    commitTreeOid: actualCommitTree,
    branch: taskBranch,
    delivery: nextDelivery,
  };
}

export async function pushRunDeliverable(run, options = {}) {
  const repoDir = run?.workspaceDir || run?.effectiveWorkDir;
  const delivery = { ...(run?.delivery || {}) };
  const branch = String(options.branchName || delivery.committedBranch || delivery.taskBranch || '').trim();
  const commitSha = String(delivery.commitSha || '').trim();
  if (!commitSha || !VALID_GIT_OID_RE.test(commitSha) || !branch) {
    const err = new Error('请先完成本地 Commit 提交后再推送分支');
    err.statusCode = 400;
    err.code = 'commit_required';
    throw err;
  }
  const refCheck = await runGitCmd(repoDir, ['check-ref-format', '--branch', branch], { timeoutMs: 4000 });
  if (!refCheck.ok) {
    const err = new Error(`推送目标分支名不合法：${branch}`);
    err.statusCode = 400;
    err.code = 'invalid_branch';
    throw err;
  }
  const remote = String(options.remote || 'origin').trim() || 'origin';
  if (remote.startsWith('-')) {
    const err = new Error(`远端名不合法：${remote}`);
    err.statusCode = 400;
    err.code = 'invalid_remote';
    throw err;
  }

  // Re-verify commit object tree integrity against ledger (catches legacy or tampered ledgers before push!)
  const commitTreeRes = await runGitCmd(repoDir, ['rev-parse', '--verify', `${commitSha}^{tree}`], {
    timeoutMs: 4000,
  });
  const actualCommitTree = commitTreeRes.ok ? commitTreeRes.stdout.trim() : '';
  if (!actualCommitTree) {
    const err = new Error(`本地仓库中找不到已交付提交 ${commitSha.slice(0, 8)}，无法推送`);
    err.statusCode = 409;
    err.code = 'commit_missing';
    throw err;
  }
  const expectedTree =
    delivery.commitTreeOid ||
    delivery.unreviewedCommitTreeOid ||
    (!delivery.unreviewedCommitAccepted ? delivery.reviewedTreeOid : '');
  if (!expectedTree || !VALID_GIT_OID_RE.test(expectedTree)) {
    const err = new Error('旧版或残缺交付台账缺少有效树指纹（commitTreeOid / reviewedTreeOid），请重新核验提交后再推送');
    err.statusCode = 409;
    err.code = 'missing_tree_fingerprint';
    throw err;
  }
  if (actualCommitTree !== expectedTree) {
    const err = new Error(
      `提交 ${commitSha.slice(0, 8)} 的实际树指纹 (${actualCommitTree.slice(0, 10)}) 与台账记录 (${expectedTree.slice(0, 10)}) 不一致，已拒绝推送`
    );
    err.statusCode = 409;
    err.code = 'commit_tree_mismatch';
    throw err;
  }

  const remoteInfo = await resolveRemoteRepoInfo(repoDir, remote);
  if (remoteInfo.mismatch) {
    const err = new Error(
      `远端 ${remote} 的 fetch URL (${remoteInfo.fetchUrl}) 与 pushurl (${remoteInfo.pushUrl}) 指向不同仓库或包含多个推送地址，已拒绝推送以防推送目标与 PR 仓库错位`
    );
    err.statusCode = 409;
    err.code = 'remote_url_mismatch';
    throw err;
  }
  if (!remoteInfo.pushUrl) {
    const err = new Error(`远端 ${remote} 未配置有效的推送仓库地址，无法推送`);
    err.statusCode = 400;
    err.code = 'missing_remote_url';
    throw err;
  }
  const repoSlug = remoteInfo.slug;

  // Push the EXACT delivered commit SHA directly to the verified single literal push URL
  // (bypassing remote-name config lookup so a concurrent second `pushurl` can NEVER hijack or fan out the push!)
  const pushRes = await runGitCmd(repoDir, ['push', remoteInfo.pushUrl, `${commitSha}:refs/heads/${branch}`], {
    timeoutMs: 45_000,
  });
  if (!pushRes.ok) {
    const err = new Error(`推送提交 ${commitSha.slice(0, 8)} 到 ${remote}/${branch} 失败：${(pushRes.stderr || pushRes.stdout).trim().slice(0, 320)}`);
    err.statusCode = 502;
    err.code = 'push_failed';
    throw err;
  }
  // Best-effort update local remote-tracking ref without touching push target
  await runGitCmd(repoDir, ['update-ref', `refs/remotes/${remote}/${branch}`, commitSha], { timeoutMs: 4000 }).catch(() => {});
  const nextDelivery = {
    ...delivery,
    commitTreeOid: actualCommitTree,
    pushedBranch: branch,
    pushedRemote: remote,
    pushedRemoteUrl: remoteInfo.pushUrl || null,
    pushedRepoSlug: repoSlug || delivery.pushedRepoSlug || null,
    pushedSha: commitSha,
    pushedAt: new Date().toISOString(),
  };
  return {
    ok: true,
    remote,
    branch,
    pushedSha: commitSha,
    repoSlug: repoSlug || null,
    delivery: nextDelivery,
  };
}

function isSafeHttpUrl(raw = '') {
  try {
    const parsed = new URL(String(raw || '').trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export async function createOrFindDraftPr(run, options = {}) {
  const repoDir = run?.workspaceDir || run?.effectiveWorkDir;
  const delivery = { ...(run?.delivery || {}) };
  const commitSha = String(delivery.commitSha || '').trim();
  const headBranch = String(options.headBranch || delivery.pushedBranch || delivery.committedBranch || delivery.taskBranch || '').trim();
  if (!commitSha || !VALID_GIT_OID_RE.test(commitSha) || !headBranch) {
    const err = new Error('创建 Draft PR 前请先完成 Commit 与 Push');
    err.statusCode = 400;
    err.code = 'push_required';
    throw err;
  }
  if (!delivery.pushedBranch || delivery.pushedSha !== commitSha) {
    const err = new Error(
      `已交付提交 ${commitSha.slice(0, 8)} 尚未完成推送（或推送记录已过时），请先点击 Push 推送该提交后再创建 Draft PR`
    );
    err.statusCode = 409;
    err.code = 'push_required';
    throw err;
  }

  const remote = String(options.remote || delivery.pushedRemote || 'origin').trim() || 'origin';
  if (remote.startsWith('-')) {
    const err = new Error(`远端名不合法：${remote}`);
    err.statusCode = 400;
    err.code = 'invalid_remote';
    throw err;
  }

  const remoteInfo = await resolveRemoteRepoInfo(repoDir, remote);
  if (remoteInfo.mismatch) {
    const err = new Error(
      `远端 ${remote} 的 fetch URL (${remoteInfo.fetchUrl}) 与 pushurl (${remoteInfo.pushUrl}) 指向不同仓库，已拒绝创建或复用 Draft PR`
    );
    err.statusCode = 409;
    err.code = 'remote_url_mismatch';
    throw err;
  }
  const repoSlug = remoteInfo.slug;
  if (delivery.pushedRepoSlug && repoSlug && delivery.pushedRepoSlug.toLowerCase() !== repoSlug.toLowerCase()) {
    const err = new Error(
      `远端 ${remote} 当前仓库 (${repoSlug}) 与推送时记录仓库 (${delivery.pushedRepoSlug}) 不一致，已拒绝创建 Draft PR`
    );
    err.statusCode = 409;
    err.code = 'remote_repo_mismatch';
    throw err;
  }
  if (delivery.pushedRemoteUrl && remoteInfo.pushUrl && delivery.pushedRemoteUrl !== remoteInfo.pushUrl) {
    const err = new Error(`远端 ${remote} 推送地址已变更，与推送提交时不一致，已拒绝创建 Draft PR`);
    err.statusCode = 409;
    err.code = 'remote_url_mismatch';
    throw err;
  }
  const ghRepoArgs = repoSlug ? ['--repo', repoSlug] : [];

  // Verify the exact push target remote branch tip actually points to the exact delivered commit SHA
  const lsTarget = remoteInfo.pushUrl || remote;
  const lsRemoteRes = await runGitCmd(repoDir, ['ls-remote', lsTarget, `refs/heads/${headBranch}`], {
    timeoutMs: 15_000,
  });
  if (!lsRemoteRes.ok) {
    const err = new Error(`无法核对远端分支 ${remote}/${headBranch} 状态：${(lsRemoteRes.stderr || lsRemoteRes.stdout).trim().slice(0, 240)}`);
    err.statusCode = 502;
    err.code = 'remote_check_failed';
    throw err;
  }
  const remoteLine = lsRemoteRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.endsWith(`\trefs/heads/${headBranch}`));
  const remoteTipSha = remoteLine ? remoteLine.split(/\s+/)[0] : '';
  if (!remoteTipSha || remoteTipSha !== commitSha) {
    const err = new Error(
      `远端分支 ${remote}/${headBranch} 当前尖端 (${remoteTipSha ? remoteTipSha.slice(0, 8) : '缺失'}) 与已交付提交 (${commitSha.slice(0, 8)}) 不一致，已拒绝创建或复用 Draft PR`
    );
    err.statusCode = 409;
    err.code = 'remote_tip_mismatch';
    throw err;
  }

  let baseBranch = String(options.baseBranch || delivery.baseBranch || '').trim();
  if (!baseBranch || baseBranch === 'HEAD') {
    const symRemote = await runGitCmd(repoDir, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], {
      timeoutMs: 4000,
    });
    if (symRemote.ok && symRemote.stdout.trim()) {
      baseBranch = symRemote.stdout.trim().replace(new RegExp(`^${remote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), '');
    } else {
      baseBranch = '';
    }
  }

  // 1. Idempotency query scoped to exact `--repo`, `headBranch`, `baseBranch`, verifying draft status & headRefOid!
  const listArgs = [
    'pr',
    'list',
    ...ghRepoArgs,
    '--head',
    headBranch,
    '--state',
    'open',
    '--json',
    'number,url,isDraft,headRefOid,headRefName,baseRefName',
    '--limit',
    '5',
  ];
  if (baseBranch) listArgs.push('--base', baseBranch);
  const existingRes = await execProcessWithInput('gh', listArgs, {
    cwd: repoDir,
    timeoutMs: 15_000,
  });
  if (existingRes.ok && existingRes.stdout.trim()) {
    let arr = null;
    try {
      arr = JSON.parse(existingRes.stdout);
    } catch {
      arr = null;
    }
    if (Array.isArray(arr) && arr.length > 0) {
      const matching = arr.filter(
        (p) =>
          p &&
          (!p.headRefName || p.headRefName === headBranch) &&
          (!baseBranch || !p.baseRefName || p.baseRefName === baseBranch)
      );
      const nonDraft = matching.find((p) => p.isDraft === false && p.url);
      if (nonDraft) {
        const err = new Error(
          `分支 ${headBranch} 已存在非草稿开放 PR #${nonDraft.number || '?'} (${nonDraft.url})，未将其伪装为 Draft PR`
        );
        err.statusCode = 409;
        err.code = 'pr_not_draft';
        throw err;
      }
      const existingDraft = matching.find((p) => p.isDraft === true && p.url && isSafeHttpUrl(p.url));
      if (existingDraft) {
        if (!existingDraft.headRefOid || existingDraft.headRefOid !== commitSha) {
          const err = new Error(
            `已有 Draft PR #${existingDraft.number || '?'} 指向提交 ${String(existingDraft.headRefOid || '未知').slice(0, 8)}，与已交付提交 ${commitSha.slice(0, 8)} 不一致`
          );
          err.statusCode = 409;
          err.code = 'pr_head_mismatch';
          throw err;
        }
        if (repoSlug && !String(existingDraft.url).toLowerCase().includes(`/${repoSlug.toLowerCase()}/pull/`)) {
          const err = new Error(`已有 PR 链接 (${existingDraft.url}) 不属于目标仓库 ${repoSlug}`);
          err.statusCode = 409;
          err.code = 'remote_repo_mismatch';
          throw err;
        }
        const safeUrl = String(existingDraft.url).trim();
        const safeNum = Number.isFinite(Number(existingDraft.number)) ? Number(existingDraft.number) : null;
        const nextDelivery = {
          ...delivery,
          prUrl: safeUrl,
          prNumber: safeNum,
        };
        return {
          ok: true,
          idempotent: true,
          prUrl: safeUrl,
          prNumber: safeNum,
          delivery: nextDelivery,
        };
      }
    }
  }

  const defaultTitle = String(
    options.title || (delivery.commitMessage ? delivery.commitMessage.split(/\r?\n/)[0] : run.title) || 'TENON Deliverable'
  )
    .trim()
    .slice(0, 120);
  const defaultBody = String(
    options.body ||
      [
        '## 变更摘要',
        run?.gemini?.summaryText || run?.codex?.execText?.slice(0, 1600) || run?.prompt || '',
        '',
        '## TENON 门禁可追溯凭证',
        `- Run ID: \`${run.id}\``,
        `- Base Commit: \`${delivery.baseCommit || 'N/A'}\``,
        `- Reviewed Tree: \`${delivery.reviewedTreeOid || 'unreviewed'}\`${delivery.reviewOverridden ? ' *(人工强制放行)*' : ''}`,
        `- Delivered Commit: \`${delivery.commitSha}\``,
      ].join('\n')
  );

  const createArgs = ['pr', 'create', ...ghRepoArgs, '--draft', '--head', headBranch, '--title', defaultTitle, '--body-file', '-'];
  if (baseBranch) createArgs.push('--base', baseBranch);
  const createRes = await execProcessWithInput('gh', createArgs, {
    cwd: repoDir,
    input: defaultBody,
    timeoutMs: 25_000,
  });
  if (!createRes.ok) {
    const err = new Error(`创建 GitHub Draft PR 失败：${(createRes.stderr || createRes.stdout).trim().slice(0, 320)}`);
    err.statusCode = 502;
    err.code = 'pr_create_failed';
    throw err;
  }

  const urlMatch = createRes.stdout.trim().match(/https?:\/\/[^\s"'<>]+/i);
  if (!urlMatch || !isSafeHttpUrl(urlMatch[0])) {
    const err = new Error('gh pr create 未返回有效的 HTTP(S) PR 链接');
    err.statusCode = 502;
    err.code = 'pr_invalid_url';
    throw err;
  }
  const prUrl = urlMatch[0];

  // Post-create verification: confirm created PR belongs to exact repo, draft state, base branch, and delivered SHA!
  const viewArgs = ['pr', 'view', prUrl, ...ghRepoArgs, '--json', 'number,url,isDraft,headRefOid,headRefName,baseRefName'];
  const viewRes = await execProcessWithInput('gh', viewArgs, {
    cwd: repoDir,
    timeoutMs: 15_000,
  });
  if (!viewRes.ok || !viewRes.stdout.trim()) {
    const err = new Error(`无法回读验证新建 Draft PR (${prUrl}) 的提交与草稿状态`);
    err.statusCode = 502;
    err.code = 'pr_verify_failed';
    throw err;
  }
  let createdMeta = null;
  try {
    createdMeta = JSON.parse(viewRes.stdout);
  } catch {
    createdMeta = null;
  }
  if (
    !createdMeta ||
    createdMeta.isDraft !== true ||
    createdMeta.headRefOid !== commitSha ||
    (createdMeta.headRefName && createdMeta.headRefName !== headBranch) ||
    (baseBranch && createdMeta.baseRefName && createdMeta.baseRefName !== baseBranch) ||
    (repoSlug && !String(createdMeta.url || prUrl).toLowerCase().includes(`/${repoSlug.toLowerCase()}/pull/`))
  ) {
    const err = new Error(
      `新建 PR (${prUrl}) 回读校验不通过（isDraft=${createdMeta?.isDraft}, head=${createdMeta?.headRefOid?.slice(0, 8) || 'N/A'}, expected=${commitSha.slice(0, 8)}）`
    );
    err.statusCode = 409;
    err.code = 'pr_verify_mismatch';
    throw err;
  }

  const verifiedUrl = isSafeHttpUrl(createdMeta.url) ? String(createdMeta.url).trim() : prUrl;
  const numMatch = verifiedUrl.match(/\/pull\/(\d+)/);
  const prNumber = Number.isFinite(Number(createdMeta.number))
    ? Number(createdMeta.number)
    : (numMatch ? Number(numMatch[1]) : null);
  const nextDelivery = {
    ...delivery,
    prUrl: verifiedUrl,
    prNumber,
  };

  return {
    ok: true,
    idempotent: false,
    prUrl: verifiedUrl,
    prNumber,
    delivery: nextDelivery,
  };
}

const VALID_RECOVERY_TARGETS = new Set(['auto', 'commit', 'reviewed', 'candidate']);

function isInsideRootDir(rootDir, targetPath) {
  const normRoot = path.resolve(stripWinVerbatimPrefix(rootDir));
  const normTarget = path.resolve(stripWinVerbatimPrefix(targetPath));
  const a = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const b = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  if (a === b) return false;
  const prefix = a.endsWith(path.sep) ? a : `${a}${path.sep}`;
  return b.startsWith(prefix);
}

/**
 * Creates a brand-new isolated recovery Git worktree from a persisted server-side snapshot
 * (`commitSha`, `reviewedTreeOid`, or `candidateTreeOid`) without touching the user's
 * active workspace, `.git/index`, or original branch.
 */
export async function createRecoveryWorktree(run, options = {}) {
  const delivery = run?.delivery || {};
  const repoDirRaw = delivery.repoRoot || run?.workspaceDir || '';
  if (!repoDirRaw) {
    const err = new Error('缺少 Git 仓库路径，无法创建恢复工作树');
    err.statusCode = 400;
    err.code = 'missing_repo';
    throw err;
  }
  const repoDir = path.resolve(stripWinVerbatimPrefix(repoDirRaw));

  const target = VALID_RECOVERY_TARGETS.has(String(options.target || 'auto').trim())
    ? String(options.target || 'auto').trim()
    : 'auto';

  let resolvedTarget = '';
  let resolvedOid = '';
  if (target === 'commit') {
    resolvedTarget = 'commit';
    resolvedOid = String(delivery.commitSha || '').trim();
  } else if (target === 'reviewed') {
    resolvedTarget = 'reviewed';
    resolvedOid = String(delivery.reviewedTreeOid || '').trim();
  } else if (target === 'candidate') {
    resolvedTarget = 'candidate';
    resolvedOid = String(delivery.candidateTreeOid || '').trim();
  } else {
    if (delivery.commitSha) {
      resolvedTarget = 'commit';
      resolvedOid = String(delivery.commitSha).trim();
    } else if (delivery.reviewedTreeOid) {
      resolvedTarget = 'reviewed';
      resolvedOid = String(delivery.reviewedTreeOid).trim();
    } else if (delivery.candidateTreeOid) {
      resolvedTarget = 'candidate';
      resolvedOid = String(delivery.candidateTreeOid).trim();
    }
  }

  if (!resolvedOid || !VALID_GIT_OID_RE.test(resolvedOid)) {
    const err = new Error('该运行记录尚未保存有效的 Git Commit 或候选树快照 OID');
    err.statusCode = 400;
    err.code = 'no_snapshot_available';
    throw err;
  }

  const objTypeRes = await runGitCmd(repoDir, ['cat-file', '-t', resolvedOid], { timeoutMs: 5000 });
  const objType = objTypeRes.ok ? objTypeRes.stdout.trim() : '';
  if (objType !== 'commit' && objType !== 'tree') {
    const err = new Error(`快照对象 ${resolvedOid.slice(0, 10)} 已不可用或被 git gc 回收`);
    err.statusCode = 410;
    err.code = 'snapshot_pruned';
    throw err;
  }

  let recoverCommitSha = resolvedOid;
  if (objType === 'tree') {
    const authorEnv = await resolveGitAuthorEnv(repoDir);
    const ctArgs = ['commit-tree', resolvedOid];
    const baseCommit = String(delivery.baseCommit || '').trim();
    if (baseCommit && VALID_GIT_OID_RE.test(baseCommit)) {
      const baseCheck = await runGitCmd(repoDir, ['cat-file', '-t', baseCommit], { timeoutMs: 4000 });
      if (baseCheck.ok && baseCheck.stdout.trim() === 'commit') {
        ctArgs.push('-p', baseCommit);
      }
    }
    ctArgs.push('-F', '-');
    const commitMsg = [
      `chore(tenon): snapshot recovery from ${resolvedTarget} tree ${resolvedOid.slice(0, 10)}`,
      '',
      `TENON-Run: ${run.id}`,
      `TENON-Snapshot-Target: ${resolvedTarget}`,
      `TENON-Snapshot-Tree: ${resolvedOid}`,
    ].join('\n');
    const ctRes = await runGitCmd(repoDir, ctArgs, {
      input: commitMsg,
      env: authorEnv,
      timeoutMs: 12_000,
    });
    if (!ctRes.ok || !VALID_GIT_OID_RE.test(ctRes.stdout.trim())) {
      const err = new Error(`无法从树对象构造恢复提交：${ctRes.stderr.trim().slice(0, 240)}`);
      err.statusCode = 410;
      err.code = 'snapshot_pruned';
      throw err;
    }
    recoverCommitSha = ctRes.stdout.trim();
  }

  const worktreesRoot = path.resolve(
    stripWinVerbatimPrefix(options.worktreesRoot || path.join(os.homedir(), '.tenon', 'worktrees'))
  );
  await fs.mkdir(worktreesRoot, { recursive: true });
  await runGitCmd(repoDir, ['worktree', 'prune'], { timeoutMs: 5000 }).catch(() => {});

  const safeRunTag = String(run?.id || 'run')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(-10) || 'run';
  const uniqueTag = `${Date.now().toString(36).slice(-5)}-${crypto.randomBytes(2).toString('hex')}`;
  const dirName = `rec-${safeRunTag}-${uniqueTag}`;
  const branch = `tenon/${dirName}`;
  const worktreePath = path.join(worktreesRoot, dirName);

  const wtArgs = process.platform === 'win32'
    ? ['-c', 'core.longpaths=true', 'worktree', 'add', '-b', branch, worktreePath, recoverCommitSha]
    : ['worktree', 'add', '-b', branch, worktreePath, recoverCommitSha];

  const wtRes = await runGitCmd(repoDir, wtArgs, { timeoutMs: 25_000 });
  if (!wtRes.ok) {
    await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    await runGitCmd(repoDir, ['branch', '-D', branch], { timeoutMs: 4000 }).catch(() => {});
    const stderr = (wtRes.stderr || wtRes.stdout || '').trim();
    const looksPruned = /bad object|missing blob|unable to read|not a valid object/i.test(stderr);
    const err = new Error(`创建恢复工作树失败：${stderr.slice(0, 280)}`);
    err.statusCode = looksPruned ? 410 : 500;
    err.code = looksPruned ? 'snapshot_pruned' : 'recovery_worktree_failed';
    throw err;
  }

  return {
    ok: true,
    worktreePath,
    branch,
    resolvedTarget,
    resolvedOid,
    recoverCommitSha,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Safely removes a snapshot recovery worktree strictly scoped inside `<worktreesRoot>/rec-*`.
 */
export async function removeRecoveryWorktree(repoDir, wtPath, options = {}) {
  if (!wtPath) return { ok: false, reason: 'missing path' };
  const worktreesRoot = path.resolve(
    stripWinVerbatimPrefix(options.worktreesRoot || path.join(os.homedir(), '.tenon', 'worktrees'))
  );
  const resolvedWt = path.resolve(stripWinVerbatimPrefix(String(wtPath)));
  const baseName = path.basename(resolvedWt);
  if (!isInsideRootDir(worktreesRoot, resolvedWt) || !baseName.startsWith('rec-')) {
    return { ok: false, reason: 'refused unmanaged recovery worktree path' };
  }
  const resolvedRepo = repoDir ? path.resolve(stripWinVerbatimPrefix(String(repoDir))) : '';
  if (resolvedRepo) {
    await runGitCmd(resolvedRepo, ['worktree', 'remove', '--force', resolvedWt], { timeoutMs: 10_000 });
  }
  await fs.rm(resolvedWt, { recursive: true, force: true }).catch(() => {});
  if (resolvedRepo) {
    await runGitCmd(resolvedRepo, ['worktree', 'prune'], { timeoutMs: 5000 });
  }
  let stillExists = false;
  try {
    await fs.access(resolvedWt);
    stillExists = true;
  } catch {
    stillExists = false;
  }
  return { ok: !stillExists };
}
