import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from './atomic-fs.mjs';

function isResponseWritable(res) {
  return Boolean(res && !res.writableEnded && !res.destroyed && !res.closed && res.writable !== false);
}

export class RunStore {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'runs.json');
    this.runs = new Map();
    this.subscribers = new Map(); // runId -> Set<res>
    this.globalSubscribers = new Set();
    this.saveTimer = null;
    this._saveDirty = false;
    this._saveEpoch = 0;
    this._saveInFlight = null;
    this._saveRetryCount = 0;
    this._lastSaveError = null;
    this._retryTimer = null;
    this._disposed = false;
    this._onEvict = typeof options.onEvict === 'function' ? options.onEvict : null;
    this._runCleanupHooks = new WeakMap();
    this._globalCleanupHooks = new WeakMap();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    let recovered = false;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        const nowIso = new Date().toISOString();
        for (const item of list) {
          if (item && item.id) {
            let itemChanged = false;
            if (!Array.isArray(item.events)) {
              item.events = [];
              itemChanged = true;
            }
            // Backfill monotonic SSE event sequence numbers for legacy runs
            let maxSeq = Number.isInteger(item.eventSeq) && item.eventSeq >= 0 ? item.eventSeq : 0;
            let runningSeq = 0;
            for (const ev of item.events) {
              if (!ev || typeof ev !== 'object') continue;
              if (Number.isInteger(ev.seq) && ev.seq > 0) {
                runningSeq = Math.max(runningSeq, ev.seq);
              } else {
                runningSeq += 1;
                ev.seq = runningSeq;
                itemChanged = true;
              }
              if (ev.seq > maxSeq) maxSeq = ev.seq;
            }
            if (item.eventSeq !== maxSeq) {
              item.eventSeq = maxSeq;
              itemChanged = true;
            }
            // Any run left in running or awaiting_approval state across server restart is marked interrupted
            if (item.status === 'running' || item.status === 'awaiting_approval') {
              item.status = 'interrupted';
              item.gate = null;
              itemChanged = true;
            }
            if (item.gemini && item.gemini.status === 'running') {
              item.gemini.status = 'interrupted';
              itemChanged = true;
            }
            if (item.codex && item.codex.status === 'running') {
              item.codex.status = 'interrupted';
              itemChanged = true;
            }
            if (Array.isArray(item.messages)) {
              for (const msg of item.messages) {
                if (!msg || typeof msg !== 'object') continue;
                if (msg.status === 'running') {
                  msg.status = 'interrupted';
                  msg.liveStep = null;
                  if (!msg.error) {
                    msg.error = '服务重启导致本次回复中断';
                  }
                  itemChanged = true;
                } else if (msg.liveStep) {
                  msg.liveStep = null;
                  itemChanged = true;
                }
                if (Array.isArray(msg.trace)) {
                  for (const step of msg.trace) {
                    if (step && step.status === 'running') {
                      step.status = 'error';
                      itemChanged = true;
                    }
                  }
                }
              }
            }
            if (itemChanged) {
              item.updatedAt = nowIso;
              recovered = true;
            }
            this.runs.set(item.id, item);
          }
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn('[RunStore] Could not load persisted runs:', err.message);
      }
    }
    if (recovered) {
      this.scheduleSave();
    }
  }

  scheduleSave() {
    this._saveEpoch += 1;
    this._saveDirty = true;
    if (this._disposed) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this._drainSaveQueue();
    }, 300);
    if (typeof this.saveTimer.unref === 'function') {
      this.saveTimer.unref();
    }
  }

  async _drainSaveQueue({ throwOnError = false } = {}) {
    // Strict single-flight loop: re-check `this._saveInFlight` after every await so two waiters can NEVER overlap writes!
    while (this._saveInFlight) {
      await this._saveInFlight.catch(() => {});
    }
    if (!this._saveDirty || this._disposed) {
      if (throwOnError && this._lastSaveError) throw this._lastSaveError;
      return;
    }

    let drainErr = null;
    const myWrite = (async () => {
      while (this._saveDirty && !this._disposed) {
        const epochAtStart = this._saveEpoch;
        try {
          const allOrdered = this.list();
          const ordered = allOrdered.slice(0, 60);
          const evicted = allOrdered.slice(60);
          await atomicWriteFile(this.filePath, JSON.stringify(ordered, null, 2));
          this._saveRetryCount = 0;
          this._lastSaveError = null;
          if (this._saveEpoch === epochAtStart) {
            this._saveDirty = false;
            // Only evict runs when no concurrent update modified the store during the async write
            if (evicted.length > 0) {
              for (const evRun of evicted) {
                const live = this.runs.get(evRun.id);
                if (live && live.updatedAt === evRun.updatedAt) {
                  this.runs.delete(evRun.id);
                  if (this._onEvict) {
                    try { this._onEvict(evRun); } catch { /* ignore */ }
                  }
                }
              }
            }
          }
        } catch (err) {
          this._lastSaveError = err;
          drainErr = err;
          // Retain `_saveDirty = true` so subsequent retries or `flush()` never lose unsaved writes
          console.error('[RunStore] Failed to persist runs:', err.message);
          if (!throwOnError && this._saveRetryCount < 3 && !this._disposed && !this._retryTimer) {
            this._saveRetryCount += 1;
            this._retryTimer = setTimeout(() => {
              this._retryTimer = null;
              if (!this._disposed && this._saveDirty) {
                void this._drainSaveQueue();
              }
            }, 1000);
            if (typeof this._retryTimer.unref === 'function') this._retryTimer.unref();
          }
          break;
        }
      }
    })();
    this._saveInFlight = myWrite;
    try {
      await myWrite;
    } finally {
      if (this._saveInFlight === myWrite) {
        this._saveInFlight = null;
      }
    }
    if (drainErr && throwOnError) {
      throw drainErr;
    }
    if (!drainErr && this._saveDirty && !this._disposed) {
      await this._drainSaveQueue({ throwOnError });
    }
  }

  async flush() {
    if (this._disposed) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._saveInFlight) {
      await this._saveInFlight.catch(() => {});
    }
    while (this._saveDirty && !this._disposed) {
      await this._drainSaveQueue({ throwOnError: true });
    }
    if (this._lastSaveError) {
      throw this._lastSaveError;
    }
  }

  dispose() {
    this._disposed = true;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    this.closeAllStreams();
  }

  create(run) {
    if (!Array.isArray(run.events)) run.events = [];
    if (!Number.isInteger(run.eventSeq) || run.eventSeq < 0) {
      let maxSeq = 0;
      for (const ev of run.events) {
        if (ev && Number.isInteger(ev.seq) && ev.seq > maxSeq) maxSeq = ev.seq;
      }
      run.eventSeq = Math.max(maxSeq, run.events.length);
    }
    this.runs.set(run.id, run);
    this.scheduleSave();
    this.broadcastGlobal('run_created', this.summarize(run));
    return run;
  }

  get(id) {
    return this.runs.get(id) || null;
  }

  list() {
    return Array.from(this.runs.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  summarize(run) {
    return {
      id: run.id,
      mode: run.mode,
      title: run.title,
      pinned: Boolean(run.pinned),
      workspaceDir: run.workspaceDir,
      status: run.status,
      activeStage: run.activeStage,
      geminiModel: run.config?.geminiModel,
      codexModel: run.config?.codexModel || 'default',
      reviewRound: run.reviewRound || 0,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      metrics: run.metrics,
      deliverySummary: run.delivery
        ? {
            taskBranch: run.delivery.taskBranch || null,
            reviewedTreeOid: run.delivery.reviewedTreeOid || null,
            reviewOverridden: Boolean(run.delivery.reviewOverridden),
            commitSha: run.delivery.commitSha || null,
            prUrl: run.delivery.prUrl || null,
          }
        : null,
    };
  }

  remove(id) {
    const existed = this.runs.delete(id);
    if (!existed) return false;
    const set = this.subscribers.get(id);
    if (set) {
      for (const res of Array.from(set)) {
        this.unsubscribe(id, res);
        try {
          if (isResponseWritable(res)) {
            res.write(`event: deleted\ndata: ${JSON.stringify({ id })}\n\n`);
            res.end();
          }
        } catch {
          // Ignore closed stream
        }
      }
      this.subscribers.delete(id);
    }
    this.scheduleSave();
    this.broadcastGlobal('run_deleted', { id });
    return true;
  }

  update(id, mutator) {
    const run = this.runs.get(id);
    if (!run) return null;
    mutator(run);
    run.updatedAt = new Date().toISOString();
    this.scheduleSave();
    this.emit(id, 'state', run, run.eventSeq > 0 ? run.eventSeq : null);
    this.broadcastGlobal('run_updated', this.summarize(run));
    return run;
  }

  appendEvent(id, event) {
    const run = this.runs.get(id);
    if (!run) return null;
    if (!Array.isArray(run.events)) run.events = [];
    const nextSeq = (Number.isInteger(run.eventSeq) ? run.eventSeq : run.events.length) + 1;
    run.eventSeq = nextSeq;
    const enriched = {
      ts: new Date().toISOString(),
      ...event,
      seq: nextSeq,
    };
    run.events.push(enriched);
    if (run.events.length > 600) {
      run.events = run.events.slice(-600);
    }
    run.updatedAt = enriched.ts;
    this.scheduleSave();
    this.emit(id, 'event', enriched, nextSeq);
    return enriched;
  }

  getReplaySlice(id, lastEventId) {
    const run = this.runs.get(id);
    if (!run) return null;
    const latestSeq = Number.isInteger(run.eventSeq) ? run.eventSeq : 0;
    const events = Array.isArray(run.events) ? run.events : [];
    const oldestAvailableSeq = events.length > 0 && Number.isInteger(events[0]?.seq) ? events[0].seq : null;
    const gap = Boolean(
      lastEventId > 0 &&
        ((oldestAvailableSeq !== null && oldestAvailableSeq > lastEventId + 1) ||
          lastEventId > latestSeq ||
          (events.length === 0 && latestSeq > lastEventId))
    );
    const missed = lastEventId > 0
      ? events.filter((ev) => ev && Number.isInteger(ev.seq) && ev.seq > lastEventId)
      : [];
    return {
      gap,
      events: missed,
      oldestAvailableSeq,
      latestSeq,
    };
  }

  subscribe(id, res) {
    if (!isResponseWritable(res)) return;
    if (!this.subscribers.has(id)) {
      this.subscribers.set(id, new Set());
    }
    const set = this.subscribers.get(id);
    if (set.has(res)) return;
    set.add(res);
    if (typeof res.once === 'function') {
      const onClose = () => this.unsubscribe(id, res);
      let hooks = this._runCleanupHooks.get(res);
      if (!hooks) {
        hooks = new Map();
        this._runCleanupHooks.set(res, hooks);
      }
      hooks.set(id, onClose);
      res.once('close', onClose);
      res.once('error', onClose);
    }
  }

  unsubscribe(id, res) {
    const set = this.subscribers.get(id);
    if (set) {
      set.delete(res);
      if (set.size === 0) this.subscribers.delete(id);
    }
    const hooks = res ? this._runCleanupHooks.get(res) : null;
    const onClose = hooks?.get(id);
    if (onClose && typeof res?.removeListener === 'function') {
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
      hooks.delete(id);
    }
  }

  subscribeGlobal(res) {
    if (!isResponseWritable(res)) return;
    if (this.globalSubscribers.has(res)) return;
    this.globalSubscribers.add(res);
    if (typeof res.once === 'function') {
      const onClose = () => this.unsubscribeGlobal(res);
      this._globalCleanupHooks.set(res, onClose);
      res.once('close', onClose);
      res.once('error', onClose);
    }
  }

  unsubscribeGlobal(res) {
    this.globalSubscribers.delete(res);
    const onClose = res ? this._globalCleanupHooks.get(res) : null;
    if (onClose && typeof res?.removeListener === 'function') {
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
      this._globalCleanupHooks.delete(res);
    }
  }

  closeAllStreams() {
    for (const [id, set] of Array.from(this.subscribers.entries())) {
      for (const res of Array.from(set)) {
        this.unsubscribe(id, res);
        try {
          if (!res.writableEnded && !res.destroyed) res.end();
        } catch {
          // Ignore
        }
      }
    }
    this.subscribers.clear();

    for (const res of Array.from(this.globalSubscribers)) {
      this.unsubscribeGlobal(res);
      try {
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch {
        // Ignore
      }
    }
    this.globalSubscribers.clear();
  }

  emit(id, eventName, payload, eventId = null) {
    const set = this.subscribers.get(id);
    if (!set || set.size === 0) return;
    const idPrefix = eventId !== null && eventId !== undefined ? `id: ${eventId}\n` : '';
    const data = `${idPrefix}event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(set)) {
      if (!isResponseWritable(res)) {
        this.unsubscribe(id, res);
        continue;
      }
      try {
        res.write(data);
      } catch {
        this.unsubscribe(id, res);
      }
    }
  }

  broadcastGlobal(eventName, payload) {
    if (this.globalSubscribers.size === 0) return;
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(this.globalSubscribers)) {
      if (!isResponseWritable(res)) {
        this.unsubscribeGlobal(res);
        continue;
      }
      try {
        res.write(data);
      } catch {
        this.unsubscribeGlobal(res);
      }
    }
  }
}
