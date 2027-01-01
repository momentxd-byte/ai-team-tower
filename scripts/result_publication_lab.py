#!/usr/bin/env python3
"""
[TOWER-RESULT-GATE-01] Isolated Local Result Publication Gate Lab (Python stdlib sqlite3).

SCOPE & SAFETY BOUNDARIES:
- Local ephemeral SQLite DB + local OS child-process experiment ONLY.
- Completely isolated from legacy `scripts/dynamic_dispatch_lease_lab.py::submit_result`.
  Does NOT claim the existing production/R2 entry is protected (`production_entry_protected = False`).
- Separates candidate artifact submissions (`candidate_submissions`) from immutable formal
  accepted publications (`published_results`).
- Uses `lab_principals` fixture table ONLY to simulate central publisher authorization —
  caller self-declared role strings are NEVER trusted, and real external auth/distributed
  fencing/cross-platform relay remain `NOT RUN`.
- Accepts harmless raw bytes ONLY; rejects sensitive tokens/private Drive references.
"""

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time

TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$")
PRINCIPAL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{1,47}$")
FORBIDDEN_CONTENT_RE = re.compile(
    rb"(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|drive\.google\.com|docs\.google\.com)",
    re.IGNORECASE,
)

BASE_META = {
    "lab_id": "TOWER-RESULT-GATE-01",
    "environment_scope": "LOCAL_EPHEMERAL_SQLITE_LAB_ONLY",
    "legacy_submit_result_isolated": True,
    "production_entry_protected": False,
    "real_external_auth_status": "NOT RUN",
    "real_distributed_fencing_status": "NOT RUN",
    "cross_platform_relay_status": "NOT RUN",
}


def _open_conn(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=FULL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


def _is_valid_ms(val: object) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val > 0


def _is_valid_pos_int(val: object) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val > 0


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _audit(
    conn: sqlite3.Connection,
    task_id: str,
    event_type: str,
    actor_id: str | None,
    epoch: int | None,
    fencing_token: int | None,
    at_ms: int,
    detail: str,
) -> None:
    conn.execute(
        """
        INSERT INTO audit_log (task_id, event_type, actor_id, epoch, fencing_token, at_ms, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?);
        """,
        (task_id, event_type, actor_id, epoch, fencing_token, at_ms, detail[:240]),
    )


def init_publication_db(db_path: str) -> None:
    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS lab_principals (
                principal_id TEXT PRIMARY KEY,
                role TEXT NOT NULL CHECK(role IN ('worker', 'reviewer_publisher')),
                fixture_token TEXT NOT NULL
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS tasks (
                task_id TEXT PRIMARY KEY,
                status TEXT NOT NULL CHECK(status IN ('leased', 'published')),
                owner_worker TEXT NOT NULL,
                epoch INTEGER NOT NULL,
                fencing_token INTEGER NOT NULL,
                leased_at_ms INTEGER NOT NULL,
                lease_expires_at_ms INTEGER NOT NULL
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS candidate_submissions (
                submission_id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL,
                owner_worker TEXT NOT NULL,
                epoch INTEGER NOT NULL,
                fencing_token INTEGER NOT NULL,
                artifact_bytes BLOB NOT NULL,
                artifact_sha256 TEXT NOT NULL,
                submitted_at_ms INTEGER NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('candidate_pending_review', 'accepted_published'))
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS published_results (
                task_id TEXT PRIMARY KEY,
                submission_id INTEGER NOT NULL UNIQUE,
                owner_worker TEXT NOT NULL,
                epoch INTEGER NOT NULL,
                fencing_token INTEGER NOT NULL,
                artifact_sha256 TEXT NOT NULL,
                publisher_id TEXT NOT NULL,
                published_at_ms INTEGER NOT NULL,
                verdict TEXT NOT NULL CHECK(verdict = 'ACCEPTED')
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS audit_log (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                actor_id TEXT,
                epoch INTEGER,
                fencing_token INTEGER,
                at_ms INTEGER NOT NULL,
                detail TEXT
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS candidate_queue (
                task_id TEXT PRIMARY KEY,
                state TEXT NOT NULL CHECK(state IN ('CANDIDATE_PENDING_DOT', 'DOT_VERIFIED', 'REJECTED', 'UNKNOWN')),
                head_sha TEXT NOT NULL,
                main_sha TEXT NOT NULL,
                observed_at TEXT NOT NULL,
                raw_output_sha256 TEXT NOT NULL UNIQUE,
                evidence_sha256 TEXT NOT NULL UNIQUE,
                evidence_issue_url TEXT NOT NULL,
                next_task_id TEXT,
                next_task_state TEXT NOT NULL CHECK(next_task_state IN ('BLOCKED_PENDING_REVIEW', 'READY')),
                enqueued_at TEXT NOT NULL,
                verified_at TEXT,
                note TEXT
            );
            """
        )
        conn.execute("COMMIT;")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def register_lab_principal(
    db_path: str,
    principal_id: str,
    role: str,
    fixture_token: str,
) -> dict:
    """
    LOCAL SYNTHETIC LAB FIXTURE ONLY.
    Simulates a central identity/role table so callers cannot self-declare publisher authority.
    """
    if not isinstance(principal_id, str) or not PRINCIPAL_ID_RE.match(principal_id.strip()):
        return {**BASE_META, "ok": False, "code": "INVALID_PRINCIPAL_ID"}
    if role not in ("worker", "reviewer_publisher"):
        return {**BASE_META, "ok": False, "code": "INVALID_ROLE"}
    if not isinstance(fixture_token, str) or len(fixture_token.strip()) < 8:
        return {**BASE_META, "ok": False, "code": "INVALID_FIXTURE_TOKEN"}

    clean_id = principal_id.strip()
    clean_tok = fixture_token.strip()
    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        conn.execute(
            "INSERT INTO lab_principals (principal_id, role, fixture_token) VALUES (?, ?, ?);",
            (clean_id, role, clean_tok),
        )
        conn.execute("COMMIT;")
        return {
            **BASE_META,
            "ok": True,
            "code": "PRINCIPAL_REGISTERED",
            "principal_id": clean_id,
            "role": role,
            "synthetic_lab_fixture_only": True,
        }
    except sqlite3.IntegrityError:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        return {**BASE_META, "ok": False, "code": "DUPLICATE_PRINCIPAL_ID", "principal_id": clean_id}
    finally:
        conn.close()


def seed_leased_task(
    db_path: str,
    task_id: str,
    owner_worker: str,
    epoch: int,
    fencing_token: int,
    leased_at_ms: int,
    lease_expires_at_ms: int,
) -> dict:
    if not isinstance(task_id, str) or not TASK_ID_RE.match(task_id.strip()):
        return {**BASE_META, "ok": False, "code": "INVALID_TASK_ID"}
    if not isinstance(owner_worker, str) or not PRINCIPAL_ID_RE.match(owner_worker.strip()):
        return {**BASE_META, "ok": False, "code": "INVALID_OWNER_WORKER"}
    if not _is_valid_pos_int(epoch) or not _is_valid_pos_int(fencing_token):
        return {**BASE_META, "ok": False, "code": "INVALID_EPOCH_OR_TOKEN"}
    if not _is_valid_ms(leased_at_ms) or not _is_valid_ms(lease_expires_at_ms) or lease_expires_at_ms <= leased_at_ms:
        return {**BASE_META, "ok": False, "code": "INVALID_LEASE_WINDOW"}

    clean_id = task_id.strip()
    clean_owner = owner_worker.strip()
    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        conn.execute(
            """
            INSERT INTO tasks (task_id, status, owner_worker, epoch, fencing_token, leased_at_ms, lease_expires_at_ms)
            VALUES (?, 'leased', ?, ?, ?, ?, ?);
            """,
            (clean_id, clean_owner, epoch, fencing_token, leased_at_ms, lease_expires_at_ms),
        )
        _audit(conn, clean_id, "TASK_LEASE_SEEDED", clean_owner, epoch, fencing_token, leased_at_ms, f"expires_at_ms={lease_expires_at_ms}")
        conn.execute("COMMIT;")
        return {**BASE_META, "ok": True, "code": "TASK_LEASE_SEEDED", "task_id": clean_id}
    except sqlite3.IntegrityError:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        return {**BASE_META, "ok": False, "code": "DUPLICATE_TASK_ID", "task_id": clean_id}
    finally:
        conn.close()


def submit_candidate_artifact(
    db_path: str,
    task_id: str,
    worker_id: str,
    worker_fixture_token: str,
    epoch: int,
    fencing_token: int,
    artifact_bytes: bytes,
    now_ms: int,
    *,
    clock_trusted: bool = True,
) -> dict:
    """
    Records a candidate artifact ONLY. NEVER marks the task as formally published/completed.
    """
    if not clock_trusted or not _is_valid_ms(now_ms):
        return {**BASE_META, "accepted": False, "code": "UNKNOWN_CLOCK", "state": "UNKNOWN"}
    if not _is_valid_pos_int(epoch) or not _is_valid_pos_int(fencing_token):
        return {**BASE_META, "accepted": False, "code": "INVALID_EPOCH_OR_TOKEN"}
    if not isinstance(artifact_bytes, (bytes, bytearray)) or len(artifact_bytes) == 0:
        return {**BASE_META, "accepted": False, "code": "INVALID_ARTIFACT_BYTES"}
    raw = bytes(artifact_bytes)
    if FORBIDDEN_CONTENT_RE.search(raw):
        return {**BASE_META, "accepted": False, "code": "SENSITIVE_ARTIFACT_REJECTED"}

    clean_id = str(task_id or "").strip()
    clean_worker = str(worker_id or "").strip()
    computed_sha256 = _sha256_bytes(raw)

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        principal = conn.execute(
            "SELECT principal_id, role, fixture_token FROM lab_principals WHERE principal_id = ?;",
            (clean_worker,),
        ).fetchone()
        if principal is None or principal["fixture_token"] != str(worker_fixture_token or "").strip() or principal["role"] != "worker":
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "UNAUTHENTICATED_OR_INVALID_WORKER")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "UNAUTHENTICATED_WORKER"}

        task = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (clean_id,)).fetchone()
        if task is None:
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "TASK_NOT_FOUND")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "TASK_NOT_FOUND"}
        if task["status"] == "published":
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "ALREADY_PUBLISHED_IMMUTABLE")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "ALREADY_PUBLISHED_IMMUTABLE"}
        if task["owner_worker"] != clean_worker:
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "OWNER_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "OWNER_MISMATCH"}
        if int(task["epoch"]) != epoch:
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "EPOCH_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "EPOCH_MISMATCH"}
        if int(task["fencing_token"]) != fencing_token:
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "STALE_FENCING_TOKEN")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "STALE_FENCING_TOKEN"}
        if now_ms < int(task["leased_at_ms"]):
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "EARLY_SUBMISSION_BEFORE_LEASE")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "EARLY_SUBMISSION_BEFORE_LEASE"}
        if now_ms >= int(task["lease_expires_at_ms"]):
            _audit(conn, clean_id, "CANDIDATE_REJECTED", clean_worker, epoch, fencing_token, now_ms, "LEASE_EXPIRED")
            conn.execute("COMMIT;")
            return {**BASE_META, "accepted": False, "code": "LEASE_EXPIRED"}

        cur = conn.execute(
            """
            INSERT INTO candidate_submissions (
                task_id, owner_worker, epoch, fencing_token,
                artifact_bytes, artifact_sha256, submitted_at_ms, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'candidate_pending_review');
            """,
            (clean_id, clean_worker, epoch, fencing_token, raw, computed_sha256, now_ms),
        )
        submission_id = int(cur.lastrowid)
        _audit(
            conn,
            clean_id,
            "CANDIDATE_SUBMITTED",
            clean_worker,
            epoch,
            fencing_token,
            now_ms,
            f"submission_id={submission_id},sha256={computed_sha256}",
        )
        conn.execute("COMMIT;")
        return {
            **BASE_META,
            "accepted": True,
            "code": "CANDIDATE_RECORDED_NOT_PUBLISHED",
            "task_id": clean_id,
            "submission_id": submission_id,
            "artifact_sha256": computed_sha256,
            "task_status": "leased",
            "formally_published": False,
        }
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def publish_verified_result(
    db_path: str,
    task_id: str,
    submission_id: int,
    publisher_id: str,
    publisher_fixture_token: str,
    expected_artifact_sha256: str,
    expected_owner_worker: str,
    expected_epoch: int,
    expected_fencing_token: int,
    artifact_bytes_for_verify: bytes,
    now_ms: int,
    *,
    clock_trusted: bool = True,
) -> dict:
    """
    Single atomic transaction for central independent publication of a candidate artifact.
    Verifies:
    - Trusted lab clock and active lease window [leased_at_ms, lease_expires_at_ms)
    - Central fixture authorization (`role == 'reviewer_publisher'`), never caller self-declared role
    - Publisher != candidate owner (no self-publication)
    - Exact match on task_id, owner_worker, current epoch, current fencing_token
    - Byte-level SHA-256 parity across caller-supplied verify bytes, stored DB bytes,
      stored submission sha256, and expected_artifact_sha256
    - Immutable unique formal publication per task_id (never overwritten)
    """
    if not clock_trusted or not _is_valid_ms(now_ms):
        return {**BASE_META, "published": False, "code": "UNKNOWN_CLOCK", "state": "UNKNOWN"}
    if not _is_valid_pos_int(submission_id):
        return {**BASE_META, "published": False, "code": "INVALID_SUBMISSION_ID"}
    if not _is_valid_pos_int(expected_epoch) or not _is_valid_pos_int(expected_fencing_token):
        return {**BASE_META, "published": False, "code": "INVALID_EPOCH_OR_TOKEN"}
    if not isinstance(artifact_bytes_for_verify, (bytes, bytearray)) or len(artifact_bytes_for_verify) == 0:
        return {**BASE_META, "published": False, "code": "INVALID_VERIFY_BYTES"}

    clean_id = str(task_id or "").strip()
    clean_pub = str(publisher_id or "").strip()
    clean_expected_owner = str(expected_owner_worker or "").strip()
    clean_expected_sha = str(expected_artifact_sha256 or "").strip().lower()
    verify_sha256 = _sha256_bytes(bytes(artifact_bytes_for_verify))
    caller_pid = os.getpid()

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        principal = conn.execute(
            "SELECT principal_id, role, fixture_token FROM lab_principals WHERE principal_id = ?;",
            (clean_pub,),
        ).fetchone()
        if principal is None or principal["fixture_token"] != str(publisher_fixture_token or "").strip():
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "UNAUTHENTICATED_PUBLISHER")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "UNAUTHENTICATED_PUBLISHER", "pid": caller_pid}

        if principal["role"] != "reviewer_publisher":
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, f"FORBIDDEN_PUBLISHER_ROLE={principal['role']}")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "FORBIDDEN_PUBLISHER_ROLE", "pid": caller_pid}

        task = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (clean_id,)).fetchone()
        if task is None:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "TASK_NOT_FOUND")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "TASK_NOT_FOUND", "pid": caller_pid}

        existing_pub = conn.execute("SELECT task_id, submission_id FROM published_results WHERE task_id = ?;", (clean_id,)).fetchone()
        if existing_pub is not None or task["status"] == "published":
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "ALREADY_PUBLISHED_IMMUTABLE")
            conn.execute("COMMIT;")
            return {
                **BASE_META,
                "published": False,
                "code": "ALREADY_PUBLISHED_IMMUTABLE",
                "task_id": clean_id,
                "existing_submission_id": int(existing_pub["submission_id"]) if existing_pub is not None else None,
                "pid": caller_pid,
            }

        if now_ms < int(task["leased_at_ms"]):
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "EARLY_PUBLICATION_BEFORE_LEASE")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "EARLY_PUBLICATION_BEFORE_LEASE", "pid": caller_pid}
        if now_ms >= int(task["lease_expires_at_ms"]):
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "LEASE_EXPIRED")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "LEASE_EXPIRED", "pid": caller_pid}

        if task["owner_worker"] != clean_expected_owner:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "OWNER_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "OWNER_MISMATCH", "pid": caller_pid}
        if int(task["epoch"]) != expected_epoch:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "EPOCH_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "EPOCH_MISMATCH", "pid": caller_pid}
        if int(task["fencing_token"]) != expected_fencing_token:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "STALE_FENCING_TOKEN")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "STALE_FENCING_TOKEN", "pid": caller_pid}

        sub = conn.execute(
            "SELECT * FROM candidate_submissions WHERE submission_id = ?;",
            (submission_id,),
        ).fetchone()
        if sub is None:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, f"SUBMISSION_NOT_FOUND={submission_id}")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "SUBMISSION_NOT_FOUND", "pid": caller_pid}

        if sub["task_id"] != clean_id:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "SUBMISSION_TASK_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "SUBMISSION_TASK_MISMATCH", "pid": caller_pid}
        if sub["owner_worker"] != task["owner_worker"]:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "SUBMISSION_OWNER_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "SUBMISSION_OWNER_MISMATCH", "pid": caller_pid}
        if int(sub["epoch"]) != int(task["epoch"]):
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "SUBMISSION_EPOCH_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "SUBMISSION_EPOCH_MISMATCH", "pid": caller_pid}
        if int(sub["fencing_token"]) != int(task["fencing_token"]):
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "SUBMISSION_STALE_TOKEN")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "STALE_FENCING_TOKEN", "pid": caller_pid}

        sub_ts = sub["submitted_at_ms"]
        if not _is_valid_ms(sub_ts) or int(sub_ts) < int(task["leased_at_ms"]) or int(sub_ts) >= int(task["lease_expires_at_ms"]):
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, f"SUBMISSION_TIMESTAMP_OUT_OF_WINDOW:sub_ts={sub_ts}")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "SUBMISSION_TIMESTAMP_OUT_OF_WINDOW", "pid": caller_pid}
        if int(sub_ts) > now_ms:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, f"INVALID_CAUSAL_ORDER:sub_ts={sub_ts}>pub_ts={now_ms}")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "INVALID_CAUSAL_ORDER", "pid": caller_pid}

        if clean_pub == sub["owner_worker"]:
            _audit(conn, clean_id, "PUBLISH_REJECTED", clean_pub, expected_epoch, expected_fencing_token, now_ms, "SELF_PUBLICATION_FORBIDDEN")
            conn.execute("COMMIT;")
            return {**BASE_META, "published": False, "code": "SELF_PUBLICATION_FORBIDDEN", "pid": caller_pid}

        stored_bytes_sha256 = _sha256_bytes(bytes(sub["artifact_bytes"]))
        recorded_sha256 = str(sub["artifact_sha256"]).lower()
        if not (stored_bytes_sha256 == recorded_sha256 == verify_sha256 == clean_expected_sha):
            _audit(
                conn,
                clean_id,
                "PUBLISH_REJECTED",
                clean_pub,
                expected_epoch,
                expected_fencing_token,
                now_ms,
                f"ARTIFACT_HASH_MISMATCH:db={stored_bytes_sha256[:12]},rec={recorded_sha256[:12]},ver={verify_sha256[:12]},exp={clean_expected_sha[:12]}",
            )
            conn.execute("COMMIT;")
            return {
                **BASE_META,
                "published": False,
                "code": "ARTIFACT_HASH_MISMATCH",
                "task_id": clean_id,
                "submission_id": submission_id,
                "pid": caller_pid,
            }

        conn.execute(
            """
            INSERT INTO published_results (
                task_id, submission_id, owner_worker, epoch, fencing_token,
                artifact_sha256, publisher_id, published_at_ms, verdict
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACCEPTED');
            """,
            (clean_id, submission_id, sub["owner_worker"], expected_epoch, expected_fencing_token, stored_bytes_sha256, clean_pub, now_ms),
        )
        cur_task = conn.execute(
            """
            UPDATE tasks SET status = 'published'
            WHERE task_id = ? AND status = 'leased' AND epoch = ? AND fencing_token = ?;
            """,
            (clean_id, expected_epoch, expected_fencing_token),
        )
        if cur_task.rowcount != 1:
            conn.execute("ROLLBACK;")
            return {**BASE_META, "published": False, "code": "CAS_CONFLICT", "pid": caller_pid}

        conn.execute(
            "UPDATE candidate_submissions SET status = 'accepted_published' WHERE submission_id = ?;",
            (submission_id,),
        )
        _audit(
            conn,
            clean_id,
            "RESULT_PUBLISHED",
            clean_pub,
            expected_epoch,
            expected_fencing_token,
            now_ms,
            f"submission_id={submission_id},sha256={stored_bytes_sha256}",
        )
        conn.execute("COMMIT;")
        return {
            **BASE_META,
            "published": True,
            "code": "RESULT_PUBLISHED",
            "task_id": clean_id,
            "submission_id": submission_id,
            "owner_worker": sub["owner_worker"],
            "epoch": expected_epoch,
            "fencing_token": expected_fencing_token,
            "artifact_sha256": stored_bytes_sha256,
            "publisher_id": clean_pub,
            "published_at_ms": now_ms,
            "pid": caller_pid,
        }
    except sqlite3.IntegrityError:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        return {**BASE_META, "published": False, "code": "ALREADY_PUBLISHED_IMMUTABLE", "pid": caller_pid}
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def inspect_publication_state(db_path: str, task_id: str) -> dict:
    conn = _open_conn(db_path)
    try:
        task = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (task_id,)).fetchone()
        subs = conn.execute(
            "SELECT submission_id, task_id, owner_worker, epoch, fencing_token, artifact_sha256, submitted_at_ms, status FROM candidate_submissions WHERE task_id = ? ORDER BY submission_id ASC;",
            (task_id,),
        ).fetchall()
        pub = conn.execute("SELECT * FROM published_results WHERE task_id = ?;", (task_id,)).fetchone()
        audits = conn.execute(
            "SELECT seq, event_type, actor_id, epoch, fencing_token, at_ms, detail FROM audit_log WHERE task_id = ? ORDER BY seq ASC;",
            (task_id,),
        ).fetchall()
        return {
            "task": dict(task) if task is not None else None,
            "candidates": [dict(s) for s in subs],
            "published_result": dict(pub) if pub is not None else None,
            "audit_log": [dict(a) for a in audits],
        }
    finally:
        conn.close()


def spawn_publish_worker(
    db_path: str,
    task_id: str,
    submission_id: int,
    publisher_id: str,
    publisher_fixture_token: str,
    expected_sha256: str,
    expected_owner: str,
    expected_epoch: int,
    expected_fencing_token: int,
    verify_utf8_text: str,
    now_ms: int,
    barrier_epoch: float,
) -> subprocess.Popen:
    cmd = [
        sys.executable,
        os.path.abspath(__file__),
        "--worker-publish",
        "--db",
        db_path,
        "--task-id",
        task_id,
        "--submission-id",
        str(submission_id),
        "--publisher-id",
        publisher_id,
        "--fixture-token",
        publisher_fixture_token,
        "--expected-sha256",
        expected_sha256,
        "--expected-owner",
        expected_owner,
        "--expected-epoch",
        str(expected_epoch),
        "--expected-token",
        str(expected_fencing_token),
        "--verify-text",
        verify_utf8_text,
        "--now-ms",
        str(now_ms),
        "--barrier-epoch",
        f"{barrier_epoch:.6f}",
    ]
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
SHA64_RE = re.compile(r"^[0-9a-f]{64}$")
ISSUE11_EVIDENCE_URL_RE = re.compile(
    r"^https://github\.com/momentxd-byte/ai-team-tower/issues/11(?:#issuecomment-\d+)?$"
)
EXPECTED_REGISTRY_GET_URLS = frozenset(
    {
        "https://api.github.com/repos/momentxd-byte/ai-team-tower/branches/dev/tower-team-001",
        "https://api.github.com/repos/momentxd-byte/ai-team-tower/branches/main",
        "https://api.github.com/repos/momentxd-byte/ai-team-tower/issues/comments/8266680422",
        "https://api.github.com/repos/momentxd-byte/ai-team-tower/issues/comments/8266770086",
        "https://api.github.com/repos/momentxd-byte/ai-team-tower/issues/comments/8266879527",
        "https://api.github.com/repos/momentxd-byte/ai-team-tower/issues/comments/8266963182",
    }
)
EXPECTED_REGISTRY_RECORDS = (
    {
        "task_id": "DYNAMIC-DISPATCH-01",
        "state": "pass",
        "business_verdict": "PASS",
        "independent_review_status": "PASS",
        "delivered_sha": "60ea43a1f837d5e3c0a695e48485d035e42e668b",
        "reviewed_sha": "60ea43a1f837d5e3c0a695e48485d035e42e668b",
        "evidence_comment_id": 8266680422,
        "evidence_url": "https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266680422",
        "evidence_body_sha256": "92c3ecea8a9647190c47236c68823fd627a51db997b4b7b955913939d37c3521",
        "github_created_at": "2026-12-31T22:12:28.000Z",
        "github_updated_at": "2026-12-31T22:12:28.000Z",
        "shared_account_caveat": True,
    },
    {
        "task_id": "DYNAMIC-DISPATCH-02-R1",
        "state": "fail",
        "business_verdict": "FAIL",
        "independent_review_status": "FAIL",
        "delivered_sha": "85c50ae6374dc268a1ac49ed6aca0461a1ad69e2",
        "reviewed_sha": "85c50ae6374dc268a1ac49ed6aca0461a1ad69e2",
        "evidence_comment_id": 8266770086,
        "evidence_url": "https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266770086",
        "evidence_body_sha256": "1c4dbafc83b9601e2630b6c5c6a61d1f7666cc2d763b97ced98822c8fe6940cf",
        "github_created_at": "2026-12-31T22:17:19.000Z",
        "github_updated_at": "2026-12-31T22:17:19.000Z",
        "shared_account_caveat": True,
    },
    {
        "task_id": "DYNAMIC-DISPATCH-02-R2",
        "state": "pass",
        "business_verdict": "PASS",
        "independent_review_status": "PASS",
        "delivered_sha": "7ee65bfb2317ccb0fe3e889f14e29ac6223a9348",
        "reviewed_sha": "7ee65bfb2317ccb0fe3e889f14e29ac6223a9348",
        "evidence_comment_id": 8266879527,
        "evidence_url": "https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266879527",
        "evidence_body_sha256": "fcf9964bdb866ca2b5df335ee9c8a6d2bbcb0d6436ce581958f09f9e60b24e44",
        "github_created_at": "2026-12-31T22:23:28.000Z",
        "github_updated_at": "2026-12-31T22:23:28.000Z",
        "shared_account_caveat": True,
    },
    {
        "task_id": "DYNAMIC-DISPATCH-03",
        "state": "pass",
        "business_verdict": "PASS",
        "independent_review_status": "PASS",
        "delivered_sha": "7ee65bfb2317ccb0fe3e889f14e29ac6223a9348",
        "reviewed_sha": "7ee65bfb2317ccb0fe3e889f14e29ac6223a9348",
        "evidence_comment_id": 8266963182,
        "evidence_url": "https://github.com/momentxd-byte/ai-team-tower/issues/11#issuecomment-8266963182",
        "evidence_body_sha256": "8e37d7ab59110e08192152b0c55a17b2b8aec1cad0c532d782825c9e403fc829",
        "github_created_at": "2026-12-31T22:28:11.000Z",
        "github_updated_at": "2026-12-31T22:28:11.000Z",
        "shared_account_caveat": True,
    },
)
EXPECTED_RECORD_BY_ID = {r["task_id"]: r for r in EXPECTED_REGISTRY_RECORDS}
DOT_CONFIRM_CAVEAT = (
    "LOCAL_MANUAL_FLAG_ONLY_NOT_EXTERNAL_AUTH_DO_NOT_CALL_FROM_SHARED_STORAGE_WORKER"
)


class _DuplicateJsonKeyError(ValueError):
    pass


def _no_duplicate_keys_hook(pairs: list[tuple[str, object]]) -> dict:
    obj: dict = {}
    for key, val in pairs:
        if key in obj:
            raise _DuplicateJsonKeyError(f"DUPLICATE_JSON_KEY:{key}")
        obj[key] = val
    return obj


def _parse_strict_utc_iso_ms(value: object) -> int | None:
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s or ("Z" not in s and "+" not in s[10:] and "-" not in s[10:]):
        return None
    try:
        parsed = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return int(parsed.timestamp() * 1000)


def _recompute_registry_evidence_sha256(payload: dict) -> str:
    body = {k: v for k, v in payload.items() if k != "evidence_sha256"}
    canonical = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _validate_exact_registry_records(records: object) -> tuple[bool, str]:
    if not isinstance(records, list) or len(records) != len(EXPECTED_REGISTRY_RECORDS):
        return False, "INVALID_OR_INCOMPLETE_RECORDS"
    seen_ids: set[str] = set()
    for rec in records:
        if not isinstance(rec, dict):
            return False, "INVALID_RECORD_TYPE"
        tid = rec.get("task_id")
        if type(tid) is not str or tid in seen_ids or tid not in EXPECTED_RECORD_BY_ID:
            return False, "UNEXPECTED_OR_DUPLICATE_RECORD_ID"
        seen_ids.add(tid)
        expected = EXPECTED_RECORD_BY_ID[tid]
        if set(rec.keys()) != set(expected.keys()):
            return False, "RECORD_SCHEMA_KEYS_MISMATCH"
        for k, exp_val in expected.items():
            actual_val = rec.get(k)
            if type(actual_val) is not type(exp_val) or actual_val != exp_val:
                return False, f"RECORD_FIELD_MISMATCH:{k}"
            if isinstance(actual_val, str) and "UNKNOWN" in actual_val.upper():
                return False, "RECORD_CONTAINS_UNKNOWN_STATUS"
    if seen_ids != set(EXPECTED_RECORD_BY_ID.keys()):
        return False, "MISSING_REQUIRED_RECORD_IDS"
    return True, "OK"


def enqueue_registry_candidate(
    db_path: str,
    task_id: str,
    raw_json_bytes: bytes,
    expected_head_sha: str,
    expected_main_sha: str,
    issue_evidence_url: str,
    now_utc: str,
    *,
    max_age_seconds: int = 300,
    next_task_id: str | None = None,
) -> dict:
    """
    Persists a fresh `sync-real-telemetry --registry-read-only` candidate output into `candidate_queue`
    strictly in `CANDIDATE_PENDING_DOT` state with `next_task_state = 'BLOCKED_PENDING_REVIEW'`.
    Enforces:
    - Persistent UNIQUE `raw_output_sha256` & `evidence_sha256` across ALL task_ids (no cross-ID replay)
    - Exact 6 distinct allowlisted public GET URLs (all HTTP 200)
    - Exact 4 required historical records (preserving known historical FAIL without treating as new PASS)
    - Rejects duplicate JSON keys and invalid types (incl. bool masquerading as int)
    - Pre-binds `next_task_id` (cannot be rewritten at Dot verify time)
    """
    if type(task_id) is not str or not TASK_ID_RE.match(task_id.strip()):
        return {**BASE_META, "queued": False, "code": "INVALID_TASK_ID"}
    clean_id = task_id.strip()
    clean_next = next_task_id.strip() if type(next_task_id) is str and next_task_id.strip() else None
    if next_task_id is not None and type(next_task_id) is not str:
        return {**BASE_META, "queued": False, "code": "INVALID_NEXT_TASK_ID"}
    if clean_next is not None:
        if not TASK_ID_RE.match(clean_next) or clean_next == clean_id:
            return {**BASE_META, "queued": False, "code": "INVALID_NEXT_TASK_ID"}
    clean_head = str(expected_head_sha or "").strip().lower()
    clean_main = str(expected_main_sha or "").strip().lower()
    if not SHA40_RE.match(clean_head) or not SHA40_RE.match(clean_main):
        return {**BASE_META, "queued": False, "code": "INVALID_EXPECTED_SHA"}
    clean_issue_url = str(issue_evidence_url or "").strip()
    if not ISSUE11_EVIDENCE_URL_RE.match(clean_issue_url):
        return {**BASE_META, "queued": False, "code": "INVALID_ISSUE_EVIDENCE_URL"}
    now_ms = _parse_strict_utc_iso_ms(now_utc)
    if now_ms is None or not _is_valid_pos_int(max_age_seconds) or max_age_seconds > 3600:
        return {**BASE_META, "queued": False, "code": "INVALID_CLOCK_OR_MAX_AGE"}
    if not isinstance(raw_json_bytes, (bytes, bytearray)) or len(raw_json_bytes) == 0:
        return {**BASE_META, "queued": False, "code": "EMPTY_CANDIDATE_OUTPUT"}
    raw = bytes(raw_json_bytes)
    if FORBIDDEN_CONTENT_RE.search(raw):
        return {**BASE_META, "queued": False, "code": "SENSITIVE_OUTPUT_REJECTED"}

    raw_output_sha256 = _sha256_bytes(raw)
    try:
        payload = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_duplicate_keys_hook)
    except _DuplicateJsonKeyError:
        return {**BASE_META, "queued": False, "code": "DUPLICATE_JSON_KEY"}
    except Exception:
        return {**BASE_META, "queued": False, "code": "INVALID_CANDIDATE_JSON"}
    if not isinstance(payload, dict):
        return {**BASE_META, "queued": False, "code": "INVALID_CANDIDATE_JSON"}

    if payload.get("schema") != "tower-registry-readonly-evidence/v1":
        return {**BASE_META, "queued": False, "code": "SCHEMA_MISMATCH"}
    if payload.get("repo") != "momentxd-byte/ai-team-tower":
        return {**BASE_META, "queued": False, "code": "REPO_MISMATCH"}
    if type(payload.get("ok")) is not bool or payload.get("ok") is not True or payload.get("code") != "REGISTRY_SNAPSHOT_BUILT":
        return {**BASE_META, "queued": False, "code": "CANDIDATE_NOT_OK_OR_UNKNOWN"}
    if (
        payload.get("candidate_only") is not True
        or payload.get("dot_formal_acceptance") is not False
        or payload.get("actualDispatchPerformed") is not False
        or payload.get("executorWired") is not False
        or payload.get("published") is not False
        or payload.get("callerIdentityAuthenticated") is not False
        or payload.get("evidence_hash_is_signature") is not False
        or payload.get("evidence_hash_scope") != "full_sanitized_payload_excluding_evidence_sha256"
    ):
        return {**BASE_META, "queued": False, "code": "FORBIDDEN_CANDIDATE_FLAGS"}

    observed_at = payload.get("observed_at")
    observed_ms = _parse_strict_utc_iso_ms(observed_at)
    if observed_ms is None:
        return {**BASE_META, "queued": False, "code": "INVALID_OBSERVED_AT"}
    if observed_ms > now_ms:
        return {**BASE_META, "queued": False, "code": "FUTURE_OBSERVED_AT"}
    if now_ms - observed_ms > max_age_seconds * 1000:
        return {**BASE_META, "queued": False, "code": "STALE_CANDIDATE_OUTPUT"}

    branch_heads = payload.get("branch_heads")
    if (
        not isinstance(branch_heads, dict)
        or set(branch_heads.keys()) != {"dev/tower-team-001", "main"}
        or branch_heads.get("dev/tower-team-001") != clean_head
        or branch_heads.get("main") != clean_main
    ):
        return {**BASE_META, "queued": False, "code": "BRANCH_SHA_MISMATCH"}

    get_requests = payload.get("get_requests")
    get_count = payload.get("get_requests_count")
    if (
        type(get_count) is not int
        or get_count != 6
        or not isinstance(get_requests, list)
        or len(get_requests) != 6
    ):
        return {**BASE_META, "queued": False, "code": "MISSING_OR_FAILED_GET_EVIDENCE"}
    seen_urls: set[str] = set()
    for entry in get_requests:
        if not isinstance(entry, dict) or set(entry.keys()) != {"url", "http_status"}:
            return {**BASE_META, "queued": False, "code": "INVALID_OR_NON_UNIQUE_GET_URLS"}
        u = entry.get("url")
        st = entry.get("http_status")
        if type(u) is not str or type(st) is not int or st != 200 or u not in EXPECTED_REGISTRY_GET_URLS or u in seen_urls:
            return {**BASE_META, "queued": False, "code": "INVALID_OR_NON_UNIQUE_GET_URLS"}
        seen_urls.add(u)
    if seen_urls != EXPECTED_REGISTRY_GET_URLS:
        return {**BASE_META, "queued": False, "code": "INVALID_OR_NON_UNIQUE_GET_URLS"}

    rec_ok, rec_code = _validate_exact_registry_records(payload.get("records"))
    if not rec_ok:
        return {**BASE_META, "queued": False, "code": rec_code}

    declared_hash = payload.get("evidence_sha256")
    if type(declared_hash) is not str:
        return {**BASE_META, "queued": False, "code": "EVIDENCE_HASH_MISMATCH"}
    clean_declared_hash = declared_hash.strip().lower()
    recomputed_hash = _recompute_registry_evidence_sha256(payload)
    if not SHA64_RE.match(clean_declared_hash) or clean_declared_hash != recomputed_hash:
        return {**BASE_META, "queued": False, "code": "EVIDENCE_HASH_MISMATCH"}

    init_publication_db(db_path)
    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        existing = conn.execute("SELECT state FROM candidate_queue WHERE task_id = ?;", (clean_id,)).fetchone()
        if existing is not None:
            _audit(conn, clean_id, "CANDIDATE_QUEUE_DUPLICATE_REJECTED", "local-cli", None, None, now_ms, f"existing_state={existing['state']}")
            conn.execute("COMMIT;")
            return {**BASE_META, "queued": False, "code": "DUPLICATE_TASK_ID", "existing_state": existing["state"]}

        replay = conn.execute(
            "SELECT task_id FROM candidate_queue WHERE raw_output_sha256 = ? OR evidence_sha256 = ?;",
            (raw_output_sha256, clean_declared_hash),
        ).fetchone()
        if replay is not None:
            _audit(conn, clean_id, "CANDIDATE_QUEUE_REPLAY_REJECTED", "local-cli", None, None, now_ms, f"replayed_from={replay['task_id']}")
            conn.execute("COMMIT;")
            return {
                **BASE_META,
                "queued": False,
                "code": "DUPLICATE_RAW_OR_EVIDENCE_HASH",
                "replayed_from_task_id": replay["task_id"],
            }

        conn.execute(
            """
            INSERT INTO candidate_queue (
                task_id, state, head_sha, main_sha, observed_at,
                raw_output_sha256, evidence_sha256, evidence_issue_url,
                next_task_id, next_task_state, enqueued_at, verified_at, note
            ) VALUES (?, 'CANDIDATE_PENDING_DOT', ?, ?, ?, ?, ?, ?, ?, 'BLOCKED_PENDING_REVIEW', ?, NULL, ?);
            """,
            (
                clean_id,
                clean_head,
                clean_main,
                observed_at,
                raw_output_sha256,
                clean_declared_hash,
                clean_issue_url,
                clean_next,
                now_utc,
                "awaiting independent Dot verification; hash is not a signature; local manual confirm only",
            ),
        )
        _audit(
            conn,
            clean_id,
            "CANDIDATE_QUEUED_PENDING_DOT",
            "local-cli",
            None,
            None,
            now_ms,
            f"head={clean_head},raw_sha256={raw_output_sha256},evidence_sha256={clean_declared_hash},prebound_next={clean_next}",
        )
        conn.execute("COMMIT;")
        return {
            **BASE_META,
            "queued": True,
            "code": "CANDIDATE_QUEUED_PENDING_DOT",
            "task_id": clean_id,
            "state": "CANDIDATE_PENDING_DOT",
            "head_sha": clean_head,
            "main_sha": clean_main,
            "observed_at": observed_at,
            "raw_output_sha256": raw_output_sha256,
            "evidence_sha256": clean_declared_hash,
            "evidence_hash_is_signature": False,
            "evidence_issue_url": clean_issue_url,
            "next_task_id": clean_next,
            "next_task_state": "BLOCKED_PENDING_REVIEW",
            "historical_fail_preserved": True,
            "historical_records_are_not_new_task_pass": True,
            "dot_confirm_caveat": DOT_CONFIRM_CAVEAT,
            "dot_formal_acceptance": False,
            "published": False,
        }
    except sqlite3.IntegrityError:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        return {**BASE_META, "queued": False, "code": "DUPLICATE_TASK_ID_OR_HASH"}
    finally:
        conn.close()


def inspect_registry_candidate(db_path: str, task_id: str) -> dict:
    init_publication_db(db_path)
    conn = _open_conn(db_path)
    try:
        row = conn.execute("SELECT * FROM candidate_queue WHERE task_id = ?;", (task_id,)).fetchone()
        audits = conn.execute(
            "SELECT seq, event_type, actor_id, at_ms, detail FROM audit_log WHERE task_id = ? ORDER BY seq ASC;",
            (task_id,),
        ).fetchall()
        return {
            **BASE_META,
            "candidate": dict(row) if row is not None else None,
            "audit_log": [dict(a) for a in audits],
            "dot_confirm_caveat": DOT_CONFIRM_CAVEAT,
        }
    finally:
        conn.close()


def dot_verify_and_advance_candidate(
    db_path: str,
    task_id: str,
    expected_head_sha: str,
    expected_raw_sha256: str,
    next_task_id: str,
    issue_evidence_url: str,
    now_utc: str,
    *,
    dot_authorized_confirm: bool = False,
    max_age_seconds: int = 300,
) -> dict:
    """
    Explicit local manual Dot verification & gate advance for the PRE-BOUND next_task_id ONLY.
    CAVEAT: `dot_authorized_confirm` is a local manual flag — NOT external cryptographic auth.
    MUST NOT be called by workers sharing the same storage.
    """
    if dot_authorized_confirm is not True:
        return {
            **BASE_META,
            "verified": False,
            "code": "MISSING_DOT_CONFIRMATION",
            "next_task_state": "BLOCKED_PENDING_REVIEW",
            "dot_confirm_caveat": DOT_CONFIRM_CAVEAT,
        }
    clean_id = str(task_id or "").strip()
    clean_next = str(next_task_id or "").strip()
    if not TASK_ID_RE.match(clean_id) or not TASK_ID_RE.match(clean_next) or clean_next == clean_id:
        return {**BASE_META, "verified": False, "code": "INVALID_TASK_OR_NEXT_TASK_ID"}
    clean_head = str(expected_head_sha or "").strip().lower()
    clean_raw_sha = str(expected_raw_sha256 or "").strip().lower()
    if not SHA40_RE.match(clean_head) or not SHA64_RE.match(clean_raw_sha):
        return {**BASE_META, "verified": False, "code": "INVALID_SHA_OR_HASH"}
    clean_issue_url = str(issue_evidence_url or "").strip()
    if not ISSUE11_EVIDENCE_URL_RE.match(clean_issue_url):
        return {**BASE_META, "verified": False, "code": "INVALID_ISSUE_EVIDENCE_URL"}
    now_ms = _parse_strict_utc_iso_ms(now_utc)
    if now_ms is None or not _is_valid_pos_int(max_age_seconds) or max_age_seconds > 3600:
        return {**BASE_META, "verified": False, "code": "INVALID_CLOCK_OR_MAX_AGE"}

    init_publication_db(db_path)
    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        row = conn.execute("SELECT * FROM candidate_queue WHERE task_id = ?;", (clean_id,)).fetchone()
        if row is None:
            conn.execute("ROLLBACK;")
            return {**BASE_META, "verified": False, "code": "CANDIDATE_NOT_FOUND"}
        if row["state"] != "CANDIDATE_PENDING_DOT":
            _audit(conn, clean_id, "DOT_VERIFY_REJECTED", "dot-local-manual", None, None, now_ms, f"state={row['state']}")
            conn.execute("COMMIT;")
            return {**BASE_META, "verified": False, "code": "CANDIDATE_NOT_PENDING", "current_state": row["state"]}
        if not row["next_task_id"] or row["next_task_id"] != clean_next:
            _audit(
                conn,
                clean_id,
                "DOT_VERIFY_REJECTED",
                "dot-local-manual",
                None,
                None,
                now_ms,
                f"NEXT_TASK_ID_MISMATCH_PREBOUND:prebound={row['next_task_id']},got={clean_next}",
            )
            conn.execute("COMMIT;")
            return {
                **BASE_META,
                "verified": False,
                "code": "NEXT_TASK_ID_MISMATCH_PREBOUND",
                "prebound_next_task_id": row["next_task_id"],
            }
        if row["head_sha"] != clean_head or row["raw_output_sha256"] != clean_raw_sha:
            _audit(conn, clean_id, "DOT_VERIFY_REJECTED", "dot-local-manual", None, None, now_ms, "SHA_OR_RAW_HASH_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "verified": False, "code": "SHA_OR_RAW_HASH_MISMATCH"}
        enqueued_ms = _parse_strict_utc_iso_ms(row["enqueued_at"])
        if enqueued_ms is None or now_ms < enqueued_ms:
            _audit(conn, clean_id, "DOT_VERIFY_REJECTED", "dot-local-manual", None, None, now_ms, "VERIFY_TIME_BEFORE_ENQUEUE")
            conn.execute("COMMIT;")
            return {**BASE_META, "verified": False, "code": "VERIFY_TIME_BEFORE_ENQUEUE"}
        observed_ms = _parse_strict_utc_iso_ms(row["observed_at"])
        if observed_ms is None or observed_ms > now_ms or now_ms - observed_ms > max_age_seconds * 1000:
            _audit(conn, clean_id, "DOT_VERIFY_REJECTED", "dot-local-manual", None, None, now_ms, "STALE_OR_INVALID_OBSERVED_AT")
            conn.execute("COMMIT;")
            return {**BASE_META, "verified": False, "code": "STALE_CANDIDATE_OUTPUT"}
        if row["evidence_issue_url"] != clean_issue_url:
            _audit(conn, clean_id, "DOT_VERIFY_REJECTED", "dot-local-manual", None, None, now_ms, "ISSUE_EVIDENCE_URL_MISMATCH")
            conn.execute("COMMIT;")
            return {**BASE_META, "verified": False, "code": "ISSUE_EVIDENCE_URL_MISMATCH"}

        cur = conn.execute(
            """
            UPDATE candidate_queue
            SET state = 'DOT_VERIFIED', next_task_state = 'READY', verified_at = ?,
                note = 'verified by local manual Dot flag (not external auth); external stop/fencing remain NOT RUN'
            WHERE task_id = ? AND state = 'CANDIDATE_PENDING_DOT' AND next_task_id = ?;
            """,
            (now_utc, clean_id, clean_next),
        )
        if cur.rowcount != 1:
            conn.execute("ROLLBACK;")
            return {**BASE_META, "verified": False, "code": "CAS_CONFLICT"}
        _audit(conn, clean_id, "DOT_VERIFIED_NEXT_READY", "dot-local-manual", None, None, now_ms, f"next_task_id={clean_next},issue={clean_issue_url}")
        conn.execute("COMMIT;")
        return {
            **BASE_META,
            "verified": True,
            "code": "DOT_VERIFIED_NEXT_READY",
            "task_id": clean_id,
            "state": "DOT_VERIFIED",
            "head_sha": clean_head,
            "raw_output_sha256": clean_raw_sha,
            "next_task_id": clean_next,
            "next_task_state": "READY",
            "verified_at": now_utc,
            "evidence_issue_url": clean_issue_url,
            "dot_confirm_caveat": DOT_CONFIRM_CAVEAT,
            "dot_formal_acceptance": True,
            "published": False,
        }
    finally:
        conn.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolated local result publication & candidate queue gate (TOWER-RESULT-GATE-01 / TOWER-MERGE-GATE-01)")
    parser.add_argument("--worker-publish", action="store_true")
    parser.add_argument("--enqueue-candidate", action="store_true")
    parser.add_argument("--inspect-candidate", action="store_true")
    parser.add_argument("--dot-verify-advance", action="store_true")
    parser.add_argument("--db", type=str, required=True)
    parser.add_argument("--task-id", type=str, required=True)
    parser.add_argument("--input-json", type=str, default=None, help="Path to --registry-read-only stdout JSON or '-' for stdin")
    parser.add_argument("--expected-head-sha", type=str, default=None)
    parser.add_argument("--expected-main-sha", type=str, default=None)
    parser.add_argument("--expected-raw-sha256", type=str, default=None)
    parser.add_argument("--issue-evidence-url", type=str, default=None)
    parser.add_argument("--next-task-id", type=str, default=None)
    parser.add_argument("--now-utc", type=str, default=None)
    parser.add_argument("--max-age-seconds", type=int, default=300)
    parser.add_argument("--dot-authorized-confirm", action="store_true")
    parser.add_argument("--submission-id", type=int, default=None)
    parser.add_argument("--publisher-id", type=str, default=None)
    parser.add_argument("--fixture-token", type=str, default=None)
    parser.add_argument("--expected-sha256", type=str, default=None)
    parser.add_argument("--expected-owner", type=str, default=None)
    parser.add_argument("--expected-epoch", type=int, default=None)
    parser.add_argument("--expected-token", type=int, default=None)
    parser.add_argument("--verify-text", type=str, default=None)
    parser.add_argument("--now-ms", type=int, default=None)
    parser.add_argument("--barrier-epoch", type=float, default=None)
    args = parser.parse_args()

    if args.enqueue_candidate:
        if args.input_json == "-":
            raw = sys.stdin.buffer.read()
        elif args.input_json:
            with open(args.input_json, "rb") as fh:
                raw = fh.read()
        else:
            raw = b""
        res = enqueue_registry_candidate(
            args.db,
            args.task_id,
            raw,
            args.expected_head_sha or "",
            args.expected_main_sha or "",
            args.issue_evidence_url or "",
            args.now_utc or "",
            max_age_seconds=args.max_age_seconds,
            next_task_id=args.next_task_id,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("queued") is True else 1

    if args.inspect_candidate:
        res = inspect_registry_candidate(args.db, args.task_id)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("candidate") is not None else 1

    if args.dot_verify_advance:
        res = dot_verify_and_advance_candidate(
            args.db,
            args.task_id,
            args.expected_head_sha or "",
            args.expected_raw_sha256 or "",
            args.next_task_id or "",
            args.issue_evidence_url or "",
            args.now_utc or "",
            dot_authorized_confirm=bool(args.dot_authorized_confirm),
            max_age_seconds=args.max_age_seconds,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("verified") is True else 1

    if args.worker_publish:
        if args.barrier_epoch is not None:
            delay = args.barrier_epoch - time.time()
            if delay > 0:
                time.sleep(delay)
        res = publish_verified_result(
            args.db,
            args.task_id,
            args.submission_id,
            args.publisher_id,
            args.fixture_token,
            args.expected_sha256,
            args.expected_owner,
            args.expected_epoch,
            args.expected_token,
            args.verify_text.encode("utf-8"),
            args.now_ms,
            clock_trusted=True,
        )
        print(json.dumps(res, ensure_ascii=False))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
