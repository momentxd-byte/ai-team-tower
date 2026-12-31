import { isTrustedCommentAuthor, ALLOWED_EXECUTION_MODES } from './relayLifecycle.js';
import { isAllowedPublicUrl } from './whitelist.js';
import { scanForSensitiveLeaks } from './sanitizer.js';

/**
 * [TOWER-TEAM-001][P0] Real Relay Workbench & Team Office Seat Governance Engine.
 *
 * Core P0 invariants:
 * 1. Strictly separates 11 verifiable states:
 *    standby | unconnected | pending_ack | acked | in_progress |
 *    awaiting_approval | awaiting_review | pass | fail | not_run | expired_or_blocked.
 * 2. Transport success (`TRANSPORT_DONE`, `webhook_sent`, `issue_created`, `github_read`)
 *    NEVER impersonates business ACK, business START, business completion, or auto-wake!
 * 3. `ACK` alone transitions only to `acked` ("已接收"), NEVER `in_progress` ("執行中").
 *    `in_progress` requires verifiable business `START` evidence (branch / work scope /
 *    artifact ref / task-linked post-ACK commit) with bounded UTC chronology.
 * 4. Independent review (`REVIEW` -> `PASS`/`FAIL`) requires reviewer !== executor and
 *    matching SHA/task_id; `NEXT_TASK` is unlocked ONLY after independent `PASS`.
 * 5. Reserves Codex high-tier backup seat strictly as `standby` ("待命／未啟用"),
 *    `dispatchAllowed: false`, unknown quota & dispatch rights — zero dispatch/consumption.
 * 6. Muse / Karina are deduplicated as ONE single team member (`4F`), never double-counted.
 *    Seats without verified connection evidence (Gemini Helium, Grok Build, Cursor) remain
 *    explicitly `unconnected` ("未接入／未知").
 * 7. Two-task consecutive cross-platform automated relay MUST remain `NOT RUN` unless
 *    isolated business artifacts + writeback evidence for two verified tasks are provided.
 */

export const WORKBENCH_SCHEMA_VERSION = 'tower-workbench/v1';

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const ANY_URL_RE = /https?:\/\/[^\s"'<>()]+/gi;

export const WORKBENCH_STAGES = Object.freeze([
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
]);

export const WORKBENCH_STAGE_META = Object.freeze({
  standby: { label: '待命', shortLabel: '待命', tone: 'idle' },
  unconnected: { label: '未接入／未知', shortLabel: '未接入', tone: 'muted' },
  pending_ack: { label: '等待 ACK', shortLabel: '待 ACK', tone: 'warn' },
  acked: { label: '已接收（待業務 START）', shortLabel: '已接收', tone: 'idle' },
  in_progress: { label: '執行中（有業務 START 證據）', shortLabel: '執行中', tone: 'ok' },
  awaiting_approval: { label: '等待批准', shortLabel: '待批准', tone: 'warn' },
  awaiting_review: { label: '已交付待驗', shortLabel: '已交付待驗', tone: 'warn' },
  pass: { label: '獨立驗收 PASS', shortLabel: 'PASS', tone: 'ok' },
  fail: { label: '驗收／執行 FAIL', shortLabel: 'FAIL', tone: 'danger' },
  not_run: { label: 'NOT RUN', shortLabel: 'NOT RUN', tone: 'muted' },
  expired_or_blocked: { label: '逾時／阻塞', shortLabel: '逾時／阻塞', tone: 'danger' }
});

export const CANONICAL_MEMBER_ALIASES = Object.freeze({
  boss: 'boss',
  owner: 'boss',
  dot: 'dot',
  'antigravity-remote': 'antigravity',
  antigravity: 'antigravity',
  muse: 'muse',
  karina: 'muse',
  'muse-karina': 'muse',
  'chatgpt-external': 'chatgpt',
  chatgpt: 'chatgpt',
  'gemini-helium': 'gemini-helium',
  helium: 'gemini-helium',
  'grok-build': 'grok-build',
  grok: 'grok-build',
  codex: 'codex',
  'codex-backup': 'codex',
  cursor: 'cursor'
});

/**
 * Auxiliary office seats integrated into the single-office view without altering existing 7F–1F history.
 */
export const AUXILIARY_OFFICE_SEATS = Object.freeze([
  Object.freeze({
    id: 'codex',
    name: 'Codex（高階備援）',
    role: '高階備援開發席位（待命／未啟用）',
    seatType: 'reserve_standby',
    status: 'standby',
    statusLabel: '待命／未啟用',
    dispatchAllowed: false,
    dispatchPolicy: '禁止派工與消耗額度（未確認可用額度或接單權限）',
    quotaLabel: '未知（未確認可用額度或接單權限）',
    connectionEvidence: '無（僅保留高階備援席位）',
    aliases: ['codex', 'codex-backup']
  }),
  Object.freeze({
    id: 'cursor',
    name: 'Cursor',
    role: '輔助開發席位（尚未接入）',
    seatType: 'unconnected_role',
    status: 'unconnected',
    statusLabel: '未接入／未知',
    dispatchAllowed: false,
    dispatchPolicy: '尚未建立連線證據，不得宣稱工作中或自動派工',
    quotaLabel: '未知（未接入）',
    connectionEvidence: '無（尚未連接）',
    aliases: ['cursor']
  })
]);

const TRANSPORT_ONLY_TYPES = new Set([
  'TRANSPORT_DONE',
  'DELIVERY_RECEIPT',
  'WEBHOOK_SENT',
  'GITHUB_READ',
  'POLL_READ',
  'ISSUE_CREATED'
]);

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isValidUtcIso(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  return ISO_UTC_RE.test(trimmed) && Number.isFinite(Date.parse(trimmed));
}

function resolveKnownMemberRole(role) {
  if (typeof role !== 'string') return null;
  const key = role.trim().toLowerCase();
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(CANONICAL_MEMBER_ALIASES, key)
    ? CANONICAL_MEMBER_ALIASES[key]
    : null;
}

function normalizeRole(role) {
  if (typeof role !== 'string') return null;
  const key = role.trim().toLowerCase();
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(CANONICAL_MEMBER_ALIASES, key)
    ? CANONICAL_MEMBER_ALIASES[key]
    : key;
}

export const ALLOWED_DISPATCH_TASK_TYPES = Object.freeze([
  'dynamic_business',
  'fixed_approved_version_readonly'
]);

export const SEAT_DISPATCH_ALLOWLIST = Object.freeze({
  antigravity: Object.freeze({
    allowedTaskTypes: Object.freeze(['dynamic_business', 'fixed_approved_version_readonly']),
    allowPrivateData: false
  }),
  muse: Object.freeze({
    allowedTaskTypes: Object.freeze(['fixed_approved_version_readonly']),
    allowPrivateData: false
  })
});

/**
 * Deduplicate member list ensuring Muse & Karina ALWAYS count as ONE member (4F).
 */
export function countUniqueTeamMembers(memberRefs = []) {
  const unique = new Set();
  for (const ref of memberRefs) {
    const canonical = normalizeRole(typeof ref === 'string' ? ref : ref?.id || ref?.name);
    if (canonical) unique.add(canonical);
  }
  return {
    count: unique.size,
    members: [...unique]
  };
}

/**
 * Hard fail-closed guard: ONLY explicitly allowlisted known seats & task types may pass.
 * Rejects unknown/unregistered seats, Codex standby, unconnected seats, non-executor seats,
 * and out-of-scope task types (e.g. Muse/Karina restricted to fixed approved version read-only).
 */
export function assertSeatDispatchAllowed(seatId, taskType = 'dynamic_business') {
  const canonical = resolveKnownMemberRole(seatId);
  if (!canonical) {
    return {
      allowed: false,
      code: 'UNKNOWN_SEAT',
      reason: '未註冊或未知席位，禁止派工（fail-closed）'
    };
  }
  if (canonical === 'codex') {
    return {
      allowed: false,
      code: 'CODEX_STANDBY_DISPATCH_FORBIDDEN',
      reason: 'Codex 高階備援席位為「待命／未啟用」，未確認可用額度與接單權限，嚴禁派工觸發消耗'
    };
  }
  if (canonical === 'cursor' || canonical === 'gemini-helium' || canonical === 'grok-build') {
    return {
      allowed: false,
      code: 'UNCONNECTED_SEAT_DISPATCH_FORBIDDEN',
      reason: `${canonical} 目前為「未接入／未知」，無連線證據，不得派工或宣稱工作中`
    };
  }
  const policy = Object.prototype.hasOwnProperty.call(SEAT_DISPATCH_ALLOWLIST, canonical)
    ? SEAT_DISPATCH_ALLOWLIST[canonical]
    : null;
  if (!policy) {
    return {
      allowed: false,
      code: 'SEAT_NOT_AUTHORIZED_FOR_DISPATCH',
      reason: `${canonical} 非授權可派工執行席位，禁止派工`
    };
  }

  const normalizedTaskType = typeof taskType === 'string' ? taskType.trim().toLowerCase() : '';
  if (!ALLOWED_DISPATCH_TASK_TYPES.includes(normalizedTaskType)) {
    return {
      allowed: false,
      code: 'INVALID_TASK_TYPE',
      reason: `未在白名單內的任務類型（${normalizedTaskType || '空'}），禁止派工`
    };
  }
  if (!policy.allowedTaskTypes.includes(normalizedTaskType)) {
    return {
      allowed: false,
      code: 'SEAT_TASK_TYPE_FORBIDDEN',
      reason:
        canonical === 'muse'
          ? 'Muse／Karina 僅限固定核准版本唯讀查核（fixed_approved_version_readonly），禁止動態業務或任意任務'
          : `${canonical} 未授權執行任務類型 ${normalizedTaskType}`
    };
  }
  return {
    allowed: true,
    code: 'ALLOWED',
    canonicalSeat: canonical,
    taskType: normalizedTaskType,
    reason: '允許依正式白名單協議進入前置門禁評估（須經可信 ACK 與業務 START 證據才計入執行中）'
  };
}

/**
 * De-identify private project summaries so no credentials, tokens, emails, raw quota details,
 * or non-allowlisted URLs can ever leak into public Tower state.
 */
export function sanitizePrivateProjectSummary(rawSummary) {
  if (typeof rawSummary !== 'string' || !rawSummary.trim()) {
    return { ok: true, summary: null, rejectedReasons: [] };
  }
  const text = rawSummary.trim();
  const leaks = scanForSensitiveLeaks(text);
  const rejectedReasons = [];

  if (leaks.length > 0) {
    rejectedReasons.push(`偵測到禁止公開敏感資料（${leaks.join(', ')}）`);
  }
  if (/(?:私訊|私人對話|private chat|dm transcript|api[_\s-]?key|quota\s*detail|額度明細|\$\d+\.\d{2})/i.test(text)) {
    rejectedReasons.push('包含私人對話、憑證或額度明細，禁止公開');
  }
  if (EMAIL_RE.test(text)) {
    rejectedReasons.push('包含電子郵件位址，禁止公開');
  }
  EMAIL_RE.lastIndex = 0;

  const urls = text.match(ANY_URL_RE) || [];
  for (const u of urls) {
    if (!isAllowedPublicUrl(u)) {
      rejectedReasons.push(`包含非允許公開白名單 URL（${u.slice(0, 48)}）`);
    }
  }
  ANY_URL_RE.lastIndex = 0;

  if (rejectedReasons.length > 0) {
    return { ok: false, summary: null, rejectedReasons };
  }
  return { ok: true, summary: text.slice(0, 200), rejectedReasons: [] };
}

function hasFakeTelemetryAttempt(event) {
  if (!isPlainObject(event)) return [];
  const reasons = [];
  const payload = isPlainObject(event.payload) ? event.payload : event;
  const res = isPlainObject(payload.result) ? payload.result : {};

  if (
    payload.continuous_heartbeat_at !== undefined &&
    payload.continuous_heartbeat_at !== null
  ) {
    reasons.push('禁止於 GitHub 回報偽造持續心跳（continuous_heartbeat_at）');
  }
  if (
    payload.fake_heartbeat === true ||
    res.continuous_heartbeat_at != null ||
    res.live_heartbeat === true
  ) {
    reasons.push('禁止假心跳宣稱 24/7 在線');
  }
  if (
    typeof payload.quota_percent === 'number' ||
    typeof payload.quota_remaining === 'number' ||
    typeof res.quota_percent === 'number' ||
    typeof res.quota_remaining === 'number'
  ) {
    reasons.push('無官方 API 來源不得偽造代理數值額度');
  }
  if (
    payload.github_read_auto_wake === true ||
    res.github_read_auto_wake === true ||
    (String(payload.stage || payload.event_type || payload.status || '').toUpperCase() === 'GITHUB_READ' &&
      (payload.execution_mode === 'scheduled_unattended' || payload.auto_wake === true || res.auto_wake === true))
  ) {
    reasons.push('讀取真實 GitHub 資料不等於代理自動喚醒（auto_wake）');
  }
  return reasons;
}

/**
 * Deterministic P0 Real Relay Workbench Replay Engine.
 * Replays isolated events for a single task through:
 *   pending_ack -> acked -> in_progress (business START) -> [awaiting_approval] ->
 *   awaiting_review (DELIVERED) -> pass/fail (independent REVIEW) -> next_task
 */
export function evaluateWorkbenchTask(taskSpec, events = [], nowMs = Date.now(), options = {}) {
  const taskId = String(taskSpec?.task_id || taskSpec?.taskId || 'UNKNOWN').trim();
  const expectedExecutor = normalizeRole(taskSpec?.executor || taskSpec?.receiver);
  const expectedReviewer = normalizeRole(taskSpec?.reviewer || taskSpec?.dispatcher || 'dot');
  const expectedCoordinator = normalizeRole(taskSpec?.coordinator || taskSpec?.dispatcher || 'dot');
  const expectedNonce = typeof taskSpec?.nonce === 'string' && taskSpec.nonce.trim() ? taskSpec.nonce.trim() : null;
  const requiresSha = taskSpec?.requires_sha !== false;
  const dispatchedAt = isValidUtcIso(taskSpec?.dispatched_at) ? taskSpec.dispatched_at.trim() : null;
  const dispatchMs = dispatchedAt ? Date.parse(dispatchedAt) : NaN;
  const expiresAt = isValidUtcIso(taskSpec?.expires_at) ? taskSpec.expires_at.trim() : null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const sourceUrl = isAllowedPublicUrl(taskSpec?.source_url) ? taskSpec.source_url.trim() : null;

  // Reject dispatching to standby Codex or unconnected seat immediately
  const seatGuard = assertSeatDispatchAllowed(expectedExecutor);
  if (!seatGuard.allowed) {
    return {
      schemaVersion: WORKBENCH_SCHEMA_VERSION,
      taskId,
      executor: expectedExecutor || 'unknown',
      reviewer: expectedReviewer || 'unknown',
      stage: expectedExecutor === 'codex' ? 'standby' : 'unconnected',
      stageLabel: expectedExecutor === 'codex' ? '待命／未啟用' : '未接入／未知',
      dispatchBlocked: true,
      dispatchBlockReason: seatGuard.reason,
      businessStarted: false,
      businessCompleted: false,
      transportDoneOnly: false,
      autoWakeVerified: false,
      continuousHeartbeatAt: null,
      quotaStatus: 'unknown',
      observedAt: null,
      triggerMode: 'unknown',
      commitSha: null,
      sourceUrl,
      nextTaskReady: false,
      nextTaskId: null,
      rejectedEvents: [{ id: null, reason: seatGuard.reason }],
      counters: {
        duplicateIgnored: 0,
        expiredRejected: 0,
        wrongRoleRejected: 0,
        transportImpersonationRejected: 0,
        missingEvidenceRejected: 0,
        fakeTelemetryRejected: 0,
        untrustedRejected: 0
      },
      timeline: []
    };
  }

  const sortedEvents = [...(Array.isArray(events) ? events : [])].sort((a, b) => {
    const am = Date.parse(a?.created_at || '') || 0;
    const bm = Date.parse(b?.created_at || '') || 0;
    if (am !== bm) return am - bm;
    return (Number(a?.id) || 0) - (Number(b?.id) || 0);
  });

  const counters = {
    duplicateIgnored: 0,
    expiredRejected: 0,
    wrongRoleRejected: 0,
    transportImpersonationRejected: 0,
    missingEvidenceRejected: 0,
    fakeTelemetryRejected: 0,
    untrustedRejected: 0
  };
  const rejectedEvents = [];
  const timeline = [];
  const seenIds = new Set();
  const seenStageSignatures = new Set();

  let ackEvent = null;
  let startEvent = null;
  let approvalEvent = null;
  let approvalGranted = false;
  let deliveredEvent = null;
  let reviewEvent = null;
  let nextTaskEvent = null;
  let explicitBlocker = null;
  let transportCount = 0;
  let latestObservedAt = null;
  let latestTriggerMode = 'unknown';

  const reject = (ev, bucket, reason) => {
    if (bucket && Object.prototype.hasOwnProperty.call(counters, bucket)) {
      counters[bucket] += 1;
    }
    rejectedEvents.push({ id: ev?.id ?? null, stage: ev?.stage || ev?.status || null, reason });
  };

  for (const ev of sortedEvents) {
    if (!isPlainObject(ev)) {
      reject(ev, 'missingEvidenceRejected', '事件非有效物件');
      continue;
    }

    // 1. Deduplication by event/comment ID
    const evId = ev.id !== undefined && ev.id !== null ? String(ev.id) : null;
    if (evId && seenIds.has(evId)) {
      counters.duplicateIgnored += 1;
      continue;
    }
    if (evId) seenIds.add(evId);

    // 2. Trusted author check (when GitHub comment metadata is provided or enforced)
    if (ev.user !== undefined || options.requireTrustedAuthor !== false) {
      if (!isTrustedCommentAuthor(ev, options)) {
        reject(ev, 'untrustedRejected', '非受信任 GitHub 作者或缺少 author_association');
        continue;
      }
    }

    // 3. Leak & fake telemetry checks
    const leaks = scanForSensitiveLeaks(ev);
    if (leaks.length > 0) {
      reject(ev, 'fakeTelemetryRejected', `偵測到禁止公開敏感資料（${leaks.join(', ')}）`);
      continue;
    }
    const fakeReasons = hasFakeTelemetryAttempt(ev);
    if (fakeReasons.length > 0) {
      reject(ev, 'fakeTelemetryRejected', fakeReasons.join('；'));
      continue;
    }

    // 4. URL allowlist check if provided
    if (ev.html_url !== undefined && ev.html_url !== null && !isAllowedPublicUrl(ev.html_url)) {
      reject(ev, 'missingEvidenceRejected', '事件來源 URL 不在公開允許白名單範圍');
      continue;
    }

    // 5. Private summary safety check if provided
    if (ev.private_summary !== undefined && ev.private_summary !== null) {
      const priv = sanitizePrivateProjectSummary(ev.private_summary);
      if (!priv.ok) {
        reject(ev, 'fakeTelemetryRejected', priv.rejectedReasons.join('；'));
        continue;
      }
    }

    // 6. Task ID & Nonce & UTC timestamp validation
    const evTaskId = String(ev.task_id || '').trim();
    if (evTaskId && evTaskId.toUpperCase() !== taskId.toUpperCase()) {
      reject(ev, 'wrongRoleRejected', `task_id 不符（預期 ${taskId}）`);
      continue;
    }
    if (expectedNonce) {
      const evNonce = typeof ev.nonce === 'string' ? ev.nonce.trim() : '';
      if (evNonce !== expectedNonce) {
        reject(ev, 'missingEvidenceRejected', 'nonce 缺失或不符');
        continue;
      }
    }

    if (!isValidUtcIso(ev.created_at)) {
      reject(ev, 'missingEvidenceRejected', '事件缺少有效 UTC created_at');
      continue;
    }
    const evMs = Date.parse(ev.created_at.trim());
    if (evMs > nowMs) {
      reject(ev, 'expiredRejected', '事件時間晚於觀測基準（未來時間）');
      continue;
    }
    if (Number.isFinite(dispatchMs) && evMs < dispatchMs) {
      reject(ev, 'expiredRejected', '事件時間早於派工時間');
      continue;
    }
    if (Number.isFinite(expiresMs) && evMs > expiresMs) {
      reject(ev, 'expiredRejected', '事件已逾任務有效期限（過期拒收）');
      continue;
    }

    const rawType = String(ev.stage || ev.status || ev.event_type || '').trim().toUpperCase();
    const actor = normalizeRole(ev.actor || ev.sender);

    // 7. Transport-only events NEVER advance business stage or claim business success!
    if (TRANSPORT_ONLY_TYPES.has(rawType)) {
      transportCount += 1;
      const claimsBusiness =
        ev.business_completed === true ||
        ev.claims_business_success === true ||
        String(ev.verdict || '').toUpperCase() === 'PASS' ||
        ev.auto_wake === true;
      if (claimsBusiness) {
        reject(
          ev,
          'transportImpersonationRejected',
          `運輸事件（${rawType}）不得冒充業務成功、執行中或自動喚醒`
        );
      } else {
        timeline.push({
          stage: 'transport_only',
          rawType,
          actor: actor || 'system',
          at: ev.created_at.trim(),
          note: '僅運輸／讀取事件（不代表業務 ACK、START 或完成）'
        });
      }
      continue;
    }

    // 8. Stage-specific strict validation
    const execMode = typeof ev.execution_mode === 'string' ? ev.execution_mode.trim() : null;
    if (execMode && !ALLOWED_EXECUTION_MODES.includes(execMode)) {
      reject(ev, 'missingEvidenceRejected', `execution_mode 無效（${execMode}）`);
      continue;
    }

    if (rawType === 'ACK' || rawType === 'ACKED') {
      if (actor !== expectedExecutor) {
        reject(ev, 'wrongRoleRejected', `ACK 角色錯誤（預期 ${expectedExecutor}，收到 ${actor || '未知'}）`);
        continue;
      }
      if (ackEvent) {
        counters.duplicateIgnored += 1;
        continue;
      }
      ackEvent = {
        id: evId,
        actor,
        at: ev.created_at.trim(),
        executionMode: execMode || 'manual_github',
        sourceUrl: ev.html_url || sourceUrl
      };
      latestObservedAt = ev.created_at.trim();
      latestTriggerMode = ackEvent.executionMode;
      timeline.push({ stage: 'acked', actor, at: ackEvent.at, note: '收到可信 ACK（尚未有業務 START 證據）' });
      continue;
    }

    if (rawType === 'START' || rawType === 'STARTED' || rawType === 'BUSINESS_START') {
      if (actor !== expectedExecutor) {
        reject(ev, 'wrongRoleRejected', `業務 START 角色錯誤（預期 ${expectedExecutor}，收到 ${actor || '未知'}）`);
        continue;
      }
      if (!ackEvent) {
        reject(ev, 'missingEvidenceRejected', '缺少前置有效 ACK，不得直接進入業務 START');
        continue;
      }
      const evEvidence = isPlainObject(ev.evidence) ? ev.evidence : {};
      const hasBranch = typeof evEvidence.branch === 'string' && evEvidence.branch.trim().length > 0;
      const hasScope = typeof evEvidence.scope === 'string' && evEvidence.scope.trim().length > 0;
      const hasArtifact = typeof evEvidence.artifact_ref === 'string' && evEvidence.artifact_ref.trim().length > 0;
      const hasStartSha = typeof evEvidence.commit_sha === 'string' && SHA_RE.test(evEvidence.commit_sha.trim());
      if (!hasBranch && !hasScope && !hasArtifact && !hasStartSha) {
        reject(ev, 'missingEvidenceRejected', '業務 START 缺少可驗證開工證據（branch / scope / artifact_ref / commit_sha）');
        continue;
      }
      const startedAt = isValidUtcIso(ev.started_at) ? ev.started_at.trim() : ev.created_at.trim();
      const startedMs = Date.parse(startedAt);
      const ackMs = Date.parse(ackEvent.at);
      if (startedMs < ackMs || startedMs > evMs) {
        reject(ev, 'expiredRejected', '業務 START 時間序錯誤（必須介於 ACK 與事件寫入時間之間）');
        continue;
      }
      const sig = `START:${actor}:${startedAt}:${evEvidence.branch || evEvidence.commit_sha || ''}`;
      if (startEvent || seenStageSignatures.has(sig)) {
        counters.duplicateIgnored += 1;
        continue;
      }
      seenStageSignatures.add(sig);
      startEvent = {
        id: evId,
        actor,
        at: ev.created_at.trim(),
        startedAt,
        branch: hasBranch ? evEvidence.branch.trim() : null,
        scope: hasScope ? evEvidence.scope.trim() : null,
        artifactRef: hasArtifact ? evEvidence.artifact_ref.trim() : null,
        commitSha: hasStartSha ? evEvidence.commit_sha.trim() : null,
        executionMode: execMode || ackEvent.executionMode
      };
      latestObservedAt = ev.created_at.trim();
      latestTriggerMode = startEvent.executionMode;
      timeline.push({ stage: 'in_progress', actor, at: startEvent.at, note: '驗證業務 START 證據通過' });
      continue;
    }

    if (rawType === 'AWAITING_APPROVAL' || rawType === 'APPROVAL_REQUESTED') {
      if (actor !== expectedExecutor && actor !== expectedCoordinator) {
        reject(ev, 'wrongRoleRejected', `等待批准角色錯誤（收到 ${actor || '未知'}）`);
        continue;
      }
      approvalEvent = { id: evId, actor, at: ev.created_at.trim(), reason: String(ev.reason || '等待老闆授權批准') };
      approvalGranted = false;
      latestObservedAt = ev.created_at.trim();
      timeline.push({ stage: 'awaiting_approval', actor, at: approvalEvent.at, note: approvalEvent.reason });
      continue;
    }

    if (rawType === 'APPROVED' || rawType === 'APPROVAL_GRANTED') {
      if (actor !== 'boss' && actor !== expectedCoordinator) {
        reject(ev, 'wrongRoleRejected', `批准角色必須為老闆或指定協調窗口（收到 ${actor || '未知'}）`);
        continue;
      }
      approvalGranted = true;
      latestObservedAt = ev.created_at.trim();
      timeline.push({ stage: 'approved', actor, at: ev.created_at.trim(), note: '已取得正式授權批准' });
      continue;
    }

    if (rawType === 'BLOCKED') {
      explicitBlocker = {
        id: evId,
        actor: actor || 'unknown',
        at: ev.created_at.trim(),
        reason: String(ev.reason || '回報阻塞')
      };
      latestObservedAt = ev.created_at.trim();
      timeline.push({ stage: 'expired_or_blocked', actor: explicitBlocker.actor, at: explicitBlocker.at, note: explicitBlocker.reason });
      continue;
    }

    if (rawType === 'DELIVERED' || rawType === 'COMPLETED' || rawType === 'FAILED') {
      if (actor !== expectedExecutor) {
        reject(ev, 'wrongRoleRejected', `交付角色錯誤（預期 ${expectedExecutor}，收到 ${actor || '未知'}）`);
        continue;
      }
      if (!ackEvent || !startEvent) {
        reject(ev, 'missingEvidenceRejected', '缺少前置 ACK 或業務 START 證據，不得跳階宣稱交付');
        continue;
      }
      const res = isPlainObject(ev.result) ? ev.result : ev;
      const rawSha =
        res.final_deployed_sha || res.candidate_sha || res.commit_sha || res.sha || null;
      const validSha = typeof rawSha === 'string' && FULL_SHA_RE.test(rawSha.trim()) ? rawSha.trim() : null;
      const hasEvidenceSummary =
        (typeof res.evidence === 'string' && res.evidence.trim().length > 0) ||
        (Array.isArray(res.evidence_urls) && res.evidence_urls.some((u) => isAllowedPublicUrl(u)));
      const hasExecutedAt = isValidUtcIso(res.executed_at);
      if (!hasExecutedAt) {
        reject(ev, 'missingEvidenceRejected', '交付缺少有效 UTC executed_at');
        continue;
      }
      const execMs = Date.parse(res.executed_at.trim());
      if (execMs < Date.parse(startEvent.startedAt) || execMs > evMs) {
        reject(ev, 'expiredRejected', '交付 executed_at 時間序違反 [started_at, created_at]');
        continue;
      }
      if (requiresSha && !validSha) {
        reject(ev, 'missingEvidenceRejected', '交付缺少 40 碼完整 commit SHA');
        continue;
      }
      if (!validSha && !hasEvidenceSummary) {
        reject(ev, 'missingEvidenceRejected', '交付缺少完整 SHA 或可驗證證據');
        continue;
      }
      const sig = `DELIVERED:${actor}:${validSha || ''}:${res.executed_at.trim()}`;
      if (seenStageSignatures.has(sig)) {
        counters.duplicateIgnored += 1;
        continue;
      }
      seenStageSignatures.add(sig);
      const authorFailed = rawType === 'FAILED' || String(res.verdict || '').toUpperCase() === 'FAIL';
      deliveredEvent = {
        id: evId,
        actor,
        at: ev.created_at.trim(),
        executedAt: res.executed_at.trim(),
        sha: validSha,
        authorFailed,
        evidence: hasEvidenceSummary ? (typeof res.evidence === 'string' ? res.evidence.trim() : '公開證據連結') : null,
        executionMode: (typeof res.execution_mode === 'string' && ALLOWED_EXECUTION_MODES.includes(res.execution_mode.trim()))
          ? res.execution_mode.trim()
          : execMode || startEvent.executionMode,
        sourceUrl: ev.html_url || sourceUrl
      };
      // Reset prior review if a newer valid delivery round supersedes it
      reviewEvent = null;
      nextTaskEvent = null;
      latestObservedAt = ev.created_at.trim();
      latestTriggerMode = deliveredEvent.executionMode;
      timeline.push({
        stage: authorFailed ? 'fail' : 'awaiting_review',
        actor,
        at: deliveredEvent.at,
        note: authorFailed ? '作者回報執行失敗' : `作者已交付候選（${validSha ? validSha.slice(0, 7) : '證據交付'}），待獨立驗收`
      });
      continue;
    }

    if (rawType === 'REVIEW' || rawType === 'INDEPENDENT_REVIEW') {
      if (!actor || actor === expectedExecutor || (expectedReviewer && actor !== expectedReviewer && actor !== 'chatgpt')) {
        reject(
          ev,
          'wrongRoleRejected',
          `獨立驗收角色錯誤（不可由作者 ${expectedExecutor} 自審，預期 ${expectedReviewer}，收到 ${actor || '未知'}）`
        );
        continue;
      }
      if (!deliveredEvent) {
        reject(ev, 'missingEvidenceRejected', '尚未收到合法作者交付，不得提前判定獨立驗收');
        continue;
      }
      const res = isPlainObject(ev.result) ? ev.result : ev;
      const verdict = String(res.verdict || '').trim().toUpperCase();
      if (verdict !== 'PASS' && verdict !== 'FAIL') {
        reject(ev, 'missingEvidenceRejected', `獨立驗收 verdict 無效（僅允許 PASS / FAIL，收到 ${verdict || '空'}）`);
        continue;
      }
      const reviewedSha = typeof res.reviewed_sha === 'string' && SHA_RE.test(res.reviewed_sha.trim())
        ? res.reviewed_sha.trim().toLowerCase()
        : null;
      if (deliveredEvent.sha && (!reviewedSha || reviewedSha !== deliveredEvent.sha.toLowerCase())) {
        reject(ev, 'missingEvidenceRejected', '獨立驗收 reviewed_sha 缺失或與交付完整 SHA 不一致');
        continue;
      }
      if (evMs < Date.parse(deliveredEvent.at)) {
        reject(ev, 'expiredRejected', '獨立驗收時間早於交付時間');
        continue;
      }
      const sig = `REVIEW:${actor}:${verdict}:${reviewedSha || ''}`;
      if (seenStageSignatures.has(sig)) {
        counters.duplicateIgnored += 1;
        continue;
      }
      seenStageSignatures.add(sig);
      reviewEvent = {
        id: evId,
        actor,
        at: ev.created_at.trim(),
        verdict,
        reviewedSha: deliveredEvent.sha,
        sourceUrl: ev.html_url || sourceUrl
      };
      latestObservedAt = ev.created_at.trim();
      timeline.push({
        stage: verdict === 'PASS' ? 'pass' : 'fail',
        actor,
        at: reviewEvent.at,
        note: `獨立驗收 ${verdict}`
      });
      continue;
    }

    if (rawType === 'NEXT_TASK' || rawType === 'NEXT_TASK_DISPATCHED') {
      if (actor !== expectedCoordinator && actor !== 'boss') {
        reject(ev, 'wrongRoleRejected', `推進下一任務角色錯誤（預期 ${expectedCoordinator} 或 boss，收到 ${actor || '未知'}）`);
        continue;
      }
      if (!reviewEvent || reviewEvent.verdict !== 'PASS') {
        reject(ev, 'missingEvidenceRejected', '獨立驗收尚未 PASS，禁止推進下一任務');
        continue;
      }
      const nextId = typeof ev.next_task_id === 'string' ? ev.next_task_id.trim() : '';
      if (!nextId) {
        reject(ev, 'missingEvidenceRejected', '下一任務缺少 next_task_id');
        continue;
      }
      if (nextTaskEvent) {
        counters.duplicateIgnored += 1;
        continue;
      }
      nextTaskEvent = {
        id: evId,
        actor,
        at: ev.created_at.trim(),
        nextTaskId: nextId,
        sourceUrl: ev.html_url || sourceUrl
      };
      latestObservedAt = ev.created_at.trim();
      timeline.push({ stage: 'next_task', actor, at: nextTaskEvent.at, note: `已解鎖並派發下一任務 ${nextId}` });
      continue;
    }

    reject(ev, 'missingEvidenceRejected', `無法辨識的事件類型（${rawType || '空'}）`);
  }

  // Derive truthful business stage
  const isExpired =
    Number.isFinite(expiresMs) &&
    nowMs > expiresMs &&
    !(reviewEvent && reviewEvent.verdict === 'PASS');

  let stage = 'pending_ack';
  if (reviewEvent) {
    stage = reviewEvent.verdict === 'PASS' ? 'pass' : 'fail';
  } else if (deliveredEvent) {
    stage = deliveredEvent.authorFailed ? 'fail' : 'awaiting_review';
  } else if (isExpired || explicitBlocker) {
    stage = 'expired_or_blocked';
  } else if (approvalEvent && !approvalGranted) {
    stage = 'awaiting_approval';
  } else if (startEvent) {
    stage = 'in_progress';
  } else if (ackEvent) {
    stage = 'acked';
  } else {
    stage = 'pending_ack';
  }

  const stageMeta = WORKBENCH_STAGE_META[stage] || WORKBENCH_STAGE_META.pending_ack;
  const businessStarted = Boolean(startEvent);
  const businessCompleted = Boolean(reviewEvent && reviewEvent.verdict === 'PASS');
  const transportDoneOnly = transportCount > 0 && !ackEvent && !startEvent && !deliveredEvent && !reviewEvent;

  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    taskId,
    executor: expectedExecutor || 'unknown',
    reviewer: expectedReviewer || 'unknown',
    stage,
    stageLabel: stageMeta.label,
    dispatchBlocked: false,
    dispatchBlockReason: null,
    businessStarted,
    businessCompleted,
    transportDoneOnly,
    transportEventsCount: transportCount,
    autoWakeVerified: false, // GitHub read/comment never proves auto-wake without platform audit
    continuousHeartbeatAt: null,
    quotaStatus: 'unknown',
    observedAt: latestObservedAt,
    triggerMode: latestTriggerMode,
    commitSha: deliveredEvent?.sha || startEvent?.commitSha || null,
    sourceUrl,
    ackedAt: ackEvent?.at || null,
    startedAt: startEvent?.startedAt || null,
    deliveredAt: deliveredEvent?.at || null,
    reviewedAt: reviewEvent?.at || null,
    reviewVerdict: reviewEvent?.verdict || null,
    nextTaskReady: Boolean(reviewEvent && reviewEvent.verdict === 'PASS'),
    nextTaskId: nextTaskEvent?.nextTaskId || null,
    rejectedEvents,
    counters,
    timeline
  };
}

/**
 * Evaluate whether two consecutive harmless cross-agent tasks actually ran end-to-end
 * with isolated business artifacts + writeback evidence.
 * If not actually executed, STRICTLY returns `NOT RUN`.
 */
export function evaluateCrossAgentChain(taskRuns = []) {
  const validRuns = (Array.isArray(taskRuns) ? taskRuns : []).filter(
    (r) => r && typeof r === 'object' && r.stage === 'pass' && r.businessCompleted === true
  );

  if (validRuns.length < 2) {
    return {
      status: 'NOT RUN',
      executedCount: validRuns.length,
      crossAgentVerified: false,
      automatedWakeVerified: false,
      reason:
        validRuns.length === 0
          ? '尚未實際執行跨平台連續兩項無害任務自動接力（標記 NOT RUN，不假造完成）'
          : `僅有 ${validRuns.length} 項完成紀錄，未達連續兩項跨代理隔離產物與回寫證據門檻（標記 NOT RUN）`
    };
  }

  const [first, second] = validRuns;
  const distinctTasks = first.taskId && second.taskId && first.taskId !== second.taskId;
  const distinctExecutors = first.executor && second.executor && first.executor !== second.executor;
  const linkedNext = Boolean(first.nextTaskId && first.nextTaskId === second.taskId);
  const chronological =
    first.reviewedAt &&
    second.ackedAt &&
    Date.parse(second.ackedAt) >= Date.parse(first.reviewedAt);
  const hasArtifacts = Boolean(
    (first.commitSha || first.sourceUrl) && (second.commitSha || second.sourceUrl)
  );
  const automated =
    first.autoWakeVerified === true && second.autoWakeVerified === true;

  if (!distinctTasks || !distinctExecutors || !linkedNext || !chronological || !hasArtifacts) {
    return {
      status: 'FAIL',
      executedCount: validRuns.length,
      crossAgentVerified: false,
      automatedWakeVerified: false,
      reason: '兩項任務鏈路證據不完整（缺跨代理不同執行者、next_task_id 銜接、時間序或隔離產物證據）'
    };
  }

  return {
    status: automated ? 'PASS' : 'NOT RUN',
    executedCount: 2,
    crossAgentVerified: true,
    automatedWakeVerified: automated,
    reason: automated
      ? `已完成連續兩項跨代理任務（${first.taskId} → ${second.taskId}）與自動喚醒核驗`
      : `已完成兩項人工隔離鏈路重播（${first.taskId} → ${second.taskId}），但跨平台無人值守自動喚醒仍為 NOT RUN`
  };
}

/**
 * Resolve truthful workbench stage for a hydrated task without unconditionally
 * turning any `completed` or `CONDITIONAL_PASS` / historical record into formal `pass`.
 */
export function resolveWorkbenchTaskStage(t) {
  if (!t || typeof t !== 'object') return null;

  const bv = typeof t.businessVerdict === 'string' ? t.businessVerdict.trim().toUpperCase() : null;
  const ir = typeof t.independentReviewStatus === 'string' ? t.independentReviewStatus.trim().toUpperCase() : null;
  const acc = typeof t.acceptance === 'string' ? t.acceptance.trim() : '';
  const accUpper = acc.toUpperCase();

  // 1. Any explicit FAIL in state, business verdict, independent review, or acceptance MUST block release -> `fail`
  if (t.state === 'error' || bv === 'FAIL' || ir === 'FAIL' || accUpper === 'FAIL') {
    return {
      stage: 'fail',
      stageLabel: ir === 'FAIL' ? '獨立審查 FAIL' : 'FAIL',
      nextTaskReady: false
    };
  }

  // 2. Expired or blocked (including invalid/missing reports) NEVER become green
  if (t.state === 'expired' || t.state === 'blocked') {
    return {
      stage: 'expired_or_blocked',
      stageLabel: WORKBENCH_STAGE_META.expired_or_blocked.shortLabel,
      nextTaskReady: false
    };
  }

  // 3. Conditional pass is NEVER formal PASS and NEVER unlocks next task
  if (
    ir === 'CONDITIONAL_PASS' ||
    acc === '有條件通過' ||
    accUpper === 'CONDITIONAL_PASS' ||
    acc.includes('CONDITIONAL_PASS')
  ) {
    return {
      stage: 'awaiting_review',
      stageLabel: '有條件通過（非正式 PASS）',
      nextTaskReady: false
    };
  }

  // 4. Pre-completion active stages preserve their truthful stage
  if (t.state === 'pending_ack') {
    return { stage: 'pending_ack', stageLabel: WORKBENCH_STAGE_META.pending_ack.shortLabel, nextTaskReady: false };
  }
  if (t.state === 'acked') {
    return { stage: 'acked', stageLabel: WORKBENCH_STAGE_META.acked.shortLabel, nextTaskReady: false };
  }
  if (t.state === 'in_progress') {
    return { stage: 'in_progress', stageLabel: WORKBENCH_STAGE_META.in_progress.shortLabel, nextTaskReady: false };
  }
  if (t.state === 'awaiting_approval') {
    return { stage: 'awaiting_approval', stageLabel: WORKBENCH_STAGE_META.awaiting_approval.shortLabel, nextTaskReady: false };
  }
  if (t.state === 'awaiting_review') {
    return {
      stage: 'awaiting_review',
      stageLabel: bv === 'NOT RUN' ? '業務 NOT RUN（未放行）' : WORKBENCH_STAGE_META.awaiting_review.shortLabel,
      nextTaskReady: false
    };
  }

  // 5. Strict gate for `completed`: ONLY count as formal `pass` when BOTH business verdict AND independent review are explicitly PASS!
  //    Historical/unverified `completed` records remain preserved without inflating formal independent PASS count.
  if (t.state === 'completed') {
    if (bv === 'PASS' && ir === 'PASS') {
      return { stage: 'pass', stageLabel: WORKBENCH_STAGE_META.pass.shortLabel, nextTaskReady: true };
    }
    if (bv === 'NOT RUN' || ir === 'NOT RUN') {
      return { stage: 'awaiting_review', stageLabel: '審查 NOT RUN（未放行）', nextTaskReady: false };
    }
    return {
      stage: 'not_run',
      stageLabel: '歷史紀錄（非本輪獨立 PASS）',
      nextTaskReady: false,
      excludeFromFormalPass: true
    };
  }

  // Historical superseded / expired / legacy / closed_unverified stay in historical archive
  return null;
}

/**
 * Derive a public-safe workbench summary directly from hydrated real snapshot tasks & floors.
 */
export function buildWorkbenchSummary(tasks = [], floors = [], fetchedAtIso = null) {
  const stageCounts = {
    standby: 1, // Codex reserve standby seat
    unconnected: 1, // Cursor unconnected seat
    pending_ack: 0,
    acked: 0,
    in_progress: 0,
    awaiting_approval: 0,
    awaiting_review: 0,
    pass: 0,
    fail: 0,
    not_run: 2, // Two-round cross-platform auto relay + real Android device check
    expired_or_blocked: 0
  };

  for (const f of floors) {
    if (f.status === 'idle') stageCounts.standby += 1;
    else if (f.status === 'no_data') stageCounts.unconnected += 1;
  }

  const pipelineTasks = [];
  for (const t of tasks) {
    const resolved = resolveWorkbenchTaskStage(t);
    if (!resolved) continue;

    if (!resolved.excludeFromFormalPass) {
      stageCounts[resolved.stage] = (stageCounts[resolved.stage] || 0) + 1;
    }
    pipelineTasks.push({
      id: t.id,
      ownerName: t.ownerName || '未知',
      stage: resolved.stage,
      stageLabel: resolved.stageLabel,
      businessVerdict: t.businessVerdict || null,
      independentReviewStatus: t.independentReviewStatus || null,
      nextTaskReady: Boolean(resolved.nextTaskReady),
      sha: t.sha || null,
      triggerMode: t.receptionMode || 'unreceived',
      observedAt: t.updatedAt || null
    });
  }

  const rosterDedupe = countUniqueTeamMembers([
    ...floors.map((f) => f.id),
    ...AUXILIARY_OFFICE_SEATS.map((s) => s.id)
  ]);

  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    transportSuccessIsNotBusinessSuccess: true,
    githubReadIsNotAutoWake: true,
    codexStandbyDispatchBlocked: true,
    museKarinaSingleMember: true,
    uniqueMemberCount: rosterDedupe.count,
    twoRoundAutoRelayStatus: 'NOT RUN',
    twoRoundAutoRelayNote: '尚未實際執行跨平台連續兩項無害自動接力（標記 NOT RUN，不改正式隊列或部署）',
    realAndroidStatus: 'NOT RUN',
    stageCounts,
    pipelineTasks: pipelineTasks.slice(0, 12),
    updatedAt: fetchedAtIso
  };
}

export const DEFAULT_MIN_ENQUEUE_LEAD_SECONDS = 120;
export const MIN_ALLOWED_ENQUEUE_LEAD_SECONDS = 120;
export const MAX_REGISTRY_SNAPSHOT_AGE_SECONDS = 300;
export const DYNAMIC_GATE_ALLOWED_REPO = 'momentxd-byte/ai-team-tower';
export const DYNAMIC_GATE_ALLOWED_BRANCH = 'dev/tower-team-001';
export const DYNAMIC_GATE_FROZEN_MAIN_SHA = '0a289b3a883884ad2f5f2e2e48bac7a998c449cb';
export const DYNAMIC_GATE_ISSUE11_URL = 'https://github.com/momentxd-byte/ai-team-tower/issues/11';
export const DYNAMIC_GATE_ISSUE11_API_URL = 'https://api.github.com/repos/momentxd-byte/ai-team-tower/issues/11';
export const ALLOWED_REGISTRY_ADAPTERS = Object.freeze([
  'github_issue_registry_v1',
  'tower_control_plane_registry_v1'
]);

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const PUBLIC_ISSUE_OR_COMMENT_URL_RE =
  /^https:\/\/github\.com\/momentxd-byte\/ai-team-tower\/issues\/(\d+)(?:#issuecomment-(\d+))?$/;
const PUBLIC_ISSUE_COMMENT_URL_RE =
  /^https:\/\/github\.com\/momentxd-byte\/ai-team-tower\/issues\/(\d+)#issuecomment-(\d+)$/;
const STRICT_OFFSET_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const PRIVATE_DATA_OR_PATH_RE =
  /(?:https?:\/\/(?:drive|docs)\.google\.com\/|file:\/\/|(?:^|[\s"'(=])\/(?:home|Users|opt|etc|var)\/|[A-Za-z]:\\)/i;
const FORBIDDEN_DYNAMIC_SCOPE_ACTION_RE =
  /(?:\bdeploy(?:ment)?\b|部署|\bmerge\s+main\b|合併\s*main|\bforce[\s-]?push\b|強制推送|\btrading\b|line[\s-]?ai|work\/codex|\bnew\s+game\b|\bcreate\s+schedule\b|新增排程)/i;

const KNOWN_EXISTING_RECORD_STATES = new Set([
  'enqueued',
  'pending_ack',
  'acked',
  'in_progress',
  'awaiting_approval',
  'delivered',
  'awaiting_review',
  'pass',
  'completed',
  'fail',
  'not_run',
  'superseded',
  'expired',
  'aborted_before_enqueue'
]);

const PASSED_EXISTING_RECORD_STATES = new Set(['pass', 'completed']);

/**
 * Strictly parse an ISO-8601 timestamp with explicit UTC (`Z`) or `±HH:MM` offset,
 * rejecting missing timezone offsets and illegal calendar values (e.g. Feb 29 on non-leap year,
 * Feb 30, Apr 31, month 13, hour 24) that JS Date.parse silently rolls over.
 */
export function parseStrictOffsetIsoMs(value) {
  if (typeof value !== 'string') return NaN;
  const trimmed = value.trim();
  const m = STRICT_OFFSET_ISO_RE.exec(trimmed);
  if (!m) return NaN;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);

  if (month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return NaN;

  // Verify exact calendar date without silent Date rollover
  const calCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() !== month - 1 ||
    calCheck.getUTCDate() !== day
  ) {
    return NaN;
  }

  if (m[8] !== 'Z') {
    const offH = Number(m[10]);
    const offM = Number(m[11]);
    if (offH < 0 || offH > 14 || offM < 0 || offM > 59 || (offH === 14 && offM !== 0)) {
      return NaN;
    }
  }

  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) ? parsedMs : NaN;
}

function parsePublicEvidenceCommentUrl(url, expectedCommentId) {
  if (typeof url !== 'string' || !isAllowedPublicUrl(url)) return null;
  const trimmed = url.trim();
  const m = PUBLIC_ISSUE_COMMENT_URL_RE.exec(trimmed);
  if (!m) return null;
  const issueNumber = Number(m[1]);
  const commentId = Number(m[2]);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0 || !Number.isInteger(commentId) || commentId <= 0) {
    return null;
  }
  if (expectedCommentId !== undefined) {
    if (!Number.isInteger(expectedCommentId) || expectedCommentId !== commentId) {
      return null;
    }
  }
  return { url: trimmed, issueNumber, commentId };
}

/**
 * Pure fail-closed pre-dispatch enqueue / lead-time / expiry / registry / handover gate (R2 hardened).
 *
 * IMPORTANT BOUNDARY:
 * - Pure deterministic decision candidate ONLY: does NOT cryptographically authenticate caller identity
 *   (`callerIdentityAuthenticated: false`), does NOT wire a live adapter/executor (`adapterWired: false`,
 *   `executorWired: false`), does NOT claim atomic lease/fencing (`atomicLeaseClaimed: false`),
 *   and performs ZERO actual task dispatch (`actualDispatchPerformed: false`).
 * - Trusted clock (`options.nowAt` or `options.nowMs`) MUST be supplied explicitly by control-plane adapter;
 *   `candidate.now_at` can NEVER override it (and any conflict fails closed), and `preflight_done_at` is NEVER used as `now`.
 * - Authoritative registry adapter contract (`options.registry`) MUST be supplied explicitly; empty/unattested/malformed
 *   or duplicate/conflicting task_id records fail closed. ALL historical task_ids (including expired/aborted/fail)
 *   are permanently non-reusable.
 * - Dynamic dispatch gate allows ONLY verified `antigravity` on public `momentxd-byte/ai-team-tower` `dev/*` candidate branches;
 *   Muse/Karina fixed read-only checks stay strictly in their dedicated fixed flow and cannot enter this dynamic gate.
 * - Chained tasks require a UNIQUE matching authoritative registry record with matching 40-char SHA, non-self reviewer,
 *   authoritative dual-PASS, and matching public GitHub comment ID/URL.
 */
export function evaluateDynamicDispatchEnqueueGate(candidate, existingRecords, options = {}) {
  const failClosed = (decision, code, reason, extra = {}) => ({
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    pureDecisionOnly: true,
    callerIdentityAuthenticated: false,
    adapterWired: false,
    atomicLeaseClaimed: false,
    executorWired: false,
    actualDispatchPerformed: false,
    decision,
    code,
    allowEnqueue: false,
    taskStatus: 'NOT RUN',
    targetAiFault: false,
    nextTaskReady: false,
    reason,
    ...extra
  });

  if (options !== undefined && !isPlainObject(options)) {
    return failClosed('REJECT_NOT_RUN', 'INVALID_OPTIONS', 'options 必須為物件（fail-closed）');
  }
  const opts = options || {};

  // 1. Validate minLeadSeconds: default & floor 120s; callers may tighten >=120s, NEVER lower/0/negative/NaN
  let minLeadSeconds = DEFAULT_MIN_ENQUEUE_LEAD_SECONDS;
  if (opts.minLeadSeconds !== undefined) {
    if (
      typeof opts.minLeadSeconds !== 'number' ||
      !Number.isFinite(opts.minLeadSeconds) ||
      opts.minLeadSeconds < MIN_ALLOWED_ENQUEUE_LEAD_SECONDS
    ) {
      return failClosed(
        'REJECT_NOT_RUN',
        'INVALID_MIN_LEAD_SECONDS',
        `minLeadSeconds 必須為有限數值且不得低於安全下限 ${MIN_ALLOWED_ENQUEUE_LEAD_SECONDS} 秒（禁止降為 0、負值或 NaN）`
      );
    }
    minLeadSeconds = opts.minLeadSeconds;
  }
  const minLeadMs = minLeadSeconds * 1000;

  // 2. Trusted control-plane clock REQUIRED explicitly via options.nowAt / options.nowMs (NEVER defaulted to preflight or candidate.now_at)
  const hasOptNowAt = opts.nowAt !== undefined;
  const hasOptNowMs = opts.nowMs !== undefined;
  if (!hasOptNowAt && !hasOptNowMs) {
    return failClosed(
      'REJECT_NOT_RUN',
      'TRUSTED_NOW_MISSING',
      '缺少控制端明確傳入的可信時鐘（options.nowAt / options.nowMs），禁止以 preflight 或 caller 時間替代，一律 NOT RUN'
    );
  }
  let trustedNowMs = NaN;
  if (hasOptNowAt) {
    trustedNowMs = parseStrictOffsetIsoMs(opts.nowAt);
    if (!Number.isFinite(trustedNowMs)) {
      return failClosed('REJECT_NOT_RUN', 'TRUSTED_NOW_INVALID', 'options.nowAt 非有效時區／日曆 ISO 時間，不放行');
    }
  }
  if (hasOptNowMs) {
    if (typeof opts.nowMs !== 'number' || !Number.isFinite(opts.nowMs) || opts.nowMs <= 0) {
      return failClosed('REJECT_NOT_RUN', 'TRUSTED_NOW_INVALID', 'options.nowMs 非有效正有限毫秒數，不放行');
    }
    if (hasOptNowAt && trustedNowMs !== opts.nowMs) {
      return failClosed('REJECT_NOT_RUN', 'TRUSTED_NOW_CONFLICT', 'options.nowAt 與 options.nowMs 矛盾，不放行');
    }
    trustedNowMs = opts.nowMs;
  }

  // 3. Validate candidate structure, ID, scope, public Tower candidate target & privacy guard
  if (!isPlainObject(candidate)) {
    return failClosed('REJECT_NOT_RUN', 'INVALID_CANDIDATE', '派工候選非有效 JSON 物件，不放行');
  }

  const taskId = typeof candidate.task_id === 'string' ? candidate.task_id.trim() : '';
  if (!taskId || !TASK_ID_RE.test(taskId)) {
    return failClosed('REJECT_NOT_RUN', 'INVALID_OR_MISSING_TASK_ID', 'task_id 缺失或格式不合法，不放行');
  }

  const targetAgent = typeof candidate.target_agent === 'string' ? candidate.target_agent.trim() : '';
  const taskType = typeof candidate.task_type === 'string' ? candidate.task_type.trim().toLowerCase() : '';
  const scope = typeof candidate.scope === 'string' ? candidate.scope.trim() : '';

  if (!targetAgent || !taskType || !scope) {
    return failClosed(
      'REJECT_NOT_RUN',
      'MISSING_REQUIRED_SPEC',
      '缺少必填欄位（target_agent / task_type / scope），一律 NOT RUN 不放行'
    );
  }

  // 4. Strict dynamic gate seat & scope allowlist: ONLY verified Antigravity on public Tower dev/* candidate branch!
  //    Muse/Karina fixed read-only MUST stay in its dedicated fixed flow and can NEVER enter this dynamic gate.
  const canonicalTargetSeat = resolveKnownMemberRole(targetAgent);
  if (!canonicalTargetSeat) {
    return failClosed('REJECT_SEAT_OR_CAPABILITY_FORBIDDEN', 'UNKNOWN_SEAT', '未註冊或未知席位，禁止派工（fail-closed）');
  }
  if (canonicalTargetSeat === 'muse') {
    return failClosed(
      'REJECT_SEAT_OR_CAPABILITY_FORBIDDEN',
      'MUSE_FIXED_READONLY_ONLY_OUTSIDE_DYNAMIC_GATE',
      'Muse／Karina 固定唯讀查核僅走既有專用流程，禁止透過動態派工門禁（即使自報 fixed 類型）繞過'
    );
  }
  const seatGuard = assertSeatDispatchAllowed(targetAgent, taskType);
  if (!seatGuard.allowed) {
    return failClosed('REJECT_SEAT_OR_CAPABILITY_FORBIDDEN', seatGuard.code, seatGuard.reason);
  }
  if (canonicalTargetSeat !== 'antigravity' || taskType !== 'dynamic_business') {
    return failClosed(
      'REJECT_SEAT_OR_CAPABILITY_FORBIDDEN',
      'DYNAMIC_GATE_ANTIGRAVITY_ONLY',
      '本動態派工門禁目前僅允許已驗證 Antigravity 執行 dynamic_business'
    );
  }

  // Structured public Tower candidate binding (never trust free-text scope alone)
  const targetRepo = typeof candidate.target_repo === 'string' ? candidate.target_repo.trim() : '';
  const targetBranch = typeof candidate.target_branch === 'string' ? candidate.target_branch.trim() : '';
  const baseSha = typeof candidate.base_sha === 'string' ? candidate.base_sha.trim() : '';
  if (targetRepo !== DYNAMIC_GATE_ALLOWED_REPO) {
    return failClosed(
      'REJECT_PRIVACY_OR_SCOPE_FORBIDDEN',
      'TARGET_REPO_OUT_OF_SCOPE',
      `僅允許公開 Tower 倉庫（${DYNAMIC_GATE_ALLOWED_REPO}），拒絕非授權目標倉庫`
    );
  }
  if (targetBranch !== DYNAMIC_GATE_ALLOWED_BRANCH) {
    return failClosed(
      'REJECT_PRIVACY_OR_SCOPE_FORBIDDEN',
      'TARGET_BRANCH_FORBIDDEN',
      `動態派工僅限固定隔離候選分支（${DYNAMIC_GATE_ALLOWED_BRANCH}），嚴禁 main／其他分支`
    );
  }
  if (!FULL_SHA_RE.test(baseSha)) {
    return failClosed(
      'REJECT_NOT_RUN',
      'INVALID_OR_MISSING_BASE_SHA',
      '缺少完整 40 碼基準 base_sha，一律 NOT RUN 不放行'
    );
  }

  // Block explicit private-data flags, sensitive leaks, private Drive URLs, emails, local paths & forbidden actions
  if (
    candidate.private_data === true ||
    candidate.requires_private_access === true ||
    (candidate.private_url !== undefined && candidate.private_url !== null)
  ) {
    return failClosed(
      'REJECT_PRIVACY_OR_SCOPE_FORBIDDEN',
      'PRIVACY_OR_SCOPE_FORBIDDEN',
      '禁止於公開動態派工候選攜帶或請求私有資料存取'
    );
  }
  const candidateLeaks = scanForSensitiveLeaks(candidate);
  if (candidateLeaks.length > 0) {
    return failClosed(
      'REJECT_PRIVACY_OR_SCOPE_FORBIDDEN',
      'PRIVACY_OR_SCOPE_FORBIDDEN',
      `偵測到敏感資料（${candidateLeaks.join(', ')}），禁止放行`
    );
  }
  const serializedCandidate = JSON.stringify(candidate);
  EMAIL_RE.lastIndex = 0;
  const hasEmailLeak = EMAIL_RE.test(serializedCandidate);
  EMAIL_RE.lastIndex = 0;
  if (hasEmailLeak || PRIVATE_DATA_OR_PATH_RE.test(serializedCandidate)) {
    return failClosed(
      'REJECT_PRIVACY_OR_SCOPE_FORBIDDEN',
      'PRIVACY_OR_SCOPE_FORBIDDEN',
      '偵測到私有 Drive URL、電子郵件或本機檔案路徑，禁止放行'
    );
  }
  const scopeCheck = sanitizePrivateProjectSummary(scope);
  if (!scopeCheck.ok || !scopeCheck.summary || FORBIDDEN_DYNAMIC_SCOPE_ACTION_RE.test(scope)) {
    return failClosed(
      'REJECT_PRIVACY_OR_SCOPE_FORBIDDEN',
      'PRIVACY_OR_SCOPE_FORBIDDEN',
      `scope 含禁止動作或未通過公開安全檢核：${scopeCheck.rejectedReasons.join('；') || '越界操作（部署／改 main／跨專案等）'}`
    );
  }

  // Require real public Tower issue or issue-comment evidence URL (reject arbitrary root/other URLs)
  const rawEvidenceRef = typeof candidate.evidence_ref === 'string' ? candidate.evidence_ref.trim() : '';
  if (!isAllowedPublicUrl(rawEvidenceRef) || !PUBLIC_ISSUE_OR_COMMENT_URL_RE.test(rawEvidenceRef)) {
    return failClosed(
      'REJECT_NOT_RUN',
      'MISSING_OR_UNTRUSTED_EVIDENCE_REF',
      '缺少有效公開 Tower Issue／Comment 證據連結（禁止任意 URL），一律 NOT RUN 不放行'
    );
  }

  // 5. Explicit authoritative registry adapter contract REQUIRED (fail closed on missing/unattested/stale/mismatched HEAD)
  let maxSnapshotAgeSeconds = MAX_REGISTRY_SNAPSHOT_AGE_SECONDS;
  if (opts.maxSnapshotAgeSeconds !== undefined) {
    if (
      typeof opts.maxSnapshotAgeSeconds !== 'number' ||
      !Number.isFinite(opts.maxSnapshotAgeSeconds) ||
      opts.maxSnapshotAgeSeconds <= 0 ||
      opts.maxSnapshotAgeSeconds > MAX_REGISTRY_SNAPSHOT_AGE_SECONDS
    ) {
      return failClosed(
        'REJECT_UNTRUSTED_REGISTRY',
        'INVALID_MAX_SNAPSHOT_AGE_SECONDS',
        `maxSnapshotAgeSeconds 必須介於 (0, ${MAX_REGISTRY_SNAPSHOT_AGE_SECONDS}] 秒（禁止放寬超過 300 秒硬上限）`
      );
    }
    maxSnapshotAgeSeconds = opts.maxSnapshotAgeSeconds;
  }

  const regContract = opts.registry;
  if (!isPlainObject(regContract) || regContract.authoritative !== true || opts.existingRecordsTrusted === false) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'REGISTRY_CONTRACT_MISSING_OR_UNTRUSTED',
      '缺少控制端權威 registry adapter 契約（options.registry.authoritative !== true），採 fail-closed 拒收'
    );
  }
  const regAdapter = typeof regContract.adapter === 'string' ? regContract.adapter.trim() : '';
  if (!ALLOWED_REGISTRY_ADAPTERS.includes(regAdapter)) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'REGISTRY_ADAPTER_UNKNOWN',
      `未知或未在白名單內的 registry adapter（${regAdapter || '空'}），採 fail-closed 拒收`
    );
  }
  const regSnapshotMs = parseStrictOffsetIsoMs(regContract.snapshot_at);
  if (!Number.isFinite(regSnapshotMs) || regSnapshotMs > trustedNowMs) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'REGISTRY_SNAPSHOT_TIME_INVALID',
      'registry.snapshot_at 缺失、格式無效或晚於可信時鐘，採 fail-closed 拒收'
    );
  }
  const snapshotAgeMs = trustedNowMs - regSnapshotMs;
  if (snapshotAgeMs > maxSnapshotAgeSeconds * 1000) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'REGISTRY_SNAPSHOT_STALE',
      `registry 快照已過期（距可信時鐘 ${Math.floor(snapshotAgeMs / 1000)} 秒，超過硬上限 ${maxSnapshotAgeSeconds} 秒），採 fail-closed 拒收`,
      {
        snapshotAgeSeconds: Math.floor(snapshotAgeMs / 1000),
        maxSnapshotAgeSeconds
      }
    );
  }
  const regSourceUrl = typeof regContract.source_url === 'string' ? regContract.source_url.trim() : '';
  if (!isAllowedPublicUrl(regSourceUrl) || !PUBLIC_ISSUE_OR_COMMENT_URL_RE.test(regSourceUrl)) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'REGISTRY_SOURCE_URL_INVALID',
      'registry.source_url 非公開 Tower Issue 權威來源，採 fail-closed 拒收'
    );
  }

  // Require real verified branch HEADs from authoritative registry: exact dev/tower-team-001 HEAD == base_sha & main frozen!
  const branchHeads = regContract.branch_heads;
  if (!isPlainObject(branchHeads)) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'REGISTRY_BRANCH_HEADS_MISSING_OR_INVALID',
      'registry.branch_heads 缺失或非有效物件，無法核對遠端分支 HEAD，採 fail-closed 拒收'
    );
  }
  const authDevHeadSha =
    typeof branchHeads[DYNAMIC_GATE_ALLOWED_BRANCH] === 'string'
      ? branchHeads[DYNAMIC_GATE_ALLOWED_BRANCH].trim()
      : '';
  const authMainHeadSha =
    typeof branchHeads.main === 'string' ? branchHeads.main.trim() : '';
  if (!FULL_SHA_RE.test(authDevHeadSha) || !FULL_SHA_RE.test(authMainHeadSha)) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'REGISTRY_BRANCH_HEADS_MISSING_OR_INVALID',
      `registry.branch_heads 缺少完整 40 碼 ${DYNAMIC_GATE_ALLOWED_BRANCH} 或 main HEAD SHA，採 fail-closed 拒收`
    );
  }
  if (authMainHeadSha.toLowerCase() !== DYNAMIC_GATE_FROZEN_MAIN_SHA) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'MAIN_BRANCH_NOT_FROZEN',
      `main 分支 HEAD（${authMainHeadSha}）與凍結基準 ${DYNAMIC_GATE_FROZEN_MAIN_SHA} 不符，禁止放行`
    );
  }
  if (baseSha.toLowerCase() !== authDevHeadSha.toLowerCase()) {
    return failClosed(
      'REJECT_NOT_RUN',
      'BASE_SHA_HEAD_MISMATCH',
      `候選 base_sha（${baseSha}）與遠端 ${DYNAMIC_GATE_ALLOWED_BRANCH} 實際 HEAD（${authDevHeadSha}）不符，一律 NOT RUN 不放行`
    );
  }
  if (!Array.isArray(existingRecords)) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'EXISTING_RECORDS_MISSING_OR_UNTRUSTED',
      'existingRecords 缺失或非陣列，採 fail-closed 拒收'
    );
  }
  if (existingRecords.length === 0 && regContract.empty_registry_attested !== true) {
    return failClosed(
      'REJECT_UNTRUSTED_REGISTRY',
      'EMPTY_REGISTRY_UNATTESTED',
      '空 registry 陣列未具明確權威空表簽署（empty_registry_attested !== true），採 fail-closed 拒收'
    );
  }

  // Validate EVERY registry entry & enforce strict per-task_id uniqueness (rejects duplicate/contradictory pass+acked rows!)
  const authoritativeRecordById = new Map();
  for (let i = 0; i < existingRecords.length; i += 1) {
    const rec = existingRecords[i];
    if (!isPlainObject(rec)) {
      return failClosed(
        'REJECT_UNTRUSTED_REGISTRY',
        'EXISTING_RECORDS_MALFORMED',
        `existingRecords[${i}] 非有效物件，採 fail-closed 拒收`
      );
    }
    const recTaskId = typeof rec.task_id === 'string' ? rec.task_id.trim() : '';
    const recState = typeof rec.state === 'string' ? rec.state.trim().toLowerCase() : '';
    if (!recTaskId || !TASK_ID_RE.test(recTaskId) || !KNOWN_EXISTING_RECORD_STATES.has(recState)) {
      return failClosed(
        'REJECT_UNTRUSTED_REGISTRY',
        'EXISTING_RECORDS_MALFORMED',
        `existingRecords[${i}] 缺少有效 task_id 或合法 state，採 fail-closed 拒收`
      );
    }
    const key = recTaskId.toUpperCase();
    if (authoritativeRecordById.has(key)) {
      return failClosed(
        'REJECT_UNTRUSTED_REGISTRY',
        'REGISTRY_DUPLICATE_OR_CONFLICTING_TASK_ID',
        `權威 registry 含重複或矛盾 task_id（${recTaskId}：${authoritativeRecordById.get(key).state} vs ${recState}），採 fail-closed 拒收`
      );
    }
    authoritativeRecordById.set(key, { ...rec, task_id: recTaskId, state: recState });
  }

  // 6. Permanent task_id non-reuse: ANY historical record (including expired/aborted/fail/delivered/in_progress) blocks reuse!
  const canonicalTaskId = taskId.toUpperCase();
  if (authoritativeRecordById.has(canonicalTaskId)) {
    const existing = authoritativeRecordById.get(canonicalTaskId);
    return failClosed(
      'REJECT_DUPLICATE_OR_REUSED_TASK_ID',
      'TASK_ID_REUSE_FORBIDDEN',
      `task_id ${taskId} 已存在於歷史／佇列紀錄（狀態：${existing.state}），所有歷史 ID（含 expired/aborted/fail）皆禁止重用，重試須使用新 ID`,
      { conflictingState: existing.state }
    );
  }

  // 7. Strict authoritative previous baton verification (initial task requires explicit is_initial_task === true)
  const hasPrevBaton = candidate.previous_baton !== undefined && candidate.previous_baton !== null;
  if (!hasPrevBaton) {
    if (candidate.is_initial_task !== true) {
      return failClosed(
        'REJECT_MISSING_PREVIOUS_BATON',
        'MISSING_PREVIOUS_BATON_EVIDENCE',
        '非明確首件（is_initial_task !== true）且缺少獨立可信上一棒證據，禁止放行'
      );
    }
  } else {
    if (candidate.is_initial_task === true) {
      return failClosed(
        'REJECT_NOT_RUN',
        'CONTRADICTORY_DEPENDENCY_SPEC',
        '不可同時宣告 is_initial_task: true 與 previous_baton 相依'
      );
    }
    const prev = candidate.previous_baton;
    if (!isPlainObject(prev)) {
      return failClosed('REJECT_PREVIOUS_BATON', 'INVALID_PREVIOUS_BATON', 'previous_baton 非有效物件，禁止放行');
    }
    const prevTaskId = typeof prev.task_id === 'string' ? prev.task_id.trim() : '';
    if (!prevTaskId || !TASK_ID_RE.test(prevTaskId) || prevTaskId.toUpperCase() === canonicalTaskId) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'INVALID_PREVIOUS_BATON_TASK_ID',
        '上一棒 task_id 缺失、無效或與本任務重複，禁止放行'
      );
    }

    // Previous baton MUST exist as a UNIQUE authoritative record in existingRecords (caller literal claim alone is NEVER trusted!)
    const authPrev = authoritativeRecordById.get(prevTaskId.toUpperCase());
    if (!authPrev) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'PREVIOUS_BATON_NOT_IN_REGISTRY',
        `上一棒 ${prevTaskId} 不存在於權威 registry，禁止僅憑呼叫端字面宣告交棒`
      );
    }

    // Verify roles on BOTH authoritative registry record and candidate claim (non-self-review, known roles, exact match)
    const prevExecutor = resolveKnownMemberRole(prev.executor);
    const prevReviewer = resolveKnownMemberRole(prev.reviewer);
    const authExecutor = resolveKnownMemberRole(authPrev.executor);
    const authReviewer = resolveKnownMemberRole(authPrev.reviewer);
    if (!prevExecutor || !prevReviewer || !authExecutor || !authReviewer) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'PREVIOUS_BATON_INVALID_ROLES',
        '上一棒或權威紀錄缺少可信已知 executor／reviewer 角色，禁止交棒'
      );
    }
    if (prevExecutor === prevReviewer || authExecutor === authReviewer) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'PREVIOUS_BATON_SELF_REVIEW_FORBIDDEN',
        `上一棒禁止作者自審（executor === reviewer），禁止交棒`
      );
    }
    if (prevExecutor !== authExecutor || prevReviewer !== authReviewer) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'PREVIOUS_BATON_ROLE_MISMATCH',
        '上一棒宣告角色與權威 registry 紀錄不一致，禁止交棒'
      );
    }

    // Verify exact 40-char SHA match across delivered_sha, reviewed_sha, AND authoritative registry record
    const deliveredSha = typeof prev.delivered_sha === 'string' ? prev.delivered_sha.trim() : '';
    const reviewedSha = typeof prev.reviewed_sha === 'string' ? prev.reviewed_sha.trim() : '';
    const authDeliveredSha = typeof authPrev.delivered_sha === 'string' ? authPrev.delivered_sha.trim() : '';
    const authReviewedSha = typeof authPrev.reviewed_sha === 'string' ? authPrev.reviewed_sha.trim() : '';
    if (
      !FULL_SHA_RE.test(deliveredSha) ||
      !FULL_SHA_RE.test(reviewedSha) ||
      !FULL_SHA_RE.test(authDeliveredSha) ||
      !FULL_SHA_RE.test(authReviewedSha) ||
      deliveredSha.toLowerCase() !== reviewedSha.toLowerCase() ||
      deliveredSha.toLowerCase() !== authDeliveredSha.toLowerCase() ||
      reviewedSha.toLowerCase() !== authReviewedSha.toLowerCase()
    ) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'PREVIOUS_BATON_SHA_MISMATCH',
        '上一棒完整 40 碼 delivered_sha／reviewed_sha 與權威 registry 紀錄缺失或不一致，禁止交棒'
      );
    }

    // Verify real evidence identity (exact public GitHub issuecomment URL + matching positive integer comment ID on both)
    const prevEvidenceCheck = parsePublicEvidenceCommentUrl(prev.evidence_url, prev.evidence_comment_id);
    const authEvidenceCheck = parsePublicEvidenceCommentUrl(authPrev.evidence_url, authPrev.evidence_comment_id);
    if (
      !prevEvidenceCheck ||
      !authEvidenceCheck ||
      prevEvidenceCheck.commentId !== authEvidenceCheck.commentId ||
      prevEvidenceCheck.url !== authEvidenceCheck.url
    ) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'PREVIOUS_BATON_EVIDENCE_MISMATCH',
        '上一棒缺少可核對的公開 issuecomment 證據識別（URL 與 comment_id 須與權威 registry 完全一致），禁止交棒'
      );
    }

    // Verify dual-PASS on BOTH caller claim AND authoritative registry record (ACK != done, single/conditional PASS blocked)
    const prevResolved = resolveWorkbenchTaskStage({
      id: prevTaskId,
      state: prev.state,
      businessVerdict: prev.business_verdict,
      independentReviewStatus: prev.independent_review_status,
      acceptance: prev.acceptance || ''
    });
    const authResolved = resolveWorkbenchTaskStage({
      id: authPrev.task_id,
      state: PASSED_EXISTING_RECORD_STATES.has(authPrev.state) ? 'completed' : authPrev.state,
      businessVerdict: authPrev.business_verdict,
      independentReviewStatus: authPrev.independent_review_status,
      acceptance: authPrev.acceptance || ''
    });
    if (
      String(prev.state || '').trim().toLowerCase() !== 'completed' ||
      !PASSED_EXISTING_RECORD_STATES.has(authPrev.state) ||
      !prevResolved ||
      prevResolved.stage !== 'pass' ||
      prevResolved.nextTaskReady !== true ||
      !authResolved ||
      authResolved.stage !== 'pass' ||
      authResolved.nextTaskReady !== true
    ) {
      return failClosed(
        'REJECT_PREVIOUS_BATON',
        'PREVIOUS_BATON_NOT_DUAL_PASS',
        '上一棒或權威 registry 未達獨立雙 PASS（業務 PASS ＋ 獨立審查 PASS），ACK 或單方通過不得交棒',
        { previousStage: authResolved?.stage || prevResolved?.stage || 'unknown' }
      );
    }
  }

  // 8. Strict calendar-valid ISO-8601 UTC/offset parsing & chronology: wake <= preflight <= trustedNow < fire < expires
  const wakeMs = parseStrictOffsetIsoMs(candidate.wake_at);
  const preflightMs = parseStrictOffsetIsoMs(candidate.preflight_done_at);
  const fireMs = parseStrictOffsetIsoMs(candidate.scheduled_fire_at);
  const expiresMs = parseStrictOffsetIsoMs(candidate.expires_at);

  if (
    !Number.isFinite(wakeMs) ||
    !Number.isFinite(preflightMs) ||
    !Number.isFinite(fireMs) ||
    !Number.isFinite(expiresMs)
  ) {
    return failClosed(
      'REJECT_NOT_RUN',
      'INVALID_OR_MISSING_TIMESTAMP',
      '時間欄位缺失、無時區或為非法日曆日期，一律 NOT RUN 不放行'
    );
  }

  // Reject any caller-supplied candidate.now_at that is invalid or contradicts trusted control-plane clock
  if (candidate.now_at !== undefined) {
    const callerNowMs = parseStrictOffsetIsoMs(candidate.now_at);
    if (!Number.isFinite(callerNowMs)) {
      return failClosed('REJECT_NOT_RUN', 'INVALID_OR_MISSING_TIMESTAMP', 'candidate.now_at 格式無效，一律 NOT RUN');
    }
    if (callerNowMs !== trustedNowMs) {
      return failClosed(
        'REJECT_NOT_RUN',
        'CALLER_CLOCK_CONFLICT',
        'candidate.now_at 與控制端可信時鐘矛盾（不得以舊／自報 caller 時間覆蓋可信時鐘），一律 NOT RUN',
        {
          utcCallerNowAt: new Date(callerNowMs).toISOString(),
          utcTrustedNowAt: new Date(trustedNowMs).toISOString()
        }
      );
    }
  }

  if (wakeMs > preflightMs || preflightMs > trustedNowMs || fireMs >= expiresMs) {
    return failClosed(
      'REJECT_NOT_RUN',
      'INVERTED_TIME_WINDOW',
      '時間序違反 wake <= preflight <= trustedNow 且 fire < expires，一律 NOT RUN 不放行'
    );
  }

  // 9. Reject past scheduled slot or expired deadline based strictly on trustedNowMs (NOT RUN, targetAiFault: false)
  if (trustedNowMs >= expiresMs || trustedNowMs >= fireMs) {
    return failClosed(
      'REJECT_EXPIRED',
      trustedNowMs >= expiresMs ? 'PAST_EXPIRES_AT' : 'PAST_SCHEDULED_SLOT',
      '控制端可信時鐘已達或超過預定槽／有效期限，安全拒收（NOT RUN，非受派 AI 失敗）',
      {
        remainingToFireSeconds: Math.floor((fireMs - trustedNowMs) / 1000),
        remainingToExpirySeconds: Math.floor((expiresMs - trustedNowMs) / 1000),
        utcNowAt: new Date(trustedNowMs).toISOString(),
        utcScheduledFireAt: new Date(fireMs).toISOString(),
        utcExpiresAt: new Date(expiresMs).toISOString()
      }
    );
  }

  // 10. Enforce safety lead-time floor (default >= 120s; e.g. 4s left aborts safely as NOT RUN, targetAiFault: false)
  const remainingLeadMs = fireMs - trustedNowMs;
  if (remainingLeadMs < minLeadMs) {
    return failClosed(
      'ABORT_INSUFFICIENT_LEAD_TIME',
      'INSUFFICIENT_LEAD_TIME',
      `距預定槽僅剩 ${Math.floor(remainingLeadMs / 1000)} 秒（低於安全提前量 ${minLeadSeconds} 秒），安全放棄入隊（NOT RUN，非受派 AI 失敗）`,
      {
        minLeadSeconds,
        remainingToFireSeconds: Math.floor(remainingLeadMs / 1000),
        remainingToExpirySeconds: Math.floor((expiresMs - trustedNowMs) / 1000),
        utcWakeAt: new Date(wakeMs).toISOString(),
        utcPreflightDoneAt: new Date(preflightMs).toISOString(),
        utcNowAt: new Date(trustedNowMs).toISOString(),
        utcScheduledFireAt: new Date(fireMs).toISOString(),
        utcExpiresAt: new Date(expiresMs).toISOString()
      }
    );
  }

  return {
    schemaVersion: WORKBENCH_SCHEMA_VERSION,
    pureDecisionOnly: true,
    callerIdentityAuthenticated: false,
    adapterWired: false,
    atomicLeaseClaimed: false,
    executorWired: false,
    actualDispatchPerformed: false,
    decision: 'ALLOW_ENQUEUE',
    code: 'ENQUEUE_ALLOWED',
    allowEnqueue: true,
    taskStatus: 'READY_TO_ENQUEUE',
    targetAiFault: false,
    nextTaskReady: true,
    taskId,
    canonicalSeat: seatGuard.canonicalSeat,
    taskType: seatGuard.taskType,
    targetRepo,
    targetBranch,
    baseSha,
    registryAdapter: regAdapter,
    minLeadSeconds,
    remainingToFireSeconds: Math.floor(remainingLeadMs / 1000),
    remainingToExpirySeconds: Math.floor((expiresMs - trustedNowMs) / 1000),
    utcWakeAt: new Date(wakeMs).toISOString(),
    utcPreflightDoneAt: new Date(preflightMs).toISOString(),
    utcNowAt: new Date(trustedNowMs).toISOString(),
    utcScheduledFireAt: new Date(fireMs).toISOString(),
    utcExpiresAt: new Date(expiresMs).toISOString()
  };
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

/**
 * Pure zero-dependency FIPS 180-4 SHA-256 (UTF-8 -> lowercase 64-char hex),
 * compatible identically with browser PWA and Node.js without `node:crypto`.
 */
export function sha256HexUtf8(input) {
  const bytes = new TextEncoder().encode(typeof input === 'string' ? input : '');
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

/**
 * Fixed independently audited public Issue #11 evidence registry descriptors.
 * - Pins exact raw body SHA-256 digest + exact created_at & updated_at verified from real GitHub GET.
 * - Includes historical FAIL (`8266770086` / `DYNAMIC-DISPATCH-02-R1`) so its task_id is permanently reserved/non-reusable.
 * - Any edit (including token-preserving revocation/append), missing/changed timestamp, or caller-spoofed digest fails closed.
 */
export const VERIFIED_ISSUE11_REGISTRY_SPEC = Object.freeze([
  Object.freeze({
    commentId: 8266680422,
    taskId: 'DYNAMIC-DISPATCH-01',
    state: 'pass',
    scope: 'read_only_research_and_synthetic_prototype_audit_only',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    businessVerdict: 'PASS',
    independentReviewStatus: 'PASS',
    expectedSha: '60ea43a1f837d5e3c0a695e48485d035e42e668b',
    expectedCreatedAt: '2026-12-31T22:12:28.000Z',
    expectedUpdatedAt: '2026-12-31T22:12:28.000Z',
    expectedBodySha256: '92c3ecea8a9647190c47236c68823fd627a51db997b4b7b955913939d37c3521',
    requiredBodyTokens: Object.freeze([
      'DYNAMIC-DISPATCH-01-RESULT',
      '60ea43a1f837d5e3c0a695e48485d035e42e668b',
      'PASS'
    ])
  }),
  Object.freeze({
    commentId: 8266770086,
    taskId: 'DYNAMIC-DISPATCH-02-R1',
    state: 'fail',
    scope: 'pure_enqueue_gate_candidate_r1_failed_review',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    businessVerdict: 'FAIL',
    independentReviewStatus: 'FAIL',
    expectedSha: '85c50ae6374dc268a1ac49ed6aca0461a1ad69e2',
    expectedCreatedAt: '2026-12-31T22:17:19.000Z',
    expectedUpdatedAt: '2026-12-31T22:17:19.000Z',
    expectedBodySha256: '1c4dbafc83b9601e2630b6c5c6a61d1f7666cc2d763b97ced98822c8fe6940cf',
    requiredBodyTokens: Object.freeze([
      'DYNAMIC-DISPATCH-02-R1',
      '85c50ae6374dc268a1ac49ed6aca0461a1ad69e2',
      'FAIL'
    ])
  }),
  Object.freeze({
    commentId: 8266879527,
    taskId: 'DYNAMIC-DISPATCH-02-R2',
    state: 'pass',
    scope: 'pure_enqueue_gate_candidate_and_unit_tests_only',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    businessVerdict: 'PASS',
    independentReviewStatus: 'PASS',
    expectedSha: '7ee65bfb2317ccb0fe3e889f14e29ac6223a9348',
    expectedCreatedAt: '2026-12-31T22:23:28.000Z',
    expectedUpdatedAt: '2026-12-31T22:23:28.000Z',
    expectedBodySha256: 'fcf9964bdb866ca2b5df335ee9c8a6d2bbcb0d6436ce581958f09f9e60b24e44',
    requiredBodyTokens: Object.freeze([
      'DYNAMIC-DISPATCH-02-R2',
      '7ee65bfb2317ccb0fe3e889f14e29ac6223a9348',
      'PASS'
    ])
  }),
  Object.freeze({
    commentId: 8266963182,
    taskId: 'DYNAMIC-DISPATCH-03',
    state: 'pass',
    scope: 'read_only_registry_source_audit_only',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    businessVerdict: 'PASS',
    independentReviewStatus: 'PASS',
    expectedSha: '7ee65bfb2317ccb0fe3e889f14e29ac6223a9348',
    expectedCreatedAt: '2026-12-31T22:28:11.000Z',
    expectedUpdatedAt: '2026-12-31T22:28:11.000Z',
    expectedBodySha256: '8e37d7ab59110e08192152b0c55a17b2b8aec1cad0c532d782825c9e403fc829',
    requiredBodyTokens: Object.freeze([
      'DYNAMIC-DISPATCH-03-RESULT',
      '7ee65bfb2317ccb0fe3e889f14e29ac6223a9348',
      'PASS'
    ])
  })
]);

const GITHUB_PUBLIC_API_ROOT = `https://api.github.com/repos/${DYNAMIC_GATE_ALLOWED_REPO}`;

/**
 * Pure fail-closed read-only registry snapshot builder from real GitHub branch & comment payloads.
 * - Verifies exact dev/tower-team-001 HEAD SHA, frozen main SHA, and all 4 fixed public Issue #11 comments
 *   by computing exact SHA-256 over `raw.body` (NEVER trusting caller-supplied digests) and enforcing
 *   exact pinned `created_at` & required `updated_at` (no fallback).
 * - Preserves historical FAIL (`8266770086`) so its task_id remains permanently non-reusable.
 * - Never trusts caller-supplied JSON claims as authority, never executes comment text,
 *   and explicitly records shared-GitHub-account caveat (cannot cryptographically authenticate individual AI identity).
 */
export function buildReadOnlyGitHubRegistrySnapshot({
  devBranchPayload,
  mainBranchPayload,
  comments,
  fetchedAtIso
} = {}) {
  const failAdapter = (code, reason) => ({
    ok: false,
    code,
    reason,
    pureReadOnlyAdapter: true,
    callerIdentityAuthenticated: false,
    sharedGithubAccountCaveat: '共用 GitHub 帳號（momentxd-byte）不等於各 AI 獨立身分認證',
    atomicLeaseClaimed: false,
    executorWired: false,
    actualDispatchPerformed: false,
    registryContract: null,
    records: null
  });

  const fetchedMs = parseStrictOffsetIsoMs(fetchedAtIso);
  if (!Number.isFinite(fetchedMs)) {
    return failAdapter('INVALID_FETCHED_AT', 'fetchedAtIso 缺失或非有效時區／日曆 ISO 時間，採 fail-closed 拒收');
  }
  const utcFetchedAt = new Date(fetchedMs).toISOString();

  // 1. Validate dev/tower-team-001 & frozen main branch HEAD payloads
  if (!isPlainObject(devBranchPayload) || devBranchPayload.name !== DYNAMIC_GATE_ALLOWED_BRANCH) {
    return failAdapter('INVALID_DEV_BRANCH_PAYLOAD', `devBranchPayload 缺失或分支名稱非 ${DYNAMIC_GATE_ALLOWED_BRANCH}`);
  }
  const devHeadSha = typeof devBranchPayload?.commit?.sha === 'string' ? devBranchPayload.commit.sha.trim() : '';
  if (!FULL_SHA_RE.test(devHeadSha)) {
    return failAdapter('INVALID_DEV_HEAD_SHA', `${DYNAMIC_GATE_ALLOWED_BRANCH} 缺少完整 40 碼 HEAD SHA`);
  }

  if (!isPlainObject(mainBranchPayload) || mainBranchPayload.name !== 'main') {
    return failAdapter('INVALID_MAIN_BRANCH_PAYLOAD', 'mainBranchPayload 缺失或分支名稱非 main');
  }
  const mainHeadSha = typeof mainBranchPayload?.commit?.sha === 'string' ? mainBranchPayload.commit.sha.trim() : '';
  if (!FULL_SHA_RE.test(mainHeadSha)) {
    return failAdapter('INVALID_MAIN_HEAD_SHA', 'main 分支缺少完整 40 碼 HEAD SHA');
  }
  if (mainHeadSha.toLowerCase() !== DYNAMIC_GATE_FROZEN_MAIN_SHA) {
    return failAdapter(
      'MAIN_BRANCH_NOT_FROZEN',
      `main 分支 HEAD（${mainHeadSha}）與凍結基準 ${DYNAMIC_GATE_FROZEN_MAIN_SHA} 不符`
    );
  }

  // 2. Validate raw GitHub comments strictly against fixed audited Issue #11 descriptors (fail closed on missing/tampered/duplicate)
  if (!Array.isArray(comments)) {
    return failAdapter('COMMENTS_MISSING_OR_INVALID', 'comments 必須為陣列，採 fail-closed 拒收');
  }
  const commentById = new Map();
  for (const c of comments) {
    if (!isPlainObject(c) || !Number.isInteger(c.id) || c.id <= 0) {
      return failAdapter('COMMENT_MALFORMED', '留言項目非有效物件或缺少正整數 id');
    }
    if (commentById.has(c.id)) {
      return failAdapter('DUPLICATE_COMMENT_ID', `偵測到重複留言 ID（${c.id}），採 fail-closed 拒收`);
    }
    commentById.set(c.id, c);
  }

  const records = [];
  for (const spec of VERIFIED_ISSUE11_REGISTRY_SPEC) {
    const raw = commentById.get(spec.commentId);
    if (!raw) {
      return failAdapter(
        'MISSING_REQUIRED_VERIFIED_COMMENT',
        `缺少必要獨立驗收留言 #${spec.commentId}（${spec.taskId}），採 fail-closed 拒收`
      );
    }

    const expectedHtmlUrl = `${DYNAMIC_GATE_ISSUE11_URL}#issuecomment-${spec.commentId}`;
    const rawHtmlUrl = typeof raw.html_url === 'string' ? raw.html_url.trim() : '';
    const rawIssueUrl = typeof raw.issue_url === 'string' ? raw.issue_url.trim() : '';
    if (rawHtmlUrl !== expectedHtmlUrl || !isAllowedPublicUrl(rawHtmlUrl)) {
      return failAdapter('COMMENT_URL_MISMATCH', `留言 #${spec.commentId} html_url 與公開 Issue #11 不符`);
    }
    if (rawIssueUrl !== DYNAMIC_GATE_ISSUE11_API_URL) {
      return failAdapter('COMMENT_ISSUE_URL_MISMATCH', `留言 #${spec.commentId} issue_url 非公開 Tower Issue #11`);
    }
    if (!isTrustedCommentAuthor(raw)) {
      return failAdapter(
        'UNTRUSTED_COMMENT_AUTHOR',
        `留言 #${spec.commentId} 缺少受信任公開作者帳號或 author_association`
      );
    }

    // Both created_at and updated_at are STRICTLY REQUIRED (no fallback!) and MUST exactly match pinned verified timestamps
    if (typeof raw.created_at !== 'string' || typeof raw.updated_at !== 'string') {
      return failAdapter(
        'COMMENT_TIMESTAMP_MISSING',
        `留言 #${spec.commentId} 缺少必填 created_at 或 updated_at（禁止缺欄回退），採 fail-closed 拒收`
      );
    }
    const createdMs = parseStrictOffsetIsoMs(raw.created_at);
    const updatedMs = parseStrictOffsetIsoMs(raw.updated_at);
    if (!Number.isFinite(createdMs) || !Number.isFinite(updatedMs) || createdMs > updatedMs || updatedMs > fetchedMs) {
      return failAdapter(
        'INVALID_COMMENT_TIMESTAMPS',
        `留言 #${spec.commentId} created_at／updated_at 無效或晚於觀測時間`
      );
    }
    const createdUtc = new Date(createdMs).toISOString();
    const updatedUtc = new Date(updatedMs).toISOString();
    if (createdUtc !== spec.expectedCreatedAt || updatedUtc !== spec.expectedUpdatedAt) {
      return failAdapter(
        'COMMENT_TIMESTAMP_MISMATCH',
        `留言 #${spec.commentId} created_at／updated_at 與固定核對基準不符（偵測到時間改動），採 fail-closed 拒收`
      );
    }

    const body = typeof raw.body === 'string' ? raw.body : '';
    if (!body.trim()) {
      return failAdapter('EMPTY_COMMENT_BODY', `留言 #${spec.commentId} 內容為空`);
    }
    if (scanForSensitiveLeaks(body).length > 0) {
      return failAdapter('COMMENT_SENSITIVE_LEAK', `留言 #${spec.commentId} 含禁止公開敏感模式`);
    }

    // Compute exact SHA-256 over raw.body directly (NEVER trust any caller-provided digest field)
    const computedBodySha256 = sha256HexUtf8(body);
    if (computedBodySha256 !== spec.expectedBodySha256) {
      return failAdapter(
        'COMMENT_BODY_DIGEST_MISMATCH',
        `留言 #${spec.commentId}（${spec.taskId}）原始內容 SHA-256 不符（偵測到改動／追加撤銷／錯 digest），採 fail-closed 拒收`
      );
    }
    for (const token of spec.requiredBodyTokens) {
      if (!body.includes(token)) {
        return failAdapter(
          'COMMENT_CONTENT_TAMPERED_OR_MISMATCH',
          `留言 #${spec.commentId}（${spec.taskId}）缺少必要核對證據標記（${token}），採 fail-closed 拒收`
        );
      }
    }

    const appSlug =
      typeof raw?.performed_via_github_app?.slug === 'string'
        ? raw.performed_via_github_app.slug.trim().toLowerCase()
        : null;

    records.push({
      task_id: spec.taskId,
      state: spec.state,
      scope: spec.scope,
      executor: spec.executor,
      reviewer: spec.reviewer,
      business_verdict: spec.businessVerdict,
      independent_review_status: spec.independentReviewStatus,
      delivered_sha: spec.expectedSha,
      reviewed_sha: spec.expectedSha,
      evidence_comment_id: spec.commentId,
      evidence_url: expectedHtmlUrl,
      evidence_body_sha256: computedBodySha256,
      github_created_at: createdUtc,
      github_updated_at: updatedUtc,
      github_author_association: String(raw.author_association).trim().toUpperCase(),
      github_app_slug: appSlug,
      shared_account_caveat: true
    });
  }

  return {
    ok: true,
    code: 'REGISTRY_SNAPSHOT_BUILT',
    reason: '已從公開 GitHub 分支與 4 則固定獨立驗收留言（含精確 SHA-256 與時間核對）建構唯讀去敏 registry 快照（不含原子租約／不執行派工）',
    pureReadOnlyAdapter: true,
    callerIdentityAuthenticated: false,
    sharedGithubAccountCaveat: '共用 GitHub 帳號（momentxd-byte）不等於各 AI 獨立身分認證',
    atomicLeaseClaimed: false,
    executorWired: false,
    actualDispatchPerformed: false,
    registryContract: {
      authoritative: true,
      adapter: 'github_issue_registry_v1',
      snapshot_at: utcFetchedAt,
      source_url: DYNAMIC_GATE_ISSUE11_URL,
      branch_heads: {
        [DYNAMIC_GATE_ALLOWED_BRANCH]: devHeadSha,
        main: mainHeadSha
      }
    },
    records
  };
}

/**
 * Read-only GitHub GET adapter candidate for public `momentxd-byte/ai-team-tower` Issue #11 & fixed branches.
 * - Executes ONLY hardcoded public GET requests (zero writes, zero auth tokens, zero comment execution).
 * - Requires explicit trusted control-plane `nowAt` ISO timestamp.
 */
export async function fetchReadOnlyGitHubRegistrySnapshot({ fetchImpl, nowAt } = {}) {
  const fetchedMs = parseStrictOffsetIsoMs(nowAt);
  if (!Number.isFinite(fetchedMs)) {
    return {
      ok: false,
      code: 'INVALID_TRUSTED_NOW',
      reason: '缺少控制端可信 UTC 時間 nowAt，拒絕執行唯讀 registry 讀取',
      pureReadOnlyAdapter: true,
      callerIdentityAuthenticated: false,
      atomicLeaseClaimed: false,
      executorWired: false,
      actualDispatchPerformed: false,
      registryContract: null,
      records: null
    };
  }

  const fetcher = fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (typeof fetcher !== 'function') {
    return {
      ok: false,
      code: 'FETCH_UNAVAILABLE',
      reason: '無可用 fetch 實作，採 fail-closed 拒收',
      pureReadOnlyAdapter: true,
      callerIdentityAuthenticated: false,
      atomicLeaseClaimed: false,
      executorWired: false,
      actualDispatchPerformed: false,
      registryContract: null,
      records: null
    };
  }

  const getPublicJson = async (url) => {
    const res = await fetcher(url, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json' }
    });
    if (!res || !res.ok) {
      throw new Error(`HTTP_${res?.status ?? 'ERR'}_${url}`);
    }
    return res.json();
  };

  try {
    const devBranchUrl = `${GITHUB_PUBLIC_API_ROOT}/branches/${DYNAMIC_GATE_ALLOWED_BRANCH}`;
    const mainBranchUrl = `${GITHUB_PUBLIC_API_ROOT}/branches/main`;
    const commentUrls = VERIFIED_ISSUE11_REGISTRY_SPEC.map(
      (s) => `${GITHUB_PUBLIC_API_ROOT}/issues/comments/${s.commentId}`
    );

    const [devBranchPayload, mainBranchPayload, ...comments] = await Promise.all([
      getPublicJson(devBranchUrl),
      getPublicJson(mainBranchUrl),
      ...commentUrls.map((u) => getPublicJson(u))
    ]);

    return buildReadOnlyGitHubRegistrySnapshot({
      devBranchPayload,
      mainBranchPayload,
      comments,
      fetchedAtIso: new Date(fetchedMs).toISOString()
    });
  } catch (err) {
    return {
      ok: false,
      code: 'GITHUB_READ_FAILED',
      reason: `公開 GitHub 唯讀 GET 失敗（${err?.message || 'unknown'}），採 fail-closed 拒收`,
      pureReadOnlyAdapter: true,
      callerIdentityAuthenticated: false,
      atomicLeaseClaimed: false,
      executorWired: false,
      actualDispatchPerformed: false,
      registryContract: null,
      records: null
    };
  }
}



