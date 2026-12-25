"""Hardware discovery: every physical port and unit of the node, modelled or not.

The MO tree only shows what has been configured. An operator who builds a big MO (say an
EthernetPort) needs to know which physical connectors exist but have no MO yet (TN_A, TN_B),
so pickers and wizards can offer to create them first. Sources, all read-only (the same ones
moshell uses for its inventory printouts):

* ECLI (COM CLI, port 2023): ``ManagedElement=1,Transport=1`` then ``show port details``.
  Lists every TN connector of the baseband whether a TnPort MO exists or not
  (moshell: ``mcc ^transport=1$ show port details`` in make_tn_coli).
* COLI (port 4192): ``/fruacc/lhlist ldn``: the link handlers (radios / IRUs / RDs) the baseband
  talks to, with the FieldReplaceableUnit MO each is mapped to (moshell make_lhlist / inv).
* COLI: ``/netsync/gpsstatus``: the GPS receiver on the SYNC port (moshell inv: gpsstatus).
* The MO index (NETCONF get): FieldReplaceableUnit, RiPort, RiLink, SfpModule, TnPort,
  EthernetPort, RfPort, RdiPort, SyncPort, EcPort, TimeSyncIO, RadioEquipmentClockReference
  and SystemFunctions=1,HwInventory=1,HwItem=* (auto-detected inventory).

The CLI part is slow (two SSH logins), so it is cached per device for TTL seconds and refreshed
in a background thread; the MO part is rebuilt from the live index on every request, so the
"modelled" flags are always current.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from collections import defaultdict
from typing import Any

from fastapi import APIRouter, Depends, Request

from .devices import device_ctx

log = logging.getLogger("hardware")
router = APIRouter(prefix="/api", dependencies=[Depends(device_ctx)])

TTL = 60.0            # seconds the CLI facts are considered fresh
FIRST_WAIT = 15.0     # how long a request waits for the very first collection
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]|\r")

ME = "ManagedElement=1"
EQUIP = f"{ME},Equipment=1"
TRANSPORT = f"{ME},Transport=1"
SYNC = f"{TRANSPORT},Synchronization=1"

# connectors of baseband products, used when the CLI cannot be read (labels as on the silkscreen)
LAYOUTS: dict[str, dict[str, list[str]]] = {
    "Baseband 5216": {"tn": ["TN_A", "TN_B", "TN_C"], "ri": list("ABCDEF")},
}


# =================================================================== parsers (pure, unit tested)
def _norm(k: str) -> str:
    return re.sub(r"[^a-z0-9]", "", k.lower())


def _lines(text: str) -> list[str]:
    return ANSI.sub("", text or "").split("\n")


def _tree(lines: list[str]) -> list[dict]:
    """Indented "key : value" lines (and bare section headers) -> nested nodes.

    Each node: {key, value, children}. Lines with an empty key (table headers) are kept as
    {key: "", value} so the diagnostics table can still be read."""
    root: dict = {"key": "", "value": None, "children": [], "indent": -1}
    stack = [root]
    for raw in lines:
        if not raw.strip():
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        s = raw.strip()
        m = re.match(r"^([^:]*?)\s*:\s?(.*)$", s)
        if m:
            key, value = m.group(1).strip(), m.group(2).strip()
        else:
            key, value = s, None
        while len(stack) > 1 and stack[-1]["indent"] >= indent:
            stack.pop()
        node = {"key": key, "value": value, "children": [], "indent": indent}
        stack[-1]["children"].append(node)
        if key:  # an empty key (table header) never opens a section
            stack.append(node)
    return root["children"]


def _kv(nodes: list[dict]) -> dict[str, dict]:
    return {_norm(n["key"]): n for n in nodes if n["key"]}


def _yes(v: str | None) -> bool | None:
    if v is None:
        return None
    v = v.strip().upper()
    if v in ("YES", "TRUE", "ON", "UP", "ENABLED"):
        return True
    if v in ("NO", "FALSE", "OFF", "DOWN", "DISABLED"):
        return False
    return None


def _choices(v: str | None) -> list[str]:
    """'[100M FULL] | [1G FULL]' -> ['100M FULL', '1G FULL']"""
    if not v:
        return []
    return [x.strip().strip("[]").strip() for x in v.split("|") if x.strip().strip("[]").strip()]


def _one(v: str | None) -> str | None:
    c = _choices(v)
    return c[0] if c else (v.strip() or None if v else None)


def _num(s: str) -> float | None:
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def _flat(nodes: list[dict]):
    for n in nodes:
        yield n
        yield from _flat(n["children"])


def _diagnostics(nodes: list[dict]) -> dict[str, dict]:
    """The SFP diagnostics table: Temperature/Vcc/TX Bias/TX Power/RX Power rows with
    current, warning low/high and alarm low/high. A '(dBm)' row belongs to the row above it
    (it is indented deeper, so it may come out as a child: the table is read flat)."""
    out: dict[str, dict] = {}
    last = None
    for n in _flat(nodes):
        key, val = n["key"], n["value"] or ""
        if not key or "|" not in val:
            continue
        cells = [c.strip() for c in val.split("|")]
        nums = [_num(c) for c in cells]
        if nums[0] is None:
            continue
        m = re.match(r"^(.*?)\s*\(([^)]*)\)\s*$", key)
        name, unit = (m.group(1).strip(), m.group(2).strip()) if m else (key, "")
        if not name and last:
            name = last
        else:
            last = name
        k = _norm(name) + ("dbm" if unit.lower() == "dbm" else "")
        out[k] = {"name": name, "unit": unit, "current": nums[0],
                  "warnLow": nums[1] if len(nums) > 1 else None, "warnHigh": nums[2] if len(nums) > 2 else None,
                  "alarmLow": nums[3] if len(nums) > 3 else None, "alarmHigh": nums[4] if len(nums) > 4 else None}
    return out


def parse_show_port_details(text: str) -> list[dict]:
    """Parse the ECLI ``show port details`` printout (run under Transport=1) into one dict per TN
    connector. Labels vary a little between releases, so keys are matched loosely and every
    value is optional."""
    lines = _lines(text)
    blocks: list[list[str]] = []
    for ln in lines:
        if re.match(r"^\s*Port\s*:\s*\S+", ln) and (len(ln) - len(ln.lstrip())) <= 2:
            blocks.append([ln])
        elif blocks:
            if re.match(r"^\s*\(?[^\s()]*\)?>\s*$", ln) or re.match(r"^\s*Total:\s*\d+", ln):
                continue  # the CLI prompt / trailers
            blocks[-1].append(ln)
    ports = []
    for b in blocks:
        name = re.match(r"^\s*Port\s*:\s*(\S+)", b[0]).group(1)
        base = len(b[0]) - len(b[0].lstrip())
        body = _tree([ln for ln in b[1:]])
        top = _kv(body)

        def sect(key: str) -> dict[str, dict]:
            n = top.get(key)
            return _kv(n["children"]) if n else {}

        def val(d: dict, key: str) -> str | None:
            n = d.get(key)
            return n["value"] if n else None

        cfg, user, st, caps = sect("portconfiguration"), sect("userconfiguration"), sect("state"), sect("capabilities")
        sfp_n = top.get("sfpmodulepresent")
        sfp: dict[str, Any] = {"present": bool(_yes(sfp_n["value"])) if sfp_n else False, "info": None, "diagnostics": None}
        if sfp_n:
            sk = _kv(sfp_n["children"])
            inf = sk.get("sfpinformation")
            if inf and inf["children"]:
                ik = _kv(inf["children"])
                g = lambda k: (ik[k]["value"] or None) if k in ik else None  # noqa: E731
                sfp["info"] = {
                    "type": g("type"), "vendor": g("vendorname"), "oui": g("vendoroui"), "speed": g("speed"),
                    "compliance": _choices(g("compliance")), "brNominal": g("brnominal"), "pn": g("vendorpn"),
                    "rev": g("vendorrev"), "serial": g("serialno"), "date": g("datecode"),
                    "ericsson": _yes(g("ericssoninfo")), "rdh": g("ericssonrdh"),
                }
            dg = sk.get("sfpdiagnostics")
            if dg and dg["children"]:
                sfp["diagnostics"] = _diagnostics(dg["children"]) or None
        speed_now = _one(val(st, "speedduplex"))
        ports.append({
            "name": name,
            "enabled": _yes(val(top, "portenabled")),
            "link": (val(top, "linkstate") or "").upper() or None,
            "type": val(top, "porttype"),
            "lossOfSignals": int(val(top, "lossofsignals")) if (val(top, "lossofsignals") or "").isdigit() else None,
            "config": {"autoneg": _yes(val(cfg, "autonegotiation")), "speed": _one(val(cfg, "speedduplex")),
                       "masterSlave": _one(val(cfg, "masterslave"))} if cfg else None,
            "user": {"autoneg": _yes(val(user, "autonegotiation")), "speed": _one(val(user, "speedduplex")),
                     "masterSlave": _one(val(user, "masterslave"))} if user else None,
            "state": {"speed": speed_now, "fault": val(st, "fault"), "los": _yes(val(st, "lossofsignal"))} if st else None,
            "capabilities": {"autoneg": _choices(val(caps, "autonegotiation")), "fixed": _choices(val(caps, "fixedmode")),
                             "speed": _choices(val(caps, "linkspeed")), "masterSlave": _choices(val(caps, "masterslave"))},
            "sfp": sfp,
            "mac": val(top, "macaddress"),
            "indent": base,
        })
        ports[-1].pop("indent")
    return ports


def parse_lhlist(text: str) -> list[dict]:
    """``/fruacc/lhlist`` or ``/fruacc/lhlist ldn``: fixed-width columns under a header row."""
    lines = _lines(text)
    hdr_i = next((i for i, ln in enumerate(lines) if "LINKHANDLER" in ln and "HWTYPE" in ln), None)
    if hdr_i is None:
        return []
    hdr = lines[hdr_i]
    names = ["LDN", "LINKHANDLER", "HWTYPE", "PRODUCT ID", "REV", "SERIAL", "PRODUCTION DATE"]
    cols = sorted((hdr.find(n), n) for n in names if hdr.find(n) >= 0)
    out = []
    for ln in lines[hdr_i + 1:]:
        if not ln.strip() or set(ln.strip()) <= set("=-"):
            continue
        if re.search(r"(coli \[|->\s*$)", ln):
            break
        row = {}
        for j, (pos, n) in enumerate(cols):
            end = cols[j + 1][0] if j + 1 < len(cols) else None
            row[n] = ln[pos:end].strip() if pos < len(ln) else ""
        rec = {"ldn": row.get("LDN") or None, "linkHandler": row.get("LINKHANDLER") or None,
               "hwType": row.get("HWTYPE") or None, "productNumber": row.get("PRODUCT ID") or None,
               "productRevision": row.get("REV") or None, "serial": row.get("SERIAL") or None,
               "productionDate": row.get("PRODUCTION DATE") or None}
        if rec["hwType"] or rec["ldn"] or rec["linkHandler"]:
            out.append(rec)
    return out


def parse_gpsstatus(text: str) -> dict | None:
    """``/netsync/gpsstatus``: receiver identity and state only (no position)."""
    lines = _lines(text)
    if not any("GPS" in ln for ln in lines):
        return None
    kv: dict[str, str] = {}
    pending = None
    for ln in lines:
        m = re.match(r"^\s*([A-Za-z][A-Za-z .()/-]*?)\s*:\s*(.*)$", ln)
        if m and not ln.lstrip().startswith("|"):
            k, v = _norm(m.group(1)), m.group(2).strip()
            if k not in kv:
                kv[k] = v
            pending = k if not v else None
        elif pending and ln.strip() and not ln.strip().startswith("*"):
            kv[pending] = ln.strip()
            pending = None
    prod = kv.get("productdesignation") or None
    state = kv.get("gpsstate") or None
    if not prod and not state:
        return None
    return {"product": prod, "productNumber": kv.get("productno") or None, "productRevision": kv.get("productrev") or None,
            "protocol": kv.get("gpssprotocol") or None, "antenna": kv.get("antennafeedline") or None, "state": state}


# =================================================================== CLI collection
def _open_ssh(host: str, port: int, user: str, password: str, timeout: float = 15):
    import paramiko

    from .ssh import _client, _kbd_interactive
    try:
        return _client(host, port, user, password, timeout)
    except paramiko.AuthenticationException:
        t = paramiko.Transport((host, port))
        t.banner_timeout = timeout
        t.start_client(timeout=timeout)
        _kbd_interactive(t, user, password)
        c = paramiko.SSHClient()
        c._transport = t  # noqa: SLF001 - paramiko has no public way to adopt a transport
        return c


def _read_prompt(ch, timeout: float, settle: float = 0.6) -> str:
    """Read an ECLI channel until the output ends with a '>' prompt and stays quiet."""
    import socket
    buf, t0, quiet_since = "", time.time(), None
    while time.time() - t0 < timeout:
        try:
            data = ch.recv(65536)
            if not data:
                break
            buf += data.decode("utf-8", "replace")
            quiet_since = None
        except socket.timeout:
            pass
        tail = ANSI.sub("", buf).rstrip()
        if tail.endswith(">"):
            if quiet_since is None:
                quiet_since = time.time()
            elif time.time() - quiet_since >= settle:
                return ANSI.sub("", buf)
        elif "--More--" in tail[-40:]:
            ch.send(" ")
    raise TimeoutError("ECLI prompt not seen; partial output:\n" + ANSI.sub("", buf)[-2000:])


def ecli_show_port_details(host: str, port: int, user: str, password: str, timeout: float = 25) -> str:
    """Read-only: navigate to Transport=1 and run 'show port details' (no configure mode)."""
    c = _open_ssh(host, port, user, password)
    try:
        ch = c.invoke_shell(term="dumb", width=250, height=5000)
        ch.settimeout(0.15)
        _read_prompt(ch, timeout)
        ch.send(f"{TRANSPORT}\n")
        _read_prompt(ch, timeout)
        ch.send("show port details\n")
        out = _read_prompt(ch, timeout)
        try:
            ch.send("exit\n")
        except Exception:
            pass
        return out
    finally:
        try:
            c.close()
        except Exception:
            pass


class _HwState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.thread: threading.Thread | None = None
        self.ts: float = 0.0          # when the last collection finished
        self.tn: list[dict] | None = None
        self.lh: list[dict] | None = None
        self.gps: dict | None = None
        self.gps_ok = False
        self.sources: dict[str, dict] = {}


_STATES: dict[str, _HwState] = {}
_STATES_LOCK = threading.Lock()


def _state(rid: str) -> _HwState:
    with _STATES_LOCK:
        st = _STATES.get(rid)
        if st is None:
            st = _STATES[rid] = _HwState()
        return st


def _collect(rt, st: _HwState) -> None:
    n = rt.settings.node

    def run(sid: str, cmd: str, via: str, fn) -> None:
        t0 = time.time()
        try:
            out = fn()
            st.sources[sid] = {"id": sid, "cmd": cmd, "via": via, "ok": True, "error": None,
                               "seconds": round(time.time() - t0, 2), "ts": time.time()}
            return out
        except Exception as e:  # keep the previous good data of this source
            log.warning("hardware source %s on %s failed: %s", sid, n.host, e)
            prev = st.sources.get(sid) or {}
            st.sources[sid] = {"id": sid, "cmd": cmd, "via": via, "ok": False, "error": str(e)[:300],
                               "seconds": round(time.time() - t0, 2), "ts": prev.get("ts")}
            return None

    def ecli():
        out = run("ports", "show port details (under Transport=1)", f"ECLI :{n.cli_port}",
                  lambda: ecli_show_port_details(n.host, n.cli_port, n.username, n.password))
        if out is None:
            return
        ports = parse_show_port_details(out)
        if ports:
            st.tn = ports
        else:
            err = next((ln.strip() for ln in out.splitlines() if "ERROR" in ln), "no ports in the printout")
            st.sources["ports"].update(ok=False, error=err[:300])

    def coli():
        r = rt.coli()
        out = run("lhlist", "/fruacc/lhlist ldn", f"COLI :{n.coli_port}", lambda: r.run("/fruacc/lhlist ldn", timeout=25))
        if out is not None:
            st.lh = parse_lhlist(out)
        out = run("gps", "/netsync/gpsstatus", f"COLI :{n.coli_port}", lambda: r.run("/netsync/gpsstatus", timeout=25))
        if out is not None:
            st.gps, st.gps_ok = parse_gpsstatus(out), True

    ts = [threading.Thread(target=ecli, daemon=True), threading.Thread(target=coli, daemon=True)]
    for t in ts:
        t.start()
    for t in ts:
        t.join(90)
    st.ts = time.time()


def _kick(rt, st: _HwState) -> threading.Thread:
    with st.lock:
        if st.thread is None or not st.thread.is_alive():
            st.thread = threading.Thread(target=_collect, args=(rt, st), daemon=True, name=f"hw-{rt.id}")
            st.thread.start()
        return st.thread


def snapshot(rt, refresh: bool = False, wait: float | None = None) -> dict:
    """The hardware list. Never blocks for long: waits at most `wait` seconds for a running
    collection (default: FIRST_WAIT the first time, 10 s on refresh, otherwise 0) and returns the
    last good CLI facts with their age."""
    st = _state(rt.id)
    # also stale when the configuration changed (or a change settled) after the last collection
    stale = not st.ts or time.time() - st.ts > TTL or getattr(rt.node, "changed_ts", 0.0) > st.ts
    if refresh or stale:
        t = _kick(rt, st)
        w = wait if wait is not None else (FIRST_WAIT if not st.ts else 10.0 if refresh else 0.0)
        if w > 0:
            t.join(w)
    data = build(rt.node, st)
    running = bool(st.thread and st.thread.is_alive())
    data["cli"] = {"ts": st.ts or None, "age": round(time.time() - st.ts, 1) if st.ts else None,
                   "refreshing": running, "ttl": TTL, "sources": list(st.sources.values())}
    return data


# =================================================================== model side
def _s(v: Any) -> str:
    return (v or "").strip() if isinstance(v, str) else ""


def _refs(v: Any) -> list[str]:
    if isinstance(v, str):
        return [v] if v.startswith("ManagedElement=") else []
    if isinstance(v, list):
        return [x for i in v for x in _refs(i)]
    return []


def _cls(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _id(dn: str) -> str:
    return dn.rsplit("=", 1)[-1]


def _parent(dn: str) -> str:
    return dn.rsplit(",", 1)[0] if "," in dn else ""


def _mbit(speed: str) -> float:
    """'100M FULL' -> 100, '10G FULL' -> 10000 (for sorting port speeds)."""
    m = re.match(r"^\s*([\d.]+)\s*([MG])", speed or "", re.I)
    return float(m.group(1)) * (1000 if m.group(2).upper() == "G" else 1) if m else 1e9


def _tone(oper: str | None, adm: str | None = None) -> str:
    if adm in ("LOCKED", "SHUTTINGDOWN"):
        return "warning"
    if oper == "ENABLED":
        return "good"
    if oper == "DISABLED":
        return "critical"
    return "neutral"


def build(node, st: _HwState) -> dict:
    mos = node.index.mos
    by_cls: dict[str, list[str]] = defaultdict(list)
    for dn, v in mos.items():
        by_cls[(v.get("q") or _cls(dn)).split(":")[-1]].append(dn)
    for k in by_cls:
        by_cls[k].sort()
    A = lambda dn: (mos.get(dn) or {}).get("a") or {}  # noqa: E731

    # HwItem by the MO it represents
    hw_of: dict[str, dict] = {}
    for dn in by_cls.get("HwItem", []):
        a = A(dn)
        for r in _refs(a.get("equipmentMoRef")):
            hw_of[r] = {"dn": dn, **a}

    def product(dn: str) -> dict:
        h = hw_of.get(dn) or {}
        pd = h.get("productData") if isinstance(h.get("productData"), dict) else {}
        pi = h.get("productIdentity") if isinstance(h.get("productIdentity"), dict) else {}
        name = _s(pd.get("productName")) or _s(pi.get("productDesignation")) or _s(h.get("hwCapability")) or _s(h.get("hwModel"))
        return {"name": name or None, "number": _s(pd.get("productNumber")) or _s(pi.get("productNumber")) or None,
                "revision": _s(pd.get("productRevision")) or _s(pi.get("productRevision")) or None,
                "vendor": _s(h.get("vendorName")) or None, "model": _s(h.get("hwModel")) or None,
                "type": _s(h.get("hwType")) or None, "hwItem": h.get("dn")}

    frus = [d for d in by_cls.get("FieldReplaceableUnit", []) if _parent(d) == EQUIP]
    lh_rows = st.lh or []
    lh_by_ldn = {r["ldn"]: r for r in lh_rows if r.get("ldn")}

    def is_bb(dn: str) -> bool:
        p = product(dn)
        if (p["model"] or "").lower() == "baseband" or (p["name"] or "").lower().startswith("baseband"):
            return True
        r = lh_by_ldn.get(dn)
        return bool(r and not r.get("linkHandler") and "baseband" in (r.get("hwType") or "").lower())

    bb = next((d for d in frus if is_bb(d)), None) \
        or next((d for d in frus if any(_parent(x) == d for x in by_cls.get("TnPort", []) + by_cls.get("MpProcessingResource", []))), None) \
        or f"{EQUIP},FieldReplaceableUnit=1"
    bb_name = product(bb)["name"] or "Baseband"
    layout = LAYOUTS.get(bb_name, {})
    items: list[dict] = []

    def fru_label(dn: str) -> str:
        p = product(dn)
        return f"{p['name']} ({dn.split(',', 2)[-1]})" if p["name"] else dn.split(",", 2)[-1]

    def mo(role: str, dn: str | None, cls: str | None = None) -> dict:
        return {"role": role, "cls": cls or (_cls(dn) if dn else role), "dn": dn, "exists": bool(dn and dn in mos)}

    def sfp_facts(sdn: str) -> dict | None:
        if sdn not in mos:
            return None
        p = product(sdn)
        vendor = p["vendor"]
        electrical = (vendor or "").lower().startswith("electrical")
        return {"dn": sdn, "vendor": None if electrical else vendor, "model": p["name"] if p["name"] not in (None, "SFP") else None,
                "productNumber": p["number"], "electrical": electrical,
                "empty": not vendor and not p["number"] and p["name"] in (None, "SFP"),
                "oper": A(sdn).get("operationalState")}

    # ------------------------------------------------------------- TN connectors
    tn_cli = {p["name"]: p for p in (st.tn or [])}
    tn_names = list(tn_cli) if st.tn else []
    for d in by_cls.get("TnPort", []):
        if _parent(d) == bb and _id(d) not in tn_names and re.sub(r"_\d+$", "", _id(d)) not in tn_names:
            tn_names.append(_id(d))
    for d in by_cls.get("SfpModule", []):
        if _parent(d) == bb and _id(d).startswith("TN") and _id(d) not in tn_names:
            tn_names.append(_id(d))
    if not st.tn:
        for nm in layout.get("tn", []):
            if nm not in tn_names:
                tn_names.append(nm)
    eth_on: dict[str, str] = {}
    for e in by_cls.get("EthernetPort", []):
        for r in _refs(A(e).get("encapsulation")):
            eth_on[r] = e
    for nm in sorted(tn_names):
        c = tn_cli.get(nm)
        cand = [f"{bb},TnPort={nm}", f"{bb},TnPort={nm}_1"]
        tn = next((x for x in cand if x in mos), None)
        multi = bool(c and "QSFP" in (c.get("type") or "").upper())
        tn_dn = tn or f"{bb},TnPort={nm}_1" if multi else (tn or cand[0])
        sfp_dn = f"{bb},SfpModule={_id(tn_dn)}"
        eth = eth_on.get(tn_dn)
        sfp = (c or {}).get("sfp") or {}
        info = sfp.get("info") or {}
        typ = (c or {}).get("type")
        link = (c or {}).get("link")
        enabled = (c or {}).get("enabled")
        speed = ((c or {}).get("state") or {}).get("speed")
        if c is None:
            text, tone = ("not read from the CLI" if st.tn is not None or st.sources.get("ports") else "reading the CLI…"), "neutral"
        elif link == "UP":
            text, tone = f"link up{' · ' + speed if speed else ''}", "good"
        elif enabled:
            text, tone = "link down", "critical"
        else:
            text, tone = "link down · port not enabled", "neutral"
        caps = sorted({*((c or {}).get("capabilities") or {}).get("fixed", []), *((c or {}).get("capabilities") or {}).get("autoneg", [])},
                      key=_mbit)
        notes = []
        if typ and "SFP" in typ.upper() and not sfp.get("present"):
            notes.append("No SFP module in this cage: the port can be modelled, but the link stays down until one is inserted.")
        if c and not enabled and not tn:
            notes.append("The port is disabled because no TnPort/EthernetPort is configured on it.")
        it = {
            "key": f"tn:{nm}", "kind": "tn-port", "label": nm, "name": nm.replace("_", " "),
            "where": fru_label(bb), "fru": bb,
            "state": {"text": text, "tone": tone, "link": link, "enabled": enabled, "speed": speed},
            "summary": " · ".join(x for x in [typ, "/".join(s.split()[0] for s in caps) if caps else None,
                                               (info.get("pn") or info.get("vendor")) if sfp.get("present") else ("no SFP" if typ and "SFP" in typ.upper() else None)] if x),
            "detail": c and {k: v for k, v in c.items() if k != "name"},
            "modelled": bool(tn),
            "mos": [mo("TnPort", tn_dn), mo("EthernetPort", eth, "EthernetPort"), mo("SfpModule", sfp_dn)],
            "create": None if tn else {"cls": "TnPort", "q": node.mom.qualify("TnPort") or "TnPort", "parent": bb, "id": _id(tn_dn),
                                       "dn": tn_dn, "attrs": {}},
            "next": [] if eth else [{"cls": "EthernetPort", "q": node.mom.qualify("EthernetPort") or "EthernetPort",
                                    "parent": TRANSPORT, "id": _id(tn_dn), "dn": f"{TRANSPORT},EthernetPort={_id(tn_dn)}",
                                    "attrs": {"encapsulation": tn_dn}, "why": "The Ethernet (MAC) layer on this connector"}],
            "notes": notes, "source": "ecli" if c else ("model" if tn else "layout"),
        }
        if f"{TRANSPORT},EthernetPort={_id(tn_dn)}" in mos and not eth:
            it["next"][0]["id"] = it["next"][0]["dn"] = None  # the natural id is taken: let the user name it
        items.append(it)

    # ------------------------------------------------------------- RI ports of the baseband
    ri_links: dict[str, str] = {}
    for l in by_cls.get("RiLink", []):
        a = A(l)
        for r in _refs(a.get("riPortRef1")) + _refs(a.get("riPortRef2")):
            ri_links[r] = l
    ri_names = [_id(d) for d in by_cls.get("RiPort", []) if _parent(d) == bb]
    for d in by_cls.get("SfpModule", []):
        if _parent(d) == bb and not _id(d).startswith(("TN", "IDL")) and _id(d) not in ri_names:
            ri_names.append(_id(d))
    for nm in layout.get("ri", []):
        if nm not in ri_names:
            ri_names.append(nm)

    def far_end(link: str, near: str) -> str | None:
        a = A(link)
        ends = _refs(a.get("riPortRef1")) + _refs(a.get("riPortRef2"))
        return next((x for x in ends if x != near), None)

    for nm in sorted(ri_names, key=lambda s: (len(s), s)):
        rp = f"{bb},RiPort={nm}"
        exists = rp in mos
        a = A(rp)
        sfp = sfp_facts(f"{bb},SfpModule={nm}")
        link = ri_links.get(rp)
        far = far_end(link, rp) if link else None
        far_fru = _parent(far) if far else None
        oper, avail = a.get("operationalState"), a.get("availabilityStatus") or []
        if not exists:
            text, tone = ("SFP present" if sfp and not sfp["empty"] else "no RiPort MO"), "neutral"
        elif oper == "ENABLED":
            text, tone = f"up · {a.get('transmissionStandard') or 'link'}", "good"
        else:
            text, tone = ("down" + (f" · {', '.join(map(str, avail)).lower().replace('_', ' ')}" if avail else "")), ("neutral" if not link else "critical")
        notes, nxt = [], []
        if exists and oper == "ENABLED" and not link:
            notes.append("The link is up but no RiLink is configured on it: a unit is connected that the node does not use yet.")
            nxt.append({"cls": "RiLink", "q": node.mom.qualify("RiLink") or "RiLink", "parent": EQUIP, "id": None, "dn": None,
                        "attrs": {"riPortRef2": rp}, "why": "Connect the radio on this port", "incomplete": ["riPortRef1"]})
        items.append({
            "key": f"ri:{nm}", "kind": "ri-port", "label": nm, "name": f"RI {nm}", "where": fru_label(bb), "fru": bb,
            "state": {"text": text, "tone": tone, "oper": oper, "admin": a.get("administrativeState")},
            "summary": " · ".join(x for x in [
                ("electrical cable" if sfp and sfp["electrical"] else (sfp and (sfp["model"] or sfp["vendor"]))) or ("no SFP data" if sfp else None),
                f"to {fru_label(far_fru)}" if far_fru else None] if x),
            "detail": {"sfp": sfp, "riLink": link, "farEnd": far, "farUnit": far_fru,
                       "linkRate": A(link).get("linkRate") if link else None, "transmissionStandard": a.get("transmissionStandard")},
            "modelled": exists,
            "mos": [mo("RiPort", rp), mo("SfpModule", f"{bb},SfpModule={nm}"), mo("RiLink", link, "RiLink")],
            "create": None if exists else {"cls": "RiPort", "q": node.mom.qualify("RiPort") or "RiPort", "parent": bb, "id": nm, "dn": rp, "attrs": {}},
            "next": nxt, "notes": notes, "source": "model" if exists or sfp else "layout",
        })

    # ------------------------------------------------------------- RI links
    for l in by_cls.get("RiLink", []):
        a = A(l)
        ends = _refs(a.get("riPortRef1")) + _refs(a.get("riPortRef2"))
        items.append({
            "key": f"rilink:{_id(l)}", "kind": "ri-link", "label": _id(l), "name": f"RiLink {_id(l)}", "where": "Equipment=1", "fru": None,
            "state": {"text": (a.get("operationalState") or "").lower() or "unknown", "tone": _tone(a.get("operationalState")), "oper": a.get("operationalState")},
            "summary": " ↔ ".join(f"{fru_label(_parent(e))} {_id(e)}" for e in ends) + (f" · {a.get('linkRate') / 1000:g} Gbit/s" if isinstance(a.get("linkRate"), (int, float)) and a.get("linkRate") else ""),
            "detail": {"ends": ends, "linkRate": a.get("linkRate"), "transportType": a.get("transportType")},
            "modelled": True, "mos": [mo("RiLink", l)] + [mo("RiPort", e) for e in ends],
            "create": None, "next": [], "notes": [] if all(e in mos for e in ends) else ["An end of this link points to an RiPort that does not exist."],
            "source": "model",
        })

    # ------------------------------------------------------------- units: radios, IRU, RD, SUP, baseband
    seen_frus = set()
    for f in frus:
        seen_frus.add(f)
        a = A(f)
        p = product(f)
        r = lh_by_ldn.get(f)
        model = (p["model"] or "").lower()
        hwt = (p["name"] or (r or {}).get("hwType") or "").lower()
        kind = "baseband" if f == bb else "iru" if "iru" in hwt or model == "iru" else "radio-dot" if model == "rd" or hwt.startswith("rd ") \
            else "radio" if model in ("radio", "rru", "air") or hwt.startswith(("radio", "rru", "air", "aas")) else "support" if model == "sup" else "unit"
        kids = [d for d in mos if _parent(d) == f]
        rf = sorted(d for d in kids if _cls(d) == "RfPort")
        ri = sorted(d for d in kids if _cls(d) == "RiPort")
        links = sorted({ri_links[x] for x in ri if x in ri_links})
        bb_ports = sorted({far_end(l, x) for x in ri for l in [ri_links.get(x)] if l} - {None})
        oper = a.get("operationalState")
        notes, nxt = [], []
        if kind in ("radio", "iru") and not links:
            notes.append("No RiLink connects this unit to the baseband.")
            nxt.append({"cls": "RiLink", "q": node.mom.qualify("RiLink") or "RiLink", "parent": EQUIP, "id": None, "dn": None,
                        "attrs": {"riPortRef1": ri[0]} if ri else {}, "why": "Connect this unit to a baseband RI port", "incomplete": ["riPortRef2"]})
        if kind == "radio" and not rf:
            notes.append("No RfPort MO on this radio: sectors cannot use it until its RF ports are created.")
            nxt.append({"cls": "RfPort", "q": node.mom.qualify("RfPort") or "RfPort", "parent": f, "id": "A", "dn": f"{f},RfPort=A", "attrs": {},
                        "why": "RF (antenna) connector of the radio"})
        if lh_rows and kind != "baseband" and not r and oper != "ENABLED":
            notes.append("Configured but not seen by the baseband (not in lhlist).")
        free_rf = [d for d in rf if not _refs(A(d).get("reservedBy"))]
        items.append({
            "key": f"unit:{_id(f)}", "kind": kind, "label": _id(f), "name": p["name"] or (r or {}).get("hwType") or _id(f),
            "where": "Equipment=1" + (f" · via {', '.join(_id(x) for x in bb_ports)}" if bb_ports else ""), "fru": f,
            "state": {"text": ((oper or "").lower() or "unknown") + (" · locked" if a.get("administrativeState") == "LOCKED" else ""),
                      "tone": _tone(oper, a.get("administrativeState")), "oper": oper, "admin": a.get("administrativeState")},
            "summary": " · ".join(x for x in [p["number"] and f"{p['number']} {p['revision'] or ''}".strip(),
                                               (r or {}).get("linkHandler"), f"RF {', '.join(_id(x) for x in rf)}" if rf else None,
                                               f"{len(free_rf)} RF port{'s' if len(free_rf) != 1 else ''} free" if rf else None] if x),
            "detail": {"product": p, "linkHandler": (r or {}).get("linkHandler"), "rfPorts": rf, "riPorts": ri, "riLinks": links,
                       "baseband": bb_ports, "freeRfPorts": free_rf,
                       "rdiPorts": sorted(d for d in kids if _cls(d) == "RdiPort")},
            "modelled": True, "mos": [mo("FieldReplaceableUnit", f)] + [mo("RiLink", l) for l in links],
            "create": None, "next": nxt, "notes": notes, "source": "lhlist" if r else "model",
        })
    # radios the baseband sees that have no FieldReplaceableUnit MO
    n_unknown = 0
    for r in lh_rows:
        ldn = r.get("ldn")
        if ldn and ldn in mos:
            continue
        if not r.get("linkHandler"):
            continue  # the baseband itself
        n_unknown += 1
        hwt = r.get("hwType") or "Unit"
        prefix = "IRU" if hwt.upper().startswith("IRU") else "RD" if hwt.upper().startswith("RD") else "Radio"
        used = {_id(f) for f in frus}
        k = 1
        while f"{prefix}-{k}" in used:
            k += 1
        fid = f"{prefix}-{k}"
        items.append({
            "key": f"lh:{r['linkHandler']}", "kind": "iru" if prefix == "IRU" else "radio-dot" if prefix == "RD" else "radio",
            "label": r["linkHandler"], "name": hwt, "where": "connected to the baseband", "fru": None,
            "state": {"text": "seen by the baseband · not configured", "tone": "warning"},
            "summary": " · ".join(x for x in [f"{r.get('productNumber') or ''} {r.get('productRevision') or ''}".strip() or None, r["linkHandler"]] if x),
            "detail": {"lhlist": {k2: v for k2, v in r.items() if k2 != "serial"}},
            "modelled": False, "mos": [mo("FieldReplaceableUnit", ldn if ldn else None, "FieldReplaceableUnit")],
            "create": {"cls": "FieldReplaceableUnit", "q": node.mom.qualify("FieldReplaceableUnit") or "FieldReplaceableUnit",
                       "parent": EQUIP, "id": fid, "dn": f"{EQUIP},FieldReplaceableUnit={fid}", "attrs": {}},
            "next": [{"cls": "RiLink", "q": node.mom.qualify("RiLink") or "RiLink", "parent": EQUIP, "id": None, "dn": None, "attrs": {},
                      "why": "Connect the unit to a baseband RI port", "incomplete": ["riPortRef1", "riPortRef2"]}],
            "notes": ["Create a FieldReplaceableUnit for it, then its RiPort/RfPort children and a RiLink to the baseband RI port."],
            "source": "lhlist",
        })

    # ------------------------------------------------------------- RF / RDI ports (antenna and dot connectors)
    for d in by_cls.get("RfPort", []):
        a = A(d)
        rb = _refs(a.get("reservedBy"))
        items.append({
            "key": f"rf:{_id(_parent(d))}/{_id(d)}", "kind": "rf-port", "label": _id(d), "name": f"RF {_id(d)}",
            "where": fru_label(_parent(d)), "fru": _parent(d),
            "state": {"text": ((a.get("operationalState") or "").lower() or "unknown") + (" · free" if not rb else ""), "tone": _tone(a.get("operationalState"), a.get("administrativeState")),
                      "oper": a.get("operationalState")},
            "summary": " · ".join(x for x in [_s(a.get("dlFrequencyRanges")) or None, f"used by {', '.join(_id(x) for x in rb)}" if rb else "not used by any RfBranch"] if x),
            "detail": {"reservedBy": rb, "vswr": a.get("vswrValue")}, "modelled": True, "mos": [mo("RfPort", d)],
            "create": None, "next": [], "notes": [], "source": "model",
        })
    for d in by_cls.get("RdiPort", []):
        a = A(d)
        remote = _refs(a.get("remoteRdiPortRef"))
        if not remote and a.get("operationalState") != "ENABLED":
            continue  # unused dot ports of an IRU: noise
        items.append({
            "key": f"rdi:{_id(_parent(d))}/{_id(d)}", "kind": "rdi-port", "label": _id(d), "name": f"RDI {_id(d)}",
            "where": fru_label(_parent(d)), "fru": _parent(d),
            "state": {"text": (a.get("operationalState") or "").lower() or "unknown", "tone": _tone(a.get("operationalState")), "oper": a.get("operationalState")},
            "summary": f"to {fru_label(_parent(remote[0]))}" if remote else "", "detail": {"remote": remote},
            "modelled": True, "mos": [mo("RdiPort", d)], "create": None, "next": [], "notes": [], "source": "model",
        })

    # ------------------------------------------------------------- SFP modules away from the baseband TN/RI loops
    covered = {m["dn"] for x in items if x["kind"] in ("tn-port", "ri-port") for m in x["mos"] if m["role"] == "SfpModule"}
    for d in by_cls.get("SfpModule", []):
        if d in covered:
            continue
        port_dns = [f"{_parent(d)},{c}={_id(d)}" for c in ("RiPort", "TnPort", "RdiPort", "DiPort")]
        port = next((x for x in port_dns if x in mos), None)
        s = sfp_facts(d) or {}
        items.append({
            "key": f"sfp:{_id(_parent(d))}/{_id(d)}", "kind": "sfp", "label": _id(d), "name": f"SFP {_id(d)}",
            "where": fru_label(_parent(d)), "fru": _parent(d),
            "state": {"text": (s.get("oper") or "").lower() or "unknown", "tone": _tone(s.get("oper")), "oper": s.get("oper")},
            "summary": "electrical cable" if s.get("electrical") else (s.get("model") or s.get("vendor") or "no SFP data"),
            "detail": {"sfp": s, "port": port}, "modelled": bool(port),
            "mos": [mo("SfpModule", d), mo("Port", port or port_dns[0], _cls(port) if port else "RiPort")],
            "create": None if port else {"cls": "RiPort", "q": node.mom.qualify("RiPort") or "RiPort", "parent": _parent(d), "id": _id(d),
                                         "dn": port_dns[0], "attrs": {}},
            "next": [], "notes": [] if port else ["An SFP is plugged in here but the port it sits in has no MO."], "source": "model",
        })

    # ------------------------------------------------------------- sync: SYNC port, GPS receiver, clock references
    tsio_on: dict[str, str] = {}
    for c in ("TimeSyncIO", "FrequencySyncIO"):
        for d in by_cls.get(c, []):
            for r in _refs(A(d).get("encapsulation")):
                tsio_on[r] = d
    ref_on: dict[str, str] = {}
    for d in by_cls.get("RadioEquipmentClockReference", []):
        for r in _refs(A(d).get("encapsulation")):
            ref_on[r] = d
    for d in by_cls.get("SyncPort", []):
        a = A(d)
        io = tsio_on.get(d)
        ref = ref_on.get(io) if io else None
        nxt = []
        if not io:
            nxt.append({"cls": "TimeSyncIO", "q": node.mom.qualify("TimeSyncIO") or "TimeSyncIO", "parent": SYNC, "id": "1",
                        "dn": f"{SYNC},TimeSyncIO=1" if f"{SYNC},TimeSyncIO=1" not in mos else None, "attrs": {"encapsulation": d},
                        "why": "Time/phase input from the GPS receiver on this port"})
        elif not ref:
            rec = next((x for x in by_cls.get("RadioEquipmentClock", [])), f"{SYNC},RadioEquipmentClock=1")
            nxt.append({"cls": "RadioEquipmentClockReference", "q": node.mom.qualify("RadioEquipmentClockReference") or "RadioEquipmentClockReference",
                        "parent": rec, "id": None, "dn": None, "attrs": {"encapsulation": io, "priority": 1},
                        "why": "Use this input as a clock reference"})
        items.append({
            "key": f"sync:{_id(d)}", "kind": "sync-port", "label": _id(d), "name": f"{_id(d)} port", "where": fru_label(_parent(d)), "fru": _parent(d),
            "state": {"text": (a.get("operationalState") or "").lower() or "unknown", "tone": _tone(a.get("operationalState")), "oper": a.get("operationalState")},
            "summary": " · ".join(x for x in [f"used by {_cls(io)}={_id(io)}" if io else "no sync input configured", f"clock reference {_id(ref)}" if ref else None] if x),
            "detail": {"io": io, "reference": ref}, "modelled": True,
            "mos": [mo("SyncPort", d), mo("TimeSyncIO", io, "TimeSyncIO"), mo("RadioEquipmentClockReference", ref, "RadioEquipmentClockReference")],
            "create": None, "next": nxt, "notes": [], "source": "model",
        })
    if st.gps:
        g = st.gps
        sp = next((d for d in by_cls.get("SyncPort", []) if _parent(d) == bb), None)
        io = tsio_on.get(sp) if sp else None
        ref = ref_on.get(io) if io else None
        operational = "operational" in (g.get("state") or "").lower()
        items.append({
            "key": "gnss:gps", "kind": "gnss", "label": "GPS", "name": g.get("product") or "GPS receiver", "where": f"{fru_label(bb)} · {_id(sp) if sp else 'SYNC'} port",
            "fru": bb, "state": {"text": (g.get("state") or "unknown").lower(), "tone": "good" if operational else "warning"},
            "summary": " · ".join(x for x in [f"{g.get('productNumber') or ''} {g.get('productRevision') or ''}".strip() or None,
                                               f"antenna {g['antenna'].lower()}" if g.get("antenna") else None] if x),
            "detail": {k: v for k, v in g.items()}, "modelled": bool(io and ref),
            "mos": [mo("SyncPort", sp, "SyncPort"), mo("TimeSyncIO", io, "TimeSyncIO"), mo("RadioEquipmentClockReference", ref, "RadioEquipmentClockReference")],
            "create": None if io else ({"cls": "TimeSyncIO", "q": node.mom.qualify("TimeSyncIO") or "TimeSyncIO", "parent": SYNC, "id": "1",
                                        "dn": f"{SYNC},TimeSyncIO=1", "attrs": {"encapsulation": sp}} if sp else None),
            "next": [] if ref or not io else [{"cls": "RadioEquipmentClockReference", "q": node.mom.qualify("RadioEquipmentClockReference") or "RadioEquipmentClockReference",
                                               "parent": next(iter(by_cls.get("RadioEquipmentClock", [])), f"{SYNC},RadioEquipmentClock=1"), "id": None, "dn": None,
                                               "attrs": {"encapsulation": io, "priority": 1}, "why": "Use the GPS as a clock reference"}],
            "notes": [], "source": "coli",
        })

    # ------------------------------------------------------------- EC ports, support units, cabinets, other inventory
    for d in by_cls.get("EcPort", []):
        a = A(d)
        items.append({
            "key": f"ec:{_id(_parent(d))}/{_id(d)}", "kind": "ec-port", "label": _id(d), "name": f"EC port {_id(d)}", "where": fru_label(_parent(d)),
            "fru": _parent(d), "state": {"text": (a.get("operationalState") or "").lower() or "unknown", "tone": _tone(a.get("operationalState")), "oper": a.get("operationalState")},
            "summary": f"hub position {a.get('hubPosition')}" if a.get("hubPosition") else "", "detail": {"ecBus": a.get("ecBusRef")},
            "modelled": True, "mos": [mo("EcPort", d)], "create": None, "next": [], "notes": [], "source": "model",
        })
    known = {x["fru"] for x in items if x.get("fru")} | {m["dn"] for x in items for m in x["mos"] if m.get("dn")}
    for h in by_cls.get("HwItem", []):
        a = A(h)
        refs = _refs(a.get("equipmentMoRef"))
        if refs and all(r in known for r in refs):
            continue
        p = product(refs[0]) if refs else {"name": _s(a.get("hwCapability")) or _s(a.get("hwModel")), "number": None, "revision": None}
        present = [r for r in refs if r in mos]
        items.append({
            "key": f"hw:{_id(h)}", "kind": (_s(a.get("hwType")) or "item").lower().replace("unit", "-unit").strip("-"),
            "label": _id(refs[0]) if refs else _id(h), "name": p["name"] or _s(a.get("hwName")) or "Hardware item",
            "where": refs[0].split(",", 2)[-1] if refs else "HwInventory", "fru": None,
            "state": {"text": "in the inventory", "tone": "neutral"},
            "summary": " · ".join(x for x in [p.get("number"), p.get("revision")] if x),
            "detail": {"hwItem": h, "equipment": refs}, "modelled": bool(present) or not refs,
            "mos": [mo(_cls(r), r) for r in refs] or [mo("HwItem", h)], "create": None, "next": [],
            "notes": [] if present or not refs else ["The inventory lists this item but the MO it points to does not exist."], "source": "inventory",
        })

    order = {"tn-port": 0, "ri-port": 1, "ri-link": 2, "baseband": 3, "radio": 4, "iru": 5, "radio-dot": 6, "support": 7, "unit": 8,
             "rf-port": 9, "rdi-port": 10, "sfp": 11, "sync-port": 12, "gnss": 13, "ec-port": 14}
    items.sort(key=lambda x: (order.get(x["kind"], 20), x["key"]))
    unmodelled = [x for x in items if not x["modelled"]]
    by_kind: dict[str, int] = defaultdict(int)
    for x in items:
        by_kind[x["kind"]] += 1
    return {"ts": time.time(), "baseband": bb, "basebandName": bb_name, "items": items,
            "summary": {"total": len(items), "unmodelled": len(unmodelled), "byKind": dict(by_kind),
                        "creatable": sum(1 for x in items if x.get("create")), "unknownUnits": n_unknown},
            "index_ts": node.index.ts}


# =================================================================== API
@router.get("/hardware")
def hardware(request: Request, refresh: bool = False, wait: float | None = None):
    """Physical ports and units, each marked modelled or not, with what to create for the
    unmodelled ones. ``refresh=1`` re-reads the CLI now; ``wait`` caps how long to wait for it."""
    rt = request.state.rt
    if not rt.node.index.ts:
        return {"items": [], "summary": {"total": 0, "unmodelled": 0, "byKind": {}}, "error": "the MO index is not loaded yet",
                "cli": {"ts": None, "age": None, "refreshing": False, "sources": []}}
    return snapshot(rt, refresh=refresh, wait=None if wait is None else max(0.0, min(wait, 30.0)))
