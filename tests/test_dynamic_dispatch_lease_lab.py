#!/usr/bin/env python3
"""
[DYNAMIC-DISPATCH-05] Unit & real multi-process regression tests for scripts/dynamic_dispatch_lease_lab.py.
Scope: local temporary SQLite DB + real OS child processes ONLY (cross-platform dispatch remains NOT RUN).
"""

import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from scripts.dynamic_dispatch_lease_lab import (
    ALLOWED_REPO,
    claim_task,
    enqueue_task,
    init_db,
    inspect_task,
    run_lab_demo,
    submit_result,
)


class DynamicDispatchLeaseLabTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="tower_lease_test_")
        self.db_path = os.path.join(self._tmpdir.name, "lab.sqlite3")
        init_db(self.db_path)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_1_full_multiprocess_race_expiry_fencing_and_db_reopen(self) -> None:
        summary = run_lab_demo(db_path=self.db_path)
        self.assertEqual(summary["environment_scope"], "LOCAL_TEMP_SQLITE_MULTIPROCESS_LAB_ONLY")
        self.assertEqual(summary["cross_platform_real_dispatch_status"], "NOT RUN")
        self.assertIs(summary["actual_agent_dispatch"], False)

        race = summary["concurrent_claim_race"]
        self.assertNotEqual(race["winner_pid"], race["loser_pid"])
        self.assertNotEqual(race["winner_pid"], summary["parent_pid"])
        self.assertEqual(race["winner_fencing_token"], 1)
        self.assertEqual(race["loser_code"], "LEASE_HELD_BY_OTHER")

        fencing = summary["expiry_reclaim_and_fencing"]
        self.assertEqual(fencing["old_fencing_token"], 1)
        self.assertEqual(fencing["new_fencing_token"], 2)
        self.assertIs(fencing["stale_submit_result"]["accepted"], False)
        self.assertEqual(fencing["stale_submit_result"]["code"], "STALE_FENCING_TOKEN")
        self.assertIs(fencing["valid_submit_result"]["accepted"], True)
        self.assertEqual(fencing["valid_submit_result"]["status"], "completed")

        done_guards = summary["post_completion_guards"]
        self.assertEqual(done_guards["reclaim_after_done"]["code"], "ALREADY_COMPLETED")
        self.assertEqual(done_guards["reenqueue_after_done"]["code"], "DUPLICATE_TASK_ID")

        fail_guards = summary["failure_history_guards"]
        self.assertEqual(fail_guards["reclaim_after_fail"]["code"], "ALREADY_FAILED")
        self.assertEqual(fail_guards["reenqueue_after_fail"]["code"], "DUPLICATE_TASK_ID")

        reopen = summary["restarted_process_db_reopen"]
        self.assertEqual(reopen["lab_lease_001"]["status"], "completed")
        self.assertEqual(reopen["lab_lease_001"]["fencing_token"], 2)
        self.assertIn("RECLAIMED_AFTER_EXPIRY", reopen["lab_lease_001"]["history_events"])
        self.assertIn("STALE_TOKEN_REJECTED", reopen["lab_lease_001"]["history_events"])
        self.assertIn("COMPLETED", reopen["lab_lease_001"]["history_events"])
        self.assertEqual(reopen["lab_lease_fail_002"]["status"], "failed")
        self.assertIn("FAILED", reopen["lab_lease_fail_002"]["history_events"])

    def test_2_scope_allowlist_and_fail_closed_guards(self) -> None:
        t0 = 1_767_220_100_000
        # Non-Tower repo rejected
        bad_repo = enqueue_task(self.db_path, "LAB-BAD-REPO", "momentxd-byte/ai-trading-center", "tower_public_readonly_check", t0)
        self.assertIs(bad_repo["ok"], False)
        self.assertEqual(bad_repo["code"], "REPO_OUT_OF_SCOPE")

        # Forbidden arbitrary operation rejected
        bad_op = enqueue_task(self.db_path, "LAB-BAD-OP", ALLOWED_REPO, "deploy_production_main", t0)
        self.assertIs(bad_op["ok"], False)
        self.assertEqual(bad_op["code"], "OPERATION_FORBIDDEN")

        # Sensitive leak in result_summary rejected
        enq = enqueue_task(self.db_path, "LAB-CLEAN-003", ALLOWED_REPO, "tower_public_readonly_check", t0)
        self.assertIs(enq["ok"], True)
        c1 = claim_task(self.db_path, "LAB-CLEAN-003", "worker-1", t0 + 10, 5_000)
        self.assertIs(c1["claimed"], True)
        leak_res = submit_result(
            self.db_path,
            "LAB-CLEAN-003",
            "worker-1",
            1,
            "completed",
            "https://drive.google.com/file/d/private-secret",
            t0 + 20,
        )
        self.assertIs(leak_res["accepted"], False)
        self.assertEqual(leak_res["code"], "INVALID_OR_SENSITIVE_SUMMARY")

        # Expired lease submit rejected even before anyone else reclaims
        expired_submit = submit_result(
            self.db_path,
            "LAB-CLEAN-003",
            "worker-1",
            1,
            "completed",
            "late submit after TTL",
            t0 + 6_000,
        )
        self.assertIs(expired_submit["accepted"], False)
        self.assertEqual(expired_submit["code"], "LEASE_EXPIRED")

        # Verify DB still intact after rejected attempts
        inspected = inspect_task(self.db_path, "LAB-CLEAN-003")
        self.assertEqual(inspected["task"]["status"], "leased")
        self.assertEqual(inspected["task"]["fencing_token"], 1)


if __name__ == "__main__":
    unittest.main()
