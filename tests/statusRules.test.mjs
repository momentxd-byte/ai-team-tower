import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateStallStatus,
  computeTowerSummary,
  formatDurationMinutes,
  formatRelativeTime,
  STALL_THRESHOLD_MINUTES
} from '../src/data/statusRules.js';
import { createMockSnapshot } from '../src/data/mockData.js';
import { MockTowerProvider, RemoteJsonProvider } from '../src/data/provider.js';

const FIXED_NOW = Date.parse('2026-12-30T00:00:00Z');

test('Mock snapshot contains all 7 required floors (7F down to 1F) and explicit isMock flag', () => {
  const snap = createMockSnapshot(FIXED_NOW);
  assert.equal(snap.isMock, true);
  assert.equal(snap.floors.length, 7);
  assert.deepEqual(
    snap.floors.map((f) => f.floor),
    [7, 6, 5, 4, 3, 2, 1]
  );

  const titles = snap.floors.map((f) => f.roomTitle);
  assert.ok(titles[0].includes('老闆'));
  assert.ok(titles[1].includes('Dot'));
  assert.ok(titles[2].includes('Antigravity'));
  assert.ok(titles[3].includes('Muse'));
  assert.ok(titles[4].includes('ChatGPT'));
  assert.ok(titles[5].includes('Gemini Helium'));
  assert.ok(titles[6].includes('Grok Build'));

  // All 5 visual states represented in initial showcase
  const statuses = new Set(snap.floors.map((f) => f.status));
  assert.deepEqual(statuses, new Set(['working', 'idle', 'blocked', 'error', 'no_data']));
});

test('Honesty rule: idle without assigned task is normal standby, never stalled', () => {
  const idleAgent = {
    floor: 4,
    name: 'Muse（Karina）',
    status: 'idle',
    currentTask: null
  };
  const res = evaluateStallStatus(idleAgent, FIXED_NOW);
  assert.equal(res.isStalled, false);
  assert.equal(res.code, 'NORMAL_STANDBY');
});

test('Honesty rule: no_data agent never reports stalled or fabricated metrics', () => {
  const snap = createMockSnapshot(FIXED_NOW);
  const grok = snap.floors.find((f) => f.floor === 1);
  assert.equal(grok.status, 'no_data');
  assert.equal(grok.currentTask, null);
  assert.equal(grok.lastHeartbeat, null);
  assert.equal(grok.workMinutesToday, null);

  const res = evaluateStallStatus(grok, FIXED_NOW);
  assert.equal(res.isStalled, false);
  assert.equal(res.code, 'NO_DATA');
  assert.equal(formatDurationMinutes(grok.workMinutesToday), '—');
  assert.equal(formatRelativeTime(grok.lastHeartbeat, FIXED_NOW), '無紀錄');
});

test('Stall detection triggers ONLY when active incomplete task lacks progress >= 30 minutes', () => {
  const stalledAgent = {
    floor: 2,
    name: 'Gemini Helium',
    status: 'working',
    currentTask: {
      id: 'ADV-109',
      title: 'Test task',
      progress: 40,
      lastProgressAt: new Date(FIXED_NOW - (STALL_THRESHOLD_MINUTES + 5) * 60000).toISOString()
    }
  };
  const res = evaluateStallStatus(stalledAgent, FIXED_NOW);
  assert.equal(res.isStalled, true);
  assert.equal(res.code, 'SUSPECTED_STALL');

  const activeHealthyAgent = {
    floor: 5,
    name: 'Antigravity',
    status: 'working',
    currentTask: {
      id: 'TEST-007',
      title: 'Building PWA',
      progress: 78,
      lastProgressAt: new Date(FIXED_NOW - 5 * 60000).toISOString()
    }
  };
  const healthyRes = evaluateStallStatus(activeHealthyAgent, FIXED_NOW);
  assert.equal(healthyRes.isStalled, false);
  assert.equal(healthyRes.code, 'HEALTHY');
});

test('Rooftop summary accurately aggregates working, completed, active tasks, and alerts', () => {
  const snap = createMockSnapshot(FIXED_NOW);
  const summary = computeTowerSummary(snap.floors, snap.tasks, FIXED_NOW);
  assert.equal(summary.counts.totalSeats, 7);
  assert.equal(summary.counts.working, 3);
  assert.equal(summary.counts.idle, 1);
  assert.equal(summary.counts.blocked, 1);
  assert.equal(summary.counts.error, 1);
  assert.equal(summary.counts.no_data, 1);
  assert.equal(summary.counts.stalled, 1);
  assert.equal(summary.completedToday, 3);
  assert.equal(summary.activeTasks, 5);
  assert.ok(summary.alertCount >= 3);
});

test('MockTowerProvider supports safe status preview override & reset; RemoteJsonProvider fails closed', async () => {
  const mockProvider = new MockTowerProvider();
  mockProvider.setFloorStatusPreview(4, 'working');
  const updated = await mockProvider.fetchSnapshot(FIXED_NOW);
  assert.equal(updated.floors.find((f) => f.floor === 4).status, 'working');

  mockProvider.resetPreviews();
  const restored = await mockProvider.fetchSnapshot(FIXED_NOW);
  assert.equal(restored.floors.find((f) => f.floor === 4).status, 'idle');

  const remote = new RemoteJsonProvider('');
  await assert.rejects(() => remote.fetchSnapshot(), /尚未設定真實資料端點/);
});
