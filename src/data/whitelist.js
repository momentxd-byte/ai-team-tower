import { assertPublicSafePayload } from './sanitizer.js';

/**
 * V0.3.2 Recursive Schema-Enforced Positive Allowlist & Strict Field-Type Validator.
 * Security guarantees:
 * - Recursively validates EVERY nesting level against explicit key & type schemas.
 * - Drops ANY unlisted keys at root, nested objects, and array elements.
 * - Rejects object/array coercion into strings, strips control chars, caps lengths.
 * - Enforces strict formats for `iso`, `sha`, `url` (exact origin + exact path-segment boundary
 *   matching `momentxd-byte/ai-team-tower`, blocking prefix-confusion and path-traversal bypasses),
 *   numeric bounds, and closed enum sets.
 * - Scrubs unexpected external URLs or email patterns from free-text fields.
 * - Runs `assertPublicSafePayload` as a second defense-in-depth layer.
 */

const MAX_SCHEMA_DEPTH = 8;

export const ALLOWED_PUBLIC_URL_PREFIXES = Object.freeze([
  'https://github.com/momentxd-byte/ai-team-tower',
  'https://momentxd-byte.github.io/ai-team-tower'
]);

const ALLOWED_PUBLIC_URL_TARGETS = Object.freeze([
  { origin: 'https://github.com', basePath: '/momentxd-byte/ai-team-tower' },
  { origin: 'https://momentxd-byte.github.io', basePath: '/ai-team-tower' }
]);

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const ANY_URL_RE = /https?:\/\/[^\s"'<>()]+/gi;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export const ALLOWED_FLOOR_KEYS = Object.freeze([
  'floor',
  'id',
  'name',
  'roomTitle',
  'role',
  'status',
  'avatarTheme',
  'roomTheme',
  'dataMode',
  'ackStatus',
  'receptionMode',
  'reviewPending',
  'identityNote',
  'commitSha',
  'currentTask',
  'workMinutesToday',
  'githubLastActivityAt',
  'selfReportedWorkAt',
  'continuousHeartbeatAt',
  'aiHeartbeatAt',
  'lastHeartbeat',
  'lastActivityAt',
  'latestOutcome',
  'blockerReason',
  'acceptanceResult',
  'quota',
  'completedTodayCount',
  'passRatePercent',
  'passSampleCount',
  'passScopeLabel',
  'dataSource',
  'dotMonitor'
]);

export const ALLOWED_TASK_KEYS = Object.freeze([
  'id',
  'title',
  'ownerFloor',
  'ownerName',
  'state',
  'ack',
  'receptionMode',
  'progress',
  'sha',
  'deliverable',
  'blocker',
  'acceptance',
  'businessVerdict',
  'independentReviewStatus',
  'nextTaskReady',
  'supersededBy',
  'compatibilityNote',
  'scheduleEvidenceNote',
  'identityNote',
  'ackedAt',
  'deliveryCount',
  'latestDeliveredAt',
  'deliveryHistory',
  'isStale',
  'staleReason',
  'updatedAt',
  'source',
  'sourceUpdatedAt'
]);

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Exact origin + exact path-boundary public URL validator.
 * Rejects prefix-confusion URLs like `https://github.com/momentxd-byte/ai-team-tower-evil/x`,
 * path-traversal (`..`), credentials in URL, and non-HTTPS schemes.
 */
export function isAllowedPublicUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return false;
  }
  return ALLOWED_PUBLIC_URL_TARGETS.some(
    (target) =>
      parsed.origin === target.origin &&
      (parsed.pathname === target.basePath || parsed.pathname.startsWith(`${target.basePath}/`))
  );
}

function sanitizeSafeText(val, maxLen = 240, fallback = null) {
  if (typeof val !== 'string') return fallback;
  let cleaned = val.replace(CONTROL_CHARS_RE, ' ').trim();
  if (!cleaned) return fallback;

  // Scrub any email addresses and unauthorized external URLs inside free text
  cleaned = cleaned.replace(EMAIL_RE, '[redacted-email]');
  cleaned = cleaned.replace(ANY_URL_RE, (match) =>
    isAllowedPublicUrl(match) ? match : '[redacted-url]'
  );

  if (cleaned.length > maxLen) {
    cleaned = `${cleaned.slice(0, maxLen - 1)}…`;
  }
  return cleaned;
}

function sanitizeScalar(val, spec) {
  switch (spec.kind) {
    case 'string':
      return sanitizeSafeText(val, spec.maxLen ?? 240, spec.fallback ?? null);
    case 'url':
      return isAllowedPublicUrl(val) ? val.trim().slice(0, spec.maxLen ?? 300) : spec.fallback ?? null;
    case 'sha':
      return typeof val === 'string' && SHA_RE.test(val.trim()) ? val.trim() : spec.fallback ?? null;
    case 'iso': {
      if (typeof val !== 'string') return spec.fallback ?? null;
      const t = val.trim();
      if (!ISO_RE.test(t) || !Number.isFinite(Date.parse(t))) return spec.fallback ?? null;
      return t;
    }
    case 'enum':
      return typeof val === 'string' && spec.values.includes(val) ? val : spec.fallback;
    case 'number': {
      if (typeof val !== 'number' || !Number.isFinite(val)) return spec.fallback ?? null;
      if (spec.min !== undefined && val < spec.min) return spec.fallback ?? null;
      if (spec.max !== undefined && val > spec.max) return spec.fallback ?? null;
      return val;
    }
    case 'boolean':
      return typeof val === 'boolean' ? val : Boolean(spec.fallback ?? false);
    default:
      return null;
  }
}

/**
 * Recursive schema-driven object/array sanitizer.
 * Strips any key not explicitly listed in `schema.fields` at every depth.
 */
export function sanitizeBySchema(raw, schema, depth = 0) {
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new Error('WHITELIST_DEPTH_EXCEEDED: Nested payload depth exceeds safe limit');
  }

  if (schema.kind === 'object') {
    if (!isPlainObject(raw)) {
      return schema.nullable ? null : schema.defaultValue ? sanitizeBySchema(schema.defaultValue, schema, depth + 1) : null;
    }
    const out = {};
    for (const [key, fieldSpec] of Object.entries(schema.fields)) {
      const val = Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : undefined;
      if (fieldSpec.kind === 'object' || fieldSpec.kind === 'array') {
        out[key] = sanitizeBySchema(val, fieldSpec, depth + 1);
      } else {
        out[key] = sanitizeScalar(val, fieldSpec);
      }
    }
    return out;
  }

  if (schema.kind === 'array') {
    if (!Array.isArray(raw)) return [];
    const maxItems = schema.maxItems ?? 100;
    const out = [];
    for (const item of raw.slice(0, maxItems)) {
      const cleanItem = sanitizeBySchema(item, schema.itemSchema, depth + 1);
      if (cleanItem !== null) out.push(cleanItem);
    }
    return out;
  }

  return sanitizeScalar(raw, schema);
}

const RELEASE_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    tag: { kind: 'string', maxLen: 32, fallback: '' },
    sha: { kind: 'sha', fallback: null },
    branch: { kind: 'string', maxLen: 64, fallback: null },
    source: { kind: 'string', maxLen: 120, fallback: null },
    updatedAt: { kind: 'iso', fallback: null }
  }
};

const RATE_LIMIT_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    status: { kind: 'enum', values: ['known', 'unknown', 'not_applicable'], fallback: 'unknown' },
    remainingLabel: { kind: 'string', maxLen: 48, fallback: '未知' },
    usedPercent: { kind: 'number', min: 0, max: 100, fallback: null },
    limit: { kind: 'number', min: 0, max: 1000000, fallback: null },
    remaining: { kind: 'number', min: 0, max: 1000000, fallback: null },
    resetAt: { kind: 'number', min: 0, fallback: null },
    display: { kind: 'string', maxLen: 160, fallback: '未知' },
    source: { kind: 'string', maxLen: 120, fallback: 'GitHub REST API' },
    updatedAt: { kind: 'iso', fallback: null }
  }
};

const CONNECTION_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    liveConnected: { kind: 'boolean', fallback: false },
    liveError: { kind: 'string', maxLen: 220, fallback: null },
    sourceLabel: { kind: 'string', maxLen: 160, fallback: '' },
    fetchedAt: { kind: 'iso', fallback: null },
    syncedAt: { kind: 'iso', fallback: null },
    notModifiedCount: { kind: 'number', min: 0, max: 100000, fallback: 0 },
    cacheFallback: { kind: 'boolean', fallback: false },
    partialSync: { kind: 'boolean', fallback: false },
    staleIssueNumbers: {
      kind: 'array',
      maxItems: 50,
      itemSchema: { kind: 'number', min: 1, max: 1000000, fallback: null }
    },
    backoffUntil: { kind: 'iso', fallback: null },
    dedupedRequestsCount: { kind: 'number', min: 0, max: 100000, fallback: 0 },
    throttleNote: { kind: 'string', maxLen: 220, fallback: null },
    manualRefreshBlockedReason: { kind: 'string', maxLen: 220, fallback: null },
    rateLimit: RATE_LIMIT_SCHEMA
  }
};

const RECEPTION_MODES = [
  'auto_scheduled',
  'auto_claimed_unverified',
  'manual_github',
  'manual_external',
  'unreceived',
  'expired_unreceived',
  'closed_unverified',
  'legacy_incompatible',
  'superseded',
  'not_applicable'
];

const ACK_STATES = ['ACKED', 'PENDING_ACK', 'EXPIRED', 'UNVERIFIED', 'NONE'];

const TASK_STATES = [
  'pending_ack',
  'acked',
  'in_progress',
  'awaiting_approval',
  'awaiting_review',
  'completed',
  'blocked',
  'error',
  'expired',
  'superseded',
  'closed_unverified',
  'incompatible_legacy'
];

const IDENTITY_ATTESTATIONS = [
  'app_attested_shared_account',
  'shared_account_unverified_agent',
  'unverified'
];

const DELIVERY_HISTORY_ITEM_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    round: { kind: 'number', min: 1, max: 100, fallback: 1 },
    commentId: { kind: 'number', min: 1, max: 1e15, fallback: null },
    commentUrl: { kind: 'url', maxLen: 260, fallback: null },
    sha: { kind: 'sha', fallback: null },
    executedAt: { kind: 'iso', fallback: null },
    deliveredAt: { kind: 'iso', fallback: null },
    verdict: { kind: 'enum', values: ['PASS', 'CONDITIONAL_PASS', 'FAIL'], fallback: 'PASS' },
    executionMode: { kind: 'enum', values: RECEPTION_MODES, fallback: 'manual_github' }
  }
};

const DOT_MONITOR_RESULT_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    item: { kind: 'string', maxLen: 160, fallback: '' },
    verdict: { kind: 'enum', values: ['PASS', 'FAIL', 'NOT RUN'], fallback: 'NOT RUN' },
    details: { kind: 'string', maxLen: 280, fallback: '' },
    evidence: {
      kind: 'array',
      maxItems: 10,
      itemSchema: { kind: 'url', maxLen: 280, fallback: null }
    },
    taskState: { kind: 'string', maxLen: 80, fallback: null }
  }
};

const DOT_MONITOR_COUNTS_SCHEMA = {
  kind: 'object',
  nullable: false,
  defaultValue: { pass: 0, fail: 0, notRun: 0 },
  fields: {
    pass: { kind: 'number', min: 0, max: 100, fallback: 0 },
    fail: { kind: 'number', min: 0, max: 100, fallback: 0 },
    notRun: { kind: 'number', min: 0, max: 100, fallback: 0 }
  }
};

const DOT_MONITOR_REJECTED_SCHEMA = {
  kind: 'object',
  nullable: false,
  defaultValue: { untrusted: 0, invalid: 0, wrongSource: 0, duplicate: 0 },
  fields: {
    untrusted: { kind: 'number', min: 0, max: 1000, fallback: 0 },
    invalid: { kind: 'number', min: 0, max: 1000, fallback: 0 },
    wrongSource: { kind: 'number', min: 0, max: 1000, fallback: 0 },
    duplicate: { kind: 'number', min: 0, max: 1000, fallback: 0 }
  }
};

const DOT_MONITOR_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    state: { kind: 'enum', values: ['valid', 'stale', 'missing', 'invalid'], fallback: 'missing' },
    taskId: { kind: 'string', maxLen: 64, fallback: 'TOWER-DOT-001' },
    schema: { kind: 'string', maxLen: 48, fallback: 'tower-monitor/v1' },
    sourceKind: { kind: 'enum', values: ['live_patrol', 'historical_evidence'], fallback: 'historical_evidence' },
    sourceLabel: { kind: 'string', maxLen: 80, fallback: '歷史證據（Issue #8）' },
    historicalCommentUrl: { kind: 'url', maxLen: 280, fallback: null },
    historicalObservedAt: { kind: 'iso', fallback: null },
    issueNumber: { kind: 'number', min: 1, max: 1000000, fallback: 8 },
    commentId: { kind: 'number', min: 1, max: 1e15, fallback: null },
    commentUrl: { kind: 'url', maxLen: 280, fallback: null },
    agent: { kind: 'string', maxLen: 32, fallback: 'dot' },
    phase: { kind: 'number', min: 1, max: 10, fallback: null },
    executionMode: { kind: 'enum', values: RECEPTION_MODES, fallback: 'unreceived' },
    executionLabel: { kind: 'string', maxLen: 160, fallback: '尚未取得監控報告' },
    trigger: { kind: 'string', maxLen: 120, fallback: null },
    observedAt: { kind: 'iso', fallback: null },
    submittedAt: { kind: 'iso', fallback: null },
    githubWrittenAt: { kind: 'iso', fallback: null },
    scope: { kind: 'string', maxLen: 200, fallback: null },
    verdict: { kind: 'enum', values: ['PASS', 'FAIL', 'NOT RUN'], fallback: null },
    verdictScope: { kind: 'string', maxLen: 140, fallback: null },
    reviewStatus: { kind: 'enum', values: ['NOT RUN', 'PASS', 'CONDITIONAL_PASS', 'FAIL'], fallback: 'NOT RUN' },
    continuousMonitoringStatus: { kind: 'enum', values: ['NOT RUN'], fallback: 'NOT RUN' },
    freshnessState: { kind: 'enum', values: ['fresh', 'aging', 'stale', 'missing', 'invalid'], fallback: 'missing' },
    freshnessLabel: { kind: 'string', maxLen: 180, fallback: '缺資料' },
    isOfflineSnapshot: { kind: 'boolean', fallback: false },
    identityAttestation: { kind: 'enum', values: IDENTITY_ATTESTATIONS, fallback: 'unverified' },
    identityNote: { kind: 'string', maxLen: 240, fallback: null },
    counts: DOT_MONITOR_COUNTS_SCHEMA,
    results: { kind: 'array', maxItems: 30, itemSchema: DOT_MONITOR_RESULT_SCHEMA },
    anomalies: { kind: 'array', maxItems: 20, itemSchema: { kind: 'string', maxLen: 240, fallback: null } },
    blockers: { kind: 'array', maxItems: 20, itemSchema: { kind: 'string', maxLen: 240, fallback: null } },
    validationErrors: { kind: 'array', maxItems: 10, itemSchema: { kind: 'string', maxLen: 240, fallback: null } },
    rejectedCount: DOT_MONITOR_REJECTED_SCHEMA
  }
};

const REVIEW_HANDOFF_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    protocol: { kind: 'string', maxLen: 32, fallback: 'ai-relay/v1' },
    issueNumber: { kind: 'number', min: 1, max: 1000000, fallback: null },
    issueUrl: { kind: 'url', maxLen: 260, fallback: null },
    issueState: { kind: 'enum', values: ['open', 'closed'], fallback: 'open' },
    taskId: { kind: 'string', maxLen: 64, fallback: null },
    commitSha: { kind: 'sha', fallback: null },
    dispatchedAt: { kind: 'iso', fallback: null },
    expiresAt: { kind: 'iso', fallback: null },
    isExpired: { kind: 'boolean', fallback: false },
    commentsCount: { kind: 'number', min: 0, max: 10000, fallback: 0 },
    duplicateRepliesIgnored: { kind: 'number', min: 0, max: 10000, fallback: 0 },
    expiredRepliesRejected: { kind: 'number', min: 0, max: 10000, fallback: 0 },
    untrustedRepliesRejected: { kind: 'number', min: 0, max: 10000, fallback: 0 },
    invalidRepliesRejected: { kind: 'number', min: 0, max: 10000, fallback: 0 },
    legacyIncompatibleRepliesCount: { kind: 'number', min: 0, max: 10000, fallback: 0 },
    ackStatus: { kind: 'enum', values: ACK_STATES, fallback: 'PENDING_ACK' },
    receptionMode: { kind: 'enum', values: RECEPTION_MODES, fallback: 'unreceived' },
    scheduleEvidenceNote: { kind: 'string', maxLen: 240, fallback: null },
    identityAttestation: { kind: 'enum', values: IDENTITY_ATTESTATIONS, fallback: 'unverified' },
    identityNote: { kind: 'string', maxLen: 240, fallback: null },
    verifiedVerdict: { kind: 'enum', values: ['PASS', '有條件通過', 'FAIL'], fallback: null },
    blockerReason: { kind: 'string', maxLen: 260, fallback: null },
    source: { kind: 'string', maxLen: 140, fallback: null },
    updatedAt: { kind: 'iso', fallback: null }
  }
};

const CURRENT_TASK_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    id: { kind: 'string', maxLen: 64, fallback: null },
    title: { kind: 'string', maxLen: 180, fallback: '' },
    state: { kind: 'enum', values: TASK_STATES, fallback: null },
    ack: { kind: 'enum', values: ACK_STATES, fallback: null },
    ackedAt: { kind: 'iso', fallback: null },
    verifiedActivityAt: { kind: 'iso', fallback: null },
    progress: { kind: 'number', min: 0, max: 100, fallback: null },
    sha: { kind: 'sha', fallback: null },
    deliveryCount: { kind: 'number', min: 0, max: 100, fallback: 0 },
    latestDeliveredAt: { kind: 'iso', fallback: null },
    deliveryHistory: { kind: 'array', maxItems: 20, itemSchema: DELIVERY_HISTORY_ITEM_SCHEMA },
    startedAt: { kind: 'iso', fallback: null },
    lastActivityAt: { kind: 'iso', fallback: null },
    lastProgressAt: { kind: 'iso', fallback: null },
    source: { kind: 'string', maxLen: 140, fallback: null },
    updatedAt: { kind: 'iso', fallback: null }
  }
};

const QUOTA_SCHEMA = {
  kind: 'object',
  nullable: false,
  defaultValue: { status: 'unknown', isAvailable: false, usedPercent: null, remainingLabel: '未知', display: '未知' },
  fields: {
    status: { kind: 'enum', values: ['known', 'unknown', 'not_applicable'], fallback: 'unknown' },
    isAvailable: { kind: 'boolean', fallback: false },
    usedPercent: { kind: 'number', min: 0, max: 100, fallback: null },
    remainingLabel: { kind: 'string', maxLen: 48, fallback: '未知' },
    display: { kind: 'string', maxLen: 180, fallback: '未知' },
    legalNote: { kind: 'string', maxLen: 200, fallback: null },
    source: { kind: 'string', maxLen: 120, fallback: null },
    updatedAt: { kind: 'iso', fallback: null }
  }
};

const DATA_SOURCE_SCHEMA = {
  kind: 'object',
  nullable: false,
  defaultValue: { label: '未串接外部來源', type: 'unconnected', updatedAt: null },
  fields: {
    label: { kind: 'string', maxLen: 140, fallback: '未標示來源' },
    type: { kind: 'string', maxLen: 48, fallback: 'unknown' },
    updatedAt: { kind: 'iso', fallback: null }
  }
};

const FLOOR_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    floor: { kind: 'number', min: 1, max: 7, fallback: 1 },
    id: { kind: 'string', maxLen: 32, fallback: 'unknown' },
    name: { kind: 'string', maxLen: 48, fallback: '未知' },
    roomTitle: { kind: 'string', maxLen: 64, fallback: '辦公室' },
    role: { kind: 'string', maxLen: 80, fallback: '' },
    status: {
      kind: 'enum',
      values: ['working', 'idle', 'acked', 'awaiting_approval', 'awaiting_review', 'pending_ack', 'blocked', 'error', 'no_data'],
      fallback: 'no_data'
    },
    avatarTheme: { kind: 'string', maxLen: 32, fallback: 'grok' },
    roomTheme: { kind: 'string', maxLen: 32, fallback: 'bunker' },
    dataMode: { kind: 'enum', values: ['real', 'mock'], fallback: 'real' },
    ackStatus: { kind: 'enum', values: ACK_STATES, fallback: 'NONE' },
    receptionMode: { kind: 'enum', values: RECEPTION_MODES, fallback: 'not_applicable' },
    reviewPending: { kind: 'boolean', fallback: false },
    identityNote: { kind: 'string', maxLen: 240, fallback: null },
    commitSha: { kind: 'sha', fallback: null },
    currentTask: CURRENT_TASK_SCHEMA,
    workMinutesToday: { kind: 'number', min: 0, max: 1440, fallback: null },
    githubLastActivityAt: { kind: 'iso', fallback: null },
    selfReportedWorkAt: { kind: 'iso', fallback: null },
    continuousHeartbeatAt: { kind: 'iso', fallback: null },
    aiHeartbeatAt: { kind: 'iso', fallback: null },
    lastHeartbeat: { kind: 'iso', fallback: null },
    lastActivityAt: { kind: 'iso', fallback: null },
    latestOutcome: { kind: 'string', maxLen: 220, fallback: null },
    blockerReason: { kind: 'string', maxLen: 260, fallback: null },
    acceptanceResult: { kind: 'string', maxLen: 64, fallback: '未知' },
    quota: QUOTA_SCHEMA,
    completedTodayCount: { kind: 'number', min: 0, max: 10000, fallback: null },
    passRatePercent: { kind: 'number', min: 0, max: 100, fallback: null },
    passSampleCount: { kind: 'number', min: 0, max: 10000, fallback: 0 },
    passScopeLabel: { kind: 'string', maxLen: 180, fallback: null },
    dataSource: DATA_SOURCE_SCHEMA,
    dotMonitor: DOT_MONITOR_SCHEMA
  }
};

const AUXILIARY_SEAT_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    id: { kind: 'string', maxLen: 32, fallback: 'unknown' },
    name: { kind: 'string', maxLen: 64, fallback: '未知' },
    role: { kind: 'string', maxLen: 120, fallback: '' },
    seatType: { kind: 'enum', values: ['reserve_standby', 'unconnected_role'], fallback: 'unconnected_role' },
    status: { kind: 'enum', values: ['standby', 'unconnected'], fallback: 'unconnected' },
    statusLabel: { kind: 'string', maxLen: 48, fallback: '未接入／未知' },
    dispatchAllowed: { kind: 'boolean', fallback: false },
    dispatchPolicy: { kind: 'string', maxLen: 180, fallback: '禁止派工' },
    quotaLabel: { kind: 'string', maxLen: 120, fallback: '未知' },
    connectionEvidence: { kind: 'string', maxLen: 120, fallback: '無' }
  }
};

const WORKBENCH_STAGE_COUNTS_SCHEMA = {
  kind: 'object',
  nullable: false,
  defaultValue: {
    standby: 0,
    unconnected: 0,
    pending_ack: 0,
    acked: 0,
    in_progress: 0,
    awaiting_approval: 0,
    awaiting_review: 0,
    pass: 0,
    fail: 0,
    not_run: 0,
    expired_or_blocked: 0
  },
  fields: {
    standby: { kind: 'number', min: 0, max: 100, fallback: 0 },
    unconnected: { kind: 'number', min: 0, max: 100, fallback: 0 },
    pending_ack: { kind: 'number', min: 0, max: 100, fallback: 0 },
    acked: { kind: 'number', min: 0, max: 100, fallback: 0 },
    in_progress: { kind: 'number', min: 0, max: 100, fallback: 0 },
    awaiting_approval: { kind: 'number', min: 0, max: 100, fallback: 0 },
    awaiting_review: { kind: 'number', min: 0, max: 100, fallback: 0 },
    pass: { kind: 'number', min: 0, max: 100, fallback: 0 },
    fail: { kind: 'number', min: 0, max: 100, fallback: 0 },
    not_run: { kind: 'number', min: 0, max: 100, fallback: 0 },
    expired_or_blocked: { kind: 'number', min: 0, max: 100, fallback: 0 }
  }
};

const WORKBENCH_PIPELINE_TASK_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    id: { kind: 'string', maxLen: 64, fallback: '' },
    ownerName: { kind: 'string', maxLen: 48, fallback: '未知' },
    stage: {
      kind: 'enum',
      values: [
        'standby',
        'unconnected',
        'pending_ack',
        'acked',
        'in_progress',
        'awaiting_approval',
        'awaiting_review',
        'pass',
        'fail',
        'not_run',
        'expired_or_blocked'
      ],
      fallback: 'pending_ack'
    },
    stageLabel: { kind: 'string', maxLen: 48, fallback: '待 ACK' },
    businessVerdict: { kind: 'enum', values: ['PASS', 'FAIL', 'NOT RUN'], fallback: null },
    independentReviewStatus: {
      kind: 'enum',
      values: ['PASS', 'CONDITIONAL_PASS', 'FAIL', 'NOT RUN', 'UNVERIFIED'],
      fallback: null
    },
    nextTaskReady: { kind: 'boolean', fallback: false },
    sha: { kind: 'sha', fallback: null },
    triggerMode: { kind: 'enum', values: RECEPTION_MODES, fallback: 'unreceived' },
    observedAt: { kind: 'iso', fallback: null }
  }
};

const WORKBENCH_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    schemaVersion: { kind: 'string', maxLen: 32, fallback: 'tower-workbench/v1' },
    transportSuccessIsNotBusinessSuccess: { kind: 'boolean', fallback: true },
    githubReadIsNotAutoWake: { kind: 'boolean', fallback: true },
    codexStandbyDispatchBlocked: { kind: 'boolean', fallback: true },
    museKarinaSingleMember: { kind: 'boolean', fallback: true },
    uniqueMemberCount: { kind: 'number', min: 0, max: 50, fallback: 0 },
    twoRoundAutoRelayStatus: { kind: 'enum', values: ['NOT RUN', 'PASS', 'FAIL'], fallback: 'NOT RUN' },
    twoRoundAutoRelayNote: { kind: 'string', maxLen: 220, fallback: '尚未執行（NOT RUN）' },
    realAndroidStatus: { kind: 'enum', values: ['NOT RUN', 'PASS', 'FAIL'], fallback: 'NOT RUN' },
    stageCounts: WORKBENCH_STAGE_COUNTS_SCHEMA,
    pipelineTasks: { kind: 'array', maxItems: 20, itemSchema: WORKBENCH_PIPELINE_TASK_SCHEMA },
    updatedAt: { kind: 'iso', fallback: null }
  }
};

const TASK_SCHEMA = {
  kind: 'object',
  nullable: true,
  fields: {
    id: { kind: 'string', maxLen: 64, fallback: null },
    title: { kind: 'string', maxLen: 180, fallback: '' },
    ownerFloor: { kind: 'number', min: 1, max: 7, fallback: null },
    ownerName: { kind: 'string', maxLen: 48, fallback: '未知' },
    state: {
      kind: 'enum',
      values: TASK_STATES,
      fallback: 'pending_ack'
    },
    ack: { kind: 'enum', values: ACK_STATES, fallback: 'NONE' },
    receptionMode: { kind: 'enum', values: RECEPTION_MODES, fallback: 'not_applicable' },
    progress: { kind: 'number', min: 0, max: 100, fallback: null },
    sha: { kind: 'sha', fallback: null },
    deliverable: { kind: 'string', maxLen: 260, fallback: null },
    blocker: { kind: 'string', maxLen: 260, fallback: null },
    acceptance: { kind: 'string', maxLen: 120, fallback: '等待接收' },
    businessVerdict: { kind: 'enum', values: ['PASS', 'FAIL', 'NOT RUN'], fallback: null },
    independentReviewStatus: {
      kind: 'enum',
      values: ['PASS', 'CONDITIONAL_PASS', 'FAIL', 'NOT RUN', 'UNVERIFIED'],
      fallback: null
    },
    nextTaskReady: { kind: 'boolean', fallback: false },
    supersededBy: { kind: 'string', maxLen: 80, fallback: null },
    compatibilityNote: { kind: 'string', maxLen: 260, fallback: null },
    scheduleEvidenceNote: { kind: 'string', maxLen: 240, fallback: null },
    identityNote: { kind: 'string', maxLen: 240, fallback: null },
    ackedAt: { kind: 'iso', fallback: null },
    deliveryCount: { kind: 'number', min: 0, max: 100, fallback: 0 },
    latestDeliveredAt: { kind: 'iso', fallback: null },
    deliveryHistory: { kind: 'array', maxItems: 20, itemSchema: DELIVERY_HISTORY_ITEM_SCHEMA },
    isStale: { kind: 'boolean', fallback: false },
    staleReason: { kind: 'string', maxLen: 240, fallback: null },
    updatedAt: { kind: 'iso', fallback: null },
    source: { kind: 'string', maxLen: 160, fallback: null },
    sourceUpdatedAt: { kind: 'iso', fallback: null }
  }
};

const SNAPSHOT_SCHEMA = {
  kind: 'object',
  nullable: false,
  fields: {
    schemaVersion: { kind: 'string', maxLen: 32, fallback: 'tower-telemetry/v3.3' },
    isMock: { kind: 'boolean', fallback: false },
    dataMode: { kind: 'enum', values: ['real', 'mock'], fallback: 'real' },
    sourceLabel: { kind: 'string', maxLen: 160, fallback: '' },
    syncedAt: { kind: 'iso', fallback: null },
    generatedAt: { kind: 'iso', fallback: null },
    preservedReleases: { kind: 'array', maxItems: 10, itemSchema: RELEASE_SCHEMA },
    preservedRelease: RELEASE_SCHEMA,
    connection: CONNECTION_SCHEMA,
    reviewHandoff: REVIEW_HANDOFF_SCHEMA,
    auxiliarySeats: { kind: 'array', maxItems: 10, itemSchema: AUXILIARY_SEAT_SCHEMA },
    workbench: WORKBENCH_SCHEMA,
    floors: { kind: 'array', maxItems: 7, itemSchema: FLOOR_SCHEMA },
    tasks: { kind: 'array', maxItems: 50, itemSchema: TASK_SCHEMA }
  }
};

/**
 * Recursively whitelist-filter & type-validate an entire public snapshot,
 * then verify via sanitizer blocklist as defense-in-depth.
 */
export function sanitizePublicSnapshot(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('INVALID_SNAPSHOT: Snapshot must be a plain object');
  }

  const sanitized = sanitizeBySchema(raw, SNAPSHOT_SCHEMA, 0);
  sanitized.dataMode = sanitized.isMock ? 'mock' : 'real';

  assertPublicSafePayload(sanitized);
  return sanitized;
}
