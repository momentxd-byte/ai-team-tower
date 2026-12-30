import { createProviders } from './data/provider.js';
import { computeTowerSummary, formatTimestampTpe } from './data/statusRules.js';
import { renderTowerView } from './components/towerRenderer.js';
import { renderFloorDetailSheet, renderPwaInfoSheet } from './components/floorModal.js';
import { renderTasksView, renderMonitorView, renderPerformanceView } from './components/views.js';

const APP_VERSION = '0.2.0';
const THEME_KEY = 'ai-team-tower-theme';
const MODE_KEY = 'ai-team-tower-data-mode';

const providers = createProviders();

const state = {
  tab: 'tower',
  theme: getInitialTheme(),
  dataMode: getInitialDataMode(), // 'real' | 'mock' (strictly isolated, never mixed)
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
  swStatus: '離線快取初始化中'
};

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
    // ignore storage restriction
  }
}

function syncModeChrome() {
  const isMock = state.dataMode === 'mock';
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
      bannerText.textContent = isMock ? '載入隔離模擬展示資料…' : '正在連線 GitHub 公開 API 同步真實資料…';
    } else if (state.snapshot) {
      const updatedStr = formatTimestampTpe(state.snapshot.connection?.fetchedAt || state.snapshot.generatedAt);
      bannerText.textContent = isMock
        ? `模擬展示模式（與真實資料完全隔離）· ${updatedStr}`
        : `${state.snapshot.connection?.liveConnected ? '真實即時連線' : '真實驗證快照'} · 更新 ${updatedStr}`;
    }
  }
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
  await refreshData();
}

async function refreshData() {
  state.loading = true;
  syncModeChrome();
  const activeProvider = state.dataMode === 'mock' ? providers.mock : providers.real;
  const nowMs = Date.now();
  try {
    state.snapshot = await activeProvider.fetchSnapshot(nowMs);
    state.summary = computeTowerSummary(state.snapshot.floors, state.snapshot.tasks, nowMs);
  } catch (err) {
    console.error('Data fetch failed:', err);
  } finally {
    state.loading = false;
    syncModeChrome();
    render();
  }
}

function render() {
  if (!state.snapshot || !state.summary) return;
  const nowMs = Date.now();
  const mainEl = document.getElementById('app-view-root');

  if (state.tab === 'tower') {
    mainEl.innerHTML = renderTowerView({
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
      swStatus: state.swStatus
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
      panel.innerHTML = renderFloorDetailSheet(floor, Date.now());
    }
  } else if (state.sheetMode === 'pwa') {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    panel.innerHTML = renderPwaInfoSheet({
      appVersion: APP_VERSION,
      swStatus: state.swStatus,
      canNativeInstall: Boolean(state.deferredInstallPrompt),
      isStandalone,
      preservedRelease: state.snapshot?.preservedRelease || null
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

function showUpdateBanner(message = '發現 AI Team Tower 新版本') {
  const banner = document.getElementById('pwa-update-banner');
  const text = document.getElementById('pwa-update-text');
  if (banner && text) {
    text.textContent = message;
    banner.hidden = false;
  }
}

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
    const floorNum = Number(floorTarget.dataset.floor);
    if (Number.isFinite(floorNum)) {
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
      await refreshData();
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
        try {
          await state.swRegistration.update();
          state.swStatus = state.swWaiting ? '有可用更新待套用' : `已是最新版本 (v${APP_VERSION})`;
        } catch {
          state.swStatus = '離線或無法連線檢查更新';
        }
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

/* PWA Install Prompt & Service Worker Update Lifecycle */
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
  } catch (err) {
    state.swStatus = `SW 註冊略過 (${err.message})`;
  }
}

/* Boot */
applyTheme(state.theme);
syncModeChrome();
refreshData();
registerServiceWorker();
