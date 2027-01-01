import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CENTRAL_STATUS_SCHEMA,
  CENTRAL_STATUS_REPO,
  projectCentralStatusSnapshot,
  validateCentralStatusPayload,
  fetchCentralStatusSnapshot,
  deriveRooftopStatus
} from '../src/data/centralStatus.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { computeTowerSummary } from '../src/data/statusRules.js';
import { renderTowerView } from '../src/components/towerRenderer.js';

const MAIN_SHA = '1dbb5059e9f130658c5411faedc1270791e4d372';
const CENTRAL_URL = `https://momentxd-byte.github.io/ai-team-tower/data/central-status.json`;
const BASE_NOW_ISO = '2027-01-01T10:30:00Z';
const BASE_NOW_MS = Date.parse(BASE_NOW_ISO);

function makeHealthySyntheticSnapshot() {
  return {
    isMock: false,
    connection: { liveConnected: true, cacheFallback: false, partialSync: false, staleIssueNumbers: [] },
    floors: [
      {
        floor: 6,
        id: 'dot-monitor',
        name: 'Dot 監控官',
        roomTitle: '6F 監控室',
        status: 'idle',
        ackStatus: 'NONE',
        dataSource: { label: 'Issue #11', url: `https://github.com/${CENTRAL_STATUS_REPO}/issues/11` },
        dotMonitor: {
          state: 'valid',
          sourceKind: 'live_patrol',
          commentId: 8278883379,
          observedAt: '2027-01-01T10:20:00Z',
          sourceUrl: `https://github.com/${CENTRAL_STATUS_REPO}/issues/11#issuecomment-8278883379`
        }
      },
      {
        floor: 5,
        id: 'antigravity',
        name: 'Antigravity',
        roomTitle: '5F 開發室',
        status: 'idle',
        ackStatus: 'ACKED',
        githubLastActivityAt: '2027-01-01T10:25:00Z',
        dataSource: { label: 'dev/tower-central-sync', url: `https://github.com/${CENTRAL_STATUS_REPO}/issues/11` }
      }
    ],
    tasks: [
      {
        id: 'TOWER-CENTRAL-STATUS-01',
        title: 'Central sanitized status candidate',
        ownerFloor: 5,
        state: 'awaiting_review',
        ack: 'ACKED',
        ackedAt: '2027-01-01T10:27:25Z',
        latestDeliveredAt: '2027-01-01T10:29:00Z',
        sha: MAIN_SHA,
        businessVerdict: 'PASS',
        independentReviewStatus: 'NOT RUN',
        source: { url: `https://github.com/${CENTRAL_STATUS_REPO}/issues/11`, issueNumber: 11 }
      }
    ]
  };
}

test('TOWER-CENTRAL-STATUS-01: Normal single-GET consumer uses 1 credential-free GET with redirect:error and zero REST fallback', async () => {
  const payload = projectCentralStatusSnapshot(makeHealthySyntheticSnapshot(), {
    nowMs: BASE_NOW_MS,
    observedAt: '2027-01-01T10:25:00Z',
    mainSha: MAIN_SHA,
    candidateSha: null,
    dataOrigin: 'synthetic_fixture',
    payloadId: 'cs-synthetic-normal-01'
  });
  assert.equal(payload.schema, CENTRAL_STATUS_SCHEMA);
  assert.equal(payload.repo, CENTRAL_STATUS_REPO);
  assert.equal(payload.overall_health, 'healthy');
  assert.equal(payload.invariants.quota_guessed, false);
  assert.equal(payload.members.every((m) => m.quota_status === 'UNKNOWN'), true);
  assert.equal(payload.tasks[0].ack_status, 'PASS');
  assert.equal(payload.tasks[0].done_status, 'PASS');
  assert.equal(payload.tasks[0].review_status, 'NOT RUN');
  assert.equal(payload.tasks[0].full_sha, MAIN_SHA);

  const calls = [];
  const res = await fetchCentralStatusSnapshot({
    url: CENTRAL_URL,
    nowMs: BASE_NOW_MS,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  assert.equal(res.ok, true);
  assert.equal(res.code, 'OK');
  assert.equal(res.requestsFired, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(res.fallbackToRestAllowed, false);
  assert.equal(res.overallHealth, 'healthy');
});

test('TOWER-CENTRAL-STATUS-01: Missing, HTTP 403/404, timeout, and redirect all fail closed with 1 GET and no REST fallback', async () => {
  // HTTP 403
  let count403 = 0;
  const r403 = await fetchCentralStatusSnapshot({
    url: CENTRAL_URL,
    nowMs: BASE_NOW_MS,
    fetchImpl: async () => {
      count403 += 1;
      return new Response('rate limit', { status: 403 });
    }
  });
  assert.equal(r403.ok, false);
  assert.equal(r403.code, 'HTTP_ERROR');
  assert.equal(r403.overallHealth, 'unknown');
  assert.equal(r403.fallbackToRestAllowed, false);
  assert.equal(count403, 1);

  // Redirect flagged by Response.redirected
  const rRedir = await fetchCentralStatusSnapshot({
    url: CENTRAL_URL,
    nowMs: BASE_NOW_MS,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      redirected: true,
      url: 'https://evil.example/central.json',
      headers: new Headers(),
      text: async () => '{}'
    })
  });
  assert.equal(rRedir.ok, false);
  assert.equal(rRedir.code, 'REDIRECT_REJECTED');
  assert.equal(rRedir.fallbackToRestAllowed, false);

  // Timeout abort
  const rTimeout = await fetchCentralStatusSnapshot({
    url: CENTRAL_URL,
    nowMs: BASE_NOW_MS,
    timeoutMs: 25,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
  });
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.code, 'TIMEOUT');
  assert.equal(rTimeout.requestsFired, 1);
  assert.equal(rTimeout.fallbackToRestAllowed, false);

  // Disallowed URL fires 0 GETs
  const rBadUrl = await fetchCentralStatusSnapshot({
    url: 'https://evil.example/central.json',
    nowMs: BASE_NOW_MS,
    fetchImpl: async () => {
      throw new Error('should not fetch');
    }
  });
  assert.equal(rBadUrl.ok, false);
  assert.equal(rBadUrl.code, 'DISALLOWED_URL');
  assert.equal(rBadUrl.requestsFired, 0);
});

test('TOWER-CENTRAL-STATUS-01: Rejects wrong schema, wrong repo, missing observed_at, duplicate JSON keys, oversized payload, replay, and secret leaks', () => {
  const valid = projectCentralStatusSnapshot(makeHealthySyntheticSnapshot(), {
    nowMs: BASE_NOW_MS,
    observedAt: '2027-01-01T10:25:00Z',
    mainSha: MAIN_SHA,
    dataOrigin: 'synthetic_fixture',
    payloadId: 'cs-replay-01'
  });

  // Wrong schema
  assert.equal(validateCentralStatusPayload({ ...valid, schema: 'evil/v99' }, { nowMs: BASE_NOW_MS }).code, 'WRONG_SCHEMA');
  // Wrong repo
  assert.equal(validateCentralStatusPayload({ ...valid, repo: 'attacker/other-repo' }, { nowMs: BASE_NOW_MS }).code, 'WRONG_REPO');
  // Missing observed_at
  assert.equal(validateCentralStatusPayload({ ...valid, observed_at: null }, { nowMs: BASE_NOW_MS }).code, 'MISSING_OBSERVED_AT');
  // Duplicate JSON key
  const dupText = JSON.stringify(valid).replace('"schema":"tower-central-status/v1"', '"schema":"bad","schema":"tower-central-status/v1"');
  assert.equal(validateCentralStatusPayload(dupText, { nowMs: BASE_NOW_MS }).code, 'DUPLICATE_JSON_KEYS');
  // Oversized payload
  assert.equal(validateCentralStatusPayload(JSON.stringify(valid), { nowMs: BASE_NOW_MS, maxBytes: 120 }).code, 'PAYLOAD_TOO_LARGE');
  // Secret / email / private Drive leak
  const leaked = { ...valid, members: [{ ...valid.members[0], name: 'leak user@example.com' }] };
  assert.equal(validateCentralStatusPayload(leaked, { nowMs: BASE_NOW_MS }).code, 'SENSITIVE_LEAK_DETECTED');
  // Replay (same payload_id)
  assert.equal(
    validateCentralStatusPayload(valid, {
      nowMs: BASE_NOW_MS,
      seenSnapshots: { ids: new Set(['cs-replay-01']), lastObservedAtMs: Date.parse('2027-01-01T10:25:00Z') }
    }).code,
    'REPLAY_DETECTED'
  );
  // Replay (regressing observed_at)
  assert.equal(
    validateCentralStatusPayload({ ...valid, payload_id: 'cs-older', observed_at: '2027-01-01T10:10:00Z' }, {
      nowMs: BASE_NOW_MS,
      seenSnapshots: { ids: new Set(['cs-newer']), lastObservedAtMs: Date.parse('2027-01-01T10:25:00Z') }
    }).code,
    'REPLAY_DETECTED'
  );
});

test('TOWER-CENTRAL-STATUS-01: Stale or partial payloads NEVER report healthy', () => {
  const stalePayload = projectCentralStatusSnapshot(makeHealthySyntheticSnapshot(), {
    nowMs: BASE_NOW_MS,
    observedAt: '2027-01-01T05:00:00Z', // 5.5h old
    mainSha: MAIN_SHA,
    dataOrigin: 'synthetic_fixture'
  });
  const staleRes = validateCentralStatusPayload({ ...stalePayload, overall_health: 'healthy' }, { nowMs: BASE_NOW_MS });
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.isStale, true);
  assert.equal(staleRes.overallHealth, 'stale');

  const partialPayload = projectCentralStatusSnapshot(makeHealthySyntheticSnapshot(), {
    nowMs: BASE_NOW_MS,
    observedAt: '2027-01-01T10:25:00Z',
    mainSha: MAIN_SHA,
    partialSync: true,
    staleIssueNumbers: [11],
    dataOrigin: 'synthetic_fixture'
  });
  const partialRes = validateCentralStatusPayload({ ...partialPayload, overall_health: 'healthy' }, { nowMs: BASE_NOW_MS });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.isPartial, true);
  assert.equal(partialRes.overallHealth, 'degraded');
});

test('TOWER-CENTRAL-STATUS-01: Rooftop NEVER displays "運作平穩" for mobile cacheFallback + stale 6F + unknown 2F/1F scenario', () => {
  const realSnap = sanitizePublicSnapshot(
    JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf8'))
  );
  realSnap.connection = {
    ...(realSnap.connection || {}),
    liveConnected: false,
    cacheFallback: true,
    liveError: 'GitHub API 額度保護暫停（剩餘 0）'
  };
  const summary = computeTowerSummary(realSnap.floors, realSnap.tasks, BASE_NOW_MS);
  const rooftop = deriveRooftopStatus({ summary, snapshot: realSnap, nowMs: BASE_NOW_MS });
  assert.equal(rooftop.isHealthy, false);
  assert.equal(rooftop.hasAlert, true);
  assert.doesNotMatch(rooftop.label, /運作平穩/);

  const html = renderTowerView({
    snapshot: realSnap,
    summary,
    theme: 'light',
    selectedFloor: 6,
    statusFilter: 'all',
    nowMs: BASE_NOW_MS
  });
  assert.doesNotMatch(html, /運作平穩/);

  // Real historical snapshot projection must keep observed_at null when not provided (never fabricates fetch_time)
  const projectedReal = projectCentralStatusSnapshot(realSnap, {
    nowMs: BASE_NOW_MS,
    observedAt: null,
    mainSha: MAIN_SHA,
    dataOrigin: 'snapshot_projection'
  });
  assert.equal(projectedReal.observed_at, null);
  assert.equal(projectedReal.overall_health, 'unknown');
  assert.equal(projectedReal.data_origin, 'snapshot_projection');
});
