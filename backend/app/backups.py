"""Backup & restore module (device scoped, /api/backups).

Parts:

* **Node backups** (RcsBrM): list, create, delete, restore (by default a *safety copy* of the
  current configuration is created and exported to the vault first), cancel, failsafe backup
  and rollback-at-restore.
* **Vault**: an off-node archive per device in the transfer area (``backups/vault/<entry>/``),
  reachable by the node through the embedded SFTP server (export pushes into it, import pulls
  from it). Each entry's metadata (name, node backup id, creation time/type, SW version, size,
  sha256, source, pin, note) is kept in the device database (table ``backup_vault``) and in
  ``vault-meta.json`` next to the files. Files the node auto-exports to ``backups/auto/`` are
  adopted into the vault automatically.
* **Policy**: a manager-side schedule per device (kv ``backups.policy``) run by a scheduler
  thread: create a backup, export it to the vault, keep N policy copies in the vault and K
  policy backups on the node. Only backups this policy created are ever deleted, and the node's
  manual-backup limit is never exceeded (so the node's own housekeeping never removes a user
  backup). Default: disabled. The node-side BrmBackupScheduler is edited in the UI through the
  changeset; no endpoint here writes it.
* **Manager self-backup**: ``GET /manager-archive`` downloads a .tar.gz of the manager's state.

Long operations run as *jobs* in a thread, one at a time per device; the UI polls
``/jobs/<id>`` or listens for ``{"type": "backup"}`` websocket events.

Every node-action endpoint accepts ``{"dry": true}``: it returns the plan and the NETCONF XML
without invoking anything. While the file DATA_DIR/backups-dry-run exists ("dry-run lock"),
every node write of this module except BrmBackup.export (a non-disruptive copy) is refused or
answered dry, and the policy scheduler does not run.
"""
from __future__ import annotations

import functools
import hashlib
import json
import logging
import math
import os
import re
import secrets
import shutil
import sqlite3
import tarfile
import tempfile
import threading
import time
import zipfile
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from . import db
from .config import DATA_DIR
from .devices import authorized_user, current_user, device_ctx
from .logs import callback_host, sftp_uri
from .netconf import NetconfError, normalize_dn, pretty
from .sftp_server import troot

log = logging.getLogger("backups")
router = APIRouter(prefix="/api/backups", dependencies=[Depends(device_ctx)])

BRM = "ManagedElement=1,SystemFunctions=1,BrM=1"
BM = f"{BRM},BrmBackupManager=1"
VAULT = "backups/vault"
AUTO = "backups/auto"
META = "vault-meta.json"
DRY_FLAG = DATA_DIR / "backups-dry-run"
POLICY_USER = "backup-policy"
DAY = 86400
NAME_RX = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")
EID_RX = re.compile(r"^\d{8}T\d{6}-[0-9a-f]{6}$")
DONE_STATES = ("FINISHED", "CANCELLED")
# actionName as written in AsyncActionProgress.actionName for each action
ACTION_NAMES = {"createBackup": "CREATE", "deleteBackup": "DELETE", "importBackup": "IMPORT", "export": "EXPORT",
                "restore": "RESTORE", "activate": "ACTIVATE", "deactivate": "DEACTIVATE"}


class Busy(Exception):
    """Another backup operation runs on this device (HTTP 409)."""


class NodeBusy(Exception):
    """The node itself reports a running backup action."""


def _light() -> bool:
    return os.environ.get("BBU_LIGHT") == "1"


def _dry_lock() -> bool:
    return DRY_FLAG.exists()


def _jsonable(x):
    try:
        json.dumps(x)
        return x
    except TypeError:
        return str(x)


def guard(fn):
    @functools.wraps(fn)
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except HTTPException:
            raise
        except Busy as e:
            return JSONResponse({"error": str(e)}, status_code=409)
        except NetconfError as e:
            return JSONResponse({"error": str(e), "details": _jsonable(e.details)}, status_code=400)
        except (ValueError, KeyError, FileNotFoundError, NodeBusy) as e:
            return JSONResponse({"error": str(e)}, status_code=400)
        except TimeoutError as e:
            return JSONResponse({"error": str(e)}, status_code=504)
        except Exception as e:  # pragma: no cover
            log.exception("backups API error")
            return JSONResponse({"error": str(e)}, status_code=500)
    return wrapper


def RT(request: Request):
    return request.state.rt


# ======================================================================= small helpers
def _iso_ts(s: Any) -> float | None:
    if not s or not isinstance(s, str):
        return None
    try:
        v = s.strip().replace("Z", "+00:00")
        d = datetime.fromisoformat(v)
        if d.tzinfo is None:
            return d.timestamp()
        return d.timestamp()
    except Exception:
        return None


def _sw(v: Any) -> str | None:
    a = v[0] if isinstance(v, list) and v else v
    if isinstance(a, dict):
        return f"{a.get('productNumber') or ''} {a.get('productRevision') or ''}".strip() or None
    return None


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _new_eid() -> str:
    return time.strftime("%Y%m%dT%H%M%S") + "-" + secrets.token_hex(3)


def _mask(params: dict | None) -> dict:
    return {k: ("********" if "pass" in k.lower() else v) for k, v in (params or {}).items()}


def _mask_uri(uri: str) -> str:
    return re.sub(r"(sftp://[^:@/]+):[^@/]*@", r"\1:********@", uri or "")


def _ok(prog: dict | None) -> bool:
    return bool(prog) and str(prog.get("result", "")).upper() == "SUCCESS"


def _journal(summary: str, user: str | None, request: Any = None, result: Any = None, ok: bool = True,
             error: str | None = None) -> int | None:
    try:
        return db.journal_add("backup", summary, user=user, request=request, result=result, ok=ok, error=error)
    except Exception as e:  # never let bookkeeping break an operation
        log.warning("journal failed: %s", e)
        return None


# ======================================================================= vault storage
VAULT_TABLE = """
CREATE TABLE IF NOT EXISTS backup_vault (
    id TEXT PRIMARY KEY,
    ts REAL NOT NULL,              -- stored in the vault
    name TEXT,                     -- backup name
    node_backup_id TEXT,           -- BrmBackup id when exported
    dn TEXT,
    creation_time TEXT,
    sw_version TEXT,
    creation_type TEXT,
    source TEXT NOT NULL,          -- export | upload | schedule | safety | node-auto | adopted
    folder TEXT NOT NULL,          -- relative to the device transfer root
    main TEXT,                     -- main file (the one to import)
    files TEXT,                    -- JSON [{name,size,sha256}]
    size INTEGER,
    sha256 TEXT,                   -- of the main file
    pinned INTEGER DEFAULT 0,
    note TEXT,
    policy INTEGER DEFAULT 0,      -- created by the backup policy (may be pruned by it)
    user TEXT,
    verified_ts REAL,
    verify_ok INTEGER
)"""
_schema_done: set[str] = set()


def _schema() -> None:
    key = str(db.current.get())
    if key in _schema_done:
        return
    db.execute(VAULT_TABLE)
    db.execute("CREATE INDEX IF NOT EXISTS backup_vault_ts ON backup_vault(ts)")
    _schema_done.add(key)


def _entry(r: dict) -> dict:
    d = dict(r)
    try:
        d["files"] = json.loads(d.get("files") or "[]")
    except Exception:
        d["files"] = []
    d["pinned"] = bool(d.get("pinned"))
    d["policy"] = bool(d.get("policy"))
    d["verify_ok"] = None if d.get("verify_ok") is None else bool(d["verify_ok"])
    try:
        d["present"] = (troot() / d["folder"] / (d.get("main") or "")).is_file()
    except Exception:
        d["present"] = False
    return d


def vault_list() -> list[dict]:
    _schema()
    return [_entry(r) for r in db.query("SELECT * FROM backup_vault ORDER BY ts DESC")]


def vault_get(eid: str) -> dict:
    if not EID_RX.match(eid or ""):
        raise ValueError("bad vault entry id")
    _schema()
    r = db.one("SELECT * FROM backup_vault WHERE id=?", (eid,))
    if not r:
        raise HTTPException(404, "no such vault entry")
    return _entry(r)


def _write_meta(e: dict) -> None:
    try:
        folder = troot() / e["folder"]
        if folder.is_dir():
            body = {k: v for k, v in e.items() if k != "present"}
            body["format"] = "bbu-manager-vault/1"
            (folder / META).write_text(json.dumps(body, indent=1))
    except Exception as ex:
        log.warning("cannot write vault metadata: %s", ex)


def _inspect(p: Path) -> dict:
    """Best-effort metadata from a backup file (name from the file name)."""
    out: dict = {}
    stem = p.name
    for suf in (".zip", ".tar.gz", ".tgz", ".gz", ".tar"):
        if stem.lower().endswith(suf):
            stem = stem[: -len(suf)]
            break
    out["name"] = stem
    try:
        if zipfile.is_zipfile(p):
            with zipfile.ZipFile(p) as z:
                names = z.namelist()
                out["members"] = len(names)
                info = next((n for n in names if n.rsplit("/", 1)[-1] == "backupinfo.xml"), None)
                if info and z.getinfo(info).file_size < 65536:
                    out.update(_backupinfo(z.read(info)))
        elif tarfile.is_tarfile(p):
            with tarfile.open(p) as t:
                out["members"] = len(t.getmembers())
    except Exception as e:
        log.debug("cannot inspect %s: %s", p, e)
    return out


def _backupinfo(raw: bytes) -> dict:
    """Metadata from the backupinfo.xml of a RadioNode backup export (zip with export.bup)."""
    from lxml import etree
    parser = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False)
    root = etree.fromstring(raw, parser)
    out: dict = {"format": "RadioNode backup export"}
    if root.get("name"):
        out["name"] = root.get("name")
    for tag, key in (("creationTime", "creationTime"), ("creationType", "creationType"), ("type", "backupType"),
                     ("exportTime", "exportTime"), ("userLabel", "userLabel")):
        el = root.find(tag)
        if el is not None and (el.text or "").strip():
            out[key] = el.text.strip()
    sv = root.find("softwareInventory/softwareVersion")
    if sv is not None:
        out["sw"] = f"{sv.get('productNumber') or ''} {sv.get('productRevision') or ''}".strip() or None
    me = root.find("managedElement")
    if me is not None:
        out["release"] = me.get("release")
        out["nodeType"] = me.get("type")
    return out


def record_entry(eid: str, sub: str, files: list[Path], meta: dict, source: str, user: str | None,
                 pinned: bool = False, note: str | None = None, policy: bool = False) -> dict:
    """Hash the files of a vault folder and record the entry."""
    _schema()
    folder = troot() / sub
    flist = []
    for p in files:
        flist.append({"name": str(p.relative_to(folder)), "size": p.stat().st_size, "sha256": _sha256(p)})
    if not flist:
        raise ValueError("no files to record")
    main = max(flist, key=lambda f: f["size"])
    now = time.time()
    e = {
        "id": eid, "ts": now, "name": meta.get("name") or main["name"], "node_backup_id": meta.get("id"),
        "dn": meta.get("dn"), "creation_time": meta.get("creationTime"), "sw_version": meta.get("sw"),
        "creation_type": meta.get("creationType"), "source": source, "folder": sub, "main": main["name"],
        "files": flist, "size": sum(f["size"] for f in flist), "sha256": main["sha256"],
        "pinned": bool(pinned), "note": note, "policy": bool(policy), "user": user,
        "verified_ts": now, "verify_ok": True,
    }
    db.execute(
        "INSERT INTO backup_vault(id,ts,name,node_backup_id,dn,creation_time,sw_version,creation_type,source,folder,"
        "main,files,size,sha256,pinned,note,policy,user,verified_ts,verify_ok) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (e["id"], e["ts"], e["name"], e["node_backup_id"], e["dn"], e["creation_time"], e["sw_version"],
         e["creation_type"], e["source"], e["folder"], e["main"], json.dumps(flist), e["size"], e["sha256"],
         1 if pinned else 0, note, 1 if policy else 0, user, now, 1))
    e["present"] = True
    _write_meta(e)
    return e


def vault_update(eid: str, **fields) -> dict:
    allowed = {"pinned", "note", "verified_ts", "verify_ok"}
    sets, vals = [], []
    for k, v in fields.items():
        if k not in allowed:
            continue
        sets.append(f"{k}=?")
        vals.append((1 if v else 0) if k in ("pinned", "verify_ok") and v is not None else v)
    if sets:
        db.execute(f"UPDATE backup_vault SET {','.join(sets)} WHERE id=?", (*vals, eid))
    e = vault_get(eid)
    _write_meta(e)
    return e


def vault_delete(eid: str, user: str | None, force: bool = False, why: str = "") -> dict:
    e = vault_get(eid)
    if e["pinned"] and not force:
        raise ValueError("this vault entry is pinned: unpin it first")
    folder = troot() / e["folder"]
    root = (troot() / VAULT).resolve()
    if folder.exists() and root in folder.resolve().parents:
        shutil.rmtree(folder, ignore_errors=True)
    db.execute("DELETE FROM backup_vault WHERE id=?", (eid,))
    _journal(f"vault: delete {e['name']} ({eid}){' - ' + why if why else ''}", user, request={"id": eid, "name": e["name"]})
    return {"ok": True, "id": eid}


def vault_verify(eid: str) -> dict:
    e = vault_get(eid)
    folder = troot() / e["folder"]
    results, ok = [], True
    for f in e["files"]:
        p = folder / f["name"]
        if not p.is_file():
            results.append({"name": f["name"], "ok": False, "error": "missing"})
            ok = False
            continue
        h = _sha256(p)
        good = h == f["sha256"] and p.stat().st_size == f["size"]
        ok = ok and good
        results.append({"name": f["name"], "ok": good, "sha256": h, "expected": f["sha256"], "size": p.stat().st_size})
    e = vault_update(eid, verified_ts=time.time(), verify_ok=ok)
    return {"ok": ok, "files": results, "entry": e}


def _vault_matches(entries: list[dict], name: str | None, ctime: str | None) -> list[dict]:
    out = []
    for e in entries:
        if not name or e.get("name") != name:
            continue
        if ctime and e.get("creation_time") and e["creation_time"] != ctime:
            continue
        out.append(e)
    return out


# ======================================================================= jobs
_jobs: dict[str, "Job"] = {}
_jobs_lock = threading.Lock()
_dev_locks: dict[str, threading.Lock] = {}


class Job:
    def __init__(self, rt, kind: str, title: str, user: str | None, steps: list[tuple[str, str]]):
        self.rt = rt
        self.id = secrets.token_hex(6)
        self.kind, self.title, self.user = kind, title, user
        self.state = "running"          # running | done | failed
        self.steps = [{"key": k, "label": lbl, "state": "pending", "info": None} for k, lbl in steps]
        self.progress: dict | None = None
        self.result: Any = None
        self.error: str | None = None
        self.exc: BaseException | None = None
        self.started = time.time()
        self.finished: float | None = None
        self._pub = 0.0

    def _step(self, key: str, label: str | None = None, after: str | None = None) -> dict:
        for s in self.steps:
            if s["key"] == key:
                return s
        s = {"key": key, "label": label or key, "state": "pending", "info": None}
        idx = next((i for i, x in enumerate(self.steps) if x["key"] == after), None) if after else None
        if idx is None:
            # before the first pending step, so new steps land where the job currently is
            idx = next((i - 1 for i, x in enumerate(self.steps) if x["state"] == "pending"), len(self.steps) - 1)
        self.steps.insert(idx + 1, s)
        return s

    def begin(self, key: str, label: str | None = None, info: str | None = None, after: str | None = None) -> None:
        s = self._step(key, label, after)
        s["state"], s["info"] = "running", info
        if label:
            s["label"] = label
        self.progress = None
        self.publish(True)

    def info(self, key: str, info: str) -> None:
        self._step(key)["info"] = info
        self.publish()

    def done(self, key: str, info: str | None = None, state: str = "done") -> None:
        s = self._step(key)
        s["state"] = state
        if info is not None:
            s["info"] = info
        self.publish(True)

    def skip(self, key: str, info: str | None = None) -> None:
        self.done(key, info, "skipped")

    def set_progress(self, p: dict | None) -> None:
        if p != self.progress:
            self.progress = p
            self.publish()

    def to_dict(self) -> dict:
        return {"id": self.id, "device": self.rt.id, "kind": self.kind, "title": self.title, "user": self.user,
                "state": self.state, "steps": self.steps, "progress": self.progress, "result": _jsonable(self.result),
                "error": self.error, "started": self.started, "finished": self.finished}

    def publish(self, force: bool = False) -> None:
        now = time.time()
        if not force and now - self._pub < 1.0:
            return
        self._pub = now
        try:
            self.rt.hub.publish({"type": "backup", "job": self.to_dict()})
        except Exception:
            pass


def _device_lock(did: str) -> threading.Lock:
    with _jobs_lock:
        lk = _dev_locks.get(did)
        if lk is None:
            lk = _dev_locks[did] = threading.Lock()
        return lk


def running_job(did: str) -> Job | None:
    with _jobs_lock:
        return next((j for j in _jobs.values() if j.rt.id == did and j.state == "running"), None)


def start_job(rt, kind: str, title: str, user: str | None, steps: list[tuple[str, str]], fn: Callable[[Job], Any],
              on_end: Callable[[Job], None] | None = None, wait: bool = False) -> Job:
    lk = _device_lock(rt.id)
    if not lk.acquire(blocking=False):
        j = running_job(rt.id)
        raise Busy("another backup operation is running on this device" + (f": {j.title}" if j else ""))
    job = Job(rt, kind, title, user, steps)
    with _jobs_lock:
        _jobs[job.id] = job
        old = sorted(_jobs.values(), key=lambda j: j.started)
        for j in old[:-60]:
            if j.state != "running":
                _jobs.pop(j.id, None)

    def target():
        try:
            rt.bind()
            job.result = fn(job)
            job.state = "done"
        except Exception as e:
            job.state, job.error, job.exc = "failed", str(e) or e.__class__.__name__, e
            for s in job.steps:
                if s["state"] == "running":
                    s["state"] = "failed"
                    s["info"] = s["info"] or job.error
            log.warning("backup job %s (%s) failed: %s", job.id, kind, e)
        finally:
            job.finished = time.time()
            lk.release()
            try:
                if on_end:
                    on_end(job)
            except Exception:
                log.exception("job end hook failed")
            _remember(job)
            job.publish(True)

    if wait:
        target()
    else:
        threading.Thread(target=target, daemon=True, name=f"backup-{kind}-{job.id}").start()
    return job


def _remember(job: Job) -> None:
    try:
        hist = db.kv_get("backups.jobs", []) or []
        d = job.to_dict()
        d.pop("progress", None)
        hist = [d] + [h for h in hist if h.get("id") != job.id]
        db.kv_set("backups.jobs", hist[:40])
    except Exception as e:
        log.debug("cannot store job history: %s", e)


# ======================================================================= node state
P_BM = "SystemFunctions,BrM,BrmBackupManager"
SPECS = {
    "brm": "SystemFunctions,BrM",
    "managers": P_BM,
    "backups": P_BM + ",BrmBackup",
    "housekeeping": P_BM + ",BrmBackupHousekeeping",
    "labels": P_BM + ",BrmBackupLabelStore",
    "scheduler": P_BM + ",BrmBackupScheduler",
    "single": P_BM + ",BrmBackupScheduler,BrmSingleEvent",
    "periodic": P_BM + ",BrmBackupScheduler,BrmPeriodicEvent",
    "calendar": P_BM + ",BrmBackupScheduler,BrmCalendarBasedPeriodicEvent",
    "failsafe": P_BM + ",BrmFailsafeBackup",
    "rollback": "SystemFunctions,BrM,BrmRollbackAtRestore",
}
EVENT_CLASSES = {"single": "BrmSingleEvent", "periodic": "BrmPeriodicEvent", "calendar": "BrmCalendarBasedPeriodicEvent"}


def _class_path(dn: str) -> str:
    return ",".join(p.split("=", 1)[0] for p in re.split(r",(?=[A-Za-z][A-Za-z0-9_]*=)", dn))


def _from_index(node) -> dict[str, list[dict]]:
    want = {("ManagedElement," + p): k for k, p in SPECS.items()}
    out: dict[str, list[dict]] = {k: [] for k in SPECS}
    for dn, v in list(node.index.mos.items()):
        if not dn.startswith(BRM.rsplit(",", 1)[0] + ",BrM="):
            continue
        k = want.get(_class_path(dn))
        if k:
            out[k].append({"dn": dn, "attributes": dict(v.get("a") or {})})
    return out


def _norm_backup(r: dict) -> dict:
    a, dn = r["attributes"], r["dn"]
    return {
        "id": dn.rsplit("=", 1)[-1], "dn": dn, "name": a.get("backupName"), "creationTime": a.get("creationTime"),
        "ts": _iso_ts(a.get("creationTime")), "status": a.get("status"), "creationType": a.get("creationType"),
        "sw": _sw(a.get("swVersion")), "swVersion": a.get("swVersion"), "userLabel": a.get("userLabel"),
        "progress": a.get("progressReport"), "secured": bool(a.get("cryptoKeyId") or a.get("cryptoPasswordId")),
    }


def brm_state(node, live: bool = True) -> dict:
    """The whole BrM branch (one NETCONF get), normalised. Falls back to the MO index."""
    stale: str | None = None
    res: dict[str, list[dict]] | None = None
    if live:
        try:
            got = node.multi_get([(p, None) for p in SPECS.values()])
            res = {k: got.get(p, []) for k, p in SPECS.items()}
        except Exception as e:
            stale = str(e)
            log.info("BrM live read failed, using the index: %s", e)
    if res is None:
        res = _from_index(node)
        stale = stale or "from index"
    managers = res["managers"]
    mgr = next((m for m in managers if str(m["attributes"].get("backupType", "")).lower().startswith("system")), None) \
        or (managers[0] if managers else {"dn": BM, "attributes": {}})
    mdn = mgr["dn"]

    def under(rows, parent=mdn):
        return [r for r in rows if r["dn"].startswith(parent + ",")]

    def first(rows, default_dn):
        r = rows[0] if rows else {"dn": default_dn, "attributes": {}}
        return {"dn": r["dn"], **r["attributes"]}

    sched_rows = under(res["scheduler"])
    sched = first(sched_rows, f"{mdn},BrmBackupScheduler=1")
    events = []
    for k, cls in EVENT_CLASSES.items():
        for r in under(res[k], sched["dn"]):
            events.append({"dn": r["dn"], "class": cls, "id": r["dn"].rsplit("=", 1)[-1], "attributes": r["attributes"]})
    backups = sorted((_norm_backup(r) for r in under(res["backups"])), key=lambda b: (b["ts"] or 0, b["id"]))
    return {
        "ts": time.time(), "stale": stale,
        "brm": (res["brm"][0]["attributes"] if res["brm"] else {}),
        "manager": {"dn": mdn, **mgr["attributes"]},
        "backups": backups,
        "housekeeping": first(under(res["housekeeping"]), f"{mdn},BrmBackupHousekeeping=1"),
        "labels": first(under(res["labels"]), f"{mdn},BrmBackupLabelStore=1"),
        "scheduler": sched,
        "events": events,
        "failsafe": first(under(res["failsafe"]), f"{mdn},BrmFailsafeBackup=1"),
        "rollback": first(res["rollback"], f"{BRM},BrmRollbackAtRestore=1"),
    }


def node_busy(st: dict, now: float | None = None) -> str | None:
    """Description of a backup action running on the node, if any (reports older than 6 h are ignored)."""
    now = now or time.time()
    cands = [("backup manager", st["manager"].get("progressReport")),
             ("backup scheduler", st["scheduler"].get("progressReport")),
             ("failsafe backup", st["failsafe"].get("progressReport"))]
    cands += [(f"backup {b['name']}", b.get("progress")) for b in st["backups"]]
    for label, p in cands:
        if not isinstance(p, dict):
            continue
        state = str(p.get("state") or "").upper()
        if not state or state in DONE_STATES:
            continue
        upd = _iso_ts(p.get("timeOfLastStatusUpdate")) or _iso_ts(p.get("timeActionStarted"))
        if upd and now - upd > 6 * 3600:
            continue
        return f"{label}: {p.get('actionName')} {state} ({p.get('progressPercentage') or 0}%)"
    if str(st["failsafe"].get("usageState") or "").upper() == "BUSY":
        return "the failsafe backup function is active"
    return None


def room(st: dict) -> dict:
    """Manual-backup housekeeping on the node."""
    hk = st["housekeeping"]
    manual = [b for b in st["backups"] if b.get("creationType") == "MANUAL"]
    try:
        mx = int(hk.get("maxStoredManualBackups"))
    except (TypeError, ValueError):
        mx = 0
    oldest = min(manual, key=lambda b: (b["ts"] or 0, b["id"])) if manual else None
    full = bool(mx) and len(manual) >= mx
    return {"manual": len(manual), "max": mx or None, "autoDelete": hk.get("autoDelete"), "full": full,
            "oldest": oldest["name"] if oldest else None}


def _room_problem(st: dict) -> tuple[str | None, str | None]:
    """(blocking reason, autodelete warning) for creating one more manual backup."""
    r = room(st)
    if not r["full"]:
        return None, None
    if str(r["autoDelete"]).upper() == "ENABLED":
        return None, (f"The node stores {r['manual']}/{r['max']} manual backups: creating one more makes the node "
                      f"delete its oldest manual backup, '{r['oldest']}' (housekeeping autoDelete=ENABLED).")
    return (f"The node stores {r['manual']}/{r['max']} manual backups and autoDelete is DISABLED: "
            f"delete a backup first."), None


def find_backup(st: dict, bid: str) -> dict:
    b = next((x for x in st["backups"] if x["id"] == str(bid)), None)
    if not b:
        raise HTTPException(404, f"no BrmBackup={bid} on the node")
    return b


# ======================================================================= node actions
def action_xml(node, dn: str, action: str, params: dict | None) -> str:
    """The NETCONF action XML (passwords masked), without sending it."""
    node.require()
    dn = normalize_dn(dn)
    q = node.codec.class_of(dn)
    c = node.mom.cls(q)
    if not c or not any(a["name"] == action for a in c["actions"]):
        raise NetconfError(f"{c['name'] if c else dn} has no action '{action}'")
    xml = pretty(node.codec.action(dn, action, params))
    return re.sub(r"(<[^>]*[Pp]ass[^>]*>)[^<]*(</)", r"\1********\2", xml)


def dry_result(node, actions: list[tuple[str, str, dict | None]], steps: list[str], warnings: list[str] | None = None,
               **extra) -> dict:
    return {"dry": True, "lock": _dry_lock(), "steps": steps, "warnings": [w for w in (warnings or []) if w],
            "actions": [{"dn": dn, "action": a, "params": _mask(p), "xml": action_xml(node, dn, a, p)}
                        for dn, a, p in actions], **extra}


def invoke(rt, dn: str, action: str, params: dict | None, user: str | None) -> int | None:
    """Run a node action (journaled by Node.action). Returns the actionId."""
    if _dry_lock() and action != "export":
        raise RuntimeError(f"dry-run lock is active ({DRY_FLAG.name}): {action} was not executed")
    try:
        r = rt.node.action(dn, action, params, user)
    except NetconfError as e:
        if re.search(r"busy|in progress|ongoing|another action|already running", str(e), re.I):
            raise NodeBusy(f"node busy: {e}") from e
        raise
    res = r.get("result")
    rv = res.get("returnValue") if isinstance(res, dict) else None
    try:
        return int(rv)
    except (TypeError, ValueError):
        return None


def _reports(p: dict | None) -> list[dict]:
    out: list[dict] = []
    for v in (p or {}).values():
        if isinstance(v, list):
            out.extend(x for x in v if isinstance(x, dict))
        elif isinstance(v, dict):
            out.append(v)
    return out


def _rkey(r: dict) -> tuple:
    return (str(r.get("actionId")), str(r.get("timeActionStarted")), str(r.get("actionName")))


def baseline(node, dns: list[str]) -> dict[str, set | None]:
    """Progress reports present before an action is invoked, to recognise the new one.

    The returned actionId is not reliable (BrmBackup.export returns 0 while its report says 1),
    and comparing timestamps depends on the node clock, so the new report is the one that
    was not there before."""
    out: dict[str, set | None] = {}
    for dn in dns:
        try:
            out[dn] = {_rkey(r) for r in _reports(node.progress(dn).get("progress"))}
        except Exception:
            out[dn] = None
    return out


def run_action(rt, job: Job | None, dn: str, action: str, params: dict | None, user: str | None,
               wait_dns: list[str], timeout: float, step: str | None = None, poll: float = 2.0,
               tolerate: bool = False) -> dict:
    """Invoke an async action and wait for its final progress report."""
    base = baseline(rt.node, wait_dns)
    t0 = time.time()
    aid = invoke(rt, dn, action, params, user)
    return wait_action(rt, job, wait_dns, aid, action, timeout, t0, base=base, poll=poll, tolerate=tolerate, step=step)


def wait_action(rt, job: Job | None, dns: list[str], aid: int | None, action: str, timeout: float, t0: float,
                base: dict | None = None, poll: float = 2.0, tolerate: bool = False, step: str | None = None) -> dict:
    """Poll progressReport of the given MOs until the action finishes; returns the final report."""
    node = rt.node
    names = {action.lower(), ACTION_NAMES.get(action, "").lower()} - {""}
    deadline = time.time() + timeout
    errors = 0
    last = None
    while time.time() < deadline:
        try:
            for dn in dns:
                before = (base or {}).get(dn)
                for r in _reports(node.progress(dn).get("progress")):
                    by_id = bool(aid) and str(r.get("actionId")) == str(aid)
                    by_name = str(r.get("actionName") or "").lower() in names
                    if before is not None:
                        hit = (by_id or by_name) and _rkey(r) not in before
                    else:  # no baseline: fall back to the start time
                        started = _iso_ts(r.get("timeActionStarted"))
                        hit = by_id or (by_name and started is not None and started >= t0 - 15)
                    if hit:
                        last = {**r, "dn": dn}
                        if job:
                            job.set_progress(last)
                        if str(r.get("state") or "").upper() in DONE_STATES:
                            return last
                        break
            errors = 0
        except Exception as e:
            errors += 1
            if job and step:
                job.info(step, f"waiting for the node ({str(e)[:120]})")
            if not tolerate and errors >= 8:
                raise
        time.sleep(poll)
    raise TimeoutError(f"timed out waiting for {action} on {dns[0]}" + (f" (last: {last.get('progressInfo')})" if last else ""))


def wait_files(folder: Path, timeout: float, quiet: float = 3.0) -> list[Path]:
    """Wait until files exist in folder and stop changing."""
    t0 = time.time()
    prev = None
    files: list[Path] = []
    while time.time() - t0 < timeout:
        try:
            files = sorted(p for p in folder.rglob("*") if p.is_file() and p.name != META)
            sig = [(str(p), p.stat().st_size, p.stat().st_mtime) for p in files]
        except FileNotFoundError:
            sig = None
        if files and sig and sig == prev and time.time() - max(s[2] for s in sig) >= quiet:
            return files
        prev = sig
        time.sleep(1.0)
    return files


def _registry() -> list[dict]:
    return db.kv_get("backups.created", []) or []


def _registry_add(name: str, by: str, bk: dict | None) -> None:
    reg = [r for r in _registry() if r.get("name") != name]
    reg.append({"name": name, "by": by, "ts": time.time(), "id": (bk or {}).get("id"),
                "creationTime": (bk or {}).get("creationTime")})
    db.kv_set("backups.created", reg[-500:])


def _registry_remove(name: str) -> None:
    reg = _registry()
    new = [r for r in reg if r.get("name") != name]
    if len(new) != len(reg):
        db.kv_set("backups.created", new)


def created_by(b: dict, reg: list[dict]) -> str | None:
    for r in reg:
        if r.get("name") == b.get("name") and (not r.get("creationTime") or not b.get("creationTime")
                                              or r["creationTime"] == b["creationTime"]):
            return r.get("by")
    return None


def is_policy_backup(b: dict, reg: list[dict]) -> bool:
    return b.get("creationType") == "MANUAL" and created_by(b, reg) == "policy"


def create_on_node(rt, job: Job, name: str, user: str | None, step: str = "create", label: str | None = None) -> dict:
    st = brm_state(rt.node)
    job.begin(step, label or f"Create backup '{name}' on the node")
    mdn = st["manager"]["dn"]
    prog = run_action(rt, job, mdn, "createBackup", {"name": name}, user, [mdn], 1800, step)
    if not _ok(prog):
        raise RuntimeError(f"createBackup failed: {prog.get('resultInfo') or prog.get('result')}")
    st = brm_state(rt.node)
    bk = next((b for b in st["backups"] if b["name"] == name), None)
    if bk is None:
        m = re.search(r"BrmBackup=([^,\s]+)", str(prog.get("resultInfo") or ""))
        bk = next((b for b in st["backups"] if m and b["id"] == m.group(1)), None)
    if bk is None:
        raise RuntimeError("the backup was created but cannot be found on the node")
    job.done(step, f"BrmBackup={bk['id']} created")
    try:   # the manager's own full read at backup time (changes.py), in the background: never delays or fails this
        from . import changes
        changes.snapshot_for_backup(rt, bk.get("name") or name)
    except Exception as e:
        log.warning("snapshot for node backup %s not started: %s", name, e)
    return bk


def delete_on_node(rt, job: Job, name: str, user: str | None, step: str, label: str | None = None) -> None:
    st = brm_state(rt.node)
    job.begin(step, label or f"Delete backup '{name}' from the node")
    mdn = st["manager"]["dn"]
    prog = run_action(rt, job, mdn, "deleteBackup", {"name": name}, user, [mdn], 900, step)
    if not _ok(prog):
        raise RuntimeError(f"deleteBackup '{name}' failed: {prog.get('resultInfo') or prog.get('result')}")
    _registry_remove(name)
    job.done(step, "deleted")


def export_to_vault(rt, job: Job, bk: dict, source: str, user: str | None, *, pinned: bool = False,
                    note: str | None = None, policy: bool = False, prefix: str = "") -> dict:
    """BrmBackup.export into a new vault folder, wait for the files, hash and record them."""
    node = rt.node
    eid = _new_eid()
    sub = f"{VAULT}/{eid}"
    folder = troot() / sub
    folder.mkdir(parents=True, exist_ok=True)
    uri, pw = sftp_uri(rt.settings, sub)
    k_exp, k_files, k_rec = f"{prefix}export", f"{prefix}files", f"{prefix}record"
    recorded = False
    try:
        job.begin(k_exp, f"Node exports '{bk['name']}' over SFTP")
        mdn = bk["dn"].rsplit(",", 1)[0]
        prog = run_action(rt, job, bk["dn"], "export", {"uri": uri, "password": pw}, user, [bk["dn"], mdn], 1800, k_exp)
        ok = _ok(prog)
        job.done(k_exp, f"{prog.get('result')}" + (f": {prog.get('resultInfo')}" if prog.get("resultInfo") else ""),
                 "done" if ok else "failed")
        job.begin(k_files, "Files arrive in the vault")
        files = wait_files(folder, 120 if ok else 10)
        if not ok and not files:
            raise RuntimeError(f"export failed: {prog.get('resultInfo') or prog.get('result')}")
        if not files:
            hp = f"{callback_host(rt.settings)}:{rt.settings.sftp_server_port}"
            raise RuntimeError(f"the export finished but no file arrived (can the node reach this manager's SFTP server at {hp}?)")
        job.done(k_files, ", ".join(f"{p.name} ({p.stat().st_size} B)" for p in files))
        job.begin(k_rec, "Hash (sha256) and record in the vault")
        e = record_entry(eid, sub, files, bk, source, user, pinned=pinned, note=note, policy=policy)
        recorded = True
        job.done(k_rec, f"sha256 {e['sha256'][:16]}…")
        _journal(f"vault: exported {bk['name']} -> {eid} ({e['size']} B, sha256 {e['sha256'][:12]})", user,
                 request={"backup": bk["name"], "dn": bk["dn"], "source": source}, result={"id": eid, "sha256": e["sha256"]})
        return e
    finally:
        if not recorded:
            # never throw away what the node delivered: "Rescan" adopts such a folder later
            try:
                got = any(p.is_file() for p in folder.rglob("*"))
            except Exception:
                got = False
            if not got:
                shutil.rmtree(folder, ignore_errors=True)
            else:
                log.warning("vault folder %s kept unrecorded after a failure", folder)


# ======================================================================= policy
POLICY_DEFAULT = {"enabled": False, "interval": "daily", "every_hours": 6, "time": "02:30", "weekday": 6,
                  "prefix": "bbumgr-auto", "keep_vault": 14, "keep_node": 2, "export": True}
INTERVALS = ("hourly", "every", "daily", "weekly")


def get_policy() -> dict:
    p = dict(POLICY_DEFAULT)
    p.update(db.kv_get("backups.policy") or {})
    return p


def validate_policy(raw: dict) -> dict:
    p = dict(POLICY_DEFAULT)
    p.update({k: v for k, v in raw.items() if k in POLICY_DEFAULT})
    p["enabled"] = bool(p["enabled"])
    p["export"] = bool(p["export"])
    if p["interval"] not in INTERVALS:
        raise ValueError(f"interval must be one of {', '.join(INTERVALS)}")
    if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", str(p["time"])):
        raise ValueError("time must be HH:MM (24 h)")
    for k, lo, hi in (("every_hours", 1, 168), ("weekday", 0, 6), ("keep_vault", 1, 365), ("keep_node", 0, 10)):
        try:
            p[k] = int(p[k])
        except (TypeError, ValueError):
            raise ValueError(f"{k} must be a number")
        if not lo <= p[k] <= hi:
            raise ValueError(f"{k} must be between {lo} and {hi}")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,39}", str(p["prefix"])):
        raise ValueError("prefix: 1-40 letters, digits, '_', '.', '-'")
    if p["keep_node"] == 0 and not p["export"]:
        raise ValueError("keeping 0 backups on the node requires exporting each one to the vault")
    return p


def next_run(p: dict, now: float) -> float:
    """Next run time (epoch) strictly after `now`, in the server's local time."""
    hh, mm = (int(x) for x in str(p.get("time") or "02:30").split(":"))
    lt = datetime.fromtimestamp(now)
    mode = p.get("interval")
    if mode == "hourly":
        cand = lt.replace(minute=mm, second=0, microsecond=0)
        if cand <= lt:
            cand += timedelta(hours=1)
    elif mode == "every":
        n = max(1, int(p.get("every_hours") or 6))
        anchor = lt.replace(hour=hh, minute=mm, second=0, microsecond=0)
        k = math.floor((lt - anchor).total_seconds() / (n * 3600)) + 1
        cand = anchor + timedelta(hours=k * n)
    elif mode == "weekly":
        wd = int(p.get("weekday") or 0)
        cand = lt.replace(hour=hh, minute=mm, second=0, microsecond=0) + timedelta(days=(wd - lt.weekday()) % 7)
        if cand <= lt:
            cand += timedelta(days=7)
    else:  # daily
        cand = lt.replace(hour=hh, minute=mm, second=0, microsecond=0)
        if cand <= lt:
            cand += timedelta(days=1)
    return cand.timestamp()


def describe_policy(p: dict) -> str:
    days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    t = p.get("time")
    when = {"hourly": f"every hour at :{str(t)[3:]}", "every": f"every {p.get('every_hours')} h from {t}",
            "daily": f"daily at {t}", "weekly": f"every {days[int(p.get('weekday') or 0)]} at {t}"}.get(p.get("interval"), "?")
    keep = f"keep {p['keep_node']} on the node"
    if p.get("export"):
        keep += f", {p['keep_vault']} in the vault"
    return f"{when}; {keep}"


def policy_state() -> dict:
    return db.kv_get("backups.policy_state", {}) or {}


def _save_state(st: dict) -> None:
    db.kv_set("backups.policy_state", st)


def plan_policy(pol: dict, st: dict, reg: list[dict], vault: list[dict], now: float) -> dict:
    """What a policy run would do now (pure: no node access)."""
    name = f"{pol['prefix']}-{time.strftime('%Y%m%dT%H%M%S', time.localtime(now))}"
    r = room(st)
    own = sorted((b for b in st["backups"] if is_policy_backup(b, reg)), key=lambda b: (b["ts"] or 0, b["id"]))
    pre: list[str] = []
    count = r["manual"]
    queue = list(own)
    if r["max"]:
        # make room so the node never auto-deletes someone else's backup
        while count >= r["max"] and queue:
            pre.append(queue.pop(0)["name"])
            count -= 1
    blocked = None
    if r["max"] and count >= r["max"]:
        blocked = (f"the node already stores {r['manual']}/{r['max']} manual backups and none of them was created "
                   "by this policy: it will not create one (that would make the node delete a user backup)")
    if any(b["name"] == name for b in st["backups"]):
        blocked = f"a backup named {name} already exists"
    remaining = [b["name"] for b in queue] + [name]
    post: list[str] = []
    while len(remaining) > int(pol["keep_node"]):
        post.append(remaining.pop(0))
    prune: list[dict] = []
    if pol.get("export"):
        mine = [e for e in vault if e.get("policy") and not e.get("pinned")]
        mine.sort(key=lambda e: e["ts"], reverse=True)
        keep = max(0, int(pol["keep_vault"]) - 1)  # the new copy is one of the kept ones
        prune = [{"id": e["id"], "name": e["name"]} for e in mine[keep:]]
    return {"name": name, "blocked": blocked, "busy": node_busy(st, now), "room": r,
            "own_on_node": [b["name"] for b in own], "pre_delete": pre, "post_delete": post,
            "vault_prune": prune, "export": bool(pol.get("export"))}


def run_policy(rt, job: Job, pol: dict, user: str = POLICY_USER) -> dict:
    node = rt.node
    job.begin("check", "Check the node (busy, housekeeping)")
    st = brm_state(node)
    if st["stale"]:
        raise RuntimeError(f"cannot read the node: {st['stale']}")
    busy = node_busy(st)
    if busy:
        raise NodeBusy(busy)
    plan = plan_policy(pol, st, _registry(), vault_list(), time.time())
    if plan["blocked"]:
        raise RuntimeError(plan["blocked"])
    job.done("check", f"{plan['room']['manual']}/{plan['room']['max'] or '∞'} manual backups on the node")
    for i, n in enumerate(plan["pre_delete"]):
        delete_on_node(rt, job, n, user, step=f"room{i}", label=f"Make room: delete older policy backup '{n}'")
    bk = create_on_node(rt, job, plan["name"], user, step="create")
    _registry_add(plan["name"], "policy", bk)
    entry = None
    if pol.get("export"):
        entry = export_to_vault(rt, job, bk, "schedule", user, policy=True)
    else:
        for k in ("export", "files", "record"):
            job.skip(k, "export disabled in the policy")
    deleted, pruned = [], []
    job.begin("prune", "Housekeeping (policy backups only)")
    for n in plan["post_delete"]:
        if n == plan["name"] and entry is None:
            continue  # never drop the only copy
        # inline (not delete_on_node) so the progress stays under the 'prune' step
        job.info("prune", f"deleting older policy backup '{n}' from the node")
        mdn = brm_state(node)["manager"]["dn"]
        prog = run_action(rt, job, mdn, "deleteBackup", {"name": n}, user, [mdn], 900, "prune")
        if not _ok(prog):
            raise RuntimeError(f"deleteBackup '{n}' failed: {prog.get('resultInfo') or prog.get('result')}")
        _registry_remove(n)
        deleted.append(n)
    if entry is not None:
        for e in plan["vault_prune"]:
            try:
                vault_delete(e["id"], user, why="backup policy retention")
                pruned.append(e["name"])
            except Exception as ex:
                log.warning("vault prune %s failed: %s", e["id"], ex)
    job.done("prune", f"node: {len(deleted)} deleted; vault: {len(pruned)} pruned")
    return {"backup": plan["name"], "vault": entry["id"] if entry else None, "deleted_node": deleted,
            "pruned_vault": pruned}


POLICY_STEPS = [("check", "Check the node (busy, housekeeping)"), ("create", "Create the backup on the node"),
                ("export", "Node exports it over SFTP"), ("files", "Files arrive in the vault"),
                ("record", "Hash (sha256) and record"), ("prune", "Housekeeping (policy backups only)")]
RETRY_S = 300
MAX_ATTEMPTS = 12


def _policy_finished(rt, pol: dict, job: Job) -> None:
    st = policy_state()
    now = time.time()
    st["last_run"] = job.started
    st["last_job"] = job.id
    if job.state == "done":
        st.update(last_result="ok", last_message=f"created {job.result.get('backup')}"
                  + (", exported to the vault" if job.result.get("vault") else ""), attempts=0, retry_at=None)
        st["last_backup"] = job.result.get("backup")
        st["last_success"] = now
    elif isinstance(job.exc, (NodeBusy, Busy)):
        att = int(st.get("attempts") or 0) + 1
        if att < MAX_ATTEMPTS:
            st.update(last_result="busy", last_message=f"{job.error}; retry {att}/{MAX_ATTEMPTS - 1} in {RETRY_S // 60} min",
                      attempts=att, retry_at=now + RETRY_S)
        else:
            st.update(last_result="skipped", last_message=f"node busy for an hour, run skipped: {job.error}",
                      attempts=0, retry_at=None)
    else:
        st.update(last_result="failed", last_message=job.error, attempts=0, retry_at=None)
    if not st.get("retry_at"):
        st["next_run"] = next_run(pol, now) if pol.get("enabled") else None
    hist = st.get("history") or []
    hist.insert(0, {"ts": job.started, "result": st["last_result"], "message": st["last_message"], "job": job.id})
    st["history"] = hist[:20]
    _save_state(st)
    _journal(f"backup policy run: {st['last_result']} - {st['last_message']}", POLICY_USER,
             request={"policy": pol}, result=_jsonable(job.result), ok=job.state == "done",
             error=None if job.state == "done" else job.error)
    try:
        rt.hub.publish({"type": "backup", "policy": st})
    except Exception:
        pass


def launch_policy(rt, pol: dict, reason: str, user: str = POLICY_USER, wait: bool = False) -> Job | None:
    try:
        return start_job(rt, "policy", f"Backup policy ({reason})", user, POLICY_STEPS,
                         lambda job: run_policy(rt, job, pol, POLICY_USER if user == POLICY_USER else user),
                         on_end=lambda job: _policy_finished(rt, pol, job), wait=wait)
    except Busy as e:
        # another operation holds the device: treat like a busy node
        fake = Job(rt, "policy", "Backup policy", user, [])
        fake.state, fake.error, fake.exc, fake.finished = "failed", str(e), e, time.time()
        _policy_finished(rt, pol, fake)
        return None


def policy_tick(rt, now: float | None = None) -> str | None:
    """One scheduler step for a device: returns what happened (for tests/logs)."""
    rt.bind()
    try:
        ingest_auto(rt)
    except Exception as e:
        log.debug("auto-export ingest failed: %s", e)
    pol = get_policy()
    st = policy_state()
    now = now or time.time()
    if not pol.get("enabled"):
        if st.get("next_run") or st.get("retry_at"):
            st["next_run"], st["retry_at"] = None, None
            _save_state(st)
        return "disabled"
    if not st.get("next_run") and not st.get("retry_at"):
        st["next_run"] = next_run(pol, now)
        _save_state(st)
        return "scheduled"
    due = st.get("retry_at") or st.get("next_run")
    if now < due:
        return "waiting"
    if _light() or _dry_lock():
        return "due (not executed: light mode / dry-run lock)"
    if not getattr(rt, "started", True) or not rt.node.ready.is_set():
        return "due (node not ready)"
    if running_job(rt.id):
        return "due (another job running)"
    launch_policy(rt, pol, "scheduled")
    return "launched"


_started = threading.Event()
_stop = threading.Event()


def _loop(mgr) -> None:
    while not _stop.wait(30):
        for rt in list(getattr(mgr, "runtimes", {}).values()):
            try:
                policy_tick(rt)
            except Exception as e:
                log.warning("backup scheduler (%s): %s", getattr(rt, "id", "?"), e)


def start(mgr) -> None:
    """Called once at startup with the DeviceManager: starts the policy scheduler."""
    if _started.is_set():
        return
    _started.set()
    threading.Thread(target=_loop, args=(mgr,), daemon=True, name="backup-scheduler").start()


# ======================================================================= auto-export ingest
def ingest_auto(rt, min_age: float = 90) -> list[dict]:
    """Adopt files the node pushed to backups/auto/ (BrmBackupScheduler/Manager autoExport) into the vault."""
    d = troot() / AUTO
    if not d.exists():
        d.mkdir(parents=True, exist_ok=True)
        return []
    out = []
    for p in sorted(d.rglob("*")):
        if not p.is_file() or time.time() - p.stat().st_mtime < min_age:
            continue
        out.append(adopt_file(p, "node-auto", None))
    return out


def adopt_file(p: Path, source: str, user: str | None, note: str | None = None) -> dict:
    eid = _new_eid()
    sub = f"{VAULT}/{eid}"
    dest = troot() / sub
    dest.mkdir(parents=True, exist_ok=True)
    target = dest / p.name
    shutil.move(str(p), target)
    meta = _inspect(target)
    e = record_entry(eid, sub, [target], meta, source, user, note=note)
    _journal(f"vault: adopted {p.name} ({source}) -> {eid}", user, request={"file": p.name, "source": source})
    return e


# ======================================================================= status
def status_of(rt) -> dict:
    node = rt.node
    now = time.time()
    try:
        st = brm_state(node)
    except Exception as e:
        st = None
        err = str(e)
    vault = vault_list()
    pol = get_policy()
    pst = policy_state()
    reg = _registry()
    warnings: list[dict] = []

    def warn(level, code, text, tab=None, fix=None):
        warnings.append({"level": level, "code": code, "text": text, "tab": tab, "fix": fix})

    out: dict = {"server_time": now, "tz": time.strftime("%Z"), "tz_offset_min": time.localtime().tm_gmtoff // 60, "dry_lock": _dry_lock(), "light": _light()}
    if _dry_lock():
        warn("info", "dry-lock", f"Dry-run lock is active ({DRY_FLAG}): node write actions of this module are not executed.")
    if getattr(rt, "sftpd", None) is not None and getattr(rt.sftpd, "error", None):
        warn("critical", "sftp", f"The embedded SFTP server is not running ({rt.sftpd.error}): exports and imports cannot work.",
             "overview")
    if st is None:
        out["node"] = {"error": err}
        warn("critical", "node", f"Cannot read the node backup state: {err}")
    else:
        backups = st["backups"]
        latest = backups[-1] if backups else None
        r = room(st)
        sched = st["scheduler"]
        auto_uri, _ = sftp_uri(rt.settings, AUTO)
        points_here = bool(sched.get("autoExportUri")) and _norm_uri(sched.get("autoExportUri")) == _norm_uri(auto_uri)
        out["node"] = {
            "stale": st["stale"], "count": len(backups), "latest": latest, "room": r,
            "labels": {k: st["labels"].get(k) for k in ("lastCreatedBackup", "lastRestoredBackup", "lastExportedBackup",
                                                         "lastImportedBackup", "restoreEscalationList")},
            "busy": node_busy(st, now), "manager_progress": st["manager"].get("progressReport"),
            "manual_name": st["manager"].get("manualBackupName"),
        }
        out["scheduler"] = {
            "dn": sched["dn"], "adminState": sched.get("adminState"), "events": len(st["events"]),
            "nextScheduledTime": sched.get("nextScheduledTime"), "mostRecent": sched.get("mostRecentlyCreatedAutoBackup"),
            "autoExport": sched.get("autoExport"), "autoExportUri": _mask_uri(sched.get("autoExportUri") or ""),
            "points_here": points_here, "maxStoredScheduledBackups": sched.get("maxStoredScheduledBackups"),
            "manager_autoExport": st["manager"].get("autoExport"),
        }
        fs, rb = st["failsafe"], st["rollback"]
        out["failsafe"] = {k: fs.get(k) for k in ("dn", "usageState", "backupName", "timeRemaining", "timeoutLength", "progressReport")}
        out["rollback"] = {k: rb.get(k) for k in ("dn", "timeAllowedBeforeRollback", "timeRemainingBeforeRollback")}
        if st["stale"]:
            warn("warning", "stale", f"Node not reachable live; showing cached data ({st['stale']}).")
        if str(fs.get("usageState") or "").upper() == "BUSY":
            warn("critical", "failsafe", f"Failsafe is active: unless it is deactivated, the node restores '{fs.get('backupName')}'"
                 f" in {fs.get('timeRemaining')} s (restart).", "safety", "Deactivate failsafe")
        if rb.get("timeRemainingBeforeRollback"):
            warn("critical", "rollback", f"The last restore is not confirmed: the node rolls back in "
                 f"{rb.get('timeRemainingBeforeRollback')} s unless you confirm it.", "safety", "Confirm restore")
        if not latest:
            warn("warning", "no-backup", "There is no backup on the node.", "node", "Create backup")
        elif latest["ts"] and now - latest["ts"] > 7 * DAY:
            warn("warning", "old-backup", f"The newest node backup is {int((now - latest['ts']) // DAY)} days old.",
                 "node", "Create backup")
        bad = [b for b in backups if b.get("status") and b["status"] != "BRM_BACKUP_COMPLETE"]
        for b in bad:
            warn("warning", "bad-backup", f"Node backup '{b['name']}' has status {b['status']}.", "node")
        if r["full"]:
            if str(r["autoDelete"]).upper() == "ENABLED":
                warn("warning", "room", f"The node is at its manual backup limit ({r['manual']}/{r['max']}): the next "
                     f"backup makes it delete '{r['oldest']}'.", "node")
            else:
                warn("critical", "room", f"The node is at its manual backup limit ({r['manual']}/{r['max']}) with autoDelete "
                     "DISABLED: creating a backup will fail.", "node")
        elif r["max"] and r["manual"] >= r["max"] - 1:
            warn("info", "room", f"Node manual backup storage almost full ({r['manual']}/{r['max']}).", "node")
        if latest and not _vault_matches(vault, latest["name"], latest["creationTime"]):
            warn("info", "latest-not-in-vault", f"The newest node backup '{latest['name']}' has no copy in the vault.",
                 "node", "Export to vault")
        if not st["events"] and not pol.get("enabled"):
            warn("info", "no-schedule", "No automatic backups: the manager policy is disabled and the node scheduler has no events.",
                 "schedules", "Set up a schedule")
        if st["events"] and not points_here:
            warn("info", "auto-export", "Node scheduled backups are not auto-exported to this manager's vault.",
                 "schedules", "Configure auto-export")
        if str(sched.get("adminState") or "").upper() == "LOCKED" and st["events"]:
            warn("info", "sched-locked", "The node backup scheduler is LOCKED: its events do not run.", "schedules")
        out["node_backups_by"] = {b["name"]: created_by(b, reg) for b in backups if created_by(b, reg)}
    newest_vault = vault[0] if vault else None
    out["vault"] = {"count": len(vault), "size": sum(e.get("size") or 0 for e in vault), "latest": newest_vault,
                    "pinned": sum(1 for e in vault if e["pinned"]),
                    "failed": [e["id"] for e in vault if e.get("verify_ok") is False or not e.get("present")]}
    if not vault:
        warn("warning", "vault-empty", "The vault is empty: there is no copy of any backup off the node.", "node",
             "Export a backup")
    elif now - newest_vault["ts"] > 7 * DAY:
        warn("warning", "vault-old", f"The newest vault copy is {int((now - newest_vault['ts']) // DAY)} days old.", "node",
             "Export a backup")
    for eid in out["vault"]["failed"]:
        e = next(x for x in vault if x["id"] == eid)
        warn("critical", "vault-bad", f"Vault entry '{e['name']}' ({eid}) is " + ("missing its file." if not e["present"]
             else "corrupted (sha256 mismatch)."), "vault")
    out["policy"] = {**pol, "summary": describe_policy(pol), "next_run": pst.get("retry_at") or pst.get("next_run"),
                     "last_run": pst.get("last_run"), "last_result": pst.get("last_result"),
                     "last_message": pst.get("last_message"), "last_success": pst.get("last_success")}
    if pol.get("enabled") and pst.get("last_result") in ("failed", "skipped"):
        warn("warning", "policy-failed", f"The last policy run {pst.get('last_result')}: {pst.get('last_message')}", "schedules")
    if pol.get("enabled") and (_light() or _dry_lock()):
        warn("info", "policy-paused", "The policy is enabled but does not run in this instance (light mode / dry-run lock).",
             "schedules")
    out["last_restore"] = db.kv_get("backups.last_restore")
    j = running_job(rt.id)
    out["running"] = j.to_dict() if j else None
    order = {"critical": 0, "warning": 1, "info": 2}
    warnings.sort(key=lambda w: order.get(w["level"], 3))
    out["warnings"] = warnings
    return out


def _norm_uri(u: str) -> str:
    return re.sub(r"(sftp://[^:@/]+)(:[^@/]*)?@", r"\1@", (u or "").rstrip("/"))


# ======================================================================= endpoints: overview / node
@router.get("/status")
@guard
def status(request: Request):
    return status_of(RT(request))


@router.get("/node")
@guard
def node_state(request: Request, live: bool = True):
    rt = RT(request)
    st = brm_state(rt.node, live=live)
    reg = _registry()
    vault = vault_list()
    for b in st["backups"]:
        b["by"] = created_by(b, reg)
        b["vault"] = [e["id"] for e in _vault_matches(vault, b["name"], b["creationTime"])]
    st["room"] = room(st)
    st["busy"] = node_busy(st)
    return st


class DryBody(BaseModel):
    dry: bool = False


class CreateBody(DryBody):
    name: str | None = None
    export: bool = False
    note: str | None = None
    allow_autodelete: bool = False


def _default_name(prefix: str = "bbumgr") -> str:
    return f"{prefix}-{time.strftime('%Y%m%dT%H%M%S')}"


@router.post("/node/create")
@guard
def node_create(request: Request, body: CreateBody):
    rt, user = RT(request), current_user(request)
    name = (body.name or "").strip() or _default_name()
    if not NAME_RX.match(name):
        raise ValueError("backup name: 1-80 letters, digits, '_', '.', '-' (starting with a letter or digit)")
    st = brm_state(rt.node)
    if any(b["name"] == name for b in st["backups"]):
        raise ValueError(f"a backup named '{name}' already exists on the node")
    block, autodel = _room_problem(st)
    steps = [f"createBackup name={name} on {st['manager']['dn']}"] + (["export it to the vault"] if body.export else [])
    if body.dry or _dry_lock():
        acts = [(st["manager"]["dn"], "createBackup", {"name": name})]
        return dry_result(rt.node, acts, steps, [block, autodel, node_busy(st)], name=name,
                          needs_autodelete=bool(autodel), blocked=block)
    if block:
        raise ValueError(block)
    if autodel and not body.allow_autodelete:
        return JSONResponse({"error": autodel, "needs": "allow_autodelete", "details": {"needs": "allow_autodelete"}},
                            status_code=409)
    busy = node_busy(st)
    if busy:
        raise NodeBusy(f"node busy: {busy}")

    def fn(job: Job):
        bk = create_on_node(rt, job, name, user)
        _registry_add(name, "manager", bk)
        e = None
        if body.export:
            e = export_to_vault(rt, job, bk, "export", user, note=body.note)
        return {"backup": bk, "vault": e["id"] if e else None}

    job = start_job(rt, "create", f"Create backup {name}", user,
                    [("create", f"Create backup '{name}' on the node")]
                    + ([("export", "Node exports it over SFTP"), ("files", "Files arrive in the vault"),
                        ("record", "Hash (sha256) and record")] if body.export else []), fn)
    return {"job": job.to_dict()}


class ExportBody(DryBody):
    note: str | None = None
    pin: bool = False


@router.post("/node/{bid}/export")
@guard
def node_export(request: Request, bid: str, body: ExportBody):
    rt, user = RT(request), current_user(request)
    st = brm_state(rt.node)
    bk = find_backup(st, bid)
    if body.dry:
        uri, pw = sftp_uri(rt.settings, f"{VAULT}/<new-entry>")
        return dry_result(rt.node, [(bk["dn"], "export", {"uri": uri, "password": pw})],
                          [f"export {bk['name']} to {_mask_uri(uri)}", "wait for the files", "sha256 + record"],
                          [node_busy(st)])
    busy = node_busy(st)
    if busy:
        raise NodeBusy(f"node busy: {busy}")
    job = start_job(rt, "export", f"Export {bk['name']} to the vault", user,
                    [("export", f"Node exports '{bk['name']}' over SFTP"), ("files", "Files arrive in the vault"),
                     ("record", "Hash (sha256) and record")],
                    lambda job: export_to_vault(rt, job, bk, "export", user, pinned=body.pin, note=body.note))
    return {"job": job.to_dict()}


class DeleteBody(DryBody):
    name: str
    confirm: str = ""


@router.post("/node/delete")
@guard
def node_delete(request: Request, body: DeleteBody):
    rt, user = RT(request), current_user(request)
    st = brm_state(rt.node)
    bk = next((b for b in st["backups"] if b["name"] == body.name), None)
    if not bk:
        raise HTTPException(404, f"no backup named '{body.name}' on the node")
    warns = []
    if not _vault_matches(vault_list(), bk["name"], bk["creationTime"]):
        warns.append("This backup has no copy in the vault: once deleted it is gone.")
    if st["labels"].get("restoreEscalationList") and bk["name"] in (st["labels"].get("restoreEscalationList") or []):
        warns.append("This backup is in the node's restore escalation list.")
    if body.dry or _dry_lock():
        return dry_result(rt.node, [(st["manager"]["dn"], "deleteBackup", {"name": bk["name"]})],
                          [f"deleteBackup name={bk['name']}"], warns + [node_busy(st)])
    if body.confirm != bk["name"]:
        raise ValueError("type the backup name to confirm the deletion")
    busy = node_busy(st)
    if busy:
        raise NodeBusy(f"node busy: {busy}")
    job = start_job(rt, "delete", f"Delete node backup {bk['name']}", user,
                    [("delete", f"Delete '{bk['name']}' from the node")],
                    lambda job: delete_on_node(rt, job, bk["name"], user, "delete"))
    return {"job": job.to_dict()}


class RestoreBody(DryBody):
    confirm: str = ""
    safety_copy: bool = True
    allow_autodelete: bool = False


@router.post("/node/{bid}/restore")
@guard
def node_restore(request: Request, bid: str, body: RestoreBody):
    rt, user = RT(request), current_user(request)
    st = brm_state(rt.node)
    bk = find_backup(st, bid)
    block, autodel = _room_problem(st) if body.safety_copy else (None, None)
    safety = f"pre-restore-{time.strftime('%Y%m%dT%H%M%S')}"
    warns = ["The node restarts: all traffic is lost until it is back, and its whole configuration is replaced by the backup."]
    if bk.get("status") != "BRM_BACKUP_COMPLETE":
        warns.append(f"The backup status is {bk.get('status')}.")
    try:
        cur_sw = rt.facts().get("sw")
    except Exception:
        cur_sw = None
    if cur_sw and bk.get("sw") and cur_sw != bk["sw"]:
        warns.append(f"The backup was taken on software {bk['sw']}.")
    rb = st["rollback"]
    if rb.get("timeAllowedBeforeRollback"):
        warns.append(f"Rollback at restore is set: you must confirm the restore within {rb['timeAllowedBeforeRollback']} s "
                     "or the node rolls back.")
    steps = []
    acts: list[tuple[str, str, dict | None]] = []
    if body.safety_copy:
        uri, pw = sftp_uri(rt.settings, f"{VAULT}/<new-entry>")
        steps += [f"createBackup name={safety} (safety copy of the current configuration)",
                  f"export {safety} to the vault (pinned)"]
        acts += [(st["manager"]["dn"], "createBackup", {"name": safety}), (f"{st['manager']['dn']},BrmBackup=<new>", "export",
                                                                          {"uri": uri, "password": pw})]
    steps.append(f"restore BrmBackup={bk['id']} '{bk['name']}' (node restarts)")
    if body.dry or _dry_lock():
        out = dry_result(rt.node, [a for a in acts if "<new>" not in a[0]] + [(bk["dn"], "restore", None)], steps,
                         warns + [block, autodel, node_busy(st)], backup=bk, safety_name=safety if body.safety_copy else None,
                         needs_autodelete=bool(autodel), blocked=block)
        if body.safety_copy:
            out["actions"].insert(1, {"dn": f"{st['manager']['dn']},BrmBackup=<new>", "action": "export",
                                      "params": _mask(acts[1][2]), "xml": "(built when the safety backup exists)"})
        return out
    if body.confirm != bk["name"]:
        raise ValueError("type the backup name to confirm the restore")
    if block:
        raise ValueError(block + " (or restore without the safety copy)")
    if autodel and not body.allow_autodelete:
        return JSONResponse({"error": autodel, "needs": "allow_autodelete", "details": {"needs": "allow_autodelete"}},
                            status_code=409)
    busy = node_busy(st)
    if busy:
        raise NodeBusy(f"node busy: {busy}")

    def fn(job: Job):
        safety_entry = None
        if body.safety_copy:
            sbk = create_on_node(rt, job, safety, user, step="safety-create",
                                 label=f"Safety copy: create '{safety}' from the current configuration")
            _registry_add(safety, "safety", sbk)
            safety_entry = export_to_vault(rt, job, sbk, "safety", user, pinned=True,
                                           note=f"Safety copy taken before restoring '{bk['name']}'", prefix="safety-")
        job.begin("restore", f"Restore '{bk['name']}' (the node restarts)")
        wdns = [bk["dn"], st["manager"]["dn"]]
        base = baseline(rt.node, wdns)
        t0 = time.time()
        aid = invoke(rt, bk["dn"], "restore", None, user)
        db.kv_set("backups.last_restore", {"ts": t0, "name": bk["name"], "id": bk["id"], "user": user,
                                           "state": "running", "job": job.id})
        prog = wait_action(rt, job, wdns, aid, "restore", 3600, t0, base=base, poll=5, tolerate=True, step="restore")
        ok = _ok(prog)
        db.kv_set("backups.last_restore", {"ts": t0, "name": bk["name"], "id": bk["id"], "user": user,
                                           "state": "done" if ok else "failed", "result": prog.get("result"),
                                           "resultInfo": prog.get("resultInfo"), "job": job.id, "finished": time.time()})
        if not ok:
            raise RuntimeError(f"restore failed: {prog.get('resultInfo') or prog.get('result')}")
        job.done("restore", prog.get("resultInfo") or "restored")
        job.begin("confirm", "Check rollback-at-restore")
        try:
            st2 = brm_state(rt.node)
            left = st2["rollback"].get("timeRemainingBeforeRollback")
        except Exception:
            left = None
        job.done("confirm", f"confirm the restore within {left} s or the node rolls back" if left
                 else "no confirmation needed")
        return {"restored": bk["name"], "safety": safety_entry["id"] if safety_entry else None, "confirm_within": left}

    steps_j = []
    if body.safety_copy:
        steps_j += [("safety-create", f"Safety copy: create '{safety}'"), ("safety-export", "Node exports the safety copy"),
                    ("safety-files", "Files arrive in the vault"), ("safety-record", "Hash and record (pinned)")]
    steps_j += [("restore", f"Restore '{bk['name']}' (the node restarts)"), ("confirm", "Check rollback-at-restore")]
    job = start_job(rt, "restore", f"Restore {bk['name']}", user, steps_j, fn)
    _journal(f"restore of {bk['name']} requested (safety copy: {'yes' if body.safety_copy else 'no'})", user,
             request={"backup": bk["name"], "dn": bk["dn"], "safety_copy": body.safety_copy, "job": job.id})
    return {"job": job.to_dict()}


class CancelBody(DryBody):
    dn: str | None = None


@router.post("/node/cancel")
@guard
def node_cancel(request: Request, body: CancelBody):
    rt, user = RT(request), current_user(request)
    st = brm_state(rt.node)
    dn = body.dn or st["manager"]["dn"]
    if not normalize_dn(dn).startswith(BRM):
        raise ValueError("cancel only applies to BrM MOs")
    if body.dry or _dry_lock():
        return dry_result(rt.node, [(dn, "cancelCurrentAction", None)], [f"cancelCurrentAction on {dn}"])
    invoke(rt, dn, "cancelCurrentAction", None, user)
    return {"ok": True}


class DeactivateBody(DryBody):
    postAction: str | None = None


def _simple_action(request: Request, dn_key: str, action: str, params: dict | None, dry: bool, title: str,
                   check: Callable[[dict], str | None] | None = None):
    rt, user = RT(request), current_user(request)
    st = brm_state(rt.node)
    dn = st[dn_key]["dn"]
    problem = check(st) if check else None
    if dry or _dry_lock():
        return dry_result(rt.node, [(dn, action, params)], [f"{action} on {dn}"], [problem])
    if problem:
        raise ValueError(problem)

    def fn(job: Job):
        job.begin("run", title)
        base = baseline(rt.node, [dn])
        t0 = time.time()
        aid = invoke(rt, dn, action, params, user)
        if action == "confirmRestore":
            job.done("run", "confirmed")
            return {"ok": True}
        try:
            prog = wait_action(rt, job, [dn], aid, action, 900, t0, base=base, step="run")
            job.done("run", f"{prog.get('result')} {prog.get('resultInfo') or ''}".strip(), "done" if _ok(prog) else "failed")
            if not _ok(prog):
                raise RuntimeError(f"{action}: {prog.get('resultInfo') or prog.get('result')}")
        except TimeoutError:
            job.done("run", "invoked (no progress report)")
        return {"ok": True}

    job = start_job(rt, action, title, user, [("run", title)], fn)
    return {"job": job.to_dict()}


@router.post("/failsafe/activate")
@guard
def failsafe_activate(request: Request, body: DryBody):
    return _simple_action(request, "failsafe", "activate", None, body.dry, "Activate the failsafe backup",
                          lambda st: "failsafe is already active" if str(st["failsafe"].get("usageState")).upper() == "BUSY" else None)


@router.post("/failsafe/deactivate")
@guard
def failsafe_deactivate(request: Request, body: DeactivateBody):
    if body.postAction and body.postAction not in ("NOP", "CLEAR_LIST", "ADD_BACKUP_TO_LIST"):
        raise ValueError("postAction: NOP, CLEAR_LIST or ADD_BACKUP_TO_LIST")
    return _simple_action(request, "failsafe", "deactivate", {"postAction": body.postAction} if body.postAction else None,
                          body.dry, "Deactivate the failsafe backup")


@router.post("/rollback/confirm")
@guard
def rollback_confirm(request: Request, body: DryBody):
    return _simple_action(request, "rollback", "confirmRestore", None, body.dry, "Confirm the restore")


# ======================================================================= endpoints: vault
@router.get("/vault")
@guard
def vault_index(request: Request):
    items = vault_list()
    return {"items": items, "count": len(items), "size": sum(e.get("size") or 0 for e in items),
            "folder": VAULT, "auto_folder": AUTO}


@router.get("/vault/{eid}")
@guard
def vault_entry(request: Request, eid: str):
    return vault_get(eid)


class VaultPatch(BaseModel):
    pinned: bool | None = None
    note: str | None = None


@router.patch("/vault/{eid}")
@guard
def vault_patch(request: Request, eid: str, body: VaultPatch):
    user = current_user(request)
    fields: dict = {}
    if body.pinned is not None:
        fields["pinned"] = body.pinned
    if body.note is not None:
        fields["note"] = body.note.strip()[:1000] or None
    e = vault_update(eid, **fields)
    _journal(f"vault: {e['name']} ({eid}) " + ", ".join(f"{k}={v}" for k, v in fields.items()), user, request=fields)
    return e


@router.delete("/vault/{eid}")
@guard
def vault_remove(request: Request, eid: str):
    return vault_delete(eid, current_user(request))


@router.post("/vault/{eid}/verify")
@guard
def vault_verify_ep(request: Request, eid: str):
    r = vault_verify(eid)
    _journal(f"vault: verify {r['entry']['name']} ({eid}): {'ok' if r['ok'] else 'MISMATCH'}", current_user(request),
             result=r["files"], ok=r["ok"])
    return r


@router.get("/vault/{eid}/download")
@guard
def vault_download(request: Request, eid: str, file: str | None = None, zip: bool = False):
    e = vault_get(eid)
    folder = (troot() / e["folder"]).resolve()
    if zip:
        tmp = tempfile.NamedTemporaryFile(prefix="vault-", suffix=".zip", delete=False)
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
            for p in sorted(folder.rglob("*")):
                if p.is_file():
                    z.write(p, p.relative_to(folder))
        tmp.close()
        fname = re.sub(r"[^A-Za-z0-9_.-]+", "_", e["name"] or eid) + f"-{eid}.zip"
        return FileResponse(tmp.name, filename=fname, media_type="application/zip",
                            background=BackgroundTask(os.unlink, tmp.name))
    name = file or e.get("main")
    p = (folder / (name or "")).resolve()
    if folder not in p.parents or not p.is_file():
        raise HTTPException(404, "no such file in this vault entry")
    return FileResponse(p, filename=p.name, media_type="application/octet-stream")


@router.post("/vault/upload")
@guard
def vault_upload(request: Request, file: UploadFile = File(...), note: str | None = Form(None), name: str | None = Form(None)):
    user = current_user(request)
    _schema()
    fname = os.path.basename(file.filename or "backup.zip")
    if not re.fullmatch(r"[A-Za-z0-9_. ()+-]{1,200}", fname) or fname in (META, ".", ".."):
        raise ValueError("bad file name")
    eid = _new_eid()
    sub = f"{VAULT}/{eid}"
    folder = troot() / sub
    folder.mkdir(parents=True, exist_ok=True)
    dest = folder / fname
    try:
        with open(dest, "wb") as f:
            shutil.copyfileobj(file.file, f, length=1 << 20)
        if dest.stat().st_size == 0:
            raise ValueError("the uploaded file is empty")
        meta = _inspect(dest)
        if name and name.strip():
            meta["name"] = name.strip()[:120]
        e = record_entry(eid, sub, [dest], meta, "upload", user, note=(note or "").strip() or None)
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    _journal(f"vault: uploaded {fname} -> {eid} ({e['size']} B, sha256 {e['sha256'][:12]})", user,
             request={"file": fname}, result={"id": eid, "sha256": e["sha256"]})
    return e


@router.post("/vault/rescan")
@guard
def vault_rescan(request: Request):
    """Adopt loose files: node auto-exports (backups/auto) and files directly in backups/ (older exports)."""
    user = current_user(request)
    out = ingest_auto(RT(request), min_age=10)
    base = troot() / "backups"
    for p in sorted(base.iterdir()) if base.exists() else []:
        if p.is_file() and time.time() - p.stat().st_mtime > 10:
            out.append(adopt_file(p, "adopted", user))
    # folders in the vault that have no metadata row (e.g. restored from a manager archive without the DB)
    known = {e["folder"] for e in vault_list()}
    vroot = troot() / VAULT
    for d in sorted(vroot.iterdir()) if vroot.exists() else []:
        rel = f"{VAULT}/{d.name}"
        if not d.is_dir() or rel in known or not EID_RX.match(d.name):
            continue
        files = sorted(p for p in d.rglob("*") if p.is_file() and p.name != META)
        if not files:
            continue
        meta: dict = {}
        try:
            old = json.loads((d / META).read_text())
            meta = {"name": old.get("name"), "id": old.get("node_backup_id"), "dn": old.get("dn"),
                    "creationTime": old.get("creation_time"), "sw": old.get("sw_version"), "creationType": old.get("creation_type")}
        except Exception:
            meta = _inspect(max(files, key=lambda p: p.stat().st_size))
        out.append(record_entry(d.name, rel, files, meta, "adopted", user))
    return {"adopted": out, "count": len(out)}


class ImportBody(DryBody):
    file: str | None = None
    confirm: str = ""


@router.post("/vault/{eid}/import")
@guard
def vault_import(request: Request, eid: str, body: ImportBody):
    rt, user = RT(request), current_user(request)
    e = vault_get(eid)
    fname = body.file or e.get("main")
    if not fname or not any(f["name"] == fname for f in e["files"]):
        raise ValueError("no such file in this vault entry")
    if not (troot() / e["folder"] / fname).is_file():
        raise ValueError("the file is missing from the vault")
    uri, pw = sftp_uri(rt.settings, f"{e['folder']}/{fname}")
    st = brm_state(rt.node)
    warns = []
    if any(b["name"] == e["name"] for b in st["backups"]):
        warns.append(f"A backup named '{e['name']}' already exists on the node: the import will probably be rejected.")
    r = room(st)
    if r["full"]:
        warns.append(f"The node stores {r['manual']}/{r['max']} manual backups.")
    if e.get("verify_ok") is False:
        warns.append("The last verification of this entry failed (sha256 mismatch).")
    steps = [f"importBackup from {_mask_uri(uri)}", "the node pulls the file over SFTP and adds it to its backups"]
    if body.dry or _dry_lock():
        return dry_result(rt.node, [(st["manager"]["dn"], "importBackup", {"uri": uri, "password": pw})], steps,
                          warns + [node_busy(st)], uri=_mask_uri(uri))
    if body.confirm != (e["name"] or ""):
        raise ValueError("type the backup name to confirm the import")
    busy = node_busy(st)
    if busy:
        raise NodeBusy(f"node busy: {busy}")

    def fn(job: Job):
        job.begin("import", f"Node imports '{e['name']}' from the vault")
        mdn = st["manager"]["dn"]
        prog = run_action(rt, job, mdn, "importBackup", {"uri": uri, "password": pw}, user, [mdn], 1800, "import")
        if not _ok(prog):
            raise RuntimeError(f"importBackup failed: {prog.get('resultInfo') or prog.get('result')}")
        job.done("import", prog.get("resultInfo") or "imported")
        return {"imported": e["name"], "resultInfo": prog.get("resultInfo")}

    job = start_job(rt, "import", f"Import {e['name']} to the node", user,
                    [("import", f"Node imports '{e['name']}' from the vault")], fn)
    return {"job": job.to_dict()}


# ======================================================================= endpoints: policy / scheduler
class PolicyBody(BaseModel):
    enabled: bool = False
    interval: str = "daily"
    every_hours: int = 6
    time: str = "02:30"
    weekday: int = 6
    prefix: str = "bbumgr-auto"
    keep_vault: int = 14
    keep_node: int = 2
    export: bool = True


@router.get("/policy")
@guard
def policy_get(request: Request):
    pol = get_policy()
    st = policy_state()
    return {"policy": pol, "summary": describe_policy(pol), "state": st,
            "next_run": st.get("retry_at") or st.get("next_run") or (next_run(pol, time.time()) if pol["enabled"] else None),
            "created": [r for r in _registry() if r.get("by") == "policy"], "server_time": time.time(),
            "tz": time.strftime("%Z"), "paused": _light() or _dry_lock()}


@router.put("/policy")
@guard
def policy_put(request: Request, body: PolicyBody):
    user = current_user(request)
    pol = validate_policy(body.model_dump() if hasattr(body, "model_dump") else body.dict())
    db.kv_set("backups.policy", pol)
    st = policy_state()
    st["next_run"] = next_run(pol, time.time()) if pol["enabled"] else None
    st["retry_at"], st["attempts"] = None, 0
    _save_state(st)
    _journal(f"backup policy {'enabled' if pol['enabled'] else 'disabled'}: {describe_policy(pol)}", user, request=pol)
    return policy_get(request)


@router.get("/policy/plan")
@guard
def policy_plan(request: Request):
    rt = RT(request)
    pol = get_policy()
    st = brm_state(rt.node)
    plan = plan_policy(pol, st, _registry(), vault_list(), time.time())
    return {"policy": pol, "plan": plan, "stale": st["stale"]}


@router.post("/policy/run")
@guard
def policy_run(request: Request, body: DryBody):
    rt, user = RT(request), current_user(request)
    pol = get_policy()
    if body.dry or _dry_lock():
        st = brm_state(rt.node)
        plan = plan_policy(pol, st, _registry(), vault_list(), time.time())
        acts = [(st["manager"]["dn"], "deleteBackup", {"name": n}) for n in plan["pre_delete"]]
        acts.append((st["manager"]["dn"], "createBackup", {"name": plan["name"]}))
        acts += [(st["manager"]["dn"], "deleteBackup", {"name": n}) for n in plan["post_delete"]]
        return dry_result(rt.node, acts, [str(x) for x in ("check", "create", "export" if pol["export"] else None, "prune") if x],
                          [plan["blocked"], plan["busy"]], plan=plan)
    st = brm_state(rt.node)
    busy = node_busy(st)
    if busy:
        raise NodeBusy(f"node busy: {busy}")
    job = start_job(rt, "policy", "Backup policy (run now)", user, POLICY_STEPS,
                    lambda job: run_policy(rt, job, pol, user), on_end=lambda job: _policy_finished(rt, pol, job))
    return {"job": job.to_dict()}


@router.get("/scheduler")
@guard
def scheduler_get(request: Request):
    rt = RT(request)
    st = brm_state(rt.node)
    auto_uri, _ = sftp_uri(rt.settings, AUTO)
    s = st["scheduler"]
    return {"scheduler": s, "events": st["events"], "manager": {k: st["manager"].get(k) for k in
            ("dn", "autoExport", "autoExportUri", "manualBackupName")},
            "vault_uri": _mask_uri(auto_uri), "points_here": _norm_uri(s.get("autoExportUri") or "") == _norm_uri(auto_uri),
            "manager_points_here": _norm_uri(st["manager"].get("autoExportUri") or "") == _norm_uri(auto_uri),
            "stale": st["stale"]}


@router.get("/scheduler/auto-export")
@guard
def scheduler_auto_export(request: Request, manual: bool = False):
    """Changes (for the changeset) that make the node auto-export its scheduled (and optionally manual)
    backups to this manager's vault."""
    rt = RT(request)
    st = brm_state(rt.node)
    uri, pw = sftp_uri(rt.settings, AUTO)
    (troot() / AUTO).mkdir(parents=True, exist_ok=True)
    attrs = {"autoExport": "ENABLED", "autoExportUri": uri, "autoExportPassword": {"password": pw, "cleartext": True}}
    changes = [{"op": "set", "dn": st["scheduler"]["dn"], "attrs": dict(attrs),
                "note": "auto-export scheduled backups to the EasyElementManager vault"}]
    if manual:
        changes.append({"op": "set", "dn": st["manager"]["dn"], "attrs": dict(attrs),
                        "note": "auto-export manual backups to the EasyElementManager vault"})
    return {"changes": changes, "uri": _mask_uri(uri), "folder": AUTO}


@router.get("/jobs")
@guard
def jobs_list(request: Request):
    did = RT(request).id
    with _jobs_lock:
        live = [j.to_dict() for j in _jobs.values() if j.rt.id == did]
    live.sort(key=lambda j: j["started"], reverse=True)
    ids = {j["id"] for j in live}
    hist = [h for h in (db.kv_get("backups.jobs", []) or []) if h.get("id") not in ids]
    return {"jobs": live + hist}


@router.get("/jobs/{jid}")
@guard
def job_get(request: Request, jid: str):
    with _jobs_lock:
        j = _jobs.get(jid)
    if j and j.rt.id == RT(request).id:
        return j.to_dict()
    h = next((h for h in (db.kv_get("backups.jobs", []) or []) if h.get("id") == jid), None)
    if not h:
        raise HTTPException(404, "no such job")
    return h


# ======================================================================= manager self-backup
README = """EasyElementManager backup archive
=================================

Created : {created}
By      : {user} (logged in to device {device})
Manager : {host}
Devices : {devices}
Vault   : {vault}
{partial}
!! SENSITIVE !!
This archive contains data/.devkey (the Fernet key) and data/devices.json with every included
device's node password encrypted with that key: whoever has the archive can recover the node
credentials. It also holds .secret (session-cookie signing key) and .sftp (the embedded SFTP
server password). Keep it offline or encrypted, and delete copies you do not need.

Contents
--------
data/devices.json            device registry (credentials encrypted)
data/settings.json           manager-wide settings (if present)
data/.devkey .secret .sftp   keys and secrets
data/sftp_host_rsa           SSH host key of the embedded SFTP server
data/devices/<id>/app.db     per-device database (journal, events, PM, kv, vault index), a
                             consistent copy taken with the SQLite backup API
data/devices/<id>/snapshots  configuration snapshots
data/transfer/<id>/backups/vault/<entry>/vault-meta.json   vault metadata (+ files if included)
MANIFEST.json                list of files with sha256

Not included: MOM model cache, raw PM files, log/ESI exports (re-fetched from the node).

Restore (manual)
----------------
1. Stop the manager:            docker stop easyelementmanager
2. Keep the current data aside:  mv data data.before-restore      (in the project directory)
3. Extract:                      tar -xzf <this archive>
                                 mv easyelementmanager-backup/data ./data
4. Permissions:                  chmod 600 data/.devkey data/.secret data/.sftp data/devices.json
5. Start:                        docker compose up -d   (or docker start easyelementmanager)
6. Log in to each device again (browser sessions are not part of the backup).
7. Without vault files the vault index is restored but entries show as missing: copy the files
   back into data/transfer/<device>/backups/vault/<entry>/ and click "Rescan" in Backups > Vault.
   Entry folders copied back without the database are re-adopted by "Rescan" too.
8. Verify with Backups > Vault > Verify (recomputes the sha256 of every file).

For a partial archive (only some devices), merge instead of replacing: copy the device
folders and add their entries to the existing data/devices.json, using the same .devkey.
"""


def _sqlite_copy(src: Path, dst: Path) -> None:
    s = sqlite3.connect(str(src), timeout=30)
    try:
        d = sqlite3.connect(str(dst))
        try:
            s.backup(d)
        finally:
            d.close()
    finally:
        s.close()


@router.get("/manager-archive")
@guard
def manager_archive(request: Request, vault: bool = False):
    from . import devices as devmod
    from .sftp_server import TRANSFER_ROOT
    user = current_user(request)
    rt = RT(request)
    mgr = devmod.manager()
    ids = list(mgr.devices)
    allowed = [d for d in ids if authorized_user(request.session, d)]
    partial = len(allowed) != len(ids)
    stamp = time.strftime("%Y%m%dT%H%M%S")
    work = Path(tempfile.mkdtemp(prefix="bbu-archive-"))
    out = work / f"easyelementmanager-backup-{stamp}.tar.gz"
    manifest: list[dict] = []
    top = "easyelementmanager-backup"

    def add(tf: tarfile.TarFile, path: Path, arc: str) -> None:
        tf.add(str(path), arcname=f"{top}/{arc}", recursive=False)
        if path.is_file():
            manifest.append({"path": arc, "size": path.stat().st_size, "sha256": _sha256(path)})

    try:
        with tarfile.open(out, "w:gz") as tf:
            reg = {"devices": [mgr.devices[d] for d in allowed]}
            p = work / "devices.json"
            p.write_text(json.dumps(reg, indent=1))
            add(tf, p, "data/devices.json")
            for name in ("settings.json", ".devkey", ".secret", ".sftp", "sftp_host_rsa"):
                f = DATA_DIR / name
                if f.is_file():
                    add(tf, f, f"data/{name}")
            for did in allowed:
                ddir = devmod.DEVICES_DIR / did
                adb = ddir / "app.db"
                if adb.exists():
                    cp = work / f"{re.sub(r'[^A-Za-z0-9_.-]', '_', did)}.db"
                    _sqlite_copy(adb, cp)
                    add(tf, cp, f"data/devices/{did}/app.db")
                snaps = ddir / "snapshots"
                if snaps.is_dir():
                    for f in sorted(snaps.iterdir()):
                        if f.is_file():
                            add(tf, f, f"data/devices/{did}/snapshots/{f.name}")
                vroot = TRANSFER_ROOT / did / VAULT
                if vroot.is_dir():
                    for f in sorted(vroot.rglob("*")):
                        if f.is_file() and (vault or f.name == META):
                            add(tf, f, f"data/transfer/{did}/{VAULT}/{f.relative_to(vroot)}")
            readme = README.format(
                created=time.strftime("%Y-%m-%d %H:%M:%S %Z"), user=user, device=rt.id, host=os.uname().nodename,
                devices=", ".join(allowed) or "none", vault="files included" if vault else "metadata only (no backup files)",
                partial=("\nPARTIAL: only the devices this session is logged in to are included; not included: "
                         + ", ".join(d for d in ids if d not in allowed) + "\n") if partial else "")
            p = work / "README.txt"
            p.write_text(readme)
            tf.add(str(p), arcname=f"{top}/README.txt")
            p = work / "MANIFEST.json"
            p.write_text(json.dumps({"format": "bbu-manager-archive/1", "created": time.time(), "devices": allowed,
                                     "partial": partial, "vault_files": vault, "files": manifest}, indent=1))
            tf.add(str(p), arcname=f"{top}/MANIFEST.json")
    except Exception:
        shutil.rmtree(work, ignore_errors=True)
        raise
    size = out.stat().st_size
    _journal(f"manager archive downloaded ({len(allowed)} device(s), vault files: {'yes' if vault else 'no'}, {size} B)",
             user, request={"devices": allowed, "vault": vault, "partial": partial})
    return FileResponse(str(out), filename=out.name, media_type="application/gzip",
                        headers={"X-Archive-Sensitive": "contains the device credential key",
                                 "X-Archive-Partial": "1" if partial else "0"},
                        background=BackgroundTask(shutil.rmtree, str(work), True))


@router.get("/manager-archive/info")
@guard
def manager_archive_info(request: Request):
    from . import devices as devmod
    from .sftp_server import TRANSFER_ROOT
    mgr = devmod.manager()
    ids = list(mgr.devices)
    allowed = [d for d in ids if authorized_user(request.session, d)]
    sizes = {"db": 0, "snapshots": 0, "vault": 0}
    for did in allowed:
        ddir = devmod.DEVICES_DIR / did
        if (ddir / "app.db").exists():
            sizes["db"] += (ddir / "app.db").stat().st_size
        if (ddir / "snapshots").is_dir():
            sizes["snapshots"] += sum(f.stat().st_size for f in (ddir / "snapshots").iterdir() if f.is_file())
        vroot = TRANSFER_ROOT / did / VAULT
        if vroot.is_dir():
            sizes["vault"] += sum(f.stat().st_size for f in vroot.rglob("*") if f.is_file())
    return {"devices": ids, "included": allowed, "partial": len(allowed) != len(ids), "sizes": sizes,
            "names": {d: mgr.devices[d].get("name") for d in ids}}
