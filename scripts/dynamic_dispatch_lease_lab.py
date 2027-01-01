#!/usr/bin/env python3
"""
[DYNAMIC-DISPATCH-05] Minimal Local Persistent Queue / Lease / Fencing Lab (Python stdlib sqlite3).

SCOPE & SAFETY BOUNDARIES:
- Local temporary SQLite file + local OS multi-process transaction experiment ONLY.
- NOT a production DB, NOT a live API/auth server, NOT cross-platform agent dispatch (`NOT RUN`).
- Strictly allowlists harmless public `momentxd-byte/ai-team-tower` read-only operations ONLY.
- NEVER executes external comment text, NEVER triggers real agent dispatch, ZERO external cost.
"""

import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time

ALLOWED_REPO = "momentxd-byte/ai-team-tower"
ALLOWED_OPERATIONS = frozenset(
    {
        "tower_public_readonly_check",
        "tower_harmless_lab_noop",
    }
)
TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$")
WORKER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{1,47}$")
FORBIDDEN_SUMMARY_RE = re.compile(
    r"(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|drive\.google\.com|docs\.google\.com)",
    re.IGNORECASE,
)
ACK_TIMEOUT_MS = 10 * 60 * 1000
VERIFIED_PRIOR_STATES = frozenset(
    {
        "confirmed_never_started",
        "confirmed_stopped",
        "confirmed_isolated",
    }
)
SAFE_EXTERNAL_WRITE_MODES = frozenset(
    {
        "readonly_only",
        "fenced_idempotent",
    }
)


def _open_conn(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=FULL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


def init_db(db_path: str) -> None:
    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS tasks (
                task_id TEXT PRIMARY KEY,
                repo TEXT NOT NULL,
                operation TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('queued', 'leased', 'unknown', 'completed', 'failed')),
                owner_worker TEXT,
                owner_pid INTEGER,
                fencing_token INTEGER NOT NULL DEFAULT 0,
                leased_at_ms INTEGER,
                lease_expires_at_ms INTEGER,
                not_before_ms INTEGER,
                acked_at_ms INTEGER,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                result_summary TEXT
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS task_history (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                worker_id TEXT,
                pid INTEGER,
                fencing_token INTEGER,
                at_ms INTEGER NOT NULL,
                detail TEXT
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS isolation_proofs (
                proof_id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                target_worker TEXT NOT NULL,
                target_fencing_token INTEGER NOT NULL,
                verified_state TEXT NOT NULL CHECK(verified_state IN ('confirmed_never_started', 'confirmed_stopped', 'confirmed_isolated')),
                issued_at_ms INTEGER NOT NULL,
                consumed_at_ms INTEGER,
                consumed_by_worker TEXT,
                consumed_for_new_token INTEGER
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


def _log_history(
    conn: sqlite3.Connection,
    task_id: str,
    event_type: str,
    worker_id: str | None,
    pid: int | None,
    fencing_token: int | None,
    at_ms: int,
    detail: str,
) -> None:
    conn.execute(
        """
        INSERT INTO task_history (task_id, event_type, worker_id, pid, fencing_token, at_ms, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?);
        """,
        (task_id, event_type, worker_id, pid, fencing_token, at_ms, detail),
    )


def _is_valid_ms(val: object) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val > 0


def enqueue_task(
    db_path: str,
    task_id: str,
    repo: str,
    operation: str,
    now_ms: int,
    not_before_ms: int | None = None,
) -> dict:
    if not isinstance(task_id, str) or not TASK_ID_RE.match(task_id.strip()):
        return {"ok": False, "code": "INVALID_TASK_ID", "task_id": task_id}
    clean_id = task_id.strip()
    if repo != ALLOWED_REPO:
        return {"ok": False, "code": "REPO_OUT_OF_SCOPE", "task_id": clean_id}
    if operation not in ALLOWED_OPERATIONS:
        return {"ok": False, "code": "OPERATION_FORBIDDEN", "task_id": clean_id}
    if not _is_valid_ms(now_ms):
        return {"ok": False, "code": "INVALID_CLOCK", "task_id": clean_id}
    if not_before_ms is not None and not _is_valid_ms(not_before_ms):
        return {"ok": False, "code": "INVALID_NOT_BEFORE", "task_id": clean_id}

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        existing = conn.execute(
            "SELECT status, fencing_token FROM tasks WHERE task_id = ?;", (clean_id,)
        ).fetchone()
        if existing is not None:
            _log_history(
                conn,
                clean_id,
                "DUPLICATE_ENQUEUE_REJECTED",
                None,
                os.getpid(),
                int(existing["fencing_token"]),
                now_ms,
                f"existing_status={existing['status']}",
            )
            conn.execute("COMMIT;")
            return {
                "ok": False,
                "code": "DUPLICATE_TASK_ID",
                "task_id": clean_id,
                "existing_status": existing["status"],
            }

        conn.execute(
            """
            INSERT INTO tasks (
                task_id, repo, operation, status, owner_worker, owner_pid,
                fencing_token, leased_at_ms, lease_expires_at_ms, not_before_ms, acked_at_ms,
                created_at_ms, updated_at_ms, result_summary
            ) VALUES (?, ?, ?, 'queued', NULL, NULL, 0, NULL, NULL, ?, NULL, ?, ?, NULL);
            """,
            (clean_id, repo, operation, not_before_ms, now_ms, now_ms),
        )
        _log_history(
            conn,
            clean_id,
            "ENQUEUED",
            None,
            os.getpid(),
            0,
            now_ms,
            f"{repo}:{operation}" + (f",not_before_ms={not_before_ms}" if not_before_ms is not None else ""),
        )
        conn.execute("COMMIT;")
        return {
            "ok": True,
            "code": "ENQUEUED",
            "task_id": clean_id,
            "status": "queued",
            "fencing_token": 0,
            "not_before_ms": not_before_ms,
            "actual_agent_dispatch": False,
        }
    except sqlite3.IntegrityError:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        return {"ok": False, "code": "DUPLICATE_TASK_ID", "task_id": clean_id}
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def claim_task(
    db_path: str,
    task_id: str,
    worker_id: str,
    now_ms: int,
    lease_ttl_ms: int = 30_000,
    pid: int | None = None,
    *,
    clock_trusted: bool = True,
) -> dict:
    if not isinstance(task_id, str) or not TASK_ID_RE.match(task_id.strip()):
        return {"claimed": False, "code": "INVALID_TASK_ID", "pid": pid or os.getpid()}
    if not isinstance(worker_id, str) or not WORKER_ID_RE.match(worker_id.strip()):
        return {"claimed": False, "code": "INVALID_WORKER_ID", "pid": pid or os.getpid()}
    if not clock_trusted or not _is_valid_ms(now_ms):
        return {
            "claimed": False,
            "code": "UNKNOWN_CLOCK",
            "state": "UNKNOWN",
            "task_consumed": False,
            "pid": pid or os.getpid(),
        }
    if not _is_valid_ms(lease_ttl_ms):
        return {"claimed": False, "code": "INVALID_CLOCK_OR_TTL", "pid": pid or os.getpid()}

    clean_id = task_id.strip()
    clean_worker = worker_id.strip()
    caller_pid = os.getpid() if pid is None else int(pid)

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (clean_id,)).fetchone()
        if row is None:
            conn.execute("ROLLBACK;")
            return {"claimed": False, "code": "TASK_NOT_FOUND", "task_id": clean_id, "worker_id": clean_worker, "pid": caller_pid}

        status = row["status"]
        current_token = int(row["fencing_token"])
        expires_at = row["lease_expires_at_ms"]
        not_before_ms = row["not_before_ms"]

        if status == "unknown":
            _log_history(conn, clean_id, "UNKNOWN_FROZEN_REJECTED", clean_worker, caller_pid, current_token, now_ms, "task frozen in unknown state; dual execution forbidden")
            conn.execute("COMMIT;")
            return {
                "claimed": False,
                "code": "TASK_STATE_UNKNOWN",
                "state": "UNKNOWN",
                "dual_execution_forbidden": True,
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "fencing_token": current_token,
            }

        if status == "completed":
            _log_history(conn, clean_id, "COMPLETED_RECLAIM_REJECTED", clean_worker, caller_pid, current_token, now_ms, "already completed")
            conn.execute("COMMIT;")
            return {
                "claimed": False,
                "code": "ALREADY_COMPLETED",
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "fencing_token": current_token,
            }

        if status == "failed":
            _log_history(conn, clean_id, "FAILED_RECLAIM_REJECTED", clean_worker, caller_pid, current_token, now_ms, "already failed; retry must mint new task_id")
            conn.execute("COMMIT;")
            return {
                "claimed": False,
                "code": "ALREADY_FAILED",
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "fencing_token": current_token,
            }

        if status == "queued" and not_before_ms is not None and now_ms < int(not_before_ms):
            _log_history(
                conn,
                clean_id,
                "EARLY_WAKE_REJECTED",
                clean_worker,
                caller_pid,
                current_token,
                now_ms,
                f"now_ms={now_ms} < not_before_ms={int(not_before_ms)}",
            )
            conn.execute("COMMIT;")
            return {
                "claimed": False,
                "code": "NOT_BEFORE_NOT_REACHED",
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "not_before_ms": int(not_before_ms),
                "now_ms": now_ms,
                "task_consumed": False,
                "fencing_token": current_token,
            }

        if status == "queued":
            new_token = current_token + 1
            new_expires_at = now_ms + lease_ttl_ms
            cur = conn.execute(
                """
                UPDATE tasks
                SET status = 'leased',
                    owner_worker = ?,
                    owner_pid = ?,
                    fencing_token = ?,
                    leased_at_ms = ?,
                    lease_expires_at_ms = ?,
                    acked_at_ms = NULL,
                    updated_at_ms = ?
                WHERE task_id = ? AND status = 'queued' AND fencing_token = ?;
                """,
                (clean_worker, caller_pid, new_token, now_ms, new_expires_at, now_ms, clean_id, current_token),
            )
            if cur.rowcount != 1:
                conn.execute("ROLLBACK;")
                return {
                    "claimed": False,
                    "code": "CAS_CONFLICT",
                    "task_id": clean_id,
                    "worker_id": clean_worker,
                    "pid": caller_pid,
                }
            _log_history(
                conn,
                clean_id,
                "CLAIMED",
                clean_worker,
                caller_pid,
                new_token,
                now_ms,
                f"prev_token={current_token},expires_at_ms={new_expires_at}",
            )
            conn.execute("COMMIT;")
            return {
                "claimed": True,
                "code": "CLAIMED",
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "fencing_token": new_token,
                "leased_at_ms": now_ms,
                "lease_expires_at_ms": new_expires_at,
                "actual_agent_dispatch": False,
            }

        is_expired_lease = status == "leased" and expires_at is not None and now_ms >= int(expires_at)
        if is_expired_lease:
            _log_history(
                conn,
                clean_id,
                "EXPIRED_RECLAIM_BLOCKED_NEEDS_RECOVERY_GATE",
                clean_worker,
                caller_pid,
                current_token,
                now_ms,
                f"held_by={row['owner_worker']}(pid={row['owner_pid']}),expired_at={expires_at}",
            )
            conn.execute("COMMIT;")
            return {
                "claimed": False,
                "code": "LEASE_EXPIRED_REQUIRES_RECOVERY_GATE",
                "state": "UNKNOWN",
                "dual_execution_forbidden": True,
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "active_owner_worker": row["owner_worker"],
                "active_owner_pid": row["owner_pid"],
                "active_fencing_token": current_token,
                "lease_expires_at_ms": expires_at,
            }

        _log_history(
            conn,
            clean_id,
            "CLAIM_REJECTED",
            clean_worker,
            caller_pid,
            current_token,
            now_ms,
            f"held_by={row['owner_worker']}(pid={row['owner_pid']})",
        )
        conn.execute("COMMIT;")
        return {
            "claimed": False,
            "code": "LEASE_HELD_BY_OTHER",
            "task_id": clean_id,
            "worker_id": clean_worker,
            "pid": caller_pid,
            "active_owner_worker": row["owner_worker"],
            "active_owner_pid": row["owner_pid"],
            "active_fencing_token": current_token,
            "lease_expires_at_ms": expires_at,
        }
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def submit_result(
    db_path: str,
    task_id: str,
    worker_id: str,
    fencing_token: int,
    outcome: str,
    result_summary: str,
    now_ms: int,
) -> dict:
    if outcome not in ("completed", "failed"):
        return {"accepted": False, "code": "INVALID_OUTCOME"}
    if not isinstance(fencing_token, int) or isinstance(fencing_token, bool) or fencing_token <= 0:
        return {"accepted": False, "code": "INVALID_FENCING_TOKEN"}
    if not _is_valid_ms(now_ms):
        return {"accepted": False, "code": "INVALID_CLOCK"}
    clean_summary = str(result_summary or "").strip()
    if not clean_summary or FORBIDDEN_SUMMARY_RE.search(clean_summary):
        return {"accepted": False, "code": "INVALID_OR_SENSITIVE_SUMMARY"}

    clean_id = task_id.strip()
    clean_worker = worker_id.strip()
    caller_pid = os.getpid()

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (clean_id,)).fetchone()
        if row is None:
            conn.execute("ROLLBACK;")
            return {"accepted": False, "code": "TASK_NOT_FOUND", "task_id": clean_id}

        current_token = int(row["fencing_token"])
        status = row["status"]
        expires_at = row["lease_expires_at_ms"]

        if status != "leased":
            _log_history(conn, clean_id, "STALE_TOKEN_REJECTED", clean_worker, caller_pid, fencing_token, now_ms, f"status={status}")
            conn.execute("COMMIT;")
            return {
                "accepted": False,
                "code": "TASK_NOT_LEASED",
                "task_id": clean_id,
                "current_status": status,
                "current_fencing_token": current_token,
            }

        if fencing_token != current_token or row["owner_worker"] != clean_worker:
            _log_history(
                conn,
                clean_id,
                "STALE_TOKEN_REJECTED",
                clean_worker,
                caller_pid,
                fencing_token,
                now_ms,
                f"expected_token={current_token},expected_owner={row['owner_worker']}",
            )
            conn.execute("COMMIT;")
            return {
                "accepted": False,
                "code": "STALE_FENCING_TOKEN",
                "task_id": clean_id,
                "submitted_token": fencing_token,
                "current_fencing_token": current_token,
                "current_owner_worker": row["owner_worker"],
            }

        if expires_at is None or now_ms >= int(expires_at):
            _log_history(
                conn,
                clean_id,
                "STALE_TOKEN_REJECTED",
                clean_worker,
                caller_pid,
                fencing_token,
                now_ms,
                f"lease_expired_at={expires_at}",
            )
            conn.execute("COMMIT;")
            return {
                "accepted": False,
                "code": "LEASE_EXPIRED",
                "task_id": clean_id,
                "submitted_token": fencing_token,
                "lease_expires_at_ms": expires_at,
            }

        cur = conn.execute(
            """
            UPDATE tasks
            SET status = ?,
                result_summary = ?,
                updated_at_ms = ?
            WHERE task_id = ? AND status = 'leased' AND fencing_token = ?;
            """,
            (outcome, clean_summary[:240], now_ms, clean_id, fencing_token),
        )
        if cur.rowcount != 1:
            conn.execute("ROLLBACK;")
            return {"accepted": False, "code": "CAS_CONFLICT", "task_id": clean_id}

        _log_history(
            conn,
            clean_id,
            "COMPLETED" if outcome == "completed" else "FAILED",
            clean_worker,
            caller_pid,
            fencing_token,
            now_ms,
            clean_summary[:240],
        )
        conn.execute("COMMIT;")
        return {
            "accepted": True,
            "code": "RESULT_RECORDED",
            "task_id": clean_id,
            "status": outcome,
            "fencing_token": fencing_token,
            "worker_id": clean_worker,
            "pid": caller_pid,
        }
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def register_lab_isolation_proof(
    db_path: str,
    proof_id: str,
    task_id: str,
    target_worker: str,
    target_fencing_token: int,
    verified_state: str,
    issued_at_ms: int,
    *,
    clock_trusted: bool = True,
) -> dict:
    """
    LOCAL SYNTHETIC LAB FIXTURE ONLY.
    Registers a single-use proof bound strictly to (task_id, target_worker, target_fencing_token, verified_state).
    Does NOT prove real external cross-platform worker isolation (real distributed fencing remains NOT RUN).
    """
    if not clock_trusted or not _is_valid_ms(issued_at_ms):
        return {"ok": False, "code": "UNKNOWN_CLOCK", "state": "UNKNOWN"}
    clean_proof = str(proof_id or "").strip()
    if len(clean_proof) < 4 or FORBIDDEN_SUMMARY_RE.search(clean_proof):
        return {"ok": False, "code": "INVALID_PROOF_ID"}
    if not isinstance(task_id, str) or not TASK_ID_RE.match(task_id.strip()):
        return {"ok": False, "code": "INVALID_TASK_ID"}
    if not isinstance(target_worker, str) or not WORKER_ID_RE.match(target_worker.strip()):
        return {"ok": False, "code": "INVALID_WORKER_ID"}
    if not isinstance(target_fencing_token, int) or isinstance(target_fencing_token, bool) or target_fencing_token <= 0:
        return {"ok": False, "code": "INVALID_FENCING_TOKEN"}
    if verified_state not in VERIFIED_PRIOR_STATES:
        return {"ok": False, "code": "INVALID_VERIFIED_STATE"}

    clean_id = task_id.strip()
    clean_worker = target_worker.strip()
    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        conn.execute(
            """
            INSERT INTO isolation_proofs (
                proof_id, task_id, target_worker, target_fencing_token,
                verified_state, issued_at_ms, consumed_at_ms, consumed_by_worker, consumed_for_new_token
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL);
            """,
            (clean_proof, clean_id, clean_worker, target_fencing_token, verified_state, issued_at_ms),
        )
        _log_history(
            conn,
            clean_id,
            "LAB_ISOLATION_PROOF_REGISTERED",
            clean_worker,
            os.getpid(),
            target_fencing_token,
            issued_at_ms,
            f"proof={clean_proof[:60]},verified_state={verified_state}",
        )
        conn.execute("COMMIT;")
        return {
            "ok": True,
            "code": "LAB_ISOLATION_PROOF_REGISTERED",
            "proof_id": clean_proof,
            "task_id": clean_id,
            "target_worker": clean_worker,
            "target_fencing_token": target_fencing_token,
            "verified_state": verified_state,
            "synthetic_lab_fixture_only": True,
        }
    except sqlite3.IntegrityError:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        return {"ok": False, "code": "DUPLICATE_PROOF_ID", "proof_id": clean_proof}
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def record_ack(
    db_path: str,
    task_id: str,
    worker_id: str,
    fencing_token: int,
    now_ms: int,
    *,
    clock_trusted: bool = True,
) -> dict:
    if not clock_trusted or not _is_valid_ms(now_ms):
        return {"acked": False, "code": "UNKNOWN_CLOCK", "state": "UNKNOWN"}
    if not isinstance(fencing_token, int) or isinstance(fencing_token, bool) or fencing_token <= 0:
        return {"acked": False, "code": "INVALID_FENCING_TOKEN"}
    clean_id = task_id.strip()
    clean_worker = worker_id.strip()
    caller_pid = os.getpid()

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (clean_id,)).fetchone()
        if row is None:
            conn.execute("ROLLBACK;")
            return {"acked": False, "code": "TASK_NOT_FOUND", "task_id": clean_id}
        if row["status"] != "leased":
            conn.execute("ROLLBACK;")
            return {"acked": False, "code": "TASK_NOT_LEASED", "status": row["status"], "task_id": clean_id}
        if int(row["fencing_token"]) != fencing_token or row["owner_worker"] != clean_worker:
            _log_history(conn, clean_id, "STALE_ACK_REJECTED", clean_worker, caller_pid, fencing_token, now_ms, f"expected_token={row['fencing_token']}")
            conn.execute("COMMIT;")
            return {"acked": False, "code": "STALE_FENCING_TOKEN", "task_id": clean_id}

        leased_at_ms = row["leased_at_ms"]
        expires_at = row["lease_expires_at_ms"]
        if leased_at_ms is not None and now_ms < int(leased_at_ms):
            _log_history(conn, clean_id, "INVALID_ACK_BEFORE_LEASE", clean_worker, caller_pid, fencing_token, now_ms, f"now_ms={now_ms} < leased_at_ms={int(leased_at_ms)}")
            conn.execute("COMMIT;")
            return {
                "acked": False,
                "code": "ACK_BEFORE_LEASE_START",
                "task_id": clean_id,
                "leased_at_ms": int(leased_at_ms),
                "now_ms": now_ms,
            }
        if expires_at is None or now_ms >= int(expires_at):
            _log_history(conn, clean_id, "STALE_ACK_REJECTED", clean_worker, caller_pid, fencing_token, now_ms, f"lease_expired_at={expires_at}")
            conn.execute("COMMIT;")
            return {
                "acked": False,
                "code": "LEASE_EXPIRED",
                "task_id": clean_id,
                "lease_expires_at_ms": expires_at,
                "now_ms": now_ms,
            }

        conn.execute(
            "UPDATE tasks SET acked_at_ms = ?, updated_at_ms = ? WHERE task_id = ? AND status = 'leased' AND fencing_token = ?;",
            (now_ms, now_ms, clean_id, fencing_token),
        )
        _log_history(conn, clean_id, "ACK_RECORDED", clean_worker, caller_pid, fencing_token, now_ms, "worker ack persisted")
        conn.execute("COMMIT;")
        return {"acked": True, "code": "ACK_RECORDED", "task_id": clean_id, "fencing_token": fencing_token, "acked_at_ms": now_ms}
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def mark_task_unknown(
    db_path: str,
    task_id: str,
    reason: str,
    now_ms: int,
    *,
    clock_trusted: bool = True,
) -> dict:
    if not clock_trusted or not _is_valid_ms(now_ms):
        return {"ok": False, "code": "UNKNOWN_CLOCK", "state": "UNKNOWN", "prior_worker_stopped_proven": False}
    clean_id = task_id.strip()
    clean_reason = str(reason or "").strip()
    if not clean_reason or FORBIDDEN_SUMMARY_RE.search(clean_reason):
        return {"ok": False, "code": "INVALID_OR_SENSITIVE_REASON", "task_id": clean_id}

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (clean_id,)).fetchone()
        if row is None:
            conn.execute("ROLLBACK;")
            return {"ok": False, "code": "TASK_NOT_FOUND", "task_id": clean_id}
        if row["status"] in ("completed", "failed"):
            conn.execute("ROLLBACK;")
            return {"ok": False, "code": "ALREADY_TERMINAL", "status": row["status"], "task_id": clean_id}
        cur_token = int(row["fencing_token"])
        conn.execute(
            "UPDATE tasks SET status = 'unknown', updated_at_ms = ? WHERE task_id = ?;",
            (now_ms, clean_id),
        )
        _log_history(conn, clean_id, "MARKED_UNKNOWN", row["owner_worker"], os.getpid(), cur_token, now_ms, clean_reason[:200])
        conn.execute("COMMIT;")
        return {
            "ok": True,
            "code": "MARKED_UNKNOWN",
            "state": "UNKNOWN",
            "task_id": clean_id,
            "fencing_token": cur_token,
            "prior_worker_stopped_proven": False,
            "dual_execution_forbidden": True,
        }
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def recovery_claim_task(
    db_path: str,
    task_id: str,
    backup_worker_id: str,
    now_ms: int,
    lease_ttl_ms: int = 30_000,
    *,
    clock_trusted: bool = False,
    prior_worker_state: str = "unknown",
    isolation_proof_ref: str | None = None,
    external_write_mode: str = "unfenced_external_write",
    pid: int | None = None,
) -> dict:
    """
    Fail-closed recovery claim gate implementing TOWER-RELAY-FAULT-01:
    1) Untrusted/invalid clock -> UNKNOWN (never consumes task, never fails over).
    2) now < not_before_ms -> rejects early wake without consuming task.
    3) Missing/unverified prior worker stop/isolation proof (incl. 10-min ACK timeout or quota/net interruption)
       -> freezes task as UNKNOWN and forbids backup dual execution.
    4) Unfenced / non-idempotent external writes -> rejects unsafe failover even if worker state is claimed stopped.
    5) Only verified isolation + safe external mode + atomic CAS grants a strictly higher fencing_token.

    NOTE: Local temp SQLite lab ONLY. Real distributed atomic store & external fencing remain NOT RUN.
    """
    caller_pid = os.getpid() if pid is None else int(pid)
    if not isinstance(task_id, str) or not TASK_ID_RE.match(task_id.strip()):
        return {"claimed": False, "code": "INVALID_TASK_ID", "pid": caller_pid}
    if not isinstance(backup_worker_id, str) or not WORKER_ID_RE.match(backup_worker_id.strip()):
        return {"claimed": False, "code": "INVALID_WORKER_ID", "pid": caller_pid}
    if not clock_trusted or not _is_valid_ms(now_ms):
        return {
            "claimed": False,
            "code": "UNKNOWN_CLOCK",
            "state": "UNKNOWN",
            "safe_to_failover": False,
            "task_consumed": False,
            "pid": caller_pid,
            "real_distributed_fencing_status": "NOT RUN",
        }
    if not _is_valid_ms(lease_ttl_ms):
        return {"claimed": False, "code": "INVALID_TTL", "pid": caller_pid}

    clean_id = task_id.strip()
    clean_worker = backup_worker_id.strip()
    clean_proof = str(isolation_proof_ref or "").strip()
    proof_ok = len(clean_proof) >= 4 and not FORBIDDEN_SUMMARY_RE.search(clean_proof)

    conn = _open_conn(db_path)
    try:
        conn.execute("BEGIN IMMEDIATE;")
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (clean_id,)).fetchone()
        if row is None:
            conn.execute("ROLLBACK;")
            return {"claimed": False, "code": "TASK_NOT_FOUND", "task_id": clean_id, "pid": caller_pid}

        status = row["status"]
        current_token = int(row["fencing_token"])
        not_before_ms = row["not_before_ms"]
        acked_at_ms = row["acked_at_ms"]
        elapsed_since_lease_ms = now_ms - int(row["updated_at_ms"])
        ack_timeout_reached = status == "leased" and acked_at_ms is None and elapsed_since_lease_ms >= ACK_TIMEOUT_MS

        if status == "completed":
            conn.execute("ROLLBACK;")
            return {"claimed": False, "code": "ALREADY_COMPLETED", "task_id": clean_id, "fencing_token": current_token, "pid": caller_pid}
        if status == "failed":
            conn.execute("ROLLBACK;")
            return {"claimed": False, "code": "ALREADY_FAILED", "task_id": clean_id, "fencing_token": current_token, "pid": caller_pid}

        if status == "queued":
            if not_before_ms is not None and now_ms < int(not_before_ms):
                _log_history(conn, clean_id, "EARLY_WAKE_REJECTED", clean_worker, caller_pid, current_token, now_ms, f"now_ms={now_ms} < not_before_ms={int(not_before_ms)}")
                conn.execute("COMMIT;")
                return {
                    "claimed": False,
                    "code": "NOT_BEFORE_NOT_REACHED",
                    "task_id": clean_id,
                    "not_before_ms": int(not_before_ms),
                    "now_ms": now_ms,
                    "task_consumed": False,
                    "fencing_token": current_token,
                    "pid": caller_pid,
                }
            # Normal first claim on queued task once not_before is reached
            new_token = current_token + 1
            new_expires_at = now_ms + lease_ttl_ms
            conn.execute(
                """
                UPDATE tasks
                SET status = 'leased', owner_worker = ?, owner_pid = ?, fencing_token = ?,
                    leased_at_ms = ?, lease_expires_at_ms = ?, acked_at_ms = NULL, updated_at_ms = ?
                WHERE task_id = ? AND status = 'queued' AND fencing_token = ?;
                """,
                (clean_worker, caller_pid, new_token, now_ms, new_expires_at, now_ms, clean_id, current_token),
            )
            _log_history(conn, clean_id, "CLAIMED", clean_worker, caller_pid, new_token, now_ms, f"recovery_gate_first_claim,expires_at_ms={new_expires_at}")
            conn.execute("COMMIT;")
            return {
                "claimed": True,
                "code": "CLAIMED",
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "fencing_token": new_token,
                "leased_at_ms": now_ms,
                "lease_expires_at_ms": new_expires_at,
                "real_distributed_fencing_status": "NOT RUN",
            }

        # status is 'leased' or 'unknown': require verified stop/isolation proof bound to (task_id, current owner, current token, verified_state)
        proof_row = None
        proof_error = None
        if prior_worker_state not in VERIFIED_PRIOR_STATES or not proof_ok:
            proof_error = "ISOLATION_PROOF_MISSING_OR_INVALID"
        else:
            proof_row = conn.execute(
                "SELECT * FROM isolation_proofs WHERE proof_id = ?;",
                (clean_proof,),
            ).fetchone()
            if proof_row is None:
                proof_error = "ISOLATION_PROOF_NOT_FOUND"
            elif proof_row["consumed_at_ms"] is not None:
                proof_error = "ISOLATION_PROOF_ALREADY_CONSUMED"
            elif (
                proof_row["task_id"] != clean_id
                or proof_row["target_worker"] != row["owner_worker"]
                or int(proof_row["target_fencing_token"]) != current_token
                or proof_row["verified_state"] != prior_worker_state
            ):
                proof_error = "ISOLATION_PROOF_BINDING_MISMATCH"

        if proof_error is not None:
            if status == "leased" and ack_timeout_reached:
                conn.execute("UPDATE tasks SET status = 'unknown', updated_at_ms = ? WHERE task_id = ?;", (now_ms, clean_id))
            _log_history(
                conn,
                clean_id,
                "FAILOVER_BLOCKED_UNKNOWN",
                clean_worker,
                caller_pid,
                current_token,
                now_ms,
                f"reason={proof_error},prior_worker_state={prior_worker_state},proof_ok={proof_ok},ack_timeout_reached={ack_timeout_reached}",
            )
            conn.execute("COMMIT;")
            return {
                "claimed": False,
                "code": "UNKNOWN_FROZEN_NO_DUAL_EXECUTION",
                "reason_code": proof_error,
                "state": "UNKNOWN",
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "current_fencing_token": current_token,
                "ack_timeout_reached": ack_timeout_reached,
                "safe_to_failover": False,
                "dual_execution_forbidden": True,
                "real_distributed_fencing_status": "NOT RUN",
            }

        # Even if prior worker state is verified stopped/isolated, unfenced external writes CANNOT be claimed safe
        if external_write_mode not in SAFE_EXTERNAL_WRITE_MODES:
            _log_history(
                conn,
                clean_id,
                "FAILOVER_BLOCKED_UNFENCED_EXTERNAL",
                clean_worker,
                caller_pid,
                current_token,
                now_ms,
                f"external_write_mode={external_write_mode}",
            )
            conn.execute("COMMIT;")
            return {
                "claimed": False,
                "code": "UNFENCED_EXTERNAL_SIDE_EFFECT",
                "state": "UNKNOWN",
                "task_id": clean_id,
                "worker_id": clean_worker,
                "pid": caller_pid,
                "current_fencing_token": current_token,
                "external_write_mode": external_write_mode,
                "safe_to_failover": False,
                "dual_execution_forbidden": True,
                "real_distributed_fencing_status": "NOT RUN",
            }

        new_token = current_token + 1
        new_expires_at = now_ms + lease_ttl_ms
        cur_proof = conn.execute(
            """
            UPDATE isolation_proofs
            SET consumed_at_ms = ?, consumed_by_worker = ?, consumed_for_new_token = ?
            WHERE proof_id = ? AND consumed_at_ms IS NULL AND task_id = ? AND target_worker = ? AND target_fencing_token = ?;
            """,
            (now_ms, clean_worker, new_token, clean_proof, clean_id, row["owner_worker"], current_token),
        )
        if cur_proof.rowcount != 1:
            conn.execute("ROLLBACK;")
            return {
                "claimed": False,
                "code": "UNKNOWN_FROZEN_NO_DUAL_EXECUTION",
                "reason_code": "ISOLATION_PROOF_ALREADY_CONSUMED",
                "state": "UNKNOWN",
                "task_id": clean_id,
                "pid": caller_pid,
                "safe_to_failover": False,
                "dual_execution_forbidden": True,
                "real_distributed_fencing_status": "NOT RUN",
            }

        cur = conn.execute(
            """
            UPDATE tasks
            SET status = 'leased', owner_worker = ?, owner_pid = ?, fencing_token = ?,
                leased_at_ms = ?, lease_expires_at_ms = ?, acked_at_ms = NULL, updated_at_ms = ?
            WHERE task_id = ? AND status IN ('leased', 'unknown') AND fencing_token = ?;
            """,
            (clean_worker, caller_pid, new_token, now_ms, new_expires_at, now_ms, clean_id, current_token),
        )
        if cur.rowcount != 1:
            conn.execute("ROLLBACK;")
            return {"claimed": False, "code": "CAS_CONFLICT", "task_id": clean_id, "pid": caller_pid}

        _log_history(
            conn,
            clean_id,
            "RECLAIMED_AFTER_VERIFIED_ISOLATION",
            clean_worker,
            caller_pid,
            new_token,
            now_ms,
            f"prev_token={current_token},prior_worker_state={prior_worker_state},proof={clean_proof[:60]},ext={external_write_mode}",
        )
        conn.execute("COMMIT;")
        return {
            "claimed": True,
            "code": "RECLAIMED_AFTER_VERIFIED_ISOLATION",
            "task_id": clean_id,
            "worker_id": clean_worker,
            "pid": caller_pid,
            "old_fencing_token": current_token,
            "fencing_token": new_token,
            "leased_at_ms": now_ms,
            "lease_expires_at_ms": new_expires_at,
            "prior_worker_state": prior_worker_state,
            "proof_id_consumed": clean_proof,
            "external_write_mode": external_write_mode,
            "safe_to_failover": True,
            "real_distributed_fencing_status": "NOT RUN",
        }
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


def inspect_task(db_path: str, task_id: str) -> dict:
    conn = _open_conn(db_path)
    try:
        row = conn.execute("SELECT * FROM tasks WHERE task_id = ?;", (task_id,)).fetchone()
        hist_rows = conn.execute(
            "SELECT seq, event_type, worker_id, pid, fencing_token, at_ms, detail FROM task_history WHERE task_id = ? ORDER BY seq ASC;",
            (task_id,),
        ).fetchall()
        return {
            "inspector_pid": os.getpid(),
            "task": dict(row) if row is not None else None,
            "history": [dict(h) for h in hist_rows],
        }
    finally:
        conn.close()


def _spawn_claim_worker(
    db_path: str,
    task_id: str,
    worker_id: str,
    now_ms: int,
    lease_ttl_ms: int,
    barrier_epoch: float | None = None,
) -> subprocess.Popen:
    cmd = [
        sys.executable,
        os.path.abspath(__file__),
        "--worker-claim",
        "--db",
        db_path,
        "--task-id",
        task_id,
        "--worker-id",
        worker_id,
        "--now-ms",
        str(now_ms),
        "--lease-ttl-ms",
        str(lease_ttl_ms),
    ]
    if barrier_epoch is not None:
        cmd.extend(["--barrier-epoch", f"{barrier_epoch:.6f}"])
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def _spawn_recovery_worker(
    db_path: str,
    task_id: str,
    worker_id: str,
    now_ms: int,
    lease_ttl_ms: int,
    prior_worker_state: str,
    proof_id: str,
    external_write_mode: str = "readonly_only",
) -> subprocess.Popen:
    cmd = [
        sys.executable,
        os.path.abspath(__file__),
        "--worker-recovery-claim",
        "--db",
        db_path,
        "--task-id",
        task_id,
        "--worker-id",
        worker_id,
        "--now-ms",
        str(now_ms),
        "--lease-ttl-ms",
        str(lease_ttl_ms),
        "--prior-worker-state",
        prior_worker_state,
        "--proof-id",
        proof_id,
        "--external-write-mode",
        external_write_mode,
    ]
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def run_lab_demo(db_path: str | None = None) -> dict:
    cleanup_dir = None
    if db_path is None:
        cleanup_dir = tempfile.TemporaryDirectory(prefix="tower_lease_lab_")
        db_path = os.path.join(cleanup_dir.name, "lease_lab.sqlite3")

    try:
        init_db(db_path)
        t0 = 1_767_220_000_000
        ttl = 30_000

        # 1. Enqueue harmless public Tower read-only lab task
        enq1 = enqueue_task(db_path, "LAB-LEASE-001", ALLOWED_REPO, "tower_public_readonly_check", t0)
        assert enq1["ok"] is True

        # 2. Spawn TWO independent OS processes racing simultaneously to claim LAB-LEASE-001
        barrier = time.time() + 0.35
        p_a = _spawn_claim_worker(db_path, "LAB-LEASE-001", "worker-alpha", t0 + 1_000, ttl, barrier)
        p_b = _spawn_claim_worker(db_path, "LAB-LEASE-001", "worker-beta", t0 + 1_000, ttl, barrier)
        out_a, err_a = p_a.communicate(timeout=15)
        out_b, err_b = p_b.communicate(timeout=15)
        if p_a.returncode != 0 or p_b.returncode != 0:
            raise RuntimeError(f"Worker claim failed: rc_a={p_a.returncode} ({err_a}), rc_b={p_b.returncode} ({err_b})")

        res_a = json.loads(out_a)
        res_b = json.loads(out_b)
        assert res_a["pid"] != res_b["pid"]
        assert res_a["pid"] != os.getpid() and res_b["pid"] != os.getpid()
        winners = [r for r in (res_a, res_b) if r["claimed"] is True]
        losers = [r for r in (res_a, res_b) if r["claimed"] is False]
        assert len(winners) == 1 and len(losers) == 1
        winner = winners[0]
        loser = losers[0]
        assert winner["fencing_token"] == 1
        assert loser["code"] == "LEASE_HELD_BY_OTHER"

        # 3a. Bare claim_task after TTL expiry MUST be blocked (no recovery bypass)
        t_expired = t0 + 35_000
        bare_reclaim = claim_task(db_path, "LAB-LEASE-001", loser["worker_id"], t_expired, ttl)
        assert bare_reclaim["claimed"] is False
        assert bare_reclaim["code"] == "LEASE_EXPIRED_REQUIRES_RECOVERY_GATE"

        # 3b. Register local synthetic single-use isolation proof bound to (LAB-LEASE-001, winner, token=1, confirmed_isolated)
        proof_id = "lab-demo-proof-lease-001-t1"
        reg_proof = register_lab_isolation_proof(
            db_path,
            proof_id,
            "LAB-LEASE-001",
            winner["worker_id"],
            winner["fencing_token"],
            "confirmed_isolated",
            t_expired,
        )
        assert reg_proof["ok"] is True

        # 3c. Losing worker reclaims in a fresh OS process through unified recovery_claim_task -> fencing_token=2
        p_reclaim = _spawn_recovery_worker(
            db_path,
            "LAB-LEASE-001",
            loser["worker_id"],
            t_expired,
            ttl,
            "confirmed_isolated",
            proof_id,
            "readonly_only",
        )
        out_reclaim, err_reclaim = p_reclaim.communicate(timeout=15)
        if p_reclaim.returncode != 0:
            raise RuntimeError(f"Reclaim worker failed: {err_reclaim}")
        reclaim_res = json.loads(out_reclaim)
        assert reclaim_res["claimed"] is True
        assert reclaim_res["fencing_token"] == 2
        assert reclaim_res["code"] == "RECLAIMED_AFTER_VERIFIED_ISOLATION"

        # 4. Original winner attempts submit with stale fencing_token=1 -> REJECTED
        stale_submit = submit_result(
            db_path,
            "LAB-LEASE-001",
            winner["worker_id"],
            winner["fencing_token"],
            "completed",
            "stale worker attempt",
            t_expired + 1_000,
        )
        assert stale_submit["accepted"] is False
        assert stale_submit["code"] == "STALE_FENCING_TOKEN"

        # 5. Active holder submits with valid fencing_token=2 -> ACCEPTED
        valid_submit = submit_result(
            db_path,
            "LAB-LEASE-001",
            reclaim_res["worker_id"],
            reclaim_res["fencing_token"],
            "completed",
            "harmless readonly lab check PASS",
            t_expired + 2_000,
        )
        assert valid_submit["accepted"] is True
        assert valid_submit["status"] == "completed"

        # 6. Post-completion reclaim & re-enqueue -> BOTH REJECTED
        reclaim_after_done = claim_task(db_path, "LAB-LEASE-001", "worker-gamma", t_expired + 3_000, ttl)
        assert reclaim_after_done["claimed"] is False
        assert reclaim_after_done["code"] == "ALREADY_COMPLETED"
        reenqueue_after_done = enqueue_task(db_path, "LAB-LEASE-001", ALLOWED_REPO, "tower_public_readonly_check", t_expired + 3_000)
        assert reenqueue_after_done["ok"] is False
        assert reenqueue_after_done["code"] == "DUPLICATE_TASK_ID"

        # 7. Second task transitions to failed -> failure history preserved & re-claim/re-enqueue rejected
        enq2 = enqueue_task(db_path, "LAB-LEASE-FAIL-002", ALLOWED_REPO, "tower_harmless_lab_noop", t0 + 100)
        assert enq2["ok"] is True
        claim2 = claim_task(db_path, "LAB-LEASE-FAIL-002", "worker-alpha", t0 + 200, ttl)
        assert claim2["claimed"] is True and claim2["fencing_token"] == 1
        fail2 = submit_result(db_path, "LAB-LEASE-FAIL-002", "worker-alpha", 1, "failed", "simulated harmless check failure", t0 + 300)
        assert fail2["accepted"] is True and fail2["status"] == "failed"
        reclaim_failed = claim_task(db_path, "LAB-LEASE-FAIL-002", "worker-beta", t0 + 40_000, ttl)
        assert reclaim_failed["claimed"] is False and reclaim_failed["code"] == "ALREADY_FAILED"
        reenqueue_failed = enqueue_task(db_path, "LAB-LEASE-FAIL-002", ALLOWED_REPO, "tower_harmless_lab_noop", t0 + 40_000)
        assert reenqueue_failed["ok"] is False and reenqueue_failed["code"] == "DUPLICATE_TASK_ID"

        # 8. Restarted fresh OS process reopens SQLite DB file from disk and reads back persisted state + failure history
        proc_inspect_1 = subprocess.run(
            [sys.executable, os.path.abspath(__file__), "--inspect-task", "--db", db_path, "--task-id", "LAB-LEASE-001"],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        proc_inspect_2 = subprocess.run(
            [sys.executable, os.path.abspath(__file__), "--inspect-task", "--db", db_path, "--task-id", "LAB-LEASE-FAIL-002"],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        reopened_1 = json.loads(proc_inspect_1.stdout)
        reopened_2 = json.loads(proc_inspect_2.stdout)
        assert reopened_1["inspector_pid"] != os.getpid()
        assert reopened_1["task"]["status"] == "completed"
        assert reopened_1["task"]["fencing_token"] == 2
        assert reopened_2["task"]["status"] == "failed"
        assert any(h["event_type"] == "FAILED" for h in reopened_2["history"])

        return {
            "lab_id": "DYNAMIC-DISPATCH-05",
            "environment_scope": "LOCAL_TEMP_SQLITE_MULTIPROCESS_LAB_ONLY",
            "cross_platform_real_dispatch_status": "NOT RUN",
            "actual_agent_dispatch": False,
            "parent_pid": os.getpid(),
            "concurrent_claim_race": {
                "task_id": "LAB-LEASE-001",
                "process_a": res_a,
                "process_b": res_b,
                "winner_worker": winner["worker_id"],
                "winner_pid": winner["pid"],
                "winner_fencing_token": winner["fencing_token"],
                "loser_worker": loser["worker_id"],
                "loser_pid": loser["pid"],
                "loser_code": loser["code"],
            },
            "expiry_reclaim_and_fencing": {
                "bare_reclaim_blocked": bare_reclaim,
                "reclaim_worker": reclaim_res["worker_id"],
                "reclaim_pid": reclaim_res["pid"],
                "old_fencing_token": winner["fencing_token"],
                "new_fencing_token": reclaim_res["fencing_token"],
                "proof_id_consumed": reclaim_res["proof_id_consumed"],
                "stale_submit_result": stale_submit,
                "valid_submit_result": valid_submit,
            },
            "post_completion_guards": {
                "reclaim_after_done": reclaim_after_done,
                "reenqueue_after_done": reenqueue_after_done,
            },
            "failure_history_guards": {
                "fail_submit": fail2,
                "reclaim_after_fail": reclaim_failed,
                "reenqueue_after_fail": reenqueue_failed,
            },
            "restarted_process_db_reopen": {
                "lab_lease_001": {
                    "inspector_pid": reopened_1["inspector_pid"],
                    "status": reopened_1["task"]["status"],
                    "fencing_token": reopened_1["task"]["fencing_token"],
                    "owner_worker": reopened_1["task"]["owner_worker"],
                    "history_events": [h["event_type"] for h in reopened_1["history"]],
                },
                "lab_lease_fail_002": {
                    "inspector_pid": reopened_2["inspector_pid"],
                    "status": reopened_2["task"]["status"],
                    "fencing_token": reopened_2["task"]["fencing_token"],
                    "history_events": [h["event_type"] for h in reopened_2["history"]],
                },
            },
        }
    finally:
        if cleanup_dir is not None:
            cleanup_dir.cleanup()


def main() -> int:
    parser = argparse.ArgumentParser(description="Local SQLite persistent queue/lease/fencing lab (DYNAMIC-DISPATCH-05)")
    parser.add_argument("--run-demo", action="store_true", help="Run full multi-process SQLite lease/fencing lab experiment")
    parser.add_argument("--worker-claim", action="store_true", help="Internal child-process worker claim mode")
    parser.add_argument("--worker-recovery-claim", action="store_true", help="Internal child-process recovery gate claim mode")
    parser.add_argument("--inspect-task", action="store_true", help="Reopen DB in a fresh process and inspect task + history")
    parser.add_argument("--db", type=str, default=None, help="Path to temporary SQLite DB file")
    parser.add_argument("--task-id", type=str, default=None)
    parser.add_argument("--worker-id", type=str, default=None)
    parser.add_argument("--now-ms", type=int, default=None)
    parser.add_argument("--lease-ttl-ms", type=int, default=30_000)
    parser.add_argument("--barrier-epoch", type=float, default=None)
    parser.add_argument("--prior-worker-state", type=str, default="unknown")
    parser.add_argument("--proof-id", type=str, default=None)
    parser.add_argument("--external-write-mode", type=str, default="unfenced_external_write")
    args = parser.parse_args()

    if args.worker_claim:
        if args.barrier_epoch is not None:
            delay = args.barrier_epoch - time.time()
            if delay > 0:
                time.sleep(delay)
        res = claim_task(args.db, args.task_id, args.worker_id, args.now_ms, args.lease_ttl_ms, pid=os.getpid())
        print(json.dumps(res, ensure_ascii=False))
        return 0

    if args.worker_recovery_claim:
        res = recovery_claim_task(
            args.db,
            args.task_id,
            args.worker_id,
            args.now_ms,
            args.lease_ttl_ms,
            clock_trusted=True,
            prior_worker_state=args.prior_worker_state,
            isolation_proof_ref=args.proof_id,
            external_write_mode=args.external_write_mode,
            pid=os.getpid(),
        )
        print(json.dumps(res, ensure_ascii=False))
        return 0

    if args.inspect_task:
        res = inspect_task(args.db, args.task_id)
        print(json.dumps(res, ensure_ascii=False))
        return 0

    # Default or --run-demo
    summary = run_lab_demo(db_path=args.db)
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
