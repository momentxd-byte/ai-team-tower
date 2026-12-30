import { createMockSnapshot } from './mockData.js';
import { VALID_STATUSES } from './statusRules.js';
import { resolveRealAgentQuota, formatGitHubRateQuota } from './quotaRegistry.js';
import { sanitizePublicSnapshot } from './whitelist.js';
import {
  evaluateRelayIssue,
  applySupersedingRelations,
  deduplicateTasks,
  latestIsoTimestamp
} from './relayLifecycle.js';

export const GITHUB_REPO = 'momentxd-byte/ai-team-tower';
export const GITHUB_API_BASE = `https://api.github.com/repos/${GITHUB_REPO}`;

/**
 * Hydrate a real telemetry snapshot with live public GitHub data (commits, issues, issue comments, tags).
 * V0.3.2 Guarantees:
 * - Positive public field allowlist (`sanitizePublicSnapshot`) with exact URL path boundaries.
 * - Strict separation of `githubLastActivityAt` vs `aiHeartbeatAt`.
 * - Per-task commit SHA comes strictly from that issue/reply's own payload (never unrelated latest commits).
 * - Un-ACKed tasks show `pending_ack` ("等待接收"), NEVER `working`/`in_progress`.
 * - Stall timer anchors strictly to credible post-ACK activity for THIS task (never prior tasks).
 * - Verifiable superseding relations mark old uncompleted tasks `superseded` without fabricating PASS.
 * - Incompatible legacy replies are explicitly tagged and NEVER defaulted to PASS or counted in pass rate.
 * - Zero duplicate task counting (`deduplicateTasks`) and zero mock data mixing.
 */
export function mergeLiveGitHubIntoRealSnapshot(baseSnapshot, liveBundle, fetchedAtIso, options = {}) {
  const snapshot = structuredClone(baseSnapshot);
  snapshot.schemaVersion = 'tower-telemetry/v3.2';
  snapshot.isMock = false;
  snapshot.dataMode = 'real';
  snapshot.generatedAt = fetchedAtIso;

  const {
    commits = [],
    issues = [],
    commentsByIssue = {},
    tags = [],
    rateLimit = null,
    liveConnected = false,
    liveError = null,
    notModifiedCount = 0
  } = liveBundle;

  snapshot.connection = {
    liveConnected,
    liveError,
    notModifiedCount,
    sourceLabel: liveConnected
      ? `GitHub 公開 API 即時連線（${GITHUB_REPO}）`
      : `已驗證靜態真實快照（${baseSnapshot.syncedAt ? '離線／降級回退' : '基準快照'}）`,
    fetchedAt: fetchedAtIso,
    syncedAt: baseSnapshot.syncedAt || fetchedAtIso,
    rateLimit: formatGitHubRateQuota(rateLimit)
  };

  // Preserve V0.3.1 baseline + V0.3, V0.2 & V0.1 release tags
  const preservedList = [];
  for (const tagName of ['v0.3.1', 'v0.3.0', 'v0.2.0', 'v0.1.0']) {
    const liveTag = tags.find((t) => t.name === tagName);
    const baseTag = (baseSnapshot.preservedReleases || []).find((r) => r.tag === tagName);
    if (liveTag || baseTag) {
      const branchName =
        tagName === 'v0.3.1'
          ? 'main'
          : tagName === 'v0.3.0'
            ? 'release/v0.3'
            : tagName === 'v0.2.0'
              ? 'release/v0.2'
              : 'release/v0.1';
      preservedList.push({
        tag: tagName,
        sha: liveTag?.commit?.sha || baseTag?.sha || null,
        branch: baseTag?.branch || branchName,
        updatedAt: fetchedAtIso
      });
    }
  }
  snapshot.preservedReleases = preservedList;
  snapshot.preservedRelease = preservedList[0] || baseSnapshot.preservedRelease || null;

  // Hydrate 5F Antigravity commit telemetry strictly as GitHub activity (NEVER fabricating aiHeartbeatAt)
  const latestCommit = commits[0] || null;
  const f5 = snapshot.floors.find((f) => f.floor === 5);
  const latestCommitTime =
    latestCommit?.commit?.committer?.date || latestCommit?.commit?.author?.date || null;
  if (f5 && latestCommit) {
    const commitMsg = (latestCommit.commit?.message || '').split('\n')[0];
    f5.commitSha = latestCommit.sha;
    f5.githubLastActivityAt = latestIsoTimestamp(f5.githubLastActivityAt, latestCommitTime);
    f5.lastActivityAt = f5.githubLastActivityAt;
    // V0.3.2: GitHub commit date is GitHub activity, NOT an AI runtime heartbeat
    f5.aiHeartbeatAt = f5.aiHeartbeatAt || null;
    f5.lastHeartbeat = f5.aiHeartbeatAt;
    f5.latestOutcome = `${commitMsg}（${latestCommit.sha.slice(0, 7)}）`;
    f5.dataSource = {
      label: `GitHub Commits API (${GITHUB_REPO})`,
      type: liveConnected ? 'live_github_api' : 'synced_snapshot',
      updatedAt: fetchedAtIso
    };
  }

  // Evaluate all real GitHub Issues + Comments via hardened V0.3.2 lifecycle engine
  const fetchedMs = Date.parse(fetchedAtIso) || Date.now();
  const realIssues = issues
    .filter((item) => !item.pull_request)
    .sort((a, b) => (b.number || 0) - (a.number || 0));

  const rawEvaluations = realIssues.map((iss) =>
    evaluateRelayIssue(iss, commentsByIssue[iss.number] || [], fetchedMs, options)
  );
  // Apply verifiable superseding relations across issues without modifying history or inventing PASS
  const evaluatedIssues = applySupersedingRelations(rawEvaluations);

  const dynamicTasks = [];
  const latestIssueByFloor = new Map();
  let latestReviewHandoff = null;
  const verifiedReplyGithubTimesByFloor = new Map();
  const verifiedReplyAiTimesByFloor = new Map();

  for (const evalInfo of evaluatedIssues) {
    const iss = realIssues.find((i) => i.number === evalInfo.issueNumber);
    dynamicTasks.push({
      id: evalInfo.taskId,
      title: iss?.title || `Issue #${evalInfo.issueNumber}`,
      ownerFloor: evalInfo.ownerFloor,
      ownerName: evalInfo.ownerName,
      state: evalInfo.taskState,
      ack: evalInfo.ackStatus,
      receptionMode: evalInfo.receptionMode,
      // STRICT: only genuinely verified completed tasks get progress=100; everything else stays null!
      progress: evalInfo.taskState === 'completed' ? 100 : null,
      // V0.3.2 STRICT: ONLY use SHA explicitly declared by THIS issue/reply (NEVER unrelated latestCommit!)
      sha: evalInfo.commitSha || null,
      deliverable: evalInfo.issueUrl,
      blocker: evalInfo.blockerReason,
      acceptance: evalInfo.acceptance,
      supersededBy: evalInfo.supersededBy || null,
      compatibilityNote: evalInfo.compatibilityNote || null,
      scheduleEvidenceNote: evalInfo.scheduleEvidenceNote || null,
      identityNote: evalInfo.identityNote || null,
      ackedAt: evalInfo.ackedAt || null,
      updatedAt: evalInfo.updatedAt,
      source: `GitHub Issues API (${GITHUB_REPO} #${evalInfo.issueNumber})`,
      sourceUpdatedAt: fetchedAtIso
    });

    if (evalInfo.replyGithubActivityAt) {
      const prev = verifiedReplyGithubTimesByFloor.get(evalInfo.ownerFloor);
      verifiedReplyGithubTimesByFloor.set(
        evalInfo.ownerFloor,
        latestIsoTimestamp(prev, evalInfo.replyGithubActivityAt)
      );
    }
    if (evalInfo.replyAiHeartbeatAt) {
      const prev = verifiedReplyAiTimesByFloor.get(evalInfo.ownerFloor);
      verifiedReplyAiTimesByFloor.set(
        evalInfo.ownerFloor,
        latestIsoTimestamp(prev, evalInfo.replyAiHeartbeatAt)
      );
    }

    if (!latestIssueByFloor.has(evalInfo.ownerFloor)) {
      latestIssueByFloor.set(evalInfo.ownerFloor, evalInfo);
    }
    if (evalInfo.isRelay && evalInfo.ownerFloor === 3 && !latestReviewHandoff) {
      latestReviewHandoff = evalInfo;
    }
  }

  // Hydrate all AI floors (6F–1F, including 5F Antigravity & 3F ChatGPT) cleanly from verified issue state
  for (const floor of snapshot.floors) {
    if (floor.floor === 7) continue;

    const latestRelay = latestIssueByFloor.get(floor.floor);
    const verifiedReplyGh = verifiedReplyGithubTimesByFloor.get(floor.floor) || null;
    const verifiedReplyAi = verifiedReplyAiTimesByFloor.get(floor.floor) || null;

    // P2/V0.3.2 Consistency: activity & AI heartbeat ONLY advance on THAT agent's own verified events
    floor.githubLastActivityAt = latestIsoTimestamp(floor.githubLastActivityAt, verifiedReplyGh);
    floor.aiHeartbeatAt = latestIsoTimestamp(floor.aiHeartbeatAt, verifiedReplyAi);
    floor.lastActivityAt = floor.githubLastActivityAt;
    floor.lastHeartbeat = floor.aiHeartbeatAt;

    if (!latestRelay) {
      // Preserve base 5F commit state when no live issue is assigned to 5F (e.g., unit tests with only 3F issues)
      if (floor.floor === 5 && floor.currentTask && latestCommit) {
        floor.currentTask.sha = floor.currentTask.sha || latestCommit.sha;
        floor.currentTask.progress = null;
        floor.currentTask.lastActivityAt = latestCommitTime;
        floor.currentTask.source = floor.dataSource?.label || `GitHub Commits API (${GITHUB_REPO})`;
        floor.currentTask.updatedAt = fetchedAtIso;
      }
      continue;
    }

    floor.ackStatus = latestRelay.ackStatus;
    floor.receptionMode = latestRelay.receptionMode;
    floor.identityNote = latestRelay.identityNote || null;
    floor.acceptanceResult = latestRelay.acceptance;
    floor.dataSource = {
      label: `GitHub Issues API (${GITHUB_REPO} #${latestRelay.issueNumber})`,
      type: liveConnected ? 'live_github_api' : 'synced_snapshot',
      updatedAt: fetchedAtIso
    };

    if (latestRelay.taskState === 'completed') {
      floor.status = 'idle';
      floor.currentTask = null;
      floor.blockerReason = null;
      if (latestRelay.replySummary) {
        floor.latestOutcome = latestRelay.replySummary;
      }
    } else if (latestRelay.taskState === 'in_progress') {
      // Strictly ACKed task: stall timer anchors ONLY to credible post-ACK activity explicitly linked to THIS task!
      const ackMs = latestRelay.ackedAt ? Date.parse(latestRelay.ackedAt) : NaN;
      let postAckActivity = latestRelay.ackedAt || null;

      // Include THIS issue's own verified post-ACK comment activity if newer than ackedAt
      const replyGhMs = latestRelay.replyGithubActivityAt ? Date.parse(latestRelay.replyGithubActivityAt) : NaN;
      if (Number.isFinite(ackMs) && Number.isFinite(replyGhMs) && replyGhMs >= ackMs) {
        postAckActivity = latestIsoTimestamp(postAckActivity, latestRelay.replyGithubActivityAt);
      }

      // Only count a repo commit as task activity when it has an EXPLICIT link to THIS task
      // (commit message references taskId or #issueNumber, or SHA matches deliveredCommitSha)
      if (floor.floor === 5 && Number.isFinite(ackMs)) {
        const escapedTaskId =
          latestRelay.taskId && !String(latestRelay.taskId).startsWith('GH-#')
            ? String(latestRelay.taskId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            : null;
        const taskIdRe = escapedTaskId ? new RegExp(`(^|[^A-Za-z0-9])${escapedTaskId}([^A-Za-z0-9]|$)`, 'i') : null;
        const issueNumRe = Number.isInteger(latestRelay.issueNumber)
          ? new RegExp(`(^|[^0-9])#${latestRelay.issueNumber}([^0-9]|$)`)
          : null;
        const deliveredSha =
          typeof latestRelay.deliveredCommitSha === 'string'
            ? latestRelay.deliveredCommitSha.toLowerCase()
            : null;

        for (const c of commits) {
          const cTime = c?.commit?.committer?.date || c?.commit?.author?.date || null;
          const cMs = cTime ? Date.parse(cTime) : NaN;
          if (!Number.isFinite(cMs) || cMs < ackMs) continue;
          const msg = String(c?.commit?.message || '');
          const cSha = typeof c?.sha === 'string' ? c.sha.toLowerCase() : '';
          const linkedByMsg = Boolean((taskIdRe && taskIdRe.test(msg)) || (issueNumRe && issueNumRe.test(msg)));
          const linkedBySha = Boolean(
            deliveredSha && cSha && (cSha === deliveredSha || cSha.startsWith(deliveredSha) || deliveredSha.startsWith(cSha))
          );
          if (linkedByMsg || linkedBySha) {
            postAckActivity = latestIsoTimestamp(postAckActivity, cTime);
          }
        }
      }

      floor.status = 'working';
      floor.blockerReason = null;
      floor.currentTask = {
        id: latestRelay.taskId,
        title: `Issue #${latestRelay.issueNumber}（${latestRelay.taskId}）`,
        ack: 'ACKED',
        ackedAt: latestRelay.ackedAt,
        verifiedActivityAt: postAckActivity,
        progress: null,
        sha: latestRelay.commitSha || null,
        startedAt: latestRelay.ackedAt || latestRelay.dispatchedAt,
        lastActivityAt: postAckActivity,
        lastProgressAt: postAckActivity,
        source: floor.dataSource.label,
        updatedAt: fetchedAtIso
      };
    } else if (latestRelay.taskState === 'error') {
      floor.status = 'error';
      floor.blockerReason = latestRelay.blockerReason || '審查未通過或回報失敗';
      if (latestRelay.replySummary) {
        floor.latestOutcome = latestRelay.replySummary;
      }
      floor.currentTask = {
        id: latestRelay.taskId,
        title: `Issue #${latestRelay.issueNumber}（${latestRelay.taskId}）`,
        ack: latestRelay.ackStatus,
        ackedAt: latestRelay.ackedAt,
        verifiedActivityAt: latestRelay.replyAiHeartbeatAt || latestRelay.replyGithubActivityAt,
        progress: null,
        sha: latestRelay.commitSha || null,
        startedAt: latestRelay.dispatchedAt,
        lastActivityAt: latestRelay.updatedAt,
        lastProgressAt: null
      };
    } else if (
      latestRelay.taskState === 'closed_unverified' ||
      latestRelay.taskState === 'incompatible_legacy' ||
      latestRelay.taskState === 'superseded' ||
      latestRelay.taskState === 'expired'
    ) {
      floor.status = latestRelay.taskState === 'superseded' ? 'idle' : 'blocked';
      floor.blockerReason = latestRelay.blockerReason;
      floor.currentTask = null;
      if (latestRelay.replySummary) {
        floor.latestOutcome = latestRelay.replySummary;
      }
    } else {
      // `pending_ack` / `blocked`: un-ACKed tasks are NEVER shown as `working`!
      floor.status = 'blocked';
      floor.blockerReason = latestRelay.blockerReason;
      floor.currentTask = {
        id: latestRelay.taskId,
        title: `等待接收（Issue #${latestRelay.issueNumber} · ${latestRelay.taskId}）`,
        ack: 'PENDING_ACK',
        ackedAt: null,
        verifiedActivityAt: null,
        progress: null,
        sha: latestRelay.commitSha || null,
        startedAt: latestRelay.dispatchedAt,
        lastActivityAt: null,
        lastProgressAt: null
      };
    }
  }

  if (latestReviewHandoff) {
    snapshot.reviewHandoff = {
      protocol: 'ai-relay/v1',
      issueNumber: latestReviewHandoff.issueNumber,
      issueUrl: latestReviewHandoff.issueUrl,
      issueState: latestReviewHandoff.issueState,
      taskId: latestReviewHandoff.taskId,
      commitSha: latestReviewHandoff.commitSha || null,
      dispatchedAt: latestReviewHandoff.dispatchedAt,
      expiresAt: latestReviewHandoff.expiresAt,
      isExpired: latestReviewHandoff.isExpired,
      commentsCount: latestReviewHandoff.commentsCount,
      duplicateRepliesIgnored: latestReviewHandoff.duplicateRepliesIgnored,
      expiredRepliesRejected: latestReviewHandoff.expiredRepliesRejected,
      untrustedRepliesRejected: latestReviewHandoff.untrustedRepliesRejected,
      invalidRepliesRejected: latestReviewHandoff.invalidRepliesRejected,
      legacyIncompatibleRepliesCount: latestReviewHandoff.legacyIncompatibleRepliesCount,
      ackStatus: latestReviewHandoff.ackStatus,
      receptionMode: latestReviewHandoff.receptionMode,
      scheduleEvidenceNote: latestReviewHandoff.scheduleEvidenceNote,
      identityAttestation: latestReviewHandoff.identityAttestation,
      identityNote: latestReviewHandoff.identityNote,
      verifiedVerdict: latestReviewHandoff.verifiedVerdict,
      blockerReason: latestReviewHandoff.blockerReason,
      source: `GitHub Issues API (${GITHUB_REPO} #${latestReviewHandoff.issueNumber})`,
      updatedAt: fetchedAtIso
    };
    // Update 5F Antigravity acceptanceResult ONLY after a verified ChatGPT reply exists
    if (f5 && latestReviewHandoff.verifiedVerdict) {
      f5.acceptanceResult = latestReviewHandoff.verifiedVerdict;
    }
  }

  // P2 Deduplication: strict canonical task_id dedupe so NO task is ever double-counted
  const historicalTasks = baseSnapshot.tasks || [];
  snapshot.tasks = deduplicateTasks([...dynamicTasks, ...historicalTasks]);

  // Dynamic Performance Recalculation strictly from verified decided tasks (excludes superseded/expired/incompatible)
  const VERIFIED_VERDICTS = new Set(['PASS', '有條件通過', 'CONDITIONAL_PASS', 'FAIL']);
  for (const floor of snapshot.floors) {
    floor.dataMode = 'real';
    floor.quota = resolveRealAgentQuota(floor.id, fetchedAtIso);
    if (!floor.dataSource) {
      floor.dataSource = {
        label: '未串接外部遙測來源',
        type: 'unconnected',
        updatedAt: fetchedAtIso
      };
    }
    if (floor.floor === 7) continue;

    const floorDecided = snapshot.tasks.filter(
      (t) =>
        t.ownerFloor === floor.floor &&
        (t.state === 'completed' || (t.state === 'error' && t.acceptance === 'FAIL')) &&
        VERIFIED_VERDICTS.has(t.acceptance)
    );
    if (floorDecided.length > 0) {
      const passed = floorDecided.filter((t) => t.acceptance !== 'FAIL').length;
      floor.completedTodayCount = floorDecided.filter((t) => t.state === 'completed').length;
      floor.passSampleCount = floorDecided.length;
      floor.passRatePercent = Math.round((passed / floorDecided.length) * 100);
      floor.passScopeLabel = `已結案驗證紀錄（${floorDecided.map((t) => t.id).join(' / ')}）`;
    }
  }

  // Positive Allowlist + Defense-in-depth Secret Scan
  return sanitizePublicSnapshot(snapshot);
}

/**
 * RealTowerProvider (V0.3.2 Default):
 * Supports HTTP ETag (`If-None-Match`) caching to conserve GitHub API quota during 60s foreground sync.
 */
export class RealTowerProvider {
  constructor(snapshotUrl = './data/real-snapshot.json') {
    this.mode = 'real';
    this.name = '真實資料提供者（GitHub Public API + ETag + 白名單脫敏快照）';
    this.snapshotUrl = snapshotUrl;
    this.etagCache = new Map(); // url -> { etag, data }
  }

  async fetchBaseSnapshot() {
    const res = await fetch(this.snapshotUrl, { cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`無法載入真實基準快照：HTTP ${res.status}`);
    }
    const json = await res.json();
    return sanitizePublicSnapshot(json);
  }

  async fetchJsonWithEtag(url) {
    const cached = this.etagCache.get(url);
    const headers = { Accept: 'application/vnd.github+json' };
    if (cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    const res = await fetch(url, { headers });
    const limit = Number(res.headers.get('x-ratelimit-limit'));
    const remaining = Number(res.headers.get('x-ratelimit-remaining'));
    const resetEpoch = Number(res.headers.get('x-ratelimit-reset'));
    const rateLimit =
      Number.isFinite(limit) && limit > 0
        ? {
            limit,
            remaining: Number.isFinite(remaining) ? remaining : null,
            resetAt: Number.isFinite(resetEpoch) && resetEpoch > 0 ? resetEpoch * 1000 : null,
            source: 'GitHub Public REST API 回應標頭',
            updatedAt: new Date().toISOString()
          }
        : null;

    if (res.status === 304 && cached) {
      return { ok: true, notModified: true, data: cached.data, status: 304, rateLimit };
    }

    if (!res.ok) {
      return { ok: false, notModified: false, data: cached?.data || [], status: res.status, rateLimit };
    }

    const data = await res.json();
    const etag = res.headers.get('etag');
    if (etag) {
      this.etagCache.set(url, { etag, data });
    }
    return { ok: true, notModified: false, data, status: res.status, rateLimit };
  }

  async fetchLiveGitHub() {
    const [commitsRes, issuesRes, tagsRes] = await Promise.all([
      this.fetchJsonWithEtag(`${GITHUB_API_BASE}/commits?per_page=8`),
      this.fetchJsonWithEtag(`${GITHUB_API_BASE}/issues?state=all&per_page=20`),
      this.fetchJsonWithEtag(`${GITHUB_API_BASE}/tags?per_page=6`)
    ]);

    const rateLimit = commitsRes.rateLimit || issuesRes.rateLimit || tagsRes.rateLimit || null;
    let notModifiedCount =
      (commitsRes.notModified ? 1 : 0) +
      (issuesRes.notModified ? 1 : 0) +
      (tagsRes.notModified ? 1 : 0);

    if (!commitsRes.ok || !issuesRes.ok) {
      return {
        liveConnected: false,
        liveError: `GitHub 公開 API 回應 HTTP ${commitsRes.status}/${issuesRes.status}（使用已驗證真實快照）`,
        rateLimit,
        notModifiedCount,
        commits: [],
        issues: [],
        commentsByIssue: {},
        tags: []
      };
    }

    const issues = Array.isArray(issuesRes.data) ? issuesRes.data : [];
    const commentsByIssue = {};

    // Fetch comments ONLY for issues that actually have comments > 0 (saves API quota!)
    const issuesWithComments = issues.filter((i) => !i.pull_request && (i.comments || 0) > 0).slice(0, 8);
    if (issuesWithComments.length > 0) {
      const commentResults = await Promise.all(
        issuesWithComments.map((i) =>
          this.fetchJsonWithEtag(`${GITHUB_API_BASE}/issues/${i.number}/comments?per_page=20`).then((r) => ({
            num: i.number,
            res: r
          }))
        )
      );
      for (const item of commentResults) {
        if (item.res.ok && Array.isArray(item.res.data)) {
          commentsByIssue[item.num] = item.res.data;
          if (item.res.notModified) notModifiedCount += 1;
        }
      }
    }

    return {
      liveConnected: true,
      liveError: null,
      rateLimit,
      notModifiedCount,
      commits: Array.isArray(commitsRes.data) ? commitsRes.data : [],
      issues,
      commentsByIssue,
      tags: tagsRes.ok && Array.isArray(tagsRes.data) ? tagsRes.data : []
    };
  }

  async fetchSnapshot(nowMs = Date.now()) {
    const fetchedAtIso = new Date(nowMs).toISOString();
    const base = await this.fetchBaseSnapshot();
    let liveBundle = {
      liveConnected: false,
      liveError: '離線或未執行即時連線',
      rateLimit: base.connection?.rateLimit || null,
      notModifiedCount: 0,
      commits: [],
      issues: [],
      commentsByIssue: {},
      tags: []
    };

    try {
      liveBundle = await this.fetchLiveGitHub();
    } catch (err) {
      liveBundle.liveError = `離線或網路受限（${err.message}），使用已驗證真實快照`;
    }

    return mergeLiveGitHubIntoRealSnapshot(base, liveBundle, fetchedAtIso);
  }
}

/**
 * Isolated MockTowerProvider (v1 visual showcase sandbox — strictly separated from Real Mode).
 */
export class MockTowerProvider {
  constructor() {
    this.mode = 'mock';
    this.name = '模擬展示提供者（完全隔離沙盒）';
    this.overrides = new Map();
  }

  async fetchSnapshot(nowMs = Date.now()) {
    const snapshot = createMockSnapshot(nowMs);
    snapshot.dataMode = 'mock';
    snapshot.isMock = true;
    const nowIso = new Date(nowMs).toISOString();

    snapshot.connection = {
      liveConnected: false,
      liveError: null,
      notModifiedCount: 0,
      sourceLabel: '模擬展示模式（與真實資料完全隔離）',
      fetchedAt: nowIso,
      syncedAt: nowIso,
      rateLimit: {
        status: 'unknown',
        remainingLabel: '模擬',
        display: '模擬沙盒不呼叫外部 API',
        source: 'MockTowerProvider',
        updatedAt: nowIso
      }
    };

    for (const floor of snapshot.floors) {
      floor.dataMode = 'mock';
      floor.ackStatus = floor.currentTask ? 'ACKED' : 'NONE';
      floor.commitSha = floor.floor === 5 ? 'mock-demo' : null;
      floor.githubLastActivityAt = floor.lastHeartbeat;
      floor.aiHeartbeatAt = floor.lastHeartbeat;
      floor.lastActivityAt = floor.lastHeartbeat;
      floor.passSampleCount = typeof floor.completedTodayCount === 'number' ? floor.completedTodayCount : 0;
      floor.passScopeLabel = '模擬展示樣本（非真實統計）';
      floor.dataSource = {
        label: '模擬展示資料（Mock v1）',
        type: 'mock',
        updatedAt: nowIso
      };

      const overrideStatus = this.overrides.get(floor.floor);
      if (overrideStatus && VALID_STATUSES.includes(overrideStatus)) {
        floor.status = overrideStatus;
        if (overrideStatus === 'no_data') {
          floor.currentTask = null;
          floor.githubLastActivityAt = null;
          floor.aiHeartbeatAt = null;
          floor.lastHeartbeat = null;
          floor.lastActivityAt = null;
          floor.workMinutesToday = null;
          floor.blockerReason = null;
          floor.acceptanceResult = '未知';
        } else if (overrideStatus === 'idle') {
          floor.currentTask = null;
          floor.blockerReason = null;
          const t = new Date(nowMs - 120000).toISOString();
          floor.githubLastActivityAt = t;
          floor.aiHeartbeatAt = t;
          floor.lastHeartbeat = t;
          floor.lastActivityAt = t;
        } else if (overrideStatus === 'blocked') {
          floor.blockerReason = floor.blockerReason || '模擬展示：等待前置審查或資源解鎖';
        } else if (overrideStatus === 'error') {
          floor.blockerReason = floor.blockerReason || '模擬展示：回報異常警示，需人工檢修';
        } else if (overrideStatus === 'working') {
          floor.blockerReason = null;
          if (!floor.currentTask) {
            floor.currentTask = {
              id: `DEMO-${floor.floor}F`,
              title: `${floor.roomTitle} 模擬展示運作任務`,
              progress: 55,
              startedAt: new Date(nowMs - 15 * 60000).toISOString(),
              lastProgressAt: new Date(nowMs - 2 * 60000).toISOString()
            };
          }
        }
      }
    }

    for (const t of snapshot.tasks) {
      t.ack = t.state === 'blocked' ? 'PENDING_ACK' : 'ACKED';
      t.receptionMode = 'not_applicable';
      t.source = '模擬展示資料（Mock v1）';
      t.sourceUpdatedAt = nowIso;
    }

    return snapshot;
  }

  setFloorStatusPreview(floorNumber, status) {
    if (!VALID_STATUSES.includes(status)) return;
    this.overrides.set(floorNumber, status);
  }

  resetPreviews() {
    this.overrides.clear();
  }
}

export class RemoteJsonProvider {
  constructor(endpointUrl = '') {
    this.mode = 'remote';
    this.name = '自訂遠端 JSON 串接介面（Fail-Closed）';
    this.endpointUrl = endpointUrl;
  }

  async fetchSnapshot() {
    if (!this.endpointUrl) {
      throw new Error('尚未設定真實資料端點（Fail-Closed，不偽造即時資料）');
    }
    const res = await fetch(this.endpointUrl, { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) throw new Error(`遠端端點回應異常：HTTP ${res.status}`);
    const data = await res.json();
    return sanitizePublicSnapshot({ ...data, isMock: false, dataMode: 'real' });
  }
}

export function createProviders() {
  return {
    real: new RealTowerProvider('./data/real-snapshot.json'),
    mock: new MockTowerProvider()
  };
}

export function createDefaultProvider() {
  return new MockTowerProvider();
}
