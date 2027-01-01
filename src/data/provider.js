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
  DOT_LIVE_MONITOR_ISSUE_NUMBER,
  evaluateDotMonitorReport,
  selectDotMonitorReport,
  computeDotMonitorFreshness
} from './dotMonitor.js';
import {
  computeBackoffUntilMs,
  evaluateManualRefreshGuard,
  MANUAL_REFRESH_COOLDOWN_MS,
  MIN_LIVE_FETCH_GAP_MS
} from './pollingController.js';
import {
  AUXILIARY_OFFICE_SEATS,
  buildWorkbenchSummary,
  resolveWorkbenchTaskStage
} from './relayWorkbench.js';
import {
  DEFAULT_CENTRAL_STATUS_CANDIDATE_PATH,
  DEFAULT_CENTRAL_RAW_CANDIDATE_URL,
  fetchCentralStatusSnapshot
} from './centralStatus.js';

export const GITHUB_REPO = 'momentxd-byte/ai-team-tower';
export const GITHUB_API_BASE = `https://api.github.com/repos/${GITHUB_REPO}`;
export const PUBLIC_CACHE_STORAGE_KEY = 'ai-team-tower-v033-public-gh-cache';

export function buildDotTaskFromReport(dotReport, issue, fetchedAtIso) {
  const isOk = dotReport.state === 'valid' || dotReport.state === 'stale';
  const businessVerdict = isOk && dotReport.verdict ? dotReport.verdict : null;
  const independentReviewStatus = isOk && dotReport.reviewStatus ? dotReport.reviewStatus : 'NOT RUN';
  const isFail = isOk && (businessVerdict === 'FAIL' || independentReviewStatus === 'FAIL');
  const isConditional = isOk && !isFail && independentReviewStatus === 'CONDITIONAL_PASS';
  const isFormalPass = isOk && businessVerdict === 'PASS' && independentReviewStatus === 'PASS';

  let state = 'awaiting_review';
  if (!isOk) {
    state = 'blocked';
  } else if (isFail) {
    state = 'error';
  } else if (isFormalPass) {
    state = 'completed';
  } else {
    // Covers reviewStatus === 'NOT RUN', reviewStatus === 'CONDITIONAL_PASS', or verdict === 'NOT RUN'
    state = 'awaiting_review';
  }

  let acceptance = '未知';
  if (dotReport.state === 'invalid') {
    acceptance = '報告無效（已拒收）';
  } else if (dotReport.state === 'missing') {
    acceptance = '缺資料（未取得報告）';
  } else if (isFail) {
    acceptance = `業務 ${businessVerdict || '未知'}｜獨立審查 ${independentReviewStatus}（阻止放行）`;
  } else if (isConditional) {
    acceptance = `業務 ${businessVerdict || '未知'}｜獨立審查 CONDITIONAL_PASS（有條件通過，非正式 PASS）`;
  } else if (isFormalPass) {
    acceptance = 'PASS';
  } else if (businessVerdict === 'PASS' && independentReviewStatus === 'NOT RUN') {
    acceptance = '單次唯讀監控 PASS（獨立審查 NOT RUN）';
  } else {
    acceptance = `業務 ${businessVerdict || '未知'}｜獨立審查 ${independentReviewStatus}（未放行）`;
  }

  let blocker = null;
  if (dotReport.state === 'invalid') {
    blocker = `驗證失敗（已拒收）：${(dotReport.validationErrors || []).join('；') || '結構或來源不符'}`;
  } else if (dotReport.state === 'missing') {
    blocker = (dotReport.blockers || [])[0] || '缺資料：未找到 Issue #8 合法監控報告';
  } else if (isFail) {
    blocker =
      (dotReport.blockers && dotReport.blockers.length > 0 && dotReport.blockers[0]) ||
      `獨立審查／監控判定 FAIL（業務 ${businessVerdict || '未知'} / 審查 ${independentReviewStatus}），禁止放行或推進下一任務`;
  } else if (isConditional) {
    blocker =
      (dotReport.blockers && dotReport.blockers.length > 0 && dotReport.blockers[0]) ||
      '獨立審查為有條件通過（CONDITIONAL_PASS），尚有未滿條件，不等於正式 PASS 且不得推進下一任務';
  } else if (dotReport.blockers && dotReport.blockers.length > 0) {
    blocker = dotReport.blockers[0];
  } else if (!isFormalPass) {
    blocker = '持續監控 NOT RUN（僅單次人工查核，待獨立審查明確 PASS 才可放行）';
  }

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
    businessVerdict,
    independentReviewStatus,
    nextTaskReady: isFormalPass,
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
  // V0.3.3 STRICT: observed_at and GitHub write time are NEVER treated as continuous live heartbeat!
  f6.selfReportedWorkAt = dotReport.observedAt || null;
  f6.continuousHeartbeatAt = null;
  f6.aiHeartbeatAt = null;
  f6.lastHeartbeat = null;
  f6.passSampleCount = 0;
  f6.passRatePercent = null;
  f6.passScopeLabel = '僅單次唯讀監控報告（獨立審查 NOT RUN，不計入任務通過率）';

  if (dotReport.state === 'valid' || dotReport.state === 'stale') {
    const isFail = dotReport.verdict === 'FAIL' || dotReport.reviewStatus === 'FAIL';
    const isFormalPass = dotReport.verdict === 'PASS' && dotReport.reviewStatus === 'PASS';
    f6.status = isFail ? 'error' : 'idle';
    f6.ackStatus = 'ACKED';
    f6.receptionMode = dotReport.executionMode || 'manual_github';
    f6.reviewPending = !isFail && !isFormalPass;
    f6.githubLastActivityAt = dotReport.githubWrittenAt || null;
    f6.lastActivityAt = dotReport.githubWrittenAt || null;
    f6.currentTask = null;
    f6.commitSha = null;
    f6.acceptanceResult =
      dotReport.reviewStatus === 'FAIL'
        ? `業務 ${dotReport.verdict || '未知'}｜審查 FAIL`
        : dotReport.reviewStatus === 'CONDITIONAL_PASS'
          ? `業務 ${dotReport.verdict || '未知'}｜審查有條件通過`
          : dotReport.reviewStatus === 'NOT RUN'
            ? `唯讀查核 ${dotReport.verdict}（審查 NOT RUN）`
            : isFormalPass
              ? '業務 PASS｜審查 PASS'
              : `業務 ${dotReport.verdict || '未知'}｜審查 ${dotReport.reviewStatus || 'NOT RUN'}`;
    const prefix = dotReport.state === 'stale' ? '已過期單次查核' : '人工單次查核';
    f6.latestOutcome = `${prefix}：${dotReport.verdict}（審查：${dotReport.reviewStatus || 'NOT RUN'}；PASS ${dotReport.counts.pass} / FAIL ${dotReport.counts.fail} / NOT RUN ${dotReport.counts.notRun}；持續監控 NOT RUN）`;
    f6.blockerReason =
      dotReport.blockers && dotReport.blockers.length > 0
        ? dotReport.blockers[0]
        : isFail
          ? `獨立審查／監控 FAIL（禁止放行）`
          : dotReport.reviewStatus === 'CONDITIONAL_PASS'
            ? '獨立審查為有條件通過（CONDITIONAL_PASS，不等於正式 PASS）'
            : null;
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
 * - Strict `tower-agent-report/v1` ingestion (Issue #10 Muse Stage A delivery -> awaiting_review pending Stage B Dot monitoring).
 * - Multi-round author delivery history preservation (Issue #6/#9); displays latest valid SHA & time; awaiting_review != working/blocked/PASS.
 * - Unknown owners stay explicitly `ownerFloor: null` / `ownerName: '未知'` — NEVER defaulting arbitrary public issues to 5F.
 * - Strict 3-way timestamp separation: `githubLastActivityAt` (platform), `selfReportedWorkAt` (agent self-report),
 *   and `continuousHeartbeatAt` / `aiHeartbeatAt` (ALWAYS null for GitHub-only historical reports).
 * - Preserves prior data and marks individual un-updated issues `isStale: true` when quota/403/429 halts a partial sync.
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
    partialSync = false,
    staleIssueNumbers = [],
    backoffUntil = null,
    dedupedRequestsCount = 0,
    throttleNote = null,
    manualRefreshBlockedReason = null
  } = liveBundle;

  const staleIssueSet = new Set(
    (Array.isArray(staleIssueNumbers) ? staleIssueNumbers : []).filter(
      (n) => typeof n === 'number' && Number.isInteger(n) && n >= 1
    )
  );

  snapshot.connection = {
    liveConnected,
    liveError,
    notModifiedCount,
    cacheFallback,
    partialSync: Boolean(partialSync || staleIssueSet.size > 0),
    staleIssueNumbers: [...staleIssueSet],
    backoffUntil,
    dedupedRequestsCount,
    throttleNote,
    manualRefreshBlockedReason,
    sourceLabel: liveConnected
      ? staleIssueSet.size > 0
        ? `GitHub 公開 API 部分同步（${GITHUB_REPO} · ${staleIssueSet.size} 筆留言沿用快取）`
        : `GitHub 公開 API 即時連線（${GITHUB_REPO}）`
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

  // Hydrate 5F Antigravity commit telemetry strictly as GitHub platform activity (NEVER fabricating live heartbeat)
  const latestCommit = commits[0] || null;
  const f5 = snapshot.floors.find((f) => f.floor === 5);
  const latestCommitTime =
    latestCommit?.commit?.committer?.date || latestCommit?.commit?.author?.date || null;
  if (f5 && latestCommit) {
    const commitMsg = (latestCommit.commit?.message || '').split('\n')[0];
    f5.commitSha = latestCommit.sha;
    f5.githubLastActivityAt = latestIsoTimestamp(f5.githubLastActivityAt, latestCommitTime);
    f5.lastActivityAt = f5.githubLastActivityAt;
    // V0.3.3 STRICT: GitHub commit date is platform activity, NEVER a continuous AI heartbeat
    f5.continuousHeartbeatAt = null;
    f5.aiHeartbeatAt = null;
    f5.lastHeartbeat = null;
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
  const dotIssueIsIncompleteStale = Boolean(
    dotIssue &&
      staleIssueSet.has(dotIssue.number) &&
      (dotIssue.comments || 0) > 0 &&
      (!Array.isArray(commentsByIssue[dotIssue.number]) || commentsByIssue[dotIssue.number].length === 0)
  );
  // Read-only live patrol channel on Issue #11 (reuses already-fetched #11 issue/comments — ZERO extra API calls)
  const liveDotIssue = realIssues.find((i) => i.number === DOT_LIVE_MONITOR_ISSUE_NUMBER) || null;
  const liveDotIssueIsIncompleteStale = Boolean(
    liveDotIssue &&
      staleIssueSet.has(liveDotIssue.number) &&
      (liveDotIssue.comments || 0) > 0 &&
      (!Array.isArray(commentsByIssue[liveDotIssue.number]) || commentsByIssue[liveDotIssue.number].length === 0)
  );

  // For issues whose comments could not be fetched due to quota/403/429 and have no cached comments yet,
  // preserve prior baseSnapshot task/floor state instead of overwriting with empty-comment `pending_ack`!
  const baseTasksByIssueNum = new Map();
  for (const bt of baseSnapshot.tasks || []) {
    const m = String(bt?.source || '').match(/#(\d+)/);
    if (m) baseTasksByIssueNum.set(Number(m[1]), bt);
  }
  const preservedStaleIssueNumbers = new Set();
  const relayCandidateIssues = realIssues.filter((i) => {
    if (i.number === DOT_MONITOR_ISSUE_NUMBER) return false;
    const isStaleWithoutCachedComments =
      staleIssueSet.has(i.number) &&
      (i.comments || 0) > 0 &&
      (!Array.isArray(commentsByIssue[i.number]) || commentsByIssue[i.number].length === 0);
    if (isStaleWithoutCachedComments && baseTasksByIssueNum.has(i.number)) {
      preservedStaleIssueNumbers.add(i.number);
      return false;
    }
    return true;
  });

  const rawEvaluations = relayCandidateIssues.map((iss) =>
    evaluateRelayIssue(iss, commentsByIssue[iss.number] || [], fetchedMs, options)
  );
  // Apply verifiable superseding relations across issues without modifying history or inventing PASS
  const evaluatedIssues = applySupersedingRelations(rawEvaluations);

  const dynamicTasks = [];
  const latestIssueByFloor = new Map();
  let latestReviewHandoff = null;
  const verifiedReplyGithubTimesByFloor = new Map();
  const verifiedReplySelfReportTimesByFloor = new Map();

  // Hydrate 6F Dot from fixed #11 live patrol channel (latest valid wins) with untouched #8 historical fallback
  const f6 = snapshot.floors.find((f) => f.floor === 6);
  const canEvaluateLive11 = Boolean(liveDotIssue && !liveDotIssueIsIncompleteStale);
  const canEvaluateHist8 = Boolean(dotIssue && !dotIssueIsIncompleteStale);
  if (canEvaluateLive11 || canEvaluateHist8) {
    const dotReport = selectDotMonitorReport({
      issue8: canEvaluateHist8 ? dotIssue : null,
      comments8: canEvaluateHist8 ? commentsByIssue[dotIssue.number] || [] : [],
      issue11: canEvaluateLive11 ? liveDotIssue : null,
      comments11: canEvaluateLive11 ? commentsByIssue[liveDotIssue.number] || [] : [],
      nowMs: fetchedMs,
      options: {
        ...options,
        liveConnected:
          liveConnected &&
          !(canEvaluateHist8 && staleIssueSet.has(dotIssue.number)),
        liveConnected11:
          liveConnected &&
          !(canEvaluateLive11 && staleIssueSet.has(liveDotIssue.number))
      }
    });
    const sourceIsLive = dotReport.sourceKind === 'live_patrol';
    const sourceIssue = sourceIsLive ? liveDotIssue : dotIssue;
    const isSourceStale = Boolean(sourceIssue && staleIssueSet.has(sourceIssue.number));
    applyDotReportToFloor(f6, dotReport, liveConnected && !isSourceStale, fetchedAtIso);
    const dotTask = buildDotTaskFromReport(dotReport, sourceIssue || dotIssue || liveDotIssue, fetchedAtIso);
    if (isSourceStale) {
      dotTask.isStale = true;
      dotTask.staleReason = '受 GitHub API 額度保護／403/429 退避暫停，暫保留舊留言快取資料';
    }
    dynamicTasks.push(dotTask);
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
    if (dotIssueIsIncompleteStale) {
      preservedStaleIssueNumbers.add(DOT_MONITOR_ISSUE_NUMBER);
    }
  } else if (f6 && options.strictDotMissing) {
    const missingReport = evaluateDotMonitorReport(null, [], fetchedMs, { ...options, liveConnected });
    applyDotReportToFloor(f6, missingReport, liveConnected, fetchedAtIso);
  }

  for (const evalInfo of evaluatedIssues) {
    const iss = relayCandidateIssues.find((i) => i.number === evalInfo.issueNumber);
    const isTaskStale = staleIssueSet.has(evalInfo.issueNumber);
    const verifiedReviewStatus =
      evalInfo.verifiedVerdict === 'PASS'
        ? 'PASS'
        : evalInfo.verifiedVerdict === '有條件通過' || evalInfo.verifiedVerdict === 'CONDITIONAL_PASS'
          ? 'CONDITIONAL_PASS'
          : evalInfo.verifiedVerdict === 'FAIL'
            ? 'FAIL'
            : evalInfo.nonRelayReviewReceived
              ? 'UNVERIFIED'
              : 'NOT RUN';
    const taskBusinessVerdict =
      evalInfo.verifiedVerdict === 'FAIL' || evalInfo.acceptance === '作者回報失敗'
        ? 'FAIL'
        : evalInfo.verifiedVerdict || evalInfo.authorDeliveryReceived
          ? 'PASS'
          : null;
    const isFormalTaskPass =
      evalInfo.taskState === 'completed' &&
      taskBusinessVerdict === 'PASS' &&
      verifiedReviewStatus === 'PASS';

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
      deliverable: evalInfo.deliverableUrl || evalInfo.issueUrl,
      blocker: evalInfo.blockerReason,
      acceptance: evalInfo.acceptance,
      businessVerdict: taskBusinessVerdict,
      independentReviewStatus: verifiedReviewStatus,
      nextTaskReady: isFormalTaskPass,
      supersededBy: evalInfo.supersededBy || null,
      compatibilityNote: evalInfo.compatibilityNote || null,
      scheduleEvidenceNote: evalInfo.scheduleEvidenceNote || null,
      identityNote: evalInfo.identityNote || null,
      ackedAt: evalInfo.ackedAt || null,
      deliveryCount: evalInfo.deliveryCount || 0,
      latestDeliveredAt: evalInfo.latestDeliveredAt || null,
      deliveryHistory: Array.isArray(evalInfo.deliveryHistory) ? evalInfo.deliveryHistory : [],
      isStale: isTaskStale,
      staleReason: isTaskStale
        ? '受 GitHub API 額度保護／403/429 退避暫停，未抓取最新留言，暫保留舊快取資料'
        : null,
      updatedAt: evalInfo.updatedAt,
      source: evalInfo.agentReport
        ? `GitHub Issue #${evalInfo.issueNumber}${evalInfo.agentReport.commentId ? ` Comment ${evalInfo.agentReport.commentId}` : ''} (tower-agent-report/v1)`
        : `GitHub Issues API (${GITHUB_REPO} #${evalInfo.issueNumber})`,
      sourceUpdatedAt: fetchedAtIso
    });

    // STRICT V0.3.3: Unknown-owner issues (`ownerFloor === null`) NEVER pollute 5F or any floor!
    if (evalInfo.ownerFloor !== null) {
      if (evalInfo.replyGithubActivityAt) {
        const prev = verifiedReplyGithubTimesByFloor.get(evalInfo.ownerFloor);
        verifiedReplyGithubTimesByFloor.set(
          evalInfo.ownerFloor,
          latestIsoTimestamp(prev, evalInfo.replyGithubActivityAt)
        );
      }
      if (evalInfo.replySelfReportedAt) {
        const prev = verifiedReplySelfReportTimesByFloor.get(evalInfo.ownerFloor);
        verifiedReplySelfReportTimesByFloor.set(
          evalInfo.ownerFloor,
          latestIsoTimestamp(prev, evalInfo.replySelfReportedAt)
        );
      }
      if (!latestIssueByFloor.has(evalInfo.ownerFloor)) {
        latestIssueByFloor.set(evalInfo.ownerFloor, evalInfo);
      }
    }

    if (evalInfo.isRelay && evalInfo.ownerFloor === 3 && !latestReviewHandoff) {
      latestReviewHandoff = evalInfo;
    }
  }

  // Hydrate all AI floors (6F–1F, skipping 6F when already hydrated by Dot monitor engine)
  for (const floor of snapshot.floors) {
    // STRICT V0.3.3: GitHub-hydrated / historical real floors NEVER claim continuous live heartbeats!
    floor.continuousHeartbeatAt = null;
    floor.aiHeartbeatAt = null;
    floor.lastHeartbeat = null;

    if (floor.floor === 7) continue;
    if (floor.floor === 6 && floor.dotMonitor) continue;

    const latestRelay = latestIssueByFloor.get(floor.floor);
    const verifiedReplyGh = verifiedReplyGithubTimesByFloor.get(floor.floor) || null;
    const verifiedReplySelf = verifiedReplySelfReportTimesByFloor.get(floor.floor) || null;

    // Strict timestamp separation: platform evidence (`githubLastActivityAt`) vs self-reported work (`selfReportedWorkAt`)
    floor.githubLastActivityAt = latestIsoTimestamp(floor.githubLastActivityAt, verifiedReplyGh);
    floor.selfReportedWorkAt = latestIsoTimestamp(floor.selfReportedWorkAt, verifiedReplySelf);
    floor.lastActivityAt = floor.githubLastActivityAt;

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

    // Do not falsely claim 4F/2F/1F integration from un-ACKed non-relay isolated test issues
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
      label: latestRelay.agentReport
        ? `GitHub Issue #${latestRelay.issueNumber}${latestRelay.agentReport.commentId ? ` Comment ${latestRelay.agentReport.commentId}` : ''} (tower-agent-report/v1)`
        : `GitHub Issues API (${GITHUB_REPO} #${latestRelay.issueNumber})`,
      type: liveConnected && !staleIssueSet.has(latestRelay.issueNumber) ? 'live_github_api' : 'synced_snapshot',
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
      // V0.3.3 STRICT: Delivered candidate awaiting independent review/monitoring uses independent `awaiting_review` status
      // (NEVER `working`, NEVER `blocked` fault, NEVER `completed`/independent `PASS`!)
      floor.status = 'awaiting_review';
      floor.reviewPending = true;
      floor.blockerReason = latestRelay.blockerReason;
      if (latestRelay.replySummary) {
        floor.latestOutcome = latestRelay.replySummary;
      }
      floor.currentTask = {
        id: latestRelay.taskId,
        title: latestRelay.agentReport
          ? `階段 A 已交付・待 Dot 監控與獨立驗收（Issue #${latestRelay.issueNumber} · ${latestRelay.taskId}）`
          : `待獨立審查（Issue #${latestRelay.issueNumber} · ${latestRelay.taskId}）`,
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
    } else if (latestRelay.taskState === 'in_progress' || latestRelay.taskState === 'acked') {
      // Strictly ACKed task: only mark `working`/`in_progress` when verifiable business START evidence
      // OR an explicitly task-linked post-ACK commit exists; ACK alone stays `acked`!
      const ackMs = latestRelay.ackedAt ? Date.parse(latestRelay.ackedAt) : NaN;
      let postAckActivity = latestRelay.ackedAt || null;
      let hasLinkedPostAckCommit = false;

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
            hasLinkedPostAckCommit = true;
            postAckActivity = latestIsoTimestamp(postAckActivity, cTime);
          }
        }
      }

      const businessStarted = Boolean(latestRelay.taskState === 'in_progress' || hasLinkedPostAckCommit);
      floor.status = businessStarted ? 'working' : 'acked';
      floor.blockerReason = businessStarted ? null : latestRelay.blockerReason;
      floor.currentTask = {
        id: latestRelay.taskId,
        title: businessStarted
          ? `Issue #${latestRelay.issueNumber}（${latestRelay.taskId}）`
          : `已接收・待業務 START（Issue #${latestRelay.issueNumber} · ${latestRelay.taskId}）`,
        state: businessStarted ? 'in_progress' : 'acked',
        ack: 'ACKED',
        ackedAt: latestRelay.ackedAt,
        verifiedActivityAt: postAckActivity,
        progress: null,
        sha: latestRelay.commitSha || null,
        deliveryCount: latestRelay.deliveryCount || 0,
        latestDeliveredAt: latestRelay.latestDeliveredAt || null,
        deliveryHistory: Array.isArray(latestRelay.deliveryHistory) ? latestRelay.deliveryHistory : [],
        startedAt: latestRelay.startedAt || latestRelay.ackedAt || latestRelay.dispatchedAt,
        lastActivityAt: postAckActivity,
        lastProgressAt: postAckActivity,
        source: floor.dataSource.label,
        updatedAt: fetchedAtIso
      };
    } else if (latestRelay.taskState === 'awaiting_approval') {
      floor.status = 'awaiting_approval';
      floor.blockerReason = latestRelay.blockerReason || '等待老闆或協調窗口正式批准';
      floor.currentTask = {
        id: latestRelay.taskId,
        title: `等待批准（Issue #${latestRelay.issueNumber} · ${latestRelay.taskId}）`,
        state: 'awaiting_approval',
        ack: 'ACKED',
        ackedAt: latestRelay.ackedAt,
        verifiedActivityAt: latestRelay.replyGithubActivityAt,
        progress: null,
        sha: latestRelay.commitSha || null,
        deliveryCount: latestRelay.deliveryCount || 0,
        latestDeliveredAt: latestRelay.latestDeliveredAt || null,
        deliveryHistory: Array.isArray(latestRelay.deliveryHistory) ? latestRelay.deliveryHistory : [],
        startedAt: latestRelay.ackedAt || latestRelay.dispatchedAt,
        lastActivityAt: latestRelay.updatedAt,
        lastProgressAt: latestRelay.updatedAt,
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
        verifiedActivityAt: latestRelay.replySelfReportedAt || latestRelay.replyGithubActivityAt,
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
      // V0.3.3 STRICT: Un-ACKed tasks use independent `pending_ack` status (NEVER `working`, NEVER `blocked` fault!)
      floor.status = 'pending_ack';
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

  // P2 Deduplication: strict canonical task_id dedupe so NO task is ever double-counted.
  // Mark preserved baseSnapshot tasks whose live comments were skipped due to quota/403/429 as individually stale!
  const historicalTasks = (baseSnapshot.tasks || []).map((t) => {
    const m = String(t?.source || '').match(/#(\d+)/);
    const issueNum = m ? Number(m[1]) : null;
    if (issueNum !== null && preservedStaleIssueNumbers.has(issueNum)) {
      return {
        ...t,
        isStale: true,
        staleReason: '受 GitHub API 額度保護／403/429 退避暫停，未抓取最新留言，保留既有快取資料'
      };
    }
    return t;
  });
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

  // P0 Real Relay Workbench & Reserve/Unconnected Office Seats (zero impact on 7F–1F history)
  snapshot.auxiliarySeats = AUXILIARY_OFFICE_SEATS.map((s) => ({ ...s }));
  snapshot.workbench = buildWorkbenchSummary(snapshot.tasks, snapshot.floors, fetchedAtIso);

  // Positive Allowlist + Defense-in-depth Secret Scan
  return sanitizePublicSnapshot(snapshot);
}

export const QUOTA_RESERVE_REMAINING = 2;

/**
 * Pure monotonic rate-limit merger.
 * Prevents out-of-order concurrent responses within the same `resetAt` window from raising `remaining`.
 * Only allows `remaining` to increase when `incoming.resetAt > prev.resetAt` (a genuinely new reset window).
 */
export function mergeMonotonicRateLimit(prev, incoming, nowMs = Date.now()) {
  if (!incoming || typeof incoming !== 'object') return prev || null;
  if (!prev || typeof prev !== 'object') return incoming;

  const prevReset = typeof prev.resetAt === 'number' && Number.isFinite(prev.resetAt) ? prev.resetAt : null;
  const incReset = typeof incoming.resetAt === 'number' && Number.isFinite(incoming.resetAt) ? incoming.resetAt : null;

  // Strictly newer reset window -> quota genuinely reset
  if (prevReset !== null && incReset !== null && incReset > prevReset) {
    return incoming;
  }
  // Strictly older reset window -> ignore stale response
  if (prevReset !== null && incReset !== null && incReset < prevReset) {
    return prev;
  }
  // Previous window already elapsed in wall clock & incoming carries a future resetAt -> accept incoming
  if (prevReset !== null && prevReset <= nowMs && incReset !== null && incReset > nowMs) {
    return incoming;
  }

  // Same window (or missing resetAt before previous window resets): keep monotonic minimum remaining!
  const prevRem = typeof prev.remaining === 'number' && Number.isFinite(prev.remaining) ? prev.remaining : null;
  const incRem = typeof incoming.remaining === 'number' && Number.isFinite(incoming.remaining) ? incoming.remaining : null;
  const lowestRemaining =
    prevRem !== null && incRem !== null
      ? Math.min(prevRem, incRem)
      : incRem !== null
        ? incRem
        : prevRem;

  return {
    ...incoming,
    limit: typeof incoming.limit === 'number' && Number.isFinite(incoming.limit) ? incoming.limit : prev.limit ?? null,
    remaining: lowestRemaining,
    resetAt: incReset ?? prevReset,
    updatedAt: latestIsoTimestamp(prev.updatedAt, incoming.updatedAt) || incoming.updatedAt || prev.updatedAt || null
  };
}

/**
 * RealTowerProvider (V0.3.3 Hardened Public GitHub Client):
 * - Conditional requests (`If-None-Match` + `If-Modified-Since`) with 304 Not Modified quota conservation.
 * - Single-flight in-flight request deduplication (both per-URL and per-snapshot).
 * - Per-request monotonic quota budget check (`QUOTA_RESERVE_REMAINING = 2`) BEFORE EVERY send.
 * - Sequential / bounded-concurrency execution; stops all subsequent requests immediately on 403/429 or budget exhaustion.
 * - Preserves prior cached data & marks individual un-updated issues as stale (`staleIssueNumbers`) on partial syncs.
 * - Public sanitized response cache (memory + optional localStorage, zero tokens/secrets).
 * - Non-bypassable manual refresh guard (manual clicks obey backoff, low-quota guard, per-request budget, and cooldowns).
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
    this.maxConcurrency = Math.max(1, Math.min(3, Math.floor(options.maxConcurrency ?? 1)));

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
      if (parsed.issueCommentsMeta && typeof parsed.issueCommentsMeta === 'object') {
        for (const [issueKey, meta] of Object.entries(parsed.issueCommentsMeta)) {
          const issueNum = Number(issueKey);
          if (Number.isInteger(issueNum) && issueNum > 0 && meta && typeof meta === 'object') {
            this.issueCommentsMeta.set(issueNum, {
              commentsCount: Number(meta.commentsCount) || 0,
              updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : '',
              incomplete: Boolean(meta.incomplete)
            });
          }
        }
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
      const metaObj = {};
      for (const [issueNum, meta] of this.issueCommentsMeta.entries()) {
        metaObj[String(issueNum)] = {
          commentsCount: Number(meta?.commentsCount) || 0,
          updatedAt: typeof meta?.updatedAt === 'string' ? meta.updatedAt : '',
          incomplete: Boolean(meta?.incomplete)
        };
      }
      const payload = {
        version: 'v0.3.4-r2',
        backoffUntilMs: this.backoffUntilMs,
        lastLiveFetchMs: this.lastLiveFetchMs,
        lastRateLimit: this.lastRateLimit,
        lastLiveBundle: this.lastLiveBundle,
        issueCommentsMeta: metaObj,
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

  _updateRateLimitMonotonic(incoming, nowMs = Date.now()) {
    if (!incoming) return this.lastRateLimit;
    this.lastRateLimit = mergeMonotonicRateLimit(this.lastRateLimit, incoming, nowMs);
    return this.lastRateLimit;
  }

  /**
   * Compute how many additional requests can safely be launched right now
   * without dropping monotonic `remaining` below `QUOTA_RESERVE_REMAINING` (2) before `resetAt`.
   */
  _getAvailableQuotaBudget(nowMs = Date.now(), inFlightCount = 0) {
    if (this.backoffUntilMs > nowMs) return 0;
    const rl = this.lastRateLimit;
    const rem = typeof rl?.remaining === 'number' && Number.isFinite(rl.remaining) ? rl.remaining : null;
    const resetAt = typeof rl?.resetAt === 'number' && Number.isFinite(rl.resetAt) ? rl.resetAt : null;

    if (rem === null) {
      // Cold start: probe 1 request first to learn real rate-limit headers before sending more
      return Math.max(0, 1 - inFlightCount);
    }
    if (resetAt !== null && resetAt <= nowMs) {
      // Window reset elapsed: probe 1 request first to read fresh post-reset headers
      return Math.max(0, 1 - inFlightCount);
    }
    return Math.max(0, rem - QUOTA_RESERVE_REMAINING - inFlightCount);
  }

  _isQuotaGuardTriggered(nowMs = Date.now()) {
    const rl = this.lastRateLimit;
    const rem = typeof rl?.remaining === 'number' && Number.isFinite(rl.remaining) ? rl.remaining : null;
    const resetAt = typeof rl?.resetAt === 'number' && Number.isFinite(rl.resetAt) ? rl.resetAt : null;
    return rem !== null && rem <= QUOTA_RESERVE_REMAINING && (!resetAt || resetAt > nowMs);
  }

  async fetchBaseSnapshot() {
    const res = await this.fetchImpl(this.snapshotUrl, { cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`無法載入真實基準快照：HTTP ${res.status}`);
    }
    const json = await res.json();
    // R3-P1: NEVER treat pre-populated workbench summary, passCount, nextTaskReady, or twoRoundAutoRelayStatus
    // from base snapshot JSON as authoritative. Sanitize raw payload first (preserving secret/leak checks),
    // align task state/nextTaskReady against the strict dual-PASS gate, then unconditionally rebuild workbench.
    const sanitized = sanitizePublicSnapshot(json);
    sanitized.auxiliarySeats = AUXILIARY_OFFICE_SEATS.map((s) => ({ ...s }));
    sanitized.tasks = (sanitized.tasks || []).map((t) => {
      const resolved = resolveWorkbenchTaskStage(t);
      const hasExplicitVerdictOrReview = Boolean(t.businessVerdict || t.independentReviewStatus);
      let nextState = t.state;
      if (hasExplicitVerdictOrReview && resolved) {
        if (resolved.stage === 'fail') {
          nextState = 'error';
        } else if (t.state === 'completed' && resolved.stage !== 'pass') {
          nextState = 'awaiting_review';
        }
      }
      return {
        ...t,
        state: nextState,
        nextTaskReady: Boolean(resolved?.nextTaskReady)
      };
    });
    sanitized.workbench = buildWorkbenchSummary(
      sanitized.tasks,
      sanitized.floors || [],
      sanitized.generatedAt || sanitized.syncedAt || null
    );
    return sanitizePublicSnapshot(sanitized);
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
      const incomingRateLimit =
        Number.isFinite(limit) && limit > 0
          ? {
              limit,
              remaining: Number.isFinite(remaining) ? remaining : null,
              resetAt: Number.isFinite(resetEpoch) && resetEpoch > 0 ? resetEpoch * 1000 : null,
              source: 'GitHub Public REST API 回應標頭',
              updatedAt: new Date(nowMs).toISOString()
            }
          : null;

      const rateLimit = incomingRateLimit
        ? this._updateRateLimitMonotonic(incomingRateLimit, nowMs)
        : this.lastRateLimit;

      if (res.status === 304 && cached) {
        cached.updatedAtMs = nowMs;
        return { ok: true, notModified: true, data: cached.data, status: 304, rateLimit, retryAfter: null };
      }

      if (res.status === 403 || res.status === 429) {
        this.consecutiveBackoffs += 1;
        this.backoffUntilMs = computeBackoffUntilMs({
          status: res.status,
          retryAfterHeader: retryAfter,
          rateLimit: this.lastRateLimit || incomingRateLimit,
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
          rateLimit: this.lastRateLimit || incomingRateLimit,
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
          rateLimit: this.lastRateLimit || incomingRateLimit,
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

  _buildCachedDegradedBundle(
    reasonText,
    { manualBlockedReason = null, staleIssueNumbers = [], partialSync = false } = {}
  ) {
    const cached = this.lastLiveBundle;
    const backoffIso =
      this.backoffUntilMs && this.backoffUntilMs > 0 ? new Date(this.backoffUntilMs).toISOString() : null;
    const incompleteIssueNumbers = [];
    for (const [issueNum, meta] of this.issueCommentsMeta.entries()) {
      if (meta?.incomplete) incompleteIssueNumbers.push(issueNum);
    }
    const mergedStale = [...new Set([
      ...(Array.isArray(staleIssueNumbers) ? staleIssueNumbers : []),
      ...(Array.isArray(cached?.staleIssueNumbers) ? cached.staleIssueNumbers : []),
      ...incompleteIssueNumbers
    ])];
    if (cached) {
      return {
        liveConnected: false,
        liveError: reasonText,
        cacheFallback: true,
        partialSync: Boolean(partialSync || cached.partialSync || mergedStale.length > 0),
        staleIssueNumbers: mergedStale,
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
      partialSync: Boolean(partialSync || mergedStale.length > 0),
      staleIssueNumbers: mergedStale,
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
    if (this._isQuotaGuardTriggered(nowMs)) {
      const rem = this.lastRateLimit.remaining;
      const resetAt = this.lastRateLimit.resetAt;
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

    // 4. Fetch core endpoints sequentially with per-request budget verification (prevents blowing past remaining <= 2!)
    const coreSpecs = [
      { key: 'commits', url: `${GITHUB_API_BASE}/commits?per_page=8` },
      { key: 'issues', url: `${GITHUB_API_BASE}/issues?state=all&per_page=20` },
      { key: 'tags', url: `${GITHUB_API_BASE}/tags?per_page=6` }
    ];
    const coreRes = {};
    let notModifiedCount = 0;
    let coreRateLimitedStatus = null;
    let coreStoppedByQuota = false;

    for (const spec of coreSpecs) {
      if (this.backoffUntilMs > nowMs) {
        coreRateLimitedStatus = coreRateLimitedStatus || 429;
        break;
      }
      if (this._getAvailableQuotaBudget(nowMs, 0) < 1) {
        coreStoppedByQuota = true;
        break;
      }
      const res = await this.fetchJsonWithEtag(spec.url, nowMs);
      coreRes[spec.key] = res;
      if (res.notModified) notModifiedCount += 1;
      if (res.rateLimited) {
        coreRateLimitedStatus = res.status;
        break;
      }
    }

    // Preserve prior cached arrays for any skipped/failed core endpoint
    const prevBundle = this.lastLiveBundle || {};
    const commits = coreRes.commits?.ok && Array.isArray(coreRes.commits.data)
      ? coreRes.commits.data
      : Array.isArray(prevBundle.commits)
        ? prevBundle.commits
        : [];
    const issues = coreRes.issues?.ok && Array.isArray(coreRes.issues.data)
      ? coreRes.issues.data
      : Array.isArray(prevBundle.issues)
        ? prevBundle.issues
        : [];
    const tags = coreRes.tags?.ok && Array.isArray(coreRes.tags.data)
      ? coreRes.tags.data
      : Array.isArray(prevBundle.tags)
        ? prevBundle.tags
        : [];
    const commentsByIssue = { ...(prevBundle.commentsByIssue || {}) };

    if (coreRateLimitedStatus !== null) {
      // Save whatever succeeded before the 403/429 without discarding cached data
      this.lastLiveBundle = {
        rateLimit: this.lastRateLimit || prevBundle.rateLimit || null,
        notModifiedCount,
        commits,
        issues,
        commentsByIssue,
        tags
      };
      this._persistPublicCache();
      const waitMin = Math.max(1, Math.ceil(Math.max(0, this.backoffUntilMs - nowMs) / 60_000));
      const msg = `GitHub API 回應 HTTP ${coreRateLimitedStatus}（已啟動退避約 ${waitMin} 分，立即停止後續請求並降級顯示快取）`;
      return this._buildCachedDegradedBundle(msg, {
        manualBlockedReason: manual ? msg : null,
        partialSync: true
      });
    }

    if (coreStoppedByQuota) {
      this.lastLiveBundle = {
        rateLimit: this.lastRateLimit || prevBundle.rateLimit || null,
        notModifiedCount,
        commits,
        issues,
        commentsByIssue,
        tags
      };
      this._persistPublicCache();
      const rem = this.lastRateLimit?.remaining ?? QUOTA_RESERVE_REMAINING;
      const staleIssueNumbers = issues
        .filter((i) => !i.pull_request && (i.comments || 0) > 0)
        .map((i) => i.number);
      const msg = `GitHub API 額度保護已於剩餘 ${rem} 時停止後續核心／留言請求（保留額度 ≥ ${QUOTA_RESERVE_REMAINING} 與舊快取資料）`;
      return {
        liveConnected: false,
        liveError: msg,
        cacheFallback: true,
        partialSync: true,
        staleIssueNumbers,
        backoffUntil: null,
        dedupedRequestsCount: this.dedupedRequestsCount,
        throttleNote: msg,
        manualRefreshBlockedReason: null,
        rateLimit: this.lastRateLimit || prevBundle.rateLimit || null,
        notModifiedCount,
        commits,
        issues,
        commentsByIssue,
        tags
      };
    }

    if (!coreRes.commits?.ok || !coreRes.issues?.ok) {
      const msg = `GitHub 公開 API 回應 HTTP ${coreRes.commits?.status ?? 'skip'}/${coreRes.issues?.status ?? 'skip'}（降級使用快取／已驗證真實快照）`;
      return this._buildCachedDegradedBundle(msg);
    }

    // Core live fetch succeeded -> reset consecutive backoff counters
    this.consecutiveBackoffs = 0;
    this.backoffUntilMs = 0;
    this.lastLiveFetchMs = nowMs;

    // 5. Fetch comments ONLY for issues with comments > 0 whose updated_at or comment count changed (or never cached),
    //    checking monotonic quota budget & 403/429 abort BEFORE EVERY SINGLE SEND with bounded concurrency / sequential workers!
    const issuesWithComments = issues.filter((i) => !i.pull_request && (i.comments || 0) > 0).slice(0, 12);
    const toFetchComments = issuesWithComments.filter((i) => {
      const prevMeta = this.issueCommentsMeta.get(i.number);
      const hasCached = Array.isArray(commentsByIssue[i.number]);
      if (!prevMeta || !hasCached || prevMeta.incomplete === true) return true;
      return prevMeta.commentsCount !== i.comments || prevMeta.updatedAt !== i.updated_at;
    });

    const staleIssueNumbers = [];
    let commentsAbortedStatus = null;
    let commentsStoppedByQuota = false;

    const mergeCommentsWithConflictCheck = (lists) => {
      const byId = new Map();
      let conflict = false;
      for (const list of lists) {
        for (const item of list) {
          const id = Number(item?.id);
          if (!item || !Number.isFinite(id)) {
            conflict = true;
            continue;
          }
          const prev = byId.get(id);
          if (prev) {
            const same =
              String(prev.body ?? '') === String(item.body ?? '') &&
              String(prev.created_at ?? '') === String(item.created_at ?? '') &&
              String(prev.updated_at ?? '') === String(item.updated_at ?? '') &&
              String(prev.html_url ?? '') === String(item.html_url ?? '') &&
              String(prev.user?.login ?? '') === String(item.user?.login ?? '');
            if (!same) {
              conflict = true;
              continue;
            }
          }
          byId.set(id, item);
        }
      }
      const merged = [...byId.values()].sort((a, b) => {
        const am = Date.parse(a?.created_at || '') || 0;
        const bm = Date.parse(b?.created_at || '') || 0;
        return am !== bm ? am - bm : (Number(a?.id) || 0) - (Number(b?.id) || 0);
      });
      return { merged, conflict };
    };

    if (toFetchComments.length > 0) {
      let nextIndex = 0;
      let activeInFlight = 0;
      const handledIssueNumbers = new Set();

      const worker = async () => {
        while (true) {
          if (commentsAbortedStatus !== null || this.backoffUntilMs > nowMs) {
            break;
          }
          if (this._getAvailableQuotaBudget(nowMs, activeInFlight) < 1) {
            commentsStoppedByQuota = true;
            break;
          }
          const idx = nextIndex;
          if (idx >= toFetchComments.length) break;
          nextIndex += 1;

          const issue = toFetchComments[idx];
          const isLiveMonitorIssue = issue.number === DOT_LIVE_MONITOR_ISSUE_NUMBER;
          const totalComments = Number(issue.comments) || 0;
          const perPage = isLiveMonitorIssue ? 100 : 20;
          const firstUrl = isLiveMonitorIssue
            ? `${GITHUB_API_BASE}/issues/${issue.number}/comments?per_page=${perPage}&page=1`
            : `${GITHUB_API_BASE}/issues/${issue.number}/comments?per_page=${perPage}`;

          activeInFlight += 1;
          let res;
          try {
            res = await this.fetchJsonWithEtag(firstUrl, nowMs);
          } finally {
            activeInFlight -= 1;
          }

          if (res.rateLimited) {
            commentsAbortedStatus = res.status;
            // Preserve old cached comments & mark this issue stale
            staleIssueNumbers.push(issue.number);
            handledIssueNumbers.add(issue.number);
            break;
          }
          if (res.ok && Array.isArray(res.data)) {
            let mergedComments = res.data;
            let incompletePagination = false;
            if (isLiveMonitorIssue) {
              if (totalComments > perPage) {
                const lastPage = Math.ceil(totalComments / perPage);
                if (this._getAvailableQuotaBudget(nowMs, activeInFlight) < 1) {
                  commentsStoppedByQuota = true;
                  incompletePagination = true;
                } else {
                  activeInFlight += 1;
                  let lastRes;
                  try {
                    lastRes = await this.fetchJsonWithEtag(
                      `${GITHUB_API_BASE}/issues/${issue.number}/comments?per_page=${perPage}&page=${lastPage}`,
                      nowMs
                    );
                  } finally {
                    activeInFlight -= 1;
                  }
                  if (lastRes.rateLimited) {
                    commentsAbortedStatus = lastRes.status;
                    incompletePagination = true;
                  } else if (lastRes.ok && Array.isArray(lastRes.data)) {
                    const { merged, conflict } = mergeCommentsWithConflictCheck([res.data, lastRes.data]);
                    mergedComments = merged;
                    if (lastRes.notModified) notModifiedCount += 1;
                    // Transparently mark incomplete on cross-page conflict, omitted intermediate pages, or total count mismatch
                    if (conflict || lastPage > 2 || mergedComments.length !== totalComments) {
                      incompletePagination = true;
                    }
                  } else {
                    incompletePagination = true;
                  }
                }
              } else {
                const { merged, conflict } = mergeCommentsWithConflictCheck([res.data]);
                mergedComments = merged;
                if (conflict || mergedComments.length !== totalComments) {
                  incompletePagination = true;
                }
              }
            }
            if (incompletePagination) {
              // Do NOT overwrite prior complete cached comments with truncated/conflicting data,
              // and persist incomplete=true so subsequent refreshes stay stale until fully fetched.
              this.issueCommentsMeta.set(issue.number, {
                commentsCount: issue.comments,
                updatedAt: issue.updated_at,
                incomplete: true
              });
              if (!staleIssueNumbers.includes(issue.number)) {
                staleIssueNumbers.push(issue.number);
              }
            } else {
              commentsByIssue[issue.number] = mergedComments;
              this.issueCommentsMeta.set(issue.number, {
                commentsCount: issue.comments,
                updatedAt: issue.updated_at,
                incomplete: false
              });
            }
            if (res.notModified) notModifiedCount += 1;
            handledIssueNumbers.add(issue.number);
          } else {
            // Non-ok (e.g. 5xx): keep prior cached comments & mark individually stale
            staleIssueNumbers.push(issue.number);
            handledIssueNumbers.add(issue.number);
          }
        }
      };

      const initialBudget = this._getAvailableQuotaBudget(nowMs, 0);
      if (initialBudget < 1) {
        commentsStoppedByQuota = true;
      } else {
        const workerCount = Math.min(this.maxConcurrency, toFetchComments.length, initialBudget);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      }

      // Any issue in `toFetchComments` that was never started stays on its prior cached comments & is marked stale
      for (const iss of toFetchComments) {
        if (!handledIssueNumbers.has(iss.number) && !staleIssueNumbers.includes(iss.number)) {
          staleIssueNumbers.push(iss.number);
        }
      }
    }

    // Preserve staleness for any issue still marked incomplete in metadata (e.g. skipped by quota/backoff or restored from cache)
    for (const iss of issuesWithComments) {
      if (this.issueCommentsMeta.get(iss.number)?.incomplete && !staleIssueNumbers.includes(iss.number)) {
        staleIssueNumbers.push(iss.number);
      }
    }

    const partialSync = staleIssueNumbers.length > 0 || commentsAbortedStatus !== null || commentsStoppedByQuota;
    const savedBundle = {
      rateLimit: this.lastRateLimit || prevBundle.rateLimit || null,
      notModifiedCount,
      commits,
      issues,
      commentsByIssue,
      tags,
      partialSync,
      staleIssueNumbers: [...staleIssueNumbers]
    };
    this.lastLiveBundle = savedBundle;
    this._persistPublicCache();

    if (commentsAbortedStatus !== null) {
      const waitMin = Math.max(1, Math.ceil(Math.max(0, this.backoffUntilMs - nowMs) / 60_000));
      const msg = `取得留言時遇到 HTTP ${commentsAbortedStatus}（已啟動退避約 ${waitMin} 分，停止後續請求並保留 ${staleIssueNumbers.length} 筆舊快取）`;
      return {
        liveConnected: false,
        liveError: msg,
        cacheFallback: true,
        partialSync: true,
        staleIssueNumbers,
        backoffUntil: this.backoffUntilMs > 0 ? new Date(this.backoffUntilMs).toISOString() : null,
        dedupedRequestsCount: this.dedupedRequestsCount,
        throttleNote: msg,
        manualRefreshBlockedReason: null,
        rateLimit: savedBundle.rateLimit,
        notModifiedCount,
        commits,
        issues,
        commentsByIssue,
        tags
      };
    }

    const savedByMetaCache = issuesWithComments.length - toFetchComments.length;
    const throttleNote = commentsStoppedByQuota
      ? `GitHub API 額度降至保護線（剩餘 ${this.lastRateLimit?.remaining ?? QUOTA_RESERVE_REMAINING}），已停止後續留言請求並保留 ${staleIssueNumbers.length} 筆 Issue 舊快取資料`
      : savedByMetaCache > 0
        ? `未異動 Issue 留言已走本地快取（省下 ${savedByMetaCache} 次請求）`
        : null;

    return {
      liveConnected: !commentsStoppedByQuota,
      liveError: commentsStoppedByQuota ? throttleNote : null,
      cacheFallback: commentsStoppedByQuota,
      partialSync,
      staleIssueNumbers,
      backoffUntil: null,
      dedupedRequestsCount: this.dedupedRequestsCount,
      throttleNote,
      manualRefreshBlockedReason: null,
      rateLimit: savedBundle.rateLimit,
      notModifiedCount,
      commits,
      issues,
      commentsByIssue,
      tags
    };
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
        partialSync: false,
        staleIssueNumbers: [],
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

/**
 * Opt-in read-only central status provider.
 * Fires strictly 1 GET to the fixed same-repo candidate JSON path (`./data/central-status-candidate.json`),
 * zero GitHub REST API calls, zero credentials, zero silent fallback to 10-12 REST GETs.
 * Identical re-reads are idempotent (`UNCHANGED_SNAPSHOT`, not a fault and not a new patrol);
 * older or conflicting snapshots are rejected fail-closed.
 */
export class CentralStatusProvider {
  constructor(
    candidateUrl = DEFAULT_CENTRAL_RAW_CANDIDATE_URL,
    {
      baseSnapshotUrl = './data/real-snapshot.json',
      fetchImpl = globalThis.fetch,
      allowSameOriginCandidatePath = false,
      baseHref = null,
      maxBytes,
      maxAgeMs,
      timeoutMs
    } = {}
  ) {
    this.mode = 'central';
    this.name = '中央去敏唯讀快照（Opt-in 單 GET）';
    this.candidateUrl = candidateUrl;
    this.baseSnapshotUrl = baseSnapshotUrl;
    this.fetchImpl = fetchImpl;
    this.allowSameOriginCandidatePath = allowSameOriginCandidatePath;
    this.baseHref = baseHref;
    this.maxBytes = maxBytes;
    this.maxAgeMs = maxAgeMs;
    this.timeoutMs = timeoutMs;
    this.lastAcceptedSnapshot = null;
    this.seenSnapshots = { byId: new Map(), lastObservedAtMs: null };
  }

  getBackoffUntilMs() {
    return 0;
  }

  async _loadBaseFallback() {
    try {
      const res = await this.fetchImpl(this.baseSnapshotUrl, { cache: 'default' });
      if (!res || !res.ok) return null;
      return sanitizePublicSnapshot(await res.json());
    } catch {
      return null;
    }
  }

  async fetchSnapshot(nowMs = Date.now()) {
    const centralRes = await fetchCentralStatusSnapshot({
      url: this.candidateUrl,
      fetchImpl: this.fetchImpl,
      nowMs,
      allowSameOriginCandidatePath: this.allowSameOriginCandidatePath,
      baseHref: this.baseHref,
      ...(this.maxBytes != null ? { maxBytes: this.maxBytes } : {}),
      ...(this.maxAgeMs != null ? { maxAgeMs: this.maxAgeMs } : {}),
      ...(this.timeoutMs != null ? { timeoutMs: this.timeoutMs } : {}),
      seenSnapshots: this.seenSnapshots
    });

    if (centralRes.ok && centralRes.payload) {
      const p = centralRes.payload;
      if (p.payload_id) {
        this.seenSnapshots.byId.set(p.payload_id, {
          observedAtMs: centralRes.observedAtMs,
          fingerprint: centralRes.fingerprint
        });
      }
      if (
        this.seenSnapshots.lastObservedAtMs === null ||
        centralRes.observedAtMs > this.seenSnapshots.lastObservedAtMs
      ) {
        this.seenSnapshots.lastObservedAtMs = centralRes.observedAtMs;
      }

      const base = this.lastAcceptedSnapshot || (await this._loadBaseFallback()) || {
        schemaVersion: 'tower-central-status/v1',
        isMock: false,
        dataMode: 'real',
        floors: [],
        tasks: [],
        auxiliarySeats: AUXILIARY_OFFICE_SEATS
      };

      const memberByFloor = new Map(p.members.map((m) => [m.floor, m]));
      const mon = p.monitor && typeof p.monitor === 'object' ? p.monitor : null;
      const floors = (Array.isArray(base.floors) && base.floors.length > 0 ? base.floors : p.members.map((m) => ({
        floor: m.floor,
        id: m.member_id,
        name: m.name,
        roomTitle: `${m.floor}F`,
        role: m.name,
        status: m.status,
        dataMode: 'real',
        ackStatus: 'NONE',
        quota: { status: 'unknown', isAvailable: false, usedPercent: null, remainingLabel: '未知', display: '未知' }
      }))).map((floor) => {
        const m = memberByFloor.get(floor.floor);
        if (!m) return floor;
        const isFresh6F = floor.floor === 6 && m.freshness === 'fresh' && m.observed_at;
        let dotMonitor = null;
        if (floor.floor === 6) {
          if (mon) {
            const isLivePatrol = mon.source_kind === 'live_patrol';
            const resultsArr = Array.isArray(mon.results) ? mon.results : [];
            const passCount = resultsArr.filter((r) => r?.verdict === 'PASS').length;
            const failCount = resultsArr.filter((r) => r?.verdict === 'FAIL').length;
            const notRunCount = resultsArr.filter((r) => r?.verdict === 'NOT RUN').length;
            // Construct cleanly from payload.monitor — NEVER inherit stale #8 fields!
            dotMonitor = {
              state: m.freshness === 'fresh' ? 'valid' : m.freshness === 'stale' ? 'stale' : 'missing',
              schema: mon.schema || 'tower-monitor/v1',
              sourceKind: mon.source_kind || 'unknown',
              sourceLabel: isLivePatrol
                ? `本次巡查資料（Issue #${mon.issue_number ?? '未知'}）`
                : mon.source_kind === 'historical_issue8'
                  ? '歷史證據（Issue #8）'
                  : '未知來源',
              issueNumber: mon.issue_number ?? null,
              commentId: mon.comment_id ?? null,
              commentUrl: mon.comment_url ?? null,
              taskId: mon.task_id ?? null,
              phase: mon.phase ?? null,
              agent: mon.agent ?? null,
              executionMode: mon.execution_mode || 'unknown',
              executionLabel:
                mon.execution_mode === 'auto_claimed_unverified'
                  ? '自報排程喚醒（未經第三方驗證、非 24 小時在線）'
                  : mon.execution_mode === 'manual_github'
                    ? '人工單次查核（非自動排程、非 24 小時在線）'
                    : '執行模式未知',
              trigger: mon.trigger ?? null,
              observedAt: mon.observed_at ?? null,
              submittedAt: mon.submitted_at ?? null,
              githubWrittenAt: mon.github_written_at ?? null,
              scope: mon.scope ?? null,
              verdict: mon.verdict || 'UNKNOWN',
              verdictScope: mon.verdict_scope ?? null,
              reviewStatus: mon.review_status || 'NOT RUN',
              continuousMonitoringStatus: 'NOT RUN',
              isOfflineSnapshot: m.freshness !== 'fresh',
              identityAttestation: 'shared_account_unverified_agent',
              identityNote: '共用 GitHub 帳號（momentxd-byte）；不得當作代理獨立身分證明',
              counts: { pass: passCount, fail: failCount, notRun: notRunCount },
              anomalies: Array.isArray(mon.anomalies) ? mon.anomalies : [],
              blockers: Array.isArray(mon.blockers) ? mon.blockers : [],
              results: resultsArr.map((r) => ({
                item: r.item,
                verdict: r.verdict,
                details: r.details ?? null,
                evidence: Array.isArray(r.evidence) ? r.evidence : []
              }))
            };
          } else {
            dotMonitor = {
              state: m.freshness === 'fresh' ? 'valid' : m.freshness === 'stale' ? 'stale' : 'missing',
              sourceKind: 'unknown',
              sourceLabel: '無完整 monitor 欄位（unknown）',
              issueNumber: null,
              commentId: m.source_id?.startsWith('comment:') ? Number(m.source_id.slice(8)) : null,
              commentUrl: m.source_url || null,
              observedAt: m.observed_at || null,
              submittedAt: null,
              githubWrittenAt: null,
              phase: null,
              scope: null,
              verdict: 'UNKNOWN',
              reviewStatus: 'NOT RUN',
              continuousMonitoringStatus: 'NOT RUN',
              results: []
            };
          }
        }
        return {
          ...floor,
          status: m.status,
          githubLastActivityAt: m.observed_at || null,
          lastActivityAt: m.observed_at || null,
          dataMode: m.freshness === 'historical' ? 'historical' : 'real',
          dataSource: {
            label: isFresh6F
              ? `中央快照 · ${mon?.issue_number ? `Issue #${mon.issue_number}` : m.source_id || 'unknown'}${mon?.comment_id ? ` Comment ${mon.comment_id}` : ''}`
              : m.source_id
                ? `中央快照（${m.freshness} · ${m.source_id}）`
                : `中央快照（${m.freshness}）`,
            type: isFresh6F ? 'live_github' : 'synced_snapshot',
            url: m.source_url || null,
            updatedAt: m.observed_at || null
          },
          dotMonitor
        };
      });

      const mappedTasks = Array.isArray(p.tasks)
        ? p.tasks.map((t) => {
            const issueNumMatch = typeof t.source_id === 'string' ? t.source_id.match(/^issue:(\d+)$/) : null;
            const issueNumber = issueNumMatch ? Number(issueNumMatch[1]) : null;
            const ack =
              t.ack_status === 'PASS'
                ? 'ACKED'
                : t.ack_status === 'PENDING'
                  ? 'PENDING_ACK'
                  : t.ack_status === 'FAIL'
                    ? 'EXPIRED'
                    : 'UNVERIFIED';
            const state =
              t.review_status === 'PASS' && t.done_status === 'PASS'
                ? 'completed'
                : t.done_status === 'FAIL' || t.review_status === 'FAIL'
                  ? 'error'
                  : t.done_status === 'PASS' || t.review_status === 'NOT RUN' || t.review_status === 'PENDING'
                    ? 'awaiting_review'
                    : t.ack_status === 'PENDING'
                      ? 'pending_ack'
                      : t.start_status === 'PASS'
                        ? 'working'
                        : 'no_data';
            return {
              id: t.task_id,
              title: t.title,
              ownerFloor: t.owner_floor ?? null,
              ownerName:
                floors.find((f) => f.floor === t.owner_floor)?.name ||
                (t.owner_floor != null ? `${t.owner_floor}F` : '未知'),
              state,
              ack,
              sha: t.full_sha ?? null,
              businessVerdict:
                t.done_status === 'PASS' || t.done_status === 'FAIL' || t.done_status === 'NOT RUN'
                  ? t.done_status
                  : 'UNKNOWN',
              independentReviewStatus:
                t.review_status === 'PASS' || t.review_status === 'FAIL' || t.review_status === 'NOT RUN'
                  ? t.review_status
                  : 'UNKNOWN',
              nextTaskReady: t.done_status === 'PASS' && t.review_status === 'PASS',
              isStale: Boolean(t.is_stale || t.freshness === 'stale'),
              latestDeliveredAt: t.observed_at ?? null,
              sourceUpdatedAt: t.observed_at ?? null,
              compatibilityNote: t.is_historical ? '歷史任務紀錄' : null,
              source: {
                issueNumber,
                url: t.source_url ?? null,
                label: t.source_id || 'unknown'
              }
            };
          })
        : [];

      const fetchedAtIso = new Date(nowMs).toISOString();
      const snapshot = {
        ...base,
        isMock: false,
        dataMode: 'real',
        sourceLabel: centralRes.isUnchanged
          ? '中央去敏唯讀快照（未異動／重讀）'
          : '中央去敏唯讀快照（單 GET）',
        syncedAt: p.observed_at,
        generatedAt: p.generated_at,
        auxiliarySeats: Array.isArray(base.auxiliarySeats) && base.auxiliarySeats.length > 0
          ? base.auxiliarySeats
          : AUXILIARY_OFFICE_SEATS,
        floors,
        tasks: mappedTasks,
        centralStatus: {
          ok: true,
          code: centralRes.code,
          freshness: centralRes.freshness,
          overallHealth: centralRes.overallHealth,
          isStale: centralRes.isStale,
          isPartial: centralRes.isPartial,
          isUnchanged: centralRes.isUnchanged,
          isNewPatrol: centralRes.isNewPatrol,
          payloadId: p.payload_id,
          observedAt: p.observed_at,
          requestsFired: centralRes.requestsFired,
          fallbackToRestAllowed: false
        },
        connection: {
          ...(base.connection || {}),
          liveConnected: !centralRes.isStale && !centralRes.isPartial,
          liveError: centralRes.isStale
            ? '中央快照已過期（不自動退回 10–12 次 REST GET）'
            : centralRes.isPartial
              ? '中央快照部分不完整'
              : null,
          sourceLabel: centralRes.isUnchanged
            ? '中央唯讀單 GET（未異動，非新巡查）'
            : '中央唯讀單 GET（零 GitHub REST）',
          fetchedAt: fetchedAtIso,
          syncedAt: p.observed_at,
          cacheFallback: centralRes.isStale,
          partialSync: centralRes.isPartial,
          staleIssueNumbers: Array.isArray(p.stale_issue_numbers) ? p.stale_issue_numbers : [],
          manualRefreshBlockedReason: null,
          rateLimit: {
            status: 'unknown',
            remainingLabel: '未知',
            limit: null,
            remaining: null,
            resetAt: null,
            display: '中央唯讀模式不呼叫 GitHub REST API',
            source: 'CentralStatusProvider（1 GET）',
            updatedAt: p.observed_at
          }
        }
      };
      this.lastAcceptedSnapshot = snapshot;
      return snapshot;
    }

    // Fail-closed degradation: keep prior accepted snapshot (if any) without silently falling back to GitHub REST
    const fallbackBase = this.lastAcceptedSnapshot || (await this._loadBaseFallback()) || {
      schemaVersion: 'tower-central-status/v1',
      isMock: false,
      dataMode: 'real',
      floors: [],
      tasks: [],
      auxiliarySeats: AUXILIARY_OFFICE_SEATS
    };
    const fetchedAtIso = new Date(nowMs).toISOString();
    return {
      ...fallbackBase,
      isMock: false,
      dataMode: 'real',
      sourceLabel: `中央去敏唯讀快照不可用（${centralRes.code}）`,
      centralStatus: {
        ok: false,
        code: centralRes.code,
        freshness: 'unknown',
        overallHealth: centralRes.overallHealth || 'unknown',
        isStale: centralRes.code === 'REPLAY_DETECTED',
        isPartial: false,
        isUnchanged: false,
        isNewPatrol: false,
        requestsFired: centralRes.requestsFired,
        fallbackToRestAllowed: false,
        reason: centralRes.reason || centralRes.code
      },
      connection: {
        ...(fallbackBase.connection || {}),
        liveConnected: false,
        cacheFallback: true,
        partialSync: true,
        liveError: centralRes.reason || `中央快照不可用（${centralRes.code}）`,
        sourceLabel: `中央唯讀降級（${centralRes.code} · 不退回 REST）`,
        fetchedAt: fetchedAtIso,
        manualRefreshBlockedReason: null
      }
    };
  }
}

export function createProviders() {
  return {
    real: new RealTowerProvider('./data/real-snapshot.json'),
    central: new CentralStatusProvider(DEFAULT_CENTRAL_RAW_CANDIDATE_URL),
    mock: new MockTowerProvider()
  };
}

export function createDefaultProvider() {
  return new MockTowerProvider();
}
