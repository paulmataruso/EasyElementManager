"""RF tuning advisor — interpret cell KPIs + current mobility/idle/DRX settings and recommend sane values.

The engine pairs each cell's recent performance (from the ROP/PM KPI engine in pm.py) with its live
configuration (idle camping, connected-mode DRX, UeMeasControl report-configs) and emits recommendations.
Each one carries a rationale, a confidence, the observed metric, and — where it maps to a concrete
attribute — a staged change the user can review and commit. Nothing is applied here.

It reads fifteen KPIs per cell (availability; RRC/S1/E-RAB/added-E-RAB setup and composite accessibility;
E-RAB and UE-context drop; intra/inter HO success; DL/UL user throughput; DL latency; UL loss; EN-DC
setup) alongside per-cell activity context (mean concurrent UEs, DL/UL volume, ROP count) so that a rule
fires from real load, not from an idle or locked sector. Dimensions covered: idle camping, DRX (incl. a
DrxProfile-vs-drxActive sanity check), handover (A3/A5), coverage/retainability (A2), accessibility,
availability, latency, uplink quality, EN-DC, and capacity/interference.

Where a cell has no recent statistics, only configuration best-practice rules fire, and that is stated.
Recommendations are advisory: mobility tuning is coverage- and goal-specific, so confidences are honest
and the values are conservative, single-step nudges rather than sweeping rewrites.
"""
from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, Depends, Request

from . import db, diag, pm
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


# KPIs read per cell over the window. Every one is a ratio/rate/level the engine averages across ROPs;
# volumes and the UE-count are handled separately as activity context.
KPI_KEYS = ("cell_avail", "accessibility", "rrc_sr", "s1_sr", "erab_sr", "erab_add_sr",
            "erab_drop", "ue_ctx_drop", "ho_intra_sr", "ho_inter_sr",
            "dl_ue_thp", "ul_ue_thp", "dl_latency", "ul_loss", "endc_sr")


def _kpi_vals(kpi_id: str, t0: float, t1: float, cell_rdn: str) -> list[float]:
    """A KPI's per-ROP per-cell samples, matched on the cell RDN tail of the PM ldn."""
    try:
        res = pm.kpi(kpi_id, t0, t1, per="mo", ldn=f"*{cell_rdn}")
    except Exception:
        return []
    return [v for series in res.get("series", {}).values() for _, v in series if v is not None]


def _avg(xs: list[float]) -> float | None:
    return sum(xs) / len(xs) if xs else None


def _cell_activity(cell_rdn: str, t0: float, t1: float) -> dict:
    """How much the cell actually carried in the window, so rules are not drawn from idle noise.
    avgUe: mean concurrent RRC-connected UEs (pmSessionTimeUe / ROP); volumes in MB; rops: ROPs with data."""
    rows = db.query(
        "SELECT ts, counter, value FROM pm WHERE grp IN ('EUtranCellFDD','EUtranCellTDD') "
        "AND ldn LIKE ? AND ts BETWEEN ? AND ? AND value IS NOT NULL "
        "AND counter IN ('pmSessionTimeUe','pmPdcpVolDlDrb','pmPdcpVolUlDrb')",
        (f"%{cell_rdn}", t0, t1))
    ue, dl, ul, rops = [], 0.0, 0.0, set()
    for r in rows:
        rops.add(r["ts"])
        if r["counter"] == "pmSessionTimeUe":
            ue.append((r["value"] or 0) / 900.0)
        elif r["counter"] == "pmPdcpVolDlDrb":
            dl += (r["value"] or 0) / 8000.0           # kbit -> MB
        elif r["counter"] == "pmPdcpVolUlDrb":
            ul += (r["value"] or 0) / 8000.0
    avg_ue = _avg(ue)
    active = bool((avg_ue or 0) >= 0.02 or (dl + ul) >= 1.0)
    return {"avgUe": avg_ue, "dlVolMb": round(dl, 1), "ulVolMb": round(ul, 1),
            "rops": len(rops), "active": active}


def _cell_settings(node: Any, mos: dict, cell: str) -> dict:
    a = _read(node, cell)
    umc = _one(mos, "UeMeasControl", under=cell)
    out: dict = {"qRxLevMin": a.get("qRxLevMin"), "drxActive": a.get("drxActive"),
                 "threshServingLow": a.get("threshServingLow"), "cellRange": a.get("cellRange"),
                 "eDrxAllowed": a.get("eDrxAllowed"), "drxProfile": None,
                 "umc": umc, "bestCell": None, "a5": None, "badCov": None}
    # DRX profile sanity: a cell with DRX on should reference an activated DrxProfile
    dp = _one(mos, "DrxProfile", under=cell)
    if dp:
        out["drxProfile"] = {"dn": dp, "drxState": _read(node, dp).get("drxState")}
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
        kp = {k: _avg(_kpi_vals(k, t0, t1, rdn)) for k in KPI_KEYS}
        act = _cell_activity(rdn, t0, t1)
        busy = act["active"]
        cell_has_data = any(v is not None for v in kp.values())
        report.append({"cell": cell, "type": _simple(cell), "settings": s, "kpis": kp,
                       "activity": act, "hasData": cell_has_data})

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
        dp = s.get("drxProfile")
        if s["drxActive"] is True and dp and dp.get("drxState") == "DISABLED":
            recs.append(_rec(cell, "drx", "minor", "medium",
                             "DRX is enabled on the cell but its DrxProfile is DISABLED",
                             "drxActive is true, yet the referenced DrxProfile has drxState = DISABLED, so no UE "
                             "actually sleeps — the setting is inert. Set the profile to ENABLED (or "
                             "ENABLED_COVERAGE_OPTIMIZED) for DRX to take effect.",
                             metric="drxState = DISABLED",
                             change={"op": "set", "dn": dp["dn"], "attrs": {"drxState": "ENABLED"}},
                             current="DISABLED", recommended="ENABLED"))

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
            stages = [(n, v) for n, v in (("RRC", kp["rrc_sr"]), ("S1", kp["s1_sr"]),
                                          ("initial E-RAB", kp["erab_sr"])) if v is not None]
            worst = min(stages, key=lambda kv: kv[1]) if stages else None
            where = f" The weakest stage is {worst[0]} setup at {worst[1]:.1f}%." if worst else ""
            recs.append(_rec(cell, "accessibility", "minor", "low",
                             f"Accessibility is {acc:.1f}%",
                             "Setup failures are usually congestion, interference or transport — not a single tuning "
                             "knob." + where + " Review admission control, RACH dimensioning and PRB load before "
                             "changing thresholds; no automatic change is proposed.",
                             metric=f"accessibility = {acc:.1f}%", change=None))

        # ---- retainability: UE-context abnormal release (distinct from E-RAB drop) ----
        uc = kp["ue_ctx_drop"]
        if uc is not None and uc > 2:
            a2_proposed = any(r.get("change") and bad and r["change"]["dn"] == bad["dn"] for r in recs)
            sev = "major" if uc > 5 else "minor"
            if bad and bad.get("a2ThresholdRsrpPrim") == -140 and not a2_proposed:
                recs.append(_rec(cell, "retainability", sev, "medium",
                                 f"UE-context abnormal release rate is {uc:.1f}%",
                                 "Whole UE contexts are being lost, not just single bearers. The bad-coverage A2 trigger "
                                 "is at its −140 dBm floor, so UEs are not asked to seek an escape layer before the "
                                 "connection fails. Raising it to about −120 dBm starts inter-frequency/redirect search "
                                 "sooner; if the node shows no neighbour layer, treat this as a coverage gap instead.",
                                 metric=f"ue_ctx_drop = {uc:.1f}%",
                                 change={"op": "set", "dn": bad["dn"], "attrs": {"a2ThresholdRsrpPrim": -120}},
                                 current=-140, recommended=-120))
            else:
                recs.append(_rec(cell, "retainability", sev, "low",
                                 f"UE-context abnormal release rate is {uc:.1f}%",
                                 "Whole UE contexts are dropping abnormally. Common causes are coverage holes, uplink "
                                 "interference and transport/S1 instability rather than one threshold. Check RLF cause "
                                 "counters, UL interference and S1/SCTP health; no automatic change is proposed.",
                                 metric=f"ue_ctx_drop = {uc:.1f}%", change=None))

        # ---- availability: cell downtime in the window ----
        av = kp["cell_avail"]
        if av is not None and av < 99.9:
            if not busy:
                recs.append(_rec(cell, "availability", "info", "medium",
                                 f"Cell availability is {av:.1f}% and it carried no traffic",
                                 "This sector was down for most of the window and served no traffic, which usually means "
                                 "it is administratively locked or simply unused. If it is meant to be live, check the "
                                 "cell lock state and the restart log (llog); otherwise this is expected.",
                                 metric=f"cell_avail = {av:.1f}%", change=None))
            else:
                recs.append(_rec(cell, "availability", "major" if av < 99 else "minor", "high",
                                 f"Cell availability is {av:.2f}%",
                                 "The cell carried traffic but was administratively or automatically down for part of "
                                 "the window. This is a fault/operational issue, not a tuning one — correlate with the "
                                 "restart log (llog), cell lock/unlock journal entries and active alarms on this sector.",
                                 metric=f"cell_avail = {av:.2f}%", change=None))

        # ---- latency: DL PDCP packet delay ----
        lat = kp["dl_latency"]
        if lat is not None and lat > 30:
            recs.append(_rec(cell, "latency", "minor" if lat > 60 else "info", "low",
                             f"DL PDCP latency is {lat:.0f} ms",
                             "Average downlink PDCP packet delay is high. With light load this usually points to "
                             "scheduling/QoS or transport rather than air-interface congestion; under load it suggests "
                             "PRB shortage. Review QCI scheduler weights and transport before changing radio thresholds.",
                             metric=f"dl_latency = {lat:.0f} ms", change=None))

        # ---- quality: uplink packet loss ----
        ul = kp["ul_loss"]
        if ul is not None and ul > 2:
            recs.append(_rec(cell, "quality", "minor" if ul > 5 else "info", "low",
                             f"UL packet loss is {ul:.1f}%",
                             "Uplink PDCP loss at this level typically means uplink interference, poor cell-edge coverage "
                             "or HARQ exhaustion. Check the uplink interference report and pathloss distribution; power "
                             "control and A2 coverage tuning help only once the cause is confirmed.",
                             metric=f"ul_loss = {ul:.1f}%", change=None))

        # ---- EN-DC leg setup (NR secondary node) ----
        endc = kp["endc_sr"]
        if endc is not None and endc < 95:
            recs.append(_rec(cell, "endc", "minor", "low",
                             f"EN-DC setup success is {endc:.1f}%",
                             "The NR secondary-node leg is failing to set up for a notable share of attempts. Check the "
                             "B1/B2 measurement thresholds, X2 toward the gNodeB and NR coverage on the paired carrier; "
                             "no automatic LTE-side change is proposed.",
                             metric=f"endc_sr = {endc:.1f}%", change=None))

        # ---- capacity / interference: low per-user throughput while the cell is loaded ----
        dthp = kp["dl_ue_thp"]
        if busy and dthp is not None and dthp < 5 and (act["avgUe"] or 0) >= 1:
            recs.append(_rec(cell, "capacity", "info", "low",
                             f"DL user throughput is {dthp:.1f} Mbit/s under load",
                             f"The cell is carrying traffic (~{act['avgUe']:.1f} concurrent UEs, "
                             f"{act['dlVolMb'] + act['ulVolMb']:.0f} MB in the window) yet per-user downlink throughput is "
                             "low. That is a capacity or interference symptom, not a mobility one — review PRB "
                             "utilisation, CQI/MCS distribution and whether carrier aggregation or extra bandwidth is "
                             "available before touching thresholds.",
                             metric=f"dl_ue_thp = {dthp:.1f} Mbit/s", change=None))

    # order: severity then confidence
    sev_rank = {"major": 0, "minor": 1, "info": 2}
    conf_rank = {"high": 0, "medium": 1, "low": 2}
    recs.sort(key=lambda r: (sev_rank.get(r["severity"], 3), conf_rank.get(r["confidence"], 3)))
    stageable = [r for r in recs if r.get("change")]
    by_domain: dict[str, int] = {}
    for r in recs:
        by_domain[r["domain"]] = by_domain.get(r["domain"], 0) + 1
    active_cells = sum(1 for c in report if c["activity"]["active"])
    return {"windowHours": window_hours, "hasPmData": has_pm, "cells": report,
            "recommendations": recs,
            "counts": {"total": len(recs), "stageable": len(stageable),
                       "major": sum(1 for r in recs if r["severity"] == "major"),
                       "minor": sum(1 for r in recs if r["severity"] == "minor"),
                       "info": sum(1 for r in recs if r["severity"] == "info"),
                       "byDomain": by_domain},
            "kpiKeys": list(KPI_KEYS),
            "summary": {"cells": len(report), "cellsWithData": sum(1 for c in report if c["hasData"]),
                        "activeCells": active_cells,
                        "windowStart": t0, "windowEnd": t1}}


@router.get("")
def ep_advise(request: Request, window_hours: float = 168.0) -> dict:
    return advise(request.state.rt, window_hours)
