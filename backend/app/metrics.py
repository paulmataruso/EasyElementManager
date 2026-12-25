"""Prometheus exposition (/metrics), bearer-token protected, plus PM history backfill.

What Prometheus gets
--------------------
* Live state of every device (no timestamps, normal staleness): reachability, alarms, cells,
  FRUs, links, sync, MO index facts. Built from the MO index (kept current by notifications)
  by a background thread every METRICS_REFRESH_SECONDS, so a scrape returns in milliseconds.
* PM counters and KPIs of one 15-minute ROP per device per scrape, with the ROP end time as
  the explicit sample timestamp, so Prometheus stores the measurement time, not the scrape time:
  ``ericsson_pm_<counter>{device, group, mo, counter, cell}`` and ``ericsson_kpi{kpi, ...}``.

Getting every ROP into Prometheus exactly once (per Prometheus TSDB)
-------------------------------------------------------------------
Prometheus identifies itself with ``?tsdb=<id>`` (a random id its wrapper keeps inside the TSDB
volume, see deploy/prometheus/entrypoint.sh). Per device and TSDB we keep a cursor = the newest
ROP already delivered (kv ``metrics_cursor`` in the device database):

* ROPs newer than the cursor and younger than METRICS_REPLAY_HOURS are *replayed*: each scrape
  serves the oldest pending ROP and advances the cursor (Prometheus accepts them through its
  out-of-order window, which must be larger than METRICS_REPLAY_HOURS). When caught up, the
  newest ROP is served again (an identical duplicate, ignored by Prometheus).
* Older ROPs (the stored history on first contact, or gaps after a long Prometheus outage) are
  written as OpenMetrics files ``DATA_DIR/prometheus/backfill/<tsdb>/<device>-<from>-<to>.om.gz``.
  The Prometheus wrapper turns them into TSDB blocks with ``promtool tsdb create-blocks-from
  openmetrics`` and moves a block in only once it is older than the head block (so a later WAL
  replay can never drop live data).
* A new TSDB (fresh install, wiped volume) has a new id, so it gets the full history again.

Token: METRICS_TOKEN, or generated once; always mirrored to DATA_DIR/prometheus/token (0644),
which Prometheus reads through a read-only mount (``authorization.credentials_file``).
"""
from __future__ import annotations

import gzip
import hmac
import logging
import math
import os
import re
import secrets
import sqlite3
import threading
import time
from bisect import bisect_right
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response, StreamingResponse

from . import db, devices, pm
from .config import DATA_DIR

log = logging.getLogger("metrics")
router = APIRouter()


def _env_num(name: str, default: float, lo: float, hi: float) -> float:
    try:
        v = float(os.environ.get(name) or default)
    except ValueError:
        v = default
    return min(hi, max(lo, v))


PROM_DIR = DATA_DIR / "prometheus"
TOKEN_FILE = PROM_DIR / "token"
BACKFILL_DIR = PROM_DIR / "backfill"
REFRESH_S = _env_num("METRICS_REFRESH_SECONDS", 30, 10, 300)
REPLAY_S = _env_num("METRICS_REPLAY_HOURS", 6, 1, 11) * 3600   # < Prometheus out_of_order_time_window (12h)
KEEP_S = _env_num("METRICS_BACKFILL_KEEP_DAYS", 3, 1, 90) * 86400
FIRST_SYNC_GRACE_S = 1800      # wait this long for a device's first PM sync before first contact
ROP_CACHE_TTL = 300
ROP_CACHE_MAX = 64
TEXT_CT = "text/plain; version=0.0.4; charset=utf-8"
OM_CT = "application/openmetrics-text; version=1.0.0; charset=utf-8"
TSDB_RX = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")

CELL_CLASSES = {"EUtranCellFDD": "LTE", "EUtranCellTDD": "LTE", "NbIotCell": "NB-IoT",
                "NRCellDU": "NR", "NRCellCU": "NR"}
SEVERITIES = ("critical", "major", "minor", "warning", "indeterminate")

# family -> (type, help) for everything that is not a PM counter
META: dict[str, tuple[str, str]] = {
    "bbu_device_up": ("gauge", "1 when the device runtime is online (NETCONF ready)"),
    "bbu_netconf_up": ("gauge", "1 when a NETCONF session to the node is open"),
    "bbu_notifications_up": ("gauge", "1 when the NETCONF notification subscription is active"),
    "bbu_info": ("gauge", "Device identity (value is always 1)"),
    "bbu_alarms_active": ("gauge", "Number of active alarms by severity"),
    "bbu_alarm": ("gauge", "Active alarm (value is always 1)"),
    "bbu_alarm_last_event_timestamp_seconds": ("gauge", "Last event time of an active alarm (epoch seconds)"),
    "bbu_cell_info": ("gauge", "Cell inventory (value is always 1)"),
    "bbu_cell_admin_unlocked": ("gauge", "1 when the cell administrativeState is UNLOCKED"),
    "bbu_cell_operational_enabled": ("gauge", "1 when the cell operationalState is ENABLED"),
    "bbu_fru_operational_enabled": ("gauge", "1 when the field replaceable unit operationalState is ENABLED"),
    "bbu_fru_info": ("gauge", "Field replaceable unit inventory (value is always 1)"),
    "bbu_link_up": ("gauge", "1 when the link / termination point operationalState is ENABLED"),
    "bbu_sync_locked": ("gauge", "1 when the RadioEquipmentClock is in a *_LOCKED state"),
    "bbu_sync_state": ("gauge", "RadioEquipmentClock state and quality (value is always 1)"),
    "bbu_cabinet_temperature_celsius": ("gauge", "Cabinet temperature reported by the Climate MO"),
    "bbu_mo_count": ("gauge", "Number of managed objects in the cached MO index"),
    "bbu_index_timestamp_seconds": ("gauge", "Time the MO index was last fully read (epoch seconds)"),
    "bbu_index_age_seconds": ("gauge", "Seconds since the MO index was last fully read"),
    "bbu_pm_last_rop_timestamp_seconds": ("gauge", "End time of the newest stored PM ROP (epoch seconds)"),
    "bbu_pm_rops_stored": ("gauge", "Number of distinct ROP periods stored"),
    "bbu_pm_last_sync_timestamp_seconds": ("gauge", "Time of the last successful ROP file sync (epoch seconds)"),
    "bbu_pm_collector_ok": ("gauge", "1 when the PM collector reports no error"),
    "bbu_config_changes_total": ("counter", "Successful configuration edits recorded in the change journal"),
    "bbu_metrics_refresh_duration_seconds": ("gauge", "Duration of the last metrics cache refresh for this device"),
    "bbu_metrics_cache_age_seconds": ("gauge", "Age of the cached live state served in this scrape"),
    "bbu_metrics_replay_pending": ("gauge", "ROPs still waiting to be replayed to this Prometheus"),
    "ericsson_kpi": ("gauge", "KPI computed from the PM counters of one ROP (see the kpi, title and unit labels)"),
}
PM_HELP: dict[str, str] = {}      # ericsson_pm_* family -> HELP text (MeasurementType description)


# ===================================================================== formatting
_BAD_NAME = re.compile(r"[^a-zA-Z0-9_]")
_ME_PREFIX = re.compile(r"^ManagedElement=[^,]*,")


def metric_name(counter: str) -> str:
    return "ericsson_pm_" + _BAD_NAME.sub("_", counter)


def short_dn(dn: str) -> str:
    return _ME_PREFIX.sub("", dn or "")


def _rdn(dn: str) -> str:
    return (dn or "").rsplit(",", 1)[-1]


def _rdn_val(dn: str) -> str:
    return _rdn(dn).split("=", 1)[-1]


def _cls_of(dn: str) -> str:
    return _rdn(dn).split("=", 1)[0]


def cell_of(dn: str) -> str | None:
    r = _rdn(dn)
    return r if r.split("=", 1)[0] in CELL_CLASSES else None


def _esc(v) -> str:
    return str(v).replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _labels(d: dict) -> str:
    return "{" + ",".join(f'{k}="{_esc(v)}"' for k, v in d.items() if v is not None) + "}"


def _num(v) -> str:
    v = float(v)
    if math.isnan(v):
        return "NaN"
    if math.isinf(v):
        return "+Inf" if v > 0 else "-Inf"
    if v.is_integer() and abs(v) < 1e15:
        return str(int(v))
    return repr(v)


def _help_text(s: str) -> str:
    return s.replace("\\", "\\\\").replace("\n", "\\n")


def _om_help(s: str) -> str:
    return _help_text(s).replace('"', '\\"')


def _iso_epoch(s) -> float | None:
    if not s or not isinstance(s, str):
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _stamp(t: float | None) -> str:
    if t is None:
        return "start"
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y%m%dT%H%M")


def _safe_name(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", s)


def _ensure_dir(p: Path) -> None:
    p.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(p, 0o755)
    except OSError:
        pass


def _write_atomic(p: Path, data: bytes, mode: int) -> None:
    tmp = p.with_name(p.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.chmod(tmp, mode)
    os.replace(tmp, p)


def _device_name(did: str) -> str:
    m = devices.MGR
    d = (m.devices.get(did) if m else None) or {}
    return d.get("name") or did


# ===================================================================== token
_token_lock = threading.Lock()
_token: str | None = None


def token() -> str:
    """The active bearer token; (re)writes DATA_DIR/prometheus/token so Prometheus can read it."""
    global _token
    with _token_lock:
        try:
            on_disk = TOKEN_FILE.read_text().strip()
        except (FileNotFoundError, OSError):
            on_disk = ""
        cur = (os.environ.get("METRICS_TOKEN") or "").strip() or _token or on_disk or secrets.token_urlsafe(32)
        try:
            _ensure_dir(PROM_DIR)
            if on_disk != cur:
                _write_atomic(TOKEN_FILE, cur.encode(), 0o644)
            elif TOKEN_FILE.stat().st_mode & 0o777 != 0o644:
                os.chmod(TOKEN_FILE, 0o644)
        except OSError as e:
            log.warning("cannot write %s: %s", TOKEN_FILE, e)
        _token = cur
        return cur


def _check_auth(request: Request) -> None:
    scheme, _, cred = (request.headers.get("authorization") or "").partition(" ")
    tok = _token or token()
    if scheme.lower() != "bearer" or not hmac.compare_digest(cred.strip().encode(), tok.encode()):
        raise HTTPException(401, "missing or invalid bearer token",
                            headers={"WWW-Authenticate": 'Bearer realm="easyelementmanager metrics"'})


# ===================================================================== PM rows -> samples
def _kpi_samples(rows) -> Iterator[tuple[dict, str, float]]:
    """KPIs of one ROP from its rows (grp, ldn, counter, value), exactly like pm.kpi(per="mo")."""
    by: dict[str, dict[str, dict]] = {}
    for grp, ldn, counter, value in rows:
        by.setdefault(ldn, {}).setdefault(grp, {})[counter] = value
    for k in pm.KPIS:
        gs, cs = set(k["groups"]), set(k["counters"])
        for ldn, groups in by.items():
            vals = {c: v for g, d in groups.items() if g in gs for c, v in d.items() if c in cs}
            if not vals:
                continue
            try:
                v = pm._clean(k["f"](vals, 900.0))
            except Exception:
                v = None
            if v is not None:
                yield k, ldn, v


def _kpi_labels(base: dict, k: dict, ldn: str) -> dict:
    mo = short_dn(ldn)
    return {**base, "kpi": k["id"], "title": k["title"], "unit": k["unit"], "group": _cls_of(mo),
            "mo": mo, "cell": cell_of(mo)}


def _pm_labels(base: dict, grp: str, ldn: str, counter: str) -> dict:
    mo = short_dn(ldn)
    return {**base, "group": grp, "mo": mo, "counter": counter, "cell": cell_of(mo)}


def _pm_help(rt, grp: str, counter: str) -> str:
    me = "ManagedElement=1"
    try:
        mos = rt.node.index.mos
        a = (mos.get(f"{me},SystemFunctions=1,Pm=1,PmGroup={grp},MeasurementType={counter}") or {}).get("a") or {}
    except Exception:
        a = {}
    d = (a.get("description") or "").strip().split("\n", 1)[0].strip()
    d = d[:240] if d else "PM counter"
    return f"{d} (PM counter {counter}, value per 15-min ROP, timestamp = ROP end)"


def _ro_conn(rt) -> sqlite3.Connection:
    c = sqlite3.connect(f"file:{rt.db_path}?mode=ro", uri=True, timeout=30, check_same_thread=False)
    c.execute("PRAGMA query_only=1")
    return c


def openmetrics(rt, t0: float | None = None, t1: float | None = None) -> Iterator[str]:
    """Stored PM history (+ KPIs) of one device in (t0, t1] as OpenMetrics text, '# EOF' terminated.

    Families are contiguous and every series is time ordered, as promtool requires. Timestamps
    are in seconds. Uses its own read-only connection, so it can be iterated from any thread.
    """
    lo = -1.0 if t0 is None else float(t0)
    hi = 1e13 if t1 is None else float(t1)
    base = {"device": rt.id, "device_name": _device_name(rt.id)}
    c = _ro_conn(rt)
    try:
        buf: list[str] = []
        last = None
        cur = c.execute("SELECT grp, ldn, counter, value, ts FROM pm WHERE ts > ? AND ts <= ? AND value IS NOT NULL "
                        "ORDER BY counter, ldn, ts", (lo, hi))
        for grp, ldn, counter, value, ts in cur:
            name = metric_name(counter)
            if name != last:
                last = name
                hlp = PM_HELP.get(name) or _pm_help(rt, grp, counter)
                buf.append(f"# HELP {name} {_om_help(hlp)}\n# TYPE {name} gauge\n")
            buf.append(f"{name}{_labels(_pm_labels(base, grp, ldn, counter))} {_num(value)} {_num(ts)}\n")
            if len(buf) >= 5000:
                yield "".join(buf)
                buf.clear()
        # KPIs: group the KPI counters by ROP, compute, then emit one time-ordered series per (kpi, mo)
        counters = sorted({x for k in pm.KPIS for x in k["counters"]})
        cur = c.execute("SELECT ts, grp, ldn, counter, value FROM pm WHERE ts > ? AND ts <= ? AND value IS NOT NULL "
                        "AND counter IN (%s) ORDER BY ts" % ",".join("?" * len(counters)), (lo, hi, *counters))
        series: dict[tuple[str, str], list[tuple[float, float]]] = {}
        kdefs: dict[str, dict] = {}
        rop: list[tuple] = []
        rop_ts = None

        def flush():
            for k, ldn, v in _kpi_samples(rop):
                kdefs[k["id"]] = k
                series.setdefault((k["id"], ldn), []).append((rop_ts, v))

        for ts, grp, ldn, counter, value in cur:
            if ts != rop_ts:
                if rop:
                    flush()
                rop, rop_ts = [], ts
            rop.append((grp, ldn, counter, value))
        if rop:
            flush()
        if series:
            buf.append(f"# HELP ericsson_kpi {_om_help(META['ericsson_kpi'][1])}\n# TYPE ericsson_kpi gauge\n")
            for (kid, ldn), pts in sorted(series.items()):
                lab = _labels(_kpi_labels(base, kdefs[kid], ldn))
                for ts, v in pts:
                    buf.append(f"ericsson_kpi{lab} {_num(v)} {_num(ts)}\n")
                if len(buf) >= 5000:
                    yield "".join(buf)
                    buf.clear()
        buf.append("# EOF\n")
        yield "".join(buf)
    finally:
        c.close()


# ===================================================================== per-device cache
class DevCache:
    def __init__(self, did: str):
        self.id = did
        self.ts = 0.0
        self.duration = 0.0
        self.live: dict[str, list[str]] = {}
        self.rops: list[float] = []
        self.rops_full_at = 0.0
        self.cursors: dict[str, dict] | None = None    # tsdb -> {"cursor": ts, "seen": epoch}
        self.jobs: list[dict] | None = None             # pending backfill exports


class Exporter:
    def __init__(self):
        self.lock = threading.RLock()
        self.cache: dict[str, DevCache] = {}
        self.rop_cache: OrderedDict = OrderedDict()     # (did, ts) -> (built, families)
        self.wake = threading.Event()
        self.started_at = time.time()
        self.thread: threading.Thread | None = None
        self.last_prune = 0.0

    # ---------------------------------------------------------------- lifecycle
    def start(self) -> None:
        if self.thread:
            return
        self.thread = threading.Thread(target=self._run, name="metrics-cache", daemon=True)
        self.thread.start()

    def _run(self) -> None:
        time.sleep(3)
        while True:
            try:
                token()
                self.refresh_all()
                self.run_jobs()
                if time.time() - self.last_prune > 3600:
                    self.prune()
                    self.last_prune = time.time()
            except Exception:
                log.exception("metrics refresh failed")
            self.wake.wait(REFRESH_S)
            self.wake.clear()

    def refresh_all(self) -> None:
        m = devices.MGR
        if not m:
            return
        live = set()
        for did, rt in list(m.runtimes.items()):
            live.add(did)
            try:
                self.refresh(rt)
            except Exception as e:
                log.warning("metrics refresh for %s failed: %s", did, e)
        with self.lock:
            for did in list(self.cache):
                if did not in live:
                    self.cache.pop(did, None)

    # ---------------------------------------------------------------- live state
    def refresh(self, rt) -> None:
        t = time.time()
        rt.bind()
        with self.lock:
            c = self.cache.get(rt.id) or DevCache(rt.id)
        if c.cursors is None:
            c.cursors = db.kv_get("metrics_cursor") or {}
            c.jobs = db.kv_get("metrics_export_jobs") or []
        # ROP list: incremental, full re-read every 10 minutes (housekeeping deletes old ROPs)
        if t - c.rops_full_at > 600 or not c.rops:
            rops = [r["ts"] for r in db.query("SELECT DISTINCT ts FROM pm ORDER BY ts")]
            c.rops_full_at = t
        else:
            new = [r["ts"] for r in db.query("SELECT DISTINCT ts FROM pm WHERE ts > ? ORDER BY ts", (c.rops[-1],))]
            rops = c.rops + new
        changes = (db.one("SELECT COUNT(*) AS n FROM journal WHERE kind='edit' AND ok=1") or {}).get("n") or 0
        fams = self._live(rt, rops, changes)
        c.duration = time.time() - t
        self._add(fams, "bbu_metrics_refresh_duration_seconds", rt.id, round(c.duration, 4))
        with self.lock:
            c.rops, c.live, c.ts = rops, fams, time.time()
            self.cache[rt.id] = c

    @staticmethod
    def _add(fams, name, did, value, /, **labels) -> None:
        if value is None:
            return
        lab = {"device": did, "device_name": _device_name(did), **labels}
        fams.setdefault(name, []).append(f"{name}{_labels(lab)} {_num(value)}\n")

    def _live(self, rt, rops: list[float], changes: int) -> dict[str, list[str]]:
        fams: dict[str, list[str]] = {}
        did = rt.id
        add = lambda n, v, /, **lab: self._add(fams, n, did, v, **lab)  # noqa: E731
        node = rt.node
        st = rt.state()
        pool = node.pool
        session = bool(pool and pool._sessions and any(s["m"] is not None for s in pool._sessions))
        add("bbu_device_up", 1 if st["state"] == "online" else 0)
        add("bbu_netconf_up", int(session))
        add("bbu_notifications_up", int(rt.notify.status == "subscribed"))
        m = devices.MGR
        dev = (m.devices.get(did) if m else None) or {}
        facts = dev.get("facts") or {}
        add("bbu_info", 1, product=facts.get("product") or "", sw=facts.get("sw") or "",
            release=facts.get("release") or "", node_type=facts.get("node_type") or "",
            site=facts.get("site") or "", host=rt.settings.node.host, name=dev.get("name") or did)

        with node.index.lock:
            items = list(node.index.mos.items())
        sev = dict.fromkeys(SEVERITIES, 0)
        for dn, v in items:
            cls = (v.get("q") or "").rsplit(":", 1)[-1]
            a = v.get("a") or {}
            if cls == "FmAlarm":
                s = (a.get("activeSeverity") or "INDETERMINATE").lower()
                if s == "cleared":
                    continue
                sev[s] = sev.get(s, 0) + 1
                lab = dict(severity=s, specific_problem=a.get("specificProblem") or "",
                           source=short_dn(a.get("source") or ""), event_type=a.get("eventType") or "",
                           alarm_id=str(a.get("fmAlarmId") or _rdn_val(dn)))
                add("bbu_alarm", 1, **lab)
                add("bbu_alarm_last_event_timestamp_seconds", _iso_epoch(a.get("lastEventTime")), **lab)
            elif cls in CELL_CLASSES:
                cell, rat = _rdn(dn), CELL_CLASSES[cls]
                first = lambda *ks: next((a[k] for k in ks if a.get(k) not in (None, "")), "")  # noqa: E731
                add("bbu_cell_info", 1, cell=cell, rat=rat, cell_type=cls, mo=short_dn(dn),
                    label=a.get("userLabel") or "", cell_id=str(first("cellId", "cellLocalId", "nCI")),
                    earfcn=str(first("earfcndl", "earfcn", "arfcnDL", "ssbFrequency")),
                    bandwidth=str(first("dlChannelBandwidth", "channelBandwidth", "bSChannelBwDL")))
                if a.get("administrativeState") is not None:
                    add("bbu_cell_admin_unlocked", int(a["administrativeState"] == "UNLOCKED"),
                        cell=cell, rat=rat, cell_type=cls)
                if a.get("operationalState") is not None:
                    add("bbu_cell_operational_enabled", int(a["operationalState"] == "ENABLED"),
                        cell=cell, rat=rat, cell_type=cls)
            elif cls == "FieldReplaceableUnit":
                pdata = a.get("productData") if isinstance(a.get("productData"), dict) else {}
                fru, product = _rdn_val(dn), pdata.get("productName") or ""
                if a.get("operationalState") is not None:
                    add("bbu_fru_operational_enabled", int(a["operationalState"] == "ENABLED"), fru=fru, product=product)
                add("bbu_fru_info", 1, fru=fru, product=product, product_number=pdata.get("productNumber") or "",
                    revision=pdata.get("productRevision") or "", serial=pdata.get("serialNumber") or "")
            elif cls == "RiLink" or (cls.startswith("TermPointTo") and a.get("operationalState") is not None):
                if a.get("operationalState") is not None:
                    add("bbu_link_up", int(a["operationalState"] == "ENABLED"), kind=cls, name=_rdn_val(dn))
            elif cls == "RadioEquipmentClock":
                state = a.get("radioClockState") or ""
                add("bbu_sync_locked", int(state.endswith("_LOCKED")), clock=_rdn_val(dn))
                add("bbu_sync_state", 1, clock=_rdn_val(dn), state=state, quality=a.get("clockOperQuality") or "")
            elif cls == "Climate" and isinstance(a.get("cabinetTemperature"), (int, float)):
                add("bbu_cabinet_temperature_celsius", a["cabinetTemperature"], mo=short_dn(dn))
        for s, n in sev.items():
            add("bbu_alarms_active", n, severity=s)
        add("bbu_mo_count", len(items))
        if node.index.ts:
            add("bbu_index_timestamp_seconds", round(node.index.ts, 3))
            add("bbu_index_age_seconds", round(time.time() - node.index.ts, 1))
        if rops:
            add("bbu_pm_last_rop_timestamp_seconds", rops[-1])
        add("bbu_pm_rops_stored", len(rops))
        if rt.pm.last_sync:
            add("bbu_pm_last_sync_timestamp_seconds", round(rt.pm.last_sync, 3))
        add("bbu_pm_collector_ok", int(rt.pm.error is None and rt.pm.status != "error"))
        add("bbu_config_changes_total", changes)
        return fams

    # ---------------------------------------------------------------- one ROP
    def _rop(self, rt, ts: float) -> dict[str, list[str]]:
        key = (rt.id, ts)
        hit = self.rop_cache.get(key)
        if hit and time.time() - hit[0] < ROP_CACHE_TTL:
            self.rop_cache.move_to_end(key)
            return hit[1]
        rows = [(r["grp"], r["ldn"], r["counter"], r["value"]) for r in
                db.query("SELECT grp, ldn, counter, value FROM pm WHERE ts=? AND value IS NOT NULL", (ts,))]
        ms = f" {int(round(ts * 1000))}\n"
        base = {"device": rt.id, "device_name": _device_name(rt.id)}
        fams: dict[str, list[str]] = {}
        for grp, ldn, counter, value in rows:
            name = metric_name(counter)
            if name not in PM_HELP:
                PM_HELP[name] = _pm_help(rt, grp, counter)
            fams.setdefault(name, []).append(name + _labels(_pm_labels(base, grp, ldn, counter)) + " " + _num(value) + ms)
        for k, ldn, v in _kpi_samples(rows):
            fams.setdefault("ericsson_kpi", []).append("ericsson_kpi" + _labels(_kpi_labels(base, k, ldn)) + " " + _num(v) + ms)
        self.rop_cache[key] = (time.time(), fams)
        while len(self.rop_cache) > ROP_CACHE_MAX:
            self.rop_cache.popitem(last=False)
        return fams

    # ---------------------------------------------------------------- delivery cursor
    def _serve(self, rt, c: DevCache, tsdb: str, now: float) -> tuple[float | None, int]:
        """Pick the ROP to serve to `tsdb` (advancing its cursor); queue backfill exports."""
        rops = c.rops
        if c.cursors is None:
            return None, 0
        cur = c.cursors.get(tsdb)
        dirty = False
        if cur is None:
            # first contact: wait for the device's first PM sync so older ROP files the collector
            # is about to fetch from the node are not skipped
            if rt.pm.last_sync is None and os.environ.get("BBU_LIGHT") != "1" \
                    and now - self.started_at < FIRST_SYNC_GRACE_S:
                return None, 0
            boundary = now - REPLAY_S
            if rops and rops[0] <= boundary:
                self._queue(c, tsdb, None, boundary)
            cur = c.cursors[tsdb] = {"cursor": boundary, "seen": now}
            dirty = True
        i = bisect_right(rops, cur["cursor"])
        pending = rops[i:]
        j = bisect_right(pending, now - REPLAY_S)
        if j:   # too old to replay (Prometheus would reject them): export instead
            self._queue(c, tsdb, cur["cursor"], pending[j - 1])
            cur["cursor"] = pending[j - 1]
            pending = pending[j:]
            dirty = True
        if now - cur.get("seen", 0) > 600:
            dirty = True
        cur["seen"] = now
        if pending:
            serve = pending[0]
            cur["cursor"] = serve
            dirty = True
            left = len(pending) - 1
        else:
            serve = rops[-1] if rops and rops[-1] > now - REPLAY_S else None
            left = 0
        if dirty:
            db.kv_set("metrics_cursor", c.cursors)
        return serve, left

    def _queue(self, c: DevCache, tsdb: str, t0: float | None, t1: float) -> None:
        c.jobs.append({"tsdb": tsdb, "t0": t0, "t1": t1, "queued": time.time()})
        db.kv_set("metrics_export_jobs", c.jobs)
        log.info("queued PM backfill export for %s -> tsdb %s: (%s, %s]", c.id, tsdb, _stamp(t0), _stamp(t1))
        self.wake.set()

    # ---------------------------------------------------------------- scrape
    def render(self, tsdb: str) -> str:
        now = time.time()
        fams: dict[str, list[str]] = {}
        m = devices.MGR
        with self.lock:
            for did, c in list(self.cache.items()):
                rt = m.runtimes.get(did) if m else None
                if rt is None:
                    continue
                for name, lines in c.live.items():
                    fams.setdefault(name, []).extend(lines)
                self._add(fams, "bbu_metrics_cache_age_seconds", did, round(now - c.ts, 2))
                try:
                    rt.bind()
                    serve, left = self._serve(rt, c, tsdb, now)
                    self._add(fams, "bbu_metrics_replay_pending", did, left)
                    if serve is not None:
                        for name, lines in self._rop(rt, serve).items():
                            fams.setdefault(name, []).extend(lines)
                except Exception as e:
                    log.warning("PM exposition for %s failed: %s", did, e)
        out: list[str] = []
        for name in sorted(fams):
            typ, hlp = META.get(name) or ("gauge", PM_HELP.get(name) or "EasyElementManager metric")
            out.append(f"# HELP {name} {_help_text(hlp)}\n# TYPE {name} {typ}\n")
            out.extend(fams[name])
        return "".join(out)

    # ---------------------------------------------------------------- backfill files
    def run_jobs(self) -> None:
        m = devices.MGR
        if not m:
            return
        for did, c in list(self.cache.items()):
            rt = m.runtimes.get(did)
            while rt is not None and c.jobs:
                job = c.jobs[0]
                try:
                    path, n = self.write_backfill(rt, job["tsdb"], job["t0"], job["t1"])
                    log.info("PM backfill for %s -> tsdb %s: %s (%d samples)", did, job["tsdb"],
                             path.name if path else "nothing to export", n)
                except Exception as e:
                    log.warning("PM backfill export for %s failed: %s", did, e)
                    break
                with self.lock:
                    rt.bind()
                    if c.jobs and c.jobs[0] is job:
                        c.jobs.pop(0)
                    db.kv_set("metrics_export_jobs", c.jobs)

    def write_backfill(self, rt, tsdb: str, t0: float | None, t1: float) -> tuple[Path | None, int]:
        d = BACKFILL_DIR / tsdb
        _ensure_dir(BACKFILL_DIR)
        _ensure_dir(d)
        name = f"{_safe_name(rt.id)}-{_stamp(t0)}-{_stamp(t1)}-{int(time.time())}.om.gz"
        tmp = d / (name + ".tmp")
        n = 0
        with gzip.open(tmp, "wt", encoding="utf-8", compresslevel=6) as f:
            for chunk in openmetrics(rt, t0, t1):
                n += chunk.count("\n") - chunk.count("\n#") - chunk.startswith("#")
                f.write(chunk)
        if n <= 0:
            tmp.unlink(missing_ok=True)
            return None, 0
        os.chmod(tmp, 0o644)
        os.replace(tmp, d / name)
        return d / name, n

    def prune(self) -> None:
        now = time.time()
        if BACKFILL_DIR.exists():
            for d in BACKFILL_DIR.iterdir():
                if not d.is_dir():
                    continue
                for f in d.iterdir():
                    age = now - f.stat().st_mtime
                    if (f.name.endswith(".tmp") and age > 86400) or age > KEEP_S:
                        f.unlink(missing_ok=True)
                if not any(d.iterdir()):
                    d.rmdir()
        m = devices.MGR
        for did, c in list(self.cache.items()):
            rt = m.runtimes.get(did) if m else None
            if rt is None or not c.cursors:
                continue
            stale = [k for k, v in c.cursors.items() if now - v.get("seen", 0) > 30 * 86400]
            if stale:
                with self.lock:
                    for k in stale:
                        c.cursors.pop(k, None)
                    rt.bind()
                    db.kv_set("metrics_cursor", c.cursors)


EXP = Exporter()


# ===================================================================== routes
@router.get("/metrics", include_in_schema=False)
def prometheus_metrics(request: Request, tsdb: str = "default"):
    _check_auth(request)
    if not TSDB_RX.match(tsdb):
        raise HTTPException(400, "invalid tsdb id")
    return Response(EXP.render(tsdb), media_type=TEXT_CT)


@router.get("/api/metrics/backfill")
def metrics_backfill(request: Request, device: str = Query(...), since: float | None = None,
                     until: float | None = None):
    """Stored PM history + KPIs of one device as OpenMetrics, for `promtool tsdb create-blocks-from openmetrics`."""
    _check_auth(request)
    m = devices.MGR
    rt = m.runtimes.get(device) if m else None
    if rt is None:
        raise HTTPException(404, "unknown device")
    fn = f"{_safe_name(device)}-{_stamp(since)}-{_stamp(until or time.time())}.om"
    return StreamingResponse(openmetrics(rt, since, until), media_type=OM_CT,
                             headers={"Content-Disposition": f'attachment; filename="{fn}"'})


@router.get("/api/observability")
def observability():
    """Public, no secrets: where Grafana lives (the frontend derives the host when unset)."""
    url = (os.environ.get("GRAFANA_URL") or "").strip().rstrip("/") or None
    try:
        port = int(os.environ.get("GRAFANA_PORT") or 3000)
    except ValueError:
        port = 3000
    return {"grafana_url": url, "grafana_port": port,
            "dashboards": {"overview": "/d/bbu-overview", "lte": "/d/bbu-lte", "nr": "/d/bbu-nr",
                           "hardware": "/d/bbu-hardware", "pm": "/d/bbu-pm-explorer"}}


def start(mgr) -> None:
    """Called once at startup with the DeviceManager."""
    try:
        token()
    except Exception as e:
        log.warning("metrics token: %s", e)
    EXP.start()
