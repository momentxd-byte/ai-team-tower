import { createMockSnapshot } from './mockData.js';
import { VALID_STATUSES } from './statusRules.js';

/**
 * Pluggable DataProvider interface for AI Team Tower.
 * v1 ships with MockTowerProvider (explicitly marked `isMock: true`).
 * v2 can switch to RemoteJsonProvider pointing to a read-only telemetry JSON endpoint
 * without modifying any UI components.
 */

export class MockTowerProvider {
  constructor() {
    this.mode = 'mock';
    this.name = '模擬資料提供者 (Mock v1)';
    this.overrides = new Map();
  }

  async fetchSnapshot(nowMs = Date.now()) {
    const snapshot = createMockSnapshot(nowMs);
    for (const floor of snapshot.floors) {
      const overrideStatus = this.overrides.get(floor.floor);
      if (overrideStatus && VALID_STATUSES.includes(overrideStatus)) {
        floor.status = overrideStatus;
        if (overrideStatus === 'no_data') {
          floor.currentTask = null;
          floor.lastHeartbeat = null;
          floor.workMinutesToday = null;
          floor.blockerReason = null;
          floor.acceptanceResult = '無資料';
        } else if (overrideStatus === 'idle') {
          floor.currentTask = null;
          floor.blockerReason = null;
          floor.lastHeartbeat = new Date(nowMs - 120000).toISOString();
        } else if (overrideStatus === 'blocked') {
          floor.blockerReason = floor.blockerReason || '模擬展示：等待前置審查或資源解鎖';
          floor.lastHeartbeat = new Date(nowMs - 180000).toISOString();
        } else if (overrideStatus === 'error') {
          floor.blockerReason = floor.blockerReason || '模擬展示：回報異常警示，需人工檢修';
          floor.lastHeartbeat = new Date(nowMs - 240000).toISOString();
        } else if (overrideStatus === 'working') {
          floor.blockerReason = null;
          floor.lastHeartbeat = new Date(nowMs - 60000).toISOString();
          if (!floor.currentTask) {
            floor.currentTask = {
              id: `DEMO-${floor.floor}F`,
              title: `${floor.roomTitle} 模擬展示運作任務`,
              progress: 55,
              startedAt: new Date(nowMs - 15 * 60000).toISOString(),
              lastProgressAt: new Date(nowMs - 2 * 60000).toISOString()
            };
          }
        }
      }
    }
    return snapshot;
  }

  setFloorStatusPreview(floorNumber, status) {
    if (!VALID_STATUSES.includes(status)) return;
    this.overrides.set(floorNumber, status);
  }

  resetPreviews() {
    this.overrides.clear();
  }
}

/**
 * Reserved v2 adapter for connecting real telemetry JSON (e.g. GitHub raw/API or backend proxy).
 * Fails closed without fabricating progress, heartbeat, or quota if endpoint is unconfigured.
 */
export class RemoteJsonProvider {
  constructor(endpointUrl = '') {
    this.mode = 'remote';
    this.name = '真實資料串接介面 (預留)';
    this.endpointUrl = endpointUrl;
  }

  async fetchSnapshot() {
    if (!this.endpointUrl) {
      throw new Error('尚未設定真實資料端點（v1 僅預留介面，不偽造即時資料）');
    }
    const res = await fetch(this.endpointUrl, {
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
    if (!res.ok) {
      throw new Error(`遠端端點回應異常：HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data || !Array.isArray(data.floors)) {
      throw new Error('遠端資料格式不符合 tower-telemetry/v1 規範');
    }
    return { ...data, isMock: false };
  }
}

export function createDefaultProvider() {
  return new MockTowerProvider();
}
