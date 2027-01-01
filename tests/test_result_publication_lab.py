#!/usr/bin/env python3
"""
[TOWER-RESULT-GATE-01] Unit & multi-process regression tests for scripts/result_publication_lab.py.
Scope: local ephemeral SQLite DB ONLY (isolated from legacy submit_result; real auth/distributed/cross-platform NOT RUN).
"""

import hashlib
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from scripts.result_publication_lab import (
    dot_verify_and_advance_candidate,
    enqueue_registry_candidate,
    init_publication_db,
    inspect_publication_state,
    inspect_registry_candidate,
    publish_verified_result,
    register_lab_principal,
    seed_leased_task,
    spawn_publish_worker,
    submit_candidate_artifact,
)

WORKER_TOKEN = "lab-worker-fixture-tok-001"
WORKER_OTHER_TOKEN = "lab-worker-fixture-tok-002"
PUB_A_TOKEN = "lab-publisher-fixture-tok-a"
PUB_B_TOKEN = "lab-publisher-fixture-tok-b"


class ResultPublicationLabTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="tower_pub_gate_")
        self.db_path = os.path.join(self._tmpdir.name, "pub_gate.sqlite3")
        init_publication_db(self.db_path)
        register_lab_principal(self.db_path, "worker-a", "worker", WORKER_TOKEN)
        register_lab_principal(self.db_path, "worker-b", "worker", WORKER_OTHER_TOKEN)
        register_lab_principal(self.db_path, "reviewer-dot-a", "reviewer_publisher", PUB_A_TOKEN)
        register_lab_principal(self.db_path, "reviewer-dot-b", "reviewer_publisher", PUB_B_TOKEN)
        self.t_start = 1_767_230_000_000
        self.t_end = self.t_start + 60_000

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _seed_and_submit(self, task_id: str, payload: bytes, epoch: int = 1, token: int = 1):
        seed_res = seed_leased_task(self.db_path, task_id, "worker-a", epoch, token, self.t_start, self.t_end)
        self.assertIs(seed_res["ok"], True)
        sub_res = submit_candidate_artifact(
            self.db_path,
            task_id,
            "worker-a",
            WORKER_TOKEN,
            epoch,
            token,
            payload,
            self.t_start + 5_000,
        )
        self.assertIs(sub_res["accepted"], True)
        return sub_res

    def test_1_valid_candidate_separated_then_published_once(self) -> None:
        payload = b"harmless-tower-candidate-v1"
        expected_sha = hashlib.sha256(payload).hexdigest()
        sub = self._seed_and_submit("PUB-VALID-01", payload)

        # Candidate MUST NOT mark task formally completed/published
        self.assertEqual(sub["code"], "CANDIDATE_RECORDED_NOT_PUBLISHED")
        self.assertIs(sub["formally_published"], False)
        self.assertEqual(sub["artifact_sha256"], expected_sha)
        before_pub = inspect_publication_state(self.db_path, "PUB-VALID-01")
        self.assertEqual(before_pub["task"]["status"], "leased")
        self.assertIsNone(before_pub["published_result"])

        # Independent reviewer publisher verifies bytes & publishes once
        pub = publish_verified_result(
            self.db_path,
            "PUB-VALID-01",
            sub["submission_id"],
            "reviewer-dot-a",
            PUB_A_TOKEN,
            expected_sha,
            "worker-a",
            1,
            1,
            payload,
            self.t_start + 10_000,
        )
        self.assertIs(pub["published"], True)
        self.assertEqual(pub["code"], "RESULT_PUBLISHED")
        self.assertEqual(pub["artifact_sha256"], expected_sha)
        self.assertIs(pub["production_entry_protected"], False)
        self.assertEqual(pub["real_external_auth_status"], "NOT RUN")
        self.assertEqual(pub["cross_platform_relay_status"], "NOT RUN")

        after_pub = inspect_publication_state(self.db_path, "PUB-VALID-01")
        self.assertEqual(after_pub["task"]["status"], "published")
        self.assertEqual(after_pub["published_result"]["verdict"], "ACCEPTED")
        self.assertEqual(after_pub["published_result"]["artifact_sha256"], expected_sha)
        self.assertEqual(after_pub["candidates"][0]["status"], "accepted_published")

    def test_2_worker_impersonating_publisher_and_bad_auth_rejected(self) -> None:
        payload = b"harmless-worker-impersonation"
        sha = hashlib.sha256(payload).hexdigest()
        sub = self._seed_and_submit("PUB-IMPERS-02", payload)

        # Worker tries to publish using its own worker fixture token
        impersonate = publish_verified_result(
            self.db_path,
            "PUB-IMPERS-02",
            sub["submission_id"],
            "worker-a",
            WORKER_TOKEN,
            sha,
            "worker-a",
            1,
            1,
            payload,
            self.t_start + 10_000,
        )
        self.assertIs(impersonate["published"], False)
        self.assertEqual(impersonate["code"], "FORBIDDEN_PUBLISHER_ROLE")

        # Worker tries to use publisher ID with wrong token
        bad_tok = publish_verified_result(
            self.db_path,
            "PUB-IMPERS-02",
            sub["submission_id"],
            "reviewer-dot-a",
            "wrong-token-1234",
            sha,
            "worker-a",
            1,
            1,
            payload,
            self.t_start + 10_000,
        )
        self.assertIs(bad_tok["published"], False)
        self.assertEqual(bad_tok["code"], "UNAUTHENTICATED_PUBLISHER")

        state = inspect_publication_state(self.db_path, "PUB-IMPERS-02")
        self.assertIsNone(state["published_result"])
        self.assertEqual(state["task"]["status"], "leased")

    def test_3_hash_mismatch_rejected(self) -> None:
        payload = b"original-bytes-v1"
        wrong_sha = hashlib.sha256(b"different-bytes").hexdigest()
        sub = self._seed_and_submit("PUB-HASH-03", payload)

        res = publish_verified_result(
            self.db_path,
            "PUB-HASH-03",
            sub["submission_id"],
            "reviewer-dot-a",
            PUB_A_TOKEN,
            wrong_sha,
            "worker-a",
            1,
            1,
            payload,
            self.t_start + 10_000,
        )
        self.assertIs(res["published"], False)
        self.assertEqual(res["code"], "ARTIFACT_HASH_MISMATCH")
        self.assertIsNone(inspect_publication_state(self.db_path, "PUB-HASH-03")["published_result"])

    def test_4_stale_token_wrong_epoch_wrong_task_wrong_owner_rejected(self) -> None:
        payload_a = b"task-a-bytes"
        sha_a = hashlib.sha256(payload_a).hexdigest()
        sub_a = self._seed_and_submit("PUB-TASK-A", payload_a, epoch=2, token=5)

        payload_b = b"task-b-bytes"
        sha_b = hashlib.sha256(payload_b).hexdigest()
        sub_b = self._seed_and_submit("PUB-TASK-B", payload_b, epoch=2, token=5)

        # Stale fencing token
        stale = publish_verified_result(
            self.db_path, "PUB-TASK-A", sub_a["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha_a, "worker-a", 2, 4, payload_a, self.t_start + 10_000
        )
        self.assertEqual(stale["code"], "STALE_FENCING_TOKEN")

        # Wrong epoch
        bad_epoch = publish_verified_result(
            self.db_path, "PUB-TASK-A", sub_a["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha_a, "worker-a", 1, 5, payload_a, self.t_start + 10_000
        )
        self.assertEqual(bad_epoch["code"], "EPOCH_MISMATCH")

        # Wrong owner
        bad_owner = publish_verified_result(
            self.db_path, "PUB-TASK-A", sub_a["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha_a, "worker-b", 2, 5, payload_a, self.t_start + 10_000
        )
        self.assertEqual(bad_owner["code"], "OWNER_MISMATCH")

        # Cross-task submission mismatch (sub_b passed under task A)
        bad_task = publish_verified_result(
            self.db_path, "PUB-TASK-A", sub_b["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha_b, "worker-a", 2, 5, payload_b, self.t_start + 10_000
        )
        self.assertEqual(bad_task["code"], "SUBMISSION_TASK_MISMATCH")

        self.assertIsNone(inspect_publication_state(self.db_path, "PUB-TASK-A")["published_result"])

    def test_5_replay_after_published_rejected_and_audit_preserved(self) -> None:
        payload = b"unique-publication-bytes"
        sha = hashlib.sha256(payload).hexdigest()
        sub = self._seed_and_submit("PUB-REPLAY-05", payload)

        first = publish_verified_result(
            self.db_path, "PUB-REPLAY-05", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start + 10_000
        )
        self.assertIs(first["published"], True)

        replay = publish_verified_result(
            self.db_path, "PUB-REPLAY-05", sub["submission_id"], "reviewer-dot-b", PUB_B_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start + 11_000
        )
        self.assertIs(replay["published"], False)
        self.assertEqual(replay["code"], "ALREADY_PUBLISHED_IMMUTABLE")

        state = inspect_publication_state(self.db_path, "PUB-REPLAY-05")
        self.assertEqual(state["published_result"]["publisher_id"], "reviewer-dot-a")
        events = [a["event_type"] for a in state["audit_log"]]
        self.assertEqual(events.count("RESULT_PUBLISHED"), 1)
        self.assertIn("PUBLISH_REJECTED", events)

    def test_6_post_submission_candidate_tamper_rejected(self) -> None:
        payload = b"clean-candidate-bytes"
        sha = hashlib.sha256(payload).hexdigest()
        sub = self._seed_and_submit("PUB-TAMPER-06", payload)

        # Simulate post-submission modification of candidate bytes directly in SQLite
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "UPDATE candidate_submissions SET artifact_bytes = ? WHERE submission_id = ?;",
            (b"tampered-candidate-bytes", sub["submission_id"]),
        )
        conn.commit()
        conn.close()

        pub = publish_verified_result(
            self.db_path, "PUB-TAMPER-06", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start + 10_000
        )
        self.assertIs(pub["published"], False)
        self.assertEqual(pub["code"], "ARTIFACT_HASH_MISMATCH")
        self.assertIsNone(inspect_publication_state(self.db_path, "PUB-TAMPER-06")["published_result"])

    def test_7_concurrent_dual_publish_allows_only_one(self) -> None:
        payload_text = "concurrent-dual-publish-payload"
        payload = payload_text.encode("utf-8")
        sha = hashlib.sha256(payload).hexdigest()
        sub = self._seed_and_submit("PUB-RACE-07", payload)

        barrier = time.time() + 0.35
        p_a = spawn_publish_worker(
            self.db_path, "PUB-RACE-07", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload_text, self.t_start + 10_000, barrier
        )
        p_b = spawn_publish_worker(
            self.db_path, "PUB-RACE-07", sub["submission_id"], "reviewer-dot-b", PUB_B_TOKEN, sha, "worker-a", 1, 1, payload_text, self.t_start + 10_000, barrier
        )
        out_a, err_a = p_a.communicate(timeout=15)
        out_b, err_b = p_b.communicate(timeout=15)
        self.assertEqual(p_a.returncode, 0, err_a)
        self.assertEqual(p_b.returncode, 0, err_b)

        res_a = json.loads(out_a)
        res_b = json.loads(out_b)
        self.assertNotEqual(res_a["pid"], res_b["pid"])
        winners = [r for r in (res_a, res_b) if r["published"] is True]
        losers = [r for r in (res_a, res_b) if r["published"] is False]
        self.assertEqual(len(winners), 1)
        self.assertEqual(len(losers), 1)
        self.assertEqual(winners[0]["code"], "RESULT_PUBLISHED")
        self.assertEqual(losers[0]["code"], "ALREADY_PUBLISHED_IMMUTABLE")

    def test_8_early_expired_and_untrusted_clock_rejected(self) -> None:
        payload = b"time-window-bytes"
        sha = hashlib.sha256(payload).hexdigest()
        sub = self._seed_and_submit("PUB-TIME-08", payload)

        untrusted = publish_verified_result(
            self.db_path, "PUB-TIME-08", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start + 10_000, clock_trusted=False
        )
        self.assertEqual(untrusted["code"], "UNKNOWN_CLOCK")

        early = publish_verified_result(
            self.db_path, "PUB-TIME-08", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start - 1
        )
        self.assertEqual(early["code"], "EARLY_PUBLICATION_BEFORE_LEASE")

        expired = publish_verified_result(
            self.db_path, "PUB-TIME-08", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_end
        )
        self.assertEqual(expired["code"], "LEASE_EXPIRED")

        self.assertIsNone(inspect_publication_state(self.db_path, "PUB-TIME-08")["published_result"])

    def test_9_r2_causal_order_and_candidate_window_enforced(self) -> None:
        payload = b"causal-order-bytes"
        sha = hashlib.sha256(payload).hexdigest()
        # Candidate submitted at t_start + 5000
        sub = self._seed_and_submit("PUB-CAUSAL-09", payload)

        # Publish at t_start + 1000 (< submitted_at_ms t_start + 5000) -> REJECTED
        reversed_pub = publish_verified_result(
            self.db_path, "PUB-CAUSAL-09", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start + 1_000
        )
        self.assertIs(reversed_pub["published"], False)
        self.assertEqual(reversed_pub["code"], "INVALID_CAUSAL_ORDER")

        # Corrupted DB candidate submitted_at_ms outside lease window -> REJECTED
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "UPDATE candidate_submissions SET submitted_at_ms = ? WHERE submission_id = ?;",
            (self.t_start - 10, sub["submission_id"]),
        )
        conn.commit()
        conn.close()
        out_of_win = publish_verified_result(
            self.db_path, "PUB-CAUSAL-09", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start + 10_000
        )
        self.assertIs(out_of_win["published"], False)
        self.assertEqual(out_of_win["code"], "SUBMISSION_TIMESTAMP_OUT_OF_WINDOW")

        self.assertIsNone(inspect_publication_state(self.db_path, "PUB-CAUSAL-09")["published_result"])

    def test_10_r2_publish_rejects_bool_float_str_and_negative_ids(self) -> None:
        payload = b"strict-types-pub"
        sha = hashlib.sha256(payload).hexdigest()
        sub = self._seed_and_submit("PUB-TYPE-10", payload)

        # expected_epoch / expected_fencing_token: bool, float, str, <= 0
        for bad_epoch, bad_tok in [(True, True), (True, 1), (1, True), (1.0, 1), (1, 1.0), ("1", 1), (1, "1"), (0, 1), (1, -2)]:
            res = publish_verified_result(
                self.db_path, "PUB-TYPE-10", sub["submission_id"], "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", bad_epoch, bad_tok, payload, self.t_start + 10_000
            )
            self.assertIs(res["published"], False, f"Should reject epoch={bad_epoch!r}, tok={bad_tok!r}")
            self.assertEqual(res["code"], "INVALID_EPOCH_OR_TOKEN")

        # submission_id: bool, float, str, <= 0
        for bad_sub_id in (True, False, 1.0, "1", 0, -1, None):
            res = publish_verified_result(
                self.db_path, "PUB-TYPE-10", bad_sub_id, "reviewer-dot-a", PUB_A_TOKEN, sha, "worker-a", 1, 1, payload, self.t_start + 10_000
            )
            self.assertIs(res["published"], False, f"Should reject submission_id={bad_sub_id!r}")
            self.assertEqual(res["code"], "INVALID_SUBMISSION_ID")

        self.assertIsNone(inspect_publication_state(self.db_path, "PUB-TYPE-10")["published_result"])

    def test_11_r2_submit_candidate_rejects_bool_float_str_epoch_and_token(self) -> None:
        seed_leased_task(self.db_path, "PUB-TYPE-11", "worker-a", 1, 1, self.t_start, self.t_end)
        payload = b"strict-types-sub"

        for bad_epoch, bad_tok in [(True, 1.0), (True, 1), (1, True), (1.0, 1), (1, 1.0), ("1", 1), (1, "1"), (0, 1), (1, -1)]:
            res = submit_candidate_artifact(
                self.db_path, "PUB-TYPE-11", "worker-a", WORKER_TOKEN, bad_epoch, bad_tok, payload, self.t_start + 5_000
            )
            self.assertIs(res["accepted"], False, f"Should reject epoch={bad_epoch!r}, tok={bad_tok!r}")
            self.assertEqual(res["code"], "INVALID_EPOCH_OR_TOKEN")

        self.assertEqual(inspect_publication_state(self.db_path, "PUB-TYPE-11")["candidates"], [])

    def _make_synthetic_registry_output(self, head_sha: str, main_sha: str, observed_at: str, **overrides) -> bytes:
        from scripts.result_publication_lab import EXPECTED_REGISTRY_GET_URLS, EXPECTED_REGISTRY_RECORDS
        base = {
            "schema": "tower-registry-readonly-evidence/v1",
            "observed_at": observed_at,
            "repo": "momentxd-byte/ai-team-tower",
            "ok": True,
            "code": "REGISTRY_SNAPSHOT_BUILT",
            "branch_heads": {
                "dev/tower-team-001": head_sha,
                "main": main_sha,
            },
            "records": [dict(r) for r in EXPECTED_REGISTRY_RECORDS],
            "get_requests_count": 6,
            "get_requests": [
                {"url": u, "http_status": 200}
                for u in sorted(EXPECTED_REGISTRY_GET_URLS)
            ],
            "candidate_only": True,
            "dot_formal_acceptance": False,
            "actualDispatchPerformed": False,
            "executorWired": False,
            "published": False,
            "callerIdentityAuthenticated": False,
            "sharedGithubAccountCaveat": "shared",
            "evidence_hash_scope": "full_sanitized_payload_excluding_evidence_sha256",
            "evidence_hash_is_signature": False,
            "real_external_dispatch_status": "NOT RUN",
            "real_identity_auth_status": "NOT RUN",
            "real_stop_isolation_status": "NOT RUN",
            "cross_platform_fencing_status": "NOT RUN",
        }
        base.update(overrides)
        digest = hashlib.sha256(
            json.dumps(base, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        base["evidence_sha256"] = digest
        return (json.dumps(base, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

    def test_12_merge_gate_candidate_queue_and_dot_verify_advance(self) -> None:
        head_sha = "143d183128e6c08c15290506b1e4ac7fd1260254"
        main_sha = "0a289b3a883884ad2f5f2e2e48bac7a998c449cb"
        issue_url = "https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8276616085"
        observed_at = "2027-01-01T08:40:00.000Z"
        now_utc = "2027-01-01T08:40:30.000Z"

        raw_ok = self._make_synthetic_registry_output(head_sha, main_sha, observed_at)
        raw_sha = hashlib.sha256(raw_ok).hexdigest()

        # 12a) Enqueue valid candidate -> CANDIDATE_PENDING_DOT, next task stays BLOCKED_PENDING_REVIEW
        enq = enqueue_registry_candidate(
            self.db_path, "GATE-CAND-01", raw_ok, head_sha, main_sha, issue_url, now_utc, next_task_id="GATE-NEXT-02"
        )
        self.assertIs(enq["queued"], True)
        self.assertEqual(enq["state"], "CANDIDATE_PENDING_DOT")
        self.assertEqual(enq["next_task_state"], "BLOCKED_PENDING_REVIEW")
        self.assertIs(enq["historical_fail_preserved"], True)
        self.assertIs(enq["historical_records_are_not_new_task_pass"], True)
        self.assertIs(enq["dot_formal_acceptance"], False)
        self.assertIs(enq["evidence_hash_is_signature"], False)
        self.assertEqual(enq["raw_output_sha256"], raw_sha)

        # 12b) Duplicate rejected
        dup = enqueue_registry_candidate(
            self.db_path, "GATE-CAND-01", raw_ok, head_sha, main_sha, issue_url, now_utc, next_task_id="GATE-NEXT-02"
        )
        self.assertIs(dup["queued"], False)
        self.assertEqual(dup["code"], "DUPLICATE_TASK_ID")

        # 12c) Stale / future / UNKNOWN / missing evidence URL / SHA mismatch rejected
        stale = enqueue_registry_candidate(
            self.db_path, "GATE-STALE", raw_ok, head_sha, main_sha, issue_url, "2027-01-01T08:50:00.000Z"
        )
        self.assertEqual(stale["code"], "STALE_CANDIDATE_OUTPUT")
        future = enqueue_registry_candidate(
            self.db_path, "GATE-FUTURE", raw_ok, head_sha, main_sha, issue_url, "2027-01-01T08:39:00.000Z"
        )
        self.assertEqual(future["code"], "FUTURE_OBSERVED_AT")
        raw_unk = self._make_synthetic_registry_output(head_sha, main_sha, observed_at, ok=False, code="UNKNOWN")
        unk = enqueue_registry_candidate(self.db_path, "GATE-UNK", raw_unk, head_sha, main_sha, issue_url, now_utc)
        self.assertEqual(unk["code"], "CANDIDATE_NOT_OK_OR_UNKNOWN")
        bad_url = enqueue_registry_candidate(
            self.db_path, "GATE-URL", raw_ok, head_sha, main_sha, "https://example.invalid/not-issue-11", now_utc
        )
        self.assertEqual(bad_url["code"], "INVALID_ISSUE_EVIDENCE_URL")
        bad_sha = enqueue_registry_candidate(
            self.db_path, "GATE-SHA", raw_ok, "0" * 40, main_sha, issue_url, now_utc
        )
        self.assertEqual(bad_sha["code"], "BRANCH_SHA_MISMATCH")

        # 12d) Dot verify without explicit confirm or with same next_task_id -> REJECTED
        no_confirm = dot_verify_and_advance_candidate(
            self.db_path, "GATE-CAND-01", head_sha, raw_sha, "GATE-NEXT-02", issue_url, now_utc, dot_authorized_confirm=False
        )
        self.assertIs(no_confirm["verified"], False)
        self.assertEqual(no_confirm["code"], "MISSING_DOT_CONFIRMATION")

        same_next = dot_verify_and_advance_candidate(
            self.db_path, "GATE-CAND-01", head_sha, raw_sha, "GATE-CAND-01", issue_url, now_utc, dot_authorized_confirm=True
        )
        self.assertIs(same_next["verified"], False)
        self.assertEqual(same_next["code"], "INVALID_TASK_OR_NEXT_TASK_ID")

        # 12e) Explicit Dot verify with matching SHA, raw hash & pre-bound next_task_id -> READY
        ok_adv = dot_verify_and_advance_candidate(
            self.db_path, "GATE-CAND-01", head_sha, raw_sha, "GATE-NEXT-02", issue_url, now_utc, dot_authorized_confirm=True
        )
        self.assertIs(ok_adv["verified"], True)
        self.assertEqual(ok_adv["state"], "DOT_VERIFIED")
        self.assertEqual(ok_adv["next_task_state"], "READY")
        self.assertIs(ok_adv["published"], False)
        self.assertIn("LOCAL_MANUAL_FLAG_ONLY", ok_adv["dot_confirm_caveat"])

        # Readback from disk confirms persisted state & audit trail
        persisted = inspect_registry_candidate(self.db_path, "GATE-CAND-01")
        self.assertEqual(persisted["candidate"]["state"], "DOT_VERIFIED")
        self.assertEqual(persisted["candidate"]["next_task_state"], "READY")
        self.assertIn("DOT_VERIFIED_NEXT_READY", [a["event_type"] for a in persisted["audit_log"]])

    def test_13_r2_cross_task_raw_and_evidence_hash_replay_rejected(self) -> None:
        head_sha = "143d183128e6c08c15290506b1e4ac7fd1260254"
        main_sha = "0a289b3a883884ad2f5f2e2e48bac7a998c449cb"
        issue_url = "https://github.com/momentxd-byte/ai-team-tower/issues/11"
        observed_at = "2027-01-01T08:40:00.000Z"
        now_utc = "2027-01-01T08:40:30.000Z"
        raw_ok = self._make_synthetic_registry_output(head_sha, main_sha, observed_at)

        first = enqueue_registry_candidate(
            self.db_path, "GATE-ORIG-01", raw_ok, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-02"
        )
        self.assertIs(first["queued"], True)

        # Replay EXACT same raw bytes & evidence_sha256 under a DIFFERENT task_id -> REJECTED
        replay = enqueue_registry_candidate(
            self.db_path, "GATE-REPLAY-02", raw_ok, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-03"
        )
        self.assertIs(replay["queued"], False)
        self.assertEqual(replay["code"], "DUPLICATE_RAW_OR_EVIDENCE_HASH")
        self.assertEqual(replay["replayed_from_task_id"], "GATE-ORIG-01")

        # Also replay re-formatted whitespace (different raw_output_sha256, SAME evidence_sha256) -> REJECTED
        reformatted = json.dumps(json.loads(raw_ok.decode("utf-8")), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        replay_ws = enqueue_registry_candidate(
            self.db_path, "GATE-REPLAY-03", reformatted, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-04"
        )
        self.assertIs(replay_ws["queued"], False)
        self.assertEqual(replay_ws["code"], "DUPLICATE_RAW_OR_EVIDENCE_HASH")
        self.assertIsNone(inspect_registry_candidate(self.db_path, "GATE-REPLAY-02")["candidate"])

    def test_14_r2_fake_get_urls_empty_records_and_dup_json_keys_rejected(self) -> None:
        head_sha = "143d183128e6c08c15290506b1e4ac7fd1260254"
        main_sha = "0a289b3a883884ad2f5f2e2e48bac7a998c449cb"
        issue_url = "https://github.com/momentxd-byte/ai-team-tower/issues/11"
        observed_at = "2027-01-01T08:40:00.000Z"
        now_utc = "2027-01-01T08:40:30.000Z"

        # 14a) 6 duplicate example.invalid URLs + empty records[] + recomputed hash -> REJECTED
        fake_urls_empty = self._make_synthetic_registry_output(
            head_sha,
            main_sha,
            observed_at,
            get_requests=[{"url": "https://example.invalid/dup", "http_status": 200}] * 6,
            records=[],
        )
        r1 = enqueue_registry_candidate(
            self.db_path, "GATE-FAKE-01", fake_urls_empty, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-02"
        )
        self.assertIs(r1["queued"], False)
        self.assertEqual(r1["code"], "INVALID_OR_NON_UNIQUE_GET_URLS")

        # 14b) Valid 6 URLs BUT empty records[] -> REJECTED
        empty_recs = self._make_synthetic_registry_output(head_sha, main_sha, observed_at, records=[])
        r2 = enqueue_registry_candidate(
            self.db_path, "GATE-EMPTY-REC", empty_recs, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-02"
        )
        self.assertIs(r2["queued"], False)
        self.assertEqual(r2["code"], "INVALID_OR_INCOMPLETE_RECORDS")

        # 14c) Mutated record claiming UNKNOWN -> REJECTED
        from scripts.result_publication_lab import EXPECTED_REGISTRY_RECORDS
        bad_recs = [dict(r) for r in EXPECTED_REGISTRY_RECORDS]
        bad_recs[0]["business_verdict"] = "UNKNOWN"
        unk_rec = self._make_synthetic_registry_output(head_sha, main_sha, observed_at, records=bad_recs)
        r3 = enqueue_registry_candidate(
            self.db_path, "GATE-UNK-REC", unk_rec, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-02"
        )
        self.assertIs(r3["queued"], False)
        self.assertEqual(r3["code"], "RECORD_FIELD_MISMATCH:business_verdict")

        # 14d) Duplicate JSON keys -> REJECTED
        dup_key_raw = b'{"schema":"tower-registry-readonly-evidence/v1","ok":false,"ok":true}'
        r4 = enqueue_registry_candidate(
            self.db_path, "GATE-DUP-KEY", dup_key_raw, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-02"
        )
        self.assertIs(r4["queued"], False)
        self.assertEqual(r4["code"], "DUPLICATE_JSON_KEY")

        # 14e) Bool masquerading as get_requests_count -> REJECTED
        bool_cnt = self._make_synthetic_registry_output(head_sha, main_sha, observed_at, get_requests_count=True)
        r5 = enqueue_registry_candidate(
            self.db_path, "GATE-BOOL-CNT", bool_cnt, head_sha, main_sha, issue_url, now_utc, next_task_id="TOWER-EXPECTED-02"
        )
        self.assertIs(r5["queued"], False)
        self.assertEqual(r5["code"], "MISSING_OR_FAILED_GET_EVIDENCE")

    def test_15_r2_prebound_next_task_id_and_enqueue_time_order_enforced(self) -> None:
        head_sha = "143d183128e6c08c15290506b1e4ac7fd1260254"
        main_sha = "0a289b3a883884ad2f5f2e2e48bac7a998c449cb"
        issue_url = "https://github.com/momentxd-byte/ai-team-tower/issues/11"
        observed_at = "2027-01-01T08:40:00.000Z"
        enqueued_utc = "2027-01-01T08:40:30.000Z"
        raw_ok = self._make_synthetic_registry_output(head_sha, main_sha, observed_at)
        raw_sha = hashlib.sha256(raw_ok).hexdigest()

        enq = enqueue_registry_candidate(
            self.db_path, "GATE-PREBOUND-01", raw_ok, head_sha, main_sha, issue_url, enqueued_utc, next_task_id="TOWER-EXPECTED-02"
        )
        self.assertIs(enq["queued"], True)

        # Trying to rewrite next_task_id to TOWER-UNDECLARED-03 -> REJECTED
        rewrite = dot_verify_and_advance_candidate(
            self.db_path,
            "GATE-PREBOUND-01",
            head_sha,
            raw_sha,
            "TOWER-UNDECLARED-03",
            issue_url,
            "2027-01-01T08:41:00.000Z",
            dot_authorized_confirm=True,
        )
        self.assertIs(rewrite["verified"], False)
        self.assertEqual(rewrite["code"], "NEXT_TASK_ID_MISMATCH_PREBOUND")
        self.assertEqual(rewrite["prebound_next_task_id"], "TOWER-EXPECTED-02")

        # Verify time earlier than enqueued_at -> REJECTED
        early_verify = dot_verify_and_advance_candidate(
            self.db_path,
            "GATE-PREBOUND-01",
            head_sha,
            raw_sha,
            "TOWER-EXPECTED-02",
            issue_url,
            "2027-01-01T08:40:10.000Z",
            dot_authorized_confirm=True,
        )
        self.assertIs(early_verify["verified"], False)
        self.assertEqual(early_verify["code"], "VERIFY_TIME_BEFORE_ENQUEUE")

        # Valid explicit Dot confirm with exact pre-bound TOWER-EXPECTED-02 -> READY
        ok_verify = dot_verify_and_advance_candidate(
            self.db_path,
            "GATE-PREBOUND-01",
            head_sha,
            raw_sha,
            "TOWER-EXPECTED-02",
            issue_url,
            "2027-01-01T08:41:00.000Z",
            dot_authorized_confirm=True,
        )
        self.assertIs(ok_verify["verified"], True)
        self.assertEqual(ok_verify["next_task_id"], "TOWER-EXPECTED-02")
        self.assertEqual(ok_verify["next_task_state"], "READY")

        # Repeat verify -> REJECTED
        repeat = dot_verify_and_advance_candidate(
            self.db_path,
            "GATE-PREBOUND-01",
            head_sha,
            raw_sha,
            "TOWER-EXPECTED-02",
            issue_url,
            "2027-01-01T08:41:10.000Z",
            dot_authorized_confirm=True,
        )
        self.assertIs(repeat["verified"], False)
        self.assertEqual(repeat["code"], "CANDIDATE_NOT_PENDING")


if __name__ == "__main__":
    unittest.main()
