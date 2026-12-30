"""NETCONF access to an Ericsson COM/RCS node.

* A small pool of ncclient sessions (blocking, used from worker threads)
* MOM-driven encoding of filters / edit-config / actions
* MOM-driven decoding of replies into plain JSON
"""
from __future__ import annotations

import logging
import re
import threading
import time
from contextlib import contextmanager
from typing import Any, Iterable

from lxml import etree
from ncclient import manager
from ncclient.operations.rpc import RPCError
from ncclient.xml_ import to_ele

from .mom import MomModel

log = logging.getLogger("netconf")

NC_NS = "urn:ietf:params:xml:ns:netconf:base:1.0"
ACTION_NS = "urn:com:ericsson:ecim:1.0"
XC = "{%s}" % NC_NS

RDN_SPLIT = re.compile(r",(?=[A-Za-z][A-Za-z0-9_]*=)")


class NetconfError(Exception):
    def __init__(self, message: str, details: dict | None = None):
        super().__init__(message)
        self.details = details or {}


# --------------------------------------------------------------------- DN utils
def split_dn(dn: str) -> list[tuple[str, str]]:
    dn = dn.strip().strip(",")
    if not dn:
        return []
    out = []
    for part in RDN_SPLIT.split(dn):
        if "=" not in part:
            raise ValueError(f"bad RDN '{part}' in '{dn}'")
        c, v = part.split("=", 1)
        out.append((c.strip(), v))
    return out


def join_dn(rdns: Iterable[tuple[str, str]]) -> str:
    return ",".join(f"{c}={v}" for c, v in rdns)


def normalize_dn(dn: str) -> str:
    rdns = split_dn(dn)
    if rdns and rdns[0][0] != "ManagedElement":
        rdns = [("ManagedElement", "1")] + rdns
    return join_dn(rdns)


def localname(el) -> str:
    return etree.QName(el).localname


# ------------------------------------------------------------------- codec
class Codec:
    """Translate between JSON values and the node's XML, guided by the MOM."""

    def __init__(self, mom: MomModel):
        self.mom = mom

    # ---- element building -------------------------------------------------
    def _el(self, parent, q: str | None, parent_ns: str | None, simple: str | None = None):
        """Create the element of an MO of qualified class q (tag = simple class name)."""
        name = simple or (self.mom.simple(q) if q else "")
        ns = self.mom.namespace_of(q) or parent_ns
        tag = f"{{{ns}}}{name}" if ns else name
        if parent is None:
            el = etree.Element(tag, nsmap={None: ns} if ns else None)
        elif ns and ns != parent_ns:
            el = etree.SubElement(parent, tag, nsmap={None: ns})
        else:
            el = etree.SubElement(parent, tag)
        return el, ns

    def resolve(self, dn: str) -> tuple[list[tuple[str, str]], list[str | None]]:
        rdns = split_dn(normalize_dn(dn))
        return rdns, self.mom.resolve_dn(rdns)

    def class_of(self, dn: str) -> str | None:
        rdns, qs = self.resolve(dn)
        return qs[-1] if qs else None

    def build_path(self, dn: str, root=None, root_ns=None):
        """Return (top, leaf, leaf_ns, leaf_qualified_class) for a DN."""
        rdns, qs = self.resolve(dn)
        top = None
        cur = root
        ns = root_ns
        q = None
        for (simple, val), q in zip(rdns, qs):
            el, ns = self._el(cur, q, ns, simple)
            key = self.mom.key_of(q) if q else simple[0].lower() + simple[1:] + "Id"
            k = etree.SubElement(el, f"{{{ns}}}{key}" if ns else key)
            k.text = val
            if top is None:
                top = el
            cur = el
        return top, cur, ns, q

    def leaf(self, parent, ns, name):
        return etree.SubElement(parent, f"{{{ns}}}{name}" if ns else name)

    # ---- filters ------------------------------------------------------------
    def mo_filter(self, dn: str, attrs: list[str] | None = None, with_children: bool = True,
                  child_class_filter: list[str] | None = None, exclude_children: set[str] | None = None):
        top, leaf, ns, q = self.build_path(dn)
        c = self.mom.cls(q)
        if c is not None:
            names = attrs if attrs else [a["name"] for a in c["attributes"] if not a.get("key")]
            for n in names:
                self.leaf(leaf, ns, n)
        if with_children:
            for rel in self.mom.child_classes(q):
                if child_class_filter and rel["name"] not in child_class_filter:
                    continue
                if exclude_children and rel["name"] in exclude_children:
                    continue
                ch, chns = self._el(leaf, rel["class"], ns)
                self.leaf(ch, chns, self.mom.key_of(rel["class"]))
        return top

    def class_instances_filter(self, parent_dn: str, child_class: str, attrs: list[str] | None = None):
        top, leaf, ns, pq = self.build_path(parent_dn)
        cq = self.mom.child_class(pq, child_class) if ":" not in child_class else child_class
        ch, chns = self._el(leaf, cq, ns)
        self.leaf(ch, chns, self.mom.key_of(cq))
        c = self.mom.cls(cq)
        if c is not None:
            names = attrs if attrs is not None else [a["name"] for a in c["attributes"] if not a.get("key")]
            for n in names:
                self.leaf(ch, chns, n)
        return top

    def keys_tree_filter(self, max_repeat: int = 2):
        """A subtree filter selecting only the key leaf of every MO in the model."""
        rootq = self.mom.ROOT
        root, ns = self._el(None, rootq, None)
        self.leaf(root, ns, self.mom.key_of(rootq))

        def rec(parent_el, parent_q, parent_ns, path):
            for rel in self.mom.child_classes(parent_q):
                cq = rel["class"]
                if path.count(cq) >= max_repeat:
                    continue
                el, cns = self._el(parent_el, cq, parent_ns)
                self.leaf(el, cns, self.mom.key_of(cq))
                rec(el, cq, cns, path + [cq])

        rec(root, rootq, ns, [rootq])
        return root

    def multi_class_filter(self, specs: list[tuple[str, list[str] | None]]):
        """specs: [(class-path like 'ENodeBFunction,EUtranCellFDD', attrs)].

        Builds a single filter returning all instances of each class path (any id)
        with the listed attributes (None => all attributes, [] => keys only).
        """
        rootq = self.mom.ROOT
        root, ns = self._el(None, rootq, None)
        self.leaf(root, ns, "managedElementId")
        nodes: dict[tuple, Any] = {("ManagedElement",): (root, ns, rootq)}
        for path, attrs in specs:
            parts = [p for p in path.split(",") if p]
            if parts[0] != "ManagedElement":
                parts = ["ManagedElement"] + parts
            for i in range(1, len(parts)):
                key = tuple(parts[: i + 1])
                if key not in nodes:
                    pel, pns, pq = nodes[tuple(parts[:i])]
                    cq = self.mom.child_class(pq, parts[i])
                    el, cns = self._el(pel, cq, pns, parts[i])
                    self.leaf(el, cns, self.mom.key_of(cq))
                    nodes[key] = (el, cns, cq)
            el, cns, cq = nodes[tuple(parts)]
            c = self.mom.cls(cq)
            names = attrs if attrs is not None else ([a["name"] for a in c["attributes"] if not a.get("key")] if c else [])
            have = {localname(x) for x in el}
            for n in names:
                if n not in have:
                    self.leaf(el, cns, n)
        return root

    # ---- value encoding -------------------------------------------------------
    def encode_value(self, parent, ns, name: str, t: dict, value: Any) -> None:
        kind = t.get("kind")
        if value is None:
            e = self.leaf(parent, ns, name)
            e.set(XC + "operation", "delete")
            return
        if kind == "sequence":
            vals = value if isinstance(value, list) else [value]
            if not vals:
                e = self.leaf(parent, ns, name)
                e.set(XC + "operation", "delete")
                return
            for v in vals:
                self.encode_value(parent, ns, name, t.get("of") or {"kind": "string"}, v)
            return
        if kind == "struct":
            e = self.leaf(parent, ns, name)
            sd = self.mom.struct_def(t) or {"members": []}
            mtypes = {m["name"]: m["type"] for m in sd.get("members", [])}
            if isinstance(value, dict):
                # a struct is written as a whole: members without a value are simply left out
                for mk, mv in value.items():
                    if mv is None or (isinstance(mv, list) and not mv):
                        continue
                    self.encode_value(e, ns, mk, mtypes.get(mk, {"kind": "string"}), mv)
            return
        if kind == "password":
            e = self.leaf(parent, ns, name)
            if isinstance(value, dict):
                pw = value.get("password", "")
                clear = value.get("cleartext", True)
            else:
                pw, clear = str(value), True
            if re.fullmatch(r"\d+:[A-Za-z0-9+/=]+", pw or "") and "cleartext" not in (value if isinstance(value, dict) else {}):
                clear = False  # already-encrypted value read back from the node
            p = self.leaf(e, ns, "password")
            p.text = pw
            if clear:
                self.leaf(e, ns, "cleartext")
            return
        if kind == "empty":
            e = self.leaf(parent, ns, name)
            if value in (False, "false", 0):
                e.set(XC + "operation", "delete")
            return
        e = self.leaf(parent, ns, name)
        if kind == "boolean":
            e.text = "true" if value in (True, "true", "True", 1, "1") else "false"
        elif isinstance(value, float) and value.is_integer() and kind == "int":
            e.text = str(int(value))
        else:
            e.text = str(value)

    def edit_config(self, changes: list[dict]):
        """changes: [{op: set|create|delete, dn, attrs?: {name: value}}] -> <config> element.

        All changes are merged into one ManagedElement tree (shared RDN prefixes reuse
        the same element) so the node applies them as one transaction. An MO created in
        the changeset is one element: children created (or set) under it in the same
        changeset are nested inside it, in either order, never sent as a second sibling
        entry with the same key.
        """
        cfg = etree.Element(f"{{{NC_NS}}}config", nsmap={"xc": NC_NS})
        nodes: dict[tuple, tuple] = {}
        deleted: set[tuple] = set()
        for ch in changes:
            op = ch["op"]
            dn = normalize_dn(ch["dn"])
            rdns, qs = self.resolve(dn)
            if not qs or qs[-1] is None:
                raise NetconfError(f"Unknown MO class in DN {dn}")
            full = tuple(rdns)
            if op == "delete":
                # deleting an MO deletes its subtree: a delete under an MO already deleted here adds nothing, and a
                # delete of an MO whose children were deleted first (an undo of a nested create, newest first) turns
                # that MO's element into the delete instead of sending a second sibling entry with the same key
                if any(full[:i] in deleted for i in range(1, len(full) + 1)):
                    continue
                deleted.add(full)
                if full in nodes and nodes[full][0].get(XC + "operation") is None:
                    el, ns = nodes.pop(full)
                    for kid in list(el)[1:]:
                        el.remove(kid)
                    el.set(XC + "operation", "delete")
                    for k in [k for k in nodes if k[: len(full)] == full]:
                        nodes.pop(k)
                    continue
            parent, pns = cfg, None
            for i, ((simple, val), q) in enumerate(zip(rdns, qs)):
                key = tuple(rdns[: i + 1])
                last = i == len(rdns) - 1
                if key in nodes and not last:
                    parent, pns = nodes[key]
                    continue
                if key in nodes and last and (op == "set" or (
                        op in ("create", "replace") and nodes[key][0].get(XC + "operation") is None)):
                    # a set merges into the MO's element; a create of an MO that so far was
                    # only a path element (a child was staged first) turns that element into the create
                    el, ns = nodes[key]
                else:
                    el, ns = self._el(None if parent is cfg else parent, q, pns, simple)
                    if parent is cfg:
                        cfg.append(el)
                    k = etree.SubElement(el, f"{{{ns}}}{self.mom.key_of(q)}" if ns else self.mom.key_of(q))
                    k.text = val
                    if not last or op in ("set", "create", "replace"):
                        nodes[key] = (el, ns)
                parent, pns = el, ns
            leaf, ns, cls = parent, pns, qs[-1]
            if op == "create":
                leaf.set(XC + "operation", "create")
            elif op == "replace":
                leaf.set(XC + "operation", "replace")
            elif op == "delete":
                leaf.set(XC + "operation", "delete")
            for name, value in (ch.get("attrs") or {}).items():
                a = self.mom.attr(cls, name)
                t = a["type"] if a else {"kind": "string"}
                if a and a.get("key"):
                    continue
                if op in ("create", "replace") and (value is None or (isinstance(value, list) and not value)
                                       or (t.get("kind") == "empty" and value in (False, "false", 0))):
                    continue  # nothing to give: an unset value inside a create/replace is left out, not deleted
                if op == "delete":
                    continue
                self.encode_value(leaf, ns, name, t, value)
        return cfg

    def action(self, dn: str, action: str, params: dict | None):
        act = etree.Element(f"{{{ACTION_NS}}}action", nsmap={None: ACTION_NS})
        data = etree.SubElement(act, f"{{{ACTION_NS}}}data")
        top, leaf, ns, cls = self.build_path(dn)
        data.append(top)
        a = self.leaf(leaf, ns, action)
        c = self.mom.cls(cls)
        adef = next((x for x in (c or {}).get("actions", []) if x["name"] == action), None)
        ptypes = {p["name"]: p["type"] for p in (adef or {}).get("params", [])}
        for k, v in (params or {}).items():
            if v is None or v == "":
                continue
            self.encode_value(a, ns, k, ptypes.get(k, {"kind": "string"}), v)
        return act

    # ---- decoding -------------------------------------------------------------
    def decode_value(self, el, t: dict):
        if el.get("unset") == "true":
            return None
        kind = t.get("kind")
        if kind == "struct" or kind == "password" or (len(el) and kind not in ("sequence",)):
            sd = self.mom.struct_def(t) if kind in ("struct",) else None
            mtypes = {m["name"]: m["type"] for m in (sd or {}).get("members", [])}
            out: dict[str, Any] = {}
            for ch in el:
                if not isinstance(ch.tag, str):
                    continue
                n = localname(ch)
                mt = mtypes.get(n, {"kind": "string"})
                v = self.decode_value(ch, mt.get("of", mt) if mt.get("kind") == "sequence" else mt)
                if mt.get("kind") == "sequence":
                    out.setdefault(n, []).append(v)
                elif n in out:
                    if not isinstance(out[n], list):
                        out[n] = [out[n]]
                    out[n].append(v)
                else:
                    out[n] = v
            if sd:
                for m in sd.get("members", []):
                    if m["name"] not in out:
                        out[m["name"]] = [] if m["type"].get("kind") == "sequence" else None
            if kind == "password" and not out:
                return {"password": (el.text or "")}
            return out
        txt = el.text if el.text is not None else ""
        if kind == "int":
            try:
                return int(txt)
            except ValueError:
                return txt
        if kind == "float":
            try:
                return float(txt)
            except ValueError:
                return txt
        if kind == "boolean":
            return txt.strip().lower() == "true"
        if kind == "empty":
            return True
        return txt

    def decode_mo(self, el, q: str | None) -> dict:
        """Decode the attributes and child-MO references of one MO element."""
        c = self.mom.cls(q)
        adefs = {a["name"]: a for a in (c or {}).get("attributes", [])}
        attrs: dict[str, Any] = {}
        children: list[dict] = []
        for ch in el:
            if not isinstance(ch.tag, str):
                continue
            n = localname(ch)
            if n[:1].isupper():
                cq = self.mom.child_class(q, n)
                key = self.mom.key_of(cq) if cq else n[0].lower() + n[1:] + "Id"
                kv = None
                for k in ch:
                    if isinstance(k.tag, str) and localname(k) == key:
                        kv = k.text
                        break
                if kv is not None:
                    children.append({"class": n, "q": cq, "id": kv})
                continue
            a = adefs.get(n)
            t = a["type"] if a else {"kind": "string"}
            if t.get("kind") == "sequence":
                inner = t.get("of") or {"kind": "string"}
                if ch.get("unset") == "true":
                    attrs.setdefault(n, None)
                    continue
                cur = attrs.get(n)
                if not isinstance(cur, list):
                    cur = []
                cur.append(self.decode_value(ch, inner))
                attrs[n] = cur
            else:
                v = self.decode_value(ch, t)
                if n in attrs:  # unexpected repetition -> list
                    if not isinstance(attrs[n], list):
                        attrs[n] = [attrs[n]]
                    attrs[n].append(v)
                else:
                    attrs[n] = v
        return {"attributes": attrs, "children": children}

    def find_mo(self, data_el, dn: str):
        """Navigate reply <data> to the element of a DN."""
        cur = data_el
        rdns, qs = self.resolve(dn)
        for (cls, val), q in zip(rdns, qs):
            key = self.mom.key_of(q) if q else cls[0].lower() + cls[1:] + "Id"
            nxt = None
            for ch in cur:
                if isinstance(ch.tag, str) and localname(ch) == cls:
                    for k in ch:
                        if isinstance(k.tag, str) and localname(k) == key and (k.text or "") == val:
                            nxt = ch
                            break
                if nxt is not None:
                    break
            if nxt is None:
                return None
            cur = nxt
        return cur

    def walk_mos(self, el, q: str | None, dn: str):
        """Yield (dn, qualified_class, element) for el and all MO descendants."""
        yield dn, q, el
        for ch in el:
            if not isinstance(ch.tag, str):
                continue
            n = localname(ch)
            if not n[:1].isupper():
                continue
            cq = self.mom.child_class(q, n)
            key = self.mom.key_of(cq) if cq else n[0].lower() + n[1:] + "Id"
            kv = None
            for k in ch:
                if isinstance(k.tag, str) and localname(k) == key:
                    kv = k.text
                    break
            if kv is None:
                continue
            yield from self.walk_mos(ch, cq, f"{dn},{n}={kv}")

    def iter_class(self, data_el, path: str):
        """Yield (dn, q, element) for every instance matching a class path like
        'ENodeBFunction,EUtranCellFDD' in a reply."""
        parts = [p for p in path.split(",") if p]
        if parts and parts[0] != "ManagedElement":
            parts = ["ManagedElement"] + parts
        level = [("", None, data_el)]
        for i, simple in enumerate(parts):
            nxt = []
            for dn, q, el in level:
                cq = self.mom.ROOT if i == 0 else self.mom.child_class(q, simple)
                key = self.mom.key_of(cq) if cq else simple[0].lower() + simple[1:] + "Id"
                for ch in el:
                    if isinstance(ch.tag, str) and localname(ch) == simple:
                        kv = None
                        for k in ch:
                            if isinstance(k.tag, str) and localname(k) == key:
                                kv = k.text
                                break
                        if kv is not None:
                            nxt.append(((dn + "," if dn else "") + f"{simple}={kv}", cq, ch))
            level = nxt
        return level


# --------------------------------------------------------------------- sessions
class NetconfPool:
    def __init__(self, host: str, port: int, user: str, password: str, size: int = 2, timeout: int = 120):
        self.host, self.port, self.user, self.password = host, port, user, password
        self.size = size
        self.timeout = timeout
        self._sessions: list[dict] = []
        self._cv = threading.Condition()
        self.last_error: str | None = None
        self.capabilities: list[str] = []
        self.connected_at: float | None = None

    def _open(self):
        m = manager.connect(
            host=self.host, port=self.port, username=self.user, password=self.password,
            hostkey_verify=False, look_for_keys=False, allow_agent=False,
            timeout=self.timeout, device_params={"name": "default"},
            manager_params={"timeout": self.timeout},
        )
        m.raise_mode = 1  # RaiseMode.ERRORS
        return m

    def _connect(self):
        m = self._open()
        self.capabilities = list(m.server_capabilities)
        self.connected_at = time.time()
        return m

    def oneshot(self, fn, timeout: int | None = None):
        """Run fn on a fresh session that is closed straight afterwards.

        Ericsson COM keeps a session's transaction open until the session closes: an edit is committed only then, and
        a later edit-config on a session that sent an <action> is refused ("Not allowed to mix set/create/delete with
        action in the same transaction!"). Edits and actions therefore never run on the pooled (read) sessions. Closing the session does not stop
        an asynchronous action (createBackup, export): the node keeps running it and reports progress on the MO."""
        try:
            m = self._open()
        except Exception as e:
            self.last_error = str(e)
            raise NetconfError(f"NETCONF transport error: {e}")
        try:
            m.timeout = timeout or self.timeout
            return fn(m)
        except RPCError as e:
            raise NetconfError(rpc_error_text(e), rpc_error_details(e)) from e
        except NetconfError:
            raise
        except Exception as e:
            self.last_error = str(e)
            raise NetconfError(f"NETCONF transport error: {e}")
        finally:
            try:
                m.close_session()
            except Exception:
                pass

    def reset_idle(self) -> None:
        """Close the pooled sessions nobody is using; the next call reconnects."""
        with self._cv:
            for slot in self._sessions:
                if not slot["busy"] and slot["m"] is not None:
                    try:
                        slot["m"].close_session()
                    except Exception:
                        pass
                    slot["m"] = None

    @contextmanager
    def session(self, timeout: int | None = None):
        slot = None
        with self._cv:
            while True:
                for s in self._sessions:
                    if not s["busy"]:
                        slot = s
                        break
                if slot is None and len(self._sessions) < self.size:
                    slot = {"m": None, "busy": False}
                    self._sessions.append(slot)
                if slot is not None:
                    slot["busy"] = True
                    break
                self._cv.wait(timeout=5)
        try:
            if slot["m"] is None or not slot["m"].connected:
                slot["m"] = self._connect()
            m = slot["m"]
            m.timeout = timeout or self.timeout
            yield m
        except Exception as e:
            self.last_error = str(e)
            # Drop broken sessions so the next call reconnects
            if not isinstance(e, RPCError):
                try:
                    if slot["m"] is not None:
                        slot["m"].close_session()
                except Exception:
                    pass
                slot["m"] = None
            raise
        finally:
            with self._cv:
                slot["busy"] = False
                self._cv.notify_all()

    def call(self, fn, retries: int = 1, timeout: int | None = None):
        last = None
        for attempt in range(retries + 1):
            try:
                with self.session(timeout) as m:
                    return fn(m)
            except RPCError as e:
                raise NetconfError(rpc_error_text(e), rpc_error_details(e)) from e
            except Exception as e:  # transport problems -> reconnect & retry
                last = e
                log.warning("NETCONF call failed (attempt %d): %s", attempt + 1, e)
                time.sleep(0.5)
        raise NetconfError(f"NETCONF transport error: {last}")

    def close(self):
        with self._cv:
            for s in self._sessions:
                try:
                    if s["m"] is not None:
                        s["m"].close_session()
                except Exception:
                    pass
            self._sessions.clear()

    # ---- operations (blocking) ----------------------------------------------
    def get(self, filter_el, timeout: int | None = None):
        xml = etree.tostring(filter_el).decode()

        def fn(m):
            r = m.get(filter=("subtree", xml))
            return r.data_ele

        return self.call(fn, timeout=timeout)

    def get_config(self, filter_el=None, timeout: int | None = None):
        def fn(m):
            if filter_el is None:
                r = m.get_config(source="running")
            else:
                r = m.get_config(source="running", filter=("subtree", etree.tostring(filter_el).decode()))
            return r.data_ele

        return self.call(fn, timeout=timeout)

    # Simulation mode (node.SIM_ENV) sets this: nothing but reads may reach the node.
    block_writes: str | None = None
    READ_RPCS = frozenset({"get", "get-config", "get-schema", "close-session"})

    def _guard(self, what: str) -> None:
        if self.block_writes and what not in self.READ_RPCS:
            raise NetconfError(f"{self.block_writes}: '{what}' was not sent to the node")

    def edit_config(self, config_el, timeout: int | None = None):
        """Send an edit and commit it.

        Ericsson COM commits a session's edits only when that session closes: another session does not see an
        edit-config answered <ok/> until then (measured on the 5216, 20.Q4). So every edit runs on its own session,
        closed here before returning; a refusal at that point (the commit) is an error, never a silent loss. The pooled
        sessions only read, and they see a change as soon as the editing session has closed."""
        self._guard("edit-config")
        xml = etree.tostring(config_el).decode()

        def fn(m):
            r = m.edit_config(target="running", config=xml, error_option="rollback-on-error")
            try:
                m.close_session()          # = commit
            except RPCError as e:
                raise NetconfError("The node accepted the edit but refused it on commit: " + rpc_error_text(e),
                                   rpc_error_details(e)) from e
            return r.xml

        return self.oneshot(fn, timeout=timeout)

    def dispatch(self, rpc_el, timeout: int | None = None):
        """An <action> (or any other RPC) on its own session: see oneshot."""
        self._guard(localname(rpc_el))

        def fn(m):
            r = m.dispatch(rpc_el)
            try:
                m.close_session()          # = commit of the action's transaction
            except RPCError as e:
                raise NetconfError("The node ran the action but refused it on commit: " + rpc_error_text(e),
                                   rpc_error_details(e)) from e
            except Exception:
                pass                       # the node may drop the session itself (restart, activate): not a refusal
            return r.xml

        return self.oneshot(fn, timeout=timeout)

    def raw_rpc(self, xml_text: str, timeout: int | None = None) -> str:
        el = to_ele(xml_text)
        if localname(el) == "rpc":
            el = el[0]
        self._guard(localname(el))

        def fn(m):
            try:
                r = m.dispatch(el)
            except RPCError as e:
                return etree.tostring(e.xml, pretty_print=True).decode() if e.xml is not None else str(e)
            # COM commits on close: close here so a refusal at commit shows in the console instead of being lost
            try:
                m.close_session()
            except RPCError as e:
                err = etree.tostring(e.xml, pretty_print=True).decode() if e.xml is not None else str(e)
                return r.xml + "\n<!-- the node refused this on commit (close-session): -->\n" + err
            except Exception:
                pass
            return r.xml

        # the NETCONF console can send actions too: keep them off the pooled sessions
        return self.oneshot(fn, timeout=timeout)


MIXED_ACTION = "mix set/create/delete with action"


def rpc_error_text(e: RPCError) -> str:
    parts = []
    for err in getattr(e, "errors", None) or [e]:
        msg = getattr(err, "message", None) or str(err)
        info = getattr(err, "info", None)
        path = getattr(err, "path", None)
        s = (msg or "").strip()
        if path:
            s += f" (path: {path.strip()})"
        if info and info.strip() and info.strip() not in s:
            # strip XML tags out of error-info
            s += " " + re.sub(r"<[^>]+>", " ", info).strip()
        parts.append(re.sub(r"\s+", " ", s))
    return "; ".join(p for p in parts if p) or "RPC error"


def rpc_error_details(e: RPCError) -> dict:
    return {
        "tag": getattr(e, "tag", None),
        "type": getattr(e, "type", None),
        "severity": getattr(e, "severity", None),
        "path": getattr(e, "path", None),
        "message": getattr(e, "message", None),
        "info": getattr(e, "info", None),
    }


def pretty(el) -> str:
    return etree.tostring(el, pretty_print=True).decode()
