"""Block RAN — an emergency control that cuts all RF by locking every cell, and restores it.

Unlike the guided wizards (which only stage changes), this APPLIES immediately: it is a safety
control, invoked deliberately from a guarded red button in the UI. Locking a cell sets its
administrativeState to LOCKED (reversible with UNLOCK); no MO is created or deleted.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request

from .api import current_user
from .devices import device_ctx

router = APIRouter(prefix="/api/ran", dependencies=[Depends(device_ctx)])

CELL_CLASSES = ("EUtranCellFDD", "EUtranCellTDD", "NRCellDU", "NRCellCU")


def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _cells(node: Any, mos: dict) -> list[dict]:
    out = []
    for dn in mos:
        if _simple(dn) not in CELL_CLASSES:
            continue
        a = mos.get(dn, {}).get("a") or {}
        state = a.get("administrativeState")
        if state is None:
            try:
                m = node.get_mo(dn, children=False)
                from . import diag
                state = (diag.attr_of(m) or {}).get("administrativeState") if m else None
            except Exception:
                state = None
        out.append({"dn": dn, "type": _simple(dn), "administrativeState": state})
    out.sort(key=lambda c: c["dn"])
    return out


def rf_state(rt: Any) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)
    cells = _cells(node, mos)
    locked = [c for c in cells if c["administrativeState"] == "LOCKED"]
    unlocked = [c for c in cells if c["administrativeState"] == "UNLOCKED"]
    return {
        "cells": cells, "total": len(cells),
        "locked": len(locked), "unlocked": len(unlocked),
        # "blocked" only when every cell is present and LOCKED (and there is at least one cell)
        "blocked": bool(cells) and len(unlocked) == 0 and len(locked) == len(cells),
    }


def _set_all(rt: Any, user: str | None, target: str) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)
    changes = [{"op": "set", "dn": c["dn"], "attrs": {"administrativeState": target}}
               for c in _cells(node, mos) if c["administrativeState"] != target]
    applied = 0
    result: dict = {}
    if changes:
        result = node.apply_changes(changes, user,
                                    comment=f"Block RAN: {target} all cells" if target == "LOCKED" else "Unblock RAN: UNLOCK all cells")
        applied = len(changes)
    state = rf_state(rt)
    return {"ok": True, "applied": applied, "target": target, "state": state, "result": result}


@router.get("/rf-state")
def ep_state(request: Request) -> dict:
    return rf_state(request.state.rt)


@router.post("/block")
def ep_block(request: Request, user: str = Depends(current_user)) -> dict:
    return _set_all(request.state.rt, user, "LOCKED")


@router.post("/unblock")
def ep_unblock(request: Request, user: str = Depends(current_user)) -> dict:
    return _set_all(request.state.rt, user, "UNLOCKED")
