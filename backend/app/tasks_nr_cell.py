"""NR cell tasks: lock, name, bandwidth, power, SSB, numerology, TDD pattern, range, 256-QAM, cell ID, PLMNs, PCI, TAC,
NR-ARFCN and the gNodeB ID.

Registers its tasks into ``tasks.TASKS`` (tasks.py imports this module at its end). Shared NR facts (bands, NR-ARFCN
raster, bandwidths, the radios' NR band support) live in ``nr.py``. Every MO, attribute, enum and rule used here is
the node's own model (GNBDU, GNBCUCP, GNBCUUP, Lrat); where a rule is not obvious the plan quotes the model.

How an NR cell is modelled (and what has to stay in step when one of its settings changes):

* ``GNBDUFunction=1,NRCellDU=<id>``: the radio side (PCI, TAC, SSB, numerology, TDD pattern, PLMNs, cellLocalId),
  pointing at its ``NRSectorCarrier`` (NR-ARFCN, channel bandwidth, power) on a ``SectorEquipmentFunction``.
* ``GNBCUCPFunction=1,NRCellCU=<id>``: the same cell in the CU, matched by ``cellLocalId``, with ``nRFrequencyRef`` to
  the ``NRNetwork=1,NRFrequency`` of the cell's SSB (NR-ARFCN and SSB spacing), and the NR relations
  (``NRFreqRelation`` -> ``NRCellRelation``) that other cells use to reach it.
* EN-DC, LTE side of this node: ``GUtraNetwork=1`` lists this gNodeB as an ``ExternalGNodeBFunction`` (ID, length,
  PLMN: restricted), each NR cell as an ``ExternalGUtranCell`` (local cell ID, PCI, TAC, PLMNs, and a restricted
  ``gUtranSyncSignalFrequencyRef`` to the ``GUtranSyncSignalFrequency`` of its SSB), reached from the anchor cells by
  ``GUtranFreqRelation`` -> ``GUtranCellRelation`` (restricted references). A restricted reference cannot be changed,
  so when the SSB, the gNodeB ID or the PLMN changes those records are re-created (the old ones deleted first in the
  main transaction, the new ones created in the next one), and undo puts the old ones back.
"""
from __future__ import annotations

import math
import re
from typing import Any

from . import nr
from .tasks import (ME, AF, F, Ctx, Plan, Task, Vals, _fmt, _mw, _refs, _same, feature_state, lte_band,
                    need_feature, opt, parent, rcls, register, rid, short)
from .tasks_ran import (_cls_max, _int, _model_default, gscn, on_sync_raster, plmn_compact, self_check,
                        suggest_ssb)

CAT = "NR cells"
QDU, QCU, QSC = "GNBDU:NRCellDU", "GNBCUCP:NRCellCU", "GNBDU:NRSectorCarrier"
QFQ, QFR, QREL = "GNBCUCP:NRFrequency", "GNBCUCP:NRFreqRelation", "GNBCUCP:NRCellRelation"
QSSF, QXG, QXC = "Lrat:GUtranSyncSignalFrequency", "Lrat:ExternalGNodeBFunction", "Lrat:ExternalGUtranCell"
QCUCP, QCUUP, QGDU = "GNBCUCP:GNBCUCPFunction", "GNBCUUP:GNBCUUPFunction", "GNBDU:GNBDUFunction"
CLASS_SCS = {"Low-Band": 15, "Mid-Band": 30, "High-Band": 120}
NO_NR = "This node has no gNodeB (no GNBDUFunction): add NR with the NR wizard on the Radio page first."


# ======================================================================= small helpers
def _first(v: Any) -> str | None:
    r = _refs(v)
    return r[0] if r else None


def _ints(v: Any) -> list[int]:
    vals = v if isinstance(v, list) else [v] if v not in (None, "") else []
    return [n for n in (_int(x) for x in vals) if n is not None]


def mhz(n: int | None) -> str:
    return f"{nr.arfcn_to_mhz(n):.3f} MHz" if n is not None else "—"


def band_class(band: int | None) -> str | None:
    """Ericsson's cell classes in the model's rules: FDD = Low-Band, TDD in FR1 = Mid-Band, FR2 = High-Band."""
    if band is None or not nr.duplex(band):
        return None
    if nr.is_fr2(band):
        return "High-Band"
    return "Low-Band" if nr.duplex(band) == "FDD" else "Mid-Band"


IMPLIED = ("ENodeBFunction=1", "GNBDUFunction=1", "GNBCUCPFunction=1", "GNBCUUPFunction=1", "GUtraNetwork=1", "NRNetwork=1",
           "EUtraNetwork=1")


def nice(dn: str | None) -> str:
    """An MO as text that names it and can wrap on a phone: its RDNs below ManagedElement, without the function and
    network levels that are implied (there is one of each), joined by ' › '. The exact DN shows in the change list."""
    if not dn:
        return ""
    rdns = short(dn).split(",")
    keep = [r for k, r in enumerate(rdns) if r not in IMPLIED or k == len(rdns) - 1]
    return " › ".join(keep)


def own(dn: str) -> str:
    """The MO's class and ID, for change-list labels: the exact DN is printed under each label, and with a space the
    label can wrap in the narrow change card on a phone (ExternalGNodeBFunction=315010-1001 cannot)."""
    return f"{rcls(dn)} {rid(dn)}"


def eff(c: Ctx, q: str, a: dict, keys: tuple) -> dict:
    """A copy of an MO's attributes with the model default filled in where a key is unset (what the node uses)."""
    out = dict(a)
    for k in keys:
        if out.get(k) is None:
            d = _model_default(c, q, k)
            out[k] = {"true": True, "false": False}.get(d, d) if isinstance(d, str) else d
    return out


def eset(p: Plan, dn: str, want: dict, raw: dict, ea: dict, label: str, phase: str | None = None) -> bool:
    """p.set for the values that differ from what the node uses (ea: with model defaults filled in), with the node's
    real values (raw) as the old ones, so the review shows them and undo restores exactly what was there."""
    want = {k: v for k, v in want.items() if not _same(ea.get(k), v)}
    return p.set(dn, want, raw, label=label, phase=phase) if want else False


def nr_plmn(p: Any) -> dict | None:
    """A GNBDU/GNBCUCP/GNBCUUP PLMNId ({mcc: "315", mnc: "010"}) from either form."""
    if not isinstance(p, dict):
        return None
    try:
        mcc = f"{int(p['mcc']):03d}"
        mnc = str(p["mnc"])
        if p.get("mncLength") or not mnc.isdigit() or isinstance(p["mnc"], int):
            mnc = f"{int(p['mnc']):0{int(p.get('mncLength') or max(2, len(mnc)))}d}"
        return {"mcc": mcc, "mnc": mnc}
    except (KeyError, TypeError, ValueError):
        return None


def lte_plmn(p: Any) -> dict | None:
    """The Lrat PlmnIdentity ({mcc: 315, mnc: 10, mncLength: 3}) of an NR PLMNId."""
    q = nr_plmn(p)
    return {"mcc": int(q["mcc"]), "mnc": int(q["mnc"]), "mncLength": len(q["mnc"])} if q else None


def ptxt(p: Any) -> str:
    q = nr_plmn(p)
    return f"{q['mcc']}-{q['mnc']}" if q else "—"


def same_plmn(a: Any, b: Any) -> bool:
    return ptxt(a) == ptxt(b) and ptxt(a) != "—"


PLMN_RX = re.compile(r"^\s*([02-79]\d\d)\s*[-/ ]\s*(\d{2,3})\s*$")


def parse_plmns(v: Vals, key: str, required: bool = True) -> list[dict] | None:
    raw = v.str(key, required=required)
    if raw is None:
        return None if required else []
    out: list[dict] = []
    for part in [x for x in re.split(r"[,;\s]+(?=\d{3}\s*[-/])|[,;]", raw) if x.strip()]:
        m = PLMN_RX.match(part)
        if not m:
            v.p.err(f"'{part.strip()}' is not MCC-MNC (like 315-010 or 240-07). The model: MCC is three digits and does not "
                    "start with 1 or 8; MNC is two or three digits (010 and 10 are different).", key)
            return None
        p = {"mcc": m[1], "mnc": m[2]}
        if any(same_plmn(p, x) for x in out):
            v.p.err(f"{m[1]}-{m[2]} is listed twice.", key)
            return None
        out.append(p)
    return out


# ======================================================================= the gNodeB and its cells
def gnb(c: Ctx) -> dict:
    """This node's gNodeB: its functions, ID, ID length and PLMN."""
    du = (c.of("GNBDUFunction") or [None])[0]
    cucp = (c.of("GNBCUCPFunction") or [None])[0]
    cuup = (c.of("GNBCUUPFunction") or [None])[0]
    src = c.a(cucp) if cucp else c.a(du)
    gid = _int(src.get("gNBId"))
    ln = _int(src.get("gNBIdLength")) or _int(_model_default(c, QGDU, "gNBIdLength")) or 22
    return {"du": du, "cucp": cucp, "cuup": cuup, "id": gid, "len": ln, "plmn": nr_plmn(c.a(cucp).get("pLMNId")) if cucp else None}


def cid_max(length: int) -> int:
    """The highest cellLocalId a gNB ID length leaves room for (NCI = gNB ID and cell ID in 36 bits; model max 16383)."""
    return min(16383, 2 ** (36 - length) - 1)


def nci(gid: int | None, length: int, cid: int | None) -> int | None:
    return None if gid is None or cid is None else gid * 2 ** (36 - length) + cid


def cu_of(c: Ctx, du: str) -> str | None:
    """The NRCellCU of an NRCellDU: the one with the same cellLocalId (as the model matches them)."""
    cid = _int(c.a(du).get("cellLocalId"))
    cus = [x for x in c.of("NRCellCU") if rcls(parent(x)) == "GNBCUCPFunction"]
    m = [x for x in cus if cid is not None and _int(c.a(x).get("cellLocalId")) == cid]
    if m:
        return m[0]
    same = [x for x in cus if rid(x) == rid(du)]
    return same[0] if same else None


def radio_bands(c: Ctx, sef: str | None) -> list[int]:
    return [b["band"] for b in nr.parse_fq_bands(c.a(sef).get("nRFqBands"))] if sef else []


def bands_for(c: Ctx, dl: int | None, sef: str | None) -> list[int]:
    """The NR bands an NR-ARFCN is in, the radio's own first."""
    if dl is None:
        return []
    cand = nr.bands_of_arfcn(dl)
    radio = set(radio_bands(c, sef))
    return [b for b in cand if b in radio] or cand


def ninfo(c: Ctx, du: str, live: bool = False) -> dict:
    """What the NR tasks need to know about an NR cell (and its carrier, CU cell and sector)."""
    a = c.read(du) if live else c.a(du)
    sc = _first(a.get("nRSectorCarrierRef"))
    sa = (c.read(sc) if live else c.a(sc)) if sc else {}
    cu = cu_of(c, du)
    ca = (c.read(cu) if live else c.a(cu)) if cu else {}
    sef = sa.get("sectorEquipmentFunctionRef")
    dl = _int(sa.get("arfcnDL"))
    bands = _ints(a.get("bandListManual")) or _ints(a.get("bandList")) or bands_for(c, dl, sef)
    band = bands[0] if bands else None
    ssb = _int(a.get("ssbFrequency"))
    return {"dn": du, "id": rid(du), "name": f"NRCellDU={rid(du)}", "label": a.get("userLabel"), "a": a,
            "sc": sc, "sa": sa, "cu": cu, "ca": ca, "sef": sef, "band": band, "bands": bands,
            "duplex": nr.duplex(band) if band else None, "klass": band_class(band),
            "dl": dl, "ul": _int(sa.get("arfcnUL")), "bw": _int(sa.get("bSChannelBwDL")),
            "scs": _int(a.get("subCarrierSpacing")), "ssb_scs": _int(a.get("ssbSubCarrierSpacing")),
            "ssb": ssb or None, "ssb_auto": not ssb, "ssb_sel": _int(a.get("ssbFrequencyAutoSelected")),
            "pci": _int(a.get("nRPCI")), "tac": _int(a.get("nRTAC")), "cid": _int(a.get("cellLocalId")),
            "admin": a.get("administrativeState"), "oper": a.get("operationalState"),
            "sa_mode": a.get("secondaryCellOnly") in (False, "false"), "fq": ca.get("nRFrequencyRef")}


def ctitle(i: dict) -> str:
    return i["name"] + (f" ({i['label']})" if i.get("label") else "")


def csub(i: dict) -> str:
    parts = [i["duplex"] or "band unknown", f"n{i['band']}" if i["band"] else None,
             f"NR-ARFCN {i['dl']}" if i["dl"] is not None else "no carrier", f"{i['bw']} MHz" if i["bw"] else None,
             f"{i['scs']} kHz" if i["scs"] else None, f"PCI {i['pci']}", f"TAC {i['tac']}"]
    return " · ".join(x for x in parts if x)


def cstate(i: dict) -> tuple[str, str]:
    st = (i["admin"], i["oper"])
    tone = "good" if st == ("UNLOCKED", "ENABLED") else "warning" if st[0] == "LOCKED" else "critical"
    return f"{str(st[0] or '').lower()}, {str(st[1] or '').lower()}", tone


def cell_opt(c: Ctx, du: str, why=None) -> dict:
    i = ninfo(c, du)
    return opt(du, ctitle(i), csub(i), cstate(i), disabled=why(i) if why else None)


def carrier_cells(c: Ctx, sc: str) -> list[str]:
    return [x for x in c.of("NRCellDU") if sc in _refs(c.a(x).get("nRSectorCarrierRef"))]


def lte_on_sector(c: Ctx, sef: str | None) -> list[dict]:
    """LTE cells on the same sector (the radio is shared: mixed mode): their frequency span and power."""
    out = []
    if not sef:
        return out
    for sc in c.of("SectorCarrier"):
        if sef not in _refs(c.a(sc).get("sectorFunctionRef")):
            continue
        for cell in c.of("EUtranCellFDD") + c.of("EUtranCellTDD"):
            ca = c.a(cell)
            if sc not in _refs(ca.get("sectorCarrierRef")):
                continue
            fdd = rcls(cell) == "EUtranCellFDD"
            ear = _int(ca.get("earfcndl") if fdd else ca.get("earfcn"))
            b = lte_band(ear) if ear is not None else None
            bw = _int(ca.get("dlChannelBandwidth") if fdd else ca.get("channelBandwidth"))
            out.append({"cell": cell, "sc": sc, "earfcn": ear, "mhz": b[1] if b else None, "band": b[0] if b else None,
                        "bw": bw / 1000 if bw else None, "power": _int(c.a(sc).get("configuredMaxTxPower"))})
    return out


def overlap_lte(c: Ctx, p: Plan, sef: str | None, dl: int, bw: int, what: str) -> None:
    """Warn when an NR channel overlaps an LTE cell on the same radio (mixed mode)."""
    lo, hi = nr.arfcn_to_mhz(dl) - bw / 2, nr.arfcn_to_mhz(dl) + bw / 2
    for x in lte_on_sector(c, sef):
        if x["mhz"] is None or not x["bw"]:
            continue
        a, b = x["mhz"] - x["bw"] / 2, x["mhz"] + x["bw"] / 2
        if a < hi - 1e-6 and b > lo + 1e-6:
            p.warn(f"{what} ({lo:.2f}–{hi:.2f} MHz) overlaps {rcls(x['cell'])}={rid(x['cell'])} (EARFCN {x['earfcn']}, "
                   f"{a:.1f}–{b:.1f} MHz) on the same radio: the two carriers interfere. Move one of them, or use Ericsson "
                   "Spectrum Sharing (essScPairId).", "danger")


def ssb_rule(dl: int, ssb: int, scs: int) -> str | None:
    """The model's rule for ssbFrequency against the carrier's arfcnDL (NRCellDU.ssbFrequency dependencies)."""
    d = dl - ssb
    if nr.arfcn_to_mhz(dl) < 3000:
        m = 3 if scs == 15 else 6
        if d % m:
            return (f"(arfcnDL − ssbFrequency) = {d} is not a multiple of {m}: the model requires 'multiple of 3 for "
                    "subCarrierSpacing 15 kHz' and 'multiple of 6 for subCarrierSpacing 30 kHz' below 3 GHz.")
    elif d % 2:
        return f"(arfcnDL − ssbFrequency) = {d} is odd: above 3 GHz the model requires a multiple of two."
    return None


def ssb_inside(dl: int, bw: int, scs: int, ssb: int) -> bool:
    """Whether the 20 resource blocks of the SS block lie inside the channel (with the guard bands)."""
    room = bw / 2 - (240 * scs) / 2000 - 0.5
    return abs(nr.arfcn_to_mhz(ssb) - nr.arfcn_to_mhz(dl)) <= room + 1e-6


def ssb_problem(dl: int | None, bw: int | None, scs: int | None, ssb: int) -> str | None:
    if dl is None or not bw or not scs:
        return None
    if not ssb_inside(dl, bw, scs, ssb):
        return (f"SSB {ssb} ({mhz(ssb)}) is not inside the {bw} MHz channel at {mhz(dl)} (the model: 'within "
                "bSChannelBwDL'; the SS block is 20 resource blocks wide).")
    return ssb_rule(dl, ssb, scs)


def arfcn_model_rule(n: int, band: int | None) -> str | None:
    """NRSectorCarrier.arfcnDL / arfcnUL description: the node's own limits on top of the 3GPP raster."""
    if n < 600000:
        if band == 41:
            return None if n % 6 == 0 else "For band n41 the model requires a multiple of 6 below 600000."
        return None if n % 20 == 0 else "Below 600000 the model requires a multiple of 20 (band n41: of 6)."
    if n <= 2016666:
        return None if n % 2 == 0 else ("Between 600000 and 2016666 the model allows only even values (this node does not "
                                        "use the 15 kHz raster's odd channels).")
    return None if n % 2 else "Above 2016666 the model allows only odd values."


# ======================================================================= the LTE side (EN-DC) of this gNodeB
def lte_gnb(c: Ctx, g: dict | None = None) -> str | None:
    """This node's own gNodeB as the LTE side lists it (ExternalGNodeBFunction with its ID and PLMN)."""
    g = g or gnb(c)
    if g["id"] is None:
        return None
    for x in c.of("ExternalGNodeBFunction"):
        a = c.a(x)
        if _int(a.get("gNodeBId")) == g["id"] and (not g["plmn"] or same_plmn(a.get("gNodeBPlmnId"), g["plmn"])):
            return x
    return None


def lte_cell(c: Ctx, ext: str | None, cid: int | None) -> str | None:
    if not ext or cid is None:
        return None
    return next((x for x in c.kids(ext, "ExternalGUtranCell") if _int(c.a(x).get("localCellId")) == cid), None)


def refs_from(c: Ctx, target: str, cls: str, attr: str) -> list[str]:
    return [d for d in c.of(cls) if target in (_refs(c.a(d).get(attr)) or [c.a(d).get(attr)])]


def anchors_of(c: Ctx, xcell: str | None) -> list[str]:
    """LTE cells that anchor EN-DC on an NR cell (their GUtranCellRelation points at its ExternalGUtranCell)."""
    if not xcell:
        return []
    return sorted({parent(parent(r)) for r in refs_from(c, xcell, "GUtranCellRelation", "neighborCellRef")})


def remote_peers(c: Ctx) -> list[str]:
    """Other nodes that keep their own records of this gNodeB's cells (Xn neighbours, X2 eNodeBs)."""
    out = []
    own_enb = _int(c.a(f"{ME},ENodeBFunction=1").get("eNBId"))
    for x in c.of("ExternalGNBCUCPFunction"):
        out.append(f"gNodeB {c.a(x).get('gNBId')} (Xn neighbour)")
    for x in c.of("ExternalENodeBFunction"):
        if rcls(parent(parent(x))) == "GNBCUCPFunction" and _int(c.a(x).get("eNodeBId")) != own_enb:
            out.append(f"eNodeB {c.a(x).get('eNodeBId')} (X2 neighbour)")
    return out


# ======================================================================= dependants: keep this node's records in step
class Deps:
    """Creates, re-creates and deletes the records that follow an NR cell's settings, reusing what exists.

    Phases: "prepare" (new frequencies and frequency relations), "main" (the change itself, with the deletes of the
    records whose restricted references must change), "relink" (those records created again), "cleanup"."""

    def __init__(self, c: Ctx, p: Plan):
        self.c, self.p = c, p
        self.new: dict[str, dict] = {}
        self.gone: set[str] = set()
        p.phase("main", "Apply the change")

    # -- bookkeeping
    def exists(self, dn: str) -> bool:
        return (dn in self.c.mos and dn not in self.gone) or dn in self.new

    def attrs(self, dn: str | None) -> dict:
        if not dn:
            return {}
        return self.new[dn] if dn in self.new else self.c.a(dn)

    def kids(self, par: str, cls: str) -> list[str]:
        return [k for k in self.c.kids(par, cls) if k not in self.gone] + \
            [d for d in self.new if parent(d) == par and rcls(d) == cls]

    def free_id(self, par: str, cls: str, want: str) -> str:
        dn, n = f"{par},{cls}={want}", 2
        while self.exists(dn):
            dn, n = f"{par},{cls}={want}_{n}", n + 1
        return dn

    def room(self, par: str, cls: str, what: str) -> bool:
        mx = _cls_max(self.c, par, cls)
        if mx is not None and len(self.kids(par, cls)) >= mx:
            self.p.err(f"{nice(par)} already has the most {cls} the model allows ({mx}): {what} cannot be added.")
            return False
        return True

    def relink(self) -> str:
        self.p.phase("relink", "Re-create the records whose references cannot change", role="main")
        return "relink"

    def create(self, dn: str, attrs: dict, label: str, phase: str = "prepare") -> str:
        if dn in self.new:
            return dn
        if phase == "relink":
            self.relink()
        self.p.create(dn, attrs, label=label, phase=phase)
        self.new[dn] = dict(attrs)
        if dn in self.gone:
            self._recreated(dn, label)
        return dn

    def _recreated(self, dn: str, label: str) -> None:
        """dn was deleted earlier in this plan and is now created again under the same name.

        The run's check that it is gone no longer applies, and its two diff entries become one change (old → new
        values), so the review shows what really changes and the undo check expects the MO back with its old values
        (two entries for one DN would expect it both present and absent)."""
        p = self.p
        p.verify[:] = [x for x in p.verify if not (x["dn"] == dn and x.get("exists") is False)]
        di = next((k for k, d in enumerate(p.diff) if d["dn"] == dn and d["op"] == "delete"), None)
        ci = max((k for k, d in enumerate(p.diff) if d["dn"] == dn and d["op"] == "create"), default=None)
        if di is None or ci is None:
            return
        old = self.copy(dn) if dn in self.c.mos else {}
        new = self.new[dn]
        attrs = [{"name": k, "old": old.get(k), "new": new.get(k)} for k in dict.fromkeys([*new, *old])
                 if not _same(old.get(k), new.get(k))]
        p.diff[di] = {**p.diff[di], "op": "set", "label": f"{label} (deleted and created again: a reference in it is set only "
                                                                f"at creation)", "attrs": attrs}
        del p.diff[ci]

    def delete(self, dn: str, label: str, phase: str = "main") -> None:
        if dn in self.gone:
            return
        for k in sorted((d for d in self.c.mos if d.startswith(dn + ",")), key=lambda d: -d.count(",")):
            if k not in self.gone:      # children first, each journaled, so undo puts every one of them back
                self.p.delete(k, label=f"{own(k)} (under {own(dn)})", phase=phase)
                self.gone.add(k)
        self.p.delete(dn, label=label, phase=phase)
        self.gone.add(dn)

    def copy(self, dn: str, drop: tuple = ()) -> dict:
        """The writable attributes an MO has now (to create it again)."""
        q = self.c.q(dn)
        out = {}
        for k, v in self.c.read(dn).items():
            ad = self.c.mom.attr(q, k)
            if not ad or ad.get("readOnly") or ad.get("key") or k in drop or v in (None, "", []):
                continue
            out[k] = v
        return out

    # -- NR frequencies (GNBCUCP)
    def nr_freq(self, ssb: int, scs: int, why: str) -> str | None:
        g = gnb(self.c)
        if not g["cucp"]:
            return None
        nets = self.c.of("NRNetwork", g["cucp"])
        net = nets[0] if nets else f"{g['cucp']},NRNetwork=1"
        if not nets and net not in self.new:
            self.create(net, {}, "NR network (holds the NR frequencies)")
        for f in self.kids(net, "NRFrequency"):
            a = self.attrs(f)
            if _int(a.get("arfcnValueNRDl")) == ssb and _int(a.get("smtcScs")) == scs:
                if f not in self.new:
                    self.p.note(f"The NR frequency of SSB {ssb} at {scs} kHz exists as {nice(f)}: reused.")
                return f
        if not self.room(net, "NRFrequency", f"NR frequency {ssb}"):
            return None
        simple = self.c.a(net).get("simpleNRFreqSmtc") in (True, "true")
        per, off, dur = (_int(_model_default(self.c, QFQ, k)) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
        name = f"{ssb}-{scs}" if simple else f"{ssb}-{scs}-{per}-{off}-{dur}"
        dn = f"{net},NRFrequency={name}"
        if self.exists(dn):
            self.p.err(f"{nice(dn)} exists with other values (arfcnValueNRDl {self.attrs(dn).get('arfcnValueNRDl')}, smtcScs "
                       f"{self.attrs(dn).get('smtcScs')}): the model requires the name to match them. Fix it first.")
            return None
        attrs: dict[str, Any] = {"arfcnValueNRDl": ssb, "smtcScs": scs}
        if not simple:
            attrs.update(smtcPeriodicity=per, smtcOffset=off, smtcDuration=dur)
        self.create(dn, attrs, f"NR frequency SSB {ssb} ({mhz(ssb)}, {scs} kHz)")
        self.p.derive(nice(dn), f"arfcnValueNRDl {ssb}, smtcScs {scs} kHz" + ("" if simple else f", SMTC {per}/{off}/{dur} ms"),
                      f"{why} The model: 'The RDN of this MO is NRFrequency=arfcnValueNRDl-smtcScs-smtcPeriodicity-smtcOffset-"
                      "smtcDuration' (the short form arfcnValueNRDl-smtcScs only when NRNetwork.simpleNRFreqSmtc is true"
                      + (", as it is here" if simple else ", which it is not here") + "); SMTC: the model defaults.")
        return dn

    def nr_relations(self, i: dict, old_fq: str, new_fq: str) -> None:
        """NR relations on this node that reach the cell through its old NR frequency move to the new one."""
        c, p, cu = self.c, self.p, i["cu"]
        moved = 0
        # the cell's own relation to its frequency (SIB2 intra-frequency): one to the new frequency as well
        own = [fr for fr in self.kids(cu, "NRFreqRelation") if self.attrs(fr).get("nRFrequencyRef") == old_fq]
        if own and not any(self.attrs(fr).get("nRFrequencyRef") == new_fq for fr in self.kids(cu, "NRFreqRelation")):
            if self.room(cu, "NRFreqRelation", "the relation to its new frequency"):
                self.create(self.free_id(cu, "NRFreqRelation", rid(new_fq)), {**self.copy(own[0], ("nRFrequencyRef",)),
                            "nRFrequencyRef": new_fq}, f"NRCellCU={rid(cu)} → its new NR frequency")
                p.derive(f"NRCellCU={rid(cu)} → {rid(new_fq)}", "new frequency relation, settings copied from "
                         f"{nice(own[0])}", "The cell's own frequency needs a relation (intra-frequency, broadcast in SIB2); "
                         "the old one stays for the neighbours that remain on the old frequency.")
        for rel in c.of("NRCellRelation"):
            if c.a(rel).get("nRCellRef") != cu or rcls(parent(rel)) != "NRCellCU" or rel in self.gone:
                continue
            x, fr = parent(rel), c.a(rel).get("nRFreqRelationRef")
            if self.attrs(fr).get("nRFrequencyRef") == new_fq:
                continue
            fr2 = next((f for f in self.kids(x, "NRFreqRelation") if self.attrs(f).get("nRFrequencyRef") == new_fq), None)
            if not fr2:
                if not self.room(x, "NRFreqRelation", "a relation to the cell's new frequency"):
                    return
                base = self.copy(fr, ("nRFrequencyRef",)) if fr and fr in c.mos else {}
                fr2 = self.create(self.free_id(x, "NRFreqRelation", rid(new_fq)), {**base, "nRFrequencyRef": new_fq},
                                  f"NRCellCU={rid(x)} → NR frequency {rid(new_fq)}")
            attrs = {**self.copy(rel, ("nRFreqRelationRef",)), "nRFreqRelationRef": fr2}
            self.delete(rel, f"NRCellCU={rid(x)} relation {rid(rel)} → {i['name']} (old frequency)")
            self.create(rel, attrs, f"NRCellCU={rid(x)} relation {rid(rel)} → {i['name']} (new frequency)", "relink")
            moved += 1
        if moved:
            p.derive("NR relations to the cell", f"{moved} re-created on the new frequency",
                     "NRCellRelation.nRFreqRelationRef and NRFreqRelation.nRFrequencyRef are restricted (set only when created): "
                     "the relations of this node's other cells to this cell are deleted and created again with the same "
                     "name and settings, under a relation to the new frequency.")

    # -- the LTE side (EN-DC)
    def lte_ssf(self, ssb: int, scs: int, band: int | None, like: str | None, smtc: tuple | None = None) -> str | None:
        c = self.c
        gnet = parent(like) if like else (c.of("GUtraNetwork") or [None])[0]
        if not gnet:
            return None
        dflt = tuple(_int(_model_default(c, QSSF, k)) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
        if smtc is None:
            smtc = tuple(_int(c.a(like).get(k)) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration")) if like else dflt
        smtc = tuple(x if x is not None else d for x, d in zip(smtc, dflt))
        cand = [d for d in self.kids(gnet, "GUtranSyncSignalFrequency")
                if _int(self.attrs(d).get("arfcn")) == ssb and _int(self.attrs(d).get("smtcScs")) == scs]
        exact = [d for d in cand if tuple(_int(self.attrs(d).get(k)) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration")) == smtc]
        if exact or cand:
            return (exact or cand)[0]
        if not self.room(gnet, "GUtranSyncSignalFrequency", f"NR-ARFCN {ssb}"):
            return None
        want = f"{ssb}-{scs}" if smtc == dflt else f"{ssb}-{scs}-{smtc[0]}-{smtc[1]}-{smtc[2]}"
        dn = self.free_id(gnet, "GUtranSyncSignalFrequency", want)
        self.create(dn, {"arfcn": ssb, "smtcScs": scs, "band": band if band else None, "smtcPeriodicity": smtc[0],
                         "smtcOffset": smtc[1], "smtcDuration": smtc[2]}, f"LTE side: NR SSB frequency {ssb} ({scs} kHz)")
        self.p.derive(nice(dn), f"arfcn {ssb}, band n{band}, {scs} kHz, SMTC {smtc[0]}/{smtc[1]}/{smtc[2]} ms",
                      "The anchor cells measure the NR cell on its SSB frequency. arfcn, smtcScs and the SMTC are restricted and "
                      "'Must match GUtranSyncSignalFrequencyId' (model); the SMTC is copied from the old frequency.")
        return dn

    def lte_follow_ssb(self, i: dict, ssb: int, scs: int, smtc: tuple | None = None) -> None:
        """The LTE side's record of the cell moves to the new SSB frequency (re-created: the reference is restricted).
        smtc: a measurement window the new frequency must use (when the old one would miss the SSB burst)."""
        c, p = self.c, self.p
        ext = lte_gnb(c)
        x = lte_cell(c, ext, i["cid"])
        if not x:
            return
        old = c.a(x).get("gUtranSyncSignalFrequencyRef")
        if old and _int(c.a(old).get("arfcn")) == ssb and _int(c.a(old).get("smtcScs")) == scs and (
                smtc is None or tuple(_int(c.a(old).get(k)) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration")) == smtc):
            return
        new = self.lte_ssf(ssb, scs, i["band"], old, smtc)
        if new and new == old:
            return
        if not new:
            p.warn(f"EN-DC: {nice(x)} cannot follow (this node has no GUtraNetwork): set it up again with the EN-DC task.")
            return
        rels = refs_from(c, x, "GUtranCellRelation", "neighborCellRef")
        plan_rels = []
        for r in rels:
            gfr, anchor = parent(r), parent(parent(r))
            gfr2 = next((f for f in self.kids(anchor, "GUtranFreqRelation")
                         if self.attrs(f).get("gUtranSyncSignalFrequencyRef") == new), None)
            if not gfr2:
                if not self.room(anchor, "GUtranFreqRelation", f"a relation to NR-ARFCN {ssb}"):
                    return
                gfr2 = self.create(self.free_id(anchor, "GUtranFreqRelation", f"{ssb}-{scs}"),
                                   {**self.copy(gfr, ("gUtranSyncSignalFrequencyRef",)), "gUtranSyncSignalFrequencyRef": new},
                                   f"{rcls(anchor)}={rid(anchor)} → NR SSB {ssb} (settings copied from {rid(gfr)})")
            plan_rels.append((r, gfr, gfr2, self.copy(r, ("neighborCellRef",))))
        xattrs = {**self.copy(x, ("gUtranSyncSignalFrequencyRef",)), "gUtranSyncSignalFrequencyRef": new}
        for r, *_ in plan_rels:
            self.delete(r, f"EN-DC relation {own(parent(parent(r)))} → {own(r)} (old SSB)")
        self.delete(x, f"LTE side: {i['name']} as {own(x)} (old SSB)")
        self.create(x, xattrs, f"LTE side: {i['name']} as {own(x)} on SSB {ssb}", "relink")
        for r, gfr, gfr2, ra in plan_rels:
            self.create(f"{gfr2},GUtranCellRelation={rid(r)}", {**ra, "neighborCellRef": x},
                        f"EN-DC relation {rcls(parent(gfr2))}={rid(parent(gfr2))} → {i['name']}", "relink")
        p.derive(f"EN-DC records of {i['name']}", f"{nice(x)} on {nice(new)}" + (f", {len(plan_rels)} anchor relation(s)" if plan_rels else ""),
                 "ExternalGUtranCell.gUtranSyncSignalFrequencyRef, GUtranFreqRelation.gUtranSyncSignalFrequencyRef and "
                 "GUtranCellRelation.neighborCellRef are restricted (model): the LTE side's record of the cell and the anchor "
                 "relations are deleted and created again with their settings, on the new SSB frequency.")
        for r, gfr, *_ in plan_rels:
            if not [k for k in self.kids(gfr, "GUtranCellRelation")]:
                p.warn(f"{nice(gfr)} (to the old SSB frequency) has no NR cell left under it: the anchor still measures that "
                       "frequency for EN-DC. Remove it (Model browser) if no other gNodeB uses it.")

    def lte_set(self, i: dict, attrs: dict, why: str) -> None:
        """Plain settings of the LTE side's record of the cell (PCI, TAC, local cell ID, PLMNs)."""
        x = lte_cell(self.c, lte_gnb(self.c), i["cid"])
        if x and x not in self.gone:
            if self.p.set(x, attrs, self.c.read(x), label=f"LTE side: {i['name']} as {own(x)}"):
                self.p.derive(f"EN-DC record {nice(x)}", ", ".join(f"{k} {_fmt(v)}" for k, v in attrs.items()), why)

    def lte_gnb_recreate(self, new_id: int, new_len: int, new_plmn: dict, why: str) -> None:
        """The LTE side's record of this gNodeB (ID, length and PLMN are restricted) and everything under it, created
        again with the new identity; the anchor relations follow."""
        c, p = self.c, self.p
        g = gnb(c)
        ext = lte_gnb(c, g)
        if not ext:
            return
        a = c.read(ext)
        lp = lte_plmn(new_plmn)
        if _int(a.get("gNodeBId")) == new_id and _int(a.get("gNodeBIdLength")) == new_len and same_plmn(a.get("gNodeBPlmnId"), lp):
            return
        gnet = parent(ext)
        others = [x for x in c.of("ExternalGNodeBFunction") if x != ext and _int(c.a(x).get("gNodeBId")) == new_id
                  and same_plmn(c.a(x).get("gNodeBPlmnId"), lp)]
        if others:
            p.err(f"The LTE side already lists a gNodeB {new_id} in PLMN {ptxt(lp)} ({nice(others[0])}): remove it first.")
            return
        old_id = _int(a.get("gNodeBId"))
        ext2 = self.free_id(gnet, "ExternalGNodeBFunction", f"{plmn_compact(lp)}-{new_id}")
        rename = lambda s: re.sub(rf"^{old_id}-", f"{new_id}-", s) if old_id is not None else s  # noqa: E731
        tps = c.kids(ext, "TermPointToGNB")
        cells = c.kids(ext, "ExternalGUtranCell")
        rels = [(r, x) for x in cells for r in refs_from(c, x, "GUtranCellRelation", "neighborCellRef")]
        for x in cells:
            lid = _int(c.a(x).get("localCellId"))
            if lid is not None and lid > 2 ** (36 - new_len) - 1:
                p.err(f"{nice(x)} has localCellId {lid}, more than a {new_len}-bit gNodeB ID leaves room for "
                      f"({2 ** (36 - new_len) - 1}; model: 'localCellId =< (2^(36-ExternalGNodeBFunction::gNodeBIdLength))-1').")
                return
        new_rels = []
        for r, x in rels:
            new_rels.append((r, x, self.copy(r, ("neighborCellRef",))))
        keep = {"tp": [(tp, self.copy(tp)) for tp in tps], "cells": [(x, self.copy(x)) for x in cells]}
        for r, *_ in new_rels:
            self.delete(r, f"EN-DC relation {own(parent(parent(r)))} → {own(r)} (old gNodeB record)")
        self.delete(ext, f"LTE side: gNodeB {old_id} ({own(ext)})")
        self.create(ext2, {**self.copy(ext, ("gNodeBId", "gNodeBIdLength", "gNodeBPlmnId", "gNBId")), "gNodeBId": new_id,
                           "gNodeBIdLength": new_len, "gNodeBPlmnId": lp}, f"LTE side: gNodeB {new_id} ({ptxt(lp)}, {new_len} bits)", "relink")
        unlock = []
        for tp, ta in keep["tp"]:
            dn = f"{ext2},{rcls(tp)}={rid(tp)}"
            st = ta.get("administrativeState")
            self.create(dn, {**ta, "administrativeState": "LOCKED"}, f"LTE side: X2 link to gNodeB {new_id}", "relink")
            if st and st != "LOCKED":
                unlock.append((dn, st))
        for x, xa in keep["cells"]:
            if lp and xa.get("plmnIdList"):
                xa["plmnIdList"] = [lp if same_plmn(q, lte_plmn(g["plmn"])) else q for q in xa["plmnIdList"]]
            self.create(f"{ext2},ExternalGUtranCell={rename(rid(x))}", xa, f"LTE side: NR cell {xa.get('localCellId')} of gNodeB {new_id}", "relink")
        for r, x, ra in new_rels:
            nx = f"{ext2},ExternalGUtranCell={rename(rid(x))}"
            self.create(f"{parent(r)},GUtranCellRelation={rename(rid(r))}", {**ra, "neighborCellRef": nx},
                        f"EN-DC relation {rcls(parent(parent(r)))}={rid(parent(parent(r)))} → NR cell {rid(nx)}", "relink")
        if unlock:
            p.phase("cleanup", "Bring the re-created X2 link back into service", role="cleanup")
            for dn, st in unlock:
                p.set(dn, {"administrativeState": st}, {"administrativeState": "LOCKED"}, label=f"LTE side: X2 link {own(dn)}",
                      phase="cleanup")
                # one diff entry per new MO (its final state), one check per value: created LOCKED is not the end state,
                # and undo expects the created link gone, not a value on it
                p.diff[:] = [d for d in p.diff if not (d["dn"] == dn and d["op"] == "set" and d["phase"] == "cleanup")]
                for d in p.diff:
                    if d["dn"] == dn and d["op"] == "create":
                        d["label"] += " (created locked, then unlocked)"
                        for x in d["attrs"]:
                            if x["name"] == "administrativeState":
                                x["new"] = st
                for x in p.verify:
                    if x["dn"] == dn and x.get("exists") is True and "administrativeState" in (x.get("attrs") or {}):
                        x["attrs"] = {k: v for k, v in x["attrs"].items() if k != "administrativeState"}
        p.derive("EN-DC records of this gNodeB", f"{nice(ext)} → {nice(ext2)}" + (f", {len(cells)} NR cell(s), {len(rels)} "
                 "anchor relation(s)" if cells else ""),
                 f"{why} ExternalGNodeBFunction.gNodeBId, gNodeBIdLength and gNodeBPlmnId are restricted (model: set only when "
                 "it is created): the LTE side's record of this gNodeB, its X2 link (created LOCKED, as 'To set [ipAddress], "
                 "administrativeState must be LOCKED', then put back), its NR cells and the anchor relations are created again "
                 "with the new identity and their settings.")


# ======================================================================= base classes
class NrCellTask(Task):
    """A task on one NR cell (NRCellDU), with its carrier, CU cell and the LTE side's records in reach."""
    category = CAT
    disruption = "service"
    target_label = "Which NR cell?"

    def applicable(self, c):
        if not c.of("GNBDUFunction"):
            return NO_NR
        return None if c.of("NRCellDU") else "The gNodeB has no NR cells (NRCellDU): add one with the NR wizard on the Radio page first."

    def why_not(self, i: dict) -> str | None:
        return None

    def targets(self, c):
        return [cell_opt(c, du, self.why_not) for du in c.of("NRCellDU")]

    def live(self, c, t):
        i = ninfo(c, t)
        return [t, i["sc"], i["cu"]]

    def intro(self, c, t):
        i = ninfo(c, t)
        rows = [{"label": "NR cell", "value": ctitle(i)},
                {"label": "State", "value": f"{i['admin']}, {i['oper']}" + (f" · {i['a'].get('cellState')}" if i["a"].get("cellState") else "")},
                {"label": "Carrier", "value": (f"{nice(i['sc'])} · {i['duplex'] or '?'} n{i['band']} · NR-ARFCN {i['dl']}/{i['ul']} "
                                               f"({mhz(i['dl'])}) · {i['bw']} MHz · {i['scs']} kHz") if i["sc"] else "none (nRSectorCarrierRef is empty)"}]
        return rows + self.more_intro(c, i)

    def more_intro(self, c: Ctx, i: dict) -> list[dict]:
        return []

    def _plan(self, c: Ctx, t: str | None, v: Vals, p: Plan) -> None:
        raise NotImplementedError

    def plan(self, c, t, v, p):
        self._plan(c, t, v, p)
        if not p.errors:
            self_check(c, p)


def lock_cell(p: Plan, i: dict, why: str) -> None:
    p.lock(i["dn"], ctitle(i), why)


def lock_carrier(c: Ctx, p: Plan, sc: str, why: str) -> None:
    for cell in carrier_cells(c, sc):
        p.lock(cell, f"NRCellDU={rid(cell)}", "The NR cell goes down with its carrier: it is locked first and unlocked after it.")
    p.lock(sc, f"NRSectorCarrier={rid(sc)}", why)


def admin_note(p: Plan, i: dict, takes: str = "Next cell unlock") -> None:
    if i["admin"] != "UNLOCKED":
        p.note(f"{i['name']} is {str(i['admin']).lower()}: the change is written now and applies when it is unlocked ({takes}).")


def follow_ssb(c: Ctx, p: Plan, d: Deps, i: dict, ssb: int | None, scs: int, why: str) -> None:
    """Set the cell's SSB (None: automatic) and keep NRCellCU.nRFrequencyRef, the NR relations and the LTE side in step.
    The caller has locked the cell (the model requires it for ssbFrequency and for NRCellCU.nRFrequencyRef)."""
    p.set(i["dn"], {"ssbFrequency": ssb or 0, "ssbSubCarrierSpacing": scs}, c.read(i["dn"]), label=f"{ctitle(i)} SSB")
    if ssb is None:
        must = []
        if i["cu"] and i["fq"]:
            must.append(f"NRCellCU={rid(i['cu'])}.nRFrequencyRef (now {nice(i['fq'])})")
        n = sum(1 for r in c.of("NRCellRelation") if i["cu"] and c.a(r).get("nRCellRef") == i["cu"])
        if n:
            must.append(f"{n} NR relation(s) of this node's other cells to it")
        x = lte_cell(c, lte_gnb(c), i["cid"])
        if x:
            must.append(f"the LTE side's {nice(x)} and its EN-DC anchor relations")
        if must:
            p.warn("Automatic SSB: the node picks the position at unlock (shown as ssbFrequencyAutoSelected). These records must "
                   "match it and do not follow by themselves: " + "; ".join(must) + ". After the unlock, run this task again "
                   "with the selected value as a fixed SSB to bring them in step.")
        return
    fq = d.nr_freq(ssb, scs, why)
    if not fq:
        return
    if i["cu"]:
        p.set(i["cu"], {"nRFrequencyRef": fq}, c.read(i["cu"]), label=f"NRCellCU={rid(i['cu'])} (CU side of {i['name']})")
        if i["fq"] != fq:
            d.nr_relations(i, i["fq"], fq)
    else:
        p.warn(f"There is no NRCellCU with cellLocalId {i['cid']}: the CU creates it over F1 (model), then point its "
               f"nRFrequencyRef at {nice(fq)}.")
    d.lte_follow_ssb(i, ssb, scs)
    peers = remote_peers(c)
    if peers:
        p.note("Other nodes keep their own record of this cell's SSB frequency and are not changed from here: "
               + "; ".join(peers) + ". Check them there if they do not learn it over Xn / X2.")


# ======================================================================= 1 · lock / unlock
@register
class NrCellLock(NrCellTask):
    id = "nr-cell-lock"
    title = "Lock or unlock an NR cell"
    purpose = "Take an NR cell off the air or bring it back into service; shows what depends on it (EN-DC anchors, NR neighbours)."
    keywords = "nr 5g cell lock unlock shutdown shutting down administrative state off air nrcelldu"

    def more_intro(self, c, i):
        x = lte_cell(c, lte_gnb(c), i["cid"])
        anchors = anchors_of(c, x)
        rels = [r for r in c.of("NRCellRelation") if i["cu"] and c.a(r).get("nRCellRef") == i["cu"]]
        rows = [{"label": "EN-DC on this node", "value": (f"anchored by {', '.join(f'{rcls(a)}={rid(a)}' for a in anchors)} "
                 f"(through {nice(x)})") if anchors else "no LTE cell on this node anchors EN-DC on it"},
                {"label": "NR neighbours on this node", "value": ", ".join(sorted({f"NRCellCU={rid(parent(r))}" for r in rels}))
                 or "no other cell of this node has a relation to it"},
                {"label": "Mode", "value": "stand-alone: UEs camp on it (secondaryCellOnly false)" if i["sa_mode"]
                 else "secondary only: UEs use it through EN-DC (secondaryCellOnly true)"}]
        if i["sc"]:
            rows.append({"label": "Sector carrier", "value": f"{nice(i['sc'])}: {i['sa'].get('administrativeState')}, {i['sa'].get('operationalState')}"})
        return rows

    def fields(self, c, t):
        i = ninfo(c, t)
        f = [AF(c, QDU, "administrativeState", "state", "Administrative state", i["admin"], current=i["admin"])]
        names = {"LOCKED": ("Locked", "Off the air at once"), "UNLOCKED": ("Unlocked", "On the air"),
                 "SHUTTINGDOWN": ("Shutting down", "Takes no new UEs, locks when the last one has left")}
        for o in f[0].get("options") or []:
            lb, sub = names.get(o["value"], (o["label"], None))
            o["label"], o["sub"] = lb, o.get("sub") or sub
        if i["sc"] and i["sa"].get("administrativeState") == "LOCKED":
            f.append(F("carrier", f"Also unlock its sector carrier ({nice(i['sc'])}, now locked)", "bool", True,
                       show_if={"key": "state", "eq": "UNLOCKED"}, help="The cell comes on the air only when its carrier is unlocked."))
        return f

    def _plan(self, c, t, v, p):
        st = v.choice("state", {"LOCKED", "UNLOCKED", "SHUTTINGDOWN"})
        if not st:
            return
        i = ninfo(c, t, live=True)
        p.phase("main", "Unlock the cell" if st == "UNLOCKED" else "Lock the cell")
        if st == "UNLOCKED":
            if not i["sc"]:
                p.err("This cell has no sector carrier. The model: 'Attribute nRSectorCarrierRef must be set for "
                      "administrativeState to change to UNLOCKED.'", "state")
                return
            if i["sa"].get("administrativeState") == "LOCKED":
                if v.bool("carrier", True):
                    p.set(i["sc"], {"administrativeState": "UNLOCKED"}, c.read(i["sc"]), label=f"{own(i['sc'])} (its carrier)")
                else:
                    p.warn(f"{nice(i['sc'])} stays locked: the cell is unlocked but does not come on the air.")
            self._freq_record(c, p, i)
        changed = p.set(t, {"administrativeState": st}, i["a"], label=ctitle(i))
        if changed and st == "SHUTTINGDOWN":
            p.verify[-1]["attrs"] = {"administrativeState": ["SHUTTINGDOWN", "LOCKED"]}
        p.summary = f"{ctitle(i)} becomes {st.lower()}."
        x = lte_cell(c, lte_gnb(c), i["cid"])
        anchors = anchors_of(c, x)
        rels = sorted({parent(r) for r in c.of("NRCellRelation") if i["cu"] and c.a(r).get("nRCellRef") == i["cu"]})
        if st != "UNLOCKED":
            p.warn("Every UE on the cell loses its NR service." + (" SHUTTINGDOWN lets the UEs on it finish, takes no new ones, "
                   "then the node locks it." if st == "SHUTTINGDOWN" else ""), "danger" if i["admin"] == "UNLOCKED" else "warn")
            if anchors:
                p.warn(f"EN-DC: {', '.join(f'{rcls(a)}={rid(a)}' for a in anchors)} anchor(s) EN-DC on this cell (through "
                       f"{nice(x)}): EN-DC UEs there lose the NR leg and continue on LTE only.")
            if rels:
                p.note(f"Handovers to it from {', '.join(f'NRCellCU={rid(r)}' for r in rels)} stop while it is locked.")
            up = [d for d in c.of("NRCellDU") if d != t and c.a(d).get("administrativeState") == "UNLOCKED"]
            if not up:
                p.warn("It is the gNodeB's last unlocked NR cell: no NR cell of this node stays in service.")
            if i["sa_mode"]:
                p.note("Stand-alone cell: UEs camped on it reselect another cell (or LTE).")
            return
        # unlocking: what the cell needs to come on the air
        prob = nr.sector_problem({"nr_bands": nr.parse_fq_bands(c.a(i["sef"]).get("nRFqBands"))}, i["band"]) if i["sef"] else \
            "Its sector carrier has no SectorEquipmentFunction (sectorEquipmentFunctionRef is empty)."
        if prob:
            p.warn(f"{prob} The cell will not come on the air.", "danger")
        if i["ssb"] and i["dl"] is not None and i["bw"] and i["scs"]:
            sp = ssb_problem(i["dl"], i["bw"], i["scs"], i["ssb"])
            if sp:
                p.warn(f"Its SSB setting breaks a model rule, so the cell may fail to unlock: {sp} Fix it with 'Change an NR "
                       "cell's SSB settings'.", "danger")
        if i["scs"] and i["klass"] and CLASS_SCS[i["klass"]] != i["scs"]:
            p.warn(f"subCarrierSpacing is {i['scs']} kHz; the model requires {CLASS_SCS[i['klass']]} kHz for {i['klass']} "
                   "cells. Fix it with 'Change an NR cell's subcarrier spacing'.", "danger")
        if not i["cu"]:
            p.note(f"The CU has no NRCellCU with cellLocalId {i['cid']} yet: the model says the system creates it over F1.")
        if i["sa_mode"]:
            amf = [a for a in c.of("TermPointToAmf") if c.a(a).get("administrativeState") == "UNLOCKED"]
            if not amf:
                p.warn("Stand-alone cell: no unlocked AMF link (TermPointToAmf), so UEs cannot register on it.")
        elif not anchors:
            p.note("secondaryCellOnly is true (UEs do not camp on it): it carries traffic only as the NR leg of EN-DC, and "
                   "no LTE cell on this node anchors it.")
        admin_ok = c.a(i["sef"]).get("operationalState") if i["sef"] else None
        if admin_ok and admin_ok != "ENABLED":
            p.warn(f"Its sector ({nice(i['sef'])}) is {str(admin_ok).lower()}: the cell will not come on the air until it is enabled.")
        p.note("The cell is on the air when operationalState is ENABLED (radio, sector, sync and the F1 link to the CU in order).")


    @staticmethod
    def _freq_record(c: Ctx, p: Plan, i: dict) -> None:
        """Before an unlock: NRCellCU.nRFrequencyRef must name the NR frequency of the cell's SSB ('Reference to NRFrequency
        MO corresponding to cell SSB configuration'). Missing or another one: point it at the right one (created if needed)
        while the cell is still locked (its precondition)."""
        scs = i["ssb_scs"] or i["scs"]
        if not i["cu"] or not i["ssb"] or not scs:
            if i["cu"] and not i["fq"] and i["ssb_auto"]:
                p.warn(f"NRCellCU={rid(i['cu'])} has no NR frequency (nRFrequencyRef empty) and the SSB is automatic: after the "
                       "unlock, set the selected SSB as a fixed one with 'Change an NR cell's SSB settings' so the CU side and "
                       "the neighbours have it.")
            return
        fa = c.a(i["fq"]) if i["fq"] else {}
        if i["fq"] and _int(fa.get("arfcnValueNRDl")) == i["ssb"] and _int(fa.get("smtcScs")) == scs:
            return
        p.phase("prepare", "Put the cell's NR frequency in place", role="prepare")
        d = Deps(c, p)
        fq = d.nr_freq(i["ssb"], scs, f"{i['name']} has SSB {i['ssb']} at {scs} kHz.")
        if not fq:
            return
        p.set(i["cu"], {"nRFrequencyRef": fq}, c.read(i["cu"]), label=f"NRCellCU={rid(i['cu'])} (CU side of {i['name']})",
              phase="prepare")
        if i["fq"]:
            d.nr_relations(i, i["fq"], fq)
        p.derive(f"NRCellCU={rid(i['cu'])}.nRFrequencyRef", nice(fq),
                 ("It is empty" if not i["fq"] else f"It names {nice(i['fq'])}, which is not the cell's SSB") +
                 f"; the model: 'Reference to NRFrequency MO corresponding to cell SSB configuration'. Set while the cell is "
                 "still locked ('can only be changed when NRCellDU ... has administrativeState LOCKED').")


# ======================================================================= 2 · rename
@register
class NrCellName(NrCellTask):
    id = "nr-cell-name"
    title = "Rename an NR cell"
    purpose = "Set an NR cell's label (userLabel) on the DU and the CU side together; no effect on traffic."
    disruption = "none"
    keywords = "nr 5g cell name label userlabel rename nrcelldu nrcellcu"

    def fields(self, c, t):
        i = ninfo(c, t)
        f = [AF(c, QDU, "userLabel", "name", "Cell label", i["label"] or "", current=i["label"], required=False,
                help="Free text, shown here and in the OSS. Empty removes the label.")]
        if i["cu"]:
            cur = i["ca"].get("userLabel")
            f.append(F("cu", f"Same label on NRCellCU={rid(i['cu'])} (the CU side; now "
                       f"{repr(cur) if cur else 'no label'})", "bool", True))
        return f

    def _plan(self, c, t, v, p):
        name = v.str("name", required=False, maxlen=128)
        i = ninfo(c, t, live=True)
        p.phase("main", "Set the label")
        p.set(t, {"userLabel": name}, i["a"], label=i["name"])
        if i["cu"] and v.bool("cu", True):
            p.set(i["cu"], {"userLabel": name}, c.read(i["cu"]), label=f"NRCellCU={rid(i['cu'])}")
        p.summary = f"{i['name']} is labelled '{name}'." if name else f"Remove the label of {i['name']}."


# ======================================================================= carrier tasks (bandwidth, power, NR-ARFCN)
def scinfo(c: Ctx, sc: str, live: bool = False) -> dict:
    sa = c.read(sc) if live else c.a(sc)
    cells = carrier_cells(c, sc)
    i = ninfo(c, cells[0], live) if cells else None
    sef = sa.get("sectorEquipmentFunctionRef")
    dl = _int(sa.get("arfcnDL"))
    bands = i["bands"] if i else bands_for(c, dl, sef)
    band = bands[0] if bands else None
    klass = band_class(band)
    return {"dn": sc, "name": f"NRSectorCarrier={rid(sc)}", "a": sa, "cells": cells, "cell": i, "sef": sef, "dl": dl,
            "ul": _int(sa.get("arfcnUL")), "bw": _int(sa.get("bSChannelBwDL")), "band": band, "bands": bands,
            "duplex": nr.duplex(band) if band else None, "klass": klass, "scs": (i and i["scs"]) or CLASS_SCS.get(klass or ""),
            "power": _int(sa.get("configuredMaxTxPower")), "avail": _int(c.a(sef).get("availableHwOutputPower")) if sef else None,
            "admin": sa.get("administrativeState"), "ess": sa.get("essScPairId")}


def sc_title(c: Ctx, s: dict) -> str:
    cells = ", ".join(ctitle(ninfo(c, x)) for x in s["cells"]) or "no NR cell"
    return f"{s['name']} · {cells}"


def sc_sub(c: Ctx, s: dict) -> str:
    radios = ", ".join(r["product"] or r["id"] for r in nr.radio_units(c.mos, s["sef"])) if s["sef"] else "no sector"
    return (f"{s['duplex'] or '?'} n{s['band']} · NR-ARFCN {s['dl']}/{s['ul']} · {s['bw']} MHz · {_mw(s['power'])} · "
            f"{nice(s['sef']) if s['sef'] else 'no sector'} ({radios})")


class NrCarrierTask(NrCellTask):
    target_label = "Which NR sector carrier?"

    def applicable(self, c):
        if not c.of("GNBDUFunction"):
            return NO_NR
        return None if c.of("NRSectorCarrier") else "The gNodeB has no NR sector carriers (NRSectorCarrier)."

    def targets(self, c):
        out = []
        for sc in c.of("NRSectorCarrier"):
            s = scinfo(c, sc)
            st = (str(s["admin"] or "").lower(), "good" if s["admin"] == "UNLOCKED" else "warning")
            out.append(opt(sc, sc_title(c, s), sc_sub(c, s), st))
        return out

    def live(self, c, t):
        return [t] + carrier_cells(c, t)

    def intro(self, c, t):
        s = scinfo(c, t)
        radios = nr.radio_units(c.mos, s["sef"]) if s["sef"] else []
        sa = c.a(s["sef"]) if s["sef"] else {}
        rows = [{"label": "Sector carrier", "value": f"{s['name']}: {s['admin']}, {s['a'].get('operationalState')}"},
                {"label": "Carrier", "value": f"{s['duplex'] or '?'} n{s['band']} · NR-ARFCN {s['dl']}/{s['ul']} ({mhz(s['dl'])}) · {s['bw']} MHz"},
                {"label": "Sector and radio", "value": (f"{nice(s['sef'])} ({sa.get('userLabel') or '—'}) · "
                 f"{', '.join((r['product'] or r['id']) for r in radios) or 'no radio found'} · NR bands "
                 f"{', '.join('n' + str(b['band']) + ('' if b['support'] == 'full' else ' (' + b['support'] + ')') for b in nr.parse_fq_bands(sa.get('nRFqBands'))) or 'none'}")
                 if s["sef"] else "none"},
                {"label": "NR cells on it", "value": ", ".join(f"{ctitle(ninfo(c, x))} ({str(c.a(x).get('administrativeState')).lower()})"
                                                          for x in s["cells"]) or "none"}]
        lte = lte_on_sector(c, s["sef"])
        if lte:
            rows.append({"label": "LTE on the same radio", "value": "; ".join(
                f"{rcls(x['cell'])}={rid(x['cell'])} EARFCN {x['earfcn']} ({x['mhz']} MHz, {x['bw']:g} MHz, {_mw(x['power'])})"
                for x in lte)})
        return rows + self.more(c, s)

    def more(self, c: Ctx, s: dict) -> list[dict]:
        return []


# ======================================================================= 3 · channel bandwidth
@register
class NrBandwidth(NrCarrierTask):
    id = "nr-bandwidth"
    title = "Change an NR carrier's channel bandwidth"
    purpose = "Set an NR sector carrier's channel bandwidth (bSChannelBwDL/UL) to one its band allows; cell and carrier are locked while it is applied."
    keywords = "nr 5g bandwidth channel mhz bw bschannelbwdl bschannelbwul nrsectorcarrier"

    def options(self, c: Ctx, s: dict) -> list[dict]:
        rng = (c.attr_def(QSC, "bSChannelBwDL").get("type") or {}).get("ranges") or []
        allowed = nr.bandwidths(s["band"], s["scs"]) if s["band"] and s["scs"] else ()
        out = []
        for lo, _hi in rng:
            w = lo
            why = None
            if s["band"] is None:
                why = "The carrier's band is not known."
            elif w not in allowed:
                why = f"Band n{s['band']} has no {w} MHz channel at {s['scs']} kHz (3GPP TS 38.101)."
            elif s["dl"] is not None and nr.channel_fits(s["dl"], w, s["band"]):
                why = nr.channel_fits(s["dl"], w, s["band"])
            elif s["ess"] and w not in (10, 15, 20):
                why = "The carrier is paired for spectrum sharing (essScPairId): the model allows 10, 15 or 20 MHz."
            span = (f"{nr.arfcn_to_mhz(s['dl']) - w / 2:.2f}–{nr.arfcn_to_mhz(s['dl']) + w / 2:.2f} MHz" if s["dl"] is not None else None)
            out.append(opt(w, f"{w} MHz" + (" (now)" if w == s["bw"] else ""), span, disabled=why))
        return out

    def fields(self, c, t):
        s = scinfo(c, t)
        f = [F("bw", "Channel bandwidth", "choice", s["bw"], current=s["bw"], options=self.options(c, s), unit="MHz",
               doc={"q": QSC, "attr": "bSChannelBwDL"},
               help=f"Uplink and downlink together (the model: 'Must be equal to bsChannelBwUL'). Band n{s['band']} at "
                    f"{s['scs']} kHz allows {', '.join(map(str, nr.bandwidths(s['band'], s['scs']) or ())) or 'none'} MHz; "
                    "the channel must stay inside the band.")]
        fixed = [ninfo(c, x) for x in s["cells"] if ninfo(c, x)["ssb"]]
        if fixed:
            f.append(F("ssb", "If the SSB no longer fits the new channel", "choice", "move", options=[
                opt("move", "Move it to the nearest position that fits", "On the synchronization raster, nearest the carrier centre; "
                    "the NR frequency, relations and EN-DC records follow."),
                opt("auto", "Let the node choose (ssbFrequency 0)", "The node selects it at unlock.")],
                help=f"Now: {', '.join(f'{x['name']} SSB {x['ssb']}' for x in fixed)}."))
        return f

    def _plan(self, c, t, v, p):
        s = scinfo(c, t, live=True)
        opts = {o["value"]: o for o in self.options(c, s)}
        bw = v.int("bw")
        if bw is None:
            return
        o = opts.get(bw)
        if not o:
            p.err("Not a bandwidth the model allows.", "bw")
            return
        if o.get("disabled"):
            p.err(o["why"], "bw")
            return
        p.phase("main", "Set the channel bandwidth")
        d = Deps(c, p)
        if p.set(t, {"bSChannelBwDL": bw, "bSChannelBwUL": bw}, s["a"], label=s["name"]):
            lock_carrier(c, p, t, "The model: bSChannelBwDL/UL 'can only be changed if administrativeState is LOCKED' and 'cannot "
                                  "be changed if reservedBy contains NRCellDU MO with administrativeState UNLOCKED'.")
        overlap_lte(c, p, s["sef"], s["dl"], bw, f"The {bw} MHz NR channel")
        for x in s["cells"]:
            i = ninfo(c, x, live=True)
            if not i["ssb"] or not i["scs"]:
                continue
            prob = ssb_problem(s["dl"], bw, i["scs"], i["ssb"])
            if not prob:
                continue
            how = v.choice("ssb", {"move", "auto"}, default="move")
            new = suggest_ssb(s["dl"], bw, i["scs"]) if how == "move" else None
            if how == "move" and not new:
                p.err(f"No SSB position fits a {bw} MHz channel at {mhz(s['dl'])}.", "ssb")
                return
            p.derive(f"{i['name']} SSB", f"{new} ({mhz(new)}, GSCN {gscn(new)})" if new else "automatic (ssbFrequency 0)",
                     f"{prob} " + ("Moved to the nearest synchronization raster position that fits." if new else "You chose automatic."))
            follow_ssb(c, p, d, i, new, i["scs"], f"{i['name']}'s SSB moves to {new}.")
        p.summary = f"{s['name']} uses {bw} MHz" + (f" (was {s['bw']} MHz)." if s["bw"] else ".")
        p.note("The radio's instantaneous bandwidth must cover the channel; the node rejects the unlock otherwise (alarm).")


# ======================================================================= 4 · output power
@register
class NrPower(NrCarrierTask):
    id = "nr-power"
    title = "Change an NR carrier's output power"
    purpose = "Set an NR sector carrier's maximum output power (configuredMaxTxPower), within what its radio offers; cell and carrier are locked while it is applied."
    keywords = "nr 5g power tx output configuredmaxtxpower dbm watt mw nrsectorcarrier"

    def more(self, c, s):
        return [{"label": "Power", "value": f"configured {_mw(s['power'])} · in use {_mw(s['a'].get('maxTransmissionPower'))} "
                 f"(maxTransmissionPower) · the sector's radio offers {_mw(s['avail'])} (availableHwOutputPower)"}]

    def fields(self, c, t):
        s = scinfo(c, t)
        lo = 0
        return [AF(c, QSC, "configuredMaxTxPower", "mw", "Maximum output power", s["power"], current=s["power"], power=True,
                   min=lo, max=s["avail"] if s["avail"] else None, hw_max=s["avail"] or None,
                   hw_what="the sector radio's hardware power (availableHwOutputPower)" if s["avail"] else None,
                   help=(f"In mW; the sector's radio offers at most {_mw(s['avail'])} (SectorEquipmentFunction.availableHwOutputPower)."
                         if s["avail"] else "In mW."))]

    def _plan(self, c, t, v, p):
        s = scinfo(c, t, live=True)
        rng = (c.attr_def(QSC, "configuredMaxTxPower").get("type") or {}).get("ranges") or [[0, 10000000]]
        n = v.int("mw", rng[0][0], rng[-1][1])
        if n is None:
            return
        if s["avail"] is not None and n > s["avail"]:
            p.err(f"The sector's radio offers at most {_mw(s['avail'])} (SectorEquipmentFunction.availableHwOutputPower: 'Sum of "
                  "HW output power capability for all radio HW in the sector').", "mw")
            return
        if n == 0:
            p.warn("0 mW: the carrier transmits nothing.", "danger")
        p.phase("main", "Set the output power")
        if p.set(t, {"configuredMaxTxPower": n}, s["a"], label=s["name"]):
            lock_carrier(c, p, t, "The model: configuredMaxTxPower 'can only be changed if administrativeState is LOCKED' "
                                  "(takes effect at the next unlock).")
        lte = lte_on_sector(c, s["sef"])
        used = sum(x["power"] or 0 for x in {x["sc"]: x for x in lte}.values())
        if lte and s["avail"] and used + n > s["avail"]:
            p.warn(f"The LTE carriers on the same radio are configured for {_mw(used)}; with {_mw(n)} for NR the sector asks for "
                   f"{_mw(used + n)}, more than its radio offers ({_mw(s['avail'])}). The node limits what it can deliver "
                   "(maxTransmissionPower shows the result).")
        p.summary = f"{s['name']} power {_mw(s['power'])} becomes {_mw(n)}."
        p.note("To lower the power without taking the cell down, txPowerRatio (10–100 %) on the carrier changes it on the air.")


# ======================================================================= 5 · SSB
def covers(win: tuple, burst: tuple) -> bool:
    """Whether a measurement window (period, offset, duration in ms) catches every SSB burst (period, offset, duration)."""
    (pw, ow, dw), (ps, os_, ds) = win, burst
    if not all(isinstance(x, int) for x in (pw, ow, dw, ps, os_, ds)) or pw % ps:
        return False
    return {(os_ + k) % ps for k in range(ds)} <= {(ow + k) % ps for k in range(dw)}


@register
class NrSsb(NrCellTask):
    id = "nr-ssb"
    title = "Change an NR cell's SSB settings"
    purpose = ("Set where and how often an NR cell sends its SSB (synchronization signal block): frequency or automatic, "
               "periodicity, offset, duration; the NR frequency, NR relations and EN-DC records follow.")
    keywords = "nr 5g ssb ssbfrequency gscn synchronization raster periodicity offset duration smtc sync signal block nrfrequency"

    def more_intro(self, c, i):
        a = i["a"]
        now = (f"{i['ssb']} ({mhz(i['ssb'])}, GSCN {gscn(i['ssb'])})" if i["ssb"]
               else f"automatic (selected {i['ssb_sel'] if i['ssb_sel'] else 'at unlock'})")
        def timing(k: str) -> str:
            if a.get(k) is not None:
                return f"{a.get(k)} ms"
            sel = a.get(k + "AutoSelected")
            return f"automatic ({sel} ms)" if sel is not None else "automatic"
        rows = [{"label": "SSB", "value": f"{now} · every {a.get('ssbPeriodicity')} ms · offset {timing('ssbOffset')} · duration "
                 f"{timing('ssbDuration')} · {i['ssb_scs']} kHz"},
                {"label": "NR frequency (CU)", "value": nice(i["fq"]) if i["fq"] else "none (NRCellCU.nRFrequencyRef is empty)"}]
        x = lte_cell(c, lte_gnb(c), i["cid"])
        if x:
            rows.append({"label": "EN-DC record (LTE side)", "value": f"{nice(x)} on {nice(c.a(x).get('gUtranSyncSignalFrequencyRef'))}"})
        return rows

    def scs_opts(self, c: Ctx, i: dict) -> list[dict]:
        rng = (c.attr_def(QDU, "ssbSubCarrierSpacing").get("type") or {}).get("ranges") or []
        band_ok = nr.ssb_scs_options(i["band"]) if i["band"] else ()
        out = []
        for lo, _ in rng:
            why = None
            if lo != i["scs"]:
                why = f"The model: ssbSubCarrierSpacing 'Must be equal to subCarrierSpacing' ({i['scs']} kHz)."
            elif i["band"] and lo not in band_ok:
                why = f"Band n{i['band']} sends its SSB at {', '.join(map(str, band_ok))} kHz only (3GPP TS 38.101)."
            out.append(opt(lo, f"{lo} kHz", disabled=why))
        return out

    def per_opts(self, c: Ctx, i: dict) -> list[dict]:
        rng = (c.attr_def(QDU, "ssbPeriodicity").get("type") or {}).get("ranges") or []
        ok = {20} if i["klass"] == "High-Band" or i["sa"].get("essScPairId") else {10, 20}
        return [opt(lo, f"{lo} ms", disabled=None if lo in ok else
                    ("The model: 'For High-Band cells, ssbPeriodicity must be 20 ms.'" if i["klass"] == "High-Band"
                     else "The model: 'Must be 20 ms if cell uses NRSectorCarrier with essScPairId configured.'"
                     if i["sa"].get("essScPairId") else "The model: 'For Low-Band and Mid-Band cells, ssbPeriodicity must be 10 or 20 ms.'"))
                for lo, _ in rng]

    def off_opts(self, i: dict) -> list[dict]:
        ess_low = bool(i["sa"].get("essScPairId")) and i["klass"] == "Low-Band"
        return [opt("auto", f"Automatic (now {i['a'].get('ssbOffsetAutoSelected') if i['a'].get('ssbOffsetAutoSelected') is not None else 'chosen at unlock'})"),
                opt(0, "0 ms"), opt(1, "1 ms", disabled=None if ess_low else "The model: 1 is allowed only for ESS Low-Band cells.")]

    def dur_opts(self, i: dict) -> list[dict]:
        ok = {"Low-Band": {1, 2}, "Mid-Band": {1}, "High-Band": {1, 3, 4}}.get(i["klass"] or "", {1})
        why = {"Low-Band": "For Low-Band cells, values empty, 1, and 2 are allowed.", "Mid-Band": "For Mid-Band, values empty and 1 are allowed.",
               "High-Band": "For High-Band, values empty, 1, 3, and 4 are allowed."}.get(i["klass"] or "", "")
        return [opt("auto", f"Automatic (now {i['a'].get('ssbDurationAutoSelected') if i['a'].get('ssbDurationAutoSelected') is not None else 'chosen at unlock'})")] + \
            [opt(n, f"{n} ms", disabled=None if n in ok else f"The model: '{why}'") for n in range(1, 6)]

    def fields(self, c, t):
        i = ninfo(c, t)
        a = i["a"]
        sug = suggest_ssb(i["dl"], i["bw"], i["scs"]) if i["dl"] is not None and i["bw"] and i["scs"] else None
        cur_ok = ssb_problem(i["dl"], i["bw"], i["scs"], i["ssb"]) if i["ssb"] else None
        return [F("mode", "SSB frequency", "choice", "auto" if i["ssb_auto"] else "fixed", options=[
                    opt("fixed", "A fixed NR-ARFCN", "You give the position; the NR frequency and EN-DC records follow it."),
                    opt("auto", "Automatic (ssbFrequency 0)", "The model: 'If set to 0, the system selects an SSB frequency, which is "
                        "presented in ssbFrequencyAutoSelected.'")]),
                F("ssb", "SSB NR-ARFCN", "int", i["ssb"] or i["ssb_sel"] or sug, current=i["ssb"], min=0, max=3279165,
                  show_if={"key": "mode", "eq": "fixed"}, doc={"q": QDU, "attr": "ssbFrequency"},
                  help=(f"Suggested {sug} ({mhz(sug)}, GSCN {gscn(sug)}): on the synchronization raster, nearest the centre of "
                        f"the {i['bw']} MHz channel at {mhz(i['dl'])}." if sug else "On the synchronization raster, inside the channel.")
                       + (f" The current value breaks a model rule: {cur_ok}" if cur_ok else "")),
                F("per", "Periodicity", "choice", _int(a.get("ssbPeriodicity")) or 20, current=a.get("ssbPeriodicity"),
                  options=self.per_opts(c, i), doc={"q": QDU, "attr": "ssbPeriodicity"}),
                F("off", "Offset", "choice", "auto" if a.get("ssbOffset") is None else _int(a.get("ssbOffset")),
                  current=a.get("ssbOffset"), options=self.off_opts(i), doc={"q": QDU, "attr": "ssbOffset"},
                  help="The SSB's time position in the period. The model: 'Must be less than ssbPeriodicity.'"),
                F("dur", "Duration", "choice", "auto" if a.get("ssbDuration") is None else _int(a.get("ssbDuration")),
                  current=a.get("ssbDuration"), options=self.dur_opts(i), doc={"q": QDU, "attr": "ssbDuration"}),
                F("scs", "SSB subcarrier spacing", "choice", i["ssb_scs"] or i["scs"], current=i["ssb_scs"],
                  options=self.scs_opts(c, i), doc={"q": QDU, "attr": "ssbSubCarrierSpacing"},
                  help="It follows the cell's subcarrier spacing (change that with 'Change an NR cell's subcarrier spacing').")]

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        a = i["a"]
        if i["dl"] is None or not i["bw"] or not i["scs"]:
            p.err("The cell has no sector carrier (NR-ARFCN, bandwidth) or no subcarrier spacing: set those first.")
            return
        mode = v.choice("mode", {"fixed", "auto"})
        ssb = v.int("ssb", 0, 3279165) if mode == "fixed" else None
        per = v.int("per")
        offs = v.choice("off", {"auto", 0, 1, "0", "1"}, default="auto")
        durs = v.choice("dur", {"auto", 1, 2, 3, 4, 5, "1", "2", "3", "4", "5"}, default="auto")
        scs = v.int("scs")
        if p.errors or mode is None or per is None or scs is None:
            return
        off = None if offs == "auto" else int(offs)
        dur = None if durs == "auto" else int(durs)
        for key, val, opts in (("per", per, self.per_opts(c, i)), ("off", off if off is not None else "auto", self.off_opts(i)),
                               ("dur", dur if dur is not None else "auto", self.dur_opts(i)), ("scs", scs, self.scs_opts(c, i))):
            o = next((x for x in opts if str(x["value"]) == str(val)), None)
            if not o:
                p.err("Not one of the choices.", key)
            elif o.get("disabled"):
                p.err(o["why"], key)
        if off is not None and off >= per:
            p.err(f"The model: ssbOffset 'Must be less than ssbPeriodicity' ({per} ms).", "off")
        if mode == "fixed":
            if not ssb:
                p.err("Give the SSB's NR-ARFCN, or choose automatic.", "ssb")
                return
            prob = ssb_problem(i["dl"], i["bw"], scs, ssb)
            if prob:
                sug = suggest_ssb(i["dl"], i["bw"], scs)
                p.err(prob + (f" Try {sug}." if sug else ""), "ssb")
            elif not on_sync_raster(ssb):
                if i["sa_mode"]:
                    p.err(f"{ssb} is not on the synchronization raster (no GSCN), and this is a stand-alone cell (secondaryCellOnly "
                          "false): the model's ssbGscn is 'required for primary cell in stand-alone gNodeB'.", "ssb")
                else:
                    p.warn(f"{ssb} is not on the synchronization raster (no GSCN): fine for an EN-DC secondary cell, but UEs "
                           "cannot find it in stand-alone mode.")
        if p.errors:
            return
        p.phase("main", "Set the SSB")
        d = Deps(c, p)
        want = {"ssbPeriodicity": per, "ssbOffset": off, "ssbDuration": dur}
        p.set(t, want, a, label=f"{ctitle(i)} SSB timing")
        new_ssb = ssb if mode == "fixed" else None
        if new_ssb != i["ssb"] or scs != i["ssb_scs"] or (new_ssb and i["fq"] and (
                _int(c.a(i["fq"]).get("arfcnValueNRDl")) != new_ssb or _int(c.a(i["fq"]).get("smtcScs")) != scs)):
            follow_ssb(c, p, d, i, new_ssb, scs, f"{i['name']}'s SSB is {new_ssb} at {scs} kHz." if new_ssb else "")
        elif new_ssb and not i["fq"] and i["cu"]:
            follow_ssb(c, p, d, i, new_ssb, scs, f"NRCellCU={rid(i['cu'])} has no NR frequency yet.")
        # the measurement windows must still catch the SSB burst
        burst = (per, off if off is not None else _int(a.get("ssbOffsetAutoSelected")) or 0,
                 dur if dur is not None else _int(a.get("ssbDurationAutoSelected")) or 1)
        fq = next((ch["dn"] for ph in p.phases for ch in ph.get("changes") or [] if ch["op"] == "create" and rcls(ch["dn"]) == "NRFrequency"), None) or i["fq"]
        if fq and fq in c.mos:
            fa = c.a(fq)
            win = tuple(_int(fa.get(k)) if fa.get(k) is not None else _int(_model_default(c, QFQ, k))
                        for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
            if None not in win and not covers(win, burst):
                p.warn(f"{nice(fq)} measures in a window of {win[1]}–{win[1] + win[2]} ms every {win[0]} ms, which misses the "
                       f"SSB burst ({burst[2]} ms at {burst[1]} ms every {burst[0]} ms): UEs measuring this cell will not find it. "
                       "Its SMTC must match its name (model), so it needs a new NR frequency.", "danger")
        x = lte_cell(c, lte_gnb(c), i["cid"])
        if x and new_ssb and x not in d.gone:
            ssf = c.a(x).get("gUtranSyncSignalFrequencyRef")
            sa = c.a(ssf) if ssf else {}
            win = tuple(_int(sa.get(k)) if sa.get(k) is not None else _int(_model_default(c, QSSF, k))
                        for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration")) if ssf else None
            if win and None not in win and not covers(win, burst):
                d.lte_follow_ssb(i, new_ssb, scs, (per, burst[1], burst[2]))
                p.derive("EN-DC measurement window", f"{per}/{burst[1]}/{burst[2]} ms",
                         f"The anchor's window ({win[1]}–{win[1] + win[2]} of {win[0]} ms) would miss the new SSB burst.")
        what = [f"SSB {new_ssb} ({mhz(new_ssb)})" if new_ssb else "SSB automatic", f"every {per} ms",
                f"offset {off if off is not None else 'auto'}", f"duration {dur if dur is not None else 'auto'}"]
        p.summary = f"{ctitle(i)}: " + ", ".join(what) + "."
        if any(ph.get("changes") for ph in p.phases):
            lock_cell(p, i, "The model: ssbFrequency, ssbPeriodicity, ssbOffset, ssbDuration and ssbSubCarrierSpacing 'can only "
                            "be changed if administrativeState is LOCKED'; NRCellCU.nRFrequencyRef only while the NRCellDU is LOCKED.")
            admin_note(p, i)


# ======================================================================= 6 · subcarrier spacing (numerology)
@register
class NrScs(NrCellTask):
    id = "nr-scs"
    title = "Change an NR cell's subcarrier spacing"
    purpose = ("Set an NR cell's subcarrier spacing (numerology), checked against its band, bandwidth and the model's rules; "
               "the SSB spacing, NR frequency and EN-DC records follow.")
    keywords = "nr 5g subcarrier spacing scs numerology mu 15 30 60 120 khz subcarrierspacing"

    def options(self, c: Ctx, i: dict) -> list[dict]:
        rng = (c.attr_def(QDU, "subCarrierSpacing").get("type") or {}).get("ranges") or []
        out = []
        for lo, _ in rng:
            s = lo
            why = None
            if not i["band"]:
                why = "The cell's band is not known."
            elif i["klass"] and CLASS_SCS[i["klass"]] != s:
                why = (f"The model: 'Must be 15 for Low-Band cells, 30 for Mid-Band cells, and 120 for High-Band cells' "
                       f"(this is a {i['klass']} cell, band n{i['band']}).")
            elif s not in nr.scs_options(i["band"]):
                why = f"Band n{i['band']} has no {s} kHz channels (3GPP TS 38.101)."
            elif i["bw"] and i["bw"] not in nr.bandwidths(i["band"], s):
                why = f"Band n{i['band']} has no {i['bw']} MHz channel at {s} kHz (3GPP TS 38.101); change the bandwidth first."
            elif i["sa"].get("essScPairId") and s != 15:
                why = "The model: 'Must be 15 if cell uses NRSectorCarrier with essScPairId configured.'"
            elif i["a"].get("advancedDlSuMimoEnabled") in (True, "true") and s != 30:
                why = "The model: 'Must be 30 if advancedDlSuMimoEnabled is true.'"
            elif s not in nr.ssb_scs_options(i["band"]):
                why = (f"The SSB uses the cell's spacing (model: ssbSubCarrierSpacing 'Must be equal to subCarrierSpacing') and "
                       f"band n{i['band']} sends SSB at {', '.join(map(str, nr.ssb_scs_options(i['band'])))} kHz only.")
            out.append(opt(s, f"{s} kHz" + (" (now)" if s == i["scs"] else ""), f"numerology μ={int(math.log2(s // 15))}", disabled=why))
        return out

    def fields(self, c, t):
        i = ninfo(c, t)
        return [F("scs", "Subcarrier spacing", "choice", i["scs"], current=i["scs"], options=self.options(c, i), unit="kHz",
                  doc={"q": QDU, "attr": "subCarrierSpacing"},
                  help="The SSB spacing follows it. The model's default (120 kHz) fits High-Band cells only: a cell created "
                       "without it set needs this fixed before it can unlock.")]

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        s = v.int("scs")
        if s is None:
            return
        o = next((x for x in self.options(c, i) if x["value"] == s), None)
        if not o:
            p.err("Not a value the model allows.", "scs")
            return
        if o.get("disabled"):
            p.err(o["why"], "scs")
            return
        p.phase("main", "Set the subcarrier spacing")
        d = Deps(c, p)
        changed = p.set(t, {"subCarrierSpacing": s}, i["a"], label=ctitle(i))
        if s == i["scs"] and s == i["ssb_scs"]:
            pass
        elif i["ssb"]:
            new = i["ssb"]
            prob = ssb_problem(i["dl"], i["bw"], s, new) if i["dl"] is not None and i["bw"] else None
            if prob:
                new = suggest_ssb(i["dl"], i["bw"], s)
                if not new:
                    p.err(f"{prob} No SSB position fits at {s} kHz.", "scs")
                    return
                p.derive(f"{i['name']} SSB", f"{new} ({mhz(new)}, GSCN {gscn(new)})", f"{prob} Moved to the nearest position that fits.")
            if new != i["ssb"] or s != i["ssb_scs"]:
                follow_ssb(c, p, d, i, new, s, f"The cell's SSB now uses {s} kHz (model: ssbSubCarrierSpacing 'Must be equal "
                                               "to subCarrierSpacing'; NRFrequency.smtcScs is restricted, so a new one).")
        elif s != i["ssb_scs"]:
            follow_ssb(c, p, d, i, None, s, "")
        p.summary = f"{ctitle(i)} uses {s} kHz" + (f" (was {i['scs']} kHz)." if i["scs"] else ".")
        if changed or any(ph.get("changes") for ph in p.phases):
            lock_cell(p, i, "The model: subCarrierSpacing and ssbSubCarrierSpacing 'can only be changed if administrativeState is LOCKED'.")
            admin_note(p, i)
        if i["duplex"] == "TDD":
            p.note("The TDD patterns of this node's model are defined for 30 kHz (TddUlDlPatternType: 'for SCS 30 kHz').")


# ======================================================================= 7 · TDD pattern
TDD_SPECIAL_FOR = {0: {0, 1, 2}, 1: {1, 3, 4, 5}, 2: {0, 1, 2}, 3: {0, 1, 2}, 4: {3}}   # tddUlDlPattern -> special slot patterns
COEX_OK = {(1, 1), (1, 3), (1, 4), (1, 5), (4, 3)}                                     # (pattern, special) with nrLteCoexistence
LTE_SSF_OF = {3: 7, 4: 6, 5: 5}                                                         # special slot pattern -> LTE SSF conf


def _pnum(x: Any) -> int | None:
    m = re.search(r"(\d+)$", str(x or ""))
    return int(m.group(1)) if m else None


@register
class NrTdd(NrCellTask):
    id = "nr-tdd"
    title = "Change an NR cell's TDD pattern"
    purpose = ("Set a TDD NR cell's uplink/downlink slot pattern, special slot pattern and LTE coexistence, checked against the "
               "model's combinations and this node's LTE TDD cells.")
    keywords = "nr 5g tdd pattern tddulDlpattern tddspecialslotpattern special slot nrltecoexistence frame dddsu"

    def applicable(self, c):
        why = super().applicable(c)
        if why:
            return why
        return None if any(ninfo(c, d)["duplex"] == "TDD" for d in c.of("NRCellDU")) else \
            "This node has no TDD NR cells (the TDD pattern does not apply to FDD cells)."

    def why_not(self, i):
        if i["duplex"] == "FDD":
            return f"FDD cell (band n{i['band']}): the TDD pattern does not apply."
        return None if i["duplex"] == "TDD" else "The cell's band is not known."

    def others(self, c: Ctx, i: dict) -> list[dict]:
        return [o for o in (ninfo(c, d) for d in c.of("NRCellDU") if d != i["dn"]) if o["duplex"] == "TDD" and o["band"] == i["band"]]

    def more_intro(self, c, i):
        a = i["a"]
        dflt = lambda k: a.get(k) if a.get(k) is not None else f"{_model_default(c, QDU, k)} (model default)"  # noqa: E731
        rows = [{"label": "Pattern now", "value": f"{dflt('tddUlDlPattern')} · {dflt('tddSpecialSlotPattern')} · nrLteCoexistence "
                 f"{dflt('nrLteCoexistence')}"}]
        for o in self.others(c, i):
            rows.append({"label": o["name"], "value": f"{o['a'].get('tddUlDlPattern')} · {o['a'].get('tddSpecialSlotPattern')} (same band)"})
        for x in c.of("EUtranCellTDD"):
            xa = c.a(x)
            rows.append({"label": f"LTE EUtranCellTDD={rid(x)}", "value": f"subframeAssignment {xa.get('subframeAssignment')}, "
                         f"specialSubframePattern {xa.get('specialSubframePattern')}"})
        return rows

    def fields(self, c, t):
        i = ninfo(c, t)
        a = i["a"]
        dp, ds = (a.get(k) or _model_default(c, QDU, k) for k in ("tddUlDlPattern", "tddSpecialSlotPattern"))
        f = [AF(c, QDU, "tddUlDlPattern", "pattern", "Uplink/downlink slot pattern", dp, current=dp),
             AF(c, QDU, "tddSpecialSlotPattern", "special", "Special slot pattern", ds, current=ds,
                help="Downlink, guard and uplink symbols of the special slot. Allowed with each slot pattern: 00, 02, 03 → 00, 01, 02; "
                     "01 → 01, 03, 04, 05; 04 → 03 (model)."),
             AF(c, QDU, "nrLteCoexistence", "coex", "Align with LTE TDD (nrLteCoexistence)", a.get("nrLteCoexistence") in (True, "true"),
                current=a.get("nrLteCoexistence"),
                help="Only with slot pattern 01 and special 01, 03, 04 or 05, or slot pattern 04 and special 03 (model).")]
        for x in f[:2]:
            x["kind"] = "choice"
            for o in x.get("options") or []:
                o["label"], o["sub"] = o["value"].replace("TDD_ULDL_PATTERN_", "Pattern ").replace("TDD_SPECIAL_SLOT_PATTERN_", "Special "), o.get("sub")
        oth = self.others(c, i)
        if oth:
            f.append(F("others", f"Same pattern on the other TDD cells on band n{i['band']}: {', '.join(o['name'] for o in oth)}",
                       "bool", True, help="Cells on the same band at one site must use the same pattern, or they interfere."))
        return f

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        if i["duplex"] != "TDD":
            p.err(self.why_not(i) or "Not a TDD cell.")
            return
        enum = lambda attr: {m["name"] for m in (c.mom.lookup(c.mom.enums, (c.attr_def(QDU, attr).get("type") or {}).get("ref"), "GNBDU") or {}).get("members", [])}  # noqa: E731
        pat = v.choice("pattern", enum("tddUlDlPattern"))
        spec = v.choice("special", enum("tddSpecialSlotPattern"))
        coex = v.bool("coex", False)
        if not pat or not spec:
            return
        pn, sn = _pnum(pat), _pnum(spec)
        if sn not in TDD_SPECIAL_FOR.get(pn, set()):
            p.err(f"The model: with {pat}, tddSpecialSlotPattern must be one of "
                  f"{', '.join(f'TDD_SPECIAL_SLOT_PATTERN_{x:02d}' for x in sorted(TDD_SPECIAL_FOR.get(pn, set())))}.", "special")
        if coex and (pn, sn) not in COEX_OK:
            p.err("The model: nrLteCoexistence 'Can be true if ... tddUlDlPattern is TDD_ULDL_PATTERN_01 and tddSpecialSlotPattern is "
                  "01, 03, 04, or 05, or tddUlDlPattern is TDD_ULDL_PATTERN_04 and tddSpecialSlotPattern is 03. Must be false otherwise.'", "coex")
        cells = [i] + ([o for o in self.others(c, i)] if v.bool("others", True) else [])
        p.phase("main", "Set the TDD pattern")
        for x in cells:
            xi = ninfo(c, x["dn"], live=True)
            xa = eff(c, QDU, xi["a"], ("tddUlDlPattern", "tddSpecialSlotPattern", "nrLteCoexistence", "advancedDlSuMimoEnabled"))
            if xa.get("advancedDlSuMimoEnabled") in (True, "true") and (pn == 0 or sn == 0):
                p.err(f"{xi['name']} has advancedDlSuMimoEnabled true: the model requires a slot pattern other than 00 and a "
                      "special slot pattern other than 00.", "pattern")
            want: dict[str, Any] = {"tddUlDlPattern": pat, "tddSpecialSlotPattern": spec, "nrLteCoexistence": coex}
            rach = xa.get("rachPreambleFormat")
            if xi["klass"] == "Mid-Band" and pn in (0, 2) and rach not in (None, "RACH_PREAMBLE_FORMAT_01"):
                rng = _int(xa.get("cellRange"))
                if rng and rng > 5000:
                    p.err(f"{xi['name']}: pattern {pn:02d} needs RACH preamble format B4, which the model allows only up to 5000 m "
                          f"cell range (now {rng} m). Shorten the range first.", "pattern")
                    continue
                want["rachPreambleFormat"] = "RACH_PREAMBLE_FORMAT_01"
                p.derive(f"{xi['name']} rachPreambleFormat", "RACH_PREAMBLE_FORMAT_01 (B4)",
                         "The model: for Mid-Band cells it 'Must be set to RACH_PREAMBLE_FORMAT_01 (B4) if tddULDLPattern is set to "
                         "TDD_ULDL_PATTERN_00 or TDD_ULDL_PATTERN_02'.")
            if xa.get("tddLteCoexistence") in (True, "true") and not coex:
                want["tddLteCoexistence"] = False
                p.derive(f"{xi['name']} tddLteCoexistence", "false", "Deprecated in the model, replaced by nrLteCoexistence; "
                         "cleared so the two do not disagree.")
            if eset(p, xi["dn"], want, xi["a"], xa, f"{ctitle(xi)} TDD pattern"):
                lock_cell(p, xi, "The model: tddUlDlPattern, tddSpecialSlotPattern and nrLteCoexistence 'can only be changed if "
                                 "administrativeState is LOCKED'.")
        if p.errors:
            return
        lte = c.of("EUtranCellTDD")
        if coex and lte:
            want_sa, want_ssp = 2, LTE_SSF_OF.get(sn)
            for x in lte:
                xa = c.a(x)
                bad = []
                if _int(xa.get("subframeAssignment")) != want_sa:
                    bad.append(f"subframeAssignment {xa.get('subframeAssignment')} (pattern {pn:02d} corresponds to LTE UL/DL configuration 2)")
                if want_ssp is not None and _int(xa.get("specialSubframePattern")) != want_ssp:
                    bad.append(f"specialSubframePattern {xa.get('specialSubframePattern')} (special {sn:02d} corresponds to LTE SSF conf {want_ssp})")
                if bad:
                    p.warn(f"LTE EUtranCellTDD={rid(x)} does not match: {'; '.join(bad)}. Align it with 'Change the TDD frame "
                           "configuration' (LTE cells), or the two systems interfere.", "danger")
        elif lte and not coex:
            p.note("This node also has LTE TDD cells: if they share the band or a neighbouring one, align the frames "
                   "(nrLteCoexistence) or keep the carriers apart.")
        if pn == 4:
            p.note("Pattern 04 matches LTE UL/DL configuration 2 'with frame start offset' (model): the carrier's frameStartOffset "
                   f"(now {i['sa'].get('frameStartOffset')} Tc) must give that offset.")
        p.summary = (f"{', '.join(x['name'] for x in cells)}: slot pattern {pat[-2:]}, special slot pattern {spec[-2:]}, NR–LTE "
                     f"coexistence {'on' if coex else 'off'}.")
        admin_note(p, i)


# ======================================================================= 8 · cell range
def _extended_delay_dn(c: Ctx) -> str | None:
    rx = re.compile(r"extended propagation delay.*high.?band", re.I)
    return next((d for d in c.of("FeatureState") if rx.search(c.a(d).get("description") or "")), None)


@register
class NrCellRange(NrCellTask):
    id = "nr-cell-range"
    title = "Change an NR cell's range"
    purpose = "Set the maximum distance at which UEs can connect to an NR cell; the RACH preamble format follows when the range needs it."
    keywords = "nr 5g cell range distance km meters coverage cellrange rach preamble format"

    def more_intro(self, c, i):
        a = i["a"]
        return [{"label": "Range now", "value": (f"{a.get('cellRange')} m" if a.get("cellRange") else
                 f"empty: the system uses {'1100' if i['klass'] == 'High-Band' else '1600'} m") +
                 f" · RACH preamble format {a.get('rachPreambleFormat') or 'empty (system default)'} · {i['klass'] or '?'} cell"}]

    def fields(self, c, t):
        i = ninfo(c, t)
        hi = 4000 if i["klass"] == "High-Band" else 100000
        return [AF(c, QDU, "cellRange", "range", "Cell range", _int(i["a"].get("cellRange")), current=i["a"].get("cellRange"),
                   required=False, max=hi,
                   help=f"In metres. Empty: the system uses {'1100' if i['klass'] == 'High-Band' else '1600'} m for this "
                        f"{i['klass'] or ''} cell (model)." + (" High-Band supports at most 4000 m." if hi == 4000 else ""))]

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        a = i["a"]
        hi = 4000 if i["klass"] == "High-Band" else 100000
        n = v.int("range", 1, hi, required=False)
        if p.errors:
            return
        rach = a.get("rachPreambleFormat")
        fmt_now = rach or ("RACH_PREAMBLE_FORMAT_03" if i["klass"] == "High-Band" else "RACH_PREAMBLE_FORMAT_01")
        want: dict[str, Any] = {"cellRange": n}
        r = n or (1100 if i["klass"] == "High-Band" else 1600)
        ea = eff(c, QDU, a, ("tddUlDlPattern", "tddSpecialSlotPattern"))
        pn = _pnum(ea.get("tddUlDlPattern")) if i["duplex"] == "TDD" else None
        if i["klass"] == "Low-Band" and r > 10000 and fmt_now == "RACH_PREAMBLE_FORMAT_01":
            new = "RACH_PREAMBLE_FORMAT_00" if r <= 15000 else "RACH_PREAMBLE_FORMAT_02"
            want["rachPreambleFormat"] = new
            p.derive("rachPreambleFormat", f"{new} ({'F0' if new.endswith('00') else 'F1'})",
                     "The model: for Low-Band cells it 'Must be set to RACH_PREAMBLE_FORMAT_00 (F0) or RACH_PREAMBLE_FORMAT_02 (F1) "
                     "if cellRange is greater than 10000 m'" + ("; F1 above 15000 m, where F0 'can cause random access "
                                                               "performance degradation'." if new.endswith("02") else "."))
        elif i["klass"] == "Mid-Band" and r > 5000 and fmt_now != "RACH_PREAMBLE_FORMAT_00":
            if pn in (0, 2):
                p.err(f"Above 5000 m a Mid-Band cell needs RACH preamble format F0, but with TDD pattern {pn:02d} the model requires "
                      "B4: change the TDD pattern first (01, 03 or 04), or keep the range at 5000 m or less.", "range")
                return
            want["rachPreambleFormat"] = "RACH_PREAMBLE_FORMAT_00"
            p.derive("rachPreambleFormat", "RACH_PREAMBLE_FORMAT_00 (F0)",
                     "The model: for Mid-Band cells it 'Must be set to RACH_PREAMBLE_FORMAT_00 (F0) if cellRange is greater than 5000 m'.")
        elif i["klass"] == "High-Band" and r > 1100 and fmt_now != "RACH_PREAMBLE_FORMAT_04":
            want["rachPreambleFormat"] = "RACH_PREAMBLE_FORMAT_04"
            p.derive("rachPreambleFormat", "RACH_PREAMBLE_FORMAT_04 (C2)",
                     "The model: for High-Band cells it 'Must be set to RACH_PREAMBLE_FORMAT_04 (C2) if cellRange is greater than 1100 m'.")
        if i["klass"] == "High-Band" and r > 1100:
            fd = _extended_delay_dn(c)
            if fd:
                need_feature(c, p, fd, "a High-Band cell range above 1100 m (model: 'license for Extended Propagation Delay Support "
                             "High-Band must be present and the feature be active. Otherwise cell cannot be unlocked')", True, field="range")
            else:
                p.warn("A High-Band range above 1100 m needs the Extended Propagation Delay Support High-Band licence, which is not in "
                       "this node's licence list (Lm=1): the cell cannot be unlocked without it (model).", "danger")
        if (want.get("rachPreambleFormat") or fmt_now) == "RACH_PREAMBLE_FORMAT_00" and r > 15000:
            p.warn("The model: a range above 15000 m with RACH_PREAMBLE_FORMAT_00 (F0) 'can cause random access performance "
                   "degradation and interference to other channels'.")
        p.phase("main", "Set the cell range")
        if p.set(t, want, a, label=ctitle(i)):
            lock_cell(p, i, "The model: cellRange and rachPreambleFormat 'can only be changed if administrativeState is LOCKED'.")
            admin_note(p, i)
        if pn is not None and i["scs"]:
            guard = {0: 3, 1: 8, 2: 2, 3: 4, 4: 6, 5: 18}.get(_pnum(ea.get("tddSpecialSlotPattern")) or 0, 0)
            km = guard * (1 / (14 * i["scs"] / 15)) * 1000 * 0.15
            if r / 1000 > km:
                p.warn(f"TDD: the special slot ({ea.get('tddSpecialSlotPattern')}) has {guard} guard symbols, about {km:.1f} km of "
                       f"round trip at {i['scs']} kHz: UEs farther away interfere with the uplink. Choose a special slot pattern with "
                       "more guard symbols (Change an NR cell's TDD pattern).")
        dflt = 1100 if i["klass"] == "High-Band" else 1600
        p.summary = f"{ctitle(i)} range " + (f"{a.get('cellRange')} m" if a.get("cellRange") else f"{dflt} m (default)") + \
            " becomes " + (f"{n} m ({n / 1000:g} km)." if n else f"the default ({dflt} m).")


# ======================================================================= 9 · modulation (256-QAM)
@register
class NrQam(NrCellTask):
    id = "nr-qam"
    title = "Change an NR cell's 256-QAM"
    purpose = "Turn 256-QAM on or off for an NR cell's downlink and uplink, with the licence the uplink needs."
    keywords = "nr 5g qam 256qam modulation dl256qamenabled ul256qamenabled uplink downlink higher order"

    def more_intro(self, c, i):
        a = i["a"]
        fs = feature_state(c, "nr_ul256")
        return [{"label": "Now", "value": f"downlink 256-QAM {a.get('dl256QamEnabled')} · uplink 256-QAM {a.get('ul256QamEnabled')} · "
                 f"{i['klass'] or '?'} cell"},
                {"label": "Uplink licence", "value": f"{fs['name']} ({fs['keyId']}): {fs['text']}"}]

    def fields(self, c, t):
        i = ninfo(c, t)
        a = i["a"]
        hb = i["klass"] == "High-Band"
        return [AF(c, QDU, "dl256QamEnabled", "dl", "256-QAM in the downlink", a.get("dl256QamEnabled") in (True, "true", None),
                   current=a.get("dl256QamEnabled"), help=("Not applicable in High-Band cells (model)." if hb else
                   "Changing it locks the cell while it is applied (model precondition); takes effect for new connections.")),
                AF(c, QDU, "ul256QamEnabled", "ul", "256-QAM in the uplink", a.get("ul256QamEnabled") in (True, "true"),
                   current=a.get("ul256QamEnabled"), help=("The model: 'For High-Band cells, value must be false.'" if hb else
                   "Needs the 256-QAM UL Low/Mid-Band licence and its feature active (model). No lock needed."))]

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        a = eff(c, QDU, i["a"], ("dl256QamEnabled", "ul256QamEnabled"))
        dl, ul = v.bool("dl", True), v.bool("ul", False)
        hb = i["klass"] == "High-Band"
        if hb and ul:
            p.err("The model: ul256QamEnabled 'For High-Band cells, value must be false.'", "ul")
            return
        if ul and not _same(a.get("ul256QamEnabled"), True):
            need_feature(c, p, "nr_ul256", "uplink 256-QAM (model: 'Only applicable if license for 256QamUlLowMidBand is present and "
                                           "the feature is active')", True, field="ul")
        p.phase("main", "Set the modulation")
        if eset(p, t, {"dl256QamEnabled": dl}, i["a"], a, f"{ctitle(i)} downlink"):
            lock_cell(p, i, "The model: dl256QamEnabled 'Value can only be changed if administrativeState is LOCKED'.")
            if hb:
                p.note("High-Band cell: the model says dl256QamEnabled is 'Not applicable in High-Band cells'; the value is kept but has no effect.")
        eset(p, t, {"ul256QamEnabled": ul}, i["a"], a, f"{ctitle(i)} uplink")
        if ul and not _same(a.get("ul256QamEnabled"), True):
            off = a.get("pZeroUePuschOffset256Qam")
            p.note(f"pZeroUePuschOffset256Qam is {off if off is not None else 'unset'} (left as it is): the uplink power offset UEs use "
                   "for 256-QAM.")
        p.summary = f"{ctitle(i)}: downlink {'up to 256' if dl else 'up to 64'}-QAM, uplink {'up to 256' if ul else 'up to 64'}-QAM."
        p.note("Takes effect for new connections (model).")


# ======================================================================= 10 · cell ID (cellLocalId)
@register
class NrCellId(NrCellTask):
    id = "nr-cell-id"
    title = "Change an NR cell's cell ID"
    purpose = ("Set an NR cell's cellLocalId (the cell part of its NCI) on the DU and CU side together; the LTE side's EN-DC "
               "record follows. Takes effect at the next node restart.")
    keywords = "nr 5g cell id celllocalid nci ncgi cell identity"

    def more_intro(self, c, i):
        g = gnb(c)
        x = lte_cell(c, lte_gnb(c, g), i["cid"])
        return [{"label": "Cell ID", "value": f"cellLocalId {i['cid']} · NCI {nci(g['id'], g['len'], i['cid'])} "
                 f"(gNB ID {g['id']}, {g['len']} bits: cell IDs 0–{cid_max(g['len'])})"},
                {"label": "CU side", "value": f"NRCellCU={rid(i['cu'])} cellLocalId {i['ca'].get('cellLocalId')}" if i["cu"] else "no NRCellCU"},
                {"label": "EN-DC record (LTE side)", "value": f"{nice(x)} localCellId {c.a(x).get('localCellId')}" if x else "none"}]

    def fields(self, c, t):
        i = ninfo(c, t)
        g = gnb(c)
        used = sorted({_int(c.a(d).get("cellLocalId")) for d in c.of("NRCellDU") + c.of("NRCellCU") if d not in (t, i["cu"])} - {None})
        return [AF(c, QDU, "cellLocalId", "cid", "Cell ID (cellLocalId)", i["cid"], current=i["cid"], min=0, max=cid_max(g["len"]),
                   help=f"0–{cid_max(g['len'])} with a {g['len']}-bit gNB ID (model: 'cellLocalId < 2^(36 - gNBIdLength)'); unique in "
                        f"the gNodeB" + (f" (in use: {', '.join(map(str, used))})" if used else "") + ".")]

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        g = gnb(c)
        n = v.int("cid", 0, cid_max(g["len"]))
        if n is None:
            return
        for d in c.of("NRCellDU") + c.of("NRCellCU"):
            if d not in (t, i["cu"]) and _int(c.a(d).get("cellLocalId")) == n and rcls(parent(d)) in ("GNBDUFunction", "GNBCUCPFunction"):
                p.err(f"{nice(d)} already has cellLocalId {n}: the model says it 'Must be unique in gNodeB'.", "cid")
                return
        p.phase("main", "Set the cell ID")
        d = Deps(c, p)
        if p.set(t, {"cellLocalId": n}, i["a"], label=f"{ctitle(i)} (DU)"):
            lock_cell(p, i, "The model: NRCellDU.cellLocalId 'can only be changed if administrativeState is LOCKED', and "
                            "NRCellCU.cellLocalId only while the NRCellDU with the matching ID is LOCKED.")
        if i["cu"]:
            p.set(i["cu"], {"cellLocalId": n}, c.read(i["cu"]), label=f"NRCellCU={rid(i['cu'])} (CU)")
            old_nci = nci(g["id"], g["len"], i["cid"])
            if rid(i["cu"]) == str(old_nci):
                p.note(f"NRCellCU={rid(i['cu'])} is named after its old NCI (as the system names the ones it creates): the name "
                       "stays (it is the key and cannot change).")
        else:
            p.warn(f"No NRCellCU with cellLocalId {i['cid']}: the CU side follows over F1 when the cell is set up.")
        ext = lte_gnb(c, g)
        x = lte_cell(c, ext, i["cid"])
        if x:
            ln = _int(c.a(ext).get("gNodeBIdLength")) or g["len"]
            if n > 2 ** (36 - ln) - 1:
                p.err(f"The LTE side's {nice(x)} allows localCellId up to {2 ** (36 - ln) - 1} (its gNodeBIdLength {ln}).", "cid")
                return
            clash = next((y for y in c.kids(ext, "ExternalGUtranCell") if y != x and _int(c.a(y).get("localCellId")) == n), None)
            if clash:
                p.err(f"The LTE side already has {nice(clash)} with localCellId {n}.", "cid")
                return
            d.lte_set(i, {"localCellId": n}, "The LTE side identifies the NR cell by its cell ID (EN-DC): kept in step.")
            if rid(x).endswith(f"-{i['cid']}"):
                p.note(f"{nice(x)} keeps its name (the key cannot change); only localCellId follows.")
        p.summary = f"{ctitle(i)} cell ID {i['cid']} becomes {n} (NCI {nci(g['id'], g['len'], n)})."
        p.warn("The model: cellLocalId 'Takes effect: Node restart'. This task does not restart the node; until then the cell "
               "keeps its old ID on the air.", "danger")
        peers = remote_peers(c)
        if peers:
            p.note("Other nodes know this cell by its NCI and are not changed from here: " + "; ".join(peers) + ".")


# ======================================================================= 11 · PLMNs
def _cells_with(c: Ctx, lst: list) -> list[str]:
    key = [ptxt(x) for x in lst]
    return [d for d in c.of("NRCellDU") if [ptxt(x) for x in c.a(d).get("pLMNIdList") or []] == key]


def plmn_lists(c: Ctx) -> list[tuple[str, list[str], int | None]]:
    """(owner, PLMN list, TAC) for every NRCellDU and AdditionalPLMNInfo."""
    out = []
    for d in c.of("NRCellDU") + c.of("AdditionalPLMNInfo"):
        if rcls(parent(d)) in ("NRCellDU", "GNBDUFunction"):
            out.append((d, [ptxt(x) for x in c.a(d).get("pLMNIdList") or []], _int(c.a(d).get("nRTAC"))))
    return out


def check_plmn_rules(c: Ctx, p: Plan, changes: dict[str, list[str]], key: str) -> None:
    """The model's rules for NRCellDU / AdditionalPLMNInfo pLMNIdList across the gNodeB (changes: owner -> new list)."""
    rows = [(d, changes.get(d, lst), tac) for d, lst, tac in plmn_lists(c)]
    uniq = {x for _, lst, _ in rows for x in lst}
    if len(uniq) > 12:
        p.err(f"The model: 'Maximum number of unique pLMNIds in pLMNIdList across all instances of NRCellDU MO and "
              f"AdditionalPLMNInfo MO is 12' (this makes {len(uniq)}).", key)
    for d, lst, _ in rows:
        if d not in changes:
            continue
        for o, ol, _ in rows:
            if o == d or not ol:
                continue
            if set(lst) == set(ol) and lst != ol:
                p.err(f"{nice(o)} lists the same PLMNs in another order ({', '.join(ol)}). The model: 'Order of pLMNId inside "
                      "pLMNIdList must be the same when reused in other instances'.", key)
            elif set(lst) < set(ol) or set(lst) > set(ol):
                p.err(f"{nice(o)} has {', '.join(ol)}: the new list would be a {'subset' if set(lst) < set(ol) else 'superset'} of it. "
                      "The model: 'Use of subset and superset of pLMNIdList is not allowed across all instances of NRCellDU MO or "
                      "AdditionalPLMNInfo MO.' Change both together, or use lists with no PLMN in common.", key)


@register
class NrCellPlmn(NrCellTask):
    id = "nr-cell-plmn"
    title = "Change an NR cell's PLMNs"
    purpose = ("Set the PLMNs an NR cell serves (NRCellDU.pLMNIdList): add or remove additional PLMNs, checked against the "
               "model's rules across the gNodeB; the LTE side's EN-DC record follows.")
    keywords = "nr 5g plmn mcc mnc plmnidlist ran sharing multi operator additional plmn"

    def more_intro(self, c, i):
        g = gnb(c)
        rows = [{"label": "PLMNs now", "value": ", ".join(ptxt(x) for x in i["a"].get("pLMNIdList") or []) or "none"},
                {"label": "gNodeB PLMN", "value": ptxt(g["plmn"]) + " (GNBCUCPFunction.pLMNId)"}]
        for d, lst, tac in plmn_lists(c):
            if d != i["dn"]:
                rows.append({"label": nice(d).replace("GNBDUFunction=1,", ""), "value": f"{', '.join(lst)} · TAC {tac}"})
        return rows

    def fields(self, c, t):
        i = ninfo(c, t)
        cur = ", ".join(ptxt(x) for x in i["a"].get("pLMNIdList") or [])
        f = [F("plmns", "PLMNs (MCC-MNC, comma separated)", "list", cur, current=cur, doc={"q": QDU, "attr": "pLMNIdList"},
               help="1 to 12. The first is the cell's main PLMN; keep the gNodeB's PLMN first (NRCellCU: 'First element of list "
                    "defines main PLMN, and aligns across gNodeB').", placeholder="315-010, 310-260")]
        same = [d for d in _cells_with(c, i["a"].get("pLMNIdList") or []) if d != t]
        if same:
            f.append(F("others", f"Same list on {', '.join(f'NRCellDU={rid(d)}' for d in same)}, which share{'s' if len(same) == 1 else ''} "
                       "the current list", "bool", True,
                       help="The model allows no subset or superset of a list across the gNodeB's cells: adding a PLMN to one cell "
                            "only would be refused."))
        return f

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        g = gnb(c)
        new = parse_plmns(v, "plmns")
        if new is None:
            return
        if not 1 <= len(new) <= 12:
            p.err("The model: 1 to 12 PLMNs.", "plmns")
            return
        old = i["a"].get("pLMNIdList") or []
        cells = [t] + ([d for d in _cells_with(c, old) if d != t] if v.bool("others", True) else [])
        nl = [ptxt(x) for x in new]
        check_plmn_rules(c, p, {d: nl for d in cells}, "plmns")
        if any(x["mcc"] == "001" and x["mnc"] == "01" for x in new):
            p.warn("001-01 is the test PLMN (the model: 'indicates that PLMN is not initiated').")
        if g["plmn"] and nl[0] != ptxt(g["plmn"]):
            p.warn(f"The first PLMN ({nl[0]}) is not the gNodeB's PLMN ({ptxt(g['plmn'])}): the model's NRCellCU says the first element "
                   "'defines main PLMN, and aligns across gNodeB'.")
        if p.errors:
            return
        p.phase("main", "Set the PLMNs")
        d = Deps(c, p)
        lp = [lte_plmn(x) for x in new]
        for cell in cells:
            ci = ninfo(c, cell, live=True)
            if p.set(cell, {"pLMNIdList": new}, ci["a"], label=f"{ctitle(ci)} PLMNs"):
                lock_cell(p, ci, "The model: pLMNIdList 'can only be changed if administrativeState is LOCKED' (takes effect at the next unlock).")
                d.lte_set(ci, {"plmnIdList": lp}, "The LTE side lists the PLMNs of the NR cell (EN-DC): kept in step.")
        tac_clash = [o for o, lst, tac in plmn_lists(c) if o not in cells and lst == nl and tac != i["tac"]]
        if tac_clash:
            p.warn(f"{', '.join(nice(o) for o in tac_clash)} use{'s' if len(tac_clash) == 1 else ''} the same PLMN list with another TAC. "
                   "The model: 'Specific pLMNIdList can only be associated with unique nRTAC'.")
        added = [x for x in nl if x not in [ptxt(y) for y in old]]
        if added:
            p.warn(f"The AMF must serve {', '.join(added)} (TermPointToAmf), or UEs of {'that PLMN' if len(added) == 1 else 'those PLMNs'} "
                   "cannot register in the cell.")
        p.summary = f"{', '.join(f'NRCellDU={rid(x)}' for x in cells)} serve{'s' if len(cells) == 1 else ''} {', '.join(nl)}."
        admin_note(p, i)


@register
class NrGnbPlmn(Task):
    id = "nr-gnb-plmn"
    title = "Change the gNodeB PLMN"
    category = CAT
    purpose = ("Set the gNodeB's PLMN (GNBCUCPFunction.pLMNId and GNBCUUPFunction.pLMNIdList), optionally in the NR cells' PLMN "
               "lists too; the LTE side's EN-DC records of this gNodeB follow.")
    disruption = "service"
    keywords = "nr 5g gnodeb plmn mcc mnc gnbcucpfunction gnbcuupfunction global ran node id"

    def applicable(self, c):
        if not c.of("GNBDUFunction") and not c.of("GNBCUCPFunction"):
            return NO_NR
        return None if c.of("GNBCUCPFunction") else "This node has no gNodeB-CU-CP (no GNBCUCPFunction): add NR with the NR wizard first."

    def live(self, c, t):
        g = gnb(c)
        return [x for x in (g["cucp"], g["cuup"], g["du"]) if x] + c.of("NRCellDU")

    def intro(self, c, t):
        g = gnb(c)
        rows = [{"label": "gNodeB", "value": f"gNB ID {g['id']} ({g['len']} bits) · PLMN {ptxt(g['plmn'])}"}]
        if g["cuup"]:
            rows.append({"label": "CU-UP", "value": ", ".join(ptxt(x) for x in c.a(g["cuup"]).get("pLMNIdList") or []) or "none"})
        for d in c.of("NRCellDU"):
            rows.append({"label": f"NRCellDU={rid(d)}", "value": ", ".join(ptxt(x) for x in c.a(d).get("pLMNIdList") or []) or "none"})
        ext = lte_gnb(c, g)
        rows.append({"label": "EN-DC record (LTE side)", "value": f"{nice(ext)} (PLMN {ptxt(c.a(ext).get('gNodeBPlmnId'))})" if ext else "none"})
        return rows

    def fields(self, c, t):
        g = gnb(c)
        cur = ptxt(g["plmn"])
        users = [d for d in c.of("NRCellDU") if any(same_plmn(x, g["plmn"]) for x in c.a(d).get("pLMNIdList") or [])]
        f = [F("plmn", "gNodeB PLMN (MCC-MNC)", "text", cur, current=cur, doc={"q": QCUCP, "attr": "pLMNId"}, placeholder="315-010",
               help="Part of the gNodeB's global identity over NG and X2 (model). Three-digit MNCs keep their leading zero (010).")]
        if users:
            f.append(F("cells", f"Replace {cur} in the NR cells' PLMN lists too ({', '.join(f'NRCellDU={rid(d)}' for d in users)})",
                       "bool", True, help="The cells are locked while their list changes (model precondition)."))
        return f

    def plan(self, c, t, v, p):
        g = gnb(c)
        lst = parse_plmns(v, "plmn")
        if lst is None:
            return
        if len(lst) != 1:
            p.err("One PLMN (MCC-MNC).", "plmn")
            return
        new = lst[0]
        if new["mcc"] == "001" and new["mnc"] == "01":
            p.err("The model: '(MCC=001, MNC=01) indicates that PLMN is not initiated and cannot be used as a valid PLMN Identity.'", "plmn")
            return
        old = g["plmn"]
        p.phase("main", "Set the gNodeB PLMN")
        d = Deps(c, p)
        p.set(g["cucp"], {"pLMNId": new}, c.read(g["cucp"]), label="GNBCUCPFunction (CU-CP)")
        if g["cuup"]:
            p.set(g["cuup"], {"pLMNIdList": [new]}, c.read(g["cuup"]), label="GNBCUUPFunction (CU-UP)")
            p.derive("GNBCUUPFunction.pLMNIdList", ptxt(new), "The model: 'Only one entry is allowed in pLMNIdList.'")
        changes = {}
        if v.bool("cells", True) and old:
            for cell in c.of("NRCellDU"):
                ci = ninfo(c, cell, live=True)
                cur = ci["a"].get("pLMNIdList") or []
                if not any(same_plmn(x, old) for x in cur):
                    continue
                nl, seen = [], set()
                for x in cur:
                    y = new if same_plmn(x, old) else nr_plmn(x)
                    if ptxt(y) not in seen:
                        seen.add(ptxt(y))
                        nl.append(y)
                changes[cell] = nl
                if p.set(cell, {"pLMNIdList": nl}, ci["a"], label=f"{ctitle(ci)} PLMNs"):
                    lock_cell(p, ci, "The model: pLMNIdList 'can only be changed if administrativeState is LOCKED'.")
                for apl in c.kids(cell, "AdditionalPLMNInfo"):
                    al = c.read(apl).get("pLMNIdList") or []
                    if any(same_plmn(x, old) for x in al):
                        p.set(apl, {"pLMNIdList": [new if same_plmn(x, old) else nr_plmn(x) for x in al]}, c.read(apl), label=nice(apl))
            check_plmn_rules(c, p, {k: [ptxt(x) for x in nl] for k, nl in changes.items()}, "cells")
            for cu in c.of("NRCellCU"):
                if same_plmn(c.a(cu).get("primaryPLMNId"), old):
                    p.set(cu, {"primaryPLMNId": new}, c.read(cu), label=f"NRCellCU={rid(cu)} primaryPLMNId")
        if p.errors:
            return
        if old and not same_plmn(old, new):
            d.lte_gnb_recreate(g["id"], g["len"], new, "The LTE side identifies this gNodeB by its ID and PLMN (EN-DC).")
            for cell, nl in changes.items():
                ci = ninfo(c, cell)
                x = lte_cell(c, lte_gnb(c, g), ci["cid"])
                newx = next((dn for dn in d.new if rcls(dn) == "ExternalGUtranCell" and _int(d.new[dn].get("localCellId")) == ci["cid"]), None)
                if newx:
                    d.new[newx]["plmnIdList"] = [lte_plmn(y) for y in nl]
                    for ph in p.phases:
                        for ch in ph.get("changes") or []:
                            if ch["dn"] == newx and ch["op"] == "create":
                                ch["attrs"]["plmnIdList"] = [lte_plmn(y) for y in nl]
                elif x:
                    d.lte_set(ci, {"plmnIdList": [lte_plmn(y) for y in nl]}, "Kept in step with the cell's PLMNs.")
        p.summary = f"The gNodeB's PLMN {ptxt(old)} becomes {ptxt(new)}" + (f", also in {len(changes)} NR cell(s)." if changes else ".")
        p.warn("The model: CU-CP pLMNId takes effect at the next cell unlock, CU-UP pLMNIdList at the next node restart. This task "
               "does not restart the node.", "danger")
        p.warn(f"The AMF must serve {ptxt(new)} (TermPointToAmf), or NG setup and UE registration fail.")
        peers = remote_peers(c)
        if peers:
            p.note("Other nodes know this gNodeB by its ID and PLMN and are not changed from here: " + "; ".join(peers) + ".")
        self_check(c, p)


# ======================================================================= 12 · PCI, TAC (moved from tasks.py and extended)
@register
class NrPci(NrCellTask):
    id = "nr-pci"
    title = "Change an NR cell's PCI"
    purpose = "Set an NR cell's physical cell identity (0 to 1007), checked for clashes on its NR frequency; the cell is locked while it is applied."
    keywords = "nr pci 5g physical cell id nrpci collision confusion"

    def more_intro(self, c, i):
        return [{"label": "PCI now", "value": f"{i['pci']} (SSB {i['ssb'] or 'automatic'}, {nice(i['fq']) if i['fq'] else 'no NR frequency'})"}]

    def fields(self, c, t):
        i = ninfo(c, t)
        return [AF(c, QDU, "nRPCI", "pci", "NR PCI", i["pci"], current=i["pci"],
                   help="Checked against this node's other NR cells and the neighbour cells it knows on the same NR frequency.")]

    def same_freq(self, c: Ctx, i: dict) -> list[tuple[str, int | None, str]]:
        """(dn, PCI, how) of the cells this node knows on the cell's NR frequency (its SSB)."""
        out = []
        ssb = i["ssb"] or i["ssb_sel"] or _int(c.a(i["fq"]).get("arfcnValueNRDl"))
        for d in c.of("NRCellDU"):
            if d == i["dn"]:
                continue
            o = ninfo(c, d)
            os_ = o["ssb"] or o["ssb_sel"] or _int(c.a(o["fq"]).get("arfcnValueNRDl"))
            if (ssb and os_ == ssb) or (o["dl"] is not None and o["dl"] == i["dl"]):
                out.append((d, o["pci"], "this node's cell"))
        for x in c.of("ExternalNRCellCU"):
            xa = c.a(x)
            fa = c.a(xa.get("nRFrequencyRef"))
            if (i["fq"] and xa.get("nRFrequencyRef") == i["fq"]) or (ssb and _int(fa.get("arfcnValueNRDl")) == ssb):
                out.append((x, _int(xa.get("nRPCI")), "neighbour cell"))
        return out

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        n = v.int("pci", 0, nr.PCI_MAX)
        if n is None:
            return
        p.phase("main", "Set the PCI")
        d = Deps(c, p)
        if p.set(t, {"nRPCI": n}, i["a"], label=ctitle(i)):
            lock_cell(p, i, "The model: nRPCI 'can only be changed if administrativeState is LOCKED' (takes effect at the next unlock).")
            admin_note(p, i)
        for dn, pci, how in self.same_freq(c, i):
            if pci == n:
                p.warn(f"{nice(dn)} ({how}) on the same NR frequency already has PCI {n}: UEs cannot tell the two apart "
                       "(PCI collision or confusion).", "danger")
            elif pci is not None and pci % 3 == n % 3 and how == "this node's cell":
                p.warn(f"{nice(dn)} on the same NR frequency has the same PCI mod 3 ({n % 3}): their primary synchronization "
                       "signals are the same sequence and interfere.")
        d.lte_set(i, {"physicalLayerCellIdGroup": n // 3, "physicalLayerSubCellId": n % 3},
                  "The LTE side keeps the NR cell's PCI as cell ID group and sub cell ID (EN-DC B1 measurements): kept in step.")
        p.summary = f"{ctitle(i)} PCI {i['pci']} becomes {n}."
        peers = remote_peers(c)
        if peers:
            p.note("Neighbours keep their own record of this cell's PCI and are not changed from here: " + "; ".join(peers) + ".")


@register
class NrTac(NrCellTask):
    id = "nr-tac"
    title = "Change an NR cell's TAC"
    purpose = "Set an NR cell's tracking area code; the cell is locked while it is applied and the LTE side's EN-DC record follows."
    keywords = "nr tac 5g tracking area code nrtac"

    def fields(self, c, t):
        i = ninfo(c, t)
        return [AF(c, QDU, "nRTAC", "tac", "NR TAC", i["tac"], current=i["tac"])]

    def _plan(self, c, t, v, p):
        i = ninfo(c, t, live=True)
        rng = (c.attr_def(QDU, "nRTAC").get("type") or {}).get("ranges") or [[0, nr.TAC_MAX]]
        n = v.int("tac", rng[0][0], rng[-1][1])
        if n is None:
            return
        p.phase("main", "Set the TAC")
        d = Deps(c, p)
        if p.set(t, {"nRTAC": n}, i["a"], label=ctitle(i)):
            lock_cell(p, i, "The model: nRTAC 'can only be changed if administrativeState is LOCKED' (takes effect at the next unlock).")
            admin_note(p, i)
        mine = [ptxt(x) for x in i["a"].get("pLMNIdList") or []]
        clash = [o for o, lst, tac in plmn_lists(c) if o != t and lst == mine and tac is not None and tac != n]
        if clash:
            p.warn(f"{', '.join(nice(o) for o in clash)} serve{'s' if len(clash) == 1 else ''} the same PLMN list with another TAC. The "
                   "model: 'Specific pLMNIdList can only be associated with unique nRTAC while different pLMNIdList can be "
                   "associated with the same nRTAC.'")
        d.lte_set(i, {"nRTAC": n}, "The LTE side keeps the NR cell's TAC (EN-DC): kept in step.")
        p.summary = f"{ctitle(i)} TAC {i['tac']} becomes {n}."
        p.warn("The AMF must serve this tracking area, or UEs cannot register in the cell.")


# ======================================================================= 12 · NR-ARFCN (moved from tasks.py and extended)
@register
class NrArfcn(NrCarrierTask):
    id = "nr-arfcn"
    title = "Change an NR carrier's ARFCN"
    purpose = ("Move an NR sector carrier to another NR-ARFCN in its band (the FDD uplink pairs automatically); the SSB, NR "
               "frequency and EN-DC records follow. Carrier and cell are locked while it is applied.")
    keywords = "nr arfcn 5g frequency channel arfcndl arfcnul nr-arfcn nrsectorcarrier move carrier"

    def raster_text(self, band: int | None) -> str:
        if not band:
            return ""
        rng = nr.arfcn_range(band)
        steps = " or ".join(str(s) for s in nr.raster_steps(band))
        return (f"Band n{band} ({nr.duplex(band)}): downlink NR-ARFCN {rng[0]}–{rng[1]} ({nr.BAND[band][2]}–{nr.BAND[band][3]} MHz), "
                f"channel raster a multiple of {steps}." if rng else "")

    def fields(self, c, t):
        s = scinfo(c, t)
        f = [AF(c, QSC, "arfcnDL", "dl", "Downlink NR-ARFCN", s["dl"], current=s["dl"],
                help=f"Now {mhz(s['dl'])}. {self.raster_text(s['band'])} The {s['bw']} MHz channel must stay inside the band.")]
        if s["duplex"] == "FDD":
            pair = nr.fdd_uplink_for(s["dl"], s["band"]) if s["dl"] is not None and s["band"] else None
            f.append(F("ul_mode", "Uplink NR-ARFCN", "choice", "auto" if pair == s["ul"] else "manual", options=[
                opt("auto", "Paired automatically", f"At the band's duplex distance ({nr.BAND[s['band']][2] - nr.BAND[s['band']][4]} MHz "
                    f"below the downlink); now that is {pair}." if s["band"] in nr.BAND else None),
                opt("manual", "Set it by hand", "For a non-standard duplex distance.")]))
            f.append(AF(c, QSC, "arfcnUL", "ul", "Uplink NR-ARFCN", s["ul"], current=s["ul"], show_if={"key": "ul_mode", "eq": "manual"},
                        help=f"Now {mhz(s['ul'])}."))
        fixed = [ninfo(c, x) for x in s["cells"] if ninfo(c, x)["ssb"]]
        if fixed:
            f.append(F("ssb", "The cell's SSB", "choice", "move", options=[
                opt("move", "Move it with the carrier", "To the synchronization raster position nearest the new channel's centre; the "
                    "NR frequency, NR relations and EN-DC records follow."),
                opt("auto", "Let the node choose (ssbFrequency 0)", "The node selects it at unlock (ssbFrequencyAutoSelected)."),
                opt("keep", "Keep it", "Only if it still lies inside the new channel and fits the model's rule.")],
                help=f"Now: {', '.join(f'{x['name']} SSB {x['ssb']} ({mhz(x['ssb'])})' for x in fixed)}."))
        return f

    def _plan(self, c, t, v, p):
        s = scinfo(c, t, live=True)
        dl = v.int("dl", 0, 3279165)
        if dl is None:
            return
        cand = bands_for(c, dl, s["sef"])
        if not cand:
            p.err(nr.arfcn_problem(dl) or f"NR-ARFCN {dl} ({mhz(dl)}) is in no NR band.", "dl")
            return
        band = s["band"] if s["band"] in cand else cand[0]
        if s["duplex"] and nr.duplex(band) != s["duplex"]:
            p.err(f"NR-ARFCN {dl} ({mhz(dl)}) is in band n{band} ({nr.duplex(band)}); this carrier is {s['duplex']}. Moving between "
                  "FDD and TDD changes the cell's subcarrier spacing, SSB and TDD settings: remove the cell and add it again on the "
                  "new band (NR wizard).", "dl")
            return
        rb = radio_bands(c, s["sef"])
        if s["sef"] and band not in rb:
            p.err(f"The radio on {nice(s['sef'])} does not support band n{band} (it reports "
                  f"{', '.join('n' + str(b) for b in rb) or 'no NR band'}: SectorEquipmentFunction.nRFqBands).", "dl")
            return
        for prob in (nr.arfcn_problem(dl, band), arfcn_model_rule(dl, band), nr.channel_fits(dl, s["bw"] or 0, band) if s["bw"] else None):
            if prob:
                p.err(prob, "dl")
                return
        if nr.duplex(band) == "FDD":
            if v.choice("ul_mode", {"auto", "manual"}, default="auto") == "manual":
                ul = v.int("ul", 0, 3279165)
                if ul is None:
                    return
            else:
                ul = nr.fdd_uplink_for(dl, band)
                p.derive("Uplink NR-ARFCN", f"{ul} ({mhz(ul)})", f"Band n{band}'s duplex distance: {nr.BAND[band][2] - nr.BAND[band][4]} MHz "
                         "below the downlink (3GPP TS 38.104).")
            for prob in (nr.arfcn_problem(ul, band, uplink=True), arfcn_model_rule(ul, band)):
                if prob:
                    p.err(f"Uplink {ul}: {prob}", "ul" if v.v.get("ul_mode") == "manual" else "dl")
                    return
            lo, hi = nr.arfcn_to_mhz(ul) - (s["bw"] or 0) / 2, nr.arfcn_to_mhz(ul) + (s["bw"] or 0) / 2
            if lo < nr.BAND[band][4] - 1e-6 or hi > nr.BAND[band][5] + 1e-6:
                p.err(f"The {s['bw']} MHz uplink at {mhz(ul)} spans {lo:.2f}–{hi:.2f} MHz, outside band n{band}'s uplink "
                      f"({nr.BAND[band][4]}–{nr.BAND[band][5]} MHz).", "ul" if v.v.get("ul_mode") == "manual" else "dl")
                return
        else:
            ul = dl
            p.derive("Uplink NR-ARFCN", str(ul), "TDD: the uplink uses the same channel as the downlink.")
        p.phase("main", "Move the carrier")
        d = Deps(c, p)
        if p.set(t, {"arfcnDL": dl, "arfcnUL": ul}, s["a"], label=s["name"]):
            lock_carrier(c, p, t, "The model: arfcnDL / arfcnUL 'can only be changed if administrativeState is LOCKED'.")
        overlap_lte(c, p, s["sef"], dl, s["bw"] or 0, "The moved NR channel")
        for o in c.of("NRSectorCarrier"):
            oa = c.a(o)
            if o == t or oa.get("sectorEquipmentFunctionRef") != s["sef"] or _int(oa.get("arfcnDL")) is None:
                continue
            od, ob = _int(oa.get("arfcnDL")), _int(oa.get("bSChannelBwDL")) or 0
            if abs(nr.arfcn_to_mhz(od) - nr.arfcn_to_mhz(dl)) < (ob + (s["bw"] or 0)) / 2 - 1e-6:
                p.warn(f"{nice(o)} on the same radio ({mhz(od)}, {ob} MHz) overlaps the moved channel.", "danger")
        for x in s["cells"]:
            i = ninfo(c, x, live=True)
            bl = _ints(i["a"].get("bandListManual"))
            if bl and band not in bl:
                p.set(x, {"bandListManual": None}, i["a"], label=f"{ctitle(i)} bandListManual")
                p.derive(f"{i['name']} bandListManual", "cleared", f"It lists {', '.join('n' + str(b) for b in bl)}, not n{band}; the "
                         "model: 'If a band specified in bandListManual does not match cell configuration, cell will fail to unlock'.")
            if not i["scs"]:
                continue
            if i["ssb_auto"]:
                follow_ssb(c, p, d, i, None, i["scs"], "")
                continue
            how = v.choice("ssb", {"move", "auto", "keep"}, default="move")
            if how == "keep":
                prob = ssb_problem(dl, s["bw"], i["scs"], i["ssb"])
                if prob:
                    p.err(f"{i['name']}: {prob} Move it or let the node choose.", "ssb")
                    return
                p.note(f"{i['name']} keeps SSB {i['ssb']}.")
                continue
            new = suggest_ssb(dl, s["bw"], i["scs"]) if how == "move" else None
            if how == "move" and not new:
                p.err(f"No SSB position fits the {s['bw']} MHz channel at {mhz(dl)}.", "ssb")
                return
            if new and new == i["ssb"]:
                continue
            if new:
                p.derive(f"{i['name']} SSB", f"{new} ({mhz(new)}, GSCN {gscn(new)})", "On the synchronization raster, nearest the new "
                         "channel's centre, and (arfcnDL − ssbFrequency) fits the model's rule.")
            follow_ssb(c, p, d, i, new, i["scs"], f"{i['name']}'s SSB moves with the carrier.")
        p.summary = f"{s['name']} moves from NR-ARFCN {s['dl']}/{s['ul']} to {dl}/{ul} ({mhz(dl)}, n{band})."


# ======================================================================= gNodeB ID (moved from tasks.py and extended)
@register
class GnbId(Task):
    id = "gnb-id"
    title = "Change the gNodeB ID"
    category = CAT
    purpose = ("Set the gNodeB ID and its length on the DU, CU-CP and CU-UP functions, checked against the cells' IDs; the "
               "LTE side's EN-DC records follow. Takes effect at the next node restart.")
    disruption = "service"
    keywords = "gnb id gnodeb nr 5g gnbid gnbidlength nci gnodeb identity"

    def applicable(self, c):
        return None if c.of("GNBDUFunction") or c.of("GNBCUCPFunction") else NO_NR

    def live(self, c, t):
        g = gnb(c)
        return [x for x in (g["du"], g["cucp"], g["cuup"]) if x]

    def intro(self, c, t):
        g = gnb(c)
        rows = [{"label": "gNodeB", "value": f"gNB ID {g['id']} · {g['len']} bits · cell IDs 0–{cid_max(g['len'])}"}]
        for f in (g["du"], g["cucp"], g["cuup"]):
            if f:
                rows.append({"label": rcls(f), "value": f"gNBId {c.a(f).get('gNBId')}, gNBIdLength {c.a(f).get('gNBIdLength')}"})
        for du in c.of("NRCellDU"):
            cid = _int(c.a(du).get("cellLocalId"))
            rows.append({"label": f"NRCellDU={rid(du)}", "value": f"cellLocalId {cid} · NCI {nci(g['id'], g['len'], cid)}"})
        ext = lte_gnb(c, g)
        rows.append({"label": "EN-DC record (LTE side)", "value": f"{nice(ext)}" if ext else "none"})
        return rows

    def fields(self, c, t):
        g = gnb(c)
        q = c.q(g["cucp"] or g["du"])
        cids = sorted({_int(c.a(d).get("cellLocalId")) for d in c.of("NRCellDU") + c.of("NRCellCU")} - {None})
        need = max(cids) if cids else 0
        fit = [ln for ln in range(22, 33) if cid_max(ln) >= need]
        return [AF(c, q, "gNBId", "id", "gNodeB ID", g["id"], current=g["id"]),
                AF(c, q, "gNBIdLength", "len", "gNodeB ID length (bits)", g["len"], current=g["len"],
                   help=f"The NCI is 36 bits: gNB ID and cell ID. {g['len']} bits leave cell IDs 0–{cid_max(g['len'])}; this node's "
                        f"cells use up to {need}, so up to {max(fit) if fit else 22} bits fit.")]

    def plan(self, c, t, v, p):
        g = gnb(c)
        n, ln = v.int("id", 0, 4294967295), v.int("len", 22, 32)
        if n is None or ln is None:
            return
        if n > 2 ** ln - 1:
            p.err(f"With {ln} bits the ID is at most {2 ** ln - 1} (model: 'gNBId =< (2^gNBIdLength)-1').", "id")
            return
        too = [(d, _int(c.a(d).get("cellLocalId"))) for d in c.of("NRCellDU") + c.of("NRCellCU")
               if (_int(c.a(d).get("cellLocalId")) or 0) > cid_max(ln)]
        if too:
            p.err(f"With {ln} bits the cell IDs can be 0–{cid_max(ln)} (model: 'cellLocalId < 2^(36 - gNBIdLength)'), but "
                  + ", ".join(f"{nice(d)} has {cid}" for d, cid in too) + ". Change those cell IDs first, or use fewer bits.", "len")
            return
        p.phase("main", "Set the gNodeB ID")
        d = Deps(c, p)
        for f in (g["du"], g["cucp"], g["cuup"]):
            if f:
                p.set(f, {"gNBId": n, "gNBIdLength": ln}, c.read(f), label=rcls(f))
        p.derive("Cell IDs", f"0–{cid_max(ln)}", f"NCI = gNB ID × 2^(36 − {ln}) + cellLocalId; the cells' NCIs become "
                 + ", ".join(f"{nci(n, ln, _int(c.a(x).get('cellLocalId')))}" for x in c.of("NRCellDU")) + ".")
        ext = lte_gnb(c, g)
        if ext and (n != g["id"] or ln != _int(c.a(ext).get("gNodeBIdLength"))):
            d.lte_gnb_recreate(n, ln, g["plmn"], "The LTE side identifies this gNodeB by its ID (EN-DC).")
            p.warn("Until the node restarts the gNodeB keeps its old ID while the LTE side already expects the new one: EN-DC X2 to "
                   "this gNodeB may not come up until the restart.")
        for cu in c.of("NRCellCU"):
            if rid(cu) == str(nci(g["id"], g["len"], _int(c.a(cu).get("cellLocalId")))):
                p.note(f"NRCellCU={rid(cu)} is named after its old NCI (as the system names the ones it creates): the name stays.")
        p.summary = f"gNodeB ID {g['id']} ({g['len']} bits) becomes {n} ({ln} bits)."
        p.warn("The model: gNBId and gNBIdLength 'Takes effect: Node restart'. This task does not restart the node.", "danger")
        peers = remote_peers(c)
        if peers:
            p.note("Other nodes know this gNodeB by its ID and are not changed from here: " + "; ".join(peers) + ".")
        if not p.errors:
            self_check(c, p)
