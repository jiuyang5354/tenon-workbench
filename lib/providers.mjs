import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { atomicWriteJson } from './atomic-fs.mjs';
import {
  hydrateRuntimePath,
  resolveExecutable,
  execCliFile,
  spawnCliExecutable,
  killProcessTree,
  registerActiveChild,
  unregisterActiveChild,
  sanitizeAgentText,
} from './runners.mjs';

export const VALID_KINDS = new Set(['cli', 'api']);
export const VALID_PROTOCOLS = new Set([
  'claude-cli',
  'custom-cli',
  'openai-compatible',
  'anthropic',
  'gemini-api',
]);

/**
 * Curated one-click provider presets inspired by BloopAI/vibe-kanban (local CLI executors),
 * Zed ACP (normalized agent event streams), and ProviderProtocol/ai (multi-protocol adapters).
 */
export const PROVIDER_PRESETS = [
  {
    presetId: 'claude-cli',
    name: 'Claude Code (本机 CLI)',
    kind: 'cli',
    protocol: 'claude-cli',
    command: 'claude',
    argsTemplate: '',
    baseUrl: '',
    defaultModel: 'claude-sonnet-4-5',
    models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-3-5'],
    badge: 'LOCAL CLI',
    description: '直连本机已安装的 Claude Code CLI（stream-json 流式思维链与工具事件，复用本机订阅）',
    requiresKey: false,
  },
  {
    presetId: 'ollama',
    name: 'Ollama (本机大模型)',
    kind: 'api',
    protocol: 'openai-compatible',
    command: '',
    argsTemplate: '',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    models: ['qwen2.5-coder:14b', 'deepseek-r1:14b', 'llama3.3:latest'],
    badge: 'LOCAL API',
    description: '连接本机 Ollama OpenAI 兼容端点，无需 API Key，自动探测已拉取模型',
    requiresKey: false,
  },
  {
    presetId: 'lmstudio',
    name: 'LM Studio (本机服务)',
    kind: 'api',
    protocol: 'openai-compatible',
    command: '',
    argsTemplate: '',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    models: ['local-model'],
    badge: 'LOCAL API',
    description: '连接本机 LM Studio 推理服务（默认端口 1234）',
    requiresKey: false,
  },
  {
    presetId: 'deepseek',
    name: 'DeepSeek API',
    kind: 'api',
    protocol: 'openai-compatible',
    command: '',
    argsTemplate: '',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-reasoner',
    models: ['deepseek-reasoner', 'deepseek-chat'],
    badge: 'OPENAI SSE',
    description: '支持 DeepSeek R1/V3，原生捕获 reasoning_content 实时写入思维链',
    requiresKey: true,
  },
  {
    presetId: 'openrouter',
    name: 'OpenRouter 聚合网关',
    kind: 'api',
    protocol: 'openai-compatible',
    command: '',
    argsTemplate: '',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: [
      'anthropic/claude-sonnet-4',
      'openai/o3',
      'google/gemini-2.5-pro',
      'deepseek/deepseek-r1',
    ],
    badge: 'GATEWAY',
    description: '单一 Key 路由 300+ 模型（Claude / GPT / Gemini / DeepSeek / Qwen）',
    requiresKey: true,
  },
  {
    presetId: 'anthropic',
    name: 'Anthropic Claude API',
    kind: 'api',
    protocol: 'anthropic',
    command: '',
    argsTemplate: '',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5-20250929',
    models: ['claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805', 'claude-3-7-sonnet-latest'],
    badge: 'ANTHROPIC',
    description: '直连 Anthropic /v1/messages SSE 协议，原生支持 thinking_delta 思考流',
    requiresKey: true,
  },
  {
    presetId: 'gemini-api',
    name: 'Google Gemini REST API',
    kind: 'api',
    protocol: 'gemini-api',
    command: '',
    argsTemplate: '',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    badge: 'GEMINI REST',
    description: '使用 Gemini API Key 直连 streamGenerateContent SSE（支持 thought 思维链）',
    requiresKey: true,
  },
  {
    presetId: 'openai',
    name: 'OpenAI / 兼容 API',
    kind: 'api',
    protocol: 'openai-compatible',
    command: '',
    argsTemplate: '',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    models: ['gpt-4.1', 'o3-mini', 'gpt-4o'],
    badge: 'OPENAI SSE',
    description: '通用 OpenAI 协议（兼容 Kimi、智谱 GLM、通义千问、硅基流动、vLLM、OneAPI）',
    requiresKey: true,
  },
  {
    presetId: 'custom-cli',
    name: '自定义本地 CLI Agent',
    kind: 'cli',
    protocol: 'custom-cli',
    command: 'gemini',
    argsTemplate: '-p {prompt}',
    baseUrl: '',
    defaultModel: '',
    models: [],
    badge: 'CUSTOM CLI',
    description: '适配任意本地命令行 Agent（如 Gemini CLI / OpenCode / Aider / Goose / Python 脚本），支持 {prompt} / {model} / {cwd} 占位符或 stdin 传参',
    requiresKey: false,
  },
];

const LOCAL_CLI_CATALOG = [
  { id: 'agy', name: 'Antigravity (Gemini)', cmd: 'agy', versionArgs: ['--version'], builtin: true, presetId: null },
  { id: 'codex', name: 'OpenAI Codex CLI', cmd: 'codex', versionArgs: ['--version'], builtin: true, presetId: null },
  { id: 'claude', name: 'Claude Code CLI', cmd: 'claude', versionArgs: ['--version'], builtin: false, presetId: 'claude-cli' },
  { id: 'gemini', name: 'Google Gemini CLI', cmd: 'gemini', versionArgs: ['--version'], builtin: false, presetId: 'custom-cli' },
  { id: 'ollama', name: 'Ollama CLI', cmd: 'ollama', versionArgs: ['--version'], builtin: false, presetId: 'ollama' },
  { id: 'opencode', name: 'OpenCode CLI', cmd: 'opencode', versionArgs: ['--version'], builtin: false, presetId: 'custom-cli' },
  { id: 'aider', name: 'Aider CLI', cmd: 'aider', versionArgs: ['--version'], builtin: false, presetId: 'custom-cli' },
  { id: 'goose', name: 'Goose Agent CLI', cmd: 'goose', versionArgs: ['--version'], builtin: false, presetId: 'custom-cli' },
];

export function maskSecret(secret = '') {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  if (s.length <= 8) return `${s.slice(0, 2)}••••`;
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function isMaskedSecret(value = '') {
  return String(value || '').includes('••••');
}

export function parseEnvSecretRef(value = '') {
  const s = String(value || '').trim();
  if (!s) return null;
  const m = /^(?:env:\s*([A-Za-z_][A-Za-z0-9_]*)|\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*)))$/.exec(s);
  if (!m) return null;
  return m[1] || m[2] || m[3] || null;
}

export function resolveProviderApiKey(providerOrKey = '') {
  const raw =
    providerOrKey && typeof providerOrKey === 'object'
      ? String(providerOrKey.apiKey || '').trim()
      : String(providerOrKey || '').trim();
  if (!raw) return '';
  const envName = parseEnvSecretRef(raw);
  if (envName) {
    return String(process.env[envName] || '').trim();
  }
  return raw;
}

function redactSecret(text = '', secret = '') {
  const raw = String(text || '');
  const s = String(secret || '').trim();
  if (!raw || s.length < 4) return raw;
  return raw.split(s).join(maskSecret(s));
}

/**
 * Splits a CLI arguments template string cleanly respecting single/double quotes.
 */
export function parseArgsTemplate(template = '', vars = {}) {
  const str = String(template || '').trim();
  if (!str) return { args: [], usedPromptPlaceholder: false };
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);

  let usedPromptPlaceholder = false;
  const args = tokens.map((tok) => {
    if (tok.includes('{prompt}')) usedPromptPlaceholder = true;
    return tok
      .replaceAll('{prompt}', String(vars.prompt ?? ''))
      .replaceAll('{model}', String(vars.model ?? ''))
      .replaceAll('{cwd}', String(vars.cwd ?? ''));
  });
  return { args, usedPromptPlaceholder };
}

async function probeBinaryVersion(cmd, versionArgs = ['--version']) {
  const resolved = await resolveExecutable(cmd);
  if (!resolved) return { installed: false, path: null, version: null };
  try {
    const { stdout, stderr } = await execCliFile(resolved, versionArgs, {
      timeout: 4500,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    const line = String(stdout || stderr || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    return {
      installed: true,
      path: resolved,
      version: line ? line.slice(0, 96) : 'detected',
    };
  } catch {
    return { installed: true, path: resolved, version: 'installed' };
  }
}

async function probeLocalHttpEndpoint(url, timeoutMs = 1200) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return { online: false, latencyMs: Date.now() - startedAt, models: [] };
    const data = await res.json().catch(() => ({}));
    let models = [];
    if (Array.isArray(data.models)) {
      models = data.models.map((m) => m.name || m.model || m.id).filter(Boolean);
    } else if (Array.isArray(data.data)) {
      models = data.data.map((m) => m.id).filter(Boolean);
    }
    return { online: true, latencyMs: Date.now() - startedAt, models };
  } catch {
    return { online: false, latencyMs: Date.now() - startedAt, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

let cachedLocalAgents = null;
let cachedLocalAgentsAt = 0;
const LOCAL_PROBE_TTL_MS = 60_000;

/**
 * Probes installed local CLI agents AND local model servers (Ollama / LM Studio).
 */
export async function detectLocalAgents(forceRefresh = false, options = {}) {
  if (options?.disableLocalProbe || process.env.TENON_DISABLE_LOCAL_PROBE === '1') {
    return {
      scannedAt: new Date().toISOString(),
      disabled: true,
      clis: [],
      services: [],
    };
  }
  hydrateRuntimePath();
  const now = Date.now();
  if (!forceRefresh && cachedLocalAgents && now - cachedLocalAgentsAt < LOCAL_PROBE_TTL_MS) {
    return cachedLocalAgents;
  }

  const [cliResults, ollamaHttp, lmStudioHttp] = await Promise.all([
    Promise.all(
      LOCAL_CLI_CATALOG.map(async (item) => {
        const probe = await probeBinaryVersion(item.cmd, item.versionArgs);
        return {
          id: item.id,
          name: item.name,
          kind: 'cli',
          command: item.cmd,
          builtin: item.builtin,
          presetId: item.presetId,
          installed: probe.installed,
          path: probe.path,
          version: probe.version,
        };
      })
    ),
    probeLocalHttpEndpoint('http://127.0.0.1:11434/api/tags', 1200),
    probeLocalHttpEndpoint('http://127.0.0.1:1234/v1/models', 1200),
  ]);

  const localServices = [
    {
      id: 'ollama-service',
      name: 'Ollama 本地服务',
      kind: 'api',
      baseUrl: 'http://127.0.0.1:11434/v1',
      presetId: 'ollama',
      installed: ollamaHttp.online,
      online: ollamaHttp.online,
      latencyMs: ollamaHttp.latencyMs,
      models: ollamaHttp.models,
      version: ollamaHttp.online ? `${ollamaHttp.models.length} 个模型在线` : '未运行 (:11434)',
    },
    {
      id: 'lmstudio-service',
      name: 'LM Studio 本地服务',
      kind: 'api',
      baseUrl: 'http://127.0.0.1:1234/v1',
      presetId: 'lmstudio',
      installed: lmStudioHttp.online,
      online: lmStudioHttp.online,
      latencyMs: lmStudioHttp.latencyMs,
      models: lmStudioHttp.models,
      version: lmStudioHttp.online ? `${lmStudioHttp.models.length} 个模型在线` : '未运行 (:1234)',
    },
  ];

  cachedLocalAgents = {
    scannedAt: new Date().toISOString(),
    clis: cliResults,
    services: localServices,
  };
  cachedLocalAgentsAt = now;
  return cachedLocalAgents;
}

function validateBaseUrl(urlStr) {
  const clean = String(urlStr || '').trim();
  if (!clean) throw new Error('API 类型的 Provider 必须填写 Base URL');
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error(`Base URL 格式无效：${clean}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL 仅支持 http:// 或 https:// 协议');
  }
  return clean.replace(/\/+$/, '');
}

function normalizeModelsList(input, defaultModel = '') {
  let list = [];
  if (Array.isArray(input)) {
    list = input.map((m) => String(m || '').trim()).filter(Boolean);
  } else if (typeof input === 'string') {
    list = input
      .split(/[\n,]+/)
      .map((m) => m.trim())
      .filter(Boolean);
  }
  if (defaultModel && !list.includes(defaultModel)) {
    list.unshift(defaultModel);
  }
  return Array.from(new Set(list)).slice(0, 64);
}

/**
 * Persistent provider store backed by gitignored `data/providers.json`.
 * Keeps API keys server-side and masks them in all public responses.
 */
async function atomicWriteJsonWinSafe(filePath, payload) {
  return atomicWriteJson(filePath, payload, { mode: 0o600 });
}

export class ProviderStore {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'providers.json');
    this.secretCodec = options.secretCodec || null;
    this.disableLocalProbe = Boolean(options.disableLocalProbe || process.env.TENON_DISABLE_LOCAL_PROBE === '1');
    this.masterKeyPath = options.masterKeyPath || path.join(os.homedir(), '.tenon', 'master.key');
    this._masterKey = null;
    this.providers = [];
    this._saveQueue = Promise.resolve();
  }

  _readValidMasterKey(keyPath) {
    try {
      const raw = fsSync.readFileSync(keyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(raw)) {
        const buf = Buffer.from(raw, 'hex');
        if (buf.length === 32) return buf;
      }
    } catch {
      // Missing or unreadable
    }
    return null;
  }

  _isExistingRegularFile(filePath) {
    try {
      return fsSync.statSync(filePath).isFile();
    } catch {
      return false;
    }
  }

  _getOrCreateMasterKey({ allowCreate = true } = {}) {
    if (this._masterKey) return this._masterKey;
    // Always use ONE deterministic canonical key path so two processes can NEVER split-brain onto different keys!
    const keyPath = this.masterKeyPath;
    const existing = this._readValidMasterKey(keyPath);
    if (existing) {
      this._masterKey = existing;
      return existing;
    }
    if (this._isExistingRegularFile(keyPath)) {
      const fatal = new Error(`安全拦截：主加密密钥文件 ${keyPath} 已存在但内容无效或不可读，拒绝覆盖或另建密钥`);
      fatal.code = 'master_key_persist_failed';
      throw fatal;
    }
    if (!allowCreate) {
      throw new Error('无法读取已持久化的本地加密主密钥');
    }
    const generated = crypto.randomBytes(32);
    const hexPayload = generated.toString('hex');
    const tmpPath = `${keyPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    let tmpCreated = false;
    try {
      fsSync.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
      // Stage complete 64-hex key + fsync in a unique sibling file BEFORE atomic hard-link publish
      // so no concurrent process can ever observe a 0-byte or partially written master.key!
      const fd = fsSync.openSync(tmpPath, 'wx', 0o600);
      tmpCreated = true;
      try {
        fsSync.writeSync(fd, hexPayload, 0, 'utf8');
        fsSync.fsyncSync(fd);
      } finally {
        fsSync.closeSync(fd);
      }
      fsSync.linkSync(tmpPath, keyPath);
      this._masterKey = generated;
      return generated;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        const winner = this._readValidMasterKey(keyPath);
        if (winner) {
          this._masterKey = winner;
          return winner;
        }
      }
      const fatal = new Error(
        `安全拦截：无法在唯一路径 ${keyPath} 持久化加密主密钥，已终止凭据保存或迁移并保留原记录（${err?.message || 'permission denied'}）`
      );
      fatal.code = 'master_key_persist_failed';
      throw fatal;
    } finally {
      if (tmpCreated) {
        try { fsSync.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
  }

  _encryptSecret(plain = '') {
    const clean = String(plain || '').trim();
    if (!clean) {
      return { apiKey: '', apiKeyCipher: '', apiKeyStorage: 'none' };
    }
    if (parseEnvSecretRef(clean)) {
      return { apiKey: clean, apiKeyCipher: '', apiKeyStorage: 'env' };
    }
    if (this.secretCodec && typeof this.secretCodec.encrypt === 'function') {
      try {
        const cipher = String(this.secretCodec.encrypt(clean) || '');
        if (cipher) {
          return { apiKey: '', apiKeyCipher: cipher, apiKeyStorage: 'dpapi' };
        }
      } catch {
        // Fall through to AES-256-GCM
      }
    }
    const key = this._getOrCreateMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      apiKey: '',
      apiKeyCipher: `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`,
      apiKeyStorage: 'aes-256-gcm',
    };
  }

  _decryptRecord(rawRec = {}) {
    const rec = { ...rawRec };
    const cipherText = typeof rec.apiKeyCipher === 'string' ? rec.apiKeyCipher.trim() : '';
    delete rec.apiKeyCipher;

    if (cipherText) {
      try {
        if (cipherText.startsWith('enc:v1:')) {
          const parts = cipherText.split(':');
          if (parts.length !== 5) throw new Error('invalid cipher format');
          const iv = Buffer.from(parts[2], 'hex');
          const tag = Buffer.from(parts[3], 'hex');
          const ct = Buffer.from(parts[4], 'hex');
          const decipher = crypto.createDecipheriv(
            'aes-256-gcm',
            this._getOrCreateMasterKey({ allowCreate: false }),
            iv
          );
          decipher.setAuthTag(tag);
          rec.apiKey = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
          rec.apiKeyStorage = 'aes-256-gcm';
        } else if (this.secretCodec && typeof this.secretCodec.decrypt === 'function') {
          rec.apiKey = String(this.secretCodec.decrypt(cipherText) || '');
          rec.apiKeyStorage = 'dpapi';
        } else {
          rec.apiKey = '';
          rec._lockedCipher = cipherText;
          rec.apiKeyStorage = 'locked';
        }
      } catch {
        rec.apiKey = '';
        rec._lockedCipher = cipherText;
        rec.apiKeyStorage = 'locked';
      }
      return { record: rec, migrated: false };
    }

    const legacyKey = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
    if (legacyKey) {
      if (parseEnvSecretRef(legacyKey)) {
        rec.apiKey = legacyKey;
        rec.apiKeyStorage = 'env';
        return { record: rec, migrated: false };
      }
      rec.apiKey = legacyKey;
      rec.apiKeyStorage = this.secretCodec ? 'dpapi' : 'aes-256-gcm';
      return { record: rec, migrated: true };
    }

    rec.apiKey = '';
    rec.apiKeyStorage = 'none';
    return { record: rec, migrated: false };
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    let loaded = false;
    let migratedPlaintext = false;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.providers)) {
        this.providers = parsed.providers.map((item) => {
          const { record, migrated } = this._decryptRecord(item);
          if (migrated) migratedPlaintext = true;
          return record;
        });
        loaded = true;
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        // Preserve corrupted file instead of silently wiping stored configs
        const backupPath = `${this.filePath}.corrupt.${Date.now()}.bak`;
        await fs.copyFile(this.filePath, backupPath).catch(() => {});
      }
    }

    if (!loaded) {
      await this.seedDefaults();
    } else if (migratedPlaintext) {
      await this.save();
    }
  }

  async seedDefaults() {
    if (this.disableLocalProbe) {
      this.providers = [];
      await this.save();
      return;
    }
    const claudeProbe = await probeBinaryVersion('claude', ['--version']);
    const ollamaHttp = await probeLocalHttpEndpoint('http://127.0.0.1:11434/api/tags', 900);
    const now = new Date().toISOString();

    const seeded = [];
    if (claudeProbe.installed) {
      seeded.push({
        id: 'prov_claude_cli',
        presetId: 'claude-cli',
        name: 'Claude Code (本机 CLI)',
        kind: 'cli',
        protocol: 'claude-cli',
        enabled: true,
        command: 'claude',
        argsTemplate: '',
        baseUrl: '',
        apiKey: '',
        defaultModel: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-3-5'],
        notes: '已自动检测到本机 Claude Code CLI，直连订阅额度运行',
        lastTest: {
          ok: true,
          testedAt: now,
          latencyMs: 0,
          detail: `本机已安装：${claudeProbe.version || claudeProbe.path}`,
        },
        createdAt: now,
        updatedAt: now,
      });
    }

    if (ollamaHttp.online) {
      const ollamaModels = ollamaHttp.models.length ? ollamaHttp.models : ['qwen2.5-coder:14b'];
      seeded.push({
        id: 'prov_ollama_local',
        presetId: 'ollama',
        name: 'Ollama (本机大模型)',
        kind: 'api',
        protocol: 'openai-compatible',
        enabled: true,
        command: '',
        argsTemplate: '',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        defaultModel: ollamaModels[0],
        models: ollamaModels,
        notes: '自动发现本机 Ollama 推理服务',
        lastTest: {
          ok: true,
          testedAt: now,
          latencyMs: ollamaHttp.latencyMs,
          detail: `在线 · 发现 ${ollamaModels.length} 个本地模型`,
        },
        createdAt: now,
        updatedAt: now,
      });
    }

    this.providers = seeded;
    await this.save();
  }

  async save() {
    const snapshot = {
      version: 2,
      providers: this.providers.map((p) => {
        const { apiKey, apiKeyCipher, _lockedCipher, ...rest } = p;
        const cleanKey = String(apiKey || '').trim();
        if (!cleanKey && _lockedCipher) {
          p.apiKeyStorage = 'locked';
          return {
            ...rest,
            apiKey: '',
            apiKeyCipher: _lockedCipher,
            apiKeyStorage: 'locked',
          };
        }
        const enc = this._encryptSecret(cleanKey);
        p.apiKeyStorage = enc.apiKeyStorage;
        return {
          ...rest,
          apiKey: enc.apiKey,
          ...(enc.apiKeyCipher ? { apiKeyCipher: enc.apiKeyCipher } : {}),
          apiKeyStorage: enc.apiKeyStorage,
        };
      }),
    };
    const next = this._saveQueue
      .catch(() => {})
      .then(() => atomicWriteJsonWinSafe(this.filePath, snapshot));
    this._saveQueue = next;
    return next;
  }

  list() {
    return this.providers;
  }

  toPublic(provider) {
    if (!provider) return null;
    const { apiKey, apiKeyCipher, _lockedCipher, ...rest } = provider;
    const raw = String(apiKey || '').trim();
    const isLocked = !raw && Boolean(_lockedCipher || provider.apiKeyStorage === 'locked');
    const envRef = parseEnvSecretRef(raw);
    const storage = isLocked
      ? 'locked'
      : !raw
        ? 'none'
        : envRef
          ? 'env'
          : (provider.apiKeyStorage || (this.secretCodec ? 'dpapi' : 'aes-256-gcm'));
    return {
      ...rest,
      hasApiKey: Boolean(raw || isLocked),
      apiKeyMasked: isLocked ? '已加密锁定' : (envRef ? `env:${envRef}` : maskSecret(raw)),
      apiKeyStorage: storage,
    };
  }

  listPublic() {
    return this.providers.map((p) => this.toPublic(p));
  }

  get(id) {
    return this.providers.find((p) => p.id === id) || null;
  }

  async upsert(payload = {}) {
    const existing = payload.id ? this.get(payload.id) : null;
    const name = String(payload.name ?? existing?.name ?? '').trim();
    if (!name) throw new Error('请填写 Agent / API 接入名称');

    const kind = String(payload.kind ?? existing?.kind ?? 'api').trim();
    if (!VALID_KINDS.has(kind)) throw new Error(`不支持的接入类型：${kind}`);

    const protocol = String(
      payload.protocol ?? existing?.protocol ?? (kind === 'cli' ? 'custom-cli' : 'openai-compatible')
    ).trim();
    if (!VALID_PROTOCOLS.has(protocol)) throw new Error(`不支持的协议类型：${protocol}`);

    let command = String(payload.command ?? existing?.command ?? '').trim();
    const argsTemplate = String(payload.argsTemplate ?? existing?.argsTemplate ?? '').trim();
    let baseUrl = String(payload.baseUrl ?? existing?.baseUrl ?? '').trim();

    if (kind === 'cli') {
      if (protocol === 'claude-cli' && !command) command = 'claude';
      if (!command) throw new Error('本地 CLI Agent 必须填写可执行命令名称（如 claude / gemini / aider）');
      baseUrl = '';
    } else {
      baseUrl = validateBaseUrl(baseUrl);
      command = '';
    }

    // Preserve stored secret (including locked DPAPI cipher) if client omitted key or echoed masked placeholder
    let apiKey = existing?.apiKey || '';
    let lockedCipher = existing?._lockedCipher || '';
    if (typeof payload.apiKey === 'string') {
      const trimmedKey = payload.apiKey.trim();
      if (trimmedKey === '__CLEAR__') {
        apiKey = '';
        lockedCipher = '';
      } else if (trimmedKey && !isMaskedSecret(trimmedKey) && trimmedKey !== '已加密锁定') {
        apiKey = trimmedKey;
        lockedCipher = '';
      }
    }

    const defaultModel = String(payload.defaultModel ?? existing?.defaultModel ?? '').trim();
    const models = normalizeModelsList(
      payload.models !== undefined ? payload.models : existing?.models || [],
      defaultModel
    );
    const enabled = payload.enabled !== undefined ? Boolean(payload.enabled) : (existing ? existing.enabled : true);
    const notes = String(payload.notes ?? existing?.notes ?? '').trim().slice(0, 300);
    const now = new Date().toISOString();

    const record = {
      id: existing?.id || `prov_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      presetId: String(payload.presetId ?? existing?.presetId ?? '').trim() || null,
      name: name.slice(0, 80),
      kind,
      protocol,
      enabled,
      command,
      argsTemplate,
      baseUrl,
      apiKey,
      ...(lockedCipher && !apiKey ? { _lockedCipher: lockedCipher, apiKeyStorage: 'locked' } : {}),
      defaultModel: defaultModel || models[0] || '',
      models,
      notes,
      lastTest: payload.lastTest !== undefined ? payload.lastTest : (existing?.lastTest || null),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    if (existing) {
      const idx = this.providers.findIndex((p) => p.id === existing.id);
      this.providers[idx] = record;
    } else {
      this.providers.unshift(record);
    }

    await this.save();
    return record;
  }

  async updateTestStatus(id, lastTest, discoveredModels = []) {
    const existing = this.get(id);
    if (!existing) return null;
    existing.lastTest = lastTest;
    if (Array.isArray(discoveredModels) && discoveredModels.length > 0) {
      existing.models = normalizeModelsList(
        [...discoveredModels, ...(existing.models || [])],
        existing.defaultModel || discoveredModels[0]
      );
      if (!existing.defaultModel) existing.defaultModel = discoveredModels[0];
    }
    existing.updatedAt = new Date().toISOString();
    await this.save();
    return existing;
  }

  async clearAllSecrets() {
    const now = new Date().toISOString();
    let clearedCount = 0;
    for (const p of this.providers) {
      if ((p.apiKey && String(p.apiKey).trim()) || p._lockedCipher || p.apiKeyStorage === 'locked') {
        p.apiKey = '';
        delete p._lockedCipher;
        p.apiKeyStorage = 'none';
        p.updatedAt = now;
        clearedCount += 1;
      }
    }
    await this.save();
    return { clearedCount };
  }

  async remove(id) {
    const before = this.providers.length;
    this.providers = this.providers.filter((p) => p.id !== id);
    if (this.providers.length !== before) {
      await this.save();
      return true;
    }
    return false;
  }
}

/* ============================================================================
   SSE & Protocol Stream Parsers (Exported for direct unit testing!)
   ============================================================================ */

export function parseOpenAiSseChunk(dataStr) {
  if (!dataStr || dataStr === '[DONE]') return { done: true };
  try {
    const obj = JSON.parse(dataStr);
    const choice = obj.choices?.[0];
    const delta = choice?.delta || choice?.message || {};
    let text = '';
    if (typeof delta.content === 'string') {
      text = delta.content;
    } else if (Array.isArray(delta.content)) {
      text = delta.content
        .map((p) => (typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : '')))
        .join('');
    }
    const errMsg = typeof obj.error === 'string'
      ? obj.error
      : (obj.error?.message || null);
    return {
      done: false,
      text,
      reasoning:
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : (typeof delta.reasoning === 'string' ? delta.reasoning : ''),
      usage: obj.usage || null,
      error: errMsg,
    };
  } catch {
    return { done: false, text: '', reasoning: '' };
  }
}

export function parseAnthropicSseChunk(dataStr) {
  if (!dataStr) return { done: false };
  try {
    const obj = JSON.parse(dataStr);
    if (obj.type === 'message_start' && obj.message?.usage) {
      return { done: false, usage: obj.message.usage };
    }
    if (obj.type === 'content_block_delta' && obj.delta) {
      if (obj.delta.type === 'text_delta') {
        return { done: false, text: obj.delta.text || '', reasoning: '' };
      }
      if (obj.delta.type === 'thinking_delta') {
        return { done: false, text: '', reasoning: obj.delta.thinking || '' };
      }
    }
    if (obj.type === 'message_delta' && obj.usage) {
      return { done: false, usage: obj.usage };
    }
    if (obj.type === 'message_stop') {
      return { done: true };
    }
    if (obj.type === 'error') {
      return { done: true, error: obj.error?.message || 'Anthropic stream error' };
    }
    return { done: false };
  } catch {
    return { done: false };
  }
}

export function parseGeminiSseChunk(dataStr) {
  if (!dataStr || dataStr === '[DONE]') return { done: true };
  try {
    const obj = JSON.parse(dataStr);
    if (obj.error) {
      return { done: true, error: obj.error.message || 'Gemini API error' };
    }
    const parts = obj.candidates?.[0]?.content?.parts || [];
    let text = '';
    let reasoning = '';
    for (const part of parts) {
      if (!part || typeof part.text !== 'string') continue;
      if (part.thought === true) reasoning += part.text;
      else text += part.text;
    }
    const u = obj.usageMetadata;
    const usage = u
      ? {
          input_tokens: u.promptTokenCount || 0,
          output_tokens: u.candidatesTokenCount || 0,
          total_tokens: u.totalTokenCount || 0,
        }
      : null;
    return { done: false, text, reasoning, usage };
  } catch {
    return { done: false };
  }
}

async function consumeSseStream(response, onDataLine) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines = [];

  const flushEvent = () => {
    if (!dataLines.length) return;
    const joined = dataLines.join('\n').trim();
    dataLines = [];
    if (joined) onDataLine(joined);
  };

  const processLines = (lines) => {
    for (const line of lines) {
      if (line === '') {
        flushEvent();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      processLines(lines);
    }
    buffer += decoder.decode();
    if (buffer) {
      processLines(buffer.split(/\r?\n/));
    }
    flushEvent();
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/* ============================================================================
   Connectivity & Model Discovery Probe (`POST /api/providers/:id/test`)
   ============================================================================ */

/**
 * Prevents credential leakage (x-api-key / x-goog-api-key / Authorization) across origins on HTTP redirects.
 * Only follows same-origin redirects (307/308 for all methods; 301/302/303 for GET/HEAD only), max 3 hops.
 */
export async function fetchSameOriginOnly(url, init = {}, maxRedirects = 3) {
  let currentUrl = String(url || '').trim();
  const initialOrigin = new URL(currentUrl).origin;
  const method = String(init?.method || 'GET').toUpperCase();

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res = await fetch(currentUrl, { ...init, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400) {
      return res;
    }
    const location = res.headers.get('location');
    if (res.body && typeof res.body.cancel === 'function') {
      res.body.cancel().catch(() => {});
    }
    if (!location) {
      return res;
    }
    const targetUrl = new URL(location, currentUrl);
    if (targetUrl.origin !== initialOrigin) {
      throw new Error(
        `安全拦截：拒绝将包含 API 凭据的请求跨源重定向至 ${targetUrl.origin}（原始源 ${initialOrigin}）`
      );
    }
    if ((res.status === 301 || res.status === 302 || res.status === 303) && method !== 'GET' && method !== 'HEAD') {
      throw new Error(`安全拦截：拒绝在 ${method} 请求上跟随 HTTP ${res.status} 重定向`);
    }
    if (hop === maxRedirects) {
      throw new Error(`安全拦截：同源重定向次数超过上限 (${maxRedirects})`);
    }
    currentUrl = targetUrl.toString();
  }
  throw new Error('请求重定向异常');
}

export async function testProvider(provider) {
  const startedAt = Date.now();
  const testedAt = new Date().toISOString();

  if (provider.kind === 'cli') {
    const cmd = provider.command || (provider.protocol === 'claude-cli' ? 'claude' : '');
    const probe = await probeBinaryVersion(cmd, ['--version']);
    const latencyMs = Date.now() - startedAt;
    if (!probe.installed) {
      return {
        ok: false,
        testedAt,
        latencyMs,
        detail: `未在本机 PATH 中找到命令「${cmd}」，请确认已安装并加入环境变量`,
        discoveredModels: [],
      };
    }
    return {
      ok: true,
      testedAt,
      latencyMs,
      detail: `本机可执行 (${probe.version || 'ready'}) · ${probe.path}`,
      discoveredModels: [],
    };
  }

  // HTTP API providers
  const resolvedKey = resolveProviderApiKey(provider);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const base = String(provider.baseUrl || '').replace(/\/+$/, '');
    if (provider.protocol === 'anthropic') {
      const v1Base = /\/v1$/i.test(base) ? base : `${base}/v1`;
      const headers = { 'anthropic-version': '2023-06-01' };
      if (resolvedKey) headers['x-api-key'] = resolvedKey;
      const res = await fetchSameOriginOnly(`${v1Base}/models`, { headers, signal: ctrl.signal });
      const latencyMs = Date.now() - startedAt;
      if (!res.ok) {
        const body = redactSecret(await res.text().catch(() => ''), resolvedKey);
        return {
          ok: false,
          testedAt,
          latencyMs,
          detail: `Anthropic 鉴权或连接失败 (HTTP ${res.status})：${body.slice(0, 180)}`,
          discoveredModels: [],
        };
      }
      const json = await res.json().catch(() => ({}));
      const discoveredModels = Array.isArray(json.data)
        ? json.data.map((m) => m.id).filter(Boolean).slice(0, 24)
        : [];
      return {
        ok: true,
        testedAt,
        latencyMs,
        detail: `Anthropic API 连通 (${latencyMs}ms)${discoveredModels.length ? ` · 发现 ${discoveredModels.length} 个模型` : ''}`,
        discoveredModels,
      };
    }

    if (provider.protocol === 'gemini-api') {
      const headers = {};
      if (resolvedKey) headers['x-goog-api-key'] = resolvedKey;
      const res = await fetchSameOriginOnly(`${base}/models`, { headers, signal: ctrl.signal });
      const latencyMs = Date.now() - startedAt;
      if (!res.ok) {
        const body = redactSecret(await res.text().catch(() => ''), resolvedKey);
        return {
          ok: false,
          testedAt,
          latencyMs,
          detail: `Gemini API 校验失败 (HTTP ${res.status})：${body.slice(0, 180)}`,
          discoveredModels: [],
        };
      }
      const json = await res.json().catch(() => ({}));
      const discoveredModels = Array.isArray(json.models)
        ? json.models
            .map((m) => String(m.name || '').replace(/^models\//, ''))
            .filter((n) => /^gemini-/i.test(n))
            .slice(0, 24)
        : [];
      return {
        ok: true,
        testedAt,
        latencyMs,
        detail: `Gemini REST API 连通 (${latencyMs}ms) · 发现 ${discoveredModels.length} 个模型`,
        discoveredModels,
      };
    }

    // Default: OpenAI-compatible (`/models` with Ollama `/api/tags` fallback)
    const modelsUrl = /\/chat\/completions$/i.test(base)
      ? base.replace(/\/chat\/completions$/i, '/models')
      : `${base}/models`;
    const headers = {};
    if (resolvedKey) headers.Authorization = `Bearer ${resolvedKey}`;
    const res = await fetchSameOriginOnly(modelsUrl, { headers, signal: ctrl.signal });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const body = redactSecret(await res.text().catch(() => ''), resolvedKey);
      return {
        ok: false,
        testedAt,
        latencyMs,
        detail: `API 连接失败 (HTTP ${res.status})：${body.slice(0, 180)}`,
        discoveredModels: [],
      };
    }
    const json = await res.json().catch(() => ({}));
    const discoveredModels = Array.isArray(json.data)
      ? json.data.map((m) => m.id).filter(Boolean).slice(0, 32)
      : (Array.isArray(json.models) ? json.models.map((m) => m.name || m.id).filter(Boolean).slice(0, 32) : []);
    return {
      ok: true,
      testedAt,
      latencyMs,
      detail: `连接成功 (${latencyMs}ms)${discoveredModels.length ? ` · 发现 ${discoveredModels.length} 个模型` : ''}`,
      discoveredModels,
    };
  } catch (err) {
    return {
      ok: false,
      testedAt,
      latencyMs: Date.now() - startedAt,
      detail: err.name === 'AbortError'
        ? '连接超时（超过 10s 无响应）'
        : `网络错误：${redactSecret(err.message, resolvedKey)}`,
      discoveredModels: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ============================================================================
   Unified Execution Runners (CLI Agents + Multi-Protocol HTTP Streaming APIs)
   ============================================================================ */

function mergeUsage(prev, next) {
  if (!next || typeof next !== 'object') return prev;
  const merged = { ...(prev || {}), ...next };
  const input = Number(merged.input_tokens ?? merged.prompt_tokens ?? 0) || 0;
  const output = Number(merged.output_tokens ?? merged.completion_tokens ?? 0) || 0;
  if (!merged.total_tokens && (input > 0 || output > 0)) {
    merged.total_tokens = input + output;
  }
  return merged;
}

async function runClaudeCli(provider, opts) {
  hydrateRuntimePath();
  const startedAt = Date.now();
  const model = opts.model || provider.defaultModel || '';
  const cmd = provider.command || 'claude';
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (model) args.push('--model', model);
  if (opts.systemPrompt) args.push('--append-system-prompt', opts.systemPrompt);

  const childEnv = { ...process.env };
  // Prevent nested-session lockouts if user started workbench from a Claude terminal
  delete childEnv.CLAUDECODE;

  let cancelled = false;
  let child = null;
  let killPromise = Promise.resolve({ ok: true });
  let resolveExited = null;
  let rejectExited = null;
  let exitedSettled = false;
  const exited = new Promise((r, j) => { resolveExited = r; rejectExited = j; });
  exited.catch(() => {});
  const settleExited = (killRes) => {
    if (exitedSettled) return;
    exitedSettled = true;
    if (cancelled && killRes && killRes.ok === false) {
      rejectExited(new Error(killRes.error || 'tree termination unconfirmed'));
    } else {
      resolveExited();
    }
  };
  const handle = {
    pid: null,
    exited,
    abort: () => {
      cancelled = true;
      if (child) killPromise = killProcessTree(child);
    },
  };
  if (opts.onProcess) opts.onProcess(handle);

  try {
    child = await spawnCliExecutable(cmd, args, {
      cwd: opts.cwd || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });
  } catch (err) {
    settleExited({ ok: true });
    return {
      ok: false,
      text: '',
      reasoning: '',
      usage: null,
      durationMs: Date.now() - startedAt,
      error: `无法启动 ${cmd} CLI：${err.message}`,
    };
  }

  handle.pid = child.pid || null;
  registerActiveChild(child);
  child.once('close', () => {
    void killPromise.then(settleExited, () => settleExited({ ok: false }));
  });
  if (cancelled) killPromise = killProcessTree(child);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unregisterActiveChild(child);
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        void killPromise.then(settleExited, () => settleExited({ ok: false }));
      }
      resolve(result);
    };

    if (child.stdin) {
      child.stdin.on('error', () => {});
      try {
        if (!child.stdin.destroyed) {
          child.stdin.write(String(opts.prompt || ''), 'utf8');
          child.stdin.end();
        }
      } catch {
        // Ignore EPIPE / premature close
      }
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderrText = '';
    let fullText = '';
    let fullReasoning = '';
    let finalResultText = '';
    let resultIsError = false;
    let resultErrorMsg = '';
    let usage = null;
    let timedOut = false;

    const timeoutMs = opts.timeoutMs ?? 0;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs)
      : null;

    const emitTextChunk = (chunk) => {
      if (!chunk || cancelled || timedOut) return;
      fullText += chunk;
      if (opts.onDelta) opts.onDelta(chunk, sanitizeAgentText(fullText));
    };

    const emitReasoningChunk = (chunk) => {
      if (!chunk || cancelled || timedOut) return;
      fullReasoning += chunk;
      if (opts.onReasoning) opts.onReasoning(chunk, fullReasoning);
      if (opts.onEvent) opts.onEvent({ source: 'provider', kind: 'reasoning', text: chunk });
    };

    const processLine = (line) => {
      if (cancelled || timedOut) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (parsed.type === 'system' && parsed.subtype === 'init') {
        if (opts.onEvent) {
          opts.onEvent({
            source: 'provider',
            kind: 'init',
            model: parsed.model || model || 'claude',
            sessionId: parsed.session_id || null,
          });
        }
      } else if (parsed.type === 'stream_event' && parsed.event) {
        const ev = parsed.event;
        if (ev.type === 'content_block_delta' && ev.delta) {
          if (ev.delta.type === 'text_delta') emitTextChunk(ev.delta.text || '');
          else if (ev.delta.type === 'thinking_delta') emitReasoningChunk(ev.delta.thinking || '');
        }
      } else if (parsed.type === 'assistant' && Array.isArray(parsed.message?.content)) {
        for (const block of parsed.message.content) {
          if (!block) continue;
          if (block.type === 'thinking' && block.thinking) {
            if (!fullReasoning.includes(block.thinking)) emitReasoningChunk(block.thinking);
          } else if (block.type === 'text' && block.text) {
            if (block.text.startsWith(fullText) && block.text.length > fullText.length) {
              emitTextChunk(block.text.slice(fullText.length));
            } else if (!fullText.includes(block.text)) {
              emitTextChunk((fullText ? '\n' : '') + block.text);
            }
          } else if (block.type === 'tool_use') {
            if (opts.onEvent) {
              opts.onEvent({
                source: 'provider',
                kind: 'tool',
                itemId: block.id || '',
                toolName: block.name || 'tool',
                summary: JSON.stringify(block.input || {}).slice(0, 160),
                params: block.input || {},
                state: 'running',
              });
            }
          }
        }
      } else if (parsed.type === 'user' && Array.isArray(parsed.message?.content)) {
        for (const block of parsed.message.content) {
          if (block && block.type === 'tool_result') {
            const rawOut = Array.isArray(block.content)
              ? block.content.map((c) => c.text || '').join('\n')
              : String(block.content || '');
            if (opts.onEvent) {
              opts.onEvent({
                source: 'provider',
                kind: 'tool_result',
                itemId: block.tool_use_id || '',
                output: rawOut.slice(0, 1200),
                state: block.is_error ? 'error' : 'done',
              });
            }
          }
        }
      } else if (parsed.type === 'result') {
        if (parsed.is_error) {
          resultIsError = true;
          resultErrorMsg = String(parsed.result || parsed.error || 'Claude CLI 返回错误').trim();
        } else if (typeof parsed.result === 'string' && parsed.result) {
          finalResultText = parsed.result;
        }
        if (parsed.usage) {
          usage = {
            input_tokens: parsed.usage.input_tokens || 0,
            output_tokens: parsed.usage.output_tokens || 0,
            total_tokens: (parsed.usage.input_tokens || 0) + (parsed.usage.output_tokens || 0),
          };
        }
        if (opts.onEvent) {
          opts.onEvent({ source: 'provider', kind: 'result', status: parsed.is_error ? 'ERROR' : 'SUCCESS', usage });
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += stdoutDecoder.write(chunk);
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    });

    child.stderr.on('data', (chunk) => {
      stderrText += stderrDecoder.write(chunk);
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        text: '',
        reasoning: fullReasoning,
        usage,
        durationMs: Date.now() - startedAt,
        error: `无法启动 ${cmd} CLI：${err.message}`,
      });
    });

    child.on('close', (code) => {
      stdoutBuf += stdoutDecoder.end();
      stderrText += stderrDecoder.end();
      if (stdoutBuf.trim()) processLine(stdoutBuf);
      const cleanText = sanitizeAgentText(finalResultText || fullText);
      const ok = !cancelled && !timedOut && !resultIsError && code === 0 && Boolean(cleanText);
      let error = null;
      if (cancelled) error = `${provider.name} 任务已被中止`;
      else if (timedOut) error = `${provider.name} 执行超时`;
      else if (resultIsError) error = resultErrorMsg.slice(0, 480);
      else if (!ok) error = stderrText.trim().slice(0, 480) || `${cmd} 退出异常 (code=${code})`;
      finish({
        ok,
        text: resultIsError ? '' : cleanText,
        reasoning: fullReasoning,
        usage,
        durationMs: Date.now() - startedAt,
        error,
      });
    });
  });
}

async function runCustomCli(provider, opts) {
  hydrateRuntimePath();
  const startedAt = Date.now();
  const cmd = provider.command;
  const model = opts.model || provider.defaultModel || '';
  const combinedPrompt = opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt;
  const { args, usedPromptPlaceholder } = parseArgsTemplate(provider.argsTemplate || '', {
    prompt: combinedPrompt,
    model,
    cwd: opts.cwd || process.cwd(),
  });

  let cancelled = false;
  let child = null;
  let killPromise = Promise.resolve({ ok: true });
  let resolveExited = null;
  let rejectExited = null;
  let exitedSettled = false;
  const exited = new Promise((r, j) => { resolveExited = r; rejectExited = j; });
  exited.catch(() => {});
  const settleExited = (killRes) => {
    if (exitedSettled) return;
    exitedSettled = true;
    if (cancelled && killRes && killRes.ok === false) {
      rejectExited(new Error(killRes.error || 'tree termination unconfirmed'));
    } else {
      resolveExited();
    }
  };
  const handle = {
    pid: null,
    exited,
    abort: () => {
      cancelled = true;
      if (child) killPromise = killProcessTree(child);
    },
  };
  if (opts.onProcess) opts.onProcess(handle);

  try {
    child = await spawnCliExecutable(cmd, args, {
      cwd: opts.cwd || process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
    });
  } catch (err) {
    settleExited({ ok: true });
    return {
      ok: false,
      text: '',
      reasoning: '',
      usage: null,
      durationMs: Date.now() - startedAt,
      error: `无法启动本地命令「${cmd}」：${err.message}`,
    };
  }

  handle.pid = child.pid || null;
  registerActiveChild(child);
  child.once('close', () => {
    void killPromise.then(settleExited, () => settleExited({ ok: false }));
  });
  if (cancelled) killPromise = killProcessTree(child);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unregisterActiveChild(child);
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        void killPromise.then(settleExited, () => settleExited({ ok: false }));
      }
      resolve(result);
    };

    if (child.stdin) {
      child.stdin.on('error', () => {});
      try {
        if (!child.stdin.destroyed) {
          if (!usedPromptPlaceholder) {
            child.stdin.write(String(combinedPrompt || ''), 'utf8');
          }
          child.stdin.end();
        }
      } catch {
        // Ignore EPIPE / premature close
      }
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let fullText = '';
    let stderrText = '';
    let timedOut = false;

    const timeoutMs = opts.timeoutMs ?? 0;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => {
      if (cancelled || timedOut) return;
      const str = stdoutDecoder.write(chunk);
      if (!str) return;
      fullText += str;
      if (opts.onDelta) opts.onDelta(str, sanitizeAgentText(fullText));
    });

    child.stderr.on('data', (chunk) => {
      const str = stderrDecoder.write(chunk);
      stderrText += str;
      const clean = str.trim();
      if (clean && !cancelled && !timedOut && opts.onEvent) {
        opts.onEvent({ source: 'provider', kind: 'stderr', text: clean.slice(0, 300) });
      }
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        text: '',
        reasoning: '',
        usage: null,
        durationMs: Date.now() - startedAt,
        error: `无法启动本地命令「${cmd}」：${err.message}`,
      });
    });

    child.on('close', (code) => {
      const tailOut = stdoutDecoder.end();
      if (tailOut && !cancelled && !timedOut) {
        fullText += tailOut;
        if (opts.onDelta) opts.onDelta(tailOut, sanitizeAgentText(fullText));
      }
      stderrText += stderrDecoder.end();
      const cleanText = sanitizeAgentText(fullText);
      const ok = !cancelled && !timedOut && code === 0 && Boolean(cleanText);
      let error = null;
      if (cancelled) error = `${provider.name} 任务已被中止`;
      else if (timedOut) error = `${provider.name} 执行超时`;
      else if (!ok) error = stderrText.trim().slice(0, 480) || `${cmd} 退出异常 (code=${code})`;
      finish({
        ok,
        text: cleanText,
        reasoning: '',
        usage: null,
        durationMs: Date.now() - startedAt,
        error,
      });
    });
  });
}

async function runHttpProvider(provider, opts) {
  const startedAt = Date.now();
  const model = opts.model || provider.defaultModel || provider.models?.[0] || '';
  if (!model) {
    return {
      ok: false,
      text: '',
      reasoning: '',
      usage: null,
      durationMs: 0,
      error: `${provider.name} 尚未配置默认模型 ID`,
    };
  }

  const ctrl = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 0;
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs)
    : null;

  if (opts.onProcess) {
    opts.onProcess({ abort: () => ctrl.abort() });
  }

  let fullText = '';
  let fullReasoning = '';
  let usage = null;
  let streamError = null;
  let reasoningBuf = '';

  const flushReasoning = () => {
    if (!reasoningBuf) return;
    if (opts.onEvent) {
      opts.onEvent({ source: 'provider', kind: 'reasoning', text: reasoningBuf });
    }
    reasoningBuf = '';
  };

  const resolvedKey = resolveProviderApiKey(provider);
  try {
    const base = String(provider.baseUrl || '').replace(/\/+$/, '');
    let url = '';
    const headers = { 'Content-Type': 'application/json' };
    let body = {};
    let parser = parseOpenAiSseChunk;

    if (provider.protocol === 'anthropic') {
      const v1Base = /\/v1$/i.test(base) ? base : `${base}/v1`;
      url = `${v1Base}/messages`;
      headers['anthropic-version'] = '2023-06-01';
      if (resolvedKey) headers['x-api-key'] = resolvedKey;
      body = {
        model,
        max_tokens: 4096,
        stream: true,
        ...(opts.systemPrompt ? { system: opts.systemPrompt } : {}),
        messages: [{ role: 'user', content: String(opts.prompt || '') }],
      };
      parser = parseAnthropicSseChunk;
    } else if (provider.protocol === 'gemini-api') {
      const cleanModel = model.replace(/^models\//i, '');
      url = `${base}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;
      if (resolvedKey) headers['x-goog-api-key'] = resolvedKey;
      body = {
        ...(opts.systemPrompt ? { systemInstruction: { parts: [{ text: opts.systemPrompt }] } } : {}),
        contents: [{ role: 'user', parts: [{ text: String(opts.prompt || '') }] }],
      };
      parser = parseGeminiSseChunk;
    } else {
      // openai-compatible
      url = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
      if (resolvedKey) headers.Authorization = `Bearer ${resolvedKey}`;
      if (/openrouter\.ai/i.test(base)) {
        headers['HTTP-Referer'] = 'http://127.0.0.1:4177';
        headers['X-Title'] = 'TENON Workbench';
      }
      const messages = [];
      if (opts.systemPrompt) messages.push({ role: 'system', content: opts.systemPrompt });
      messages.push({ role: 'user', content: String(opts.prompt || '') });
      body = {
        model,
        stream: true,
        messages,
      };
      parser = parseOpenAiSseChunk;
    }

    if (opts.onEvent) {
      opts.onEvent({
        source: 'provider',
        kind: 'init',
        model,
        protocol: provider.protocol,
        providerName: provider.name,
      });
    }

    const res = await fetchSameOriginOnly(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const errBody = redactSecret(await res.text().catch(() => ''), resolvedKey);
      return {
        ok: false,
        text: '',
        reasoning: '',
        usage: null,
        durationMs: Date.now() - startedAt,
        error: `${provider.name} 返回错误 (HTTP ${res.status})：${errBody.slice(0, 320)}`,
      };
    }

    const handleSseDataLine = (dataLine) => {
      const chunk = parser(dataLine);
      if (chunk.error) streamError = redactSecret(chunk.error, resolvedKey);
      if (chunk.usage) usage = mergeUsage(usage, chunk.usage);
      if (chunk.reasoning) {
        fullReasoning += chunk.reasoning;
        reasoningBuf += chunk.reasoning;
        if (opts.onReasoning) opts.onReasoning(chunk.reasoning, fullReasoning);
        // Flush readable reasoning chunks on paragraph breaks or size threshold
        if (reasoningBuf.includes('\n') || reasoningBuf.length >= 160) {
          flushReasoning();
        }
      }
      if (chunk.text) {
        flushReasoning();
        fullText += chunk.text;
        if (opts.onDelta) opts.onDelta(chunk.text, sanitizeAgentText(fullText));
      }
    };

    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream')) {
      await consumeSseStream(res, handleSseDataLine);
      flushReasoning();
    } else {
      // Non-streaming JSON fallback (also tolerates proxies that omit text/event-stream header)
      const rawBody = await res.text().catch(() => '');
      let json = null;
      try {
        json = JSON.parse(rawBody);
      } catch {
        // Check if proxy returned SSE lines without text/event-stream header
        if (/^\s*data:/m.test(rawBody)) {
          let dataLines = [];
          const flushRaw = () => {
            if (!dataLines.length) return;
            const joined = dataLines.join('\n').trim();
            dataLines = [];
            if (joined) handleSseDataLine(joined);
          };
          for (const line of rawBody.split(/\r?\n/)) {
            if (line === '') flushRaw();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          flushRaw();
          flushReasoning();
        }
      }

      if (json && typeof json === 'object') {
        if (json.error) {
          streamError = redactSecret(
            typeof json.error === 'string' ? json.error : (json.error.message || 'API error'),
            resolvedKey
          );
        } else if (provider.protocol === 'anthropic') {
          for (const b of json.content || []) {
            if (b.type === 'thinking') fullReasoning += b.thinking || '';
            if (b.type === 'text') fullText += b.text || '';
          }
          usage = mergeUsage(usage, json.usage);
        } else if (provider.protocol === 'gemini-api') {
          const parts = json.candidates?.[0]?.content?.parts || [];
          for (const p of parts) {
            if (p.thought) fullReasoning += p.text || '';
            else fullText += p.text || '';
          }
          const u = json.usageMetadata;
          if (u) {
            usage = {
              input_tokens: u.promptTokenCount || 0,
              output_tokens: u.candidatesTokenCount || 0,
              total_tokens: u.totalTokenCount || 0,
            };
          }
        } else {
          const msg = json.choices?.[0]?.message || {};
          fullText = typeof msg.content === 'string' ? msg.content : '';
          fullReasoning = msg.reasoning_content || msg.reasoning || '';
          usage = mergeUsage(usage, json.usage);
        }
        if (fullReasoning && opts.onEvent) {
          opts.onEvent({ source: 'provider', kind: 'reasoning', text: fullReasoning });
        }
        if (fullText && opts.onDelta) {
          opts.onDelta(fullText, sanitizeAgentText(fullText));
        }
      }
    }

    const cleanText = sanitizeAgentText(fullText);
    const ok = !streamError && Boolean(cleanText);
    return {
      ok,
      text: cleanText,
      reasoning: fullReasoning.trim(),
      usage,
      durationMs: Date.now() - startedAt,
      error: streamError || (ok ? null : `${provider.name} 未返回正文内容`),
    };
  } catch (err) {
    flushReasoning();
    const aborted = err.name === 'AbortError';
    return {
      ok: false,
      text: sanitizeAgentText(fullText),
      reasoning: fullReasoning.trim(),
      usage,
      durationMs: Date.now() - startedAt,
      error: timedOut
        ? `${provider.name} 响应超时`
        : (aborted ? '任务已被中止' : `${provider.name} 请求失败：${redactSecret(err.message, resolvedKey)}`),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Unified execution entrypoint for ANY configured local CLI Agent or HTTP API Provider.
 */
export async function runProvider(provider, opts = {}) {
  if (!provider) {
    return { ok: false, text: '', reasoning: '', usage: null, durationMs: 0, error: '未找到对应的 Agent / API 接入配置' };
  }
  if (provider.kind === 'cli') {
    if (provider.protocol === 'claude-cli') {
      return runClaudeCli(provider, opts);
    }
    return runCustomCli(provider, opts);
  }
  return runHttpProvider(provider, opts);
}
