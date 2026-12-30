"""Fast lab config — one-shot BBU provisioning.

Ask for the few things that change between labs (TN port, node IP, MME, TAC, and per-radio
PCI / EARFCN) and stage ONE reviewable changeset that brings the whole baseband up:
transport + node IP, S1/MME, and every detected radio's cell(s) at their best settings
(256QAM, low lab power, the widest bandwidth the band allows), optionally wiring carrier
aggregation. Nothing is applied here — the changeset is staged for review and commit.

Everything is model-driven from the live node and from a general band reference table
(BAND_REF, below) so it works for *any* radio the user plugs in, not just this lab's two.

Confirmed on BBU5216 (RadioNode 20.Q4, Lrat MOM):
  * node IP  -> AddressIPv4 under Router/InterfaceIPv4 (encapsulation chain to the TN EthernetPort)
  * S1       -> SctpEndpoint (localIpAddress = that AddressIPv4), referenced by ENodeBFunction
  * MME IP   -> TermPointToMme.ipAddress1
  * PCI      -> physicalLayerCellIdGroup (pci//3, 0..167) + physicalLayerSubCellId (pci%3, 0..2)
                [physicalLayerCellId is read-only / derived]
  * TAC      -> tac on the cell (0..65535)
  * EARFCN   -> earfcn (TDD) / earfcndl + earfcnul (FDD)   [restricted: cell must be LOCKED to change]
  * bandwidth-> channelBandwidth (TDD) / dlChannelBandwidth + ulChannelBandwidth (FDD), in kHz
  * 256QAM   -> dl256QamEnabled + ul256qamEnabled + ul64qamEnabled (bools on the cell)
  * power    -> SectorCarrier.configuredMaxTxPower (mW), capped by SectorEquipmentFunction.availableHwOutputPower
  * radio->cell chain: SectorEquipmentFunction (band) -> SectorCarrier (reservedBy) -> EUtranCell{FDD,TDD}
"""
from __future__ import annotations

import ipaddress
import re
from typing import Any

from fastapi import APIRouter, Depends, Request

from . import diag, hardware, scell
from .devices import device_ctx
from .tasks import LTE_BANDS, lte_band, lte_ul_for

router = APIRouter(prefix="/api/fastconfig", dependencies=[Depends(device_ctx)])

ENB = "ManagedElement=1,ENodeBFunction=1"
TRANSPORT = "ManagedElement=1,Transport=1"
EQUIP = "ManagedElement=1,Equipment=1"

# ============================================================ band reference table
# The 3GPP channel bandwidths (MHz) and the kHz value each maps to in the Lrat MOM.
BANDWIDTHS_KHZ = {1.4: 1400, 3: 3000, 5: 5000, 10: 10000, 15: 15000, 20: 20000}

# Per-band single-carrier channel-bandwidth ceiling (MHz) for LTE. 20 MHz is the LTE max
# on this platform (anything wider is carrier aggregation or NR). Narrow bands are capped
# by the paired spectrum they occupy.
_MAX_BW_MHZ = {
    1: 20, 2: 20, 3: 20, 4: 20, 5: 10, 7: 20, 8: 10, 12: 10, 13: 10, 14: 10,
    17: 10, 18: 15, 19: 15, 20: 20, 25: 20, 26: 15, 28: 20, 30: 10, 66: 20, 71: 20,
    34: 15, 38: 20, 39: 20, 40: 20, 41: 20, 42: 20, 43: 20, 46: 20, 48: 20,
}
# TDD special-subframe config that pairs with subframeAssignment 2 (a common DL-heavy lab default).
_TDD_SA = 2
_TDD_SSP = 7


def _bw_list(max_mhz: float, tdd: bool) -> list[float]:
    """Channel bandwidths a band allows, widest last. TDD has no 1.4/3 MHz."""
    allowed = (5, 10, 15, 20) if tdd else (1.4, 3, 5, 10, 15, 20)
    return [b for b in allowed if b <= max_mhz]


def _band_entry(band: int) -> dict:
    f, off, last, fu, ou = LTE_BANDS[band]
    tdd = ou is None
    center = off + (last - off) // 2          # reproduces the usual lab defaults (B2->900, B48->55990)
    max_bw = _MAX_BW_MHZ.get(band, 20)
    e: dict[str, Any] = {
        "band": band,
        "duplex": "TDD" if tdd else "FDD",
        "name": f"B{band} ({'TDD' if tdd else 'FDD'} {int(f)} MHz)",
        "dlEarfcnRange": [off, last],
        "ulEarfcnRange": None if tdd else [fu, fu + (last - off)],
        "defaultEarfcn": center,
        "bandwidthsMHz": _bw_list(max_bw, tdd),
        "maxBwMHz": max_bw,
        "qam256Dl": True,       # recommend; actual enable is gated on the live dl256QamStatus
        "qam256Ul": True,
        "cellsPerRadioTypical": 1,   # one cell per sector-carrier; multi-carrier radios host more (see detection)
    }
    if tdd:
        e["subframeAssignment"] = _TDD_SA
        e["specialSubframePattern"] = _TDD_SSP
    return e


BAND_REF: dict[int, dict] = {b: _band_entry(b) for b in sorted(LTE_BANDS)}


def band_ref_table() -> list[dict]:
    return [BAND_REF[b] for b in sorted(BAND_REF)]


# ============================================================ small helpers
def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _id(dn: str) -> str:
    return dn.rsplit("=", 1)[-1]


def _read(node: Any, dn: str) -> dict:
    try:
        m = node.get_mo(dn, children=False)
        return diag.attr_of(m) if m else {}
    except Exception:
        return {}


def _find(mos: dict, cls: str, under: str | None = None) -> list[str]:
    return sorted(d for d in mos if _simple(d) == cls and (under is None or d.startswith(under + ",")))


def _one(mos: dict, cls: str, under: str | None = None) -> str | None:
    f = _find(mos, cls, under)
    return f[0] if f else None


def _eth_by_tn(node, mos) -> dict[str, dict]:
    """Map each TN id -> its EthernetPort info (if one is configured)."""
    out: dict[str, dict] = {}
    for ep in _find(mos, "EthernetPort"):
        a = _read(node, ep)
        enc = a.get("encapsulation") or ""
        tnid = enc.rsplit("TnPort=", 1)[-1] if "TnPort=" in enc else _id(ep)
        out[tnid] = {"dn": ep, "administrativeState": a.get("administrativeState"),
                     "operationalState": a.get("operationalState")}
    return out


def _tn_ports(rt, node, mos) -> list[dict]:
    """Every PHYSICAL TN port of the baseband (from the hardware inventory), each annotated with
    its EthernetPort state when one is configured — so the wizard shows them all, configured or not."""
    eps = _eth_by_tn(node, mos)
    out: list[dict] = []
    seen: set[str] = set()
    try:
        items = [it for it in (hardware.snapshot(rt).get("items") or []) if it.get("kind") == "tn-port"]
    except Exception:
        items = []
    for it in items:
        tnid = it.get("label") or it.get("name")
        if not tnid or tnid in seen:
            continue
        seen.add(tnid)
        ep = eps.get(tnid, {})
        st = it.get("state") or {}
        out.append({"id": tnid, "ethernetPort": ep.get("dn"), "configured": bool(ep.get("dn")),
                    "link": st.get("link"), "enabled": st.get("enabled"), "speed": st.get("speed"),
                    "administrativeState": ep.get("administrativeState"), "operationalState": ep.get("operationalState")})
    for tnid, ep in eps.items():          # any configured port the inventory didn't list
        if tnid not in seen:
            out.append({"id": tnid, "ethernetPort": ep["dn"], "configured": True, "link": None,
                        "enabled": ep.get("operationalState") == "ENABLED", "speed": None,
                        "administrativeState": ep.get("administrativeState"), "operationalState": ep.get("operationalState")})
    out.sort(key=lambda x: x["id"])
    return out


def _bands_of_sef(a: dict) -> list[int]:
    """Supported LTE bands of a SectorEquipmentFunction, 'full on all' first."""
    full, partial = [], []
    for s in a.get("eUtranFqBands") or []:
        m = re.search(r"Band\s*(\d+)\s*:\s*(\w+)", str(s))
        if not m:
            continue
        b = int(m.group(1))
        (full if m.group(2).lower().startswith("full") else partial).append(b)
    return full + [b for b in partial if b not in full]


def _dl_earfcn(a: dict) -> int | None:
    for k in ("earfcndl", "earfcn"):
        v = a.get(k)
        if v is not None:
            try:
                return int(v)
            except Exception:
                pass
    return None


def _nearest_bw(mhz: float, allowed: list[float]) -> float:
    return min(allowed, key=lambda b: abs(b - mhz)) if allowed else mhz


# ============================================================ radio / cell detection
def _detect(node: Any, mos: dict) -> list[dict]:
    """Every detected radio (SectorEquipmentFunction) with the cell(s) it backs and the band's
    recommended settings. A radio with several SectorCarriers hosts several cells (one row each)."""
    sef_dns = _find(mos, "SectorEquipmentFunction")
    # map SectorCarrier -> cell (via reservedBy) and -> SEF (via sectorFunctionRef)
    sc_cell: dict[str, str] = {}
    sc_sef: dict[str, str] = {}
    for sc in _find(mos, "SectorCarrier"):
        a = _read(node, sc)
        sc_sef[sc] = a.get("sectorFunctionRef") or ""
        for rb in a.get("reservedBy") or []:
            if _simple(rb) in ("EUtranCellFDD", "EUtranCellTDD"):
                sc_cell[sc] = rb

    radios: list[dict] = []
    for sef in sef_dns:
        sa = _read(node, sef)
        carriers = [sc for sc in sc_sef if sc_sef[sc] == sef]
        supported = _bands_of_sef(sa)
        hw_power = sa.get("availableHwOutputPower")
        cells: list[dict] = []
        for sc in carriers:
            cell = sc_cell.get(sc)
            ca = _read(node, cell) if cell else {}
            earfcn = _dl_earfcn(ca)
            bi = lte_band(earfcn) if earfcn is not None else None
            band = bi[0] if bi else (supported[0] if supported else None)
            ref = BAND_REF.get(band) if band else None
            tdd = (ref or {}).get("duplex") == "TDD"
            cur_bw = ca.get("channelBandwidth") if tdd else ca.get("dlChannelBandwidth")
            cur_pci = None
            if ca.get("physicalLayerCellIdGroup") is not None:
                cur_pci = int(ca["physicalLayerCellIdGroup"]) * 3 + int(ca.get("physicalLayerSubCellId") or 0)
            cells.append({
                "cell": cell, "sectorCarrier": sc, "type": _simple(cell) if cell else None,
                "band": band, "duplex": (ref or {}).get("duplex"),
                "current": {"earfcn": earfcn, "pci": cur_pci, "tac": ca.get("tac"),
                            "bwMHz": (cur_bw / 1000) if cur_bw else None,
                            "dl256QamEnabled": ca.get("dl256QamEnabled"),
                            "dl256QamStatus": ca.get("dl256QamStatus"),
                            "configuredMaxTxPower": _read(node, sc).get("configuredMaxTxPower"),
                            "administrativeState": ca.get("administrativeState")},
                "recommend": {
                    "earfcn": (ref or {}).get("defaultEarfcn") if earfcn is None else earfcn,
                    "bwMHz": (ref or {}).get("maxBwMHz"),
                    "qam256": bool((ref or {}).get("qam256Dl")),
                } if ref else None,
            })
        radios.append({
            "sef": sef, "name": sa.get("userLabel") or _id(sef),
            "supportedBands": supported,
            "availableHwOutputPowerMw": hw_power,
            "operationalState": sa.get("operationalState"),
            "cellsPerRadio": len(cells),
            "cells": cells,
        })
    return radios


# ============================================================ overview (read / prefill)
def overview(rt: Any) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    enb_dn = _one(mos, "ENodeBFunction") or ENB
    enb = _read(node, enb_dn)

    # transport: the node's own IP address and the TN (Ethernet) ports available
    addr_dn = None
    sctp = _one(mos, "SctpEndpoint")
    if sctp:
        la = _read(node, sctp).get("localIpAddress") or []
        addr_dn = la[0] if la else None
    addr_dn = addr_dn or _one(mos, "AddressIPv4")
    ip = _read(node, addr_dn).get("address") if addr_dn else None
    eth_ports = [{"dn": d, **{k: _read(node, d).get(k) for k in ("administrativeState", "operationalState", "encapsulation")}}
                 for d in _find(mos, "EthernetPort")]
    tn_ports = _tn_ports(rt, node, mos)

    mme_dn = _one(mos, "TermPointToMme")
    mme = _read(node, mme_dn) if mme_dn else {}

    radios = _detect(node, mos)
    # a sensible node-wide TAC default: whatever a cell already uses, else 1
    tac = None
    for r in radios:
        for c in r["cells"]:
            if c["current"].get("tac") is not None:
                tac = c["current"]["tac"]
                break
        if tac is not None:
            break

    return {
        "node": {"eNBId": enb.get("eNBId"), "plmn": enb.get("eNodeBPlmnId")},
        "transport": {"ip": ip, "addressDn": addr_dn, "ethernetPorts": eth_ports, "tnPorts": tn_ports,
                      "router": _one(mos, "Router")},
        "mme": {"dn": mme_dn, "ipAddress1": mme.get("ipAddress1"), "mmeName": mme.get("mmeName")},
        "sctpEndpoint": sctp,
        "radios": radios,
        "defaults": {"tac": tac if tac is not None else 1, "lowPowerMw": 100, "leaveUnlocked": True, "autoCa": len(
            [c for r in radios for c in r["cells"] if c["cell"]]) >= 2},
        "bandReference": band_ref_table(),
    }


# ============================================================ plan (build the changeset)
def _ip_ok(cidr: str) -> bool:
    try:
        ipaddress.ip_interface(cidr)
        return True
    except Exception:
        return False


def _set_if(changes: list, cur: dict, dn: str, attrs: dict) -> None:
    """Emit a `set` only for attributes whose value actually differs from the live MO."""
    diff = {k: v for k, v in attrs.items() if cur.get(k) != v}
    if diff:
        changes.append({"op": "set", "dn": dn, "attrs": diff})


def plan(rt: Any, body: dict) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    refuse: list[str] = []
    notes: list[str] = []
    changes: list[dict] = []

    ip = (body.get("ip") or "").strip()
    gateway = (body.get("gateway") or "").strip()
    mme_ip = (body.get("mme") or "").strip()
    tn_port = body.get("tnPort")
    tac = body.get("tac")
    low_power = int(body.get("lowPowerMw") or 100)
    leave_unlocked = bool(body.get("leaveUnlocked", True))
    auto_ca = bool(body.get("autoCa", False))
    radios_in = body.get("radios") or []

    # ---- validation of the node-wide inputs
    if ip and not _ip_ok(ip):
        refuse.append(f"Node IP '{ip}' is not a valid address/prefix (e.g. 10.0.2.55/24).")
    if gateway:
        try:
            ipaddress.ip_address(gateway)
        except Exception:
            refuse.append(f"Gateway '{gateway}' is not a valid IP address.")
    if mme_ip:
        try:
            ipaddress.ip_address(mme_ip)
        except Exception:
            refuse.append(f"MME IP '{mme_ip}' is not a valid IP address.")
    if tac is not None and not (0 <= int(tac) <= 65535):
        refuse.append("TAC must be 0..65535.")

    # ============================================================ 1) transport: node IP
    addr_dn = None
    sctp = _one(mos, "SctpEndpoint")
    if sctp:
        la = _read(node, sctp).get("localIpAddress") or []
        addr_dn = la[0] if la else None
    addr_dn = addr_dn or _one(mos, "AddressIPv4")
    if ip:
        if addr_dn and addr_dn in mos:
            _set_if(changes, _read(node, addr_dn), addr_dn, {"address": ip, "configurationMode": "MANUAL"})
            notes.append(f"node IP {ip} on {_simple(addr_dn)}={_id(addr_dn)}")
        else:
            refuse.append("No IPv4 address MO found to set the node IP on; create the transport chain "
                          "(Router/Interface/Address) first, then re-run.")
    # enable the chosen TN / Ethernet port (selection may be an EthernetPort DN or a bare TN id)
    if tn_port:
        eth = None
        if _simple(tn_port) == "EthernetPort" and tn_port in mos:
            eth = tn_port
        else:
            tnid = tn_port.rsplit("=", 1)[-1]
            for e in _find(mos, "EthernetPort"):
                enc = _read(node, e).get("encapsulation") or ""
                if _id(e) == tnid or enc.endswith(f"TnPort={tnid}"):
                    eth = e
                    break
        if eth and eth in mos:
            _set_if(changes, _read(node, eth), eth, {"administrativeState": "UNLOCKED"})
            notes.append(f"TN port {_id(eth)} unlocked")
        else:
            # an unconfigured physical TN port was chosen — bring it up (create TnPort + EthernetPort)
            tnid = tn_port.rsplit("=", 1)[-1]
            tp = f"{EQUIP},FieldReplaceableUnit=1,TnPort={tnid}"
            if tp not in mos:
                changes.append({"op": "create", "dn": tp, "attrs": {}})
            changes.append({"op": "create", "dn": f"{TRANSPORT},EthernetPort={tnid}",
                            "attrs": {"administrativeState": "UNLOCKED", "encapsulation": tp}})
            notes.append(f"created + enabled TN port {tnid} (its IP/VLAN chain stays as-is unless you add one)")
    # optional default route
    if gateway and not refuse:
        router_dn = _one(mos, "Router")
        if router_dn:
            rts = f"{router_dn},RouteTableIPv4Static=1"
            dst = f"{rts},Dst=default"
            nh = f"{dst},NextHop=1"
            if rts not in mos:
                changes.append({"op": "create", "dn": rts, "attrs": {}})
            if dst not in mos:
                changes.append({"op": "create", "dn": dst, "attrs": {"dst": "0.0.0.0/0"}})
            if nh in mos:
                _set_if(changes, _read(node, nh), nh, {"address": gateway})
            else:
                changes.append({"op": "create", "dn": nh, "attrs": {"address": gateway}})
            notes.append(f"default route via {gateway}")

    # ============================================================ 2) S1 / MME
    if mme_ip and not refuse:
        mme_dn = _one(mos, "TermPointToMme")
        plmn = body.get("plmn") or _read(node, _one(mos, "ENodeBFunction") or ENB).get("eNodeBPlmnId") \
            or {"mcc": 1, "mnc": 1, "mncLength": 2}
        if mme_dn and mme_dn in mos:
            _set_if(changes, _read(node, mme_dn), mme_dn, {"ipAddress1": mme_ip, "administrativeState": "UNLOCKED"})
            notes.append(f"MME {_id(mme_dn)} -> {mme_ip}")
        else:
            mme_dn = f"{ENB},TermPointToMme=1"
            changes.append({"op": "create", "dn": mme_dn, "attrs": {
                "ipAddress1": mme_ip, "administrativeState": "UNLOCKED",
                "servedPlmnListLTERelated": [plmn], "mmeGIListLTERelated": [2], "mmeCodeListLTERelated": [1]}})
            notes.append(f"created TermPointToMme -> {mme_ip}")

    # ============================================================ 3) per-radio cells, best settings
    cell_rt: dict[str, str] = {}   # cell dn -> its MO type, for the CA step
    for r in radios_in:
        cell = r.get("cell")
        if not r.get("enable", True):
            continue
        if not cell or cell not in mos:
            refuse.append(f"Cell '{cell}' not found on this node.")
            continue
        ctype = _simple(cell)
        if ctype not in ("EUtranCellFDD", "EUtranCellTDD"):
            refuse.append(f"'{cell}' is not an EUtran cell.")
            continue
        ca = _read(node, cell)
        earfcn = r.get("earfcn")
        band_i = lte_band(int(earfcn)) if earfcn is not None else None
        band = band_i[0] if band_i else None
        ref = BAND_REF.get(band) if band else None
        tdd = ctype == "EUtranCellTDD"
        cell_rt[cell] = ctype

        # per-cell validation against the band reference
        if earfcn is None:
            refuse.append(f"{ctype}={_id(cell)}: EARFCN is required.")
            continue
        if ref is None:
            refuse.append(f"{ctype}={_id(cell)}: EARFCN {earfcn} is not inside any known LTE band.")
            continue
        lo, hi = ref["dlEarfcnRange"]
        if not (lo <= int(earfcn) <= hi):
            refuse.append(f"{ctype}={_id(cell)}: EARFCN {earfcn} is outside band B{band} ({lo}..{hi}).")
            continue
        if tdd != (ref["duplex"] == "TDD"):
            refuse.append(f"{ctype}={_id(cell)}: band B{band} is {ref['duplex']} but the cell is "
                          f"{'TDD' if tdd else 'FDD'}.")
            continue
        pci = r.get("pci")
        if pci is None or not (0 <= int(pci) <= 503):
            refuse.append(f"{ctype}={_id(cell)}: PCI must be 0..503.")
            continue
        bw_mhz = _nearest_bw(float(r.get("bwMHz") or ref["maxBwMHz"]), ref["bandwidthsMHz"])
        bw_khz = BANDWIDTHS_KHZ.get(bw_mhz, int(bw_mhz * 1000))
        qam = bool(r.get("qam256", ref["qam256Dl"]))
        power = int(r.get("powerMw") or low_power)

        sc = None  # the cell's sector carrier (for power); find it via reservedBy
        for scd in _find(mos, "SectorCarrier"):
            if cell in (_read(node, scd).get("reservedBy") or []):
                sc = scd
                break
        hw_cap = None
        if sc:
            sef = _read(node, sc).get("sectorFunctionRef")
            hw_cap = _read(node, sef).get("availableHwOutputPower") if sef else None
        if hw_cap and power > hw_cap:
            notes.append(f"{ctype}={_id(cell)}: requested {power} mW capped to HW max {hw_cap} mW")
            power = int(hw_cap)

        # radio attributes to set (EARFCN is restricted -> must be done while LOCKED)
        radio_attrs: dict[str, Any] = {
            "physicalLayerCellIdGroup": int(pci) // 3,
            "physicalLayerSubCellId": int(pci) % 3,
            "ul256qamEnabled": qam, "ul64qamEnabled": True,
        }
        # DL 256QAM only where the radio reports it can do it (status is read-only, HW/licence gated)
        if qam and ca.get("dl256QamStatus") == "NOT_SUPPORTED":
            notes.append(f"{ctype}={_id(cell)}: DL 256QAM not supported by this radio — left off")
        else:
            radio_attrs["dl256QamEnabled"] = qam
        if tac is not None:
            radio_attrs["tac"] = int(tac)
        if tdd:
            radio_attrs["earfcn"] = int(earfcn)
            radio_attrs["channelBandwidth"] = bw_khz
            radio_attrs["subframeAssignment"] = ref.get("subframeAssignment", _TDD_SA)
            radio_attrs["specialSubframePattern"] = ref.get("specialSubframePattern", _TDD_SSP)
        else:
            ul = lte_ul_for(int(earfcn))
            radio_attrs["earfcndl"] = int(earfcn)
            if ul is not None:
                radio_attrs["earfcnul"] = ul
            radio_attrs["dlChannelBandwidth"] = bw_khz
            radio_attrs["ulChannelBandwidth"] = bw_khz

        # lock -> set restricted radio attrs -> (power on the sector carrier) -> unlock
        was_unlocked = ca.get("administrativeState") == "UNLOCKED"
        if was_unlocked:
            changes.append({"op": "set", "dn": cell, "attrs": {"administrativeState": "LOCKED"}})
        _set_if(changes, ca, cell, radio_attrs)
        if sc:
            _set_if(changes, _read(node, sc), sc, {"configuredMaxTxPower": power})
        if leave_unlocked:
            changes.append({"op": "set", "dn": cell, "attrs": {"administrativeState": "UNLOCKED"}})
        notes.append(f"{ctype}={_id(cell)}: B{band} EARFCN {earfcn}, {bw_mhz} MHz, PCI {pci}, "
                     f"256QAM {'on' if qam else 'off'}, {power} mW"
                     + (" (locked while changed)" if was_unlocked else ""))

    if refuse:
        return {"ok": False, "refuse": refuse, "changes": [], "notes": [], "summary": {}}

    # ============================================================ 4) carrier aggregation (best judgment)
    ca_summary = None
    if auto_ca:
        usable = [c for c in cell_rt]  # cells we just configured
        if len(usable) < 2:
            notes.append("Carrier aggregation skipped: needs at least two cells.")
        else:
            # PCell = the anchor: prefer an FDD cell (real UL), lowest DL frequency for coverage.
            def dlf(cell: str) -> int:
                a = _read(node, cell)
                return _dl_earfcn(a) or 10 ** 9
            fdd = [c for c in usable if cell_rt[c] == "EUtranCellFDD"]
            pcell = min(fdd or usable, key=dlf)
            scells = [{"dn": c, "mode": "auto"} for c in usable if c != pcell]
            caplan = scell.scell_plan(rt, {"pcell": pcell, "scells": scells, "prioritize": True})
            if caplan.get("refuse"):
                notes.append("Carrier aggregation skipped: " + " ".join(caplan["refuse"]))
            else:
                # merge CA changes that aren't already staged (de-dup by (op,dn))
                seen = {(c["op"], c["dn"]) for c in changes}
                for c in caplan.get("changes", []):
                    if (c["op"], c["dn"]) not in seen:
                        changes.append(c)
                        seen.add((c["op"], c["dn"]))
                ca_summary = {"pcell": pcell, "scells": [s["dn"] for s in scells]}
                notes.append(f"CA: PCell {_simple(pcell)}={_id(pcell)}, "
                             f"{len(scells)} SCell(s) (auto mode)")

    # ============================================================ validate + preview
    err = prev = None
    if changes:
        try:
            node.validate_changes([dict(c) for c in changes])
        except Exception as e:
            err = str(e)
        if not err:
            try:
                prev = node.preview(changes).get("moshell")
            except Exception:
                prev = None

    return {
        "ok": not err and bool(changes), "refuse": [], "validationError": err, "preview": prev,
        "changes": changes, "notes": notes,
        "summary": {"ip": ip or None, "gateway": gateway or None, "mme": mme_ip or None,
                    "tac": tac, "radios": len([r for r in radios_in if r.get("enable", True)]),
                    "ca": ca_summary, "changeCount": len(changes)},
        "comment": f"Fast lab config: {len([r for r in radios_in if r.get('enable', True)])} radio(s)"
                   + (f", IP {ip}" if ip else "") + (f", MME {mme_ip}" if mme_ip else "")
                   + (", CA" if ca_summary else ""),
    }


# ============================================================ endpoints
@router.get("")
def ep_overview(request: Request) -> dict:
    return overview(request.state.rt)


@router.get("/bands")
def ep_bands() -> dict:
    return {"bands": band_ref_table()}


@router.post("/plan")
def ep_plan(request: Request, body: dict) -> dict:
    return plan(request.state.rt, body or {})
