import { assertPublicSafePayload } from './sanitizer.js';

/**
 * P2 Security: Positive Field Allowlist for Public PWA Telemetry.
 * Only explicitly approved non-sensitive public fields may pass through into
 * `data/real-snapshot.json` or live browser rendering state.
 * Any unlisted keys (tokens, private URLs, raw headers, private comments) are dropped.
 */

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
  'commitSha',
  'currentTask',
  'workMinutesToday',
  'githubLastActivityAt',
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
  'dataSource'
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
  'updatedAt',
  'source',
  'sourceUpdatedAt'
]);

function pickKeys(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) {
      out[k] = obj[k];
    }
  }
  return out;
}

function sanitizeTask(raw) {
  const clean = pickKeys(raw, ALLOWED_TASK_KEYS);
  if (!clean) return null;
  // P2 invariant: unknown progress must remain null (never guessed)
  if (typeof clean.progress !== 'number' || !Number.isFinite(clean.progress)) {
    clean.progress = null;
  }
  return clean;
}

function sanitizeCurrentTask(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: raw.id ?? null,
    title: raw.title ?? '',
    progress: typeof raw.progress === 'number' && Number.isFinite(raw.progress) ? raw.progress : null,
    sha: raw.sha ?? null,
    startedAt: raw.startedAt ?? null,
    lastActivityAt: raw.lastActivityAt ?? null,
    lastProgressAt: raw.lastProgressAt ?? null,
    source: raw.source ?? null,
    updatedAt: raw.updatedAt ?? null
  };
}

function sanitizeQuota(raw) {
  if (!raw || typeof raw !== 'object') {
    return { status: 'unknown', isAvailable: false, usedPercent: null, remainingLabel: '未知', display: '未知' };
  }
  return {
    status: raw.status || 'unknown',
    isAvailable: Boolean(raw.isAvailable),
    usedPercent: typeof raw.usedPercent === 'number' && Number.isFinite(raw.usedPercent) ? raw.usedPercent : null,
    remainingLabel: raw.remainingLabel || '未知',
    display: raw.display || '未知',
    legalNote: raw.legalNote || undefined,
    source: raw.source || undefined,
    updatedAt: raw.updatedAt || null
  };
}

function sanitizeDataSource(raw) {
  if (!raw || typeof raw !== 'object') {
    return { label: '未串接外部來源', type: 'unconnected', updatedAt: null };
  }
  return {
    label: String(raw.label || '未標示來源'),
    type: String(raw.type || 'unknown'),
    updatedAt: raw.updatedAt || null
  };
}

function sanitizeFloor(raw) {
  const clean = pickKeys(raw, ALLOWED_FLOOR_KEYS);
  if (!clean) return null;
  clean.currentTask = sanitizeCurrentTask(clean.currentTask);
  clean.quota = sanitizeQuota(clean.quota);
  clean.dataSource = sanitizeDataSource(clean.dataSource);
  // Keep strict numeric or null invariants (zero guessed values)
  if (typeof clean.workMinutesToday !== 'number' || !Number.isFinite(clean.workMinutesToday)) {
    clean.workMinutesToday = null;
  }
  if (typeof clean.passRatePercent !== 'number' || !Number.isFinite(clean.passRatePercent)) {
    clean.passRatePercent = null;
  }
  if (typeof clean.passSampleCount !== 'number' || !Number.isFinite(clean.passSampleCount)) {
    clean.passSampleCount = 0;
  }
  return clean;
}

/**
 * Strictly whitelist-filter an entire public snapshot and verify via sanitizer blocklist as defense-in-depth.
 */
export function sanitizePublicSnapshot(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('INVALID_SNAPSHOT: Snapshot must be an object');
  }

  const sanitized = {
    schemaVersion: String(raw.schemaVersion || 'tower-telemetry/v3'),
    isMock: Boolean(raw.isMock),
    dataMode: raw.isMock ? 'mock' : 'real',
    sourceLabel: String(raw.sourceLabel || ''),
    syncedAt: raw.syncedAt || raw.generatedAt || null,
    generatedAt: raw.generatedAt || null,
    preservedReleases: Array.isArray(raw.preservedReleases)
      ? raw.preservedReleases.map((r) => ({
          tag: String(r.tag || ''),
          sha: r.sha ? String(r.sha) : null,
          branch: r.branch ? String(r.branch) : null,
          updatedAt: r.updatedAt || null
        }))
      : [],
    preservedRelease: raw.preservedRelease
      ? {
          tag: String(raw.preservedRelease.tag || ''),
          sha: raw.preservedRelease.sha ? String(raw.preservedRelease.sha) : null,
          branch: raw.preservedRelease.branch ? String(raw.preservedRelease.branch) : null,
          source: raw.preservedRelease.source ? String(raw.preservedRelease.source) : null,
          updatedAt: raw.preservedRelease.updatedAt || null
        }
      : null,
    connection: raw.connection
      ? {
          liveConnected: Boolean(raw.connection.liveConnected),
          liveError: raw.connection.liveError ? String(raw.connection.liveError) : null,
          sourceLabel: String(raw.connection.sourceLabel || ''),
          fetchedAt: raw.connection.fetchedAt || null,
          syncedAt: raw.connection.syncedAt || null,
          notModifiedCount: Number(raw.connection.notModifiedCount || 0),
          rateLimit: raw.connection.rateLimit
            ? {
                status: String(raw.connection.rateLimit.status || 'unknown'),
                remainingLabel: String(raw.connection.rateLimit.remainingLabel || '未知'),
                usedPercent:
                  typeof raw.connection.rateLimit.usedPercent === 'number'
                    ? raw.connection.rateLimit.usedPercent
                    : null,
                limit:
                  typeof raw.connection.rateLimit.limit === 'number'
                    ? raw.connection.rateLimit.limit
                    : null,
                remaining:
                  typeof raw.connection.rateLimit.remaining === 'number'
                    ? raw.connection.rateLimit.remaining
                    : null,
                resetAt:
                  typeof raw.connection.rateLimit.resetAt === 'number'
                    ? raw.connection.rateLimit.resetAt
                    : null,
                display: String(raw.connection.rateLimit.display || '未知'),
                source: String(raw.connection.rateLimit.source || 'GitHub REST API'),
                updatedAt: raw.connection.rateLimit.updatedAt || null
              }
            : null
        }
      : null,
    reviewHandoff: raw.reviewHandoff
      ? {
          protocol: String(raw.reviewHandoff.protocol || 'ai-relay/v1'),
          issueNumber: raw.reviewHandoff.issueNumber ?? null,
          issueUrl: raw.reviewHandoff.issueUrl ? String(raw.reviewHandoff.issueUrl) : null,
          issueState: raw.reviewHandoff.issueState ? String(raw.reviewHandoff.issueState) : null,
          taskId: raw.reviewHandoff.taskId ? String(raw.reviewHandoff.taskId) : null,
          dispatchedAt: raw.reviewHandoff.dispatchedAt || null,
          expiresAt: raw.reviewHandoff.expiresAt || null,
          isExpired: Boolean(raw.reviewHandoff.isExpired),
          commentsCount: Number(raw.reviewHandoff.commentsCount || 0),
          duplicateRepliesIgnored: Number(raw.reviewHandoff.duplicateRepliesIgnored || 0),
          expiredRepliesRejected: Number(raw.reviewHandoff.expiredRepliesRejected || 0),
          ackStatus: String(raw.reviewHandoff.ackStatus || 'PENDING_ACK'),
          receptionMode: String(raw.reviewHandoff.receptionMode || 'unreceived'),
          verifiedVerdict: raw.reviewHandoff.verifiedVerdict || null,
          blockerReason: raw.reviewHandoff.blockerReason ? String(raw.reviewHandoff.blockerReason) : null,
          source: raw.reviewHandoff.source ? String(raw.reviewHandoff.source) : null,
          updatedAt: raw.reviewHandoff.updatedAt || null
        }
      : null,
    floors: Array.isArray(raw.floors) ? raw.floors.map(sanitizeFloor).filter(Boolean) : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map(sanitizeTask).filter(Boolean) : []
  };

  assertPublicSafePayload(sanitized);
  return sanitized;
}
