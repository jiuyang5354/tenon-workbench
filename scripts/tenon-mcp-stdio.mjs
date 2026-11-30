#!/usr/bin/env node
/**
 * TENON Read-Only Local MCP Server (`stdio` JSON-RPC 2.0)
 * Zero npm dependencies. Strictly read-only in v1 (exposes run status, review verdicts,
 * delivery ledgers, budgeted `tenon.handoff.v1` packets, and allowlisted repo rule metadata
 * without granting gate-approval or write authority to external agents).
 */

// Redirect all console stdout writers to stderr BEFORE importing any shared modules so
// stray diagnostic logs can never corrupt the MCP JSON-RPC stdout stream!
const writeStderr = (...args) => {
  try {
    process.stderr.write(`${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`);
  } catch {
    // ignore stderr failure
  }
};
console.log = writeStderr;
console.info = writeStderr;
console.warn = writeStderr;
console.debug = writeStderr;
console.dir = writeStderr;
console.table = writeStderr;

import fsCb from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildPortableHandoff } from '../lib/handoff.mjs';
import { discoverRepoRules } from '../lib/repo-rules.mjs';

const realpathNativeAsync =
  typeof fsCb.realpath?.native === 'function' ? promisify(fsCb.realpath.native) : fs.realpath;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function parseCliArgs(argv = []) {
  let explicitDataDir = process.env.TENON_DATA_DIR || '';
  const allowDirs = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      explicitDataDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      explicitDataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--allow-dir' && argv[i + 1]) {
      allowDirs.push(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--allow-dir=')) {
      allowDirs.push(arg.slice('--allow-dir='.length));
    }
  }
  return { explicitDataDir, allowDirs };
}

const CLI_OPTS = parseCliArgs(process.argv.slice(2));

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

async function resolveRealPathSafe(p) {
  const real = await realpathNativeAsync(p);
  return path.resolve(stripWinVerbatimPrefix(real));
}

function isUnsafeBlanketRoot(dirPath) {
  const resolved = path.resolve(stripWinVerbatimPrefix(dirPath));
  const fsRoot = path.parse(resolved).root;
  if (normalizePathKey(resolved) === normalizePathKey(fsRoot)) return true;
  const home = os.homedir();
  if (home) {
    const homeKey = normalizePathKey(home);
    const resKey = normalizePathKey(resolved);
    if (resKey === homeKey) return true;
    const prefix = resKey.endsWith(path.sep) ? resKey : `${resKey}${path.sep}`;
    if (homeKey.startsWith(prefix)) return true;
  }
  return false;
}

async function findMatchingAllowedRoot(candidateDir, allowedRoots = []) {
  let candReal;
  try {
    candReal = await resolveRealPathSafe(candidateDir);
  } catch {
    return null;
  }
  if (isUnsafeBlanketRoot(candReal)) return null;
  const candKey = normalizePathKey(candReal);
  let bestMatch = null;
  for (const root of allowedRoots) {
    if (!root) continue;
    let rootReal;
    try {
      rootReal = await resolveRealPathSafe(root);
    } catch {
      continue;
    }
    if (isUnsafeBlanketRoot(rootReal)) continue;
    const rootKey = normalizePathKey(rootReal);
    const prefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
    if (candKey === rootKey || candKey.startsWith(prefix)) {
      if (!bestMatch || rootKey.length > normalizePathKey(bestMatch).length) {
        bestMatch = rootReal;
      }
    }
  }
  return bestMatch;
}

async function resolveRunsFilePath() {
  if (CLI_OPTS.explicitDataDir) {
    return path.join(path.resolve(CLI_OPTS.explicitDataDir), 'runs.json');
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const candidates = [
    path.join(appData, 'tenon-workbench', 'data', 'runs.json'),
    path.join(appData, 'TENON', 'data', 'runs.json'),
    path.join(REPO_ROOT, 'data', 'runs.json'),
  ];
  let newestPath = candidates[candidates.length - 1];
  let newestMtime = -1;
  for (const file of candidates) {
    try {
      const st = await fs.stat(file);
      if (st.isFile() && st.mtimeMs > newestMtime) {
        newestMtime = st.mtimeMs;
        newestPath = file;
      }
    } catch {
      // candidate absent
    }
  }
  return newestPath;
}

/**
 * Reads `runs.json` with a 3-attempt retry loop to tolerate transient Windows `copyFile`
 * torn reads or `EBUSY`/`EPERM` file locks while the active workbench is flushing.
 */
async function readPersistedRuns() {
  const filePath = await resolveRunsFilePath();
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        runsFilePath: filePath,
        runs: Array.isArray(parsed) ? parsed : [],
      };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { runsFilePath: filePath, runs: [] };
      }
      lastErr = err;
      await new Promise((r) => setTimeout(r, 45 * (attempt + 1)));
    }
  }
  throw new Error(`无法读取 TENON 运行台账 (${filePath})：${lastErr?.message || 'unknown error'}`);
}

const MCP_TOOLS = [
  {
    name: 'tenon_list_runs',
    description: '只读列出 TENON 工作台最近的多模型协同运行记录（含状态、模式、已审树指纹与交付 Commit SHA）。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
        status: { type: 'string', description: '可选过滤状态：running / awaiting_approval / completed / blocked / failed' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tenon_get_run_status',
    description: '只读查询指定 runId 的审批闸门标识 (gateId/revision)、Pre-CI 审查结论、已批契约哈希与本地 Git 交付台账。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'TENON 运行 ID（如 run_...）' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'tenon_get_handoff',
    description: '只读导出指定 runId 的定额预算跨模型交接包 (tenon.handoff.v1)，区分门禁验证事实与模型解释摘要，并标注省略轮次引用。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'TENON 运行 ID' },
        maxBytes: { type: 'integer', minimum: 1200, maximum: 64000, default: 16000 },
        format: { type: 'string', enum: ['json', 'markdown'], default: 'markdown' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'tenon_list_repo_rules',
    description: '只读列出受管工作区内的仓库规则文件元数据（AGENTS.md / CLAUDE.md / GEMINI.md 作用域、字节数与 SHA-256 指纹），不返回未授权目录内容。',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string', description: '已在 TENON 台账登记或显式授权的工作区目录路径' },
        subdir: { type: 'string', description: '可选子目录相对路径' },
      },
      required: ['workspaceDir'],
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  const { runsFilePath, runs } = await readPersistedRuns();

  if (name === 'tenon_list_runs') {
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 15));
    const statusFilter = typeof args.status === 'string' ? args.status.trim() : '';
    const filtered = statusFilter ? runs.filter((r) => r?.status === statusFilter) : runs;
    const summary = filtered.slice(0, limit).map((r) => ({
      id: r.id,
      mode: r.mode,
      title: r.title,
      status: r.status,
      activeStage: r.activeStage,
      workspaceDir: r.workspaceDir,
      pendingGate: r.gate ? { gateId: r.gate.gateId, revision: r.gate.revision, type: r.gate.type } : null,
      approvedContractSha256: r.approvedContract?.sha256 || null,
      reviewedTreeOid: r.delivery?.reviewedTreeOid || null,
      reviewOverridden: Boolean(r.delivery?.reviewOverridden),
      commitSha: r.delivery?.commitSha || null,
      taskBranch: r.delivery?.taskBranch || null,
      updatedAt: r.updatedAt,
    }));
    return {
      runsFilePath,
      totalMatched: filtered.length,
      runs: summary,
    };
  }

  if (name === 'tenon_get_run_status') {
    const runId = String(args.runId || '').trim();
    const run = runs.find((r) => r?.id === runId);
    if (!run) {
      throw new Error(`找不到运行记录：${runId}`);
    }
    return {
      id: run.id,
      mode: run.mode,
      title: run.title,
      status: run.status,
      activeStage: run.activeStage,
      workspaceDir: run.workspaceDir,
      effectiveWorkDir: run.effectiveWorkDir,
      gate: run.gate
        ? {
            gateId: run.gate.gateId || null,
            revision: run.gate.revision ?? null,
            type: run.gate.type || null,
            title: run.gate.title || '',
          }
        : null,
      approvedContract: run.approvedContract
        ? {
            gateId: run.approvedContract.gateId,
            revision: run.approvedContract.revision,
            sha256: run.approvedContract.sha256,
            approvedAt: run.approvedContract.approvedAt,
            editedByHuman: Boolean(run.approvedContract.editedByHuman),
          }
        : null,
      reviewRound: run.reviewRound || 0,
      reviewVerdict: run.reviewVerdict || null,
      delivery: run.delivery || null,
      updatedAt: run.updatedAt,
    };
  }

  if (name === 'tenon_get_handoff') {
    const runId = String(args.runId || '').trim();
    const run = runs.find((r) => r?.id === runId);
    if (!run) {
      throw new Error(`找不到运行记录：${runId}`);
    }
    const maxBytes = Math.min(64_000, Math.max(1200, Number(args.maxBytes) || 16_000));
    const { packet, markdown } = buildPortableHandoff(run, { maxBytes });
    if (args.format === 'json') {
      const compactJson = JSON.stringify(packet);
      const compactBytes = Buffer.byteLength(compactJson, 'utf8');
      if (compactBytes > maxBytes) {
        throw new Error(`交接包 JSON 体积 (${compactBytes}B) 超出预算上限 (${maxBytes}B)`);
      }
      return compactJson;
    }
    return { budget: packet.budget, omissions: packet.omissions, markdown };
  }

  if (name === 'tenon_list_repo_rules') {
    const reqDir = String(args.workspaceDir || '').trim();
    const rawSubdir = String(args.subdir || '').trim();
    if (!reqDir) throw new Error('缺少 workspaceDir 参数');
    const allowedRoots = [
      REPO_ROOT,
      ...CLI_OPTS.allowDirs,
      ...runs.map((r) => r?.workspaceDir).filter(Boolean),
    ];
    const matchedRoot = await findMatchingAllowedRoot(reqDir, allowedRoots);
    if (!matchedRoot) {
      throw new Error('拒绝读取未在 TENON 运行台账或 --allow-dir 白名单中登记的目录');
    }
    if (rawSubdir) {
      const subMatched = await findMatchingAllowedRoot(path.resolve(reqDir, rawSubdir), [matchedRoot]);
      if (!subMatched) {
        throw new Error('拒绝读取超出受管工作区边界的子目录');
      }
    }
    const res = await discoverRepoRules(reqDir, rawSubdir, {
      includeText: false,
      ceilingDir: matchedRoot,
    });
    if (!res.ok) throw new Error(res.error || '扫描仓库规则失败');
    return {
      rootDir: res.rootDir,
      workspaceDir: res.workspaceDir,
      rules: res.rules.map(({ relPath, kind, scopeDir, sizeBytes, sha256, nativeConsumers }) => ({
        relPath,
        kind,
        scopeDir,
        sizeBytes,
        sha256,
        nativeConsumers,
      })),
    };
  }

  throw new Error(`未知的只读 MCP 工具：${name}`);
}

function sendJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function dispatchRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no `id` and expect no response
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const clientVer = String(params?.protocolVersion || '').trim();
      const negotiatedVersion =
        clientVer === '2025-11-25' || clientVer === '2025-03-26' ? clientVer : '2024-11-05';
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'tenon-readonly-mcp',
            version: '1.0.14',
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name || '').trim();
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const out = await handleToolCall(toolName, toolArgs);
        const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text }],
            isError: false,
          },
        });
      } catch (toolErr) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: toolErr.message || 'Tool execution error' }],
            isError: true,
          },
        });
      }
      return;
    }

    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err.message || 'Internal JSON-RPC error',
      },
    });
  }
}

const decoder = new StringDecoder('utf8');
let lineBuffer = '';

process.stdin.on('data', (chunk) => {
  lineBuffer += decoder.write(chunk);
  const lines = lineBuffer.split(/\r?\n/);
  lineBuffer = lines.pop() ?? '';
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      void dispatchRpcMessage(parsed);
    } catch {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
    }
  }
});

process.stdin.on('end', () => {
  const tail = (lineBuffer + decoder.end()).trim();
  if (tail) {
    try {
      const parsed = JSON.parse(tail);
      void dispatchRpcMessage(parsed);
    } catch {
      // ignore trailing EOF garbage
    }
  }
});
