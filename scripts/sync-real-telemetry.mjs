#!/usr/bin/env node
/**
 * Read-only telemetry sync script for AI Team Tower V0.2.
 * Fetches public repository state from `momentxd-byte/ai-team-tower` via `gh api`
 * and writes a sanitized, zero-secret `data/real-snapshot.json` verified by sanitizer.js.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRealAgentQuota } from '../src/data/quotaRegistry.js';
import { assertPublicSafePayload } from '../src/data/sanitizer.js';
import { mergeLiveGitHubIntoRealSnapshot } from '../src/data/provider.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const REPO = 'momentxd-byte/ai-team-tower';

function ghApiJson(endpoint) {
  const out = execFileSync('gh', ['api', endpoint], { encoding: 'utf-8' });
  return JSON.parse(out);
}

const syncedAt = new Date().toISOString();
const commits = ghApiJson(`repos/${REPO}/commits?per_page=8`);
const tags = ghApiJson(`repos/${REPO}/tags?per_page=5`);
const issues = ghApiJson(`repos/${REPO}/issues?state=all&per_page=20`).filter((i) => !i.pull_request);
const rate = ghApiJson('rate_limit')?.resources?.core || null;

const latestCommit = commits[0] || null;
const v01Tag = tags.find((t) => t.name === 'v0.1.0') || null;
const latestCommitTime = latestCommit?.commit?.committer?.date || syncedAt;
const latestCommitMsg = (latestCommit?.commit?.message || 'Initial commit').split('\n')[0];

const snapshot = {
  schemaVersion: 'tower-telemetry/v2',
  isMock: false,
  dataMode: 'real',
  sourceLabel: `真實資料同步快照（${REPO}）`,
  syncedAt,
  generatedAt: syncedAt,
  preservedRelease: {
    tag: v01Tag?.name || 'v0.1.0',
    sha: v01Tag?.commit?.sha || '5997dfbcaf99fc53402b228dda01d10ae2b91b49',
    branch: 'release/v0.1',
    source: `GitHub Tags (${REPO})`,
    updatedAt: syncedAt
  },
  connection: {
    liveConnected: false,
    sourceLabel: `已驗證真實快照（${REPO}）`,
    syncedAt,
    fetchedAt: syncedAt,
    rateLimit: rate
      ? {
          limit: rate.limit,
          remaining: rate.remaining,
          resetAt: rate.reset * 1000,
          source: 'GitHub API Sync Check（僅記錄建置同步當下餘額）',
          updatedAt: syncedAt
        }
      : null
  },
  p3ReviewHandoff: {
    protocol: 'ai-relay/v1',
    mode: 'Mode B (Single Dispatch / Single Reply)',
    status: 'PENDING_DISPATCH',
    ackStatus: 'PENDING_ACK',
    note: 'V0.2 推送完成後自動建立非機密審查 Issue；ChatGPT 端無自動監聽排程，須人工建立單次接收排程並授權此 Repo。'
  },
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
      commitSha: v01Tag?.commit?.sha || '5997dfbcaf99fc53402b228dda01d10ae2b91b49',
      currentTask: null,
      workMinutesToday: null,
      lastHeartbeat: '2026-12-30T00:27:37Z',
      lastActivityAt: '2026-12-30T00:27:37Z',
      latestOutcome: '已完成 V0.1 手機實測核准，授權啟動 V0.2 真實資料串接與自主回報',
      blockerReason: null,
      acceptanceResult: 'PASS',
      quota: resolveRealAgentQuota('boss', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      dataSource: {
        label: '專案里程碑核准紀錄（V0.1 → V0.2）',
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
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未串接外部遙測端點（真實模式不偽造資料）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('dot', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      dataSource: {
        label: '未串接外部來源',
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
      status: 'working',
      avatarTheme: 'antigravity',
      roomTheme: 'engineering',
      dataMode: 'real',
      ackStatus: 'ACKED',
      commitSha: latestCommit?.sha || null,
      currentTask: {
        id: 'TOWER-V02',
        title: 'AI Team Tower V0.2 真實資料串接、額度治理與自主回報',
        progress: null,
        sha: latestCommit?.sha || null,
        startedAt: '2026-12-30T00:27:37Z',
        lastActivityAt: latestCommitTime,
        lastProgressAt: latestCommitTime,
        source: `GitHub Commits (${REPO})`,
        updatedAt: syncedAt
      },
      workMinutesToday: null,
      lastHeartbeat: latestCommitTime,
      lastActivityAt: latestCommitTime,
      latestOutcome: `${latestCommitMsg}（${(latestCommit?.sha || '').slice(0, 7)}）`,
      blockerReason: null,
      acceptanceResult: '待驗收',
      quota: resolveRealAgentQuota('antigravity', syncedAt),
      completedTodayCount: commits.length,
      passRatePercent: null,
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
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未串接外部遙測端點（真實模式不偽造資料）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('muse', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      dataSource: {
        label: '未串接外部來源',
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
      lastHeartbeat: '2026-12-29T15:25:18Z',
      lastActivityAt: '2026-12-29T15:25:18Z',
      latestOutcome: '已完成 TEST-006-001 純無人值守跨廠牌驗收（17×19=323，PASS）；待接續 V0.2 審查',
      blockerReason: null,
      acceptanceResult: 'PASS',
      quota: resolveRealAgentQuota('chatgpt', syncedAt),
      completedTodayCount: 2,
      passRatePercent: 100,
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
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未串接外部遙測端點（真實模式不偽造資料）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('gemini-helium', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      dataSource: {
        label: '未串接外部來源',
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
      lastHeartbeat: null,
      lastActivityAt: null,
      latestOutcome: '尚未串接外部遙測端點（無公開 API 且未授權付費金鑰）',
      blockerReason: null,
      acceptanceResult: '未知',
      quota: resolveRealAgentQuota('grok-build', syncedAt),
      completedTodayCount: null,
      passRatePercent: null,
      dataSource: {
        label: '未串接外部來源',
        type: 'unconnected',
        updatedAt: syncedAt
      }
    }
  ],
  tasks: [
    ...issues.map((iss) => ({
      id: `GH-#${iss.number}`,
      title: iss.title,
      ownerFloor: 5,
      ownerName: 'Antigravity',
      state: iss.state === 'closed' ? 'completed' : 'in_progress',
      ack: iss.state === 'closed' ? 'ACKED' : 'PENDING_ACK',
      progress: iss.state === 'closed' ? 100 : null,
      sha: latestCommit?.sha || null,
      deliverable: iss.html_url,
      blocker: null,
      acceptance: iss.state === 'closed' ? 'PASS' : '待驗收',
      updatedAt: iss.updated_at || iss.created_at,
      source: `GitHub Issues (${REPO} #${iss.number})`,
      sourceUpdatedAt: syncedAt
    })),
    {
      id: 'TEST-007-V01',
      title: 'AI Team Tower V0.1 2.5D PWA 自主開發與手機實測（已保留 v0.1.0 標籤）',
      ownerFloor: 5,
      ownerName: 'Antigravity',
      state: 'completed',
      ack: 'ACKED',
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
      progress: 100,
      sha: null,
      deliverable: '已結案（非機密算術驗證 PASS，私人信箱細節已脫敏排除）',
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
      progress: 100,
      sha: null,
      deliverable: '已結案（讀寫與單次回傳驗證 PASS，私人信箱細節已脫敏排除）',
      blocker: null,
      acceptance: 'PASS',
      updatedAt: '2026-12-29T14:56:52Z',
      source: '隔離實驗已驗收脫敏摘要（無私人憑證）',
      sourceUpdatedAt: syncedAt
    }
  ]
};

const hydrated = mergeLiveGitHubIntoRealSnapshot(
  snapshot,
  {
    liveConnected: false,
    liveError: null,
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
    tags
  },
  syncedAt
);
hydrated.syncedAt = syncedAt;
assertPublicSafePayload(hydrated);

const outPath = resolve(ROOT, 'data/real-snapshot.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(hydrated, null, 2) + '\n', 'utf-8');
console.log('SYNCED_PUBLIC_SAFE_SNAPSHOT:', outPath, 'commits:', commits.length, 'issues:', issues.length);
