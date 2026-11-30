import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from './atomic-fs.mjs';

const MAX_WORKFLOWS = 100;

export class WorkflowConflictError extends Error {
  constructor(message, { currentVersion, latest, target = 'draft' } = {}) {
    super(message);
    this.name = 'WorkflowConflictError';
    this.statusCode = 409;
    this.code = 'version_conflict';
    this.payload = {
      target,
      currentVersion,
      latest,
    };
  }
}

function parseExpectedVersion(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    const err = new Error('expectedVersion 必须为非负整数');
    err.statusCode = 400;
    err.code = 'invalid_expected_version';
    throw err;
  }
  return num;
}

function normalizeRecordVersion(raw, fallback = 1) {
  const num = Number(raw);
  return Number.isInteger(num) && num >= 1 ? num : fallback;
}

function sanitizeViewport(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const panX = Number(raw.panX);
  const panY = Number(raw.panY);
  const zoom = Number(raw.zoom);
  if (!Number.isFinite(panX) || !Number.isFinite(panY) || !Number.isFinite(zoom)) {
    return null;
  }
  return {
    panX: Math.round(panX * 100) / 100,
    panY: Math.round(panY * 100) / 100,
    zoom: Math.max(0.25, Math.min(2.0, Math.round(zoom * 1000) / 1000)),
  };
}

function sanitizeGraph(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nodes)) {
    return null;
  }
  const seenNodeIds = new Set();
  const nodes = raw.nodes
    .filter((n) => n && typeof n === 'object')
    .slice(0, 120)
    .map((n, idx) => {
      const baseId = typeof n.id === 'string' && n.id.trim() ? n.id.trim().slice(0, 80) : `n-${idx + 1}`;
      let uniqueId = baseId;
      let suffix = 2;
      while (seenNodeIds.has(uniqueId)) {
        const tag = `-${suffix}`;
        uniqueId = `${baseId.slice(0, Math.max(1, 80 - tag.length))}${tag}`;
        suffix += 1;
      }
      seenNodeIds.add(uniqueId);
      return {
        id: uniqueId,
        kind: typeof n.kind === 'string' && n.kind.trim() ? n.kind.trim().slice(0, 48) : 'codex-exec',
        title: typeof n.title === 'string' ? n.title.slice(0, 120) : '',
        subtitle: typeof n.subtitle === 'string' ? n.subtitle.slice(0, 200) : '',
        prompt: typeof n.prompt === 'string' ? n.prompt.slice(0, 12_000) : '',
        model: typeof n.model === 'string' ? n.model.trim().slice(0, 160) : '',
        effort: typeof n.effort === 'string' ? n.effort.trim().slice(0, 32) : '',
        x: Number.isFinite(Number(n.x)) ? Math.round(Number(n.x)) : 80,
        y: Number.isFinite(Number(n.y)) ? Math.round(Number(n.y)) : 120,
        w: Number.isFinite(Number(n.w)) ? Math.round(Number(n.w)) : 296,
        h: Number.isFinite(Number(n.h)) && Number(n.h) > 0 ? Math.round(Number(n.h)) : null,
        status: typeof n.status === 'string' ? n.status.slice(0, 24) : 'idle',
        muted: Boolean(n.muted),
        collapsed: Boolean(n.collapsed),
        cotOpen: Boolean(n.cotOpen),
        params: Array.isArray(n.params) ? n.params.slice(0, 16) : [],
        toggles: Array.isArray(n.toggles) ? n.toggles.slice(0, 12) : [],
        steps: Array.isArray(n.steps) ? n.steps.slice(0, 12) : [],
        outputMd: typeof n.outputMd === 'string' ? n.outputMd.slice(0, 60_000) : '',
        summarySource: typeof n.summarySource === 'string' ? n.summarySource.slice(0, 32) : '',
        durationMs: Number.isFinite(Number(n.durationMs)) ? Math.max(0, Math.round(Number(n.durationMs))) : 0,
      };
    });

  const idSet = new Set(nodes.map((n) => n.id));
  const adjacency = new Map();
  for (const id of idSet) adjacency.set(id, new Set());

  const canReach = (from, goal, visited = new Set()) => {
    if (from === goal) return true;
    if (visited.has(from)) return false;
    visited.add(from);
    const nexts = adjacency.get(from);
    if (!nexts) return false;
    for (const nxt of nexts) {
      if (canReach(nxt, goal, visited)) return true;
    }
    return false;
  };

  const edges = [];
  if (Array.isArray(raw.edges)) {
    const rawEdges = raw.edges
      .filter((e) => e && typeof e === 'object' && idSet.has(e.source) && idSet.has(e.target) && e.source !== e.target)
      .slice(0, 400);
    for (let idx = 0; idx < rawEdges.length; idx += 1) {
      const e = rawEdges[idx];
      if (adjacency.get(e.source)?.has(e.target)) continue;
      // Enforce strict DAG invariant on persistence: drop any edge that creates a multi-node cycle
      if (canReach(e.target, e.source)) continue;
      adjacency.get(e.source).add(e.target);
      edges.push({
        id: typeof e.id === 'string' && e.id.trim() ? e.id.trim().slice(0, 80) : `e-${idx + 1}`,
        source: e.source,
        target: e.target,
      });
    }
  }

  const validAccents = new Set(['sage', 'slate', 'amber', 'violet', 'rose']);
  const groups = Array.isArray(raw.groups)
    ? raw.groups
        .filter((g) => g && typeof g === 'object' && Array.isArray(g.nodeIds))
        .slice(0, 40)
        .map((g, idx) => ({
          id: typeof g.id === 'string' && g.id.trim() ? g.id.trim().slice(0, 80) : `grp-${idx + 1}`,
          title: typeof g.title === 'string' && g.title.trim() ? g.title.trim().slice(0, 80) : `节点组 #${idx + 1}`,
          accent: validAccents.has(g.accent) ? g.accent : 'sage',
          nodeIds: Array.from(new Set(g.nodeIds.filter((nid) => idSet.has(nid)))),
          collapsed: Boolean(g.collapsed),
        }))
        .filter((g) => g.nodeIds.length > 0)
    : [];

  return { nodes, edges, groups };
}

/**
 * Pre-flight DAG validator executed before running a workflow graph:
 * explicitly reports duplicate node IDs, dangling edges, self-loops, or multi-node cycles
 * instead of silently dropping them.
 */
export function validateExecutableGraph(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    return {
      ok: false,
      errors: [{ code: 'empty_graph', message: '工作流至少需要包含 1 个有效节点' }],
      nodeCount: 0,
      edgeCount: 0,
    };
  }

  const idSet = new Set();
  for (let i = 0; i < raw.nodes.length; i += 1) {
    const n = raw.nodes[i];
    const id = typeof n?.id === 'string' ? n.id.trim() : '';
    if (!id) {
      errors.push({ code: 'missing_node_id', message: `第 ${i + 1} 个节点缺少唯一 ID` });
      continue;
    }
    if (idSet.has(id)) {
      errors.push({ code: 'duplicate_node_id', nodeId: id, message: `检测到重复节点 ID：${id}` });
    }
    idSet.add(id);
  }

  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
  const adjacency = new Map();
  for (const id of idSet) adjacency.set(id, new Set());

  const canReach = (from, goal, visited = new Set()) => {
    if (from === goal) return true;
    if (visited.has(from)) return false;
    visited.add(from);
    for (const nxt of adjacency.get(from) || []) {
      if (canReach(nxt, goal, visited)) return true;
    }
    return false;
  };

  for (const e of rawEdges) {
    const src = typeof e?.source === 'string' ? e.source.trim() : '';
    const dst = typeof e?.target === 'string' ? e.target.trim() : '';
    if (!src || !dst || !idSet.has(src) || !idSet.has(dst)) {
      errors.push({
        code: 'dangling_edge',
        message: `连线 ${src || '?'} -> ${dst || '?'} 引用了不存在的节点`,
      });
      continue;
    }
    if (src === dst) {
      errors.push({ code: 'self_loop', message: `节点 ${src} 存在自环连线` });
      continue;
    }
    if (canReach(dst, src)) {
      errors.push({
        code: 'cycle_detected',
        source: src,
        target: dst,
        message: `检测到有向环路：连线 ${src} -> ${dst} 破坏了 DAG 拓扑顺序`,
      });
      continue;
    }
    adjacency.get(src).add(dst);
  }

  return {
    ok: errors.length === 0,
    errors,
    nodeCount: raw.nodes.length,
    edgeCount: rawEdges.length,
  };
}

export class WorkflowStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'workflows.json');
    this.state = {
      version: 1,
      activeWorkflowId: null,
      draft: null,
      workflows: [],
    };
    this._saveQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const workflows = Array.isArray(parsed.workflows)
          ? parsed.workflows
              .filter((w) => w && typeof w === 'object' && w.id && w.graph)
              .map((w) => {
                const graph = sanitizeGraph(w.graph);
                if (!graph) return null;
                return {
                  id: String(w.id).slice(0, 80),
                  name: String(w.name || '未命名工作流').trim().slice(0, 80) || '未命名工作流',
                  version: normalizeRecordVersion(w.version, 1),
                  graph,
                  viewport: sanitizeViewport(w.viewport),
                  lastTaskPrompt: typeof w.lastTaskPrompt === 'string' ? w.lastTaskPrompt.slice(0, 8000) : '',
                  nodeCount: graph.nodes.length,
                  edgeCount: graph.edges.length,
                  createdAt: w.createdAt || new Date().toISOString(),
                  updatedAt: w.updatedAt || new Date().toISOString(),
                };
              })
              .filter(Boolean)
              .slice(0, MAX_WORKFLOWS)
          : [];

        let draft = null;
        if (parsed.draft && typeof parsed.draft === 'object') {
          const graph = sanitizeGraph(parsed.draft.graph);
          if (graph && graph.nodes.length > 0) {
            draft = {
              version: normalizeRecordVersion(parsed.draft.version, 1),
              name: typeof parsed.draft.name === 'string' ? parsed.draft.name.slice(0, 80) : '',
              activeWorkflowId: typeof parsed.draft.activeWorkflowId === 'string' ? parsed.draft.activeWorkflowId.slice(0, 80) : null,
              graph,
              viewport: sanitizeViewport(parsed.draft.viewport),
              lastTaskPrompt: typeof parsed.draft.lastTaskPrompt === 'string' ? parsed.draft.lastTaskPrompt.slice(0, 8000) : '',
              lastClusterReportMd: typeof parsed.draft.lastClusterReportMd === 'string' ? parsed.draft.lastClusterReportMd.slice(0, 60_000) : '',
              updatedAt: parsed.draft.updatedAt || new Date().toISOString(),
            };
          }
        }

        const activeId =
          typeof parsed.activeWorkflowId === 'string' && workflows.some((w) => w.id === parsed.activeWorkflowId)
            ? parsed.activeWorkflowId
            : null;

        this.state = {
          version: 1,
          activeWorkflowId: activeId,
          draft,
          workflows,
        };
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn('[TENON] Failed to load workflows.json, starting fresh:', err?.message || err);
      }
    }
  }

  _runSerializedMutation(fn) {
    const run = this._saveQueue
      .catch(() => {})
      .then(async () => {
        const { nextState, result } = await fn(this.state);
        await atomicWriteFile(this.filePath, JSON.stringify(nextState, null, 2));
        this.state = nextState;
        return result;
      });
    this._saveQueue = run.catch(() => {});
    return run;
  }

  async flush() {
    try {
      await this._saveQueue;
    } catch {
      // ignore flush error during shutdown
    }
  }

  getState() {
    return {
      activeWorkflowId: this.state.activeWorkflowId,
      draft: this.state.draft,
      draftVersion: this.state.draft ? normalizeRecordVersion(this.state.draft.version, 1) : 0,
      workflows: this.state.workflows,
    };
  }

  get(id) {
    return this.state.workflows.find((w) => w.id === id) || null;
  }

  async saveDraft(payload = {}) {
    const graph = sanitizeGraph(payload.graph);
    if (!graph || graph.nodes.length === 0) {
      throw new Error('工作流画布至少需要包含一个有效节点');
    }
    const expectedVersion = parseExpectedVersion(payload.expectedVersion);

    return this._runSerializedMutation((curState) => {
      const currentVersion = curState.draft ? normalizeRecordVersion(curState.draft.version, 1) : 0;
      if (expectedVersion !== null && expectedVersion !== currentVersion) {
        throw new WorkflowConflictError(
          `草稿版本冲突（期望 v${expectedVersion}，磁盘当前为 v${currentVersion}），请先刷新后再保存`,
          { target: 'draft', currentVersion, latest: curState.draft }
        );
      }

      const now = new Date().toISOString();
      const activeWorkflowId =
        typeof payload.activeWorkflowId === 'string' &&
        curState.workflows.some((w) => w.id === payload.activeWorkflowId)
          ? payload.activeWorkflowId
          : null;
      const nextVersion = currentVersion + 1;

      const nextDraft = {
        version: nextVersion,
        name: typeof payload.name === 'string' ? payload.name.trim().slice(0, 80) : '',
        activeWorkflowId,
        graph,
        viewport: sanitizeViewport(payload.viewport),
        lastTaskPrompt: typeof payload.lastTaskPrompt === 'string' ? payload.lastTaskPrompt.slice(0, 8000) : '',
        lastClusterReportMd: typeof payload.lastClusterReportMd === 'string' ? payload.lastClusterReportMd.slice(0, 60_000) : '',
        updatedAt: now,
      };

      const nextState = {
        ...curState,
        activeWorkflowId,
        draft: nextDraft,
      };
      return {
        nextState,
        result: { ok: true, version: nextVersion, draftVersion: nextVersion, updatedAt: now },
      };
    });
  }

  async upsertWorkflow(payload = {}) {
    const graph = sanitizeGraph(payload.graph);
    if (!graph || graph.nodes.length === 0) {
      throw new Error('保存的工作流至少需要包含一个有效节点');
    }
    const expectedVersion = parseExpectedVersion(payload.expectedVersion);
    const expectedDraftVersion = parseExpectedVersion(payload.expectedDraftVersion);

    return this._runSerializedMutation((curState) => {
      const targetId = payload.id ? String(payload.id).trim() : '';
      const existingIdx = targetId ? curState.workflows.findIndex((w) => w.id === targetId) : -1;
      const existing = existingIdx >= 0 ? curState.workflows[existingIdx] : null;

      if (targetId && !existing && expectedVersion !== null && expectedVersion > 0) {
        throw new WorkflowConflictError(
          `工作流 ${targetId} 已被其他窗口删除（期望 v${expectedVersion}）`,
          { target: 'workflow', currentVersion: 0, latest: null }
        );
      }

      if (existing && expectedVersion !== null) {
        const currentVersion = normalizeRecordVersion(existing.version, 1);
        if (expectedVersion !== currentVersion) {
          throw new WorkflowConflictError(
            `工作流「${existing.name}」版本冲突（期望 v${expectedVersion}，当前为 v${currentVersion}）`,
            { target: 'workflow', currentVersion, latest: existing }
          );
        }
      }

      const curDraftVer = curState.draft ? normalizeRecordVersion(curState.draft.version, 1) : 0;
      if (expectedDraftVersion !== null && expectedDraftVersion !== curDraftVer) {
        throw new WorkflowConflictError(
          `共享草稿版本冲突（期望 v${expectedDraftVersion}，磁盘当前为 v${curDraftVer}），请先刷新后再保存`,
          { target: 'draft', currentVersion: curDraftVer, latest: curState.draft }
        );
      }

      const cleanName = String(payload.name ?? existing?.name ?? '').trim().slice(0, 80);
      if (!cleanName) {
        throw new Error('请填写工作流名称');
      }
      const now = new Date().toISOString();
      const viewport = sanitizeViewport(payload.viewport);
      const lastTaskPrompt = typeof payload.lastTaskPrompt === 'string'
        ? payload.lastTaskPrompt.slice(0, 8000)
        : (existing?.lastTaskPrompt || '');

      const nextWfVersion = existing ? normalizeRecordVersion(existing.version, 1) + 1 : 1;
      const record = {
        id: existing?.id || `wf_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        name: cleanName,
        version: nextWfVersion,
        graph,
        viewport,
        lastTaskPrompt,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };

      const nextWorkflows = [...curState.workflows];
      if (existingIdx >= 0) {
        nextWorkflows[existingIdx] = record;
      } else {
        nextWorkflows.unshift(record);
        if (nextWorkflows.length > MAX_WORKFLOWS) {
          nextWorkflows.length = MAX_WORKFLOWS;
        }
      }

      // Never silently overwrite an existing shared draft unless caller explicitly proved matching `expectedDraftVersion`!
      const shouldUpdateDraft = expectedDraftVersion !== null || curDraftVer === 0;
      const nextDraft = shouldUpdateDraft
        ? {
            version: curDraftVer + 1,
            name: record.name,
            activeWorkflowId: record.id,
            graph,
            viewport,
            lastTaskPrompt,
            lastClusterReportMd: typeof payload.lastClusterReportMd === 'string' ? payload.lastClusterReportMd.slice(0, 60_000) : '',
            updatedAt: now,
          }
        : curState.draft;

      const nextState = {
        ...curState,
        activeWorkflowId: record.id,
        draft: nextDraft,
        workflows: nextWorkflows,
      };
      return { nextState, result: record };
    });
  }

  async renameWorkflow(id, name, options = {}) {
    const cleanId = String(id || '').trim();
    const cleanName = String(name || '').trim().slice(0, 80);
    if (!cleanName) throw new Error('工作流名称不能为空');
    const expectedVersion = parseExpectedVersion(options.expectedVersion);

    return this._runSerializedMutation((curState) => {
      const idx = curState.workflows.findIndex((w) => w.id === cleanId);
      if (idx < 0) {
        return { nextState: curState, result: null };
      }
      const existing = curState.workflows[idx];
      const currentVersion = normalizeRecordVersion(existing.version, 1);
      if (expectedVersion !== null && expectedVersion !== currentVersion) {
        throw new WorkflowConflictError(
          `工作流「${existing.name}」版本冲突（期望 v${expectedVersion}，当前为 v${currentVersion}）`,
          { target: 'workflow', currentVersion, latest: existing }
        );
      }

      const now = new Date().toISOString();
      const updated = {
        ...existing,
        name: cleanName,
        version: currentVersion + 1,
        updatedAt: now,
      };
      const nextWorkflows = [...curState.workflows];
      nextWorkflows[idx] = updated;

      let nextDraft = curState.draft;
      if (curState.draft && curState.draft.activeWorkflowId === updated.id) {
        nextDraft = {
          ...curState.draft,
          version: normalizeRecordVersion(curState.draft.version, 1) + 1,
          name: cleanName,
          updatedAt: now,
        };
      }

      return {
        nextState: {
          ...curState,
          draft: nextDraft,
          workflows: nextWorkflows,
        },
        result: updated,
      };
    });
  }

  async deleteWorkflow(id) {
    const cleanId = String(id || '').trim();
    return this._runSerializedMutation((curState) => {
      const idx = curState.workflows.findIndex((w) => w.id === cleanId);
      if (idx < 0) {
        return { nextState: curState, result: false };
      }
      const nextWorkflows = curState.workflows.filter((w) => w.id !== cleanId);
      const nextActiveId = curState.activeWorkflowId === cleanId ? null : curState.activeWorkflowId;
      let nextDraft = curState.draft;
      if (curState.draft && curState.draft.activeWorkflowId === cleanId) {
        nextDraft = {
          ...curState.draft,
          version: normalizeRecordVersion(curState.draft.version, 1) + 1,
          activeWorkflowId: null,
          updatedAt: new Date().toISOString(),
        };
      }
      return {
        nextState: {
          ...curState,
          activeWorkflowId: nextActiveId,
          draft: nextDraft,
          workflows: nextWorkflows,
        },
        result: true,
      };
    });
  }
}
