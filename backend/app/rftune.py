"""RF tuning advisor — interpret cell KPIs + current mobility/idle/DRX settings and recommend sane values.

The engine pairs each cell's recent performance (from the ROP/PM KPI engine in pm.py) with its live
mobility configuration (UeMeasControl report-configs) and emits recommendations. Each recommendation
carries a rationale, a confidence, the observed metric, and — where it maps to a concrete attribute — a
staged change the user can review and commit. Nothing is applied here.

Where a cell has no recent statistics, only configuration best-practice rules fire, and that is stated.
Recommendations are advisory: mobility tuning is coverage- and goal-specific, so confidences are honest
and the values are conservative, single-step nudges rather than sweeping rewrites.
"""
from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, Depends, Request

from . import diag, pm
from .devices import device_ctx

router = APIRouter(prefix="/api/rftune", dependencies=[Depends(device_ctx)])

TTT_STEPS = [0, 40, 64, 80, 100, 128, 160, 256, 320, 480, 512, 640, 1024, 1280, 2560, 5120]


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


def _next_ttt(v: int | None) -> int:
    if v is None:
        return 256
    return next((s for s in TTT_STEPS if s > v), v)


def _kpi_avg(kpi_id: str, t0: float, t1: float, cell_rdn: str) -> float | None:
    """Average of a KPI's recent per-cell samples, matched on the cell RDN tail of the PM ldn."""
    try:
        res = pm.kpi(kpi_id, t0, t1, per="mo", ldn=f"*{cell_rdn}")
    except Exception:
        return None
    vals = [v for series in res.get("series", {}).values() for _, v in series if v is not None]
    return sum(vals) / len(vals) if vals else None


def _cell_settings(node: Any, mos: dict, cell: str) -> dict:
    a = _read(node, cell)
    umc = _one(mos, "UeMeasControl", under=cell)
    out: dict = {"qRxLevMin": a.get("qRxLevMin"), "drxActive": a.get("drxActive"),
                 "umc": umc, "bestCell": None, "a5": None, "badCov": None}
    if umc:
        bc = _one(mos, "ReportConfigEUtraBestCell", under=umc)
        a5 = _one(mos, "ReportConfigA5", under=umc)
        bad = _one(mos, "ReportConfigEUtraBadCovPrim", under=umc)
        if bc:
            out["bestCell"] = {"dn": bc, **{k: _read(node, bc).get(k) for k in ("a3offset", "hysteresisA3", "timeToTriggerA3")}}
        if a5:
            out["a5"] = {"dn": a5, **{k: _read(node, a5).get(k) for k in ("hysteresisA5", "timeToTriggerA5", "a5Threshold1Rsrp")}}
        if bad:
            out["badCov"] = {"dn": bad, **{k: _read(node, bad).get(k) for k in ("a2ThresholdRsrpPrim", "hysteresisA2Prim")}}
    return out


def _rec(cell, domain, severity, confidence, title, rationale, metric=None, change=None, current=None, recommended=None):
    return {"cell": cell, "domain": domain, "severity": severity, "confidence": confidence,
            "title": title, "rationale": rationale, "metric": metric, "change": change,
            "current": current, "recommended": recommended}


def advise(rt: Any, window_hours: float = 168.0) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)

    t1 = time.time()
    t0 = t1 - window_hours * 3600.0
    try:
        has_pm = any(k.get("has_data") for k in pm.kpi_list())
    except Exception:
        has_pm = False

    cells = _find(mos, "EUtranCellFDD") + _find(mos, "EUtranCellTDD")
    report: list[dict] = []
    recs: list[dict] = []

    for cell in cells:
        rdn = cell.rsplit(",", 1)[-1]  # e.g. EUtranCellTDD=1
        s = _cell_settings(node, mos, cell)
        kp = {k: _kpi_avg(k, t0, t1, rdn) for k in
              ("accessibility", "rrc_sr", "erab_drop", "ue_ctx_drop", "ho_intra_sr", "ho_inter_sr", "dl_ue_thp")}
        cell_has_data = any(v is not None for v in kp.values())
        report.append({"cell": cell, "type": _simple(cell), "settings": s, "kpis": kp, "hasData": cell_has_data})

        # ---- config best-practice rules (always available) ----
        if s["qRxLevMin"] == -140:
            recs.append(_rec(cell, "idle", "info", "medium",
                             "qRxLevMin is at the wide-open minimum (−140 dBm)",
                             "At −140 dBm a UE will camp on this cell even in very poor coverage, which hurts "
                             "cell-edge experience and uplink. A typical value is around −124 dBm so UEs reselect "
                             "to a better cell sooner. Raise it only if coverage overlap allows.",
                             metric="qRxLevMin = −140 dBm",
                             change={"op": "set", "dn": cell, "attrs": {"qRxLevMin": -124}},
                             current=-140, recommended=-124))
        if s["drxActive"] is False:
            recs.append(_rec(cell, "drx", "info", "medium",
                             "Connected-mode DRX is disabled",
                             "DRX lets connected UEs sleep between scheduling occasions, cutting UE battery drain and "
                             "control-channel load with little throughput impact for typical traffic. Enabling it is "
                             "recommended on most cells; verify a DrxProfile is referenced.",
                             metric="drxActive = false",
                             change={"op": "set", "dn": cell, "attrs": {"drxActive": True}},
                             current=False, recommended=True))

        # ---- KPI-driven rules ----
        bc, a5, bad = s.get("bestCell"), s.get("a5"), s.get("badCov")
        intra = kp["ho_intra_sr"]
        if intra is not None and intra < 97 and bc:
            cur = bc.get("timeToTriggerA3")
            nxt = _next_ttt(cur)
            sev = "major" if intra < 90 else "minor"
            recs.append(_rec(cell, "handover", sev, "low",
                             f"Intra-frequency HO success is {intra:.1f}%",
                             "Below ~97% suggests handovers are firing too early (ping-pong / failures). A longer "
                             "time-to-trigger on event A3 makes the UE confirm the neighbour is genuinely better "
                             "before reporting, which usually steadies HO. If drops dominate instead, do the opposite — "
                             "this is why the confidence is low; confirm against RLF cause counters.",
                             metric=f"ho_intra_sr = {intra:.1f}%",
                             change=None if nxt == cur else {"op": "set", "dn": bc["dn"], "attrs": {"timeToTriggerA3": nxt}},
                             current=cur, recommended=nxt))
        inter = kp["ho_inter_sr"]
        if inter is not None and inter < 95 and a5:
            cur = a5.get("hysteresisA5") or 10
            nxt = min(cur + 10, 150)
            recs.append(_rec(cell, "handover", "minor", "low",
                             f"Inter-frequency HO success is {inter:.1f}%",
                             "Raising event A5 hysteresis by ~1 dB reduces marginal inter-frequency handovers that "
                             "fail. Pair with the A5 thresholds if the target layer is weak.",
                             metric=f"ho_inter_sr = {inter:.1f}%",
                             change={"op": "set", "dn": a5["dn"], "attrs": {"hysteresisA5": nxt}},
                             current=cur, recommended=nxt))
        drop = kp["erab_drop"]
        if drop is not None and drop > 2 and bad:
            cur = bad.get("a2ThresholdRsrpPrim")
            if cur == -140:
                sev = "major" if drop > 5 else "minor"
                recs.append(_rec(cell, "retainability", sev, "medium",
                                 f"E-RAB drop rate is {drop:.1f}%",
                                 "The bad-coverage A2 trigger is at its −140 dBm floor, so UEs are not asked to search "
                                 "for an escape layer until they are already failing. Raising it to about −120 dBm lets "
                                 "the node start inter-frequency/redirect search before the bearer drops.",
                                 metric=f"erab_drop = {drop:.1f}%",
                                 change={"op": "set", "dn": bad["dn"], "attrs": {"a2ThresholdRsrpPrim": -120}},
                                 current=-140, recommended=-120))
        acc = kp["accessibility"] if kp["accessibility"] is not None else kp["rrc_sr"]
        if acc is not None and acc < 98:
            recs.append(_rec(cell, "accessibility", "minor", "low",
                             f"Accessibility is {acc:.1f}%",
                             "Setup failures are usually congestion, interference or transport — not a single tuning "
                             "knob. Review admission control, RACH dimensioning and PRB load before changing thresholds; "
                             "no automatic change is proposed.",
                             metric=f"accessibility/rrc = {acc:.1f}%", change=None))

    # order: severity then confidence
    sev_rank = {"major": 0, "minor": 1, "info": 2}
    conf_rank = {"high": 0, "medium": 1, "low": 2}
    recs.sort(key=lambda r: (sev_rank.get(r["severity"], 3), conf_rank.get(r["confidence"], 3)))
    stageable = [r for r in recs if r.get("change")]
    return {"windowHours": window_hours, "hasPmData": has_pm, "cells": report,
            "recommendations": recs,
            "counts": {"total": len(recs), "stageable": len(stageable),
                       "major": sum(1 for r in recs if r["severity"] == "major")}}


@router.get("")
def ep_advise(request: Request, window_hours: float = 168.0) -> dict:
    return advise(request.state.rt, window_hours)
