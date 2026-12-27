"""NR site lifecycle tasks: add an NR cell, move a carrier to another radio, F1/NG/X2/Xn addresses, remove a cell or the gNodeB.

Registers its tasks into ``tasks.TASKS`` (tasks.py imports this module at its end). Shared NR facts (bands, NR-ARFCN
raster, bandwidths, the radios' NR band support) live in ``nr.py``.

The MOs follow what the NR wizard (frontend NrWizard.tsx, buildPlan) creates: NRSectorCarrier / NRCellDU under
GNBDUFunction, NRCellCU under GNBCUCPFunction with the same RDN, NRFrequency under GNBCUCPFunction,NRNetwork=1 and,
for EN-DC, GUtranSyncSignalFrequency / ExternalGUtranCell / GUtranFreqRelation / GUtranCellRelation on the LTE side.
Where the node's model says more than the wizard does (the NRFrequency RDN, the TDD pattern pairs, PLMN list rules),
the model wins and the reason is quoted on the review step.

Removals delete every MO as its own change, children before parents and referrers before what they refer to, in
phases the node accepts one after the other (nothing left by a phase still refers to what it deleted). That is what
makes undo complete: it re-creates each MO with the attributes it had, newest phase first, parents first.
"""
from __future__ import annotations

import re
from typing import Any

from . import nr
from .tasks import (ENB, OAM_AP, AF, F, Ctx, Plan, Vals, _cells, _fmt, _iface, _refs, feature_state, lte_band,
                    need_feature, opt, parent, rcls, register, rid, short)
from .tasks_ran import (Rel, RanTask, _drop_verify, _int, _model_default, _nr_prio, cell_title, cinfo, ckey, gscn,
                        on_sync_raster, smtc_for, suggest_ssb)

CAT = "NR site"
QDU, QSC, QCU = "GNBDU:NRCellDU", "GNBDU:NRSectorCarrier", "GNBCUCP:NRCellCU"
QFREQ, QFREL, QCREL = "GNBCUCP:NRFrequency", "GNBCUCP:NRFreqRelation", "GNBCUCP:NRCellRelation"
IF_LABEL = {("DU", "F1"): "F1-C (DU side)", ("CUCP", "F1"): "F1-C (CU-CP side)", ("CUCP", "NG"): "NG-C (to the AMF)",
            ("CUCP", "X2"): "X2-C (EN-DC, to the eNodeB)", ("CUCP", "XN"): "Xn-C (to other gNodeBs)"}
DEPRECATED_SCTP = {("DU", "f1SctpEndPointRef"): "F1", ("CUCP", "f1SctpEndPointRef"): "F1", ("CUCP", "ngcSctpEndPointRef"): "NG",
                   ("CUCP", "x2SctpEndPointRef"): "X2", ("CUCP", "xnSctpEndPointRef"): "XN"}
NAME_RX = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")
# TDD pattern -> special slot patterns its dependency allows (GNBDU NRCellDU.tddUlDlPattern), and the LTE special
# subframe configurations an NR special slot is equivalent to (TddSpecialSlotPatternType descriptions)
TDD_PAIRS = {"TDD_ULDL_PATTERN_00": ("00", "01", "02"), "TDD_ULDL_PATTERN_01": ("01", "03", "04", "05"),
             "TDD_ULDL_PATTERN_02": ("00", "01", "02"), "TDD_ULDL_PATTERN_03": ("00", "01", "02"), "TDD_ULDL_PATTERN_04": ("03",)}
LTE_SSF_TO_NR = {7: "TDD_SPECIAL_SLOT_PATTERN_03", 6: "TDD_SPECIAL_SLOT_PATTERN_04", 5: "TDD_SPECIAL_SLOT_PATTERN_05"}


# ======================================================================= small helpers
def _band_class(band: int) -> str:
    return "High-Band" if nr.is_fr2(band) else "Low-Band" if nr.duplex(band) == "FDD" else "Mid-Band"


SCS_OF_CLASS = {"Low-Band": 15, "Mid-Band": 30, "High-Band": 120}


def _model_ranges(c: Ctx, q: str, attr: str) -> list[int]:
    return [r[0] for r in (c.attr_def(q, attr).get("type") or {}).get("ranges") or [] if r[0] == r[1]]


def _ref_index(c: Ctx) -> dict[str, list[tuple[str, str]]]:
    """target DN -> [(referrer DN, attribute)] over every writable moRef attribute in the index (once per Ctx)."""
    idx = getattr(c, "_nrsite_refs", None)
    if idx is not None:
        return idx
    idx, fwd, ok_cache = {}, {}, {}
    for dn, m in c.mos.items():
        q = (m or {}).get("q")
        for k, val in ((m or {}).get("a") or {}).items():
            refs = _refs(val)
            if not refs:
                continue
            ok = ok_cache.get((q, k))
            if ok is None:
                ad = c.mom.attr(q, k) or {}
                t = ad.get("type") or {}
                inner = t.get("of") if t.get("kind") == "sequence" else t
                ok = bool(ad) and not ad.get("readOnly") and not ad.get("key") and (inner or {}).get("kind") == "moRef"
                ok_cache[(q, k)] = ok
            if ok:
                for r in refs:
                    idx.setdefault(r, []).append((dn, k))
                    fwd.setdefault(dn, []).append(r)
    c._nrsite_refs = idx  # type: ignore[attr-defined]
    c._nrsite_fwd = fwd  # type: ignore[attr-defined]
    return idx


def _refs_from(c: Ctx, dn: str) -> list[str]:
    """What an MO refers to (its writable moRef attributes)."""
    _ref_index(c)
    return list(c._nrsite_fwd.get(dn, []))  # type: ignore[attr-defined]


def _referrers(c: Ctx, dn: str) -> list[tuple[str, str]]:
    return list(_ref_index(c).get(dn, []))


def _can_delete(c: Ctx, dn: str) -> bool:
    """Operator-deletable per the model (system-created children go with their parent)."""
    pq = c.q(parent(dn))
    for r in c.mom.child_classes(pq):
        if r["name"] == rcls(dn):
            return bool(r.get("canDelete", True))
    return True


def _desc(c: Ctx, dn: str) -> list[str]:
    pre = dn + ","
    return [d for d in c.mos if d.startswith(pre)]


def _depth(dn: str) -> int:
    return dn.count(",")


def _plmn_nr(p: Any) -> tuple[str, str] | None:
    if not isinstance(p, dict) or p.get("mcc") in (None, "") or p.get("mnc") in (None, ""):
        return None
    return str(p["mcc"]).zfill(3), str(p["mnc"]).zfill(2)


def _plmn_lte(p: tuple[str, str]) -> dict:
    return {"mcc": int(p[0]), "mnc": int(p[1]), "mncLength": len(p[1])}


def _same_plmn(lte: Any, p: tuple[str, str] | None) -> bool:
    if not isinstance(lte, dict) or not p:
        return False
    try:
        return int(lte.get("mcc")) == int(p[0]) and int(lte.get("mnc")) == int(p[1])
    except (TypeError, ValueError):
        return False


def _plmns_txt(lst: list[tuple[str, str]]) -> str:
    return ", ".join(f"{a}-{b}" for a, b in lst)


# ======================================================================= this node's gNodeB
def _gnb(c: Ctx) -> dict | None:
    dus, cus, ups = c.of("GNBDUFunction"), c.of("GNBCUCPFunction"), c.of("GNBCUUPFunction")
    if not (dus or cus or ups):
        return None
    du, cu, up = (dus or [None])[0], (cus or [None])[0], (ups or [None])[0]
    a = c.a(cu) if cu else c.a(du) if du else c.a(up)
    gid = _int(a.get("gNBId"))
    glen = _int(a.get("gNBIdLength")) or 22
    return {"du": du, "cu": cu, "up": up, "dus": dus, "cus": cus, "ups": ups, "id": gid, "len": glen,
            "plmn": _plmn_nr(c.a(cu).get("pLMNId")) if cu else None, "net": f"{cu},NRNetwork=1" if cu else None,
            "name": f"gNB {gid}" if gid is not None else "the gNodeB"}


def _lte_gnb(c: Ctx, g: dict | None) -> str | None:
    """The LTE side's ExternalGNodeBFunction for this node's own gNodeB (this node runs EN-DC with itself)."""
    if not g or g["id"] is None or not c.exists(ENB):
        return None
    for x in c.of("ExternalGNodeBFunction", ENB):
        a = c.a(x)
        if _int(a.get("gNodeBId")) == g["id"] and (not g["plmn"] or _same_plmn(a.get("gNodeBPlmnId"), g["plmn"])):
            return x
    return None


def _band_of(c: Ctx, dl: int | None, sef: str | None) -> int | None:
    """The NR band of a carrier: the band holding its NR-ARFCN that its radio supports, else the first one."""
    if dl is None:
        return None
    bands = nr.bands_of_arfcn(dl)
    have = {b["band"] for b in nr.parse_fq_bands(c.a(sef).get("nRFqBands"))} if sef else set()
    return next((b for b in bands if b in have), bands[0] if bands else None)


def _nr_cells(c: Ctx) -> list[dict]:
    """Own NR cells: NRCellDU with the NRCellCU of the same cellLocalId (and CU cells without a DU side)."""
    cus = c.of("NRCellCU", None)
    used_cu: set[str] = set()
    out = []
    for du in c.of("NRCellDU"):
        a = c.a(du)
        cid = _int(a.get("cellLocalId"))
        same = [x for x in cus if _int(c.a(x).get("cellLocalId")) == cid]
        cu = next((x for x in same if rid(x) == rid(du)), same[0] if same else None)
        if cu:
            used_cu.add(cu)
        sc = (_refs(a.get("nRSectorCarrierRef")) or [None])[0]
        sa = c.a(sc) if sc else {}
        sef = sa.get("sectorEquipmentFunctionRef")
        dl = _int(sa.get("arfcnDL"))
        ssb = _int(a.get("ssbFrequency")) or _int(a.get("ssbFrequencyAutoSelected"))
        out.append({"du": du, "cu": cu, "id": rid(du), "cid": cid, "sc": sc, "sef": sef, "dl": dl, "ul": _int(sa.get("arfcnUL")),
                    "bw": _int(sa.get("bSChannelBwDL")), "band": _band_of(c, dl, sef), "pci": _int(a.get("nRPCI")),
                    "tac": _int(a.get("nRTAC")), "ssb": ssb, "scs": _int(a.get("subCarrierSpacing")),
                    "plmns": [p for p in (_plmn_nr(x) for x in a.get("pLMNIdList") or []) if p],
                    "freq": c.a(cu).get("nRFrequencyRef") if cu else None, "admin": a.get("administrativeState"),
                    "oper": a.get("operationalState"), "label": a.get("userLabel")})
    for cu in cus:
        if cu not in used_cu:
            a = c.a(cu)
            out.append({"du": None, "cu": cu, "id": rid(cu), "cid": _int(a.get("cellLocalId")), "sc": None, "sef": None, "dl": None,
                        "ul": None, "bw": None, "band": None, "pci": None, "tac": None, "ssb": None, "scs": None, "plmns": [],
                        "freq": a.get("nRFrequencyRef"), "admin": None, "oper": None, "label": a.get("userLabel")})
    return out


def _cell_title(x: dict) -> str:
    return f"NR cell {x['id']}" + (f" ({x['label']})" if x.get("label") else "")


def _cell_sub(c: Ctx, x: dict) -> str:
    if not x["du"]:
        return f"Only the CU-CP side exists (NRCellCU={x['id']}, cellLocalId {x['cid']})"
    parts = [f"n{x['band']}" if x["band"] else "band unknown", f"NR-ARFCN {x['dl']}" if x["dl"] is not None else "no carrier",
             f"{x['bw']} MHz" if x["bw"] else None, f"PCI {x['pci']}", f"cellLocalId {x['cid']}"]
    if x["sef"]:
        s = next((s for s in _sectors(c) if s["dn"] == x["sef"]), None)
        parts.append(f"on {nr.sector_label(s) if s else short(x['sef'])}")
    return " · ".join(p for p in parts if p)


def _state(a_admin: Any, a_oper: Any) -> tuple[str, str]:
    tone = "good" if (a_admin, a_oper) == ("UNLOCKED", "ENABLED") else "warning" if a_admin == "LOCKED" else "critical"
    return (f"{str(a_admin or '').lower()}, {str(a_oper or '').lower()}".strip(", ") or "unknown", tone)


# ======================================================================= radios
def _sectors(c: Ctx) -> list[dict]:
    s = getattr(c, "_nrsite_sectors", None)
    if s is None:
        s = nr.nr_sectors(c.mos)
        c._nrsite_sectors = s  # type: ignore[attr-defined]
    return s


def _sector(c: Ctx, dn: str | None) -> dict | None:
    return next((s for s in _sectors(c) if s["dn"] == dn), None)


def _radio_frus(c: Ctx) -> list[str]:
    """FieldReplaceableUnits that are radios (they have RF ports or transceivers)."""
    return sorted({parent(d) for d in c.of("RfPort") + c.of("Transceiver") if rcls(parent(d)) == "FieldReplaceableUnit"})


def _carriers_on(c: Ctx, sef: str, skip: str | None = None) -> list[dict]:
    """Carriers already on a sector: LTE cells (by their SectorCarrier) and NR sector carriers, with frequency and power."""
    out = []
    for sc in c.of("SectorCarrier"):
        if sef not in _refs(c.a(sc).get("sectorFunctionRef")):
            continue
        pw = _int(c.a(sc).get("configuredMaxTxPower")) or 0
        cells = [x for x in _cells(c) if sc in _refs(c.a(x).get("sectorCarrierRef"))]
        for cell in cells or [None]:
            a = c.a(cell) if cell else {}
            ear = _int(a.get("earfcndl") if rcls(cell) == "EUtranCellFDD" else a.get("earfcn"))
            b = lte_band(ear) if ear is not None else None
            bw = _int(a.get("dlChannelBandwidth") if rcls(cell) == "EUtranCellFDD" else a.get("channelBandwidth"))
            out.append({"kind": "LTE", "dn": sc, "cell": cell, "name": f"{rcls(cell)}={rid(cell)}" if cell else f"SectorCarrier={rid(sc)}",
                        "f": b[1] if b else None, "bw": (bw or 0) / 1000, "power": pw if not cells or cell == cells[0] else 0,
                        "tdd": rcls(cell) == "EUtranCellTDD", "a": a})
    for sc in c.of("NRSectorCarrier"):
        if sc == skip or c.a(sc).get("sectorEquipmentFunctionRef") != sef:
            continue
        a = c.a(sc)
        dl = _int(a.get("arfcnDL"))
        out.append({"kind": "NR", "dn": sc, "cell": None, "name": f"NRSectorCarrier={rid(sc)}",
                    "f": nr.arfcn_to_mhz(dl) if dl is not None else None, "bw": _int(a.get("bSChannelBwDL")) or 0,
                    "power": _int(a.get("configuredMaxTxPower")) or 0, "tdd": False, "a": a})
    return out


def _overlaps(carriers: list[dict], f: float, bw: float) -> list[str]:
    out = []
    for x in carriers:
        if x["f"] is not None and abs(x["f"] - f) < (x["bw"] + bw) / 2 - 1e-6:
            out.append(f"{x['name']} ({x['f'] - x['bw'] / 2:.1f}–{x['f'] + x['bw'] / 2:.1f} MHz)")
    return out


def _sector_opt(c: Ctx, s: dict, need_band: int | None = None, current: bool = False) -> dict:
    users = s["users"]
    st = ("LTE on it: mixed mode", "warning") if users["lte"] else ("NR on it", "info") if users["nr"] else ("not used yet", "good")
    tags = [f"{(_int(s['power_mw']) or 0) / 1000:g} W available"] if s.get("power_mw") is not None else []
    if s.get("state") and s["state"] != "ENABLED":
        tags.append(f"operationalState {s['state']}")
    why = nr.sector_problem(s, need_band)
    if current:
        why = why or "The carrier is already on this sector."
    return opt(s["dn"], nr.sector_label(s), nr.sector_sub(s), st, tags or None, disabled=why)


def _mixed_mode_features(c: Ctx) -> list[str]:
    return [d for d in c.of("FeatureState") if re.search(r"mixed mode radio", c.a(d).get("description") or "", re.I)]


def _need_mixed_mode(c: Ctx, p: Plan, sef: str, lte: list[dict]) -> None:
    if not lte:
        return
    names = ", ".join(dict.fromkeys(x["name"] for x in lte))
    s = _sector(c, sef)
    p.warn(f"Mixed mode: {nr.sector_label(s) if s else short(sef)} already carries LTE ({names}). LTE and NR then share the radio and its power. "
           "Do not set mixedModeRadio: that attribute is for a radio shared between two nodes.")
    feats = _mixed_mode_features(c)
    if not feats:
        p.warn("No Mixed Mode Radio feature is in this node's licence list (Lm=1): LTE and NR on one radio needs it.")
    for d in feats:
        need_feature(c, p, d, "LTE and NR on the same radio (mixed mode)", required=False)


def _arfcn_model_problem(n: int, band: int | None) -> str | None:
    """NRSectorCarrier.arfcnDL / arfcnUL: 'If arfcnDL is less than 600000, arfcnDL must be a multiple of 20, except for band
    n41 cells, where arfcnDL must be multiple of 6. Only even values if between 600000 and 2016666. Only odd values
    supported if above 2016667.'"""
    if n < 600000:
        if band == 41:
            return None if n % 6 == 0 else "for band n41 the model wants a multiple of 6"
        return None if n % 20 == 0 else "below 600000 the model wants a multiple of 20"
    if n < 2016667:
        return None if n % 2 == 0 else "between 600000 and 2016666 the model wants an even value"
    return None if n % 2 == 1 else "above 2016666 the model wants an odd value"


def _fit_arfcn(band: int, f: float, uplink: bool = False) -> int | None:
    """The NR-ARFCN nearest f MHz that is on the band's raster and passes the model's rule."""
    n0 = nr.mhz_to_arfcn(f)
    for d in range(0, 4000):
        for n in ((n0,) if d == 0 else (n0 - d, n0 + d)):
            if n >= 0 and not nr.arfcn_problem(n, band, uplink) and not _arfcn_model_problem(n, band):
                return n
    return None


def _suggest_dl(c: Ctx, band: int, bw: int, sef: str) -> int | None:
    """A free carrier on the band for this radio: top of the band first, then bottom, then middle (as the NR wizard does),
    skipping positions that overlap a carrier already on the radio."""
    b = nr.BAND.get(band)
    if not b:
        return None
    lo, hi = b[2], b[3]
    s = _sector(c, sef)
    if s and any(x["band"] == band and x["support"] != "full" for x in s["nr_bands"]):
        # partial support: stay where the radio's fully supported bands overlap this one (its real frequency range)
        for x in s["nr_bands"]:
            fb = nr.BAND.get(x["band"])
            if x["support"] == "full" and fb and fb[2] < hi and fb[3] > lo:
                lo, hi = max(lo, fb[2]), min(hi, fb[3])
                break
    on = _carriers_on(c, sef)
    grid = (lambda x: 3000 + (int((x - 3000) // 3)) * 3) if lo >= 3000 else (lambda x: int(x * 10) / 10)
    for fc0 in (grid(hi - bw / 2), grid(lo + bw / 2 + 3), grid((lo + hi) / 2)):
        n = _fit_arfcn(band, fc0)
        if n is None:
            continue
        f = nr.arfcn_to_mhz(n)
        if f - bw / 2 < lo - 1e-6 or f + bw / 2 > hi + 1e-6:
            continue
        if not _overlaps(on, f, bw) and not nr.channel_fits(n, bw, band):
            return n
    return _fit_arfcn(band, (lo + hi) / 2)


def _bw_options(c: Ctx, band: int, scs: int) -> list[int]:
    model = set(_model_ranges(c, QSC, "bSChannelBwDL")) or set(nr.bandwidths(band, scs))
    return [x for x in nr.bandwidths(band, scs) if x in model]


# ======================================================================= removal planning (shared by cell and gNodeB)
class Removal:
    """Collects MOs to delete in named phases and emits them so that the node accepts every phase on its own: children
    before parents, and nothing that survives a phase still refers to what the phase deleted."""

    def __init__(self, c: Ctx, p: Plan, phases: list[tuple[str, str]]):
        self.c, self.p = c, p
        self.order = [k for k, _ in phases]
        self.titles = dict(phases)
        self.at: dict[str, int] = {}
        self.labels: dict[str, str] = {}

    def add(self, dn: str, phase: str, label: str | None = None, subtree: bool = True) -> None:
        if dn not in self.c.mos:
            return
        i = self.order.index(phase)
        self.at[dn] = max(self.at.get(dn, i), i)
        for d in (_desc(self.c, dn) if subtree else []):
            if d not in self.at and _can_delete(self.c, d):     # system-created ones go with their parent
                self.at[d] = i
        if label:
            self.labels[dn] = label

    def has(self, dn: str) -> bool:
        return dn in self.at

    def gone(self, dn: str) -> bool:
        """Deleted by this plan, itself or with an ancestor."""
        return any(dn == d or dn.startswith(d + ",") for d in self.at)

    def settle(self) -> None:
        """Push MOs into later phases until every reference and every parent is deleted no earlier than its user."""
        for _ in range(50):
            moved = False
            for d, i in list(self.at.items()):
                par = parent(d)
                if par in self.at and self.at[par] < i:
                    self.at[par] = i
                    moved = True
                for r in _refs_from(self.c, d):
                    if r in self.at and self.at[r] < i:
                        self.at[r] = i
                        moved = True
            if not moved:
                return

    def outside(self) -> list[tuple[str, str, str]]:
        """References from MOs this plan keeps into MOs it deletes: (referrer, attribute, target)."""
        out = []
        for d in self.at:
            for src, attr in _referrers(self.c, d):
                if not self.gone(src):
                    out.append((src, attr, d))
        return out

    def emit(self) -> int:
        n = 0
        for i, key in enumerate(self.order):
            dns = sorted((d for d, j in self.at.items() if j == i), key=lambda d: (-_depth(d), d))
            if not dns:
                continue
            self.p.phase(key, self.titles[key], role="main")
            for d in dns:
                self.p.delete(d, label=self.labels.get(d) or _label(d), phase=key)
                n += 1
        return n


def _n(k: int, word: str) -> str:
    return f"{k} {word}{'' if k == 1 else 's'}"


def _label(dn: str) -> str:
    cls, i = rcls(dn), rid(dn)
    named = {"NRCellDU": "NR cell {} (DU)", "NRCellCU": "NR cell {} (CU-CP)", "NRSectorCarrier": "NR sector carrier {}",
             "NRFrequency": "NR frequency {}", "GUtranSyncSignalFrequency": "LTE side: NR SSB frequency {}",
             "ExternalGUtranCell": "LTE side: NR cell {}", "ExternalGNodeBFunction": "LTE side: gNodeB {}",
             "TermPointToGNB": "LTE side: EN-DC X2 link {}"}
    if cls in named:
        return named[cls].format(i)
    if cls in ("NRCellRelation", "NRFreqRelation", "EUtranCellRelation", "EUtranFreqRelation"):
        return f"{cls} {short(parent(dn)).split(',')[-1]} → {i}"
    if cls in ("GUtranCellRelation", "GUtranFreqRelation"):
        cell = dn.split(",GUtranFreqRelation=")[0]
        return f"LTE side: {cls} {short(cell).split(',')[-1]} → {i}"
    named2 = {"ExternalGNBCUCPFunction": "Neighbour gNodeB {}", "ExternalENodeBFunction": "Neighbour eNodeB {} (NR to LTE)",
              "ExternalNRCellCU": "Neighbour NR cell {}", "ExternalEUtranCell": "Neighbour LTE cell {}",
              "EUtranFrequency": "LTE frequency {} (NR to LTE)", "TermPointToAmf": "AMF link {}",
              "TermPointToGNBCUCP": "F1 link {} (DU to CU-CP)", "LocalSctpEndpoint": "SCTP use {}", "LocalIpEndpoint": "User-plane endpoint {}",
              "SctpEndpoint": "SCTP endpoint {}"}
    up = parent(dn)
    if rcls(up) == "EndpointResource":
        up = parent(up)
    where = f" of {rcls(up)} {rid(up)}" if up and rcls(up) not in ("ManagedElement", "Transport") else ""
    if cls in named2:
        return named2[cls].format(i) + (where if cls in ("TermPointToGNodeB", "TermPointToENodeB", "LocalSctpEndpoint", "LocalIpEndpoint",
                                                         "TermPointToAmf", "TermPointToGNBCUCP") else "")
    return f"{cls} {i}{where}"     # with spaces, so long names wrap on a phone


def _hide_followup_sets(p: Plan) -> None:
    """Drop the review/undo entries of sets on MOs this plan creates (the unlock after a create). The phase still runs them.
    Undo deletes those MOs anyway, and its read-back would otherwise expect the old value on an MO that is gone."""
    made = {d["dn"] for d in p.diff if d["op"] == "create"}
    p.diff[:] = [d for d in p.diff if not (d["op"] == "set" and d["dn"] in made)]


def _prep_lock(c: Ctx, p: Plan, dn: str, label: str) -> bool:
    """Lock an MO that the plan deletes afterwards, in its own first transaction (undo unlocks it again)."""
    a = c.read(dn)
    if a.get("administrativeState") in (None, "LOCKED"):
        return False
    p.phase("prepare", "Lock what is removed (cells, carriers, links)", role="prepare")
    p.set(dn, {"administrativeState": "LOCKED"}, a, label=label, phase="prepare", verify=False)
    p.raise_to("service")
    return True


def _lte_cell_refs(c: Ctx, rm: Removal, ext_cells: list[str], tidy: bool) -> None:
    """The LTE side of EN-DC for some ExternalGUtranCells: their GUtranCellRelations, the cells and (tidy) the anchor
    cells' GUtranFreqRelations and GUtranSyncSignalFrequencies that nothing else uses afterwards."""
    ssfs: set[str] = set()
    for ex in ext_cells:
        for src, attr in _referrers(c, ex):
            if rcls(src) == "GUtranCellRelation" and attr == "neighborCellRef":
                rm.add(src, "lte", subtree=False)
        rm.add(ex, "lte")
        f = c.a(ex).get("gUtranSyncSignalFrequencyRef")
        if f:
            ssfs.add(f)
    if not tidy:
        return
    for sf in sorted(ssfs):
        others = [s for s, _ in _referrers(c, sf) if not rm.gone(s)]
        rels = [s for s in others if rcls(s) == "GUtranFreqRelation"]
        if any(rcls(s) != "GUtranFreqRelation" for s in others):
            continue      # another gNodeB's cell is on this SSB frequency: keep it and the relations to it
        for fr in rels:
            left = [x for x in c.kids(fr, "GUtranCellRelation") if not rm.gone(x)]
            if left:
                break
        else:
            for fr in rels:
                rm.add(fr, "lte")
            rm.add(sf, "lte")


def _external_problems(p: Plan, rm: Removal) -> None:
    for src, attr, d in rm.outside():
        p.err(f"{short(src)}.{attr} refers to {short(d)}, which this removal deletes: change or remove it first "
              "(the node refuses to delete an MO that is still referenced).")


# ======================================================================= 1) add an NR cell
@register
class NrCellAdd(RanTask):
    id = "nr-cell-add"
    title = "Add an NR cell"
    category = CAT
    purpose = ("Add an NR cell to this node's gNodeB on a radio that supports the band: the sector carrier, the DU and CU-CP "
               "cell, its NR frequency, relations with the other NR cells and, with EN-DC, the LTE side.")
    disruption = "none"
    target_label = "On which sector (radio)?"
    target_help = ("Each sector shows the NR bands its radio reports (SectorEquipmentFunction.nRFqBands) and what already uses "
                   "it. A radio without a sector cannot carry a cell yet.")
    keywords = "nr cell add new create 5g gnodeb nrcelldu nrcellcu nrsectorcarrier sector radio carrier arfcn ssb band"

    def applicable(self, c):
        g = _gnb(c)
        if not g or not g["du"] or not g["cu"]:
            return ("This node has no gNodeB to add a cell to (GNBDUFunction and GNBCUCPFunction): create it with the NR "
                    "wizard on the Radio & cells page first.")
        return None if _sectors(c) else "No sector (SectorEquipmentFunction) is configured on this node."

    def targets(self, c):
        out = [_sector_opt(c, s) for s in _sectors(c)]
        used = {r["dn"] for s in _sectors(c) for r in s["radios"]}
        for fru in _radio_frus(c):
            if fru in used:
                continue
            pd = c.a(fru).get("productData") or {}
            out.append(opt(fru, f"{pd.get('productName') or rid(fru)} · no sector", f"FieldReplaceableUnit={rid(fru)}",
                           ("no SectorEquipmentFunction", "neutral"),
                           disabled="No sector uses this radio yet: create its antenna branches (RfBranch) and a "
                                    "SectorEquipmentFunction that refers to them first (Configuration (MOs) page)."))
        return out

    def live(self, c, t):
        g = _gnb(c)
        return [t, g["du"], g["cu"]] + c.of("NRCellDU")

    # -- defaults
    def _defaults(self, c: Ctx, t: str) -> dict:
        g = _gnb(c)
        cells = _nr_cells(c)
        n = 1
        while any(f"{base}={n}" in c.mos for base in (f"{g['du']},NRCellDU", f"{g['cu']},NRCellCU", f"{g['du']},NRSectorCarrier")):
            n += 1
        used_cid = {x["cid"] for x in cells if x["cid"] is not None}
        cid = next((i for i in range(1, 2 ** (36 - g["len"])) if i not in used_cid), 0)
        used_pci = {x["pci"] for x in cells if x["pci"] is not None}
        used_pci |= {_int(c.a(x).get("nRPCI")) for x in c.of("ExternalNRCellCU")}
        start = (max(used_pci - {None}) + 1) if used_pci - {None} else 1
        pci = next((i % 1008 for i in range(start, start + 1008) if i % 1008 not in used_pci), 1)
        lists = [x["plmns"] for x in cells if x["plmns"]]
        plmns = lists[0] if lists else ([g["plmn"]] if g["plmn"] else [])
        tac = next((x["tac"] for x in cells if x["plmns"] == plmns and x["tac"] is not None), None)
        if tac is None:
            lte = _cells(c)
            tac = _int(c.a(lte[0]).get("tac")) if lte else 1
        amf = bool(c.of("TermPointToAmf", g["cu"]))
        return {"name": str(n), "cid": cid, "pci": pci, "tac": tac if tac is not None else 1, "plmns": plmns, "sco": not amf}

    def _bands(self, c: Ctx, s: dict) -> list[dict]:
        return [b for b in s["nr_bands"] if b["band"] in nr.BAND]

    def intro(self, c, t):
        g = _gnb(c)
        s = _sector(c, t)
        cells = _nr_cells(c)
        rows = [{"label": "gNodeB", "value": f"gNB ID {g['id']} ({g['len']} bits) · PLMN {_plmns_txt([g['plmn']]) if g['plmn'] else '—'} · "
                 f"{len(cells)} NR cell{'s' if len(cells) != 1 else ''}"}]
        on = _carriers_on(c, t)
        rows.append({"label": "This radio", "value": f"{nr.sector_label(s)} · {nr.sector_sub(s)}"})
        rows.append({"label": "On it now", "value": "; ".join(f"{x['kind']} {x['name']}" + (f" at {x['f']:.1f} MHz, {x['bw']:g} MHz" if x["f"] else "")
                                                         for x in on) or "nothing"})
        if s.get("power_mw") is not None:
            used = sum(x["power"] for x in on)
            rows.append({"label": "Power", "value": f"{(_int(s['power_mw']) or 0) / 1000:g} W available, {used / 1000:g} W configured by the carriers on it"})
        xg = _lte_gnb(c, g)
        rows.append({"label": "EN-DC", "value": f"the LTE side knows this gNodeB ({short(xg).split(',')[-1]}): the new cell can be added there too"
                     if xg else "the LTE side does not know this gNodeB: set EN-DC up afterwards with 'Set up EN-DC' if you need it"})
        return rows

    def groups(self, c, t):
        g = _gnb(c)
        out = [{"key": "radio", "title": "Band and carrier", "sub": "Only the bands this radio reports are offered"},
               {"key": "cell", "title": "The NR cell", "sub": "MO name, identity, PLMNs and tracking area"}]
        if [x for x in _nr_cells(c) if x["cu"]]:
            out.append({"key": "rel", "title": "Handover with this gNodeB's other NR cells", "sub": "Relations both ways"})
        if _lte_gnb(c, g):
            out.append({"key": "endc", "title": "EN-DC: the LTE side", "sub": "The anchor cells learn the new NR cell"})
        out.append({"key": "adv", "title": "Carrier and SSB details", "advanced": True})
        return out

    def fields(self, c, t):
        g = _gnb(c)
        s = _sector(c, t)
        d = self._defaults(c, t)
        bands = self._bands(c, s)
        first = next((b["band"] for b in bands if b["support"] == "full"), bands[0]["band"] if bands else None)
        out: list[dict] = []
        bopts = []
        for b in s["nr_bands"]:
            row = nr.BAND.get(b["band"])
            if not row:
                bopts.append(opt(b["band"], f"n{b['band']}", "not in this app's band table", disabled="Band unknown to this app."))
                continue
            sub = f"{row[1]} · DL {row[2]}–{row[3]} MHz" + (f" · UL {row[4]}–{row[5]} MHz" if row[1] == "FDD" else "")
            bopts.append(opt(b["band"], f"n{b['band']}", sub, ("full support", "good") if b["support"] == "full"
                             else (f"{b['support']} support", "warning")))
        out.append(F("band", "NR band", "choice", first, group="radio", options=bopts,
                     help="The radio's own list (nRFqBands). 'partial' means the radio covers only part of the band."))
        lte_tdd = next((x for x in _carriers_on(c, t) if x["kind"] == "LTE" and x["tdd"]), None)
        for b in bands:
            band = b["band"]
            row = nr.BAND[band]
            sh = {"key": "band", "eq": band}
            scs_req = SCS_OF_CLASS[_band_class(band)]
            bws = _bw_options(c, band, scs_req)
            bw0 = min(bws, key=lambda x: abs(x - 20)) if bws else None
            dl0 = _suggest_dl(c, band, bw0 or 20, t)
            rng = nr.arfcn_range(band)
            steps = " or ".join(str(x) for x in nr.raster_steps(band))
            rule = ("a multiple of 6 (model, n41)" if band == 41 else "a multiple of 20 (model)") if rng and rng[1] < 600000 else \
                "even (model)" if rng and rng[1] < 2016667 else "odd (model)"
            out.append(AF(c, QSC, "arfcnDL", f"dl.{band}", "Downlink NR-ARFCN", dl0, group="radio", show_if=sh,
                          min=rng[0] if rng else None, max=rng[1] if rng else None,
                          help=f"n{band} downlink: {rng[0]}–{rng[1]}, raster steps of {steps}, {rule}. Prefilled: a free "
                               f"{bw0 or 20} MHz carrier on this radio ({nr.arfcn_to_mhz(dl0):.2f} MHz)." if dl0 and rng else None))
            if row[1] == "FDD":
                ul0 = nr.fdd_uplink_for(dl0, band) if dl0 else None
                out.append(AF(c, QSC, "arfcnUL", f"ul.{band}", "Uplink NR-ARFCN (optional)", None, group="radio", show_if=sh,
                              required=False, placeholder=f"paired: {ul0}" if ul0 else None,
                              help=f"Empty: the band's duplex distance ({row[2] - row[4]} MHz) below the downlink."))
            scs_opts = []
            for x in nr.scs_options(band):
                scs_opts.append(opt(x, f"{x} kHz", f"{_band_class(band)} cell" if x == scs_req else None,
                                    disabled=None if x == scs_req else
                                    f"The model: subCarrierSpacing 'Must be 15 for Low-Band cells, 30 for Mid-Band cells, and 120 "
                                    f"for High-Band cells'. n{band} is {_band_class(band)}."))
            out.append(F(f"scs.{band}", "Subcarrier spacing", "choice", scs_req, group="radio", show_if=sh, options=scs_opts,
                         doc={"q": QDU, "attr": "subCarrierSpacing"}))
            out.append(F(f"bw.{band}", "Channel bandwidth", "enum", bw0, group="radio", show_if=sh, unit="MHz",
                         options=[{"value": x, "label": f"{x} MHz"} for x in bws], doc={"q": QSC, "attr": "bSChannelBwDL"},
                         help=f"n{band} at {scs_req} kHz (3GPP TS 38.101), as far as the model allows."))
            out.append(AF(c, QDU, "ssbFrequency", f"ssb.{band}", "SSB NR-ARFCN (optional)", None, group="adv", show_if=sh,
                          required=False, placeholder="derived from the carrier",
                          help="Empty: the synchronization-raster point nearest the carrier centre. 0: the node selects it "
                               "(model: 'If set to 0, the system selects an SSB frequency'); the NR frequency and relations "
                               "then wait until it has."))
            if row[1] == "TDD":
                pat, spec, coex = None, None, False
                ssf = _int((lte_tdd or {}).get("a", {}).get("specialSubframePattern"))
                if lte_tdd and _int(lte_tdd["a"].get("subframeAssignment")) == 2 and ssf in LTE_SSF_TO_NR:
                    pat, spec, coex = "TDD_ULDL_PATTERN_01", LTE_SSF_TO_NR[ssf], True
                hint = (f"Aligned with {lte_tdd['name']} on this radio (subframe assignment 2, special subframe {ssf})."
                        if pat else None)
                out += [AF(c, QDU, "tddUlDlPattern", f"tdd.{band}.pattern", "TDD UL/DL pattern",
                           pat or _model_default(c, QDU, "tddUlDlPattern"), group="radio", show_if=sh, help=hint),
                        AF(c, QDU, "tddSpecialSlotPattern", f"tdd.{band}.special", "TDD special slot pattern",
                           spec or _model_default(c, QDU, "tddSpecialSlotPattern"), group="radio", show_if=sh),
                        AF(c, QDU, "nrLteCoexistence", f"tdd.{band}.coexist", "Frame-aligned with LTE TDD (nrLteCoexistence)",
                           coex, group="radio", show_if=sh)]
        on = _carriers_on(c, t)
        hw = _int(s.get("power_mw"))
        used = sum(x["power"] for x in on)
        p0 = _int(_model_default(c, QSC, "configuredMaxTxPower")) or 20000
        if hw is not None:
            p0 = min(p0, hw - used) if hw - used > 0 else min(p0, hw)
        phelp = None
        if hw is not None:
            phelp = (f"{(hw - used) / 1000:g} W of this radio's {hw / 1000:g} W is not configured by another carrier." if hw > used else
                     f"The carriers on this radio already configure {used / 1000:g} W of its {hw / 1000:g} W: lower one of them, or "
                     "this carrier, to stay inside the budget.")
        out.append(AF(c, QSC, "configuredMaxTxPower", "power", "Carrier power", p0, group="radio", power=True, help=phelp,
                      hw_max=hw if hw else None, hw_what="this radio's hardware power (availableHwOutputPower)" if hw else None))
        out.append(AF(c, QSC, "txDirection", "txdir", "Transmit direction", _model_default(c, QSC, "txDirection") or "DL_AND_UL", group="adv"))
        out.append(AF(c, QDU, "ssbPeriodicity", "ssbPer", "SSB periodicity", _model_default(c, QDU, "ssbPeriodicity") or 20, group="adv",
                      help="Low-Band and Mid-Band: 10 or 20 ms; High-Band: 20 ms (model)."))
        # the cell
        out += [AF(c, QDU, "nRCellDUId", "name", "MO name", d["name"], group="cell",
                   help="Used for NRCellDU, NRCellCU and NRSectorCarrier, as the NR wizard does. Prefilled: the first free one."),
                AF(c, QDU, "cellLocalId", "cid", "Cell ID (cellLocalId)", d["cid"], group="cell", max=2 ** (36 - g["len"]) - 1,
                   help=f"Unique in the gNodeB; below {2 ** (36 - g['len'])} with a {g['len']}-bit gNB ID (model). Prefilled: the first free one."),
                AF(c, QDU, "nRPCI", "pci", "PCI", d["pci"], group="cell",
                   help="Prefilled: a PCI no NR cell of this gNodeB or its neighbours uses."),
                AF(c, QDU, "nRTAC", "tac", "TAC", d["tac"], group="cell",
                   help="Prefilled with the TAC the other NR cells with these PLMNs use" if any(x["plmns"] == d["plmns"] for x in _nr_cells(c))
                   else "Prefilled with the LTE cells' TAC."),
                F("plmns", "PLMNs (MCC-MNC, comma separated)", "text", _plmns_txt(d["plmns"]), group="cell",
                  doc={"q": QDU, "attr": "pLMNIdList"}, placeholder="315-010",
                  help="Prefilled with the other NR cells' list (or the gNodeB's PLMN). Keep the MNC's digits (315-010)."),
                AF(c, QDU, "secondaryCellOnly", "sco", "Secondary cell only (EN-DC, no camping)", d["sco"], group="cell",
                   help=("The gNodeB has an AMF (standalone): off by default, so UEs can camp on the cell." if not d["sco"] else
                         "The gNodeB has no AMF: the cell only serves EN-DC (UEs do not camp on it).")
                   + " The model: 'Can only be changed from default value when using Low-Band or Mid-Band.'"),
                AF(c, QDU, "userLabel", "label", "Label (optional)", "", group="cell", required=False),
                F("unlock", "Bring the carrier and the cell into service right away", "bool", True, group="cell",
                  help="Both are created locked and unlocked in a second transaction. Without NR licences the cell stays disabled.")]
        for x in _nr_cells(c):
            if not x["cu"]:
                continue
            out.append(F(f"rel.{x['id']}", f"Both ways with {_cell_title(x)}", "bool", True, group="rel", help=_cell_sub(c, x)))
        xg = _lte_gnb(c, g)
        if xg:
            ext_cells = c.kids(xg, "ExternalGUtranCell")
            anchors = set()
            for ex in ext_cells:
                for src, attr in _referrers(c, ex):
                    if rcls(src) == "GUtranCellRelation":
                        anchors.add(src.split(",GUtranFreqRelation=")[0])
            out.append(F("endc", "Add the cell on the LTE side for EN-DC", "bool", True, group="endc",
                         help=f"Creates ExternalGUtranCell under {short(xg).split(',')[-1]} and an NR relation on each ticked anchor cell."))
            for cell in _cells(c):
                ci = cinfo(c, cell)
                out.append(F(ckey("anchor", cell), f"Anchor {cell_title(ci)}", "bool", (cell in anchors) if anchors else True,
                             group="endc", show_if={"key": "endc", "eq": True},
                             help=("It already anchors this gNodeB's cells. " if cell in anchors else "") +
                             f"{ci['duplex']} · Band {ci['band']} · EARFCN {ci['earfcn']}"))
        return out

    # -- plan
    def _plan(self, c, t, v, p):
        g = _gnb(c)
        s = _sector(c, t)
        if not s:
            p.err("This sector no longer exists.")
            return
        bands = {b["band"]: b for b in self._bands(c, s)}
        band = v.choice("band", set(nr.BAND))
        if band is None:
            return
        prob = nr.sector_problem(s, band) or (None if band in bands else f"{nr.sector_label(s)} does not report n{band}.")
        if prob:
            p.err(prob, "band")
            return
        if bands[band]["support"] != "full":
            p.warn(f"The radio supports n{band} only {bands[band]['support']}ly ({bands[band]['support']} on all): check that its "
                   "frequency range covers the carrier.")
        row = nr.BAND[band]
        fdd = row[1] == "FDD"
        klass = _band_class(band)
        scs = v.int(f"scs.{band}", default=SCS_OF_CLASS[klass])
        if scs is not None and scs != SCS_OF_CLASS[klass]:
            p.err(f"The model: subCarrierSpacing 'Must be 15 for Low-Band cells, 30 for Mid-Band cells, and 120 for High-Band "
                  f"cells'. n{band} is {klass}: {SCS_OF_CLASS[klass]} kHz.", f"scs.{band}")
            return
        bws = _bw_options(c, band, scs)
        bw = v.int(f"bw.{band}")
        dl = v.int(f"dl.{band}", 0, 3279165)
        ul_in = v.int(f"ul.{band}", 0, 3279165, required=False) if fdd else None
        ssb_in = v.int(f"ssb.{band}", 0, 3279165, required=False)
        per = v.int("ssbPer", ranges=[[x, x] for x in (_model_ranges(c, QDU, "ssbPeriodicity") or [5, 10, 20, 40, 80, 160])], default=20)
        power = v.int("power", 0, 10000000)
        txdir = v.choice("txdir", None, default="DL_AND_UL")
        name = v.str("name", maxlen=60)
        cid = v.int("cid", 0, 16383)
        pci = v.int("pci", 0, 1007)
        tac = v.int("tac", 0, 16777215)
        label = v.str("label", required=False, maxlen=128)
        sco = v.bool("sco", True)
        plmns = self._plmns(v, p)
        if None in (bw, dl, per, power, cid, pci, tac) or not name or plmns is None:
            return
        if bw not in bws:
            p.err(f"n{band} at {scs} kHz allows {', '.join(map(str, bws)) or 'no'} MHz here (3GPP TS 38.101 and the model's "
                  "bSChannelBwDL values).", f"bw.{band}")
            return
        # carrier frequency
        pr = nr.arfcn_problem(dl, band) or (f"NR-ARFCN {dl}: " + _arfcn_model_problem(dl, band) + "." if _arfcn_model_problem(dl, band) else None)
        if pr:
            p.err(pr, f"dl.{band}")
            return
        fit = nr.channel_fits(dl, bw, band)
        if fit:
            p.err(fit, f"dl.{band}")
            return
        if fdd:
            ul = ul_in if ul_in is not None else nr.fdd_uplink_for(dl, band)
            if ul_in is None:
                p.derive("Uplink NR-ARFCN", ul, f"Paired with downlink {dl} at n{band}'s duplex distance ({row[2] - row[4]} MHz, "
                         "3GPP TS 38.104).")
            pr = nr.arfcn_problem(ul, band, uplink=True) or (f"NR-ARFCN {ul}: {_arfcn_model_problem(ul, band)}." if _arfcn_model_problem(ul, band) else None)
            if pr:
                p.err(pr, f"ul.{band}" if ul_in is not None else f"dl.{band}")
                return
            fu = nr.arfcn_to_mhz(ul)
            if fu - bw / 2 < row[4] - 1e-6 or fu + bw / 2 > row[5] + 1e-6:
                p.err(f"A {bw} MHz uplink at {fu:.3f} MHz leaves band n{band}'s uplink ({row[4]}–{row[5]} MHz).",
                      f"ul.{band}" if ul_in is not None else f"dl.{band}")
                return
        else:
            ul = dl
            p.derive("Uplink NR-ARFCN", ul, f"n{band} is TDD: uplink and downlink use the same NR-ARFCN.")
        fc = nr.arfcn_to_mhz(dl)
        on = _carriers_on(c, t)
        clash = _overlaps(on, fc, bw)
        if clash:
            p.err(f"The NR carrier ({fc - bw / 2:.1f}–{fc + bw / 2:.1f} MHz) overlaps {', '.join(clash)} on the same radio.", f"dl.{band}")
            return
        # SSB
        ssb, auto = ssb_in, ssb_in == 0
        if ssb is None:
            ssb = suggest_ssb(dl, bw, scs)
            if ssb is None:
                p.err(f"No SSB position fits a {bw} MHz carrier at NR-ARFCN {dl}: give the SSB NR-ARFCN.", f"ssb.{band}")
                return
            p.derive("SSB NR-ARFCN (ssbFrequency)", ssb, f"The sync-raster point (GSCN {gscn(ssb)}) nearest the centre of the {bw} MHz "
                     f"carrier at {fc:.3f} MHz (3GPP TS 38.104 5.4.3).")
        elif not auto:
            if not on_sync_raster(ssb):
                p.err(f"{ssb} is not on the NR synchronization raster (3GPP TS 38.104 5.4.3).", f"ssb.{band}")
                return
            mod = 2 if fc >= 3000 else 3 if scs == 15 else 6
            if (dl - ssb) % mod:
                p.err(f"The model (ssbFrequency): (arfcnDL - ssbFrequency) mod {mod} = 0 for this cell; {dl} - {ssb} is not.", f"ssb.{band}")
                return
            half = 240 * scs / 2000
            if abs(nr.arfcn_to_mhz(ssb) - fc) + half > bw / 2 + 1e-6:
                p.err(f"The SSB ({nr.arfcn_to_mhz(ssb):.3f} MHz, {2 * half:.2f} MHz wide) is not inside the {bw} MHz channel.", f"ssb.{band}")
                return
        if scs not in nr.ssb_scs_options(band):
            p.err(f"n{band} carries its SSB at {' or '.join(map(str, nr.ssb_scs_options(band)))} kHz (3GPP TS 38.101), but the model "
                  f"wants ssbSubCarrierSpacing equal to subCarrierSpacing ({scs} kHz).", f"scs.{band}")
            return
        if klass == "High-Band" and per != 20:
            p.err("The model: 'For High-Band cells, ssbPeriodicity must be 20 ms.'", "ssbPer")
        elif per not in (10, 20) and klass != "High-Band":
            p.err("The model: 'For Low-Band and Mid-Band cells, ssbPeriodicity must be 10 or 20 ms.'", "ssbPer")
        # identity
        if not NAME_RX.fullmatch(name):
            p.err("Letters, digits, '_', '.', '-'.", "name")
        du_dn, cu_dn = f"{g['du']},NRCellDU={name}", f"{g['cu']},NRCellCU={name}"
        for d in (du_dn, cu_dn):
            if d in c.mos:
                p.err(f"{short(d)} already exists: choose another MO name.", "name")
        r = Rel(c, p, "main")
        sc_dn = r.free_id(g["du"], "NRSectorCarrier", name)
        if rid(sc_dn) != name:
            p.derive("NRSectorCarrier name", rid(sc_dn), f"NRSectorCarrier={name} already exists.")
        cells = _nr_cells(c)
        if cid >= 2 ** (36 - g["len"]):
            p.err(f"The model: 'cellLocalId < 2^(36 - gNBIdLength)'. With a {g['len']}-bit gNB ID the cell ID is at most "
                  f"{2 ** (36 - g['len']) - 1}.", "cid")
        other = next((x for x in cells if x["cid"] == cid), None)
        if other:
            p.err(f"cellLocalId {cid} is used by {_cell_title(other)}. The model: 'Must be unique in gNodeB.'", "cid")
        if sco is False and klass == "High-Band":
            p.err("The model (secondaryCellOnly): 'Can only be changed from default value when using Low-Band or Mid-Band.'", "sco")
        if not sco and not c.of("TermPointToAmf", g["cu"]):
            p.warn("The cell lets UEs camp (secondaryCellOnly off) but the gNodeB has no AMF (TermPointToAmf): add one for standalone.")
        self._plmn_rules(c, p, plmns, tac, cells)
        # TDD
        tdd_attrs: dict[str, Any] = {}
        if not fdd:
            pat = v.choice(f"tdd.{band}.pattern", None, default=_model_default(c, QDU, "tddUlDlPattern"))
            spec = v.choice(f"tdd.{band}.special", None, default=_model_default(c, QDU, "tddSpecialSlotPattern"))
            coex = v.bool(f"tdd.{band}.coexist", False)
            if pat in TDD_PAIRS and spec and spec[-2:] not in TDD_PAIRS[pat]:
                p.err(f"The model (tddUlDlPattern): {pat} allows special slot pattern "
                      f"{', '.join('TDD_SPECIAL_SLOT_PATTERN_' + x for x in TDD_PAIRS[pat])}.", f"tdd.{band}.special")
            if coex and not ((pat == "TDD_ULDL_PATTERN_01" and spec and spec[-2:] in ("01", "03", "04", "05"))
                             or (pat == "TDD_ULDL_PATTERN_04" and spec and spec.endswith("03"))):
                p.err("The model (nrLteCoexistence): 'Can be true if ... tddUlDlPattern is TDD_ULDL_PATTERN_01 and tddSpecialSlotPattern "
                      "is 01, 03, 04 or 05, or TDD_ULDL_PATTERN_04 with 03. Must be false otherwise.'", f"tdd.{band}.coexist")
            lt = next((x for x in on if x["kind"] == "LTE" and x["tdd"]), None)
            if lt and not coex:
                p.warn(f"{lt['name']} (LTE TDD) shares this radio: NR TDD must be frame-aligned with it (UL/DL pattern 01 with the special "
                       f"slot matching its special subframe {lt['a'].get('specialSubframePattern')}, nrLteCoexistence on), or the two "
                       "interfere.", "danger")
            tdd_attrs = {"tddUlDlPattern": pat, "tddSpecialSlotPattern": spec, "nrLteCoexistence": coex}
        if p.errors:
            return
        # power and mixed mode
        if s.get("power_mw") is not None:
            used = sum(x["power"] for x in on)
            hw = _int(s["power_mw"]) or 0
            if used + power > hw:
                p.warn(f"Power budget: the carriers on this radio would configure {(used + power) / 1000:g} W, more than the "
                       f"{hw / 1000:g} W it has (availableHwOutputPower). Lower the carrier power or the others'.", "danger")
        _need_mixed_mode(c, p, t, [x for x in on if x["kind"] == "LTE"])
        if s.get("state") not in (None, "ENABLED"):
            p.warn(f"{short(t)} is {s['state']}: the carrier comes up only once the radio is enabled.")
        # MOs
        p.phase("main", "Create the carrier, the cell, its NR frequency and relations")
        r.create(sc_dn, {"arfcnDL": dl, "arfcnUL": ul, "bSChannelBwDL": bw, "bSChannelBwUL": bw, "configuredMaxTxPower": power,
                         "txDirection": txdir, "sectorEquipmentFunctionRef": t, "administrativeState": "LOCKED"},
                 f"NR sector carrier {rid(sc_dn)} (n{band}, NR-ARFCN {dl}/{ul}, {bw} MHz)")
        du_attrs = {"administrativeState": "LOCKED", "cellLocalId": cid, "nRPCI": pci, "nRTAC": tac,
                    "pLMNIdList": [{"mcc": a, "mnc": b} for a, b in plmns], "nRSectorCarrierRef": [sc_dn],
                    "ssbFrequency": 0 if auto else ssb, "subCarrierSpacing": scs, "ssbSubCarrierSpacing": scs, "ssbPeriodicity": per,
                    "secondaryCellOnly": sco, **tdd_attrs, "userLabel": label}
        r.create(du_dn, du_attrs, f"NR cell {name} (DU): PCI {pci}, cellLocalId {cid}, TAC {tac}")
        freq = None
        if auto:
            p.warn("The node selects the SSB (ssbFrequency 0): the NR frequency, the relations and the LTE side are not created, "
                   "because they must match the SSB it picks (ssbFrequencyAutoSelected). Add them once the cell is up.")
        else:
            freq = self._freq(c, p, r, g, ssb, scs, per)
        r.create(cu_dn, {"cellLocalId": cid, "nRFrequencyRef": freq, "userLabel": label}, f"NR cell {name} (CU-CP)")
        if freq:
            self._relations(c, v, p, r, g, cu_dn, freq, cells)
            if _lte_gnb(c, g) and v.bool("endc", True):
                self._endc(c, v, p, r, g, cid, pci, tac, plmns, ssb, scs, band, per)
        # into service
        if v.bool("unlock", True):
            p.phase("services", f"Unlock NR sector carrier {rid(sc_dn)} and NR cell {name} (into service)", role="services")
            p.set(sc_dn, {"administrativeState": "UNLOCKED"}, {"administrativeState": "LOCKED"}, label=f"NR sector carrier {rid(sc_dn)}", phase="services")
            p.set(du_dn, {"administrativeState": "UNLOCKED"}, {"administrativeState": "LOCKED"}, label=f"NR cell {name} (DU)", phase="services")
            _drop_verify(p, sc_dn, "administrativeState")
            _drop_verify(p, du_dn, "administrativeState")
            _hide_followup_sets(p)
            p.note("The carrier and the cell are created locked (the model sets their radio attributes only while locked) and "
                   "unlocked in a second transaction. Without NR licences on the node the cell stays disabled.")
        p.summary = (f"Add NR cell {name} on {nr.sector_label(s)}: n{band} {'FDD' if fdd else 'TDD'}, NR-ARFCN {dl}"
                     + (f"/{ul}" if fdd else "") + f", {bw} MHz, {scs} kHz, PCI {pci}, cellLocalId {cid}, TAC {tac}"
                     + (f", SSB {ssb}" if not auto else ", SSB selected by the node") + ".")

    def _plmns(self, v: Vals, p: Plan) -> list[tuple[str, str]] | None:
        raw = v.str("plmns")
        if raw is None:
            return None
        out = []
        for part in [x for x in re.split(r"[,;\s]+", raw) if x]:
            m = re.fullmatch(r"(\d{3})[-/](\d{2,3})", part)
            if not m:
                p.err(f"'{part}' is not MCC-MNC (like 315-010 or 001-01).", "plmns")
                return None
            if not re.fullmatch(r"[02345679][0-9][0-9]", m[1]):
                p.err(f"MCC {m[1]}: the model allows [02345679][0-9][0-9] (no 1 or 8 first).", "plmns")
                return None
            if (m[1], m[2]) in out:
                p.err(f"{part} is given twice.", "plmns")
                return None
            out.append((m[1], m[2]))
        if not out:
            p.err("Give at least one PLMN.", "plmns")
            return None
        if len(out) > 12:
            p.err("The model: at most 12 PLMNs in pLMNIdList.", "plmns")
            return None
        return out

    def _plmn_rules(self, c: Ctx, p: Plan, plmns: list[tuple[str, str]], tac: int, cells: list[dict]) -> None:
        mine = set(plmns)
        nested = [x for x in cells if x["plmns"] and set(x["plmns"]) != mine and (set(x["plmns"]) < mine or mine < set(x["plmns"]))]
        if nested:
            p.err(f"{', '.join(_cell_title(x) + ' has ' + _plmns_txt(x['plmns']) for x in nested)}: the model says 'Use of subset and "
                  "superset of pLMNIdList is not allowed across all instances of NRCellDU MO'. Use the same list or one without "
                  "common PLMNs.", "plmns")
        for x in cells:
            if not x["plmns"]:
                continue
            theirs = set(x["plmns"])
            if theirs == mine and x["plmns"] != plmns:
                p.err(f"{_cell_title(x)} lists the same PLMNs in another order ({_plmns_txt(x['plmns'])}). The model: 'Order of "
                      "pLMNId inside pLMNIdList must be the same when reused in other instances of NRCellDU MO'.", "plmns")
            elif theirs == mine and x["tac"] is not None and x["tac"] != tac:
                p.warn(f"{_cell_title(x)} uses TAC {x['tac']} with the same PLMNs. The model (nRTAC): 'Specific pLMNIdList can only be "
                       "associated with unique nRTAC while different pLMNIdList can be associated with the same nRTAC.'", "danger")
        allp = {pp for x in cells for pp in x["plmns"]} | mine
        if len(allp) > 12:
            p.err(f"The NR cells would serve {len(allp)} PLMNs. The model: 'Maximum number of unique pLMNIds in pLMNIdList across all "
                  "instances of NRCellDU MO and AdditionalPLMNInfo MO is 12.'", "plmns")

    def _freq(self, c: Ctx, p: Plan, r: Rel, g: dict, ssb: int, scs: int, per: int) -> str | None:
        net = g["net"]
        for f in r.kids(net, "NRFrequency") if r.exists(net) else []:
            a = r.attrs(f)
            if _int(a.get("arfcnValueNRDl")) == ssb and _int(a.get("smtcScs")) == scs:
                p.note(f"The NR frequency {ssb} ({scs} kHz) exists as {short(f)}: reused.")
                return f
        if not r.exists(net):
            r.create(net, {}, "NR network (holds the NR frequencies and neighbours)")
            p.derive("NRNetwork=1", "new", "The NR frequencies live under it; the CU-CP has none yet (model: 'When created by the "
                     "system, the RDN of this MO is NRNetwork=1').")
        if not r.room(net, "NRFrequency", f"NR frequency {ssb}"):
            return None
        dflt = tuple(_int(_model_default(c, QFREQ, k)) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
        sp = dflt[0] if dflt[0] and dflt[0] % per == 0 else per
        smtc = (sp, dflt[1] or 0, dflt[2] or 5)
        simple = c.a(net).get("simpleNRFreqSmtc") in (True, "true")
        want = f"{ssb}-{scs}" if simple else f"{ssb}-{scs}-{smtc[0]}-{smtc[1]}-{smtc[2]}"
        dn = f"{net},NRFrequency={want}"
        if r.exists(dn):
            p.err(f"{short(dn)} exists with other values (arfcnValueNRDl {r.attrs(dn).get('arfcnValueNRDl')}, smtcScs "
                  f"{r.attrs(dn).get('smtcScs')}): the model says they 'Must match nRFrequencyId'. Fix it first.")
            return None
        attrs = {"arfcnValueNRDl": ssb, "smtcScs": scs}
        if not simple:
            attrs.update(smtcPeriodicity=smtc[0], smtcOffset=smtc[1], smtcDuration=smtc[2])
        r.create(dn, attrs, f"NR frequency {ssb} ({nr.arfcn_to_mhz(ssb):.2f} MHz, SSB {scs} kHz)")
        p.derive(f"NRFrequency={want}", f"arfcnValueNRDl {ssb}, smtcScs {scs}" + ("" if simple else f", SMTC {smtc[0]}/{smtc[1]}/{smtc[2]} ms"),
                 ("NRNetwork=1 has simpleNRFreqSmtc on, so the name is <SSB>-<SCS> as the NR wizard writes it." if simple else
                  "The model: 'The RDN of this MO is NRFrequency=arfcnValueNRDl-smtcScs-smtcPeriodicity-smtcOffset-smtcDuration' "
                  "(the short <SSB>-<SCS> form only when NRNetwork::simpleNRFreqSmtc is true, which it is not here). SMTC: the "
                  f"model defaults, with the period a multiple of the cell's {per} ms SSB period."))
        return dn

    def _freq_rel(self, c: Ctx, p: Plan, r: Rel, cu: str, freq: str) -> str | None:
        for fr in r.kids(cu, "NRFreqRelation"):
            if r.attrs(fr).get("nRFrequencyRef") == freq:
                return fr
        if not r.room(cu, "NRFreqRelation", f"a relation to {short(freq).split(',')[-1]}"):
            return None
        dflt = _int(_model_default(c, QFREL, "cellReselectionPriority"))
        dflt = 7 if dflt is None else dflt
        eut_d = _int(_model_default(c, "GNBCUCP:EUtranFreqRelation", "cellReselectionPriority"))
        used = {(_int(r.attrs(x).get("cellReselectionPriority")) if r.attrs(x).get("cellReselectionPriority") is not None else eut_d)
                for x in r.kids(cu, "EUtranFreqRelation")} - {None}
        prio = dflt if dflt not in used else next((x for x in range(7, -1, -1) if x not in used), dflt)
        dn = r.free_id(cu, "NRFreqRelation", rid(freq))
        attrs: dict[str, Any] = {"nRFrequencyRef": freq}
        if prio != dflt:
            attrs["cellReselectionPriority"] = prio
            p.derive(f"{short(dn).split(',')[-2]} → {rid(freq)}: cellReselectionPriority", prio,
                     f"The model default {dflt} is used by an E-UTRA frequency relation of this cell (model: 'The cellReselectionPriority "
                     "must be unique between NRFreqRelations and EUtranFreqRelations under the same NRCellCU').")
        r.create(dn, attrs, f"NR frequency relation {short(cu).split(',')[-1]} → {rid(freq)}")
        return dn

    def _relations(self, c: Ctx, v: Vals, p: Plan, r: Rel, g: dict, cu_dn: str, freq: str, cells: list[dict]) -> None:
        own = self._freq_rel(c, p, r, cu_dn, freq)
        if own:
            p.derive(f"{short(own).split(',')[-1]}", "the cell's own frequency", "A relation to its own NR frequency, used for "
                     "intra-frequency mobility (SIB2) and needed by its intra-frequency cell relations.")
        n = 0
        for x in cells:
            if not x["cu"] or not v.bool(f"rel.{x['id']}", True):
                continue
            if parent(x["cu"]) != g["cu"]:
                continue
            if not x["freq"]:
                p.warn(f"{_cell_title(x)} has no NR frequency (NRCellCU.nRFrequencyRef): no relations with it.")
                continue
            fr_new = self._freq_rel(c, p, r, cu_dn, x["freq"])
            fr_old = self._freq_rel(c, p, r, x["cu"], freq)
            if fr_new and not any(r.attrs(d).get("nRCellRef") == x["cu"] for d in r.kids(cu_dn, "NRCellRelation")):
                r.create(r.free_id(cu_dn, "NRCellRelation", rid(x["cu"])), {"nRCellRef": x["cu"], "nRFreqRelationRef": fr_new},
                         f"NR relation {rid(cu_dn)} → {_cell_title(x)}")
            if fr_old and r.room(x["cu"], "NRCellRelation", f"a relation to NR cell {rid(cu_dn)}"):
                r.create(r.free_id(x["cu"], "NRCellRelation", rid(cu_dn)), {"nRCellRef": cu_dn, "nRFreqRelationRef": fr_old},
                         f"NR relation {_cell_title(x)} → {rid(cu_dn)}")
            n += 1
        if n:
            p.note(f"Relations both ways with {n} NR cell{'s' if n != 1 else ''}: handover is allowed (model default isHoAllowed true). "
                   "Relations to other gNodeBs' cells are not added here.")

    def _endc(self, c: Ctx, v: Vals, p: Plan, r: Rel, g: dict, cid: int, pci: int, tac: int, plmns: list, ssb: int, scs: int,
              band: int, per: int) -> None:
        xg = _lte_gnb(c, g)
        anchors = [d for d in _cells(c) if v.bool(ckey("anchor", d), True)]
        need_feature(c, p, "endc", "EN-DC to the new NR cell", required=False)
        gnet = parent(xg)
        qs = "Lrat:GUtranSyncSignalFrequency"
        sf = next((d for d in r.kids(gnet, "GUtranSyncSignalFrequency")
                   if _int(r.attrs(d).get("arfcn")) == ssb and _int(r.attrs(d).get("smtcScs")) == scs), None)
        if sf:
            p.note(f"The LTE side already has the NR SSB frequency {ssb} as {short(sf)}: reused.")
        else:
            if not r.room(gnet, "GUtranSyncSignalFrequency", f"NR-ARFCN {ssb}"):
                return
            (sp, so, sd), why = smtc_for(c, per, 0, 1)
            dflt = tuple(_model_default(c, qs, k) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
            want = f"{ssb}-{scs}" if (sp, so, sd) == dflt else f"{ssb}-{scs}-{sp}-{so}-{sd}"
            sf = r.free_id(gnet, "GUtranSyncSignalFrequency", want)
            r.create(sf, {"arfcn": ssb, "band": band, "smtcScs": scs, "smtcPeriodicity": sp, "smtcOffset": so, "smtcDuration": sd},
                     f"LTE side: NR SSB frequency {ssb} (n{band}, {scs} kHz)")
            p.derive(f"GUtranSyncSignalFrequency={rid(sf)}", f"arfcn {ssb}, band n{band}, SCS {scs} kHz, SMTC {sp}/{so}/{sd}",
                     "Named <arfcn>-<scs> with the model's default SMTC, as the NR wizard and 'Set up EN-DC' do (the model: the "
                     f"values 'Must match GUtranSyncSignalFrequencyId'). SMTC: {why}.")
        g_len = _int(c.a(xg).get("gNodeBIdLength")) or g["len"]
        if cid > 2 ** (36 - g_len) - 1:
            p.err(f"The LTE model: 'localCellId =< (2^(36-ExternalGNodeBFunction::gNodeBIdLength))-1' ({2 ** (36 - g_len) - 1}).", "cid")
            return
        ex = next((d for d in r.kids(xg, "ExternalGUtranCell") if _int(r.attrs(d).get("localCellId")) == cid), None)
        if ex:
            p.err(f"The LTE side already has an NR cell with localCellId {cid} ({short(ex)}): remove it first or use another cell ID.", "cid")
            return
        ex = r.free_id(xg, "ExternalGUtranCell", f"{g['id']}-{cid}")
        lte_plmns = [_plmn_lte(x) for x in plmns]
        r.create(ex, {"localCellId": cid, "physicalLayerCellIdGroup": pci // 3, "physicalLayerSubCellId": pci % 3,
                      "gUtranSyncSignalFrequencyRef": sf, "nRTAC": tac, "plmnIdList": lte_plmns},
                 f"LTE side: NR cell {cid} of gNB {g['id']} (PCI {pci})")
        others = [d for d in c.of("ExternalGUtranCell") if parent(d) != xg and _int(c.a(d).get("localCellId")) == cid]
        if others:
            p.warn(f"localCellId {cid} is also used by {short(others[0])}: the LTE model says it 'Must be unique in RBS'.")
        for dn in anchors:
            ci = cinfo(c, dn)
            fr = next((d for d in r.kids(dn, "GUtranFreqRelation") if r.attrs(d).get("gUtranSyncSignalFrequencyRef") == sf), None)
            if not fr:
                if not r.room(dn, "GUtranFreqRelation", "the NR frequency relation"):
                    continue
                prio, why = _nr_prio(c, r, dn)
                fr = r.free_id(dn, "GUtranFreqRelation", rid(sf))
                attrs: dict[str, Any] = {"gUtranSyncSignalFrequencyRef": sf}
                if prio != _int(_model_default(c, "Lrat:GUtranFreqRelation", "cellReselectionPriority")):
                    attrs["cellReselectionPriority"] = prio
                r.create(fr, attrs, f"LTE side: NR frequency relation {ci['name']} → SSB {ssb}")
                p.derive(f"{ci['name']} → NR {ssb}: cellReselectionPriority", prio, f"Idle-mode priority of NR on this cell: {why}.")
            if r.room(fr, "GUtranCellRelation", f"NR cell {cid}"):
                r.create(r.free_id(fr, "GUtranCellRelation", f"{g['id']}-{cid}"), {"neighborCellRef": ex},
                         f"LTE side: NR relation {ci['name']} → gNB {g['id']} cell {cid}")
        if not anchors:
            p.warn("No LTE anchor cell is ticked: the LTE side knows the NR cell but no LTE cell adds it for EN-DC.")


# ======================================================================= 2) move an NR carrier to another radio
@register
class NrCarrierMove(RanTask):
    id = "nr-carrier-move"
    title = "Move an NR carrier to another radio"
    category = CAT
    purpose = ("Point an NR sector carrier at another sector (radio): the target radio must support the carrier's band; the "
               "cell and the carrier are locked while it is applied.")
    disruption = "service"
    target_label = "Which NR sector carrier?"
    keywords = "nr carrier move sector radio rehome re-home sectorequipmentfunctionref nrsectorcarrier antenna"

    def applicable(self, c):
        return None if c.of("NRSectorCarrier") else "No NR sector carriers (NRSectorCarrier) are configured."

    def _info(self, c: Ctx, sc: str) -> dict:
        a = c.a(sc)
        dl, ul = _int(a.get("arfcnDL")), _int(a.get("arfcnUL"))
        sef = a.get("sectorEquipmentFunctionRef")
        band = _band_of(c, dl, sef)
        cells = [x for x in c.of("NRCellDU") if sc in _refs(c.a(x).get("nRSectorCarrierRef"))]
        return {"a": a, "dl": dl, "ul": ul, "sef": sef, "band": band, "cells": cells, "bw": _int(a.get("bSChannelBwDL")) or 0,
                "power": _int(a.get("configuredMaxTxPower"))}

    def targets(self, c):
        out = []
        for sc in c.of("NRSectorCarrier"):
            x = self._info(c, sc)
            s = _sector(c, x["sef"])
            out.append(opt(sc, f"NRSectorCarrier={rid(sc)}" + (f" · n{x['band']}" if x["band"] else ""),
                           f"NR-ARFCN {x['dl']} · {x['bw']} MHz · on {nr.sector_label(s) if s else short(x['sef']) or 'no sector'}"
                           + (f" · used by {', '.join('NRCellDU=' + rid(d) for d in x['cells'])}" if x["cells"] else " · no cell uses it"),
                           _state(x["a"].get("administrativeState"), x["a"].get("operationalState"))))
        return out

    def live(self, c, t):
        return [t] + self._info(c, t)["cells"]

    def intro(self, c, t):
        x = self._info(c, t)
        s = _sector(c, x["sef"])
        return [{"label": "Carrier", "value": f"n{x['band']} · NR-ARFCN {x['dl']}/{x['ul']} · {x['bw']} MHz · "
                 f"{(x['power'] or 0) / 1000:g} W"},
                {"label": "Now on", "value": f"{nr.sector_label(s)} · {nr.sector_sub(s)}" if s else short(x["sef"]) or "no sector"},
                {"label": "Used by", "value": ", ".join(f"NRCellDU={rid(d)}" for d in x["cells"]) or "no cell"}]

    def fields(self, c, t):
        x = self._info(c, t)
        opts = [_sector_opt(c, s, x["band"], current=s["dn"] == x["sef"]) for s in _sectors(c)]
        free = next((o["value"] for o in opts if not o.get("disabled")), None)
        return [F("sef", "Move it to", "choice", free, options=opts, doc={"q": QSC, "attr": "sectorEquipmentFunctionRef"},
                  help=f"Sectors whose radio does not report n{x['band']} cannot be chosen."),
                AF(c, QSC, "configuredMaxTxPower", "power", "Carrier power on the new radio", x["power"], current=x["power"], power=True,
                   help="Radios differ in output power: check it fits the new one.")]

    def _plan(self, c, t, v, p):
        x = self._info(c, t)
        fits = [s for s in _sectors(c) if s["dn"] != x["sef"] and not nr.sector_problem(s, x["band"])]
        if not fits and not v.v.get("sef"):
            p.err(f"No other sector has a radio that supports n{x['band']}: "
                  + "; ".join(f"{nr.sector_label(s)} reports {', '.join('n' + str(b['band']) for b in s['nr_bands']) or 'no NR band'}"
                              for s in _sectors(c) if s["dn"] != x["sef"]) + ".", "sef")
            return
        sef = v.choice("sef", {s["dn"] for s in _sectors(c)})
        power = v.int("power", 0, 10000000)
        if sef and sef == x["sef"]:
            p.err("The carrier is already on this sector: pick another one.", "sef")
            return
        if not sef or power is None:
            return
        s = _sector(c, sef)
        band = x["band"]
        if band is None:
            p.err(f"NR-ARFCN {x['dl']} is in no NR band this app knows: the target radio cannot be checked.")
            return
        prob = nr.sector_problem(s, band)
        if prob:
            p.err(prob, "sef")
            return
        sup = next(b for b in s["nr_bands"] if b["band"] == band)
        if sup["support"] != "full":
            p.warn(f"The new radio supports n{band} only {sup['support']}ly: check that its frequency range covers "
                   f"{nr.arfcn_to_mhz(x['dl']):.2f} MHz ± {x['bw'] / 2:g} MHz.")
        on = _carriers_on(c, sef, skip=t)
        clash = _overlaps(on, nr.arfcn_to_mhz(x["dl"]), x["bw"])
        if clash:
            p.err(f"The carrier overlaps {', '.join(clash)} on the new radio.", "sef")
            return
        for k in ("rfBranchRxRef", "rfBranchTxRef"):
            if _refs(x["a"].get(k)):
                p.err(f"{short(t)}.{k} names RF branches of the old radio ({_fmt(x['a'].get(k))}): clear it first; this task moves "
                      "the carrier by its sector only.")
        if p.errors:
            return
        hw = _int(s.get("power_mw"))
        if hw is not None and sum(y["power"] for y in on) + power > hw:
            p.warn(f"Power budget: the carriers on the new radio would configure {(sum(y['power'] for y in on) + power) / 1000:g} W, "
                   f"more than its {hw / 1000:g} W (availableHwOutputPower).", "danger")
        _need_mixed_mode(c, p, sef, [y for y in on if y["kind"] == "LTE"])
        cur = c.read(t)
        if p.set(t, {"sectorEquipmentFunctionRef": sef, "configuredMaxTxPower": power}, cur, label=f"NR sector carrier {rid(t)}"):
            for cell in x["cells"]:
                p.lock(cell, f"NRCellDU={rid(cell)}", "The NR cell must be locked before its carrier.")
            p.lock(t, f"NRSectorCarrier={rid(t)}", "The model: sectorEquipmentFunctionRef 'Value can only be changed if "
                   "administrativeState is LOCKED.' (takes effect at the next unlock)")
        old = _sector(c, x["sef"])
        p.summary = (f"NRSectorCarrier={rid(t)} (n{band}, NR-ARFCN {x['dl']}) moves from {nr.sector_label(old) if old else short(x['sef'])} "
                     f"to {nr.sector_label(s)}" + (f", {power / 1000:g} W" if power != x["power"] else "") + ".")
        if x["cells"]:
            p.warn(f"{', '.join('NRCellDU=' + rid(d) for d in x['cells'])} is out of service while locked (seconds) and then "
                   "transmits from the new radio's antenna: coverage changes with it.")
        p.note("The cell keeps its identity (PCI, cell ID, NR frequency), so relations and the LTE side of EN-DC stay valid.")


# ======================================================================= 3) local addresses for F1 / NG / X2 / Xn
class _Ep:
    """The gNodeB's transport endpoints: SCTP endpoints per interface and the user-plane LocalIpEndpoints."""

    def __init__(self, c: Ctx, g: dict):
        self.sctp: dict[str, list[tuple[str, str, str]]] = {}    # SctpEndpoint -> [(side, iface, via)]
        self.lips: list[dict] = []
        for side, fns in (("DU", g["dus"]), ("CUCP", g["cus"])):
            for fn in fns:
                for lse in c.of("LocalSctpEndpoint", fn):
                    se = c.a(lse).get("sctpEndpointRef")
                    if se:
                        self.sctp.setdefault(se, []).append((side, str(c.a(lse).get("interfaceUsed") or "?"), lse))
                for (sd, attr), iface in DEPRECATED_SCTP.items():
                    se = c.a(fn).get(attr)
                    if sd == side and se and not any(i == iface and sd2 == side for sd2, i, _ in self.sctp.get(se, [])):
                        self.sctp.setdefault(se, []).append((side, iface, f"{fn}.{attr}"))
        for side, fns in (("DU", g["dus"]), ("CUUP", g["ups"])):
            for fn in fns:
                for lie in c.of("LocalIpEndpoint", fn):
                    a = c.a(lie)
                    self.lips.append({"dn": lie, "side": side, "addr": (_refs(a.get("addressRef")) or [None])[0],
                                      "ifs": [str(x) for x in a.get("interfaceList") or []], "er": parent(lie)})

    def label(self, se: str) -> str:
        return ", ".join(dict.fromkeys(IF_LABEL.get((s, i), f"{i} ({s})") for s, i, _ in self.sctp.get(se, [])))


@register
class NrAddresses(RanTask):
    id = "nr-addresses"
    title = "Choose the gNodeB's local addresses (F1, NG, X2, Xn)"
    category = CAT
    purpose = ("Pick which of the node's IP addresses carries the gNodeB's F1, NG, X2 and Xn signalling (SCTP endpoints) and its "
               "user plane (GTP-U, LocalIpEndpoint).")
    disruption = "service"
    keywords = "nr gnodeb f1 ng x2 xn local address sctp sctpendpoint localipaddress localipendpoint addressref user plane gtp"

    def applicable(self, c):
        g = _gnb(c)
        if not g:
            return "This node has no gNodeB (GNBDUFunction / GNBCUCPFunction / GNBCUUPFunction)."
        ep = _Ep(c, g)
        if not ep.sctp and not ep.lips:
            return "The gNodeB has no SCTP endpoints or user-plane endpoints (EndpointResource) yet."
        return None if c.of("AddressIPv4") else "No IPv4 addresses are configured."

    def live(self, c, t):
        g = _gnb(c)
        ep = _Ep(c, g)
        xg = _lte_gnb(c, g)
        return ([OAM_AP] + list(ep.sctp) + [x["dn"] for x in ep.lips] + c.of("TermPointToGNBCUCP")
                + (c.kids(xg, "TermPointToGNB") if xg else []))

    def _users(self, c: Ctx, ep: _Ep) -> dict[str, list[str]]:
        """Address -> who uses it: LTE and management as the node reports them, the gNodeB's interfaces in one tag."""
        out: dict[str, list[str]] = {}
        nr_on: dict[str, list[str]] = {}
        short_if = {"F1": "F1", "NG": "NG", "X2": "X2", "XN": "Xn"}
        for a in c.of("AddressIPv4"):
            out[a] = [u for u in c.users(a) if not u.startswith("NR ")]
        for se, uses in ep.sctp.items():
            for adr in _refs(c.a(se).get("localIpAddress")):
                nr_on.setdefault(adr, []).extend(short_if.get(i, i) for _, i, _ in uses)
        for adr, names in nr_on.items():
            out.setdefault(adr, []).append("NR " + ", ".join(dict.fromkeys(names)))
        for adr in dict.fromkeys(x["addr"] for x in ep.lips if x["addr"]):
            out.setdefault(adr, []).append("NR user plane")
        return out

    def _opts(self, c: Ctx, users: dict[str, list[str]]) -> list[dict]:
        out = []
        mg = c.mgmt()
        for dn in c.of("AddressIPv4"):
            ch = c.chain(dn)
            i = _iface(ch.get("address"))
            tags = list(dict.fromkeys(users.get(dn, []))) + (["This manager connects here"] if i and str(i.ip) == mg["host"] else [])
            dhcp = c.a(dn).get("configurationMode") == "DHCP"
            out.append(opt(dn, ch.get("address") or f"AddressIPv4={rid(dn)} (no address)", c.chain_label(ch), c.port_state(ch.get("eth")),
                           tags or None, disabled="The model (SctpEndpoint.localIpAddress): 'Cannot refer to AddressIPv4 MO with "
                           "configurationMode DHCP.'" if dhcp else None))
        return out

    def intro(self, c, t):
        g = _gnb(c)
        ep = _Ep(c, g)
        rows = []
        for se in ep.sctp:
            adr = (_refs(c.a(se).get("localIpAddress")) or [None])[0]
            ch = c.chain(adr) if adr in c.mos else {}
            rows.append({"label": ep.label(se), "value": f"{ch.get('address') or '—'} · SCTP {rid(se)} port {c.a(se).get('portNumber')}"
                         + (f" · {c.chain_label(ch)}" if ch else "")})
        for x in ep.lips:
            ch = c.chain(x["addr"]) if x["addr"] in c.mos else {}
            rows.append({"label": f"User plane {'/'.join(x['ifs'])} ({'DU' if x['side'] == 'DU' else 'CU-UP'})",
                         "value": f"{ch.get('address') or '—'}" + (f" · {c.chain_label(ch)}" if ch else "")})
        return rows

    def groups(self, c, t):
        return [{"key": "cp", "title": "Control plane (SCTP local address)", "sub": "One field per SCTP endpoint the gNodeB uses"},
                {"key": "up", "title": "User plane (GTP-U local address)", "sub": "LocalIpEndpoint.addressRef; takes effect at node restart"}]

    def fields(self, c, t):
        g = _gnb(c)
        ep = _Ep(c, g)
        opts = self._opts(c, self._users(c, ep))
        out = []
        for se in ep.sctp:
            cur = (_refs(c.a(se).get("localIpAddress")) or [None])[0]
            out.append(F(f"sctp.{rid(se)}", f"{ep.label(se)} · SCTP {rid(se)} port {c.a(se).get('portNumber')}", "choice", cur,
                         options=opts, group="cp", doc={"q": "RtnSctp:SctpEndpoint", "attr": "localIpAddress"}))
        for x in ep.lips:
            out.append(F(f"lip.{x['side']}.{rid(x['dn'])}", f"{'/'.join(x['ifs'])} user plane ({'DU' if x['side'] == 'DU' else 'CU-UP'})",
                         "choice", x["addr"], options=opts, group="up",
                         doc={"q": "GNBDU:LocalIpEndpoint" if x["side"] == "DU" else "GNBCUUP:LocalIpEndpoint", "attr": "addressRef"}))
        return out

    def _plan(self, c, t, v, p):
        g = _gnb(c)
        ep = _Ep(c, g)
        allowed = set(c.of("AddressIPv4"))
        dhcp = {d for d in allowed if c.a(d).get("configurationMode") == "DHCP"}

        def pick(key: str, cur: str | None) -> str | None:
            x = v.choice(key, allowed)
            if x in dhcp and x != cur:
                p.err("The model (SctpEndpoint.localIpAddress): 'Cannot refer to AddressIPv4 MO with configurationMode DHCP.' "
                      "Give the address a fixed value first.", key)
                return None
            return x
        want: dict[str, str] = {}
        for se in ep.sctp:
            x = pick(f"sctp.{rid(se)}", (_refs(c.a(se).get("localIpAddress")) or [None])[0])
            if x:
                want[se] = x
        lip_want: dict[str, str] = {}
        for x in ep.lips:
            y = pick(f"lip.{x['side']}.{rid(x['dn'])}", x["addr"])
            if y:
                lip_want[x["dn"]] = y
        if p.errors:
            return
        ip_of = {d: (str(_iface(c.a(d).get("address")).ip) if _iface(c.a(d).get("address")) else None) for d in c.of("AddressIPv4")}
        mg = c.mgmt()
        # every SCTP endpoint's (address, port) once the plan has run
        bound: dict[tuple[str, Any], list[str]] = {}
        for se in c.of("SctpEndpoint"):
            adr = want.get(se) or (_refs(c.a(se).get("localIpAddress")) or [None])[0]
            bound.setdefault((adr, c.a(se).get("portNumber")), []).append(se)
        moved = []
        for se, adr in want.items():
            cur = c.read(se)
            port = cur.get("portNumber")
            twins = [x for x in bound.get((adr, port), []) if x != se]
            if twins:
                p.err(f"Port {port} on {ip_of.get(adr)} is already bound by {', '.join(short(x) for x in twins)}: SCTP {rid(se)} cannot "
                      "use the same address and port. Pick another address (or change the port first).", f"sctp.{rid(se)}")
                continue
            if not p.set(se, {"localIpAddress": [adr]}, cur, label=f"SCTP endpoint {rid(se)}: {ep.label(se)}"):
                continue
            moved.append(se)
            others = [s for s, _ in _referrers(c, se) if not any(s == fn or s.startswith(fn + ",") for fn in g["dus"] + g["cus"] + g["ups"])]
            if others:
                p.warn(f"SCTP {rid(se)} is also used by {', '.join(short(o) for o in others)} (not NR): that traffic moves to "
                       f"{ip_of.get(adr)} too.", "danger")
            if adr == mg.get("addr"):
                p.note(f"{ep.label(se)} shares the management address {ip_of.get(adr)} (OAM): only the SCTP endpoint moves, the "
                       "address itself is not changed, so this manager keeps its connection.")
            st = c.port_state(c.chain(adr).get("eth"))
            if st[1] == "critical":
                p.warn(f"{ip_of.get(adr)} is on a port with no link ({st[0]}): {ep.label(se)} cannot come up there.", "danger")
            ifaces = {i for _, i, _ in ep.sctp[se]}
            new_ip = ip_of.get(adr)
            if "F1" in ifaces and any(sd == "CUCP" for sd, i, _ in ep.sctp[se] if i == "F1"):
                for tp in c.of("TermPointToGNBCUCP"):
                    ta = c.read(tp)
                    if new_ip and ta.get("ipv4Address") != new_ip and p.set(tp, {"ipv4Address": new_ip}, ta, label="F1 link of the DU to the CU-CP"):
                        p.lock(tp, f"F1 link {rid(tp)} (TermPointToGNBCUCP)", "The model: ipv4Address 'Takes effect: Next MO unlock', "
                               "so the DU's F1 link is locked and unlocked around the change.")
                        p.derive("TermPointToGNBCUCP ipv4Address", new_ip, "The DU connects to the CU-CP's F1 address, which moves.")
            if "X2" in ifaces:
                xg = _lte_gnb(c, g)
                for tp in (c.kids(xg, "TermPointToGNB") if xg else []):
                    ta = c.read(tp)
                    if new_ip and ta.get("ipAddress") not in (None, "", "0.0.0.0", new_ip):
                        if p.set(tp, {"ipAddress": new_ip}, ta, label="LTE side: EN-DC X2 link to this gNodeB"):
                            p.lock(tp, f"EN-DC X2 link {rid(xg)}", "The LTE model: TermPointToGNB.ipAddress — 'To set this attribute, "
                                   "administrativeState must be LOCKED.'")
                            p.derive("TermPointToGNB ipAddress", new_ip, "The eNodeB on this node reaches the gNodeB's X2 at its new address.")
            if "NG" in ifaces:
                p.note(f"NG: the AMF must accept the gNodeB from {new_ip} (its gNodeB list and any firewall).")
            if "XN" in ifaces:
                p.note(f"Xn: neighbour gNodeBs reach this one at {new_ip} from now on: update their TermPointToGNodeB.")
        seen: dict[str, dict[str, str]] = {}
        for x in ep.lips:
            adr = lip_want.get(x["dn"]) or x["addr"]
            other = seen.setdefault(x["er"], {}).get(adr)
            if other:
                p.err(f"The model (LocalIpEndpoint.addressRef): 'Must be unique among LocalIpEndpoint MO instances under "
                      f"EndpointResource' — {short(other)} already uses {ip_of.get(adr)}.", f"lip.{x['side']}.{rid(x['dn'])}")
            seen[x["er"]][adr] = x["dn"]
        lip_moved = []
        for x in ep.lips:
            adr = lip_want.get(x["dn"])
            if adr and p.set(x["dn"], {"addressRef": [adr]}, c.read(x["dn"]), label=f"User plane {'/'.join(x['ifs'])} "
                             f"({'DU' if x['side'] == 'DU' else 'CU-UP'})"):
                lip_moved.append(x)
        if moved:
            p.warn("The links on the moved SCTP endpoints are set up again from the new address: the NR cells lose service for a "
                   "few seconds (F1 and NG), EN-DC and Xn mobility pause.")
        if lip_moved:
            p.warn("The model: LocalIpEndpoint.addressRef 'Takes effect: Node restart'. This task does not restart the node.", "danger")
        parts = [f"{ep.label(se)} on {ip_of.get(want[se])}" for se in moved]
        parts += [f"user plane {'/'.join(x['ifs'])} on {ip_of.get(lip_want[x['dn']])}" for x in lip_moved]
        p.summary = "; ".join(parts) + "." if parts else ""


# ======================================================================= 4) remove an NR cell
@register
class NrCellRemove(RanTask):
    id = "nr-cell-remove"
    title = "Remove an NR cell"
    category = CAT
    purpose = ("Delete an NR cell cleanly: lock it, delete every relation that points at it (other NR cells, the LTE side of "
               "EN-DC), then the cell, its carrier and its NR frequency when nothing else uses them.")
    disruption = "service"
    target_label = "Which NR cell?"
    keywords = "nr cell remove delete 5g nrcelldu nrcellcu nrsectorcarrier nrfrequency relation decommission"

    def applicable(self, c):
        return None if c.of("NRCellDU") or c.of("NRCellCU") else "This node has no NR cells."

    def targets(self, c):
        return [opt(x["du"] or x["cu"], _cell_title(x), _cell_sub(c, x), _state(x["admin"], x["oper"]) if x["du"] else ("CU-CP side only", "neutral"))
                for x in _nr_cells(c)]

    def _cell(self, c: Ctx, t: str) -> dict:
        return next(x for x in _nr_cells(c) if t in (x["du"], x["cu"]))

    def live(self, c, t):
        x = self._cell(c, t)
        return [d for d in (x["du"], x["cu"], x["sc"]) if d]

    def fields(self, c, t):
        return [F("tidy", "Also remove frequency relations and SSB frequencies that only served this cell", "bool", True,
                  help="Only when no other cell (own, neighbour or LTE side) is on that frequency afterwards: relations to a frequency no "
                       "cell transmits on serve nothing.")]

    def _plan(self, c, t, v, p):
        x = self._cell(c, t)
        g = _gnb(c)
        tidy = v.bool("tidy", True)
        rm = Removal(c, p, [("lte", "Remove the cell from the LTE side of EN-DC"), ("rels", "Delete the relations to and from the cell"),
                            ("cells", "Delete the cell and its carrier"), ("freq", "Delete the NR frequency nothing uses any more")])
        # LTE side: the ExternalGUtranCell for this cell and the relations to it
        xg = _lte_gnb(c, g)
        ext = [d for d in (c.kids(xg, "ExternalGUtranCell") if xg else []) if _int(c.a(d).get("localCellId")) == x["cid"]]
        _lte_cell_refs(c, rm, ext, tidy)
        # NR: relations of other cells that point at it, the cell's own relations
        if x["cu"]:
            for src, attr in _referrers(c, x["cu"]):
                if rcls(src) == "NRCellRelation" and attr == "nRCellRef":
                    rm.add(src, "rels", subtree=False)
            for k in c.kids(x["cu"]):
                rm.add(k, "rels")
            rm.add(x["cu"], "cells", f"NR cell {x['id']} (CU-CP)")
        if x["du"]:
            rm.add(x["du"], "cells", f"NR cell {x['id']} (DU)")
        sc_kept = None
        if x["sc"]:
            users = [s for s, attr in _referrers(c, x["sc"]) if not rm.gone(s)]
            if users:
                sc_kept = f"{short(x['sc'])} stays: {', '.join(short(u) for u in users)} also uses it."
            elif c.a(x["sc"]).get("txPowerPersistentLock") in (True, "true"):
                sc_kept = (f"{short(x['sc'])} stays: txPowerPersistentLock is set, and the model says the carrier then 'cannot be "
                           "deleted'.")
            else:
                rm.add(x["sc"], "cells", f"NR sector carrier {rid(x['sc'])}")
        if sc_kept:
            p.note(sc_kept)
        # its NR frequency, if nothing else uses it (tidy: also other cells' relations that only served it)
        f = x["freq"]
        if f and f in c.mos:
            refs = [s for s, _ in _referrers(c, f) if not rm.gone(s)]
            cells_on = [s for s in refs if rcls(s) in ("NRCellCU", "ExternalNRCellCU")]
            if tidy and not cells_on:
                for fr in [s for s in refs if rcls(s) == "NRFreqRelation"]:
                    if all(rm.gone(cr) for cr in c.kids(fr, "NRCellRelation")) and not any(
                            not rm.gone(s2) for s2, _ in _referrers(c, fr)):
                        rm.add(fr, "rels")
                refs = [s for s, _ in _referrers(c, f) if not rm.gone(s)]
            if not refs:
                rm.add(f, "freq")
            else:
                p.note(f"{short(f)} stays: {', '.join(short(s).split(',')[-1] for s in refs[:4])}"
                       + (f" and {len(refs) - 4} more" if len(refs) > 4 else "") + " still use it.")
        # lock first (the model: NRCellDU 'The MO must be locked before deletion'; NRCellCU only once the DU cell is locked)
        if x["du"]:
            _prep_lock(c, p, x["du"], f"NR cell {x['id']} (DU)")
        if x["sc"] and rm.has(x["sc"]):
            _prep_lock(c, p, x["sc"], f"NR sector carrier {rid(x['sc'])}")
        rm.settle()
        _external_problems(p, rm)
        if p.errors:
            return
        n = rm.emit()
        left = [y for y in _nr_cells(c) if y["id"] != x["id"]]
        nrel = sum(1 for d in rm.at if rcls(d) == "NRCellRelation")
        lrel = sum(1 for d in rm.at if rcls(d) == "GUtranCellRelation")
        p.summary = (f"Remove {_cell_title(x)}" + (f" (n{x['band']}, PCI {x['pci']})" if x["band"] else "")
                     + f": {_n(n, 'MO')} deleted" + (", among them " + " and ".join(x for x in (nrel and _n(nrel, "NR relation"),
                     lrel and _n(lrel, "LTE-side relation")) if x) if nrel or lrel else "") + ".")
        p.warn("The cell stops serving UEs as soon as it is locked; handovers to it stop.", "danger" if x["admin"] == "UNLOCKED" else "warn")
        if not left:
            p.note("The gNodeB has no NR cell left afterwards (its functions and links stay).")
        if xg and ext:
            p.note(f"The LTE side keeps {short(xg).split(',')[-1]} and its X2 link for the gNodeB's other cells.")
        p.note("Every MO is deleted as its own change, relations before the cell and the cell before its carrier and frequency, so "
               "undo can re-create each one with the attributes it had.")


# ======================================================================= 5) remove the whole gNodeB
@register
class GnbRemove(RanTask):
    id = "gnb-remove"
    title = "Remove the gNodeB"
    category = CAT
    purpose = ("Delete this node's whole gNodeB: its cells, carriers, relations and neighbours, the DU, CU-CP and CU-UP functions "
               "with their endpoints, the SCTP endpoints only NR used and the LTE side of EN-DC for it.")
    disruption = "service"
    keywords = "gnodeb gnb remove delete nr 5g decommission gnbdufunction gnbcucpfunction gnbcuupfunction"

    def applicable(self, c):
        return None if _gnb(c) else "This node has no gNodeB (GNBDUFunction / GNBCUCPFunction / GNBCUUPFunction)."

    def _word(self, g: dict) -> str:
        return f"REMOVE gNB {g['id']}" if g["id"] is not None else "REMOVE gNodeB"

    def live(self, c, t):
        g = _gnb(c)
        return g["dus"] + g["cus"] + g["ups"] + c.of("NRCellDU") + c.of("NRSectorCarrier")

    def intro(self, c, t):
        g = _gnb(c)
        cells = _nr_cells(c)
        xg = _lte_gnb(c, g)
        nb = c.of("ExternalGNBCUCPFunction")
        ne = c.of("ExternalENodeBFunction", g["cu"]) if g["cu"] else []
        rows = [{"label": "gNodeB", "value": f"gNB ID {g['id']} ({g['len']} bits) · "
                 + ", ".join(short(x) for x in g["dus"] + g["cus"] + g["ups"])},
                {"label": "NR cells", "value": "; ".join(f"{_cell_title(x)}: {_cell_sub(c, x)}" for x in cells) or "none"},
                {"label": "Neighbours", "value": f"{len(nb)} gNodeB{'s' if len(nb) != 1 else ''} over Xn, {len(ne)} eNodeB"
                 f"{'s' if len(ne) != 1 else ''} (NR to LTE)"},
                {"label": "LTE side of EN-DC", "value": f"{short(xg).split(',')[-1]} with {_n(len(c.kids(xg, 'ExternalGUtranCell')), 'NR cell')}"
                 if xg else "none (this node's eNodeB does not know the gNodeB)"}]
        return rows

    def fields(self, c, t):
        g = _gnb(c)
        w = self._word(g)
        return [F("tidy", "Also remove LTE-side SSB frequencies and frequency relations only this gNodeB's cells used", "bool", True,
                  help="Kept when another gNodeB's cell is on the same SSB frequency."),
                F("transport", "Also delete the SCTP endpoints (Transport) only the gNodeB used", "bool", True,
                  help="Addresses, routers and SCTP profiles stay."),
                F("confirm", f"Type {w} to confirm", "text", "", placeholder=w,
                  help="Everything of the gNodeB is deleted. Undo can re-create it from this run's journal.")]

    def _plan(self, c, t, v, p):
        g = _gnb(c)
        w = self._word(g)
        typed = " ".join(str(v.v.get("confirm") or "").split())
        if typed.lower() != w.lower():
            p.err(f"Type {w} to confirm the removal.", "confirm")
        tidy, transport = v.bool("tidy", True), v.bool("transport", True)
        rm = Removal(c, p, [("lte", "Remove the gNodeB from the LTE side of EN-DC"),
                            ("rels", "Delete the NR cells' relations"),
                            ("nbrs", "Delete the neighbours (other gNodeBs, eNodeBs) and their cells"),
                            ("cells", "Delete the NR cells and their carriers"),
                            ("freq", "Delete the NR frequencies"),
                            ("funcs", "Delete the DU, CU-CP and CU-UP functions with their endpoints and links"),
                            ("transport", "Delete the SCTP endpoints only the gNodeB used")])
        fns = g["dus"] + g["cus"] + g["ups"]
        # LTE side
        xg = _lte_gnb(c, g)
        if xg:
            _lte_cell_refs(c, rm, c.kids(xg, "ExternalGUtranCell"), tidy)
            rm.add(xg, "lte", f"LTE side: gNodeB {rid(xg)} (EN-DC)")
        # the functions' subtrees, phase by class
        by_class = {"NRCellRelation": "rels", "NRFreqRelation": "rels", "EUtranCellRelation": "rels", "EUtranFreqRelation": "rels",
                    "McpcPSCellProfile": "rels", "ExternalGNBCUCPFunction": "nbrs", "ExternalNRCellCU": "nbrs",
                    "ExternalBroadcastPLMNInfo": "nbrs", "TermPointToGNodeB": "nbrs", "ExternalENodeBFunction": "nbrs",
                    "ExternalEUtranCell": "nbrs", "TermPointToENodeB": "nbrs", "EUtranFrequency": "nbrs",
                    "NRCellCU": "cells", "NRCellDU": "cells", "AdditionalPLMNInfo": "cells", "NRSectorCarrier": "cells",
                    "CommonBeamforming": "cells", "PowerBackoff": "cells", "NRFrequency": "freq"}
        for fn in fns:
            for d in [fn] + _desc(c, fn):
                if d != fn and not _can_delete(c, d):
                    continue
                rm.add(d, by_class.get(rcls(d), "funcs"), subtree=False)
        persistent = [sc for sc in c.of("NRSectorCarrier") if c.a(sc).get("txPowerPersistentLock") in (True, "true")]
        for sc in persistent:
            p.err(f"{short(sc)} has txPowerPersistentLock set: the model says the carrier then 'cannot be deleted' (until a node "
                  "re-integration), so the gNodeB cannot be removed.")
        # transport: SCTP endpoints only the gNodeB refers to
        ep = _Ep(c, g)
        kept_sctp = []
        for se in ep.sctp:
            users = [s for s, _ in _referrers(c, se) if not rm.gone(s)]
            if users:
                kept_sctp.append(f"{short(se)} (also used by {', '.join(short(u) for u in users)})")
            elif transport:
                rm.add(se, "transport", f"SCTP endpoint {rid(se)}: {ep.label(se)}")
        # lock what carries traffic first
        for d in c.of("NRCellDU"):
            _prep_lock(c, p, d, f"NR cell {rid(d)} (DU)")
        for d in c.of("NRSectorCarrier"):
            _prep_lock(c, p, d, f"NR sector carrier {rid(d)}")
        for fn in fns:
            for cls in ("TermPointToGNBCUCP", "TermPointToAmf", "TermPointToGNodeB", "TermPointToENodeB"):
                for d in c.of(cls, fn):
                    _prep_lock(c, p, d, f"{cls} {short(parent(d)).split(',')[-1]}/{rid(d)}")
        for tp in (c.kids(xg, "TermPointToGNB") if xg else []):
            _prep_lock(c, p, tp, f"LTE side: EN-DC X2 link {rid(xg)}")
        rm.settle()
        _external_problems(p, rm)
        if p.errors:
            return
        n = rm.emit()
        cells = _nr_cells(c)
        p.summary = (f"Remove gNB {g['id']}: {len(cells)} NR cell{'s' if len(cells) != 1 else ''}, "
                     f"{sum(1 for d in rm.at if rcls(d) == 'NRSectorCarrier')} carriers, "
                     f"{sum(1 for d in rm.at if rcls(d) in ('NRCellRelation', 'EUtranCellRelation'))} relations, "
                     f"{sum(1 for d in rm.at if rcls(d) in ('ExternalGNBCUCPFunction', 'ExternalENodeBFunction'))} neighbours, "
                     f"the {', '.join(rcls(f) for f in fns)}"
                     + (f", {sum(1 for d in rm.at if rcls(d) == 'SctpEndpoint')} SCTP endpoints" if transport else "")
                     + (", and the LTE side of EN-DC" if xg else "") + f": {n} MOs.")
        p.warn("Every NR cell stops serving UEs, EN-DC to this gNodeB stops, and its AMF, Xn and X2 links go down.", "danger")
        feats = [feature_state(c, "endc")] + [feature_state(c, d) for d in _mixed_mode_features(c)]
        feats += [feature_state(c, d) for d in c.of("FeatureState") if re.search(r"\bNR\b|5G", c.a(d).get("description") or "")
                  and d not in {f["dn"] for f in feats}]
        listed = "; ".join(f"{f['name']} ({f['keyId']}): {f['text']}" for f in feats if f["present"])
        p.note("Licences and features are left as they are; this task deactivates none" + (f" ({listed})." if listed else "."))
        if xg:
            p.note("The anchor cells' EN-DC settings (endcAllowedPlmnList, upper layer indication) are left as they are.")
        if kept_sctp:
            p.note("SCTP endpoints that stay: " + "; ".join(kept_sctp) + ".")
        nr_addrs = sorted({x["addr"] for x in ep.lips if x["addr"]} | {a for se in ep.sctp for a in _refs(c.a(se).get("localIpAddress"))})
        if nr_addrs:
            p.note("The IP addresses the gNodeB used stay: " + ", ".join(str(c.a(a).get("address") or short(a)) for a in nr_addrs) + ".")
        sysc = sorted({rcls(d) for fn in fns for d in _desc(c, fn) if not _can_delete(c, d)})
        if sysc:
            p.note("System-created MOs go with their parent and come back with it on undo, with default settings: "
                   + ", ".join(sysc) + ".")
        p.note("Every MO is deleted as its own change, in phases the node accepts one after the other (relations, neighbours, "
               "cells, frequencies, functions, transport), so undo re-creates the whole gNodeB with the attributes it had.")
