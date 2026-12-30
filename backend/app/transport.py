"""Transport module — virtual routers, IPv6 addressing, OSPF and SyncE, read + guided change.

Everything is model-driven from the live node and every change is returned as a reviewable changeset
(the frontend stages it and the user commits it in the drawer) — nothing here applies to the node.

Live transport model on RadioNode (confirmed):
  FRU,TnPort → EthernetPort → VlanPort → Router → InterfaceIPv4/IPv6 → AddressIPv4/IPv6
  Synchronization → SyncEthInput / Ptp / NtpFrequencySync   (telecomStandard, fixedPosition)
  Ospfv2 under Router (RtnOSPFv2); there is NO OSPFv3 in this MOM, so OSPF is IPv4-only.
"""
from __future__ import annotations

import ipaddress
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from . import diag
from .devices import device_ctx

router = APIRouter(prefix="/api/transport", dependencies=[Depends(device_ctx)])

ME = "ManagedElement=1"


def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _read(node: Any, dn: str) -> dict:
    try:
        m = node.get_mo(dn, children=False)
        return diag.attr_of(m) if m else {}
    except Exception:
        return {}


def _find(mos: dict, cls: str) -> list[str]:
    return sorted(d for d in mos if _simple(d) == cls)


def _one(mos: dict, cls: str, under: str | None = None) -> str | None:
    for d in _find(mos, cls):
        if under is None or d.startswith(under + ","):
            return d
    return None


def _validate_preview(node: Any, changes: list[dict]) -> tuple[str | None, str | None]:
    err = prev = None
    try:
        node.validate_changes([dict(c) for c in changes])
    except Exception as e:
        err = str(e)
    if not err:
        try:
            prev = node.preview(changes).get("moshell")
        except Exception:
            prev = None
    return err, prev


# ----------------------------------------------------------------- read topology
def topology(rt: Any) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    def attrs(dn: str) -> dict:
        return _read(node, dn) or (mos.get(dn, {}).get("a") or {})

    routers = []
    for rdn in _find(mos, "Router"):
        ra = attrs(rdn)
        ifaces = []
        for fam, addr_cls in (("InterfaceIPv4", "AddressIPv4"), ("InterfaceIPv6", "AddressIPv6")):
            for idn in [d for d in _find(mos, fam) if d.startswith(rdn + ",")]:
                ia = attrs(idn)
                addrs = [attrs(a).get("address") for a in _find(mos, addr_cls) if a.startswith(idn + ",")]
                ifaces.append({"dn": idn, "family": "IPv6" if "6" in fam else "IPv4",
                               "encapsulation": ia.get("encapsulation"), "mtu": ia.get("mtu"),
                               "addresses": [a for a in addrs if a]})
        routers.append({"dn": rdn, "routerId": ra.get("routerId"), "interfaces": ifaces})

    l2 = {"ethernetPorts": [{"dn": d, **{k: attrs(d).get(k) for k in ("admOperatingMode", "operationalState", "mtu")}} for d in _find(mos, "EthernetPort")],
          "vlanPorts": [{"dn": d, "vlanId": attrs(d).get("vlanId"), "encapsulation": attrs(d).get("encapsulation")} for d in _find(mos, "VlanPort")],
          "bridges": _find(mos, "Bridge")}

    sdn = _one(mos, "Synchronization")
    sync = None
    if sdn:
        sa = attrs(sdn)
        sync = {"dn": sdn, "telecomStandard": sa.get("telecomStandard"), "fixedPosition": sa.get("fixedPosition"),
                "syncEthInputs": [{"dn": d, "encapsulation": attrs(d).get("encapsulation")} for d in _find(mos, "SyncEthInput")],
                "ptp": _find(mos, "PtpBcOcPort"), "ntp": _find(mos, "NtpFrequencySync")}

    ospf = [{"dn": d, "instanceId": attrs(d).get("instanceId")} for d in _find(mos, "Ospfv2")]
    return {"routers": routers, "l2": l2, "sync": sync, "ospf": ospf, "ospfv3Supported": bool(node.mom.cls("Ospfv3"))}


# ----------------------------------------------------------------- IPv6 plan
def ipv6_plan(rt: Any, body: dict) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    address = (body.get("address") or "").strip()
    router_dn = body.get("router") or _one(mos, "Router")
    iface_id = str(body.get("interfaceId") or "1")
    addr_id = str(body.get("addressId") or "1")

    refuse: list[str] = []
    if not router_dn or router_dn not in mos:
        refuse.append("No virtual Router found to add an IPv6 interface to.")
    try:
        net = ipaddress.ip_interface(address)
        if net.version != 6:
            refuse.append("The address is not an IPv6 address (expected e.g. 2001:db8:1::55/64).")
    except Exception:
        refuse.append("The IPv6 address/prefix is not valid (expected e.g. 2001:db8:1::55/64).")

    iface_dn = f"{router_dn},InterfaceIPv6={iface_id}" if router_dn else ""
    if iface_dn and iface_dn in mos:
        refuse.append(f"{iface_dn} already exists; pick another interface id.")

    # reuse the VLAN port / MTU of the router's existing IPv4 interface so IPv6 is dual-stacked on it
    v4 = _one(mos, "InterfaceIPv4", under=router_dn) if router_dn else None
    v4a = _read(node, v4) if v4 else {}
    encap = body.get("encapsulation") or v4a.get("encapsulation")
    mtu = body.get("mtu") or v4a.get("mtu") or 1500
    if not encap:
        refuse.append("Could not determine which VLAN/Ethernet port to attach IPv6 to (no IPv4 interface to copy, and none given).")

    changes: list[dict] = []
    if not refuse:
        iface_attrs = {"encapsulation": encap, "mtu": int(mtu)}
        changes.append({"op": "create", "dn": iface_dn, "attrs": iface_attrs})
        changes.append({"op": "create", "dn": f"{iface_dn},AddressIPv6={addr_id}",
                        "attrs": {"address": address, "configurationMode": "MANUAL"}})

    err, prev = (None, None) if refuse else _validate_preview(node, changes)
    return {"ok": not refuse and not err, "refuse": refuse, "validationError": err, "preview": prev,
            "changes": changes,
            "summary": {"router": router_dn, "interface": iface_dn, "address": address,
                        "attachedTo": encap, "dualStackWith": v4},
            "comment": f"add IPv6 {address} on {_simple(iface_dn)}={iface_id}" if not refuse else None}


# ----------------------------------------------------------------- SyncE plan
def synce_plan(rt: Any, body: dict) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    sync_dn = _one(mos, "Synchronization")
    eth = body.get("ethernetPort") or _one(mos, "EthernetPort")
    sid = str(body.get("inputId") or "1")

    refuse: list[str] = []
    if not sync_dn:
        refuse.append("No Synchronization MO on this node.")
    if not eth or eth not in mos:
        refuse.append("No Ethernet port to use as the SyncE frequency source.")
    input_dn = f"{sync_dn},SyncEthInput={sid}" if sync_dn else ""
    if input_dn and input_dn in mos:
        refuse.append(f"{input_dn} already exists; pick another input id.")

    attrs = {"encapsulation": eth}
    for k in ("ssmEnabled", "mixedEecEnhancedEec"):
        if k in body:
            attrs[k] = body[k]
    changes = [] if refuse else [{"op": "create", "dn": input_dn, "attrs": attrs}]
    err, prev = (None, None) if refuse else _validate_preview(node, changes)
    return {"ok": not refuse and not err, "refuse": refuse, "validationError": err, "preview": prev,
            "changes": changes, "summary": {"synchronization": sync_dn, "input": input_dn, "source": eth},
            "comment": f"add SyncE input on {_simple(eth)}" if not refuse else None}


# ----------------------------------------------------------------- OSPF plan
def ospf_plan(rt: Any, body: dict) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    router_dn = body.get("router") or _one(mos, "Router")
    oid = str(body.get("ospfId") or "1")
    instance = int(body.get("instanceId") or 1)

    refuse: list[str] = []
    if not router_dn or router_dn not in mos:
        refuse.append("No virtual Router to add an OSPF instance to.")
    if node.mom.cls("Ospfv3"):
        pass  # (not expected on this MOM)
    ospf_dn = f"{router_dn},Ospfv2={oid}" if router_dn else ""
    if ospf_dn and ospf_dn in mos:
        refuse.append(f"{ospf_dn} already exists; pick another id.")

    changes = [] if refuse else [{"op": "create", "dn": ospf_dn, "attrs": {"instanceId": instance}}]
    err, prev = (None, None) if refuse else _validate_preview(node, changes)
    return {"ok": not refuse and not err, "refuse": refuse, "validationError": err, "preview": prev,
            "changes": changes, "summary": {"router": router_dn, "ospf": ospf_dn, "instanceId": instance},
            "note": "Creates the OSPFv2 instance (IPv4 only on this MOM). Add areas/interfaces next.",
            "comment": f"add OSPFv2 instance {instance} on {_simple(router_dn)}" if not refuse else None}


# ----------------------------------------------------------------- SyncE full state
def synce_state(rt: Any) -> dict:
    """Everything the SyncE page edits: the Synchronization MO, its SyncEth inputs (with live status),
    the radio equipment (EEC) clock, and the Ethernet ports usable as a frequency source."""
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)
    A = lambda d: _read(node, d)

    sync_dn = _one(mos, "Synchronization")
    sync = None
    if sync_dn:
        a = A(sync_dn)
        sync = {"dn": sync_dn, "telecomStandard": a.get("telecomStandard"), "fixedPosition": a.get("fixedPosition")}

    inputs = []
    for d in _find(mos, "SyncEthInput"):
        a = A(d)
        inputs.append({"dn": d, **{k: a.get(k) for k in (
            "encapsulation", "operationalState", "syncEthStatus", "syncEthPhysical",
            "receivedSsmCode", "syncEMasterId", "partialChain", "availabilityStatus")}})

    clocks = []
    for d in _find(mos, "RadioEquipmentClock"):
        a = A(d)
        clocks.append({"dn": d, **{k: a.get(k) for k in (
            "selectionProcessMode", "minQualityLevel", "freqDeviationThreshold", "bfnOffset",
            "radioClockState", "clockOperQuality", "clockSettledQuality",
            "currentRadioClockReference", "timeSyncAssistanceState")}})

    used = {i.get("encapsulation") for i in inputs}
    eth = [{"dn": d, "used": d in used, "operationalState": A(d).get("operationalState")} for d in _find(mos, "EthernetPort")]
    return {"sync": sync, "inputs": inputs, "clocks": clocks, "ethernetPorts": eth}


# ----------------------------------------------------------------- OSPF full state
def ospf_state(rt: Any) -> dict:
    """Everything the OSPF page edits: every Ospfv2 instance with its areas (and each area's interfaces,
    stub/NSSA settings) and redistributions, plus the routers an instance can be created on."""
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)
    A = lambda d: _read(node, d)
    under = lambda parent, cls: [d for d in _find(mos, cls) if d.startswith(parent + ",")]
    _id = lambda d: d.rsplit(",", 1)[-1].split("=", 1)[-1]

    instances = []
    for d in _find(mos, "Ospfv2"):
        a = A(d)
        inst = {"dn": d, **{k: a.get(k) for k in (
            "instanceId", "ospfv2Id", "routerId", "referenceBandwidth", "adminDistanceIntra",
            "adminDistanceInter", "adminDistanceExternal", "minHoldTime", "maxHoldTime", "userLabel")},
            "areas": [], "redistributes": []}
        for ad in under(d, "Area"):
            aa = A(ad)
            area = {"dn": ad, "areaId": aa.get("areaId"), "ospfAreaId": aa.get("ospfAreaId"), "userLabel": aa.get("userLabel"),
                    "interfaces": [{"dn": x, "id": _id(x)} for x in under(ad, "Interface")],
                    "stubs": [{"dn": x, "id": _id(x)} for x in under(ad, "Stub")],
                    "nssas": [{"dn": x, "id": _id(x)} for x in under(ad, "Nssa")]}
            inst["areas"].append(area)
        for rd in under(d, "Redistribute"):
            ra = A(rd)
            inst["redistributes"].append({"dn": rd, **{k: ra.get(k) for k in ("redistributeId", "routeType", "metric", "metricType", "userLabel")}})
        instances.append(inst)

    routers = [{"dn": d, "hasOspf": any(i["dn"].startswith(d + ",") for i in instances)} for d in _find(mos, "Router")]
    return {"instances": instances, "routers": routers, "ospfv3Supported": bool(node.mom.cls("Ospfv3"))}


# ----------------------------------------------------------------- endpoints
@router.get("")
def get_topology(request: Request) -> dict:
    return topology(request.state.rt)


@router.get("/synce")
def ep_synce_state(request: Request) -> dict:
    return synce_state(request.state.rt)


@router.get("/ospf")
def ep_ospf_state(request: Request) -> dict:
    return ospf_state(request.state.rt)


@router.post("/ipv6/plan")
def ep_ipv6(request: Request, body: dict) -> dict:
    return ipv6_plan(request.state.rt, body or {})


@router.post("/synce/plan")
def ep_synce(request: Request, body: dict) -> dict:
    return synce_plan(request.state.rt, body or {})


@router.post("/ospf/plan")
def ep_ospf(request: Request, body: dict) -> dict:
    return ospf_plan(request.state.rt, body or {})
