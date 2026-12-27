"""Site generator API: integration files for a new node, made against the selected node's model.

Nothing here writes to a node. The selected node supplies the model (classes, attributes, enumerations) the files
are written and checked against, and, on request, the values of its own OAM setup as a starting point for a
similar node. Generated files are returned to the browser and never stored (they carry the maintenance user's
password in clear text, as integration files do).
"""
from __future__ import annotations

import csv
import io
import logging
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from . import cfgfiles as cf
from . import sitegen_basic as sb
from . import sitegen_ran as sr
from . import sitegen_core as core
from . import sitegen_expert as sx
from .devices import device_ctx
from .netconf import split_dn

log = logging.getLogger("sitegen")
router = APIRouter(prefix="/api/sitegen", dependencies=[Depends(device_ctx)])

ME = core.ME
BB5216_TN_PORTS = ["TN_A", "TN_B", "TN_C"]


# ================================================================================================ helpers
def _a(mos: dict, dn: str) -> dict:
    return (mos.get(dn) or {}).get("a") or {}


def _enum_values(mom, q: str, attr: str) -> list[str]:
    ad = mom.attr(q, attr) or {}
    t = ad.get("type") or {}
    e = mom.enum_def(t) or {}
    out = []
    for m in e.get("members") or []:
        out.append(m.get("name") if isinstance(m, dict) else str(m))
    return [x for x in out if x]


def _int_choices(mom, q: str, attr: str, limit: int = 32) -> list[int] | None:
    """The values an integer attribute allows, when the model gives few enough of them to offer as a list."""
    t = (mom.attr(q, attr) or {}).get("type") or {}
    rng = t.get("ranges") or []
    vals: list[int] = []
    for lo, hi in rng:
        if hi - lo + 1 > limit or len(vals) > limit:
            return None
        vals.extend(range(int(lo), int(hi) + 1))
    return vals or None


def _model_info(node) -> dict:
    mom = node.mom
    top = (mom.mims or {}).get("ComTop") or {}
    return {"classes": len(mom.classes), "version": mom.version,
            "comtop": f"{top.get('version')}.{top.get('release')}.{top.get('correction')}" if top else None}


def prefill(mos: dict, node_name: str) -> dict:
    """This node's own OAM setup as Site Basic input (the values for a similar node; never a password)."""
    nme = _a(mos, ME).get("networkManagedElementId")
    out: dict = {"node_name": nme if nme and nme != "1" else node_name}
    ap = _a(mos, f"{ME},SystemFunctions=1,SysM=1,OamAccessPoint=1").get("accessPoint")
    ports, routers = [], []
    if isinstance(ap, str) and ap in mos:
        rd = dict(split_dn(ap))
        rid = rd.get("Router")
        v6 = "AddressIPv6" in rd
        addr = str(_a(mos, ap).get("address") or "")
        ip, _, pfx = addr.partition("/")
        if_dn = ap.rsplit(",", 1)[0]
        ifa = _a(mos, if_dn)
        enc = str(ifa.get("encapsulation") or "")
        vlan, eth = None, None
        if ",VlanPort=" in enc:
            va = _a(mos, enc)
            if va.get("isTagged") not in (False, "false"):
                vlan = va.get("vlanId")
            eth = str(va.get("encapsulation") or "")
        elif ",EthernetPort=" in enc:
            eth = enc
        port_id = eth.rsplit("=", 1)[1] if eth and "EthernetPort=" in eth else "TN_A"
        ea = _a(mos, eth) if eth else {}
        tn = str(ea.get("encapsulation") or "")
        if ",FieldReplaceableUnit=" in tn:
            out["bb_fru"] = dict(split_dn(tn)).get("FieldReplaceableUnit") or "1"
        auto = ea.get("autoNegEnable") not in (False, "false")
        ports.append({"id": port_id, "autoneg": auto,
                      "mode": (None if auto and ea.get("admOperatingMode") in (None, "ANY") else ea.get("admOperatingMode"))})
        rbase = f"{ME},Transport=1,Router={rid}"
        gw, dns = None, []
        for dn, mo in mos.items():
            if not dn.startswith(rbase + ","):
                continue
            a = mo.get("a") or {}
            if ",Dst=" in dn and dn.endswith(",NextHop=1"):
                dst = _a(mos, dn.rsplit(",", 1)[0]).get("dst")
                if dst in ("0.0.0.0/0", "::/0") and a.get("address"):
                    gw = a.get("address")
            elif ",DnsClient=" in dn and not dn.split(",DnsClient=")[1].count(","):
                sa = a.get("serverAddress")
                dns = [str(x) for x in (sa if isinstance(sa, list) else [sa] if sa else [])]
        routers.append({"id": rid, "method": "MANUAL",
                        "interfaces": [{"id": rd.get("InterfaceIPv6" if v6 else "InterfaceIPv4", "1"), "port": port_id,
                                        "vlan": int(vlan) if vlan not in (None, "") else None, "ipv": "v6" if v6 else "v4",
                                        "addresses": [{"id": rd.get("AddressIPv6" if v6 else "AddressIPv4", "1"),
                                                       "ip": ip, "prefix": int(pfx) if pfx.isdigit() else 24}]}],
                        "gateway": gw, "dns": dns})
        out["oam"] = rid
    out["ports"] = ports
    out["routers"] = routers
    ntp = []
    base = f"{ME},SystemFunctions=1,SysM=1,TimeM=1,Ntp=1,NtpServer="
    for dn in sorted((d for d in mos if d.startswith(base) and "," not in d[len(base):]), key=lambda d: d[len(base):]):
        sa = _a(mos, dn).get("serverAddress")
        if sa:
            ntp.append(str(sa))
    out["ntp"] = ntp
    tz = _a(mos, f"{ME},SystemFunctions=1,SysM=1,TimeM=1,DateAndTime=1").get("timeZone")
    out["timezone"] = tz or None
    out["user"] = {"name": _a(mos, f"{ME},SystemFunctions=1,SecM=1,UserManagement=1,UserIdentity=1,MaintenanceUser=1")
                   .get("userName") or "", "password": ""}
    fp = _a(mos, f"{ME},SystemFunctions=1,Lm=1").get("fingerprint")
    out["fingerprint"] = fp if fp and fp != out["node_name"] else ("" if fp else None)
    return out


def _rid(dn: str, cls: str) -> str | None:
    return dict(split_dn(dn)).get(cls) if isinstance(dn, str) else None


def _ri_link_to(mos: dict, fru: str) -> tuple[str | None, str | None]:
    """(baseband RI port letter, the unit's own RI port) of the RI link that reaches this FRU."""
    for dn, mo in mos.items():
        if ",RiLink=" not in dn:
            continue
        a = mo.get("a") or {}
        ends = [str(a.get("riPortRef1") or ""), str(a.get("riPortRef2") or "")]
        mine = next((e for e in ends if f"FieldReplaceableUnit={fru},RiPort=" in e), None)
        other = next((e for e in ends if e and e != mine), None)
        if mine:
            return (_rid(other, "RiPort") if other else None), _rid(mine, "RiPort")
    return None, None


def prefill_site(mos: dict, own: dict) -> dict:
    """This node's sectors, eNodeB, MMEs and cells as Site Equipment and LTE input."""
    sectors = []
    sef_base = f"{ME},NodeSupport=1,SectorEquipmentFunction="
    for dn in sorted((d for d in mos if d.startswith(sef_base) and "," not in d[len(sef_base):]),
                     key=lambda d: d[len(sef_base):]):
        a = _a(mos, dn)
        sid = dn[len(sef_base):]
        refs = a.get("rfBranchRef") or []
        refs = refs if isinstance(refs, list) else [refs]
        sec: dict = {"id": sid, "label": a.get("userLabel") or None}
        if refs and ",RfBranch=" in str(refs[0]):
            sec["kind"] = "radio"
            sec["aug"] = _rid(refs[0], "AntennaUnitGroup")
            ports, fru = [], None
            for r in refs:
                rp = str(_a(mos, r).get("rfPortRef") or "")
                fru = fru or _rid(rp, "FieldReplaceableUnit")
                if _rid(rp, "RfPort"):
                    ports.append(_rid(rp, "RfPort"))
            sec["radio_fru"] = fru
            sec["rf_ports"] = ports or ["A", "B"]
            bbp, dp = _ri_link_to(mos, fru) if fru else (None, None)
        elif refs and ",MulticastAntennaBranch=" in str(refs[0]):
            sec["kind"] = "iru"
            sec["aug"] = _rid(refs[0], "AntennaUnitGroup")
            dots, iru, trx = [], None, set()
            for r in refs:
                tr = _a(mos, r).get("transceiverRef") or []
                for t in (tr if isinstance(tr, list) else [tr]):
                    dot = _rid(t, "FieldReplaceableUnit")
                    trx.add(_rid(t, "Transceiver"))
                    back = str(_a(mos, f"{ME},Equipment=1,FieldReplaceableUnit={dot},RdiPort=1").get("remoteRdiPortRef") or "")
                    if back:
                        iru = iru or _rid(back, "FieldReplaceableUnit")
                        p = _rid(back, "RdiPort")
                        if p and p.isdigit() and int(p) not in dots:
                            dots.append(int(p))
            sec["iru_fru"] = iru
            sec["dots"] = sorted(dots) or [1]
            sec["dot_branches"] = {1: 2, 2: 4, 4: 8}.get(len(trx), 2)
            bbp, dp = _ri_link_to(mos, iru) if iru else (None, None)
        else:
            continue
        sec["bb_port"] = bbp or "A"
        sec["data_port"] = dp or "DATA_1"
        sectors.append(sec)
    enb = _a(mos, f"{ME},ENodeBFunction=1")
    plmn = enb.get("eNodeBPlmnId") or {}
    ml = int(plmn.get("mncLength") or 2)
    up = str(enb.get("upIpAddressRef") or "")
    router = ""
    if up and own.get("routers"):
        r0 = own["routers"][0]
        i0 = r0["interfaces"][0]
        if not (_rid(up, "Router") == r0["id"] and _rid(up, "InterfaceIPv4") == i0["id"]):
            router = "/".join(x for x in (_rid(up, "Router"), _rid(up, "InterfaceIPv4"), _rid(up, "AddressIPv4")) if x)
    mmes = []
    for dn in sorted(d for d in mos if d.startswith(f"{ME},ENodeBFunction=1,TermPointToMme=") and d.count(",") == 2):
        a = _a(mos, dn)
        unset = (None, "", "0.0.0.0", "::")
        mmes.append({"id": dn.rsplit("=", 1)[1], "ip1": "" if a.get("ipAddress1") in unset else a.get("ipAddress1"),
                     "ip2": None if a.get("ipAddress2") in unset else a.get("ipAddress2")})
    cells = []
    for dn in sorted(d for d in mos if d.count(",") == 2 and (",EUtranCellTDD=" in d or ",EUtranCellFDD=" in d)
                     and d.startswith(f"{ME},ENodeBFunction=1,")):
        a = _a(mos, dn)
        tdd = ",EUtranCellTDD=" in dn
        scr = a.get("sectorCarrierRef") or []
        scr = scr[0] if isinstance(scr, list) and scr else (scr or "")
        sc = _a(mos, scr) if scr else {}
        bw = (a.get("channelBandwidth") if tdd else a.get("dlChannelBandwidth")) or 20000
        cell = {"id": dn.rsplit("=", 1)[1], "duplex": "TDD" if tdd else "FDD",
                "sector": _rid(sc.get("sectorFunctionRef"), "SectorEquipmentFunction") or "1",
                "bandwidth": {1400: 1.4}.get(int(bw), int(bw) // 1000),
                "tx": int(sc.get("noOfTxAntennas") or 2), "rx": int(sc.get("noOfRxAntennas") or 2),
                "cell_id": int(a.get("cellId") or 0),
                "pci": int(a.get("physicalLayerCellIdGroup") or 0) * 3 + int(a.get("physicalLayerSubCellId") or 0),
                "tac": int(a.get("tac") or 1), "rach_root": a.get("rachRootSequence"),
                "max_tx_power": sc.get("configuredMaxTxPower"),
                "carrier_id": _rid(scr, "SectorCarrier")}
        if tdd:
            cell.update(earfcn=a.get("earfcn"), subframe_assignment=int(a.get("subframeAssignment") or 2),
                        special_subframe=a.get("specialSubframePattern"))
        else:
            cell.update(earfcn_dl=a.get("earfcndl"), earfcn_ul=a.get("earfcnul"))
        cells.append(cell)
    lte = None
    if enb:
        lte = {"enb_id": int(enb.get("eNBId") or 0), "mcc": str(plmn.get("mcc", 1)).zfill(3),
               "mnc": str(plmn.get("mnc", 1)).zfill(ml), "router": router, "mmes": mmes, "cells": cells,
               "unlock_file": True}
    return {"equipment": {"sectors": sectors} if sectors else None, "lte": lte}


def _tn_ports(mos: dict) -> list[str]:
    seen = set(BB5216_TN_PORTS)
    for dn in mos:
        if ",TnPort=" in dn and dn.count(",") == 3:
            seen.add(dn.rsplit("=", 1)[1])
    return sorted(seen)


# ================================================================================================ meta
@router.get("/meta")
def meta(request: Request):
    """What the forms need from this node's model: port modes, TN ports, and this node's own OAM setup."""
    node = request.state.rt.node
    cf._ready(node)
    mom = node.mom
    with node.index.lock:
        mos = dict(node.index.mos)
    name = getattr(getattr(node.settings, "node", None), "name", None) or "node"
    own = prefill(mos, name)
    own_ip = next((a["ip"] for r in own.get("routers", []) for i in r["interfaces"] for a in i["addresses"]), None)
    return {
        "model": _model_info(node),
        "node": {"name": name, "oam_ip": own_ip},
        "port_modes": _enum_values(mom, "RtnL2EthernetPort:EthernetPort", "admOperatingMode"),
        "tn_ports": _tn_ports(mos),
        "defaults": sb.SiteBasicIn().model_dump(),
        "layout": sb.Layout().model_dump(),
        "prefill": own,
        "prefill_site": prefill_site(mos, own),
        "equipment_defaults": sr.EquipmentIn().model_dump(),
        "lte_defaults": sr.LteIn().model_dump(),
        "cell_defaults": sr.Cell().model_dump(),
        "sector_defaults": sr.Sector().model_dump(),
        "transport_features": sb.TRANSPORT_FEATURES,
        "has_timezone": bool(mom.attr("RcsTimeM:DateAndTime", "timeZone")),
        "tdd": {"subframe": _int_choices(mom, "Lrat:EUtranCellTDD", "subframeAssignment") or [0, 1, 2, 3, 4, 5, 6],
                "ssp": _int_choices(mom, "Lrat:EUtranCellTDD", "specialSubframePattern") or list(range(10)),
                "ssp_default": ((mom.attr("Lrat:EUtranCellTDD", "specialSubframePattern") or {}).get("type") or {}).get("default")},
        "max_tx_power_default": ((mom.attr("Lrat:SectorCarrier", "configuredMaxTxPower") or {}).get("type") or {}).get("default"),
        "has_lte": bool(mom.cls("Lrat:ENodeBFunction")),
        "blocks": sx.catalog(mom, mos, name),
    }


# ================================================================================================ generate
class Extra(BaseModel):
    dn: str
    attrs: dict = Field(default_factory=dict)


class GenBody(BaseModel):
    scope: Literal["remote", "site"] = "remote"    # remote: Site Basic only; site: + equipment and LTE
    basic: sb.SiteBasicIn = Field(default_factory=sb.SiteBasicIn)
    equipment: sr.EquipmentIn | None = None
    lte: sr.LteIn | None = None
    layout: sb.Layout = Field(default_factory=sb.Layout)
    style: Literal["ecim", "ect"] = "ecim"
    moshell: bool = True
    extras: list[Extra] = Field(default_factory=list)      # single attributes of any MO
    blocks: list[sx.BlockIn] = Field(default_factory=list)  # expert mode: settings added one block at a time


def _generate(node, body: GenBody) -> dict:
    cf._ready(node)
    mom, codec = node.mom, node.codec
    with node.index.lock:
        live = dict(node.index.mos)
    t0 = time.time()
    modes = set(_enum_values(mom, "RtnL2EthernetPort:EthernetPort", "admOperatingMode")) or None
    site = body.scope == "site"
    eq = body.equipment if site else None
    lte = body.lte if site else None
    basic = body.basic.model_copy(update={"create_bb": False}) if eq else body.basic
    input_problems = sb.problems(basic, modes) + (sr.problems(eq, lte) if site else [])
    plan = []
    if eq:
        plan.append(sr.build_equipment(eq, basic.bb_fru))
    plan += sb.build(basic, body.layout)
    if lte:
        addr = sb.address_dn(basic, lte.router or None)
        if addr is None:
            input_problems.append({"level": "error", "field": "lte.router",
                                   "text": f"The S1 router '{lte.router or basic.oam}' is not defined in the transport."})
        plan += sr.build_lte(lte, eq, addr)
    # Site Installation travels with Site Basic; keep it right after it
    plan.sort(key=lambda f: {"siteEquipment": 0, "siteBasic": 1, "siteInstallation": 2, "nodeConfiguration": 3,
                             "unlockCell": 4}.get(f.role, 5))
    if body.blocks or body.extras:
        bctx = sx.Ctx(basic, eq, lte, plan, mom, codec)
        if body.blocks:
            with node.index.lock:
                own = {dn: v for dn, v in node.index.mos.items() if ",LogM=1,Log=" in dn or ",Lm=1,FeatureState=" in dn}
            specs = {b["id"]: b for b in sx.catalog(mom, own, "the node")}
            input_problems += sx.problems(body.blocks, specs, bctx)
            core.apply_items(plan, sx.build([b for b in body.blocks if b.type in specs], bctx))
        for e in body.extras:
            input_problems += sx._attr_problems(bctx, f"extras.{e.dn}", e.dn, e.attrs)
        core.apply_extras(plan, sx.clean([e.model_dump() for e in body.extras], bctx))
    skel = core.factory_skeleton(mom, live, core.created_dns(plan))
    inst: dict[str, list[str]] = {}
    if body.blocks:
        have: dict[str, str | None] = {dn: v.get("q") for dn, v in skel.items()}
        made: set[str] = set()
        for f in plan:
            for se in (f.sessions if f.netconf else []):
                for r in se.rpcs:
                    for t in r.touches:
                        if t.dn not in have:
                            try:
                                have[t.dn] = codec.class_of(t.dn)
                            except Exception:
                                have[t.dn] = None
                        if not t.stub:
                            made.add(t.dn)
        input_problems += sx.place_problems(body.blocks, have, bctx)
        inst = sx.instances(sx.wanted(body.blocks, mom), have, made)
    ctx = core.ModelCtx(mom, codec, skel, name=body.basic.node_name or "new node")
    dev = getattr(getattr(node.settings, "node", None), "name", None) or "the selected node"
    mi = _model_info(node)
    header = (f"Generated by EasyElementManager {time.strftime('%Y-%m-%d %H:%M')} for node "
              f"{body.basic.node_name or '?'}; checked against the model of {dev} (ComTop {mi['comtop']})")
    rendered: dict[str, str] = {}
    for f in plan:
        rendered[f.name] = core.render_netconf(codec, mom, f, body.style, header) if f.netconf else (f.text or "")
    try:
        checks = core.check(ctx, plan, rendered)
    except Exception as e:      # a checker failure must not hide the files
        log.exception("site generator check failed")
        checks = {"problems": [{"level": "warning", "file": "", "text": f"the check did not run: {e}"}],
                  "errors": 0, "warnings": 1, "counts": None}
    files = [{"name": f.name, "role": f.role, "title": f.title, "kind": "netconf" if f.netconf else "xml",
              "text": rendered[f.name]} for f in plan]
    if body.moshell:
        made = set(skel)
        main = [f for f in plan if f.role != "unlockCell"]
        unlock = [f for f in plan if f.role == "unlockCell"]
        title = "Site Basic for remote management" if not site else "Site integration: " + ", ".join(f.name for f in main if f.netconf)
        files.append({"name": "SiteBasic.mos" if not site else "Integration.mos", "role": "mos", "kind": "mos",
                      "title": "The same changes as a moshell command file",
                      "text": core.render_mos(ctx, main, title, body.basic.node_name, made)})
        if unlock:
            files.append({"name": "LteCellUnlock.mos", "role": "mos", "kind": "mos",
                          "title": "Unlock the cells, as a moshell command file",
                          "text": core.render_mos(ctx, unlock, "Unlock the LTE cells", body.basic.node_name, made)})
    log.info("site generator: %d files for %s in %.2fs", len(files), body.basic.node_name or "?", time.time() - t0)
    return {"files": files, "input": input_problems, "check": checks, "variables": sb.variables(body.basic),
            "mos": core.plan_mos(plan, codec), "instances": inst,
            "model": mi}


@router.post("/generate")
def generate(request: Request, body: GenBody):
    return _generate(request.state.rt.node, body)


README = """Integration files for {name}
Generated {when} by EasyElementManager, checked against the model of {model}.

Files
{listing}

What they do
  Site Basic gives a new node what it needs to be reached for remote management: the maintenance user, NTP and
  time zone, the OAM transport (TN port, VLAN, router, address, default route, DNS) and the OAM access point, and
  last the node name. Everything else (equipment, radios, cells, licences, features) is left for later, from
  moshell or from this application once the node is reachable.

Applying them (one of)
  * NETCONF over SSH (port 830 on the LMT or the OAM address), one file at a time and in this order:
        ssh -p 830 <user>@<address> -s netconf < SiteBasic.xml
    Each file is a set of sessions: a hello, the edits, and a close. The node answers every RPC; stop at the
    first <rpc-error> and fix that before going on.
  * moshell, connected to the node:   run SiteBasic.mos      (or runx, to stop at the first failure)
  * Site Installation + Site Basic as an LMT integration pair, the way Ericsson's integration procedure uses them.

Before you start
  * The node needs a valid licence key file for the transport features it uses. The fingerprint setting (if
    present) comes first, in its own session, so the key file can install.
  * Nothing here unlocks licences: no Integration Unlock, no Emergency Unlock.
  * These files contain the maintenance user's password in clear text. Keep them safe and delete them after use.
"""


@router.post("/zip")
def zip_files(request: Request, body: GenBody):
    node = request.state.rt.node
    res = _generate(node, body)
    errs = [p for p in res["input"] if p["level"] == "error"]
    if errs:
        raise HTTPException(400, "fix the form first: " + "; ".join(p["text"] for p in errs[:5]))
    name = core.safe_name(body.basic.node_name)
    out: dict[str, str] = {}
    for f in res["files"]:
        out[f"{name}/{f['name']}"] = f["text"]
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Variable", "Value", "Description"])
    for v in res["variables"]:
        w.writerow([v["name"], v["value"], v["description"]])
    out[f"{name}/variables.csv"] = buf.getvalue()
    listing = "\n".join(f"  {f['name']:<24} {f['title']}" for f in res["files"]) + \
        "\n  variables.csv            the site values under the names Ericsson's CIQ uses"
    m = res["model"]
    out[f"{name}/README.txt"] = README.format(name=body.basic.node_name, when=time.strftime("%Y-%m-%d %H:%M"),
                                              model=f"{getattr(getattr(node.settings, 'node', None), 'name', None) or 'the selected node'}"
                                                    f" (ComTop {m.get('comtop')}, {m.get('classes')} classes)",
                                              listing=listing)
    data = core.bundle(out)
    return Response(data, media_type="application/zip",
                    headers={"Content-Disposition": f'attachment; filename="{name}-integration.zip"'})
