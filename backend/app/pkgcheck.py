"""Upgrade packages on this manager's file server: release, format and hardware checks, and adding new ones.

An Ericsson upgrade package is a folder with a package description (``<id>-up.xml``) and the software files it lists
(``.cxp``, each with an md5sum). The description also says which system release it is (``<hwSwCompatibility
index="24.Q2"/>``) and, per hardware model, which boards and radios it supports (``<boardList>`` with ``<boardType
productNumber= revision=>``). Ericsson delivers packages in a few wrappers: a plain zip of that folder, the same split
in parts, or (from about 2021) a signed zip holding ``Baseband_Radio_Node-<id>.zip``, ``NMS_<id>.xml`` and
``SignatureFiles/`` with a SHA-256 manifest of the inner zip.

Checks (the user's rule: only stage packages in the right format that support this node's hardware):
* format: a description naming a BASEBAND package, every file it lists present and, once verified, with the right
  md5sum; for a signed zip the inner zip must match its SHA-256 manifest;
* hardware: every field-replaceable unit of the node is compared with the board lists at its own revision. The
  Baseband board must be supported. Any other unit must be supported if the software the node runs now supports it
  (when that package is on this server), or if this package lists the product at all; a unit no list mentions (in
  the running package either) is reported, not refused.

Adding a package (upload) runs as a job: unwrap, check, unpack with md5 verification into a folder named after the
package (``upgrade/CXP9024418_15-R95G17``), and only then move it where the node can see it. A package that fails is
not staged and its temporary files are removed.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import threading
import time
import zipfile
from pathlib import Path
from typing import Any

log = logging.getLogger("pkgcheck")

SUB = "upgrade"
UP_RX = re.compile(r"-up\.xml$", re.I)
REL_RX = re.compile(r"(?<![0-9])(\d{2})\.?Q([1-4])(?![0-9])", re.I)   # 20.Q4, 20Q4, _20Q4
FRU_CLASS = "FieldReplaceableUnit"
MAX_XML = 8 * 1024 * 1024
CHUNK = 1 << 20


# ------------------------------------------------------------------ parsing
def norm_pn(s: Any) -> str:
    """'KRC 161 711/1' -> 'KRC161711/1'; '1/BFL 901 009/4' -> 'BFL901009/4'."""
    return re.sub(r"^\d+/(?=[A-Z])", "", re.sub(r"\s+", "", str(s or "")).upper())


def _rstate(s: str) -> tuple[str, int] | None:
    m = re.match(r"([A-Z])(\d+)", (s or "").strip().upper())
    return (m.group(1), int(m.group(2))) if m else None


def rev_in(rev: str, rng: str) -> bool:
    """Is board revision `rev` (e.g. R5A) inside a board list range: 'R1-R7', 'R9-', 'R1-' or an exact 'P1A'."""
    r = _rstate(rev)
    rng = (rng or "").strip().upper()
    if "-" in rng:
        a, b = rng.split("-", 1)
        lo, hi = _rstate(a), _rstate(b) if b.strip() else None
        return bool(r and lo and r[0] == lo[0] and r[1] >= lo[1] and (hi is None or (r[0] == hi[0] and r[1] <= hi[1])))
    return bool(rng) and (rev or "").strip().upper().startswith(rng)


def release_from(*texts: Any) -> str | None:
    for t in texts:
        m = REL_RX.search(str(t)) if t else None
        if m:
            return f"{m.group(1)}.Q{m.group(2)}"
    return None


def parse_up(data: bytes) -> dict:
    """The parts of a package description the checks need (regex based: the file is ~200 kB of flat elements)."""
    t = re.sub(r"<!--.*?-->", "", data.decode("latin-1", "replace"), flags=re.S)
    prod = re.search(r"<product\b([^>]*)>", t)
    at = dict(re.findall(r'(\w+)="([^"]*)"', prod.group(1))) if prod else {}
    hw = re.search(r'<hwSwCompatibility\b[^>]*\bindex="([^"]+)"', t)
    desc = re.search(r"<description>([^<]*)</description>", t)
    lists = []
    for m in re.finditer(r"<boardList\b([^>]*)>(.*?)</boardList>", t, re.S):
        la = dict(re.findall(r'(\w+)="([^"]*)"', m.group(1)))
        lists.append({"category": la.get("hwcategory"), "model": la.get("hwmodel"),
                      "boards": [(norm_pn(a), b) for a, b in re.findall(r'<boardType\s+productNumber="([^"]+)"\s+revision="([^"]*)"', m.group(2))]})
    files = {}
    for m in re.finditer(r"<product\b([^>]*)/?>", t):
        pa = dict(re.findall(r'(\w+)="([^"]*)"', m.group(1)))
        if pa.get("filename"):
            files[pa["filename"]] = (pa.get("md5sum") or "").lower()
    num = at.get("id") or ""
    num = re.sub(r"^([A-Za-z]{3}\s?\d+)_(\d+)$", r"\1/\2", num.strip())
    return {"name": at.get("name"), "number": num or None, "revision": at.get("version") or None,
            "release": release_from(hw.group(1) if hw else None, desc.group(1) if desc else None),
            "description": desc.group(1).strip() if desc else None, "lists": lists, "files": files}


def folder_name(number: str, revision: str) -> str:
    """The folder a package goes in: CXP9024418/15 R95G17 -> CXP9024418_15-R95G17 (what fileserver.up_folder uses)."""
    return f"{number.replace('/', '_').replace(' ', '')}-{revision}"


# ------------------------------------------------------------------ the node's hardware
def node_units(node) -> list[dict]:
    """Field-replaceable units of the node with product number and revision (from the MO index)."""
    out = []
    mos = getattr(getattr(node, "index", None), "mos", None) or {}
    for dn, mo in mos.items():
        if not str(mo.get("q") or "").endswith(FRU_CLASS):
            continue
        pd = (mo.get("a") or {}).get("productData") or {}
        if isinstance(pd, list):
            pd = pd[0] if pd else {}
        num, rev = norm_pn(pd.get("productNumber")), (pd.get("productRevision") or "").strip()
        if not num:
            continue
        out.append({"dn": dn, "id": dn.rsplit("=", 1)[-1], "name": (pd.get("productName") or "").strip() or num,
                    "number": num, "revision": rev, "serial": (pd.get("serialNumber") or "").strip() or None})
    return sorted(out, key=lambda u: (not u["name"].lower().startswith("baseband"), u["id"]))


def _covered(d: dict, u: dict) -> tuple[list[str], list[str], bool]:
    """(models supporting the unit at its revision, revision ranges listed for its product, baseband?)."""
    models, ranges, bb = [], [], False
    for li in d["lists"]:
        for pn, rng in li["boards"]:
            if pn == u["number"]:
                ranges.append(rng)
                bb = bb or (li.get("category") or "").upper() == "BASEBAND"
                if rev_in(u["revision"], rng):
                    models.append(li.get("model") or "?")
    return sorted(set(models)), sorted(set(ranges)), bb


def hardware(d: dict, units: list[dict], baseline: dict | None) -> dict:
    rows, problems = [], []
    if not units:
        return {"ok": False, "units": [], "problems": ["the node's hardware list is not available (is the node connected?)"],
                "baseline": bool(baseline)}
    for u in units:
        models, ranges, bb = _covered(d, u)
        b_models = _covered(baseline, u)[0] if baseline else []
        is_bb = bb or u["name"].lower().startswith("baseband")
        required = is_bb or bool(b_models) or (baseline is None and bool(ranges))
        if models:
            st, why = "supported", "listed for " + ", ".join(models)
        elif ranges:
            st, why = "unsupported", f"listed only for revisions {', '.join(ranges)}, not {u['revision']}"
        else:
            st, why = "not listed", ("not listed here, nor in the running software" if baseline is not None and not b_models
                                    else "not listed in this package")
        if st != "supported" and required:
            problems.append(f"does not support the {u['name']} ({u['number']} {u['revision']}): {why}")
        rows.append({**{k: u[k] for k in ("id", "name", "number", "revision")}, "status": st, "why": why,
                     "required": required, "baseband": is_bb})
    if not any(r["baseband"] for r in rows):
        problems.append("the node's Baseband unit was not found in its hardware list")
    return {"ok": not problems, "units": rows, "problems": problems, "baseline": baseline is not None}


# ------------------------------------------------------------------ sources (a folder or a zip)
class _Folder:
    def __init__(self, p: Path):
        self.p = p
        self.names = {str(f.relative_to(p)) for f in p.rglob("*") if f.is_file()}
    def read(self, n): return (self.p / n).read_bytes()
    def open(self, n): return open(self.p / n, "rb")
    def size(self, n): return (self.p / n).stat().st_size


class _Zip:
    def __init__(self, z: zipfile.ZipFile):
        self.z = z
        self.info = {i.filename: i for i in z.infolist() if not i.is_dir()}
        self.names = set(self.info)
    def read(self, n): return self.z.read(n)
    def open(self, n): return self.z.open(n)
    def size(self, n): return self.info[n].file_size


def _signed_parts(names: set[str]) -> tuple[str | None, str | None, str | None]:
    """(inner zip, NMS xml, SHA-256 manifest of the inner zip) of a signed delivery, or Nones."""
    inner = [n for n in names if "/" not in n and n.lower().endswith(".zip")]
    if any(UP_RX.search(n) for n in names) or len(inner) != 1:
        return None, None, None
    nms = next((n for n in names if "/" not in n and n.upper().startswith("NMS_") and n.lower().endswith(".xml")), None)
    man = next((n for n in names if n.endswith(inner[0][:-4] + "_zip.manifest.sha256")), None)
    return inner[0], nms, man


def _desc_name(names: set[str]) -> str | None:
    ups = sorted((n for n in names if UP_RX.search(n) and n.count("/") <= 1), key=lambda n: (n.count("/"), n))
    return ups[0] if ups else None


# ------------------------------------------------------------------ md5 results (kept per device)
class Md5Cache:
    def __init__(self, path: Path):
        self.path, self.lock = path, threading.Lock()

    def _load(self) -> dict:
        try:
            return json.loads(self.path.read_text())
        except Exception:
            return {}

    def get(self, name: str, sig: str) -> dict | None:
        e = self._load().get(name)
        return e if e and e.get("sig") == sig else None

    def put(self, name: str, sig: str, ok: bool, bad: list[str], checked: int) -> None:
        with self.lock:
            d = self._load()
            d[name] = {"sig": sig, "ok": ok, "bad": bad[:20], "checked": checked, "ts": time.time()}
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(d))
            os.replace(tmp, self.path)


def folder_sig(p: Path) -> str:
    n = size = 0
    mt = 0
    for f in p.rglob("*"):
        if f.is_file():
            st = f.stat()
            n, size, mt = n + 1, size + st.st_size, max(mt, st.st_mtime_ns)
    return f"{n}-{size}-{mt}"


# ------------------------------------------------------------------ describe one entry of upgrade/
_desc_cache: dict[tuple, dict] = {}


def describe(p: Path, units: list[dict], baseline: dict | None, md5: Md5Cache | None) -> dict:
    """Release, format and hardware verdicts for one folder or zip in upgrade/ (no md5 work here: that is a job)."""
    st = p.stat()
    ukey = tuple((u["number"], u["revision"]) for u in units)
    key = (str(p), st.st_mtime_ns, st.st_size, ukey, bool(baseline))
    hit = _desc_cache.get(key)
    if hit is None:
        hit = _describe(p, units, baseline)
        _desc_cache[key] = hit
        if len(_desc_cache) > 300:
            _desc_cache.clear()
    out = dict(hit)
    if p.is_dir() and md5 is not None and out.get("format", {}).get("ok"):
        e = md5.get(p.name, folder_sig(p))
        out["md5"] = ({"state": "verified" if e["ok"] else "failed", "bad": e.get("bad", []), "ts": e.get("ts"),
                       "checked": e.get("checked")} if e else {"state": "unverified"})
    return out


def _describe(p: Path, units: list[dict], baseline: dict | None) -> dict:
    out: dict[str, Any] = {"name": p.name, "kind": "dir" if p.is_dir() else "zip", "number": None, "revision": None,
                           "release": None, "description": None, "files": 0, "size": 0,
                           "format": {"ok": False, "problems": []}, "hardware": None, "md5": None, "signed": False}
    fmt = out["format"]
    try:
        if p.is_dir():
            src: Any = _Folder(p)
            out["files"] = len(src.names)
            out["size"] = sum((p / n).stat().st_size for n in src.names)
        elif zipfile.is_zipfile(p):
            src = _Zip(zipfile.ZipFile(p))
            out["files"], out["size"] = len(src.names), p.stat().st_size
        else:
            fmt["problems"].append("not a folder or a zip")
            return out
        inner, nms, man = _signed_parts(src.names) if out["kind"] == "zip" else (None, None, None)
        if inner:
            out["signed"] = True
            meta = src.read(nms).decode("latin-1", "replace") if nms else ""
            m = re.search(r'<UpgradePackage\s+name="([^"]+)"', meta)
            pd = re.search(r'<ProductData\b[^>]*productNumber="([^"]+)"[^>]*productRevision="([^"]+)"', meta)
            out["number"], out["revision"] = (pd.group(1), pd.group(2)) if pd else (None, None)
            out["release"] = release_from(m.group(1) if m else None, p.name)
            out["description"] = m.group(1) if m else None
            fmt.update(ok=None, unpack=True, note="signed delivery: the package is inside it and is checked when unpacked")
            return out
        dn = _desc_name(src.names)
        if not dn:
            fmt["problems"].append("no package description (*-up.xml) in it")
            out["release"] = release_from(p.name)
            return out
        if src.size(dn) > MAX_XML:
            fmt["problems"].append(f"{dn} is too large to be a package description")
            return out
        d = parse_up(src.read(dn))
        root = dn.rsplit("/", 1)[0] + "/" if "/" in dn else ""
        out.update({k: d[k] for k in ("number", "revision", "release", "description")})
        if out["kind"] == "zip":
            fmt.update(unpack=True, note="a zip: the node needs it unpacked into a folder")
        if (d.get("name") or "").upper() != "BASEBAND":
            fmt["problems"].append(f"not a Baseband (RadioNode) package: its product is {d.get('name') or 'unnamed'}")
        if not d["files"]:
            fmt["problems"].append("the description lists no software files")
        missing = [f for f in d["files"] if root + f not in src.names]
        if missing:
            fmt["problems"].append(f"{len(missing)} of {len(d['files'])} listed files are missing, e.g. {', '.join(missing[:3])}")
        fmt["listed"], fmt["missing"] = len(d["files"]), len(missing)
        fmt["ok"] = not fmt["problems"]
        out["hardware"] = hardware(d, units, baseline)
    except (OSError, zipfile.BadZipFile, KeyError) as e:
        fmt["problems"].append(f"cannot read it: {e}")
    return out


def baseline_desc(base: Path, running: tuple | None) -> dict | None:
    """The running software's own description, if that package is on this server."""
    if not running:
        return None
    p = base / SUB / folder_name(running[0], running[1])
    if not p.is_dir():
        return None
    src = _Folder(p)
    dn = _desc_name(src.names)
    return parse_up(src.read(dn)) if dn else None


# ------------------------------------------------------------------ jobs: add (upload/unpack) and verify
JOBS: dict[str, dict] = {}
_job_lock = threading.Lock()
_one_at_a_time = threading.Lock()


def job_view(jid: str) -> dict | None:
    j = JOBS.get(jid)
    return {k: v for k, v in j.items() if not k.startswith("_")} if j else None


def recent_jobs(device: str) -> list[dict]:
    return [job_view(j["id"]) for j in sorted(JOBS.values(), key=lambda j: -j["started"]) if j["device"] == device][:10]


def _new_job(device: str, kind: str, title: str, user: str | None) -> dict:
    j = {"id": secrets.token_hex(6), "device": device, "kind": kind, "title": title, "user": user, "state": "running",
         "step": "waiting", "done": 0, "total": 0, "started": time.time(), "ended": None, "result": None,
         "problems": [], "notes": []}
    with _job_lock:
        JOBS[j["id"]] = j
        for old in sorted(JOBS.values(), key=lambda x: x["started"])[:-50]:
            JOBS.pop(old["id"], None)
    return j


def _copy(src, dst, j: dict, h=None) -> None:
    for b in iter(lambda: src.read(CHUNK), b""):
        dst.write(b)
        if h is not None:
            h.update(b)
        j["done"] += len(b)


def start_verify(device: str, folder: Path, cache: Md5Cache, user: str | None) -> dict:
    j = _new_job(device, "verify", f"Verify checksums of {SUB}/{folder.name}", user)

    def run():
        with _one_at_a_time:
            try:
                src = _Folder(folder)
                dn = _desc_name(src.names)
                if not dn:
                    raise RuntimeError("no package description in it")
                d = parse_up(src.read(dn))
                root = dn.rsplit("/", 1)[0] + "/" if "/" in dn else ""
                todo = [(f, m) for f, m in d["files"].items() if root + f in src.names]
                j["total"], j["step"] = sum(src.size(root + f) for f, _ in todo), "checking md5sums"
                bad = []
                for f, want in todo:
                    h = hashlib.md5()
                    with src.open(root + f) as s:
                        for b in iter(lambda: s.read(CHUNK), b""):
                            h.update(b)
                            j["done"] += len(b)
                    if want and h.hexdigest() != want:
                        bad.append(f)
                cache.put(folder.name, folder_sig(folder), not bad, bad, len(todo))
                j["result"] = {"ok": not bad, "checked": len(todo), "bad": bad}
                if bad:
                    j["problems"].append(f"{len(bad)} file{'' if len(bad) == 1 else 's'} {'does' if len(bad) == 1 else 'do'} not match the md5sum in the description ({', '.join(bad[:3])})")
                j["state"] = "failed" if bad else "done"
            except Exception as e:
                log.warning("verify %s failed: %s", folder, e)
                j["problems"].append(str(e))
                j["state"] = "failed"
            finally:
                j["ended"], j["step"] = time.time(), "finished"

    threading.Thread(target=run, daemon=True, name=f"pkg-verify-{j['id']}").start()
    return j


def start_add(device: str, src_zip: Path, base: Path, work: Path, units: list[dict], baseline: dict | None,
              cache: Md5Cache, user: str | None, *, delete_source: bool, label: str) -> dict:
    """Unwrap, check and unpack a package zip into upgrade/<folder>. Nothing reaches upgrade/ unless it passes."""
    j = _new_job(device, "add", f"Add {label}", user)

    def fail(msg: str) -> None:
        j["problems"].append(msg)

    def run():
        tmp = work / f"add-{j['id']}"
        with _one_at_a_time:
            try:
                tmp.mkdir(parents=True, exist_ok=True)
                j["step"] = "reading the zip"
                z = zipfile.ZipFile(src_zip)
                names = {i.filename for i in z.infolist() if not i.is_dir()}
                inner, nms, man = _signed_parts(names)
                if inner:
                    info = z.getinfo(inner)
                    need = info.file_size * 2          # the inner zip, then what it unpacks to
                    if shutil.disk_usage(work).free < need + (256 << 20):
                        raise RuntimeError("not enough free disk on this manager to unpack it")
                    j["step"], j["total"], j["done"] = f"unwrapping {inner}", info.file_size, 0
                    h = hashlib.sha256()
                    with z.open(inner) as s, open(tmp / "inner.zip", "wb") as d:
                        _copy(s, d, j, h)
                    if man:
                        want = re.search(r"[0-9a-fA-F]{64}", z.read(man).decode("latin-1", "replace"))
                        if not want or want.group(0).lower() != h.hexdigest():
                            raise RuntimeError(f"{inner} does not match its signed SHA-256 manifest: the download is damaged")
                        j["notes"].append(f"signed delivery: {inner} matches its SHA-256 manifest")
                    else:
                        j["notes"].append(f"{inner} came without a SHA-256 manifest")
                    z.close()
                    z = zipfile.ZipFile(tmp / "inner.zip")
                    names = {i.filename for i in z.infolist() if not i.is_dir()}
                srcz = _Zip(z)
                dn = _desc_name(names)
                if not dn:
                    raise RuntimeError("no package description (*-up.xml) in the zip: is it an upgrade package?")
                d = parse_up(z.read(dn))
                root = dn.rsplit("/", 1)[0] + "/" if "/" in dn else ""
                j["result"] = {"number": d["number"], "revision": d["revision"], "release": d["release"],
                               "description": d["description"]}
                if (d.get("name") or "").upper() != "BASEBAND":
                    fail(f"not a Baseband (RadioNode) package: its product is {d.get('name') or 'unnamed'}")
                if not d["number"] or not d["revision"]:
                    fail("the description names no product number and revision")
                if not d["files"]:
                    fail("the description lists no software files")
                missing = [f for f in d["files"] if root + f not in names]
                if missing:
                    fail(f"{len(missing)} of {len(d['files'])} listed files are missing, e.g. {', '.join(missing[:3])}")
                hw = hardware(d, units, baseline)
                j["result"]["hardware"] = hw
                j["problems"].extend(hw["problems"])
                dest = base / SUB / folder_name(d["number"], d["revision"]) if d["number"] and d["revision"] else None
                if dest is not None and dest.exists():
                    fail(f"{SUB}/{dest.name} is already on this server")
                if j["problems"]:
                    raise StopIteration
                members = [i for i in z.infolist() if not i.is_dir() and i.filename.startswith(root)]
                for i in members:
                    parts = re.split(r"[\\/]", i.filename)
                    if i.filename.startswith(("/", "\\")) or ".." in parts or ((i.external_attr >> 16) & 0o170000) == 0o120000:
                        raise RuntimeError(f"unsafe path in the zip: {i.filename}")
                total = sum(i.file_size for i in members)
                if shutil.disk_usage(work).free < total + (256 << 20):
                    raise RuntimeError("not enough free disk on this manager to unpack it")
                j["step"], j["total"], j["done"] = "unpacking and checking md5sums", total, 0
                stage = tmp / "pkg"
                stage.mkdir()
                bad = []
                for i in members:
                    rel = i.filename[len(root):]
                    out = (stage / rel).resolve()
                    if not str(out).startswith(str(stage.resolve()) + os.sep):
                        raise RuntimeError(f"unsafe path in the zip: {i.filename}")
                    out.parent.mkdir(parents=True, exist_ok=True)
                    h = hashlib.md5()
                    with z.open(i) as s, open(out, "wb") as o:
                        _copy(s, o, j, h)
                    want = d["files"].get(rel)
                    if want and h.hexdigest() != want:
                        bad.append(rel)
                if bad:
                    fail(f"{len(bad)} file{'' if len(bad) == 1 else 's'} {'does' if len(bad) == 1 else 'do'} not match the md5sum in the description ({', '.join(bad[:3])}): the zip is damaged")
                    raise StopIteration
                j["step"] = "moving it into place"
                (base / SUB).mkdir(parents=True, exist_ok=True)
                os.rename(stage, dest)
                cache.put(dest.name, folder_sig(dest), True, [], len(d["files"]))
                j["result"].update({"path": f"{SUB}/{dest.name}", "files": len(members), "size": total})
                j["state"] = "done"
            except StopIteration:
                j["state"] = "failed"
            except Exception as e:
                log.warning("adding %s failed: %s", src_zip.name, e)
                fail(str(e))
                j["state"] = "failed"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
                if delete_source:
                    try:
                        src_zip.unlink()
                    except OSError:
                        pass
                j["ended"], j["step"] = time.time(), "finished"

    threading.Thread(target=run, daemon=True, name=f"pkg-add-{j['id']}").start()
    return j

