/**
 * P1: Adaptive Foreground Auto-Sync & Rate-Limit Throttling Controller.
 * Rules:
 * - Foreground (visible) + Real Mode: default 60s refresh interval.
 * - Automatically throttles interval based on remaining GitHub API quota.
 * - Immediately stops polling when app moves to background (`document.hidden === true`) or Mock Mode.
 * - Preserves manual refresh at all times.
 */

export const BASE_POLL_INTERVAL_MS = 60_000;
export const THROTTLED_MEDIUM_MS = 180_000;
export const THROTTLED_LOW_MS = 300_000;

/**
 * Pure deterministic calculation of next poll interval and human-readable status.
 */
export function computeAdaptivePollPlan(rateLimit, isVisible, dataMode, nowMs = Date.now()) {
  if (!isVisible) {
    return {
      intervalMs: null,
      paused: true,
      reason: 'background',
      label: '背景已暫停輪詢'
    };
  }

  if (dataMode !== 'real') {
    return {
      intervalMs: null,
      paused: true,
      reason: 'mock_mode',
      label: '模擬模式（不輪詢外部 API）'
    };
  }

  const remaining = typeof rateLimit?.remaining === 'number' ? rateLimit.remaining : null;
  const limit = typeof rateLimit?.limit === 'number' ? rateLimit.limit : null;
  const resetAt = typeof rateLimit?.resetAt === 'number' ? rateLimit.resetAt : null;

  if (remaining !== null && remaining <= 2) {
    const waitMs = resetAt && resetAt > nowMs ? Math.min(resetAt - nowMs + 5000, 3_600_000) : 600_000;
    const waitMin = Math.max(1, Math.ceil(waitMs / 60_000));
    return {
      intervalMs: waitMs,
      paused: true,
      reason: 'rate_limit_guard',
      label: `額度保護暫停（約 ${waitMin} 分後恢復）`
    };
  }

  const ratio = remaining !== null && limit && limit > 0 ? remaining / limit : 1;

  if ((remaining !== null && remaining < 10) || ratio < 0.15) {
    return {
      intervalMs: THROTTLED_LOW_MS,
      paused: false,
      reason: 'throttled_low',
      label: '低額度節流（每 300 秒）'
    };
  }

  if ((remaining !== null && remaining < 20) || ratio < 0.35) {
    return {
      intervalMs: THROTTLED_MEDIUM_MS,
      paused: false,
      reason: 'throttled_medium',
      label: '額度節流中（每 180 秒）'
    };
  }

  return {
    intervalMs: BASE_POLL_INTERVAL_MS,
    paused: false,
    reason: 'normal_60s',
    label: '前景自動同步（每 60 秒）'
  };
}

export class ForegroundPollingController {
  constructor({ onTick, onPlanChange }) {
    this.onTick = onTick;
    this.onPlanChange = onPlanChange;
    this.timerId = null;
    this.lastRunMs = 0;
    this.currentPlan = {
      intervalMs: BASE_POLL_INTERVAL_MS,
      paused: false,
      reason: 'normal_60s',
      label: '前景自動同步（每 60 秒）'
    };
  }

  stop() {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  markSynced(nowMs = Date.now()) {
    this.lastRunMs = nowMs;
  }

  schedule({ rateLimit, isVisible, dataMode, nowMs = Date.now() }) {
    this.stop();
    const plan = computeAdaptivePollPlan(rateLimit, isVisible, dataMode, nowMs);
    this.currentPlan = plan;
    if (this.onPlanChange) this.onPlanChange(plan);

    if (plan.intervalMs === null) {
      return plan;
    }

    this.timerId = setTimeout(async () => {
      this.timerId = null;
      await this.onTick();
    }, plan.intervalMs);

    return plan;
  }

  shouldRefreshOnResume(nowMs = Date.now(), minElapsedMs = BASE_POLL_INTERVAL_MS) {
    return nowMs - this.lastRunMs >= minElapsedMs;
  }
}
