#!/usr/bin/env node
/**
 * Read-only telemetry sync script for AI Team Tower V0.3.
 * Syncs public repository state from `momentxd-byte/ai-team-tower` (commits, tags, issues, comments)
 * through the strict positive field allowlist (`sanitizePublicSnapshot`).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRealAgentQuota } from '../src/data/quotaRegistry.js';
import { sanitizePublicSnapshot } from '../src/data/whitelist.js';
import { mergeLiveGitHubIntoRealSnapshot } from '../src/data/provider.js';
import {
  fetchReadOnlyGitHubRegistrySnapshot,
  VERIFIED_ISSUE11_REGISTRY_SPEC
} from '../src/data/relayWorkbench.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const REPO = 'momentxd-byte/ai-team-tower';
const REGISTRY_ALLOWED_URLS = new Set([
  `https://api.github.com/repos/${REPO}/branches/dev/tower-team-001`,
  `https://api.github.com/repos/${REPO}/branches/main`,
  ...VERIFIED_ISSUE11_REGISTRY_SPEC.map(
    (s) => `https://api.github.com/repos/${REPO}/issues/comments/${s.commentId}`
  )
]);
const MAX_REGISTRY_GETS = 6;
const REGISTRY_GET_TIMEOUT_MS = 10_000;

async function runRegistryReadOnlyMode() {
  const observedAt = new Date().toISOString();
  const getRequests = [];
  let requestCount = 0;

  const strictPublicGetFetch = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      throw new Error(`FORBIDDEN_HTTP_METHOD_${method}`);
    }
    if (!REGISTRY_ALLOWED_URLS.has(url)) {
      throw new Error(`DISALLOWED_PUBLIC_URL_${url}`);
    }
    requestCount += 1;
    if (requestCount > MAX_REGISTRY_GETS) {
      throw new Error(`EXCEEDED_MAX_GET_BUDGET_${MAX_REGISTRY_GETS}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`TIMEOUT_AFTER_${REGISTRY_GET_TIMEOUT_MS}MS`, 'TimeoutError'));
    }, REGISTRY_GET_TIMEOUT_MS);
    let res;
    let bodyText;
    try {
      res = await fetch(url, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
        headers: { Accept: 'application/vnd.github+json' }
      });
      if (res?.redirected === true) {
        throw new Error(`FORBIDDEN_REDIRECT_RESPONSE_${url}`);
      }
      if (typeof res?.url === 'string' && res.url !== '' && res.url !== url) {
        throw new Error(`UNEXPECTED_RESPONSE_URL_${res.url}`);
      }
      if (typeof res?.text === 'function') {
        bodyText = await res.text();
      } else {
        bodyText = JSON.stringify(await res.json());
      }
    } finally {
      clearTimeout(timer);
    }
    getRequests.push({ url, http_status: res.status });
    return {
      ok: Boolean(res.ok),
      status: res.status,
      redirected: Boolean(res.redirected),
      url: res.url || '',
      json: async () => JSON.parse(bodyText)
    };
  };

  const result = await fetchReadOnlyGitHubRegistrySnapshot({
    fetchImpl: strictPublicGetFetch,
    nowAt: observedAt
  });

  const branchHeads = result.registryContract?.branch_heads || null;
  const sanitizedRecords = Array.isArray(result.records)
    ? result.records.map((r) => ({
        task_id: r.task_id,
        state: r.state,
        business_verdict: r.business_verdict,
        independent_review_status: r.independent_review_status,
        delivered_sha: r.delivered_sha,
        reviewed_sha: r.reviewed_sha,
        evidence_comment_id: r.evidence_comment_id,
        evidence_url: r.evidence_url,
        evidence_body_sha256: r.evidence_body_sha256,
        github_created_at: r.github_created_at,
        github_updated_at: r.github_updated_at,
        shared_account_caveat: Boolean(r.shared_account_caveat)
      }))
    : [];

  const payloadWithoutHash = {
    schema: 'tower-registry-readonly-evidence/v1',
    observed_at: observedAt,
    repo: REPO,
    ok: Boolean(result.ok),
    code: result.code || 'UNKNOWN',
    branch_heads: branchHeads,
    records: sanitizedRecords,
    get_requests_count: getRequests.length,
    get_requests: getRequests.sort((a, b) => a.url.localeCompare(b.url)),
    candidate_only: true,
    dot_formal_acceptance: false,
    actualDispatchPerformed: false,
    executorWired: false,
    published: false,
    callerIdentityAuthenticated: false,
    sharedGithubAccountCaveat: '共用 GitHub 帳號（momentxd-byte）不等於各 AI 獨立身分認證',
    evidence_hash_scope: 'full_sanitized_payload_excluding_evidence_sha256',
    evidence_hash_is_signature: false,
    real_external_dispatch_status: 'NOT RUN',
    real_identity_auth_status: 'NOT RUN',
    real_stop_isolation_status: 'NOT RUN',
    cross_platform_fencing_status: 'NOT RUN'
  };
  const evidenceSha256 = createHash('sha256')
    .update(JSON.stringify(payloadWithoutHash), 'utf8')
    .digest('hex');

  const payload = {
    ...payloadWithoutHash,
    evidence_sha256: evidenceSha256
  };

  process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  return result.ok ? 0 : 1;
}

if (process.argv.includes('--registry-read-only')) {
  const exitCode = await runRegistryReadOnlyMode();
  process.exit(exitCode);
}

function ghApiJson(endpoint) {
  const out = execFileSync('gh', ['api', endpoint], { encoding: 'utf-8' });
  return JSON.parse(out);
}

const syncedAt = new Date().toISOString();
const commits = ghApiJson(`repos/${REPO}/commits?per_page=8`);
const tags = ghApiJson(`repos/${REPO}/tags?per_page=6`);
const issues = ghApiJson(`repos/${REPO}/issues?state=all&per_page=20`).filter((i) => !i.pull_request);
const rate = ghApiJson('rate_limit')?.resources?.core || null;

const commentsByIssue = {};
for (const iss of issues) {
  if ((iss.comments || 0) > 0) {
    commentsByIssue[iss.number] = ghApiJson(`repos/${REPO}/issues/${iss.number}/comments?per_page=20`);
  }
}

const latestCommit = commits[0] || null;
const v01Tag = tags.find((t) => t.name === 'v0.1.0') || null;
const v02Tag = tags.find((t) => t.name === 'v0.2.0') || null;
const v03Tag = tags.find((t) => t.name === 'v0.3.0') || null;
const v031Tag = tags.find((t) => t.name === 'v0.3.1') || null;
const v032Tag = tags.find((t) => t.name === 'v0.3.2') || null;

const baseSnapshot = {
  schemaVersion: 'tower-telemetry/v3.3',
  isMock: false,
  dataMode: 'real',
  sourceLabel: `真實資料同步快照（${REPO}）`,
  syncedAt,
  generatedAt: syncedAt,
  preservedReleases: [
    {
      tag: 'v0.3.2',
      sha: v032Tag?.commit?.sha || 'bab70c30379e449b138926c3a2f0dfb1fab7a303',
      branch: 'release/v0.3.2',
      updatedAt: syncedAt
    },
    {
      tag: 'v0.3.1',
      sha: v031Tag?.commit?.sha || 'd4bdd8ab6c916f1500fe04ec0922f99b4289328d',
      branch: 'release/v0.3.1',
      updatedAt: syncedAt
    },
    {
      tag: 'v0.3.0',
      sha: v03Tag?.commit?.sha || '710da5700496a2de13428eee443aa6454f6e8f81',
      branch: 'release/v0.3',
      updatedAt: syncedAt
    },
    {
      tag: 'v0.2.0',
      sha: v02Tag?.commit?.sha || 'abcaf3ed101d4bd2aa76f321385242f19136f8c3',
      branch: 'release/v0.2',
      updatedAt: syncedAt
    },
    {
      tag: 'v0.1.0',
      sha: v01Tag?.commit?.sha || '5997dfbcaf99fc53402b228dda01d10ae2b91b49',
      branch: 'release/v0.1',
      updatedAt: syncedAt
    }
  ],
  floors: [
    {
      floor: 7,
      id: 'boss',
      name: '老闆（使用者）',
      roomTitle: '老闆專屬辦公室',
      role: '總決策與最終驗收',
      status: 'idle',
      avatarTheme: 'boss',
      roomTheme: 'penthouse',
      dataMode: 'real',
      ackStatus: 'ACKED',
      commitSha: v02Tag?.commit?.sha || 'abcaf3ed101d4bd2aa76f321385242f19136f8c3',
      currentTask: null,
      workMinutesToday: null,
      githubLastActivityAt: null,
      selfReportedWorkAt: '2026-12-30T00:53:39Z',
      continuousHeartbeatAt: null,
      aiHeartbeatAt: null,
      lastHeartbeat: null,
      lastActivityAt: '2026-12-30T00:53:39Z',
      latestOutcome: '完成 V0.2 Android 手機實測並核准推進 V0.3',
      blockerReason: null,
      acceptanceResult: 'PASS',
      quota: resolveRealAgentQuota('boss', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      passSampleCount: 0,
      passScopeLabel: '決策席位不適用通過率統計',
      dataSource: {
        label: '專案里程碑核准紀錄（V0.2 → V0.3）',
        type: 'verified_milestone',
        updatedAt: syncedAt
      }
    },
    {
      floor: 6,
      id: 'dot',
      name: 'Dot',
      roomTitle: 'Dot 總控室',
      role: '中央調度與跨專案監控',
      status: 'no_data',
      avatarTheme: 'dot',
      roomTheme: 'command',
      dataMode: 'real',
      ackStatus: 'NONE',
      commitSha: null,
      currentTask: null,
      workMinutesToday: null,
      githubLastActivityAt: null,
      selfReportedWorkAt: null,
      continuousHeartbeatAt: null,
      aiHeartbeatAt: null,
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未在本倉庫回報真實工作狀態（未知）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('dot', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      passSampleCount: 0,
      passScopeLabel: '尚無已結案紀錄（n=0）',
      dataSource: {
        label: '未串接外部來源（預留 ai-relay/v1 接入口）',
        type: 'unconnected',
        updatedAt: syncedAt
      }
    },
    {
      floor: 5,
      id: 'antigravity',
      name: 'Antigravity',
      roomTitle: 'Antigravity 自主開發室',
      role: '雲端全端自主開發與測試',
      status: 'idle',
      avatarTheme: 'antigravity',
      roomTheme: 'engineering',
      dataMode: 'real',
      ackStatus: 'NONE',
      commitSha: latestCommit?.sha || null,
      currentTask: null,
      workMinutesToday: null,
      githubLastActivityAt: latestCommit?.commit?.committer?.date || null,
      selfReportedWorkAt: null,
      continuousHeartbeatAt: null,
      aiHeartbeatAt: null,
      lastHeartbeat: null,
      lastActivityAt: latestCommit?.commit?.committer?.date || null,
      latestOutcome: '基準版本 V0.3.2（bab70c3），依 GitHub Issue 實況同步中',
      blockerReason: null,
      acceptanceResult: '待驗收',
      quota: resolveRealAgentQuota('antigravity', syncedAt),
      completedTodayCount: 2,
      passRatePercent: 100,
      passSampleCount: 2,
      passScopeLabel: '已發佈版本（v0.1.0 PASS、v0.2.0 有條件通過）',
      dataSource: {
        label: `GitHub Commits API (${REPO})`,
        type: 'synced_snapshot',
        updatedAt: syncedAt
      }
    },
    {
      floor: 4,
      id: 'muse',
      name: 'Muse（Karina）',
      roomTitle: 'Muse（Karina）產品開發室',
      role: '產品介面設計與體驗打磨',
      status: 'no_data',
      avatarTheme: 'muse',
      roomTheme: 'studio',
      dataMode: 'real',
      ackStatus: 'NONE',
      commitSha: null,
      currentTask: null,
      workMinutesToday: null,
      githubLastActivityAt: null,
      selfReportedWorkAt: null,
      continuousHeartbeatAt: null,
      aiHeartbeatAt: null,
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未在本倉庫回報真實工作狀態（未知）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('muse', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      passSampleCount: 0,
      passScopeLabel: '尚無已結案紀錄（n=0）',
      dataSource: {
        label: '未串接外部來源（預留 ai-relay/v1 接入口）',
        type: 'unconnected',
        updatedAt: syncedAt
      }
    },
    {
      floor: 3,
      id: 'chatgpt',
      name: 'ChatGPT',
      roomTitle: 'ChatGPT 審查室',
      role: '獨立技術審查與品質稽核',
      status: 'idle',
      avatarTheme: 'chatgpt',
      roomTheme: 'review',
      dataMode: 'real',
      ackStatus: 'ACKED',
      commitSha: null,
      currentTask: null,
      workMinutesToday: null,
      githubLastActivityAt: '2026-12-29T15:25:18Z',
      selfReportedWorkAt: '2026-12-29T15:25:17.266Z',
      continuousHeartbeatAt: null,
      aiHeartbeatAt: null,
      lastHeartbeat: null,
      lastActivityAt: '2026-12-29T15:25:18Z',
      latestOutcome: '已完成 TEST-006-001 自動排程驗收（PASS）及 V0.2 人工轉達審查（有條件通過）',
      blockerReason: null,
      acceptanceResult: 'PASS',
      quota: resolveRealAgentQuota('chatgpt', syncedAt),
      completedTodayCount: 2,
      passRatePercent: 100,
      passSampleCount: 2,
      passScopeLabel: '已結案跨廠牌 GitHub 驗收紀錄（TEST-005 / TEST-006）',
      dataSource: {
        label: '已驗證隔離實驗脫敏紀錄（TEST-005 / TEST-006）',
        type: 'verified_milestone',
        updatedAt: syncedAt
      }
    },
    {
      floor: 2,
      id: 'gemini-helium',
      name: 'Gemini Helium',
      roomTitle: 'Gemini Helium 技術顧問室',
      role: '系統架構顧問與效能診斷',
      status: 'no_data',
      avatarTheme: 'helium',
      roomTheme: 'advisory',
      dataMode: 'real',
      ackStatus: 'NONE',
      commitSha: null,
      currentTask: null,
      workMinutesToday: null,
      githubLastActivityAt: null,
      aiHeartbeatAt: null,
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未在本倉庫回報真實工作狀態（未知）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('gemini-helium', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      passSampleCount: 0,
      passScopeLabel: '尚無已結案紀錄（n=0）',
      dataSource: {
        label: '未串接外部來源（預留 ai-relay/v1 接入口）',
        type: 'unconnected',
        updatedAt: syncedAt
      }
    },
    {
      floor: 1,
      id: 'grok-build',
      name: 'Grok Build',
      roomTitle: 'Grok Build 備援室',
      role: '快速備援建置與緊急支援',
      status: 'no_data',
      avatarTheme: 'grok',
      roomTheme: 'bunker',
      dataMode: 'real',
      ackStatus: 'NONE',
      commitSha: null,
      currentTask: null,
      workMinutesToday: null,
      githubLastActivityAt: null,
      aiHeartbeatAt: null,
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未在本倉庫回報真實工作狀態（無公開 API 且未授權付費金鑰）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('grok-build', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      passSampleCount: 0,
      passScopeLabel: '尚無已結案紀錄（n=0）',
      dataSource: {
        label: '未串接外部來源（預留 ai-relay/v1 接入口）',
        type: 'unconnected',
        updatedAt: syncedAt
      }
    }
  ],
  tasks: [
    {
      id: 'TEST-007-V02',
      title: 'AI Team Tower V0.2 真實資料串接與合法額度（已保留 v0.2.0 標籤）',
      ownerFloor: 5,
      ownerName: 'Antigravity',
      state: 'completed',
      ack: 'ACKED',
      receptionMode: 'manual_external',
      progress: 100,
      sha: v02Tag?.commit?.sha || 'abcaf3ed101d4bd2aa76f321385242f19136f8c3',
      deliverable: `https://github.com/${REPO}/releases/tag/v0.2.0`,
      blocker: null,
      acceptance: '有條件通過',
      updatedAt: '2026-12-30T00:53:39Z',
      source: `GitHub Tag v0.2.0 (${REPO}) + 站外人工轉達審查結論`,
      sourceUpdatedAt: syncedAt
    },
    {
      id: 'TEST-007-V01',
      title: 'AI Team Tower V0.1 2.5D PWA 自主開發與手機實測（已保留 v0.1.0 標籤）',
      ownerFloor: 5,
      ownerName: 'Antigravity',
      state: 'completed',
      ack: 'ACKED',
      receptionMode: 'manual_external',
      progress: 100,
      sha: v01Tag?.commit?.sha || '5997dfbcaf99fc53402b228dda01d10ae2b91b49',
      deliverable: `https://github.com/${REPO}/releases/tag/v0.1.0`,
      blocker: null,
      acceptance: 'PASS',
      updatedAt: '2026-12-30T00:19:19Z',
      source: `GitHub Tag v0.1.0 (${REPO})`,
      sourceUpdatedAt: syncedAt
    },
    {
      id: 'TEST-006-001',
      title: '純淨跨廠牌無人值守雙向閉環實驗（17×19=323，脫敏摘要）',
      ownerFloor: 3,
      ownerName: 'ChatGPT',
      state: 'completed',
      ack: 'ACKED',
      receptionMode: 'auto_scheduled',
      progress: 100,
      sha: null,
      deliverable: '已結案（自動排程雙向驗證 PASS，私人信箱細節已依白名單排除）',
      blocker: null,
      acceptance: 'PASS',
      updatedAt: '2026-12-29T15:32:14Z',
      source: '隔離實驗已驗收脫敏摘要（無私人憑證）',
      sourceUpdatedAt: syncedAt
    },
    {
      id: 'TEST-005-001',
      title: '跨廠牌 GitHub Issue 信箱讀寫與協議驗證（12×13=156，脫敏摘要）',
      ownerFloor: 3,
      ownerName: 'ChatGPT',
      state: 'completed',
      ack: 'ACKED',
      receptionMode: 'manual_github',
      progress: 100,
      sha: null,
      deliverable: '已結案（GitHub 跨廠牌讀寫驗證 PASS，私人信箱細節已依白名單排除）',
      blocker: null,
      acceptance: 'PASS',
      updatedAt: '2026-12-29T14:56:52Z',
      source: '隔離實驗已驗收脫敏摘要（無私人憑證）',
      sourceUpdatedAt: syncedAt
    }
  ]
};

const hydrated = mergeLiveGitHubIntoRealSnapshot(
  baseSnapshot,
  {
    liveConnected: false,
    liveError: null,
    notModifiedCount: 0,
    rateLimit: rate
      ? {
          limit: rate.limit,
          remaining: rate.remaining,
          resetAt: rate.reset * 1000,
          source: 'GitHub API Sync Check（建置同步當下餘額）',
          updatedAt: syncedAt
        }
      : null,
    commits,
    issues,
    commentsByIssue,
    tags
  },
  syncedAt
);
hydrated.syncedAt = syncedAt;
const safeOutput = sanitizePublicSnapshot(hydrated);

const outPath = resolve(ROOT, 'data/real-snapshot.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(safeOutput, null, 2) + '\n', 'utf-8');
console.log('SYNCED_V03_ALLOWLIST_SNAPSHOT:', outPath, 'commits:', commits.length, 'issues:', issues.length);
