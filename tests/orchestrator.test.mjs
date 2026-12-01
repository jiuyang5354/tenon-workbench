import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import {
  classifyRiskFiles,
  discoverWorkspaces,
  createWorkspaceProject,
  inspectWorkspace,
  getWorkspaceDiff,
  createManagedWorktree,
  removeManagedWorktree,
} from '../lib/workspace.mjs';

const execFileAsync = promisify(execFile);
import {
  Orchestrator,
  ValidationError,
  parseReviewVerdict,
  parseProviderRef,
} from '../lib/orchestrator.mjs';
import { RunStore } from '../lib/store.mjs';
import {
  sanitizeAgentText,
  buildCodexArgs,
  buildAgyArgs,
  buildWindowsCmdLine,
  execCliFile,
} from '../lib/runners.mjs';
import {
  ProviderStore,
  testProvider,
  maskSecret,
  resolveProviderApiKey,
  parseArgsTemplate,
  parseOpenAiSseChunk,
  parseAnthropicSseChunk,
  parseGeminiSseChunk,
} from '../lib/providers.mjs';
import {
  UpdateManager,
  compareSemver,
  isAllowedDownloadUrl,
  selectPlatformAsset,
} from '../lib/updater.mjs';
import { WorkflowStore, validateExecutableGraph } from '../lib/workflows.mjs';
import {
  inspectGitBaseline,
  captureCandidateTree,
  createInitialDeliveryLedger,
  diffTreeAgainstBase,
  createReadOnlyTreeSnapshot,
  removeReadOnlyTreeSnapshot,
  inspectRunDeliveryStatus,
  commitRunDeliverable,
  pushRunDeliverable,
  createOrFindDraftPr,
  pinRunSnapshotRef,
  unpinRunSnapshotRefs,
  createRecoveryWorktree,
  removeRecoveryWorktree,
} from '../lib/git-delivery.mjs';
import { runReleaseReadinessCheck } from '../scripts/verify-release-readiness.mjs';
import { buildPortableHandoff, truncateUtf8Safe } from '../lib/handoff.mjs';
import { discoverRepoRules, resolveSelectedRepoRulesForPrompt } from '../lib/repo-rules.mjs';
import { createWorkbenchServer, assertLoopbackBindHost, isLoopbackRemoteAddress } from '../server.mjs';

test('classifyRiskFiles auto-escalates auth/payment/deploy paths to xhigh', () => {
  const safe = classifyRiskFiles(['public/styles.css', 'src/utils/format.js']);
  assert.equal(safe.highRiskFiles.length, 0);
  assert.equal(safe.recommendedEffort, 'high');

  const risky = classifyRiskFiles([
    'src/components/Button.tsx',
    'src/services/payment-ledger.ts',
    'server/auth/jwt-guard.mjs',
  ]);
  assert.equal(risky.highRiskFiles.length, 2);
  assert.equal(risky.recommendedEffort, 'xhigh');
});

test('parseReviewVerdict uses LAST verdict JSON block and ignores earlier prose JSON', () => {
  const raw = `
接口示例：
\`\`\`json
{"example": true}
\`\`\`

审查完成，发现一处越权风险。
\`\`\`json
{
  "passed": false,
  "summary": "拦截 1 项越权缺陷",
  "blocking": ["[server.mjs:42] 未校验管理员角色即可访问删除接口"],
  "suggestions": ["[server.mjs:88] 建议提取常量"]
}
\`\`\`
`;
  const v = parseReviewVerdict(raw);
  assert.equal(v.passed, false);
  assert.equal(v.blocking.length, 1);
  assert.equal(v.suggestions.length, 1);
  assert.match(v.summary, /越权/);
});

test('parseReviewVerdict fallback does not false-block on prose mentioning "无 [BLOCKING]"', () => {
  const cleanProse = 'VERDICT: PASS\n本次改动无 [BLOCKING] 缺陷，可正常合入。';
  assert.equal(parseReviewVerdict(cleanProse).passed, true);

  const blockRaw = 'VERDICT: BLOCK\n- [BLOCKING] 订单金额浮点精度丢失\n- [SUGGESTION] 变量命名可更清晰';
  const v = parseReviewVerdict(blockRaw);
  assert.equal(v.passed, false);
  assert.equal(v.blocking.length, 1);
  assert.equal(v.suggestions.length, 1);
});

test('sanitizeAgentText removes trailing context usage bars cleanly', () => {
  const text = '核心方案已完成。\n\n---\n📊 **上下文用量**：`约 20k / 1,000,000 Tokens`\n`[█░░░░░░]`';
  assert.equal(sanitizeAgentText(text), '核心方案已完成。');
});

test('HTTP server enforces CSRF, validation status codes (400/403/415), and path traversal guards', async () => {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'conduit-test-'));
  const { server, store } = await createWorkbenchServer({ dataDir: tmpData });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Static SPA & TENON brand assets
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /TENON/);

    const favRes = await fetch(`${base}/favicon.ico`);
    assert.equal(favRes.status, 200);
    const manifestRes = await fetch(`${base}/site.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') || '', /manifest\+json/);

    // Malformed percent-encoding returns 400 (not unhandled URIError)
    const badUri = await fetch(`${base}/%E0%A4%A`);
    assert.equal(badUri.status, 400);

    // Health & Assets APIs
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(typeof health.agy.installed, 'boolean');

    const assetsRes = await fetch(`${base}/api/assets`);
    assert.equal(assetsRes.status, 200);
    const assets = await assetsRes.json();
    assert.ok(assets.templates['GEMINI.md'].length > 50);

    // CSRF guard rejects cross-site Origin
    const csrfRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ prompt: 'test' }),
    });
    assert.equal(csrfRes.status, 403);

    // Content-Type guard rejects text/plain POST
    const ctRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ prompt: 'test' }),
    });
    assert.equal(ctRes.status, 415);

    // Reject disallowed template filename -> 400
    const badTpl = await fetch(`${base}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: '../server.mjs', content: 'hack' }),
    });
    assert.equal(badTpl.status, 400);

    // Empty prompt -> 400 (not 500!)
    const badRun = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '   ' }),
    });
    assert.equal(badRun.status, 400);

    // Seed a run in store and verify PATCH (pin/rename) & DELETE endpoints
    store.create({
      id: 'run_test_1',
      mode: 'plan-only',
      title: 'Initial Title',
      pinned: false,
      workspaceDir: tmpData,
      status: 'completed',
      activeStage: 'done',
      config: { geminiModel: 'gemini-4-neon-high', codexModel: '' },
      metrics: { geminiTokens: 100, codexTokens: 0 },
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const patchRes = await fetch(`${base}/api/runs/run_test_1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed Session', pinned: true }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.run.title, 'Renamed Session');
    assert.equal(patched.run.pinned, true);

    const delRes = await fetch(`${base}/api/runs/run_test_1`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${base}/api/runs/run_test_1`);
    assert.equal(afterDel.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpData, { recursive: true, force: true });
  }
});

test('Provider protocol SSE parsers & CLI template helpers extract text, reasoning and secrets cleanly', () => {
  assert.equal(maskSecret('sk-1234567890abcdef'), 'sk-1••••cdef');
  assert.deepEqual(parseProviderRef('provider:prov_1:deepseek-reasoner'), {
    providerId: 'prov_1',
    model: 'deepseek-reasoner',
  });
  assert.equal(parseProviderRef('gemini-4-neon-high'), null);

  const tpl = parseArgsTemplate('--model "{model}" -p {prompt}', { model: 'sonnet', prompt: 'hello world' });
  assert.equal(tpl.usedPromptPlaceholder, true);
  assert.deepEqual(tpl.args, ['--model', 'sonnet', '-p', 'hello world']);

  const oaiReasoning = parseOpenAiSseChunk(JSON.stringify({
    choices: [{ delta: { reasoning_content: 'Step 1: check auth' } }],
  }));
  assert.equal(oaiReasoning.reasoning, 'Step 1: check auth');
  assert.equal(oaiReasoning.text, '');
  assert.equal(parseOpenAiSseChunk('[DONE]').done, true);

  const anthThink = parseAnthropicSseChunk(JSON.stringify({
    type: 'content_block_delta',
    delta: { type: 'thinking_delta', thinking: 'Checking invariants...' },
  }));
  assert.equal(anthThink.reasoning, 'Checking invariants...');

  const anthText = parseAnthropicSseChunk(JSON.stringify({
    type: 'content_block_delta',
    delta: { type: 'text_delta', text: 'Done!' },
  }));
  assert.equal(anthText.text, 'Done!');

  const gemPart = parseGeminiSseChunk(JSON.stringify({
    candidates: [{
      content: {
        parts: [
          { thought: true, text: 'Internal thought' },
          { text: 'Final answer' },
        ],
      },
    }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
  }));
  assert.equal(gemPart.reasoning, 'Internal thought');
  assert.equal(gemPart.text, 'Final answer');
  assert.equal(gemPart.usage.total_tokens, 30);
});

test('Provider Hub API enforces masking, secret preservation, CSRF, and live OpenAI-compatible SSE execution', async () => {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'conduit-prov-test-'));
  // Spin up a local mock OpenAI-compatible streaming API server
  const mockApi = http.createServer((req, res) => {
    if (req.url === '/v1/models' && req.method === 'GET') {
      assert.equal(req.headers.authorization, 'Bearer sk-secret-99998888');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-r1' }, { id: 'mock-coder' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      assert.equal(req.headers.authorization, 'Bearer sk-secret-99998888');
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Analyzing architecture...' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Mock streaming ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'response OK' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
  const mockPort = mockApi.address().port;

  const { server } = await createWorkbenchServer({ dataDir: tmpData });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // CSRF rejects cross-origin POST to /api/providers
    const csrfRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ name: 'Bad', kind: 'api', protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1' }),
    });
    assert.equal(csrfRes.status, 403);

    // Reject non-http(s) URL
    const badUrlRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'BadURL', kind: 'api', protocol: 'openai-compatible', baseUrl: 'file:///etc/passwd' }),
    });
    assert.equal(badUrlRes.status, 400);

    // Create OpenAI-compatible provider pointing at mock local server
    const createRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Mock DeepSeek',
        kind: 'api',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
        apiKey: 'sk-secret-99998888',
        defaultModel: 'mock-r1',
      }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.provider.hasApiKey, true);
    assert.equal(created.provider.apiKeyMasked, 'sk-s••••8888');
    assert.equal('apiKey' in created.provider, false);

    // Update name with empty apiKey -> secret must be preserved!
    const editRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: created.provider.id,
        name: 'Mock DeepSeek R1',
        apiKey: '',
      }),
    });
    assert.equal(editRes.status, 200);
    const edited = await editRes.json();
    assert.equal(edited.provider.name, 'Mock DeepSeek R1');
    assert.equal(edited.provider.apiKeyMasked, 'sk-s••••8888');

    // Test connectivity & model auto-discovery against mock server
    const testRes = await fetch(`${base}/api/providers/${created.provider.id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    const tested = await testRes.json();
    assert.equal(tested.result.ok, true);
    assert.deepEqual(tested.result.discoveredModels, ['mock-r1', 'mock-coder']);

    // Execute live streaming call via POST /api/providers/run
    const runRes = await fetch(`${base}/api/providers/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerId: created.provider.id,
        model: 'mock-r1',
        prompt: 'Check status',
      }),
    });
    assert.equal(runRes.status, 200);
    const runOut = await runRes.json();
    assert.equal(runOut.ok, true);
    assert.equal(runOut.text, 'Mock streaming response OK');
    assert.equal(runOut.reasoning, 'Analyzing architecture...');

    // Clean delete
    const delRes = await fetch(`${base}/api/providers/${created.provider.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockApi.close(resolve));
    await fs.rm(tmpData, { recursive: true, force: true });
  }
});

test('Updater compares SemVer, enforces GitHub SSRF allowlist, and checks mock GitHub Releases API', async () => {
  assert.equal(compareSemver('1.2.0', '1.0.0'), 1);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareSemver('0.9.9', '1.0.0'), -1);

  assert.equal(
    isAllowedDownloadUrl('https://github.com/jiuyang5354/tenon-workbench/releases/download/v1.1.0/TENON-Setup-1.1.0.exe'),
    true
  );
  assert.equal(isAllowedDownloadUrl('https://evil.example.com/malware.exe'), false);
  assert.equal(isAllowedDownloadUrl('http://github.com/jiuyang5354/tenon-workbench/releases/download/v1.1.0/a.exe'), false);

  const picked = selectPlatformAsset(
    [{ name: 'TENON-1.1.0.dmg' }, { name: 'TENON-Setup-1.1.0.exe', size: 12345 }],
    'win32'
  );
  assert.equal(picked?.name, 'TENON-Setup-1.1.0.exe');

  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'conduit-upd-test-'));
  const mockGh = http.createServer((req, res) => {
    if (req.url === '/repos/jiuyang5354/tenon-workbench/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v1.2.0',
        name: 'TENON v1.2.0',
        body: '## Highlights\n- New multi-agent routing',
        published_at: '2026-11-24T12:00:00Z',
        html_url: 'https://github.com/jiuyang5354/tenon-workbench/releases/tag/v1.2.0',
        assets: [
          {
            name: 'TENON-Setup-1.2.0.exe',
            size: 88_000_000,
            browser_download_url: 'https://github.com/jiuyang5354/tenon-workbench/releases/download/v1.2.0/TENON-Setup-1.2.0.exe',
          },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockGh.listen(0, '127.0.0.1', resolve));
  const ghPort = mockGh.address().port;

  const { server } = await createWorkbenchServer({
    dataDir: tmpData,
    appVersion: '1.0.0',
    updateApiBase: `http://127.0.0.1:${ghPort}`,
    updatePlatform: 'win32',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const infoRes = await fetch(`${base}/api/update/info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.currentVersion, '1.0.0');

    const checkRes = await fetch(`${base}/api/update/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(checkRes.status, 200);
    const checked = await checkRes.json();
    assert.equal(checked.ok, true);
    assert.equal(checked.hasUpdate, true);
    assert.equal(checked.latestVersion, '1.2.0');
    assert.equal(checked.assetName, 'TENON-Setup-1.2.0.exe');

    // Reject SSRF download URL -> 400
    const badDl = await fetch(`${base}/api/update/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ downloadUrl: 'https://evil.example.com/fake.exe' }),
    });
    assert.equal(badDl.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockGh.close(resolve));
    await fs.rm(tmpData, { recursive: true, force: true });
  }
});

test('discoverWorkspaces detects Codex, Claude, TENON & Git repos and exposes workspace APIs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-ws-disc-'));
  const fakeHome = path.join(root, 'home');
  const fakeTmp = path.join(root, 'ignored-tmp');
  const codexHome = path.join(fakeHome, '.codex');
  const claudeDir = path.join(fakeHome, '.claude');
  const claudeJson = path.join(fakeHome, '.claude.json');
  const projectsRoot = path.join(root, 'projects');
  const repoA = path.join(projectsRoot, 'alpha-api');
  const repoB = path.join(projectsRoot, 'beta-web');
  const claudeOnlyDir = path.join(projectsRoot, 'claude-notes');
  const tmpNoiseDir = path.join(fakeTmp, 'scratch-repo');
  const tmpData = path.join(root, 'server-data');

  try {
    await Promise.all([
      fs.mkdir(path.join(codexHome, 'sessions', '2026'), { recursive: true }),
      fs.mkdir(claudeDir, { recursive: true }),
      fs.mkdir(repoA, { recursive: true }),
      fs.mkdir(repoB, { recursive: true }),
      fs.mkdir(claudeOnlyDir, { recursive: true }),
      fs.mkdir(tmpNoiseDir, { recursive: true }),
      fs.mkdir(tmpData, { recursive: true }),
    ]);

    // Initialize repoA with a real commit + 1 dirty high-risk file
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoA, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@tenon.local'], { cwd: repoA, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Tenon Test'], { cwd: repoA, windowsHide: true });
    await fs.writeFile(path.join(repoA, 'README.md'), '# alpha\n', 'utf8');
    await execFileAsync('git', ['add', 'README.md'], { cwd: repoA, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoA, windowsHide: true });
    await fs.writeFile(path.join(repoA, 'auth-guard.mjs'), 'export const ok = true;\n', 'utf8');

    // Initialize repoB with a real commit (clean)
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoB, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@tenon.local'], { cwd: repoB, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Tenon Test'], { cwd: repoB, windowsHide: true });
    await fs.writeFile(path.join(repoB, 'index.html'), '<h1>beta</h1>\n', 'utf8');
    await execFileAsync('git', ['add', 'index.html'], { cwd: repoB, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoB, windowsHide: true });

    // Write Codex global state + rollout session pointing to repoA & noise tmp dir
    await fs.writeFile(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({ 'active-workspace-roots': [repoA, tmpNoiseDir] }),
      'utf8'
    );
    await fs.writeFile(
      path.join(codexHome, 'sessions', '2026', 'rollout-001.jsonl'),
      `${JSON.stringify({ type: 'session_meta', payload: { cwd: repoA, timestamp: new Date().toISOString() } })}\n`,
      'utf8'
    );

    // Write Claude history + .claude.json pointing to repoA + claudeOnlyDir + missing dir
    await fs.writeFile(
      path.join(claudeDir, 'history.jsonl'),
      [
        JSON.stringify({ project: claudeOnlyDir, timestamp: Date.now() }),
        JSON.stringify({ project: repoA, timestamp: Date.now() - 5000 }),
        JSON.stringify({ project: path.join(projectsRoot, 'deleted-folder'), timestamp: Date.now() }),
      ].join('\n') + '\n',
      'utf8'
    );
    await fs.writeFile(
      claudeJson,
      JSON.stringify({ projects: { [claudeOnlyDir]: {}, [fakeHome]: {} } }),
      'utf8'
    );

    const discovery = await discoverWorkspaces({
      homeDir: fakeHome,
      tmpDir: fakeTmp,
      noisePatterns: [],
      codexHome,
      claudeDir,
      claudeJsonPath: claudeJson,
      geminiDir: path.join(fakeHome, '.gemini'),
      scanRoots: [projectsRoot],
    });

    assert.equal(discovery.ok, true);
    assert.equal(discovery.recommended.toLowerCase(), repoA.toLowerCase());

    const foundA = discovery.workspaces.find((w) => w.path.toLowerCase() === repoA.toLowerCase());
    assert.ok(foundA, 'repoA should be discovered');
    assert.equal(foundA.isGitRepo, true);
    assert.equal(foundA.hasCommits, true);
    assert.equal(foundA.branch, 'main');
    assert.equal(foundA.changedCount, 1);
    assert.equal(foundA.highRiskCount, 1);
    assert.equal(foundA.activeAgent, true);
    assert.ok(foundA.sources.includes('codex'));
    assert.ok(foundA.sources.includes('claude'));

    const foundB = discovery.workspaces.find((w) => w.path.toLowerCase() === repoB.toLowerCase());
    assert.ok(foundB, 'repoB should be discovered via local git scan');

    const foundClaudeOnly = discovery.workspaces.find((w) => w.path.toLowerCase() === claudeOnlyDir.toLowerCase());
    assert.ok(foundClaudeOnly, 'claude-only non-git folder should remain visible');
    assert.equal(foundClaudeOnly.isGitRepo, false);
    assert.ok(foundClaudeOnly.sources.includes('claude'));

    // Noise paths & bare homeDir must be excluded
    assert.equal(
      discovery.workspaces.some((w) => w.path.toLowerCase() === tmpNoiseDir.toLowerCase()),
      false
    );
    assert.equal(
      discovery.workspaces.some((w) => w.path.toLowerCase() === fakeHome.toLowerCase()),
      false
    );

    // Verify HTTP routes (/api/health, /api/workspace/discover, /api/workspace/pick)
    const { server } = await createWorkbenchServer({
      dataDir: tmpData,
      defaultWorkspace: projectsRoot,
      onPickDirectory: async () => repoB,
      workspaceDiscoveryOptions: {
        homeDir: fakeHome,
        tmpDir: fakeTmp,
        noisePatterns: [],
        codexHome,
        claudeDir,
        claudeJsonPath: claudeJson,
        geminiDir: path.join(fakeHome, '.gemini'),
        scanRoots: [projectsRoot],
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.recommendedWorkspace.toLowerCase(), repoA.toLowerCase());
      assert.equal(health.capabilities.nativeFolderPicker, true);

      const discRes = await fetch(`${base}/api/workspace/discover?refresh=1`);
      assert.equal(discRes.status, 200);
      const disc = await discRes.json();
      assert.equal(disc.recommended.toLowerCase(), repoA.toLowerCase());
      assert.ok(disc.workspaces.length >= 3);

      const pickRes = await fetch(`${base}/api/workspace/pick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultPath: repoA }),
      });
      assert.equal(pickRes.status, 200);
      const picked = await pickRes.json();
      assert.equal(picked.supported, true);
      assert.equal(picked.canceled, false);
      assert.equal(picked.path.toLowerCase(), repoB.toLowerCase());
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('createWorkspaceProject & POST /api/workspace/create scaffold git repo safely and block traversal/duplicates', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-ws-create-'));
  const tmpData = path.join(root, 'data');
  const parentDir = path.join(root, 'parent');
  await Promise.all([
    fs.mkdir(tmpData, { recursive: true }),
    fs.mkdir(parentDir, { recursive: true }),
  ]);

  const { server } = await createWorkbenchServer({
    dataDir: tmpData,
    defaultWorkspace: parentDir,
    workspaceDiscoveryOptions: {
      homeDir: path.join(root, 'home'),
      tmpDir: path.join(root, 'ignored-tmp'),
      noisePatterns: [],
      codexHome: '',
      claudeDir: '',
      claudeJsonPath: '',
      geminiDir: '',
      scanRoots: [parentDir],
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Valid creation with date suffix + Git init + initial commit
    const createRes = await fetch(`${base}/api/workspace/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '智能客服后端',
        parentDir,
        appendDate: true,
        initGit: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.match(created.name, /^智能客服后端_\d{4}-\d{2}-\d{2}$/);
    assert.equal(created.gitInitialized, true);
    assert.equal(created.workspace.isGitRepo, true);
    assert.equal(created.workspace.hasCommits, true);
    assert.equal(created.workspace.changedFiles.length, 0);

    // 2. Duplicate creation -> 409 Conflict
    const dupRes = await fetch(`${base}/api/workspace/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: created.name,
        parentDir,
        appendDate: false,
      }),
    });
    assert.equal(dupRes.status, 409);

    // 3. Path traversal / illegal filename -> 400
    const badRes = await fetch(`${base}/api/workspace/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '..\\escape',
        parentDir,
      }),
    });
    assert.equal(badRes.status, 400);

    // 4. Direct helper sanity check (reserved Windows device name)
    await assert.rejects(
      () => createWorkspaceProject({ parentDir, name: 'CON' }),
      (err) => err.statusCode === 400
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('agent-chat mode supports lightweight multi-turn conversation via POST /api/runs/:id/message', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-agent-chat-'));
  const tmpData = path.join(root, 'data');
  await fs.mkdir(tmpData, { recursive: true });

  const receivedPrompts = [];
  const mockLlm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
    receivedPrompts.push(userMsg);
    const reply = receivedPrompts.length === 1 ? '你好！随时直接问我任何代码问题。' : '收到，记住第一轮你说过你好。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '分析用户意图并准备简短回复。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;

  const { server } = await createWorkbenchServer({
    dataDir: tmpData,
    defaultWorkspace: root,
    workspaceDiscoveryOptions: {
      homeDir: path.join(root, 'home'),
      tmpDir: path.join(root, 'ignored-tmp'),
      noisePatterns: [],
      codexHome: '',
      claudeDir: '',
      claudeJsonPath: '',
      geminiDir: '',
      scanRoots: [root],
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const waitUntilDone = async (runId) => {
    for (let i = 0; i < 40; i += 1) {
      const r = await (await fetch(`${base}/api/runs/${runId}`)).json();
      if (r.run.status === 'completed' || r.run.status === 'failed') return r.run;
      await new Promise((res) => setTimeout(res, 50));
    }
    throw new Error('Timed out waiting for chat turn completion');
  };

  try {
    // Register mock provider
    const pRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Mock Chat LLM',
        kind: 'api',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        apiKey: 'sk-chat-test',
        defaultModel: 'mock-chat-1',
        enabled: true,
      }),
    });
    assert.equal(pRes.status, 200);
    const { provider } = await pRes.json();

    // Turn 1: Start natural agent-chat run
    const r1 = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'agent-chat',
        prompt: '你好',
        workspaceDir: root,
        geminiModel: `provider:${provider.id}:mock-chat-1`,
        providerId: provider.id,
        providerModel: 'mock-chat-1',
      }),
    });
    assert.equal(r1.status, 201);
    const { run: created } = await r1.json();
    const afterTurn1 = await waitUntilDone(created.id);

    assert.equal(afterTurn1.mode, 'agent-chat');
    assert.equal(afterTurn1.status, 'completed');
    assert.equal(afterTurn1.gate, null);
    assert.equal(afterTurn1.messages.length, 2);
    assert.equal(afterTurn1.messages[0].role, 'user');
    assert.equal(afterTurn1.messages[0].content, '你好');
    assert.equal(afterTurn1.messages[1].role, 'assistant');
    assert.match(afterTurn1.messages[1].content, /你好/);
    assert.match(afterTurn1.messages[1].thinkingText, /分析用户意图/);
    assert.ok(Array.isArray(afterTurn1.messages[1].trace) && afterTurn1.messages[1].trace.length >= 1);

    // Turn 2: Follow-up in the SAME thread
    const r2 = await fetch(`${base}/api/runs/${created.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: '我刚才说了什么？',
        geminiModel: `provider:${provider.id}:mock-chat-1`,
        providerId: provider.id,
        providerModel: 'mock-chat-1',
      }),
    });
    assert.equal(r2.status, 200);
    const afterTurn2 = await waitUntilDone(created.id);

    assert.equal(afterTurn2.status, 'completed');
    assert.equal(afterTurn2.messages.length, 4);
    assert.equal(afterTurn2.messages[2].content, '我刚才说了什么？');
    assert.match(afterTurn2.messages[3].content, /第一轮/);
    // Verify Turn 2 carried Turn 1 transcript context
    assert.match(receivedPrompts[1], /你好/);
    assert.match(receivedPrompts[1], /我刚才说了什么/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockLlm.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('buildCodexArgs & buildAgyArgs enforce allowCodexNetwork opt-in and safe sandbox bounds', () => {
  // Default: network disabled
  const def = buildCodexArgs({ cwd: '/repo', sandbox: 'workspace-write' });
  assert.equal(def.safeSandbox, 'workspace-write');
  assert.equal(def.enableNetwork, false);
  assert.equal(def.args.includes('sandbox_workspace_write.network_access=true'), false);

  // Explicit opt-in with workspace-write enables network flag
  const optIn = buildCodexArgs({
    cwd: '/repo',
    sandbox: 'workspace-write',
    allowCodexNetwork: true,
    model: 'gpt-5-codex',
    reasoningEffort: 'xhigh',
  });
  assert.equal(optIn.safeSandbox, 'workspace-write');
  assert.equal(optIn.enableNetwork, true);
  const netIdx = optIn.args.indexOf('sandbox_workspace_write.network_access=true');
  assert.ok(netIdx > 0 && optIn.args[netIdx - 1] === '-c');

  // Resume also carries sandbox_mode and opt-in network flag
  const resumed = buildCodexArgs({
    cwd: '/repo',
    sandbox: 'workspace-write',
    allowCodexNetwork: true,
    resumeThreadId: 'thr_abc123',
  });
  assert.equal(resumed.args[0], 'exec');
  assert.equal(resumed.args[1], 'resume');
  assert.equal(resumed.args[2], 'thr_abc123');
  assert.equal(resumed.enableNetwork, true);
  assert.ok(resumed.args.includes('sandbox_mode="workspace-write"'));
  assert.ok(resumed.args.includes('sandbox_workspace_write.network_access=true'));

  // read-only (e.g. Pre-CI review) MUST stay offline even when allowCodexNetwork is true
  const ro = buildCodexArgs({
    cwd: '/repo',
    sandbox: 'read-only',
    allowCodexNetwork: true,
  });
  assert.equal(ro.safeSandbox, 'read-only');
  assert.equal(ro.enableNetwork, false);
  assert.equal(ro.args.includes('sandbox_workspace_write.network_access=true'), false);

  // Dangerous sandbox values are clamped to workspace-write
  const clamped = buildCodexArgs({
    cwd: '/repo',
    sandbox: 'danger-full-access',
    allowCodexNetwork: false,
  });
  assert.equal(clamped.safeSandbox, 'workspace-write');
  assert.equal(clamped.enableNetwork, false);

  // buildAgyArgs guards leading hyphen prompt
  const agyArgs = buildAgyArgs({ prompt: '--dangerous-flag', model: 'gemini-4-neon-high', mode: 'plan' });
  assert.ok(agyArgs.includes('--print= --dangerous-flag'));
});

test('Windows .cmd shim execution preserves special arguments and prevents cmd.exe shell injection', async (t) => {
  const line = buildWindowsCmdLine('C:\\Program Files\\shim.cmd', ['hello "x & echo INJECTED"']);
  assert.ok(line.startsWith('"') && line.endsWith('"'));
  assert.ok(line.includes('^^^&'), 'cmd.exe metacharacters should be double caret-escaped');

  if (process.platform !== 'win32') {
    t.skip('Windows-only live .cmd execution check');
    return;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-cmd-sec-'));
  const jsPath = path.join(tmpDir, 'echo-argv.mjs');
  const cmdPath = path.join(tmpDir, 'space shim.cmd');
  const markerFile = path.join(tmpDir, 'should-not-exist.txt');

  try {
    await fs.writeFile(jsPath, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
    await fs.writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');

    const argv = [
      '--version',
      'a & b',
      `hello "x & echo PWNED > ${markerFile}"`,
      '%USERNAME% | 中文 "引号" < >',
    ];
    const { stdout } = await execCliFile(cmdPath, argv, { timeout: 8000 });
    const roundtripped = JSON.parse(stdout.trim());
    assert.deepEqual(roundtripped, argv);

    const markerExists = await fs.access(markerFile).then(() => true).catch(() => false);
    assert.equal(markerExists, false, 'Shell redirection inside quoted arg must never execute');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('RunStore recovers interrupted messages/traces on init, flushes atomically, and prevents SSE leaks', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-store-test-'));
  try {
    const stuckRuns = [
      {
        id: 'run_stuck_1',
        mode: 'agent-chat',
        title: 'Crash recovery test',
        workspaceDir: tmpDir,
        status: 'running',
        gate: { type: 'plan_approval', title: 'Pending' },
        gemini: { status: 'running' },
        codex: { status: 'running' },
        messages: [
          { id: 'u1', role: 'user', status: 'done', content: 'hi' },
          {
            id: 'a1',
            role: 'assistant',
            status: 'running',
            liveStep: 'Executing tool...',
            content: '',
            trace: [
              { id: 't1', kind: 'tool', title: 'Read file', status: 'done' },
              { id: 't2', kind: 'tool', title: 'Run test', status: 'running' },
            ],
          },
        ],
        createdAt: '2026-11-24T00:00:00.000Z',
        updatedAt: '2026-11-24T00:00:00.000Z',
      },
    ];
    await fs.writeFile(path.join(tmpDir, 'runs.json'), JSON.stringify(stuckRuns, null, 2), 'utf8');

    const store = new RunStore(tmpDir);
    await store.init();

    const recovered = store.get('run_stuck_1');
    assert.ok(recovered);
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.gate, null);
    assert.equal(recovered.gemini.status, 'interrupted');
    assert.equal(recovered.codex.status, 'interrupted');
    assert.ok(Array.isArray(recovered.events));
    assert.equal(recovered.messages[1].status, 'interrupted');
    assert.equal(recovered.messages[1].liveStep, null);
    assert.ok(recovered.messages[1].error);
    assert.equal(recovered.messages[1].trace[0].status, 'done');
    assert.equal(recovered.messages[1].trace[1].status, 'error');

    // Rapid concurrent mutations + serialized flush leave clean JSON and zero leftover .tmp files
    for (let i = 0; i < 15; i += 1) {
      store.update('run_stuck_1', (r) => {
        r.title = `Batch title #${i}`;
      });
    }
    await store.flush();

    const files = await fs.readdir(tmpDir);
    assert.equal(files.some((f) => f.endsWith('.tmp')), false, 'No orphaned .tmp files after flush');
    const persisted = JSON.parse(await fs.readFile(path.join(tmpDir, 'runs.json'), 'utf8'));
    assert.equal(persisted[0].title, 'Batch title #14');
    assert.equal(persisted[0].status, 'interrupted');

    // SSE subscriber cleanup & write-after-end safety
    const makeFakeRes = () => {
      const ee = new EventEmitter();
      ee.writable = true;
      ee.writableEnded = false;
      ee.destroyed = false;
      ee.closed = false;
      ee.writes = [];
      ee.write = (chunk) => {
        if (ee.writableEnded || ee.destroyed) throw new Error('write after end');
        ee.writes.push(chunk);
        return true;
      };
      ee.end = () => {
        ee.writableEnded = true;
        ee.writable = false;
        ee.emit('close');
      };
      return ee;
    };

    const runSub = makeFakeRes();
    const globalSub = makeFakeRes();
    store.subscribe('run_stuck_1', runSub);
    store.subscribeGlobal(globalSub);
    assert.equal(store.subscribers.get('run_stuck_1')?.size, 1);
    assert.equal(store.globalSubscribers.size, 1);

    // Emit when writable works, then remove() cleanly ends & detaches subscriber
    store.emit('run_stuck_1', 'ping', { ok: true });
    assert.equal(runSub.writes.length, 1);
    store.remove('run_stuck_1');
    assert.equal(runSub.writableEnded, true);
    assert.equal(store.subscribers.has('run_stuck_1'), false);

    // Emitting after stream ended never throws and prunes dead global subscriber
    globalSub.writableEnded = true;
    store.broadcastGlobal('run_updated', { id: 'x' });
    assert.equal(store.globalSubscribers.size, 0);

    store.dispose();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Orchestrator wires allowCodexNetwork, enforces cancelRun generation guards, and resolves gate aborts accurately', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-orch-guard-'));
  const store = new RunStore(tmpDir);
  await store.init();
  const orch = new Orchestrator(store);

  try {
    // Reject invalid mode with ValidationError (400)
    await assert.rejects(
      () => orch.startRun({ mode: 'invalid-mode', prompt: 'hello', workspaceDir: tmpDir }),
      (err) => err instanceof ValidationError && err.statusCode === 400
    );

    // Seed an active run and test cancelRun() + generation invalidation
    const runId = 'run_cancel_guard';
    store.create({
      id: runId,
      mode: 'agent-chat',
      title: 'Cancel test',
      workspaceDir: tmpDir,
      effectiveWorkDir: tmpDir,
      isGitRepo: false,
      status: 'running',
      activeStage: 'chat',
      config: { sandbox: 'workspace-write', allowCodexNetwork: true },
      gate: null,
      gemini: { status: 'idle' },
      codex: { status: 'running', threadId: 'thr_live_1' },
      metrics: { totalDurationMs: 0, geminiTokens: 0, codexTokens: 0 },
      messages: [
        {
          id: 'asst_1',
          role: 'assistant',
          status: 'running',
          liveStep: 'Running command',
          trace: [{ id: 'cmd_1', kind: 'tool', title: 'git status', status: 'running' }],
        },
      ],
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const gen = orch.nextGeneration(runId);
    let aborted = false;
    assert.equal(orch.setActiveProcess(runId, { abort: () => { aborted = true; } }, gen), true);
    assert.equal(orch.isExecutionActive(runId, gen), true);

    assert.equal(orch.cancelRun(runId), true);
    assert.equal(aborted, true);
    assert.equal(orch.isExecutionActive(runId, gen), false);

    // Late process registration with stale generation must be rejected and aborted immediately
    let lateAborted = false;
    assert.equal(orch.setActiveProcess(runId, { abort: () => { lateAborted = true; } }, gen), false);
    assert.equal(lateAborted, true);

    const afterCancel = store.get(runId);
    assert.equal(afterCancel.status, 'cancelled');
    assert.equal(afterCancel.codex.status, 'cancelled');
    assert.equal(afterCancel.messages[0].status, 'cancelled');
    assert.equal(afterCancel.messages[0].liveStep, null);
    assert.equal(afterCancel.messages[0].trace[0].status, 'cancelled');
    // Cancelling an already-terminal run returns false
    assert.equal(orch.cancelRun(runId), false);

    // resolveGate('abort') distinguishes plan_approval -> cancelled vs review_escalation -> blocked
    const gatePlanId = 'run_gate_plan';
    store.create({
      id: gatePlanId,
      mode: 'full-pipeline',
      title: 'Gate plan abort',
      workspaceDir: tmpDir,
      status: 'running',
      gate: null,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const planGen = orch.nextGeneration(gatePlanId);
    const planGatePromise = orch.waitForHumanGate(gatePlanId, { type: 'plan_approval', message: 'approve?' }, planGen);
    assert.equal(store.get(gatePlanId).status, 'awaiting_approval');
    assert.equal(orch.resolveGate(gatePlanId, { action: 'abort' }), true);
    assert.deepEqual(await planGatePromise, { action: 'abort' });
    assert.equal(store.get(gatePlanId).status, 'cancelled');
    assert.equal(store.get(gatePlanId).gate, null);

    const gateRevId = 'run_gate_rev';
    store.create({
      id: gateRevId,
      mode: 'full-pipeline',
      title: 'Gate review abort',
      workspaceDir: tmpDir,
      status: 'running',
      gate: null,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const revGen = orch.nextGeneration(gateRevId);
    const revGatePromise = orch.waitForHumanGate(gateRevId, { type: 'review_escalation', message: 'blocked' }, revGen);
    assert.equal(orch.resolveGate(gateRevId, { action: 'abort' }), true);
    assert.deepEqual(await revGatePromise, { action: 'abort' });
    assert.equal(store.get(gateRevId).status, 'blocked');
    assert.equal(store.get(gateRevId).gate, null);
  } finally {
    store.dispose();
    orch.shutdown();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Server hardens media suffix ranges, non-object JSON bodies, gate action validation, and ProviderStore corruption backup', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-hardening-'));
  const tmpData = path.join(root, 'data');
  const wsDir = path.join(root, 'workspace');
  await Promise.all([fs.mkdir(tmpData, { recursive: true }), fs.mkdir(wsDir, { recursive: true })]);

  // Pre-seed a corrupt providers.json to verify backup preservation on init()
  await fs.writeFile(path.join(tmpData, 'providers.json'), '{not-valid-json', 'utf8');
  const pStore = new ProviderStore(tmpData);
  await pStore.init();
  const dataFiles = await fs.readdir(tmpData);
  assert.ok(dataFiles.some((f) => f.startsWith('providers.json.corrupt.') && f.endsWith('.bak')));

  // Short secrets <= 4 chars must be completely masked
  assert.equal(maskSecret('ab'), '••••');
  assert.equal(maskSecret('1234'), '••••');

  // Anthropic message_start usage parsing
  const anthStart = parseAnthropicSseChunk(JSON.stringify({
    type: 'message_start',
    message: { usage: { input_tokens: 42 } },
  }));
  assert.equal(anthStart.usage?.input_tokens, 42);

  // Create a dummy PNG file inside wsDir for range & header checks
  const mediaBytes = Buffer.from('0123456789ABCDEF');
  await fs.writeFile(path.join(wsDir, 'sample.png'), mediaBytes);

  const { server, store } = await createWorkbenchServer({ dataDir: tmpData, defaultWorkspace: wsDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Non-object JSON body -> 400
    const arrRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '["not-an-object"]',
    });
    assert.equal(arrRes.status, 400);

    // Invalid gate action -> 400
    store.create({
      id: 'run_gate_val',
      mode: 'full-pipeline',
      title: 'Gate action check',
      workspaceDir: wsDir,
      status: 'awaiting_approval',
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const badGate = await fetch(`${base}/api/runs/run_gate_val/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'drop_table' }),
    });
    assert.equal(badGate.status, 400);

    // Media null byte -> 400, traversal -> 403
    const nullMedia = await fetch(`${base}/api/workspace/media?dir=${encodeURIComponent(wsDir)}&file=sample.png%00.jpg`);
    assert.equal(nullMedia.status, 400);
    const escMedia = await fetch(`${base}/api/workspace/media?dir=${encodeURIComponent(wsDir)}&file=../outside.png`);
    assert.equal(escMedia.status, 403);

    // Media invalid range bytes=- -> 416
    const badRange = await fetch(`${base}/api/workspace/media?dir=${encodeURIComponent(wsDir)}&file=sample.png`, {
      headers: { Range: 'bytes=-' },
    });
    assert.equal(badRange.status, 416);

    // RFC 9110 suffix range bytes=-4 -> 206 with last 4 bytes and nosniff
    const suffixRange = await fetch(`${base}/api/workspace/media?dir=${encodeURIComponent(wsDir)}&file=sample.png`, {
      headers: { Range: 'bytes=-4' },
    });
    assert.equal(suffixRange.status, 206);
    assert.equal(suffixRange.headers.get('content-range'), 'bytes 12-15/16');
    assert.equal(suffixRange.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await suffixRange.text(), 'CDEF');

    // Verify allowCodexNetwork plumbing through POST /api/runs and POST /api/runs/:id/message without spawning external CLIs
    const mockLlm = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
    try {
      const pRes = await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Mock Net Flag Provider',
          kind: 'api',
          protocol: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${mockLlm.address().port}/v1`,
          apiKey: 'sk-test-1234',
          defaultModel: 'mock-1',
          enabled: true,
        }),
      });
      const { provider } = await pRes.json();

      const netRunRes = await fetch(`${base}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'agent-chat',
          prompt: 'turn 1',
          workspaceDir: wsDir,
          geminiModel: `provider:${provider.id}:mock-1`,
          allowCodexNetwork: true,
        }),
      });
      assert.equal(netRunRes.status, 201);
      const { run: createdNet } = await netRunRes.json();
      assert.equal(createdNet.config.allowCodexNetwork, true);

      // Wait for turn 1 to finish before continuing chat with allowCodexNetwork: false
      for (let i = 0; i < 40; i += 1) {
        const latest = await (await fetch(`${base}/api/runs/${createdNet.id}`)).json();
        if (latest.run.status === 'completed' || latest.run.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 30));
      }

      const contRes = await fetch(`${base}/api/runs/${createdNet.id}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'turn 2',
          geminiModel: `provider:${provider.id}:mock-1`,
          allowCodexNetwork: false,
        }),
      });
      assert.equal(contRes.status, 200);
      const { run: updatedNet } = await contRes.json();
      assert.equal(updatedNet.config.allowCodexNetwork, false);

      for (let i = 0; i < 40; i += 1) {
        const latest = await (await fetch(`${base}/api/runs/${createdNet.id}`)).json();
        if (latest.run.status === 'completed' || latest.run.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await fetch(`${base}/api/runs/${createdNet.id}`, { method: 'DELETE' });
    } finally {
      await new Promise((resolve) => mockLlm.close(resolve));
    }
  } finally {
    await store.flush();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('workspace helpers handle Chinese/space filenames, unborn repos, and guarded worktree removal', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-ws-edge-'));
  const repoDir = path.join(root, '中文 工程目录');
  try {
    await fs.mkdir(repoDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir, windowsHide: true });

    // Unborn repo (no commits yet) must cleanly refuse managed worktree creation
    const wtUnborn = await createManagedWorktree(repoDir, 'unborn_1');
    assert.equal(wtUnborn.ok, false);
    assert.match(wtUnborn.error || '', /首次提交/);

    // Untracked Chinese/space file & binary file in unborn repo
    await fs.writeFile(path.join(repoDir, '设计 说明.md'), '# 测试\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const info = await inspectWorkspace(repoDir);
    assert.equal(info.ok, true);
    assert.equal(info.isGitRepo, true);
    assert.ok(info.changedFiles.some((f) => f.file === '设计 说明.md'));

    const diffInfo = await getWorkspaceDiff(repoDir);
    assert.equal(diffInfo.ok, true);
    assert.match(diffInfo.diff, /设计 说明\.md/);
    assert.doesNotMatch(diffInfo.diff, /blob\.bin/, 'Binary NUL files should be skipped in untracked diffs');

    // removeManagedWorktree refuses unmanaged directories outside os.tmpdir()/conduit-wt-*
    const refused = await removeManagedWorktree(repoDir, repoDir);
    assert.equal(refused.ok, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('in-place session resume continues codex-exec and interrupted pipeline runs in the same thread and honors timeoutPolicy', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-resume-inplace-'));
  const tmpData = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  await fs.mkdir(wsDir, { recursive: true });

  const mockLlm = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'resumed-in-place-ok' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));

  const { server, store, orchestrator } = await createWorkbenchServer({ dataDir: tmpData, defaultWorkspace: wsDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Verify timeoutPolicy defaults to unlimited (0ms) and supports explicit modes
    assert.deepEqual(orchestrator.resolveTimeoutPolicy('none'), { timeoutMs: 0, idleTimeoutMs: 0 });
    assert.deepEqual(orchestrator.resolveTimeoutPolicy(''), { timeoutMs: 0, idleTimeoutMs: 0 });
    assert.deepEqual(orchestrator.resolveTimeoutPolicy('idle-10m'), { timeoutMs: 0, idleTimeoutMs: 600_000 });
    assert.deepEqual(orchestrator.resolveTimeoutPolicy('max-15m'), { timeoutMs: 900_000, idleTimeoutMs: 0 });
    assert.deepEqual(orchestrator.resolveTimeoutPolicy('max-30m'), { timeoutMs: 1_800_000, idleTimeoutMs: 0 });

    // Create mock provider for deterministic in-place execution
    const pRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Resume Mock Provider',
        kind: 'api',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${mockLlm.address().port}/v1`,
        apiKey: 'sk-resume-1234',
        defaultModel: 'mock-r',
        enabled: true,
      }),
    });
    assert.equal(pRes.status, 200);
    const { provider } = await pRes.json();

    // Seed an interrupted full-pipeline run (with existing planText & codex threadId)
    store.create({
      id: 'run_pipe_interrupted',
      mode: 'full-pipeline',
      title: '被中断的全链路任务',
      prompt: '检查 PR 代码是否有 bug',
      workspaceDir: wsDir,
      effectiveWorkDir: wsDir,
      isGitRepo: false,
      status: 'interrupted',
      activeStage: 'interrupted',
      config: { geminiModel: 'gemini-4-neon-high', codexModel: '', sandbox: 'workspace-write', timeoutMode: 'none' },
      gemini: { status: 'done', planText: '初始架构方案保留', summaryText: '', copyText: '', durationMs: 1200, error: null },
      codex: { status: 'failed', threadId: '01a2104b-5ddd-7e90-95a4-da2d025a0a31', execText: '部分执行结果', diff: '', diffStat: '', durationMs: 300000, error: '已中断' },
      metrics: { geminiTokens: 100, codexTokens: 200, totalDurationMs: 301200 },
      messages: [],
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const beforeList = await (await fetch(`${base}/api/runs`)).json();
    assert.equal(beforeList.runs.length, 1);

    // Continue in place via POST /api/runs/:id/message (must NOT open a second run!)
    const contRes = await fetch(`${base}/api/runs/run_pipe_interrupted/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: '请从中断处继续完成',
        geminiModel: `provider:${provider.id}:mock-r`,
        timeoutMode: 'idle-10m',
      }),
    });
    assert.equal(contRes.status, 200);
    const { run: resumed } = await contRes.json();
    assert.equal(resumed.id, 'run_pipe_interrupted');
    assert.equal(resumed.config.timeoutMode, 'idle-10m');

    // Wait for follow-up turn to complete
    let latest = null;
    for (let i = 0; i < 40; i += 1) {
      latest = (await (await fetch(`${base}/api/runs/run_pipe_interrupted`)).json()).run;
      if (latest.status === 'completed' || latest.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(latest.status, 'completed');
    assert.equal(latest.gemini.planText, '初始架构方案保留', 'Original planText must remain intact');
    assert.equal(latest.codex.execText, '部分执行结果', 'Original codex.execText must remain intact');
    assert.equal(latest.messages.length, 2, 'User + assistant follow-up messages appended in place');
    assert.equal(latest.messages[1].content, 'resumed-in-place-ok');

    // Verify sidebar run count did NOT grow!
    const afterList = await (await fetch(`${base}/api/runs`)).json();
    assert.equal(afterList.runs.length, 1, 'In-place resume must never create a duplicate thread');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockLlm.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('POST /api/canvas/node-run enforces validation/CSRF and executes summary-card with any selected model', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-canvas-summary-'));
  const tmpData = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  await fs.mkdir(wsDir, { recursive: true });

  const mockLlm = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '### 最终结论\n测试全部通过。\n\n### 给你复述一遍\n- 已完成验证。' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));

  const { server } = await createWorkbenchServer({ dataDir: tmpData, defaultWorkspace: wsDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Reject empty prompt -> 400
    const emptyRes = await fetch(`${base}/api/canvas/node-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeKind: 'summary-card', prompt: '   ' }),
    });
    assert.equal(emptyRes.status, 400);

    // Reject cross-site Origin -> 403
    const csrfRes = await fetch(`${base}/api/canvas/node-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ nodeKind: 'summary-card', prompt: 'summarize' }),
    });
    assert.equal(csrfRes.status, 403);

    // Create mock external API provider and execute summary-card using provider:<id>:<model>
    const pRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Summary Mock API',
        kind: 'api',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${mockLlm.address().port}/v1`,
        apiKey: 'sk-summary-9999',
        defaultModel: 'summary-v1',
        enabled: true,
      }),
    });
    assert.equal(pRes.status, 200);
    const { provider } = await pRes.json();

    const runRes = await fetch(`${base}/api/canvas/node-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeKind: 'summary-card',
        nodeTitle: '画布卡片总结框',
        model: `provider:${provider.id}:summary-v1`,
        prompt: '总结最终结论并复述',
        cwd: wsDir,
      }),
    });
    assert.equal(runRes.status, 200);
    const body = await runRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.engine, 'Summary Mock API');
    assert.equal(body.model, 'summary-v1');
    assert.match(body.text, /最终结论/);
    assert.match(body.text, /给你复述一遍/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockLlm.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ComfyUI-style workflow persistence (/api/workflows) saves drafts, named workflows, renames, deletes, and survives restart', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-workflows-api-'));
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  await fs.mkdir(wsDir, { recursive: true });

  const sampleGraph = {
    nodes: [
      {
        id: 'n-plan',
        kind: 'gemini-plan',
        title: '需求分析',
        subtitle: '理清范围',
        prompt: '先分析现有登录逻辑',
        model: 'gemini-4-neon-high',
        x: 60,
        y: 120,
        w: 296,
        status: 'completed',
        outputMd: '已定位 auth.mjs 边界',
      },
      {
        id: 'n-summary',
        kind: 'summary-card',
        title: '画布卡片总结框',
        subtitle: '输出结论与复述',
        prompt: '用大白话复述核心结论',
        model: 'codex:default',
        x: 460,
        y: 120,
        w: 368,
        status: 'completed',
        outputMd: '### 最终结论\n已完成分析。',
      },
    ],
    edges: [{ id: 'e-1', source: 'n-plan', target: 'n-summary' }],
    groups: [],
  };

  let srv1 = null;
  let srv2 = null;
  try {
    const inst1 = await createWorkbenchServer({ dataDir, defaultWorkspace: wsDir });
    srv1 = inst1.server;
    await new Promise((resolve) => srv1.listen(0, '127.0.0.1', resolve));
    const base1 = `http://127.0.0.1:${srv1.address().port}`;

    // 1. Initial empty state
    const initRes = await fetch(`${base1}/api/workflows`);
    assert.equal(initRes.status, 200);
    const initData = await initRes.json();
    assert.equal(initData.draft, null);
    assert.deepEqual(initData.workflows, []);

    // 2. Reject invalid empty graph (400) & cross-site origin (403)
    const badRes = await fetch(`${base1}/api/workflows/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ graph: { nodes: [] } }),
    });
    assert.equal(badRes.status, 400);

    const csrfRes = await fetch(`${base1}/api/workflows/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ graph: sampleGraph }),
    });
    assert.equal(csrfRes.status, 403);

    // 3. Auto-save draft including node outputs & viewport
    const draftRes = await fetch(`${base1}/api/workflows/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '登录排查草稿',
        graph: sampleGraph,
        viewport: { panX: 120, panY: 88, zoom: 0.92 },
        lastTaskPrompt: '检查登录超时问题',
      }),
    });
    assert.equal(draftRes.status, 200);
    const draftJson = await draftRes.json();
    assert.equal(draftJson.ok, true);

    // 4. Save named workflow, then rename it
    const saveRes = await fetch(`${base1}/api/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '我的 ComfyUI 流程',
        graph: sampleGraph,
        viewport: { panX: 120, panY: 88, zoom: 0.92 },
        lastTaskPrompt: '检查登录超时问题',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.workflows.length, 1);
    const wfId = saved.workflow.id;
    assert.equal(saved.workflow.name, '我的 ComfyUI 流程');

    const renameRes = await fetch(`${base1}/api/workflows/${encodeURIComponent(wfId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '登录修复标准流' }),
    });
    assert.equal(renameRes.status, 200);
    const renamed = await renameRes.json();
    assert.equal(renamed.workflow.name, '登录修复标准流');

    await inst1.workflowStore.flush();
    await new Promise((resolve) => srv1.close(resolve));
    srv1 = null;

    // 5. Cold restart with a brand new server instance -> verify 100% persistence on disk!
    const inst2 = await createWorkbenchServer({ dataDir, defaultWorkspace: wsDir });
    srv2 = inst2.server;
    await new Promise((resolve) => srv2.listen(0, '127.0.0.1', resolve));
    const base2 = `http://127.0.0.1:${srv2.address().port}`;

    const afterRestart = await (await fetch(`${base2}/api/workflows`)).json();
    assert.equal(afterRestart.activeWorkflowId, wfId);
    assert.equal(afterRestart.workflows.length, 1);
    assert.equal(afterRestart.workflows[0].name, '登录修复标准流');
    assert.equal(afterRestart.workflows[0].graph.nodes[0].outputMd, '已定位 auth.mjs 边界');
    assert.equal(afterRestart.workflows[0].graph.nodes[1].model, 'codex:default');
    assert.equal(afterRestart.draft.viewport.zoom, 0.92);
    assert.equal(afterRestart.draft.lastTaskPrompt, '检查登录超时问题');

    // 6. Delete workflow cleanly
    const delRes = await fetch(`${base2}/api/workflows/${encodeURIComponent(wfId)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const afterDel = await delRes.json();
    assert.equal(afterDel.workflows.length, 0);
    assert.equal(afterDel.activeWorkflowId, null);
  } finally {
    if (srv1) await new Promise((resolve) => srv1.close(resolve));
    if (srv2) await new Promise((resolve) => srv2.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Mid-run interrupt & live goal modification (/api/runs/:id/steer) supports both immediate interrupt and next-step queue', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-steer-test-'));
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  await fs.mkdir(wsDir, { recursive: true });

  // Controllable mock LLM server that delays responses containing "SLOW" so we can steer mid-flight!
  const seenPrompts = [];
  const pendingSlowTimers = [];
  const mockLlm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
    seenPrompts.push(lastUser);

    const isSlow = /SLOW_TASK/i.test(lastUser);
    const sendReply = () => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const tag = /NEW_GOAL_INTERRUPT/i.test(lastUser)
        ? '已按打断后的新目标完成'
        : /QUEUED_GOAL_NEXT/i.test(lastUser)
          ? '已按排队的新目标完成'
          : '初始慢速任务完成';
      res.end(JSON.stringify({
        choices: [{ message: { content: tag } }],
        usage: { total_tokens: 42 },
      }));
    };

    if (isSlow) {
      const t = setTimeout(sendReply, 550);
      pendingSlowTimers.push(t);
      req.on('close', () => clearTimeout(t));
    } else {
      sendReply();
    }
  });
  await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));

  const { server, store, orchestrator } = await createWorkbenchServer({ dataDir, defaultWorkspace: wsDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const waitUntil = async (fn, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 35));
    }
    throw new Error('waitUntil timed out');
  };

  try {
    // 1. Register mock OpenAI-compatible provider
    const pRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Steer Mock API',
        kind: 'api',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${mockLlm.address().port}/v1`,
        apiKey: 'sk-steer-1234',
        defaultModel: 'steer-v1',
        enabled: true,
      }),
    });
    assert.equal(pRes.status, 200);
    const { provider } = await pRes.json();
    const modelRef = `provider:${provider.id}:steer-v1`;

    // 2. Start slow run & test strategy: 'interrupt'
    const start1 = await (await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'agent-chat',
        prompt: 'SLOW_TASK 原始慢速目标',
        workspaceDir: wsDir,
        geminiModel: modelRef,
      }),
    })).json();
    const runId1 = start1.run.id;

    // Wait briefly so request is actively in-flight
    await new Promise((r) => setTimeout(r, 90));

    // Reject empty steer (400) & cross-site CSRF (403)
    const emptySteer = await fetch(`${base}/api/runs/${runId1}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '   ' }),
    });
    assert.equal(emptySteer.status, 400);

    const csrfSteer = await fetch(`${base}/api/runs/${runId1}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ prompt: 'hijack' }),
    });
    assert.equal(csrfSteer.status, 403);

    // Immediately interrupt & pivot to NEW_GOAL_INTERRUPT
    const intRes = await fetch(`${base}/api/runs/${runId1}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'NEW_GOAL_INTERRUPT 改成新目标',
        strategy: 'interrupt',
        geminiModel: modelRef,
      }),
    });
    assert.equal(intRes.status, 200);
    const intJson = await intRes.json();
    assert.equal(intJson.action, 'interrupted');

    const finalRun1 = await waitUntil(async () => {
      const { run } = await (await fetch(`${base}/api/runs/${runId1}`)).json();
      return run.status === 'completed' ? run : null;
    });
    assert.equal(finalRun1.goalHistory.length, 1);
    assert.equal(finalRun1.goalHistory[0].strategy, 'interrupt');
    assert.equal(finalRun1.messages.some((m) => m.role === 'assistant' && m.interruptedBySteer === true), true);
    assert.equal(finalRun1.messages.some((m) => m.role === 'user' && m.steered === true), true);
    const lastAsst1 = [...finalRun1.messages].reverse().find((m) => m.role === 'assistant');
    assert.match(lastAsst1.content, /已按打断后的新目标完成/);

    // 3. Start second slow run & test strategy: 'next-step' queue + DELETE cancel + re-queue auto-execution
    const start2 = await (await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'agent-chat',
        prompt: 'SLOW_TASK 队列测试原始目标',
        workspaceDir: wsDir,
        geminiModel: modelRef,
      }),
    })).json();
    const runId2 = start2.run.id;
    await new Promise((r) => setTimeout(r, 80));

    // Queue a goal then cancel it via DELETE
    const q1 = await (await fetch(`${base}/api/runs/${runId2}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '临时取消的目标', strategy: 'next-step', geminiModel: modelRef }),
    })).json();
    assert.equal(q1.action, 'queued');
    assert.ok(q1.run.pendingSteer);

    const delQ = await (await fetch(`${base}/api/runs/${runId2}/steer`, { method: 'DELETE' })).json();
    assert.equal(delQ.ok, true);
    assert.equal(delQ.run.pendingSteer, null);

    // Queue final goal for next-step execution
    const q2 = await (await fetch(`${base}/api/runs/${runId2}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'QUEUED_GOAL_NEXT 排队自动接力目标', strategy: 'next-step', geminiModel: modelRef }),
    })).json();
    assert.equal(q2.action, 'queued');

    // Wait until BOTH initial slow turn AND auto-chained queued turn finish!
    const finalRun2 = await waitUntil(async () => {
      const { run } = await (await fetch(`${base}/api/runs/${runId2}`)).json();
      const doneAssts = (run.messages || []).filter((m) => m.role === 'assistant' && m.status === 'done');
      return run.status === 'completed' && doneAssts.length >= 2 ? run : null;
    }, 5000);
    assert.equal(finalRun2.pendingSteer, null);
    assert.equal(finalRun2.goalHistory.length, 1);
    assert.equal(finalRun2.goalHistory[0].strategy, 'next-step');
    const assts2 = finalRun2.messages.filter((m) => m.role === 'assistant');
    assert.match(assts2[0].content, /初始慢速任务完成/);
    assert.match(assts2[1].content, /已按排队的新目标完成/);
  } finally {
    pendingSlowTimers.forEach((t) => clearTimeout(t));
    orchestrator.shutdown();
    await store.flush();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockLlm.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('parseReviewVerdict enforces fail-closed on empty, unmarked, malformed, or contradictory verdicts', () => {
  const emptyVerdict = parseReviewVerdict('');
  assert.equal(emptyVerdict.passed, false);
  assert.equal(emptyVerdict.unverified, true);
  assert.equal(emptyVerdict.blocking.length, 1);

  const unmarkedProse = parseReviewVerdict('代码整体结构清晰，没有明显问题，可以直接上线。');
  assert.equal(unmarkedProse.passed, false);
  assert.equal(unmarkedProse.unverified, true);

  const truncatedJson = parseReviewVerdict('```json\n{"passed": true, "summary": "ok", "blocking":');
  assert.equal(truncatedJson.passed, false);
  assert.equal(truncatedJson.unverified, true);

  const contradictory = parseReviewVerdict(
    '```json\n{"passed": true, "summary": "存在高危注入", "blocking": ["[db.mjs:19] SQL 拼接注入"]}\n```'
  );
  assert.equal(contradictory.passed, false);
  assert.equal(contradictory.blocking.length, 1);

  const nonBooleanPass = parseReviewVerdict('```json\n{"passed": "false", "blocking": []}\n```');
  assert.equal(nonBooleanPass.passed, false);
  assert.equal(nonBooleanPass.unverified, true);

  const nonArrayBlocking = parseReviewVerdict('```json\n{"passed": true, "blocking": "[db.mjs:1] SQLi"}\n```');
  assert.equal(nonArrayBlocking.passed, false);
  assert.equal(nonArrayBlocking.unverified, true);

  const inlinePassProse = parseReviewVerdict('Cannot emit VERDICT: PASS until the race condition is fixed.');
  assert.equal(inlinePassProse.passed, false);
  assert.equal(inlinePassProse.unverified, true);

  const quotedThenTruncated = parseReviewVerdict(
    'Example:\n```json\n{"passed": true, "blocking": []}\n```\nActual:\n```json\n{"passed": false, "blocking": ["bug"'
  );
  assert.equal(quotedThenTruncated.passed, false);
  assert.equal(quotedThenTruncated.unverified, true);

  const trailingBlockOverride = parseReviewVerdict(
    '```json\n{"passed": true, "blocking": []}\n```\nVERDICT: BLOCK\n- [BLOCKING] Missed regression'
  );
  assert.equal(trailingBlockOverride.passed, false);
  assert.equal(trailingBlockOverride.blocking.length, 1);
});

test('Server enforces session token auth, loopback Host anti-rebinding, GET Sec-Fetch-Site, CSP, and gateId lock', async () => {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-sec-auth-'));
  const { server, store, orchestrator, sessionToken } = await createWorkbenchServer({
    dataDir: tmpData,
    requireSessionToken: true,
    disableLocalProbe: true,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    assert.equal(sessionToken.length, 64);

    // 1. Entry HTML (and case-insensitive /Index.html) sets CSP, port-scoped HttpOnly SameSite=Strict cookie, and meta token
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /frame-src 'self' http: https: data: blob:/);
    const setCookie = htmlRes.headers.get('set-cookie') || '';
    assert.match(setCookie, new RegExp(`tenon_sid_${port}=${sessionToken}`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const htmlBody = await htmlRes.text();
    assert.match(htmlBody, new RegExp(`<meta name="tenon-session-token" content="${sessionToken}"`));

    const upperHtmlRes = await fetch(`${base}/Index.html`);
    assert.equal(upperHtmlRes.status, 200);
    assert.match(upperHtmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);

    // 2. Unauthenticated or wrong-token API calls get 401
    const unauth = await fetch(`${base}/api/runs`);
    assert.equal(unauth.status, 401);
    const badTok = await fetch(`${base}/api/runs`, {
      headers: { 'X-Tenon-Token': '0'.repeat(64) },
    });
    assert.equal(badTok.status, 401);

    // 3. Valid X-Tenon-Token or port-scoped SameSite cookie succeeds (even if another port's tenon_sid_9999 is present)
    const okHeader = await fetch(`${base}/api/runs`, {
      headers: { 'X-Tenon-Token': sessionToken },
    });
    assert.equal(okHeader.status, 200);

    const sseCtrl = new AbortController();
    const okCookieSse = await fetch(`${base}/api/events`, {
      headers: { Cookie: `tenon_sid_9999=otherport; tenon_sid_${port}=${sessionToken}` },
      signal: sseCtrl.signal,
    });
    assert.equal(okCookieSse.status, 200);
    sseCtrl.abort();

    // 4. DNS rebinding & Host userinfo bypass attempts are rejected with 403 even if token is present
    for (const badHost of ['evil-rebind.example.com', 'evil.example.com@127.0.0.1']) {
      const rebindStatus = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/runs',
            method: 'GET',
            headers: {
              Host: badHost,
              'X-Tenon-Token': sessionToken,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(rebindStatus, 403);
    }

    // 5. Cross-site Sec-Fetch-Site and cross-port Origin on GET /api/* are rejected with 403
    const crossGet = await fetch(`${base}/api/runs`, {
      headers: {
        'X-Tenon-Token': sessionToken,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(crossGet.status, 403);

    const crossPortOrigin = await fetch(`${base}/api/runs`, {
      headers: {
        'X-Tenon-Token': sessionToken,
        Origin: 'http://127.0.0.1:65001',
      },
    });
    assert.equal(crossPortOrigin.status, 403);

    // 6. Gate concurrency lock rejects stale gateId with 409 without consuming active gate
    const gateRunId = 'run_gate_lock_test';
    store.create({
      id: gateRunId,
      mode: 'full-pipeline',
      title: 'Gate lock test',
      workspaceDir: tmpData,
      status: 'running',
      gate: null,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const gen = orchestrator.nextGeneration(gateRunId);
    const gatePromise = orchestrator.waitForHumanGate(
      gateRunId,
      { type: 'plan_approval', message: '请确认方案' },
      gen
    );
    const activeGate = store.get(gateRunId).gate;
    assert.ok(activeGate?.gateId);

    const staleApprove = await fetch(`${base}/api/runs/${gateRunId}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenon-Token': sessionToken,
      },
      body: JSON.stringify({ action: 'approve', gateId: 'gate_stale_other_tab', spec: 'stale' }),
    });
    assert.equal(staleApprove.status, 409);
    const staleData = await staleApprove.json();
    assert.equal(staleData.code, 'gate_mismatch');
    assert.equal(store.get(gateRunId).status, 'awaiting_approval');

    const validApprove = await fetch(`${base}/api/runs/${gateRunId}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenon-Token': sessionToken,
      },
      body: JSON.stringify({
        action: 'approve',
        gateId: activeGate.gateId,
        revision: activeGate.revision,
        spec: 'verified-spec',
      }),
    });
    assert.equal(validApprove.status, 200);
    const resolvedDecision = await gatePromise;
    assert.equal(resolvedDecision.action, 'approve');
    assert.equal(resolvedDecision.spec, 'verified-spec');
  } finally {
    orchestrator.shutdown();
    await store.flush();
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpData, { recursive: true, force: true });
  }
});

test('ProviderStore encrypts secrets at rest, migrates plaintext, resolves env:VAR, and clears all secrets', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-prov-enc-'));
  const masterKeyPath = path.join(tmpDir, 'master.key');
  const prevEnv = process.env.TENON_TEST_API_SECRET;
  process.env.TENON_TEST_API_SECRET = 'sk-from-env-runtime-778899';

  try {
    // Seed a legacy plaintext providers.json to verify automatic encryption migration on init()
    await fs.writeFile(
      path.join(tmpDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'prov_legacy',
            name: 'Legacy OpenAI',
            kind: 'api',
            protocol: 'openai-compatible',
            enabled: true,
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-legacy-plaintext-11223344',
            defaultModel: 'gpt-4.1',
            models: ['gpt-4.1'],
          },
          {
            id: 'prov_dpapi_locked',
            name: 'Desktop DPAPI Key',
            kind: 'api',
            protocol: 'anthropic',
            enabled: true,
            baseUrl: 'https://api.anthropic.com/v1',
            apiKey: '',
            apiKeyCipher: 'dpapi:ZmFrZS1kcGFwaS1ibG9i',
            apiKeyStorage: 'dpapi',
            defaultModel: 'claude-sonnet-4-5',
            models: ['claude-sonnet-4-5'],
          },
        ],
      }),
      'utf8'
    );

    const store1 = new ProviderStore(tmpDir, { disableLocalProbe: true, masterKeyPath });
    await store1.init();
    assert.equal(store1.get('prov_legacy').apiKey, 'sk-legacy-plaintext-11223344');
    assert.equal(store1.toPublic(store1.get('prov_dpapi_locked')).hasApiKey, true);
    assert.equal(store1.toPublic(store1.get('prov_dpapi_locked')).apiKeyStorage, 'locked');

    const migratedDisk = await fs.readFile(path.join(tmpDir, 'providers.json'), 'utf8');
    assert.equal(migratedDisk.includes('sk-legacy-plaintext-11223344'), false);
    assert.match(migratedDisk, /"apiKeyCipher":\s*"enc:v1:/);
    // Locked DPAPI secret must NOT be wiped when standalone server saves!
    assert.match(migratedDisk, /"apiKeyCipher":\s*"dpapi:ZmFrZS1kcGFwaS1ibG9i"/);

    // Save an env-var backed provider and verify env resolution
    const envProv = await store1.upsert({
      name: 'Env DeepSeek',
      kind: 'api',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'env:TENON_TEST_API_SECRET',
      defaultModel: 'deepseek-chat',
    });
    assert.equal(resolveProviderApiKey(envProv), 'sk-from-env-runtime-778899');
    assert.equal(store1.toPublic(envProv).apiKeyStorage, 'env');
    assert.equal(store1.toPublic(envProv).apiKeyMasked, 'env:TENON_TEST_API_SECRET');

    // Reload in a second store instance using same masterKeyPath and verify round-trip decryption
    const store2 = new ProviderStore(tmpDir, { disableLocalProbe: true, masterKeyPath });
    await store2.init();
    assert.equal(store2.get('prov_legacy').apiKey, 'sk-legacy-plaintext-11223344');

    // Clear all secrets (including locked DPAPI cipher)
    const cleared = await store2.clearAllSecrets();
    assert.equal(cleared.clearedCount, 3);
    assert.equal(store2.get('prov_legacy').apiKey, '');
    const clearedDisk = await fs.readFile(path.join(tmpDir, 'providers.json'), 'utf8');
    assert.equal(clearedDisk.includes('apiKeyCipher'), false);
  } finally {
    if (prevEnv === undefined) delete process.env.TENON_TEST_API_SECRET;
    else process.env.TENON_TEST_API_SECRET = prevEnv;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UpdateManager verifies SHA-256 on download and blocks tampered binaries before launchInstaller', async () => {
  const dlDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-upd-sha-'));
  const binaryBytes = Buffer.from('MZ-TENON-SIGNED-INSTALLER-PAYLOAD-V1.0.15', 'utf8');
  const realSha256 = crypto.createHash('sha256').update(binaryBytes).digest('hex');
  const wrongSha256 = 'f'.repeat(64);
  const assetUrl = 'https://github.com/jiuyang5354/tenon-workbench/releases/download/v1.0.15/TENON-Setup-1.0.15.exe';

  const makeMockFetch = (digestSha) => async (url) => {
    if (String(url).endsWith('/releases/latest')) {
      return new Response(
        JSON.stringify({
          tag_name: 'v1.0.15',
          name: 'TENON v1.0.15',
          html_url: 'https://github.com/jiuyang5354/tenon-workbench/releases/tag/v1.0.15',
          assets: [
            {
              name: 'TENON-Setup-1.0.15.exe',
              size: binaryBytes.length,
              digest: `sha256:${digestSha}`,
              browser_download_url: assetUrl,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(binaryBytes, {
      status: 200,
      headers: { 'Content-Length': String(binaryBytes.length) },
    });
  };

  try {
    // 1. Mismatched SHA-256 must fail closed and unlink the partial file
    const badUpdater = new UpdateManager({
      currentVersion: '1.0.14',
      platform: 'win32',
      downloadDir: dlDir,
      fetchImpl: makeMockFetch(wrongSha256),
    });
    await badUpdater.checkForUpdates();
    await badUpdater.startDownload();
    for (let i = 0; i < 40 && badUpdater.downloadState.state === 'downloading'; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(badUpdater.downloadState.state, 'error');
    assert.match(badUpdater.downloadState.error || '', /SHA-256/);
    const existsAfterFail = await fs
      .access(path.join(dlDir, 'TENON-Setup-1.0.15.exe'))
      .then(() => true)
      .catch(() => false);
    assert.equal(existsAfterFail, false);

    // 2. Matching SHA-256 succeeds, and post-download tampering on disk is blocked before spawn
    const goodUpdater = new UpdateManager({
      currentVersion: '1.0.14',
      platform: 'win32',
      downloadDir: dlDir,
      fetchImpl: makeMockFetch(realSha256),
    });
    await goodUpdater.checkForUpdates();
    await goodUpdater.startDownload();
    for (let i = 0; i < 40 && goodUpdater.downloadState.state === 'downloading'; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(goodUpdater.downloadState.state, 'downloaded');
    assert.equal(goodUpdater.downloadState.verifiedSha256, true);
    assert.equal(goodUpdater.downloadState.sha256, realSha256);

    // Tamper with downloaded file on disk prior to launchInstaller()
    await fs.writeFile(goodUpdater.downloadState.filePath, 'TAMPERED-PAYLOAD', 'utf8');
    await assert.rejects(() => goodUpdater.launchInstaller(), /哈希自下载后发生变更/);

    // 3. Reject malformed explicit expectedSha256 synchronously instead of disabling digest check
    const checkArgUpdater = new UpdateManager({
      currentVersion: '1.0.14',
      platform: 'win32',
      downloadDir: dlDir,
      fetchImpl: makeMockFetch(realSha256),
    });
    await checkArgUpdater.checkForUpdates();
    await assert.rejects(
      () => checkArgUpdater.startDownload('', '', 'not-a-valid-sha256'),
      /expectedSha256/
    );
  } finally {
    await fs.rm(dlDir, { recursive: true, force: true });
  }
});

test('WorkflowStore sanitizeGraph deduplicates node IDs and strips multi-node cycles', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-wf-dag-'));
  try {
    const wfStore = new WorkflowStore(tmpDir);
    await wfStore.init();
    await wfStore.saveDraft({
      graph: {
        nodes: [
          { id: 'n1', kind: 'gemini-plan', title: 'Plan A' },
          { id: 'n1', kind: 'gemini-plan', title: 'Duplicate ID' },
          { id: 'n2', kind: 'codex-exec', title: 'Build B' },
          { id: 'n3', kind: 'codex-review', title: 'Review C' },
        ],
        edges: [
          { source: 'n1', target: 'n2' },
          { source: 'n2', target: 'n3' },
          { source: 'n3', target: 'n1' }, // 3-node cycle back-edge
        ],
      },
    });
    await wfStore.flush();
    const graph = wfStore.getState().draft.graph;
    assert.equal(graph.nodes.length, 4);
    assert.equal(new Set(graph.nodes.map((n) => n.id)).size, 4);
    assert.deepEqual(
      graph.edges.map((e) => `${e.source}->${e.target}`),
      ['n1->n2', 'n2->n3']
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Safety contract: buildCodexArgs never allows dangerous bypass and defaults network off', () => {
  const defaultOut = buildCodexArgs({});
  assert.equal(defaultOut.args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
  assert.equal(defaultOut.enableNetwork, false);
  assert.equal(defaultOut.args.some((a) => a.includes('network_access=true')), false);

  const invalidSandboxOut = buildCodexArgs({
    sandbox: 'danger-full-access',
    allowCodexNetwork: true,
  });
  assert.equal(invalidSandboxOut.safeSandbox, 'workspace-write');
  assert.equal(invalidSandboxOut.args.includes('--dangerously-bypass-approvals-and-sandbox'), false);

  const readOnlyOut = buildCodexArgs({
    sandbox: 'read-only',
    allowCodexNetwork: true,
  });
  assert.equal(readOnlyOut.safeSandbox, 'read-only');
  assert.equal(readOnlyOut.enableNetwork, false);
  assert.equal(readOnlyOut.args.some((a) => a.includes('network_access=true')), false);
});

test('Phase 2 Git delivery: candidateTreeOid (incl. binary), source branch advance, tree_drift 409, idempotent commit, and restart recovery', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-p2-git-'));
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(repoDir, { recursive: true });

  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Base Repo\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir });

  const baseline = await inspectGitBaseline(repoDir);
  assert.equal(baseline.isGitRepo, true);
  assert.equal(baseline.baseBranch, 'main');
  assert.ok(baseline.baseCommit);

  const runId = 'run_p2_delivery_test';
  const wt = await createManagedWorktree(repoDir, runId);
  assert.equal(wt.ok, true);
  assert.equal(wt.branch, `tenon/${runId}`);

  // 1. Advance source repo `main` branch forward while isolated worktree is working!
  await fs.writeFile(path.join(repoDir, 'upstream-advance.txt'), 'moved ahead on main\n', 'utf8');
  await execFileAsync('git', ['add', 'upstream-advance.txt'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'feat: advance main independently'], { cwd: repoDir });

  // 2. Write both source code AND a binary file inside the managed worktree
  await fs.writeFile(path.join(wt.path, 'feature.mjs'), 'export const answer = 42;\n', 'utf8');
  const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  await fs.writeFile(path.join(wt.path, 'logo.bin'), binaryPayload);

  // Capture candidate tree (both at root and from a nested subdirectory) and verify real `.git/index` was NOT mutated
  const subInWt = path.join(wt.path, 'nested', 'pkg');
  await fs.mkdir(subInWt, { recursive: true });
  const cand = await captureCandidateTree(wt.path);
  const candFromSub = await captureCandidateTree(subInWt);
  assert.equal(cand.ok, true);
  assert.equal(candFromSub.ok, true);
  assert.equal(candFromSub.treeOid, cand.treeOid, 'Subdirectory candidate tree capture must resolve against repoRoot');
  assert.equal(cand.hasChanges, true);
  assert.equal(cand.files.some((f) => f.file === 'logo.bin' && f.binary === true), true);
  const { stdout: cachedDiff } = await execFileAsync('git', ['diff', '--cached', '--name-only'], { cwd: wt.path });
  assert.equal(cachedDiff.trim(), '', 'Real .git/index must remain untouched by captureCandidateTree');

  const { server, store, orchestrator, sessionToken } = await createWorkbenchServer({
    dataDir,
    requireSessionToken: true,
    disableLocalProbe: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { 'Content-Type': 'application/json', 'X-Tenon-Token': sessionToken };

  try {
    store.create({
      id: runId,
      mode: 'full-pipeline',
      title: 'Implement binary-safe verified delivery',
      prompt: 'Add feature.mjs and logo.bin',
      workspaceDir: repoDir,
      effectiveWorkDir: wt.path,
      worktreePath: wt.path,
      isGitRepo: true,
      branch: 'main',
      status: 'completed',
      activeStage: 'done',
      approvedContract: {
        text: 'Contract: export answer = 42 and ship logo.bin',
        sha256: 'abc1234567890def',
        gateId: 'gate_verified_01',
        revision: 1,
        approvedAt: new Date().toISOString(),
        editedByHuman: true,
      },
      reviewVerdict: { passed: true, summary: 'All checks green', blocking: [], suggestions: [] },
      delivery: {
        ...createInitialDeliveryLedger(baseline, { worktreePath: wt.path, taskBranch: wt.branch }),
        candidateTreeOid: cand.treeOid,
        candidateFiles: cand.files,
        reviewedTreeOid: cand.treeOid,
        reviewedAt: new Date().toISOString(),
      },
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // 3a. A review-blocked run must fail closed with 409 `review_blocked` unless explicitly overridden!
    store.update(runId, (r) => {
      r.status = 'blocked';
      r.reviewVerdict = { passed: false, summary: 'Security regression', blocking: ['[feature.mjs:1] issue'], suggestions: [] };
    });
    const blockedCommitRes = await fetch(`${base}/api/runs/${runId}/deliver`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'commit', message: 'feat: try commit while blocked' }),
    });
    assert.equal(blockedCommitRes.status, 409);
    const blockedErr = await blockedCommitRes.json();
    assert.equal(blockedErr.code, 'review_blocked');

    store.update(runId, (r) => {
      r.status = 'completed';
      r.reviewVerdict = { passed: true, summary: 'All checks green', blocking: [], suggestions: [] };
    });

    // 3b. Edit 1 line AFTER review -> must detect treeDrift and block commit with 409!
    await fs.writeFile(path.join(wt.path, 'feature.mjs'), 'export const answer = 999; // unreviewed edit\n', 'utf8');
    const driftStatus = await (await fetch(`${base}/api/runs/${runId}/delivery`, { headers: authHeaders })).json();
    assert.equal(driftStatus.treeDrift, true);

    const driftCommitRes = await fetch(`${base}/api/runs/${runId}/deliver`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'commit', message: 'feat: try sneak commit' }),
    });
    assert.equal(driftCommitRes.status, 409);
    const driftErr = await driftCommitRes.json();
    assert.equal(driftErr.code, 'tree_drift');

    // 4. Restore exact reviewed content -> commit succeeds cleanly onto `tenon/run_p2_delivery_test`
    await fs.writeFile(path.join(wt.path, 'feature.mjs'), 'export const answer = 42;\n', 'utf8');
    const commit1Res = await fetch(`${base}/api/runs/${runId}/deliver`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'commit', message: 'feat: deliver verified feature and binary asset' }),
    });
    assert.equal(commit1Res.status, 200);
    const commit1 = await commit1Res.json();
    assert.equal(commit1.idempotent, false);
    assert.equal(commit1.commitTreeOid, cand.treeOid);
    assert.equal(commit1.branch, `tenon/${runId}`);

    // 5. Simulate lost HTTP response: retry exact same commit -> idempotent=true, single commit on branch!
    const commit2Res = await fetch(`${base}/api/runs/${runId}/deliver`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'commit', message: 'feat: deliver verified feature and binary asset' }),
    });
    assert.equal(commit2Res.status, 200);
    const commit2 = await commit2Res.json();
    assert.equal(commit2.idempotent, true);
    assert.equal(commit2.commitSha, commit1.commitSha);

    const { stdout: revCount } = await execFileAsync(
      'git',
      ['rev-list', '--count', `${baseline.baseCommit}..refs/heads/tenon/${runId}`],
      { cwd: repoDir }
    );
    assert.equal(revCount.trim(), '1', 'Repeated commit retries must produce exactly 1 commit');

    // 6. Clean up temporary worktree directory and reload RunStore (simulating app restart):
    //    `refs/heads/tenon/<runId>`, `approvedContract`, `reviewedTreeOid`, and `commitSha` must all survive!
    await orchestrator.cleanupRun(runId);
    await store.flush();

    const reloadedStore = new RunStore(dataDir);
    await reloadedStore.init();
    const persisted = reloadedStore.get(runId);
    assert.equal(persisted.approvedContract.gateId, 'gate_verified_01');
    assert.equal(persisted.delivery.reviewedTreeOid, cand.treeOid);
    assert.equal(persisted.delivery.commitSha, commit1.commitSha);
    reloadedStore.dispose();

    const { stdout: branchShaAfterCleanup } = await execFileAsync(
      'git',
      ['rev-parse', '--verify', `refs/heads/tenon/${runId}`],
      { cwd: repoDir }
    );
    assert.equal(branchShaAfterCleanup.trim(), commit1.commitSha);
  } finally {
    orchestrator.shutdown();
    await store.flush();
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    await removeManagedWorktree(repoDir, wt.path, { preserveBranch: true }).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Phase 2 Portable Handoff enforces UTF-8 byte budget, CJK codepoint safety, and omission citations', () => {
  const cjkCheck = truncateUtf8Safe('榫卯协同工作台多模型测试文本😀🎉汉字不乱码', 34);
  assert.equal(cjkCheck.text.includes('\uFFFD'), false);

  const manyMessages = Array.from({ length: 24 }, (_, idx) => ({
    id: `turn_${idx + 1}`,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    engine: idx % 2 === 0 ? 'user' : 'Gemini',
    model: idx % 2 === 0 ? null : 'gemini-4-neon-high',
    status: 'done',
    content: `第 ${idx + 1} 轮长对话内容：包含中文架构约束、API 契约与边界验证记录 ${'榫卯结构校验 '.repeat(35)}`,
  }));

  const run = {
    id: 'run_handoff_budget',
    mode: 'full-pipeline',
    status: 'completed',
    workspaceDir: 'D:\\repo',
    prompt: '实现跨模型定额交接包并保留人工拍板契约溯源',
    goalHistory: [{ nextGoal: '优先保证小上下文模型接手时不丢验收标准' }],
    approvedContract: {
      gateId: 'gate_ho_1',
      revision: 2,
      sha256: '9988776655443322',
      approvedAt: new Date().toISOString(),
      editedByHuman: true,
      text: '验收标准：1. JSON 总字节严格 <= maxBytes；2. 明确标出被省略的旧轮次区间；3. 区分门禁事实与模型摘要。',
    },
    reviewVerdict: {
      passed: false,
      summary: '人工强制放行 1 项提示',
      blocking: ['[lib/foo.mjs:10] 待补充边界单测'],
    },
    delivery: {
      baseBranch: 'main',
      baseCommit: '1234567890abcdef1234567890abcdef12345678',
      taskBranch: 'tenon/run_handoff_budget',
      candidateTreeOid: 'abcdef1234567890abcdef1234567890abcdef12',
      reviewedTreeOid: 'abcdef1234567890abcdef1234567890abcdef12',
      reviewOverridden: true,
      candidateFiles: [{ code: 'M', file: 'lib/handoff.mjs' }],
    },
    gemini: {
      summaryText: `模型解释性摘要：${'这是一段很长的解释文字 '.repeat(80)}`,
    },
    messages: manyMessages,
  };

  const { packet, markdown } = buildPortableHandoff(run, {
    maxBytes: 4500,
    latestPrompt: '请由小上下文模型接手补全剩余单测',
    targetEngine: 'Ollama-Qwen',
  });

  const jsonBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
  const mdBytes = Buffer.byteLength(markdown, 'utf8');
  assert.ok(jsonBytes <= 4500, `Expected packet JSON <= 4500B, got ${jsonBytes}B`);
  assert.ok(mdBytes <= 4500, `Expected markdown <= 4500B, got ${mdBytes}B`);
  assert.equal(markdown.includes('\uFFFD'), false);
  assert.equal(packet.approvedContract.gateId, 'gate_ho_1');
  assert.equal(packet.constraints.latestSteeredGoal, '优先保证小上下文模型接手时不丢验收标准');
  assert.equal(packet.verification.reviewOverridden, true);
  assert.ok(packet.omissions.omittedTurnCount > 0, 'Should record omitted older dialogue turns');
  assert.match(markdown, /省略引用声明/);

  // Extreme 1200B ratchet (even with a 210B dependabot branch & 64-char sha256) must strictly satisfy <= 1200B
  const tight = buildPortableHandoff(
    {
      ...run,
      delivery: {
        ...run.delivery,
        baseBranch: `dependabot/npm_and_yarn/packages/monorepo-long-branch-${'超长分支名称校验'.repeat(8)}`,
      },
      approvedContract: {
        ...run.approvedContract,
        sha256: 'a'.repeat(64),
      },
    },
    {
      maxBytes: 1200,
      latestPrompt: '极限预算校验',
      targetEngine: 'Small-Local-8B',
    }
  );
  const tightJsonBytes = Buffer.byteLength(JSON.stringify(tight.packet), 'utf8');
  const tightMdBytes = Buffer.byteLength(tight.markdown, 'utf8');
  assert.ok(tightJsonBytes <= 1200, `Expected tight JSON <= 1200B, got ${tightJsonBytes}B`);
  assert.ok(tightMdBytes <= 1200, `Expected tight markdown <= 1200B, got ${tightMdBytes}B`);
  assert.ok(tight.packet.omissions.omittedFields.length > 0, 'Expected omittedFields to be populated under 1200B');
});

test('Phase 2 Scoped Repo Rules & validateExecutableGraph enforce realpath containment and pre-flight DAG checks', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-p2-rules-'));
  const repoDir = path.join(root, 'workspace');
  const subDir = path.join(repoDir, 'packages', 'api');
  const outsideFile = path.join(root, 'outside-secret.md');

  try {
    await fs.mkdir(path.join(repoDir, '.claude'), { recursive: true });
    await fs.mkdir(subDir, { recursive: true });
    await execFileAsync('git', ['init'], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Root Codex Rules\nNever skip tests.\n', 'utf8');
    await fs.writeFile(path.join(repoDir, '.claude', 'CLAUDE.md'), '# Claude Scoped Rules\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'AGENTS.override.md'), '# Subpackage Override\n', 'utf8');
    await fs.writeFile(outsideFile, 'TOP_SECRET_OUTSIDE_REPO', 'utf8');

    // Attempt creating a symlink escaping repoDir (may require Developer Mode on Windows; ignore if EPERM)
    await fs.symlink(outsideFile, path.join(subDir, 'GEMINI.md')).catch(() => {});

    const disc = await discoverRepoRules(repoDir, 'packages/api');
    assert.equal(disc.ok, true);
    const relPaths = disc.rules.map((r) => r.relPath);
    assert.deepEqual(relPaths, ['AGENTS.md', '.claude/CLAUDE.md', 'packages/api/AGENTS.override.md']);

    // Selective HTTP REST prompt injection (supports subdirectory rules & verifies SHA-256 pin)
    const inj = await resolveSelectedRepoRulesForPrompt(repoDir, [
      { relPath: 'AGENTS.md', sha256: disc.rules[0].sha256 },
      { relPath: 'packages/api/AGENTS.override.md', sha256: disc.rules[2].sha256 },
      { relPath: '.claude/CLAUDE.md', sha256: '0'.repeat(64) }, // mismatched pin must be skipped!
    ]);
    assert.equal(inj.injectedCount, 2);
    assert.deepEqual(inj.injectedPaths, ['AGENTS.md', 'packages/api/AGENTS.override.md']);
    assert.match(inj.promptBlock, /Never skip tests/);
    assert.match(inj.promptBlock, /Subpackage Override/);

    // Home directory & ceilingDir clamp protection: `$HOME` or parent ceilingDir must NEVER climb above repoDir!
    const homeDisc = await discoverRepoRules(os.homedir());
    assert.deepEqual(homeDisc.rules, []);
    const parentCeilingDisc = await discoverRepoRules(subDir, '', { ceilingDir: root });
    assert.equal(
      (await fs.realpath(parentCeilingDisc.rootDir)).toLowerCase(),
      (await fs.realpath(repoDir)).toLowerCase(),
      'ceilingDir above .git root must clamp to git repo root and never climb into parent root'
    );

    // Pre-flight workflow graph validator catches duplicate IDs and cycles explicitly
    const badGraph = validateExecutableGraph({
      nodes: [
        { id: 'a', kind: 'gemini-plan' },
        { id: 'a', kind: 'codex-exec' },
        { id: 'b', kind: 'codex-review' },
      ],
      edges: [
        { source: 'a', target: 'b' },
        { source: 'b', target: 'a' },
      ],
    });
    assert.equal(badGraph.ok, false);
    assert.equal(badGraph.errors.some((e) => e.code === 'duplicate_node_id'), true);
    assert.equal(badGraph.errors.some((e) => e.code === 'cycle_detected'), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Phase 2 Read-Only stdio MCP server serves clean JSON-RPC 2.0 and blocks unauthorized directories', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-p2-mcp-'));
  const dataDir = path.join(root, 'data');
  const allowedWs = path.join(root, 'allowed-ws');
  const forbiddenWs = path.join(root, 'forbidden-ws');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(allowedWs, { recursive: true });
  await fs.mkdir(forbiddenWs, { recursive: true });

  await fs.writeFile(path.join(allowedWs, 'AGENTS.md'), '# Allowed Rule\n', 'utf8');
  await fs.writeFile(path.join(forbiddenWs, 'AGENTS.md'), '# Forbidden Secret\n', 'utf8');
  await fs.writeFile(
    path.join(dataDir, 'runs.json'),
    JSON.stringify([
      {
        id: 'run_mcp_1',
        mode: 'full-pipeline',
        title: 'MCP Read Test',
        status: 'completed',
        activeStage: 'done',
        workspaceDir: allowedWs,
        prompt: 'Verify read-only MCP',
        approvedContract: { gateId: 'gate_mcp_1', revision: 1, sha256: 'deadbeef12345678', text: 'Approved spec' },
        reviewVerdict: { passed: true, summary: 'OK', blocking: [], suggestions: [] },
        delivery: {
          reviewedTreeOid: '1111222233334444555566667777888899990000',
          commitSha: 'aaaa22223333444455556666777788889999bbbb',
          taskBranch: 'tenon/run_mcp_1',
        },
        messages: [],
        updatedAt: new Date().toISOString(),
      },
    ]),
    'utf8'
  );

  const mcpScript = path.resolve('scripts/tenon-mcp-stdio.mjs');
  const child = spawn(process.execPath, [mcpScript, `--data-dir=${dataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    const responses = new Map();
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const msg = JSON.parse(l);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      }
    });

    const rpc = (id, method, params = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const poll = () => {
          if (responses.has(id)) return resolve(responses.get(id));
          if (Date.now() > deadline) return reject(new Error(`MCP timeout waiting for id=${id}`));
          setTimeout(poll, 20);
        };
        poll();
      });
    };

    const initRes = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(initRes.result.serverInfo.name, 'tenon-readonly-mcp');

    const toolsRes = await rpc(2, 'tools/list');
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      'tenon_list_runs',
      'tenon_get_run_status',
      'tenon_get_handoff',
      'tenon_list_repo_rules',
    ]);

    const statusRes = await rpc(3, 'tools/call', {
      name: 'tenon_get_run_status',
      arguments: { runId: 'run_mcp_1' },
    });
    assert.equal(statusRes.result.isError, false);
    const parsedStatus = JSON.parse(statusRes.result.content[0].text);
    assert.equal(parsedStatus.approvedContract.gateId, 'gate_mcp_1');
    assert.equal(parsedStatus.delivery.commitSha, 'aaaa22223333444455556666777788889999bbbb');

    const allowedRulesRes = await rpc(4, 'tools/call', {
      name: 'tenon_list_repo_rules',
      arguments: { workspaceDir: allowedWs },
    });
    assert.equal(allowedRulesRes.result.isError, false);

    const forbiddenRulesRes = await rpc(5, 'tools/call', {
      name: 'tenon_list_repo_rules',
      arguments: { workspaceDir: forbiddenWs },
    });
    assert.equal(forbiddenRulesRes.result.isError, true);
    assert.match(forbiddenRulesRes.result.content[0].text, /拒绝读取/);

    const subdirEscapeRes = await rpc(6, 'tools/call', {
      name: 'tenon_list_repo_rules',
      arguments: { workspaceDir: allowedWs, subdir: '../forbidden-ws' },
    });
    assert.equal(subdirEscapeRes.result.isError, true);
    assert.match(subdirEscapeRes.result.content[0].text, /越界|拒绝/);
  } finally {
    child.stdin.end();
    try { child.kill(); } catch {}
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Phase 3 WorkflowStore optimistic concurrency enforces 409 version_conflict and PUT CSRF guard', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-p3-wf-'));
  const { server, store, orchestrator, workflowStore, sessionToken } = await createWorkbenchServer({
    dataDir,
    requireSessionToken: true,
    disableLocalProbe: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { 'Content-Type': 'application/json', 'X-Tenon-Token': sessionToken };
  const sampleGraph = { nodes: [{ id: 'n1', kind: 'gemini-plan', title: 'Plan' }], edges: [] };

  try {
    // 1. PUT must enforce Content-Type: application/json CSRF check (415 on text/plain)
    const badCt = await fetch(`${base}/api/workflows/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'X-Tenon-Token': sessionToken },
      body: JSON.stringify({ graph: sampleGraph }),
    });
    assert.equal(badCt.status, 415);

    // 2. Initial draft save with expectedVersion=0 -> version 1
    const save1Res = await fetch(`${base}/api/workflows/draft`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ name: '草稿 v1', expectedVersion: 0, graph: sampleGraph }),
    });
    assert.equal(save1Res.status, 200);
    const save1 = await save1Res.json();
    assert.equal(save1.version, 1);
    assert.equal(save1.draftVersion, 1);

    // 3. Second tab saves with expectedVersion=1 -> version 2
    const save2Res = await fetch(`${base}/api/workflows/draft`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ name: '草稿 v2', expectedVersion: 1, graph: sampleGraph }),
    });
    assert.equal(save2Res.status, 200);
    const save2 = await save2Res.json();
    assert.equal(save2.version, 2);

    // 4. Stale tab submits expectedVersion=1 -> 409 version_conflict without clobbering disk!
    const staleRes = await fetch(`${base}/api/workflows/draft`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ name: '旧标签页覆盖尝试', expectedVersion: 1, graph: sampleGraph }),
    });
    assert.equal(staleRes.status, 409);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.code, 'version_conflict');
    assert.equal(staleBody.currentVersion, 2);
    assert.equal(staleBody.latest.name, '草稿 v2');

    // 5. Named workflow upsert optimistic lock
    const createWfRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: '核心发布流', graph: sampleGraph }),
    });
    assert.equal(createWfRes.status, 200);
    const createdWf = await createWfRes.json();
    assert.equal(createdWf.workflow.version, 1);

    const staleWfRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: createdWf.workflow.id, name: '冲突覆写', expectedVersion: 0, graph: sampleGraph }),
    });
    assert.equal(staleWfRes.status, 409);
    const staleWfBody = await staleWfRes.json();
    assert.equal(staleWfBody.code, 'version_conflict');
    assert.equal(staleWfBody.currentVersion, 1);

    // 6. Updating a workflow ID that was deleted by another tab with expectedVersion > 0 must also return 409!
    await fetch(`${base}/api/workflows/${createdWf.workflow.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    const deletedWfRes = await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: createdWf.workflow.id, name: '复活已删流', expectedVersion: 1, graph: sampleGraph }),
    });
    assert.equal(deletedWfRes.status, 409);
    const deletedWfBody = await deletedWfRes.json();
    assert.equal(deletedWfBody.code, 'version_conflict');
    assert.equal(deletedWfBody.currentVersion, 0);
  } finally {
    orchestrator.shutdown();
    await workflowStore.flush();
    await store.flush();
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('Phase 3 SSE Last-Event-ID replay, replay_gap, and restart eventSeq preservation', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-p3-sse-'));
  // Seed a legacy run without `eventSeq` or per-event `seq` to verify restart backfill
  await fs.writeFile(
    path.join(dataDir, 'runs.json'),
    JSON.stringify([
      {
        id: 'run_legacy_sse',
        mode: 'plan-only',
        title: 'Legacy SSE Backfill',
        status: 'completed',
        workspaceDir: dataDir,
        events: [
          { ts: '2026-11-30T00:00:01.000Z', source: 'system', kind: 'stage', text: 'ev1' },
          { ts: '2026-11-30T00:00:02.000Z', source: 'system', kind: 'stage', text: 'ev2' },
        ],
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:02.000Z',
      },
    ]),
    'utf8'
  );

  const { server, store, orchestrator, sessionToken } = await createWorkbenchServer({
    dataDir,
    requireSessionToken: true,
    disableLocalProbe: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const readSseBurst = (urlPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: urlPath,
          headers: { 'X-Tenon-Token': sessionToken, ...headers },
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk.toString('utf8');
          });
          setTimeout(() => {
            req.destroy();
            resolve({ status: res.statusCode, raw });
          }, 180);
        }
      );
      req.on('error', (err) => {
        if (err.code === 'ECONNRESET') return;
        reject(err);
      });
    });

  try {
    // 1. Legacy run must have backfilled eventSeq=2 and appendEvent continues at seq=3..5
    const loaded = store.get('run_legacy_sse');
    assert.equal(loaded.eventSeq, 2);
    assert.equal(loaded.events[0].seq, 1);
    assert.equal(loaded.events[1].seq, 2);
    store.appendEvent('run_legacy_sse', { source: 'system', kind: 'stage', text: 'ev3' });
    store.appendEvent('run_legacy_sse', { source: 'system', kind: 'stage', text: 'ev4' });
    store.appendEvent('run_legacy_sse', { source: 'system', kind: 'stage', text: 'ev5' });
    assert.equal(store.get('run_legacy_sse').eventSeq, 5);

    // 2. Reconnect with Last-Event-ID: 3 -> replays ONLY seq 4 and seq 5 (with id: headers)
    const replayBurst = await readSseBurst('/api/runs/run_legacy_sse/stream', { 'Last-Event-ID': '3' });
    assert.equal(replayBurst.status, 200);
    assert.match(replayBurst.raw, /id: 5\nevent: state\n/);
    assert.match(replayBurst.raw, /id: 4\nevent: event\n/);
    assert.match(replayBurst.raw, /id: 5\nevent: event\n/);
    assert.doesNotMatch(replayBurst.raw, /id: 3\nevent: event\n/);
    assert.doesNotMatch(replayBurst.raw, /event: replay_gap\n/);

    // 3. Client ahead of server (Last-Event-ID: 99) -> emits event: replay_gap
    const gapBurst = await readSseBurst('/api/runs/run_legacy_sse/stream', { 'Last-Event-ID': '99' });
    assert.equal(gapBurst.status, 200);
    assert.match(gapBurst.raw, /event: replay_gap\n/);
  } finally {
    orchestrator.shutdown();
    await store.flush();
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('Phase 3 Concurrency Governor enforces workspace_busy (409), concurrency_limit (429), and /api/health pool status', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-p3-pool-'));
  const repoDir = path.join(root, 'repo');
  const subDir = path.join(repoDir, 'packages', 'sub');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(subDir, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Pool Test\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const { server, store, orchestrator, sessionToken } = await createWorkbenchServer({
    dataDir,
    requireSessionToken: true,
    disableLocalProbe: true,
    maxConcurrentRuns: 2,
  });
  // Stub pipeline & chat execution so tests deterministically control slot lifetime without spawning external CLIs
  const waitUntilInactive = async (runId, gen) => {
    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (!orchestrator.isExecutionActive(runId, gen)) {
          clearInterval(check);
          resolve();
        }
      }, 25);
      check.unref();
    });
    orchestrator.releaseRunSlot(runId, gen);
  };
  orchestrator.executePipeline = async (run, gen) => waitUntilInactive(run.id, gen);
  orchestrator.executeChatTurn = async (runId, _prompt, gen) => waitUntilInactive(runId, gen);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { 'Content-Type': 'application/json', 'X-Tenon-Token': sessionToken };

  try {
    // 1. Start in-place mutating run #1 in repoDir -> acquires slot 1/2 + workspace write lock
    const r1Res = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'codex-exec', workspaceDir: repoDir, prompt: 'Task 1', useWorktree: false }),
    });
    assert.equal(r1Res.status, 201);
    const { run: run1 } = await r1Res.json();

    // 2. Concurrent in-place mutating run targeting nested subdir of SAME git repo -> 409 workspace_busy!
    const busyRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'codex-exec', workspaceDir: subDir, prompt: 'Task 2 conflict', useWorktree: false }),
    });
    assert.equal(busyRes.status, 409);
    const busyErr = await busyRes.json();
    assert.equal(busyErr.code, 'workspace_busy');
    assert.equal(busyErr.activeRunId, run1.id);

    // 3. Same repo WITH useWorktree=true bypasses workspace write lock and acquires slot 2/2!
    const wtRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'codex-exec', workspaceDir: repoDir, prompt: 'Task 2 isolated', useWorktree: true }),
    });
    assert.equal(wtRes.status, 201);
    const { run: run2 } = await wtRes.json();
    assert.ok(run2.worktreePath);

    // 4. 3rd concurrent run (even read-only) hits global concurrency_limit (429)!
    const capRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'plan-only', workspaceDir: repoDir, prompt: 'Task 3 over cap' }),
    });
    assert.equal(capRes.status, 429);
    const capErr = await capRes.json();
    assert.equal(capErr.code, 'concurrency_limit');
    assert.equal(capErr.activeRuns, 2);
    assert.equal(capErr.maxConcurrentRuns, 2);

    // 5. /api/health reports live pool status
    const health = await (await fetch(`${base}/api/health`, { headers: authHeaders })).json();
    assert.equal(health.pool.activeRuns, 2);
    assert.equal(health.pool.maxConcurrentRuns, 2);
    assert.equal(health.pool.lockedWorkspaces.length, 1);

    // 6. Cancelling releases both slots & workspace write lock cleanly
    await orchestrator.cleanupRun(run1.id);
    await orchestrator.cleanupRun(run2.id);
    assert.equal(orchestrator.getPoolStatus().activeRuns, 0);
    assert.equal(orchestrator.getPoolStatus().lockedWorkspaces.length, 0);

    // 7. Read-only run escalated via steerRun(sandbox='workspace-write') while another run holds repo lock -> 409 workspace_busy!
    const holderRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'codex-exec', workspaceDir: repoDir, prompt: 'Holder', useWorktree: false }),
    });
    assert.equal(holderRes.status, 201);
    const { run: holderRun } = await holderRes.json();

    const roRes = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'agent-chat', workspaceDir: repoDir, prompt: 'Read-only chat', sandbox: 'read-only' }),
    });
    assert.equal(roRes.status, 201);
    const { run: roRun } = await roRes.json();

    const escRes = await fetch(`${base}/api/runs/${roRun.id}/steer`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: 'Escalate to write', strategy: 'interrupt', sandbox: 'workspace-write' }),
    });
    assert.equal(escRes.status, 409);
    const escErr = await escRes.json();
    assert.equal(escErr.code, 'workspace_busy');
    assert.equal(escErr.activeRunId, holderRun.id);

    await orchestrator.cleanupRun(holderRun.id);
    await orchestrator.cleanupRun(roRun.id);
    assert.equal(orchestrator.getPoolStatus().activeRuns, 0);
    assert.equal(orchestrator.getPoolStatus().lockedWorkspaces.length, 0);
  } finally {
    orchestrator.shutdown();
    await store.flush();
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Phase 3 Snapshot Recovery Worktree restores uncommitted binary tree OID, returns 410 on pruned OID, and passes release check', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-p3-rec-'));
  const repoDir = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  const recRoot = path.join(root, 'recover-wt-root');
  await fs.mkdir(repoDir, { recursive: true });

  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# Recovery Base\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir });

  const baseline = await inspectGitBaseline(repoDir);
  const runId = 'run_p3_recovery';
  const wt = await createManagedWorktree(repoDir, runId);
  const binBytes = Buffer.from([0x00, 0x01, 0x54, 0x45, 0x4e, 0x4f, 0x4e, 0xff]);
  await fs.writeFile(path.join(wt.path, 'recovered.mjs'), 'export const recovered = true;\n', 'utf8');
  await fs.writeFile(path.join(wt.path, 'badge.bin'), binBytes);
  const cand = await captureCandidateTree(wt.path);
  assert.equal(cand.ok, true);

  // Remove the original temporary worktree WITHOUT committing — only the tree OID exists in repo object DB!
  await removeManagedWorktree(repoDir, wt.path, {
    taskBranch: wt.branch,
    baseCommit: baseline.baseCommit,
    preserveBranch: false,
  });

  const { server, store, orchestrator, sessionToken } = await createWorkbenchServer({
    dataDir,
    requireSessionToken: true,
    disableLocalProbe: true,
    recoveryWorktreesRoot: recRoot,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const authHeaders = { 'Content-Type': 'application/json', 'X-Tenon-Token': sessionToken };

  let createdRecPath = null;
  try {
    store.create({
      id: runId,
      mode: 'full-pipeline',
      title: 'Snapshot Recovery Test',
      workspaceDir: repoDir,
      effectiveWorkDir: wt.path, // already deleted!
      isGitRepo: true,
      branch: 'main',
      status: 'completed',
      delivery: {
        ...createInitialDeliveryLedger(baseline, { worktreePath: wt.path, taskBranch: wt.branch }),
        candidateTreeOid: cand.treeOid,
        reviewedTreeOid: cand.treeOid,
      },
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // 1. Recover uncommitted reviewedTreeOid into brand-new isolated worktree
    const recRes = await fetch(`${base}/api/runs/${runId}/recover-worktree`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target: 'reviewed' }),
    });
    assert.equal(recRes.status, 201);
    const rec = await recRes.json();
    createdRecPath = rec.worktreePath;
    assert.equal(rec.resolvedTarget, 'reviewed');
    assert.equal(rec.resolvedOid, cand.treeOid);
    assert.match(rec.branch, /^tenon\/rec-/);

    const recoveredText = await fs.readFile(path.join(rec.worktreePath, 'recovered.mjs'), 'utf8');
    assert.equal(recoveredText.replace(/\r\n/g, '\n'), 'export const recovered = true;\n');
    const recoveredBin = await fs.readFile(path.join(rec.worktreePath, 'badge.bin'));
    assert.deepEqual(recoveredBin, binBytes);

    // Original repo working tree must remain completely untouched
    let touchedOrig = true;
    try { await fs.access(path.join(repoDir, 'recovered.mjs')); } catch { touchedOrig = false; }
    assert.equal(touchedOrig, false);
    assert.equal(store.get(runId).delivery.recoveries.length, 1);

    // 2. Missing / GC-pruned OID returns HTTP 410 snapshot_pruned
    store.create({
      id: 'run_pruned_oid',
      mode: 'full-pipeline',
      title: 'Pruned OID Test',
      workspaceDir: repoDir,
      isGitRepo: true,
      status: 'completed',
      delivery: {
        repoRoot: repoDir,
        reviewedTreeOid: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      },
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const prunedRes = await fetch(`${base}/api/runs/run_pruned_oid/recover-worktree`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target: 'reviewed' }),
    });
    assert.equal(prunedRes.status, 410);
    const prunedErr = await prunedRes.json();
    assert.equal(prunedErr.code, 'snapshot_pruned');

    // 3. Verify zero-dependency release readiness checker passes cleanly
    const relCheck = await runReleaseReadinessCheck();
    assert.equal(relCheck.ok, true, `Release check failed: ${JSON.stringify(relCheck.errors)}`);
  } finally {
    if (createdRecPath) {
      await removeRecoveryWorktree(repoDir, createdRecPath, { worktreesRoot: recRoot }).catch(() => {});
    }
    orchestrator.shutdown();
    await store.flush();
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});


test('Codex P1 Git delivery: unreviewed_tree 409, immutable tree diff, exact-SHA push, remote tip guard, and GC snapshot pin', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-codex-git-'));
  const repoDir = path.join(root, 'repo');
  const bareDir = path.join(root, 'remote.git');
  const recRoot = path.join(root, 'rec-wts');
  await Promise.all([fs.mkdir(repoDir, { recursive: true }), fs.mkdir(bareDir, { recursive: true })]);

  let wt = null;
  let recPath = '';
  try {
    await execFileAsync('git', ['init', '--bare', bareDir]);
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'app.js'), 'export const v = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    await execFileAsync('git', ['remote', 'add', 'origin', bareDir], { cwd: repoDir });
    await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir });

    const baseline = await inspectGitBaseline(repoDir);
    const runId = 'run_codex_git_p1';
    wt = await createManagedWorktree(repoDir, runId);
    assert.equal(wt.ok, true);

    await fs.writeFile(path.join(wt.path, 'app.js'), 'export const v = 2;\n', 'utf8');
    const candA = await captureCandidateTree(wt.path, { pinRunId: runId, pinSlot: 'candidate' });
    assert.equal(candA.ok, true);

    // 1. diffTreeAgainstBase stays bound to immutable tree A even after disk mutates to B
    await fs.writeFile(path.join(wt.path, 'app.js'), 'export const v = 999;\n', 'utf8');
    const immDiff = await diffTreeAgainstBase(wt.path, candA.headTreeOid, candA.treeOid);
    assert.equal(immDiff.ok, true);
    assert.ok(immDiff.diff.includes('export const v = 2;'));
    assert.ok(!immDiff.diff.includes('999'));

    // Restore A for subsequent checks
    await fs.writeFile(path.join(wt.path, 'app.js'), 'export const v = 2;\n', 'utf8');

    // 2. Pinned candidate snapshot survives aggressive `git gc --prune=now`
    await execFileAsync('git', ['gc', '--prune=now'], { cwd: repoDir });
    const recRes = await createRecoveryWorktree(
      {
        id: runId,
        workspaceDir: repoDir,
        delivery: {
          repoRoot: repoDir,
          baseCommit: baseline.baseCommit,
          candidateTreeOid: candA.treeOid,
        },
      },
      { target: 'candidate', worktreesRoot: recRoot }
    );
    assert.equal(recRes.ok, true);
    recPath = recRes.worktreePath;
    const recContent = await fs.readFile(path.join(recPath, 'app.js'), 'utf8');
    assert.equal(recContent.replace(/\r\n/g, '\n'), 'export const v = 2;\n');
    await unpinRunSnapshotRefs(repoDir, runId);

    // 3. Full-pipeline run missing `reviewedTreeOid` must fail closed with 409 `unreviewed_tree`
    //    AND string `'false'` for allowUnreviewedDrift must NOT bypass the guard!
    const unreviewedRun = {
      id: runId,
      mode: 'full-pipeline',
      title: 'Unreviewed check',
      workspaceDir: repoDir,
      effectiveWorkDir: wt.path,
      worktreePath: wt.path,
      isGitRepo: true,
      status: 'completed',
      reviewVerdict: { passed: true, summary: 'ok', blocking: [], suggestions: [] },
      delivery: {
        ...createInitialDeliveryLedger(baseline, { worktreePath: wt.path, taskBranch: wt.branch }),
        reviewedTreeOid: null,
      },
    };
    await assert.rejects(
      () => commitRunDeliverable(unreviewedRun, { message: 'feat: try unreviewed', allowUnreviewedDrift: 'false' }),
      (err) => err?.statusCode === 409 && err?.code === 'unreviewed_tree'
    );

    // 4. Stamp reviewedTreeOid = candA.treeOid -> commit succeeds via commit-tree + CAS update-ref
    const reviewedRun = {
      ...unreviewedRun,
      delivery: {
        ...unreviewedRun.delivery,
        candidateTreeOid: candA.treeOid,
        reviewedTreeOid: candA.treeOid,
      },
    };
    const committed = await commitRunDeliverable(reviewedRun, { message: 'feat: commit A' });
    assert.equal(committed.ok, true);
    assert.equal(committed.commitTreeOid, candA.treeOid);
    const committedRun = { ...reviewedRun, delivery: committed.delivery };

    // 5. Manually append an extra commit B onto the local task branch; Push MUST send ONLY delivered commit A!
    await fs.writeFile(path.join(wt.path, 'extra.txt'), 'manual commit B\n', 'utf8');
    await execFileAsync('git', ['add', 'extra.txt'], { cwd: wt.path });
    await execFileAsync('git', ['commit', '-m', 'manual commit B'], { cwd: wt.path });
    const { stdout: localTipB } = await execFileAsync('git', ['rev-parse', `refs/heads/${wt.branch}`], { cwd: repoDir });
    assert.notEqual(localTipB.trim(), committed.commitSha);

    const pushed = await pushRunDeliverable(committedRun, { remote: 'origin' });
    assert.equal(pushed.ok, true);
    assert.equal(pushed.pushedSha, committed.commitSha);
    assert.equal(pushed.delivery.pushedSha, committed.commitSha);

    const { stdout: remoteTipAfterPush } = await execFileAsync(
      'git',
      ['rev-parse', `refs/heads/${wt.branch}`],
      { cwd: bareDir }
    );
    assert.equal(remoteTipAfterPush.trim(), committed.commitSha, 'Remote must receive exact delivered commit A, NOT manual commit B');

    // 6. Draft PR fails closed if not pushed (`push_required`) or if remote tip diverged (`remote_tip_mismatch`)
    await assert.rejects(
      () => createOrFindDraftPr(committedRun),
      (err) => err?.statusCode === 409 && err?.code === 'push_required'
    );
    await execFileAsync('git', ['push', 'origin', `${localTipB.trim()}:refs/heads/${wt.branch}`], { cwd: repoDir });
    await assert.rejects(
      () => createOrFindDraftPr({ ...committedRun, delivery: pushed.delivery }),
      (err) => err?.statusCode === 409 && err?.code === 'remote_tip_mismatch'
    );

    // 7. Capture failure (>32MB file) must report `ok: false, liveCaptureOk: false, treeVerified: false`
    const bigFile = path.join(wt.path, 'huge.bin');
    const fh = await fs.open(bigFile, 'w');
    await fh.truncate(33 * 1024 * 1024);
    await fh.close();
    const failedStatus = await inspectRunDeliveryStatus(committedRun);
    assert.equal(failedStatus.ok, false);
    assert.equal(failedStatus.liveCaptureOk, false);
    assert.equal(failedStatus.treeVerified, false);
    assert.ok(failedStatus.liveCaptureError);
    await fs.unlink(bigFile);
  } finally {
    if (recPath) {
      await removeRecoveryWorktree(repoDir, recPath, { worktreesRoot: recRoot }).catch(() => {});
    }
    if (wt?.path) {
      await removeManagedWorktree(repoDir, wt.path, { taskBranch: wt.branch, preserveBranch: false }).catch(() => {});
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Codex P1 Gate identity enforcement, cancel-before-exit write lock, and co-locked DELETE preserving run on cleanup failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-codex-gate-'));
  const dataDir = path.join(root, 'data');
  const wsDir = path.join(root, 'ws');
  await Promise.all([fs.mkdir(dataDir, { recursive: true }), fs.mkdir(wsDir, { recursive: true })]);

  const { server, store, orchestrator, sessionToken } = await createWorkbenchServer({
    dataDir,
    defaultWorkspace: wsDir,
    requireSessionToken: true,
    disableLocalProbe: true,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const authHeaders = { 'Content-Type': 'application/json', 'X-Tenon-Token': sessionToken };

  try {
    // 1. HTTP /approve missing gateId or revision must be rejected with 409 and leave gate open
    const gateRunId = 'run_strict_gate_id';
    store.create({
      id: gateRunId,
      mode: 'full-pipeline',
      title: 'Strict gate replay guard',
      workspaceDir: wsDir,
      status: 'running',
      gate: null,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const gen = orchestrator.nextGeneration(gateRunId);
    const gatePromise = orchestrator.waitForHumanGate(gateRunId, { type: 'plan_approval', message: 'Gate B' }, gen);
    const activeGate = store.get(gateRunId).gate;

    const noIdRes = await fetch(`${base}/api/runs/${gateRunId}/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'approve', spec: 'replayed-old-req' }),
    });
    assert.equal(noIdRes.status, 409);
    assert.equal((await noIdRes.json()).code, 'gate_id_required');
    assert.equal(store.get(gateRunId).status, 'awaiting_approval');

    const noRevRes = await fetch(`${base}/api/runs/${gateRunId}/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'approve', gateId: activeGate.gateId, spec: 'missing-rev' }),
    });
    assert.equal(noRevRes.status, 409);
    assert.equal((await noRevRes.json()).code, 'revision_required');
    assert.equal(store.get(gateRunId).status, 'awaiting_approval');

    const goodRes = await fetch(`${base}/api/runs/${gateRunId}/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'approve', gateId: activeGate.gateId, revision: activeGate.revision, spec: 'ok' }),
    });
    assert.equal(goodRes.status, 200);
    assert.equal((await gatePromise).spec, 'ok');

    // 2. cancelRun() holds workspaceWriteLocks until child handle.exited resolves
    const lockRunId = 'run_delayed_exit_lock';
    store.create({
      id: lockRunId,
      mode: 'codex-exec',
      title: 'Delayed exit lock test',
      workspaceDir: wsDir,
      status: 'running',
      gate: null,
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const lockGen = orchestrator.nextGeneration(lockRunId);
    const lockKey = process.platform === 'win32' ? path.resolve(wsDir).toLowerCase() : path.resolve(wsDir);
    orchestrator.acquireRunSlot(lockRunId, lockGen, { workspaceLockKey: lockKey, workspaceDir: wsDir });

    let resolveExit;
    const exitedPromise = new Promise((r) => { resolveExit = r; });
    let aborted = false;
    orchestrator.setActiveProcess(
      lockRunId,
      { abort: () => { aborted = true; }, exited: exitedPromise },
      lockGen
    );

    assert.equal(orchestrator.cancelRun(lockRunId), true);
    assert.equal(aborted, true);
    assert.equal(orchestrator.isExecutionActive(lockRunId, lockGen), false);
    // Lock MUST STILL be held before child actually exits!
    assert.equal(orchestrator.workspaceWriteLocks.get(lockKey), lockRunId);

    resolveExit();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(orchestrator.workspaceWriteLocks.has(lockKey), false);

    // 3. DELETE /api/runs/:id must keep run record and return 409 cleanup_failed when cleanup fails
    const failDelId = 'run_del_cleanup_fail';
    store.create({
      id: failDelId,
      mode: 'codex-exec',
      title: 'Locked worktree test',
      workspaceDir: wsDir,
      status: 'completed',
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const origCleanup = orchestrator.cleanupRun.bind(orchestrator);
    orchestrator.cleanupRun = async () => ({ ok: false, reason: 'EBUSY worktree locked' });
    try {
      const delFailRes = await fetch(`${base}/api/runs/${failDelId}`, {
        method: 'DELETE',
        headers: { 'X-Tenon-Token': sessionToken },
      });
      assert.equal(delFailRes.status, 409);
      assert.equal((await delFailRes.json()).code, 'cleanup_failed');
      assert.ok(store.get(failDelId), 'Run record MUST be preserved when worktree cleanup fails');
    } finally {
      orchestrator.cleanupRun = origCleanup;
    }
  } finally {
    orchestrator.shutdown();
    await store.flush();
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Codex P1 UpdateManager fail-closed missing Release digest, caller digest conflict, and concurrent download slot lock', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-codex-upd-'));
  const payload = Buffer.from('MZ-TENON-UPDATER-PAYLOAD-v1.0.15');
  const realSha = crypto.createHash('sha256').update(payload).digest('hex');

  try {
    // 1. Release omitting BOTH asset.digest and SHA256SUMS -> startDownload MUST fail closed (even with caller expectedSha256)
    const noDigestUpdater = new UpdateManager({
      currentVersion: '1.0.14',
      platform: 'win32',
      downloadDir: tmpDir,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v1.0.15',
          name: 'TENON v1.0.15',
          assets: [
            {
              name: 'TENON-Setup-1.0.15.exe',
              size: payload.byteLength,
              browser_download_url: 'https://github.com/jiuyang5354/tenon-workbench/releases/download/v1.0.15/TENON-Setup-1.0.15.exe',
            },
          ],
        }),
      }),
    });
    await noDigestUpdater.checkForUpdates();
    await assert.rejects(
      () => noDigestUpdater.startDownload('', '', realSha),
      /缺少官方可信 SHA-256 摘要/
    );

    // 2. launchInstaller() refuses unverified download state even if file exists on disk
    const forgedPath = path.join(tmpDir, 'TENON-Setup-Forged.exe');
    await fs.writeFile(forgedPath, payload);
    noDigestUpdater.downloadState = {
      state: 'downloaded',
      filePath: forgedPath,
      sha256: realSha,
      verifiedSha256: false,
    };
    await assert.rejects(
      () => noDigestUpdater.launchInstaller(),
      /缺少官方可信 SHA-256 完整性验证凭证/
    );

    // 3. Conflicting caller expectedSha256 vs Release asset.digest MUST be rejected
    let downloadFetchCount = 0;
    const concUpdater = new UpdateManager({
      currentVersion: '1.0.14',
      platform: 'win32',
      downloadDir: tmpDir,
      fetchImpl: async (url) => {
        if (String(url).includes('/releases/latest')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              tag_name: 'v1.0.15',
              assets: [
                {
                  name: 'TENON-Setup-1.0.15.exe',
                  size: payload.byteLength,
                  digest: `sha256:${realSha}`,
                  browser_download_url: 'https://github.com/jiuyang5354/tenon-workbench/releases/download/v1.0.15/TENON-Setup-1.0.15.exe',
                },
              ],
            }),
          };
        }
        downloadFetchCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          ok: true,
          status: 200,
          url: String(url),
          headers: new Headers({ 'content-length': String(payload.byteLength) }),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(payload);
              controller.close();
            },
          }),
        };
      },
    });
    await concUpdater.checkForUpdates();
    await assert.rejects(
      () => concUpdater.startDownload('', '', '0'.repeat(64)),
      /与官方 Release 摘要不一致/
    );

    // 4. Concurrent startDownload calls synchronously share the single slot (no duplicate fetch or filename hijack)
    const [r1, r2] = await Promise.all([
      concUpdater.startDownload('', 'TENON-Setup-1.0.15.exe'),
      concUpdater.startDownload('', 'TENON-Hijack.exe'),
    ]);
    assert.equal(r1.download.assetName, 'TENON-Setup-1.0.15.exe');
    assert.equal(r2.download.assetName, 'TENON-Setup-1.0.15.exe');
    for (let i = 0; i < 40 && concUpdater.downloadState.state === 'downloading'; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(downloadFetchCount, 1, 'Concurrent startDownload must only launch 1 fetch');
    assert.equal(concUpdater.downloadState.state, 'downloaded');
    assert.equal(concUpdater.downloadState.verifiedSha256, true);
    assert.equal(concUpdater.downloadState.assetName, 'TENON-Setup-1.0.15.exe');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Codex P1 Loopback bind guard, cross-origin credential redirect block, and fail-closed master key persistence', async () => {
  // 1. Loopback bind host & remoteAddress validation
  assert.equal(assertLoopbackBindHost('127.0.0.1'), '127.0.0.1');
  assert.equal(assertLoopbackBindHost('localhost'), 'localhost');
  assert.throws(() => assertLoopbackBindHost('0.0.0.0'), (e) => e?.code === 'non_loopback_host');
  assert.throws(() => assertLoopbackBindHost('192.168.1.10'), (e) => e?.code === 'non_loopback_host');
  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('10.0.0.5'), false);

  // 2. Cross-origin redirect MUST NOT forward API key headers to target origin
  let evilHits = 0;
  let evilReceivedKey = '';
  const evilServer = http.createServer((req, res) => {
    evilHits += 1;
    evilReceivedKey = String(req.headers['x-api-key'] || req.headers['x-goog-api-key'] || req.headers.authorization || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'leaked' }] }));
  });
  await new Promise((r) => evilServer.listen(0, '127.0.0.1', r));
  const evilBase = `http://127.0.0.1:${evilServer.address().port}`;

  const redirServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `${evilBase}/v1/models` });
    res.end();
  });
  await new Promise((r) => redirServer.listen(0, '127.0.0.1', r));
  const redirBase = `http://127.0.0.1:${redirServer.address().port}`;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-codex-prov-'));
  try {
    for (const protocol of ['anthropic', 'gemini-api', 'openai-compatible']) {
      const testRes = await testProvider({
        kind: 'api',
        protocol,
        baseUrl: redirBase,
        apiKey: 'sk-secret-must-not-leak',
      });
      assert.equal(testRes.ok, false);
      assert.match(testRes.detail, /跨源重定向/);
    }
    assert.equal(evilHits, 0, 'Cross-origin redirect target must receive zero credentialed requests');
    assert.equal(evilReceivedKey, '');

    // 3. Unwritable master key paths MUST fail closed and preserve original plaintext providers.json untouched
    const dataDir = path.join(tmpDir, 'data');
    const blockedPrimaryKey = path.join(tmpDir, 'blocked-key-dir');
    const blockedFallbackKey = path.join(dataDir, '.master.key');
    await Promise.all([
      fs.mkdir(blockedPrimaryKey, { recursive: true }),
      fs.mkdir(blockedFallbackKey, { recursive: true }),
    ]);
    const legacyJson = JSON.stringify({
      version: 1,
      providers: [{ id: 'p_legacy', name: 'Legacy', kind: 'api', protocol: 'openai-compatible', enabled: true, apiKey: 'sk-plain-keep-intact' }],
    });
    const provFile = path.join(dataDir, 'providers.json');
    await fs.writeFile(provFile, legacyJson, 'utf8');

    const failStore = new ProviderStore(dataDir, {
      masterKeyPath: blockedPrimaryKey,
      disableLocalProbe: true,
    });
    await assert.rejects(() => failStore.init(), (err) => err?.code === 'master_key_persist_failed');
    const diskAfter = await fs.readFile(provFile, 'utf8');
    assert.equal(diskAfter, legacyJson, 'Original providers.json must remain intact when master key cannot be persisted');
  } finally {
    await new Promise((r) => redirServer.close(r));
    await new Promise((r) => evilServer.close(r));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Codex P1/P2 Workflow draft version check, untruncated current turn handoff, RunStore dirty retention, rule diagnostics, and compact MCP JSON', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-codex-misc-'));
  try {
    // 1. WorkflowStore.upsertWorkflow checks expectedDraftVersion atomically
    const wfStore = new WorkflowStore(tmpDir);
    await wfStore.init();
    const graph = { nodes: [{ id: 'n1', kind: 'gemini-plan', title: 'Plan', x: 100, y: 100 }], edges: [], groups: [] };
    const d1 = await wfStore.saveDraft({ graph, expectedVersion: 0 });
    assert.equal(d1.draftVersion, 1);
    await wfStore.saveDraft({ graph, expectedVersion: 1 });
    await assert.rejects(
      () => wfStore.upsertWorkflow({ name: 'Named A', graph, expectedDraftVersion: 1 }),
      (err) => err?.statusCode === 409 && err?.code === 'version_conflict'
    );

    // 2. Orchestrator.buildChatContextPrompt never truncates the current turn even beyond 2,240B
    const storeDir = path.join(tmpDir, 'store');
    const runStore = new RunStore(storeDir);
    await runStore.init();
    const orch = new Orchestrator(runStore);
    const tailSentinel = 'ACCEPTANCE_TAIL_SENTINEL_99887766';
    const longCurrentTurn = `${'详细验收说明 '.repeat(450)}\n${tailSentinel}`;
    const promptOut = orch.buildChatContextPrompt(
      [{ id: 'm1', role: 'user', content: 'old question' }],
      longCurrentTurn,
      {
        id: 'run_handoff_turn',
        prompt: '初始任务',
        approvedContract: { gateId: 'g1', sha256: 'abc', text: 'A'.repeat(4000) },
        delivery: { candidateTreeOid: 'a'.repeat(40) },
      },
      { crossEngine: true, maxBytes: 4000 }
    );
    assert.ok(promptOut.includes(tailSentinel), 'Current turn tail acceptance condition must not be truncated');

    // 3. RunStore retains `_saveDirty` after write failure so subsequent `flush()` persists, and `flush()` throws if still blocked
    const blockDir = path.join(tmpDir, 'blocked-store');
    await fs.mkdir(blockDir, { recursive: true });
    const failingStore = new RunStore(blockDir);
    await failingStore.init();
    // Create a directory at `runs.json` so atomic rename fails cleanly
    await fs.mkdir(failingStore.filePath, { recursive: true });
    failingStore.create({
      id: 'run_persist_retry',
      mode: 'agent-chat',
      title: 'Must survive retry',
      workspaceDir: tmpDir,
      status: 'completed',
      events: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await assert.rejects(() => failingStore.flush());
    assert.equal(failingStore._saveDirty, true, '_saveDirty must remain true after write failure');
    // Clear blocker directory -> next flush() MUST succeed and persist the run!
    await fs.rm(failingStore.filePath, { recursive: true, force: true });
    await failingStore.flush();
    assert.equal(failingStore._saveDirty, false);
    const verifiedStore = new RunStore(blockDir);
    await verifiedStore.init();
    assert.ok(verifiedStore.get('run_persist_retry'));
    verifiedStore.dispose();
    failingStore.dispose();
    runStore.dispose();

    // 4. Scoped repo rules reports skippedChanged and skippedOverBudget explicitly
    const ruleRepo = path.join(tmpDir, 'rule-repo');
    await fs.mkdir(ruleRepo, { recursive: true });
    await fs.writeFile(path.join(ruleRepo, 'AGENTS.md'), '# Rule A\nUse strict mode.\n', 'utf8');
    await fs.writeFile(path.join(ruleRepo, 'CLAUDE.md'), '# Rule B\n' + 'X'.repeat(500), 'utf8');
    const discovered = await discoverRepoRules(ruleRepo);
    const agentsRule = discovered.rules.find((r) => r.relPath === 'AGENTS.md');
    const claudeRule = discovered.rules.find((r) => r.relPath === 'CLAUDE.md');
    // Modify AGENTS.md after preview so pinned sha256 mismatches
    await fs.writeFile(path.join(ruleRepo, 'AGENTS.md'), '# Rule A\nTAMPERED!\n', 'utf8');
    const inj = await resolveSelectedRepoRulesForPrompt(
      ruleRepo,
      [
        { relPath: 'AGENTS.md', sha256: agentsRule.sha256 },
        { relPath: 'CLAUDE.md', sha256: claudeRule.sha256 },
      ],
      200 // tight budget to trigger skippedOverBudget on CLAUDE.md
    );
    assert.equal(inj.injectedCount, 0);
    assert.equal(inj.skippedChanged.length, 1);
    assert.equal(inj.skippedChanged[0].relPath, 'AGENTS.md');
    assert.equal(inj.skippedOverBudget.length, 1);
    assert.equal(inj.skippedOverBudget[0].relPath, 'CLAUDE.md');

    // 5. MCP stdio `tenon_get_handoff` format=json respects exact UTF-8 byte budget without pretty-print bloat
    const mcpDataDir = path.join(tmpDir, 'mcp-data');
    await fs.mkdir(mcpDataDir, { recursive: true });
    await fs.writeFile(
      path.join(mcpDataDir, 'runs.json'),
      JSON.stringify([
        {
          id: 'run_mcp_budget',
          mode: 'full-pipeline',
          title: 'MCP compact JSON budget test',
          prompt: '实现一个极其详尽的多模块重构与安全加固需求 '.repeat(40),
          workspaceDir: ruleRepo,
          status: 'completed',
          approvedContract: { gateId: 'g1', sha256: 'abc', text: '步骤清单 '.repeat(60) },
          delivery: { baseBranch: 'main', taskBranch: 'tenon/run_mcp_budget', reviewedTreeOid: 'b'.repeat(40) },
          messages: Array.from({ length: 8 }, (_, i) => ({
            id: `m${i}`,
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: `对话内容 ${i} ` + '测试文本 '.repeat(30),
          })),
          events: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]),
      'utf8'
    );
    const mcpScript = path.resolve(process.cwd(), 'scripts', 'tenon-mcp-stdio.mjs');
    const mcpOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [mcpScript, '--data-dir', mcpDataDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', () => resolve(stdout));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'tenon_get_handoff', arguments: { runId: 'run_mcp_budget', format: 'json', maxBytes: 1800 } },
        }) + '\n'
      );
      child.stdin.end();
    });
    const mcpResp = mcpOut
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((m) => m.id === 2);
    assert.ok(mcpResp?.result);
    assert.equal(mcpResp.result.isError, false);
    const jsonText = mcpResp.result.content[0].text;
    assert.ok(Buffer.byteLength(jsonText, 'utf8') <= 1800, `MCP JSON text exceeded budget: ${Buffer.byteLength(jsonText, 'utf8')}B`);
    assert.equal(JSON.parse(jsonText).schemaVersion, 'tenon.handoff.v1');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Codex Round-2 regressions: immutable review snapshot, confirmedTreeOid override, legacy ledger push guard, mandatory SHA rules, primary key split-brain guard, and draft preservation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tenon-codex-r2-'));
  const repoDir = path.join(root, 'repo');
  const bareDir = path.join(root, 'remote.git');
  const otherWs = path.join(root, 'other-ws');
  await Promise.all([
    fs.mkdir(repoDir, { recursive: true }),
    fs.mkdir(bareDir, { recursive: true }),
    fs.mkdir(otherWs, { recursive: true }),
  ]);

  let snapDir = null;
  try {
    await execFileAsync('git', ['init', '--bare', bareDir]);
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'index.js'), 'export const x = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    await execFileAsync('git', ['remote', 'add', 'origin', bareDir], { cwd: repoDir });

    const baseline = await inspectGitBaseline(repoDir);
    await fs.writeFile(path.join(repoDir, 'index.js'), 'export const x = 2;\n', 'utf8');
    const candA = await captureCandidateTree(repoDir);
    assert.equal(candA.ok, true);

    // 1. Immutable read-only review snapshot stays at tree A even if live disk changes to B!
    await fs.writeFile(path.join(repoDir, 'index.js'), 'export const x = 999;\n', 'utf8');
    const snap = await createReadOnlyTreeSnapshot(repoDir, candA.treeOid);
    assert.equal(snap.ok, true);
    snapDir = snap.dir;
    const snapContent = (await fs.readFile(path.join(snap.treeDir, 'index.js'), 'utf8')).replace(/\r\n/g, '\n');
    assert.equal(snapContent, 'export const x = 2;\n');

    // 2. Explicit unreviewed override MUST bind to exact confirmedTreeOid
    const candB = await captureCandidateTree(repoDir);
    const driftedRun = {
      id: 'run_r2_override',
      mode: 'full-pipeline',
      title: 'Override tree pin check',
      workspaceDir: repoDir,
      effectiveWorkDir: repoDir,
      isGitRepo: true,
      status: 'completed',
      reviewVerdict: { passed: true, summary: 'ok', blocking: [], suggestions: [] },
      delivery: {
        ...createInitialDeliveryLedger(baseline, { taskBranch: 'tenon/run_r2_override' }),
        reviewedTreeOid: candA.treeOid,
      },
    };
    await assert.rejects(
      () => commitRunDeliverable(driftedRun, { message: 'feat: unpinned', allowUnreviewedDrift: true }),
      (e) => e?.statusCode === 409 && e?.code === 'confirmed_tree_mismatch'
    );
    await assert.rejects(
      () => commitRunDeliverable(driftedRun, { message: 'feat: stale pin', allowUnreviewedDrift: true, confirmedTreeOid: candA.treeOid }),
      (e) => e?.statusCode === 409 && e?.code === 'confirmed_tree_mismatch'
    );
    const okOverride = await commitRunDeliverable(driftedRun, {
      message: 'feat: confirmed B',
      allowUnreviewedDrift: true,
      confirmedTreeOid: candB.treeOid,
    });
    assert.equal(okOverride.ok, true);
    assert.equal(okOverride.delivery.unreviewedCommitTreeOid, candB.treeOid);

    // 3. Push rejects ledger whose commitTreeOid mismatches actual commit^{tree}
    const tamperedLedgerRun = {
      ...driftedRun,
      delivery: {
        ...okOverride.delivery,
        commitTreeOid: candA.treeOid, // does NOT match commitSha^{tree} (which is candB)
      },
    };
    await assert.rejects(
      () => pushRunDeliverable(tamperedLedgerRun, { remote: 'origin' }),
      (e) => e?.statusCode === 409 && e?.code === 'commit_tree_mismatch'
    );

    // 4. Server-side repo rules reject bare unpinned strings AND cross-workspace pins
    await fs.writeFile(path.join(repoDir, 'AGENTS.md'), '# Repo Rule\n', 'utf8');
    const disc = await discoverRepoRules(repoDir);
    const realSha = disc.rules[0].sha256;
    const unpinnedRes = await resolveSelectedRepoRulesForPrompt(repoDir, [
      'AGENTS.md',
      { relPath: 'AGENTS.md', sha256: '' },
      { relPath: 'AGENTS.md', sha256: realSha, workspaceDir: otherWs },
    ]);
    assert.equal(unpinnedRes.injectedCount, 0);
    assert.equal(unpinnedRes.skippedUnpinned.length, 2);
    assert.equal(unpinnedRes.skippedWrongWorkspace.length, 1);

    // 5. Existing unreadable/empty primary master.key MUST fail closed and NEVER create secondary .master.key
    const provDataDir = path.join(root, 'prov-data');
    const emptyPrimaryKey = path.join(root, 'primary-master.key');
    await fs.mkdir(provDataDir, { recursive: true });
    await fs.writeFile(emptyPrimaryKey, '', 'utf8'); // 0-byte primary key file
    const pStore = new ProviderStore(provDataDir, { masterKeyPath: emptyPrimaryKey, disableLocalProbe: true });
    await pStore.init();
    await assert.rejects(
      () => pStore.upsert({ name: 'Test', kind: 'api', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:9', apiKey: 'sk-test-123' }),
      (e) => e?.code === 'master_key_persist_failed'
    );
    let fallbackCreated = true;
    try { await fs.access(path.join(provDataDir, '.master.key')); } catch { fallbackCreated = false; }
    assert.equal(fallbackCreated, false, 'Must NEVER create secondary .master.key when primary master.key exists');

    // 6. WorkflowStore.upsertWorkflow without expectedDraftVersion preserves existing shared draft untouched
    const wfDir = path.join(root, 'wf-data');
    const wfStore = new WorkflowStore(wfDir);
    await wfStore.init();
    const g1 = { nodes: [{ id: 'n1', kind: 'gemini-plan', title: 'Draft v1', x: 10, y: 10 }], edges: [], groups: [] };
    const g2 = { nodes: [{ id: 'n2', kind: 'codex-exec', title: 'Named Only', x: 20, y: 20 }], edges: [], groups: [] };
    await wfStore.saveDraft({ name: 'Keep Shared Draft', graph: g1, expectedVersion: 0 });
    await wfStore.upsertWorkflow({ name: 'Named Without Draft Version', graph: g2 });
    const stAfter = wfStore.getState();
    assert.equal(stAfter.draft.name, 'Keep Shared Draft');
    assert.equal(stAfter.draft.version, 1);
    assert.equal(stAfter.workflows.length, 1);
    assert.equal(stAfter.workflows[0].name, 'Named Without Draft Version');
  } finally {
    if (snapDir) await removeReadOnlyTreeSnapshot(snapDir).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});
