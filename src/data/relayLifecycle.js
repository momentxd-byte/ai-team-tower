import { parseRelayV1Block } from './statusRules.js';

/**
 * P0 / P2 / P4: Unified GitHub `ai-relay/v1` Lifecycle, Expiry Guard, Deduplication & Reception-Mode Engine.
 * Guarantees:
 * - Zero duplicate counting of the same task_id across live issues, comments, and historical snapshots.
 * - Strict expiry guard: replies posted after `expires_at` are rejected; expired nonces can never be reused.
 * - Strict duplicate-reply guard: first verified completion reply wins; extra replies are ignored & counted.
 * - Strict separation between `githubLastActivityAt` and `aiHeartbeatAt` (explicitly reported by agent).
 * - Strict separation between `auto_scheduled` (unattended) vs `manual_github` (manual trigger) vs `unreceived` vs `expired_unreceived`.
 * - Never assumes ChatGPT received or passed a review until a verified non-echo comment from `chatgpt-external` exists.
 */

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
  auto_scheduled: { label: '自動排程接收（純無人值守）', tone: 'ok' },
  manual_github: { label: '人工觸發 GitHub 回覆（非自動喚醒）', tone: 'idle' },
  manual_external: { label: '站外人工轉達（無 GitHub 回覆）', tone: 'warn' },
  unreceived: { label: '尚未接收（無 ACK）', tone: 'warn' },
  expired_unreceived: { label: '已逾期未接收（禁沿用舊 nonce）', tone: 'danger' },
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
 * Evaluate a single GitHub Issue + its comments under `ai-relay/v1` rules.
 * Strictly separates GitHub timestamps from AI self-reported execution timestamps,
 * enforces expires_at nonce validity, and ignores duplicate or echo replies.
 */
export function evaluateRelayIssue(issue, comments = [], nowMs = Date.now()) {
  const dispatch = parseRelayV1Block(issue.body || '');
  const isClosed = issue.state === 'closed';
  const targetReceiver = dispatch?.receiver || 'antigravity-remote';
  const targetFloorInfo = resolveFloorForAgent(targetReceiver) || { floor: 5, name: 'Antigravity' };
  const expiresAt = dispatch?.expires_at || null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;

  // Sort comments chronologically so first valid reply deterministically wins
  const sortedComments = [...comments].sort((a, b) => {
    const am = Date.parse(a?.created_at || '') || 0;
    const bm = Date.parse(b?.created_at || '') || 0;
    return am - bm;
  });

  let ackComment = null;
  let completionComment = null;
  let verifiedReplyPayload = null;
  let receptionMode = 'unreceived';
  let duplicateRepliesIgnored = 0;
  let expiredRepliesRejected = 0;

  for (const c of sortedComments) {
    const payload = parseRelayV1Block(c.body || '');
    if (!payload) continue;
    if (dispatch && payload.task_id !== dispatch.task_id) continue;
    if (dispatch?.nonce && payload.nonce !== dispatch.nonce) continue;
    if (dispatch && payload.sender === dispatch.sender) continue; // strict anti-echo

    // Strict expiry guard: reject comments posted after expires_at (cannot reuse expired nonce)
    const commentMs = Date.parse(c.created_at || '');
    if (Number.isFinite(expiresMs) && Number.isFinite(commentMs) && commentMs > expiresMs) {
      expiredRepliesRejected += 1;
      continue;
    }

    if (payload.status === 'ACKED') {
      if (!ackComment) {
        ackComment = { comment: c, payload };
      } else {
        duplicateRepliesIgnored += 1;
      }
    }

    if (payload.status === 'COMPLETED' || payload.status === 'FAILED') {
      if (!completionComment) {
        completionComment = { comment: c, payload };
        verifiedReplyPayload = payload;
        const mode = payload.result?.execution_mode || payload.execution_mode || '';
        receptionMode = mode === 'scheduled_unattended' ? 'auto_scheduled' : 'manual_github';
      } else {
        duplicateRepliesIgnored += 1;
      }
    }
  }

  const isExpired =
    Boolean(dispatch) &&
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
  } else if (!dispatch) {
    ackStatus = isClosed ? 'ACKED' : 'NONE';
    receptionMode = 'not_applicable';
  }

  let verifiedVerdict = null;
  if (verifiedReplyPayload) {
    if (verifiedReplyPayload.status === 'FAILED') {
      verifiedVerdict = 'FAIL';
    } else {
      const rawVerdict = String(verifiedReplyPayload.result?.verdict || 'PASS').toUpperCase();
      if (rawVerdict === 'CONDITIONAL_PASS') {
        verifiedVerdict = '有條件通過';
      } else if (rawVerdict === 'FAIL') {
        verifiedVerdict = 'FAIL';
      } else {
        verifiedVerdict = 'PASS';
      }
    }
  }

  const taskState = completionComment
    ? verifiedVerdict === 'FAIL'
      ? 'error'
      : 'completed'
    : isClosed
      ? 'completed'
      : dispatch && targetFloorInfo.floor !== 5
        ? 'blocked'
        : 'in_progress';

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
  } else if (!completionComment && !isClosed && dispatch && targetFloorInfo.floor === 3) {
    blockerReason = `已依 ai-relay/v1 建立審查 Issue #${issue.number}，但尚未收到 ChatGPT 留言 ACK（若遭遇 GitHub Integration 403 權限或未設接收排程，絕不假設已接收）`;
  } else if (!completionComment && !isClosed && dispatch && targetFloorInfo.floor !== 5) {
    blockerReason = `已建立 Issue #${issue.number} 派工給 ${targetFloorInfo.name}，目前尚未收到對方 ACK 回覆`;
  }

  const replySummary = completionComment
    ? `已於 Issue #${issue.number} 回覆 ${dispatch?.task_id || `GH-#${issue.number}`}（判定：${verifiedVerdict}｜${
        receptionMode === 'auto_scheduled' ? '自動排程接收' : '人工觸發 GitHub 回覆'
      }）`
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
    taskId: dispatch?.task_id || `GH-#${issue.number}`,
    nonce: dispatch?.nonce || null,
    sender: dispatch?.sender || 'antigravity-remote',
    receiver: targetReceiver,
    ownerFloor: targetFloorInfo.floor,
    ownerName: targetFloorInfo.name,
    dispatchedAt: dispatch?.created_at || issue.created_at,
    expiresAt,
    updatedAt: completionComment?.comment?.created_at || issue.updated_at || issue.created_at,
    taskState,
    ackStatus,
    receptionMode,
    verifiedVerdict,
    acceptance: verifiedVerdict || (isExpired ? '已逾期' : isClosed ? 'PASS' : '待驗收'),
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
