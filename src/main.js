import { createProviders } from './data/provider.js';
import { computeTowerSummary, formatTimestampTpe } from './data/statusRules.js';
import { ForegroundPollingController } from './data/pollingController.js';
import { createTowerSceneAdapter } from './renderers/sceneAdapter.js';
import { renderFloorDetailSheet, renderPwaInfoSheet } from './components/floorModal.js';
import { renderTasksView, renderMonitorView, renderPerformanceView } from './components/views.js';

const APP_VERSION = '0.3.4';
const THEME_KEY = 'ai-team-tower-theme';
const MODE_KEY = 'ai-team-tower-data-mode';
const SW_UPDATE_MIN_INTERVAL_MS = 5 * 60_000;

const providers = createProviders();
const sceneAdapter = createTowerSceneAdapter('2.5d');

function isCentralOptInEnabled() {
  try {
    return new URLSearchParams(window.location.search).get('central') === '1';
  } catch {
    return false;
  }
}

const state = {
  tab: 'tower',
  theme: getInitialTheme(),
  dataMode: getInitialDataMode(), // 'real' | 'mock' (strictly isolated, never mixed)
  centralOptIn: isCentralOptInEnabled(),
  selectedFloor: 5,
  statusFilter: 'all',
  taskFilter: 'all',
  simFloor: 4,
  simStatus: 'working',
  snapshot: null,
  summary: null,
  loading: false,
  sheetMode: null, // 'floor' | 'pwa' | null
  sheetFloor: null,
  deferredInstallPrompt: null,
  swRegistration: null,
  swWaiting: null,
  swStatus: '離線快取初始化中',
  lastSwCheckMs: 0,
  pollPlan: {
    intervalMs: 60_000,
    paused: false,
    reason: 'normal_60s',
    label: '前景自動同步（每 60 秒）'
  }
};

const poller = new ForegroundPollingController({
  onTick: async () => {
    if (!document.hidden && state.dataMode === 'real') {
      await refreshData({ silent: true, manual: false });
    }
  },
  onPlanChange: (plan) => {
    state.pollPlan = plan;
    syncModeChrome();
  }
});

function getInitialTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore storage restriction
  }
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

function getInitialDataMode() {
  try {
    const saved = localStorage.getItem(MODE_KEY);
    if (saved === 'real' || saved === 'mock') return saved;
  } catch {
    // ignore storage restriction
  }
  return 'real';
}

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', theme === 'dark' ? '#0d1624' : '#dce8f4');
  }
  const themeBtn = document.getElementById('theme-toggle-btn');
  if (themeBtn) {
    themeBtn.setAttribute('aria-label', theme === 'dark' ? '切換淺色模式' : '切換深色模式');
    themeBtn.innerHTML =
      theme === 'dark'
        ? `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`
        : `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
  }
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore
  }
}

function syncModeChrome() {
  const isMock = state.dataMode === 'mock';
  const verEl = document.getElementById('header-app-version');
  if (verEl) {
    verEl.textContent = `V${APP_VERSION}`;
  }
  const badge = document.getElementById('header-mode-badge');
  if (badge) {
    badge.className = isMock ? 'mock-tag' : 'real-tag';
    badge.textContent = isMock ? '模擬展示' : '真實資料';
  }
  document.querySelectorAll('.mode-switch-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.mode === state.dataMode);
  });

  const banner = document.getElementById('data-mode-banner');
  const bannerText = document.getElementById('data-mode-banner-text');
  if (banner && bannerText) {
    banner.className = `mode-banner ${isMock ? 'is-mock' : 'is-real'}`;
    if (state.loading) {
      bannerText.textContent = isMock ? '載入隔離模擬展示資料…' : '正在自動同步 GitHub 真實資料…';
    } else if (state.snapshot) {
      const conn = state.snapshot.connection || {};
      const updatedStr = formatTimestampTpe(conn.fetchedAt || state.snapshot.generatedAt);
      if (isMock) {
        bannerText.textContent = `模擬展示模式（完全隔離）· ${updatedStr}`;
      } else if (state.centralOptIn) {
        const cs = state.snapshot.centralStatus || {};
        const obsStr = formatTimestampTpe(cs.observedAt || conn.syncedAt || state.snapshot.syncedAt);
        const centralLabel = !cs.ok
          ? `中央唯讀不可用（${cs.code || 'UNKNOWN'}）`
          : cs.isUnchanged
            ? '中央唯讀（1 GET）· 未異動'
            : cs.isStale
              ? '中央唯讀（1 GET）· 已過期'
              : cs.isPartial
                ? '中央唯讀（1 GET）· 部分不完整'
                : '中央唯讀（1 GET）· 零 REST';
        bannerText.textContent = `${centralLabel} · 觀測 ${obsStr}`;
      } else {
        const syncKind = conn.liveConnected
          ? '即時同步'
          : conn.cacheFallback
            ? '快取降級'
            : '驗證快照';
        const cadence =
          state.pollPlan?.reason === 'normal_60s'
            ? '60s 自動'
            : state.pollPlan?.reason === 'throttled_medium'
              ? '180s 節流'
              : state.pollPlan?.reason === 'throttled_low' || state.pollPlan?.reason === 'throttled_reset_paced'
                ? '低額度節流'
                : state.pollPlan?.reason === 'backoff_403_429'
                  ? '403/429 退避'
                  : state.pollPlan?.reason === 'rate_limit_guard'
                    ? '額度暫停'
                    : '背景暫停';
        const guardSuffix = conn.manualRefreshBlockedReason ? ' · 節流保護' : '';
        bannerText.textContent = `${syncKind} · ${cadence}${guardSuffix} · ${updatedStr}`;
      }
    }
  }
}

function reschedulePolling() {
  poller.schedule({
    rateLimit: state.snapshot?.connection?.rateLimit || null,
    isVisible: !document.hidden,
    dataMode: state.dataMode,
    backoffUntilMs:
      state.dataMode === 'real' && !state.centralOptIn ? providers.real.getBackoffUntilMs() : 0
  });
}

async function setDataMode(mode) {
  if (mode !== 'real' && mode !== 'mock') return;
  if (state.dataMode === mode && state.snapshot) return;
  state.dataMode = mode;
  state.statusFilter = 'all';
  state.taskFilter = 'all';
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // ignore
  }
  await refreshData({ silent: false, manual: false });
}

async function refreshData({ silent = false, manual = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  if (!silent) syncModeChrome();

  const activeProvider =
    state.dataMode === 'mock'
      ? providers.mock
      : state.centralOptIn
        ? providers.central
        : providers.real;
  const nowMs = Date.now();
  try {
    state.snapshot = await activeProvider.fetchSnapshot(nowMs, { manual });
    state.summary = computeTowerSummary(state.snapshot.floors, state.snapshot.tasks, nowMs);
    poller.markSynced(nowMs);
  } catch (err) {
    console.error('Data fetch failed:', err);
  } finally {
    state.loading = false;
    reschedulePolling();
    syncModeChrome();
    render();
  }
}

function render() {
  if (!state.snapshot || !state.summary) return;
  const nowMs = Date.now();
  const mainEl = document.getElementById('app-view-root');

  if (state.tab === 'tower') {
    mainEl.innerHTML = sceneAdapter.render({
      snapshot: state.snapshot,
      summary: state.summary,
      theme: state.theme,
      selectedFloor: state.selectedFloor,
      statusFilter: state.statusFilter,
      nowMs
    });
  } else if (state.tab === 'tasks') {
    mainEl.innerHTML = renderTasksView({
      snapshot: state.snapshot,
      taskFilter: state.taskFilter,
      nowMs
    });
  } else if (state.tab === 'monitor') {
    mainEl.innerHTML = renderMonitorView({
      snapshot: state.snapshot,
      summary: state.summary,
      nowMs,
      simFloor: state.simFloor,
      simStatus: state.simStatus,
      swStatus: state.swStatus,
      pollPlan: state.pollPlan,
      sceneAdapter,
      appVersion: APP_VERSION
    });
  } else if (state.tab === 'performance') {
    mainEl.innerHTML = renderPerformanceView({
      snapshot: state.snapshot,
      summary: state.summary,
      nowMs
    });
  }

  document.querySelectorAll('.nav-item').forEach((btn) => {
    const isActive = btn.dataset.tab === state.tab;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-current', isActive ? 'page' : 'false');
  });

  const monitorBadge = document.getElementById('nav-monitor-badge');
  if (monitorBadge) {
    const n = state.summary.alertCount;
    monitorBadge.hidden = n === 0;
    monitorBadge.textContent = String(n);
  }

  renderSheet();
}

function renderSheet() {
  const backdrop = document.getElementById('sheet-backdrop');
  const panel = document.getElementById('sheet-panel');
  if (!backdrop || !panel) return;

  if (!state.sheetMode) {
    backdrop.classList.remove('is-open');
    backdrop.setAttribute('aria-hidden', 'true');
    return;
  }

  if (state.sheetMode === 'floor' && state.snapshot) {
    const floor = state.snapshot.floors.find((f) => f.floor === state.sheetFloor);
    if (floor) {
      panel.innerHTML = renderFloorDetailSheet(floor, state.snapshot.floors, Date.now());
    }
  } else if (state.sheetMode === 'pwa') {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    panel.innerHTML = renderPwaInfoSheet({
      appVersion: APP_VERSION,
      swStatus: state.swStatus,
      canNativeInstall: Boolean(state.deferredInstallPrompt),
      isStandalone,
      preservedReleases: state.snapshot?.preservedReleases || [],
      hasWaitingUpdate: Boolean(state.swWaiting)
    });
  }

  backdrop.classList.add('is-open');
  backdrop.setAttribute('aria-hidden', 'false');
}

function openFloorSheet(floorNum) {
  state.selectedFloor = floorNum;
  state.sheetMode = 'floor';
  state.sheetFloor = floorNum;
  render();
}

function openPwaSheet() {
  state.sheetMode = 'pwa';
  state.sheetFloor = null;
  renderSheet();
}

function closeSheet() {
  state.sheetMode = null;
  state.sheetFloor = null;
  renderSheet();
}

function showUpdateBanner(message = '發現 AI Team Tower 新版本，免重裝即可升級') {
  const banner = document.getElementById('pwa-update-banner');
  const text = document.getElementById('pwa-update-text');
  if (banner && text) {
    text.textContent = message;
    banner.hidden = false;
  }
}

async function checkSwUpdate(force = false) {
  if (!state.swRegistration) return;
  const now = Date.now();
  if (!force && now - state.lastSwCheckMs < SW_UPDATE_MIN_INTERVAL_MS) return;
  state.lastSwCheckMs = now;
  try {
    await state.swRegistration.update();
  } catch {
    // offline or transient failure
  }
}

/* Visibility Lifecycle: Stop polling in background; auto-resume & check updates in foreground */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    reschedulePolling();
  } else {
    checkSwUpdate(false);
    if (state.dataMode === 'real' && poller.shouldRefreshOnResume()) {
      refreshData({ silent: true });
    } else {
      reschedulePolling();
    }
  }
});

/* Event Delegation */
document.addEventListener('click', async (e) => {
  const modeBtn = e.target.closest('[data-mode]');
  if (modeBtn) {
    await setDataMode(modeBtn.dataset.mode);
    return;
  }

  const navBtn = e.target.closest('.nav-item');
  if (navBtn) {
    state.tab = navBtn.dataset.tab;
    render();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }

  const filterBtn = e.target.closest('[data-filter]');
  if (filterBtn) {
    state.statusFilter = filterBtn.dataset.filter;
    render();
    return;
  }

  const taskFilterBtn = e.target.closest('[data-task-filter]');
  if (taskFilterBtn) {
    state.taskFilter = taskFilterBtn.dataset.taskFilter;
    render();
    return;
  }

  const floorTarget = e.target.closest('[data-floor]');
  if (floorTarget) {
    const rawFloor = floorTarget.dataset.floor;
    const floorNum = rawFloor ? Number(rawFloor) : NaN;
    if (Number.isInteger(floorNum) && floorNum >= 1 && floorNum <= 7) {
      openFloorSheet(floorNum);
    }
    return;
  }

  const actionEl = e.target.closest('[data-action]');
  if (actionEl) {
    const action = actionEl.dataset.action;
    if (action === 'close-sheet') {
      closeSheet();
    } else if (action === 'goto-monitor') {
      state.tab = 'monitor';
      render();
    } else if (action === 'toggle-theme') {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark');
      render();
    } else if (action === 'refresh-data') {
      await refreshData({ silent: false, manual: true });
    } else if (action === 'open-pwa-sheet') {
      openPwaSheet();
    } else if (action === 'apply-sim' && state.dataMode === 'mock') {
      const fSel = document.getElementById('sim-floor-select');
      const sSel = document.getElementById('sim-status-select');
      if (fSel && sSel) {
        state.simFloor = Number(fSel.value);
        state.simStatus = sSel.value;
        providers.mock.setFloorStatusPreview(state.simFloor, state.simStatus);
        state.selectedFloor = state.simFloor;
        state.statusFilter = 'all';
        state.tab = 'tower';
        await refreshData();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } else if (action === 'reset-sim' && state.dataMode === 'mock') {
      providers.mock.resetPreviews();
      await refreshData();
    } else if (action === 'trigger-install' && state.deferredInstallPrompt) {
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      closeSheet();
    } else if (action === 'check-sw-update') {
      if (state.swRegistration) {
        state.swStatus = '正在檢查更新…';
        renderSheet();
        await checkSwUpdate(true);
        state.swStatus = state.swWaiting ? '有可用新版本，請點擊一鍵更新' : `已是最新版本 (v${APP_VERSION})`;
        renderSheet();
      } else {
        state.swStatus = '目前環境未啟用 Service Worker';
        renderSheet();
      }
    } else if (action === 'apply-sw-update') {
      if (state.swWaiting) {
        state.swWaiting.postMessage({ type: 'SKIP_WAITING' });
      } else {
        window.location.reload();
      }
    }
    return;
  }

  if (e.target.id === 'sheet-backdrop') {
    closeSheet();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.sheetMode) {
    closeSheet();
  }
});

/* PWA Install Prompt & Automatic New-Version Detection */
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
  const pwaBtn = document.getElementById('pwa-info-btn');
  if (pwaBtn) pwaBtn.classList.add('has-badge');
});

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    state.swStatus = '瀏覽器不支援 Service Worker';
    return;
  }

  try {
    const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    state.swRegistration = reg;
    state.swStatus = `離線快取就緒 (v${APP_VERSION})`;

    if (reg.waiting) {
      state.swWaiting = reg.waiting;
      showUpdateBanner();
    }

    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          state.swWaiting = installing;
          state.swStatus = '發現新版本待更新';
          showUpdateBanner();
        }
      });
    });

    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!refreshing) {
        refreshing = true;
        window.location.reload();
      }
    });

    // Proactive automatic update check shortly after boot
    checkSwUpdate(true);
  } catch (err) {
    state.swStatus = `SW 註冊略過 (${err.message})`;
  }
}

/* Boot */
applyTheme(state.theme);
syncModeChrome();
refreshData();
registerServiceWorker();
