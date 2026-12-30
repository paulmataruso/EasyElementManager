"""Configuration change reports and change detection.

A report compares two full configurations of the node, A (before) and B (after). Either can be:
  * a fresh read of the node ("running now": node.refresh_index, saved as a snapshot so the report can be repeated),
  * a saved configuration (a snapshot read on request, pinned, with a name and a note),
  * an automatic snapshot (start, schedule, manual refresh), or the snapshot taken when this manager created a node
    backup (the manager's own read right after the backup, not the backup file's contents),
  * an imported JSON export (the format the snapshot export writes: {"ts", "mos": {dn: {"q", "a"}}}).
Each change is grouped by area (AREAS) and matched to the journal entries made between the two reads: an entry
that touched the MO (and the attribute, where its request says) explains it; changes nothing explains were made
outside this manager (moshell, Element Manager, ENM, or the node itself). Values the node updates by itself
(NODE_SELF) are hidden unless asked for.

Detection: after each automatic snapshot, the new snapshot is compared with the last one checked, and the
configuration changes no journal entry explains are recorded (table config_changes) and announced on the event
socket. It needs no node read beyond the automatic snapshot. Per-device setting in kv `changes.detect` (default on).

Everything here reads from the node only.
"""

import csv
import gzip
import html
import io
import json
import logging
import os
import re
import secrets
import threading
import time
from pathlib import Path

from fastapi import APIRouter, Depends, File, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel

from . import db
from .api import guard, S
from .devices import current_user, device_ctx
from .node import PROGRESS_ATTRS, _dn_sort_key

log = logging.getLogger("changes")
router = APIRouter(prefix="/api/changes", dependencies=[Depends(device_ctx)])

# --------------------------------------------------------------------------------------------- areas
# First match wins. Patterns are matched against the DN without "ManagedElement=1," (ManagedElement=1 itself is "").
AREAS: list[tuple[str, str, list[str]]] = [
    ("sync", "Synchronization & time", [
        r"^Transport=1,Synchronization=", r"^Transport=1,Ptp=", r"^SystemFunctions=1,SysM=1,(TimeM|NtpServer)=",
        r"^NodeSupport=1,TimeSettings=", r",TimeSyncIO="]),
    ("security", "Security & users", [
        r"^SystemFunctions=1,SecM=", r"^SystemFunctions=1,SysM=1,(Cli|CliSsh|CliTls|NetconfSsh|NetconfTls|HttpM|FileTPM)="]),
    ("software", "Software & licences", [
        r"^SystemFunctions=1,(SwM|SwInventory|Lm)=", r"^NodeSupport=1,LicenseSupport="]),
    ("nr", "NR", [r"^GNB(DU|CUCP|CUUP)Function=", r"^NodeSupport=1,NRSectorCarrier"]),
    ("lte", "LTE radio", [
        r"^ENodeBFunction=", r"^NodeSupport=1,(SectorEquipmentFunction|RadioPowerOverbooking|PowerSaving)="]),
    ("hardware", "Hardware & equipment", [
        r"^Equipment=", r"^EquipmentSupportFunction=", r"^SystemFunctions=1,HwInventory=",
        r"^NodeSupport=1,(EquipmentDiscovery|CpriLinkSupervision|MpClusterHandling)="]),
    ("transport", "Transport", [r"^Transport=", r"^SystemFunctions=1,SysM=1,(OamAccessPoint|OamTrafficClass)="]),
    ("system", "System", [r"^$", r"^SystemFunctions=", r"^NodeSupport="]),
]
OTHER = ("other", "Other")
AREA_LABEL = {k: label for k, label, _ in AREAS} | {OTHER[0]: OTHER[1]}
AREA_ORDER = [k for k, _, _ in AREAS] + [OTHER[0]]
_AREA_RX = [(k, [re.compile(p) for p in pats]) for k, _, pats in AREAS]


def area_of(dn: str) -> str:
    short = "" if dn == "ManagedElement=1" else dn.replace("ManagedElement=1,", "", 1)
    for k, rxs in _AREA_RX:
        if any(r.search(short) for r in rxs):
            return k
    return OTHER[0]


# ------------------------------------------------------------------------------- node-updated values
# Values the node changes on its own, hidden from reports and detection unless asked for. Found by comparing the
# 52 consecutive full reads of this node (24-26 Dec 2026): no configuration (non-readOnly) attribute changed without
# a journal entry; these changed by themselves (state attributes, so they matter when state is included), and the
# node adds and removes FmAlarm MOs as alarms raise and clear. (class, attribute); "*" = any; None = the MO itself.
# Beyond this list, compare() also hides the bare appearance/disappearance of any MO the model marks systemCreated
# when it carries no configuration attributes (e.g. PmUlInterferenceReport, which the node creates per RF branch):
# the node owns those instances' life cycle, so their add/remove is node self-management, not an operator change.
NODE_SELF: dict[tuple[str, str | None], str] = {
    ("FmAlarm", None): "active alarm: the node adds and removes it",
    ("FmAlarm", "*"): "active alarm details",
    ("ManagedElement", "localDateTime"): "node clock",
    ("DateAndTime", "localDateTime"): "node clock",
    ("Fm", "lastChanged"): "alarm list time stamp",
    ("Fm", "lastSequenceNo"): "alarm sequence number",
    ("Fm", "totalActive"): "alarm count",
    ("Fm", "sumCritical"): "alarm count",
    ("Fm", "sumMajor"): "alarm count",
    ("Fm", "sumMinor"): "alarm count",
    ("Fm", "sumWarning"): "alarm count",
    ("RfPort", "vswrValue"): "measured VSWR",
    ("Climate", "cabinetTemperature"): "measured temperature",
    ("HwInventory", "timeOfLatestInvChange"): "inventory date",
    ("Lm", "lastLicenseInventoryRefresh"): "licence inventory date",
    **{("*", a): "action progress report" for a in PROGRESS_ATTRS},
}


def node_self(cls: str, attr: str | None) -> str | None:
    if attr is None:
        return NODE_SELF.get((cls, None))
    return NODE_SELF.get((cls, attr)) or NODE_SELF.get((cls, "*")) or NODE_SELF.get(("*", attr))


# --------------------------------------------------------------------------------------- console entries
# moshell commands that only read; a journaled moshell line with anything else could have changed the configuration
MOSHELL_READ = {
    "lt", "st", "lst", "alt", "ala", "al", "lga", "lgd", "lg", "lgo", "lge", "lgf", "lgv", "lgs", "get", "hget",
    "kget", "pget", "lget", "sget", "pr", "lpr", "lk", "llk", "inv", "invh", "invxr", "invl", "cabx", "cab", "cvls",
    "cvcu", "mom", "momt", "pst", "pmr", "pmx", "pmom", "hc", "uv", "h", "help", "q", "quit", "exit", "wait",
    "l+", "l-", "lmid", "dcg", "ue", "lgm",
}
_RPC_WRITE = re.compile(r"<\s*(\w+:)?(edit-config|copy-config|delete-config|commit|action|cancel-commit|discard-changes)\b")


def _console_possible(e: dict) -> bool:
    """A cli/rpc journal entry that could have changed the configuration."""
    if e["kind"] == "rpc":
        return bool(_RPC_WRITE.search(e.get("xml") or ""))
    s = e.get("summary") or ""
    if s.startswith("moshell: "):
        cmds = ((e.get("request") or {}).get("commands") or s[9:]).split(";")
        verbs = [c.strip().split()[0].lower() for c in cmds if c.strip()]
        return any(v not in MOSHELL_READ for v in verbs)
    return True   # terminals (commands typed in them are not journaled) and COLI commands outside the catalogue


# ------------------------------------------------------------------------------------------- sources
IMPORT_RX = re.compile(r"imp-[0-9T]+-[0-9a-f]{6}")
_reports: dict[tuple, dict] = {}          # (device, a, b, state) -> report rows (small LRU)
_reports_lock = threading.Lock()


def _imp_dir(rt) -> Path:
    d = Path(rt.dir) / "changes" / "imported"
    d.mkdir(parents=True, exist_ok=True)
    return d


def kind_of(meta: dict) -> str:
    if meta.get("reason") == "imported":
        return "imported"
    if meta.get("pinned"):
        return "saved"
    if meta.get("backup"):
        return "backup"
    return "auto"


def _public(meta: dict) -> dict:
    m = {k: v for k, v in meta.items() if k not in ("mos",)}
    m["kind"] = kind_of(meta)
    return m


def list_sources(rt) -> list[dict]:
    out = [_public(m) for m in rt.node.list_snapshots()]
    for p in _imp_dir(rt).glob("*.meta.json"):
        try:
            out.append(_public(json.loads(p.read_text())))
        except Exception:
            pass
    out.sort(key=lambda x: x.get("ts") or 0, reverse=True)
    return out


def source_meta(rt, sid: str) -> dict:
    if IMPORT_RX.fullmatch(sid):
        p = _imp_dir(rt) / f"{sid}.meta.json"
    elif re.fullmatch(r"[0-9T]+", sid):
        p = rt.node.snap_dir / f"{sid}.meta.json"
    else:
        raise ValueError("bad configuration id")
    if not p.exists():
        raise FileNotFoundError(f"configuration {sid} not found (deleted, or removed by snapshot housekeeping)")
    return json.loads(p.read_text())


def load_mos(rt, sid: str) -> dict:
    if IMPORT_RX.fullmatch(sid):
        return json.loads(gzip.decompress((_imp_dir(rt) / f"{sid}.json.gz").read_bytes()))["mos"]
    return rt.node.load_snapshot(sid)["mos"]


def label_of(meta: dict) -> str:
    k = kind_of(meta)
    t = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(meta.get("ts") or 0))
    if k == "saved":
        return f"Saved: {meta.get('label') or 'unnamed'} ({t})"
    if k == "backup":
        return f"{meta.get('label') or 'Node backup'} ({t})"
    if k == "imported":
        return f"Imported: {meta.get('label') or meta.get('file') or 'file'} (taken {t})"
    if meta.get("reason") == "report":
        return f"Running configuration read at {t}"
    return f"Snapshot {t} ({meta.get('reason')})"


# ------------------------------------------------------------------------------------------- values
def _norm(v):
    return None if v is None or v == [] else v


def _canon(v) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"))


def deep_diff(a, b, path: str = "", out: list | None = None, limit: int = 24) -> list[dict]:
    """Leaf-level differences between two struct/sequence values: [{path, before, after}] or {path, note}."""
    out = [] if out is None else out
    if len(out) >= limit or _canon(a) == _canon(b):
        return out
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            deep_diff(a.get(k), b.get(k), f"{path}.{k}" if path else k, out, limit)
    elif isinstance(a, list) and isinstance(b, list):
        ca, cb = [_canon(x) for x in a], [_canon(x) for x in b]
        if sorted(ca) == sorted(cb):
            out.append({"path": path or "value", "note": "same items, other order"})
        elif len(a) == len(b) and all(isinstance(x, dict) for x in a + b):
            for i, (x, y) in enumerate(zip(a, b)):
                deep_diff(x, y, f"{path}[{i + 1}]", out, limit)
        else:
            rest = list(cb)
            for x, c in zip(a, ca):
                if c in rest:
                    rest.remove(c)
                else:
                    out.append({"path": f"{path}[−]" if path else "removed item", "before": x, "after": None})
            rest_a = list(ca)
            for y, c in zip(b, cb):
                if c in rest_a:
                    rest_a.remove(c)
                else:
                    out.append({"path": f"{path}[+]" if path else "added item", "before": None, "after": y})
    else:
        out.append({"path": path or "value", "before": a, "after": b})
    return out[:limit]


def vtext(v, depth: int = 0) -> str:
    """Readable one-line text of a value (CSV, HTML)."""
    if v is None:
        return "unset"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, list):
        if not v:
            return "empty"
        sep = "; " if any(isinstance(x, (dict, list)) for x in v) else ", "
        return "[" + sep.join(vtext(x, depth + 1) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ", ".join(f"{k}: {vtext(x, depth + 1)}" for k, x in v.items()) + "}"
    s = str(v)
    return s.replace("ManagedElement=1,", "") if s.startswith("ManagedElement=1,") else s


def _secret(mom, q: str | None, k: str) -> bool:
    t = ((mom.attr(q, k) or {}).get("type") or {}) if mom else {}
    return t.get("kind") == "password" or bool(re.search(r"pass(word|wd|phrase)$", k, re.I))


MASK = "********"


def _short_desc(d: str | None) -> str | None:
    if not d:
        return None
    d = re.sub(r"\s+", " ", d).strip()
    return d if len(d) <= 400 else d[:400] + "…"


# ------------------------------------------------------------------------------------------- compare
def _config_only_source(mom, mos: dict) -> bool:
    """True when a configuration holds no state attributes (an export made with 'configuration only')."""
    seen = 0
    for v in mos.values():
        for k in v.get("a", {}):
            ad = mom.attr(v.get("q"), k)
            if ad and ad.get("readOnly"):
                return False
        seen += 1
        if seen > 400:
            break
    return True


def compare_mos(mom, sa: dict, sb: dict, include_state: bool = False, partial_state: bool = False) -> list[dict]:
    """Rows of differences between two {dn: {q, a}} maps. partial_state: one side has no state attributes, so a
    state attribute counts only where both sides have it."""
    rows: list[dict] = []
    keys: dict[str, str | None] = {}

    def key_attr(q):
        if q not in keys:
            keys[q] = mom.key_of(q) if mom else None
        return keys[q]

    def cfg_attrs(q, attrs: dict) -> dict:
        out = {}
        for k, v in attrs.items():
            if _norm(v) is None or v == "" or k == key_attr(q):
                continue
            ad = mom.attr(q, k) if mom else None
            if ad is None or (ad.get("readOnly") and not include_state):
                continue
            out[k] = MASK if _secret(mom, q, k) else v
        return out

    for dn in sorted(set(sa) | set(sb), key=_dn_sort_key):
        x, y = sa.get(dn), sb.get(dn)
        if x is None or y is None:
            mo = y if x is None else x
            q = mo.get("q")
            rows.append({"kind": "added" if x is None else "removed", "dn": dn, "q": q, "attr": None,
                         "attrs": cfg_attrs(q, mo.get("a") or {})})
            continue
        q = y.get("q") or x.get("q")
        aa, bb = x.get("a") or {}, y.get("a") or {}
        for k in sorted(set(aa) | set(bb)):
            va, vb = _norm(aa.get(k)), _norm(bb.get(k))
            if va == vb or k == key_attr(q):
                continue
            ad = mom.attr(q, k) if mom else None
            state = ad is None or bool(ad.get("readOnly"))
            if state and (not include_state or (partial_state and (k not in aa or k not in bb))):
                continue
            secret = _secret(mom, q, k)
            r = {"kind": "set", "dn": dn, "q": q, "attr": k, "state": state,
                 "before": MASK if secret and va is not None else va,
                 "after": MASK if secret and vb is not None else vb}
            if secret:
                r["secret"] = True
            elif isinstance(va, (dict, list)) or isinstance(vb, (dict, list)):
                r["detail"] = deep_diff(va, vb)
            rows.append(r)
    return rows


def _journal_window(lo: dict, hi: dict) -> tuple[float, float]:
    # an entry made while the older read ran may or may not be in it; reads without a recorded duration: 120 s
    start = (lo.get("ts") or 0) - (lo.get("read_s") or 120) - 5
    return start, (hi.get("ts") or 0) + 5


def journal_entries(t0: float, t1: float) -> list[dict]:
    rows = db.query("SELECT id, ts, user, kind, summary, comment, request, ok, undo_of, "
                    "CASE WHEN kind='rpc' THEN xml END AS xml FROM journal WHERE ts > ? AND ts <= ? ORDER BY ts",
                    (t0, t1))
    for r in rows:
        try:
            r["request"] = json.loads(r["request"]) if r.get("request") else None
        except ValueError:
            r["request"] = None
    return rows


def _same(want, got) -> bool | None:
    """Does a journaled value match the value read? None when they cannot be compared (structs, masked)."""
    if isinstance(want, (dict, list)) or isinstance(got, (dict, list)) or want == MASK or got == MASK:
        return None
    return str(_norm(want)).lower() == str(_norm(got)).lower()


def attribute(rows: list[dict], entries: list[dict], reversed_: bool = False) -> None:
    """Set row["who"] = {by: manager|console|outside, entries: [ids], note}.

    An edit explains a change of an attribute it set, an MO it created or deleted (and the MOs under it); an action
    explains changes of its own MO, MOs created or deleted under it and state under it. reversed_: A is newer than
    B, so "added" means deleted in time and the value the journal set is A's."""
    edits = [e for e in entries if e["kind"] == "edit" and e["ok"] and isinstance(e.get("request"), list)]
    actions = [e for e in entries if e["kind"] == "action" and isinstance(e.get("request"), dict)]
    console = [e["id"] for e in entries if e["kind"] in ("cli", "rpc") and _console_possible(e)]
    for r in rows:
        dn, attr = r["dn"], r.get("attr")
        kind = {"added": "removed", "removed": "added"}.get(r["kind"], r["kind"]) if reversed_ else r["kind"]
        newer = r.get("before") if reversed_ else r.get("after")
        hits: list[int] = []
        related: list[int] = []
        last_val = None
        for e in edits:
            for c in e["request"]:
                cdn, op = c.get("dn"), c.get("op")
                if not cdn:
                    continue
                under = dn == cdn or dn.startswith(cdn + ",")
                if kind == "set":
                    attrs = c.get("attrs") or {}
                    if cdn == dn and op == "set" and attr in attrs:
                        hits.append(e["id"])
                        last_val = ("v", attrs[attr], e["id"])
                    elif cdn == dn and op == "create":
                        hits.append(e["id"])
                        last_val = ("v", attrs[attr], e["id"]) if attr in attrs else last_val
                    elif cdn == dn:
                        related.append(e["id"])
                elif kind == "added" and op == "create" and under:
                    hits.append(e["id"])
                elif kind == "removed" and op == "delete" and under:
                    hits.append(e["id"])
        for e in actions:
            adn = e["request"].get("dn") or ""
            if adn and (dn == adn or (dn.startswith(adn + ",") and (kind != "set" or r.get("state")))):
                hits.append(e["id"])
        if r.get("state") and not hits:
            hits = related                 # state that follows an edit of its MO (operOperatingMode after admOperatingMode)
        hits = sorted(set(hits))
        who: dict = {"by": "manager" if hits else "console" if console else "outside", "entries": hits}
        if hits and last_val and _same(last_val[1], newer) is False:
            who = {"by": "console" if console else "outside", "entries": hits,
                   "note": f"journal #{last_val[2]} set {vtext(last_val[1])}; the node shows {vtext(newer)}"}
        if who["by"] == "console":
            who["console"] = console
        if not hits and related:
            who["related"] = sorted(set(related))
        r["who"] = who


def compare(rt, a: str, b: str, include_state: bool = False) -> dict:
    """The full report A -> B."""
    node = rt.node
    node.require()
    if a == b:
        raise ValueError("choose two different configurations")
    ma, mb = source_meta(rt, a), source_meta(rt, b)
    ck = (rt.id, a, b, include_state)
    with _reports_lock:
        cached = _reports.get(ck)
    if cached is None:
        sa, sb = load_mos(rt, a), load_mos(rt, b)
        mom = node.mom
        partial = include_state and (ma.get("config_only") or mb.get("config_only")) or False
        rows = compare_mos(mom, sa, sb, include_state, bool(partial))
        lo, hi = (ma, mb) if (ma.get("ts") or 0) <= (mb.get("ts") or 0) else (mb, ma)
        t0, t1 = _journal_window(lo, hi)
        entries = journal_entries(t0, t1)
        attribute(rows, entries, reversed_=lo is mb)
        for i, r in enumerate(rows):
            cls = mom.simple(r["q"]) if (mom and r.get("q")) else (r["dn"].rsplit(",", 1)[-1].split("=")[0])
            r["n"] = i + 1
            r["cls"] = cls
            r["area"] = area_of(r["dn"])
            why = node_self(cls, r.get("attr"))
            if (not why and r["kind"] in ("added", "removed") and not r.get("attrs")
                    and mom and (mom.cls(r["q"]) or {}).get("systemCreated")):
                why = "system-created MO: the node adds and removes it on its own"
            if why:
                r["hidden"] = why
            if r.get("attr"):
                r["desc"] = _short_desc((mom.attr(r["q"], r["attr"]) or {}).get("description") if mom else None)
            else:
                r["desc"] = _short_desc((mom.cls(r["q"]) or {}).get("description") if mom else None)
        cached = {"rows": rows, "window": [t0, t1], "partial_state": bool(partial),
                  "journal": {e["id"]: {k: e.get(k) for k in ("id", "ts", "user", "kind", "summary", "comment", "ok", "undo_of")}
                              for e in entries}}
        with _reports_lock:
            _reports[ck] = cached
            while len(_reports) > 8:
                _reports.pop(next(iter(_reports)))
    rows = cached["rows"]
    shown = [r for r in rows if not r.get("hidden")]
    by_area: dict[str, int] = {}
    by_who = {"manager": 0, "console": 0, "outside": 0}
    for r in shown:
        by_area[r["area"]] = by_area.get(r["area"], 0) + 1
        by_who[r["who"]["by"]] += 1
    used = sorted({i for r in rows for i in r["who"]["entries"] + r["who"].get("console", []) + r["who"].get("related", [])})
    return {
        "a": {**_public(ma), "title": label_of(ma)}, "b": {**_public(mb), "title": label_of(mb)},
        "reversed": (ma.get("ts") or 0) > (mb.get("ts") or 0),
        "include_state": include_state, "partial_state": cached["partial_state"],
        "window": cached["window"],
        "areas": [{"key": k, "label": AREA_LABEL[k], "count": by_area.get(k, 0)} for k in AREA_ORDER],
        "summary": {"total": len(shown), "by_who": by_who, "hidden": len(rows) - len(shown),
                    "added": sum(1 for r in shown if r["kind"] == "added"),
                    "removed": sum(1 for r in shown if r["kind"] == "removed"),
                    "changed": sum(1 for r in shown if r["kind"] == "set"),
                    "journal_in_window": len(cached["journal"])},
        "rows": rows,
        "journal": {i: cached["journal"][i] for i in used if i in cached["journal"]},
        "node": {"name": rt.node.settings.node.name, "host": rt.node.settings.node.host},
        "generated": time.time(),
    }


# ------------------------------------------------------------------------------------- running-now read
_reads: dict[str, dict] = {}     # device id -> the current/last read job
_reads_lock = threading.Lock()


def read_state(rt) -> dict | None:
    j = _reads.get(rt.id)
    if not j:
        return None
    out = dict(j)
    if j["state"] in ("waiting", "running"):
        out["elapsed"] = round(time.time() - j["started"], 1)
        out["status"] = (rt.node.index_status if j["state"] == "running" else
                         "waiting for the full read already in progress" if j.get("waiting") else "starting")
    return out


def start_read(rt, purpose: str = "report", label: str | None = None, note: str | None = None,
               user: str | None = None, backup: str | None = None, fresh: bool = False) -> dict:
    """Read the whole configuration in the background (one read at a time per device) and keep it as a snapshot.
    purpose: report | save (pin + name + note) | backup (label 'Node backup <name>'). fresh: never reuse a read that
    started before this request."""
    with _reads_lock:
        j = _reads.get(rt.id)
        if j and j["state"] in ("waiting", "running") and not fresh:
            if purpose == "save" and not j.get("save"):
                j["save"] = {"label": label, "note": note, "user": user}
            return read_state(rt)
        node = rt.node
        prev = node.list_snapshots()[:1]
        j = {"id": secrets.token_hex(4), "purpose": purpose, "state": "waiting", "started": time.time(),
             "expected": round(node.index.duration or (prev[0].get("read_s") if prev else None) or 60, 1),
             "sid": None, "error": None, "user": user}
        if purpose == "save":
            j["save"] = {"label": label, "note": note, "user": user}
        if backup:
            j["backup"] = backup
        _reads[rt.id] = j
    threading.Thread(target=_run_read, args=(rt, j, fresh), daemon=True, name=f"changes-read-{rt.id}").start()
    return read_state(rt)


def _run_read(rt, j: dict, fresh: bool) -> None:
    rt.bind()
    node = rt.node
    try:
        node.require()
        sid = None
        while sid is None:
            # never two full reads at once: wait for one in progress (automatic snapshot, refresh, another job)
            waited = False
            while node._index_lock.locked():
                waited = j["waiting"] = True
                if time.time() - j["started"] > 1200:
                    raise TimeoutError("another full read has been running for 20 minutes")
                time.sleep(1)
            newest = node.list_snapshots()[:1]
            if waited and not fresh and newest and newest[0]["ts"] >= j["started"]:
                sid = newest[0]["id"]          # that read finished after the request: it is the running configuration
                j["joined"] = True
                break
            j.update(state="running", waiting=False, read_started=time.time())
            r = node.refresh_index({"save": "saved", "backup": "backup"}.get(j["purpose"], "report"))
            if r.get("status") == "ok":
                sid = r["snapshot"]
        meta = {}
        if j.get("save"):
            s = j["save"]
            meta.update(pinned=True, label=(s.get("label") or "").strip() or None, note=(s.get("note") or "").strip() or None,
                        saved_by=s.get("user"), saved_ts=time.time())
        if j.get("backup"):
            meta.update(backup=j["backup"], label=meta.get("label") or f"Node backup {j['backup']}")
        if meta:
            node.snapshot_meta(sid, **meta)
        j.update(state="done", sid=sid, finished=time.time())
    except Exception as e:
        log.warning("configuration read failed: %s", e)
        j.update(state="error", error=str(e), finished=time.time())
    finally:
        rt.hub.publish({"type": "changes_read", "job": {k: v for k, v in j.items()}})


def snapshot_for_backup(rt, name: str) -> None:
    """Called when this manager has created a node backup: take a full read labelled 'Node backup <name>' in the
    background. Never raises and never waits: the backup goes on regardless."""
    try:
        def go():
            try:
                rt.bind()
                t0 = time.time()
                # wait for a read in progress to end, then read again: the snapshot must start after the backup
                while True:
                    j = _reads.get(rt.id)
                    if not (j and j["state"] in ("waiting", "running")) and not rt.node._index_lock.locked():
                        break
                    if time.time() - t0 > 1800:
                        return
                    time.sleep(2)
                start_read(rt, "backup", backup=name, fresh=True)
            except Exception as e:
                log.warning("snapshot for node backup %s failed: %s", name, e)
        threading.Thread(target=go, daemon=True, name=f"changes-backup-{rt.id}").start()
    except Exception as e:      # pragma: no cover
        log.warning("cannot start the snapshot for node backup %s: %s", name, e)


# ------------------------------------------------------------------------------------------- import
def import_export(rt, raw: bytes, filename: str, user: str | None) -> dict:
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise ValueError(f"not a JSON file: {e}")
    mos = data.get("mos") if isinstance(data, dict) else None
    if not isinstance(mos, dict) or not mos:
        raise ValueError('not a configuration export: expected {"ts": ..., "mos": {DN: {"q": class, "a": attributes}}}')
    node = rt.node
    node.require()
    clean: dict[str, dict] = {}
    for dn, v in mos.items():
        if not isinstance(dn, str) or not dn.startswith("ManagedElement=") or not isinstance(v, dict):
            raise ValueError(f"unexpected entry {str(dn)[:80]}: keys must be DNs from ManagedElement=1")
        q = v.get("q") or (node.codec.class_of(dn) if node.codec else None)
        a = v.get("a") if isinstance(v.get("a"), dict) else {}
        clean[dn] = {"q": q, "a": a}
    ts = data.get("ts")
    ts = float(ts) if isinstance(ts, (int, float)) else time.time()
    sid = f"imp-{time.strftime('%Y%m%dT%H%M%S', time.gmtime())}-{secrets.token_hex(3)}"
    d = _imp_dir(rt)
    path = d / f"{sid}.json.gz"
    path.write_bytes(gzip.compress(json.dumps({"id": sid, "ts": ts, "mos": clean}, separators=(",", ":")).encode(), 6))
    base = re.sub(r"\.json(\.gz)?$", "", Path(filename or "export.json").name)[:120]
    meta = {"id": sid, "ts": ts, "reason": "imported", "label": base, "file": Path(filename or "").name[:200],
            "count": len(clean), "size": path.stat().st_size, "imported_ts": time.time(), "imported_by": user,
            "config_only": _config_only_source(node.mom, clean), "has_ts": isinstance(data.get("ts"), (int, float))}
    (d / f"{sid}.meta.json").write_text(json.dumps(meta))
    return _public(meta)


def update_source(rt, sid: str, fields: dict) -> dict:
    if IMPORT_RX.fullmatch(sid):
        p = _imp_dir(rt) / f"{sid}.meta.json"
        meta = json.loads(p.read_text())
        for k, v in fields.items():
            if v is None:
                meta.pop(k, None)
            else:
                meta[k] = v
        p.write_text(json.dumps(meta))
        return _public(meta)
    return _public(rt.node.snapshot_meta(sid, **fields))


def delete_source(rt, sid: str) -> None:
    open_refs = db.query("SELECT id FROM config_changes WHERE acked_ts IS NULL AND (snap_a=? OR snap_b=?)", (sid, sid))
    if open_refs:
        raise ValueError(f"detected change record #{open_refs[0]['id']} refers to this snapshot: acknowledge it first")
    if IMPORT_RX.fullmatch(sid):
        for suffix in (".json.gz", ".meta.json"):
            (_imp_dir(rt) / f"{sid}{suffix}").unlink(missing_ok=True)
    else:
        source_meta(rt, sid)
        rt.node.delete_snapshot(sid)
    with _reports_lock:
        for k in [k for k in _reports if sid in (k[1], k[2])]:
            _reports.pop(k, None)


# ------------------------------------------------------------------------------------------- detection
KV_ENABLED = "changes.detect"
KV_LAST = "changes.last_checked"
ITEMS_CAP = 500


def detect_enabled() -> bool:
    return bool(db.kv_get(KV_ENABLED, True))


def detect(rt, a: str | None = None, b: str | None = None, record: bool = True) -> dict:
    """Compare two snapshots (default: the last one checked -> the newest) and record the configuration changes
    no journal entry explains. Reads nothing from the node."""
    snaps = rt.node.list_snapshots()
    if not snaps:
        return {"count": 0, "note": "no snapshots"}
    by_id = {s["id"]: s for s in snaps}
    b = b or snaps[0]["id"]
    if b not in by_id:
        raise FileNotFoundError(f"snapshot {b} not found")
    if a is None:
        last = db.kv_get(KV_LAST)
        if last in by_id and by_id[last]["ts"] < by_id[b]["ts"]:
            a = last
        else:
            older = [s for s in snaps if s["ts"] < by_id[b]["ts"]]
            if not older:
                if record:
                    db.kv_set(KV_LAST, b)
                return {"count": 0, "b": b, "note": "no older snapshot to compare with"}
            a = older[0]["id"]
    rep = compare(rt, a, b, include_state=False)
    items = [r for r in rep["rows"] if not r.get("hidden") and r["who"]["by"] != "manager"]
    areas: dict[str, int] = {}
    for r in items:
        areas[r["area"]] = areas.get(r["area"], 0) + 1
    out = {"a": a, "b": b, "ts_a": rep["a"]["ts"], "ts_b": rep["b"]["ts"], "count": len(items), "areas": areas,
           "checked": len([r for r in rep["rows"] if not r.get("hidden")]), "record": None}
    if record:
        if items:
            keep = [{k: r.get(k) for k in ("dn", "cls", "area", "kind", "attr", "before", "after", "attrs", "who", "secret")}
                    for r in items[:ITEMS_CAP]]
            rid = db.execute("INSERT INTO config_changes(ts, snap_a, snap_b, ts_a, ts_b, count, areas, items) "
                             "VALUES (?,?,?,?,?,?,?,?)",
                             (time.time(), a, b, rep["a"]["ts"], rep["b"]["ts"], len(items), json.dumps(areas),
                              json.dumps(keep, default=str)))
            out["record"] = rid
            for sid in (a, b):
                try:
                    rt.node.snapshot_meta(sid, hold=True)
                except Exception:
                    pass
            rt.hub.publish({"type": "config_changes", "id": rid, "count": len(items), "a": a, "b": b,
                            "t1": rep["a"]["ts"], "t2": rep["b"]["ts"]})
        last = db.kv_get(KV_LAST)
        if last not in by_id or by_id[last]["ts"] < by_id[b]["ts"]:
            db.kv_set(KV_LAST, b)
    return out


def after_auto_snapshot(rt, sid: str | None) -> None:
    """Hook for main._auto_snapshots (runs in that thread, after rt.bind()). Never raises."""
    try:
        if not sid or not detect_enabled():
            return
        r = detect(rt, b=sid)
        if r.get("count"):
            log.info("%s: %d configuration change(s) not made through this manager (%s -> %s)",
                     rt.id, r["count"], r.get("a"), r.get("b"))
    except Exception as e:
        log.warning("change detection for %s failed: %s", rt.id, e)


def _record(r: dict, items: bool = True) -> dict:
    out = {k: r[k] for k in ("id", "ts", "snap_a", "snap_b", "ts_a", "ts_b", "count", "acked_ts", "acked_by")}
    out["areas"] = json.loads(r["areas"] or "{}")
    if items:
        out["items"] = json.loads(r["items"] or "[]")
    return out


def _release_holds(rt) -> None:
    open_ids = {x for r in db.query("SELECT snap_a, snap_b FROM config_changes WHERE acked_ts IS NULL")
                for x in (r["snap_a"], r["snap_b"])}
    for s in rt.node.list_snapshots():
        if s.get("hold") and s["id"] not in open_ids:
            try:
                rt.node.snapshot_meta(s["id"], hold=None)
            except Exception:
                pass


def detected_summary() -> dict:
    rows = db.query("SELECT id, snap_a, snap_b, ts_a, ts_b, count FROM config_changes WHERE acked_ts IS NULL ORDER BY ts_a")
    if not rows:
        return {"enabled": detect_enabled(), "open": 0, "changes": 0}
    return {"enabled": detect_enabled(), "open": len(rows), "changes": sum(r["count"] for r in rows),
            "t1": rows[0]["ts_a"], "t2": max(r["ts_b"] for r in rows),
            "a": rows[0]["snap_a"], "b": max(rows, key=lambda r: r["ts_b"])["snap_b"]}


# ------------------------------------------------------------------------------------------- exports
CSV_COLS = ["area", "change", "mo", "class", "attribute", "before", "after", "state", "made_by", "journal", "note"]
WHO_TEXT = {"manager": "this manager", "console": "possibly a console command in this manager",
            "outside": "not made through this manager"}


def _rows_for_export(rep: dict, hidden: bool) -> list[dict]:
    rows = [r for r in rep["rows"] if hidden or not r.get("hidden")]
    order = {k: i for i, k in enumerate(AREA_ORDER)}
    return sorted(rows, key=lambda r: (order.get(r["area"], 99), r["n"]))


def _who_refs(r: dict, journal: dict, cut: int = 0) -> list[str]:
    w = r["who"]
    ids = w["entries"] or w.get("console") or []
    refs = []
    for i in ids:
        e = journal.get(i) or {}
        when = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(e["ts"])) if e.get("ts") else ""
        summ = e.get("summary") or ""
        if cut and len(summ) > cut:
            summ = summ[:cut] + "…"
        refs.append(" · ".join(x for x in (f"journal #{i}", e.get("user") or "", when, summ) if x))
    return refs


def _who_line(r: dict, journal: dict) -> str:
    return " | ".join(_who_refs(r, journal))


def export_csv(rep: dict, hidden: bool) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(CSV_COLS)
    for r in _rows_for_export(rep, hidden):
        change = {"set": "changed", "added": "MO added", "removed": "MO removed"}[r["kind"]]
        mo_attrs = vtext(r["attrs"]) if r.get("attrs") else "(no configuration attributes)"
        before = vtext(r.get("before")) if r["kind"] == "set" else ("" if r["kind"] == "added" else mo_attrs)
        after = vtext(r.get("after")) if r["kind"] == "set" else ("" if r["kind"] == "removed" else mo_attrs)
        w.writerow([AREA_LABEL[r["area"]], change, r["dn"], r["cls"], r.get("attr") or "", before, after,
                    "state" if r.get("state") else "config", WHO_TEXT[r["who"]["by"]], _who_line(r, rep["journal"]),
                    r["who"].get("note") or r.get("hidden") or ""])
    return buf.getvalue()


def export_html(rep: dict, hidden: bool) -> str:
    e = html.escape
    t = lambda ts: time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts)) if ts else "—"   # noqa: E731
    s = rep["summary"]
    rows = _rows_for_export(rep, hidden)
    parts = [f"""<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>Configuration changes {e(rep['node']['name'])}</title>
<style>
@page {{ size: A4 landscape; margin: 14mm 12mm; }}
* {{ box-sizing: border-box; }}
body {{ font: 10.5pt/1.4 "Segoe UI", Helvetica, Arial, sans-serif; color: #1b2230; background: #fff; margin: 24px; }}
h1 {{ font-size: 17pt; margin: 0 0 4px; }} h2 {{ font-size: 12.5pt; margin: 22px 0 6px; border-bottom: 1.5px solid #1b2230; padding-bottom: 3px; }}
.sub {{ color: #4a5568; margin-bottom: 14px; }}
table {{ border-collapse: collapse; width: 100%; table-layout: fixed; }}
table.meta {{ table-layout: auto; }}
.ref {{ margin-top: 2px; overflow-wrap: anywhere; }}
th, td {{ border: 1px solid #c9d0db; padding: 4px 6px; vertical-align: top; text-align: left; }}
th {{ background: #eef1f6; font-weight: 600; font-size: 9.5pt; }}
tr {{ break-inside: avoid; }}
td.mono, .mono {{ font-family: Consolas, "Fira Code", monospace; font-size: 9pt; overflow-wrap: anywhere; }}
.meta td:first-child {{ width: 150px; color: #4a5568; }}
.counts {{ display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }}
.counts div {{ border: 1px solid #c9d0db; border-radius: 4px; padding: 5px 10px; }} .counts b {{ font-size: 13pt; display: block; }}
.before {{ color: #8a1c1c; }} .after {{ color: #14622f; }}
.who-outside {{ color: #8a4b00; font-weight: 600; }} .who-console {{ color: #6b4f00; }} .who-manager {{ color: #2d3a4f; }}
.small {{ font-size: 9pt; color: #4a5568; }}
@media print {{ body {{ margin: 0; }} a {{ color: inherit; text-decoration: none; }} }}
</style></head><body>
<h1>Configuration changes: {e(rep['node']['name'])}</h1>
<div class="sub">{e(rep['node']['host'])} · generated {t(rep['generated'])} by EasyElementManager</div>
<table class="meta">
<tr><td>A (before)</td><td>{e(rep['a']['title'])}{(' — ' + e(rep['a']['note'])) if rep['a'].get('note') else ''}</td></tr>
<tr><td>B (after)</td><td>{e(rep['b']['title'])}{(' — ' + e(rep['b']['note'])) if rep['b'].get('note') else ''}</td></tr>
<tr><td>Compared</td><td>{'Configuration and state attributes' if rep['include_state'] else 'Configuration attributes only (read-only state left out)'}{'; B is older than A' if rep['reversed'] else ''}</td></tr>
<tr><td>Journal window</td><td>{t(rep['window'][0])} to {t(rep['window'][1])} · {s['journal_in_window']} journal entries</td></tr>
</table>
<div class="counts"><div><b>{s['total']}</b>changes</div><div><b>{s['by_who']['manager']}</b>through this manager</div>
<div><b>{s['by_who']['console']}</b>possibly console commands</div><div><b>{s['by_who']['outside']}</b>not made through this manager</div>
<div><b>{s['hidden']}</b>values the node updates by itself{' (included below)' if hidden else ' (not shown)'}</div></div>
<div class="counts">{''.join(f"<div><b>{a['count']}</b>{e(a['label'])}</div>" for a in rep['areas'] if a['count'])}</div>
"""]
    if not rows:
        parts.append("<p>No differences.</p>")
    cur = None
    for r in rows:
        if r["area"] != cur:
            if cur is not None:
                parts.append("</tbody></table>")
            cur = r["area"]
            n = sum(1 for x in rows if x["area"] == cur)
            parts.append(f"<h2>{e(AREA_LABEL[cur])} ({n})</h2><table><colgroup><col style='width:23%'><col style='width:13%'>"
                         "<col style='width:20%'><col style='width:20%'><col style='width:24%'></colgroup><thead><tr><th>MO</th>"
                         "<th>Attribute</th><th>Before</th><th>After</th><th>Made by</th></tr></thead><tbody>")
        w = r["who"]
        who = f"<span class='who-{w['by']}'>{e(WHO_TEXT[w['by']])}</span>"
        for line in _who_refs(r, rep["journal"], cut=90):
            who += f"<div class='small ref'>{e(line)}</div>"
        if w.get("note") or r.get("hidden"):
            who += f"<div class='small'>{e(w.get('note') or r.get('hidden'))}</div>"
        mo = e(r["dn"].replace("ManagedElement=1,", ""))
        if r["kind"] == "set":
            before, after = e(vtext(r.get("before"))), e(vtext(r.get("after")))
            if r.get("detail"):
                after += "<div class='small'>" + "<br>".join(
                    e(f"{d['path']}: {d['note']}" if d.get("note") else f"{d['path']}: {vtext(d.get('before'))} → {vtext(d.get('after'))}")
                    for d in r["detail"]) + "</div>"
            attr = e(r["attr"]) + (" <span class='small'>(state)</span>" if r.get("state") else "")
        else:
            attrs = "<br>".join(e(f"{k} = {vtext(v)}") for k, v in (r.get("attrs") or {}).items()) or "<span class='small'>no configuration attributes</span>"
            attr = "MO added" if r["kind"] == "added" else "MO removed"
            before, after = ("", attrs) if r["kind"] == "added" else (attrs, "")
        parts.append(f"<tr><td class='mono'>{mo}<div class='small'>{e(r['cls'])}</div></td><td class='mono'>{attr}</td>"
                     f"<td class='mono before'>{before}</td><td class='mono after'>{after}</td><td>{who}</td></tr>")
    if cur is not None:
        parts.append("</tbody></table>")
    parts.append("</body></html>")
    return "".join(parts)


# =============================================================================================== API
def _rt(request: Request):
    return S(request)


@router.get("/sources")
@guard
def sources(request: Request):
    rt = _rt(request)
    return {"sources": list_sources(rt), "read": read_state(rt), "light": os.environ.get("BBU_LIGHT") == "1"}


class ReadBody(BaseModel):
    purpose: str = "report"         # report | save
    label: str | None = None
    note: str | None = None


@router.post("/read")
@guard
def read_start(request: Request, body: ReadBody, user: str = Depends(current_user)):
    if body.purpose not in ("report", "save"):
        raise ValueError("purpose must be report or save")
    if body.purpose == "save" and not (body.label or "").strip():
        raise ValueError("give the saved configuration a name")
    return start_read(_rt(request), body.purpose, body.label, body.note, user)


@router.get("/read")
@guard
def read_get(request: Request):
    return read_state(_rt(request)) or {"state": "idle"}


class SourcePatch(BaseModel):
    label: str | None = None
    note: str | None = None
    saved: bool | None = None       # True: keep as a saved configuration (pinned); False: back to automatic


@router.patch("/sources/{sid}")
@guard
def source_patch(request: Request, sid: str, body: SourcePatch, user: str = Depends(current_user)):
    rt = _rt(request)
    source_meta(rt, sid)
    fields: dict = {}
    if body.label is not None:
        fields["label"] = body.label.strip()[:120] or None
    if body.note is not None:
        fields["note"] = body.note.strip()[:2000] or None
    if body.saved is not None and not IMPORT_RX.fullmatch(sid):
        fields["pinned"] = True if body.saved else None
        if body.saved:
            fields.update(saved_by=user, saved_ts=time.time())
    return update_source(rt, sid, fields)


@router.delete("/sources/{sid}")
@guard
def source_delete(request: Request, sid: str):
    delete_source(_rt(request), sid)
    return {"ok": True}


@router.post("/import")
@guard
def import_file(request: Request, file: UploadFile = File(...), user: str = Depends(current_user)):
    raw = file.file.read(400 * 1024 * 1024 + 1)
    if len(raw) > 400 * 1024 * 1024:
        raise ValueError("file too large (400 MB at most)")
    return import_export(_rt(request), raw, file.filename or "export.json", user)


@router.get("/report")
@guard
def report(request: Request, a: str, b: str, state: bool = False):
    return compare(_rt(request), a, b, state)


@router.get("/report/export")
@guard
def report_export(request: Request, a: str, b: str, state: bool = False, fmt: str = "html", hidden: bool = False):
    rt = _rt(request)
    rep = compare(rt, a, b, state)
    name = re.sub(r"[^A-Za-z0-9_.-]", "_", f"{rt.node.settings.node.name}_changes_{a}_{b}")
    if fmt == "csv":
        return Response(export_csv(rep, hidden), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{name}.csv"'})
    if fmt == "json":
        if not hidden:
            rep = {**rep, "rows": [r for r in rep["rows"] if not r.get("hidden")]}
        return Response(json.dumps(rep, indent=1, default=str), media_type="application/json",
                        headers={"Content-Disposition": f'attachment; filename="{name}.json"'})
    if fmt == "html":
        return Response(export_html(rep, hidden), media_type="text/html",
                        headers={"Content-Disposition": f'attachment; filename="{name}.html"'})
    raise ValueError("fmt must be html, csv or json")


@router.get("/detected")
@guard
def detected(request: Request, all: bool = False, limit: int = 100):
    from . import devices
    where = "" if all else "WHERE acked_ts IS NULL"
    rows = db.query(f"SELECT * FROM config_changes {where} ORDER BY ts DESC LIMIT ?", (max(1, min(limit, 1000)),))
    last = db.kv_get(KV_LAST)
    try:
        last_ts = source_meta(_rt(request), last)["ts"] if last else None
    except (ValueError, FileNotFoundError):
        last_ts = None
    mins = getattr(getattr(devices.MGR, "globals", None), "auto_snapshot_minutes", None) or 60
    return {**detected_summary(), "last_checked": last, "last_checked_ts": last_ts, "interval_min": max(5, int(mins)),
            "light": os.environ.get("BBU_LIGHT") == "1", "records": [_record(r) for r in rows],
            "acked": (db.one("SELECT COUNT(*) AS n FROM config_changes WHERE acked_ts IS NOT NULL") or {}).get("n", 0)}


@router.get("/detected/summary")
@guard
def detected_sum(request: Request):
    return detected_summary()


class AckBody(BaseModel):
    ids: list[int] | None = None     # None: all open records


@router.post("/detected/ack")
@guard
def detected_ack(request: Request, body: AckBody, user: str = Depends(current_user)):
    rt = _rt(request)
    now = time.time()
    if body.ids is None:
        db.execute("UPDATE config_changes SET acked_ts=?, acked_by=? WHERE acked_ts IS NULL", (now, user))
    else:
        for i in body.ids:
            db.execute("UPDATE config_changes SET acked_ts=?, acked_by=? WHERE id=? AND acked_ts IS NULL", (now, user, int(i)))
    _release_holds(rt)
    rt.hub.publish({"type": "config_changes", "acked": True})
    return detected_summary()


class DetectSettings(BaseModel):
    enabled: bool


@router.post("/detect/settings")
@guard
def detect_settings(request: Request, body: DetectSettings):
    rt = _rt(request)
    was = detect_enabled()
    db.kv_set(KV_ENABLED, bool(body.enabled))
    if body.enabled and not was:
        snaps = rt.node.list_snapshots()   # start from now: changes made while it was off are not reported
        if snaps:
            db.kv_set(KV_LAST, snaps[0]["id"])
    return {"enabled": detect_enabled()}


class CheckBody(BaseModel):
    a: str | None = None
    b: str | None = None
    record: bool = True


@router.post("/detect/check")
@guard
def detect_check(request: Request, body: CheckBody):
    """Run detection now on two snapshots (default: last checked -> newest). No node read."""
    rt = _rt(request)
    for sid in (body.a, body.b):
        if sid is not None and not re.fullmatch(r"[0-9T]+", sid):
            raise ValueError("detection compares node snapshots only")
    return detect(rt, body.a, body.b, record=body.record)

