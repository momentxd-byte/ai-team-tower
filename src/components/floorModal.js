import {
  STATUS_META,
  ACK_META,
  evaluateStallStatus,
  formatDurationMinutes,
  formatRelativeTime,
  formatTimestampTpe,
  formatShortSha
} from '../data/statusRules.js';
import { isAllowedPublicUrl } from '../data/whitelist.js';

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
  if (
    result === '待驗收' ||
    result === '有條件通過' ||
    String(result || '').includes('NOT RUN') ||
    String(result || '').includes('待獨立審查')
  ) {
    return 'warn';
  }
  return '';
}

function verdictTone(verdict) {
  if (verdict === 'PASS') return 'ok';
  if (verdict === 'FAIL') return 'danger';
  return 'warn';
}

function formatEvidenceLinkLabel(url) {
  const mComment = String(url).match(/\/issues\/(\d+)#issuecomment-(\d+)$/);
  if (mComment) return `Issue #${mComment[1]} 留言 ${mComment[2]}`;
  const mIssue = String(url).match(/\/issues\/(\d+)$/);
  if (mIssue) return `Issue #${mIssue[1]}`;
  return '公開證據連結';
}

function renderDotMonitorSection(dot, nowMs) {
  if (!dot) return '';
  const isOk = dot.state === 'valid' || dot.state === 'stale';
  const freshnessTone =
    dot.freshnessState === 'fresh'
      ? 'ok'
      : dot.freshnessState === 'aging'
        ? 'idle'
        : dot.freshnessState === 'stale'
          ? 'warn'
          : 'danger';

  const safeCommentLink =
    dot.commentUrl && isAllowedPublicUrl(dot.commentUrl)
      ? `<a href="${escapeHtml(dot.commentUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent-primary);text-decoration:underline;word-break:break-all;">Issue #${dot.issueNumber} Comment ${dot.commentId}</a>`
      : `Issue #${dot.issueNumber}${dot.commentId ? ` Comment ${dot.commentId}` : ''}`;

  return `
    <div id="dot-monitor-panel" style="margin-top:12px;">
      <div class="section-head" style="margin-bottom:8px;">
        <h3 class="section-title" style="font-size:14.5px;">6F Dot 唯讀監控報告（${escapeHtml(dot.schema)}）</h3>
        <span class="status-pill" data-tone="${freshnessTone}">${escapeHtml(dot.state === 'valid' ? '單次查核' : dot.state === 'stale' ? '已過期' : dot.state === 'invalid' ? '無效拒收' : '缺資料')}</span>
      </div>

      <div class="honesty-note" style="margin-bottom:10px;">
        <strong>資料通道：</strong><span class="status-pill" data-tone="${dot.sourceKind === 'live_patrol' ? 'info' : 'warn'}" style="margin-right:4px;">${escapeHtml(dot.sourceLabel || (dot.issueNumber === 11 ? '本次巡查資料（Issue #11）' : '歷史證據（Issue #8）'))}</span>${escapeHtml(dot.executionLabel)} · <strong>持續監控：${escapeHtml(dot.continuousMonitoringStatus || 'NOT RUN')}</strong> · 不宣稱 24 小時在線，亦不得把查核時間或 GitHub 寫入時間當作即時心跳；未開放 Dot 派工。
      </div>

      <div class="detail-list">
        <div class="detail-cell">
          <p class="detail-key">實際查核時間（observed_at）</p>
          <p class="detail-val tabular">${dot.observedAt ? formatTimestampTpe(dot.observedAt) : '缺資料'}</p>
          <p class="source-meta tabular" style="margin:2px 0 0;">${dot.observedAt ? `${formatRelativeTime(dot.observedAt, nowMs)} · ${escapeHtml(dot.observedAt)}` : '無合法查核時間'}</p>
        </div>

        <div class="detail-cell">
          <p class="detail-key">GitHub 寫入時間（非心跳）</p>
          <p class="detail-val tabular">${dot.githubWrittenAt ? formatTimestampTpe(dot.githubWrittenAt) : '缺資料'}</p>
          <p class="source-meta tabular" style="margin:2px 0 0;">${dot.githubWrittenAt ? `${formatRelativeTime(dot.githubWrittenAt, nowMs)} · ${escapeHtml(dot.githubWrittenAt)}` : '尚未寫入'}</p>
        </div>

        <div class="detail-cell full">
          <p class="detail-key">資料新鮮度與連線型態</p>
          <p class="detail-val ${dot.state === 'stale' || dot.state === 'invalid' ? 'warn' : ''}">${escapeHtml(dot.freshnessLabel)}</p>
          <p class="source-meta" style="margin:2px 0 0;">
            來源：${safeCommentLink} · 持續監控：<strong>${escapeHtml(dot.continuousMonitoringStatus || 'NOT RUN')}</strong>${dot.isOfflineSnapshot ? ' · 目前為離線／快取快照' : ''}${
              dot.historicalCommentUrl && isAllowedPublicUrl(dot.historicalCommentUrl)
                ? ` · 歷史證據保留：<a href="${escapeHtml(dot.historicalCommentUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent-primary);text-decoration:underline;">Issue #8 歷史紀錄</a>${dot.historicalObservedAt ? `（${escapeHtml(formatTimestampTpe(dot.historicalObservedAt))}）` : ''}`
                : ''
            }
          </p>
        </div>

        <div class="detail-cell full">
          <p class="detail-key">監控範圍與總判定</p>
          <p class="detail-val">${escapeHtml(dot.scope || '缺資料')}</p>
          <p class="source-meta tabular" style="margin:3px 0 0;">
            報告判定：<strong>${escapeHtml(dot.verdict || '無')}</strong>${dot.verdictScope ? `（${escapeHtml(dot.verdictScope)}）` : ''} · 獨立審查：<strong>${escapeHtml(dot.reviewStatus || 'NOT RUN')}</strong> · 明細：PASS ${dot.counts?.pass ?? 0} / FAIL ${dot.counts?.fail ?? 0} / NOT RUN ${dot.counts?.notRun ?? 0}
          </p>
        </div>

        ${
          !isOk && dot.validationErrors && dot.validationErrors.length > 0
            ? `<div class="detail-cell full">
                <p class="detail-key">驗證拒絕／缺資料原因</p>
                <ul class="install-steps" style="margin:4px 0 0;">
                  ${dot.validationErrors.map((e) => `<li style="color:var(--status-danger);">${escapeHtml(e)}</li>`).join('')}
                </ul>
              </div>`
            : ''
        }

        ${
          isOk && Array.isArray(dot.results) && dot.results.length > 0
            ? `<div class="detail-cell full">
                <p class="detail-key">逐項查核結果（PASS / FAIL / NOT RUN 與公開證據連結）</p>
                <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">
                  ${dot.results
                    .map((r) => {
                      const links = (r.evidence || [])
                        .filter((u) => isAllowedPublicUrl(u))
                        .map(
                          (u) =>
                            `<a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer" class="sha-chip" style="color:var(--accent-primary);text-decoration:none;">${escapeHtml(formatEvidenceLinkLabel(u))} ↗</a>`
                        )
                        .join(' ');
                      return `
                        <div style="padding:7px 8px;border-radius:8px;background:var(--surface-page);border:1px solid var(--border-subtle);">
                          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                            <span style="font-size:12px;font-weight:700;color:var(--ink-primary);">${escapeHtml(r.item)}</span>
                            <span class="status-pill" data-tone="${verdictTone(r.verdict)}">${escapeHtml(r.verdict)}</span>
                          </div>
                          <p class="source-meta" style="margin:4px 0 0;color:var(--ink-secondary);">${escapeHtml(r.details)}</p>
                          ${links ? `<div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:5px;">${links}</div>` : ''}
                        </div>
                      `;
                    })
                    .join('')}
                </div>
              </div>`
            : ''
        }

        <div class="detail-cell full">
          <p class="detail-key">異常回報（Anomalies）</p>
          ${
            Array.isArray(dot.anomalies) && dot.anomalies.length > 0
              ? `<ul class="install-steps" style="margin:4px 0 0;">${dot.anomalies.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ul>`
              : `<p class="detail-val">目前無異常紀錄</p>`
          }
        </div>

        <div class="detail-cell full">
          <p class="detail-key">阻礙回報（Blockers）</p>
          ${
            Array.isArray(dot.blockers) && dot.blockers.length > 0
              ? `<ul class="install-steps" style="margin:4px 0 0;">${dot.blockers.map((b) => `<li style="color:var(--status-warn);">${escapeHtml(b)}</li>`).join('')}</ul>`
              : `<p class="detail-val">目前無阻礙紀錄</p>`
          }
        </div>
      </div>
    </div>
  `;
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
            const isAwaitingReview =
              f.status === 'awaiting_review' ||
              (f.status === 'blocked' && (f.currentTask?.state === 'awaiting_review' || f.reviewPending === true));
            const isPendingAck =
              f.status === 'pending_ack' ||
              (f.status === 'blocked' && f.ackStatus === 'PENDING_ACK');
            const dotMon = f.floor === 6 && f.dotMonitor ? f.dotMonitor : null;
            const pillLabel = dotMon
              ? dotMon.state === 'valid'
                ? '單次查核'
                : dotMon.state === 'stale'
                  ? '已過期'
                  : dotMon.state === 'invalid'
                    ? '無效'
                    : '缺資料'
              : isAwaitingReview
                ? '待審查'
                : isPendingAck
                  ? '待接收'
                  : meta.shortLabel;
            const taskLabel = dotMon
              ? `${dotMon.executionLabel} · 持續監控 NOT RUN`
              : f.currentTask
                ? `[${f.currentTask.id}] ${f.currentTask.title}`
                : f.status === 'idle'
                  ? '目前無指派任務（正常待命）'
                  : '未知（尚無回報任務）';
            const lastReport = dotMon
              ? dotMon.observedAt
              : f.githubLastActivityAt || f.selfReportedWorkAt;
            const lastReportPrefix = dotMon ? '實際查核' : '最近紀錄';
            return `
              <button type="button" class="task-item" data-floor="${f.floor}" id="boss-overview-row-${f.floor}f">
                <div class="task-top">
                  <span class="task-id tabular">${f.floor}F ${escapeHtml(f.name)}</span>
                  <div style="display:flex;gap:4px;align-items:center;">
                    ${f.ackStatus && f.ackStatus !== 'NONE' ? `<span class="status-pill" data-tone="${ack.tone}">${ack.label}</span>` : ''}
                    <span class="status-pill" data-tone="${meta.tone}"><span class="dot"></span>${escapeHtml(pillLabel)}</span>
                  </div>
                </div>
                <p class="task-title" style="font-size:13px;">${escapeHtml(taskLabel)}</p>
                <div class="source-meta">成果：${escapeHtml(f.latestOutcome || '無紀錄')}</div>
                ${
                  f.blockerReason
                    ? `<div class="task-blocker-note ${f.status === 'error' ? 'is-error' : ''}" style="font-size:11.5px;">
                        ${isAwaitingReview || isPendingAck ? '狀態說明：' : '阻塞／說明：'}${escapeHtml(f.blockerReason)}
                      </div>`
                    : ''
                }
                <div class="source-meta tabular" style="display:flex;justify-content:space-between;gap:6px;">
                  <span>${lastReportPrefix}：${lastReport ? formatRelativeTime(lastReport, nowMs) : '未知'}</span>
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
 * Render Floor Detail Bottom Sheet content with all P2/P3/V0.3.3 fields strictly separated.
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
  const selfReportedWorkAt = floor.selfReportedWorkAt || null;
  const continuousHeartbeat = floor.continuousHeartbeatAt || (isMock ? floor.aiHeartbeatAt : null) || null;
  const dotMon = !isMock && floor.floor === 6 && floor.dotMonitor ? floor.dotMonitor : null;
  const isAwaitingReview =
    floor.status === 'awaiting_review' ||
    (floor.status === 'blocked' && (task?.state === 'awaiting_review' || floor.reviewPending === true));
  const isPendingAck =
    floor.status === 'pending_ack' ||
    (floor.status === 'blocked' && floor.ackStatus === 'PENDING_ACK');

  const topStatusText = dotMon
    ? dotMon.state === 'valid'
      ? '人工單次查核完成（持續監控 NOT RUN）'
      : dotMon.state === 'stale'
        ? '單次查核已過期（非即時）'
        : dotMon.state === 'invalid'
          ? '報告驗證失敗（已拒收）'
          : '缺資料（無合法監控報告）'
    : isPendingAck
      ? '等待接收（未 ACK・非阻塞）'
      : isAwaitingReview
        ? '待獨立審查（非執行中・非阻塞）'
        : `${meta.label} · ${meta.activityDesc}`;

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
        <span class="dot"></span>${escapeHtml(topStatusText)}
      </span>
      <span class="status-pill" data-tone="${ack.tone}">${ack.label}</span>
      ${dotMon ? `<span class="status-pill" data-tone="warn">持續監控 NOT RUN</span>` : ''}
      ${stall.isStalled ? `<span class="stall-chip">⚠ 疑似停滯</span>` : ''}
      ${isMock ? `<span class="mock-tag">模擬展示</span>` : `<span class="real-tag">真實資料</span>`}
    </div>

    ${dotMon ? renderDotMonitorSection(dotMon, nowMs) : ''}

    <div class="detail-list" style="${dotMon ? 'margin-top:10px;' : ''}">
      <div class="detail-cell full">
        <p class="detail-key">目前任務</p>
        <p class="detail-val">
          ${
            dotMon
              ? `[${escapeHtml(dotMon.taskId)}] 6F Dot 唯讀監控接入驗證（單次查核，非派工）`
              : task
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
          task?.deliveryHistory && task.deliveryHistory.length > 0
            ? `<div class="source-meta tabular" style="margin:5px 0 0;">
                多輪作者交付歷程（共 ${task.deliveryHistory.length} 輪，最新 ${task.latestDeliveredAt ? formatTimestampTpe(task.latestDeliveredAt) : '—'}）：
                ${task.deliveryHistory
                  .map(
                    (d) =>
                      `第 ${d.round} 輪 ${d.sha ? `<code>${escapeHtml(formatShortSha(d.sha))}</code> ` : ''}(${formatTimestampTpe(d.deliveredAt)})`
                  )
                  .join(' → ')}
              </div>`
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
        <p class="detail-key">${dotMon ? '平台證據（GitHub 寫入）' : '平台證據（GitHub 活動）'}</p>
        <p class="detail-val tabular">${ghActivity ? formatRelativeTime(ghActivity, nowMs) : '未知'}</p>
        <p class="source-meta tabular" style="margin:2px 0 0;">${ghActivity ? formatTimestampTpe(ghActivity) : '無 GitHub 事件'}</p>
      </div>

      <div class="detail-cell">
        <p class="detail-key">自報工作時間（非心跳）</p>
        <p class="detail-val tabular">${selfReportedWorkAt ? formatRelativeTime(selfReportedWorkAt, nowMs) : '未自報'}</p>
        <p class="source-meta tabular" style="margin:2px 0 0;">${selfReportedWorkAt ? formatTimestampTpe(selfReportedWorkAt) : '歷史自報絕不當作即時在線'}</p>
      </div>

      <div class="detail-cell full">
        <p class="detail-key">持續心跳（即時在線監測）</p>
        <p class="detail-val tabular">${continuousHeartbeat ? formatRelativeTime(continuousHeartbeat, nowMs) : '未回報心跳（未接入持續心跳）'}</p>
        <p class="source-meta tabular" style="margin:2px 0 0;">${continuousHeartbeat ? formatTimestampTpe(continuousHeartbeat) : '平台寫入與自報工作時間均非持續心跳，不宣稱即時在線'}</p>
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
