"""Diagnostics API — feature #2 (alarm / availabilityStatus root-cause explainer) and
feature #6 (guided diagnostic runbooks).

Read-mostly, built on the diag.py engine (Evidence / Finding) plus mograph's reference graph.
Root-cause walks the dependency edges from a flagged MO down to the deepest failed resource and ties
it to the governing alarm. Runbooks are scripted read-and-assert sequences that end at a verdict.
Nothing here writes; every suggested fix is a deep-link to an existing task.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from . import diag, mograph
from .devices import device_ctx
from .topology import pretty, tone_of

router = APIRouter(prefix="/api/diag", dependencies=[Depends(device_ctx)])

ALARM_PATH = "SystemFunctions,Fm,FmAlarm"
SEV_ORDER = {"CRITICAL": 0, "MAJOR": 1, "MINOR": 2, "WARNING": 3, "INDETERMINATE": 4, "CLEARED": 5}
_FAIL_RANK = {"warning": 2, "critical": 3}


# --------------------------------------------------------------------------- shared reads
def _mo(mos: dict, dn: str) -> tuple[dict, str]:
    m = mos.get(dn) or {}
    return (m.get("a") or {}), (m.get("q") or "")


def _cls(q: str) -> str:
    return (q or "").split(":")[-1]


def _avail(a: dict) -> list[str]:
    v = a.get("availabilityStatus")
    if v is None:
        return []
    if isinstance(v, list):
        return [str(x) for x in v]
    return [str(v)]


def _alarms(node: Any) -> list[dict]:
    try:
        return node.multi_get([(ALARM_PATH, None)]).get(ALARM_PATH, [])
    except Exception:
        return []


def _governing_alarm(alarms: list[dict], dn: str) -> dict | None:
    """The worst-severity active alarm whose source is the MO, an ancestor or a descendant of it."""
    cands = []
    for al in alarms:
        src = al.get("attributes", {}).get("source") or ""
        srcs = src if isinstance(src, list) else [src]
        for s in srcs:
            s = str(s)
            if s == dn or dn.startswith(s + ",") or s.startswith(dn + ",") or not s:
                cands.append(al)
                break
    cands.sort(key=lambda al: SEV_ORDER.get(str(al["attributes"].get("activeSeverity", "")).upper(), 9))
    return cands[0] if cands else None


# --------------------------------------------------------------------------- root cause (#2)
def _deps(li: Any, dn: str) -> list[tuple[str, str]]:
    """(dn, via) for each MO this one depends on: its forward references + what it reserves."""
    out: list[tuple[str, str]] = []
    for i in li.out.get(dn, []):
        t = li.r_tgt[i]
        if t:
            out.append((t, li.r_attr[i]))
    for j in li.rb_by.get(dn, []):
        o = li.b_owner[j]
        if o:
            out.append((o, "reservedBy"))
    seen: set[str] = set()
    res: list[tuple[str, str]] = []
    for d, attr in out:
        if d not in seen:
            seen.add(d)
            res.append((d, attr))
    return res


def root_cause(rt: Any, dn: str) -> dict:
    node = rt.node
    node.require()
    li = mograph.links(rt)
    with node.index.lock:
        mos = dict(node.index.mos)
    if dn not in mos:
        raise HTTPException(404, f"{dn} is not in the MO index")

    chain: list[dict] = []
    visited: set[str] = set()
    cur: str | None = dn
    via: str | None = None
    while cur and cur not in visited:
        visited.add(cur)
        a, q = _mo(mos, cur)
        tone, status = tone_of(a)
        chain.append({"dn": cur, "cls": _cls(q), "tone": tone, "status": status, "via": via})
        best: str | None = None
        best_rank = -1
        best_via: str | None = None
        for d, attr in _deps(li, cur):
            if d in visited or d not in mos:
                continue
            da, _ = _mo(mos, d)
            dt, _ = tone_of(da)
            rank = _FAIL_RANK.get(dt, -1)
            if rank > best_rank:
                best_rank, best, best_via = rank, d, attr
        if best_rank < 2:
            break
        via, cur = best_via, best

    root = chain[-1]
    ra, rq = _mo(mos, root["dn"])
    finding = interpret(node, root["dn"], ra, rq, is_root=(root["dn"] != dn))
    alarms = _alarms(node)
    gov = _governing_alarm(alarms, root["dn"])
    evidence = list(finding.evidence)
    if gov:
        ga = gov["attributes"]
        evidence.append(diag.alarm_ev(gov["dn"], ga.get("specificProblem") or ga.get("probableCause") or "",
                                      ga.get("activeSeverity")))
    return {
        "symptom": chain[0],
        "chain": chain,
        "root": root,
        "sameAsSymptom": root["dn"] == dn,
        "alarm": ({"dn": gov["dn"], "attributes": gov["attributes"]} if gov else None),
        "finding": finding.to_json(),
        "evidence": [e.to_json() for e in evidence],
    }


def interpret(node: Any, dn: str, a: dict, q: str, is_root: bool = False) -> diag.Finding:
    """A generic availabilityStatus / operationalState verdict for any MO, model text attached."""
    cls = _cls(q)
    tone, status = tone_of(a)
    avail = _avail(a)
    oper = a.get("operationalState")
    admin = a.get("administrativeState")

    ev = [diag.mo_ev(dn, k, a[k]) for k in ("administrativeState", "operationalState", "availabilityStatus") if k in a]
    refs: list[dict] = []
    if oper is not None:
        d = diag.enum_member_doc(node, cls, "operationalState", oper)
        if d:
            refs.append(d)
    for av in avail:
        d = diag.enum_member_doc(node, cls, "availabilityStatus", av)
        if d:
            refs.append(d)

    if "DEPENDENCY_FAILED" in avail:
        cause, sev = f"{cls} is down because a resource it depends on has failed.", "critical"
    elif "DEPENDENCY_LOCKED" in avail:
        cause, sev = f"{cls} is held down because a resource it depends on is locked.", "warning"
    elif "FAILED" in avail or diag.norm(oper) == "DISABLED":
        cause, sev = f"{cls} has failed ({pretty(oper)}).", "critical"
    elif "DEGRADED" in avail:
        cause, sev = f"{cls} is degraded.", "warning"
    elif diag.norm(admin) == "LOCKED":
        cause, sev = f"{cls} is administratively locked.", "warning"
    else:
        cause = f"{cls}: {status or pretty(oper) or 'state unknown'}"
        sev = tone if tone in ("good", "neutral", "warning", "critical") else "neutral"

    return diag.Finding(
        id=f"rc:{dn}",
        severity=sev,
        cause=cause,
        explanation=("This is the deepest failed resource in the dependency chain — the symptom fails "
                     "because of it." if is_root else ""),
        mo=dn,
        evidence=ev,
        modelRefs=refs,
    )


# --------------------------------------------------------------------------- runbooks (#6)
RUNBOOKS: dict[str, "Runbook"] = {}


def runbook(cls):
    rb = cls()
    RUNBOOKS[rb.id] = rb
    return cls


def step(title: str, tone: str, detail: str = "", evidence: list[diag.Evidence] | None = None) -> dict:
    return {"title": title, "status": tone, "detail": detail,
            "evidence": [e.to_json() for e in (evidence or [])]}


class Runbook:
    """A scripted read-and-assert diagnosis. ``run`` returns steps + engine findings + a verdict."""

    id = ""
    title = ""
    fault = ""
    keywords = ""

    def applicable(self, rt: Any) -> str | None:
        return None

    def targets(self, rt: Any) -> list[dict]:
        return []

    def run(self, rt: Any, target: str | None) -> dict:
        raise NotImplementedError

    def meta(self) -> dict:
        return {"id": self.id, "title": self.title, "fault": self.fault, "keywords": self.keywords}


def _verdict(steps: list[dict], findings: list[diag.Finding]) -> dict:
    from .topology import worst
    tone = "good"
    for s in steps:
        tone = worst(tone, s["status"] if s["status"] in ("good", "neutral", "warning", "critical") else "neutral")
    for f in findings:
        tone = worst(tone, f.severity if f.severity in ("good", "neutral", "warning", "critical") else "neutral")
    crit = [f for f in findings if f.severity == "critical"]
    warn = [f for f in findings if f.severity == "warning"]
    headline = (crit[0].cause if crit else warn[0].cause if warn else "No fault found")
    return {"tone": tone, "headline": headline}


def _result(steps: list[dict], findings: list[diag.Finding]) -> dict:
    ev: list[dict] = []
    for s in steps:
        ev.extend(s["evidence"])
    return {
        "steps": steps,
        "findings": [f.to_json() for f in findings],
        "verdict": _verdict(steps, findings),
        "evidence": ev,
    }


@runbook
class SyncNotLocking(Runbook):
    id = "sync-not-locking"
    title = "Sync not locking"
    fault = "The radio equipment clock will not lock / cells will not settle on timing."
    keywords = "sync synchronization clock holdover ntp ptp gnss stratum"

    def run(self, rt: Any, target: str | None) -> dict:
        from . import sync
        node = rt.node
        chain = sync._assemble(node)
        steps: list[dict] = []
        if chain["clock"]:
            c = chain["clock"]
            steps.append(step("Radio equipment clock", c["tone"], c["status"],
                              [diag.mo_ev(c["dn"], "radioClockState", c["attributes"].get("radioClockState"))]))
        for r in chain["references"]:
            steps.append(step(f"Reference {r.get('type') or r['dn']}", r["tone"], r["status"],
                              [diag.mo_ev(r["dn"], "referenceStatus", r["attributes"].get("referenceStatus"))]))
        for n in chain["ntp"]:
            steps.append(step("NTP frequency sync", n["tone"], n["status"],
                              [diag.mo_ev(n["dn"], "ntpFrequencySyncStatus", n["attributes"].get("ntpFrequencySyncStatus"))]))
        findings = sync._rules(node, chain)
        return _result(steps, findings)


@runbook
class TransportLinkDown(Runbook):
    id = "transport-link-down"
    title = "Transport link down"
    fault = "An Ethernet transport link is down or will not come up."
    keywords = "transport ethernet link sfp port autoneg loss of signal tnport"

    def targets(self, rt: Any) -> list[dict]:
        node = rt.node
        with node.index.lock:
            mos = dict(node.index.mos)
        out = []
        for dn, m in mos.items():
            if dn.rsplit(",", 1)[-1].split("=", 1)[0] == "EthernetPort":
                out.append({"dn": dn, "label": dn.rsplit(",", 1)[-1]})
        out.sort(key=lambda t: t["dn"])
        return out

    def run(self, rt: Any, target: str | None) -> dict:
        node = rt.node
        with node.index.lock:
            mos = dict(node.index.mos)
        ports = [target] if target else [d for d in mos if d.rsplit(",", 1)[-1].split("=", 1)[0] == "EthernetPort"]
        steps: list[dict] = []
        findings: list[diag.Finding] = []
        for dn in ports:
            a, q = _mo(mos, dn)
            tone, status = tone_of(a)
            oper = a.get("operOperatingMode") or a.get("operationalState")
            steps.append(step(f"EthernetPort {dn.rsplit('=', 1)[-1]}", tone, status, [
                diag.mo_ev(dn, "administrativeState", a.get("administrativeState")),
                diag.mo_ev(dn, "operationalState", a.get("operationalState")),
                diag.mo_ev(dn, "admOperatingMode", a.get("admOperatingMode")),
                diag.mo_ev(dn, "operOperatingMode", oper),
                diag.mo_ev(dn, "autoNegEnable", a.get("autoNegEnable")),
            ]))
            # the SFP under this port
            sfp = next((d for d in mos if d.startswith(dn + ",") and d.rsplit(",", 1)[-1].split("=", 1)[0] == "SfpModule"), None)
            if sfp:
                sa, _ = _mo(mos, sfp)
                st, ss = tone_of(sa)
                steps.append(step("SfpModule", st, ss, [
                    diag.mo_ev(sfp, "sfpVendorName", sa.get("sfpVendorName")),
                    diag.mo_ev(sfp, "negotiatedBitRate", sa.get("negotiatedBitRate")),
                ]))
            if diag.norm(a.get("operationalState")) == "DISABLED" or "FAILED" in _avail(a):
                findings.append(interpret(node, dn, a, q))
        if not steps:
            steps.append(step("EthernetPort", "neutral", "No Ethernet ports found"))
        return _result(steps, findings)


@runbook
class CellWontEnable(Runbook):
    id = "cell-wont-enable"
    title = "Cell will not enable"
    fault = "A cell stays disabled / will not come into service."
    keywords = "cell eutrancell nrcell enable disabled sync dependency licence sector carrier"

    def targets(self, rt: Any) -> list[dict]:
        node = rt.node
        with node.index.lock:
            mos = dict(node.index.mos)
        kinds = {"EUtranCellFDD", "EUtranCellTDD", "NRCellDU", "NRCellCU"}
        out = [{"dn": dn, "label": dn.rsplit(",", 1)[-1]} for dn, m in mos.items()
               if dn.rsplit(",", 1)[-1].split("=", 1)[0] in kinds]
        out.sort(key=lambda t: t["dn"])
        return out

    def run(self, rt: Any, target: str | None) -> dict:
        node = rt.node
        with node.index.lock:
            mos = dict(node.index.mos)
        kinds = {"EUtranCellFDD", "EUtranCellTDD", "NRCellDU", "NRCellCU"}
        cells = [target] if target else [d for d in mos if d.rsplit(",", 1)[-1].split("=", 1)[0] in kinds]
        steps: list[dict] = []
        findings: list[diag.Finding] = []
        for dn in cells:
            a, q = _mo(mos, dn)
            tone, status = tone_of(a)
            steps.append(step(f"{_cls(q)} {dn.rsplit('=', 1)[-1]}", tone, status, [
                diag.mo_ev(dn, "administrativeState", a.get("administrativeState")),
                diag.mo_ev(dn, "operationalState", a.get("operationalState")),
                diag.mo_ev(dn, "availabilityStatus", a.get("availabilityStatus")),
            ]))
            # a cell blocked on a dependency → defer to the root-cause walk
            if "DEPENDENCY_FAILED" in _avail(a) or "DEPENDENCY_LOCKED" in _avail(a):
                rc = root_cause(rt, dn)
                f = rc["finding"]
                findings.append(diag.Finding(
                    id=f["id"], severity=f["severity"], cause=f["cause"], explanation=f["explanation"],
                    mo=f["mo"], evidence=[diag.Evidence(**e) for e in f["evidence"]],
                    modelRefs=f["modelRefs"], fix=f["fix"]))
            elif diag.norm(a.get("operationalState")) == "DISABLED":
                findings.append(interpret(node, dn, a, q))
        if not steps:
            steps.append(step("Cell", "neutral", "No cells found"))
        return _result(steps, findings)


# --------------------------------------------------------------------------- endpoints
@router.get("/root-cause")
def root_cause_ep(request: Request, dn: str = Query(...)) -> dict:
    return root_cause(request.state.rt, dn)


@router.get("/runbooks")
def runbooks_ep(request: Request) -> dict:
    rt = request.state.rt
    out = []
    for rb in RUNBOOKS.values():
        try:
            why = rb.applicable(rt)
        except Exception:
            why = None
        out.append({**rb.meta(), "applicable": why is None, "why": why})
    return {"runbooks": out}


@router.get("/runbooks/{rid}/targets")
def runbook_targets_ep(request: Request, rid: str) -> dict:
    rb = RUNBOOKS.get(rid)
    if not rb:
        raise HTTPException(404, f"no runbook '{rid}'")
    return {"targets": rb.targets(request.state.rt)}


@router.post("/runbooks/{rid}/run")
def runbook_run_ep(request: Request, rid: str, target: str | None = Query(None)) -> dict:
    rb = RUNBOOKS.get(rid)
    if not rb:
        raise HTTPException(404, f"no runbook '{rid}'")
    rt = request.state.rt
    rt.node.require()
    return {"runbook": rb.meta(), **rb.run(rt, target)}
