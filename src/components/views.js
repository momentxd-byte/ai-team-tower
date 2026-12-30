import {
  STATUS_META,
  evaluateStallStatus,
  formatDurationMinutes,
  formatRelativeTime
} from '../data/statusRules.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const TASK_STATE_BADGE = {
  in_progress: { label: '執行中', tone: 'ok' },
  blocked: { label: '阻塞中', tone: 'warn' },
  error: { label: '異常', tone: 'danger' },
  completed: { label: '已完成', tone: 'idle' }
};

/**
 * Tab 2: 任務 (Tasks View)
 */
export function renderTasksView({ snapshot, taskFilter, nowMs }) {
  const filters = [
    { key: 'all', label: `全部 (${snapshot.tasks.length})` },
    { key: 'active', label: '進行／異常' },
    { key: 'completed', label: '今日完成' }
  ];

  const items = snapshot.tasks.filter((t) => {
    if (taskFilter === 'active') return t.state !== 'completed';
    if (taskFilter === 'completed') return t.state === 'completed';
    return true;
  });

  const floorByNum = new Map(snapshot.floors.map((f) => [f.floor, f]));

  return `
    <section class="view-section" aria-label="團隊任務清單">
      <div class="section-head">
        <h2 class="section-title">團隊任務看板</h2>
        <span class="mock-tag">模擬資料 v1</span>
      </div>

      <div class="chip-row">
        ${filters
          .map(
            (f) => `
          <button
            type="button"
            class="filter-chip ${taskFilter === f.key ? 'is-active' : ''}"
            data-task-filter="${f.key}"
            id="task-filter-${f.key}"
          >${f.label}</button>
        `
          )
          .join('')}
      </div>

      <div class="task-list">
        ${items
          .map((t) => {
            const badge = TASK_STATE_BADGE[t.state] || TASK_STATE_BADGE.in_progress;
            const ownerFloor = floorByNum.get(t.ownerFloor);
            const stall = ownerFloor ? evaluateStallStatus(ownerFloor, nowMs) : { isStalled: false };
            const isMatchingActive = ownerFloor?.currentTask?.id === t.id;

            return `
              <button
                type="button"
                class="task-item"
                data-floor="${t.ownerFloor}"
                id="task-card-${escapeHtml(t.id)}"
              >
                <div class="task-top">
                  <span class="task-id tabular">${escapeHtml(t.id)} · ${t.ownerFloor}F ${escapeHtml(t.ownerName)}</span>
                  <div style="display:flex;gap:5px;align-items:center;">
                    ${isMatchingActive && stall.isStalled ? `<span class="stall-chip">疑似停滯</span>` : ''}
                    <span class="status-pill" data-tone="${badge.tone}">
                      <span class="dot"></span>${badge.label}
                    </span>
                  </div>
                </div>
                <p class="task-title">${escapeHtml(t.title)}</p>
                ${
                  t.blocker
                    ? `<div class="task-blocker-note ${t.state === 'error' ? 'is-error' : ''}">
                        ${escapeHtml(t.blocker)}
                      </div>`
                    : ''
                }
                <div class="floor-progress-row">
                  <div class="progress-track">
                    <div class="progress-fill" data-tone="${badge.tone}" style="width:${t.progress}%"></div>
                  </div>
                  <span class="floor-progress-pct tabular">${t.progress}%</span>
                </div>
                <div class="task-foot tabular">
                  <span>驗收：${escapeHtml(t.acceptance)}</span>
                  <span>更新於 ${formatRelativeTime(t.updatedAt, nowMs)}</span>
                </div>
              </button>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}

/**
 * Tab 3: 監控 (Monitor View — Alerts, Heartbeats, Animation Previewer & Data Adapter)
 */
export function renderMonitorView({ snapshot, summary, nowMs, simFloor, simStatus, swStatus }) {
  const { alerts, counts } = summary;

  return `
    <section class="view-section" aria-label="監控與異常警示">
      <div class="section-head">
        <h2 class="section-title">即時監控與異常中心</h2>
        <span class="mock-tag">模擬資料 v1</span>
      </div>

      <div class="kpi-grid tabular">
        <div class="kpi-tile">
          <p class="kpi-label">正常心跳席位</p>
          <p class="kpi-value">${counts.totalSeats - counts.no_data}/${counts.totalSeats}</p>
          <p class="kpi-sub">1F 無資料（未偽造）</p>
        </div>
        <div class="kpi-tile">
          <p class="kpi-label">待處理警示</p>
          <p class="kpi-value" style="color:${alerts.length ? 'var(--status-warn)' : 'var(--status-ok)'}">${alerts.length}</p>
          <p class="kpi-sub">阻塞 ${counts.blocked} · 異常 ${counts.error} · 停滯 ${counts.stalled}</p>
        </div>
      </div>

      <!-- Alert List -->
      <div class="section-head">
        <h3 class="section-title" style="font-size:14.5px;">異常與停滯提醒</h3>
        <span class="section-meta">點擊查看樓層</span>
      </div>

      <div class="task-list">
        ${
          alerts.length === 0
            ? `<div class="card card-compact" style="font-size:13px;color:var(--status-ok);font-weight:600;">✓ 全大樓目前無異常、阻塞或疑似停滯警報</div>`
            : alerts
                .map(
                  (a) => `
              <button type="button" class="alert-item" data-floor="${a.floorNumber}">
                <div class="alert-icon ${a.severity === 'blocked' ? 'warn' : 'danger'}">!</div>
                <div class="alert-body">
                  <p class="alert-title">${escapeHtml(a.title)}</p>
                  <p class="alert-detail">${escapeHtml(a.detail)}</p>
                </div>
              </button>
            `
                )
                .join('')
        }
      </div>

      <!-- Heartbeat & Quota Table -->
      <div class="card">
        <div class="section-head" style="margin-bottom:8px;">
          <h3 class="section-title" style="font-size:14.5px;">樓層心跳與額度總覽</h3>
          <span class="section-meta">v1 模擬</span>
        </div>
        ${snapshot.floors
          .map((f) => {
            const meta = STATUS_META[f.status];
            return `
              <div class="perf-row">
                <div class="perf-head">
                  <span class="perf-name tabular">${f.floor}F ${escapeHtml(f.name)}</span>
                  <span class="status-pill" data-tone="${meta.tone}"><span class="dot"></span>${meta.shortLabel}</span>
                </div>
                <div class="perf-stats tabular">
                  <span>心跳：${formatRelativeTime(f.lastHeartbeat, nowMs)}</span>
                  <span>額度：${escapeHtml(f.quota?.remainingLabel || '無資料')}</span>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>

      <!-- Interactive State Animation Simulator (for verifying all 5 visual animations) -->
      <div class="card">
        <div class="section-head" style="margin-bottom:8px;">
          <h3 class="section-title" style="font-size:14.5px;">動畫狀態展示器（僅限本機預覽）</h3>
        </div>
        <p style="margin:0 0 10px;font-size:12px;color:var(--ink-secondary);">
          可切換任一樓層狀態並回到「總部」檢視 5 種人物動畫效果（不寫入任何正式環境）。
        </p>
        <div class="sim-controls">
          <div class="sim-row">
            <select id="sim-floor-select" class="sim-select" aria-label="選擇樓層">
              ${snapshot.floors
                .map(
                  (f) => `<option value="${f.floor}" ${Number(simFloor) === f.floor ? 'selected' : ''}>${f.floor}F ${escapeHtml(f.name)}</option>`
                )
                .join('')}
            </select>
            <select id="sim-status-select" class="sim-select" aria-label="選擇狀態">
              <option value="working" ${simStatus === 'working' ? 'selected' : ''}>工作中</option>
              <option value="idle" ${simStatus === 'idle' ? 'selected' : ''}>待命中</option>
              <option value="blocked" ${simStatus === 'blocked' ? 'selected' : ''}>阻塞中</option>
              <option value="error" ${simStatus === 'error' ? 'selected' : ''}>異常</option>
              <option value="no_data" ${simStatus === 'no_data' ? 'selected' : ''}>無資料</option>
            </select>
          </div>
          <div class="sim-row">
            <button type="button" class="btn-primary" style="flex:1;" data-action="apply-sim" id="sim-apply-btn">套用並查看總部</button>
            <button type="button" class="btn-secondary" data-action="reset-sim" id="sim-reset-btn">重設模擬</button>
          </div>
        </div>
      </div>

      <!-- Data Adapter & PWA Status -->
      <div class="honesty-note">
        <strong>資料來源與串接介面：</strong>目前使用 <code>MockTowerProvider</code>（schema: <code>${escapeHtml(snapshot.schemaVersion)}</code>），已預留 <code>RemoteJsonProvider</code> 供 v2 串接唯讀 GitHub／API 遙測 JSON。PWA 狀態：${escapeHtml(swStatus)}。
      </div>
    </section>
  `;
}

/**
 * Tab 4: 績效 (Performance View — Honest Metrics, Standby != Slacking)
 */
export function renderPerformanceView({ snapshot, summary, nowMs }) {
  const trackedFloors = snapshot.floors.filter((f) => typeof f.workMinutesToday === 'number');
  const totalMinutes = trackedFloors.reduce((acc, f) => acc + f.workMinutesToday, 0);
  const totalDone = trackedFloors.reduce((acc, f) => acc + (f.completedTodayCount || 0), 0);

  return `
    <section class="view-section" aria-label="團隊績效與工時">
      <div class="section-head">
        <h2 class="section-title">團隊績效與誠實工時</h2>
        <span class="mock-tag">模擬資料 v1</span>
      </div>

      <div class="kpi-grid tabular">
        <div class="kpi-tile">
          <p class="kpi-label">已回報累積工時</p>
          <p class="kpi-value">${formatDurationMinutes(totalMinutes)}</p>
          <p class="kpi-sub">不含無資料席位</p>
        </div>
        <div class="kpi-tile">
          <p class="kpi-label">席位合計交付</p>
          <p class="kpi-value">${totalDone} 項</p>
          <p class="kpi-sub">正常待命 ${summary.counts.idle} · 疑似停滯 ${summary.counts.stalled}</p>
        </div>
      </div>

      <div class="honesty-note">
        <strong>誠實判定原則：</strong>「待命中（idle）」且無指派任務屬於<strong>正常待命</strong>，絕不判定為偷懶；僅在「有指派進行中任務且逾 30 分鐘無進展」時才標記「疑似停滯」；「無資料」席位不補值、不偽造進度。
      </div>

      <div class="card">
        <div class="section-head" style="margin-bottom:8px;">
          <h3 class="section-title" style="font-size:14.5px;">各樓層交付與驗收率</h3>
          <span class="section-meta">模擬展示</span>
        </div>
        ${snapshot.floors
          .map((f) => {
            const stall = evaluateStallStatus(f, nowMs);
            const hasMetrics = typeof f.workMinutesToday === 'number';
            const barPct = hasMetrics ? Math.min(100, Math.round((f.workMinutesToday / 200) * 100)) : 0;
            const tone = stall.isStalled ? 'danger' : f.status === 'idle' ? 'idle' : 'ok';

            return `
              <div class="perf-row">
                <div class="perf-head">
                  <span class="perf-name tabular">${f.floor}F ${escapeHtml(f.name)}</span>
                  <div style="display:flex;gap:5px;align-items:center;">
                    ${
                      f.status === 'idle'
                        ? `<span class="status-pill" data-tone="idle">正常待命</span>`
                        : stall.isStalled
                          ? `<span class="stall-chip">疑似停滯</span>`
                          : ''
                    }
                    <span class="section-meta tabular">
                      ${hasMetrics ? `通過率 ${f.passRatePercent}%` : '無資料'}
                    </span>
                  </div>
                </div>
                <div class="progress-track">
                  <div class="progress-fill" data-tone="${tone}" style="width:${barPct}%"></div>
                </div>
                <div class="perf-stats tabular">
                  <span>今日工時：${formatDurationMinutes(f.workMinutesToday)}</span>
                  <span>交付數：${typeof f.completedTodayCount === 'number' ? `${f.completedTodayCount} 項` : '—'}</span>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}
