"""NR core and neighbour tasks: AMF, NG addresses, Xn and NR-NR relations, NR-LTE relations, LTE-to-NR relations.

Registers its tasks into ``tasks.TASKS`` (tasks.py imports this module at its end). Shared NR facts (bands, NR-ARFCN
raster, bandwidths, the radios' NR band support) live in ``nr.py``; the relation helpers (``Rel``) and the LTE-side
EN-DC task live in ``tasks_ran.py``.

How the gNodeB-CU-CP models its core and neighbours (GNBCUCP MIM):

* NG to the AMF: ``GNBCUCPFunction`` -> ``TermPointToAmf`` (``ipv4Address1/2``, ``defaultAmf``). The local end is an
  ``EndpointResource`` -> ``LocalSctpEndpoint`` (``interfaceUsed`` NG) -> a Transport ``SctpEndpoint`` (address, port).
  The user plane (NG-U) leaves from the CU-UP's ``LocalIpEndpoint`` that lists NG.
* Xn to another gNodeB: ``NRNetwork`` -> ``ExternalGNBCUCPFunction`` (gNB ID, length, PLMN) with a ``TermPointToGNodeB``
  (the Xn link) and its cells (``ExternalNRCellCU``, each pointing at an ``NRFrequency``, the SSB frequency). Mobility
  is per own cell: ``NRCellCU`` -> ``NRFreqRelation`` -> ``NRCellRelation`` (``nRCellRef``, ``nRFreqRelationRef``).
* LTE neighbours of the NR cells: the same pattern under ``EUtraNetwork`` (``EUtranFrequency``,
  ``ExternalENodeBFunction`` + ``TermPointToENodeB``, ``ExternalEUtranCell``) with ``EUtranFreqRelation`` /
  ``EUtranCellRelation`` under each ``NRCellCU``.
* The LTE side (Lrat) knows NR cells as ``ExternalGUtranCell`` under ``GUtraNetwork`` (the EN-DC task builds them); LTE
  cells reach them with ``GUtranFreqRelation`` -> ``GUtranCellRelation``.
"""
from __future__ import annotations

import ipaddress
import re
from typing import Any

from . import nr
from .tasks import (ENB, ME, TRANSPORT, AF, F, Ctx, Plan, Task, Vals, _cells, _fmt, _iface, _ip, _refs, _summary,
                    feature_state, need_feature, opt, parent, rcls, register, rid, short)
from .tasks_ran import (NR_SLOTS, OTHER_RAT_RELS, Rel, RanTask, _desc, _drop_verify, _int, _model_default, _nr_prio,
                        _slot_show, cell_sub, cell_title, cinfo, ckey, gscn, on_sync_raster, parse_plmn, plmn_txt)

CAT = "NR core and neighbours"
LTE_SLOTS = 4                     # LTE cells of an external eNodeB the form offers
PORTS = {"NG": 38412, "XN": 38422, "X2": 36422}
SCTP_NAME = {"NG": "NR_NG", "XN": "NR_XN", "X2": "NR_X2"}         # as the NR wizard names them
IFACE_TXT = {"NG": "NG (to the AMF)", "XN": "Xn (to other gNodeBs)", "X2": "X2 (EN-DC, to the eNodeB)", "F1": "F1"}
LEGACY_REF = {"NG": "ngcSctpEndPointRef", "XN": "xnSctpEndPointRef", "X2": "x2SctpEndPointRef", "F1": "f1SctpEndPointRef"}
NO_CUCP = ("This node has no gNodeB-CU-CP (GNBCUCPFunction): add NR with the NR wizard on the Radio page first.")


# ======================================================================= PLMN in the GNBCUCP model (strings) and Lrat (ints)
def gplmn(p: dict | None) -> dict | None:
    """Lrat-style {mcc, mnc, mncLength} (or GNBCUCP-style) -> the GNBCUCP PLMNId struct {mcc: '315', mnc: '010'}."""
    if not isinstance(p, dict) or p.get("mcc") in (None, ""):
        return None
    mnc = str(p.get("mnc"))
    ln = _int(p.get("mncLength")) or (len(mnc) if not isinstance(p.get("mnc"), int) else 2)
    try:
        return {"mcc": f"{int(p['mcc']):03d}", "mnc": f"{int(mnc):0{ln}d}"}
    except (TypeError, ValueError):
        return {"mcc": str(p["mcc"]), "mnc": mnc}


def lplmn(p: dict | None) -> dict | None:
    """GNBCUCP PLMNId -> Lrat PlmnIdentity {mcc, mnc, mncLength}."""
    if not isinstance(p, dict) or p.get("mcc") in (None, ""):
        return None
    mnc = str(p.get("mnc"))
    return {"mcc": int(p["mcc"]), "mnc": int(mnc), "mncLength": _int(p.get("mncLength")) or len(mnc)}


def ptxt(p: Any) -> str:
    g = gplmn(p) if isinstance(p, dict) else None
    return f"{g['mcc']}-{g['mnc']}" if g else "—"


def psame(a: Any, b: Any) -> bool:
    ga, gb = gplmn(a), gplmn(b)
    return bool(ga and gb) and ga == gb


def parse_gplmn(v: Vals, key: str, required: bool = True) -> dict | None:
    if not required and v.v.get(key) in (None, ""):
        return None
    return gplmn(parse_plmn(v, key))


# ======================================================================= the CU-CP, its endpoints and the transport
def cucp(c: Ctx) -> str | None:
    lst = c.of("GNBCUCPFunction")
    return lst[0] if lst else None


def cuup(c: Ctx) -> str | None:
    lst = c.of("GNBCUUPFunction")
    return lst[0] if lst else None


def endpoint_res(c: Ctx, fn: str | None) -> str | None:
    if not fn:
        return None
    ref = c.a(fn).get("endpointResourceRef")
    if ref and ref in c.mos:
        return ref
    kids = c.kids(fn, "EndpointResource")
    return kids[0] if kids else None


def lse_of(c: Ctx, iface: str, fn: str | None = None) -> str | None:
    """The CU-CP's LocalSctpEndpoint for an interface (NG, XN, X2, F1)."""
    fn = fn or cucp(c)
    er = endpoint_res(c, fn)
    for lse in c.kids(er, "LocalSctpEndpoint") if er else []:
        if str(c.a(lse).get("interfaceUsed") or "").upper() == iface:
            return lse
    return None


def sctp_of(c: Ctx, iface: str) -> tuple[str | None, str]:
    """(Transport SctpEndpoint, how it was found) the CU-CP uses for an interface."""
    lse = lse_of(c, iface)
    if lse:
        s = c.a(lse).get("sctpEndpointRef")
        return (s if s in c.mos else None), f"{short(lse)}"
    fn = cucp(c)
    legacy = c.a(fn).get(LEGACY_REF.get(iface, "")) if fn else None
    if legacy and legacy in c.mos:
        return legacy, f"GNBCUCPFunction.{LEGACY_REF[iface]} (deprecated)"
    return None, "none"


def sctp_users(c: Ctx) -> dict[str, list[str]]:
    """Transport SctpEndpoint -> who uses it (gNodeB interfaces, the eNodeB)."""
    out: dict[str, list[str]] = {}
    for lse in c.of("LocalSctpEndpoint"):
        s = c.a(lse).get("sctpEndpointRef")
        side = "gNodeB-DU" if "GNBDUFunction=" in lse else "CU-CP"
        if s:
            out.setdefault(s, []).append(f"{side} {str(c.a(lse).get('interfaceUsed') or '?').upper()}")
    a = c.a(ENB)
    for k, what in (("sctpRef", "eNodeB S1/X2"), ("sctpX2Ref", "eNodeB X2"), ("sctpEndcX2Ref", "eNodeB EN-DC X2")):
        if a.get(k):
            out.setdefault(a[k], []).append(what)
    for fn in c.of("GNBCUCPFunction"):
        for iface, k in LEGACY_REF.items():
            s = c.a(fn).get(k)
            if s and not lse_of(c, iface, fn):
                out.setdefault(s, []).append(f"CU-CP {iface} (deprecated reference)")
    return {k: sorted(set(v)) for k, v in out.items()}


def addr_ip(c: Ctx, addr: str | None) -> str | None:
    i = _iface(c.a(addr).get("address")) if addr else None
    return str(i.ip) if i else None


def sctp_addr(c: Ctx, s: str | None) -> str | None:
    return (_refs(c.a(s).get("localIpAddress")) or [None])[0] if s else None


def addr_label(c: Ctx, addr: str | None) -> str:
    if not addr:
        return "—"
    ch = c.chain(addr)
    return f"{ch.get('address') or short(addr)} ({c.chain_label(ch)})"


def addr_opts(c: Ctx) -> list[dict]:
    out = []
    for dn in c.of("AddressIPv4"):
        ch = c.chain(dn)
        mode = c.a(dn).get("configurationMode")
        out.append(opt(dn, ch["address"] or f"AddressIPv4={rid(dn)} (no address)", c.chain_label(ch), c.port_state(ch["eth"]),
                       ch["users"], disabled="DHCP addresses cannot carry SCTP (model)." if mode == "DHCP" else None))
    return out


def profiles(c: Ctx) -> list[str]:
    return c.of("SctpProfile")


def profile_default(c: Ctx) -> str | None:
    used: dict[str, int] = {}
    for s in c.of("SctpEndpoint"):
        pr = c.a(s).get("sctpProfile")
        if pr:
            used[pr] = used.get(pr, 0) + 1
    if used:
        return max(used, key=lambda k: used[k])
    pr = profiles(c)
    return pr[0] if pr else None


def sctp_opts(c: Ctx, iface: str) -> list[dict]:
    """The SCTP endpoint picker for a CU-CP interface: free Transport SctpEndpoints, the used ones (disabled), and new."""
    users = sctp_users(c)
    out = []
    for s in c.of("SctpEndpoint"):
        a = c.a(s)
        addr = sctp_addr(c, s)
        u = users.get(s, [])
        sub = f"{addr_ip(c, addr) or '—'}:{a.get('portNumber')} · {c.chain_label(c.chain(addr)) if addr else 'no address'}"
        out.append(opt(s, f"SctpEndpoint={rid(s)}", sub, tags=u or ["not used"],
                       disabled=f"Already used by {', '.join(u)}: each interface needs its own SCTP endpoint (model: "
                                "'Must be unique among LocalSctpEndpoint MO instances')." if u else None))
    out.append(opt("new", "A new SCTP endpoint", f"Transport SctpEndpoint={SCTP_NAME[iface]} on an address you pick, port "
                   f"{PORTS[iface]}"))
    return out


def sctp_default(c: Ctx, iface: str) -> str:
    free = [o for o in sctp_opts(c, iface) if o["value"] != "new" and not o.get("disabled")]
    for o in free:
        a = c.a(o["value"])
        if _int(a.get("portNumber")) == PORTS[iface] or iface in rid(o["value"]).upper():
            return o["value"]
    return "new"


def addr_default(c: Ctx, iface: str | None = None) -> str | None:
    """The address the eNodeB's S1 uses; for the gNodeB's X2 one where X2AP port 36422 is still free (the eNodeB holds it)."""
    lst = [o["value"] for o in addr_opts(c) if not o.get("disabled")]
    if iface == "X2":
        free = [a for a in lst if not any(a in _refs(c.a(s).get("localIpAddress")) and _int(c.a(s).get("portNumber")) == PORTS["X2"]
                                          for s in c.of("SctpEndpoint"))]
        if free:
            return free[0]
    a = sctp_addr(c, c.a(ENB).get("sctpRef"))
    if a:
        return a
    return lst[0] if lst else None


def sctp_fields(c: Ctx, iface: str, prefix: str, group: str, show: Any = None) -> list[dict]:
    """Fields for a missing CU-CP LocalSctpEndpoint: which Transport SctpEndpoint (or a new one: address, port, profile)."""
    new_sh = [x for x in ([show] if isinstance(show, dict) else show or []) if x] + [{"key": f"{prefix}.sctp", "eq": "new"}]
    new_sh_v = new_sh[0] if len(new_sh) == 1 else new_sh
    pr = profiles(c)
    return [
        F(f"{prefix}.sctp", f"SCTP endpoint for {IFACE_TXT[iface]}", "choice", sctp_default(c, iface), group=group, show_if=show,
          options=sctp_opts(c, iface), doc={"q": "GNBCUCP:LocalSctpEndpoint", "attr": "sctpEndpointRef"}),
        F(f"{prefix}.addr", "Local address of the new SCTP endpoint", "choice", addr_default(c, iface), group=group, show_if=new_sh_v,
          options=addr_opts(c), doc={"q": "RtnSctp:SctpEndpoint", "attr": "localIpAddress"},
          help="The eNodeB reaches the gNodeB on X2AP port 36422, which the eNodeB itself holds on its own X2 address: a "
               "co-located gNodeB needs an address of its own." if iface == "X2" else "Prefilled with the address the eNodeB's S1 uses."),
        AF(c, "RtnSctp:SctpEndpoint", "portNumber", f"{prefix}.port", "Local SCTP port", PORTS[iface], group=group, show_if=new_sh_v,
           help=f"{PORTS[iface]} is the IANA port of {'NGAP' if iface == 'NG' else 'XnAP' if iface == 'XN' else 'X2AP'}."),
        F(f"{prefix}.profile", "SCTP profile", "choice", profile_default(c), group=group, show_if=new_sh_v,
          options=[opt(x, f"SctpProfile={rid(x)}", c.a(x).get("userLabel")) for x in pr],
          doc={"q": "RtnSctp:SctpEndpoint", "attr": "sctpProfile"}, help="Prefilled with the profile the node's other SCTP endpoints use."),
    ]


def port_clash(c: Ctx, r: Rel, addr: str, port: int, skip: str | None = None) -> str | None:
    for s in c.of("SctpEndpoint") + [d for d in r.new if rcls(d) == "SctpEndpoint"]:
        if s == skip:
            continue
        a = r.attrs(s)
        if addr in _refs(a.get("localIpAddress")) and _int(a.get("portNumber")) == port:
            return s
    return None


def ensure_lse(c: Ctx, p: Plan, r: Rel, v: Vals, iface: str, prefix: str) -> tuple[str | None, str | None]:
    """The CU-CP's LocalSctpEndpoint for iface: the existing one, or created in this plan (with the EndpointResource and a
    new Transport SctpEndpoint when they are missing). Returns (LocalSctpEndpoint, its local AddressIPv4)."""
    fn = cucp(c)
    lse = lse_of(c, iface)
    if lse:
        return lse, sctp_addr(c, c.a(lse).get("sctpEndpointRef"))
    legacy, how = sctp_of(c, iface)
    if legacy:
        p.note(f"The CU-CP has no LocalSctpEndpoint for {iface}; it uses {how} ({short(legacy)}). The plan adds the "
               "LocalSctpEndpoint (the node always uses the endpoint resource's addresses, model: endpointResDepHEnabled).")
    er = endpoint_res(c, fn)
    if not er:
        er = r.free_id(fn, "EndpointResource", "1")
        r.create(er, {}, "CU-CP endpoint resource")
        p.set(fn, {"endpointResourceRef": er}, c.read(fn), label="GNBCUCPFunction", phase=r.phase)
        p.derive(f"EndpointResource={rid(er)}", "new, referenced by GNBCUCPFunction.endpointResourceRef",
                 "The model: 'Transport network endpoints for RAN interfaces. Configuration is valid for an entity that refers "
                 "to an instance of this MO.' endpointResourceRef takes effect at node restart.")
    elif not c.a(fn).get("endpointResourceRef"):
        p.set(fn, {"endpointResourceRef": er}, c.read(fn), label="GNBCUCPFunction", phase=r.phase)
    free = {o["value"] for o in sctp_opts(c, iface) if not o.get("disabled")}
    pick = v.choice(f"{prefix}.sctp", free, default=sctp_default(c, iface))
    if pick is None:
        return None, None
    if pick == "new":
        addr = v.choice(f"{prefix}.addr", {o["value"] for o in addr_opts(c) if not o.get("disabled")}, default=addr_default(c, iface))
        port = v.int(f"{prefix}.port", 1, 65535, default=PORTS[iface])
        prof = v.choice(f"{prefix}.profile", set(profiles(c)), default=profile_default(c))
        if not addr or port is None or not prof:
            if not profiles(c):
                p.err("The node has no SctpProfile for a new SCTP endpoint: add one first.", f"{prefix}.profile")
            return None, None
        clash = port_clash(c, r, addr, port)
        if clash and iface == "X2" and port == PORTS["X2"]:
            p.err(f"{short(clash)} ({', '.join(sctp_users(c).get(clash, [])) or 'another endpoint'}) already uses X2AP port {port} on "
                  f"{addr_ip(c, addr)}: the gNodeB's X2 endpoint needs an address of its own, because the eNodeB reaches the gNodeB "
                  "on port 36422. Pick another address, or add one on the Transport page first.", f"{prefix}.addr")
            return None, None
        if clash:
            p.err(f"{short(clash)} already uses port {port} on {addr_ip(c, addr)}: pick another port or address.", f"{prefix}.port")
            return None, None
        sctp = r.free_id(TRANSPORT, "SctpEndpoint", SCTP_NAME[iface])
        r.create(sctp, {"localIpAddress": [addr], "portNumber": port, "sctpProfile": prof},
                 f"SCTP endpoint for {IFACE_TXT[iface]} ({addr_ip(c, addr)}:{port})")
    else:
        sctp = pick
        addr = sctp_addr(c, sctp)
    lse = r.free_id(er, "LocalSctpEndpoint", iface)
    r.create(lse, {"interfaceUsed": iface, "sctpEndpointRef": sctp}, f"CU-CP local SCTP endpoint for {IFACE_TXT[iface]}")
    p.derive(f"LocalSctpEndpoint={rid(lse)}", f"interfaceUsed {iface}, {short(sctp)} ({addr_ip(c, addr) or '—'})",
             "The CU-CP had no local SCTP endpoint for " + IFACE_TXT[iface] + ". The model: interfaceUsed 'must be unique across "
             "LocalSctpEndpoints under EndpointResource'; sctpEndpointRef 'must be unique among LocalSctpEndpoint MO instances'.")
    p.warn(f"The new local SCTP endpoint for {iface} takes effect at the next node restart (model: interfaceUsed and "
           "sctpEndpointRef 'Node restart'). This task does not restart the node.", "danger")
    return lse, addr


def route_to(c: Ctx, addr: str | None, ip: str, what: str) -> tuple[str | None, str | None]:
    """(path text, problem) from a local AddressIPv4 to a peer address."""
    if not addr:
        return None, f"The {what} SCTP endpoint has no local IPv4 address: the link cannot come up."
    ch = c.chain(addr)
    i, peer = _iface(ch.get("address")), _ip(ip)
    where = f"from {i.ip if i else ch.get('address')} ({c.chain_label(ch)})"
    if not i or not peer:
        return where, None
    if peer in i.network:
        return f"{where}, on the same subnet", None
    best = None
    for dst in c.of("Dst", ch["router"]):
        try:
            net = ipaddress.IPv4Network(c.a(dst).get("dst") or "", strict=False)
        except ValueError:
            continue
        if peer in net and (best is None or net.prefixlen > best[0].prefixlen):
            nh = next((c.a(x).get("address") for x in c.kids(dst, "NextHop") if c.a(x).get("address")), None)
            best = (net, nh)
    if best:
        return f"{where}, via {best[1] or 'a route'} ({best[0]})", None
    return where, (f"Router {ch['routerId']} (which carries {what}) has no route to {ip}: the link cannot come up. Add a "
                   "route (Tasks: Add a static route) or a default gateway first.")


def unlock_new(p: Plan, dn: str, label: str, title: str) -> None:
    """Unlock an MO this plan creates LOCKED, in a later transaction of its own.

    The change is not listed as a "set" in the diff: undo builds its expectations from the diff, and a set on an MO the
    run created would make it expect the old state on an MO that undo deletes (tasks.start_undo; see the report). The
    create's diff line says it instead."""
    ph = p.phase("services", title, role="services")
    ph["changes"].append({"op": "set", "dn": dn, "attrs": {"administrativeState": "UNLOCKED"}})
    _drop_verify(p, dn, "administrativeState")
    p.verify.append({"dn": dn, "attrs": {"administrativeState": "UNLOCKED"}, "phase": "services"})
    for d in p.diff:
        if d["dn"] == dn and d["op"] == "create":
            d["label"] += ", unlocked in a second step"
            for a in d["attrs"]:
                if a["name"] == "administrativeState":
                    a["new"] = "LOCKED, then UNLOCKED"


# ======================================================================= own NR cells and NR frequencies
def nrnet(c: Ctx) -> str | None:
    fn = cucp(c)
    kids = c.kids(fn, "NRNetwork") if fn else []
    return kids[0] if kids else None


def ensure_nrnet(c: Ctx, p: Plan, r: Rel) -> str:
    net = nrnet(c)
    if net:
        return net
    net = f"{cucp(c)},NRNetwork=1"
    if net not in r.new:
        r.create(net, {}, "NR network (holds the NR frequencies and neighbour gNodeBs)")
        p.derive("NRNetwork=1", "new", "The CU-CP has none yet; NR frequencies and external gNodeBs live under it (model: "
                 "'When created by the system, the RDN of this MO is NRNetwork=1').")
    return net


def freq_info(c: Ctx, r: Rel | None, f: str | None) -> dict:
    a = (r.attrs(f) if r else c.a(f)) if f else {}
    ssb, scs = _int(a.get("arfcnValueNRDl")), _int(a.get("smtcScs"))
    bands = a.get("bandList") or (nr.bands_of_arfcn(ssb) if ssb is not None else [])
    return {"dn": f, "ssb": ssb, "scs": scs, "bands": bands, "mhz": nr.arfcn_to_mhz(ssb) if ssb is not None else None}


def freq_text(fi: dict) -> str:
    if fi.get("ssb") is None:
        return "no NR frequency"
    b = ", ".join(f"n{x}" for x in (fi.get("bands") or [])[:3])
    return f"SSB {fi['ssb']} ({fi['mhz']:.2f} MHz{', ' + b if b else ''}, {fi['scs']} kHz)"


def nr_cells(c: Ctx) -> list[dict]:
    """This node's NR cells (CU-CP NRCellCU joined with the DU's NRCellDU of the same cellLocalId)."""
    dus = {_int(c.a(d).get("cellLocalId")): d for d in c.of("NRCellDU")}
    out = []
    for cu in c.of("NRCellCU"):
        a = c.a(cu)
        lid = _int(a.get("cellLocalId"))
        du = dus.get(lid)
        d = c.a(du) if du else {}
        fi = freq_info(c, None, a.get("nRFrequencyRef"))
        out.append({"dn": cu, "du": du, "lid": lid, "pci": _int(d.get("nRPCI")), "tac": _int(d.get("nRTAC")), "freq": a.get("nRFrequencyRef"),
                    "fi": fi, "admin": d.get("administrativeState"), "oper": d.get("operationalState"),
                    "label": a.get("userLabel") or d.get("userLabel"), "name": f"NRCellCU={rid(cu)}"})
    return out


def nr_cell_title(x: dict) -> str:
    return x["name"] + (f" ({x['label']})" if x.get("label") else "")


def nr_cell_sub(x: dict) -> str:
    st = f"{str(x['admin'] or 'no DU cell').lower()}" + (f", {str(x['oper']).lower()}" if x.get("oper") else "")
    return f"Cell ID {x['lid']} · PCI {x['pci'] if x['pci'] is not None else '—'} · TAC {x['tac'] if x['tac'] is not None else '—'} · {freq_text(x['fi'])} · {st}"


def freq_opts(c: Ctx) -> list[dict]:
    net = nrnet(c)
    out = []
    for f in c.kids(net, "NRFrequency") if net else []:
        fi = freq_info(c, None, f)
        users = sorted({short(d).split(",")[-1] for d, _, _ in c.refs_to(f) if rcls(d) in ("NRCellCU", "ExternalNRCellCU")})
        out.append(opt(f, f"SSB {fi['ssb']} · {fi['scs']} kHz", f"NRFrequency={rid(f)} · {fi['mhz']:.2f} MHz · "
                       + (", ".join(f"n{b}" for b in fi["bands"]) or "no band") + (f" · GSCN {gscn(fi['ssb'])}" if fi["ssb"] is not None and on_sync_raster(fi["ssb"]) else " · off the sync raster"),
                       tags=users[:4] or None))
    out.append(opt("new", "Another NR frequency", "Give its SSB NR-ARFCN and subcarrier spacing"))
    return out


def nr_freq(c: Ctx, p: Plan, r: Rel, ssb: int, scs: int, field: str | None = None) -> str | None:
    """The NRFrequency for an SSB (reused, or created under NRNetwork with the RDN the model requires)."""
    net = ensure_nrnet(c, p, r)
    for f in r.kids(net, "NRFrequency"):
        a = r.attrs(f)
        if _int(a.get("arfcnValueNRDl")) == ssb and _int(a.get("smtcScs")) == scs:
            return f
    q = "GNBCUCP:NRFrequency"
    simple = bool(c.a(net).get("simpleNRFreqSmtc"))
    per, off, dur = (_int(_model_default(c, q, k)) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
    per, off, dur = per or 20, off or 0, dur or 1
    want = f"{ssb}-{scs}" if simple else f"{ssb}-{scs}-{per}-{off}-{dur}"
    dn = f"{net},NRFrequency={want}"
    if r.exists(dn):
        p.err(f"{short(dn)} exists with other values: fix it first (the model requires the RDN to match its attributes).", field)
        return None
    if not r.room(net, "NRFrequency", f"SSB {ssb}"):
        return None
    attrs: dict[str, Any] = {"arfcnValueNRDl": ssb, "smtcScs": scs}
    if not simple:
        attrs.update(smtcPeriodicity=per, smtcOffset=off, smtcDuration=dur)
    bands = nr.bands_of_arfcn(ssb)
    r.create(dn, attrs, f"NR frequency SSB {ssb} ({nr.arfcn_to_mhz(ssb):.2f} MHz, {', '.join('n' + str(b) for b in bands) or 'no band'}, {scs} kHz)")
    p.derive(f"NRFrequency={want}", f"SSB {ssb}, {scs} kHz" + ("" if simple else f", SMTC {per}/{off}/{dur} ms"),
             "The model: 'The RDN of this MO is NRFrequency=arfcnValueNRDl-smtcScs-smtcPeriodicity-smtcOffset-smtcDuration' "
             "(only arfcnValueNRDl-smtcScs when NRNetwork::simpleNRFreqSmtc is true"
             + (", as it is here)." if simple else f"; it is false here). SMTC: the model defaults ({per} ms period, {off} ms offset, {dur} ms)."))
    return dn


def check_ssb(p: Plan, ssb: int, scs: int, field: str) -> bool:
    bands = nr.bands_of_arfcn(ssb)
    if not bands:
        p.err(f"SSB NR-ARFCN {ssb} ({nr.arfcn_to_mhz(ssb):.2f} MHz) is in no NR band.", field)
        return False
    if not on_sync_raster(ssb):
        p.warn(f"SSB NR-ARFCN {ssb} is not on the synchronization raster (3GPP TS 38.104 5.4.3). The model: 'Frequency relation "
               "not on the GSCN are not included in SIB4, nor used for PCell mobility.'")
    ok = {s for b in bands for s in nr.ssb_scs_options(b)}
    if scs not in ok:
        p.warn(f"Band {', '.join('n' + str(b) for b in bands)} uses SSB subcarrier spacing {', '.join(str(s) for s in sorted(ok))} kHz "
               f"(3GPP TS 38.101), not {scs} kHz: check the neighbour's ssbSubCarrierSpacing.")
    return True


def cu_prio(c: Ctx, r: Rel, cell: str, kind: str) -> tuple[int, str]:
    """cellReselectionPriority for a new NRFreqRelation (kind NR) or EUtranFreqRelation (kind EUTRA) under an NRCellCU:
    the model default unless the other RAT already uses it (model: unique between NRFreqRelations and EUtranFreqRelations)."""
    mine, other = ("GNBCUCP:NRFreqRelation", "GNBCUCP:EUtranFreqRelation") if kind == "NR" else ("GNBCUCP:EUtranFreqRelation", "GNBCUCP:NRFreqRelation")
    d = _int(_model_default(c, mine, "cellReselectionPriority"))
    d = (7 if kind == "NR" else 6) if d is None else d
    od = _int(_model_default(c, other, "cellReselectionPriority"))
    ocls = other.split(":")[1]
    used = {_int(r.attrs(x).get("cellReselectionPriority")) if r.attrs(x).get("cellReselectionPriority") is not None else od
            for x in r.kids(cell, ocls)} - {None}
    if d not in used:
        return d, f"the model default ({d})" + (f"; the {'LTE' if kind == 'NR' else 'NR'} relations of this cell use {', '.join(map(str, sorted(used)))}" if used else "")
    free = [x for x in range(d, -1, -1) if x not in used] + [x for x in range(d + 1, 8) if x not in used]
    return (free[0] if free else d), (f"the model default {d} is already used by an {'LTE' if kind == 'NR' else 'NR'} frequency relation "
                                      "of this cell (model: 'must be unique between NRFreqRelations and EUtranFreqRelations under the same NRCellCU')")


def nr_freq_rel(c: Ctx, p: Plan, r: Rel, cell: str, freq: str) -> str | None:
    for d in r.kids(cell, "NRFreqRelation"):
        if r.attrs(d).get("nRFrequencyRef") == freq:
            return d
    if not r.room(cell, "NRFreqRelation", f"a relation to {short(freq).split(',')[-1]}"):
        return None
    fi = freq_info(c, r, freq)
    prio, why = cu_prio(c, r, cell, "NR")
    attrs: dict[str, Any] = {"nRFrequencyRef": freq}
    if prio != _int(_model_default(c, "GNBCUCP:NRFreqRelation", "cellReselectionPriority")):
        attrs["cellReselectionPriority"] = prio
    dn = r.free_id(cell, "NRFreqRelation", rid(freq))
    r.create(dn, attrs, f"NR frequency relation NRCellCU={rid(cell)} → SSB {fi['ssb']}")
    p.derive(f"NRCellCU={rid(cell)} → SSB {fi['ssb']}: cellReselectionPriority", prio, f"Idle-mode priority of the new frequency relation: {why}.")
    return dn


# ======================================================================= the AMF (NG)
def amf_opts(c: Ctx) -> list[dict]:
    out = []
    for m in c.of("TermPointToAmf"):
        a = c.a(m)
        ip2 = a.get("ipv4Address2") if a.get("ipv4Address2") not in (None, "", "0.0.0.0") else None
        out.append(opt(m, f"AMF {rid(m)}" + (f" ({a.get('amfName')})" if a.get("amfName") else ""),
                       " · ".join(x for x in [f"{a.get('ipv4Address1') or a.get('domainName') or '—'}" + (f", {ip2}" if ip2 else ""),
                                               "default AMF" if a.get("defaultAmf") not in (False, "false") else "not default"] if x),
                       (f"{(a.get('administrativeState') or '').lower()}, {(a.get('operationalState') or '').lower()}".strip(", "),
                        "good" if a.get("operationalState") == "ENABLED" else "warning")))
    return out


def amf_problems(c: Ctx, p: Plan, ip1: str | None, ip2: str | None, skip: str | None = None) -> None:
    for o in c.of("TermPointToAmf"):
        if o == skip:
            continue
        a = c.a(o)
        have = {a.get("ipv4Address1"), a.get("ipv4Address2")} - {None, "", "0.0.0.0"}
        if ip1 and ip1 in have:
            p.err(f"{ip1} is already used by AMF {rid(o)}.", "ip1")
        if ip2 and ip2 in have:
            p.err(f"{ip2} is already used by AMF {rid(o)}.", "ip2")
    if ip1 and ip2 and ip1 == ip2:
        p.err("The secondary address must differ from the primary.", "ip2")


def check_domain(c: Ctx, p: Plan, dom: str | None) -> None:
    if not dom:
        return
    pat = (c.attr_def("GNBCUCP:TermPointToAmf", "domainName").get("type") or {}).get("pattern")
    try:
        if pat and not re.fullmatch(pat.strip("^$"), dom):
            p.err("Not a domain name: labels of letters, digits and '-', separated by dots (RFC 1123).", "domain")
    except re.error:
        pass


class NrNetTask(RanTask):
    category = CAT

    def applicable(self, c):
        return None if cucp(c) else NO_CUCP


@register
class AmfAdd(NrNetTask):
    id = "amf-add"
    title = "Add an AMF"
    purpose = "Create an NG connection from the gNodeB-CU-CP to an AMF (5G core), with the NG local endpoint if it is missing."
    keywords = "amf ng ngc 5g core add termpointtoamf sa standalone pool"
    headline = True

    def live(self, c, t):
        return [cucp(c)]

    def intro(self, c, t):
        s, how = sctp_of(c, "NG")
        rows = [{"label": "AMFs now", "value": ", ".join(f"{o['label']} ({o.get('sub')})" for o in amf_opts(c)) or "none"},
                {"label": "NG local endpoint", "value": (f"{short(s)} · {addr_label(c, sctp_addr(c, s))} port {c.a(s).get('portNumber')} ({how})"
                                                        if s else "none yet: the form below adds it")},
                {"label": "gNodeB PLMN", "value": ptxt(c.a(cucp(c)).get("pLMNId"))}]
        return rows

    def groups(self, c, t):
        return [{"key": "amf", "title": "The AMF", "sub": "Its NG-C address"},
                {"key": "ng", "title": "NG local endpoint", "sub": "The CU-CP has no local SCTP endpoint for NG yet"},
                {"key": "adv", "title": "More AMF settings", "sub": "TermPointToAmf, optional", "advanced": True}]

    def fields(self, c, t):
        q = "GNBCUCP:TermPointToAmf"
        fn = cucp(c)
        n = 1
        while f"{fn},TermPointToAmf={n}" in c.mos:
            n += 1
        out = [AF(c, q, "termPointToAmfId", "name", "Name", str(n), group="amf", help="The MO name of the new termination point."),
               AF(c, q, "ipv4Address1", "ip1", "Primary AMF address", "", group="amf", kind="ip"),
               AF(c, q, "ipv4Address2", "ip2", "Secondary AMF address (optional)", "", group="amf", kind="ip", required=False),
               AF(c, q, "defaultAmf", "default", "Default AMF", _model_default(c, q, "defaultAmf") not in (False, "false"), group="amf",
                  help="The model: '" + _desc(c, q, "defaultAmf", 120) + "' Model default: true."),
               F("unlock", "Bring it into service right away", "bool", True, group="amf",
                 help="It is created locked (the model sets its addresses only while locked) and unlocked in a second step.")]
        if not lse_of(c, "NG"):
            out += sctp_fields(c, "NG", "ng", "ng")
        out += [AF(c, q, "domainName", "domain", "AMF domain name (optional)", "", group="adv", required=False),
                F("plmn", "Operator PLMN for the Global RAN Node ID (optional)", "text", "", group="adv", required=False,
                  placeholder="315-010", doc={"q": q, "attr": "operatorPLMNId"},
                  help="Empty: the CU-CP's PLMN (model: 'If set to empty, pLMNId on GNBCUCPFunction MO will be used').")]
        return out

    def _plan(self, c, t, v, p):
        name = v.str("name", maxlen=60)
        ip1, ip2 = v.ip("ip1"), v.ip("ip2", required=False)
        dom = v.str("domain", required=False, maxlen=255)
        dflt = v.bool("default", True)
        plmn = parse_gplmn(v, "plmn", required=False)
        if not name or not ip1:
            return
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
            p.err("Letters, digits, '_', '.', '-'.", "name")
        fn = cucp(c)
        dn = f"{fn},TermPointToAmf={name}"
        if dn in c.mos:
            p.err(f"AMF {name} already exists.", "name")
        amf_problems(c, p, ip1, ip2)
        check_domain(c, p, dom)
        if p.errors:
            return
        r = Rel(c, p, "prepare")
        p.phase("prepare", "Create the NG local endpoint first", role="prepare")
        lse, addr = ensure_lse(c, p, r, v, "NG", "ng")
        if not lse or p.errors:
            return
        r.phase = "main"
        p.phase("main", "Create the AMF termination point (locked)")
        attrs: dict[str, Any] = {"ipv4Address1": ip1, "ipv4Address2": ip2, "domainName": dom, "operatorPLMNId": plmn,
                                 "defaultAmf": dflt, "administrativeState": "LOCKED"}
        r.create(dn, attrs, f"AMF {name} ({ip1})")
        p.derive(f"TermPointToAmf={name}", f"created LOCKED, defaultAmf {'true' if dflt else 'false'}",
                 "The model: ipv4Address1/2, defaultAmf and domainName — 'Value can only be changed if administrativeState is "
                 "LOCKED.' They take effect at the next unlock.")
        if v.bool("unlock", True):
            unlock_new(p, dn, f"AMF {name}", "Bring the new AMF into service")
        path, prob = route_to(c, addr, ip1, "NG")
        if prob:
            p.warn(prob, "danger")
        elif path:
            p.derive("NG path", path, "The address of the CU-CP's NG SCTP endpoint and the route its router has towards the AMF.")
        others = [o for o in c.of("TermPointToAmf") if c.a(o).get("defaultAmf") not in (False, "false")]
        if not dflt and not others:
            p.warn("No AMF would be the default AMF (defaultAmf): the model: '" + _desc(c, "GNBCUCP:TermPointToAmf", "defaultAmf", 120) + "'")
        p.summary = f"Add AMF {name} at {ip1}" + (f" (secondary {ip2})" if ip2 else "") + (", as a default AMF." if dflt else ".")
        p.note("The AMF learns this gNodeB at NG setup (gNB ID " + str(c.a(fn).get("gNBId")) + ", PLMN "
               + ptxt(plmn or c.a(fn).get("pLMNId")) + "); the AMF must list this gNodeB's tracking areas (the NR cells' TAC).")


@register
class AmfChange(NrNetTask):
    id = "amf-change"
    title = "Change an AMF's addresses or default flag"
    purpose = "Point an NG connection at other AMF addresses, or make it a default AMF or not; the AMF is locked while it is applied."
    disruption = "service"
    target_label = "Which AMF?"
    keywords = "amf ng address default termpointtoamf core change"

    def applicable(self, c):
        if not cucp(c):
            return NO_CUCP
        return None if c.of("TermPointToAmf") else "No AMFs (TermPointToAmf) are configured: add one with 'Add an AMF'."

    def targets(self, c):
        return amf_opts(c)

    def fields(self, c, t):
        a, q = c.a(t), "GNBCUCP:TermPointToAmf"
        ip2 = a.get("ipv4Address2") if a.get("ipv4Address2") not in (None, "0.0.0.0") else ""
        dflt = a.get("defaultAmf") not in (False, "false")
        return [AF(c, q, "ipv4Address1", "ip1", "Primary AMF address", a.get("ipv4Address1"), kind="ip", current=a.get("ipv4Address1")),
                AF(c, q, "ipv4Address2", "ip2", "Secondary AMF address (optional)", ip2, kind="ip", current=ip2 or None, required=False),
                AF(c, q, "domainName", "domain", "AMF domain name (optional)", a.get("domainName") or "", current=a.get("domainName"), required=False),
                AF(c, q, "defaultAmf", "default", "Default AMF", dflt, current=dflt)]

    def _plan(self, c, t, v, p):
        ip1 = v.ip("ip1")
        ip2 = v.ip("ip2", required=False) or "0.0.0.0"
        dom = v.str("domain", required=False, maxlen=255)
        dflt = v.bool("default", True)
        if not ip1:
            return
        amf_problems(c, p, ip1, ip2 if ip2 != "0.0.0.0" else None, skip=t)
        check_domain(c, p, dom)
        if p.errors:
            return
        cur = c.read(t)
        want: dict[str, Any] = {"ipv4Address1": ip1, "ipv4Address2": ip2, "defaultAmf": dflt}
        if dom:
            want["domainName"] = dom
        elif cur.get("domainName"):
            p.note(f"The domain name ({cur.get('domainName')}) is left as it is: clear it on the Configuration page if it must go.")
        if not p.set(t, want, cur, label=f"AMF {rid(t)}"):
            return
        p.lock(t, f"AMF {rid(t)}", "The model: ipv4Address1/2, defaultAmf and domainName — 'Value can only be changed if "
                                   "administrativeState is LOCKED.' They take effect at the next unlock.")
        moved = []
        if cur.get("ipv4Address1") != ip1:
            moved.append(f"from {cur.get('ipv4Address1')} to {ip1}")
        p.summary = f"AMF {rid(t)}" + (f" moves {moved[0]}" if moved else " gets new settings") + (", default AMF." if dflt else ", not a default AMF.")
        live = [o for o in c.of("TermPointToAmf") if o != t and c.a(o).get("administrativeState") == "UNLOCKED"]
        if cur.get("administrativeState") == "UNLOCKED" and not live:
            p.warn("This is the only AMF in service: while it is locked the NR cells have no NG connection, so standalone (SA) "
                   "UEs lose service until NG setup to the new settings succeeds (seconds). EN-DC (NSA) traffic does not use NG.", "danger")
        if not dflt and not any(c.a(o).get("defaultAmf") not in (False, "false") for o in c.of("TermPointToAmf") if o != t):
            p.warn("No AMF would be the default AMF (defaultAmf).")
        s, _ = sctp_of(c, "NG")
        _, prob = route_to(c, sctp_addr(c, s), ip1, "NG")
        if prob:
            p.warn(prob, "danger")


@register
class AmfRemove(NrNetTask):
    id = "amf-remove"
    title = "Remove an AMF"
    purpose = "Take an NG connection down and delete it."
    disruption = "service"
    target_label = "Which AMF?"
    keywords = "amf ng remove delete termpointtoamf core"

    def applicable(self, c):
        return AmfChange.applicable(self, c)

    def targets(self, c):
        return amf_opts(c)

    def intro(self, c, t):
        a = c.a(t)
        return [{"label": "AMF", "value": f"{rid(t)}" + (f" ({a.get('amfName')})" if a.get("amfName") else "")},
                {"label": "Addresses", "value": ", ".join(x for x in (a.get("ipv4Address1"), a.get("ipv4Address2")) if x and x != "0.0.0.0") or "—"},
                {"label": "State", "value": ", ".join(str(x) for x in (a.get('administrativeState'), a.get('operationalState')) if x) or "—"}]

    def _plan(self, c, t, v, p):
        a = c.read(t)
        for dn, attr, _ in c.refs_to(t):
            p.err(f"{short(dn)}.{attr} refers to this AMF: change it first.")
        if p.errors:
            return
        if a.get("administrativeState") not in (None, "LOCKED"):
            p.phase("prepare", "Take the NG connection down (lock it)", role="prepare")
            p.set(t, {"administrativeState": "LOCKED"}, a, label=f"AMF {rid(t)}", phase="prepare", verify=False)
        p.phase("main", "Delete the AMF termination point")
        p.delete(t, label=f"AMF {rid(t)} ({a.get('ipv4Address1')})")
        left = [o for o in c.of("TermPointToAmf") if o != t]
        p.summary = f"Remove AMF {rid(t)} ({a.get('ipv4Address1')})."
        if not left:
            p.warn("This is the last AMF: the NR cells lose their 5G core connection, so standalone (SA) service stops. EN-DC "
                   "(NSA) does not use NG.", "danger")
        elif not any(c.a(o).get("administrativeState") == "UNLOCKED" for o in left):
            p.warn("No other AMF is unlocked: standalone (SA) service stops until one is.", "danger")
        elif a.get("defaultAmf") not in (False, "false") and not any(c.a(o).get("defaultAmf") not in (False, "false") for o in left):
            p.warn("It is the only default AMF (defaultAmf): make another AMF the default.")
        p.note("Undo re-creates it with the attributes it had and puts back its state.")


# ======================================================================= NG local addresses
@register
class NgAddress(NrNetTask):
    id = "ng-address"
    title = "Choose the NG local addresses"
    purpose = "Pick which of the node's IP addresses the gNodeB uses for NG towards the AMF: signalling (SCTP) and user data (NG-U)."
    disruption = "service"
    keywords = "ng local address sctp amf ng-u gtp user plane control plane localsctpendpoint localipendpoint"

    def live(self, c, t):
        s, _ = sctp_of(c, "NG")
        return [x for x in (cucp(c), s, self._lie(c)) if x]

    def _lie(self, c: Ctx) -> str | None:
        up = cuup(c)
        er = endpoint_res(c, up)
        for x in c.kids(er, "LocalIpEndpoint") if er else []:
            if "NG" in [str(i).upper() for i in c.a(x).get("interfaceList") or []]:
                return x
        return None

    def intro(self, c, t):
        s, how = sctp_of(c, "NG")
        u = sctp_users(c).get(s, []) if s else []
        rows = [{"label": "NG signalling (SCTP)", "value": (f"{short(s)} · {addr_label(c, sctp_addr(c, s))} port {c.a(s).get('portNumber')}"
                                                           f" · from {how}" + (f" · also used by {', '.join(x for x in u if x != 'CU-CP NG')}" if len(u) > 1 else "")
                                                           if s else "no NG local endpoint yet")}]
        if cuup(c):
            lie = self._lie(c)
            rows.append({"label": "NG user plane (NG-U)", "value": (f"{short(lie)} · {addr_label(c, (_refs(c.a(lie).get('addressRef')) or [None])[0])}"
                                                                    f" · interfaces {', '.join(c.a(lie).get('interfaceList') or [])}" if lie else "no CU-UP local IP endpoint lists NG")})
        rows.append({"label": "AMFs", "value": ", ".join(f"{o['label']} ({o.get('sub')})" for o in amf_opts(c)) or "none"})
        return rows

    def groups(self, c, t):
        return [{"key": "cp", "title": "NG signalling", "sub": "The CU-CP's local SCTP endpoint for NG"},
                {"key": "up", "title": "NG user plane", "sub": "The CU-UP's local IP endpoint for NG-U"}]

    def fields(self, c, t):
        s, _ = sctp_of(c, "NG")
        out: list[dict] = []
        if lse_of(c, "NG") and s:
            u = [x for x in sctp_users(c).get(s, []) if x != "CU-CP NG"]
            out.append(F("cp", "NG signalling address", "choice", sctp_addr(c, s), group="cp", options=addr_opts(c),
                         doc={"q": "RtnSctp:SctpEndpoint", "attr": "localIpAddress"}, current=addr_ip(c, sctp_addr(c, s))))
            if u:
                out.append(F("split", f"Give NG its own SCTP endpoint ({short(s)} also carries {', '.join(u)})", "bool", True, group="cp",
                             help="On: a new SctpEndpoint on the chosen address takes over NG (at the next node restart) and the "
                                  f"other users stay where they are. Off: {short(s)} itself moves, and {', '.join(u)} with it."))
        else:
            out += sctp_fields(c, "NG", "ng", "cp")
        if cuup(c):
            lie = self._lie(c)
            cur = (_refs(c.a(lie).get("addressRef")) or [None])[0] if lie else None
            out.append(F("up", "NG user plane address (NG-U)", "choice", cur or addr_default(c), group="up", options=addr_opts(c),
                         doc={"q": "GNBCUUP:LocalIpEndpoint", "attr": "addressRef"}, current=addr_ip(c, cur) if cur else None,
                         help="The model: addressRef and interfaceList take effect at node restart."))
        return out

    def _plan(self, c, t, v, p):
        r = Rel(c, p, "main")
        p.phase("main", "Point NG at the chosen addresses")
        s, _ = sctp_of(c, "NG")
        allowed = {o["value"] for o in addr_opts(c) if not o.get("disabled")}
        parts = []
        lse = lse_of(c, "NG")
        if lse and s:
            cp = v.choice("cp", allowed)
            if not cp:
                return
            old = sctp_addr(c, s)
            u = [x for x in sctp_users(c).get(s, []) if x != "CU-CP NG"]
            port = _int(c.a(s).get("portNumber")) or PORTS["NG"]
            if cp != old:
                if u and v.bool("split", True):
                    if port_clash(c, r, cp, port):
                        port = next(x for x in [PORTS["NG"]] + list(range(PORTS["NG"] + 1, 65535)) if not port_clash(c, r, cp, x))
                    new = r.free_id(TRANSPORT, "SctpEndpoint", SCTP_NAME["NG"])
                    r.create(new, {"localIpAddress": [cp], "portNumber": port, "sctpProfile": c.a(s).get("sctpProfile") or profile_default(c)},
                             f"SCTP endpoint for NG ({addr_ip(c, cp)}:{port})")
                    p.set(lse, {"sctpEndpointRef": new}, c.read(lse), label=f"CU-CP local SCTP endpoint {rid(lse)}")
                    p.derive(short(new), f"{addr_ip(c, cp)} port {port}, profile {short(c.a(s).get('sctpProfile'))}",
                             f"NG gets its own endpoint; {short(s)} keeps carrying {', '.join(u)}.")
                    p.warn("LocalSctpEndpoint.sctpEndpointRef takes effect at the next node restart (model): NG keeps using "
                           f"{addr_ip(c, old)} until then. This task does not restart the node.", "danger")
                else:
                    clash = port_clash(c, r, cp, port, skip=s)
                    if clash:
                        p.err(f"{short(clash)} already uses port {port} on {addr_ip(c, cp)}.", "cp")
                        return
                    p.set(s, {"localIpAddress": [cp]}, c.read(s), label=f"SCTP endpoint {rid(s)}")
                    p.warn("NG to the AMF is set up again from the new address: standalone (SA) UEs lose service for a few seconds."
                           + (f" {', '.join(u)} move with it." if u else ""), "danger" if u else "warn")
                parts.append(f"NG signalling from {addr_ip(c, cp)}")
                for o in c.of("TermPointToAmf"):
                    _, prob = route_to(c, cp, c.a(o).get("ipv4Address1") or "", "NG")
                    if prob:
                        p.warn(prob, "danger")
        else:
            r.phase = "main"
            lse, addr = ensure_lse(c, p, r, v, "NG", "ng")
            if not lse:
                return
            parts.append(f"a new NG local endpoint on {addr_ip(c, addr)}")
        if cuup(c) and v.v.get("up") not in (None, ""):
            up = v.choice("up", allowed)
            if not up:
                return
            parts += self._up(c, p, r, up)
        if p.errors:
            return
        p.summary = (", ".join(parts) + ".") if parts else "NG already uses these addresses."
        p.summary = p.summary[0].upper() + p.summary[1:]

    def _up(self, c: Ctx, p: Plan, r: Rel, up: str) -> list[str]:
        fn = cuup(c)
        lie = self._lie(c)
        cur = (_refs(c.a(lie).get("addressRef")) or [None])[0] if lie else None
        if cur == up:
            return []
        er = endpoint_res(c, fn)
        if not er:
            er = r.free_id(fn, "EndpointResource", "1")
            r.create(er, {}, "CU-UP endpoint resource")
            p.set(fn, {"endpointResourceRef": er}, c.read(fn), label="GNBCUUPFunction")
        same = next((x for x in c.kids(er, "LocalIpEndpoint") if x != lie and up in _refs(c.a(x).get("addressRef"))), None)
        if lie:
            ifs = [str(i).upper() for i in c.read(lie).get("interfaceList") or []]
            rest = [i for i in ifs if i != "NG"]
        else:
            rest = []
        if same:
            ifs2 = list(c.read(same).get("interfaceList") or [])
            p.set(same, {"interfaceList": ifs2 + ["NG"]}, c.read(same), label=f"CU-UP local IP endpoint {rid(same)}")
            if lie and rest:
                p.set(lie, {"interfaceList": rest}, c.read(lie), label=f"CU-UP local IP endpoint {rid(lie)}")
            elif lie:
                p.delete(lie, label=f"CU-UP local IP endpoint {rid(lie)} (it listed only NG)")
            p.derive("NG-U", f"added to {short(same)}", "The model: addressRef 'Must be unique among LocalIpEndpoint MO instances "
                     "under EndpointResource', so NG joins the endpoint that already has this address.")
        elif lie and not rest:
            p.set(lie, {"addressRef": [up]}, c.read(lie), label=f"CU-UP local IP endpoint {rid(lie)}")
        else:
            new = r.free_id(er, "LocalIpEndpoint", "NG")
            if lie:
                p.set(lie, {"interfaceList": rest}, c.read(lie), label=f"CU-UP local IP endpoint {rid(lie)}")
            r.create(new, {"addressRef": [up], "interfaceList": ["NG"]}, f"CU-UP local IP endpoint for NG-U ({addr_ip(c, up)})")
            p.derive(short(new), f"NG-U on {addr_ip(c, up)}", (f"{short(lie)} also carries {', '.join(rest)}: they stay on its address and "
                     "NG gets an endpoint of its own." if lie else "No CU-UP local IP endpoint listed NG.")
                     + " The model: interfaceList 'Interface must be unique across LocalIpEndpoints under EndpointResource'.")
        p.warn("The CU-UP's addressRef / interfaceList take effect at the next node restart (model). This task does not restart the node.", "danger")
        return [f"NG user plane from {addr_ip(c, up)} (after a node restart)"]


# ======================================================================= Xn: a neighbour gNodeB
def ext_gnb_label(c: Ctx, x: str) -> str:
    a = c.a(x)
    return f"gNB {a.get('gNBId')} ({ptxt(a.get('pLMNId'))})"


@register
class NeighbourGnb(NrNetTask):
    id = "xn-neighbour"
    title = "Add a neighbour gNodeB (Xn)"
    purpose = ("Define another gNodeB, its Xn link and its NR cells, with NR handover relations from this node's NR cells "
               "(the Xn local endpoint and the NR frequencies are created when missing).")
    keywords = "neighbour neighbor gnodeb gnb xn nr handover adjacent external nr cell relation externalgnbcucpfunction termpointtognodeb"
    headline = True

    def applicable(self, c):
        if not cucp(c):
            return NO_CUCP
        return None if c.of("NRCellCU") else "This node has no NR cells (NRCellCU) to hand over from."

    def live(self, c, t):
        return [cucp(c)] + c.of("NRCellCU")

    def intro(self, c, t):
        fn = cucp(c)
        a = c.a(fn)
        s, how = sctp_of(c, "XN")
        ext = c.of("ExternalGNBCUCPFunction")
        return [{"label": "This gNodeB", "value": f"gNB ID {a.get('gNBId')} ({a.get('gNBIdLength') or 22} bits) · PLMN {ptxt(a.get('pLMNId'))}"},
                {"label": "Xn from", "value": f"{short(s)} · {addr_label(c, sctp_addr(c, s))} port {c.a(s).get('portNumber')}" if s
                 else "no Xn local endpoint yet: the form below adds it"},
                {"label": "Neighbour gNodeBs", "value": ", ".join(ext_gnb_label(c, x) for x in ext[:8]) or "none yet"},
                {"label": "NR cells here", "value": "; ".join(f"{x['name']}: PCI {x['pci']}, {freq_text(x['fi'])}" for x in nr_cells(c))}]

    def groups(self, c, t):
        g = [{"key": "gnb", "title": "The neighbour gNodeB", "sub": "Its identity and Xn address"},
             {"key": "xn", "title": "Xn local endpoint", "sub": "The CU-CP has no local SCTP endpoint for Xn yet"}]
        for i in range(1, NR_SLOTS + 1):
            g.append({"key": f"n{i}", "title": f"Its NR cell {i}", "sub": "Cell ID, PCI, TAC and SSB frequency" if i == 1 else
                      "Appears when the previous cell has an ID. Leave the ID empty to stop."})
        g.append({"key": "local", "title": "Handover from this node's NR cells", "sub": "A relation from each ticked cell to every neighbour cell"})
        return g

    def fields(self, c, t):
        fn = cucp(c)
        a = c.a(fn)
        cells = nr_cells(c)
        first = next((x for x in cells if x["admin"] == "UNLOCKED"), cells[0])
        qe, qt, qx, qf = "GNBCUCP:ExternalGNBCUCPFunction", "GNBCUCP:TermPointToGNodeB", "GNBCUCP:ExternalNRCellCU", "GNBCUCP:NRFrequency"
        glen = _int(a.get("gNBIdLength")) or 22
        out = [AF(c, qe, "gNBId", "gnbId", "gNB ID", None, group="gnb", help="The neighbour's GNBCUCPFunction.gNBId."),
               AF(c, qe, "gNBIdLength", "gnbLen", "gNB ID length (bits)", glen, group="gnb", help=f"Prefilled with this gNodeB's length ({glen})."),
               F("plmn", "PLMN (MCC-MNC)", "text", ptxt(a.get("pLMNId")), group="gnb", placeholder="315-010", doc={"q": qe, "attr": "pLMNId"},
                 help="Prefilled with this gNodeB's PLMN."),
               AF(c, qt, "ipv4Address", "ip", "Xn address", "", group="gnb", kind="ip", help="The neighbour gNodeB's Xn (SCTP) address.")]
        if not lse_of(c, "XN"):
            out += sctp_fields(c, "XN", "xn", "xn")
        fopts = freq_opts(c)
        fdef = first["freq"] if first["freq"] in {o["value"] for o in fopts} else "new"
        for i in range(1, NR_SLOTS + 1):
            g, sh = f"n{i}", _slot_show("n", i)
            new_sh = ([sh] if isinstance(sh, dict) else list(sh or [])) + [{"key": f"n{i}.freq", "eq": "new"}]
            out += [AF(c, qx, "cellLocalId", f"n{i}.cellId", "NR cell ID", None, group=g, show_if=sh, required=i == 1,
                       help="The neighbour cell's cellLocalId on its gNodeB."),
                    AF(c, qx, "nRPCI", f"n{i}.pci", "NR PCI", None, group=g, show_if=sh),
                    AF(c, qx, "nRTAC", f"n{i}.tac", "NR TAC", first["tac"], group=g, show_if=sh, required=False,
                       help=f"Prefilled with this node's TAC ({first['tac']}). The model: 'If empty, Stand Alone is not supported.'"),
                    F(f"n{i}.freq", "SSB frequency", "enum", fdef, group=g, show_if=sh, options=fopts, doc={"q": qx, "attr": "nRFrequencyRef"},
                      help=f"Prefilled with {first['name']}'s frequency (a same-frequency neighbour)."),
                    AF(c, qf, "arfcnValueNRDl", f"n{i}.ssb", "SSB NR-ARFCN", None, group=g, show_if=new_sh[0] if len(new_sh) == 1 else new_sh,
                       help="The neighbour cell's NRCellDU.ssbFrequency (or ssbFrequencyAutoSelected)."),
                    AF(c, qf, "smtcScs", f"n{i}.scs", "SSB subcarrier spacing", first["fi"].get("scs") or 30, group=g,
                       show_if=new_sh[0] if len(new_sh) == 1 else new_sh)]
        for x in cells:
            out.append(F(ckey("from", x["dn"]), f"From {nr_cell_title(x)}", "bool", True, group="local", help=nr_cell_sub(x)))
        out += [AF(c, "GNBCUCP:NRCellRelation", "isHoAllowed", "ho", "Handover allowed", True, group="local"),
                F("unlock", "Bring the Xn link up right away", "bool", True, group="local",
                  help="The Xn termination point is created locked (its address can only be set while locked) and unlocked in a second step.")]
        return out

    def _plan(self, c, t, v, p):
        fn = cucp(c)
        own = c.read(fn)
        gnb_id = v.int("gnbId", 0, 4294967295)
        gnb_len = v.int("gnbLen", 22, 32)
        plmn = parse_gplmn(v, "plmn")
        ip = v.ip("ip")
        if None in (gnb_id, gnb_len, plmn, ip) or p.errors:
            return
        if gnb_id > 2 ** gnb_len - 1:
            p.err(f"With {gnb_len} bits the gNB ID is at most {2 ** gnb_len - 1}.", "gnbId")
            return
        if str(gnb_id) == str(own.get("gNBId")) and psame(plmn, own.get("pLMNId")):
            p.err("That is this gNodeB's own ID and PLMN.", "gnbId")
            return
        # cells first, so the form errors come together
        fopts = {o["value"] for o in freq_opts(c)}
        cells_in = []
        for i in range(1, NR_SLOTS + 1):
            k = f"n{i}"
            if i > 1 and v.v.get(f"{k}.cellId") in (None, ""):
                continue
            cid = v.int(f"{k}.cellId", 0, 16383)
            pci = v.int(f"{k}.pci", 0, 1007)
            tac = v.int(f"{k}.tac", 0, 16777215, required=False)
            fsel = v.choice(f"{k}.freq", fopts)
            if cid is not None and cid > 2 ** (36 - gnb_len) - 1:
                p.err(f"With a {gnb_len}-bit gNB ID the cell ID is at most {2 ** (36 - gnb_len) - 1} (NCI = gNB ID × 2^(36 − "
                      "length) + cell ID, 36 bits).", f"{k}.cellId")
            ssb = scs = None
            if fsel == "new":
                ssb = v.int(f"{k}.ssb", 0, 3279165)
                scs = v.int(f"{k}.scs", ranges=[[15, 15], [30, 30], [120, 120], [240, 240]])
                if ssb is not None and scs is not None and not check_ssb(p, ssb, scs, f"{k}.ssb"):
                    continue
            if None in (cid, pci, fsel) or (fsel == "new" and None in (ssb, scs)):
                continue
            if any(x["cid"] == cid for x in cells_in):
                p.err(f"NR cell ID {cid} is given twice.", f"{k}.cellId")
            cells_in.append({"slot": k, "cid": cid, "pci": pci, "tac": tac, "fsel": fsel, "ssb": ssb, "scs": scs})
        if p.errors:
            return
        if not cells_in:
            p.err("Give at least the first NR cell.", "n1.cellId")
            return
        own_cells = nr_cells(c)
        local = [x for x in own_cells if v.bool(ckey("from", x["dn"]), True)]
        if not local:
            p.err("Tick at least one of this node's NR cells to hand over from.", ckey("from", own_cells[0]["dn"]))
            return
        ho = v.bool("ho", True)
        r = Rel(c, p, "prepare")
        p.phase("prepare", "Create the Xn local endpoint first", role="prepare")
        lse, addr = ensure_lse(c, p, r, v, "XN", "xn")
        if not lse or p.errors:
            return
        r.phase = "main"
        p.phase("main", "Create the neighbour gNodeB, its Xn link and NR cells, and the handover relations")
        net = ensure_nrnet(c, p, r)
        name = f"{plmn['mcc']}{plmn['mnc']}-{gnb_id}"
        ext = next((x for x in c.of("ExternalGNBCUCPFunction")
                    if str(c.a(x).get("gNBId")) == str(gnb_id) and psame(c.a(x).get("pLMNId"), plmn)), None)
        if ext:
            p.note(f"gNB {gnb_id} ({ptxt(plmn)}) already exists as {short(ext)}: it is reused and only what is missing is added.")
            if str(c.a(ext).get("gNBIdLength") or 22) != str(gnb_len):
                p.err(f"{short(ext)} has gNBIdLength {c.a(ext).get('gNBIdLength') or 22} (restricted: set only when it is created); "
                      "remove it first to use another length.", "gnbLen")
                return
        else:
            if not r.room(net, "ExternalGNBCUCPFunction", "the neighbour"):
                return
            ext = r.free_id(net, "ExternalGNBCUCPFunction", name)
            attrs: dict[str, Any] = {"gNBId": gnb_id, "pLMNId": plmn}
            if gnb_len != _int(_model_default(c, "GNBCUCP:ExternalGNBCUCPFunction", "gNBIdLength")):
                attrs["gNBIdLength"] = gnb_len
            r.create(ext, attrs, f"Neighbour gNodeB {gnb_id} ({ptxt(plmn)}, {gnb_len}-bit ID)")
            p.derive(f"ExternalGNBCUCPFunction={rid(ext)}", f"gNB ID {gnb_id}, {gnb_len} bits, PLMN {ptxt(plmn)}",
                     "Named <MCC><MNC>-<gNB ID> so the name says which gNodeB it is (the node itself names the ones it learns "
                     "auto<mcc>_<mnc>_<mncLength>_<gNodeBId>). gNBId and gNBIdLength are restricted: set only when it is created (model).")
        # the Xn link
        tps = r.kids(ext, "TermPointToGNodeB")
        tp = tps[0] if tps else f"{ext},TermPointToGNodeB=1"
        if not tps:
            r.create(tp, {"ipv4Address": ip, "administrativeState": "LOCKED"}, f"Xn link to gNB {gnb_id} ({ip})")
            p.derive("TermPointToGNodeB=1", f"created LOCKED, ipv4Address {ip}",
                     "The model: ipv4Address — 'Value can only be changed if administrativeState is LOCKED.' It is unlocked last.")
        elif c.a(tp).get("ipv4Address") != ip:
            if p.set(tp, {"ipv4Address": ip}, c.read(tp), label=f"Xn link to gNB {gnb_id}"):
                p.lock(tp, f"Xn link {rid(ext)}", "The model allows TermPointToGNodeB.ipv4Address to change only while it is LOCKED.")
        if v.bool("unlock", True) and tp not in c.mos:
            unlock_new(p, tp, f"Xn link to gNB {gnb_id}", "Bring the Xn link up")
        elif v.bool("unlock", True) and c.a(tp).get("administrativeState") != "UNLOCKED" and not p.locks:
            p.phase("services", "Bring the Xn link up", role="services")
            p.set(tp, {"administrativeState": "UNLOCKED"}, c.read(tp), label=f"Xn link to gNB {gnb_id}", phase="services")
        path, prob = route_to(c, addr, ip, "Xn")
        if prob:
            p.warn(prob, "danger")
        elif path:
            p.derive("Xn path", path, "The address of the CU-CP's Xn SCTP endpoint and the route its router has towards the neighbour.")
        # the neighbour's cells
        ext_cells = []
        for x in cells_in:
            fld = f"{x['slot']}.freq"
            fq = x["fsel"] if x["fsel"] != "new" else nr_freq(c, p, r, x["ssb"], x["scs"], f"{x['slot']}.ssb")
            if not fq:
                continue
            fi = freq_info(c, r, fq)
            attrs = {"cellLocalId": x["cid"], "nRPCI": x["pci"], "nRTAC": x["tac"], "nRFrequencyRef": fq, "plmnIdList": [plmn]}
            ex = next((d for d in r.kids(ext, "ExternalNRCellCU") if str(r.attrs(d).get("cellLocalId")) == str(x["cid"])), None)
            if ex:
                cur = c.read(ex)
                if cur.get("nRFrequencyRef") != fq:
                    p.err(f"NR cell {x['cid']} exists on another frequency ({short(cur.get('nRFrequencyRef'))}); remove the "
                          "neighbour first or pick that frequency.", fld)
                    continue
                p.set(ex, {k: attrs[k] for k in ("nRPCI", "nRTAC") if attrs[k] is not None}, cur, label=f"NR cell {x['cid']} of gNB {gnb_id}")
            else:
                if not r.room(ext, "ExternalNRCellCU", f"NR cell {x['cid']}"):
                    continue
                ex = r.free_id(ext, "ExternalNRCellCU", f"{gnb_id}-{x['cid']}")
                r.create(ex, attrs, f"NR cell {x['cid']} of gNB {gnb_id} (PCI {x['pci']}, SSB {fi['ssb']})")
            ext_cells.append((x, ex, fi))
            for li in own_cells:
                if li["fi"].get("ssb") == fi["ssb"] and li["pci"] == x["pci"]:
                    p.warn(f"NR cell {x['cid']} of gNB {gnb_id} uses PCI {x['pci']} on SSB {fi['ssb']}, like {li['name']}: PCI collision "
                           "(UEs cannot tell the two cells apart).", "danger")
            for o in c.of("ExternalNRCellCU"):
                if parent(o) == ext:
                    continue
                oa = c.a(o)
                if _int(oa.get("nRPCI")) == x["pci"] and _int(freq_info(c, None, oa.get("nRFrequencyRef")).get("ssb")) == fi["ssb"]:
                    p.warn(f"PCI {x['pci']} on SSB {fi['ssb']} is also used by {short(o)}: PCI confusion for handover.")
        if p.errors or not ext_cells:
            return
        nci = lambda cid: gnb_id * 2 ** (36 - gnb_len) + cid  # noqa: E731
        p.derive("Neighbour NR cells", ", ".join(f"{x['cid']} (NCI {nci(x['cid'])}, PCI {x['pci']}, SSB {fi['ssb']})" for x, _, fi in ext_cells),
                 "NCI = gNB ID × 2^(36 − gNB ID length) + cell ID (model: ExternalNRCellCU). plmnIdList = the neighbour's PLMN; "
                 "the model: 'First element of list defines main PLMN'.")
        n_rel = 0
        for li in local:
            for x, ex, fi in ext_cells:
                fr = nr_freq_rel(c, p, r, li["dn"], fi["dn"])
                if not fr:
                    continue
                rel = next((d for d in r.kids(li["dn"], "NRCellRelation") if r.attrs(d).get("nRCellRef") == ex), None)
                if rel:
                    if not ho or r.attrs(rel).get("isHoAllowed") in (False, "false"):
                        p.set(rel, {"isHoAllowed": ho}, c.read(rel), label=f"NR relation {li['name']} → gNB {gnb_id} cell {x['cid']}")
                    n_rel += 1
                    continue
                if not r.room(li["dn"], "NRCellRelation", f"NR cell {x['cid']}"):
                    continue
                attrs = {"nRCellRef": ex, "nRFreqRelationRef": fr}
                if not ho:
                    attrs["isHoAllowed"] = False
                r.create(r.free_id(li["dn"], "NRCellRelation", f"{gnb_id}-{x['cid']}"), attrs,
                         f"NR relation {li['name']} → gNB {gnb_id} cell {x['cid']}")
                n_rel += 1
        p.derive("Handover relations", f"{n_rel} (isHoAllowed {'true' if ho else 'false'})",
                 "One NRCellRelation per ticked cell and neighbour cell, with nRFreqRelationRef to the cell's NRFreqRelation for the "
                 "neighbour's frequency (model: 'Reference to NRFreqRelation MO under the same parent NRCellCU').")
        p.summary = (f"Neighbour gNB {gnb_id} ({ptxt(plmn)}) at {ip}: {len(ext_cells)} NR cell{'s' if len(ext_cells) != 1 else ''} "
                     f"and {n_rel} handover relation{'s' if n_rel != 1 else ''}.")
        p.note(f"The other gNodeB needs this one defined too (or ANR there): gNB ID {own.get('gNBId')} ({own.get('gNBIdLength') or 22} bits), "
               f"PLMN {ptxt(own.get('pLMNId'))}, Xn address {addr_ip(c, addr) or '—'}, and the NR cells' cell ID, PCI and SSB frequency.")


# ======================================================================= NR -> LTE: LTE neighbours of the NR cells
def eunet_cu(c: Ctx) -> str | None:
    fn = cucp(c)
    kids = c.kids(fn, "EUtraNetwork") if fn else []
    return kids[0] if kids else None


@register
class NrLteNeighbour(NrNetTask):
    id = "nr-lte-neighbour"
    title = "Add LTE neighbours of the NR cells"
    purpose = ("Define an eNodeB and its LTE cells on the gNodeB side, with NR-to-LTE handover relations from this node's NR "
               "cells. One choice fills everything from this node's own eNodeB.")
    keywords = "nr lte neighbour neighbor eutran irat handover externalenodebfunction externaleutrancell eutranfreqrelation eutrancellrelation 5g 4g"

    def applicable(self, c):
        return NeighbourGnb.applicable(self, c)

    def live(self, c, t):
        return [cucp(c)] + c.of("NRCellCU") + _cells(c)

    def intro(self, c, t):
        ext = c.of("ExternalENodeBFunction", cucp(c))
        rows = [{"label": "LTE neighbours of the NR cells", "value": ", ".join(
            f"eNB {c.a(x).get('eNodeBId')} ({len(c.kids(x, 'ExternalEUtranCell'))} cells)" for x in ext[:8]) or "none yet"}]
        if c.exists(ENB):
            a = c.a(ENB)
            rows.append({"label": "This node's eNodeB", "value": f"eNB ID {a.get('eNBId')} · PLMN {plmn_txt(a.get('eNodeBPlmnId'))} · "
                         f"{len(_cells(c))} LTE cells"})
        for x in nr_cells(c):
            rows.append({"label": nr_cell_title(x), "value": f"{len(c.kids(x['dn'], 'EUtranCellRelation'))} LTE relations, "
                         f"{len(c.kids(x['dn'], 'EUtranFreqRelation'))} LTE frequencies"})
        return rows

    def groups(self, c, t):
        g = [{"key": "enb", "title": "The eNodeB", "sub": "This node's own, or another one"}]
        for i in range(1, LTE_SLOTS + 1):
            g.append({"key": f"c{i}", "title": f"Its LTE cell {i}", "sub": "Cell ID, PCI, TAC and EARFCN" if i == 1 else
                      "Appears when the previous cell has an ID. Leave the ID empty to stop."})
        g += [{"key": "own", "title": "This node's LTE cells", "sub": "Each ticked cell becomes a neighbour"},
              {"key": "local", "title": "Handover from this node's NR cells", "sub": "A relation from each ticked NR cell to every LTE cell"}]
        return g

    def fields(self, c, t):
        has_own = c.exists(ENB) and bool(_cells(c))
        qe, qx, qf = "GNBCUCP:ExternalENodeBFunction", "GNBCUCP:ExternalEUtranCell", "GNBCUCP:EUtranFrequency"
        oth = {"key": "mode", "eq": "other"}
        fn = cucp(c)
        out = [F("mode", "The eNodeB is", "choice", "own" if has_own else "other", group="enb", options=[
                   opt("own", "This node's eNodeB", f"eNB ID {c.a(ENB).get('eNBId')}: its identity and cells are taken from its configuration"
                       if has_own else None, disabled=None if has_own else "This node has no LTE cells."),
                   opt("other", "Another eNodeB", "Enter its eNB ID, PLMN and cells")]),
               AF(c, qe, "eNodeBId", "enbId", "eNB ID", None, group="enb", show_if=oth, help="The neighbour's ENodeBFunction.eNBId."),
               F("plmn", "PLMN (MCC-MNC)", "text", ptxt(c.a(fn).get("pLMNId")), group="enb", show_if=oth, placeholder="315-010",
                 doc={"q": qe, "attr": "pLMNId"}, help="Prefilled with this gNodeB's PLMN.")]
        first = cinfo(c, _cells(c)[0]) if has_own else {"tac": None, "earfcn": None, "name": ""}
        for i in range(1, LTE_SLOTS + 1):
            g, sh = f"c{i}", _slot_show("c", i, "mode", "other")
            out += [AF(c, qx, "cellLocalId", f"c{i}.cellId", "Cell ID", None, group=g, show_if=sh, required=i == 1,
                       help="The LTE cell's cellId (the last part of its ECGI)."),
                    AF(c, qx, "physicalLayerCellId", f"c{i}.pci", "PCI", None, group=g, show_if=sh),
                    AF(c, qx, "tac", f"c{i}.tac", "TAC", first["tac"], group=g, show_if=sh),
                    AF(c, qf, "arfcnValueEUtranDl", f"c{i}.earfcn", "Downlink EARFCN", first["earfcn"], group=g, show_if=sh)]
        for dn in _cells(c) if has_own else []:
            ci = cinfo(c, dn)
            out.append(F(ckey("lte", dn), f"Include {cell_title(ci)}", "bool", True, group="own", help=cell_sub(ci),
                         show_if={"key": "mode", "eq": "own"}))
        for x in nr_cells(c):
            out.append(F(ckey("from", x["dn"]), f"From {nr_cell_title(x)}", "bool", True, group="local", help=nr_cell_sub(x)))
        out += [AF(c, "GNBCUCP:EUtranCellRelation", "isHoAllowed", "ho", "Handover allowed", True, group="local"),
                F("x2", "Also define the X2 termination point (TermPointToENodeB)", "bool", False, group="local",
                  doc={"q": "GNBCUCP:TermPointToENodeB", "attr": "administrativeState"},
                  help="Only EN-DC uses X2 between the gNodeB and the eNodeB, and the eNodeB sets it up: the gNodeB creates its side "
                       "by itself. Handover from NR to LTE goes through the core (NG and S1), not X2.")]
        return out

    def _plan(self, c, t, v, p):
        mode = v.choice("mode", {"own", "other"}, default="own" if c.exists(ENB) and _cells(c) else "other")
        if not mode:
            return
        cells_in: list[dict] = []
        if mode == "own":
            if not c.exists(ENB) or not _cells(c):
                p.err("This node has no LTE cells.", "mode")
                return
            ea = c.read(ENB)
            enb_id, plmn = _int(ea.get("eNBId")), gplmn(ea.get("eNodeBPlmnId"))
            if enb_id is None or not plmn:
                p.err("ENodeBFunction has no eNBId / eNodeBPlmnId.", "mode")
                return
            for dn in _cells(c):
                if not v.bool(ckey("lte", dn), True):
                    continue
                ci = cinfo(c, dn, live=True)
                if None in (ci["cellId"], ci["earfcn"]) or ci["pci"] == "—":
                    p.warn(f"{ci['name']} has no cellId, EARFCN or PCI: it is left out.")
                    continue
                cells_in.append({"slot": ckey("lte", dn), "cid": ci["cellId"], "pci": ci["pci"], "tac": _int(ci["tac"]) or 0,
                                 "ear": ci["earfcn"], "name": ci["name"]})
            if not cells_in:
                p.err("Tick at least one of this node's LTE cells.", ckey("lte", _cells(c)[0]))
                return
            src = "this node's eNodeB (ENodeBFunction and its cells)"
        else:
            enb_id = v.int("enbId", 0, 1048575)
            plmn = parse_gplmn(v, "plmn")
            for i in range(1, LTE_SLOTS + 1):
                k = f"c{i}"
                if i > 1 and v.v.get(f"{k}.cellId") in (None, ""):
                    continue
                cid, pci = v.int(f"{k}.cellId", 0, 255), v.int(f"{k}.pci", 0, 503)
                tac = v.int(f"{k}.tac", 0, 65535)
                ear = v.int(f"{k}.earfcn", ranges=[[0, 17999], [36000, 262143]])
                if None in (cid, pci, tac, ear):
                    continue
                if any(x["cid"] == cid for x in cells_in):
                    p.err(f"Cell ID {cid} is given twice.", f"{k}.cellId")
                cells_in.append({"slot": f"{k}.cellId", "cid": cid, "pci": pci, "tac": tac, "ear": ear, "name": f"cell {cid}"})
            if enb_id is None or plmn is None or p.errors:
                return
            if not cells_in:
                p.err("Give at least the first LTE cell.", "c1.cellId")
                return
            src = "you"
        own = nr_cells(c)
        local = [x for x in own if v.bool(ckey("from", x["dn"]), True)]
        if not local:
            p.err("Tick at least one of this node's NR cells to hand over from.", ckey("from", own[0]["dn"]))
            return
        ho = v.bool("ho", True)
        fn = cucp(c)
        r = Rel(c, p, "main")
        p.phase("main", "Create the eNodeB, its LTE cells and frequencies, and the NR-to-LTE relations")
        net = eunet_cu(c)
        if not net:
            net = f"{fn},EUtraNetwork=1"
            r.create(net, {}, "E-UTRA network of the CU-CP (holds the LTE frequencies and eNodeBs)")
            p.derive("EUtraNetwork=1 (CU-CP)", "new", "The CU-CP has none yet (model: 'When created by the system, the RDN of this MO is EUtraNetwork=1').")
        name = f"{plmn['mcc']}{plmn['mnc']}-{enb_id}"
        ext = next((x for x in r.kids(net, "ExternalENodeBFunction") if str(c.a(x).get("eNodeBId")) == str(enb_id)
                    and (not c.a(x).get("pLMNId") or psame(c.a(x).get("pLMNId"), plmn))), None)
        if ext:
            p.note(f"eNB {enb_id} already exists on the gNodeB side as {short(ext)}: it is reused and only what is missing is added.")
            if not c.a(ext).get("pLMNId"):
                p.set(ext, {"pLMNId": plmn}, c.read(ext), label=f"LTE neighbour eNB {enb_id}")
        else:
            if not r.room(net, "ExternalENodeBFunction", "the eNodeB"):
                return
            ext = r.free_id(net, "ExternalENodeBFunction", name)
            r.create(ext, {"eNodeBId": enb_id, "pLMNId": plmn}, f"LTE neighbour eNB {enb_id} ({ptxt(plmn)})")
            p.derive(f"ExternalENodeBFunction={rid(ext)}", f"eNB ID {enb_id}, PLMN {ptxt(plmn)}",
                     f"From {src}. Named <MCC><MNC>-<eNB ID> (the node names the ones it learns auto<mcc>_<mnc>_<mncLength>_<eNodeBId>). "
                     "eNodeBId is restricted: set only when it is created (model).")
        if v.bool("x2", False) and not r.kids(ext, "TermPointToENodeB"):
            tp = f"{ext},TermPointToENodeB=1"
            r.create(tp, {"administrativeState": "LOCKED"}, f"X2 termination point to eNB {enb_id}")
            unlock_new(p, tp, f"X2 to eNB {enb_id}", "Unlock the X2 termination point")
            p.derive("TermPointToENodeB=1", "created LOCKED, unlocked last", "It has no address attribute (model): the eNodeB sets X2 up "
                     "towards the gNodeB.")
        # frequencies and cells
        ext_cells = []
        for x in cells_in:
            fq = next((d for d in r.kids(net, "EUtranFrequency") if str(r.attrs(d).get("arfcnValueEUtranDl")) == str(x["ear"])), None)
            if not fq:
                fq = f"{net},EUtranFrequency={x['ear']}"
                if r.exists(fq):
                    p.err(f"{short(fq)} exists with arfcnValueEUtranDl {r.attrs(fq).get('arfcnValueEUtranDl')}: fix it first "
                          "(model: 'RDN must match attribute arfcnValueEUtranDl').", x["slot"])
                    continue
                if not r.room(net, "EUtranFrequency", f"EARFCN {x['ear']}"):
                    continue
                r.create(fq, {"arfcnValueEUtranDl": x["ear"]}, f"LTE frequency EARFCN {x['ear']} (CU-CP)")
                p.derive(f"EUtranFrequency={x['ear']} (CU-CP)", "new, named after its EARFCN", "The model: 'RDN must match attribute arfcnValueEUtranDl.'")
            attrs = {"cellLocalId": x["cid"], "physicalLayerCellId": x["pci"], "tac": x["tac"], "eUtranFrequencyRef": fq}
            ex = next((d for d in r.kids(ext, "ExternalEUtranCell") if str(r.attrs(d).get("cellLocalId") if r.attrs(d).get("cellLocalId") is not None
                                                                          else r.attrs(d).get("localCellId")) == str(x["cid"])), None)
            if ex is None and ext in c.mos:   # the generator / older nodes may name them <eNB>-<cell> without cellLocalId
                ex = next((d for d in r.kids(ext, "ExternalEUtranCell") if rid(d) == f"{enb_id}-{x['cid']}"), None)
            if ex:
                cur = c.read(ex)
                want = {k: attrs[k] for k in ("physicalLayerCellId", "tac", "eUtranFrequencyRef", "cellLocalId")}
                p.set(ex, want, cur, label=f"LTE cell {x['cid']} of eNB {enb_id}")
            else:
                if not r.room(ext, "ExternalEUtranCell", f"cell {x['cid']}"):
                    continue
                ex = r.free_id(ext, "ExternalEUtranCell", f"{enb_id}-{x['cid']}")
                r.create(ex, attrs, f"LTE cell {x['cid']} of eNB {enb_id} (PCI {x['pci']}, EARFCN {x['ear']})")
            ext_cells.append((x, ex, fq))
        if p.errors or not ext_cells:
            return
        p.derive("LTE cells", ", ".join(f"{x['cid']} (PCI {x['pci']}, TAC {x['tac']}, EARFCN {x['ear']})" for x, _, _ in ext_cells),
                 f"From {src}.")
        n_rel = 0
        for li in local:
            for x, ex, fq in ext_cells:
                fr = next((d for d in r.kids(li["dn"], "EUtranFreqRelation") if r.attrs(d).get("eUtranFrequencyRef") == fq), None)
                if not fr:
                    if not r.room(li["dn"], "EUtranFreqRelation", f"EARFCN {x['ear']}"):
                        continue
                    prio, why = cu_prio(c, r, li["dn"], "EUTRA")
                    attrs = {"eUtranFrequencyRef": fq}
                    if prio != _int(_model_default(c, "GNBCUCP:EUtranFreqRelation", "cellReselectionPriority")):
                        attrs["cellReselectionPriority"] = prio
                    fr = r.free_id(li["dn"], "EUtranFreqRelation", str(x["ear"]))
                    r.create(fr, attrs, f"LTE frequency relation {li['name']} → EARFCN {x['ear']}")
                    p.derive(f"{li['name']} → EARFCN {x['ear']}: cellReselectionPriority", prio, f"Idle-mode priority of LTE on this NR cell: {why}.")
                rel = next((d for d in r.kids(li["dn"], "EUtranCellRelation") if r.attrs(d).get("neighborCellRef") == ex), None)
                if rel:
                    if not ho or r.attrs(rel).get("isHoAllowed") in (False, "false"):
                        p.set(rel, {"isHoAllowed": ho}, c.read(rel), label=f"LTE relation {li['name']} → cell {x['cid']}")
                    n_rel += 1
                    continue
                if not r.room(li["dn"], "EUtranCellRelation", f"LTE cell {x['cid']}"):
                    continue
                attrs = {"neighborCellRef": ex}
                if not ho:
                    attrs["isHoAllowed"] = False
                r.create(r.free_id(li["dn"], "EUtranCellRelation", f"{enb_id}-{x['cid']}"), attrs,
                         f"LTE relation {li['name']} → eNB {enb_id} cell {x['cid']}")
                n_rel += 1
        p.derive("NR-to-LTE relations", f"{n_rel} (isHoAllowed {'true' if ho else 'false'})", "One EUtranCellRelation per ticked NR "
                 "cell and LTE cell; the EUtranFreqRelation for the LTE frequency is created when the NR cell has none.")
        p.summary = (f"LTE neighbour eNB {enb_id} ({ptxt(plmn)}{', this node' if mode == 'own' else ''}): {len(ext_cells)} LTE "
                     f"cell{'s' if len(ext_cells) != 1 else ''} and {n_rel} NR-to-LTE relation{'s' if n_rel != 1 else ''}.")
        if mode == "own":
            ks = "CXC4012385"
            dn = f"{ME},SystemFunctions=1,Lm=1,FeatureState={ks}"
            if dn in c.mos:
                need_feature(c, p, dn, "incoming handover from NR into this node's LTE cells", False, default=False)
        p.note("Handover from NR to LTE (5GS to EPS) needs the AMF and the MME connected (N26) and LTE measurement settings in "
               "the NR cells (UeMeasControl); idle-mode reselection uses the priorities of the EUtranFreqRelation (SIB5).")


# ======================================================================= LTE -> NR relations (mobility), beyond EN-DC
def nkey(x: str) -> str:
    return f"nr.{rid(parent(x))}.{rid(x)}"


def gutran_cells(c: Ctx) -> list[str]:
    return c.of("ExternalGUtranCell")


def gcell_info(c: Ctx, x: str) -> dict:
    a = c.a(x)
    ext = parent(x)
    ea = c.a(ext)
    sf = a.get("gUtranSyncSignalFrequencyRef")
    sa = c.a(sf) if sf else {}
    try:
        pci = int(a.get("physicalLayerCellIdGroup")) * 3 + int(a.get("physicalLayerSubCellId"))
    except (TypeError, ValueError):
        pci = None
    own = cucp(c)
    local = bool(own) and str(c.a(own).get("gNBId")) == str(ea.get("gNodeBId"))
    return {"dn": x, "gnb": ea.get("gNodeBId"), "cid": a.get("localCellId"), "pci": pci, "tac": a.get("nRTAC"), "sf": sf,
            "ssb": _int(sa.get("arfcn")), "scs": _int(sa.get("smtcScs")), "band": sa.get("band"), "local": local}


@register
class LteNrRelations(RanTask):
    id = "lte-nr-relations"
    title = "Add NR relations to LTE cells (mobility)"
    category = CAT
    purpose = ("Give LTE cells frequency and cell relations to NR cells the eNodeB already knows (from EN-DC or ANR), for "
               "measurements and mobility towards NR, and set the idle-mode priority of NR.")
    keywords = "lte nr relation gutranfreqrelation gutrancellrelation mobility reselection 5g sa endc anchor priority"

    def applicable(self, c):
        if not c.exists(ENB) or not _cells(c):
            return "This node has no LTE cells."
        return None if gutran_cells(c) else ("The eNodeB knows no NR cells (ExternalGUtranCell): define the gNodeB with "
                                             "'Set up EN-DC (LTE anchor + NR)' first.")

    def live(self, c, t):
        return _cells(c)

    def intro(self, c, t):
        rows = []
        for dn in _cells(c):
            rels = [cr for fr in c.kids(dn, "GUtranFreqRelation") for cr in c.kids(fr, "GUtranCellRelation")]
            rows.append({"label": cell_title(cinfo(c, dn)), "value": f"{len(c.kids(dn, 'GUtranFreqRelation'))} NR frequency relations, "
                         f"{len(rels)} NR cell relations"})
        rows.append({"label": "Known NR cells", "value": str(len(gutran_cells(c)))})
        return rows

    def groups(self, c, t):
        return [{"key": "nr", "title": "NR cells", "sub": "Known to the eNodeB (ExternalGUtranCell)"},
                {"key": "lte", "title": "From these LTE cells", "sub": "Each gets a relation to every ticked NR cell"},
                {"key": "opts", "title": "Idle-mode priority of NR", "sub": "GUtranFreqRelation.cellReselectionPriority"}]

    def fields(self, c, t):
        out = []
        for x in gutran_cells(c):
            g = gcell_info(c, x)
            have = [rcls(parent(parent(d))) + "=" + rid(parent(parent(d))) for d, attr, _ in c.refs_to(x) if rcls(d) == "GUtranCellRelation"]
            out.append(F(nkey(x), f"gNB {g['gnb']} cell {g['cid']}" + (" (this node)" if g["local"] else ""), "bool", True, group="nr",
                         help=f"PCI {g['pci'] if g['pci'] is not None else '—'} · TAC {g['tac'] if g['tac'] is not None else '—'} · SSB {g['ssb']} "
                              f"(n{g['band']}, {g['scs']} kHz) · " + (f"relations from {', '.join(sorted(set(have)))}" if have else "no relations yet")))
        for dn in _cells(c):
            ci = cinfo(c, dn)
            out.append(F(ckey("lte", dn), f"From {cell_title(ci)}", "bool", True, group="lte", help=cell_sub(ci)))
        q = "Lrat:GUtranFreqRelation"
        out.append(AF(c, q, "cellReselectionPriority", "prio", "Priority of NR in idle mode (optional)", None, group="opts", required=False,
                      help="Empty: new relations get the model default, moved off a value another RAT uses; existing ones keep theirs. "
                           "Higher than the LTE frequencies' priority sends idle UEs to NR (standalone)."))
        return out

    def _plan(self, c, t, v, p):
        chosen = [x for x in gutran_cells(c) if v.bool(nkey(x), True)]
        cells = [dn for dn in _cells(c) if v.bool(ckey("lte", dn), True)]
        prio = v.int("prio", -1, 7, required=False)
        if not chosen:
            p.err("Tick at least one NR cell.", nkey(gutran_cells(c)[0]))
        if not cells:
            p.err("Tick at least one LTE cell.", ckey("lte", _cells(c)[0]))
        if p.errors:
            return
        r = Rel(c, p, "main")
        p.phase("main", "Create the NR frequency and cell relations")
        n_fr = n_cr = n_set = 0
        for dn in cells:
            ci = cinfo(c, dn, live=True)
            if prio is not None:
                other = {_int(r.attrs(x).get("cellReselectionPriority")) for k in ("EUtranFreqRelation",) + tuple(o for o in OTHER_RAT_RELS if o != "GUtranFreqRelation")
                         for x in r.kids(dn, k)} - {None, -1}
                if prio in other and prio != -1:
                    p.err(f"{ci['name']}: priority {prio} is already used by another RAT on this cell (model: 'equal priorities "
                          "between RATs are not supported').", "prio")
                    continue
            for x in chosen:
                g = gcell_info(c, x)
                if not g["sf"]:
                    p.warn(f"{short(x)} has no SSB frequency (gUtranSyncSignalFrequencyRef): it is left out.")
                    continue
                fr = next((d for d in r.kids(dn, "GUtranFreqRelation") if r.attrs(d).get("gUtranSyncSignalFrequencyRef") == g["sf"]), None)
                if not fr:
                    if not r.room(dn, "GUtranFreqRelation", f"SSB {g['ssb']}"):
                        continue
                    pr, why = (prio, "your value") if prio is not None else _nr_prio(c, r, dn)
                    attrs: dict[str, Any] = {"gUtranSyncSignalFrequencyRef": g["sf"]}
                    if pr != _int(_model_default(c, "Lrat:GUtranFreqRelation", "cellReselectionPriority")):
                        attrs["cellReselectionPriority"] = pr
                    fr = r.free_id(dn, "GUtranFreqRelation", rid(g["sf"]))
                    r.create(fr, attrs, f"NR frequency relation {ci['name']} → SSB {g['ssb']}")
                    p.derive(f"{ci['name']} → SSB {g['ssb']}: cellReselectionPriority", pr, f"Idle-mode priority of NR on this cell: {why}.")
                    n_fr += 1
                elif prio is not None and fr in c.mos:
                    if p.set(fr, {"cellReselectionPriority": prio}, c.read(fr), label=f"NR frequency relation {ci['name']} → SSB {g['ssb']}"):
                        n_set += 1
                if not any(r.attrs(d).get("neighborCellRef") == x for d in r.kids(fr, "GUtranCellRelation")):
                    if r.room(fr, "GUtranCellRelation", f"NR cell {g['cid']}"):
                        r.create(r.free_id(fr, "GUtranCellRelation", f"{g['gnb']}-{g['cid']}"), {"neighborCellRef": x},
                                 f"NR relation {ci['name']} → gNB {g['gnb']} cell {g['cid']}")
                        n_cr += 1
        if p.errors:
            return
        p.summary = (f"{n_fr} NR frequency relation{'s' if n_fr != 1 else ''} and {n_cr} NR cell relation{'s' if n_cr != 1 else ''} "
                     f"on {len(cells)} LTE cell{'s' if len(cells) != 1 else ''}" + (f"; priority {prio} on {n_set} existing" if n_set else "") + ".")
        if n_cr or n_fr:
            p.note("Relations only: EN-DC itself (endcAllowedPlmnList, the 5G indicator, the X2 link) is set up by 'Set up EN-DC'. "
                   "Reselection to NR (standalone) also needs the NR cells to have an NG connection to an AMF.")


# ======================================================================= removing neighbours
def _tidy_note(p: Plan) -> None:
    p.note("Every MO is deleted as its own change (relations, cells and links before the function that holds them), so undo "
           "re-creates each one with the attributes it had, the function first. MOs the system created under them come back "
           "when the link is set up again.")


def _gnb_targets(c: Ctx) -> list[dict]:
    """One option per neighbour gNodeB: the NR side (Xn, ExternalGNBCUCPFunction) when defined, else the LTE side (EN-DC)."""
    out = []
    seen = set()
    for x in c.of("ExternalGNBCUCPFunction"):
        a = c.a(x)
        key = (str(a.get("gNBId")), ptxt(a.get("pLMNId")))
        seen.add(key)
        tps = c.kids(x, "TermPointToGNodeB")
        ta = c.a(tps[0]) if tps else {}
        lte = _lte_twin(c, a.get("gNBId"), a.get("pLMNId"))
        out.append(opt(x, f"gNB {a.get('gNBId')} ({ptxt(a.get('pLMNId'))})", f"Xn · {len(c.kids(x, 'ExternalNRCellCU'))} NR cells"
                       + (f" · {ta.get('ipv4Address')}" if ta.get("ipv4Address") else "") + (" · also on the LTE side (EN-DC)" if lte else ""),
                       (f"Xn {str(ta.get('administrativeState') or '').lower()}, {str(ta.get('operationalState') or '').lower()}".strip(", "),
                        "good" if ta.get("operationalState") == "ENABLED" else "warning") if tps else ("no Xn link", "neutral")))
    own = cucp(c)
    for x in c.of("ExternalGNodeBFunction"):
        a = c.a(x)
        key = (str(a.get("gNodeBId")), ptxt(a.get("gNodeBPlmnId")))
        if key in seen:
            continue
        tps = c.kids(x, "TermPointToGNB")
        ta = c.a(tps[0]) if tps else {}
        local = bool(own) and str(c.a(own).get("gNBId")) == key[0]
        out.append(opt(x, f"gNB {a.get('gNodeBId')} ({key[1]})" + (" · this node's gNodeB" if local else ""),
                       f"LTE side only (EN-DC) · {len(c.kids(x, 'ExternalGUtranCell'))} NR cells" + (f" · X2 {ta.get('ipAddress')}" if ta.get("ipAddress") else ""),
                       (f"X2 {str(ta.get('administrativeState') or '').lower()}, {str(ta.get('operationalState') or '').lower()}".strip(", "),
                        "good" if ta.get("operationalState") == "ENABLED" else "warning") if tps else ("no X2 link", "neutral")))
    return out


def _lte_twin(c: Ctx, gnb_id: Any, plmn: Any) -> str | None:
    return next((x for x in c.of("ExternalGNodeBFunction") if str(c.a(x).get("gNodeBId")) == str(gnb_id)
                 and psame(c.a(x).get("gNodeBPlmnId"), plmn)), None)


def _nr_twin(c: Ctx, gnb_id: Any, plmn: Any) -> str | None:
    return next((x for x in c.of("ExternalGNBCUCPFunction") if str(c.a(x).get("gNBId")) == str(gnb_id)
                 and psame(c.a(x).get("pLMNId"), plmn)), None)


def _rel_left(c: Ctx, u: str, rel_gone: set) -> list[str]:
    """Cell relations that still go with a frequency relation once rel_gone are deleted."""
    if rcls(u) == "GUtranFreqRelation":                       # Lrat: the cell relations are its children
        return [k for k in c.kids(u) if k not in rel_gone]
    cell = parent(u)
    if rcls(u) == "NRFreqRelation":                           # GNBCUCP: NRCellRelation.nRFreqRelationRef
        return [k for k in c.kids(cell, "NRCellRelation") if k not in rel_gone and c.a(k).get("nRFreqRelationRef") == u]
    fq = c.a(u).get("eUtranFrequencyRef")                     # GNBCUCP EUtranFreqRelation: by the neighbour cell's frequency
    return [k for k in c.kids(cell, "EUtranCellRelation")
            if k not in rel_gone and c.a(c.a(k).get("neighborCellRef")).get("eUtranFrequencyRef") == fq]


def _delete_ext(c: Ctx, p: Plan, ext: str, cell_cls: str, tp_cls: str, rel_cls: str, rel_attr: str, what: str, tidy: bool,
                freq_attr: str, freq_rel_cls: str, freq_rel_attr: str, sub_rel: bool) -> tuple[int, int]:
    """Plan the removal of an external node: lock its link, delete the relations to its cells, the cells' children, the
    cells, the link (main), then the node (cleanup); with tidy, frequency relations / frequencies only it used.
    Returns (cells, relations)."""
    cells = c.kids(ext, cell_cls)
    tps = c.kids(ext, tp_cls)
    for tp in tps:
        ta = c.read(tp)
        if ta.get("administrativeState") not in (None, "LOCKED"):
            p.phase("prepare", "Take the links down (lock them)", role="prepare")
            p.set(tp, {"administrativeState": "LOCKED"}, ta, label=f"{what} link {rid(tp)}", phase="prepare", verify=False)
    p.phase("main", "Delete the relations, the neighbour's cells and its links")
    gone = set(cells)
    rels: list[str] = []
    for cell in cells:
        for dn, attr, _ in c.refs_to(cell):
            if dn.startswith(ext + ","):
                continue
            if rcls(dn) == rel_cls and attr == rel_attr:
                rels.append(dn)
            else:
                p.err(f"{short(dn)}.{attr} refers to {short(cell)}: change it first.")
    for dn in sorted(set(rels)):
        owner = parent(parent(dn)) if sub_rel else parent(dn)
        p.delete(dn, label=f"Relation {short(owner).split(',')[-1]} → {rid(c.a(dn).get(rel_attr) or '')}")
    for cell in cells:
        p.delete(cell, label=f"Neighbour cell {rid(cell)}")
    for tp in tps:
        p.delete(tp, label=f"{what} link {rid(tp)}")
    others = [k for k in c.kids(ext) if k not in cells and k not in tps]
    for k in others:
        p.delete(k, label=f"{rcls(k)}={rid(k)}")
    p.phase("cleanup", "Delete the neighbour", role="cleanup")
    p.delete(ext, label=f"Neighbour {short(ext).split(',')[-1]}", phase="cleanup")
    if tidy:
        freqs = {c.a(x).get(freq_attr) for x in cells} - {None}
        rel_gone = set(rels)
        p.phase("cleanup2", "Remove frequency relations and frequencies nothing uses any more", role="cleanup")
        for fq in sorted(freqs):
            users = [d for d, attr, _ in c.refs_to(fq)]
            keep = []
            for u in users:
                if u in gone or u in rel_gone:
                    continue
                if rcls(u) == freq_rel_cls:
                    cell = parent(u)
                    left = _rel_left(c, u, rel_gone)
                    own_freq = c.a(cell).get("nRFrequencyRef") == fq
                    if not left and not own_freq and not [d for d, a2, _ in c.refs_to(u) if d not in rel_gone]:
                        p.delete(u, label=f"Frequency relation {short(cell).split(',')[-1]} → {rid(fq)}", phase="cleanup2")
                        continue
                keep.append(u)
            if not keep:
                p.delete(fq, label=f"Frequency {rid(fq)}", phase="cleanup2")
    return len(cells), len(set(rels))


@register
class GnbNeighbourRemove(Task):
    id = "gnb-neighbour-remove"
    title = "Remove a neighbour gNodeB"
    category = CAT
    purpose = ("Delete a neighbour gNodeB with its Xn link, its NR cells and every relation to them; on the LTE side too "
               "(EN-DC: the external gNodeB, its X2 link and the NR relations of the LTE cells).")
    disruption = "service"
    target_label = "Which gNodeB?"
    keywords = "neighbour neighbor gnodeb gnb xn remove delete external nr cell relation endc x2 externalgnbcucpfunction externalgnodebfunction"

    def applicable(self, c):
        return None if (c.of("ExternalGNBCUCPFunction") or c.of("ExternalGNodeBFunction")) else \
            "No neighbour gNodeBs (ExternalGNBCUCPFunction, or ExternalGNodeBFunction on the LTE side) are defined."

    def targets(self, c):
        return _gnb_targets(c)

    def _sides(self, c: Ctx, t: str) -> tuple[str | None, str | None]:
        if rcls(t) == "ExternalGNBCUCPFunction":
            a = c.a(t)
            return t, _lte_twin(c, a.get("gNBId"), a.get("pLMNId"))
        a = c.a(t)
        return _nr_twin(c, a.get("gNodeBId"), a.get("gNodeBPlmnId")), t

    def intro(self, c, t):
        nrs, lte = self._sides(c, t)
        rows = []
        if nrs:
            cells = c.kids(nrs, "ExternalNRCellCU")
            rels = sum(1 for x in cells for d, _, _ in c.refs_to(x) if rcls(d) == "NRCellRelation")
            rows.append({"label": "NR side (Xn)", "value": f"{short(nrs)} · {len(cells)} NR cells · {rels} NR relations from this node's cells"})
        if lte:
            cells = c.kids(lte, "ExternalGUtranCell")
            rels = sum(1 for x in cells for d, _, _ in c.refs_to(x) if rcls(d) == "GUtranCellRelation")
            rows.append({"label": "LTE side (EN-DC)", "value": f"{short(lte)} · {len(cells)} NR cells · {rels} relations from LTE cells"})
        return rows

    def fields(self, c, t):
        nrs, lte = self._sides(c, t)
        out = []
        if nrs:
            out.append(F("nr", "Remove it on the NR side (Xn neighbour of the gNodeB)", "bool", True,
                         help=f"{short(nrs)}, its Xn link, its NR cells and the NR relations to them."))
        if lte:
            out.append(F("lte", "Remove it on the LTE side (EN-DC: the eNodeB's external gNodeB)", "bool", rcls(t) != "ExternalGNBCUCPFunction",
                         help=f"{short(lte)}, its X2 link, its NR cells and the LTE cells' NR relations to them. EN-DC with this gNodeB stops."))
        out.append(F("tidy", "Also remove frequency relations and frequencies that only served it", "bool", False,
                     help="Off by default: a frequency relation also steers idle-mode reselection without any cell relation."))
        return out

    def plan(self, c, t, v, p):
        nrs, lte = self._sides(c, t)
        do_nr = bool(nrs) and v.bool("nr", True)
        do_lte = bool(lte) and v.bool("lte", rcls(t) != "ExternalGNBCUCPFunction")
        if not do_nr and not do_lte:
            p.err("Tick at least one side.", "nr" if nrs else "lte")
            return
        tidy = v.bool("tidy", False)
        parts = []
        if do_nr:
            a = c.read(nrs)
            n_c, n_r = _delete_ext(c, p, nrs, "ExternalNRCellCU", "TermPointToGNodeB", "NRCellRelation", "nRCellRef", "Xn", tidy,
                                   "nRFrequencyRef", "NRFreqRelation", "nRFrequencyRef", False)
            parts.append(f"NR side: {n_c} NR cell{'s' if n_c != 1 else ''}, {n_r} relation{'s' if n_r != 1 else ''} and the Xn link")
            gid, pl = a.get("gNBId"), a.get("pLMNId")
        if do_lte:
            a = c.read(lte)
            n_c, n_r = _delete_ext(c, p, lte, "ExternalGUtranCell", "TermPointToGNB", "GUtranCellRelation", "neighborCellRef", "X2", tidy,
                                   "gUtranSyncSignalFrequencyRef", "GUtranFreqRelation", "gUtranSyncSignalFrequencyRef", True)
            parts.append(f"LTE side: {n_c} NR cell{'s' if n_c != 1 else ''}, {n_r} relation{'s' if n_r != 1 else ''} and the X2 link")
            gid, pl = a.get("gNodeBId"), a.get("gNodeBPlmnId")
            p.warn("EN-DC with this gNodeB stops: the LTE cells no longer add its NR cells for EN-DC UEs.")
        p.summary = f"Remove gNB {gid} ({ptxt(pl)}): " + "; ".join(parts) + "."
        p.warn("Handovers to this gNodeB's cells stop.")
        if (do_nr and _lte_twin(c, gid, pl) and not do_lte) or (do_lte and _nr_twin(c, gid, pl) and not do_nr):
            p.note("The other side keeps its definition of this gNodeB.")
        _tidy_note(p)


@register
class LteNeighbourRemove(Task):
    id = "nr-lte-neighbour-remove"
    title = "Remove an LTE neighbour of the NR cells"
    category = CAT
    purpose = "Delete an eNodeB defined on the gNodeB side with its LTE cells, its X2 termination point and the NR-to-LTE relations to them."
    disruption = "service"
    target_label = "Which eNodeB?"
    keywords = "lte neighbour neighbor enodeb remove delete externalenodebfunction externaleutrancell eutrancellrelation nr irat"

    def applicable(self, c):
        return None if c.of("ExternalENodeBFunction", cucp(c) or "-") else "No LTE neighbours of the NR cells (CU-CP ExternalENodeBFunction) are defined."

    def targets(self, c):
        out = []
        for x in c.of("ExternalENodeBFunction", cucp(c) or "-"):
            a = c.a(x)
            tps = c.kids(x, "TermPointToENodeB")
            ta = c.a(tps[0]) if tps else {}
            own = str(c.a(ENB).get("eNBId")) == str(a.get("eNodeBId"))
            out.append(opt(x, f"eNB {a.get('eNodeBId')} ({ptxt(a.get('pLMNId'))})" + (" · this node's eNodeB" if own else ""),
                           f"{rid(x)} · {len(c.kids(x, 'ExternalEUtranCell'))} LTE cells" + (f" · created by {a.get('createdBy')}" if a.get("createdBy") else ""),
                           (f"X2 {str(ta.get('administrativeState') or '').lower()}, {str(ta.get('operationalState') or '').lower()}".strip(", "),
                            "good" if ta.get("operationalState") == "ENABLED" else "warning") if tps else ("no X2 link", "neutral")))
        return out

    def fields(self, c, t):
        return [F("tidy", "Also remove LTE frequency relations and frequencies that only served it", "bool", False,
                  help="Off by default: an LTE frequency relation also steers idle-mode reselection to LTE (SIB5) without any cell relation.")]

    def plan(self, c, t, v, p):
        a = c.read(t)
        n_c, n_r = _delete_ext(c, p, t, "ExternalEUtranCell", "TermPointToENodeB", "EUtranCellRelation", "neighborCellRef", "X2",
                               v.bool("tidy", False), "eUtranFrequencyRef", "EUtranFreqRelation", "eUtranFrequencyRef", False)
        p.summary = (f"Remove LTE neighbour eNB {a.get('eNodeBId')} ({ptxt(a.get('pLMNId'))}): {n_c} LTE cell{'s' if n_c != 1 else ''}"
                     f", {n_r} NR-to-LTE relation{'s' if n_r != 1 else ''}" + (" and the X2 termination point" if c.kids(t, "TermPointToENodeB") else "") + ".")
        p.warn("Handovers from the NR cells to this eNodeB's cells stop." + (" EN-DC X2 from this eNodeB is taken down; an eNodeB that "
               "sets X2 up again makes the gNodeB create it anew." if c.kids(t, "TermPointToENodeB") else ""))
        _tidy_note(p)
