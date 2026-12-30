import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  buildCanonicalRelayReply,
  evaluateRelayIssue,
  applySupersedingRelations,
  isTrustedCommentAuthor,
  evaluateAgentIdentityAttestation
} from '../src/data/relayLifecycle.js';
import { evaluateStallStatus, computeTowerSummary } from '../src/data/statusRules.js';
import { isAllowedPublicUrl, sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { mergeLiveGitHubIntoRealSnapshot } from '../src/data/provider.js';

function makeRelayBody(obj) {
  return `<!-- AI-RELAY-V1 -->\n\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`;
}

const DISPATCH_ISSUE = {
  number: 50,
  title: '[RELAY][TOWER-COOP-099] V0.3.2 Canonical Test',
  state: 'open',
  comments: 1,
  html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/50',
  created_at: '2026-12-30T02:00:00Z',
  updated_at: '2026-12-30T02:05:00Z',
  body: makeRelayBody({
    protocol: 'ai-relay/v1',
    mode: 'B',
    task_id: 'TOWER-COOP-099',
    sender: 'chatgpt-external',
    receiver: 'antigravity-remote',
    status: 'DISPATCHED',
    nonce: 'nonce-v032-canonical',
    created_at: '2026-12-30T02:00:00Z',
    expires_at: '2026-12-30T03:30:00Z',
    task: { type: 'isolated_cooperation_test', instruction: 'Calculate 29x41' },
    result: null
  })
};

test('V0.3.2 Item 1: Canonical ai-relay/v1 Mode B reply builder & strict missing-field rejection', () => {
  const canonical = buildCanonicalRelayReply({
    taskId: 'TOWER-COOP-099',
    nonce: 'nonce-v032-canonical',
    sender: 'antigravity-remote',
    receiver: 'chatgpt-external',
    status: 'COMPLETED',
    verdict: 'PASS',
    executedAt: '2026-12-30T02:05:00Z',
    executionMode: 'manual_github',
    extraResult: { expression: '29 * 41', answer: 1189 }
  });

  assert.equal(canonical.protocol, 'ai-relay/v1');
  assert.equal(canonical.mode, 'B');
  assert.equal(canonical.result.verdict, 'PASS');
  assert.equal(canonical.result.executed_at, '2026-12-30T02:05:00Z');
  assert.equal(canonical.result.execution_mode, 'manual_github');
  assert.equal(canonical.result.answer, 1189);

  const okComment = {
    created_at: '2026-12-30T02:05:05Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    performed_via_github_app: { slug: 'antigravity-for-github' },
    body: makeRelayBody(canonical)
  };
  const okEval = evaluateRelayIssue(DISPATCH_ISSUE, [okComment], Date.parse('2026-12-30T02:10:00Z'));
  assert.equal(okEval.taskState, 'completed');
  assert.equal(okEval.verifiedVerdict, 'PASS');
  assert.equal(okEval.receptionMode, 'manual_github');
  assert.equal(okEval.replySelfReportedAt, '2026-12-30T02:05:00Z');
  assert.equal(okEval.replyContinuousHeartbeatAt, null);
  assert.equal(okEval.replyAiHeartbeatAt, null);
  assert.equal(okEval.replyGithubActivityAt, '2026-12-30T02:05:05Z');

  // Missing protocol, missing mode, missing result.executed_at, missing result.execution_mode must all fail canonical validation!
  const missingProto = { ...canonical };
  delete missingProto.protocol;
  const missingMode = { ...canonical };
  delete missingMode.mode;
  const missingExecAt = { ...canonical, result: { verdict: 'PASS', execution_mode: 'manual_github' } };
  const missingExecMode = { ...canonical, result: { verdict: 'PASS', executed_at: '2026-12-30T02:05:00Z' } };
  const missingVerdict = { ...canonical, result: { executed_at: '2026-12-30T02:05:00Z', execution_mode: 'manual_github' } };

  for (const badPayload of [missingProto, missingMode, missingExecAt, missingExecMode, missingVerdict]) {
    const res = evaluateRelayIssue(
      DISPATCH_ISSUE,
      [{ ...okComment, body: makeRelayBody(badPayload) }],
      Date.parse('2026-12-30T02:10:00Z')
    );
    assert.equal(res.verifiedVerdict, null);
    assert.notEqual(res.taskState, 'completed');
  }
});

test('V0.3.2 Item 1 Compatibility: Historical Issue #5 legacy top-level format is explicitly marked legacy_incompatible and NEVER defaulted to PASS', () => {
  const issue5LegacyReply = {
    created_at: '2026-12-30T02:10:42Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-COOP-099',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'COMPLETED',
      nonce: 'nonce-v032-canonical',
      executed_at: '2026-12-30T02:10:40Z',
      execution_mode: 'scheduled_one_off_autonomous_wakeup',
      verdict: 'PASS',
      result: { expression: '29 * 41', answer: 1189 }
    })
  };

  const res = evaluateRelayIssue(DISPATCH_ISSUE, [issue5LegacyReply], Date.parse('2026-12-30T02:15:00Z'));
  assert.equal(res.verifiedVerdict, null);
  assert.equal(res.taskState, 'incompatible_legacy');
  assert.equal(res.ackStatus, 'UNVERIFIED');
  assert.equal(res.receptionMode, 'legacy_incompatible');
  assert.equal(res.acceptance, '不相容舊格式（未驗證）');
  assert.equal(res.legacyIncompatibleRepliesCount, 1);
  assert.ok(res.compatibilityNote.includes('不默認 PASS'));

  // Must NOT inflate floor passSampleCount or completedToday
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const baseF5Samples = base.floors.find((f) => f.floor === 5).passSampleCount;
  const merged = mergeLiveGitHubIntoRealSnapshot(
    base,
    { liveConnected: true, commits: [], tags: [], issues: [DISPATCH_ISSUE], commentsByIssue: { 50: [issue5LegacyReply] } },
    '2026-12-30T02:15:00Z'
  );
  const f5 = merged.floors.find((f) => f.floor === 5);
  assert.equal(f5.passSampleCount, baseF5Samples);
  const task = merged.tasks.find((t) => t.id === 'TOWER-COOP-099');
  assert.equal(task.state, 'incompatible_legacy');
  assert.equal(task.progress, null);
  assert.notEqual(task.acceptance, 'PASS');
});

test('V0.3.2 Item 2: Explicit author_association required, shared-account caveat enforced, and bad executed_at rejected', () => {
  // Missing or null author_association MUST be rejected!
  assert.equal(isTrustedCommentAuthor({ user: { login: 'momentxd-byte' } }), false);
  assert.equal(isTrustedCommentAuthor({ user: { login: 'momentxd-byte' }, author_association: null }), false);
  assert.equal(isTrustedCommentAuthor({ user: { login: 'momentxd-byte' }, author_association: 'NONE' }), false);
  assert.equal(isTrustedCommentAuthor({ user: { login: 'stranger' }, author_association: 'OWNER' }), false);
  assert.equal(isTrustedCommentAuthor({ user: { login: 'momentxd-byte' }, author_association: 'OWNER' }), true);

  // Shared-account identity attestation distinguishes app slug vs unverified agent
  const noApp = evaluateAgentIdentityAttestation({ user: { login: 'momentxd-byte' } }, 'chatgpt-external');
  assert.equal(noApp.attestation, 'shared_account_unverified_agent');
  assert.ok(noApp.note.includes('共用帳號不等於獨立代理身分已驗證'));

  const matchingApp = evaluateAgentIdentityAttestation(
    { user: { login: 'momentxd-byte' }, performed_via_github_app: { slug: 'chatgpt-codex-connector' } },
    'chatgpt-external'
  );
  assert.equal(matchingApp.attestation, 'app_attested_shared_account');
  assert.ok(matchingApp.note.includes('共用帳號仍不等於獨立使用者身分'));

  const mismatchedApp = evaluateAgentIdentityAttestation(
    { user: { login: 'momentxd-byte' }, performed_via_github_app: { slug: 'antigravity-for-github' } },
    'chatgpt-external'
  );
  assert.equal(mismatchedApp.attestation, 'shared_account_unverified_agent');
  assert.ok(mismatchedApp.note.includes('不符'));

  // Future executed_at (after comment.created_at) and pre-dispatch executed_at must be rejected!
  const baseCanonical = buildCanonicalRelayReply({
    taskId: 'TOWER-COOP-099',
    nonce: 'nonce-v032-canonical',
    sender: 'antigravity-remote',
    receiver: 'chatgpt-external',
    status: 'COMPLETED',
    verdict: 'PASS',
    executedAt: '2026-12-30T02:20:00Z', // 15 min AFTER comment created_at!
    executionMode: 'manual_github'
  });
  const futureExecComment = {
    created_at: '2026-12-30T02:05:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody(baseCanonical)
  };
  const futureRes = evaluateRelayIssue(DISPATCH_ISSUE, [futureExecComment], Date.parse('2026-12-30T02:25:00Z'));
  assert.equal(futureRes.verifiedVerdict, null);
  assert.equal(futureRes.invalidRepliesRejected, 1);

  // executed_at AFTER expires_at must be rejected as expired!
  const lateExecPayload = buildCanonicalRelayReply({
    taskId: 'TOWER-COOP-099',
    nonce: 'nonce-v032-canonical',
    sender: 'antigravity-remote',
    receiver: 'chatgpt-external',
    status: 'COMPLETED',
    verdict: 'PASS',
    executedAt: '2026-12-30T03:35:00Z',
    executionMode: 'manual_github'
  });
  const lateExecComment = {
    created_at: '2026-12-30T03:29:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody(lateExecPayload)
  };
  const lateRes = evaluateRelayIssue(DISPATCH_ISSUE, [lateExecComment], Date.parse('2026-12-30T03:29:30Z'));
  assert.equal(lateRes.verifiedVerdict, null);
  assert.equal(lateRes.expiredRepliesRejected, 1);
});

test('V0.3.2 Item 3: Un-ACKed task shows pending_ack (never working/stalled); post-ACK stall timer never carries over prior task time', () => {
  // 3A. Un-ACKed task dispatched to 5F Antigravity must be pending_ack, NOT in_progress / working!
  const unackedEval = evaluateRelayIssue(DISPATCH_ISSUE, [], Date.parse('2026-12-30T02:45:00Z'));
  assert.equal(unackedEval.taskState, 'pending_ack');
  assert.equal(unackedEval.ackStatus, 'PENDING_ACK');
  assert.equal(unackedEval.acceptance, '等待接收');
  assert.equal(unackedEval.ackedAt, null);

  const pendingAgent = {
    floor: 5,
    name: 'Antigravity',
    status: 'blocked',
    ackStatus: 'PENDING_ACK',
    currentTask: {
      id: 'TOWER-COOP-099',
      title: '等待接收',
      ack: 'PENDING_ACK',
      ackedAt: null,
      lastProgressAt: '2026-12-30T00:10:00Z' // stale time from a previous task!
    }
  };
  const pendingStall = evaluateStallStatus(pendingAgent, Date.parse('2026-12-30T02:45:00Z'));
  assert.equal(pendingStall.isStalled, false);
  assert.equal(pendingStall.code, 'PENDING_RECEPTION');

  // 3B. ACKed 5 minutes ago -> even if stale lastProgressAt from prior task is 2 hours old, MUST NOT stall!
  const freshlyAckedAgent = {
    floor: 5,
    name: 'Antigravity',
    status: 'working',
    ackStatus: 'ACKED',
    currentTask: {
      id: 'TOWER-V032',
      title: 'V0.3.2',
      ack: 'ACKED',
      ackedAt: '2026-12-30T02:40:00Z',
      lastProgressAt: '2026-12-30T00:15:00Z' // carried-over older task timestamp MUST be ignored!
    }
  };
  const freshRes = evaluateStallStatus(freshlyAckedAgent, Date.parse('2026-12-30T02:45:00Z'));
  assert.equal(freshRes.isStalled, false);
  assert.equal(freshRes.code, 'HEALTHY');

  // 3C. ACKed 45 minutes ago with NO credible post-ACK progress -> genuine SUSPECTED_STALL!
  const genuineStall = evaluateStallStatus(freshlyAckedAgent, Date.parse('2026-12-30T03:25:00Z'));
  assert.equal(genuineStall.isStalled, true);
  assert.equal(genuineStall.code, 'SUSPECTED_STALL');
  assert.equal(genuineStall.minutesWithoutProgress, 45);
});

test('V0.3.2 Item 4: Verifiable superseding relations & per-task commit SHA (never stamping unrelated latest commit)', () => {
  const iss1 = {
    number: 1,
    title: '[RELAY][TOWER-V02-REV]',
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/1',
    created_at: '2026-12-30T00:39:46Z',
    updated_at: '2026-12-30T00:39:46Z',
    body: makeRelayBody({
      task_id: 'TOWER-V02-REV',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'DISPATCHED',
      nonce: 'n-1',
      created_at: '2026-12-30T00:39:46Z',
      expires_at: '2026-12-30T02:09:46Z',
      result: null
    })
  };
  const iss2 = {
    number: 2,
    title: '[RELAY][TOWER-V03-REV]',
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/2',
    created_at: '2026-12-30T01:09:16Z',
    updated_at: '2026-12-30T01:09:16Z',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V03-REV',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'DISPATCHED',
      nonce: 'n-2',
      created_at: '2026-12-30T01:09:16Z',
      expires_at: '2026-12-30T02:39:16Z',
      task: { type: 'technical_review', commit_sha: '710da5700496a2de13428eee443aa6454f6e8f81' },
      result: null
    })
  };
  const iss3 = {
    number: 3,
    title: '[RELAY][TOWER-V031-REV]',
    state: 'open',
    comments: 1,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/3',
    created_at: '2026-12-30T01:28:50Z',
    updated_at: '2026-12-30T01:31:04Z',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V031-REV',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'DISPATCHED',
      nonce: 'n-3',
      created_at: '2026-12-30T01:28:50Z',
      expires_at: '2026-12-30T02:58:50Z',
      task: {
        type: 'technical_review',
        commit_sha: 'd4bdd8ab6c916f1500fe04ec0922f99b4289328d',
        preserved_releases: { 'v0.3.0': '710da5700496a2de13428eee443aa6454f6e8f81 (release/v0.3)' }
      },
      result: null
    })
  };
  const iss3Reply = {
    created_at: '2026-12-30T01:31:04Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    performed_via_github_app: { slug: 'chatgpt-codex-connector' },
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V031-REV',
      nonce: 'n-3',
      sender: 'chatgpt-external',
      receiver: 'antigravity-remote',
      status: 'COMPLETED',
      result: {
        verdict: 'CONDITIONAL_PASS',
        executed_at: '2026-12-30T01:30:52Z',
        execution_mode: 'manual_github',
        reviewed_sha: 'd4bdd8ab6c916f1500fe04ec0922f99b4289328d'
      }
    })
  };
  const iss4 = {
    number: 4,
    title: '[RELAY][TOWER-COOP-001]',
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/4',
    created_at: '2026-12-30T01:50:48Z',
    updated_at: '2026-12-30T01:50:48Z',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-COOP-001',
      sender: 'chatgpt-external',
      receiver: 'antigravity-remote',
      status: 'DISPATCHED',
      nonce: 'n-4',
      created_at: '2026-12-30T01:50:36Z',
      expires_at: '2026-12-30T03:20:36Z',
      result: null
    })
  };
  const iss5 = {
    number: 5,
    title: '[RELAY][TOWER-COOP-002]',
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/5',
    created_at: '2026-12-30T02:08:27Z',
    updated_at: '2026-12-30T02:08:27Z',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-COOP-002',
      sender: 'ai-team-tower-p0-dispatcher',
      receiver: 'antigravity-remote',
      status: 'DISPATCHED',
      nonce: 'n-5',
      created_at: '2026-12-30T02:08:26Z',
      expires_at: '2026-12-30T03:38:26Z',
      prior_round_reference: { issue_number: 4, task_id: 'TOWER-COOP-001' },
      result: null
    })
  };

  const nowIso = '2026-12-30T02:55:00Z';
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const unrelatedLatestSha = 'deadbeef1234567890abcdef1234567890abcdef';
  const merged = mergeLiveGitHubIntoRealSnapshot(
    base,
    {
      liveConnected: true,
      commits: [{ sha: unrelatedLatestSha, commit: { message: 'chore: unrelated', committer: { date: nowIso } } }],
      tags: [],
      issues: [iss1, iss2, iss3, iss4, iss5],
      commentsByIssue: { 3: [iss3Reply] }
    },
    nowIso
  );

  const t1 = merged.tasks.find((t) => t.id === 'TOWER-V02-REV');
  const t2 = merged.tasks.find((t) => t.id === 'TOWER-V03-REV');
  const t3 = merged.tasks.find((t) => t.id === 'TOWER-V031-REV');
  const t4 = merged.tasks.find((t) => t.id === 'TOWER-COOP-001');
  const t5 = merged.tasks.find((t) => t.id === 'TOWER-COOP-002');

  assert.equal(t1.state, 'expired');
  assert.equal(t1.sha, null); // NEVER stamped with deadbeef!
  assert.equal(t2.state, 'superseded');
  assert.equal(t2.supersededBy, 'TOWER-V031-REV (#3)');
  assert.equal(t2.sha, '710da5700496a2de13428eee443aa6454f6e8f81'); // Own SHA, NOT deadbeef!
  assert.equal(t3.state, 'completed');
  assert.equal(t3.sha, 'd4bdd8ab6c916f1500fe04ec0922f99b4289328d');
  assert.equal(t4.state, 'superseded');
  assert.equal(t4.supersededBy, 'TOWER-COOP-002 (#5)');
  assert.equal(t4.sha, null); // Arithmetic test has NO commit SHA!
  assert.equal(t5.state, 'pending_ack');
  assert.equal(t5.sha, null);

  // Superseded & expired tasks MUST NOT inflate completedToday or activeTasks!
  const summary = computeTowerSummary(merged.floors, [t1, t2, t3, t4, t5], Date.parse(nowIso));
  assert.equal(summary.completedToday, 1); // Only t3!
  assert.equal(summary.activeTasks, 1); // Only t5 (pending_ack)!
});

test('V0.3.2 Security: Exact URL path boundaries block prefix-confusion, path-traversal, credentials, and HTTP', () => {
  assert.equal(isAllowedPublicUrl('https://github.com/momentxd-byte/ai-team-tower'), true);
  assert.equal(isAllowedPublicUrl('https://github.com/momentxd-byte/ai-team-tower/issues/6'), true);
  assert.equal(isAllowedPublicUrl('https://momentxd-byte.github.io/ai-team-tower/'), true);

  // Must REJECT prefix-confusion & traversal!
  assert.equal(isAllowedPublicUrl('https://github.com/momentxd-byte/ai-team-tower-evil/steal'), false);
  assert.equal(isAllowedPublicUrl('https://github.com/momentxd-byte/ai-team-tower/../../other-repo'), false);
  assert.equal(isAllowedPublicUrl('https://momentxd-byte.github.io/ai-team-tower-phish/'), false);
  assert.equal(isAllowedPublicUrl('http://github.com/momentxd-byte/ai-team-tower/issues/6'), false);
  assert.equal(isAllowedPublicUrl('https://user:pass@github.com/momentxd-byte/ai-team-tower'), false);

  const sanitized = sanitizePublicSnapshot({
    schemaVersion: 'tower-telemetry/v3.2',
    isMock: false,
    reviewHandoff: {
      issueNumber: 6,
      issueUrl: 'https://github.com/momentxd-byte/ai-team-tower-evil/issues/6',
      blockerReason: 'See https://github.com/momentxd-byte/ai-team-tower-evil/phish'
    },
    floors: [],
    tasks: []
  });
  assert.equal(sanitized.reviewHandoff.issueUrl, null);
  assert.ok(sanitized.reviewHandoff.blockerReason.includes('[redacted-url]'));
});

test('V0.3.2 Review Fix 1: Non-relay issue validates direction & executed_at bounds, distinguishes author delivery vs independent review, never counts no-nonce reply as strict relay PASS', () => {
  const nonRelayIssue = {
    number: 6,
    title: '[TOWER-V032] 交接協議一致性與真實工作狀態修復',
    state: 'open',
    comments: 4,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/6',
    created_at: '2026-12-30T02:14:07Z',
    updated_at: '2026-12-30T03:05:00Z',
    body: '## 派工：ChatGPT → Antigravity\n\n目標：V0.3.2 修復。'
  };

  // Wrong direction (muse -> dot) & reversed ACK direction must be rejected
  const wrongDirComment = {
    created_at: '2026-12-30T02:20:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      sender: 'muse',
      receiver: 'dot',
      status: 'COMPLETED',
      result: { verdict: 'PASS', executed_at: '2026-12-30T02:19:50Z', execution_mode: 'manual_github' }
    })
  };
  const badFutureExec = {
    created_at: '2026-12-30T02:25:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'COMPLETED',
      result: { verdict: 'PASS', executed_at: '2026-12-30T02:40:00Z', execution_mode: 'manual_github' }
    })
  };
  const badPreDispatchExec = {
    created_at: '2026-12-30T02:26:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'COMPLETED',
      result: { verdict: 'PASS', executed_at: '2026-12-30T01:50:00Z', execution_mode: 'manual_github' }
    })
  };
  const rejectedOnly = evaluateRelayIssue(
    nonRelayIssue,
    [wrongDirComment, badFutureExec, badPreDispatchExec],
    Date.parse('2026-12-30T02:30:00Z')
  );
  assert.equal(rejectedOnly.invalidRepliesRejected, 3);
  assert.equal(rejectedOnly.ackStatus, 'PENDING_ACK');
  assert.equal(rejectedOnly.taskState, 'pending_ack');
  assert.equal(rejectedOnly.verifiedVerdict, null);

  // Author self-delivery (`antigravity-remote -> chatgpt-external`) MUST NOT become strict relay PASS
  const authorDelivery = {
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
        executed_at: '2026-12-30T03:04:35Z',
        execution_mode: 'manual_github',
        candidate_sha: '89b45c47ea5b9fb858862f523fc71b6424fe9457'
      }
    })
  };
  const afterAuthor = evaluateRelayIssue(nonRelayIssue, [authorDelivery], Date.parse('2026-12-30T03:10:00Z'));
  assert.equal(afterAuthor.authorDeliveryReceived, true);
  assert.equal(afterAuthor.nonRelayReviewReceived, false);
  assert.equal(afterAuthor.verifiedVerdict, null);
  // V0.3.3 Requirement 3: Delivered candidate awaiting review MUST be awaiting_review, NEVER in_progress!
  assert.equal(afterAuthor.taskState, 'awaiting_review');
  assert.equal(afterAuthor.acceptance, '作者已交付（待獨立審查）');

  // Independent reviewer reply without nonce (`chatgpt-external -> antigravity-remote`) is separated & NEVER strict relay PASS
  const independentNoNonceReview = {
    created_at: '2026-12-30T03:25:48Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-V032',
      nonce: null,
      sender: 'chatgpt-external',
      receiver: 'antigravity-remote',
      status: 'COMPLETED',
      result: { verdict: 'PASS', executed_at: '2026-12-30T03:25:40Z', execution_mode: 'manual_github' }
    })
  };
  const afterIndep = evaluateRelayIssue(
    nonRelayIssue,
    [authorDelivery, independentNoNonceReview],
    Date.parse('2026-12-30T03:26:00Z')
  );
  assert.equal(afterIndep.nonRelayReviewReceived, true);
  assert.equal(afterIndep.verifiedVerdict, null);
  assert.notEqual(afterIndep.acceptance, 'PASS');
  assert.ok(afterIndep.acceptance.includes('無 nonce'));
});

test('V0.3.2 Review Fix 2: Untrusted ACK self-reported timestamp (after comment or before dispatch) falls back strictly to GitHub comment.created_at', () => {
  // 2A. ACK self-reported time AFTER GitHub comment created_at -> must fall back to comment.created_at
  const futureAck = {
    created_at: '2026-12-30T02:05:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-COOP-099',
      nonce: 'nonce-v032-canonical',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'ACK',
      acked_at: '2026-12-30T02:30:00Z' // 25 min AFTER GitHub comment!
    })
  };
  const rFuture = evaluateRelayIssue(DISPATCH_ISSUE, [futureAck], Date.parse('2026-12-30T02:10:00Z'));
  assert.equal(rFuture.ackStatus, 'ACKED');
  assert.equal(rFuture.ackedAt, '2026-12-30T02:05:00Z');
  assert.equal(rFuture.replySelfReportedAt, null);
  assert.equal(rFuture.replyAiHeartbeatAt, null);

  // 2B. ACK self-reported time BEFORE dispatch created_at -> must fall back to comment.created_at
  const preDispatchAck = {
    created_at: '2026-12-30T02:06:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-COOP-099',
      nonce: 'nonce-v032-canonical',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'ACK',
      acked_at: '2026-12-30T01:30:00Z' // 30 min BEFORE dispatch!
    })
  };
  const rPre = evaluateRelayIssue(DISPATCH_ISSUE, [preDispatchAck], Date.parse('2026-12-30T02:10:00Z'));
  assert.equal(rPre.ackedAt, '2026-12-30T02:06:00Z');
  assert.equal(rPre.replySelfReportedAt, null);
  assert.equal(rPre.replyAiHeartbeatAt, null);

  // 2C. Valid ACK self-reported time within [dispatch, comment] -> accepted as self-reported timestamp (NEVER continuous heartbeat!)
  const validAck = {
    created_at: '2026-12-30T02:06:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1',
      mode: 'B',
      task_id: 'TOWER-COOP-099',
      nonce: 'nonce-v032-canonical',
      sender: 'antigravity-remote',
      receiver: 'chatgpt-external',
      status: 'ACK',
      acked_at: '2026-12-30T02:05:55Z'
    })
  };
  const rValid = evaluateRelayIssue(DISPATCH_ISSUE, [validAck], Date.parse('2026-12-30T02:10:00Z'));
  assert.equal(rValid.ackedAt, '2026-12-30T02:05:55Z');
  assert.equal(rValid.replySelfReportedAt, '2026-12-30T02:05:55Z');
  assert.equal(rValid.replyContinuousHeartbeatAt, null);
  assert.equal(rValid.replyAiHeartbeatAt, null);
});

test('V0.3.2 Review Fix 3: Unrelated post-ACK repo commits never count as task progress; explicitly linked commits do', () => {
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const iss6 = {
    number: 6,
    title: '[TOWER-V032] 交接協議一致性與真實工作狀態修復',
    state: 'open',
    comments: 1,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/6',
    created_at: '2026-12-30T02:14:07Z',
    updated_at: '2026-12-30T02:52:25Z',
    body: '## 派工：ChatGPT → Antigravity\n\n目標：V0.3.2。'
  };
  const ack6 = {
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
      acked_at: '2026-12-30T02:52:20Z',
      execution_mode: 'manual_github'
    })
  };

  // Unrelated commit AFTER ACK -> MUST NOT advance task's verifiedActivityAt or lastProgressAt!
  const withUnrelated = mergeLiveGitHubIntoRealSnapshot(
    base,
    {
      liveConnected: true,
      commits: [
        {
          sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          commit: { message: 'chore: unrelated typo fix', committer: { date: '2026-12-30T03:15:00Z' } }
        }
      ],
      tags: [],
      issues: [iss6],
      commentsByIssue: { 6: [ack6] }
    },
    '2026-12-30T03:20:00Z'
  );
  const f5Unrelated = withUnrelated.floors.find((f) => f.floor === 5);
  assert.equal(f5Unrelated.currentTask.ackedAt, '2026-12-30T02:52:20Z');
  assert.equal(f5Unrelated.currentTask.verifiedActivityAt, '2026-12-30T02:52:25Z'); // comment time, NOT 03:15:00Z unrelated commit!

  // Explicitly linked commit (references #6 or TOWER-V032) AFTER ACK -> DOES advance verifiedActivityAt!
  const withLinked = mergeLiveGitHubIntoRealSnapshot(
    base,
    {
      liveConnected: true,
      commits: [
        {
          sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          commit: { message: 'fix(v0.3.2): harden non-relay rules for #6 (TOWER-V032)', committer: { date: '2026-12-30T03:18:00Z' } }
        }
      ],
      tags: [],
      issues: [iss6],
      commentsByIssue: { 6: [ack6] }
    },
    '2026-12-30T03:20:00Z'
  );
  const f5Linked = withLinked.floors.find((f) => f.floor === 5);
  assert.equal(f5Linked.currentTask.verifiedActivityAt, '2026-12-30T03:18:00Z');
});
