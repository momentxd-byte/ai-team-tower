import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { sanitizePublicSnapshot, ALLOWED_FLOOR_KEYS, ALLOWED_TASK_KEYS } from '../src/data/whitelist.js';
import {
  computeAdaptivePollPlan,
  BASE_POLL_INTERVAL_MS,
  THROTTLED_MEDIUM_MS,
  THROTTLED_LOW_MS
} from '../src/data/pollingController.js';
import {
  evaluateRelayIssue,
  deduplicateTasks,
  latestIsoTimestamp,
  RECEIVER_TO_FLOOR
} from '../src/data/relayLifecycle.js';
import { mergeLiveGitHubIntoRealSnapshot } from '../src/data/provider.js';
import { createTowerSceneAdapter, WebGL3DRendererStub } from '../src/renderers/sceneAdapter.js';

const NOW_ISO = '2026-12-30T01:05:00Z';

test('P2 Whitelist: sanitizePublicSnapshot strips unlisted/private keys and enforces progress=null when unknown', () => {
  const dirty = {
    schemaVersion: 'tower-telemetry/v3',
    isMock: false,
    secretNote: 'MUST_BE_DROPPED',
    privateHeaders: { authorization: 'should_never_pass' },
    floors: [
      {
        floor: 3,
        id: 'chatgpt',
        name: 'ChatGPT',
        roomTitle: 'ChatGPT 審查室',
        role: '審查',
        status: 'blocked',
        unapprovedExtraField: 'DROP_ME',
        currentTask: { id: 'T1', title: 'Review', progress: '75%' },
        workMinutesToday: 'bad',
        passRatePercent: undefined,
        passSampleCount: 2,
        passScopeLabel: 'TEST-005 / TEST-006'
      }
    ],
    tasks: [
      {
        id: 'T1',
        title: 'Review',
        ownerFloor: 3,
        ownerName: 'ChatGPT',
        state: 'blocked',
        progress: 'guessed',
        internalRawBody: 'DROP_THIS_TOO'
      }
    ]
  };

  const clean = sanitizePublicSnapshot(dirty);
  assert.equal('secretNote' in clean, false);
  assert.equal('privateHeaders' in clean, false);
  assert.equal('unapprovedExtraField' in clean.floors[0], false);
  assert.equal('internalRawBody' in clean.tasks[0], false);
  assert.equal(clean.floors[0].currentTask.progress, null);
  assert.equal(clean.floors[0].workMinutesToday, null);
  assert.equal(clean.tasks[0].progress, null);
  assert.ok(ALLOWED_FLOOR_KEYS.includes('githubLastActivityAt'));
  assert.ok(ALLOWED_FLOOR_KEYS.includes('aiHeartbeatAt'));
  assert.ok(ALLOWED_FLOOR_KEYS.includes('passSampleCount'));
  assert.ok(ALLOWED_FLOOR_KEYS.includes('passScopeLabel'));
  assert.ok(ALLOWED_TASK_KEYS.includes('receptionMode'));
});

test('P1 Adaptive Polling: 60s foreground, quota throttling, pause on low quota, background stop, and mock isolation', () => {
  const nowMs = Date.parse(NOW_ISO);

  // Foreground normal (plenty quota)
  const normal = computeAdaptivePollPlan({ limit: 60, remaining: 50, resetAt: nowMs + 1800_000 }, true, 'real', nowMs);
  assert.equal(normal.intervalMs, BASE_POLL_INTERVAL_MS);
  assert.equal(normal.paused, false);
  assert.equal(normal.reason, 'normal_60s');

  // Medium throttle (remaining < 20 or < 35%)
  const medium = computeAdaptivePollPlan({ limit: 60, remaining: 15, resetAt: nowMs + 1800_000 }, true, 'real', nowMs);
  assert.equal(medium.intervalMs, THROTTLED_MEDIUM_MS);
  assert.equal(medium.reason, 'throttled_medium');

  // Low throttle (remaining < 10 or < 15%)
  const low = computeAdaptivePollPlan({ limit: 60, remaining: 6, resetAt: nowMs + 1800_000 }, true, 'real', nowMs);
  assert.equal(low.intervalMs, THROTTLED_LOW_MS);
  assert.equal(low.reason, 'throttled_low');

  // Guard pause (remaining <= 2)
  const guard = computeAdaptivePollPlan({ limit: 60, remaining: 2, resetAt: nowMs + 900_000 }, true, 'real', nowMs);
  assert.equal(guard.paused, true);
  assert.equal(guard.reason, 'rate_limit_guard');

  // Background stops polling immediately
  const bg = computeAdaptivePollPlan({ limit: 60, remaining: 58, resetAt: nowMs + 1800_000 }, false, 'real', nowMs);
  assert.equal(bg.intervalMs, null);
  assert.equal(bg.paused, true);
  assert.equal(bg.reason, 'background');

  // Mock mode never polls external API
  const mock = computeAdaptivePollPlan({ limit: 60, remaining: 58, resetAt: nowMs + 1800_000 }, true, 'mock', nowMs);
  assert.equal(mock.intervalMs, null);
  assert.equal(mock.paused, true);
  assert.equal(mock.reason, 'mock_mode');
});

test('P0/P2/P4 Relay Lifecycle: separates auto_scheduled vs manual_github vs unreceived, rejects echo, and avoids double counting', () => {
  const issue = {
    number: 2,
    state: 'open',
    comments: 0,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/2',
    created_at: '2026-12-30T01:00:00Z',
    updated_at: '2026-12-30T01:00:00Z',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"task_id":"TOWER-V03-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"nonce-v03","created_at":"2026-12-30T01:00:00Z","expires_at":"2026-12-30T02:30:00Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };

  // 1. No comments -> strictly PENDING_ACK / unreceived / no ChatGPT heartbeat fabricated
  const pending = evaluateRelayIssue(issue, [], Date.parse('2026-12-30T01:05:00Z'));
  assert.equal(pending.ackStatus, 'PENDING_ACK');
  assert.equal(pending.receptionMode, 'unreceived');
  assert.equal(pending.verifiedVerdict, null);
  assert.equal(pending.replyAiHeartbeatAt, null);
  assert.equal(pending.replyGithubActivityAt, null);

  // 2. Echo comment from sender -> must be ignored!
  const echoComment = {
    created_at: '2026-12-30T01:01:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V03-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"COMPLETED","nonce":"nonce-v03","result":{"verdict":"PASS","executed_at":"2026-12-30T01:00:55Z","execution_mode":"manual_github"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const afterEcho = evaluateRelayIssue(issue, [echoComment], Date.parse('2026-12-30T01:05:00Z'));
  assert.equal(afterEcho.ackStatus, 'PENDING_ACK');
  assert.equal(afterEcho.verifiedVerdict, null);

  // 3. Verified auto_scheduled reply from trusted author with host-attested schedule_evidence
  const realReply = {
    created_at: '2026-12-30T01:12:05Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V03-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"nonce-v03","result":{"verdict":"PASS","execution_mode":"scheduled_unattended","executed_at":"2026-12-30T01:12:01Z","schedule_evidence":{"trigger_id":"trig-v03-001","scheduled_run_time":"2026-12-30T01:12:00Z","actual_wakeup_time":"2026-12-30T01:12:01Z","zero_human_relay":true,"attestation_type":"platform_trigger_audit","attestation_ref":"audit-run-20261230-0112"}}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const verified = evaluateRelayIssue(
    { ...issue, comments: 1 },
    [realReply],
    Date.parse('2026-12-30T01:15:00Z'),
    { verifiedScheduleRefs: new Set(['audit-run-20261230-0112']) }
  );
  assert.equal(verified.ackStatus, 'ACKED');
  assert.equal(verified.receptionMode, 'auto_scheduled');
  assert.equal(verified.verifiedVerdict, 'PASS');
  assert.equal(verified.replyGithubActivityAt, '2026-12-30T01:12:05Z');
  assert.equal(verified.replySelfReportedAt, '2026-12-30T01:12:01Z');
  assert.equal(verified.replyContinuousHeartbeatAt, null);
  assert.equal(verified.replyAiHeartbeatAt, null);

  // 4. Deduplication prevents counting the same task twice
  const deduped = deduplicateTasks([
    { id: 'TOWER-V03-REV', title: 'Live' },
    { id: 'tower-v03-rev', title: 'Duplicate' },
    { id: 'TEST-006-001', title: 'Historical' }
  ]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].title, 'Live');

  // 5. All 6 AI floors mapped for progressive multi-agent onboarding
  for (const agent of ['dot', 'antigravity-remote', 'muse', 'chatgpt-external', 'gemini-helium', 'grok-build']) {
    assert.ok(RECEIVER_TO_FLOOR[agent]);
  }
  assert.equal(latestIsoTimestamp('2026-12-29T15:25:18Z', '2026-12-30T01:12:05Z'), '2026-12-30T01:12:05Z');
});

test('P2 ChatGPT Consistency: Antigravity dispatch never overwrites ChatGPT githubLastActivityAt or aiHeartbeatAt', () => {
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const baseF3 = base.floors.find((f) => f.floor === 3);
  const liveBundle = {
    liveConnected: true,
    liveError: null,
    notModifiedCount: 1,
    rateLimit: { limit: 60, remaining: 58, resetAt: Date.parse('2026-12-30T02:00:00Z'), updatedAt: NOW_ISO },
    commits: [
      {
        sha: '1111111111111111111111111111111111111111',
        commit: { message: 'feat: V0.3 release', committer: { date: '2026-12-30T01:02:00Z' } }
      }
    ],
    tags: [
      { name: 'v0.3.0', commit: { sha: '710da5700496a2de13428eee443aa6454f6e8f81' } },
      { name: 'v0.2.0', commit: { sha: 'abcaf3ed101d4bd2aa76f321385242f19136f8c3' } },
      { name: 'v0.1.0', commit: { sha: '5997dfbcaf99fc53402b228dda01d10ae2b91b49' } }
    ],
    issues: [
      {
        number: 2,
        title: '[RELAY][TOWER-V03-REV] AI Team Tower V0.3 技術審查請求',
        state: 'open',
        comments: 0,
        html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/2',
        created_at: '2026-12-30T02:55:00Z',
        updated_at: '2026-12-30T02:55:00Z',
        body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V03-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"n-v03","created_at":"2026-12-30T02:55:00Z","expires_at":"2026-12-30T04:25:00Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
      },
      {
        number: 1,
        title: '[RELAY][TOWER-V02-REV] AI Team Tower V0.2 技術審查請求',
        state: 'open',
        comments: 0,
        html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/1',
        created_at: '2026-12-30T00:39:46Z',
        updated_at: '2026-12-30T00:39:46Z',
        body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V02-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"n-v02","created_at":"2026-12-30T00:39:46Z","expires_at":"2026-12-30T02:09:46Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
      }
    ],
    commentsByIssue: {}
  };

  const merged = mergeLiveGitHubIntoRealSnapshot(base, liveBundle, '2026-12-30T02:56:00Z');
  const f3 = merged.floors.find((f) => f.floor === 3);
  // ChatGPT's last GitHub activity & AI heartbeat remain its own verified reply timestamps, NOT Antigravity's 02:55:00Z dispatch!
  assert.equal(f3.githubLastActivityAt, baseF3.githubLastActivityAt);
  assert.equal(f3.aiHeartbeatAt, baseF3.aiHeartbeatAt);
  assert.equal(merged.reviewHandoff.taskId, 'TOWER-V03-REV');
  assert.equal(merged.reviewHandoff.receptionMode, 'unreceived');

  // Ensure TOWER-V02-REV appears strictly ONCE (no duplicate from base + live)
  const v02Matches = merged.tasks.filter((t) => t.id === 'TOWER-V02-REV');
  assert.equal(v02Matches.length, 1);
});

test('P3 Architecture: SceneAdapter stays on 2.5D while reserving clean 3D extension contract', () => {
  const adapter = createTowerSceneAdapter('2.5d');
  assert.equal(adapter.activeMode, '2.5d');
  assert.deepEqual(adapter.supportedModes, ['2.5d']);
  assert.deepEqual(adapter.reservedModes, ['3d']);

  // Requesting 3d gracefully falls back to 2.5d until 3D is implemented
  const fallback = createTowerSceneAdapter('3d');
  assert.equal(fallback.activeMode, '2.5d');

  const stub = new WebGL3DRendererStub();
  assert.equal(stub.isSupported(), false);
  assert.throws(() => stub.render(), /預留擴充介面/);
});

test('P0 Handoff Repair (Req 6/7/8): Verified ChatGPT reply unblocks 3F, updates tasks & performance, separates manual vs auto, and ignores duplicate replies', () => {
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const baseF3Samples = base.floors.find((f) => f.floor === 3).passSampleCount;
  const issue2 = {
    number: 92,
    title: '[RELAY][TOWER-V03-REV-TEST] AI Team Tower V0.3 技術審查請求',
    state: 'open',
    comments: 2,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/92',
    created_at: '2026-12-30T02:09:16Z',
    updated_at: '2026-12-30T02:20:05Z',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V03-REV-TEST","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"df2140cf-4f51-41bb-82d6-d096c715de8b","created_at":"2026-12-30T02:09:16Z","expires_at":"2026-12-30T03:39:16Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const firstAutoReply = {
    created_at: '2026-12-30T02:20:02Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V03-REV-TEST","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"df2140cf-4f51-41bb-82d6-d096c715de8b","result":{"verdict":"PASS","execution_mode":"scheduled_unattended","executed_at":"2026-12-30T02:20:00Z","schedule_evidence":{"trigger_id":"trig-002","scheduled_run_time":"2026-12-30T02:20:00Z","actual_wakeup_time":"2026-12-30T02:20:00Z","zero_human_relay":true,"attestation_type":"platform_trigger_audit","attestation_ref":"audit-002"}}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const duplicateReply = {
    created_at: '2026-12-30T02:20:05Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V03-REV-TEST","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"df2140cf-4f51-41bb-82d6-d096c715de8b","result":{"verdict":"FAIL","execution_mode":"manual_github","executed_at":"2026-12-30T02:20:04Z"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };

  const merged = mergeLiveGitHubIntoRealSnapshot(
    base,
    {
      liveConnected: true,
      liveError: null,
      commits: [{ sha: '710da5700496a2de13428eee443aa6454f6e8f81', commit: { message: 'feat: V0.3', committer: { date: '2026-12-30T01:07:10Z' } } }],
      tags: [],
      issues: [issue2],
      commentsByIssue: { 92: [duplicateReply, firstAutoReply] } // reversed input order tests chronological sorting!
    },
    '2026-12-30T02:21:00Z',
    { verifiedScheduleRefs: new Set(['audit-002']) }
  );

  // 3F automatically unblocked + updated outcome + performance incremented strictly once
  const f3 = merged.floors.find((f) => f.floor === 3);
  assert.equal(f3.status, 'idle');
  assert.equal(f3.ackStatus, 'ACKED');
  assert.equal(f3.blockerReason, null);
  assert.equal(f3.currentTask, null);
  assert.equal(f3.githubLastActivityAt, '2026-12-30T02:20:02Z');
  assert.equal(f3.selfReportedWorkAt, '2026-12-30T02:20:00Z');
  assert.equal(f3.continuousHeartbeatAt, null);
  assert.equal(f3.aiHeartbeatAt, null);
  assert.equal(f3.completedTodayCount, baseF3Samples + 1);
  assert.equal(f3.passSampleCount, baseF3Samples + 1);
  assert.equal(f3.passRatePercent, 100);
  assert.ok(f3.passScopeLabel.includes('TOWER-V03-REV-TEST'));

  // 5F acceptance updated to PASS
  const f5 = merged.floors.find((f) => f.floor === 5);
  assert.equal(f5.acceptanceResult, 'PASS');

  // Review handoff records auto_scheduled & duplicate reply ignored cleanly
  assert.equal(merged.reviewHandoff.receptionMode, 'auto_scheduled');
  assert.equal(merged.reviewHandoff.verifiedVerdict, 'PASS');
  assert.equal(merged.reviewHandoff.duplicateRepliesIgnored, 1);

  // Task updated to completed with zero duplicate entries
  const v03Tasks = merged.tasks.filter((t) => t.id === 'TOWER-V03-REV-TEST');
  assert.equal(v03Tasks.length, 1);
  assert.equal(v03Tasks[0].state, 'completed');
  assert.equal(v03Tasks[0].progress, 100);
  assert.equal(v03Tasks[0].receptionMode, 'auto_scheduled');
});

test('P0 Handoff Expiry Guard: Rejects replies posted after expires_at and forbids reusing expired nonces', () => {
  const expiredIssue = {
    number: 1,
    state: 'open',
    comments: 1,
    html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/1',
    created_at: '2026-12-30T00:39:46Z',
    updated_at: '2026-12-30T02:15:00Z',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","task_id":"TOWER-V02-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"old-expired-nonce","created_at":"2026-12-30T00:39:46Z","expires_at":"2026-12-30T02:09:46Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const lateReply = {
    created_at: '2026-12-30T02:15:00Z', // 5+ minutes AFTER expires_at!
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","task_id":"TOWER-V02-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"old-expired-nonce","result":{"verdict":"PASS","execution_mode":"manual_github","executed_at":"2026-12-30T02:14:58Z"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };

  const res = evaluateRelayIssue(expiredIssue, [lateReply], Date.parse('2026-12-30T02:20:00Z'));
  assert.equal(res.isExpired, true);
  assert.equal(res.ackStatus, 'EXPIRED');
  assert.equal(res.receptionMode, 'expired_unreceived');
  assert.equal(res.verifiedVerdict, null);
  assert.equal(res.expiredRepliesRejected, 1);
  assert.ok(res.blockerReason.includes('禁止沿用過期 nonce'));
});
