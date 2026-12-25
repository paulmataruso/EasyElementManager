"""Embedded SFTP server.

RadioNodes do not serve their logs/backups: they *push* them to an SFTP server
given in an action URI (Log.export, BrmBackup.export, LogM.exportEsi ...), and they
*pull* files from one for imports (BrmBackupManager.importBackup,
SwM.createUpgradePackage ...). This module provides that server inside the app.
"""
from __future__ import annotations

import asyncio
import logging
import os
import contextvars
from pathlib import Path

import asyncssh

from .config import DATA_DIR, sftp_credentials

log = logging.getLogger("sftpd")

TRANSFER_ROOT = DATA_DIR / "transfer"          # what the embedded SFTP server serves
TRANSFER_ROOT.mkdir(parents=True, exist_ok=True)
TRANSFER_SUBDIRS = ("logs", "backups", "esi", "upgrade", "uploads", "misc")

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
        self.owner.connections += 1
        log.info("SFTP connection from %s", peer)

    def begin_auth(self, username):
        return True

    def password_auth_supported(self):
        return True

    def validate_password(self, username, password):
        user, pw = sftp_credentials()
        ok = username == user and password == pw
        if not ok:
            log.warning("SFTP auth failed for %s", username)
        return ok

    def kbdint_auth_supported(self):
        return False


class _Sftp(asyncssh.SFTPServer):
    def __init__(self, chan):
        super().__init__(chan, chroot=str(TRANSFER_ROOT).encode())

    def open(self, path, pflags, attrs):
        f = super().open(path, pflags, attrs)
        if pflags & (os.O_WRONLY | os.O_RDWR) or pflags & 0x02:
            log.info("SFTP receiving %s", path)
        return f


class SftpServer:
    def __init__(self, port: int):
        self.port = port
        self.server = None
        self.connections = 0
        self.error: str | None = None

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
                lambda: _Server(self), "", self.port,
                server_host_keys=[self.host_key()],
                sftp_factory=_Sftp, allow_scp=True,
                kex_algs=all_kex,
                encryption_algs=[a.decode() if isinstance(a, bytes) else a for a in asyncssh.encryption.get_encryption_algs()],
                mac_algs=[a.decode() if isinstance(a, bytes) else a for a in asyncssh.mac.get_mac_algs()],
                signature_algs=["rsa-sha2-256", "rsa-sha2-512", "ssh-rsa"],
                login_timeout=60, keepalive_interval=30,
            )
            self.error = None
            log.info("embedded SFTP server listening on port %d", self.port)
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
