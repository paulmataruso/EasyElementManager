"""Site generator core: integration files for a new node, written from an MO plan against a node's model.

A plan is a list of files; a NETCONF file is a list of sessions (each opened by a <hello> that names its ebase
version, closed by <close-session>); a session is a list of RPCs; an RPC touches MOs in order. The same plan is
rendered three ways:

  * NETCONF session scripts, in the layout Ericsson's integration tools use (hello / rpc ... / close-session, each
    message ended by ]]>]]>). Two element styles: "ecim" puts each MO in its model namespace (what a plain NETCONF
    client sends); "ect" writes bare element names, as ECT does (the node resolves MOs by name during integration).
  * a moshell command file (crn / set / end), for running over the LMT or a first SSH session;
  * the MO list the checks use.

Checks reuse the config-file importer: every generated NETCONF file is parsed back and analysed against the model
and a factory skeleton (the system-created MOs a new node has before any configuration), so an unknown class or
attribute, a value the model rejects, a missing mandatory attribute or a reference to an MO that would not exist is
reported exactly as it would be for an imported file.

Nothing here talks to a node.
"""
from __future__ import annotations

import io
import re
import time
import zipfile
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

from lxml import etree

from . import cfgfiles as cf
from .netconf import NC_NS, normalize_dn, split_dn

ME = "ManagedElement=1"
EBASE = {"0.1.0", "1.1.0", "1.2.0", "2.0.0"}
NC_BASE_CAP = "urn:ietf:params:netconf:base:1.0"
ACTION_NS = "urn:com:ericsson:ecim:1.0"


# ================================================================================================ the plan
@dataclass
class Touch:
    """One MO in an RPC. stub: assumed to exist; written as a path element only (its key), never created."""
    dn: str
    attrs: dict = field(default_factory=dict)
    stub: bool = False
    comment: str | None = None


@dataclass
class Rpc:
    mid: str
    touches: list = field(default_factory=list)
    target: bool = True
    action: dict | None = None          # {"dn", "name", "params"}: an action RPC instead of an edit-config

    def mo(self, dn: str, comment: str | None = None, **attrs) -> Touch:
        t = Touch(full_dn(dn), {k: v for k, v in attrs.items() if v is not None}, comment=comment)
        self.touches.append(t)
        return t

    def stub(self, dn: str) -> Touch:
        t = Touch(full_dn(dn), stub=True)
        self.touches.append(t)
        return t


@dataclass
class Session:
    ebase: str
    rpcs: list = field(default_factory=list)

    def rpc(self, mid: str, target: bool = True) -> Rpc:
        r = Rpc(mid, target=target)
        self.rpcs.append(r)
        return r


@dataclass
class GenFile:
    name: str
    role: str                     # siteBasic | siteEquipment | nodeConfiguration | unlockCell | optionalFeature |
                                  # siteInstallation | nodeInfo | mos | readme
    title: str
    sessions: list = field(default_factory=list)    # NETCONF files
    text: str | None = None                         # other files, already rendered
    note: str = ""

    def session(self, ebase: str) -> Session:
        s = Session(ebase)
        self.sessions.append(s)
        return s

    @property
    def netconf(self) -> bool:
        return self.text is None


def full_dn(dn: str) -> str:
    dn = normalize_dn(dn)
    return dn if dn.startswith("ManagedElement=") else f"{ME},{dn}"


def ldn(dn: str) -> str:
    """moshell LDN: without ManagedElement=1."""
    return dn[len(ME) + 1:] if dn.startswith(ME + ",") else dn


_RX = re.compile(r"([\\()\[\]{}*+?|^$])")


def mos_filter(dn: str) -> str:
    """A moshell lset filter that matches exactly this MO: its LDN, anchored at the end (lset matches LDNs by
    regular expression, so 'Lm=1' alone would also hit every FeatureState under it)."""
    return _RX.sub(r"\\\1", ldn(dn)) + "$"


# ================================================================================================ expert additions
MID_EXTRA = "Additional settings"
AREA = {"ENodeBFunction": "nodeConfiguration", "GNBDUFunction": "nodeConfiguration", "GNBCUCPFunction": "nodeConfiguration",
        "GNBCUUPFunction": "nodeConfiguration", "Equipment": "siteEquipment", "NodeSupport": "siteEquipment"}


def _netconf_touches(plan: list):
    for f in plan:
        if not f.netconf:
            continue
        for s in f.sessions:
            for r in s.rpcs:
                for t in r.touches:
                    if not t.stub:
                        yield f, r, t


def _area(dn: str) -> str:
    rest = dn[len(ME) + 1:] if dn.startswith(ME + ",") else ""
    return AREA.get(rest.split("=", 1)[0], "siteBasic")


def apply_items(plan: list, items: list[dict]) -> None:
    """Add MO writes to the plan (expert blocks and single attributes). Each item is {dn, attrs, mid, role, front}.
    An MO the plan already writes gets the attributes on its first write (the one that creates it, so attributes
    that can only be set at creation work). Other MOs go into an RPC named mid at the end of the file for role
    (by default the file for the MO's area: radio network, equipment, else Site Basic), or at its start if front."""
    first: dict[str, Touch] = {}
    for _f, _r, t in _netconf_touches(plan):
        first.setdefault(t.dn, t)
    rpcs: dict[tuple, Rpc] = {}
    for it in items:
        dn = full_dn(it.get("dn") or "")
        attrs = {k: v for k, v in (it.get("attrs") or {}).items() if v is not None}
        t = first.get(dn)
        if t is not None:
            t.attrs.update(attrs)
            continue
        role = it.get("role") or _area(dn)
        f = next((x for x in plan if x.netconf and x.role == role), None) or \
            next((x for x in plan if x.netconf and x.role == "siteBasic"), None)
        if f is None:
            continue
        front = bool(it.get("front"))
        if f.role == "siteBasic" and len(f.sessions) > 1:
            sess = f.sessions[-2]           # the main session: the last one only names the node
        else:
            sess = f.sessions[0] if front else f.sessions[-1]
        key = (f.name, it.get("mid") or MID_EXTRA)
        rpc = rpcs.get(key)
        if rpc is None:
            rpc = Rpc(key[1])
            if front:
                sess.rpcs.insert(0, rpc)
            else:
                sess.rpcs.append(rpc)
            rpcs[key] = rpc
        first[dn] = rpc.mo(dn, **attrs)


def apply_extras(plan: list, extras: list[dict]) -> None:
    """Single attributes (dn, attrs) added in expert mode, written where their MO belongs."""
    apply_items(plan, [{"dn": e.get("dn"), "attrs": e.get("attrs"), "mid": MID_EXTRA} for e in extras])


def plan_mos(plan: list, codec) -> list[dict]:
    """Every MO the plan writes, in order: its class, the file, and the attributes written (passwords masked)."""
    out: dict[str, dict] = {}
    for f, _r, t in _netconf_touches(plan):
        m = out.get(t.dn)
        if m is None:
            try:
                q = codec.class_of(t.dn)
            except Exception:
                q = None
            m = out[t.dn] = {"dn": t.dn, "q": q, "file": f.name, "attrs": {}}
        for k, v in t.attrs.items():
            m["attrs"][k] = "********" if isinstance(v, dict) and "cleartext" in v else v
    return list(out.values())


# ================================================================================================ model context
class ModelCtx(cf.Ctx):
    """The importer's context without a node: a model, a codec and the MOs assumed to exist (the factory skeleton)."""

    def __init__(self, mom, codec, mos: dict, name: str = "new node"):     # noqa: super().__init__ needs a node
        self.node = SimpleNamespace(sim=None, settings=None)    # the report asks whether the node is simulated
        self.mom = mom
        self.codec = codec
        self.mos = mos
        self.name = name
        self.count = 0


def created_dns(files: list) -> set[str]:
    """Every MO a plan writes (not the stubs), with the parents its nesting creates."""
    out: set[str] = set()
    for f in files:
        for s in f.sessions:
            for r in s.rpcs:
                for t in r.touches:
                    if t.stub:
                        continue
                    parts = t.dn.split(",")
                    for n in range(1, len(parts) + 1):
                        out.add(",".join(parts[:n]))
    return out


def factory_skeleton(mom, live_mos: dict, created: set[str] | None = None) -> dict:
    """The MOs a freshly installed node has before configuration: every MO of a system-created class whose parents
    are all system-created too, as the reference node shows them (ids included). With ``created`` (the MOs a plan
    creates), also the system-created children the node adds under those (EUtraNetwork=1 under a new
    ENodeBFunction=1, ...), again as the reference node names them."""
    created = created or set()
    out: dict[str, dict] = {}
    for dn in sorted(live_mos, key=lambda d: d.count(",")):
        q = (live_mos[dn] or {}).get("q")
        c = mom.cls(q) if q else None
        if not c or not (dn == ME or c.get("systemCreated")):
            continue
        parent = dn.rsplit(",", 1)[0] if "," in dn else None
        if parent is not None and parent not in out and parent not in created:
            continue
        out[dn] = {"q": q, "a": {}}
    return out


# ================================================================================================ NETCONF
def _locate(cfg, mom, dn: str):
    """The element of an MO inside a <config> tree built by the codec (matching class names and key values)."""
    el = cfg
    for cls, val in split_dn(dn):
        nxt = None
        for kid in el:
            if not isinstance(kid.tag, str) or etree.QName(kid).localname != cls:
                continue
            key = next((k for k in kid if isinstance(k.tag, str)), None)
            if key is not None and (key.text or "") == val:
                nxt = kid
                break
        if nxt is None:
            return None
        el = nxt
    return el


def _strip_ns(el) -> None:
    for e in el.iter():
        if isinstance(e.tag, str) and e.tag.startswith("{"):
            e.tag = etree.QName(e).localname


def render_rpc(codec, mom, rpc: Rpc, style: str) -> str:
    NC = NC_NS
    root = etree.Element(f"{{{NC}}}rpc", nsmap={None: NC})
    root.set("message-id", rpc.mid)
    if rpc.action:
        a = rpc.action
        act = codec.action(a["dn"], a["name"], a.get("params") or {})
        if style == "ect":
            _strip_ns(act[0] if len(act) else act)
        root.append(act)
    else:
        changes = [{"op": "set", "dn": t.dn, "attrs": ({} if t.stub else t.attrs)} for t in rpc.touches]
        cfg = codec.edit_config(changes)
        for t in rpc.touches:
            if t.comment:
                el = _locate(cfg, mom, t.dn)
                if el is not None:
                    el.addprevious(etree.Comment(f" {t.comment} "))
        ec = etree.SubElement(root, f"{{{NC}}}edit-config")
        if rpc.target:
            tg = etree.SubElement(ec, f"{{{NC}}}target")
            etree.SubElement(tg, f"{{{NC}}}running")
        c2 = etree.SubElement(ec, f"{{{NC}}}config")
        for me in list(cfg):
            c2.append(me)
        if style == "ect":
            for me in c2:
                if isinstance(me.tag, str):
                    _strip_ns(me)
            etree.cleanup_namespaces(root)
    etree.indent(root, space="  ")
    text = etree.tostring(root, encoding="unicode")
    if style == "ect":
        text = text.replace(' xmlns=""', "")
    return text


def render_netconf(codec, mom, f: GenFile, style: str = "ecim", header: str = "") -> str:
    parts = []
    if header:
        parts.append(f"<!-- {header} -->\n")
    for s in f.sessions:
        if not any(r.touches or r.action for r in s.rpcs):
            continue
        caps = [NC_BASE_CAP] + ([f"urn:com:ericsson:ebase:{s.ebase}"] if s.ebase in EBASE else [])
        parts.append(f'<hello xmlns="{NC_NS}">\n  <capabilities>\n'
                     + "".join(f"    <capability>{c}</capability>\n" for c in caps)
                     + "  </capabilities>\n</hello>\n]]>]]>\n\n")
        for r in s.rpcs:
            if not (r.touches or r.action):
                continue
            parts.append(render_rpc(codec, mom, r, style) + "\n]]>]]>\n\n")
        parts.append(f'<rpc message-id="Close Session" xmlns="{NC_NS}"><close-session/></rpc>\n]]>]]>\n\n')
    return "".join(parts)


# ================================================================================================ moshell
def _mos_scalar(v, t: dict) -> str:
    kind = (t or {}).get("kind")
    if kind == "boolean":
        return "true" if v in (True, "true", "True", 1, "1") else "false"
    if kind == "moRef" or (isinstance(v, str) and v.startswith(ME + ",")):
        return ldn(str(v))
    return str(v)


def mos_value(mom, v, t: dict) -> str:
    kind = (t or {}).get("kind")
    if kind == "sequence":
        of = t.get("of") or {"kind": "string"}
        vals = v if isinstance(v, list) else [v]
        if of.get("kind") == "struct":
            return ";".join(mos_value(mom, x, of) for x in vals)
        sep = " " if of.get("kind") == "moRef" else ","
        return sep.join(_mos_scalar(x, of) for x in vals)
    if kind == "struct":
        sd = mom.struct_def(t) or {"members": []}
        mt = {m["name"]: m["type"] for m in sd.get("members", [])}
        return ",".join(f"{k}={mos_value(mom, x, mt.get(k, {}))}" for k, x in (v or {}).items() if x is not None)
    if kind == "password":
        pw = v.get("password", "") if isinstance(v, dict) else str(v)
        return f"cleartext=true,password={pw}"
    if kind == "empty":
        return "true" if v not in (False, None, "false") else "false"
    return _mos_scalar(v, t)


def _refs(v) -> list[str]:
    vals = v if isinstance(v, list) else [v]
    return [x for x in vals if isinstance(x, str) and x.startswith(ME + ",")]


def render_mos(ctx: ModelCtx, files: list, title: str, node_name: str, made: set | None = None) -> str:
    """One moshell command file for every NETCONF file of the plan, in plan order. MOs that the factory skeleton
    has (system-created) are set attribute by attribute; others are created with crn (all their attributes at
    once, so mandatory ones are given in the create). Actions are listed as comments, never run."""
    mom = ctx.mom
    out = [f"# {title}",
           f"# Node: {node_name}. Generated {time.strftime('%Y-%m-%d %H:%M')} by EasyElementManager.",
           "# Run it in moshell connected to the node:  runx <this file>   (stops at the first failed command)",
           "# Each block below is one RPC of the NETCONF files; the same order matters here.",
           "", "lt all", ""]
    made = made if made is not None else set(ctx.mos)
    for f in files:
        if not f.netconf:
            continue
        out.append(f"#{'=' * 100}")
        out.append(f"# {f.name}: {f.title}")
        for si, s in enumerate(f.sessions, 1):
            for r in s.rpcs:
                if not (r.touches or r.action):
                    continue
                out.append("")
                out.append(f"# --- {r.mid}")
                if r.action:
                    a = r.action
                    out.append(f"# action not run from this script: {ldn(a['dn'])} {a['name']} "
                               + " ".join(f"{k}={v}" for k, v in (a.get('params') or {}).items()))
                    continue
                # moshell creates one MO at a time, so a parent must exist before its child (NETCONF nesting
                # creates both at once, which is why the plan may name a child first or not name the parent)
                pending: dict[str, dict] = {}
                notes: dict[str, str] = {}
                for t in r.touches:
                    if not t.stub:
                        pending.setdefault(t.dn, {}).update({k: v for k, v in t.attrs.items() if v is not None})
                        if t.comment:
                            notes.setdefault(t.dn, t.comment)
                done: set[str] = set()
                tail: list[str] = []         # references to MOs this RPC creates later: set once those exist
                for t in r.touches:
                    if t.stub:
                        continue
                    rdns = split_dn(t.dn)
                    for n in range(2, len(rdns) + 1):
                        dn = ",".join(f"{c}={v}" for c, v in rdns[:n])
                        if dn in done:
                            continue
                        done.add(dn)
                        attrs = pending.get(dn, {})
                        if dn in made and not attrs:
                            continue
                        if dn in notes:
                            out.append(f"# {notes[dn]}")
                        q = ctx.codec.class_of(dn)
                        # a moshell line cannot carry a line break: such values stay in the NETCONF files only
                        broken = [k for k, v in attrs.items() if isinstance(v, str) and "\n" in v]
                        attrs = {k: v for k, v in attrs.items() if k not in broken}
                        if dn in made:
                            for k, v in attrs.items():
                                ad = mom.attr(q, k) or {}
                                line = f"lset {mos_filter(dn)} {k} {mos_value(mom, v, ad.get('type') or {})}"
                                (tail if any(x not in made for x in _refs(v)) else out).append(line)
                        else:
                            out.append(f"crn {ldn(dn)}")
                            for k, v in attrs.items():
                                ad = mom.attr(q, k) or {}
                                line = f"{k} {mos_value(mom, v, ad.get('type') or {})}"
                                if not ad.get("mandatory") and any(x not in made and x != dn for x in _refs(v)):
                                    tail.append(f"lset {mos_filter(dn)} {line}")
                                else:
                                    out.append(line)
                            out.append("end")
                            made.add(dn)
                        for k in broken:
                            out.append(f"# {ldn(dn)} {k}: has line breaks, which a moshell line cannot carry; "
                                       "set it with the NETCONF file or by hand")
                    if t.dn == ME and t.dn not in done:
                        done.add(ME)
                        for k, v in pending.get(ME, {}).items():
                            ad = mom.attr(ctx.codec.class_of(ME), k) or {}
                            out.append(f"lset {mos_filter(ME)} {k} {mos_value(mom, v, ad.get('type') or {})}")
                if tail:
                    out.append("# references between MOs created above")
                    out.extend(tail)
    out.append("")
    return "\n".join(out)


# ================================================================================================ checks
def check(ctx: ModelCtx, files: list, rendered: dict[str, str]) -> dict:
    """Parse every generated NETCONF file back and analyse it as an import against the skeleton: the same checks
    as for a file the user brings."""
    cfiles = []
    problems: list[dict] = []
    for f in files:
        if not f.netconf:
            continue
        data = rendered[f.name].encode()
        cfile = cf.CfgFile(name=f.name, kind="netconf", size=len(data), role=f.role)
        try:
            cf.parse_netconf(cfile, data, ctx)
        except Exception as e:  # a file we wrote does not parse: a bug, report it plainly
            problems.append({"level": "error", "file": f.name, "text": f"does not parse: {e}"})
            continue
        cfiles.append(cfile)
    imp = cf.Import(id="gen", did="gen", t=time.time(), name="generated", size=0, kind="zip", files=cfiles,
                    sites=[], ciq={})
    report, changes = cf.analyse(imp, ctx, None, None)
    for c in changes:
        for lvl, text in (getattr(c, "problems", None) or []):
            problems.append({"level": lvl, "file": getattr(c, "file", ""), "dn": getattr(c, "dn", ""), "text": text})
    for cfile in cfiles:
        for lvl, text in cfile.problems:
            problems.append({"level": lvl, "file": cfile.name, "text": text})
        for e in cfile.entries:
            for lvl, text in e.problems:
                problems.append({"level": lvl, "file": cfile.name, "dn": ",".join(f"{c}={v}" for c, v in e.rdns),
                                 "text": text})
    seen, uniq = set(), []
    for p in problems:
        k = (p["level"], p.get("dn"), p["text"])
        if k not in seen:
            seen.add(k)
            uniq.append(p)
    return {"problems": uniq, "counts": report.get("counts") if isinstance(report, dict) else None,
            "errors": sum(1 for p in uniq if p["level"] == "error"),
            "warnings": sum(1 for p in uniq if p["level"] != "error")}


# ================================================================================================ bundle
def bundle(files: dict[str, str]) -> bytes:
    """A zip of the rendered files (name -> text), in the given order."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, text in files.items():
            zi = zipfile.ZipInfo(name, time.localtime()[:6])
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            z.writestr(zi, text)
    return buf.getvalue()


SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")


def safe_name(s: str, fallback: str = "node") -> str:
    s = SAFE_NAME.sub("_", (s or "").strip()).strip("._")
    return s[:60] or fallback


def as_text(v: Any) -> str:
    return "" if v is None else str(v)
