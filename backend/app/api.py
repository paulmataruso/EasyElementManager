"""REST API."""
from __future__ import annotations

import asyncio
import io
import ipaddress
import json
import logging
import os
import re
import shutil
import subprocess
import time
import zipfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel

from . import db, logs as logsvc, pm as pmsvc
from .config import DATA_DIR, GLOBAL_KEYS, save_settings, sftp_credentials
from .devices import current_user, device_ctx, manager
from .netconf import NetconfError, normalize_dn
from .sftp_server import safe_path, troot

log = logging.getLogger("api")
# every route here acts on one device: device_ctx resolves it, checks the session and binds its storage
router = APIRouter(prefix="/api", dependencies=[Depends(device_ctx)])

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\r")


def S(request: Request):
    """The DeviceRuntime of the request's device."""
    return request.state.rt


def _err(e: Exception, status: int = 400):
    if isinstance(e, NetconfError):
        return JSONResponse({"error": str(e), "details": _jsonable(e.details)}, status_code=status)
    return JSONResponse({"error": str(e)}, status_code=status)


def _jsonable(x):
    try:
        json.dumps(x)
        return x
    except TypeError:
        return str(x)


def guard(fn):
    """Decorator turning backend exceptions into JSON errors."""
    import functools

    @functools.wraps(fn)
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except HTTPException:
            raise
        except NetconfError as e:
            status = 404 if (e.details or {}).get("tag") == "not-found" else 400
            return _err(e, status)
        except (ValueError, KeyError, FileNotFoundError) as e:
            return _err(e, 400)
        except TimeoutError as e:
            return _err(e, 504)
        except Exception as e:  # pragma: no cover
            log.exception("API error")
            return _err(e, 500)
    return wrapper


# =================================================================== status
@router.get("/status")
@guard
def status(request: Request):
    st = S(request)
    node = st.node
    pool = node.pool
    return {
        "node": {
            "name": node.settings.node.name,
            "host": node.settings.node.host,
            "ready": node.ready.is_set(),
            "error": node.init_error,
            "netconf_session": bool(pool and pool._sessions and any(s["m"] is not None for s in pool._sessions)),
            "netconf_error": pool.last_error if pool else None,
            "capabilities": pool.capabilities if pool else [],
        },
        "mom": {"status": node.mom_mgr.status, "error": node.mom_mgr.error,
                "version": node.mom.version if node.mom else None,
                "classes": len(node.mom.classes) if node.mom else 0,
                "mims": len(node.mom.mims) if node.mom else 0},
        "index": {"status": node.index_status, "error": node.index_error, "ts": node.index.ts,
                  "count": len(node.index.mos), "duration": node.index.duration},
        # development only (node.SIM_ENV): simulated MOs are in the index and writes never reach the node
        "simulation": ({"mos": sum(1 for v in node.sim.values() if v is not None), "errors": node.sim_errors[:50]}
                       if node.sim is not None else None),
        "notifications": {"status": st.notify.status, "error": st.notify.error, "count": st.notify.count,
                          "last": st.notify.last_event, "since": st.notify.connected_since},
        "sftp_server": {"port": st.sftpd.port, "host": st.sftpd.host, "error": st.sftpd.error,
                        "connections": st.sftpd.connections, "listening": st.sftpd.server is not None,
                        "callback_host": logsvc.callback_host(node.settings)},
        "pm": {"status": st.pm.status, "error": st.pm.error, "last_sync": st.pm.last_sync},
        "server_time": time.time(),
    }


# =================================================================== model
@router.get("/mom")
@guard
def mom_summary(request: Request):
    node = S(request).node
    node.require()
    m = node.mom
    return {"version": m.version, "mims": sorted(m.mims.values(), key=lambda x: x["name"]),
            "classes": len(m.classes), "files": node.mom_mgr.files}


@router.get("/mom/full")
@guard
def mom_full(request: Request):
    """The complete model (gzip-compressed on the wire)."""
    node = S(request).node
    node.require()
    st = S(request)
    if getattr(st, "_mom_json_ver", None) != node.mom.version:
        st._mom_json = json.dumps(node.mom.to_json(), separators=(",", ":")).encode()
        st._mom_json_ver = node.mom.version
    return Response(st._mom_json, media_type="application/json",
                    headers={"Cache-Control": "private, max-age=3600", "ETag": node.mom.version})


@router.get("/mom/class")
@guard
def mom_class(request: Request, q: str):
    node = S(request).node
    node.require()
    c = node.mom.cls(q)
    if not c:
        raise HTTPException(404, f"class {q} not found")
    return {**c, "children": node.mom.child_classes(c["id"]), "parents": node.mom.parents.get(c["id"], [])}


@router.post("/mom/reload")
@guard
def mom_reload(request: Request):
    node = S(request).node
    n = node.settings.node
    node.mom = node.mom_mgr.load(n.host, n.https_port, n.username, n.password, force=True)
    from .netconf import Codec
    node.codec = Codec(node.mom)
    return {"ok": True, "version": node.mom.version}


# =================================================================== MO access
@router.get("/mo")
@guard
def mo_get(request: Request, dn: str):
    return S(request).node.get_mo(dn)


@router.get("/mo/cached")
@guard
def mo_cached(request: Request, dn: str):
    node = S(request).node
    dn = normalize_dn(dn)
    v = node.index.mos.get(dn)
    if v is None:
        raise HTTPException(404, "not in index")
    return {"dn": dn, "q": v["q"], "attributes": v["a"], "ts": node.index.ts}


@router.get("/mo/children")
@guard
def mo_children(request: Request, dn: str = "ManagedElement=1"):
    return S(request).node.children_of(dn)


@router.get("/mo/subtree")
@guard
def mo_subtree(request: Request, dn: str = "ManagedElement=1"):
    return S(request).node.subtree_of(dn)


@router.get("/mo/progress")
@guard
def mo_progress(request: Request, dn: str):
    return S(request).node.progress(dn)


class ActionBody(BaseModel):
    dn: str
    action: str
    params: dict[str, Any] | None = None


@router.post("/mo/action")
@guard
def mo_action(request: Request, body: ActionBody, user: str = Depends(current_user)):
    return S(request).node.action(body.dn, body.action, body.params, user)


@router.get("/search")
@guard
def search(request: Request, q: str, mode: str = "dn", limit: int = 500):
    return S(request).node.search(q, mode, min(limit, 5000))


@router.get("/table")
@guard
def table(request: Request, cls: str, attrs: str | None = None, live: bool = True):
    names = [a.strip() for a in attrs.split(",") if a.strip()] if attrs else None
    return S(request).node.table(cls, names, live)


class MultiBody(BaseModel):
    specs: list[tuple[str, list[str] | None]]


@router.post("/multi")
@guard
def multi(request: Request, body: MultiBody):
    return S(request).node.multi_get(body.specs)


@router.get("/instances")
@guard
def instances(request: Request, cls: str):
    return S(request).node.instances(cls)


# =================================================================== MO reference picker
class RefPickBody(BaseModel):
    ref: str | None = None          # the moRef type's class ("ManagedObject" = any)
    owner: str | None = None        # class of the MO that holds the attribute
    attr: str | None = None         # attribute (or struct member / action parameter) name
    desc: str | None = None         # its model description (names the allowed classes for generic refs)
    dn: str | None = None           # the MO being edited
    current: list[str] = []         # current value(s)
    cls: str | None = None          # browse one class explicitly ("any class" mode)


_REF_STATE = ("administrativeState", "operationalState", "availabilityStatus", "userLabel")


def _flat_refs(v: Any) -> list[str]:
    if isinstance(v, str):
        return [v] if v.startswith("ManagedElement=") else []
    if isinstance(v, list):
        return [x for i in v for x in _flat_refs(i)]
    if isinstance(v, dict):
        return [x for i in v.values() for x in _flat_refs(i)]
    return []


@router.post("/refpicker")
@guard
def refpicker(request: Request, body: RefPickBody):
    """Candidate MOs for a moRef value, read from the index: which classes fit, and their instances.
    Each class also says where the operator could create a new one (prereq.create_info), so the
    picker can offer "New <Class>" and "not created yet" hardware next to the existing MOs."""
    from . import prereq
    node = S(request).node
    mos = node.index.mos
    by_cls = prereq.index_by_cls(mos)
    reasons = prereq.candidate_classes(node, by_cls, ref=body.ref, owner=body.owner, attr=body.attr, desc=body.desc,
                                       dn=body.dn, current=body.current, cls=body.cls)
    groups = []
    for c, rs in reasons.items():
        items = []
        for dn in sorted(by_cls.get(c, []))[:500]:
            a = mos[dn]["a"]
            rb = _flat_refs(a.get("reservedBy"))
            items.append({
                "dn": dn, "id": dn.rsplit("=", 1)[-1], "parent": dn.rsplit(",", 1)[0] if "," in dn else "",
                **{k: a.get(k) for k in _REF_STATE if a.get(k) not in (None, "", [])},
                "reservedBy": rb[:12], "reservedByCount": len(rb),
            })
        groups.append({"cls": c, "reasons": rs, "count": len(by_cls.get(c, [])), "items": items,
                       "create": prereq.create_info(node, c, by_cls)})
    # strongest evidence first: explicit type, description, then usage
    order = prereq.rank_classes(reasons, {g["cls"]: g["count"] for g in groups})
    groups.sort(key=lambda g: order.index(g["cls"]))
    classes = sorted(({"cls": c, "count": len(d)} for c, d in by_cls.items()), key=lambda x: x["cls"])
    return {"groups": groups, "classes": classes, "index_ts": node.index.ts}


# =================================================================== config writes
class ChangeSet(BaseModel):
    changes: list[dict[str, Any]]
    comment: str | None = None


@router.post("/config/preview")
@guard
def config_preview(request: Request, body: ChangeSet):
    return S(request).node.preview(body.changes)


@router.post("/config/commit")
@guard
def config_commit(request: Request, body: ChangeSet, user: str = Depends(current_user)):
    return S(request).node.apply_changes(body.changes, user, body.comment)


@router.post("/journal/{jid}/undo")
@guard
def journal_undo(request: Request, jid: int, user: str = Depends(current_user)):
    return S(request).node.undo(jid, user)


@router.get("/journal")
@guard
def journal(limit: int = 200, offset: int = 0, kind: str | None = None, q: str | None = None):
    sql = "SELECT id, ts, user, kind, summary, comment, ok, error, undo_of FROM journal"
    where, p = [], []
    if kind:
        where.append("kind=?")
        p.append(kind)
    if q:
        where.append("(summary LIKE ? OR comment LIKE ?)")
        p += [f"%{q}%", f"%{q}%"]
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY id DESC LIMIT ? OFFSET ?"
    p += [min(limit, 2000), offset]
    return db.query(sql, p)


@router.get("/journal/{jid}")
@guard
def journal_entry(jid: int):
    r = db.one("SELECT * FROM journal WHERE id=?", (jid,))
    if not r:
        raise HTTPException(404)
    for k in ("request", "before"):
        if r.get(k):
            r[k] = json.loads(r[k])
    return r


# =================================================================== raw NETCONF
class RawRpc(BaseModel):
    xml: str


@router.post("/netconf/rpc")
@guard
def netconf_rpc(request: Request, body: RawRpc, user: str = Depends(current_user)):
    node = S(request).node
    node.require()
    t0 = time.time()
    reply = node.pool.raw_rpc(body.xml, timeout=900)
    ok = "<rpc-error" not in reply
    db.journal_add("rpc", "raw NETCONF RPC: " + re.sub(r"\s+", " ", body.xml)[:200], user=user,
                   xml=body.xml, result=reply[:200000], ok=ok, error=None if ok else "rpc-error")
    return {"reply": reply, "seconds": round(time.time() - t0, 2)}


# =================================================================== index / snapshots / history
@router.post("/index/refresh")
@guard
def index_refresh(request: Request):
    import threading
    node = S(request).node
    rt = S(request)
    threading.Thread(target=lambda: (rt.bind(), _safe(node.refresh_index, "manual")), daemon=True).start()
    return {"started": True}


def _safe(fn, *a):
    try:
        fn(*a)
    except Exception as e:
        log.warning("background task failed: %s", e)


@router.get("/snapshots")
@guard
def snapshots(request: Request):
    return S(request).node.list_snapshots()


@router.get("/snapshots/diff")
@guard
def snapshots_diff(request: Request, a: str, b: str = "live", config_only: bool = True):
    return S(request).node.diff_snapshots(a, b, config_only)


class PinBody(BaseModel):
    pinned: bool = True
    label: str | None = None


@router.post("/snapshots/{sid}/pin")
@guard
def snapshot_pin(request: Request, sid: str, body: PinBody):
    S(request).node.pin_snapshot(sid, body.pinned, body.label)
    return {"ok": True}


@router.get("/snapshots/{sid}/export")
@guard
def snapshot_export(request: Request, sid: str, fmt: str = "json", config_only: bool = True):
    node = S(request).node
    snap = node.load_snapshot(sid) if sid != "live" else {"mos": node.index.mos, "ts": node.index.ts}
    mos = snap["mos"]
    if config_only:
        out = {}
        for dn, v in mos.items():
            a = {k: x for k, x in v["a"].items()
                 if (node.mom.attr(v["q"], k) or {}).get("readOnly") is not True}
            out[dn] = {"q": v["q"], "a": a}
        mos = out
    name = f"{node.settings.node.name}_{sid}"
    if fmt == "mos":
        from .node import _mos_val
        lines = [f"// configuration export {name}", "// generated by EasyElementManager", ""]
        for dn in sorted(mos):
            for k, v in mos[dn]["a"].items():
                ad = node.mom.attr(mos[dn]["q"], k)
                if ad is None or ad.get("key") or v is None:
                    continue
                lines.append(f"set {dn.replace('ManagedElement=1,', '')} {k} {_mos_val(v)}")
        return Response("\n".join(lines) + "\n", media_type="text/plain",
                        headers={"Content-Disposition": f'attachment; filename="{name}.mos"'})
    return Response(json.dumps({"ts": snap["ts"], "mos": mos}, indent=1), media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="{name}.json"'})


@router.get("/events")
@guard
def events(limit: int = 500, type: str | None = None, dn: str | None = None, since: float | None = None):
    sql = "SELECT id, ts, event_time, type, dn, summary, data FROM events"
    where, p = [], []
    if type:
        where.append("type=?")
        p.append(type)
    if dn:
        where.append("dn LIKE ?")
        p.append(f"%{dn}%")
    if since:
        where.append("ts>=?")
        p.append(since)
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY id DESC LIMIT ?"
    p.append(min(limit, 5000))
    rows = db.query(sql, p)
    for r in rows:
        if r.get("data"):
            try:
                r["data"] = json.loads(r["data"])
            except Exception:
                pass
    return rows


@router.get("/events/{eid}/raw")
@guard
def event_raw(eid: int):
    r = db.one("SELECT raw FROM events WHERE id=?", (eid,))
    if not r:
        raise HTTPException(404)
    return Response(r["raw"] or "", media_type="application/xml")


# =================================================================== alarms
ALARM_PATH = "SystemFunctions,Fm,FmAlarm"


@router.get("/alarms")
@guard
def alarms(request: Request):
    node = S(request).node
    res = node.multi_get([(ALARM_PATH, None), ("SystemFunctions,Fm", None)])
    al = res.get(ALARM_PATH, [])
    order = {"CRITICAL": 0, "MAJOR": 1, "MINOR": 2, "WARNING": 3, "INDETERMINATE": 4, "CLEARED": 5}
    al.sort(key=lambda r: (order.get(r["attributes"].get("activeSeverity"), 9),
                           r["attributes"].get("lastEventTime") or ""))
    fm = (res.get("SystemFunctions,Fm") or [{}])[0].get("attributes", {})
    return {"alarms": al, "summary": fm}


# =================================================================== logs
@router.get("/logs")
@guard
def logs_list(request: Request):
    node = S(request).node
    res = node.multi_get([("SystemFunctions,LogM,Log", None)])
    out = []
    for r in res.get("SystemFunctions,LogM,Log", []):
        name = r["dn"].rsplit("=", 1)[-1]
        last = db.one("SELECT ts, size, entries FROM logs WHERE log=? ORDER BY id DESC LIMIT 1", (name,))
        out.append({"name": name, "dn": r["dn"], "attributes": r["attributes"], "last_fetch": last})
    return out


@router.post("/logs/{name}/fetch")
@guard
def logs_fetch(request: Request, name: str, user: str = Depends(current_user)):
    return logsvc.export_log(S(request).node, name, user)


@router.get("/logs/{name}")
@guard
def logs_cached(name: str):
    r = logsvc.cached_log(name)
    if r is None:
        raise HTTPException(404, "log not fetched yet")
    return r


@router.post("/esi")
@guard
def esi(request: Request, granularity: str | None = None, user: str = Depends(current_user)):
    return logsvc.export_esi(S(request).node, user, granularity)


# =================================================================== COLI / moshell
@router.get("/coli/catalog")
def coli_catalog():
    return logsvc.COLI_CATALOG


class Cmd(BaseModel):
    cmd: str
    timeout: float | None = 120


@router.post("/coli/run")
@guard
def coli_run(request: Request, body: Cmd, user: str = Depends(current_user)):
    t0 = time.time()
    out = S(request).coli().run(body.cmd, timeout=body.timeout or 120)
    known = any(c["cmd"] == body.cmd.strip() for c in logsvc.COLI_CATALOG)
    if not known:
        db.journal_add("cli", f"COLI: {body.cmd}", user=user, request={"cmd": body.cmd}, result=out[:100000], ok=True)
    return {"cmd": body.cmd, "output": out, "seconds": round(time.time() - t0, 2)}


class MoshellBody(BaseModel):
    commands: str
    timeout: int | None = 300


@router.post("/moshell/run")
@guard
def moshell_run(request: Request, body: MoshellBody, user: str = Depends(current_user)):
    st = S(request)
    path = st.node.settings.moshell_path
    if not os.path.exists(path):
        raise HTTPException(400, f"moshell not found at {path} (mount it into the container)")
    cmds = body.commands.replace("\n", ";").strip().strip(";")
    if not cmds:
        raise HTTPException(400, "no command")
    t0 = time.time()
    p = subprocess.run([path, "-v", st.moshell_uv(), st.node.settings.node.host, cmds],
                       capture_output=True, text=True, timeout=max(30, min(body.timeout or 300, 3600)),
                       env=st.moshell_env(), cwd=st.moshell_env()["HOME"])
    out = ANSI.sub("", (p.stdout or "") + (p.stderr or ""))
    db.journal_add("cli", f"moshell: {cmds[:200]}", user=user, request={"commands": cmds}, result=out[-100000:],
                   ok=p.returncode == 0)
    return {"output": out, "rc": p.returncode, "seconds": round(time.time() - t0, 1)}


# =================================================================== node files (SFTP 2024)
@router.get("/files")
@guard
def files_list(request: Request, path: str = "/"):
    return {"path": path, "entries": S(request).sftp().listdir(path)}


@router.get("/files/download")
@guard
def files_download(request: Request, path: str):
    data = S(request).sftp().open_read(path)
    name = os.path.basename(path) or "file"
    return Response(data, media_type="application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# =================================================================== transfer area (embedded SFTP)
@router.get("/transfer")
@guard
def transfer_list(sub: str = ""):
    base = safe_path(sub)
    if not base.exists():
        return {"sub": sub, "entries": []}
    out = []
    pkgs = base.resolve() == (troot() / "upgrade").resolve()
    for p in sorted(base.iterdir(), key=lambda x: (not x.is_dir(), x.name)):
        st = p.stat()
        e = {"name": p.name, "dir": p.is_dir(), "size": st.st_size, "mtime": st.st_mtime,
             "path": str(p.relative_to(troot()))}
        if pkgs and not p.name.startswith(".") and (p.is_dir() or p.suffix.lower() == ".zip"):
            e["release"] = _pkg_release(p)
        out.append(e)
    return {"sub": sub, "entries": out}


def _pkg_release(p: Path) -> str | None:
    """System release of an upgrade package (folder or zip), from its description, its NMS file or its name."""
    from .pkgcheck import release_from
    from .tasks_swup import read_package
    try:
        pr = read_package(p).get("product") or {}
        if pr.get("release"):
            return pr["release"]
        if p.is_file() and zipfile.is_zipfile(p):          # a signed delivery: NMS_<id>.xml names the release
            with zipfile.ZipFile(p) as z:
                nms = next((n for n in z.namelist() if "/" not in n and n.upper().startswith("NMS_")), None)
                if nms:
                    return release_from(z.read(nms)[:4000].decode("latin-1", "replace"), p.name)
    except Exception:
        pass
    return release_from(p.name)


@router.get("/cell-radios")
@guard
def cell_radios(request: Request):
    """The radio units behind each cell and each sector (SectorEquipmentFunction), for pictures and labels:
    EUtranCellFDD/TDD.sectorCarrierRef -> SectorCarrier.sectorFunctionRef, NRCellDU.nRSectorCarrierRef ->
    NRSectorCarrier.sectorEquipmentFunctionRef, then the sector's RF branches -> FieldReplaceableUnit."""
    from . import nr
    node = S(request).node
    with node.index.lock:
        mos = dict(node.index.mos)
    sectors = {dn: nr.radio_units(mos, dn) for dn in mos if dn.rsplit(",", 1)[-1].startswith("SectorEquipmentFunction=")}
    cells: dict[str, list] = {}
    for dn, m in mos.items():
        last, a = dn.rsplit(",", 1)[-1], (m or {}).get("a") or {}
        if last.startswith(("EUtranCellFDD=", "EUtranCellTDD=")):
            ref, back = "sectorCarrierRef", "sectorFunctionRef"
        elif last.startswith("NRCellDU="):
            ref, back = "nRSectorCarrierRef", "sectorEquipmentFunctionRef"
        else:
            continue
        units, seen = [], set()
        for sc in nr._refs(a.get(ref)):
            for sef in nr._refs(((mos.get(sc) or {}).get("a") or {}).get(back)):
                for u in sectors.get(sef, []):
                    if u["dn"] not in seen:
                        seen.add(u["dn"])
                        units.append(u)
        cells[dn] = units
    return {"cells": cells, "sectors": sectors}


@router.get("/transfer/download")
@guard
def transfer_download(path: str):
    p = safe_path(path)
    if p.is_dir():
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for f in p.rglob("*"):
                if f.is_file():
                    z.write(f, f.relative_to(p))
        return Response(buf.getvalue(), media_type="application/zip",
                        headers={"Content-Disposition": f'attachment; filename="{p.name}.zip"'})
    return FileResponse(p, filename=p.name)


@router.post("/transfer/upload")
@guard
def transfer_upload(sub: str = "uploads", file: UploadFile = File(...), extract: bool = False):
    if not re.fullmatch(r"[A-Za-z0-9_./-]+", sub) or ".." in sub:
        raise HTTPException(400, "bad folder")
    folder = safe_path(sub)
    folder.mkdir(parents=True, exist_ok=True)
    name = os.path.basename(file.filename or "upload.bin")
    dest = safe_path(sub, name)
    with open(dest, "wb") as f:
        shutil.copyfileobj(file.file, f, length=1024 * 1024)
    extracted = None
    if extract and zipfile.is_zipfile(dest):
        target = safe_path(sub, Path(name).stem)
        target.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(dest) as z:
            safe = [m for m in z.namelist() if not m.startswith(("/", "\\")) and ".." not in Path(m).parts]
            z.extractall(target, members=safe)
        extracted = str(target.relative_to(troot()))
    return {"path": str(dest.relative_to(troot())), "size": dest.stat().st_size, "extracted": extracted}


@router.delete("/transfer")
@guard
def transfer_delete(path: str):
    p = safe_path(path)
    root = troot().resolve()
    if p == root or p.parent == root:
        raise HTTPException(400, "refusing to delete a top-level transfer folder")
    if p.is_dir():
        shutil.rmtree(p)
    else:
        p.unlink()
    return {"ok": True}


class UriBody(BaseModel):
    path: str


@router.post("/transfer/uri")
@guard
def transfer_uri(request: Request, body: UriBody):
    """sftp:// URI + password the node can use to reach a path of the transfer area."""
    p = safe_path(body.path)
    uri, pw = logsvc.sftp_uri(S(request).node.settings, str(p.relative_to(troot().resolve())))
    return {"uri": uri, "password": pw}


# =================================================================== PM
@router.get("/pm/status")
@guard
def pm_status(request: Request):
    st = S(request).pm
    r = db.one("SELECT COUNT(*) AS n, MIN(begin_ts) AS first, MAX(end_ts) AS last FROM pm_files")
    return {"status": st.status, "error": st.error, "last_sync": st.last_sync, **(r or {})}


@router.post("/pm/sync")
@guard
def pm_sync(request: Request):
    return S(request).pm.sync()


@router.get("/pm/catalog")
@guard
def pm_catalog():
    return pmsvc.catalog()


@router.get("/pm/objects")
@guard
def pm_objects(grp: str):
    return pmsvc.objects(grp)


@router.get("/pm/series")
@guard
def pm_series(counters: str = "", ldn: str | None = None, grp: str | None = None,
              t0: float | None = None, t1: float | None = None):
    t1 = t1 or time.time() + 3600
    t0 = t0 or t1 - 86400
    cs = [c for c in counters.split(",") if c]
    return pmsvc.series(cs, ldn, t0, t1, grp)


@router.get("/pm/latest")
@guard
def pm_latest(grp: str):
    return pmsvc.latest(grp)


@router.get("/pm/kpis")
def pm_kpis():
    return pmsvc.kpi_list()


@router.get("/pm/kpi/{kid}")
@guard
def pm_kpi(kid: str, t0: float | None = None, t1: float | None = None, per: str = "mo", ldn: str | None = None):
    t1 = t1 or time.time() + 3600
    t0 = t0 or t1 - 86400
    return pmsvc.kpi(kid, t0, t1, per, ldn)


@router.get("/pm/files")
@guard
def pm_files():
    return pmsvc.files()


# =================================================================== settings
@router.get("/settings")
@guard
def settings_get(request: Request):
    rt = S(request)
    user, pw = sftp_credentials()
    dev = manager().get(rt.id)
    return {**rt.settings.to_public(), "sftp_user": user, "device": manager().public(dev, True),
            "group": dev.get("group") or "", "monitor": dev.get("monitor", True)}


class SettingsBody(BaseModel):
    node: dict[str, Any] | None = None       # device connection (host, ports, username, password, name)
    group: str | None = None
    sftp_server_port: int | None = None
    sftp_server_host: str | None = None
    callback_host: str | None = None
    netconf_pool_size: int | None = None
    snapshot_keep: int | None = None
    auto_snapshot_minutes: int | None = None
    pm_poll_minutes: int | None = None
    pm_keep_days: int | None = None


@router.put("/settings")
@guard
def settings_put(request: Request, body: SettingsBody):
    """Device connection settings go to the device registry; the rest is manager-wide."""
    from .devices import CONN_KEYS, encrypt
    rt = S(request)
    m = manager()
    dev = m.get(rt.id)
    reconnect = False
    if body.node:
        for k, v in body.node.items():
            if k == "password":
                if v in (None, "", "********"):
                    continue
                dev["password_enc"] = encrypt(str(v))
                reconnect = True
            elif k == "name":
                dev["name"] = str(v).strip() or dev["host"]
                rt.settings.node.name = dev["name"]
            elif k == "username":
                if v != dev.get("username"):
                    dev["username"] = str(v)
                    reconnect = True
            elif k in CONN_KEYS:
                cur = dev.get(k)
                nv = str(v).strip() if k == "host" else int(v)
                if cur != nv:
                    dev[k] = nv
                    reconnect = True
    if body.group is not None:
        dev["group"] = body.group.strip()
    m.save()
    g = m.globals
    if body.sftp_server_host is not None:
        h = body.sftp_server_host.strip()
        if h:
            try:
                ipaddress.ip_address(h)
            except ValueError:
                raise HTTPException(400, f"SFTP server address: '{h}' is not an IP address")
            from .fileserver import host_addresses
            mine = [a["address"] for a in host_addresses()]
            if h not in ("0.0.0.0", "::") and mine and h not in mine:
                raise HTTPException(400, f"SFTP server address: {h} is not an address of this host ({', '.join(mine)})")
        body.sftp_server_host = h
    before = (g.sftp_server_port, g.sftp_server_host)
    for k in GLOBAL_KEYS:
        v = getattr(body, k, None)
        if v is not None:
            setattr(g, k, v)
    save_settings(g)
    m.apply_globals()
    if (g.sftp_server_port, g.sftp_server_host) != before and m.sftpd is not None and m.loop is not None:
        # listen on the new port / address; the old listener closes first
        asyncio.run_coroutine_threadsafe(m.sftpd.restart(g.sftp_server_port, g.sftp_server_host), m.loop).result(timeout=20)
    if reconnect:
        rt.restart_node()
    return {"ok": True, "reconnected": reconnect}


@router.get("/whoami")
def whoami(request: Request, user: str = Depends(current_user)):
    return {"user": user, "device": S(request).id}
