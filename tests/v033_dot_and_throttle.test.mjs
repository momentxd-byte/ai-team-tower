import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DOT_MONITOR_COMMENT_ID,
  DOT_MONITOR_ISSUE_NUMBER,
  evaluateDotMonitorReport,
  parseTowerMonitorV1Block
} from '../src/data/dotMonitor.js';
import { evaluateRelayIssue } from '../src/data/relayLifecycle.js';
import { evaluateStallStatus, computeTowerSummary } from '../src/data/statusRules.js';
import { formatGitHubRateQuota } from '../src/data/quotaRegistry.js';
import {
  computeAdaptivePollPlan,
  evaluateManualRefreshGuard,
  parseRetryAfterMs
} from '../src/data/pollingController.js';
import {
  mergeLiveGitHubIntoRealSnapshot,
  RealTowerProvider,
  MockTowerProvider
} from '../src/data/provider.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { renderTowerView } from '../src/components/towerRenderer.js';
import { renderFloorDetailSheet } from '../src/components/floorModal.js';
import { renderTasksView, renderMonitorView, renderPerformanceView } from '../src/components/views.js';

function makeMonitorBody(obj) {
  return `<!-- TOWER-MONITOR-V1 -->\n\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n<!-- /TOWER-MONITOR-V1 -->`;
}

function makeRelayBody(obj) {
  return `<!-- AI-RELAY-V1 -->\n\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`;
}

const ISSUE_8 = {
  number: 8,
  title: '[TOWER-DOT-001] 6F Dot 唯讀監控接入驗證',
  state: 'open',
  comments: 1,
  html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/8',
  created_at: '2026-12-30T04:10:41Z',
  updated_at: '2026-12-30T04:28:00Z',
  body: '使用者已同意進行 Dot 第一階段唯讀接入測試。主力 Dot，ChatGPT 審查。'
};

const VALID_DOT_PAYLOAD = {
  schema: 'tower-monitor/v1',
  task_id: 'TOWER-DOT-001',
  phase: 2,
  agent: 'dot',
  execution_mode: 'manual_github',
  trigger: 'direct_user_request_in_dot_chat',
  observed_at: '2026-12-30T04:14:49Z',
  observed_at_taipei: '2026-12-30T12:14:49+08:00',
  submitted_at: '2026-12-30T04:27:43Z',
  scope: 'momentxd-byte/ai-team-tower issues #6, #7 and #8 only',
  verdict: 'PASS',
  verdict_scope: 'phase_1_read_only_monitoring_only',
  status: 'DELIVERED',
  reviewer: 'chatgpt',
  review_status: 'NOT RUN',
  monitoring_results: [
    {
      item: 'GitHub read access',
      verdict: 'PASS',
      evidence: [
        'https://github.com/momentxd-byte/ai-team-tower/issues/6',
        'https://github.com/momentxd-byte/ai-team-tower/issues/7'
      ],
      details: 'Read both issues and all five comments in phase 1.'
    },
    {
      item: 'Independent platform scheduler and agent identity',
      verdict: 'NOT RUN',
      details: 'Shared GitHub account cannot establish independent agent identity.'
    }
  ],
  anomalies: ['Issue #7 still open despite result delivery.'],
  blockers: ['No independently verified platform audit or 6F data outlet.'],
  guardrails: {
    github_write_scope: 'one new comment to issue #8 only',
    code_modified: false,
    task_dispatched: false,
    schedule_created: false,
    additional_paid_resources: false,
    other_projects_accessed: false
  }
};

const VALID_DOT_COMMENT = {
  id: DOT_MONITOR_COMMENT_ID,
  html_url: `https://github.com/momentxd-byte/ai-team-tower/issues/8#issuecomment-${DOT_MONITOR_COMMENT_ID}`,
  created_at: '2026-12-30T04:28:00Z',
  user: { login: 'momentxd-byte' },
  author_association: 'OWNER',
  performed_via_github_app: { slug: 'chatgpt-codex-connector' },
  body: makeMonitorBody(VALID_DOT_PAYLOAD)
};

test('V0.3.3 Req 1 & 2: Valid Dot tower-monitor/v1 report hydrates 6F cleanly without fabricating live heartbeat or 24/7 online', () => {
  const nowIso = '2026-12-30T04:40:00Z';
  const nowMs = Date.parse(nowIso);
  const report = evaluateDotMonitorReport(ISSUE_8, [VALID_DOT_COMMENT], nowMs, { liveConnected: true });

  assert.equal(report.state, 'valid');
  assert.equal(report.schema, 'tower-monitor/v1');
  assert.equal(report.issueNumber, DOT_MONITOR_ISSUE_NUMBER);
  assert.equal(report.commentId, DOT_MONITOR_COMMENT_ID);
  assert.equal(report.observedAt, '2026-12-30T04:14:49Z');
  assert.equal(report.githubWrittenAt, '2026-12-30T04:28:00Z');
  assert.equal(report.verdict, 'PASS');
  assert.equal(report.reviewStatus, 'NOT RUN');
  assert.equal(report.continuousMonitoringStatus, 'NOT RUN');
  assert.equal(report.executionMode, 'manual_github');
  assert.ok(report.executionLabel.includes('人工單次查核'));
  assert.equal(report.freshnessState, 'fresh');
  assert.equal(report.isOfflineSnapshot, false);
  assert.equal(report.counts.pass, 1);
  assert.equal(report.counts.fail, 0);
  assert.equal(report.counts.notRun, 1);
  assert.equal(report.identityAttestation, 'shared_account_unverified_agent');
  assert.ok(report.identityNote.includes('共用帳號不得當作 Dot 獨立代理身分證明'));

  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const merged = mergeLiveGitHubIntoRealSnapshot(
    base,
    { liveConnected: true, commits: [], tags: [], issues: [ISSUE_8], commentsByIssue: { 8: [VALID_DOT_COMMENT] } },
    nowIso
  );
  const f6 = merged.floors.find((f) => f.floor === 6);
  // STRICT: observed_at and githubWrittenAt MUST NEVER become aiHeartbeatAt!
  assert.equal(f6.aiHeartbeatAt, null);
  assert.equal(f6.lastHeartbeat, null);
  assert.equal(f6.githubLastActivityAt, '2026-12-30T04:28:00Z');
  assert.equal(f6.status, 'idle'); // Single check complete, NEVER 'working'
  assert.equal(f6.passSampleCount, 0); // Read-only check with review NOT RUN does not inflate pass rate
  assert.equal(f6.dotMonitor.continuousMonitoringStatus, 'NOT RUN');
  assert.equal(f6.dotMonitor.results[0].evidence.length, 2);
});

test('V0.3.3 Req 1: Rejects wrong author, missing author_association, wrong issue/comment source, bad field types, bad evidence URLs, bad chronology, and secret leaks', () => {
  const nowMs = Date.parse('2026-12-30T04:40:00Z');

  // 1. Untrusted author / missing author_association
  const untrustedUser = { ...VALID_DOT_COMMENT, user: { login: 'evil-stranger' }, author_association: 'NONE' };
  const missingAssoc = { ...VALID_DOT_COMMENT, author_association: null };
  const rUntrusted = evaluateDotMonitorReport(ISSUE_8, [untrustedUser], nowMs);
  assert.equal(rUntrusted.state, 'invalid');
  assert.equal(rUntrusted.rejectedCount.untrusted, 1);

  const rMissingAssoc = evaluateDotMonitorReport(ISSUE_8, [missingAssoc], nowMs);
  assert.equal(rMissingAssoc.state, 'invalid');
  assert.equal(rMissingAssoc.rejectedCount.untrusted, 1);

  // 2. Wrong comment ID & wrong issue number
  const wrongCommentId = { ...VALID_DOT_COMMENT, id: 9999999999 };
  const rWrongCid = evaluateDotMonitorReport(ISSUE_8, [wrongCommentId], nowMs);
  assert.equal(rWrongCid.state, 'invalid');
  assert.equal(rWrongCid.rejectedCount.wrongSource, 1);

  const wrongIssue = { ...ISSUE_8, number: 99 };
  const rWrongIssue = evaluateDotMonitorReport(wrongIssue, [VALID_DOT_COMMENT], nowMs);
  assert.equal(rWrongIssue.state, 'missing');

  // 3. Bad field types & bad schema & external phishing evidence URL
  const badTypesCases = [
    { ...VALID_DOT_PAYLOAD, schema: 'tower-monitor/v2' },
    { ...VALID_DOT_PAYLOAD, phase: '2' },
    { ...VALID_DOT_PAYLOAD, agent: 'antigravity' },
    { ...VALID_DOT_PAYLOAD, verdict: 'OK' },
    { ...VALID_DOT_PAYLOAD, execution_mode: 'magic_daemon' },
    { ...VALID_DOT_PAYLOAD, anomalies: [12345] },
    {
      ...VALID_DOT_PAYLOAD,
      monitoring_results: [
        {
          item: 'Phish',
          verdict: 'PASS',
          details: 'bad url',
          evidence: ['https://github.com/momentxd-byte/ai-team-tower-evil/issues/6']
        }
      ]
    },
    {
      ...VALID_DOT_PAYLOAD,
      anomalies: ['Leaked token ghp_1234567890abcdefghij1234567890']
    }
  ];
  for (const badPayload of badTypesCases) {
    const res = evaluateDotMonitorReport(
      ISSUE_8,
      [{ ...VALID_DOT_COMMENT, body: makeMonitorBody(badPayload) }],
      nowMs
    );
    assert.equal(res.state, 'invalid', `Expected invalid for payload: ${JSON.stringify(badPayload).slice(0, 80)}`);
    assert.equal(res.observedAt, null);
    assert.equal(res.verdict, null);
  }

  // 4. Bad chronological order (observed_at before issue creation, after comment, submitted before observed, future)
  const badChronologyCases = [
    { ...VALID_DOT_PAYLOAD, observed_at: '2026-12-30T03:00:00Z', observed_at_taipei: null }, // before Issue #8 created (04:10:41Z)
    { ...VALID_DOT_PAYLOAD, observed_at: '2026-12-30T04:35:00Z', observed_at_taipei: null }, // after comment created (04:28:00Z)
    { ...VALID_DOT_PAYLOAD, submitted_at: '2026-12-30T04:12:00Z' }, // before observed_at (04:14:49Z)
    { ...VALID_DOT_PAYLOAD, observed_at: '2026-12-30T05:30:00Z', observed_at_taipei: null } // in the future relative to nowMs
  ];
  for (const badTimePayload of badChronologyCases) {
    const res = evaluateDotMonitorReport(
      ISSUE_8,
      [{ ...VALID_DOT_COMMENT, body: makeMonitorBody(badTimePayload) }],
      nowMs
    );
    assert.equal(res.state, 'invalid');
    assert.ok(res.validationErrors.some((e) => e.includes('時間順序錯誤')));
  }

  // 5. Multiple conflicting blocks inside one comment rejected
  const doubleBlock = parseTowerMonitorV1Block(
    `${makeMonitorBody(VALID_DOT_PAYLOAD)}\n${makeMonitorBody(VALID_DOT_PAYLOAD)}`
  );
  assert.equal(doubleBlock.ok, false);
});

test('V0.3.3 Req 2 & 5: Handles duplicate reports, stale/expired freshness, offline snapshots, missing data, and manual vs scheduled proof tiers', () => {
  const nowMs = Date.parse('2026-12-30T04:40:00Z');

  // Duplicate comment ID ignored without crashing or duplicating results
  const dupRes = evaluateDotMonitorReport(ISSUE_8, [VALID_DOT_COMMENT, VALID_DOT_COMMENT], nowMs, {
    liveConnected: true
  });
  assert.equal(dupRes.state, 'valid');
  assert.equal(dupRes.rejectedCount.duplicate, 1);

  // Missing report on Issue #8 -> honest missing state & 6F no_data
  const missingRes = evaluateDotMonitorReport(ISSUE_8, [], nowMs, { liveConnected: true });
  assert.equal(missingRes.state, 'missing');
  assert.equal(missingRes.freshnessState, 'missing');
  assert.equal(missingRes.observedAt, null);

  // Stale / expired report (8 hours after observed_at) + offline snapshot flag
  const staleNowMs = Date.parse('2026-12-30T12:30:00Z');
  const staleRes = evaluateDotMonitorReport(ISSUE_8, [VALID_DOT_COMMENT], staleNowMs, { liveConnected: false });
  assert.equal(staleRes.state, 'stale');
  assert.equal(staleRes.freshnessState, 'stale');
  assert.equal(staleRes.isOfflineSnapshot, true);
  assert.ok(staleRes.freshnessLabel.includes('已過期'));
  assert.ok(staleRes.freshnessLabel.includes('離線／靜態快照'));
  assert.equal(staleRes.continuousMonitoringStatus, 'NOT RUN');

  // Self-claimed scheduled_unattended without host attestation -> downgraded to auto_claimed_unverified
  const claimedSchedComment = {
    ...VALID_DOT_COMMENT,
    body: makeMonitorBody({
      ...VALID_DOT_PAYLOAD,
      execution_mode: 'scheduled_unattended'
    })
  };
  const claimedRes = evaluateDotMonitorReport(ISSUE_8, [claimedSchedComment], nowMs, { liveConnected: true });
  assert.equal(claimedRes.state, 'valid');
  assert.equal(claimedRes.executionMode, 'auto_claimed_unverified');
  assert.ok(claimedRes.executionLabel.includes('缺獨立平台核驗'));
  assert.equal(claimedRes.continuousMonitoringStatus, 'NOT RUN');

  // Host-attested scheduled_unattended -> auto_scheduled, continuous monitoring STILL NOT RUN
  const attestedSchedComment = {
    ...VALID_DOT_COMMENT,
    body: makeMonitorBody({
      ...VALID_DOT_PAYLOAD,
      execution_mode: 'scheduled_unattended',
      schedule_evidence: {
        trigger_id: 'trig-dot-001',
        scheduled_run_time: '2026-12-30T04:15:00Z',
        actual_wakeup_time: '2026-12-30T04:15:02Z',
        zero_human_relay: true,
        attestation_type: 'platform_trigger_audit',
        attestation_ref: 'dot-audit-ref-001'
      }
    })
  };
  const attestedRes = evaluateDotMonitorReport(ISSUE_8, [attestedSchedComment], nowMs, {
    liveConnected: true,
    verifiedScheduleRefs: new Set(['dot-audit-ref-001'])
  });
  assert.equal(attestedRes.executionMode, 'auto_scheduled');
  assert.equal(attestedRes.continuousMonitoringStatus, 'NOT RUN');
});

test('V0.3.3 Req 3: Issue #6 multi-round author delivery preserves history, displays latest valid SHA/time, rejects invalid round, never marks awaiting_review as working or PASS, and stays consistent across all pages', () => {
  const issue6 = {
    number: 6,
    title: '[TOWER-V032] 交接協議一致性與真實工作狀態修復',
    state: 'open',
    comments: 4,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/6',
    created_at: '2026-12-30T02:14:07Z',
    updated_at: '2026-12-30T03:34:43Z',
    body: '## 派工：ChatGPT → Antigravity\n\n目標：V0.3.2 修復。'
  };

  const c1Ack = {
    id: 8207889088,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/6#issuecomment-8207889088',
    created_at: '2026-12-30T02:52:25Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'ACK',
      nonce: null,
      acked_at: '2026-12-30T02:52:25Z',
      execution_mode: 'manual_github'
    })
  };
  const c2Round1 = {
    id: 8208145119,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/6#issuecomment-8208145119',
    created_at: '2026-12-30T03:04:39Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      nonce: null,
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'COMPLETED',
      result: {
        verdict: 'PASS',
        executed_at: '2026-12-30T03:04:38Z',
        execution_mode: 'manual_github',
        candidate_sha: '89b45c47ea5b9fb858862f523fc71b6424fe9457'
      }
    })
  };
  const c3ProseReview = {
    id: 8208591221,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/6#issuecomment-8208591221',
    created_at: '2026-12-30T03:25:48Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: '## ChatGPT 獨立審查與使用者授權｜V0.3.2\n結論：CONDITIONAL_PASS，部署前最小補強。'
  };
  const c4Round2 = {
    id: 8208777979,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/6#issuecomment-8208777979',
    created_at: '2026-12-30T03:34:43Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      nonce: null,
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'COMPLETED',
      result: {
        verdict: 'PASS',
        executed_at: '2026-12-30T03:34:43Z',
        execution_mode: 'manual_github',
        original_candidate_sha: '89b45c47ea5b9fb858862f523fc71b6424fe9457',
        final_deployed_sha: 'bab70c30379e449b138926c3a2f0dfb1fab7a303'
      }
    })
  };
  // Invalid Round 3 (untrusted author) MUST NOT overwrite valid Round 2!
  const c5SpoofedRound3 = {
    id: 8209999999,
    created_at: '2026-12-30T03:40:00Z',
    user: { login: 'attacker' },
    author_association: 'NONE',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      nonce: null,
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'COMPLETED',
      result: {
        verdict: 'PASS',
        executed_at: '2026-12-30T03:39:55Z',
        execution_mode: 'manual_github',
        final_deployed_sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
      }
    })
  };

  const nowIso = '2026-12-30T05:00:00Z';
  const nowMs = Date.parse(nowIso);
  const ev = evaluateRelayIssue(
    issue6,
    [c1Ack, c2Round1, c3ProseReview, c4Round2, c4Round2, c5SpoofedRound3],
    nowMs
  );

  assert.equal(ev.deliveryCount, 2);
  assert.equal(ev.deliveryHistory.length, 2);
  assert.equal(ev.deliveryHistory[0].sha, '89b45c47ea5b9fb858862f523fc71b6424fe9457');
  assert.equal(ev.deliveryHistory[1].sha, 'bab70c30379e449b138926c3a2f0dfb1fab7a303');
  assert.equal(ev.commitSha, 'bab70c30379e449b138926c3a2f0dfb1fab7a303');
  assert.equal(ev.latestDeliveredAt, '2026-12-30T03:34:43Z');
  assert.equal(ev.updatedAt, '2026-12-30T03:34:43Z');
  assert.equal(ev.untrustedRepliesRejected, 1);
  assert.equal(ev.duplicateRepliesIgnored, 1);
  // STRICT: awaiting_review is NEVER in_progress and NEVER verified PASS!
  assert.equal(ev.taskState, 'awaiting_review');
  assert.equal(ev.verifiedVerdict, null);
  assert.notEqual(ev.acceptance, 'PASS');
  assert.ok(ev.acceptance.includes('待獨立審查'));

  // Verify cross-page consistency when hydrated into snapshot
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const baseF5Samples = base.floors.find((f) => f.floor === 5).passSampleCount;
  const merged = mergeLiveGitHubIntoRealSnapshot(
    base,
    {
      liveConnected: true,
      commits: [],
      tags: [],
      issues: [issue6],
      commentsByIssue: { 6: [c1Ack, c2Round1, c3ProseReview, c4Round2] }
    },
    nowIso
  );
  const f5 = merged.floors.find((f) => f.floor === 5);
  assert.equal(f5.status, 'blocked'); // NEVER 'working'!
  assert.equal(f5.reviewPending, true);
  assert.equal(f5.currentTask.state, 'awaiting_review');
  assert.equal(f5.currentTask.sha, 'bab70c30379e449b138926c3a2f0dfb1fab7a303');
  assert.equal(f5.currentTask.deliveryCount, 2);
  assert.equal(f5.passSampleCount, baseF5Samples); // NOT inflated!

  // Even 90 minutes after delivery, awaiting_review MUST NOT trigger false stall!
  const stall = evaluateStallStatus(f5, nowMs);
  assert.equal(stall.isStalled, false);
  assert.equal(stall.code, 'AWAITING_REVIEW');

  const summary = computeTowerSummary(merged.floors, merged.tasks, nowMs);
  assert.equal(summary.counts.working, 0);
  assert.equal(summary.counts.stalled, 0);
  assert.ok(summary.alerts.some((a) => a.floorNumber === 5 && a.title.includes('待獨立審查')));

  // Cross-view rendering consistency check
  const towerHtml = renderTowerView({ snapshot: merged, summary, theme: 'light', selectedFloor: 5, statusFilter: 'all', nowMs });
  const sheetHtml = renderFloorDetailSheet(f5, merged.floors, nowMs);
  const tasksHtml = renderTasksView({ snapshot: merged, taskFilter: 'all', nowMs });
  const monitorHtml = renderMonitorView({ snapshot: merged, summary, nowMs, simFloor: 4, simStatus: 'working', swStatus: 'ok', pollPlan: { label: '60s' }, appVersion: '0.3.3' });
  const perfHtml = renderPerformanceView({ snapshot: merged, summary, nowMs });

  assert.ok(towerHtml.includes('待審查'));
  assert.ok(sheetHtml.includes('待獨立審查（非執行中）'));
  assert.ok(sheetHtml.includes('89b45c4') && sheetHtml.includes('bab70c3'));
  assert.ok(tasksHtml.includes('待審查') && tasksHtml.includes('R1 89b45c4 → R2 bab70c3'));
  assert.ok(monitorHtml.includes('待獨立審查'));
  assert.ok(perfHtml.includes('待審查'));
});

test('V0.3.3 Req 4: Adaptive polling uses remaining + resetAt, handles 403/429 Retry-After backoff, conditional 304, dedupe, cache fallback, non-bypassable manual refresh, and zero token exposure', async () => {
  const nowMs = Date.parse('2026-12-30T05:00:00Z');

  // 1. formatGitHubRateQuota preserves numeric limit, remaining, resetAt
  const formatted = formatGitHubRateQuota({
    limit: 60,
    remaining: 4,
    resetAt: nowMs + 3000_000,
    updatedAt: '2026-12-30T05:00:00Z'
  });
  assert.equal(formatted.limit, 60);
  assert.equal(formatted.remaining, 4);
  assert.equal(formatted.resetAt, nowMs + 3000_000);

  // 2. Adaptive polling stretches interval based on resetAt when remaining is tight over a long window
  const stretched = computeAdaptivePollPlan(
    { limit: 60, remaining: 4, resetAt: nowMs + 3000_000 },
    true,
    'real',
    nowMs
  );
  assert.equal(stretched.reason, 'throttled_low');
  assert.equal(stretched.intervalMs, 750_000); // 3000s / 4 = 750s > 300s!

  // 3. Backoff 403/429 pauses polling cleanly; Retry-After parsing works for seconds & HTTP-date
  assert.equal(parseRetryAfterMs('120', nowMs), 120_000);
  const backoffPlan = computeAdaptivePollPlan(
    { limit: 60, remaining: 50, resetAt: nowMs + 1800_000 },
    true,
    'real',
    nowMs,
    { backoffUntilMs: nowMs + 180_000 }
  );
  assert.equal(backoffPlan.paused, true);
  assert.equal(backoffPlan.reason, 'backoff_403_429');

  // 4. Manual refresh guard cannot bypass backoff, low quota, or cooldown
  const blockedBackoff = evaluateManualRefreshGuard({ nowMs, backoffUntilMs: nowMs + 90_000 });
  assert.equal(blockedBackoff.allowed, false);
  assert.equal(blockedBackoff.reason, 'backoff_403_429');

  const blockedQuota = evaluateManualRefreshGuard({
    nowMs,
    rateLimit: { limit: 60, remaining: 1, resetAt: nowMs + 600_000 }
  });
  assert.equal(blockedQuota.allowed, false);
  assert.equal(blockedQuota.reason, 'rate_limit_guard');

  const blockedCooldown = evaluateManualRefreshGuard({
    nowMs,
    lastManualRefreshMs: nowMs - 5_000
  });
  assert.equal(blockedCooldown.allowed, false);
  assert.equal(blockedCooldown.reason, 'manual_cooldown');

  // 5. RealTowerProvider end-to-end: ETag 304, single-flight dedupe, zero Authorization header, 429 backoff + cache fallback + non-bypassable manual refresh
  const baseSnapshotJson = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const observedRequests = [];
  let scenario = 'initial_200';

  const mockFetch = async (url, init = {}) => {
    const headers = init.headers || {};
    // STRICT: NEVER send Authorization or secret token headers from browser provider
    assert.equal('Authorization' in headers, false);
    assert.equal('authorization' in headers, false);

    if (String(url).includes('real-snapshot.json')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => structuredClone(baseSnapshotJson)
      };
    }

    observedRequests.push({ url: String(url), headers });
    const resetEpoch = Math.floor((nowMs + 1800_000) / 1000);

    if (scenario === 'rate_429') {
      return {
        ok: false,
        status: 429,
        headers: new Headers({
          'retry-after': '180',
          'x-ratelimit-limit': '60',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetEpoch)
        }),
        json: async () => ({ message: 'API rate limit exceeded' })
      };
    }

    if (scenario === 'not_modified_304' && headers['If-None-Match']) {
      return {
        ok: false,
        status: 304,
        headers: new Headers({
          etag: headers['If-None-Match'],
          'x-ratelimit-limit': '60',
          'x-ratelimit-remaining': '56',
          'x-ratelimit-reset': String(resetEpoch)
        }),
        json: async () => null
      };
    }

    const respHeaders = new Headers({
      etag: `"etag-${String(url).split('/').pop()}"`,
      'last-modified': 'Wed, 30 Dec 2026 04:28:00 GMT',
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '56',
      'x-ratelimit-reset': String(resetEpoch)
    });

    if (String(url).includes('/issues/8/comments')) {
      return { ok: true, status: 200, headers: respHeaders, json: async () => [VALID_DOT_COMMENT] };
    }
    if (String(url).includes('/issues?')) {
      return { ok: true, status: 200, headers: respHeaders, json: async () => [ISSUE_8] };
    }
    return { ok: true, status: 200, headers: respHeaders, json: async () => [] };
  };

  const provider = new RealTowerProvider('./data/real-snapshot.json', {
    fetchImpl: mockFetch,
    storage: null,
    minManualCooldownMs: 15_000,
    minLiveGapMs: 10_000
  });

  // 5A. Concurrent calls deduplicated via single-flight!
  const [snapA, snapB] = await Promise.all([
    provider.fetchSnapshot(nowMs, { manual: false }),
    provider.fetchSnapshot(nowMs, { manual: false })
  ]);
  assert.equal(snapA.connection.liveConnected, true);
  assert.equal(snapB.connection.liveConnected, true);
  assert.ok(provider.dedupedRequestsCount >= 1);
  assert.equal(snapA.floors.find((f) => f.floor === 6).dotMonitor.state, 'valid');
  const countAfterFirst = observedRequests.length;

  // 5B. Immediate manual refresh within cooldown/fresh window MUST NOT bypass (0 GitHub API calls!)
  const manualBlocked = await provider.fetchSnapshot(nowMs + 2_000, { manual: true });
  assert.equal(observedRequests.length, countAfterFirst); // ZERO extra API requests!
  assert.equal(manualBlocked.connection.cacheFallback, true);
  assert.ok(manualBlocked.connection.manualRefreshBlockedReason);

  // 5C. After cooldown, conditional requests send If-None-Match & If-Modified-Since and get 304 without re-fetching unchanged issue #8 comments!
  scenario = 'not_modified_304';
  const after304 = await provider.fetchSnapshot(nowMs + 30_000, { manual: true });
  assert.equal(after304.connection.liveConnected, true);
  assert.equal(after304.connection.notModifiedCount, 3); // commits + issues + tags all 304!
  const lastThree = observedRequests.slice(-3);
  assert.ok(lastThree.every((r) => Boolean(r.headers['If-None-Match']) && Boolean(r.headers['If-Modified-Since'])));

  // 5D. Trigger 429 Retry-After backoff -> gracefully falls back to cache, and manual refresh CANNOT bypass backoff!
  scenario = 'rate_429';
  const after429 = await provider.fetchSnapshot(nowMs + 90_000, { manual: false });
  assert.equal(after429.connection.liveConnected, false);
  assert.equal(after429.connection.cacheFallback, true);
  assert.ok(after429.connection.backoffUntil);
  assert.ok(provider.getBackoffUntilMs() >= nowMs + 90_000 + 180_000);
  // Cached 6F Dot report still preserved honestly as offline/cached fallback!
  assert.equal(after429.floors.find((f) => f.floor === 6).dotMonitor.isOfflineSnapshot, true);

  const countAt429 = observedRequests.length;
  const manualDuringBackoff = await provider.fetchSnapshot(nowMs + 120_000, { manual: true });
  assert.equal(observedRequests.length, countAt429); // STRICT: 0 API calls during backoff!
  assert.ok(manualDuringBackoff.connection.manualRefreshBlockedReason.includes('403/429'));
});

test('V0.3.3 Req 5: Strict Real vs Mock isolation keeps mock overrides and Dot telemetry completely separated', async () => {
  const mockProvider = new MockTowerProvider();
  mockProvider.setFloorStatusPreview(6, 'working');
  const mockSnap = await mockProvider.fetchSnapshot(Date.parse('2026-12-30T05:00:00Z'));
  assert.equal(mockSnap.isMock, true);
  assert.equal(mockSnap.dataMode, 'mock');
  assert.equal(mockSnap.floors.find((f) => f.floor === 6).status, 'working');
  assert.equal(mockSnap.floors.find((f) => f.floor === 6).dotMonitor, null);

  // Real mode sanitized snapshot never inherits mock state and strips any injected secret fields
  const cleanReal = sanitizePublicSnapshot({
    schemaVersion: 'tower-telemetry/v3.3',
    isMock: false,
    floors: [
      {
        floor: 6,
        id: 'dot',
        name: 'Dot',
        roomTitle: 'Dot 總控室',
        status: 'idle',
        dotMonitor: {
          state: 'valid',
          schema: 'tower-monitor/v1',
          issueNumber: 8,
          commentId: DOT_MONITOR_COMMENT_ID,
          continuousMonitoringStatus: 'NOT RUN',
          injectedPrivateField: 'DROP_ME'
        }
      }
    ],
    tasks: []
  });
  assert.equal(cleanReal.dataMode, 'real');
  assert.equal('injectedPrivateField' in cleanReal.floors[0].dotMonitor, false);
});
