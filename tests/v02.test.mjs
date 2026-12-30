import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseRelayV1Block, formatShortSha } from '../src/data/statusRules.js';
import { QUOTA_POLICY_MATRIX, resolveRealAgentQuota, formatGitHubRateQuota } from '../src/data/quotaRegistry.js';
import { scanForSensitiveLeaks, assertPublicSafePayload } from '../src/data/sanitizer.js';
import { mergeLiveGitHubIntoRealSnapshot, MockTowerProvider } from '../src/data/provider.js';

const NOW_ISO = '2026-12-30T00:35:00Z';

test('P1 & Security: Sanitizer blocks secrets and private relay repo leaks', () => {
  assert.ok(scanForSensitiveLeaks({ k: 'ghp_1234567890abcdefghijklmnop' }).length > 0);
  assert.ok(scanForSensitiveLeaks({ k: 'sk-1234567890abcdefghijklmnop' }).length > 0);
  assert.ok(scanForSensitiveLeaks({ url: 'https://github.com/momentxd-byte/ai-team-relay-lab' }).length > 0);
  assert.throws(() => assertPublicSafePayload({ token: 'github_pat_1234567890abcdefghijkl' }), /SECURITY_GUARD_BLOCKED/);
  assert.equal(assertPublicSafePayload({ repo: 'momentxd-byte/ai-team-tower', status: 'working' }), true);
});

test('P1: parseRelayV1Block accurately parses ai-relay/v1 JSON from GitHub Issue body', () => {
  const body = `Header\n<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"task_id":"TOWER-V02-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"abc-123"}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`;
  const parsed = parseRelayV1Block(body);
  assert.equal(parsed.task_id, 'TOWER-V02-REV');
  assert.equal(parsed.receiver, 'chatgpt-external');
  assert.equal(parsed.status, 'DISPATCHED');
  assert.equal(formatShortSha('5997dfbcaf99fc53402b228dda01d10ae2b91b49'), '5997dfb');
});

test('P1 & P3: Real snapshot hydrates live GitHub commits/issues without mixing mock data or assuming ChatGPT ACK', () => {
  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  assertPublicSafePayload(base);

  const liveBundle = {
    liveConnected: true,
    liveError: null,
    rateLimit: { limit: 60, remaining: 57, resetAt: Date.parse('2026-12-30T01:30:00Z'), updatedAt: NOW_ISO },
    commits: [
      {
        sha: 'abcdef1234567890abcdef1234567890abcdef12',
        commit: { message: 'feat: V0.2 real telemetry', committer: { date: '2026-12-30T00:34:00Z' } }
      }
    ],
    tags: [{ name: 'v0.1.0', commit: { sha: '5997dfbcaf99fc53402b228dda01d10ae2b91b49' } }],
    issues: [
      {
        number: 1,
        title: '[RELAY][TOWER-V02-REV] AI Team Tower V0.2 審查請求',
        state: 'open',
        comments: 0,
        html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/1',
        created_at: '2026-12-30T00:34:30Z',
        updated_at: '2026-12-30T00:34:30Z',
        body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"task_id":"TOWER-V02-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"n1","created_at":"2026-12-30T00:34:30Z","expires_at":"2026-12-30T02:04:30Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
      }
    ]
  };

  const merged = mergeLiveGitHubIntoRealSnapshot(base, liveBundle, NOW_ISO);
  assert.equal(merged.isMock, false);
  assert.equal(merged.dataMode, 'real');
  assert.equal(merged.connection.liveConnected, true);
  assert.equal(merged.connection.rateLimit.remainingLabel, '57/60');

  const f5 = merged.floors.find((f) => f.floor === 5);
  assert.equal(f5.commitSha, 'abcdef1234567890abcdef1234567890abcdef12');
  assert.equal(f5.quota.status, 'unknown');

  const f3 = merged.floors.find((f) => f.floor === 3);
  assert.equal(f3.status, 'pending_ack');
  assert.equal(f3.ackStatus, 'PENDING_ACK');
  assert.ok(f3.blockerReason.includes('ChatGPT 留言 ACK') && f3.blockerReason.includes('絕不假設已接收'));

  // Unconnected floors remain strictly no_data with unknown quota (zero mock mixing)
  for (const floorNum of [2, 1]) {
    const fl = merged.floors.find((f) => f.floor === floorNum);
    assert.equal(fl.status, 'no_data');
    assert.equal(fl.workMinutesToday, null);
    assert.equal(fl.quota.remainingLabel, '未知');
  }

  // V0.3.3: 4F Muse reflects Issue #10 Stage A delivery without fabricating live heartbeat, workMinutes, or quota
  const f4 = merged.floors.find((f) => f.floor === 4);
  assert.equal(f4.status, 'awaiting_review');
  assert.equal(f4.aiHeartbeatAt, null);
  assert.equal(f4.continuousHeartbeatAt, null);
  assert.equal(f4.workMinutesToday, null);
  assert.equal(f4.quota.remainingLabel, '未知');

  // V0.3.3: 6F Dot ingests single read-only report without fabricating live heartbeat, workMinutes, or quota
  const f6 = merged.floors.find((f) => f.floor === 6);
  assert.equal(f6.aiHeartbeatAt, null);
  assert.equal(f6.continuousHeartbeatAt, null);
  assert.equal(f6.workMinutesToday, null);
  assert.equal(f6.quota.remainingLabel, '未知');
});

test('P2: Legal quota registry never fabricates percentages for agents without public APIs', () => {
  assert.equal(QUOTA_POLICY_MATRIX.length, 7);
  for (const id of ['antigravity', 'chatgpt', 'dot', 'muse', 'gemini-helium', 'grok-build']) {
    const q = resolveRealAgentQuota(id, NOW_ISO);
    assert.equal(q.status, 'unknown');
    assert.equal(q.usedPercent, null);
    assert.equal(q.remainingLabel, '未知');
  }
  const gh = formatGitHubRateQuota({ limit: 5000, remaining: 4980, resetAt: Date.parse('2026-12-30T01:00:00Z') });
  assert.equal(gh.status, 'known');
  assert.equal(gh.remainingLabel, '4980/5000');
});

test('Strict isolation: MockTowerProvider always stamps isMock=true and dataMode=mock', async () => {
  const mock = new MockTowerProvider();
  const snap = await mock.fetchSnapshot(Date.parse(NOW_ISO));
  assert.equal(snap.isMock, true);
  assert.equal(snap.dataMode, 'mock');
  assert.ok(snap.floors.every((f) => f.dataMode === 'mock'));
});
