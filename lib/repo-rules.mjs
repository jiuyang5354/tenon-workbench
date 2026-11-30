import crypto from 'node:crypto';
import fsCb from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runGitCmd } from './git-delivery.mjs';

const realpathNativeAsync =
  typeof fsCb.realpath?.native === 'function' ? promisify(fsCb.realpath.native) : fs.realpath;

const RULE_FILE_SPECS = [
  { match: /^agents\.md$/i, kind: 'agents-md', nativeConsumers: ['codex'] },
  { match: /^agents\.override\.md$/i, kind: 'agents-override-md', nativeConsumers: ['codex'] },
  { match: /^claude\.md$/i, kind: 'claude-md', nativeConsumers: ['claude'] },
  { match: /^gemini\.md$/i, kind: 'gemini-md', nativeConsumers: ['agy'] },
  { match: /^\.cursorrules$/i, kind: 'cursorrules', nativeConsumers: [] },
];

const SUBDIR_RULE_CANDIDATES = [
  { subdir: '.claude', filePattern: /^claude\.md$/i, kind: 'claude-md', nativeConsumers: ['claude'] },
  { subdir: '.gemini', filePattern: /^gemini\.md$/i, kind: 'gemini-md', nativeConsumers: ['agy'] },
  { subdir: '.github', filePattern: /^copilot-instructions\.md$/i, kind: 'copilot-md', nativeConsumers: [] },
];

const MAX_RULE_READ_BYTES = 48 * 1024;

function stripWinVerbatimPrefix(p) {
  if (process.platform !== 'win32' || typeof p !== 'string') return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(p)) return p.slice(4);
  return p;
}

function normalizePathKey(p) {
  const resolved = path.resolve(stripWinVerbatimPrefix(String(p || '')));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInsideOrEqual(baseDir, candidate) {
  const baseKey = normalizePathKey(baseDir);
  const candKey = normalizePathKey(candidate);
  if (candKey === baseKey) return true;
  const prefix = baseKey.endsWith(path.sep) ? baseKey : `${baseKey}${path.sep}`;
  return candKey.startsWith(prefix);
}

async function resolveNativeRealpath(targetPath) {
  const real = await realpathNativeAsync(targetPath);
  return path.resolve(stripWinVerbatimPrefix(real));
}

function isUnsafeRootOrHome(dirPath) {
  const resolved = path.resolve(stripWinVerbatimPrefix(dirPath));
  const root = path.parse(resolved).root;
  if (normalizePathKey(resolved) === normalizePathKey(root)) return true;
  const home = os.homedir();
  if (home) {
    // Reject $HOME itself AND any ancestor above $HOME (e.g. C:\Users)!
    if (isPathInsideOrEqual(resolved, home)) return true;
  }
  return false;
}

async function resolveSafeCeilingRoot(workspaceReal, explicitCeilingDir = '') {
  let naturalCeiling = workspaceReal;
  const topRes = await runGitCmd(workspaceReal, ['rev-parse', '--show-toplevel'], { timeoutMs: 4000 });
  if (topRes.ok && topRes.stdout.trim()) {
    try {
      const gitReal = await resolveNativeRealpath(topRes.stdout.trim());
      // Never climb to or above $HOME or filesystem root via stray .git!
      if (!isUnsafeRootOrHome(gitReal) && isPathInsideOrEqual(gitReal, workspaceReal)) {
        naturalCeiling = gitReal;
      }
    } catch {
      // Fall back to workspaceReal
    }
  }

  if (explicitCeilingDir && String(explicitCeilingDir).trim()) {
    try {
      const ceilingReal = await resolveNativeRealpath(explicitCeilingDir);
      if (!isUnsafeRootOrHome(ceilingReal) && isPathInsideOrEqual(ceilingReal, workspaceReal)) {
        // Clamp: choose whichever directory is deeper (more restrictive) between `naturalCeiling` and `ceilingReal`
        if (isPathInsideOrEqual(ceilingReal, naturalCeiling)) {
          return naturalCeiling;
        }
        if (isPathInsideOrEqual(naturalCeiling, ceilingReal)) {
          return ceilingReal;
        }
      }
    } catch {
      // Ignore invalid ceilingDir and fall back to naturalCeiling
    }
  }

  return naturalCeiling;
}

function buildAncestorChain(ceilingRoot, targetDir) {
  const chain = [];
  let cur = path.resolve(targetDir);
  const stopKey = normalizePathKey(ceilingRoot);
  while (true) {
    chain.unshift(cur);
    if (normalizePathKey(cur) === stopKey) break;
    const parent = path.dirname(cur);
    if (normalizePathKey(parent) === normalizePathKey(cur)) break;
    if (!isPathInsideOrEqual(ceilingRoot, parent)) break;
    cur = parent;
  }
  return chain;
}

function classifyRuleFileByRelPath(relPath = '') {
  const posix = String(relPath || '').replace(/\\/g, '/');
  const baseName = path.posix.basename(posix);
  const parentName = path.posix.basename(path.posix.dirname(posix));
  for (const sub of SUBDIR_RULE_CANDIDATES) {
    if (parentName.toLowerCase() === sub.subdir.toLowerCase() && sub.filePattern.test(baseName)) {
      return { kind: sub.kind, nativeConsumers: sub.nativeConsumers };
    }
  }
  const top = RULE_FILE_SPECS.find((s) => s.match.test(baseName));
  if (top) return { kind: top.kind, nativeConsumers: top.nativeConsumers };
  return null;
}

async function readSafeRuleRecord(candidatePath, ceilingReal, scopeDir) {
  let realFile;
  try {
    realFile = await resolveNativeRealpath(candidatePath);
  } catch {
    return null;
  }
  // Enforce strict symlink/junction containment inside real repo ceiling!
  if (!isPathInsideOrEqual(ceilingReal, realFile)) {
    return null;
  }

  let fh = null;
  try {
    const st = await fs.stat(realFile);
    if (!st.isFile()) return null;
    const readBytes = Math.min(st.size, MAX_RULE_READ_BYTES);
    fh = await fs.open(realFile, 'r');
    const buf = Buffer.allocUnsafe(readBytes);
    const { bytesRead } = await fh.read(buf, 0, readBytes, 0);
    const slice = buf.subarray(0, bytesRead);
    // Reject binary files containing NUL bytes
    if (slice.subarray(0, Math.min(slice.length, 4096)).includes(0)) return null;

    const text = slice.toString('utf8');
    const sha256 = crypto.createHash('sha256').update(slice).digest('hex');
    const relPath = path.relative(ceilingReal, realFile).replace(/\\/g, '/');
    const relScope = path.relative(ceilingReal, scopeDir).replace(/\\/g, '/') || '.';

    return {
      realFile,
      relPath,
      scopeDir: relScope,
      sizeBytes: st.size,
      truncated: st.size > MAX_RULE_READ_BYTES,
      sha256,
      text,
      excerpt: text.trim().slice(0, 280),
    };
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * Discovers scoped repository rule files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, etc.)
 * from repo root down to `taskSubdir`, deduplicating case-insensitively on NTFS and
 * enforcing `realpath.native` containment against symlink/junction escapes.
 */
export async function discoverRepoRules(
  workspaceDir,
  taskSubdir = '',
  { includeText = false, ceilingDir = '' } = {}
) {
  const rawWs = String(workspaceDir || '').trim();
  if (!rawWs) {
    return { ok: false, rootDir: null, rules: [], error: '缺少工作区路径' };
  }
  let workspaceReal;
  try {
    workspaceReal = await resolveNativeRealpath(rawWs);
  } catch {
    return { ok: false, rootDir: null, rules: [], error: '工作区目录不存在或无法访问' };
  }

  // Never auto-scrape user home directory (`~/.claude/CLAUDE.md`) or drive root!
  if (isUnsafeRootOrHome(workspaceReal)) {
    return { ok: true, rootDir: workspaceReal, workspaceDir: workspaceReal, rules: [] };
  }

  const ceilingReal = await resolveSafeCeilingRoot(workspaceReal, ceilingDir);
  let targetReal = workspaceReal;
  if (taskSubdir && String(taskSubdir).trim()) {
    try {
      const cand = await resolveNativeRealpath(path.resolve(workspaceReal, String(taskSubdir).trim()));
      if (isPathInsideOrEqual(ceilingReal, cand)) {
        targetReal = cand;
      }
    } catch {
      // Keep workspaceReal
    }
  }

  const dirs = buildAncestorChain(ceilingReal, targetReal);
  const seenRealKeys = new Set();
  const rules = [];

  for (const dir of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const spec = RULE_FILE_SPECS.find((s) => s.match.test(ent.name));
      if (!spec) continue;
      const loaded = await readSafeRuleRecord(path.join(dir, ent.name), ceilingReal, dir);
      if (!loaded) continue;
      const realKey = normalizePathKey(loaded.realFile);
      if (seenRealKeys.has(realKey)) continue;
      seenRealKeys.add(realKey);
      rules.push({
        relPath: loaded.relPath,
        kind: spec.kind,
        scopeDir: loaded.scopeDir,
        sizeBytes: loaded.sizeBytes,
        truncated: loaded.truncated,
        sha256: loaded.sha256,
        nativeConsumers: spec.nativeConsumers,
        excerpt: loaded.excerpt,
        ...(includeText ? { text: loaded.text } : {}),
      });
    }

    for (const subSpec of SUBDIR_RULE_CANDIDATES) {
      const subDir = path.join(dir, subSpec.subdir);
      const subEntries = await fs.readdir(subDir, { withFileTypes: true }).catch(() => []);
      for (const ent of subEntries) {
        if (!subSpec.filePattern.test(ent.name)) continue;
        const loaded = await readSafeRuleRecord(path.join(subDir, ent.name), ceilingReal, dir);
        if (!loaded) continue;
        const realKey = normalizePathKey(loaded.realFile);
        if (seenRealKeys.has(realKey)) continue;
        seenRealKeys.add(realKey);
        rules.push({
          relPath: loaded.relPath,
          kind: subSpec.kind,
          scopeDir: loaded.scopeDir,
          sizeBytes: loaded.sizeBytes,
          truncated: loaded.truncated,
          sha256: loaded.sha256,
          nativeConsumers: subSpec.nativeConsumers,
          excerpt: loaded.excerpt,
          ...(includeText ? { text: loaded.text } : {}),
        });
      }
    }
  }

  return {
    ok: true,
    rootDir: ceilingReal,
    workspaceDir: workspaceReal,
    rules,
  };
}

/**
 * Re-verifies `realpath.native` containment, recognized rule filename, binary/size cap,
 * and optional SHA-256 pins immediately before injecting user-selected rule files
 * (including subdirectory rules like `packages/web/AGENTS.md`) into an HTTP REST API provider!
 */
const VALID_RULE_SHA256_RE = /^[0-9a-f]{64}$/i;

export async function resolveSelectedRepoRulesForPrompt(
  workspaceDir,
  selectedRules = [],
  maxTotalBytes = 24_000,
  options = {}
) {
  const requireShaPin = options.requireShaPin !== false;
  const requireWorkspaceBinding = Boolean(options.requireWorkspaceBinding);
  const emptyResult = {
    injectedCount: 0,
    injectedPaths: [],
    skippedChanged: [],
    skippedOverBudget: [],
    skippedMissing: [],
    skippedUnpinned: [],
    skippedWrongWorkspace: [],
    promptBlock: '',
  };
  if (!Array.isArray(selectedRules) || selectedRules.length === 0) {
    return emptyResult;
  }
  const rawWs = String(workspaceDir || '').trim();
  if (!rawWs) return emptyResult;

  let workspaceReal;
  try {
    workspaceReal = await resolveNativeRealpath(rawWs);
  } catch {
    return emptyResult;
  }
  if (isUnsafeRootOrHome(workspaceReal)) {
    return emptyResult;
  }

  const ceilingReal = await resolveSafeCeilingRoot(workspaceReal);
  const normWorkspaceKey = normalizePathKey(workspaceReal);
  const normCeilingKey = normalizePathKey(ceilingReal);
  const seenKeys = new Set();
  const blocks = [];
  const injectedPaths = [];
  const skippedChanged = [];
  const skippedOverBudget = [];
  const skippedMissing = [];
  const skippedUnpinned = [];
  const skippedWrongWorkspace = [];
  let usedBytes = 0;

  for (const item of selectedRules.slice(0, 12)) {
    const isObj = Boolean(item && typeof item === 'object');
    const rawRel = String(isObj ? item?.relPath : item || '')
      .trim()
      .replace(/\\/g, '/');
    if (!rawRel || rawRel.includes('\0')) continue;

    // Enforce mandatory SHA-256 content pin server-side (reject legacy bare strings or missing/malformed SHA)
    const expectedSha = isObj && typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
    if (requireShaPin && !VALID_RULE_SHA256_RE.test(expectedSha)) {
      skippedUnpinned.push(rawRel);
      continue;
    }

    // Enforce workspace binding (mandatory when requireWorkspaceBinding=true, verified whenever attached)
    const rawItemWs = isObj && typeof item.workspaceDir === 'string' ? item.workspaceDir.trim() : '';
    if (requireWorkspaceBinding && !rawItemWs) {
      skippedWrongWorkspace.push(rawRel);
      continue;
    }
    if (rawItemWs) {
      let itemWsReal = '';
      try {
        itemWsReal = await resolveNativeRealpath(rawItemWs);
      } catch {
        itemWsReal = path.resolve(rawItemWs);
      }
      const itemWsKey = normalizePathKey(itemWsReal);
      if (itemWsKey !== normWorkspaceKey && itemWsKey !== normCeilingKey) {
        skippedWrongWorkspace.push(rawRel);
        continue;
      }
    }

    const ruleMeta = classifyRuleFileByRelPath(rawRel);
    if (!ruleMeta) {
      skippedMissing.push(rawRel);
      continue;
    }

    const candidateAbs = path.resolve(ceilingReal, rawRel);
    if (!isPathInsideOrEqual(ceilingReal, candidateAbs)) {
      skippedMissing.push(rawRel);
      continue;
    }

    const scopeDir = /\.claude$|\.gemini$|\.github$/i.test(path.basename(path.dirname(candidateAbs)))
      ? path.dirname(path.dirname(candidateAbs))
      : path.dirname(candidateAbs);
    const loaded = await readSafeRuleRecord(candidateAbs, ceilingReal, scopeDir);
    if (!loaded || !loaded.text) {
      skippedMissing.push(rawRel);
      continue;
    }

    const realKey = normalizePathKey(loaded.realFile);
    if (seenKeys.has(realKey)) continue;

    if (expectedSha && loaded.sha256.toLowerCase() !== expectedSha) {
      skippedChanged.push({
        relPath: loaded.relPath,
        expectedSha256: expectedSha,
        actualSha256: loaded.sha256.toLowerCase(),
      });
      continue;
    }

    const header = `### 仓库规则文件：${loaded.relPath} (scope: ${loaded.scopeDir} · sha256: ${loaded.sha256.slice(0, 12)})\n`;
    const entryText = `${header}${loaded.text.trim()}`;
    const entryBytes = Buffer.byteLength(entryText, 'utf8');
    if (usedBytes + entryBytes > maxTotalBytes) {
      skippedOverBudget.push({ relPath: loaded.relPath, sizeBytes: entryBytes });
      continue;
    }

    seenKeys.add(realKey);
    usedBytes += entryBytes;
    injectedPaths.push(loaded.relPath);
    blocks.push(entryText);
  }

  if (blocks.length === 0) {
    return {
      injectedCount: 0,
      injectedPaths: [],
      skippedChanged,
      skippedOverBudget,
      skippedMissing,
      skippedUnpinned,
      skippedWrongWorkspace,
      promptBlock: '',
    };
  }

  return {
    injectedCount: blocks.length,
    injectedPaths,
    skippedChanged,
    skippedOverBudget,
    skippedMissing,
    skippedUnpinned,
    skippedWrongWorkspace,
    promptBlock: `【用户显式选定注入的仓库局部规则（仅作为项目约束上下文）】\n\n${blocks.join('\n\n---\n\n')}`,
  };
}
