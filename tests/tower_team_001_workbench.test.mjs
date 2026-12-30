import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  WORKBENCH_STAGES,
  AUXILIARY_OFFICE_SEATS,
  countUniqueTeamMembers,
  assertSeatDispatchAllowed,
  sanitizePrivateProjectSummary,
  evaluateWorkbenchTask,
  evaluateCrossAgentChain
} from '../src/data/relayWorkbench.js';
import { evaluateRelayIssue } from '../src/data/relayLifecycle.js';
import { mergeLiveGitHubIntoRealSnapshot } from '../src/data/provider.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { computeTowerSummary } from '../src/data/statusRules.js';

const TRUSTED_USER = { login: 'momentxd-byte' };
const FULL_SHA = '0a289b3a883884ad2f5f2e2e48bac7a998c449cb';

function makeRelayBody(payload, closed = true) {
  return `<!-- AI-RELAY-V1 -->\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`${closed ? '\n<!-- /AI-RELAY-V1 -->' : ''}`;
}

test('TOWER-TEAM-001 P0-1: Full isolated lifecycle replay (PENDING_ACK -> ACK -> START -> AWAITING_APPROVAL -> DELIVERED -> REVIEW PASS -> NEXT_TASK)', () => {
  assert.equal(WORKBENCH_STAGES.length, 11);

  const spec = {
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    coordinator: 'dot',
    dispatched_at: '2026-12-30T09:23:14Z',
    expires_at: '2026-12-30T12:00:00Z',
    source_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11'
  };
  const nowMs = Date.parse('2026-12-30T10:30:00Z');

  // Step 0: No events -> pending_ack (never in_progress)
  const s0 = evaluateWorkbenchTask(spec, [], nowMs);
  assert.equal(s0.stage, 'pending_ack');
  assert.equal(s0.businessStarted, false);
  assert.equal(s0.businessCompleted, false);
  assert.equal(s0.nextTaskReady, false);

  // Step 1: ACK only -> acked (STRICTLY NOT in_progress!)
  const evAck = {
    id: 101,
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    actor: 'antigravity-remote',
    stage: 'ACK',
    created_at: '2026-12-30T09:30:00Z',
    execution_mode: 'manual_github',
    user: TRUSTED_USER,
    author_association: 'OWNER',
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-101'
  };
  const s1 = evaluateWorkbenchTask(spec, [evAck], nowMs);
  assert.equal(s1.stage, 'acked');
  assert.equal(s1.businessStarted, false);
  assert.equal(s1.businessCompleted, false);
  assert.equal(s1.nextTaskReady, false);

  // Step 2: Business START with verifiable evidence -> in_progress
  const evStart = {
    id: 102,
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    actor: 'antigravity-remote',
    stage: 'START',
    started_at: '2026-12-30T09:35:00Z',
    created_at: '2026-12-30T09:36:00Z',
    execution_mode: 'manual_github',
    evidence: { branch: 'dev/tower-team-001', scope: 'P0 relay workbench & seat guard' },
    user: TRUSTED_USER,
    author_association: 'OWNER',
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-102'
  };
  const s2 = evaluateWorkbenchTask(spec, [evAck, evStart], nowMs);
  assert.equal(s2.stage, 'in_progress');
  assert.equal(s2.businessStarted, true);
  assert.equal(s2.businessCompleted, false);

  // Step 3: Awaiting approval -> awaiting_approval; after boss approval -> back to in_progress
  const evWaitApproval = {
    id: 103,
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    actor: 'antigravity-remote',
    stage: 'AWAITING_APPROVAL',
    reason: '等待老闆確認是否放行下一階段',
    created_at: '2026-12-30T09:40:00Z',
    user: TRUSTED_USER,
    author_association: 'OWNER'
  };
  const s3 = evaluateWorkbenchTask(spec, [evAck, evStart, evWaitApproval], nowMs);
  assert.equal(s3.stage, 'awaiting_approval');

  const evApproved = {
    id: 104,
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    actor: 'boss',
    stage: 'APPROVED',
    created_at: '2026-12-30T09:42:00Z',
    user: TRUSTED_USER,
    author_association: 'OWNER'
  };
  const s3b = evaluateWorkbenchTask(spec, [evAck, evStart, evWaitApproval, evApproved], nowMs);
  assert.equal(s3b.stage, 'in_progress');

  // Step 4: Author DELIVERED with full 40-char SHA -> awaiting_review (NEVER businessCompleted/PASS!)
  const evDelivered = {
    id: 105,
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    actor: 'antigravity-remote',
    stage: 'DELIVERED',
    created_at: '2026-12-30T09:55:00Z',
    user: TRUSTED_USER,
    author_association: 'OWNER',
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-105',
    result: {
      candidate_sha: FULL_SHA,
      executed_at: '2026-12-30T09:54:30Z',
      execution_mode: 'manual_github',
      evidence: 'npm test PASS + mobile_e2e PASS'
    }
  };
  const s4 = evaluateWorkbenchTask(spec, [evAck, evStart, evDelivered], nowMs);
  assert.equal(s4.stage, 'awaiting_review');
  assert.equal(s4.commitSha, FULL_SHA);
  assert.equal(s4.businessCompleted, false);
  assert.equal(s4.nextTaskReady, false);

  // Step 5: Independent REVIEW PASS by Dot matching full SHA -> pass & unlocks nextTaskReady
  const evReviewPass = {
    id: 106,
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    actor: 'dot',
    stage: 'REVIEW',
    created_at: '2026-12-30T10:05:00Z',
    user: TRUSTED_USER,
    author_association: 'OWNER',
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-106',
    result: {
      verdict: 'PASS',
      reviewed_sha: FULL_SHA
    }
  };
  const s5 = evaluateWorkbenchTask(spec, [evAck, evStart, evDelivered, evReviewPass], nowMs);
  assert.equal(s5.stage, 'pass');
  assert.equal(s5.businessCompleted, true);
  assert.equal(s5.nextTaskReady, true);
  assert.equal(s5.reviewVerdict, 'PASS');

  // Step 6: Coordinator dispatches NEXT_TASK after independent PASS
  const evNextTask = {
    id: 107,
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-team-001',
    actor: 'dot',
    stage: 'NEXT_TASK',
    next_task_id: 'TOWER-TEAM-002',
    created_at: '2026-12-30T10:10:00Z',
    user: TRUSTED_USER,
    author_association: 'OWNER'
  };
  const s6 = evaluateWorkbenchTask(spec, [evAck, evStart, evDelivered, evReviewPass, evNextTask], nowMs);
  assert.equal(s6.stage, 'pass');
  assert.equal(s6.nextTaskId, 'TOWER-TEAM-002');
  assert.equal(s6.autoWakeVerified, false);
});

test('TOWER-TEAM-001 P0-2: Transport success & GitHub reads NEVER impersonate business ACK, START, completion, or auto-wake', () => {
  const spec = {
    task_id: 'TOWER-TEAM-001',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    dispatched_at: '2026-12-30T09:23:14Z',
    expires_at: '2026-12-30T12:00:00Z'
  };
  const nowMs = Date.parse('2026-12-30T10:00:00Z');

  const transportEvents = [
    {
      id: 201,
      task_id: 'TOWER-TEAM-001',
      actor: 'antigravity-remote',
      stage: 'TRANSPORT_DONE',
      claims_business_success: true,
      business_completed: true,
      verdict: 'PASS',
      created_at: '2026-12-30T09:25:00Z',
      user: TRUSTED_USER,
      author_association: 'OWNER'
    },
    {
      id: 202,
      task_id: 'TOWER-TEAM-001',
      actor: 'dot',
      stage: 'GITHUB_READ',
      execution_mode: 'scheduled_unattended',
      auto_wake: true,
      created_at: '2026-12-30T09:26:00Z',
      user: TRUSTED_USER,
      author_association: 'OWNER'
    }
  ];

  const res = evaluateWorkbenchTask(spec, transportEvents, nowMs);
  assert.equal(res.stage, 'pending_ack');
  assert.equal(res.businessStarted, false);
  assert.equal(res.businessCompleted, false);
  assert.equal(res.transportDoneOnly, true);
  assert.equal(res.autoWakeVerified, false);
  assert.ok(res.counters.transportImpersonationRejected >= 1);
  assert.ok(res.counters.fakeTelemetryRejected >= 1);

  // Also verify real consumer evaluateRelayIssue rejects TRANSPORT_DONE & GITHUB_READ comments
  const issue11 = {
    number: 11,
    title: '[TOWER-TEAM-001][P0] 團隊辦公室席位與可驗證的任務交接狀態',
    state: 'open',
    comments: 2,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11',
    created_at: '2026-12-30T09:23:14Z',
    updated_at: '2026-12-30T09:26:00Z',
    body: '主力：Antigravity。'
  };
  const relayEval = evaluateRelayIssue(
    issue11,
    [
      {
        id: 201,
        created_at: '2026-12-30T09:25:00Z',
        user: TRUSTED_USER,
        author_association: 'OWNER',
        body: makeRelayBody({
          protocol: 'ai-relay/v1',
          mode: 'B',
          task_id: 'TOWER-TEAM-001',
          sender: 'antigravity-remote',
          receiver: 'chatgpt-external',
          status: 'TRANSPORT_DONE'
        })
      },
      {
        id: 202,
        created_at: '2026-12-30T09:26:00Z',
        user: TRUSTED_USER,
        author_association: 'OWNER',
        body: makeRelayBody({
          protocol: 'ai-relay/v1',
          mode: 'B',
          task_id: 'TOWER-TEAM-001',
          sender: 'antigravity-remote',
          receiver: 'chatgpt-external',
          status: 'GITHUB_READ'
        })
      }
    ],
    nowMs
  );
  assert.equal(relayEval.taskState, 'pending_ack');
  assert.equal(relayEval.ackStatus, 'PENDING_ACK');
  assert.equal(relayEval.transportOnlyRepliesCount, 2);
  assert.equal(relayEval.invalidRepliesRejected, 2);
});

test('TOWER-TEAM-001 P0-3: Negative replay probes reject expired, duplicate, wrong role, missing SHA/evidence, self-review, premature next-task, fake heartbeat/quota & private leaks', () => {
  const spec = {
    task_id: 'TOWER-TEAM-001',
    nonce: 'nonce-neg-001',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    coordinator: 'dot',
    dispatched_at: '2026-12-30T09:23:14Z',
    expires_at: '2026-12-30T10:30:00Z'
  };
  const nowMs = Date.parse('2026-12-30T10:25:00Z');

  const events = [
    // 1. Wrong role trying to ACK
    {
      id: 301, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'muse', stage: 'ACK',
      created_at: '2026-12-30T09:25:00Z', user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 2. Valid ACK + exact duplicate ID 302
    {
      id: 302, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'ACK',
      created_at: '2026-12-30T09:26:00Z', user: TRUSTED_USER, author_association: 'OWNER'
    },
    {
      id: 302, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'ACK',
      created_at: '2026-12-30T09:26:05Z', user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 3. START without business evidence -> rejected!
    {
      id: 303, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'START',
      created_at: '2026-12-30T09:27:00Z', evidence: {}, user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 4. Valid START
    {
      id: 304, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'START',
      started_at: '2026-12-30T09:28:00Z', created_at: '2026-12-30T09:28:30Z',
      evidence: { branch: 'dev/tower-team-001' }, user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 5. DELIVERED missing 40-char full SHA -> rejected!
    {
      id: 305, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'DELIVERED',
      created_at: '2026-12-30T09:35:00Z',
      result: { candidate_sha: '0a289b3', executed_at: '2026-12-30T09:34:00Z', execution_mode: 'manual_github' },
      user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 6. Fake heartbeat & fake numeric quota -> rejected!
    {
      id: 306, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'DELIVERED',
      created_at: '2026-12-30T09:36:00Z', continuous_heartbeat_at: '2026-12-30T09:36:00Z',
      result: { candidate_sha: FULL_SHA, executed_at: '2026-12-30T09:35:50Z', execution_mode: 'manual_github' },
      user: TRUSTED_USER, author_association: 'OWNER'
    },
    {
      id: 307, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'DELIVERED',
      created_at: '2026-12-30T09:37:00Z', quota_percent: 72,
      result: { candidate_sha: FULL_SHA, executed_at: '2026-12-30T09:36:50Z', execution_mode: 'manual_github' },
      user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 7. Valid DELIVERED
    {
      id: 308, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'DELIVERED',
      created_at: '2026-12-30T09:40:00Z',
      result: { candidate_sha: FULL_SHA, executed_at: '2026-12-30T09:39:00Z', execution_mode: 'manual_github', evidence: 'tests PASS' },
      user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 8. Author self-review PASS -> rejected!
    {
      id: 309, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'antigravity-remote', stage: 'REVIEW',
      created_at: '2026-12-30T09:42:00Z', result: { verdict: 'PASS', reviewed_sha: FULL_SHA },
      user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 9. Reviewer SHA mismatch -> rejected!
    {
      id: 310, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'dot', stage: 'REVIEW',
      created_at: '2026-12-30T09:43:00Z', result: { verdict: 'PASS', reviewed_sha: 'bab70c30379e449b138926c3a2f0dfb1fab7a303' },
      user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 10. Premature NEXT_TASK before independent PASS -> rejected!
    {
      id: 311, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'dot', stage: 'NEXT_TASK',
      next_task_id: 'TOWER-TEAM-002', created_at: '2026-12-30T09:44:00Z',
      user: TRUSTED_USER, author_association: 'OWNER'
    },
    // 11. Expired review after expires_at -> rejected!
    {
      id: 312, task_id: 'TOWER-TEAM-001', nonce: 'nonce-neg-001', actor: 'dot', stage: 'REVIEW',
      created_at: '2026-12-30T10:35:00Z', result: { verdict: 'PASS', reviewed_sha: FULL_SHA },
      user: TRUSTED_USER, author_association: 'OWNER'
    }
  ];

  const res = evaluateWorkbenchTask(spec, events, Date.parse('2026-12-30T10:40:00Z'));
  assert.equal(res.stage, 'awaiting_review');
  assert.equal(res.businessCompleted, false);
  assert.equal(res.nextTaskReady, false);
  assert.equal(res.nextTaskId, null);
  assert.equal(res.continuousHeartbeatAt, null);
  assert.equal(res.quotaStatus, 'unknown');
  assert.ok(res.counters.wrongRoleRejected >= 2);
  assert.ok(res.counters.duplicateIgnored >= 1);
  assert.ok(res.counters.missingEvidenceRejected >= 4);
  assert.ok(res.counters.fakeTelemetryRejected >= 2);
  assert.ok(res.counters.expiredRejected >= 1);

  // Private summary de-identification guard
  assert.equal(sanitizePrivateProjectSummary('核准去識別化摘要：本週已完成離線回歸驗證。').ok, true);
  assert.equal(sanitizePrivateProjectSummary('包含私人對話與額度明細 $12.50').ok, false);
  assert.equal(sanitizePrivateProjectSummary('聯絡 user@example.com 查看私有 https://private.corp/x').ok, false);
});

test('TOWER-TEAM-001 P0-4: Codex standby seat forbids dispatch, Muse/Karina count as ONE member, unconnected seats stay unknown, and 7F-1F history stays untouched', () => {
  const codexGuard = assertSeatDispatchAllowed('codex');
  assert.equal(codexGuard.allowed, false);
  assert.equal(codexGuard.code, 'CODEX_STANDBY_DISPATCH_FORBIDDEN');

  for (const unconnected of ['cursor', 'gemini-helium', 'grok-build']) {
    const g = assertSeatDispatchAllowed(unconnected);
    assert.equal(g.allowed, false);
    assert.equal(g.code, 'UNCONNECTED_SEAT_DISPATCH_FORBIDDEN');
  }

  // Attempting to evaluate a dispatch targeted at Codex standby seat is immediately blocked
  const codexBlocked = evaluateWorkbenchTask({ task_id: 'TOWER-BAD-CODEX', executor: 'codex' }, []);
  assert.equal(codexBlocked.dispatchBlocked, true);
  assert.equal(codexBlocked.stage, 'standby');

  // Muse and Karina MUST deduplicate to ONE member
  const dedupe = countUniqueTeamMembers([
    'boss', 'dot', 'antigravity', 'muse', 'karina', 'chatgpt', 'gemini-helium', 'grok-build', 'codex', 'cursor'
  ]);
  assert.equal(dedupe.count, 9);
  assert.equal(dedupe.members.filter((m) => m === 'muse').length, 1);

  // Hydrated snapshot preserves 7 floors + attaches allowlisted auxiliarySeats & workbench
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const hydrated = mergeLiveGitHubIntoRealSnapshot(
    base,
    { liveConnected: true, commits: [], issues: [], commentsByIssue: {}, tags: [] },
    '2026-12-30T10:00:00Z'
  );
  assert.equal(hydrated.floors.length, 7);
  assert.equal(hydrated.auxiliarySeats.length, 2);
  assert.equal(hydrated.auxiliarySeats[0].id, 'codex');
  assert.equal(hydrated.auxiliarySeats[0].status, 'standby');
  assert.equal(hydrated.auxiliarySeats[0].dispatchAllowed, false);
  assert.equal(hydrated.auxiliarySeats[1].id, 'cursor');
  assert.equal(hydrated.auxiliarySeats[1].status, 'unconnected');
  assert.equal(hydrated.workbench.twoRoundAutoRelayStatus, 'NOT RUN');
  assert.equal(hydrated.workbench.realAndroidStatus, 'NOT RUN');
  assert.equal(hydrated.workbench.museKarinaSingleMember, true);
  assert.equal(hydrated.workbench.codexStandbyDispatchBlocked, true);
  assert.equal(hydrated.workbench.uniqueMemberCount, 9);
  // Defense-in-depth whitelist sanitization passes cleanly
  const reSanitized = sanitizePublicSnapshot(hydrated);
  assert.equal(reSanitized.auxiliarySeats.length, 2);
  assert.equal(reSanitized.workbench.twoRoundAutoRelayStatus, 'NOT RUN');
});

test('TOWER-TEAM-001 P0-5: Real consumer verifies #9 fixed envelopes (closing marker + final_deployed_sha), #11 ACK vs START distinction, and honest NOT RUN for 2-round auto relay', () => {
  const issue9 = {
    number: 9,
    title: '[TOWER-V033] 6F Dot 真實監控資料接入與額度節流',
    state: 'open',
    comments: 2,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/9',
    created_at: '2026-12-30T05:00:00Z',
    updated_at: '2026-12-30T09:06:05Z',
    body: '派工：ChatGPT → Antigravity'
  };

  // Unclosed envelope without <!-- /AI-RELAY-V1 --> is NOT parsed (reproduces the original #9 defect)
  const unclosed = evaluateRelayIssue(
    issue9,
    [
      {
        id: 8215894958,
        created_at: '2026-12-30T09:06:05Z',
        user: TRUSTED_USER,
        author_association: 'OWNER',
        body: makeRelayBody(
          {
            protocol: 'ai-relay/v1', mode: 'B', task_id: 'TOWER-V033', nonce: null,
            sender: 'antigravity-remote', receiver: 'chatgpt-external', status: 'COMPLETED',
            result: { verdict: 'PASS', executed_at: '2026-12-30T09:05:30Z', execution_mode: 'manual_github', deployed_sha: FULL_SHA }
          },
          false
        )
      }
    ],
    Date.parse('2026-12-30T09:30:00Z')
  );
  assert.equal(unclosed.deliveryCount, 0);

  // Fixed envelopes (closing tag + final_deployed_sha) parse both rounds cleanly with full SHA
  const fixed = evaluateRelayIssue(
    issue9,
    [
      {
        id: 8215255300,
        created_at: '2026-12-30T08:39:22Z',
        user: TRUSTED_USER,
        author_association: 'OWNER',
        body: makeRelayBody({
          protocol: 'ai-relay/v1', mode: 'B', task_id: 'TOWER-V033', nonce: null,
          sender: 'antigravity-remote', receiver: 'chatgpt-external', status: 'COMPLETED',
          result: { verdict: 'PASS', executed_at: '2026-12-30T08:39:00Z', execution_mode: 'manual_github', candidate_sha: FULL_SHA }
        })
      },
      {
        id: 8215894958,
        created_at: '2026-12-30T09:06:05Z',
        user: TRUSTED_USER,
        author_association: 'OWNER',
        body: makeRelayBody({
          protocol: 'ai-relay/v1', mode: 'B', task_id: 'TOWER-V033', nonce: null,
          sender: 'antigravity-remote', receiver: 'chatgpt-external', status: 'COMPLETED',
          result: {
            verdict: 'PASS', executed_at: '2026-12-30T09:05:30Z', execution_mode: 'manual_github',
            final_deployed_sha: FULL_SHA, deployed_sha: FULL_SHA
          }
        })
      }
    ],
    Date.parse('2026-12-30T09:30:00Z')
  );
  assert.equal(fixed.deliveryCount, 2);
  assert.equal(fixed.deliveredCommitSha, FULL_SHA);
  assert.equal(fixed.invalidRepliesRejected, 0);

  // Issue #11: ACK alone -> taskState === 'acked' (NEVER 'in_progress' / 'working'); START with evidence -> 'in_progress'
  const issue11 = {
    number: 11,
    title: '[TOWER-TEAM-001][P0] 團隊辦公室席位與可驗證的任務交接狀態',
    state: 'open',
    comments: 1,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11',
    created_at: '2026-12-30T09:23:14Z',
    updated_at: '2026-12-30T09:53:20Z',
    body: '主力：Antigravity。'
  };
  const ackComment = {
    id: 8217054174,
    created_at: '2026-12-30T09:53:20Z',
    user: TRUSTED_USER,
    author_association: 'OWNER',
    body: makeRelayBody({
      protocol: 'ai-relay/v1', mode: 'B', task_id: 'TOWER-TEAM-001', nonce: null,
      sender: 'antigravity-remote', receiver: 'chatgpt-external', status: 'ACK',
      acked_at: '2026-12-30T09:53:18Z', execution_mode: 'manual_github'
    })
  };
  const ackOnlyEval = evaluateRelayIssue(issue11, [ackComment], Date.parse('2026-12-30T10:00:00Z'));
  assert.equal(ackOnlyEval.ackStatus, 'ACKED');
  assert.equal(ackOnlyEval.taskState, 'acked');
  assert.equal(ackOnlyEval.businessStarted, false);

  // Hydrated 5F with ACK-only is `acked` (NOT `working`, NOT `blocked` alert!)
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const hydratedAck = mergeLiveGitHubIntoRealSnapshot(
    base,
    { liveConnected: true, commits: [], issues: [issue11], commentsByIssue: { 11: [ackComment] }, tags: [] },
    '2026-12-30T10:00:00Z'
  );
  const f5Ack = hydratedAck.floors.find((f) => f.floor === 5);
  assert.equal(f5Ack.status, 'acked');
  const sumAck = computeTowerSummary(hydratedAck.floors, hydratedAck.tasks, Date.parse('2026-12-30T10:00:00Z'));
  assert.equal(sumAck.counts.acked, 1);
  assert.equal(sumAck.counts.blocked, 0);
  assert.equal(sumAck.alertCount, 0);

  // Cross-agent 2-round chain: 0 runs or 1 run -> strictly NOT RUN; 2 manual runs without auto-wake -> NOT RUN
  assert.equal(evaluateCrossAgentChain([]).status, 'NOT RUN');
  assert.equal(
    evaluateCrossAgentChain([
      {
        taskId: 'T1', executor: 'antigravity', stage: 'pass', businessCompleted: true,
        nextTaskId: 'T2', reviewedAt: '2026-12-30T10:00:00Z', commitSha: FULL_SHA, autoWakeVerified: false
      },
      {
        taskId: 'T2', executor: 'muse', stage: 'pass', businessCompleted: true,
        ackedAt: '2026-12-30T10:05:00Z', reviewedAt: '2026-12-30T10:15:00Z',
        sourceUrl: 'https://github.com/momentxd-byte/ai-team-tower/issues/11', autoWakeVerified: false
      }
    ]).status,
    'NOT RUN'
  );
});
