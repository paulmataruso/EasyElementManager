"""Embedded SFTP server.

RadioNodes do not serve their logs/backups: they *push* them to an SFTP server
given in an action URI (Log.export, BrmBackup.export, LogM.exportEsi ...), and they
*pull* files from one for imports (BrmBackupManager.importBackup,
SwM.createUpgradePackage ...). This module provides that server inside the app.
"""
from __future__ import annotations

import asyncio
import collections
import logging
import os
import contextvars
import time
from pathlib import Path

import asyncssh

from .config import DATA_DIR, sftp_credentials

log = logging.getLogger("sftpd")

TRANSFER_ROOT = DATA_DIR / "transfer"          # what the embedded SFTP server serves
TRANSFER_ROOT.mkdir(parents=True, exist_ok=True)
TRANSFER_SUBDIRS = ("logs", "backups", "esi", "upgrade", "uploads", "misc", "captures")

# every device has its own folder below TRANSFER_ROOT; this selects it for the current context
current_root: contextvars.ContextVar[Path | None] = contextvars.ContextVar("transfer_root", default=None)


def device_root(device_id: str) -> Path:
    r = TRANSFER_ROOT / device_id
    for sub in TRANSFER_SUBDIRS:
        (r / sub).mkdir(parents=True, exist_ok=True)
    return r


def troot() -> Path:
    r = current_root.get()
    if r is None:
        raise RuntimeError("no device transfer folder bound to this context")
    return r


class _Server(asyncssh.SSHServer):
    def __init__(self, owner: "SftpServer"):
        self.owner = owner

    def connection_made(self, conn):
        peer = conn.get_extra_info("peername")
        self.peer = peer[0] if peer else "?"
        self.owner.connections += 1
        self.owner.note(self.peer, "connect", "")
        log.info("SFTP connection from %s", peer)

    def begin_auth(self, username):
        self.user = username
        return True

    def password_auth_supported(self):
        return True

    def validate_password(self, username, password):
        user, pw = sftp_credentials()
        ok = username == user and password == pw
        self.owner.note(getattr(self, "peer", "?"), "login" if ok else "login refused", username)
        if not ok:
            log.warning("SFTP auth failed for %s", username)
        return ok

    def kbdint_auth_supported(self):
        return False


class _Sftp(asyncssh.SFTPServer):
    owner: "SftpServer | None" = None

    def __init__(self, chan):
        super().__init__(chan, chroot=str(TRANSFER_ROOT).encode())
        peer = chan.get_extra_info("peername")
        self._peer = peer[0] if peer else "?"

    def _missing(self, path) -> None:
        """A file the client asked for and this server does not have (e.g. the software the node looks for)."""
        if _Sftp.owner is not None:
            _Sftp.owner.note(self._peer, "not found", path.decode(errors="replace") if isinstance(path, bytes) else str(path))

    def open(self, path, pflags, attrs):
        try:
            f = super().open(path, pflags, attrs)
        except FileNotFoundError:
            self._missing(path)
            raise
        p = path.decode(errors="replace") if isinstance(path, bytes) else str(path)
        writing = bool(pflags & (asyncssh.FXF_WRITE | asyncssh.FXF_APPEND))   # SFTP open flags, not os.O_*
        if writing:
            log.info("SFTP receiving %s", path)
        if _Sftp.owner is not None:
            _Sftp.owner.note(self._peer, "upload to manager" if writing else "download from manager", p)
        return f

    def stat(self, path):
        try:
            return super().stat(path)
        except FileNotFoundError:
            self._missing(path)
            raise

    def lstat(self, path):
        try:
            return super().lstat(path)
        except FileNotFoundError:
            self._missing(path)
            raise


class SftpServer:
    def __init__(self, port: int, host: str = ""):
        self.port = port
        self.host = host or ""          # "" = every address
        self.server = None
        self.connections = 0
        self.error: str | None = None
        self.started: float | None = None
        self.recent: collections.deque = collections.deque(maxlen=300)   # (ts, peer, event, detail), newest last
        _Sftp.owner = self

    def note(self, peer: str, event: str, detail: str) -> None:
        self.recent.append((time.time(), peer, event, detail))

    def info(self) -> dict:
        return {"host": self.host, "port": self.port, "listening": self.server is not None, "error": self.error,
                "connections": self.connections, "started": self.started,
                "recent": [{"ts": t, "peer": p, "event": e, "detail": d} for t, p, e, d in reversed(self.recent)]}

    async def restart(self, port: int, host: str) -> None:
        """Listen on a new port / address (settings changed)."""
        await self.stop()
        self.port, self.host = port, host or ""
        await self.start()

    def host_key(self):
        p = DATA_DIR / "sftp_host_rsa"
        if not p.exists():
            key = asyncssh.generate_private_key("ssh-rsa", key_size=2048)
            key.write_private_key(str(p))
            os.chmod(p, 0o600)
        return asyncssh.read_private_key(str(p))

    async def start(self):
        try:
            all_kex = [a.decode() if isinstance(a, bytes) else a for a in asyncssh.kex.get_kex_algs()]
            self.server = await asyncssh.create_server(
                lambda: _Server(self), self.host or "", self.port,
                server_host_keys=[self.host_key()],
                sftp_factory=_Sftp, allow_scp=True,
                kex_algs=all_kex,
                encryption_algs=[a.decode() if isinstance(a, bytes) else a for a in asyncssh.encryption.get_encryption_algs()],
                mac_algs=[a.decode() if isinstance(a, bytes) else a for a in asyncssh.mac.get_mac_algs()],
                signature_algs=["rsa-sha2-256", "rsa-sha2-512", "ssh-rsa"],
                login_timeout=60, keepalive_interval=30,
            )
            self.error = None
            self.started = time.time()
            log.info("embedded SFTP server listening on %s port %d", self.host or "every address", self.port)
        except Exception as e:
            self.error = str(e)
            log.exception("cannot start SFTP server")

    async def stop(self):
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
            self.server = None


def safe_path(sub: str, name: str = "") -> Path:
    """Resolve a path under the current device's transfer folder, refusing traversal."""
    root = troot().resolve()
    p = (root / sub.lstrip("/") / name).resolve()
    if p != root and root not in p.parents:
        raise ValueError("path outside transfer area")
    return p
