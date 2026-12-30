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
  const pending = evaluateRelayIssue(issue, []);
  assert.equal(pending.ackStatus, 'PENDING_ACK');
  assert.equal(pending.receptionMode, 'unreceived');
  assert.equal(pending.verifiedVerdict, null);
  assert.equal(pending.replyAiHeartbeatAt, null);
  assert.equal(pending.replyGithubActivityAt, null);

  // 2. Echo comment from sender -> must be ignored!
  const echoComment = {
    created_at: '2026-12-30T01:01:00Z',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"task_id":"TOWER-V03-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"COMPLETED","nonce":"nonce-v03","result":{"verdict":"PASS"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const afterEcho = evaluateRelayIssue(issue, [echoComment]);
  assert.equal(afterEcho.ackStatus, 'PENDING_ACK');
  assert.equal(afterEcho.verifiedVerdict, null);

  // 3. Verified auto_scheduled reply from chatgpt-external
  const realReply = {
    created_at: '2026-12-30T01:12:05Z',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"task_id":"TOWER-V03-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"nonce-v03","result":{"verdict":"PASS","execution_mode":"scheduled_unattended","executed_at":"2026-12-30T01:12:01Z"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const verified = evaluateRelayIssue({ ...issue, comments: 1 }, [realReply]);
  assert.equal(verified.ackStatus, 'ACKED');
  assert.equal(verified.receptionMode, 'auto_scheduled');
  assert.equal(verified.verifiedVerdict, 'PASS');
  assert.equal(verified.replyGithubActivityAt, '2026-12-30T01:12:05Z');
  assert.equal(verified.replyAiHeartbeatAt, '2026-12-30T01:12:01Z');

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
        created_at: '2026-12-30T01:04:00Z',
        updated_at: '2026-12-30T01:04:00Z',
        body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"task_id":"TOWER-V03-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"n-v03","created_at":"2026-12-30T01:04:00Z","expires_at":"2026-12-30T02:34:00Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
      },
      {
        number: 1,
        title: '[RELAY][TOWER-V02-REV] AI Team Tower V0.2 技術審查請求',
        state: 'open',
        comments: 0,
        html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/1',
        created_at: '2026-12-30T00:39:46Z',
        updated_at: '2026-12-30T00:39:46Z',
        body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"task_id":"TOWER-V02-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"n-v02","created_at":"2026-12-30T00:39:46Z","expires_at":"2026-12-30T02:09:46Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
      }
    ],
    commentsByIssue: {}
  };

  const merged = mergeLiveGitHubIntoRealSnapshot(base, liveBundle, NOW_ISO);
  const f3 = merged.floors.find((f) => f.floor === 3);
  // ChatGPT's last GitHub activity remains its own last verified reply (2026-12-29T15:25:18Z), NOT 01:04:00Z dispatch!
  assert.equal(f3.githubLastActivityAt, '2026-12-29T15:25:18Z');
  assert.equal(f3.aiHeartbeatAt, '2026-12-29T15:25:17.266Z');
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
