import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DOT_MONITOR_COMMENT_ID,
  DOT_MONITOR_ISSUE_NUMBER,
  evaluateDotMonitorReport,
  parseTowerMonitorV1Block
} from '../src/data/dotMonitor.js';
import {
  evaluateRelayIssue,
  extractNonRelayTargetReceiver,
  parseTowerAgentReportV1
} from '../src/data/relayLifecycle.js';
import { evaluateStallStatus, computeTowerSummary } from '../src/data/statusRules.js';
import { formatGitHubRateQuota } from '../src/data/quotaRegistry.js';
import {
  computeAdaptivePollPlan,
  evaluateManualRefreshGuard,
  parseRetryAfterMs
} from '../src/data/pollingController.js';
import {
  mergeLiveGitHubIntoRealSnapshot,
  mergeMonotonicRateLimit,
  QUOTA_RESERVE_REMAINING,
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
  assert.equal(f5.status, 'awaiting_review'); // Dedicated non-fault enum: NEVER 'working' and NEVER 'blocked'!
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
  assert.equal(summary.counts.blocked, 0);
  assert.equal(summary.counts.stalled, 0);
  assert.ok(summary.counts.awaiting_review >= 1);
  assert.equal(summary.alerts.some((a) => a.floorNumber === 5), false); // NEVER counted as blocked/fault alert!
  assert.ok(
    summary.waitingNotices.some(
      (n) => n.floorNumber === 5 && n.severity === 'awaiting_review' && n.title.includes('待獨立審查')
    )
  );

  // Cross-view rendering consistency check
  const towerHtml = renderTowerView({ snapshot: merged, summary, theme: 'light', selectedFloor: 5, statusFilter: 'all', nowMs });
  const sheetHtml = renderFloorDetailSheet(f5, merged.floors, nowMs);
  const tasksHtml = renderTasksView({ snapshot: merged, taskFilter: 'all', nowMs });
  const monitorHtml = renderMonitorView({ snapshot: merged, summary, nowMs, simFloor: 4, simStatus: 'working', swStatus: 'ok', pollPlan: { label: '60s' }, appVersion: '0.3.3' });
  const perfHtml = renderPerformanceView({ snapshot: merged, summary, nowMs });

  assert.ok(towerHtml.includes('待審查'));
  assert.ok(sheetHtml.includes('待獨立審查（非執行中・非阻塞）'));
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

// ============================================================================
// Dot Review 8212114925 Regression Suites (Defects 1, 2, 3)
// ============================================================================

const ISSUE_10_MUSE = {
  number: 10,
  title: '[TOWER-MUSE-001] Muse → Dot 工作回報隔離測試',
  state: 'open',
  comments: 1,
  html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/10',
  created_at: '2026-12-30T04:45:24Z',
  updated_at: '2026-12-30T04:49:16Z',
  body: '使用者同意先測試 Muse（Karina）與 Dot 合作。階段 A（Muse 為唯一執行者）：計算 19×47，新增唯一一則結構化回報 schema=tower-agent-report/v1。階段 B（Dot 為唯一監控者）：唯讀核對。本測試不宣稱已接入 4F 或 6F 持續監控。'
};

const VALID_MUSE_COMMENT_BODY = [
  'schema=tower-agent-report/v1',
  'task_id=TOWER-MUSE-001',
  'agent=muse',
  'execution_mode=manual_github',
  'observed_at=2026-12-30T04:49:10Z',
  'executed_at=2026-12-30T04:49:10Z',
  'status=completed',
  'verdict=PASS',
  'answer=19×47=893',
  'evidence=GitHub Issue #10 read via Muse GitHub connector; comments empty before write',
  'limitations=manual trigger only; no claim of scheduled or continuous monitoring'
].join('\n');

const VALID_MUSE_COMMENT = {
  id: 8210296396,
  html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/10#issuecomment-8210296396',
  created_at: '2026-12-30T04:49:16Z',
  user: { login: 'momentxd-byte' },
  author_association: 'OWNER',
  performed_via_github_app: { slug: 'meta-muse-ai' },
  body: VALID_MUSE_COMMENT_BODY
};

test('V0.3.3 Dot Fix 1: Issue #10 tower-agent-report/v1 key=value strict parsing, arithmetic, UTC order, dedupe, staged delivery & real snapshot consistency', () => {
  const nowIso = '2026-12-30T06:25:00Z';
  const nowMs = Date.parse(nowIso);

  // 1A. Valid Issue #10 Comment 8210296396 -> staged awaiting_review (Stage A Muse delivered, Stage B Dot monitor pending)
  const ev = evaluateRelayIssue(ISSUE_10_MUSE, [VALID_MUSE_COMMENT], nowMs);
  assert.equal(ev.ownerFloor, 4);
  assert.equal(ev.ownerName, 'Muse（Karina）');
  assert.equal(ev.ackStatus, 'ACKED');
  assert.equal(ev.taskState, 'awaiting_review');
  assert.equal(ev.verifiedVerdict, null); // NEVER auto-PASS without independent review!
  assert.equal(ev.receptionMode, 'manual_github'); // manual != auto!
  assert.equal(ev.deliveryCount, 1);
  assert.equal(ev.deliverableUrl, 'https://github.com/momentxd-byte/ai-team-tower/issues/10#issuecomment-8210296396');
  assert.ok(ev.acceptance.includes('階段 A') && ev.acceptance.includes('19×47=893') && ev.acceptance.includes('Dot 監控'));
  assert.ok(ev.identityNote.includes('共用帳號仍不等於獨立使用者身分'));
  assert.equal(ev.replyGithubActivityAt, '2026-12-30T04:49:16Z');
  assert.equal(ev.replySelfReportedAt, '2026-12-30T04:49:10Z');
  assert.equal(ev.replyContinuousHeartbeatAt, null);
  assert.equal(ev.replyAiHeartbeatAt, null);

  // 1B. Deduplication: duplicate comment ID and second conflicting report are ignored cleanly
  const secondReport = {
    ...VALID_MUSE_COMMENT,
    id: 8210299999,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/10#issuecomment-8210299999',
    created_at: '2026-12-30T04:50:00Z',
    body: VALID_MUSE_COMMENT_BODY.replace('verdict=PASS', 'verdict=FAIL').replace('status=completed', 'status=failed')
  };
  const evDup = evaluateRelayIssue(ISSUE_10_MUSE, [VALID_MUSE_COMMENT, VALID_MUSE_COMMENT, secondReport], nowMs);
  assert.equal(evDup.duplicateRepliesIgnored, 2);
  assert.equal(evDup.taskState, 'awaiting_review'); // First valid reply wins!
  assert.equal(evDup.deliveryCount, 1);

  // 1C. Self-claimed scheduled_unattended without independent host attestation -> auto_claimed_unverified (manual != auto)
  const selfClaimedSched = {
    ...VALID_MUSE_COMMENT,
    body: VALID_MUSE_COMMENT_BODY.replace('execution_mode=manual_github', 'execution_mode=scheduled_unattended')
  };
  const evSched = evaluateRelayIssue(ISSUE_10_MUSE, [selfClaimedSched], nowMs);
  assert.equal(evSched.receptionMode, 'auto_claimed_unverified');

  // 1D. Negative cases: untrusted author, missing author_association, wrong source URL, wrong schema/task_id/agent,
  //     duplicate key, unlisted key, wrong arithmetic / injection text, wrong UTC order, secret leak -> ALL REJECTED!
  const negComments = [
    { ...VALID_MUSE_COMMENT, user: { login: 'stranger' }, author_association: 'NONE' },
    { ...VALID_MUSE_COMMENT, author_association: null },
    { ...VALID_MUSE_COMMENT, html_url: 'https://github.com/momentxd-byte/ai-team-tower-evil/issues/10#issuecomment-8210296396' },
    { ...VALID_MUSE_COMMENT, html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/9#issuecomment-8210296396' },
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('schema=tower-agent-report/v1', 'schema=tower-agent-report/v2') },
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('task_id=TOWER-MUSE-001', 'task_id=TOWER-OTHER-999') },
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('agent=muse', 'agent=antigravity') },
    { ...VALID_MUSE_COMMENT, body: `${VALID_MUSE_COMMENT_BODY}\nverdict=FAIL` }, // duplicate key
    { ...VALID_MUSE_COMMENT, body: `${VALID_MUSE_COMMENT_BODY}\nunexpected_key=evil` }, // unlisted key
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('answer=19×47=893', 'answer=19×47=894') }, // wrong arithmetic
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('answer=19×47=893', 'answer=18×47=846') }, // wrong operands
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('answer=19×47=893', 'answer=19×47=893; process.exit(1)') }, // injection text (never executed)
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('observed_at=2026-12-30T04:49:10Z', 'observed_at=2026-12-30T04:30:00Z') }, // before issue created
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('executed_at=2026-12-30T04:49:10Z', 'executed_at=2026-12-30T04:48:00Z') }, // executed before observed
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('executed_at=2026-12-30T04:49:10Z', 'executed_at=2026-12-30T04:55:00Z') }, // after comment created
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('observed_at=2026-12-30T04:49:10Z', 'observed_at=2026-12-30T12:49:10+08:00') }, // non-UTC
    { ...VALID_MUSE_COMMENT, body: VALID_MUSE_COMMENT_BODY.replace('evidence=GitHub Issue #10', 'evidence=leaked ghp_1234567890abcdefghij1234567890') }
  ];
  for (const bad of negComments) {
    const res = evaluateRelayIssue(ISSUE_10_MUSE, [bad], nowMs);
    assert.equal(res.ackStatus, 'PENDING_ACK', `Expected rejection for comment: ${bad.body?.slice(0, 80)}`);
    assert.equal(res.taskState, 'pending_ack');
    assert.equal(res.deliveryCount, 0);
    assert.ok(res.untrustedRepliesRejected + res.invalidRepliesRejected >= 1);
  }

  // Non-agent prose returns null from parseTowerAgentReportV1 (not treated as malformed report)
  assert.equal(parseTowerAgentReportV1('Just a normal discussion comment.'), null);

  // 1E. Real synced `data/real-snapshot.json` directly reflects Issue #10 & 4F Muse accurately!
  const realSnap = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const museTask = realSnap.tasks.find((t) => t.id === 'TOWER-MUSE-001');
  const f4 = realSnap.floors.find((f) => f.floor === 4);
  assert.ok(museTask, 'real-snapshot.json must include TOWER-MUSE-001');
  assert.equal(museTask.ownerFloor, 4);
  assert.equal(museTask.state, 'awaiting_review');
  assert.equal(museTask.ack, 'ACKED');
  assert.equal(museTask.receptionMode, 'manual_github');
  assert.equal(museTask.deliverable, 'https://github.com/momentxd-byte/ai-team-tower/issues/10#issuecomment-8210296396');
  assert.equal(f4.status, 'awaiting_review');
  assert.equal(f4.ackStatus, 'ACKED');
  assert.equal(f4.aiHeartbeatAt, null);
  assert.equal(f4.continuousHeartbeatAt, null);
  assert.equal(f4.selfReportedWorkAt, '2026-12-30T04:49:10Z');
  assert.equal(f4.githubLastActivityAt, '2026-12-30T04:49:16Z');
});

test('V0.3.3 Dot Fix 2: Unknown owner stays unknown/null (never defaults to 5F), waiting/review separated from severity blocked, and cross-page consistency preserved', () => {
  const nowIso = '2026-12-30T06:25:00Z';
  const nowMs = Date.parse(nowIso);

  // 2A. Arbitrary public Issue without explicit owner MUST NOT default to 5F Antigravity
  const arbitraryPublicIssue = {
    number: 99,
    title: 'General question about mobile layout',
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/99',
    created_at: '2026-12-30T06:00:00Z',
    updated_at: '2026-12-30T06:00:00Z',
    body: 'Hi, just asking a public question without assigning any agent.'
  };
  assert.equal(extractNonRelayTargetReceiver(arbitraryPublicIssue), null);
  const unknownEval = evaluateRelayIssue(arbitraryPublicIssue, [], nowMs);
  assert.equal(unknownEval.ownerFloor, null);
  assert.equal(unknownEval.ownerName, '未知');
  assert.equal(unknownEval.receiver, 'unknown');

  // 2B. Relay issue with unknown receiver also stays ownerFloor=null (never fallback 5F!)
  const unknownRelayIssue = {
    number: 100,
    title: '[RELAY][TOWER-EXT-001] External Bot Task',
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/100',
    created_at: '2026-12-30T06:05:00Z',
    updated_at: '2026-12-30T06:05:00Z',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-EXT-001',
      sender: 'chatgpt-external',
      receiver: 'unregistered-bot',
      status: 'DISPATCHED',
      nonce: 'nonce-ext-1',
      created_at: '2026-12-30T06:05:00Z',
      expires_at: '2026-12-30T07:35:00Z',
      result: null
    })
  };
  const unknownRelayEval = evaluateRelayIssue(unknownRelayIssue, [], nowMs);
  assert.equal(unknownRelayEval.ownerFloor, null);
  assert.equal(unknownRelayEval.ownerName, '未知');
  assert.equal(unknownRelayEval.receiver, 'unregistered-bot');

  // 2C. Explicit Issue #9 ("主力 Antigravity") still resolves to 5F Antigravity
  const issue9 = {
    number: 9,
    title: '[TOWER-V033] 6F Dot 真實監控資料接入與額度節流',
    state: 'open',
    comments: 1,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/9',
    created_at: '2026-12-30T04:35:00Z',
    updated_at: '2026-12-30T04:37:47Z',
    body: '使用者授權啟動 V0.3.3 開發。主力 Antigravity，ChatGPT 獨立審查。'
  };
  const issue9Ack = {
    id: 8210063522,
    created_at: '2026-12-30T04:37:47Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    performed_via_github_app: { slug: 'antigravity-for-github' },
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V033',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'ACK',
      nonce: null,
      acked_at: '2026-12-30T04:37:46Z',
      execution_mode: 'manual_github'
    })
  };
  assert.equal(extractNonRelayTargetReceiver(issue9), 'antigravity-remote');

  // 2D. Whitelist sanitization keeps missing/invalid ownerFloor strictly `null` (NEVER fallback 5!)
  const sanitizedUnknown = sanitizePublicSnapshot({
    schemaVersion: 'tower-telemetry/v3.3',
    isMock: false,
    floors: [],
    tasks: [{ id: 'UNKNOWN-1', title: 'Public question', ownerFloor: null, ownerName: '未知', state: 'pending_ack' }]
  });
  assert.equal(sanitizedUnknown.tasks[0].ownerFloor, null);

  // 2E. Merging Issue #99 (higher issue #!) + Issue #9 + Issue #10 + un-ACKed Issue #50 (3F) into snapshot:
  //     - Issue #99 MUST NOT pollute 5F Antigravity (5F stays on Issue #9 working)!
  //     - Issue #10 puts 4F Muse into `awaiting_review` (NOT `blocked`!)
  //     - Un-ACKed 3F issue puts 3F ChatGPT into `pending_ack` (NOT `blocked`!)
  //     - `computeTowerSummary` reports 0 `blocked` alerts (`alertCount === 0`), and counts `awaiting_review` & `pending_ack` in `waitingNotices`!
  const unacked3F = {
    number: 50,
    title: '[RELAY][TOWER-REV-PENDING] Pending Review',
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/50',
    created_at: '2026-12-30T06:10:00Z',
    updated_at: '2026-12-30T06:10:00Z',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-REV-PENDING',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'DISPATCHED',
      nonce: 'n-pending-3f',
      created_at: '2026-12-30T06:10:00Z',
      expires_at: '2026-12-30T07:40:00Z',
      result: null
    })
  };
  const issue9Start = {
    id: 8210100100,
    created_at: '2026-12-30T04:40:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    performed_via_github_app: { slug: 'antigravity-for-github' },
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V033',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'START',
      nonce: null,
      started_at: '2026-12-30T04:39:50Z',
      execution_mode: 'manual_github',
      evidence: { branch: 'dev/v0.3.3', scope: 'V0.3.3 implementation' }
    })
  };
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const merged = mergeLiveGitHubIntoRealSnapshot(
    base,
    {
      liveConnected: true,
      commits: [],
      tags: [],
      issues: [arbitraryPublicIssue, unknownRelayIssue, unacked3F, ISSUE_10_MUSE, issue9],
      commentsByIssue: { 10: [VALID_MUSE_COMMENT], 9: [issue9Ack, issue9Start] }
    },
    nowIso
  );

  const f5 = merged.floors.find((f) => f.floor === 5);
  const f4 = merged.floors.find((f) => f.floor === 4);
  const f3 = merged.floors.find((f) => f.floor === 3);
  assert.equal(f5.status, 'working');
  assert.equal(f5.currentTask.id, 'TOWER-V033'); // NOT overwritten by higher-numbered unknown Issue #99/#100!
  assert.equal(f4.status, 'awaiting_review');
  assert.equal(f3.status, 'pending_ack');

  const task99 = merged.tasks.find((t) => t.id === 'GH-#99');
  assert.equal(task99.ownerFloor, null);
  assert.equal(task99.ownerName, '未知');

  const summary = computeTowerSummary(merged.floors, merged.tasks, Date.parse('2026-12-30T04:50:00Z'));
  assert.equal(summary.counts.blocked, 0);
  assert.equal(summary.counts.error, 0);
  assert.equal(summary.counts.awaiting_review, 1);
  assert.equal(summary.counts.pending_ack, 1);
  assert.equal(summary.alertCount, 0); // Neither awaiting_review nor pending_ack raises a fault/blocked alert!
  assert.equal(summary.waitingCount, 2);
  assert.ok(summary.waitingNotices.some((w) => w.floorNumber === 4 && w.severity === 'awaiting_review'));
  assert.ok(summary.waitingNotices.some((w) => w.floorNumber === 3 && w.severity === 'pending_ack'));
  assert.equal(summary.alerts.some((a) => a.severity === 'blocked'), false);

  // Cross-page consistency for unknown owner & non-fault waiting/review across all 4 tabs + floor sheet
  const towerHtml = renderTowerView({ snapshot: merged, summary, theme: 'light', selectedFloor: 4, statusFilter: 'all', nowMs });
  const tasksHtml = renderTasksView({ snapshot: merged, taskFilter: 'all', nowMs });
  const monitorHtml = renderMonitorView({ snapshot: merged, summary, nowMs, simFloor: 4, simStatus: 'working', swStatus: 'ok', pollPlan: { label: '60s' }, appVersion: '0.3.3' });
  const perfHtml = renderPerformanceView({ snapshot: merged, summary, nowMs });
  const f4Sheet = renderFloorDetailSheet(f4, merged.floors, nowMs);

  assert.ok(towerHtml.includes('待審／待收 (2)') && towerHtml.includes('警示 (0)'));
  assert.ok(tasksHtml.includes('未知歸屬（未知）') && tasksHtml.includes('data-floor=""'));
  assert.ok(monitorHtml.includes('待審查與等待接收（非阻塞、非故障）') && monitorHtml.includes('全大樓目前無異常、阻塞或疑似停滯警報'));
  assert.ok(perfHtml.includes('待審查') && perfHtml.includes('待接收') && perfHtml.includes('持續心跳：未接入'));
  assert.ok(f4Sheet.includes('待獨立審查（非執行中・非阻塞）') && f4Sheet.includes('未回報心跳（未接入持續心跳）'));
});

test('V0.3.3 Dot Fix 3: Per-request quota budget (5->2 fires 0 comments, 3 preserves 2), mid-batch 429 stops subsequent, monotonic rateLimit, stale preservation, manual guard & self-report vs heartbeat', async () => {
  const baseSnapshotJson = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const nowMs = Date.parse('2026-12-30T06:30:00Z');
  const resetAtMs = nowMs + 1800_000;
  const resetEpoch = Math.floor(resetAtMs / 1000);

  // 3A. Monotonic rate limit merger: out-of-order response in same reset window NEVER raises remaining!
  const rl4 = { limit: 60, remaining: 4, resetAt: resetAtMs, updatedAt: '2026-12-30T06:30:01Z' };
  const rl5OutOfOrder = { limit: 60, remaining: 5, resetAt: resetAtMs, updatedAt: '2026-12-30T06:30:00Z' };
  const mergedSameWindow = mergeMonotonicRateLimit(rl4, rl5OutOfOrder, nowMs);
  assert.equal(mergedSameWindow.remaining, 4); // NEVER raised back to 5!
  const rlNextWindow = { limit: 60, remaining: 59, resetAt: resetAtMs + 3600_000, updatedAt: '2026-12-30T07:01:00Z' };
  assert.equal(mergeMonotonicRateLimit(rl4, rlNextWindow, nowMs).remaining, 59); // Genuinely new reset window accepted!

  // 3B. Regression: initial remaining=5 -> 3 core calls drop 5->4->3->2 -> MUST send 0 extra comment requests & preserve stale issues!
  const reqs5to2 = [];
  let rem5to2 = 5;
  const fourCommentIssues = [
    ISSUE_10_MUSE,
    ISSUE_8,
    { ...ISSUE_10_MUSE, number: 9, title: '[TOWER-V033] 6F Dot', body: '主力 Antigravity', comments: 2 },
    { ...ISSUE_10_MUSE, number: 6, title: '[TOWER-V032] Fix', body: '派工：ChatGPT → Antigravity', comments: 4 }
  ];
  const fetch5to2 = async (url) => {
    if (String(url).includes('real-snapshot.json')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => structuredClone(baseSnapshotJson) };
    }
    reqs5to2.push(String(url));
    rem5to2 -= 1;
    const headers = new Headers({
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': String(rem5to2),
      'x-ratelimit-reset': String(resetEpoch)
    });
    if (String(url).includes('/issues?')) {
      return { ok: true, status: 200, headers, json: async () => fourCommentIssues };
    }
    return { ok: true, status: 200, headers, json: async () => [] };
  };
  const prov5to2 = new RealTowerProvider('./data/real-snapshot.json', {
    fetchImpl: fetch5to2,
    storage: null
  });
  prov5to2.lastRateLimit = { limit: 60, remaining: 5, resetAt: resetAtMs, updatedAt: new Date(nowMs).toISOString() };
  const snap5to2 = await prov5to2.fetchSnapshot(nowMs, { manual: false });
  assert.equal(reqs5to2.length, 3); // ONLY commits, issues, tags
  assert.equal(reqs5to2.filter((u) => u.includes('/comments')).length, 0); // STRICT: 0 extra comment requests!
  assert.equal(prov5to2.lastRateLimit.remaining, QUOTA_RESERVE_REMAINING);
  assert.equal(snap5to2.connection.partialSync, true);
  assert.deepEqual([...snap5to2.connection.staleIssueNumbers].sort((a, b) => a - b), [6, 8, 9, 10]);
  // Preserved Issue #10 from base snapshot stays intact (NOT overwritten with empty-comment pending_ack) AND flagged isStale!
  const staleMuse = snap5to2.tasks.find((t) => t.id === 'TOWER-MUSE-001');
  assert.equal(staleMuse.state, 'awaiting_review');
  assert.equal(staleMuse.isStale, true);
  // Manual refresh immediately after remaining=2 MUST NOT bypass (0 requests)!
  const manualAfter2 = await prov5to2.fetchSnapshot(nowMs + 60_000, { manual: true });
  assert.equal(reqs5to2.length, 3);
  assert.ok(manualAfter2.connection.manualRefreshBlockedReason.includes('額度保護'));

  // 3C. Regression: initial remaining=3 -> reserve 2 -> sends at most 1 request, preserving remaining=2!
  const reqsRem3 = [];
  let rem3 = 3;
  const fetchRem3 = async (url) => {
    if (String(url).includes('real-snapshot.json')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => structuredClone(baseSnapshotJson) };
    }
    reqsRem3.push(String(url));
    rem3 -= 1;
    const headers = new Headers({
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': String(rem3),
      'x-ratelimit-reset': String(resetEpoch)
    });
    return { ok: true, status: 200, headers, json: async () => [] };
  };
  const provRem3 = new RealTowerProvider('./data/real-snapshot.json', {
    fetchImpl: fetchRem3,
    storage: null
  });
  provRem3.lastRateLimit = { limit: 60, remaining: 3, resetAt: resetAtMs, updatedAt: new Date(nowMs).toISOString() };
  const snapRem3 = await provRem3.fetchSnapshot(nowMs, { manual: false });
  assert.equal(reqsRem3.length, 1); // Strictly 1 request (3 -> 2)!
  assert.equal(rem3, 2); // Remaining strictly preserved at 2!
  assert.equal(provRem3.lastRateLimit.remaining, 2);
  assert.equal(snapRem3.connection.partialSync, true);
  // Manual refresh cannot bypass remaining=2!
  await provRem3.fetchSnapshot(nowMs + 60_000, { manual: true });
  assert.equal(reqsRem3.length, 1);

  // 3D. Regression: mid-batch 429 with bounded concurrency (maxConcurrency=2) across 6 issues ->
  //     only already-in-flight (<=2) complete, 0 subsequent requests (#3..#6 never sent), old cached comments preserved & stale marked, manual cannot bypass!
  const sixIssues = [10, 9, 8, 7, 6, 5].map((num) => ({
    number: num,
    title: `[TOWER-BATCH-${num}] Batch ${num}`,
    state: 'open',
    comments: 1,
    html_url: `https://github.com/momentxd-byte/ai-team-tower/issues/${num}`,
    created_at: '2026-12-30T04:00:00Z',
    updated_at: '2026-12-30T05:00:00Z',
    body: '主力 Antigravity'
  }));
  const commentReqs429 = [];
  const fetchMid429 = async (url) => {
    if (String(url).includes('real-snapshot.json')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => structuredClone(baseSnapshotJson) };
    }
    const headersOk = new Headers({
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '40',
      'x-ratelimit-reset': String(resetEpoch)
    });
    if (String(url).includes('/issues?')) {
      return { ok: true, status: 200, headers: headersOk, json: async () => sixIssues };
    }
    if (String(url).includes('/comments')) {
      commentReqs429.push(String(url));
      if (String(url).includes('/issues/10/comments')) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({
            'retry-after': '180',
            'x-ratelimit-limit': '60',
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(resetEpoch)
          }),
          json: async () => ({ message: 'secondary rate limit' })
        };
      }
      // Small delay for second in-flight worker (#9) so #10 triggers 429 while #9 is already in flight
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, headers: headersOk, json: async () => [] };
    }
    return { ok: true, status: 200, headers: headersOk, json: async () => [] };
  };
  const provMid429 = new RealTowerProvider('./data/real-snapshot.json', {
    fetchImpl: fetchMid429,
    storage: null,
    maxConcurrency: 2
  });
  // Seed old cached comments for #10 and #5 so we verify they are preserved when #10 gets 429 and #5 is skipped!
  provMid429.lastLiveBundle = {
    rateLimit: { limit: 60, remaining: 40, resetAt: resetAtMs },
    commits: [],
    issues: sixIssues,
    commentsByIssue: { 10: [VALID_MUSE_COMMENT], 5: [{ id: 1, body: 'old cached #5' }] },
    tags: []
  };
  provMid429.lastRateLimit = { limit: 60, remaining: 40, resetAt: resetAtMs, updatedAt: new Date(nowMs).toISOString() };
  const snapMid429 = await provMid429.fetchSnapshot(nowMs, { manual: false });
  // Only #10 (hit 429) and #9 (already in flight) were called -> 0 calls for #8, #7, #6, #5!
  assert.equal(commentReqs429.length, 2);
  assert.ok(commentReqs429.some((u) => u.includes('/issues/10/comments')));
  assert.ok(commentReqs429.some((u) => u.includes('/issues/9/comments')));
  assert.equal(commentReqs429.some((u) => /\/issues\/[5678]\//.test(u)), false);
  // Old cached comments for #10 & #5 preserved, and un-updated issues marked stale!
  assert.equal(provMid429.lastLiveBundle.commentsByIssue[10].length, 1);
  assert.equal(provMid429.lastLiveBundle.commentsByIssue[5].length, 1);
  assert.ok(snapMid429.connection.staleIssueNumbers.includes(10));
  assert.ok(snapMid429.connection.staleIssueNumbers.includes(5));
  assert.ok(snapMid429.connection.backoffUntil);
  // Manual refresh during 429 backoff fires 0 additional comment requests!
  const beforeManual429 = commentReqs429.length;
  const manual429 = await provMid429.fetchSnapshot(nowMs + 30_000, { manual: true });
  assert.equal(commentReqs429.length, beforeManual429);
  assert.ok(manual429.connection.manualRefreshBlockedReason.includes('403/429'));

  // 3E. Self-report timestamp vs platform evidence vs continuous heartbeat across real-snapshot.json
  for (const fl of baseSnapshotJson.floors) {
    assert.equal(fl.aiHeartbeatAt, null, `Real floor ${fl.floor}F must NOT mislabel historical/self-reported timestamps as aiHeartbeatAt`);
    assert.equal(fl.continuousHeartbeatAt, null, `Real floor ${fl.floor}F must NOT claim continuousHeartbeatAt`);
    assert.equal(fl.lastHeartbeat, null, `Real floor ${fl.floor}F must NOT claim lastHeartbeat`);
  }
});

test('V0.3.3 Dot Round 2 Gate: tower-agent-report/v1 rejects missing issue/comment URL, missing/invalid comment ID, missing issue.created_at, and strict boundary timestamp violations (6 probes)', () => {
  const nowMs = Date.parse('2026-12-30T06:25:00Z');

  // Probe (1): missing issue.html_url -> MUST reject
  const issueNoUrl = { ...ISSUE_10_MUSE };
  delete issueNoUrl.html_url;

  // Probe (2): missing comment.html_url -> MUST reject (never fall back deliverable to issue URL)
  const commentNoUrl = { ...VALID_MUSE_COMMENT };
  delete commentNoUrl.html_url;

  // Probe (3): missing both comment.id and comment.html_url (plus non-positive / non-integer ID) -> MUST reject
  const commentNoIdAndUrl = { ...VALID_MUSE_COMMENT };
  delete commentNoIdAndUrl.id;
  delete commentNoIdAndUrl.html_url;
  const commentZeroId = { ...VALID_MUSE_COMMENT, id: 0 };

  // Probe (4): missing issue.created_at -> MUST reject
  const issueNoCreatedAt = { ...ISSUE_10_MUSE };
  delete issueNoCreatedAt.created_at;

  // Probe (5): observed_at 40s BEFORE issue.created_at (04:44:44Z vs 04:45:24Z) -> MUST reject (no 60s grace)
  const commentObservedBeforeIssue40s = {
    ...VALID_MUSE_COMMENT,
    body: VALID_MUSE_COMMENT_BODY.replace(
      'observed_at=2026-12-30T04:49:10Z',
      'observed_at=2026-12-30T04:44:44Z'
    )
  };

  // Probe (6): executed_at 30s AFTER comment.created_at (04:49:46Z vs 04:49:16Z) -> MUST reject (no 60s grace)
  const commentExecutedAfterComment30s = {
    ...VALID_MUSE_COMMENT,
    body: VALID_MUSE_COMMENT_BODY.replace(
      'executed_at=2026-12-30T04:49:10Z',
      'executed_at=2026-12-30T04:49:46Z'
    )
  };

  // Extra boundary checks: executed_at 1s before observed_at, and comment.created_at 1s in future relative to nowMs
  const commentExecutedBeforeObserved1s = {
    ...VALID_MUSE_COMMENT,
    body: VALID_MUSE_COMMENT_BODY.replace(
      'executed_at=2026-12-30T04:49:10Z',
      'executed_at=2026-12-30T04:49:09Z'
    )
  };

  const probes = [
    { name: '1. missing issue.html_url', issue: issueNoUrl, comment: VALID_MUSE_COMMENT, evalNow: nowMs },
    { name: '2. missing comment.html_url', issue: ISSUE_10_MUSE, comment: commentNoUrl, evalNow: nowMs },
    { name: '3a. missing comment.id + comment.html_url', issue: ISSUE_10_MUSE, comment: commentNoIdAndUrl, evalNow: nowMs },
    { name: '3b. non-positive comment.id=0', issue: ISSUE_10_MUSE, comment: commentZeroId, evalNow: nowMs },
    { name: '4. missing issue.created_at', issue: issueNoCreatedAt, comment: VALID_MUSE_COMMENT, evalNow: nowMs },
    { name: '5. observed_at 40s before issue.created_at', issue: ISSUE_10_MUSE, comment: commentObservedBeforeIssue40s, evalNow: nowMs },
    { name: '6. executed_at 30s after comment.created_at', issue: ISSUE_10_MUSE, comment: commentExecutedAfterComment30s, evalNow: nowMs },
    { name: '7. executed_at 1s before observed_at', issue: ISSUE_10_MUSE, comment: commentExecutedBeforeObserved1s, evalNow: nowMs },
    { name: '8. comment.created_at 1s after nowMs', issue: ISSUE_10_MUSE, comment: VALID_MUSE_COMMENT, evalNow: Date.parse('2026-12-30T04:49:15Z') }
  ];

  for (const probe of probes) {
    const res = evaluateRelayIssue(probe.issue, [probe.comment], probe.evalNow);
    assert.equal(res.ackStatus, 'PENDING_ACK', `${probe.name}: expected PENDING_ACK`);
    assert.equal(res.taskState, 'pending_ack', `${probe.name}: expected pending_ack`);
    assert.equal(res.deliveryCount, 0, `${probe.name}: expected deliveryCount === 0`);
    assert.equal(res.invalidRepliesRejected, 1, `${probe.name}: expected invalidRepliesRejected === 1`);
    assert.equal(res.agentReport, null, `${probe.name}: expected agentReport === null`);
  }

  // Exact equality boundary (issue.created_at == observed_at == executed_at == comment.created_at == nowMs) MUST still PASS
  const exactEqTime = '2026-12-30T04:49:16Z';
  const exactIssue = { ...ISSUE_10_MUSE, created_at: exactEqTime };
  const exactComment = {
    ...VALID_MUSE_COMMENT,
    created_at: exactEqTime,
    body: VALID_MUSE_COMMENT_BODY
      .replace('observed_at=2026-12-30T04:49:10Z', `observed_at=${exactEqTime}`)
      .replace('executed_at=2026-12-30T04:49:10Z', `executed_at=${exactEqTime}`)
  };
  const exactRes = evaluateRelayIssue(exactIssue, [exactComment], Date.parse(exactEqTime));
  assert.equal(exactRes.ackStatus, 'ACKED');
  assert.equal(exactRes.taskState, 'awaiting_review');
  assert.equal(exactRes.deliveryCount, 1);
  assert.equal(exactRes.invalidRepliesRejected, 0);
});
