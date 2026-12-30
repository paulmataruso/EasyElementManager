"""Sync Doctor (feature #1) — one read of the whole timing chain, interpreted.

Reads RadioEquipmentClock + its references, NTP-frequency sync, PTP and GNSS, assembles a
reference-priority chain for the UI diagram, and runs the diagnostics engine (``diag.py``) over the
evidence to name a cause and suggest a fix. Read-only; remediation is the existing sync/NTP tasks.
"""
from __future__ import annotations

import threading
import time
from typing import Any

from fastapi import APIRouter, Depends, Request

from . import diag
from .devices import device_ctx
from .topology import op_tone, pretty, tone_of, worst

router = APIRouter(prefix="/api/sync", dependencies=[Depends(device_ctx)])

TTL = 15.0
_cache: dict[str, tuple[float, dict]] = {}
_lock = threading.Lock()

# COLI runtime detail the MOs do not expose (stratum / offset / packet delay / sat count).
COLI_CENTRAL = "/netsync/synccentral"
COLI_NTP = "/netsync/syncntpcentral"
COLI_PTP = "/netsync/syncptpcentral"
COLI_GPS = "/netsync/gpsstatus"


# --------------------------------------------------------------------------- reads
def _dns(mos: dict, *simples: str) -> list[str]:
    """DNs in the MO index whose leaf RDN class is one of ``simples``."""
    want = set(simples)
    out = [dn for dn in mos if dn.rsplit(",", 1)[-1].split("=", 1)[0] in want]
    out.sort()
    return out


def _read(node: Any, dn: str) -> dict | None:
    """Live single-MO read, tolerant of failure (returns None)."""
    try:
        mo = node.get_mo(dn, children=False)
    except Exception:
        return None
    if not mo:
        return None
    return {"dn": dn, "attributes": diag.attr_of(mo)}


def _tone(attrs: dict, *status_attrs: str) -> tuple[str, str]:
    """A (tone, label) for a sync MO: generic admin/oper/avail state folded with the
    reference/clock status attributes that actually carry the fault."""
    tone, label = tone_of(attrs)
    for sa in status_attrs:
        v = attrs.get(sa)
        if v in (None, ""):
            continue
        tone = worst(tone, op_tone(v))
        if label in ("", "Unlocked", "Enabled"):
            label = pretty(v)
    return tone, label


# --------------------------------------------------------------------------- chain assembly
def _assemble(node: Any) -> dict:
    node.require()
    idx = node.index
    with idx.lock:
        mos = dict(idx.mos)

    clock_dn = next(iter(_dns(mos, "RadioEquipmentClock")), None)
    ref_dns = _dns(mos, "RadioEquipmentClockReference")
    ntp_dns = _dns(mos, "NtpFrequencySync")
    ptp_dns = _dns(mos, "PtpBoundaryOrdinaryClock", "PtpClock", "BoundaryClock", "FrequencySyncIO", "TimeSyncIO")

    evidence: list[diag.Evidence] = []

    def ev_all(dn: str, attrs: dict, keys: list[str]) -> None:
        for k in keys:
            if k in attrs:
                evidence.append(diag.mo_ev(dn, k, attrs[k]))

    clock = None
    if clock_dn:
        mo = _read(node, clock_dn)
        if mo:
            a = mo["attributes"]
            t, label = _tone(a, "radioClockState")
            clock = {"dn": clock_dn, "attributes": a, "tone": t, "status": label}
            ev_all(clock_dn, a, ["radioClockState", "clockOperQuality", "clockSettledQuality", "selectionProcessMode"])

    references = []
    for dn in ref_dns:
        mo = _read(node, dn)
        if not mo:
            continue
        a = mo["attributes"]
        t, label = _tone(a, "referenceStatus")
        references.append({
            "dn": dn,
            "attributes": a,
            "tone": t,
            "status": label,
            "type": a.get("syncRefType"),
            "priority": a.get("priority"),
            "selected": diag.norm(a.get("referenceStatus")) in ("NO_FAULT", "0"),
        })
        ev_all(dn, a, ["syncRefType", "referenceStatus", "operQualityLevel", "receivedQualityLevel",
                       "availabilityStatus", "administrativeState", "priority"])
    references.sort(key=lambda r: (r["priority"] if isinstance(r["priority"], int) else 99))

    ntp = []
    for dn in ntp_dns:
        mo = _read(node, dn)
        if not mo:
            continue
        a = mo["attributes"]
        t, label = _tone(a, "ntpFrequencySyncStatus", "operationalState")
        ntp.append({"dn": dn, "attributes": a, "tone": t, "status": label})
        ev_all(dn, a, ["ntpFrequencySyncStatus", "syncServerNtpIpAddress", "addressIPv4Reference",
                       "dscp", "operationalState", "administrativeState"])

    ptp = []
    for dn in ptp_dns:
        mo = _read(node, dn)
        if not mo:
            continue
        a = mo["attributes"]
        t, label = _tone(a, "ptpClockState", "operationalState", "availabilityStatus")
        ptp.append({"dn": dn, "attributes": a, "tone": t, "status": label})

    # GNSS: a GNSS reference plus COLI gpsstatus detail.
    has_gnss = any("GNSS" in diag.norm(r["attributes"].get("syncRefType"))
                   or "GPS" in diag.norm(r["attributes"].get("syncRefType")) for r in references)

    return {
        "clock": clock,
        "references": references,
        "ntp": ntp,
        "ptp": ptp,
        "gnss": {"present": has_gnss},
        "evidence": [e.to_json() for e in evidence],
        "_evidence_objs": evidence,
        "coli": {},
        "indexTs": idx.ts,
    }


# --------------------------------------------------------------------------- rules
def _rules(node: Any, chain: dict) -> list[diag.Finding]:
    out: list[diag.Finding] = []
    clock = chain.get("clock")
    refs = chain.get("references") or []
    ntp = chain.get("ntp") or []

    # 1) NTP-frequency source quality — the headline fault behind many "Dependency failed" cases.
    for n in ntp:
        a = n["attributes"]
        if diag.norm(a.get("ntpFrequencySyncStatus")) == "LOW_STRATUM":
            addr = a.get("syncServerNtpIpAddress") or a.get("addressIPv4Reference") or "the configured NTP server"
            refs_doc = [d for d in (
                diag.attr_doc(node, "NtpFrequencySync", "ntpFrequencySyncStatus"),
                diag.enum_member_doc(node, "NtpFrequencySync", "ntpFrequencySyncStatus",
                                     a.get("ntpFrequencySyncStatus")),
            ) if d]
            out.append(diag.Finding(
                id="ntp-low-stratum",
                severity="critical",
                cause=f"NTP server {addr} stratum is too high to qualify as a frequency reference.",
                explanation=("NTP-frequency sync needs a low-stratum (effectively stratum-1, "
                             "GPS/PTP-disciplined) source. Fix the server, point NtpFrequencySync at a "
                             "qualified one, or give this node GPS."),
                mo=n["dn"],
                evidence=[diag.mo_ev(n["dn"], "ntpFrequencySyncStatus", a.get("ntpFrequencySyncStatus"))],
                modelRefs=refs_doc,
                fix=diag.fix_task("sync-priority", text="Add or reprioritise a qualified frequency reference (GPS/PTP)"),
            ))

    # 2) Faulted references.
    for r in refs:
        rs = diag.norm(r["attributes"].get("referenceStatus"))
        if rs in ("", "NO_FAULT", "0"):
            continue
        sev = "critical" if r["tone"] == "critical" else "warning"
        rtype = r.get("type") or "reference"
        refs_doc = [d for d in (
            diag.enum_member_doc(node, "RadioEquipmentClockReference", "referenceStatus",
                                 r["attributes"].get("referenceStatus")),
        ) if d]
        out.append(diag.Finding(
            id=f"ref-fault:{r['dn']}",
            severity=sev,
            cause=f"Sync reference {rtype} is faulted ({pretty(r['attributes'].get('referenceStatus'))}).",
            explanation="This reference cannot currently discipline the clock; the node falls back to the "
                        "next priority reference or to holdover.",
            mo=r["dn"],
            evidence=[diag.mo_ev(r["dn"], "referenceStatus", r["attributes"].get("referenceStatus"))],
            modelRefs=refs_doc,
            fix=diag.fix_task("sync-priority", target=r["dn"], text="Review sync reference priority"),
        ))

    # 3) Clock state.
    if clock:
        st = diag.norm(clock["attributes"].get("radioClockState"))
        doc = [d for d in (diag.enum_member_doc(node, "RadioEquipmentClock", "radioClockState",
                                                 clock["attributes"].get("radioClockState")),) if d]
        if st in ("RNT_TIME_LOCKED", "TIME_LOCKED"):
            out.append(diag.Finding(
                id="clock-locked", severity="good",
                cause="Radio equipment clock is locked to a qualified reference.",
                mo=clock["dn"],
                evidence=[diag.mo_ev(clock["dn"], "radioClockState", clock["attributes"].get("radioClockState"))],
                modelRefs=doc))
        elif st == "FREQUENCY_HOLDOVER":
            out.append(diag.Finding(
                id="clock-holdover", severity="warning",
                cause="Clock is in frequency holdover — no qualified reference is disciplining it.",
                explanation="The clock is coasting on its last known frequency. If no reference recovers, "
                            "timing will drift out of spec and dependent cells will degrade.",
                mo=clock["dn"],
                evidence=[diag.mo_ev(clock["dn"], "radioClockState", clock["attributes"].get("radioClockState"))],
                modelRefs=doc,
                fix=diag.fix_task("sync-priority", text="Restore a qualified sync reference")))
        elif st and st not in ("RNT_NODE_SYNCHRONISED",):
            out.append(diag.Finding(
                id="clock-unlocked", severity="critical",
                cause=f"Radio equipment clock is not locked ({pretty(clock['attributes'].get('radioClockState'))}).",
                mo=clock["dn"],
                evidence=[diag.mo_ev(clock["dn"], "radioClockState", clock["attributes"].get("radioClockState"))],
                modelRefs=doc,
                fix=diag.fix_task("sync-priority", text="Configure a sync reference")))

    # 4) No reference at all.
    if clock and not refs:
        out.append(diag.Finding(
            id="no-reference", severity="critical",
            cause="No sync reference is configured for the radio equipment clock.",
            explanation="Without a reference the clock can only free-run or hold over.",
            mo=clock["dn"],
            fix=diag.fix_task("sync-priority", text="Add a sync reference")))

    return out


def _summary(chain: dict, findings: list[diag.Finding]) -> dict:
    tone = "good"
    for f in findings:
        tone = worst(tone, f.severity if f.severity in ("good", "neutral", "warning", "critical") else "neutral")
    if chain.get("clock"):
        tone = worst(tone, chain["clock"]["tone"])
    crit = [f for f in findings if f.severity == "critical"]
    warn = [f for f in findings if f.severity == "warning"]
    if crit:
        headline = crit[0].cause
    elif warn:
        headline = warn[0].cause
    elif chain.get("clock"):
        headline = chain["clock"]["status"] or "Synchronization healthy"
    else:
        headline = "No synchronization objects found on this node"
    return {"tone": tone, "headline": headline, "critical": len(crit), "warning": len(warn)}


# --------------------------------------------------------------------------- endpoint
@router.get("")
def sync(request: Request, refresh: bool = False, coli: int = 1) -> dict:
    rt = request.state.rt
    node = rt.node
    now = time.time()
    if not refresh:
        with _lock:
            hit = _cache.get(rt.id)
        if hit and now - hit[0] < TTL:
            return hit[1]

    chain = _assemble(node)

    # COLI detail (best-effort; never fails the panel). Run central always, then the relevant one(s).
    if coli:
        cmds = [COLI_CENTRAL]
        if chain["ntp"]:
            cmds.append(COLI_NTP)
        if chain["ptp"]:
            cmds.append(COLI_PTP)
        if chain["gnss"]["present"]:
            cmds.append(COLI_GPS)
        try:
            runner = rt.coli()
            for cmd in cmds:
                try:
                    chain["coli"][cmd] = runner.run(cmd, timeout=25)
                    chain["_evidence_objs"].append(diag.coli_ev(cmd, chain["coli"][cmd]))
                except Exception as e:  # one bad command must not sink the rest
                    chain["coli"][cmd] = f"(unavailable: {e})"
        except Exception:
            pass

    findings = _rules(node, chain)
    chain["evidence"] = [e.to_json() for e in chain.pop("_evidence_objs")]
    out = {
        "clock": chain["clock"],
        "references": chain["references"],
        "ntp": chain["ntp"],
        "ptp": chain["ptp"],
        "gnss": chain["gnss"],
        "coli": chain["coli"],
        "findings": [f.to_json() for f in findings],
        "evidence": chain["evidence"],
        "summary": _summary(chain, findings),
        "cli": {"ts": chain["indexTs"], "ttl": TTL},
    }
    with _lock:
        _cache[rt.id] = (now, out)
    return out
