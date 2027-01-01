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


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolated local result publication gate lab (TOWER-RESULT-GATE-01)")
    parser.add_argument("--worker-publish", action="store_true")
    parser.add_argument("--db", type=str, required=True)
    parser.add_argument("--task-id", type=str, required=True)
    parser.add_argument("--submission-id", type=int, required=True)
    parser.add_argument("--publisher-id", type=str, required=True)
    parser.add_argument("--fixture-token", type=str, required=True)
    parser.add_argument("--expected-sha256", type=str, required=True)
    parser.add_argument("--expected-owner", type=str, required=True)
    parser.add_argument("--expected-epoch", type=int, required=True)
    parser.add_argument("--expected-token", type=int, required=True)
    parser.add_argument("--verify-text", type=str, required=True)
    parser.add_argument("--now-ms", type=int, required=True)
    parser.add_argument("--barrier-epoch", type=float, default=None)
    args = parser.parse_args()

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
