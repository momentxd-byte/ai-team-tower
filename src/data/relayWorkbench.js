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

function normalizeRole(role) {
  if (typeof role !== 'string') return null;
  const key = role.trim().toLowerCase();
  return CANONICAL_MEMBER_ALIASES[key] || key || null;
}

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
 * Hard guard: Codex standby seat & unconnected seats CANNOT receive task dispatch.
 */
export function assertSeatDispatchAllowed(seatId) {
  const canonical = normalizeRole(seatId);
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
  if (!canonical) {
    return {
      allowed: false,
      code: 'UNKNOWN_SEAT',
      reason: '未知席位，禁止派工'
    };
  }
  return {
    allowed: true,
    code: 'ALLOWED',
    reason: '允許依正式協議派工（須經可信 ACK 與業務 START 證據才計入執行中）'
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
