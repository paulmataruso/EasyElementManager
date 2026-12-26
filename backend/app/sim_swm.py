"""Simulated software management (RcsSwM) for simulation mode (node.SIM_ENV): development and tests only.

In simulation mode Node.action hands every SwM / UpgradePackage action to ``action()`` here instead of journaling a
no-op, and every read first calls ``before_read()``. The actions move the in-memory copy (Node.sim + the MO index)
through the model's UpgradePackageState machine over a few seconds, so the upgrade task's polling, the node restart of
an activation and the fallback timer run end to end without the node. Nothing here talks to the node.

  SwM.createUpgradePackage(uri, password)  UpgradePackage=<productNumber>-<productRevision> (the package description in
                                           this manager's transfer area, which the sftp URI points at) in INITIALIZED;
                                           progress on SwM.reportProgress; returns the actionId
  UpgradePackage.prepare                   PREPARE_IN_PROGRESS -> PREPARE_COMPLETED, a new SwVersion is installed
  UpgradePackage.verify                    progress only, the state stays PREPARE_COMPLETED
  UpgradePackage.activate                  ACTIVATION_IN_PROGRESS; the node restarts (every read and action fails for
                                           "down" seconds) onto the new SwVersion; then WAITING_FOR_COMMIT (or
                                           ACTIVATION_STEP_COMPLETED between steps when ignoreBreakPoints is false) with
                                           SwM.timeRemainingBeforeFallback counting down from SwM.fallbackTimer
  UpgradePackage.confirm                   COMMIT_COMPLETED (synchronous); the previous SwVersion is deactivated
  UpgradePackage.cancel, or the timer      DEACTIVATION_IN_PROGRESS, another restart, PREPARE_COMPLETED on the previous
  runs out                                 software (cancel during prepare: back to INITIALIZED)
  SwM.cancel, removeUpgradePackage, removeSoftwareVersion

Failures: a marker in the package URI (FAIL-CREATE, FAIL-PREPARE, FAIL-VERIFY, FAIL-ACTIVATE, FAIL-CONFIRM, any case,
e.g. the folder upgrade/CXP9024418_15-R21A26-FAIL-VERIFY), or the overlay file's {"swm": {"fail": ["verify"]}}.
DROP-PREPARE / DROP-VERIFY in the URI: the node stops answering for a while in the middle of that step (a network
blip, not a restart), so a poller must keep reading instead of taking the silence for success.
Timings (seconds) in the overlay's "swm" too: create, prepare, verify, activate (until the restart), down (restart),
boot (after it), cancel, scale (multiplies them all). Restarting the dev instance resets the simulation.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from . import db
from .netconf import NetconfError

log = logging.getLogger("sim_swm")

ME = "ManagedElement=1"
SWM = f"{ME},SystemFunctions=1,SwM=1"
SWINV = f"{ME},SystemFunctions=1,SwInventory=1"
Q_SWM, Q_UP = "RcsSwM:SwM", "RcsSwM:UpgradePackage"
TIMES = {"create": 4.0, "prepare": 20.0, "verify": 8.0, "activate": 8.0, "down": 25.0, "boot": 6.0, "cancel": 6.0}
STEPS = ("create", "prepare", "verify", "activate", "confirm")
DOWN_ERROR = "NETCONF transport error: [simulated] the node does not answer (it is restarting)"
BLIP_ERROR = "NETCONF transport error: [simulated] timed out (a network blip, the node keeps working)"
_lock = threading.Lock()


def handles(q: str | None) -> bool:
    return q in (Q_SWM, Q_UP)


def before_read(node) -> None:
    """Every simulated read and action first: advance the timed operations; while the node restarts, fail."""
    e = engine(node)
    e.tick()
    if e.down_until > time.time():
        raise NetconfError(e.down_why)


def action(node, dn: str, name: str, params: dict | None, user: str | None) -> dict:
    return engine(node).action(dn, name, dict(params or {}), user)


def engine(node) -> "Engine":
    e = getattr(node, "_sim_swm", None)
    if e is None:
        with _lock:
            e = getattr(node, "_sim_swm", None)
            if e is None:
                e = node._sim_swm = Engine(node)
    return e


def _now_iso(t: float | None = None) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(t or time.time()))


def _config() -> dict:
    cfg: dict[str, Any] = {"fail": [], **TIMES}
    try:
        data = json.loads(Path(os.environ.get("EEM_SIMULATE") or "").read_text())
        mine = data.get("swm") if isinstance(data, dict) else None
        if isinstance(mine, dict):
            for k in TIMES:
                if isinstance(mine.get(k), (int, float)):
                    cfg[k] = float(mine[k])
            if isinstance(mine.get("fail"), list):
                cfg["fail"] = [str(x).lower() for x in mine["fail"]]
            scale = mine.get("scale")
            if isinstance(scale, (int, float)) and scale > 0:
                for k in TIMES:
                    cfg[k] *= float(scale)
    except Exception:
        pass
    return cfg


class Engine:
    """The simulated SwM of one node: timed operations, the restart window and the fallback timer."""

    def __init__(self, node):
        self.node = node
        self.lock = threading.RLock()
        self.cfg = _config()
        self.aid = 40
        self.ops: list[dict] = []                 # running timed operations
        self.down_until = 0.0                     # the node "restarts" (or a blip) until then
        self.down_why = DOWN_ERROR
        self.deadline: dict[str, float] = {}      # UP DN -> fallback time (ACTIVATION_STEP_COMPLETED / WAITING_FOR_COMMIT)
        self.prev_active: dict[str, list] = {}    # UP DN -> SwInventory.active before its activation
        self.thread: threading.Thread | None = None
        log.warning("SIMULATION MODE: SwM actions are simulated (timings %s, failures %s)",
                    {k: self.cfg[k] for k in TIMES}, self.cfg["fail"] or "by URI marker only")

    # ------------------------------------------------------------ the in-memory copy
    def _a(self, dn: str) -> dict | None:
        m = self.node.index.mos.get(dn)
        return dict(m.get("a") or {}) if m else None

    def _put(self, dn: str, attrs: dict, publish: bool = False) -> None:
        cur = self._a(dn) or {}
        new = {**cur, **attrs}
        self.node.sim[dn] = new
        self.node.index.upsert(dn, self.node.codec.class_of(dn), new, merge=False)
        if publish:
            self.node.hub.publish({"type": "mo", "dns": [dn], "why": "simulated software management"})

    def _drop(self, dn: str) -> None:
        for d in [d for d in list(self.node.index.mos) if d == dn or d.startswith(dn + ",")]:
            self.node.sim[d] = None
        self.node.index.remove(dn)
        self.node.hub.publish({"type": "mo", "dns": [dn], "why": "simulated software management"})

    def _fails(self, step: str, up: dict | None) -> bool:
        uri = str((up or {}).get("uri") or "").lower()
        return step in self.cfg["fail"] or f"fail-{step}" in uri

    def _next_aid(self) -> int:
        self.aid = self.aid % 65000 + 1
        return self.aid

    def _report(self, dn: str, name: str, aid: int, steps: bool, **kw) -> dict:
        r = {"actionName": name, "additionalInfo": [], "progressInfo": kw.pop("info", ""), "progressPercentage": 0,
             "result": "NOT_AVAILABLE", "resultInfo": "", "state": "RUNNING", "actionId": aid,
             "timeActionStarted": _now_iso(), "timeActionCompleted": None, "timeOfLastStatusUpdate": _now_iso()}
        if steps:
            r.update(step=kw.pop("step", 0), stepProgressPercentage=0)
        r.update(kw)
        self._put(dn, {"reportProgress": r}, publish=True)
        return r

    def _progress(self, dn: str, **kw) -> None:
        r = dict((self._a(dn) or {}).get("reportProgress") or {})
        done = kw.get("state") in ("FINISHED", "CANCELLED")
        r.update(kw, timeOfLastStatusUpdate=_now_iso())
        if done:
            r["timeActionCompleted"] = _now_iso()
            r["progressPercentage"] = 100 if kw.get("result") == "SUCCESS" else r.get("progressPercentage", 0)
        self._put(dn, {"reportProgress": r}, publish=done)

    def _note(self, dn: str, text: str) -> None:
        r = dict((self._a(dn) or {}).get("reportProgress") or {})
        info = list(r.get("additionalInfo") or [])
        if not info or info[-1] != text:
            info.append(text)
        self._progress(dn, additionalInfo=info[-12:], progressInfo=text)

    # ------------------------------------------------------------ actions
    def action(self, dn: str, name: str, params: dict, user: str | None) -> dict:
        with self.lock:
            self.tick()
            safe = {k: ("********" if "pass" in k.lower() else v) for k, v in params.items()}
            summary = (f"[simulated] action {dn.split(',', 1)[-1]}.{name}("
                       + ", ".join(f"{k}={v}" for k, v in safe.items()) + ")")
            req = {"dn": dn, "action": name, "params": safe}
            if time.time() < self.down_until:
                jid = db.journal_add("action", summary, user=user, request=req, xml="", ok=False, error=self.down_why)
                raise NetconfError(self.down_why, {"journal": jid, "simulated": True})
            try:
                rv, why = self._dispatch(dn, name, params)
            except NetconfError as e:
                jid = db.journal_add("action", summary, user=user, request=req, xml="", ok=False, error=str(e))
                raise NetconfError(str(e), {**(e.details or {}), "journal": jid, "simulated": True}) from e
            result = f"simulated: returned {json.dumps(rv)}" + (f" ({why})" if why else "")
            jid = db.journal_add("action", summary, user=user, request=req, xml="", result=result, ok=True)
            self.node.hub.publish({"type": "journal", "id": jid, "ok": True, "summary": summary})
            self._wake()
            return {"ok": True, "journal": jid, "result": {"returnValue": rv}, "reply": result, "simulated": True}

    def _busy(self, skip: str | None = None) -> str | None:
        for op in self.ops:
            if op["dn"] != skip:
                return f"{op['kind']} is running on {op['dn'].rsplit(',', 1)[-1]}"
        return None

    def _dispatch(self, dn: str, name: str, p: dict) -> tuple[Any, str]:
        now = time.time()
        if dn == SWM:
            if name == "createUpgradePackage":
                if self._busy():
                    return 0, self._busy()
                aid = self._next_aid()
                self._put(SWM, {"actionCapable": "WAIT", "actionCapableInfo": "createUpgradePackage in progress"})
                self._report(SWM, "createUpgradePackage", aid, False, info=f"Reading the package at {p.get('uri')}")
                self.ops.append({"kind": "create", "dn": SWM, "t0": now, "dur": self.cfg["create"], "aid": aid,
                                 "uri": str(p.get("uri") or "")})
                return aid, ""
            if name == "cancel":
                op = next((o for o in self.ops if o["dn"] == SWM), None)
                if not op:
                    return False, "no action in progress on SwM"
                self.ops.remove(op)
                self._progress(SWM, state="CANCELLED", result="FAILURE", resultInfo="Cancelled by the operator")
                self._put(SWM, {"actionCapable": "CAPABLE", "actionCapableInfo": None})
                return True, ""
            if name == "removeUpgradePackage":
                up = str(p.get("upgradePackage") or "")
                a = self._a(up)
                if a is None or self._busy():
                    return False, "no such package" if a is None else self._busy()
                if a.get("state") not in ("INITIALIZED", "PREPARE_COMPLETED", "COMMIT_COMPLETED") or self._is_running(up):
                    return False, f"cannot remove a package in state {a.get('state')}" + (" (the running software)" if self._is_running(up) else "")
                aid = self._next_aid()
                self._report(SWM, "removeUpgradePackage", aid, False, info=f"Removing {up.rsplit(',', 1)[-1]}")
                self._drop(up)
                self._progress(SWM, state="FINISHED", result="SUCCESS", resultInfo=f"{up} removed", progressPercentage=100)
                return True, ""
            if name == "removeSoftwareVersion":
                sv = str(p.get("swVersion") or "")
                if self._a(sv) is None:
                    return False, "no such software version"
                if sv in ((self._a(SWINV) or {}).get("active") or []):
                    return False, "the active software version cannot be removed"
                aid = self._next_aid()
                self._report(SWM, "removeSoftwareVersion", aid, False, info=f"Removing {sv.rsplit(',', 1)[-1]}")
                self._drop(sv)
                self._progress(SWM, state="FINISHED", result="SUCCESS", resultInfo=f"{sv} removed", progressPercentage=100)
                return True, ""
            return False, f"{name} is not simulated"
        a = self._a(dn) or {}
        st = a.get("state")
        if name == "prepare":
            if st != "INITIALIZED" or self._busy():
                return False, self._busy() or f"state {st}"
            self._start(dn, "prepare", self.cfg["prepare"], "PREPARE_IN_PROGRESS", "Downloading the software")
            return True, ""
        if name == "verify":
            if st != "PREPARE_COMPLETED":
                raise NetconfError(f"[simulated] verify is not allowed in state {st}")
            if self._busy():
                return False, self._busy()
            self._start(dn, "verify", self.cfg["verify"], None, "Verifying the upgrade package")
            return True, ""
        if name == "activate":
            if st not in ("PREPARE_COMPLETED", "ACTIVATION_STEP_COMPLETED"):
                raise NetconfError(f"[simulated] activate is not allowed in state {st}")
            if self._busy():
                return False, self._busy()
            steps = len(a.get("activationStep") or []) or 1
            step = 1 if st == "PREPARE_COMPLETED" else min(steps, int((a.get("reportProgress") or {}).get("step") or 1) + 1)
            self.deadline.pop(dn, None)
            self._put(SWM, {"timeRemainingBeforeFallback": -1})
            if st == "PREPARE_COMPLETED":
                self.prev_active[dn] = list((self._a(SWINV) or {}).get("active") or [])
            op = self._start(dn, "activate", self.cfg["activate"] + self.cfg["boot"] + (self.cfg["down"] if step == 1 else 0),
                             "ACTIVATION_IN_PROGRESS", f"Activation step {step}: starting", step=step)
            op.update(step=step, steps=steps, restart=step == 1, upgradeType=p.get("upgradeType") or "HARD")
            return True, ""
        if name == "confirm":
            if st != "WAITING_FOR_COMMIT":
                return False, f"state {st}"
            if self._fails("confirm", a):
                return False, "[simulated] confirm failure (FAIL-CONFIRM)"
            self.deadline.pop(dn, None)
            aid = self._next_aid()
            self._put(dn, {"state": "COMMIT_COMPLETED"})
            self._report(dn, "confirm", aid, True, info="Upgrade confirmed", state="FINISHED", result="SUCCESS",
                         resultInfo="The upgrade is confirmed", progressPercentage=100, timeActionCompleted=_now_iso(),
                         step=len(a.get("activationStep") or []) or 1)
            self._put(SWM, {"timeRemainingBeforeFallback": -1})
            for old in self.prev_active.pop(dn, []):
                if old != self._swv(dn):
                    self._put(old, {"timeOfDeactivation": _now_iso()})
            return True, ""
        if name == "cancel":
            op = next((o for o in self.ops if o["dn"] == dn), None)
            if st == "PREPARE_IN_PROGRESS" and op:
                self.ops.remove(op)
                self._progress(dn, state="CANCELLED", result="FAILURE", resultInfo="Cancelled by the operator")
                self._put(dn, {"state": "INITIALIZED"}, publish=True)
                return True, ""
            if st in ("ACTIVATION_IN_PROGRESS", "ACTIVATION_STEP_COMPLETED", "WAITING_FOR_COMMIT"):
                if op:
                    self.ops.remove(op)
                self._deactivate(dn, "cancel", "Cancelled by the operator: restoring the previous software",
                                 "Cancelled: the previous software is running again", "SUCCESS")
                return True, ""
            return False, f"nothing to cancel in state {st}"
        return False, f"{name} is not simulated"

    def _start(self, dn: str, kind: str, dur: float, state: str | None, info: str, step: int | None = None) -> dict:
        aid = self._next_aid()
        if state:
            self._put(dn, {"state": state})
        self._report(dn, kind, aid, True, info=info, **({"step": step} if step else {}))
        op = {"kind": kind, "dn": dn, "t0": time.time(), "dur": max(1.0, dur), "aid": aid}
        self.ops.append(op)
        return op

    def _deactivate(self, dn: str, name: str, info: str, final: str, result: str) -> None:
        """Back to the previous software: DEACTIVATION_IN_PROGRESS with a restart, then PREPARE_COMPLETED."""
        self.deadline.pop(dn, None)
        self._put(SWM, {"timeRemainingBeforeFallback": -1})
        aid = self._next_aid()
        self._put(dn, {"state": "DEACTIVATION_IN_PROGRESS"})
        self._report(dn, name, aid, True, info=info, step=int(((self._a(dn) or {}).get("reportProgress") or {}).get("step") or 1))
        self.ops.append({"kind": "deactivate", "dn": dn, "t0": time.time(), "aid": aid, "final": final, "result": result,
                         "dur": self.cfg["cancel"] + self.cfg["down"] + self.cfg["boot"], "restarted": False})

    # ------------------------------------------------------------ software versions
    def _swv(self, up_dn: str) -> str:
        return f"{SWINV},SwVersion={up_dn.rsplit('UpgradePackage=', 1)[-1]}"

    def _is_running(self, up_dn: str) -> bool:
        return self._swv(up_dn) in ((self._a(SWINV) or {}).get("active") or [])

    def _install(self, up_dn: str) -> None:
        sv = self._swv(up_dn)
        if self._a(sv) is None:
            ad = ((self._a(up_dn) or {}).get("administrativeData") or [{}])[0]
            self._put(sv, {"swVersionId": sv.rsplit("=", 1)[-1], "userLabel": None,
                           "administrativeData": {k: ad.get(k) for k in ("productName", "productNumber", "productRevision",
                                                                           "productionDate", "description", "type")},
                           "timeOfInstallation": _now_iso(), "timeOfActivation": None, "timeOfDeactivation": None,
                           "consistsOf": []}, publish=True)

    def _switch(self, active: list[str]) -> None:
        self._put(SWINV, {"active": active}, publish=True)

    # ------------------------------------------------------------ time
    def _wake(self) -> None:
        if self.thread and self.thread.is_alive():
            return
        self.thread = threading.Thread(target=self._loop, daemon=True, name="sim-swm")
        self.thread.start()

    def _loop(self) -> None:
        while True:
            time.sleep(1.0)
            try:
                with self.lock:
                    self.tick()
                    if not self.ops and not self.deadline and time.time() >= self.down_until:
                        self.thread = None
                        return
            except Exception:
                log.exception("simulated SwM tick failed")

    def tick(self) -> None:
        with self.lock:
            now = time.time()
            for op in list(self.ops):
                try:
                    self._advance(op, now)
                except Exception:
                    log.exception("simulated %s failed", op["kind"])
                    self.ops.remove(op)
            for dn, at in list(self.deadline.items()):
                left = int(round(at - now))
                if left > 0:
                    self._put(SWM, {"timeRemainingBeforeFallback": left})
                    continue
                st = (self._a(dn) or {}).get("state")
                if st in ("WAITING_FOR_COMMIT", "ACTIVATION_STEP_COMPLETED"):
                    fb = int((self._a(SWM) or {}).get("fallbackTimer") or 0)
                    self._deactivate(dn, "activate", "Fallback timer expired: restoring the previous software",
                                     f"Fallback: the upgrade was not confirmed within {fb} s (SwM.fallbackTimer); the "
                                     "previous software is running again", "FAILURE")
                else:
                    self.deadline.pop(dn, None)

    def _advance(self, op: dict, now: float) -> None:
        dn, kind = op["dn"], op["kind"]
        f = min(1.0, (now - op["t0"]) / op["dur"])
        a = self._a(dn) or {}
        if kind == "create":
            if f < 1.0:
                self._progress(dn, progressPercentage=int(f * 90))
                return
            self.ops.remove(op)
            self._put(SWM, {"actionCapable": "CAPABLE", "actionCapableInfo": None})
            ok, text = self._create(op["uri"], op["aid"])
            self._progress(dn, state="FINISHED", result="SUCCESS" if ok else "FAILURE", resultInfo=text,
                           progressInfo="Done" if ok else "Failed")
            return
        if kind in ("prepare", "verify") and f >= 0.4 and not op.get("blipped") and f"drop-{kind}" in str(a.get("uri") or "").lower():
            op["blipped"] = True
            self.down_until = now + max(6.0, self.cfg["down"] / 2)
            self.down_why = BLIP_ERROR
            return
        if kind == "prepare":
            fail = self._fails("prepare", a)
            if fail and f >= 0.6:
                self.ops.remove(op)
                self._progress(dn, state="FINISHED", result="FAILURE", progressPercentage=60,
                               resultInfo="[simulated] prepare failed: checksum mismatch in the downloaded software (FAIL-PREPARE)")
                self._put(dn, {"state": "INITIALIZED"}, publish=True)
                return
            if f < 1.0:
                texts = ("Downloading the software from the file server", "Verifying the checksums", "Installing the load modules",
                         "Preparing the software for activation")
                self._note(dn, texts[min(3, int(f * 4))])
                self._progress(dn, progressPercentage=int(f * 99), stepProgressPercentage=int(f * 99))
                return
            self.ops.remove(op)
            self._install(dn)
            self._put(dn, {"state": "PREPARE_COMPLETED"})
            self._progress(dn, state="FINISHED", result="SUCCESS", resultInfo="The upgrade package is prepared",
                           progressInfo="Prepared")
            return
        if kind == "verify":
            if f < 1.0:
                self._note(dn, "Verifying the upgrade package" if f < 0.5 else "Checking the hardware and the configuration")
                self._progress(dn, progressPercentage=int(f * 99))
                return
            self.ops.remove(op)
            if self._fails("verify", a):
                self._progress(dn, state="FINISHED", result="FAILURE", progressInfo="Verification failed",
                               resultInfo="[simulated] verify failed: the package does not support this hardware (FAIL-VERIFY)")
            else:
                self._progress(dn, state="FINISHED", result="SUCCESS", progressInfo="Verified",
                               resultInfo="The upgrade package can be activated")
            return
        if kind == "activate":
            el = now - op["t0"]
            pre, down = self.cfg["activate"], (self.cfg["down"] if op.get("restart") else 0.0)
            step, steps = op["step"], op["steps"]
            if el < pre:
                self._note(dn, f"Activation step {step} of {steps}: installing the new software")
                self._progress(dn, progressPercentage=int(40 * el / pre * step / steps), stepProgressPercentage=int(60 * el / pre))
                return
            if op.get("restart") and not op.get("restarted"):
                op["restarted"] = True
                self._note(dn, f"Activation step {step} of {steps}: restarting the node")
                self._progress(dn, progressPercentage=int(50 * step / steps), stepProgressPercentage=70)
                self.down_until, self.down_why = now + down, DOWN_ERROR
                self._install(dn)
                self._switch([self._swv(dn)])
                self._put(self._swv(dn), {"timeOfActivation": _now_iso()})
                return
            if self._fails("activate", a) and el >= pre + down:
                self.ops.remove(op)
                self._deactivate(dn, "activate", "Activation failed: the new software did not start; restoring the "
                                 "previous software", "[simulated] activation failed: the new software did not start "
                                 "(FAIL-ACTIVATE); the node fell back to the previous software", "FAILURE")
                return
            if f < 1.0:
                self._note(dn, f"Activation step {step} of {steps}: the node is back, starting the new software")
                self._progress(dn, progressPercentage=int(min(99, 100 * f * step / steps)), stepProgressPercentage=int(100 * f))
                return
            self.ops.remove(op)
            ign = a.get("ignoreBreakPoints") is not False
            if step < steps and ign:   # no breakpoints: the next step starts by itself
                nxt = self._start(dn, "activate", pre + self.cfg["boot"], "ACTIVATION_IN_PROGRESS",
                                  f"Activation step {step + 1}: starting", step=step + 1)
                nxt.update(step=step + 1, steps=steps, restart=False)
                return
            fb = int((self._a(SWM) or {}).get("fallbackTimer") or 1800)
            self.deadline[dn] = now + fb
            self._put(SWM, {"timeRemainingBeforeFallback": fb})
            if step < steps:
                self._put(dn, {"state": "ACTIVATION_STEP_COMPLETED"})
                self._progress(dn, state="FINISHED", result="SUCCESS", step=step, stepProgressPercentage=100,
                               resultInfo=f"Activation step {step} of {steps} completed: activate the next step within {fb} s")
            else:
                self._put(dn, {"state": "WAITING_FOR_COMMIT"})
                self._progress(dn, state="FINISHED", result="SUCCESS", step=step, stepProgressPercentage=100,
                               resultInfo=f"Activation completed: confirm the upgrade within {fb} s")
            return
        if kind == "deactivate":
            el = now - op["t0"]
            if not op["restarted"] and el >= self.cfg["cancel"]:
                op["restarted"] = True
                self.down_until, self.down_why = now + self.cfg["down"], DOWN_ERROR
                old = self.prev_active.pop(dn, None)
                if old and self._is_running(dn):
                    self._put(self._swv(dn), {"timeOfDeactivation": _now_iso()})
                    self._switch(old)
                return
            if f < 1.0:
                self._progress(dn, progressPercentage=int(99 * f))
                return
            self.ops.remove(op)
            self._put(dn, {"state": "PREPARE_COMPLETED"})
            self._progress(dn, state="FINISHED", result=op["result"], resultInfo=op["final"], progressInfo="Done")

    def _create(self, uri: str, aid: int) -> tuple[bool, str]:
        """The package the URI points at, as an UpgradePackage MO (INITIALIZED). (ok, resultInfo)"""
        if "fail-create" in uri.lower() or "create" in self.cfg["fail"]:
            return False, "[simulated] createUpgradePackage failed: the package description cannot be read (FAIL-CREATE)"
        info = _package_at(uri)
        if info is None:
            return False, f"[simulated] createUpgradePackage failed: no upgrade package at {uri}"
        pr = info.get("product") or {}
        num, rev = pr.get("number"), pr.get("revision")
        if not (num and rev):
            return False, f"[simulated] createUpgradePackage failed: {uri} has no product number and revision"
        up = f"{SWM},UpgradePackage={num}-{rev}"
        if self._a(up) is not None:
            return False, f"[simulated] createUpgradePackage failed: {up.rsplit(',', 1)[-1]} already exists"
        steps = info.get("steps") or [{"serialNumber": 1, "name": "Activate", "description": "Activates this upgrade package"}]
        self._put(up, {"upgradePackageId": f"{num}-{rev}", "state": "INITIALIZED", "ignoreBreakPoints": True,
                       "userLabel": None, "uri": uri, "creatorActionId": aid, "created": _now_iso(),
                       "password": {"password": "1:simulated"}, "reportProgress": None,
                       "administrativeData": [{"productName": pr.get("name") or "BASEBAND", "productNumber": num,
                                               "productRevision": rev, "productionDate": pr.get("date") or _now_iso(),
                                               "description": pr.get("description") or "", "type": pr.get("type") or "RadioNode"}],
                       "activationStep": [{"serialNumber": int(s.get("serialNumber") or i + 1), "name": s.get("name") or "Activate",
                                           "description": s.get("description") or ""} for i, s in enumerate(steps)]}, publish=True)
        return True, up


def _package_at(uri: str) -> dict | None:
    """Read the package an sftp URI of this manager's transfer area points at (the node would download it)."""
    from .sftp_server import TRANSFER_ROOT
    from .tasks_swup import read_package
    try:
        path = unquote(urlparse(uri).path or "").lstrip("/")
    except ValueError:
        return None
    if not path or ".." in Path(path).parts:
        return None
    p = (TRANSFER_ROOT / path).resolve()
    if not str(p).startswith(str(TRANSFER_ROOT.resolve())) or not p.exists():
        return None
    try:
        return read_package(p)
    except Exception as e:
        log.info("simulated create: cannot read %s: %s", p, e)
        return None
