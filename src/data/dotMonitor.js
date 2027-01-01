import { isTrustedCommentAuthor, verifyScheduleExecutionEvidence } from './relayLifecycle.js';
import { isAllowedPublicUrl } from './whitelist.js';
import { scanForSensitiveLeaks } from './sanitizer.js';

/**
 * V0.3.3 Strict `tower-monitor/v1` Read-Only Dot Monitor Validator & Freshness Engine.
 * Security & Honesty Guarantees:
 * 1. Strictly binds to authorized public source: `momentxd-byte/ai-team-tower` Issue #8, Comment #8209866393.
 * 2. Strict schema, field types, closed enums, trusted GitHub author (`login` + explicit `author_association`),
 *    and chronological timestamp ordering (`issue.created_at <= observed_at <= submitted_at <= comment.created_at <= now`).
 * 3. Shared GitHub account (`momentxd-byte`) is NEVER treated as independent agent identity proof.
 * 4. Pure data parsing only — NEVER executes comment content, NEVER fetches URLs from comments, NEVER dispatches tasks.
 * 5. Public minimal allowlist & defense-in-depth secret/private leak scanning.
 * 6. Explicitly separates `observed_at` and `githubWrittenAt` from real-time AI heartbeat (`aiHeartbeatAt` stays null);
 *    always marks single manual check, freshness state, offline-snapshot fallback, and `continuousMonitoringStatus = 'NOT RUN'`.
 */

export const DOT_MONITOR_SCHEMA = 'tower-monitor/v1';
export const DOT_MONITOR_REPO = 'momentxd-byte/ai-team-tower';
export const DOT_MONITOR_ISSUE_NUMBER = 8;
export const DOT_MONITOR_COMMENT_ID = 8209866393;
export const DOT_MONITOR_TASK_ID = 'TOWER-DOT-001';
export const DOT_MONITOR_AGENT = 'dot';

export const DOT_LIVE_MONITOR_ISSUE_NUMBER = 11;
export const DOT_LIVE_MONITOR_COMMENT_ID = null; // Accepts latest compliant tower-monitor/v1 on Issue #11

export const DOT_FRESH_MAX_MS = 60 * 60_000; // < 60 min: fresh single-check snapshot
export const DOT_STALE_AFTER_MS = 6 * 60 * 60_000; // >= 6 hours: stale / expired

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const ALLOWED_VERDICTS = Object.freeze(['PASS', 'FAIL', 'NOT RUN']);
const ALLOWED_REVIEW_STATUSES = Object.freeze(['NOT RUN', 'PASS', 'CONDITIONAL_PASS', 'FAIL']);
const ALLOWED_REPORT_STATUSES = Object.freeze(['DELIVERED', 'PENDING', 'FAILED']);
const ALLOWED_EXECUTION_MODES = Object.freeze(['manual_github', 'scheduled_unattended']);
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isValidIso(val) {
  return typeof val === 'string' && ISO_RE.test(val.trim()) && Number.isFinite(Date.parse(val.trim()));
}

function isNonEmptyString(val, maxLen = 400) {
  return typeof val === 'string' && val.trim().length > 0 && val.trim().length <= maxLen;
}

function cleanText(val, maxLen = 240) {
  if (typeof val !== 'string') return '';
  const cleaned = val.replace(CONTROL_CHARS_RE, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Strictly parse `<!-- TOWER-MONITOR-V1 --> ... ```json {...} ``` ... <!-- /TOWER-MONITOR-V1 -->`.
 * Rejects malformed JSON, non-object JSON, or multiple conflicting monitor blocks.
 * Never executes any content inside markdown/JSON.
 */
function hasDuplicateJsonKeys(jsonStr) {
  let i = 0;
  const n = jsonStr.length;
  const stack = []; // stack of { type: 'object'|'array', keys?: Set, expectKey?: boolean }

  const skipWs = () => {
    while (i < n && /\s/.test(jsonStr[i])) i += 1;
  };
  const readString = () => {
    i += 1; // skip opening "
    let out = '';
    while (i < n) {
      const ch = jsonStr[i];
      if (ch === '\\') {
        out += jsonStr.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return out;
      }
      out += ch;
      i += 1;
    }
    return out;
  };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    const ch = jsonStr[i];
    const top = stack[stack.length - 1];

    if (ch === '{') {
      stack.push({ type: 'object', keys: new Set(), expectKey: true });
      i += 1;
    } else if (ch === '[') {
      stack.push({ type: 'array' });
      i += 1;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
      i += 1;
    } else if (ch === ',') {
      if (top && top.type === 'object') top.expectKey = true;
      i += 1;
    } else if (ch === ':') {
      if (top && top.type === 'object') top.expectKey = false;
      i += 1;
    } else if (ch === '"') {
      const rawKey = readString();
      if (top && top.type === 'object' && top.expectKey) {
        let decoded = rawKey;
        try {
          decoded = JSON.parse(`"${rawKey}"`);
        } catch {
          // keep rawKey
        }
        if (top.keys.has(decoded)) return true;
        top.keys.add(decoded);
      }
    } else {
      i += 1;
    }
  }
  return false;
}

export function parseTowerMonitorV1Block(markdownText) {
  if (!markdownText || typeof markdownText !== 'string') {
    return { ok: false, payload: null, error: '留言內容非字串或為空' };
  }
  const blockRe =
    /<!--\s*TOWER-MONITOR-V1\s*-->[\s\S]*?```json\s*(\{[\s\S]*?\})\s*```[\s\S]*?<!--\s*\/TOWER-MONITOR-V1\s*-->/g;
  const matches = [...markdownText.matchAll(blockRe)];
  if (matches.length === 0) {
    return { ok: false, payload: null, error: '缺少 TOWER-MONITOR-V1 JSON 區塊' };
  }
  if (matches.length > 1) {
    return { ok: false, payload: null, error: '偵測到多個 TOWER-MONITOR-V1 區塊（拒收衝突報告）' };
  }
  const rawJson = matches[0][1];
  try {
    const parsed = JSON.parse(rawJson);
    if (!isPlainObject(parsed)) {
      return { ok: false, payload: null, error: 'TOWER-MONITOR-V1 內容必須為 JSON 物件' };
    }
    if (hasDuplicateJsonKeys(rawJson)) {
      return { ok: false, payload: null, error: 'TOWER-MONITOR-V1 偵測到重複 JSON key（拒收歧義報告）' };
    }
    return { ok: true, payload: parsed, error: null };
  } catch {
    return { ok: false, payload: null, error: 'TOWER-MONITOR-V1 JSON 語法解析失敗' };
  }
}

/**
 * Evaluate Dot identity attestation honestly:
 * A shared GitHub account (`momentxd-byte`) can NEVER prove independent Dot agent identity.
 */
export function evaluateDotIdentityAttestation(comment) {
  const login = typeof comment?.user?.login === 'string' ? comment.user.login.trim() : '未知帳號';
  const appSlug =
    typeof comment?.performed_via_github_app?.slug === 'string'
      ? comment.performed_via_github_app.slug.trim().toLowerCase()
      : null;

  if (appSlug) {
    return {
      attestation: 'shared_account_unverified_agent',
      note: `共用 GitHub 帳號（${login}，透過 App：${appSlug} 寫入）；共用帳號不得當作 Dot 獨立代理身分證明`
    };
  }
  return {
    attestation: 'shared_account_unverified_agent',
    note: `共用 GitHub 帳號（${login}，無專屬代理憑證）；共用帳號不得當作 Dot 獨立代理身分證明`
  };
}

/**
 * Strict schema, field type, evidence URL allowlist, leak-scan, and chronology validator for `tower-monitor/v1`.
 */
export function validateDotMonitorPayload(payload, issue, comment, nowMs = Date.now(), options = {}) {
  const errors = [];
  const expectedTaskId =
    options.expectedTaskId !== undefined ? options.expectedTaskId : DOT_MONITOR_TASK_ID;
  const expectedAgent = options.expectedAgent ?? DOT_MONITOR_AGENT;

  if (!isPlainObject(payload)) {
    return { valid: false, errors: ['報告 payload 非 JSON 物件'] };
  }

  // Defense-in-depth: block any credentials / private tokens / private repo references immediately
  const leaks = scanForSensitiveLeaks(payload);
  if (leaks.length > 0) {
    return { valid: false, errors: [`偵測到禁止公開的敏感資料（${leaks.join(', ')}）`] };
  }

  if (payload.schema !== DOT_MONITOR_SCHEMA) {
    errors.push(`schema 不符（要求 "${DOT_MONITOR_SCHEMA}"）`);
  }
  if (!isNonEmptyString(payload.task_id, 64)) {
    errors.push('task_id 必須為非空字串');
  } else if (expectedTaskId && payload.task_id.trim() !== expectedTaskId) {
    errors.push(`task_id 不符（要求 "${expectedTaskId}"）`);
  }
  if (!Number.isInteger(payload.phase) || payload.phase < 1 || payload.phase > 10) {
    errors.push('phase 必須為 1–10 的整數');
  }
  if (typeof payload.agent !== 'string' || payload.agent.trim().toLowerCase() !== expectedAgent) {
    errors.push(`agent 必須為 "${expectedAgent}"`);
  }
  if (typeof payload.execution_mode !== 'string' || !ALLOWED_EXECUTION_MODES.includes(payload.execution_mode.trim())) {
    errors.push(`execution_mode 無效（僅允許 ${ALLOWED_EXECUTION_MODES.join(' / ')}）`);
  }
  if (!isNonEmptyString(payload.trigger, 120)) {
    errors.push('trigger 必須為非空字串');
  }
  if (!isValidIso(payload.observed_at)) {
    errors.push('observed_at 必須為有效 ISO-8601 時間');
  }
  if (payload.observed_at_taipei !== undefined && payload.observed_at_taipei !== null) {
    if (!isValidIso(payload.observed_at_taipei)) {
      errors.push('observed_at_taipei 格式無效');
    } else if (isValidIso(payload.observed_at)) {
      const obsDiff = Math.abs(Date.parse(payload.observed_at_taipei) - Date.parse(payload.observed_at));
      if (obsDiff > 1_000) {
        errors.push('observed_at_taipei 與 observed_at 時間不一致');
      }
    }
  }
  if (payload.submitted_at !== undefined && payload.submitted_at !== null && !isValidIso(payload.submitted_at)) {
    errors.push('submitted_at 必須為有效 ISO-8601 時間');
  }
  if (!isNonEmptyString(payload.scope, 240)) {
    errors.push('scope 必須為非空字串');
  }
  if (typeof payload.verdict !== 'string' || !ALLOWED_VERDICTS.includes(payload.verdict.trim())) {
    errors.push(`verdict 無效（僅允許 ${ALLOWED_VERDICTS.join(' / ')}）`);
  }
  if (!isNonEmptyString(payload.verdict_scope, 140)) {
    errors.push('verdict_scope 必須為非空字串');
  }
  if (typeof payload.status !== 'string' || !ALLOWED_REPORT_STATUSES.includes(payload.status.trim())) {
    errors.push(`status 無效（僅允許 ${ALLOWED_REPORT_STATUSES.join(' / ')}）`);
  }
  if (!isNonEmptyString(payload.reviewer, 64)) {
    errors.push('reviewer 必須為非空字串');
  }
  if (typeof payload.review_status !== 'string' || !ALLOWED_REVIEW_STATUSES.includes(payload.review_status.trim())) {
    errors.push(`review_status 無效（僅允許 ${ALLOWED_REVIEW_STATUSES.join(' / ')}）`);
  }

  // Validate monitoring_results array & every entry strictly
  const sanitizedResults = [];
  if (!Array.isArray(payload.monitoring_results) || payload.monitoring_results.length === 0) {
    errors.push('monitoring_results 必須為非空陣列');
  } else if (payload.monitoring_results.length > 30) {
    errors.push('monitoring_results 超過上限（最多 30 筆）');
  } else {
    payload.monitoring_results.forEach((entry, idx) => {
      if (!isPlainObject(entry)) {
        errors.push(`monitoring_results[${idx}] 必須為物件`);
        return;
      }
      if (!isNonEmptyString(entry.item, 160)) {
        errors.push(`monitoring_results[${idx}].item 必須為非空字串`);
      }
      if (typeof entry.verdict !== 'string' || !ALLOWED_VERDICTS.includes(entry.verdict.trim())) {
        errors.push(`monitoring_results[${idx}].verdict 無效`);
      }
      if (!isNonEmptyString(entry.details, 600)) {
        errors.push(`monitoring_results[${idx}].details 必須為非空字串`);
      }

      const cleanEvidence = [];
      if (entry.evidence !== undefined) {
        if (!Array.isArray(entry.evidence)) {
          errors.push(`monitoring_results[${idx}].evidence 必須為陣列`);
        } else {
          for (const url of entry.evidence.slice(0, 10)) {
            if (typeof url !== 'string' || !isAllowedPublicUrl(url)) {
              errors.push(`monitoring_results[${idx}].evidence 含非白名單或無效連結`);
            } else {
              cleanEvidence.push(url.trim());
            }
          }
        }
      }

      if (entry.task_state !== undefined && entry.task_state !== null && !isNonEmptyString(entry.task_state, 80)) {
        errors.push(`monitoring_results[${idx}].task_state 型別無效`);
      }

      sanitizedResults.push({
        item: cleanText(entry.item, 140),
        verdict: typeof entry.verdict === 'string' ? entry.verdict.trim() : 'NOT RUN',
        details: cleanText(entry.details, 260),
        evidence: cleanEvidence,
        taskState: typeof entry.task_state === 'string' ? cleanText(entry.task_state, 80) : null
      });
    });
  }

  // Validate anomalies & blockers arrays (strict string arrays)
  const sanitizedAnomalies = [];
  if (!Array.isArray(payload.anomalies)) {
    errors.push('anomalies 必須為陣列');
  } else {
    for (let i = 0; i < Math.min(payload.anomalies.length, 20); i++) {
      if (typeof payload.anomalies[i] !== 'string' || !payload.anomalies[i].trim()) {
        errors.push(`anomalies[${i}] 必須為非空字串`);
      } else {
        sanitizedAnomalies.push(cleanText(payload.anomalies[i], 240));
      }
    }
  }

  const sanitizedBlockers = [];
  if (!Array.isArray(payload.blockers)) {
    errors.push('blockers 必須為陣列');
  } else {
    for (let i = 0; i < Math.min(payload.blockers.length, 20); i++) {
      if (typeof payload.blockers[i] !== 'string' || !payload.blockers[i].trim()) {
        errors.push(`blockers[${i}] 必須為非空字串`);
      } else {
        sanitizedBlockers.push(cleanText(payload.blockers[i], 240));
      }
    }
  }

  // Validate guardrails object if present (strict booleans, never allow code_modified/task_dispatched/paid surprises silently)
  if (payload.guardrails !== undefined) {
    if (!isPlainObject(payload.guardrails)) {
      errors.push('guardrails 必須為物件');
    } else {
      for (const boolKey of [
        'code_modified',
        'task_dispatched',
        'schedule_created',
        'additional_paid_resources',
        'other_projects_accessed'
      ]) {
        if (payload.guardrails[boolKey] !== undefined && typeof payload.guardrails[boolKey] !== 'boolean') {
          errors.push(`guardrails.${boolKey} 必須為布林值`);
        }
      }
      if (
        payload.guardrails.github_write_scope !== undefined &&
        !isNonEmptyString(payload.guardrails.github_write_scope, 160)
      ) {
        errors.push('guardrails.github_write_scope 必須為非空字串');
      }
    }
  }

  // Strict Chronological Order Validation
  const issueCreatedMs = isValidIso(issue?.created_at) ? Date.parse(issue.created_at) : NaN;
  const commentCreatedMs = isValidIso(comment?.created_at) ? Date.parse(comment.created_at) : NaN;
  const observedMs = isValidIso(payload.observed_at) ? Date.parse(payload.observed_at) : NaN;
  const submittedMs = isValidIso(payload.submitted_at) ? Date.parse(payload.submitted_at) : NaN;

  if (!Number.isFinite(commentCreatedMs)) {
    errors.push('GitHub comment.created_at 缺失或無效');
  }
  if (options.expectedCommentId === null && !Number.isFinite(issueCreatedMs)) {
    errors.push('GitHub issue.created_at 缺失或無效');
  }
  if (Number.isFinite(issueCreatedMs) && Number.isFinite(commentCreatedMs) && commentCreatedMs < issueCreatedMs - 60_000) {
    errors.push('時間順序錯誤：GitHub 留言時間早於 Issue 建立時間');
  }
  if (Number.isFinite(issueCreatedMs) && Number.isFinite(observedMs) && observedMs < issueCreatedMs - 60_000) {
    errors.push('時間順序錯誤：observed_at 早於 Issue #8 建立時間');
  }
  if (Number.isFinite(observedMs) && Number.isFinite(commentCreatedMs) && observedMs > commentCreatedMs + 60_000) {
    errors.push('時間順序錯誤：observed_at 晚於 GitHub 留言寫入時間');
  }
  if (Number.isFinite(observedMs) && Number.isFinite(submittedMs) && submittedMs < observedMs - 5_000) {
    errors.push('時間順序錯誤：submitted_at 早於 observed_at');
  }
  if (Number.isFinite(submittedMs) && Number.isFinite(commentCreatedMs) && submittedMs > commentCreatedMs + 60_000) {
    errors.push('時間順序錯誤：submitted_at 晚於 GitHub 留言寫入時間');
  }
  if (Number.isFinite(observedMs) && observedMs > nowMs + 60_000) {
    errors.push('時間順序錯誤：observed_at 為未來時間');
  }
  if (Number.isFinite(commentCreatedMs) && commentCreatedMs > nowMs + 60_000) {
    errors.push('時間順序錯誤：GitHub 寫入時間為未來時間');
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    clean: {
      schema: DOT_MONITOR_SCHEMA,
      taskId: payload.task_id.trim(),
      phase: payload.phase,
      agent: DOT_MONITOR_AGENT,
      rawExecutionMode: payload.execution_mode.trim(),
      trigger: cleanText(payload.trigger, 120),
      observedAt: payload.observed_at.trim(),
      submittedAt: payload.submitted_at ? payload.submitted_at.trim() : null,
      githubWrittenAt: comment.created_at.trim(),
      scope: cleanText(payload.scope, 200),
      verdict: payload.verdict.trim(),
      verdictScope: cleanText(payload.verdict_scope, 140),
      status: payload.status.trim(),
      reviewer: cleanText(payload.reviewer, 64),
      reviewStatus: payload.review_status.trim(),
      results: sanitizedResults,
      anomalies: sanitizedAnomalies,
      blockers: sanitizedBlockers
    }
  };
}

/**
 * Determine honest freshness state from `observed_at` relative to `nowMs` and online/offline mode.
 */
export function computeDotMonitorFreshness(observedAtIso, nowMs = Date.now(), options = {}) {
  const freshMaxMs = options.freshMaxMs ?? DOT_FRESH_MAX_MS;
  const staleAfterMs = options.staleAfterMs ?? DOT_STALE_AFTER_MS;
  const isOfflineSnapshot = options.liveConnected === false;

  if (!isValidIso(observedAtIso)) {
    return {
      freshnessState: 'missing',
      ageMinutes: null,
      isStale: false,
      isOfflineSnapshot,
      freshnessLabel: isOfflineSnapshot ? '缺查核時間（離線靜態快照）' : '缺查核時間'
    };
  }

  const obsMs = Date.parse(observedAtIso);
  const ageMs = Math.max(0, nowMs - obsMs);
  const ageMinutes = Math.floor(ageMs / 60_000);
  const offlineSuffix = isOfflineSnapshot ? ' · 離線／靜態快照' : '';

  if (ageMs >= staleAfterMs) {
    const hrs = Math.floor(ageMinutes / 60);
    return {
      freshnessState: 'stale',
      ageMinutes,
      isStale: true,
      isOfflineSnapshot,
      freshnessLabel: `已過期（查核距今 ${hrs} 小時，非即時）${offlineSuffix}`
    };
  }
  if (ageMs >= freshMaxMs) {
    const hrs = Math.floor(ageMinutes / 60);
    const remMin = ageMinutes % 60;
    return {
      freshnessState: 'aging',
      ageMinutes,
      isStale: false,
      isOfflineSnapshot,
      freshnessLabel: `非即時單次查核（距今 ${hrs} 時 ${remMin} 分）${offlineSuffix}`
    };
  }
  return {
    freshnessState: 'fresh',
    ageMinutes,
    isStale: false,
    isOfflineSnapshot,
    freshnessLabel: `單次查核較新（距今 ${ageMinutes} 分鐘，非即時心跳）${offlineSuffix}`
  };
}

/**
 * Validate source issue & comment identity against the strict V0.3.3 allowlist.
 */
function checkAuthorizedSource(issue, comment, options = {}) {
  const expectedIssueNumber = options.expectedIssueNumber ?? DOT_MONITOR_ISSUE_NUMBER;
  const expectedCommentId =
    options.expectedCommentId !== undefined ? options.expectedCommentId : DOT_MONITOR_COMMENT_ID;

  if (!issue || issue.number !== expectedIssueNumber) {
    return { ok: false, reason: `來源 Issue 不符（僅允許 Issue #${expectedIssueNumber}）` };
  }
  if (issue.html_url) {
    const expectedIssueUrl = `https://github.com/${DOT_MONITOR_REPO}/issues/${expectedIssueNumber}`;
    if (!isAllowedPublicUrl(issue.html_url) || issue.html_url.trim() !== expectedIssueUrl) {
      return { ok: false, reason: '來源 Issue URL 不在允許公開倉庫路徑內' };
    }
  } else if (expectedCommentId === null) {
    return { ok: false, reason: `來源 Issue #${expectedIssueNumber} 缺少 html_url` };
  }
  if (expectedCommentId !== null) {
    const cid = Number(comment?.id);
    if (!Number.isFinite(cid) || cid !== expectedCommentId) {
      return { ok: false, reason: `來源 Comment ID 不符（僅允許 Comment ${expectedCommentId}）` };
    }
  } else {
    const cid = Number(comment?.id);
    if (!Number.isSafeInteger(cid) || cid <= 0) {
      return { ok: false, reason: `來源 Comment ID 缺失或無效（Issue #${expectedIssueNumber}）` };
    }
  }
  if (comment?.html_url) {
    const expectedPrefix = `https://github.com/${DOT_MONITOR_REPO}/issues/${expectedIssueNumber}#issuecomment-`;
    if (!isAllowedPublicUrl(comment.html_url) || !comment.html_url.trim().startsWith(expectedPrefix)) {
      return { ok: false, reason: `來源 Comment URL 不符允許的 Issue #${expectedIssueNumber} 路徑` };
    }
    if (expectedCommentId !== null && comment.html_url.trim() !== `${expectedPrefix}${expectedCommentId}`) {
      return { ok: false, reason: `來源 Comment URL 非授權留言 ${expectedCommentId}` };
    }
    if (expectedCommentId === null) {
      const cid = Number(comment?.id);
      if (comment.html_url.trim() !== `${expectedPrefix}${cid}`) {
        return { ok: false, reason: `來源 Comment URL 與 Comment ID 不一致（Issue #${expectedIssueNumber}）` };
      }
    }
  } else if (expectedCommentId === null) {
    return { ok: false, reason: `來源 Comment 缺少 html_url（Issue #${expectedIssueNumber}）` };
  }
  if (expectedCommentId === null) {
    const assoc = typeof comment?.author_association === 'string' ? comment.author_association.trim().toUpperCase() : '';
    const login = typeof comment?.user?.login === 'string' ? comment.user.login.trim().toLowerCase() : '';
    if (login !== 'momentxd-byte' || assoc !== 'OWNER') {
      return { ok: false, reason: '來源作者必須為 repo OWNER（momentxd-byte）且具明確 author_association=OWNER' };
    }
  }
  return { ok: true, reason: null };
}

/**
 * Evaluate Dot's read-only monitor report from GitHub comments.
 * Defaults strictly to Issue #8 Comment 8209866393 (`first_valid`) for historical compatibility.
 * Supports Issue #11 live patrol channel (`selectionMode: 'latest_valid'`, `expectedCommentId: null`).
 */
export function evaluateDotMonitorReport(issue, comments = [], nowMs = Date.now(), options = {}) {
  const expectedIssueNumber = options.expectedIssueNumber ?? DOT_MONITOR_ISSUE_NUMBER;
  const expectedCommentId =
    options.expectedCommentId !== undefined ? options.expectedCommentId : DOT_MONITOR_COMMENT_ID;
  const selectionMode = options.selectionMode === 'latest_valid' ? 'latest_valid' : 'first_valid';
  const sourceKind =
    options.sourceKind ||
    (expectedIssueNumber === DOT_LIVE_MONITOR_ISSUE_NUMBER ? 'live_patrol' : 'historical_evidence');
  const sourceLabel =
    options.sourceLabel ||
    (sourceKind === 'live_patrol' ? `本次巡查資料（Issue #${expectedIssueNumber}）` : `歷史證據（Issue #${expectedIssueNumber}）`);
  const isOfflineSnapshot = options.liveConnected === false;

  const rejectedCount = {
    untrusted: 0,
    invalid: 0,
    wrongSource: 0,
    duplicate: 0
  };
  const validationErrors = [];

  if (!issue || issue.number !== expectedIssueNumber) {
    return {
      state: 'missing',
      taskId: options.expectedTaskId ?? DOT_MONITOR_TASK_ID,
      schema: DOT_MONITOR_SCHEMA,
      sourceKind,
      sourceLabel,
      historicalCommentUrl: null,
      historicalObservedAt: null,
      issueNumber: expectedIssueNumber,
      commentId: expectedCommentId,
      commentUrl: expectedCommentId
        ? `https://github.com/${DOT_MONITOR_REPO}/issues/${expectedIssueNumber}#issuecomment-${expectedCommentId}`
        : null,
      agent: DOT_MONITOR_AGENT,
      phase: null,
      executionMode: 'unreceived',
      executionLabel: `尚未取得 Issue #${expectedIssueNumber} 合法監控報告`,
      trigger: null,
      observedAt: null,
      submittedAt: null,
      githubWrittenAt: null,
      scope: null,
      verdict: null,
      verdictScope: null,
      reviewStatus: 'NOT RUN',
      continuousMonitoringStatus: 'NOT RUN',
      freshnessState: 'missing',
      freshnessLabel: isOfflineSnapshot
        ? `缺資料（離線快照未含 Issue #${expectedIssueNumber}）`
        : `缺資料（尚未讀取 Issue #${expectedIssueNumber}）`,
      isOfflineSnapshot,
      identityAttestation: 'unverified',
      identityNote: '尚無合法留言來源；共用 GitHub 帳號不得當作獨立代理身分證明',
      counts: { pass: 0, fail: 0, notRun: 0 },
      results: [],
      anomalies: [],
      blockers: [`尚未讀取 Issue #${expectedIssueNumber} 監控報告資料`],
      validationErrors: [`找不到對應 Issue #${expectedIssueNumber}`],
      rejectedCount
    };
  }

  // Chronological sort: ascending so duplicates/conflicts are detected deterministically and latest_valid picks newest
  const sortedComments = [...(Array.isArray(comments) ? comments : [])].sort((a, b) => {
    const am = Date.parse(a?.created_at || '') || 0;
    const bm = Date.parse(b?.created_at || '') || 0;
    if (am !== bm) return am - bm;
    return (Number(a?.id) || 0) - (Number(b?.id) || 0);
  });

  let accepted = null;
  let supersededValidCount = 0;
  let hasIdConflict = false;
  const seenCommentsById = new Map();
  const seenContentFingerprints = new Set();

  for (const c of sortedComments) {
    const cid = Number(c?.id);
    const hasMonitorMarker =
      typeof c?.body === 'string' && /TOWER-MONITOR-V1/i.test(c.body);

    if (Number.isFinite(cid) && seenCommentsById.has(cid)) {
      const prev = seenCommentsById.get(cid);
      const isConflict =
        String(prev?.body || '') !== String(c?.body || '') ||
        String(prev?.created_at || '') !== String(c?.created_at || '') ||
        String(prev?.html_url || '') !== String(c?.html_url || '');
      if (isConflict) {
        hasIdConflict = true;
        rejectedCount.invalid += 1;
        validationErrors.push(`偵測到相同 Comment ID ${cid} 內容衝突（拒收）`);
      } else {
        rejectedCount.duplicate += 1;
      }
      continue;
    }
    if (Number.isFinite(cid)) seenCommentsById.set(cid, c);

    const parsed = parseTowerMonitorV1Block(c?.body || '');
    if (!parsed.ok) {
      // Record parse error if targeted comment OR live channel comment attempted a TOWER-MONITOR-V1 block
      if ((expectedCommentId !== null && cid === expectedCommentId) || (expectedCommentId === null && hasMonitorMarker)) {
        rejectedCount.invalid += 1;
        validationErrors.push(parsed.error);
      }
      continue;
    }

    const srcCheck = checkAuthorizedSource(issue, c, options);
    if (!srcCheck.ok) {
      rejectedCount.wrongSource += 1;
      validationErrors.push(srcCheck.reason);
      continue;
    }

    if (!isTrustedCommentAuthor(c, options)) {
      rejectedCount.untrusted += 1;
      validationErrors.push('留言作者未通過可信檢查（需同時符合允許帳號與明確 author_association）');
      continue;
    }

    const valCheck = validateDotMonitorPayload(parsed.payload, issue, c, nowMs, options);
    if (!valCheck.valid) {
      rejectedCount.invalid += 1;
      for (const err of valCheck.errors) {
        if (!validationErrors.includes(err)) validationErrors.push(err);
      }
      continue;
    }

    if (selectionMode === 'latest_valid') {
      const fingerprint = `${valCheck.clean.taskId}::${valCheck.clean.observedAt}`;
      if (seenContentFingerprints.has(fingerprint)) {
        rejectedCount.duplicate += 1;
        validationErrors.push(`偵測到跨新 Comment ID ${cid} 重放相同 task_id／observed_at（拒收）`);
        continue;
      }
      seenContentFingerprints.add(fingerprint);
      // Always advance to newer valid compliant report — NEVER keep an older green report over a newer FAIL/stale/blocker!
      if (accepted) supersededValidCount += 1;
      accepted = { comment: c, clean: valCheck.clean, rawPayload: parsed.payload };
    } else if (!accepted) {
      accepted = { comment: c, clean: valCheck.clean, rawPayload: parsed.payload };
    } else {
      rejectedCount.duplicate += 1;
    }
  }

  if (hasIdConflict && selectionMode === 'latest_valid') {
    accepted = null;
  }

  if (selectionMode === 'latest_valid' && supersededValidCount > 0) {
    rejectedCount.duplicate += supersededValidCount;
  }

  if (!accepted) {
    const hadRejected =
      rejectedCount.untrusted > 0 || rejectedCount.invalid > 0 || rejectedCount.wrongSource > 0;
    const state = hadRejected ? 'invalid' : 'missing';
    return {
      state,
      taskId: options.expectedTaskId ?? DOT_MONITOR_TASK_ID,
      schema: DOT_MONITOR_SCHEMA,
      sourceKind,
      sourceLabel,
      historicalCommentUrl: null,
      historicalObservedAt: null,
      issueNumber: issue.number,
      commentId: expectedCommentId,
      commentUrl: expectedCommentId
        ? `https://github.com/${DOT_MONITOR_REPO}/issues/${issue.number}#issuecomment-${expectedCommentId}`
        : issue.html_url || null,
      agent: DOT_MONITOR_AGENT,
      phase: null,
      executionMode: 'unreceived',
      executionLabel: state === 'invalid' ? '報告驗證失敗（已拒收，不採信）' : '缺資料（未找到授權監控報告）',
      trigger: null,
      observedAt: null,
      submittedAt: null,
      githubWrittenAt: null,
      scope: null,
      verdict: null,
      verdictScope: null,
      reviewStatus: 'NOT RUN',
      continuousMonitoringStatus: 'NOT RUN',
      freshnessState: state,
      freshnessLabel:
        state === 'invalid'
          ? `無效報告（已拒收${isOfflineSnapshot ? ' · 離線快照' : ''}）`
          : `缺資料（未取得 ${expectedCommentId ? `Comment ${expectedCommentId}` : '目標監控留言'}${isOfflineSnapshot ? ' · 離線快照' : ''}）`,
      isOfflineSnapshot,
      identityAttestation: 'unverified',
      identityNote: '未通過可信作者或結構驗證；共用 GitHub 帳號不得當作獨立代理身分證明',
      counts: { pass: 0, fail: 0, notRun: 0 },
      results: [],
      anomalies: [],
      blockers:
        validationErrors.length > 0
          ? validationErrors.slice(0, 5)
          : [`尚未在 Issue #${issue.number} 找到授權留言 ${expectedCommentId || ''}`.trim()],
      validationErrors: validationErrors.slice(0, 8),
      rejectedCount
    };
  }

  const { comment, clean, rawPayload } = accepted;

  // Distinguish manual single check vs self-claimed schedule vs independently attested schedule
  let executionMode = 'manual_github';
  let executionLabel = '人工單次查核（非自動排程、非 24 小時在線）';
  if (clean.rawExecutionMode === 'scheduled_unattended') {
    const sched = verifyScheduleExecutionEvidence(
      { result: { execution_mode: 'scheduled_unattended', schedule_evidence: rawPayload.schedule_evidence } },
      comment,
      options
    );
    executionMode = sched.receptionMode;
    executionLabel =
      executionMode === 'auto_scheduled'
        ? '獨立核驗排程單次查核（持續監控仍為 NOT RUN）'
        : '自稱排程查核（缺獨立平台核驗，不得宣稱無人值守或 24 小時在線）';
  }

  const freshness = computeDotMonitorFreshness(clean.observedAt, nowMs, options);
  const idCheck = evaluateDotIdentityAttestation(comment);

  const counts = { pass: 0, fail: 0, notRun: 0 };
  for (const r of clean.results) {
    if (r.verdict === 'PASS') counts.pass += 1;
    else if (r.verdict === 'FAIL') counts.fail += 1;
    else counts.notRun += 1;
  }

  const finalCommentId = Number.isFinite(Number(comment.id)) ? Number(comment.id) : expectedCommentId;
  const commentUrl =
    comment.html_url && isAllowedPublicUrl(comment.html_url)
      ? comment.html_url.trim()
      : finalCommentId
        ? `https://github.com/${DOT_MONITOR_REPO}/issues/${issue.number}#issuecomment-${finalCommentId}`
        : null;

  return {
    state: freshness.isStale ? 'stale' : 'valid',
    taskId: clean.taskId,
    schema: clean.schema,
    sourceKind,
    sourceLabel,
    historicalCommentUrl: null,
    historicalObservedAt: null,
    issueNumber: issue.number,
    commentId: finalCommentId,
    commentUrl,
    agent: clean.agent,
    phase: clean.phase,
    executionMode,
    executionLabel,
    trigger: clean.trigger,
    observedAt: clean.observedAt,
    submittedAt: clean.submittedAt,
    githubWrittenAt: clean.githubWrittenAt,
    scope: clean.scope,
    verdict: clean.verdict,
    verdictScope: clean.verdictScope,
    reviewStatus: clean.reviewStatus,
    // STRICT: Only ingests a single read-only report; continuous monitoring is ALWAYS NOT RUN
    continuousMonitoringStatus: 'NOT RUN',
    freshnessState: freshness.freshnessState,
    freshnessLabel: freshness.freshnessLabel,
    isOfflineSnapshot: freshness.isOfflineSnapshot,
    identityAttestation: idCheck.attestation,
    identityNote: idCheck.note,
    counts,
    results: clean.results,
    anomalies: clean.anomalies,
    blockers: clean.blockers,
    validationErrors: [],
    rejectedCount
  };
}

/**
 * Select the authoritative 6F Dot monitor report from the fixed #11 live patrol channel
 * and the untouched #8 historical evidence channel (ZERO extra API calls).
 *
 * Rules:
 * - If Issue #11 contains any valid `tower-monitor/v1` comment, use the LATEST compliant one
 *   (even if stale/FAIL/blocked — NEVER roll back to an older green report!).
 * - If Issue #11 contains rejected/invalid `tower-monitor/v1` attempts and NO valid one,
 *   return the #11 `invalid` state (do NOT mask rejection with old #8 green evidence!).
 * - Only when Issue #11 has zero `tower-monitor/v1` reports (missing / offline / not yet posted),
 *   fall back to Issue #8 explicitly marked as `historical_evidence`.
 */
export function selectDotMonitorReport({
  issue8 = null,
  comments8 = [],
  issue11 = null,
  comments11 = [],
  nowMs = Date.now(),
  options = {}
} = {}) {
  const historicalReport = evaluateDotMonitorReport(issue8, comments8, nowMs, {
    ...options,
    expectedIssueNumber: DOT_MONITOR_ISSUE_NUMBER,
    expectedCommentId: DOT_MONITOR_COMMENT_ID,
    expectedTaskId: DOT_MONITOR_TASK_ID,
    selectionMode: 'first_valid',
    sourceKind: 'historical_evidence',
    sourceLabel: `歷史證據（Issue #${DOT_MONITOR_ISSUE_NUMBER}）`
  });

  if (!issue11) {
    return historicalReport;
  }

  const liveReport = evaluateDotMonitorReport(issue11, comments11, nowMs, {
    ...options,
    expectedIssueNumber: DOT_LIVE_MONITOR_ISSUE_NUMBER,
    expectedCommentId: DOT_LIVE_MONITOR_COMMENT_ID,
    expectedTaskId: null,
    selectionMode: 'latest_valid',
    sourceKind: 'live_patrol',
    sourceLabel: `本次巡查資料（Issue #${DOT_LIVE_MONITOR_ISSUE_NUMBER}）`,
    liveConnected: options.liveConnected11 !== undefined ? options.liveConnected11 : options.liveConnected
  });

  if (liveReport.state !== 'missing') {
    return {
      ...liveReport,
      sourceKind: 'live_patrol',
      sourceLabel: `本次巡查資料（Issue #${DOT_LIVE_MONITOR_ISSUE_NUMBER}）`,
      historicalCommentUrl: historicalReport.commentUrl || null,
      historicalObservedAt: historicalReport.observedAt || null
    };
  }

  return historicalReport;
}
