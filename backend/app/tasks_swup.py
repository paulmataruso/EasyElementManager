"""Software upgrade of the node as a guided task (RcsSwM), task id ``sw-upgrade`` (category System).

Target (``Task.target_dn = False``: the value is kept as given), where the new software comes from:
  ``upgrade/<folder or zip>``  a package in this manager's transfer area (the Software page uploads and extracts it
                               there); the node downloads it from this manager's embedded SFTP server (logs.sftp_uri)
  ``<UpgradePackage DN>``      a package already on the node that is not committed: the run resumes from its state
The package the node runs now (and anything committed) is listed with the reason it cannot be used.

The SwM state machine (RcsSwM UpgradePackageState), one phase per action. Each is an action phase run by a handler of
its own (tasks.PHASE_HANDLERS) that invokes the action, journals it and follows reportProgress (AsyncActionProgress /
AsyncActionProgressWithSteps: percentage, progressInfo, result, resultInfo, step) on the job step:
  SwM.createUpgradePackage(uri, password) -> INITIALIZED   progress on SwM.reportProgress; returns the actionId
  prepare()  -> PREPARE_IN_PROGRESS -> PREPARE_COMPLETED   downloads and installs; minutes; no traffic impact
  verify()   -> PREPARE_COMPLETED                          optional: can the package be activated here?
  activate() -> ACTIVATION_IN_PROGRESS [-> ACTIVATION_STEP_COMPLETED -> activate() ...] -> WAITING_FOR_COMMIT
                the node restarts (traffic down, NETCONF drops): the handler keeps polling through it
  confirm()  -> COMMIT_COMPLETED, before SwM.timeRemainingBeforeFallback (set from SwM.fallbackTimer) runs out; else
                the node falls back by itself (DEACTIVATION_IN_PROGRESS -> PREPARE_COMPLETED on the old software)
  cancel()   PREPARE_IN_PROGRESS -> INITIALIZED; an activation state -> DEACTIVATION_IN_PROGRESS -> PREPARE_COMPLETED
A lost connection while waiting is never taken for success: the state is read again until it settles.

The run can stop after prepare or verify (activate later in a maintenance window: run the task again on the package)
and can leave the confirmation to the user (the result shows the fallback deadline). Only a run that starts an
activation takes the framework's backup (and asks for typed confirmation): create / prepare / verify change no
configuration, and once an activation is under way the fallback timer leaves no time for one. An upgrade is not undone
like a configuration change: before confirm, cancel (or the fallback timer) is the way back; after confirm, restoring
the backup taken before the activation (it holds the previous software, which stays installed as a SwVersion).

In simulation mode (node.SIM_ENV) the SwM actions run against sim_swm.py (timed state machine, simulated restart).
"""
from __future__ import annotations

import re
import threading
import time
import shutil
import zipfile
from pathlib import Path
from typing import Any

from lxml import etree

from . import backups as bk
from .netconf import NetconfError
from .tasks import (ME, PHASE_HANDLERS, F, Ctx, Plan, Task, Vals, _read_live, log, opt, register, rid)

SWM = f"{ME},SystemFunctions=1,SwM=1"
SWINV = f"{ME},SystemFunctions=1,SwInventory=1"
SUB = "upgrade"
DONE = ("FINISHED", "CANCELLED")
MOVING = ("PREPARE_IN_PROGRESS", "ACTIVATION_IN_PROGRESS", "DEACTIVATION_IN_PROGRESS")   # the node is still at it
UNDER_WAY = ("PREPARE_IN_PROGRESS", "ACTIVATION_IN_PROGRESS", "ACTIVATION_STEP_COMPLETED", "WAITING_FOR_COMMIT",
             "DEACTIVATION_IN_PROGRESS")
STATE = {"INITIALIZED": ("created, not prepared", "neutral"), "PREPARE_IN_PROGRESS": ("preparing", "info"),
         "PREPARE_COMPLETED": ("prepared", "good"), "ACTIVATION_IN_PROGRESS": ("activating", "warning"),
         "ACTIVATION_STEP_COMPLETED": ("activation step done", "warning"), "WAITING_FOR_COMMIT": ("waiting for confirm", "serious"),
         "COMMIT_COMPLETED": ("committed", "good"), "DEACTIVATION_IN_PROGRESS": ("falling back", "critical")}
TIMEOUT = {"create": 900, "prepare": 4 * 3600, "verify": 3600, "activate": 3600, "cancel": 3600}
NAME_RX = re.compile(r"(CX[A-Z])\s*(\d{5,})[_/ ](\d+)[-_ ](R\d+[A-Z]+\d*)", re.I)
MAX_XML = 4 * 1024 * 1024


# ======================================================================= packages in the transfer area
_cache: dict[tuple, dict] = {}


def _ln(el) -> str:
    return etree.QName(el).localname.lower() if isinstance(el.tag, str) else ""


def _xml_product(data: bytes) -> dict | None:
    """The package's own <product name= id= version=/> (root or a child of the root) with <type>, <date>,
    <description> and activation steps, from an upgrade package description (UP XML)."""
    parser = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False)
    try:
        root = etree.fromstring(data, parser)
    except etree.XMLSyntaxError:
        return None
    out: dict[str, Any] | None = None
    for el in ([root] if _ln(root) == "product" else []) + [x for x in root if _ln(x) == "product"]:
        at = {k.lower(): (v or "").strip() for k, v in el.attrib.items()}
        num = at.get("id") or at.get("number") or at.get("productnumber")
        if num:   # real packages write CXP9024418/15 as CXP9024418_15; the node (UpgradePackage ids, productNumber) uses "/"
            num = re.sub(r"^([A-Za-z]{3}\s?\d+)_(\d+)$", r"\1/\2", num.strip())
        rev = at.get("version") or at.get("revision") or at.get("productrevision")
        if num and rev:
            out = {"number": num, "revision": rev, "name": at.get("name") or at.get("productname") or None}
            break
    if out is None:
        return None
    for el in root:
        n = _ln(el)
        if n in ("type", "description", "date") and (el.text or "").strip():
            out.setdefault(n, el.text.strip())
    from .pkgcheck import release_from
    hw = next((el.get("index") for el in root.iter() if _ln(el) == "hwswcompatibility" and el.get("index")), None)
    out["release"] = release_from(hw, out.get("description"))
    steps = []
    for el in root.iter():
        if _ln(el) in ("activationstep", "step") and (_ln(el) == "activationstep" or _ln(el.getparent()) == "activationsteps"):
            at = {k.lower(): v for k, v in el.attrib.items()}
            kids = {_ln(k): (k.text or "").strip() for k in el}
            sn = at.get("serialnumber") or at.get("number") or kids.get("serialnumber")
            steps.append({"serialNumber": int(sn) if str(sn or "").isdigit() else len(steps) + 1,
                          "name": at.get("name") or kids.get("name") or f"Step {len(steps) + 1}",
                          "description": at.get("description") or kids.get("description") or ""})
    out["steps"] = steps
    return out


def read_package(p: Path) -> dict:
    """What an upgrade package (a folder, or a zip of one) says about itself: product, size, activation steps.
    root: the folder inside it that holds the package description (the URI the node gets points there)."""
    st = p.stat()
    key = (str(p), st.st_mtime_ns, st.st_size)
    if key in _cache:
        return dict(_cache[key])
    out: dict[str, Any] = {"name": p.name, "kind": "dir" if p.is_dir() else "zip", "size": 0, "files": 0, "product": None,
                           "steps": [], "meta": None, "root": "", "problem": None}
    cands: list[tuple[str, Any]] = []
    if p.is_dir():
        files = [f for f in p.rglob("*") if f.is_file()]
        out["files"], out["size"] = len(files), sum(f.stat().st_size for f in files)
        for f in sorted(files, key=lambda f: (len(f.relative_to(p).parts), f.name.lower())):
            if f.suffix.lower() == ".xml" and len(f.relative_to(p).parts) <= 2 and f.stat().st_size <= MAX_XML:
                cands.append((str(f.relative_to(p)), f.read_bytes))
    elif zipfile.is_zipfile(p):
        with zipfile.ZipFile(p) as z:
            infos = [i for i in z.infolist() if not i.is_dir()]
            out["files"], out["size"] = len(infos), st.st_size
            out["unpacked"] = sum(i.file_size for i in infos)
            for i in sorted(infos, key=lambda i: (i.filename.count("/"), i.filename.lower())):
                if i.filename.lower().endswith(".xml") and i.filename.count("/") <= 1 and i.file_size <= MAX_XML:
                    cands.append((i.filename, (lambda n=i.filename: zipfile.ZipFile(p).read(n))))
    else:
        out["problem"] = "neither a folder nor a zip"
    for rel, read in cands[:60]:
        try:
            prod = _xml_product(read())
        except Exception:
            prod = None
        if prod:
            out["steps"] = prod.pop("steps", [])
            out["product"], out["meta"] = prod, rel
            out["root"] = str(Path(rel).parent) if str(Path(rel).parent) != "." else ""
            break
    if out["product"] is None:
        m = NAME_RX.search(p.name)
        if m:
            out["product"] = {"number": f"{m.group(1).upper()}{m.group(2)}/{m.group(3)}", "revision": m.group(4).upper(),
                              "name": None, "from_name": True}
        if not out["problem"]:
            out["problem"] = "no package description (an XML file with a <product> element) in it"
    _cache[key] = dict(out)
    if len(_cache) > 200:
        _cache.clear()
    return out


def transfer_packages(base: Path) -> list[dict]:
    """The packages in <transfer area>/upgrade: folders, and zips that are not extracted next to themselves."""
    folder = base / SUB
    if not folder.is_dir():
        return []
    entries = sorted((e for e in folder.iterdir() if not e.name.startswith(".")), key=lambda e: e.name.lower())
    dirs = {e.name for e in entries if e.is_dir()}
    out = []
    for e in entries:
        if e.is_file() and (e.suffix.lower() != ".zip" or e.stem in dirs):
            continue
        if not (e.is_dir() or e.is_file()):
            continue
        try:
            info = read_package(e)
        except OSError as x:
            info = {"name": e.name, "kind": "dir" if e.is_dir() else "zip", "size": 0, "files": 0, "product": None,
                    "steps": [], "root": "", "problem": f"cannot read it: {x}"}
        info["path"] = f"{SUB}/{e.name}"
        info["zip_too"] = e.is_dir() and (folder / f"{e.name}.zip").exists()
        out.append(info)
    return out


def package_check(c: Ctx, pkg: dict) -> dict:
    """pkgcheck's release / format / hardware / md5 verdicts for a package in the transfer area."""
    from . import pkgcheck as pc
    run = previous(c)
    base = pc.baseline_desc(c.rt.troot, run["key"])
    return pc.describe(c.rt.troot / pkg["path"], pc.node_units(c.node), base, pc.Md5Cache(c.rt.dir / "pkgcheck.json"))


# ======================================================================= node facts
def _key(pr: dict | None) -> tuple | None:
    if not pr or not pr.get("number") or not pr.get("revision"):
        return None
    return (re.sub(r"[\s_]", "/", str(pr["number"]).upper()).replace("//", "/"), str(pr["revision"]).upper().strip())


def _ad(a: dict) -> dict:
    """ProductData of an UpgradePackage (a sequence) or a SwVersion (a struct), with number / revision keys."""
    ad = a.get("administrativeData")
    ad = (ad[0] if ad else {}) if isinstance(ad, list) else (ad or {})
    return {"name": ad.get("productName"), "number": ad.get("productNumber"), "revision": ad.get("productRevision"),
            "description": ad.get("description"), "date": ad.get("productionDate"), "type": ad.get("type")}


def _pname(pr: dict | None, fallback: str = "") -> str:
    if not pr or not pr.get("number"):
        return fallback
    return " ".join(x for x in (pr.get("name"), pr.get("number"), pr.get("revision")) if x)


def running(c: Ctx, live: bool = False) -> dict:
    """The active software (SwInventory.active -> SwVersion)."""
    inv = next(iter(c.of("SwInventory")), SWINV)
    act = (c.read(inv) if live else c.a(inv)).get("active") or []
    act = [act] if isinstance(act, str) else act
    dn = act[0] if act else None
    a = (c.read(dn) if live else c.a(dn)) if dn else {}
    pr = _ad(a)
    return {"dn": dn, "all": act, "product": pr, "key": _key(pr), "text": _pname(pr, rid(dn) if dn else "unknown"),
            "activated": a.get("timeOfActivation")}


def previous(c: Ctx, live: bool = False) -> dict:
    """The committed software: what the node runs outside an upgrade and falls back to during one. While an
    activation is under way the active SwVersion is already the new one; then it is the newest COMMIT_COMPLETED
    package (the last upgrade that was confirmed)."""
    run = running(c, live)
    done = [dn for dn in _ups(c) if c.a(dn).get("state") == "COMMIT_COMPLETED"]
    if not run["key"] or any(_key(_ad(c.a(dn))) == run["key"] for dn in done):
        return run
    if not done:
        return run
    dn = max(done, key=lambda d: str(c.a(d).get("created") or ""))
    pr = _ad(c.a(dn))
    swv = f"{SWINV},SwVersion={rid(dn)}"
    return {"dn": swv if swv in c.mos else None, "all": [], "product": pr, "key": _key(pr), "text": _pname(pr, rid(dn)),
            "activated": c.a(swv).get("timeOfActivation") if swv in c.mos else None}


def _ups(c: Ctx) -> list[str]:
    return [dn for dn in c.of("UpgradePackage") if dn.startswith(SWM + ",")]


def _rp_text(r: dict | None, st: str | None = None) -> str:
    """One line of an AsyncActionProgress[WithSteps]: action, percentage, step, info, result."""
    if not r:
        return f"state {st}" if st else "no progress report"
    parts = [f"{r.get('actionName') or 'action'} {str(r.get('state') or '').lower()}"]
    if r.get("progressPercentage") not in (None, ""):
        parts[0] += f" {r.get('progressPercentage')}%"
    if r.get("step"):
        parts.append(f"step {r['step']}" + (f" at {r.get('stepProgressPercentage')}%" if r.get("stepProgressPercentage") not in (None, "") else ""))
    if r.get("progressInfo"):
        parts.append(str(r["progressInfo"]))
    if str(r.get("state") or "").upper() in DONE and r.get("result"):
        parts.append(f"result {r['result']}" + (f": {r['resultInfo']}" if r.get("resultInfo") else ""))
    if st:
        parts.append(f"state {st}")
    return " · ".join(parts)


def _size(n: Any) -> str:
    try:
        x = float(n)
    except (TypeError, ValueError):
        return "?"
    for unit in ("bytes", "KB", "MB", "GB"):
        if x < 1024 or unit == "GB":
            return f"{x:.0f} {unit}" if unit == "bytes" else f"{x:.1f} {unit}"
        x /= 1024
    return f"{x:.1f} GB"


def _observe_max(fb: int) -> int:
    """The longest watch before an automatic confirm: 2 minutes of margin to the fallback timer (half of a short one)."""
    return max(0, min(1800, fb - 120 if fb >= 240 else fb // 2))


def _dur(s: float) -> str:
    s = int(max(0, s))
    return f"{s} s" if s < 90 else f"{s // 60} min {s % 60:02d} s" if s < 3600 else f"{s // 3600} h {(s % 3600) // 60:02d} min"


def _utc(ts: float) -> str:
    return time.strftime("%H:%M:%S UTC", time.gmtime(ts))


def _int(v: Any, default: int | None = None) -> int | None:
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


# ======================================================================= the source a run starts from
def source(c: Ctx, t: str | None, live: bool = False) -> dict:
    """The chosen target as one shape: kind file|node, product, state (None: not on the node yet), the UP DN (for a
    file: the one the node will create, <productNumber>-<productRevision>), the package facts."""
    if not t:
        return {}
    if t.startswith(SWM + ",UpgradePackage="):
        a = c.read(t) if live else c.a(t)
        pr = _ad(a)
        return {"kind": "node", "value": t, "dn": t, "a": a, "product": pr, "key": _key(pr), "state": a.get("state"),
                "steps": a.get("activationStep") or [], "text": _pname(pr, rid(t))}
    pkg = next((x for x in transfer_packages(c.rt.troot) if x["path"] == t), None)
    if pkg is None:
        return {}
    pr = pkg.get("product")
    k = _key(pr)
    up = f"{SWM},UpgradePackage={pr['number']}-{pr['revision']}" if k else None
    return {"kind": "file", "value": t, "dn": up, "a": {}, "product": pr, "key": k, "state": None, "pkg": pkg,
            "steps": pkg.get("steps") or [], "text": _pname(pr, pkg["name"])}


GOALS = {
    "prepare": ("Prepare only", "The node downloads the package from this manager and installs it next to the running "
                "software. No restart, no traffic impact. Activate later (a maintenance window) by running this task "
                "again on the package."),
    "verify": ("Prepare and verify", "Also asks the node whether the package can be activated here (verify). No restart."),
    "activate": ("Full upgrade", "Prepare, verify, activate (the node restarts: traffic is down until it is back) and "
                 "confirm the new software."),
    "confirm": ("Confirm the upgrade", "Makes the new software permanent (COMMIT_COMPLETED) and stops the fallback timer."),
    "cancel": ("Fall back to the previous software", "cancel(): the node restarts on the software it ran before; the "
               "package goes back to PREPARE_COMPLETED and can be activated again later."),
}


def goal_options(src: dict, swm: dict) -> list[dict]:
    st = src.get("state")
    left = _int(swm.get("timeRemainingBeforeFallback"))
    out = []
    if st in (None, "INITIALIZED", "PREPARE_IN_PROGRESS", "PREPARE_COMPLETED"):
        done = st == "PREPARE_COMPLETED"
        out.append(opt("prepare", "Let the prepare finish" if st == "PREPARE_IN_PROGRESS" else GOALS["prepare"][0],
                       GOALS["prepare"][1], disabled="Already prepared." if done else None))
        out.append(opt("verify", "Verify only" if done else GOALS["verify"][0], GOALS["verify"][1]))
        out.append(opt("activate", "Activate and confirm" if done else GOALS["activate"][0],
                       GOALS["activate"][1] if not done else "Verify (optional), activate (the node restarts: traffic is "
                       "down until it is back) and confirm the new software."))
        if st == "PREPARE_IN_PROGRESS":
            out.append(opt("cancel", "Cancel the prepare", "cancel(): the package goes back to INITIALIZED; nothing else changes."))
    elif st == "ACTIVATION_IN_PROGRESS":
        out.append(opt("activate", "Follow the activation to the end", "Waits for the node to come back on the new "
                       "software, then confirms (or leaves that to you)."))
        out.append(opt("cancel", GOALS["cancel"][0], GOALS["cancel"][1]))
    elif st == "ACTIVATION_STEP_COMPLETED":
        out.append(opt("activate", "Activate the remaining steps", "activate() for each remaining activation step, then "
                       "confirm (or leave that to you)."
                       + (f" {left} s are left before the node falls back by itself." if left and left > 0 else "")))
        out.append(opt("cancel", GOALS["cancel"][0], GOALS["cancel"][1]))
    elif st == "WAITING_FOR_COMMIT":
        out.append(opt("confirm", GOALS["confirm"][0], GOALS["confirm"][1]
                       + (f" {left} s are left before the node falls back by itself." if left and left > 0 else "")))
        out.append(opt("cancel", GOALS["cancel"][0], GOALS["cancel"][1]))
    return out


# ======================================================================= the task
@register
class SwUpgrade(Task):
    id = "sw-upgrade"
    title = "Upgrade the node software"
    category = "System"
    purpose = ("Install a new software release: create the upgrade package from this manager's transfer area, prepare, "
               "verify, activate (the node restarts) and confirm before the fallback timer runs out.")
    disruption = "service"
    target_label = "Which software?"
    target_help = ("Upgrade packages in this manager's transfer area (upgrade/; upload them on the Software page) and "
                   "packages already on the node that are not committed yet (the run continues from their state).")
    target_dn = False
    keywords = "software upgrade package up swm prepare verify activate confirm fallback release sw version firmware"

    # ---- what can be upgraded from
    def applicable(self, c):
        if not any(dn.startswith(SWM) for dn in c.of("SwM")) and SWM not in c.mos:
            return "This node has no software management (SystemFunctions=1,SwM=1) in its MO tree."
        try:
            opts = self.targets(c)
        except Exception as e:
            return f"Cannot list the upgrade packages: {e}"
        if any(not o.get("disabled") for o in opts):
            return None
        if not opts:
            return ("Nothing to upgrade from: no upgrade package in this manager's transfer area (upgrade/) and none "
                    "waiting on the node. Upload one on the Software page first.")
        run = previous(c)
        files = [o for o in opts if o["value"].startswith(SUB + "/")]
        odd = [o for o in files if "Not an upgrade package" in (o.get("why") or "")]
        bits = [f"the node runs {run['text']} and no other software is in this manager's transfer area (upgrade/) or waiting "
                "on the node"]
        if odd:
            bits.append(f"{len(odd)} item{'' if len(odd) == 1 else 's'} in upgrade/ "
                        + ("is" if len(odd) == 1 else "are") + " not an upgrade package ("
                        + ", ".join(o["label"] for o in odd[:3]) + ("…" if len(odd) > 3 else "") + ")")
        busy = [o for o in opts if not o["value"].startswith(SUB + "/") and "Falling back" in (o.get("why") or "")]
        if busy:
            bits.append(f"{busy[0]['label']} is falling back right now: open this task again when that is over")
        return "Nothing to upgrade from: " + "; ".join(bits) + ". Upload a newer package on the Software page first."

    def targets(self, c):
        run = previous(c)
        on_node = {}
        out: list[dict] = []
        for dn in _ups(c):
            a = c.a(dn)
            pr = _ad(a)
            k = _key(pr)
            on_node[k] = dn
            st = a.get("state")
            rp = a.get("reportProgress") or {}
            why = None
            if st == "COMMIT_COMPLETED":
                why = ("This is the software the node runs now." if k and k == run["key"] or dn.rsplit("=", 1)[-1] == rid(run["dn"])
                       else "Committed earlier: it cannot be activated again (going back to it is a backup restore).")
            elif st == "DEACTIVATION_IN_PROGRESS":
                why = ("Falling back right now: no action can be called until it is back in PREPARE_COMPLETED (a few "
                       "minutes). Open this task again then.")
            elif k and k == run["key"] and st not in UNDER_WAY:
                why = "This is the software the node runs now."
            sub = f"On the node: UpgradePackage={rid(dn)}" + (f" · created {a.get('created')}" if a.get("created") else "")
            if st in MOVING and rp:
                sub += f" · {_rp_text(rp)}"
            text, tone = STATE.get(st, (str(st or "unknown").lower(), "neutral"))
            out.append(opt(dn, _pname(pr, rid(dn)), sub, (text, tone), ["On the node"], disabled=why))
        out.sort(key=lambda o: (bool(o.get("disabled")), o["label"]))
        for pkg in transfer_packages(c.rt.troot):
            pr = pkg.get("product")
            k = _key(pr)
            bits = [pkg["path"], _size(pkg["size"]) + (f" in {pkg['files']} file{'' if pkg['files'] == 1 else 's'}" if pkg["kind"] == "dir"
                                                       else " zip, extracted when used")]
            chk = package_check(c, pkg)
            if pr and pr.get("description"):
                bits.append(pr["description"])
            if pr and pr.get("from_name"):
                bits.append("product and revision from the name: no package description found")
            elif pkg.get("problem"):
                bits.append(pkg["problem"])
            why = None
            state = ("description missing", "warning") if not pr or pr.get("from_name") else ("new", "info")
            if k and k == run["key"]:
                why, state = "This is the software the node runs now.", ("running", "good")
            elif k and k in on_node:
                done = c.a(on_node[k]).get("state") == "COMMIT_COMPLETED"
                why = (f"Already on the node as UpgradePackage={rid(on_node[k])}, "
                       + ("committed earlier: it cannot be activated again." if done else "choose that one."))
                state = ("on the node", "neutral")
            elif not k:
                why = (f"Not an upgrade package: {pkg.get('problem') or 'unreadable'}, and no product number and revision in "
                       "its name.")
            elif chk["format"].get("unpack"):
                why, state = "A zip: unpack it on the File server page first (it is checked as it is unpacked).", ("zip", "warning")
            elif chk["format"].get("problems") or (chk.get("hardware") or {}).get("problems") or (chk.get("md5") or {}).get("state") == "failed":
                why = "Fails the package checks: " + "; ".join(
                    (chk["format"].get("problems") or []) + ((chk.get("hardware") or {}).get("problems") or [])
                    + (["damaged files (md5sum)"] if (chk.get("md5") or {}).get("state") == "failed" else []))
                state = ("fails checks", "critical")
            rel = (pr or {}).get("release") or chk.get("release")
            label = _pname(pr, pkg["name"]) + (f" · {rel}" if rel else "")
            out.append(opt(pkg["path"], label, " · ".join(bits), state, ["Transfer area"], disabled=why))
        return out

    def live(self, c, t):
        return [SWM] + ([t] if t and t.startswith(SWM + ",") else [])

    # ---- values
    def fields(self, c, t):
        src = source(c, t)
        swm = c.a(SWM)
        goals = goal_options(src, swm)
        default = next((o["value"] for o in goals if o["value"] in ("activate", "confirm") and not o.get("disabled")), None)
        fb = _int(swm.get("fallbackTimer"), 1800) or 1800
        st = src.get("state")
        out = [F("goal", "What to do", "choice", default, options=goals)]
        if st in (None, "INITIALIZED", "PREPARE_IN_PROGRESS", "PREPARE_COMPLETED"):
            out.append(F("verify", "Verify the package before activating it (recommended)", "bool", True,
                         show_if={"key": "goal", "eq": "activate"},
                         help="verify() asks the node whether the package can be activated here; it changes nothing."))
        if st != "WAITING_FOR_COMMIT":
            out.append(F("confirm", "After the restart", "choice", "auto", show_if={"key": "goal", "eq": "activate"}, options=[
                opt("auto", "Confirm automatically", "Once the node is back and the package waits for commit, watch the node "
                    "for the time below (it must keep answering), then confirm."),
                opt("manual", "Leave the confirmation to me", f"The run stops at WAITING_FOR_COMMIT. Confirm within {fb} s "
                    "(SwM.fallbackTimer) by running this task again on the package, or the node falls back by itself.")]))
            mx = _observe_max(fb)
            out.append(F("observe", "Watch the node before confirming", "int", min(60, mx), min=0, max=mx, unit="s",
                         show_if=[{"key": "goal", "eq": "activate"}, {"key": "confirm", "eq": "auto"}],
                         help=f"0 confirms as soon as the node answers. At most {mx} s, so the confirmation stays well "
                              f"inside the fallback timer ({fb} s)."))
        if st in (None, "INITIALIZED", "PREPARE_IN_PROGRESS", "PREPARE_COMPLETED", "ACTIVATION_STEP_COMPLETED"):
            ut = c.mom.lookup(c.mom.enums, "UpgradeType", "RcsSwM") or {}
            members = [m for m in ut.get("members", []) if not m.get("obsolete")] or [{"name": "HARD"}, {"name": "SOFT"}]
            out.append(F("upgradeType", "Upgrade type", "enum", "HARD", group="adv", show_if={"key": "goal", "eq": "activate"},
                         options=[opt(m["name"], m["name"], (m.get("description") or "").strip() or None) for m in members],
                         help="activate(upgradeType). HARD is the model default; SOFT only where the package supports it.",
                         model_default="HARD"))
        return out

    def groups(self, c, t):
        st = source(c, t).get("state")
        if st in (None, "INITIALIZED", "PREPARE_IN_PROGRESS", "PREPARE_COMPLETED", "ACTIVATION_STEP_COMPLETED"):
            return [{"key": "adv", "title": "Activation", "sub": "UpgradePackage.activate()", "advanced": True}]
        return None

    def intro(self, c, t):
        src = source(c, t)
        act, run = running(c), previous(c)
        swm = c.a(SWM)
        rows = [{"label": "Running software", "value": act["text"] + (f" · {act['product'].get('description')}" if act["product"].get("description") else "")
                 + (f" · activated {act['activated']}" if act.get("activated") else "")}]
        if run["key"] != act["key"]:
            rows.append({"label": "Committed software", "value": f"{run['text']}: what the node falls back to"})
        pr = src.get("product") or {}
        val = src.get("text") or "—"
        if pr.get("description"):
            val += f" · {pr['description']}"
        rows.append({"label": "New software", "value": val})
        if src.get("kind") == "file":
            pkg = src["pkg"]
            rows.append({"label": "Package", "value": f"{pkg['path']} · {_size(pkg['size'])}"
                         + (f" in {pkg['files']} file{'' if pkg['files'] == 1 else 's'}" if pkg["kind"] == "dir"
                            else f" zip ({_size(pkg.get('unpacked'))} unpacked)")
                         + (f" · description {pkg['meta']}" if pkg.get("meta") else f" · {pkg.get('problem')}" if pkg.get("problem") else "")})
        else:
            a = src.get("a") or {}
            rows.append({"label": "On the node", "value": f"UpgradePackage={rid(src.get('dn'))} · {src.get('state')}"
                         + (f" · {_rp_text(a.get('reportProgress'))}" if a.get("reportProgress") else "")})
        steps = src.get("steps") or []
        if steps:
            rows.append({"label": "Activation steps", "value": ", ".join(f"{s.get('serialNumber')}. {s.get('name')}" for s in steps)})
        fb = _int(swm.get("fallbackTimer"), 1800)
        cap = swm.get("timeoutFallbackCapability")
        rows.append({"label": "Fallback timer", "value": f"{fb} s (SwM.fallbackTimer)" + (
            ": no automatic fallback on this node (timeoutFallbackCapability NOT_SUPPORTED)" if cap == "NOT_SUPPORTED"
            else f": after activation, confirm within this time or the node falls back to {run['text']} by itself")})
        left = _int(swm.get("timeRemainingBeforeFallback"))
        if left is not None and left >= 0:
            rows.append({"label": "Time left before fallback", "value": f"{left} s (until about {_utc(time.time() + left)})"})
        if swm.get("actionCapable") == "WAIT":
            rows.append({"label": "Software management", "value": f"busy: {swm.get('actionCapableInfo') or 'actionCapable WAIT'}"})
        return rows

    # ---- the plan
    def plan(self, c, t, v: Vals, p: Plan):
        src = source(c, t, live=True)
        if not src:
            p.err("That package is no longer there: choose again.")
            return
        swm = c.read(SWM)
        run = previous(c, live=True)
        st = src.get("state")
        goals = goal_options(src, swm)
        goal = v.choice("goal", {o["value"] for o in goals if not o.get("disabled")})
        if not goal:
            return
        up = src.get("dn")
        new = src.get("text") or "the new software"
        old = run["text"]
        fb = _int(swm.get("fallbackTimer"), 1800) or 1800
        nofb = swm.get("timeoutFallbackCapability") == "NOT_SUPPORTED"
        mode = v.choice("confirm", {"auto", "manual"}, required=False, default="auto") if goal == "activate" else None
        if goal == "activate" and st == "WAITING_FOR_COMMIT":
            goal = "confirm"
        # ---- what stops it
        if src.get("key") and src["key"] == run["key"] and st not in UNDER_WAY:
            p.err(f"{new} is the software the node runs now: nothing to upgrade.")
        if st in ("COMMIT_COMPLETED", "DEACTIVATION_IN_PROGRESS"):
            p.err(f"UpgradePackage={rid(up)} is {st}: no upgrade action can be called on it.")
        busy = swm.get("actionCapable") == "WAIT" and st not in MOVING
        if busy:
            p.err(f"Software management is busy ({swm.get('actionCapableInfo') or 'actionCapable WAIT'}): wait for it to finish.")
        for dn in _ups(c):
            ost = c.read(dn).get("state") if dn != up else None
            if ost in UNDER_WAY:
                p.err(f"Another upgrade is under way: UpgradePackage={rid(dn)} is {ost}. Finish or cancel it first "
                      "(choose it in this task).")
        if src["kind"] == "file":
            pkg = src["pkg"]
            sftpd = getattr(c.rt, "sftpd", None)
            if sftpd is not None and getattr(sftpd, "error", None):
                p.err(f"This manager's SFTP server is not running ({sftpd.error}): the node could not download the package.")
            if up and up in c.mos:
                p.err(f"The node already has UpgradePackage={rid(up)}: choose it in this task instead.")
            if not src.get("key"):
                p.err(f"{pkg['path']}: no product number and revision ({pkg.get('problem') or 'unknown package'}). Is it an "
                      "upgrade package? Upload the package zip as delivered.")
            elif (src["product"] or {}).get("from_name"):
                p.warn(f"{pkg['path']} has no package description this manager can read ({pkg.get('problem')}): the "
                       f"product and revision ({new}) come from its name. The node decides whether it is an upgrade "
                       "package (createUpgradePackage fails if not).")
            chk = package_check(c, pkg)
            if chk["format"].get("unpack"):
                p.err(f"{pkg['path']} is a zip: unpack it on the File server page first, where it is checked (format, md5sums, "
                      "hardware) as it is unpacked.")
            for x in chk["format"].get("problems") or []:
                p.err(f"{pkg['path']}: {x}.")
            for x in (chk.get("hardware") or {}).get("problems") or []:
                p.err(f"{pkg['path']} {x}. The node's software must support all of its hardware.")
            m5 = (chk.get("md5") or {}).get("state")
            if m5 == "failed":
                p.err(f"{pkg['path']}: some files do not match their md5sum (damaged). Delete it and add the package again.")
            elif m5 == "unverified":
                p.note(f"The md5sums of {pkg['path']} were not verified on this manager (Verify on the File server page); the "
                       "node also checks each file as it downloads it.")
            if run["key"] and src.get("key") and run["key"][0] != src["key"][0]:
                p.warn(f"A different product than the running software ({src['key'][0]} instead of {run['key'][0]}): make "
                       "sure this package is meant for this node.")
        observe = 0
        if goal == "activate" and mode == "auto":
            mx = _observe_max(fb)
            observe = v.int("observe", 0, mx, required=False, default=min(60, mx)) or 0
        if p.errors:
            return
        # ---- phases, in the order the state machine needs them
        label = f"Upgrade package {rid(up) if up else src['value']}"
        verify_state: Any = None
        last = None

        def phase(key: str, title: str, dn: str, action: str, params: dict, handler: str, how: str, old_state: str | None,
                  new_state: str, kind: str = "action", attr: str = "state", **kw) -> dict:
            ph = p.phase(key, title, kind=kind, role="action", dn=dn, action=action, params=params, handler=handler,
                         how=how, up=up, **kw)
            p.diff.append({"dn": up or dn, "label": label, "op": "action", "phase": key, "action": action,
                           "attrs": [{"name": attr, "old": old_state, "new": new_state}]
                           + [{"name": k, "old": None, "new": x} for k, x in params.items()]})
            return ph

        cur = st
        if src["kind"] == "file":
            pkg = src["pkg"]
            folder = pkg["path"][:-4] if pkg["kind"] == "zip" else pkg["path"]
            rel = f"{folder}/{pkg['root']}".rstrip("/") if pkg.get("root") else folder
            from .logs import sftp_uri
            uri, _pw = sftp_uri(c.rt.settings, rel)
            phase("up-create", "Create the upgrade package on the node", SWM, "createUpgradePackage",
                  {"uri": uri, "password": "********"}, "swup.create",
                  ("Unpack the zip into " + folder + "/ on this manager, then c" if pkg["kind"] == "zip" else "C")
                  + f"reate the upgrade package: SwM.createUpgradePackage with the sftp:// URI of {rel} on this manager; "
                  "the node reads the package description (progress on SwM.reportProgress) and creates "
                  f"UpgradePackage={rid(up)} in INITIALIZED.", None, "INITIALIZED",
                  source=pkg["path"], folder=folder, rel=rel, zip=pkg["kind"] == "zip")
            p.derive("Package URI the node uses", uri, "this manager's embedded SFTP server (the password is sent with the "
                     "action, never shown)")
            p.derive("Upgrade package on the node", f"UpgradePackage={rid(up)}", "the node names it <productNumber>-"
                     "<productRevision>, from the package description")
            cur = "INITIALIZED"
        if goal == "cancel":
            back = "INITIALIZED" if st == "PREPARE_IN_PROGRESS" else "PREPARE_COMPLETED"
            phase("up-cancel", "Cancel the prepare" if st == "PREPARE_IN_PROGRESS" else "Cancel: fall back to the previous software",
                  up, "cancel", {}, "swup.cancel",
                  "Cancel (UpgradePackage.cancel): " + ("the prepare stops and the package returns to INITIALIZED."
                                                         if st == "PREPARE_IN_PROGRESS" else
                                                         f"the node restarts on {old} (DEACTIVATION_IN_PROGRESS, traffic "
                                                         "down until it is back); the package returns to PREPARE_COMPLETED."),
                  st, back)
            verify_state, last = back, "up-cancel"
        if goal in ("prepare", "verify", "activate") and cur in ("INITIALIZED", "PREPARE_IN_PROGRESS"):
            follow = cur == "PREPARE_IN_PROGRESS"
            phase("up-prepare", "Wait for the running prepare to finish" if follow else "Prepare: the node downloads and installs the software",
                  up, "prepare", {}, "swup.prepare",
                  ("Follow the prepare already running" if follow else "Prepare (UpgradePackage.prepare): the node downloads "
                   "the software from this manager over SFTP and installs it next to the running one")
                  + ". No traffic impact; it can take many minutes. A lost connection meanwhile is not success: the run "
                  "keeps reading the progress until the package is PREPARE_COMPLETED.", cur, "PREPARE_COMPLETED", follow=follow)
            cur, verify_state, last = "PREPARE_COMPLETED", "PREPARE_COMPLETED", "up-prepare"
        if (goal == "verify" or (goal == "activate" and v.bool("verify", True))) and cur == "PREPARE_COMPLETED":
            phase("up-verify", "Verify that the package can be activated", up, "verify", {}, "swup.verify",
                  "Verify (UpgradePackage.verify): the node checks that the package can be activated here. Nothing changes; "
                  "a failed verify stops the run before anything restarts.", "not verified",
                  "SUCCESS (state stays PREPARE_COMPLETED)", attr="reportProgress.result")
            verify_state, last = "PREPARE_COMPLETED", "up-verify"
        if goal == "activate":
            n = len(src.get("steps") or []) or 1
            params = {"upgradeType": "SOFT"} if v.choice("upgradeType", {"HARD", "SOFT"}, required=False, default="HARD") == "SOFT" else {}
            follow = cur == "ACTIVATION_IN_PROGRESS"
            phase("up-activate", "Follow the activation: the node restarts" if follow else "Activate: the node restarts on the new software",
                  up, "activate", params, "swup.activate",
                  ("Follow the activation under way" if follow else f"Activate (UpgradePackage.activate{'(SOFT)' if params else ''}, "
                   f"{'all ' + str(n) + ' activation steps' if n > 1 else 'one activation step'})")
                  + ": the node restarts, traffic is down and this manager loses the node until it is back (typically "
                  "5 to 15 minutes); the run keeps polling until the package waits for commit (WAITING_FOR_COMMIT).",
                  cur, "WAITING_FOR_COMMIT", follow=follow)
            cur, last = "WAITING_FOR_COMMIT", "up-activate"
            if mode == "manual":
                phase("up-hold", "Leave the confirmation to you", up, "confirm", {}, "swup.hold",
                      f"Stop at WAITING_FOR_COMMIT and show the fallback deadline: confirm within {fb} s by running this "
                      f"task again on UpgradePackage={rid(up)} (or on the Software page); otherwise the node falls back to "
                      f"{old} by itself (it restarts again).", cur, "WAITING_FOR_COMMIT", kind="check")
                verify_state, last = ["WAITING_FOR_COMMIT", "COMMIT_COMPLETED"], "up-hold"
        if goal == "confirm" or (goal == "activate" and mode == "auto"):
            phase("up-confirm", "Confirm the upgrade", up, "confirm", {}, "swup.confirm",
                  (f"Watch the node for {observe} s (it must keep answering), then c" if observe else "C")
                  + f"onfirm (UpgradePackage.confirm) before the fallback timer runs out: COMMIT_COMPLETED, the node keeps "
                  f"{new}." + ("" if c.rt.node.sim is not None else " Then reconnect, so this manager reloads the node's "
                               "model and MO tree for the new software."), cur, "COMMIT_COMPLETED", observe=observe,
                  old=old)
            verify_state, last = "COMMIT_COMPLETED", "up-confirm"
        if not p.phases:
            p.err("Nothing to do for this package in its state.")
            return
        if up and verify_state:
            p.verify.append({"dn": up, "attrs": {"state": verify_state}, "phase": last})
        # ---- disruption, confirmation, backup, the way back
        starts = goal == "activate" and st in (None, "INITIALIZED", "PREPARE_IN_PROGRESS", "PREPARE_COMPLETED")
        cont = goal == "activate" and st == "ACTIVATION_STEP_COMPLETED"
        restarts = starts or cont or (goal == "cancel" and st != "PREPARE_IN_PROGRESS")
        p.disruption = "service" if restarts or (goal == "activate" and st == "ACTIVATION_IN_PROGRESS") else "none"
        rev = (src.get("product") or {}).get("revision") or rid(up)
        if starts:
            p.typed(f"UPGRADE {rev}", "The node restarts: all traffic is lost until it is back", [
                "Activation restarts the node on the new software. Every cell goes off the air and this manager loses the "
                "node until it is back (typically 5 to 15 minutes); the run keeps polling and goes on when it answers again.",
                (f"After the restart the upgrade must be confirmed within {fb} s (SwM.fallbackTimer). "
                 + (f"This run confirms it after watching the node for {observe} s." if mode == "auto" and observe
                    else "This run confirms it as soon as the node answers." if mode == "auto"
                    else "You confirm it yourself: this task again on the package, or the Software page.")) if not nofb
                else "This node does not fall back by itself (timeoutFallbackCapability NOT_SUPPORTED).",
                f"Not confirmed in time, the node falls back to {old} by itself: it restarts once more and the package "
                "returns to PREPARE_COMPLETED, ready to be activated again." if not nofb else
                "Cancel (this task, What to do: Fall back) is then the only way back before a confirm.",
                f"A backup is taken first. After confirm it is the way back: restore it on the Backups page (it holds {old}, "
                "which stays installed until you remove it)."])
        elif cont:
            p.typed(f"UPGRADE {rev}", "The remaining activation steps run now", [
                "The activation continues with the next step: the node may restart again and traffic may be lost until it is back.",
                f"Confirm within {fb} s afterwards, or the node falls back to {old} by itself."])
        elif goal == "cancel" and st != "PREPARE_IN_PROGRESS":
            p.typed(f"CANCEL {rev}", f"The node restarts on {old}", [
                f"cancel() restores the software that ran before the activation ({old}): the node restarts and traffic is "
                "lost until it is back.", "The package stays on the node in PREPARE_COMPLETED and can be activated again later."])
        if not starts:
            p.skip_backup = (
                "the activation is already under way: the fallback timer is running and a backup would cost the time "
                "left. The backup taken before the activation started is the way back." if st in ("ACTIVATION_IN_PROGRESS",
                                                                                                 "ACTIVATION_STEP_COMPLETED",
                                                                                                 "WAITING_FOR_COMMIT")
                else "nothing in this run changes the configuration or restarts the node (create / prepare / verify "
                     "only); the run that activates takes a backup first." if goal in ("prepare", "verify")
                else "cancelling a prepare changes no configuration.")
        # ---- texts
        if starts or cont or goal == "activate":
            p.warn("Activation restarts the node: every cell goes off the air and this manager loses the node until it is "
                   "back (typically 5 to 15 minutes).", "danger")
            if mode == "manual" and not nofb:
                p.warn(f"You confirm it yourself: within {fb} s after the activation finishes (the result shows the "
                       f"deadline), or the node falls back to {old} by itself.")
        if goal == "activate" and st in (None, "INITIALIZED") and src["kind"] == "file":
            p.note("Prepare can take a long time (the whole release is downloaded from this manager). The run shows the "
                   "node's own progress; leave this page open or come back to the run from the Tasks page.")
        if goal in ("prepare", "verify") or (goal == "cancel" and st in ("PREPARE_IN_PROGRESS", "INITIALIZED")):
            p.note(f"Nothing here needs undoing (this run has no Undo): the node keeps running {old}. A package you do not "
                   "want can be removed on the Software page (SwM.removeUpgradePackage).")
        else:
            p.note("An upgrade is not undone like a configuration change: this run has no Undo. Before confirm, the way back "
                   "is cancel (this task again on the package, What to do: Fall back to the previous software) or letting the "
                   "fallback timer run out. After confirm, restore the backup taken before the activation on the Backups "
                   f"page: it holds {old}, which stays installed (SwVersion={rid(run['dn'])}) until you remove it.")
        if goal == "prepare":
            p.summary = (f"Prepare {new}: " + (f"create the upgrade package from {src['value']}, then " if src["kind"] == "file" else "")
                         + f"the node downloads and installs it next to {old}. No restart; activate later by running this "
                         "task again on the package.")
        elif goal == "verify":
            p.summary = (f"Prepare and verify {new}" + (f" from {src['value']}" if src["kind"] == "file" else "")
                         + f". No restart; {old} keeps running until you activate the package.")
        elif goal == "activate":
            p.summary = (f"Upgrade the node from {old} to {new}: "
                         + ", ".join(x for x in (["create the package from " + src["value"]] if src["kind"] == "file" else [])
                                     + (["prepare"] if "up-prepare" in [ph["key"] for ph in p.phases] else [])
                                     + (["verify"] if "up-verify" in [ph["key"] for ph in p.phases] else []))
                         + (", then " if any(ph["key"] in ("up-create", "up-prepare", "up-verify") for ph in p.phases) else "")
                         + "activate (the node restarts)"
                         + (f" and confirm{f' after watching the node for {observe} s' if observe else ''}." if mode == "auto"
                            else f" and stop at WAITING_FOR_COMMIT: you confirm within {fb} s, or the node falls back to {old}."))
        elif goal == "confirm":
            left = _int(swm.get("timeRemainingBeforeFallback"))
            p.summary = (f"Confirm the upgrade to {new}: COMMIT_COMPLETED, the fallback timer stops"
                         + (f" ({left} s were left)." if left and left > 0 else "."))
        else:
            p.summary = ("Cancel the prepare of " + new + ": the package returns to INITIALIZED." if st == "PREPARE_IN_PROGRESS"
                         else f"Fall back from {new} to {old}: the node restarts; the package returns to PREPARE_COMPLETED.")


# ======================================================================= run-time handlers (tasks.PHASE_HANDLERS)
def _state(rs) -> dict:
    if not hasattr(rs, "swup"):
        rs.swup = {}
    return rs.swup


def _up(rs, ph: dict) -> str:
    return _state(rs).get("up") or ph.get("up") or ph["dn"]


def _rkey(r: dict | None) -> tuple | None:
    if not r:
        return None
    return (str(r.get("actionId")), str(r.get("timeActionStarted")), str(r.get("actionName")))


def _invoke(rt, ph: dict, rs, dn: str, action: str, params: dict, user: str | None) -> Any:
    """Run the action (journaled by Node.action) and return its returnValue."""
    r = rt.node.action(dn, action, params, user)
    rs.journal.append({"jid": r["journal"], "phase": ph["key"], "role": "action", "ok": True})
    res = r.get("result")
    return res.get("returnValue") if isinstance(res, dict) else res


def _record(rt, rs, ph: dict, dn: str, action: str, params: dict) -> None:
    rs.recorded.append({"phase": ph["key"], "title": ph["title"], "xml": bk.action_xml(rt.node, dn, action, params)})


def _read(rt, dn: str, attrs: list[str]) -> dict | None:
    return _read_live(rt, dn, attrs)


def _follow(rt, job, key: str, dn: str, name: str, base: tuple | None, timeout: float, *, aid: Any = None,
            restart: bool = False, until: tuple = (), start: str | None = None, stats: dict | None = None,
            poll: float = 3.0) -> tuple[dict, str | None]:
    """Poll dn's reportProgress (and state) until the report of this invocation of `name` (a report that was not there
    before: base; or the actionId aid) is FINISHED / CANCELLED and the state has settled (not *_IN_PROGRESS), or the
    state has left `start` and reached one of `until` (a node that reuses one report for several activation steps,
    or an action started earlier: base None). A lost connection is not success: keep reading (expected while the node
    restarts) until timeout. Returns (report, state); stats gets the time the node did not answer."""
    t0 = time.time()
    moved = False
    down_since: float | None = None
    stats = stats if stats is not None else {}
    last: dict = {}
    st: str | None = None
    attrs = ["reportProgress"] + (["state"] if dn != SWM else [])
    while True:
        if time.time() - t0 > timeout:
            raise TimeoutError(f"no end of {name} after {_dur(timeout)} (last: {_rp_text(last, st)}): the node still runs it; "
                               f"follow it on the Software page")
        try:
            a = _read(rt, dn, attrs)
        except NetconfError as e:
            if (e.details or {}).get("tag") == "not-found":
                raise RuntimeError(f"{rid(dn)} is no longer on the node") from e
            down_since = down_since or time.time()
            stats.setdefault("down_at", down_since)
            job.info(key, ("The node is restarting (expected)" if restart else "The node does not answer")
                     + f": no answer for {_dur(time.time() - down_since)}; still polling, nothing is assumed ({str(e)[:90]})")
            time.sleep(5)
            continue
        if a is None:
            if not restart:
                raise RuntimeError(f"UpgradePackage={rid(dn)} is no longer on the node")
            # right after a restart the node can answer before its MO tree is complete: keep polling
            down_since = down_since or time.time()
            stats.setdefault("down_at", down_since)
            job.info(key, f"The node answers but does not show UpgradePackage={rid(dn)} yet (still starting): "
                     f"{_dur(time.time() - down_since)}; still polling, nothing is assumed")
            time.sleep(5)
            continue
        if down_since:
            stats["down_for"] = stats.get("down_for", 0) + (time.time() - down_since)
            stats["back_at"] = time.time()
            down_since = None
        r = a.get("reportProgress") or {}
        st = a.get("state")
        moved = moved or st != start
        mine = bool(r) and str(r.get("actionName") or "").lower() == name.lower() and (
            (aid not in (None, 0, "") and str(r.get("actionId")) == str(aid)) or (aid in (None, 0, "") and (base is None or _rkey(r) != base)))
        if mine:
            last = r
            text = _rp_text(r, st)
            if str(r.get("state") or "").upper() in DONE:
                if st in MOVING:
                    job.info(key, f"{text} · waiting for the package state to settle")
                else:
                    return r, st
            else:
                job.info(key, text + f" · {_dur(time.time() - t0)}")
        elif until and moved and st in until:
            return r, st
        else:
            job.info(key, f"Waiting for the node's {name} progress report · state {st} · {_dur(time.time() - t0)}")
        time.sleep(poll)


def _fallback_left(rt) -> int | None:
    try:
        return _int((_read(rt, SWM, ["timeRemainingBeforeFallback"]) or {}).get("timeRemainingBeforeFallback"))
    except NetconfError:
        return None


def h_create(rt, job, ph, user, rs, dry):
    node = rt.node
    base: Path = rt.troot
    src = base / ph["source"]
    folder = base / ph["folder"]
    from .logs import sftp_uri
    uri, pw = sftp_uri(rt.settings, ph["rel"])
    if dry:
        _record(rt, rs, ph, SWM, "createUpgradePackage", {"uri": uri, "password": pw})
        job.done(ph["key"], ("Rehearsal: would unpack the zip, then send " if ph.get("zip") and not folder.exists() else "Rehearsal: ")
                 + f"createUpgradePackage(uri={uri}) generated and recorded, not sent")
        return
    if ph.get("zip") and not folder.exists():
        job.info(ph["key"], f"Unpacking {ph['source']} into {ph['folder']}/ on this manager…")
        with zipfile.ZipFile(src) as z:
            need = sum(i.file_size for i in z.infolist())
            free = shutil.disk_usage(base).free
            if need > free - 64 * 1024 * 1024:
                raise RuntimeError(f"not enough room on this manager to unpack {ph['source']}: it needs {_size(need)}, "
                                   f"{_size(free)} is free. Nothing was sent to the node.")
            safe = [m for m in z.namelist() if not m.startswith(("/", "\\")) and ".." not in Path(m).parts]
            folder.mkdir(parents=True, exist_ok=True)
            try:
                z.extractall(folder, members=safe)
            except Exception as e:
                shutil.rmtree(folder, ignore_errors=True)
                raise RuntimeError(f"unpacking {ph['source']} failed ({e}); nothing was sent to the node") from e
    if not (base / ph["rel"]).is_dir():
        raise RuntimeError(f"{ph['rel']} is not on this manager any more: upload the package again")
    job.info(ph["key"], f"createUpgradePackage(uri={uri}) · the node reads the package description")
    aid = _invoke(rt, ph, rs, SWM, "createUpgradePackage", {"uri": uri, "password": pw}, user)
    if not _int(aid):
        raise RuntimeError("the node refused createUpgradePackage (it returned 0): another software management action may "
                           "be running, or it cannot use the URI. Nothing was created.")
    r, _ = _follow(rt, job, ph["key"], SWM, "createUpgradePackage", None, TIMEOUT["create"], aid=aid, poll=2)
    if r.get("result") != "SUCCESS":
        raise RuntimeError(f"createUpgradePackage failed: {r.get('resultInfo') or r.get('progressInfo') or r.get('result')}. "
                           f"Check that the node reaches this manager ({uri.split('@')[-1]}) and that {ph['rel']} is an "
                           "upgrade package. Nothing else was started.")
    up = _created(rt, r, aid) or ph.get("up")
    if not up or _read(rt, up, ["state"]) is None:
        raise RuntimeError(f"createUpgradePackage reported success ({r.get('resultInfo')}) but no new UpgradePackage was "
                           "found on the node: look on the Software page")
    if ph.get("up") and up != ph["up"]:
        raise RuntimeError(f"the node created UpgradePackage={rid(up)}, not {rid(ph['up'])} as planned: choose it in this "
                           "task to continue (nothing else was started)")
    _state(rs)["up"] = up
    job.done(ph["key"], f"Created UpgradePackage={rid(up)} (INITIALIZED) · {r.get('resultInfo') or 'done'}")


def _created(rt, r: dict, aid: Any) -> str | None:
    m = re.search(r"UpgradePackage=([^\s,;]+)", str(r.get("resultInfo") or ""))
    if m:
        return f"{SWM},UpgradePackage={m.group(1)}"
    try:
        for row in rt.node.table("UpgradePackage", ["creatorActionId", "state"]):
            if str((row.get("attributes") or {}).get("creatorActionId")) == str(aid) and row["dn"].startswith(SWM):
                return row["dn"]
    except Exception as e:
        log.info("cannot list the upgrade packages: %s", e)
    return None


def _simple(rt, job, ph, user, rs, dry, action: str, ok_text: str, fail_text: str, need: tuple) -> None:
    """prepare / verify: invoke (or follow the one running), follow the progress, check result and state."""
    dn = _up(rs, ph)
    if dry:
        _record(rt, rs, ph, dn, action, {})
        job.done(ph["key"], f"Rehearsal: {action} generated and recorded, not sent; the run would follow reportProgress")
        return
    a = _read(rt, dn, ["state", "reportProgress"]) or {}
    st = a.get("state")
    if action == "prepare" and st == "PREPARE_COMPLETED":
        job.done(ph["key"], "Already prepared (PREPARE_COMPLETED)")
        return
    t0 = time.time()
    if action == "prepare" and st == "PREPARE_IN_PROGRESS":
        base = None
        job.info(ph["key"], "A prepare is already running: following it")
    else:
        if st not in need:
            raise RuntimeError(f"{action} needs the package in {' or '.join(need)}; it is {st}")
        base = _rkey(a.get("reportProgress"))
        rv = _invoke(rt, ph, rs, dn, action, {}, user)
        if rv is False:
            raise RuntimeError(f"the node refused {action} (it returned false): another action may be running. The package "
                               f"is {st}; nothing changed")
    r, st = _follow(rt, job, ph["key"], dn, action, base, TIMEOUT[action], start=st,
                    until=("PREPARE_COMPLETED", "INITIALIZED") if action == "prepare" else ())
    ok = st == "PREPARE_COMPLETED" and (r.get("result") == "SUCCESS" or (action == "prepare" and r.get("result") != "FAILURE"))
    if not ok or str(r.get("state")).upper() == "CANCELLED":
        why = r.get("resultInfo") or r.get("progressInfo") or r.get("result") or "no result"
        raise RuntimeError(f"{action} {'was cancelled' if str(r.get('state')).upper() == 'CANCELLED' else 'failed'}: {why}. "
                           f"The package is {st}; {fail_text}")
    job.done(ph["key"], f"{ok_text} in {_dur(time.time() - t0)} · {r.get('resultInfo') or 'done'} · state {st}")


def h_prepare(rt, job, ph, user, rs, dry):
    _simple(rt, job, ph, user, rs, dry, "prepare", "Prepared",
            "fix the cause (the node's resultInfo above) and run this task again on the package: it continues from there.",
            ("INITIALIZED",))


def h_verify(rt, job, ph, user, rs, dry):
    _simple(rt, job, ph, user, rs, dry, "verify", "Verified",
            "nothing was activated and the node runs its old software. Check the package (is it meant for this node?) "
            "before activating it.", ("PREPARE_COMPLETED",))


def h_activate(rt, job, ph, user, rs, dry):
    dn = _up(rs, ph)
    if dry:
        _record(rt, rs, ph, dn, "activate", ph.get("params") or {})
        job.done(ph["key"], "Rehearsal: activate generated and recorded, not sent; the run would wait through the restart "
                            "until WAITING_FOR_COMMIT")
        return
    a = _read(rt, dn, ["state", "reportProgress", "activationStep"]) or {}
    st = a.get("state")
    n = len(a.get("activationStep") or []) or 1
    t0 = time.time()
    stats: dict = {}
    for _round in range(n + 2):
        if st == "WAITING_FOR_COMMIT":
            break
        if st in ("PREPARE_COMPLETED", "ACTIVATION_STEP_COMPLETED"):
            base = _rkey(a.get("reportProgress"))
            job.info(ph["key"], f"activate() from {st}" + (f" (step {(a.get('reportProgress') or {}).get('step')} of {n} done)"
                                                         if st == "ACTIVATION_STEP_COMPLETED" else ""))
            rv = _invoke(rt, ph, rs, dn, "activate", ph.get("params") or {}, user)
            if rv is False:
                raise RuntimeError(f"the node refused activate (it returned false) in state {st}: nothing was activated")
        elif st == "ACTIVATION_IN_PROGRESS":
            base = None
        else:
            raise RuntimeError(f"cannot activate: the package is {st}")
        r, st = _follow(rt, job, ph["key"], dn, "activate", base, TIMEOUT["activate"], restart=True, stats=stats, poll=4,
                        until=("WAITING_FOR_COMMIT", "ACTIVATION_STEP_COMPLETED", "PREPARE_COMPLETED"), start=st)
        if r.get("result") == "FAILURE" or st in ("PREPARE_COMPLETED", "INITIALIZED"):
            raise RuntimeError(f"activation failed: {r.get('resultInfo') or r.get('progressInfo') or 'no reason given'}. The "
                               f"package is {st}: the node is back on its previous software. Check the cause (Software page, "
                               "SwmLog on the Logs page) before activating it again.")
        a = _read(rt, dn, ["state", "reportProgress", "activationStep"]) or {}
        st = a.get("state") or st
    if st != "WAITING_FOR_COMMIT":
        raise RuntimeError(f"the activation did not reach WAITING_FOR_COMMIT (the package is {st})")
    left = _fallback_left(rt)
    if left is not None and left >= 0:
        _state(rs)["deadline"] = time.time() + left
    down = f"the node restarted (no answer for {_dur(stats['down_for'])})" if stats.get("down_for") else \
        "the node did not drop this manager's session"
    job.done(ph["key"], f"Activated in {_dur(time.time() - t0)}: {down}; the package waits for commit"
             + (f" · {left} s left before fallback (until {_utc(time.time() + left)})" if left is not None and left >= 0 else ""))


def h_confirm(rt, job, ph, user, rs, dry):
    dn = _up(rs, ph)
    if dry:
        _record(rt, rs, ph, dn, "confirm", {})
        job.done(ph["key"], "Rehearsal: " + (f"would watch the node for {ph['observe']} s, then confirm; " if ph.get("observe") else "")
                 + "confirm generated and recorded, not sent")
        return
    observe = int(ph.get("observe") or 0)
    t_end = time.time() + observe
    while time.time() < t_end:
        left = _fallback_left(rt)
        if left is not None and 0 <= left < 90:
            job.info(ph["key"], f"Only {left} s left before fallback: confirming now")
            break
        job.info(ph["key"], f"Watching the node before confirming: {int(t_end - time.time())} s more · "
                 + ("it answers" if left is not None else "it does not answer: not confirming until it does")
                 + (f" · {left} s left before fallback" if left is not None and left >= 0 else ""))
        time.sleep(min(5, max(0.5, t_end - time.time())))
    deadline = time.time() + 900
    while True:
        try:
            a = _read(rt, dn, ["state", "reportProgress"]) or {}
        except NetconfError as e:
            if time.time() > deadline:
                raise RuntimeError(f"cannot reach the node to confirm ({e}): it falls back by itself when the timer runs out")
            job.info(ph["key"], f"The node does not answer ({str(e)[:90]}): retrying the confirmation")
            time.sleep(5)
            continue
        st = a.get("state")
        if st == "COMMIT_COMPLETED":
            break
        if st != "WAITING_FOR_COMMIT":
            raise RuntimeError(f"cannot confirm: the package is {st}"
                               + (" (the fallback timer ran out or the activation was cancelled: the node is back on its previous "
                                  "software)" if st in ("DEACTIVATION_IN_PROGRESS", "PREPARE_COMPLETED") else ""))
        try:
            rv = _invoke(rt, ph, rs, dn, "confirm", {}, user)
        except NetconfError as e:
            if time.time() > deadline:
                raise
            job.info(ph["key"], f"confirm did not get through ({str(e)[:90]}): reading the state again")
            time.sleep(5)
            continue
        if rv is False:
            raise RuntimeError("the node refused confirm (it returned false). The package still waits for commit: confirm it "
                               "on the Software page before the fallback timer runs out, or let it fall back")
        for _ in range(20):
            st = (_read(rt, dn, ["state"]) or {}).get("state")
            if st == "COMMIT_COMPLETED":
                break
            time.sleep(2)
        break
    if st != "COMMIT_COMPLETED":
        raise RuntimeError(f"confirm was accepted but the package is {st}, not COMMIT_COMPLETED")
    now = ""
    try:
        inv = _read(rt, SWINV, ["active"]) or {}
        act = inv.get("active") or []
        now = ", ".join(rid(x) for x in ([act] if isinstance(act, str) else act))
    except NetconfError:
        pass
    old = ph.get("old")
    real = rt.node.sim is None
    job.done(ph["key"], "Confirmed: COMMIT_COMPLETED" + (f"; the node runs SwVersion={now}" if now else "")
             + (f"; the previous software {old} stays installed until you remove it (restoring the pre-upgrade backup takes the "
                "node back to it)" if old else "")
             + (". This manager reconnects when the run ends, to load the node's model and MO tree for the new software"
                if real else ""))
    if real:
        _reload_after(rt, job)


def _reload_after(rt, job) -> None:
    """Once the job has ended: reconnect to the node, so the model (MOM) and the MO index of the new software load."""
    def later():
        for _ in range(600):
            if job.state != "running":
                break
            time.sleep(1)
        time.sleep(3)
        try:
            rt.restart_node()
        except Exception as e:
            log.warning("reconnect after the software upgrade failed: %s", e)
    threading.Thread(target=later, daemon=True, name=f"swup-reconnect-{rt.id}").start()


def h_hold(rt, job, ph, user, rs, dry):
    dn = _up(rs, ph)
    if dry:
        job.done(ph["key"], "Rehearsal: would stop at WAITING_FOR_COMMIT and show the fallback deadline")
        return
    st = (_read(rt, dn, ["state"]) or {}).get("state")
    left = _fallback_left(rt)
    when = f"{left} s left, until about {_utc(time.time() + left)}" if left is not None and left >= 0 else "no fallback timer running"
    job.done(ph["key"], f"Waiting for your confirmation ({st}): {when}. Confirm by running this task again on "
             f"UpgradePackage={rid(dn)} (What to do: Confirm the upgrade) or with confirm on the Software page. Not confirmed "
             "in time, the node falls back to its previous software by itself (it restarts again).")


def h_cancel(rt, job, ph, user, rs, dry):
    dn = _up(rs, ph)
    if dry:
        _record(rt, rs, ph, dn, "cancel", {})
        job.done(ph["key"], "Rehearsal: cancel generated and recorded, not sent")
        return
    a = _read(rt, dn, ["state", "reportProgress"]) or {}
    st = a.get("state")
    want = ("INITIALIZED",) if st == "PREPARE_IN_PROGRESS" else ("PREPARE_COMPLETED",)
    if st in want:
        job.done(ph["key"], f"Nothing to cancel: the package is already {st}")
        return
    t0 = time.time()
    rv = _invoke(rt, ph, rs, dn, "cancel", {}, user)
    if rv is False:
        raise RuntimeError(f"the node refused cancel (it returned false) in state {st}")
    restart = st != "PREPARE_IN_PROGRESS"
    stats: dict = {}
    down_since = None
    while time.time() - t0 < TIMEOUT["cancel"]:
        try:
            a = _read(rt, dn, ["state", "reportProgress"]) or {}
        except NetconfError as e:
            down_since = down_since or time.time()
            stats["down"] = True
            job.info(ph["key"], ("The node is restarting on its previous software (expected)" if restart else "The node does not answer")
                     + f": no answer for {_dur(time.time() - down_since)}; still polling ({str(e)[:80]})")
            time.sleep(5)
            continue
        down_since = None
        s2 = a.get("state")
        if s2 in want:
            job.done(ph["key"], f"Cancelled in {_dur(time.time() - t0)}: the package is {s2}"
                     + (" and the node runs its previous software" if restart else "")
                     + f" · {_rp_text(a.get('reportProgress'))}")
            return
        job.info(ph["key"], f"{_rp_text(a.get('reportProgress'), s2)} · {_dur(time.time() - t0)}")
        time.sleep(3)
    raise TimeoutError(f"the cancel did not finish in {_dur(TIMEOUT['cancel'])}: look at the package on the Software page")


PHASE_HANDLERS.update({"swup.create": h_create, "swup.prepare": h_prepare, "swup.verify": h_verify,
                       "swup.activate": h_activate, "swup.confirm": h_confirm, "swup.hold": h_hold, "swup.cancel": h_cancel})
