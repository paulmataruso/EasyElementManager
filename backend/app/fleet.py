"""Fleet layer (feature #4) — a read-only board above the per-device shell.

This is the one router mounted WITHOUT device_ctx: it is above-device. It aggregates what each live
runtime already holds in its cached MO index (no new node reads, no fan-out), and respects the existing
privacy model — per-node detail is shown only for devices this session is logged in to. Everything
here is read-only; fleet write (mobatch-style fan-out) is a later phase.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request

from . import topology
from .devices import authorized_user, manager

router = APIRouter(prefix="/api/fleet")

_CELL_KINDS = {"EUtranCellFDD", "EUtranCellTDD", "NRCellDU", "NRCellCU"}
_SEVS = ("CRITICAL", "MAJOR", "MINOR", "WARNING")


def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _aggregate(rt: Any) -> dict | None:
    """Per-node rollup from the cached index only — cheap and read-only."""
    node = rt.node
    if not node.index.ts:
        return None
    with node.index.lock:
        mos = dict(node.index.mos)

    sev = {s: 0 for s in _SEVS}
    sync_tone, sync_status = "neutral", ""
    cells_total = cells_up = 0
    for dn, m in mos.items():
        cls = _simple(dn)
        a = m.get("a") or {}
        if cls == "FmAlarm":
            s = str(a.get("activeSeverity", "")).upper()
            if s in sev:
                sev[s] += 1
        elif cls == "RadioEquipmentClock":
            sync_tone, sync_status = topology.tone_of(a)
        elif cls in _CELL_KINDS:
            cells_total += 1
            if str(a.get("operationalState", "")).upper() == "ENABLED":
                cells_up += 1

    worst = "good"
    if sev["CRITICAL"]:
        worst = "critical"
    elif sev["MAJOR"] or sev["MINOR"]:
        worst = "warning"
    worst = topology.worst(worst, sync_tone)
    return {
        "alarms": sev,
        "sync": {"tone": sync_tone, "status": sync_status},
        "cells": {"total": cells_total, "up": cells_up},
        "mos": len(mos),
        "indexTs": node.index.ts,
        "worst": worst,
    }


@router.get("")
def fleet(request: Request) -> dict:
    mgr = manager()
    devices = []
    roster = dict(mgr.devices)
    rank = {"good": 0, "neutral": 1, "info": 1, "warning": 2, "critical": 3}
    totals = {s: 0 for s in _SEVS}
    online = 0
    for did, dev in roster.items():
        authed = authorized_user(request.session, did) is not None
        entry = mgr.public(dev, authed)
        rt = mgr.runtimes.get(did)
        if entry.get("state") == "online":
            online += 1
        if authed and rt is not None and getattr(rt, "started", False) and rt.node.ready.is_set():
            try:
                agg = _aggregate(rt)
                if agg:
                    entry["agg"] = agg
                    for s in _SEVS:
                        totals[s] += agg["alarms"][s]
            except Exception:
                pass
        devices.append(entry)

    devices.sort(key=lambda e: (-rank.get((e.get("agg") or {}).get("worst", "neutral"), 1), e.get("name") or e.get("id")))
    cells_total = sum((e.get("agg") or {}).get("cells", {}).get("total", 0) for e in devices)
    cells_up = sum((e.get("agg") or {}).get("cells", {}).get("up", 0) for e in devices)
    health: dict[str, int] = {}
    for e in devices:
        w = (e.get("agg") or {}).get("worst")
        if w:
            health[w] = health.get(w, 0) + 1
    return {
        "devices": devices,
        "summary": {
            "total": len(devices),
            "online": online,
            "monitored": sum(1 for e in devices if e.get("monitor")),
            "authorized": sum(1 for e in devices if e.get("authorized")),
            "reporting": sum(1 for e in devices if e.get("agg")),
            "alarms": totals,
            "cells": {"total": cells_total, "up": cells_up},
            "nodes_by_health": health,
        },
    }
