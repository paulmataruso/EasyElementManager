"""Connected-UE inspector — live per-UE status read from the node over COLI.

The eNodeB keeps no subscriber IMSI (that lives in the core/MME); it identifies a connected UE by its
S-TMSI, C-RNTI and the MME UE-S1AP IDs. This module reads what the node *does* hold, live:

  * ``/lrat/ue print -ue -allcell -v``     — one row per active UE: identifiers, PLMN/MME codes, SPID,
                                             EN-DC capability and the serving + secondary (CA) cell list.
  * ``/lrat/ue print -bearer -allcell``    — the data radio bearers of each UE (E-RAB/QCI/ARP/GBR).
  * ``/lrat/ue print -admitted``           — admitted UE and bearer counts per cell (the cheap summary).
  * ``/lrat/ue meas -racueref N -cellid M -detailed`` and ``/lrat/ue cap …`` — per-UE radio measurements
                                             (RSRP/RSRQ/CQI/timing advance) and capabilities, fetched on
                                             demand when a row is expanded, since each is one COLI call.

COLI prints space-aligned tables; they are parsed by header-column position, which tolerates empty cells,
and the raw output is always returned alongside so the operator can see exactly what the node said. This
module only reads — it issues no ``ue enable``/``set`` (trace) commands.
"""
from __future__ import annotations

import re
import time
from typing import Any

from fastapi import APIRouter, Depends, Request

from .api import guard
from .devices import current_user, device_ctx

router = APIRouter(prefix="/api/ues", dependencies=[Depends(device_ctx)])

UE = "/lrat/ue"


def _aligned(text: str, must: tuple[str, ...]) -> tuple[list[str], list[list[str]]]:
    """Parse a space-aligned COLI table. The header is the first line containing every token in `must`;
    columns are sliced at each header token's start, which keeps empty cells aligned."""
    lines = [ln.rstrip() for ln in (text or "").split("\n")]
    hi = next((i for i, ln in enumerate(lines) if all(m in ln for m in must)), None)
    if hi is None:
        return [], []
    header = lines[hi]
    cols = [(m.group(), m.start()) for m in re.finditer(r"\S+", header)]
    names = [c[0] for c in cols]
    starts = [c[1] for c in cols] + [10 ** 9]
    rows: list[list[str]] = []
    for ln in lines[hi + 1:]:
        if not ln.strip():
            continue
        rows.append([ln[starts[i]:starts[i + 1]].strip() for i in range(len(names))])
    return names, rows


def _get(rec: dict, *contains: str) -> str:
    """Value of the first column whose header contains any of the given substrings."""
    for k, v in rec.items():
        if any(c in k for c in contains):
            return v
    return ""


def _plmn(mme_col: str) -> dict | None:
    """Pull mcc/mnc out of a '{mmeCode,mmeGi,[mcc,mnc,mncLen]}' value."""
    m = re.search(r"\[(\d+),(\d+),(\d+)\]", mme_col or "")
    if not m:
        return None
    mcc, mnc, ln = m.group(1), m.group(2), int(m.group(3))
    return {"mcc": mcc, "mnc": mnc.zfill(ln), "text": f"{mcc}-{mnc.zfill(ln)}"}


def _split_ids(v: str) -> list[str]:
    return [x for x in re.split(r"[,\s]+", (v or "").strip()) if x and x not in ("-", "[]")]


def _truthy(v: str) -> bool:
    return (v or "").strip().lower() in ("true", "yes", "active", "activated", "1", "endc", "en-dc")


def list_ues(rt: Any) -> dict:
    """List every connected UE with its identifiers and data bearers (two COLI prints, no per-UE calls)."""
    coli = rt.coli()
    ident_raw = coli.run(f"{UE} print -ue -allcell -v", timeout=40)
    bearer_raw = coli.run(f"{UE} print -bearer -allcell", timeout=40)
    admit_raw = coli.run(f"{UE} print -admitted", timeout=25)

    # --- identities ---
    inames, irows = _aligned(ident_raw, ("CellId", "RacUeRef", "Crnti"))
    ues: list[dict] = []
    for cells in irows:
        rec = dict(zip(inames, cells))
        if not (rec.get("CellId") or "").isdigit():
            continue                                  # skip footers / non-data lines
        ues.append({
            "cellId": rec.get("CellId"), "racUeRef": rec.get("RacUeRef"), "bbUeRef": rec.get("BbUeRef"),
            "crnti": rec.get("Crnti"), "stmsi": rec.get("Stmsi"),
            "s1apEnbUeId": rec.get("S1ApEnbUeId"), "s1apMmeUeId": rec.get("S1ApMmeUeId"),
            "mmeRef": rec.get("mmeRef"), "spid": rec.get("Spid"), "plmnIndex": rec.get("PlmnIndex"),
            "endc": _truthy(rec.get("ENDC", "")), "endcRaw": rec.get("ENDC"),
            "scells": _split_ids(_get(rec, "ScellIdList")),
            "ttiBundling": _truthy(rec.get("TtiBundlingEnabled", "")),
            "plmn": _plmn(_get(rec, "mmeCode")),
            "bearers": [],
        })

    # --- bearers, attached to their UE by (cell, racUeRef) ---
    bnames, brows = _aligned(bearer_raw, ("RacUeRef", "QCI"))
    by_key = {(u["cellId"], u["racUeRef"]): u for u in ues}
    bearer_total = 0
    for cells in brows:
        rec = dict(zip(bnames, cells))
        if not (rec.get("CellId") or "").isdigit():
            continue
        u = by_key.get((rec.get("CellId"), rec.get("RacUeRef")))
        b = {"erab": rec.get("E-RAB"), "srab": rec.get("S-RAB"), "arp": rec.get("ARP"),
             "qci": rec.get("QCI"), "service": _get(rec, "ServiceType"),
             "gbrDl": _get(rec, "GbrDl"), "gbrUl": _get(rec, "GbrUl"),
             "rohc": _truthy(_get(rec, "ROHCenabled"))}
        bearer_total += 1
        if u is not None:
            u["bearers"].append(b)

    # --- per-cell admitted summary ---
    anames, arows = _aligned(admit_raw, ("CellId", "#UE"))
    cells_sum = []
    for cells in arows:
        rec = dict(zip(anames, cells))
        if not (rec.get("CellId") or "").isdigit():
            continue
        cells_sum.append({"cellId": rec.get("CellId"),
                          "ues": _get(rec, "#UE"), "bearers": _get(rec, "#Bearer")})

    return {
        "ts": time.time(),
        "ues": ues,
        "cells": cells_sum,
        "counts": {"ues": len(ues), "bearers": bearer_total,
                   "endc": sum(1 for u in ues if u["endc"]),
                   "withCa": sum(1 for u in ues if u["scells"])},
        "raw": {"identities": ident_raw, "bearers": bearer_raw, "admitted": admit_raw},
    }


def _kv(text: str) -> list[dict]:
    """Best-effort key/value extraction from a COLI detail block (label : value or label  value)."""
    out: list[dict] = []
    for ln in (text or "").split("\n"):
        ln = ln.rstrip()
        if not ln.strip():
            continue
        m = re.match(r"\s*([A-Za-z][\w .()/%+-]*?)\s*[:=]\s*(.+?)\s*$", ln)
        if not m:
            m = re.match(r"\s*([A-Za-z][\w .()/%+-]*?)\s{2,}(\S.*?)\s*$", ln)
        if m and len(m.group(1)) <= 48:
            out.append({"label": m.group(1).strip(), "value": m.group(2).strip()})
    return out


def ue_detail(rt: Any, cell_id: str, ref: str) -> dict:
    """Live radio measurements + capabilities for one UE (one COLI call each)."""
    if not re.fullmatch(r"\d+", cell_id or "") or not re.fullmatch(r"\d+", ref or ""):
        raise ValueError("cellId and racUeRef must be numeric")
    coli = rt.coli()
    meas = coli.run(f"{UE} meas -racueref {ref} -cellid {cell_id} -detailed", timeout=30)
    cap = coli.run(f"{UE} cap -racueref {ref} -cellid {cell_id}", timeout=30)
    gone = re.search(r"not active", meas, re.I) is not None
    return {"cellId": cell_id, "racUeRef": ref, "active": not gone,
            "meas": _kv(meas) if not gone else [], "capText": "" if gone else cap,
            "raw": {"meas": meas, "cap": cap}}


# ---------------------------------------------------------------------------------------------- API
@router.get("")
@guard
def ep_list(request: Request):
    return list_ues(request.state.rt)


@router.get("/{cell_id}/{ref}")
@guard
def ep_detail(request: Request, cell_id: str, ref: str, user: str = Depends(current_user)):
    return ue_detail(request.state.rt, cell_id, ref)
