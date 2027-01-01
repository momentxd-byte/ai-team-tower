import {
  STATUS_META,
  ACK_META,
  evaluateStallStatus,
  formatDurationMinutes,
  formatRelativeTime,
  formatTimestampTpe,
  formatShortSha
} from '../data/statusRules.js';
import { QUOTA_POLICY_MATRIX } from '../data/quotaRegistry.js';
import { RECEPTION_MODE_META } from '../data/relayLifecycle.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const TASK_STATE_BADGE = {
  pending_ack: { label: '等待 ACK', tone: 'warn' },
  acked: { label: '已接收（待 START）', tone: 'idle' },
  in_progress: { label: '執行中', tone: 'ok' },
  awaiting_approval: { label: '等待批准', tone: 'warn' },
  awaiting_review: { label: '待審查', tone: 'warn' },
  blocked: { label: '阻塞中', tone: 'warn' },
  error: { label: '異常', tone: 'danger' },
  expired: { label: '已逾期', tone: 'danger' },
  superseded: { label: '已取代', tone: 'muted' },
  incompatible_legacy: { label: '格式不相容', tone: 'warn' },
  closed_unverified: { label: '已關閉（未驗證）', tone: 'warn' },
  completed: { label: '已完成', tone: 'idle' }
};

const ACTIVE_TASK_STATES = new Set([
  'pending_ack',
  'acked',
  'in_progress',
  'awaiting_approval',
  'awaiting_review',
  'blocked',
  'error'
]);
const HISTORICAL_TASK_STATES = new Set(['superseded', 'expired', 'incompatible_legacy', 'closed_unverified']);

/**
 * Tab 2: 任務 (Tasks View — P0 Real Relay Workbench, multi-round delivery history, awaiting_review, superseding & legacy tags)
 */
export function renderTasksView({ snapshot, taskFilter, nowMs }) {
  const isMock = Boolean(snapshot.isMock);
  const wb = !isMock && snapshot.workbench ? snapshot.workbench : null;
  const filters = [
    { key: 'all', label: `全部 (${snapshot.tasks.length})` },
    { key: 'active', label: '進行／待審' },
    { key: 'completed', label: '已完成' },
    { key: 'historical', label: '歷史／取代' }
  ];

  const items = snapshot.tasks.filter((t) => {
    if (taskFilter === 'active') return ACTIVE_TASK_STATES.has(t.state);
    if (taskFilter === 'completed') return t.state === 'completed';
    if (taskFilter === 'historical') return HISTORICAL_TASK_STATES.has(t.state);
    return true;
  });

  const floorByNum = new Map(snapshot.floors.map((f) => [f.floor, f]));

  const workbenchHtml = wb
    ? `
      <div class="card card-compact" id="relay-workbench-panel" style="margin-bottom:10px;">
        <div class="section-head" style="margin-bottom:6px;">
          <h3 class="section-title" style="font-size:13.5px;">P0 真實接力工作台（${escapeHtml(wb.schemaVersion || 'tower-workbench/v1')}）</h3>
          <span class="status-pill" data-tone="warn">兩次自動接力：${escapeHtml(wb.twoRoundAutoRelayStatus || 'NOT RUN')}</span>
        </div>
        <div class="source-meta" style="margin-bottom:6px;">
          <strong>鐵律：</strong>運輸成功 ≠ 業務成功 · GitHub 讀取 ≠ 自動喚醒 · 放行須業務 PASS ＋ 獨立審查 PASS（CONDITIONAL_PASS 非正式 PASS）· Codex 備援禁止派工 · 唯一成員數 ${wb.uniqueMemberCount || 0}（Muse／Karina 不重複計數）
        </div>
        <div class="source-meta tabular" style="display:flex;gap:6px;flex-wrap:wrap;">
          <span class="sha-chip">待 ACK ${wb.stageCounts?.pending_ack ?? 0}</span>
          <span class="sha-chip">已接收 ${wb.stageCounts?.acked ?? 0}</span>
          <span class="sha-chip">執行中(START) ${wb.stageCounts?.in_progress ?? 0}</span>
          <span class="sha-chip">待批准 ${wb.stageCounts?.awaiting_approval ?? 0}</span>
          <span class="sha-chip">已交付待驗 ${wb.stageCounts?.awaiting_review ?? 0}</span>
          <span class="sha-chip">PASS ${wb.stageCounts?.pass ?? 0}</span>
          <span class="sha-chip">FAIL ${wb.stageCounts?.fail ?? 0}</span>
          <span class="sha-chip">NOT RUN ${wb.stageCounts?.not_run ?? 0}</span>
        </div>
      </div>
    `
    : '';

  return `
    <section class="view-section" aria-label="團隊任務清單">
      <div class="section-head">
        <h2 class="section-title">團隊任務看板</h2>
        ${isMock ? `<span class="mock-tag">模擬展示</span>` : `<span class="real-tag">真實資料</span>`}
      </div>

      ${workbenchHtml}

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
        ${
          items.length === 0
            ? `<div class="card card-compact" style="text-align:center;color:var(--ink-muted);font-size:13px;">此篩選條件目前無任務</div>`
            : items
                .map((t) => {
                  const badge = TASK_STATE_BADGE[t.state] || TASK_STATE_BADGE.pending_ack;
                  const ack = ACK_META[t.ack] || ACK_META.NONE;
                  const rec = RECEPTION_MODE_META[t.receptionMode] || null;
                  const hasOwnerFloor = typeof t.ownerFloor === 'number' && Number.isInteger(t.ownerFloor);
                  const ownerFloor = hasOwnerFloor ? floorByNum.get(t.ownerFloor) : null;
                  const ownerLabel = hasOwnerFloor
                    ? `${t.ownerFloor}F ${t.ownerName || ''}`.trim()
                    : `未知歸屬（${t.ownerName || 'unknown'}）`;
                  const stall = ownerFloor ? evaluateStallStatus(ownerFloor, nowMs) : { isStalled: false };
                  const isMatchingActive = ownerFloor?.currentTask?.id === t.id && t.state === 'in_progress';
                  const hasProgress = typeof t.progress === 'number';
                  const deliveryHist = Array.isArray(t.deliveryHistory) ? t.deliveryHistory : [];

                  return `
                    <button
                      type="button"
                      class="task-item"
                      data-floor="${hasOwnerFloor ? t.ownerFloor : ''}"
                      id="task-card-${escapeHtml(t.id)}"
                    >
                      <div class="task-top">
                        <span class="task-id tabular">${escapeHtml(t.id)} · ${escapeHtml(ownerLabel)}</span>
                        <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
                          ${t.isStale ? `<span class="status-pill" data-tone="warn">快取舊資料</span>` : ''}
                          <span class="status-pill" data-tone="${ack.tone}">${ack.label}</span>
                          ${isMatchingActive && stall.isStalled ? `<span class="stall-chip">疑似停滯</span>` : ''}
                          <span class="status-pill" data-tone="${badge.tone}">
                            <span class="dot"></span>${badge.label}
                          </span>
                        </div>
                      </div>
                      <p class="task-title">${escapeHtml(t.title)}</p>
                      ${
                        t.isStale && t.staleReason
                          ? `<div class="source-meta">同步註記：${escapeHtml(t.staleReason)}</div>`
                          : ''
                      }
                      ${
                        t.businessVerdict || t.independentReviewStatus
                          ? `<div class="source-meta tabular" data-verdict-review-split="true">
                              業務 Verdict：<strong>${escapeHtml(t.businessVerdict || '未知')}</strong> · 獨立審查 Review：<strong>${escapeHtml(t.independentReviewStatus || 'NOT RUN')}</strong>${t.independentReviewStatus === 'CONDITIONAL_PASS' ? '（非正式 PASS）' : ''}
                            </div>`
                          : ''
                      }
                      ${
                        rec && t.receptionMode !== 'not_applicable'
                          ? `<div class="source-meta">接收／核驗：<strong>${escapeHtml(rec.label)}</strong></div>`
                          : ''
                      }
                      ${
                        deliveryHist.length > 0
                          ? `<div class="source-meta tabular">
                              交付歷程（共 ${deliveryHist.length} 輪，最新 ${formatTimestampTpe(t.latestDeliveredAt || t.updatedAt)}）：${deliveryHist
                                .map((d) => `R${d.round} ${escapeHtml(d.sha ? formatShortSha(d.sha) : '回報')}`)
                                .join(' → ')}
                            </div>`
                          : ''
                      }
                      ${
                        t.supersededBy
                          ? `<div class="source-meta">取代關係：已由 <strong>${escapeHtml(t.supersededBy)}</strong> 可驗證取代</div>`
                          : ''
                      }
                      ${
                        t.compatibilityNote
                          ? `<div class="task-blocker-note">${escapeHtml(t.compatibilityNote)}</div>`
                          : t.blocker
                            ? `<div class="task-blocker-note ${t.state === 'error' || t.state === 'expired' ? 'is-error' : ''}">
                                ${escapeHtml(t.blocker)}
                              </div>`
                            : ''
                      }
                      ${
                        t.identityNote
                          ? `<div class="source-meta">身分註記：${escapeHtml(t.identityNote)}</div>`
                          : ''
                      }
                      ${
                        hasProgress
                          ? `<div class="floor-progress-row">
                              <div class="progress-track">
                                <div class="progress-fill" data-tone="${badge.tone}" style="width:${t.progress}%"></div>
                              </div>
                              <span class="floor-progress-pct tabular">${t.progress}%</span>
                            </div>`
                          : `<div class="source-meta">進度：未知（未回報百分比，不推測顯示）</div>`
                      }
                      <div class="task-foot tabular">
                        <span style="display:flex;align-items:center;gap:6px;">
                          <span>驗收：${escapeHtml(t.acceptance || '未知')}</span>
                          ${t.sha ? `<span class="sha-chip">${escapeHtml(formatShortSha(t.sha))}</span>` : ''}
                        </span>
                        <span>${formatRelativeTime(t.updatedAt, nowMs)}</span>
                      </div>
                      <div class="source-meta tabular">
                        來源：${escapeHtml(t.source || '未標示')} · 更新：${formatTimestampTpe(t.sourceUpdatedAt || t.updatedAt)}
                      </div>
                    </button>
                  `;
                })
                .join('')
        }
      </div>
    </section>
  `;
}

/**
 * Tab 3: 監控 (Monitor View — P1 Polling Plan, P2 Legal Quota, P3 Renderer Adapter, P4 Review Handoff)
 */
export function renderMonitorView({
  snapshot,
  summary,
  nowMs,
  simFloor,
  simStatus,
  swStatus,
  pollPlan,
  sceneAdapter,
  appVersion = '0.3.4'
}) {
  const { alerts, counts } = summary;
  const isMock = Boolean(snapshot.isMock);
  const conn = snapshot.connection || {};
  const ghRate = conn.rateLimit || { remainingLabel: '未知', display: '未取得' };
  const handoff = snapshot.reviewHandoff || null;
  const recMeta = handoff ? RECEPTION_MODE_META[handoff.receptionMode] || RECEPTION_MODE_META.unreceived : null;
  const f6 = snapshot.floors.find((f) => f.floor === 6);
  const dotMon = !isMock && f6?.dotMonitor ? f6.dotMonitor : null;

  return `
    <section class="view-section" aria-label="監控與異常警示">
      <div class="section-head">
        <h2 class="section-title">即時監控與額度治理</h2>
        ${isMock ? `<span class="mock-tag">模擬展示</span>` : `<span class="real-tag">真實資料</span>`}
      </div>

      <div class="kpi-grid tabular">
        <div class="kpi-tile">
          <p class="kpi-label">已連線／有資料席位</p>
          <p class="kpi-value">${counts.totalSeats - counts.no_data}/${counts.totalSeats}</p>
          <p class="kpi-sub">未知未串接 ${counts.no_data} 席（絕不偽造）</p>
        </div>
        <div class="kpi-tile">
          <p class="kpi-label">GitHub API 額度</p>
          <p class="kpi-value" style="font-size:17px;">${escapeHtml(ghRate.remainingLabel || '未知')}</p>
          <p class="kpi-sub">${conn.liveConnected ? `即時 API${conn.notModifiedCount ? ` · 304 省額度×${conn.notModifiedCount}` : ''}` : conn.cacheFallback ? '快取降級（省額度）' : '已驗證靜態快照'}</p>
        </div>
      </div>

      <!-- P1 Adaptive Polling & Connection Status -->
      <div class="card" id="p1-polling-card">
        <div class="section-head" style="margin-bottom:6px;">
          <h3 class="section-title" style="font-size:14.5px;">自動同步、節流與資料來源狀態</h3>
          <span class="status-pill" data-tone="${isMock ? 'warn' : conn.liveConnected ? 'ok' : conn.backoffUntil ? 'danger' : 'idle'}">
            <span class="dot"></span>${isMock ? '隔離模擬' : conn.liveConnected ? '即時連線' : conn.backoffUntil ? '403/429 退避' : conn.cacheFallback ? '快取降級' : '驗證快照'}
          </span>
        </div>
        <p style="margin:0;font-size:12.5px;color:var(--ink-primary);font-weight:600;">
          ${escapeHtml(conn.sourceLabel || snapshot.sourceLabel)}
        </p>
        <p class="source-meta tabular" style="margin:4px 0 0;">
          輪詢排程：<strong>${escapeHtml(pollPlan?.label || '前景自動同步（每 60 秒）')}</strong> · 背景切離自動停止
        </p>
        <p class="source-meta tabular" style="margin:3px 0 0;">
          最後同步：${formatTimestampTpe(conn.fetchedAt || snapshot.generatedAt)} (+08:00)${conn.dedupedRequestsCount ? ` · 請求去重×${conn.dedupedRequestsCount}` : ''}
          ${conn.liveError ? ` · ${escapeHtml(conn.liveError)}` : ''}
        </p>
        ${
          conn.throttleNote && conn.throttleNote !== conn.liveError
            ? `<p class="source-meta" style="margin:3px 0 0;">節流備註：${escapeHtml(conn.throttleNote)}</p>`
            : ''
        }
        ${
          conn.manualRefreshBlockedReason
            ? `<div class="task-blocker-note" id="manual-refresh-guard-note" style="margin-top:6px;">${escapeHtml(conn.manualRefreshBlockedReason)}</div>`
            : ''
        }
        ${
          Array.isArray(snapshot.preservedReleases) && snapshot.preservedReleases.length > 0
            ? `<p class="source-meta tabular" style="margin:4px 0 0;">
                P0 保留版本：${snapshot.preservedReleases
                  .map((r) => `<code>${escapeHtml(r.tag)}</code> (${escapeHtml(formatShortSha(r.sha))})`)
                  .join(' · ')}
              </p>`
            : ''
        }
      </div>

      <!-- V0.3.3 6F Dot Read-Only Monitor Summary Card (Real Mode) -->
      ${
        dotMon
          ? `<button type="button" class="task-item" data-floor="6" id="dot-monitor-summary-card" style="width:100%;text-align:left;">
              <div class="task-top">
                <span class="task-id tabular">6F Dot 唯讀監控 · ${escapeHtml(dotMon.sourceLabel || (dotMon.issueNumber === 11 ? '本次巡查資料（Issue #11）' : '歷史證據（Issue #8）'))}</span>
                <span class="status-pill" data-tone="${dotMon.state === 'valid' ? 'ok' : dotMon.state === 'stale' ? 'warn' : 'danger'}">
                  <span class="dot"></span>${dotMon.state === 'valid' ? '單次查核' : dotMon.state === 'stale' ? '已過期' : dotMon.state === 'invalid' ? '無效拒收' : '缺資料'}
                </span>
              </div>
              <p class="task-title" style="font-size:13px;">${escapeHtml(dotMon.executionLabel)} · 持續監控：NOT RUN</p>
              <div class="source-meta tabular">
                來源：Issue #${dotMon.issueNumber}${dotMon.commentId ? ` Comment ${dotMon.commentId}` : ''} · 實際查核（observed_at）：${dotMon.observedAt ? formatTimestampTpe(dotMon.observedAt) : '缺資料'} · GitHub 寫入（非心跳）：${dotMon.githubWrittenAt ? formatTimestampTpe(dotMon.githubWrittenAt) : '缺資料'}
              </div>
              <div class="source-meta tabular">
                新鮮度：${escapeHtml(dotMon.freshnessLabel)} · PASS ${dotMon.counts?.pass ?? 0} / FAIL ${dotMon.counts?.fail ?? 0} / NOT RUN ${dotMon.counts?.notRun ?? 0} · 審查：${escapeHtml(dotMon.reviewStatus || 'NOT RUN')}
              </div>
              <div class="source-meta">身分註記：${escapeHtml(dotMon.identityNote || '共用帳號不得當作獨立代理身分證明')}</div>
            </button>`
          : ''
      }

      <!-- P4 Cross-AI Review Handoff Status (Real Mode) -->
      ${
        !isMock && handoff
          ? `<div class="card" id="p4-handoff-card">
              <div class="section-head" style="margin-bottom:6px;">
                <h3 class="section-title" style="font-size:14.5px;">P4 跨 AI 審查自動交接狀態</h3>
                <span class="status-pill" data-tone="${handoff.ackStatus === 'ACKED' ? 'ok' : handoff.ackStatus === 'EXPIRED' ? 'danger' : 'warn'}">
                  <span class="dot"></span>${handoff.ackStatus === 'ACKED' ? '已獲 ACK' : handoff.ackStatus === 'EXPIRED' ? '已逾期' : '等待 ACK'}
                </span>
              </div>
              <p style="margin:0;font-size:12.5px;color:var(--ink-primary);font-weight:600;">
                ${handoff.issueNumber ? `Issue #${handoff.issueNumber}（${escapeHtml(handoff.taskId || 'ai-relay/v1')}）` : '依 ai-relay/v1 模式 B 協議待機'}
                ${handoff.commitSha ? `<span class="sha-chip" style="margin-left:4px;">${escapeHtml(formatShortSha(handoff.commitSha))}</span>` : ''}
              </p>
              <p class="source-meta" style="margin:4px 0 0;">
                接收模式：<strong>${escapeHtml(recMeta?.label || '尚未接收')}</strong> · 驗收判定：<strong>${escapeHtml(handoff.verifiedVerdict || (handoff.isExpired ? '已逾期' : '待回覆'))}</strong>
              </p>
              <p class="source-meta" style="margin:3px 0 0;">
                ${escapeHtml(
                  handoff.blockerReason ||
                    handoff.scheduleEvidenceNote ||
                    (handoff.receptionMode === 'auto_scheduled'
                      ? '已通過獨立核驗平台排程證據雙向接收驗證，阻塞已解除並同步更新任務與績效。'
                      : handoff.receptionMode === 'auto_claimed_unverified'
                        ? '回覆自稱排程執行，但缺少獨立平台排程核驗，不可宣稱無人值守。'
                        : '已通過人工觸發 GitHub 回寫驗證（與自動排程分開標示），阻塞已解除並更新任務與績效。')
                )}
              </p>
              ${
                handoff.identityNote
                  ? `<p class="source-meta" style="margin:3px 0 0;">代理身分核驗：${escapeHtml(handoff.identityNote)}</p>`
                  : ''
              }
              ${
                handoff.updatedAt
                  ? `<p class="source-meta tabular" style="margin:4px 0 0;">來源：${escapeHtml(handoff.source || 'GitHub')} · 更新：${formatTimestampTpe(handoff.updatedAt)}</p>`
                  : ''
              }
            </div>`
          : ''
      }

      <!-- Waiting Review / Pending ACK Non-Fault Status Section -->
      ${
        Array.isArray(summary.waitingNotices) && summary.waitingNotices.length > 0
          ? `<div class="section-head">
              <h3 class="section-title" style="font-size:14.5px;">待審查與等待接收（非阻塞、非故障）</h3>
              <span class="section-meta">${summary.waitingNotices.length} 項待機中</span>
            </div>
            <div class="task-list" id="waiting-notices-list">
              ${summary.waitingNotices
                .map(
                  (w) => `
                <button type="button" class="task-item" data-floor="${w.floorNumber}">
                  <div class="task-top">
                    <span class="task-id tabular">${escapeHtml(w.title)}</span>
                    <span class="status-pill" data-tone="idle">${w.severity === 'awaiting_review' ? '待獨立審查' : '等待接收'}</span>
                  </div>
                  <div class="source-meta">${escapeHtml(w.detail)}</div>
                </button>
              `
                )
                .join('')}
            </div>`
          : ''
      }

      <!-- Alert List (Genuine Faults, Real Blockers & Stalls ONLY) -->
      <div class="section-head">
        <h3 class="section-title" style="font-size:14.5px;">異常、阻塞與停滯提醒</h3>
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

      <!-- P2 Legal Quota Governance Table -->
      <div class="card" id="p2-quota-card">
        <div class="section-head" style="margin-bottom:8px;">
          <h3 class="section-title" style="font-size:14.5px;">P2 合法額度盤點（零偽造）</h3>
          <span class="section-meta">${isMock ? '模擬模式' : '真實查核'}</span>
        </div>
        <div class="perf-row">
          <div class="perf-head">
            <span class="perf-name">GitHub REST API（官方支援）</span>
            <span class="status-pill" data-tone="${ghRate.status === 'known' ? 'ok' : 'muted'}">
              ${escapeHtml(ghRate.remainingLabel || '未知')}
            </span>
          </div>
          <div class="source-meta">${escapeHtml(ghRate.display || '尚未取得')}</div>
        </div>
        ${QUOTA_POLICY_MATRIX.filter((q) => q.id !== 'github-api')
          .map((q) => {
            const floorObj = snapshot.floors.find((f) => f.id === q.id);
            const label = isMock && floorObj?.quota?.remainingLabel ? floorObj.quota.remainingLabel : '未知';
            const tone = isMock && floorObj?.quota?.isAvailable ? 'warn' : 'muted';
            return `
              <div class="perf-row">
                <div class="perf-head">
                  <span class="perf-name tabular">${q.floor ? `${q.floor}F ` : ''}${escapeHtml(q.name)}</span>
                  <span class="status-pill" data-tone="${tone}">${escapeHtml(label)}</span>
                </div>
                <div class="source-meta">${escapeHtml(q.legalNote)}</div>
              </div>
            `;
          })
          .join('')}
      </div>

      <!-- Interactive State Animation Simulator (STRICTLY ISOLATED TO MOCK MODE) -->
      <div class="card">
        <div class="section-head" style="margin-bottom:8px;">
          <h3 class="section-title" style="font-size:14.5px;">5 態動畫展示器（僅限模擬模式）</h3>
        </div>
        ${
          isMock
            ? `<p style="margin:0 0 10px;font-size:12px;color:var(--ink-secondary);">
                目前為完全隔離的模擬沙盒，可自由切換各樓層狀態檢視 5 種人物動畫（不影響真實資料）。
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
                    <option value="working" ${simStatus === 'working' ? 'selected' : ''}>執行中</option>
                    <option value="idle" ${simStatus === 'idle' ? 'selected' : ''}>正常待命</option>
                    <option value="blocked" ${simStatus === 'blocked' ? 'selected' : ''}>阻塞中</option>
                    <option value="error" ${simStatus === 'error' ? 'selected' : ''}>異常</option>
                    <option value="no_data" ${simStatus === 'no_data' ? 'selected' : ''}>未知／無資料</option>
                  </select>
                </div>
                <div class="sim-row">
                  <button type="button" class="btn-primary" style="flex:1;" data-action="apply-sim" id="sim-apply-btn">套用並查看總部</button>
                  <button type="button" class="btn-secondary" data-action="reset-sim" id="sim-reset-btn">重設模擬</button>
                </div>
              </div>`
            : `<p style="margin:0 0 10px;font-size:12px;color:var(--ink-secondary);">
                真實資料模式下停用狀態覆寫，以防混淆真實與模擬。切換至「模擬」模式即可測試 5 種人物動畫。
              </p>
              <button type="button" class="btn-secondary" style="width:100%;" data-mode="mock" id="switch-to-mock-btn">切換至模擬展示模式</button>`
        }
      </div>

      <div class="honesty-note">
        <strong>系統與安全（V${escapeHtml(appVersion)}）：</strong>${escapeHtml(swStatus)} · 渲染架構：${escapeHtml(sceneAdapter?.activeLabel || '2.5D')}（預留 3D 介面）· 公開資料採正面白名單過濾，不含憑證與私人內容。
      </div>
    </section>
  `;
}

/**
 * Tab 4: 績效 (Performance View — Explicit sample size `n` + statistical scope + 3-way separated timestamps)
 */
export function renderPerformanceView({ snapshot, summary, nowMs }) {
  const isMock = Boolean(snapshot.isMock);
  const trackedFloors = snapshot.floors.filter((f) => typeof f.workMinutesToday === 'number');
  const totalMinutes = trackedFloors.length > 0 ? trackedFloors.reduce((acc, f) => acc + f.workMinutesToday, 0) : null;
  const totalDone = snapshot.tasks.filter((t) => t.state === 'completed').length;

  return `
    <section class="view-section" aria-label="團隊績效與工時">
      <div class="section-head">
        <h2 class="section-title">團隊績效與樣本統計</h2>
        ${isMock ? `<span class="mock-tag">模擬展示</span>` : `<span class="real-tag">真實資料</span>`}
      </div>

      <div class="kpi-grid tabular">
        <div class="kpi-tile">
          <p class="kpi-label">已回報工時</p>
          <p class="kpi-value">${totalMinutes !== null ? formatDurationMinutes(totalMinutes) : '未知'}</p>
          <p class="kpi-sub">${totalMinutes !== null ? '僅計算已回報席位' : 'GitHub API 不提供工時（不偽造）'}</p>
        </div>
        <div class="kpi-tile">
          <p class="kpi-label">去重完成任務</p>
          <p class="kpi-value">${totalDone} 項</p>
          <p class="kpi-sub">待命 ${summary.counts.idle} · 待審／待收 ${(summary.counts.awaiting_review || 0) + (summary.counts.pending_ack || 0)} · 停滯 ${summary.counts.stalled}</p>
        </div>
      </div>

      <div class="honesty-note">
        <strong>P2 統計正確性原則：</strong>所有通過率皆明確標示<strong>樣本數（n）與統計範圍</strong>；同任務 ID 嚴格去重不重複計數；「待審查」與「等待接收」獨立統計且不報阻塞或故障；GitHub 活動與歷史自報絕不當作持續心跳或即時在線。
      </div>

      <div class="card">
        <div class="section-head" style="margin-bottom:8px;">
          <h3 class="section-title" style="font-size:14.5px;">各樓層通過率、樣本與活動</h3>
          <span class="section-meta">${isMock ? '模擬展示' : '真實核實'}</span>
        </div>
        ${snapshot.floors
          .map((f) => {
            const stall = evaluateStallStatus(f, nowMs);
            const meta = STATUS_META[f.status] || STATUS_META.no_data;
            const n = typeof f.passSampleCount === 'number' ? f.passSampleCount : 0;
            const hasRate = typeof f.passRatePercent === 'number' && n > 0;
            const rateLabel = hasRate ? `通過率 ${f.passRatePercent}%（n=${n}）` : `未知（n=${n}）`;
            const scopeLabel = f.passScopeLabel || (n > 0 ? '已結案任務紀錄' : '尚無已結案紀錄');
            const isAwaitingReview =
              f.status === 'awaiting_review' ||
              (f.status === 'blocked' && (f.currentTask?.state === 'awaiting_review' || f.reviewPending === true));
            const isPendingAck =
              f.status === 'pending_ack' ||
              (f.status === 'blocked' && f.ackStatus === 'PENDING_ACK');
            const dotMon = !isMock && f.floor === 6 && f.dotMonitor ? f.dotMonitor : null;
            const continuousHeartbeat = f.continuousHeartbeatAt || (isMock ? f.aiHeartbeatAt : null) || null;

            return `
              <div class="perf-row">
                <div class="perf-head">
                  <span class="perf-name tabular">${f.floor}F ${escapeHtml(f.name)}</span>
                  <div style="display:flex;gap:5px;align-items:center;">
                    ${
                      dotMon
                        ? `<span class="status-pill" data-tone="${dotMon.state === 'valid' ? 'idle' : 'warn'}">${dotMon.state === 'valid' ? '單次查核' : dotMon.state === 'stale' ? '查核已過期' : '缺／無效'}</span>`
                        : isAwaitingReview
                          ? `<span class="status-pill" data-tone="idle">待審查</span>`
                          : isPendingAck
                            ? `<span class="status-pill" data-tone="idle">待接收</span>`
                            : f.status === 'idle'
                              ? `<span class="status-pill" data-tone="idle">正常待命</span>`
                              : stall.isStalled
                                ? `<span class="stall-chip">疑似停滯</span>`
                                : `<span class="status-pill" data-tone="${meta.tone}">${meta.shortLabel}</span>`
                    }
                    <span class="section-meta tabular">${rateLabel}</span>
                  </div>
                </div>
                ${
                  hasRate
                    ? `<div class="progress-track">
                        <div class="progress-fill" data-tone="${stall.isStalled ? 'danger' : meta.tone}" style="width:${f.passRatePercent}%"></div>
                      </div>`
                    : ''
                }
                <div class="source-meta">統計範圍：${escapeHtml(scopeLabel)}</div>
                <div class="perf-stats tabular">
                  <span>GitHub 活動：${f.githubLastActivityAt ? formatRelativeTime(f.githubLastActivityAt, nowMs) : '未知'}</span>
                  <span>自報工作：${f.selfReportedWorkAt ? formatRelativeTime(f.selfReportedWorkAt, nowMs) : '未自報'}</span>
                  <span>持續心跳：${continuousHeartbeat ? formatRelativeTime(continuousHeartbeat, nowMs) : '未接入'}</span>
                </div>
                <div class="source-meta">
                  來源：${escapeHtml(f.dataSource?.label || '未串接')} · 工時：${formatDurationMinutes(f.workMinutesToday)}
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}
