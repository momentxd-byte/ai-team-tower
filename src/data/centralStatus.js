import { scanForSensitiveLeaks } from './sanitizer.js';
import { isAllowedPublicUrl } from './whitelist.js';

export const CENTRAL_STATUS_SCHEMA = 'tower-central-status/v1';
export const CENTRAL_STATUS_REPO = 'momentxd-byte/ai-team-tower';
export const DEFAULT_CENTRAL_STATUS_CANDIDATE_PATH = './data/central-status-candidate.json';
export const DEFAULT_CENTRAL_STATUS_CANDIDATE_URL =
  'https://momentxd-byte.github.io/ai-team-tower/data/central-status-candidate.json';
export const DEFAULT_CENTRAL_RAW_CANDIDATE_URL =
  'https://raw.githubusercontent.com/momentxd-byte/ai-team-tower/dev/tower-central-sync/data/central-status-candidate.json';
export const CENTRAL_STATUS_MAX_BYTES = 131_072; // 128 KiB hard ceiling
export const CENTRAL_STATUS_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
export const CENTRAL_STATUS_TIMEOUT_MS = 8_000;
export const CENTRAL_STATUS_FUTURE_SKEW_MS = 60_000; // 60s clock skew tolerance

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const CENTRAL_EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const CENTRAL_PRIVATE_URL_RE = /https?:\/\/(?:drive|docs|sheets|slides)\.google\.com\/|file:\/\/|\/home\/|\/Users\//i;
const VALID_FRESHNESS = new Set(['fresh', 'stale', 'historical', 'unknown']);
const VALID_STAGE_STATUS = new Set(['PASS', 'FAIL', 'NOT RUN', 'UNKNOWN', 'PENDING', 'IN_PROGRESS']);
const VALID_DATA_ORIGINS = new Set(['live_github_projection', 'snapshot_projection', 'synthetic_fixture']);
const VALID_OVERALL_HEALTH = new Set(['healthy', 'degraded', 'stale', 'unknown', 'alert']);

function canonicalizeValue(val) {
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  if (val !== null && typeof val === 'object') {
    const sorted = {};
    for (const key of Object.keys(val).sort()) {
      sorted[key] = canonicalizeValue(val[key]);
    }
    return sorted;
  }
  return val;
}

/**
 * Deterministic, synchronous, zero-dependency payload fingerprint (canonical JSON + dual FNV-1a 32-bit).
 * Used ONLY for local idempotent re-read vs conflict detection (NOT a cryptographic signature).
 */
export function computeCentralPayloadFingerprint(payload) {
  const canonical = JSON.stringify(canonicalizeValue(payload));
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `fp-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function detectCentralLeaks(payload) {
  const leaks = [...scanForSensitiveLeaks(payload)];
  const serialized = JSON.stringify(payload);
  if (CENTRAL_EMAIL_RE.test(serialized)) leaks.push('email_address');
  if (CENTRAL_PRIVATE_URL_RE.test(serialized)) leaks.push('private_url_or_local_path');
  return [...new Set(leaks)];
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Detect duplicate keys anywhere inside raw JSON text before accepting a payload.
 */
export function hasDuplicateJsonKeys(rawText) {
  if (typeof rawText !== 'string') return false;
  let i = 0;
  const n = rawText.length;

  function skipWs() {
    while (i < n && /\s/.test(rawText[i])) i += 1;
  }

  function readString() {
    if (rawText[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < n) {
      const ch = rawText[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(rawText.slice(start, i));
      }
      i += 1;
    }
    throw new SyntaxError('Unterminated JSON string');
  }

  function scanValue() {
    skipWs();
    if (i >= n) return false;
    const ch = rawText[i];
    if (ch === '{') {
      i += 1;
      skipWs();
      const seen = new Set();
      if (rawText[i] === '}') {
        i += 1;
        return false;
      }
      while (i < n) {
        skipWs();
        const key = readString();
        if (key === null) throw new SyntaxError('Expected object key');
        if (seen.has(key)) return true;
        seen.add(key);
        skipWs();
        if (rawText[i] !== ':') throw new SyntaxError('Expected colon');
        i += 1;
        if (scanValue()) return true;
        skipWs();
        if (rawText[i] === ',') {
          i += 1;
          continue;
        }
        if (rawText[i] === '}') {
          i += 1;
          return false;
        }
        throw new SyntaxError('Expected comma or closing brace');
      }
      return false;
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (rawText[i] === ']') {
        i += 1;
        return false;
      }
      while (i < n) {
        if (scanValue()) return true;
        skipWs();
        if (rawText[i] === ',') {
          i += 1;
          continue;
        }
        if (rawText[i] === ']') {
          i += 1;
          return false;
        }
        throw new SyntaxError('Expected comma or closing bracket');
      }
      return false;
    }
    if (ch === '"') {
      readString();
      return false;
    }
    while (i < n && !/[\s,\]}]/.test(rawText[i])) i += 1;
    return false;
  }

  try {
    return scanValue();
  } catch {
    return false;
  }
}

function classifyAgeFreshness(observedAtIso, nowMs, maxAgeMs = CENTRAL_STATUS_MAX_AGE_MS, explicitHistorical = false) {
  if (explicitHistorical) return 'historical';
  const obsMs = parseIsoMs(observedAtIso);
  if (obsMs === null) return 'unknown';
  if (nowMs - obsMs > maxAgeMs) return 'stale';
  return 'fresh';
}

function computeOverallHealth({ members, tasks, partialSync, observedAtMs, nowMs, maxAgeMs, alertCount = 0 }) {
  if (alertCount > 0) return 'alert';
  if (observedAtMs === null) return 'unknown';
  if (nowMs - observedAtMs > maxAgeMs) return 'stale';
  if (partialSync) return 'degraded';

  const hasUnknownOrStaleMember = members.some(
    (m) => m.freshness === 'unknown' || m.freshness === 'stale' || m.freshness === 'historical' || m.status === 'no_data'
  );
  const hasUnknownOrStaleTask = tasks.some(
    (t) => t.freshness === 'unknown' || t.freshness === 'stale' || t.freshness === 'historical'
  );
  if (hasUnknownOrStaleMember || hasUnknownOrStaleTask) return 'degraded';

  return 'healthy';
}

/**
 * Project an existing sanitized AI Team Tower snapshot into a single public central status payload.
 * Never invents missing timestamps, never promotes fetch_time to observed_at, and never guesses quota.
 */
export function projectCentralStatusSnapshot(
  snapshot,
  {
    nowMs = Date.now(),
    observedAt = null,
    generatedAt = new Date(nowMs).toISOString(),
    sourceUrl = `https://github.com/${CENTRAL_STATUS_REPO}/issues/11`,
    mainSha = null,
    candidateSha = null,
    partialSync = false,
    staleIssueNumbers = [],
    maxAgeMs = CENTRAL_STATUS_MAX_AGE_MS,
    dataOrigin = 'snapshot_projection',
    payloadId = null
  } = {}
) {
  const safeFloors = Array.isArray(snapshot?.floors) ? snapshot.floors : [];
  const safeTasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const validSourceUrl = isAllowedPublicUrl(sourceUrl) ? sourceUrl : null;
  const resolvedMainSha = typeof mainSha === 'string' && SHA40_RE.test(mainSha) ? mainSha.toLowerCase() : null;
  const resolvedCandidateSha =
    typeof candidateSha === 'string' && SHA40_RE.test(candidateSha) ? candidateSha.toLowerCase() : null;

  const members = safeFloors.map((floor) => {
    const floorObserved =
      floor?.dotMonitor?.observedAt ||
      floor?.githubLastActivityAt ||
      floor?.selfReportedWorkAt ||
      floor?.lastActivityAt ||
      null;
    const floorSourceUrl = isAllowedPublicUrl(floor?.dataSource?.url)
      ? floor.dataSource.url
      : isAllowedPublicUrl(floor?.dotMonitor?.sourceUrl)
        ? floor.dotMonitor.sourceUrl
        : null;
    const floorSourceId =
      floor?.dotMonitor?.commentId != null
        ? `comment:${floor.dotMonitor.commentId}`
        : typeof floor?.dataSource?.label === 'string'
          ? floor.dataSource.label.slice(0, 64)
          : null;
    const isHistorical =
      floor?.dotMonitor?.sourceKind === 'historical_issue8' ||
      floor?.dataMode === 'historical';
    const freshness =
      floor?.status === 'no_data'
        ? 'unknown'
        : floor?.dotMonitor?.state === 'stale'
          ? 'stale'
          : classifyAgeFreshness(floorObserved, nowMs, maxAgeMs, isHistorical);

    return {
      member_id: String(floor?.id || `floor-${floor?.floor}`),
      floor: Number(floor?.floor) || 0,
      name: String(floor?.name || '未知'),
      status: String(floor?.status || 'no_data'),
      freshness,
      observed_at: parseIsoMs(floorObserved) !== null ? floorObserved : null,
      source_url: floorSourceUrl,
      source_id: floorSourceId,
      quota_status: 'UNKNOWN'
    };
  });

  const tasks = safeTasks.map((task) => {
    const taskObserved = task?.latestDeliveredAt || task?.ackedAt || task?.sourceUpdatedAt || task?.updatedAt || null;
    const taskSha = typeof task?.sha === 'string' && SHA40_RE.test(task.sha) ? task.sha.toLowerCase() : null;
    const taskSourceUrl = isAllowedPublicUrl(task?.source?.url) ? task.source.url : null;
    const taskSourceId = task?.source?.issueNumber != null ? `issue:${task.source.issueNumber}` : String(task?.id || 'unknown');
    const isHistorical = Boolean(task?.supersededBy || task?.compatibilityNote || task?.state === 'completed');
    const freshness = task?.isStale
      ? 'stale'
      : classifyAgeFreshness(taskObserved, nowMs, maxAgeMs, isHistorical);

    const ackStatus =
      task?.ack === 'ACKED'
        ? 'PASS'
        : task?.ack === 'PENDING_ACK'
          ? 'PENDING'
          : task?.ack === 'EXPIRED'
            ? 'FAIL'
            : 'UNKNOWN';
    const startStatus =
      task?.state === 'working' || task?.state === 'completed' || task?.state === 'awaiting_review'
        ? 'PASS'
        : task?.ack === 'ACKED'
          ? 'NOT RUN'
          : 'UNKNOWN';
    const doneStatus =
      task?.businessVerdict === 'PASS'
        ? 'PASS'
        : task?.businessVerdict === 'FAIL'
          ? 'FAIL'
          : task?.businessVerdict === 'NOT RUN'
            ? 'NOT RUN'
            : task?.state === 'awaiting_review'
              ? 'PENDING'
              : 'UNKNOWN';
    const reviewStatus =
      task?.independentReviewStatus === 'PASS'
        ? 'PASS'
        : task?.independentReviewStatus === 'FAIL'
          ? 'FAIL'
          : task?.independentReviewStatus === 'NOT RUN'
            ? 'NOT RUN'
            : task?.state === 'awaiting_review'
              ? 'PENDING'
              : 'UNKNOWN';

    return {
      task_id: String(task?.id || 'unknown'),
      title: String(task?.title || '').slice(0, 120),
      owner_floor: Number.isInteger(task?.ownerFloor) ? task.ownerFloor : null,
      source_url: taskSourceUrl,
      source_id: taskSourceId,
      observed_at: parseIsoMs(taskObserved) !== null ? taskObserved : null,
      ack_status: ackStatus,
      start_status: startStatus,
      done_status: doneStatus,
      review_status: reviewStatus,
      full_sha: taskSha,
      freshness,
      is_historical: isHistorical,
      is_stale: Boolean(task?.isStale || freshness === 'stale')
    };
  });

  // Never substitute fetch/generated time when observedAt is absent.
  const explicitObsMs = parseIsoMs(observedAt);
  const resolvedObservedAt = explicitObsMs !== null ? observedAt : null;
  const resolvedPartial = Boolean(partialSync || snapshot?.connection?.partialSync);
  const resolvedStaleIssues = [
    ...new Set([
      ...(Array.isArray(staleIssueNumbers) ? staleIssueNumbers : []),
      ...(Array.isArray(snapshot?.connection?.staleIssueNumbers) ? snapshot.connection.staleIssueNumbers : [])
    ])
  ].filter((n) => Number.isInteger(n) && n > 0);
  const alertCount = safeFloors.filter((f) => f?.status === 'blocked' || f?.status === 'error').length;
  const overallHealth = computeOverallHealth({
    members,
    tasks,
    partialSync: resolvedPartial || resolvedStaleIssues.length > 0,
    observedAtMs: explicitObsMs,
    nowMs,
    maxAgeMs,
    alertCount
  });

  const f6 = safeFloors.find((f) => f?.floor === 6);
  const rawMon = f6?.dotMonitor && typeof f6.dotMonitor === 'object' ? f6.dotMonitor : null;
  const monitor = rawMon
    ? {
        schema: typeof rawMon.schema === 'string' ? rawMon.schema : 'tower-monitor/v1',
        source_kind:
          rawMon.sourceKind === 'live_patrol' || rawMon.issueNumber === 11
            ? 'live_patrol'
            : rawMon.sourceKind === 'historical_issue8' || rawMon.issueNumber === 8
              ? 'historical_issue8'
              : 'unknown',
        issue_number: Number.isInteger(rawMon.issueNumber) ? rawMon.issueNumber : null,
        comment_id: Number.isInteger(rawMon.commentId) ? rawMon.commentId : null,
        comment_url: isAllowedPublicUrl(rawMon.commentUrl || rawMon.sourceUrl)
          ? rawMon.commentUrl || rawMon.sourceUrl
          : null,
        task_id: typeof rawMon.taskId === 'string' ? rawMon.taskId : null,
        phase: Number.isInteger(rawMon.phase) ? rawMon.phase : null,
        agent: typeof rawMon.agent === 'string' ? rawMon.agent : null,
        execution_mode:
          rawMon.executionMode === 'scheduled_unattended'
            ? 'auto_claimed_unverified'
            : typeof rawMon.executionMode === 'string'
              ? rawMon.executionMode
              : 'unknown',
        trigger: typeof rawMon.trigger === 'string' ? rawMon.trigger.slice(0, 180) : null,
        observed_at: parseIsoMs(rawMon.observedAt) !== null ? rawMon.observedAt : null,
        submitted_at: parseIsoMs(rawMon.submittedAt) !== null ? rawMon.submittedAt : null,
        github_written_at: parseIsoMs(rawMon.githubWrittenAt) !== null ? rawMon.githubWrittenAt : null,
        scope: typeof rawMon.scope === 'string' ? rawMon.scope.slice(0, 200) : null,
        verdict: typeof rawMon.verdict === 'string' ? rawMon.verdict : 'UNKNOWN',
        verdict_scope: typeof rawMon.verdictScope === 'string' ? rawMon.verdictScope.slice(0, 160) : null,
        review_status: typeof rawMon.reviewStatus === 'string' ? rawMon.reviewStatus : 'NOT RUN',
        continuous_monitoring_status: 'NOT RUN',
        identity_attestation: 'shared_account_unverified_agent',
        anomalies: Array.isArray(rawMon.anomalies)
          ? rawMon.anomalies.map((a) => String(a).slice(0, 240)).slice(0, 10)
          : [],
        blockers: Array.isArray(rawMon.blockers)
          ? rawMon.blockers.map((b) => String(b).slice(0, 240)).slice(0, 10)
          : [],
        results: Array.isArray(rawMon.results)
          ? rawMon.results.slice(0, 12).map((r) => ({
              item: String(r?.item || '').slice(0, 160),
              verdict: typeof r?.verdict === 'string' ? r.verdict : 'UNKNOWN',
              details: typeof r?.details === 'string' ? r.details.slice(0, 320) : null,
              evidence: Array.isArray(r?.evidence)
                ? r.evidence.filter((u) => isAllowedPublicUrl(u)).slice(0, 6)
                : []
            }))
          : []
      }
    : null;

  const payload = {
    schema: CENTRAL_STATUS_SCHEMA,
    repo: CENTRAL_STATUS_REPO,
    payload_id: payloadId || (resolvedObservedAt ? `cs-${explicitObsMs}` : null),
    data_origin: VALID_DATA_ORIGINS.has(dataOrigin) ? dataOrigin : 'snapshot_projection',
    observed_at: resolvedObservedAt,
    generated_at: parseIsoMs(generatedAt) !== null ? generatedAt : new Date(nowMs).toISOString(),
    freshness_ttl_seconds: Math.round(maxAgeMs / 1000),
    main_sha: resolvedMainSha,
    candidate_sha: resolvedCandidateSha,
    source_url: validSourceUrl,
    partial_sync: resolvedPartial || resolvedStaleIssues.length > 0,
    stale_issue_numbers: resolvedStaleIssues,
    overall_health: overallHealth,
    invariants: {
      no_credentials: true,
      no_private_drive: true,
      no_trading_data: true,
      quota_guessed: false,
      shared_account_unverified_agent: true
    },
    monitor,
    members,
    tasks
  };

  const leaks = detectCentralLeaks(payload);
  if (leaks.length > 0) {
    throw new Error(`Sensitive data leak detected in central status projection: ${leaks.join(', ')}`);
  }

  return payload;
}

/**
 * Strictly validate a central status JSON string or object.
 * Fails closed on wrong schema, wrong repo, duplicate JSON keys, oversized payload,
 * missing/future observed_at, non-allowlisted URLs, sensitive leaks, or replay.
 */
export function validateCentralStatusPayload(
  rawTextOrObj,
  {
    nowMs = Date.now(),
    expectedRepo = CENTRAL_STATUS_REPO,
    maxBytes = CENTRAL_STATUS_MAX_BYTES,
    maxAgeMs = CENTRAL_STATUS_MAX_AGE_MS,
    seenSnapshots = null
  } = {}
) {
  let payload = rawTextOrObj;
  if (typeof rawTextOrObj === 'string') {
    const byteLen = new TextEncoder().encode(rawTextOrObj).byteLength;
    if (byteLen > maxBytes) {
      return { ok: false, code: 'PAYLOAD_TOO_LARGE', overallHealth: 'unknown', reason: `Payload 超過上限 (${byteLen} > ${maxBytes} bytes)` };
    }
    if (hasDuplicateJsonKeys(rawTextOrObj)) {
      return { ok: false, code: 'DUPLICATE_JSON_KEYS', overallHealth: 'unknown', reason: 'JSON 含重複鍵，已拒收' };
    }
    try {
      payload = JSON.parse(rawTextOrObj);
    } catch {
      return { ok: false, code: 'INVALID_JSON', overallHealth: 'unknown', reason: 'JSON 格式無效，已拒收' };
    }
  } else if (isPlainObject(rawTextOrObj)) {
    const serialized = JSON.stringify(rawTextOrObj);
    const byteLen = new TextEncoder().encode(serialized).byteLength;
    if (byteLen > maxBytes) {
      return { ok: false, code: 'PAYLOAD_TOO_LARGE', overallHealth: 'unknown', reason: `Payload 超過上限 (${byteLen} > ${maxBytes} bytes)` };
    }
  } else {
    return { ok: false, code: 'INVALID_PAYLOAD', overallHealth: 'unknown', reason: 'Payload 非有效物件' };
  }

  if (!isPlainObject(payload)) {
    return { ok: false, code: 'INVALID_PAYLOAD', overallHealth: 'unknown', reason: 'Payload 必須為物件' };
  }
  if (payload.schema !== CENTRAL_STATUS_SCHEMA) {
    return { ok: false, code: 'WRONG_SCHEMA', overallHealth: 'unknown', reason: `schema 不符：預期 ${CENTRAL_STATUS_SCHEMA}` };
  }
  if (payload.repo !== expectedRepo) {
    return { ok: false, code: 'WRONG_REPO', overallHealth: 'unknown', reason: `repo 不符：預期 ${expectedRepo}` };
  }
  if (!VALID_DATA_ORIGINS.has(payload.data_origin)) {
    return { ok: false, code: 'INVALID_ORIGIN', overallHealth: 'unknown', reason: 'data_origin 無效' };
  }
  if (!isAllowedPublicUrl(payload.source_url)) {
    return { ok: false, code: 'DISALLOWED_SOURCE_URL', overallHealth: 'unknown', reason: 'source_url 未通過公開白名單' };
  }

  const obsMs = parseIsoMs(payload.observed_at);
  if (obsMs === null) {
    return { ok: false, code: 'MISSING_OBSERVED_AT', overallHealth: 'unknown', reason: '缺少有效 observed_at（不可用抓取時間冒充）' };
  }
  if (obsMs > nowMs + CENTRAL_STATUS_FUTURE_SKEW_MS) {
    return { ok: false, code: 'FUTURE_OBSERVED_AT', overallHealth: 'unknown', reason: 'observed_at 晚於目前可信時間' };
  }

  const genMs = parseIsoMs(payload.generated_at);
  if (genMs === null) {
    return { ok: false, code: 'MISSING_GENERATED_AT', overallHealth: 'unknown', reason: '缺少有效 generated_at' };
  }

  if (payload.main_sha !== null && (typeof payload.main_sha !== 'string' || !SHA40_RE.test(payload.main_sha))) {
    return { ok: false, code: 'INVALID_MAIN_SHA', overallHealth: 'unknown', reason: 'main_sha 非完整 40 碼 SHA' };
  }
  if (payload.candidate_sha !== null && (typeof payload.candidate_sha !== 'string' || !SHA40_RE.test(payload.candidate_sha))) {
    return { ok: false, code: 'INVALID_CANDIDATE_SHA', overallHealth: 'unknown', reason: 'candidate_sha 非完整 40 碼 SHA' };
  }

  if (!Array.isArray(payload.members) || !Array.isArray(payload.tasks)) {
    return { ok: false, code: 'INVALID_COLLECTIONS', overallHealth: 'unknown', reason: 'members/tasks 必須為陣列' };
  }

  for (const m of payload.members) {
    if (!isPlainObject(m) || !VALID_FRESHNESS.has(m.freshness)) {
      return { ok: false, code: 'INVALID_MEMBER', overallHealth: 'unknown', reason: '成員欄位或 freshness 無效' };
    }
    if (m.source_url !== null && !isAllowedPublicUrl(m.source_url)) {
      return { ok: false, code: 'DISALLOWED_MEMBER_URL', overallHealth: 'unknown', reason: '成員 source_url 未通過公開白名單' };
    }
    if (m.observed_at !== null && parseIsoMs(m.observed_at) === null) {
      return { ok: false, code: 'INVALID_MEMBER_TIME', overallHealth: 'unknown', reason: '成員 observed_at 格式無效' };
    }
  }

  for (const t of payload.tasks) {
    if (!isPlainObject(t) || !VALID_FRESHNESS.has(t.freshness)) {
      return { ok: false, code: 'INVALID_TASK', overallHealth: 'unknown', reason: '任務欄位或 freshness 無效' };
    }
    if (
      !VALID_STAGE_STATUS.has(t.ack_status) ||
      !VALID_STAGE_STATUS.has(t.start_status) ||
      !VALID_STAGE_STATUS.has(t.done_status) ||
      !VALID_STAGE_STATUS.has(t.review_status)
    ) {
      return { ok: false, code: 'INVALID_TASK_STAGE', overallHealth: 'unknown', reason: '任務階段狀態枚舉無效' };
    }
    if (t.source_url !== null && !isAllowedPublicUrl(t.source_url)) {
      return { ok: false, code: 'DISALLOWED_TASK_URL', overallHealth: 'unknown', reason: '任務 source_url 未通過公開白名單' };
    }
    if (t.full_sha !== null && (typeof t.full_sha !== 'string' || !SHA40_RE.test(t.full_sha))) {
      return { ok: false, code: 'INVALID_TASK_SHA', overallHealth: 'unknown', reason: '任務 full_sha 非完整 40 碼 SHA' };
    }
    if (t.observed_at !== null && parseIsoMs(t.observed_at) === null) {
      return { ok: false, code: 'INVALID_TASK_TIME', overallHealth: 'unknown', reason: '任務 observed_at 格式無效' };
    }
  }

  if (payload.monitor !== undefined && payload.monitor !== null) {
    if (!isPlainObject(payload.monitor)) {
      return { ok: false, code: 'INVALID_MONITOR', overallHealth: 'unknown', reason: 'monitor 欄位必須為物件或 null' };
    }
    const mon = payload.monitor;
    if (mon.comment_url !== null && mon.comment_url !== undefined && !isAllowedPublicUrl(mon.comment_url)) {
      return { ok: false, code: 'DISALLOWED_MONITOR_URL', overallHealth: 'unknown', reason: 'monitor.comment_url 未通過公開白名單' };
    }
    for (const k of ['observed_at', 'submitted_at', 'github_written_at']) {
      if (mon[k] !== null && mon[k] !== undefined && parseIsoMs(mon[k]) === null) {
        return { ok: false, code: 'INVALID_MONITOR_TIME', overallHealth: 'unknown', reason: `monitor.${k} 時間格式無效` };
      }
    }
    if (mon.results !== undefined && !Array.isArray(mon.results)) {
      return { ok: false, code: 'INVALID_MONITOR_RESULTS', overallHealth: 'unknown', reason: 'monitor.results 必須為陣列' };
    }
    if (Array.isArray(mon.results)) {
      for (const r of mon.results) {
        if (Array.isArray(r?.evidence)) {
          for (const u of r.evidence) {
            if (!isAllowedPublicUrl(u)) {
              return { ok: false, code: 'DISALLOWED_MONITOR_EVIDENCE_URL', overallHealth: 'unknown', reason: 'monitor.results.evidence URL 未通過公開白名單' };
            }
          }
        }
      }
    }
  }

  const leaks = detectCentralLeaks(payload);
  if (leaks.length > 0) {
    return { ok: false, code: 'SENSITIVE_LEAK_DETECTED', overallHealth: 'unknown', reason: `偵測到敏感資訊：${leaks.join(', ')}` };
  }

  const fingerprint = computeCentralPayloadFingerprint(payload);
  let isUnchanged = false;
  let isNewPatrol = true;

  // Anti-replay & idempotency check:
  // 1) Older observed_at than latest accepted snapshot -> ALWAYS reject as REPLAY_DETECTED (even if payload_id was previously seen)
  // 2) Same payload_id + same observed_at + same fingerprint -> idempotent re-read (NOT a fault, NOT a new patrol)
  // 3) Same payload_id + different observed_at or fingerprint -> CONFLICT_REJECTED
  if (seenSnapshots && typeof seenSnapshots === 'object') {
    if (typeof seenSnapshots.lastObservedAtMs === 'number' && obsMs < seenSnapshots.lastObservedAtMs) {
      return { ok: false, code: 'REPLAY_DETECTED', overallHealth: 'stale', reason: 'observed_at 倒退，疑似舊快照重放' };
    }
    const byId = seenSnapshots.byId instanceof Map ? seenSnapshots.byId : null;
    if (byId && payload.payload_id && byId.has(payload.payload_id)) {
      const prev = byId.get(payload.payload_id);
      if (prev && prev.observedAtMs === obsMs && prev.fingerprint === fingerprint) {
        isUnchanged = true;
        isNewPatrol = false;
      } else {
        return {
          ok: false,
          code: 'CONFLICT_REJECTED',
          overallHealth: 'unknown',
          reason: '同 payload_id 但內容或 observed_at 矛盾，已拒收'
        };
      }
    } else {
      const ids = seenSnapshots.ids instanceof Set ? seenSnapshots.ids : null;
      if (ids && payload.payload_id && ids.has(payload.payload_id)) {
        return { ok: false, code: 'REPLAY_DETECTED', overallHealth: 'stale', reason: '偵測到重複 payload_id 重放' };
      }
    }
  }

  const alertCount = payload.members.filter((m) => m.status === 'blocked' || m.status === 'error').length;
  const computedHealth = computeOverallHealth({
    members: payload.members,
    tasks: payload.tasks,
    partialSync: Boolean(payload.partial_sync || (Array.isArray(payload.stale_issue_numbers) && payload.stale_issue_numbers.length > 0)),
    observedAtMs: obsMs,
    nowMs,
    maxAgeMs,
    alertCount
  });
  const isStale = nowMs - obsMs > maxAgeMs;
  const claimedHealthy = payload.overall_health === 'healthy';
  const effectiveHealth =
    computedHealth !== 'healthy'
      ? computedHealth
      : claimedHealthy && VALID_OVERALL_HEALTH.has(payload.overall_health)
        ? 'healthy'
        : 'degraded';

  const resultCode = isUnchanged
    ? 'UNCHANGED_SNAPSHOT'
    : isStale
      ? 'STALE_SNAPSHOT'
      : payload.partial_sync
        ? 'PARTIAL_SNAPSHOT'
        : 'OK';

  return {
    ok: true,
    code: resultCode,
    freshness: isStale ? 'stale' : payload.partial_sync ? 'degraded' : 'fresh',
    overallHealth: effectiveHealth,
    isStale,
    isPartial: Boolean(payload.partial_sync),
    isUnchanged,
    isNewPatrol,
    fingerprint,
    observedAt: payload.observed_at,
    observedAtMs: obsMs,
    ageMinutes: Math.max(0, Math.round((nowMs - obsMs) / 60_000)),
    payload
  };
}

function isAllowedCandidateFetchUrl(url, { allowSameOriginCandidatePath = false, baseHref = null } = {}) {
  if (url === DEFAULT_CENTRAL_RAW_CANDIDATE_URL) {
    return { allowed: true, resolvedUrl: DEFAULT_CENTRAL_RAW_CANDIDATE_URL };
  }
  if (isAllowedPublicUrl(url)) {
    return { allowed: true, resolvedUrl: url };
  }
  if (!allowSameOriginCandidatePath || typeof url !== 'string') {
    return { allowed: false, resolvedUrl: null };
  }
  const trimmed = url.trim();
  if (trimmed !== DEFAULT_CENTRAL_STATUS_CANDIDATE_PATH && trimmed !== '/data/central-status-candidate.json') {
    return { allowed: false, resolvedUrl: null };
  }
  const fallbackBase = baseHref || (typeof globalThis.location?.href === 'string' ? globalThis.location.href : null);
  if (!fallbackBase) {
    return { allowed: false, resolvedUrl: null };
  }
  try {
    const resolved = new URL(trimmed, fallbackBase);
    const originUrl = new URL(fallbackBase);
    if (resolved.origin !== originUrl.origin) {
      return { allowed: false, resolvedUrl: null };
    }
    if (!resolved.pathname.endsWith('/data/central-status-candidate.json')) {
      return { allowed: false, resolvedUrl: null };
    }
    return { allowed: true, resolvedUrl: resolved.href };
  } catch {
    return { allowed: false, resolvedUrl: null };
  }
}

/**
 * Opt-in central read-only consumer.
 * Fires strictly 1 fixed GET without credentials, rejects redirects, wrong repo/schema,
 * missing timestamps, replay/conflict, and oversized payloads.
 * NEVER silently falls back to 10-12 GitHub REST API GETs.
 */
export async function fetchCentralStatusSnapshot({
  url,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
  expectedRepo = CENTRAL_STATUS_REPO,
  timeoutMs = CENTRAL_STATUS_TIMEOUT_MS,
  maxBytes = CENTRAL_STATUS_MAX_BYTES,
  maxAgeMs = CENTRAL_STATUS_MAX_AGE_MS,
  seenSnapshots = null,
  allowSameOriginCandidatePath = false,
  baseHref = null
} = {}) {
  const urlCheck = isAllowedCandidateFetchUrl(url, { allowSameOriginCandidatePath, baseHref });
  if (!urlCheck.allowed) {
    return {
      ok: false,
      code: 'DISALLOWED_URL',
      requestsFired: 0,
      fallbackToRestAllowed: false,
      freshness: 'unknown',
      overallHealth: 'unknown',
      reason: '中央快照 URL 未通過公開白名單'
    };
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      code: 'FETCH_UNAVAILABLE',
      requestsFired: 0,
      fallbackToRestAllowed: false,
      freshness: 'unknown',
      overallHealth: 'unknown',
      reason: 'fetch 不可用'
    };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let requestsFired = 0;

  try {
    requestsFired = 1;
    const res = await fetchImpl(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller?.signal
    });

    const responseUrl = typeof res?.url === 'string' && res.url ? res.url : null;
    if (res?.redirected || (responseUrl && responseUrl !== url && responseUrl !== urlCheck.resolvedUrl)) {
      return {
        ok: false,
        code: 'REDIRECT_REJECTED',
        requestsFired,
        fallbackToRestAllowed: false,
        freshness: 'unknown',
        overallHealth: 'unknown',
        reason: '偵測到重導向，已拒收'
      };
    }
    if (!res || !res.ok) {
      return {
        ok: false,
        code: 'HTTP_ERROR',
        status: res?.status ?? 0,
        requestsFired,
        fallbackToRestAllowed: false,
        freshness: 'unknown',
        overallHealth: 'unknown',
        reason: `中央快照 HTTP ${res?.status ?? 'error'}（不自動退回 10–12 次 REST GET）`
      };
    }

    const clHeader = res.headers?.get?.('content-length');
    if (clHeader && Number(clHeader) > maxBytes) {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        requestsFired,
        fallbackToRestAllowed: false,
        freshness: 'unknown',
        overallHealth: 'unknown',
        reason: `Content-Length 超過上限 (${clHeader} > ${maxBytes})`
      };
    }

    const rawText = await res.text();
    const validation = validateCentralStatusPayload(rawText, {
      nowMs,
      expectedRepo,
      maxBytes,
      maxAgeMs,
      seenSnapshots
    });
    return {
      ...validation,
      requestsFired,
      fallbackToRestAllowed: false
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      code: isAbort ? 'TIMEOUT' : 'FETCH_ERROR',
      requestsFired,
      fallbackToRestAllowed: false,
      freshness: 'unknown',
      overallHealth: 'unknown',
      reason: isAbort ? `中央快照讀取逾時 (${timeoutMs}ms)` : `中央快照讀取失敗：${err?.message || 'unknown'}`
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Derive honest rooftop summary status.
 * NEVER reports green "運作平穩" when data is stale, degraded, partial, missing, or contains unknown floors.
 */
export function deriveRooftopStatus({ summary, snapshot, nowMs = Date.now(), maxAgeMs = CENTRAL_STATUS_MAX_AGE_MS }) {
  const alertCount = Number(summary?.alertCount) || 0;
  if (alertCount > 0) {
    return {
      hasAlert: true,
      isHealthy: false,
      label: `⚠ ${alertCount} 項警示`
    };
  }

  const conn = snapshot?.connection || {};
  const central = snapshot?.centralStatus || null;
  if (central && central.ok === false) {
    return { hasAlert: true, isHealthy: false, label: '⚠ 中央資料不可用' };
  }
  if (central && (central.overallHealth === 'stale' || central.isStale)) {
    return { hasAlert: true, isHealthy: false, label: '⚠ 資料已過期' };
  }
  if (central && (central.overallHealth === 'degraded' || central.isPartial)) {
    return { hasAlert: true, isHealthy: false, label: '⚠ 資料部分不完整' };
  }
  if (conn.cacheFallback || conn.liveError) {
    return { hasAlert: true, isHealthy: false, label: '⚠ 快取降級／待更新' };
  }
  if (conn.partialSync || (Array.isArray(conn.staleIssueNumbers) && conn.staleIssueNumbers.length > 0)) {
    return { hasAlert: true, isHealthy: false, label: '⚠ 資料部分不完整' };
  }

  const floors = Array.isArray(snapshot?.floors) ? snapshot.floors : [];
  const f6 = floors.find((f) => f?.floor === 6);
  if (f6?.dotMonitor) {
    if (f6.dotMonitor.state === 'stale' || f6.dotMonitor.state === 'invalid' || f6.dotMonitor.state === 'missing') {
      return { hasAlert: true, isHealthy: false, label: '⚠ 6F 巡查過期／缺資料' };
    }
    const obsMs = parseIsoMs(f6.dotMonitor.observedAt);
    if (obsMs === null || nowMs - obsMs > maxAgeMs) {
      return { hasAlert: true, isHealthy: false, label: '⚠ 6F 巡查已過期' };
    }
  }

  const unknownFloors = floors.filter((f) => f?.status === 'no_data').length;
  if (unknownFloors > 0) {
    return {
      hasAlert: true,
      isHealthy: false,
      label: `◌ 含 ${unknownFloors} 層未知`
    };
  }

  return {
    hasAlert: false,
    isHealthy: true,
    label: '✓ 運作平穩'
  };
}
