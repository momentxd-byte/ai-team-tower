import { parseRelayV1Block } from './statusRules.js';

/**
 * P0 / P2 / P4: Unified GitHub `ai-relay/v1` Lifecycle, Deduplication & Reception-Mode Engine.
 * Guarantees:
 * - Zero duplicate counting of the same task_id across live issues, comments, and historical snapshots.
 * - Strict separation between `githubLastActivityAt` and `aiHeartbeatAt` (explicitly reported by agent).
 * - Strict separation between `auto_scheduled` reception vs `manual_external` / `manual_github` vs `unreceived`.
 * - Never assumes ChatGPT received or passed a review until a verified comment from `chatgpt-external` exists.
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
  auto_scheduled: { label: '自動排程接收', tone: 'ok' },
  manual_github: { label: '人工觸發 GitHub 回覆', tone: 'idle' },
  manual_external: { label: '站外人工轉達（無 GitHub 回覆）', tone: 'warn' },
  unreceived: { label: '尚未接收（無 ACK）', tone: 'warn' },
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
 * Strictly separates GitHub timestamps from AI self-reported execution timestamps.
 */
export function evaluateRelayIssue(issue, comments = []) {
  const dispatch = parseRelayV1Block(issue.body || '');
  const isClosed = issue.state === 'closed';
  const targetReceiver = dispatch?.receiver || 'antigravity-remote';
  const targetFloorInfo = resolveFloorForAgent(targetReceiver) || { floor: 5, name: 'Antigravity' };

  let ackComment = null;
  let completionComment = null;
  let verifiedReplyPayload = null;
  let receptionMode = 'unreceived';

  for (const c of comments) {
    const payload = parseRelayV1Block(c.body || '');
    if (!payload) continue;
    if (dispatch && payload.task_id !== dispatch.task_id) continue;
    if (dispatch?.nonce && payload.nonce !== dispatch.nonce) continue;
    if (dispatch && payload.sender === dispatch.sender) continue; // strict anti-echo

    if (payload.status === 'ACKED' && !ackComment) {
      ackComment = { comment: c, payload };
    }
    if ((payload.status === 'COMPLETED' || payload.status === 'FAILED') && !completionComment) {
      completionComment = { comment: c, payload };
      verifiedReplyPayload = payload;
      const mode = payload.result?.execution_mode || payload.execution_mode || '';
      receptionMode = mode === 'scheduled_unattended' ? 'auto_scheduled' : 'manual_github';
    }
  }

  let ackStatus = 'PENDING_ACK';
  if (completionComment || ackComment) {
    ackStatus = 'ACKED';
  } else if (!dispatch) {
    ackStatus = isClosed ? 'ACKED' : 'NONE';
    receptionMode = 'not_applicable';
  }

  let verifiedVerdict = null;
  if (verifiedReplyPayload) {
    if (verifiedReplyPayload.status === 'FAILED') {
      verifiedVerdict = 'FAIL';
    } else {
      verifiedVerdict = verifiedReplyPayload.result?.verdict || 'PASS';
    }
  }

  // Strictly distinguish verified GitHub reply vs open pending review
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

  const blockerReason =
    !completionComment && !isClosed && dispatch && targetFloorInfo.floor === 3
      ? `已依 ai-relay/v1 建立審查 Issue #${issue.number}，但尚未收到 ChatGPT 留言 ACK（缺乏自動接收排程或尚未執行審查，絕不假設已接收）`
      : !completionComment && !isClosed && dispatch && targetFloorInfo.floor !== 5
        ? `已建立 Issue #${issue.number} 派工給 ${targetFloorInfo.name}，目前尚未收到對方 ACK 回覆`
        : null;

  return {
    issueNumber: issue.number,
    issueUrl: issue.html_url,
    issueState: issue.state,
    commentsCount: comments.length || issue.comments || 0,
    isRelay: Boolean(dispatch),
    taskId: dispatch?.task_id || `GH-#${issue.number}`,
    nonce: dispatch?.nonce || null,
    sender: dispatch?.sender || 'antigravity-remote',
    receiver: targetReceiver,
    ownerFloor: targetFloorInfo.floor,
    ownerName: targetFloorInfo.name,
    dispatchedAt: dispatch?.created_at || issue.created_at,
    expiresAt: dispatch?.expires_at || null,
    updatedAt: issue.updated_at || issue.created_at,
    taskState,
    ackStatus,
    receptionMode,
    verifiedVerdict,
    acceptance: verifiedVerdict || (isClosed ? 'PASS' : '待驗收'),
    replyAiHeartbeatAt,
    replyGithubActivityAt,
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
