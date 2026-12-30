import { createMockSnapshot } from './mockData.js';
import { VALID_STATUSES, parseRelayV1Block } from './statusRules.js';
import { resolveRealAgentQuota, formatGitHubRateQuota } from './quotaRegistry.js';
import { assertPublicSafePayload } from './sanitizer.js';

export const GITHUB_REPO = 'momentxd-byte/ai-team-tower';
export const GITHUB_API_BASE = `https://api.github.com/repos/${GITHUB_REPO}`;

/**
 * Normalize a real telemetry snapshot by optionally hydrating live public GitHub API data
 * (commits, issues, tags, and response rate-limit headers) without any secrets or mock mixing.
 */
export function mergeLiveGitHubIntoRealSnapshot(baseSnapshot, liveBundle, fetchedAtIso) {
  const snapshot = structuredClone(baseSnapshot);
  snapshot.isMock = false;
  snapshot.dataMode = 'real';
  snapshot.generatedAt = fetchedAtIso;

  const { commits = [], issues = [], tags = [], rateLimit = null, liveConnected = false, liveError = null } = liveBundle;

  snapshot.connection = {
    liveConnected,
    liveError,
    sourceLabel: liveConnected
      ? `GitHub 公開 API 即時連線（${GITHUB_REPO}）`
      : `已驗證靜態真實快照（${baseSnapshot.syncedAt ? '已離線／降級回退' : '基準快照'}）`,
    fetchedAt: fetchedAtIso,
    syncedAt: baseSnapshot.syncedAt || fetchedAtIso,
    rateLimit: formatGitHubRateQuota(rateLimit)
  };

  // Preserve V0.1 tag evidence
  const v01Tag = tags.find((t) => t.name === 'v0.1.0');
  if (v01Tag) {
    snapshot.preservedRelease = {
      tag: v01Tag.name,
      sha: v01Tag.commit?.sha || baseSnapshot.preservedRelease?.sha || null,
      source: `GitHub Tags API (${GITHUB_REPO})`,
      updatedAt: fetchedAtIso
    };
  }

  // Hydrate 5F Antigravity from real latest commit on ai-team-tower
  const latestCommit = commits[0] || null;
  const f5 = snapshot.floors.find((f) => f.floor === 5);
  if (f5 && latestCommit) {
    const commitTime = latestCommit.commit?.committer?.date || latestCommit.commit?.author?.date || fetchedAtIso;
    const commitMsg = (latestCommit.commit?.message || '').split('\n')[0];
    f5.commitSha = latestCommit.sha;
    f5.lastHeartbeat = commitTime;
    f5.lastActivityAt = commitTime;
    f5.latestOutcome = `${commitMsg}（${latestCommit.sha.slice(0, 7)}）`;
    f5.dataSource = {
      label: `GitHub Commits API (${GITHUB_REPO})`,
      type: liveConnected ? 'live_github_api' : 'synced_snapshot',
      updatedAt: fetchedAtIso
    };
    if (f5.currentTask) {
      f5.currentTask.sha = latestCommit.sha;
      f5.currentTask.lastActivityAt = commitTime;
      f5.currentTask.source = f5.dataSource.label;
      f5.currentTask.updatedAt = fetchedAtIso;
    }
  }

  // Hydrate real GitHub Issues from ai-team-tower (exclude PRs)
  const realIssues = issues.filter((item) => !item.pull_request);
  const dynamicTasks = [];
  let latestRelayReview = null;

  for (const iss of realIssues) {
    const relay = parseRelayV1Block(iss.body || '');
    const isClosed = iss.state === 'closed';
    const taskState = isClosed
      ? 'completed'
      : relay && relay.receiver === 'chatgpt-external'
        ? 'blocked'
        : 'in_progress';

    const ackStatus = isClosed
      ? 'ACKED'
      : relay && relay.status === 'DISPATCHED'
        ? 'PENDING_ACK'
        : 'ACKED';

    const ownerFloor = relay && relay.receiver === 'chatgpt-external' ? 3 : 5;
    const ownerName = ownerFloor === 3 ? 'ChatGPT' : 'Antigravity';

    const taskRecord = {
      id: relay?.task_id || `GH-#${iss.number}`,
      title: iss.title,
      ownerFloor,
      ownerName,
      state: taskState,
      ack: ackStatus,
      progress: isClosed ? 100 : null,
      sha: latestCommit?.sha || snapshot.preservedRelease?.sha || null,
      deliverable: iss.html_url,
      blocker:
        !isClosed && relay && relay.receiver === 'chatgpt-external'
          ? '已依 ai-relay/v1 建立審查 Issue，等待 ChatGPT 授權與排程接收（未收到 ACK，不假設已接收）'
          : null,
      acceptance: isClosed ? 'PASS' : '待驗收',
      updatedAt: iss.updated_at || iss.created_at,
      source: `GitHub Issues API (${GITHUB_REPO} #${iss.number})`,
      sourceUpdatedAt: fetchedAtIso
    };
    dynamicTasks.push(taskRecord);

    if (relay && relay.receiver === 'chatgpt-external' && !latestRelayReview) {
      latestRelayReview = {
        issueNumber: iss.number,
        issueUrl: iss.html_url,
        issueState: iss.state,
        taskId: relay.task_id,
        nonce: relay.nonce,
        dispatchedAt: relay.created_at || iss.created_at,
        expiresAt: relay.expires_at,
        commentsCount: iss.comments || 0,
        ackStatus: isClosed ? 'ACKED' : 'PENDING_ACK'
      };
    }
  }

  // Hydrate 3F ChatGPT review office strictly from real relay review issue state
  const f3 = snapshot.floors.find((f) => f.floor === 3);
  if (f3 && latestRelayReview) {
    snapshot.p3ReviewHandoff = {
      ...latestRelayReview,
      source: `GitHub Issues API (${GITHUB_REPO} #${latestRelayReview.issueNumber})`,
      updatedAt: fetchedAtIso,
      blockerReason:
        latestRelayReview.issueState === 'open' && latestRelayReview.commentsCount === 0
          ? '已自動建立 ai-relay/v1 審查 Issue，但 ChatGPT 端尚未配置此 Repo 接收排程與授權，目前無 ACK 回覆（絕不假設已自動接收）'
          : null
    };

    if (latestRelayReview.issueState === 'open' && latestRelayReview.commentsCount === 0) {
      f3.status = 'blocked';
      f3.ackStatus = 'PENDING_ACK';
      f3.currentTask = {
        id: latestRelayReview.taskId,
        title: `V0.2 技術審查交接（Issue #${latestRelayReview.issueNumber}）`,
        progress: null,
        sha: latestCommit?.sha || null,
        startedAt: latestRelayReview.dispatchedAt,
        lastProgressAt: null
      };
      f3.blockerReason = snapshot.p3ReviewHandoff.blockerReason;
      f3.acceptanceResult = '待驗收';
      f3.dataSource = {
        label: `GitHub Issues API (${GITHUB_REPO} #${latestRelayReview.issueNumber})`,
        type: liveConnected ? 'live_github_api' : 'synced_snapshot',
        updatedAt: fetchedAtIso
      };
    }
  }

  // Combine live GitHub issues with sanitized historical milestone records (deduplicated by ID)
  const seenIds = new Set(dynamicTasks.map((t) => t.id));
  const historicalTasks = (baseSnapshot.tasks || []).filter((t) => !seenIds.has(t.id));
  snapshot.tasks = [...dynamicTasks, ...historicalTasks];

  // Refresh legal quotas on all floors so NO real-mode floor ever shows fabricated quota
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
  }

  assertPublicSafePayload(snapshot);
  return snapshot;
}

/**
 * RealTowerProvider (V0.2 Default):
 * Strictly real data ONLY — zero mock mixing, zero secrets in browser, graceful fallback.
 */
export class RealTowerProvider {
  constructor(snapshotUrl = './data/real-snapshot.json') {
    this.mode = 'real';
    this.name = '真實資料提供者（GitHub Public API + 脫敏基準快照）';
    this.snapshotUrl = snapshotUrl;
  }

  async fetchBaseSnapshot() {
    const res = await fetch(this.snapshotUrl, { cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`無法載入真實基準快照：HTTP ${res.status}`);
    }
    const json = await res.json();
    assertPublicSafePayload(json);
    return json;
  }

  async fetchLiveGitHub() {
    const headers = { Accept: 'application/vnd.github+json' };
    const [commitsRes, issuesRes, tagsRes] = await Promise.all([
      fetch(`${GITHUB_API_BASE}/commits?per_page=8`, { headers }),
      fetch(`${GITHUB_API_BASE}/issues?state=all&per_page=20`, { headers }),
      fetch(`${GITHUB_API_BASE}/tags?per_page=5`, { headers })
    ]);

    const limit = Number(commitsRes.headers.get('x-ratelimit-limit'));
    const remaining = Number(commitsRes.headers.get('x-ratelimit-remaining'));
    const resetEpoch = Number(commitsRes.headers.get('x-ratelimit-reset'));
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

    if (!commitsRes.ok || !issuesRes.ok) {
      return {
        liveConnected: false,
        liveError: `GitHub 公開 API 回應 HTTP ${commitsRes.status}/${issuesRes.status}（改用已驗證真實快照）`,
        rateLimit,
        commits: [],
        issues: [],
        tags: []
      };
    }

    const [commits, issues, tags] = await Promise.all([
      commitsRes.json(),
      issuesRes.json(),
      tagsRes.ok ? tagsRes.json() : Promise.resolve([])
    ]);

    return {
      liveConnected: true,
      liveError: null,
      rateLimit,
      commits: Array.isArray(commits) ? commits : [],
      issues: Array.isArray(issues) ? issues : [],
      tags: Array.isArray(tags) ? tags : []
    };
  }

  async fetchSnapshot(nowMs = Date.now()) {
    const fetchedAtIso = new Date(nowMs).toISOString();
    const base = await this.fetchBaseSnapshot();
    let liveBundle = {
      liveConnected: false,
      liveError: '離線或未執行即時連線',
      rateLimit: base.connection?.rateLimit || null,
      commits: [],
      issues: [],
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
      floor.lastActivityAt = floor.lastHeartbeat;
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
          floor.lastHeartbeat = null;
          floor.lastActivityAt = null;
          floor.workMinutesToday = null;
          floor.blockerReason = null;
          floor.acceptanceResult = '無資料';
        } else if (overrideStatus === 'idle') {
          floor.currentTask = null;
          floor.blockerReason = null;
          floor.lastHeartbeat = new Date(nowMs - 120000).toISOString();
          floor.lastActivityAt = floor.lastHeartbeat;
        } else if (overrideStatus === 'blocked') {
          floor.blockerReason = floor.blockerReason || '模擬展示：等待前置審查或資源解鎖';
          floor.lastHeartbeat = new Date(nowMs - 180000).toISOString();
          floor.lastActivityAt = floor.lastHeartbeat;
        } else if (overrideStatus === 'error') {
          floor.blockerReason = floor.blockerReason || '模擬展示：回報異常警示，需人工檢修';
          floor.lastHeartbeat = new Date(nowMs - 240000).toISOString();
          floor.lastActivityAt = floor.lastHeartbeat;
        } else if (overrideStatus === 'working') {
          floor.blockerReason = null;
          floor.lastHeartbeat = new Date(nowMs - 60000).toISOString();
          floor.lastActivityAt = floor.lastHeartbeat;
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
      throw new Error('尚未設定真實資料端點（v1/v2 Fail-Closed，不偽造即時資料）');
    }
    const res = await fetch(this.endpointUrl, { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) throw new Error(`遠端端點回應異常：HTTP ${res.status}`);
    const data = await res.json();
    assertPublicSafePayload(data);
    return { ...data, isMock: false, dataMode: 'real' };
  }
}

export function createProviders() {
  return {
    real: new RealTowerProvider('./data/real-snapshot.json'),
    mock: new MockTowerProvider()
  };
}

// Keep V0.1 export for full backward compatibility
export function createDefaultProvider() {
  return new MockTowerProvider();
}
