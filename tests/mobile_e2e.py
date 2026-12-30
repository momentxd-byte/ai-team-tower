#!/usr/bin/env python3
"""
Mobile Playwright E2E test suite for AI Team Tower V0.3.2 (390x844, 2x DPR, zh-TW).
Verifies:
1. Full version display (V0.3.2 in title, header, monitor footer, and SW cache).
2. Zero console errors, zero page errors, and 0px horizontal overflow across all 4 tabs.
3. Manual refresh button, 60s foreground polling plan, and strict Real/Mock isolation.
4. V0.3.2 protocol/status rendering: incompatible_legacy (Issue #5 not PASS),
   superseded (Issue #4/#2), expired (Issue #1), ACKed in_progress (Issue #6),
   per-task SHA accuracy, separated GitHub activity vs AI heartbeat, and shared-account caveat.
5. 5F/3F/7F bottom sheets and PWA info sheet.
"""

import os
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

PORT = 4175
BASE_URL = f"http://127.0.0.1:{PORT}/"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run_e2e():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(0.8)

    results = []
    console_errors = []
    page_errors = []

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path="/usr/bin/google-chrome",
                args=["--no-sandbox", "--disable-gpu"],
            )
            context = browser.new_context(
                viewport={"width": 390, "height": 844},
                device_scale_factor=2,
                locale="zh-TW",
                timezone_id="Asia/Taipei",
            )
            page = context.new_page()
            # Intercept GitHub API calls with clean 200 OK ETag + rate-limit headers mirroring live repo state
            # so E2E deterministically verifies live hydration, 60s cadence, and 0 console/page errors.
            def handle_github_route(route):
                url = route.request.url
                headers = {
                    "content-type": "application/json",
                    "etag": '"e2e-v032"',
                    "x-ratelimit-limit": "60",
                    "x-ratelimit-remaining": "55",
                    "x-ratelimit-reset": str(int(time.time()) + 3000),
                }
                if "/commits" in url:
                    body = '[{"sha":"d4bdd8ab6c916f1500fe04ec0922f99b4289328d","commit":{"message":"feat(v0.3.1): baseline","committer":{"date":"2026-12-30T01:28:18Z"}}}]'
                elif "/tags" in url:
                    body = '[{"name":"v0.3.0","commit":{"sha":"710da5700496a2de13428eee443aa6454f6e8f81"}},{"name":"v0.2.0","commit":{"sha":"abcaf3ed101d4bd2aa76f321385242f19136f8c3"}},{"name":"v0.1.0","commit":{"sha":"5997dfbcaf99fc53402b228dda01d10ae2b91b49"}}]'
                else:
                    # Empty issues list lets the synced real-snapshot.json tasks/floors remain deterministically hydrated
                    body = "[]"
                route.fulfill(status=200, headers=headers, body=body)

            page.route("https://api.github.com/**", handle_github_route)
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text)
                if msg.type == "error"
                else None,
            )
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(BASE_URL, wait_until="networkidle")
            page.wait_for_selector("#tower-building", timeout=10000)
            page.wait_for_function(
                "!document.getElementById('data-mode-banner-text').textContent.includes('正在自動同步')",
                timeout=10000,
            )

            # Check 1: Full version V0.3.2 in title and mobile header
            title = page.title()
            header_ver = page.locator("#header-app-version").inner_text().strip()
            assert "V0.3.2" in title, f"Title missing V0.3.2: {title}"
            assert header_ver == "V0.3.2", f"Header version mismatch: {header_ver}"
            results.append(("1. Full version V0.3.2 displayed in title & header", "PASS"))

            # Check 2: Tower tab renders all 7 floors & 0px horizontal overflow
            overflow_tower = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            floor_count = page.locator(".floor-unit").count()
            assert overflow_tower <= 0, f"Tower tab horizontal overflow: {overflow_tower}px"
            assert floor_count == 7, f"Expected 7 floors, got {floor_count}"
            results.append(("2. Tower tab renders 7F-1F with 0px overflow", "PASS"))

            # Check 3: Manual refresh button works cleanly & preserves 60s foreground sync
            page.locator("#refresh-data-btn").click()
            page.wait_for_function(
                "!document.getElementById('data-mode-banner-text').textContent.includes('正在自動同步')",
                timeout=10000,
            )
            banner_text = page.locator("#data-mode-banner-text").inner_text()
            assert "60s 自動" in banner_text or "節流" in banner_text, f"Unexpected banner: {banner_text}"
            results.append(("3. Manual refresh & 60s foreground sync banner preserved", "PASS"))

            # Check 4: Tasks tab shows V0.3.2 states (legacy_incompatible, superseded, expired, ACKed)
            page.locator("#nav-tab-tasks").click()
            page.wait_for_selector("#task-filter-historical", timeout=5000)
            overflow_tasks = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow_tasks <= 0, f"Tasks tab overflow: {overflow_tasks}px"

            coop2_text = page.locator("#task-card-TOWER-COOP-002").inner_text()
            assert "格式不相容" in coop2_text and "不默認 PASS" in coop2_text, (
                f"Issue #5 card must show incompatible legacy warning: {coop2_text}"
            )
            coop1_text = page.locator("#task-card-TOWER-COOP-001").inner_text()
            assert "已取代" in coop1_text and "TOWER-COOP-002 (#5)" in coop1_text, (
                f"Issue #4 card must show superseded by #5: {coop1_text}"
            )
            v03_text = page.locator("#task-card-TOWER-V03-REV").inner_text()
            assert "已取代" in v03_text and "710da57" in v03_text, (
                f"Issue #2 card must show superseded & own SHA 710da57: {v03_text}"
            )
            v02_text = page.locator("#task-card-TOWER-V02-REV").inner_text()
            assert "已逾期" in v02_text, f"Issue #1 card must show expired: {v02_text}"

            page.locator("#task-filter-historical").click()
            time.sleep(0.2)
            assert page.locator("#task-card-TOWER-COOP-002").is_visible()
            assert page.locator("#task-card-TOWER-V02-REV").is_visible()
            results.append(("4. Tasks tab historical/superseded/expired/legacy_incompatible & own SHA", "PASS"))

            # Check 5: Monitor tab shows V0.3.2, 60s sync plan, preserved releases, and shared-account caveat
            page.locator("#nav-tab-monitor").click()
            page.wait_for_selector("#p4-handoff-card", timeout=5000)
            overflow_mon = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow_mon <= 0, f"Monitor tab overflow: {overflow_mon}px"
            mon_text = page.locator("#app-view-root").inner_text()
            assert "V0.3.2" in mon_text, "Monitor footer missing V0.3.2"
            assert "每 60 秒" in mon_text, "Monitor missing 60s polling label"
            assert "v0.3.1" in mon_text and "v0.3.0" in mon_text, "Missing preserved releases"
            assert "共用帳號" in mon_text, "Monitor P4 card missing shared-account caveat"
            results.append(("5. Monitor tab V0.3.2, 60s sync, preserved releases & identity caveat", "PASS"))

            # Check 6: Performance tab shows separated GitHub activity vs AI heartbeat & sample n
            page.locator("#nav-tab-performance").click()
            page.wait_for_selector(".perf-row", timeout=5000)
            overflow_perf = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow_perf <= 0, f"Performance tab overflow: {overflow_perf}px"
            perf_text = page.locator("#app-view-root").inner_text()
            assert "GitHub 活動：" in perf_text and "AI 心跳：" in perf_text
            assert "n=3" in perf_text and "n=2" in perf_text
            results.append(("6. Performance tab separates GitHub activity vs AI heartbeat & n counts", "PASS"))

            # Check 7: 5F & 7F Floor Detail Bottom Sheets
            page.locator("#nav-tab-tower").click()
            page.wait_for_selector("#floor-btn-5f", timeout=5000)
            page.locator("#floor-btn-5f").click()
            page.wait_for_selector("#sheet-floor-title", timeout=5000)
            sheet_5f = page.locator("#sheet-panel").inner_text()
            assert "GitHub 最後活動" in sheet_5f and "AI 真實工作心跳" in sheet_5f
            assert "本任務已接收（ACK）" in sheet_5f
            page.locator("#sheet-close-btn").click()
            time.sleep(0.2)

            page.locator("#floor-btn-7f").click()
            page.wait_for_selector("#boss-overview-row-5f", timeout=5000)
            page.locator("#sheet-close-btn").click()
            results.append(("7. 5F post-ACK detail sheet & 7F Boss overview sheet", "PASS"))

            # Check 8: PWA Info Sheet shows v0.3.2 and preserved releases
            page.locator("#pwa-info-btn").click()
            page.wait_for_selector("#pwa-check-update-btn", timeout=5000)
            pwa_text = page.locator("#sheet-panel").inner_text()
            assert "v0.3.2" in pwa_text and "v0.3.1" in pwa_text
            page.locator(".sheet-close").first.click()
            results.append(("8. PWA install/update sheet displays v0.3.2 & rollback versions", "PASS"))

            # Check 9: Strict Real/Mock isolation toggle
            page.locator("#mode-btn-mock").click()
            time.sleep(0.3)
            assert page.locator("#header-mode-badge").inner_text().strip() == "模擬展示"
            page.locator("#mode-btn-real").click()
            time.sleep(0.3)
            assert page.locator("#header-mode-badge").inner_text().strip() == "真實資料"
            results.append(("9. Real/Mock strict isolation toggle works cleanly", "PASS"))

            # Check 10: Service Worker cache v0.3.2-r1 & 0 runtime errors
            sw_info = page.evaluate(
                """async () => {
                    if (!('serviceWorker' in navigator)) return { supported: false };
                    const reg = await navigator.serviceWorker.ready;
                    const keys = await caches.keys();
                    const v032Key = keys.find(k => k.includes('0.3.2'));
                    const cachedCount = v032Key ? (await (await caches.open(v032Key)).keys()).length : 0;
                    return { supported: true, active: Boolean(reg.active), cacheKey: v032Key, cachedCount };
                }"""
            )
            assert sw_info.get("active") is True, f"SW not active: {sw_info}"
            assert sw_info.get("cacheKey") == "ai-team-tower-v0.3.2-r1", f"Bad cache key: {sw_info}"
            assert sw_info.get("cachedCount") == 24, f"Expected 24 cached assets, got {sw_info}"
            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"
            results.append((f"10. SW {sw_info['cacheKey']} cached {sw_info['cachedCount']} assets, 0 console/page errors", "PASS"))

            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=5)

    for name, status in results:
        print(f"[{status}] {name}")
    print(f"MOBILE_E2E_SUMMARY: {len(results)}/{len(results)} PASS (390x844, 2x DPR, zh-TW, 0 console/page errors)")


if __name__ == "__main__":
    run_e2e()
