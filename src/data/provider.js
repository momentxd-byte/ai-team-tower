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
import {
  DOT_MONITOR_ISSUE_NUMBER,
  evaluateDotMonitorReport,
  computeDotMonitorFreshness
} from './dotMonitor.js';
import {
  computeBackoffUntilMs,
  evaluateManualRefreshGuard,
  MANUAL_REFRESH_COOLDOWN_MS,
  MIN_LIVE_FETCH_GAP_MS
} from './pollingController.js';

export const GITHUB_REPO = 'momentxd-byte/ai-team-tower';
export const GITHUB_API_BASE = `https://api.github.com/repos/${GITHUB_REPO}`;
export const PUBLIC_CACHE_STORAGE_KEY = 'ai-team-tower-v033-public-gh-cache';

function buildDotTaskFromReport(dotReport, issue, fetchedAtIso) {
  const isOk = dotReport.state === 'valid' || dotReport.state === 'stale';
  const state =
    dotReport.state === 'invalid' || dotReport.state === 'missing'
      ? 'blocked'
      : dotReport.verdict === 'FAIL'
        ? 'error'
        : dotReport.reviewStatus === 'NOT RUN'
          ? 'awaiting_review'
          : 'completed';
  const acceptance =
    dotReport.state === 'invalid'
      ? '報告無效（已拒收）'
      : dotReport.state === 'missing'
        ? '缺資料（未取得報告）'
        : dotReport.reviewStatus === 'NOT RUN'
          ? `單次唯讀監控 ${dotReport.verdict}（獨立審查 NOT RUN）`
          : dotReport.verdict;
  const blocker =
    dotReport.state === 'invalid'
      ? `驗證失敗（已拒收）：${(dotReport.validationErrors || []).join('；') || '結構或來源不符'}`
      : dotReport.state === 'missing'
        ? (dotReport.blockers || [])[0] || '缺資料：未找到 Issue #8 合法監控報告'
        : dotReport.blockers && dotReport.blockers.length > 0
          ? dotReport.blockers[0]
          : '持續監控 NOT RUN（僅單次人工查核，待獨立審查）';

  return {
    id: dotReport.taskId || 'TOWER-DOT-001',
    title: issue?.title || '[TOWER-DOT-001] 6F Dot 唯讀監控接入驗證',
    ownerFloor: 6,
    ownerName: 'Dot',
    state,
    ack: isOk ? 'ACKED' : dotReport.state === 'invalid' ? 'UNVERIFIED' : 'NONE',
    receptionMode: dotReport.executionMode || 'unreceived',
    progress: null, // Read-only monitoring report never fabricates task completion %
    sha: null,
    deliverable: dotReport.commentUrl || issue?.html_url || `https://github.com/${GITHUB_REPO}/issues/${DOT_MONITOR_ISSUE_NUMBER}`,
    blocker,
    acceptance,
    supersededBy: null,
    compatibilityNote: null,
    scheduleEvidenceNote: `${dotReport.executionLabel} · 持續監控：NOT RUN`,
    identityNote: dotReport.identityNote,
    ackedAt: dotReport.githubWrittenAt || null,
    deliveryCount: isOk ? 1 : 0,
    latestDeliveredAt: dotReport.githubWrittenAt || null,
    deliveryHistory: [],
    updatedAt: dotReport.githubWrittenAt || issue?.updated_at || issue?.created_at || fetchedAtIso,
    source: `GitHub Issue #${dotReport.issueNumber}${dotReport.commentId ? ` Comment ${dotReport.commentId}` : ''} (tower-monitor/v1)`,
    sourceUpdatedAt: fetchedAtIso
  };
}

function applyDotReportToFloor(f6, dotReport, liveConnected, fetchedAtIso) {
  if (!f6 || !dotReport) return;

  f6.dotMonitor = dotReport;
  f6.identityNote = dotReport.identityNote || null;
  // V0.3.3 STRICT: observed_at and GitHub write time are NEVER treated as live AI heartbeat!
  f6.aiHeartbeatAt = null;
  f6.lastHeartbeat = null;
  f6.passSampleCount = 0;
  f6.passRatePercent = null;
  f6.passScopeLabel = '僅單次唯讀監控報告（獨立審查 NOT RUN，不計入任務通過率）';

  if (dotReport.state === 'valid' || dotReport.state === 'stale') {
    const isFail = dotReport.verdict === 'FAIL';
    f6.status = isFail ? 'error' : 'idle';
    f6.ackStatus = 'ACKED';
    f6.receptionMode = dotReport.executionMode || 'manual_github';
    f6.reviewPending = dotReport.reviewStatus === 'NOT RUN';
    f6.githubLastActivityAt = dotReport.githubWrittenAt || null;
    f6.lastActivityAt = dotReport.githubWrittenAt || null;
    f6.currentTask = null;
    f6.commitSha = null;
    f6.acceptanceResult =
      dotReport.reviewStatus === 'NOT RUN'
        ? `唯讀查核 ${dotReport.verdict}（審查 NOT RUN）`
        : dotReport.verdict || '未知';
    const prefix = dotReport.state === 'stale' ? '已過期單次查核' : '人工單次查核';
    f6.latestOutcome = `${prefix}：${dotReport.verdict}（PASS ${dotReport.counts.pass} / FAIL ${dotReport.counts.fail} / NOT RUN ${dotReport.counts.notRun}；持續監控 NOT RUN）`;
    f6.blockerReason =
      dotReport.blockers && dotReport.blockers.length > 0 ? dotReport.blockers[0] : null;
    f6.dataSource = {
      label: `GitHub Issue #${dotReport.issueNumber} Comment ${dotReport.commentId} (tower-monitor/v1)`,
      type: liveConnected ? 'live_github_api' : 'synced_snapshot',
      updatedAt: fetchedAtIso
    };
  } else {
    f6.status = 'no_data';
    f6.ackStatus = dotReport.state === 'invalid' ? 'UNVERIFIED' : 'NONE';
    f6.receptionMode = 'unreceived';
    f6.reviewPending = false;
    f6.githubLastActivityAt = null;
    f6.lastActivityAt = null;
    f6.currentTask = null;
    f6.commitSha = null;
    f6.acceptanceResult = dotReport.state === 'invalid' ? '無效報告（已拒收）' : '缺資料';
    f6.latestOutcome =
      dotReport.state === 'invalid'
        ? `Issue #${dotReport.issueNumber} 監控報告驗證失敗（已拒收，不採信）`
        : `缺資料：尚未取得 Issue #${dotReport.issueNumber} 合法 Dot 監控報告`;
    f6.blockerReason =
      (dotReport.validationErrors && dotReport.validationErrors[0]) ||
      (dotReport.blockers && dotReport.blockers[0]) ||
      null;
    f6.dataSource = {
      label: `GitHub Issue #${dotReport.issueNumber}（${dotReport.state === 'invalid' ? '驗證失敗' : '缺資料'}）`,
      type: 'unconnected',
      updatedAt: fetchedAtIso
    };
  }
}

/**
 * Hydrate a real telemetry snapshot with live public GitHub data (commits, issues, issue comments, tags).
 * V0.3.3 Guarantees:
 * - Positive public field allowlist (`sanitizePublicSnapshot`) with exact URL path boundaries.
 * - Strict 6F Dot `tower-monitor/v1` verification (Issue #8 Comment 8209866393); never treats check/write time as live heartbeat.
 * - Multi-round author delivery history preservation (Issue #6); displays latest valid SHA & time; awaiting_review != working/PASS.
 * - Strict separation of `githubLastActivityAt` vs `aiHeartbeatAt`.
 * - Per-task commit SHA comes strictly from that issue/reply's own payload (never unrelated latest commits).
 * - Un-ACKed tasks show `pending_ack` ("等待接收"), NEVER `working`/`in_progress`.
 * - Stall timer anchors strictly to credible post-ACK activity for THIS task (never prior tasks, never awaiting_review).
 * - Zero duplicate task counting (`deduplicateTasks`) and zero mock data mixing.
 */
export function mergeLiveGitHubIntoRealSnapshot(baseSnapshot, liveBundle, fetchedAtIso, options = {}) {
  const snapshot = structuredClone(baseSnapshot);
  snapshot.schemaVersion = 'tower-telemetry/v3.3';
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
    notModifiedCount = 0,
    cacheFallback = false,
    backoffUntil = null,
    dedupedRequestsCount = 0,
    throttleNote = null,
    manualRefreshBlockedReason = null
  } = liveBundle;

  snapshot.connection = {
    liveConnected,
    liveError,
    notModifiedCount,
    cacheFallback,
    backoffUntil,
    dedupedRequestsCount,
    throttleNote,
    manualRefreshBlockedReason,
    sourceLabel: liveConnected
      ? `GitHub 公開 API 即時連線（${GITHUB_REPO}）`
      : cacheFallback
        ? `公開快取降級資料（${GITHUB_REPO} · 非即時連線）`
        : `已驗證靜態真實快照（${baseSnapshot.syncedAt ? '離線／降級回退' : '基準快照'}）`,
    fetchedAt: fetchedAtIso,
    syncedAt: baseSnapshot.syncedAt || fetchedAtIso,
    rateLimit: formatGitHubRateQuota(rateLimit)
  };

  // Preserve V0.3.2 baseline + V0.3.1, V0.3, V0.2 & V0.1 release tags
  const preservedList = [];
  for (const tagName of ['v0.3.2', 'v0.3.1', 'v0.3.0', 'v0.2.0', 'v0.1.0']) {
    const liveTag = tags.find((t) => t.name === tagName);
    const baseTag = (baseSnapshot.preservedReleases || []).find((r) => r.tag === tagName);
    if (liveTag || baseTag) {
      const branchName =
        tagName === 'v0.3.2'
          ? 'release/v0.3.2'
          : tagName === 'v0.3.1'
            ? 'release/v0.3.1'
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
    // V0.3.2+: GitHub commit date is GitHub activity, NOT an AI runtime heartbeat
    f5.aiHeartbeatAt = f5.aiHeartbeatAt || null;
    f5.lastHeartbeat = f5.aiHeartbeatAt;
    f5.latestOutcome = `${commitMsg}（${latestCommit.sha.slice(0, 7)}）`;
    f5.dataSource = {
      label: `GitHub Commits API (${GITHUB_REPO})`,
      type: liveConnected ? 'live_github_api' : 'synced_snapshot',
      updatedAt: fetchedAtIso
    };
  }

  // Evaluate all real GitHub Issues + Comments via hardened V0.3.3 lifecycle & Dot monitor engines
  const fetchedMs = Date.parse(fetchedAtIso) || Date.now();
  const realIssues = issues
    .filter((item) => !item.pull_request)
    .sort((a, b) => (b.number || 0) - (a.number || 0));

  // Separate authorized Dot monitor Issue #8 from relay/delivery issues so 6F Dot never collides with 5F
  const dotIssue = realIssues.find((i) => i.number === DOT_MONITOR_ISSUE_NUMBER) || null;
  const relayCandidateIssues = realIssues.filter((i) => i.number !== DOT_MONITOR_ISSUE_NUMBER);

  const rawEvaluations = relayCandidateIssues.map((iss) =>
    evaluateRelayIssue(iss, commentsByIssue[iss.number] || [], fetchedMs, options)
  );
  // Apply verifiable superseding relations across issues without modifying history or inventing PASS
  const evaluatedIssues = applySupersedingRelations(rawEvaluations);

  const dynamicTasks = [];
  const latestIssueByFloor = new Map();
  let latestReviewHandoff = null;
  const verifiedReplyGithubTimesByFloor = new Map();
  const verifiedReplyAiTimesByFloor = new Map();

  // Hydrate 6F Dot strictly from Issue #8 Comment 8209866393 (tower-monitor/v1) or refresh cached snapshot freshness
  const f6 = snapshot.floors.find((f) => f.floor === 6);
  if (dotIssue) {
    const dotReport = evaluateDotMonitorReport(
      dotIssue,
      commentsByIssue[dotIssue.number] || [],
      fetchedMs,
      { ...options, liveConnected }
    );
    applyDotReportToFloor(f6, dotReport, liveConnected, fetchedAtIso);
    dynamicTasks.push(buildDotTaskFromReport(dotReport, dotIssue, fetchedAtIso));
  } else if (f6 && f6.dotMonitor && !options.strictDotMissing) {
    // Recompute honest freshness & offline-snapshot tag on preserved base snapshot Dot monitor report
    const prevDot = structuredClone(f6.dotMonitor);
    if (prevDot.state === 'valid' || prevDot.state === 'stale') {
      const freshness = computeDotMonitorFreshness(prevDot.observedAt, fetchedMs, {
        ...options,
        liveConnected: false
      });
      prevDot.freshnessState = freshness.freshnessState;
      prevDot.freshnessLabel = freshness.freshnessLabel;
      prevDot.isOfflineSnapshot = true;
      prevDot.state = freshness.isStale ? 'stale' : 'valid';
      prevDot.continuousMonitoringStatus = 'NOT RUN';
    } else {
      prevDot.isOfflineSnapshot = true;
    }
    applyDotReportToFloor(f6, prevDot, false, fetchedAtIso);
  } else if (f6 && options.strictDotMissing) {
    const missingReport = evaluateDotMonitorReport(null, [], fetchedMs, { ...options, liveConnected });
    applyDotReportToFloor(f6, missingReport, liveConnected, fetchedAtIso);
  }

  for (const evalInfo of evaluatedIssues) {
    const iss = relayCandidateIssues.find((i) => i.number === evalInfo.issueNumber);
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
      // V0.3.2+ STRICT: ONLY use SHA explicitly declared by THIS issue/reply (NEVER unrelated latestCommit!)
      sha: evalInfo.commitSha || null,
      deliverable: evalInfo.issueUrl,
      blocker: evalInfo.blockerReason,
      acceptance: evalInfo.acceptance,
      supersededBy: evalInfo.supersededBy || null,
      compatibilityNote: evalInfo.compatibilityNote || null,
      scheduleEvidenceNote: evalInfo.scheduleEvidenceNote || null,
      identityNote: evalInfo.identityNote || null,
      ackedAt: evalInfo.ackedAt || null,
      deliveryCount: evalInfo.deliveryCount || 0,
      latestDeliveredAt: evalInfo.latestDeliveredAt || null,
      deliveryHistory: Array.isArray(evalInfo.deliveryHistory) ? evalInfo.deliveryHistory : [],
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

  // Hydrate all AI floors (6F–1F, skipping 6F when already hydrated by Dot monitor engine)
  for (const floor of snapshot.floors) {
    if (floor.floor === 7) continue;
    if (floor.floor === 6 && floor.dotMonitor) continue;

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

    // Do not falsely claim 4F/2F/1F integration from non-relay isolated test issues without ai-relay/v1 activity
    if (
      (floor.floor === 4 || floor.floor === 2 || floor.floor === 1) &&
      !latestRelay.isRelay &&
      latestRelay.ackStatus === 'PENDING_ACK'
    ) {
      continue;
    }

    floor.ackStatus = latestRelay.ackStatus;
    floor.receptionMode = latestRelay.receptionMode;
    floor.identityNote = latestRelay.identityNote || null;
    floor.acceptanceResult = latestRelay.acceptance;
    floor.reviewPending = false;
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
    } else if (latestRelay.taskState === 'awaiting_review') {
      // V0.3.3 STRICT: Delivered candidate awaiting independent review is NEVER shown as `working` or `completed`!
      floor.status = 'blocked';
      floor.reviewPending = true;
      floor.blockerReason = latestRelay.blockerReason;
      if (latestRelay.replySummary) {
        floor.latestOutcome = latestRelay.replySummary;
      }
      floor.currentTask = {
        id: latestRelay.taskId,
        title: `待獨立審查（Issue #${latestRelay.issueNumber} · ${latestRelay.taskId}）`,
        state: 'awaiting_review',
        ack: 'ACKED',
        ackedAt: latestRelay.ackedAt,
        verifiedActivityAt: latestRelay.latestDeliveredAt || latestRelay.replyGithubActivityAt,
        progress: null,
        sha: latestRelay.commitSha || null,
        deliveryCount: latestRelay.deliveryCount || 0,
        latestDeliveredAt: latestRelay.latestDeliveredAt || null,
        deliveryHistory: Array.isArray(latestRelay.deliveryHistory) ? latestRelay.deliveryHistory : [],
        startedAt: latestRelay.ackedAt || latestRelay.dispatchedAt,
        lastActivityAt: latestRelay.latestDeliveredAt || latestRelay.updatedAt,
        lastProgressAt: latestRelay.latestDeliveredAt || latestRelay.updatedAt,
        source: floor.dataSource.label,
        updatedAt: fetchedAtIso
      };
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
        state: 'in_progress',
        ack: 'ACKED',
        ackedAt: latestRelay.ackedAt,
        verifiedActivityAt: postAckActivity,
        progress: null,
        sha: latestRelay.commitSha || null,
        deliveryCount: latestRelay.deliveryCount || 0,
        latestDeliveredAt: latestRelay.latestDeliveredAt || null,
        deliveryHistory: Array.isArray(latestRelay.deliveryHistory) ? latestRelay.deliveryHistory : [],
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
        state: 'error',
        ack: latestRelay.ackStatus,
        ackedAt: latestRelay.ackedAt,
        verifiedActivityAt: latestRelay.replyAiHeartbeatAt || latestRelay.replyGithubActivityAt,
        progress: null,
        sha: latestRelay.commitSha || null,
        deliveryCount: latestRelay.deliveryCount || 0,
        latestDeliveredAt: latestRelay.latestDeliveredAt || null,
        deliveryHistory: Array.isArray(latestRelay.deliveryHistory) ? latestRelay.deliveryHistory : [],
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
        state: 'pending_ack',
        ack: 'PENDING_ACK',
        ackedAt: null,
        verifiedActivityAt: null,
        progress: null,
        sha: latestRelay.commitSha || null,
        deliveryCount: 0,
        latestDeliveredAt: null,
        deliveryHistory: [],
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

  // Dynamic Performance Recalculation strictly from verified decided tasks (excludes awaiting_review/superseded/expired/incompatible)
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
    if (floor.floor === 7 || (floor.floor === 6 && floor.dotMonitor)) continue;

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
 * RealTowerProvider (V0.3.3 Hardened Public GitHub Client):
 * - Conditional requests (`If-None-Match` + `If-Modified-Since`) with 304 Not Modified quota conservation.
 * - Single-flight in-flight request deduplication (both per-URL and per-snapshot).
 * - Public sanitized response cache (memory + optional localStorage, zero tokens/secrets).
 * - Issue metadata change detection so unchanged issue comments are NOT re-fetched every cycle.
 * - 403/429 backoff honoring `Retry-After` and `X-RateLimit-Reset` + exponential backoff.
 * - Non-bypassable manual refresh guard (manual clicks obey backoff, low-quota guard, and cooldowns).
 */
export class RealTowerProvider {
  constructor(snapshotUrl = './data/real-snapshot.json', options = {}) {
    this.mode = 'real';
    this.name = '真實資料提供者（GitHub Public API + 條件請求 + 快取節流 + 白名單）';
    this.snapshotUrl = snapshotUrl;
    this.fetchImpl = options.fetchImpl || ((url, init) => fetch(url, init));
    this.storage = options.storage !== undefined ? options.storage : this._resolveStorage();
    this.minManualCooldownMs = options.minManualCooldownMs ?? MANUAL_REFRESH_COOLDOWN_MS;
    this.minLiveGapMs = options.minLiveGapMs ?? MIN_LIVE_FETCH_GAP_MS;

    this.etagCache = new Map(); // url -> { etag, lastModified, data, updatedAtMs }
    this.issueCommentsMeta = new Map(); // issueNumber -> { updatedAt, commentsCount }
    this.inFlightRequests = new Map(); // url -> Promise
    this.inFlightSnapshot = null;

    this.lastRateLimit = null;
    this.lastLiveBundle = null;
    this.lastLiveFetchMs = 0;
    this.lastManualRefreshMs = 0;
    this.backoffUntilMs = 0;
    this.consecutiveBackoffs = 0;
    this.dedupedRequestsCount = 0;

    this._restorePublicCache();
  }

  _resolveStorage() {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
        return globalThis.localStorage;
      }
    } catch {
      // ignore restricted storage
    }
    return null;
  }

  _restorePublicCache() {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(PUBLIC_CACHE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      if (typeof parsed.backoffUntilMs === 'number' && Number.isFinite(parsed.backoffUntilMs)) {
        this.backoffUntilMs = parsed.backoffUntilMs;
      }
      if (typeof parsed.lastLiveFetchMs === 'number' && Number.isFinite(parsed.lastLiveFetchMs)) {
        this.lastLiveFetchMs = parsed.lastLiveFetchMs;
      }
      if (parsed.lastRateLimit && typeof parsed.lastRateLimit === 'object') {
        this.lastRateLimit = parsed.lastRateLimit;
      }
      if (parsed.lastLiveBundle && typeof parsed.lastLiveBundle === 'object') {
        this.lastLiveBundle = parsed.lastLiveBundle;
      }
      if (parsed.etags && typeof parsed.etags === 'object') {
        for (const [url, entry] of Object.entries(parsed.etags)) {
          if (entry && typeof entry === 'object' && entry.data !== undefined) {
            this.etagCache.set(url, entry);
          }
        }
      }
    } catch {
      // ignore corrupted storage
    }
  }

  _persistPublicCache() {
    if (!this.storage) return;
    try {
      const etagsObj = {};
      for (const [url, entry] of this.etagCache.entries()) {
        etagsObj[url] = {
          etag: entry.etag || null,
          lastModified: entry.lastModified || null,
          updatedAtMs: entry.updatedAtMs || 0,
          data: entry.data
        };
      }
      const payload = {
        version: 'v0.3.3',
        backoffUntilMs: this.backoffUntilMs,
        lastLiveFetchMs: this.lastLiveFetchMs,
        lastRateLimit: this.lastRateLimit,
        lastLiveBundle: this.lastLiveBundle,
        etags: etagsObj
      };
      this.storage.setItem(PUBLIC_CACHE_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }

  getBackoffUntilMs() {
    return this.backoffUntilMs;
  }

  async fetchBaseSnapshot() {
    const res = await this.fetchImpl(this.snapshotUrl, { cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`無法載入真實基準快照：HTTP ${res.status}`);
    }
    const json = await res.json();
    return sanitizePublicSnapshot(json);
  }

  async fetchJsonWithEtag(url, nowMs = Date.now()) {
    // Single-flight deduplication per URL
    if (this.inFlightRequests.has(url)) {
      this.dedupedRequestsCount += 1;
      return this.inFlightRequests.get(url);
    }

    const reqPromise = (async () => {
      const cached = this.etagCache.get(url);
      // Public API only: NEVER attach Authorization or secret token headers
      const headers = { Accept: 'application/vnd.github+json' };
      if (cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }
      if (cached?.lastModified) {
        headers['If-Modified-Since'] = cached.lastModified;
      }

      const res = await this.fetchImpl(url, { headers });
      const rawLimit = res.headers.get('x-ratelimit-limit');
      const rawRemaining = res.headers.get('x-ratelimit-remaining');
      const rawReset = res.headers.get('x-ratelimit-reset');
      const retryAfter = res.headers.get('retry-after');

      const limit = rawLimit !== null ? Number(rawLimit) : NaN;
      const remaining = rawRemaining !== null ? Number(rawRemaining) : NaN;
      const resetEpoch = rawReset !== null ? Number(rawReset) : NaN;
      const rateLimit =
        Number.isFinite(limit) && limit > 0
          ? {
              limit,
              remaining: Number.isFinite(remaining) ? remaining : null,
              resetAt: Number.isFinite(resetEpoch) && resetEpoch > 0 ? resetEpoch * 1000 : null,
              source: 'GitHub Public REST API 回應標頭',
              updatedAt: new Date(nowMs).toISOString()
            }
          : null;

      if (rateLimit) {
        this.lastRateLimit = rateLimit;
      }

      if (res.status === 304 && cached) {
        cached.updatedAtMs = nowMs;
        return { ok: true, notModified: true, data: cached.data, status: 304, rateLimit, retryAfter: null };
      }

      if (res.status === 403 || res.status === 429) {
        this.consecutiveBackoffs += 1;
        this.backoffUntilMs = computeBackoffUntilMs({
          status: res.status,
          retryAfterHeader: retryAfter,
          rateLimit: rateLimit || this.lastRateLimit,
          consecutiveErrors: this.consecutiveBackoffs,
          nowMs
        });
        this._persistPublicCache();
        return {
          ok: false,
          notModified: false,
          rateLimited: true,
          data: cached?.data ?? null,
          status: res.status,
          rateLimit: rateLimit || this.lastRateLimit,
          retryAfter
        };
      }

      if (!res.ok) {
        return {
          ok: false,
          notModified: false,
          rateLimited: false,
          data: cached?.data ?? null,
          status: res.status,
          rateLimit: rateLimit || this.lastRateLimit,
          retryAfter: null
        };
      }

      const data = await res.json();
      const etag = res.headers.get('etag');
      const lastModified = res.headers.get('last-modified');
      this.etagCache.set(url, {
        etag: etag || cached?.etag || null,
        lastModified: lastModified || cached?.lastModified || null,
        updatedAtMs: nowMs,
        data
      });
      return { ok: true, notModified: false, data, status: res.status, rateLimit, retryAfter: null };
    })();

    this.inFlightRequests.set(url, reqPromise);
    try {
      return await reqPromise;
    } finally {
      this.inFlightRequests.delete(url);
    }
  }

  _buildCachedDegradedBundle(reasonText, { manualBlockedReason = null } = {}) {
    const cached = this.lastLiveBundle;
    const backoffIso =
      this.backoffUntilMs && this.backoffUntilMs > 0 ? new Date(this.backoffUntilMs).toISOString() : null;
    if (cached) {
      return {
        liveConnected: false,
        liveError: reasonText,
        cacheFallback: true,
        backoffUntil: backoffIso,
        dedupedRequestsCount: this.dedupedRequestsCount,
        throttleNote: reasonText,
        manualRefreshBlockedReason: manualBlockedReason,
        rateLimit: this.lastRateLimit || cached.rateLimit || null,
        notModifiedCount: cached.notModifiedCount || 0,
        commits: cached.commits || [],
        issues: cached.issues || [],
        commentsByIssue: cached.commentsByIssue || {},
        tags: cached.tags || []
      };
    }
    return {
      liveConnected: false,
      liveError: reasonText,
      cacheFallback: false,
      backoffUntil: backoffIso,
      dedupedRequestsCount: this.dedupedRequestsCount,
      throttleNote: reasonText,
      manualRefreshBlockedReason: manualBlockedReason,
      rateLimit: this.lastRateLimit || null,
      notModifiedCount: 0,
      commits: [],
      issues: [],
      commentsByIssue: {},
      tags: []
    };
  }

  async fetchLiveGitHub(nowMs = Date.now(), { manual = false } = {}) {
    // 1. Strictly enforce 403/429 backoff (manual refresh CANNOT bypass!)
    if (this.backoffUntilMs > nowMs) {
      const waitMin = Math.max(1, Math.ceil((this.backoffUntilMs - nowMs) / 60_000));
      const msg = `GitHub API 403/429 退避保護中（約 ${waitMin} 分後恢復，${manual ? '手動重整不可繞過限制，' : ''}使用快取降級資料）`;
      return this._buildCachedDegradedBundle(msg, { manualBlockedReason: manual ? msg : null });
    }

    // 2. Strictly enforce low-quota pause (`remaining <= 2` before reset — manual refresh CANNOT bypass!)
    const rem = typeof this.lastRateLimit?.remaining === 'number' ? this.lastRateLimit.remaining : null;
    const resetAt = typeof this.lastRateLimit?.resetAt === 'number' ? this.lastRateLimit.resetAt : null;
    if (rem !== null && rem <= 2 && (!resetAt || resetAt > nowMs)) {
      const waitMin = resetAt && resetAt > nowMs ? Math.max(1, Math.ceil((resetAt - nowMs) / 60_000)) : 10;
      const msg = `GitHub API 額度保護暫停（剩餘 ${rem}，約 ${waitMin} 分後重置；${manual ? '手動重整不可繞過限制，' : ''}使用快取降級資料）`;
      return this._buildCachedDegradedBundle(msg, { manualBlockedReason: manual ? msg : null });
    }

    // 3. Enforce manual refresh cooldown / fresh cache window (manual refresh CANNOT bypass!)
    if (manual) {
      const guard = evaluateManualRefreshGuard({
        nowMs,
        lastLiveFetchMs: this.lastLiveFetchMs,
        lastManualRefreshMs: this.lastManualRefreshMs,
        backoffUntilMs: this.backoffUntilMs,
        rateLimit: this.lastRateLimit,
        minManualCooldownMs: this.minManualCooldownMs,
        minLiveGapMs: this.minLiveGapMs
      });
      if (!guard.allowed) {
        return this._buildCachedDegradedBundle(guard.message, { manualBlockedReason: guard.message });
      }
      this.lastManualRefreshMs = nowMs;
    }

    const [commitsRes, issuesRes, tagsRes] = await Promise.all([
      this.fetchJsonWithEtag(`${GITHUB_API_BASE}/commits?per_page=8`, nowMs),
      this.fetchJsonWithEtag(`${GITHUB_API_BASE}/issues?state=all&per_page=20`, nowMs),
      this.fetchJsonWithEtag(`${GITHUB_API_BASE}/tags?per_page=6`, nowMs)
    ]);

    const rateLimit = commitsRes.rateLimit || issuesRes.rateLimit || tagsRes.rateLimit || this.lastRateLimit || null;
    let notModifiedCount =
      (commitsRes.notModified ? 1 : 0) +
      (issuesRes.notModified ? 1 : 0) +
      (tagsRes.notModified ? 1 : 0);

    if (commitsRes.rateLimited || issuesRes.rateLimited || tagsRes.rateLimited) {
      const statusCode = commitsRes.rateLimited ? commitsRes.status : issuesRes.rateLimited ? issuesRes.status : tagsRes.status;
      const waitMin = Math.max(1, Math.ceil(Math.max(0, this.backoffUntilMs - nowMs) / 60_000));
      const msg = `GitHub API 回應 HTTP ${statusCode}（已啟動退避約 ${waitMin} 分，降級顯示快取／已驗證快照）`;
      return this._buildCachedDegradedBundle(msg, { manualBlockedReason: manual ? msg : null });
    }

    if (!commitsRes.ok || !issuesRes.ok) {
      const msg = `GitHub 公開 API 回應 HTTP ${commitsRes.status}/${issuesRes.status}（降級使用快取／已驗證真實快照）`;
      return this._buildCachedDegradedBundle(msg);
    }

    // Live fetch succeeded -> reset consecutive backoff counters
    this.consecutiveBackoffs = 0;
    this.backoffUntilMs = 0;
    this.lastLiveFetchMs = nowMs;

    const issues = Array.isArray(issuesRes.data) ? issuesRes.data : [];
    const commentsByIssue = { ...(this.lastLiveBundle?.commentsByIssue || {}) };

    // Fetch comments ONLY for issues with comments > 0 whose updated_at or comment count changed (or never cached)
    const issuesWithComments = issues.filter((i) => !i.pull_request && (i.comments || 0) > 0).slice(0, 12);
    const toFetchComments = issuesWithComments.filter((i) => {
      const prevMeta = this.issueCommentsMeta.get(i.number);
      const hasCached = Array.isArray(commentsByIssue[i.number]);
      if (!prevMeta || !hasCached) return true;
      return prevMeta.commentsCount !== i.comments || prevMeta.updatedAt !== i.updated_at;
    });

    if (toFetchComments.length > 0) {
      const commentResults = await Promise.all(
        toFetchComments.map((i) =>
          this.fetchJsonWithEtag(`${GITHUB_API_BASE}/issues/${i.number}/comments?per_page=20`, nowMs).then((r) => ({
            issue: i,
            res: r
          }))
        )
      );
      for (const item of commentResults) {
        if (item.res.rateLimited) {
          const waitMin = Math.max(1, Math.ceil(Math.max(0, this.backoffUntilMs - nowMs) / 60_000));
          const msg = `取得留言時遇到 HTTP ${item.res.status}（已啟動退避約 ${waitMin} 分，保留已快取資料）`;
          return this._buildCachedDegradedBundle(msg);
        }
        if (item.res.ok && Array.isArray(item.res.data)) {
          commentsByIssue[item.issue.number] = item.res.data;
          this.issueCommentsMeta.set(item.issue.number, {
            commentsCount: item.issue.comments,
            updatedAt: item.issue.updated_at
          });
          if (item.res.notModified) notModifiedCount += 1;
        }
      }
    }

    const liveResult = {
      liveConnected: true,
      liveError: null,
      cacheFallback: false,
      backoffUntil: null,
      dedupedRequestsCount: this.dedupedRequestsCount,
      throttleNote:
        toFetchComments.length < issuesWithComments.length
          ? `未異動 Issue 留言已走本地快取（省下 ${issuesWithComments.length - toFetchComments.length} 次請求）`
          : null,
      manualRefreshBlockedReason: null,
      rateLimit: this.lastRateLimit || rateLimit,
      notModifiedCount,
      commits: Array.isArray(commitsRes.data) ? commitsRes.data : [],
      issues,
      commentsByIssue,
      tags: tagsRes.ok && Array.isArray(tagsRes.data) ? tagsRes.data : []
    };

    this.lastLiveBundle = {
      rateLimit: liveResult.rateLimit,
      notModifiedCount,
      commits: liveResult.commits,
      issues: liveResult.issues,
      commentsByIssue: liveResult.commentsByIssue,
      tags: liveResult.tags
    };
    this._persistPublicCache();

    return liveResult;
  }

  async fetchSnapshot(nowMs = Date.now(), options = {}) {
    if (this.inFlightSnapshot) {
      this.dedupedRequestsCount += 1;
      return this.inFlightSnapshot;
    }

    const snapshotPromise = (async () => {
      const fetchedAtIso = new Date(nowMs).toISOString();
      const base = await this.fetchBaseSnapshot();
      let liveBundle = {
        liveConnected: false,
        liveError: '離線或未執行即時連線',
        cacheFallback: false,
        backoffUntil: this.backoffUntilMs > nowMs ? new Date(this.backoffUntilMs).toISOString() : null,
        dedupedRequestsCount: this.dedupedRequestsCount,
        throttleNote: null,
        manualRefreshBlockedReason: null,
        rateLimit: this.lastRateLimit || base.connection?.rateLimit || null,
        notModifiedCount: 0,
        commits: [],
        issues: [],
        commentsByIssue: {},
        tags: []
      };

      try {
        liveBundle = await this.fetchLiveGitHub(nowMs, { manual: Boolean(options.manual) });
      } catch (err) {
        const msg = `離線或網路受限（${err.message}），降級顯示快取／已驗證真實快照`;
        liveBundle = this._buildCachedDegradedBundle(msg);
      }

      return mergeLiveGitHubIntoRealSnapshot(base, liveBundle, fetchedAtIso, options);
    })();

    this.inFlightSnapshot = snapshotPromise;
    try {
      return await snapshotPromise;
    } finally {
      this.inFlightSnapshot = null;
    }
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
      cacheFallback: false,
      backoffUntil: null,
      dedupedRequestsCount: 0,
      throttleNote: null,
      manualRefreshBlockedReason: null,
      sourceLabel: '模擬展示模式（與真實資料完全隔離）',
      fetchedAt: nowIso,
      syncedAt: nowIso,
      rateLimit: {
        status: 'unknown',
        remainingLabel: '模擬',
        limit: null,
        remaining: null,
        resetAt: null,
        display: '模擬沙盒不呼叫外部 API',
        source: 'MockTowerProvider',
        updatedAt: nowIso
      }
    };

    for (const floor of snapshot.floors) {
      floor.dataMode = 'mock';
      floor.ackStatus = floor.currentTask ? 'ACKED' : 'NONE';
      floor.reviewPending = false;
      floor.dotMonitor = null;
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
