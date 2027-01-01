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
import { mergeLiveGitHubIntoRealSnapshot, RealTowerProvider } from '../src/data/provider.js';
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

test('TOWER-LIVE-MONITOR-01-R2: RealTowerProvider fetches #11 with per_page=100 so report beyond comment #20 is hydrated', async () => {
  const nowIso = '2027-01-01T10:05:00Z';
  const nowMs = Date.parse(nowIso);
  const baseSnapshot = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf8'));
  const requestedUrls = [];

  const comments11 = [];
  for (let i = 1; i <= 54; i++) {
    comments11.push({
      id: 8217000000 + i,
      html_url: `https://github.com/${REPO}/issues/11#issuecomment-${8217000000 + i}`,
      user: { login: 'momentxd-byte' },
      author_association: 'OWNER',
      created_at: new Date(Date.parse('2026-12-30T11:00:00Z') + i * 60_000).toISOString(),
      body: `regular comment #${i}`
    });
  }
  const latest55 = makeMonitorComment({
    issueNumber: 11,
    commentId: 8278449792,
    createdAt: '2027-01-01T10:00:00Z',
    observedAt: '2027-01-01T09:58:00Z',
    taskId: 'TOWER-PATROL-55',
    verdict: 'PASS'
  });
  comments11.push(latest55);

  const issue11With55 = { ...ISSUE_11, comments: 55, updated_at: '2027-01-01T10:00:00Z' };
  const issue8 = { ...ISSUE_8, comments: 1, updated_at: '2026-12-30T05:00:00Z' };

  const fakeFetch = async (url) => {
    requestedUrls.push(String(url));
    const headers = new Headers({
      'content-type': 'application/json',
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '50',
      'x-ratelimit-reset': String(Math.floor(nowMs / 1000) + 3600)
    });
    let data = [];
    if (String(url).includes('/rate_limit')) {
      data = { resources: { core: { limit: 60, remaining: 50, reset: Math.floor(nowMs / 1000) + 3600 } } };
    } else if (String(url).includes('/issues?')) {
      data = [issue11With55, issue8];
    } else if (String(url).includes('/issues/11/comments')) {
      data = comments11;
    } else if (String(url).includes('/issues/8/comments')) {
      data = [HIST_COMMENT_8];
    } else if (String(url).includes('/commits')) {
      data = [];
    } else if (String(url).includes('/tags')) {
      data = [];
    } else if (String(url).includes('base.json')) {
      data = baseSnapshot;
    }
    return new Response(JSON.stringify(data), { status: 200, headers });
  };

  const provider = new RealTowerProvider('https://example.invalid/base.json', {
    fetchImpl: fakeFetch,
    storage: { getItem: () => null, setItem: () => {} }
  });
  const snap = await provider.fetchSnapshot(nowMs, { manual: true });

  assert.ok(
    requestedUrls.some((u) => u.includes('/issues/11/comments?per_page=100&page=1')),
    `Expected per_page=100 pagination request for Issue #11, got: ${requestedUrls.join(', ')}`
  );
  const f6 = snap.floors.find((f) => f.floor === 6);
  assert.equal(f6.dotMonitor.sourceKind, 'live_patrol');
  assert.equal(f6.dotMonitor.commentId, 8278449792);
  assert.equal(f6.dotMonitor.taskId, 'TOWER-PATROL-55');
  assert.equal(f6.dotMonitor.state, 'valid');
});

test('TOWER-LIVE-MONITOR-01-R2: Rejects missing URL/created_at, non-OWNER, duplicate JSON keys, same-ID conflict, and cross-ID replay', () => {
  const nowMs = Date.parse('2027-01-01T10:05:00Z');

  // Missing comment.html_url
  const noCommentUrl = makeMonitorComment({ issueNumber: 11, commentId: 9100000001 });
  delete noCommentUrl.html_url;
  const r1 = selectDotMonitorReport({ issue8: ISSUE_8, comments8: [HIST_COMMENT_8], issue11: ISSUE_11, comments11: [noCommentUrl], nowMs });
  assert.equal(r1.state, 'invalid');

  // Missing issue.html_url
  const issueNoUrl = { ...ISSUE_11 };
  delete issueNoUrl.html_url;
  const cValid = makeMonitorComment({ issueNumber: 11, commentId: 9100000002 });
  const r2 = selectDotMonitorReport({ issue8: ISSUE_8, comments8: [HIST_COMMENT_8], issue11: issueNoUrl, comments11: [cValid], nowMs });
  assert.equal(r2.state, 'invalid');

  // Missing issue.created_at
  const issueNoCreated = { ...ISSUE_11 };
  delete issueNoCreated.created_at;
  const r3 = selectDotMonitorReport({ issue8: ISSUE_8, comments8: [HIST_COMMENT_8], issue11: issueNoCreated, comments11: [cValid], nowMs });
  assert.equal(r3.state, 'invalid');

  // Non-OWNER author_association
  const collab = makeMonitorComment({ issueNumber: 11, commentId: 9100000003, authorAssociation: 'COLLABORATOR' });
  const r4 = selectDotMonitorReport({ issue8: ISSUE_8, comments8: [HIST_COMMENT_8], issue11: ISSUE_11, comments11: [collab], nowMs });
  assert.equal(r4.state, 'invalid');

  // Duplicate JSON key in block
  const dupKeyComment = makeMonitorComment({ issueNumber: 11, commentId: 9100000004 });
  dupKeyComment.body = dupKeyComment.body.replace('"verdict": "PASS",', '"verdict": "FAIL",\n  "verdict": "PASS",');
  const r5 = selectDotMonitorReport({ issue8: ISSUE_8, comments8: [HIST_COMMENT_8], issue11: ISSUE_11, comments11: [dupKeyComment], nowMs });
  assert.equal(r5.state, 'invalid');

  // Same comment ID conflict (different body) -> fail closed invalid (never keeps first copy)
  const conflictA = makeMonitorComment({ issueNumber: 11, commentId: 9100000005, verdict: 'PASS' });
  const conflictB = makeMonitorComment({ issueNumber: 11, commentId: 9100000005, verdict: 'FAIL' });
  const r6 = selectDotMonitorReport({ issue8: ISSUE_8, comments8: [HIST_COMMENT_8], issue11: ISSUE_11, comments11: [conflictA, conflictB], nowMs });
  assert.equal(r6.state, 'invalid');
  assert.ok(r6.validationErrors.some((e) => e.includes('內容衝突')));

  // Cross-new-ID replay of same task_id + observed_at -> does NOT advance to replayed comment
  const orig = makeMonitorComment({
    issueNumber: 11,
    commentId: 9100000010,
    createdAt: '2027-01-01T09:50:00Z',
    observedAt: '2027-01-01T09:48:00Z',
    taskId: 'TOWER-REPLAY-CHECK',
    verdict: 'PASS'
  });
  const replay = makeMonitorComment({
    issueNumber: 11,
    commentId: 9100000011,
    createdAt: '2027-01-01T09:52:00Z',
    observedAt: '2027-01-01T09:48:00Z',
    taskId: 'TOWER-REPLAY-CHECK',
    verdict: 'PASS'
  });
  const r7 = selectDotMonitorReport({ issue8: ISSUE_8, comments8: [HIST_COMMENT_8], issue11: ISSUE_11, comments11: [orig, replay], nowMs });
  assert.equal(r7.commentId, 9100000010);
  assert.equal(r7.rejectedCount.duplicate, 1);
});

function makeSyntheticMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    dump: () => Object.fromEntries(map.entries())
  };
}

function makePlainComments(count, { startId = 8300000001, startIso = '2026-12-30T11:00:00Z' } = {}) {
  const startMs = Date.parse(startIso);
  const out = [];
  for (let i = 0; i < count; i++) {
    const id = startId + i;
    out.push({
      id,
      html_url: `https://github.com/${REPO}/issues/11#issuecomment-${id}`,
      user: { login: 'momentxd-byte' },
      author_association: 'OWNER',
      created_at: new Date(startMs + i * 60_000).toISOString(),
      body: `regular comment #${i + 1}`
    });
  }
  return out;
}

test('TOWER-LIVE-MONITOR-FINAL-RELEASE-01: Two consecutive refreshes handle normal 55 and normal 101 comments with zero extra API calls on unchanged metadata', async () => {
  const baseMs = Date.parse('2027-01-01T10:10:00Z');
  const headers = (ms) =>
    new Headers({
      'content-type': 'application/json',
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '50',
      'x-ratelimit-reset': String(Math.floor(ms / 1000) + 3600)
    });

  // Case A: 55 comments -> 1 GET on refresh 1, 0 comment GETs on refresh 2
  const comments55 = makePlainComments(55);
  const urls55 = [];
  const provider55 = new RealTowerProvider('https://example.invalid/base.json', {
    storage: makeSyntheticMemoryStorage(),
    minLiveGapMs: 0,
    minManualCooldownMs: 0,
    fetchImpl: async (url) => {
      const u = String(url);
      urls55.push(u);
      if (u.includes('/rate_limit')) {
        return new Response(JSON.stringify({ resources: { core: { limit: 60, remaining: 50, reset: Math.floor(baseMs / 1000) + 3600 } } }), { status: 200, headers: headers(baseMs) });
      }
      if (u.includes('/issues?')) {
        return new Response(JSON.stringify([{ ...ISSUE_11, comments: 55, updated_at: '2027-01-01T10:00:00Z' }]), { status: 200, headers: headers(baseMs) });
      }
      if (u.includes('/issues/11/comments?per_page=100&page=1')) {
        return new Response(JSON.stringify(comments55), { status: 200, headers: headers(baseMs) });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: headers(baseMs) });
    }
  });
  const r55a = await provider55.fetchLiveGitHub(baseMs, { manual: true });
  assert.equal(r55a.partialSync, false);
  assert.deepEqual(r55a.staleIssueNumbers, []);
  assert.equal(r55a.commentsByIssue[11].length, 55);
  assert.equal(urls55.filter((u) => u.includes('/issues/11/comments')).length, 1);

  const r55b = await provider55.fetchLiveGitHub(baseMs + 60_000, { manual: true });
  assert.equal(r55b.partialSync, false);
  assert.deepEqual(r55b.staleIssueNumbers, []);
  assert.equal(urls55.filter((u) => u.includes('/issues/11/comments')).length, 1, 'Unchanged complete 55-comment issue must reuse cache');

  // Case B: 101 comments -> 2 GETs on refresh 1, 0 comment GETs on refresh 2
  const comments101 = makePlainComments(101);
  const urls101 = [];
  const provider101 = new RealTowerProvider('https://example.invalid/base.json', {
    storage: makeSyntheticMemoryStorage(),
    minLiveGapMs: 0,
    minManualCooldownMs: 0,
    fetchImpl: async (url) => {
      const u = String(url);
      urls101.push(u);
      if (u.includes('/rate_limit')) {
        return new Response(JSON.stringify({ resources: { core: { limit: 60, remaining: 50, reset: Math.floor(baseMs / 1000) + 3600 } } }), { status: 200, headers: headers(baseMs) });
      }
      if (u.includes('/issues?')) {
        return new Response(JSON.stringify([{ ...ISSUE_11, comments: 101, updated_at: '2027-01-01T10:00:00Z' }]), { status: 200, headers: headers(baseMs) });
      }
      if (u.includes('/issues/11/comments?per_page=100&page=1')) {
        return new Response(JSON.stringify(comments101.slice(0, 100)), { status: 200, headers: headers(baseMs) });
      }
      if (u.includes('/issues/11/comments?per_page=100&page=2')) {
        return new Response(JSON.stringify(comments101.slice(100)), { status: 200, headers: headers(baseMs) });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: headers(baseMs) });
    }
  });
  const r101a = await provider101.fetchLiveGitHub(baseMs, { manual: true });
  assert.equal(r101a.partialSync, false);
  assert.deepEqual(r101a.staleIssueNumbers, []);
  assert.equal(r101a.commentsByIssue[11].length, 101);
  assert.equal(urls101.filter((u) => u.includes('/issues/11/comments')).length, 2);

  const r101b = await provider101.fetchLiveGitHub(baseMs + 60_000, { manual: true });
  assert.equal(r101b.partialSync, false);
  assert.deepEqual(r101b.staleIssueNumbers, []);
  assert.equal(urls101.filter((u) => u.includes('/issues/11/comments')).length, 2, 'Unchanged complete 101-comment issue must reuse cache');
});

test('TOWER-LIVE-MONITOR-FINAL-RELEASE-01: Truncated 101-comment fetch (page 2 HTTP 500) preserves stale/partial across 2nd refresh & cache reload until recovered', async () => {
  const baseMs = Date.parse('2027-01-01T10:12:00Z');
  const storage = makeSyntheticMemoryStorage();
  const comments101 = makePlainComments(101);
  comments101[100] = makeMonitorComment({
    issueNumber: 11,
    commentId: 8300000101,
    createdAt: '2027-01-01T10:05:00Z',
    observedAt: '2027-01-01T10:02:00Z',
    taskId: 'TOWER-LIVE-101-LATEST',
    verdict: 'PASS'
  });

  let page2Status = 500;
  let commentFetches = 0;
  const makeFetch = () => async (url) => {
    const u = String(url);
    const headers = new Headers({
      'content-type': 'application/json',
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '50',
      'x-ratelimit-reset': String(Math.floor(baseMs / 1000) + 3600)
    });
    if (u.includes('/rate_limit')) {
      return new Response(JSON.stringify({ resources: { core: { limit: 60, remaining: 50, reset: Math.floor(baseMs / 1000) + 3600 } } }), { status: 200, headers });
    }
    if (u.includes('/issues?')) {
      return new Response(JSON.stringify([{ ...ISSUE_11, comments: 101, updated_at: '2027-01-01T10:05:00Z' }]), { status: 200, headers });
    }
    if (u.includes('/issues/11/comments?per_page=100&page=1')) {
      commentFetches += 1;
      return new Response(JSON.stringify(comments101.slice(0, 100)), { status: 200, headers });
    }
    if (u.includes('/issues/11/comments?per_page=100&page=2')) {
      commentFetches += 1;
      if (page2Status !== 200) {
        return new Response(JSON.stringify({ message: 'upstream error' }), { status: page2Status, headers });
      }
      return new Response(JSON.stringify(comments101.slice(100)), { status: 200, headers });
    }
    return new Response(JSON.stringify([]), { status: 200, headers });
  };

  const provider = new RealTowerProvider('https://example.invalid/base.json', {
    storage,
    minLiveGapMs: 0,
    minManualCooldownMs: 0,
    fetchImpl: makeFetch()
  });

  // 1st refresh: page 1 HTTP 200, page 2 HTTP 500 -> stale=[11], partialSync=true, truncated page 1 NOT saved
  const r1 = await provider.fetchLiveGitHub(baseMs, { manual: true });
  assert.equal(r1.partialSync, true);
  assert.deepEqual(r1.staleIssueNumbers, [11]);
  assert.equal(r1.commentsByIssue[11], undefined, 'Truncated comments must not overwrite or populate accepted cache');
  assert.equal(commentFetches, 2);

  // 2nd refresh with IDENTICAL issue metadata -> MUST re-attempt & stay stale=[11], partialSync=true
  const r2 = await provider.fetchLiveGitHub(baseMs + 60_000, { manual: true });
  assert.equal(r2.partialSync, true);
  assert.deepEqual(r2.staleIssueNumbers, [11]);
  assert.equal(r2.commentsByIssue[11], undefined);
  assert.equal(commentFetches, 4, 'Incomplete issue must be re-fetched on 2nd refresh even when issue metadata is unchanged');

  // Fresh provider restored from persistent storage MUST preserve incomplete stale state
  const reloaded = new RealTowerProvider('https://example.invalid/base.json', {
    storage,
    minLiveGapMs: 0,
    minManualCooldownMs: 0,
    fetchImpl: makeFetch()
  });
  const degraded = reloaded._buildCachedDegradedBundle('offline cache fallback');
  assert.equal(degraded.partialSync, true);
  assert.deepEqual(degraded.staleIssueNumbers, [11]);

  // 3rd refresh: page 2 recovers with HTTP 200 -> complete 101 comments, stale=[], partialSync=false
  page2Status = 200;
  const r3 = await reloaded.fetchLiveGitHub(baseMs + 120_000, { manual: true });
  assert.equal(r3.partialSync, false);
  assert.deepEqual(r3.staleIssueNumbers, []);
  assert.equal(r3.commentsByIssue[11].length, 101);
  assert.equal(r3.commentsByIssue[11][100].id, 8300000101);
});

test('TOWER-LIVE-MONITOR-FINAL-RELEASE-01: Cross-page same-comment-ID conflict is rejected as incomplete/stale instead of silently overwriting', async () => {
  const baseMs = Date.parse('2027-01-01T10:15:00Z');
  const commentsPage1 = makePlainComments(100);
  const conflictingComment = {
    ...commentsPage1[99],
    body: 'CONFLICTING MUTATED BODY ON PAGE 2'
  };
  const headers = new Headers({
    'content-type': 'application/json',
    'x-ratelimit-limit': '60',
    'x-ratelimit-remaining': '50',
    'x-ratelimit-reset': String(Math.floor(baseMs / 1000) + 3600)
  });

  const provider = new RealTowerProvider('https://example.invalid/base.json', {
    storage: makeSyntheticMemoryStorage(),
    minLiveGapMs: 0,
    minManualCooldownMs: 0,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/rate_limit')) {
        return new Response(JSON.stringify({ resources: { core: { limit: 60, remaining: 50, reset: Math.floor(baseMs / 1000) + 3600 } } }), { status: 200, headers });
      }
      if (u.includes('/issues?')) {
        return new Response(JSON.stringify([{ ...ISSUE_11, comments: 101, updated_at: '2027-01-01T10:05:00Z' }]), { status: 200, headers });
      }
      if (u.includes('/issues/11/comments?per_page=100&page=1')) {
        return new Response(JSON.stringify(commentsPage1), { status: 200, headers });
      }
      if (u.includes('/issues/11/comments?per_page=100&page=2')) {
        return new Response(JSON.stringify([conflictingComment]), { status: 200, headers });
      }
      return new Response(JSON.stringify([]), { status: 200, headers });
    }
  });

  const res = await provider.fetchLiveGitHub(baseMs, { manual: true });
  assert.equal(res.partialSync, true);
  assert.deepEqual(res.staleIssueNumbers, [11]);
  assert.equal(res.commentsByIssue[11], undefined, 'Conflicting cross-page payload must not be promoted into accepted cache');
});

