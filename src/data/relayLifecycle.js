import { parseRelayV1Block } from './statusRules.js';

/**
 * V0.3.1 Hardened GitHub `ai-relay/v1` Lifecycle, Identity, Verdict & Schedule-Evidence Engine.
 * Strict security guarantees:
 * 1. Strict verification of `protocol`, `task_id`, `nonce`, `sender === dispatch.receiver`,
 *    `receiver === dispatch.sender`, `expires_at` window, AND trusted GitHub comment author (`user.login` + `author_association`).
 * 2. FORBIDS auto-PASS when an issue is closed without verified reply OR when `result.verdict` is missing/invalid.
 * 3. `auto_scheduled` requires BOTH timing cross-check (`comment.created_at >= scheduled_run_time`) AND
 *    independent platform attestation (`verifiedScheduleRefs`); JSON self-declaration alone is downgraded to `auto_claimed_unverified`.
 * 4. Strict duplicate-reply guard (first chronological valid reply wins) and canonical task_id deduplication.
 */

export const ALLOWED_PROTOCOL = 'ai-relay/v1';

export const TRUSTED_GITHUB_LOGINS = Object.freeze(['momentxd-byte']);
export const TRUSTED_AUTHOR_ASSOCIATIONS = Object.freeze(['OWNER', 'COLLABORATOR', 'MEMBER']);
export const ALLOWED_VERDICTS = Object.freeze(['PASS', 'CONDITIONAL_PASS', 'FAIL']);
export const TRUSTED_SCHEDULE_ATTESTATIONS = Object.freeze([
  'github_actions_schedule',
  'platform_trigger_audit'
]);

export const RECEIVER_TO_FLOOR = Object.freeze({
  'boss': { floor: 7, name: '老闆（使用者）' },
  'dot': { floor: 6, name: 'Dot' },
  'antigravity-remote': { floor: 5, name: 'Antigravity' },
  'antigravity': { floor: 5, name: 'Antigravity' },
  'muse': { floor: 4, name: 'Muse（Karina）' },
  'karina': { floor: 4, name: 'Muse（Karina）' },
  'chatgpt-external': { floor: 3, name: 'ChatGPT' },
  'chatgpt': { floor: 3, name: 'ChatGPT' },
  'gemini-helium': { floor: 2, name: 'Gemini Helium' },
  'grok-build': { floor: 1, name: 'Grok Build' }
});

export const RECEPTION_MODE_META = Object.freeze({
  auto_scheduled: { label: '自動排程接收（已核可信排程證據）', tone: 'ok' },
  auto_claimed_unverified: { label: '自稱自動排程（缺平台排程證據，未通過純自動驗收）', tone: 'warn' },
  manual_github: { label: '人工觸發 GitHub 回覆（僅通路驗證）', tone: 'idle' },
  manual_external: { label: '站外人工轉達（無 GitHub 回覆）', tone: 'warn' },
  unreceived: { label: '尚未接收（無 ACK）', tone: 'warn' },
  expired_unreceived: { label: '已逾期未接收（禁沿用舊 nonce）', tone: 'danger' },
  closed_unverified: { label: 'Issue 已關閉（無有效回覆驗證，不判 PASS）', tone: 'warn' },
  not_applicable: { label: '不適用', tone: 'muted' }
});

export function canonicalTaskKey(taskId) {
  return String(taskId || '').trim().toUpperCase();
}

export function resolveFloorForAgent(agentId) {
  if (!agentId) return null;
  const key = String(agentId).trim().toLowerCase();
  return RECEIVER_TO_FLOOR[key] || null;
}

/**
 * Verify that a GitHub comment was posted by a trusted GitHub account on this public repository.
 * Prevents arbitrary public GitHub users from spoofing `sender: "chatgpt-external"` in JSON.
 */
export function isTrustedCommentAuthor(comment, options = {}) {
  const allowedLogins = (options.trustedLogins || TRUSTED_GITHUB_LOGINS).map((s) =>
    String(s).toLowerCase()
  );
  const allowedAssoc = options.trustedAssociations || TRUSTED_AUTHOR_ASSOCIATIONS;

  const login = typeof comment?.user?.login === 'string' ? comment.user.login.trim().toLowerCase() : '';
  if (!login || !allowedLogins.includes(login)) {
    return false;
  }

  if (comment.author_association !== undefined && comment.author_association !== null) {
    const assoc = String(comment.author_association).toUpperCase();
    if (!allowedAssoc.includes(assoc)) {
      return false;
    }
  }

  return true;
}

/**
 * Validate verifiable schedule execution evidence.
 * Self-declared `"execution_mode": "scheduled_unattended"` alone NEVER qualifies as `auto_scheduled`.
 */
export function verifyScheduleExecutionEvidence(payload, comment, options = {}) {
  const rawMode = String(payload?.result?.execution_mode || payload?.execution_mode || '').trim();
  if (rawMode !== 'scheduled_unattended') {
    return {
      receptionMode: 'manual_github',
      scheduleVerified: false,
      reason: '人工觸發 GitHub 回覆（與純自動排程分開驗收）'
    };
  }

  const ev = payload?.result?.schedule_evidence;
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
    return {
      receptionMode: 'auto_claimed_unverified',
      scheduleVerified: false,
      reason: '僅於 JSON 自行宣告 scheduled_unattended，缺少 schedule_evidence，不得判為純自動接收'
    };
  }

  const triggerId = typeof ev.trigger_id === 'string' ? ev.trigger_id.trim() : '';
  const scheduledMs = Date.parse(ev.scheduled_run_time || '');
  const wakeupMs = Date.parse(ev.actual_wakeup_time || '');
  const commentMs = Date.parse(comment?.created_at || '');
  const attestationType = typeof ev.attestation_type === 'string' ? ev.attestation_type.trim() : '';
  const attestationRef = typeof ev.attestation_ref === 'string' ? ev.attestation_ref.trim() : '';

  if (
    triggerId.length < 6 ||
    !Number.isFinite(scheduledMs) ||
    !Number.isFinite(wakeupMs) ||
    !Number.isFinite(commentMs) ||
    ev.zero_human_relay !== true
  ) {
    return {
      receptionMode: 'auto_claimed_unverified',
      scheduleVerified: false,
      reason: '排程證據欄位不完整（缺少有效 trigger_id、時間戳或 zero_human_relay=true）'
    };
  }

  // Anti-premature check: comment and actual wakeup must NOT precede scheduled_run_time
  if (wakeupMs < scheduledMs - 5_000 || commentMs < scheduledMs || commentMs < wakeupMs - 5_000) {
    return {
      receptionMode: 'auto_claimed_unverified',
      scheduleVerified: false,
      reason: '留言時間或喚醒時間早於排程預定時間，疑似提前寫入，不得判為純自動接收'
    };
  }

  // Require independent platform attestation cross-checked outside the comment JSON
  const verifiedRefs = options.verifiedScheduleRefs;
  const hasHostAttestation =
    TRUSTED_SCHEDULE_ATTESTATIONS.includes(attestationType) &&
    attestationRef.length >= 6 &&
    verifiedRefs instanceof Set &&
    verifiedRefs.has(attestationRef);

  if (!hasHostAttestation) {
    return {
      receptionMode: 'auto_claimed_unverified',
      scheduleVerified: false,
      reason: '僅具留言內自述時間戳，尚未經獨立平台排程紀錄（verifiedScheduleRefs）交叉核驗'
    };
  }

  return {
    receptionMode: 'auto_scheduled',
    scheduleVerified: true,
    reason: `已交叉核驗平台排程證據（${attestationType}:${attestationRef}）`
  };
}

/**
 * Evaluate a single GitHub Issue + its comments under hardened `ai-relay/v1` rules.
 */
export function evaluateRelayIssue(issue, comments = [], nowMs = Date.now(), options = {}) {
  const dispatch = parseRelayV1Block(issue.body || '');
  const isClosed = issue.state === 'closed';
  const targetReceiver = dispatch?.receiver || 'antigravity-remote';
  const targetFloorInfo = resolveFloorForAgent(targetReceiver) || { floor: 5, name: 'Antigravity' };
  const dispatchedAt = dispatch?.created_at || issue.created_at || null;
  const dispatchMs = dispatchedAt ? Date.parse(dispatchedAt) : NaN;
  const expiresAt = dispatch?.expires_at || null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;

  // Validate dispatch envelope completeness when it is a relay issue
  const hasValidDispatchEnvelope = Boolean(
    dispatch &&
      typeof dispatch.task_id === 'string' &&
      dispatch.task_id.trim().length > 0 &&
      typeof dispatch.nonce === 'string' &&
      dispatch.nonce.trim().length > 0 &&
      typeof dispatch.sender === 'string' &&
      dispatch.sender.trim().length > 0 &&
      typeof dispatch.receiver === 'string' &&
      dispatch.receiver.trim().length > 0 &&
      Number.isFinite(expiresMs)
  );

  // Sort comments chronologically so first valid reply deterministically wins
  const sortedComments = [...comments].sort((a, b) => {
    const am = Date.parse(a?.created_at || '') || 0;
    const bm = Date.parse(b?.created_at || '') || 0;
    return am - bm;
  });

  let ackComment = null;
  let completionComment = null;
  let verifiedReplyPayload = null;
  let verifiedVerdict = null;
  let receptionMode = 'unreceived';
  let scheduleEvidenceNote = null;
  let duplicateRepliesIgnored = 0;
  let expiredRepliesRejected = 0;
  let untrustedRepliesRejected = 0;
  let invalidRepliesRejected = 0;

  for (const c of sortedComments) {
    const payload = parseRelayV1Block(c.body || '');
    if (!payload) continue;
    if (!hasValidDispatchEnvelope) {
      invalidRepliesRejected += 1;
      continue;
    }

    // 1. Strict Trusted GitHub Author Check (blocks third-party spoofing on public repos)
    if (!isTrustedCommentAuthor(c, options)) {
      untrustedRepliesRejected += 1;
      continue;
    }

    // 2. Strict protocol, task_id, nonce, sender, receiver match
    const protoOk = !payload.protocol || payload.protocol === ALLOWED_PROTOCOL;
    const taskOk = payload.task_id === dispatch.task_id;
    const nonceOk = typeof payload.nonce === 'string' && payload.nonce === dispatch.nonce;
    const senderOk = payload.sender === dispatch.receiver && payload.sender !== dispatch.sender;
    const receiverOk = payload.receiver === dispatch.sender;

    if (!protoOk || !taskOk || !nonceOk || !senderOk || !receiverOk) {
      invalidRepliesRejected += 1;
      continue;
    }

    // 3. Strict Time Window Check (cannot pre-date dispatch or post after expires_at)
    const commentMs = Date.parse(c.created_at || '');
    if (!Number.isFinite(commentMs)) {
      invalidRepliesRejected += 1;
      continue;
    }
    if (commentMs > expiresMs) {
      expiredRepliesRejected += 1;
      continue;
    }
    if (Number.isFinite(dispatchMs) && commentMs < dispatchMs - 60_000) {
      invalidRepliesRejected += 1;
      continue;
    }

    if (payload.status === 'ACKED') {
      if (!ackComment) {
        ackComment = { comment: c, payload };
      } else {
        duplicateRepliesIgnored += 1;
      }
      continue;
    }

    if (payload.status === 'COMPLETED' || payload.status === 'FAILED') {
      // 4. FORBID auto-PASS when verdict is missing or invalid!
      let parsedVerdict = null;
      if (payload.status === 'FAILED') {
        parsedVerdict = 'FAIL';
      } else {
        const rawV = typeof payload.result?.verdict === 'string' ? payload.result.verdict.trim().toUpperCase() : '';
        if (!ALLOWED_VERDICTS.includes(rawV)) {
          invalidRepliesRejected += 1;
          continue;
        }
        parsedVerdict = rawV === 'CONDITIONAL_PASS' ? '有條件通過' : rawV;
      }

      if (!completionComment) {
        completionComment = { comment: c, payload };
        verifiedReplyPayload = payload;
        verifiedVerdict = parsedVerdict;
        const schedCheck = verifyScheduleExecutionEvidence(payload, c, options);
        receptionMode = schedCheck.receptionMode;
        scheduleEvidenceNote = schedCheck.reason;
      } else {
        duplicateRepliesIgnored += 1;
      }
    }
  }

  const isExpired =
    hasValidDispatchEnvelope &&
    !completionComment &&
    !isClosed &&
    Number.isFinite(expiresMs) &&
    nowMs > expiresMs;

  let ackStatus = 'PENDING_ACK';
  if (completionComment || ackComment) {
    ackStatus = 'ACKED';
  } else if (isExpired) {
    ackStatus = 'EXPIRED';
    receptionMode = 'expired_unreceived';
  } else if (isClosed && dispatch) {
    // 5. FORBID auto-PASS when Issue is closed without a verified reply!
    ackStatus = 'UNVERIFIED';
    receptionMode = 'closed_unverified';
  } else if (!dispatch) {
    ackStatus = 'NONE';
    receptionMode = 'not_applicable';
  }

  let taskState = 'in_progress';
  if (completionComment) {
    taskState = verifiedVerdict === 'FAIL' ? 'error' : 'completed';
  } else if (isClosed) {
    taskState = 'closed_unverified';
  } else if (dispatch && targetFloorInfo.floor !== 5) {
    taskState = 'blocked';
  }

  // Extract explicit AI self-reported execution timestamp (NEVER fall back to dispatch time)
  const replyAiHeartbeatAt =
    verifiedReplyPayload?.result?.executed_at ||
    verifiedReplyPayload?.executed_at ||
    ackComment?.payload?.created_at ||
    null;

  const replyGithubActivityAt =
    completionComment?.comment?.created_at ||
    ackComment?.comment?.created_at ||
    null;

  let blockerReason = null;
  if (isExpired) {
    blockerReason = `審查 Issue #${issue.number}（${dispatch.task_id}）已逾有效期限，已保留歷史紀錄且禁止沿用過期 nonce；請依協議建立新任務與新 nonce`;
  } else if (isClosed && dispatch && !completionComment) {
    blockerReason = `審查 Issue #${issue.number} 已關閉但缺少合法審查回覆與明確 verdict，禁止自動判為 PASS`;
  } else if (!completionComment && !isClosed && dispatch && targetFloorInfo.floor === 3) {
    blockerReason = `已依 ai-relay/v1 建立審查 Issue #${issue.number}，但尚未收到可信 ChatGPT 留言 ACK（若遭遇 GitHub Integration 403 權限或未設接收排程，絕不假設已接收）`;
  } else if (!completionComment && !isClosed && dispatch && targetFloorInfo.floor !== 5) {
    blockerReason = `已建立 Issue #${issue.number} 派工給 ${targetFloorInfo.name}，目前尚未收到對方可信 ACK 回覆`;
  }

  const receptionLabel = RECEPTION_MODE_META[receptionMode]?.label || receptionMode;
  const replySummary = completionComment
    ? `已於 Issue #${issue.number} 驗證 ${dispatch.task_id} 回覆（判定：${verifiedVerdict}｜${receptionLabel}）`
    : null;

  return {
    issueNumber: issue.number,
    issueUrl: issue.html_url,
    issueState: issue.state,
    commentsCount: comments.length || issue.comments || 0,
    isRelay: Boolean(dispatch),
    isExpired,
    duplicateRepliesIgnored,
    expiredRepliesRejected,
    untrustedRepliesRejected,
    invalidRepliesRejected,
    taskId: dispatch?.task_id || `GH-#${issue.number}`,
    nonce: dispatch?.nonce || null,
    sender: dispatch?.sender || 'antigravity-remote',
    receiver: targetReceiver,
    ownerFloor: targetFloorInfo.floor,
    ownerName: targetFloorInfo.name,
    dispatchedAt,
    expiresAt,
    updatedAt: completionComment?.comment?.created_at || issue.updated_at || issue.created_at,
    taskState,
    ackStatus,
    receptionMode,
    scheduleEvidenceNote,
    verifiedVerdict,
    // STRICT: NEVER auto-PASS on issue closure or missing verdict!
    acceptance: verifiedVerdict || (isExpired ? '已逾期' : isClosed ? '已關閉（未驗證）' : '待驗收'),
    replyAiHeartbeatAt,
    replyGithubActivityAt,
    replySummary,
    blockerReason
  };
}

/**
 * Deduplicate task list strictly by canonical task_id (first occurrence wins: live GitHub overrides static snapshot).
 */
export function deduplicateTasks(tasks) {
  const seen = new Set();
  const result = [];
  for (const t of tasks) {
    if (!t || !t.id) continue;
    const key = canonicalTaskKey(t.id);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(t);
  }
  return result;
}

/**
 * Pick the most recent valid ISO timestamp from a list of candidates without mixing unrelated agents.
 */
export function latestIsoTimestamp(...candidates) {
  let bestMs = -Infinity;
  let bestIso = null;
  for (const iso of candidates) {
    if (!iso || typeof iso !== 'string') continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}
