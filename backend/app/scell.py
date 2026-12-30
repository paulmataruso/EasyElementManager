"""Carrier Aggregation / Supplementary-Downlink (SDL) module.

Makes one cell the PCell (anchor) and another a Secondary Cell (SCell), optionally
downlink-only, by staging a reviewable changeset — nothing here applies to the node.

Model path (RadioNode / Lrat MOM, confirmed on BBU5216):
  ENodeBFunction=1
    ├─ EUtraNetwork=1 → EUtranFrequency=<id>         (arfcnValueEUtranDl; freqBand is read-only/derived)
    ├─ EUtranCell{FDD,TDD}=<id>                       (isDlOnly: plain writable boolean)
    │    └─ EUtranFreqRelation=<id>  (eutranFrequencyRef → EUtranFrequency)   [under the PCell]
    │         └─ EUtranCellRelation=<id>              (neighborCellRef → SCell; sCellCandidate; asmSCellDlOnlyAllowed)
    └─ CarrierAggregationFunction=1                   (dlOnlySCellPriorityEnabled; fddTddSCellPriority)

So "PCell + DL-only SCell" = under the PCell, a freq relation to the SCell's frequency, and a
cell relation to the SCell flagged ONLY_ALLOWED_FOR_DL / DL_ONLY, plus isDlOnly=true on the SCell.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request

from . import diag
from .devices import device_ctx

router = APIRouter(prefix="/api/scell", dependencies=[Depends(device_ctx)])

ENB = "ManagedElement=1,ENodeBFunction=1"


def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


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


def _enum(node: Any, ref: str) -> list[str]:
    try:
        ed = node.mom.enum_def({"ref": ref, "mim": "Lrat"})
        return [m.get("name") for m in (ed or {}).get("members", []) if m.get("name")]
    except Exception:
        return []


def _dl_earfcn(node: Any, mos: dict, dn: str) -> int | None:
    """The cell's downlink carrier frequency: earfcndl (FDD) or earfcn (TDD)."""
    a = _read(node, dn) or (mos.get(dn, {}).get("a") or {})
    for k in ("earfcndl", "earfcn", "arfcnValueEUtranDl"):
        v = a.get(k)
        if v is not None:
            try:
                return int(v)
            except Exception:
                pass
    return None


def _next_id(existing: list[str], under: str) -> str:
    used = {d.rsplit("=", 1)[-1] for d in existing}
    i = 1
    while str(i) in used:
        i += 1
    return str(i)


def _cell_info(node: Any, mos: dict, dn: str) -> dict:
    a = _read(node, dn) or (mos.get(dn, {}).get("a") or {})
    return {
        "dn": dn,
        "type": _simple(dn),
        "id": dn.rsplit("=", 1)[-1],
        "earfcn": _dl_earfcn(node, mos, dn),
        "isDlOnly": a.get("isDlOnly"),
    }


# ----------------------------------------------------------------- read / recon
def overview(rt: Any) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    cells = [_cell_info(node, mos, d) for d in _find(mos, "EUtranCellFDD") + _find(mos, "EUtranCellTDD")]
    cells.sort(key=lambda c: (c["type"], c["id"]))

    freqs = []
    for d in _find(mos, "EUtranFrequency"):
        a = _read(node, d) or (mos.get(d, {}).get("a") or {})
        freqs.append({"dn": d, "id": d.rsplit("=", 1)[-1],
                      "arfcnValueEUtranDl": a.get("arfcnValueEUtranDl"), "freqBand": a.get("freqBand")})

    rels = []
    for fr in _find(mos, "EUtranFreqRelation"):
        fa = _read(node, fr) or (mos.get(fr, {}).get("a") or {})
        kids = [{"dn": cr, **{k: (_read(node, cr) or {}).get(k) for k in ("neighborCellRef", "sCellCandidate", "asmSCellDlOnlyAllowed")}}
                for cr in _find(mos, "EUtranCellRelation", under=fr)]
        rels.append({"dn": fr, "under": fr.rsplit(",", 1)[0], "eutranFrequencyRef": fa.get("eutranFrequencyRef"),
                     "cellRelations": kids})

    caf = _one(mos, "CarrierAggregationFunction")
    ca = None
    if caf:
        a = _read(node, caf) or (mos.get(caf, {}).get("a") or {})
        ca = {"dn": caf, "dlOnlySCellPriorityEnabled": a.get("dlOnlySCellPriorityEnabled"),
              "fddTddSCellPriority": a.get("fddTddSCellPriority")}

    return {"cells": cells, "frequencies": freqs, "freqRelations": rels, "ca": ca,
            "enums": {"sCellCandidate": _enum(node, "SCellCandidate"),
                      "asmSCellDlOnlyAllowed": _enum(node, "AsmSCellDlOnlyAllowed"),
                      "fddTddSCellPriority": _enum(node, "SCellPriority")}}


# CA modes: how each SCell is offered to UEs. "full" = normal DL+UL aggregation,
# "dl_only" = supplementary downlink (SDL), "auto" = let the node decide per UE.
MODES = {
    "full": {"isDlOnly": False, "sCellCandidate": "ALLOWED", "asm": "DL_UL"},
    "dl_only": {"isDlOnly": True, "sCellCandidate": "ONLY_ALLOWED_FOR_DL", "asm": "DL_ONLY"},
    "auto": {"isDlOnly": None, "sCellCandidate": "AUTO", "asm": "DL_UL"},
}


# ----------------------------------------------------------------- plan
def scell_plan(rt: Any, body: dict) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    pcell = body.get("pcell")
    prioritize = bool(body.get("prioritize", True))

    # accept either a list of SCell specs (all CA modes) or the legacy single scell+dlOnly
    specs = body.get("scells")
    if not specs:
        one = body.get("scell")
        mode = "dl_only" if body.get("dlOnly", True) else "full"
        specs = [{"dn": one, "mode": mode}] if one else []

    refuse: list[str] = []
    if not pcell or pcell not in mos:
        refuse.append(f"PCell '{pcell}' not found on this node.")
    elif _simple(pcell) not in ("EUtranCellFDD", "EUtranCellTDD"):
        refuse.append(f"PCell '{pcell}' is not an EUtran cell.")
    if not specs:
        refuse.append("Pick at least one SCell to aggregate.")
    seen = set()
    for s in specs:
        dn = s.get("dn")
        if not dn or dn not in mos:
            refuse.append(f"SCell '{dn}' not found on this node.")
        elif _simple(dn) not in ("EUtranCellFDD", "EUtranCellTDD"):
            refuse.append(f"SCell '{dn}' is not an EUtran cell.")
        elif dn == pcell:
            refuse.append("An SCell must be different from the PCell.")
        elif dn in seen:
            refuse.append(f"SCell '{_simple(dn)}={dn.rsplit('=',1)[-1]}' is listed twice.")
        seen.add(dn)
        if s.get("mode", "full") not in MODES:
            refuse.append(f"Unknown CA mode '{s.get('mode')}'.")
    if refuse:
        return {"ok": False, "refuse": refuse, "changes": [], "summary": {}}

    net = _one(mos, "EUtraNetwork") or f"{ENB},EUtraNetwork=1"
    changes: list[dict] = []
    notes: list[str] = []
    planned_freq: dict[int, str] = {}   # arfcn -> freq dn (existing or just-planned, to dedupe within the batch)
    planned_fr: dict[str, str] = {}     # freq dn -> freq-relation dn under the PCell
    used_fr_ids: list[str] = list(_find(mos, "EUtranFreqRelation", under=pcell))
    used_freq_ids: list[str] = list(_find(mos, "EUtranFrequency"))
    scell_types: set[str] = set()
    any_dl_only = False
    per_scell: list[dict] = []

    for s in specs:
        scell = s["dn"]
        mode = s.get("mode", "full")
        md = MODES[mode]
        s_cand = s.get("sCellCandidate") or md["sCellCandidate"]
        asm = s.get("asmSCellDlOnlyAllowed") or md["asm"]
        scell_types.add(_simple(scell))
        if md["isDlOnly"]:
            any_dl_only = True

        earfcn = _dl_earfcn(node, mos, scell)
        if earfcn is None:
            refuse.append(f"Could not determine the downlink frequency of {_simple(scell)}={scell.rsplit('=',1)[-1]}.")
            continue

        # 1) isDlOnly on the SCell, per mode (auto leaves it untouched)
        if md["isDlOnly"] is not None:
            cur = (_read(node, scell) or {}).get("isDlOnly")
            if cur is not md["isDlOnly"]:
                changes.append({"op": "set", "dn": scell, "attrs": {"isDlOnly": md["isDlOnly"]}})

        # 2) a frequency object for the SCell's DL carrier (reuse existing / already-planned)
        freq_dn = planned_freq.get(earfcn)
        if not freq_dn:
            for d in _find(mos, "EUtranFrequency"):
                a = _read(node, d) or (mos.get(d, {}).get("a") or {})
                if a.get("arfcnValueEUtranDl") == earfcn:
                    freq_dn = d
                    break
        if not freq_dn:
            fid = str(earfcn)
            if any(d.endswith(f"EUtranFrequency={fid}") for d in used_freq_ids):
                fid = _next_id(used_freq_ids, net)
            freq_dn = f"{net},EUtranFrequency={fid}"
            used_freq_ids.append(freq_dn)
            changes.append({"op": "create", "dn": freq_dn, "attrs": {"arfcnValueEUtranDl": earfcn}})
            notes.append(f"created EUtranFrequency for ARFCN {earfcn}")
        planned_freq[earfcn] = freq_dn

        # 3) freq relation UNDER the PCell pointing at that frequency (reuse / already-planned)
        fr_dn = planned_fr.get(freq_dn)
        if not fr_dn:
            for fr in _find(mos, "EUtranFreqRelation", under=pcell):
                if (_read(node, fr) or {}).get("eutranFrequencyRef") == freq_dn:
                    fr_dn = fr
                    break
        if not fr_dn:
            frid = _next_id(used_fr_ids, pcell)
            fr_dn = f"{pcell},EUtranFreqRelation={frid}"
            used_fr_ids.append(fr_dn)
            changes.append({"op": "create", "dn": fr_dn, "attrs": {"eutranFrequencyRef": freq_dn}})
            notes.append(f"created EUtranFreqRelation={frid} under PCell → ARFCN {earfcn}")
        planned_fr[freq_dn] = fr_dn

        # 4) cell relation to the SCell, carrying the mode's candidate/DL-UL flags
        rel_attrs = {"sCellCandidate": s_cand, "asmSCellDlOnlyAllowed": asm}
        existing_rel = next((cr for cr in _find(mos, "EUtranCellRelation", under=fr_dn)
                             if (_read(node, cr) or {}).get("neighborCellRef") == scell), None)
        if existing_rel:
            changes.append({"op": "set", "dn": existing_rel, "attrs": rel_attrs})
            notes.append(f"updated EUtranCellRelation → {_simple(scell)}={scell.rsplit('=',1)[-1]} ({mode})")
        else:
            crid = _next_id(_find(mos, "EUtranCellRelation", under=fr_dn), fr_dn)
            changes.append({"op": "create", "dn": f"{fr_dn},EUtranCellRelation={crid}",
                            "attrs": {"neighborCellRef": scell, **rel_attrs}})
            notes.append(f"created EUtranCellRelation → {_simple(scell)}={scell.rsplit('=',1)[-1]} ({mode})")
        per_scell.append({"scell": scell, "mode": mode, "earfcn": earfcn, "freqRelation": fr_dn,
                          "sCellCandidate": s_cand, "asmSCellDlOnlyAllowed": asm})

    if refuse:
        return {"ok": False, "refuse": refuse, "changes": [], "summary": {}}

    # 5) optional carrier-aggregation tuning
    if prioritize:
        caf = _one(mos, "CarrierAggregationFunction")
        if caf:
            ca_attrs: dict = {"dlOnlySCellPriorityEnabled": bool(any_dl_only)}
            ca_attrs["fddTddSCellPriority"] = body.get("fddTddSCellPriority") or (
                "FDD" if scell_types == {"EUtranCellFDD"} else "TDD" if scell_types == {"EUtranCellTDD"} else "NONE")
            changes.append({"op": "set", "dn": caf, "attrs": ca_attrs})
            notes.append("tuned CarrierAggregationFunction")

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

    modes_used = sorted({p["mode"] for p in per_scell})
    return {"ok": not err and bool(changes), "refuse": [], "validationError": err, "preview": prev,
            "changes": changes, "notes": notes,
            "summary": {"pcell": pcell, "scells": per_scell, "count": len(per_scell), "modes": modes_used},
            "comment": f"CA: {len(per_scell)} SCell(s) [{', '.join(modes_used)}] on "
                       f"{_simple(pcell)}={pcell.rsplit('=',1)[-1]}"}


# ----------------------------------------------------------------- break CA
def break_plan(rt: Any, body: dict) -> dict:
    """Undo carrier aggregation on a PCell: every active SCell candidate under it goes back to a
    single cell. Deactivates sCellCandidate on the cell relations and clears isDlOnly on the SCells,
    leaving the frequency and neighbour relations in place (they may also serve handover)."""
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    pcell = body.get("pcell")
    if not pcell or pcell not in mos:
        return {"ok": False, "refuse": [f"PCell '{pcell}' not found on this node."], "changes": []}

    cand = {"ALLOWED", "ONLY_ALLOWED_FOR_DL", "AUTO"}
    changes: list[dict] = []
    notes: list[str] = []
    scells: set[str] = set()
    for fr in _find(mos, "EUtranFreqRelation", under=pcell):
        for cr in _find(mos, "EUtranCellRelation", under=fr):
            a = _read(node, cr) or (mos.get(cr, {}).get("a") or {})
            if str(a.get("sCellCandidate") or "").upper() not in cand:
                continue
            sc = a.get("neighborCellRef")
            changes.append({"op": "set", "dn": cr, "attrs": {"sCellCandidate": "NOT_ALLOWED"}})
            name = f"{_simple(sc)}={sc.rsplit('=', 1)[-1]}" if sc else "SCell"
            notes.append(f"SCell candidate → NOT_ALLOWED ({name})")
            if sc and sc in mos:
                scells.add(sc)
                if (_read(node, sc) or {}).get("isDlOnly") is True:
                    changes.append({"op": "set", "dn": sc, "attrs": {"isDlOnly": False}})
                    notes.append(f"cleared isDlOnly on {name}")

    if not changes:
        return {"ok": False, "refuse": ["No active CA SCell candidates under this PCell."], "changes": []}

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
    return {"ok": not err, "refuse": [], "validationError": err, "preview": prev,
            "changes": changes, "notes": notes,
            "summary": {"pcell": pcell, "scells": sorted(scells), "count": len(scells)},
            "comment": f"Break CA on {_simple(pcell)}={pcell.rsplit('=', 1)[-1]} "
                       f"({len(scells)} SCell(s) → single cells)"}


# ----------------------------------------------------------------- endpoints
@router.get("")
def ep_overview(request: Request) -> dict:
    return overview(request.state.rt)


@router.post("/plan")
def ep_plan(request: Request, body: dict) -> dict:
    return scell_plan(request.state.rt, body or {})


@router.post("/break")
def ep_break(request: Request, body: dict) -> dict:
    return break_plan(request.state.rt, body or {})
