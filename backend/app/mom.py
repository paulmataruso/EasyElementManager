"""MOM (Managed Object Model) loader.

Downloads the ECIM MOM XML files that an Ericsson RadioNode publishes under
https://<node>/models/ and turns them into a compact, JSON-serialisable model:

  * mims        - name, namespace, version
  * classes     - attributes (with fully resolved types), actions, key attribute
  * containment - parent class -> child classes (cardinality, create/delete flags)
  * enums / structs / derived types

The model drives everything else: NETCONF filter/edit generation, value parsing,
and the schema-aware editor in the UI.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
import ssl
import threading
import time
from pathlib import Path
from typing import Any

import httpx
from lxml import etree

log = logging.getLogger("mom")

INT_TYPES = {"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"}
FLOAT_TYPES = {"double", "float", "decimal64"}


def _legacy_ssl_context() -> ssl.SSLContext:
    """RadioNodes often run old TLS stacks / weak keys: be permissive."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        ctx.set_ciphers("DEFAULT:@SECLEVEL=0")
    except ssl.SSLError:
        pass
    try:
        ctx.minimum_version = ssl.TLSVersion.TLSv1
    except (ValueError, AttributeError):
        pass
    return ctx


def _text(el, path: str, default=None):
    if el is None:
        return default
    x = el.find(path)
    if x is None:
        return default
    return (x.text or "").strip()


def _flag(el, name: str) -> bool:
    return el.find(name) is not None


PARSER_VERSION = 4  # bump when parsing changes, to rebuild cached models


def _ranges(t) -> list[list]:
    """Value ranges of a numeric type.

    Ericsson MOMs give multi-interval ranges both as <ranges><subrange><min/><max/></subrange>...
    and as repeated <min>/<max> pairs inside a single <range>; prefer the former."""
    subs = t.findall("ranges/subrange")
    if subs:
        return [[_num(_text(r, "min")), _num(_text(r, "max"))] for r in subs]
    out = []
    for r in t.findall("range"):
        mins = [_num(x.text) for x in r.findall("min")]
        maxs = [_num(x.text) for x in r.findall("max")]
        for i in range(max(len(mins), len(maxs))):
            out.append([mins[i] if i < len(mins) else None, maxs[i] if i < len(maxs) else None])
    return out


_ASSERT = re.compile(r"<assert\b[^>]*?test=(['\"])(.*?)\1[^>]*>(.*?)</assert>", re.S)
_ATREF = re.compile(r"@([A-Za-z][A-Za-z0-9_]*)")
_TAGS = re.compile(r"<[^>]+>")


def _rules(el) -> list[dict]:
    """Validation rules of a class/attribute/type, as readable sentences.

    Schematron asserts carry a human message ("EthernetPort MO can only refer to existing TnPort MO.");
    the attributes they test (@name) are kept so each rule can be shown next to those settings."""
    out: list[dict] = []
    for r in el.findall("validationRules/rule"):
        fmt, body = r.get("format") or "", (r.text or "").strip()
        if fmt.startswith("ECIM_Schematron"):
            for _, test, msg in _ASSERT.findall(body):
                text = " ".join(_TAGS.sub(" ", msg).split()).lstrip(":").strip()
                if text:
                    out.append({"text": text, "attrs": sorted(set(_ATREF.findall(test)))})
        elif body:
            out.append({"text": r.get("exceptionText") or f"Must match the pattern {body}", "pattern": body})
    return out


class MomModel:
    def __init__(self) -> None:
        self.mims: dict[str, dict] = {}
        self.mim_alias: dict[str, str] = {}
        self.classes: dict[str, dict] = {}          # key: "Mim:Class"
        self.by_name: dict[str, list[str]] = {}     # simple name -> ["Mim:Class", ...]
        self.enums: dict[str, dict] = {}            # key: "mim:Name" and "Name"
        self.structs: dict[str, dict] = {}
        self.derived: dict[str, dict] = {}
        self.children: dict[str, list[dict]] = {}   # parent class -> [child rel]
        self.parents: dict[str, list[str]] = {}
        self.version: str = ""
        self.loaded_at: float = 0

    # ------------------------------------------------------------------ parse
    def parse_dir(self, folder: Path) -> None:
        files = sorted(folder.glob("*.xml"))
        roots = []
        parser = etree.XMLParser(load_dtd=False, no_network=True, resolve_entities=False,
                                 huge_tree=True, recover=True)
        for f in files:
            try:
                roots.append((f.name, etree.parse(str(f), parser).getroot()))
            except Exception as e:  # pragma: no cover
                log.warning("cannot parse %s: %s", f, e)
        # pass 1: mims and type definitions
        for _, root in roots:
            for mim in root.iter("mim"):
                self._parse_mim_header(mim)
        for _, root in roots:
            for mim in root.iter("mim"):
                mname = mim.get("name")
                for el in mim.findall("enum"):
                    self._add_type(self.enums, mname, el.get("name"), self._parse_enum(el, mname))
                for el in mim.findall("struct"):
                    self._add_type(self.structs, mname, el.get("name"), {"name": el.get("name"), "mim": mname})
                for el in mim.findall("derivedDataType"):
                    self._add_type(self.derived, mname, el.get("name"), {"name": el.get("name"), "mim": mname, "_el": el})
        # resolve derived & struct members (need all types known)
        for _, root in roots:
            for mim in root.iter("mim"):
                mname = mim.get("name")
                for el in mim.findall("derivedDataType"):
                    d = self._parse_derived(el, mname)
                    self._add_type(self.derived, mname, el.get("name"), d)
                for el in mim.findall("struct"):
                    self._add_type(self.structs, mname, el.get("name"), self._parse_struct(el, mname))
        # pass 2: classes (identity = "Mim:Class"; simple names are NOT unique)
        for _, root in roots:
            for mim in root.iter("mim"):
                mname = mim.get("name")
                for el in mim.findall("class"):
                    c = self._parse_class(el, mname)
                    q = f"{mname}:{c['name']}"
                    c["id"] = q
                    self.classes[q] = c
                    lst = self.by_name.setdefault(c["name"], [])
                    if q not in lst:
                        lst.append(q)
        # pass 3: containment relationships (in mims and interMim sections)
        for _, root in roots:
            for rel in root.iter("relationship"):
                cont = rel.find("containment")
                if cont is None:
                    continue
                p = cont.find("parent/hasClass")
                ch = cont.find("child/hasClass")
                if p is None or ch is None:
                    continue
                pq = self.qualify(p.get("name"), _text(p, "mimName"))
                cq = self.qualify(ch.get("name"), _text(ch, "mimName"))
                if pq is None or cq is None:
                    log.debug("unresolved containment %s -> %s", p.get("name"), ch.get("name"))
                    continue
                card = cont.find("child/cardinality")
                cmin = _text(card, "min")
                cmax = _text(card, "max")
                exts = {e.get("name"): e.get("value") for e in cont.findall("domainExtension/extension")}
                can_create = not _flag(cont, "notCreatable") and exts.get("canCreate", "true") != "false"
                can_delete = not _flag(cont, "notDeleteable") and exts.get("canDelete", "true") != "false"
                lst = self.children.setdefault(pq, [])
                if any(x["class"] == cq for x in lst):
                    continue
                lst.append({
                    "class": cq,
                    "name": self.classes[cq]["name"],
                    "min": int(cmin) if cmin and cmin.isdigit() else 0,
                    "max": int(cmax) if cmax and cmax.isdigit() else None,
                    "canCreate": can_create,
                    "canDelete": can_delete,
                })
                self.parents.setdefault(cq, [])
                if pq not in self.parents[cq]:
                    self.parents[cq].append(pq)
        # drop parse-time helpers
        for d in self.derived.values():
            d.pop("_el", None)
        # system-created classes cannot be created/deleted by the operator
        for pname, lst in self.children.items():
            for rel in lst:
                c = self.classes.get(rel["class"])
                if c and c.get("systemCreated"):
                    rel["canCreate"] = False
                    rel["canDelete"] = False
        top = self.mims.get("ComTop") or {}
        self.version = "+".join(sorted(f"{m['name']}:{m['version']}.{m['release']}.{m['correction']}"
                                       for m in self.mims.values()))
        self.version = hashlib.sha1(self.version.encode()).hexdigest()[:12]
        self.loaded_at = time.time()
        log.info("MOM parsed: %d mims, %d classes, %d enums, %d structs (ComTop %s)",
                 len(self.mims), len(self.classes), len(self.enums), len(self.structs), top.get("version"))

    def _parse_mim_header(self, mim) -> None:
        name = mim.get("name")
        info = {
            "name": name,
            "namespace": mim.get("namespace") or f"urn:com:ericsson:ecim:{name}",
            "prefix": mim.get("namespacePrefix"),
            "version": mim.get("version"),
            "release": mim.get("release"),
            "correction": mim.get("correction"),
            "revision": mim.get("revision"),
            "docNo": mim.get("docNo"),
            "description": _text(mim, "description", ""),
        }
        self.mims[name] = info
        self.mim_alias[name] = name
        imp = mim.find("implements")
        if imp is not None and imp.get("name"):
            self.mim_alias.setdefault(imp.get("name"), name)
        for e in mim.findall("domainExtension/extension"):
            if e.get("name") == "ecimMomName" and e.get("value"):
                self.mim_alias.setdefault(e.get("value"), name)

    @staticmethod
    def _add_type(store: dict, mim: str, name: str, value: dict) -> None:
        store[f"{mim}:{name}"] = value
        store.setdefault(name, value)

    def lookup(self, store: dict, name: str, mim: str | None):
        if mim:
            real = self.mim_alias.get(mim, mim)
            v = store.get(f"{real}:{name}")
            if v is not None:
                return v
        return store.get(name)

    def _parse_enum(self, el, mim: str) -> dict:
        members = []
        for m in el.findall("enumMember"):
            members.append({
                "name": m.get("name"),
                "value": _text(m, "value"),
                "description": _text(m, "description", ""),
                "deprecated": _flag(m, "deprecated"),
                **{k: v for k, v in (("preliminary", _flag(m, "preliminary")), ("obsolete", _flag(m, "obsolete")),
                                     ("statusInformation", _text(m, "statusInformation")),
                                     ("specification", _text(m, "specification"))) if v},
            })
        return {"name": el.get("name"), "mim": mim, "description": _text(el, "description", ""), "members": members}

    def _parse_struct(self, el, mim: str) -> dict:
        members = []
        for m in el.findall("structMember"):
            t = self._parse_type(m, mim)
            members.append({
                "name": m.get("name"),
                "description": _text(m, "description", ""),
                "type": t,
                "mandatory": _flag(m, "mandatory"),
                "isNillable": _flag(m, "isNillable"),
                "key": any(e.get("name") == "isKey" and e.get("value") == "true"
                           for e in m.findall("domainExtension/extension")),
            })
        return {"name": el.get("name"), "mim": mim, "description": _text(el, "description", ""), "members": members}

    def _parse_derived(self, el, mim: str) -> dict:
        base = el.find("baseType")
        t = self._parse_type_el(base[0] if base is not None and len(base) else None, mim) if base is not None else {"kind": "string"}
        d = {"name": el.get("name"), "mim": mim, "description": _text(el, "description", ""), "base": t,
             "validValues": _text(el, "validValues")}
        pr = [r for r in _rules(el) if r.get("pattern")]
        if pr:
            d["validValues"] = d["validValues"] or pr[0]["pattern"]
            if pr[0]["text"] and not pr[0]["text"].startswith("Must match the pattern"):
                d["patternText"] = pr[0]["text"]
        return d

    def _parse_type(self, holder, mim: str) -> dict:
        """holder contains a <dataType> or is a structMember with the type inline."""
        dt = holder.find("dataType")
        if dt is not None and len(dt):
            return self._parse_type_el(dt[0], mim)
        # structMember: type element directly as child
        for ch in holder:
            if ch.tag in INT_TYPES or ch.tag in FLOAT_TYPES or ch.tag in (
                    "string", "boolean", "enumRef", "structRef", "moRef", "derivedDataTypeRef", "sequence"):
                return self._parse_type_el(ch, mim)
        return {"kind": "string"}

    def _parse_type_el(self, t, mim: str) -> dict:
        if t is None:
            return {"kind": "void"}
        tag = t.tag
        default = _text(t, "defaultValue")
        out: dict[str, Any]
        if tag in INT_TYPES:
            out = {"kind": "int", "base": tag}
            rng = _ranges(t)
            if rng:
                out["ranges"] = rng
            unit = _text(t, "unit")
            if unit:
                out["unit"] = unit
        elif tag in FLOAT_TYPES:
            out = {"kind": "float", "base": tag}
            rng = _ranges(t)
            if rng:
                out["ranges"] = rng
        elif tag == "string":
            out = {"kind": "string"}
            ln = t.find("lengthRange")
            if ln is not None:
                out["length"] = [_num(_text(ln, "min")), _num(_text(ln, "max"))]
            st = t.find("stringLength")
            if st is not None:
                rngs = st.findall("subrange")
                if rngs:
                    out["length"] = [_num(_text(rngs[0], "min")), _num(_text(rngs[-1], "max"))]
        elif tag == "boolean":
            out = {"kind": "boolean"}
        elif tag == "enumRef":
            out = {"kind": "enum", "ref": t.get("name"), "mim": _text(t, "mimName") or mim}
        elif tag == "structRef":
            out = {"kind": "struct", "ref": t.get("name"), "mim": _text(t, "mimName") or mim}
        elif tag == "moRef":
            out = {"kind": "moRef", "ref": t.get("name"), "mim": _text(t, "mimName") or mim}
        elif tag == "derivedDataTypeRef":
            ref, rmim = t.get("name"), _text(t, "mimName") or mim
            d = self.lookup(self.derived, ref, rmim)
            if d is not None and "base" in d:
                out = dict(d["base"])
                out["derived"] = ref
                if d.get("validValues"):
                    out["pattern"] = d["validValues"]
                if d.get("patternText"):
                    out["patternText"] = d["patternText"]
                if d.get("description"):
                    out["typeDescription"] = d["description"]
            elif d is not None and "_el" in d:
                base = d["_el"].find("baseType")
                out = self._parse_type_el(base[0], d["mim"]) if base is not None and len(base) else {"kind": "string"}
                out["derived"] = ref
            else:
                out = {"kind": "string", "derived": ref}
            # EcimPassword / EcimEmpty special handling
            if ref == "EcimEmpty":
                out = {"kind": "empty"}
        elif tag == "sequence":
            inner = None
            for ch in t:
                if ch.tag not in ("minLength", "maxLength", "nonUnique", "ordered", "defaultValue"):
                    inner = ch
                    break
            out = {"kind": "sequence", "of": self._parse_type_el(inner, mim)}
            mn, mx = _text(t, "minLength"), _text(t, "maxLength")
            if mn is not None:
                out["minLength"] = _num(mn)
            if mx is not None:
                out["maxLength"] = _num(mx)
            if _flag(t, "ordered"):
                out["ordered"] = True
            if _flag(t, "nonUnique"):
                out["nonUnique"] = True
        elif tag == "void":
            out = {"kind": "void"}
        else:
            out = {"kind": "string", "raw": tag}
        if out.get("kind") == "struct" and out.get("ref") == "EcimPassword":
            out["kind"] = "password"
        if default is not None:
            out["default"] = default
        return out

    def _parse_class(self, el, mim: str) -> dict:
        attrs = []
        key = None
        for a in el.findall("attribute"):
            t = self._parse_type(a, mim)
            info = {
                "name": a.get("name"),
                "description": _text(a, "description", ""),
                "type": t,
                "readOnly": _flag(a, "readOnly"),
                "mandatory": _flag(a, "mandatory"),
                "restricted": _flag(a, "restricted"),
                "key": _flag(a, "key"),
                "isNillable": _flag(a, "isNillable"),
                "noNotification": _flag(a, "noNotification"),
                "deprecated": _flag(a, "deprecated"),
                "obsolete": _flag(a, "obsolete"),
                "statusInformation": _text(a, "statusInformation"),
                "dependencies": _text(a, "dependencies"),
                "disturbances": _text(a, "disturbances"),
                "takesEffect": _text(a, "takesEffect"),
                "precondition": _text(a, "precondition"),
                "sideEffects": _text(a, "sideEffects"),
                "specification": _text(a, "specification"),
                "preliminary": _flag(a, "preliminary"),
                "unit": t.get("unit"),
            }
            info = {k: v for k, v in info.items() if v not in (None, False, "")}
            info["name"] = a.get("name")
            info["type"] = t
            if info.get("key"):
                key = info["name"]
            attrs.append(info)
        actions = []
        for ac in el.findall("action"):
            params = []
            for p in ac.findall("parameter"):
                params.append({
                    "name": p.get("name"),
                    "description": _text(p, "description", ""),
                    "type": self._parse_type(p, mim),
                    "optional": _flag(p, "isNillable"),
                })
            rt = ac.find("returnType")
            ret = self._parse_type_el(rt[0], mim) if rt is not None and len(rt) else {"kind": "void"}
            actions.append({
                "name": ac.get("name"),
                "description": _text(ac, "description", ""),
                "params": params,
                "returns": ret,
                "disturbances": _text(ac, "disturbances"),
                "precondition": _text(ac, "precondition"),
                **{k: v for k, v in (("dependencies", _text(ac, "dependencies")), ("specification", _text(ac, "specification")),
                                     ("statusInformation", _text(ac, "statusInformation")), ("deprecated", _flag(ac, "deprecated")),
                                     ("preliminary", _flag(ac, "preliminary")),
                                     ("raises", [x.get("name") for x in ac.findall("raisesException") if x.get("name")])) if v},
            })
        if key is None:
            guess = el.get("name")[0].lower() + el.get("name")[1:] + "Id"
            if any(a["name"] == guess for a in attrs):
                key = guess
        return {
            "name": el.get("name"),
            "mim": mim,
            "description": _text(el, "description", ""),
            "systemCreated": _flag(el, "systemCreated"),
            "root": _flag(el, "root"),
            "deprecated": _flag(el, "deprecated"),
            "key": key,
            "attributes": attrs,
            "actions": actions,
            **{k: v for k, v in (("preliminary", _flag(el, "preliminary")), ("obsolete", _flag(el, "obsolete")),
                                 ("statusInformation", _text(el, "statusInformation")),
                                 ("specification", _text(el, "specification")), ("rules", _rules(el))) if v},
        }

    # ---------------------------------------------------------------- queries
    ROOT = "ComTop:ManagedElement"

    def qualify(self, name: str, mim: str | None = None) -> str | None:
        """Resolve a (simple class name, mim name/alias) pair to "Mim:Class"."""
        if not name:
            return None
        if ":" in name and name in self.classes:
            return name
        if mim:
            real = self.mim_alias.get(mim, mim)
            q = f"{real}:{name}"
            if q in self.classes:
                return q
        lst = self.by_name.get(name) or []
        return lst[0] if lst else None

    def cls(self, q: str | None) -> dict | None:
        if q is None:
            return None
        c = self.classes.get(q)
        if c is None and ":" not in q:
            qq = self.qualify(q)
            c = self.classes.get(qq) if qq else None
        return c

    def child_class(self, parent_q: str | None, simple: str) -> str | None:
        """The qualified class of a child RDN under a parent class."""
        if parent_q:
            for rel in self.children.get(parent_q, []):
                if rel["name"] == simple:
                    return rel["class"]
        return self.qualify(simple)

    def resolve_dn(self, rdns: list[tuple[str, str]]) -> list[str | None]:
        out: list[str | None] = []
        cur: str | None = None
        for i, (simple, _) in enumerate(rdns):
            if i == 0 and simple == "ManagedElement":
                cur = self.ROOT if self.ROOT in self.classes else self.qualify(simple)
            else:
                cur = self.child_class(cur, simple)
            out.append(cur)
        return out

    def namespace_of(self, q: str | None) -> str:
        c = self.cls(q)
        if not c:
            return ""
        m = self.mims.get(c["mim"])
        return m["namespace"] if m else ""

    def simple(self, q: str) -> str:
        return q.split(":", 1)[1] if ":" in q else q

    def key_of(self, q: str | None) -> str:
        c = self.cls(q)
        if c and c.get("key"):
            return c["key"]
        n = self.simple(q or "x")
        return n[0].lower() + n[1:] + "Id"

    def attr(self, q: str | None, attr: str) -> dict | None:
        c = self.cls(q)
        if not c:
            return None
        for a in c["attributes"]:
            if a["name"] == attr:
                return a
        return None

    def struct_def(self, t: dict) -> dict | None:
        return self.lookup(self.structs, t.get("ref"), t.get("mim"))

    def enum_def(self, t: dict) -> dict | None:
        return self.lookup(self.enums, t.get("ref"), t.get("mim"))

    def child_classes(self, q: str | None) -> list[dict]:
        return self.children.get(q, []) if q else []

    def to_json(self) -> dict:
        return {
            "version": self.version,
            "mims": self.mims,
            "mim_alias": self.mim_alias,
            "classes": self.classes,
            "by_name": self.by_name,
            "children": self.children,
            "parents": self.parents,
            "enums": {k: v for k, v in self.enums.items() if ":" in k},
            "structs": {k: v for k, v in self.structs.items() if ":" in k},
        }

    @classmethod
    def from_json(cls, data: dict) -> "MomModel":
        m = cls()
        m.version = data["version"]
        m.mims = data["mims"]
        for name in m.mims:
            m.mim_alias[name] = name
        for k, v in (data.get("mim_alias") or {}).items():
            m.mim_alias[k] = v
        m.classes = data["classes"]
        m.by_name = data["by_name"]
        m.children = data["children"]
        m.parents = data["parents"]
        for k, v in data["enums"].items():
            m.enums[k] = v
            m.enums.setdefault(k.split(":", 1)[1], v)
        for k, v in data["structs"].items():
            m.structs[k] = v
            m.structs.setdefault(k.split(":", 1)[1], v)
        m.loaded_at = time.time()
        return m


def _num(s):
    """A range/length bound. Unbounded markers ('*', 'unbounded', ...) mean an open bound (None)."""
    if s is None:
        return None
    s = s.strip()
    if s == "" or s in ("*", "unbounded", "inf", "infinity", "MAX", "max"):
        return None
    try:
        if re.fullmatch(r"-?\d+", s):
            return int(s)
        return float(s)
    except ValueError:
        return s


class MomManager:
    """Fetches (once per node software version) and caches the MOM."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.model: MomModel | None = None
        self.lock = threading.Lock()
        self.status = "not loaded"
        self.error: str | None = None
        self.files: list[dict] = []

    def _cache_dir(self, host: str) -> Path:
        d = self.data_dir / "mom" / re.sub(r"[^A-Za-z0-9_.-]", "_", host)
        d.mkdir(parents=True, exist_ok=True)
        return d

    def download(self, host: str, port: int, user: str, password: str) -> Path:
        d = self._cache_dir(host)
        xml_dir = d / "xml"
        xml_dir.mkdir(exist_ok=True)
        base = f"https://{host}:{port}" if port != 443 else f"https://{host}"
        self.status = "downloading model index"
        with httpx.Client(verify=_legacy_ssl_context(), timeout=60, auth=(user, password)) as cli:
            idx = cli.get(f"{base}/models/").text
            names = re.findall(r'href="/models/([^"]+\.xml)"', idx)
            listing = re.findall(r'href="/models/([^"]+\.xml)">.*?</A>\s+(\S+ \S+)\s+(\S+)\s+(.*)', idx)
            self.files = [{"name": n, "modified": m, "size": s, "info": i.strip()} for n, m, s, i in listing]
            if not names:
                raise RuntimeError("node did not return any MOM files under /models/")
            sig = hashlib.sha1(idx.encode()).hexdigest()[:12]
            marker = d / "index.sha"
            if marker.exists() and marker.read_text() == sig and all((xml_dir / n).exists() for n in names):
                self.status = "model files up to date"
                return d
            for i, n in enumerate(names, 1):
                self.status = f"downloading model {i}/{len(names)}: {n}"
                r = cli.get(f"{base}/models/{n}")
                r.raise_for_status()
                (xml_dir / n).write_bytes(r.content)
            marker.write_text(sig)
            (d / "files.json").write_text(json.dumps(self.files))
        return d

    def load(self, host: str, port: int, user: str, password: str, force: bool = False) -> MomModel:
        with self.lock:
            try:
                d = self._cache_dir(host)
                try:
                    self.download(host, port, user, password)
                except Exception as e:
                    if not any((d / "xml").glob("*.xml")):
                        raise
                    log.warning("MOM download failed, using cache: %s", e)
                if (d / "files.json").exists():
                    self.files = json.loads((d / "files.json").read_text())
                sig = (d / "index.sha").read_text() if (d / "index.sha").exists() else "x"
                cache = d / f"model-{sig}-p{PARSER_VERSION}.json.gz"
                for old in d.glob("model-*.json.gz"):
                    if old != cache:
                        old.unlink(missing_ok=True)
                if cache.exists() and not force:
                    self.status = "loading cached model"
                    data = json.loads(gzip.decompress(cache.read_bytes()))
                    self.model = MomModel.from_json(data)
                else:
                    self.status = "parsing model"
                    m = MomModel()
                    m.parse_dir(d / "xml")
                    data = m.to_json()
                    cache.write_bytes(gzip.compress(json.dumps(data).encode()))
                    self.model = m
                self.status = "ready"
                self.error = None
                return self.model
            except Exception as e:
                self.status = "error"
                self.error = str(e)
                raise


if __name__ == "__main__":  # quick manual test: python -m app.mom <dir>
    import sys
    logging.basicConfig(level=logging.INFO)
    mm = MomModel()
    mm.parse_dir(Path(sys.argv[1]))
    print(json.dumps(mm.cls("EUtranCellFDD")["attributes"][:3], indent=1)[:1500])
    print(mm.child_classes(mm.ROOT))
    print(len(json.dumps(mm.to_json())))
