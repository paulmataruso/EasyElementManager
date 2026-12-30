"""Site report: the data behind the printable report page (/report), one read-only call per section.

Each call reads the node fresh: one NETCONF get per section through ``node.multi_get`` (every class path of the
listed classes in one filter), plus the TN connector facts of ``hardware.snapshot`` (the ECLI/COLI show commands the
Equipment page uses), the BrM read of the Backups page, this manager's vault, file server and journal. Nothing here
writes to the node.

Rows are ``{dn, id, a}`` with the attributes as the node returns them; ``units`` gives the model's unit of each
attribute that has one, so the page can show values unchanged and label them.
"""

import logging
import os
import re
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from . import backups as bk
from . import db, hardware, nr
from .api import ALARM_PATH, S, guard
from .devices import current_user, device_ctx
from .tasks import lte_band
from .tasks_swup import transfer_packages

log = logging.getLogger("report")
router = APIRouter(prefix="/api/report", dependencies=[Depends(device_ctx)])

ME = "ManagedElement=1"
RELEASE_RX = re.compile(r"\b(\d{2}\.Q[1-4])\b", re.I)
SEV_ORDER = {"CRITICAL": 0, "MAJOR": 1, "MINOR": 2, "WARNING": 3, "INDETERMINATE": 4, "CLEARED": 5}


# =================================================================== helpers
def _id(dn: str) -> str:
    return dn.rsplit("=", 1)[-1]


def _cls(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _refs(v: Any) -> list[str]:
    if isinstance(v, str):
        return [v] if v.startswith("ManagedElement=") else []
    if isinstance(v, list):
        return [x for i in v for x in _refs(i)]
    return []


def _fru_of(dn: str) -> str | None:
    m = re.match(r"(.*?,FieldReplaceableUnit=[^,]+)", dn or "")
    return m.group(1) if m else None


def _release(*texts: Any) -> str | None:
    """'SW package for system release 20.Q4' -> '20.Q4'."""
    for t in texts:
        m = RELEASE_RX.search(str(t or ""))
        if m:
            return m.group(1).upper()
    return None


def _mask(uri: Any) -> Any:
    """Drop a password from a URI (user:secret@host -> user@host)."""
    return re.sub(r"(//[^/:@]+):[^@/]*@", r"\1@", uri) if isinstance(uri, str) else uri


UNIT_RX = re.compile(r"\bUnit:\s*((?:\d+(?:\.\d+)?\s*)?[A-Za-z%/][\w%/]*)")


def _desc_unit(desc: Any) -> str | None:
    """'... Unit: 0.1 Gbps' -> '0.1 Gbps' (units the model only states in the description)."""
    m = UNIT_RX.search(str(desc or ""))
    return m.group(1).strip() if m else None


def _units(node, q: str | None, cls: str, attrs: list[str] | None = None) -> dict[str, str]:
    c = node.mom.cls(q) if q else None
    c = c or node.mom.cls(cls) or {}
    out = {}
    for a in c.get("attributes", []):
        if attrs is not None and a["name"] not in attrs:
            continue
        u = (a.get("type") or {}).get("unit") or a.get("unit") or _desc_unit(a.get("description"))
        if u:
            out[a["name"]] = u
    return out


def _member_unit(node, struct: str, member: str) -> str | None:
    s = (node.mom.structs or {}).get(struct) or {}
    m = next((x for x in s.get("members", []) if x.get("name") == member), None)
    return ((m or {}).get("type") or {}).get("unit") or _desc_unit((m or {}).get("description"))


def _nested(a: str, b: str) -> bool:
    return a == b or a.startswith(b + ",") or b.startswith(a + ",")


def _read(node, specs: list[tuple[str, list[str] | None]]) -> dict[str, dict]:
    """Every instance of each (simple) class, from every class path the MO index knows for it, in as few NETCONF gets
    as possible. Returns {cls: {"rows": [{dn, id, a}], "units": {attr: unit}}}; a class with no instance gives no rows.

    A class and one of its descendants never share a get: COM then answers only the parent instances that have such
    a descendant (FieldReplaceableUnit + FieldReplaceableUnit,SfpModule drops every unit without an SFP)."""
    plan: list[tuple[str, str, list[str] | None]] = []
    for cls, attrs in specs:
        for p in node.class_paths(cls):
            plan.append((cls, p, attrs))
    groups: list[list[tuple[str, str, list[str] | None]]] = []
    for item in plan:
        g = next((g for g in groups if not any(_nested(item[1], x[1]) for x in g)), None)
        if g is None:
            groups.append([item])
        else:
            g.append(item)
    res: dict[str, list[dict]] = {}
    for g in groups:
        res.update(node.multi_get([(p, a) for _, p, a in g]))
    out: dict[str, dict] = {cls: {"rows": [], "units": {}} for cls, _ in specs}
    for cls, p, _ in plan:
        for r in res.get(p, []):
            out[cls]["rows"].append({"dn": r["dn"], "id": _id(r["dn"]), "a": r["attributes"]})
    for cls, attrs in specs:
        rows = out[cls]["rows"]
        rows.sort(key=lambda r: r["dn"])
        q = (node.index.mos.get(rows[0]["dn"]) or {}).get("q") if rows else None
        out[cls]["units"] = _units(node, q, cls, attrs)
    return out


def _rows(t: dict, cls: str) -> list[dict]:
    return (t.get(cls) or {}).get("rows", [])


def _by_dn(t: dict, *classes: str) -> dict[str, dict]:
    return {r["dn"]: r["a"] for c in classes for r in _rows(t, c)}


def _count_states(rows: list[dict], attr: str = "operationalState") -> dict:
    out = {"total": len(rows), "enabled": 0, "disabled": 0, "other": 0}
    for r in rows:
        v = r["a"].get(attr)
        out["enabled" if v == "ENABLED" else "disabled" if v == "DISABLED" else "other"] += 1
    return out


def _pci(a: dict) -> int | None:
    g, s = a.get("physicalLayerCellIdGroup"), a.get("physicalLayerSubCellId")
    try:
        return int(g) * 3 + int(s or 0) if g is not None else None
    except (TypeError, ValueError):
        return None


def _manager_version() -> str | None:
    for k in ("EEM_VERSION", "APP_VERSION"):
        v = (os.environ.get(k) or "").strip()
        if v:
            return v
    return None


def _running_up(ups: list[dict], swv: list[dict]) -> dict | None:
    """The upgrade package the node runs (COMMIT_COMPLETED; the newest one if several), else the newest SwVersion."""
    done = [u for u in ups if u["a"].get("state") == "COMMIT_COMPLETED"]
    if done:
        return max(done, key=lambda u: str(u["a"].get("created") or ""))
    if swv:
        return max(swv, key=lambda s: str(s["a"].get("timeOfActivation") or ""))
    return None


def _ad(a: dict) -> dict:
    ad = a.get("administrativeData")
    ad = (ad[0] if ad else {}) if isinstance(ad, list) else (ad or {})
    return {"name": ad.get("productName"), "number": ad.get("productNumber"), "revision": ad.get("productRevision"),
            "description": ad.get("description"), "date": ad.get("productionDate"), "type": ad.get("type")}


def _brm(node) -> tuple[dict | None, str | None]:
    try:
        return bk.brm_state(node, live=True), None
    except Exception as e:  # the vault part still matters
        log.info("report: BrM read failed: %s", e)
        return None, str(e)


# =================================================================== sections
ME_ATTRS = ["managedElementId", "userLabel", "networkManagedElementId", "siteLocation", "locationName", "logicalName",
            "dnPrefix", "managedElementType", "release", "swVersion", "vendorName", "productIdentity",
            "localDateTime", "timeZone", "dateTimeOffset", "managedElementTypeList"]


def sec_cover(rt, user: str) -> dict:
    node = rt.node
    t = _read(node, [("ManagedElement", ME_ATTRS),
                     ("FieldReplaceableUnit", ["productData", "userLabel"]),
                     ("UpgradePackage", ["state", "administrativeData", "created"]),
                     ("SwVersion", ["administrativeData", "timeOfActivation", "timeOfInstallation"]),
                     ("NodeSupport", ["release"]),
                     ("ENodeBFunction", ["eNBId", "eNodeBPlmnId"]),
                     ("GNBDUFunction", ["gNBId", "gNBIdLength", "gNBDUId"])])
    me = (_rows(t, "ManagedElement") or [{"a": {}}])[0]["a"]
    frus = _rows(t, "FieldReplaceableUnit")
    bb = next((f for f in frus if str((f["a"].get("productData") or {}).get("productName") or "").lower().startswith("baseband")),
              next((f for f in frus if f["id"] == "1"), None))
    pd = (bb or {}).get("a", {}).get("productData") or {}
    run = _running_up(_rows(t, "UpgradePackage"), _rows(t, "SwVersion"))
    ad = _ad(run["a"]) if run else {}
    nid = me.get("networkManagedElementId")
    name = (me.get("userLabel") or (nid if nid and nid != "1" else None) or me.get("logicalName")
            or rt.settings.node.name or f"ManagedElement={me.get('managedElementId') or '1'}")
    enb = (_rows(t, "ENodeBFunction") or [{"a": {}}])[0]["a"]
    gnb = (_rows(t, "GNBDUFunction") or [{"a": {}}])[0]["a"]
    return {
        "name": name,
        "host": rt.settings.node.host,
        "manager_name": rt.settings.node.name,
        "me": me,
        "baseband": {"dn": bb["dn"] if bb else None, "name": pd.get("productName"), "number": pd.get("productNumber"),
                     "revision": pd.get("productRevision"), "serial": pd.get("serialNumber"),
                     "date": pd.get("productionDate")},
        "software": {"dn": run["dn"] if run else None, "id": run["id"] if run else None, "state": (run or {}).get("a", {}).get("state"),
                     "name": ad.get("name"), "number": ad.get("number"), "revision": ad.get("revision"),
                     "description": ad.get("description"),
                     "release": me.get("release") or _release(ad.get("description")),
                     "node_support_release": ((_rows(t, "NodeSupport") or [{"a": {}}])[0]["a"]).get("release")},
        "enb": {"id": enb.get("eNBId"), "plmn": enb.get("eNodeBPlmnId")} if _rows(t, "ENodeBFunction") else None,
        "gnb": {"id": gnb.get("gNBId"), "length": gnb.get("gNBIdLength"), "du": gnb.get("gNBDUId")} if _rows(t, "GNBDUFunction") else None,
        "manager_version": _manager_version(),
        "user": user,
        "generated": time.time(),
    }


def sec_summary(rt, user: str) -> dict:
    node = rt.node
    st = ["administrativeState", "operationalState"]
    t = _read(node, [("Fm", ["sumCritical", "sumMajor", "sumMinor", "sumWarning", "totalActive", "lastChanged"]),
                     ("EUtranCellFDD", st), ("EUtranCellTDD", st), ("NRCellDU", st),
                     ("EthernetPort", st + ["operOperatingMode"]),
                     ("RadioEquipmentClock", ["radioClockState", "clockOperQuality"]),
                     ("NtpServer", ["serverAddress", "administrativeState"]),
                     ("Lm", ["lmState"]), ("FeatureState", ["featureState"]),
                     ("TermPointToMme", st), ("TermPointToAmf", st), ("FieldReplaceableUnit", st)])
    fm = (_rows(t, "Fm") or [{"a": {}}])[0]["a"]
    lte = _rows(t, "EUtranCellFDD") + _rows(t, "EUtranCellTDD")
    clk = (_rows(t, "RadioEquipmentClock") or [{"a": None}])[0]["a"]
    ntp: dict[str, dict] = {}
    for r in _rows(t, "NtpServer"):   # SysM=1,NtpServer and SysM=1,TimeM=1,Ntp=1,NtpServer often name the same server
        k = str(r["a"].get("serverAddress") or r["dn"])
        ntp.setdefault(k, {"address": r["a"].get("serverAddress"), "admin": [], "dns": []})
        ntp[k]["admin"].append(r["a"].get("administrativeState"))
        ntp[k]["dns"].append(r["dn"])
    brm, brm_err = _brm(node)
    last_bk = (brm["backups"][-1] if brm and brm["backups"] else None)
    vault = bk.vault_list()
    lm = (_rows(t, "Lm") or [{"a": None}])[0]["a"]
    fs = _rows(t, "FeatureState")
    return {
        "alarms": {k: fm.get(k) for k in ("sumCritical", "sumMajor", "sumMinor", "sumWarning", "totalActive", "lastChanged")} if fm else None,
        "cells": {"lte": _count_states(lte), "nr": _count_states(_rows(t, "NRCellDU"))},
        "tn_ports": {**_count_states(_rows(t, "EthernetPort")),
                     "ports": [{"id": r["id"], "oper": r["a"].get("operationalState"), "speed": r["a"].get("operOperatingMode")}
                               for r in _rows(t, "EthernetPort")]},
        "units": _count_states(_rows(t, "FieldReplaceableUnit")),
        "core": {"mme": _count_states(_rows(t, "TermPointToMme")), "amf": _count_states(_rows(t, "TermPointToAmf"))},
        "sync": {"state": clk.get("radioClockState"), "quality": clk.get("clockOperQuality")} if clk else None,
        "ntp": list(ntp.values()),
        "node_backup": {"name": last_bk["name"], "ts": last_bk["ts"], "time": last_bk["creationTime"],
                        "count": len(brm["backups"])} if last_bk else None,
        "node_backup_error": brm_err,
        "vault": {"name": vault[0].get("name"), "ts": vault[0].get("ts"), "count": len(vault)} if vault else None,
        "license": {"state": lm.get("lmState"), "active": sum(1 for r in fs if r["a"].get("featureState") == "ACTIVATED"),
                    "features": len(fs)} if lm else None,
        "server_time": time.time(),
    }


def sec_hardware(rt, user: str) -> dict:
    node = rt.node
    t = _read(node, [("FieldReplaceableUnit", None), ("HwItem", None), ("SfpModule", None), ("TnPort", None),
                     ("EthernetPort", ["operationalState", "admOperatingMode", "operOperatingMode", "autoNegEnable", "encapsulation"]),
                     ("RfPort", ["dlFrequencyRanges", "ulFrequencyRanges", "operationalState"]),
                     ("Transceiver", ["dlFrequencyRanges", "ulFrequencyRanges", "operationalState"]),
                     ("RfBranch", ["rfPortRef"]), ("MulticastAntennaBranch", ["transceiverRef"]),
                     ("SectorEquipmentFunction", ["userLabel", "rfBranchRef", "eUtranFqBands", "nRFqBands", "operationalState"]),
                     ("RiLink", ["operationalState", "riPortRef1", "riPortRef2", "linkRate"])])
    mos = node.index.mos   # refreshed by the read above for these classes
    frus = _rows(t, "FieldReplaceableUnit")
    units = []
    for f in frus:
        a = f["a"]
        pd = a.get("productData") or {}
        units.append({"dn": f["dn"], "id": f["id"], "name": pd.get("productName"), "number": pd.get("productNumber"),
                      "revision": pd.get("productRevision"), "serial": pd.get("serialNumber"), "date": pd.get("productionDate"),
                      "position": a.get("positionRef"), "userLabel": a.get("userLabel"),
                      "admin": a.get("administrativeState"), "oper": a.get("operationalState")})
    inventory = []
    for h in _rows(t, "HwItem"):
        a = h["a"]
        pd = a.get("productData") or {}
        pi = a.get("productIdentity") or {}
        inventory.append({"dn": h["dn"], "id": h["id"], "type": a.get("hwType"), "name": a.get("hwName"),
                          "vendor": a.get("vendorName"), "model": a.get("hwModel"),
                          "number": pd.get("productNumber") or pi.get("productNumber"),
                          "revision": pd.get("productRevision") or pi.get("productRevision"),
                          "serial": a.get("serialNumber"), "date": a.get("dateOfManufacture") or pd.get("productionDate"),
                          "equipment": _refs(a.get("equipmentMoRef"))})
    inventory.sort(key=lambda x: (str(x["type"] or ""), str(x["name"] or ""), x["id"]))

    sfps = []
    for s in _rows(t, "SfpModule"):
        a = s["a"]
        pd = a.get("productData") or {}
        fru = _fru_of(s["dn"])
        sfps.append({"dn": s["dn"], "id": s["id"], "unit": _id(fru) if fru else None,
                     "unit_name": ((mos.get(fru) or {}).get("a") or {}).get("productData", {}).get("productName") if fru else None,
                     "used_by": [_cls(x) + "=" + _id(x) for x in _refs(a.get("reservedBy"))],
                     "vendor": pd.get("manufacturerId"), "part": pd.get("manufacturerDesignation"),
                     "number": pd.get("productNumber"), "revision": pd.get("productRevision"),
                     "rate": pd.get("negotiatedBitRate"), "serial": pd.get("serialNumber"), "date": pd.get("productionDate"),
                     "oper": a.get("operationalState")})

    # TN connectors: ECLI "show port details" knows every connector (modelled or not) and its SFP
    tn, tn_src = [], None
    try:
        snap = hardware.snapshot(rt, wait=25)
        src = next((x for x in snap.get("cli", {}).get("sources", []) if x.get("id") == "ports"), None)
        tn_src = {"ok": bool(src and src.get("ok")), "error": (src or {}).get("error"), "ts": (src or {}).get("ts"),
                  "cmd": (src or {}).get("cmd")}
        for x in snap.get("items", []):
            if x.get("kind") != "tn-port":
                continue
            d = x.get("detail") or {}
            info = ((d.get("sfp") or {}).get("info")) or {}
            eth = next((m["dn"] for m in x.get("mos", []) if m.get("role") == "EthernetPort" and m.get("exists")), None)
            tn.append({"port": x.get("label"), "type": d.get("type"), "enabled": d.get("enabled"), "link": d.get("link"),
                       "speed": (d.get("state") or {}).get("speed"), "cfg_speed": (d.get("config") or {}).get("speed"),
                       "autoneg": (d.get("config") or {}).get("autoneg"), "mac": d.get("mac"),
                       "sfp_present": (d.get("sfp") or {}).get("present"),
                       "sfp": {"vendor": info.get("vendor"), "part": info.get("pn"), "speed": info.get("speed"),
                               "nominal": info.get("brNominal"), "compliance": info.get("compliance"),
                               "serial": info.get("serial"), "rev": info.get("rev")} if info else None,
                       "ethernet_port": eth, "modelled": x.get("modelled"), "state": (x.get("state") or {}).get("text")})
    except Exception as e:
        tn_src = {"ok": False, "error": str(e)[:300]}
    if not tn:   # CLI unavailable: the modelled TN ports only
        eth_by_tn = {}
        for e in _rows(t, "EthernetPort"):
            for r in _refs(e["a"].get("encapsulation")):
                eth_by_tn[r] = e
        for p in _rows(t, "TnPort"):
            e = eth_by_tn.get(p["dn"])
            sm = next((s for s in sfps if s["dn"] in _refs(p["a"].get("sfpModuleRef"))), None)
            tn.append({"port": p["id"], "type": None, "enabled": None, "link": None,
                       "speed": (e or {}).get("a", {}).get("operOperatingMode"),
                       "cfg_speed": (e or {}).get("a", {}).get("admOperatingMode"),
                       "autoneg": (e or {}).get("a", {}).get("autoNegEnable"), "mac": None, "sfp_present": bool(sm),
                       "sfp": {"vendor": sm["vendor"], "part": sm["part"], "speed": None, "nominal": sm["rate"],
                               "compliance": None, "serial": sm["serial"], "rev": sm["revision"]} if sm else None,
                       "ethernet_port": e["dn"] if e else None, "modelled": True,
                       "state": (e or {}).get("a", {}).get("operationalState")})

    # radios: every unit with RF ports or transceivers, or behind a sector
    sefs = _rows(t, "SectorEquipmentFunction")
    radio_dns: dict[str, dict] = {}
    for s in sefs:
        for r in nr.radio_units(mos, s["dn"]):
            radio_dns.setdefault(r["dn"], {"sectors": []})["sectors"].append(s)
    ranges: dict[str, dict] = {}
    for c in ("RfPort", "Transceiver"):
        for r in _rows(t, c):
            f = _fru_of(r["dn"])
            if not f:
                continue
            radio_dns.setdefault(f, {"sectors": []})
            g = ranges.setdefault(f, {"dl": [], "ul": [], "ports": []})
            g["ports"].append(f"{c}={r['id']}")
            for k, attr in (("dl", "dlFrequencyRanges"), ("ul", "ulFrequencyRanges")):
                for v in (r["a"].get(attr) if isinstance(r["a"].get(attr), list) else [r["a"].get(attr)]):
                    v = str(v or "").strip()
                    if v and v not in g[k]:
                        g[k].append(v)
    radios = []
    for f, info in sorted(radio_dns.items()):
        a = (mos.get(f) or {}).get("a") or {}
        pd = a.get("productData") or {}
        lte_b, nr_b = {}, {}
        for s in info["sectors"]:
            for b in nr.parse_fq_bands(s["a"].get("eUtranFqBands")):
                lte_b.setdefault(b["band"], b["support"])
            for b in nr.parse_fq_bands(s["a"].get("nRFqBands")):
                nr_b.setdefault(b["band"], b["support"])
        g = ranges.get(f) or {"dl": [], "ul": [], "ports": []}
        radios.append({"dn": f, "id": _id(f), "name": pd.get("productName"), "number": pd.get("productNumber"),
                       "revision": pd.get("productRevision"), "serial": pd.get("serialNumber"),
                       "oper": a.get("operationalState"),
                       "sectors": [{"id": s["id"], "label": s["a"].get("userLabel")} for s in info["sectors"]],
                       "lte_bands": [{"band": b, "support": v} for b, v in sorted(lte_b.items())],
                       "nr_bands": [{"band": b, "support": v} for b, v in sorted(nr_b.items())],
                       "dl": g["dl"], "ul": g["ul"], "ports": g["ports"]})
    links = [{"id": r["id"], "oper": r["a"].get("operationalState"), "rate": r["a"].get("linkRate"),
              "a": r["a"].get("riPortRef1"), "b": r["a"].get("riPortRef2")} for r in _rows(t, "RiLink")]
    return {"units": units, "inventory": inventory, "sfps": sfps, "tn": tn, "tn_source": tn_src, "radios": radios,
            "ri_links": links, "ri_units": (t.get("RiLink") or {}).get("units", {}),
            "sfp_rate_unit": _member_unit(node, "ReqSfpModule:SfpProductData", "negotiatedBitRate")}


def sec_software(rt, user: str) -> dict:
    node = rt.node
    t = _read(node, [("SwVersion", ["administrativeData", "timeOfInstallation", "timeOfActivation", "timeOfDeactivation"]),
                     ("UpgradePackage", ["state", "administrativeData", "created", "uri", "activationStep"]),
                     ("SwM", ["fallbackTimer", "timeRemainingBeforeFallback", "defaultUri"]),
                     ("ManagedElement", ["release", "swVersion"])])
    ups, swv = _rows(t, "UpgradePackage"), _rows(t, "SwVersion")
    run = _running_up(ups, swv)
    me = (_rows(t, "ManagedElement") or [{"a": {}}])[0]["a"]

    def one(r: dict, kind: str) -> dict:
        ad = _ad(r["a"])
        return {"dn": r["dn"], "id": r["id"], "kind": kind, **ad, "release": _release(ad.get("description")),
                "state": r["a"].get("state"), "created": r["a"].get("created"), "uri": _mask(r["a"].get("uri")),
                "installed": r["a"].get("timeOfInstallation"), "activated": r["a"].get("timeOfActivation"),
                "deactivated": r["a"].get("timeOfDeactivation"),
                "running": bool(run) and (r["id"] == run["id"])}

    pkgs, pkg_err = [], None
    try:
        for p in transfer_packages(rt.troot):
            pr = p.get("product") or {}
            pkgs.append({"name": p.get("name"), "path": p.get("path"), "kind": p.get("kind"), "size": p.get("size"),
                         "files": p.get("files"), "number": pr.get("number"), "revision": pr.get("revision"),
                         "product": pr.get("name"), "type": pr.get("type"), "date": pr.get("date"),
                         "description": pr.get("description"),
                         # the package listing may carry the release itself; else read it from the description
                         "release": p.get("release") or pr.get("release") or _release(pr.get("description"), p.get("name")),
                         "problem": p.get("problem")})
    except Exception as e:
        pkg_err = str(e)
    swm = (_rows(t, "SwM") or [{"a": {}}])[0]["a"]
    return {"running": one(run, "UpgradePackage" if run in ups else "SwVersion") if run else None,
            "release": me.get("release"), "sw_version": me.get("swVersion"),
            "versions": [one(r, "SwVersion") for r in swv], "packages": [one(r, "UpgradePackage") for r in ups],
            "swm": {"defaultUri": _mask(swm.get("defaultUri")), "fallbackTimer": swm.get("fallbackTimer")},
            "swm_units": (t.get("SwM") or {}).get("units", {}),
            "server": pkgs, "server_error": pkg_err}


def sec_licenses(rt, user: str) -> dict:
    node = rt.node
    t = _read(node, [("Lm", None), ("KeyFileInformation", None),
                     ("FeatureState", ["featureState", "licenseState", "serviceState", "description", "keyId"]),
                     ("CapacityState", ["description", "keyId", "currentCapacityLimit", "grantedCapacityLevel",
                                        "capacityUnit", "licenseState", "serviceState", "licensedCapacityLimitReached"]),
                     ("FeatureKey", ["expiration", "validFrom"])])
    lm = (_rows(t, "Lm") or [{"a": None}])[0]["a"]
    kf = (_rows(t, "KeyFileInformation") or [{"a": None}])[0]["a"]
    feats = [{"id": r["id"], "keyId": r["a"].get("keyId"), "description": r["a"].get("description"),
              "feature": r["a"].get("featureState"), "license": r["a"].get("licenseState"), "service": r["a"].get("serviceState")}
             for r in _rows(t, "FeatureState")]
    feats.sort(key=lambda f: (f["feature"] != "ACTIVATED", str(f["description"] or "").lower(), f["id"]))
    caps = [{"id": r["id"], **r["a"]} for r in _rows(t, "CapacityState")]
    caps.sort(key=lambda c: str(c.get("description") or c["id"]).lower())
    keys = _rows(t, "FeatureKey")
    exp = sorted(str(k["a"].get("expiration")) for k in keys if k["a"].get("expiration"))
    return {"lm": lm, "key_file": kf, "features": feats, "capacities": caps,
            "counts": {"features": len(feats), "active": sum(1 for f in feats if f["feature"] == "ACTIVATED"),
                       "licensed_inactive": sum(1 for f in feats if f["feature"] != "ACTIVATED" and f["license"] == "ENABLED"),
                       "unlicensed": sum(1 for f in feats if f["feature"] != "ACTIVATED" and f["license"] != "ENABLED"),
                       "keys": len(keys), "first_expiry": exp[0] if exp else None, "expiring": len(exp)},
            "units": {**(t.get("CapacityState") or {}).get("units", {})}}


def sec_radio(rt, user: str) -> dict:
    node = rt.node
    cell = ["userLabel", "administrativeState", "operationalState", "availabilityStatus", "cellId", "tac",
            "physicalLayerCellIdGroup", "physicalLayerSubCellId", "sectorCarrierRef", "freqBand", "cellBarred",
            "activePlmnList"]
    t = _read(node, [("EUtranCellFDD", cell + ["earfcndl", "earfcnul", "dlChannelBandwidth", "ulChannelBandwidth"]),
                     ("EUtranCellTDD", cell + ["earfcn", "channelBandwidth", "subframeAssignment", "specialSubframePattern"]),
                     ("SectorCarrier", ["sectorFunctionRef", "configuredMaxTxPower", "noOfTxAntennas", "noOfRxAntennas",
                                        "operationalState"]),
                     ("SectorEquipmentFunction", ["userLabel", "administrativeState", "operationalState", "rfBranchRef",
                                                  "eUtranFqBands", "nRFqBands", "availableHwOutputPower",
                                                  "configuredOutputPower", "mixedModeRadio", "reservedBy"]),
                     ("RfBranch", ["rfPortRef"]), ("MulticastAntennaBranch", ["transceiverRef"]),
                     ("ENodeBFunction", ["eNBId", "eNodeBPlmnId", "userLabel"]),
                     ("NRCellDU", ["administrativeState", "operationalState", "availabilityStatus", "cellLocalId", "nRPCI",
                                   "nRTAC", "ssbFrequency", "nRSectorCarrierRef", "bandList", "userLabel"]),
                     ("NRSectorCarrier", ["arfcnDL", "arfcnUL", "bSChannelBwDL", "bSChannelBwUL", "configuredMaxTxPower",
                                          "sectorEquipmentFunctionRef", "administrativeState", "operationalState"]),
                     ("GNBDUFunction", ["gNBId", "gNBIdLength", "gNBDUId", "userLabel"])])
    mos = node.index.mos
    sc = _by_dn(t, "SectorCarrier")
    sef = _by_dn(t, "SectorEquipmentFunction")

    def sector_of(sef_dn: str | None) -> dict | None:
        if not sef_dn:
            return None
        a = sef.get(sef_dn) or {}
        return {"id": _id(sef_dn), "label": a.get("userLabel"),
                "radios": [r["product"] or r["id"] for r in nr.radio_units(mos, sef_dn)]}

    lte = []
    for c in ("EUtranCellFDD", "EUtranCellTDD"):
        for r in _rows(t, c):
            a = r["a"]
            fdd = c == "EUtranCellFDD"
            dl = a.get("earfcndl") if fdd else a.get("earfcn")
            try:
                b = lte_band(int(dl)) if dl is not None else None
            except (TypeError, ValueError):
                b = None
            carriers = []
            for s in _refs(a.get("sectorCarrierRef")):
                sa = sc.get(s) or {}
                carriers.append({"id": _id(s), "power_mw": sa.get("configuredMaxTxPower"), "tx": sa.get("noOfTxAntennas"),
                                 "rx": sa.get("noOfRxAntennas"), "sector": sector_of(_refs(sa.get("sectorFunctionRef"))[0]
                                                                                    if _refs(sa.get("sectorFunctionRef")) else None)})
            lte.append({"dn": r["dn"], "id": r["id"], "cls": c, "duplex": "FDD" if fdd else "TDD", "label": a.get("userLabel"),
                        "admin": a.get("administrativeState"), "oper": a.get("operationalState"),
                        "availability": a.get("availabilityStatus"), "cellId": a.get("cellId"), "tac": a.get("tac"),
                        "earfcn_dl": dl, "earfcn_ul": a.get("earfcnul") if fdd else None,
                        "band": a.get("freqBand") or (b[0] if b else None), "dl_mhz": b[1] if b else None,
                        "bw_dl": a.get("dlChannelBandwidth") if fdd else a.get("channelBandwidth"),
                        "bw_ul": a.get("ulChannelBandwidth") if fdd else None,
                        "tdd": {"sa": a.get("subframeAssignment"), "ssp": a.get("specialSubframePattern")} if not fdd else None,
                        "pci": _pci(a), "barred": a.get("cellBarred"), "plmns": a.get("activePlmnList"),
                        "carriers": carriers})
    nsc = _by_dn(t, "NRSectorCarrier")
    nrc = []
    for r in _rows(t, "NRCellDU"):
        a = r["a"]
        cars = []
        for s in _refs(a.get("nRSectorCarrierRef")):
            sa = nsc.get(s) or {}
            sref = _refs(sa.get("sectorEquipmentFunctionRef"))
            cars.append({"id": _id(s), "arfcn_dl": sa.get("arfcnDL"), "arfcn_ul": sa.get("arfcnUL"),
                         "bw_dl": sa.get("bSChannelBwDL"), "bw_ul": sa.get("bSChannelBwUL"),
                         "power_mw": sa.get("configuredMaxTxPower"), "sector": sector_of(sref[0] if sref else None)})
        nrc.append({"dn": r["dn"], "id": r["id"], "label": a.get("userLabel"), "admin": a.get("administrativeState"),
                    "oper": a.get("operationalState"), "availability": a.get("availabilityStatus"),
                    "cellLocalId": a.get("cellLocalId"), "pci": a.get("nRPCI"), "tac": a.get("nRTAC"),
                    "ssb": a.get("ssbFrequency"), "bands": a.get("bandList"), "carriers": cars})
    sectors = []
    for r in _rows(t, "SectorEquipmentFunction"):
        a = r["a"]
        users = [x for x in _refs(a.get("reservedBy"))]
        sectors.append({"dn": r["dn"], "id": r["id"], "label": a.get("userLabel"), "admin": a.get("administrativeState"),
                        "oper": a.get("operationalState"),
                        "radios": [{"id": x["id"], "name": x["product"]} for x in nr.radio_units(mos, r["dn"])],
                        "lte_bands": nr.parse_fq_bands(a.get("eUtranFqBands")), "nr_bands": nr.parse_fq_bands(a.get("nRFqBands")),
                        "hw_power_mw": a.get("availableHwOutputPower"), "configured_power": a.get("configuredOutputPower"),
                        "mixed_mode": a.get("mixedModeRadio"), "used_by": [_cls(x) + "=" + _id(x) for x in users]})
    enb = (_rows(t, "ENodeBFunction") or [{"a": None}])[0]["a"]
    gnb = (_rows(t, "GNBDUFunction") or [{"a": None}])[0]["a"]
    return {"lte": lte, "nr": nrc, "sectors": sectors, "enb": enb, "gnb": gnb,
            "units": {"lte_fdd": (t.get("EUtranCellFDD") or {}).get("units", {}),
                      "lte_tdd": (t.get("EUtranCellTDD") or {}).get("units", {}),
                      "sc": (t.get("SectorCarrier") or {}).get("units", {}),
                      "sef": (t.get("SectorEquipmentFunction") or {}).get("units", {}),
                      "nrsc": (t.get("NRSectorCarrier") or {}).get("units", {})}}


TRANSPORT = [
    ("EthernetPort", ["administrativeState", "operationalState", "availabilityStatus", "admOperatingMode", "operOperatingMode",
                      "autoNegEnable", "mtu", "macAddress", "encapsulation", "userLabel"]),
    ("VlanPort", ["vlanId", "isTagged", "encapsulation", "reservedBy", "userLabel"]),
    ("Bridge", ["port", "userLabel"]),
    ("Router", ["ttl", "hopLimit", "userLabel"]),
    ("InterfaceIPv4", ["operationalState", "encapsulation", "mtu", "loopback", "userLabel"]),
    ("AddressIPv4", ["address", "usedAddress", "configurationMode", "reservedBy"]),
    ("InterfaceIPv6", ["operationalState", "encapsulation", "mtu", "userLabel"]),
    ("AddressIPv6", ["address", "usedAddress", "configurationMode"]),
    ("Dst", ["dst"]),
    ("NextHop", ["address", "adminDistance", "nextHopState", "bfdMonitoring", "reference"]),
    ("SctpEndpoint", ["operationalState", "localIpAddress", "portNumber", "sctpProfile", "reservedBy"]),
    ("SctpAssociation", ["associationState", "localIpAddress", "localPortNumber", "remoteIpAddress", "remotePortNumber"]),
    ("TermPointToMme", ["mmeName", "ipAddress1", "ipAddress2", "usedIpAddress", "administrativeState", "operationalState",
                        "availabilityStatus"]),
    ("TermPointToAmf", ["amfName", "ipv4Address1", "ipv4Address2", "usedIpAddress", "administrativeState",
                        "operationalState", "availabilityStatus"]),
    ("NtpServer", ["serverAddress", "administrativeState", "userLabel"]),
    ("DnsClient", ["serverAddress", "localDomainName", "configurationMode"]),
    ("RadioEquipmentClock", ["radioClockState", "clockOperQuality", "clockSettledQuality", "currentRadioClockReference"]),
    ("RadioEquipmentClockReference", ["administrativeState", "operationalState", "referenceStatus", "syncRefType", "priority",
                                      "operQualityLevel", "encapsulation"]),
]


def sec_transport(rt, user: str) -> dict:
    t = _read(rt.node, TRANSPORT)
    return {cls: t[cls] for cls, _ in TRANSPORT}


def sec_alarms(rt, user: str) -> dict:
    node = rt.node
    res = node.multi_get([(ALARM_PATH, None), ("SystemFunctions,Fm", None)])
    al = [{"dn": r["dn"], "id": _id(r["dn"]), "a": r["attributes"]} for r in res.get(ALARM_PATH, [])]
    al.sort(key=lambda r: (SEV_ORDER.get(r["a"].get("activeSeverity"), 9), r["a"].get("lastEventTime") or ""))
    fm = (res.get("SystemFunctions,Fm") or [{}])[0].get("attributes", {})
    return {"alarms": al, "summary": fm}


def sec_backups(rt, user: str) -> dict:
    brm, err = _brm(rt.node)
    reg = bk._registry()
    out: dict[str, Any] = {"error": err, "node": None}
    if brm:
        out["node"] = {
            "backups": [{"id": b["id"], "name": b["name"], "time": b["creationTime"], "ts": b["ts"], "status": b["status"],
                         "type": b["creationType"], "sw": b["sw"], "by": bk.created_by(b, reg)} for b in reversed(brm["backups"])],
            "scheduler": {k: brm["scheduler"].get(k) for k in ("adminState", "nextScheduledTime", "maxStoredScheduledBackups",
                                                                "mostRecentlyCreatedAutoBackup", "autoExport")},
            "housekeeping": {k: brm["housekeeping"].get(k) for k in ("maxStoredManualBackups", "autoDelete")},
            "labels": {k: brm["labels"].get(k) for k in ("lastCreatedBackup", "lastRestoredBackup", "lastExportedBackup",
                                                         "lastImportedBackup")},
            "stale": brm.get("stale"),
        }
    out["vault"] = [{k: e.get(k) for k in ("id", "ts", "name", "node_backup_id", "creation_time", "sw_version", "creation_type",
                                           "source", "size", "sha256", "pinned", "note", "user", "verified_ts", "verify_ok",
                                           "present")} for e in bk.vault_list()]
    return out


def sec_changes(rt, user: str) -> dict:
    rows = db.query("SELECT id, ts, user, kind, summary, comment, ok, error, undo_of FROM journal ORDER BY id DESC LIMIT 20")
    total = (db.one("SELECT COUNT(*) AS n FROM journal") or {}).get("n")
    return {"entries": rows, "total": total}


def sec_health(rt, user: str) -> dict:
    """Node self-test results (HealthCheckM / HcRule), when the node's model has the framework."""
    from . import health
    try:
        return health.snapshot(rt.node)
    except Exception as e:
        return {"available": False, "reason": str(e)}


SECTIONS = {"cover": sec_cover, "summary": sec_summary, "hardware": sec_hardware, "software": sec_software,
            "licenses": sec_licenses, "radio": sec_radio, "transport": sec_transport, "alarms": sec_alarms,
            "backups": sec_backups, "changes": sec_changes, "health": sec_health}


# =================================================================== API
@router.get("/{section}")
@guard
def report_section(request: Request, section: str, user: str = Depends(current_user)):
    """One section of the site report, read fresh (read-only)."""
    fn = SECTIONS.get(section)
    if fn is None:
        raise HTTPException(404, f"no report section {section}")
    rt = S(request)
    rt.node.require()
    t0 = time.time()
    out = fn(rt, user)
    out["section"] = section
    out["ts"] = time.time()
    out["seconds"] = round(time.time() - t0, 2)
    return out
