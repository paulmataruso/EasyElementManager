"""The node context: model + NETCONF + MO index + write path.

Everything in here is blocking and is meant to be called from worker threads
(FastAPI runs plain `def` endpoints in a threadpool).
"""
from __future__ import annotations

import gzip
import json
import logging
import re
import threading
import time
from pathlib import Path
from typing import Any

from lxml import etree

from . import db
from .config import DATA_DIR, Settings
from .mom import MomManager, MomModel
from .netconf import (Codec, NetconfError, NetconfPool, localname, normalize_dn, pretty, split_dn)

log = logging.getLogger("node")

PROGRESS_ATTRS = ("progressReport", "reportProgress", "progress", "asyncActionProgress")
BACKUP_SNAPSHOT_KEEP = 30         # snapshots taken when this manager created a node backup (see changes.py)
_meta_lock = threading.Lock()     # snapshot meta files: read-modify-write


class EventHub:
    """Fan-out of node events to websocket subscribers (thread-safe publish)."""

    def __init__(self) -> None:
        self.loop = None
        self.queues: set = set()
        self.lock = threading.Lock()

    def subscribe(self):
        import asyncio
        q: asyncio.Queue = asyncio.Queue(maxsize=1000)
        with self.lock:
            self.queues.add(q)
        return q

    def unsubscribe(self, q) -> None:
        with self.lock:
            self.queues.discard(q)

    def publish(self, event: dict) -> None:
        if self.loop is None:
            return
        with self.lock:
            qs = list(self.queues)
        for q in qs:
            try:
                self.loop.call_soon_threadsafe(_safe_put, q, event)
            except RuntimeError:
                pass


def _safe_put(q, item):
    try:
        q.put_nowait(item)
    except Exception:
        pass


class MoIndex:
    """In-memory copy of every MO (DN -> class + attributes) from a full NETCONF get."""

    def __init__(self) -> None:
        self.mos: dict[str, dict] = {}
        self.children: dict[str, list[str]] = {}
        self.ts: float | None = None
        self.duration: float | None = None
        self.paths: set[str] = set()
        self.lock = threading.RLock()

    def load(self, mos: dict[str, dict], ts: float) -> None:
        children: dict[str, list[str]] = {}
        for dn in mos:
            p = parent_dn(dn)
            if p:
                children.setdefault(p, []).append(dn)
        for v in children.values():
            v.sort(key=_dn_sort_key)
        paths = {class_path(dn) for dn in mos}
        with self.lock:
            self.mos = mos
            self.children = children
            self.paths = paths
            self.ts = ts

    def upsert(self, dn: str, q: str | None, attrs: dict | None, merge: bool = True) -> None:
        with self.lock:
            cur = self.mos.get(dn)
            if cur is None:
                self.mos[dn] = {"q": q, "a": dict(attrs or {})}
                self.paths.add(class_path(dn))
                p = parent_dn(dn)
                if p:
                    lst = self.children.setdefault(p, [])
                    if dn not in lst:
                        lst.append(dn)
                        lst.sort(key=_dn_sort_key)
            else:
                if q:
                    cur["q"] = q
                if attrs is not None:
                    if merge:
                        cur["a"].update(attrs)
                    else:
                        cur["a"] = dict(attrs)

    def remove(self, dn: str) -> None:
        with self.lock:
            doomed = [d for d in self.mos if d == dn or d.startswith(dn + ",")]
            for d in doomed:
                self.mos.pop(d, None)
                self.children.pop(d, None)
            p = parent_dn(dn)
            if p and p in self.children:
                self.children[p] = [d for d in self.children[p] if d != dn]


def class_path(dn: str) -> str:
    return ",".join(c for c, _ in split_dn(dn))


def parent_dn(dn: str) -> str | None:
    rdns = split_dn(dn)
    if len(rdns) <= 1:
        return None
    return ",".join(f"{c}={v}" for c, v in rdns[:-1])


def _dn_sort_key(dn: str):
    last = dn.rsplit(",", 1)[-1]
    c, _, v = last.partition("=")
    return (c, [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", v)])


# Simulation mode, for development and tests only. Set EEM_SIMULATE to a JSON file of extra MOs ({dn: attributes},
# or {"mos": {...}}): they are merged into the index as if the node had them (a 5G site on a node without one, say).
# While it is set, nothing but reads reaches the node: edits and actions are checked the way the node would check
# them and applied to the in-memory copy only, journaled as "[simulated]", so plans, task runs and undo can be
# exercised end to end. The NETCONF pool refuses every write as a second guard.
SIM_ENV = "EEM_SIMULATE"
SIM_BLOCK = "Simulation mode (EEM_SIMULATE is set): writes go to the simulated copy only"


def _depth(dn: str) -> int:
    return len(split_dn(dn))


class Node:
    def __init__(self, settings: Settings, hub: EventHub, data_dir: Path | None = None,
                 bind=None) -> None:
        self.settings = settings
        self.hub = hub
        self.changed_ts = 0.0  # last write, or last time a write's effects settled (see _settle)
        self.data_dir = Path(data_dir) if data_dir else DATA_DIR
        # bind(): selects this device's database / transfer folder in a new thread
        self.bind = bind or (lambda: None)
        self.mom_mgr = MomManager(DATA_DIR)
        self.mom: MomModel | None = None
        self.codec: Codec | None = None
        self.pool: NetconfPool | None = None
        self.index = MoIndex()
        self.index_status = "idle"
        self.index_error: str | None = None
        self._index_lock = threading.Lock()
        self.ready = threading.Event()
        self.init_error: str | None = None
        self._no_instance: dict[str, set[str]] = {}
        self.sim: dict[str, dict | None] | None = None   # simulation mode: DN -> attributes (None: deleted)
        self.sim_errors: list[str] = []
        self.snap_dir = self.data_dir / "snapshots"
        self.snap_dir.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------ lifecycle
    def start(self) -> None:
        threading.Thread(target=self._init, name="node-init", daemon=True).start()

    def _init(self) -> None:
        self.bind()
        n = self.settings.node
        try:
            self.pool = NetconfPool(n.host, n.netconf_port, n.username, n.password,
                                    size=self.settings.netconf_pool_size, timeout=120)
            self.mom = self.mom_mgr.load(n.host, n.https_port, n.username, n.password)
            self.codec = Codec(self.mom)
            self._sim_load()
            self.init_error = None
            self.ready.set()
            log.info("node context ready")
            # load the latest snapshot for an instant tree, then refresh in the background
            latest = self.list_snapshots()[:1]
            if latest:
                try:
                    snap = self.load_snapshot(latest[0]["id"])
                    self.index.load(snap["mos"], snap["ts"])
                    self._sim_merge()
                    self.index_status = "loaded from snapshot"
                except Exception as e:
                    log.warning("cannot load snapshot: %s", e)
            import os
            if os.environ.get("BBU_LIGHT") == "1" and self.index.mos:
                return  # dev/test mode: keep the snapshot, no full MO dump at startup
            self.refresh_index(reason="startup")
        except Exception as e:
            log.exception("node init failed")
            self.init_error = str(e)

    def stop(self) -> None:
        if self.pool:
            self.pool.close()

    def require(self) -> None:
        if not self.ready.wait(timeout=90):
            raise NetconfError(self.init_error or "node context not ready yet (loading model)")

    # ------------------------------------------------------------ index & snapshots
    def refresh_index(self, reason: str = "manual") -> dict:
        self.require()
        if not self._index_lock.acquire(blocking=False):
            return {"status": "already running"}
        try:
            self.index_status = "fetching full MO dump"
            t0 = time.time()
            data = self._full_get()
            self.index_status = "parsing"
            me = self.codec.find_mo(data, "ManagedElement=1")
            mos: dict[str, dict] = {}
            if me is not None:
                for dn, q, el in self.codec.walk_mos(me, self.mom.ROOT, "ManagedElement=1"):
                    mos[dn] = {"q": q, "a": self.codec.decode_mo(el, q)["attributes"]}
            ts = time.time()
            self.index.load(mos, ts)
            self.index.duration = ts - t0
            self.index_status = "ready"
            self.index_error = None
            sid = self.save_snapshot(mos, ts, reason)   # snapshots hold the real node only
            self._sim_merge()
            self.hub.publish({"type": "index", "ts": ts, "count": len(mos), "snapshot": sid})
            return {"status": "ok", "count": len(mos), "seconds": round(ts - t0, 1), "snapshot": sid}
        except Exception as e:
            self.index_status = "error"
            self.index_error = str(e)
            log.exception("index refresh failed")
            raise
        finally:
            self._index_lock.release()

    def _full_get(self):
        def fn(m):
            r = m.get()
            return r.data_ele
        return self.pool.call(fn, timeout=900)

    def save_snapshot(self, mos: dict, ts: float, reason: str) -> str:
        sid = time.strftime("%Y%m%dT%H%M%S", time.gmtime(ts))
        path = self.snap_dir / f"{sid}.json.gz"
        body = {"id": sid, "ts": ts, "reason": reason, "host": self.settings.node.host,
                "mom": self.mom.version if self.mom else None, "count": len(mos), "mos": mos}
        path.write_bytes(gzip.compress(json.dumps(body, separators=(",", ":")).encode(), compresslevel=6))
        meta = {"id": sid, "ts": ts, "reason": reason, "count": len(mos), "size": path.stat().st_size}
        if self.index.duration and self.index.ts == ts:
            meta["read_s"] = round(self.index.duration, 1)   # the read started read_s before ts (change reports)
        (self.snap_dir / f"{sid}.meta.json").write_text(json.dumps(meta))
        # housekeeping: keep snapshot_keep automatic ones and BACKUP_SNAPSHOT_KEEP node-backup ones. Saved
        # configurations (pinned) and snapshots an open change-detection record refers to (hold) are never removed.
        snaps = [s for s in self.list_snapshots() if not s.get("pinned") and not s.get("hold")]
        keep = max(5, int(self.settings.snapshot_keep))
        doomed = [s for s in snaps if not s.get("backup")][keep:] + [s for s in snaps if s.get("backup")][BACKUP_SNAPSHOT_KEEP:]
        for s in doomed:
            self.delete_snapshot(s["id"])
        return sid

    def list_snapshots(self) -> list[dict]:
        out = []
        for p in self.snap_dir.glob("*.meta.json"):
            try:
                out.append(json.loads(p.read_text()))
            except Exception:
                pass
        out.sort(key=lambda x: x["ts"], reverse=True)
        return out

    def load_snapshot(self, sid: str) -> dict:
        if not re.fullmatch(r"[0-9T]+", sid):
            raise ValueError("bad snapshot id")
        return json.loads(gzip.decompress((self.snap_dir / f"{sid}.json.gz").read_bytes()))

    def pin_snapshot(self, sid: str, pinned: bool, label: str | None = None) -> None:
        self.snapshot_meta(sid, pinned=pinned, **({"label": label} if label is not None else {}))

    def snapshot_meta(self, sid: str, **fields) -> dict:
        """Update a snapshot's meta fields (label, note, pinned, backup, hold...); a value of None removes the field."""
        if not re.fullmatch(r"[0-9T]+", sid):
            raise ValueError("bad snapshot id")
        with _meta_lock:
            p = self.snap_dir / f"{sid}.meta.json"
            meta = json.loads(p.read_text())
            for k, v in fields.items():
                if v is None:
                    meta.pop(k, None)
                else:
                    meta[k] = v
            p.write_text(json.dumps(meta))
            return meta

    def delete_snapshot(self, sid: str) -> None:
        """Remove a snapshot's files (this manager's copy only; nothing on the node)."""
        if not re.fullmatch(r"[0-9T]+", sid):
            raise ValueError("bad snapshot id")
        for suffix in (".json.gz", ".meta.json"):
            try:
                (self.snap_dir / f"{sid}{suffix}").unlink()
            except FileNotFoundError:
                pass

    def diff_snapshots(self, a: str, b: str, config_only: bool = True) -> dict:
        sa = self.load_snapshot(a)["mos"] if a != "live" else self.index.mos
        sb = self.load_snapshot(b)["mos"] if b != "live" else self.index.mos
        added = sorted(set(sb) - set(sa), key=_dn_sort_key)
        removed = sorted(set(sa) - set(sb), key=_dn_sort_key)
        changed = []
        for dn in sorted(set(sa) & set(sb)):
            q = sb[dn]["q"]
            aa, bb = sa[dn]["a"], sb[dn]["a"]
            diffs = []
            for k in sorted(set(aa) | set(bb)):
                if aa.get(k) == bb.get(k):
                    continue
                if config_only and self.mom:
                    ad = self.mom.attr(q, k)
                    if ad is None or ad.get("readOnly"):
                        continue
                diffs.append({"attr": k, "old": aa.get(k), "new": bb.get(k)})
            if diffs:
                changed.append({"dn": dn, "class": self.mom.simple(q) if (self.mom and q) else None, "changes": diffs})
        return {"a": a, "b": b, "added": added, "removed": removed, "changed": changed}

    # ------------------------------------------------------------ reads
    def get_mo(self, dn: str, attrs: list[str] | None = None, children: bool = True) -> dict:
        self.require()
        dn = normalize_dn(dn)
        if self.sim is not None:
            _sim_swm_read(self)   # [sim_swm] the simulated node may be restarting
            return self._sim_get(dn, attrs, children)
        q = self.codec.class_of(dn)
        if q is None:
            raise NetconfError(f"Unknown class path in {dn}")
        exclude: set[str] = set(self._no_instance.get(q, ()))
        for _ in range(25):
            try:
                data = self.pool.get(self.codec.mo_filter(dn, attrs=attrs, with_children=children,
                                                          exclude_children=exclude))
                break
            except NetconfError as e:
                # COM rejects filters naming some child classes that have no instance:
                # "MO: <dn>,<Class> is not available (no instance)". Retry without it.
                m = re.search(r"MO:\s*(\S+?) is not available", str(e))
                if not m:
                    raise
                bad = m.group(1).rsplit(",", 1)[-1].split("=")[0]
                if bad in exclude or not children:
                    raise
                exclude.add(bad)
                self._no_instance.setdefault(q, set()).add(bad)
        else:
            raise NetconfError(f"cannot read {dn}")
        el = self.codec.find_mo(data, dn)
        if el is None:
            raise NetconfError(f"MO not found: {dn}", {"tag": "not-found"})
        mo = self.codec.decode_mo(el, q)
        # keep the index fresh
        self.index.upsert(dn, q, mo["attributes"])
        for ch in mo["children"]:
            cdn = f"{dn},{ch['class']}={ch['id']}"
            if cdn not in self.index.mos:
                self.index.upsert(cdn, ch["q"], {})
        c = self.mom.cls(q)
        return {
            "dn": dn,
            "class": c["name"] if c else None,
            "q": q,
            "mim": c["mim"] if c else None,
            "attributes": mo["attributes"],
            "children": sorted(mo["children"], key=lambda x: (x["class"], _dn_sort_key(f"{x['class']}={x['id']}"))),
            "ts": time.time(),
        }

    def children_of(self, dn: str) -> list[dict]:
        """Children from the index (fast); fall back to a live read."""
        dn = normalize_dn(dn)
        kids = self.index.children.get(dn)
        if kids is None and dn not in self.index.mos:
            mo = self.get_mo(dn)
            kids = [f"{dn},{c['class']}={c['id']}" for c in mo["children"]]
        return [self._tree_kid(k) for k in kids or []]

    def _tree_kid(self, k: str) -> dict:
        q = (self.index.mos.get(k) or {}).get("q")
        last = k.rsplit(",", 1)[-1]
        c, _, v = last.partition("=")
        # hasChildren means children exist on the node (the index knows); only an MO the index has not seen
        # yet falls back to "its class may contain children", so it can still be opened and read live
        indexed = k in self.index.mos
        return {"dn": k, "class": c, "id": v, "q": q,
                "hasChildren": bool(self.index.children.get(k)) if indexed else bool(self.mom.child_classes(q) if q else False),
                "nchildren": len(self.index.children.get(k) or []),
                "state": _state_of((self.index.mos.get(k) or {}).get("a") or {})}

    def subtree_of(self, dn: str, limit: int = 20000) -> dict:
        """Every parent's children under dn, from the index, for "expand all" in the MO tree (one request)."""
        dn = normalize_dn(dn)
        out: dict[str, list[dict]] = {}
        stack, n = [dn], 0
        while stack and n < limit:
            p = stack.pop()
            kids = self.index.children.get(p) or []
            if not kids:
                continue
            out[p] = [self._tree_kid(k) for k in kids]
            n += len(kids)
            stack.extend(kids)
        return {"dn": dn, "kids": out, "count": n, "truncated": bool(stack), "ts": self.index.ts}

    def instances(self, cls_name: str) -> list[str]:
        """All DNs of a (simple or qualified) class from the index."""
        if ":" in cls_name:
            return [dn for dn, v in self.index.mos.items() if v["q"] == cls_name]
        return [dn for dn, v in self.index.mos.items() if (v["q"] or "").split(":")[-1] == cls_name
                or dn.rsplit(",", 1)[-1].split("=")[0] == cls_name]

    def class_paths(self, cls_name: str) -> list[str]:
        paths = set()
        for dn in self.instances(cls_name):
            paths.add(",".join(c for c, _ in split_dn(dn)))
        return sorted(paths)

    def table(self, cls_name: str, attrs: list[str] | None, live: bool = True) -> list[dict]:
        """All instances of a class with the given attributes (moshell 'hget')."""
        self.require()
        paths = self.class_paths(cls_name)
        if not paths:
            # class not in index (index not ready): derive path from model
            paths = self._model_paths(cls_name)
        rows = []
        if live and paths:
            res = self.multi_get([(p, attrs) for p in paths])
            for lst in res.values():
                for r in lst:
                    rows.append({"dn": r["dn"], "q": (self.index.mos.get(r["dn"]) or {}).get("q"),
                                 "attributes": r["attributes"]})
        else:
            for dn in self.instances(cls_name):
                a = self.index.mos[dn]["a"]
                rows.append({"dn": dn, "q": self.index.mos[dn]["q"],
                             "attributes": {k: a.get(k) for k in attrs} if attrs else a})
        rows.sort(key=lambda r: _dn_sort_key(r["dn"]))
        return rows

    def _model_paths(self, cls_name: str, limit: int = 4) -> list[str]:
        """Class paths (by simple names) from ManagedElement to a class, from the model."""
        out: list[str] = []
        target = cls_name.split(":")[-1]
        qualified = cls_name if ":" in cls_name else None   # "GNBCUCP:EUtranFreqRelation" != Lrat's
        root = self.mom.ROOT

        def rec(q, path, seen):
            if len(out) >= limit or len(path) > 12:
                return
            for rel in self.mom.child_classes(q):
                if rel["class"] in seen:
                    continue
                np = path + [rel["name"]]
                if rel["name"] == target and (qualified is None or rel["class"] == qualified):
                    out.append(",".join(np))
                else:
                    rec(rel["class"], np, seen | {rel["class"]})

        rec(root, ["ManagedElement"], {root})
        return out

    def multi_get(self, specs: list[tuple[str, list[str] | None]]) -> dict[str, list[dict]]:
        """Read several class paths in one RPC. Returns {path: [{dn, attributes}]}.

        Paths are simple class names separated by commas, relative to ManagedElement
        (e.g. 'ENodeBFunction,EUtranCellFDD'). Paths that are not in the model, or that
        have no instance according to the MO index, are answered with [] without
        asking the node (COM rejects filters on some classes without instances).
        """
        self.require()
        if self.sim is not None:
            _sim_swm_read(self)   # [sim_swm] the simulated node may be restarting
        out: dict[str, list[dict]] = {}
        todo: list[tuple[str, list[str] | None]] = []
        index_ready = self.index.ts is not None and bool(self.index.paths)
        for path, attrs in specs:
            norm = path if path.startswith("ManagedElement") else "ManagedElement," + path
            norm = norm.rstrip(",")
            rdns = [(c, "x") for c in norm.split(",")]
            qs = self.mom.resolve_dn(rdns)
            if any(q is None for q in qs):
                out[path] = []
                continue
            if index_ready and norm not in self.index.paths:
                out[path] = []
                continue
            if attrs:
                # drop attribute names the class does not define (the filter would be rejected)
                c = self.mom.cls(qs[-1]) or {}
                known = {a["name"] for a in c.get("attributes", [])}
                attrs = [a for a in attrs if a in known] or [c.get("key") or attrs[0]]
            todo.append((path, attrs))
        # One filter that asks for a class and also for a class under it (FieldReplaceableUnit and
        # FieldReplaceableUnit,SfpModule) makes COM return only the parents that have that child: units without
        # an SFP vanish. Paths where one is an ancestor of another therefore go in separate requests.
        def _norm(p: str) -> str:
            return (p if p.startswith("ManagedElement") else "ManagedElement," + p).rstrip(",")
        groups: list[list[tuple[str, list[str] | None]]] = []
        for spec in sorted(todo, key=lambda t: _norm(t[0]).count(",")):
            n = _norm(spec[0])
            for g in groups:
                if not any(n.startswith(_norm(o) + ",") or _norm(o).startswith(n + ",") for o, _ in g):
                    g.append(spec)
                    break
            else:
                groups.append([spec])
        for todo in groups:
            self._multi_fetch(todo, out)
        if self.sim is not None:
            self._sim_rows(specs, out)
        return out

    def _multi_fetch(self, todo: list[tuple[str, list[str] | None]], out: dict[str, list[dict]]) -> None:
        """One RPC for paths of which none is an ancestor of another (see multi_get); fills out[path]."""
        for _ in range(10):
            if not todo:
                break
            try:
                data = self.pool.get(self.codec.multi_class_filter(todo))
            except NetconfError as e:
                m = re.search(r"MO:\s*(\S+?) is not available", str(e))
                if not m:
                    raise
                bad = class_path(m.group(1)) if "=" in m.group(1) else m.group(1)
                badcls = m.group(1).rsplit(",", 1)[-1].split("=")[0]
                keep = []
                for p, a in todo:
                    norm = p if p.startswith("ManagedElement") else "ManagedElement," + p
                    if norm == bad or norm.endswith("," + badcls) or ("," + badcls + ",") in norm:
                        out[p] = []
                    else:
                        keep.append((p, a))
                if len(keep) == len(todo):
                    raise
                todo = keep
                continue
            for p, _ in todo:
                rows = []
                for dn, q, el in self.codec.iter_class(data, p):
                    if self.sim is not None and dn in self.sim:
                        continue   # simulated (created, edited or deleted): the index copy wins, added below
                    mo = self.codec.decode_mo(el, q)
                    self.index.upsert(dn, q, mo["attributes"])
                    rows.append({"dn": dn, "attributes": mo["attributes"]})
                rows.sort(key=lambda r: _dn_sort_key(r["dn"]))
                out[p] = rows
            break

    def _sim_rows(self, specs: list[tuple[str, list[str] | None]], out: dict[str, list[dict]]) -> None:
        """Simulation mode: answer live reads with the simulated MOs too (the node does not have them)."""
        for path, attrs in specs:
            norm = (path if path.startswith("ManagedElement") else "ManagedElement," + path).rstrip(",")
            extra = [{"dn": dn, "attributes": {k: a.get(k) for k in attrs} if attrs else dict(a)}
                     for dn, a in list(self.sim.items()) if a is not None and class_path(dn) == norm]
            if extra:
                out[path] = sorted((out.get(path) or []) + extra, key=lambda r: _dn_sort_key(r["dn"]))

    def search(self, text: str, mode: str = "dn", limit: int = 500) -> list[dict]:
        text = text.strip()
        if not text:
            return []
        try:
            rx = re.compile(text, re.I)
        except re.error:
            rx = re.compile(re.escape(text), re.I)
        out = []
        with self.index.lock:
            items = list(self.index.mos.items())
        for dn, v in items:
            if mode == "dn":
                if rx.search(dn):
                    out.append({"dn": dn, "q": v["q"]})
            elif mode == "attr":
                for k, val in v["a"].items():
                    if rx.search(k):
                        out.append({"dn": dn, "q": v["q"], "attr": k, "value": val})
            elif mode == "value":
                for k, val in v["a"].items():
                    if val is not None and rx.search(json.dumps(val) if not isinstance(val, str) else val):
                        out.append({"dn": dn, "q": v["q"], "attr": k, "value": val})
            if len(out) >= limit:
                break
        return out

    # ------------------------------------------------------------ writes
    def validate_changes(self, changes: list[dict]) -> list[dict]:
        """Normalise and sanity check a changeset; raises NetconfError on problems."""
        out = []
        for i, ch in enumerate(changes):
            op = ch.get("op")
            if op not in ("set", "create", "delete", "replace"):
                raise NetconfError(f"change #{i + 1}: unknown op {op!r}")
            dn = normalize_dn(ch["dn"])
            q = self.codec.class_of(dn)
            if q is None:
                raise NetconfError(f"change #{i + 1}: cannot resolve class path of {dn}")
            c = self.mom.cls(q)
            attrs = dict(ch.get("attrs") or {})
            for name in list(attrs):
                a = self.mom.attr(q, name)
                if a is None:
                    raise NetconfError(f"change #{i + 1}: {c['name']} has no attribute '{name}'")
                if a.get("key"):
                    attrs.pop(name)
                    continue
                if a.get("readOnly"):
                    raise NetconfError(f"change #{i + 1}: {c['name']}.{name} is read-only")
                if op == "set" and a.get("restricted"):
                    raise NetconfError(f"change #{i + 1}: {c['name']}.{name} is restricted "
                                       f"(can only be given when the MO is created)")
            if op in ("create", "replace"):
                for a in c["attributes"]:
                    if a.get("mandatory") and not a.get("key") and not a.get("readOnly") \
                            and attrs.get(a["name"]) in (None, "", []) and "default" not in a["type"]:
                        raise NetconfError(f"change #{i + 1}: mandatory attribute {c['name']}.{a['name']} missing")
            if op == "set" and not attrs:
                raise NetconfError(f"change #{i + 1}: no attributes to set on {dn}")
            out.append({"op": op, "dn": dn, "attrs": attrs, "q": q})
        return out

    def _masked(self, ch: list[dict]) -> list[dict]:
        """Copy of validated changes with secret values replaced, for previews and the journal."""
        out = []
        for c in ch:
            attrs = c.get("attrs")
            if attrs:
                na = {}
                for k, v in attrs.items():
                    t = ((self.mom.attr(c.get("q"), k) or {}).get("type") or {})
                    secret = t.get("kind") == "password" or (t.get("kind") == "string" and re.search(r"pass(word|wd|phrase)$", k, re.I))
                    if secret and v not in (None, ""):
                        na[k] = {"password": "********", "cleartext": True} if t.get("kind") == "password" else "********"
                    else:
                        na[k] = v
                c = {**c, "attrs": na}
            out.append(c)
        return out

    def preview(self, changes: list[dict]) -> dict:
        self.require()
        ch = self._masked(self.validate_changes(changes))
        cfg = self.codec.edit_config([{k: v for k, v in c.items() if k != "q"} for c in ch])
        return {"xml": pretty(cfg), "moshell": [to_moshell(c) for c in ch]}

    def apply_changes(self, changes: list[dict], user: str | None, comment: str | None = None,
                      undo_of: int | None = None) -> dict:
        self.require()
        if self.sim is not None:
            _sim_swm_read(self)   # [sim_swm] the simulated node may be restarting
            return self._sim_apply(changes, user, comment, undo_of)
        ch = self.validate_changes(changes)
        # capture previous state for undo/audit
        before: list[dict] = []
        for c in ch:
            if c["op"] == "set":
                try:
                    cur = self.get_mo(c["dn"], attrs=list(c["attrs"]), children=False)["attributes"]
                except NetconfError:
                    cur = {}
                before.append({"dn": c["dn"], "attrs": {k: cur.get(k) for k in c["attrs"]}})
            elif c["op"] in ("delete", "replace"):
                # capture the full prior state (a replace recreates the MO in place, so record what it was)
                try:
                    cur = self.get_mo(c["dn"])["attributes"]
                except NetconfError:
                    cur = {}
                sub = [d for d in self.index.mos if d.startswith(c["dn"] + ",")]
                before.append({"dn": c["dn"], "attrs": cur, "subtree": sub[:500]})
            else:
                before.append({"dn": c["dn"], "attrs": None})
        cfg = self.codec.edit_config([{k: v for k, v in c.items() if k != "q"} for c in ch])
        # the journal never stores secrets: XML, request and summary use masked values
        masked = self._masked(ch)
        xml = pretty(self.codec.edit_config([{k: v for k, v in c.items() if k != "q"} for c in masked]))
        summary = "; ".join(_summ(c) for c in masked)
        if len(summary) > 400:
            summary = summary[:400] + "…"
        req = [{k: v for k, v in c.items() if k != "q"} for c in masked]
        try:
            reply = self.pool.edit_config(cfg, timeout=600)
        except NetconfError as e:
            jid = db.journal_add("edit", summary, user=user, request=req, before=before, xml=xml,
                                 ok=False, error=str(e), comment=comment, undo_of=undo_of)
            self.hub.publish({"type": "journal", "id": jid, "ok": False})
            raise NetconfError(str(e), {**e.details, "journal": jid}) from e
        # refresh affected MOs in the index, and check that a set value did not stay as it was (an edit the node
        # answered <ok/> but did not commit: what COM does when the editing session stays open)
        not_kept: list[str] = []
        for c, b in zip(ch, before):
            try:
                if c["op"] == "delete":
                    self.index.remove(c["dn"])
                    continue
                cur = self.get_mo(c["dn"])["attributes"]
            except Exception:
                continue
            if c["op"] != "set":
                continue
            for k, want in c["attrs"].items():
                if isinstance(want, dict) and "cleartext" in want:
                    continue                    # passwords: the node keeps them encrypted
                old = (b.get("attrs") or {}).get(k)
                if _norm(old) != _norm(want) and _norm(cur.get(k)) == _norm(old):
                    not_kept.append(f"{c['dn']}: {k}")
        warn = (f"The node accepted the change but still shows the old value of {', '.join(not_kept[:5])}"
                f"{' …' if len(not_kept) > 5 else ''}. Check the node before relying on it.") if not_kept else None
        if warn:
            log.warning("edit not kept by the node: %s", ", ".join(not_kept))
        jid = db.journal_add("edit", summary, user=user, request=req, before=before, xml=xml,
                             result=reply + (f"\n<!-- {warn} -->" if warn else ""), ok=True, comment=comment,
                             undo_of=undo_of)
        self.hub.publish({"type": "journal", "id": jid, "ok": True, "summary": summary})
        self.changed_ts = time.time()
        self._settle([c["dn"] for c in ch if c["op"] != "delete"])
        out = {"ok": True, "journal": jid, "xml": xml, "reply": reply}
        if warn:
            out["warning"] = warn
        return out

    # ------------------------------------------------------------ simulation mode (SIM_ENV)
    def _sim_load(self) -> None:
        import os
        path = os.environ.get(SIM_ENV)
        if not path:
            return
        self.pool.block_writes = SIM_BLOCK
        self.sim, self.sim_errors = {}, []
        try:
            data = json.loads(Path(path).read_text())
        except Exception as e:
            self.sim_errors.append(f"cannot read {path}: {e}")
            log.error("simulation: cannot read %s: %s", path, e)
            return
        mos = data.get("mos", data) if isinstance(data, dict) else {}
        for raw in sorted(mos, key=_depth):
            dn, a = normalize_dn(raw), dict(mos[raw] or {})
            q = self.codec.class_of(dn)
            if q is None:
                self.sim_errors.append(f"{dn}: not a class path in this node's model (skipped)")
                continue
            unknown = [k for k in a if self.mom.attr(q, k) is None]
            if unknown:
                self.sim_errors.append(f"{dn}: no attribute {', '.join(unknown)} in the model (skipped)")
                continue
            writable = {k: v for k, v in a.items() if not (self.mom.attr(q, k) or {}).get("readOnly")}
            try:   # checked like a create: names, mandatory attributes, value encoding
                ch = self.validate_changes([{"op": "create", "dn": dn, "attrs": writable}])
                self.codec.edit_config([{k: v for k, v in c.items() if k != "q"} for c in ch])
            except Exception as e:
                self.sim_errors.append(f"{dn}: {str(e).replace('change #1: ', '')}")
            key = self._key_attr(q)
            if key and key not in a:
                a[key] = split_dn(dn)[-1][1]
            self.sim[dn] = a
        log.warning("SIMULATION MODE: %d simulated MOs from %s; writes stay in memory (%d problems)",
                    len(self.sim), path, len(self.sim_errors))
        for e in self.sim_errors:
            log.warning("simulation: %s", e)

    def _key_attr(self, q: str | None) -> str | None:
        c = self.mom.cls(q) if q else None
        return next((x["name"] for x in (c or {}).get("attributes", []) if x.get("key")), None)

    def _sim_merge(self) -> None:
        """Lay the simulated MOs (and simulated edits of real ones) over a freshly loaded index."""
        if self.sim is None:
            return
        with self.index.lock:
            for dn in sorted(self.sim, key=_depth):
                a = self.sim[dn]
                if a is None:
                    self.index.remove(dn)
                else:
                    self.index.upsert(dn, self.codec.class_of(dn), dict(a), merge=False)

    def _sim_get(self, dn: str, attrs: list[str] | None, children: bool) -> dict:
        with self.index.lock:
            m = self.index.mos.get(dn)
            if m is None:
                raise NetconfError(f"MO not found: {dn}", {"tag": "not-found"})
            a = dict(m.get("a") or {})
            kids = list(self.index.children.get(dn, [])) if children else []
            q = m.get("q") or self.codec.class_of(dn)
        if attrs:
            a = {k: a.get(k) for k in attrs}
        c = self.mom.cls(q)
        out = []
        for k in kids:
            cls, cid = split_dn(k)[-1]
            out.append({"class": cls, "id": cid, "q": (self.index.mos.get(k) or {}).get("q")})
        return {"dn": dn, "class": c["name"] if c else None, "q": q, "mim": c["mim"] if c else None, "attributes": a,
                "children": sorted(out, key=lambda x: (x["class"], _dn_sort_key(f"{x['class']}={x['id']}"))),
                "ts": time.time(), "simulated": True}

    def _ref_attrs(self, q: str | None) -> set[str]:
        c = self.mom.cls(q) if q else None
        return {x["name"] for x in (c or {}).get("attributes", []) if '"moRef"' in json.dumps(x.get("type") or {})}

    @staticmethod
    def _ref_values(v: Any) -> list[str]:
        if isinstance(v, str):
            return [v] if v.startswith("ManagedElement=") else []
        if isinstance(v, list):
            return [x for x in v if isinstance(x, str) and x.startswith("ManagedElement=")]
        return []

    def _sim_apply(self, changes: list[dict], user: str | None, comment: str | None, undo_of: int | None) -> dict:
        """An edit-config against the simulated copy: the node's checks, then applied in memory, never sent."""
        ch = self.validate_changes(changes)
        self.codec.edit_config([{k: v for k, v in c.items() if k != "q"} for c in ch])   # same encoding as a real edit
        masked = self._masked(ch)
        xml = pretty(self.codec.edit_config([{k: v for k, v in c.items() if k != "q"} for c in masked]))
        summary = "[simulated] " + "; ".join(_summ(c) for c in masked)
        if len(summary) > 400:
            summary = summary[:400] + "…"
        req = [{k: v for k, v in c.items() if k != "q"} for c in masked]
        before: list[dict] = []
        errs: list[str] = []
        with self.index.lock:
            have = {dn: dict((m or {}).get("a") or {}) for dn, m in self.index.mos.items()}
        after = dict(have)
        for c in ch:
            dn, op = c["dn"], c["op"]
            p = parent_dn(dn)
            if op == "create":
                before.append({"dn": dn, "attrs": None})
                if dn in after:
                    errs.append(f"{dn} already exists")
                elif p and p not in after:
                    errs.append(f"cannot create {dn}: its parent {p} does not exist")
                else:
                    key = self._key_attr(c["q"])
                    after[dn] = {**({key: split_dn(dn)[-1][1]} if key else {}), **c["attrs"]}
            elif op == "set":
                if dn not in after:
                    errs.append(f"cannot set {dn}: it does not exist")
                else:
                    before.append({"dn": dn, "attrs": {k: after[dn].get(k) for k in c["attrs"]}})
                    after[dn] = {**after[dn], **c["attrs"]}
            else:
                if dn not in after:
                    errs.append(f"cannot delete {dn}: it does not exist")
                else:
                    sub = [d for d in after if d.startswith(dn + ",")]
                    before.append({"dn": dn, "attrs": after[dn], "subtree": sub[:500]})
                    for d in [dn] + sub:
                        after.pop(d, None)
        # references: every changed reference must point at an MO that exists once the edit is applied, and nothing
        # left may still point into a deleted subtree (the node refuses both)
        for c in ch:
            if c["op"] == "delete":
                continue
            for k in self._ref_attrs(c["q"]) & set(c["attrs"]):
                for r in self._ref_values(c["attrs"][k]):
                    if normalize_dn(r) not in after:
                        errs.append(f"{c['dn']}.{k} points at {r}, which does not exist")
        gone = [c["dn"] for c in ch if c["op"] == "delete"]
        if gone:
            for dn, a in after.items():
                q = (self.index.mos.get(dn) or {}).get("q") or self.codec.class_of(dn)
                for k in self._ref_attrs(q) & set(a):
                    for r in self._ref_values(a[k]):
                        if any(r == g or r.startswith(g + ",") for g in gone):
                            errs.append(f"cannot delete {r}: {dn}.{k} still refers to it")
        if errs:
            msg = "[simulated] the node would refuse this edit: " + "; ".join(dict.fromkeys(errs))
            jid = db.journal_add("edit", summary, user=user, request=req, before=before, xml=xml, ok=False, error=msg,
                                 comment=comment, undo_of=undo_of)
            self.hub.publish({"type": "journal", "id": jid, "ok": False})
            raise NetconfError(msg, {"journal": jid, "simulated": True})
        with self.index.lock:
            for c in ch:
                dn = c["dn"]
                if c["op"] == "delete":
                    for d in [d for d in self.index.mos if d == dn or d.startswith(dn + ",")]:
                        self.sim[d] = None
                    self.index.remove(dn)
                else:
                    self.index.upsert(dn, c["q"], dict(after[dn]), merge=False)
                    self.sim[dn] = dict(after[dn])
        jid = db.journal_add("edit", summary, user=user, request=req, before=before, xml=xml,
                             result="simulated: applied to the in-memory copy, not sent", ok=True, comment=comment,
                             undo_of=undo_of)
        self.hub.publish({"type": "journal", "id": jid, "ok": True, "summary": summary})
        self.hub.publish({"type": "mo", "dns": [c["dn"] for c in ch], "why": "simulated edit"})
        self.changed_ts = time.time()
        return {"ok": True, "journal": jid, "xml": xml, "reply": "simulated: not sent to the node", "simulated": True}

    # re-reads after a write, in seconds from the write
    SETTLE_AT = (5.0, 20.0, 60.0)

    def _settle(self, dns: list[str]) -> None:
        """Re-read the changed MOs a few times after a write. Read-only state such as operOperatingMode or
        operationalState settles only after the node has acted on the change (a port renegotiates), and the node
        does not always notify it, so the read straight after the edit can keep a stale value in the index.
        When something moved: mark the change (hardware discovery re-collects) and tell open pages."""
        dns = list(dict.fromkeys(dns))[:50]
        if not dns:
            return

        def run():
            t0 = time.time()
            for at in self.SETTLE_AT:
                time.sleep(max(0.0, t0 + at - time.time()))
                moved = []
                for dn in dns:
                    try:
                        before = dict((self.index.mos.get(dn) or {}).get("a") or {})
                        after = self.get_mo(dn, children=False)["attributes"]
                        if any(before.get(k) != v for k, v in after.items()):
                            moved.append(dn)
                    except Exception as e:
                        log.debug("settle re-read of %s failed: %s", dn, e)
                if moved:
                    self.changed_ts = time.time()
                    self.hub.publish({"type": "mo", "dns": moved, "why": "settled after a change"})

        threading.Thread(target=run, daemon=True, name="settle").start()

    def undo(self, jid: int, user: str | None) -> dict:
        j = db.one("SELECT * FROM journal WHERE id=?", (jid,))
        if not j or j["kind"] != "edit" or not j["ok"]:
            raise NetconfError("only successful configuration edits can be undone")
        req = json.loads(j["request"] or "[]")
        before = json.loads(j["before"] or "[]")
        rev: list[dict] = []
        for c, b in reversed(list(zip(req, before))):
            if c["op"] == "set":
                rev.append({"op": "set", "dn": c["dn"], "attrs": b["attrs"]})
            elif c["op"] == "create":
                rev.append({"op": "delete", "dn": c["dn"]})
            elif c["op"] == "delete":
                q = self.codec.class_of(c["dn"])
                attrs = {}
                for k, v in (b.get("attrs") or {}).items():
                    a = self.mom.attr(q, k)
                    if a and not a.get("readOnly") and not a.get("key") and v not in (None, []):
                        attrs[k] = v
                rev.append({"op": "create", "dn": c["dn"], "attrs": attrs})
        return self.apply_changes(rev, user, comment=f"undo of change #{jid}", undo_of=jid)

    # ------------------------------------------------------------ actions
    def action(self, dn: str, action: str, params: dict | None, user: str | None) -> dict:
        self.require()
        dn = normalize_dn(dn)
        q = self.codec.class_of(dn)
        c = self.mom.cls(q)
        if not c or not any(a["name"] == action for a in c["actions"]):
            raise NetconfError(f"{c['name'] if c else dn} has no action '{action}'")
        if self.sim is not None:
            _sim_swm_read(self)   # [sim_swm] the simulated node may be restarting
            if dn not in self.index.mos:
                raise NetconfError(f"[simulated] MO not found: {dn}", {"tag": "not-found"})
            self.codec.action(dn, action, params)   # the same encoding a real action gets
            from . import sim_swm   # [sim_swm] SwM / UpgradePackage actions move the simulated SwM state machine
            if sim_swm.handles(q):
                return sim_swm.action(self, dn, action, params, user)
            safe = {k: ("********" if "pass" in k.lower() else v) for k, v in (params or {}).items()}
            summary = f"[simulated] action {dn.split(',', 1)[-1]}.{action}({', '.join(f'{k}={v}' for k, v in safe.items())})"
            jid = db.journal_add("action", summary, user=user, request={"dn": dn, "action": action, "params": safe},
                                 xml="", result="simulated: not sent to the node", ok=True)
            self.hub.publish({"type": "journal", "id": jid, "ok": True, "summary": summary})
            return {"ok": True, "journal": jid, "result": True, "reply": "simulated: not sent to the node"}
        el = self.codec.action(dn, action, params)
        xml = pretty(el)
        safe_params = {k: ("********" if "pass" in k.lower() else v) for k, v in (params or {}).items()}
        summary = f"action {dn.split(',', 1)[-1] if ',' in dn else dn}.{action}({', '.join(f'{k}={v}' for k, v in safe_params.items())})"
        xml_logged = re.sub(r"(<[^>]*[Pp]ass[^>]*>)[^<]*(</)", r"\1********\2", xml)
        try:
            reply = self.pool.dispatch(el, timeout=900)
        except NetconfError as e:
            jid = db.journal_add("action", summary, user=user, request={"dn": dn, "action": action, "params": safe_params},
                                 xml=xml_logged, ok=False, error=str(e))
            raise NetconfError(str(e), {**e.details, "journal": jid}) from e
        result = self._parse_action_reply(reply, dn, action, q)
        jid = db.journal_add("action", summary, user=user, request={"dn": dn, "action": action, "params": safe_params},
                             xml=xml_logged, result=reply, ok=True)
        self.hub.publish({"type": "journal", "id": jid, "ok": True, "summary": summary})
        return {"ok": True, "journal": jid, "result": result, "reply": reply}

    def _parse_action_reply(self, reply: str, dn: str, action: str, q: str | None):
        try:
            root = etree.fromstring(reply.encode() if isinstance(reply, str) else reply)
        except Exception:
            return reply
        for el in root.iter():
            if isinstance(el.tag, str) and localname(el) == action:
                c = self.mom.cls(q)
                adef = next((x for x in (c or {}).get("actions", []) if x["name"] == action), None)
                rt = (adef or {}).get("returns") or {"kind": "string"}
                out = {}
                for ch in el:
                    if not isinstance(ch.tag, str):
                        continue
                    n = localname(ch)
                    if n == "returnValue":
                        t = rt.get("of", rt) if rt.get("kind") == "sequence" else rt
                        v = self.codec.decode_value(ch, t)
                        if rt.get("kind") == "sequence":
                            out.setdefault("returnValue", []).append(v)
                        else:
                            out["returnValue"] = v
                    else:
                        out[n] = self.codec.decode_value(ch, {"kind": "string"})
                return out
        if root.find(".//{*}ok") is not None:
            return {"ok": True}
        return reply

    def progress(self, dn: str) -> dict:
        """Read async-action progress attributes of an MO."""
        dn = normalize_dn(dn)
        q = self.codec.class_of(dn)
        names = [a["name"] for a in (self.mom.cls(q) or {}).get("attributes", []) if a["name"] in PROGRESS_ATTRS]
        if not names:
            return {"dn": dn, "progress": None}
        mo = self.get_mo(dn, attrs=names, children=False)
        return {"dn": dn, "progress": {k: mo["attributes"].get(k) for k in names}}

    def wait_progress(self, dn: str, action_id: int | None = None, timeout: float = 300, poll: float = 2.0,
                      action_name: str | None = None) -> dict:
        """Poll the progress report of an MO until the action finishes."""
        t0 = time.time()
        last = None
        while time.time() - t0 < timeout:
            p = self.progress(dn)["progress"] or {}
            reports = []
            for v in p.values():
                if isinstance(v, list):
                    reports.extend(x for x in v if isinstance(x, dict))
                elif isinstance(v, dict):
                    reports.append(v)
            match = None
            for r in reports:
                if action_id is not None and str(r.get("actionId")) == str(action_id):
                    match = r
                elif action_id is None and (action_name is None or r.get("actionName") == action_name):
                    match = r
            if match:
                last = match
                if str(match.get("state", "")).upper() in ("FINISHED", "CANCELLED"):
                    return match
            time.sleep(poll)
        raise NetconfError(f"timed out waiting for action progress on {dn}", {"last": last})


def _sim_swm_read(node: "Node") -> None:
    """[sim_swm] Simulation mode: advance the simulated SwM (sim_swm.py); while it restarts the node, reads fail."""
    from . import sim_swm
    sim_swm.before_read(node)


def _state_of(a: dict) -> dict:
    s = {}
    for k in ("administrativeState", "operationalState", "availabilityStatus"):
        if k in a and a[k] not in (None, []):
            s[k] = a[k]
    return s


def _norm(v) -> str:
    """Comparable form of an attribute value (the node answers typed values; requests may carry strings)."""
    if isinstance(v, (dict, list)):
        return json.dumps(v, sort_keys=True, default=str).lower()
    return "" if v is None else str(v).lower()


def _summ(c: dict) -> str:
    short = c["dn"].replace("ManagedElement=1,", "")
    if c["op"] == "set":
        return f"set {short} " + ", ".join(f"{k}={_short(v)}" for k, v in c["attrs"].items())
    if c["op"] == "create":
        return f"create {short}"
    return f"delete {short}"


def _short(v) -> str:
    s = json.dumps(v) if not isinstance(v, str) else v
    return s if len(s) < 60 else s[:57] + "…"


def to_moshell(c: dict) -> str:
    """Equivalent moshell command, for operator reference."""
    short = c["dn"].replace("ManagedElement=1,", "")
    if c["op"] == "delete":
        return f"del {short}"
    if c["op"] == "create":
        parts = []
        for k, v in c["attrs"].items():
            if v is None or v == [] or v == "":
                continue  # left out of the create, as in the NETCONF payload
            parts.append(f"{k}={_mos_val(v)}")
        return f"cr {short}" + (" " + " ".join(parts) if parts else "")
    return "\n".join(f"set {short} {k} {_mos_val(v)}" for k, v in c["attrs"].items())


def _mos_val(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, list):
        if v and isinstance(v[0], dict):
            return ";".join(",".join(f"{k}={_mos_val(x)}" for k, x in d.items()) for d in v)
        return " ".join(_mos_val(x) for x in v)
    if isinstance(v, dict):
        return ",".join(f"{k}={_mos_val(x)}" for k, x in v.items())
    return str(v)
