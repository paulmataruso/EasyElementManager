"""MO graph: the whole MO tree of a device with containment, reference and reservedBy links.

Built from the MO index (`node.index.mos`, dn -> {"q": "Mim:Class", "a": attrs}) and the MOM:
an attribute is a reference when its MOM type is a moRef, or a sequence / struct (at any depth)
that contains one. Attribute names are never guessed, except `reservedBy` (the reverse list the
node keeps on the referenced MO).

Link kinds
    contain   parent MO -> child MO (from the DN)
    ref       referring MO -> referenced MO, labelled with the attribute (struct members as a.b)
    rb        reserved MO -> reserving MO (one entry of the reserved MO's reservedBy)

Integrity checks (every one is listed by /problems)
    dangling      a reference to a DN that is not in the index                      critical
    rb-dangling   a reservedBy entry naming a DN that is not in the index           critical
    rb-orphan     a reservedBy entry without a matching forward reference           warning
    unacked       a reference the target does not list in reservedBy, while the same
                  attribute is acknowledged elsewhere (so it is a reserving one)     warning
    wrong-class   the target's class differs from the class the MOM declares         warning
References whose attribute is never acknowledged by reservedBy are normal (not every reference
reserves its target); they are shown as plain references.

The link index is computed once per device and cached; it is rebuilt when the index changes
(new MO dump, MO created/deleted, any notification or commit seen on the device's event hub).

Endpoints (all read-only, device scoped)
    GET /api/mograph/overview      class-path groups (the containment tree folded by class) with
                                   instance counts and aggregated reference / reservedBy edges
    GET /api/mograph/instances     the MOs of one group (paged), with link counts and state
    GET /api/mograph/focus         one MO with its ancestors, children and N hops of links
    GET /api/mograph/problems      every integrity problem, plus a graph of the problem links
    GET /api/mograph/search        DN / class / id search
"""
from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from collections import Counter, defaultdict
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from .devices import device_ctx

router = APIRouter(prefix="/api/mograph", dependencies=[Depends(device_ctx)])
log = logging.getLogger("mograph")

MAX_FOCUS_NODES = 140      # MOs reached through links in a focus view (ancestors come on top)
PER_BUCKET = 8             # neighbours per (direction, attribute) before the rest fold into one "more" node
BUCKET_KEEP = 6            # neighbours shown when a bucket folds
CHILD_MAX = 14             # direct children shown one by one; more fold by class
CHILD_OPEN_MAX = 40        # instances shown when a folded child class is opened
MAX_PROBLEM_GRAPH = 120    # MOs in the problems diagram
CACHE_TTL = 300.0          # rebuild at least this often even without change events
XL_CAP = 40                 # link ends listed per card (focus / problems views)

STATE_ATTRS = ("administrativeState", "operationalState", "availabilityStatus")

# ------------------------------------------------------------------ tone (mirrors opTone in ui.tsx / topology.py)
_GOOD = {"ENABLED", "UNLOCKED", "NO_FAULT", "ACTIVATED", "OPERABLE", "NORMAL", "ACTIVE", "STEADY_ON", "UP"}
_CRIT = {"DISABLED", "FAILURE", "FAILED", "INOPERABLE", "DOWN", "FAULT", "DEPENDENCY_FAILED", "NOT_OK"}
_RANK = {"good": 0, "neutral": 1, "warning": 2, "critical": 3}


def _pretty(v: Any) -> str:
    s = str(v or "").replace("_", " ").strip().lower()
    return s[:1].upper() + s[1:]


def _tone_of(a: dict) -> tuple[str, str]:
    """(tone, short status) from administrativeState / operationalState / availabilityStatus."""
    admin, oper = a.get("administrativeState"), a.get("operationalState")
    av = a.get("availabilityStatus")
    avail = [str(x) for x in (av if isinstance(av, list) else [av] if av else [])]
    if admin == "LOCKED":
        return "warning", "Locked"
    if admin == "SHUTTINGDOWN":
        return "warning", "Shutting down"
    if oper == "DISABLED":
        if "DEPENDENCY_LOCKED" in avail:
            return "warning", "Dependency locked"
        if "DEPENDENCY_FAILED" in avail:
            return "critical", "Dependency failed"
        return "critical", "Disabled"
    if oper == "ENABLED":
        bad = [x for x in avail if x.upper() in _CRIT or x.upper().startswith(("DEPENDENCY", "DEGRADED", "OFF_LINE"))]
        if bad:
            return "warning", _pretty(bad[0])
        return "good", "Enabled"
    if admin == "UNLOCKED":
        return "neutral", "Unlocked"
    return "neutral", ""


def _worst(*tones: str) -> str:
    ts = [t for t in tones if t]
    return max(ts, key=lambda t: _RANK.get(t, 1)) if ts else "neutral"


# ------------------------------------------------------------------ DN helpers
def _parent(dn: str) -> str | None:
    return dn.rsplit(",", 1)[0] if "," in dn else None


def _rdn(dn: str) -> tuple[str, str]:
    c, _, v = dn.rsplit(",", 1)[-1].partition("=")
    return c, v


def _cpath(dn: str) -> str:
    """Class path: 'ManagedElement=1,Transport=1,EthernetPort=TN_C' -> 'ManagedElement,Transport,EthernetPort'."""
    return ",".join(r.split("=", 1)[0] for r in dn.split(","))


def _short(dn: str) -> str:
    return dn[len("ManagedElement=1,"):] if dn.startswith("ManagedElement=1,") else dn


def _natkey(dn: str):
    last = dn.rsplit(",", 1)[-1]
    c, _, v = last.partition("=")
    return (c, [(0, int(t), "") if t.isdigit() else (1, 0, t) for t in re.split(r"(\d+)", v) if t != ""])


def _simple(q: str | None) -> str:
    return (q or "").split(":", 1)[-1]


# ------------------------------------------------------------------ the link index
class LinkIndex:
    """All links of one MO dump. Plain data, built in one pass; read concurrently afterwards."""

    def __init__(self, mos: dict[str, dict], mom) -> None:
        t0 = time.perf_counter()
        self.mos = mos
        self.mom = mom
        self.ts = time.time()
        self._plans: dict[str, list] = {}
        self._hasref: dict[str, bool] = {}
        # references: parallel lists (index = ref id)
        self.r_src: list[str] = []
        self.r_attr: list[str] = []
        self.r_tgt: list[str] = []
        self.r_decl: list[str | None] = []
        self.r_status: list[str] = []
        self.out: dict[str, list[int]] = defaultdict(list)
        self.inn: dict[str, list[int]] = defaultdict(list)
        # reservedBy entries: (owner, reserver)
        self.b_owner: list[str] = []
        self.b_by: list[str] = []
        self.b_status: list[str] = []
        self.rb_of: dict[str, list[int]] = defaultdict(list)    # owner -> entries
        self.rb_by: dict[str, list[int]] = defaultdict(list)    # reserver -> entries
        self.children: dict[str, list[str]] = defaultdict(list)
        self._build()
        self._groups()
        self.build_ms = round((time.perf_counter() - t0) * 1000, 1)

    # -------------------------------------------------- model walking
    def _has_ref(self, t: dict, depth: int = 0) -> bool:
        k = t.get("kind")
        if k == "moRef":
            return True
        if k == "sequence":
            return self._has_ref(t.get("of") or {}, depth + 1)
        if k == "struct" and depth < 6:
            key = f"{t.get('mim')}:{t.get('ref')}"
            hit = self._hasref.get(key)
            if hit is None:
                self._hasref[key] = False      # recursion guard
                s = self.mom.struct_def(t) if self.mom else None
                hit = bool(s) and any(self._has_ref(m.get("type") or {}, depth + 1) for m in s.get("members", []))
                self._hasref[key] = hit
            return hit
        return False

    def plan(self, q: str | None) -> list[tuple[str, dict]]:
        """The reference attributes (name, type) of a class; reservedBy excluded."""
        q = q or ""
        p = self._plans.get(q)
        if p is None:
            c = (self.mom.cls(q) if self.mom else None) or {}
            p = [(a["name"], a.get("type") or {}) for a in c.get("attributes", [])
                 if a.get("name") != "reservedBy" and self._has_ref(a.get("type") or {})]
            self._plans[q] = p
        return p

    def _walk(self, t: dict, v: Any, path: str, out: list, depth: int = 0) -> None:
        if v is None or v == "" or depth > 6:
            return
        k = t.get("kind")
        if k == "moRef":
            for x in (v if isinstance(v, list) else [v]):
                if isinstance(x, str) and "=" in x:
                    out.append((path, self._norm(x.strip()), t.get("ref")))
        elif k == "sequence":
            inner = t.get("of") or {}
            for x in (v if isinstance(v, list) else [v]):
                self._walk(inner, x, path, out, depth + 1)
        elif k == "struct":
            s = self.mom.struct_def(t) if self.mom else None
            if not s:
                return
            for it in (v if isinstance(v, list) else [v]):
                if isinstance(it, dict):
                    for m in s.get("members", []):
                        mt = m.get("type") or {}
                        if m.get("name") in it and self._has_ref(mt, depth + 1):
                            self._walk(mt, it[m["name"]], f"{path}.{m['name']}", out, depth + 1)

    def _norm(self, x: str) -> str:
        if x.startswith("ManagedElement="):
            return x
        i = x.find(",ManagedElement=")
        if i >= 0:
            return x[i + 1:]
        cand = "ManagedElement=1," + x
        return cand if cand in self.mos else x

    # -------------------------------------------------- build
    def _build(self) -> None:
        mos = self.mos
        for dn, mo in mos.items():
            p = _parent(dn)
            if p is not None:
                self.children[p].append(dn)
            a = mo.get("a") or {}
            for name, t in self.plan(mo.get("q")):
                v = a.get(name)
                if v is None or v == "" or v == []:
                    continue
                found: list = []
                self._walk(t, v, name, found)
                for path, tgt, decl in found:
                    i = len(self.r_src)
                    self.r_src.append(dn)
                    self.r_attr.append(path)
                    self.r_tgt.append(tgt)
                    self.r_decl.append(decl)
                    self.out[dn].append(i)
                    self.inn[tgt].append(i)
            rb = a.get("reservedBy")
            if rb:
                for r in (rb if isinstance(rb, list) else [rb]):
                    if not isinstance(r, str) or "=" not in r:
                        continue
                    r = self._norm(r.strip())
                    j = len(self.b_owner)
                    self.b_owner.append(dn)
                    self.b_by.append(r)
                    self.rb_of[dn].append(j)
                    self.rb_by[r].append(j)
        for v in self.children.values():
            v.sort(key=_natkey)
        # reference status
        reserved_by = {dn: {self.b_by[j] for j in js} for dn, js in self.rb_of.items()}
        acked: Counter = Counter()
        is_res = []
        for i, (s, t) in enumerate(zip(self.r_src, self.r_tgt)):
            r = s in reserved_by.get(t, ())
            is_res.append(r)
            if r:
                acked[(mos[s].get("q"), self.r_attr[i])] += 1
        for i, (s, t) in enumerate(zip(self.r_src, self.r_tgt)):
            if t not in mos:
                st = "dangling"
            elif is_res[i]:
                st = "reserved"
            elif acked.get((mos[s].get("q"), self.r_attr[i])):
                st = "unacked"
            else:
                st = "plain"
            decl = self.r_decl[i]
            if st in ("reserved", "plain") and decl and decl != "ManagedObject" and _simple(mos[t].get("q")) != decl:
                st = "wrong-class"
            self.r_status.append(st)
        fwd = defaultdict(set)
        for s, t in zip(self.r_src, self.r_tgt):
            fwd[s].add(t)
        for o, r in zip(self.b_owner, self.b_by):
            if r not in mos:
                self.b_status.append("rb-dangling")
            elif o in fwd.get(r, ()):
                self.b_status.append("ok")
            else:
                self.b_status.append("rb-orphan")
        # problems
        self.problems: list[dict] = []
        self.prob_by_dn: dict[str, list[int]] = defaultdict(list)
        self.prob_of_ref: dict[int, int] = {}
        self.prob_of_rb: dict[int, int] = {}
        for i, st in enumerate(self.r_status):
            if st in ("dangling", "unacked", "wrong-class"):
                s, t, a = self.r_src[i], self.r_tgt[i], self.r_attr[i]
                if st == "dangling":
                    detail = f"{a} points to {_short(t)}, which is not in the MO index"
                elif st == "unacked":
                    detail = f"{_short(t)} does not list {_short(s)} in reservedBy (other {a} references are listed)"
                else:
                    detail = f"the model declares {a} as a reference to {self.r_decl[i]}, the target is a {_simple(mos[t].get('q'))}"
                self._problem(st, s, a, t, detail, ref=i)
        for j, st in enumerate(self.b_status):
            if st == "ok":
                continue
            o, r = self.b_owner[j], self.b_by[j]
            if st == "rb-dangling":
                detail = f"{_short(o)} is reserved by {_short(r)}, which is not in the MO index"
            else:
                hint = self._expected_attr(r, o)
                detail = (f"{_short(r)} has no reference to {_short(o)} in the index"
                          + (f"; its {hint} attribute (a reference to {_rdn(o)[0]}) is not set" if hint else ""))
            # problem direction: the reserver is the side that should hold the forward reference
            self._problem(st, r, "reservedBy", o, detail, rb=j)

    def _expected_attr(self, reserver: str, owner: str) -> str | None:
        mo = self.mos.get(reserver)
        if not mo:
            return None
        want = _rdn(owner)[0]
        for name, t in self.plan(mo.get("q")):
            tt = t
            while tt.get("kind") == "sequence":
                tt = tt.get("of") or {}
            if tt.get("kind") == "moRef" and tt.get("ref") == want:
                return name
        return None

    TONE = {"dangling": "critical", "rb-dangling": "critical", "rb-orphan": "warning", "unacked": "warning", "wrong-class": "warning"}
    LABEL = {"dangling": "Dangling reference", "rb-dangling": "reservedBy names a missing MO",
             "rb-orphan": "reservedBy without a reference", "unacked": "Reference missing from reservedBy",
             "wrong-class": "Reference to the wrong class"}

    def _problem(self, kind: str, frm: str, attr: str, to: str, detail: str, ref: int | None = None, rb: int | None = None) -> None:
        k = len(self.problems)
        self.problems.append({"id": k, "kind": kind, "tone": self.TONE[kind], "label": self.LABEL[kind],
                              "from": frm, "attr": attr, "to": to, "detail": detail,
                              "fromExists": frm in self.mos, "toExists": to in self.mos})
        for d in {frm, to}:
            self.prob_by_dn[d].append(k)
        if ref is not None:
            self.prob_of_ref[ref] = k
        if rb is not None:
            self.prob_of_rb[rb] = k

    # -------------------------------------------------- class-path groups (the folded containment tree)
    def _groups(self) -> None:
        G: dict[str, dict] = {}
        mos = self.mos

        def grp(cp: str) -> dict:
            g = G.get(cp)
            if g is None:
                par = cp.rsplit(",", 1)[0] if "," in cp else None
                g = G[cp] = {"id": cp, "parent": par, "cls": cp.rsplit(",", 1)[-1], "q": None, "count": 0,
                             "depth": cp.count(","), "dns": [], "missing": 0, "dangling": 0}
                if par:
                    grp(par)
            return g

        for dn, mo in self.mos.items():
            g = grp(_cpath(dn))
            g["count"] += 1
            g["dns"].append(dn)
            if not g["q"]:
                g["q"] = mo.get("q")
        # Only MOs on the node make groups. A reference (or reservedBy entry) naming a DN that is not
        # on the node is an issue of the MO holding it: counted on its group, never a group of its own.
        for i, st in enumerate(self.r_status):
            if st == "dangling":
                G[_cpath(self.r_src[i])]["dangling"] += 1
        for j, st in enumerate(self.b_status):
            if st == "rb-dangling":
                G[_cpath(self.b_owner[j])]["dangling"] += 1
        # a class path with no MO of its own (only possible with a partial index) is not drawn: its
        # child groups hang under the nearest group that has MOs
        for cp in [c for c, g in G.items() if g["count"] == 0]:
            par = G[cp]["parent"]
            while par and G[par]["count"] == 0:
                par = G[par]["parent"]
            for g in G.values():
                if g["parent"] == cp:
                    g["parent"] = par
        for cp in [c for c, g in G.items() if g["count"] == 0]:
            del G[cp]
        for g in G.values():
            g["dns"].sort(key=_natkey)
        kids = defaultdict(list)
        for cp, g in G.items():
            if g["parent"]:
                kids[g["parent"]].append(cp)
        self.group_kids = {k: sorted(v, key=lambda c: c.rsplit(",", 1)[-1]) for k, v in kids.items()}
        self.groups = G
        # own link stats per group
        for g in G.values():
            g.update(refsOut=0, refsIn=0, rbOut=0, rbIn=0)
        for s, t in zip(self.r_src, self.r_tgt):
            G[_cpath(s)]["refsOut"] += 1
            if t in mos:
                G[_cpath(t)]["refsIn"] += 1
        for o, r in zip(self.b_owner, self.b_by):
            G[_cpath(o)]["rbOut"] += 1
            if r in mos:
                G[_cpath(r)]["rbIn"] += 1
        # fine edges between groups (both ends on the node: a dangling end has no group to point at)
        E: dict[tuple, dict] = {}
        for i, (s, t) in enumerate(zip(self.r_src, self.r_tgt)):
            if t not in mos:
                continue
            e = E.setdefault(("ref", _cpath(s), _cpath(t)), {"count": 0, "attrs": Counter(), "status": Counter()})
            e["count"] += 1
            e["attrs"][self.r_attr[i]] += 1
            e["status"][self.r_status[i]] += 1
        for j, (o, r) in enumerate(zip(self.b_owner, self.b_by)):
            if r not in mos:
                continue
            e = E.setdefault(("rb", _cpath(o), _cpath(r)), {"count": 0, "attrs": Counter(), "status": Counter()})
            e["count"] += 1
            e["attrs"]["reservedBy"] += 1
            e["status"][self.b_status[j]] += 1
        self.group_edges = E
        # subtree totals (MOs, classes, problems) bottom-up
        prob_sets: dict[str, set] = defaultdict(set)
        for dn, ks in self.prob_by_dn.items():
            if dn in mos:
                prob_sets[_cpath(dn)].update(ks)
        order = sorted(G, key=lambda c: -c.count(","))
        tot = {cp: {"mos": G[cp]["count"], "classes": 1 if G[cp]["count"] else 0, "probs": set(prob_sets.get(cp, ()))} for cp in G}
        for cp in order:
            par = G[cp]["parent"]
            if par:
                tot[par]["mos"] += tot[cp]["mos"]
                tot[par]["classes"] += tot[cp]["classes"]
                tot[par]["probs"] |= tot[cp]["probs"]
        for cp, g in G.items():
            ps = tot[cp]["probs"]
            g["subMos"] = tot[cp]["mos"]
            g["subClasses"] = tot[cp]["classes"]
            g["problems"] = {"critical": sum(1 for k in ps if self.problems[k]["tone"] == "critical"),
                             "warning": sum(1 for k in ps if self.problems[k]["tone"] == "warning")}
            own = set(prob_sets.get(cp, ()))
            g["ownProblems"] = {"critical": sum(1 for k in own if self.problems[k]["tone"] == "critical"),
                                "warning": sum(1 for k in own if self.problems[k]["tone"] == "warning")}

    # -------------------------------------------------- per-MO views
    def counts(self, dn: str) -> dict:
        return {"refsOut": len(self.out.get(dn, ())), "refsIn": len(self.inn.get(dn, ())),
                "rbOut": len(self.rb_of.get(dn, ())), "rbIn": len(self.rb_by.get(dn, ())),
                "children": len(self.children.get(dn, ()))}

    def mo_problems(self, dn: str) -> dict:
        ks = self.prob_by_dn.get(dn, ())
        return {"critical": sum(1 for k in ks if self.problems[k]["tone"] == "critical"),
                "warning": sum(1 for k in ks if self.problems[k]["tone"] == "warning")}

    def key_attrs(self, dn: str) -> list[list[str]]:
        mo = self.mos.get(dn)
        if not mo:
            return []
        a = mo.get("a") or {}
        out: list[list[str]] = []
        for k in ("userLabel",) + STATE_ATTRS:
            v = a.get(k)
            if v not in (None, "", []):
                out.append([k, ", ".join(map(str, v)) if isinstance(v, list) else str(v)])
        for name, _t in self.plan(mo.get("q")):
            v = a.get(name)
            if v in (None, "", []):
                continue
            vals = [self._fmt_ref(x) for x in (v if isinstance(v, list) else [v])]
            txt = ", ".join(vals[:3]) + (f" +{len(vals) - 3}" if len(vals) > 3 else "")
            out.append([name, txt])
            if len(out) >= 9:
                break
        return out

    def _fmt_ref(self, x: Any) -> str:
        if isinstance(x, str):
            return _short(x)
        if isinstance(x, dict):
            return "{" + ", ".join(f"{k}: {self._fmt_ref(v)}" for k, v in list(x.items())[:3]) + "}"
        return str(x)

    def card_links(self, dn: str, cap: int = 0) -> dict:
        """The MO's own link ends, so a card can list them when the diagram does not draw them:
        out = its references [attr, target, status], rb = its reservedBy entries [reserver, status],
        inn = references to it [attr, source, status]; each capped, with the full count."""
        cap = cap or XL_CAP
        ok_r, ok_b = ("plain", "reserved"), ("ok",)
        out = sorted(self.out.get(dn, ()), key=lambda i: self.r_status[i] in ok_r)
        rb = sorted(self.rb_of.get(dn, ()), key=lambda j: self.b_status[j] in ok_b)
        inn = self.inn.get(dn, ())
        return {"out": [[self.r_attr[i], self.r_tgt[i], self.r_status[i]] for i in out[:cap]], "outN": len(out),
                "rb": [[self.b_by[j], self.b_status[j]] for j in rb[:cap]], "rbN": len(rb),
                "inn": [[self.r_attr[i], self.r_src[i], self.r_status[i]] for i in inn[:cap]], "innN": len(inn)}

    def dangling(self, dn: str) -> int:
        """References and reservedBy entries of this MO that name a DN not on the node."""
        return (sum(1 for i in self.out.get(dn, ()) if self.r_status[i] == "dangling")
                + sum(1 for j in self.rb_of.get(dn, ()) if self.b_status[j] == "rb-dangling"))

    def mo_node(self, dn: str, role: str, hop: int | None = None) -> dict | None:
        """A card for an MO on the node; None for a DN the node does not have (a graph never draws those:
        a dangling reference shows as an issue row on the MO that holds it)."""
        mo = self.mos.get(dn)
        c, v = _rdn(dn)
        if not mo:
            return None
        tone, status = _tone_of(mo.get("a") or {})
        q = mo.get("q") or ""
        return {"id": dn, "kind": "mo", "dn": dn, "cls": c, "q": q, "label": f"{c}={v}", "role": role, "hop": hop,
                "tone": tone, "status": status, "depth": dn.count(","), "parent": _parent(dn),
                "counts": self.counts(dn), "problems": self.mo_problems(dn), "attrs": self.key_attrs(dn),
                "mim": q.split(":", 1)[0] if ":" in q else "", "xl": self.card_links(dn), "dangling": self.dangling(dn)}


# ------------------------------------------------------------------ cache (per device)
_cache: dict[str, tuple[tuple, LinkIndex]] = {}
_dirty: dict[str, bool] = {}
_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)
_watched: set[str] = set()
_glock = threading.Lock()


def _ensure_watch(rt) -> None:
    """Subscribe once to the device's event hub: any index / journal / notification marks the cache dirty."""
    with _glock:
        if rt.id in _watched:
            return
        loop = getattr(rt.hub, "loop", None)
        if loop is None:
            return
        _watched.add(rt.id)
    rid = rt.id

    async def watch():
        q = rt.hub.subscribe()
        try:
            while True:
                ev = await q.get()
                if isinstance(ev, dict) and ev.get("type") in ("index", "journal", "event"):
                    _dirty[rid] = True
        except asyncio.CancelledError:
            pass
        finally:
            rt.hub.unsubscribe(q)
            _watched.discard(rid)

    try:
        asyncio.run_coroutine_threadsafe(watch(), loop)
    except Exception as e:  # loop closed: fall back to the TTL
        log.info("mograph: cannot watch %s (%s)", rid, e)
        _watched.discard(rid)


def links(rt) -> LinkIndex:
    node = rt.node
    if node.mom is None:
        raise HTTPException(503, "the MOM is not loaded yet")
    idx = node.index
    _ensure_watch(rt)
    key = (id(idx.mos), idx.ts, len(idx.mos), id(node.mom))
    hit = _cache.get(rt.id)
    if hit and hit[0] == key and not _dirty.get(rt.id) and time.time() - hit[1].ts < CACHE_TTL:
        return hit[1]
    with _locks[rt.id]:
        hit = _cache.get(rt.id)
        if hit and hit[0] == key and not _dirty.get(rt.id) and time.time() - hit[1].ts < CACHE_TTL:
            return hit[1]
        _dirty[rt.id] = False
        for attempt in range(3):
            with idx.lock:
                mos = dict(idx.mos)      # attribute dicts stay shared: only read with .get()
            try:
                li = LinkIndex(mos, node.mom)
                break
            except RuntimeError:     # an attribute dict changed under us: copy again
                if attempt == 2:
                    raise
        _cache[rt.id] = (key, li)
        log.info("mograph: %s built in %s ms: %d MOs, %d refs, %d reservedBy, %d problems",
                 rt.id, li.build_ms, len(mos), len(li.r_src), len(li.b_owner), len(li.problems))
        return li


def _meta(li: LinkIndex, rt) -> dict:
    pc = Counter(p["kind"] for p in li.problems)
    rs = Counter(li.r_status)
    bs = Counter(li.b_status)
    return {
        "ts": li.ts, "indexTs": rt.node.index.ts, "buildMs": li.build_ms,
        "mos": len(li.mos), "classes": len({mo.get("q") for mo in li.mos.values()}), "groups": len(li.groups),
        "links": {"contain": max(0, len(li.mos) - 1), "ref": len(li.r_src), "rb": len(li.b_owner)},
        "refStatus": dict(rs), "rbStatus": dict(bs),
        "problems": {"total": len(li.problems), "critical": sum(1 for p in li.problems if p["tone"] == "critical"),
                     "warning": sum(1 for p in li.problems if p["tone"] == "warning"), "byKind": dict(pc)},
    }


def _empty(rt, status: str) -> dict:
    return {"nodes": [], "links": [], "groups": [], "edges": [],
            "meta": {"ts": time.time(), "indexTs": rt.node.index.ts, "status": status, "mos": 0}}


def _status_tone(st: str) -> str:
    return {"dangling": "critical", "rb-dangling": "critical", "unacked": "warning", "rb-orphan": "warning",
            "wrong-class": "warning"}.get(st, "neutral")


# ------------------------------------------------------------------ endpoints
@router.get("/overview")
def overview(request: Request):
    """The containment tree folded by class path, with aggregated reference / reservedBy edges."""
    rt = request.state.rt
    if not rt.node.index.mos:
        return _empty(rt, "index not ready")
    li = links(rt)
    groups = []
    for cp, g in li.groups.items():
        single = g["dns"][0] if g["count"] == 1 else None
        tone, status = ("neutral", "")
        if single:
            tone, status = _tone_of(li.mos[single].get("a") or {})
        groups.append({
            "id": cp, "parent": g["parent"], "cls": g["cls"], "q": g["q"], "mim": (g["q"] or "").split(":", 1)[0] if g["q"] else "",
            "depth": g["depth"], "count": g["count"], "missing": 0, "dangling": g["dangling"], "dn": single,
            "label": (single.rsplit(",", 1)[-1] if single else g["cls"]),
            "subMos": g["subMos"], "subClasses": g["subClasses"], "kids": len(li.group_kids.get(cp, ())),
            "refsOut": g["refsOut"], "refsIn": g["refsIn"], "rbOut": g["rbOut"], "rbIn": g["rbIn"],
            "problems": g["problems"], "ownProblems": g["ownProblems"], "tone": tone, "status": status,
        })
    groups.sort(key=lambda x: (x["depth"], x["id"]))
    edges = []
    for (kind, a, b), e in li.group_edges.items():
        st = e["status"]
        crit = st.get("dangling", 0) + st.get("rb-dangling", 0)
        warn = st.get("unacked", 0) + st.get("rb-orphan", 0) + st.get("wrong-class", 0)
        edges.append({"kind": kind, "from": a, "to": b, "count": e["count"],
                      "attrs": dict(e["attrs"].most_common()), "status": dict(st),
                      "critical": crit, "warning": warn})
    edges.sort(key=lambda x: (x["kind"], -x["count"]))
    return {"groups": groups, "edges": edges, "meta": _meta(li, rt)}


@router.get("/instances")
def instances(request: Request, group: str = Query(..., description="class path, e.g. ManagedElement,Transport,EthernetPort"),
              offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=500), q: str = Query("")):
    rt = request.state.rt
    li = links(rt)
    g = li.groups.get(group)
    if not g:
        raise HTTPException(404, f"no MO group {group}")
    dns = g["dns"]
    if q:
        ql = q.lower()
        dns = [d for d in dns if ql in d.lower()]
    page = dns[offset:offset + limit]
    items = []
    for dn in page:
        a = li.mos[dn].get("a") or {}
        tone, status = _tone_of(a)
        items.append({"dn": dn, "id": _rdn(dn)[1], "label": dn.rsplit(",", 1)[-1], "parent": _parent(dn),
                      "tone": tone, "status": status, "counts": li.counts(dn), "problems": li.mo_problems(dn)})
    return {"group": group, "cls": g["cls"], "q": g["q"], "total": len(dns), "offset": offset, "items": items}


def _parse_kinds(kinds: str) -> set[str]:
    ks = {k.strip() for k in (kinds or "").split(",") if k.strip()}
    return ks or {"contain", "ref", "rb"}


class _GraphOut:
    """Collects instance-level nodes and merged links for focus / problem graphs."""

    def __init__(self, li: LinkIndex) -> None:
        self.li = li
        self.nodes: dict[str, dict] = {}
        self.links: dict[str, dict] = {}

    def add_mo(self, dn: str, role: str, hop: int | None = None) -> dict | None:
        n = self.nodes.get(dn)
        if n is None:
            n = self.li.mo_node(dn, role, hop)
            if n is None:          # not on the node: no card
                return None
            self.nodes[dn] = n
        else:
            rank = {"focus": 0, "linked": 1, "child": 2, "ancestor": 3, "context": 4}
            if rank.get(role, 9) < rank.get(n["role"], 9):
                n["role"] = role
            if hop is not None and (n.get("hop") is None or hop < n["hop"]):
                n["hop"] = hop
        return n

    def link(self, kind: str, frm: str, to: str, attr: str, status: str, problem: int | None = None, count: int = 1) -> None:
        lid = f"{kind}|{frm}|{to}"
        lk = self.links.get(lid)
        tone = _status_tone(status)
        if lk is None:
            self.links[lid] = {"id": lid, "kind": kind, "from": frm, "to": to, "attrs": [attr] if attr else [],
                               "status": status, "statuses": [status], "tone": tone, "count": count,
                               "problems": [problem] if problem is not None else []}
        else:
            if attr and attr not in lk["attrs"]:
                lk["attrs"].append(attr)
            lk["statuses"].append(status)
            lk["count"] += count
            if _RANK[tone] > _RANK[lk["tone"]]:
                lk["tone"], lk["status"] = tone, status
            if problem is not None:
                lk["problems"].append(problem)

    def context(self) -> None:
        """Every MO gets its ancestors (so the drawing is a containment tree)."""
        for dn in list(self.nodes):
            n = self.nodes[dn]
            if n["kind"] != "mo":
                continue
            p = _parent(dn)
            while p:
                if p in self.nodes:
                    break
                self.add_mo(p, "context")
                p = _parent(p)

    def induced(self, kinds: set[str], problems_only: bool = False) -> None:
        li = self.li
        present = set(self.nodes)
        if "ref" in kinds:
            for dn in present:
                for i in li.out.get(dn, ()):
                    t = li.r_tgt[i]
                    if t in present:
                        if problems_only and i not in li.prob_of_ref:
                            continue
                        self.link("ref", dn, t, li.r_attr[i], li.r_status[i], li.prob_of_ref.get(i))
        if "rb" in kinds:
            for dn in present:
                for j in li.rb_of.get(dn, ()):
                    r = li.b_by[j]
                    if r in present:
                        if problems_only and j not in li.prob_of_rb:
                            continue
                        self.link("rb", dn, r, "reservedBy", li.b_status[j], li.prob_of_rb.get(j))
        for dn, n in self.nodes.items():
            if n.get("parent") and n["parent"] in self.nodes:
                self.link("contain", n["parent"], dn, "", "ok")

    def result(self, extra: dict) -> dict:
        for lk in self.links.values():
            sts = Counter(lk.pop("statuses"))
            lk["breakdown"] = dict(sts)
            lk["label"] = " · ".join(lk["attrs"])
        return {"nodes": list(self.nodes.values()), "links": list(self.links.values()), **extra}


@router.get("/focus")
def focus(request: Request, dn: str = Query(...), hops: int = Query(1, ge=1, le=3),
          kinds: str = Query("contain,ref,rb", description="link kinds to follow: contain, ref, rb"),
          cls: str = Query("", description="only follow links to MOs of this class"),
          problems: int = Query(0, description="follow problem links only"),
          open: str = Query("", description="child classes of the focused MO to list one by one (';'-separated, '*' for all)")):
    rt = request.state.rt
    if not rt.node.index.mos:
        return _empty(rt, "index not ready")
    li = links(rt)
    dn = dn.strip()
    if dn not in li.mos:
        alt = li._norm(dn)
        if alt in li.mos:
            dn = alt
        elif dn in li.inn or dn in li.rb_by:
            n = len(li.inn.get(dn, ())) + len(li.rb_by.get(dn, ()))
            raise HTTPException(404, f"{dn} is not on the node ({n} dangling reference{'s name' if n != 1 else ' names'} it)")
        else:
            raise HTTPException(404, f"{dn} is not in the MO index")
    ks = _parse_kinds(kinds)
    only_problems = bool(problems)
    out = _GraphOut(li)
    out.add_mo(dn, "focus", 0)
    hop_of = {dn: 0}
    frontier = [dn]
    truncated = False
    more: list[dict] = []
    for h in range(1, hops + 1):
        nxt: list[str] = []
        for x in frontier:
            buckets: dict[tuple, list[str]] = defaultdict(list)
            if "ref" in ks:
                for i in li.out.get(x, ()):
                    if not only_problems or i in li.prob_of_ref:
                        buckets[("out", "ref", li.r_attr[i])].append(li.r_tgt[i])
                for i in li.inn.get(x, ()):
                    if not only_problems or i in li.prob_of_ref:
                        buckets[("in", "ref", li.r_attr[i])].append(li.r_src[i])
            if "rb" in ks:
                for j in li.rb_of.get(x, ()):
                    if not only_problems or j in li.prob_of_rb:
                        buckets[("out", "rb", "reservedBy")].append(li.b_by[j])
                for j in li.rb_by.get(x, ()):
                    if not only_problems or j in li.prob_of_rb:
                        buckets[("in", "rb", "reservedBy")].append(li.b_owner[j])
            for (direction, kind, attr), ns in buckets.items():
                ns = [n for n in dict.fromkeys(ns) if n in li.mos]
                if not ns:
                    continue
                if cls:
                    ns = [n for n in ns if _rdn(n)[0] == cls]
                if len(ns) > PER_BUCKET:
                    keep = [n for n in ns if n in hop_of][:BUCKET_KEEP]
                    keep += [n for n in ns if n not in keep][:max(0, BUCKET_KEEP - len(keep))]
                    rest = [n for n in ns if n not in keep]
                    mid = f"more|{x}|{direction}|{kind}|{attr}"
                    classes = Counter(_rdn(n)[0] for n in rest)
                    word = ", ".join(f"{c}" for c, _ in classes.most_common(2))
                    more.append({"id": mid, "kind": "more", "dn": None, "cls": word, "q": None,
                                 "label": f"+{len(rest)} more", "role": "more", "hop": h,
                                 "tone": "neutral", "status": "", "depth": None, "parent": None,
                                 "anchor": x, "direction": direction, "linkKind": kind, "attr": attr,
                                 "members": rest[:500], "total": len(rest),
                                 "counts": {"refsOut": 0, "refsIn": 0, "rbOut": 0, "rbIn": 0, "children": 0},
                                 "problems": {"critical": 0, "warning": 0}, "attrs": [], "mim": ""})
                    ns = keep
                for n in ns:
                    if n in hop_of:
                        continue
                    if len(hop_of) >= MAX_FOCUS_NODES:
                        truncated = True
                        continue
                    hop_of[n] = h
                    if out.add_mo(n, "linked", h) is not None:
                        nxt.append(n)
        frontier = nxt
    # children of the focused MO (one by one, or folded by class)
    kids = li.children.get(dn, [])
    opened = {s for s in open.split(";") if s}
    folds: list[dict] = []
    if kids:
        if len(kids) <= CHILD_MAX or "*" in opened:
            show = kids[:CHILD_OPEN_MAX * 3]
        else:
            by_cls: dict[str, list[str]] = defaultdict(list)
            for k in kids:
                by_cls[_rdn(k)[0]].append(k)
            show = [k for k in kids if k in hop_of]
            singles = []
            for c, members in by_cls.items():
                rest = [m for m in members if m not in hop_of]
                if not rest:
                    continue
                if c in opened:
                    show += rest[:CHILD_OPEN_MAX]
                    if len(rest) > CHILD_OPEN_MAX:
                        folds.append(_fold(dn, c, rest[CHILD_OPEN_MAX:], li, opened=True))
                elif len(rest) == 1:
                    singles.append(rest[0])
                else:
                    folds.append(_fold(dn, c, rest, li))
            if len(singles) <= 3:
                show += singles
            elif singles:
                folds.append(_fold(dn, "*", singles, li))
        for k in show:
            out.add_mo(k, "child")
    for a in [p for p in _ancestors(dn)]:
        out.add_mo(a, "ancestor")
    # a "more" card lives where its members live: under their deepest common ancestor
    for m in more:
        if m["anchor"] not in out.nodes:
            continue
        ca = _common_parent(m["members"])
        while ca and ca not in li.mos:
            ca = _parent(ca)
        if ca:
            out.add_mo(ca, "context")
        m["parent"] = ca
        m["depth"] = (ca.count(",") + 1) if ca else 1
        sub_where = _short(ca) if ca and ca != "ManagedElement=1" else "the node"
        m["sub"] = f"{m['cls']} under {sub_where}"
    out.context()
    for f in folds:
        out.nodes[f["id"]] = f
    for m in more:
        if m["parent"] is not None or m["anchor"] in out.nodes:
            out.nodes[m["id"]] = m
    out.induced(ks, only_problems)
    for m in more:
        if m["id"] not in out.nodes:
            continue
        if m["direction"] == "out":
            out.link(m["linkKind"], m["anchor"], m["id"], m["attr"], "plain", count=m["total"])
        else:
            out.link(m["linkKind"], m["id"], m["anchor"], m["attr"], "plain", count=m["total"])
    return out.result({"focus": dn, "hops": hops, "truncated": truncated, "meta": _meta(li, rt),
                       "crumbs": [{"dn": a, "label": a.rsplit(",", 1)[-1]} for a in reversed(list(_ancestors(dn)))]})


def _ancestors(dn: str):
    p = _parent(dn)
    while p:
        yield p
        p = _parent(p)


def _common_parent(dns: list[str]) -> str | None:
    """Deepest DN that contains every one of dns (their parents' common prefix, by RDN)."""
    parts = None
    for d in dns:
        p = (_parent(d) or "").split(",")
        if parts is None:
            parts = p
        else:
            k = 0
            while k < len(parts) and k < len(p) and parts[k] == p[k]:
                k += 1
            parts = parts[:k]
        if not parts:
            return None
    return ",".join(parts) if parts and parts[0] else None


def _fold(dn: str, cls: str, members: list[str], li: LinkIndex, opened: bool = False) -> dict:
    """A card standing for several children of the focused MO (one class, or '*' for single children of many classes)."""
    if cls == "*":
        classes = Counter(_rdn(m)[0] for m in members)
        label = f"+{len(members)} more children"
        sub = ", ".join(c for c, _ in classes.most_common(3)) + ("…" if len(classes) > 3 else "")
    else:
        label = f"{cls} ×{len(members)}" if not opened else f"+{len(members)} more {cls}"
        sub = f"{len(members)} instance{'s' if len(members) != 1 else ''}"
    probs = {"critical": 0, "warning": 0}
    for m in members:
        p = li.mo_problems(m)
        probs["critical"] += p["critical"]
        probs["warning"] += p["warning"]
    return {"id": f"fold|{dn}|{cls}", "kind": "fold", "dn": None, "cls": cls, "q": None, "label": label, "sub": sub,
            "role": "child", "hop": None, "tone": "neutral", "status": "", "depth": dn.count(",") + 1, "parent": dn,
            "members": members[:500], "total": len(members), "openable": cls != "*" and not opened,
            "counts": {"refsOut": 0, "refsIn": 0, "rbOut": 0, "rbIn": 0, "children": 0},
            "problems": probs, "attrs": [], "mim": ""}


@router.get("/problems")
def problems(request: Request, graph: int = Query(1)):
    rt = request.state.rt
    if not rt.node.index.mos:
        return {"items": [], "nodes": [], "links": [], "meta": {"status": "index not ready", "mos": 0}}
    li = links(rt)
    items = []
    for p in li.problems:
        items.append({**p, "fromClass": _rdn(p["from"])[0], "toClass": _rdn(p["to"])[0]})
    items.sort(key=lambda p: (-_RANK[p["tone"]], p["kind"], p["from"]))
    res: dict[str, Any] = {"items": items, "meta": _meta(li, rt)}
    if graph:
        out = _GraphOut(li)
        n = 0
        for p in items:
            if n >= MAX_PROBLEM_GRAPH:
                break
            for d in (p["from"], p["to"]):          # a DN not on the node gets no card (the item stays listed)
                if d not in out.nodes and out.add_mo(d, "linked", 1) is not None:
                    n += 1
        out.context()
        out.induced({"contain", "ref", "rb"}, problems_only=True)
        g = out.result({})
        res["nodes"], res["links"] = g["nodes"], g["links"]
        res["truncated"] = len(items) * 2 > MAX_PROBLEM_GRAPH and n >= MAX_PROBLEM_GRAPH
    return res


@router.get("/search")
def search(request: Request, q: str = Query(..., min_length=1), limit: int = Query(20, ge=1, le=100)):
    rt = request.state.rt
    if not rt.node.index.mos:
        return {"mos": [], "classes": []}
    li = links(rt)
    s = q.strip()
    sl = s.lower()
    scored: list[tuple[int, str]] = []
    for dn in li.mos:
        d = dn.lower()
        if sl not in d:
            continue
        last = d.rsplit(",", 1)[-1]
        c, _, v = last.partition("=")
        if d == sl or _short(dn).lower() == sl:
            sc = 0
        elif last == sl or v == sl:
            sc = 1
        elif last.startswith(sl) or v.startswith(sl):
            sc = 2
        elif sl in last:
            sc = 3
        else:
            sc = 5
        scored.append((sc * 1000 + min(999, dn.count(",") * 40 + len(dn) // 4), dn))
    scored.sort()
    mos_out = []
    for _sc, dn in scored[:limit]:
        mo = li.mos[dn]
        mos_out.append({"dn": dn, "cls": _rdn(dn)[0], "id": _rdn(dn)[1], "q": mo.get("q"), "counts": li.counts(dn)})
    classes: dict[str, dict] = {}
    for cp, g in li.groups.items():
        if g["count"] and sl in g["cls"].lower():
            c = classes.setdefault(g["cls"], {"cls": g["cls"], "q": g["q"], "count": 0, "groups": []})
            c["count"] += g["count"]
            c["groups"].append(cp)
    cl = sorted(classes.values(), key=lambda c: (not c["cls"].lower().startswith(sl), len(c["cls"]), c["cls"]))[:8]
    return {"mos": mos_out, "classes": cl, "total": len(scored)}


@router.get("/classes")
def class_list(request: Request):
    """Classes present in the index, with instance counts (for the class filter)."""
    rt = request.state.rt
    if not rt.node.index.mos:
        return {"classes": []}
    li = links(rt)
    cnt: Counter = Counter()
    for cp, g in li.groups.items():
        if g["count"]:
            cnt[g["cls"]] += g["count"]
    return {"classes": [{"cls": c, "count": n} for c, n in sorted(cnt.items())]}


def start(mgr) -> None:
    """Called once at startup with the DeviceManager: watch the hubs of the devices already running."""
    try:
        for rt in list(getattr(mgr, "runtimes", {}).values()):
            _ensure_watch(rt)
    except Exception as e:
        log.info("mograph: start hook: %s", e)
