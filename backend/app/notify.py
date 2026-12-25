"""NETCONF notification listener (RFC 5277) on a dedicated session.

Ericsson COM sends <events> with AVC / objectCreated / objectDeleted and alarm
notifications. We parse them generically, persist them, keep the MO index current
and fan them out to websocket clients.
"""
from __future__ import annotations

import json
import logging
import threading
import time

from lxml import etree
from ncclient import manager

from . import db
from .netconf import localname

log = logging.getLogger("notify")


class NotificationListener:
    def __init__(self, node) -> None:
        self.node = node
        self.thread: threading.Thread | None = None
        self.stop_flag = threading.Event()
        self.status = "stopped"
        self.error: str | None = None
        self.count = 0
        self.last_event: float | None = None
        self.connected_since: float | None = None

    def start(self) -> None:
        self.stop_flag.clear()
        self.thread = threading.Thread(target=self._run, name="netconf-notify", daemon=True)
        self.thread.start()

    def stop(self) -> None:
        self.stop_flag.set()

    def _run(self) -> None:
        self.node.bind()
        backoff = 5
        while not self.stop_flag.is_set():
            n = self.node.settings.node
            m = None
            try:
                self.status = "connecting"
                m = manager.connect(host=n.host, port=n.netconf_port, username=n.username, password=n.password,
                                    hostkey_verify=False, look_for_keys=False, allow_agent=False, timeout=60,
                                    device_params={"name": "default"})
                m.create_subscription()
                self.status = "subscribed"
                self.connected_since = time.time()
                self.error = None
                backoff = 5
                while not self.stop_flag.is_set() and m.connected:
                    notif = m.take_notification(block=True, timeout=10)
                    if notif is None:
                        continue
                    try:
                        self._handle(notif.notification_xml)
                    except Exception:
                        log.exception("cannot handle notification")
                self.status = "disconnected"
            except Exception as e:
                self.status = "error"
                self.error = str(e)
                log.warning("notification session error: %s", e)
            finally:
                try:
                    if m is not None:
                        m.close_session()
                except Exception:
                    pass
            self.stop_flag.wait(backoff)
            backoff = min(backoff * 2, 120)

    # ----------------------------------------------------------------- parsing
    def _handle(self, xml: str) -> None:
        root = etree.fromstring(xml.encode() if isinstance(xml, str) else xml)
        event_time = None
        for el in root:
            if isinstance(el.tag, str) and localname(el) == "eventTime":
                event_time = el.text
        events = []
        for el in root:
            if not isinstance(el.tag, str) or localname(el) == "eventTime":
                continue
            if localname(el) == "events":
                for ev in el:
                    if isinstance(ev.tag, str):
                        events.append(self._parse_event(ev, el.get("dnPrefix")))
            else:
                events.append(self._parse_event(el, None))
        now = time.time()
        for ev in events:
            ev["eventTime"] = event_time
            ev["ts"] = now
            self.count += 1
            self.last_event = now
            eid = db.execute("INSERT INTO events(ts,event_time,type,dn,summary,data,raw) VALUES (?,?,?,?,?,?,?)",
                             (now, event_time, ev["type"], ev.get("dn"), ev.get("summary"),
                              json.dumps(ev.get("attrs")), xml if len(xml) < 200000 else xml[:200000]))
            ev["id"] = eid
            self._update_index(ev)
            self.node.hub.publish({"type": "event", "event": ev})

    def _parse_event(self, ev, dn_prefix) -> dict:
        typ = localname(ev)
        dn = ev.get("dn") or ev.get("source") or ev.get("managedObjectInstance")
        attrs: dict = {}
        extra: dict = {}
        for ch in ev:
            if not isinstance(ch.tag, str):
                continue
            n = localname(ch)
            if n == "attr":
                name = ch.get("name")
                vals = [self._val(v) for v in ch if isinstance(v.tag, str)]
                if not vals and ch.text and ch.text.strip():
                    vals = [ch.text.strip()]
                attrs[name] = vals[0] if len(vals) == 1 else vals
            else:
                extra[n] = self._val(ch)
        if dn is None:
            dn = extra.get("source") or extra.get("dn") or extra.get("managedObject")
        if typ.lower() == "avc":
            summary = ", ".join(f"{k}={_s(v)}" for k, v in attrs.items())
        elif "alarm" in typ.lower():
            summary = " ".join(str(extra.get(k)) for k in ("perceivedSeverity", "activeSeverity", "specificProblem",
                                                            "additionalText") if extra.get(k))
            attrs = {**extra, **attrs}
        else:
            summary = ", ".join(f"{k}={_s(v)}" for k, v in attrs.items())[:300]
            if extra:
                attrs = {**extra, **attrs}
        return {"type": typ, "dn": dn, "attrs": attrs, "summary": summary[:500] if summary else ""}

    def _val(self, el):
        kids = [c for c in el if isinstance(c.tag, str)]
        if not kids:
            return (el.text or "").strip()
        if all(localname(k) == "v" for k in kids):
            vs = [self._val(k) for k in kids]
            return vs[0] if len(vs) == 1 else vs
        out = {}
        for k in kids:
            n = k.get("name") or localname(k)
            out[n] = self._val(k)
        return out

    def _update_index(self, ev: dict) -> None:
        dn = ev.get("dn")
        if not dn or not dn.startswith("ManagedElement"):
            return
        idx = self.node.index
        t = ev["type"].lower()
        try:
            if t == "avc":
                idx.upsert(dn, None, ev.get("attrs") or {})
            elif t in ("objectcreated", "objectcreation"):
                q = self.node.codec.class_of(dn) if self.node.codec else None
                idx.upsert(dn, q, ev.get("attrs") or {})
            elif t in ("objectdeleted", "objectdeletion"):
                idx.remove(dn)
        except Exception:
            pass


def _s(v) -> str:
    s = json.dumps(v) if not isinstance(v, str) else v
    return s if len(s) < 80 else s[:77] + "…"
