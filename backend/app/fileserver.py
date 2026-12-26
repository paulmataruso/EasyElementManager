"""File server: this manager's embedded SFTP server, seen from the node's side.

The node pulls software (upgrade packages, and radio software it loads on demand) from the URI of each
UpgradePackage, falling back to SwM.defaultUri, and pushes logs, backups and ESI to the URIs given in actions. This
module reports the server (address, port, login, host key, recent activity, disk), the node's software paths and
whether they point here, and points them here through the journal (so the change can be undone).
"""

import ipaddress
import logging
import os
import secrets
import shutil
import time
import zipfile
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel

from . import logs as logsvc
from . import pkgcheck
from .api import guard, S
from .config import DATA_DIR, sftp_credentials
from .devices import current_user, device_ctx
from .sftp_server import TRANSFER_ROOT, safe_path, troot

log = logging.getLogger("fileserver")
router = APIRouter(prefix="/api/fileserver", dependencies=[Depends(device_ctx)])

SWM = "ManagedElement=1,SystemFunctions=1,SwM=1"
_fp_cache: dict[str, str] = {}


def host_addresses() -> list[dict]:
    """IPv4 addresses of this host (the container uses host networking), for the listen-address choice.

    Read from the kernel (SIOCGIFADDR / SIOCGIFNETMASK per interface): the image has no `ip` tool. One address per
    interface (the primary one); container bridges and loopback are left out."""
    import fcntl
    import socket
    import struct
    out = []
    try:
        names = [n for _, n in socket.if_nameindex()]
    except OSError:
        return out
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        for iface in names:
            if iface == "lo" or iface.startswith(("docker", "br-", "veth")):
                continue
            req = struct.pack("256s", iface.encode()[:15])
            try:
                addr = socket.inet_ntoa(fcntl.ioctl(s.fileno(), 0x8915, req)[20:24])      # SIOCGIFADDR
            except OSError:
                continue                                                               # no IPv4 address
            try:
                mask = socket.inet_ntoa(fcntl.ioctl(s.fileno(), 0x891B, req)[20:24])  # SIOCGIFNETMASK
                plen = ipaddress.IPv4Network(f"0.0.0.0/{mask}").prefixlen
            except (OSError, ValueError):
                plen = 32
            out.append({"address": addr, "interface": iface, "prefix": f"{addr}/{plen}"})
    return out


def host_key_fingerprint() -> str | None:
    p = DATA_DIR / "sftp_host_rsa"
    if not p.exists():
        return None
    key = str(p.stat().st_mtime)
    if key not in _fp_cache:
        try:
            import asyncssh
            _fp_cache.clear()
            _fp_cache[key] = asyncssh.read_private_key(str(p)).get_fingerprint("sha256")
        except Exception:
            return None
    return _fp_cache[key]


def _folder_stats(path) -> dict:
    files = size = 0
    dirs = sum(1 for p in path.iterdir() if p.is_dir()) if path.is_dir() else 0
    t0 = time.time()
    if path.exists():
        for f in path.rglob("*"):
            if f.is_file():
                files += 1
                size += f.stat().st_size
            if time.time() - t0 > 2:
                break
    return {"exists": path.exists(), "files": files, "size": size, "dirs": dirs}


def up_folder(up_id: str) -> str:
    """Transfer-area folder (relative to the device's folder) that holds an upgrade package's files."""
    return "upgrade/" + up_id.replace("/", "_")


def _uri_status(value: str | None, here_prefix: str, host: str) -> str:
    if not value:
        return "unset"
    if value.startswith(here_prefix):
        return "here"
    try:
        h = urlsplit(value).hostname or ""
        if h == host:
            return "here-other-path"
        ip = ipaddress.ip_address(h)
        if any(ip in ipaddress.ip_network(n) for n in ("192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24")):
            return "placeholder"
    except ValueError:
        pass
    return "elsewhere"


def _read_paths(node) -> tuple[dict, list[dict]]:
    res = node.multi_get([("SystemFunctions,SwM", ["defaultUri", "fallbackTimer", "timeRemainingBeforeFallback"]),
                          ("SystemFunctions,SwM,UpgradePackage", ["uri", "state", "administrativeData", "created"])])
    swm = (res.get("SystemFunctions,SwM") or [{}])[0]
    return swm, res.get("SystemFunctions,SwM,UpgradePackage") or []


def _plan(rt) -> list[dict]:
    """One row per software path: what it is now, what pointing it here would set."""
    s = rt.settings
    user, _ = sftp_credentials()
    host = logsvc.callback_host(s)
    prefix = f"sftp://{user}@{host}:{s.sftp_server_port}/"
    swm, ups = _read_paths(rt.node)
    rows = []
    want, _ = logsvc.sftp_uri(s, "upgrade")
    cur = (swm.get("attributes") or {}).get("defaultUri")
    rows.append({"dn": swm.get("dn") or SWM, "kind": "default", "attr": "defaultUri", "label": "Default software location",
                 "value": cur, "status": _uri_status(cur, prefix, host), "target": want, "folder": "upgrade",
                 "folder_stats": _folder_stats(safe_path("upgrade"))})
    for up in ups:
        a = up.get("attributes") or {}
        upid = up["dn"].rsplit("UpgradePackage=", 1)[-1]
        folder = up_folder(upid)
        want, _ = logsvc.sftp_uri(s, folder)
        adm = a.get("administrativeData")
        adm = adm[0] if isinstance(adm, list) and adm else (adm or {})
        rows.append({"dn": up["dn"], "kind": "package", "attr": "uri", "label": f"Upgrade package {upid}",
                     "id": upid, "state": a.get("state"), "product": adm.get("productName"),
                     "revision": adm.get("productRevision"), "description": adm.get("description"),
                     "value": a.get("uri"), "status": _uri_status(a.get("uri"), prefix, host), "target": want,
                     "folder": folder, "folder_stats": _folder_stats(safe_path(folder))})
    return rows


@router.get("")
@guard
def fileserver(request: Request):
    rt = S(request)
    srv = rt.sftpd.info()
    user, _ = sftp_credentials()
    s = rt.settings
    try:
        du = shutil.disk_usage(TRANSFER_ROOT)
        disk = {"total": du.total, "free": du.free, "used": du.used}
    except OSError:
        disk = None
    paths, paths_error = [], None
    try:
        paths = _plan(rt)
    except Exception as e:  # the node may be unreachable: the server part still matters
        paths_error = str(e)
    alarms = []
    try:
        from .api import ALARM_PATH
        for r in rt.node.multi_get([(ALARM_PATH, None)]).get(ALARM_PATH, []):
            a = r["attributes"]
            src, sp = a.get("source") or "", a.get("specificProblem") or ""
            if "SwM=" in src or "File Server" in sp:
                alarms.append({"dn": r["dn"], "severity": a.get("activeSeverity"), "problem": sp, "source": src,
                               "text": a.get("additionalText"), "time": a.get("lastEventTime") or a.get("eventTime")})
    except Exception:
        pass
    return {
        "server": {**srv, "configured_host": s.sftp_server_host, "configured_port": s.sftp_server_port,
                   "address_for_node": logsvc.callback_host(s), "callback_host": s.callback_host,
                   "user": user, "host_key": host_key_fingerprint()},
        "addresses": host_addresses(),
        "disk": disk,
        "transfer": _folder_stats(troot()),
        "paths": paths, "paths_error": paths_error,
        "alarms": alarms,
        "simulation": rt.node.sim is not None,
    }


@router.get("/login")
@guard
def fileserver_login(request: Request):
    """The SFTP login, for copying into another client (e.g. to upload a package with scp/sftp)."""
    user, pw = sftp_credentials()
    return {"user": user, "password": pw}


class PointBody(BaseModel):
    dns: list[str] | None = None     # which paths; None = every path that does not point here yet
    dry: bool = True                 # True: rehearse (preview only)
    comment: str | None = None


@router.post("/point")
@guard
def fileserver_point(request: Request, body: PointBody, user: str = Depends(current_user)):
    """Point the node's software paths at this server: SwM.defaultUri and each UpgradePackage's uri + password."""
    rt = S(request)
    _, pw = sftp_credentials()
    rows = [r for r in _plan(rt) if (r["dn"] in body.dns if body.dns else r["status"] != "here")]
    if not rows:
        return {"changes": [], "message": "Every software path already points at this server."}
    changes = []
    for r in rows:
        attrs = {r["attr"]: r["target"]}
        if r["kind"] == "package":
            attrs["password"] = {"password": pw, "cleartext": True}
        changes.append({"op": "set", "dn": r["dn"], "attrs": attrs})
    summary = [{"dn": r["dn"], "label": r["label"], "from": r["value"], "to": r["target"],
                "password": r["kind"] == "package"} for r in rows]
    if body.dry:
        prev = rt.node.preview(changes)
        return {"changes": summary, "preview": prev}
    for r in rows:
        safe_path(r["folder"]).mkdir(parents=True, exist_ok=True)
    res = rt.node.apply_changes(changes, user, body.comment or "Software paths to this manager's file server")
    return {"changes": summary, **(res if isinstance(res, dict) else {"result": res})}


# ======================================================================= upgrade packages
# Release, format, md5 and hardware checks (pkgcheck.py); adding a package runs as a job and only a package that
# passes is unpacked where the node can see it.
def _pkg_ctx(rt):
    from .tasks import Ctx
    from .tasks_swup import previous
    units = pkgcheck.node_units(rt.node)
    try:
        run = previous(Ctx(rt, live=False))
    except Exception:            # node not connected yet: no running software known
        run = {"key": None, "text": None}
    base = pkgcheck.baseline_desc(rt.troot, run["key"])
    return units, run, base, pkgcheck.Md5Cache(rt.dir / "pkgcheck.json")


def _pkg_key(number: str | None, revision: str | None) -> tuple | None:
    from .tasks_swup import _key
    return _key({"number": number, "revision": revision}) if number and revision else None


@router.get("/packages")
@guard
def packages(request: Request):
    """The upgrade packages on this server (folders and zips in upgrade/) with release and check verdicts."""
    rt = S(request)
    units, run, base, cache = _pkg_ctx(rt)
    on_node: dict = {}
    for dn, mo in list((getattr(rt.node.index, "mos", None) or {}).items()):
        if dn.startswith(SWM + ",UpgradePackage=") and str(mo.get("q") or "").endswith("UpgradePackage"):
            ad = (mo.get("a") or {}).get("administrativeData") or {}
            ad = (ad[0] if ad else {}) if isinstance(ad, list) else ad
            k = _pkg_key(ad.get("productNumber"), ad.get("productRevision"))
            if k:
                on_node[k] = {"dn": dn, "id": dn.rsplit("=", 1)[-1], "state": (mo.get("a") or {}).get("state")}
    folder = rt.troot / pkgcheck.SUB
    entries = sorted(folder.iterdir(), key=lambda e: e.name.lower()) if folder.is_dir() else []
    dirs = {e.name for e in entries if e.is_dir()}
    out = []
    for e in entries:
        if e.name.startswith(".") or not (e.is_dir() or (e.is_file() and e.suffix.lower() == ".zip")):
            continue
        d = pkgcheck.describe(e, units, base, cache)
        k = _pkg_key(d.get("number"), d.get("revision"))
        d.update(path=f"{pkgcheck.SUB}/{e.name}", mtime=e.stat().st_mtime,
                 running=bool(k and run.get("key") and k == run["key"]), on_node=on_node.get(k))
        if d["kind"] == "zip" and k:
            f = pkgcheck.folder_name(*k)
            d["unpacked_as"] = f"{pkgcheck.SUB}/{f}" if f in dirs else None
        out.append(d)
    try:
        free = shutil.disk_usage(rt.troot).free
    except OSError:
        free = None
    return {"packages": out, "units": units, "running": run.get("text"),
            "baseline": f"{pkgcheck.SUB}/{pkgcheck.folder_name(*run['key'])}" if base is not None else None,
            "jobs": pkgcheck.recent_jobs(rt.id), "free": free}


@router.post("/packages")
@guard
def package_upload(request: Request, file: UploadFile = File(...), user: str = Depends(current_user)):
    """Add a package from an upload (the zip as Ericsson delivers it, plain or signed). Returns the job."""
    rt = S(request)
    name = os.path.basename(file.filename or "package.zip")
    if not name.lower().endswith(".zip"):
        raise HTTPException(400, "Upload the package as delivered: a .zip file (join split .zip.001/.002 parts first).")
    work = rt.dir / "incoming"
    work.mkdir(parents=True, exist_ok=True)
    tmp = work / f"upload-{secrets.token_hex(4)}.zip"
    with open(tmp, "wb") as f:
        shutil.copyfileobj(file.file, f, 1 << 20)
    if not zipfile.is_zipfile(tmp):
        tmp.unlink()
        raise HTTPException(400, f"{name} is not a zip file.")
    units, run, base, cache = _pkg_ctx(rt)
    j = pkgcheck.start_add(rt.id, tmp, rt.troot, work, units, base, cache, user, delete_source=True, label=name)
    return {"job": pkgcheck.job_view(j["id"])}


class PkgPath(BaseModel):
    path: str


def _pkg_path(rt, path: str):
    if not path.startswith(pkgcheck.SUB + "/") or path.count("/") != 1 or ".." in path:
        raise HTTPException(400, "choose a package in upgrade/")
    p = safe_path(path)
    if not p.exists():
        raise HTTPException(404, f"{path} is not there any more")
    return p


@router.post("/packages/unpack")
@guard
def package_unpack(request: Request, body: PkgPath, user: str = Depends(current_user)):
    """Check and unpack a zip that is already in upgrade/ (e.g. copied there over SFTP). The zip is kept."""
    rt = S(request)
    p = _pkg_path(rt, body.path)
    if not (p.is_file() and zipfile.is_zipfile(p)):
        raise HTTPException(400, f"{body.path} is not a zip")
    units, run, base, cache = _pkg_ctx(rt)
    work = rt.dir / "incoming"
    work.mkdir(parents=True, exist_ok=True)
    j = pkgcheck.start_add(rt.id, p, rt.troot, work, units, base, cache, user, delete_source=False, label=p.name)
    return {"job": pkgcheck.job_view(j["id"])}


@router.post("/packages/verify")
@guard
def package_verify(request: Request, body: PkgPath, user: str = Depends(current_user)):
    """Check every file of a package folder against the md5sum in its description."""
    rt = S(request)
    p = _pkg_path(rt, body.path)
    if not p.is_dir():
        raise HTTPException(400, f"{body.path} is not a package folder")
    j = pkgcheck.start_verify(rt.id, p, pkgcheck.Md5Cache(rt.dir / "pkgcheck.json"), user)
    return {"job": pkgcheck.job_view(j["id"])}


@router.get("/packages/jobs/{jid}")
@guard
def package_job(request: Request, jid: str):
    rt = S(request)
    j = pkgcheck.job_view(jid)
    if not j or j["device"] != rt.id:
        raise HTTPException(404, "no such job")
    return j
