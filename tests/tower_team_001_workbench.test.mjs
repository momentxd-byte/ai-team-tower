import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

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
  MAX_REGISTRY_SNAPSHOT_AGE_SECONDS,
  VERIFIED_ISSUE11_REGISTRY_SPEC,
  sha256HexUtf8,
  parseStrictOffsetIsoMs,
  evaluateDynamicDispatchEnqueueGate,
  buildReadOnlyGitHubRegistrySnapshot,
  fetchReadOnlyGitHubRegistrySnapshot
} from '../src/data/relayWorkbench.js';
import { evaluateRelayIssue } from '../src/data/relayLifecycle.js';
import { mergeLiveGitHubIntoRealSnapshot, RealTowerProvider } from '../src/data/provider.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { computeTowerSummary } from '../src/data/statusRules.js';
import { renderTasksView, renderMonitorView } from '../src/components/views.js';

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

test('TOWER-TEAM-001 P0-8 (DYNAMIC-DISPATCH-02 R2): Hardened fail-closed seat allowlist, trusted control-plane clock, authoritative registry contract, permanent task_id non-reuse & Antigravity-only public Tower dynamic gate', () => {
  assert.equal(DEFAULT_MIN_ENQUEUE_LEAD_SECONDS, 120);

  const ISSUE_URL = 'https://github.com/momentxd-byte/ai-team-tower/issues/11';
  const EVIDENCE_COMMENT_ID = 8266551544;
  const EVIDENCE_URL = `https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-${EVIDENCE_COMMENT_ID}`;
  const PREV_COMMENT_ID = 8266680422;
  const PREV_EVIDENCE_URL = `https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-${PREV_COMMENT_ID}`;
  const PREV_SHA = '60ea43a1f837d5e3c0a695e48485d035e42e668b';
  const WRONG_SHA = '0a289b3a883884ad2f5f2e2e48bac7a998c449cb';

  const makeAuthoritativeOptions = (overrides = {}) => {
    const { registry: regOverride, ...rest } = overrides;
    return {
      nowAt: '2026-12-31T20:58:20Z',
      ...rest,
      registry:
        regOverride === null
          ? null
          : {
              authoritative: true,
              adapter: 'github_issue_registry_v1',
              snapshot_at: '2026-12-31T20:58:18Z',
              source_url: ISSUE_URL,
              branch_heads: {
                'dev/tower-team-001': PREV_SHA,
                main: WRONG_SHA
              },
              ...(regOverride || {})
            }
    };
  };

  const AUTH_PREV_RECORD = {
    task_id: 'DYN-PREV-000',
    state: 'pass',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    business_verdict: 'PASS',
    independent_review_status: 'PASS',
    delivered_sha: PREV_SHA,
    reviewed_sha: PREV_SHA,
    evidence_comment_id: PREV_COMMENT_ID,
    evidence_url: PREV_EVIDENCE_URL
  };

  const makeValidInitialCandidate = (overrides = {}) => ({
    task_id: 'DYN-GATE-001',
    target_agent: 'antigravity-remote',
    task_type: 'dynamic_business',
    target_repo: 'momentxd-byte/ai-team-tower',
    target_branch: 'dev/tower-team-001',
    base_sha: PREV_SHA,
    scope: 'Public Tower isolated dev branch dynamic dispatch gate verification',
    evidence_ref: EVIDENCE_URL,
    is_initial_task: true,
    previous_baton: null,
    wake_at: '2026-12-31T20:58:00Z',
    preflight_done_at: '2026-12-31T20:58:15Z',
    scheduled_fire_at: '2026-12-31T21:05:00Z', // 400s lead from trusted nowAt 20:58:20Z
    expires_at: '2026-12-31T21:20:00Z',
    ...overrides
  });

  // A. Fail-closed seat allowlist (assertSeatDispatchAllowed directly)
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
  assert.equal(assertSeatDispatchAllowed('muse', 'dynamic_business').code, 'SEAT_TASK_TYPE_FORBIDDEN');

  // 1. Positive Case 1: Valid new initial task on public Tower dev/* with authoritative registry & trusted clock -> ALLOW_ENQUEUE
  const okInitial = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate(),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(okInitial.allowEnqueue, true);
  assert.equal(okInitial.decision, 'ALLOW_ENQUEUE');
  assert.equal(okInitial.remainingToFireSeconds, 400);
  assert.equal(okInitial.minLeadSeconds, 120);
  assert.equal(okInitial.canonicalSeat, 'antigravity');
  assert.equal(okInitial.targetRepo, 'momentxd-byte/ai-team-tower');
  assert.equal(okInitial.targetBranch, 'dev/tower-team-001');
  assert.equal(okInitial.pureDecisionOnly, true);
  assert.equal(okInitial.callerIdentityAuthenticated, false);
  assert.equal(okInitial.adapterWired, false);
  assert.equal(okInitial.atomicLeaseClaimed, false);
  assert.equal(okInitial.executorWired, false);
  assert.equal(okInitial.actualDispatchPerformed, false);

  // 1B. Positive Case 2: Valid chained task matching UNIQUE authoritative registry previous baton (exact SHA, non-self reviewer, comment ID/URL, dual PASS)
  const validPrevClaim = {
    task_id: 'DYN-PREV-000',
    executor: 'antigravity-remote',
    reviewer: 'dot',
    state: 'completed',
    business_verdict: 'PASS',
    independent_review_status: 'PASS',
    delivered_sha: PREV_SHA,
    reviewed_sha: PREV_SHA,
    evidence_comment_id: PREV_COMMENT_ID,
    evidence_url: PREV_EVIDENCE_URL
  };
  const okChained = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ task_id: 'DYN-GATE-002', is_initial_task: false, previous_baton: validPrevClaim }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(okChained.allowEnqueue, true);
  assert.equal(okChained.decision, 'ALLOW_ENQUEUE');

  // 2. P1-A Counterexamples: missing trusted clock, stale caller clock vs expired trusted clock, preflight > trusted now
  const missingTrustedClock = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ now_at: '2026-12-31T20:58:20Z' }),
    [AUTH_PREV_RECORD],
    {
      registry: {
        authoritative: true,
        adapter: 'github_issue_registry_v1',
        snapshot_at: '2026-12-31T20:58:18Z',
        source_url: ISSUE_URL,
        branch_heads: { 'dev/tower-team-001': PREV_SHA, main: WRONG_SHA }
      }
    }
  );
  assert.equal(missingTrustedClock.allowEnqueue, false);
  assert.equal(missingTrustedClock.code, 'TRUSTED_NOW_MISSING');
  assert.equal(missingTrustedClock.taskStatus, 'NOT RUN');

  const staleCallerVsExpiredTrusted = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ now_at: '2026-12-31T20:58:20Z' }), // stale caller claims 400s left
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({
      nowAt: '2026-12-31T21:06:00Z',
      registry: { snapshot_at: '2026-12-31T21:05:30Z' }
    }) // trusted clock already past 21:05:00Z slot!
  );
  assert.equal(staleCallerVsExpiredTrusted.allowEnqueue, false);
  assert.equal(staleCallerVsExpiredTrusted.code, 'CALLER_CLOCK_CONFLICT');
  assert.equal(staleCallerVsExpiredTrusted.taskStatus, 'NOT RUN');

  const oldPreflightVsExpiredTrusted = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate(), // no candidate.now_at; preflight is 20:58:15Z
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({
      nowAt: '2026-12-31T21:06:00Z',
      registry: { snapshot_at: '2026-12-31T21:05:30Z' }
    }) // trusted clock expired
  );
  assert.equal(oldPreflightVsExpiredTrusted.allowEnqueue, false);
  assert.equal(oldPreflightVsExpiredTrusted.decision, 'REJECT_EXPIRED');
  assert.equal(oldPreflightVsExpiredTrusted.taskStatus, 'NOT RUN');
  assert.equal(oldPreflightVsExpiredTrusted.targetAiFault, false);

  const preflightAfterTrustedNow = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ wake_at: '2026-12-31T20:58:00Z', preflight_done_at: '2026-12-31T20:59:00Z' }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({ nowAt: '2026-12-31T20:58:20Z' })
  );
  assert.equal(preflightAfterTrustedNow.allowEnqueue, false);
  assert.equal(preflightAfterTrustedNow.code, 'INVERTED_TIME_WINDOW');

  // 3. Lead time 120s exact boundary, 119s & 4s abort (NOT RUN, targetAiFault=false), and 0/negative/NaN/<120 rejection
  const exact120 = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      wake_at: '2026-12-31T21:02:00Z',
      preflight_done_at: '2026-12-31T21:02:30Z',
      scheduled_fire_at: '2026-12-31T21:05:00Z',
      expires_at: '2026-12-31T21:20:00Z'
    }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({ nowAt: '2026-12-31T21:03:00Z' })
  );
  assert.equal(exact120.allowEnqueue, true);
  assert.equal(exact120.remainingToFireSeconds, 120);

  const under120 = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      wake_at: '2026-12-31T21:02:00Z',
      preflight_done_at: '2026-12-31T21:02:30Z',
      scheduled_fire_at: '2026-12-31T21:05:00Z',
      expires_at: '2026-12-31T21:20:00Z'
    }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({ nowAt: '2026-12-31T21:03:01Z' })
  );
  assert.equal(under120.allowEnqueue, false);
  assert.equal(under120.decision, 'ABORT_INSUFFICIENT_LEAD_TIME');
  assert.equal(under120.taskStatus, 'NOT RUN');
  assert.equal(under120.targetAiFault, false);

  const fourSecLeft = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-GATE-4S',
      wake_at: '2027-01-01T05:04:45+08:00',
      preflight_done_at: '2027-01-01T05:04:56+08:00',
      scheduled_fire_at: '2027-01-01T05:05:00+08:00',
      expires_at: '2027-01-01T05:20:00+08:00'
    }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({
      nowAt: '2027-01-01T05:04:56+08:00',
      registry: { snapshot_at: '2027-01-01T05:04:55+08:00' }
    })
  );
  assert.equal(fourSecLeft.allowEnqueue, false);
  assert.equal(fourSecLeft.decision, 'ABORT_INSUFFICIENT_LEAD_TIME');
  assert.equal(fourSecLeft.remainingToFireSeconds, 4);
  assert.equal(fourSecLeft.taskStatus, 'NOT RUN');
  assert.equal(fourSecLeft.targetAiFault, false);

  for (const badLead of [0, -1, 30, 119, NaN, Infinity, '120', null]) {
    const res = evaluateDynamicDispatchEnqueueGate(
      makeValidInitialCandidate(),
      [AUTH_PREV_RECORD],
      makeAuthoritativeOptions({ minLeadSeconds: badLead })
    );
    assert.equal(res.allowEnqueue, false);
    assert.equal(res.code, 'INVALID_MIN_LEAD_SECONDS');
  }

  // 4. Cross-midnight UTC & +08:00 conversion + illegal calendar dates / missing timezone
  const crossMidnight = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-GATE-MIDNIGHT',
      wake_at: '2026-12-31T23:54:00Z',
      preflight_done_at: '2026-12-31T23:55:00Z',
      scheduled_fire_at: '2027-01-01T08:00:00+08:00', // 2027-01-01T00:00:00Z
      expires_at: '2027-01-01T08:15:00+08:00'
    }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({
      nowAt: '2026-12-31T23:55:00Z',
      registry: { snapshot_at: '2026-12-31T23:54:50Z' }
    })
  );
  assert.equal(crossMidnight.allowEnqueue, true);
  assert.equal(crossMidnight.remainingToFireSeconds, 300);
  assert.equal(crossMidnight.utcScheduledFireAt, '2027-01-01T00:00:00.000Z');

  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-12-31T23:55:00')), true);
  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-02-29T10:00:00Z')), true);
  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-02-30T10:00:00Z')), true);
  assert.equal(Number.isNaN(parseStrictOffsetIsoMs('2026-04-31T10:00:00Z')), true);

  // 5. P1-D Counterexamples: empty/untrusted registry, unknown adapter, duplicate/contradictory pass+acked, & historical expired/aborted/fail task_id non-reuse
  const bareEmptyRegistry = evaluateDynamicDispatchEnqueueGate(makeValidInitialCandidate(), [], { nowAt: '2026-12-31T20:58:20Z' });
  assert.equal(bareEmptyRegistry.allowEnqueue, false);
  assert.equal(bareEmptyRegistry.code, 'REGISTRY_CONTRACT_MISSING_OR_UNTRUSTED');

  const unattestedEmptyRegistry = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate(),
    [],
    makeAuthoritativeOptions()
  );
  assert.equal(unattestedEmptyRegistry.allowEnqueue, false);
  assert.equal(unattestedEmptyRegistry.code, 'EMPTY_REGISTRY_UNATTESTED');

  const unknownAdapter = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate(),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions({ registry: { adapter: 'untrusted_local_mock' } })
  );
  assert.equal(unknownAdapter.allowEnqueue, false);
  assert.equal(unknownAdapter.code, 'REGISTRY_ADAPTER_UNKNOWN');

  const passAndAckedConflict = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ task_id: 'DYN-GATE-003', is_initial_task: false, previous_baton: validPrevClaim }),
    [AUTH_PREV_RECORD, { task_id: 'DYN-PREV-000', state: 'acked' }],
    makeAuthoritativeOptions()
  );
  assert.equal(passAndAckedConflict.allowEnqueue, false);
  assert.equal(passAndAckedConflict.code, 'REGISTRY_DUPLICATE_OR_CONFLICTING_TASK_ID');

  for (const reusedState of ['expired', 'aborted_before_enqueue', 'fail', 'superseded', 'not_run', 'delivered', 'in_progress', 'pass']) {
    const reused = evaluateDynamicDispatchEnqueueGate(
      makeValidInitialCandidate({ task_id: 'DYN-REUSED-01' }),
      [{ task_id: 'DYN-REUSED-01', state: reusedState }],
      makeAuthoritativeOptions()
    );
    assert.equal(reused.allowEnqueue, false);
    assert.equal(reused.code, 'TASK_ID_REUSE_FORBIDDEN');
    assert.equal(reused.conflictingState, reusedState);
    assert.equal(reused.taskStatus, 'NOT RUN');
  }

  // 6. P1-B Counterexamples: previous baton missing from registry, caller-only literal dual-PASS, arbitrary URL, comment ID mismatch, self-review, wrong SHA, ACK != done
  const prevMissingInRegistry = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ task_id: 'DYN-GATE-004', is_initial_task: false, previous_baton: validPrevClaim }),
    [{ task_id: 'OTHER-TASK-999', state: 'pass' }],
    makeAuthoritativeOptions()
  );
  assert.equal(prevMissingInRegistry.allowEnqueue, false);
  assert.equal(prevMissingInRegistry.code, 'PREVIOUS_BATON_NOT_IN_REGISTRY');

  const prevLiteralOnlyNotAuthoritative = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ task_id: 'DYN-GATE-005', is_initial_task: false, previous_baton: validPrevClaim }),
    [{ ...AUTH_PREV_RECORD, independent_review_status: 'NOT RUN' }],
    makeAuthoritativeOptions()
  );
  assert.equal(prevLiteralOnlyNotAuthoritative.allowEnqueue, false);
  assert.equal(prevLiteralOnlyNotAuthoritative.code, 'PREVIOUS_BATON_NOT_DUAL_PASS');

  const prevArbitraryUrl = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-GATE-006',
      is_initial_task: false,
      previous_baton: { ...validPrevClaim, evidence_url: 'https://github.com/momentxd-byte/ai-team-tower' }
    }),
    [{ ...AUTH_PREV_RECORD, evidence_url: 'https://github.com/momentxd-byte/ai-team-tower' }],
    makeAuthoritativeOptions()
  );
  assert.equal(prevArbitraryUrl.allowEnqueue, false);
  assert.equal(prevArbitraryUrl.code, 'PREVIOUS_BATON_EVIDENCE_MISMATCH');

  const prevSelfReview = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-GATE-007',
      is_initial_task: false,
      previous_baton: { ...validPrevClaim, reviewer: 'antigravity' }
    }),
    [{ ...AUTH_PREV_RECORD, reviewer: 'antigravity' }],
    makeAuthoritativeOptions()
  );
  assert.equal(prevSelfReview.allowEnqueue, false);
  assert.equal(prevSelfReview.code, 'PREVIOUS_BATON_SELF_REVIEW_FORBIDDEN');

  const prevWrongSha = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-GATE-008',
      is_initial_task: false,
      previous_baton: { ...validPrevClaim, reviewed_sha: WRONG_SHA }
    }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(prevWrongSha.allowEnqueue, false);
  assert.equal(prevWrongSha.code, 'PREVIOUS_BATON_SHA_MISMATCH');

  // 7. P1-C Counterexamples: Muse fixed_approved_version_readonly trying to bypass dynamic gate (even with clean or deploy/game scope), arbitrary scope/main branch, unknown/Codex seats
  const museFixedDeployAttempt = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-MUSE-BYPASS-1',
      target_agent: 'muse',
      task_type: 'fixed_approved_version_readonly',
      scope: 'Modify code and deploy a new game'
    }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(museFixedDeployAttempt.allowEnqueue, false);
  assert.equal(museFixedDeployAttempt.code, 'MUSE_FIXED_READONLY_ONLY_OUTSIDE_DYNAMIC_GATE');

  const museFixedCleanBlockedInDynamicGate = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({
      task_id: 'DYN-MUSE-BYPASS-2',
      target_agent: 'karina',
      task_type: 'fixed_approved_version_readonly',
      scope: 'Fixed approved public main version SHA check'
    }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(museFixedCleanBlockedInDynamicGate.allowEnqueue, false);
  assert.equal(museFixedCleanBlockedInDynamicGate.code, 'MUSE_FIXED_READONLY_ONLY_OUTSIDE_DYNAMIC_GATE');

  const antigravityDeployScopeBlocked = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ scope: 'Modify code and deploy a new game' }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(antigravityDeployScopeBlocked.allowEnqueue, false);
  assert.equal(antigravityDeployScopeBlocked.code, 'PRIVACY_OR_SCOPE_FORBIDDEN');

  const mainBranchBlocked = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ target_branch: 'main' }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(mainBranchBlocked.allowEnqueue, false);
  assert.equal(mainBranchBlocked.code, 'TARGET_BRANCH_FORBIDDEN');

  const fakeRootEvidenceBlocked = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ evidence_ref: 'https://github.com/momentxd-byte/ai-team-tower' }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(fakeRootEvidenceBlocked.allowEnqueue, false);
  assert.equal(fakeRootEvidenceBlocked.code, 'MISSING_OR_UNTRUSTED_EVIDENCE_REF');

  const unknownSeatBlocked = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ target_agent: 'unregistered-agent-test', connected: true }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(unknownSeatBlocked.allowEnqueue, false);
  assert.equal(unknownSeatBlocked.code, 'UNKNOWN_SEAT');

  const codexBlocked = evaluateDynamicDispatchEnqueueGate(
    makeValidInitialCandidate({ target_agent: 'codex' }),
    [AUTH_PREV_RECORD],
    makeAuthoritativeOptions()
  );
  assert.equal(codexBlocked.allowEnqueue, false);
  assert.equal(codexBlocked.code, 'CODEX_STANDBY_DISPATCH_FORBIDDEN');
});

test('TOWER-TEAM-001 P0-9 (DYNAMIC-DISPATCH-04 Read-Only Registry Adapter Candidate — Injected Fetch): 300s freshness cap, exact dev/tower-team-001 HEAD & frozen main check, 4 fixed #11 comments incl. FAIL history non-reuse, and fail-closed tampered/missing evidence', async () => {
  assert.equal(MAX_REGISTRY_SNAPSHOT_AGE_SECONDS, 300);
  assert.equal(VERIFIED_ISSUE11_REGISTRY_SPEC.length, 4);

  const DEV_SHA = '7ee65bfb2317ccb0fe3e889f14e29ac6223a9348';
  const MAIN_SHA = '0a289b3a883884ad2f5f2e2e48bac7a998c449cb';
  const FETCHED_AT = '2026-12-31T22:29:00Z';

  const VERIFIED_BODY_BY_ID = {
    8266680422: "【Dot｜DYNAMIC-DISPATCH-01-RESULT｜1/1 06:12 第一件業務交付已驗收（唯讀研究／原型）】Google 06:07:56 START / 06:09:15 DONE（79秒），Dot直接原對話讀回唯一7類結果，作者scratch Node exit0、原prototype七類合成案例符合；現行repo僅派工後事件門禁、入隊/提前量/去重鎖NOT RUN（不冒稱已實作）。Dot GitHub核main 0a289b3a883884ad2f5f2e2e48bac7a998c449cb、dev 60ea43a1f837d5e3c0a695e48485d035e42e668b相同，獨立按SHA取得relayWorkbench/relayLifecycle/whitelist/sanitizer/statusRules，實跑Node真實模組：acked即使雙字面PASS仍next=false，single PASS false、completed雙PASS true、expired false、Codex false、空seat false、列表dedup僅留一筆；另抓實際P1安全缺口：relayWorkbench.js L129–137 normalizeRole未知非空直接返回key，L159–186 assertSeatDispatchAllowed('unregistered-agent-test') 回 allowed:true（獨立実跑exit0，非真派工）。不得將該函式直接作為可執行業務授權；下一件純門禁必須明確許可清單/已驗證能力與任務類型，未知/未接入拒絕，Muse保持固定唯讀角色、Codex禁派；30秒只是作者原型測值，此輪實際準備最少需預留可量化安全margin，預設至少120秒、用戶可批准更嚴；不將純函式的record去重冒稱原子lease/fencing。第一件動態實際交付與獨立分析驗收PASS；目前真實動態平台/跨品牌兩件業務及正式版仍NOT RUN。下一步既有dev分支最小純函式與回歸測試，無環境副作用/不自動派單，不改main/部署/Trading/LINE/額外費用/Work/Codex。",
    8266770086: "【Dot｜DYNAMIC-DISPATCH-02-R1｜1/1 06:17 作者交付／獨立驗收 FAIL（核心門禁）】Google 06:13:25 START / 06:16:23 DONE（178秒），候選 dev 85c50ae6374dc268a1ac49ed6aca0461a1ad69e2，真實GitHub讀回僅relayWorkbench.js和tests/tower_team_001_workbench.test.mjs；作者node 8/8、npm49/49 exit0。Dot同SHA實際Node獨立10案：合法初始、未知席位拒絕、4秒拒絕、在途重複拒絕及未知seat直接拒絕均符合；但下列安全負例皆實際 allowEnqueue:true/ENQUEUE_ALLOWED（exit0）：P1-A L1440–1447 candidate.now_at優先覆蓋可信options.nowAt（逾期實際時鐘被舊caller時間遮蔽，甚至可預設preflight）。P1-B L1421–1431 上一棒不存在registry也放行，矛盾pass+acked仍放行，純caller字面雙PASS/SHA/URL不是獨立交付。P1-C Muse標fixed_approved_version_readonly但scope='Modify code and deploy a new game'仍放行（L1230–1300僅字串隱私/席位檢核，不校驗精確固定操作repo/branch/讀取責務/實際授權）。P1-D L1325–1337相同task_id歷史expired仍允許，違反唯一ID不重派；L1290–1320 existingRecordsTrusted缺省仍接受空陣列，自報無證非權威。純函式無實際派工，以上未發生真實越權；R1交付有實證但門禁不能放行，整體FAIL。R2僅原2檔修正，可信時鐘明確從控制端傳入、拒caller矛盾/缺失、不以preflight預設；registry需權威adapter輸入的明確證據且依賴必唯一、角色及完整SHA/狀態相合，缺/矛盾拒（不宣稱純函式可以驗來源身分）；所有既有task_id不可重用；Muse精確允許固定main GET資料型態或直接禁此gate動態入口，不信type標籤/自然語言；候選不接真派工，無原子lease/fencing仍NOT RUN。保留已修子項及舊回歸。main凍結、零新增費用、不部署、不動Trading/LINE、不使用Work/Codex。",
    8266879527: "【Dot｜DYNAMIC-DISPATCH-02-R2｜1/1 06:23 純門禁候選獨立PASS】Google START06:17:58 / DONE06:21:31（213秒），新dev SHA 7ee65bfb2317ccb0fe3e889f14e29ac6223a9348，真GitHub讀回同SHA、僅relayWorkbench.js/原測試檔；作者node8/8、npm49/49 exit0。Dot取得同SHA真實5模組，獨立Node18案exit0、0失敗，正向初始+有唯一前件ALLOW；R1五個錯誤放行俱拒：caller時鐘矛盾 CALLER_CLOCK_CONFLICT、缺前件 PREVIOUS_BATON_NOT_IN_REGISTRY、矛盾registry REGISTRY_DUPLICATE_OR_CONFLICTING_TASK_ID、Muse假fixed MUSE_FIXED_READONLY_ONLY_OUTSIDE_DYNAMIC_GATE、expired重用 TASK_ID_REUSE_FORBIDDEN。另未知席位、4秒、在途、缺可信clock、缺registry契約、錯SHA、錯repo、main、低提前量、未簽空表均拒，正向只pureDecisionOnly=true/executorWired=false；main 0a289b3a883884ad2f5f2e2e48bac7a998c449cb 再核未變。R2修補候選PASS，實際控制端身份/來源驗證、真實GitHub registry adapter與原子lease/fencing、transport接線、真人Android及正式版仍NOT RUN；純函式不能認證其caller證據真假，不接受文字boolean代替實際授權。下一階段先接可信權威來源的唯讀驗證、時效與精確分支/commit約束，將真實業務成果映射到Tower（不得以未證據假綠燈），不合併main/部署/費用/Work/Codex、不擴Muse授權。",
    8266963182: "【Dot｜DYNAMIC-DISPATCH-03-RESULT｜1/1 06:27 真實證據來源查核 PASS／adapter 兩項缺口】\nGoogle 06:24:22 START / 06:25:25 DONE（63秒）；Dot 直接讀回交付並獨立核對 #8266680422（01 PASS，22:12:28Z）、#8266770086（02 R1 FAIL，22:17:19Z）、#8266879527（02 R2 PASS，22:23:28Z）實際 GitHub ID、URL、時間和作者，均相符。共同 GitHub 帳戶不等於各 AI 的個別身分證明。02-R2 同 SHA 7ee65bfb2317ccb0fe3e889f14e29ac6223a9348，Dot 實際函數獨立 7/7 診斷符合作者回報：正常純判斷可允許、未來快照／main／錯證據 ID／重複衝突拒收；但 12 小時舊快照、dev 分支配錯 SHA 仍允許（兩項 adapter 接合缺口，不能作為真派工放行）。任務03研究交付 PASS；live authenticated registry、atomic lease、executor wiring、正式部署仍 NOT RUN。下一步最小修正：可信時間有限 freshness、真實 dev HEAD 完整比對、歷史 FAIL 保留 uniqueness、讀取證據固定 ID/內容核對；不執行外部留言文字，不改 main、不部署、不新增費用。"
  };

  for (const spec of VERIFIED_ISSUE11_REGISTRY_SPEC) {
    assert.equal(sha256HexUtf8(VERIFIED_BODY_BY_ID[spec.commentId]), spec.expectedBodySha256);
  }

  const makeMockComment = (spec, createdAt) => ({
    id: spec.commentId,
    html_url: `https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-${spec.commentId}`,
    issue_url: 'https://api.github.com/repos/momentxd-byte/ai-team-tower/issues/11',
    created_at: createdAt,
    updated_at: createdAt,
    author_association: 'OWNER',
    user: { login: 'momentxd-byte' },
    performed_via_github_app: { slug: 'chatgpt-codex-connector' },
    body: VERIFIED_BODY_BY_ID[spec.commentId]
  });

  const CREATED_BY_ID = {
    8266680422: '2026-12-31T22:12:28Z',
    8266770086: '2026-12-31T22:17:19Z',
    8266879527: '2026-12-31T22:23:28Z',
    8266963182: '2026-12-31T22:28:11Z'
  };

  const makeInjectedFetch = (overrides = {}) => {
    const requestedUrls = [];
    const fetchImpl = async (url, init) => {
      requestedUrls.push({ url, method: init?.method || 'GET' });
      if (overrides.failUrl && url.includes(overrides.failUrl)) {
        return { ok: false, status: 500, async json() { return { message: 'boom' }; } };
      }
      if (url.endsWith('/branches/dev/tower-team-001')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return overrides.devBranchPayload ?? { name: 'dev/tower-team-001', commit: { sha: DEV_SHA } };
          }
        };
      }
      if (url.endsWith('/branches/main')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return overrides.mainBranchPayload ?? { name: 'main', commit: { sha: MAIN_SHA } };
          }
        };
      }
      for (const spec of VERIFIED_ISSUE11_REGISTRY_SPEC) {
        if (url.endsWith(`/issues/comments/${spec.commentId}`)) {
          const baseComment = makeMockComment(spec, CREATED_BY_ID[spec.commentId]);
          const patched = overrides.commentOverrides?.[spec.commentId]
            ? { ...baseComment, ...overrides.commentOverrides[spec.commentId] }
            : baseComment;
          return { ok: true, status: 200, async json() { return patched; } };
        }
      }
      return { ok: false, status: 404, async json() { return { message: 'not found' }; } };
    };
    return { fetchImpl, requestedUrls };
  };

  const makeNextCandidate = (overrides = {}) => ({
    task_id: 'DYNAMIC-DISPATCH-04-NEXT',
    target_agent: 'antigravity-remote',
    task_type: 'dynamic_business',
    target_repo: 'momentxd-byte/ai-team-tower',
    target_branch: 'dev/tower-team-001',
    base_sha: DEV_SHA,
    scope: 'Public Tower isolated dev branch read-only registry adapter verification',
    evidence_ref: 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266963182',
    is_initial_task: false,
    previous_baton: {
      task_id: 'DYNAMIC-DISPATCH-03',
      executor: 'antigravity-remote',
      reviewer: 'dot',
      state: 'completed',
      business_verdict: 'PASS',
      independent_review_status: 'PASS',
      delivered_sha: DEV_SHA,
      reviewed_sha: DEV_SHA,
      evidence_comment_id: 8266963182,
      evidence_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266963182'
    },
    wake_at: '2026-12-31T22:28:30Z',
    preflight_done_at: '2026-12-31T22:28:55Z',
    scheduled_fire_at: '2026-12-31T22:36:00Z',
    expires_at: '2026-12-31T22:50:00Z',
    ...overrides
  });

  // 1. Fresh injected GET snapshot -> 6 fixed GET calls, 4 records (incl. 8266770086 FAIL), pure flags intact, gate ALLOW_ENQUEUE
  const { fetchImpl, requestedUrls } = makeInjectedFetch();
  const built = await fetchReadOnlyGitHubRegistrySnapshot({ fetchImpl, nowAt: FETCHED_AT });
  assert.equal(built.ok, true);
  assert.equal(built.pureReadOnlyAdapter, true);
  assert.equal(built.callerIdentityAuthenticated, false);
  assert.equal(built.atomicLeaseClaimed, false);
  assert.equal(built.executorWired, false);
  assert.equal(built.actualDispatchPerformed, false);
  assert.equal(requestedUrls.length, 6);
  assert.equal(requestedUrls.every((r) => r.method === 'GET'), true);
  assert.equal(built.records.length, 4);
  assert.equal(built.records.find((r) => r.evidence_comment_id === 8266770086).state, 'fail');
  assert.equal(built.records.find((r) => r.evidence_comment_id === 8266963182).state, 'pass');
  assert.equal(built.registryContract.branch_heads['dev/tower-team-001'], DEV_SHA);
  assert.equal(built.registryContract.branch_heads.main, MAIN_SHA);

  const freshGate = evaluateDynamicDispatchEnqueueGate(makeNextCandidate(), built.records, {
    nowAt: '2026-12-31T22:29:30Z', // 30s age <= 300s
    registry: built.registryContract
  });
  assert.equal(freshGate.allowEnqueue, true);
  assert.equal(freshGate.decision, 'ALLOW_ENQUEUE');
  assert.equal(freshGate.pureDecisionOnly, true);
  assert.equal(freshGate.atomicLeaseClaimed, false);
  assert.equal(freshGate.actualDispatchPerformed, false);

  // 2. Exact 300s freshness boundary -> ALLOW; 301s stale & 12h stale -> REGISTRY_SNAPSHOT_STALE; future -> REGISTRY_SNAPSHOT_TIME_INVALID
  const exact300 = evaluateDynamicDispatchEnqueueGate(makeNextCandidate(), built.records, {
    nowAt: '2026-12-31T22:34:00Z', // exactly 300s after 22:29:00Z; 120s before 22:36:00Z
    registry: built.registryContract
  });
  assert.equal(exact300.allowEnqueue, true);

  const stale301 = evaluateDynamicDispatchEnqueueGate(
    makeNextCandidate({ scheduled_fire_at: '2026-12-31T22:40:00Z', expires_at: '2026-12-31T22:55:00Z' }),
    built.records,
    {
      nowAt: '2026-12-31T22:34:01Z', // 301s > 300s
      registry: built.registryContract
    }
  );
  assert.equal(stale301.allowEnqueue, false);
  assert.equal(stale301.code, 'REGISTRY_SNAPSHOT_STALE');
  assert.equal(stale301.taskStatus, 'NOT RUN');

  const futureSnapshot = evaluateDynamicDispatchEnqueueGate(makeNextCandidate(), built.records, {
    nowAt: '2026-12-31T22:28:59Z', // snapshot_at 22:29:00Z is in the future!
    registry: built.registryContract
  });
  assert.equal(futureSnapshot.allowEnqueue, false);
  assert.equal(futureSnapshot.code, 'REGISTRY_SNAPSHOT_TIME_INVALID');

  const relaxedAgeRejected = evaluateDynamicDispatchEnqueueGate(makeNextCandidate(), built.records, {
    nowAt: '2026-12-31T22:29:30Z',
    maxSnapshotAgeSeconds: 301,
    registry: built.registryContract
  });
  assert.equal(relaxedAgeRejected.allowEnqueue, false);
  assert.equal(relaxedAgeRejected.code, 'INVALID_MAX_SNAPSHOT_AGE_SECONDS');

  // 3. Wrong/missing HEAD SHA & arbitrary dev branch -> ALL blocked
  const wrongBaseShaVsHead = evaluateDynamicDispatchEnqueueGate(
    makeNextCandidate({ base_sha: MAIN_SHA }), // valid 40-char main SHA, but does NOT match dev HEAD!
    built.records,
    { nowAt: '2026-12-31T22:29:30Z', registry: built.registryContract }
  );
  assert.equal(wrongBaseShaVsHead.allowEnqueue, false);
  assert.equal(wrongBaseShaVsHead.code, 'BASE_SHA_HEAD_MISMATCH');

  const missingBranchHeads = evaluateDynamicDispatchEnqueueGate(makeNextCandidate(), built.records, {
    nowAt: '2026-12-31T22:29:30Z',
    registry: { ...built.registryContract, branch_heads: null }
  });
  assert.equal(missingBranchHeads.allowEnqueue, false);
  assert.equal(missingBranchHeads.code, 'REGISTRY_BRANCH_HEADS_MISSING_OR_INVALID');

  const unfrozenMain = evaluateDynamicDispatchEnqueueGate(makeNextCandidate(), built.records, {
    nowAt: '2026-12-31T22:29:30Z',
    registry: { ...built.registryContract, branch_heads: { 'dev/tower-team-001': DEV_SHA, main: DEV_SHA } }
  });
  assert.equal(unfrozenMain.allowEnqueue, false);
  assert.equal(unfrozenMain.code, 'MAIN_BRANCH_NOT_FROZEN');

  for (const badBranch of ['main', 'dev/other-branch', 'release/v0.3.3']) {
    const res = evaluateDynamicDispatchEnqueueGate(
      makeNextCandidate({ target_branch: badBranch }),
      built.records,
      { nowAt: '2026-12-31T22:29:30Z', registry: built.registryContract }
    );
    assert.equal(res.allowEnqueue, false);
    assert.equal(res.code, 'TARGET_BRANCH_FORBIDDEN');
  }

  // 4. Historical FAIL (DYNAMIC-DISPATCH-02-R1 / 8266770086) permanently non-reusable AND cannot act as passed previous baton
  const reuseFailedId = evaluateDynamicDispatchEnqueueGate(
    makeNextCandidate({ task_id: 'DYNAMIC-DISPATCH-02-R1' }),
    built.records,
    { nowAt: '2026-12-31T22:29:30Z', registry: built.registryContract }
  );
  assert.equal(reuseFailedId.allowEnqueue, false);
  assert.equal(reuseFailedId.code, 'TASK_ID_REUSE_FORBIDDEN');
  assert.equal(reuseFailedId.conflictingState, 'fail');

  const chainAfterFailedBaton = evaluateDynamicDispatchEnqueueGate(
    makeNextCandidate({
      previous_baton: {
        task_id: 'DYNAMIC-DISPATCH-02-R1',
        executor: 'antigravity-remote',
        reviewer: 'dot',
        state: 'completed',
        business_verdict: 'PASS',
        independent_review_status: 'PASS',
        delivered_sha: '85c50ae6374dc268a1ac49ed6aca0461a1ad69e2',
        reviewed_sha: '85c50ae6374dc268a1ac49ed6aca0461a1ad69e2',
        evidence_comment_id: 8266770086,
        evidence_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266770086'
      }
    }),
    built.records,
    { nowAt: '2026-12-31T22:29:30Z', registry: built.registryContract }
  );
  assert.equal(chainAfterFailedBaton.allowEnqueue, false);
  assert.equal(chainAfterFailedBaton.code, 'PREVIOUS_BATON_NOT_DUAL_PASS');

  // 5. No registry contract -> REGISTRY_CONTRACT_MISSING_OR_UNTRUSTED
  const noContract = evaluateDynamicDispatchEnqueueGate(makeNextCandidate(), built.records, {
    nowAt: '2026-12-31T22:29:30Z'
  });
  assert.equal(noContract.allowEnqueue, false);
  assert.equal(noContract.code, 'REGISTRY_CONTRACT_MISSING_OR_UNTRUSTED');

  // 6. Fail-closed adapter integrity checks (R2): missing comment, token-preserving revocation append, timestamp edit, missing updated_at, wrong/spoofed digest, untrusted author, wrong repo, HTTP error
  const missingComment = buildReadOnlyGitHubRegistrySnapshot({
    devBranchPayload: { name: 'dev/tower-team-001', commit: { sha: DEV_SHA } },
    mainBranchPayload: { name: 'main', commit: { sha: MAIN_SHA } },
    comments: VERIFIED_ISSUE11_REGISTRY_SPEC.slice(0, 3).map((s) => makeMockComment(s, CREATED_BY_ID[s.commentId])),
    fetchedAtIso: FETCHED_AT
  });
  assert.equal(missingComment.ok, false);
  assert.equal(missingComment.code, 'MISSING_REQUIRED_VERIFIED_COMMENT');

  // 6A. Token-preserving revocation append (same updated_at -> digest mismatch; bumped updated_at -> timestamp mismatch)
  const revocationSameTs = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({
      commentOverrides: {
        8266963182: {
          body: `${VERIFIED_BODY_BY_ID[8266963182]}\nREVOCATION: The previous result must not be accepted; FAIL.`
        }
      }
    }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(revocationSameTs.ok, false);
  assert.equal(revocationSameTs.code, 'COMMENT_BODY_DIGEST_MISMATCH');

  const revocationUpdatedTs = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({
      commentOverrides: {
        8266963182: {
          body: `${VERIFIED_BODY_BY_ID[8266963182]}\nREVOCATION: The previous result must not be accepted; FAIL.`,
          updated_at: '2026-12-31T22:28:59Z'
        }
      }
    }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(revocationUpdatedTs.ok, false);
  assert.equal(revocationUpdatedTs.code, 'COMMENT_TIMESTAMP_MISMATCH');

  // 6B. Modified created_at or updated_at even with exact original body -> COMMENT_TIMESTAMP_MISMATCH
  const modifiedUpdatedAt = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({
      commentOverrides: { 8266879527: { updated_at: '2026-12-31T22:23:29Z' } }
    }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(modifiedUpdatedAt.ok, false);
  assert.equal(modifiedUpdatedAt.code, 'COMMENT_TIMESTAMP_MISMATCH');

  const modifiedCreatedAt = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({
      commentOverrides: { 8266680422: { created_at: '2026-12-31T22:12:27Z' } }
    }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(modifiedCreatedAt.ok, false);
  assert.equal(modifiedCreatedAt.code, 'COMMENT_TIMESTAMP_MISMATCH');

  // 6C. Missing updated_at (must NOT fall back to created_at!) -> COMMENT_TIMESTAMP_MISSING
  const missingUpdatedAt = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({
      commentOverrides: { 8266963182: { updated_at: undefined } }
    }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(missingUpdatedAt.ok, false);
  assert.equal(missingUpdatedAt.code, 'COMMENT_TIMESTAMP_MISSING');

  // 6D. Wrong digest / caller-spoofed digest field on tampered body -> COMMENT_BODY_DIGEST_MISMATCH
  const wrongOrSpoofedDigest = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({
      commentOverrides: {
        8266963182: {
          body: 'fake body without SHA',
          body_sha256: VERIFIED_ISSUE11_REGISTRY_SPEC[3].expectedBodySha256,
          digest: VERIFIED_ISSUE11_REGISTRY_SPEC[3].expectedBodySha256
        }
      }
    }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(wrongOrSpoofedDigest.ok, false);
  assert.equal(wrongOrSpoofedDigest.code, 'COMMENT_BODY_DIGEST_MISMATCH');

  const untrustedAuthor = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({ commentOverrides: { 8266879527: { author_association: 'NONE' } } }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(untrustedAuthor.ok, false);
  assert.equal(untrustedAuthor.code, 'UNTRUSTED_COMMENT_AUTHOR');

  const wrongIssueRepo = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({
      commentOverrides: { 8266680422: { issue_url: 'https://api.github.com/repos/momentxd-byte/ai-trading-center/issues/1' } }
    }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(wrongIssueRepo.ok, false);
  assert.equal(wrongIssueRepo.code, 'COMMENT_ISSUE_URL_MISMATCH');

  const httpFail = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: makeInjectedFetch({ failUrl: '8266963182' }).fetchImpl,
    nowAt: FETCHED_AT
  });
  assert.equal(httpFail.ok, false);
  assert.equal(httpFail.code, 'GITHUB_READ_FAILED');
});

test('TOWER-CACHE-01 P0-10: Candidate 0.3.4 version parity, relayWorkbench.js SW pre-cache, and old r3/r2/r1/v0.3.3-r1 -> v0.3.4-r4 cache eviction', async () => {
  const expectedVersion = '0.3.4';
  const expectedCacheName = 'ai-team-tower-v0.3.4-r4';
  const oldR3CacheName = 'ai-team-tower-v0.3.4-r3';
  const oldR2CacheName = 'ai-team-tower-v0.3.4-r2';
  const oldR1CacheName = 'ai-team-tower-v0.3.4-r1';
  const oldProdCacheName = 'ai-team-tower-v0.3.3-r1';

  const swSource = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const mainJs = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

  assert.equal(pkg.version, expectedVersion);
  assert.match(pkg.description, /AI Team Tower V0\.3\.4/);
  assert.match(indexHtml, /<title>AI Team Tower V0\.3\.4 — 2\.5D AI 團隊總部<\/title>/);
  assert.match(indexHtml, /content="AI Team Tower V0\.3\.4 /);
  assert.match(indexHtml, /<span id="header-app-version">V0\.3\.4<\/span>/);
  assert.match(mainJs, /const APP_VERSION = '0\.3\.4';/);

  const baseSnapshot = sanitizePublicSnapshot(
    JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf8'))
  );
  const summary = computeTowerSummary(baseSnapshot.floors, baseSnapshot.tasks, Date.parse('2026-12-31T22:50:00Z'));
  const defaultMonitorHtml = renderMonitorView({
    snapshot: baseSnapshot,
    summary,
    nowMs: Date.parse('2026-12-31T22:50:00Z'),
    simFloor: 4,
    simStatus: 'working',
    swStatus: '離線快取就緒 (v0.3.4)',
    pollPlan: { label: '60s' }
  });
  assert.match(defaultMonitorHtml, /系統與安全（V0\.3\.4）/);

  // Execute real sw.js inside an isolated sandbox to verify install, activate old->new cache cleanup & GET_VERSION
  const listeners = new Map();
  const cacheStore = new Map([
    [oldR3CacheName, new Set(['./index.html', './sw.js'])],
    [oldR2CacheName, new Set(['./index.html', './sw.js'])],
    [oldR1CacheName, new Set(['./index.html', './sw.js'])],
    [oldProdCacheName, new Set(['./index.html', './sw.js'])],
    ['ai-team-tower-v0.3.2-r1', new Set(['./index.html'])],
    ['unrelated-origin-cache-v1', new Set(['./other.txt'])]
  ]);
  const deletedKeys = [];
  let claimed = false;

  const sandbox = {
    URL,
    self: {
      location: { origin: 'https://momentxd-byte.github.io' },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      skipWaiting() {},
      clients: {
        claim() {
          claimed = true;
          return Promise.resolve();
        }
      }
    },
    caches: {
      async open(name) {
        if (!cacheStore.has(name)) cacheStore.set(name, new Set());
        const bucket = cacheStore.get(name);
        return {
          async addAll(assets) {
            for (const asset of assets) bucket.add(asset);
          },
          async put(req) {
            bucket.add(String(req));
          }
        };
      },
      async keys() {
        return [...cacheStore.keys()];
      },
      async delete(key) {
        deletedKeys.push(key);
        return cacheStore.delete(key);
      },
      async match() {
        return null;
      }
    }
  };
  vm.runInNewContext(swSource, sandbox, { filename: 'sw.js' });

  // 1) GET_VERSION reports 0.3.4 & ai-team-tower-v0.3.4-r4 (distinct from old r3/r2/r1 & prod v0.3.3-r1)
  let versionReply = null;
  listeners.get('message')({
    data: { type: 'GET_VERSION' },
    ports: [{ postMessage(msg) { versionReply = msg; } }]
  });
  assert.equal(versionReply?.version, expectedVersion);
  assert.equal(versionReply?.cacheName, expectedCacheName);
  assert.notEqual(versionReply.cacheName, oldR3CacheName);
  assert.notEqual(versionReply.cacheName, oldR2CacheName);
  assert.notEqual(versionReply.cacheName, oldR1CacheName);
  assert.notEqual(versionReply.cacheName, oldProdCacheName);

  // 2) install pre-caches all 27 CORE_ASSETS including ./src/data/relayWorkbench.js & ./src/data/centralStatus.js and every listed file exists
  let installPromise = null;
  listeners.get('install')({ waitUntil(p) { installPromise = p; } });
  await installPromise;
  const cachedNewAssets = [...(cacheStore.get(expectedCacheName) || [])];
  assert.equal(cachedNewAssets.length, 27);
  assert.ok(cachedNewAssets.includes('./src/data/relayWorkbench.js'), 'relayWorkbench.js must stay pre-cached');
  assert.ok(cachedNewAssets.includes('./src/data/centralStatus.js'), 'centralStatus.js must be pre-cached');
  for (const asset of cachedNewAssets) {
    if (asset === './') continue;
    assert.ok(existsSync(new URL(`../${asset.replace(/^\.\//, '')}`, import.meta.url)), `Missing SW asset on disk: ${asset}`);
  }

  // 3) activate evicts old ai-team-tower-v0.3.4-r3, r2, r1, v0.3.3-r1 & v0.3.2-r1, keeps v0.3.4-r4 and unrelated cache
  let activatePromise = null;
  listeners.get('activate')({ waitUntil(p) { activatePromise = p; } });
  await activatePromise;
  assert.equal(claimed, true);
  assert.equal(cacheStore.has(oldR3CacheName), false, 'Old v0.3.4-r3 cache must be deleted on activate');
  assert.equal(cacheStore.has(oldR2CacheName), false, 'Old v0.3.4-r2 cache must be deleted on activate');
  assert.equal(cacheStore.has(oldR1CacheName), false, 'Old v0.3.4-r1 cache must be deleted on activate');
  assert.equal(cacheStore.has(oldProdCacheName), false, 'Old v0.3.3-r1 cache must be deleted on activate');
  assert.equal(cacheStore.has('ai-team-tower-v0.3.2-r1'), false, 'Old v0.3.2-r1 cache must be deleted on activate');
  assert.equal(cacheStore.has(expectedCacheName), true, 'New v0.3.4-r4 cache must remain active');
  assert.equal(cacheStore.has('unrelated-origin-cache-v1'), true, 'Unrelated cache must stay untouched');
  assert.deepEqual(deletedKeys.sort(), ['ai-team-tower-v0.3.2-r1', oldProdCacheName, oldR1CacheName, oldR2CacheName, oldR3CacheName]);
});
