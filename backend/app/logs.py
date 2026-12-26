"""Node log retrieval.

RCS logs (AlarmLog, SecurityLog, AuditTrailLog, SwmLog, HealthCheckLog ...) live in
LogM=1,Log=<name>. They are fetched with the Log.export(uri,password) action which
makes the node push the log over SFTP to the embedded server. The exported file is
a fixed-record text file described by a companion .cfg (FORMAT line).
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import time
from pathlib import Path

from . import db
from .config import detect_callback_host, sftp_credentials
from .netconf import NetconfError
from .sftp_server import troot

log = logging.getLogger("logs")

LOGM_DN = "ManagedElement=1,SystemFunctions=1,LogM=1"
LINE_RX = re.compile(r'^\s*(\d+)\s+(\d{4}-\d\d-\d\dT[\d:.]+Z?)\s+(.*?)\s*$')
ALARM_BODY_RX = re.compile(r'^(?P<sev>[A-Z_]+):\s*(?P<sp>.*?)\s*(?::AT:(?P<at>.*?))?\s*(?::AI:(?P<ai>.*?))?\s*(?::(?P<state>[A-Z_]+))?\s*$')


def callback_host(settings) -> str:
    """The address the node is told to reach this manager on: the configured callback address, else the SFTP server's
    bind address when it listens on one address only, else the source address of the route to the node."""
    bind = getattr(settings, "sftp_server_host", "") or ""
    if bind in ("0.0.0.0", "::"):
        bind = ""
    return settings.callback_host or bind or detect_callback_host(settings.node.host)


def sftp_uri(settings, sub: str) -> tuple[str, str]:
    """URI the node uses to reach `sub` (relative to the device's transfer folder)."""
    user, pw = sftp_credentials()
    host = callback_host(settings)
    path = f"{settings.device_id}/{sub.strip('/')}" if settings.device_id else sub.strip("/")
    return f"sftp://{user}@{host}:{settings.sftp_server_port}/{path}", pw


def export_log(node, name: str, user: str | None, timeout: float = 240) -> dict:
    """Export one log from the node and return parsed entries."""
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", name):
        raise ValueError("bad log name")
    dn = f"{LOGM_DN},Log={name}"
    stamp = time.strftime("%Y%m%dT%H%M%S")
    sub = f"logs/{name}/{stamp}"
    target = troot() / sub
    target.mkdir(parents=True, exist_ok=True)
    uri, pw = sftp_uri(node.settings, sub)
    r = node.action(dn, "export", {"uri": uri, "password": pw}, user)
    aid = (r.get("result") or {}).get("returnValue") if isinstance(r.get("result"), dict) else None
    try:
        prog = node.wait_progress(dn, action_id=aid, timeout=timeout, poll=1.5, action_name="export")
    except NetconfError:
        prog = None
    # the progress may say FINISHED slightly before files land
    t0 = time.time()
    files = []
    while time.time() - t0 < 20:
        files = sorted(p for p in target.rglob("*") if p.is_file())
        if files and all(_stable(p) for p in files):
            break
        time.sleep(1)
    if prog and str(prog.get("result", "")).upper() not in ("SUCCESS", "NOT_AVAILABLE", ""):
        if not files:
            raise NetconfError(f"log export failed: {prog.get('resultInfo') or prog.get('result')}", {"progress": prog})
    if not files:
        raise NetconfError("log export produced no files (is the node able to reach the embedded SFTP "
                           f"server at {uri.split('@')[1].split('/')[0]}?)", {"progress": prog})
    entries = parse_export(target)
    total = sum(p.stat().st_size for p in files)
    db.execute("INSERT INTO logs(ts,log,file,size,entries) VALUES (?,?,?,?,?)",
               (time.time(), name, sub, total, len(entries)))
    (target / "entries.json").write_text(json.dumps(entries))
    _housekeep(troot() / "logs" / name)
    return {"log": name, "fetched": stamp, "path": sub, "files": [str(p.relative_to(troot())) for p in files],
            "entries": entries, "progress": prog}


def cached_log(name: str) -> dict | None:
    d = troot() / "logs" / name
    if not d.exists():
        return None
    runs = sorted((p for p in d.iterdir() if p.is_dir()), reverse=True)
    for r in runs:
        ej = r / "entries.json"
        if ej.exists():
            files = sorted(p for p in r.rglob("*") if p.is_file() and p.name != "entries.json")
            return {"log": name, "fetched": r.name, "path": str(r.relative_to(troot())),
                    "files": [str(p.relative_to(troot())) for p in files],
                    "entries": json.loads(ej.read_text())}
    return None


def _stable(p: Path) -> bool:
    try:
        s1 = p.stat().st_size
        time.sleep(0.3)
        return p.stat().st_size == s1
    except FileNotFoundError:
        return False


def _housekeep(d: Path, keep: int = 10) -> None:
    runs = sorted((p for p in d.iterdir() if p.is_dir()), reverse=True)
    for r in runs[keep:]:
        shutil.rmtree(r, ignore_errors=True)


def _open_text(p: Path) -> str:
    import gzip
    import zipfile
    import tarfile
    data = p.read_bytes()
    if data[:2] == b"\x1f\x8b":
        data = gzip.decompress(data)
        if data[257:262] == b"ustar":
            import io
            out = []
            with tarfile.open(fileobj=io.BytesIO(data)) as tf:
                for m in tf.getmembers():
                    if m.isfile():
                        out.append(tf.extractfile(m).read().decode("utf-8", "replace"))
            return "\n".join(out)
    elif data[:2] == b"PK":
        import io
        out = []
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            for n in zf.namelist():
                out.append(zf.read(n).decode("utf-8", "replace"))
        return "\n".join(out)
    return data.decode("utf-8", "replace")


def parse_export(folder: Path) -> list[dict]:
    entries: list[dict] = []
    files = sorted(p for p in folder.rglob("*") if p.is_file() and p.suffix != ".cfg" and p.name != "entries.json")
    for p in files:
        text = _open_text(p)
        for line in text.splitlines():
            if not line.strip():
                continue
            e = parse_line(line)
            if e:
                e["file"] = p.name
                entries.append(e)
    entries.sort(key=lambda e: (e.get("time") or "", e.get("rec") or 0))
    return entries


def parse_line(line: str) -> dict | None:
    m = LINE_RX.match(line)
    if not m:
        s = line.strip()
        return {"rec": None, "time": None, "source": None, "text": s} if s else None
    rec, ts, rest = m.groups()
    source = None
    body = rest
    # trailing quoted body: '<fields> "<body>"'
    q = rest.find('"')
    if q >= 0 and rest.rstrip().endswith('"'):
        head = rest[:q].strip()
        body = rest[q + 1:].rstrip()[:-1]
        source = head or None
    e: dict = {"rec": int(rec), "time": ts, "source": source, "text": body}
    am = ALARM_BODY_RX.match(body)
    if am and am.group("sev") in ("CRITICAL", "MAJOR", "MINOR", "WARNING", "CLEARED", "INDETERMINATE"):
        e["severity"] = am.group("sev")
        e["specificProblem"] = (am.group("sp") or "").strip()
        e["additionalText"] = (am.group("at") or "").strip() or None
        e["additionalInfo"] = (am.group("ai") or "").strip() or None
        e["state"] = am.group("state")
    return e


# ----------------------------------------------------------------- ESI
def export_esi(node, user: str | None, granularity: str | None = None, timeout: float = 3600) -> dict:
    """LogM.exportEsi(uri,password[,esiLogGranularity]): full support information bundle."""
    stamp = time.strftime("%Y%m%dT%H%M%S")
    sub = f"esi/{stamp}"
    (troot() / sub).mkdir(parents=True, exist_ok=True)
    uri, pw = sftp_uri(node.settings, sub)
    params = {"uri": uri, "password": pw}
    q = node.codec.class_of(LOGM_DN)
    act = next((a for a in node.mom.cls(q)["actions"] if a["name"] == "exportEsi"), None)
    if act and granularity and any(p["name"] == "granularity" for p in act["params"]):
        params["granularity"] = granularity
    r = node.action(LOGM_DN, "exportEsi", params, user)
    return {"started": True, "path": sub, "result": r.get("result")}


# ----------------------------------------------------------------- COLI catalogue
COLI_CATALOG = [
    {"group": "System", "cmd": "/os/uptime", "title": "Uptime"},
    {"group": "System", "cmd": "/os/date", "title": "Node date/time"},
    {"group": "System", "cmd": "/os/df", "title": "Disk usage"},
    {"group": "System", "cmd": "/sysm/discspace", "title": "Disk space (SysM)"},
    {"group": "System", "cmd": "/os/meminfo", "title": "Memory"},
    {"group": "System", "cmd": "/os/cpuinfo", "title": "CPU info"},
    {"group": "System", "cmd": "/os/top -b -n 1", "title": "Top processes"},
    {"group": "System", "cmd": "/os/ps", "title": "Processes"},
    {"group": "System", "cmd": "/os/who", "title": "Logged in users"},
    {"group": "System", "cmd": "/com/version", "title": "COM version"},
    {"group": "Board", "cmd": "/board/hwinfo", "title": "Hardware info"},
    {"group": "Board", "cmd": "/board/hwpid", "title": "HW product ids"},
    {"group": "Board", "cmd": "/board/vii", "title": "Visual indicators (LEDs)"},
    {"group": "Diagnostics", "cmd": "/diagm/llog", "title": "Restart log (llog)"},
    {"group": "Diagnostics", "cmd": "/diagm/llog -l", "title": "Restart log, long"},
    {"group": "Diagnostics", "cmd": "/diagm/te log read", "title": "Trace & error log"},
    {"group": "Diagnostics", "cmd": "/diagm/showhostname", "title": "Hostname"},
    {"group": "Diagnostics", "cmd": "/diagm/fdstatus", "title": "File descriptor status"},
    {"group": "Diagnostics", "cmd": "/diagm/xcminfo", "title": "XCM info"},
    {"group": "Transport", "cmd": "/tn/show-ip-interface", "title": "IP interfaces"},
    {"group": "Transport", "cmd": "/tn/show-ip-route", "title": "IP routes"},
    {"group": "Transport", "cmd": "/tn/show-arp", "title": "ARP table"},
    {"group": "Transport", "cmd": "/tn/show-ifconfig", "title": "ifconfig"},
    {"group": "Transport", "cmd": "/tn/show-ethernet-interface-statistics", "title": "Ethernet statistics"},
    {"group": "Transport", "cmd": "/tn/show-ethernet-global-statistics", "title": "Ethernet global stats"},
    {"group": "Transport", "cmd": "/tn/show-ip-global-statistics", "title": "IP global stats"},
    {"group": "Transport", "cmd": "/tn/show-ipv4-counters", "title": "IPv4 counters"},
    {"group": "Transport", "cmd": "/tn/sctp", "title": "SCTP"},
    {"group": "Transport", "cmd": "/tn/show-bfd-info", "title": "BFD"},
    {"group": "Transport", "cmd": "/tn/npu-health-check", "title": "NPU health check"},
    {"group": "Transport", "cmd": "/tn/show-netstat-linux", "title": "netstat"},
    {"group": "Transport", "cmd": "/os/ifconfig", "title": "OS ifconfig"},
    {"group": "Transport", "cmd": "/os/route", "title": "OS routes"},
    {"group": "Transport", "cmd": "/os/netstat", "title": "OS netstat"},
    {"group": "Sync", "cmd": "/netsync/synccentral", "title": "Sync central"},
    {"group": "Sync", "cmd": "/netsync/gpsstatus", "title": "GPS status"},
    {"group": "Sync", "cmd": "/netsync/syncntpcentral", "title": "NTP sync central"},
    {"group": "Sync", "cmd": "/netsync/syncptpcentral", "title": "PTP sync central"},
    {"group": "LTE", "cmd": "/lrat/cell", "title": "LTE cells"},
    {"group": "LTE", "cmd": "/lrat/ue", "title": "LTE UEs"},
    {"group": "LTE", "cmd": "/lrat/enodeb", "title": "eNodeB"},
    {"group": "LTE", "cmd": "/lrat/getstat", "title": "LTE statistics"},
    {"group": "LTE", "cmd": "/lrat/memusage", "title": "LTE memory usage"},
    {"group": "Radio", "cmd": "/fruacc/lhlist", "title": "FRU list (lhlist)"},
    {"group": "Radio", "cmd": "/fruacc/du/sfpdump", "title": "SFP dump"},
    {"group": "Radio", "cmd": "/ic/rilinkdelay", "title": "RiLink delay"},
    {"group": "Security", "cmd": "/lls/connection_info", "title": "Connection info"},
    {"group": "Security", "cmd": "/lls/netconf_log", "title": "NETCONF log"},
]
