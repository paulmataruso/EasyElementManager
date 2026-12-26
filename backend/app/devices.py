"""Managed devices: registry, per-device runtimes and device-scoped authentication.

Every BBU the manager has been connected to is kept in DATA_DIR/devices.json. Its node
credentials are stored encrypted (Fernet, key in DATA_DIR/.devkey) so the background
services (NETCONF index, notifications, PM collection, snapshots) keep running for it.

Users log in *per device* with an account of that device: the credentials are checked
against the node itself (SSH/NETCONF authentication). A browser session can be logged in to
several devices at once; API calls name the device in the X-Device header (or ?device=).
"""
from __future__ import annotations

import asyncio
import copy
import ipaddress
import json
import logging
import os
import re
import shutil
import socket
import threading
import time
from dataclasses import asdict, fields
from pathlib import Path
from typing import Any

import paramiko
from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, HTTPException, Request, WebSocket
from pydantic import BaseModel

from . import db
from .config import DATA_DIR, NodeSettings, Settings, detect_callback_host, load_settings, sftp_credentials
from .node import EventHub, Node
from .notify import NotificationListener
from .pm import PmCollector
from .sftp_server import TRANSFER_ROOT, TRANSFER_SUBDIRS, current_root, device_root
from .ssh import ColiRunner, NodeSftp

log = logging.getLogger("devices")

REGISTRY = DATA_DIR / "devices.json"
DEVICES_DIR = DATA_DIR / "devices"
CONN_KEYS = ("host", "netconf_port", "cli_port", "coli_port", "sftp_port", "https_port")
SESSION_HOURS = 12


# ======================================================================= secrets
def _fernet() -> Fernet:
    p = DATA_DIR / ".devkey"
    if not p.exists():
        p.write_bytes(Fernet.generate_key())
        os.chmod(p, 0o600)
    return Fernet(p.read_bytes().strip())


def encrypt(s: str) -> str:
    return _fernet().encrypt(s.encode()).decode()


def decrypt(s: str | None) -> str:
    if not s:
        return ""
    try:
        return _fernet().decrypt(s.encode()).decode()
    except InvalidToken:
        return ""


def slug(host: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", host.strip())[:64] or "device"


# ======================================================================= node login check
class LoginFailed(Exception):
    pass


def verify_node_login(host: str, port: int, username: str, password: str, timeout: float = 12) -> dict:
    """Authenticate against the node's NETCONF/SSH server and read its <hello>.

    Returns {"capabilities": [...]} or raises LoginFailed with a deliberately generic message
    (so the endpoint cannot be used to map hosts/ports).
    """
    sock = None
    t = None
    try:
        sock = socket.create_connection((host, int(port)), timeout=timeout)
        t = paramiko.Transport(sock)
        t.banner_timeout = timeout
        t.auth_timeout = timeout
        t.start_client(timeout=timeout)
        t.auth_password(username, password)
        if not t.is_authenticated():
            raise LoginFailed("login failed")
        ch = t.open_session(timeout=timeout)
        ch.settimeout(timeout)
        ch.invoke_subsystem("netconf")
        buf = b""
        t0 = time.time()
        while b"]]>]]>" not in buf and time.time() - t0 < timeout and len(buf) < 2_000_000:
            chunk = ch.recv(65536)
            if not chunk:
                break
            buf += chunk
        caps = re.findall(r"<capability>\s*([^<]+?)\s*</capability>", buf.decode("utf-8", "replace"))
        ch.close()
        if not caps:
            raise LoginFailed("the device did not answer as a NETCONF server")
        if not any("ericsson" in c.lower() for c in caps):
            raise LoginFailed("the device is not an Ericsson RadioNode")
        return {"capabilities": caps}
    except paramiko.AuthenticationException:
        raise LoginFailed("invalid username or password")
    except LoginFailed:
        raise
    except Exception as e:
        log.info("login check to %s:%s failed: %s", host, port, e)
        raise LoginFailed("cannot reach the device's NETCONF service")
    finally:
        try:
            if t:
                t.close()
            elif sock:
                sock.close()
        except Exception:
            pass


# ======================================================================= runtime
class DeviceRuntime:
    """All live services of one managed device (what used to be the single app State)."""

    def __init__(self, mgr: "DeviceManager", dev: dict):
        self.mgr = mgr
        self.id = dev["id"]
        self.dir = DEVICES_DIR / self.id
        self.dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.dir / "app.db"
        self.troot = device_root(self.id)
        self.sftpd = mgr.sftpd
        self.settings = mgr.settings_for(dev)
        self.hub = EventHub()
        self.hub.loop = mgr.loop
        self._lock = threading.Lock()
        self._coli: ColiRunner | None = None
        self._sftp: NodeSftp | None = None
        self.started = False
        self._build()

    # context ---------------------------------------------------------------
    def bind(self) -> None:
        """Select this device's database and transfer folder for the current thread/task."""
        db.bind(self.db_path)
        current_root.set(self.troot)

    def _build(self) -> None:
        self.node = Node(self.settings, self.hub, data_dir=self.dir, bind=self.bind)
        self.node.device_id = self.id
        self.notify = NotificationListener(self.node)
        self.pm = PmCollector(self.node, self.sftp)

    # lifecycle -------------------------------------------------------------
    def start(self) -> None:
        if self.started:
            return
        self.started = True
        self.bind()
        node, notify, pmc = self.node, self.notify, self.pm
        node.start()

        def after_ready():
            node.ready.wait()
            if os.environ.get("BBU_LIGHT") == "1":
                return  # dev/test mode: no notification session, no PM polling
            notify.start()
            pmc.start()

        threading.Thread(target=after_ready, daemon=True, name=f"ready-{self.id}").start()
        log.info("device %s (%s) started", self.id, self.settings.node.host)

    def stop(self) -> None:
        self.notify.stop()
        self.pm.stop_flag.set()
        self.node.stop()
        with self._lock:
            for x in (self._coli, self._sftp):
                try:
                    if x:
                        x.close()
                except Exception:
                    pass
            self._coli = None
            self._sftp = None
        self.started = False

    def restart_node(self) -> None:
        self.stop()
        self.settings = self.mgr.settings_for(self.mgr.get(self.id))
        self._build()
        self.start()

    # helpers used by the API ------------------------------------------------
    def coli(self) -> ColiRunner:
        with self._lock:
            n = self.settings.node
            if self._coli is None or self._coli.host != n.host:
                self._coli = ColiRunner(n.host, n.coli_port, n.username, n.password)
            return self._coli

    def sftp(self) -> NodeSftp:
        with self._lock:
            n = self.settings.node
            if self._sftp is None or self._sftp.host != n.host:
                self._sftp = NodeSftp(n.host, n.sftp_port, n.username, n.password)
            return self._sftp

    def moshell_env(self) -> dict:
        home = DATA_DIR / "moshell_home"
        home.mkdir(parents=True, exist_ok=True)
        env = {k: v for k, v in os.environ.items() if k not in ("PYTHONPATH",)}
        env.update({"HOME": str(home), "TERM": "xterm-256color", "USER": "root", "LOGNAME": "root",
                    "PATH": f"{Path(self.settings.moshell_path).parent}:" + env.get("PATH", "/usr/bin:/bin")})
        return env

    def moshell_uv(self) -> str:
        n = self.settings.node
        user, pw = sftp_credentials()
        from .logs import callback_host
        cb = callback_host(self.settings)
        uv = {
            "username": n.username, "password": n.password,
            "secure_shell": "1", "secure_ftp": "1",
            # log export (lg* commands) through the embedded SFTP server
            "export_method": "2", "export_server": cb, "export_port": str(self.settings.sftp_server_port),
            "export_username": user, "export_password": pw, "export_dir": f"/{self.id}/misc", "smart_export": "0",
        }
        return ",".join(f"{k}={v}" for k, v in uv.items())

    # summary for the landing page ---------------------------------------------
    def state(self) -> dict:
        node = self.node
        pool = node.pool
        session = bool(pool and pool._sessions and any(s["m"] is not None for s in pool._sessions))
        if not self.started:
            st = "idle"
        elif node.init_error:
            st = "error"
        elif node.ready.is_set() and (session or (pool and not pool.last_error)):
            st = "online"
        elif node.ready.is_set():
            st = "degraded"
        else:
            st = "connecting"
        return {"state": st, "error": node.init_error or (pool.last_error if pool else None),
                "index_ts": node.index.ts, "mos": len(node.index.mos)}

    def facts(self) -> dict:
        """Identity facts derived from the MO index (stored in the registry for offline display)."""
        mos = self.node.index.mos
        if not mos:
            return {}
        out: dict[str, Any] = {}
        me = (mos.get("ManagedElement=1") or {}).get("a", {})
        out["site"] = me.get("siteLocation") or None
        out["label"] = me.get("userLabel") or None
        out["node_type"] = me.get("managedElementType") or None
        out["release"] = me.get("release") or None
        out["model_version"] = self.node.mom.version if self.node.mom else None
        for dn, v in mos.items():
            q = v.get("q") or ""
            a = v.get("a") or {}
            if q.endswith(":FieldReplaceableUnit"):
                pdata = a.get("productData") or {}
                name = (pdata.get("productName") or "") if isinstance(pdata, dict) else ""
                if "baseband" in name.lower() and "product" not in out:
                    out["product"] = name
                    out["serial"] = pdata.get("serialNumber")
            elif q.endswith(":SwVersion") and a.get("administrativeData"):
                ad = a["administrativeData"] if isinstance(a["administrativeData"], dict) else {}
                out.setdefault("sw", f"{ad.get('productNumber', '')} {ad.get('productRevision', '')}".strip())
        cells = [dn for dn, v in mos.items()
                 if (v.get("q") or "").split(":")[-1] in ("EUtranCellFDD", "EUtranCellTDD", "NRCellDU")]
        out["cells"] = len(cells)
        out["rats"] = sorted({("NR" if "NRCell" in dn else "LTE") for dn in cells})
        return out


# ======================================================================= manager
class DeviceManager:
    def __init__(self, sftpd, loop: asyncio.AbstractEventLoop | None = None):
        self.sftpd = sftpd
        self.loop = loop
        self.globals: Settings = load_settings()
        self._lock = threading.RLock()
        self.devices: dict[str, dict] = {}
        self.runtimes: dict[str, DeviceRuntime] = {}
        self._load()

    # registry ------------------------------------------------------------------
    def _load(self) -> None:
        if REGISTRY.exists():
            try:
                data = json.loads(REGISTRY.read_text())
                self.devices = {d["id"]: d for d in data.get("devices", [])}
            except Exception as e:
                log.error("cannot read %s: %s", REGISTRY, e)
        if not self.devices:
            self._migrate_single_node()

    def save(self) -> None:
        with self._lock:
            tmp = REGISTRY.with_suffix(".tmp")
            tmp.write_text(json.dumps({"devices": list(self.devices.values())}, indent=1))
            os.chmod(tmp, 0o600)
            tmp.replace(REGISTRY)

    def get(self, did: str) -> dict:
        d = self.devices.get(did)
        if not d:
            raise HTTPException(404, "unknown device")
        return d

    def settings_for(self, dev: dict) -> Settings:
        s = copy.deepcopy(self.globals)
        n = NodeSettings()
        n.name = dev.get("name") or dev["host"]
        for k in CONN_KEYS:
            if dev.get(k) not in (None, ""):
                setattr(n, k, type(getattr(n, k))(dev[k]))
        n.username = dev.get("username") or ""
        n.password = decrypt(dev.get("password_enc"))
        s.node = n
        s.device_id = dev["id"]
        return s

    def _migrate_single_node(self) -> None:
        """First start after the multi-device upgrade: turn the configured node into device #1
        and move its existing history (journal, events, PM, snapshots, transfers) under it."""
        n = self.globals.node
        if not n.host:
            return
        did = slug(n.host)
        dev = {"id": did, "name": n.name or n.host, "host": n.host, "group": "",
               **{k: getattr(n, k) for k in CONN_KEYS if k != "host"},
               "username": n.username, "password_enc": encrypt(n.password) if n.password else "",
               "added": time.time(), "last_login": None, "last_user": n.username, "monitor": True, "facts": {}}
        ddir = DEVICES_DIR / did
        ddir.mkdir(parents=True, exist_ok=True)
        moved = []
        for suffix in ("", "-wal", "-shm"):
            src = DATA_DIR / f"app.db{suffix}"
            if src.exists() and not (ddir / src.name).exists():
                shutil.move(str(src), str(ddir / src.name))
                moved.append(src.name)
        hostdir = slug(n.host)
        for kind in ("snapshots", "pm"):
            src = DATA_DIR / kind / hostdir
            if src.is_dir() and not (ddir / kind).exists():
                shutil.move(str(src), str(ddir / kind))
                moved.append(f"{kind}/{hostdir}")
        troot = TRANSFER_ROOT / did
        troot.mkdir(parents=True, exist_ok=True)
        for sub in TRANSFER_SUBDIRS:
            src = TRANSFER_ROOT / sub
            if src.is_dir():
                dst = troot / sub
                if dst.exists() and not any(dst.iterdir()):
                    dst.rmdir()
                if not dst.exists():
                    shutil.move(str(src), str(dst))
                    moved.append(f"transfer/{sub}")
        self.devices[did] = dev
        self.save()
        log.info("migrated single-node data to device %s: %s", did, ", ".join(moved) or "nothing to move")

    # runtimes -------------------------------------------------------------------
    def runtime(self, did: str, start: bool = True) -> DeviceRuntime:
        with self._lock:
            rt = self.runtimes.get(did)
            if rt is None:
                rt = DeviceRuntime(self, self.get(did))
                self.runtimes[did] = rt
            if start and not rt.started and self.devices[did].get("password_enc"):
                rt.start()
            return rt

    def start_all(self) -> None:
        for did, d in list(self.devices.items()):
            if d.get("monitor", True) and d.get("password_enc"):
                try:
                    self.runtime(did)
                except Exception as e:
                    log.warning("cannot start device %s: %s", did, e)

    def stop_all(self) -> None:
        for rt in list(self.runtimes.values()):
            try:
                rt.stop()
            except Exception:
                pass

    def apply_globals(self) -> None:
        """Push manager-wide settings changes into every runtime's settings object."""
        for rt in self.runtimes.values():
            for f in fields(Settings):
                if f.name not in ("node", "device_id"):
                    setattr(rt.settings, f.name, getattr(self.globals, f.name))

    def refresh_facts(self) -> None:
        changed = False
        for did, rt in list(self.runtimes.items()):
            try:
                f = rt.facts()
            except Exception:
                continue
            if f and self.devices.get(did, {}).get("facts") != f:
                self.devices[did]["facts"] = f
                changed = True
            if rt.state()["state"] == "online" and time.time() - (self.devices[did].get("last_seen") or 0) > 300:
                self.devices[did]["last_seen"] = time.time()
                changed = True
        if changed:
            self.save()

    def public(self, dev: dict, authorized: bool) -> dict:
        rt = self.runtimes.get(dev["id"])
        st = rt.state() if rt else {"state": "idle", "error": None}
        out = {k: dev.get(k) for k in ("id", "name", "host", "group", "added", "last_login", "last_user",
                                       "last_seen", "monitor")}
        out["facts"] = dev.get("facts") or {}
        out["state"] = st["state"]
        out["authorized"] = authorized
        out["has_credentials"] = bool(dev.get("password_enc"))
        if authorized:
            out["ports"] = {k: dev.get(k) for k in CONN_KEYS if k != "host"}
            out["error"] = st.get("error")
        return out


MGR: DeviceManager | None = None


def manager() -> DeviceManager:
    if MGR is None:
        raise HTTPException(503, "starting up")
    return MGR


# ======================================================================= sessions
_failures: dict[str, list[float]] = {}


def _session_devices(session) -> dict:
    devs = session.get("devices") or {}
    now = time.time()
    return {k: v for k, v in devs.items() if now - float(v.get("t", 0)) < SESSION_HOURS * 3600}


def authorized_user(session, did: str | None) -> str | None:
    if not did:
        return None
    v = _session_devices(session).get(did)
    return v.get("user") if v else None


def _device_id_of(request) -> str | None:
    return request.headers.get("x-device") or request.query_params.get("device")


async def device_ctx(request: Request) -> DeviceRuntime:
    """Router dependency: resolve the device of the request, check the session, bind its storage.

    Must be async so the context variables it sets are inherited by the worker thread that
    runs the (sync) endpoint.
    """
    did = _device_id_of(request)
    if not did:
        raise HTTPException(400, "no device selected")
    user = authorized_user(request.session, did)
    if not user:
        raise HTTPException(401, "not logged in to this device")
    rt = manager().runtime(did)
    rt.bind()
    request.state.rt = rt
    request.state.user = user
    return rt


def current_user(request: Request) -> str:
    u = getattr(request.state, "user", None) or authorized_user(request.session, _device_id_of(request))
    if not u:
        raise HTTPException(401, "not logged in to this device")
    return u


def ws_device(ws: WebSocket) -> tuple[DeviceRuntime, str] | None:
    """Websocket variant of device_ctx (device in ?device=)."""
    did = ws.query_params.get("device")
    try:
        user = authorized_user(ws.session, did)
    except Exception:
        user = None
    if not user or MGR is None or did not in MGR.devices:
        return None
    rt = MGR.runtime(did)
    rt.bind()
    return rt, user


def _rate_check(request: Request) -> str:
    ip = request.client.host if request.client else "?"
    now = time.time()
    fails = [t for t in _failures.get(ip, []) if now - t < 300]
    _failures[ip] = fails
    if len(fails) >= 8:
        raise HTTPException(429, "too many failed logins, wait a few minutes")
    return ip


def _fail(ip: str) -> None:
    _failures.setdefault(ip, []).append(time.time())


def _grant(request: Request, did: str, user: str) -> None:
    devs = _session_devices(request.session)
    devs[did] = {"user": user, "t": time.time()}
    request.session["devices"] = devs
    request.session["last"] = did


# ======================================================================= public router
router = APIRouter(prefix="/api")


@router.get("/auth/me")
def me(request: Request):
    devs = _session_devices(request.session)
    return {"devices": {k: v.get("user") for k, v in devs.items()}, "last": request.session.get("last")}


@router.post("/auth/logout")
def logout_all(request: Request):
    request.session.clear()
    return {"ok": True}


@router.get("/devices")
def devices_list(request: Request):
    m = manager()
    devs = _session_devices(request.session)
    out = [m.public(d, d["id"] in devs) for d in m.devices.values()]
    out.sort(key=lambda d: ((d.get("group") or "").lower(), (d.get("name") or "").lower()))
    return out


class LoginBody(BaseModel):
    username: str
    password: str


class AddBody(BaseModel):
    host: str
    username: str
    password: str
    name: str | None = None
    group: str | None = None
    netconf_port: int | None = None
    cli_port: int | None = None
    coli_port: int | None = None
    sftp_port: int | None = None
    https_port: int | None = None


def _check_host(host: str) -> str:
    host = host.strip()
    try:
        ipaddress.ip_address(host)
        return host
    except ValueError:
        pass
    if not re.fullmatch(r"[A-Za-z0-9]([A-Za-z0-9-]{0,62})(\.[A-Za-z0-9-]{1,63})*", host):
        raise HTTPException(400, "enter an IP address or host name")
    return host


def _store_credentials(m: DeviceManager, dev: dict, username: str, password: str) -> bool:
    """Keep the device's stored service credentials in step with a successful login.

    The stored account is replaced only when none is stored or the stored one no longer
    works (so two users with different accounts do not keep restarting the services)."""
    stored_user = dev.get("username")
    stored_pw = decrypt(dev.get("password_enc"))
    if stored_user == username and stored_pw == password:
        return False
    rt = m.runtimes.get(dev["id"])
    broken = not stored_pw or (rt is not None and rt.state()["state"] == "error")
    if not broken:
        return False
    dev["username"] = username
    dev["password_enc"] = encrypt(password)
    return True


@router.post("/devices/{did}/login")
def device_login(request: Request, did: str, body: LoginBody):
    m = manager()
    dev = m.get(did)
    ip = _rate_check(request)
    try:
        verify_node_login(dev["host"], int(dev.get("netconf_port") or 830), body.username, body.password)
    except LoginFailed as e:
        _fail(ip)
        raise HTTPException(401, str(e))
    changed = _store_credentials(m, dev, body.username, body.password)
    dev["last_login"] = time.time()
    dev["last_user"] = body.username
    m.save()
    rt = m.runtimes.get(did)
    if changed and rt is not None:
        threading.Thread(target=rt.restart_node, daemon=True).start()
    else:
        m.runtime(did)
    _grant(request, did, body.username)
    return {"ok": True, "device": m.public(dev, True)}


@router.post("/devices/{did}/logout")
def device_logout(request: Request, did: str):
    devs = _session_devices(request.session)
    devs.pop(did, None)
    request.session["devices"] = devs
    return {"ok": True}


@router.post("/devices")
def device_add(request: Request, body: AddBody):
    m = manager()
    host = _check_host(body.host)
    ip = _rate_check(request)
    existing = next((d for d in m.devices.values() if d["host"] == host), None)
    port = int(body.netconf_port or (existing or {}).get("netconf_port") or 830)
    try:
        verify_node_login(host, port, body.username, body.password)
    except LoginFailed as e:
        _fail(ip)
        raise HTTPException(401, str(e))
    if existing:
        dev = existing
        _store_credentials(m, dev, body.username, body.password)
    else:
        did = slug(host)
        while did in m.devices:
            did += "_"
        defaults = NodeSettings()
        dev = {"id": did, "host": host, "name": (body.name or "").strip() or host, "group": (body.group or "").strip(),
               "username": body.username, "password_enc": encrypt(body.password), "added": time.time(),
               "monitor": True, "facts": {}}
        for k in CONN_KEYS:
            if k != "host":
                dev[k] = getattr(body, k) or getattr(defaults, k)
        m.devices[did] = dev
    dev["last_login"] = time.time()
    dev["last_user"] = body.username
    m.save()
    m.runtime(dev["id"])
    _grant(request, dev["id"], body.username)
    return {"ok": True, "device": m.public(dev, True)}


class PatchBody(BaseModel):
    name: str | None = None
    group: str | None = None
    monitor: bool | None = None
    host: str | None = None
    netconf_port: int | None = None
    cli_port: int | None = None
    coli_port: int | None = None
    sftp_port: int | None = None
    https_port: int | None = None
    username: str | None = None
    password: str | None = None


@router.patch("/devices/{did}")
def device_patch(request: Request, did: str, body: PatchBody):
    m = manager()
    dev = m.get(did)
    if not authorized_user(request.session, did):
        raise HTTPException(401, "log in to this device first")
    reconnect = False
    for k in ("name", "group"):
        v = getattr(body, k)
        if v is not None:
            dev[k] = v.strip()
    if body.host is not None and body.host.strip() != dev["host"]:
        dev["host"] = _check_host(body.host)
        reconnect = True
    for k in CONN_KEYS:
        if k == "host":
            continue
        v = getattr(body, k)
        if v is not None and int(v) != int(dev.get(k) or 0):
            dev[k] = int(v)
            reconnect = True
    if body.username is not None and body.username != dev.get("username"):
        dev["username"] = body.username
        reconnect = True
    if body.password not in (None, "", "********"):
        dev["password_enc"] = encrypt(body.password)
        reconnect = True
    if body.monitor is not None:
        dev["monitor"] = bool(body.monitor)
    m.save()
    rt = m.runtimes.get(did)
    if rt is not None:
        rt.settings.node.name = dev.get("name") or dev["host"]
        if reconnect:
            threading.Thread(target=rt.restart_node, daemon=True).start()
        elif body.monitor is False:
            rt.stop()
    if body.monitor and (rt is None or not rt.started):
        m.runtime(did)
    return {"ok": True, "reconnected": reconnect, "device": m.public(dev, True)}


@router.delete("/devices/{did}")
def device_delete(request: Request, did: str, purge: bool = False):
    m = manager()
    m.get(did)
    if not authorized_user(request.session, did):
        raise HTTPException(401, "log in to this device first")
    rt = m.runtimes.pop(did, None)
    if rt:
        rt.stop()
    m.devices.pop(did, None)
    m.save()
    if purge:
        shutil.rmtree(DEVICES_DIR / did, ignore_errors=True)
        shutil.rmtree(TRANSFER_ROOT / did, ignore_errors=True)
    devs = _session_devices(request.session)
    devs.pop(did, None)
    request.session["devices"] = devs
    return {"ok": True, "purged": purge}


def facts_loop(stop: threading.Event) -> None:
    while not stop.wait(30):
        try:
            if MGR:
                MGR.refresh_facts()
        except Exception as e:
            log.debug("facts refresh failed: %s", e)


__all__ = ["DeviceManager", "DeviceRuntime", "router", "device_ctx", "current_user", "ws_device", "manager",
           "asdict"]
