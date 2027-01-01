"""Topology feature (device scoped): a layered graph of the node's active configuration.

GET /api/topology/graph builds the graph from the in-memory MO index (``rt.node.index.mos``,
kept current by notifications), so it is cheap. Columns (``layer``), left to right:

    0 core       remote peers: MME / AMF, X2 / Xn peers, NTP servers, sync references
    1 transport  one card per Router; rows: SCTP endpoints, IP addresses, routes, interfaces, VLANs
    2 bbu        the Baseband card; rows: RAN functions, radio clock, TN / SYNC / RI ports
    3 radio      radio units (rows: Radio Dots behind an IRU); sector equipment (rows: carriers)
    4 cells      EUtranCellFDD / EUtranCellTDD / NRCellDU

A node with ``parent`` is a row inside that card. ``detail: true`` marks nodes that the
compact view folds away (the client contracts edges through them). Every lookup is
optional so unknown topologies still render. References are followed, never guessed.
"""
from __future__ import annotations

import ipaddress
import logging
import math
import re
import threading
import time
from collections import defaultdict
from typing import Any, Iterable

from fastapi import APIRouter, Depends, Query, Request

from .devices import device_ctx

log = logging.getLogger("topology")
router = APIRouter(prefix="/api/topology", dependencies=[Depends(device_ctx)])

CORE, TRANSPORT, BBU, RADIO, CELLS = 0, 1, 2, 3, 4
LAYERS = [
    {"id": CORE, "key": "core", "label": "Core & peers"},
    {"id": TRANSPORT, "key": "transport", "label": "Transport"},
    {"id": BBU, "key": "bbu", "label": "Baseband"},
    {"id": RADIO, "key": "radio", "label": "Radio"},
    {"id": CELLS, "key": "cells", "label": "Cells"},
]
AGGREGATE_PEERS = 8      # more X2/Xn peers of one kind than this collapse into one node
ALARM_PATH = "SystemFunctions,Fm,FmAlarm"
ALARM_TTL = 15.0

# ------------------------------------------------------------------ tone (mirrors opTone in ui.tsx)
_GOOD = {"ENABLED", "UNLOCKED", "NO_FAULT", "ACTIVATED", "OPERABLE", "NORMAL", "COMMIT_COMPLETED",
         "SUCCESS", "FINISHED", "ACTIVE", "STEADY_ON", "RNT_TIME_LOCKED", "TIME_LOCKED", "LOCKED_MODE",
         "ENABLE", "UP", "ESTABLISHED"}
_CRIT = {"DISABLED", "FAILURE", "FAILED", "INOPERABLE", "DOWN", "FAULT", "DEPENDENCY_FAILED", "NOT_OK",
         "LOSS_OF_SIGNAL", "OUT_OF_SERVICE", "CLOSED"}
_WARN = {"DEPENDENCY_LOCKED", "DEPENDENCY_SHUTTINGDOWN", "POWER_OFF", "NOT_INSTALLED", "LOG_FULL",
         "DEGRADED", "IN_TEST", "NOT_LOCKED", "RNT_FREQ_LOCKED", "NOT_SYNCHRONIZED", "LOCKED",
         "SHUTTINGDOWN", "SHUTTING_DOWN", "DEACTIVATED", "NOT_AVAILABLE", "NOT_ACTIVATED", "HOLDOVER",
         "FREE_RUNNING", "STOPPED", "SUSPENDED", "OFF_LINE", "DEPENDENCY", "GRACE_PERIOD",
         "EMERGENCY_UNLOCK", "INTEGRATION_UNLOCK", "COOKIE_WAIT", "COOKIE_ECHOED", "SHUTDOWN_PENDING"}
_RANK = {"good": 0, "neutral": 1, "warning": 2, "critical": 3}


def op_tone(v: Any) -> str:
    s = str(v if v is not None else "").upper()
    if s in _GOOD:
        return "good"
    if s in _CRIT:
        return "critical"
    if s in _WARN:
        return "warning"
    return "neutral"


def worst(*tones: str | None) -> str:
    ts = [t for t in tones if t]
    return max(ts, key=lambda t: _RANK.get(t, 1)) if ts else "neutral"


def pretty(v: Any) -> str:
    """'RNT_TIME_LOCKED' -> 'Time locked', 'OFF_LINE' -> 'Off line'."""
    if v is None or v == "":
        return ""
    s = str(v)
    s = re.sub(r"^RNT_", "", s)
    s = s.replace("_", " ").strip().lower()
    return s[:1].upper() + s[1:]


def state_of(a: dict) -> dict:
    av = a.get("availabilityStatus")
    if av is not None and not isinstance(av, list):
        av = [av]
    return {"admin": a.get("administrativeState"), "oper": a.get("operationalState"), "avail": av or []}


def tone_of(a: dict) -> tuple[str, str]:
    """(tone, short status text) from the usual admin / oper / availability attributes."""
    st = state_of(a)
    admin, oper, avail = st["admin"], st["oper"], [str(x) for x in st["avail"]]
    if admin == "LOCKED":
        return "warning", "Locked"
    if admin == "SHUTTINGDOWN":
        return "warning", "Shutting down"
    if oper == "DISABLED":
        if "DEPENDENCY_LOCKED" in avail:
            return "warning", "Dependency locked"
        if "DEPENDENCY_FAILED" in avail:
            return "critical", "Dependency failed"
        return "critical", "Disabled"
    if oper == "ENABLED":
        if any(op_tone(x) in ("warning", "critical") for x in avail):
            return "warning", pretty(avail[0])
        return "good", "Enabled"
    if admin == "UNLOCKED":
        return "neutral", "Unlocked"
    return "neutral", ""


# ------------------------------------------------------------------ small helpers
def _rdn(dn: str) -> tuple[str, str]:
    c, _, v = dn.rsplit(",", 1)[-1].partition("=")
    return c, v


def _parent(dn: str) -> str | None:
    return dn.rsplit(",", 1)[0] if "," in dn else None


def _ancestors(dn: str) -> Iterable[str]:
    while dn:
        yield dn
        dn = _parent(dn) or ""


def _refs(v: Any) -> list[str]:
    vals = v if isinstance(v, list) else [v]
    return [x for x in vals if isinstance(x, str) and "=" in x]


def _ref(v: Any) -> str | None:
    r = _refs(v)
    return r[0] if r else None


def _num(v: Any) -> float | None:
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    return n


def _fmt(n: float | None, digits: int = 1) -> str:
    if n is None:
        return ""
    return str(int(n)) if float(n).is_integer() else f"{n:.{digits}f}"


def _pw(mw: Any) -> str | None:
    """Output power in mW rendered as 'W · dBm' (e.g. '1 W · 30 dBm'); None when absent or off."""
    v = _num(mw)
    if v is None or v <= 0:
        return None
    return f"{_fmt(v / 1000, 2)} W · {_fmt(10 * math.log10(v), 1)} dBm"


def _plmn(p: Any) -> str:
    if isinstance(p, list):
        p = p[0] if p else None
    if not isinstance(p, dict) or p.get("mcc") is None:
        return ""
    mnc = p.get("mnc")
    if isinstance(mnc, str):   # GNBDU / GNBCUCP / GNBCUUP PLMNId: strings that keep the MNC's leading zero
        return f"{p['mcc']}-{mnc}"
    ln = p.get("mncLength") or (3 if (mnc or 0) > 99 else 2)
    try:
        return f"{int(p['mcc']):03d}-{int(mnc):0{int(ln)}d}"
    except (TypeError, ValueError):
        return f"{p.get('mcc')}-{mnc}"


def _freq_range(v: Any) -> str:
    """'3550000-3700000 KHz' -> '3550–3700 MHz'."""
    if not v:
        return ""
    out = []
    for s in (v if isinstance(v, list) else [v]):
        m = re.search(r"(\d+)\s*-\s*(\d+)\s*([kKmMgG]?)[hH]z", str(s))
        if not m:
            continue
        lo, hi, unit = int(m.group(1)), int(m.group(2)), m.group(3).lower()
        div = 1000 if unit == "k" else (1 if unit == "m" else 0.001 if unit == "g" else 1e6)
        out.append(f"{_fmt(lo / div)}–{_fmt(hi / div)} MHz")
    return ", ".join(dict.fromkeys(out))


def _bands(v: Any, prefix: str = "B") -> str:
    """['Band48: full on all', 'Band42: partial on all'] -> 'B48' (full support only)."""
    full, part = [], []
    for s in (v if isinstance(v, list) else [v]):
        m = re.match(r"\s*Band\s*(\w+):\s*(\w+)", str(s or ""))
        if m:
            (full if m.group(2).lower() == "full" else part).append(prefix + m.group(1))
    return " · ".join(full or part[:2])


def _clean(d: dict) -> dict:
    return {k: v for k, v in d.items() if v not in (None, "", [], {})}


def _ip_in_subnet(ip: str, cidr: str) -> bool:
    try:
        return ipaddress.ip_address(ip.split("/")[0]) in ipaddress.ip_interface(cidr).network
    except ValueError:
        return False


# ------------------------------------------------------------------ builder
_WANT = {
    "ManagedElement", "FieldReplaceableUnit", "MpClusterHandling", "EUtranCellFDD", "EUtranCellTDD", "NRCellDU",
    "Climate", "EthernetPort", "OamAccessPoint", "SctpEndpoint", "Router", "ENodeBFunction", "GNBDUFunction",
    "GNBCUCPFunction", "GNBCUUPFunction", "NodeBFunction", "BtsFunction", "RadioEquipmentClock",
    "RadioEquipmentClockReference", "TermPointToMme", "TermPointToAmf", "TermPointToENB", "TermPointToGNB",
    "TermPointToGNodeB", "NtpServer", "RiLink", "SectorEquipmentFunction", "SectorCarrier", "NRSectorCarrier",
    "FmAlarm", "FeatureState",
}

# modulation (QAM) features: key id, description pattern (as tasks.FEAT), name
_QAM_FEAT = {
    "dl256": ("CXC4011969", r"256.?qam downlink", "256-QAM Downlink"),
    "ul64": ("CXC4011946", r"64.?qam uplink", "64-QAM Uplink"),
    "ul256": ("CXC4012344", r"^256.?qam uplink$", "256-QAM Uplink"),
    "nr_ul256": ("", r"256.?qam.*(ul|uplink).*(low|mid)|256qamullowmidband", "256-QAM UL Low/Mid-Band"),
}


def _on(a: dict, k: str, default: bool) -> bool:
    v = a.get(k)
    return default if v is None else v in (True, "true")


class _Builder:
    def __init__(self, mos: dict[str, dict], alarms: list[dict] | None,
                 load: dict[str, float] | None = None, tn_ports: list[dict] | None = None) -> None:
        self.mos = mos
        self.alarms = alarms or []
        self.load = load or {}
        self.tn_ports = tn_ports or []   # physical TN connectors from hardware discovery (modelled or not)
        self.by: dict[str, list[str]] = defaultdict(list)
        self.kids: dict[str, list[str]] = defaultdict(list)
        for dn in mos:
            p, _, last = dn.rpartition(",")
            c = last.partition("=")[0]
            if c in _WANT:
                self.by[c].append(dn)
            if p:
                self.kids[p].append(dn)
        for lst in self.by.values():
            lst.sort(key=_sort_key)
        self._sorted: set[str] = set()
        self.nodes: dict[str, dict] = {}
        self.order: list[str] = []
        self.edges: dict[tuple, dict] = {}
        self.dn2node: dict[str, str] = {}   # MO dn -> graph node id (for alarm attachment)
        self.bbu_id: str | None = None

    # ---- access
    def a(self, dn: str | None) -> dict:
        return ((self.mos.get(dn) or {}).get("a") or {}) if dn else {}

    def cls(self, dn: str | None) -> str:
        return _rdn(dn)[0] if dn else ""

    def children(self, dn: str, c: str | None = None) -> list[str]:
        kids = self.kids.get(dn, [])
        if dn not in self._sorted:
            kids.sort(key=_sort_key)
            self._sorted.add(dn)
        return [k for k in kids if c is None or _rdn(k)[0] == c]

    # ---- emit
    def node(self, nid: str, kind: str, layer: int, label: str, *, dn: str | None = None, sub: str = "",
             parent: str | None = None, detail: bool = False, attrs: dict | None = None,
             tone: str | None = None, status: str | None = None, details: dict | None = None,
             tags: list[str] | None = None, meta: str = "") -> dict:
        a = attrs if attrs is not None else self.a(dn)
        t, s = tone_of(a)
        n = {
            "id": nid, "kind": kind, "layer": layer, "label": label, "sub": sub, "meta": meta, "dn": dn,
            "cls": self.cls(dn) if dn else None, "parent": parent, "detail": detail,
            "state": state_of(a), "tone": tone or t, "status": status if status is not None else s,
            "details": _clean(details or {}), "tags": tags or [],
            "alarms": None,
        }
        if nid not in self.nodes:
            self.order.append(nid)
        self.nodes[nid] = n
        if dn:
            self.dn2node.setdefault(dn, nid)
        return n

    def edge(self, a: str | None, b: str | None, kind: str, label: str = "", tone: str | None = None,
             details: dict | None = None) -> None:
        if not a or not b or a == b or a not in self.nodes or b not in self.nodes:
            return
        if self.nodes[a]["layer"] > self.nodes[b]["layer"]:
            a, b = b, a
        key = (a, b)
        cur = self.edges.get(key)
        if cur:
            if label and label not in cur["label"].split(" · "):
                cur["label"] = " · ".join(x for x in (cur["label"], label) if x)
            if tone:
                cur["_tone"] = worst(cur.get("_tone"), tone)
            return
        self.edges[key] = {"id": f"e{len(self.edges)}", "from": a, "to": b, "kind": kind, "tone": "neutral",
                           "label": label, "details": _clean(details or {}), "_tone": tone}

    # ---- sections
    def build(self) -> dict:
        me = self.a("ManagedElement=1")
        for step in (self.bbu, self.transport, self.functions, self.core, self.radio, self.cells,
                     self.ca_groups, self.derive, self.attach_alarms, self.finish_edges):
            try:
                step()
            except Exception:  # keep the rest of the graph when one section trips on odd data
                log.exception("topology: %s failed", step.__name__)
        nodes = [self.nodes[i] for i in self.order]
        edges = list(self.edges.values())
        cells = [n for n in nodes if n["layer"] == CELLS and not n["parent"]]
        return {
            "nodes": nodes,
            "edges": edges,
            "layers": LAYERS,
            "meta": {
                "ts": time.time(),
                "node": _clean({"name": me.get("networkManagedElementId") if me.get("networkManagedElementId") not in (None, "1") else None,
                                "type": me.get("managedElementType"), "release": me.get("release"),
                                "sw": me.get("swVersion"), "site": me.get("siteLocation")}),
                "counts": {
                    "nodes": len(nodes), "edges": len(edges), "mos": len(self.mos),
                    "cells": len(cells), "cellsEnabled": sum(1 for c in cells if c["state"]["oper"] == "ENABLED"),
                    "alarms": len(self.alarms),
                    "byLayer": {L["key"]: sum(1 for n in nodes if n["layer"] == L["id"] and not n["parent"]) for L in LAYERS},
                },
            },
        }

    # BBU card: Baseband FRU with port rows (functions and clock are added later)
    def bbu(self) -> None:
        frus = self.by.get("FieldReplaceableUnit", [])
        primary = _ref(self.a(next(iter(self.by.get("MpClusterHandling", [])), None)).get("primaryCoreRef"))
        hosts = {_ref(self.a(c).get("hostingDigitalUnit")) for k in ("EUtranCellFDD", "EUtranCellTDD") for c in self.by.get(k, [])}

        def is_bbu(f: str) -> bool:
            name = str((self.a(f).get("productData") or {}).get("productName") or "")
            return (f == primary or f in hosts or bool(self.children(f, "TnPort"))
                    or bool(re.match(r"(Baseband|DUS|DUL|DUG|RAN ?Compute|BB\d)", name, re.I)))

        bbus = [f for f in frus if is_bbu(f)]
        bbus.sort(key=lambda f: (f != primary, _sort_key(f)))
        me = self.a("ManagedElement=1")
        if not bbus:
            self.bbu_id = "ManagedElement=1"
            self.node(self.bbu_id, "baseband", BBU, me.get("managedElementType") or "RadioNode", dn="ManagedElement=1",
                      sub=f"release {me.get('release') or '—'}", attrs={}, tone="neutral", status="",
                      details={"Type": me.get("managedElementType"), "SW version": me.get("swVersion")})
            self.dn2node["ManagedElement=1"] = self.bbu_id
            return
        temp = next((self.a(c).get("cabinetTemperature") for c in self.by.get("Climate", [])
                     if self.a(c).get("cabinetTemperature") is not None), None)
        for i, f in enumerate(bbus):
            a = self.a(f)
            pd = a.get("productData") or {}
            fid = _rdn(f)[1]
            self.node(f, "baseband", BBU, pd.get("productName") or f"Baseband {fid}", dn=f,
                      sub=" · ".join(x for x in (f"FRU {fid}", pd.get("serialNumber")) if x),
                      details={"Product": " ".join(x for x in (pd.get("productNumber"), pd.get("productRevision")) if x),
                               "Serial": pd.get("serialNumber"), "Produced": pd.get("productionDate"),
                               "Node": " · ".join(str(x) for x in (me.get("managedElementType"), me.get("release")) if x) if i == 0 else None,
                               "SW version": me.get("swVersion") if i == 0 else None,
                               "Cabinet temp": f"{_fmt(_num(temp))} °C" if temp is not None and i == 0 else None,
                               "Indicators": " · ".join(f"{k} {pretty(a.get(k + 'Indicator'))}" for k in ("operational", "fault", "maintenance")
                                                         if a.get(k + "Indicator") not in (None, "NOT_APPLICABLE"))})
            if i == 0:
                self.bbu_id = f
                self.dn2node["ManagedElement=1"] = f
            # TN ports: an EthernetPort encapsulates a TnPort on this FRU
            eth_by_tn = {_ref(self.a(e).get("encapsulation")): e for e in self.by.get("EthernetPort", [])}
            for tn in self.children(f, "TnPort"):
                e = eth_by_tn.get(tn)
                if e:
                    ea = self.a(e)
                    self.node(e, "tnport", BBU, _rdn(e)[1], dn=e, parent=f,
                              sub=" · ".join(x for x in (pretty(ea.get("operOperatingMode") or ea.get("admOperatingMode")).replace(" full", "").upper(),
                                                         f"MTU {ea['mtu']}" if ea.get("mtu") else "") if x),
                              meta="TN",
                              details={"Ethernet port": e, "TN port": tn, "MAC": ea.get("macAddress"), "Mode": ea.get("operOperatingMode"),
                                       "Auto-negotiation": ea.get("autoNegEnable"), "MTU": ea.get("mtu")})
                    self.dn2node.setdefault(tn, e)
                else:
                    self.node(tn, "tnport", BBU, _rdn(tn)[1], dn=tn, parent=f, detail=True, sub="no Ethernet port",
                              meta="TN", tone="neutral", status="Unused")
            # physical TN connectors present on the unit but not configured (no TnPort MO) — e.g. TN_A / TN_B
            # alongside a configured TN_C — so every connector on the front face shows, not only the used ones.
            shown = {_rdn(tn)[1] for tn in self.children(f, "TnPort")}
            for hp in self.tn_ports:
                tn = hp.get("tn") or ""
                if not tn or tn in self.mos or tn.split(",TnPort=")[0] != f:
                    continue
                pid = _rdn(tn)[1]
                if pid in shown:
                    continue
                shown.add(pid)
                text, tone = (list(hp.get("state") or ()) + ["not configured", "neutral"])[:2]
                self.node(tn, "tnport", BBU, pid, dn=None, parent=f, detail=True, meta="TN",
                          tone=tone or "neutral", status="Unused", sub=hp.get("sub") or "not configured",
                          details={"Connector": pid.replace("_", " "), "State": text,
                                   "Configured": "no — create its TnPort and EthernetPort to use it"})
            for sp in self.children(f, "SyncPort"):
                used = bool(self.a(sp).get("reservedBy"))
                self.node(sp, "syncport", BBU, _rdn(sp)[1], dn=sp, parent=f, detail=True, meta="SYNC",
                          sub="sync input" if used else "", **({} if used else {"tone": "neutral", "status": "Unused"}))
            for rp in self.children(f, "RiPort"):
                ra = self.a(rp)
                used = bool(_refs(ra.get("reservedBy")))
                sfp = ra.get("sfpData") or {}
                link = next((r for r in _refs(ra.get("reservedBy")) if _rdn(r)[0] == "RiLink"), None)
                rate = _num(self.a(link).get("linkRate"))
                self.node(rp, "riport", BBU, _rdn(rp)[1], dn=rp, parent=f, detail=not used, meta="RI",
                          sub=" · ".join(x for x in (ra.get("transmissionStandard") or "", f"{_fmt(rate / 1000)}G" if rate else "",
                                                     f"link {_rdn(link)[1]}" if link else "") if x),
                          details={"SFP": " ".join(x.strip() for x in (sfp.get("manufacturerId") or "", sfp.get("manufacturerDesignation") or "") if x and x.strip()),
                                   "SFP rate": f"{sfp['negotiatedBitRate']} × 0.1 Gbps" if sfp.get("negotiatedBitRate") else None},
                          **({} if used else {"tone": "neutral", "status": "Unused"}))

    # Transport: one card per Router
    def transport(self) -> None:
        oam = set()
        for ap in self.by.get("OamAccessPoint", []):
            oam.update(_refs(self.a(ap).get("accessPoint")) + _refs(self.a(ap).get("ipv4address")) + _refs(self.a(ap).get("ipv6address")))
        sctp_by_addr: dict[str, list[str]] = defaultdict(list)
        for s in self.by.get("SctpEndpoint", []):
            for r in _refs(self.a(s).get("localIpAddress")):
                sctp_by_addr[r].append(s)
        placed_sctp: set[str] = set()
        for rtr in self.by.get("Router", []):
            rid = _rdn(rtr)[1]
            card = self.node(rtr, "router", TRANSPORT, f"Router {rid}", dn=rtr, attrs={}, tone="neutral", status="")
            itones, n_if, gw = [], 0, []
            for intf in self.children(rtr, "InterfaceIPv4") + self.children(rtr, "InterfaceIPv6"):
                n_if += 1
                ia = self.a(intf)
                v6 = _rdn(intf)[0].endswith("6")
                itone, _ = tone_of(ia)
                itones.append(itone)
                addrs = self.children(intf, "AddressIPv6" if v6 else "AddressIPv4")
                chain = self._l2_chain(_refs(ia.get("encapsulation")))
                vlan = next((self.a(x).get("vlanId") for x in chain if _rdn(x)[0] == "VlanPort"), None)
                for ad in addrs:
                    aa = self.a(ad)
                    ip = aa.get("usedAddress") or aa.get("address") or ""
                    for s in sctp_by_addr.get(ad, []):
                        if s in placed_sctp:
                            continue
                        placed_sctp.add(s)
                        sa = self.a(s)
                        assocs = self.children(s, "SctpAssociation")
                        est = sum(1 for x in assocs if self.a(x).get("associationState") == "ESTABLISHED")
                        self.node(s, "sctp", TRANSPORT, f"SCTP {_rdn(s)[1]}", dn=s, parent=rtr, meta="SCTP",
                                  sub=" · ".join(x for x in (f":{sa['portNumber']}" if sa.get("portNumber") else "",
                                                             f"{est}/{len(assocs)} assoc" if assocs else "") if x),
                                  details={"Local address": ip, "Port": sa.get("portNumber"), "Profile": _rdn(_ref(sa.get("sctpProfile")) or "")[1],
                                           "Associations": ", ".join(f"{_rdn(x)[1]} {pretty(self.a(x).get('associationState'))}" for x in assocs[:6]),
                                           "DTLS": sa.get("dtlsSctpSecurityMode")})
                    tags = ["OAM"] if ad in oam else []
                    self.node(ad, "ipv6" if v6 else "ipv4", TRANSPORT, ip or _rdn(ad)[1], dn=ad, parent=rtr,
                              attrs=ia, meta="IPv6" if v6 else "IPv4", tags=tags,
                              sub=" · ".join(x for x in (f"VLAN {vlan}" if vlan is not None else "", f"MTU {ia['mtu']}" if ia.get("mtu") else "") if x),
                              details={"Interface": intf, "Mode": aa.get("configurationMode"), "Configured": aa.get("address"),
                                       "OAM access point": "yes" if ad in oam else None, "L2": " → ".join(_rdn(x)[0] + " " + _rdn(x)[1] for x in chain)})
                self.node(intf, "interface", TRANSPORT, f"Interface {_rdn(intf)[1]}", dn=intf, parent=rtr, detail=True,
                          meta="IF", sub=" · ".join(x for x in (f"MTU {ia['mtu']}" if ia.get("mtu") else "", "loopback" if ia.get("loopback") else "") if x),
                          details={"Encapsulation": _ref(ia.get("encapsulation")), "BFD static routes": ia.get("bfdStaticRoutes"), "ARP timeout": ia.get("arpTimeout")})
                for ad in addrs:
                    self.edge(ad, intf, "stack")
                prev = intf
                for x in chain:
                    c = _rdn(x)[0]
                    xa = self.a(x)
                    if c == "EthernetPort":
                        target = x if x in self.nodes else self.dn2node.get(_ref(xa.get("encapsulation")) or "")
                        self.edge(prev, target or self.bbu_id, "eth", _rdn(x)[1])
                        break
                    if x not in self.nodes:
                        if c == "VlanPort":
                            self.node(x, "vlan", TRANSPORT, f"VLAN {xa.get('vlanId', '?')}", dn=x, parent=rtr, detail=True, meta="L2",
                                      sub=" · ".join(y for y in (_rdn(x)[1], "tagged" if xa.get("isTagged") else "untagged") if y), attrs=xa,
                                      **({} if xa.get("operationalState") else {"tone": worst(*itones) if itones else "neutral", "status": ""}))
                        else:
                            self.node(x, c.lower(), TRANSPORT, f"{c} {_rdn(x)[1]}", dn=x, parent=rtr, detail=True, meta="L2")
                    self.edge(prev, x, "stack")
                    prev = x
            for rt in self.children(rtr, "RouteTableIPv4Static") + self.children(rtr, "RouteTableIPv6Static"):
                for dst in self.children(rt, "Dst"):
                    d = self.a(dst).get("dst") or _rdn(dst)[1]
                    hops = [self.a(h).get("address") or ("discard" if self.a(h).get("discard") else _rdn(h)[1]) for h in self.children(dst, "NextHop")]
                    default = d in ("0.0.0.0/0", "::/0")
                    gw += [h for h in hops if default]
                    self.node(dst, "route", TRANSPORT, "Default route" if default else d, dn=dst, parent=rtr, detail=not default,
                              meta="RT", sub=("via " + ", ".join(str(h) for h in hops)) if hops else "no next hop",
                              attrs={}, tone="neutral", status="Static",
                              details={"Destination": d, "Next hops": ", ".join(str(h) for h in hops),
                                       "BFD": ", ".join(str(self.a(h).get("bfdMonitoring")) for h in self.children(dst, "NextHop") if self.a(h).get("bfdMonitoring") is not None)})
            card["tone"] = worst(*itones) if itones else "neutral"
            card["status"] = "Enabled" if itones and card["tone"] == "good" else ""
            card["sub"] = " · ".join(x for x in (f"{n_if} interface{'s' if n_if != 1 else ''}", f"gw {gw[0]}" if gw else "") if x)
        # SCTP endpoints whose address is not in any router: a row on the first router card, else standalone
        for s in self.by.get("SctpEndpoint", []):
            if s not in self.nodes:
                sa = self.a(s)
                host = next(iter(self.by.get("Router", [])), None)
                self.node(s, "sctp", TRANSPORT, f"SCTP {_rdn(s)[1]}", dn=s, parent=host, meta="SCTP",
                          sub=f":{sa['portNumber']}" if sa.get("portNumber") else "")

    def _l2_chain(self, start: list[str]) -> list[str]:
        out, todo, seen = [], list(start), set()
        while todo and len(out) < 8:
            x = todo.pop(0)
            if x in seen or x not in self.mos:
                continue
            seen.add(x)
            c = _rdn(x)[0]
            if c not in ("VlanPort", "EthernetPort", "LagPort", "Bridge"):
                continue
            out.append(x)
            if c == "EthernetPort":
                break
            nxt = _refs(self.a(x).get("encapsulation")) or _refs(self.a(x).get("port"))
            if not nxt and c == "LagPort":
                nxt = [e for e in self.by.get("EthernetPort", []) if x in _refs(self.a(e).get("reservedBy"))
                       or x in _refs(self.a(e).get("encapsulation"))]
            todo = nxt[:1] + todo
        return out

    def _transport_rows(self, dn: str | None) -> list[str]:
        """Resolve a function's endpoint reference to SCTP-endpoint / address rows."""
        if not dn or dn not in self.mos:
            return []
        c = _rdn(dn)[0]
        a = self.a(dn)
        if c in ("SctpEndpoint", "AddressIPv4", "AddressIPv6"):
            return [dn]
        if c == "LocalSctpEndpoint":
            return [r for x in _refs(a.get("sctpEndpointRef")) for r in self._transport_rows(x)]
        if c == "LocalIpEndpoint":
            return [r for x in _refs(a.get("addressRef")) for r in self._transport_rows(x)]
        if c == "EndpointResource":
            return [r for k in self.children(dn) for r in self._transport_rows(k)]
        return []

    def _endpoint_labels(self, dn: str) -> list[tuple[str, str]]:
        """[(transport row dn, label)] for every endpoint reference of a RAN function."""
        a = self.a(dn)
        out = []
        for k, v in list(a.items()):
            if not (k.endswith("Ref") or k.endswith("RefList")) or k in ("reservedBy",):
                continue
            for r in _refs(v):
                c = _rdn(r)[0]
                if c == "EndpointResource":
                    for le in self.children(r):
                        iface = self.a(le).get("interfaceUsed") or self.a(le).get("interfaceList")
                        lab = " · ".join(str(x) for x in (iface if isinstance(iface, list) else [iface]) if x)
                        out += [(t, lab or "Endpoint") for t in self._transport_rows(le)]
                else:
                    out += [(t, _ref_label(k)) for t in self._transport_rows(r)]
        return out

    # RAN functions and the radio clock: rows of the BBU card
    def functions(self) -> None:
        host = self.bbu_id
        specs = [
            ("ENodeBFunction", "enodeb", lambda d, a: (f"eNodeB {a['eNBId']}" if a.get("eNBId") is not None else "eNodeB",
                                                      " · ".join(x for x in ("PLMN " + _plmn(a.get("eNodeBPlmnId")) if _plmn(a.get("eNodeBPlmnId")) else "",) if x))),
            ("GNBDUFunction", "gnbdu", lambda d, a: (f"gNB-DU {a.get('gNBDUId', _rdn(d)[1])}",
                                                    " · ".join(x for x in (f"gNB {a['gNBId']}" if a.get("gNBId") is not None else "", a.get("gNBDUName") or "") if x))),
            ("GNBCUCPFunction", "gnbcucp", lambda d, a: ("gNB-CU-CP", " · ".join(x for x in (f"gNB {a['gNBId']}" if a.get("gNBId") is not None else "",
                                                                                         "PLMN " + _plmn(a.get("pLMNId")) if _plmn(a.get("pLMNId")) else "") if x))),
            ("GNBCUUPFunction", "gnbcuup", lambda d, a: ("gNB-CU-UP", f"gNB {a['gNBId']}" if a.get("gNBId") is not None else "")),
            ("NodeBFunction", "nodeb", lambda d, a: ("NodeB (WCDMA)", "")),
            ("BtsFunction", "bts", lambda d, a: ("BTS (GSM)", "")),
        ]
        for cls, kind, fmt in specs:
            for d in self.by.get(cls, []):
                if _parent(d) != "ManagedElement=1":
                    continue
                a = self.a(d)
                label, sub = fmt(d, a)
                details = {}
                if cls == "ENodeBFunction":
                    details = {"eNB ID": a.get("eNBId"), "PLMN": _plmn(a.get("eNodeBPlmnId")),
                               "SCTP": _ref(a.get("sctpRef")), "User plane": _ref(a.get("upIpAddressRef"))}
                elif cls.startswith("GNB"):
                    details = {"gNB ID": a.get("gNBId"), "gNB ID length": a.get("gNBIdLength"), "Name": a.get("gNBDUName") or a.get("gNBCUName"),
                               "PLMN": _plmn(a.get("pLMNId") or a.get("dUpLMNId") or a.get("pLMNIdList"))}
                self.node(d, kind, BBU, label, dn=d, parent=host, sub=sub, meta="RAN", details=details,
                          **({} if a.get("operationalState") else {"tone": "neutral", "status": ""}))
                for row, lab in self._endpoint_labels(d):
                    if row in self.nodes:
                        self.edge(row, d, "s1" if self.nodes[row]["kind"] == "sctp" else "up", lab)
        for clk in self.by.get("RadioEquipmentClock", []):
            a = self.a(clk)
            st = a.get("radioClockState")
            cur = _rdn(_ref(a.get("currentRadioClockReference")) or "")[1]
            self.node(clk, "clock", BBU, "Radio clock", dn=clk, parent=host, meta="SYNC",
                      sub=" · ".join(x for x in (f"QL {a['clockOperQuality']}" if a.get("clockOperQuality") else "", f"ref {cur}" if cur else "no reference") if x),
                      tone=op_tone(st) if st else "neutral", status=pretty(st) or "",
                      details={"State": st, "Oper quality": a.get("clockOperQuality"), "Settled quality": a.get("clockSettledQuality"),
                               "Current reference": _rdn(_ref(a.get("currentRadioClockReference")) or "")[1] or None,
                               "Selection": a.get("selectionProcessMode"), "Time sync assistance": a.get("timeSyncAssistanceState")})

    # Core / remote peers (layer 0)
    def core(self) -> None:
        enb = next((d for d in self.by.get("ENodeBFunction", []) if d in self.nodes), None)
        ea = self.a(enb)

        def sctp_row(*refs: Any) -> str | None:
            for r in refs:
                for t in self._transport_rows(_ref(r)):
                    if t in self.nodes:
                        return t
            return None

        s1_row = sctp_row(ea.get("sctpRef")) or enb
        for m in self.by.get("TermPointToMme", []):
            a = self.a(m)
            ips = [x for x in (a.get("usedIpAddress"), a.get("ipAddress1"), a.get("ipAddress2"), a.get("ipv6Address1")) if x and x not in ("0.0.0.0", "::")]
            assoc = self._assoc(s1_row, ips)
            aa = self.a(assoc)
            t, s = tone_of(a)
            self.node(m, "mme", CORE, a.get("mmeName") or f"MME {_rdn(m)[1]}", dn=m, sub=ips[0] if ips else (a.get("domainName") or ""),
                      meta="MME", details={"Term point": _rdn(m)[1], "Addresses": ", ".join(dict.fromkeys(ips)), "Domain": a.get("domainName"),
                                           "Served PLMNs": ", ".join(_plmn(p) for p in (a.get("servedPlmnListLTERelated") or [])),
                                           "Relative capacity": a.get("relativeMmeCapacity"),
                                           "SCTP association": f"{_rdn(assoc)[1]} {pretty(aa.get('associationState'))}" if assoc else None})
            lab = "S1-MME" + (f" · {pretty(aa.get('associationState'))}" if assoc else "")
            self.edge(m, s1_row, "s1", lab, tone=worst(t, op_tone(aa.get("associationState"))) if assoc else t)
        cucp = next((d for d in self.by.get("GNBCUCPFunction", []) if d in self.nodes), None)
        ca = self.a(cucp)
        ng_row = sctp_row(ca.get("ngcSctpEndPointRef")) or self._iface_row(cucp, "NG") or cucp
        for m in self.by.get("TermPointToAmf", []):
            a = self.a(m)
            ips = [x for x in (a.get("usedIpAddress"), a.get("ipv4Address1"), a.get("ipv4Address2"), a.get("ipv6Address1")) if x and x not in ("0.0.0.0", "::")]
            self.node(m, "amf", CORE, a.get("amfName") or f"AMF {_rdn(m)[1]}", dn=m, sub=ips[0] if ips else (a.get("domainName") or ""), meta="AMF",
                      details={"Addresses": ", ".join(dict.fromkeys(ips)), "Domain": a.get("domainName"), "Default AMF": a.get("defaultAmf"),
                               "Relative capacity": a.get("relativeCapacity")})
            self.edge(m, ng_row, "ng", "NG")
        # X2 / Xn / EN-DC peers
        x2_row = sctp_row(ea.get("sctpX2Ref"), ea.get("sctpRef")) or enb
        endc_row = sctp_row(ea.get("sctpEndcX2Ref"), ea.get("sctpX2Ref"), ea.get("sctpRef")) or enb
        xn_row = sctp_row(ca.get("xnSctpEndPointRef")) or self._iface_row(cucp, "XN") or cucp
        self._peers("TermPointToENB", "x2", "eNB", "eNBId", x2_row, "X2")
        self._peers("TermPointToGNB", "x2nr", "gNB", "gNodeBId", endc_row, "X2 EN-DC")
        self._peers("TermPointToGNodeB", "xn", "gNB", "gNBId", xn_row, "Xn")
        # NTP servers (deduplicated by address), reached from the OAM address
        oam_row = next((n["id"] for n in self.nodes.values() if "OAM" in n["tags"]), None)
        seen: dict[str, str] = {}
        # NtpServer has no operational state in the model: health comes from the calendar clock alarms.
        # "NTP Server Unavailable" (per server: not used as basis for time of day), "All NTP Servers
        # Unavailable" and "NTP Time out of Bounds". No alarm for a server means the clock follows it.
        ntp_al: list[tuple[str, str]] = []
        for al in self.alarms:
            at = al.get("attributes") or al.get("a") or {}
            if str(at.get("activeSeverity") or "").upper() == "CLEARED":
                continue
            sp = str(at.get("specificProblem") or "")
            if "NTP" in sp.upper():
                ntp_al.append((sp, str(at.get("source") or "")))
        all_down = any("All NTP Servers" in sp for sp, _ in ntp_al)
        off_bounds = any("out of Bounds" in sp for sp, _ in ntp_al)

        def _ntp_down(dns: list[str]) -> bool:
            tails = [d.split("SystemFunctions=1,", 1)[-1] for d in dns]
            return any("NTP Server Unavailable" in sp and any(src.endswith(t) for t in tails) for sp, src in ntp_al)
        for cls in ("NtpServer",):
            for s in sorted(self.by.get(cls, []), key=lambda d: (",TimeM=" not in d, _sort_key(d))):
                a = self.a(s)
                addr = a.get("serverAddress") or _rdn(s)[1]
                if addr in seen:
                    self.nodes[seen[addr]]["details"].setdefault("Also", s)
                    continue
                seen[addr] = s
                locked = a.get("administrativeState") == "LOCKED"
                same = [s] + [d for d in self.by.get(cls, []) if d != s and (self.a(d).get("serverAddress") or _rdn(d)[1]) == addr]
                if locked:
                    tone, status, health = "warning", "Locked", "Locked: not used for time"
                elif all_down or _ntp_down(same):
                    tone, status, health = "critical", "Unavailable", "Calendar clock alarm: this server is not used for time of day"
                elif off_bounds:
                    tone, status, health = "warning", "Time out of bounds", "Calendar clock NTP time out of bounds"
                else:
                    tone, status, health = "good", "In use", "No NTP alarms: the time of day clock follows this server"
                self.node(s, "ntp", CORE, f"NTP {addr}", dn=s, sub="time server", meta="NTP", tone=tone, status=status,
                          details={"Server": addr, "Admin": a.get("administrativeState"), "Health": health, "Key": a.get("keyId")})
                self.edge(s, oam_row or self.bbu_id, "ntp", "NTP", tone=tone)
        # sync references -> radio clock
        for ref in self.by.get("RadioEquipmentClockReference", []):
            a = self.a(ref)
            clk = _parent(ref)
            typ = str(a.get("syncRefType") or "")
            label = {"GNSS_RECEIVER": "GNSS receiver", "PTP_TIME": "PTP time", "PTP_FREQUENCY": "PTP frequency",
                     "NTP_FREQUENCY": "NTP frequency", "SYNCE": "SyncE", "TIME_PHASE": "Time / phase"}.get(typ) or pretty(typ) or "Sync reference"
            ql = a.get("operQualityLevel") or a.get("receivedQualityLevel")
            if isinstance(ql, dict):
                ql = ql.get("qualityLevelValueOptionI") or ql.get("qualityLevelValueOptionII")
            t, s = tone_of(a)
            rs = a.get("referenceStatus")
            tone = worst(t, op_tone(rs)) if rs else t
            enc = _ref(a.get("encapsulation"))
            port = _ref(self.a(enc).get("encapsulation")) if enc else None
            self.node(ref, "sync", CORE, label, dn=ref, meta="SYNC", tone=tone, status=s if tone == t else pretty(rs),
                      sub=" · ".join(x for x in (f"prio {a['priority']}" if a.get("priority") is not None else "", f"QL {ql}" if ql else "") if x),
                      details={"Type": typ, "Reference status": rs, "Priority": a.get("priority"), "Quality": ql,
                               "Input": enc, "Port": port})
            if port and port in self.nodes:
                self.dn2node.setdefault(enc, port)
            self.edge(ref, clk if clk in self.nodes else self.bbu_id, "sync", "Sync" + (f" · {_rdn(port)[1]}" if port else ""))

    def _iface_row(self, fn: str | None, iface: str) -> str | None:
        if not fn:
            return None
        for r in _refs(self.a(fn).get("endpointResourceRef")):
            for le in self.children(r, "LocalSctpEndpoint"):
                if str(self.a(le).get("interfaceUsed") or "").upper().startswith(iface):
                    rows = [t for t in self._transport_rows(le) if t in self.nodes]
                    if rows:
                        return rows[0]
        return None

    def _assoc(self, sctp: str | None, ips: list[str]) -> str | None:
        if not sctp or self.cls(sctp) != "SctpEndpoint":
            return None
        for x in self.children(sctp, "SctpAssociation"):
            ra = self.a(x).get("remoteIpAddress") or []
            rem = [str(v) for v in (ra if isinstance(ra, list) else [ra])] + [str(self.a(x).get("remotePrimaryAddress") or "")]
            if any(ip in rem for ip in ips):
                return x
        return None

    def _peers(self, cls: str, kind: str, word: str, idattr: str, row: str | None, label: str) -> None:
        tps = self.by.get(cls, [])
        if not tps or not row:
            return
        items = []
        own_gnb = {self.a(d).get("gNBId") for d in self.by.get("GNBCUCPFunction", [])} - {None}
        for tp in tps:
            a = self.a(tp)
            ext = self.a(_parent(tp))
            pid = ext.get(idattr) if ext.get(idattr) is not None else ext.get("gNBId")
            name = ext.get("userLabel") or (f"{word} {pid}" if pid is not None else f"{word} {_rdn(_parent(tp) or tp)[1]}")
            ip = a.get("usedIpAddress") or a.get("ipAddress") or a.get("ipv4Address") or a.get("ipv6Address") or ""
            ip = ip if ip not in ("0.0.0.0", "::") else ""
            if cls == "TermPointToGNB" and pid in own_gnb:
                # EN-DC to this node's own gNodeB: the LTE side models it as an external one
                ip = " · ".join(x for x in ("this node", ip) if x)
            items.append((tp, a, name, ip))
        if len(items) > AGGREGATE_PEERS:
            tones = [tone_of(a)[0] for _, a, _, _ in items]
            up = sum(1 for _, a, _, _ in items if a.get("operationalState") == "ENABLED")
            nid = f"agg:{kind}"
            self.node(nid, kind, CORE, f"{len(items)} {label} peers", dn=_parent(_parent(items[0][0]) or "") or None,
                      sub=f"{up} enabled", attrs={},
                      # some peers down is a degraded neighbour set, not a failure; all down is critical
                      tone="good" if up == len(items) else ("warning" if up else worst(*tones)),
                      status=f"{up}/{len(items)} up", meta=label.split()[0],
                      details={n: f"{ip} · {tone_of(a)[1]}" for _, a, n, ip in items[:10]})
            self.edge(nid, row, kind, label)
            return
        for tp, a, name, ip in items:
            self.node(tp, kind, CORE, name, dn=tp, sub=ip, meta=label.split()[0],
                      details={"Term point": _rdn(tp)[1], "External function": _parent(tp), "Address": ip})
            self.edge(tp, row, kind, label)

    # Radio units (rows: Radio Dots behind an IRU) and sector equipment
    def radio(self) -> None:
        bbus = {n["id"] for n in self.nodes.values() if n["kind"] == "baseband"}
        port_fru = lambda p: _parent(p) if p else None  # noqa: E731
        links = []
        for rl in self.by.get("RiLink", []):
            a = self.a(rl)
            p1, p2 = _ref(a.get("riPortRef1")), _ref(a.get("riPortRef2"))
            if p1 and p2:
                links.append((rl, a, p1, p2))
        # breadth-first from the baseband so cascaded radios get a direction
        dist = {b: 0 for b in bbus}
        changed = True
        while changed:
            changed = False
            for rl, a, p1, p2 in links:
                f1, f2 = port_fru(p1), port_fru(p2)
                for x, y in ((f1, f2), (f2, f1)):
                    if x in dist and y not in dist:
                        dist[y] = dist[x] + 1
                        changed = True
        frus = self.by.get("FieldReplaceableUnit", [])
        rd_hub: dict[str, tuple[str, str]] = {}
        for f in frus:
            for rp in self.children(f, "RdiPort"):
                remote = _ref(self.a(rp).get("remoteRdiPortRef"))
                if remote and _parent(remote) != f and self.children(f, "RiPort"):
                    rd_hub[_parent(remote)] = (f, rp)
        radio_like = lambda f: any(self.children(f, c) for c in ("RiPort", "RfPort", "Transceiver", "RdiPort"))  # noqa: E731
        radios = [f for f in frus if f not in bbus and (f in dist or radio_like(f))]
        radios.sort(key=lambda f: (dist.get(f, 99), _sort_key(f)))
        for f in radios:
            if f in rd_hub:
                continue
            self._radio_node(f, None)
        for rd, (hub, rp) in rd_hub.items():
            if rd in self.nodes or rd not in self.mos:
                continue
            parent = hub if hub in self.nodes else None
            self._radio_node(rd, parent, via=rp)
        for f in radios:
            n = self.nodes.get(f)
            if n and n["kind"] == "radio" and any(r in rd_hub and rd_hub[r][0] == f for r in rd_hub):
                n["kind"] = "iru"
                n["meta"] = "IRU"
                k = sum(1 for r in rd_hub if rd_hub[r][0] == f)
                n["sub"] = " · ".join(x for x in (_rdn(f)[1], f"{k} Radio Dot{'s' if k != 1 else ''}") if x)
        for rl, a, p1, p2 in links:
            f1, f2 = port_fru(p1), port_fru(p2)
            if dist.get(f1, 99) > dist.get(f2, 99):
                f1, f2, p1, p2 = f2, f1, p2, p1
            src = p1 if p1 in self.nodes else f1
            rate = _num(a.get("linkRate"))
            t, _ = tone_of(a)
            self.edge(src, f2, "ri", f"RiLink {_rdn(rl)[1]}" + (f" · {_fmt(rate / 1000)}G" if rate else ""), tone=t,
                      details={"Ports": f"{_rdn(f1 or '')[1]}/{_rdn(p1)[1]} ↔ {_rdn(f2 or '')[1]}/{_rdn(p2)[1]}"})
            self.dn2node.setdefault(rl, src)
        # sector equipment (detail) with carrier rows
        for sef in self.by.get("SectorEquipmentFunction", []):
            a = self.a(sef)
            branches = _refs(a.get("rfBranchRef"))
            bands = _bands(a.get("eUtranFqBands")) or _bands(a.get("nRFqBands"), "n")
            pw = _num(a.get("availableHwOutputPower"))
            self.node(sef, "sector", RADIO, a.get("userLabel") or f"Sector {_rdn(sef)[1]}", dn=sef, detail=True, meta="SEF",
                      sub=" · ".join(x for x in (f"SEF {_rdn(sef)[1]}", bands) if x),
                      details={"RF branches": ", ".join(_rdn(b)[0] + " " + _rdn(b)[1] for b in branches),
                               "Antenna group": ", ".join(dict.fromkeys(_rdn(_parent(b) or "")[1] for b in branches if "AntennaUnitGroup" in b)),
                               "LTE bands": _bands(a.get("eUtranFqBands")), "NR bands": _bands(a.get("nRFqBands"), "n"),
                               "HW output power": f"{_fmt(pw / 1000)} W" if pw is not None else None,
                               "Mixed mode": a.get("mixedModeRadio")})
            for r in self._radios_of(branches):
                self.edge(r, sef, "rf", "RF")
        for kind, cls, sefattr in (("carrier", "SectorCarrier", "sectorFunctionRef"), ("nrcarrier", "NRSectorCarrier", "sectorEquipmentFunctionRef")):
            for sc in self.by.get(cls, []):
                a = self.a(sc)
                sef = _ref(a.get(sefattr)) or _ref(a.get("sectorEquipmentFunction"))
                tx, rx = a.get("noOfTxAntennas"), a.get("noOfRxAntennas")
                pw = _num(a.get("configuredMaxTxPower"))
                if kind == "carrier":
                    sub = " · ".join(x for x in (f"{tx}T{rx}R" if tx is not None else "", f"{_fmt(pw / 1000)} W" if pw is not None and pw > 0 else "") if x)
                else:
                    bw = a.get("bSChannelBwDL")
                    sub = " · ".join(x for x in (f"ARFCN {a['arfcnDL']}" if a.get("arfcnDL") is not None else "", f"{bw} MHz" if bw else "") if x)
                parent = sef if sef in self.nodes else None
                self.node(sc, kind, RADIO, f"{'NR ' if kind == 'nrcarrier' else ''}Carrier {_rdn(sc)[1]}", dn=sc, parent=parent, detail=True,
                          meta="SC", sub=sub,
                          details={"Sector equipment": sef, "Antennas": f"{tx} TX / {rx} RX" if tx is not None else None,
                                   "Used antennas": f"{a.get('noOfUsedTxAntennas')} TX / {a.get('noOfUsedRxAntennas')} RX" if a.get("noOfUsedTxAntennas") not in (None, -1) else None,
                                   "Configured max power": f"{_fmt(pw / 1000)} W" if pw is not None else None,
                                   "Max power": f"{_fmt(_num(a.get('maximumTransmissionPower')) / 10)} dBm" if (_num(a.get("maximumTransmissionPower")) or -1) > 0 else None,
                                   "ARFCN DL": a.get("arfcnDL"), "Bandwidth DL": a.get("bSChannelBwDL")})
                if not parent:
                    for r in self._radios_of(_refs(a.get("rfBranchTxRef")) + _refs(a.get("rfBranchRxRef"))):
                        self.edge(r, sc, "rf", "RF")

    def _radio_node(self, f: str, parent: str | None, via: str | None = None) -> None:
        a = self.a(f)
        pd = a.get("productData") or {}
        fid = _rdn(f)[1]
        rfports = self.children(f, "RfPort")
        trx = self.children(f, "Transceiver")
        freq = next((_freq_range(self.a(x).get("dlFrequencyRanges")) for x in rfports + trx if self.a(x).get("dlFrequencyRanges")), "")
        vswr = ", ".join(f"{_rdn(p)[1]} {str((self.a(p).get('vswrValue') or {}).get('returnLoss') or '').strip()} dB"
                         for p in rfports if (self.a(p).get("vswrValue") or {}).get("returnLoss"))
        sus = [str((self.a(s).get("productData") or {}).get("productName") or _rdn(s)[1]) for s in _refs(a.get("supportUnitRef"))]
        temp = next((self.a(f).get(k) for k in ("temperature", "boardTemperature", "radioTemperature") if self.a(f).get(k) is not None), None)
        name = pd.get("productName") or f"Radio {fid}"
        kind = "radiodot" if parent else "radio"
        self.node(f, kind, RADIO, name, dn=f, parent=parent, meta="RD" if parent else "RU",
                  sub=" · ".join(x for x in (fid, freq) if x),
                  details={"Product": " ".join(x for x in (pd.get("productNumber"), pd.get("productRevision")) if x), "Serial": pd.get("serialNumber"),
                           "State": " · ".join(x for x in (pretty(a.get("operationalState")), (a.get("administrativeState") or "").lower()) if x) or None,
                           "RF ports": (len(rfports) + len(trx)) or None,
                           "Produced": pd.get("productionDate"), "DL range": freq, "Return loss": vswr,
                           "Temperature": f"{_fmt(_num(temp))} °C" if temp is not None else None,
                           "Support units": ", ".join(sus), "User label": a.get("userLabel"),
                           "RDI": f"{_rdn(_parent(via) or '')[1]} port {_rdn(via)[1]}" if via else None})

    def _radios_of(self, branches: list[str]) -> list[str]:
        """Radio nodes behind RfBranch (rfPortRef) / MulticastAntennaBranch (transceiverRef) references."""
        out: list[str] = []
        for b in branches:
            a = self.a(b)
            for p in _refs(a.get("rfPortRef")) + _refs(a.get("transceiverRef")) + _refs(a.get("rfPortRefs")):
                f = _parent(p)
                if f in self.nodes and f not in out:
                    out.append(f)
        return out

    # ---- modulation: what the cell runs = its setting, as far as the licensed and active features allow
    def _feature(self, key: str) -> tuple[bool, str]:
        kid, rx, name = _QAM_FEAT[key]
        fs = self.by.get("FeatureState", [])
        dn = next((d for d in fs if kid and d.endswith(f",FeatureState={kid}")), None)
        if dn is None:
            r = re.compile(rx, re.I)
            dn = next((d for d in fs if r.search(str(self.a(d).get("description") or "").strip())), None)
        if dn is None:
            return False, f"{name}: not on this node"
        a = self.a(dn)
        st, svc, lic = a.get("featureState"), a.get("serviceState"), a.get("licenseState")
        if st == "ACTIVATED" and svc == "OPERABLE":
            return True, f"{name} active"
        return False, f"{name} " + ("activated, " + str(svc or "").lower() if st == "ACTIVATED" else
                                    "licensed, not activated" if lic == "ENABLED" else "not licensed")

    def _qam_lte(self, a: dict) -> dict:
        dl_set = _on(a, "dl256QamEnabled", True)
        f_dl, t_dl = self._feature("dl256")
        status = a.get("dl256QamStatus")
        # the cell reports NOT_SUPPORTED while it is locked or disabled: the status only counts for a cell in service
        live = a.get("operationalState") == "ENABLED"
        dl = "256" if dl_set and f_dl and (status != "NOT_SUPPORTED" or not live) else "64"
        dl_why = (f"dl256QamEnabled {str(dl_set).lower()} · {t_dl}"
                  + (f" · dl256QamStatus {status}" if status and live else
                     " · the cell reports radio support once it is in service" if dl_set and f_dl else ""))
        u64, u256 = _on(a, "ul64qamEnabled", True), _on(a, "ul256qamEnabled", False)
        f64, t64 = self._feature("ul64")
        f256, t256 = self._feature("ul256")
        ul = "256" if u64 and u256 and f64 and f256 else "64" if u64 and f64 else "16"
        ul_set = "256" if u64 and u256 else "64" if u64 else "16"
        ul_why = f"ul64qamEnabled {str(u64).lower()}, ul256qamEnabled {str(u256).lower()} · {t64}" + (f" · {t256}" if u256 else "")
        return {"dl": dl, "ul": ul, "dlSet": "256" if dl_set else "64", "ulSet": ul_set, "dlWhy": dl_why, "ulWhy": ul_why}

    def _qam_nr(self, a: dict) -> dict:
        dl_set = _on(a, "dl256QamEnabled", True)
        u256 = _on(a, "ul256QamEnabled", False)
        f256, t256 = self._feature("nr_ul256")
        ul = "256" if u256 and f256 else "64"
        return {"dl": "256" if dl_set else "64", "ul": ul, "dlSet": "256" if dl_set else "64", "ulSet": "256" if u256 else "64",
                "dlWhy": f"dl256QamEnabled {str(dl_set).lower()}",
                "ulWhy": f"ul256QamEnabled {str(u256).lower()}" + (f" · {t256}" if u256 else "")}

    @staticmethod
    def _qam_text(q: dict, d: str) -> str:
        eff, want = q[d], q[d + "Set"]
        return f"up to {eff}-QAM" + (f" (set to {want}-QAM)" if eff != want else "")

    def cells(self) -> None:
        for cls, tag in (("EUtranCellFDD", "LTE FDD"), ("EUtranCellTDD", "LTE TDD")):
            for c in self.by.get(cls, []):
                a = self.a(c)
                ear = a.get("earfcndl") if cls == "EUtranCellFDD" else a.get("earfcn")
                bw = _num(a.get("dlChannelBandwidth") if cls == "EUtranCellFDD" else a.get("channelBandwidth"))
                g, s = a.get("physicalLayerCellIdGroup"), a.get("physicalLayerSubCellId")
                pci = g * 3 + (s or 0) if isinstance(g, int) else None
                cid = _rdn(c)[1]
                band = f"B{a['freqBand']}" if a.get("freqBand") else ""
                qam = self._qam_lte(a)
                scas = _refs(a.get("sectorCarrierRef"))
                sca = self.a(scas[0]) if scas else {}
                self.node(c, "lte", CELLS, a.get("userLabel") or f"Cell {cid}", dn=c, meta=tag, tags=[" ".join(x for x in (band, tag.split()[-1]) if x)],
                          sub=" · ".join(x for x in (f"EARFCN {ear}" if ear is not None else "", f"{_fmt(bw / 1000)} MHz" if bw else "",
                                                     _pw(sca.get("configuredMaxTxPower")) or "") if x),
                          details={"Cell": f"{cls}={cid}", "Cell ID": a.get("cellId"), "PCI": pci, "TAC": a.get("tac"),
                                   "EARFCN": ear if cls == "EUtranCellTDD" else (f"{ear} DL / {a.get('earfcnul')} UL" if ear is not None else None),
                                   "Band": a.get("freqBand"), "Bandwidth": f"{_fmt(bw / 1000)} MHz" if bw else None,
                                   "Output power": _pw(sca.get("configuredMaxTxPower")),
                                   "Antennas": f"{sca.get('noOfTxAntennas')}T{sca.get('noOfRxAntennas')}R" if sca.get("noOfTxAntennas") is not None else None,
                                   "Cell range": f"{_fmt(_num(a.get('cellRange')))} km" if _num(a.get("cellRange")) else None,
                                   "DL modulation": self._qam_text(qam, "dl"), "UL modulation": self._qam_text(qam, "ul"),
                                   "Availability": ", ".join(pretty(x) for x in state_of(a)["avail"]),
                                   "Barred": pretty(a.get("cellBarred")) if a.get("cellBarred") not in (None, "NOT_BARRED") else None})
                self.nodes[c]["pci"] = pci
                self.nodes[c]["tac"] = a.get("tac")
                self.nodes[c]["qam"] = qam
                ue = self.load.get(c)
                if ue is not None:
                    self.nodes[c]["ue"] = ue
                    self.nodes[c]["details"]["Connected UEs"] = f"{ue:.2f} avg · last 15-min ROP"
                for sc in _refs(a.get("sectorCarrierRef")):
                    self.edge(sc, c, "carrier", f"Carrier {_rdn(sc)[1]}")
        for c in self.by.get("NRCellDU", []):
            a = self.a(c)
            scs = _refs(a.get("nRSectorCarrierRef")) or _refs(a.get("nRSectorCarrier"))
            sa = self.a(scs[0]) if scs else {}
            arfcn = sa.get("arfcnDL") if sa.get("arfcnDL") is not None else a.get("ssbFrequency")
            bw = sa.get("bSChannelBwDL")
            band = a.get("bandList") or a.get("bandListManual")
            band = band[0] if isinstance(band, list) and band else band
            cid = _rdn(c)[1]
            qam = self._qam_nr(a)
            self.node(c, "nr", CELLS, a.get("userLabel") or f"NR cell {cid}", dn=c, meta="NR", tags=[f"n{band} NR" if band else "NR"],
                      sub=" · ".join(x for x in (f"ARFCN {arfcn}" if arfcn is not None else "", f"{bw} MHz" if bw else "",
                                                 _pw(sa.get("configuredMaxTxPower")) or "") if x),
                      details={"Cell": f"NRCellDU={cid}", "Cell local ID": a.get("cellLocalId"), "PCI": a.get("nRPCI"), "TAC": a.get("nRTAC"),
                               "ARFCN DL": arfcn, "SSB frequency": a.get("ssbFrequency"), "SCS": a.get("subCarrierSpacing"),
                               "Output power": _pw(sa.get("configuredMaxTxPower")),
                               "Antennas": f"{sa.get('noOfTxAntennas')}T{sa.get('noOfRxAntennas')}R" if sa.get("noOfTxAntennas") is not None else None,
                               "DL modulation": self._qam_text(qam, "dl"), "UL modulation": self._qam_text(qam, "ul"),
                               "Cell state": pretty(a.get("cellState")), "Service": pretty(a.get("serviceState")),
                               "Availability": ", ".join(pretty(x) for x in state_of(a)["avail"])})
            self.nodes[c]["pci"] = a.get("nRPCI")
            self.nodes[c]["tac"] = a.get("nRTAC")
            self.nodes[c]["qam"] = qam
            for sc in scs:
                self.edge(sc, c, "carrier", f"NR carrier {_rdn(sc)[1]}")

    # Carrier aggregation: tag each PCell and its candidate SCells with the standard 3GPP CA
    # configuration name (e.g. CA_2A-48A), so the diagram can ring the cells that aggregate together.
    # One CC per band is bandwidth class A; contiguous CCs step C, D, E… (class B is reserved).
    _CA_CLASS = {1: "A", 2: "C", 3: "D", 4: "E", 5: "F", 6: "G", 7: "H", 8: "I"}

    def _ca_name(self, dns: list[str]) -> str | None:
        per_band: dict[int, int] = {}
        for d in dns:
            band = self.a(d).get("freqBand")
            if band is None:
                continue
            try:
                b = int(band)
            except (TypeError, ValueError):
                continue
            per_band[b] = per_band.get(b, 0) + 1
        if not per_band:
            return None
        parts = [f"{b}{self._CA_CLASS.get(per_band[b], 'A')}" for b in sorted(per_band)]
        return "CA_" + "-".join(parts)

    def ca_groups(self) -> None:
        cand = {"ALLOWED", "ONLY_ALLOWED_FOR_DL", "AUTO"}
        cells = set(self.by.get("EUtranCellFDD", [])) | set(self.by.get("EUtranCellTDD", []))
        groups: dict[str, set[str]] = {}
        for pcell in cells:
            members: set[str] = set()
            for fr in self.children(pcell, "EUtranFreqRelation"):
                for cr in self.children(fr, "EUtranCellRelation"):
                    a = self.a(cr)
                    if str(a.get("sCellCandidate") or "").upper() not in cand:
                        continue
                    scell = _ref(a.get("neighborCellRef"))
                    if scell and scell in cells:
                        members.add(scell)
            if members:
                groups[pcell] = members | {pcell}
        for gi, pcell in enumerate(sorted(groups)):
            name = self._ca_name(sorted(groups[pcell]))
            if not name:
                continue
            for d in groups[pcell]:
                if d in self.nodes:
                    self.nodes[d]["ca"] = {"name": name, "group": f"ca{gi}", "role": "P" if d == pcell else "S"}

    # derived tones: RAN functions from their core links; carriers that only feed locked cells
    def derive(self) -> None:
        for n in list(self.nodes.values()):
            peer_kind = {"enodeb": ("mme", "MME"), "gnbcucp": ("amf", "AMF")}.get(n["kind"])
            if peer_kind and not n["state"]["oper"]:
                links = [x for x in self.nodes.values() if x["kind"] == peer_kind[0] and (x["dn"] or "").startswith(n["dn"] + ",")]
                ups = [x for x in links if x["state"]["oper"] == "ENABLED"]
                locked = [x for x in links if x["state"]["admin"] == "LOCKED"]
                if links:
                    # every link locked is an operator's choice (a new site, maintenance): degraded, not failed
                    n["tone"] = "good" if len(ups) == len(links) else ("warning" if ups or len(locked) == len(links) else "critical")
                    n["status"] = f"{len(ups)}/{len(links)} {peer_kind[1]}"
                    n["details"]["Core links"] = f"{len(ups)} of {len(links)} {peer_kind[1]} enabled"
                else:
                    n["status"] = "No core link"
                    n["tone"] = "warning"
            if n["kind"] in ("carrier", "nrcarrier") and n["tone"] == "critical":
                fed = [self.nodes[e["to"]] for e in self.edges.values() if e["from"] == n["id"] and self.nodes[e["to"]]["layer"] == CELLS]
                if fed and all(c["state"]["admin"] == "LOCKED" for c in fed):
                    n["tone"], n["status"] = "warning", "Cell locked"

    def finish_edges(self) -> None:
        for e in self.edges.values():
            own = e.pop("_tone", None)
            e["tone"] = own or worst(self.nodes[e["from"]]["tone"], self.nodes[e["to"]]["tone"])

    def attach_alarms(self) -> None:
        order = {"CRITICAL": 0, "MAJOR": 1, "MINOR": 2, "WARNING": 3, "INDETERMINATE": 4}
        for al in self.alarms:
            at = al.get("attributes") or al.get("a") or {}
            sev = str(at.get("activeSeverity") or "INDETERMINATE").upper()
            if sev == "CLEARED":
                continue
            src = str(at.get("source") or "")
            if not src.startswith("ManagedElement"):
                src = "ManagedElement=1," + src if src else "ManagedElement=1"
            nid = next((self.dn2node[d] for d in _ancestors(src) if d in self.dn2node), None) or self.bbu_id
            if not nid or nid not in self.nodes:
                continue
            n = self.nodes[nid]
            box = n["alarms"] or {"count": 0, "severity": None, "items": []}
            box["count"] += 1
            if box["severity"] is None or order.get(sev, 9) < order.get(box["severity"], 9):
                box["severity"] = sev
            if len(box["items"]) < 5:
                box["items"].append({"severity": sev, "problem": at.get("specificProblem") or "", "source": src,
                                     "time": at.get("lastEventTime"), "dn": al.get("dn")})
            n["alarms"] = box


def _ref_label(attr: str) -> str:
    known = {"sctpRef": "S1", "sctpX2Ref": "X2", "sctpEndcX2Ref": "EN-DC X2", "upIpAddressRef": "S1-U",
             "upX2IpAddressRef": "X2-U", "upEndcX2IpAddressRef": "EN-DC X2-U", "upIpAddress2Ref": "S1-U 2",
             "f1SctpEndPointRef": "F1", "ngcSctpEndPointRef": "NG", "xnSctpEndPointRef": "Xn", "x2SctpEndPointRef": "X2",
             "xnUpIpAddressRef": "Xn-U", "x2UpIpAddressRef": "X2-U", "intraRanIpAddressRef": "Intra-RAN",
             "rpUpIpAddressRef": "RP-U", "ipsecEpAddressRef": "IPsec"}
    return known.get(attr) or re.sub(r"Ref$", "", attr)


def _sort_key(dn: str):
    return [(0, int(p), "") if p.isdigit() else (1, 0, p) for p in re.split(r"[,=]", dn)]


def cell_load() -> dict[str, float]:
    """Average RRC-connected UEs per LTE cell over the latest completed ROP.

    RadioNode exposes no per-cell real-time connected-UE gauge, so this derives the
    period-average from ``pmSessionTimeUe`` — the aggregate UE RRC-connected seconds
    accumulated in the ROP — divided by the ROP length. Returns ``{cell_dn: avg_ues}``;
    empty when no PM data has been collected yet. Call inside a device DB context
    (the /graph route runs under one)."""
    from . import db, pm
    out: dict[str, float] = {}
    for grp in ("EUtranCellFDD", "EUtranCellTDD"):
        try:
            snap = pm.latest(grp)
        except Exception:
            continue
        ts = snap.get("ts")
        if ts is None:
            continue
        prev = db.one("SELECT MAX(ts) AS t FROM pm WHERE grp=? AND ts<?", (grp, ts))
        period = ts - prev["t"] if prev and prev.get("t") else 900.0
        if not period or period <= 0:
            period = 900.0
        for row in snap.get("rows", []):
            st = (row.get("values") or {}).get("pmSessionTimeUe")
            if st is not None:
                out[row["ldn"]] = max(0.0, st / period)
    return out


def build_graph(mos: dict[str, dict], alarms: list[dict] | None = None,
                load: dict[str, float] | None = None, tn_ports: list[dict] | None = None) -> dict:
    """Pure function: MO index (dn -> {q, a}) and FmAlarm rows -> {nodes, edges, layers, meta}.

    ``load`` optionally maps a cell dn to its average connected-UE count (see cell_load).
    ``tn_ports`` optionally lists the baseband's physical TN connectors (from hardware discovery) so
    unconfigured ones show on the faceplate too; each is ``{"tn": <TnPort dn>, "state": (text, tone), "sub": str}``."""
    return _Builder(mos, alarms, load, tn_ports).build()


def index_alarms(mos: dict[str, dict]) -> list[dict]:
    return [{"dn": dn, "attributes": v.get("a") or {}} for dn, v in mos.items() if _rdn(dn)[0] == "FmAlarm"]


# ------------------------------------------------------------------ endpoint
_alarm_cache: dict[str, tuple[float, list[dict]]] = {}
_alarm_lock = threading.Lock()


def _alarms(rt, mos: dict[str, dict], live: bool) -> tuple[list[dict], str]:
    if live:
        now = time.time()
        with _alarm_lock:
            hit = _alarm_cache.get(rt.id)
        if hit and now - hit[0] < ALARM_TTL:
            return hit[1], "live"
        try:
            res = rt.node.multi_get([(ALARM_PATH, ["source", "activeSeverity", "specificProblem", "lastEventTime"])])
            al = res.get(ALARM_PATH, [])
            with _alarm_lock:
                _alarm_cache[rt.id] = (now, al)
            return al, "live"
        except Exception as e:  # node unreachable: fall back to the index copy
            log.info("topology: live alarm read failed (%s), using index", e)
    return index_alarms(mos), "index"


def _tn_connectors(rt) -> list[dict]:
    """The baseband's physical TN connectors from the cached hardware snapshot (never blocks: wait=0), so
    the faceplate shows unconfigured connectors too. Empty when nothing is cached yet (the call kicks a
    background collection, so the next poll has it)."""
    try:
        from . import hardware as hw
        snap = hw.snapshot(rt, refresh=False, wait=0)
    except Exception as e:
        log.info("topology: TN connectors unavailable (%s)", e)
        return []
    out = []
    for it in snap.get("items") or []:
        if not isinstance(it, dict) or it.get("kind") != "tn-port":
            continue
        roles = {m.get("role"): m for m in it.get("mos") or [] if isinstance(m, dict)}
        tn_dn = (roles.get("TnPort") or {}).get("dn") or (it.get("create") or {}).get("dn")
        if not tn_dn:
            continue
        st = it.get("state") or {}
        out.append({"tn": tn_dn, "state": (st.get("text"), st.get("tone")), "sub": it.get("summary") or ""})
    return out


@router.get("/graph")
def graph(request: Request, live: int = Query(1, description="read active alarms live (cached 15 s)")):
    rt = request.state.rt
    idx = rt.node.index
    with idx.lock:
        mos = dict(idx.mos)
    if not mos:
        return {"nodes": [], "edges": [], "layers": LAYERS,
                "meta": {"ts": time.time(), "status": "index not ready", "counts": {"nodes": 0, "edges": 0, "cells": 0}}}
    al, src = _alarms(rt, mos, bool(live))
    g = build_graph(mos, al, cell_load(), _tn_connectors(rt))
    g["meta"]["indexTs"] = idx.ts
    g["meta"]["alarmSource"] = src
    return g


def start(mgr) -> None:
    """Called once at startup with the DeviceManager."""
