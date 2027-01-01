/**
 * Pure deterministic status, ACK, and honesty rules for AI Team Tower (V0.1 – V0.3.2).
 * Core principles:
 * - Idle (standby) is NOT slacking.
 * - Un-ACKed tasks are strictly "等待接收" (pending_ack), NEVER "執行中" or falsely stalled.
 * - Suspected stall is ONLY flagged when an ACKed active incomplete task lacks credible
 *   post-ACK activity for THIS task >= 30 minutes (never carrying over prior task timestamps).
 * - No data / unknown MUST NOT fabricate progress, heartbeats, work hours, or quota.
 * - Real mode and Mock mode are strictly segregated and never mixed.
 */

export const VALID_STATUSES = Object.freeze([
  'working',
  'idle',
  'acked',
  'awaiting_approval',
  'awaiting_review',
  'pending_ack',
  'blocked',
  'error',
  'no_data'
]);

export const STATUS_META = Object.freeze({
  working: {
    label: '執行中',
    shortLabel: '執行中',
    activityDesc: '已驗證業務 START 證據，正在電腦前作業',
    tone: 'ok'
  },
  idle: {
    label: '正常待命',
    shortLabel: '待命',
    activityDesc: '正常待命（休息／走動）',
    tone: 'idle'
  },
  acked: {
    label: '已接收',
    shortLabel: '已接收',
    activityDesc: '已收到可信 ACK，尚未回報業務 START 證據（非執行中、非完成）',
    tone: 'idle'
  },
  awaiting_approval: {
    label: '等待批准',
    shortLabel: '待批准',
    activityDesc: '等待老闆或協調窗口正式授權批准（非故障）',
    tone: 'warn'
  },
  awaiting_review: {
    label: '待獨立審查',
    shortLabel: '待審查',
    activityDesc: '已完成作者交付，等待獨立審查／監控核對（非阻塞、非故障）',
    tone: 'idle'
  },
  pending_ack: {
    label: '等待接收',
    shortLabel: '待接收',
    activityDesc: '已派工，等待代理可信 ACK 回覆（非阻塞、非故障、非停滯）',
    tone: 'idle'
  },
  blocked: {
    label: '阻塞中',
    shortLabel: '阻塞',
    activityDesc: '等待前置條件、授權或外部排程',
    tone: 'warn'
  },
  error: {
    label: '異常',
    shortLabel: '異常',
    activityDesc: '發生執行異常，需要檢修',
    tone: 'danger'
  },
  no_data: {
    label: '未知',
    shortLabel: '未知',
    activityDesc: '尚未串接或無回報資料',
    tone: 'muted'
  }
});

export const ACK_META = Object.freeze({
  ACKED: { label: '已 ACK', tone: 'ok' },
  PENDING_ACK: { label: '等待接收（未 ACK）', tone: 'warn' },
  EXPIRED: { label: '已逾期', tone: 'danger' },
  UNVERIFIED: { label: '未驗證', tone: 'warn' },
  NONE: { label: '無需 ACK', tone: 'muted' }
});

export const STALL_THRESHOLD_MINUTES = 30;

/**
 * Evaluate whether an agent is genuinely suspected of stalling.
 * V0.3.3 guarantees:
 * - Never flags standby/idle without task, waiting reception (`pending_ack`), delivered candidates
 *   awaiting review (`awaiting_review`), declared blockers, or `no_data` as stalled.
 * - When `currentTask.ackedAt` is present, stall timing is anchored strictly to credible post-ACK
 *   activity for THIS task (`>= ackedAt`); stale timestamps carried over from a previous task are ignored.
 */
export function evaluateStallStatus(agent, nowMs = Date.now()) {
  if (!agent || agent.status === 'no_data') {
    return {
      isStalled: false,
      code: 'NO_DATA',
      reason: '尚未串接或尚無回報資料，不推估進度或工時'
    };
  }

  if (agent.status === 'idle' && !agent.currentTask) {
    return {
      isStalled: false,
      code: 'NORMAL_STANDBY',
      reason: '目前無指派任務，屬正常待命（非偷懶）'
    };
  }

  // V0.3.3: Un-ACKed task is strictly waiting for reception, NEVER running, blocked fault, or stalled
  const isPendingAck =
    agent.status === 'pending_ack' ||
    agent.ackStatus === 'PENDING_ACK' ||
    agent.currentTask?.ack === 'PENDING_ACK';
  if (isPendingAck) {
    return {
      isStalled: false,
      code: 'PENDING_RECEPTION',
      reason: '任務尚未收到可信 ACK，屬「等待接收」狀態（非執行中、非阻塞故障、不計入停滯）'
    };
  }

  // P0 Workbench: Awaiting explicit approval is not stalled and not a fault
  if (agent.status === 'awaiting_approval' || agent.currentTask?.state === 'awaiting_approval') {
    return {
      isStalled: false,
      code: 'AWAITING_APPROVAL',
      reason: '任務等待老闆或協調窗口正式批准（非阻塞故障、不計入停滯）'
    };
  }

  // P0 Workbench: ACK alone without business START evidence is distinct from working (`in_progress`)
  if (agent.status === 'acked' || agent.currentTask?.state === 'acked') {
    return {
      isStalled: false,
      code: 'ACKED_AWAITING_START',
      reason: '已收到可信 ACK，尚未回報業務 START 證據（非執行中、非故障）'
    };
  }

  // V0.3.3: Delivered candidate awaiting independent review/monitoring is NOT running, NOT blocked fault, and NOT stalled
  if (
    agent.status === 'awaiting_review' ||
    agent.currentTask?.state === 'awaiting_review' ||
    agent.reviewPending === true
  ) {
    return {
      isStalled: false,
      code: 'AWAITING_REVIEW',
      reason: '作者已交付最新候選版本，目前等待獨立審查／監控核對（非執行中、非阻塞故障、不計入停滯）'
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
  if (hasTask) {
    const isComplete =
      typeof agent.currentTask.progress === 'number' && agent.currentTask.progress >= 100;

    const ackedAtMs = agent.currentTask?.ackedAt ? Date.parse(agent.currentTask.ackedAt) : NaN;
    const verifiedAtMs = agent.currentTask?.verifiedActivityAt
      ? Date.parse(agent.currentTask.verifiedActivityAt)
      : NaN;
    const progressAtMs = agent.currentTask?.lastProgressAt
      ? Date.parse(agent.currentTask.lastProgressAt)
      : NaN;

    let anchorMs = NaN;
    if (Number.isFinite(ackedAtMs)) {
      // Strictly ignore any stale timestamp predating this task's ACK (prevents prior-task carryover)
      anchorMs = ackedAtMs;
      if (Number.isFinite(verifiedAtMs) && verifiedAtMs >= ackedAtMs && verifiedAtMs > anchorMs) {
        anchorMs = verifiedAtMs;
      }
      if (Number.isFinite(progressAtMs) && progressAtMs >= ackedAtMs && progressAtMs > anchorMs) {
        anchorMs = progressAtMs;
      }
    } else if (Number.isFinite(verifiedAtMs)) {
      anchorMs = verifiedAtMs;
    } else if (Number.isFinite(progressAtMs)) {
      anchorMs = progressAtMs;
    }

    if (!isComplete && Number.isFinite(anchorMs)) {
      const minutesWithoutProgress = Math.max(0, Math.floor((nowMs - anchorMs) / 60000));
      if (minutesWithoutProgress >= STALL_THRESHOLD_MINUTES) {
        return {
          isStalled: true,
          code: 'SUSPECTED_STALL',
          minutesWithoutProgress,
          anchorIso: new Date(anchorMs).toISOString(),
          reason: `本任務已接收，但已逾 ${minutesWithoutProgress} 分鐘未回報新進度`
        };
      }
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
 * Format ISO timestamp to concise Taipei (+08:00) readable string.
 */
export function formatTimestampTpe(isoString) {
  if (!isoString) return '未知';
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return '無效時間';
  try {
    return new Intl.DateTimeFormat('zh-TW', {
      timeZone: 'Asia/Taipei',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(new Date(ts));
  } catch {
    return isoString;
  }
}

export function formatShortSha(sha) {
  if (!sha || typeof sha !== 'string') return '無';
  return sha.slice(0, 7);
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
 * Parse standardized `<!-- AI-RELAY-V1 -->` JSON block from a GitHub Issue or Comment body.
 */
export function parseRelayV1Block(markdownText) {
  if (!markdownText || typeof markdownText !== 'string') return null;
  const match = markdownText.match(
    /<!--\s*AI-RELAY-V1\s*-->[\s\S]*?```json\s*(\{[\s\S]*?\})\s*```[\s\S]*?<!--\s*\/AI-RELAY-V1\s*-->/
  );
  if (!match) return null;
  try {
    const obj = JSON.parse(match[1]);
    if (!obj || typeof obj !== 'object' || !obj.task_id) return null;
    return obj;
  } catch {
    return null;
  }
}

/**
 * Compute rooftop & overview statistics strictly from current floor states.
 * V0.3.3:
 * - Only genuinely verified `completed` tasks count in `completedToday`;
 *   historical `expired` / `superseded` / `closed_unverified` / `incompatible_legacy` are excluded from active/completed inflation.
 * - Waiting reception (`pending_ack`) and awaiting independent review (`awaiting_review`) are counted and surfaced
 *   independently in `counts.pending_ack`, `counts.awaiting_review`, and `waitingNotices` (NEVER severity `blocked`,
 *   NEVER counted in `counts.blocked` or fault `alerts` / `alertCount`).
 */
export function computeTowerSummary(floors, tasks = [], nowMs = Date.now()) {
  const counts = {
    totalSeats: floors.length,
    working: 0,
    idle: 0,
    acked: 0,
    awaiting_approval: 0,
    awaiting_review: 0,
    pending_ack: 0,
    blocked: 0,
    error: 0,
    no_data: 0,
    stalled: 0
  };

  const alerts = [];
  const waitingNotices = [];

  for (const floor of floors) {
    const isPendingAck =
      floor.status === 'pending_ack' ||
      (floor.status === 'blocked' &&
        (floor.ackStatus === 'PENDING_ACK' || floor.currentTask?.ack === 'PENDING_ACK'));
    const isAwaitingApproval = floor.status === 'awaiting_approval';
    const isAcked = floor.status === 'acked';
    const isAwaitingReview =
      !isPendingAck &&
      !isAwaitingApproval &&
      !isAcked &&
      (floor.status === 'awaiting_review' ||
        (floor.status === 'blocked' &&
          (floor.currentTask?.state === 'awaiting_review' || floor.reviewPending === true)));

    if (isAwaitingReview) {
      counts.awaiting_review += 1;
    } else if (isAwaitingApproval) {
      counts.awaiting_approval += 1;
    } else if (isAcked) {
      counts.acked += 1;
    } else if (isPendingAck) {
      counts.pending_ack += 1;
    } else if (Object.prototype.hasOwnProperty.call(counts, floor.status)) {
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
    } else if (isAwaitingApproval) {
      waitingNotices.push({
        severity: 'awaiting_approval',
        floorNumber: floor.floor,
        agentName: floor.name,
        title: `${floor.floor}F ${floor.name} 等待批准`,
        detail: floor.blockerReason || '等待老闆或協調窗口正式授權批准（非故障）'
      });
    } else if (isAcked) {
      waitingNotices.push({
        severity: 'acked',
        floorNumber: floor.floor,
        agentName: floor.name,
        title: `${floor.floor}F ${floor.name} 已接收（待業務 START）`,
        detail: floor.blockerReason || '已送出可信 ACK，尚未回報業務 START 證據（非執行中、非故障）'
      });
    } else if (isAwaitingReview) {
      waitingNotices.push({
        severity: 'awaiting_review',
        floorNumber: floor.floor,
        agentName: floor.name,
        title: `${floor.floor}F ${floor.name} 待獨立審查`,
        detail: floor.blockerReason || '作者已交付候選版本，待獨立審查／監控核對（非阻塞、非執行中）'
      });
    } else if (isPendingAck) {
      waitingNotices.push({
        severity: 'pending_ack',
        floorNumber: floor.floor,
        agentName: floor.name,
        title: `${floor.floor}F ${floor.name} 等待接收（未 ACK）`,
        detail: floor.blockerReason || '已派工，等待代理可信 ACK 回覆（非阻塞、非停滯）'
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
  const activeTasks = tasks.filter(
    (t) =>
      t.state === 'in_progress' ||
      t.state === 'acked' ||
      t.state === 'awaiting_approval' ||
      t.state === 'pending_ack' ||
      t.state === 'awaiting_review' ||
      t.state === 'blocked' ||
      t.state === 'error'
  ).length;

  return {
    counts,
    completedToday,
    activeTasks,
    alertCount: alerts.length,
    alerts,
    waitingCount: waitingNotices.length,
    waitingNotices
  };
}
