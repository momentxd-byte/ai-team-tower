/**
 * Pure deterministic status & honesty rules for AI Team Tower.
 * Core principle:
 * - Idle (standby) is NOT slacking.
 * - No data MUST NOT fabricate progress, heartbeats, or quota.
 * - Suspected stall is ONLY flagged when an active task exists yet shows no progress beyond threshold.
 */

export const VALID_STATUSES = Object.freeze([
  'working',
  'idle',
  'blocked',
  'error',
  'no_data'
]);

export const STATUS_META = Object.freeze({
  working: {
    label: '工作中',
    shortLabel: '運作中',
    activityDesc: '正在電腦前專注作業',
    tone: 'ok'
  },
  idle: {
    label: '待命中',
    shortLabel: '待命',
    activityDesc: '正常待命（休息／走動）',
    tone: 'idle'
  },
  blocked: {
    label: '阻塞中',
    shortLabel: '阻塞',
    activityDesc: '等待前置條件或外部依賴',
    tone: 'warn'
  },
  error: {
    label: '異常',
    shortLabel: '異常',
    activityDesc: '發生執行異常，需要檢修',
    tone: 'danger'
  },
  no_data: {
    label: '無資料',
    shortLabel: '無資料',
    activityDesc: '尚未收到遠端回報資料',
    tone: 'muted'
  }
});

export const STALL_THRESHOLD_MINUTES = 30;

/**
 * Evaluate whether an agent is genuinely suspected of stalling.
 * Never flags standby/idle without task or no_data agents as stalled.
 */
export function evaluateStallStatus(agent, nowMs = Date.now()) {
  if (!agent || agent.status === 'no_data') {
    return {
      isStalled: false,
      code: 'NO_DATA',
      reason: '尚未串接或尚無回報資料，不推估進度'
    };
  }

  if (agent.status === 'idle' && !agent.currentTask) {
    return {
      isStalled: false,
      code: 'NORMAL_STANDBY',
      reason: '目前無指派任務，屬正常待命（非偷懶）'
    };
  }

  if (agent.status === 'blocked') {
    return {
      isStalled: false,
      code: 'BLOCKED_DECLARED',
      reason: agent.blockerReason || '已明確回報阻塞原因，非無故停滯'
    };
  }

  const hasTask = Boolean(agent.currentTask && agent.currentTask.id);
  const progressAtMs = agent.currentTask?.lastProgressAt
    ? Date.parse(agent.currentTask.lastProgressAt)
    : null;

  if (hasTask && Number.isFinite(progressAtMs)) {
    const minutesWithoutProgress = Math.max(0, Math.floor((nowMs - progressAtMs) / 60000));
    const isComplete = typeof agent.currentTask.progress === 'number' && agent.currentTask.progress >= 100;
    if (!isComplete && minutesWithoutProgress >= STALL_THRESHOLD_MINUTES) {
      return {
        isStalled: true,
        code: 'SUSPECTED_STALL',
        minutesWithoutProgress,
        reason: `有進行中任務，但已逾 ${minutesWithoutProgress} 分鐘未回報新進度`
      };
    }
  }

  if (agent.status === 'error') {
    return {
      isStalled: false,
      code: 'ERROR_STATE',
      reason: agent.blockerReason || '處於異常狀態，待排除'
    };
  }

  return {
    isStalled: false,
    code: 'HEALTHY',
    reason: '任務進展正常'
  };
}

/**
 * Format relative elapsed time cleanly in Traditional Chinese without fabricating missing values.
 */
export function formatRelativeTime(isoString, nowMs = Date.now()) {
  if (!isoString) return '無紀錄';
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return '格式無效';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分鐘前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小時 ${diffMin % 60} 分前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}

/**
 * Format working minutes cleanly; null/undefined returns honest em-dash.
 */
export function formatDurationMinutes(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) {
    return '—';
  }
  const hrs = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  if (hrs === 0) return `${mins} 分`;
  return `${hrs} 時 ${mins} 分`;
}

/**
 * Compute rooftop & overview statistics strictly from current floor states.
 */
export function computeTowerSummary(floors, tasks = [], nowMs = Date.now()) {
  const counts = {
    totalSeats: floors.length,
    working: 0,
    idle: 0,
    blocked: 0,
    error: 0,
    no_data: 0,
    stalled: 0
  };

  const alerts = [];

  for (const floor of floors) {
    if (Object.prototype.hasOwnProperty.call(counts, floor.status)) {
      counts[floor.status] += 1;
    }
    const stall = evaluateStallStatus(floor, nowMs);
    if (stall.isStalled) {
      counts.stalled += 1;
    }
    if (floor.status === 'error') {
      alerts.push({
        severity: 'error',
        floorNumber: floor.floor,
        agentName: floor.name,
        title: `${floor.floor}F ${floor.name} 發生異常`,
        detail: floor.blockerReason || '未提供異常詳情'
      });
    } else if (floor.status === 'blocked') {
      alerts.push({
        severity: 'blocked',
        floorNumber: floor.floor,
        agentName: floor.name,
        title: `${floor.floor}F ${floor.name} 阻塞中`,
        detail: floor.blockerReason || '等待依賴解除'
      });
    }
    if (stall.isStalled) {
      alerts.push({
        severity: 'stalled',
        floorNumber: floor.floor,
        agentName: floor.name,
        title: `${floor.floor}F ${floor.name} 疑似停滯`,
        detail: stall.reason
      });
    }
  }

  const completedToday = tasks.filter((t) => t.state === 'completed').length;
  const activeTasks = tasks.filter((t) => t.state === 'in_progress' || t.state === 'blocked' || t.state === 'error').length;

  return {
    counts,
    completedToday,
    activeTasks,
    alertCount: alerts.length,
    alerts
  };
}
