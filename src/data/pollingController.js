/**
 * V0.3.3 Adaptive Foreground Auto-Sync, Quota/Reset Pacing, 403/429 Backoff & Manual Refresh Guard.
 * Rules:
 * - Foreground (visible) + Real Mode: default 60s refresh interval when quota is ample.
 * - Dynamically adapts interval based on BOTH remaining GitHub API quota AND `resetAt` window.
 * - Enforces 403/429 backoff (honoring `Retry-After` / `X-RateLimit-Reset` / exponential backoff).
 * - Immediately stops polling when app moves to background (`document.hidden === true`) or Mock Mode.
 * - Preserves manual refresh button, while strictly preventing manual refresh from bypassing
 *   403/429 backoff, low-quota guard, or minimum cooldown limits.
 */

export const BASE_POLL_INTERVAL_MS = 60_000;
export const THROTTLED_MEDIUM_MS = 180_000;
export const THROTTLED_LOW_MS = 300_000;
export const MAX_ADAPTIVE_POLL_MS = 1_800_000; // 30 min cap when stretching to reset
export const MANUAL_REFRESH_COOLDOWN_MS = 15_000; // 15s cooldown between manual refreshes
export const MIN_LIVE_FETCH_GAP_MS = 10_000; // 10s fresh cache window after any live fetch
export const BASE_BACKOFF_MS = 60_000; // 60s initial backoff for 403/429 without Retry-After
export const MAX_BACKOFF_MS = 1_800_000; // 30 min max exponential backoff

/**
 * Parse HTTP `Retry-After` header (either integer seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(retryAfterHeader, nowMs = Date.now()) {
  if (retryAfterHeader === null || retryAfterHeader === undefined) return null;
  const raw = String(retryAfterHeader).trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const sec = Number(raw);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(sec * 1000, 3_600_000);
    }
    return null;
  }

  const targetMs = Date.parse(raw);
  if (Number.isFinite(targetMs) && targetMs > nowMs) {
    return Math.min(targetMs - nowMs, 3_600_000);
  }
  return null;
}

/**
 * Compute backoff deadline (epoch ms) on HTTP 403 / 429 responses.
 */
export function computeBackoffUntilMs({
  status,
  retryAfterHeader = null,
  rateLimit = null,
  consecutiveErrors = 1,
  nowMs = Date.now()
}) {
  const retryMs = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (retryMs !== null) {
    return nowMs + Math.max(retryMs, 15_000);
  }

  const remaining = typeof rateLimit?.remaining === 'number' ? rateLimit.remaining : null;
  const resetAt = typeof rateLimit?.resetAt === 'number' ? rateLimit.resetAt : null;
  if (remaining !== null && remaining <= 2 && resetAt && resetAt > nowMs) {
    return nowMs + Math.min(resetAt - nowMs + 5_000, 3_600_000);
  }

  const expFactor = Math.pow(2, Math.max(0, Math.min(consecutiveErrors - 1, 5)));
  const expMs = Math.min(BASE_BACKOFF_MS * expFactor, MAX_BACKOFF_MS);
  if (status === 429 || status === 403) {
    return nowMs + expMs;
  }
  return nowMs + BASE_BACKOFF_MS;
}

/**
 * Pure deterministic guard for manual refresh:
 * Preserves manual refresh while ensuring it can NEVER bypass 403/429 backoff,
 * low-quota pause (`remaining <= 2` before reset), or anti-spam cooldowns.
 */
export function evaluateManualRefreshGuard({
  nowMs = Date.now(),
  lastLiveFetchMs = 0,
  lastManualRefreshMs = 0,
  backoffUntilMs = 0,
  rateLimit = null,
  minManualCooldownMs = MANUAL_REFRESH_COOLDOWN_MS,
  minLiveGapMs = MIN_LIVE_FETCH_GAP_MS
} = {}) {
  if (backoffUntilMs && backoffUntilMs > nowMs) {
    const waitSec = Math.max(1, Math.ceil((backoffUntilMs - nowMs) / 1000));
    const waitMin = Math.ceil(waitSec / 60);
    return {
      allowed: false,
      reason: 'backoff_403_429',
      waitMs: backoffUntilMs - nowMs,
      message: `API 403/429 退避保護中（約 ${waitMin} 分後解除），手動重整不可繞過限制，顯示快取資料`
    };
  }

  const remaining = typeof rateLimit?.remaining === 'number' ? rateLimit.remaining : null;
  const resetAt = typeof rateLimit?.resetAt === 'number' ? rateLimit.resetAt : null;
  if (remaining !== null && remaining <= 2 && (!resetAt || resetAt > nowMs)) {
    const waitMs = resetAt && resetAt > nowMs ? resetAt - nowMs + 5_000 : 600_000;
    const waitMin = Math.max(1, Math.ceil(waitMs / 60_000));
    return {
      allowed: false,
      reason: 'rate_limit_guard',
      waitMs,
      message: `GitHub API 額度保護暫停（剩餘 ${remaining}，約 ${waitMin} 分後重置），手動重整不可繞過限制`
    };
  }

  if (lastManualRefreshMs > 0 && nowMs - lastManualRefreshMs < minManualCooldownMs) {
    const waitMs = minManualCooldownMs - (nowMs - lastManualRefreshMs);
    const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
    return {
      allowed: false,
      reason: 'manual_cooldown',
      waitMs,
      message: `手動重整冷卻保護中（${waitSec} 秒後可再次請求），目前顯示快取資料`
    };
  }

  if (lastLiveFetchMs > 0 && nowMs - lastLiveFetchMs < minLiveGapMs) {
    const waitMs = minLiveGapMs - (nowMs - lastLiveFetchMs);
    const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
    return {
      allowed: false,
      reason: 'fresh_cache_window',
      waitMs,
      message: `快取仍於新鮮期內（${waitSec} 秒後可重驗），已節省 GitHub API 額度`
    };
  }

  return {
    allowed: true,
    reason: 'allowed',
    waitMs: 0,
    message: null
  };
}

/**
 * Pure deterministic calculation of next poll interval and human-readable status,
 * adapting to BOTH remaining GitHub API quota AND `resetAt` window, plus 403/429 backoff.
 */
export function computeAdaptivePollPlan(rateLimit, isVisible, dataMode, nowMs = Date.now(), options = {}) {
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

  const backoffUntilMs = typeof options?.backoffUntilMs === 'number' ? options.backoffUntilMs : 0;
  if (backoffUntilMs > nowMs) {
    const waitMs = Math.min(backoffUntilMs - nowMs, 3_600_000);
    const waitMin = Math.max(1, Math.ceil(waitMs / 60_000));
    return {
      intervalMs: waitMs,
      paused: true,
      reason: 'backoff_403_429',
      backoffUntilMs,
      label: `API 403/429 退避暫停（約 ${waitMin} 分後恢復）`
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
  const timeToResetMs = resetAt && resetAt > nowMs ? resetAt - nowMs : 0;
  const resetPacedMs =
    remaining !== null && remaining > 0 && timeToResetMs > 0
      ? Math.min(MAX_ADAPTIVE_POLL_MS, Math.ceil(timeToResetMs / remaining))
      : 0;

  if ((remaining !== null && remaining < 10) || ratio < 0.15) {
    const intervalMs = Math.max(THROTTLED_LOW_MS, resetPacedMs);
    const sec = Math.round(intervalMs / 1000);
    return {
      intervalMs,
      paused: false,
      reason: 'throttled_low',
      label: `低額度節流（每 ${sec} 秒，依重置時間自適應）`
    };
  }

  if ((remaining !== null && remaining < 20) || ratio < 0.35) {
    const intervalMs = Math.max(THROTTLED_MEDIUM_MS, resetPacedMs);
    const sec = Math.round(intervalMs / 1000);
    return {
      intervalMs,
      paused: false,
      reason: 'throttled_medium',
      label: `額度節流中（每 ${sec} 秒）`
    };
  }

  if (resetPacedMs > BASE_POLL_INTERVAL_MS) {
    const sec = Math.round(resetPacedMs / 1000);
    return {
      intervalMs: resetPacedMs,
      paused: false,
      reason: 'throttled_reset_paced',
      label: `依重置時間節流（每 ${sec} 秒）`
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

  schedule({ rateLimit, isVisible, dataMode, backoffUntilMs = 0, nowMs = Date.now() }) {
    this.stop();
    const plan = computeAdaptivePollPlan(rateLimit, isVisible, dataMode, nowMs, { backoffUntilMs });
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
    const effectiveGap = Math.max(minElapsedMs, this.currentPlan?.intervalMs || BASE_POLL_INTERVAL_MS);
    return nowMs - this.lastRunMs >= effectiveGap;
  }
}
