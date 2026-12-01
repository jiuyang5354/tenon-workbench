#!/usr/bin/env node
/**
 * TENON Zero-Dependency Release & Packaging Readiness Verifier (`npm run check:release`).
 * Checks:
 *  1. Zero third-party runtime `dependencies` / `optionalDependencies` in package.json
 *  2. `build.files` packaging coverage for every statically imported runtime module & governance doc
 *  3. Dev-only scripts (`build-win.mjs`, `verify-release-readiness.mjs`) excluded from `build.files`
 *  4. No bare non-`node:` package imports outside `electron/*`
 *  5. `node --check` syntax validation across all `.mjs`, `electron/*.{mjs,cjs,js}`, and `public/*.js` files
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function toPosixRel(absPath) {
  return path.relative(ROOT, absPath).replace(/\\/g, '/');
}

function globToRegExp(pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/');
  let regexStr = '^';
  let i = 0;
  while (i < clean.length) {
    if (clean.slice(i, i + 3) === '**/') {
      regexStr += '(?:.*/)?';
      i += 3;
    } else if (clean.slice(i, i + 2) === '**') {
      regexStr += '.*';
      i += 2;
    } else if (clean[i] === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (clean[i] === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += clean[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr);
}

function isIncludedByBuildFiles(relPosix, patterns = []) {
  let included = false;
  for (const raw of patterns) {
    const neg = raw.startsWith('!');
    const pat = neg ? raw.slice(1) : raw;
    if (globToRegExp(pat).test(relPosix)) {
      included = !neg;
    }
  }
  return included;
}

function extractStaticSpecifiers(sourceText) {
  const specs = [];
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynImportRe = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const reqRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [importRe, dynImportRe, reqRe]) {
    let m;
    while ((m = re.exec(sourceText)) !== null) {
      if (m[1]) specs.push(m[1]);
    }
  }
  return specs;
}

async function listFilesRecursive(dir, { skipDirs = new Set() } = {}) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (skipDirs.has(e.name)) continue;
      out.push(...(await listFilesRecursive(full, { skipDirs })));
    } else {
      out.push(full);
    }
  }
  return out;
}

export async function runReleaseReadinessCheck() {
  const errors = [];
  const warnings = [];

  const pkgPath = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));

  // 1. Zero runtime npm dependencies check
  const runtimeDeps = Object.keys(pkg.dependencies || {});
  const optDeps = Object.keys(pkg.optionalDependencies || {});
  if (runtimeDeps.length > 0) {
    errors.push(`package.json contains forbidden runtime dependencies: ${runtimeDeps.join(', ')}`);
  }
  if (optDeps.length > 0) {
    errors.push(`package.json contains forbidden optionalDependencies: ${optDeps.join(', ')}`);
  }

  // 2. Inspect `pkg.build.files` (electron-builder packaging rules)
  const buildFiles = Array.isArray(pkg.build?.files) ? pkg.build.files : [];
  if (buildFiles.length === 0) {
    errors.push('package.json is missing build.files packaging globs');
  }
  for (const devOnlyScript of ['scripts/build-win.mjs', 'scripts/verify-release-readiness.mjs']) {
    if (isIncludedByBuildFiles(devOnlyScript, buildFiles)) {
      errors.push(`Dev-only script "${devOnlyScript}" must be excluded from package.json build.files`);
    }
  }

  // 3. Required governance & desktop packaging artifacts
  for (const reqFile of ['LICENSE', 'SECURITY.md', 'CHANGELOG.md', 'README.md', 'build/icon.ico']) {
    const abs = path.join(ROOT, reqFile);
    try {
      await fs.access(abs);
    } catch {
      errors.push(`Required release artifact missing: ${reqFile}`);
    }
  }
  for (const packagedDoc of ['LICENSE', 'SECURITY.md', 'CHANGELOG.md']) {
    if (!isIncludedByBuildFiles(packagedDoc, buildFiles)) {
      errors.push(`Governance file "${packagedDoc}" is not covered by package.json build.files`);
    }
  }

  // 4. Static runtime import graph traversal (zero missing modules, zero non-node bare imports, full build.files coverage)
  const asarUnpack = Array.isArray(pkg.build?.asarUnpack) ? pkg.build.asarUnpack : [];
  const standaloneCliEntries = [
    'scripts/gemini-ask.mjs',
    'scripts/codex-worker.mjs',
    'scripts/codex-review.mjs',
    'scripts/tenon-mcp-stdio.mjs',
  ];
  const entrypoints = [
    'server.mjs',
    'electron/main.mjs',
    'electron/preload.cjs',
    ...standaloneCliEntries,
  ];
  const visited = new Set();
  const unpackedQueue = standaloneCliEntries.map((rel) => path.join(ROOT, rel));
  const unpackedVisited = new Set();
  while (unpackedQueue.length > 0) {
    const current = unpackedQueue.shift();
    const relPosix = toPosixRel(current);
    if (unpackedVisited.has(relPosix)) continue;
    unpackedVisited.add(relPosix);
    if (!isIncludedByBuildFiles(relPosix, asarUnpack)) {
      errors.push(`Standalone CLI dependency "${relPosix}" is NOT covered by package.json build.asarUnpack`);
    }
    let text;
    try {
      text = await fs.readFile(current, 'utf8');
    } catch {
      continue;
    }
    for (const spec of extractStaticSpecifiers(text)) {
      if (spec.startsWith('.') || spec.startsWith('/')) {
        unpackedQueue.push(path.resolve(path.dirname(current), spec));
      }
    }
  }
  const queue = entrypoints.map((rel) => path.join(ROOT, rel));
  while (queue.length > 0) {
    const current = queue.shift();
    const relPosix = toPosixRel(current);
    if (visited.has(relPosix)) continue;
    visited.add(relPosix);

    let text;
    try {
      text = await fs.readFile(current, 'utf8');
    } catch {
      errors.push(`Runtime module missing on disk: ${relPosix}`);
      continue;
    }

    if (!isIncludedByBuildFiles(relPosix, buildFiles)) {
      errors.push(`Runtime module "${relPosix}" is NOT covered by package.json build.files`);
    }

    const specs = extractStaticSpecifiers(text);
    for (const spec of specs) {
      if (spec.startsWith('node:')) continue;
      if (spec === 'electron') {
        if (!relPosix.startsWith('electron/')) {
          errors.push(`Non-electron module "${relPosix}" imports "electron"`);
        }
        continue;
      }
      if (spec.startsWith('.') || spec.startsWith('/')) {
        const target = path.resolve(path.dirname(current), spec);
        queue.push(target);
        continue;
      }
      errors.push(`Runtime module "${relPosix}" imports forbidden external npm package "${spec}"`);
    }
  }

  // 5. Syntax check (`node --check`) on all JS/MJS/CJS runtime & frontend files (skipping third-party public/vendor)
  const syntaxTargets = [
    path.join(ROOT, 'server.mjs'),
    ...(await listFilesRecursive(path.join(ROOT, 'lib'))),
    ...(await listFilesRecursive(path.join(ROOT, 'electron'))),
    ...(await listFilesRecursive(path.join(ROOT, 'scripts'))),
    ...(await listFilesRecursive(path.join(ROOT, 'public'), { skipDirs: new Set(['vendor', 'brand']) })),
  ].filter((f) => /\.(mjs|cjs|js)$/i.test(f));

  const checkedFiles = [];
  for (const filePath of syntaxTargets) {
    const rel = toPosixRel(filePath);
    try {
      await execFileAsync(process.execPath, ['--check', filePath], { timeout: 10_000, windowsHide: true });
      checkedFiles.push(rel);
    } catch (err) {
      errors.push(`Syntax check failed for ${rel}: ${(err.stderr || err.message || '').trim()}`);
    }
  }

  return {
    ok: errors.length === 0,
    version: pkg.version,
    runtimeGraphModules: visited.size,
    syntaxCheckedFiles: checkedFiles.length,
    errors,
    warnings,
  };
}

const isDirect = Boolean(
  process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase()
);
if (isDirect) {
  const report = await runReleaseReadinessCheck();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
