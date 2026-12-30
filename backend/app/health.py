"""Node self-test (feature #3) — drive the node's own HealthCheck framework and render it.

The health-check classes are not part of EEM; they live in the node's MOM. On RadioNode (MIM RcsHcm)
the framework is job-based, not an action on HealthCheckM:

    HealthCheckM          container, holds the HcRule catalogue and the last status
      HcRule=<name>       a rule definition (description / severity / recommendedAction / categories)
      HcJob=<id>          a run: create it, call its `execute` action, then read `status`,
                          `progressReport`, `failedRules` and the report file back

So everything is discovered at runtime: find HealthCheckM, find the job class and its run action from the
model, list the rules, and (to run) create/reuse one HcJob and execute it. If the node's model has no such
framework the endpoint says so instead of failing.
"""
from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from . import diag
from .devices import current_user, device_ctx
from .topology import pretty

router = APIRouter(prefix="/api/health", dependencies=[Depends(device_ctx)])

HCM, HCRULE, HCJOB = "HealthCheckM", "HcRule", "HcJob"
JOB_ID = "EEM"                     # our reusable job instance
_TERMINAL = ("FINISHED", "COMPLETED", "COMPLETE", "SUCCESS", "SUCCESSFUL", "FAILED", "FAILURE",
             "CANCELLED", "CANCELED", "FINISHED_WITH_ERRORS", "ERROR", "ABORTED")
_RUNNING = ("RUNNING", "STARTED", "EXECUTING", "IN_PROGRESS", "ONGOING", "BUSY")


def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _find(mos: dict, cls: str) -> str | None:
    return next((dn for dn in mos if _simple(dn) == cls), None)


def _run_action(node: Any) -> str | None:
    """The action that starts a job — `execute` on HcJob (never `cancel`)."""
    c = node.mom.cls(HCJOB)
    if not c:
        return None
    acts = [a["name"] for a in c.get("actions", [])]
    for name in acts:
        if name.lower() in ("execute", "start", "run", "trigger"):
            return name
    return next((a for a in acts if a.lower() != "cancel"), acts[0] if acts else None)


def _as_list(v: Any) -> list:
    if v is None or v == "":
        return []
    return v if isinstance(v, list) else [v]


def _failed_set(job: dict) -> set[str]:
    """Rule identifiers the last job reported as failed (matched loosely by name)."""
    out: set[str] = set()
    for r in _as_list(job.get("failedRules")):
        if isinstance(r, dict):
            r = r.get("ruleName") or r.get("name") or r.get("hcRuleId") or ""
        out.add(str(r).rsplit("=", 1)[-1])
    return out


def _job_state(job: dict) -> str:
    pr = job.get("progressReport") or {}
    if isinstance(pr, dict):
        st = diag.norm(pr.get("state")) or diag.norm(pr.get("status"))
        if st:
            return st
    return diag.norm(job.get("status")) or ""


def _catalogue(mos: dict, failed: set[str], ran: bool) -> list[dict]:
    rules = []
    for dn in sorted(d for d in mos if _simple(d) == HCRULE):
        a = mos[dn].get("a") or {}
        rid = dn.rsplit("=", 1)[-1]
        is_failed = rid in failed or a.get("name") in failed or a.get("hcRuleId") in failed
        if not ran:
            tone, status = "neutral", "Not run"
        elif is_failed:
            tone, status = "critical", "Failed"
        else:
            tone, status = "good", "Passed"
        rules.append({
            "dn": dn, "name": a.get("name") or a.get("hcRuleId") or rid,
            "severity": a.get("severity"), "recommendedAction": a.get("recommendedAction"),
            "categories": a.get("categoryList") or a.get("categories"),
            "attributes": a, "tone": tone, "status": status, "detail": a.get("description") or "",
        })
    return rules


def snapshot(node: Any, live: bool = False) -> dict:
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)
    hcm = _find(mos, HCM)
    if not hcm:
        return {"available": False,
                "reason": "This node's model has no HealthCheck framework, so there is no self-test to run."}

    job_dn = f"{hcm},{HCJOB}={JOB_ID}"
    job: dict = {}
    existing = _find(mos, HCJOB)                     # any HcJob (ours preferred) for last results
    pick = job_dn if job_dn in mos else existing
    if pick:
        if live:
            try:
                job = diag.attr_of(node.get_mo(pick, children=False))
            except Exception:
                job = mos.get(pick, {}).get("a") or {}
        else:
            job = mos.get(pick, {}).get("a") or {}

    state = _job_state(job)
    ran = bool(job) and state not in ("", *(_RUNNING))
    failed = _failed_set(job) if ran else set()
    rules = _catalogue(mos, failed, ran)
    summary = {"total": len(rules),
               "passed": sum(1 for r in rules if r["tone"] == "good"),
               "failed": sum(1 for r in rules if r["tone"] == "critical"),
               "warning": 0, "notRun": sum(1 for r in rules if r["tone"] == "neutral")}
    return {
        "available": True,
        "framework": {"dn": hcm, "jobClass": bool(node.mom.cls(HCJOB)), "runAction": _run_action(node)},
        "job": {
            "dn": pick, "state": state or None, "running": state in _RUNNING,
            "lastRunTime": job.get("lastRunTime"), "status": pretty(job.get("status")) if job.get("status") else None,
            "report": job.get("lastReportFileName"), "progress": job.get("progressReport"),
            "failedRules": sorted(failed),
        } if pick else None,
        "rules": rules, "summary": summary,
    }


@router.get("")
def health(request: Request) -> dict:
    return snapshot(request.state.rt.node)


@router.post("/run")
def run(request: Request, user: str = Depends(current_user)) -> dict:
    node = request.state.rt.node
    node.require()
    snap = snapshot(node)
    if not snap["available"]:
        raise HTTPException(400, snap["reason"])
    action = snap["framework"]["runAction"]
    if not action or not snap["framework"]["jobClass"]:
        raise HTTPException(400, "This node's HealthCheck framework exposes no runnable job action in the model.")

    hcm = snap["framework"]["dn"]
    job_dn = f"{hcm},{HCJOB}={JOB_ID}"
    with node.index.lock:
        exists = job_dn in node.index.mos
    if not exists:
        # create our reusable job; empty rule/category selection runs the full catalogue
        node.apply_changes([{"op": "create", "dn": job_dn, "attrs": {}}], user, comment="EEM health check job")

    r = node.action(job_dn, action, {}, user)

    # the job reports progress on its own progressReport/status; poll until terminal
    deadline = time.time() + 300
    while time.time() < deadline:
        time.sleep(2.5)
        try:
            cur = diag.attr_of(node.get_mo(job_dn, children=False))
        except Exception:
            continue
        st = _job_state(cur)
        if st and st not in _RUNNING:
            break

    out = snapshot(node, live=True)
    out["ran"] = {"action": action, "job": job_dn, "journal": r.get("journal")}
    return out
