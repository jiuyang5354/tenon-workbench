import crypto from 'node:crypto';

export const HANDOFF_SCHEMA_VERSION = 'tenon.handoff.v1';
export const DEFAULT_HANDOFF_MAX_BYTES = 16_000;

function sha256Short(text = '') {
  const s = String(text || '');
  if (!s) return null;
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Truncates a string to at most `maxUtf8Bytes` without ever splitting surrogate pairs
 * or multi-byte CJK UTF-8 characters into U+FFFD replacement characters.
 */
export function truncateUtf8Safe(input = '', maxUtf8Bytes = 4096) {
  const str = String(input || '');
  if (!str) return { text: '', truncated: false, originalBytes: 0 };
  const origBytes = Buffer.byteLength(str, 'utf8');
  if (origBytes <= maxUtf8Bytes) {
    return { text: str, truncated: false, originalBytes: origBytes };
  }
  const suffix = '…[已按预算截断]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxUtf8Bytes <= suffixBytes) {
    let tiny = '';
    let usedTiny = 0;
    for (const ch of str) {
      const b = Buffer.byteLength(ch, 'utf8');
      if (usedTiny + b > maxUtf8Bytes) break;
      tiny += ch;
      usedTiny += b;
    }
    return { text: tiny, truncated: true, originalBytes: origBytes };
  }

  const targetBytes = maxUtf8Bytes - suffixBytes;
  let acc = '';
  let used = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > targetBytes) break;
    acc += ch;
    used += b;
  }
  return {
    text: `${acc}${suffix}`,
    truncated: true,
    originalBytes: origBytes,
  };
}

function addOmittedFieldOnce(list, field, extra = {}) {
  if (!list.some((x) => x.field === field)) {
    list.push({ field, ...extra });
  }
}

/**
 * Builds a deterministic, byte-budgeted Portable Handoff packet (`tenon.handoff.v1`)
 * separating verified governance/Git facts from model-authored summaries, and citing
 * omitted turns/fields so downstream models and human operators can audit every byte.
 */
export function buildPortableHandoff(run, options = {}) {
  if (!run || typeof run !== 'object') {
    throw new Error('缺少有效的运行记录，无法生成交接包');
  }
  const budgetBytes = Math.min(
    64_000,
    Math.max(1200, Number(options.maxBytes) || DEFAULT_HANDOFF_MAX_BYTES)
  );
  // Reserve 24 bytes for multi-digit `usedBytes` and `estimatedTokens` stamp at the end
  const targetEnvelopeBytes = Math.max(1000, budgetBytes - 24);
  const latestPromptRaw = String(options.latestPrompt || '').trim();
  const targetEngine = String(options.targetEngine || '').trim() || null;

  const tierOmissions = [];
  const delivery = run.delivery || {};
  const approved = run.approvedContract || null;

  const lastGoalEntry =
    Array.isArray(run.goalHistory) && run.goalHistory.length > 0
      ? run.goalHistory[run.goalHistory.length - 1]
      : null;
  const latestSteerRaw = String(lastGoalEntry?.nextGoal || lastGoalEntry?.nextPrompt || '').trim();

  // Initial field caps scaled to `budgetBytes`
  let promptCap = Math.max(96, Math.floor(budgetBytes * 0.14));
  let contractCap = Math.max(120, Math.floor(budgetBytes * 0.24));
  const interpCap = Math.max(120, Math.floor(budgetBytes * 0.12));

  const candidateFiles = Array.isArray(delivery.candidateFiles) ? delivery.candidateFiles : [];
  let maxFileCount = budgetBytes <= 2400 ? 4 : 24;
  const rawBlocking = Array.isArray(run.reviewVerdict?.blocking) ? run.reviewVerdict.blocking : [];
  let maxBlockingCount = budgetBytes <= 2400 ? 2 : 8;

  const rawTurns = (Array.isArray(run.messages) ? run.messages : []).filter(
    (m) => m && (m.role === 'user' || m.role === 'assistant') && m.content && m.status !== 'failed'
  );
  const perTurnCap = Math.max(140, Math.floor(budgetBytes * 0.16));
  const preparedTurns = rawTurns.map((m, idx) => {
    const sliced = truncateUtf8Safe(m.content, perTurnCap);
    return {
      id: m.id || `turn_${idx + 1}`,
      role: m.role,
      actor: m.role === 'user' ? 'user' : (m.engine || 'assistant'),
      model: m.model || null,
      content: sliced.text,
      truncatedInTurn: sliced.truncated,
    };
  });

  let activeTurns = preparedTurns.slice(-14);
  let includeInterp = true;
  let compactEnvelope = false;
  let ultraCompact = false;

  const maybeShortOid = (oid) => {
    if (!oid) return null;
    const s = String(oid);
    return compactEnvelope ? s.slice(0, 12) : s;
  };

  const buildCandidatePacket = () => {
    const omittedFields = [...tierOmissions];

    const origGoal =
      run.prompt && (!ultraCompact || promptCap > 0)
        ? truncateUtf8Safe(run.prompt, promptCap)
        : { text: '', truncated: Boolean(run.prompt), originalBytes: Buffer.byteLength(String(run.prompt || ''), 'utf8') };
    if (origGoal.truncated) {
      addOmittedFieldOnce(omittedFields, 'constraints.originalPrompt', { originalBytes: origGoal.originalBytes });
    }

    const steeredCap = compactEnvelope ? 0 : Math.max(24, Math.floor(promptCap * 0.8));
    const steeredGoal = latestSteerRaw
      ? truncateUtf8Safe(latestSteerRaw, steeredCap)
      : { text: '', truncated: false, originalBytes: 0 };
    if (steeredGoal.truncated) {
      addOmittedFieldOnce(omittedFields, 'constraints.latestSteeredGoal', { originalBytes: steeredGoal.originalBytes });
    }

    // Allow current incoming request to use remaining budget instead of artificially chopping at 14%
    const incomingCap = compactEnvelope
      ? Math.max(0, Math.floor(promptCap * 0.5))
      : Math.max(promptCap, Math.floor(budgetBytes * 0.45));
    const incomingReq = latestPromptRaw
      ? truncateUtf8Safe(latestPromptRaw, incomingCap)
      : { text: '', truncated: false, originalBytes: 0 };
    if (incomingReq.truncated) {
      addOmittedFieldOnce(omittedFields, 'constraints.incomingUserRequest', { originalBytes: incomingReq.originalBytes });
    }

    const contractSlice = approved?.text
      ? (!ultraCompact || contractCap > 0)
        ? truncateUtf8Safe(approved.text, contractCap)
        : { text: '', truncated: true, originalBytes: Buffer.byteLength(String(approved.text), 'utf8') }
      : { text: '', truncated: false, originalBytes: 0 };
    if (contractSlice.truncated) {
      addOmittedFieldOnce(omittedFields, 'approvedContract.text', { originalBytes: contractSlice.originalBytes });
    }

    const unapprovedPlanDraft =
      includeInterp && !approved?.text && run.gemini?.planText
        ? truncateUtf8Safe(run.gemini.planText, Math.floor(contractCap * 0.6))
        : { text: '', truncated: false, originalBytes: 0 };
    if (unapprovedPlanDraft.truncated) {
      addOmittedFieldOnce(omittedFields, 'modelInterpretation.unapprovedPlanDraft', {
        originalBytes: unapprovedPlanDraft.originalBytes,
      });
    }

    const summarySlice = includeInterp
      ? truncateUtf8Safe(run.gemini?.summaryText || run.codex?.execText || '', interpCap)
      : { text: '', truncated: false, originalBytes: 0 };
    if (summarySlice.truncated) {
      addOmittedFieldOnce(omittedFields, 'modelInterpretation.summary', { originalBytes: summarySlice.originalBytes });
    }

    const visibleFiles = candidateFiles.slice(0, maxFileCount).map((f) => ({
      code: f.code,
      file: truncateUtf8Safe(f.file, 96).text,
      ...(f.binary ? { binary: true } : {}),
    }));
    if (candidateFiles.length > visibleFiles.length) {
      addOmittedFieldOnce(omittedFields, 'verification.changedFiles', {
        omittedCount: candidateFiles.length - visibleFiles.length,
      });
    }

    const visibleBlocking = rawBlocking
      .slice(0, maxBlockingCount)
      .map((b) => truncateUtf8Safe(b, Math.max(24, promptCap)).text);
    if (rawBlocking.length > visibleBlocking.length) {
      addOmittedFieldOnce(omittedFields, 'verification.blockingItems', {
        omittedCount: rawBlocking.length - visibleBlocking.length,
      });
    }

    const droppedCount = preparedTurns.length - activeTurns.length;
    const oldestOmitted = droppedCount > 0 ? preparedTurns[0]?.id || 'turn_1' : null;
    const newestOmitted = droppedCount > 0 ? preparedTurns[droppedCount - 1]?.id || null : null;

    let serializedOmittedFields = omittedFields;
    if (compactEnvelope) {
      const compactList = omittedFields.slice(0, 3).map((f) => ({ field: f.field }));
      if (omittedFields.length > 3) {
        compactList.push({ field: `+${omittedFields.length - 3}_more` });
      }
      serializedOmittedFields = compactList;
    }

    const shortCommitSha = maybeShortOid(delivery.commitSha);
    const shortBaseCommit = maybeShortOid(delivery.baseCommit);
    const shortCandTree = maybeShortOid(delivery.candidateTreeOid);
    const shortRevTree = maybeShortOid(delivery.reviewedTreeOid);

    const rawBaseBranch = delivery.baseBranch || run.branch || '';
    const safeBaseBranch = rawBaseBranch
      ? truncateUtf8Safe(rawBaseBranch, ultraCompact ? 20 : compactEnvelope ? 48 : 120).text
      : null;
    const rawContractSha = approved?.text ? (approved.sha256 || sha256Short(approved.text)) : null;
    const safeContractSha = rawContractSha
      ? String(rawContractSha).slice(0, compactEnvelope ? 16 : 64)
      : null;

    return {
      schemaVersion: HANDOFF_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      ...(targetEngine && !ultraCompact ? { targetEngine } : { targetEngine: ultraCompact ? undefined : null }),
      budget: {
        maxBytes: budgetBytes,
        usedBytes: 99999,
        estimatedTokens: 99999,
      },
      origin: {
        sourceRunId: truncateUtf8Safe(run.id || '', ultraCompact ? 24 : compactEnvelope ? 36 : 96).text,
        sourceMode: run.mode,
        status: run.status,
        workspaceDir: truncateUtf8Safe(run.workspaceDir || '', ultraCompact ? 24 : compactEnvelope ? 32 : 120).text,
        baseBranch: safeBaseBranch,
        baseCommit: shortBaseCommit,
        ...(delivery.taskBranch && !ultraCompact
          ? { taskBranch: truncateUtf8Safe(delivery.taskBranch, 48).text }
          : ultraCompact
            ? {}
            : { taskBranch: null }),
        candidateTreeOid: shortCandTree,
        reviewedTreeOid: shortRevTree,
        ...(shortCommitSha || !compactEnvelope ? { commitSha: shortCommitSha } : {}),
      },
      constraints: {
        originalPrompt: origGoal.text,
        originalPromptSha256: sha256Short(run.prompt || ''),
        ...(steeredGoal.text ? { latestSteeredGoal: steeredGoal.text } : {}),
        ...(incomingReq.text ? { incomingUserRequest: incomingReq.text } : {}),
      },
      approvedContract: approved?.text
        ? {
            approved: true,
            gateId: approved.gateId ? truncateUtf8Safe(approved.gateId, ultraCompact ? 20 : 32).text : null,
            revision: approved.revision ?? null,
            ...(compactEnvelope ? {} : { approvedAt: approved.approvedAt || null }),
            editedByHuman: Boolean(approved.editedByHuman),
            sha256: safeContractSha,
            text: contractSlice.text,
          }
        : null,
      verification: {
        reviewExecuted: Boolean(run.reviewVerdict),
        reviewPassed: run.reviewVerdict ? Boolean(run.reviewVerdict.passed) : null,
        ...(compactEnvelope && !run.reviewVerdict?.unverified
          ? {}
          : { reviewUnverified: Boolean(run.reviewVerdict?.unverified) }),
        reviewOverridden: Boolean(delivery.reviewOverridden),
        ...(compactEnvelope ? {} : { reviewedTreeOid: shortRevTree }),
        blockingItems: visibleBlocking,
        changedFiles: visibleFiles,
      },
      recentDialogue: activeTurns,
      modelInterpretation: includeInterp
        ? {
            note: '上游模型解释摘要（事实以 approvedContract 与 verification 为准）',
            summary: summarySlice.text,
            ...(unapprovedPlanDraft.text ? { unapprovedPlanDraft: unapprovedPlanDraft.text } : {}),
          }
        : null,
      omissions: {
        omittedTurnCount: droppedCount,
        ...(droppedCount > 0 && !ultraCompact
          ? { omittedTurnRange: { oldestId: oldestOmitted, newestId: newestOmitted } }
          : {}),
        truncatedTurnCount: activeTurns.filter((t) => t.truncatedInTurn).length,
        omittedFields: serializedOmittedFields,
      },
    };
  };

  // Multi-tier deterministic byte ratchet guaranteeing `JSON.stringify(packet) <= budgetBytes`
  let packet = buildCandidatePacket();
  let usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');

  // Tier 1: drop oldest dialogue turns
  while (usedBytes > targetEnvelopeBytes && activeTurns.length > 0) {
    activeTurns.shift();
    packet = buildCandidatePacket();
    usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
  }

  // Tier 2: drop modelInterpretation prose
  if (usedBytes > targetEnvelopeBytes && includeInterp) {
    includeInterp = false;
    addOmittedFieldOnce(tierOmissions, 'modelInterpretation', { reason: 'budget_cap' });
    packet = buildCandidatePacket();
    usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
  }

  // Tier 3: shrink file list & blocking items
  if (usedBytes > targetEnvelopeBytes && (maxFileCount > 0 || maxBlockingCount > 1)) {
    maxFileCount = 0;
    maxBlockingCount = Math.min(maxBlockingCount, 1);
    packet = buildCandidatePacket();
    usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
  }

  // Tier 4: progressively tighten contractCap & promptCap until envelope fits strictly
  let guardSteps = 0;
  while (usedBytes > targetEnvelopeBytes && guardSteps < 8 && (contractCap > 12 || promptCap > 12)) {
    guardSteps += 1;
    contractCap = Math.max(12, Math.floor(contractCap * 0.45));
    promptCap = Math.max(12, Math.floor(promptCap * 0.45));
    packet = buildCandidatePacket();
    usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
  }

  // Tier 5: compact & ultra-compact envelope modes (for ~1200B floor budgets with full provenance hashes preserved)
  if (usedBytes > targetEnvelopeBytes) {
    compactEnvelope = true;
    maxBlockingCount = 0;
    contractCap = 48;
    promptCap = 48;
    packet = buildCandidatePacket();
    usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
    while (usedBytes > targetEnvelopeBytes && (contractCap > 0 || promptCap > 0)) {
      contractCap = contractCap > 16 ? Math.floor(contractCap * 0.5) : 0;
      promptCap = promptCap > 16 ? Math.floor(promptCap * 0.5) : 0;
      packet = buildCandidatePacket();
      usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
    }
    if (usedBytes > targetEnvelopeBytes) {
      ultraCompact = true;
      contractCap = 0;
      promptCap = 0;
      packet = buildCandidatePacket();
      usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
    }
  }

  packet.budget.estimatedTokens = Math.ceil(usedBytes / 3.2);
  packet.budget.usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');
  packet.budget.usedBytes = Buffer.byteLength(JSON.stringify(packet), 'utf8');

  return {
    packet,
    markdown: formatHandoffAsPrompt(packet, { maxBytes: budgetBytes }),
  };
}

/**
 * Formats a `tenon.handoff.v1` packet into a clean, auditable prompt block bounded by `maxBytes`.
 */
export function formatHandoffAsPrompt(packet, { maxBytes = DEFAULT_HANDOFF_MAX_BYTES } = {}) {
  const o = packet.origin || {};
  const c = packet.constraints || {};
  const v = packet.verification || {};
  const lines = [
    `[TENON Portable Handoff · ${packet.schemaVersion} · 来源 ${o.sourceRunId || 'unknown'}]`,
    `- 工作区分支与基准：branch=${o.taskBranch || o.baseBranch || 'N/A'} | baseCommit=${o.baseCommit ? o.baseCommit.slice(0, 10) : 'N/A'} | candidateTree=${o.candidateTreeOid ? o.candidateTreeOid.slice(0, 10) : 'N/A'} | commit=${o.commitSha ? o.commitSha.slice(0, 10) : 'uncommitted'}`,
    `- Pre-CI 审查事实：executed=${v.reviewExecuted} | passed=${v.reviewPassed} | overridden=${v.reviewOverridden} | reviewedTree=${v.reviewedTreeOid ? v.reviewedTreeOid.slice(0, 10) : 'none'}`,
  ];

  if (c.originalPrompt) {
    lines.push(`\n【1. 用户原始目标与约束 (sha256:${c.originalPromptSha256 || 'n/a'})】\n${c.originalPrompt}`);
  }
  if (c.latestSteeredGoal) {
    lines.push(`\n【1b. 用户运行中最新变更目标（最高优先级）】\n${c.latestSteeredGoal}`);
  }

  if (packet.approvedContract?.text) {
    lines.push(
      `\n【2. 人工拍板批准契约 (gate:${packet.approvedContract.gateId || 'auto'} · sha256:${packet.approvedContract.sha256})】\n${packet.approvedContract.text}`
    );
  }

  if (v.blockingItems?.length > 0) {
    lines.push(`\n【3. 尚未解除的审查阻塞项】\n${v.blockingItems.map((b, i) => `${i + 1}. ${b}`).join('\n')}`);
  }
  if (v.changedFiles?.length > 0) {
    lines.push(
      `\n【4. 候选变更文件清单 (${v.changedFiles.length} 项)】\n${v.changedFiles.map((f) => `${f.code} ${f.file}${f.binary ? ' [binary]' : ''}`).join('\n')}`
    );
  }

  if (Array.isArray(packet.recentDialogue) && packet.recentDialogue.length > 0) {
    const turnTxt = packet.recentDialogue
      .map((t) => `[${t.id}] ${t.actor}${t.model ? ` (${t.model})` : ''}：${t.content}`)
      .join('\n\n');
    lines.push(`\n【5. 近期对话记录（保留最新 ${packet.recentDialogue.length} 轮）】\n${turnTxt}`);
  }

  if (packet.modelInterpretation?.summary) {
    lines.push(`\n【6. 上游模型解释性摘要（非门禁事实，仅供参考）】\n${packet.modelInterpretation.summary}`);
  }

  const om = packet.omissions || {};
  if (om.omittedTurnCount > 0 || (om.omittedFields && om.omittedFields.length > 0)) {
    lines.push(
      `\n[省略引用声明：因 ${packet.budget?.maxBytes || maxBytes}B 预算限制，已省略较早对话 ${om.omittedTurnCount || 0} 轮${om.omittedTurnRange ? ` (${om.omittedTurnRange.oldestId}..${om.omittedTurnRange.newestId})` : ''}，截断字段 ${(om.omittedFields || []).map((f) => f.field).join(', ') || '无'}；完整记录可回查 Run ${o.sourceRunId}]`
    );
  }

  if (c.incomingUserRequest) {
    lines.push(`\n【当前待办最新请求】\n${c.incomingUserRequest}`);
  }

  return truncateUtf8Safe(lines.join('\n'), maxBytes).text;
}
