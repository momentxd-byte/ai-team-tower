import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DOT_MONITOR_ISSUE_NUMBER,
  DOT_MONITOR_COMMENT_ID,
  DOT_LIVE_MONITOR_ISSUE_NUMBER,
  evaluateDotMonitorReport,
  selectDotMonitorReport
} from '../src/data/dotMonitor.js';
import { mergeLiveGitHubIntoRealSnapshot } from '../src/data/provider.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { computeTowerSummary } from '../src/data/statusRules.js';
import { renderMonitorView } from '../src/components/views.js';

const REPO = 'momentxd-byte/ai-team-tower';

function makeMonitorComment({
  issueNumber = 11,
  commentId = 9000000001,
  createdAt = '2027-01-01T09:50:00Z',
  observedAt = '2027-01-01T09:48:00Z',
  login = 'momentxd-byte',
  authorAssociation = 'OWNER',
  htmlUrl = null,
  taskId = 'TOWER-LIVE-PATROL-01',
  verdict = 'PASS',
  reviewStatus = 'NOT RUN',
  executionMode = 'manual_github',
  blockers = [],
  evidence = ['https://github.com/momentxd-byte/ai-team-tower/issues/11'],
  extraBlock = false,
  secret = null
} = {}) {
  const payload = {
    schema: 'tower-monitor/v1',
    task_id: taskId,
    phase: 2,
    agent: 'dot',
    execution_mode: executionMode,
    trigger: 'hourly patrol test',
    observed_at: observedAt,
    submitted_at: observedAt,
    scope: 'public momentxd-byte/ai-team-tower read-only check',
    verdict,
    verdict_scope: 'single read-only check',
    status: 'DELIVERED',
    reviewer: 'dot',
    review_status: reviewStatus,
    monitoring_results: [
      {
        item: 'live patrol check',
        verdict,
        details: secret ? `leak ${secret}` : 'read-only patrol check recorded',
        evidence
      }
    ],
    anomalies: verdict === 'FAIL' ? ['check failed'] : [],
    blockers
  };
  const block = `<!-- TOWER-MONITOR-V1 -->\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n<!-- /TOWER-MONITOR-V1 -->`;
  return {
    id: commentId,
    html_url: htmlUrl || `https://github.com/${REPO}/issues/${issueNumber}#issuecomment-${commentId}`,
    user: { login },
    author_association: authorAssociation,
    created_at: createdAt,
    updated_at: createdAt,
    body: extraBlock ? `${block}\n${block}` : block
  };
}

const ISSUE_8 = {
  number: DOT_MONITOR_ISSUE_NUMBER,
  title: '[TOWER-DOT-001] Historical #8 monitor',
  html_url: `https://github.com/${REPO}/issues/8`,
  created_at: '2026-12-29T10:00:00Z'
};

const ISSUE_11 = {
  number: DOT_LIVE_MONITOR_ISSUE_NUMBER,
  title: '[TOWER-TEAM-001] Live patrol channel #11',
  html_url: `https://github.com/${REPO}/issues/11`,
  created_at: '2026-12-30T10:00:00Z'
};

const HIST_COMMENT_8 = makeMonitorComment({
  issueNumber: 8,
  commentId: DOT_MONITOR_COMMENT_ID,
  createdAt: '2026-12-30T05:00:00Z',
  observedAt: '2026-12-30T04:55:00Z',
  taskId: 'TOWER-DOT-001',
  verdict: 'PASS',
  reviewStatus: 'NOT RUN',
  evidence: ['https://github.com/momentxd-byte/ai-team-tower/issues/8']
});

test('TOWER-LIVE-MONITOR-01: Issue #11 latest valid report overrides older #11 and #8 history without mutating #8', () => {
  const nowMs = Date.parse('2027-01-01T10:00:00Z');
  const older11 = makeMonitorComment({
    issueNumber: 11,
    commentId: 9000000010,
    createdAt: '2027-01-01T08:00:00Z',
    observedAt: '2027-01-01T07:55:00Z',
    taskId: 'TOWER-PATROL-OLD',
    verdict: 'PASS'
  });
  const newer11 = makeMonitorComment({
    issueNumber: 11,
    commentId: 9000000020,
    createdAt: '2027-01-01T09:50:00Z',
    observedAt: '2027-01-01T09:48:00Z',
    taskId: 'TOWER-PATROL-NEW',
    verdict: 'PASS'
  });

  const selected = selectDotMonitorReport({
    issue8: ISSUE_8,
    comments8: [HIST_COMMENT_8],
    issue11: ISSUE_11,
    comments11: [newer11, older11], // intentionally unsorted
    nowMs,
    options: { liveConnected: true }
  });

  assert.equal(selected.state, 'valid');
  assert.equal(selected.sourceKind, 'live_patrol');
  assert.equal(selected.sourceLabel, '本次巡查資料（Issue #11）');
  assert.equal(selected.issueNumber, 11);
  assert.equal(selected.commentId, 9000000020);
  assert.equal(selected.taskId, 'TOWER-PATROL-NEW');
  assert.equal(selected.historicalCommentUrl, `https://github.com/${REPO}/issues/8#issuecomment-${DOT_MONITOR_COMMENT_ID}`);
  assert.equal(selected.historicalObservedAt, '2026-12-30T04:55:00Z');
  assert.equal(selected.continuousMonitoringStatus, 'NOT RUN');

  // Verify existing #8 historical report evaluation stays untouched
  const histOnly = evaluateDotMonitorReport(ISSUE_8, [HIST_COMMENT_8], nowMs, { liveConnected: true });
  assert.equal(histOnly.issueNumber, 8);
  assert.equal(histOnly.commentId, DOT_MONITOR_COMMENT_ID);
  assert.equal(histOnly.sourceKind, 'historical_evidence');
  assert.equal(histOnly.state, 'stale');
});

test('TOWER-LIVE-MONITOR-01: Newer valid FAIL/stale/blocker on #11 NEVER rolls back to older green #11 or #8', () => {
  const nowMs = Date.parse('2027-01-01T10:00:00Z');
  const olderGreen11 = makeMonitorComment({
    issueNumber: 11,
    commentId: 9000000010,
    createdAt: '2027-01-01T09:10:00Z',
    observedAt: '2027-01-01T09:08:00Z',
    taskId: 'TOWER-PATROL-GREEN',
    verdict: 'PASS'
  });
  const newerFail11 = makeMonitorComment({
    issueNumber: 11,
    commentId: 9000000025,
    createdAt: '2027-01-01T09:52:00Z',
    observedAt: '2027-01-01T09:50:00Z',
    taskId: 'TOWER-PATROL-FAIL',
    verdict: 'FAIL',
    blockers: ['upstream timeout detected']
  });

  const failSelected = selectDotMonitorReport({
    issue8: ISSUE_8,
    comments8: [HIST_COMMENT_8],
    issue11: ISSUE_11,
    comments11: [olderGreen11, newerFail11],
    nowMs,
    options: { liveConnected: true }
  });
  assert.equal(failSelected.commentId, 9000000025);
  assert.equal(failSelected.verdict, 'FAIL');
  assert.deepEqual(failSelected.blockers, ['upstream timeout detected']);
  assert.equal(failSelected.sourceKind, 'live_patrol');

  // Newer stale-observed report on #11 MUST NOT fall back to older green #8
  const stale11 = makeMonitorComment({
    issueNumber: 11,
    commentId: 9000000030,
    createdAt: '2027-01-01T09:55:00Z',
    observedAt: '2027-01-01T01:00:00Z', // > 6h old
    taskId: 'TOWER-PATROL-STALE',
    verdict: 'PASS'
  });
  const staleSelected = selectDotMonitorReport({
    issue8: ISSUE_8,
    comments8: [HIST_COMMENT_8],
    issue11: ISSUE_11,
    comments11: [stale11],
    nowMs,
    options: { liveConnected: true }
  });
  assert.equal(staleSelected.commentId, 9000000030);
  assert.equal(staleSelected.state, 'stale');
  assert.equal(staleSelected.freshnessState, 'stale');
});

test('TOWER-LIVE-MONITOR-01: Malicious/invalid #11 reports are rejected and do NOT mask failure with old #8 green', () => {
  const nowMs = Date.parse('2027-01-01T10:00:00Z');
  const badCases = [
    ['untrusted author', makeMonitorComment({ login: 'attacker-user', authorAssociation: 'NONE' })],
    ['missing author_association', makeMonitorComment({ authorAssociation: '' })],
    ['wrong repo URL', makeMonitorComment({ htmlUrl: 'https://github.com/other/repo/issues/11#issuecomment-9000000001' })],
    ['multi block', makeMonitorComment({ extraBlock: true })],
    ['secret leak', makeMonitorComment({ secret: 'ghp_1234567890abcdefghijklmnop' })],
    ['future observed_at', makeMonitorComment({ observedAt: '2027-01-01T12:00:00Z', createdAt: '2027-01-01T09:50:00Z' })],
    ['non-allowlisted evidence URL', makeMonitorComment({ evidence: ['https://drive.google.com/file/d/private'] })]
  ];

  for (const [label, badComment] of badCases) {
    const res = selectDotMonitorReport({
      issue8: ISSUE_8,
      comments8: [HIST_COMMENT_8],
      issue11: ISSUE_11,
      comments11: [badComment],
      nowMs,
      options: { liveConnected: true }
    });
    assert.equal(res.state, 'invalid', `${label} must be rejected as invalid`);
    assert.equal(res.sourceKind, 'live_patrol', `${label} must NOT fall back to old #8 green`);
    assert.equal(res.verdict, null, `${label} must have null verdict`);
  }

  // Duplicate comment ID is counted and never duplicated
  const c1 = makeMonitorComment({ commentId: 9000000077 });
  const dupRes = evaluateDotMonitorReport(ISSUE_11, [c1, { ...c1 }], nowMs, {
    expectedIssueNumber: 11,
    expectedCommentId: null,
    expectedTaskId: null,
    selectionMode: 'latest_valid',
    liveConnected: true
  });
  assert.equal(dupRes.state, 'valid');
  assert.equal(dupRes.rejectedCount.duplicate, 1);
});

test('TOWER-LIVE-MONITOR-01: Missing/offline #11 falls back cleanly to #8 historical evidence with shared-account & schedule caveats', () => {
  const nowMs = Date.parse('2027-01-01T10:00:00Z');
  const fallback = selectDotMonitorReport({
    issue8: ISSUE_8,
    comments8: [HIST_COMMENT_8],
    issue11: ISSUE_11,
    comments11: [], // no tower-monitor/v1 comment posted on #11 yet
    nowMs,
    options: { liveConnected: false }
  });
  assert.equal(fallback.sourceKind, 'historical_evidence');
  assert.equal(fallback.sourceLabel, '歷史證據（Issue #8）');
  assert.equal(fallback.issueNumber, 8);
  assert.equal(fallback.isOfflineSnapshot, true);
  assert.equal(fallback.identityAttestation, 'shared_account_unverified_agent');
  assert.equal(fallback.continuousMonitoringStatus, 'NOT RUN');

  // Self-claimed scheduled_unattended without independent platform proof stays auto_claimed_unverified
  const selfSched11 = makeMonitorComment({
    issueNumber: 11,
    commentId: 9000000088,
    createdAt: '2027-01-01T09:55:00Z',
    observedAt: '2027-01-01T09:53:00Z',
    executionMode: 'scheduled_unattended'
  });
  const schedRes = selectDotMonitorReport({
    issue8: ISSUE_8,
    comments8: [HIST_COMMENT_8],
    issue11: ISSUE_11,
    comments11: [selfSched11],
    nowMs,
    options: { liveConnected: true }
  });
  assert.equal(schedRes.executionMode, 'auto_claimed_unverified');
  assert.equal(schedRes.continuousMonitoringStatus, 'NOT RUN');
  assert.equal(schedRes.identityAttestation, 'shared_account_unverified_agent');
});

test('TOWER-LIVE-MONITOR-01: Provider hydrates #11 live monitor & renders explicit live/historical distinction with zero heartbeat', () => {
  const nowIso = '2027-01-01T10:00:00Z';
  const nowMs = Date.parse(nowIso);
  const baseSnapshot = sanitizePublicSnapshot(
    JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf8'))
  );
  const live11 = makeMonitorComment({
    issueNumber: 11,
    commentId: 9000000099,
    createdAt: '2027-01-01T09:55:00Z',
    observedAt: '2027-01-01T09:52:00Z',
    taskId: 'TOWER-LIVE-PATROL-99',
    verdict: 'PASS'
  });

  const merged = mergeLiveGitHubIntoRealSnapshot(
    baseSnapshot,
    {
      liveConnected: true,
      liveError: null,
      notModifiedCount: 0,
      rateLimit: null,
      commits: [],
      issues: [ISSUE_8, ISSUE_11],
      commentsByIssue: { 8: [HIST_COMMENT_8], 11: [live11] },
      tags: []
    },
    nowIso
  );

  const f6 = merged.floors.find((f) => f.floor === 6);
  assert.equal(f6.dotMonitor.sourceKind, 'live_patrol');
  assert.equal(f6.dotMonitor.sourceLabel, '本次巡查資料（Issue #11）');
  assert.equal(f6.dotMonitor.commentId, 9000000099);
  assert.equal(f6.continuousHeartbeatAt, null);
  assert.equal(f6.aiHeartbeatAt, null);

  const summary = computeTowerSummary(merged.floors, merged.tasks, nowMs);
  const monitorHtml = renderMonitorView({
    snapshot: merged,
    summary,
    nowMs,
    simFloor: 4,
    simStatus: 'working',
    swStatus: 'ok',
    pollPlan: { label: '60s' },
    appVersion: '0.3.4'
  });
  assert.match(monitorHtml, /本次巡查資料（Issue #11）/);
  assert.match(monitorHtml, /Issue #11 Comment 9000000099/);
  assert.match(monitorHtml, /持續監控：NOT RUN/);
});
