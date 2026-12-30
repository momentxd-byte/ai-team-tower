import {
  STATUS_META,
  ACK_META,
  evaluateStallStatus,
  formatDurationMinutes,
  formatRelativeTime,
  formatTimestampTpe,
  formatShortSha
} from '../data/statusRules.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function acceptanceTone(result) {
  if (result === 'PASS') return 'ok';
  if (result === 'FAIL' || result === 'BLOCKED') return 'danger';
  if (result === '待驗收' || result === '有條件通過') return 'warn';
  return '';
}

/**
 * P3: Enhanced 7F Executive Boss Overview listing all 6 AI offices (6F-1F) cleanly inside 7F sheet.
 */
function renderBossTeamOverview(allFloors, nowMs) {
  const aiFloors = allFloors.filter((f) => f.floor < 7);
  if (aiFloors.length === 0) return '';

  return `
    <div style="margin-top:14px;">
      <div class="section-head" style="margin-bottom:8px;">
        <h3 class="section-title" style="font-size:14.5px;">老闆全團隊總覽（6F–1F）</h3>
        <span class="section-meta">點擊切換樓層</span>
      </div>
      <div class="task-list">
        ${aiFloors
          .map((f) => {
            const meta = STATUS_META[f.status] || STATUS_META.no_data;
            const ack = ACK_META[f.ackStatus] || ACK_META.NONE;
            const taskLabel = f.currentTask
              ? `[${f.currentTask.id}] ${f.currentTask.title}`
              : f.status === 'idle'
                ? '目前無指派任務（正常待命）'
                : '未知（尚無回報任務）';
            const lastReport = f.aiHeartbeatAt || f.githubLastActivityAt;
            return `
              <button type="button" class="task-item" data-floor="${f.floor}" id="boss-overview-row-${f.floor}f">
                <div class="task-top">
                  <span class="task-id tabular">${f.floor}F ${escapeHtml(f.name)}</span>
                  <div style="display:flex;gap:4px;align-items:center;">
                    ${f.ackStatus && f.ackStatus !== 'NONE' ? `<span class="status-pill" data-tone="${ack.tone}">${ack.label}</span>` : ''}
                    <span class="status-pill" data-tone="${meta.tone}"><span class="dot"></span>${meta.shortLabel}</span>
                  </div>
                </div>
                <p class="task-title" style="font-size:13px;">${escapeHtml(taskLabel)}</p>
                <div class="source-meta">成果：${escapeHtml(f.latestOutcome || '無紀錄')}</div>
                ${
                  f.blockerReason
                    ? `<div class="task-blocker-note ${f.status === 'error' ? 'is-error' : ''}" style="font-size:11.5px;">
                        阻塞：${escapeHtml(f.blockerReason)}
                      </div>`
                    : ''
                }
                <div class="source-meta tabular" style="display:flex;justify-content:space-between;gap:6px;">
                  <span>最後回報：${lastReport ? formatRelativeTime(lastReport, nowMs) : '未知'}</span>
                  <span>驗收：${escapeHtml(f.acceptanceResult || '未知')}</span>
                </div>
              </button>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

/**
 * Render Floor Detail Bottom Sheet content with all P2/P3 fields strictly separated.
 */
export function renderFloorDetailSheet(floor, allFloors = [], nowMs = Date.now()) {
  const meta = STATUS_META[floor.status] || STATUS_META.no_data;
  const ack = ACK_META[floor.ackStatus] || ACK_META.NONE;
  const stall = evaluateStallStatus(floor, nowMs);
  const task = floor.currentTask;
  const progress = typeof task?.progress === 'number' ? task.progress : null;
  const isMock = floor.dataMode === 'mock';
  const sha = task?.sha || floor.commitSha || null;
  const ghActivity = floor.githubLastActivityAt || null;
  const aiHeartbeat = floor.aiHeartbeatAt || null;

  return `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <div>
        <span class="sheet-floor-tag tabular">${floor.floor}F · ${escapeHtml(floor.name)}</span>
        <h2 class="sheet-title" id="sheet-floor-title">${escapeHtml(floor.roomTitle)}</h2>
        <p class="sheet-subtitle">${escapeHtml(floor.role)}</p>
      </div>
      <button type="button" class="sheet-close" data-action="close-sheet" id="sheet-close-btn" aria-label="關閉">✕</button>
    </div>

    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
      <span class="status-pill" data-tone="${meta.tone}">
        <span class="dot"></span>${floor.status === 'blocked' && floor.ackStatus === 'PENDING_ACK' ? '等待接收（未 ACK）' : `${meta.label} · ${meta.activityDesc}`}
      </span>
      <span class="status-pill" data-tone="${ack.tone}">${ack.label}</span>
      ${stall.isStalled ? `<span class="stall-chip">⚠ 疑似停滯</span>` : ''}
      ${isMock ? `<span class="mock-tag">模擬展示</span>` : `<span class="real-tag">真實資料</span>`}
    </div>

    <div class="detail-list">
      <div class="detail-cell full">
        <p class="detail-key">目前任務</p>
        <p class="detail-val">
          ${
            task
              ? `[${escapeHtml(task.id)}] ${escapeHtml(task.title)}`
              : floor.status === 'idle'
                ? '目前無指派任務（正常待命）'
                : '未知／尚無任務回報資料'
          }
        </p>
        ${
          task?.ackedAt
            ? `<p class="source-meta tabular" style="margin:4px 0 0;">本任務已接收（ACK）：${formatTimestampTpe(task.ackedAt)} (+08:00)</p>`
            : ''
        }
        ${
          progress !== null
            ? `<div class="floor-progress-row" style="margin-top:8px;">
                <div class="progress-track">
                  <div class="progress-fill" data-tone="${meta.tone}" style="width:${progress}%"></div>
                </div>
                <span class="floor-progress-pct tabular">${progress}%</span>
              </div>`
            : task
              ? `<p class="source-meta" style="margin:5px 0 0;">進度：未知（未回報百分比，不推測顯示）</p>`
              : ''
        }
      </div>

      <div class="detail-cell">
        <p class="detail-key">GitHub 最後活動</p>
        <p class="detail-val tabular">${ghActivity ? formatRelativeTime(ghActivity, nowMs) : '未知'}</p>
        <p class="source-meta tabular" style="margin:2px 0 0;">${ghActivity ? formatTimestampTpe(ghActivity) : '無 GitHub 事件'}</p>
      </div>

      <div class="detail-cell">
        <p class="detail-key">AI 真實工作心跳</p>
        <p class="detail-val tabular">${aiHeartbeat ? formatRelativeTime(aiHeartbeat, nowMs) : '未回報心跳'}</p>
        <p class="source-meta tabular" style="margin:2px 0 0;">${aiHeartbeat ? formatTimestampTpe(aiHeartbeat) : '與 GitHub 活動分開統計'}</p>
      </div>

      <div class="detail-cell">
        <p class="detail-key">任務／提交 Commit SHA</p>
        <p class="detail-val">${sha ? `<span class="sha-chip">${escapeHtml(formatShortSha(sha))}</span>` : '無'}</p>
        ${sha && sha.length > 10 ? `<p class="source-meta tabular" style="margin:2px 0 0;word-break:break-all;">${escapeHtml(sha.slice(0, 16))}…</p>` : ''}
      </div>

      <div class="detail-cell">
        <p class="detail-key">驗收結果</p>
        <p class="detail-val ${acceptanceTone(floor.acceptanceResult)}">${escapeHtml(floor.acceptanceResult || '未知')}</p>
      </div>

      <div class="detail-cell full">
        <p class="detail-key">最新交付成果</p>
        <p class="detail-val">${escapeHtml(floor.latestOutcome || '尚無成果紀錄')}</p>
      </div>

      <div class="detail-cell full">
        <p class="detail-key">阻塞原因／異常說明</p>
        <p class="detail-val ${floor.blockerReason ? (floor.status === 'error' ? 'danger' : 'warn') : ''}">
          ${escapeHtml(floor.blockerReason || '目前無阻塞或異常')}
        </p>
      </div>

      <div class="detail-cell full">
        <p class="detail-key">停滯與誠實狀態判定</p>
        <p class="detail-val ${stall.isStalled ? 'danger' : ''}">${escapeHtml(stall.reason)}</p>
      </div>

      ${
        floor.identityNote
          ? `<div class="detail-cell full">
              <p class="detail-key">代理身分核驗註記</p>
              <p class="detail-val" style="font-size:12px;">${escapeHtml(floor.identityNote)}</p>
            </div>`
          : ''
      }

      <div class="detail-cell full">
        <p class="detail-key">額度資訊（合法來源查核）</p>
        <p class="detail-val">${escapeHtml(floor.quota?.remainingLabel || '未知')}</p>
        <p class="source-meta" style="margin:3px 0 0;">${escapeHtml(floor.quota?.display || '未知（無官方公開查詢 API）')}</p>
      </div>

      <div class="detail-cell full">
        <p class="detail-key">資料來源與最後更新時間</p>
        <p class="detail-val" style="font-size:12px;">${escapeHtml(floor.dataSource?.label || '未標示來源')}</p>
        <p class="source-meta tabular" style="margin:2px 0 0;">更新時間：${formatTimestampTpe(floor.dataSource?.updatedAt)} (+08:00) · 工時：${formatDurationMinutes(floor.workMinutesToday)}</p>
      </div>
    </div>

    ${floor.floor === 7 ? renderBossTeamOverview(allFloors, nowMs) : ''}
  `;
}

/**
 * Render PWA Install & Version Update Guide Bottom Sheet (Android & iOS + P0 preserved tags).
 */
export function renderPwaInfoSheet({ appVersion, swStatus, canNativeInstall, isStandalone, preservedReleases = [], hasWaitingUpdate = false }) {
  return `
    <div class="sheet-handle"></div>
    <div class="sheet-header">
      <div>
        <span class="sheet-floor-tag">PWA 安裝與更新</span>
        <h2 class="sheet-title">加入手機主畫面</h2>
        <p class="sheet-subtitle">版本 v${escapeHtml(appVersion)} · ${escapeHtml(swStatus)}</p>
      </div>
      <button type="button" class="sheet-close" data-action="close-sheet" aria-label="關閉">✕</button>
    </div>

    ${
      hasWaitingUpdate
        ? `<button type="button" class="btn-primary" style="width:100%;margin-bottom:10px;padding:11px;" data-action="apply-sw-update" id="pwa-sheet-apply-update-btn">發現新版本 — 一鍵立即更新（免重裝）</button>`
        : ''
    }

    ${
      isStandalone
        ? `<div class="honesty-note" style="margin-bottom:10px;"><strong>✓ 目前正以獨立 PWA 模式開啟。</strong>新版本偵測到後可直接一鍵更新，不必重新安裝。</div>`
        : ''
    }

    ${
      canNativeInstall
        ? `<button type="button" class="btn-primary" style="width:100%;margin-bottom:12px;padding:11px;" data-action="trigger-install" id="pwa-install-now-btn">一鍵安裝 AI Team Tower 至主畫面</button>`
        : ''
    }

    <div class="detail-list">
      ${
        preservedReleases.length > 0
          ? `<div class="detail-cell full">
              <p class="detail-key">P0 已保留可回復版本</p>
              ${preservedReleases
                .map(
                  (r) =>
                    `<p class="detail-val" style="font-size:12.5px;margin-top:2px;">Tag <code>${escapeHtml(r.tag)}</code> · <span class="sha-chip">${escapeHtml(formatShortSha(r.sha))}</span>${r.branch ? `（${escapeHtml(r.branch)}）` : ''}</p>`
                )
                .join('')}
            </div>`
          : ''
      }
      <div class="detail-cell full">
        <p class="detail-key">Android（Chrome / Edge）</p>
        <ol class="install-steps">
          <li>以 Chrome 開啟本網址，點擊右上角選單（⋮）。</li>
          <li>選擇「安裝應用程式」或「加到主畫面」。</li>
          <li>後續發版會自動提示更新，點擊「立即更新」即可無痛升級。</li>
        </ol>
      </div>
      <div class="detail-cell full">
        <p class="detail-key">iOS（Safari）</p>
        <ol class="install-steps">
          <li>以 Safari 開啟本網址，點擊底部「分享」圖示。</li>
          <li>往下捲動並點擊「加入主畫面」。</li>
          <li>確認名稱「AI Team Tower」後點擊右上角「加入」。</li>
        </ol>
      </div>
    </div>

    <div style="display:flex;gap:8px;margin-top:12px;">
      <button type="button" class="btn-secondary" style="flex:1;" data-action="check-sw-update" id="pwa-check-update-btn">檢查 PWA 更新</button>
      <button type="button" class="btn-secondary" style="flex:1;" data-action="close-sheet">關閉</button>
    </div>
  `;
}
