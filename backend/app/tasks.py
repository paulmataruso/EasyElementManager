"""Tasks module: common configuration changes as guided wizards (device scoped, /api/tasks).

A task is a small *plan builder* over the node's model and MO index: it lists the MOs it can act
on (``targets``), the values it needs (``fields``, typed from the MOM and prefilled with the current
values) and turns a choice into an ordered **plan** of phases:

* ``edit``   one NETCONF transaction through ``Node.apply_changes`` (validated, journaled, undoable)
* ``action`` an MO action through ``Node.action`` (journaled; the reverse action is kept for undo)
* ``check``  a run-time check that must pass before the next phase (link up on a new port, a new
  management address answers)
* ``fixup``  a conditional set after an action (only when the node did not do it itself)

Model preconditions are made explicit: an attribute that "can be set only when the cell is locked"
gets a lock phase before and a restore phase after the change (restored even when the change fails).
Anything a task creates comes with its prerequisites in the same plan (a TnPort before the
EthernetPort that encapsulates it, a route table before its routes, ...).

Every run is a job of the backup module (``backups.start_job``: one job per device, so a task never
overlaps a backup or a restore) with visible steps:

  pre-checks -> backup on the node -> copy to the vault -> phases -> verify -> (device address)

If the backup or its export fails, nothing is changed. A rehearsal (``dry``) runs the same pipeline
with every node write simulated: the backup is described, every edit-config / action XML is generated
and recorded, the verify step lists the planned values; nothing is sent to the node. While the backup
module's dry-run lock is active no backup is created on real runs (the step says so: test mode).

Connection-affecting tasks (the management address, its VLAN or port) check the NETCONF server's
capabilities: with ``:candidate`` + ``:confirmed-commit:1.1`` the cut phase is a confirmed commit the
node reverts by itself unless this manager confirms it over the new path; without (RadioNode 20.Q4
writes straight to running) the wizard says so, requires typed confirmation, orders the work
make-before-break where it can (create and check the new path first, move management last) and
verifies over the new path afterwards.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import math
import re
import socket
import threading
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import backups as bk
from . import db
from .devices import current_user, device_ctx, manager
from .netconf import NetconfError, NetconfPool, normalize_dn, pretty

log = logging.getLogger("tasks")
router = APIRouter(prefix="/api/tasks", dependencies=[Depends(device_ctx)])

ME = "ManagedElement=1"
TRANSPORT = f"{ME},Transport=1"
FRU1 = f"{ME},Equipment=1,FieldReplaceableUnit=1"
ENB = f"{ME},ENodeBFunction=1"
OAM_AP = f"{ME},SystemFunctions=1,SysM=1,OamAccessPoint=1"
NTP = f"{ME},SystemFunctions=1,SysM=1,TimeM=1,Ntp=1"
SNMP = f"{ME},SystemFunctions=1,SysM=1,Snmp=1"
CAP_CANDIDATE = "urn:ietf:params:netconf:capability:candidate:1.0"
CAP_CONFIRMED = "urn:ietf:params:netconf:capability:confirmed-commit:1.1"
RUNS_KEY = "tasks.runs"
ORDER = {"features": 5, "lock": 10, "prepare": 20, "check": 30, "main": 40, "action": 45, "fixup": 50, "services": 55,
         "mgmt": 60, "restore": 80, "cleanup": 85}
PHASE_TITLES = {"prepare": "Create what the change needs first", "main": "Apply the change", "cleanup": "Clean up",
                "services": "Point the services at their addresses", "mgmt": "Move management"}
TN_FALLBACK = ["TN_A", "TN_B", "TN_C", "TN_D"]


# ======================================================================= small helpers
def short(dn: Any) -> str:
    return str(dn or "").replace(f"{ME},", "")


def rid(dn: str | None) -> str:
    return (dn or "").rsplit(",", 1)[-1].split("=", 1)[-1]


def rcls(dn: str | None) -> str:
    return (dn or "").rsplit(",", 1)[-1].split("=", 1)[0]


def parent(dn: str) -> str:
    return dn.rsplit(",", 1)[0] if "," in dn else ""


def _refs(v: Any) -> list[str]:
    if isinstance(v, str) and v.startswith(ME):
        return [v]
    if isinstance(v, list):
        return [x for x in v if isinstance(x, str) and x.startswith(ME)]
    return []


def _same(a: Any, b: Any) -> bool:
    if isinstance(b, dict):
        return isinstance(a, dict) and all(_same(a.get(k), v) for k, v in b.items())
    if isinstance(b, list):
        return isinstance(a, list) and len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    if a is None or b is None:
        return (a is None or a == "") and (b is None or b == "")
    if isinstance(a, bool) or isinstance(b, bool):
        return str(a).lower() == str(b).lower()
    return str(a) == str(b)


def _fmt(v: Any) -> str:
    if v is None:
        return "unset"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, list):
        return ", ".join(short(x) if isinstance(x, str) else _fmt(x) for x in v) or "empty"
    if isinstance(v, dict):
        return ", ".join(f"{k}={_fmt(x)}" for k, x in v.items())
    return short(v) if isinstance(v, str) else str(v)


def _ip(s: Any) -> ipaddress.IPv4Address | None:
    try:
        return ipaddress.IPv4Address(str(s).strip())
    except (ipaddress.AddressValueError, ValueError):
        return None


def _iface(s: Any) -> ipaddress.IPv4Interface | None:
    try:
        return ipaddress.IPv4Interface(str(s).strip()) if s and "/" in str(s) else None
    except (ipaddress.AddressValueError, ipaddress.NetmaskValueError, ValueError):
        return None


def _plmn(p: Any) -> str:
    if not isinstance(p, dict):
        return "—"
    mcc, mnc, ln = p.get("mcc"), p.get("mnc"), p.get("mncLength")
    if isinstance(mnc, str):   # NR PLMNId: strings that keep the MNC's leading zero
        return f"{mcc}-{mnc}"
    try:
        return f"{int(mcc):03d}-{int(mnc):0{int(ln or 2)}d}"
    except (TypeError, ValueError):
        return f"{mcc}-{mnc}"


def _summary(text: str | None, n: int = 240) -> str:
    t = re.sub(r"\s+", " ", text or "").strip()
    if len(t) <= n:
        return t
    cut = t[:n]
    dot = cut.rfind(". ")
    return cut[:dot + 1] if dot > n * 0.5 else cut.rstrip() + "…"


def _key_id(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", text)[:60]


def _mw(mw: Any) -> str:
    try:
        x = float(mw)
        return f"{x / 1000:g} W ({10 * math.log10(x):.1f} dBm)" if x > 0 else f"{mw} mW"
    except (TypeError, ValueError):
        return str(mw)


# LTE bands (3GPP TS 36.101 table 5.7.3-1): band -> (F_DL_low MHz, N_offs_DL, last DL EARFCN, F_UL_low, N_offs_UL)
LTE_BANDS: dict[int, tuple] = {
    1: (2110, 0, 599, 1920, 18000), 2: (1930, 600, 1199, 1850, 18600), 3: (1805, 1200, 1949, 1710, 19200),
    4: (2110, 1950, 2399, 1710, 19950), 5: (869, 2400, 2649, 824, 20400), 7: (2620, 2750, 3449, 2500, 20750),
    8: (925, 3450, 3799, 880, 21450), 12: (729, 5010, 5179, 699, 23010), 13: (746, 5180, 5279, 777, 23180),
    14: (758, 5280, 5379, 788, 23280), 17: (734, 5730, 5849, 704, 23730), 20: (791, 6150, 6449, 832, 24150),
    25: (1930, 8040, 8689, 1850, 26040), 26: (859, 8690, 9039, 814, 26690), 28: (758, 9210, 9659, 703, 27210),
    30: (2350, 9770, 9869, 2305, 27660), 66: (2110, 66436, 67335, 1710, 131972), 71: (617, 68586, 68935, 663, 133122),
    38: (2570, 37750, 38249, None, None), 39: (1880, 38250, 38649, None, None), 40: (2300, 38650, 39649, None, None),
    41: (2496, 39650, 41589, None, None), 42: (3400, 41590, 43589, None, None), 43: (3600, 43590, 45589, None, None),
    46: (5150, 46790, 54539, None, None), 48: (3550, 55240, 56739, None, None),
}


def lte_band(earfcn: int) -> tuple[int, float] | None:
    """(band, DL MHz) of an LTE DL EARFCN."""
    for band, (f, off, last, _fu, _ou) in LTE_BANDS.items():
        if off <= earfcn <= last:
            return band, round(f + 0.1 * (earfcn - off), 1)
    return None


def lte_ul_for(earfcn_dl: int) -> int | None:
    """Default UL EARFCN of an FDD DL EARFCN (same offset into the band)."""
    for _band, (_f, off, last, _fu, ou) in LTE_BANDS.items():
        if off <= earfcn_dl <= last:
            return None if ou is None else earfcn_dl - off + ou
    return None


class TaskError(ValueError):
    pass


# ======================================================================= node context for planning
class Ctx:
    """Read access for a plan: the MO index (topology, lists) and live reads of the MOs a plan changes."""

    def __init__(self, rt, live: bool = True):
        self.rt = rt
        self.node = rt.node
        self.node.require()
        self.mom = self.node.mom
        with self.node.index.lock:
            self.mos = dict(self.node.index.mos)
            self.children = {k: list(v) for k, v in self.node.index.children.items()}
        self.live = live
        self._read: dict[str, dict] = {}
        self.stale: list[str] = []
        self.index_ts = self.node.index.ts
        self._mgmt: dict | None = None
        self._hw: list[dict] | None | bool = False

    # -- reads
    def a(self, dn: str | None) -> dict:
        if not dn:
            return {}
        if dn in self._read:
            return self._read[dn]
        return (self.mos.get(dn) or {}).get("a") or {}

    def read(self, dn: str) -> dict:
        """Live attributes of an MO (cached for this plan); falls back to the index if the node is unreachable."""
        if dn in self._read:
            return self._read[dn]
        if not self.live or dn not in self.mos:
            return self.a(dn)
        try:
            self._read[dn] = self.node.get_mo(dn, children=False)["attributes"]
        except NetconfError as e:
            if (e.details or {}).get("tag") == "not-found":
                self._read[dn] = {}
            else:
                self.stale.append(dn)
                return self.a(dn)
        return self._read[dn]

    def q(self, dn: str) -> str | None:
        return (self.mos.get(dn) or {}).get("q") or self.node.codec.class_of(dn)

    def of(self, simple: str, under: str | None = None) -> list[str]:
        from .node import _dn_sort_key
        out = [dn for dn in self.mos if rcls(dn) == simple and (under is None or dn.startswith(under + ","))]
        return sorted(out, key=_dn_sort_key)

    def exists(self, dn: str) -> bool:
        return dn in self.mos

    def kids(self, dn: str, simple: str | None = None) -> list[str]:
        return [k for k in self.children.get(dn, []) if simple is None or rcls(k) == simple]

    def refs_to(self, target: str) -> list[tuple[str, str, Any]]:
        """Writable moRef attributes anywhere on the node that point at target: (dn, attr, current value)."""
        out = []
        for dn, v in self.mos.items():
            for k, val in (v.get("a") or {}).items():
                if val == target or (isinstance(val, list) and target in val):
                    ad = self.mom.attr(v.get("q"), k)
                    if not ad or ad.get("readOnly") or ad.get("key"):
                        continue
                    t = ad.get("type") or {}
                    inner = t.get("of") if t.get("kind") == "sequence" else t
                    if (inner or {}).get("kind") == "moRef":
                        out.append((dn, k, val))
        return sorted(out)

    def attr_def(self, q: str | None, attr: str) -> dict:
        return self.mom.attr(q, attr) or {"name": attr, "type": {"kind": "string"}}

    # -- transport views
    def chain(self, addr_dn: str | None) -> dict:
        """AddressIPv4 -> interface -> router -> VLAN -> Ethernet port -> TN port, with who uses the address."""
        if not addr_dn:
            return {}
        a = self.a(addr_dn)
        iface = parent(addr_dn)
        router = parent(iface)
        enc = self.a(iface).get("encapsulation")
        vlan = eth = None
        if enc and rcls(enc) == "VlanPort":
            vlan = enc
            eth = self.a(enc).get("encapsulation")
        elif enc and rcls(enc) == "EthernetPort":
            eth = enc
        tn = self.a(eth).get("encapsulation") if eth else None
        return {"dn": addr_dn, "address": a.get("address"), "iface": iface, "router": router, "routerId": rid(router),
                "vlan": vlan, "vlanId": self.a(vlan).get("vlanId") if vlan else None, "eth": eth, "tn": tn,
                "users": self.users(addr_dn)}

    def users(self, addr_dn: str) -> list[str]:
        out = []
        for u in _refs(self.a(addr_dn).get("reservedBy")):
            c = rcls(u)
            out.append({"OamAccessPoint": "Management (OAM)" if rid(u) == "1" else f"OAM access point {rid(u)}",
                        "SctpEndpoint": f"S1/X2 control plane (SCTP {rid(u)})",
                        "ENodeBFunction": "LTE user plane (S1-U/X2-U)"}.get(c, f"{c}={rid(u)}"))
        return sorted(set(out))

    def chain_label(self, ch: dict) -> str:
        if not ch:
            return "—"
        parts = [f"Router {ch['routerId']}"]
        if ch.get("vlanId") is not None:
            parts.append(f"VLAN {ch['vlanId']}")
        if ch.get("eth"):
            parts.append(f"port {rid(ch['eth'])}")
        return " · ".join(parts)

    def mgmt(self) -> dict:
        """The management path (OamAccessPoint=1, or the address this manager uses)."""
        if self._mgmt is not None:
            return self._mgmt
        ap = self.a(OAM_AP)
        addr = ap.get("accessPoint") or ap.get("ipv4address")
        host = self.rt.settings.node.host
        if not addr or addr not in self.mos:
            for dn in self.of("AddressIPv4"):
                i = _iface(self.a(dn).get("address"))
                if i and str(i.ip) == host:
                    addr = dn
                    break
        ch = self.chain(addr) if addr and addr in self.mos else {}
        dns = {x for x in (ch.get("dn"), ch.get("iface"), ch.get("router"), ch.get("vlan"), ch.get("eth"), ch.get("tn")) if x}
        self._mgmt = {"addr": addr, "chain": ch, "dns": dns, "host": host}
        return self._mgmt

    def is_mgmt(self, dn: str | None) -> bool:
        return bool(dn) and dn in self.mgmt()["dns"]

    def port_state(self, eth: str | None) -> tuple[str, str]:
        if not eth:
            return ("unknown", "neutral")
        a = self.a(eth)
        if a.get("administrativeState") == "LOCKED":
            return ("locked", "warning")
        op = a.get("operationalState")
        if op == "ENABLED":
            return (f"link up {a.get('operOperatingMode') or ''}".strip(), "good")
        if op == "DISABLED":
            return ("no link", "critical")
        return (str(op or "unknown").lower(), "neutral")

    def caps(self) -> list[str]:
        return list(getattr(self.node.pool, "capabilities", []) or [])

    def hardware(self) -> list[dict] | None:
        if self._hw is False:
            self._hw = hardware_tn(self.rt)
        return self._hw  # type: ignore[return-value]


def confirmed_commit(ctx: Ctx) -> dict:
    caps = ctx.caps()
    has = any(c.startswith(CAP_CANDIDATE.rsplit(":", 1)[0]) for c in caps) and any(c.startswith(CAP_CONFIRMED) for c in caps)
    if not caps:
        return {"supported": False, "known": False, "text": "The NETCONF capabilities are not known yet (no session)."}
    if has:
        return {"supported": True, "known": True,
                "text": "The node supports confirmed commit: the cut-over is committed with a timeout and the node "
                        "reverts it by itself unless this manager confirms it over the new path."}
    return {"supported": False, "known": True,
            "text": "This node's NETCONF server does not offer :candidate / :confirmed-commit (it writes straight to the "
                    "running configuration), so it cannot revert a change by itself if this manager loses contact."}


# ======================================================================= physical TN connectors
def hardware_tn(rt) -> list[dict] | None:
    """TN connectors from the shared hardware discovery (hardware.snapshot, also GET /api/hardware): every physical
    TN port of the baseband, modelled or not, with link / SFP state from the node CLI. None when it is unavailable
    (the wizards then fall back to the index and the usual connector labels)."""
    try:
        from . import hardware as hw
        snap = hw.snapshot(rt, refresh=False, wait=None)
    except Exception as e:
        log.info("hardware discovery unavailable: %s", e)
        return None
    out = []
    for it in snap.get("items") or []:
        if not isinstance(it, dict) or it.get("kind") != "tn-port":
            continue
        roles = {m.get("role"): m for m in it.get("mos") or [] if isinstance(m, dict)}
        tn_dn = (roles.get("TnPort") or {}).get("dn") or (it.get("create") or {}).get("dn")
        if not tn_dn:
            continue
        eth = (roles.get("EthernetPort") or {}).get("dn")
        nxt = next((x for x in it.get("next") or [] if x.get("cls") == "EthernetPort"), None)
        st = it.get("state") or {}
        out.append({"label": it.get("label") or rid(tn_dn), "tn": tn_dn, "tn_exists": bool(it.get("modelled")),
                    "eth": eth if eth and (roles.get("EthernetPort") or {}).get("exists") else None,
                    "eth_dn": (nxt or {}).get("dn"), "summary": it.get("summary") or "", "notes": it.get("notes") or [],
                    "state": (st.get("text") or "link unknown", st.get("tone") or "neutral"), "link": st.get("link"),
                    "source": it.get("source"), "caps": (it.get("detail") or {}).get("capabilities") or {},
                    "sfp": (it.get("detail") or {}).get("sfp"), "type": (it.get("detail") or {}).get("type")})
    return out or None


def free_connectors(c: Ctx) -> list[dict]:
    """TN connectors without an EthernetPort: {id, tn, tn_exists, eth_dn, state, sub}. From the hardware discovery
    when available (every physical port, configured or not), else the TnPorts without an EthernetPort plus the usual
    connector labels."""
    with_eth = {c.a(e).get("encapsulation") for e in c.of("EthernetPort")}
    out = []
    hw = c.hardware()
    if hw:
        for x in hw:
            if x["eth"] or x["tn"] in with_eth:
                continue
            tn_exists = x["tn"] in c.mos
            what = (f"TnPort exists, no Ethernet port: the task creates EthernetPort={rid(x['eth_dn'] or x['tn'])}" if tn_exists
                    else f"not configured: the task creates TnPort={rid(x['tn'])} and EthernetPort={rid(x['eth_dn'] or x['tn'])}")
            out.append({"id": rid(x["tn"]), "tn": x["tn"], "tn_exists": tn_exists, "eth_dn": x["eth_dn"],
                        "state": x["state"], "notes": x["notes"], "discovered": x["source"] == "ecli",
                        "sub": " · ".join(v for v in (x["summary"], what) if v)})
        return out
    seen = set()
    for tn in c.of("TnPort", FRU1):
        seen.add(rid(tn))
        if tn not in with_eth:
            out.append({"id": rid(tn), "tn": tn, "tn_exists": True, "eth_dn": None, "state": ("link unknown", "neutral"),
                        "notes": [], "sub": "TnPort exists, no Ethernet port: the task creates it"})
    for lb in TN_FALLBACK:
        if lb not in seen:
            out.append({"id": lb, "tn": f"{FRU1},TnPort={lb}", "tn_exists": False, "eth_dn": None,
                        "state": ("link unknown", "neutral"), "notes": [],
                        "sub": f"not configured: the task creates TnPort={lb} and EthernetPort={lb} "
                               "(hardware discovery unavailable: check the connector exists on the unit)"})
    return out


def _eth_opts(c: Ctx, skip: str | None = None) -> list[dict]:
    out = []
    for e in c.of("EthernetPort"):
        if e == skip:
            continue
        a = c.a(e)
        vl = [c.a(x).get("vlanId") for x in _refs(a.get("reservedBy")) if rcls(x) == "VlanPort"]
        out.append(opt(e, rid(e), f"TN port {rid(a.get('encapsulation'))}" + (f" · VLANs {', '.join(map(str, vl))}" if vl else ""),
                       c.port_state(e), ["Management"] if c.is_mgmt(e) else None))
    return out


def port_choices(c: Ctx, skip: str | None = None) -> list[dict]:
    """Existing Ethernet ports plus every TN connector that is not configured yet (created by the plan)."""
    return _eth_opts(c, skip) + [opt(f"new:{x['id']}", f"{x['id'].replace('_', ' ')} (not configured yet)", x["sub"], x["state"])
                                 for x in free_connectors(c)]


def ensure_port(c: Ctx, p: "Plan", value: Any, phase: str = "prepare", copy_from: str | None = None,
                field: str | None = None) -> str | None:
    """EthernetPort DN for a port choice; for a connector that is not configured yet the plan creates its TnPort
    (if missing) and EthernetPort first, in the given phase."""
    if value in c.mos and rcls(value) == "EthernetPort":
        return value
    if not (isinstance(value, str) and value.startswith("new:")):
        p.err("Not one of the choices.", field)
        return None
    label = value[4:]
    if not re.fullmatch(r"[A-Z][A-Z0-9_]{1,30}", label):
        p.err("Use the connector label with underscores, e.g. TN_B.", field)
        return None
    if label in p.memo:
        return p.memo[label]
    fc = next((x for x in free_connectors(c) if x["id"] == label), None)
    tn = (fc or {}).get("tn") or f"{FRU1},TnPort={label}"
    eth = (fc or {}).get("eth_dn") or f"{TRANSPORT},EthernetPort={label}"
    if eth in c.mos:
        n = 2
        while f"{TRANSPORT},EthernetPort={label}_{n}" in c.mos:
            n += 1
        p.note(f"EthernetPort={label} already exists on another TN port: the new one is named {label}_{n}.")
        eth = f"{TRANSPORT},EthernetPort={label}_{n}"
    for n_ in (fc or {}).get("notes") or []:
        if re.search(r"because no TnPort", n_):
            continue   # that is what this plan configures
        p.warn(f"{label.replace('_', ' ')}: {n_}" + (" The port stays down and carries no traffic until a module and cable are present." if "No SFP" in n_ else ""),
               "danger" if "No SFP" in n_ else "warn")
    if any(c.a(e).get("encapsulation") == tn for e in c.of("EthernetPort")):
        p.err(f"TnPort {label} already has an Ethernet port: choose it in the list.", field)
        return None
    if tn not in c.mos:
        p.create(tn, {}, label=f"TN port {label} (connector {label.replace('_', ' ')})", phase=phase)
    attrs: dict[str, Any] = {"encapsulation": tn, "administrativeState": "UNLOCKED"}
    if copy_from:
        sa = c.read(copy_from)
        for k in ("admOperatingMode", "autoNegEnable", "userLabel"):
            if sa.get(k) not in (None, ""):
                attrs[k] = sa[k]
    p.create(eth, attrs, label=f"Ethernet port {label}", phase=phase)
    p.memo[label] = eth
    p.note(f"{label.replace('_', ' ')} is not configured yet: the plan creates "
           + ("" if tn in c.mos else f"TnPort={label} and ") + f"EthernetPort={label} before using it.")
    return eth


# ======================================================================= fields
def F(key: str, label: str, kind: str, value: Any = None, **kw) -> dict:
    f = {"key": key, "label": label, "kind": kind, "value": value}
    f.update({k: v for k, v in kw.items() if v is not None})
    return f


def AF(ctx: Ctx, q: str | None, attr: str, key: str | None = None, label: str | None = None, value: Any = None, **kw) -> dict:
    """A field typed from the model: ranges, enums, length, unit, description, preconditions."""
    a = ctx.attr_def(q, attr)
    t = a.get("type") or {}
    kind = {"int": "int", "boolean": "bool", "enum": "enum", "string": "text"}.get(t.get("kind"), "text")
    f = F(key or attr, label or attr, kind, value, doc={"q": q, "attr": attr}, model_help=_summary(a.get("description"), 200))
    rng = t.get("ranges") or []
    if kind == "int" and rng:
        if len(rng) > 1 and all(r[0] == r[1] for r in rng):
            f["kind"] = "enum"
            f["options"] = [{"value": r[0], "label": f"{r[0]:,}".replace(",", " ") + (f" {t.get('unit')}" if t.get("unit") else "")}
                            for r in rng]
        else:
            f["min"], f["max"] = rng[0][0], rng[-1][1]
            if len(rng) > 1:
                f["ranges"] = rng
    if kind == "enum":
        e = ctx.mom.lookup(ctx.mom.enums, t.get("ref"), t.get("mim")) or {}
        f["options"] = [{"value": m["name"], "label": m["name"], "sub": _summary(m.get("description"), 120)}
                        for m in e.get("members", []) if not m.get("obsolete")]
    if kind == "text" and t.get("length"):
        f["maxlen"] = t["length"][1]
    if t.get("unit"):
        f["unit"] = t["unit"]
    notes = [x for x in (a.get("precondition"), a.get("takesEffect") and f"Takes effect: {a['takesEffect']}",
                         a.get("disturbances")) if x]
    if notes:
        f["notes"] = notes
    f.update({k: v for k, v in kw.items() if v is not None})
    return f


def opt(value: Any, label: str, sub: str | None = None, state: tuple[str, str] | None = None,
        tags: list[str] | None = None, disabled: str | None = None, **kw) -> dict:
    o: dict[str, Any] = {"value": value, "label": label}
    if sub:
        o["sub"] = sub
    if state:
        o["state"] = {"text": state[0], "tone": state[1]}
    if tags:
        o["tags"] = tags
    if disabled:
        o["disabled"] = True
        o["why"] = disabled
    o.update(kw)
    return o


class Vals:
    """Typed access to submitted values; problems become field errors on the plan."""

    def __init__(self, values: dict, plan: "Plan"):
        self.v = values or {}
        self.p = plan

    def str(self, k: str, required: bool = True, maxlen: int | None = None, default: str | None = None) -> str | None:
        x = self.v.get(k)
        x = (str(x).strip() if x is not None else "") or (default or "")
        if not x:
            if required:
                self.p.err("A value is required.", k)
            return None
        if maxlen and len(x) > maxlen:
            self.p.err(f"At most {maxlen} characters.", k)
        return x

    def int(self, k: str, lo: int | None = None, hi: int | None = None, required: bool = True,
            ranges: list | None = None, default: int | None = None) -> int | None:
        x = self.v.get(k)
        if x in (None, ""):
            if default is not None:
                return default
            if required:
                self.p.err("A number is required.", k)
            return None
        try:
            n = int(str(x).strip())
        except ValueError:
            self.p.err("Must be a whole number.", k)
            return None
        if ranges and not any(r[0] <= n <= r[1] for r in ranges):
            self.p.err("Allowed: " + ", ".join(f"{a}–{b}" if a != b else str(a) for a, b in ranges) + ".", k)
            return None
        if (lo is not None and n < lo) or (hi is not None and n > hi):
            self.p.err(f"Must be between {lo} and {hi}.", k)
            return None
        return n

    def ip(self, k: str, required: bool = True) -> str | None:
        x = self.str(k, required)
        if x is None:
            return None
        a = _ip(x)
        if a is None:
            self.p.err("Not an IPv4 address (like 10.0.2.55).", k)
            return None
        if a.is_multicast or a.is_unspecified or a == ipaddress.IPv4Address("255.255.255.255"):
            self.p.err("Must be a unicast address.", k)
            return None
        return str(a)

    def bool(self, k: str, default: bool = False) -> bool:
        x = self.v.get(k)
        if x is None or x == "":
            return default
        return x in (True, "true", "1", 1, "on", "yes")

    def choice(self, k: str, allowed, required: bool = True, default: Any = None) -> Any:
        x = self.v.get(k)
        if x in (None, ""):
            x = default
        if x in (None, ""):
            if required:
                self.p.err("Choose one.", k)
            return None
        if allowed is not None and x not in allowed:
            self.p.err("Not one of the choices.", k)
            return None
        return x

    def multi(self, k: str, allowed=None, required: bool = True, default: list | None = None) -> list:
        """A multi-select: the submitted value is a list (or a single value, or empty). Returns a
        de-duplicated list in submission order; unknown values (when ``allowed`` is given) are an error."""
        x = self.v.get(k)
        if x in (None, ""):
            x = list(default) if default else []
        if not isinstance(x, list):
            x = [x]
        out: list = []
        for i in x:
            if i in (None, "") or i in out:
                continue
            out.append(i)
        if not out and required:
            self.p.err("Choose at least one.", k)
            return []
        if allowed is not None:
            bad = [i for i in out if i not in allowed]
            if bad:
                self.p.err("Not one of the choices.", k)
        return out


# ======================================================================= plans
class Plan:
    def __init__(self, task: "Task", ctx: Ctx, target: str | None):
        self.task, self.ctx, self.target = task, ctx, target
        self.phases: list[dict] = []
        self.diff: list[dict] = []
        self.verify: list[dict] = []
        self.warnings: list[dict] = []
        self.errors: list[dict] = []
        self.notes: list[str] = []
        self.locks: list[dict] = []
        self.disruption = task.disruption
        self.connection = False
        self.confirm_text: str | None = None
        self.post: dict = {}
        self.summary = ""
        self.layout: dict | None = None   # task specific before/after view
        self.memo: dict[str, str] = {}
        self.derived: list[dict] = []     # values the task worked out for the user: {label, value, why}
        self.features: list[dict] = []    # licensed features the change relies on, with their state (need_feature)
        self.vals: "Vals | None" = None
        self.skip_backup: str | None = None   # why this run takes no backup (it changes no configuration, say)
        self.confirm_box: dict | None = None  # typed confirmation without a connection cut: see typed()

    # -- messages
    def err(self, text: str, field: str | None = None) -> None:
        if not any(e["text"] == text and e["field"] == field for e in self.errors):
            self.errors.append({"text": text, "field": field})

    def warn(self, text: str, level: str = "warn") -> None:
        if not any(w["text"] == text for w in self.warnings):
            self.warnings.append({"level": level, "text": text})

    def note(self, text: str) -> None:
        if text not in self.notes:
            self.notes.append(text)

    def derive(self, label: str, value: Any, why: str) -> None:
        """A value the task chose for the user, shown on the review step with the reason."""
        row = {"label": label, "value": value if isinstance(value, str) else _fmt(value), "why": why}
        if row not in self.derived:
            self.derived.append(row)

    def raise_to(self, level: str) -> None:
        rank = {"none": 0, "service": 1, "connection": 2}
        if rank[level] > rank[self.disruption]:
            self.disruption = level

    def cut(self, confirm: str, why: str | None = None) -> None:
        """Mark the plan connection-affecting (it may cut this manager's access to the node)."""
        self.raise_to("connection")
        self.connection = True
        self.confirm_text = self.confirm_text or confirm
        if why:
            self.warn(why, "danger")

    def typed(self, confirm: str, title: str, text: list[str]) -> None:
        """Ask for typed confirmation (confirm) of a disruptive change that does not move this manager's connection,
        with its own warning box on the review step (title, paragraphs)."""
        self.confirm_text = self.confirm_text or confirm
        self.confirm_box = {"title": title, "text": text}

    # -- phases
    def phase(self, key: str, title: str, kind: str = "edit", role: str | None = None, **kw) -> dict:
        for ph in self.phases:
            if ph["key"] == key:
                return ph
        ph = {"key": key, "title": title, "kind": kind, "role": role or key,
              "order": ORDER.get(role or key, 40) + len(self.phases) / 100}
        if kind == "edit":
            ph["changes"] = []
        ph.update(kw)
        self.phases.append(ph)
        return ph

    def _ph(self, phase: str | None) -> dict:
        key = phase or "main"
        return next((x for x in self.phases if x["key"] == key), None) or self.phase(key, PHASE_TITLES.get(key, "Apply the change"))

    def set(self, dn: str, new: dict, old: dict | None = None, label: str | None = None, phase: str | None = None,
            verify: bool = True) -> bool:
        cur = old if old is not None else self.ctx.read(dn)
        attrs = {k: v for k, v in new.items() if not _same(cur.get(k), v)}
        if not attrs:
            return False
        ph = self._ph(phase)
        ph["changes"].append({"op": "set", "dn": dn, "attrs": attrs})
        self.diff.append({"dn": dn, "label": label or short(dn), "op": "set", "phase": ph["key"],
                          "attrs": [{"name": k, "old": cur.get(k), "new": v} for k, v in attrs.items()]})
        if verify:
            self.verify.append({"dn": dn, "attrs": attrs, "phase": ph["key"]})
        return True

    def create(self, dn: str, attrs: dict, label: str | None = None, phase: str | None = None) -> None:
        ph = self._ph(phase)
        clean = {k: v for k, v in attrs.items() if v not in (None, "", [])}
        ph["changes"].append({"op": "create", "dn": dn, "attrs": clean})
        self.diff.append({"dn": dn, "label": label or short(dn), "op": "create", "phase": ph["key"],
                          "attrs": [{"name": k, "old": None, "new": v} for k, v in clean.items()]})
        self.verify.append({"dn": dn, "exists": True, "attrs": clean, "phase": ph["key"]})

    def delete(self, dn: str, label: str | None = None, phase: str | None = None) -> None:
        ph = self._ph(phase)
        ph["changes"].append({"op": "delete", "dn": dn})
        self.diff.append({"dn": dn, "label": label or short(dn), "op": "delete", "phase": ph["key"], "attrs": []})
        self.verify.append({"dn": dn, "exists": False, "phase": ph["key"]})

    def action(self, key: str, title: str, dn: str, action: str, params: dict, old_params: dict | None = None,
               expect: dict | None = None, label: str | None = None) -> dict:
        ph = self.phase(key, title, kind="action", role="action", dn=dn, action=action, params=params,
                        reverse=({"dn": dn, "action": action, "params": old_params} if old_params else None))
        self.diff.append({"dn": dn, "label": label or short(dn), "op": "action", "phase": key, "action": action,
                          "attrs": [{"name": k, "old": (old_params or {}).get(k), "new": v} for k, v in params.items()]})
        if expect:
            self.verify.append({"dn": dn, "attrs": expect, "phase": key})
        return ph

    def lock(self, dn: str, label: str, why: str, attr: str = "administrativeState") -> None:
        """Lock dn around the main change (separate transactions) and put back the state it had."""
        cur = self.ctx.read(dn).get(attr)
        if cur in ("LOCKED", None):
            if cur == "LOCKED":
                self.note(f"{label} is already locked: it stays locked.")
            return
        if any(lk["dn"] == dn for lk in self.locks):
            return
        self.locks.append({"dn": dn, "label": label, "from": cur, "why": why})
        self.phase("lock", "Lock what the change needs locked", role="lock")["changes"].append(
            {"op": "set", "dn": dn, "attrs": {attr: "LOCKED"}})
        self.phase("restore", "Put back the previous state", role="restore", always=True)["changes"].append(
            {"op": "set", "dn": dn, "attrs": {attr: cur}})
        self.verify.append({"dn": dn, "attrs": {attr: cur}, "phase": "restore"})
        self.raise_to("service")

    # -- output
    def ordered(self) -> list[dict]:
        return sorted(self.phases, key=lambda x: x["order"])

    def signature(self) -> str:
        """<changes hash>[-<licence/feature state hash>]: the run's pre-check rebuilds the plan and compares both parts."""
        body: list[Any] = [(x["key"], x.get("changes"), x.get("dn"), x.get("action"), x.get("params")) for x in self.ordered()]
        body.append([(d["dn"], [(a["name"], a["old"]) for a in d["attrs"]]) for d in self.diff])
        sig = hashlib.sha256(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()[:16]
        if self.features:
            fs = [(f["key"], f.get("licence"), f.get("feature"), f.get("service")) for f in self.features]
            sig += "-" + hashlib.sha256(json.dumps(fs, default=str).encode()).hexdigest()[:6]
        return sig

    def to_dict(self) -> dict:
        phases = [{k: v for k, v in x.items() if k != "order"} for x in self.ordered()]
        if self.connection and not any(x.get("cut") for x in phases):
            for x in phases:
                if x["role"] in ("main", "mgmt"):
                    x["cut"] = True
        return {"task": self.task.id, "title": self.task.title, "target": self.target, "summary": self.summary,
                "phases": phases, "diff": self.diff, "verify": self.verify, "warnings": self.warnings,
                "errors": self.errors, "notes": self.notes, "locks": self.locks, "disruption": self.disruption,
                "connection": self.connection, "confirm_text": self.confirm_text, "post": self.post,
                "layout": self.layout, "derived": self.derived, "features": self.features,
                "skip_backup": self.skip_backup, "confirm_box": self.confirm_box,
                "stale": sorted(set(self.ctx.stale)), "signature": self.signature()}


# ======================================================================= task registry
TASKS: dict[str, "Task"] = {}
# ======================================================================= licensed features (shared by every task)
LM = f"{ME},SystemFunctions=1,Lm=1"
# Features tasks depend on: found by the key the node lists in Lm=1 (FeatureState=<keyId>), else by their description.
FEAT: dict[str, tuple[str, str, str]] = {
    "ca": ("CXC4011476", r"^carrier ?aggregation$", "Carrier Aggregation"),
    "ca_fddtdd": ("CXC4011922", r"carrier aggregation fdd.?tdd", "Carrier Aggregation FDD-TDD"),
    "ca_3cc": ("CXC4011714", r"three ?dl ?carrier ?aggregation|3cc dl carrier", "3CC DL Carrier Aggregation"),
    "ca_4cc": ("CXC4011980", r"4cc dl carrier aggregation", "4CC DL Carrier Aggregation Extension"),
    "ca_5cc": ("CXC4011981", r"5cc dl carrier aggregation", "5CC DL Carrier Aggregation Extension"),
    "ca_6cc": ("CXC4012345", r"6cc dl carrier aggregation", "6CC DL Carrier Aggregation Extension"),
    "ca_7cc": ("CXC4012346", r"7cc dl carrier aggregation", "7CC DL Carrier Aggregation Extension"),
    "ca_ul": ("CXC4011973", r"^uplink carrier aggregation$", "Uplink Carrier Aggregation"),
    "dyn_scell": ("CXC4011559", r"dynamic scell selection", "Dynamic SCell Selection for Carrier Aggregation"),
    "csp": ("CXC4012097", r"configurable scell priority", "Configurable SCell Priority"),
    "gse": ("CXC4012111", r"global scell evaluation", "Global SCell Evaluation for Carrier Aggregation"),
    "asm": ("CXC4012123", r"automatic scell management", "Automatic SCell Management"),
    "anr": ("CXC4010620", r"^anr$|automated neighbo", "Automated Neighbor Relations (ANR)"),
    "endc": ("CXC4012218", r"basic intelligent connectivity", "Basic Intelligent Connectivity (EN-DC)"),
    "dl256": ("CXC4011969", r"256.?qam downlink", "256-QAM Downlink"),
    "ul64": ("CXC4011946", r"64.?qam uplink", "64-QAM Uplink"),
    "ul256": ("CXC4012344", r"^256.?qam uplink$", "256-QAM Uplink"),
    "nr_ul256": ("", r"256.?qam.*(ul|uplink).*(low|mid)|256qamullowmidband", "256-QAM UL Low/Mid-Band (NR)"),
}


def feature_dn(c: Ctx, key: str) -> str | None:
    """The FeatureState MO of a FEAT key (or the DN itself when given one)."""
    if key.startswith(ME + ","):
        return key if key in c.mos else None
    kid, rx, _ = FEAT[key]
    if kid and f"{LM},FeatureState={kid}" in c.mos:
        return f"{LM},FeatureState={kid}"
    r = re.compile(rx, re.I)
    for d in c.of("FeatureState"):
        if r.search((c.a(d).get("description") or "").strip()):
            return d
    return None


def feature_state(c: Ctx, key: str, live: bool = False) -> dict:
    dn = feature_dn(c, key)
    kid, _, name = FEAT.get(key) or (rid(key), "", rid(key))
    if not dn:
        return {"key": key, "keyId": kid or "—", "name": name, "dn": None, "present": False, "licensed": False,
                "active": False, "operable": False, "text": "not listed on this node", "byname": not kid}
    a = c.read(dn) if live else c.a(dn)
    lic, st, svc = a.get("licenseState"), a.get("featureState"), a.get("serviceState")
    text = ("active" if st == "ACTIVATED" and svc == "OPERABLE" else f"activated, {str(svc).lower()}" if st == "ACTIVATED"
            else "licensed, deactivated" if lic == "ENABLED" else "no licence")
    return {"key": key, "keyId": a.get("keyId") or rid(dn), "name": a.get("description") or name, "dn": dn, "present": True,
            "licensed": lic == "ENABLED", "active": st == "ACTIVATED", "operable": svc == "OPERABLE", "text": text, "a": a,
            "licenseState": lic, "featureState": st, "serviceState": svc}


def feature_line(c: Ctx, keys: list[str]) -> str:
    return "; ".join(f"{fs['name']} ({fs['keyId']}): {fs['text']}" for fs in (feature_state(c, k) for k in keys))


def need_feature(c: Ctx, p: "Plan", key: str, why: str, required: bool = True, field: str | None = None,
                 default: bool = True) -> dict:
    """A licensed feature the chosen options rely on (key: a FEAT key or a FeatureState DN).

    Listed in the plan's features (the values step shows them in a "Licences and features" panel, the review too).
    Licensed but deactivated: activated in a phase of its own right after the backup, unless the user unticks
    "Activate ... first" (value feat.<keyId>), then a plain warning that the change does not take effect until it is.
    No licence: it cannot be enabled from here; a required feature (or the field that needs it) blocks the plan.
    Returns the row; row["usable"] tells whether the feature works once the plan has run."""
    fs = feature_state(c, key, live=True)
    name, kid = fs["name"], fs["keyId"]
    fkey = f"feat.{kid}"
    row = {"key": kid, "name": name, "why": why, "required": required, "licence": fs.get("licenseState"),
           "feature": fs.get("featureState"), "service": fs.get("serviceState"), "action": "none", "field": fkey,
           "offer": False, "activate": False, "licenses": False, "usable": False}
    prev = next((r for r in p.features if r["key"] == kid), None)
    if prev:   # several parts need the same feature: one row, the strictest need, all the reasons
        if why not in prev["why"]:
            prev["why"] += f"; {why}"
        prev["required"] = prev["required"] or required
        if not prev["usable"] and (required or field) and prev["licenses"]:
            p.err(f"{name} ({kid}) has no licence on this node, so {why} cannot work. It cannot be enabled from here: install "
                  "the licence key file on the Licenses page first.", field or fkey)
        return prev
    level = "danger" if required else "warn"
    if not fs["present"] and fs.get("byname"):
        row.update(state="not found by name", tone="warning")
        p.warn(f"{name}: no feature with that name is in this node's licence list (Lm=1); {why} needs it. Check the "
               "Licenses page before relying on it.")
    elif not fs["present"]:
        row.update(state="not listed on this node", tone="critical" if required else "neutral", licenses=True)
        if required or field:
            p.err(f"{name} ({kid}) is not in this node's licence list (Lm=1): {why} cannot work on this node.", field or fkey)
        else:
            p.warn(f"{name} ({kid}) is not in this node's licence list (Lm=1): {why} is not available.")
    elif fs["active"] and fs["operable"]:
        row.update(state="active", tone="good", usable=True)
    elif not fs["licensed"]:
        row.update(state="no licence", tone="critical" if (required or field) else "warning", licenses=True)
        text = (f"{name} ({kid}) has no licence on this node (licenseState {fs.get('licenseState')}), so {why} cannot work. "
                "It cannot be enabled from here: install the licence key file on the Licenses page first.")
        if required or field:
            p.err(text, field or fkey)
        else:
            p.warn(text)
    elif not fs["active"]:
        row.update(offer=True)
        row.update(offer_default=default)
        if p.vals.bool(fkey, default) if p.vals is not None else default:
            p.phase("features", "Activate the licensed features first", role="features")
            p.set(fs["dn"], {"featureState": "ACTIVATED"}, fs["a"], label=f"Feature {name} ({kid})", phase="features")
            row.update(state="licensed, deactivated: activated first", tone="info", action="activate", activate=True, usable=True)
        else:
            row.update(state="licensed, deactivated: left off", tone="warning")
            p.warn(f"You chose not to activate {name} ({kid}): {why} does not take effect until the feature is active. The "
                   "configuration is still written (the model accepts it without the feature).", level)
    else:
        row.update(state=f"activated, {str(fs.get('serviceState')).lower()}", tone="warning")
        p.warn(f"{name} ({kid}) is activated but {fs.get('serviceState')}: check its licence and alarms; {why} may not work.", level)
    p.features.append(row)
    return row


CATEGORIES = ["Network moves", "Transport and IP", "Core network (S1)", "LTE cells", "Neighbours, CA and EN-DC", "NR cells",
              "NR core and neighbours", "NR site", "System"]


def register(cls):
    t = cls()
    TASKS[t.id] = t
    return cls


class Task:
    id = ""
    title = ""
    category = ""
    purpose = ""
    disruption = "none"          # none | service | connection (the plan may raise it)
    target_label: str | None = None
    target_help: str | None = None
    target_dn = True             # targets are MO DNs (normalised); False: opaque values (a file path, say), kept as given
    keywords = ""
    headline = False

    def applicable(self, c: Ctx) -> str | None:
        return None

    def targets(self, c: Ctx) -> list[dict]:
        return []

    def live(self, c: Ctx, target: str | None) -> list[str]:
        """MOs to read live before the form is built (so the prefilled values are current)."""
        return [target] if target else []

    def fields(self, c: Ctx, target: str | None) -> list[dict]:
        return []

    def groups(self, c: Ctx, target: str | None) -> list[dict] | None:
        return None

    def intro(self, c: Ctx, target: str | None) -> list[dict]:
        return []

    def concept(self, c: Ctx, target: str | None) -> list[str]:
        """Short plain-language paragraphs explaining the networking concept behind the task, shown
        above the form. Empty for tasks that need no explanation."""
        return []

    def plan(self, c: Ctx, target: str | None, v: Vals, p: Plan) -> None:
        raise NotImplementedError

    def meta(self) -> dict:
        return {"id": self.id, "title": self.title, "category": self.category, "purpose": self.purpose,
                "disruption": self.disruption, "target_label": self.target_label, "keywords": self.keywords,
                "headline": self.headline}


class NotInModel(Task):
    """A common task this node's model does not allow: listed with the reason."""
    why = ""

    def applicable(self, c: Ctx) -> str | None:
        return self.why


def _cells(c: Ctx) -> list[str]:
    return c.of("EUtranCellFDD") + c.of("EUtranCellTDD")


def _pci(a: dict) -> Any:
    try:
        return int(a.get("physicalLayerCellIdGroup")) * 3 + int(a.get("physicalLayerSubCellId"))
    except (TypeError, ValueError):
        return "—"


def _cell_opts(c: Ctx) -> list[dict]:
    out = []
    for dn in _cells(c):
        a = c.a(dn)
        fdd = rcls(dn) == "EUtranCellFDD"
        ear = f"EARFCN {a.get('earfcndl')}/{a.get('earfcnul')}" if fdd else f"EARFCN {a.get('earfcn')}"
        sub = f"{'FDD' if fdd else 'TDD'} · Band {a.get('freqBand')} · {ear} · PCI {_pci(a)}"
        st = (a.get("administrativeState"), a.get("operationalState"))
        tone = "good" if st == ("UNLOCKED", "ENABLED") else "warning" if st[0] == "LOCKED" else "critical"
        label = f"{rcls(dn)}={rid(dn)}" + (f" · {a['userLabel']}" if a.get("userLabel") else "")
        out.append(opt(dn, label, sub, (f"{(st[0] or '').lower()}, {(st[1] or '').lower()}", tone)))
    return out


def _addr_opts(c: Ctx) -> list[dict]:
    out = []
    mg = c.mgmt()
    for dn in c.of("AddressIPv4"):
        ch = c.chain(dn)
        i = _iface(ch["address"])
        tags = ch["users"] + (["This manager connects here"] if i and str(i.ip) == mg["host"] else [])
        out.append(opt(dn, ch["address"] or f"AddressIPv4={rid(dn)} (no address)", c.chain_label(ch),
                       c.port_state(ch["eth"]), tags))
    return out


def _gateway_of(c: Ctx, router: str | None) -> tuple[str | None, str | None]:
    """(NextHop dn, address) of a router's default route."""
    if not router:
        return None, None
    for dst in c.of("Dst", router):
        if c.a(dst).get("dst") == "0.0.0.0/0":
            for nh in c.kids(dst, "NextHop"):
                if c.a(nh).get("address"):
                    return nh, c.a(nh)["address"]
    return None, None


def _mgmt_cut(c: Ctx, p: Plan, dns: list[str], confirm: str, what: str) -> None:
    if any(c.is_mgmt(d) for d in dns):
        cc = confirmed_commit(c)
        p.cut(confirm, f"{what} carries the management traffic this manager uses to reach the node "
                       f"({c.mgmt()['host']}). If the new setting is wrong, the node becomes unreachable from here.")
        if not cc["supported"]:
            p.note("No automatic fallback: " + cc["text"] + " If the node does not answer afterwards, check the cable, "
                   "the switch port (VLAN, speed) and the new address, or restore the backup this task takes "
                   "(on site with the LMT, or from the Backups page once the node is reachable).")


def _addr_in_use(c: Ctx, ip: str, skip: str | None = None) -> str | None:
    for dn in c.of("AddressIPv4"):
        if dn == skip:
            continue
        i = _iface(c.a(dn).get("address"))
        if i and str(i.ip) == ip:
            return dn
    return None


def _manager_ip(c: Ctx) -> ipaddress.IPv4Address | None:
    try:
        from .logs import callback_host
        return _ip(callback_host(c.rt.settings))
    except Exception:
        return None


def _covers(c: Ctx, dst: str | None) -> bool:
    """Does a route destination cover the address this manager reaches the node from?"""
    me = _manager_ip(c)
    try:
        return bool(dst and me) and me in ipaddress.IPv4Network(dst, strict=False)
    except ValueError:
        return False


# ======================================================================= Transport and IP
@register
class IpAddress(Task):
    id = "ip-address"
    title = "Change an IP address"
    category = "Transport and IP"
    purpose = "Give an IP interface a new address or prefix length, and its gateway if the subnet changes."
    disruption = "service"
    target_label = "Which address?"
    keywords = "ip address prefix subnet netmask addressipv4 oam"

    def applicable(self, c):
        return None if c.of("AddressIPv4") else "No IPv4 addresses (AddressIPv4) are configured."

    def targets(self, c):
        return _addr_opts(c)

    def live(self, c, t):
        nh, _ = _gateway_of(c, c.chain(t).get("router"))
        return [t] + ([nh] if nh else [])

    def fields(self, c, t):
        ch = c.chain(t)
        i = _iface(ch["address"])
        q = c.q(t)
        out = [AF(c, q, "address", "ip", "New address", str(i.ip) if i else "", kind="ip", current=str(i.ip) if i else None),
               F("prefix", "Prefix length", "int", i.network.prefixlen if i else 24, min=1, max=32,
                 current=i.network.prefixlen if i else None, help="Subnet size: 24 means 255.255.255.0.")]
        nh, gw = _gateway_of(c, ch["router"])
        if nh:
            out.append(AF(c, c.q(nh), "address", "gateway", "Default gateway", gw, kind="ip", current=gw,
                          help=f"Next hop of the default route in Router {ch['routerId']}. Change it too if the new "
                               f"address is in another subnet."))
        if i and str(i.ip) == c.mgmt()["host"]:
            out.append(F("update_device", "Update this device's address in EasyElementManager", "bool", True,
                         help="After the change is verified, the manager connects to the node at the new address.",
                         role="option"))
        return out

    def intro(self, c, t):
        ch = c.chain(t)
        return [{"label": "Now", "value": ch["address"]}, {"label": "Path", "value": c.chain_label(ch)},
                {"label": "Used by", "value": ", ".join(ch["users"]) or "nothing"}]

    def plan(self, c, t, v, p):
        ch = c.chain(t)
        ip, pre = v.ip("ip"), v.int("prefix", 1, 32)
        if ip is None or pre is None:
            return
        new = ipaddress.IPv4Interface(f"{ip}/{pre}")
        if pre <= 30 and new.ip in (new.network.network_address, new.network.broadcast_address):
            p.err(f"{ip} is the network or broadcast address of {new.network}.", "ip")
        if pre == 32:
            p.warn("A /32 address has no subnet: the default gateway cannot be reached on-link.")
        other = _addr_in_use(c, ip, t)
        if other:
            p.err(f"{ip} is already used by {short(other)}.", "ip")
        for dn in c.of("AddressIPv4", ch["router"]):
            o = _iface(c.a(dn).get("address"))
            if dn != t and o and o.network.overlaps(new.network):
                p.err(f"The subnet overlaps {o} on {short(dn)} in the same router.", "prefix")
        cur = c.read(t)
        p.set(t, {"address": str(new)}, cur, label=f"Address in Router {ch['routerId']}")
        nh, gw = _gateway_of(c, ch["router"])
        g = v.ip("gateway", required=False) if nh else None
        if nh and g and g != c.read(nh).get("address"):
            p.set(nh, {"address": g}, c.read(nh), label=f"Default gateway of Router {ch['routerId']}")
        eff = g or gw
        if eff and _ip(eff) not in new.network:
            p.warn(f"The default gateway {eff} is not in {new.network}: the node cannot reach it on-link.", "danger")
        if eff and eff == ip:
            p.err("The address cannot be the gateway's address.", "ip")
        p.summary = f"Change {cur.get('address')} to {new} ({c.chain_label(ch)})."
        users = ch["users"]
        if any("control plane" in u for u in users):
            p.warn("S1/X2 signalling uses this address: the SCTP association to the MME is re-established from the new "
                   "address (cells lose service for a few seconds).")
        if any("user plane" in u for u in users):
            p.warn("The LTE user plane uses this address: GTP-U moves to the new address. If the core (S-GW / UPF) or a "
                   "firewall filters by eNodeB address, update it there.")
        i_old = _iface(cur.get("address"))
        if any("Management" in u for u in users) or c.is_mgmt(t):
            _mgmt_cut(c, p, [t], str(new.ip), "This address")
            if i_old and str(i_old.ip) != str(new.ip):
                p.post["verify_host"] = str(new.ip)
                if v.bool("update_device", True) and str(i_old.ip) == c.mgmt()["host"]:
                    p.post["device_host"] = str(new.ip)


@register
class Gateway(Task):
    id = "gateway"
    title = "Change the default gateway or a route's next hop"
    category = "Transport and IP"
    purpose = "Point a static route (usually the default route) at a different next-hop router."
    disruption = "service"
    target_label = "Which route?"
    keywords = "gateway default route next hop static routing"

    def applicable(self, c):
        return None if any(c.a(n).get("address") for n in c.of("NextHop")) else "No static routes with a next-hop address."

    def targets(self, c):
        out = []
        for nh in c.of("NextHop"):
            a = c.a(nh)
            if not a.get("address"):
                continue
            dst = parent(nh)
            router = parent(parent(dst))
            d = c.a(dst).get("dst")
            out.append(opt(nh, f"{'Default route' if d == '0.0.0.0/0' else d} via {a['address']}",
                           f"Router {rid(router)} · distance {a.get('adminDistance', 1)}",
                           tags=["Management"] if c.is_mgmt(router) else None))
        return out

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "address", "address", "New next hop", a.get("address"), kind="ip", current=a.get("address"))]

    def plan(self, c, t, v, p):
        g = v.ip("address")
        if not g:
            return
        router = parent(parent(parent(t)))
        if not any(_iface(c.a(dn).get("address")) and _ip(g) in _iface(c.a(dn)["address"]).network for dn in c.of("AddressIPv4", router)):
            p.warn(f"{g} is not in the subnet of any interface of Router {rid(router)}: the route will not be usable.", "danger")
        if _addr_in_use(c, g):
            p.err(f"{g} is an address of this node.", "address")
        for sib in c.kids(parent(t), "NextHop"):
            if sib != t and c.a(sib).get("address") == g:
                p.err("Another next hop of this route already has that address.", "address")
        p.set(t, {"address": g}, c.read(t), label=f"Next hop in Router {rid(router)}")
        d = c.a(parent(t)).get("dst")
        p.summary = f"Route {d} in Router {rid(router)} goes via {g}."
        if d == "0.0.0.0/0" or _covers(c, d):
            _mgmt_cut(c, p, [router], g, f"Router {rid(router)}")


@register
class RouteAdd(Task):
    id = "route-add"
    title = "Add a static route"
    category = "Transport and IP"
    purpose = "Send traffic for a destination network through a chosen next-hop router."
    target_label = "In which router?"
    keywords = "static route add destination network next hop"

    def applicable(self, c):
        return None if c.of("Router") else "No routers (Router) are configured."

    def targets(self, c):
        out = []
        for r in c.of("Router", TRANSPORT):
            addrs = [c.a(a).get("address") for a in c.of("AddressIPv4", r) if c.a(a).get("address")]
            n = len(c.of("NextHop", r))
            out.append(opt(r, f"Router {rid(r)}", ", ".join(addrs) or "no addresses",
                           tags=[f"{n} route{'s' if n != 1 else ''}"] + (["Management"] if c.is_mgmt(r) else [])))
        return out

    def fields(self, c, t):
        q_dst, q_nh = "RtnRoutesStaticRouteIPv4:Dst", "RtnRoutesStaticRouteIPv4:NextHop"
        return [AF(c, q_dst, "dst", "dst", "Destination network", "", placeholder="10.0.60.0/24", kind="cidr"),
                AF(c, q_nh, "address", "nexthop", "Next hop", "", kind="ip", placeholder="10.0.2.1"),
                AF(c, q_nh, "adminDistance", "distance", "Administrative distance", 1)]

    def plan(self, c, t, v, p):
        raw = v.str("dst")
        nh = v.ip("nexthop")
        dist = v.int("distance", 1, 255, default=1)
        if not raw or not nh or dist is None:
            return
        try:
            net = ipaddress.IPv4Network(raw if "/" in raw else raw + "/32", strict=True)
        except ValueError as e:
            p.err(f"Not a network like 10.0.60.0/24 ({e}).", "dst")
            return
        tbl = f"{t},RouteTableIPv4Static=1"
        existing = next((d for d in c.of("Dst", t) if c.a(d).get("dst") == str(net)), None)
        if not c.exists(tbl):
            p.create(tbl, {}, label=f"Static route table of Router {rid(t)}")
        if existing:
            for k in c.kids(existing, "NextHop"):
                if c.a(k).get("address") == nh:
                    p.err("This route already has that next hop.", "nexthop")
                if str(c.a(k).get("adminDistance", 1)) == str(dist):
                    p.err(f"Another next hop of {net} already has distance {dist}: choose another.", "distance")
            n = 1
            while f"{existing},NextHop={n}" in c.mos:
                n += 1
            p.create(f"{existing},NextHop={n}", {"address": nh, "adminDistance": dist}, label=f"Next hop for {net}")
        else:
            did = "default" if net.prefixlen == 0 else _key_id(str(net).replace("/", "_"))
            dst_dn = f"{tbl},Dst={did}"
            if dst_dn in c.mos:
                p.err(f"A route named {did} already exists.", "dst")
            p.create(dst_dn, {"dst": str(net)}, label=f"Route to {net}")
            p.create(f"{dst_dn},NextHop=1", {"address": nh, "adminDistance": dist}, label=f"Next hop for {net}")
        if not any(_iface(c.a(a).get("address")) and _ip(nh) in _iface(c.a(a)["address"]).network for a in c.of("AddressIPv4", t)):
            p.warn(f"{nh} is not in the subnet of any interface of Router {rid(t)}: the route will not be usable.", "danger")
        p.summary = f"Route {net} via {nh} in Router {rid(t)}."
        if _covers(c, str(net)) and c.is_mgmt(t):
            _mgmt_cut(c, p, [t], nh, f"The new route covers this manager's address, and Router {rid(t)}")


@register
class RouteDelete(Task):
    id = "route-delete"
    title = "Remove a static route"
    category = "Transport and IP"
    purpose = "Delete a static route's next hop, and the route when it was its last next hop."
    disruption = "service"
    target_label = "Which route?"
    keywords = "static route delete remove"

    def applicable(self, c):
        return None if c.of("NextHop") else "No static routes."

    def targets(self, c):
        return Gateway.targets(self, c)

    def plan(self, c, t, v, p):
        dst = parent(t)
        router = parent(parent(dst))
        d = c.a(dst).get("dst")
        if c.is_mgmt(router) and (d == "0.0.0.0/0" or _covers(c, d)):
            me = _manager_ip(c)
            on_link = bool(me) and any(_iface(c.a(a).get("address")) and me in _iface(c.a(a)["address"]).network
                                       for a in c.of("AddressIPv4", router))
            if not on_link:
                p.err(f"Router {rid(router)} carries the management traffic and this manager is reached through this route: "
                      "removing it would cut this manager off. Add the replacement route first.")
                return
        p.delete(t, label=f"Next hop {c.a(t).get('address')} of {d}")
        if len(c.kids(dst, "NextHop")) <= 1:
            p.phase("cleanup", "Remove the now empty route", role="cleanup")
            p.delete(dst, label=f"Route {d}", phase="cleanup")
        p.summary = f"Remove route {d} via {c.a(t).get('address')} from Router {rid(router)}."


@register
class VlanId(Task):
    id = "vlan-id"
    title = "Change a VLAN ID"
    category = "Transport and IP"
    purpose = "Tag an interface's traffic with a different VLAN on the same port."
    disruption = "service"
    target_label = "Which VLAN?"
    keywords = "vlan id tag 802.1q vlanport"

    def applicable(self, c):
        return None if c.of("VlanPort") else "No VLANs (VlanPort) are configured."

    def targets(self, c):
        out = []
        for dn in c.of("VlanPort"):
            a = c.a(dn)
            users = _refs(a.get("reservedBy"))
            addrs = [c.a(x).get("address") for u in users for x in c.of("AddressIPv4", u) if c.a(x).get("address")]
            out.append(opt(dn, f"VLAN {a.get('vlanId')} ({rid(dn)})",
                           f"on port {rid(a.get('encapsulation'))} · " + (", ".join(addrs) or ", ".join(short(u) for u in users) or "unused"),
                           c.port_state(a.get("encapsulation")), ["Management"] if c.is_mgmt(dn) else None))
        return out

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "vlanId", "vlanId", "New VLAN ID", a.get("vlanId"), current=a.get("vlanId"))]

    def plan(self, c, t, v, p):
        n = v.int("vlanId", 1, 4094)
        if n is None:
            return
        cur = c.read(t)
        eth = cur.get("encapsulation")
        for o in c.of("VlanPort"):
            if o != t and c.a(o).get("encapsulation") == eth and str(c.a(o).get("vlanId")) == str(n):
                p.err(f"VLAN {n} is already used on port {rid(eth)} by {rid(o)}.", "vlanId")
        p.set(t, {"vlanId": n}, cur, label=f"VLAN {rid(t)} on {rid(eth)}")
        p.summary = f"VLAN {cur.get('vlanId')} becomes VLAN {n} on port {rid(eth)}."
        p.warn(f"The switch port connected to {rid(eth)} must carry VLAN {n} (tagged) or traffic stops.")
        _mgmt_cut(c, p, [t], f"VLAN {n}", f"VLAN {cur.get('vlanId')}")


@register
class InterfaceMove(Task):
    id = "interface-move"
    title = "Move an IP interface to another VLAN or port"
    category = "Transport and IP"
    purpose = "Carry an IP interface over another existing VLAN, a new VLAN on any port, or a port without VLAN tag."
    disruption = "service"
    target_label = "Which interface?"
    keywords = "interface encapsulation move vlan port interfaceipv4"

    def applicable(self, c):
        return None if c.of("InterfaceIPv4") else "No IP interfaces (InterfaceIPv4)."

    def targets(self, c):
        out = []
        for i in c.of("InterfaceIPv4"):
            enc = c.a(i).get("encapsulation")
            addrs = [c.a(x).get("address") for x in c.of("AddressIPv4", i) if c.a(x).get("address")]
            where = (f"VLAN {c.a(enc).get('vlanId')} on {rid(c.a(enc).get('encapsulation'))}" if enc and rcls(enc) == "VlanPort"
                     else f"untagged on {rid(enc)}" if enc else "loopback")
            out.append(opt(i, f"Router {rid(parent(i))}, interface {rid(i)}", f"{', '.join(addrs) or 'no address'} · {where}",
                           tags=(["Management"] if c.is_mgmt(i) else None),
                           disabled=None if enc else "A loopback interface has no VLAN or port."))
        return out

    def fields(self, c, t):
        enc = c.a(t).get("encapsulation")
        opts = []
        for vp in c.of("VlanPort"):
            if vp == enc:
                continue
            a = c.a(vp)
            users = [u for u in _refs(a.get("reservedBy")) if u != t]
            opts.append(opt(vp, f"VLAN {a.get('vlanId')} on {rid(a.get('encapsulation'))}", f"existing VLAN {rid(vp)}",
                            c.port_state(a.get("encapsulation")), disabled=f"Used by {short(users[0])}" if users else None))
        for e in c.of("EthernetPort"):
            if e == enc:
                continue
            used = [u for u in _refs(c.a(e).get("reservedBy")) if u != t]
            opts.append(opt(e, f"Port {rid(e)} without VLAN tag", "untagged", c.port_state(e),
                            disabled=f"The port carries {short(used[0])}" if used else None))
        opts.append(opt("new", "A new VLAN", "Create a VLAN on a port you choose (any connector, configured or not)"))
        cur_port = c.a(enc).get("encapsulation") if enc and rcls(enc) == "VlanPort" else enc
        return [F("dest", "Move it to", "choice", None, options=opts),
                AF(c, "RtnL2VlanPort:VlanPort", "vlanId", "vlan", "VLAN ID", None, show_if={"key": "dest", "eq": "new"}),
                F("port", "On port", "choice", cur_port, options=port_choices(c), show_if={"key": "dest", "eq": "new"}),
                F("drop_old", "Remove the old VLAN when nothing else uses it", "bool", False,
                  help="Keeps the configuration tidy. The undo puts it back.")]

    def plan(self, c, t, v, p):
        enc = c.read(t).get("encapsulation")
        dest = v.choice("dest", None)
        if not dest:
            return
        if dest == "new":
            n = v.int("vlan", 1, 4094)
            pv = v.choice("port", None)
            if n is None or not pv:
                return
            mg = c.is_mgmt(t)
            port = ensure_port(c, p, pv, phase="prepare" if mg else "main", field="port")
            if not port:
                return
            if mg and pv.startswith("new:"):
                p.phase("check", f"Wait for a link on {rid(port)} (up to 30 s)", kind="check", role="check", check="link", dn=port, wait=30)
            for o in c.of("VlanPort"):
                if c.a(o).get("encapsulation") == port and str(c.a(o).get("vlanId")) == str(n):
                    p.err(f"VLAN {n} already exists on {rid(port)} ({rid(o)}): choose it in the list instead.", "vlan")
            if any(rcls(u) in ("InterfaceIPv4", "InterfaceIPv6") for u in _refs(c.a(port).get("reservedBy"))):
                p.err(f"Port {rid(port)} carries an untagged interface: it cannot have VLANs too.", "port")
            vid = f"{rid(parent(t))}.{n}"
            new = f"{TRANSPORT},VlanPort={vid}"
            if new in c.mos:
                p.err(f"VlanPort {vid} already exists.", "vlan")
            p.create(new, {"vlanId": n, "encapsulation": port, "isTagged": True}, label=f"New VLAN {n} on {rid(port)}")
            dest = new
            where = f"new VLAN {n} on {rid(port)}"
        else:
            if dest not in c.mos or rcls(dest) not in ("VlanPort", "EthernetPort"):
                p.err("Not one of the choices.", "dest")
                return
            if rcls(dest) == "EthernetPort" and any(rcls(u) == "VlanPort" for u in _refs(c.a(dest).get("reservedBy"))):
                p.err(f"Port {rid(dest)} carries VLANs: an interface cannot also use it untagged.", "dest")
            where = (f"VLAN {c.a(dest).get('vlanId')} on {rid(c.a(dest).get('encapsulation'))}" if rcls(dest) == "VlanPort"
                     else f"port {rid(dest)} untagged")
            port = c.a(dest).get("encapsulation") if rcls(dest) == "VlanPort" else dest
        p.set(t, {"encapsulation": dest}, c.read(t), label=f"Interface {rid(t)} of Router {rid(parent(t))}")
        if v.bool("drop_old") and enc and rcls(enc) == "VlanPort":
            others = [u for u in _refs(c.a(enc).get("reservedBy")) if u != t]
            if others:
                p.note(f"The old VLAN {rid(enc)} stays: it is also used by {short(others[0])}.")
            else:
                p.phase("cleanup", "Remove the old VLAN", role="cleanup")
                p.delete(enc, label=f"Old VLAN {rid(enc)}", phase="cleanup")
        p.summary = f"Interface {rid(t)} of Router {rid(parent(t))} moves to {where}."
        p.warn("The switch port must carry the VLAN and the port needs a link, or the interface goes down.")
        _mgmt_cut(c, p, [t], rid(port) if port else "MOVE", "This interface")


@register
class VlanMove(Task):
    id = "vlan-move"
    title = "Move a VLAN to another Ethernet port"
    category = "Transport and IP"
    purpose = "Carry a VLAN (and the interface on it) over a different physical port, configured or not yet."
    disruption = "service"
    target_label = "Which VLAN?"
    keywords = "vlan move port ethernet encapsulation"

    def applicable(self, c):
        return None if c.of("VlanPort") else "No VLANs (VlanPort) are configured."

    def targets(self, c):
        return VlanId.targets(self, c)

    def fields(self, c, t):
        return [F("port", "Move it to port", "choice", None, options=port_choices(c, c.a(t).get("encapsulation")))]

    def plan(self, c, t, v, p):
        pv = v.choice("port", None)
        if not pv:
            return
        mg = c.is_mgmt(t)
        port = ensure_port(c, p, pv, phase="prepare", copy_from=c.a(t).get("encapsulation"), field="port")
        if not port:
            return
        if pv.startswith("new:"):
            p.phase("check", f"Wait for a link on {rid(port)} (up to 30 s)", kind="check", role="check", check="link", dn=port, wait=30)
        cur = c.read(t)
        if port == cur.get("encapsulation"):
            p.err("The VLAN is already on that port.", "port")
            return
        for o in c.of("VlanPort"):
            if o != t and c.a(o).get("encapsulation") == port and str(c.a(o).get("vlanId")) == str(cur.get("vlanId")):
                p.err(f"Port {rid(port)} already has VLAN {cur.get('vlanId')} ({rid(o)}).", "port")
        if any(rcls(u) in ("InterfaceIPv4", "InterfaceIPv6") for u in _refs(c.a(port).get("reservedBy"))):
            p.err(f"Port {rid(port)} carries an untagged interface: it cannot carry VLANs too.", "port")
        if c.port_state(port)[1] == "critical":
            p.warn(f"Port {rid(port)} has no link right now: the VLAN goes down until a cable is connected.", "danger")
        p.set(t, {"encapsulation": port}, cur, label=f"VLAN {cur.get('vlanId')} ({rid(t)})")
        p.summary = f"VLAN {cur.get('vlanId')} moves from port {rid(cur.get('encapsulation'))} to {rid(port)}."
        if mg:
            _mgmt_cut(c, p, [t], rid(port), f"VLAN {cur.get('vlanId')}")


@register
class VlanTrunk(Task):
    id = "vlan-trunk"
    title = "Bridge VLANs between ports (VLAN trunk / daisy-chain)"
    category = "Transport and IP"
    purpose = ("Join two or more ports into one Layer 2 bridge for the tagged VLANs a port already carries, so a "
               "unit daisy-chained on another port shares the trunk the core feeds in.")
    disruption = "service"
    target_label = "Which port carries the trunk from the core?"
    target_help = ("Its tagged VLANs are the ones bridged onward. It is always a member of the bridge. On this node "
                   "that is usually TN_C.")
    keywords = "vlan trunk trunking bridge bvi daisy chain l2 switch transport port uplink downstream member"

    def _tagged_on(self, c: Ctx, eth: str) -> list[str]:
        """Tagged VlanPorts carried on an Ethernet port (the VLANs that can be trunked)."""
        return [v for v in c.of("VlanPort") if c.a(v).get("encapsulation") == eth and c.a(v).get("isTagged")]

    def _ifaces_on(self, c: Ctx, vp: str) -> list[str]:
        """IP interfaces (v4/v6) that terminate on a VlanPort (they must become BVIs if the VlanPort is bridged)."""
        return [u for u in _refs(c.a(vp).get("reservedBy")) if rcls(u) in ("InterfaceIPv4", "InterfaceIPv6")]

    def _iface_ip(self, c: Ctx, u: str) -> str | None:
        kids = c.of("AddressIPv4" if rcls(u) == "InterfaceIPv4" else "AddressIPv6", u)
        for a in kids:
            if c.a(a).get("address"):
                return c.a(a).get("address")
        return None

    def _iface_opts(self, c: Ctx, up: str) -> list[dict]:
        """One option per IP interface that currently terminates on one of the uplink's tagged VLANs."""
        out = []
        for vp in self._tagged_on(c, up):
            vid = c.a(vp).get("vlanId")
            for u in self._ifaces_on(c, vp):
                fam = "IPv4" if rcls(u) == "InterfaceIPv4" else "IPv6"
                ip = self._iface_ip(c, u) or f"{rcls(u)}={rid(u)}"
                out.append(opt(u, f"{ip}  ({fam}, VLAN {vid})",
                               f"Router {rid(parent(u))} · becomes the bridge's BVI",
                               ("management path", "warning") if c.is_mgmt(u) or (c.mgmt().get("chain") or {}).get("iface") == u else None,
                               ["Management"] if c.is_mgmt(u) else None))
        return out

    def applicable(self, c):
        if not c.of("EthernetPort"):
            return "No Ethernet ports on this node."
        if not any(self._tagged_on(c, e) for e in c.of("EthernetPort")):
            return "No tagged VLANs to trunk yet — give the uplink port a VLAN first (Change a VLAN ID / Move an interface)."
        return None

    def targets(self, c):
        out = []
        for e in c.of("EthernetPort"):
            vps = self._tagged_on(c, e)
            if not vps:
                continue
            vids = sorted({c.a(v).get("vlanId") for v in vps}, key=lambda x: (x is None, x))
            out.append(opt(e, f"Port {rid(e)}", f"TN port {rid(c.a(e).get('encapsulation'))} · VLAN {', '.join(str(x) for x in vids)}",
                           c.port_state(e), ["Management"] if c.is_mgmt(e) else None))
        return out

    def concept(self, c, t):
        return [
            "A bridge does Ethernet Layer 2 forwarding (IEEE 802.1Q): it joins two or more ports into one broadcast "
            "domain for a given VLAN, so frames tagged with that VLAN pass straight between the ports. That is how "
            "you daisy-chain another unit off a port the core already feeds — both ports sit on the same bridge.",
            "Each port joins the bridge as its own tagged VlanPort (one per VLAN, per port). The node's model lets a "
            "Bridge reference only VlanPorts, and a VlanPort that belongs to a bridge cannot also hold an IP address — "
            "the two roles are mutually exclusive.",
            "So if the node keeps its own IP on a bridged VLAN, that IP moves onto a Bridged Virtual Interface (BVI): "
            "an IP interface that terminates on the bridge itself instead of on a single port. The address and VLAN are "
            "unchanged — it just rides the bridge now. Below you choose which IP becomes the BVI, or keep the bridge "
            "pure Layer 2 with no node IP on it.",
        ]

    def intro(self, c, t):
        vids = sorted({c.a(v).get("vlanId") for v in self._tagged_on(c, t) if c.a(v).get("vlanId") is not None})
        rows = [{"label": "Uplink (from core)", "value": f"{rid(t)} · VLAN {', '.join(str(x) for x in vids) or '—'}"}]
        for vp in self._tagged_on(c, t):
            for u in self._ifaces_on(c, vp):
                rows.append({"label": "Node IP on VLAN " + str(c.a(vp).get("vlanId")),
                             "value": f"{self._iface_ip(c, u) or rid(u)} (Router {rid(parent(u))})"
                                      + (" · management" if c.is_mgmt(u) else "")})
        bridges = c.of("Bridge")
        rows.append({"label": "Bridges now", "value": ", ".join(rid(b) for b in bridges) if bridges else "none yet"})
        return rows

    def fields(self, c, t):
        vids = sorted({c.a(v).get("vlanId") for v in self._tagged_on(c, t) if c.a(v).get("vlanId") is not None})
        ifopts = self._iface_opts(c, t)
        bvi_opts = list(ifopts) + [opt("l2", "Layer 2 only — the node keeps no IP on this bridge",
                                       "Pure transparent switching. Allowed only when none of the trunked VLANs carries a node IP.")]
        # default BVI: the management interface, else the first IP on the uplink, else pure L2
        default_bvi = next((o["value"] for o in ifopts if "Management" in (o.get("tags") or [])),
                           ifopts[0]["value"] if ifopts else "l2")
        return [
            F("members", "Ports to bridge with the uplink", "multi", [], options=port_choices(c, skip=t),
              help="Every port you pick becomes a tagged member of the bridge for the VLANs below. Pick the unit(s) "
                   "you are daisy-chaining; a spare connector is configured (TnPort + EthernetPort) when chosen."),
            F("vlans", "VLANs to bridge", "list", ", ".join(str(x) for x in vids),
              help="Comma-separated VLAN IDs switched between the ports. Defaults to every tagged VLAN on the uplink. "
                   "Each port gets one tagged VlanPort per VLAN."),
            F("bvi", "Which node IP stays on the bridge (the BVI)?", "choice", default_bvi, options=bvi_opts,
              help="A bridged VLAN's IP must terminate on the bridge as a Bridged Virtual Interface, not on a port. "
                   "A bridge can hold at most one IPv4 and one IPv6 BVI."),
        ]

    def plan(self, c, t, v, p):
        up = t
        if rcls(up) != "EthernetPort" or up not in c.mos:
            p.err("Choose the uplink Ethernet port.")
            return
        opt_values = {o["value"] for o in port_choices(c, skip=up)}
        picks = v.multi("members", allowed=opt_values)
        raw = v.str("vlans", required=False) or ""
        ifopts = self._iface_opts(c, up)
        bvi_opts = {o["value"] for o in ifopts} | {"l2"}
        default_bvi = next((o["value"] for o in ifopts if "Management" in (o.get("tags") or [])),
                           ifopts[0]["value"] if ifopts else "l2")
        bvi_sel = v.choice("bvi", bvi_opts, default=default_bvi)

        want: list[int] = []
        for tok in re.split(r"[,\s]+", raw.strip()):
            if not tok:
                continue
            try:
                n = int(tok)
            except ValueError:
                p.err(f"'{tok}' is not a VLAN ID.", "vlans")
                continue
            if not 1 <= n <= 4094:
                p.err(f"VLAN {n} is out of range (1–4094).", "vlans")
            elif n not in want:
                want.append(n)
        if not want:
            p.err("List at least one VLAN ID to bridge.", "vlans")

        # resolve the member ports (spare connectors get their TnPort + EthernetPort created first)
        downs: list[str] = []
        for pick in picks:
            eth = ensure_port(c, p, pick, phase="prepare", copy_from=up, field="members")
            if not eth:
                continue
            if eth == up:
                p.err("A member port must differ from the uplink.", "members")
                continue
            if eth in downs:
                continue
            if any(rcls(u) in ("InterfaceIPv4", "InterfaceIPv6") for u in _refs(c.a(eth).get("reservedBy"))):
                p.err(f"Port {rid(eth)} carries an untagged IP interface: it cannot also be a bridge member.", "members")
                continue
            downs.append(eth)
        if not downs and not p.errors:
            p.err("Pick at least one port to bridge with the uplink.", "members")
        if p.errors:
            return

        # one Bridge switches the trunk: reuse the only existing one, else create Bridge=<n> under Transport=1
        bridges = c.of("Bridge")
        if len(bridges) == 1:
            bridge, new_bridge = bridges[0], False
            members = list(_refs(c.read(bridge).get("port")))
        else:
            bid = 1
            while f"{TRANSPORT},Bridge={bid}" in c.mos:
                bid += 1
            bridge, new_bridge, members = f"{TRANSPORT},Bridge={bid}", True, []

        # BVIs already terminating on a reused bridge count toward the one-IPv4 + one-IPv6 limit
        bvi_by_fam: dict[str, str] = {} if new_bridge else {rcls(u): u for u in _refs(c.a(bridge).get("reservedBy"))
                                                             if rcls(u) in ("InterfaceIPv4", "InterfaceIPv6")}
        # every IP interface that sits on a trunked VLAN of the uplink must move onto the bridge (it cannot stay
        # on a bridged VlanPort); the BVI choice says the node keeps at least that IP
        must_move: list[str] = []
        for n in want:
            core_vp = next((x for x in self._tagged_on(c, up) if str(c.a(x).get("vlanId")) == str(n)), None)
            if core_vp:
                for u in self._ifaces_on(c, core_vp):
                    if u not in must_move:
                        must_move.append(u)
        if bvi_sel == "l2":
            if must_move:
                ips = ", ".join(self._iface_ip(c, u) or rid(u) for u in must_move)
                p.err(f"These VLANs already carry a node IP ({ips}): choose that IP as the bridge BVI, or it cannot be "
                      "bridged. 'Layer 2 only' is for VLANs with no node IP.", "bvi")
        elif bvi_sel not in must_move:
            p.err("The chosen BVI IP is not on any of the VLANs being bridged — pick an IP that sits on a trunked VLAN, "
                  "or choose Layer 2 only.", "bvi")
        # enforce one IPv4 + one IPv6 across existing + moving BVIs
        iface_moves: list[str] = []
        for u in must_move:
            cl = rcls(u)
            if bvi_by_fam.get(cl) and bvi_by_fam[cl] != u:
                p.err(f"Bridge {rid(bridge)} can terminate only one {'IPv4' if cl == 'InterfaceIPv4' else 'IPv6'} "
                      f"interface, but the trunked VLANs need two ({self._iface_ip(c, bvi_by_fam[cl]) or rid(bvi_by_fam[cl])} "
                      f"and {self._iface_ip(c, u) or rid(u)}). Bridge those VLANs separately.", "vlans")
                continue
            bvi_by_fam[cl] = u
            iface_moves.append(u)
        if p.errors:
            return

        # build the per-port tagged VlanPorts and collect the bridge members
        for n in want:
            core_vp = next((x for x in self._tagged_on(c, up) if str(c.a(x).get("vlanId")) == str(n)), None)
            if core_vp:
                other = [b for b in bridges if b != bridge and core_vp in _refs(c.a(b).get("port"))]
                if other:
                    p.err(f"VLAN {n} on {rid(up)} ({rid(core_vp)}) already belongs to {rid(other[0])}.", "vlans")
                    continue
            else:
                core_vp = f"{TRANSPORT},VlanPort=TRUNK_{rid(up)}_{n}"
                if core_vp in c.mos:
                    p.err(f"VlanPort {rid(core_vp)} already exists.", "vlans")
                    continue
                p.create(core_vp, {"vlanId": n, "encapsulation": up, "isTagged": True},
                         label=f"VLAN {n} on {rid(up)}")
            if core_vp not in members:
                members.append(core_vp)
            for down in downs:
                down_vp = f"{TRANSPORT},VlanPort=TRUNK_{rid(down)}_{n}"
                if down_vp in c.mos or any(c.a(x).get("encapsulation") == down and str(c.a(x).get("vlanId")) == str(n)
                                           for x in c.of("VlanPort")):
                    p.err(f"Port {rid(down)} already carries VLAN {n}.", "members")
                else:
                    p.create(down_vp, {"vlanId": n, "encapsulation": down, "isTagged": True},
                             label=f"VLAN {n} on {rid(down)}")
                    if down_vp not in members:
                        members.append(down_vp)
        if p.errors:
            return

        # members exist by now; add the Bridge referring to them, then move the chosen BVI(s) onto it
        if new_bridge:
            p.create(bridge, {"bridgeId": rid(bridge), "port": members}, label=f"Bridge {rid(bridge)}")
        else:
            p.set(bridge, {"port": members}, c.read(bridge), label=f"Bridge {rid(bridge)} members")
        for u in iface_moves:
            p.set(u, {"encapsulation": bridge}, c.read(u),
                  label=f"{self._iface_ip(c, u) or rid(u)} (Router {rid(parent(u))}) terminates on {rid(bridge)} as its BVI")
        if iface_moves:
            _mgmt_cut(c, p, iface_moves, f"Bridge {rid(bridge)}", "The node's IP moved onto the bridge (BVI)")

        port_names = ", ".join(rid(d) for d in downs)
        p.derive("Bridge", rid(bridge), "the L2 bridge that switches the trunked VLANs between the ports")
        bvi_txt = (f"; {self._iface_ip(c, iface_moves[0]) or rid(iface_moves[0])} becomes its BVI" if iface_moves
                   else "; no node IP (pure Layer 2)")
        p.summary = (f"Bridge VLAN {', '.join(map(str, want))} across {rid(up)} (from the core) and {port_names} "
                     f"through Bridge {rid(bridge)}{bvi_txt}.")
        p.warn(f"Each unit on {port_names} must send these VLANs tagged (802.1Q); a member port carries nothing until "
               "it has a link. The uplink's own traffic is unaffected.")


@register
class BridgeRemove(Task):
    id = "bridge-remove"
    title = "Break a bridge (move the IP back to one port)"
    category = "Transport and IP"
    purpose = ("Undo a VLAN bridge/trunk: return the node's IP from the bridge's BVI to a single port and tear the "
               "bridge down, so the chosen port carries the VLAN on its own again.")
    disruption = "service"
    target_label = "Which bridge do you want to break?"
    target_help = "The Layer 2 bridge to remove. Its member ports stop sharing the VLAN once it is gone."

    def _bvis(self, c: Ctx, bridge: str) -> list[str]:
        return [u for u in _refs(c.a(bridge).get("reservedBy")) if rcls(u) in ("InterfaceIPv4", "InterfaceIPv6")]

    def _vp_label(self, c: Ctx, vp: str) -> str:
        eth = c.a(vp).get("encapsulation")
        return f"{rid(c.a(eth).get('encapsulation') or eth) if eth else '?'} · VLAN {c.a(vp).get('vlanId')}"

    def applicable(self, c):
        if not c.of("Bridge"):
            return "This node has no bridges to break."
        return None

    def targets(self, c):
        out = []
        for b in c.of("Bridge"):
            mem = _refs(c.a(b).get("port"))
            bvis = self._bvis(c, b)
            ports = sorted({rid(c.a(c.a(vp).get("encapsulation")).get("encapsulation") or c.a(vp).get("encapsulation"))
                            for vp in mem if c.a(vp).get("encapsulation")})
            sub = f"{len(mem)} member(s): {', '.join(ports) or '—'}" + (f" · BVI {', '.join(self._iface_ip_short(c, u) for u in bvis)}" if bvis else " · no node IP")
            st = ("carries this manager's IP", "warning") if any(c.is_mgmt(u) for u in bvis) else None
            out.append(opt(b, f"Bridge {rid(b)}", sub, st, ["Management"] if any(c.is_mgmt(u) for u in bvis) else None))
        return out

    def _iface_ip_short(self, c: Ctx, u: str) -> str:
        for a in c.of("AddressIPv4" if rcls(u) == "InterfaceIPv4" else "AddressIPv6", u):
            if c.a(a).get("address"):
                return c.a(a).get("address")
        return rid(u)

    def concept(self, c, t):
        return [
            "Breaking a bridge reverses a VLAN trunk: the bridge that Layer-2-forwards a VLAN between ports is removed, "
            "so its member ports no longer share that VLAN.",
            "If the node keeps an IP on the bridge (a BVI), that IP cannot be left floating — it moves back onto a single "
            "port's VlanPort, the one you choose below. The address and VLAN stay the same; it just terminates on that "
            "port again instead of on the bridge.",
            "The VlanPorts on the other member ports existed only for the trunk, so they are deleted along with the "
            "bridge. The port you keep the IP on, and the uplink toward the core, keep their VlanPort.",
        ]

    def intro(self, c, t):
        if rcls(t) != "Bridge":
            return []
        rows = [{"label": "Members", "value": ", ".join(self._vp_label(c, vp) for vp in _refs(c.a(t).get("port"))) or "—"}]
        for u in self._bvis(c, t):
            rows.append({"label": "Node IP (BVI)", "value": f"{self._iface_ip_short(c, u)} (Router {rid(parent(u))})"
                                                           + (" · management" if c.is_mgmt(u) else "")})
        return rows

    def fields(self, c, t):
        if rcls(t) != "Bridge":
            return []
        bvis = self._bvis(c, t)
        if not bvis:
            return []   # pure L2 bridge: nothing to choose, just confirm the teardown
        mem = _refs(c.a(t).get("port"))
        opts = [opt(vp, self._vp_label(c, vp), "the IP returns to this port, on this VLAN",
                    c.port_state(c.a(vp).get("encapsulation")),
                    ["was the uplink"] if not rid(vp).startswith("TRUNK_") else None) for vp in mem]
        # default: the original (non-TRUNK_) VlanPort if present, else the first member
        default_keep = next((vp for vp in mem if not rid(vp).startswith("TRUNK_")), mem[0] if mem else None)
        return [F("keep", "Which port keeps the node IP?", "choice", default_keep, options=opts,
                  help="The bridge's IP moves back onto this port's VlanPort. The other members' VlanPorts are deleted.")]

    def plan(self, c, t, v, p):
        if rcls(t) != "Bridge" or t not in c.mos:
            p.err("Choose a bridge to break.")
            return
        bridge = t
        mem = _refs(c.read(bridge).get("port"))
        bvis = self._bvis(c, bridge)
        keep = None
        if bvis:
            keep = v.choice("keep", set(mem), default=next((x for x in mem if not rid(x).startswith("TRUNK_")), mem[0] if mem else None))
            if keep is None:
                return
            if keep not in mem:
                p.err("Choose one of the bridge's member ports.", "keep")
                return

        # one atomic change: free the kept VlanPort by deleting the bridge, repoint the BVI(s) onto it, drop the rest
        for u in bvis:
            p.set(u, {"encapsulation": keep}, c.read(u),
                  label=f"{self._iface_ip_short(c, u)} (Router {rid(parent(u))}) terminates on {rid(keep)} again")
        p.delete(bridge, label=f"Bridge {rid(bridge)}")
        dropped = [vp for vp in mem if vp != keep]
        for vp in dropped:
            # only delete a former member that nothing else needs (it was there for the trunk)
            others = [u for u in _refs(c.a(vp).get("reservedBy")) if u != bridge]
            if others:
                p.warn(f"VlanPort {rid(vp)} is still used by {', '.join(rid(o) for o in others)}: it is left in place.", "warn")
                continue
            p.delete(vp, label=f"VlanPort {rid(vp)} on {rid(c.a(vp).get('encapsulation'))}")

        if bvis and any(c.is_mgmt(u) for u in bvis):
            _mgmt_cut(c, p, bvis, f"port {rid(c.a(keep).get('encapsulation'))}", "The node's IP moved off the bridge")
        kept_txt = f", with the IP back on {rid(keep)}" if keep else ""
        p.summary = f"Break Bridge {rid(bridge)}{kept_txt}; delete {len(dropped)} trunk VlanPort(s)."
        if not bvis:
            p.warn("This bridge carries no node IP: breaking it just stops the member ports sharing the VLAN.")


def _mode_name(cli: str) -> str:
    """Node CLI speed ("1G FULL", "100M FULL") to the model's EthPortOperatingMode name ("1G_FULL")."""
    return str(cli).strip().upper().replace(" ", "_")


def _mode_mbps(mode: str) -> int | None:
    m = re.match(r"(\d+)([MG])", mode or "")
    return int(m.group(1)) * (1000 if m.group(2) == "G" else 1) if m else None


def _module_mbps(sfp: dict | None) -> tuple[int | None, str]:
    """Fastest speed of the fitted SFP module and a short name for it, from the node's SFP data."""
    info = (sfp or {}).get("info") or {}
    name = " ".join(x for x in (info.get("vendor"), info.get("pn")) if x) or "the fitted module"
    comp = ", ".join(info.get("compliance") or [])
    if comp:
        name += f" ({comp})"
    best = None
    for c in info.get("compliance") or []:
        m = re.match(r"(\d+)(G)?BASE", str(c).upper())
        if m:
            v = int(m.group(1)) * (1000 if m.group(2) else 1)
            best = max(best or 0, v)
    if best is None:
        m = re.match(r"\s*([\d.]+)\s*([MG])b/s", str(info.get("speed") or ""))
        if m:
            best = int(float(m.group(1)) * (1000 if m.group(2) == "G" else 1))
    return best, name


def _port_hw(c: "Ctx", eth: str) -> dict | None:
    """The hardware-discovery entry of the TN connector behind an EthernetPort, if discovery is available."""
    enc = c.a(eth).get("encapsulation")
    for x in c.hardware() or []:
        if x.get("eth") == eth or (enc and x.get("tn") == enc):
            return x
    return None


def _port_modes(x: dict | None) -> tuple[list[str], list[str]]:
    """(every mode the port supports, the modes it can auto-negotiate), as model enum names."""
    caps = (x or {}).get("caps") or {}
    neg = [_mode_name(m) for m in caps.get("autoneg") or []]
    fixed = [_mode_name(m) for m in caps.get("fixed") or []]
    allm = list(dict.fromkeys(fixed + neg))
    allm.sort(key=lambda m: _mode_mbps(m) or 0)
    return allm, neg


# ----------------------------------------------------------------- synchronization / time sources
_REF_Q = "RsyncRadioEquipmentClock:RadioEquipmentClockReference"
_SYNC_SOURCE = {"GNSS_RECEIVER": "GPS / GNSS", "NTP_FREQUENCY": "NTP (frequency)",
                "SYNCE": "Synchronous Ethernet", "PTP_TIME": "PTP (time)", "PTP_FREQUENCY": "PTP (frequency)",
                "FREQUENCY_SYNC_IO": "External frequency in", "TIME_SYNC_IO": "External time in"}


def _sync_source(a: dict) -> str:
    t = a.get("syncRefType")
    return _SYNC_SOURCE.get(t, (t or "reference").replace("_", " ").title())


@register
class SyncPriority(Task):
    id = "sync-priority"
    title = "Set time-source priority (add GPS/GNSS if missing)"
    category = "Transport and IP"
    purpose = ("Choose which synchronization sources the node locks to and in what order, and provision a "
               "GPS (GNSS) reference when the node does not have one yet.")
    disruption = "service"
    target_label = None
    keywords = "sync synchronization gps gnss ntp ptp synce time source priority reference clock holdover timing"

    def _clock(self, c):
        cs = c.of("RadioEquipmentClock")
        return cs[0] if cs else None

    def _refs(self, c, clock):
        return sorted(c.of("RadioEquipmentClockReference", under=clock),
                      key=lambda r: (c.a(r).get("priority") if c.a(r).get("priority") is not None else 99, rid(r)))

    def _has_gnss(self, c, clock):
        return any(c.a(r).get("syncRefType") == "GNSS_RECEIVER" for r in self._refs(c, clock))

    def applicable(self, c):
        if not self._clock(c):
            return "This node has no radio-equipment clock (no synchronization model)."
        return None

    def live(self, c, t):
        clock = self._clock(c)
        return ([clock] + self._refs(c, clock)) if clock else []

    def concept(self, c, t):
        return [
            "The node keeps one radio-equipment clock locked to a ranked list of time sources (references). Each "
            "reference points at a source — a GPS/GNSS receiver, an NTP server, Synchronous Ethernet, PTP — and the "
            "node locks to the best usable one. A lower priority number is preferred (1 is tried first).",
            "A reference is usable only when it is unlocked, fault-free and delivering quality. GPS/GNSS gives the "
            "highest quality and can time-lock the node; NTP frequency is a weaker fallback. With no usable "
            "reference the clock free-runs in holdover.",
            "You do not pick \"GPS\" directly — a reference's type is read-only and follows what it connects to. To "
            "add GPS this task provisions the small chain a GNSS reference needs (the sync port, a TimeSyncIO and the "
            "reference itself, unlocked), then ranks it where you ask. The unit must have a GPS/sync port for it to "
            "lock.",
        ]

    def intro(self, c, t):
        clock = self._clock(c)
        a = c.a(clock)
        cur = a.get("currentRadioClockReference")
        rows = []
        for r in self._refs(c, clock):
            ra = c.a(r)
            rows.append({"label": f"Priority {ra.get('priority')} — {_sync_source(ra)}",
                         "value": f"{(ra.get('administrativeState') or '').lower()}, "
                                  f"{(ra.get('operationalState') or '').lower()}, "
                                  f"{(ra.get('referenceStatus') or '').lower()}" + (" · in use" if r == cur else "")})
        if not rows:
            rows.append({"label": "References", "value": "none — the clock is free-running"})
        rows.append({"label": "Clock state", "value": (a.get("radioClockState") or "—").replace("_", " ").lower()})
        return rows

    def fields(self, c, t):
        clock = self._clock(c)
        out = []
        for r in self._refs(c, clock):
            ra = c.a(r)
            out.append(AF(c, c.q(r), "priority", f"prio_{rid(r)}",
                          f"Priority — {_sync_source(ra)} (ref {rid(r)})", ra.get("priority"),
                          current=ra.get("priority")))
        if not self._has_gnss(c, clock):
            out.append(F("add_gps", "Add a GPS / GNSS reference", "bool", False,
                         help="Provision the sync port, a TimeSyncIO and a GNSS reference so the node can lock to "
                              "GPS. The unit must have a GPS/sync port."))
            out.append(AF(c, _REF_Q, "priority", "gps_prio", "GPS / GNSS priority", 1,
                          help="Used only when adding GPS. 1 = preferred over the other sources."))
        return out

    def plan(self, c, t, v, p):
        clock = self._clock(c)
        if not clock:
            p.err("No radio-equipment clock on this node.")
            return
        sdn = parent(clock)
        refs = self._refs(c, clock)
        add_gps = (not self._has_gnss(c, clock)) and v.bool("add_gps")

        changed = False
        if add_gps:
            sp = f"{FRU1},SyncPort=SYNC"
            if not c.exists(sp):
                p.create(sp, {}, label="Sync port (SYNC)", phase="prepare")
            tsio = f"{sdn},TimeSyncIO=1"
            if not c.exists(tsio):
                p.create(tsio, {"encapsulation": sp, "adminPortDirection": "INPUT_ONLY"},
                         label="Time sync input", phase="prepare")
            used = {int(rid(r)) for r in refs if rid(r).isdigit()}
            newid = str(next(i for i in range(1, 99) if i not in used))
            gps_prio = v.int("gps_prio", lo=1, hi=16, default=1)
            p.create(f"{clock},RadioEquipmentClockReference={newid}",
                     {"encapsulation": tsio, "priority": gps_prio, "administrativeState": "UNLOCKED"},
                     label=f"GPS / GNSS reference (priority {gps_prio})")
            p.derive("GPS reference", f"reference {newid}, priority {gps_prio}",
                     "created and unlocked; the node locks to it once the receiver has a fix")
            changed = True

        finals = {}
        for r in refs:
            ra = c.read(r)
            nv = v.int(f"prio_{rid(r)}", lo=1, hi=16, default=ra.get("priority"))
            finals[rid(r)] = nv
            if nv is not None and p.set(r, {"priority": nv}, ra, label=f"{_sync_source(ra)} (ref {rid(r)})"):
                changed = True
        if add_gps:
            finals["gps"] = v.int("gps_prio", lo=1, hi=16, default=1)

        if p.errors:
            return
        if not changed:
            p.note("No change: the priorities already match and no GPS reference was added.")
            p.skip_backup = "nothing to change"
            return

        nums = [n for n in finals.values() if n is not None]
        if len(set(nums)) != len(nums):
            p.warn("Two sources share a priority number — the node breaks the tie by quality, then reference id.")
        p.warn("Changing which source the clock locks to can briefly disturb the cell while it re-locks.")
        p.summary = "Provision GPS and set time-source priority." if add_gps else "Set time-source priority."


@register
class EthMode(Task):
    id = "eth-mode"
    title = "Change Ethernet port speed and duplex"
    category = "Transport and IP"
    purpose = "Set an Ethernet port's operating mode and auto-negotiation to match the switch."
    disruption = "service"
    target_label = "Which port?"
    keywords = "speed duplex autoneg operating mode ethernet 1G 10G"

    def applicable(self, c):
        return None if c.of("EthernetPort") else "No Ethernet ports (EthernetPort)."

    def targets(self, c):
        return _eth_opts(c)

    def fields(self, c, t):
        a, q = c.a(t), c.q(t)
        mode = AF(c, q, "admOperatingMode", "mode", "Operating mode", a.get("admOperatingMode"), current=a.get("admOperatingMode"))
        x = _port_hw(c, t)
        allm, neg = _port_modes(x)
        if allm:
            # only the speeds this connector supports (node CLI "show port details"), each saying how it can run
            have = {o["value"]: o for o in mode.get("options") or []}
            mod, mod_name = _module_mbps((x or {}).get("sfp"))
            sfp_in = bool(((x or {}).get("sfp") or {}).get("present"))
            opts = []
            for m in allm:
                o = dict(have.get(m) or {"value": m, "label": m})
                o["sub"] = "auto-negotiation or fixed" if m in neg else "fixed speed only: auto-negotiation is switched off"
                if m not in neg:
                    o["hint"], o["hint_tone"] = (f"{x.get('label') or rid(t)} runs {m} only as a fixed speed: "
                                                 "auto-negotiation is switched off, and the switch port must be set to the same fixed speed."), "warn"
                if (x or {}).get("type") == "SFP" and not sfp_in:
                    o["hint"], o["hint_tone"] = f"No SFP module is fitted in {x.get('label') or rid(t)}: the port stays down until one is.", "danger"
                elif mod and (_mode_mbps(m) or 0) > mod:
                    o["hint"], o["hint_tone"] = (f"The module in {x.get('label') or rid(t)} is {mod_name}, which is "
                                                 f"{mod // 1000 if mod >= 1000 else mod}{'G' if mod >= 1000 else 'M'} only: at {m} the link "
                                                 "stays down until a module for that speed is fitted."), "danger"
                opts.append(o)
            mode["options"] = opts
            mode["help"] = (f"{x.get('label') or rid(t)} supports {', '.join(m.split('_')[0] + ' ' + ' '.join(m.split('_')[1:]).lower() for m in allm)} "
                            f"({x.get('summary') or 'from the node'}).")
        else:
            mode["help"] = "The node's port details are not available right now, so every mode in the model is listed."
        return [mode,
                AF(c, q, "autoNegEnable", "autoneg", "Auto-negotiation", a.get("autoNegEnable"), current=a.get("autoNegEnable"),
                   help="Switched off automatically for speeds the port cannot auto-negotiate.")]

    def plan(self, c, t, v, p):
        mode = v.str("mode")
        if not mode:
            return
        cur = c.read(t)
        x = _port_hw(c, t)
        allm, neg = _port_modes(x)
        label = (x or {}).get("label") or rid(t)
        autoneg = v.bool("autoneg", bool(cur.get("autoNegEnable")))
        if allm:
            if mode not in allm:
                p.err(f"{label} cannot run at {mode}: it supports {', '.join(allm)}.", "mode")
                return
            if autoneg and mode not in neg:
                autoneg = False
                p.derive("Auto-negotiation", "off", f"{label} can only run {mode} as a fixed speed "
                         f"(it auto-negotiates {', '.join(neg) or 'no speed'}), so auto-negotiation is switched off.")
            sfp = (x or {}).get("sfp") or {}
            if (x or {}).get("type") == "SFP" and not sfp.get("present"):
                p.warn(f"No SFP module is fitted in {label}: the port stays down until one for {mode} is fitted.")
            else:
                mod, mod_name = _module_mbps(sfp)
                if mod and (_mode_mbps(mode) or 0) > mod:
                    p.warn(f"The module in {label} is {mod_name}, which is {mod // 1000 if mod >= 1000 else mod}"
                           f"{'G' if mod >= 1000 else 'M'} only: at {mode} the link stays down until a module for that "
                           "speed is fitted and the switch port matches.", level="danger")
        else:
            p.note("The node's port details were not available, so this mode was not checked against the hardware.")
        p.set(t, {"admOperatingMode": mode, "autoNegEnable": autoneg}, cur, label=f"Port {rid(t)}")
        if "MASTER" in mode or "SLAVE" in mode:
            p.warn("MASTER / SLAVE modes are only valid on electrical ports.")
        p.summary = f"Port {rid(t)} runs at {mode}" + (" with auto-negotiation." if autoneg else " without auto-negotiation.")
        p.warn("The port renegotiates: traffic on it stops for a moment. A mode the switch does not support leaves the port down.")
        _mgmt_cut(c, p, [t], rid(t), f"Port {rid(t)}")


@register
class EthAdmin(Task):
    id = "eth-admin"
    title = "Lock or unlock an Ethernet port"
    category = "Transport and IP"
    purpose = "Take a transport port out of service, or bring it back."
    disruption = "service"
    target_label = "Which port?"
    keywords = "ethernet port lock unlock administrative state disable"

    def applicable(self, c):
        return EthMode.applicable(self, c)

    def targets(self, c):
        return _eth_opts(c)

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "administrativeState", "state", "Administrative state", a.get("administrativeState"),
                   current=a.get("administrativeState"))]

    def plan(self, c, t, v, p):
        st = v.choice("state", {"LOCKED", "UNLOCKED", "SHUTTINGDOWN"})
        if not st:
            return
        if st != "UNLOCKED" and c.is_mgmt(t):
            p.err(f"Port {rid(t)} carries the management traffic: locking it cuts this manager off with no way back "
                  "except on site. Move management to another port first.", "state")
            return
        p.set(t, {"administrativeState": st}, c.read(t), label=f"Port {rid(t)}")
        p.summary = f"Port {rid(t)} becomes {st.lower()}."
        if st != "UNLOCKED":
            used = _refs(c.a(t).get("reservedBy"))
            p.warn("Everything on this port stops: " + (", ".join(short(u) for u in used) or "nothing uses it now") + ".")


@register
class Mtu(Task):
    id = "mtu"
    title = "Change an interface MTU"
    category = "Transport and IP"
    purpose = "Set the largest IP packet an interface sends without fragmenting it."
    disruption = "service"
    target_label = "Which interface?"
    keywords = "mtu packet size jumbo fragmentation"

    def applicable(self, c):
        return InterfaceMove.applicable(self, c)

    def targets(self, c):
        out = InterfaceMove.targets(self, c)
        for o in out:
            o.pop("disabled", None)
            o.pop("why", None)
            o["sub"] = f"MTU {c.a(o['value']).get('mtu')} · " + o.get("sub", "")
        return out

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "mtu", "mtu", "MTU", a.get("mtu"), current=a.get("mtu"))]

    def plan(self, c, t, v, p):
        n = v.int("mtu", 576, 9000)
        if n is None:
            return
        enc = c.a(t).get("encapsulation")
        eth = c.a(enc).get("encapsulation") if enc and rcls(enc) == "VlanPort" else enc
        emtu = c.a(eth).get("mtu") if eth else None
        if emtu and n > int(emtu):
            p.err(f"Port {rid(eth)} carries at most {emtu} bytes (its MTU is read-only in this model).", "mtu")
        p.set(t, {"mtu": n}, c.read(t), label=f"Interface {rid(t)} of Router {rid(parent(t))}")
        p.summary = f"Interface {rid(t)} of Router {rid(parent(t))} uses MTU {n}."
        p.note("Every hop on the path (switch, router, core) must accept packets of this size, or large packets are lost.")
        if c.is_mgmt(t):
            p.warn("Management traffic uses this interface: a too large MTU can stall NETCONF / SFTP transfers.")


@register
class Dns(Task):
    id = "dns"
    title = "Set the DNS servers"
    category = "Transport and IP"
    purpose = "Tell the node which name servers to use in a router."
    target_label = "In which router?"
    keywords = "dns name server resolver dnsclient"

    def applicable(self, c):
        return RouteAdd.applicable(self, c)

    def targets(self, c):
        return RouteAdd.targets(self, c)

    def live(self, c, t):
        return [f"{t},DnsClient=1"] if t else []

    def fields(self, c, t):
        cur = c.a(f"{t},DnsClient=1").get("serverAddress") or []
        return [AF(c, "RtnDnsClient:DnsClient", "serverAddress", "servers", "DNS servers", ", ".join(cur), kind="list",
                   placeholder="10.0.51.53, 1.1.1.1", current=", ".join(cur) or None, required=False,
                   help="Up to three IPv4 addresses, separated by commas. Leave empty to remove them.")]

    def plan(self, c, t, v, p):
        raw = v.str("servers", required=False) or ""
        lst = [s.strip() for s in re.split(r"[,\s]+", raw) if s.strip()]
        if len(lst) > 3:
            p.err("At most three servers.", "servers")
        for s in lst:
            if not _ip(s):
                p.err(f"{s} is not an IPv4 address.", "servers")
        if p.errors:
            return
        dc = f"{t},DnsClient=1"
        if c.exists(dc):
            p.set(dc, {"serverAddress": lst}, c.read(dc), label=f"DNS client of Router {rid(t)}")
        elif lst:
            p.create(dc, {"configurationMode": "MANUAL", "serverAddress": lst}, label=f"DNS client of Router {rid(t)}")
        else:
            p.err("There is nothing to remove.", "servers")
        p.summary = f"Router {rid(t)} resolves names with {', '.join(lst) or 'no server'}."
        if c.a(ENB).get("dnsLookupOnTai") == "ON":
            p.warn("ENodeBFunction dnsLookupOnTai is ON: with a DNS server the eNodeB also looks up MME addresses by "
                   "tracking area, in addition to the configured MMEs.")


@register
class EthMtuNotAllowed(NotInModel):
    id = "eth-mtu"
    title = "Change an Ethernet port MTU"
    category = "Transport and IP"
    purpose = "The frame size of a physical port."
    keywords = "ethernet mtu jumbo"
    why = "Not possible on this model: EthernetPort.mtu is read-only (RtnL2EthernetPort). Use 'Change an interface MTU'."


# ======================================================================= Network moves (headline)
def _ref_label(c: Ctx, dn: str) -> str:
    k = rcls(dn)
    a = c.a(dn)
    if k == "VlanPort":
        return f"VLAN {a.get('vlanId')} ({rid(dn)})"
    if k == "InterfaceIPv4":
        addrs = [c.a(x).get("address") for x in c.of("AddressIPv4", dn) if c.a(x).get("address")]
        return f"interface {rid(parent(dn))}/{rid(dn)}" + (f" {addrs[0]}" if addrs else "")
    return short(dn)


@register
class MoveAllTn(Task):
    id = "move-all-tn"
    title = "Move all networking to another TN port"
    category = "Network moves"
    purpose = "Move every VLAN and interface from one transport port to another connector in one guided change."
    disruption = "connection"
    keywords = "tn port move transport connector all networking cable sfp"
    headline = True

    def applicable(self, c):
        return None if c.of("EthernetPort") else "No Ethernet ports (EthernetPort) are configured."

    def intro(self, c, t):
        mg = c.mgmt()
        rows = []
        for e in c.of("EthernetPort"):
            refs = c.refs_to(e)
            rows.append({"label": f"Port {rid(e)}", "value": f"{c.port_state(e)[0]} · " + (", ".join(_ref_label(c, d) for d, _, _ in refs) or "unused")})
        rows.append({"label": "Management", "value": f"{mg['host']} on {c.chain_label(mg['chain'])}"})
        return rows

    def fields(self, c, t):
        mg = c.mgmt()
        src_default = mg["chain"].get("eth") or (c.of("EthernetPort") or [None])[0]
        srcs = []
        for e in c.of("EthernetPort"):
            refs = c.refs_to(e)
            srcs.append(opt(e, rid(e), f"TN port {rid(c.a(e).get('encapsulation'))} · "
                            + (", ".join(_ref_label(c, d) for d, _, _ in refs) or "nothing uses it"),
                            c.port_state(e), ["Management"] if c.is_mgmt(e) else None,
                            disabled=None if refs else "Nothing uses this port"))
        dests = []
        for e in c.of("EthernetPort"):
            tn = c.a(e).get("encapsulation")
            dests.append(opt(f"eth:{e}", rid(tn) or rid(e), f"Ethernet port {rid(e)} exists · "
                             + (", ".join(_ref_label(c, d) for d, _, _ in c.refs_to(e)) or "unused"), c.port_state(e),
                             hide_if={"key": "source", "eq": e}))
        for x in free_connectors(c):
            dests.append(opt(f"new:{x['id']}", x["id"].replace("_", " "), x["sub"], x["state"]))
        dests.append(opt("custom", "Another connector label", "For a connector not listed, e.g. TN_IDL_B"))
        return [
            F("source", "Move everything from", "choice", src_default, options=srcs),
            F("dest", "To the connector", "choice", None, options=dests,
              help="TN ports are named after the label on the unit: TN A is TN_A, TN B is TN_B. Ports with several "
                   "channels get _1, _2 (TnPort.tnPortId in the model)."),
            AF(c, "ReqTnPort:TnPort", "tnPortId", "label", "Connector label", "", show_if={"key": "dest", "eq": "custom"},
               placeholder="TN_B", pattern=r"^[A-Z][A-Z0-9_]{1,30}$"),
            F("copy", "Copy the source port's settings (speed, auto-negotiation, label) to a new port", "bool", True),
            F("linkcheck", "Check the new port has a link before moving anything (recommended)", "bool", True,
              help="Creates the new port first, waits up to 30 s for its link, and only then moves the traffic. "
                   "Untick to create and move everything in one transaction."),
            F("old", "Afterwards, the old port", "choice", "keep", options=[
                opt("keep", "Keep it as it is", "Recommended: lets you move back quickly"),
                opt("lock", "Lock it", "Takes the old port out of service"),
                opt("delete", "Delete its Ethernet port", "The TnPort stays")]),
        ]

    def plan(self, c, t, v, p):
        src = v.choice("source", set(c.of("EthernetPort")))
        dest = v.choice("dest", None)
        if not src or not dest:
            return
        if dest == "custom":
            lb = v.str("label")
            if not lb:
                return
            if not re.fullmatch(r"[A-Z][A-Z0-9_]{1,30}", lb):
                p.err("Use the connector label with underscores, e.g. TN_B or TN_IDL_A_1.", "label")
                return
            dest = f"new:{lb}"
        linkcheck = v.bool("linkcheck", True)
        refs = c.refs_to(src)
        if not refs:
            p.err(f"Nothing uses port {rid(src)}.", "source")
            return
        if dest.startswith("eth:"):
            eth = dest[4:]
            if eth not in c.mos:
                p.err("Not one of the choices.", "dest")
                return
            if eth == src:
                p.err("That is the port everything already uses.", "dest")
                return
            label = rid(c.a(eth).get("encapsulation")) or rid(eth)
            ea = c.read(eth)
            st = c.port_state(eth)
            if st[1] != "good":
                if linkcheck:
                    p.err(f"{label} has no link right now ({st[0]}): connect the cable / SFP first, or untick the link check.", "dest")
                else:
                    p.warn(f"{label} has no link right now ({st[0]}): everything moved there stops until it has one.", "danger")
            if ea.get("administrativeState") != "UNLOCKED":
                p.set(eth, {"administrativeState": "UNLOCKED"}, ea, label=f"Ethernet port {rid(eth)}", phase="prepare")
            eth_new = tn_new = False
        else:
            label = dest[4:]
            eth = ensure_port(c, p, dest, phase="prepare" if linkcheck else "main", copy_from=src if v.bool("copy", True) else None,
                              field="dest")
            if not eth:
                return
            eth_new = True
            tn_new = any(d["op"] == "create" and rcls(d["dn"]) == "TnPort" for d in p.diff)
            if not linkcheck:
                p.phases[-1]["title"] = f"Create {label} and move everything to it (one transaction)"
        if linkcheck:
            p.phase("check", f"Wait for a link on {label} (up to 30 s)", kind="check", role="check", check="link", dn=eth,
                    wait=30 if eth_new else 10)
        p.phase("main", f"Move everything to {label}" if linkcheck or not eth_new else p._ph("main")["title"])
        moved = []
        for dn, attr, val in refs:
            if c.attr_def(c.q(dn), attr).get("restricted"):
                p.err(f"{short(dn)}.{attr} can only be set when the MO is created: move it by hand.")
                continue
            new = [eth if x == src else x for x in val] if isinstance(val, list) else eth
            if rcls(dn) == "VlanPort":
                for o in c.of("VlanPort"):
                    if c.a(o).get("encapsulation") == eth and str(c.a(o).get("vlanId")) == str(c.a(dn).get("vlanId")):
                        p.err(f"{label} already has VLAN {c.a(dn).get('vlanId')} ({rid(o)}).", "dest")
            p.set(dn, {attr: new}, c.read(dn), label=_ref_label(c, dn), phase="main")
            moved.append(_ref_label(c, dn))
        old = v.choice("old", {"keep", "lock", "delete"}, default="keep")
        sa = c.read(src)
        if old == "lock":
            p.phase("cleanup", f"Lock the old port {rid(src)}", role="cleanup")
            p.set(src, {"administrativeState": "LOCKED"}, sa, label=f"Old port {rid(src)}", phase="cleanup")
        elif old == "delete":
            p.phase("cleanup", f"Delete the old Ethernet port {rid(src)}", role="cleanup")
            p.delete(src, label=f"Old Ethernet port {rid(src)}", phase="cleanup")
        p.summary = f"Move {', '.join(moved)} from {rid(src)} to {label}."
        vl = [str(c.a(d).get("vlanId")) for d, _, _ in refs if rcls(d) == "VlanPort"]
        p.layout = {"kind": "move", "from": rid(src), "to": label, "moved": moved, "tn_new": tn_new, "eth_new": eth_new,
                    "vlans": vl}
        p.warn(f"Connect {label.replace('_', ' ')} to a switch port configured like the one on {rid(src)} "
               f"({'VLANs ' + ', '.join(vl) + ' tagged' if vl else 'untagged'}).")
        if any(c.is_mgmt(d) for d, _, _ in refs) or c.is_mgmt(src):
            _mgmt_cut(c, p, [src], label, f"Port {rid(src)}")
            if not linkcheck:
                p.warn("Without the link check, a missing cable or a wrong switch port cuts this manager off at once.", "danger")
        else:
            p.raise_to("service")
            p.disruption = "service"


PLANES = [("mgmt", "Management (OAM)", "OAM"), ("up", "User plane (S1-U / X2-U)", "LTEUP"),
          ("cp", "Control plane (S1-AP / X2-AP over SCTP)", "LTECP")]


@register
class TrafficSeparation(Task):
    id = "traffic-separation"
    title = "Separate management, user plane and control plane"
    category = "Network moves"
    purpose = "Give OAM, the U-plane and the C-plane their own IP, VLAN and gateway, or let them share, in one guided change."
    disruption = "service"
    keywords = "traffic separation u-plane c-plane oam mgmt vlan router user plane control plane"
    headline = True

    def applicable(self, c):
        if not c.exists(ENB):
            return "This node has no ENodeBFunction (no LTE)."
        return None if c.of("AddressIPv4") else "No IPv4 addresses are configured."

    def current(self, c: Ctx) -> dict[str, str | None]:
        sctp = c.a(ENB).get("sctpRef")
        cp = (_refs(c.a(sctp).get("localIpAddress")) or [None])[0] if sctp else None
        return {"mgmt": c.mgmt()["addr"], "up": c.a(ENB).get("upIpAddressRef"), "cp": cp}

    def live(self, c, t):
        return [OAM_AP, ENB] + ([c.a(ENB).get("sctpRef")] if c.a(ENB).get("sctpRef") else [])

    def groups(self, c, t):
        cur = self.current(c)
        out = []
        for k, title, _ in PLANES:
            ch = c.chain(cur.get(k)) if cur.get(k) in c.mos else {}
            out.append({"key": k, "title": title, "sub": f"Now: {ch['address']} · {c.chain_label(ch)}" if ch else "Now: not configured"})
        return out

    def intro(self, c, t):
        cur = self.current(c)
        rows = []
        for k, title, _ in PLANES:
            ch = c.chain(cur.get(k)) if cur.get(k) in c.mos else {}
            gw = _gateway_of(c, ch.get("router"))[1] if ch else None
            rows.append({"label": title, "value": f"{ch['address']} · {c.chain_label(ch)}" + (f" · gateway {gw}" if gw else "") if ch else "not configured"})
        nr = [x for x in ("GNBDUFunction", "GNBCUCPFunction", "GNBCUUPFunction") if c.of(x)]
        rows.append({"label": "NR", "value": "configured: its endpoints are not changed by this task" if nr else "no gNodeB functions on this node"})
        return rows

    def fields(self, c, t):
        cur = self.current(c)
        ports = port_choices(c)
        addr_opts = _addr_opts(c)
        out = []
        for k, title, rname in PLANES:
            ch = c.chain(cur.get(k)) if cur.get(k) in c.mos else {}
            modes = [opt("keep", "Keep as it is", f"{ch.get('address')} · {c.chain_label(ch)}" if ch else "not configured")]
            for k2, t2, _ in PLANES:
                if k2 != k:
                    modes.append(opt(f"same:{k2}", f"Same as {t2.split(' (')[0].lower()}", "Shares that plane's address"))
            modes.append(opt("existing", "Another existing address", "Pick an address that is already configured"))
            modes.append(opt("new", "A new IP on its own VLAN", "Creates a router, VLAN, interface, address and default route"))
            sh = {"key": f"{k}.mode", "eq": "new"}
            out += [
                F(f"{k}.mode", "Use", "choice", "keep", options=modes, group=k),
                F(f"{k}.existing", "Address", "choice", cur.get(k), options=addr_opts, group=k, show_if={"key": f"{k}.mode", "eq": "existing"}),
                AF(c, "RtnL3Router:Router", "routerId", f"{k}.router", "Router name", rname, group=k, show_if=sh,
                   help="A router (routing domain) of its own keeps this plane's routes separate."),
                AF(c, "RtnL2VlanPort:VlanPort", "vlanId", f"{k}.vlan", "VLAN ID", None, group=k, show_if=sh),
                F(f"{k}.port", "On port", "choice", ch.get("eth") or (c.of("EthernetPort") or [None])[0], options=ports, group=k, show_if=sh),
                F(f"{k}.ip", "IP address", "ip", None, group=k, show_if=sh, doc={"q": "RtnL3InterfaceIPv4:AddressIPv4", "attr": "address"}),
                F(f"{k}.prefix", "Prefix length", "int", 24, min=1, max=31, group=k, show_if=sh),
                F(f"{k}.gateway", "Default gateway", "ip", None, group=k, show_if=sh, doc={"q": "RtnRoutesStaticRouteIPv4:NextHop", "attr": "address"}),
            ]
        out.append(F("update_device", "Update this device's address in EasyElementManager when management moves", "bool", True,
                     role="option", help=f"The manager reaches the node at {c.mgmt()['host']} today."))
        return out

    def plan(self, c, t, v, p):
        cur = self.current(c)
        res: dict[str, dict] = {}
        planned_new: dict[str, dict] = {}
        used_ips: dict[str, str] = {}
        # 1) every plane on its own
        for k, title, _ in PLANES:
            mode = v.choice(f"{k}.mode", None, default="keep")
            if mode == "keep":
                if not cur.get(k):
                    p.err(f"{title} is not configured today: choose an address for it.", f"{k}.mode")
                res[k] = {"mode": "keep", "dn": cur.get(k)}
            elif mode == "existing":
                res[k] = {"mode": "existing", "dn": v.choice(f"{k}.existing", set(c.of("AddressIPv4")))}
            elif mode == "new":
                rname = v.str(f"{k}.router", maxlen=60)
                vlan = v.int(f"{k}.vlan", 1, 4094)
                pv = v.choice(f"{k}.port", None)
                ip = v.ip(f"{k}.ip")
                pre = v.int(f"{k}.prefix", 1, 31, default=24)
                gw = v.ip(f"{k}.gateway")
                if None in (rname, vlan, pv, ip, pre, gw):
                    res[k] = {"mode": "new", "bad": True}
                    continue
                if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,59}", rname):
                    p.err("Letters, digits, '_', '.', '-'.", f"{k}.router")
                router = f"{TRANSPORT},Router={rname}"
                if router in c.mos:
                    p.err(f"Router {rname} already exists: choose another name, or use its address with 'Another existing address'.", f"{k}.router")
                if any(x["router"] == router for x in planned_new.values()):
                    p.err(f"Two planes cannot both create Router {rname}: use 'Same as …' to share it.", f"{k}.router")
                port = ensure_port(c, p, pv, phase="prepare", field=f"{k}.port")
                if not port:
                    res[k] = {"mode": "new", "bad": True}
                    continue
                net = ipaddress.IPv4Interface(f"{ip}/{pre}")
                if _ip(gw) not in net.network:
                    p.err(f"{gw} is not in {net.network}.", f"{k}.gateway")
                if gw == ip:
                    p.err("The gateway cannot be the node's own address.", f"{k}.gateway")
                if pre <= 30 and net.ip in (net.network.network_address, net.network.broadcast_address):
                    p.err(f"{ip} is the network or broadcast address of {net.network}.", f"{k}.ip")
                clash = _addr_in_use(c, ip)
                if clash:
                    p.err(f"{ip} is already configured ({short(clash)}): use 'Another existing address' for it.", f"{k}.ip")
                if ip in used_ips:
                    p.err(f"{ip} is also given for {used_ips[ip]}: use 'Same as …' to share an address.", f"{k}.ip")
                used_ips[ip] = title
                for o in c.of("VlanPort"):
                    if c.a(o).get("encapsulation") == port and str(c.a(o).get("vlanId")) == str(vlan):
                        p.err(f"VLAN {vlan} on {rid(port)} is already used ({rid(o)}): share that address with 'Same as …' "
                              "or 'Another existing address', or pick another VLAN.", f"{k}.vlan")
                for x in planned_new.values():
                    if x["port"] == port and x["vlan"] == vlan:
                        p.err(f"VLAN {vlan} on {rid(port)} is also given for another plane: use 'Same as …'.", f"{k}.vlan")
                if any(rcls(u) in ("InterfaceIPv4", "InterfaceIPv6") for u in _refs(c.a(port).get("reservedBy"))):
                    p.err(f"Port {rid(port)} carries an untagged interface: it cannot carry VLANs too.", f"{k}.port")
                x = {"mode": "new", "router": router, "rname": rname, "vlan": vlan, "port": port, "net": str(net), "ip": ip,
                     "gw": gw, "dn": f"{router},InterfaceIPv4=1,AddressIPv4=1", "vlan_dn": f"{TRANSPORT},VlanPort={rname}.{vlan}"}
                res[k] = x
                planned_new[k] = x
            elif mode and str(mode).startswith("same:") and mode[5:] in {x[0] for x in PLANES} and mode[5:] != k:
                res[k] = {"mode": "same", "of": mode[5:]}
            else:
                p.err("Choose one.", f"{k}.mode")
        if p.errors or any(x.get("bad") for x in res.values()):
            return
        # 2) follow "same as" (no cycles)
        final: dict[str, dict] = {}
        for k in res:
            seen = {k}
            x = res[k]
            via = None
            while x.get("mode") == "same":
                o = x["of"]
                via = via or o
                if o in seen:
                    p.err("These 'Same as' choices point at each other: give one plane its own address.", f"{k}.mode")
                    return
                seen.add(o)
                x = res[o]
            final[k] = {**x, "via": via}
        res = final
        # 3) the creates: one non-disruptive transaction; new interfaces keep the QoS marking of the one the plane uses today
        if planned_new:
            p.phase("prepare", "", role="prepare")["title"] = (
                ("Create the new ports, " if p.memo else "Create the new ") + "routers, VLANs, interfaces, addresses and default routes")
        for k, x in planned_new.items():
            old_if = parent(cur[k]) if cur.get(k) else None
            qos = c.a(old_if).get("egressQosMarking") if old_if else None
            p.create(x["router"], {}, label=f"Router {x['rname']}", phase="prepare")
            p.create(x["vlan_dn"], {"vlanId": x["vlan"], "encapsulation": x["port"], "isTagged": True},
                     label=f"VLAN {x['vlan']} on {rid(x['port'])}", phase="prepare")
            p.create(f"{x['router']},InterfaceIPv4=1", {"encapsulation": x["vlan_dn"], "mtu": 1500, "egressQosMarking": qos},
                     label=f"Interface of Router {x['rname']}", phase="prepare")
            p.create(x["dn"], {"address": x["net"], "configurationMode": "MANUAL"}, label=f"Address {x['net']}", phase="prepare")
            p.create(f"{x['router']},RouteTableIPv4Static=1", {}, label=f"Route table of Router {x['rname']}", phase="prepare")
            p.create(f"{x['router']},RouteTableIPv4Static=1,Dst=default", {"dst": "0.0.0.0/0"}, label="Default route", phase="prepare")
            p.create(f"{x['router']},RouteTableIPv4Static=1,Dst=default,NextHop=1", {"address": x["gw"]},
                     label=f"Default gateway {x['gw']}", phase="prepare")
        # 4) point the services at their addresses: control plane + user plane, then management last
        target = {k: res[k].get("dn") for k in res}
        changes = []
        sctp = c.a(ENB).get("sctpRef")
        title_sv = "Point the S1/X2 control plane and the user plane at their addresses"
        if target.get("cp") and sctp and target["cp"] != cur.get("cp"):
            p.phase("services", title_sv, role="services")
            p.set(sctp, {"localIpAddress": [target["cp"]]}, c.read(sctp), label=f"SCTP endpoint {rid(sctp)} (S1/X2 control plane)",
                  phase="services")
            changes.append("cp")
            p.warn("S1 to the MME is re-established from the new control-plane address: cells lose service for a few seconds. "
                   "The MME must be reachable from that address (through its router's default route).")
        if target.get("up") and target["up"] != cur.get("up"):
            p.phase("services", title_sv, role="services")
            p.set(ENB, {"upIpAddressRef": target["up"]}, c.read(ENB), label="ENodeBFunction user-plane address", phase="services")
            changes.append("up")
            p.warn("The user-plane address (ENodeBFunction.upIpAddressRef) takes effect at the next node restart: until then "
                   "user data keeps the old address. This task does not restart the node.", "danger")
        new_ip = None
        if target.get("mgmt") and target["mgmt"] != cur.get("mgmt"):
            ap = c.read(OAM_AP)
            nm = res["mgmt"]
            if nm.get("ip"):
                new_ip = nm["ip"]
            elif target["mgmt"] in c.mos:
                i = _iface(c.a(target["mgmt"]).get("address"))
                new_ip = str(i.ip) if i else None
            p.phase("check", f"Check this manager reaches the new management address {new_ip}", kind="check", role="check",
                    check="reach", ip=new_ip, wait=45)
            p.phase("mgmt", "Move management (OAM) to its new address", role="mgmt", cut=True)
            attrs = {"accessPoint": target["mgmt"]}
            if ap.get("ipv4address"):
                attrs["ipv4address"] = target["mgmt"]
            p.set(OAM_AP, attrs, ap, label="OAM access point (NETCONF, SSH, SFTP, HTTPS)", phase="mgmt")
            changes.append("mgmt")
            p.cut(new_ip or "MOVE", "Management moves: this manager's session drops and it reconnects at the new address. "
                                    "If the new path does not work, the node can only be reached on site.")
            cc = confirmed_commit(c)
            if not cc["supported"]:
                p.note("No automatic fallback: " + cc["text"] + " So this task works make-before-break: it creates the new "
                       "management path, checks that this manager reaches the new address, and only then moves OAM. "
                       "If that check fails, management stays where it is.")
            if new_ip:
                p.post["verify_host"] = new_ip
                if v.bool("update_device", True):
                    p.post["device_host"] = new_ip
        if not changes and not planned_new:
            p.err("Every plane stays as it is: nothing to change.")
            return
        if planned_new and not changes:
            p.note("Only new objects are created: no service is pointed at them yet.")

        # 5) before / after
        def view(dn, x=None):
            if x and x.get("mode") == "new":
                return {"address": x["net"], "router": x["rname"], "vlan": x["vlan"], "port": rid(x["port"]), "gateway": x["gw"], "new": True}
            if not dn or dn not in c.mos:
                return None
            ch = c.chain(dn)
            return {"address": ch["address"], "router": ch["routerId"], "vlan": ch["vlanId"], "port": rid(ch["eth"]),
                    "gateway": _gateway_of(c, ch["router"])[1]}
        p.layout = {"kind": "planes", "planes": [
            {"key": k, "title": title, "before": view(cur.get(k)), "after": view(res[k].get("dn"), res[k]),
             "shared_with": res[k].get("via"), "changed": res[k].get("dn") != cur.get(k)} for k, title, _ in PLANES]}
        old_routers = {c.chain(cur[k])["router"] for k in cur if cur.get(k) and cur[k] in c.mos}
        for r in old_routers:
            if not any(res[k].get("dn") and res[k]["dn"].startswith(r + ",") for k in res):
                p.note(f"Router {rid(r)} is no longer used by these services afterwards. It stays configured "
                       "(remove it later from Configuration when you no longer need it).")

        def describe(k):
            x = res[k]
            if x.get("mode") == "new" and not x.get("via"):
                return f"{x['net']} on VLAN {x['vlan']} ({rid(x['port'])})"
            if x.get("via"):
                return f"same as {dict((a, b) for a, b, _ in PLANES)[x['via']].split(' (')[0].lower()}"
            return c.a(x["dn"]).get("address") if x.get("dn") else "—"
        p.summary = "; ".join(f"{title.split(' (')[0]}: {describe(k)}" for k, title, _ in PLANES) + "."
        if "mgmt" not in changes:
            p.raise_to("service")


# ======================================================================= Core network (S1)
@register
class Plmn(Task):
    id = "plmn"
    title = "Change the PLMN"
    category = "Core network (S1)"
    purpose = "Set the eNodeB's MCC and MNC: the PLMN its cells broadcast and it registers with at the MME."
    disruption = "service"
    keywords = "plmn mcc mnc network code country enodeb"

    def applicable(self, c):
        return None if c.exists(ENB) else "This node has no ENodeBFunction."

    def live(self, c, t):
        return [ENB]

    def intro(self, c, t):
        rows = [{"label": "Now", "value": _plmn(c.a(ENB).get("eNodeBPlmnId"))}]
        for m in c.of("TermPointToMme"):
            rows.append({"label": f"MME {rid(m)} serves",
                         "value": ", ".join(_plmn(x) for x in c.a(m).get("servedPlmnListLTERelated") or []) or "—"})
        return rows

    def fields(self, c, t):
        cur = c.a(ENB).get("eNodeBPlmnId") or {}
        doc = {"q": "Lrat:ENodeBFunction", "attr": "eNodeBPlmnId"}
        return [F("mcc", "Mobile country code (MCC)", "int", cur.get("mcc"), min=0, max=999, current=cur.get("mcc"), doc=doc,
                  help="Three digits, e.g. 310 for the USA.", notes=["Takes effect: At node restart"]),
                F("mnc", "Mobile network code (MNC)", "int", cur.get("mnc"), min=0, max=999, current=cur.get("mnc"), doc=doc),
                F("mncLength", "MNC digits", "enum", cur.get("mncLength") or 2, current=cur.get("mncLength"), doc=doc,
                  options=[opt(2, "2 digits (e.g. 01)"), opt(3, "3 digits (e.g. 010)")])]

    def plan(self, c, t, v, p):
        mcc, mnc, ln = v.int("mcc", 0, 999), v.int("mnc", 0, 999), v.int("mncLength", 2, 3)
        if None in (mcc, mnc, ln):
            return
        if ln == 2 and mnc > 99:
            p.err("A 2-digit MNC is at most 99.", "mnc")
        if (mcc, mnc) == (1, 1):
            p.warn("001-01 is the model's 'not initiated' value: it is not a valid PLMN identity.", "danger")
        new = {"mcc": mcc, "mnc": mnc, "mncLength": ln}
        cur = c.read(ENB)
        p.set(ENB, {"eNodeBPlmnId": new}, cur, label="ENodeBFunction")
        p.summary = f"PLMN {_plmn(cur.get('eNodeBPlmnId'))} becomes {_plmn(new)}."
        p.warn("Takes effect at the next node restart (model: 'At node restart'). This task does not restart the node: "
               "restart it when you are ready.", "danger")
        served = [x for m in c.of("TermPointToMme") for x in (c.a(m).get("servedPlmnListLTERelated") or [])]
        if served and not any(_same(x, new) for x in served):
            p.warn(f"No MME serves {_plmn(new)} today (served: {', '.join(sorted({_plmn(x) for x in served}))}): add the PLMN "
                   "to the core (MME / HSS, the SIMs) or UEs cannot attach.", "danger")
        p.note("The cells' tracking area codes and any additional PLMNs per cell (additionalPlmnList) are not changed.")


@register
class EnbId(Task):
    id = "enb-id"
    title = "Change the eNodeB ID"
    category = "Core network (S1)"
    purpose = "Set the eNodeB identity used in the cell global identity and on S1/X2."
    disruption = "service"
    keywords = "enodeb id enbid global id ecgi"

    def applicable(self, c):
        return Plmn.applicable(self, c)

    def live(self, c, t):
        return [ENB]

    def fields(self, c, t):
        cur = c.a(ENB).get("eNBId")
        return [AF(c, "Lrat:ENodeBFunction", "eNBId", "eNBId", "eNodeB ID", cur, current=cur, min=0)]

    def plan(self, c, t, v, p):
        n = v.int("eNBId", 0, 1048575)
        if n is None:
            return
        cur = c.read(ENB)
        p.set(ENB, {"eNBId": n}, cur, label="ENodeBFunction")
        p.summary = f"eNodeB ID {cur.get('eNBId')} becomes {n}."
        p.warn("Takes effect at the next node restart. This task does not restart the node.", "danger")
        p.note("Neighbouring eNodeBs know this node by its eNodeB ID (X2, external cell definitions): update them too.")


def _mme_opts(c: Ctx) -> list[dict]:
    out = []
    for m in c.of("TermPointToMme"):
        a = c.a(m)
        ip2 = a.get("ipAddress2") if a.get("ipAddress2") not in (None, "0.0.0.0") else None
        out.append(opt(m, f"MME {rid(m)}" + (f" ({a.get('mmeName')})" if a.get("mmeName") else ""),
                       f"{a.get('ipAddress1')}" + (f", {ip2}" if ip2 else ""),
                       (f"{(a.get('administrativeState') or '').lower()}, {(a.get('operationalState') or '').lower()}",
                        "good" if a.get("operationalState") == "ENABLED" else "warning")))
    return out


@register
class MmeAddress(Task):
    id = "mme-address"
    title = "Change the MME address"
    category = "Core network (S1)"
    purpose = "Point an S1 connection at a different MME IP address."
    disruption = "service"
    target_label = "Which MME?"
    keywords = "mme s1 core address termpointtomme"

    def applicable(self, c):
        return None if c.of("TermPointToMme") else "No MMEs (TermPointToMme) are configured."

    def targets(self, c):
        return _mme_opts(c)

    def fields(self, c, t):
        a, q = c.a(t), c.q(t)
        ip2 = a.get("ipAddress2") if a.get("ipAddress2") not in (None, "0.0.0.0") else ""
        return [AF(c, q, "ipAddress1", "ip1", "Primary MME address", a.get("ipAddress1"), kind="ip", current=a.get("ipAddress1")),
                AF(c, q, "ipAddress2", "ip2", "Secondary MME address (optional)", ip2, kind="ip", current=ip2 or None, required=False)]

    def plan(self, c, t, v, p):
        ip1 = v.ip("ip1")
        ip2 = v.ip("ip2", required=False) or "0.0.0.0"
        if not ip1:
            return
        if ip1 == ip2:
            p.err("The secondary address must differ from the primary.", "ip2")
        for o in c.of("TermPointToMme"):
            if o != t and ip1 in (c.a(o).get("ipAddress1"), c.a(o).get("ipAddress2")):
                p.err(f"{ip1} is already used by MME {rid(o)}.", "ip1")
        cur = c.read(t)
        if p.set(t, {"ipAddress1": ip1, "ipAddress2": ip2}, cur, label=f"MME {rid(t)}"):
            p.lock(t, f"MME {rid(t)}", "The model allows ipAddress1 / ipAddress2 to be set only while the MME termination point is LOCKED.")
        p.summary = f"MME {rid(t)} moves from {cur.get('ipAddress1')} to {ip1}."
        if len(c.of("TermPointToMme")) == 1:
            p.warn("This is the only MME: while it is locked the cells have no S1 connection and UEs lose service "
                   "(seconds, until the S1 setup to the new address succeeds).", "danger")


@register
class MmeAdd(Task):
    id = "mme-add"
    title = "Add an MME"
    category = "Core network (S1)"
    purpose = "Create another S1 connection to an MME (pool or redundancy)."
    keywords = "mme add s1 pool redundancy core"

    def applicable(self, c):
        return Plmn.applicable(self, c)

    def fields(self, c, t):
        n = len(c.of("TermPointToMme")) + 1
        while f"{ENB},TermPointToMme=MME{n}" in c.mos:
            n += 1
        q = "Lrat:TermPointToMme"
        return [AF(c, q, "termPointToMmeId", "name", "Name", f"MME{n}", help="The MO name of the new termination point."),
                AF(c, q, "ipAddress1", "ip1", "Primary MME address", "", kind="ip"),
                AF(c, q, "ipAddress2", "ip2", "Secondary MME address (optional)", "", kind="ip", required=False),
                F("unlock", "Bring it into service right away", "bool", True)]

    def plan(self, c, t, v, p):
        name = v.str("name", maxlen=60)
        ip1 = v.ip("ip1")
        ip2 = v.ip("ip2", required=False)
        if not name or not ip1:
            return
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
            p.err("Letters, digits, '_', '.', '-'.", "name")
        dn = f"{ENB},TermPointToMme={name}"
        if dn in c.mos:
            p.err(f"MME {name} already exists.", "name")
        for o in c.of("TermPointToMme"):
            if ip1 in (c.a(o).get("ipAddress1"), c.a(o).get("ipAddress2")):
                p.err(f"{ip1} is already used by MME {rid(o)}.", "ip1")
        p.create(dn, {"ipAddress1": ip1, "ipAddress2": ip2 or "0.0.0.0", "administrativeState": "LOCKED"}, label=f"MME {name}")
        if v.bool("unlock", True):
            p.phase("services", "Bring the new MME into service", role="services")
            p.set(dn, {"administrativeState": "UNLOCKED"}, {"administrativeState": "LOCKED"}, label=f"MME {name}", phase="services")
            p.verify = [x for x in p.verify if not (x["dn"] == dn and x.get("exists"))] + [{"dn": dn, "exists": True, "attrs": {"ipAddress1": ip1}, "phase": "main"}]
        p.summary = f"Add MME {name} at {ip1}."
        p.note("The MO is created locked (the model sets MME addresses only while locked) and unlocked in a second transaction.")


@register
class RanAddresses(Task):
    id = "ran-addresses"
    title = "Choose the S1/X2 local addresses"
    category = "Core network (S1)"
    purpose = "Pick which of the node's IP addresses carries S1/X2 signalling (SCTP) and user data (GTP-U)."
    disruption = "service"
    keywords = "s1 x2 local address sctp upipaddressref gtp user plane control plane"

    def applicable(self, c):
        if not c.exists(ENB):
            return "This node has no ENodeBFunction."
        return None if c.a(ENB).get("sctpRef") else "ENodeBFunction has no SCTP endpoint (sctpRef)."

    def live(self, c, t):
        return TrafficSeparation.live(self, c, t)

    def fields(self, c, t):
        cur = TrafficSeparation.current(self, c)
        return [F("cp", "S1/X2 control plane (SCTP local address)", "choice", cur.get("cp"), options=_addr_opts(c),
                  doc={"q": "RtnSctp:SctpEndpoint", "attr": "localIpAddress"}),
                F("up", "S1/X2 user plane (ENodeBFunction.upIpAddressRef)", "choice", cur.get("up"), options=_addr_opts(c),
                  doc={"q": "Lrat:ENodeBFunction", "attr": "upIpAddressRef"})]

    def plan(self, c, t, v, p):
        allowed = set(c.of("AddressIPv4"))
        cp, up = v.choice("cp", allowed), v.choice("up", allowed)
        if not cp or not up:
            return
        sctp = c.a(ENB).get("sctpRef")
        if p.set(sctp, {"localIpAddress": [cp]}, c.read(sctp), label=f"SCTP endpoint {rid(sctp)}"):
            p.warn("S1 to the MME is re-established from the new control-plane address: cells lose service for a few seconds.")
        if p.set(ENB, {"upIpAddressRef": up}, c.read(ENB), label="ENodeBFunction"):
            p.warn("upIpAddressRef takes effect at the next node restart. This task does not restart the node.", "danger")
        p.summary = f"Control plane on {c.a(cp).get('address')}, user plane on {c.a(up).get('address')}."


# ======================================================================= LTE cells
class CellTask(Task):
    category = "LTE cells"
    disruption = "service"
    target_label = "Which cell?"

    def applicable(self, c):
        return None if _cells(c) else "This node has no LTE cells (EUtranCellFDD / EUtranCellTDD)."

    def targets(self, c):
        return _cell_opts(c)

    def intro(self, c, t):
        a = c.a(t)
        return [{"label": "Cell", "value": f"{rcls(t)}={rid(t)}" + (f" ({a['userLabel']})" if a.get("userLabel") else "")},
                {"label": "State", "value": f"{a.get('administrativeState')}, {a.get('operationalState')}"}]

    def auto_lock_note(self, p: Plan, a: dict) -> None:
        if a.get("administrativeState") == "UNLOCKED":
            p.warn("The node locks and unlocks the cell by itself to apply this (model: 'Cell is locked and unlocked "
                   "automatically'): the cell is out of service for a few seconds.")
        else:
            p.raise_to("service")


@register
class Earfcn(CellTask):
    id = "earfcn"
    title = "Change a cell's EARFCN (frequency)"
    purpose = "Move an LTE cell to another channel with the model's changeFrequency action."
    keywords = "earfcn arfcn frequency channel changefrequency"

    def _act(self, c, t):
        return next((x for x in (c.mom.cls(c.q(t)) or {}).get("actions", []) if x["name"] == "changeFrequency"), None)

    def fields(self, c, t):
        a = c.a(t)
        act = self._act(c, t)
        rng = (((act or {}).get("params") or [{}])[0].get("type") or {}).get("ranges") or []
        fdd = rcls(t) == "EUtranCellFDD"
        cur = a.get("earfcndl") if fdd else a.get("earfcn")
        return [F("earfcn", "New downlink EARFCN" if fdd else "New EARFCN", "int", cur, current=cur,
                  min=rng[0][0] if rng else 0, max=rng[-1][1] if rng else 262143, ranges=rng if len(rng) > 1 else None,
                  doc={"q": c.q(t), "attr": "earfcndl" if fdd else "earfcn"}, help=_summary((act or {}).get("description"), 260),
                  band=a.get("freqBand"), duplex="FDD" if fdd else "TDD", earfcn=True,
                  notes=["Uses the changeFrequency action: the node locks and unlocks the cell automatically."])]

    def plan(self, c, t, v, p):
        fdd = rcls(t) == "EUtranCellFDD"
        a = c.read(t)
        cur = a.get("earfcndl") if fdd else a.get("earfcn")
        act = self._act(c, t)
        if not act:
            p.err("This cell class has no changeFrequency action in the model.")
            return
        n = v.int("earfcn", ranges=(act["params"][0].get("type") or {}).get("ranges"))
        if n is None:
            return
        if str(n) == str(cur):
            p.err("That is the current EARFCN.", "earfcn")
            return
        b = lte_band(n)
        band = a.get("freqBand")
        if not b:
            p.warn(f"EARFCN {n} is not in a band this wizard knows: check it against 3GPP TS 36.101.")
        elif str(b[0]) != str(band):
            p.warn(f"EARFCN {n} is in Band {b[0]} ({b[1]} MHz) but the cell is Band {band}: the radio must support Band {b[0]}.", "danger")
        if b and (LTE_BANDS[b[0]][3] is None) == fdd:
            p.err(f"Band {b[0]} is {'TDD' if fdd else 'FDD'}: this is a{'n FDD' if fdd else ' TDD'} cell.", "earfcn")
        p.action("action", f"Run changeFrequency on {rcls(t)}={rid(t)}", t, "changeFrequency", {"earfcn": n},
                 old_params={"earfcn": cur}, expect={"earfcndl" if fdd else "earfcn": n}, label=f"{rcls(t)}={rid(t)}")
        if fdd:
            ul = lte_ul_for(n)
            if ul is not None and str(ul) != str(a.get("earfcnul")):
                p.phase("fixup", f"Set the uplink EARFCN to {ul} if the node did not", kind="fixup", role="fixup", dn=t,
                        attrs={"earfcnul": ul})
                p.diff.append({"dn": t, "label": f"{rcls(t)}={rid(t)} (uplink)", "op": "set", "phase": "fixup",
                               "attrs": [{"name": "earfcnul", "old": a.get("earfcnul"), "new": ul}]})
                p.verify.append({"dn": t, "attrs": {"earfcnul": ul}, "phase": "fixup"})
        p.summary = f"{rcls(t)}={rid(t)} moves from EARFCN {cur} to {n}" + (f" ({b[1]} MHz, Band {b[0]})." if b else ".")
        p.warn("changeFrequency locks and unlocks the cell automatically: the cell is out of service for a few seconds. "
               "It also creates the EUtranFrequency and the frequency / cell relations for the new channel (model).")
        for o in _cells(c):
            oa = c.a(o)
            if o != t and str(oa.get("earfcndl") or oa.get("earfcn")) == str(n) and _pci(oa) == _pci(a):
                p.warn(f"{rcls(o)}={rid(o)} uses EARFCN {n} with the same PCI {_pci(a)}: PCI collision.", "danger")


@register
class Bandwidth(CellTask):
    id = "bandwidth"
    title = "Change a cell's channel bandwidth"
    purpose = "Set an LTE cell's channel bandwidth (1.4 to 20 MHz)."
    keywords = "bandwidth channel mhz bw"

    def fields(self, c, t):
        a = c.a(t)
        attr = "dlChannelBandwidth" if rcls(t) == "EUtranCellFDD" else "channelBandwidth"
        return [AF(c, c.q(t), attr, "bw", "Channel bandwidth", a.get(attr), current=a.get(attr))]

    def plan(self, c, t, v, p):
        fdd = rcls(t) == "EUtranCellFDD"
        attr = "dlChannelBandwidth" if fdd else "channelBandwidth"
        n = v.int("bw", ranges=(c.attr_def(c.q(t), attr).get("type") or {}).get("ranges"))
        if n is None:
            return
        a = c.read(t)
        p.set(t, {"dlChannelBandwidth": n, "ulChannelBandwidth": n} if fdd else {"channelBandwidth": n}, a, label=f"{rcls(t)}={rid(t)}")
        p.summary = f"{rcls(t)}={rid(t)} uses {n / 1000:g} MHz."
        self.auto_lock_note(p, a)
        p.note("The whole channel must stay inside the band and the licensed spectrum around the cell's EARFCN.")


@register
class Pci(CellTask):
    id = "pci"
    title = "Change a cell's PCI"
    purpose = "Set an LTE cell's physical cell identity (0 to 503)."
    keywords = "pci physical cell id"

    def fields(self, c, t):
        a = c.a(t)
        return [F("pci", "Physical cell ID (PCI)", "int", _pci(a), min=0, max=503, current=_pci(a),
                  doc={"q": c.q(t), "attr": "physicalLayerCellIdGroup"},
                  help="PCI = 3 × cell ID group (0–167) + sub cell ID (0–2). The wizard sets both.")]

    def plan(self, c, t, v, p):
        n = v.int("pci", 0, 503)
        if n is None:
            return
        a = c.read(t)
        p.set(t, {"physicalLayerCellIdGroup": n // 3, "physicalLayerSubCellId": n % 3}, a, label=f"{rcls(t)}={rid(t)}")
        p.summary = f"{rcls(t)}={rid(t)} PCI {_pci(a)} becomes {n}."
        ear = a.get("earfcndl") or a.get("earfcn")
        for o in _cells(c):
            oa = c.a(o)
            if o == t or str(oa.get("earfcndl") or oa.get("earfcn")) != str(ear):
                continue
            if _pci(oa) == n:
                p.warn(f"{rcls(o)}={rid(o)} on the same EARFCN already has PCI {n}: collision.", "danger")
            elif isinstance(_pci(oa), int) and _pci(oa) % 3 == n % 3:
                p.warn(f"{rcls(o)}={rid(o)} on the same EARFCN has the same PCI mod 3 ({n % 3}): reference signals interfere.")
        self.auto_lock_note(p, a)


@register
class Tac(CellTask):
    id = "tac"
    title = "Change a cell's tracking area code"
    purpose = "Set the TAC an LTE cell broadcasts."
    keywords = "tac tracking area code"

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "tac", "tac", "Tracking area code (TAC)", a.get("tac"), current=a.get("tac"))]

    def plan(self, c, t, v, p):
        n = v.int("tac", 0, 65535)
        if n is None:
            return
        a = c.read(t)
        p.set(t, {"tac": n}, a, label=f"{rcls(t)}={rid(t)}")
        p.summary = f"{rcls(t)}={rid(t)} TAC {a.get('tac')} becomes {n}."
        p.warn("The MME must serve this tracking area (its TAI list) or UEs cannot attach in the cell.")


@register
class CellName(CellTask):
    id = "cell-name"
    title = "Rename a cell"
    purpose = "Set an LTE cell's label, the free text shown in this manager and in the OSS."
    disruption = "none"
    keywords = "cell name label userlabel"

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "userLabel", "name", "Cell label", a.get("userLabel") or "", current=a.get("userLabel"), required=False)]

    def plan(self, c, t, v, p):
        name = v.str("name", required=False, maxlen=128)
        p.set(t, {"userLabel": name}, c.read(t), label=f"{rcls(t)}={rid(t)}")
        p.summary = f"{rcls(t)}={rid(t)} is labelled '{name}'." if name else f"Remove the label of {rcls(t)}={rid(t)}."


@register
class CellLock(CellTask):
    id = "cell-lock"
    title = "Lock or unlock a cell"
    purpose = "Take an LTE cell off the air or bring it back into service."
    keywords = "cell lock unlock shutdown administrative state off air"

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "administrativeState", "state", "Administrative state", a.get("administrativeState"),
                   current=a.get("administrativeState"))]

    def plan(self, c, t, v, p):
        st = v.choice("state", {"LOCKED", "UNLOCKED", "SHUTTINGDOWN"})
        if not st:
            return
        if p.set(t, {"administrativeState": st}, c.read(t), label=f"{rcls(t)}={rid(t)}") and st == "SHUTTINGDOWN":
            p.verify[-1]["attrs"] = {"administrativeState": ["SHUTTINGDOWN", "LOCKED"]}
        p.summary = f"{rcls(t)}={rid(t)} becomes {st.lower()}."
        if st != "UNLOCKED":
            p.warn("Every UE in the cell loses service." + (" SHUTTINGDOWN first moves UEs away, then locks." if st == "SHUTTINGDOWN" else ""))
        else:
            p.note("The cell comes on the air when its radio, sector and sync are in order (operationalState ENABLED).")


@register
class CellRange(CellTask):
    id = "cell-range"
    title = "Change a cell's range"
    purpose = "Set the maximum distance at which UEs can connect to an LTE cell."
    keywords = "cell range distance km coverage"

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "cellRange", "range", "Cell range", a.get("cellRange"), current=a.get("cellRange"))]

    def plan(self, c, t, v, p):
        rng = (c.attr_def(c.q(t), "cellRange").get("type") or {}).get("ranges") or [[1, 200]]
        n = v.int("range", rng[0][0], rng[-1][1])
        if n is None:
            return
        a = c.read(t)
        p.set(t, {"cellRange": n}, a, label=f"{rcls(t)}={rid(t)}")
        p.summary = f"{rcls(t)}={rid(t)} range {a.get('cellRange')} km becomes {n} km."
        if rcls(t) == "EUtranCellTDD":
            p.note("TDD: the round trip at this range plus the switching time must fit the special subframe (specialSubframePattern).")
        self.auto_lock_note(p, a)


@register
class TxPower(Task):
    id = "tx-power"
    title = "Change a cell's output power"
    category = "LTE cells"
    purpose = "Set the maximum transmit power of a sector carrier; the cells on it are locked while it is applied."
    disruption = "service"
    target_label = "Which sector carrier?"
    keywords = "power tx output configuredmaxtxpower dbm watt sector carrier"

    def applicable(self, c):
        return None if c.of("SectorCarrier", ENB) else "No LTE sector carriers (SectorCarrier)."

    def cells_of(self, c, sc):
        return [x for x in _cells(c) if sc in _refs(c.a(x).get("sectorCarrierRef"))]

    def targets(self, c):
        return [opt(sc, f"SectorCarrier={rid(sc)}", f"{_mw(c.a(sc).get('configuredMaxTxPower'))} · cells "
                    + (", ".join(f"{rcls(x)}={rid(x)}" for x in self.cells_of(c, sc)) or "none"))
                for sc in c.of("SectorCarrier", ENB)]

    def fields(self, c, t):
        a = c.a(t)
        sef = (_refs(a.get("sectorFunctionRef")) or [None])[0]
        hw = c.a(sef).get("availableHwOutputPower") if sef else None
        hw = hw if isinstance(hw, int) and hw > 0 else None
        return [AF(c, c.q(t), "configuredMaxTxPower", "mw", "Maximum output power", a.get("configuredMaxTxPower"),
                   current=a.get("configuredMaxTxPower"), min=1, power=True, hw_max=hw,
                   hw_what=f"the radio's hardware power (SectorEquipmentFunction={rid(sef)} availableHwOutputPower)" if hw else None)]

    def plan(self, c, t, v, p):
        n = v.int("mw", 1, 10000000)
        if n is None:
            return
        a = c.read(t)
        if p.set(t, {"configuredMaxTxPower": n}, a, label=f"SectorCarrier={rid(t)}"):
            for cell in self.cells_of(c, t):
                p.lock(cell, f"{rcls(cell)}={rid(cell)}", "The model allows configuredMaxTxPower to be set only while the cell is locked.")
        p.summary = f"SectorCarrier={rid(t)} power {_mw(a.get('configuredMaxTxPower'))} becomes {_mw(n)}."
        p.note("The radio caps the power at what it can deliver; the result shows as maximumTransmissionPower.")


@register
class TddPattern(Task):
    id = "tdd-pattern"
    title = "Change the TDD frame configuration"
    category = "LTE cells"
    purpose = "Set the uplink/downlink subframe assignment and the special subframe pattern of all TDD cells together."
    disruption = "service"
    keywords = "tdd subframe assignment special subframe pattern ul dl configuration"

    def applicable(self, c):
        return None if c.of("EUtranCellTDD") else "This node has no TDD cells."

    def live(self, c, t):
        return c.of("EUtranCellTDD")

    def intro(self, c, t):
        return [{"label": f"EUtranCellTDD={rid(x)}", "value": f"subframe assignment {c.a(x).get('subframeAssignment')}, "
                 f"special subframe pattern {c.a(x).get('specialSubframePattern')}"} for x in c.of("EUtranCellTDD")]

    def fields(self, c, t):
        first = c.a(c.of("EUtranCellTDD")[0])
        q = "Lrat:EUtranCellTDD"
        return [AF(c, q, "subframeAssignment", "sa", "Subframe assignment (UL/DL configuration)", first.get("subframeAssignment"),
                   current=first.get("subframeAssignment"),
                   options=[opt(1, "1: DSUUD DSUUD (more uplink)"), opt(2, "2: DSUDD DSUDD (more downlink)")]),
                AF(c, q, "specialSubframePattern", "ssp", "Special subframe pattern", first.get("specialSubframePattern"),
                   current=first.get("specialSubframePattern"))]

    def plan(self, c, t, v, p):
        sa, ssp = v.int("sa", 1, 2), v.int("ssp", 5, 7)
        if sa is None or ssp is None:
            return
        for cell in c.of("EUtranCellTDD"):
            p.set(cell, {"subframeAssignment": sa, "specialSubframePattern": ssp}, c.read(cell), label=f"EUtranCellTDD={rid(cell)}")
        p.summary = f"All TDD cells use subframe assignment {sa} and special subframe pattern {ssp}."
        p.warn("All TDD cells change in one transaction (the model requires the same assignment on one baseband). "
               "The node locks and unlocks them automatically.")
        p.note("Neighbouring TDD sites on the same band must use the same configuration, or they interfere.")
        if ssp == 5:
            p.note("Pattern 5 cannot be combined with nB=T4 on the Paging MO (3GPP TS 36.213).")


@register
class CellIdNotAllowed(NotInModel):
    id = "cell-id"
    title = "Change a cell's cell ID"
    category = "LTE cells"
    purpose = "The cell's RBS-internal ID (part of the ECGI)."
    disruption = "service"
    keywords = "cell id ecgi cellid"
    why = "Not possible on this model: EUtranCellFDD/TDD.cellId is restricted (it can only be given when the cell is created)."


# ======================================================================= NR cells
# The NR cell tasks (nr-pci, nr-tac, nr-arfcn, gnb-id and the rest of the "NR cells" category) live in tasks_nr_cell.py.
class NrTask(Task):
    category = "NR cells"
    disruption = "service"

    def applicable(self, c):
        return None if c.of("GNBDUFunction") else "This node has no NR (no GNBDUFunction): add NR with the NR wizard on the Radio page first."


# ======================================================================= System
@register
class NodeName(Task):
    id = "node-name"
    title = "Change the node name and site location"
    category = "System"
    purpose = "Set the node's descriptive label and site location (no effect on traffic)."
    keywords = "node name label userlabel site location managedelement"

    def live(self, c, t):
        return [ME]

    def fields(self, c, t):
        a = c.a(ME)
        q = "ComTop:ManagedElement"
        return [AF(c, q, "userLabel", "userLabel", "Node label", a.get("userLabel") or "", current=a.get("userLabel"), required=False),
                AF(c, q, "siteLocation", "siteLocation", "Site location", a.get("siteLocation") or "", current=a.get("siteLocation"), required=False)]

    def plan(self, c, t, v, p):
        lbl = v.str("userLabel", required=False, maxlen=128)
        loc = v.str("siteLocation", required=False, maxlen=256)
        p.set(ME, {"userLabel": lbl, "siteLocation": loc}, c.read(ME), label="ManagedElement")
        p.summary = "Node label " + (f"'{lbl}'" if lbl else "none") + ", site location " + (f"'{loc}'" if loc else "none") + "."


def _ntp_opts(c: Ctx) -> list[dict]:
    return [opt(x, c.a(x).get("serverAddress") or f"NtpServer={rid(x)}", f"NtpServer={rid(x)}",
                ((c.a(x).get("administrativeState") or "").lower(), "good" if c.a(x).get("administrativeState") == "UNLOCKED" else "warning"))
            for x in c.of("NtpServer", NTP)]


@register
class NtpChange(Task):
    id = "ntp"
    title = "Change an NTP server"
    category = "System"
    purpose = "Point one of the node's time servers at another address."
    target_label = "Which NTP server?"
    keywords = "ntp time server clock"

    def applicable(self, c):
        return None if c.of("NtpServer", NTP) else "No NTP servers under SysM=1,TimeM=1,Ntp=1."

    def targets(self, c):
        return _ntp_opts(c)

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "serverAddress", "addr", "Server address", a.get("serverAddress"), current=a.get("serverAddress"),
                   help="An IPv4 / IPv6 address or a DNS name.")]

    def plan(self, c, t, v, p):
        s = v.str("addr", maxlen=253)
        if not s:
            return
        p.set(t, {"serverAddress": s}, c.read(t), label=f"NTP server {rid(t)}")
        p.summary = f"NTP server {rid(t)} becomes {s}."
        if f"{ME},SystemFunctions=1,SysM=1,NtpServer={rid(t)}" in c.mos:
            p.note(f"SysM=1,NtpServer={rid(t)} is the deprecated (RcsSysM) view of the time servers: this task writes the "
                   "TimeM one only.")
        if not _ip(s) and not c.of("DnsClient"):
            p.warn("The address is a name but no DNS client is configured: the node cannot resolve it.")


@register
class NtpAdd(Task):
    id = "ntp-add"
    title = "Add an NTP server"
    category = "System"
    purpose = "Give the node another time server."
    keywords = "ntp add time server"

    def applicable(self, c):
        return None if c.exists(NTP) else "The node has no SysM=1,TimeM=1,Ntp=1."

    def fields(self, c, t):
        return [AF(c, "RcsTimeM:NtpServer", "serverAddress", "addr", "Server address", "", help="An IPv4 / IPv6 address or a DNS name.")]

    def plan(self, c, t, v, p):
        s = v.str("addr", maxlen=253)
        if not s:
            return
        if any(c.a(x).get("serverAddress") == s for x in c.of("NtpServer", NTP)):
            p.err("That server is already configured.", "addr")
        n = 1
        while f"{NTP},NtpServer={n}" in c.mos:
            n += 1
        p.create(f"{NTP},NtpServer={n}", {"serverAddress": s, "administrativeState": "UNLOCKED"}, label=f"NTP server {n}")
        p.summary = f"Add NTP server {s}."


@register
class SnmpTarget(Task):
    id = "snmp-target"
    title = "Add an SNMP trap receiver"
    category = "System"
    purpose = "Send the node's alarms as SNMP v2c traps to a monitoring system."
    keywords = "snmp trap receiver monitoring v2c"

    def applicable(self, c):
        return None if c.exists(SNMP) else "The node has no SysM=1,Snmp=1."

    def fields(self, c, t):
        q = "RcsSnmp:SnmpTargetV2C"
        n = 1
        while f"{SNMP},SnmpTargetV2C={n}" in c.mos:
            n += 1
        return [AF(c, q, "address", "addr", "Receiver address", "", kind="ip"),
                AF(c, q, "port", "port", "UDP port", 162),
                AF(c, q, "community", "community", "Community", "public"),
                F("name", "Name", "text", str(n), help="The MO name (SnmpTargetV2C=…).")]

    def plan(self, c, t, v, p):
        addr, port = v.ip("addr"), v.int("port", 1, 65535, default=162)
        com, name = v.str("community", maxlen=28), v.str("name", maxlen=40)
        if not addr or not com or not name:
            return
        dn = f"{SNMP},SnmpTargetV2C={name}"
        if dn in c.mos:
            p.err("That name is taken.", "name")
        p.create(dn, {"address": addr, "port": port, "community": com, "transportMethod": "TRAP", "administrativeState": "UNLOCKED"},
                 label=f"SNMP target {name}")
        p.summary = f"Send traps to {addr}:{port}."
        if c.a(SNMP).get("administrativeState") != "UNLOCKED":
            p.warn("The SNMP agent (Snmp=1) is not unlocked: no traps are sent until it is.")


@register
class Feature(Task):
    id = "feature"
    title = "Activate or deactivate a licensed feature"
    category = "System"
    purpose = "Switch an optional feature on or off (its licence must be installed for it to work)."
    disruption = "service"
    target_label = "Which feature?"
    keywords = "feature license licence activate deactivate featurestate cxc"

    def applicable(self, c):
        return None if c.of("FeatureState") else "No feature states (licence management not loaded)."

    def targets(self, c):
        out = []
        for x in c.of("FeatureState"):
            a = c.a(x)
            on = a.get("featureState") == "ACTIVATED"
            ok = on and a.get("serviceState") == "OPERABLE"
            out.append(opt(x, a.get("description") or rid(x), f"{a.get('keyId') or rid(x)} · licence {(a.get('licenseState') or '').lower()}",
                           ("active" if ok else "activated, not operable" if on else "deactivated", "good" if ok else "warning" if on else "neutral")))
        out.sort(key=lambda o: o["label"].lower())
        return out

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "featureState", "state", "Feature state", a.get("featureState"), current=a.get("featureState"))]

    def plan(self, c, t, v, p):
        st = v.choice("state", {"ACTIVATED", "DEACTIVATED"})
        if not st:
            return
        a = c.read(t)
        fs = feature_state(c, t, live=True)
        name, kid = fs["name"], fs["keyId"]
        row = {"key": kid, "name": name, "why": "this task", "required": True, "licence": fs.get("licenseState"),
               "feature": fs.get("featureState"), "service": fs.get("serviceState"), "field": f"feat.{kid}", "offer": False,
               "activate": False, "licenses": not fs["licensed"], "usable": fs["licensed"],
               "state": fs["text"], "tone": "good" if fs["active"] and fs["operable"] else "critical" if not fs["licensed"] else "neutral",
               "action": "activate" if st == "ACTIVATED" and not fs["active"] and fs["licensed"] else "deactivate" if st == "DEACTIVATED" and fs["active"] else "none"}
        p.features.append(row)
        if st == "ACTIVATED" and not fs["licensed"]:
            p.err(f"{name} ({kid}) has no licence on this node (licenseState {fs.get('licenseState')}): it cannot be enabled from "
                  "here. Install the licence key file on the Licenses page first.", "state")
            return
        p.set(t, {"featureState": st}, a, label=a.get("description") or rid(t))
        p.summary = f"{a.get('description') or rid(t)} ({a.get('keyId')}) becomes {st.lower()}."
        if st == "DEACTIVATED":
            p.warn("Deactivating a feature may cause traffic loss (model).")


@register
class FruLock(Task):
    id = "fru-lock"
    title = "Lock or unlock a radio unit"
    category = "System"
    purpose = "Take a radio unit (and the cells on it) out of service, or bring it back."
    disruption = "service"
    target_label = "Which unit?"
    keywords = "radio unit fru lock unlock rru dot"

    def applicable(self, c):
        return None if [x for x in c.of("FieldReplaceableUnit") if x != FRU1] else "No radio units besides the baseband."

    def targets(self, c):
        out = []
        for x in c.of("FieldReplaceableUnit"):
            a = c.a(x)
            pd = a.get("productData") or {}
            out.append(opt(x, rid(x) + (f" ({pd.get('productName')})" if pd.get("productName") else ""),
                           f"{(a.get('administrativeState') or '').lower()}, {(a.get('operationalState') or '').lower()}",
                           disabled="This is the baseband unit itself: locking it stops the whole node." if x == FRU1 else None))
        return out

    def fields(self, c, t):
        a = c.a(t)
        return [AF(c, c.q(t), "administrativeState", "state", "Administrative state", a.get("administrativeState"),
                   current=a.get("administrativeState"))]

    def plan(self, c, t, v, p):
        st = v.choice("state", {"LOCKED", "UNLOCKED", "SHUTTINGDOWN"})
        if not st:
            return
        if p.set(t, {"administrativeState": st}, c.read(t), label=f"Unit {rid(t)}") and st == "SHUTTINGDOWN":
            p.verify[-1]["attrs"] = {"administrativeState": ["SHUTTINGDOWN", "LOCKED"]}
        p.summary = f"Unit {rid(t)} becomes {st.lower()}."
        if st != "UNLOCKED":
            p.warn("The cells served by this unit go off the air.")


# ======================================================================= forms and plans (API helpers)
def _task(tid: str) -> Task:
    t = TASKS.get(tid)
    if not t:
        raise HTTPException(404, f"no task '{tid}'")
    return t


def _check_target(task: Task, c: Ctx, target: str | None) -> str | None:
    if task.target_label is None:
        return None
    if not target:
        raise ValueError("choose a target first")
    target = normalize_dn(target) if task.target_dn else target.strip()
    o = next((x for x in task.targets(c) if x["value"] == target), None)
    if not o:
        raise ValueError(f"{short(target)} is not a valid target for this task")
    if o.get("disabled"):
        raise ValueError(o.get("why") or "this target cannot be used")
    return target


def build_plan(rt, tid: str, target: str | None, values: dict, live: bool = True) -> tuple[Plan, Ctx]:
    task = _task(tid)
    c = Ctx(rt, live=live)
    why = task.applicable(c)
    if why:
        raise ValueError(why)
    target = _check_target(task, c, target)
    p = Plan(task, c, target)
    p.vals = Vals(values, p)
    try:
        task.plan(c, target, p.vals, p)
    except TaskError as e:
        p.err(str(e))
    if not p.errors and not any(ph.get("changes") or ph["kind"] != "edit" for ph in p.phases):
        p.err("Nothing to change: the node already has these values.")
    p.phases = [ph for ph in p.phases if ph["kind"] != "edit" or ph.get("changes")]
    act = [f"{r['name']} ({r['key']})" for r in p.features if r.get("activate")]
    if act and p.summary and not p.errors:
        p.summary = p.summary.rstrip() + f" First activates the licensed feature{'s' if len(act) > 1 else ''} {', '.join(act)}."
    return p, c


def _previews(rt, p: Plan) -> list[dict]:
    out = []
    node = rt.node
    for ph in p.ordered():
        item = {"key": ph["key"], "title": ph["title"], "kind": ph["kind"]}
        try:
            if ph["kind"] == "edit":
                pv = node.preview(ph["changes"])
                item.update(xml=pv["xml"], moshell=pv["moshell"])
            elif ph["kind"] == "action":
                item.update(xml=bk.action_xml(node, ph["dn"], ph["action"], ph["params"]),
                            moshell=[f"acc {short(ph['dn'])} {ph['action']}  ({', '.join(f'{k}={x}' for k, x in ph['params'].items())})"])
            elif ph["kind"] == "fixup":
                pv = node.preview([{"op": "set", "dn": ph["dn"], "attrs": ph["attrs"]}])
                item.update(xml=pv["xml"], moshell=pv["moshell"])
        except NetconfError as e:
            item["error"] = str(e)
            p.err(f"{ph['title']}: {e}")
        out.append(item)
    return out


def _backup_name(task: Task) -> str:
    return f"EEM_PRE_{task.id.upper().replace('-', '_')}_{time.strftime('%Y%m%d-%H%M%S')}"


def _backup_info(rt, task: Task, skip: str | None = None) -> dict:
    out: dict[str, Any] = {"name": _backup_name(task), "label": f"Before task: {task.title}", "dry_lock": bk._dry_lock()}
    if skip:   # Plan.skip_backup: the run takes no backup, so the node's backup room does not matter
        out["skip"] = skip
        return out
    try:
        st = bk.brm_state(rt.node)
        block, autodel = bk._room_problem(st)
        out.update(room=bk.room(st), blocked=block, autodelete=autodel, busy=bk.node_busy(st))
    except Exception as e:
        out["error"] = f"cannot read the node's backup state: {e}"
    return out


def _human_order(p: Plan, b: dict) -> list[str]:
    if p.skip_backup:
        out = ["Pre-checks: the node answers, no other backup / restore / task job runs, and the node still has the "
               "values you reviewed.", f"No backup: {p.skip_backup}"]
    else:
        out = ["Pre-checks: the node answers, no other backup / restore / task job runs, there is room for a backup, and "
               "the node still has the values you reviewed.",
               f"Back up the node as '{b.get('name')}' and copy the backup to this manager's vault (if this fails, nothing is changed)."]
    for ph in p.ordered():
        if ph.get("how"):   # the phase describes itself (a phase handler's own steps)
            out.append(ph["how"])
        elif ph["kind"] == "check":
            out.append(ph["title"] + " (if it fails, nothing after it runs).")
        elif ph["role"] == "lock":
            out.append("Lock " + ", ".join(lk["label"] for lk in p.locks) + " (separate transaction).")
        elif ph["role"] == "restore" and p.locks:
            out.append("Put back " + ", ".join(f"{lk['label']} to {lk['from']}" for lk in p.locks) + " (also if the change fails).")
        elif ph["kind"] == "action":
            out.append(f"{ph['title']} (an MO action, journaled).")
        elif ph["kind"] == "fixup":
            out.append(f"{ph['title']}.")
        else:
            n = len(ph.get("changes") or [])
            out.append(f"{ph['title']}: one transaction" + (f" with {n} changes" if n > 1 else "") + " (journaled, undoable).")
    out.append("Verify: read the changed MOs back from the node and compare them with the plan"
               + (f" (over {p.post['verify_host']})." if p.post.get("verify_host") else "."))
    if p.post.get("device_host"):
        out.append(f"Update this device's address in EasyElementManager to {p.post['device_host']} and reconnect.")
    return out


def plan_response(rt, tid: str, target: str | None, values: dict) -> dict:
    p, c = build_plan(rt, tid, target, values)
    d = p.to_dict()
    if not p.errors:
        d["preview"] = _previews(rt, p)
    d["errors"] = p.errors
    d["backup"] = _backup_info(rt, p.task, p.skip_backup)
    d["confirmed_commit"] = confirmed_commit(c)
    d["order"] = _human_order(p, d["backup"])
    d["index_ts"] = c.index_ts
    d["mgmt_host"] = rt.settings.node.host
    return d


# ======================================================================= run pipeline
def _transportish(e: Exception) -> bool:
    return bool(re.search(r"transport|timed? ?out|session|closed|EOF|connection|socket|reset", str(e), re.I))


def probe(ip: str, ports=(830, 22, 443, 80), timeout: float = 3.0) -> tuple[bool, str]:
    """Is ip reachable from this manager? Any TCP answer (open or refused) counts."""
    last = "no answer"
    for port in ports:
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(timeout)
        try:
            s.connect((ip, port))
            return True, f"TCP {port} answers"
        except ConnectionRefusedError:
            return True, f"the host answers (TCP {port} refused)"
        except OSError as e:
            last = str(e) or e.__class__.__name__
        finally:
            s.close()
    return False, last


def _temp_pool(rt, host: str) -> NetconfPool:
    n = rt.settings.node
    return NetconfPool(host, n.netconf_port, n.username, n.password, size=1, timeout=30)


def _read_live(rt, dn: str, attrs: list[str] | None, host: str | None = None) -> dict | None:
    """Live attributes of dn (None when it does not exist), optionally over another address."""
    node = rt.node
    if not host or host == rt.settings.node.host:
        try:
            return node.get_mo(dn, attrs=attrs, children=False)["attributes"]
        except NetconfError as e:
            if (e.details or {}).get("tag") == "not-found":
                return None
            raise
    pool = _temp_pool(rt, host)
    try:
        dn = normalize_dn(dn)
        data = pool.get(node.codec.mo_filter(dn, attrs=attrs, with_children=False))
        el = node.codec.find_mo(data, dn)
        return None if el is None else node.codec.decode_mo(el, node.codec.class_of(dn))["attributes"]
    finally:
        pool.close()


def _matches(cur: Any, want: Any) -> bool:
    if (isinstance(want, list) and want and not isinstance(cur, list)
            and all(isinstance(x, str) and not x.startswith(ME) for x in want)):
        return any(_same(cur, w) for w in want)   # one of several accepted states
    return _same(cur, want)


class RunState:
    def __init__(self):
        self.journal: list[dict] = []     # {"jid", "phase", "role", "ok"}
        self.actions: list[dict] = []     # reverse actions for undo
        self.recorded: list[dict] = []    # rehearsal: what would have been sent, per phase
        self.noreply: list[int] = []


def _apply_edit(rt, job, ph: dict, changes: list[dict], user: str | None, comment: str, rs: RunState,
                dry: bool, cut: bool = False) -> None:
    node = rt.node
    if dry:
        pv = node.preview(changes)
        rs.recorded.append({"phase": ph["key"], "title": ph["title"], "xml": pv["xml"], "moshell": pv["moshell"]})
        job.done(ph["key"], f"Rehearsal: edit-config with {len(changes)} change(s) generated and recorded, not sent")
        return
    try:
        r = node.apply_changes(changes, user, comment)
        rs.journal.append({"jid": r["journal"], "phase": ph["key"], "role": ph["role"], "ok": True})
        job.done(ph["key"], f"Applied in one transaction · journal #{r['journal']}"
                            + (f" · {r['warning']}" if r.get("warning") else ""))
    except NetconfError as e:
        jid = (e.details or {}).get("journal")
        if cut and _transportish(e):
            # the management path changed under the session: the outcome is known only after verify
            if jid:
                rs.journal.append({"jid": jid, "phase": ph["key"], "role": ph["role"], "ok": False})
                rs.noreply.append(jid)
            job.done(ph["key"], f"Sent; the session dropped before the reply (expected when management moves): {str(e)[:160]}")
            return
        if jid:
            rs.journal.append({"jid": jid, "phase": ph["key"], "role": ph["role"], "ok": False})
        raise


def _apply_confirmed(rt, job, ph: dict, changes: list[dict], user: str | None, comment: str, rs: RunState,
                     verify_host: str | None, timeout_s: int = 300) -> None:
    """Candidate + confirmed commit (RFC 6241 :confirmed-commit:1.1 with persist): the node reverts by itself unless this
    manager confirms over the (new) path. Only used when the server announces both capabilities."""
    from lxml import etree
    node = rt.node
    ch = node.validate_changes(changes)
    cfg = node.codec.edit_config([{k: v for k, v in c.items() if k != "q"} for c in ch])
    xml = etree.tostring(cfg).decode()
    token = "eem-" + hashlib.sha1(f"{time.time()}{ph['key']}".encode()).hexdigest()[:12]

    def fn(m):
        m.edit_config(target="candidate", config=xml, error_option="rollback-on-error")
        m.commit(confirmed=True, timeout=str(timeout_s), persist=token)
        return True
    try:
        node.pool.oneshot(fn, timeout=120)    # never on a pooled session: COM commits when the session closes
    except NetconfError as e:
        if not _transportish(e):
            raise
    job.info(ph["key"], f"Committed with confirmation pending: the node reverts in {timeout_s} s unless confirmed")
    host = verify_host or rt.settings.node.host
    deadline = time.time() + timeout_s - 30
    last: Exception | None = None
    while time.time() < deadline:
        try:
            pool = _temp_pool(rt, host)
            try:
                pool.call(lambda m: m.commit(persist_id=token), retries=0, timeout=60)
            finally:
                pool.close()
            jid = db.journal_add("edit", f"confirmed commit: {comment}", user=user, request=node._masked(ch), ok=True,
                                 comment=comment, xml=pretty(cfg))
            rs.journal.append({"jid": jid, "phase": ph["key"], "role": ph["role"], "ok": True})
            job.done(ph["key"], f"Confirmed over {host} · journal #{jid}")
            return
        except Exception as e:
            last = e
            time.sleep(10)
    raise RuntimeError(f"could not confirm the commit over {host} ({last}): the node reverts the change by itself")


def _wait_link(rt, job, ph: dict, dry: bool) -> None:
    if dry:
        job.done(ph["key"], f"Rehearsal: would wait up to {ph.get('wait', 30)} s for operationalState ENABLED on {short(ph['dn'])}")
        return
    t0 = time.time()
    st = None
    while time.time() - t0 < ph.get("wait", 30):
        try:
            a = _read_live(rt, ph["dn"], ["operationalState", "operOperatingMode"]) or {}
        except NetconfError:
            a = {}
        st = a.get("operationalState")
        if st == "ENABLED":
            job.done(ph["key"], f"Link up on {rid(ph['dn'])} ({a.get('operOperatingMode') or 'up'})")
            return
        job.info(ph["key"], f"operationalState {st or 'unknown'} · waiting…")
        time.sleep(3)
    raise RuntimeError(f"no link on {rid(ph['dn'])} (operationalState {st}): connect the cable / SFP and the switch port, "
                       "then run the task again. Nothing that carries traffic was moved (the new port stays; undo removes it).")


def _wait_reach(rt, job, ph: dict, dry: bool) -> None:
    ip = ph.get("ip")
    if dry:
        job.done(ph["key"], f"Rehearsal: would check that this manager reaches {ip} (TCP 830 / 22 / 443) for up to {ph.get('wait', 45)} s")
        return
    t0 = time.time()
    last = ""
    while time.time() - t0 < ph.get("wait", 45):
        ok, why = probe(ip)
        if ok:
            job.done(ph["key"], f"{ip}: {why}")
            return
        last = why
        job.info(ph["key"], f"{ip}: {why} · retrying…")
        time.sleep(4)
    raise RuntimeError(f"this manager cannot reach the new management address {ip} ({last}). Management was NOT moved: "
                       "check that the switch carries the VLAN to the port and the gateway / routes towards this manager.")


def _do_action(rt, job, ph: dict, user: str | None, rs: RunState, dry: bool) -> None:
    node = rt.node
    if dry:
        xml = bk.action_xml(node, ph["dn"], ph["action"], ph["params"])
        rs.recorded.append({"phase": ph["key"], "title": ph["title"], "xml": xml})
        job.done(ph["key"], f"Rehearsal: {ph['action']} action XML generated and recorded, not sent")
        return
    r = node.action(ph["dn"], ph["action"], ph["params"], user)
    rs.journal.append({"jid": r["journal"], "phase": ph["key"], "role": "action", "ok": True})
    if ph.get("reverse"):
        rs.actions.append(ph["reverse"])
    job.done(ph["key"], f"{ph['action']} done · journal #{r['journal']}")


def _do_fixup(rt, job, ph: dict, user: str | None, comment: str, rs: RunState, dry: bool) -> None:
    if dry:
        pv = rt.node.preview([{"op": "set", "dn": ph["dn"], "attrs": ph["attrs"]}])
        rs.recorded.append({"phase": ph["key"], "title": ph["title"], "xml": pv["xml"]})
        job.done(ph["key"], "Rehearsal: read back after the action; set only if the node did not update it")
        return
    cur = _read_live(rt, ph["dn"], list(ph["attrs"])) or {}
    todo = {k: v for k, v in ph["attrs"].items() if not _same(cur.get(k), v)}
    if not todo:
        job.done(ph["key"], "The node already set it: nothing to do")
        return
    _apply_edit(rt, job, ph, [{"op": "set", "dn": ph["dn"], "attrs": todo}], user, comment, rs, False)


def _verify(rt, job, items: list[dict], dry: bool, host: str | None, connection: bool) -> None:
    if dry:
        lines = []
        for it in items:
            if it.get("exists") is False:
                lines.append(f"{short(it['dn'])} is gone")
            else:
                lines.append(f"{short(it['dn'])}: " + (", ".join(f"{k}={_fmt(x)}" for k, x in (it.get("attrs") or {}).items()) or "exists"))
        job.done("verify", "Rehearsal: would read back and expect " + "; ".join(lines[:6]) + ("…" if len(lines) > 6 else ""))
        return
    tries = 18 if connection else 4
    last_err: Exception | None = None
    for n in range(tries):
        try:
            bad = []
            for it in items:
                cur = _read_live(rt, it["dn"], list((it.get("attrs") or {}).keys()) or None, host)
                if it.get("exists") is False:
                    if cur is not None:
                        bad.append(f"{short(it['dn'])} still exists")
                    continue
                if cur is None:
                    bad.append(f"{short(it['dn'])} does not exist")
                    continue
                for k, want in (it.get("attrs") or {}).items():
                    if not _matches(cur.get(k), want):
                        bad.append(f"{short(it['dn'])}.{k} is {_fmt(cur.get(k))}, expected {_fmt(want)}")
            if bad:
                if n < tries - 1:
                    job.info("verify", f"not as planned yet ({bad[0][:100]}) · re-reading, attempt {n + 2}/{tries}")
                    time.sleep(5)
                    continue
                raise RuntimeError("verification found differences: " + "; ".join(bad))
            job.done("verify", f"{len(items)} check(s) read back from the node" + (f" at {host}" if host else "") + ": all as planned")
            return
        except RuntimeError:
            raise
        except Exception as e:
            last_err = e
            job.info("verify", f"waiting for the node{(' at ' + host) if host else ''} ({str(e)[:100]}) · attempt {n + 1}/{tries}")
            time.sleep(10)
    raise RuntimeError(f"cannot read the node back{(' at ' + host) if host else ''}: {last_err}")


def _set_device_host(rt, host: str) -> str:
    from .devices import _check_host
    m = manager()
    dev = m.get(rt.id)
    old = dev["host"]
    dev["host"] = _check_host(host)
    m.save()

    def later():
        time.sleep(3)
        try:
            rt.restart_node()
        except Exception as e:
            log.warning("reconnect after the address change failed: %s", e)
    threading.Thread(target=later, daemon=True, name=f"task-reconnect-{rt.id}").start()
    return old


def _save_run(rec: dict) -> None:
    try:
        runs = db.kv_get(RUNS_KEY, []) or []
        runs = [rec] + [r for r in runs if r.get("id") != rec["id"]]
        db.kv_set(RUNS_KEY, runs[:120])
    except Exception as e:
        log.debug("cannot store the task run: %s", e)


def _run_steps(plan: dict) -> list[tuple[str, str]]:
    steps = [("precheck", "Pre-checks"),
             ("backup", "Backup" if plan.get("skip_backup") else f"Back up the node: {plan['backup']['name']}")] + VAULT_STEPS
    steps += [(ph["key"], ph["title"]) for ph in plan["phases"]]
    steps.append(("verify", "Verify the result on the node"))
    if plan["post"].get("device_host"):
        steps.append(("device", f"Update this device's address to {plan['post']['device_host']}"))
    return steps


VAULT_STEPS = [("export", "Node exports the backup over SFTP"), ("files", "Files arrive in the vault"),
               ("record", "Hash (sha256) and record in the vault")]


def _pre_checks(rt, job, dry: bool, allow_autodelete: bool, extra: list[str] | None = None, backup: bool = True) -> dict:
    node = rt.node
    node.get_mo(ME, attrs=["managedElementId"], children=False)
    notes = ["the node answers", "no other backup / restore / task job"] + (extra or [])
    st = bk.brm_state(node)
    block, autodel = bk._room_problem(st)
    busy = bk.node_busy(st)
    if busy:
        raise RuntimeError(f"the node is busy with a backup action: {busy}")
    if not backup:   # the run takes no backup (Plan.skip_backup): the room for one does not matter
        job.done("precheck", ", ".join(notes))
        return st
    if block and not bk._dry_lock():
        raise RuntimeError(block)
    if autodel and not allow_autodelete and not bk._dry_lock() and not dry:
        raise RuntimeError(autodel + " Confirm that in the review step.")
    notes.append("room for a backup" if not autodel else "room for a backup (the node deletes its oldest manual backup)")
    job.done("precheck", ", ".join(notes))
    return st


def _take_backup(rt, job, st: dict, name: str, label: str, dry: bool, user: str | None, rs: RunState, run: dict) -> None:
    if dry:
        rs.recorded.append({"phase": "backup", "title": "createBackup",
                            "xml": bk.action_xml(rt.node, st["manager"]["dn"], "createBackup", {"name": name})})
        job.done("backup", f"Rehearsal: would create backup '{name}' ({label}); not created")
        job.done("export", "Rehearsal: would export it to this manager's vault over SFTP")
        job.done("files", "Rehearsal: would wait for the files")
        job.done("record", "Rehearsal: would record them with their sha256")
    elif rt.node.sim is not None:
        job.skip("backup", "Simulation mode: the run changes an in-memory copy only, so no backup was created")
        for k, _ in VAULT_STEPS:
            job.skip(k, "Simulation mode: nothing to export")
    elif bk._dry_lock():
        job.skip("backup", "Dry-run lock is active on this manager (test mode): no backup was created")
        for k, _ in VAULT_STEPS:
            job.skip(k, "Dry-run lock is active: nothing to export")
    else:
        b = bk.create_on_node(rt, job, name, user, step="backup", label=f"Back up the node: {name}")
        bk._registry_add(name, "task", b)
        run["backup"] = {"name": name, "id": b["id"]}
        e = bk.export_to_vault(rt, job, b, "task", user, note=label, prefix="")
        run["vault"] = e["id"]


# Phase handlers: a phase (usually kind "action") whose "handler" names an entry here is run by that function instead
# of the generic one: handler(rt, job, ph, user, rs, dry). It reports on job step ph["key"] (job.info / job.done),
# journals what it sends in rs.journal (role "action": shown on the result, never undone), records the XML in
# rs.recorded when dry, and raises to stop the run. For long node operations: invoke, poll a progress attribute with
# a timeout, survive a lost connection (tasks_swup.py, the software upgrade). Task modules register their own.
PHASE_HANDLERS: dict[str, Any] = {}


def start_run(rt, tid: str, target: str | None, values: dict, dry: bool, user: str | None, *, signature: str | None,
              confirm: str | None, allow_autodelete: bool) -> dict:
    p0, c0 = build_plan(rt, tid, target, values)
    if p0.errors:
        raise ValueError("; ".join(e["text"] for e in p0.errors))
    plan = p0.to_dict()
    task = p0.task
    plan["backup"] = {"name": _backup_name(task), "label": f"Before task: {task.title}"}
    if not dry and plan["confirm_text"] and (confirm or "").strip() != plan["confirm_text"]:
        raise ValueError(f"type {plan['confirm_text']} to confirm this "
                         + ("connection-affecting change" if plan["connection"] else "change"))
    use_confirmed = plan["connection"] and confirmed_commit(c0)["supported"]
    rs = RunState()
    run: dict[str, Any] = {"id": None, "task": tid, "title": task.title, "target": target, "values": values, "dry": dry,
                           "user": user, "summary": plan["summary"], "disruption": plan["disruption"],
                           "started": time.time(), "state": "running", "backup": None, "vault": None, "journal": [],
                           "error": None, "diff": plan["diff"], "connection": plan["connection"], "post": plan["post"],
                           "no_backup": plan["skip_backup"]}

    def fn(job):
        job.begin("precheck", "Pre-checks")
        p1, _ = build_plan(rt, tid, target, values)
        if p1.errors:
            raise RuntimeError("the plan is no longer valid: " + "; ".join(e["text"] for e in p1.errors))
        if signature and p1.signature() != signature:
            if p1.signature().split("-")[0] == signature.split("-")[0]:
                now = "; ".join(f"{f['name']} ({f['key']}): licence {str(f.get('licence')).lower()}, feature "
                                f"{str(f.get('feature')).lower()}" for f in p1.features)
                raise RuntimeError(f"the licence or feature state changed since you reviewed this plan ({now}): review it again")
            raise RuntimeError("the node changed since you reviewed this plan (values or topology differ): review it again")
        st = _pre_checks(rt, job, dry, allow_autodelete, ["the node still has the reviewed values"],
                         backup=not plan["skip_backup"])
        if plan["skip_backup"]:
            job.skip("backup", f"No backup: {plan['skip_backup']}")
            for k, _ in VAULT_STEPS:
                job.skip(k, "No backup to export")
        else:
            _take_backup(rt, job, st, plan["backup"]["name"], plan["backup"]["label"], dry, user, rs, run)
        comment = f"Task '{task.title}'" + (f" on {short(target)}" if target else "") + f" (run {job.id})"
        locks_done: list[str] = []
        failed: Exception | None = None
        for ph in plan["phases"]:
            if failed and not ph.get("always"):
                job.skip(ph["key"], "not run: an earlier step failed")
                continue
            if ph.get("always") and ph["role"] == "restore" and not locks_done and not dry:
                job.skip(ph["key"], "nothing was locked")
                continue
            try:
                job.begin(ph["key"], ph["title"])
                if ph.get("handler"):
                    PHASE_HANDLERS[ph["handler"]](rt, job, ph, user, rs, dry)
                elif ph["kind"] == "edit":
                    if ph.get("cut") and use_confirmed and not dry:
                        _apply_confirmed(rt, job, ph, ph["changes"], user, comment, rs, plan["post"].get("verify_host"))
                    else:
                        _apply_edit(rt, job, ph, ph["changes"], user, f"{comment}: {ph['title']}", rs, dry, cut=bool(ph.get("cut")))
                    if ph["role"] == "lock":
                        locks_done.append(ph["key"])
                elif ph["kind"] == "action":
                    _do_action(rt, job, ph, user, rs, dry)
                elif ph["kind"] == "fixup":
                    _do_fixup(rt, job, ph, user, comment, rs, dry)
                elif ph["kind"] == "check":
                    (_wait_link if ph.get("check") == "link" else _wait_reach)(rt, job, ph, dry)
            except Exception as e:
                job.done(ph["key"], str(e)[:400], "failed")
                failed = failed or e
        run["journal"] = rs.journal
        if failed:
            raise failed
        job.begin("verify", "Verify the result on the node")
        host = plan["post"].get("verify_host")
        _verify(rt, job, plan["verify"], dry, host if host and host != rt.settings.node.host else None, plan["connection"])
        for jid in rs.noreply:
            db.execute("UPDATE journal SET ok=1, error=NULL, result=? WHERE id=?",
                       ("(no reply: the session dropped when management moved; the change was verified on the node afterwards)", jid))
            for j in rs.journal:
                if j["jid"] == jid:
                    j["ok"] = True
        if plan["post"].get("device_host"):
            job.begin("device", f"Update this device's address to {plan['post']['device_host']}")
            if dry:
                job.done("device", f"Rehearsal: would change the device address from {rt.settings.node.host} to "
                                   f"{plan['post']['device_host']} and reconnect")
            else:
                old = _set_device_host(rt, plan["post"]["device_host"])
                job.done("device", f"{old} → {plan['post']['device_host']}: reconnecting")
        return {"dry": dry, "journal": rs.journal, "recorded": rs.recorded, "backup": run["backup"], "vault": run["vault"],
                "summary": plan["summary"]}

    def on_end(job):
        # undoable: what start_undo can reverse, i.e. journaled edits, or actions with a reverse action
        run.update(id=job.id, state=job.state, finished=job.finished, error=job.error, journal=rs.journal,
                   reverse_actions=rs.actions, recorded=rs.recorded if dry else None,
                   undoable=(not dry) and (any(j["ok"] and j["role"] not in ("lock", "restore", "action") for j in rs.journal)
                                           or bool(rs.actions)))
        _save_run(run)

    job = bk.start_job(rt, "task", ("Rehearsal: " if dry else "Task: ") + task.title, user, _run_steps(plan), fn, on_end=on_end)
    run["id"] = job.id
    _save_run(run)
    return {"job": job.to_dict(), "run": run}


def _reverse_changes(node, jid: int) -> list[dict]:
    """The changes Node.undo would send for journal entry jid (for rehearsals)."""
    j = db.one("SELECT * FROM journal WHERE id=?", (jid,))
    if not j or j["kind"] != "edit" or not j["ok"]:
        raise ValueError(f"journal #{jid} cannot be undone")
    req = json.loads(j["request"] or "[]")
    before = json.loads(j["before"] or "[]")
    rev = []
    for ch, b in reversed(list(zip(req, before))):
        if ch["op"] == "set":
            rev.append({"op": "set", "dn": ch["dn"], "attrs": b["attrs"]})
        elif ch["op"] == "create":
            rev.append({"op": "delete", "dn": ch["dn"]})
        elif ch["op"] == "delete":
            q = node.codec.class_of(ch["dn"])
            attrs = {}
            for k, v in (b.get("attrs") or {}).items():
                a = node.mom.attr(q, k)
                if a and not a.get("readOnly") and not a.get("key") and v not in (None, []):
                    attrs[k] = v
            rev.append({"op": "create", "dn": ch["dn"], "attrs": attrs})
    return rev


def start_undo(rt, rec: dict, dry: bool, user: str | None) -> dict:
    """Reverse a task run: lock what it locked, undo its journaled edits and actions newest first, restore, verify."""
    node = rt.node
    jids = [j["jid"] for j in rec.get("journal") or [] if j.get("ok") and j.get("role") not in ("lock", "restore", "action")]
    acts = list(reversed(rec.get("reverse_actions") or []))
    if not jids and not acts:
        raise ValueError("this run changed nothing that can be undone")
    for jid in jids:
        _reverse_changes(node, jid)   # raises if an entry cannot be undone
    c = Ctx(rt)
    locks = []
    lock_dns = set()
    for j in rec.get("journal") or []:
        if j.get("role") == "lock":
            row = db.one("SELECT request FROM journal WHERE id=?", (j["jid"],)) or {}
            lock_dns |= {x["dn"] for x in json.loads(row.get("request") or "[]")}
    for dn in sorted(lock_dns):
        cur = c.read(dn).get("administrativeState")
        if cur and cur != "LOCKED":
            locks.append((dn, cur))
    name = f"EEM_PRE_UNDO_{time.strftime('%Y%m%d-%H%M%S')}"
    steps = [("precheck", "Pre-checks"), ("backup", f"Back up the node: {name}")] + VAULT_STEPS
    if locks:
        steps.append(("lock", "Lock " + ", ".join(short(d) for d, _ in locks)))
    steps += [(f"undo-{j}", f"Undo journal #{j}") for j in reversed(jids)]
    steps += [(f"rev-{i}", f"Run {a['action']} on {short(a['dn'])} with the old values") for i, a in enumerate(acts)]
    if locks:
        steps.append(("restore", "Put back the previous state"))
    steps.append(("verify", "Verify the old values are back"))
    expect = []
    # The undo restores each MO's state from before the run, so the first operation on a DN decides what to expect:
    # created first -> gone (and no old values on it or under it); deleted first (maybe re-created later) -> exists,
    # with no old values from the re-created copy.
    first: dict[str, str] = {}
    for d in rec.get("diff") or []:
        first.setdefault(d["dn"], d["op"])
    made = [dn for dn, op in first.items() if op == "create"]
    seen: set[str] = set()
    for d in rec.get("diff") or []:
        if d["op"] in ("set", "action") and (first[d["dn"]] in ("create", "delete")
                                             or any(d["dn"] == m or d["dn"].startswith(m + ",") for m in made)):
            continue
        if d["op"] in ("create", "delete"):
            if d["dn"] not in seen:
                seen.add(d["dn"])
                expect.append({"dn": d["dn"], "exists": first[d["dn"]] != "create"})
            continue
        if d["op"] in ("set", "action"):
            attrs = {a["name"]: a["old"] for a in d["attrs"]}
            if d["op"] == "action":
                attrs = {("earfcndl" if rcls(d["dn"]) == "EUtranCellFDD" else "earfcn") if k == "earfcn" else k: x for k, x in attrs.items()}
            expect.append({"dn": d["dn"], "attrs": attrs})
    undo_rec: dict[str, Any] = {"id": None, "task": rec["task"], "title": f"Undo: {rec['title']}", "target": rec.get("target"),
                                "dry": dry, "user": user, "summary": f"Undo of run {rec['id']}", "started": time.time(),
                                "state": "running", "undo_of": rec["id"], "journal": [], "diff": [], "backup": None, "vault": None}

    def fn(job):
        job.begin("precheck", "Pre-checks")
        st = _pre_checks(rt, job, dry, True)
        rs = RunState()
        _take_backup(rt, job, st, name, f"Before undo of: {rec['title']}", dry, user, rs, undo_rec)
        comment = f"Undo of task run {rec['id']}"
        if locks:
            job.begin("lock")
            _apply_edit(rt, job, {"key": "lock", "title": "Lock", "role": "lock"},
                        [{"op": "set", "dn": d, "attrs": {"administrativeState": "LOCKED"}} for d, _ in locks], user,
                        f"{comment}: lock", rs, dry)
        err: Exception | None = None
        try:
            for jid in reversed(jids):
                job.begin(f"undo-{jid}")
                if dry:
                    pv = node.preview(_reverse_changes(node, jid))
                    rs.recorded.append({"phase": f"undo-{jid}", "title": f"Undo journal #{jid}", "xml": pv["xml"]})
                    job.done(f"undo-{jid}", "Rehearsal: reverse edit-config generated and recorded, not sent")
                else:
                    r = node.undo(jid, user)
                    rs.journal.append({"jid": r["journal"], "phase": f"undo-{jid}", "role": "main", "ok": True})
                    job.done(f"undo-{jid}", f"Undone · journal #{r['journal']}")
            for i, a in enumerate(acts):
                job.begin(f"rev-{i}")
                _do_action(rt, job, {"key": f"rev-{i}", "title": a["action"], **a}, user, rs, dry)
        except Exception as e:
            err = e
        if locks:
            job.begin("restore")
            _apply_edit(rt, job, {"key": "restore", "title": "Restore", "role": "restore"},
                        [{"op": "set", "dn": d, "attrs": {"administrativeState": s}} for d, s in locks], user,
                        f"{comment}: restore", rs, dry)
        undo_rec["journal"] = rs.journal
        undo_rec["recorded"] = rs.recorded if dry else None
        if err:
            raise err
        job.begin("verify")
        _verify(rt, job, expect, dry, None, bool(rec.get("connection")))
        return {"dry": dry, "journal": rs.journal, "recorded": rs.recorded}

    def on_end(job):
        undo_rec.update(id=job.id, state=job.state, finished=job.finished, error=job.error)
        _save_run(undo_rec)
        if job.state == "done" and not dry:
            rec["undone_by"] = job.id
            rec["undoable"] = False
            _save_run(rec)

    job = bk.start_job(rt, "task", ("Rehearsal: undo " if dry else "Undo: ") + rec["title"], user, steps, fn, on_end=on_end)
    undo_rec["id"] = job.id
    _save_run(undo_rec)
    return {"job": job.to_dict(), "run": undo_rec}


# ======================================================================= routes
def guard(fn):
    import functools

    @functools.wraps(fn)
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except HTTPException:
            raise
        except bk.Busy as e:
            return JSONResponse({"error": str(e)}, status_code=409)
        except NetconfError as e:
            return JSONResponse({"error": str(e), "details": bk._jsonable(e.details)}, status_code=400)
        except (ValueError, KeyError) as e:
            return JSONResponse({"error": str(e)}, status_code=400)
        except Exception as e:  # pragma: no cover
            log.exception("tasks API error")
            return JSONResponse({"error": str(e)}, status_code=500)
    return wrapper


def RT(request: Request):
    return request.state.rt


def _runs() -> list[dict]:
    """Stored runs, with 'undoable' cleared for runs whose edits were undone elsewhere (e.g. the Journal page)."""
    runs = db.kv_get(RUNS_KEY, []) or []
    jids = {j["jid"] for r in runs if r.get("undoable") for j in r.get("journal") or [] if j.get("ok")}
    if jids:
        qs = ",".join("?" * len(jids))
        undone = {row["undo_of"] for row in db.query(f"SELECT undo_of FROM journal WHERE ok=1 AND undo_of IN ({qs})", tuple(jids))}
        for r in runs:
            mine = [j["jid"] for j in r.get("journal") or [] if j.get("ok") and j.get("role") not in ("lock", "restore", "action")]
            if r.get("undoable") and mine and all(j in undone for j in mine):
                r["undoable"], r["undone_by"] = False, r.get("undone_by") or "journal"
    return runs


@router.get("")
@guard
def catalog(request: Request):
    rt = RT(request)
    c = Ctx(rt, live=False)
    items = []
    for t in TASKS.values():
        try:
            why = t.applicable(c)
        except Exception as e:
            why = f"cannot check: {e}"
        items.append({**t.meta(), "applicable": why is None, "why": why})
    order = {k: i for i, k in enumerate(CATEGORIES)}
    items.sort(key=lambda x: (order.get(x["category"], 99), not x["headline"], not x["applicable"]))
    return {"tasks": items, "categories": CATEGORIES, "dry_lock": bk._dry_lock(), "confirmed_commit": confirmed_commit(c),
            "runs": _runs()[:40], "index_ts": c.index_ts}


@router.get("/runs")
@guard
def runs_list(request: Request):
    return {"runs": _runs()}


def _run_rec(run_id: str) -> dict:
    rec = next((r for r in _runs() if r.get("id") == run_id), None)
    if not rec:
        raise HTTPException(404, "no such task run")
    return rec


@router.get("/runs/{run_id}")
@guard
def run_get(request: Request, run_id: str):
    rec = _run_rec(run_id)
    with bk._jobs_lock:
        j = bk._jobs.get(run_id)
    job = j.to_dict() if j and j.rt.id == RT(request).id else next(
        (h for h in (db.kv_get("backups.jobs", []) or []) if h.get("id") == run_id), None)
    return {"run": rec, "job": job}


class UndoBody(BaseModel):
    dry: bool = False


@router.post("/runs/{run_id}/undo")
@guard
def run_undo(request: Request, run_id: str, body: UndoBody):
    rec = _run_rec(run_id)
    if rec.get("dry"):
        raise ValueError("a rehearsal changed nothing")
    if rec.get("undone_by"):
        raise ValueError("this run was already undone")
    return start_undo(RT(request), rec, body.dry, current_user(request))


@router.get("/{tid}/form")
@guard
def form(request: Request, tid: str, target: str | None = None):
    rt = RT(request)
    task = _task(tid)
    c = Ctx(rt, live=True)
    why = task.applicable(c)
    out: dict[str, Any] = {"task": {**task.meta(), "applicable": why is None, "why": why}, "target": None, "targets": None,
                           "fields": [], "groups": None, "intro": [], "dry_lock": bk._dry_lock(), "mgmt_host": rt.settings.node.host}
    if why:
        return out
    if task.target_label is not None:
        out["targets"] = {"label": task.target_label, "help": task.target_help, "options": task.targets(c)}
        if not target:
            return out
        target = _check_target(task, c, target)
    for dn in task.live(c, target):
        if dn:
            c.read(dn)
    out["target"] = target
    out["fields"] = task.fields(c, target)
    out["groups"] = task.groups(c, target)
    out["intro"] = task.intro(c, target)
    out["concept"] = task.concept(c, target)
    out["stale"] = sorted(set(c.stale))
    return out


class PlanBody(BaseModel):
    target: str | None = None
    values: dict[str, Any] = {}


@router.post("/{tid}/plan")
@guard
def plan_ep(request: Request, tid: str, body: PlanBody):
    return plan_response(RT(request), tid, body.target, body.values)


class RunBody(PlanBody):
    dry: bool = True
    signature: str | None = None
    confirm: str | None = None
    allow_autodelete: bool = False


@router.post("/{tid}/run")
@guard
def run_ep(request: Request, tid: str, body: RunBody):
    return start_run(RT(request), tid, body.target, body.values, body.dry, current_user(request), signature=body.signature,
                     confirm=body.confirm, allow_autodelete=body.allow_autodelete)


# the radio network tasks (carrier aggregation, EN-DC, X2 neighbours, modulation) register themselves into TASKS
from . import tasks_ran  # noqa: E402,F401
# NR (5G): cell settings, core / neighbours, and site lifecycle (add, move, remove)
from . import tasks_nr_cell, tasks_nr_net, tasks_nr_site  # noqa: E402,F401
# software upgrade of the node (SwM: create, prepare, verify, activate with restart, confirm)
from . import tasks_swup  # noqa: E402,F401
