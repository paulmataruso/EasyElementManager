"""SQLite persistence: change journal, node events, PM samples, log cache.

Every managed device has its own database file (data/devices/<id>/app.db). The file used
by the functions below is chosen by the `current` context variable: request handlers get it
from the device dependency, background threads call `bind(path)` when they start.
"""
from __future__ import annotations

import contextvars
import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

current: contextvars.ContextVar[Path | None] = contextvars.ContextVar("device_db", default=None)
_local = threading.local()
_write_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()
_initialised: set[str] = set()


def bind(path: Path) -> None:
    """Select the database for the calling thread/context (creating the schema once)."""
    current.set(Path(path))
    key = str(path)
    if key not in _initialised:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        c = conn()
        c.executescript(SCHEMA)
        c.commit()
        _initialised.add(key)


def _path() -> Path:
    p = current.get()
    if p is None:
        raise RuntimeError("no device database bound to this context")
    return p


def _wlock() -> threading.Lock:
    key = str(_path())
    with _locks_guard:
        lk = _write_locks.get(key)
        if lk is None:
            lk = _write_locks[key] = threading.Lock()
        return lk

SCHEMA = """
CREATE TABLE IF NOT EXISTS journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    user TEXT,
    kind TEXT NOT NULL,          -- edit | action | rpc | cli
    summary TEXT,
    comment TEXT,
    request TEXT,                -- JSON: changes / action params
    before TEXT,                 -- JSON: previous values (for undo)
    xml TEXT,                    -- NETCONF payload sent
    result TEXT,                 -- JSON / text reply
    ok INTEGER NOT NULL,
    error TEXT,
    undo_of INTEGER
);
CREATE INDEX IF NOT EXISTS journal_ts ON journal(ts);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    event_time TEXT,
    type TEXT,
    dn TEXT,
    summary TEXT,
    data TEXT,
    raw TEXT
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS events_type ON events(type);

CREATE TABLE IF NOT EXISTS pm_files (
    name TEXT PRIMARY KEY,
    begin_ts REAL,
    end_ts REAL,
    size INTEGER,
    fetched REAL,
    parsed INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pm (
    ts REAL NOT NULL,            -- end of granularity period (epoch)
    grp TEXT NOT NULL,           -- PmGroup
    ldn TEXT NOT NULL,
    counter TEXT NOT NULL,
    value REAL,                  -- scalar value (sum for PDF/compound counters)
    raw TEXT,                    -- original value when compound
    suspect INTEGER DEFAULT 0,
    PRIMARY KEY (counter, ldn, ts)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pm_ts ON pm(ts);
CREATE INDEX IF NOT EXISTS pm_grp ON pm(grp, counter);

CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    log TEXT NOT NULL,
    file TEXT,
    size INTEGER,
    entries INTEGER
);

CREATE TABLE IF NOT EXISTS kv (
    k TEXT PRIMARY KEY,
    v TEXT
);

-- change detection (changes.py): configuration changes between two snapshots that no journal entry explains
CREATE TABLE IF NOT EXISTS config_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,            -- when detected
    snap_a TEXT NOT NULL,        -- older snapshot id
    snap_b TEXT NOT NULL,        -- newer snapshot id
    ts_a REAL,
    ts_b REAL,
    count INTEGER NOT NULL,
    areas TEXT,                  -- JSON {area: count}
    items TEXT,                  -- JSON list of the changes (capped)
    acked_ts REAL,
    acked_by TEXT
);
CREATE INDEX IF NOT EXISTS config_changes_ts ON config_changes(ts);
"""


def conn() -> sqlite3.Connection:
    conns = getattr(_local, "conns", None)
    if conns is None:
        conns = _local.conns = {}
    key = str(_path())
    c = conns.get(key)
    if c is None:
        c = sqlite3.connect(key, timeout=30, check_same_thread=False)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA synchronous=NORMAL")
        conns[key] = c
    return c


def execute(sql: str, params: tuple | list = ()) -> int:
    with _wlock():
        c = conn()
        cur = c.execute(sql, params)
        c.commit()
        return cur.lastrowid


def executemany(sql: str, rows: list) -> None:
    with _wlock():
        c = conn()
        c.executemany(sql, rows)
        c.commit()


def query(sql: str, params: tuple | list = ()) -> list[dict]:
    return [dict(r) for r in conn().execute(sql, params).fetchall()]


def one(sql: str, params: tuple | list = ()) -> dict | None:
    r = conn().execute(sql, params).fetchone()
    return dict(r) if r else None


def journal_add(kind: str, summary: str, *, user: str | None, request: Any = None, before: Any = None,
                xml: str | None = None, result: Any = None, ok: bool, error: str | None = None,
                comment: str | None = None, undo_of: int | None = None) -> int:
    return execute(
        "INSERT INTO journal(ts,user,kind,summary,comment,request,before,xml,result,ok,error,undo_of) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (time.time(), user, kind, summary, comment,
         json.dumps(request) if request is not None else None,
         json.dumps(before) if before is not None else None,
         xml,
         result if isinstance(result, str) or result is None else json.dumps(result),
         1 if ok else 0, error, undo_of),
    )


def kv_get(k: str, default=None):
    r = one("SELECT v FROM kv WHERE k=?", (k,))
    return json.loads(r["v"]) if r else default


def kv_set(k: str, v) -> None:
    execute("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, json.dumps(v)))
