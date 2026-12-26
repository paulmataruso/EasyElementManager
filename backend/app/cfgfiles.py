"""Configuration files: import Ericsson NETCONF integration scripts and 3GPP Bulk CM files into the changeset, and
export parts of the live configuration in the same formats.

Imports never touch the node: a file is parsed, checked against the node's model and compared with the live config,
site values can be substituted, and the result is staged into the changeset for the usual review and commit.

Formats read:
  * NETCONF session scripts as Ericsson's integration tools write them: a <hello>, then <rpc><edit-config>…<config>
    blocks separated by ]]>]]>, ECIM namespaces optional, optional operation attributes, and a <close-session>
  * a plain <config> (or <ManagedElement>) document
  * 3GPP Bulk CM (configData / SubNetwork / MeContext / ManagedElement / VsDataContainer with vsDataType and es:
    attributes, modifier create / update / delete)
  * a .zip of these; when it holds a NodeInfo.xml its artifacts are taken in Ericsson's order (siteBasic,
    siteEquipment, optionalFeature, nodeConfiguration, remoteNodeConfiguration)

Safety: XML is parsed without DTDs, entities or network access, sizes are bounded (upload, zip members, uncompressed
total, member count), zip members with unsafe paths refuse the archive, nothing from a file is ever executed
(actions in a file are listed, not run), and nothing is written to disk: an import is held in memory for a while.
"""
from __future__ import annotations

import csv
import io
import json
import logging
import re
import secrets as _secrets
import stat
import threading
import time
import zipfile
from dataclasses import dataclass, field
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from lxml import etree
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from .devices import device_ctx
from .netconf import NC_NS, NetconfError, join_dn, localname, normalize_dn, split_dn

log = logging.getLogger("cfgfiles")

router = APIRouter(prefix="/api/cfgfiles", dependencies=[Depends(device_ctx)])

# ---------------------------------------------------------------------------------------------------------- limits
MAX_UPLOAD = 16 * 1024 * 1024        # one uploaded file (XML or zip)
MAX_ZIP_FILES = 200                  # members of a zip
MAX_ZIP_TOTAL = 48 * 1024 * 1024     # uncompressed total of a zip's members
MAX_MEMBER = 16 * 1024 * 1024        # one zip member, uncompressed
MAX_RATIO = 200                      # uncompressed / compressed size of one member (zip bombs)
MAX_MOS = 40000                      # MO elements in one import
MAX_EXPORT = 25000                   # MOs in one export
MAX_SESSIONS = 5                     # imports kept in memory per device
SESSION_TTL = 2 * 3600

ROLE_ORDER = ("siteBasic", "siteEquipment", "optionalFeature", "nodeConfiguration", "remoteNodeConfiguration")
SECRET_NAME = re.compile(r"pass(word|wd|phrase)|secret|community", re.I)
VAR_RX = re.compile(r"%([A-Za-z_][A-Za-z0-9_.-]*)%")
IP_RX = re.compile(r"^(\d{1,3}(?:\.\d{1,3}){3})(/\d{1,2})?$|^([0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7})(/\d{1,3})?$")
MASK = "********"


class Refused(ValueError):
    """A file (or the whole upload) that is not imported, with the reason."""


# ------------------------------------------------------------------------------------------------------ safe XML
_DTD = re.compile(rb"<!\s*(DOCTYPE|ENTITY)", re.I)


def _parser():
    return etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False, load_dtd=False,
                           dtd_validation=False, attribute_defaults=False, remove_pis=True, collect_ids=False)


def _utf8(data: bytes) -> bytes:
    if data.startswith(b"\xef\xbb\xbf"):
        return data[3:]
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        try:
            txt = data.decode("utf-16")
        except UnicodeDecodeError:
            raise Refused("the file claims UTF-16 but does not decode as such")
        txt = re.sub(r"^(\s*<\?xml[^>]*?)\s+encoding\s*=\s*[\"'][^\"']*[\"']", r"\1", txt)
        return txt.encode("utf-8")
    return data


def parse_xml(data: bytes, what: str):
    """Parse one XML document: no DTD, no entities, no network, no huge trees."""
    if _DTD.search(data):
        raise Refused(f"{what}: has a DOCTYPE or ENTITY declaration. Configuration files never need one, so the "
                      "file is refused (entities could expand without bound or pull in other files).")
    try:
        root = etree.fromstring(data.strip(), _parser())
    except etree.XMLSyntaxError as e:
        line = f" at line {e.lineno}" if getattr(e, "lineno", None) else ""
        raise Refused(f"{what}: not well-formed XML{line}: {e.msg if hasattr(e, 'msg') else e}")
    except ValueError as e:
        raise Refused(f"{what}: cannot be read as XML: {e}")
    if root.getroottree().docinfo.internalDTD is not None:
        raise Refused(f"{what}: has a DTD; refused")
    return root


def _els(el):
    return [c for c in el if isinstance(c.tag, str)]


def _child(el, name: str):
    return next((c for c in el if isinstance(c.tag, str) and localname(c) == name), None)


def _raw(el):
    """An attribute element as raw text, or {member: [raw, …]} when it has element children (structs)."""
    kids = _els(el)
    if not kids:
        return (el.text or "").strip()
    d: dict[str, list] = {}
    for c in kids:
        d.setdefault(localname(c), []).append(_raw(c))
    return d


def _op_attr(el) -> str | None:
    v = el.get(f"{{{NC_NS}}}operation") or el.get("operation")
    return v.strip().lower() if v else None


def _nat(s: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


# ------------------------------------------------------------------------------------------------------ data model
@dataclass
class Entry:
    """One MO element of a file, in file order, before substitution and typing."""
    file: str
    section: int
    op: str                           # merge | create | delete | remove | replace | none | update
    rdns: list                        # [(Class, id)] as written (ids may still hold %placeholders%)
    qs: list                          # qualified class of each RDN
    attrs: dict                       # name -> [raw, …]
    unset: list                       # attributes given operation="delete"/"remove"
    line: int | None
    problems: list = field(default_factory=list)   # [(level, text)]
    bad: bool = False                 # cannot be placed in the model: never staged


@dataclass
class CfgFile:
    name: str
    kind: str                         # netconf | config | bulkcm | nodeinfo | siteinstall | licence | ciq | other
    size: int
    status: str = "imported"          # imported | info | skipped | refused
    note: str = ""
    role: str | None = None           # NodeInfo artifact role
    site: str | None = None           # folder of the NodeInfo.xml this file belongs to
    order: int = 0
    sections: list = field(default_factory=list)   # [{"name", "kind", "line", "note"?}]
    entries: list = field(default_factory=list)
    info: dict | None = None
    problems: list = field(default_factory=list)   # [(level, text)]
    vars: dict = field(default_factory=dict)       # placeholder -> description (Substitution comments)
    me_names: list = field(default_factory=list)   # node names the file is written for (Bulk CM MeContext / ME ids)


@dataclass
class Import:
    id: str
    did: str
    t: float
    name: str
    size: int
    kind: str
    files: list
    sites: list                       # [{"id": folder, "name": node name}]
    ciq: dict                         # var -> value (from a CIQ sheet in the archive)


def _ready(node) -> None:
    """The model and the MO index: imports are compared with the index, so wait for it after a start."""
    node.require()
    for _ in range(60):
        if node.index.mos:
            return
        time.sleep(0.5)
    raise NetconfError(f"the MO index is not loaded yet ({node.index_status}); try again in a minute")


class Ctx:
    """What parsing and analysis need from the node: the model, the index, the node's name."""

    def __init__(self, node):
        _ready(node)
        self.node = node
        self.mom = node.mom
        self.codec = node.codec
        with node.index.lock:
            self.mos: dict[str, dict] = dict(node.index.mos)
        self.name = getattr(getattr(node.settings, "node", None), "name", None) or "node"
        self.count = 0

    def child_q(self, pq: str | None, simple: str) -> str | None:
        """The class of a child RDN, strictly from the parent's containment (no guessing)."""
        if pq is None:
            return self.mom.ROOT if simple == "ManagedElement" else None
        return next((r["class"] for r in self.mom.child_classes(pq) if r["name"] == simple), None)

    def rel(self, pq: str | None, q: str) -> dict | None:
        return next((r for r in self.mom.child_classes(pq) if r["class"] == q), None) if pq else None

    def simple(self, q: str | None) -> str:
        return self.mom.simple(q) if q else "?"

    def tick(self, what: str) -> None:
        self.count += 1
        if self.count > MAX_MOS:
            raise Refused(f"{what}: more than {MAX_MOS} MOs in one import; split the files")


# ================================================================================================ parsing: NETCONF
def parse_netconf(f: CfgFile, data: bytes, ctx: Ctx) -> None:
    """A NETCONF session script: messages separated by ]]>]]>; only edit-config content is imported."""
    pos, n = 0, 0
    for chunk in data.split(b"]]>]]>"):
        start = pos
        pos += len(chunk) + 6
        body = chunk.strip()
        if not body:
            continue
        lead = len(chunk) - len(chunk.lstrip())
        line0 = data.count(b"\n", 0, start + lead) + 1
        root = parse_xml(body, f"{f.name}, message at line {line0}")
        _vars_of(f, body)
        n += 1
        ln = localname(root)
        if ln == "hello":
            f.sections.append({"name": "hello", "kind": "hello", "line": line0})
            continue
        if ln == "config" or ln == "ManagedElement":
            _config_section(f, root, f"config #{n}", "merge", line0, ctx)
            continue
        if ln != "rpc":
            f.sections.append({"name": f"<{ln}>", "kind": "other", "line": line0,
                               "note": f"<{ln}> is not a NETCONF message: skipped"})
            continue
        mid = (root.get("message-id") or "").strip() or f"rpc #{n}"
        for op_el in _els(root):
            on = localname(op_el)
            if on == "edit-config":
                target = _child(op_el, "target")
                tname = localname(_els(target)[0]) if target is not None and _els(target) else "running"
                dop_el = _child(op_el, "default-operation")
                dop = (dop_el.text or "merge").strip().lower() if dop_el is not None else "merge"
                cfg = _child(op_el, "config")
                if cfg is None:
                    f.sections.append({"name": mid, "kind": "other", "line": line0,
                                       "note": "edit-config without <config> (url sources are not read): skipped"})
                    continue
                sec = _config_section(f, cfg, mid, dop, line0, ctx)
                if tname != "running":
                    f.sections[sec]["note"] = f"target <{tname}>: imported into the running configuration"
            elif on == "close-session":
                f.sections.append({"name": mid, "kind": "close-session", "line": line0})
            elif on in ("get", "get-config"):
                f.sections.append({"name": mid, "kind": "read", "line": line0, "note": f"<{on}> reads only: skipped"})
            elif on == "action":
                f.sections.append({"name": mid, "kind": "action", "line": line0,
                                   "note": f"Action not run: {_describe_action(op_el, ctx)}. Actions in a file are "
                                           "never run from here; run them from the MO after committing."})
            else:
                f.sections.append({"name": mid, "kind": "other", "line": line0,
                                   "note": f"<{on}> is not imported (only edit-config content is)"})


def _describe_action(el, ctx: Ctx) -> str:
    data = _child(el, "data")
    cur, rdns, q = (_els(data)[0] if data is not None and _els(data) else None), [], None
    while cur is not None:
        name = localname(cur)
        q = ctx.child_q(q, name) if rdns else ctx.mom.ROOT
        key = ctx.mom.key_of(q) if q else name[:1].lower() + name[1:] + "Id"
        k = _child(cur, key)
        rdns.append((name, (k.text or "").strip() if k is not None else "?"))
        nxt = next((c for c in _els(cur) if localname(c)[:1].isupper()), None)
        if nxt is None:
            act = next((localname(c) for c in _els(cur) if localname(c) != key), "?")
            return f"{act} on {join_dn(rdns)}"
        cur = nxt
    return "an action"


def _config_section(f: CfgFile, cfg, name: str, dop: str, line0: int, ctx: Ctx) -> int:
    f.sections.append({"name": name, "kind": "edit-config", "line": line0})
    sec = len(f.sections) - 1
    inh = {"merge": "merge", "replace": "replace", "none": "none"}.get(dop)
    if inh is None:
        f.sections[sec]["note"] = f"default-operation '{dop}' is not NETCONF: read as merge"
        inh = "merge"
    elif dop == "none":
        f.sections[sec]["note"] = "default-operation none: MOs without an operation attribute only lead the way"
    mes = [cfg] if localname(cfg) == "ManagedElement" else _els(cfg)
    for me in mes:
        if localname(me) != "ManagedElement":
            f.problems.append(("warn", f"line {line0 + (me.sourceline or 1) - 1}: <{localname(me)}> at the top of a "
                                       "config is not a ManagedElement tree: skipped"))
            continue
        _walk_mo(f, sec, me, [], [], None, inh, line0, ctx)
    return sec


def _walk_mo(f: CfgFile, sec: int, el, prdns: list, pqs: list, pq: str | None, inh: str, line0: int, ctx: Ctx):
    name = localname(el)
    line = line0 + (el.sourceline or 1) - 1
    q = ctx.child_q(pq if prdns else None, name)
    ctx.tick(f.name)
    if q is None:
        known = ctx.mom.by_name.get(name)
        where = ctx.simple(pq) if pq else "the top"
        msg = (f"{name} cannot be contained in {where} in this node's model" if known
               else f"{name} is not a class in this node's model")
        guess = name[:1].lower() + name[1:] + "Id"
        k = _child(el, guess)
        f.entries.append(Entry(f.name, sec, "merge", prdns + [(name, (k.text or "?").strip() if k is not None else "?")],
                               pqs + [None], {}, [], line, [("error", msg + "; skipped with everything inside it")],
                               bad=True))
        return
    key = ctx.mom.key_of(q)
    kid = _child(el, key)
    if kid is None or not (kid.text or "").strip():
        f.problems.append(("error", f"line {line}: {name} without its key <{key}>: skipped with everything inside it"))
        return
    rdns = prdns + [(name, kid.text.strip())]
    qs = pqs + [q]
    opa = _op_attr(el)
    problems = []
    if opa and opa not in ("merge", "replace", "create", "delete", "remove"):
        problems.append(("error", f"operation=\"{opa}\" is not a NETCONF operation"))
        opa = None
    op = opa or ("create" if inh == "create" else inh if inh in ("replace", "none") else "merge")
    attrs: dict[str, list] = {}
    unset: list[str] = []
    kids = []
    for c in _els(el):
        if c is kid:
            continue
        n = localname(c)
        if n[:1].isupper():
            kids.append(c)
            continue
        if _op_attr(c) in ("delete", "remove"):
            unset.append(n)
            continue
        attrs.setdefault(n, []).append(_raw(c))
    e = Entry(f.name, sec, op, rdns, qs, attrs, unset, line, problems)
    f.entries.append(e)
    if op in ("delete", "remove"):
        if attrs or kids:
            e.problems.append(("info", "content inside a deleted MO is ignored"))
        return
    for c in kids:
        _walk_mo(f, sec, c, rdns, qs, q, op if op in ("create", "replace", "none") else "merge", line0, ctx)


# ================================================================================================ parsing: Bulk CM
def parse_bulkcm(f: CfgFile, root, ctx: Ctx) -> None:
    mes = []   # (MeContext id or None, ManagedElement element)

    def scan(el, mec: str | None):
        for c in _els(el):
            ln = localname(c)
            if ln == "ManagedElement":
                mes.append((mec, c))
            elif ln in ("SubNetwork", "MeContext", "configData"):
                scan(c, c.get("id") if ln == "MeContext" else mec)

    for cd in _els(root):
        if localname(cd) == "configData":
            scan(cd, None)
    if not mes:
        f.problems.append(("warn", "no ManagedElement in the file's configData"))
        return
    names = []
    for mec, me in mes:
        nm = mec or me.get("id") or "?"
        if nm not in names:
            names.append(nm)
    f.me_names = [n for n in names if n not in ("1", "?")]
    pick = next((i for i, (mec, me) in enumerate(mes) if ctx.name in (mec, me.get("id"))), 0)
    if len(names) > 1:
        chosen = mes[pick][0] or mes[pick][1].get("id")
        f.problems.append(("warn", f"the file is written for {len(names)} nodes ({', '.join(names)}): only {chosen} is "
                                   "imported onto this node"))
    for i, (mec, me) in enumerate(mes):
        if i != pick and (mec or me.get("id")) != (mes[pick][0] or mes[pick][1].get("id")):
            continue
        nm = mec or me.get("id") or "ManagedElement"
        f.sections.append({"name": f"ManagedElement {nm}", "kind": "edit-config", "line": me.sourceline})
        sec = len(f.sections) - 1
        rdns, qs = [("ManagedElement", "1")], [ctx.mom.ROOT]
        attrs = {}
        at = _child(me, "attributes")
        for c in _els(at) if at is not None else []:
            n = localname(c)
            if ctx.mom.attr(ctx.mom.ROOT, n) is not None:
                attrs.setdefault(n, []).append(_raw(c))
            else:
                f.problems.append(("info", f"line {c.sourceline}: ManagedElement attribute <{n}> (3GPP generic) has no "
                                           "counterpart in this node's model: skipped"))
        ctx.tick(f.name)
        f.entries.append(Entry(f.name, sec, (me.get("modifier") or "merge").lower(), rdns, qs, attrs, [],
                               me.sourceline))
        for c in _els(me):
            ln = localname(c)
            if ln == "VsDataContainer":
                _walk_vs(f, sec, c, rdns, qs, ctx)
            elif ln != "attributes":
                f.problems.append(("info", f"line {c.sourceline}: <{ln}> is a 3GPP standard class, which RadioNode "
                                           "does not use: skipped"))


def _walk_vs(f: CfgFile, sec: int, el, prdns: list, pqs: list, ctx: Ctx):
    line = el.sourceline
    cid = (el.get("id") or "").strip()
    mod = (el.get("modifier") or "").strip().lower() or None
    at = _child(el, "attributes")
    vt_el = _child(at, "vsDataType") if at is not None else None
    vtype = (vt_el.text or "").strip() if vt_el is not None else ""
    cls = vtype[6:] if vtype.startswith("vsData") else vtype
    ctx.tick(f.name)
    pq = pqs[-1]
    q = ctx.child_q(pq, cls) if cls else None
    if not cid or not cls or q is None:
        why = ("VsDataContainer without an id" if not cid else "VsDataContainer without a vsDataType" if not cls
               else f"{cls} cannot be contained in {ctx.simple(pq)} in this node's model" if ctx.mom.by_name.get(cls)
               else f"{cls} is not a class in this node's model")
        f.entries.append(Entry(f.name, sec, "merge", prdns + [(cls or "VsDataContainer", cid or "?")], pqs + [None],
                               {}, [], line, [("error", why + "; skipped with everything inside it")], bad=True))
        return
    rdns, qs = prdns + [(cls, cid)], pqs + [q]
    problems = []
    if mod and mod not in ("create", "update", "delete"):
        problems.append(("error", f"modifier=\"{mod}\" is not create, update or delete"))
        mod = None
    attrs: dict[str, list] = {}
    vals = _child(at, vtype) if at is not None else None
    for c in _els(vals) if vals is not None else []:
        attrs.setdefault(localname(c), []).append(_raw(c))
    e = Entry(f.name, sec, mod or "merge", rdns, qs, attrs, [], line, problems)
    f.entries.append(e)
    if mod == "delete":
        return
    for c in _els(el):
        if localname(c) == "VsDataContainer":
            _walk_vs(f, sec, c, rdns, qs, ctx)


# ============================================================================================ parsing: other files
def parse_nodeinfo(root) -> dict:
    t = lambda p: (root.findtext(p) or "").strip() or None   # noqa: E731
    users = []
    us = root.find("users")
    for u in _els(us) if us is not None else []:
        d = {"type": localname(u), "name": (u.findtext("name") or "").strip() or None}
        if u.find("password") is not None:
            d["password"] = MASK
        users.append(d)
    arts = []
    ae = root.find("artifacts")
    for a in _els(ae) if ae is not None else []:
        if localname(a) == "configurations":
            for c in _els(a):
                arts.append({"role": localname(c), "file": (c.text or "").strip()})
        else:
            arts.append({"role": localname(a), "file": (a.text or "").strip()})
    return {"name": t("name"), "software": t("nodeIdentifier"), "ipAddress": t("ipAddress"), "nodeType": t("nodeType"),
            "upgradePackage": t("autoIntegration/upgradePackageName"), "installLicense": t("license/installLicense"),
            "users": users, "artifacts": [a for a in arts if a["file"]]}


def parse_siteinstall(root) -> dict:
    out = {}
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        for k, v in el.attrib.items():
            if "}" in k or k in ("revision",):
                continue
            out[f"{localname(el)}.{k}"] = MASK if SECRET_NAME.search(k) else v
    return out


def _vars_of(f: CfgFile, data: bytes) -> None:
    """Descriptions of %placeholders% from Ericsson template comments (<!--Substitution variable="x" …-->)."""
    if b"Substitution" not in data:
        return
    for m in re.finditer(rb'Substitution\s+variable="([^"]{1,80})"([^>]{0,4000}?)-->', data):
        d = re.search(rb'description="([^"]*)"', m.group(2))
        f.vars.setdefault(m.group(1).decode(errors="replace"),
                          " ".join((d.group(1) if d else b"").decode(errors="replace").split())[:300])


def parse_ciq(data: bytes, site_names: list[str]) -> dict:
    """A CIQ sheet (semicolon-separated: Parameter;Area;Description;<node>…) -> {variable: value}."""
    try:
        txt = _utf8(data).decode("utf-8", errors="replace")
        rows = list(csv.reader(io.StringIO(txt), delimiter=";"))
    except Exception:
        return {}
    if not rows or not rows[0] or rows[0][0].strip().lower() != "parameter":
        return {}
    head = [h.strip() for h in rows[0]]
    cols = list(range(3, len(head)))
    col = next((i for i in cols if head[i] in site_names), cols[0] if cols else None)
    out = {}
    for r in rows[1:]:
        if col is not None and len(r) > col and r[0].strip() and r[col].strip():
            out[r[0].strip()] = r[col].strip()
    return out


# ======================================================================================================= reading
def read_upload(name: str, data: bytes, ctx: Ctx) -> Import:
    name = (name or "upload").replace("\\", "/").rsplit("/", 1)[-1][:200] or "upload"
    if not data:
        raise Refused("the file is empty")
    members: list[tuple[str, bytes]]
    if data[:4] == b"PK\x03\x04" or name.lower().endswith(".zip"):
        members = _read_zip(data)
        kind = "zip"
    else:
        members = [(name, data)]
        kind = "file"
    files: list[CfgFile] = []
    nodeinfos: dict[str, dict] = {}
    ciq_raw: list[bytes] = []
    for path, b in members:
        f = _read_member(path, b, ctx)
        files.append(f)
        if f.kind == "nodeinfo" and f.info:
            nodeinfos[path.rsplit("/", 1)[0] if "/" in path else ""] = f.info
        if f.kind == "ciq":
            ciq_raw.append(b)
    sites = [{"id": k, "name": v.get("name") or (k or "(top)")} for k, v in sorted(nodeinfos.items())]
    _order(files, nodeinfos)
    ciq = {}
    for b in ciq_raw:
        ciq.update(parse_ciq(b, [s["name"] for s in sites]))
    if kind == "file" and files[0].status == "refused":
        raise Refused(files[0].note)
    return Import(_secrets.token_hex(8), "", time.time(), name, len(data), kind, files, sites, ciq)


def _read_zip(data: bytes) -> list[tuple[str, bytes]]:
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
        infos = z.infolist()
    except (zipfile.BadZipFile, zipfile.LargeZipFile, ValueError) as e:
        raise Refused(f"not a readable zip archive ({e})")
    files = [i for i in infos if not i.is_dir()]
    if len(files) > MAX_ZIP_FILES:
        raise Refused(f"the archive holds {len(files)} files; at most {MAX_ZIP_FILES} are read")
    out, total = [], 0
    for i in files:
        n = i.filename
        parts = re.split(r"[\\/]+", n)
        if (n.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", n) or ".." in parts or "\x00" in n
                or any(p.startswith("~") for p in parts[:1])):
            raise Refused(f"the archive is refused: member '{n[:120]}' has an unsafe path (absolute or with ..)")
        mode = (i.external_attr >> 16) & 0o170000
        if mode and stat.S_ISLNK(mode):
            raise Refused(f"the archive is refused: member '{n[:120]}' is a symbolic link")
        if i.flag_bits & 0x1:
            raise Refused(f"the archive is refused: member '{n[:120]}' is encrypted")
        if i.file_size > MAX_MEMBER:
            raise Refused(f"the archive is refused: '{n[:120]}' is {i.file_size // 1048576} MiB unpacked "
                          f"(at most {MAX_MEMBER // 1048576} MiB per file)")
        if i.file_size > 1048576 and i.file_size > MAX_RATIO * max(1, i.compress_size):
            raise Refused(f"the archive is refused: '{n[:120]}' unpacks {i.file_size // max(1, i.compress_size)} times "
                          "its packed size (a zip bomb?)")
        total += i.file_size
        if total > MAX_ZIP_TOTAL:
            raise Refused(f"the archive is refused: more than {MAX_ZIP_TOTAL // 1048576} MiB unpacked in total")
        try:
            with z.open(i) as fh:
                b = fh.read(MAX_MEMBER + 1)
        except (zipfile.BadZipFile, NotImplementedError, RuntimeError, OSError, EOFError) as e:
            raise Refused(f"the archive is refused: cannot unpack '{n[:120]}' ({e})")
        if len(b) > MAX_MEMBER:
            raise Refused(f"the archive is refused: '{n[:120]}' unpacks larger than its header says")
        total += len(b) - i.file_size
        if total > MAX_ZIP_TOTAL:
            raise Refused(f"the archive is refused: more than {MAX_ZIP_TOTAL // 1048576} MiB unpacked in total")
        out.append(("/".join(p for p in parts if p not in ("", ".")), b))
    if not out:
        raise Refused("the archive is empty")
    return out


def _read_member(path: str, raw: bytes, ctx: Ctx) -> CfgFile:
    base = path.rsplit("/", 1)[-1]
    f = CfgFile(path, "other", len(raw))
    low = base.lower()
    if low.startswith(".") or "__macosx" in path.lower():
        f.status, f.note = "skipped", "hidden or system file"
        return f
    if raw[:4] == b"PK\x03\x04":
        f.status, f.note = "skipped", "a zip inside the zip is not opened"
        return f
    if low.endswith(".csv"):
        f.kind, f.status = "ciq", "info"
        f.note = "CIQ sheet: its values fill the placeholders under Site values"
        return f
    if low.endswith((".xsd", ".dtd", ".xsl", ".xslt", ".md", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".png",
                     ".jpg", ".gif", ".exe", ".sh", ".py", ".jar", ".bin", ".gz", ".tgz", ".tar")):
        f.status, f.note = "skipped", "not a configuration file"
        return f
    try:
        data = _utf8(raw)
        if b"]]>]]>" in data:
            f.kind = "netconf"
            parse_netconf(f, data, ctx)
            if not f.entries and not any(s["kind"] == "edit-config" for s in f.sections):
                f.status, f.note = "info", "no edit-config in this session"
            return f
        if not data.lstrip().startswith(b"<"):
            f.status, f.note = "skipped", "not XML"
            return f
        root = parse_xml(data, path)
        _vars_of(f, data)
        ln = localname(root)
        if ln in ("hello", "rpc"):
            f.kind = "netconf"
            parse_netconf(f, data, ctx)
        elif ln in ("config", "ManagedElement"):
            f.kind = "config"
            _config_section(f, root, "config", "merge", 1, ctx)
        elif ln == "bulkCmConfigDataFile":
            f.kind = "bulkcm"
            parse_bulkcm(f, root, ctx)
        elif ln == "nodeInfo":
            f.kind, f.status = "nodeinfo", "info"
            f.info = parse_nodeinfo(root)
            f.note = "integration facts; its artifact list sets the import order"
        elif ln == "RbsSiteInstallationFile":
            f.kind, f.status = "siteinstall", "info"
            f.info = parse_siteinstall(root)
            f.note = "used by the node at first start-up (OAM address); nothing to import"
        elif ln in ("licFile", "licenseFile"):
            f.kind, f.status = "licence", "info"
            f.note = "a licence key file: install it from the Licences page; nothing to import here"
        else:
            f.status, f.note = "skipped", f"<{ln}> is not a configuration format this page reads"
    except Refused as e:
        f.status, f.note, f.entries, f.sections = "refused", str(e), [], []
    return f


def _order(files: list[CfgFile], nodeinfos: dict[str, dict]) -> None:
    """NodeInfo artifact order when there is a NodeInfo.xml, else natural name order."""
    for f in files:
        folder = f.name.rsplit("/", 1)[0] if "/" in f.name else ""
        f.site = next((k for k in sorted(nodeinfos, key=len, reverse=True)
                       if k == "" or folder == k or folder.startswith(k + "/")), None)
    for site, info in nodeinfos.items():
        listed = {}
        for a in info.get("artifacts", []):
            p = (site + "/" if site else "") + a["file"]
            listed[p.lower()] = a["role"]
        for f in files:
            if f.site == site and f.name.lower() in listed:
                f.role = listed[f.name.lower()]
        have = {f.name.lower() for f in files}
        for p, role in listed.items():
            if p not in have:
                for f in files:
                    if f.kind == "nodeinfo" and f.site == site:
                        f.problems.append(("warn", f"{role} {p.rsplit('/', 1)[-1]} is listed but not in the archive"))
    for f in files:
        if f.role == "siteInstallation" and f.status == "imported":
            f.status = "info"
        if f.role == "remoteNodeConfiguration" and f.status == "imported":
            who = ", ".join(f.me_names) or "another node"
            f.note = (f"remoteNodeConfiguration: written for the node at the other end ({who}), usually the LTE "
                      "anchor of EN-DC. Its changes are not selected unless you pick them (this node may be that anchor).")
        if nodeinfos and f.site is not None and f.role is None and f.status == "imported":
            f.problems.append(("info", "not listed in NodeInfo.xml: its changes are not selected by default"))

    def key(f: CfgFile):
        rank = ROLE_ORDER.index(f.role) if f.role in ROLE_ORDER else (len(ROLE_ORDER) if f.role is None else -1)
        if f.kind == "nodeinfo":
            rank = -2
        return (f.site or "", rank, _nat(f.name))

    files.sort(key=key)
    for i, f in enumerate(files):
        f.order = i


# ================================================================================================== substitution
INT_SITE = {
    "gnbid": ({"gNBId", "gNodeBId"}, "gNodeB ID"),
    "enbid": ({"eNBId", "eNodeBId"}, "eNodeB ID"),
    "nrarfcn": ({"arfcnDL", "arfcnUL", "ssbFrequency", "arfcnValueNRDl"}, "NR-ARFCN"),
    "earfcn": ({"earfcndl", "earfcnul", "earfcn", "arfcnValueEUtranDl"}, "EARFCN"),
}
NR_ARFCN_CLASS_ATTR = {("GUtranSyncSignalFrequency", "arfcn")}
RDN_CLASSES = {"GNBDUFunction", "GNBCUCPFunction", "GNBCUUPFunction", "NRCellDU", "NRCellCU", "NRSectorCarrier",
               "ENodeBFunction", "EUtranCellFDD", "EUtranCellTDD", "SectorCarrier", "SectorEquipmentFunction",
               "FieldReplaceableUnit", "ExternalGNodeBFunction", "ExternalGNBCUCPFunction", "ExternalENodeBFunction",
               "ExternalNRCellCU", "ExternalGUtranCell", "ExternalEUtranCell", "ExternalEUtranCellFDD",
               "ExternalEUtranCellTDD", "TermPointToGNB", "TermPointToAmf", "TermPointToMme", "TermPointToENB",
               "SctpEndpoint", "SctpProfile", "Router", "NRFrequency", "GUtranSyncSignalFrequency"}


def _int_cat(cls: str, attr: str) -> str | None:
    if (cls, attr) in NR_ARFCN_CLASS_ATTR:
        return "nrarfcn"
    for k, (names, _) in INT_SITE.items():
        if attr in names:
            return k
    return None


def _plmn_key(mcc, mnc, mlen=None) -> str:
    """MCC-MNC with the digits the PLMN has: Lrat writes {mcc: 1, mnc: 1, mncLength: 2}, NR writes "001"/"01"."""
    mcc, mnc = str(mcc).strip(), str(mnc).strip()
    if mcc.isdigit():
        mcc = mcc.zfill(3)
    if mnc.isdigit():
        ml = str(mlen).strip() if mlen is not None else ""
        mnc = mnc.zfill(int(ml) if ml in ("2", "3") else max(2, len(mnc)))
    return f"{mcc}-{mnc}"


def _bounded(tok: str):
    return re.compile(r"(?<![0-9A-Za-z])" + re.escape(tok) + r"(?![0-9A-Za-z])")


def norm_ref(s: str) -> str | None:
    """A reference as written in a file (full 3GPP DN, Bulk CM vsData names, relative) -> ManagedElement=1,…"""
    s = (s or "").strip()
    if not s:
        return None
    i = s.find("ManagedElement=")
    if i < 0:
        if not re.match(r"^[A-Za-z][A-Za-z0-9_]*=", s):
            return None
        s = "ManagedElement=1," + s
    else:
        s = s[i:]
    try:
        rdns = split_dn(s)
    except ValueError:
        return None
    if not rdns:
        return None
    rdns = [("ManagedElement", "1")] + [(c[6:] if c.startswith("vsData") else c, v) for c, v in rdns[1:]]
    return join_dn(rdns)


class Subst:
    """Site values to replace across values and DNs: {kind: {old: new}} (CIQ-like)."""

    def __init__(self, subs: list[dict] | None):
        m: dict[str, dict[str, str]] = {}
        for s in subs or []:
            k, old, new = str(s.get("kind") or ""), str(s.get("old") or ""), str(s.get("new") if s.get("new") is not None else "")
            if not k or not old or not new.strip() or new == old:
                continue
            m.setdefault(k, {})[old] = new.strip()
        self.m = m
        self.vars = m.get("var", {})
        self.nodename = m.get("nodename", {})
        self.rdn = {normalize_dn(k): v for k, v in m.get("rdn", {}).items()}
        self.sector = {normalize_dn(k): normalize_dn(v) for k, v in m.get("sector", {}).items()}
        self.plmn = {_plmn_key(*(k.split("-", 1) + [""])[:2]): v for k, v in m.get("plmn", {}).items() if "-" in k}
        self.ip = m.get("ip", {})
        self.ints = {k: m.get(k, {}) for k in INT_SITE}
        # tokens replaced inside RDN ids: ids, frequencies and PLMNs written into names ("26280-1001", "639936-30")
        toks = []
        for k in ("gnbid", "enbid", "nrarfcn", "earfcn"):
            toks += [(o, n) for o, n in self.ints[k].items() if len(o) >= 3]
        for o, n in self.plmn.items():
            om, _, on = o.partition("-")
            nm, _, nn = n.partition("-")
            if om and on and nm and nn:
                toks.append((om + on, nm + nn))
        self.tokens = [(_bounded(o), n) for o, n in sorted(toks, key=lambda x: -len(x[0]))]
        self.empty = not m

    def text(self, s: str) -> str:
        if "%" in s and self.vars:
            s = VAR_RX.sub(lambda x: self.vars.get(x.group(1), x.group(0)), s)
        return s

    def rid(self, v: str) -> str:
        v = self.text(v)
        for o, n in self.nodename.items():
            v = v.replace(o, n)
        for rx, n in self.tokens:
            v = rx.sub(n, v)
        return v

    def dn(self, rdns: list) -> list:
        fixed = 0
        if self.sector:
            s = join_dn(rdns)
            for o, n in self.sector.items():
                if s == o or s.startswith(o + ","):
                    no = split_dn(n)
                    rdns = no + list(rdns[len(split_dn(o)):])
                    fixed = len(no)
                    break
        out = []
        for i, (c, v) in enumerate(rdns):
            if i < fixed:
                out.append((c, v))
                continue
            key = join_dn(rdns[: i + 1])
            out.append((c, self.rdn[key] if key in self.rdn else self.rid(v)))
        return out

    def ref(self, s: str) -> str:
        d = norm_ref(s)      # keys of the renames are DNs as written: substitute RDN by RDN
        if not d:
            return self.text(s)
        return join_dn(self.dn(split_dn(d)))


def _tval(ctx: Ctx, S: Subst, raw, t: dict, cls: str, attr: str):
    """Substitute site values in one raw value of a known type (structs member by member)."""
    kind = t.get("kind")
    if kind == "sequence":
        return _tval(ctx, S, raw, t.get("of") or {"kind": "string"}, cls, attr)
    if isinstance(raw, dict):
        sd = ctx.mom.struct_def(t) if kind == "struct" else None
        mt = {m["name"]: m["type"] for m in (sd or {}).get("members", [])}
        new = {k: [_tval(ctx, S, r, mt.get(k, {"kind": "string"}), cls, k) for r in rl] for k, rl in raw.items()}
        if S.plmn and "mcc" in new and "mnc" in new and new["mcc"] and new["mnc"] \
                and isinstance(new["mcc"][0], str) and isinstance(new["mnc"][0], str):
            key = _plmn_key(new["mcc"][0], new["mnc"][0], (new.get("mncLength") or [None])[0])
            if key in S.plmn:
                nm, _, nn = S.plmn[key].partition("-")
                if nm and nn:
                    new["mcc"], new["mnc"] = [nm], [nn]
                    if "mncLength" in new:
                        new["mncLength"] = [str(len(nn))]
        return new
    if kind == "moRef":
        return S.ref(raw)
    s = S.text(raw)
    if kind == "int":
        cat = _int_cat(cls, attr)
        if cat and s in S.ints.get(cat, {}):
            return S.ints[cat][s]
        return s
    if kind == "string":
        if S.ip and IP_RX.match(s):
            if s in S.ip:
                return _keep_prefix(s, S.ip[s])
            addr = s.split("/")[0]
            if addr in S.ip:
                return _keep_prefix(s, S.ip[addr])
        for o, n in S.nodename.items():
            s = s.replace(o, n)
    return s


def _keep_prefix(old: str, new: str) -> str:
    if "/" in old and "/" not in new:
        return new + "/" + old.split("/", 1)[1]
    return new


def substitute(ctx: Ctx, S: Subst, e: Entry) -> Entry:
    if S.empty or e.bad:
        return e
    cls = e.rdns[-1][0]
    q = e.qs[-1]
    attrs = {}
    for n, rl in e.attrs.items():
        a = ctx.mom.attr(q, n)
        t = (a or {}).get("type") or {"kind": "string"}
        attrs[n] = [_tval(ctx, S, r, t, cls, n) for r in rl]
    return Entry(e.file, e.section, e.op, S.dn(e.rdns), e.qs, attrs, e.unset, e.line, e.problems, e.bad)


# ======================================================================================================== typing
def _fmt_ranges(r) -> str:
    return ", ".join(f"{lo if lo is not None else '…'}..{hi if hi is not None else '…'}" for lo, hi in r)


def type_value(ctx: Ctx, raw, t: dict, where: str, probs: list):
    """Raw file text -> the value the node's model types it as (ints, enum names, DNs, structs, sequences)."""
    kind = t.get("kind")
    if kind == "struct":
        sd = ctx.mom.struct_def(t)
        members = {m["name"]: m for m in (sd or {}).get("members", [])}
        if raw == "":
            raw = {}
        if not isinstance(raw, dict):
            probs.append(("error", f"{where}: expected the members of {t.get('ref')}, the file has '{raw}'"))
            return None
        out = {}
        for mn, rl in raw.items():
            m = members.get(mn)
            if m is None:
                probs.append(("error", f"{where}: {t.get('ref')} has no member '{mn}'"))
                continue
            mt = m["type"]
            if mt.get("kind") == "sequence":
                out[mn] = [type_value(ctx, r, mt.get("of") or {"kind": "string"}, f"{where}.{mn}", probs) for r in rl]
            else:
                out[mn] = type_value(ctx, rl[-1], mt, f"{where}.{mn}", probs)
        for mn, m in members.items():
            out.setdefault(mn, [] if m["type"].get("kind") == "sequence" else None)
        return out
    if kind == "password":
        if isinstance(raw, dict):
            pw = (raw.get("password") or [""])[-1]
            return {"password": pw if isinstance(pw, str) else "", "cleartext": "cleartext" in raw}
        return {"password": raw, "cleartext": True}
    if kind == "empty":
        return True
    if isinstance(raw, dict):
        probs.append(("error", f"{where}: expected one value, the file has nested elements "
                               f"({', '.join(list(raw)[:4])})"))
        return None
    s = raw
    ph = VAR_RX.findall(s)
    if ph:
        probs.append(("error", f"{where}: placeholder %{ph[0]}% has no value (fill it in under Site values)"))
        return s
    if kind == "int":
        if not re.fullmatch(r"[+-]?\d+", s.strip()):
            probs.append(("error", f"{where}: '{s}' is not a whole number"))
            return s
        v = int(s)
        r = t.get("ranges")
        if r and not any((lo is None or v >= lo) and (hi is None or v <= hi) for lo, hi in r):
            probs.append(("error", f"{where}: {v} is outside the model's range {_fmt_ranges(r)}"))
        return v
    if kind == "float":
        try:
            return float(s)
        except ValueError:
            probs.append(("error", f"{where}: '{s}' is not a number"))
            return s
    if kind == "boolean":
        lv = s.strip().lower()
        if lv in ("true", "1"):
            return True
        if lv in ("false", "0"):
            return False
        probs.append(("error", f"{where}: '{s}' is not true or false"))
        return s
    if kind == "enum":
        ed = ctx.mom.enum_def(t)
        names = [m["name"] for m in (ed or {}).get("members", [])]
        if not names or s in names:
            return s
        low = {n.lower(): n for n in names}
        if s.lower() in low:
            return low[s.lower()]
        byval = {str(m.get("value")): m["name"] for m in (ed or {}).get("members", []) if m.get("value") is not None}
        if s in byval:
            probs.append(("info", f"{where}: given as its number {s}, read as {byval[s]}"))
            return byval[s]
        probs.append(("error", f"{where}: '{s}' is not one of {', '.join(names[:10])}{' …' if len(names) > 10 else ''}"))
        return s
    if kind == "moRef":
        if s == "":
            return None
        d = norm_ref(s)
        if d is None:
            probs.append(("error", f"{where}: '{s}' is not a DN"))
            return s
        return d
    if kind == "string":
        ln = t.get("length")
        if ln and isinstance(ln, list) and len(ln) == 2:
            lo, hi = ln
            if (lo is not None and len(s) < lo) or (hi is not None and len(s) > hi):
                probs.append(("error", f"{where}: {len(s)} characters, the model allows {lo}..{hi}"))
    return s


def _is_secret(ad: dict | None, name: str) -> bool:
    t = (ad or {}).get("type") or {}
    return t.get("kind") == "password" or (t.get("kind") in ("string", None) and bool(SECRET_NAME.search(name)))


def mask(ctx: Ctx, v, t: dict | None, name: str):
    """A value fit to show: passwords and secret-looking strings (also inside structs) are masked."""
    t = t or {}
    if v is None:
        return None
    if t.get("kind") == "password" or (isinstance(v, str) and SECRET_NAME.search(name) and v):
        return {"password": MASK, "cleartext": True} if t.get("kind") == "password" else MASK
    if isinstance(v, list):
        it = t.get("of") or {}
        return [mask(ctx, x, it, name) for x in v]
    if isinstance(v, dict):
        sd = ctx.mom.struct_def(t) if t.get("kind") == "struct" else None
        mt = {m["name"]: m["type"] for m in (sd or {}).get("members", [])}
        return {k: mask(ctx, x, mt.get(k), k) for k, x in v.items()}
    return v


def _norm(v):
    if isinstance(v, dict):
        return tuple(sorted((k, _norm(x)) for k, x in v.items() if x not in (None, [], "")))
    if isinstance(v, list):
        return tuple(_norm(x) for x in v)
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, str) and v.startswith("ManagedElement="):
        try:
            return normalize_dn(v)
        except ValueError:
            return v
    if v is None:
        return None
    return str(v)


def same_value(a, b) -> bool:
    if a in (None, []) and b in (None, []):
        return True
    return _norm(a) == _norm(b)


def _refs_in(ctx: Ctx, v, t: dict) -> list[str]:
    kind = t.get("kind")
    if v is None:
        return []
    if kind == "moRef":
        return [v] if isinstance(v, str) and v.startswith("ManagedElement=") else []
    if kind == "sequence" and isinstance(v, list):
        out = []
        for x in v:
            out += _refs_in(ctx, x, t.get("of") or {})
        return out
    if kind == "struct" and isinstance(v, dict):
        sd = ctx.mom.struct_def(t)
        mt = {m["name"]: m["type"] for m in (sd or {}).get("members", [])}
        out = []
        for k, x in v.items():
            out += _refs_in(ctx, x, mt.get(k) or {})
        return out
    return []


# ======================================================================================================== analysis
@dataclass
class Change:
    id: str
    dn: str
    q: str | None
    op: str                           # create | set | delete | refused
    file: str
    section: int
    line: int | None
    order: int
    attrs: dict = field(default_factory=dict)        # name -> typed value (unset: None)
    attr_probs: dict = field(default_factory=dict)   # name -> [(level, text)]
    dropped: dict = field(default_factory=dict)      # name -> reason (not imported)
    same: dict = field(default_factory=dict)         # name -> the file's value, equal to the node's
    problems: list = field(default_factory=list)
    also: list = field(default_factory=list)         # later places in the files that add to this change
    needs: list = field(default_factory=list)
    default_off: bool = False


def _files_of(imp: Import, site: str | None) -> list[CfgFile]:
    if imp.sites:
        ids = [s["id"] for s in imp.sites]
        site = site if site in ids else ids[0]
        return [f for f in imp.files if f.site in (site, None)]
    return list(imp.files)


def analyse(imp: Import, ctx: Ctx, subs: list[dict] | None, site: str | None) -> tuple[dict, list[Change]]:
    S = Subst(subs)
    files = _files_of(imp, site)
    fmap = {f.name: f for f in files}
    mos = ctx.mos
    changes: list[Change] = []
    by_dn: dict[str, Change] = {}          # latest create/set per DN
    deleted: list[str] = []
    created: dict[str, Change] = {}
    path_existing = 0
    noops: list[dict] = []

    def gone(dn: str) -> bool:
        return any(dn == d or dn.startswith(d + ",") for d in deleted)

    def exists(dn: str) -> bool:
        if dn in created:
            return True
        return dn in mos and not gone(dn)

    def new(e: Entry, dn: str, op: str) -> Change:
        c = Change(f"c{len(changes) + 1}", dn, e.qs[-1], op, e.file, e.section, e.line, len(changes))
        f = fmap.get(e.file)
        c.default_off = bool(f and (f.role == "remoteNodeConfiguration" or
                                    (f.site is not None and imp.sites and f.role is None)))
        changes.append(c)
        return c

    for f in files:
        if f.status != "imported":
            continue
        for e0 in f.entries:
            e = substitute(ctx, S, e0)
            dn = join_dn(e.rdns)
            if e.bad:
                c = new(e, dn, "refused")
                c.problems += e.problems
                continue
            q = e.qs[-1]
            cls = ctx.simple(q)
            probs = list(e.problems)
            typed, aprobs, dropped = {}, {}, {}
            for n, rl in e.attrs.items():
                ad = ctx.mom.attr(q, n)
                if ad is None:
                    aprobs[n] = [("error", f"{cls} has no attribute '{n}' in this node's model")]
                    typed[n] = rl[-1] if len(rl) == 1 else rl
                    continue
                if ad.get("key"):
                    if rl and isinstance(rl[-1], str) and S.rid(rl[-1]) != e.rdns[-1][1] and rl[-1] != e0.rdns[-1][1]:
                        probs.append(("warn", f"key attribute {n}='{rl[-1]}' differs from the id in the DN; the id is used"))
                    continue
                if ad.get("readOnly"):
                    dropped[n] = "read-only in the model: not imported"
                    continue
                p: list = []
                t = ad["type"]
                if t.get("kind") == "sequence":
                    it = t.get("of") or {"kind": "string"}
                    keep = [r for r in rl if not (r == "" and it.get("kind") not in ("string", "empty"))]
                    v = [type_value(ctx, r, it, f"{cls}.{n}", p) for r in keep]
                else:
                    if len(rl) > 1:
                        p.append(("warn", f"{cls}.{n} is given {len(rl)} times; the last one is used"))
                    v = type_value(ctx, rl[-1], t, f"{cls}.{n}", p)
                typed[n] = v
                if p:
                    aprobs[n] = p
            for n in e.unset:
                ad = ctx.mom.attr(q, n)
                if ad is None:
                    aprobs[n] = [("error", f"{cls} has no attribute '{n}' in this node's model")]
                elif ad.get("readOnly") or ad.get("key"):
                    dropped[n] = "read-only in the model: not imported"
                    continue
                elif ad.get("mandatory"):
                    aprobs[n] = [("error", f"{cls}.{n} is mandatory and cannot be removed")]
                typed[n] = None
            op = e.op
            if op in ("delete", "remove"):
                if exists(dn):
                    c = new(e, dn, "delete")
                    c.problems += probs
                    deleted.append(dn)
                    for k in [k for k in list(by_dn) if k == dn or k.startswith(dn + ",")]:
                        by_dn.pop(k)
                    for k in [k for k in list(created) if k == dn or k.startswith(dn + ",")]:
                        created.pop(k)
                        c.problems.append(("warn", f"{k} is created earlier in the import and deleted again here"))
                elif op == "remove":
                    noops.append({"dn": dn, "why": "operation remove on an MO the node does not have: nothing to do"})
                else:
                    c = new(e, dn, "delete")
                    c.problems += probs + [("error", "the node has no such MO, so it would refuse operation=\"delete\"")]
                continue
            cur = by_dn.get(dn)
            if op == "create" and exists(dn) and (cur is None or cur.op == "set"):
                c = new(e, dn, "create")
                c.attrs, c.attr_probs, c.dropped = typed, aprobs, dropped
                bulk = e.file in fmap and fmap[e.file].kind == "bulkcm"
                c.problems += probs + [("error", "already exists on the node: modifier=\"create\" is refused for an existing MO "
                                                 "(modifier=\"update\" would change it)" if bulk else
                                        "already exists on the node: the node refuses operation=\"create\" "
                                        "(without the operation attribute it would be updated)")]
                continue
            if op == "update" and cur is None and not exists(dn):
                c = new(e, dn, "set")
                c.attrs, c.attr_probs, c.dropped = typed, aprobs, dropped
                c.problems += probs + [("error", "modifier=\"update\" needs an existing MO; the node has none")]
                continue
            if op == "none" and cur is None and not exists(dn):
                c = new(e, dn, "set")
                c.problems += probs + [("error", "default-operation none: the MO must exist, and the node has none")]
                continue
            if cur is not None:
                if op == "create" and cur.op == "create":
                    cur.problems.append(("warn", f"created a second time at {e.file} line {e.line}: the values are merged"))
                cur.attrs.update(typed)
                for n, pl in aprobs.items():
                    cur.attr_probs[n] = pl
                for n in typed:
                    if n not in aprobs:
                        cur.attr_probs.pop(n, None)
                cur.dropped.update(dropped)
                cur.problems += [p for p in probs if p not in cur.problems]
                ref = f"{e.file} · {fmap[e.file].sections[e.section]['name'] if e.file in fmap and e.section < len(fmap[e.file].sections) else ''}"
                if ref not in cur.also and (e.file != cur.file or e.section != cur.section):
                    cur.also.append(ref)
                continue
            if exists(dn):
                if not typed and not aprobs and not dropped:
                    path_existing += 1
                    continue
                c = new(e, dn, "set")
            else:
                c = new(e, dn, "create")
                created[dn] = c
            c.attrs, c.attr_probs, c.dropped = typed, aprobs, dropped
            c.problems += probs
            if op == "replace":
                c.problems.append(("warn", "operation replace is imported as merge: attributes and children that are "
                                           "not in the file are kept"))
            by_dn[dn] = c
    _check(ctx, changes, created, deleted)
    _radio_checks(ctx, changes, created)
    return _report(imp, ctx, files, changes, S, path_existing, noops, site), changes


def _check(ctx: Ctx, changes: list[Change], created: dict[str, Change], deleted: list[str]) -> None:
    mos = ctx.mos

    def gone(dn):
        return any(dn == d or dn.startswith(d + ",") for d in deleted)

    def final_exists(dn):
        return dn in created or (dn in mos and not gone(dn))

    for c in changes:
        if c.op in ("refused", "delete"):
            continue
        q = c.q
        cls = ctx.mom.cls(q) or {}
        name = cls.get("name", "?")
        pdn = ",".join(f"{a}={b}" for a, b in split_dn(c.dn)[:-1])
        if c.op == "create":
            pq = ctx.codec.class_of(pdn) if pdn else None
            rel = ctx.rel(pq, q) if pq else None
            if cls.get("systemCreated") or (rel is not None and not rel.get("canCreate", True)):
                hint = (" The node has a FeatureState for every feature its licence key file holds: install the "
                        "licence that includes this feature first." if name == "FeatureState" else "")
                c.problems.append(("error", f"the node has no {split_dn(c.dn)[-1][0]}={split_dn(c.dn)[-1][1]}, and "
                                            f"{name} MOs are created by the node itself, not from a file.{hint}"))
            if pdn and pdn in created:
                c.needs.append(created[pdn].id)
            elif pdn and not final_exists(pdn):
                c.problems.append(("error", f"its parent {pdn} is neither on the node nor in the file"))
            for a in cls.get("attributes", []):
                if a.get("mandatory") and not a.get("key") and not a.get("readOnly") and "default" not in a["type"] \
                        and c.attrs.get(a["name"]) in (None, "", []):
                    c.problems.append(("error", f"mandatory attribute {a['name']} is missing"))
        else:
            live = (mos.get(c.dn) or {}).get("a") or {}
            for n in list(c.attrs):
                ad = ctx.mom.attr(q, n)
                if ad is None or n in c.attr_probs and any(lv == "error" for lv, _ in c.attr_probs[n]):
                    continue
                if n in live and same_value(c.attrs[n], live[n]):
                    c.dropped[n] = "same as on the node"
                    c.same[n] = c.attrs[n]
                    del c.attrs[n]
                    continue
                if ad.get("restricted"):
                    c.attr_probs.setdefault(n, []).append(
                        ("error", f"{name}.{n} is restricted: it can only be given when the MO is created "
                                  "(delete and re-create the MO to change it)"))
        for n, v in c.attrs.items():
            ad = ctx.mom.attr(q, n)
            if ad is None:
                continue
            for r in _refs_in(ctx, v, ad["type"]):
                if r in created:
                    if created[r].id != c.id and created[r].id not in c.needs:
                        c.needs.append(created[r].id)
                elif not final_exists(r):
                    why = "is deleted by the import" if r in mos else "is neither on the node nor in the file"
                    c.attr_probs.setdefault(n, []).append(("error", f"{name}.{n} points at {r}, which {why}"))
    # deletes: what still refers into a deleted subtree once the import is applied
    if deleted:
        refmap: dict[str, list[str]] = {}
        ref_attrs: dict[str, list] = {}
        edits = {c.dn: c for c in changes if c.op == "set"}
        for dn, m in mos.items():
            if gone(dn):
                continue
            q = m.get("q")
            if q not in ref_attrs:
                ref_attrs[q] = [(a["name"], a["type"]) for a in (ctx.mom.cls(q) or {}).get("attributes", [])
                                if '"moRef"' in json.dumps(a.get("type") or {}) and not a.get("readOnly")]
            for n, t in ref_attrs[q]:
                v = (m.get("a") or {}).get(n)
                ed = edits.get(dn)
                if ed is not None and n in ed.attrs:
                    v = ed.attrs[n]
                if v is None:
                    continue
                for r in _refs_in(ctx, v, t):
                    refmap.setdefault(r, []).append(f"{dn}.{n}")
        for c in changes:
            if c.op != "create":
                continue
            for n, v in c.attrs.items():
                ad = ctx.mom.attr(c.q, n)
                for r in _refs_in(ctx, v, (ad or {}).get("type") or {}):
                    refmap.setdefault(r, []).append(f"{c.dn}.{n}")
        for c in changes:
            if c.op != "delete":
                continue
            users = sorted({u for r, us in refmap.items() if r == c.dn or r.startswith(c.dn + ",") for u in us})
            if users:
                c.problems.append(("error", f"still referenced by {', '.join(users[:4])}{' …' if len(users) > 4 else ''}"
                                            ": the node refuses the delete"))


def _radio_checks(ctx: Ctx, changes: list[Change], created: dict[str, Change]) -> None:
    """NR carriers: the sector's radio must support the band of the NR-ARFCN (SectorEquipmentFunction.nRFqBands);
    the NR-ARFCN must sit on the band's raster; LTE on the same sector means the radio runs mixed mode."""
    from . import nr
    sectors = None
    for c in changes:
        if c.op not in ("create", "set") or ctx.simple(c.q) != "NRSectorCarrier":
            continue
        if not {"sectorEquipmentFunctionRef", "arfcnDL", "arfcnUL"} & set(c.attrs):
            continue
        live = (ctx.mos.get(c.dn) or {}).get("a") or {}
        sef = c.attrs.get("sectorEquipmentFunctionRef", live.get("sectorEquipmentFunctionRef"))
        dl = c.attrs.get("arfcnDL", live.get("arfcnDL"))
        ul = c.attrs.get("arfcnUL", live.get("arfcnUL"))
        where = "sectorEquipmentFunctionRef" if "sectorEquipmentFunctionRef" in c.attrs else None
        put = (c.attr_probs.setdefault(where, []).append if where else c.problems.append)
        bands = nr.bands_of_arfcn(dl) if isinstance(dl, int) else []
        if isinstance(dl, int) and "arfcnDL" in c.attrs:
            pr = nr.arfcn_problem(dl)
            if pr:
                c.attr_probs.setdefault("arfcnDL", []).append(("error", pr))
        if isinstance(ul, int) and "arfcnUL" in c.attrs and bands:
            pr = nr.arfcn_problem(ul, bands[0], uplink=nr.duplex(bands[0]) == "FDD")
            if pr:
                c.attr_probs.setdefault("arfcnUL", []).append(("warn", pr))
        if not isinstance(sef, str) or normalize_dn(sef) in created:
            continue
        if sectors is None:
            sectors = {x["dn"]: x for x in nr.nr_sectors(ctx.mos)}
        sx = sectors.get(normalize_dn(sef))
        if sx is None:
            continue
        name = sef.rsplit(",", 1)[-1]
        if not sx["nr_bands"]:
            put(("warn", f"{name}: {nr.sector_problem(sx)}"))
        elif bands and not set(bands) & {b["band"] for b in sx["nr_bands"]}:
            have = ", ".join(f"n{b['band']}" for b in sx["nr_bands"])
            put(("error", f"NR-ARFCN {dl} is in band {', '.join(f'n{b}' for b in bands)}, and the radio on {name} "
                          f"supports {have} ({nr.sector_label(sx)})"))
        if sx["users"]["lte"]:
            put(("warn", f"LTE already uses {name} ({', '.join(x.rsplit(',', 1)[-1] for x in sx['users']['lte'])}): "
                         "the radio runs LTE and NR together (mixed mode) and shares its power"))
        others = [x for x in sx["users"]["nr"] if x != c.dn]
        if others:
            put(("warn", f"{name} already carries NR ({', '.join(x.rsplit(',', 1)[-1] for x in others)})"))


def _blocked(c: Change) -> bool:
    return any(lv == "error" for lv, _ in c.problems) or any(lv == "error" for pl in c.attr_probs.values() for lv, _ in pl)


def _status(c: Change) -> str:
    if c.op == "refused":
        return "refused"
    if c.op == "set" and not c.attrs and not c.attr_probs:
        return "unchanged"
    return c.op


def _report(imp: Import, ctx: Ctx, files: list[CfgFile], changes: list[Change], S: Subst, path_existing: int,
            noops: list, site: str | None) -> dict:
    out_changes = []
    by_id = {c.id: c for c in changes}
    for c in changes:
        st = _status(c)
        live = (ctx.mos.get(c.dn) or {}).get("a") or {}
        attrs = []
        for n, v in c.attrs.items():
            ad = ctx.mom.attr(c.q, n)
            t = (ad or {}).get("type")
            pl = c.attr_probs.get(n, [])
            attrs.append({"name": n, "value": mask(ctx, v, t, n),
                          "live": mask(ctx, live.get(n), t, n) if c.op == "set" else None,
                          "state": "bad" if ad is None else "unset" if v is None else "new" if c.op == "create" else "changed",
                          "problems": [{"level": lv, "text": tx} for lv, tx in pl], "secret": _is_secret(ad, n)})
        for n, pl in c.attr_probs.items():
            if n not in c.attrs:
                attrs.append({"name": n, "value": None, "live": None, "state": "bad",
                              "problems": [{"level": lv, "text": tx} for lv, tx in pl]})
        for n, why in c.dropped.items():
            ad = ctx.mom.attr(c.q, n)
            t = (ad or {}).get("type")
            attrs.append({"name": n, "value": mask(ctx, c.same.get(n), t, n) if n in c.same else None,
                          "live": mask(ctx, live.get(n), t, n),
                          "state": "same" if n in c.same else "dropped", "note": why})
        blocked = _blocked(c)
        out_changes.append({
            "id": c.id, "op": c.op, "status": st, "dn": c.dn, "q": c.q, "class": ctx.simple(c.q) if c.q else split_dn(c.dn)[-1][0],
            "file": c.file, "section": c.section, "line": c.line, "also": c.also,
            "attrs": attrs, "problems": [{"level": lv, "text": tx} for lv, tx in c.problems],
            "needs": [n for n in c.needs if n in by_id], "blocked": blocked,
            "default": (not blocked) and st in ("create", "set", "delete") and not c.default_off,
        })
    fout = []
    for f in imp.files:
        if f not in files:
            continue
        mine = [x for x in out_changes if x["file"] == f.name]
        secs = []
        for i, s in enumerate(f.sections):
            sc = [x for x in mine if x["section"] == i]
            secs.append({**s, "index": i, "changes": [x["id"] for x in sc], "counts": _counts(sc)})
        fout.append({"name": f.name, "kind": f.kind, "size": f.size, "status": f.status, "note": f.note, "role": f.role,
                     "site": f.site, "info": f.info, "me_names": f.me_names,
                     "problems": [{"level": lv, "text": tx} for lv, tx in f.problems],
                     "sections": secs if f.status == "imported" else [],
                     "counts": _counts(mine)})
    counts = _counts(out_changes)
    counts["files"] = sum(1 for f in fout if f["status"] == "imported")
    counts["path"] = path_existing
    counts["noop"] = len(noops)
    return {
        "id": imp.id, "name": imp.name, "size": imp.size, "kind": imp.kind,
        "node": {"name": ctx.name, "simulation": ctx.node.sim is not None},
        "sites": imp.sites, "site": (site if site in [s["id"] for s in imp.sites] else imp.sites[0]["id"]) if imp.sites else None,
        "files": fout, "changes": out_changes, "counts": counts, "noops": noops[:200],
        "site_values": site_values(imp, ctx, files),
        "applied": [{"kind": k, "old": o, "new": n} for k, d in S.m.items() for o, n in d.items()],
    }


def _counts(xs: list[dict]) -> dict:
    out = {"create": 0, "set": 0, "delete": 0, "unchanged": 0, "refused": 0, "errors": 0, "warnings": 0, "total": len(xs)}
    for x in xs:
        out[x["status"]] = out.get(x["status"], 0) + 1
        if x["blocked"]:
            out["errors"] += 1
        elif any(p["level"] == "warn" for p in x["problems"]) or any(p["level"] == "warn" for a in x["attrs"]
                                                                       for p in a.get("problems", [])):
            out["warnings"] += 1
    return out


# =================================================================================================== site values
def _node_facts(ctx: Ctx) -> dict:
    mos = ctx.mos
    facts: dict[str, Any] = {"nodename": ctx.name}
    for dn, m in mos.items():
        last = dn.rsplit(",", 1)[-1]
        a = m.get("a") or {}
        if last.startswith("GNBCUCPFunction=") and isinstance(a.get("pLMNId"), dict):
            p = a["pLMNId"]
            facts.setdefault("plmn", f"{p.get('mcc')}-{p.get('mnc')}")
        if last.startswith("GNBDUFunction=") and a.get("gNBId") is not None:
            facts.setdefault("gnbid", str(a["gNBId"]))
        if last.startswith("ENodeBFunction=") and dn.count(",") == 1:
            if a.get("eNBId") is not None:
                facts.setdefault("enbid", str(a["eNBId"]))
            p = a.get("eNodeBPlmnId")
            if isinstance(p, dict) and p.get("mcc") is not None and "plmn" not in facts:
                mnc = str(p.get("mnc"))
                ln = p.get("mncLength")
                if isinstance(ln, int) and len(mnc) < ln:
                    mnc = mnc.zfill(ln)
                facts["plmn"] = f"{p.get('mcc')}-{mnc}"
    return facts


def site_values(imp: Import, ctx: Ctx, files: list[CfgFile]) -> list[dict]:
    """Site-specific values found in the files (before substitution), with this node's value where it is known."""
    facts = _node_facts(ctx)
    rows: dict[tuple, dict] = {}

    def add(kind: str, old: str, where: str, label: str | None = None):
        r = rows.setdefault((kind, old), {"kind": kind, "old": old, "label": label, "where": [], "count": 0})
        r["count"] += 1
        if where not in r["where"] and len(r["where"]) < 8:
            r["where"].append(where)

    def walk(raw, t: dict, cls: str, attr: str, dn: str):
        kind = t.get("kind")
        if kind == "sequence":
            return walk(raw, t.get("of") or {}, cls, attr, dn)
        if isinstance(raw, dict):
            sd = ctx.mom.struct_def(t) if kind == "struct" else None
            mt = {m["name"]: m["type"] for m in (sd or {}).get("members", [])}
            if "mcc" in raw and "mnc" in raw and raw["mcc"] and raw["mnc"] and isinstance(raw["mcc"][0], str) \
                    and isinstance(raw["mnc"][0], str):
                add("plmn", _plmn_key(raw["mcc"][0], raw["mnc"][0], (raw.get("mncLength") or [None])[0]),
                    f"{cls}.{attr}")
            for k, rl in raw.items():
                if k in ("mcc", "mnc", "mncLength"):
                    continue
                for r in rl:
                    walk(r, mt.get(k) or {}, cls, k, dn)
            return
        if not isinstance(raw, str) or not raw:
            return
        for v in VAR_RX.findall(raw):
            add("var", v, f"{cls}.{attr}")
        if kind == "moRef":
            d = norm_ref(raw)
            if d and ",SectorEquipmentFunction=" in d:
                add("sector", d, f"{cls}.{attr}")
            return
        if kind == "int":
            cat = _int_cat(cls, attr)
            if cat and re.fullmatch(r"\d+", raw):
                add(cat, raw, f"{cls}.{attr}")
            return
        if kind == "string" and IP_RX.match(raw) and raw.split("/")[0] not in ("0.0.0.0", "::"):
            add("ip", raw, f"{cls}.{attr}")

    rdn_rows = {}
    names = set()
    for f in files:
        if f.kind == "nodeinfo" and f.info and f.info.get("name"):
            names.add(f.info["name"])
        names.update(n for n in f.me_names if n)
        if f.status != "imported":
            continue
        for e in f.entries:
            if e.bad:
                continue
            q = e.qs[-1]
            cls = e.rdns[-1][0]
            dn = join_dn(e.rdns)
            for _, v in e.rdns:
                for x in VAR_RX.findall(v):
                    add("var", x, "DN")
            for n, rl in e.attrs.items():
                ad = ctx.mom.attr(q, n)
                if ad is None or ad.get("readOnly") or _is_secret(ad, n):
                    continue
                for r in rl:
                    walk(r, ad["type"], cls, n, dn)
            if cls in RDN_CLASSES and e.op not in ("delete", "remove") and dn not in ctx.mos and dn not in rdn_rows:
                rdn_rows[dn] = {"kind": "rdn", "old": dn, "label": f"{cls}={e.rdns[-1][1]}", "where": [], "count": 1}
    names = {n for n in names if n and n not in ("1", ctx.name) and not VAR_RX.search(n)}
    all_ids = [v for f in files if f.status == "imported" for e in f.entries for _, v in e.rdns]
    for n in sorted(names):
        rows[("nodename", n)] = {"kind": "nodename", "old": n, "label": None,
                                 "where": ["node name in NodeInfo / Bulk CM"], "count": sum(n in v for v in all_ids)}
    out = []
    order = {"var": 0, "nodename": 1, "plmn": 2, "gnbid": 3, "enbid": 4, "nrarfcn": 5, "earfcn": 6, "sector": 7, "ip": 8}
    sectors = []
    try:
        from .nr import nr_sectors, sector_label, sector_sub
        sectors = [{"value": s["dn"], "label": sector_label(s), "sub": sector_sub(s)} for s in nr_sectors(ctx.mos)]
    except Exception as e:  # pragma: no cover - optional helper
        log.debug("sector list: %s", e)
    ips = sorted({str((m.get("a") or {}).get("address")) for dn, m in ctx.mos.items()
                  if dn.rsplit(",", 1)[-1].startswith(("AddressIPv4=", "AddressIPv6=")) and (m.get("a") or {}).get("address")})
    descs = {}
    for f in files:
        descs.update(f.vars)
    for (kind, old), r in sorted(rows.items(), key=lambda kv: (order.get(kv[0][0], 9), _nat(kv[0][1]))):
        r = dict(r)
        if kind == "var":
            r["description"] = descs.get(old)
            if old in imp.ciq:
                r["suggest"] = imp.ciq[old]
                r["suggest_from"] = "CIQ sheet in the archive"
        elif kind in ("plmn", "gnbid", "enbid", "nodename") and facts.get(kind) and facts[kind] != old:
            r["suggest"] = facts[kind]
            r["suggest_from"] = "this node"
        if kind == "sector":
            r["options"] = sectors
            if old in ctx.mos:
                r["exists"] = True
        if kind == "ip":
            r["options"] = [{"value": x, "label": x} for x in ips[:40]]
        if kind in ("gnbid", "enbid", "nrarfcn", "earfcn") and len(old) >= 3:
            rx = _bounded(old)
            r["in_dns"] = sum(1 for v in all_ids if rx.search(v))
        out.append(r)
    out += sorted(rdn_rows.values(), key=lambda r: _nat(r["old"]))[:200]
    return out


# =================================================================================================== session store
_SESS: dict[str, Import] = {}
_LOCK = threading.Lock()


def _keep(imp: Import) -> None:
    now = time.time()
    with _LOCK:
        for k in [k for k, v in _SESS.items() if now - v.t > SESSION_TTL]:
            _SESS.pop(k, None)
        mine = sorted((v for v in _SESS.values() if v.did == imp.did), key=lambda v: v.t)
        for v in mine[: max(0, len(mine) - MAX_SESSIONS + 1)]:
            _SESS.pop(v.id, None)
        _SESS[imp.id] = imp


def _get(rt, iid: str) -> Import:
    with _LOCK:
        imp = _SESS.get(iid)
    if imp is None or imp.did != rt.id:
        raise KeyError("this import has expired (imports are kept in memory for two hours and lost on a restart): "
                       "upload the file again")
    imp.t = time.time()
    return imp


def _err(e: Exception, status: int = 400):
    return JSONResponse({"error": str(e)}, status_code=status)


def _guard(fn):
    import functools

    @functools.wraps(fn)
    def wrapper(*a, **kw):
        try:
            return fn(*a, **kw)
        except Refused as e:
            return _err(e, 422)
        except KeyError as e:
            return _err(Exception(e.args[0] if e.args else str(e)), 404)
        except (NetconfError, ValueError) as e:
            return _err(e, 400)
        except Exception as e:  # pragma: no cover
            log.exception("cfgfiles error")
            return _err(e, 500)
    return wrapper


# =================================================================================================== import API
@router.post("/import")
async def import_upload(request: Request, name: str = "upload.xml"):
    """The file is the raw request body (no multipart, so nothing is spooled to disk)."""
    too_big = Exception(f"the file is larger than {MAX_UPLOAD // 1048576} MiB, the most this page reads")
    buf = bytearray()
    seen = 0
    async for chunk in request.stream():
        seen += len(chunk)
        if seen <= MAX_UPLOAD:
            buf += chunk
        elif seen > 4 * MAX_UPLOAD:
            break                    # stop reading; the client sees the answer or a reset
        else:
            buf = bytearray()        # read on (and drop) so the client gets a clean answer, not a reset
    if seen > MAX_UPLOAD:
        return _err(too_big, 413)
    rt = request.state.rt
    return await run_in_threadpool(_import_sync, rt, name, bytes(buf))


@_guard
def _import_sync(rt, name: str, data: bytes):
    node = rt.node
    node.require()
    ctx = Ctx(node)
    imp = read_upload(name, data, ctx)
    imp.did = rt.id
    if not any(f.status == "imported" for f in imp.files):
        reasons = "; ".join(f"{f.name}: {f.note}" for f in imp.files if f.note)[:600]
        if all(f.status in ("refused", "skipped") for f in imp.files):
            raise Refused(f"nothing to import ({reasons})")
    _keep(imp)
    rep, _ = analyse(imp, ctx, None, None)
    return rep


class AnalyseBody(BaseModel):
    subs: list[dict] = []
    site: str | None = None


class StageBody(AnalyseBody):
    select: list[str] = []


@router.post("/import/{iid}/analyse")
@_guard
def import_analyse(request: Request, iid: str, body: AnalyseBody):
    rt = request.state.rt
    imp = _get(rt, iid)
    rep, _ = analyse(imp, Ctx(rt.node), body.subs, body.site)
    return rep


@router.post("/import/{iid}/stage")
@_guard
def import_stage(request: Request, iid: str, body: StageBody):
    """The selected changes, with their real values, in dependency order, for the changeset. Never commits."""
    rt = request.state.rt
    imp = _get(rt, iid)
    ctx = Ctx(rt.node)
    rep, changes = analyse(imp, ctx, body.subs, body.site)
    sel = set(body.select)
    by_id = {c.id: c for c in changes}
    pick = [c for c in changes if c.id in sel]
    errs = []
    for c in pick:
        if _blocked(c):
            errs.append(f"{c.dn}: has blocking problems")
        if _status(c) == "unchanged":
            continue
        for n in c.needs:
            if n not in sel and n in by_id:
                errs.append(f"{c.dn} needs {by_id[n].dn} ({by_id[n].op}), which is not selected")
    if errs:
        raise ValueError("cannot stage: " + "; ".join(errs[:8]) + (f" … ({len(errs)} in all)" if len(errs) > 8 else ""))
    fmap = {f.name: f for f in imp.files}
    out, gone = [], []
    for c in pick:
        st = _status(c)
        if st not in ("create", "set", "delete"):
            continue
        if c.op == "delete":
            if any(c.dn.startswith(g + ",") for g in gone):
                continue
            gone.append(c.dn)
        f = fmap.get(c.file)
        sec = f.sections[c.section]["name"] if f and c.section < len(f.sections) else ""
        ch = {"op": c.op, "dn": c.dn, "note": f"{c.file.rsplit('/', 1)[-1]} · {sec}"[:160]}
        if c.op != "delete":
            ch["attrs"] = dict(c.attrs)
        out.append(ch)
    return {"changes": out, "count": len(out), "file": imp.name}


@router.delete("/import/{iid}")
@_guard
def import_drop(request: Request, iid: str):
    with _LOCK:
        imp = _SESS.get(iid)
        if imp is not None and imp.did == request.state.rt.id:
            _SESS.pop(iid, None)
    return {"ok": True}


# =================================================================================================== export
PRESETS = {   # id -> (label, what it holds)
    "nr-site": ("NR site", "GNBDUFunction, GNBCUCPFunction, GNBCUUPFunction, the SctpEndpoints they use, and this "
                           "node's LTE side of EN-DC (GUtraNetwork)"),
    "lte-radio": ("LTE radio network", "ENodeBFunction with its cells, relations and neighbours"),
    "subtree": ("MO subtrees", "Any MOs you pick, each with everything below it"),
}


def _under(dn: str, root: str) -> bool:
    return dn == root or dn.startswith(root + ",")


def _top(mos: dict, cls: str) -> list[str]:
    return sorted(dn for dn in mos if dn.startswith("ManagedElement=1,") and dn.count(",") == 1
                  and dn.split(",")[1].split("=")[0] == cls)


def preset_roots(mos: dict, preset: str, dns: list[str], endc_rel: bool) -> list[str]:
    if preset == "nr-site":
        roots = _top(mos, "GNBDUFunction") + _top(mos, "GNBCUCPFunction") + _top(mos, "GNBCUUPFunction")
        for enb in _top(mos, "ENodeBFunction"):
            roots += sorted(dn for dn in mos if dn.startswith(enb + ",GUtraNetwork=") and dn.count(",") == 2)
            if endc_rel:
                roots += sorted(dn for dn in mos if dn.startswith(enb + ",") and dn.count(",") == 3
                                and dn.rsplit(",", 1)[-1].startswith("GUtranFreqRelation="))
        return roots
    if preset == "lte-radio":
        return _top(mos, "ENodeBFunction")
    out = []
    for d in dns:
        d = normalize_dn(d)
        if d not in mos:
            raise ValueError(f"{d} is not on the node")
        out.append(d)
    return out


def _sim_touched(node, root: str) -> bool:
    return node.sim is not None and any(_under(d, root) or _under(root, d) for d in node.sim)


def collect(node, ctx: Ctx, roots: list[str]) -> tuple[dict, list[str]]:
    """{dn: {"q", "a"}} of every MO in the roots' subtrees: read live (get-config), or from the simulated copy."""
    out: dict[str, dict] = {}
    notes = []
    for r in roots:
        if r in out:
            continue
        sub = None
        if not _sim_touched(node, r):
            try:
                top, _, _, q = node.codec.build_path(r)
                data = node.pool.get_config(top, timeout=600)
                el = node.codec.find_mo(data, r)
                if el is None:
                    raise NetconfError(f"{r} was not in the reply")
                sub = {d: {"q": qq, "a": node.codec.decode_mo(e, qq)["attributes"]}
                       for d, qq, e in node.codec.walk_mos(el, q, r)}
                notes.append(f"{r}: read live from the node")
            except NetconfError as e:
                notes.append(f"{r}: live read failed ({str(e)[:160]}); taken from the index of "
                             f"{time.strftime('%Y-%m-%d %H:%M', time.localtime(node.index.ts or 0))}")
        else:
            notes.append(f"{r}: from the simulated copy (simulation mode)")
        if sub is None:
            sub = {d: m for d, m in ctx.mos.items() if _under(d, r)}
        out.update(sub)
        if len(out) > MAX_EXPORT:
            raise ValueError(f"more than {MAX_EXPORT} MOs: pick a smaller part")
    return out, notes


def _empty_val(v) -> bool:
    if v is None or v == []:
        return True
    if isinstance(v, dict):
        return all(_empty_val(x) for x in v.values())
    return False


def _is_default(v, t: dict) -> bool:
    d = t.get("default")
    if d is None or isinstance(v, (dict, list)):
        return False
    if isinstance(v, bool):
        return d.lower() == ("true" if v else "false")
    return str(v) == d


def export_attrs(ctx: Ctx, q: str | None, a: dict, no_defaults: bool, stats: dict) -> dict:
    out = {}
    for ad in (ctx.mom.cls(q) or {}).get("attributes", []):
        n = ad["name"]
        if ad.get("key") or ad.get("readOnly") or n not in a:
            continue
        v = a[n]
        t = ad["type"]
        if _empty_val(v) or (t.get("kind") == "empty" and v in (False, None)):
            continue
        if _is_secret(ad, n):
            stats["secrets"] += 1
            continue
        if no_defaults and _is_default(v, t):
            stats["defaults"] += 1
            continue
        out[n] = v
    return out


def _order_mos(ctx: Ctx, items: dict[str, dict]) -> list[str]:
    """Parents before children, referenced MOs before the MOs that refer to them (when that is possible)."""
    dns = sorted(items, key=lambda d: [(c, _nat(v)) for c, v in split_dn(d)])
    deps: dict[str, set] = {d: set() for d in dns}
    for d in dns:
        p = d.rsplit(",", 1)[0]
        if p in items:
            deps[d].add(p)
        for n, v in items[d]["attrs"].items():
            ad = ctx.mom.attr(items[d]["q"], n)
            for r in _refs_in(ctx, v, (ad or {}).get("type") or {}):
                r = normalize_dn(r)
                if r in items and r != d and not _under(r, d):
                    deps[d].add(r)
    idx = {d: i for i, d in enumerate(dns)}
    out: list[str] = []
    state: dict[str, int] = {}
    for start in dns:            # depth-first, iterative: a cycle (refs only) is cut where it closes
        if state.get(start):
            continue
        stack = [(start, iter(sorted(deps[start], key=idx.get)))]
        state[start] = 1
        while stack:
            d, it = stack[-1]
            nxt = next((x for x in it if not state.get(x)), None)
            if nxt is None:
                stack.pop()
                state[d] = 2
                out.append(d)
            else:
                state[nxt] = 1
                stack.append((nxt, iter(sorted(deps[nxt], key=idx.get))))
    return out


def _groups(ctx: Ctx, order: list[str], items: dict) -> list[tuple[str, list[str]]]:
    """One rpc per function (or per class under a container MO that is not exported itself), in dependency order;
    groups that refer to each other share an rpc."""
    def gkey(d: str) -> str:
        r = split_dn(d)
        top = next((join_dn(r[:i]) for i in range(2, len(r) + 1) if join_dn(r[:i]) in items), d)
        tr = split_dn(top)
        return top if len(tr) <= 2 else f"{join_dn(tr[:-1])},{tr[-1][0]}"

    def rank(g: str) -> int:
        first = split_dn(g)[1][0] if len(split_dn(g)) > 1 else ""
        return GROUP_RANK.get(first, len(GROUP_RANK))
    pos = {d: i for i, d in enumerate(order)}
    groups: dict[str, list[str]] = {}
    for d in order:
        groups.setdefault(gkey(d), []).append(d)
    gdeps: dict[str, set] = {g: set() for g in groups}
    for g, ds in groups.items():
        for d in ds:
            for n, v in items[d]["attrs"].items():
                ad = ctx.mom.attr(items[d]["q"], n)
                for r in _refs_in(ctx, v, (ad or {}).get("type") or {}):
                    r = normalize_dn(r)
                    if r in items and gkey(r) != g:
                        gdeps[g].add(gkey(r))
    # groups that reach each other (a cycle) share one rpc: one edit-config is one transaction
    reach = {g: _reach(g, gdeps) for g in groups}
    first = {g: pos[groups[g][0]] for g in groups}
    comp = {g: min([g] + [h for h in reach[g] if g in reach[h]], key=first.get) for g in groups}
    merged: dict[str, list[str]] = {}
    for g, ds in groups.items():
        merged.setdefault(comp[g], []).extend(ds)
    mdeps = {m: {comp[y] for g in groups if comp[g] == m for y in gdeps[g]} - {m} for m in merged}
    out, done = [], set()
    pend = sorted(merged, key=lambda m: (rank(m), min(pos[d] for d in merged[m])))
    while pend:
        m = next((x for x in pend if mdeps[x] <= done), pend[0])
        pend.remove(m)
        done.add(m)
        out.append((m, sorted(merged[m], key=lambda d: pos[d])))
    return out


GROUP_RANK = {"Transport": 0, "NodeSupport": 1, "Equipment": 1, "EquipmentSupportFunction": 1, "SystemFunctions": 1,
              "GNBDUFunction": 2, "GNBCUCPFunction": 3, "GNBCUUPFunction": 4, "ENodeBFunction": 5}


def _reach(g: str, gdeps: dict) -> set:
    seen, stack = set(), [g]
    while stack:
        x = stack.pop()
        for y in gdeps.get(x, ()):
            if y not in seen:
                seen.add(y)
                stack.append(y)
    return seen


def _mid(key: str, ds: list[str], items: dict) -> str:
    last = key.rsplit(",", 1)[-1]
    if "=" in last:
        head = last if key.count(",") <= 1 else key.replace("ManagedElement=1,", "")
    else:   # "<container>,<Class>": every MO of a class under a container that is not exported itself
        head = f"{last} under {key.rsplit(',', 1)[0].replace('ManagedElement=1,', '')}"
    classes = []
    for d in ds:
        c = split_dn(d)[-1][0]
        if c not in classes:
            classes.append(c)
    verb = "Create" if any(items[d]["create"] for d in ds) else "Set"
    extra = f" ({len(ds)} MOs: {', '.join(classes[:4])}{' …' if len(classes) > 4 else ''})" if len(ds) > 1 else ""
    return f"{verb} {head}{extra}"


def build_netconf(ctx: Ctx, groups, items: dict, create_op: bool, header: str) -> str:
    NC = NC_NS
    parts = [f'<?xml version="1.0" encoding="UTF-8"?>\n<!-- {header} -->\n'
             f'<hello xmlns="{NC}">\n   <capabilities>\n      <capability>urn:ietf:params:netconf:base:1.0</capability>\n'
             f'   </capabilities>\n</hello>\n]]>]]>\n']
    for key, ds in groups:
        changes = [{"op": "create" if (create_op and items[d]["create"]) else "set", "dn": d, "attrs": items[d]["attrs"]}
                   for d in ds]
        cfg = ctx.codec.edit_config(changes)
        rpc = etree.Element(f"{{{NC}}}rpc", nsmap={None: NC, "xc": NC})
        rpc.set("message-id", _mid(key, ds, items))
        ec = etree.SubElement(rpc, f"{{{NC}}}edit-config")
        tg = etree.SubElement(ec, f"{{{NC}}}target")
        etree.SubElement(tg, f"{{{NC}}}running")
        c2 = etree.SubElement(ec, f"{{{NC}}}config")
        for me in list(cfg):
            c2.append(me)
        etree.indent(rpc, space="   ")
        parts.append("\n" + etree.tostring(rpc, encoding="unicode") + "\n]]>]]>\n")
    parts.append(f'\n<rpc xmlns="{NC}" message-id="Close Session">\n   <close-session/>\n</rpc>\n]]>]]>\n')
    return "".join(parts)


BC_DEFAULT = "configData.xsd"
BC_XN = "genericNrm.xsd"
BC_ES = "EricssonSpecificAttributes.xsd"


def _bc_value(ctx: Ctx, parent, name: str, t: dict, v) -> None:
    kind = t.get("kind")
    if v is None:
        return
    if kind == "sequence":
        for x in (v if isinstance(v, list) else [v]):
            _bc_value(ctx, parent, name, t.get("of") or {"kind": "string"}, x)
        return
    e = etree.SubElement(parent, f"{{{BC_ES}}}{name}")
    if kind == "struct" and isinstance(v, dict):
        sd = ctx.mom.struct_def(t)
        mt = {m["name"]: m["type"] for m in (sd or {}).get("members", [])}
        for k, x in v.items():
            if not _empty_val(x):
                _bc_value(ctx, e, k, mt.get(k) or {"kind": "string"}, x)
        return
    if kind == "empty":
        return
    e.text = ("true" if v else "false") if isinstance(v, bool) else str(v)


def build_bulkcm(ctx: Ctx, order: list[str], items: dict, header: str) -> str:
    root = etree.Element(f"{{{BC_DEFAULT}}}bulkCmConfigDataFile", nsmap={None: BC_DEFAULT, "xn": BC_XN, "es": BC_ES})
    root.append(etree.Comment(f" {header} "))
    etree.SubElement(root, f"{{{BC_DEFAULT}}}fileHeader", fileFormatVersion="32.615 V4.5", vendorName="Ericsson")
    cd = etree.SubElement(root, f"{{{BC_DEFAULT}}}configData", dnPrefix="Undefined")
    mec = etree.SubElement(cd, f"{{{BC_XN}}}MeContext", id=ctx.name)
    me = etree.SubElement(mec, f"{{{BC_XN}}}ManagedElement", id="1")
    els: dict[str, Any] = {"ManagedElement=1": me}

    def container(dn: str):
        if dn in els:
            return els[dn]
        r = split_dn(dn)
        parent = container(join_dn(r[:-1]))
        c = etree.SubElement(parent, f"{{{BC_XN}}}VsDataContainer", id=r[-1][1])
        at = etree.SubElement(c, f"{{{BC_XN}}}attributes")
        etree.SubElement(at, f"{{{BC_XN}}}vsDataType").text = f"vsData{r[-1][0]}"
        etree.SubElement(at, f"{{{BC_XN}}}vsDataFormatVersion")
        etree.SubElement(at, f"{{{BC_ES}}}vsData{r[-1][0]}")
        els[dn] = c
        return c

    for d in order:
        if d == "ManagedElement=1":
            continue
        c = container(d)
        it = items[d]
        c.set("modifier", "create" if it["create"] else "update")
        vals = c.find(f"{{{BC_XN}}}attributes/{{{BC_ES}}}vsData{split_dn(d)[-1][0]}")
        for n, v in it["attrs"].items():
            ad = ctx.mom.attr(it["q"], n)
            _bc_value(ctx, vals, n, (ad or {}).get("type") or {"kind": "string"}, v)
    etree.SubElement(root, f"{{{BC_DEFAULT}}}fileFooter", dateTime=time.strftime("%Y-%m-%dT%H:%M:%S%z"))
    etree.indent(root, space="   ")
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + etree.tostring(root, encoding="unicode") + "\n"


class ExportBody(BaseModel):
    preset: str = "nr-site"
    dns: list[str] = []
    fmt: str = "netconf"               # netconf | bulkcm
    sctp: bool = True                  # add the SctpEndpoints the selection refers to
    endc_rel: bool = True              # nr-site: the GUtranFreqRelations on the LTE cells
    create_op: bool = False            # mark created MOs operation="create" (default: merge, as Ericsson's files)
    no_defaults: bool = False          # leave out values equal to the model default


@router.get("/presets")
@_guard
def presets(request: Request):
    node = request.state.rt.node
    node.require()
    ctx = Ctx(node)
    mos = ctx.mos
    out = []
    for pid, (label, about) in PRESETS.items():
        if pid == "subtree":
            out.append({"id": pid, "label": label, "about": about, "roots": [], "count": None})
            continue
        roots = preset_roots(mos, pid, [], True)
        n = sum(1 for d in mos if any(_under(d, r) for r in roots)) if roots else 0
        why = None
        if pid == "nr-site" and not any(r.split(",")[1].startswith("GNB") for r in roots):
            why = "this node has no GNBDUFunction, GNBCUCPFunction or GNBCUUPFunction"
        if pid == "lte-radio" and not roots:
            why = "this node has no ENodeBFunction"
        out.append({"id": pid, "label": label, "about": about, "roots": roots, "count": n, "unavailable": why})
    return {"node": ctx.name, "simulation": node.sim is not None, "presets": out, "index_ts": node.index.ts}


@router.post("/export")
@_guard
def export(request: Request, body: ExportBody):
    node = request.state.rt.node
    node.require()
    ctx = Ctx(node)
    if body.preset not in PRESETS:
        raise ValueError(f"unknown preset {body.preset}")
    if body.fmt not in ("netconf", "bulkcm"):
        raise ValueError("fmt is netconf or bulkcm")
    roots = preset_roots(ctx.mos, body.preset, body.dns, body.endc_rel)
    if not roots:
        raise ValueError("nothing to export: " + ("pick at least one MO" if body.preset == "subtree"
                                                  else "the node has none of these MOs"))
    raw, notes = collect(node, ctx, roots)
    stats = {"secrets": 0, "defaults": 0}
    items: dict[str, dict] = {}

    def add(dn, m):
        q = m.get("q") or ctx.codec.class_of(dn)
        pdn = dn.rsplit(",", 1)[0]
        pq = ctx.codec.class_of(pdn) if "," in dn else None
        rel = ctx.rel(pq, q) if pq else None
        c = ctx.mom.cls(q) or {}
        creatable = not c.get("systemCreated") and (rel is None or rel.get("canCreate", True))
        items[dn] = {"q": q, "attrs": export_attrs(ctx, q, m.get("a") or {}, body.no_defaults, stats),
                     "create": creatable and dn != "ManagedElement=1"}

    for dn, m in raw.items():
        add(dn, m)
    added_sctp = []
    if body.sctp:
        for dn in list(items):
            for n, v in items[dn]["attrs"].items():
                ad = ctx.mom.attr(items[dn]["q"], n)
                for r in _refs_in(ctx, v, (ad or {}).get("type") or {}):
                    r = normalize_dn(r)
                    if ",SctpEndpoint=" in r and r.rsplit(",", 1)[-1].startswith("SctpEndpoint=") and r not in items \
                            and r in ctx.mos:
                        got, n2 = collect(node, ctx, [r])
                        add(r, got.get(r) or ctx.mos[r])
                        added_sctp.append(r)
                        notes += n2
    # system-created MOs only carry their settings (merge); those without settings are left to the nesting
    skipped_sys = [d for d, it in items.items() if not it["create"] and not it["attrs"] and d != "ManagedElement=1"]
    for d in skipped_sys:
        if not any(x != d and _under(x, d) for x in items):
            items.pop(d)
    order = _order_mos(ctx, items)
    ext: dict[str, int] = {}
    for d in order:
        it = items[d]
        for n, v in it["attrs"].items():
            ad = ctx.mom.attr(it["q"], n)
            for r in _refs_in(ctx, v, (ad or {}).get("type") or {}):
                r = normalize_dn(r)
                if r not in items:
                    ext[r] = ext.get(r, 0) + 1
    stamp = time.strftime("%Y-%m-%d %H:%M")
    header = (f"Exported by EasyElementManager from {ctx.name} on {stamp}: {PRESETS[body.preset][0]}. "
              f"{len(order)} MOs in dependency order; read-only attributes and passwords are left out.")
    if body.fmt == "netconf":
        groups = _groups(ctx, order, items)
        text = build_netconf(ctx, groups, items, body.create_op, header)
        nrpc = len(groups)
    else:
        text = build_bulkcm(ctx, order, items, header)
        nrpc = 0
    classes: dict[str, int] = {}
    for d in order:
        c = split_dn(d)[-1][0]
        classes[c] = classes.get(c, 0) + 1
    fn = f"{re.sub(r'[^A-Za-z0-9_.-]', '_', ctx.name)}_{body.preset}_{time.strftime('%Y%m%d-%H%M')}" \
         f"{'_bulkcm' if body.fmt == 'bulkcm' else ''}.xml"
    return {
        "filename": fn, "text": text, "size": len(text.encode()), "format": body.fmt,
        "summary": {"mos": len(order), "create": sum(1 for d in order if items[d]["create"]),
                    "merge_only": sum(1 for d in order if not items[d]["create"]), "rpcs": nrpc,
                    "classes": dict(sorted(classes.items(), key=lambda kv: -kv[1])), "roots": roots,
                    "sctp_added": added_sctp, "secrets_left_out": stats["secrets"],
                    "defaults_left_out": stats["defaults"],
                    "external_refs": [{"dn": r, "count": n, "on_node": r in ctx.mos} for r, n in sorted(ext.items())],
                    "source": notes},
    }
