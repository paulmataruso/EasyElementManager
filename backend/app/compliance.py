"""Golden-config / drift compliance (feature #7).

A baseline is a known-good snapshot (pinned so it is never pruned); drift is the baseline compared to
the live config with the existing diff engine (``changes.compare_mos``); remediation is built as a
reviewed changeset that the operator stages and commits — never a silent auto-fix.
"""
from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from .changes import compare_mos
from . import db
from .devices import current_user, device_ctx

router = APIRouter(prefix="/api/compliance", dependencies=[Depends(device_ctx)])

KV_BASE = "compliance.baseline"
KV_LAST = "compliance.last"


def _cfg_attrs(node: Any, q: str, attrs: dict) -> dict:
    out = {}
    for k, v in (attrs or {}).items():
        if v in (None, "") or k == "reservedBy":
            continue
        info = node.mom.attr(q, k) if q else None
        if not info or info.get("readOnly") or info.get("key"):
            continue
        out[k] = v
    return out


def _live(node: Any) -> dict:
    with node.index.lock:
        return dict(node.index.mos)


def _baseline_mos(node: Any, base: dict) -> dict:
    try:
        return (node.load_snapshot(base["snapshotId"]).get("mos")) or {}
    except Exception:
        raise HTTPException(400, "the baseline snapshot is missing; set the baseline again")


def _diff(node: Any, base: dict) -> list[dict]:
    bmos = _baseline_mos(node, base)
    return compare_mos(node.mom, bmos, _live(node), include_state=False)


@router.get("")
def status(request: Request) -> dict:
    return {"baseline": db.kv_get(KV_BASE), "last": db.kv_get(KV_LAST)}


@router.post("/baseline")
def set_baseline(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    rt = request.state.rt
    node = rt.node
    node.require()
    name = body.get("name") or "baseline"
    source = body.get("source") or "live"
    if source == "live":
        sid = node.save_snapshot(_live(node), time.time(), f"compliance baseline: {name}")
    else:
        sid = source  # an existing snapshot id
    node.pin_snapshot(sid, True, label=f"baseline:{name}")
    base = {"name": name, "snapshotId": sid, "created": time.time(), "by": user}
    db.kv_set(KV_BASE, base)
    return {"baseline": base}


@router.delete("/baseline")
def clear_baseline(request: Request, user: str = Depends(current_user)) -> dict:
    db.kv_set(KV_BASE, None)
    db.kv_set(KV_LAST, None)
    return {"ok": True}


@router.get("/check")
def check(request: Request) -> dict:
    node = request.state.rt.node
    node.require()
    base = db.kv_get(KV_BASE)
    if not base:
        raise HTTPException(400, "no baseline is set for this node")
    rows = _diff(node, base)
    violations = []
    for r in rows:
        if r["kind"] == "set":
            violations.append({"dn": r["dn"], "kind": "changed", "attr": r.get("attr"),
                               "expected": r.get("before"), "actual": r.get("after"), "severity": "warning"})
        elif r["kind"] == "removed":  # in baseline, missing from live
            violations.append({"dn": r["dn"], "kind": "missing", "severity": "critical"})
        elif r["kind"] == "added":  # in live, not in baseline
            violations.append({"dn": r["dn"], "kind": "unexpected", "severity": "warning"})
    summary = {"total": len(violations),
               "missing": sum(1 for v in violations if v["kind"] == "missing"),
               "unexpected": sum(1 for v in violations if v["kind"] == "unexpected"),
               "changed": sum(1 for v in violations if v["kind"] == "changed")}
    db.kv_set(KV_LAST, {"ts": time.time(), "summary": summary})
    return {"baseline": base, "violations": violations, "summary": summary}


@router.post("/remediate")
def remediate(request: Request, user: str = Depends(current_user)) -> dict:
    node = request.state.rt.node
    node.require()
    base = db.kv_get(KV_BASE)
    if not base:
        raise HTTPException(400, "no baseline is set for this node")
    bmos = _baseline_mos(node, base)
    rows = _diff(node, base)
    changes: list[dict] = []
    set_by_dn: dict[str, dict] = {}
    for r in rows:
        if r["kind"] == "set":
            set_by_dn.setdefault(r["dn"], {})[r["attr"]] = r.get("before")
        elif r["kind"] == "removed":  # recreate from baseline
            m = bmos.get(r["dn"]) or {}
            changes.append({"op": "create", "dn": r["dn"], "attrs": _cfg_attrs(node, m.get("q"), m.get("a") or {})})
        elif r["kind"] == "added":  # drop the unexpected MO
            changes.append({"op": "delete", "dn": r["dn"]})
    for dn, attrs in set_by_dn.items():
        changes.append({"op": "set", "dn": dn, "attrs": attrs})
    return {"changes": changes, "count": len(changes)}
