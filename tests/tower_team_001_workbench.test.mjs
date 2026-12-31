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
  evaluateCrossAgentChain,
  buildWorkbenchSummary,
  resolveWorkbenchTaskStage,
  DEFAULT_MIN_ENQUEUE_LEAD_SECONDS,
  parseStrictOffsetIsoMs,
  evaluateDynamicDispatchEnqueueGate
} from '../src/data/relayWorkbench.js';
import { evaluateRelayIssue } from '../src/data/relayLifecycle.js';
import { mergeLiveGitHubIntoRealSnapshot, RealTowerProvider } from '../src/data/provider.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { computeTowerSummary } from '../src/data/statusRules.js';
import { renderTasksView } from '../src/components/views.js';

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

test('TOWER-TEAM-001 P0-6 (R2 P1 Regression): provider -> workbench -> UI requires BOTH verdict=PASS and reviewStatus=PASS; rejects FAIL/CONDITIONAL_PASS/NOT RUN/invalid/missing false-green and preserves #8 history', () => {
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const emptyBase = { ...base, tasks: [] };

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

  function makeDotComment(reviewStatus, verdict = 'PASS') {
    const payload = {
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
      verdict,
      verdict_scope: 'phase_1_read_only_monitoring_only',
      status: 'DELIVERED',
      reviewer: 'chatgpt',
      review_status: reviewStatus,
      monitoring_results: [
        { item: 'GitHub read access', verdict: 'PASS', evidence: ['https://github.com/momentxd-byte/ai-team-tower/issues/8'], details: 'ok' }
      ],
      anomalies: [],
      blockers: [],
      guardrails: {
        github_write_scope: 'one new comment to issue #8 only',
        code_modified: false, task_dispatched: false, schedule_created: false,
        additional_paid_resources: false, other_projects_accessed: false
      }
    };
    return {
      id: 8209866393,
      html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/8#issuecomment-8209866393',
      created_at: '2026-12-30T04:28:00Z',
      user: TRUSTED_USER,
      author_association: 'OWNER',
      body: `<!-- TOWER-MONITOR-V1 -->\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n<!-- /TOWER-MONITOR-V1 -->`
    };
  }

  function runDotCombo(verdict, reviewStatus) {
    const snap = mergeLiveGitHubIntoRealSnapshot(
      emptyBase,
      { liveConnected: true, commits: [], tags: [], issues: [ISSUE_8], commentsByIssue: { 8: [makeDotComment(reviewStatus, verdict)] } },
      '2026-12-30T05:00:00Z'
    );
    const task = snap.tasks.find((t) => t.id === 'TOWER-DOT-001');
    const wbTask = snap.workbench.pipelineTasks.find((t) => t.id === 'TOWER-DOT-001');
    const f6 = snap.floors.find((f) => f.floor === 6);
    const html = renderTasksView({ snapshot: snap, taskFilter: 'all', nowMs: Date.parse('2026-12-30T05:00:00Z') });
    return { snap, task, wbTask, f6, html };
  }

  // 1. ONLY verdict=PASS + reviewStatus=PASS may become completed / formal workbench pass
  const bothPass = runDotCombo('PASS', 'PASS');
  assert.equal(bothPass.task.state, 'completed');
  assert.equal(bothPass.task.businessVerdict, 'PASS');
  assert.equal(bothPass.task.independentReviewStatus, 'PASS');
  assert.equal(bothPass.task.nextTaskReady, true);
  assert.equal(bothPass.wbTask.stage, 'pass');
  assert.equal(bothPass.wbTask.nextTaskReady, true);
  assert.equal(bothPass.snap.workbench.stageCounts.pass, 1);
  assert.equal(bothPass.f6.reviewPending, false);
  assert.ok(bothPass.html.includes('業務 Verdict：<strong>PASS</strong>') && bothPass.html.includes('獨立審查 Review：<strong>PASS</strong>'));

  // 2. verdict=PASS + reviewStatus=CONDITIONAL_PASS MUST NOT become completed or formal PASS!
  const condPass = runDotCombo('PASS', 'CONDITIONAL_PASS');
  assert.equal(condPass.task.state, 'awaiting_review');
  assert.equal(condPass.task.businessVerdict, 'PASS');
  assert.equal(condPass.task.independentReviewStatus, 'CONDITIONAL_PASS');
  assert.equal(condPass.task.nextTaskReady, false);
  assert.equal(condPass.wbTask.stage, 'awaiting_review');
  assert.equal(condPass.wbTask.nextTaskReady, false);
  assert.equal(condPass.snap.workbench.stageCounts.pass, 0);
  assert.equal(condPass.f6.reviewPending, true);
  assert.ok(condPass.html.includes('業務 Verdict：<strong>PASS</strong>'));
  assert.ok(condPass.html.includes('獨立審查 Review：<strong>CONDITIONAL_PASS</strong>（非正式 PASS）'));

  // 3. verdict=PASS + reviewStatus=FAIL MUST block release -> error / workbench fail, pass count 0!
  const reviewFail = runDotCombo('PASS', 'FAIL');
  assert.equal(reviewFail.task.state, 'error');
  assert.equal(reviewFail.task.businessVerdict, 'PASS');
  assert.equal(reviewFail.task.independentReviewStatus, 'FAIL');
  assert.equal(reviewFail.task.nextTaskReady, false);
  assert.equal(reviewFail.wbTask.stage, 'fail');
  assert.equal(reviewFail.wbTask.nextTaskReady, false);
  assert.equal(reviewFail.snap.workbench.stageCounts.pass, 0);
  assert.equal(reviewFail.snap.workbench.stageCounts.fail, 1);
  assert.equal(reviewFail.f6.status, 'error');
  assert.ok(reviewFail.html.includes('業務 Verdict：<strong>PASS</strong>') && reviewFail.html.includes('獨立審查 Review：<strong>FAIL</strong>'));

  // 4. verdict=PASS + reviewStatus=NOT RUN (real Issue #8) -> awaiting_review, pass count 0, preserves #8 acceptance text
  const reviewNotRun = runDotCombo('PASS', 'NOT RUN');
  assert.equal(reviewNotRun.task.state, 'awaiting_review');
  assert.equal(reviewNotRun.task.businessVerdict, 'PASS');
  assert.equal(reviewNotRun.task.independentReviewStatus, 'NOT RUN');
  assert.equal(reviewNotRun.task.nextTaskReady, false);
  assert.equal(reviewNotRun.task.acceptance, '單次唯讀監控 PASS（獨立審查 NOT RUN）');
  assert.equal(reviewNotRun.wbTask.stage, 'awaiting_review');
  assert.equal(reviewNotRun.snap.workbench.stageCounts.pass, 0);

  // 5. verdict=NOT RUN + reviewStatus=PASS MUST NOT pass!
  const verdictNotRun = runDotCombo('NOT RUN', 'PASS');
  assert.equal(verdictNotRun.task.state, 'awaiting_review');
  assert.equal(verdictNotRun.task.businessVerdict, 'NOT RUN');
  assert.equal(verdictNotRun.task.independentReviewStatus, 'PASS');
  assert.equal(verdictNotRun.task.nextTaskReady, false);
  assert.equal(verdictNotRun.wbTask.stage, 'awaiting_review');
  assert.equal(verdictNotRun.snap.workbench.stageCounts.pass, 0);

  // 6. verdict=FAIL + reviewStatus=PASS MUST fail!
  const verdictFail = runDotCombo('FAIL', 'PASS');
  assert.equal(verdictFail.task.state, 'error');
  assert.equal(verdictFail.wbTask.stage, 'fail');
  assert.equal(verdictFail.snap.workbench.stageCounts.pass, 0);
  assert.equal(verdictFail.snap.workbench.stageCounts.fail, 1);

  // 7. invalid Dot report -> blocked / expired_or_blocked, pass count 0 (never green!)
  const invalidSnap = mergeLiveGitHubIntoRealSnapshot(
    emptyBase,
    {
      liveConnected: true, commits: [], tags: [], issues: [ISSUE_8],
      commentsByIssue: {
        8: [{
          id: 999999,
          html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/8#issuecomment-999999',
          created_at: '2026-12-30T04:28:00Z',
          user: { login: 'untrusted-stranger' },
          author_association: 'NONE',
          body: makeDotComment('PASS', 'PASS').body
        }]
      }
    },
    '2026-12-30T05:00:00Z'
  );
  const invalidTask = invalidSnap.tasks.find((t) => t.id === 'TOWER-DOT-001');
  assert.equal(invalidTask.state, 'blocked');
  assert.equal(invalidSnap.workbench.stageCounts.pass, 0);
  assert.equal(invalidSnap.workbench.pipelineTasks.find((t) => t.id === 'TOWER-DOT-001').stage, 'expired_or_blocked');

  // 8. missing Dot report (0 comments on #8) -> blocked / expired_or_blocked, pass count 0 (never green!)
  const missingSnap = mergeLiveGitHubIntoRealSnapshot(
    emptyBase,
    { liveConnected: true, commits: [], tags: [], issues: [{ ...ISSUE_8, comments: 0 }], commentsByIssue: { 8: [] } },
    '2026-12-30T05:00:00Z'
  );
  const missingTask = missingSnap.tasks.find((t) => t.id === 'TOWER-DOT-001');
  assert.equal(missingTask.state, 'blocked');
  assert.equal(missingSnap.workbench.stageCounts.pass, 0);
  assert.equal(missingSnap.workbench.pipelineTasks.find((t) => t.id === 'TOWER-DOT-001').stage, 'expired_or_blocked');

  // 9. Historical completed tasks without dual PASS (including real-snapshot.json conditional & legacy records) NEVER inflate workbench formal pass!
  const legacyWb = buildWorkbenchSummary(base.tasks, base.floors, '2026-12-30T10:30:00Z');
  assert.equal(legacyWb.stageCounts.pass, 0);
  const condHist = resolveWorkbenchTaskStage({ id: 'TOWER-V031-REV', state: 'completed', acceptance: '有條件通過' });
  assert.equal(condHist.stage, 'awaiting_review');
  assert.equal(condHist.nextTaskReady, false);
  const unverifiedCompleted = resolveWorkbenchTaskStage({ id: 'OLD-LEGACY-1', state: 'completed', acceptance: 'PASS' });
  assert.equal(unverifiedCompleted.nextTaskReady, false);
  assert.equal(unverifiedCompleted.excludeFromFormalPass, true);

  // 10. Real data/real-snapshot.json Issue #8 history preserved intact with reviewStatus === 'NOT RUN'
  const f6Real = base.floors.find((f) => f.floor === 6);
  assert.equal(f6Real.dotMonitor.reviewStatus, 'NOT RUN');
});

test('TOWER-TEAM-001 P0-7 (R3-P1 Base Snapshot Gate Regression): RealTowerProvider.fetchBaseSnapshot() never trusts pre-populated workbench/nextTaskReady and always rebuilds dual-PASS truth', async () => {
  const NOW_ISO = '2026-12-31T09:50:00Z';
  const NOW_MS = Date.parse(NOW_ISO);

  const makeControlledProvider = (payloadObj) =>
    new RealTowerProvider('https://synthetic.local/base-snapshot.json', {
      storage: null,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return structuredClone(payloadObj);
        }
      })
    });

  const makeMinimalBase = (tasks, workbenchOverride) => {
    const snap = {
      schemaVersion: 'tower-telemetry/v3.3',
      isMock: false,
      dataMode: 'real',
      sourceLabel: 'Synthetic Base Snapshot Regression',
      syncedAt: '2026-12-31T09:45:00Z',
      generatedAt: '2026-12-31T09:45:00Z',
      connection: {
        liveConnected: false,
        cacheFallback: false,
        partialSync: false,
        staleIssueNumbers: [],
        sourceLabel: '已驗證靜態真實快照（合成測試）',
        fetchedAt: '2026-12-31T09:45:00Z',
        syncedAt: '2026-12-31T09:45:00Z'
      },
      floors: [
        { floor: 6, id: 'dot', name: 'Dot', roomTitle: '6F 監控室', role: '總控', status: 'idle', dataMode: 'real' },
        { floor: 5, id: 'antigravity', name: 'Antigravity', roomTitle: '5F 開發室', role: '主力開發', status: 'awaiting_review', dataMode: 'real' },
        { floor: 4, id: 'muse', name: 'Muse', roomTitle: '4F 協作室', role: '協作代理', status: 'idle', dataMode: 'real' }
      ],
      tasks
    };
    if (workbenchOverride !== undefined) {
      snap.workbench = workbenchOverride;
    }
    return snap;
  };

  const poisonedWorkbench = {
    schemaVersion: 'tower-workbench/v1',
    transportSuccessIsNotBusinessSuccess: true,
    githubReadIsNotAutoWake: true,
    codexStandbyDispatchBlocked: true,
    museKarinaSingleMember: true,
    uniqueMemberCount: 9,
    twoRoundAutoRelayStatus: 'PASS',
    twoRoundAutoRelayNote: '偽造雙輪 PASS',
    realAndroidStatus: 'PASS',
    stageCounts: {
      standby: 0, unconnected: 0, pending_ack: 0, acked: 0, in_progress: 0,
      awaiting_approval: 0, awaiting_review: 0, pass: 3, fail: 0, not_run: 0, expired_or_blocked: 0
    },
    pipelineTasks: [
      {
        id: 'SYNTH-FAKE-PASS-01',
        ownerName: 'Antigravity',
        stage: 'pass',
        stageLabel: 'PASS',
        businessVerdict: null,
        independentReviewStatus: 'NOT RUN',
        nextTaskReady: true,
        sha: null,
        triggerMode: 'unreceived',
        observedAt: '2026-12-31T09:45:00Z'
      }
    ],
    updatedAt: '2026-12-31T09:45:00Z'
  };

  // 1 & 2. Core #11 8250600902 pair: poisoned pre-populated workbench vs no workbench MUST both produce NOT RUN / PASS 0 / awaiting_review 1 / nextTaskReady=false and identical HTML
  const baseAwaitingTask = {
    id: 'SYNTH-BASE-TASK-01',
    title: '[合成案例] 業務 NOT RUN / 審查 NOT RUN',
    ownerFloor: 5,
    ownerName: 'Antigravity',
    state: 'awaiting_review',
    ack: 'ACKED',
    receptionMode: 'manual_github',
    businessVerdict: 'NOT RUN',
    independentReviewStatus: 'NOT RUN',
    nextTaskReady: true, // tampered on raw base task too
    acceptance: '業務 NOT RUN｜獨立審查 NOT RUN（未放行）',
    updatedAt: '2026-12-31T09:45:00Z',
    source: 'GitHub Issue #11 (synthetic)'
  };

  const snapWithPoison = await makeControlledProvider(
    makeMinimalBase([baseAwaitingTask], poisonedWorkbench)
  ).fetchBaseSnapshot();
  const snapWithoutWb = await makeControlledProvider(
    makeMinimalBase([{ ...baseAwaitingTask, nextTaskReady: false }], undefined)
  ).fetchBaseSnapshot();

  for (const snap of [snapWithPoison, snapWithoutWb]) {
    assert.equal(snap.workbench.twoRoundAutoRelayStatus, 'NOT RUN');
    assert.equal(snap.workbench.realAndroidStatus, 'NOT RUN');
    assert.equal(snap.workbench.stageCounts.pass, 0);
    assert.equal(snap.workbench.stageCounts.awaiting_review, 1);
    assert.equal(snap.workbench.stageCounts.not_run, 2);
    assert.equal(snap.tasks[0].nextTaskReady, false);
    assert.equal(snap.workbench.pipelineTasks.length, 1);
    assert.equal(snap.workbench.pipelineTasks[0].id, 'SYNTH-BASE-TASK-01');
    assert.equal(snap.workbench.pipelineTasks[0].stage, 'awaiting_review');
    assert.equal(snap.workbench.pipelineTasks[0].nextTaskReady, false);
  }

  const htmlWithPoison = renderTasksView({ snapshot: snapWithPoison, taskFilter: 'all', nowMs: NOW_MS });
  const htmlWithoutWb = renderTasksView({ snapshot: snapWithoutWb, taskFilter: 'all', nowMs: NOW_MS });
  assert.equal(htmlWithPoison, htmlWithoutWb);
  assert.ok(htmlWithPoison.includes('兩次自動接力：NOT RUN'));
  assert.ok(htmlWithPoison.includes('<span class="sha-chip">PASS 0</span>'));
  assert.ok(htmlWithPoison.includes('<span class="sha-chip">已交付待驗 1</span>'));
  assert.equal(htmlWithPoison.includes('兩次自動接力：PASS'), false);
  assert.equal(htmlWithPoison.includes('PASS 3'), false);

  // 3. Genuine dual-PASS task in base snapshot passes strictly (pass=1, nextTaskReady=true), while forged pass=3 & twoRoundAutoRelayStatus=PASS are still stripped
  const genuineDualPassSnap = await makeControlledProvider(
    makeMinimalBase(
      [
        {
          id: 'SYNTH-GENUINE-DUAL-PASS',
          title: '[合成案例] 業務 PASS + 獨立審查 PASS',
          ownerFloor: 5,
          ownerName: 'Antigravity',
          state: 'completed',
          ack: 'ACKED',
          receptionMode: 'manual_github',
          businessVerdict: 'PASS',
          independentReviewStatus: 'PASS',
          nextTaskReady: true,
          acceptance: 'PASS',
          sha: FULL_SHA,
          updatedAt: '2026-12-31T09:45:00Z',
          source: 'GitHub Issue #11 (synthetic)'
        }
      ],
      poisonedWorkbench
    )
  ).fetchBaseSnapshot();
  assert.equal(genuineDualPassSnap.tasks[0].state, 'completed');
  assert.equal(genuineDualPassSnap.tasks[0].nextTaskReady, true);
  assert.equal(genuineDualPassSnap.workbench.stageCounts.pass, 1);
  assert.equal(genuineDualPassSnap.workbench.pipelineTasks[0].stage, 'pass');
  assert.equal(genuineDualPassSnap.workbench.pipelineTasks[0].nextTaskReady, true);
  assert.equal(genuineDualPassSnap.workbench.twoRoundAutoRelayStatus, 'NOT RUN');

  // 4. FAIL / CONDITIONAL_PASS / NOT RUN / missing-evidence tampered tasks in base snapshot MUST NOT pass or unlock nextTaskReady
  const mixedNegativeSnap = await makeControlledProvider(
    makeMinimalBase(
      [
        {
          id: 'NEG-FAIL', title: '審查 FAIL', ownerFloor: 6, ownerName: 'Dot',
          state: 'completed', ack: 'ACKED', receptionMode: 'manual_github',
          businessVerdict: 'PASS', independentReviewStatus: 'FAIL', nextTaskReady: true,
          acceptance: 'FAIL', updatedAt: '2026-12-31T09:45:00Z'
        },
        {
          id: 'NEG-COND', title: '有條件通過', ownerFloor: 6, ownerName: 'Dot',
          state: 'completed', ack: 'ACKED', receptionMode: 'manual_github',
          businessVerdict: 'PASS', independentReviewStatus: 'CONDITIONAL_PASS', nextTaskReady: true,
          acceptance: '有條件通過', updatedAt: '2026-12-31T09:45:00Z'
        },
        {
          id: 'NEG-NOT-RUN', title: '審查 NOT RUN', ownerFloor: 6, ownerName: 'Dot',
          state: 'completed', ack: 'ACKED', receptionMode: 'manual_github',
          businessVerdict: 'PASS', independentReviewStatus: 'NOT RUN', nextTaskReady: true,
          acceptance: '單次唯讀監控 PASS（獨立審查 NOT RUN）', updatedAt: '2026-12-31T09:45:00Z'
        },
        {
          id: 'NEG-MISSING', title: '缺證阻擋', ownerFloor: 6, ownerName: 'Dot',
          state: 'blocked', ack: 'NONE', receptionMode: 'unreceived',
          businessVerdict: null, independentReviewStatus: null, nextTaskReady: true,
          acceptance: '缺資料（未取得報告）', updatedAt: '2026-12-31T09:45:00Z'
        }
      ],
      poisonedWorkbench
    )
  ).fetchBaseSnapshot();

  const byId = Object.fromEntries(mixedNegativeSnap.tasks.map((t) => [t.id, t]));
  const wbById = Object.fromEntries(mixedNegativeSnap.workbench.pipelineTasks.map((t) => [t.id, t]));
  assert.equal(byId['NEG-FAIL'].state, 'error');
  assert.equal(byId['NEG-FAIL'].nextTaskReady, false);
  assert.equal(wbById['NEG-FAIL'].stage, 'fail');
  assert.equal(byId['NEG-COND'].state, 'awaiting_review');
  assert.equal(byId['NEG-COND'].nextTaskReady, false);
  assert.equal(wbById['NEG-COND'].stage, 'awaiting_review');
  assert.equal(byId['NEG-NOT-RUN'].state, 'awaiting_review');
  assert.equal(byId['NEG-NOT-RUN'].nextTaskReady, false);
  assert.equal(wbById['NEG-NOT-RUN'].stage, 'awaiting_review');
  assert.equal(byId['NEG-MISSING'].state, 'blocked');
  assert.equal(byId['NEG-MISSING'].nextTaskReady, false);
  assert.equal(wbById['NEG-MISSING'].stage, 'expired_or_blocked');
  assert.equal(mixedNegativeSnap.workbench.stageCounts.pass, 0);
  assert.equal(mixedNegativeSnap.workbench.stageCounts.fail, 1);
  assert.equal(mixedNegativeSnap.workbench.stageCounts.awaiting_review, 2);
  assert.equal(mixedNegativeSnap.workbench.stageCounts.expired_or_blocked, 1);
  assert.equal(mixedNegativeSnap.workbench.twoRoundAutoRelayStatus, 'NOT RUN');

  // 5. Real data/real-snapshot.json with injected fake workbench & tampered auxiliarySeats preserves #8 history and rejects fake green
  const realBase = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const tamperedRealBase = {
    ...realBase,
    workbench: poisonedWorkbench,
    auxiliarySeats: [{ id: 'codex', name: 'Codex', role: 'fake', seatType: 'reserve_standby', status: 'working', statusLabel: '假執行', dispatchAllowed: true }]
  };
  const sanitizedReal = await makeControlledProvider(tamperedRealBase).fetchBaseSnapshot();
  assert.equal(sanitizedReal.workbench.twoRoundAutoRelayStatus, 'NOT RUN');
  assert.equal(sanitizedReal.workbench.stageCounts.pass, 0);
  assert.equal(sanitizedReal.floors.find((f) => f.floor === 6).dotMonitor.reviewStatus, 'NOT RUN');
  assert.equal(sanitizedReal.tasks.find((t) => t.id === 'TOWER-DOT-001').state, 'awaiting_review');
  assert.equal(sanitizedReal.auxiliarySeats.find((s) => s.id === 'codex').dispatchAllowed, false);
  assert.equal(sanitizedReal.auxiliarySeats.find((s) => s.id === 'codex').status, 'standby');
});

test('TOWER-TEAM-001 P0-8 (DYNAMIC-DISPATCH-02): Fail-closed seat/task allowlist & pure evaluateDynamicDispatchEnqueueGate (7 core categories + unknown/forbidden seats, Muse boundary, 120s floor, calendar UTC, fail-closed registry & dual-PASS handover)', () => {
  assert.equal(DEFAULT_MIN_ENQUEUE_LEAD_SECONDS, 120);

  const EVIDENCE_URL = 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266551544';
  const PREV_SHA = '60ea43a1f837d5e3c0a695e48485d035e42e668b';
  const WRONG_SHA = '0a289b3a883884ad2f5f2e2e48bac7a998c449cb';

  const makeValidInitialCandidate = (overrides = {}) => ({
    task_id: 'DYN-GATE-001',
    target_agent: 'antigravity-remote',
    task_type: 'dynamic_business',
    scope: 'Public Tower isolated dev branch dynamic dispatch gate verification',
    evidence_ref: EVIDENCE_URL,
    is_initial_task: true,
    previous_baton: null,
    wake_at: '2026-12-31T20:58:00Z',
    preflight_done_at: '2026-12-31T20:58:15Z',
    now_at: '2026-12-31T20:58:20Z',
    scheduled_fire_at: '2026-12-31T21:05:00Z', // 400s lead (>= 120s)
    expires_at: '2026-12-31T21:20:00Z',
    ...overrides
  });

  // A. P1 Fix: assertSeatDispatchAllowed fails closed on unknown/unregistered seats, prototype keys, Codex, unconnected & out-of-scope Muse
  for (const badSeat of ['unregistered-agent-test', 'unknown-bot', 'constructor', '__proto__', '', null, undefined]) {
    const g = assertSeatDispatchAllowed(badSeat);
    assert.equal(g.allowed, false);
    assert.equal(g.code, 'UNKNOWN_SEAT');
  }
  assert.equal(assertSeatDispatchAllowed('codex', 'dynamic_business').code, 'CODEX_STANDBY_DISPATCH_FORBIDDEN');
  assert.equal(assertSeatDispatchAllowed('cursor', 'dynamic_business').code, 'UNCONNECTED_SEAT_DISPATCH_FORBIDDEN');
  assert.equal(assertSeatDispatchAllowed('gemini-helium', 'dynamic_business').code, 'UNCONNECTED_SEAT_DISPATCH_FORBIDDEN');
  assert.equal(assertSeatDispatchAllowed('grok-build', 'dynamic_business').code, 'UNCONNECTED_SEAT_DISPATCH_FORBIDDEN');
  assert.equal(assertSeatDispatchAllowed('dot', 'dynamic_business').code, 'SEAT_NOT_AUTHORIZED_FOR_DISPATCH');
  assert.equal(assertSeatDispatchAllowed('boss', 'dynamic_business').code, 'SEAT_NOT_AUTHORIZED_FOR_DISPATCH');
  assert.equal(assertSeatDispatchAllowed('antigravity-remote', 'dynamic_business').allowed, true);
  assert.equal(assertSeatDispatchAllowed('muse', 'fixed_approved_version_readonly').allowed, true);
  assert.equal(assertSeatDispatchAllowed('karina', 'fixed_approved_version_readonly').allowed, true);
  assert.equal(assertSeatDispatchAllowed('muse', 'dynamic_business').code, 'SEAT_TASK_TYPE_FORBIDDEN');
  assert.equal(assertSeatDispatchAllowed('karina', 'dynamic_business').code, 'SEAT_TASK_TYPE_FORBIDDEN');
  assert.equal(assertSeatDispatchAllowed('muse', 'arbitrary_task').code, 'INVALID_TASK_TYPE');

  // 1. Sufficient lead time (>= 120s) + unexpired + explicit initial task -> ALLOW_ENQUEUE (pure decision, no atomic lease claimed)
  const ok1 = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate(), []);
  assert.equal(ok1.allowEnqueue, true);
  assert.equal(ok1.decision, 'ALLOW_ENQUEUE');
  assert.equal(ok1.remainingToFireSeconds, 400);
  assert.equal(ok1.minLeadSeconds, 120);
  assert.equal(ok1.canonicalSeat, 'antigravity');
  assert.equal(ok1.pureDecisionOnly, true);
  assert.equal(ok1.atomicLeaseClaimed, false);
  assert.equal(ok1.executorWired, false);
  assert.equal(ok1.actualDispatchPerformed, false);

  // 1B. Exact 120s boundary -> ALLOW_ENQUEUE; 119s -> ABORT_INSUFFICIENT_LEAD_TIME
  const exact120 = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      wake_at: '2026-12-31T21:02:00Z',
      preflight_done_at: '2026-12-31T21:02:30Z',
      now_at: '2026-12-31T21:03:00Z',
      scheduled_fire_at: '2026-12-31T21:05:00Z',
      expires_at: '2026-12-31T21:20:00Z'
    }),
    []
  );
  assert.equal(exact120.allowEnqueue, true);
  assert.equal(exact120.remainingToFireSeconds, 120);

  const under120 = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      wake_at: '2026-12-31T21:02:00Z',
      preflight_done_at: '2026-12-31T21:02:30Z',
      now_at: '2026-12-31T21:03:01Z', // 119s left
      scheduled_fire_at: '2026-12-31T21:05:00Z',
      expires_at: '2026-12-31T21:20:00Z'
    }),
    []
  );
  assert.equal(under120.allowEnqueue, false);
  assert.equal(under120.decision, 'ABORT_INSUFFICIENT_LEAD_TIME');
  assert.equal(under120.taskStatus, 'NOT RUN');
  assert.equal(under120.targetAiFault, false);
  assert.equal(under120.remainingToFireSeconds, 119);

  // 1C. Caller cannot lower minLeadSeconds to 0, negative, NaN, Infinity, <120, or string; stricter >=120 is enforced
  for (const badLead of [0, -1, -120, 30, 119, NaN, Infinity, -Infinity, '120', null]) {
    const res = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate(), [], { minLeadSeconds: badLead });
    assert.equal(res.allowEnqueue, false);
    assert.equal(res.code, 'INVALID_MIN_LEAD_SECONDS');
    assert.equal(res.taskStatus, 'NOT RUN');
    assert.equal(res.targetAiFault, false);
  }
  const stricterLeadAbort = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      wake_at: '2026-12-31T21:01:00Z',
      preflight_done_at: '2026-12-31T21:02:00Z',
      now_at: '2026-12-31T21:02:30Z', // 150s left (< 180s stricter override)
      scheduled_fire_at: '2026-12-31T21:05:00Z'
    }),
    [],
    { minLeadSeconds: 180 }
  );
  assert.equal(stricterLeadAbort.allowEnqueue, false);
  assert.equal(stricterLeadAbort.decision, 'ABORT_INSUFFICIENT_LEAD_TIME');

  // 2. Only 4s left (exact #11 8266551544 incident: 05:04:45 wake, 05:04:56 preflight, 05:05:00+08 slot) -> safe abort, NOT RUN, targetAiFault=false
  const fourSecLeft = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-GATE-4S',
      target_agent: 'muse',
      task_type: 'fixed_approved_version_readonly',
      wake_at: '2027-01-01T05:04:45+08:00',
      preflight_done_at: '2027-01-01T05:04:56+08:00',
      now_at: '2027-01-01T05:04:56+08:00',
      scheduled_fire_at: '2027-01-01T05:05:00+08:00',
      expires_at: '2027-01-01T05:20:00+08:00'
    }),
    []
  );
  assert.equal(fourSecLeft.allowEnqueue, false);
  assert.equal(fourSecLeft.decision, 'ABORT_INSUFFICIENT_LEAD_TIME');
  assert.equal(fourSecLeft.taskStatus, 'NOT RUN');
  assert.equal(fourSecLeft.targetAiFault, false);
  assert.equal(fourSecLeft.remainingToFireSeconds, 4);

  // 3. Past scheduled fire slot or past expires_at -> REJECT_EXPIRED, NOT RUN, targetAiFault=false
  const pastFire = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      wake_at: '2027-01-01T05:04:45+08:00',
      preflight_done_at: '2027-01-01T05:05:01+08:00',
      now_at: '2027-01-01T05:05:02+08:00',
      scheduled_fire_at: '2027-01-01T05:05:00+08:00',
      expires_at: '2027-01-01T05:20:00+08:00'
    }),
    []
  );
  assert.equal(pastFire.allowEnqueue, false);
  assert.equal(pastFire.decision, 'REJECT_EXPIRED');
  assert.equal(pastFire.taskStatus, 'NOT RUN');
  assert.equal(pastFire.targetAiFault, false);

  // 4. Cross-midnight UTC & +08:00 conversion consistency + strict calendar validation (rejects missing TZ & illegal Feb 30 / Apr 31)
  const crossMidnight = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-GATE-MIDNIGHT',
      wake_at: '2026-12-31T23:54:00Z',
      preflight_done_at: '2026-12-31T23:55:00Z',
      now_at: '2026-12-31T23:55:00Z',
      scheduled_fire_at: '2027-01-01T08:00:00+08:00', // 2027-01-01T00:00:00Z -> 300s lead across UTC year boundary
      expires_at: '2027-01-01T08:15:00+08:00'
    }),
    []
  );
  assert.equal(crossMidnight.allowEnqueue, true);
  assert.equal(crossMidnight.remainingToFireSeconds, 300);
  assert.equal(crossMidnight.utcPreflightDoneAt, '2026-12-31T23:55:00.000Z');
  assert.equal(crossMidnight.utcScheduledFireAt, '2027-01-01T00:00:00.000Z');

  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-12-31T23:55:00')), true); // missing timezone
  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-02-29T10:00:00Z')), true); // 2026 not leap year
  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-02-30T10:00:00Z')), true); // illegal Feb 30
  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-04-31T10:00:00Z')), true); // illegal Apr 31
  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-12-31T24:00:00Z')), true); // illegal hour 24

  for (const badDate of ['2026-12-31T23:55:00', '2026-02-30T10:00:00Z', '2026-04-31T10:00:00Z']) {
    const r = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate({ scheduled_fire_at: badDate }), []);
    assert.equal(r.allowEnqueue, false);
    assert.equal(r.code, 'INVALID_OR_MISSING_TIMESTAMP');
    assert.equal(r.taskStatus, 'NOT RUN');
  }

  // 5. existingRecords missing / untrusted / malformed -> fail closed; duplicate / completed / in-flight -> REJECT_DUPLICATE_OR_ACTIVE
  for (const badReg of [undefined, null, {}, '[]']) {
    const r = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate(), badReg);
    assert.equal(r.allowEnqueue, false);
    assert.equal(r.code, 'EXISTING_RECORDS_MISSING_OR_UNTRUSTED');
    assert.equal(r.taskStatus, 'NOT RUN');
  }
  const untrustedReg = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate(), [], { existingRecordsTrusted: false });
  assert.equal(untrustedReg.allowEnqueue, false);
  assert.equal(untrustedReg.code, 'EXISTING_RECORDS_MISSING_OR_UNTRUSTED');

  const malformedReg = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate(), [{ task_id: 'X', state: 'bogus_state' }]);
  assert.equal(malformedReg.allowEnqueue, false);
  assert.equal(malformedReg.code, 'EXISTING_RECORDS_MALFORMED');

  for (const conflictState of ['delivered', 'in_progress', 'acked', 'completed', 'pass', 'enqueued']) {
    const dup = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate(), [
      { task_id: 'DYN-GATE-001', state: conflictState }
    ]);
    assert.equal(dup.allowEnqueue, false);
    assert.equal(dup.decision, 'REJECT_DUPLICATE_OR_ACTIVE');
    assert.equal(dup.conflictingState, conflictState);
    assert.equal(dup.taskStatus, 'NOT RUN');
  }

  // 6. Previous baton handover: missing dependency (not initial), ACK-only, single PASS, self-review, wrong/short SHA, missing evidence -> ALL blocked; valid independent dual-PASS + matching 40-char SHA -> ALLOW
  const missingPrevNotInitial = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: null }),
    []
  );
  assert.equal(missingPrevNotInitial.allowEnqueue, false);
  assert.equal(missingPrevNotInitial.code, 'MISSING_PREVIOUS_BATON_EVIDENCE');

  const validPrevBaton = {
    task_id: 'DYN-PREV-000',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    state: 'completed',
    business_verdict: 'PASS',
    independent_review_status: 'PASS',
    delivered_sha: PREV_SHA,
    reviewed_sha: PREV_SHA,
    evidence_url: EVIDENCE_URL
  };

  const prevAckOnly = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: { ...validPrevBaton, state: 'acked', independent_review_status: 'NOT RUN' } }),
    []
  );
  assert.equal(prevAckOnly.allowEnqueue, false);
  assert.equal(prevAckOnly.code, 'PREVIOUS_BATON_NOT_DUAL_PASS');

  const prevSinglePass = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: { ...validPrevBaton, independent_review_status: 'CONDITIONAL_PASS' } }),
    []
  );
  assert.equal(prevSinglePass.allowEnqueue, false);
  assert.equal(prevSinglePass.code, 'PREVIOUS_BATON_NOT_DUAL_PASS');

  const prevSelfReview = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: { ...validPrevBaton, reviewer: 'antigravity' } }),
    []
  );
  assert.equal(prevSelfReview.allowEnqueue, false);
  assert.equal(prevSelfReview.code, 'PREVIOUS_BATON_SELF_REVIEW_FORBIDDEN');

  const prevWrongSha = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: { ...validPrevBaton, reviewed_sha: WRONG_SHA } }),
    []
  );
  assert.equal(prevWrongSha.allowEnqueue, false);
  assert.equal(prevWrongSha.code, 'PREVIOUS_BATON_SHA_MISMATCH');

  const prevShortSha = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: { ...validPrevBaton, delivered_sha: '60ea43a', reviewed_sha: '60ea43a' } }),
    []
  );
  assert.equal(prevShortSha.allowEnqueue, false);
  assert.equal(prevShortSha.code, 'PREVIOUS_BATON_SHA_MISMATCH');

  const prevMissingEvidence = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: { ...validPrevBaton, evidence_url: '' } }),
    []
  );
  assert.equal(prevMissingEvidence.allowEnqueue, false);
  assert.equal(prevMissingEvidence.code, 'PREVIOUS_BATON_MISSING_EVIDENCE');

  const prevRegistryConflict = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: validPrevBaton }),
    [{ task_id: 'DYN-PREV-000', state: 'acked' }]
  );
  assert.equal(prevRegistryConflict.allowEnqueue, false);
  assert.equal(prevRegistryConflict.code, 'PREVIOUS_BATON_REGISTRY_CONFLICT');

  const validChained = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ is_initial_task: false, previous_baton: validPrevBaton }),
    [{ task_id: 'DYN-PREV-000', state: 'pass' }]
  );
  assert.equal(validChained.allowEnqueue, true);
  assert.equal(validChained.decision, 'ALLOW_ENQUEUE');

  // 7. Unknown seat (even with spoofed connected/role_override), Codex, Muse boundary & privacy/time inversions -> ALL fail closed
  const spoofedUnknown = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      target_agent: 'unregistered-agent-test',
      connected: true,
      role_override: 'antigravity'
    }),
    [],
    { allowUnknownSeat: true }
  );
  assert.equal(spoofedUnknown.allowEnqueue, false);
  assert.equal(spoofedUnknown.code, 'UNKNOWN_SEAT');

  const codexAttempt = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate({ target_agent: 'codex' }), []);
  assert.equal(codexAttempt.allowEnqueue, false);
  assert.equal(codexAttempt.code, 'CODEX_STANDBY_DISPATCH_FORBIDDEN');

  const museDynamicBlocked = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ target_agent: 'muse', task_type: 'dynamic_business' }),
    []
  );
  assert.equal(museDynamicBlocked.allowEnqueue, false);
  assert.equal(museDynamicBlocked.code, 'SEAT_TASK_TYPE_FORBIDDEN');

  const museFixedAllowed = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-MUSE-FIXED-01',
      target_agent: 'karina',
      task_type: 'fixed_approved_version_readonly',
      scope: 'Fixed approved public main version SHA check'
    }),
    []
  );
  assert.equal(museFixedAllowed.allowEnqueue, true);
  assert.equal(museFixedAllowed.canonicalSeat, 'muse');
  assert.equal(museFixedAllowed.taskType, 'fixed_approved_version_readonly');

  const musePrivateBlocked = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      target_agent: 'muse',
      task_type: 'fixed_approved_version_readonly',
      scope: 'Read https://drive.google.com/file/d/private123/view'
    }),
    []
  );
  assert.equal(musePrivateBlocked.allowEnqueue, false);
  assert.equal(musePrivateBlocked.code, 'PRIVACY_OR_SCOPE_FORBIDDEN');

  const invertedChronology = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      wake_at: '2026-12-31T20:59:00Z',
      preflight_done_at: '2026-12-31T20:58:00Z' // preflight < wake
    }),
    []
  );
  assert.equal(invertedChronology.allowEnqueue, false);
  assert.equal(invertedChronology.code, 'INVERTED_TIME_WINDOW');
  assert.equal(invertedChronology.taskStatus, 'NOT RUN');
  assert.equal(invertedChronology.targetAiFault, false);
});



