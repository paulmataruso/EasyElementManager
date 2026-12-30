"""Rename a create-only MO (feature #8) — delete → recreate → repoint, as one atomic transaction.

A create-only MO's RDN is fixed, so "rename" means recreating it (and its whole subtree) under the new
name and repointing every MO that references it. This module computes the full blast radius from the
MOM and the reference graph, builds ONE changeset, and applies it through the node's single
edit-config transaction (rollback-on-error) so the node checks referential integrity at commit, never
mid-way. It refuses rather than half-applying when a referrer cannot be repointed.

Facts it relies on (confirmed against the code):
  * create-only / deletable / cardinality / systemCreated live on the containment relationship
    (``mom.child_classes(parent)``), not the class.
  * ``reservedBy`` is incomplete, so referrers are found by scanning mograph's forward reference edges.
  * the write path is a single atomic edit-config to writable-running; ``preview`` is local only, so a
    pre-check uses ``validate_changes`` (model checks) + ``preview`` (the XML/moshell to be sent).
"""
from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from . import diag, mograph
from .devices import current_user, device_ctx

router = APIRouter(prefix="/api/rename", dependencies=[Depends(device_ctx)])

_RDN_OK = re.compile(r"[A-Za-z0-9._:-]+")


def _parent(dn: str) -> str:
    return dn.rsplit(",", 1)[0] if "," in dn else ""


def _leaf(dn: str) -> str:
    return dn.rsplit(",", 1)[-1]


def _simple(dn: str) -> str:
    return _leaf(dn).split("=", 1)[0]


def _value(dn: str) -> str:
    leaf = _leaf(dn)
    return leaf.split("=", 1)[1] if "=" in leaf else ""


def _replace(v: Any, old: str, new: str) -> Any:
    """Deep-replace the old DN prefix with the new one in any attribute value (str / list / struct)."""
    if isinstance(v, str):
        if v == old or v.startswith(old + ","):
            return new + v[len(old):]
        return v
    if isinstance(v, list):
        return [_replace(x, old, new) for x in v]
    if isinstance(v, dict):
        return {k: _replace(x, old, new) for k, x in v.items()}
    return v


def _rel_for(node: Any, mos: dict, dn: str) -> dict | None:
    """The containment relationship (canCreate / canDelete / max / ...) of this MO under its parent."""
    p = _parent(dn)
    pq = (mos.get(p) or {}).get("q") if p else None
    simple = _simple(dn)
    try:
        rels = node.mom.child_classes(pq) if pq else None
    except Exception:
        rels = None
    for r in rels or []:
        if r.get("name") == simple:
            return r
    return None


def _read(node: Any, dn: str) -> dict:
    try:
        m = node.get_mo(dn, children=False)
        return diag.attr_of(m) if m else {}
    except Exception:
        return {}


def _create_attrs(node: Any, q: str, attrs: dict, old: str, new: str, *, modifiable_only: bool) -> dict:
    """Attributes to reproduce. For a create, all settable (incl. create-only). For a system-created
    child we can only re-apply modifiable ones (create-only attrs are rejected by a set)."""
    out: dict = {}
    for k, v in attrs.items():
        if k == "reservedBy" or v is None:
            continue
        info = node.mom.attr(q, k) if q else None
        if not info:
            continue
        if info.get("readOnly") or info.get("key"):
            continue
        if modifiable_only and info.get("restricted"):
            continue
        out[k] = _replace(v, old, new)
    return out


def plan(rt: Any, dn: str, new_name: str) -> dict:
    node = rt.node
    node.require()
    li = mograph.links(rt)
    with node.index.lock:
        mos = dict(node.index.mos)
    if dn not in mos:
        raise HTTPException(404, f"{dn} is not in the MO index")

    parent, simple, oldval = _parent(dn), _simple(dn), _value(dn)
    q = (mos[dn] or {}).get("q")
    new_dn = (f"{parent},{simple}={new_name}" if parent else f"{simple}={new_name}")

    refuse: list[str] = []
    if not new_name or not _RDN_OK.fullmatch(new_name):
        refuse.append("The new name is empty or uses characters that are not allowed in an RDN.")
    if new_name == oldval:
        refuse.append("The new name is the same as the current name.")
    if new_dn in mos:
        refuse.append(f"{new_dn} already exists on this node.")

    rel = _rel_for(node, mos, dn)
    if not rel:
        refuse.append("Could not find this MO's containment rule in the model, so a rename cannot be planned.")
    else:
        if not rel.get("canCreate"):
            refuse.append(f"{simple} is not creatable (system-created or fixed by the node); it cannot be recreated, so it cannot be renamed.")
        if not rel.get("canDelete"):
            refuse.append(f"{simple} is not deletable; it cannot be renamed.")

    # whole subtree, shallow → deep
    subtree = sorted((d for d in mos if d == dn or d.startswith(dn + ",")), key=lambda d: d.count(","))

    # ---- recreate-closure engine -------------------------------------------------
    # For every reference that points into the set of MOs being recreated, decide what must happen:
    #   * read-only ref  -> node-maintained (reservedBy, HwInventory equipmentMoRef…): the node re-derives
    #     it on recreate, nothing to do.
    #   * writable ref   -> repoint it to the new name (a `set`).
    #   * create-only ref (restricted) -> cannot be repointed, so the *referring* MO is itself recreated in
    #     place (NETCONF `replace`) with the reference corrected, and we recurse to find references into it.
    # The rename target's subtree changes DN; a cascaded referrer keeps its DN but is recreated.
    def members_of(root: str) -> list[str]:
        return [d for d in mos if d == root or d.startswith(root + ",")]

    rcache: dict[str, dict] = {}
    def read_attrs(d: str) -> dict:
        if d not in rcache:
            rcache[d] = _read(node, d) or ((mos.get(d) or {}).get("a") or {})
        return rcache[d]

    def value_refs(v, targets: set) -> bool:
        """Does an attribute value (str / list / struct) contain a DN in `targets`?"""
        if isinstance(v, str):
            return v in targets
        if isinstance(v, list):
            return any(value_refs(x, targets) for x in v)
        if isinstance(v, dict):
            return any(value_refs(x, targets) for x in v.values())
        return False

    recreate_roots = [dn]          # root[0] = the rename target (its DN changes)
    is_cascade = {dn: False}       # dn -> recreated in place (same DN) rather than renamed
    node_maintained: list[dict] = []
    repoints: list[dict] = []
    blockers: list[dict] = []
    cascade_info: list[dict] = []
    mandatory_referrers = 0
    seen: set[tuple] = set()

    def in_recreate(d: str) -> bool:
        return any(d == r or d.startswith(r + ",") for r in recreate_roots)

    def classify(src: str, top: str) -> None:
        """Decide what a single reference src.top (pointing into the recreate set) forces."""
        nonlocal mandatory_referrers
        if not top or top == "reservedBy" or in_recreate(src) or (src, top) in seen:
            return
        seen.add((src, top))
        sq = (mos.get(src) or {}).get("q")
        info = node.mom.attr(sq, top) if sq else None
        if info and info.get("mandatory"):
            mandatory_referrers += 1
        if info and info.get("readOnly"):
            node_maintained.append({"dn": src, "attr": top})  # node re-derives it (reservedBy, HwInventory…)
            return
        if not info or info.get("restricted"):               # create-only: the referrer must be recreated
            srel = _rel_for(node, mos, src)
            if not srel or not srel.get("canCreate") or not srel.get("canDelete"):
                blockers.append({"dn": src, "attr": top,
                                 "reason": "create-only reference, and the referring MO is system-created or fixed, "
                                           "so it cannot be recreated"})
                return
            if not in_recreate(src):
                recreate_roots.append(src)
                is_cascade[src] = True
                cascade_info.append({"dn": src, "cls": _simple(src), "via": top})
            return
        a = read_attrs(src)                                  # writable: repoint, but only if the value changes
        if top in a:
            new_val = _replace(a[top], dn, new_dn)
            if new_val != a[top]:
                repoints.append({"op": "set", "dn": src, "attrs": {top: new_val}})

    progress = True
    while progress:
        before = len(recreate_roots)
        mset: set[str] = set()
        for r in recreate_roots:
            mset.update(members_of(r))
        # (a) forward reference edges that point into the set
        for i in range(len(li.r_tgt)):
            if li.r_tgt[i] in mset:
                classify(li.r_src[i], (li.r_attr[i] or "").split(".")[0])
        # (b) reservedBy: every MO that reserves a member must be handled too, so the node can re-derive
        #     reservedBy on the recreated MO. reservedBy only names the reserver, so find which of its
        #     attributes actually points into the set (the forward-edge index can be incomplete).
        for m in list(mset):
            rb = read_attrs(m).get("reservedBy")
            for R in ([rb] if isinstance(rb, str) else (rb or [])):
                if in_recreate(R):
                    continue
                for top in [n for n, v in read_attrs(R).items() if n != "reservedBy" and value_refs(v, mset)]:
                    classify(R, top)
        progress = len(recreate_roots) > before  # new cascade roots → rescan for references into them

    # a referrer that became a cascade root is recreated wholesale: drop any repoint staged for it earlier
    repoints = [rp for rp in repoints if not in_recreate(rp["dn"])]

    # ---- build the changeset -----------------------------------------------------
    changes: list[dict] = []
    sub_info: list[dict] = []
    cascade_members: list[dict] = []
    deletes: list[dict] = []
    sys_created = 0
    for r in recreate_roots:
        cascade = is_cascade.get(r, False)
        new_root = r if cascade else new_dn          # cascaded MOs keep their DN; the target gets the new one
        for d in sorted(members_of(r), key=lambda d: d.count(",")):
            dq = (mos[d] or {}).get("q")
            drel = _rel_for(node, mos, d)
            can_create = drel.get("canCreate", True) if drel else True
            nd = new_root + d[len(r):]
            live = _read(node, d) or (mos[d].get("a") or {})
            if can_create:
                op = ("replace" if cascade else "create") if d == r else "create"
                changes.append({"op": op, "dn": nd, "attrs": _create_attrs(node, dq, live, dn, new_dn, modifiable_only=False)})
            else:
                sys_created += 1
                mods = _create_attrs(node, dq, live, dn, new_dn, modifiable_only=True)
                if mods:
                    changes.append({"op": "set", "dn": nd, "attrs": mods})
            row = {"old": d, "new": nd, "cls": _simple(d), "create": can_create, "cascade": cascade}
            (cascade_members if cascade else sub_info).append(row)
        if not cascade:
            deletes.append({"op": "delete", "dn": r})   # recreate at the new DN, then delete the old subtree
        # cascaded roots use `replace`, which removes and recreates them in place — no explicit delete
    changes.extend(repoints)
    changes.extend(deletes)

    if blockers:
        refuse.append(f"{len(blockers)} MO(s) reference this through a create-only attribute and are themselves "
                      "system-created or fixed, so they cannot be recreated — the rename is refused rather than "
                      "half-applied.")

    validation_error = None
    preview = None
    if not refuse:
        try:
            node.validate_changes([dict(c) for c in changes])
        except Exception as e:
            validation_error = str(e)
        if not validation_error:
            try:
                preview = node.preview(changes).get("moshell")
            except Exception:
                preview = None

    return {
        "ok": not refuse and not validation_error,
        "oldDn": dn,
        "newDn": new_dn,
        "subtree": sub_info,
        "cascade": cascade_info,
        "cascadeMembers": cascade_members,
        "repoints": [{"dn": c["dn"], "attrs": sorted(c["attrs"])} for c in repoints],
        "nodeMaintained": node_maintained,
        "blockers": blockers,
        "changes": changes,
        "refuse": refuse,
        "validationError": validation_error,
        "preview": preview,
        "analysis": {
            "descendants": len(subtree) - 1,
            "cascaded": len(cascade_info),
            "repointed": len(repoints),
            "nodeMaintained": len(node_maintained),
            "mandatoryReferrers": mandatory_referrers,
            "systemCreatedChildren": sys_created,
            "cardinalityMax": (rel or {}).get("max"),
            "singleton": (rel or {}).get("max") == 1,
        },
    }


@router.get("/plan")
def plan_ep(request: Request, dn: str = Query(...), name: str = Query(...)) -> dict:
    return plan(request.state.rt, dn, name)


@router.post("/apply")
def apply_ep(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    rt = request.state.rt
    dn = body.get("dn")
    name = body.get("name")
    if not dn or not name:
        raise HTTPException(400, "dn and name are required")
    p = plan(rt, dn, name)  # re-plan server-side; never trust client-sent changes
    if not p["ok"]:
        raise HTTPException(400, "; ".join(p["refuse"]) or (p["validationError"] or "rename cannot be applied"))
    r = rt.node.apply_changes(p["changes"], user, comment=f"rename {_leaf(dn)} → {_simple(dn)}={name}")
    return {"ok": True, "newDn": p["newDn"], "journal": r.get("journal"), "result": r}
