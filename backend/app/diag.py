"""Diagnostics engine — read evidence, interpret it against the model, name a cause, suggest a fix.

Read-only by design. Features 1 (Sync Doctor), 2 (root-cause explainer) and 6 (guided runbooks)
are three faces of one thing and build on this module. Nothing here writes to the node; a suggested
fix is either advisory text or a handle to an existing task in ``tasks.py`` that the UI deep-links to.

Every verdict carries provenance: the exact MO attribute / COLI command / alarm it was read from, and
the plain-English text taken from the node's *own* model (so explanations stay version-accurate).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


# --------------------------------------------------------------------------- evidence
@dataclass
class Evidence:
    """One traceable read behind a verdict. ``kind`` is 'mo' | 'coli' | 'alarm'."""

    kind: str
    source: str           # MO DN, COLI command, or 'AlarmLog'
    detail: str = ""      # attribute name, probable cause, ...
    value: Any = None

    def to_json(self) -> dict:
        return {"kind": self.kind, "source": self.source, "detail": self.detail, "value": self.value}


def mo_ev(dn: str, attr: str, value: Any) -> Evidence:
    return Evidence("mo", dn, attr, value)


def coli_ev(cmd: str, text: Any) -> Evidence:
    return Evidence("coli", cmd, "", text)


def alarm_ev(dn: str, detail: str, value: Any = None) -> Evidence:
    return Evidence("alarm", dn, detail, value)


# --------------------------------------------------------------------------- findings
@dataclass
class Finding:
    """A named cause with provenance. ``severity`` reuses the topology tones plus 'info':
    good | neutral | info | warning | critical (the frontend's opTone understands these)."""

    id: str
    severity: str
    cause: str
    explanation: str = ""
    mo: str | None = None
    evidence: list[Evidence] = field(default_factory=list)
    modelRefs: list[dict] = field(default_factory=list)
    fix: dict | None = None

    def to_json(self) -> dict:
        return {
            "id": self.id,
            "severity": self.severity,
            "cause": self.cause,
            "explanation": self.explanation,
            "mo": self.mo,
            "evidence": [e.to_json() for e in self.evidence],
            "modelRefs": self.modelRefs,
            "fix": self.fix,
        }


# --------------------------------------------------------------------------- fixes
def fix_task(task: str, target: str | None = None, text: str = "") -> dict:
    """A handle to an existing task wizard (``tasks.py`` id). The UI deep-links to
    ``/tasks?task=<task>&target=<dn>``; remediation itself stays in the task pipeline."""
    f: dict = {"kind": "task", "task": task, "text": text}
    if target:
        f["target"] = target
    return f


def advice(text: str) -> dict:
    """Advisory-only fix — nothing in EEM can action it (e.g. fix an external NTP server)."""
    return {"kind": "advice", "text": text}


# --------------------------------------------------------------------------- model text
# These pull the node's own description text so a verdict can cite the model it was judged against.
def attr_doc(node: Any, cls: str, attr: str) -> dict | None:
    """``{cls, attr, text?}`` for one attribute, text from the node's MOM description."""
    try:
        a = node.mom.attr(cls, attr)
    except Exception:
        return None
    if not a:
        return None
    out: dict = {"cls": cls, "attr": attr}
    if a.get("description"):
        out["text"] = a["description"]
    return out


def enum_member_doc(node: Any, cls: str, attr: str, value: Any) -> dict | None:
    """``{cls, attr, value, text?}`` for the enum member ``value`` of an attribute, text from the MOM."""
    try:
        a = node.mom.attr(cls, attr)
        if not a:
            return None
        t = a.get("type")
        if not isinstance(t, dict) or t.get("kind") != "enum":
            return None
        ed = node.mom.enum_def(t)
        if not ed:
            return None
        sval = str(value)
        for m in ed.get("members", []):
            if sval == str(m.get("name")) or sval == str(m.get("value")):
                d: dict = {"cls": cls, "attr": attr, "value": value}
                if m.get("description"):
                    d["text"] = m["description"]
                return d
    except Exception:
        return None
    return None


# --------------------------------------------------------------------------- small read helpers
def norm(v: Any) -> str:
    """Upper-cased string form of an attribute value, for enum comparisons."""
    return str(v if v is not None else "").strip().upper()


def attr_of(mo: dict) -> dict:
    """Attributes dict of an MO read, tolerant of the two shapes get_mo / multi_get return."""
    return mo.get("attributes") or mo.get("a") or {}
