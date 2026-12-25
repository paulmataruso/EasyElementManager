"""Radio network tasks: carrier aggregation, EN-DC, X2 neighbours and modulation (QAM).

These tasks register themselves into ``tasks.TASKS`` (tasks.py imports this module at its end) and follow the same
patterns as every other task: a server-driven form typed from the node's model, a plan of phases built from the MO
index and live reads, and real runs / rehearsals through ``tasks.start_run`` (backup first, journaled, verified,
undoable). Every MO and attribute used here exists in the node's own model (Lrat, GNBDU, GNBCUCP, RcsLM); the reasons
shown on the review step quote the model's description where a default is not obvious.

How Ericsson models what other vendors call an "adjacent eNodeB / gNodeB":

* ``EUtraNetwork=1`` holds one ``ExternalENodeBFunction`` per neighbour eNodeB (eNB ID + PLMN) with a
  ``TermPointToENB`` (the X2 link, ``ipAddress``) and the neighbour's cells (``ExternalEUtranCellFDD/TDD``, each
  pointing at an ``EUtranFrequency``).
* Handover itself is a per-cell relation: ``EUtranCellFDD/TDD`` -> ``EUtranFreqRelation`` (to the neighbour's
  frequency) -> ``EUtranCellRelation`` (``neighborCellRef`` to the external or local cell, ``isHoAllowed``).
* The same relation carries ``sCellCandidate``: carrier aggregation between this node's own cells is the same chain
  with local cells as neighbours.
* EN-DC uses the NR flavour of the same pattern under ``GUtraNetwork``: ``GUtranSyncSignalFrequency`` (the NR SSB
  frequency), ``ExternalGNodeBFunction`` + ``TermPointToGNB`` (X2 to the gNodeB), ``ExternalGUtranCell``, and per anchor
  cell ``GUtranFreqRelation`` -> ``GUtranCellRelation``, plus the cell's ``endcAllowedPlmnList``.
"""
from __future__ import annotations

import ipaddress
import re
from typing import Any

from .tasks import (ENB, FEAT, LTE_BANDS, ME, AF, F, Ctx, Plan, Task, Vals, _cells, _fmt, _iface, _ip, _pci, _refs, _same,
                    _summary, feature_dn, feature_line, feature_state, lte_band, need_feature, opt, parent, rcls, register,
                    rid, short)

CAT = "Neighbours, CA and EN-DC"
EUNET = f"{ENB},EUtraNetwork=1"
NB_SLOTS = 6      # neighbour cells the X2 neighbour form offers (one card each, the next appears when one is filled)
NR_SLOTS = 4      # NR cells of an external gNodeB
OTHER_RAT_RELS = ("UtranFreqRelation", "UtranTDDFreqRelation", "GeranFreqGroupRelation", "GUtranFreqRelation",
                  "Cdma2000FreqBandRelation", "Cdma20001xRttBandRelation")

CC_FEATURE = {3: "ca_3cc", 4: "ca_4cc", 5: "ca_5cc", 6: "ca_6cc", 7: "ca_7cc"}

# NR bands (3GPP TS 38.104 table 5.2-1; FR1 + the common FR2 bands): (band, duplex, DL MHz low, high, UL low, high)
NR_BANDS: list[tuple] = [
    (1, "FDD", 2110, 2170, 1920, 1980), (2, "FDD", 1930, 1990, 1850, 1910), (3, "FDD", 1805, 1880, 1710, 1785),
    (5, "FDD", 869, 894, 824, 849), (7, "FDD", 2620, 2690, 2500, 2570), (8, "FDD", 925, 960, 880, 915),
    (12, "FDD", 729, 746, 699, 716), (14, "FDD", 758, 768, 788, 798), (20, "FDD", 791, 821, 832, 862),
    (25, "FDD", 1930, 1995, 1850, 1915), (26, "FDD", 859, 894, 814, 849), (28, "FDD", 758, 803, 703, 748),
    (30, "FDD", 2350, 2360, 2305, 2315), (66, "FDD", 2110, 2200, 1710, 1780), (70, "FDD", 1995, 2020, 1695, 1710),
    (71, "FDD", 617, 652, 663, 698), (34, "TDD", 2010, 2025, None, None), (38, "TDD", 2570, 2620, None, None),
    (39, "TDD", 1880, 1920, None, None), (40, "TDD", 2300, 2400, None, None), (41, "TDD", 2496, 2690, None, None),
    (48, "TDD", 3550, 3700, None, None), (50, "TDD", 1432, 1517, None, None), (77, "TDD", 3300, 4200, None, None),
    (78, "TDD", 3300, 3800, None, None), (79, "TDD", 4400, 5000, None, None), (257, "TDD", 26500, 29500, None, None),
    (258, "TDD", 24250, 27500, None, None), (260, "TDD", 37000, 40000, None, None), (261, "TDD", 27500, 28350, None, None),
]


# ======================================================================= small helpers
def _int(x: Any) -> int | None:
    try:
        return int(str(x).strip())
    except (TypeError, ValueError):
        return None


def _model_default(c: Ctx, q: str, attr: str) -> Any:
    d = (c.attr_def(q, attr).get("type") or {}).get("default")
    n = _int(d)
    return n if n is not None and str(n) == str(d) else d


def _desc(c: Ctx, q: str, attr: str, n: int = 260) -> str:
    return _summary(c.attr_def(q, attr).get("description"), n)


def _cls_max(c: Ctx, parent_dn: str, cls: str) -> int | None:
    pq = c.q(parent_dn) if parent_dn in c.mos else c.node.codec.class_of(parent_dn)
    for r in c.mom.child_classes(pq):
        if r["name"] == cls:
            return r.get("max")
    return None


def plmn_txt(p: Any) -> str:
    if not isinstance(p, dict):
        return "—"
    try:
        return f"{int(p['mcc']):03d}-{int(p['mnc']):0{int(p.get('mncLength') or len(str(p['mnc'])) or 2)}d}"
    except (KeyError, TypeError, ValueError):
        return f"{p.get('mcc')}-{p.get('mnc')}"


def plmn_compact(p: dict) -> str:
    """MCC and MNC run together with the MNC's digits (315-010 -> 315010): used in MO names."""
    return plmn_txt(p).replace("-", "")


def parse_plmn(v: Vals, key: str) -> dict | None:
    raw = v.str(key)
    if raw is None:
        return None
    m = re.fullmatch(r"\s*(\d{3})\s*[-/ ]\s*(\d{2,3})\s*", raw)
    if not m:
        v.p.err("MCC-MNC, like 315-010 (a 3-digit MNC) or 001-01.", key)
        return None
    return {"mcc": int(m[1]), "mnc": int(m[2]), "mncLength": len(m[2])}


def enb_ident(c: Ctx) -> tuple[dict, int | None]:
    a = c.a(ENB)
    return a.get("eNodeBPlmnId") or {}, _int(a.get("eNBId"))


def lte_duplex(earfcn: int) -> str | None:
    b = lte_band(earfcn)
    if not b:
        return None
    return "TDD" if LTE_BANDS[b[0]][3] is None else "FDD"


def nr_mhz(n: int) -> float:
    if n < 600000:
        return n * 0.005
    if n < 2016667:
        return 3000 + (n - 600000) * 0.015
    return 24250.08 + (n - 2016667) * 0.06


def nr_bands_at(arfcn: int, bw: float = 0) -> list[tuple]:
    f, h = nr_mhz(arfcn), bw / 2
    return [b for b in NR_BANDS if f - h >= b[2] - 1e-6 and f + h <= b[3] + 1e-6]


def nr_band(n: int) -> tuple | None:
    return next((b for b in NR_BANDS if b[0] == n), None)


def nr_class(b: tuple) -> str:
    return "High-Band" if b[0] >= 257 else "Low-Band" if b[1] == "FDD" else "Mid-Band"


SCS_OF_CLASS = {"Low-Band": 15, "Mid-Band": 30, "High-Band": 120}


def suggest_ssb(arfcn: int, bw: float, scs: int) -> int | None:
    """The SSB position on the synchronization raster (TS 38.104 5.4.3) nearest the carrier centre, inside the channel."""
    fc = nr_mhz(arfcn)
    room = bw / 2 - (240 * scs) / 2000 - 0.5
    if room < 0:
        return None
    best = None
    if 3000 <= fc < 24250:
        n0 = round((fc - 3000) / 1.44)
        for k in range(-60, 61):
            n = n0 + k
            d = abs(3000 + 1.44 * n - fc)
            a = 600000 + 96 * n
            if n >= 0 and d <= room and (arfcn - a) % 2 == 0 and (best is None or d < best[1]):
                best = (a, d)
    elif fc < 3000:
        mod = 3 if scs == 15 else 6
        n0 = round(fc / 1.2)
        for k in range(-40, 41):
            for m in (3, 1, 5):
                n = n0 + k
                d = abs(n * 1.2 + m * 0.05 - fc)
                a = 240 * n + 10 * m
                if n >= 1 and d <= room and (arfcn - a) % mod == 0 and (best is None or d < best[1]):
                    best = (a, d)
    else:
        n0 = round((fc - 24250.08) / 17.28)
        for k in range(-20, 21):
            n = n0 + k
            d = abs(24250.08 + 17.28 * n - fc)
            a = 2016667 + 288 * n
            if n >= 0 and d <= room and (best is None or d < best[1]):
                best = (a, d)
    return best[0] if best else None


def on_sync_raster(ssb: int) -> bool:
    f = nr_mhz(ssb)
    if f < 3000:
        return ssb % 10 == 0 and (ssb // 10) % 24 in (1, 3, 5)
    if f < 24250:
        return (ssb - 600000) % 96 == 0
    return (ssb - 2016667) % 288 == 0


def gscn(ssb: int) -> int | None:
    f = nr_mhz(ssb)
    if f < 3000:
        n, m = divmod(ssb // 10, 24)
        return 3 * n + (m - 3) // 2 if m in (1, 3, 5) else None
    if f < 24250:
        return 7499 + (ssb - 600000) // 96
    return 22256 + (ssb - 2016667) // 288


# ======================================================================= LTE cells
def cinfo(c: Ctx, dn: str, live: bool = False) -> dict:
    a = c.read(dn) if live else c.a(dn)
    fdd = rcls(dn) == "EUtranCellFDD"
    ear = _int(a.get("earfcndl") if fdd else a.get("earfcn"))
    b = lte_band(ear) if ear is not None else None
    bw = a.get("dlChannelBandwidth") if fdd else a.get("channelBandwidth")
    return {"dn": dn, "name": f"{rcls(dn)}={rid(dn)}", "fdd": fdd, "duplex": "FDD" if fdd else "TDD", "earfcn": ear,
            "band": a.get("freqBand") or (b[0] if b else None), "mhz": b[1] if b else None, "bw": bw,
            "pci": _pci(a), "tac": a.get("tac"), "cellId": _int(a.get("cellId")), "admin": a.get("administrativeState"),
            "oper": a.get("operationalState"), "label": a.get("userLabel"), "a": a}


def cell_title(ci: dict) -> str:
    return ci["name"] + (f" ({ci['label']})" if ci.get("label") else "")


def cell_sub(ci: dict) -> str:
    bw = f" · {int(ci['bw']) / 1000:g} MHz" if _int(ci.get("bw")) else ""
    st = f"{str(ci['admin'] or '').lower()}, {str(ci['oper'] or '').lower()}"
    return f"{ci['duplex']} · Band {ci['band']} · EARFCN {ci['earfcn']}{bw} · PCI {ci['pci']} · {st}"


def ckey(prefix: str, dn: str) -> str:
    return f"{prefix}.{rcls(dn)}={rid(dn)}"


def cell_route(c: Ctx, sctp: str | None, ip: str) -> tuple[str | None, str | None]:
    """(path text, problem) from the local SCTP endpoint's address to a peer address."""
    if not sctp or sctp not in c.mos:
        return None, "ENodeBFunction has no SCTP endpoint for X2 (sctpRef): the X2 link cannot come up."
    local = (_refs(c.a(sctp).get("localIpAddress")) or [None])[0]
    if not local or local not in c.mos:
        return None, f"{short(sctp)} has no local IPv4 address: the X2 link cannot come up."
    ch = c.chain(local)
    i = _iface(ch.get("address"))
    peer = _ip(ip)
    where = f"from {i.ip if i else ch.get('address')} (SCTP {rid(sctp)} port {c.a(sctp).get('portNumber')}, {c.chain_label(ch)})"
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
    return where, (f"Router {ch['routerId']} (which carries the X2 control plane) has no route to {ip}: the X2 link "
                   "cannot come up. Add a route (Tasks: Add a static route) or a default gateway first.")


# ======================================================================= frequencies and relations
class Rel:
    """Creates frequencies and relations a plan needs, reusing what exists (or what the plan already creates)."""

    def __init__(self, c: Ctx, p: Plan, phase: str = "main"):
        self.c, self.p, self.phase = c, p, phase
        self.new: dict[str, dict] = {}

    def exists(self, dn: str) -> bool:
        return dn in self.c.mos or dn in self.new

    def attrs(self, dn: str) -> dict:
        return self.new[dn] if dn in self.new else self.c.a(dn)

    def kids(self, par: str, cls: str) -> list[str]:
        return self.c.kids(par, cls) + [d for d in self.new if parent(d) == par and rcls(d) == cls]

    def free_id(self, par: str, cls: str, want: str) -> str:
        dn, n = f"{par},{cls}={want}", 2
        while self.exists(dn):
            dn, n = f"{par},{cls}={want}_{n}", n + 1
        return dn

    def room(self, par: str, cls: str, what: str) -> bool:
        mx = _cls_max(self.c, par, cls)
        if mx is not None and len(self.kids(par, cls)) >= mx:
            self.p.err(f"{short(par)} already has the most {cls} the model allows ({mx}): {what} cannot be added.")
            return False
        return True

    def create(self, dn: str, attrs: dict, label: str) -> str:
        if dn not in self.new:
            self.p.create(dn, attrs, label=label, phase=self.phase)
            self.new[dn] = dict(attrs)
        return dn

    # -- LTE
    def freq(self, earfcn: int) -> str | None:
        for d in self.kids(EUNET, "EUtranFrequency"):
            if str(self.attrs(d).get("arfcnValueEUtranDl")) == str(earfcn):
                return d
        dn = f"{EUNET},EUtranFrequency={earfcn}"
        if self.exists(dn):
            self.p.err(f"EUtranFrequency={earfcn} exists but has arfcnValueEUtranDl {self.attrs(dn).get('arfcnValueEUtranDl')}: "
                       "fix it first (the model requires the RDN to match the EARFCN).")
            return None
        if not self.room(EUNET, "EUtranFrequency", f"EARFCN {earfcn}"):
            return None
        b = lte_band(earfcn)
        self.create(dn, {"arfcnValueEUtranDl": earfcn}, f"LTE frequency EARFCN {earfcn}" + (f" (Band {b[0]}, {b[1]} MHz)" if b else ""))
        self.p.derive(f"EUtranFrequency={earfcn}", "new, named after its EARFCN",
                      "The model: 'RDN must match attribute arfcnValueEUtranDl. If it does not match, automatic creation of MO "
                      "can fail, leading to X2 link setup failure with neighbor eNB.'")
        return dn

    def eutra_prio(self, cell: str) -> tuple[int, str]:
        q = "Lrat:EUtranFreqRelation"
        default = _int(_model_default(self.c, q, "cellReselectionPriority"))
        default = 7 if default is None else default
        own_ear = cinfo(self.c, cell)["earfcn"]
        own = None
        for fr in self.kids(cell, "EUtranFreqRelation"):
            f = self.attrs(fr).get("eutranFrequencyRef")
            if f and str(self.attrs(f).get("arfcnValueEUtranDl")) == str(own_ear):
                own = _int(self.attrs(fr).get("cellReselectionPriority"))
        other = {_int(self.attrs(r).get("cellReselectionPriority")) for k in OTHER_RAT_RELS for r in self.kids(cell, k)} - {None}
        cand, why = (own, f"the same priority as {rcls(cell)}={rid(cell)}'s own frequency ({own})") if own is not None and own >= 0 \
            else (default, f"the model default ({default})")
        if cand in other:
            free = [x for x in range(7, -1, -1) if x not in other]
            cand = free[0] if free else cand
            why += f", moved to {cand} because another RAT already uses it (model: 'equal priorities between RATs are not supported')"
        return cand, why

    def freq_rel(self, cell: str, freq_dn: str, earfcn: int) -> str | None:
        for d in self.kids(cell, "EUtranFreqRelation"):
            if self.attrs(d).get("eutranFrequencyRef") == freq_dn:
                return d
        if not self.room(cell, "EUtranFreqRelation", f"a relation to EARFCN {earfcn}"):
            return None
        dn = self.free_id(cell, "EUtranFreqRelation", str(earfcn))
        prio, why = self.eutra_prio(cell)
        attrs: dict[str, Any] = {"eutranFrequencyRef": freq_dn}
        if prio != _int(_model_default(self.c, "Lrat:EUtranFreqRelation", "cellReselectionPriority")):
            attrs["cellReselectionPriority"] = prio
        self.create(dn, attrs, f"Frequency relation {rcls(cell)}={rid(cell)} → EARFCN {earfcn}")
        self.p.derive(f"{rcls(cell)}={rid(cell)} → EARFCN {earfcn}: cellReselectionPriority", prio,
                      f"Idle-mode priority of the new frequency relation: {why}.")
        return dn

    def own(self, cell: str) -> None:
        """A cell without a frequency relation to its own EARFCN broadcasts no SIB3: add it with the other relations."""
        ear = cinfo(self.c, cell)["earfcn"]
        if ear is None or any(str(self.attrs(self.attrs(fr).get("eutranFrequencyRef") or "").get("arfcnValueEUtranDl")) == str(ear)
                              for fr in self.kids(cell, "EUtranFreqRelation")):
            return
        fq = self.freq(ear)
        if fq and self.freq_rel(cell, fq, ear):
            self.p.derive(f"{rcls(cell)}={rid(cell)} → its own EARFCN {ear}", "new frequency relation",
                          "The cell has none yet. The model: 'To include SIB3 in System Information, one instance of this MO must "
                          "be created which refers to a EUtranFrequency MO with ... arfcnValueEUtranDl set to the same value as "
                          "the parent' cell's EARFCN.")

    def cell_rel(self, freq_rel: str, target: str, want_id: str, attrs: dict, label: str) -> tuple[str | None, bool]:
        for d in self.kids(freq_rel, "EUtranCellRelation"):
            if self.attrs(d).get("neighborCellRef") == target:
                return d, False
        if not self.room(freq_rel, "EUtranCellRelation", label):
            return None, False
        dn = self.free_id(freq_rel, "EUtranCellRelation", want_id)
        self.create(dn, {"neighborCellRef": target, **attrs}, label)
        return dn, True


def _drop_verify(p: Plan, dn: str, attr: str) -> None:
    for it in p.verify:
        if it["dn"] == dn and it.get("exists") and attr in (it.get("attrs") or {}):
            it["attrs"] = {k: x for k, x in it["attrs"].items() if k != attr}


def _slot_show(prefix: str, i: int, mode_key: str | None = None, mode: str | None = None) -> Any:
    """Slot i appears when slot i-1 has a cell ID (and the mode fits): progressive disclosure, no counter to set."""
    conds = []
    if mode_key:
        conds.append({"key": mode_key, "eq": mode})
    if i > 1:
        conds.append({"key": f"{prefix}{i - 1}.cellId", "ne": None})
    return conds[0] if len(conds) == 1 else conds or None


def self_check(c: Ctx, p: Plan) -> None:
    """Run the project's prerequisite resolver over every MO the plan creates (with the plan's other changes counted as
    done): a required reference or parent that nothing provides stops the plan instead of failing on the node."""
    from . import prereq
    changes = [ch for ph in p.ordered() for ch in ph.get("changes") or []]
    for ch in changes:
        if ch["op"] != "create":
            continue
        try:
            res = prereq.evaluate(prereq.Ctx(c.node, changes, None), dict(ch))
        except Exception:  # the resolver is a second opinion; a crash in it must not block the task
            continue
        for n in res.get("needs") or []:
            if n.get("status") != "ok" and n.get("level") == "required":
                what = n.get("attr") or ("its parent " + short(n.get("dn") or "") if n.get("kind") == "parent" else n.get("kind"))
                p.err(f"{short(ch['dn'])}: {what} is required ({n.get('why')}) and neither this plan nor the node provides it.")


class RanTask(Task):
    """The tasks of this module: build the plan, then let the prerequisite resolver double-check its creates."""

    def _plan(self, c: Ctx, t: str | None, v: Vals, p: Plan) -> None:
        raise NotImplementedError

    def plan(self, c, t, v, p):
        self._plan(c, t, v, p)
        if not p.errors:
            self_check(c, p)


# ======================================================================= carrier aggregation
CAF = f"{ENB},CarrierAggregationFunction=1"
SCELL_OPTS = [("ALLOWED", "DL + UL"), ("ONLY_ALLOWED_FOR_DL", "DL only"), ("AUTO", "Auto (ASM)"), ("NOT_ALLOWED", "Not an SCell")]
# Advanced settings: (attribute, section, features the model says it only takes effect with; "a|b" = either one).
# Attributes that take effect only at node restart (caUsageLimit, caPreemptionThreshold) are left out on purpose.
CA_ADV = [
    ("sCellActDeactDataThres", "adv_dl", []), ("sCellActDeactDataThresHyst", "adv_dl", []),
    ("sCellScheduleSinrThres", "adv_dl", []), ("sCellActProhibitTimer", "adv_dl", []),
    ("sCellDeactProhibitTimer", "adv_dl", []), ("sCellDeactDelayTimer", "adv_dl", []),
    ("sCellDeactOutOfCoverageTimer", "adv_dl", []),
    ("sCellActDeactUlDataThresh", "adv_ul", []), ("sCellActDeactUlDataThreshHyst", "adv_ul", []),
    ("caPreference", "adv_ul", ["ca_3cc", "ca_ul"]),
    ("sCellSelectionMode", "adv_sel", ["dyn_scell", "ca_3cc"]),
    ("dynamicSCellSelectionMethod", "adv_sel", ["dyn_scell", "csp|gse"]),
    ("fddTddSCellPriority", "adv_sel", ["dyn_scell"]), ("dlOnlySCellPriorityEnabled", "adv_sel", ["dyn_scell"]),
    ("waitForCaOpportunity", "adv_sel", []), ("waitForBetterSCellRep", "adv_sel", []),
    ("waitForAdditionalSCellOpportunity", "adv_sel", []), ("endcCaPolicy", "adv_sel", []),
]
CELL_ADV = [("noOfChannelSelectionSets", []), ("noOfPucchFormat3PrbPairs", ["ca_3cc"]), ("ulSCellPriority", ["ca_3cc"]),
            ("sCellHandlingAtVolteCall", [])]
ADV_GROUPS = [("adv_dl", "SCell activation and deactivation", "CarrierAggregationFunction=1, downlink"),
              ("adv_ul", "Uplink carrier aggregation", "CarrierAggregationFunction=1"),
              ("adv_sel", "SCell selection", "CarrierAggregationFunction=1"),
              ("adv_cell", "Per-cell CA settings", "EUtranCellFDD / EUtranCellTDD"),
              ("adv_prio", "SCell and frequency priorities", "Need Configurable SCell Priority (model)"),
              ("adv_apply", "Applying the advanced settings", None)]
RELOCK = ("cell lock/unlock", "next cell unlock", "object unlocked", "object disabled/enabled")


def _rdn(dn: str) -> str:
    return f"{rcls(dn)}={rid(dn)}"


def _ca_pairs(c: Ctx) -> tuple[dict, dict]:
    """Per LTE cell its facts, and per (PCell, SCell) pair what exists and whether it can be one."""
    cells = {dn: cinfo(c, dn) for dn in _cells(c)}
    fddtdd = feature_state(c, "ca_fddtdd")
    pairs: dict[str, dict] = {}
    for pdn, P in cells.items():
        for sdn, S in cells.items():
            if pdn == sdn:
                continue
            k = f"{_rdn(pdn)}|{_rdn(sdn)}"
            info: dict[str, Any] = {"p": pdn, "s": sdn, "disabled": None, "now": None, "rel": None, "creates": []}
            if P["earfcn"] == S["earfcn"]:
                info["disabled"] = f"Same EARFCN {S['earfcn']}: the same carrier cannot be its own SCell."
            elif P["duplex"] != S["duplex"] and not fddtdd["licensed"]:
                info["disabled"] = (f"FDD + TDD needs {fddtdd['name']} ({fddtdd['keyId']}), which has no licence here: install it "
                                    "on the Licenses page.")
            fq = next((d for d in c.of("EUtranFrequency") if str(c.a(d).get("arfcnValueEUtranDl")) == str(S["earfcn"])), None)
            fr = next((d for d in c.kids(pdn, "EUtranFreqRelation") if fq and c.a(d).get("eutranFrequencyRef") == fq), None)
            rel = next((d for d in c.kids(fr, "EUtranCellRelation") if c.a(d).get("neighborCellRef") == sdn), None) if fr else None
            if rel:
                info["rel"] = rid(rel)
                info["now"] = c.a(rel).get("sCellCandidate") or "AUTO"
            else:
                info["creates"] = ([f"EUtranFrequency={S['earfcn']}"] if not fq else []) + \
                    ([f"EUtranFreqRelation={S['earfcn']}"] if not fr else []) + ["EUtranCellRelation"]
            pairs[k] = info
    return cells, pairs


def _adv_val(v: Vals, f: dict, cur: Any) -> Any:
    """The submitted value of an advanced field in its model type (None: invalid, the error is on the plan)."""
    k = f["key"]
    if f["kind"] == "bool":
        return v.bool(k, bool(cur) if cur is not None else False)
    if f["kind"] == "int":
        return v.int(k, f.get("min"), f.get("max"), ranges=f.get("ranges"), default=cur)
    if f["kind"] == "enum":
        return v.choice(k, {o["value"] for o in f.get("options") or []}, default=cur)
    return v.str(k, required=False, default=cur)


@register
class CarrierAggregation(RanTask):
    id = "carrier-aggregation"
    title = "Set up carrier aggregation"
    category = CAT
    purpose = ("Choose which LTE cells act as primary cell (PCell) and which serve each one as secondary cells (SCell); the "
               "frequencies, relations and CA features are worked out for you, with the CA settings under Advanced.")
    disruption = "none"
    keywords = "carrier aggregation ca scell pcell secondary cell 2cc 3cc uplink ca fdd tdd scellcandidate scell priority"
    headline = True

    def applicable(self, c):
        if not c.exists(ENB):
            return "This node has no ENodeBFunction (no LTE)."
        cells = _cells(c)
        if len(cells) < 2:
            return f"Carrier aggregation needs at least two LTE cells; this node has {len(cells) or 'none'}."
        if len({cinfo(c, x)["earfcn"] for x in cells}) < 2:
            return "All LTE cells use the same EARFCN: carrier aggregation needs cells on different frequencies."
        return None

    def live(self, c, t):
        return _cells(c) + [CAF] + [d for d in (feature_dn(c, k) for k in ("ca", "ca_fddtdd", "ca_ul", "asm", "csp")) if d]

    def intro(self, c, t):
        rows = []
        cells, pairs = _ca_pairs(c)
        for dn, ci in cells.items():
            sc = [f"{_rdn(x['s'])} ({x['now']})" for x in pairs.values() if x["p"] == dn and x["rel"]]
            rows.append({"label": cell_title(ci), "value": cell_sub(ci) + " · SCell relations: " + (", ".join(sc) or "none")})
        rows.append({"label": "Features", "value": feature_line(c, ["ca", "ca_fddtdd", "ca_3cc", "ca_ul", "dyn_scell", "csp", "asm"])})
        return rows

    def groups(self, c, t):
        return [{"key": key, "title": title, "sub": sub, "advanced": True} for key, title, sub in ADV_GROUPS]

    def _adv_fields(self, c: Ctx) -> list[dict]:
        out = []
        if CAF in c.mos:
            a = c.a(CAF)
            for attr, grp, deps in CA_ADV:
                ad = c.attr_def("Lrat:CarrierAggregationFunction", attr)
                if not ad or ad.get("readOnly") or ad.get("restricted") or attr not in a:
                    continue
                out.append(AF(c, "Lrat:CarrierAggregationFunction", attr, f"adv.{attr}", attr, a.get(attr), group=grp,
                              current=a.get(attr), model_default=_model_default(c, "Lrat:CarrierAggregationFunction", attr),
                              required=False))
        for dn in _cells(c):
            ca = c.a(dn)
            for attr, deps in CELL_ADV:
                ad = c.attr_def(c.q(dn), attr)
                if not ad or ad.get("readOnly") or ad.get("restricted") or attr not in ca:
                    continue
                out.append(AF(c, c.q(dn), attr, f"cell.{_rdn(dn)}.{attr}", f"{_rdn(dn)} · {attr}", ca.get(attr), group="adv_cell",
                              current=ca.get(attr), model_default=_model_default(c, c.q(dn), attr), required=False))
        cells, pairs = _ca_pairs(c)
        fq_seen = set()
        for k, x in pairs.items():
            if x["disabled"]:
                continue
            S = cells[x["s"]]
            rel = None
            if x["rel"]:
                rel = next(d for fr in c.kids(x["p"], "EUtranFreqRelation") for d in c.kids(fr, "EUtranCellRelation") if rid(d) == x["rel"]
                           and c.a(d).get("neighborCellRef") == x["s"])
            cur = c.a(rel).get("sCellPriority") if rel else None
            dflt = _model_default(c, "Lrat:EUtranCellRelation", "sCellPriority")
            out.append(AF(c, "Lrat:EUtranCellRelation", "sCellPriority", f"prio.{k}", f"{_rdn(x['p'])} → {_rdn(x['s'])} · sCellPriority",
                          cur if cur is not None else dflt, group="adv_prio", current=cur, model_default=dflt, required=False))
            fk = f"{_rdn(x['p'])}|{S['earfcn']}"
            if fk in fq_seen:
                continue
            fq_seen.add(fk)
            fr = next((d for d in c.kids(x["p"], "EUtranFreqRelation")
                       if str(c.a(c.a(d).get("eutranFrequencyRef")).get("arfcnValueEUtranDl")) == str(S["earfcn"])), None)
            cur = c.a(fr).get("caFreqPriority") if fr else None
            dflt = _model_default(c, "Lrat:EUtranFreqRelation", "caFreqPriority")
            out.append(AF(c, "Lrat:EUtranFreqRelation", "caFreqPriority", f"fprio.{fk}",
                          f"{_rdn(x['p'])} → EARFCN {S['earfcn']} · caFreqPriority", cur if cur is not None else dflt, group="adv_prio",
                          current=cur, model_default=dflt, required=False))
        out.append(F("apply_now", "Lock and unlock the cells a changed setting needs, so it takes effect now", "bool", True,
                     group="adv_apply", help="Only cells that are on the air and whose settings say 'takes effect: cell lock/unlock' "
                     "(or next unlock) are locked, and each is put back afterwards. Unticked, those settings wait for the next lock/unlock."))
        return out

    def fields(self, c, t):
        cells, pairs = _ca_pairs(c)
        asm = feature_state(c, "asm")
        e = c.mom.enum_def(c.attr_def("Lrat:EUtranCellRelation", "sCellCandidate").get("type") or {}) or {}
        desc = {m["name"]: _summary(m.get("description"), 200) for m in e.get("members", [])}
        opts = [opt(val, lbl, desc.get(val), disabled=(f"Automatic SCell Management is {asm['text']} here: the model says 'Feature "
                                                     "being inoperable is the same as NOT_ALLOWED'."
                                                     if val == "AUTO" and not (asm["active"] and asm["operable"]) else None))
                for val, lbl in SCELL_OPTS]
        value: dict[str, Any] = {"pcells": {_rdn(dn): True for dn in cells}, "pairs": {}}
        info = {}
        for k, x in pairs.items():
            dflt = "NOT_ALLOWED" if x["disabled"] else x["now"] if x["now"] in ("ALLOWED", "ONLY_ALLOWED_FOR_DL") else "ALLOWED"
            value["pairs"][k] = dflt
            info[k] = {kk: x[kk] for kk in ("disabled", "now", "rel", "creates")}
        rows = [{"value": _rdn(dn), "label": cell_title(ci), "sub": cell_sub(ci),
                 "state": {"text": f"{str(ci['admin']).lower()}, {str(ci['oper']).lower()}",
                           "tone": "good" if (ci["admin"], ci["oper"]) == ("UNLOCKED", "ENABLED") else "warning"}}
                for dn, ci in cells.items()]
        return [F("pairs", "Primary cells and their secondary cells", "pairs", value, rows=rows, options=opts, pairs=info,
                  doc={"q": "Lrat:EUtranCellRelation", "attr": "sCellCandidate"},
                  help="Tick a cell to use it as a PCell, then choose for each other cell whether it can be its SCell. A relation "
                       "per pair (EUtranCellRelation.sCellCandidate) is created or changed.")] + self._adv_fields(c)

    def _plan(self, c, t, v, p):
        cells, pairs = _ca_pairs(c)
        pv = v.v.get("pairs") if isinstance(v.v.get("pairs"), dict) else {}
        pc = pv.get("pcells") if isinstance(pv.get("pcells"), dict) else {_rdn(dn): True for dn in cells}
        modes = pv.get("pairs") if isinstance(pv.get("pairs"), dict) else {}
        valid = {m for m, _ in SCELL_OPTS}
        asm = feature_state(c, "asm", live=True)
        active: list[tuple[str, str, str]] = []      # (pcell, scell, mode) that are SCell candidates
        offs: list[tuple[str, str]] = []             # existing relations to set NOT_ALLOWED
        for k, x in pairs.items():
            if not pc.get(_rdn(x["p"])):
                continue
            mode = modes.get(k) or ("NOT_ALLOWED" if x["disabled"] else "ALLOWED")
            if mode not in valid:
                p.err(f"{k}: not one of the choices.", "pairs")
                continue
            if mode == "NOT_ALLOWED":
                if x["rel"] and x["now"] != "NOT_ALLOWED":
                    offs.append((x["p"], x["s"]))
                continue
            if x["disabled"]:
                p.err(f"{_rdn(x['p'])} → {_rdn(x['s'])}: {x['disabled']}", "pairs")
                continue
            if mode == "AUTO" and not (asm["active"] and asm["operable"]):
                p.err(f"{_rdn(x['p'])} → {_rdn(x['s'])}: Automatic SCell Management is {asm['text']}, so AUTO would act as "
                      "NOT_ALLOWED (model).", "pairs")
                continue
            active.append((x["p"], x["s"], mode))
        # the features the chosen pairs need (listed first, so the values step shows them while you choose)
        lic_blocked = [x for x in pairs.values() if x["disabled"] and "FDD-TDD" in x["disabled"] and pc.get(_rdn(x["p"]))]
        if lic_blocked:
            need_feature(c, p, "ca_fddtdd", f"the FDD + TDD pairs ({len(lic_blocked)} shown as blocked)", False)
        if active:
            need_feature(c, p, "ca", "carrier aggregation", True)
            mixed = [(a, b) for a, b, _ in active if cells[a]["duplex"] != cells[b]["duplex"]]
            if mixed:
                need_feature(c, p, "ca_fddtdd", "aggregating FDD with TDD cells", True)
                p.derive("FDD + TDD", ", ".join(f"{_rdn(a)} ({cells[a]['duplex']}) → {_rdn(b)} ({cells[b]['duplex']})" for a, b in mixed),
                         "These pairs mix FDD and TDD: that needs its own feature, Carrier Aggregation FDD-TDD, on top of Carrier "
                         "Aggregation.")
            ncc = max(1 + len({cells[b]["earfcn"] for a2, b, _ in active if a2 == a}) for a, _, _ in active)
            for k in range(3, min(ncc, 7) + 1):
                need_feature(c, p, CC_FEATURE[k], f"{k} component carriers (a PCell with {ncc - 1} SCell frequencies)", True)
            if ncc > 2:
                p.derive("Component carriers", ncc, "The most carriers one PCell aggregates: itself plus one per distinct SCell EARFCN.")
            if any(m == "ALLOWED" for _, _, m in active):
                need_feature(c, p, "ca_ul", "uplink carrier aggregation on the 'DL + UL' pairs (without it they work in the "
                                            "downlink only)", False)
        r = Rel(c, p, "main")
        p.phase("main", "Create the frequencies and relations, set the SCell candidates and CA settings")
        plmn, enbid = enb_ident(c)
        if active and (enbid is None or not plmn):
            p.err("ENodeBFunction has no eNBId / eNodeBPlmnId.")
            return
        for dn in sorted({a for a, _, _ in active} | {b for _, b, _ in active}):
            r.own(dn)
        per_p: dict[str, list[str]] = {}
        made = 0
        for a, b, mode in active:
            A, B = cells[a], cells[b]
            fq = r.freq(B["earfcn"])
            fr = fq and r.freq_rel(a, fq, B["earfcn"])
            if not fr:
                continue
            rel, created = r.cell_rel(fr, b, f"{plmn_compact(plmn)}-{enbid}-{B['cellId']}", {"sCellCandidate": mode},
                                      f"Relation {A['name']} → {B['name']} (SCell candidate, {mode})")
            if rel and not created:
                p.set(rel, {"sCellCandidate": mode}, c.read(rel), label=f"Relation {A['name']} → {B['name']}")
            made += created
            lbl = dict(SCELL_OPTS)[mode]
            per_p.setdefault(_rdn(a), []).append(f"{_rdn(b)} ({lbl}{', new' if created else ''})")
        for a, b in offs:
            x = pairs[f"{_rdn(a)}|{_rdn(b)}"]
            rel = next(d for fr in c.kids(a, "EUtranFreqRelation") for d in c.kids(fr, "EUtranCellRelation")
                       if rid(d) == x["rel"] and c.a(d).get("neighborCellRef") == b)
            p.set(rel, {"sCellCandidate": "NOT_ALLOWED"}, c.read(rel), label=f"Relation {_rdn(a)} → {_rdn(b)}: not an SCell any more")
        for pk, lst in per_p.items():
            p.derive(f"PCell {pk}", "SCells: " + ", ".join(lst), "Your choice. One EUtranCellRelation per pair under the PCell's "
                     "frequency relation to the SCell's EARFCN; handover stays allowed on it (isHoAllowed, model default true).")
        if active:
            p.derive("sCellCandidate", ", ".join(sorted({m for _, _, m in active})),
                     "The model: " + _desc(c, "Lrat:EUtranCellRelation", "sCellCandidate", 200)
                     + f" The model default AUTO needs Automatic SCell Management, which is {asm['text']} here.")
        # advanced settings: only what you changed
        n_adv = self._plan_adv(c, v, p, r, cells, pairs, {a for a, _, _ in active})
        tdd = [cells[d] for d in {a for a, _, _ in active} | {b for _, b, _ in active} if not cells[d]["fdd"]]
        if len({(x["a"].get("subframeAssignment"), x["a"].get("specialSubframePattern")) for x in tdd}) > 1:
            p.warn("The chosen TDD cells use different subframe assignments / special subframe patterns: TDD cells on one "
                   "baseband must use the same frame configuration (Tasks: Change the TDD frame configuration).", "danger")
        for dn in sorted({a for a, _, _ in active} | {b for _, b, _ in active}):
            ci = cells[dn]
            if (ci["admin"], ci["oper"]) != ("UNLOCKED", "ENABLED"):
                p.warn(f"{cell_title(ci)} is {str(ci['admin']).lower()} / {str(ci['oper']).lower()}: it takes part in carrier "
                       "aggregation only once it is unlocked and enabled.")
        parts = []
        if active:
            parts.append(f"{len(active)} PCell → SCell pair{'s' if len(active) != 1 else ''} on {len(per_p)} PCell{'s' if len(per_p) != 1 else ''}"
                         + (f" ({made} new relation{'s' if made != 1 else ''})" if made else ""))
        if offs:
            parts.append(f"{len(offs)} relation{'s' if len(offs) != 1 else ''} no longer an SCell")
        if n_adv:
            parts.append(f"{n_adv} advanced setting change{'s' if n_adv != 1 else ''}")
        if not parts:
            if not any(not x["disabled"] for x in pairs.values()):
                p.err("No two of these cells can be aggregated here: " + next(iter(pairs.values()))["disabled"], "pairs")
            else:
                p.err("Tick at least one PCell with an SCell, or change an advanced setting.", "pairs")
            return
        p.summary = "Carrier aggregation: " + "; ".join(parts) + "."
        if active:
            p.note("UEs aggregate only band combinations they support (3GPP CA band combinations), and the cells must cover the "
                   "same area: the SCell is used where the UE hears it well enough.")

    def _plan_adv(self, c: Ctx, v: Vals, p: Plan, r: Rel, cells: dict, pairs: dict, pcells: set) -> int:
        """The advanced settings you changed (and only those); returns how many."""
        fields = {f["key"]: f for f in self._adv_fields(c)}
        n = 0
        relock: dict[str, list[str]] = {}       # cell -> settings that need its lock/unlock to take effect

        def deps_need(attr: str, deps: list[str], key: str, val: Any = None) -> None:
            """The model's 'only takes effect when ... is active' for a changed setting; with 'a|b' either feature will do
            (the one that is active, else a licensed one to activate; GLOBAL_EVALUATION asks for Global SCell Evaluation)."""
            for d in deps:
                alts = d.split("|")
                if val == "GLOBAL_EVALUATION":
                    alts = sorted(alts, key=lambda x: x != "gse")
                if len(alts) > 1:
                    if any(feature_state(c, x)["active"] for x in alts):
                        continue
                    alts = sorted(alts, key=lambda x: not feature_state(c, x)["licensed"])
                need_feature(c, p, alts[0], f"the {attr} setting", True, field=key)

        def takes(q: str, attr: str) -> str:
            return str(c.attr_def(q, attr).get("takesEffect") or "").lower()

        # CarrierAggregationFunction
        if CAF in c.mos:
            cur = c.read(CAF)
            want: dict[str, Any] = {}
            for attr, grp, deps in CA_ADV:
                f = fields.get(f"adv.{attr}")
                if not f:
                    continue
                nv = _adv_val(v, f, cur.get(attr))
                if nv is None or _same(cur.get(attr), nv):
                    continue
                want[attr] = nv
                deps_need(attr, deps, f["key"], nv)
                if any(x in takes("Lrat:CarrierAggregationFunction", attr) for x in RELOCK):
                    for dn in cells:
                        relock.setdefault(dn, []).append(attr)
            merged = {**cur, **want}
            if "fddTddSCellPriority" in want and any(r["key"] in ("CXC4012097", "CXC4012111") and r["usable"] for r in p.features) \
                    or "fddTddSCellPriority" in want and any(feature_state(c, k, live=True)["active"] for k in ("csp", "gse")):
                p.warn("fddTddSCellPriority: the model says 'If Configurable SCell Priority or Global SCell Evaluation is active, this "
                       "attribute has no impact.'")
            for th, hy, txt in (("sCellActDeactDataThres", "sCellActDeactDataThresHyst", "when sCellActDeactDataThres is not -1"),
                                ("sCellActDeactUlDataThresh", "sCellActDeactUlDataThreshHyst", "")):
                if (th in want or hy in want) and _int(merged.get(th)) not in (None, -1) and _int(merged.get(hy)) is not None \
                        and _int(merged[hy]) > _int(merged[th]):
                    p.err(f"The model: '{hy} <= {th}' {txt}".strip() + ".", f"adv.{hy}")
            if want and p.set(CAF, want, cur, label="CarrierAggregationFunction=1"):
                n += len(want)
        # per cell
        for dn in cells:
            cur = c.read(dn)
            want = {}
            for attr, deps in CELL_ADV:
                f = fields.get(f"cell.{_rdn(dn)}.{attr}")
                if not f:
                    continue
                nv = _adv_val(v, f, cur.get(attr))
                if nv is None or _same(cur.get(attr), nv):
                    continue
                want[attr] = nv
                deps_need(attr, deps, f["key"])
                if any(x in takes(c.q(dn), attr) for x in RELOCK):
                    relock.setdefault(dn, []).append(attr)
            if dn in pcells and str(cur.get("noOfChannelSelectionSets")) == "0" and "noOfChannelSelectionSets" not in want:
                nd = _model_default(c, c.q(dn), "noOfChannelSelectionSets")
                want["noOfChannelSelectionSets"] = nd
                relock.setdefault(dn, []).append("noOfChannelSelectionSets")
                n -= 1   # worked out, not one of yours
                p.derive(f"{_rdn(dn)} noOfChannelSelectionSets", f"0 → {nd}", "The model: 'can be set to 0 if the cell is not used "
                         f"as PCell for Carrier Aggregation'; it is a PCell now, so it gets the model default ({nd}).")
            if want and p.set(dn, want, cur, label=f"{cells[dn]['name']} CA settings"):
                n += len(want)
        # priorities (Configurable SCell Priority): on relations that exist or that this plan creates
        def put_new(dn: str, attr: str, val: Any) -> None:
            r.new[dn][attr] = val
            for ph in p.phases:
                for ch in ph.get("changes") or []:
                    if ch["dn"] == dn and ch["op"] == "create":
                        ch["attrs"][attr] = val
            for d in p.diff:
                if d["dn"] == dn and d["op"] == "create":
                    d["attrs"] = [a for a in d["attrs"] if a["name"] != attr] + [{"name": attr, "old": None, "new": val}]
            for it in p.verify:
                if it["dn"] == dn and it.get("exists"):
                    it["attrs"][attr] = val

        def base_of(f: dict) -> Any:
            return f.get("current") if f.get("current") is not None else f.get("model_default")

        for key, f in fields.items():
            if not key.startswith(("prio.", "fprio.")):
                continue
            nv = _adv_val(v, f, base_of(f))
            if nv is None or _same(base_of(f), nv):
                continue
            if key.startswith("prio."):
                x = pairs[key[5:]]
                fq = next((d for d in r.kids(EUNET, "EUtranFrequency")
                           if str(r.attrs(d).get("arfcnValueEUtranDl")) == str(cells[x["s"]]["earfcn"])), None)
                fr = next((d for d in r.kids(x["p"], "EUtranFreqRelation") if fq and r.attrs(d).get("eutranFrequencyRef") == fq), None)
                rel = next((d for d in r.kids(fr, "EUtranCellRelation") if r.attrs(d).get("neighborCellRef") == x["s"]), None) if fr else None
                attr, what = "sCellPriority", f"Relation {_rdn(x['p'])} → {_rdn(x['s'])}"
                if not rel:
                    p.err(f"{what} does not exist: make {_rdn(x['s'])} an SCell of {_rdn(x['p'])} first.", key)
                    continue
            else:
                prdn, ear = key[6:].rsplit("|", 1)
                pdn = f"{ENB},{prdn}"
                fq = next((d for d in r.kids(EUNET, "EUtranFrequency") if str(r.attrs(d).get("arfcnValueEUtranDl")) == ear), None)
                rel = next((d for d in r.kids(pdn, "EUtranFreqRelation") if fq and r.attrs(d).get("eutranFrequencyRef") == fq), None)
                attr, what = "caFreqPriority", f"Frequency relation {prdn} → EARFCN {ear}"
                if not rel:
                    p.err(f"{what} does not exist: make a cell on EARFCN {ear} an SCell of {prdn} first.", key)
                    continue
            if rel in r.new:
                put_new(rel, attr, nv)
                n += 1
            elif p.set(rel, {attr: nv}, c.read(rel), label=f"{what} priority"):
                n += 1
            deps_need(attr, ["csp"], key)
        # settings that take effect at cell lock/unlock
        apply_now = v.bool("apply_now", True)
        for dn, attrs in relock.items():
            ci = cells[dn]
            if ci["admin"] != "UNLOCKED":
                continue
            names = ", ".join(sorted(set(attrs)))
            if apply_now:
                p.lock(dn, ci["name"], f"{names}: the model says it takes effect at cell lock/unlock (or the next unlock); the task "
                                       "locks the cell and puts it back so it applies now.")
            else:
                p.warn(f"{ci['name']}: {names} take effect at the next lock/unlock of the cell (you chose not to lock it now).")
        return n


# ======================================================================= X2 neighbour eNodeB
def _x2_sctp(c: Ctx, endc: bool = False) -> str | None:
    a = c.a(ENB)
    return (a.get("sctpEndcX2Ref") if endc else None) or a.get("sctpX2Ref") or a.get("sctpRef")


@register
class NeighbourEnb(RanTask):
    id = "x2-neighbour"
    title = "Add a neighbour eNodeB (X2 handover)"
    category = CAT
    purpose = ("Define another eNodeB, its X2 link and its cells, with handover relations from this node's cells: "
               "Ericsson's equivalent of an adjacent eNB.")
    disruption = "none"
    keywords = "neighbour neighbor enodeb x2 handover adjacent enb lnadj lnadjl lnrel external cell relation anr termpointtoenb"
    headline = True

    def applicable(self, c):
        if not c.exists(ENB):
            return "This node has no ENodeBFunction (no LTE)."
        if not c.exists(EUNET):
            return "ENodeBFunction has no EUtraNetwork=1."
        return None if _cells(c) else "This node has no LTE cells to hand over from."

    def live(self, c, t):
        return [ENB, f"{ENB},AnrFunction=1,AnrFunctionEUtran=1"] + _cells(c)

    def _anr(self, c: Ctx) -> tuple[bool, str]:
        fs = feature_state(c, "anr")
        ae = c.a(f"{ENB},AnrFunction=1,AnrFunctionEUtran=1")
        ok = fs["active"] and fs["operable"] and "ACTIVATED" in (ae.get("anrIntraFreqState"), ae.get("anrInterFreqState"))
        return ok, (f"ANR {fs['text']}; intra-frequency {str(ae.get('anrIntraFreqState')).lower()}, inter-frequency "
                    f"{str(ae.get('anrInterFreqState')).lower()}")

    def intro(self, c, t):
        plmn, enbid = enb_ident(c)
        rows = [{"label": "This eNodeB", "value": f"eNB ID {enbid} · PLMN {plmn_txt(plmn)}"}]
        sctp = _x2_sctp(c)
        path, prob = cell_route(c, sctp, "")
        rows.append({"label": "X2 from", "value": prob or (path or "—").removeprefix("from ")})
        ext = c.of("ExternalENodeBFunction")
        rows.append({"label": "Neighbour eNodeBs", "value": ", ".join(
            f"{rid(x)} (eNB {c.a(x).get('eNBId')})" for x in ext[:8]) + (f" and {len(ext) - 8} more" if len(ext) > 8 else "") or "none yet"})
        rows.append({"label": "ANR", "value": self._anr(c)[1]})
        a = c.a(ENB)
        rows.append({"label": "X2 options", "value": f"X2 IP addresses over S1 {'on' if a.get('x2IpAddrViaS1Active') else 'off'}, "
                     f"two-way relations at X2 setup {'on' if a.get('x2SetupTwoWayRelations') else 'off'}"})
        return rows

    def groups(self, c, t):
        g = [{"key": "enb", "title": "The neighbour eNodeB", "sub": "Its identity and X2 address"}]
        for i in range(1, NB_SLOTS + 1):
            g.append({"key": f"c{i}", "title": f"Its cell {i}", "sub": "Cell ID, PCI, TAC and EARFCN" if i == 1 else
                      "Appears when the previous cell has an ID. Leave the ID empty to stop."})
        g.append({"key": "local", "title": "Handover from this node's cells", "sub": "A relation from each ticked cell to every neighbour cell"})
        return g

    def fields(self, c, t):
        plmn, _ = enb_ident(c)
        anr_ok, anr_txt = self._anr(c)
        cells = _cells(c)
        first = cinfo(c, next((x for x in cells if c.a(x).get("administrativeState") == "UNLOCKED"), cells[0]))
        via_s1 = bool(c.a(ENB).get("x2IpAddrViaS1Active"))
        qe, qt, qx = "Lrat:ExternalENodeBFunction", "Lrat:TermPointToENB", "Lrat:ExternalEUtranCellFDD"
        out = [
            F("mode", "Define", "choice", "cells", group="enb", options=[
                opt("cells", "The eNodeB and its cells", "Creates the external eNodeB, the X2 link, its cells and the handover relations"),
                opt("x2only", "Only the X2 link: let ANR add the cells", "Creates the external eNodeB and the X2 link; ANR learns "
                    "the cells and relations from X2 setup and UE reports", disabled=None if anr_ok else f"Needs ANR licensed and active ({anr_txt})."),
            ]),
            AF(c, qe, "eNBId", "enbId", "eNB ID", None, group="enb", help="The neighbour's ENodeBFunction.eNBId."),
            F("plmn", "PLMN (MCC-MNC)", "text", plmn_txt(plmn), group="enb", placeholder="315-010", doc={"q": qe, "attr": "eNodeBPlmnId"},
              help="Prefilled with this eNodeB's PLMN. Three MNC digits when the operator uses them (315-010)."),
            AF(c, qt, "ipAddress", "ip", "X2 address", "", group="enb", kind="ip", required=not via_s1,
               help=("Optional: leave it empty and the node asks the MME for it (X2 IP addresses over S1 is on), which needs "
                     "the neighbour on the same MME pool." if via_s1 else "The neighbour's X2 (SCTP) address.")),
            AF(c, qe, "userLabel", "label", "Label (optional)", "", group="enb", required=False),
        ]
        for i in range(1, NB_SLOTS + 1):
            g, sh = f"c{i}", _slot_show("c", i, "mode", "cells")
            out += [
                AF(c, qx, "localCellId", f"c{i}.cellId", "Cell ID", None, group=g, show_if=sh, required=i == 1,
                   help="The neighbour cell's cellId (the last part of its ECGI)."),
                F(f"c{i}.pci", "PCI", "int", None, min=0, max=503, group=g, show_if=sh, doc={"q": qx, "attr": "physicalLayerCellIdGroup"},
                  help="0–503; the wizard sets the cell ID group and sub cell ID."),
                AF(c, qx, "tac", f"c{i}.tac", "TAC", first["tac"], group=g, show_if=sh, help=f"Prefilled with this node's TAC ({first['tac']})."),
                AF(c, "Lrat:EUtranFrequency", "arfcnValueEUtranDl", f"c{i}.earfcn", "Downlink EARFCN", first["earfcn"], group=g, show_if=sh,
                   help=f"Prefilled with {first['name']}'s EARFCN (same-frequency neighbour). FDD or TDD follows from the band."),
            ]
        for dn in cells:
            ci = cinfo(c, dn)
            out.append(F(ckey("from", dn), f"From {cell_title(ci)}", "bool", True, group="local", help=cell_sub(ci),
                         show_if={"key": "mode", "eq": "cells"}))
        out.append(F("unlock", "Bring the X2 link up right away", "bool", True, group="local",
                     help="The X2 termination point is created locked (its address can only be set while locked) and unlocked in a second step."))
        return out

    def _plan(self, c, t, v, p):
        mode = v.choice("mode", {"cells", "x2only"}, default="cells")
        enb_id = v.int("enbId", 0, 1048575)
        plmn = parse_plmn(v, "plmn")
        via_s1 = bool(c.read(ENB).get("x2IpAddrViaS1Active"))
        ip = v.ip("ip", required=not via_s1)
        label = v.str("label", required=False, maxlen=128)
        if mode is None or enb_id is None or plmn is None or p.errors:
            return
        anr_ok, anr_txt = self._anr(c)
        if mode == "x2only" and not anr_ok:
            p.err(f"'Only the X2 link' needs ANR licensed and active ({anr_txt}).", "mode")
            return
        own_plmn, own_id = enb_ident(c)
        if enb_id == own_id and _same(own_plmn, plmn):
            p.err("That is this eNodeB's own ID and PLMN.", "enbId")
            return
        name = f"{plmn_compact(plmn)}-{enb_id}"
        ext = next((x for x in c.of("ExternalENodeBFunction")
                    if str(c.a(x).get("eNBId")) == str(enb_id) and _same(c.a(x).get("eNodeBPlmnId"), plmn)), None)
        r = Rel(c, p, "main")
        p.phase("main", "Create the neighbour eNodeB and its X2 link" if mode == "x2only" else
                "Create the neighbour eNodeB, its X2 link and cells, and the handover relations")
        if ext:
            p.note(f"eNB {enb_id} ({plmn_txt(plmn)}) already exists as ExternalENodeBFunction={rid(ext)}: it is reused and only "
                   "what is missing is added.")
        else:
            ext = r.free_id(EUNET, "ExternalENodeBFunction", name)
            if not r.room(EUNET, "ExternalENodeBFunction", "the neighbour"):
                return
            r.create(ext, {"eNBId": enb_id, "eNodeBPlmnId": plmn, "userLabel": label}, f"Neighbour eNodeB {enb_id} ({plmn_txt(plmn)})")
            p.derive(f"ExternalENodeBFunction={rid(ext)}", "new", "Named <MCC><MNC>-<eNB ID> so the name says which eNodeB it is "
                     "(the model leaves the name free). eNodeBPlmnId takes effect at 'Create object' (model).")
        # the X2 link
        tps = r.kids(ext, "TermPointToENB")
        tp = tps[0] if tps else f"{ext},TermPointToENB=1"
        if not tps:
            r.create(tp, {"ipAddress": ip, "administrativeState": "LOCKED"}, f"X2 link to eNB {enb_id}")
            p.derive("TermPointToENB=1", f"created LOCKED{', ipAddress ' + ip if ip else ', no address'}",
                     "The model: ipAddress — 'To set this attribute, administrativeState must be LOCKED.'"
                     + ("" if ip else " Without an address the node uses X2 IP addresses over S1 (x2IpAddrViaS1Active is true)."))
        elif ip and c.a(tp).get("ipAddress") != ip:
            cur = c.read(tp)
            if p.set(tp, {"ipAddress": ip}, cur, label=f"X2 link to eNB {enb_id}"):
                p.lock(tp, f"X2 link {rid(ext)}", "The model allows TermPointToENB.ipAddress to be set only while it is LOCKED.")
        if v.bool("unlock", True) and (tp not in c.mos or c.a(tp).get("administrativeState") != "UNLOCKED") and not p.locks:
            p.phase("services", "Bring the X2 link up", role="services")
            p.set(tp, {"administrativeState": "UNLOCKED"}, {"administrativeState": c.a(tp).get("administrativeState") or "LOCKED"},
                  label=f"X2 link to eNB {enb_id}", phase="services")
            _drop_verify(p, tp, "administrativeState")
        if ip:
            path, prob = cell_route(c, _x2_sctp(c), ip)
            if prob:
                p.warn(prob, "danger")
            elif path:
                p.derive("X2 path", path, "The local SCTP endpoint the eNodeB uses for X2 (ENodeBFunction.sctpX2Ref, else sctpRef) "
                         "and the route its router has towards the neighbour.")
        p.summary = f"Neighbour eNB {enb_id} ({plmn_txt(plmn)})" + (f" at {ip}" if ip else "")
        if mode == "x2only":
            need_feature(c, p, "anr", "letting ANR add the neighbour cells and relations", True)
            p.summary += ": X2 link only; ANR adds the cells and relations."
            p.note("The model: EUtranFrequency is 'also created automatically at X2 link setup with neighbor eNB'. ANR "
                   "(AnrFunctionEUtran) adds the neighbour's cells and the relations when UEs report them"
                   + (" and x2SetupTwoWayRelations creates two-way relations from the neighbour information sent at X2 setup."
                      if c.a(ENB).get("x2SetupTwoWayRelations") else "."))
            return
        # the neighbour's cells
        cells_in = []
        for i in range(1, NB_SLOTS + 1):
            k = f"c{i}"
            if i > 1 and v.v.get(f"{k}.cellId") in (None, ""):
                continue
            cid = v.int(f"{k}.cellId", 0, 255)
            pci = v.int(f"{k}.pci", 0, 503)
            tac = v.int(f"{k}.tac", 0, 65535)
            ear = v.int(f"{k}.earfcn", ranges=[[0, 17999], [36000, 262143]])
            if None in (cid, pci, tac, ear):
                continue
            dup = lte_duplex(ear)
            if dup is None:
                p.warn(f"Cell {cid}: EARFCN {ear} is not in a band this wizard knows: it is created as FDD; check it against "
                       "3GPP TS 36.101.")
                dup = "FDD"
            if any(x["cid"] == cid for x in cells_in):
                p.err(f"Cell ID {cid} is given twice.", f"{k}.cellId")
            cells_in.append({"slot": k, "cid": cid, "pci": pci, "tac": tac, "ear": ear, "dup": dup})
        if p.errors:
            return
        if not cells_in:
            p.err("Give at least the first cell (or choose 'Only the X2 link').", "c1.cellId")
            return
        local = [dn for dn in _cells(c) if v.bool(ckey("from", dn), True)]
        if not local:
            p.err("Tick at least one of this node's cells to hand over from.", ckey("from", _cells(c)[0]))
            return
        linfo = {dn: cinfo(c, dn, live=True) for dn in local}
        ext_cells = []
        for x in cells_in:
            cls = "ExternalEUtranCellFDD" if x["dup"] == "FDD" else "ExternalEUtranCellTDD"
            ex = next((d for k2 in ("ExternalEUtranCellFDD", "ExternalEUtranCellTDD") for d in r.kids(ext, k2)
                       if str(r.attrs(d).get("localCellId")) == str(x["cid"])), None)
            fq = r.freq(x["ear"])
            if not fq:
                continue
            attrs = {"localCellId": x["cid"], "physicalLayerCellIdGroup": x["pci"] // 3, "physicalLayerSubCellId": x["pci"] % 3,
                     "tac": x["tac"], "eutranFrequencyRef": fq}
            if ex:
                if rcls(ex) != cls:
                    p.err(f"Cell {x['cid']} exists as {rcls(ex)} but EARFCN {x['ear']} is {x['dup']}.", f"{x['slot']}.earfcn")
                    continue
                cur = c.read(ex)
                if cur.get("eutranFrequencyRef") != fq:
                    p.err(f"Cell {x['cid']} exists on another frequency ({short(cur.get('eutranFrequencyRef'))}): change it with "
                          "its changeFrequency action, or remove the neighbour first.", f"{x['slot']}.earfcn")
                    continue
                p.set(ex, {k2: attrs[k2] for k2 in ("physicalLayerCellIdGroup", "physicalLayerSubCellId", "tac")}, cur,
                      label=f"Neighbour cell {x['cid']} of eNB {enb_id}")
            else:
                if not r.room(ext, cls, f"cell {x['cid']}"):
                    continue
                ex = r.free_id(ext, cls, f"{name}-{x['cid']}")
                r.create(ex, attrs, f"Neighbour cell {x['cid']} of eNB {enb_id} ({x['dup']}, EARFCN {x['ear']}, PCI {x['pci']})")
            ext_cells.append((x, ex))
            # PCI checks against this node's cells and the other neighbours on the same frequency
            for dn, li in linfo.items():
                if li["earfcn"] == x["ear"] and li["pci"] == x["pci"]:
                    p.warn(f"Neighbour cell {x['cid']} uses PCI {x['pci']} on EARFCN {x['ear']}, like {li['name']}: PCI collision "
                           "(UEs cannot tell the two cells apart).", "danger")
            for k2 in ("ExternalEUtranCellFDD", "ExternalEUtranCellTDD"):
                for o in c.of(k2):
                    if parent(o) == ext:
                        continue
                    oa = c.a(o)
                    if oa.get("eutranFrequencyRef") == fq and _pci(oa) == x["pci"]:
                        p.warn(f"PCI {x['pci']} on EARFCN {x['ear']} is also used by {short(o)}: PCI confusion for handover.")
        if p.errors:
            return
        p.derive("Neighbour cells", ", ".join(f"{x['cid']} ({x['dup']}, PCI {x['pci']})" for x, _ in ext_cells),
                 "FDD or TDD from the band of the EARFCN (3GPP TS 36.101); PCI = 3 × physicalLayerCellIdGroup + "
                 "physicalLayerSubCellId.")
        n_rel = 0
        for dn, li in linfo.items():
            r.own(dn)
            for x, ex in ext_cells:
                fq = r.freq(x["ear"])
                fr = fq and r.freq_rel(dn, fq, x["ear"])
                if not fr:
                    continue
                rel, created = r.cell_rel(fr, ex, f"{name}-{x['cid']}", {"isHoAllowed": True},
                                          f"Handover relation {li['name']} → eNB {enb_id} cell {x['cid']}")
                if rel and not created:
                    p.set(rel, {"isHoAllowed": True}, c.read(rel), label=f"Handover relation {li['name']} → cell {x['cid']}")
                n_rel += 1 if rel else 0
        p.derive("Handover relations", f"{n_rel} (isHoAllowed true)", "One EUtranCellRelation per ticked cell and neighbour cell, under "
                 "the frequency relation to the neighbour's EARFCN. The model: isHoAllowed — '" + _desc(c, "Lrat:EUtranCellRelation", "isHoAllowed", 120) + "'")
        p.summary += f": {len(ext_cells)} cell{'s' if len(ext_cells) != 1 else ''} and {n_rel} handover relation{'s' if n_rel != 1 else ''}."
        need_feature(c, p, "anr", "ANR keeping the relations up to date; X2 handover works without it", False, default=False)
        if c.a(ENB).get("x2SetupTwoWayRelations"):
            p.note("x2SetupTwoWayRelations is on: at X2 setup this node also creates relations for the neighbour information "
                   "the other eNodeB sends (model).")
        p.note("The other eNodeB needs this node defined too (or ANR there): eNB ID "
               f"{own_id}, PLMN {plmn_txt(own_plmn)}, its cells' ECGI, PCI and EARFCN.")


@register
class NeighbourEnbRemove(RanTask):
    id = "x2-neighbour-remove"
    title = "Remove a neighbour eNodeB"
    category = CAT
    purpose = "Delete an external eNodeB with its X2 link, its cells and every handover relation to them."
    disruption = "service"
    target_label = "Which neighbour eNodeB?"
    keywords = "neighbour neighbor enodeb x2 remove delete adjacent enb external"

    def applicable(self, c):
        return None if c.of("ExternalENodeBFunction") else "No neighbour eNodeBs (ExternalENodeBFunction) are defined."

    def _cells(self, c: Ctx, ext: str) -> list[str]:
        return [k for k in c.kids(ext) if rcls(k) in ("ExternalEUtranCellFDD", "ExternalEUtranCellTDD", "ExternalEUtranCellUnlicensed")]

    def targets(self, c):
        out = []
        for x in c.of("ExternalENodeBFunction"):
            a = c.a(x)
            tps = c.kids(x, "TermPointToENB")
            tpa = c.a(tps[0]) if tps else {}
            st = ((f"X2 {str(tpa.get('administrativeState') or '').lower()}, {str(tpa.get('operationalState') or '').lower()}",
                   "good" if tpa.get("operationalState") == "ENABLED" else "warning") if tps else ("no X2 link", "neutral"))
            out.append(opt(x, f"eNB {a.get('eNBId')} ({plmn_txt(a.get('eNodeBPlmnId'))})",
                           f"{rid(x)} · {len(self._cells(c, x))} cells" + (f" · X2 {tpa.get('ipAddress')}" if tpa.get("ipAddress") else "")
                           + (f" · created by {a.get('createdBy')}" if a.get("createdBy") else ""), st))
        return out

    def fields(self, c, t):
        anr = feature_state(c, "anr")
        return [F("blacklist", "Keep it away: add it to the X2 blacklist so ANR does not set X2 up again", "bool", False,
                  doc={"q": "Lrat:ENodeBFunction", "attr": "x2BlackList"},
                  help=("ANR is active here and may add the neighbour back when UEs report its cells. " if anr["active"] else "")
                  + "The model: 'X2 may not be set up to any neighbor RBS in the blacklist.'"),
                F("tidy", "Also remove frequency relations and frequencies that only served this neighbour", "bool", False,
                  help="Off by default: a frequency relation also steers idle-mode reselection (SIB5) without any cell relation.")]

    def _plan(self, c, t, v, p):
        a = c.read(t)
        enb_id, plmn = a.get("eNBId"), a.get("eNodeBPlmnId") or {}
        tps = c.kids(t, "TermPointToENB")
        cells = self._cells(c, t)
        for tp in tps:
            ta = c.read(tp)
            if ta.get("administrativeState") not in (None, "LOCKED"):
                p.phase("prepare", "Take the X2 link down (lock it)", role="prepare")
                p.set(tp, {"administrativeState": "LOCKED"}, ta, label=f"X2 link {rid(t)}", phase="prepare", verify=False)
        p.phase("main", "Delete the handover relations, the neighbour's cells and its X2 link")
        rel_parents = set()
        for cell in cells:
            for dn, attr, _ in c.refs_to(cell):
                if dn.startswith(t + ","):
                    continue
                if rcls(dn) == "EUtranCellRelation" and attr == "neighborCellRef":
                    p.delete(dn, label=f"Handover relation {short(parent(parent(dn)))} → {rid(cell)}")
                    rel_parents.add(parent(dn))
                else:
                    p.err(f"{short(dn)}.{attr} refers to {short(cell)}: change it first.")
        for cell in cells:
            p.delete(cell, label=f"Neighbour cell {rid(cell)}")
        for tp in tps:
            p.delete(tp, label=f"X2 link {rid(t)}")
        others = [k for k in c.kids(t) if k not in cells and k not in tps]
        if others:
            p.note("Created by the system and removed with the eNodeB: " + ", ".join(short(k).split(",")[-1] for k in others) + ".")
        p.phase("cleanup", "Delete the neighbour eNodeB", role="cleanup")
        p.delete(t, label=f"Neighbour eNodeB {enb_id} ({plmn_txt(plmn)})", phase="cleanup")
        if v.bool("blacklist", False):
            cur = c.read(ENB)
            bl = list(cur.get("x2BlackList") or [])
            entry = {"mcc": plmn.get("mcc"), "mnc": plmn.get("mnc"), "mncLength": plmn.get("mncLength") or 2, "enbId": enb_id}
            if not any(_same(x, entry) for x in bl):
                p.set(ENB, {"x2BlackList": bl + [entry]}, cur, label="ENodeBFunction X2 blacklist", phase="cleanup")
        if v.bool("tidy", False):
            gone_cells = set(cells)
            freqs = {c.a(x).get("eutranFrequencyRef") for x in cells} - {None}
            p.phase("cleanup2", "Remove frequencies nothing uses any more", role="cleanup")
            for fq in sorted(freqs):
                users = [u for u in _refs(c.a(fq).get("reservedBy"))]
                rels_left = []
                for fr in [u for u in users if rcls(u) == "EUtranFreqRelation"]:
                    cell = parent(fr)
                    own = cinfo(c, cell)["earfcn"]
                    left = [cr for cr in c.kids(fr, "EUtranCellRelation") if c.a(cr).get("neighborCellRef") not in gone_cells]
                    if not left and str(own) != str(c.a(fq).get("arfcnValueEUtranDl")):
                        p.delete(fr, label=f"Frequency relation {short(cell)} → EARFCN {c.a(fq).get('arfcnValueEUtranDl')}", phase="cleanup")
                    else:
                        rels_left.append(fr)
                other = [u for u in users if rcls(u) != "EUtranFreqRelation" and u not in gone_cells]
                if not rels_left and not other:
                    p.delete(fq, label=f"Frequency EARFCN {c.a(fq).get('arfcnValueEUtranDl')}", phase="cleanup2")
        p.summary = (f"Remove neighbour eNB {enb_id} ({plmn_txt(plmn)}): {len(cells)} cell{'s' if len(cells) != 1 else ''}, "
                     f"{len(tps)} X2 link{'s' if len(tps) != 1 else ''} and the handover relations to them.")
        p.warn("Handovers to this eNodeB stop. UEs still in its cells are not affected; UEs here hand over to it no more.")
        p.note("Every MO is deleted as its own change (the relations, cells and X2 link before the eNodeB), so undo can "
               "re-create each one with the attributes it had, the eNodeB first.")


# ======================================================================= EN-DC
def _local_gnb(c: Ctx) -> dict | None:
    """This node's own gNodeB, as the LTE side of EN-DC needs it (None without NR)."""
    cucps = c.of("GNBCUCPFunction")
    if not cucps or not c.of("NRCellDU"):
        return None
    cu = cucps[0]
    a = c.a(cu)
    pl = a.get("pLMNId") or {}
    plmn = {"mcc": _int(pl.get("mcc")), "mnc": _int(pl.get("mnc")), "mncLength": len(str(pl.get("mnc") or "00"))}
    ip = None
    for lse in c.of("LocalSctpEndpoint", cu):
        if c.a(lse).get("interfaceUsed") == "X2":
            se = c.a(lse).get("sctpEndpointRef")
            addr = (_refs(c.a(se).get("localIpAddress")) or [None])[0] if se else None
            i = _iface(c.a(addr).get("address")) if addr else None
            ip = str(i.ip) if i else None
    cells = []
    for du in c.of("NRCellDU"):
        d = c.a(du)
        sc = (_refs(d.get("nRSectorCarrierRef")) or [None])[0]
        arfcn = _int(c.a(sc).get("arfcnDL")) if sc else None
        ssb = _int(d.get("ssbFrequency")) or _int(d.get("ssbFrequencyAutoSelected"))
        cells.append({"dn": du, "cid": _int(d.get("cellLocalId")), "pci": _int(d.get("nRPCI")), "tac": _int(d.get("nRTAC")),
                      "ssb": ssb, "scs": _int(d.get("ssbSubCarrierSpacing")), "arfcn": arfcn,
                      "per": _int(d.get("ssbPeriodicity")), "off": _int(d.get("ssbOffset")) if d.get("ssbOffset") is not None else _int(d.get("ssbOffsetAutoSelected")),
                      "dur": _int(d.get("ssbDuration")) if d.get("ssbDuration") is not None else _int(d.get("ssbDurationAutoSelected"))})
    return {"cu": cu, "gnbId": _int(a.get("gNBId")), "len": _int(a.get("gNBIdLength")) or 22, "plmn": plmn, "ip": ip, "cells": cells}


def _nr_prio(c: Ctx, r: Rel, cell: str) -> tuple[int, str]:
    q = "Lrat:GUtranFreqRelation"
    d = _int(_model_default(c, q, "cellReselectionPriority"))
    d = 2 if d is None else d
    used = {_int(r.attrs(x).get("cellReselectionPriority")) for x in r.kids(cell, "EUtranFreqRelation")}
    used |= {_int(r.attrs(x).get("cellReselectionPriority")) for k in OTHER_RAT_RELS if k != "GUtranFreqRelation" for x in r.kids(cell, k)}
    used -= {None}
    if d not in used:
        return d, f"the model default ({d}); LTE and other RATs on this cell use {', '.join(map(str, sorted(used))) or 'no priority yet'}"
    free = [x for x in range(d, -1, -1) if x not in used] + [x for x in range(d + 1, 8) if x not in used]
    return (free[0] if free else d), (f"the model default {d} is already used by another RAT on this cell (model: 'equal "
                                      "priorities between RATs are not supported')")


def smtc_for(c: Ctx, per: int | None, off: int | None, dur: int | None) -> tuple[tuple, str]:
    """SMTC for an NR cell's SSB timing: the model defaults when their window covers the SSB burst, else the SSB timing."""
    qs = "Lrat:GUtranSyncSignalFrequency"
    d = tuple(_model_default(c, qs, k) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
    per, off, dur = per or 20, off or 0, dur or 1
    if d[0] % per == 0 and {(off + i) % per for i in range(dur)} <= {(d[1] + i) % per for i in range(d[2])}:
        return d, (f"the model defaults ({d[0]} ms period, {d[1]} ms offset, {d[2]} ms window), whose window covers the NR "
                   f"cell's SSB burst (every {per} ms at {off} ms for {dur} ms)")
    return (per, off, dur), (f"the NR cell's SSB timing ({per} ms period, {off} ms offset, {dur} ms), because the model "
                             f"defaults' window ({d[1]}–{d[1] + d[2]} ms of {d[0]}) would miss the SSB burst")


@register
class Endc(RanTask):
    id = "endc"
    title = "Set up EN-DC (LTE anchor + NR)"
    category = CAT
    purpose = ("Let LTE cells anchor 5G NSA: the gNodeB (on this node or another), its X2 link, the NR frequency, cells and "
               "relations, the anchor cells' EN-DC settings and the EN-DC feature.")
    disruption = "service"
    keywords = "en-dc endc nsa 5g nr dual connectivity gnodeb gnb x2 anchor b1 upper layer indication lnadjgnb"
    headline = True

    def applicable(self, c):
        if not c.exists(ENB):
            return "This node has no ENodeBFunction (no LTE anchor)."
        return None if _cells(c) else "This node has no LTE cells to anchor EN-DC."

    def live(self, c, t):
        return [ENB] + _cells(c) + [d for d in [feature_dn(c, "endc")] if d]

    def intro(self, c, t):
        lg = _local_gnb(c)
        plmn, enbid = enb_ident(c)
        rows = [{"label": "This eNodeB", "value": f"eNB ID {enbid} · PLMN {plmn_txt(plmn)}"},
                {"label": "gNodeB on this node", "value": (f"gNB ID {lg['gnbId']} ({lg['len']} bits), {len(lg['cells'])} NR cells" if lg
                 else "none: choose 'On another node' below, or add NR with the NR wizard on the Radio page first")}]
        ext = c.of("ExternalGNodeBFunction")
        rows.append({"label": "External gNodeBs", "value": ", ".join(f"{rid(x)} (gNB {c.a(x).get('gNodeBId')})" for x in ext[:6]) or "none yet"})
        for dn in _cells(c):
            a = c.a(dn)
            rows.append({"label": cell_title(cinfo(c, dn)), "value": f"endcAllowedPlmnList {_fmt([plmn_txt(x) for x in a.get('endcAllowedPlmnList') or []])}"
                         f" · upper layer indication {a.get('primaryUpperLayerInd')} · NR relations {len(c.kids(dn, 'GUtranFreqRelation'))}"})
        rows.append({"label": "Feature", "value": feature_line(c, ["endc"])})
        return rows

    def groups(self, c, t):
        g = [{"key": "gnb", "title": "The gNodeB", "sub": "Where it is and how to reach it over X2"},
             {"key": "nrf", "title": "Its NR frequency", "sub": "The SSB frequency and timing are derived; override only if you know better"}]
        for i in range(1, NR_SLOTS + 1):
            g.append({"key": f"n{i}", "title": f"NR cell {i}", "sub": "Cell ID and PCI" if i == 1 else "Appears when the previous cell has an ID"})
        g.append({"key": "anchors", "title": "LTE anchor cells", "sub": "The cells that add NR for EN-DC UEs"})
        return g

    def fields(self, c, t):
        lg = _local_gnb(c)
        plmn, _ = enb_ident(c)
        a = c.a(ENB)
        via_s1 = bool(a.get("endcX2IpAddrViaS1Active"))
        qg, qs, qx = "Lrat:ExternalGNodeBFunction", "Lrat:GUtranSyncSignalFrequency", "Lrat:ExternalGUtranCell"
        ext_sh = {"key": "mode", "eq": "external"}
        len_default = _int(c.a(f"{ENB},AnrFunction=1,AnrFunctionNR=1").get("gNodebIdLength")) or 22
        out = [
            F("mode", "The gNodeB is", "choice", "local" if lg else "external", group="gnb", options=[
                opt("local", "On this node", f"gNB ID {lg['gnbId']}: everything is taken from its configuration" if lg else None,
                    disabled=None if lg else "This node has no gNodeB (no GNBCUCPFunction / NR cell): add NR with the NR wizard on "
                    "the Radio page first; its EN-DC option stages this LTE side too."),
                opt("external", "On another node", "Enter its gNB ID, PLMN, X2 address, NR frequency and cells")]),
            AF(c, qg, "gNodeBId", "gnbId", "gNB ID", None, group="gnb", show_if=ext_sh),
            AF(c, qg, "gNodeBIdLength", "gnbLen", "gNB ID length (bits)", len_default, group="gnb", show_if=ext_sh,
               help=f"Prefilled from AnrFunctionNR=1.gNodebIdLength ({len_default})."),
            F("plmn", "PLMN (MCC-MNC)", "text", plmn_txt(plmn), group="gnb", show_if=ext_sh, doc={"q": qg, "attr": "gNodeBPlmnId"},
              help="Prefilled with this eNodeB's PLMN."),
            AF(c, "Lrat:TermPointToGNB", "ipAddress", "ip", "gNodeB X2 address", "", group="gnb", kind="ip", show_if=ext_sh,
               required=not via_s1, help="The gNodeB's EN-DC X2 (SCTP) address." + (" Optional: EN-DC X2 addresses over S1 is on." if via_s1 else "")),
            F("arfcn", "NR-ARFCN of the carrier", "int", None, min=0, max=3279165, group="nrf", show_if=ext_sh,
              doc={"q": "GNBDU:NRSectorCarrier", "attr": "arfcnDL"}, help="The gNodeB's NRSectorCarrier.arfcnDL (the carrier centre)."),
            F("bw", "Carrier bandwidth (optional)", "int", None, min=5, max=400, group="nrf", show_if=ext_sh, required=False, unit="MHz",
              placeholder="typical for the band", help="Only used to place the SSB when you do not give it."),
            F("ssb", "SSB NR-ARFCN (optional)", "int", None, min=0, max=3279165, group="nrf", show_if=ext_sh, required=False,
              doc={"q": qs, "attr": "arfcn"}, help="The gNodeB's NRCellDU.ssbFrequency (or ssbFrequencyAutoSelected). Empty: the sync-raster "
              "point nearest the carrier centre."),
            F("band", "NR band (optional)", "int", None, min=1, max=512, group="nrf", show_if=ext_sh, required=False,
              doc={"q": qs, "attr": "band"}, help="Empty: from the NR-ARFCN."),
            AF(c, qs, "smtcPeriodicity", "smtcPer", "SMTC periodicity", _model_default(c, qs, "smtcPeriodicity"), group="nrf", show_if=ext_sh),
            AF(c, qs, "smtcOffset", "smtcOff", "SMTC offset", _model_default(c, qs, "smtcOffset"), group="nrf", show_if=ext_sh),
            AF(c, qs, "smtcDuration", "smtcDur", "SMTC duration", _model_default(c, qs, "smtcDuration"), group="nrf", show_if=ext_sh),
        ]
        for i in range(1, NR_SLOTS + 1):
            g, sh = f"n{i}", _slot_show("n", i, "mode", "external")
            out += [AF(c, qx, "localCellId", f"n{i}.cellId", "NR cell ID", None, group=g, show_if=sh, required=i == 1,
                       help="The NR cell's cellLocalId on the gNodeB."),
                    F(f"n{i}.pci", "NR PCI", "int", None, min=0, max=1007, group=g, show_if=sh, doc={"q": qx, "attr": "physicalLayerCellIdGroup"},
                      help="0–1007; the wizard sets the cell ID group and sub cell ID."),
                    AF(c, qx, "nRTAC", f"n{i}.tac", "NR TAC (optional)", None, group=g, show_if=sh, required=False,
                       help="Empty: learnt over X2 (model: 'Configured automatically through X2 interface').")]
        for dn in _cells(c):
            ci = cinfo(c, dn)
            out.append(F(ckey("anchor", dn), f"Anchor {cell_title(ci)}", "bool", True, group="anchors", help=cell_sub(ci)))
        out += [F("uli", "Show the 5G indicator in the anchor cells (upperLayerIndication in SIB2)", "bool", True, group="anchors",
                  doc={"q": "Lrat:EUtranCellFDD", "attr": "primaryUpperLayerInd"}),
                F("unlock", "Bring the X2 link up right away", "bool", True, group="anchors",
                  help="The X2 termination point is created locked (its address can only be set while locked) and unlocked last.")]
        return out

    def _plan(self, c, t, v, p):
        need_feature(c, p, "endc", "EN-DC", True)
        mode = v.choice("mode", {"local", "external"}, default="external")
        if not mode:
            return
        qs = "Lrat:GUtranSyncSignalFrequency"
        carriers: list[dict] = []      # one GUtranSyncSignalFrequency each: {ssb, scs, band, smtc, why, cells}
        if mode == "local":
            lg = _local_gnb(c)
            if not lg:
                p.err("This node has no gNodeB: add NR with the NR wizard on the Radio page first.", "mode")
                return
            gnb_id, gnb_len, plmn, ip = lg["gnbId"], lg["len"], lg["plmn"], lg["ip"]
            derived_from = f"this node's gNodeB ({short(lg['cu'])} and its NRCellDU)"
            if gnb_id is None or not plmn.get("mcc"):
                p.err(f"{short(lg['cu'])} has no gNBId / pLMNId.", "mode")
                return
            if not ip:
                p.err("The gNodeB's CU-CP has no X2 local SCTP endpoint with an address (EndpointResource / LocalSctpEndpoint "
                      "with interfaceUsed X2): add it with the NR wizard first.", "mode")
                return
            for x in lg["cells"]:
                if not x["ssb"] or not x["scs"] or x["cid"] is None or x["pci"] is None:
                    p.warn(f"{short(x['dn'])} has no SSB frequency, SSB subcarrier spacing, cellLocalId or nRPCI yet (unlocked "
                           "once, the node selects the SSB): it is left out.")
                    continue
                car = next((k for k in carriers if (k["ssb"], k["scs"]) == (x["ssb"], x["scs"])), None)
                if not car:
                    bands = nr_bands_at(x["arfcn"]) if x["arfcn"] else nr_bands_at(x["ssb"])
                    smtc, why = smtc_for(c, x["per"], x["off"], x["dur"])
                    car = {"ssb": x["ssb"], "scs": x["scs"], "band": bands[0][0] if bands else None, "smtc": smtc, "why": why, "cells": []}
                    carriers.append(car)
                car["cells"].append({"cid": x["cid"], "pci": x["pci"], "tac": x["tac"], "slot": "mode"})
            if not carriers:
                p.err("The gNodeB on this node has no NR cell with an SSB frequency yet.", "mode")
                return
        else:
            derived_from = "you"
            gnb_id = v.int("gnbId", 0, 4294967295)
            gnb_len = v.int("gnbLen", 22, 32)
            plmn = parse_plmn(v, "plmn")
            via_s1 = bool(c.read(ENB).get("endcX2IpAddrViaS1Active"))
            ip = v.ip("ip", required=not via_s1)
            arfcn = v.int("arfcn", 0, 3279165)
            bw = v.int("bw", 1, 400, required=False)
            ssb = v.int("ssb", 0, 3279165, required=False)
            band = v.int("band", 1, 512, required=False)
            dflt = tuple(_model_default(c, qs, k) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
            per = v.int("smtcPer", ranges=[[5, 5], [10, 10], [20, 20], [40, 40], [80, 80], [160, 160]], default=dflt[0])
            off = v.int("smtcOff", 0, 159, default=dflt[1])
            dur = v.int("smtcDur", 1, 5, default=dflt[2])
            if None in (gnb_id, gnb_len, arfcn, per, off, dur) or plmn is None or p.errors:
                return
            if gnb_id > 2 ** gnb_len - 1:
                p.err(f"With {gnb_len} bits the gNB ID is at most {2 ** gnb_len - 1} (model: 'gNodeBId =< (2^gNodeBIdLength)-1').", "gnbId")
                return
            if per <= off:
                p.err("The SMTC offset must be less than the periodicity (model: 'smtcPeriodicity > smtcOffset').", "smtcOff")
                return
            bands = [nr_band(band)] if band and nr_band(band) else nr_bands_at(arfcn)
            if band and not nr_band(band):
                p.warn(f"Band n{band} is not in this wizard's band table: check the subcarrier spacing it gets.")
            if not bands and not band:
                p.err(f"NR-ARFCN {arfcn} ({nr_mhz(arfcn):.2f} MHz) is not in an NR band this wizard knows: give the band.", "arfcn")
                return
            b = bands[0] if bands and bands[0] else None
            if band is None and b:
                band = b[0]
                p.derive("NR band", f"n{band}" + (f" (also in {', '.join('n' + str(x[0]) for x in bands[1:])})" if len(bands) > 1 else ""),
                         f"NR-ARFCN {arfcn} is {nr_mhz(arfcn):.2f} MHz (3GPP TS 38.104); the first band that holds it.")
            klass = nr_class(b) if b else ("High-Band" if nr_mhz(arfcn) > 24000 else "Mid-Band")
            scs = SCS_OF_CLASS[klass]
            p.derive("SSB subcarrier spacing (smtcScs)", f"{scs} kHz", f"n{band} is a {klass} band; the gNodeB model: 'Must be 15 for "
                     "Low-Band cells, 30 for Mid-Band cells, and 120 for High-Band cells' (NRCellDU.subCarrierSpacing). The LTE model: "
                     "'When NR frequency is under 6 GHz, only values 15 or 30'.")
            if ssb is None:
                if not bw:
                    bw = 20 if b and b[1] == "FDD" else 40 if band == 48 else 100 if scs != 120 else 100
                ssb = suggest_ssb(arfcn, bw, scs)
                if ssb is None:
                    p.err(f"No SSB position fits a {bw} MHz carrier at NR-ARFCN {arfcn}: give the SSB NR-ARFCN.", "ssb")
                    return
                p.derive("SSB NR-ARFCN", ssb, f"The sync-raster point (GSCN {gscn(ssb)}) nearest the centre of a {bw} MHz carrier at "
                         f"NR-ARFCN {arfcn} (3GPP TS 38.104 5.4.3). Check it against the gNodeB's NRCellDU ssbFrequency / "
                         "ssbFrequencyAutoSelected: UEs only find the NR cell on its real SSB frequency.")
            elif not on_sync_raster(ssb):
                p.err(f"{ssb} is not on the NR synchronization raster (3GPP TS 38.104 5.4.3).", "ssb")
                return
            why = ("the model defaults" if (per, off, dur) == dflt else "your values") + f" ({per} ms period, {off} ms offset, {dur} ms window)"
            car = {"ssb": ssb, "scs": scs, "band": band, "smtc": (per, off, dur), "why": why, "cells": []}
            for i in range(1, NR_SLOTS + 1):
                k = f"n{i}"
                if i > 1 and v.v.get(f"{k}.cellId") in (None, ""):
                    continue
                cid = v.int(f"{k}.cellId", 0, 16383)
                pci = v.int(f"{k}.pci", 0, 1007)
                tac = v.int(f"{k}.tac", 0, 16777215, required=False)
                if cid is None or pci is None:
                    continue
                if cid > 2 ** (36 - gnb_len) - 1:
                    p.err(f"With a {gnb_len}-bit gNB ID the cell ID is at most {2 ** (36 - gnb_len) - 1} "
                          "(model: 'localCellId =< (2^(36-ExternalGNodeBFunction::gNodeBIdLength))-1').", f"{k}.cellId")
                if any(x["cid"] == cid for x in car["cells"]):
                    p.err(f"NR cell ID {cid} is given twice.", f"{k}.cellId")
                car["cells"].append({"cid": cid, "pci": pci, "tac": tac, "slot": k})
            if p.errors:
                return
            if not car["cells"]:
                p.err("Give at least the first NR cell.", "n1.cellId")
                return
            carriers.append(car)
        anchors = [dn for dn in _cells(c) if v.bool(ckey("anchor", dn), True)]
        if not anchors:
            p.err("Tick at least one LTE anchor cell.", ckey("anchor", _cells(c)[0]))
            return
        r = Rel(c, p, "main")
        p.phase("main", "Create the NR frequency, the gNodeB, its X2 link and cells, the relations and the anchor settings")
        # 1) the G-UTRA network container
        gnets = c.of("GUtraNetwork")
        gnet = gnets[0] if gnets else f"{ENB},GUtraNetwork=1"
        if not gnets:
            r.create(gnet, {}, "G-UTRA network (holds the NR frequencies and gNodeBs)")
            p.derive("GUtraNetwork=1", "new", "The NR frequencies and external gNodeBs live under it; ENodeBFunction has none yet "
                                              "(model: 0..1 under ENodeBFunction).")
        # 2) the SSB frequencies
        dflt = tuple(_model_default(c, qs, k) for k in ("smtcPeriodicity", "smtcOffset", "smtcDuration"))
        for car in carriers:
            ssb, scs, (per, off, dur) = car["ssb"], car["scs"], car["smtc"]
            sf = next((d for d in r.kids(gnet, "GUtranSyncSignalFrequency")
                       if [str(r.attrs(d).get(k)) for k in ("arfcn", "smtcScs", "smtcPeriodicity", "smtcOffset", "smtcDuration")]
                       == [str(x) for x in (ssb, scs, per, off, dur)]), None)
            if sf:
                p.note(f"The NR SSB frequency {ssb} exists as {short(sf)}: reused.")
            else:
                if not r.room(gnet, "GUtranSyncSignalFrequency", f"NR-ARFCN {ssb}"):
                    return
                want = f"{ssb}-{scs}" if (per, off, dur) == dflt else f"{ssb}-{scs}-{per}-{off}-{dur}"
                sf = r.free_id(gnet, "GUtranSyncSignalFrequency", want)
                r.create(sf, {"arfcn": ssb, "band": car["band"], "smtcScs": scs, "smtcPeriodicity": per, "smtcOffset": off,
                              "smtcDuration": dur}, f"NR SSB frequency {ssb} ({nr_mhz(ssb):.2f} MHz, n{car['band']}, {scs} kHz)")
                p.derive(f"GUtranSyncSignalFrequency={rid(sf)}", f"arfcn {ssb}, band n{car['band']}, SCS {scs} kHz, SMTC {per}/{off}/{dur} ms",
                         "The model says arfcn, smtcScs, smtcPeriodicity, smtcOffset and smtcDuration 'Must match "
                         "GUtranSyncSignalFrequencyId', so the name carries them: <arfcn>-<scs> with the model's default SMTC (as the "
                         f"NR wizard names it), <arfcn>-<scs>-<period>-<offset>-<window> otherwise. SMTC: {car['why']}.")
            car["sf"] = sf
        # 3) the external gNodeB and its X2 link
        ext = next((x for x in c.of("ExternalGNodeBFunction")
                    if str(c.a(x).get("gNodeBId")) == str(gnb_id) and _same(c.a(x).get("gNodeBPlmnId"), plmn)), None)
        if ext:
            p.note(f"gNB {gnb_id} already exists as {short(ext)}: reused, only what is missing is added.")
            if str(c.a(ext).get("gNodeBIdLength")) != str(gnb_len):
                p.err(f"{short(ext)} has gNodeBIdLength {c.a(ext).get('gNodeBIdLength')} (restricted: set only at creation); remove it "
                      "first to use another length.", "gnbLen" if mode == "external" else "mode")
                return
        else:
            if not r.room(gnet, "ExternalGNodeBFunction", "the gNodeB"):
                return
            ext = r.free_id(gnet, "ExternalGNodeBFunction", f"{plmn_compact(plmn)}-{gnb_id}")
            r.create(ext, {"gNodeBId": gnb_id, "gNodeBIdLength": gnb_len, "gNodeBPlmnId": plmn},
                     f"External gNodeB {gnb_id} ({plmn_txt(plmn)}, {gnb_len}-bit ID)")
            p.derive(f"ExternalGNodeBFunction={rid(ext)}", f"gNB ID {gnb_id}, {gnb_len} bits, PLMN {plmn_txt(plmn)}",
                     f"From {derived_from}. Named <MCC><MNC>-<gNB ID>, as the NR wizard does. gNodeBId, gNodeBIdLength and "
                     "gNodeBPlmnId are restricted: set only when it is created (model).")
        tps = r.kids(ext, "TermPointToGNB")
        tp = tps[0] if tps else f"{ext},TermPointToGNB=1"
        if not tps:
            r.create(tp, {"ipAddress": ip, "administrativeState": "LOCKED"}, f"EN-DC X2 link to gNB {gnb_id}")
            p.derive("TermPointToGNB=1", f"created LOCKED, ipAddress {ip or '(learnt over S1)'}",
                     "The model: ipAddress — 'To set this attribute, administrativeState must be LOCKED.' It is unlocked last.")
        elif ip and c.a(tp).get("ipAddress") != ip:
            if p.set(tp, {"ipAddress": ip}, c.read(tp), label=f"EN-DC X2 link to gNB {gnb_id}"):
                p.lock(tp, f"X2 link {rid(ext)}", "The model allows TermPointToGNB.ipAddress to be set only while it is LOCKED.")
        if ip:
            path, prob = cell_route(c, _x2_sctp(c, endc=True), ip)
            if prob:
                p.warn(prob, "danger")
            elif path:
                p.derive("X2 path", path, "The SCTP endpoint for EN-DC X2 (ENodeBFunction.sctpEndcX2Ref, else sctpX2Ref, else sctpRef) "
                         "and the route its router has towards the gNodeB.")
        # 4) the NR cells
        n_cells = 0
        for car in carriers:
            car["ext"] = []
            for x in car["cells"]:
                fld = x["slot"] if x["slot"] == "mode" else f"{x['slot']}.cellId"
                ex = next((d for d in r.kids(ext, "ExternalGUtranCell") if str(r.attrs(d).get("localCellId")) == str(x["cid"])), None)
                attrs = {"localCellId": x["cid"], "physicalLayerCellIdGroup": x["pci"] // 3, "physicalLayerSubCellId": x["pci"] % 3,
                         "gUtranSyncSignalFrequencyRef": car["sf"], "plmnIdList": [plmn], "nRTAC": x["tac"]}
                if ex:
                    cur = c.read(ex)
                    if cur.get("gUtranSyncSignalFrequencyRef") not in (None, car["sf"]):
                        p.err(f"NR cell {x['cid']} exists on another SSB frequency ({short(cur.get('gUtranSyncSignalFrequencyRef'))}, "
                              "restricted): remove it first.", fld)
                        continue
                    p.set(ex, {k: attrs[k] for k in ("physicalLayerCellIdGroup", "physicalLayerSubCellId")}, cur, label=f"NR cell {x['cid']}")
                else:
                    if not r.room(ext, "ExternalGUtranCell", f"NR cell {x['cid']}"):
                        continue
                    ex = r.free_id(ext, "ExternalGUtranCell", f"{gnb_id}-{x['cid']}")
                    r.create(ex, attrs, f"NR cell {x['cid']} of gNB {gnb_id} (PCI {x['pci']})")
                others = [d for d in c.of("ExternalGUtranCell") if parent(d) != ext and str(c.a(d).get("localCellId")) == str(x["cid"])]
                if others:
                    p.warn(f"localCellId {x['cid']} is also used by {short(others[0])}: the model says it 'Must be unique in RBS'.")
                car["ext"].append((x, ex))
                n_cells += 1
        if p.errors or not n_cells:
            return
        p.derive("NR cells", "; ".join(f"SSB {car['ssb']}: " + ", ".join(
            f"{x['cid']} (PCI {x['pci']}{', TAC ' + str(x['tac']) if x['tac'] is not None else ''})" for x, _ in car["ext"]) for car in carriers),
                 f"From {derived_from}. PCI = 3 × physicalLayerCellIdGroup (0–335) + physicalLayerSubCellId; plmnIdList = the "
                 "gNodeB's PLMN" + ("; nRTAC left empty is learnt over X2 (model)." if any(x["tac"] is None for car in carriers for x, _ in car["ext"]) else "."))
        # 5) per anchor cell: NR frequency relation, cell relations, EN-DC settings
        own_plmn, own_id = enb_ident(c)
        uli = v.bool("uli", True)
        live_anchor = False
        for dn in anchors:
            ci = cinfo(c, dn, live=True)
            for car in carriers:
                fr = next((d for d in r.kids(dn, "GUtranFreqRelation") if r.attrs(d).get("gUtranSyncSignalFrequencyRef") == car["sf"]), None)
                if not fr:
                    if not r.room(dn, "GUtranFreqRelation", "the NR frequency relation"):
                        continue
                    prio, why = _nr_prio(c, r, dn)
                    fr = r.free_id(dn, "GUtranFreqRelation", rid(car["sf"]))
                    attrs = {"gUtranSyncSignalFrequencyRef": car["sf"]}
                    if prio != _int(_model_default(c, "Lrat:GUtranFreqRelation", "cellReselectionPriority")):
                        attrs["cellReselectionPriority"] = prio
                    r.create(fr, attrs, f"NR frequency relation {ci['name']} → SSB {car['ssb']}")
                    p.derive(f"{ci['name']} → NR {car['ssb']}: cellReselectionPriority", prio, f"Idle-mode priority of NR on this cell: {why}.")
                for x, ex in car["ext"]:
                    if not any(r.attrs(d).get("neighborCellRef") == ex for d in r.kids(fr, "GUtranCellRelation")):
                        if r.room(fr, "GUtranCellRelation", f"NR cell {x['cid']}"):
                            r.create(r.free_id(fr, "GUtranCellRelation", f"{gnb_id}-{x['cid']}"), {"neighborCellRef": ex},
                                     f"NR relation {ci['name']} → gNB {gnb_id} cell {x['cid']}")
            a = ci["a"]
            want: dict[str, Any] = {}
            lst = list(a.get("endcAllowedPlmnList") or [])
            if not any(_same(x, own_plmn) for x in lst):
                want["endcAllowedPlmnList"] = lst + [own_plmn]
                p.derive(f"{ci['name']} endcAllowedPlmnList", _fmt([plmn_txt(x) for x in lst + [own_plmn]]),
                         "The model: 'PLMN ID allowed to use EN-DC. If empty, EN-DC not allowed in cell.' This eNodeB's PLMN is added.")
                live_anchor = live_anchor or ci["admin"] == "UNLOCKED"
            if uli:
                if a.get("upperLayerAutoConfEnabled") in (True, "true"):
                    p.note(f"{ci['name']}: upperLayerAutoConfEnabled is on, so the node sets upperLayerIndication itself "
                           "(model: primaryUpperLayerInd 'Only takes effect if upperLayerAutoConfEnabled=false').")
                elif a.get("primaryUpperLayerInd") != "ON":
                    want["primaryUpperLayerInd"] = "ON"
                    p.derive(f"{ci['name']} primaryUpperLayerInd", "ON", "The model: 'Whether upperLayerIndication is set for PLMN identified "
                             "by ENodeBFunction::eNodeBPlmnId. The upperLayerIndication is broadcast in SIB2.' Phones show the 5G icon.")
            if want:
                p.set(dn, want, a, label=f"{ci['name']} EN-DC settings")
            if (ci["admin"], ci["oper"]) != ("UNLOCKED", "ENABLED"):
                p.warn(f"{cell_title(ci)} is {str(ci['admin']).lower()} / {str(ci['oper']).lower()}: it anchors EN-DC only once "
                       "it is unlocked and enabled.")
            if not any(c.kids(m, "ReportConfigB1GUtra") for m in c.kids(dn, "UeMeasControl")):
                p.warn(f"{ci['name']} has no ReportConfigB1GUtra (the B1 measurement for NR) under UeMeasControl: UEs are not asked "
                       "to measure NR.")
        if live_anchor:
            p.warn("The model on endcAllowedPlmnList: 'Changing this attribute can cause loss of traffic.' (takes effect for new "
                   "connections).")
            p.raise_to("service")
        # 6) the feature, then the X2 link up
        if v.bool("unlock", True) and (tp not in c.mos or c.a(tp).get("administrativeState") != "UNLOCKED") and not p.locks:
            p.phase("services", "Bring the EN-DC X2 link up", role="services")
            p.set(tp, {"administrativeState": "UNLOCKED"}, {"administrativeState": c.a(tp).get("administrativeState") or "LOCKED"},
                  label=f"EN-DC X2 link to gNB {gnb_id}", phase="services")
            _drop_verify(p, tp, "administrativeState")
        x2_local = None
        sctp = _x2_sctp(c, endc=True)
        la = (_refs(c.a(sctp).get("localIpAddress")) or [None])[0] if sctp else None
        if la:
            i = _iface(c.a(la).get("address"))
            x2_local = str(i.ip) if i else None
        p.derive("For the gNodeB side", f"eNB ID {own_id}, PLMN {plmn_txt(own_plmn)}, X2 address {x2_local or '—'}"
                 + (f" (SCTP port {c.a(sctp).get('portNumber')})" if sctp else ""),
                 "What the gNodeB needs to reach this eNodeB. An Ericsson gNodeB creates its side when this X2 link comes up "
                 "(GNBCUCP model: 'When created by the system, the RDN of this MO is ExternalENodeBFunction=auto<mcc>_<mnc>_<mncLength>_<eNodeBId>').")
        bands = sorted({car["band"] for car in carriers if car["band"]})
        p.summary = (f"EN-DC with gNB {gnb_id} ({plmn_txt(plmn)}{', on this node' if mode == 'local' else ''}): NR SSB "
                     + ", ".join(f"{car['ssb']} (n{car['band']})" for car in carriers)
                     + f", {n_cells} NR cell{'s' if n_cells != 1 else ''}, anchored by {', '.join(cinfo(c, d)['name'] for d in anchors)}.")
        p.note("EN-DC also needs the core to allow it (the MME / HSS must not restrict NR for the subscriber) and UEs that support "
               f"the band combination of the anchor band and {', '.join('n' + str(b) for b in bands) or 'the NR band'}.")


# ======================================================================= modulation (QAM)
DL_OPTS = [("keep", "Leave as it is"), ("64", "Up to 64-QAM"), ("256", "Up to 256-QAM")]
UL_OPTS = [("keep", "Leave as it is"), ("16", "Up to 16-QAM"), ("64", "Up to 64-QAM"), ("256", "Up to 256-QAM")]


def lte_dl(a: dict) -> str:
    return "256" if a.get("dl256QamEnabled") in (True, "true") else "64"


def lte_ul(a: dict) -> str:
    on = lambda k: a.get(k) in (True, "true")  # noqa: E731
    return "256" if on("ul256qamEnabled") and on("ul64qamEnabled") else "64" if on("ul64qamEnabled") else "16"


def nr_dl(a: dict) -> str:
    return "256" if a.get("dl256QamEnabled") in (True, "true") else "64"


def nr_ul(a: dict) -> str:
    return "256" if a.get("ul256QamEnabled") in (True, "true") else "64"


def _nr_cell_class(c: Ctx, du: str) -> str | None:
    sc = (_refs(c.a(du).get("nRSectorCarrierRef")) or [None])[0]
    arfcn = _int(c.a(sc).get("arfcnDL")) if sc else None
    b = nr_bands_at(arfcn) if arfcn else []
    return nr_class(b[0]) if b else None


@register
class Modulation(RanTask):
    id = "modulation"
    title = "Change uplink / downlink modulation (QAM)"
    category = "LTE cells"
    purpose = ("Choose the highest modulation per direction (LTE: DL 64 / 256-QAM, UL 16 / 64 / 256-QAM; NR: 64 / 256-QAM) "
               "for the cells you pick, with the licences each needs.")
    disruption = "service"
    keywords = "qam modulation 256qam 64qam 16qam uplink downlink higher order hom dl256qamenabled ul64qamenabled ul256qamenabled"

    def applicable(self, c):
        return None if _cells(c) or c.of("NRCellDU") else "This node has no LTE or NR cells."

    def live(self, c, t):
        return _cells(c) + c.of("NRCellDU")

    def intro(self, c, t):
        rows = []
        for dn in _cells(c):
            ci = cinfo(c, dn)
            a = ci["a"]
            rows.append({"label": cell_title(ci), "value": f"DL up to {lte_dl(a)}-QAM (dl256QamStatus {a.get('dl256QamStatus')}) · "
                         f"UL up to {lte_ul(a)}-QAM · puschPwrOffset64qam {a.get('puschPwrOffset64qam')} dB, puschPwrOffset256qam "
                         f"{a.get('puschPwrOffset256qam')} dB · {str(ci['admin']).lower()}"})
        rows.append({"label": "LTE licences", "value": feature_line(c, ["dl256", "ul64", "ul256"])})
        nr = c.of("NRCellDU")
        if nr:
            for du in nr:
                a = c.a(du)
                rows.append({"label": f"NRCellDU={rid(du)}", "value": f"DL up to {nr_dl(a)}-QAM · UL up to {nr_ul(a)}-QAM · "
                             f"{str(a.get('administrativeState')).lower()}"})
        else:
            rows.append({"label": "NR cells", "value": "not applicable: this node has no NR (no GNBDUFunction / NRCellDU)"})
        return rows

    def fields(self, c, t):
        out = []
        cells = _cells(c)
        q = "Lrat:EUtranCellFDD"
        if cells:
            out += [F("dl", "LTE downlink", "enum", "keep",
                      options=[opt(k, lbl) for k, lbl in DL_OPTS], doc={"q": q, "attr": "dl256QamEnabled"},
                      help="256-QAM needs the 256-QAM Downlink licence and a cell that reports dl256QamStatus SUPPORTED."),
                    F("ul", "LTE uplink", "enum", "keep",
                      options=[opt(k, lbl) for k, lbl in UL_OPTS], doc={"q": q, "attr": "ul64qamEnabled"},
                      help="64-QAM needs the 64-QAM Uplink licence; 256-QAM also the 256-QAM Uplink licence.")]
            for dn in cells:
                ci = cinfo(c, dn)
                out.append(F(ckey("cell", dn), f"Change {cell_title(ci)}", "bool", True,
                             help=f"now DL {lte_dl(ci['a'])}-QAM, UL {lte_ul(ci['a'])}-QAM · {cell_sub(ci)}"))
            out.append(F("apply_now", "Apply it now: lock and unlock each cell that is on the air", "bool", True,
                         help="The model: dl256QamEnabled and ul64qamEnabled take effect at 'Cell lock/unlock', ul256qamEnabled at "
                              "'Next cell unlock'. Unticked, the change waits for the next lock/unlock."))
        nr = c.of("NRCellDU")
        if nr:
            qn = "GNBDU:NRCellDU"
            out += [F("nr_dl", "NR downlink", "enum", "keep",
                      options=[opt(k, lbl) for k, lbl in DL_OPTS], doc={"q": qn, "attr": "dl256QamEnabled"},
                      help="Changing it needs the NR cell locked (model precondition): the task locks and restores it."),
                    F("nr_ul", "NR uplink", "enum", "keep",
                      options=[opt(k, lbl) for k, lbl in DL_OPTS], doc={"q": qn, "attr": "ul256QamEnabled"})]
            for du in nr:
                out.append(F(f"nrcell.{rid(du)}", f"Change NRCellDU={rid(du)}", "bool", True))
        return out

    def _plan(self, c, t, v, p):
        dl = v.choice("dl", {k for k, _ in DL_OPTS}, required=False, default="keep") if _cells(c) else "keep"
        ul = v.choice("ul", {k for k, _ in UL_OPTS}, required=False, default="keep") if _cells(c) else "keep"
        ndl = v.choice("nr_dl", {k for k, _ in DL_OPTS}, required=False, default="keep") if c.of("NRCellDU") else "keep"
        nul = v.choice("nr_ul", {k for k, _ in DL_OPTS}, required=False, default="keep") if c.of("NRCellDU") else "keep"
        if p.errors:
            return
        # the licences the chosen modulation needs, first (the values step lists them while you choose)
        if dl == "256":
            need_feature(c, p, "dl256", "downlink 256-QAM", True, field="dl")
        if ul in ("64", "256"):
            need_feature(c, p, "ul64", "uplink 64-QAM", True, field="ul")
        if ul == "256":
            need_feature(c, p, "ul256", "uplink 256-QAM", True, field="ul")
        if nul == "256" and c.of("NRCellDU"):
            need_feature(c, p, "nr_ul256", "NR uplink 256-QAM (model: 'Only applicable if license for 256QamUlLowMidBand is present')",
                         True, field="nr_ul")
        apply_now = v.bool("apply_now", True)
        sel = [dn for dn in _cells(c) if v.bool(ckey("cell", dn), True)]
        nsel = [du for du in c.of("NRCellDU") if v.bool(f"nrcell.{rid(du)}", True)]
        if dl == ul == ndl == nul == "keep":
            p.err("Choose a modulation for at least one direction.", "dl" if _cells(c) else "nr_dl")
            return
        if (dl != "keep" or ul != "keep") and not sel and (ndl == nul == "keep" or not nsel):
            p.err("Tick at least one cell.")
            return
        q = "Lrat:EUtranCellFDD"
        p.phase("main", "Set the modulation")
        changed = []
        for dn in sel if (dl != "keep" or ul != "keep") else []:
            ci = cinfo(c, dn, live=True)
            a = ci["a"]
            want: dict[str, Any] = {}
            if dl != "keep":
                want["dl256QamEnabled"] = dl == "256"
                if dl == "256" and a.get("dl256QamStatus") == "NOT_SUPPORTED":
                    p.warn(f"{cell_title(ci)} reports dl256QamStatus NOT_SUPPORTED (model: '256 QAM in DL cannot be supported in the "
                           "cell'): enabling it there has no effect.")
            if ul != "keep":
                want["ul64qamEnabled"] = ul in ("64", "256")
                want["ul256qamEnabled"] = ul == "256"
            if p.set(dn, want, a, label=f"{cell_title(ci)} modulation"):
                changed.append(ci)
                if ci["admin"] == "UNLOCKED" and apply_now:
                    p.lock(dn, ci["name"], "The model: dl256QamEnabled / ul64qamEnabled take effect at 'Cell lock/unlock' and "
                                           "ul256qamEnabled at 'Next cell unlock': the task locks the cell and puts it back so the "
                                           "new modulation applies now.")
                elif ci["admin"] == "UNLOCKED":
                    p.warn(f"{cell_title(ci)}: the new modulation applies at the next lock/unlock of the cell.")
            if ul == "256" and _int(a.get("puschPwrOffset256qam")) == 0:
                p.note(f"{ci['name']}: puschPwrOffset256qam is 0 dB (left as it is). The model: '" +
                       _desc(c, q, "puschPwrOffset256qam", 140) + "'")
        if ul == "256":
            p.derive("UL 256-QAM", "ul64qamEnabled true + ul256qamEnabled true", "Uplink 256-QAM is configured on top of uplink 64-QAM.")
        if ul == "16":
            p.derive("UL 16-QAM", "ul64qamEnabled false, ul256qamEnabled false", "Without 64-QAM the uplink uses at most 16-QAM.")
        # NR
        nr_changed = []
        for du in nsel if (ndl != "keep" or nul != "keep") else []:
            a = c.read(du)
            klass = _nr_cell_class(c, du)
            want = {}
            if ndl != "keep":
                if ndl == "256" and klass == "High-Band":
                    p.err(f"NRCellDU={rid(du)} is High-Band: the model says dl256QamEnabled is 'Not applicable in High-Band cells'.", "nr_dl")
                    continue
                want["dl256QamEnabled"] = ndl == "256"
            if nul != "keep":
                if nul == "256" and klass == "High-Band":
                    p.err(f"NRCellDU={rid(du)} is High-Band: the model says ul256QamEnabled 'For High-Band cells, value must be false'.", "nr_ul")
                    continue
                want["ul256QamEnabled"] = nul == "256"
            if p.set(du, want, a, label=f"NRCellDU={rid(du)} modulation"):
                nr_changed.append(du)
                if "dl256QamEnabled" in {k for d in p.diff if d["dn"] == du for k in (x["name"] for x in d["attrs"])}:
                    p.lock(du, f"NRCellDU={rid(du)}", "The model: dl256QamEnabled 'Value can only be changed if administrativeState is LOCKED'.")
        if not c.of("NRCellDU"):
            p.note("NR: not applicable, this node has no NR cells (add NR with the NR wizard on the Radio page).")
        parts = []
        if dl != "keep":
            parts.append(f"LTE DL up to {dl}-QAM")
        if ul != "keep":
            parts.append(f"LTE UL up to {ul}-QAM")
        if ndl != "keep":
            parts.append(f"NR DL up to {ndl}-QAM")
        if nul != "keep":
            parts.append(f"NR UL up to {nul}-QAM")
        names = [cell_title(ci) for ci in changed] + [f"NRCellDU={rid(x)}" for x in nr_changed]
        p.summary = ", ".join(parts) + (f" on {', '.join(names)}." if names else " (the cells already have it).")
        if not changed and not nr_changed:
            p.note("The chosen cells already have this modulation setting; only the features are checked.")
        if not p.locks and changed:
            p.disruption = "none" if all(ci["admin"] != "UNLOCKED" for ci in changed) else p.disruption
