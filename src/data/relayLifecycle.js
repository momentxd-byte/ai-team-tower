import { parseRelayV1Block } from './statusRules.js';

/**
 * V0.3.2 Hardened GitHub `ai-relay/v1` Mode B Protocol, Identity, Superseding & Schedule-Evidence Engine.
 * Guarantees:
 * 1. Canonical Mode B reply requires explicit `protocol === "ai-relay/v1"`, `mode === "B"`,
 *    `task_id`, `nonce`, reversed `sender`/`receiver`, `status`, AND inside `result`:
 *    `result.verdict`, `result.executed_at`, `result.execution_mode`. Arithmetic/domain data goes inside `result`.
 * 2. Incompatible legacy replies (e.g. top-level verdict/executed_at or non-standard execution_mode)
 *    are explicitly tagged `legacy_incompatible` / `incompatible_legacy` and NEVER defaulted to PASS.
 * 3. Strict trusted GitHub author check REQUIRES both allowed `user.login` AND explicit `author_association`.
 * 4. Shared-account identity caveat is explicitly tracked (`performed_via_github_app` vs shared login);
 *    sharing one GitHub account never equals verified independent agent identity.
 * 5. Separates 3 execution proof tiers: `manual_github`, `auto_claimed_unverified`, `auto_scheduled`.
 * 6. Un-ACKed open tasks are strictly `pending_ack` ("等待接收"), NEVER `in_progress` ("執行中").
 * 7. Per-task commit SHA is extracted strictly from the issue/reply's own payload (never unrelated latest commits).
 * 8. Older uncompleted tasks are marked `superseded` ONLY via verifiable machine-readable references.
 */

export const ALLOWED_PROTOCOL = 'ai-relay/v1';
export const ALLOWED_MODE = 'B';

export const TRUSTED_GITHUB_LOGINS = Object.freeze(['momentxd-byte']);
export const TRUSTED_AUTHOR_ASSOCIATIONS = Object.freeze(['OWNER', 'COLLABORATOR', 'MEMBER']);
export const ALLOWED_VERDICTS = Object.freeze(['PASS', 'CONDITIONAL_PASS', 'FAIL']);
export const ALLOWED_EXECUTION_MODES = Object.freeze(['manual_github', 'scheduled_unattended']);
export const TRUSTED_SCHEDULE_ATTESTATIONS = Object.freeze([
  'github_actions_schedule',
  'platform_trigger_audit'
]);

export const EXPECTED_GITHUB_APP_SLUGS = Object.freeze({
  'chatgpt-external': 'chatgpt-codex-connector',
  'chatgpt': 'chatgpt-codex-connector',
  'antigravity-remote': 'antigravity-for-github',
  'antigravity': 'antigravity-for-github'
});

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const HEX_SHA_FINDER_RE = /\b[0-9a-f]{7,40}\b/gi;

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
  auto_scheduled: { label: '獨立核驗排程執行（已交叉核驗平台紀錄）', tone: 'ok' },
  auto_claimed_unverified: { label: '自稱排程執行（缺獨立平台核驗，不可宣稱無人值守）', tone: 'warn' },
  manual_github: { label: '人工觸發 GitHub 回覆（非自動排程）', tone: 'idle' },
  manual_external: { label: '站外人工轉達（無 GitHub 回覆）', tone: 'warn' },
  unreceived: { label: '等待接收（尚未收到可信 ACK）', tone: 'warn' },
  expired_unreceived: { label: '已逾期未接收（禁沿用舊 nonce）', tone: 'danger' },
  closed_unverified: { label: 'Issue 已關閉（無有效回覆驗證，不判 PASS）', tone: 'warn' },
  legacy_incompatible: { label: '不相容歷史格式（已標註，不默認 PASS）', tone: 'warn' },
  superseded: { label: '歷史紀錄（已由新任務可驗證取代）', tone: 'muted' },
  not_applicable: { label: '不適用', tone: 'muted' }
});

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isValidIso(val) {
  return typeof val === 'string' && ISO_RE.test(val.trim()) && Number.isFinite(Date.parse(val.trim()));
}

function sanitizeSha(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return SHA_RE.test(trimmed) ? trimmed : null;
}

export function canonicalTaskKey(taskId) {
  return String(taskId || '').trim().toUpperCase();
}

export function resolveFloorForAgent(agentId) {
  if (!agentId) return null;
  const key = String(agentId).trim().toLowerCase();
  return RECEIVER_TO_FLOOR[key] || null;
}

/**
 * Construct and validate a canonical `ai-relay/v1` Mode B reply payload.
 * Guarantees all arithmetic or domain outputs live inside `result` alongside required
 * `result.verdict`, `result.executed_at`, and `result.execution_mode`.
 */
export function buildCanonicalRelayReply({
  taskId,
  nonce,
  sender,
  receiver,
  status = 'COMPLETED',
  verdict,
  executedAt,
  executionMode = 'manual_github',
  extraResult = {}
}) {
  const normalizedStatus = String(status || '').trim().toUpperCase();
  if (normalizedStatus !== 'COMPLETED' && normalizedStatus !== 'FAILED') {
    throw new Error(`INVALID_RELAY_STATUS: ${status}`);
  }
  const normalizedVerdict = String(verdict || '').trim().toUpperCase();
  if (!ALLOWED_VERDICTS.includes(normalizedVerdict)) {
    throw new Error(`INVALID_RELAY_VERDICT: ${verdict}`);
  }
  if (normalizedStatus === 'FAILED' && normalizedVerdict !== 'FAIL') {
    throw new Error('INVALID_RELAY_VERDICT: FAILED status requires verdict === "FAIL"');
  }
  if (!isValidIso(executedAt)) {
    throw new Error(`INVALID_EXECUTED_AT: ${executedAt}`);
  }
  if (!ALLOWED_EXECUTION_MODES.includes(executionMode)) {
    throw new Error(`INVALID_EXECUTION_MODE: ${executionMode}`);
  }
  if (!taskId || !sender || !receiver || sender === receiver) {
    throw new Error('INVALID_RELAY_ENVELOPE: taskId, sender, receiver required and sender !== receiver');
  }

  return {
    protocol: ALLOWED_PROTOCOL,
    mode: ALLOWED_MODE,
    task_id: String(taskId).trim(),
    nonce: nonce === null || nonce === undefined ? null : String(nonce).trim(),
    sender: String(sender).trim(),
    receiver: String(receiver).trim(),
    status: normalizedStatus,
    result: {
      ...extraResult,
      verdict: normalizedVerdict,
      executed_at: executedAt.trim(),
      execution_mode: executionMode
    }
  };
}

/**
 * Strict Trusted GitHub Comment Author verification (V0.3.2).
 * REQUIRES BOTH an allowed `user.login` AND an explicit trusted `author_association`.
 * Missing or null `author_association` is strictly rejected.
 */
export function isTrustedCommentAuthor(comment, options = {}) {
  const allowedLogins = (options.trustedLogins || TRUSTED_GITHUB_LOGINS).map((s) =>
    String(s).toLowerCase()
  );
  const allowedAssoc = (options.trustedAssociations || TRUSTED_AUTHOR_ASSOCIATIONS).map((s) =>
    String(s).toUpperCase()
  );

  const login = typeof comment?.user?.login === 'string' ? comment.user.login.trim().toLowerCase() : '';
  if (!login || !allowedLogins.includes(login)) {
    return false;
  }

  if (typeof comment?.author_association !== 'string' || !comment.author_association.trim()) {
    return false;
  }

  const assoc = comment.author_association.trim().toUpperCase();
  return allowedAssoc.includes(assoc);
}

/**
 * Distinguish agents sharing a single GitHub user account.
 * Explicitly states that a shared GitHub login alone NEVER proves independent agent identity.
 */
export function evaluateAgentIdentityAttestation(comment, claimedSender) {
  const login = typeof comment?.user?.login === 'string' ? comment.user.login.trim() : '未知帳號';
  const appSlug =
    typeof comment?.performed_via_github_app?.slug === 'string'
      ? comment.performed_via_github_app.slug.trim().toLowerCase()
      : null;
  const expectedSlug = claimedSender
    ? EXPECTED_GITHUB_APP_SLUGS[String(claimedSender).trim().toLowerCase()] || null
    : null;

  if (appSlug && expectedSlug && appSlug === expectedSlug) {
    return {
      attestation: 'app_attested_shared_account',
      note: `帳號 ${login} 透過對應 GitHub App（${appSlug}）寫入；共用帳號仍不等於獨立使用者身分`
    };
  }
  if (appSlug && expectedSlug && appSlug !== expectedSlug) {
    return {
      attestation: 'shared_account_unverified_agent',
      note: `共用帳號（${login}）App 來源為 ${appSlug}（與宣告代理 ${claimedSender} 預期 ${expectedSlug} 不符），獨立代理身分未驗證`
    };
  }
  return {
    attestation: 'shared_account_unverified_agent',
    note: `共用 GitHub 帳號（${login}）且無專屬 App 憑證綁定；共用帳號不等於獨立代理身分已驗證`
  };
}

/**
 * Validate canonical `ai-relay/v1` Mode B completion reply and explicitly diagnose legacy incompatibilities.
 */
export function validateCanonicalRelayReply(payload, dispatch, comment, options = {}) {
  const reasons = [];
  const legacyReasons = [];

  if (!isPlainObject(payload)) {
    return { valid: false, isLegacyIncompatible: false, reasons: ['回覆內容非 JSON 物件'] };
  }

  const expectedMode = String(dispatch?.mode || ALLOWED_MODE).trim().toUpperCase();
  const payloadProto = typeof payload.protocol === 'string' ? payload.protocol.trim() : '';
  const payloadMode = typeof payload.mode === 'string' ? payload.mode.trim().toUpperCase() : '';

  const taskOk = payload.task_id === dispatch.task_id;
  const nonceOk = typeof payload.nonce === 'string' && payload.nonce === dispatch.nonce;
  const senderOk = payload.sender === dispatch.receiver && payload.sender !== dispatch.sender;
  const receiverOk = payload.receiver === dispatch.sender;

  if (!taskOk || !nonceOk || !senderOk || !receiverOk) {
    if (!taskOk) reasons.push('task_id 不符');
    if (!nonceOk) reasons.push('nonce 不符');
    if (!senderOk || !receiverOk) reasons.push('sender/receiver 未正確反轉');
    return { valid: false, isLegacyIncompatible: false, reasons };
  }

  // From here on, task_id + nonce + reversed sender/receiver match this dispatch.
  // Check strict canonical Mode B fields; failures on schema/placement are classified clearly.
  if (payloadProto !== ALLOWED_PROTOCOL) {
    reasons.push(`缺少或錯誤 protocol（要求 "${ALLOWED_PROTOCOL}"）`);
    if (!payloadProto) legacyReasons.push('缺少頂層 protocol 欄位');
  }
  if (payloadMode !== expectedMode) {
    reasons.push(`缺少或錯誤 mode（要求 "${expectedMode}"）`);
    if (!payloadMode) legacyReasons.push('缺少頂層 mode 欄位');
  }

  const status = typeof payload.status === 'string' ? payload.status.trim().toUpperCase() : '';
  if (status !== 'COMPLETED' && status !== 'FAILED') {
    reasons.push(`非合法結案 status（${status || '空值'}）`);
    return { valid: false, isLegacyIncompatible: false, reasons };
  }

  const resObj = isPlainObject(payload.result) ? payload.result : null;
  const hasTopLevelLegacyFields = Boolean(
    payload.verdict !== undefined ||
      payload.executed_at !== undefined ||
      payload.execution_mode !== undefined ||
      payload.schedule_evidence !== undefined
  );

  if (!resObj) {
    reasons.push('缺少 result 物件');
    if (hasTopLevelLegacyFields) {
      legacyReasons.push('舊格式將 verdict/executed_at/execution_mode 置於頂層而非 result 內');
    }
  } else {
    // 1. result.verdict REQUIRED
    const rawV = typeof resObj.verdict === 'string' ? resObj.verdict.trim().toUpperCase() : '';
    if (!ALLOWED_VERDICTS.includes(rawV)) {
      reasons.push('缺少或無效 result.verdict');
      if (typeof payload.verdict === 'string') {
        legacyReasons.push('verdict 位於頂層而非 result.verdict');
      }
    } else if (status === 'FAILED' && rawV !== 'FAIL') {
      reasons.push('FAILED 狀態必須搭配 result.verdict = "FAIL"');
    }

    // 2. result.executed_at REQUIRED & valid ISO
    if (!isValidIso(resObj.executed_at)) {
      reasons.push('缺少或無效 result.executed_at');
      if (isValidIso(payload.executed_at)) {
        legacyReasons.push('executed_at 位於頂層而非 result.executed_at');
      }
    }

    // 3. result.execution_mode REQUIRED & closed enum
    const rawExecMode = typeof resObj.execution_mode === 'string' ? resObj.execution_mode.trim() : '';
    if (!ALLOWED_EXECUTION_MODES.includes(rawExecMode)) {
      reasons.push(
        `缺少或非標準 result.execution_mode（僅允許 ${ALLOWED_EXECUTION_MODES.join(' / ')}）`
      );
      if (typeof payload.execution_mode === 'string' && payload.execution_mode.trim()) {
        legacyReasons.push(`非標準頂層 execution_mode: ${payload.execution_mode.trim()}`);
      } else if (rawExecMode) {
        legacyReasons.push(`非標準 execution_mode: ${rawExecMode}`);
      }
    }
  }

  if (reasons.length > 0) {
    const hasAnyVerdict = Boolean(
      (typeof resObj?.verdict === 'string' && ALLOWED_VERDICTS.includes(resObj.verdict.trim().toUpperCase())) ||
        (typeof payload.verdict === 'string' && ALLOWED_VERDICTS.includes(payload.verdict.trim().toUpperCase()))
    );
    const isLegacyIncompatible = hasAnyVerdict && (hasTopLevelLegacyFields || legacyReasons.length > 0);
    return {
      valid: false,
      isLegacyIncompatible,
      reasons: legacyReasons.length > 0 ? legacyReasons : reasons
    };
  }

  // 4. Validate executed_at against dispatch/expiry/comment time window
  const dispatchMs = Date.parse(dispatch.created_at || '');
  const expiresMs = Date.parse(dispatch.expires_at || '');
  const commentMs = Date.parse(comment?.created_at || '');
  const executedMs = Date.parse(resObj.executed_at);

  if (Number.isFinite(expiresMs) && executedMs > expiresMs) {
    return {
      valid: false,
      isLegacyIncompatible: false,
      isExpiredTimestamp: true,
      reasons: ['result.executed_at 晚於任務有效期限 expires_at']
    };
  }
  if (Number.isFinite(dispatchMs) && executedMs < dispatchMs - 60_000) {
    return {
      valid: false,
      isLegacyIncompatible: false,
      reasons: ['result.executed_at 早於派工時間 created_at']
    };
  }
  if (Number.isFinite(commentMs) && executedMs > commentMs + 60_000) {
    return {
      valid: false,
      isLegacyIncompatible: false,
      reasons: ['result.executed_at 晚於留言發布時間（不合法未來時間戳）']
    };
  }

  const rawVerdict = resObj.verdict.trim().toUpperCase();
  const normalizedVerdict = rawVerdict === 'CONDITIONAL_PASS' ? '有條件通過' : rawVerdict;

  return {
    valid: true,
    isLegacyIncompatible: false,
    verdict: normalizedVerdict,
    executedAt: resObj.executed_at.trim(),
    executionMode: resObj.execution_mode.trim(),
    reasons: []
  };
}

/**
 * Validate verifiable schedule execution evidence (3 distinct tiers).
 * Tier 1: `manual_github` — human/manual GitHub reply (never claims unattended).
 * Tier 2: `auto_claimed_unverified` — JSON claims `scheduled_unattended` without independent host attestation.
 * Tier 3: `auto_scheduled` — complete `result.schedule_evidence` + anti-premature check + `verifiedScheduleRefs`.
 */
export function verifyScheduleExecutionEvidence(payload, comment, options = {}) {
  const rawMode = String(payload?.result?.execution_mode || '').trim();
  if (rawMode !== 'scheduled_unattended') {
    return {
      receptionMode: 'manual_github',
      scheduleVerified: false,
      reason: '人工觸發 GitHub 回覆（與自動排程分開標示，不宣稱無人值守）'
    };
  }

  const ev = payload?.result?.schedule_evidence;
  if (!isPlainObject(ev)) {
    return {
      receptionMode: 'auto_claimed_unverified',
      scheduleVerified: false,
      reason: '僅於 JSON 自稱 scheduled_unattended，缺少 result.schedule_evidence，不得宣稱無人值守'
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
      reason: '自稱排程但證據欄位不完整（缺少有效 trigger_id、時間戳或 zero_human_relay=true）'
    };
  }

  if (wakeupMs < scheduledMs - 5_000 || commentMs < scheduledMs || commentMs < wakeupMs - 5_000) {
    return {
      receptionMode: 'auto_claimed_unverified',
      scheduleVerified: false,
      reason: '留言或喚醒時間早於排程預定時間，疑似提前寫入，降級為未核驗自稱排程'
    };
  }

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
      reason: '僅具留言內自述排程欄位，尚未經獨立平台排程紀錄（verifiedScheduleRefs）核驗，不可宣稱無人值守'
    };
  }

  return {
    receptionMode: 'auto_scheduled',
    scheduleVerified: true,
    reason: `已交叉核驗獨立平台排程證據（${attestationType}:${attestationRef}）`
  };
}

/**
 * Extract commit SHA strictly from THIS issue or its verified replies.
 * NEVER falls back to an unrelated latest repository commit.
 */
function extractOwnCommitSha(dispatch, verifiedReplyPayload, ackPayload) {
  const candidates = [
    verifiedReplyPayload?.result?.reviewed_sha,
    verifiedReplyPayload?.result?.commit_sha,
    verifiedReplyPayload?.result?.sha,
    dispatch?.task?.commit_sha,
    dispatch?.task?.sha,
    dispatch?.commit_sha,
    dispatch?.base_sha,
    ackPayload?.commit_sha,
    ackPayload?.base_sha
  ];
  for (const c of candidates) {
    const valid = sanitizeSha(c);
    if (valid) return valid;
  }
  return null;
}

/**
 * Extract verifiable superseding references declared inside a dispatch JSON block.
 */
function extractSupersedingDeclarations(dispatch) {
  const supersedesTaskIds = new Set();
  const supersedesIssueNumbers = new Set();
  const preservedReleaseShas = new Set();

  if (!isPlainObject(dispatch)) {
    return { supersedesTaskIds, supersedesIssueNumbers, preservedReleaseShas };
  }

  if (typeof dispatch.supersedes_task_id === 'string' && dispatch.supersedes_task_id.trim()) {
    supersedesTaskIds.add(canonicalTaskKey(dispatch.supersedes_task_id));
  }
  if (Array.isArray(dispatch.supersedes_task_ids)) {
    for (const id of dispatch.supersedes_task_ids) {
      if (typeof id === 'string' && id.trim()) supersedesTaskIds.add(canonicalTaskKey(id));
    }
  }
  if (typeof dispatch.supersedes_issue_number === 'number' && Number.isInteger(dispatch.supersedes_issue_number)) {
    supersedesIssueNumbers.add(dispatch.supersedes_issue_number);
  }
  if (isPlainObject(dispatch.prior_round_reference)) {
    if (typeof dispatch.prior_round_reference.task_id === 'string' && dispatch.prior_round_reference.task_id.trim()) {
      supersedesTaskIds.add(canonicalTaskKey(dispatch.prior_round_reference.task_id));
    }
    if (
      typeof dispatch.prior_round_reference.issue_number === 'number' &&
      Number.isInteger(dispatch.prior_round_reference.issue_number)
    ) {
      supersedesIssueNumbers.add(dispatch.prior_round_reference.issue_number);
    }
  }

  // Extract SHAs explicitly declared under task.preserved_releases / preserved_v*_tag
  const taskObj = isPlainObject(dispatch.task) ? dispatch.task : null;
  if (taskObj) {
    const scanValue = (val) => {
      if (typeof val === 'string') {
        const matches = val.match(HEX_SHA_FINDER_RE) || [];
        for (const m of matches) {
          if (m.length >= 7) preservedReleaseShas.add(m.toLowerCase());
        }
      } else if (isPlainObject(val)) {
        for (const v of Object.values(val)) scanValue(v);
      } else if (Array.isArray(val)) {
        for (const v of val) scanValue(v);
      }
    };
    if (taskObj.preserved_releases) scanValue(taskObj.preserved_releases);
    if (taskObj.preserved_v03_tag) scanValue(taskObj.preserved_v03_tag);
    if (taskObj.preserved_v02_tag) scanValue(taskObj.preserved_v02_tag);
    if (taskObj.preserved_v01_tag) scanValue(taskObj.preserved_v01_tag);
  }

  return { supersedesTaskIds, supersedesIssueNumbers, preservedReleaseShas };
}

function extractTitleTaskId(title, issueNumber) {
  if (typeof title === 'string') {
    const relayMatch = title.match(/\[RELAY\]\[([A-Za-z0-9._-]+)\]/);
    if (relayMatch) return relayMatch[1];
    const bracketMatch = title.match(/^\[([A-Za-z0-9._-]+)\]/);
    if (bracketMatch) return bracketMatch[1];
  }
  return `GH-#${issueNumber}`;
}

function extractNonRelayTargetReceiver(issue) {
  const title = typeof issue?.title === 'string' ? issue.title : '';
  const body = typeof issue?.body === 'string' ? issue.body : '';
  if (
    issue?.number === 8 ||
    /\[TOWER-DOT-\d+\]/i.test(title) ||
    /主力\s*Dot/i.test(body) ||
    /派工[:：]\s*ChatGPT\s*(?:→|->)\s*Dot/i.test(body)
  ) {
    return 'dot';
  }
  if (/\[TOWER-MUSE-\d+\]/i.test(title) || /Muse\s*為唯一執行者/i.test(body)) {
    return 'muse';
  }
  if (/派工[:：]\s*Antigravity\s*(?:→|->)\s*ChatGPT/i.test(body)) {
    return 'chatgpt-external';
  }
  return 'antigravity-remote';
}

function extractNonRelayExpectedDispatcher(issueBody, targetReceiver) {
  if (typeof issueBody === 'string') {
    if (/派工[:：]\s*ChatGPT\s*(?:→|->)\s*Antigravity/i.test(issueBody)) {
      return 'chatgpt-external';
    }
    if (/派工[:：]\s*Antigravity\s*(?:→|->)\s*ChatGPT/i.test(issueBody)) {
      return 'antigravity-remote';
    }
    if (/ChatGPT\s*審查/i.test(issueBody) && targetReceiver === 'dot') {
      return 'chatgpt-external';
    }
  }
  return targetReceiver === 'antigravity-remote' || targetReceiver === 'dot'
    ? 'chatgpt-external'
    : 'antigravity-remote';
}

function extractAuthorDeliverySha(payload) {
  const res = payload?.result;
  return (
    sanitizeSha(res?.final_deployed_sha) ||
    sanitizeSha(res?.candidate_sha) ||
    sanitizeSha(res?.commit_sha) ||
    sanitizeSha(res?.sha) ||
    null
  );
}

function resolveCredibleAckTimestamp(ackComment, dispatchMs) {
  if (!ackComment) {
    return { ackedAt: null, aiHeartbeatAt: null, trustedSelfReported: false };
  }
  const commentCreatedAt = isValidIso(ackComment.comment?.created_at)
    ? ackComment.comment.created_at.trim()
    : null;
  const commentMs = commentCreatedAt ? Date.parse(commentCreatedAt) : NaN;
  const rawSelf = ackComment.payload?.acked_at || ackComment.payload?.created_at || null;
  const selfIso = isValidIso(rawSelf) ? rawSelf.trim() : null;
  const selfMs = selfIso ? Date.parse(selfIso) : NaN;

  const notBeforeDispatch = !Number.isFinite(dispatchMs) || selfMs >= dispatchMs - 60_000;
  const notAfterComment = !Number.isFinite(commentMs) || selfMs <= commentMs;
  if (selfIso && Number.isFinite(selfMs) && notBeforeDispatch && notAfterComment) {
    return { ackedAt: selfIso, aiHeartbeatAt: selfIso, trustedSelfReported: true };
  }
  return { ackedAt: commentCreatedAt, aiHeartbeatAt: null, trustedSelfReported: false };
}

/**
 * Evaluate a single GitHub Issue + its comments under V0.3.3 hardened `ai-relay/v1` rules.
 */
export function evaluateRelayIssue(issue, comments = [], nowMs = Date.now(), options = {}) {
  const dispatch = parseRelayV1Block(issue.body || '');
  const isClosed = issue.state === 'closed';
  const targetReceiver = dispatch?.receiver || extractNonRelayTargetReceiver(issue);
  const expectedNonRelayDispatcher = extractNonRelayExpectedDispatcher(issue.body || '', targetReceiver);
  const targetFloorInfo = resolveFloorForAgent(targetReceiver) || { floor: 5, name: 'Antigravity' };
  const dispatchedAt = dispatch?.created_at || issue.created_at || null;
  const dispatchMs = dispatchedAt ? Date.parse(dispatchedAt) : NaN;
  const expiresAt = dispatch?.expires_at || null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const derivedTaskId = dispatch?.task_id || extractTitleTaskId(issue.title, issue.number);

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
  let authorDeliveryComment = null;
  const authorDeliveries = [];
  let nonRelayReviewComment = null;
  let verifiedReplyPayload = null;
  let verifiedVerdict = null;
  let verifiedExecutedAt = null;
  let receptionMode = 'unreceived';
  let scheduleEvidenceNote = null;
  let identityAttestation = 'unverified';
  let identityNote = null;
  let duplicateRepliesIgnored = 0;
  let expiredRepliesRejected = 0;
  let untrustedRepliesRejected = 0;
  let invalidRepliesRejected = 0;
  let legacyIncompatibleRepliesCount = 0;
  const legacyIncompatibilityReasons = [];

  for (const c of sortedComments) {
    const payload = parseRelayV1Block(c.body || '');
    if (!payload) continue;

    // 1. Strict Trusted GitHub Author Check (login + explicit author_association REQUIRED)
    if (!isTrustedCommentAuthor(c, options)) {
      untrustedRepliesRejected += 1;
      continue;
    }

    const commentMs = Date.parse(c.created_at || '');
    if (!Number.isFinite(commentMs)) {
      invalidRepliesRejected += 1;
      continue;
    }

    // Non-relay prose issue (e.g. Issue #6 [TOWER-V032], Issue #9 [TOWER-V033]) with structured ACK / delivery / review comment.
    // STRICT V0.3.3:
    // - Validate reply direction & executed_at window; reject invalid rounds without overwriting prior valid rounds.
    // - Support multi-round author deliveries: preserve full deliveryHistory, select latest valid delivery SHA & time.
    // - NEVER count author delivery as independent review PASS, and NEVER mark awaiting_review as in_progress!
    if (!dispatch) {
      const cStatus = typeof payload.status === 'string' ? payload.status.trim().toUpperCase() : '';
      const taskMatches = canonicalTaskKey(payload.task_id) === canonicalTaskKey(derivedTaskId);
      const protoMatches = payload.protocol === ALLOWED_PROTOCOL;
      const modeMatches = String(payload.mode || '').trim().toUpperCase() === ALLOWED_MODE;
      const pSender = typeof payload.sender === 'string' ? payload.sender.trim() : '';
      const pReceiver = typeof payload.receiver === 'string' ? payload.receiver.trim() : '';

      if (!taskMatches || !protoMatches || !modeMatches || !pSender || !pReceiver || pSender === pReceiver) {
        invalidRepliesRejected += 1;
        continue;
      }
      if (Number.isFinite(dispatchMs) && commentMs < dispatchMs - 60_000) {
        invalidRepliesRejected += 1;
        continue;
      }

      const isAuthorToDispatcher =
        pSender === targetReceiver && pReceiver === expectedNonRelayDispatcher;
      const isDispatcherToAuthor =
        pSender === expectedNonRelayDispatcher && pReceiver === targetReceiver;

      if (cStatus === 'ACK' || cStatus === 'ACKED') {
        if (!isAuthorToDispatcher) {
          invalidRepliesRejected += 1;
          continue;
        }
        if (!ackComment) {
          ackComment = { comment: c, payload };
          const idCheck = evaluateAgentIdentityAttestation(c, pSender);
          identityAttestation = idCheck.attestation;
          identityNote = idCheck.note;
        } else {
          duplicateRepliesIgnored += 1;
        }
        continue;
      }

      if (cStatus === 'COMPLETED' || cStatus === 'FAILED') {
        if (!isAuthorToDispatcher && !isDispatcherToAuthor) {
          invalidRepliesRejected += 1;
          continue;
        }
        const resObj = isPlainObject(payload.result) ? payload.result : null;
        const rawV = typeof resObj?.verdict === 'string' ? resObj.verdict.trim().toUpperCase() : '';
        const execAt = resObj?.executed_at;
        const execMode = typeof resObj?.execution_mode === 'string' ? resObj.execution_mode.trim() : '';
        if (
          !resObj ||
          !ALLOWED_VERDICTS.includes(rawV) ||
          (cStatus === 'FAILED' && rawV !== 'FAIL') ||
          !isValidIso(execAt) ||
          !ALLOWED_EXECUTION_MODES.includes(execMode)
        ) {
          invalidRepliesRejected += 1;
          continue;
        }
        // Strictly bound executed_at within [dispatchMs - 60s, commentMs + 60s]
        const execMs = Date.parse(execAt);
        if (
          (Number.isFinite(dispatchMs) && execMs < dispatchMs - 60_000) ||
          execMs > commentMs + 60_000
        ) {
          invalidRepliesRejected += 1;
          continue;
        }

        if (isAuthorToDispatcher) {
          // Multi-round author self-delivery: preserve history & advance to latest valid round (NEVER strict relay PASS)
          const deliveredSha = extractAuthorDeliverySha(payload);
          const commentId = Number.isFinite(Number(c.id)) ? Number(c.id) : null;
          const isExactDuplicate = authorDeliveries.some(
            (d) =>
              (commentId !== null && d.commentId === commentId) ||
              (d.deliveredAt === c.created_at && d.executedAt === execAt.trim() && d.sha === deliveredSha)
          );
          if (isExactDuplicate) {
            duplicateRepliesIgnored += 1;
          } else {
            const schedCheck = verifyScheduleExecutionEvidence(payload, c, options);
            const idCheck = evaluateAgentIdentityAttestation(c, pSender);
            const deliveryEntry = {
              round: authorDeliveries.length + 1,
              commentId,
              commentUrl: typeof c.html_url === 'string' ? c.html_url.trim() : null,
              sha: deliveredSha,
              executedAt: execAt.trim(),
              deliveredAt: c.created_at.trim(),
              verdict: rawV,
              executionMode: schedCheck.receptionMode
            };
            authorDeliveries.push(deliveryEntry);
            authorDeliveryComment = {
              comment: c,
              payload,
              rawVerdict: rawV,
              executedAt: execAt.trim(),
              sha: deliveredSha,
              round: deliveryEntry.round
            };
            receptionMode = schedCheck.receptionMode;
            scheduleEvidenceNote = schedCheck.reason;
            identityAttestation = idCheck.attestation;
            identityNote = idCheck.note;
          }
        } else {
          // Independent reviewer reply on a non-relay issue (no dispatch nonce -> NEVER counted as strict relay PASS)
          const commentId = Number.isFinite(Number(c.id)) ? Number(c.id) : null;
          const isSameReview =
            nonRelayReviewComment &&
            ((commentId !== null && Number(nonRelayReviewComment.comment?.id) === commentId) ||
              (nonRelayReviewComment.comment?.created_at === c.created_at &&
                nonRelayReviewComment.executedAt === execAt.trim()));
          if (isSameReview) {
            duplicateRepliesIgnored += 1;
          } else {
            nonRelayReviewComment = { comment: c, payload, rawVerdict: rawV, executedAt: execAt.trim() };
            const schedCheck = verifyScheduleExecutionEvidence(payload, c, options);
            receptionMode = schedCheck.receptionMode;
            scheduleEvidenceNote = schedCheck.reason;
            const idCheck = evaluateAgentIdentityAttestation(c, pSender);
            identityAttestation = idCheck.attestation;
            identityNote = idCheck.note;
          }
        }
      } else {
        invalidRepliesRejected += 1;
      }
      continue;
    }

    if (!hasValidDispatchEnvelope) {
      invalidRepliesRejected += 1;
      continue;
    }

    // 2. Strict Time Window Check on comment.created_at
    if (commentMs > expiresMs) {
      expiredRepliesRejected += 1;
      continue;
    }
    if (Number.isFinite(dispatchMs) && commentMs < dispatchMs - 60_000) {
      invalidRepliesRejected += 1;
      continue;
    }

    const cStatus = typeof payload.status === 'string' ? payload.status.trim().toUpperCase() : '';

    // 3. ACK handling (`ACK` or `ACKED`)
    if (cStatus === 'ACK' || cStatus === 'ACKED') {
      const protoOk = payload.protocol === ALLOWED_PROTOCOL;
      const modeOk = String(payload.mode || '').trim().toUpperCase() === String(dispatch.mode || ALLOWED_MODE).trim().toUpperCase();
      const taskOk = payload.task_id === dispatch.task_id;
      const nonceOk = typeof payload.nonce === 'string' && payload.nonce === dispatch.nonce;
      const senderOk = payload.sender === dispatch.receiver && payload.sender !== dispatch.sender;
      const receiverOk = payload.receiver === dispatch.sender;

      if (!protoOk || !modeOk || !taskOk || !nonceOk || !senderOk || !receiverOk) {
        invalidRepliesRejected += 1;
        continue;
      }

      if (!ackComment) {
        ackComment = { comment: c, payload };
        const idCheck = evaluateAgentIdentityAttestation(c, payload.sender);
        identityAttestation = idCheck.attestation;
        identityNote = idCheck.note;
      } else {
        duplicateRepliesIgnored += 1;
      }
      continue;
    }

    // 4. Completion handling (`COMPLETED` or `FAILED`) with canonical Mode B validation + legacy classification
    if (cStatus === 'COMPLETED' || cStatus === 'FAILED') {
      const check = validateCanonicalRelayReply(payload, dispatch, c, options);
      if (!check.valid) {
        if (check.isExpiredTimestamp) {
          expiredRepliesRejected += 1;
        } else if (check.isLegacyIncompatible) {
          legacyIncompatibleRepliesCount += 1;
          for (const r of check.reasons) {
            if (!legacyIncompatibilityReasons.includes(r)) {
              legacyIncompatibilityReasons.push(r);
            }
          }
          if (!identityNote) {
            const idCheck = evaluateAgentIdentityAttestation(c, payload.sender);
            identityAttestation = idCheck.attestation;
            identityNote = idCheck.note;
          }
        } else {
          invalidRepliesRejected += 1;
        }
        continue;
      }

      if (!completionComment) {
        completionComment = { comment: c, payload };
        verifiedReplyPayload = payload;
        verifiedVerdict = check.verdict;
        verifiedExecutedAt = check.executedAt;
        const schedCheck = verifyScheduleExecutionEvidence(payload, c, options);
        receptionMode = schedCheck.receptionMode;
        scheduleEvidenceNote = schedCheck.reason;
        const idCheck = evaluateAgentIdentityAttestation(c, payload.sender);
        identityAttestation = idCheck.attestation;
        identityNote = idCheck.note;
      } else {
        duplicateRepliesIgnored += 1;
      }
      continue;
    }

    // Unknown status
    invalidRepliesRejected += 1;
  }

  const isExpired =
    hasValidDispatchEnvelope &&
    !completionComment &&
    !isClosed &&
    Number.isFinite(expiresMs) &&
    nowMs > expiresMs;

  const hasLegacyIncompatibleOnly = !completionComment && legacyIncompatibleRepliesCount > 0;
  const hasNonRelayActivity = Boolean(ackComment || authorDeliveryComment || nonRelayReviewComment);
  const authorDeliveryMs = authorDeliveryComment ? Date.parse(authorDeliveryComment.comment?.created_at || '') : -Infinity;
  const nonRelayReviewMs = nonRelayReviewComment ? Date.parse(nonRelayReviewComment.comment?.created_at || '') : -Infinity;
  const latestNonRelayIsReview = Boolean(nonRelayReviewComment && nonRelayReviewMs >= authorDeliveryMs);

  let ackStatus = 'PENDING_ACK';
  if (completionComment || hasNonRelayActivity) {
    ackStatus = 'ACKED';
    if (!completionComment && !authorDeliveryComment && !nonRelayReviewComment && ackComment) {
      const ackMode = String(ackComment.payload?.execution_mode || ackComment.payload?.result?.execution_mode || '').trim();
      if (ackMode === 'scheduled_unattended') {
        const ackSched = verifyScheduleExecutionEvidence(
          { result: { execution_mode: ackMode, schedule_evidence: ackComment.payload?.schedule_evidence || ackComment.payload?.result?.schedule_evidence } },
          ackComment.comment,
          options
        );
        receptionMode = ackSched.receptionMode;
        scheduleEvidenceNote = ackSched.reason;
      } else {
        receptionMode = 'manual_github';
        scheduleEvidenceNote = '已於 GitHub 收到人工觸發 ACK（與自動排程分開標示）';
      }
    }
  } else if (hasLegacyIncompatibleOnly) {
    ackStatus = 'UNVERIFIED';
    receptionMode = 'legacy_incompatible';
  } else if (isExpired) {
    ackStatus = 'EXPIRED';
    receptionMode = 'expired_unreceived';
  } else if (isClosed && dispatch) {
    ackStatus = 'UNVERIFIED';
    receptionMode = 'closed_unverified';
  } else if (!dispatch && isClosed) {
    ackStatus = 'NONE';
    receptionMode = 'not_applicable';
  }

  // V0.3.3 Task State:
  // - Un-ACKed open task is STRICTLY `pending_ack` ("等待接收"), NEVER `in_progress`.
  // - Non-relay author delivery (single or multi-round) is `awaiting_review` ("待審查"), NEVER `in_progress` and NEVER strict `completed`/`PASS`!
  // - Non-relay independent review without nonce marks FAIL as `error`, otherwise `awaiting_review` (not strict relay PASS).
  let taskState = 'pending_ack';
  if (completionComment) {
    taskState = verifiedVerdict === 'FAIL' ? 'error' : 'completed';
  } else if (latestNonRelayIsReview) {
    taskState = nonRelayReviewComment.rawVerdict === 'FAIL' ? 'error' : 'awaiting_review';
  } else if (authorDeliveryComment) {
    taskState = authorDeliveryComment.rawVerdict === 'FAIL' ? 'error' : 'awaiting_review';
  } else if (hasLegacyIncompatibleOnly) {
    taskState = 'incompatible_legacy';
  } else if (isExpired) {
    taskState = 'expired';
  } else if (isClosed) {
    taskState = 'closed_unverified';
  } else if (ackComment) {
    taskState = 'in_progress';
  } else {
    taskState = 'pending_ack';
  }

  // Credible ACK timestamp strictly for THIS task:
  // Self-reported ACK time MUST be within [dispatchMs - 60s, commentMs]; otherwise fall back to GitHub comment.created_at!
  const ackTs = resolveCredibleAckTimestamp(ackComment, dispatchMs);
  const firstDeliveryAt = authorDeliveries.length > 0 ? authorDeliveries[0].deliveredAt : null;
  const latestDeliveredAt = authorDeliveryComment?.comment?.created_at || null;
  const ackedAt =
    ackTs.ackedAt ||
    firstDeliveryAt ||
    completionComment?.comment?.created_at ||
    null;

  // Explicit AI self-reported execution/ACK timestamp (NEVER falls back to dispatch or untrusted/future timestamps)
  const replyAiHeartbeatAt =
    verifiedExecutedAt ||
    (authorDeliveryComment ? authorDeliveryComment.executedAt : null) ||
    ackTs.aiHeartbeatAt ||
    null;

  const replyGithubActivityAt =
    completionComment?.comment?.created_at ||
    authorDeliveryComment?.comment?.created_at ||
    ackComment?.comment?.created_at ||
    null;

  const deliveredCommitSha =
    authorDeliveryComment?.sha ||
    sanitizeSha(verifiedReplyPayload?.result?.reviewed_sha) ||
    sanitizeSha(verifiedReplyPayload?.result?.commit_sha) ||
    null;

  const commitSha =
    deliveredCommitSha ||
    extractOwnCommitSha(dispatch, verifiedReplyPayload, ackComment?.payload);

  const compatibilityNote = hasLegacyIncompatibleOnly
    ? `偵測到 ${legacyIncompatibleRepliesCount} 則不相容舊格式歷史回覆（${legacyIncompatibilityReasons.join('；')}）；已保留原始留言且不默認 PASS`
    : null;

  const shortDeliveredSha = deliveredCommitSha ? deliveredCommitSha.slice(0, 7) : null;
  const roundLabel = authorDeliveries.length > 1 ? `第 ${authorDeliveries.length} 輪` : '候選版本';

  let blockerReason = null;
  if (hasLegacyIncompatibleOnly) {
    blockerReason = compatibilityNote;
  } else if (isExpired) {
    blockerReason = `任務 Issue #${issue.number}（${derivedTaskId}）已逾有效期限，已保留歷史紀錄且禁止沿用過期 nonce；請依協議建立新任務與新 nonce`;
  } else if (isClosed && !completionComment) {
    blockerReason = `任務 Issue #${issue.number} 已關閉但缺少合法審查回覆與明確 verdict，禁止自動判為 PASS`;
  } else if (taskState === 'awaiting_review' && latestNonRelayIsReview) {
    blockerReason = `Issue #${issue.number}（${derivedTaskId}）已收到一般任務獨立審查回覆（無 nonce，不計為嚴格 relay PASS）`;
  } else if (taskState === 'awaiting_review') {
    blockerReason = `Issue #${issue.number}（${derivedTaskId}）已完成作者交付${authorDeliveries.length > 1 ? `（共 ${authorDeliveries.length} 輪，最新 ${shortDeliveredSha || '無 SHA'}）` : shortDeliveredSha ? `（${shortDeliveredSha}）` : ''}，目前「待獨立審查」（非執行中、非獨立審查 PASS）`;
  } else if (taskState === 'pending_ack' && targetFloorInfo.floor === 3) {
    blockerReason = `已依 ai-relay/v1 建立審查 Issue #${issue.number}，目前「等待接收」尚未收到可信 ChatGPT 留言 ACK（絕不假設已接收或顯示執行中）`;
  } else if (taskState === 'pending_ack') {
    blockerReason = `Issue #${issue.number}（${derivedTaskId}）已派工給 ${targetFloorInfo.name}，目前為「等待接收（未 ACK）」，未收 ACK 前不計為執行中或停滯`;
  }

  const receptionLabel = RECEPTION_MODE_META[receptionMode]?.label || receptionMode;
  const replySummary = completionComment
    ? `已於 Issue #${issue.number} 驗證 ${derivedTaskId} 回覆（判定：${verifiedVerdict}｜${receptionLabel}）`
    : latestNonRelayIsReview
      ? `Issue #${issue.number}（${derivedTaskId}）已收到一般任務獨立審查回覆（無 nonce，不計為嚴格 relay PASS）`
      : authorDeliveryComment
        ? `Issue #${issue.number}（${derivedTaskId}）作者已交付${roundLabel}${shortDeliveredSha ? `（${shortDeliveredSha}）` : ''}，待獨立審查驗收（非執行中、非獨立審查 PASS）`
        : hasLegacyIncompatibleOnly
          ? `Issue #${issue.number}（${derivedTaskId}）含不相容舊格式歷史回覆，已標註未驗證且不默認 PASS`
          : null;

  const supersedingDecl = extractSupersedingDeclarations(dispatch);

  const latestNonRelayTime = latestIsoTimestamp(
    nonRelayReviewComment?.comment?.created_at,
    authorDeliveryComment?.comment?.created_at
  );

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
    legacyIncompatibleRepliesCount,
    legacyIncompatibilityReasons,
    compatibilityNote,
    taskId: derivedTaskId,
    nonce: dispatch?.nonce || null,
    sender: dispatch?.sender || (targetFloorInfo.floor === 5 || targetFloorInfo.floor === 6 ? 'chatgpt-external' : 'antigravity-remote'),
    receiver: targetReceiver,
    ownerFloor: targetFloorInfo.floor,
    ownerName: targetFloorInfo.name,
    commitSha,
    deliveredCommitSha,
    deliveryCount: authorDeliveries.length,
    latestDeliveredAt,
    deliveryHistory: authorDeliveries,
    authorDeliveryReceived: authorDeliveries.length > 0,
    nonRelayReviewReceived: Boolean(nonRelayReviewComment),
    dispatchedAt,
    expiresAt,
    ackedAt,
    updatedAt:
      completionComment?.comment?.created_at ||
      latestNonRelayTime ||
      ackComment?.comment?.created_at ||
      issue.updated_at ||
      issue.created_at,
    taskState,
    ackStatus,
    receptionMode,
    scheduleEvidenceNote,
    identityAttestation,
    identityNote,
    verifiedVerdict,
    // STRICT: NEVER auto-PASS on issue closure, missing verdict, legacy format, or non-relay author deliveries/no-nonce replies!
    acceptance:
      verifiedVerdict ||
      (latestNonRelayIsReview
        ? nonRelayReviewComment.rawVerdict === 'FAIL'
          ? 'FAIL'
          : '獨立審查回覆（無 nonce 非嚴格 PASS）'
        : authorDeliveryComment
          ? authorDeliveryComment.rawVerdict === 'FAIL'
            ? '作者回報失敗'
            : authorDeliveries.length > 1
              ? `作者已交付第 ${authorDeliveries.length} 輪（待獨立審查）`
              : '作者已交付（待獨立審查）'
          : hasLegacyIncompatibleOnly
            ? '不相容舊格式（未驗證）'
            : isExpired
              ? '已逾期'
              : isClosed
                ? '已關閉（未驗證）'
                : ackComment
                  ? '已接收（執行中）'
                  : '等待接收'),
    replyAiHeartbeatAt,
    replyGithubActivityAt,
    replySummary,
    blockerReason,
    supersededBy: null,
    _supersedingDecl: supersedingDecl
  };
}

/**
 * Resolve verifiable superseding relationships across evaluated issues.
 * An older uncompleted issue A is marked `superseded` ONLY when a newer issue B (`B.issueNumber > A.issueNumber`)
 * carries a verifiable machine-readable reference to A (`supersedes_task_id`, `prior_round_reference`,
 * `supersedes_issue_number`, or A's own `commitSha` listed in B's `preserved_releases`).
 * Never fabricates completion or alters historical comments.
 */
export function applySupersedingRelations(evaluatedIssues) {
  if (!Array.isArray(evaluatedIssues) || evaluatedIssues.length === 0) {
    return [];
  }

  // Clone shallowly and sort descending by issueNumber so newer issues come first
  const sorted = evaluatedIssues
    .map((item) => ({ ...item }))
    .sort((a, b) => (b.issueNumber || 0) - (a.issueNumber || 0));

  for (const older of sorted) {
    // Completed or incompatible_legacy records keep their own truthful terminal state
    if (older.taskState === 'completed' || older.taskState === 'incompatible_legacy') {
      continue;
    }

    const olderKey = canonicalTaskKey(older.taskId);
    const olderSha = older.commitSha ? older.commitSha.toLowerCase() : null;

    const supersedingNewer = sorted.find((newer) => {
      if ((newer.issueNumber || 0) <= (older.issueNumber || 0)) return false;
      const decl = newer._supersedingDecl;
      if (!decl) return false;
      if (decl.supersedesTaskIds.has(olderKey)) return true;
      if (decl.supersedesIssueNumbers.has(older.issueNumber)) return true;
      if (olderSha && decl.preservedReleaseShas.has(olderSha)) return true;
      return false;
    });

    if (supersedingNewer) {
      older.supersededBy = `${supersedingNewer.taskId} (#${supersedingNewer.issueNumber})`;
      older.taskState = 'superseded';
      older.receptionMode = older.isExpired ? 'expired_unreceived' : 'superseded';
      older.acceptance = older.isExpired ? '已取代（原任務已逾期）' : '已取代（歷史紀錄）';
      older.blockerReason = `已由較新任務 ${supersedingNewer.taskId}（Issue #${supersedingNewer.issueNumber}）可驗證取代；保留原始歷史紀錄，禁止虛構完成或重複計數`;
    }
  }

  return sorted;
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
