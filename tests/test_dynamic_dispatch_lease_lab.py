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
    ACK_TIMEOUT_MS,
    ALLOWED_REPO,
    claim_task,
    enqueue_task,
    init_db,
    inspect_task,
    mark_task_unknown,
    record_ack,
    recovery_claim_task,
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

    def test_3_fault_case_1_early_wake_and_untrusted_clock(self) -> None:
        t0 = 1_767_220_200_000
        not_before = t0 + 60_000
        enq = enqueue_task(
            self.db_path,
            "FAULT-CASE-01",
            ALLOWED_REPO,
            "tower_public_readonly_check",
            t0,
            not_before_ms=not_before,
        )
        self.assertIs(enq["ok"], True)
        self.assertEqual(enq["not_before_ms"], not_before)

        # Untrusted clock -> UNKNOWN, task not consumed
        untrusted = claim_task(
            self.db_path,
            "FAULT-CASE-01",
            "worker-a",
            not_before + 1_000,
            30_000,
            clock_trusted=False,
        )
        self.assertIs(untrusted["claimed"], False)
        self.assertEqual(untrusted["code"], "UNKNOWN_CLOCK")
        self.assertEqual(untrusted["state"], "UNKNOWN")
        self.assertIs(untrusted["task_consumed"], False)

        # Early wake (now < not_before) -> rejected, task NOT consumed
        early = claim_task(
            self.db_path,
            "FAULT-CASE-01",
            "worker-a",
            not_before - 1_000,
            30_000,
            clock_trusted=True,
        )
        self.assertIs(early["claimed"], False)
        self.assertEqual(early["code"], "NOT_BEFORE_NOT_REACHED")
        self.assertIs(early["task_consumed"], False)

        # Recovery gate also refuses early wake without consuming task
        early_rec = recovery_claim_task(
            self.db_path,
            "FAULT-CASE-01",
            "worker-a",
            not_before - 100,
            30_000,
            clock_trusted=True,
        )
        self.assertIs(early_rec["claimed"], False)
        self.assertEqual(early_rec["code"], "NOT_BEFORE_NOT_REACHED")
        self.assertIs(early_rec["task_consumed"], False)

        state_before = inspect_task(self.db_path, "FAULT-CASE-01")
        self.assertEqual(state_before["task"]["status"], "queued")
        self.assertEqual(state_before["task"]["fencing_token"], 0)
        self.assertIn("EARLY_WAKE_REJECTED", [h["event_type"] for h in state_before["history"]])

        # Once now >= not_before with trusted clock -> claim succeeds
        ok_claim = claim_task(
            self.db_path,
            "FAULT-CASE-01",
            "worker-a",
            not_before,
            30_000,
            clock_trusted=True,
        )
        self.assertIs(ok_claim["claimed"], True)
        self.assertEqual(ok_claim["fencing_token"], 1)

    def test_4_fault_case_2_ack_timeout_10m_unknown_freezes_backup(self) -> None:
        t0 = 1_767_220_300_000
        enqueue_task(self.db_path, "FAULT-CASE-02", ALLOWED_REPO, "tower_public_readonly_check", t0)
        c1 = claim_task(self.db_path, "FAULT-CASE-02", "worker-a", t0 + 1_000, 30_000)
        self.assertIs(c1["claimed"], True)
        self.assertEqual(c1["fencing_token"], 1)

        # 10 minutes pass with NO ACK and NO stop/isolation proof -> freeze UNKNOWN, forbid dual execution
        t_timeout = t0 + 1_000 + ACK_TIMEOUT_MS
        blocked = recovery_claim_task(
            self.db_path,
            "FAULT-CASE-02",
            "worker-backup",
            t_timeout,
            30_000,
            clock_trusted=True,
            prior_worker_state="unknown",
            isolation_proof_ref=None,
            external_write_mode="readonly_only",
        )
        self.assertIs(blocked["claimed"], False)
        self.assertEqual(blocked["code"], "UNKNOWN_FROZEN_NO_DUAL_EXECUTION")
        self.assertEqual(blocked["state"], "UNKNOWN")
        self.assertIs(blocked["ack_timeout_reached"], True)
        self.assertIs(blocked["safe_to_failover"], False)
        self.assertIs(blocked["dual_execution_forbidden"], True)
        self.assertEqual(blocked["real_distributed_fencing_status"], "NOT RUN")

        # Subsequent plain claim_task must also refuse because status is now frozen 'unknown'
        plain_blocked = claim_task(self.db_path, "FAULT-CASE-02", "worker-c", t_timeout + 1_000, 30_000)
        self.assertIs(plain_blocked["claimed"], False)
        self.assertEqual(plain_blocked["code"], "TASK_STATE_UNKNOWN")
        self.assertIs(plain_blocked["dual_execution_forbidden"], True)

        inspected = inspect_task(self.db_path, "FAULT-CASE-02")
        self.assertEqual(inspected["task"]["status"], "unknown")
        self.assertEqual(inspected["task"]["fencing_token"], 1)
        self.assertIsNone(inspected["task"]["acked_at_ms"])

    def test_5_fault_case_3_verified_takeover_rejects_late_stale_result(self) -> None:
        t0 = 1_767_220_400_000
        enqueue_task(self.db_path, "FAULT-CASE-03", ALLOWED_REPO, "tower_public_readonly_check", t0)
        c1 = claim_task(self.db_path, "FAULT-CASE-03", "worker-a", t0 + 1_000, 30_000)
        self.assertEqual(c1["fencing_token"], 1)
        ack1 = record_ack(self.db_path, "FAULT-CASE-03", "worker-a", 1, t0 + 2_000)
        self.assertIs(ack1["acked"], True)

        # Confirmed isolated takeover -> strictly higher fencing_token=2
        takeover = recovery_claim_task(
            self.db_path,
            "FAULT-CASE-03",
            "worker-b",
            t0 + 40_000,
            30_000,
            clock_trusted=True,
            prior_worker_state="confirmed_isolated",
            isolation_proof_ref="lab-proof-worker-a-isolated-001",
            external_write_mode="readonly_only",
        )
        self.assertIs(takeover["claimed"], True)
        self.assertEqual(takeover["code"], "RECLAIMED_AFTER_VERIFIED_ISOLATION")
        self.assertEqual(takeover["old_fencing_token"], 1)
        self.assertEqual(takeover["fencing_token"], 2)
        self.assertEqual(takeover["real_distributed_fencing_status"], "NOT RUN")

        # Late result & late ACK from old worker-a (token=1) -> REJECTED
        late_ack = record_ack(self.db_path, "FAULT-CASE-03", "worker-a", 1, t0 + 41_000)
        self.assertIs(late_ack["acked"], False)
        self.assertEqual(late_ack["code"], "STALE_FENCING_TOKEN")

        late_submit = submit_result(
            self.db_path,
            "FAULT-CASE-03",
            "worker-a",
            1,
            "completed",
            "stale late result from old worker",
            t0 + 42_000,
        )
        self.assertIs(late_submit["accepted"], False)
        self.assertEqual(late_submit["code"], "STALE_FENCING_TOKEN")

        # Active worker-b (token=2) submits unique accepted result
        valid_submit = submit_result(
            self.db_path,
            "FAULT-CASE-03",
            "worker-b",
            2,
            "completed",
            "unique result from verified backup worker",
            t0 + 43_000,
        )
        self.assertIs(valid_submit["accepted"], True)
        self.assertEqual(valid_submit["code"], "RESULT_RECORDED")

        inspected = inspect_task(self.db_path, "FAULT-CASE-03")
        self.assertEqual(inspected["task"]["status"], "completed")
        self.assertEqual(inspected["task"]["owner_worker"], "worker-b")
        self.assertEqual(inspected["task"]["fencing_token"], 2)
        completed_events = [h for h in inspected["history"] if h["event_type"] == "COMPLETED"]
        self.assertEqual(len(completed_events), 1)
        self.assertIn("STALE_TOKEN_REJECTED", [h["event_type"] for h in inspected["history"]])

    def test_6_fault_case_4_interruption_unknown_and_unfenced_external_write(self) -> None:
        t0 = 1_767_220_500_000
        enqueue_task(self.db_path, "FAULT-CASE-04", ALLOWED_REPO, "tower_public_readonly_check", t0)
        c1 = claim_task(self.db_path, "FAULT-CASE-04", "worker-a", t0 + 1_000, 30_000)
        self.assertEqual(c1["fencing_token"], 1)

        # Quota / network interruption -> state UNKNOWN, never claims prior worker stopped
        marked = mark_task_unknown(
            self.db_path,
            "FAULT-CASE-04",
            "quota_or_network_interruption",
            t0 + 5_000,
        )
        self.assertIs(marked["ok"], True)
        self.assertEqual(marked["state"], "UNKNOWN")
        self.assertIs(marked["prior_worker_stopped_proven"], False)
        self.assertIs(marked["dual_execution_forbidden"], True)

        # 4a) Without stop/isolation proof -> blocked
        no_proof = recovery_claim_task(
            self.db_path,
            "FAULT-CASE-04",
            "worker-b",
            t0 + 10_000,
            30_000,
            clock_trusted=True,
            prior_worker_state="unknown",
            isolation_proof_ref=None,
            external_write_mode="fenced_idempotent",
        )
        self.assertIs(no_proof["claimed"], False)
        self.assertEqual(no_proof["code"], "UNKNOWN_FROZEN_NO_DUAL_EXECUTION")

        # 4b) Claimed stopped BUT unfenced external side-effect -> blocked
        unfenced = recovery_claim_task(
            self.db_path,
            "FAULT-CASE-04",
            "worker-b",
            t0 + 11_000,
            30_000,
            clock_trusted=True,
            prior_worker_state="confirmed_stopped",
            isolation_proof_ref="lab-proof-worker-a-stopped-004",
            external_write_mode="unfenced_external_write",
        )
        self.assertIs(unfenced["claimed"], False)
        self.assertEqual(unfenced["code"], "UNFENCED_EXTERNAL_SIDE_EFFECT")
        self.assertIs(unfenced["safe_to_failover"], False)

        # 4c) Confirmed stopped + proof + fenced/idempotent external write -> unique backup allowed (same task_id, token=2)
        safe_takeover = recovery_claim_task(
            self.db_path,
            "FAULT-CASE-04",
            "worker-b",
            t0 + 12_000,
            30_000,
            clock_trusted=True,
            prior_worker_state="confirmed_stopped",
            isolation_proof_ref="lab-proof-worker-a-stopped-004",
            external_write_mode="fenced_idempotent",
        )
        self.assertIs(safe_takeover["claimed"], True)
        self.assertEqual(safe_takeover["fencing_token"], 2)
        self.assertEqual(safe_takeover["external_write_mode"], "fenced_idempotent")
        self.assertEqual(safe_takeover["real_distributed_fencing_status"], "NOT RUN")

        # 4d) Unique backup finishes; further reclaim rejected
        done = submit_result(
            self.db_path,
            "FAULT-CASE-04",
            "worker-b",
            2,
            "completed",
            "single backup completion after verified stop",
            t0 + 13_000,
        )
        self.assertIs(done["accepted"], True)
        reclaim_done = recovery_claim_task(
            self.db_path,
            "FAULT-CASE-04",
            "worker-c",
            t0 + 14_000,
            30_000,
            clock_trusted=True,
            prior_worker_state="confirmed_stopped",
            isolation_proof_ref="lab-proof-worker-b-stopped-005",
            external_write_mode="fenced_idempotent",
        )
        self.assertIs(reclaim_done["claimed"], False)
        self.assertEqual(reclaim_done["code"], "ALREADY_COMPLETED")


if __name__ == "__main__":
    unittest.main()
