"""Application settings.

Environment variables provide defaults; everything that relates to the node can be
changed at runtime from the Settings page and is persisted in DATA_DIR/settings.json.
"""
from __future__ import annotations

import json
import os
import secrets
import socket
import subprocess
from dataclasses import asdict, dataclass, field
from pathlib import Path

DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
SETTINGS_FILE = DATA_DIR / "settings.json"


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


@dataclass
class NodeSettings:
    name: str = os.environ.get("NODE_NAME", "BBU5216")
    host: str = os.environ.get("NODE_HOST", "")
    username: str = os.environ.get("NODE_USERNAME", "")
    password: str = os.environ.get("NODE_PASSWORD", "")
    netconf_port: int = _env_int("NODE_NETCONF_PORT", 830)
    cli_port: int = _env_int("NODE_CLI_PORT", 2023)
    coli_port: int = _env_int("NODE_COLI_PORT", 4192)
    sftp_port: int = _env_int("NODE_SFTP_PORT", 2024)
    https_port: int = _env_int("NODE_HTTPS_PORT", 443)


@dataclass
class Settings:
    node: NodeSettings = field(default_factory=NodeSettings)
    # Embedded SFTP server used by the node to push exports (logs, backups, ESI)
    # and to pull imports (backups, upgrade packages).
    sftp_server_port: int = _env_int("SFTP_SERVER_PORT", 2222)
    # address the SFTP server listens on (empty = every address); when set, it is also the address the node is given
    sftp_server_host: str = os.environ.get("SFTP_SERVER_HOST", "")
    callback_host: str = os.environ.get("CALLBACK_HOST", "")  # empty = auto-detect
    netconf_pool_size: int = _env_int("NETCONF_POOL_SIZE", 2)
    snapshot_keep: int = _env_int("SNAPSHOT_KEEP", 60)
    auto_snapshot_minutes: int = _env_int("AUTO_SNAPSHOT_MINUTES", 60)
    pm_poll_minutes: int = _env_int("PM_POLL_MINUTES", 15)
    pm_keep_days: int = _env_int("PM_KEEP_DAYS", 30)
    moshell_path: str = os.environ.get("MOSHELL_PATH", "/opt/moshell/moshell")
    device_id: str = ""        # set per device runtime; prefixes transfer-area URIs

    def to_public(self) -> dict:
        d = asdict(self)
        d["node"]["password"] = "********" if self.node.password else ""
        return d


GLOBAL_KEYS = ("sftp_server_port", "sftp_server_host", "callback_host", "netconf_pool_size", "snapshot_keep",
               "auto_snapshot_minutes", "pm_poll_minutes", "pm_keep_days", "moshell_path")


def load_settings() -> Settings:
    s = Settings()
    if SETTINGS_FILE.exists():
        try:
            raw = json.loads(SETTINGS_FILE.read_text())
            for k, v in (raw.get("node") or {}).items():
                if hasattr(s.node, k):
                    setattr(s.node, k, v)
            for k, v in raw.items():
                if k != "node" and hasattr(s, k):
                    setattr(s, k, v)
        except Exception:
            pass
    return s


def save_settings(s: Settings) -> None:
    """Persist the manager-wide settings (device connections live in the device registry)."""
    SETTINGS_FILE.write_text(json.dumps({k: getattr(s, k) for k in GLOBAL_KEYS}, indent=2))
    os.chmod(SETTINGS_FILE, 0o600)


def secret_key() -> str:
    p = DATA_DIR / ".secret"
    if not p.exists():
        p.write_text(secrets.token_hex(32))
        os.chmod(p, 0o600)
    return p.read_text().strip()


def sftp_credentials() -> tuple[str, str]:
    """Credentials for the embedded SFTP receiver (stable across restarts)."""
    p = DATA_DIR / ".sftp"
    if not p.exists():
        p.write_text(json.dumps({"user": "bbuxfer", "password": secrets.token_urlsafe(18)}))
        os.chmod(p, 0o600)
    d = json.loads(p.read_text())
    return d["user"], d["password"]


def detect_callback_host(node_host: str) -> str:
    """The local IP address the node can use to reach us (source IP of the route)."""
    try:
        out = subprocess.run(["ip", "route", "get", node_host], capture_output=True, text=True, timeout=3).stdout
        parts = out.split()
        if "src" in parts:
            return parts[parts.index("src") + 1]
    except Exception:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect((node_host, 9))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"

