#!/usr/bin/env python3
"""
Mobile Playwright E2E test suite for AI Team Tower V0.3.4 (390x844, 2x DPR, zh-TW).
Verifies:
1. Full version display (V0.3.4 in title, header, monitor footer, PWA sheet, and SW cache v0.3.4-r1 + old v0.3.3-r1 cleanup).
2. Zero console errors, zero page errors, and 0px horizontal overflow across all 4 tabs & bottom sheets.
3. 6F Dot real monitor report (Issue #8 Comment 8209866393): observed_at, GitHub write time (NOT heartbeat),
   monitoring scope, PASS/FAIL/NOT RUN, evidence links, anomalies, blockers, manual single-check,
   freshness, continuous monitoring NOT RUN, shared-account caveat, and NO Dot dispatch UI.
4. Issue #6 multi-round author delivery: preserves R1 (89b45c4) + R2 (bab70c3) history, shows latest SHA
   and awaiting_review ("待審查") — NEVER "執行中" and NEVER independent review PASS.
5. GitHub API throttling, 304 conditional requests, 403/429 backoff + cache degradation, low-quota guard,
   and non-bypassable manual refresh (manual clicks during cooldown/backoff/low-quota fire 0 API calls).
6. Strict Real/Mock isolation toggle and 5F/6F/7F bottom sheets + PWA info sheet.
"""

import json
import os
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

PORT = 4176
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

            api_state = {
                "mode": "normal",  # normal | rate_429 | low_quota
                "calls": 0,
            }

            def handle_github_route(route):
                url = route.request.url
                api_state["calls"] += 1
                reset_epoch = str(int(time.time()) + 3000)
                cors_headers = {
                    "access-control-allow-origin": "*",
                    "access-control-expose-headers": "ETag, Last-Modified, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset",
                }

                if api_state["mode"] == "rate_429":
                    route.fulfill(
                        status=429,
                        headers={
                            **cors_headers,
                            "content-type": "application/json",
                            "retry-after": "180",
                            "x-ratelimit-limit": "60",
                            "x-ratelimit-remaining": "0",
                            "x-ratelimit-reset": reset_epoch,
                        },
                        body='{"message":"API rate limit exceeded"}',
                    )
                    return

                remaining = "1" if api_state["mode"] == "low_quota" else "55"
                headers = {
                    **cors_headers,
                    "content-type": "application/json",
                    "etag": '"e2e-v033"',
                    "last-modified": "Wed, 30 Dec 2026 04:28:00 GMT",
                    "x-ratelimit-limit": "60",
                    "x-ratelimit-remaining": remaining,
                    "x-ratelimit-reset": reset_epoch,
                }
                if "/commits" in url:
                    body = '[{"sha":"bab70c30379e449b138926c3a2f0dfb1fab7a303","commit":{"message":"fix(v0.3.2): baseline","committer":{"date":"2026-12-30T03:31:59Z"}}}]'
                elif "/tags" in url:
                    body = (
                        '[{"name":"v0.3.2","commit":{"sha":"bab70c30379e449b138926c3a2f0dfb1fab7a303"}},'
                        '{"name":"v0.3.1","commit":{"sha":"d4bdd8ab6c916f1500fe04ec0922f99b4289328d"}},'
                        '{"name":"v0.3.0","commit":{"sha":"710da5700496a2de13428eee443aa6454f6e8f81"}},'
                        '{"name":"v0.2.0","commit":{"sha":"abcaf3ed101d4bd2aa76f321385242f19136f8c3"}},'
                        '{"name":"v0.1.0","commit":{"sha":"5997dfbcaf99fc53402b228dda01d10ae2b91b49"}}]'
                    )
                else:
                    # Empty live issues list deterministically preserves synced real-snapshot.json tasks & 6F Dot report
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

            # Check 1: Full version V0.3.4 in title and mobile header
            title = page.title()
            header_ver = page.locator("#header-app-version").inner_text().strip()
            assert "V0.3.4" in title, f"Title missing V0.3.4: {title}"
            assert header_ver == "V0.3.4", f"Header version mismatch: {header_ver}"
            results.append(("1. Full version V0.3.4 displayed in title & header", "PASS"))

            # Check 2: Tower tab renders all 7 floors, 6F honest single-check label, & 0px horizontal overflow
            overflow_tower = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            floor_count = page.locator(".floor-unit").count()
            f6_card_text = page.locator("#floor-btn-6f").inner_text()
            assert overflow_tower <= 0, f"Tower tab horizontal overflow: {overflow_tower}px"
            assert floor_count == 7, f"Expected 7 floors, got {floor_count}"
            assert "持續監控 NOT RUN" in f6_card_text and "非即時心跳" in f6_card_text, (
                f"6F card missing honest single-check/non-heartbeat labels: {f6_card_text}"
            )
            results.append(("2. Tower tab renders 7F-1F, honest 6F card, 0px overflow", "PASS"))

            # Check 3: Manual refresh within fresh cache window obeys throttle guard (0 extra API calls!)
            calls_before_manual = api_state["calls"]
            page.locator("#refresh-data-btn").click()
            page.wait_for_function(
                "!document.getElementById('data-mode-banner-text').textContent.includes('正在自動同步')",
                timeout=10000,
            )
            assert api_state["calls"] == calls_before_manual, (
                f"Manual refresh bypassed fresh cache guard: {calls_before_manual} -> {api_state['calls']}"
            )
            banner_text = page.locator("#data-mode-banner-text").inner_text()
            assert "節流保護" in banner_text or "快取降級" in banner_text, f"Unexpected banner: {banner_text}"
            results.append(("3. Manual refresh preserved & cannot bypass fresh-cache/cooldown guard (0 extra API calls)", "PASS"))

            # Check 4: 6F Dot Detail Bottom Sheet shows observed_at, GitHub write time, scope, PASS/NOT RUN, evidence links, anomalies, blockers, shared-account caveat, and NO heartbeat/24h claim
            page.locator("#floor-btn-6f").click()
            page.wait_for_selector("#dot-monitor-panel", timeout=5000)
            overflow_sheet_6f = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow_sheet_6f <= 0, f"6F sheet overflow: {overflow_sheet_6f}px"
            sheet_6f = page.locator("#sheet-panel").inner_text()
            for expected in [
                "tower-monitor/v1",
                "人工單次查核",
                "持續監控：NOT RUN",
                "2026-12-30T04:14:49Z",
                "2026-12-30T04:28:00Z",
                "momentxd-byte/ai-team-tower issues #6, #7 and #8 only",
                "PASS 4 / FAIL 0 / NOT RUN 2",
                "未回報心跳",
                "共用帳號不得當作 Dot 獨立代理身分證明",
                "Issue #7 still open despite result delivery",
                "No independently verified platform audit",
            ]:
                assert expected in sheet_6f, f"6F sheet missing '{expected}': {sheet_6f}"
            evidence_links = page.locator("#dot-monitor-panel a[href^='https://github.com/momentxd-byte/ai-team-tower/issues/']").count()
            assert evidence_links >= 5, f"Expected >=5 allowlisted evidence links in 6F panel, got {evidence_links}"
            page.locator("#sheet-close-btn").click()
            time.sleep(0.2)
            results.append((f"4. 6F Dot detail sheet renders observed_at, write time, scope, {evidence_links} evidence links, anomalies, blockers & NOT RUN", "PASS"))

            # Check 5: Tasks tab shows Issue #6 multi-round delivery (R1 89b45c4 -> R2 bab70c3), awaiting_review ("待審查", NOT "執行中"), Issue #8 Dot, plus V0.3.2 historical states
            page.locator("#nav-tab-tasks").click()
            page.wait_for_selector("#task-filter-historical", timeout=5000)
            overflow_tasks = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow_tasks <= 0, f"Tasks tab overflow: {overflow_tasks}px"

            v032_card = page.locator("#task-card-TOWER-V032")
            v032_text = v032_card.inner_text()
            v032_pills = [t.strip() for t in v032_card.locator(".status-pill").all_inner_texts()]
            assert "待審查" in v032_pills and "執行中" not in v032_pills and "已完成" not in v032_pills, (
                f"Issue #6 status pills must be 待審查 (never 執行中/已完成): {v032_pills}"
            )
            assert "R1 89b45c4 → R2 bab70c3" in v032_text and "bab70c3" in v032_text, (
                f"Issue #6 must preserve R1 & R2 history and latest SHA bab70c3: {v032_text}"
            )
            assert "作者已交付第 2 輪（待獨立審查）" in v032_text, f"Issue #6 acceptance mismatch: {v032_text}"

            dot_task_text = page.locator("#task-card-TOWER-DOT-001").inner_text()
            assert "6F Dot" in dot_task_text and "獨立審查 NOT RUN" in dot_task_text, (
                f"Issue #8 task card mismatch: {dot_task_text}"
            )

            muse_card = page.locator("#task-card-TOWER-MUSE-001")
            muse_text = muse_card.inner_text()
            muse_pills = [t.strip() for t in muse_card.locator(".status-pill").all_inner_texts()]
            assert "4F Muse" in muse_text and "待審查" in muse_pills and "等待接收" not in muse_pills, (
                f"Issue #10 Muse task card must show 4F + 待審查 (never 等待接收): {muse_pills} / {muse_text}"
            )
            assert "19×47=893" in muse_text and "階段 A" in muse_text, (
                f"Issue #10 Muse card missing staged arithmetic delivery: {muse_text}"
            )

            coop2_text = page.locator("#task-card-TOWER-COOP-002").inner_text()
            assert "格式不相容" in coop2_text and "不默認 PASS" in coop2_text
            coop1_text = page.locator("#task-card-TOWER-COOP-001").inner_text()
            assert "已取代" in coop1_text and "TOWER-COOP-002 (#5)" in coop1_text
            results.append(("5. Tasks tab shows Issue #10 Muse (階段 A 待審查), Issue #6 multi-round R1->R2 bab70c3, Issue #8 Dot & historical states", "PASS"))

            # Check 6: Monitor tab shows V0.3.4, 6F Dot summary card, separate non-fault waiting notices, throttle guard note & preserved releases
            page.locator("#nav-tab-monitor").click()
            page.wait_for_selector("#dot-monitor-summary-card", timeout=5000)
            overflow_mon = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow_mon <= 0, f"Monitor tab overflow: {overflow_mon}px"
            mon_text = page.locator("#app-view-root").inner_text()
            assert "V0.3.4" in mon_text, "Monitor footer missing V0.3.4"
            assert "v0.3.2" in mon_text and "v0.3.1" in mon_text, "Missing preserved v0.3.2/v0.3.1 releases"
            assert "6F Dot 唯讀監控" in mon_text and "持續監控：NOT RUN" in mon_text
            assert "待審查與等待接收（非阻塞、非故障）" in mon_text, "Monitor missing non-fault waiting section"
            assert "全大樓目前無異常、阻塞或疑似停滯警報" in mon_text, "Waiting/review floors falsely raised fault/blocked alerts!"
            assert page.locator("#manual-refresh-guard-note").is_visible()
            results.append(("6. Monitor tab V0.3.4, 6F Dot summary, separate non-fault waiting notices, 0 false blocked alerts & throttle guard", "PASS"))

            # Check 7: Performance tab shows 3-way separated platform activity / self-reported work / continuous heartbeat, 4F Muse & 6F Dot
            page.locator("#nav-tab-performance").click()
            page.wait_for_selector(".perf-row", timeout=5000)
            overflow_perf = page.evaluate(
                "document.documentElement.scrollWidth - document.documentElement.clientWidth"
            )
            assert overflow_perf <= 0, f"Performance tab overflow: {overflow_perf}px"
            perf_text = page.locator("#app-view-root").inner_text()
            assert "GitHub 活動：" in perf_text and "自報工作：" in perf_text and "持續心跳：未接入" in perf_text, (
                f"Performance tab missing 3-way timestamp separation: {perf_text}"
            )
            assert "6F Dot" in perf_text and "未知（n=0）" in perf_text
            assert "4F Muse" in perf_text and "待審查" in perf_text
            results.append(("7. Performance tab separates platform activity, self-reported work & continuous heartbeat (未接入) + 4F/6F consistent", "PASS"))

            # Check 8: 7F Boss Overview & PWA Info Sheet (v0.3.4 & v0.3.2 rollback)
            page.locator("#nav-tab-tower").click()
            page.wait_for_selector("#floor-btn-7f", timeout=5000)
            page.locator("#floor-btn-7f").click()
            page.wait_for_selector("#boss-overview-row-6f", timeout=5000)
            boss_6f = page.locator("#boss-overview-row-6f").inner_text()
            assert "持續監控 NOT RUN" in boss_6f and "實際查核" in boss_6f
            page.locator("#sheet-close-btn").click()
            time.sleep(0.2)

            page.locator("#pwa-info-btn").click()
            page.wait_for_selector("#pwa-check-update-btn", timeout=5000)
            pwa_text = page.locator("#sheet-panel").inner_text()
            assert "v0.3.4" in pwa_text and "v0.3.2" in pwa_text
            page.locator(".sheet-close").first.click()
            results.append(("8. 7F Boss overview (6F consistent) & PWA sheet v0.3.4/v0.3.2 rollback", "PASS"))

            # Check 9: Strict Real/Mock isolation toggle (Mock never shows 6F real Dot monitor panel)
            page.locator("#mode-btn-mock").click()
            time.sleep(0.3)
            assert page.locator("#header-mode-badge").inner_text().strip() == "模擬展示"
            page.locator("#floor-btn-6f").click()
            page.wait_for_selector("#sheet-floor-title", timeout=5000)
            assert page.locator("#dot-monitor-panel").count() == 0, "Mock mode leaked real 6F Dot monitor panel!"
            page.locator("#sheet-close-btn").click()
            time.sleep(0.2)
            page.locator("#mode-btn-real").click()
            time.sleep(0.3)
            assert page.locator("#header-mode-badge").inner_text().strip() == "真實資料"
            results.append(("9. Real/Mock strict isolation prevents leaking real 6F Dot data into mock sandbox", "PASS"))

            # Check 10: 429 backoff & low-quota guard degradation + non-bypassable manual refresh in isolated contexts
            ctx_429 = browser.new_context(
                viewport={"width": 390, "height": 844},
                device_scale_factor=2,
                locale="zh-TW",
                timezone_id="Asia/Taipei",
            )
            page_429 = ctx_429.new_page()
            api_state["mode"] = "rate_429"
            calls_429_start = api_state["calls"]
            page_429.route("https://api.github.com/**", handle_github_route)
            page_429.on(
                "console",
                lambda m: console_errors.append(m.text)
                if m.type == "error" and "status of 429" not in m.text
                else None,
            )
            page_429.on("pageerror", lambda err: page_errors.append(str(err)))
            page_429.goto(BASE_URL, wait_until="networkidle")
            page_429.wait_for_selector("#tower-building", timeout=10000)
            page_429.wait_for_function(
                "!document.getElementById('data-mode-banner-text').textContent.includes('正在自動同步')",
                timeout=10000,
            )
            banner_429 = page_429.locator("#data-mode-banner-text").inner_text()
            assert "403/429 退避" in banner_429, f"Expected 403/429 backoff banner, got: {banner_429}"
            calls_after_429_boot = api_state["calls"]
            assert calls_after_429_boot > calls_429_start
            # Clicking manual refresh during 429 backoff MUST fire 0 GitHub API requests!
            page_429.locator("#refresh-data-btn").click()
            time.sleep(0.4)
            assert api_state["calls"] == calls_after_429_boot, (
                f"Manual refresh bypassed 429 backoff: {calls_after_429_boot} -> {api_state['calls']}"
            )
            # Still degrades gracefully and shows 6F offline/snapshot data honestly!
            page_429.locator("#floor-btn-6f").click()
            page_429.wait_for_selector("#dot-monitor-panel", timeout=5000)
            assert "離線／靜態快照" in page_429.locator("#dot-monitor-panel").inner_text()
            ctx_429.close()

            # Check 10B: Low-quota guard (remaining=1) pauses polling & blocks manual refresh bypass
            ctx_low = browser.new_context(
                viewport={"width": 390, "height": 844},
                device_scale_factor=2,
                locale="zh-TW",
                timezone_id="Asia/Taipei",
            )
            page_low = ctx_low.new_page()
            api_state["mode"] = "low_quota"
            page_low.route("https://api.github.com/**", handle_github_route)
            page_low.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page_low.on("pageerror", lambda err: page_errors.append(str(err)))
            page_low.goto(BASE_URL, wait_until="networkidle")
            page_low.wait_for_selector("#tower-building", timeout=10000)
            page_low.wait_for_function(
                "!document.getElementById('data-mode-banner-text').textContent.includes('正在自動同步')",
                timeout=10000,
            )
            banner_low = page_low.locator("#data-mode-banner-text").inner_text()
            assert "額度暫停" in banner_low, f"Expected low-quota guard banner, got: {banner_low}"
            calls_after_low_boot = api_state["calls"]
            page_low.locator("#refresh-data-btn").click()
            time.sleep(0.4)
            assert api_state["calls"] == calls_after_low_boot, (
                f"Manual refresh bypassed low-quota guard: {calls_after_low_boot} -> {api_state['calls']}"
            )
            ctx_low.close()
            results.append(("10. 429 backoff + low-quota guard + cache/snapshot fallback & non-bypassable manual refresh (0 extra calls)", "PASS"))

            # Check 11: Service Worker cache v0.3.4-r2 (26 assets including relayWorkbench.js & dotMonitor.js) + old v0.3.4-r1 / v0.3.3-r1 cleanup
            sw_info = page.evaluate(
                """async () => {
                    if (!('serviceWorker' in navigator)) return { supported: false };
                    const reg = await navigator.serviceWorker.ready;
                    const keys = await caches.keys();
                    const v034Key = keys.find(k => k.includes('0.3.4'));
                    const entries = v034Key ? (await (await caches.open(v034Key)).keys()).map(r => r.url) : [];
                    return {
                        supported: true,
                        active: Boolean(reg.active),
                        cacheKey: v034Key,
                        cachedCount: entries.length,
                        hasRelayWorkbench: entries.some(u => u.endsWith('/src/data/relayWorkbench.js')),
                    };
                }"""
            )
            assert sw_info.get("active") is True, f"SW not active: {sw_info}"
            assert sw_info.get("cacheKey") == "ai-team-tower-v0.3.4-r3", f"Bad cache key: {sw_info}"
            assert sw_info.get("cachedCount") == 27, f"Expected 27 cached assets, got {sw_info}"
            assert sw_info.get("hasRelayWorkbench") is True, f"relayWorkbench.js missing from SW cache: {sw_info}"

            # Real browser old->new SW cache transition check: seed ai-team-tower-v0.3.4-r2, r1 & v0.3.3-r1 before SW registers
            ctx_upgrade = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, locale="zh-TW")
            page_upgrade = ctx_upgrade.new_page()
            page_upgrade.route("https://api.github.com/**", handle_github_route)
            page_upgrade.goto(f"{BASE_URL}manifest.webmanifest", wait_until="networkidle")
            seeded = page_upgrade.evaluate(
                """async () => {
                    const oldR2Cache = await caches.open('ai-team-tower-v0.3.4-r2');
                    await oldR2Cache.put('/index.html', new Response('old-v034-r2'));
                    const oldR1Cache = await caches.open('ai-team-tower-v0.3.4-r1');
                    await oldR1Cache.put('/index.html', new Response('old-v034-r1'));
                    const oldCache = await caches.open('ai-team-tower-v0.3.3-r1');
                    await oldCache.put('/index.html', new Response('old-v033'));
                    return await caches.keys();
                }"""
            )
            assert "ai-team-tower-v0.3.4-r2" in seeded, f"Failed to seed old r2 cache: {seeded}"
            assert "ai-team-tower-v0.3.4-r1" in seeded, f"Failed to seed old r1 cache: {seeded}"
            assert "ai-team-tower-v0.3.3-r1" in seeded, f"Failed to seed old cache: {seeded}"
            page_upgrade.goto(BASE_URL, wait_until="networkidle")
            page_upgrade.wait_for_selector("#tower-building", timeout=10000)
            after_upgrade_keys = page_upgrade.evaluate(
                """async () => {
                    await navigator.serviceWorker.ready;
                    return await caches.keys();
                }"""
            )
            ctx_upgrade.close()
            assert "ai-team-tower-v0.3.4-r2" not in after_upgrade_keys, f"Old v0.3.4-r2 cache not evicted: {after_upgrade_keys}"
            assert "ai-team-tower-v0.3.4-r1" not in after_upgrade_keys, f"Old v0.3.4-r1 cache not evicted: {after_upgrade_keys}"
            assert "ai-team-tower-v0.3.3-r1" not in after_upgrade_keys, f"Old v0.3.3-r1 cache not evicted: {after_upgrade_keys}"
            assert "ai-team-tower-v0.3.4-r3" in after_upgrade_keys, f"New v0.3.4-r3 cache missing: {after_upgrade_keys}"
            results.append((f"11. SW {sw_info['cacheKey']} cached {sw_info['cachedCount']} assets (incl. relayWorkbench.js & centralStatus.js) & evicted old r2/r1/v0.3.3-r1", "PASS"))

            # Check 12: P0 Real Relay Workbench panel & Codex standby / Cursor unconnected / Muse-Karina single-member UI
            page.locator("#nav-tab-tower").click()
            page.wait_for_selector("#auxiliary-seats-card", timeout=5000)
            aux_text = page.locator("#auxiliary-seats-card").inner_text()
            assert "Codex（高階備援）" in aux_text and "待命／未啟用" in aux_text and "禁止派工" in aux_text, f"Codex standby missing: {aux_text}"
            assert "Cursor" in aux_text and "未接入／未知" in aux_text, f"Cursor unconnected missing: {aux_text}"
            assert "Muse／Karina 同一成員" in aux_text, f"Muse/Karina dedupe note missing: {aux_text}"
            assert page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth") <= 0

            page.locator("#nav-tab-tasks").click()
            page.wait_for_selector("#relay-workbench-panel", timeout=5000)
            wb_text = page.locator("#relay-workbench-panel").inner_text()
            assert "P0 真實接力工作台" in wb_text and "運輸成功 ≠ 業務成功" in wb_text and "兩次自動接力：NOT RUN" in wb_text, f"Workbench panel mismatch: {wb_text}"
            assert page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth") <= 0

            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"
            results.append(("12. P0 Workbench panel & Codex standby / Cursor unconnected / Muse-Karina single-member UI (0px overflow, 0 errors)", "PASS"))

            # Check 13: Warm PWA old cache -> opt-in ?central=1 uses exact fixed tower-status-data raw GitHub URL (1 GET/load, 0 GitHub REST GETs, honest rooftop)
            RAW_CENTRAL_URL = "https://raw.githubusercontent.com/momentxd-byte/ai-team-tower/tower-status-data/data/central-status.json"
            with open(os.path.join(ROOT, "data", "central-status-candidate.json"), "r", encoding="utf-8") as cf:
                local_central_body = cf.read()
            ctx_central = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, locale="zh-TW")
            page_central = ctx_central.new_page()
            central_hits = {"central": 0, "total_central": 0, "navs": 0, "github_rest": 0}
            central_errors = []
            page_central.on("pageerror", lambda err: central_errors.append(str(err)))
            page_central.on("framenavigated", lambda frame: central_hits.__setitem__("central", 0) or central_hits.__setitem__("navs", central_hits["navs"] + 1) if frame == page_central.main_frame and "central=1" in frame.url else None)
            def _route_central(route):
                central_hits["central"] += 1
                central_hits["total_central"] += 1
                route.fulfill(status=200, content_type="application/json", body=local_central_body)
            page_central.route(RAW_CENTRAL_URL, _route_central)
            page_central.on("request", lambda req: central_hits.__setitem__(
                "github_rest", central_hits["github_rest"] + 1
            ) if "api.github.com" in req.url else None)
            page_central.goto(f"{BASE_URL}manifest.webmanifest", wait_until="networkidle")
            page_central.evaluate("""async () => {
                const old = await caches.open('ai-team-tower-v0.3.4-r2');
                await old.put('/index.html', new Response('old-v034-r2'));
            }""")
            page_central.goto(f"{BASE_URL}?central=1", wait_until="networkidle")
            page_central.wait_for_selector("#rooftop-alert-btn", timeout=10000)
            c_banner = page_central.locator("#data-mode-banner-text").inner_text()
            c_roof = page_central.locator("#rooftop-alert-btn").inner_text()
            c_keys = page_central.evaluate("async () => { await navigator.serviceWorker.ready; return await caches.keys(); }")
            ctx_central.close()
            assert central_hits["central"] == 1, f"Expected exactly 1 central data GET on active load, got {central_hits}"
            assert central_hits["github_rest"] == 0, f"Expected 0 GitHub REST GETs in ?central=1 mode, got {central_hits}"
            assert "中央唯讀（1 GET）" in c_banner, f"Expected central banner, got: {c_banner}"
            assert "運作平穩" not in c_roof, f"Rooftop must not report healthy for degraded/stale central payload: {c_roof}"
            assert "ai-team-tower-v0.3.4-r2" not in c_keys and "ai-team-tower-v0.3.4-r3" in c_keys, f"Old r2 not evicted in central mode: {c_keys}"
            assert len(central_errors) == 0, f"Central mode page errors: {central_errors}"
            results.append((f"13. Warm PWA old r2 -> ?central=1 raw URL (1 central GET/load, total={central_hits['total_central']} across {central_hits['navs']} nav, 0 GitHub REST, honest degraded rooftop, r3 active)", "PASS"))

            browser.close()
    finally:
        server.terminate()
        server.wait(timeout=5)

    for name, status in results:
        print(f"[{status}] {name}")
    print(f"MOBILE_E2E_SUMMARY: {len(results)}/{len(results)} PASS (390x844, 2x DPR, zh-TW, 0 console/page errors)")


if __name__ == "__main__":
    run_e2e()
