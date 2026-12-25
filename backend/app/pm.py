"""Performance management: ROP file collection, parsing and KPI computation.

The node writes 3GPP TS 32.435 measCollec ROP files (A<date>.<begin>-<end>_<job>.xml.gz)
to /rop on its SFTP server (port 2024). We mirror them, parse every counter into
SQLite and compute KPIs on demand.
"""
from __future__ import annotations

import gzip
import logging
import math
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from lxml import etree

from . import db
from .config import DATA_DIR

log = logging.getLogger("pm")

ROP_RX = re.compile(r"^A(\d{8})\.(\d{4})([+-]\d{4})?-(\d{4})([+-]\d{4})?(?:_(.*))?\.xml(\.gz)?$")


def _num(s: str):
    s = s.strip()
    if s == "":
        return None
    try:
        return float(s)
    except ValueError:
        return None


PARSE_VERSION = 3
GAUGE_RX = re.compile(r"^(pmPowerConsumption|pmVoltage|pmFanSpeed|pmSfp\w+|pmChannel\w*Power|pm\w*Temperature\w*|pmTemp\w*)$")


def is_gauge(counter: str, n: int) -> bool:
    """Fallback when the model has no MeasurementType for a counter."""
    return bool(GAUGE_RX.match(counter)) or n > 64


def counter_meta(mos: dict) -> dict:
    """(PmGroup, counter) -> (isCompressed, aggregation, collectionMethod) from the MO index.

    The node's MeasurementType MOs say exactly how a multi-value counter is encoded and
    aggregated; this is what parse_rop uses to turn it into one scalar."""
    out = {}
    for dn, v in (mos or {}).items():
        i = dn.find(",PmGroup=")
        if i < 0 or ",MeasurementType=" not in dn:
            continue
        grp, _, name = dn[i + 9:].partition(",MeasurementType=")
        if "," in name:
            continue
        a = v.get("a") or {}
        out[(grp, name)] = (bool(a.get("isCompressed")), a.get("aggregation") or "", a.get("collectionMethod") or "")
    return out


def _looks_compressed(nums: list) -> bool:
    """Compressed PDF without model info: "N,i1,v1,...,iN,vN" with increasing indexes."""
    if len(nums) < 3 or len(nums) % 2 == 0 or nums[0] != (len(nums) - 1) // 2:
        return False
    idx = nums[1::2]
    return all(float(x).is_integer() and x >= 0 for x in idx) and all(a < b for a, b in zip(idx, idx[1:]))


def reduce_compound(grp: str, name: str, nums: list, meta: dict | None):
    """One scalar for a multi-value counter (PDF / vector / sampled gauge)."""
    m = (meta or {}).get((grp, name))
    compressed = m[0] if m else _looks_compressed(nums)
    if compressed:
        nums = nums[2::2] if len(nums) >= 3 else []
    if not nums:
        return 0.0 if compressed else None
    agg = (m[1] if m else "").upper()
    method = (m[2] if m else "").upper()
    if agg == "MAX":
        return max(nums)
    if agg == "MIN":
        return min(nums)
    if agg == "AVG" or (method == "GAUGE") or (not m and is_gauge(name, len(nums))):
        return sum(nums) / len(nums)      # sampled gauge / percentile vector: mean
    return sum(nums)                      # PDF / per-QCI vector of a cumulative counter: total


def parse_rop(data: bytes, meta: dict | None = None) -> list[tuple]:
    """Return rows (ts, grp, ldn, counter, value, raw, suspect). `meta` = counter_meta(index)."""
    if data[:2] == b"\x1f\x8b":
        data = gzip.decompress(data)
    root = etree.fromstring(data, etree.XMLParser(huge_tree=True, recover=True))
    rows = []
    for mi in root.iter("{*}measInfo"):
        grp = mi.get("measInfoId") or ""
        grp = grp.split("PmGroup=")[-1] if "PmGroup=" in grp else grp
        gp = mi.find("{*}granPeriod")
        end = gp.get("endTime") if gp is not None else None
        ts = datetime.fromisoformat(end.replace("Z", "+00:00")).timestamp() if end else 0
        types: dict[str, str] = {}
        mtypes = mi.findall("{*}measType")
        if mtypes:
            for t in mtypes:
                types[t.get("p")] = (t.text or "").strip()
        else:  # alternative 32.435 form: <measTypes>a b c</measTypes>
            mt = mi.find("{*}measTypes")
            if mt is not None and mt.text:
                for i, n in enumerate(mt.text.split(), 1):
                    types[str(i)] = n
        for mv in mi.findall("{*}measValue"):
            ldn = mv.get("measObjLdn") or ""
            sus = mv.find("{*}suspect")
            suspect = 1 if (sus is not None and (sus.text or "").strip() == "true") else 0
            rs = mv.findall("{*}r")
            if rs:
                pairs = [(r.get("p"), r.text or "") for r in rs]
            else:
                mr = mv.find("{*}measResults")
                vals = (mr.text or "").split() if mr is not None else []
                pairs = [(str(i), v) for i, v in enumerate(vals, 1)]
            for p, raw in pairs:
                name = types.get(p)
                if not name:
                    continue
                raw = raw.strip()
                if "," in raw:
                    nums = [x for x in (_num(x) for x in raw.split(",")) if x is not None]
                    value = reduce_compound(grp, name, nums, meta) if nums else None
                    rows.append((ts, grp, ldn, name, value, raw, suspect))
                else:
                    rows.append((ts, grp, ldn, name, _num(raw), None, suspect))
    return rows


def rop_times(name: str) -> tuple[float | None, float | None]:
    m = ROP_RX.match(name)
    if not m:
        return None, None
    d, b, btz, e, etz = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5)

    def mk(hhmm, tz):
        tz = tz or "+0000"
        dt = datetime.strptime(f"{d}{hhmm}{tz}", "%Y%m%d%H%M%z")
        return dt.timestamp()

    bt, et = mk(b, btz), mk(e, etz)
    if et <= bt:
        et += 86400
    return bt, et


class PmCollector:
    def __init__(self, node, sftp_factory):
        self.node = node
        self.sftp_factory = sftp_factory
        self.dir = node.data_dir / "pm"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self.status = "idle"
        self.error: str | None = None
        self.last_sync: float | None = None
        self.stop_flag = threading.Event()

    def start(self) -> None:
        threading.Thread(target=self._loop, name="pm-collector", daemon=True).start()

    def meta(self) -> dict:
        """Counter encoding rules from the model instances, cached per index refresh."""
        idx = self.node.index
        if getattr(self, "_meta_ts", None) != idx.ts or not getattr(self, "_meta", None):
            self._meta = counter_meta(idx.mos)
            self._meta_ts = idx.ts
        return self._meta

    def reparse(self) -> int:
        """Re-ingest the mirrored ROP files after a parser change."""
        for _ in range(60):  # the counter rules come from the MO index
            if self.node.index.mos:
                break
            time.sleep(2)
        meta = self.meta()
        n = 0
        for f in sorted(self.dir.glob("A*.xml*")):
            try:
                rows = parse_rop(f.read_bytes(), meta)
            except Exception as e:
                log.warning("cannot parse %s: %s", f.name, e)
                continue
            db.executemany("INSERT OR REPLACE INTO pm(ts,grp,ldn,counter,value,raw,suspect) VALUES (?,?,?,?,?,?,?)", rows)
            n += 1
        return n

    def _loop(self) -> None:
        self.node.bind()
        time.sleep(15)
        try:
            if int(db.kv_get("pm_parse_version") or 0) < PARSE_VERSION:
                with self.lock:
                    self.status = "re-parsing stored ROP files"
                    n = self.reparse()
                    db.kv_set("pm_parse_version", str(PARSE_VERSION))
                    self.status = "idle"
                log.info("re-parsed %d ROP files (parser v%d)", n, PARSE_VERSION)
        except Exception as e:
            log.warning("PM re-parse failed: %s", e)
        while not self.stop_flag.is_set():
            try:
                self.sync()
            except Exception as e:
                log.warning("PM sync failed: %s", e)
            mins = max(1, int(self.node.settings.pm_poll_minutes or 15))
            self.stop_flag.wait(mins * 60)

    def sync(self, path: str = "/rop") -> dict:
        if not self.lock.acquire(blocking=False):
            return {"status": "busy"}
        try:
            self.status = "listing"
            sftp = self.sftp_factory()
            files = [f for f in sftp.listdir(path) if not f["dir"] and ROP_RX.match(f["name"])]
            known = {r["name"]: r for r in db.query("SELECT name, size, parsed FROM pm_files")}
            new = [f for f in files if f["name"] not in known or not known[f["name"]]["parsed"]]
            fetched = 0
            rows_total = 0
            for i, f in enumerate(sorted(new, key=lambda x: x["name"])):
                self.status = f"fetching {i + 1}/{len(new)}"
                data = sftp.open_read(f"{path}/{f['name']}")
                (self.dir / f["name"]).write_bytes(data)
                try:
                    rows = parse_rop(data, self.meta())
                except Exception as e:
                    log.warning("cannot parse %s: %s", f["name"], e)
                    rows = []
                db.executemany("INSERT OR REPLACE INTO pm(ts,grp,ldn,counter,value,raw,suspect) VALUES (?,?,?,?,?,?,?)",
                               rows)
                bt, et = rop_times(f["name"])
                db.execute("INSERT OR REPLACE INTO pm_files(name,begin_ts,end_ts,size,fetched,parsed) VALUES (?,?,?,?,?,1)",
                           (f["name"], bt, et, f["size"], time.time()))
                fetched += 1
                rows_total += len(rows)
            self._housekeep()
            self.last_sync = time.time()
            self.status = "idle"
            self.error = None
            if fetched:
                self.node.hub.publish({"type": "pm", "files": fetched})
            return {"status": "ok", "on_node": len(files), "fetched": fetched, "rows": rows_total}
        except Exception as e:
            self.status = "error"
            self.error = str(e)
            raise
        finally:
            self.lock.release()

    def _housekeep(self) -> None:
        days = max(1, int(self.node.settings.pm_keep_days or 30))
        cutoff = time.time() - days * 86400
        db.execute("DELETE FROM pm WHERE ts < ?", (cutoff,))
        for r in db.query("SELECT name FROM pm_files WHERE end_ts < ?", (cutoff,)):
            try:
                (self.dir / r["name"]).unlink()
            except FileNotFoundError:
                pass
        db.execute("DELETE FROM pm_files WHERE end_ts < ?", (cutoff,))


# ------------------------------------------------------------------ queries
def catalog() -> list[dict]:
    rows = db.query("SELECT grp, counter, COUNT(DISTINCT ldn) AS mos, MIN(ts) AS first, MAX(ts) AS last "
                    "FROM pm GROUP BY grp, counter ORDER BY grp, counter")
    return rows


def objects(grp: str) -> list[str]:
    return [r["ldn"] for r in db.query("SELECT DISTINCT ldn FROM pm WHERE grp=? ORDER BY ldn", (grp,))]


def series(counters: list[str], ldn: str | None, t0: float, t1: float, grp: str | None = None) -> dict:
    q = "SELECT ts, ldn, counter, value, raw FROM pm WHERE ts BETWEEN ? AND ?"
    p: list = [t0, t1]
    if counters:
        q += " AND counter IN (%s)" % ",".join("?" * len(counters))
        p += counters
    if grp:
        q += " AND grp=?"
        p.append(grp)
    if ldn:
        if "*" in ldn or "%" in ldn:
            q += " AND ldn LIKE ?"
            p.append(ldn.replace("*", "%"))
        else:
            q += " AND ldn=?"
            p.append(ldn)
    q += " ORDER BY ts"
    out: dict = {}
    for r in db.query(q, p):
        out.setdefault(r["counter"], {}).setdefault(r["ldn"], []).append([r["ts"], r["value"], r["raw"]])
    return out


def latest(grp: str) -> dict:
    r = db.one("SELECT MAX(ts) AS ts FROM pm WHERE grp=?", (grp,))
    if not r or r["ts"] is None:
        return {"ts": None, "rows": []}
    rows = db.query("SELECT ldn, counter, value, raw, suspect FROM pm WHERE grp=? AND ts=? ORDER BY ldn, counter",
                    (grp, r["ts"]))
    table: dict[str, dict] = {}
    raws: dict[str, dict] = {}
    for x in rows:
        table.setdefault(x["ldn"], {})[x["counter"]] = x["value"]
        if x["raw"] is not None:
            raws.setdefault(x["ldn"], {})[x["counter"]] = x["raw"]
    return {"ts": r["ts"], "rows": [{"ldn": k, "values": v, "raw": raws.get(k, {})} for k, v in table.items()]}


def files() -> list[dict]:
    return db.query("SELECT name, begin_ts, end_ts, size, fetched FROM pm_files ORDER BY name DESC LIMIT 2000")


# ------------------------------------------------------------------ KPIs
def _ratio(a, b, scale=100.0):
    if a is None or b in (None, 0):
        return None
    return scale * a / b


def _g(v, *names):
    tot = 0.0
    seen = False
    for n in names:
        x = v.get(n)
        if x is not None:
            tot += x
            seen = True
    return tot if seen else None


def _sub(a, b):
    if a is None:
        return None
    return a - (b or 0)


def _mul(a, k):
    return None if a is None else a * k


def _avail(v, period):
    """Cell availability from the downtime counters (seconds in the ROP)."""
    if v.get("pmCellDowntimeAuto") is None and v.get("pmCellDowntimeMan") is None:
        return None
    return max(0.0, 100.0 * (period - (_g(v, "pmCellDowntimeAuto", "pmCellDowntimeMan") or 0)) / period)


# NR PM groups are named <MO class>_<MIM> on the node (PmGroup=NRCellDU_GNBDU, ...): see PmGroup MOs.
NR_DU_CELL = "NRCellDU_GNBDU"
NR_CU_CELL = "NRCellCU_GNBCUCP"
NR_CUCP = "GNBCUCPFunction_GNBCUCP"
# NR MAC scheduling time counters (pmMacTimeDlDrb, pmMacTimeUlResUe) count in units of 125 µs.
NR_MAC_TIME_UNIT_S = 125e-6

KPIS = [
    {"id": "cell_avail", "title": "Cell availability", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD", NR_DU_CELL],
     "counters": ["pmCellDowntimeAuto", "pmCellDowntimeMan"], "agg": "avg",
     "f": lambda v, period: None if v.get("pmCellDowntimeAuto") is None and v.get("pmCellDowntimeMan") is None
     else max(0.0, 100.0 * (period - (_g(v, "pmCellDowntimeAuto", "pmCellDowntimeMan") or 0)) / period)},
    {"id": "rrc_sr", "title": "RRC setup success rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmRrcConnEstabSucc", "pmRrcConnEstabAtt", "pmRrcConnEstabAttReatt"],
     "f": lambda v, p: _ratio(v.get("pmRrcConnEstabSucc"), _sub(v.get("pmRrcConnEstabAtt"), v.get("pmRrcConnEstabAttReatt")))},
    {"id": "s1_sr", "title": "S1 signalling setup success rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmS1SigConnEstabSucc", "pmS1SigConnEstabAtt"],
     "f": lambda v, p: _ratio(v.get("pmS1SigConnEstabSucc"), v.get("pmS1SigConnEstabAtt"))},
    {"id": "erab_sr", "title": "Initial E-RAB setup success rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmErabEstabSuccInit", "pmErabEstabAttInit"],
     "f": lambda v, p: _ratio(v.get("pmErabEstabSuccInit"), v.get("pmErabEstabAttInit"))},
    {"id": "erab_add_sr", "title": "Added E-RAB setup success rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmErabEstabSuccAdded", "pmErabEstabAttAdded"],
     "f": lambda v, p: _ratio(v.get("pmErabEstabSuccAdded"), v.get("pmErabEstabAttAdded"))},
    {"id": "accessibility", "title": "Accessibility (RRC × S1 × E-RAB)", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmRrcConnEstabSucc", "pmRrcConnEstabAtt", "pmRrcConnEstabAttReatt", "pmS1SigConnEstabSucc",
                  "pmS1SigConnEstabAtt", "pmErabEstabSuccInit", "pmErabEstabAttInit"],
     "f": lambda v, p: (lambda a, b, c: None if None in (a, b, c) else a * b * c / 10000.0)(
         _ratio(v.get("pmRrcConnEstabSucc"), _sub(v.get("pmRrcConnEstabAtt"), v.get("pmRrcConnEstabAttReatt"))),
         _ratio(v.get("pmS1SigConnEstabSucc"), v.get("pmS1SigConnEstabAtt")),
         _ratio(v.get("pmErabEstabSuccInit"), v.get("pmErabEstabAttInit")))},
    {"id": "erab_drop", "title": "E-RAB drop rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmErabRelAbnormalEnbAct", "pmErabRelAbnormalMmeAct", "pmErabRelNormalEnbAct", "pmErabRelMmeAct"],
     "f": lambda v, p: _ratio(_g(v, "pmErabRelAbnormalEnbAct", "pmErabRelAbnormalMmeAct"),
                              _g(v, "pmErabRelAbnormalEnbAct", "pmErabRelNormalEnbAct", "pmErabRelMmeAct"))},
    {"id": "ue_ctx_drop", "title": "UE context abnormal release rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmUeCtxtRelAbnormalEnbAct", "pmUeCtxtRelAbnormalMmeAct", "pmUeCtxtRelMmeAct"],
     "f": lambda v, p: _ratio(_g(v, "pmUeCtxtRelAbnormalEnbAct", "pmUeCtxtRelAbnormalMmeAct"),
                              _g(v, "pmUeCtxtRelAbnormalEnbAct", "pmUeCtxtRelMmeAct"))},
    {"id": "dl_ue_thp", "title": "DL user throughput", "unit": "Mbit/s", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmPdcpVolDlDrb", "pmPdcpVolDlDrbLastTTI", "pmUeThpTimeDl"],
     "f": lambda v, p: _ratio(_sub(v.get("pmPdcpVolDlDrb"), v.get("pmPdcpVolDlDrbLastTTI")), v.get("pmUeThpTimeDl"), 1.0)},
    {"id": "ul_ue_thp", "title": "UL user throughput", "unit": "Mbit/s", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmUeThpVolUl", "pmUeThpTimeUl"],
     "f": lambda v, p: _ratio(v.get("pmUeThpVolUl"), v.get("pmUeThpTimeUl"), 1.0)},
    {"id": "dl_vol", "title": "DL data volume", "unit": "MB", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmPdcpVolDlDrb"], "agg": "sum",
     "f": lambda v, p: None if v.get("pmPdcpVolDlDrb") is None else v["pmPdcpVolDlDrb"] / 8000.0},
    {"id": "ul_vol", "title": "UL data volume", "unit": "MB", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmPdcpVolUlDrb"], "agg": "sum",
     "f": lambda v, p: None if v.get("pmPdcpVolUlDrb") is None else v["pmPdcpVolUlDrb"] / 8000.0},
    {"id": "dl_latency", "title": "DL PDCP latency", "unit": "ms", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmPdcpLatTimeDl", "pmPdcpLatPktTransDl"],
     "f": lambda v, p: _ratio(v.get("pmPdcpLatTimeDl"), v.get("pmPdcpLatPktTransDl"), 1.0)},
    {"id": "ul_loss", "title": "UL packet loss", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmPdcpPktLostUl", "pmPdcpPktReceivedUl"],
     "f": lambda v, p: _ratio(v.get("pmPdcpPktLostUl"), _g(v, "pmPdcpPktLostUl", "pmPdcpPktReceivedUl"))},
    {"id": "ho_intra_sr", "title": "Intra-frequency HO success rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmCellHoExeSuccLteIntraF", "pmCellHoExeAttLteIntraF"],
     "f": lambda v, p: _ratio(v.get("pmCellHoExeSuccLteIntraF"), v.get("pmCellHoExeAttLteIntraF"))},
    {"id": "ho_inter_sr", "title": "Inter-frequency HO success rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmCellHoExeSuccLteInterF", "pmCellHoExeAttLteInterF"],
     "f": lambda v, p: _ratio(v.get("pmCellHoExeSuccLteInterF"), v.get("pmCellHoExeAttLteInterF"))},
    {"id": "endc_sr", "title": "EN-DC setup success rate", "unit": "%", "groups": ["EUtranCellFDD", "EUtranCellTDD"],
     "counters": ["pmEndcSetupUeSucc", "pmEndcSetupUeAtt"],
     "f": lambda v, p: _ratio(v.get("pmEndcSetupUeSucc"), v.get("pmEndcSetupUeAtt"))},
    # RRC-connected users as counted by the licence (pmLicConnectedUsers*): the pmRrcConnBrEnb*
    # counters stay 0 on nodes without that feature, so they are only the fallback.
    {"id": "conn_users", "title": "Connected users (avg)", "unit": "UEs", "groups": ["ENodeBFunction"],
     "counters": ["pmLicConnectedUsersLevSum", "pmLicConnectedUsersLevSamp", "pmRrcConnBrEnbLevSum", "pmRrcConnBrEnbLevSamp"],
     "f": lambda v, p: (_ratio(v.get("pmLicConnectedUsersLevSum"), v.get("pmLicConnectedUsersLevSamp"), 1.0)
                        if v.get("pmLicConnectedUsersLevSamp") else
                        _ratio(v.get("pmRrcConnBrEnbLevSum"), v.get("pmRrcConnBrEnbLevSamp"), 1.0))},
    {"id": "conn_users_max", "title": "Connected users (max)", "unit": "UEs", "groups": ["ENodeBFunction"],
     "counters": ["pmLicConnectedUsersMax", "pmRrcConnBrEnbMax"], "agg": "max",
     "f": lambda v, p: v.get("pmLicConnectedUsersMax") if v.get("pmLicConnectedUsersMax") is not None else v.get("pmRrcConnBrEnbMax")},
    {"id": "dl_prb", "title": "DL PRB usage (licensed)", "unit": "PRB", "groups": ["BbProcessingResource"],
     "counters": ["pmLicDlPrbUsedSum", "pmLicDlPrbUsedSamp"],
     "f": lambda v, p: _ratio(v.get("pmLicDlPrbUsedSum"), v.get("pmLicDlPrbUsedSamp"), 1.0)},
    {"id": "ul_prb", "title": "UL PRB usage (licensed)", "unit": "PRB", "groups": ["BbProcessingResource"],
     "counters": ["pmLicUlPrbUsedSum", "pmLicUlPrbUsedSamp"],
     "f": lambda v, p: _ratio(v.get("pmLicUlPrbUsedSum"), v.get("pmLicUlPrbUsedSamp"), 1.0)},
    {"id": "power", "title": "Power consumption", "unit": "W", "groups": ["ConsumedEnergyMeasurement"],
     "counters": ["pmConsumedEnergy"], "agg": "sum",
     "f": lambda v, p: None if v.get("pmConsumedEnergy") is None else v["pmConsumedEnergy"] * 3600.0 / p},
    {"id": "eth_in", "title": "Ethernet in", "unit": "Mbit/s", "groups": ["EthernetPort"],
     "counters": ["ifHCInOctets"], "agg": "sum",
     "f": lambda v, p: None if v.get("ifHCInOctets") is None else v["ifHCInOctets"] * 8 / p / 1e6},
    {"id": "eth_out", "title": "Ethernet out", "unit": "Mbit/s", "groups": ["EthernetPort"],
     "counters": ["ifHCOutOctets"], "agg": "sum",
     "f": lambda v, p: None if v.get("ifHCOutOctets") is None else v["ifHCOutOctets"] * 8 / p / 1e6},
    {"id": "rilink_restart", "title": "RiLink restarts", "unit": "count", "groups": ["RiLink"],
     "counters": ["pmLinkRestart"], "agg": "sum",
     "f": lambda v, p: v.get("pmLinkRestart")},
    # ---------------------------------------------------------------- NR (gNodeB)
    {"id": "nr_cell_avail", "title": "NR cell availability", "unit": "%", "groups": [NR_DU_CELL],
     "counters": ["pmCellDowntimeAuto", "pmCellDowntimeMan"], "agg": "avg",
     "f": _avail},
    {"id": "nr_rrc_sr", "title": "NR RRC setup success rate", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmRrcConnEstabSucc", "pmRrcConnEstabAtt", "pmRrcConnEstabAttReatt"],
     "f": lambda v, p: _ratio(v.get("pmRrcConnEstabSucc"), _sub(v.get("pmRrcConnEstabAtt"), v.get("pmRrcConnEstabAttReatt")))},
    {"id": "nr_ng_sr", "title": "NR NG signalling setup success rate", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmNgSigConnEstabSucc", "pmNgSigConnEstabAtt"],
     "f": lambda v, p: _ratio(v.get("pmNgSigConnEstabSucc"), v.get("pmNgSigConnEstabAtt"))},
    {"id": "nr_ue_ctxt_sr", "title": "NR UE context setup success rate (CU)", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmUeCtxtEstabSucc", "pmUeCtxtEstabAtt"],
     "f": lambda v, p: _ratio(v.get("pmUeCtxtEstabSucc"), v.get("pmUeCtxtEstabAtt"))},
    {"id": "nr_du_ue_ctxt_sr", "title": "NR F1 UE context setup success rate (DU)", "unit": "%", "groups": [NR_DU_CELL],
     "counters": ["pmUeCtxtSetupSucc", "pmUeCtxtSetupAtt"],
     "f": lambda v, p: _ratio(v.get("pmUeCtxtSetupSucc"), v.get("pmUeCtxtSetupAtt"))},
    # per-5QI PDFs: the stored value is the total over all 5QI bins
    {"id": "nr_drb_sr", "title": "NR DRB setup success rate", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmDrbEstabSucc5qi", "pmDrbEstabAtt5qi"],
     "f": lambda v, p: _ratio(v.get("pmDrbEstabSucc5qi"), v.get("pmDrbEstabAtt5qi"))},
    {"id": "nr_endc_sr", "title": "EN-DC setup success rate (NR SgNB)", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmEndcSetupUeSucc", "pmEndcSetupUeAtt"],
     "f": lambda v, p: _ratio(v.get("pmEndcSetupUeSucc"), v.get("pmEndcSetupUeAtt"))},
    {"id": "nr_ho_intra_sr", "title": "NR intra-gNodeB HO success rate", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmHoExeSuccOutIntraGnb", "pmHoExeAttOutIntraGnb"],
     "f": lambda v, p: _ratio(v.get("pmHoExeSuccOutIntraGnb"), v.get("pmHoExeAttOutIntraGnb"))},
    {"id": "nr_ho_inter_sr", "title": "NR inter-gNodeB HO success rate", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmHoExeSuccOutInterGnb", "pmHoExeAttOutInterGnb"],
     "f": lambda v, p: _ratio(v.get("pmHoExeSuccOutInterGnb"), v.get("pmHoExeAttOutInterGnb"))},
    {"id": "nr_ho_eutran_sr", "title": "NR to LTE HO success rate", "unit": "%", "groups": [NR_CU_CELL],
     "counters": ["pmHoExeSuccOutEutran", "pmHoExeAttOutEutran"],
     "f": lambda v, p: _ratio(v.get("pmHoExeSuccOutEutran"), v.get("pmHoExeAttOutEutran"))},
    # MAC volumes are in bytes
    {"id": "nr_dl_vol", "title": "NR DL MAC volume", "unit": "MB", "groups": [NR_DU_CELL],
     "counters": ["pmMacVolDl"], "agg": "sum",
     "f": lambda v, p: _mul(v.get("pmMacVolDl"), 1e-6)},
    {"id": "nr_ul_vol", "title": "NR UL MAC volume", "unit": "MB", "groups": [NR_DU_CELL],
     "counters": ["pmMacVolUl"], "agg": "sum",
     "f": lambda v, p: _mul(v.get("pmMacVolUl"), 1e-6)},
    # bytes * 8 / (time in 125 µs units * 125e-6 s) / 1e6 -> Mbit/s
    {"id": "nr_dl_ue_thp", "title": "NR DL user throughput", "unit": "Mbit/s", "groups": [NR_DU_CELL],
     "counters": ["pmMacVolDlDrb", "pmMacTimeDlDrb"],
     "f": lambda v, p: _ratio(_mul(v.get("pmMacVolDlDrb"), 8e-6), _mul(v.get("pmMacTimeDlDrb"), NR_MAC_TIME_UNIT_S), 1.0)},
    {"id": "nr_ul_ue_thp", "title": "NR UL user throughput", "unit": "Mbit/s", "groups": [NR_DU_CELL],
     "counters": ["pmMacVolUlResUe", "pmMacTimeUlResUe"],
     "f": lambda v, p: _ratio(_mul(v.get("pmMacVolUlResUe"), 8e-6), _mul(v.get("pmMacTimeUlResUe"), NR_MAC_TIME_UNIT_S), 1.0)},
    {"id": "nr_conn_users", "title": "NR connected users (avg, SA + EN-DC)", "unit": "UEs", "groups": [NR_CUCP],
     "counters": ["pmRrcConnLevelSumSa", "pmRrcConnLevelSumEnDc", "pmRrcConnLevelSamp"],
     "f": lambda v, p: _ratio(_g(v, "pmRrcConnLevelSumSa", "pmRrcConnLevelSumEnDc"), v.get("pmRrcConnLevelSamp"), 1.0)},
    # sum of the SA and EN-DC peaks: an upper bound of the combined peak
    {"id": "nr_conn_users_max", "title": "NR connected users (max, SA + EN-DC)", "unit": "UEs", "groups": [NR_CUCP],
     "counters": ["pmRrcConnLevelMaxSa", "pmRrcConnLevelMaxEnDc"], "agg": "max",
     "f": lambda v, p: _g(v, "pmRrcConnLevelMaxSa", "pmRrcConnLevelMaxEnDc")},
]


def kpi_list() -> list[dict]:
    """KPI definitions; has_data says whether any of the KPI's PM groups was ever stored for this device."""
    try:
        seen = {r["grp"] for r in db.query("SELECT DISTINCT grp FROM pm")}
    except Exception:
        seen = None
    return [{**{k: v for k, v in x.items() if k != "f"}, "has_data": True if seen is None else any(g in seen for g in x["groups"])}
            for x in KPIS]


def kpi(kpi_id: str, t0: float, t1: float, per: str = "mo", ldn: str | None = None) -> dict:
    k = next((x for x in KPIS if x["id"] == kpi_id), None)
    if k is None:
        raise KeyError(kpi_id)
    q = ("SELECT ts, ldn, counter, value FROM pm WHERE ts BETWEEN ? AND ? AND grp IN (%s) AND counter IN (%s)"
         % (",".join("?" * len(k["groups"])), ",".join("?" * len(k["counters"]))))
    params: list = [t0, t1] + k["groups"] + k["counters"]
    if ldn:
        q += " AND ldn LIKE ?"
        params.append(ldn.replace("*", "%"))
    data: dict = {}
    for r in db.query(q, params):
        data.setdefault(r["ts"], {}).setdefault(r["ldn"], {})[r["counter"]] = r["value"]
    period = 900.0
    out: dict[str, list] = {}
    for ts in sorted(data):
        mos = data[ts]
        if per == "total":
            agg: dict[str, float] = {}
            for vals in mos.values():
                for c, v in vals.items():
                    if v is None:
                        continue
                    if k.get("agg") == "max":
                        agg[c] = max(agg.get(c, v), v)
                    else:
                        agg[c] = agg.get(c, 0.0) + v
            val = k["f"](agg, period)
            if k.get("agg") == "avg" and val is not None:
                vals = [k["f"](v, period) for v in mos.values()]
                vals = [x for x in vals if x is not None]
                val = sum(vals) / len(vals) if vals else None
            out.setdefault("Total", []).append([ts, _clean(val)])
        else:
            for l, vals in mos.items():
                out.setdefault(l, []).append([ts, _clean(k["f"](vals, period))])
    return {"kpi": {kk: vv for kk, vv in k.items() if kk != "f"}, "series": out}


def _clean(v):
    if v is None or (isinstance(v, float) and (math.isnan(v) or math.isinf(v))):
        return None
    return round(v, 4)
