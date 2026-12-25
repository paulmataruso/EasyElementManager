"""Prerequisite resolver: what must exist before an MO can be created (and work).

Given the staged changeset and a target MO (or every staged create), list per target:

* missing parents (the containment path),
* moRef attributes that must point somewhere (mandatory in the model, or needed for the MO to
  work: a cell without a SectorCarrier, an InterfaceIPv4 without encapsulation...), and whether
  a valid, free target exists among the MOs on the node plus the staged ones,
* references the parent must carry (TermPointToMme -> ENodeBFunction.sctpRef ...).

For every unmet need it suggests how to satisfy it: free existing MOs, physical hardware that is
not modelled yet (from hardware.py: TN_A without a TnPort, a radio seen in lhlist without a
FieldReplaceableUnit...), or a generic create of a fitting class under a valid parent, checked
against the max cardinality. Suggested creates are resolved recursively, and an ordered plan of
staged creates is returned that makes the target complete in one transaction.

Nothing here talks to the node except through the MO index and the cached hardware facts.
"""
from __future__ import annotations

import logging
import re
import string
from collections import defaultdict
from typing import Any

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from .devices import device_ctx
from .netconf import normalize_dn

log = logging.getLogger("prereq")
router = APIRouter(prefix="/api", dependencies=[Depends(device_ctx)])

ME = "ManagedElement=1"
MAX_DEPTH = 7

_CLS_TOKEN = re.compile(r"\b[A-Z][A-Za-z0-9]{2,}\b")
_EXCLUSIVE = [
    re.compile(r"\bOnly one \w+ MO can refer to (the )?same\b", re.I),
    re.compile(r"\b(Two or more|two \w+s?) .{0,80}cannot (refer to|reserve) (the )?same\b", re.I),
    re.compile(r"\bMust be unique\b", re.I),
]
_MUST_SET = re.compile(r"(^|\.\s+)Must not be empty\b|\bmust always be set\b", re.I)

# moRefs that are optional in the model but without which the MO does not do its job
FUNCTIONAL: dict[tuple[str, str], dict[str, Any]] = {
    ("InterfaceIPv4", "encapsulation"): {"why": "Carries the IP interface: a VlanPort, EthernetPort or LagPort (unless it is a loopback)",
                                         "unless": "loopback", "prefer": ["VlanPort", "EthernetPort", "LagPort"]},
    ("InterfaceIPv6", "encapsulation"): {"why": "Carries the IP interface: a VlanPort, EthernetPort or LagPort (unless it is a loopback)",
                                         "unless": "loopback", "prefer": ["VlanPort", "EthernetPort", "LagPort"]},
    ("EUtranCellFDD", "sectorCarrierRef"): {"why": "Without a SectorCarrier the cell has no radio and cannot be enabled", "exclusive": True},
    ("EUtranCellTDD", "sectorCarrierRef"): {"why": "Without a SectorCarrier the cell has no radio and cannot be enabled", "exclusive": True},
    ("SectorEquipmentFunction", "rfBranchRef"): {"why": "The antenna branches (RF ports on a radio) this sector uses",
                                                 "prefer": ["RfBranch"], "exclusive": True},
    ("RfBranch", "rfPortRef"): {"why": "The RF connector on the radio this branch is cabled to", "exclusive": True},
    ("NRCellDU", "nRSectorCarrierRef"): {"why": "Without an NRSectorCarrier the NR cell has no radio", "exclusive": True},
    ("NRSectorCarrier", "sectorEquipmentFunctionRef"): {"why": "The sector equipment (radio and antennas) that carries this NR carrier"},
    ("ENodeBFunction", "sctpRef"): {"why": "SCTP endpoint for S1 and X2 control signalling"},
    ("ENodeBFunction", "upIpAddressRef"): {"why": "IP address for S1 and X2 user plane", "prefer": ["AddressIPv4"]},
}
PREFER: dict[tuple[str, str], list[str]] = {
    ("SctpEndpoint", "localIpAddress"): ["AddressIPv4"],
    ("VlanPort", "encapsulation"): ["EthernetPort"],
    ("RadioEquipmentClockReference", "encapsulation"): ["TimeSyncIO", "FrequencySyncIO"],
    ("RiLink", "riPortRef1"): ["RiPort"],
    ("RiLink", "riPortRef2"): ["RiPort"],
    ("LocalIpEndpoint", "addressRef"): ["AddressIPv4"],
}
# reservedBy classes that make a candidate unusable for an attribute (besides the owner class for exclusive refs)
BLOCKED_BY: dict[tuple[str, str], set[str]] = {
    ("InterfaceIPv4", "encapsulation"): {"InterfaceIPv4", "VlanPort", "LagPort"},
    ("InterfaceIPv6", "encapsulation"): {"InterfaceIPv6", "VlanPort", "LagPort"},
    ("VlanPort", "encapsulation"): {"InterfaceIPv4", "InterfaceIPv6", "LagPort"},
    ("LagPort", "encapsulation"): {"LagPort", "VlanPort", "InterfaceIPv4", "InterfaceIPv6"},
    ("RiLink", "riPortRef1"): {"RiLink"},
    ("RiLink", "riPortRef2"): {"RiLink"},
    ("TimeSyncIO", "encapsulation"): {"TimeSyncIO", "FrequencySyncIO"},
}
# references the parent must carry for the MO to work
CONTEXT: dict[str, list[tuple[str, str]]] = {
    "TermPointToMme": [("sctpRef", "S1 signalling to this MME runs over ENodeBFunction.sctpRef"),
                       ("upIpAddressRef", "S1-U user plane uses ENodeBFunction.upIpAddressRef")],
}
# the two ends of a link sit on different units
OTHER_UNIT: dict[tuple[str, str], str] = {("RiLink", "riPortRef1"): "riPortRef2", ("RiLink", "riPortRef2"): "riPortRef1"}
# physical connectors: the id must match the label on the unit, so they are never invented by a plan
# (they come from hardware discovery, or the operator names them)
PHYSICAL = {"TnPort", "RiPort", "SyncPort", "RfPort", "EcPort", "RdiPort", "DiPort", "IplPort", "AlarmPort", "SfpModule"}
ID_FROM = {"EthernetPort": "encapsulation"}       # name the new MO after what it sits on (EthernetPort=TN_A on TnPort=TN_A)
LETTER_IDS = {"RfPort", "RiPort"}


# =================================================================== shared helpers (also used by the ref picker)
def short(q: str | None) -> str:
    return (q or "").split(":")[-1]


def flat_refs(v: Any) -> list[str]:
    if isinstance(v, str):
        return [v] if v.startswith("ManagedElement=") else []
    if isinstance(v, list):
        return [x for i in v for x in flat_refs(i)]
    if isinstance(v, dict):
        return [x for i in v.values() for x in flat_refs(i)]
    return []


def index_by_cls(mos: dict) -> dict[str, list[str]]:
    by: dict[str, list[str]] = defaultdict(list)
    for dn, v in mos.items():
        by[short(v.get("q"))].append(dn)
    return by


def _rdn_cls(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _id(dn: str) -> str:
    return dn.rsplit("=", 1)[-1]


def _parent(dn: str) -> str:
    return dn.rsplit(",", 1)[0] if "," in dn else ""


def candidate_classes(node, by_cls: dict[str, list[str]], ref: str | None = None, owner: str | None = None,
                      attr: str | None = None, desc: str | None = None, dn: str | None = None,
                      current: list[str] | tuple = (), cls: str | None = None) -> dict[str, list[str]]:
    """Which classes fit a moRef value, with the evidence for each: the ref type, classes named in
    the description or a validation rule, what other MOs of the owner class point to, the current value."""
    mos = node.index.mos
    owner_s = short(owner)
    reasons: dict[str, list[str]] = {}

    def why(c: str, r: str) -> None:
        if c and r not in reasons.setdefault(c, []):
            reasons[c].append(r)

    if cls:
        why(short(cls), "chosen")
        return reasons
    known = {short(q) for q in node.mom.classes}
    r = short(ref)
    if r and r != "ManagedObject":
        why(r, "type of the reference")
    if desc:
        hits = [t for t in dict.fromkeys(_CLS_TOKEN.findall(desc)) if t in known and t not in ("ManagedObject", "ManagedElement")]
        if len(hits) > 1 and owner_s in hits:
            hits.remove(owner_s)  # "this EthernetPort ..." names the owner, not a target
        for t in hits:
            why(t, "named in the model description")
    if owner_s and attr:
        # the class's validation rules often name the target ("encapsulation attribute must refer to TnPort MO")
        oc = node.mom.cls(owner) or node.mom.cls(owner_s)
        for rule in (oc or {}).get("rules", []):
            if attr in (rule.get("attrs") or []):
                for t in _CLS_TOKEN.findall(rule["text"]):
                    if t in known and t not in (owner_s, "ManagedObject", "ManagedElement") and f"{t} MO" in rule["text"] \
                            and re.search(rf"(refer|point)\w*\s+(only\s+)?to\s+(an?\s+)?(existing\s+)?{t}\b", rule["text"]):
                        why(t, "named in a validation rule")
        used: dict[str, int] = {}
        for d in by_cls.get(owner_s, []):
            if d == dn:
                continue
            for x in flat_refs(mos[d]["a"].get(attr)):
                t = mos.get(x)
                c = short(t["q"]) if t else _rdn_cls(x)
                used[c] = used.get(c, 0) + 1
        for c, n in used.items():
            why(c, f"used by {n} other {owner_s}{'s' if n > 1 else ''}")
    for x in current or ():
        t = mos.get(x)
        why(short(t["q"]) if t else _rdn_cls(x), "current value")
    return reasons


RANK = {"chosen": 0, "type of the reference": 1, "usual choice": 1, "named in the model description": 2,
        "named in a validation rule": 2, "current value": 4}


def rank_classes(reasons: dict[str, list[str]], counts: dict[str, int] | None = None) -> list[str]:
    counts = counts or {}
    return sorted(reasons, key=lambda c: (min(RANK.get(r, 3) for r in reasons[c]), -counts.get(c, 0), c))


def create_info(node, cls_name: str, by_cls: dict[str, list[str]], limit: int = 40) -> dict:
    """Where an MO of a class can be created by the operator: parent instances and max cardinality."""
    mom = node.mom
    qs = mom.by_name.get(short(cls_name)) or []
    for q in qs:
        rels = [(pq, rel) for pq, lst in mom.children.items() for rel in lst if rel["class"] == q and rel.get("canCreate")]
        if not rels:
            continue
        parents = []
        for pq, rel in rels:
            for p in sorted(by_cls.get(short(pq), []))[:limit]:
                n = sum(1 for d in by_cls.get(short(q), []) if _parent(d) == p)
                parents.append({"dn": p, "cls": short(pq), "count": n, "max": rel.get("max"),
                                "full": rel.get("max") is not None and n >= rel["max"]})
        return {"q": q, "canCreate": True, "systemCreated": bool((mom.cls(q) or {}).get("systemCreated")),
                "parentClasses": [short(pq) for pq, _ in rels], "parents": parents}
    q = qs[0] if qs else None
    return {"q": q, "canCreate": False, "systemCreated": bool((mom.cls(q) or {}).get("systemCreated")) if q else False,
            "parentClasses": [short(p) for p in mom.parents.get(q, [])] if q else [], "parents": []}


# =================================================================== resolver
class Ctx:
    def __init__(self, node, changes: list[dict], hw: dict | None):
        self.node, self.mom, self.mos = node, node.mom, node.index.mos
        self.by_cls = index_by_cls(self.mos)
        self.staged: dict[str, dict] = {}
        self.sets: dict[str, dict] = defaultdict(dict)
        self.deleted: list[str] = []
        for ch in changes or []:
            try:
                dn = normalize_dn(ch.get("dn") or "")
            except Exception:
                continue
            op = ch.get("op")
            if op == "create":
                self.staged[dn] = dict(ch.get("attrs") or {})
            elif op == "set":
                self.sets[dn].update(ch.get("attrs") or {})
            elif op == "delete":
                self.deleted.append(dn)
        self.planned: dict[str, dict] = {}   # creates this response suggests (dn -> attrs)
        self.claimed: set[str] = set()       # MOs already handed to an exclusive reference in this plan
        self.hw = (hw or {}).get("items") or []
        self._extra: dict[str, list[str]] = defaultdict(list)
        for dn in self.staged:
            self._extra[self.cls_of(dn)].append(dn)

    # ------------------------------------------------------------ facts
    def gone(self, dn: str) -> bool:
        return any(dn == d or dn.startswith(d + ",") for d in self.deleted)

    def on_node(self, dn: str) -> bool:
        return dn in self.mos and not self.gone(dn)

    def exists(self, dn: str) -> bool:
        return self.on_node(dn) or dn in self.staged or dn in self.planned

    def where(self, dn: str) -> str:
        return "planned" if dn in self.planned else "staged" if dn in self.staged else "node" if self.on_node(dn) else "missing"

    def q_of(self, dn: str) -> str | None:
        if dn in self.mos:
            return self.mos[dn].get("q")
        try:
            return self.node.codec.class_of(dn)
        except Exception:
            return self.mom.qualify(_rdn_cls(dn))

    def cls_of(self, dn: str) -> str:
        return short(self.q_of(dn)) or _rdn_cls(dn)

    def attrs(self, dn: str) -> dict:
        if dn in self.planned:
            return self.planned[dn]
        if dn in self.staged:
            return self.staged[dn]
        a = dict((self.mos.get(dn) or {}).get("a") or {})
        a.update(self.sets.get(dn) or {})
        return a

    def instances(self, cls: str) -> list[str]:
        out = [d for d in self.by_cls.get(cls, []) if not self.gone(d)]
        out += [d for d in self._extra.get(cls, []) if d not in self.mos]
        out += [d for d in self.planned if self.cls_of(d) == cls and d not in out]
        return sorted(set(out))

    def users(self, dn: str) -> list[str]:
        """MOs that reference dn: the node's reservedBy, plus staged/planned creates and sets pointing at it."""
        out = [x for x in flat_refs((self.mos.get(dn) or {}).get("a", {}).get("reservedBy")) if not self.gone(x)]
        for d, a in list(self.staged.items()) + list(self.planned.items()) + list(self.sets.items()):
            if dn in flat_refs(a) and d not in out:
                out.append(d)
        return out

    def state(self, dn: str) -> dict:
        a = (self.mos.get(dn) or {}).get("a") or {}
        return {k: a[k] for k in ("administrativeState", "operationalState", "userLabel") if a.get(k) not in (None, "", [])}

    # ------------------------------------------------------------ model
    def specs(self, q: str | None, attrs: dict) -> list[dict]:
        """The moRef attributes of a class that must be set: mandatory, or needed to work."""
        c = self.mom.cls(q) if q else None
        if not c:
            return []
        name = c["name"]
        out = []
        for a in c["attributes"]:
            if a.get("readOnly") or a.get("key"):
                continue
            t = a["type"]
            multi = t.get("kind") == "sequence"
            inner = t.get("of") if multi else t
            if (inner or {}).get("kind") != "moRef":
                continue
            fn = FUNCTIONAL.get((name, a["name"]))
            text = f"{a.get('description') or ''}\n{a.get('dependencies') or ''}"
            if a.get("mandatory"):
                level, why = "required", "Mandatory in the model"
            elif fn:
                level, why = "needed", fn["why"]
            elif _MUST_SET.search(a.get("description") or ""):
                level, why = "needed", "The model says it must not be empty"
            else:
                continue
            if fn and fn.get("unless") and attrs.get(fn["unless"]) not in (None, False, "", "false"):
                continue
            blocked = set(BLOCKED_BY.get((name, a["name"]), set()))
            exclusive = bool((fn or {}).get("exclusive")) or any(p.search(text) for p in _EXCLUSIVE) or name in blocked
            if exclusive:
                blocked.add(name)
            out.append({"attr": a["name"], "def": a, "level": level, "why": why, "multi": multi, "ref": inner.get("ref"),
                        "exclusive": exclusive, "blocked": blocked,
                        "prefer": (fn or {}).get("prefer") or PREFER.get((name, a["name"])) or []})
        return out

    def rel(self, parent_q: str | None, q: str) -> dict | None:
        return next((r for r in self.mom.children.get(parent_q or "", []) if r["class"] == q), None)

    def creatable_q(self, cls: str) -> str | None:
        for q in self.mom.by_name.get(cls, []):
            if any(r["class"] == q and r.get("canCreate") for lst in self.mom.children.values() for r in lst):
                return q
        return None

    def next_id(self, parent: str, cls: str) -> str:
        taken = {_id(d) for d in self.instances(cls) if _parent(d) == parent} | \
                {_id(d) for d in self.claimed if _parent(d) == parent and _rdn_cls(d) == cls}
        if cls in LETTER_IDS:
            for ch in string.ascii_uppercase:
                if ch not in taken:
                    return ch
        n = 1
        while str(n) in taken:
            n += 1
        return str(n)

    def hw_for(self, classes: list[str]) -> list[dict]:
        """Unmodelled hardware whose own MO, or the MO that goes on it, is of one of the classes."""
        out = []
        for it in self.hw:
            for step in [it.get("create")] + list(it.get("next") or []):
                if not step or step.get("cls") not in classes or not step.get("dn") or self.exists(step["dn"]):
                    continue
                # an EthernetPort on TN_A is only offered once TN_A itself is the create's prerequisite
                out.append({"key": it["key"], "kind": it["kind"], "label": it["label"], "name": it.get("name"),
                            "summary": it.get("summary"), "state": it.get("state"), "notes": it.get("notes") or [],
                            "create": step, "direct": step is it.get("create"), "hwModelled": it.get("modelled")})
        return out


def _brief(c: dict | None) -> dict | None:
    if not c:
        return None
    return {k: c.get(k) for k in ("cls", "q", "parent", "id", "dn", "attrs", "why", "max", "count", "full", "source",
                                   "complete", "incomplete", "parents", "hw")}


def plan_create(ctx: Ctx, cls: str, depth: int, chain: tuple, *, dn: str | None = None, parent: str | None = None,
                id_hint: str | None = None, attrs: dict | None = None, why: str | None = None, source: str = "model",
                hw: str | None = None, register: bool = True) -> dict | None:
    """A suggested create of `cls` (or of exactly `dn`), with its own needs resolved recursively.
    With register=True the create (and what it picks) is reserved in ctx so later needs see it."""
    q = ctx.q_of(dn) if dn else ctx.creatable_q(cls)
    if not q:
        return None
    cls = short(q)
    if q in chain or depth > MAX_DEPTH:
        return {"cls": cls, "q": q, "dn": dn, "parent": parent or (_parent(dn) if dn else None), "id": _id(dn) if dn else id_hint,
                "attrs": dict(attrs or {}), "needs": [], "truncated": True, "complete": False, "incomplete": [], "source": source}
    chain = chain + (q,)
    parents: list[dict] = []
    parent_create = None
    if dn:
        parent = _parent(dn)
    else:
        # where it can go: existing / staged / planned instances of each creatable parent class
        rels = [(pq, r) for pq, lst in ctx.mom.children.items() for r in lst if r["class"] == q and r.get("canCreate")]
        for pq, r in rels:
            for p in ctx.instances(short(pq)):
                n = sum(1 for d in ctx.instances(cls) if _parent(d) == p)
                parents.append({"dn": p, "cls": short(pq), "count": n, "max": r.get("max"), "where": ctx.where(p),
                                "full": r.get("max") is not None and n >= r["max"], "siblings": n})
        if parent and not any(p["dn"] == parent for p in parents):
            parent = None
        if not parent:
            ok = [p for p in parents if not p["full"]]
            ok.sort(key=lambda p: (p["where"] not in ("planned", "staged"), p["siblings"] == 0, p["dn"]))
            parent = ok[0]["dn"] if ok else None
        if not parent and not parents and rels:
            # no instance of any parent class: plan the parent too (the first one that resolves)
            for pq, _ in rels:
                pc = plan_create(ctx, short(pq), depth + 1, chain, why=f"Parent of the new {cls}", register=register)
                if pc and pc.get("dn"):
                    parent_create, parent = pc, pc["dn"]
                    break
        if not parent:
            return {"cls": cls, "q": q, "dn": None, "parent": None, "id": None, "attrs": dict(attrs or {}), "parents": parents,
                    "needs": [], "complete": False, "incomplete": [], "full": bool(parents), "source": source,
                    "error": "every parent is full" if parents else "no place to create it"}
    pq = ctx.q_of(parent)
    rel = ctx.rel(pq, q)
    mo_id = id_hint or (_id(dn) if dn else None)
    c: dict[str, Any] = {"cls": cls, "q": q, "parent": parent, "id": mo_id, "dn": dn, "attrs": dict(attrs or {}), "why": why,
                         "parents": parents[:20], "max": (rel or {}).get("max"), "source": source, "hw": hw,
                         "count": sum(1 for d in ctx.instances(cls) if _parent(d) == parent)}
    c["full"] = c["max"] is not None and c["count"] >= c["max"]
    needs: list[dict] = []
    if parent_create:
        needs.append({"kind": "parent", "key": "parent", "dn": parent, "cls": parent_create["cls"], "level": "required",
                      "status": "missing", "why": f"{cls} lives under {parent_create['cls']}", "create": [_brief(parent_create)],
                      "pick": {"type": "create", "dn": parent}, "pickCreate": parent_create})
    elif not ctx.exists(parent):
        pc = plan_create(ctx, ctx.cls_of(parent), depth + 1, chain, dn=parent, why=f"Parent of the new {cls}", register=register)
        needs.append({"kind": "parent", "key": "parent", "dn": parent, "cls": ctx.cls_of(parent), "level": "required",
                      "status": "missing", "why": f"{cls} lives under {ctx.cls_of(parent)}", "create": [_brief(pc)] if pc else [],
                      "pick": {"type": "create", "dn": parent} if pc else None, "pickCreate": pc})
    # id: known now unless it should follow what the MO sits on
    provisional = mo_id is None
    if provisional:
        c["id"] = ctx.next_id(parent, cls)
        c["dn"] = f"{parent},{cls}={c['id']}"
    if register:
        ctx.planned[c["dn"]] = c["attrs"]
        ctx.claimed.add(c["dn"])
    for spec in ctx.specs(q, c["attrs"]):
        n = ref_need(ctx, q, c["dn"], c["attrs"], spec, depth + 1, chain, register=register)
        needs.append(n)
        if n.get("pick") and n["status"] != "ok":
            v = n["pick"]["dn"]
            c["attrs"][spec["attr"]] = [v] if spec["multi"] else v
    if cls == "RfPort" and "RiLink" not in {short(x) for x in chain}:
        ln = _unit_link_need(ctx, parent, depth + 1, chain, register=register)
        if ln:
            needs.append(ln)
    if provisional and cls in ID_FROM:
        v = c["attrs"].get(ID_FROM[cls])
        v = v[0] if isinstance(v, list) and v else v
        if isinstance(v, str) and v and not _id(v).isdigit():
            nd = f"{parent},{cls}={_id(v)}"
            if not ctx.exists(nd):
                if register:
                    ctx.planned.pop(c["dn"], None)
                    ctx.claimed.discard(c["dn"])
                    ctx.planned[nd] = c["attrs"]
                    ctx.claimed.add(nd)
                c["id"], c["dn"] = _id(v), nd
    cd = ctx.mom.cls(q) or {}
    c["incomplete"] = [a["name"] for a in cd.get("attributes", [])
                       if a.get("mandatory") and not a.get("key") and not a.get("readOnly")
                       and (a["type"].get("of") or a["type"]).get("kind") != "moRef"
                       and "default" not in a["type"] and c["attrs"].get(a["name"]) in (None, "", [])]
    c["needs"] = needs
    c["complete"] = not c["incomplete"] and not c["full"] and all(
        n["status"] == "ok" or (n.get("pickCreate") and n["pickCreate"].get("complete")) or (n.get("pick") and n["pick"]["type"] == "existing")
        for n in needs if n["level"] == "required" or n["kind"] == "parent")
    return c


def _free(ctx: Ctx, spec: dict, owner_dn: str, dn: str, attrs: dict | None = None) -> tuple[bool, list[str]]:
    users = [u for u in ctx.users(dn) if u != owner_dn]
    blockers = [u for u in users if ctx.cls_of(u) in spec["blocked"]]
    other = OTHER_UNIT.get((short(ctx.q_of(owner_dn)), spec["attr"]))
    if other:
        for v in flat_refs((attrs or {}).get(other)):
            if _parent(v) == _parent(dn):
                blockers.append(f"(same unit as {other})")
    if spec["exclusive"] and dn in ctx.claimed and dn not in ctx.planned:
        blockers.append("(chosen for another reference in this plan)")
    return not blockers, blockers


def ref_need(ctx: Ctx, owner_q: str, owner_dn: str, attrs: dict, spec: dict, depth: int, chain: tuple,
             register: bool = True, kind: str = "ref") -> dict:
    a = spec["def"]
    owner = short(owner_q)
    value = attrs.get(spec["attr"])
    vals = flat_refs(value)
    reasons = candidate_classes(ctx.node, ctx.by_cls, ref=spec["ref"], owner=owner_q, attr=spec["attr"],
                                desc=a.get("description"), dn=owner_dn, current=vals)
    known = set(ctx.mom.by_name)
    for p in spec["prefer"]:
        if p in known:
            reasons.setdefault(p, []).insert(0, "usual choice")
    reasons = {c: r for c, r in reasons.items() if c in known}
    counts = {c: len(ctx.instances(c)) for c in reasons}
    classes = rank_classes(reasons, counts)
    if spec["prefer"]:
        classes.sort(key=lambda c: spec["prefer"].index(c) if c in spec["prefer"] else len(spec["prefer"]))
    existing = []
    for c in classes:
        for d in ctx.instances(c)[:200]:
            if d == owner_dn:
                continue
            free, blockers = _free(ctx, spec, owner_dn, d, attrs)
            existing.append({"dn": d, "cls": c, "where": ctx.where(d), "free": free, "usedBy": blockers[:6], **ctx.state(d)})
    need: dict[str, Any] = {
        "kind": kind, "key": spec["attr"], "attr": spec["attr"], "owner": owner_dn, "ownerCls": owner, "level": spec["level"],
        "why": spec["why"], "multi": spec["multi"], "exclusive": spec["exclusive"],
        "classes": [{"cls": c, "reasons": reasons[c], "count": counts.get(c, 0), **{k: v for k, v in create_info(ctx.node, c, {}).items() if k in ("canCreate", "systemCreated")}}
                    for c in classes],
        "value": value, "existing": [e for e in existing if e["free"]][:40] + [e for e in existing if not e["free"]][:20],
        "hardware": [], "create": [], "pick": None, "pickCreate": None,
        "description": (a.get("description") or "").split("\n")[0][:300], "dependencies": a.get("dependencies"),
    }
    if vals:
        missing = [v for v in vals if not ctx.exists(v)]
        need["status"] = "broken" if missing else "ok"
        need["valueWhere"] = {v: ctx.where(v) for v in vals}
        if not missing:
            return need
    else:
        missing = []
        free = [e for e in existing if e["free"]]
        need["status"] = "choose" if free else "missing"
        if free:
            # what the plan would use: something staged/planned for this, else the first free one on the node
            best = sorted(free, key=lambda e: (e["where"] == "node", classes.index(e["cls"]) if e["cls"] in classes else 99))[0]
            need["pick"] = {"type": "existing", "dn": best["dn"]}
            if spec["exclusive"] and register:
                ctx.claimed.add(best["dn"])
    if need["status"] == "choose":
        need["hardware"] = ctx.hw_for(classes)[:12]
        return need
    # missing or broken: hardware that is not modelled yet, then generic creates
    hw = ctx.hw_for(classes)
    if missing:
        hw = [h for h in hw if h["create"].get("dn") in missing] + [h for h in hw if h["create"].get("dn") not in missing]
    need["hardware"] = hw[:12]
    # in class order (the usual choice first): unmodelled hardware of that class, then a generic create
    pick = None
    gens = []
    for c in classes[:4]:
        if missing and ctx.cls_of(missing[0]) != c:
            continue
        if pick is None:
            for h in hw:
                st = h["create"]
                if st.get("cls") != c or (missing and st.get("dn") not in missing) or not st.get("dn"):
                    continue
                pc = plan_create(ctx, st["cls"], depth, chain, dn=st["dn"], attrs=st.get("attrs"),
                                 why=st.get("why") or f"{h['label']}: {h.get('summary') or ''}".strip(" :"),
                                 source="hardware", hw=h["key"], register=register)
                if pc and pc.get("dn"):
                    pick = pc
                    break
        if pick is None and (c not in PHYSICAL or missing):
            pc = plan_create(ctx, c, depth, chain, dn=missing[0] if missing else None,
                             why=f"For {owner}.{spec['attr']}", register=register)
            if pc and pc.get("dn"):
                pick = pc
                gens.append(_brief(pc))
                continue
        info = create_info(ctx.node, c, ctx.by_cls)
        if info["canCreate"]:
            gens.append({"cls": c, "q": info["q"], "parents": info["parents"][:20], "parent": None, "id": None, "dn": None,
                         "attrs": {}, "why": f"For {owner}.{spec['attr']}", "source": "model", "complete": None,
                         "physical": c in PHYSICAL,
                         "note": "The id must match the connector label on the unit." if c in PHYSICAL else None})
    need["create"] = gens
    if pick:
        need["pick"] = {"type": "create", "dn": pick["dn"], "source": pick.get("source")}
        need["pickCreate"] = pick
    return need


def _unit_link_need(ctx: Ctx, fru: str, depth: int, chain: tuple, register: bool = True) -> dict | None:
    """An RF port is only usable if its radio is connected to the baseband: an RiLink must reach
    one of the radio's RiPorts (cell -> ... -> RfPort -> radio FRU -> RiLink -> RiPort)."""
    if not fru or ctx.cls_of(fru) != "FieldReplaceableUnit":
        return None
    ports = [d for d in ctx.instances("RiPort") if _parent(d) == fru]
    links = [l for l in ctx.instances("RiLink")
             if any(r in ports for r in flat_refs(ctx.attrs(l).get("riPortRef1")) + flat_refs(ctx.attrs(l).get("riPortRef2")))]
    need: dict[str, Any] = {"kind": "link", "key": f"link:{fru}", "attr": None, "owner": fru, "ownerCls": "FieldReplaceableUnit",
                            "level": "needed", "why": "The radio must be connected to the baseband by an RiLink", "multi": False,
                            "classes": [{"cls": "RiLink", "reasons": ["radio connection"], "count": len(links)}],
                            "value": links[0] if links else None, "existing": [{"dn": l, "cls": "RiLink", "where": ctx.where(l), "free": True, "usedBy": []} for l in links],
                            "hardware": [], "create": [], "pick": None, "pickCreate": None, "status": "ok" if links else "missing"}
    if links:
        return need
    pc = plan_create(ctx, "RiLink", depth, chain, attrs={"riPortRef1": ports[0]} if ports else {},
                     why=f"Connects {fru.split(',')[-1]} to a baseband RI port", register=register)
    if pc and pc.get("dn"):
        need["pick"] = {"type": "create", "dn": pc["dn"], "source": "model"}
        need["pickCreate"] = pc
        need["create"] = [_brief(pc)]
    return need


def _context_needs(ctx: Ctx, cls: str, dn: str, depth: int, chain: tuple) -> list[dict]:
    out = []
    p = _parent(dn)
    pq = ctx.q_of(p)
    for attr, why in CONTEXT.get(cls, []):
        spec = next((s for s in _all_ref_specs(ctx, pq) if s["attr"] == attr), None)
        if not spec:
            continue
        spec = {**spec, "level": "needed", "why": why}
        n = ref_need(ctx, pq, p, ctx.attrs(p), spec, depth, chain, kind="context")
        out.append(n)
    return out


def _all_ref_specs(ctx: Ctx, q: str | None) -> list[dict]:
    """Every writable moRef attribute of a class (for context needs on the parent)."""
    c = ctx.mom.cls(q) if q else None
    out = []
    for a in (c or {}).get("attributes", []):
        t = a["type"]
        inner = t.get("of") if t.get("kind") == "sequence" else t
        if a.get("readOnly") or (inner or {}).get("kind") != "moRef":
            continue
        out.append({"attr": a["name"], "def": a, "level": "needed", "why": "", "multi": t.get("kind") == "sequence",
                    "ref": inner.get("ref"), "exclusive": False, "blocked": set(), "prefer": PREFER.get((c["name"], a["name"]), [])})
    return out


def _flatten(c: dict, out: list[dict], seen: set) -> None:
    for n in c.get("needs") or []:
        if n.get("pickCreate"):
            _flatten(n["pickCreate"], out, seen)
    if c.get("dn") and c["dn"] not in seen:
        seen.add(c["dn"])
        out.append({"op": "create", "dn": c["dn"], "cls": c["cls"], "attrs": c.get("attrs") or {}, "why": c.get("why"),
                    "source": c.get("source"), "hw": c.get("hw"), "incomplete": c.get("incomplete") or [],
                    "full": c.get("full"), "truncated": c.get("truncated", False)})


def _strip(n: dict) -> dict:
    """Drop the recursive pickCreate trees from a need (the plan carries them flat), keep a summary."""
    out = {k: v for k, v in n.items() if k != "pickCreate"}
    pc = n.get("pickCreate")
    if pc:
        out["pickCreate"] = {**_brief(pc), "needs": [_strip(x) for x in pc.get("needs") or []]}
    return out


def evaluate(ctx: Ctx, target: dict) -> dict:
    op = target.get("op") or "create"
    dn = normalize_dn(target.get("dn") or "")
    attrs = dict(target.get("attrs") or {})
    q = ctx.q_of(dn)
    cls = short(q) or _rdn_cls(dn)
    res: dict[str, Any] = {"op": op, "dn": dn, "cls": cls, "q": q, "needs": [], "plan": [], "set": {}, "notes": []}
    if not q or not ctx.mom.cls(q):
        res.update(complete=False, error=f"cannot resolve the class of {dn}")
        return res
    if op == "create":
        ctx.staged.pop(dn, None)   # evaluate the target as not yet there
        ctx.planned[dn] = attrs
    chain = (q,)
    needs: list[dict] = []
    if op == "create":
        p = _parent(dn)
        if p and not ctx.exists(p):
            pc = plan_create(ctx, ctx.cls_of(p), 1, chain, dn=p, why=f"Parent of {cls}={_id(dn)}")
            needs.append({"kind": "parent", "key": "parent", "dn": p, "cls": ctx.cls_of(p), "level": "required", "status": "missing",
                          "why": f"{cls} lives under {ctx.cls_of(p)}", "create": [_brief(pc)] if pc else [],
                          "pick": {"type": "create", "dn": p} if pc else None, "pickCreate": pc})
        work = dict(attrs)
        for spec in ctx.specs(q, attrs):
            n = ref_need(ctx, q, dn, work, spec, 1, chain)
            needs.append(n)
            if n.get("pick") and n["status"] != "ok":
                work[spec["attr"]] = [n["pick"]["dn"]] if spec["multi"] else n["pick"]["dn"]
        needs += _context_needs(ctx, cls, dn, 1, chain)
        if cls == "RfPort":
            ln = _unit_link_need(ctx, _parent(dn), 1, chain)
            if ln:
                needs.append(ln)
    else:
        for spec in _all_ref_specs(ctx, q):
            if spec["attr"] in attrs:
                spec = {**spec, "level": "required", "why": "Set in this change"}
                needs.append(ref_need(ctx, q, dn, attrs, spec, 1, chain))
    plan: list[dict] = []
    seen: set = set()
    for n in needs:
        if n.get("pickCreate"):
            _flatten(n["pickCreate"], plan, seen)
        if n["status"] != "ok" and n.get("pick"):
            v = n["pick"]["dn"]
            if n["kind"] == "context":
                plan.append({"op": "set", "dn": n["owner"], "cls": n["ownerCls"], "attrs": {n["attr"]: [v] if n["multi"] else v},
                             "why": n["why"], "source": "context", "incomplete": []})
            elif n["kind"] == "ref":
                res["set"][n["attr"]] = [v] if n["multi"] else v
    res["plan"] = plan
    res["needs"] = [_strip(n) for n in needs]
    res["complete"] = all(n["status"] == "ok" for n in needs)
    res["blocking"] = sum(1 for n in needs if n["status"] != "ok" and n["level"] == "required")
    res["planComplete"] = all(not s.get("incomplete") and not s.get("full") and not s.get("truncated") for s in plan) and \
        all(n["status"] == "ok" or n.get("pick") for n in needs)
    # rules of the class that name other classes: informative
    known = set(ctx.mom.by_name)
    cd = ctx.mom.cls(q) or {}
    seen_t = set()
    for r in cd.get("rules", []):
        if any(t in known and t != cls for t in _CLS_TOKEN.findall(r["text"])) and r["text"] not in seen_t:
            seen_t.add(r["text"])
            res["notes"].append({"text": r["text"], "attrs": r.get("attrs") or []})
    deps = re.split(r"\n+|(?<=\.)\s+(?=[A-Z])", (cd.get("description") or "").split("Dependencies:", 1)[1]) if "Dependencies:" in (cd.get("description") or "") else []
    for d in deps:
        d = d.strip()
        if d and d not in seen_t and any(t in known and t != cls for t in _CLS_TOKEN.findall(d)):
            seen_t.add(d)
            res["notes"].append({"text": d, "attrs": []})
    res["notes"] = res["notes"][:10]
    # unmodelled hardware this very class would represent (TnPort -> TN_A, TN_B ...)
    res["hardware"] = [h for h in ctx.hw_for([cls]) if h["direct"]][:20]
    return res


# =================================================================== API
class PrereqBody(BaseModel):
    changes: list[dict[str, Any]] = []
    target: dict[str, Any] | None = None
    hardware_wait: float | None = 4.0


@router.post("/prereq")
def prereq(request: Request, body: PrereqBody):
    """What a target create (or every staged create) still needs, and an ordered plan of creates that satisfies it."""
    from . import hardware
    rt = request.state.rt
    node = rt.node
    hw = None
    try:
        hw = hardware.snapshot(rt, wait=body.hardware_wait)
    except Exception as e:  # the resolver still works from the model alone
        log.warning("hardware snapshot failed: %s", e)
    targets = [body.target] if body.target else [c for c in body.changes if c.get("op") == "create"]
    out = []
    for t in targets:
        ctx = Ctx(node, body.changes, hw)
        try:
            out.append(evaluate(ctx, t))
        except Exception as e:
            log.exception("prereq failed for %s", t.get("dn"))
            out.append({"dn": t.get("dn"), "error": str(e), "needs": [], "plan": [], "set": {}, "complete": False})
    cli = (hw or {}).get("cli") or {}
    return {"targets": out, "hardware": {"ts": cli.get("ts"), "age": cli.get("age"), "refreshing": cli.get("refreshing"),
                                          "items": len((hw or {}).get("items") or [])}, "index_ts": node.index.ts}
