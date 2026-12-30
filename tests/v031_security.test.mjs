import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evaluateRelayIssue, isTrustedCommentAuthor } from '../src/data/relayLifecycle.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { mergeLiveGitHubIntoRealSnapshot } from '../src/data/provider.js';

const BASE_ISSUE = {
  number: 3,
  title: '[RELAY][TOWER-V031-REV] AI Team Tower V0.3.1 技術審查請求',
  state: 'open',
  comments: 1,
  html_url: 'https://github.com/momentxd-byte/ai-team-tower/issues/3',
  created_at: '2026-12-30T01:25:00Z',
  updated_at: '2026-12-30T01:30:00Z',
  body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","task_id":"TOWER-V031-REV","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"v031-nonce-xyz","created_at":"2026-12-30T01:25:00Z","expires_at":"2026-12-30T02:55:00Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
};

test('V0.3.1 Item 2: Rejects untrusted public GitHub users, wrong sender/receiver, and wrong protocol', () => {
  assert.equal(isTrustedCommentAuthor({ user: { login: 'momentxd-byte' }, author_association: 'OWNER' }), true);
  assert.equal(isTrustedCommentAuthor({ user: { login: 'stranger-bot' }, author_association: 'NONE' }), false);
  assert.equal(isTrustedCommentAuthor({}), false);

  const spoofedByStranger = {
    created_at: '2026-12-30T01:30:00Z',
    user: { login: 'random-public-user' },
    author_association: 'NONE',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","task_id":"TOWER-V031-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"v031-nonce-xyz","result":{"verdict":"PASS","execution_mode":"manual_github"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const wrongSenderMuse = {
    created_at: '2026-12-30T01:30:05Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","task_id":"TOWER-V031-REV","sender":"muse","receiver":"antigravity-remote","status":"COMPLETED","nonce":"v031-nonce-xyz","result":{"verdict":"PASS"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const wrongReceiver = {
    created_at: '2026-12-30T01:30:10Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","task_id":"TOWER-V031-REV","sender":"chatgpt-external","receiver":"dot","status":"COMPLETED","nonce":"v031-nonce-xyz","result":{"verdict":"PASS"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };

  const res = evaluateRelayIssue(
    BASE_ISSUE,
    [spoofedByStranger, wrongSenderMuse, wrongReceiver],
    Date.parse('2026-12-30T01:35:00Z')
  );
  assert.equal(res.ackStatus, 'PENDING_ACK');
  assert.equal(res.verifiedVerdict, null);
  assert.equal(res.untrustedRepliesRejected, 1);
  assert.equal(res.invalidRepliesRejected, 2);
});

test('V0.3.1 Item 3: FORBIDS auto-PASS when issue is closed without verified reply OR when verdict is missing', () => {
  // 3A. Closed issue with ZERO replies must NEVER be marked PASS or counted in performance
  const closedNoReply = {
    ...BASE_ISSUE,
    number: 99,
    state: 'closed',
    comments: 0,
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V031-CLOSED-TEST","sender":"antigravity-remote","receiver":"chatgpt-external","status":"DISPATCHED","nonce":"v031-nonce-closed","created_at":"2026-12-30T01:25:00Z","expires_at":"2026-12-30T02:55:00Z","result":null}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const evalClosed = evaluateRelayIssue(closedNoReply, [], Date.parse('2026-12-30T01:35:00Z'));
  assert.equal(evalClosed.verifiedVerdict, null);
  assert.equal(evalClosed.acceptance, '已關閉（未驗證）');
  assert.equal(evalClosed.taskState, 'closed_unverified');
  assert.equal(evalClosed.ackStatus, 'UNVERIFIED');
  assert.equal(evalClosed.receptionMode, 'closed_unverified');

  const base = JSON.parse(readFileSync(new URL('../data/real-snapshot.json', import.meta.url), 'utf-8'));
  const baseF3Count = base.floors.find((f) => f.floor === 3).passSampleCount;
  const merged = mergeLiveGitHubIntoRealSnapshot(
    base,
    { liveConnected: true, commits: [], tags: [], issues: [closedNoReply], commentsByIssue: {} },
    '2026-12-30T01:35:00Z'
  );
  const f3 = merged.floors.find((f) => f.floor === 3);
  assert.equal(f3.passSampleCount, baseF3Count); // NOT inflated!
  const taskClosed = merged.tasks.find((t) => t.id === 'TOWER-V031-CLOSED-TEST');
  assert.equal(taskClosed.state, 'closed_unverified');
  assert.equal(taskClosed.progress, null);
  assert.notEqual(taskClosed.acceptance, 'PASS');

  // 3B. COMPLETED reply missing `verdict` must be REJECTED (never defaulted to PASS!)
  const missingVerdictReply = {
    created_at: '2026-12-30T01:31:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V031-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"v031-nonce-xyz","result":{"execution_mode":"manual_github","executed_at":"2026-12-30T01:30:55Z"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const evalNoVerdict = evaluateRelayIssue(BASE_ISSUE, [missingVerdictReply], Date.parse('2026-12-30T01:35:00Z'));
  assert.equal(evalNoVerdict.verifiedVerdict, null);
  assert.equal(evalNoVerdict.ackStatus, 'PENDING_ACK');
  assert.equal(evalNoVerdict.invalidRepliesRejected, 1);
});

test('V0.3.1 Item 4: Self-declared scheduled_unattended JSON alone is downgraded to auto_claimed_unverified; premature post rejected', () => {
  // 4A. JSON claims scheduled_unattended with NO schedule_evidence -> auto_claimed_unverified
  const selfDeclaredOnly = {
    created_at: '2026-12-30T01:32:00Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V031-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"v031-nonce-xyz","result":{"verdict":"PASS","execution_mode":"scheduled_unattended","executed_at":"2026-12-30T01:31:59Z"}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const r1 = evaluateRelayIssue(BASE_ISSUE, [selfDeclaredOnly], Date.parse('2026-12-30T01:35:00Z'));
  assert.equal(r1.verifiedVerdict, 'PASS');
  assert.equal(r1.receptionMode, 'auto_claimed_unverified');

  // 4B. Has schedule_evidence, but comment posted BEFORE scheduled_run_time (premature!) -> auto_claimed_unverified
  const prematurePost = {
    created_at: '2026-12-30T01:29:00Z', // 1 min EARLY!
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V031-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"v031-nonce-xyz","result":{"verdict":"PASS","execution_mode":"scheduled_unattended","executed_at":"2026-12-30T01:28:55Z","schedule_evidence":{"trigger_id":"trig-999","scheduled_run_time":"2026-12-30T01:30:00Z","actual_wakeup_time":"2026-12-30T01:30:01Z","zero_human_relay":true,"attestation_type":"platform_trigger_audit","attestation_ref":"audit-999"}}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const r2 = evaluateRelayIssue(BASE_ISSUE, [prematurePost], Date.parse('2026-12-30T01:35:00Z'), {
    verifiedScheduleRefs: new Set(['audit-999'])
  });
  assert.equal(r2.receptionMode, 'auto_claimed_unverified');

  // 4C. Has valid timestamps & attestation_ref, but attestation_ref NOT in host verifiedScheduleRefs -> auto_claimed_unverified
  const unattestedSchedule = {
    created_at: '2026-12-30T01:30:05Z',
    user: { login: 'momentxd-byte' },
    author_association: 'OWNER',
    body: `<!-- AI-RELAY-V1 -->\n\`\`\`json\n{"protocol":"ai-relay/v1","mode":"B","task_id":"TOWER-V031-REV","sender":"chatgpt-external","receiver":"antigravity-remote","status":"COMPLETED","nonce":"v031-nonce-xyz","result":{"verdict":"PASS","execution_mode":"scheduled_unattended","executed_at":"2026-12-30T01:30:02Z","schedule_evidence":{"trigger_id":"trig-999","scheduled_run_time":"2026-12-30T01:30:00Z","actual_wakeup_time":"2026-12-30T01:30:01Z","zero_human_relay":true,"attestation_type":"platform_trigger_audit","attestation_ref":"forged-ref-000"}}}\n\`\`\`\n<!-- /AI-RELAY-V1 -->`
  };
  const r3 = evaluateRelayIssue(BASE_ISSUE, [unattestedSchedule], Date.parse('2026-12-30T01:35:00Z'), {
    verifiedScheduleRefs: new Set(['real-host-ref-123'])
  });
  assert.equal(r3.receptionMode, 'auto_claimed_unverified');
});

test('V0.3.1 Item 5: Recursive allowlist strips nested keys, validates types/enums/SHA/ISO/URLs, and scrubs free-text leaks', () => {
  const dirty = {
    schemaVersion: 'tower-telemetry/v3.1',
    isMock: false,
    rootLeak: { secret: 'drop-me' },
    reviewHandoff: {
      issueNumber: 3,
      issueUrl: 'https://evil.example.com/phishing', // unauthorized origin -> must become null!
      issueState: 'hacked_state', // invalid enum -> fallback 'open'
      nestedSecret: 'MUST_BE_STRIPPED',
      blockerReason: 'Contact admin@private-corp.com or visit https://internal.vps.local/admin'
    },
    floors: [
      {
        floor: 3,
        id: 'chatgpt',
        name: { toString: () => 'ObjectInjection' }, // non-string object -> rejected!
        roomTitle: 'ChatGPT 審查室',
        status: 'invalid_status', // invalid enum -> fallback 'no_data'
        commitSha: 'not-a-valid-sha!!', // invalid SHA -> null
        githubLastActivityAt: 'yesterday', // invalid ISO -> null
        currentTask: {
          id: 'TOWER-V031-REV',
          title: 'Review',
          progress: 999, // out of bounds -> null
          nestedPrivatePayload: { rawBody: 'LEAK' }
        },
        quota: {
          status: 'unknown',
          nestedBillingAccount: 'SECRET_CARD'
        },
        dataSource: {
          label: 'GitHub',
          type: 'live',
          internalTokenRef: 'LEAK'
        }
      }
    ],
    tasks: []
  };

  const clean = sanitizePublicSnapshot(dirty);
  assert.equal('rootLeak' in clean, false);
  assert.equal('nestedSecret' in clean.reviewHandoff, false);
  assert.equal(clean.reviewHandoff.issueUrl, null);
  assert.equal(clean.reviewHandoff.issueState, 'open');
  assert.ok(!clean.reviewHandoff.blockerReason.includes('admin@private-corp.com'));
  assert.ok(!clean.reviewHandoff.blockerReason.includes('https://internal.vps.local/admin'));
  assert.ok(clean.reviewHandoff.blockerReason.includes('[redacted-email]'));
  assert.ok(clean.reviewHandoff.blockerReason.includes('[redacted-url]'));

  const f = clean.floors[0];
  assert.equal(f.name, '未知'); // object rejected, NOT "[object Object]"
  assert.equal(f.status, 'no_data');
  assert.equal(f.commitSha, null);
  assert.equal(f.githubLastActivityAt, null);
  assert.equal(f.currentTask.progress, null);
  assert.equal('nestedPrivatePayload' in f.currentTask, false);
  assert.equal('nestedBillingAccount' in f.quota, false);
  assert.equal('internalTokenRef' in f.dataSource, false);
});
