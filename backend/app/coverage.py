"""Model coverage & parity tools (device scoped).

* /api/coverage/summary  - what the model contains vs. what this node has, per MIM / per class
* /api/coverage/class    - documentation of one class, its containment paths and where to create it
* /api/coverage/match    - MOs of the index matching a class / DN regex / attribute filter (bulk edit)
* /api/coverage/audit    - background audit proving the encoder covers every MO and value:
    - round trip: running config -> decode -> encode -> compare, for every configurable value
    - create/set/unset/delete paths: an edit-config for every creatable class, every writable
      attribute and every deletable class, validated structurally (namespaces, keys, operations,
      struct/sequence encoding) and decoded back

The audit functions are plain functions of (codec, mom, ...) so they can also be run offline:
    python -m app.coverage <get-or-get-config-reply.xml>
"""
from __future__ import annotations

import collections
import json
import logging
import re
import threading
import time
from typing import Any, Callable

from fastapi import APIRouter, Depends, HTTPException, Request
from lxml import etree

from . import db
from .devices import device_ctx
from .netconf import NC_NS, XC, Codec, localname, normalize_dn, split_dn

log = logging.getLogger("coverage")
router = APIRouter(prefix="/api/coverage", dependencies=[Depends(device_ctx)])

KV_AUDIT = "coverage.audit"
_AUDITS: dict[str, dict] = {}          # device id -> live audit state
_AUDIT_LOCK = threading.Lock()


def start(mgr) -> None:
    """Called once at startup with the DeviceManager."""


def _node(request: Request):
    node = request.state.rt.node
    node.require()
    return node


def _first_line(s: str | None, n: int = 160) -> str:
    s = (s or "").strip().split("\n")[0]
    return s if len(s) <= n else s[: n - 1] + "…"


# =================================================================== model statistics
def attr_kind(a: dict) -> str:
    """'key' | 'readOnly' | 'restricted' (create-only) | 'writable'."""
    if a.get("key"):
        return "key"
    if a.get("readOnly"):
        return "readOnly"
    if a.get("restricted"):
        return "restricted"
    return "writable"


def creatable_rels(mom) -> list[tuple[str, dict]]:
    return [(p, r) for p, lst in mom.children.items() for r in lst if r.get("canCreate")]


def index_stats(mom, mos: dict[str, dict]) -> dict:
    """Instances per class, unknown classes and attributes, from the decoded MO index."""
    per_class: dict[str, list[str]] = collections.defaultdict(list)
    unknown_cls: collections.Counter = collections.Counter()
    unknown_attr: collections.Counter = collections.Counter()
    for dn, v in mos.items():
        q = v.get("q")
        if not q or q not in mom.classes:
            unknown_cls[dn.rsplit(",", 1)[-1].split("=")[0]] += 1
            continue
        per_class[q].append(dn)
        names = None
        for k in (v.get("a") or {}):
            if names is None:
                names = {a["name"] for a in mom.classes[q]["attributes"]}
            if k not in names:
                unknown_attr[f"{mom.classes[q]['name']}.{k}"] += 1
    return {"per_class": per_class, "unknown_classes": dict(unknown_cls), "unknown_attrs": dict(unknown_attr)}


def summary(mom, mos: dict[str, dict]) -> dict:
    ist = index_stats(mom, mos)
    per_class = ist["per_class"]
    create_by_class: dict[str, list[str]] = collections.defaultdict(list)
    delete_by_class: dict[str, list[str]] = collections.defaultdict(list)
    for p, lst in mom.children.items():
        for r in lst:
            if r.get("canCreate"):
                create_by_class[r["class"]].append(p)
            if r.get("canDelete"):
                delete_by_class[r["class"]].append(p)
    tot = collections.Counter()
    kinds = collections.Counter()
    rows = []
    mim_rows: dict[str, dict] = {}
    for q, c in mom.classes.items():
        ak = collections.Counter(attr_kind(a) for a in c["attributes"])
        mand = sum(1 for a in c["attributes"] if a.get("mandatory") and not a.get("key") and not a.get("readOnly"))
        for a in c["attributes"]:
            kinds[a["type"]["kind"]] += 1
        inst = per_class.get(q, [])
        inst_sorted = sorted(inst, key=lambda d: (d.count(","), d))
        row = {
            "q": q, "name": c["name"], "mim": c["mim"],
            "instances": len(inst), "first": inst_sorted[0] if inst_sorted else None,
            "creatable": bool(create_by_class.get(q)), "deletable": bool(delete_by_class.get(q)),
            "systemCreated": bool(c.get("systemCreated")), "deprecated": bool(c.get("deprecated")),
            "attrs": len(c["attributes"]), "writable": ak["writable"], "restricted": ak["restricted"],
            "readOnly": ak["readOnly"], "mandatory": mand,
            "actions": len(c["actions"]), "actionNames": [x["name"] for x in c["actions"]],
            "children": len(mom.children.get(q, [])), "parents": mom.parents.get(q, []),
            "desc": _first_line(c.get("description")),
        }
        rows.append(row)
        tot["attrs"] += row["attrs"]
        for k in ("writable", "restricted", "readOnly"):
            tot[k] += row[k]
        tot["key"] += ak["key"]
        tot["mandatory"] += mand
        tot["actions"] += row["actions"]
        tot["action_params"] += sum(len(x["params"]) for x in c["actions"])
        m = mim_rows.setdefault(c["mim"], {"name": c["mim"], "classes": 0, "instantiated": 0, "instances": 0,
                                           "creatable": 0, "actions": 0, "attrs": 0})
        m["classes"] += 1
        m["instantiated"] += 1 if inst else 0
        m["instances"] += len(inst)
        m["creatable"] += 1 if row["creatable"] else 0
        m["actions"] += row["actions"]
        m["attrs"] += row["attrs"]
    for name, m in mim_rows.items():
        info = mom.mims.get(name) or {}
        m["version"] = ".".join(str(info.get(k) or "") for k in ("version", "release", "correction")).strip(".")
        m["namespace"] = info.get("namespace")
    rows.sort(key=lambda r: (r["mim"], r["name"]))
    return {
        "model": {
            "version": mom.version,
            "mims": len(mom.mims),
            "classes": len(mom.classes),
            "systemCreated": sum(1 for c in mom.classes.values() if c.get("systemCreated")),
            "creatableClasses": len(create_by_class),
            "creatableRelations": sum(len(v) for v in create_by_class.values()),
            "deletableClasses": len(delete_by_class),
            "containment": sum(len(v) for v in mom.children.values()),
            "attrs": tot["attrs"], "writable": tot["writable"], "restricted": tot["restricted"],
            "readOnly": tot["readOnly"], "key": tot["key"], "mandatory": tot["mandatory"],
            "actions": tot["actions"], "actionParams": tot["action_params"],
            "attrKinds": dict(kinds),
            "enums": sum(1 for k in mom.enums if ":" in k),
            "structs": sum(1 for k in mom.structs if ":" in k),
        },
        "node": {
            "mos": len(mos),
            "classesInstantiated": len(per_class),
            "unknownClasses": ist["unknown_classes"],
            "unknownAttrs": ist["unknown_attrs"],
            "creatableInstantiated": sum(1 for q in per_class if q in create_by_class),
        },
        "mims": sorted(mim_rows.values(), key=lambda m: m["name"]),
        "classes": rows,
    }


def containment_paths(mom, q: str, limit: int = 12) -> list[list[str]]:
    """Paths of qualified classes from ManagedElement down to q, shortest first (BFS upwards)."""
    out: list[list[str]] = []
    queue = collections.deque([[q]])
    steps = 0
    while queue and len(out) < limit and steps < 20000:
        steps += 1
        path = queue.popleft()
        cur = path[-1]
        if cur == mom.ROOT:
            out.append(list(reversed(path)))
            continue
        if len(path) > 16:
            continue
        for p in mom.parents.get(cur, []):
            if p not in path:
                queue.append(path + [p])
    return out


class IndexView:
    """Lookups over a snapshot of the MO index: DNs per qualified class and per class path."""

    def __init__(self, mos: dict[str, dict]):
        self.mos = mos
        self.by_q: dict[str, list[str]] = collections.defaultdict(list)
        self.by_path: dict[str, list[str]] = collections.defaultdict(list)
        self.by_simple: dict[str, list[str]] = collections.defaultdict(list)
        for dn in sorted(mos, key=lambda d: (d.count(","), d)):
            q = mos[dn].get("q")
            if q:
                self.by_q[q].append(dn)
                self.by_simple[q.split(":")[-1]].append(dn)
            self.by_path[",".join(c for c, _ in split_dn(dn))].append(dn)

    def deepest(self, mom, path: list[str]) -> tuple[str, int]:
        """(DN, depth) of the deepest existing instance along a containment path."""
        names = ["ManagedElement"] + [mom.classes[x]["name"] for x in path[1:]]
        for k in range(len(path) - 1, 0, -1):
            cands = [d for d in self.by_path.get(",".join(names[: k + 1]), []) if self.mos[d].get("q") == path[k]]
            if cands:
                return cands[0], k
        return "ManagedElement=1", 0


def _rel(mom, parent_q: str, child_q: str) -> dict | None:
    return next((r for r in mom.children.get(parent_q, []) if r["class"] == child_q), None)


def class_doc(mom, iv: IndexView, q: str) -> dict:
    c = mom.cls(q)
    if not c:
        raise KeyError(f"class {q} not in the model")
    q = c["id"]
    inst = iv.by_q.get(q, [])
    paths = []
    for path in containment_paths(mom, q):
        names = ["ManagedElement"] + [mom.classes[x]["name"] for x in path[1:]]
        anchor, depth = iv.deepest(mom, path[:-1])  # where a new instance would be created
        missing = []
        ok = True
        for k in range(depth + 1, len(path)):
            r = _rel(mom, path[k - 1], path[k])
            can = bool(r and r.get("canCreate"))
            ok = ok and can
            missing.append({"q": path[k], "name": names[k], "canCreate": can})
        paths.append({"classes": path, "names": names, "anchor": anchor, "missing": missing,
                      "creatable": ok and bool(missing)})
    return {
        **c,
        "children": mom.child_classes(q),
        "parents": mom.parents.get(q, []),
        "instances": inst[:200],
        "instanceCount": len(inst),
        "paths": paths,
    }


# =================================================================== bulk matching
def _txt(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (dict, list)):
        return json.dumps(v, sort_keys=True)
    return str(v)


def _num(v: Any) -> float | None:
    if isinstance(v, bool):
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def value_matches(val: Any, op: str, txt: str | None) -> bool:
    txt = "" if txt is None else str(txt)
    if op == "set":
        return val is not None and val != []
    if op == "unset":
        return val is None or val == []
    if op in ("=", "!="):
        items = val if isinstance(val, list) else [val]
        eq = _txt(val) == txt or any(_txt(x) == txt for x in items)
        if not eq and _num(val) is not None and _num(txt) is not None:
            eq = _num(val) == _num(txt)
        return eq if op == "=" else not eq
    if op in ("~", "!~"):
        try:
            hit = re.search(txt, _txt(val), re.I) is not None
        except re.error as e:
            raise ValueError(f"bad regex: {e}")
        return hit if op == "~" else not hit
    if op in ("<", "<=", ">", ">="):
        a, b = _num(val), _num(txt)
        if a is None or b is None:
            return False
        return {"<": a < b, "<=": a <= b, ">": a > b, ">=": a >= b}[op]
    raise ValueError(f"unknown operator {op!r}")


def _natural(dn: str):
    """Sort key: DNs compared RDN by RDN, numbers numerically (DrxProfile=2 before DrxProfile=10)."""
    return [(c, [(0, int(t), "") if t.isdigit() else (1, 0, t) for t in re.split(r"(\d+)", v) if t])
            for c, v in split_dn(dn)]


def match_mos(mom, mos: dict[str, dict], cls: str | None, dn_rx: str | None, fattr: str | None,
              fop: str | None, fval: str | None, attr: str | None, limit: int) -> dict:
    if not cls and not dn_rx:
        raise ValueError("give a class and/or a DN regex")
    rx = None
    if dn_rx:
        try:
            rx = re.compile(dn_rx, re.I)
        except re.error as e:
            raise ValueError(f"bad DN regex: {e}")
    want_q = None
    want_simple = None
    if cls:
        if ":" in cls:
            if cls not in mom.classes:
                raise ValueError(f"class {cls} not in the model")
            want_q = cls
        else:
            want_simple = cls
    rows = []
    classes: collections.Counter = collections.Counter()
    total = 0
    for dn in sorted(mos, key=_natural):
        v = mos[dn]
        q = v.get("q") or ""
        if want_q and q != want_q:
            continue
        if want_simple and q.split(":")[-1] != want_simple and dn.rsplit(",", 1)[-1].split("=")[0] != want_simple:
            continue
        if rx and not rx.search(dn):
            continue
        a = v.get("a") or {}
        if fattr:
            if not value_matches(a.get(fattr), fop or "=", fval):
                continue
        total += 1
        classes[q] += 1
        if len(rows) < limit:
            r = {"dn": dn, "q": q or None}
            if attr:
                r["value"] = a.get(attr)
            if fattr:
                r["fvalue"] = a.get(fattr)
            rows.append(r)
    return {"total": total, "truncated": total > len(rows), "classes": dict(classes), "rows": rows}


# =================================================================== audit: round trip
def _norm(e, ns_check: bool = True):
    if e.get("unset") == "true" or e.get(XC + "operation") == "delete":
        return (etree.QName(e).namespace if ns_check else None, localname(e), "__unset__", ())
    kids = tuple(sorted(_norm(c, ns_check) for c in e if isinstance(c.tag, str)))
    txt = "" if kids else (e.text or "").strip()
    return (etree.QName(e).namespace if ns_check else None, localname(e), txt, kids)


def _num_eq(a: str, b: str) -> bool:
    try:
        return float(a) == float(b)
    except ValueError:
        return False


def _same(x, y) -> bool:
    if x == y:
        return True
    if x[0] != y[0] or x[1] != y[1] or len(x[3]) != len(y[3]):
        return False
    if not x[3] and not y[3]:
        return _num_eq(x[2], y[2])
    return all(_same(a, b) for a, b in zip(x[3], y[3]))


def roundtrip_audit(codec: Codec, data_el, progress: Callable[[str, int, int], None] | None = None) -> dict:
    """Decode every MO of a get/get-config reply, re-encode every configurable value, compare XML."""
    mom = codec.mom
    me = codec.find_mo(data_el, "ManagedElement=1")
    if me is None:
        me = next((e for e in data_el.iter() if isinstance(e.tag, str) and localname(e) == "ManagedElement"), None)
    if me is None:
        raise ValueError("no ManagedElement in the reply")
    st = collections.Counter()
    mism: dict[str, list] = collections.defaultdict(list)
    unknown_attr: collections.Counter = collections.Counter()
    unknown_cls: collections.Counter = collections.Counter()
    ns_bad: list[str] = []
    classes_seen: set[str] = set()
    kinds: collections.Counter = collections.Counter()
    items = list(codec.walk_mos(me, mom.ROOT, "ManagedElement=1"))
    for i, (dn, q, el) in enumerate(items):
        if progress and i % 200 == 0:
            progress("round trip", i, len(items))
        st["mos"] += 1
        if q is None:
            unknown_cls[dn.rsplit(",", 1)[-1].split("=")[0]] += 1
            continue
        classes_seen.add(q)
        c = mom.cls(q)
        adefs = {a["name"]: a for a in c["attributes"]}
        ns = mom.namespace_of(q) or None
        if (etree.QName(el).namespace or None) != ns:
            ns_bad.append(f"{dn}: {etree.QName(el).namespace} != {ns}")
        mo = codec.decode_mo(el, q)
        groups: dict[str, list] = collections.defaultdict(list)
        for ch in el:
            if isinstance(ch.tag, str) and not localname(ch)[:1].isupper():
                groups[localname(ch)].append(ch)
        for name, orig in groups.items():
            a = adefs.get(name)
            if a is None:
                unknown_attr[f"{c['name']}.{name}"] += 1
                continue
            st["values"] += 1
            if a.get("readOnly") or a.get("key"):
                continue
            st["config_values"] += 1
            kinds[a["type"]["kind"]] += 1
            tmp = etree.Element("x")
            try:
                codec.encode_value(tmp, ns, name, a["type"], mo["attributes"].get(name))
            except Exception as e:  # pragma: no cover
                mism[f"{c['name']}.{name}"].append({"dn": dn, "error": str(e)})
                continue
            enc = [_norm(e) for e in tmp]
            org = [_norm(e) for e in orig]
            if len(enc) != len(org) or not all(_same(x, y) for x, y in zip(org, enc)):
                if len(mism[f"{c['name']}.{name}"]) < 3:
                    mism[f"{c['name']}.{name}"].append({"dn": dn, "kind": a["type"]["kind"],
                                                        "node": etree.tostring(orig[0]).decode()[:400],
                                                        "app": etree.tostring(tmp[0]).decode()[:400] if len(tmp) else ""})
                st["mismatch_values"] += 1
            else:
                st["roundtrip_ok"] += 1
    if progress:
        progress("round trip", len(items), len(items))
    return {
        "mos": st["mos"], "values": st["values"], "configValues": st["config_values"],
        "roundtripOk": st["roundtrip_ok"], "mismatchValues": st["mismatch_values"],
        "mismatchedAttrs": len(mism), "mismatches": dict(list(mism.items())[:50]),
        "classesSeen": len(classes_seen), "unknownClasses": dict(unknown_cls),
        "unknownAttrs": dict(unknown_attr), "namespaceMismatches": len(ns_bad), "namespaceExamples": ns_bad[:10],
        "configKinds": dict(kinds),
    }


# =================================================================== audit: create / set / unset / delete
def _ib(x: Any) -> int | None:
    """An integer bound from the model ('*' and other non-numbers mean unbounded)."""
    return x if isinstance(x, int) and not isinstance(x, bool) else None


class Samples:
    """Type-valid sample values (ranges, lengths, enums, structs, sequences, moRefs)."""

    def __init__(self, mom, iv: IndexView):
        self.mom = mom
        self.iv = iv

    def value(self, t: dict, i: int = 0) -> Any:
        k = t.get("kind")
        if k == "int":
            rng = [[_ib(x) for x in r] for r in (t.get("ranges") or []) if r]
            if i == 0 and t.get("default") not in (None, ""):
                try:
                    d = int(t["default"])
                    if not rng or any((lo is None or d >= lo) and (hi is None or d <= hi) for lo, hi in rng):
                        return d
                except (TypeError, ValueError):
                    pass
            if rng:
                lo, hi = rng[i % len(rng)]
                v = lo if lo is not None else (hi if hi is not None else 0)
                v += i // len(rng)
                if hi is not None and v > hi:
                    v = hi
                return int(v)
            return i + 1
        if k == "float":
            return 1.5 + i
        if k == "boolean":
            return i % 2 == 0
        if k == "enum":
            e = self.mom.enum_def(t) or {"members": []}
            mem = [m["name"] for m in e["members"] if not m.get("deprecated")] or [m["name"] for m in e["members"]]
            return mem[i % len(mem)] if mem else "UNKNOWN_ENUM"
        if k == "string":
            ln = list(t.get("length") or []) + [None, None]
            mn, mx = _ib(ln[0]), _ib(ln[1])
            s = f"audit{i}" if i else "audit"
            if mn and len(s) < mn:
                s = s + "x" * (mn - len(s))
            if mx is not None and len(s) > mx:
                s = s[-mx:] if mx > 0 else ""
            return s
        if k == "moRef":
            lst = self.iv.by_simple.get(t.get("ref") or "", [])
            if lst:
                return lst[i % len(lst)]
            return "ManagedElement=1" if i == 0 else f"ManagedElement=1,SystemFunctions={i}"
        if k == "password":
            return {"password": f"Audit-Secret-{i}", "cleartext": True}
        if k == "empty":
            return True
        if k == "struct":
            sd = self.mom.struct_def(t) or {"members": []}
            return {m["name"]: self.value(m["type"], i) for m in sd["members"]}
        if k == "sequence":
            inner = t.get("of") or {"kind": "string"}
            mx = _ib(t.get("maxLength"))
            n = max(_ib(t.get("minLength")) or 0, 2)
            if mx is not None:
                n = min(n, mx)
            n = max(n, 1)
            vals: list = []
            for j in range(n * 6):
                v = self.value(inner, i + j)
                if t.get("nonUnique") or v not in vals:
                    vals.append(v)
                if len(vals) >= n:
                    break
            return vals
        return "audit"


def model_dn(mom, iv: IndexView, q: str, _cache: dict | None = None) -> str | None:
    """A DN for an instance of q: an existing one, else a synthetic path from ManagedElement
    (through the deepest existing ancestors, '=1' for the missing levels)."""
    if _cache is not None and q in _cache:
        return _cache[q]
    out = None
    if iv.by_q.get(q):
        out = iv.by_q[q][0]
    else:
        paths = containment_paths(mom, q, limit=1)
        if paths:
            path = paths[0]
            names = ["ManagedElement"] + [mom.classes[x]["name"] for x in path[1:]]
            dn = "ManagedElement=1"
            for k in range(1, len(path)):
                cands = [d for d in iv.by_path.get(",".join(names[: k + 1]), [])
                         if d.startswith(dn + ",") and iv.mos[d].get("q") == path[k]]
                dn = cands[0] if cands else f"{dn},{names[k]}=1"
            out = dn
        elif q == mom.ROOT:
            out = "ManagedElement=1"
    if _cache is not None:
        _cache[q] = out
    return out


class XmlChecker:
    """Structural validation of an edit-config <config> produced by Codec.edit_config."""

    def __init__(self, codec: Codec):
        self.codec = codec
        self.mom = codec.mom

    def mo_children(self, el, simple: str):
        return [c for c in el if isinstance(c.tag, str) and localname(c) == simple]

    def find_leaf(self, cfg, dn: str, errs: list[str], expect_op: str | None, chain: bool = False):
        rdns, qs = self.codec.resolve(dn)
        cur = cfg
        for i, ((simple, val), q) in enumerate(zip(rdns, qs)):
            last = i == len(rdns) - 1
            key = self.mom.key_of(q)
            cands = []
            for c in self.mo_children(cur, simple):
                kids = [k for k in c if isinstance(k.tag, str)]
                if kids and localname(kids[0]) == key and (kids[0].text or "") == val:
                    cands.append(c)
            if not cands:
                anyk = self.mo_children(cur, simple)
                if anyk:
                    first = [k for k in anyk[0] if isinstance(k.tag, str)]
                    errs.append(f"{simple}={val}: key leaf {key} missing or not first "
                                f"(first child: {localname(first[0]) if first else None})")
                else:
                    errs.append(f"{simple}={val}: element missing")
                return None, None
            el = cands[-1] if last else cands[0]
            ns = self.mom.namespace_of(q) or None
            if (etree.QName(el).namespace or None) != ns:
                errs.append(f"{simple}: namespace {etree.QName(el).namespace} != {ns}")
            k0 = [k for k in el if isinstance(k.tag, str)][0]
            if (etree.QName(k0).namespace or None) != ns:
                errs.append(f"{simple}.{key}: key namespace {etree.QName(k0).namespace} != {ns}")
            op = el.get(XC + "operation")
            if last:
                if op != expect_op:
                    errs.append(f"{simple}={val}: operation {op!r}, expected {expect_op!r}")
            elif op is not None and not (chain and op == "create"):
                errs.append(f"{simple}={val}: unexpected operation {op!r} on a path element")
            cur = el
        return cur, qs[-1]

    def check_enc(self, els: list, t: dict, v: Any, path: str, errs: list[str], ns: str | None, in_create: bool):
        k = t.get("kind")
        for e in els:
            if (etree.QName(e).namespace or None) != ns:
                errs.append(f"{path}: namespace {etree.QName(e).namespace} != {ns}")
            if e.get(XC + "operation") is not None and not (v is None or v == [] or (k == "empty" and v is False)):
                errs.append(f"{path}: unexpected operation {e.get(XC + 'operation')}")
        if v is None or (k == "sequence" and v == []) or (k == "empty" and v is False):
            if in_create:
                if els:
                    errs.append(f"{path}: unset value encoded inside a create ({len(els)} element(s), "
                                f"operation={els[0].get(XC + 'operation')!r})")
                return
            if len(els) != 1 or els[0].get(XC + "operation") != "delete" or len(els[0]) or (els[0].text or "").strip():
                errs.append(f"{path}: unset must be one empty element with operation=delete, got {len(els)}")
            return
        if k == "sequence":
            vals = v if isinstance(v, list) else [v]
            if len(els) != len(vals):
                errs.append(f"{path}: {len(vals)} item(s) but {len(els)} element(s)")
                return
            inner = t.get("of") or {"kind": "string"}
            for j, (e, x) in enumerate(zip(els, vals)):
                self.check_enc([e], inner, x, f"{path}[{j}]", errs, ns, in_create)
            return
        if len(els) != 1:
            errs.append(f"{path}: expected 1 element, got {len(els)}")
            return
        e = els[0]
        txt = (e.text or "").strip()
        kids = [c for c in e if isinstance(c.tag, str)]
        if k == "struct":
            sd = self.mom.struct_def(t) or {"members": []}
            mt = {m["name"]: m["type"] for m in sd["members"]}
            for c in kids:
                if localname(c) not in mt:
                    errs.append(f"{path}.{localname(c)}: not a member of {t.get('ref')}")
                if c.get(XC + "operation") is not None:
                    errs.append(f"{path}.{localname(c)}: operation {c.get(XC + 'operation')!r} inside a struct")
            for mn, mv in (v or {}).items():
                mels = [c for c in kids if localname(c) == mn]
                mtype = mt.get(mn, {"kind": "string"})
                if mv is None or mv == [] or (mtype.get("kind") == "empty" and mv is False):
                    if mels:
                        errs.append(f"{path}.{mn}: member without value must be omitted")
                    continue
                self.check_enc(mels, mtype, mv, f"{path}.{mn}", errs, ns, in_create)
            return
        if k == "password":
            pw = v.get("password") if isinstance(v, dict) else str(v)
            names = [localname(c) for c in kids]
            p = [c for c in kids if localname(c) == "password"]
            if not p or (p[0].text or "") != pw:
                errs.append(f"{path}: password member missing or wrong")
            clear = v.get("cleartext", True) if isinstance(v, dict) else True
            if re.fullmatch(r"\d+:[A-Za-z0-9+/=]+", pw or "") and not (isinstance(v, dict) and "cleartext" in v):
                clear = False
            if clear != ("cleartext" in names):
                errs.append(f"{path}: cleartext flag {('cleartext' in names)} != {clear}")
            return
        if kids:
            errs.append(f"{path}: unexpected child elements")
        if k == "empty":
            if txt:
                errs.append(f"{path}: empty type must have no text")
        elif k == "boolean":
            if txt != ("true" if v in (True, "true", "True", 1, "1") else "false"):
                errs.append(f"{path}: boolean text {txt!r}")
        elif k == "int":
            if not re.fullmatch(r"-?\d+", txt) or int(txt) != int(v):
                errs.append(f"{path}: int text {txt!r} for {v!r}")
            rng = [[_ib(x) for x in r] for r in (t.get("ranges") or []) if r]
            if rng and not any((lo is None or int(txt) >= lo) and (hi is None or int(txt) <= hi) for lo, hi in rng):
                errs.append(f"{path}: {txt} out of range {rng}")
        elif k == "enum":
            e_ = self.mom.enum_def(t) or {"members": []}
            if txt not in {m["name"] for m in e_["members"]}:
                errs.append(f"{path}: {txt!r} is not a member of {t.get('ref')}")
        elif k == "moRef":
            try:
                if txt != normalize_dn(txt):
                    errs.append(f"{path}: moRef {txt!r} not a full DN")
            except ValueError:
                errs.append(f"{path}: moRef {txt!r} not a DN")
        else:
            if txt != str(v).strip():
                errs.append(f"{path}: text {txt!r} != {v!r}")
            ln = [_ib(x) for x in (t.get("length") or [])] + [None, None]
            if (ln[0] is not None and len(txt) < ln[0]) or (ln[1] is not None and len(txt) > ln[1]):
                errs.append(f"{path}: length {len(txt)} outside {ln}")

    def duplicates(self, cfg, errs: list[str]):
        """No MO may appear twice as siblings (same class + key) in one edit-config."""
        for el in cfg.iter():
            if not isinstance(el.tag, str):
                continue
            seen = set()
            for c in el:
                if not isinstance(c.tag, str) or not localname(c)[:1].isupper():
                    continue
                kids = [k for k in c if isinstance(k.tag, str)]
                ident = (c.tag, kids[0].text if kids else None)
                if ident in seen:
                    errs.append(f"duplicate sibling {localname(c)}={ident[1]} under {localname(el)}")
                seen.add(ident)

    def roundtrip(self, leaf, q: str, attrs: dict, errs: list[str], label: str, in_create: bool):
        dec = self.codec.decode_mo(leaf, q)["attributes"]
        for name, v in attrs.items():
            a = self.mom.attr(q, name)
            if a is None or a.get("key"):
                continue
            t = a["type"]
            if v is None or v == [] or (t.get("kind") == "empty" and v is False):
                continue  # unsets are checked structurally
            got = dec.get(name)
            if not _val_eq(t, v, got, self.mom):
                errs.append(f"{label}.{name}: decoded {json.dumps(got, default=str)[:160]} != sent {json.dumps(v, default=str)[:160]}")

    def check(self, change: dict, cfg, chain: bool = False) -> list[str]:
        errs: list[str] = []
        if cfg.tag != f"{{{NC_NS}}}config":
            errs.append("root is not <config>")
        op = change["op"]
        leaf, q = self.find_leaf(cfg, change["dn"], errs, {"set": None, "create": "create", "delete": "delete"}[op], chain)
        self.duplicates(cfg, errs)
        if leaf is None:
            return errs
        ns = self.mom.namespace_of(q) or None
        key = self.mom.key_of(q)
        if op == "delete":
            extra = [c for c in leaf if isinstance(c.tag, str) and localname(c) != key]
            if extra:
                errs.append(f"delete carries {len(extra)} extra element(s)")
            return errs
        for name, v in (change.get("attrs") or {}).items():
            a = self.mom.attr(q, name)
            if a is None:
                errs.append(f"{name}: not an attribute of {q}")
                continue
            if a.get("key"):
                continue
            els = [c for c in leaf if isinstance(c.tag, str) and localname(c) == name]
            self.check_enc(els, a["type"], v, f"{self.mom.simple(q)}.{name}", errs, ns, op == "create")
        self.roundtrip(leaf, q, change.get("attrs") or {}, errs, self.mom.simple(q), op == "create")
        return errs


def _val_eq(t: dict, sent: Any, got: Any, mom) -> bool:
    k = t.get("kind")
    if k == "sequence":
        s = sent if isinstance(sent, list) else [sent]
        g = got if isinstance(got, list) else ([] if got is None else [got])
        inner = t.get("of") or {"kind": "string"}
        return len(s) == len(g) and all(_val_eq(inner, a, b, mom) for a, b in zip(s, g))
    if k == "struct":
        if not isinstance(got, dict) or not isinstance(sent, dict):
            return False
        sd = mom.struct_def(t) or {"members": []}
        mt = {m["name"]: m["type"] for m in sd["members"]}
        for mn, mv in sent.items():
            mtype = mt.get(mn, {"kind": "string"})
            if mv is None or mv == [] or (mtype.get("kind") == "empty" and mv is False):
                if got.get(mn) not in (None, []):
                    return False
                continue
            if not _val_eq(mtype, mv, got.get(mn), mom):
                return False
        return True
    if k == "password":
        sp = sent.get("password") if isinstance(sent, dict) else sent
        gp = got.get("password") if isinstance(got, dict) else got
        return sp == gp
    if k == "boolean":
        return bool(sent in (True, "true", "True", 1, "1")) == bool(got)
    if k == "int":
        try:
            return int(sent) == int(got)
        except (TypeError, ValueError):
            return False
    if k == "empty":
        return bool(sent) == bool(got)
    return str(sent) == str(got)


def paths_audit(codec: Codec, mos: dict[str, dict], progress: Callable[[str, int, int], None] | None = None) -> dict:
    """Build and validate an edit-config for: every creatable class (mandatory + restricted
    attributes; all writable attributes; unset-like values), every writable attribute (set a value,
    unset, clear list, sparse struct), every deletable class, create chains (parent + child in one
    transaction, both orders), one merged changeset of many sets, and every action's parameters."""
    mom = codec.mom
    iv = IndexView(mos)
    smp = Samples(mom, iv)
    chk = XmlChecker(codec)
    dn_cache: dict = {}
    res: dict[str, dict] = {}
    fails: dict[str, list] = collections.defaultdict(list)

    def fail(kind: str, dn: str, errs: list[str]):
        r = res.setdefault(kind, {"checked": 0, "ok": 0, "failed": 0})
        r["failed"] += 1
        if len(fails[kind]) < 25:
            fails[kind].append({"dn": dn, "errors": errs[:6]})

    def run(kind: str, changes: list[dict], target: dict | None = None, chain: bool = False) -> list[str]:
        r = res.setdefault(kind, {"checked": 0, "ok": 0, "failed": 0})
        r["checked"] += 1
        target = target or changes[-1]
        try:
            cfg = codec.edit_config(changes)
            errs = chk.check(target, cfg, chain)
        except Exception as e:
            cfg, errs = None, [f"exception: {e}"]
        if errs:
            r["failed"] += 1
            if len(fails[kind]) < 25:
                fails[kind].append({"dn": target["dn"], "errors": errs[:6]})
        else:
            r["ok"] += 1
        return errs

    def required(c: dict, i: int = 0) -> dict:
        return {a["name"]: smp.value(a["type"], i) for a in c["attributes"]
                if not a.get("key") and not a.get("readOnly") and (a.get("mandatory") or a.get("restricted"))}

    rels = creatable_rels(mom)
    creatable_classes: set[str] = set()
    for n, (pq, rel) in enumerate(rels):
        if progress and n % 20 == 0:
            progress("create / delete / chains", n, len(rels))
        cq = rel["class"]
        c = mom.classes[cq]
        creatable_classes.add(cq)
        pdn = model_dn(mom, iv, pq, dn_cache)
        if pdn is None:
            fail("create", f"{pq} -> {cq}", ["no containment path to the parent class"])
            continue
        dn = f"{pdn},{c['name']}=audit1"
        req = required(c)
        run("create", [{"op": "create", "dn": dn, "attrs": req}])
        full = {a["name"]: smp.value(a["type"], 1) for a in c["attributes"] if not a.get("key") and not a.get("readOnly")}
        run("create_all_attrs", [{"op": "create", "dn": dn, "attrs": full}])
        blanks = {a["name"]: ([] if a["type"]["kind"] == "sequence" else False if a["type"]["kind"] == "empty" else None)
                  for a in c["attributes"] if not a.get("key") and not a.get("readOnly") and not a.get("mandatory")}
        if blanks:
            run("create_with_unset_values", [{"op": "create", "dn": dn, "attrs": {**req, **blanks}}])
        if rel.get("canDelete"):
            existing = [d for d in iv.by_q.get(cq, []) if d.startswith(pdn + ",")]
            run("delete", [{"op": "delete", "dn": existing[0] if existing else dn}])
        # chain: this class and a creatable child inside it, in one transaction (both orders)
        crel = next((x for x in mom.children.get(cq, []) if x.get("canCreate")), None)
        if crel:
            cc = mom.classes[crel["class"]]
            parent = {"op": "create", "dn": dn, "attrs": req}
            child = {"op": "create", "dn": f"{dn},{cc['name']}=audit2", "attrs": required(cc)}
            for order, chs in (("parent_first", [parent, child]), ("child_first", [child, parent])):
                kind = f"create_chain_{order}"
                errs = run(kind, chs, target=child, chain=True)
                if not errs:
                    pe: list[str] = []
                    cfg = codec.edit_config(chs)
                    pel, pq2 = chk.find_leaf(cfg, dn, pe, "create")
                    if pel is not None:
                        for name, v in req.items():
                            a = mom.attr(pq2, name)
                            els = [x for x in pel if isinstance(x.tag, str) and localname(x) == name]
                            chk.check_enc(els, a["type"], v, f"{c['name']}.{name}", pe, mom.namespace_of(pq2) or None, True)
                    if pel is None or pe:
                        res[kind]["ok"] -= 1
                        res[kind]["failed"] += 1
                        if len(fails[kind]) < 25:
                            fails[kind].append({"dn": dn, "errors": pe[:6] or ["parent create element missing"]})

    merged: list[dict] = []
    classes = list(mom.classes.items())
    for n, (q, c) in enumerate(classes):
        if progress and n % 20 == 0:
            progress("set / unset", n, len(classes))
        writable = [a for a in c["attributes"] if attr_kind(a) == "writable"]
        if not writable:
            continue
        dn = model_dn(mom, iv, q, dn_cache)
        if dn is None:
            fail("set_value", q, ["no containment path"])
            continue
        for a in writable:
            t = a["type"]
            v = smp.value(t, 2)
            run("set_value", [{"op": "set", "dn": dn, "attrs": {a["name"]: v}}])
            run("set_unset", [{"op": "set", "dn": dn, "attrs": {a["name"]: None}}])
            if t["kind"] == "sequence":
                run("set_clear_list", [{"op": "set", "dn": dn, "attrs": {a["name"]: []}}])
            st = t if t["kind"] == "struct" else (t.get("of") if t["kind"] == "sequence" and (t.get("of") or {}).get("kind") == "struct" else None)
            if st:
                sd = mom.struct_def(st) or {"members": []}
                if sd["members"]:
                    sv = v[0] if isinstance(v, list) else v
                    sparse = {m["name"]: ([] if m["type"]["kind"] == "sequence" else False if m["type"]["kind"] == "empty" else None)
                              for m in sd["members"]}
                    first = sd["members"][0]["name"]
                    sparse[first] = sv.get(first) if isinstance(sv, dict) else None
                    run("set_sparse_struct", [{"op": "set", "dn": dn, "attrs": {a["name"]: [sparse] if t["kind"] == "sequence" else sparse}}])
        if iv.by_q.get(q):
            merged.append({"op": "set", "dn": dn, "attrs": {a["name"]: smp.value(a["type"], 3) for a in writable[:3]}})

    # one merged changeset (like a bulk edit): sets across the whole tree share path elements
    if merged:
        r = res.setdefault("merged_changeset", {"checked": 1, "ok": 0, "failed": 0})
        r["changes"] = len(merged)
        errs: list[str] = []
        try:
            cfg = codec.edit_config(merged)
            chk.duplicates(cfg, errs)
            for ch in merged:
                leaf, q = chk.find_leaf(cfg, ch["dn"], errs, None)
                if leaf is None:
                    continue
                for name, v in ch["attrs"].items():
                    a = mom.attr(q, name)
                    els = [x for x in leaf if isinstance(x.tag, str) and localname(x) == name]
                    chk.check_enc(els, a["type"], v, f"{mom.simple(q)}.{name}", errs, mom.namespace_of(q) or None, False)
        except Exception as e:
            errs.append(f"exception: {e}")
        r["ok" if not errs else "failed"] = 1
        if errs:
            fails["merged_changeset"].append({"dn": "(all)", "errors": errs[:10]})

    # every parameter of every action encodes
    for q, c in classes:
        for ad in c["actions"]:
            r = res.setdefault("action_params", {"checked": 0, "ok": 0, "failed": 0})
            r["checked"] += 1
            dn = model_dn(mom, iv, q, dn_cache) or "ManagedElement=1"
            params = {p["name"]: smp.value(p["type"]) for p in ad["params"]}
            errs = []
            try:
                act = codec.action(dn, ad["name"], params)
                leaf, _ = chk.find_leaf(act[0], dn, errs, None)
                if leaf is not None:
                    ael = [x for x in leaf if isinstance(x.tag, str) and localname(x) == ad["name"]]
                    if len(ael) != 1:
                        errs.append("action element missing")
                    else:
                        for p in ad["params"]:
                            els = [x for x in ael[0] if isinstance(x.tag, str) and localname(x) == p["name"]]
                            chk.check_enc(els, p["type"], params[p["name"]], f"{c['name']}.{ad['name']}({p['name']})",
                                          errs, mom.namespace_of(q) or None, True)
            except Exception as e:
                errs.append(f"exception: {e}")
            if errs:
                r["failed"] += 1
                if len(fails["action_params"]) < 25:
                    fails["action_params"].append({"dn": f"{c['name']}.{ad['name']}", "errors": errs[:6]})
            else:
                r["ok"] += 1
    if progress:
        progress("set / unset", len(classes), len(classes))
    return {
        "creatableRelations": len(rels), "creatableClasses": len(creatable_classes),
        "writableAttrs": sum(1 for c in mom.classes.values() for a in c["attributes"] if attr_kind(a) == "writable"),
        "deletableRelations": sum(1 for _, r in rels if r.get("canDelete")),
        "actions": sum(len(c["actions"]) for c in mom.classes.values()),
        "results": res,
        "checked": sum(r["checked"] for r in res.values()),
        "failed": sum(r["failed"] for r in res.values()),
        "failures": dict(fails),
    }


# =================================================================== background audit
def _audit_thread(rt, source: str):
    rt.bind()
    st = _AUDITS[rt.id]

    def progress(phase, done, total):
        st.update({"phase": phase, "done": done, "total": total})

    try:
        node = rt.node
        node.require()
        t0 = time.time()
        st.update({"phase": "fetching running configuration" if source == "config" else "fetching full MO dump",
                   "done": 0, "total": 0})
        if source == "config":
            data = node.pool.get_config(timeout=900)
        else:
            data = node.pool.call(lambda m: m.get().data_ele, timeout=900)
        fetched = time.time()
        rtres = roundtrip_audit(node.codec, data, progress)
        with node.index.lock:
            mos = dict(node.index.mos)
        pres = paths_audit(node.codec, mos, progress)
        result = {"ts": time.time(), "source": source, "fetchSeconds": round(fetched - t0, 1),
                  "seconds": round(time.time() - t0, 1), "roundtrip": rtres, "paths": pres,
                  "modelVersion": node.mom.version}
        db.kv_set(KV_AUDIT, result)
        st.update({"status": "done", "phase": "done", "result": result})
    except Exception as e:  # pragma: no cover
        log.exception("coverage audit failed")
        st.update({"status": "error", "error": str(e)})


# =================================================================== endpoints
@router.get("/summary")
def get_summary(request: Request):
    node = _node(request)
    with node.index.lock:
        mos = dict(node.index.mos)
    out = summary(node.mom, mos)
    out["node"]["indexTs"] = node.index.ts
    last = db.kv_get(KV_AUDIT)
    out["audit"] = _audit_brief(last) if last else None
    return out


def _audit_brief(r: dict) -> dict:
    rtr, p = r.get("roundtrip") or {}, r.get("paths") or {}
    return {"ts": r.get("ts"), "source": r.get("source"), "configValues": rtr.get("configValues"),
            "roundtripOk": rtr.get("roundtripOk"), "mismatchValues": rtr.get("mismatchValues"),
            "mos": rtr.get("mos"), "pathsChecked": p.get("checked"), "pathsFailed": p.get("failed")}


@router.get("/class")
def get_class(request: Request, q: str):
    node = _node(request)
    with node.index.lock:
        mos = dict(node.index.mos)
    try:
        return class_doc(node.mom, IndexView(mos), q)
    except KeyError as e:
        raise HTTPException(404, str(e))


@router.get("/match")
def get_match(request: Request, cls: str | None = None, dn: str | None = None, fattr: str | None = None,
              fop: str | None = "=", fval: str | None = None, attr: str | None = None, limit: int = 5000):
    node = _node(request)
    with node.index.lock:
        mos = dict(node.index.mos)
    try:
        out = match_mos(node.mom, mos, cls, dn, fattr, fop, fval, attr, max(1, min(limit, 20000)))
    except ValueError as e:
        raise HTTPException(400, str(e))
    out["indexTs"] = node.index.ts
    return out


@router.post("/audit")
def start_audit(request: Request, source: str = "config"):
    rt = request.state.rt
    rt.node.require()
    if source not in ("config", "full"):
        raise HTTPException(400, "source must be 'config' (get-config) or 'full' (get)")
    with _AUDIT_LOCK:
        cur = _AUDITS.get(rt.id)
        if cur and cur.get("status") == "running":
            return {k: v for k, v in cur.items() if k != "result"}
        _AUDITS[rt.id] = {"status": "running", "phase": "starting", "done": 0, "total": 0,
                          "started": time.time(), "source": source}
    threading.Thread(target=_audit_thread, args=(rt, source), daemon=True, name=f"coverage-audit-{rt.id}").start()
    return {k: v for k, v in _AUDITS[rt.id].items() if k != "result"}


@router.get("/audit")
def get_audit(request: Request):
    rt = request.state.rt
    cur = _AUDITS.get(rt.id)
    if cur and cur.get("status") == "running":
        return cur
    last = db.kv_get(KV_AUDIT)
    if cur and cur.get("status") == "error":
        return {**cur, "result": last}
    return {"status": "done" if last else "never", "result": last}


# =================================================================== offline CLI
if __name__ == "__main__":  # pragma: no cover
    import glob
    import gzip
    import sys

    from .mom import MomModel

    f = sorted(glob.glob("/data/mom/*/model-*.json.gz"))[-1]
    mom = MomModel.from_json(json.loads(gzip.decompress(open(f, "rb").read())))
    codec = Codec(mom)
    root = etree.parse(sys.argv[1], etree.XMLParser(huge_tree=True)).getroot()
    me = next(e for e in root.iter() if isinstance(e.tag, str) and localname(e) == "ManagedElement")
    mos = {dn: {"q": q, "a": codec.decode_mo(el, q)["attributes"]}
           for dn, q, el in codec.walk_mos(me, mom.ROOT, "ManagedElement=1")}
    t0 = time.time()
    s = summary(mom, mos)
    rtr = roundtrip_audit(codec, me.getparent() if me.getparent() is not None else root)
    pr = paths_audit(codec, mos)
    print(json.dumps({"model": s["model"], "node": {k: v for k, v in s["node"].items()},
                      "roundtrip": rtr, "paths": pr, "seconds": round(time.time() - t0, 1)}, indent=1, default=str))
