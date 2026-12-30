"""Outbound alerting (feature #5) — turn node events and KPI breaches into email / webhook / Slack.

EEM listens to node notifications inbound and persists them to the per-device ``events`` table; this
module polls that table (thread-safe, no asyncio coupling) plus the PM series, matches per-device rules,
debounces, and dispatches outbound. Default OFF. Recipient lists and endpoints are config; channel
secrets are encrypted with the same Fernet key as the node service account and never returned to the UI.
"""
from __future__ import annotations

import json
import smtplib
import threading
import time
import urllib.request
from email.message import EmailMessage
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from . import db
from .devices import current_user, decrypt, device_ctx, encrypt

router = APIRouter(prefix="/api/alerting", dependencies=[Depends(device_ctx)])

KV = "alerting"
STATEKV = "alerting.state"
LOGKV = "alerting.log"
LOG_CAP = 200
MASK = "••••••••"
SEV_ORDER = {"CRITICAL": 0, "MAJOR": 1, "MINOR": 2, "WARNING": 3, "INDETERMINATE": 4, "CLEARED": 5}

DEFAULT: dict = {"enabled": False, "channels": {}, "rules": []}


# --------------------------------------------------------------------------- config (secrets safe)
def _load() -> dict:
    cfg = db.kv_get(KV) or {}
    out = {**DEFAULT, **cfg}
    out["channels"] = cfg.get("channels") or {}
    out["rules"] = cfg.get("rules") or []
    return out


def _public(cfg: dict) -> dict:
    """Config for the UI — secrets replaced by a flag, never the token."""
    chans = {}
    for name, ch in (cfg.get("channels") or {}).items():
        c = {k: v for k, v in ch.items() if k not in ("passwordEnc",)}
        c["hasPassword"] = bool(ch.get("passwordEnc"))
        chans[name] = c
    return {"enabled": cfg.get("enabled", False), "channels": chans, "rules": cfg.get("rules") or []}


def _merge_secrets(new: dict, old: dict) -> dict:
    """Carry forward / encrypt channel secrets: a password left as the mask keeps the stored one."""
    out = {**new}
    chans = {}
    for name, ch in (new.get("channels") or {}).items():
        ch = dict(ch)
        pw = ch.pop("password", None)
        ch.pop("hasPassword", None)
        prev = (old.get("channels") or {}).get(name) or {}
        if pw and pw != MASK:
            ch["passwordEnc"] = encrypt(pw)
        elif prev.get("passwordEnc"):
            ch["passwordEnc"] = prev["passwordEnc"]
        chans[name] = ch
    out["channels"] = chans
    return out


# --------------------------------------------------------------------------- channels
def _send_webhook(url: str, payload: dict) -> None:
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    urllib.request.urlopen(req, timeout=15).read()


def _send_slack(url: str, text: str) -> None:
    _send_webhook(url, {"text": text})


def _send_email(ch: dict, subject: str, body: str) -> None:
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = ch.get("from") or ch.get("user") or "eem@localhost"
    msg["To"] = ch.get("to") or ""
    msg.set_content(body)
    host, port = ch.get("smtpHost") or "localhost", int(ch.get("smtpPort") or 25)
    with smtplib.SMTP(host, port, timeout=20) as s:
        if ch.get("useTls"):
            s.starttls()
        if ch.get("user"):
            s.login(ch["user"], decrypt(ch.get("passwordEnc")))
        s.send_message(msg)


def dispatch(cfg: dict, channel: str, subject: str, body: str) -> tuple[bool, str]:
    ch = (cfg.get("channels") or {}).get(channel)
    if not ch:
        return False, f"no channel '{channel}' configured"
    try:
        if channel == "email":
            _send_email(ch, subject, body)
        elif channel == "slack":
            _send_slack(ch.get("url") or "", f"*{subject}*\n{body}")
        elif channel == "webhook":
            _send_webhook(ch.get("url") or "", {"subject": subject, "body": body})
        else:
            return False, f"unknown channel type '{channel}'"
        return True, "sent"
    except Exception as e:
        return False, str(e)


def _log(entry: dict) -> None:
    log = db.kv_get(LOGKV) or []
    log.insert(0, {**entry, "ts": time.time()})
    db.kv_set(LOGKV, log[:LOG_CAP])


# --------------------------------------------------------------------------- evaluation
def _alarm_rules(cfg: dict) -> list[dict]:
    return [r for r in cfg.get("rules", []) if r.get("enabled") and r.get("type", "alarm") == "alarm"]


def _kpi_rules(cfg: dict) -> list[dict]:
    return [r for r in cfg.get("rules", []) if r.get("enabled") and r.get("type") == "kpi"]


def _debounced(state: dict, key: str, seconds: int) -> bool:
    last = (state.get("debounce") or {}).get(key, 0)
    if time.time() - last < seconds:
        return True
    state.setdefault("debounce", {})[key] = time.time()
    return False


def _eval_device(rt: Any) -> None:
    rt.bind()
    cfg = _load()
    if not cfg.get("enabled"):
        return
    state = db.kv_get(STATEKV) or {"lastEventId": 0, "debounce": {}}

    # 1) alarm events since last processed id
    arules = _alarm_rules(cfg)
    if arules:
        rows = db.query("SELECT id,type,dn,summary,data FROM events WHERE id>? ORDER BY id LIMIT 500",
                        (state.get("lastEventId", 0),))
        for row in rows:
            if "alarm" not in (row.get("type") or "").lower():
                continue
            data = {}
            try:
                data = json.loads(row.get("data") or "{}")
            except Exception:
                pass
            sev = str(data.get("perceivedSeverity") or data.get("activeSeverity") or "").upper()
            for r in arules:
                floor = SEV_ORDER.get(str(r.get("minSeverity", "WARNING")).upper(), 3)
                if sev and SEV_ORDER.get(sev, 9) <= floor:
                    key = f"alarm:{r.get('id')}:{row.get('dn')}:{sev}"
                    if _debounced(state, key, int(r.get("debounce", 300))):
                        continue
                    subject = f"[{sev}] {data.get('specificProblem') or row.get('summary') or 'Alarm'}"
                    body = f"{row.get('dn')}\n{data.get('additionalText') or ''}"
                    ok, info = dispatch(cfg, r.get("channel", ""), subject, body)
                    _log({"rule": r.get("name"), "channel": r.get("channel"), "ok": ok, "info": info, "subject": subject})
        if rows:
            state["lastEventId"] = max(r["id"] for r in rows)

    # 2) KPI thresholds (checked at most every 5 min)
    krules = _kpi_rules(cfg)
    if krules and time.time() - state.get("lastKpi", 0) > 300:
        state["lastKpi"] = time.time()
        try:
            from . import pm
            now = time.time()
            for r in krules:
                res = pm.kpi(r.get("kpi"), now - 1800, now, per=("mo" if r.get("cell") else "total"), ldn=r.get("cell"))
                for ldn, series in (res.get("series") or {}).items():
                    if not series:
                        continue
                    val = series[-1][1]
                    if val is None:
                        continue
                    op, thr = r.get("op", "<"), float(r.get("threshold", 0))
                    breach = (val < thr) if op == "<" else (val > thr)
                    if breach:
                        key = f"kpi:{r.get('id')}:{ldn}"
                        if _debounced(state, key, int(r.get("debounce", 900))):
                            continue
                        subject = f"KPI {r.get('kpi')} {op} {thr} on {ldn}"
                        body = f"Latest value {val}"
                        ok, info = dispatch(cfg, r.get("channel", ""), subject, body)
                        _log({"rule": r.get("name"), "channel": r.get("channel"), "ok": ok, "info": info, "subject": subject})
        except Exception:
            pass

    db.kv_set(STATEKV, state)


# --------------------------------------------------------------------------- background loop
_started = False


def start(mgr) -> None:
    """Called once at startup with the DeviceManager — one poller for the whole fleet."""
    global _started
    if _started:
        return
    _started = True

    def loop() -> None:
        while True:
            time.sleep(10)
            try:
                for rt in list(mgr.runtimes.values()):
                    if not getattr(rt, "started", False) or not rt.node.ready.is_set():
                        continue
                    try:
                        _eval_device(rt)
                    except Exception:
                        pass
            except Exception:
                pass

    threading.Thread(target=loop, daemon=True, name="alerting").start()


# --------------------------------------------------------------------------- endpoints
@router.get("")
def get_config(request: Request) -> dict:
    return _public(_load())


@router.put("")
def put_config(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    old = _load()
    merged = _merge_secrets(body, old)
    merged["enabled"] = bool(body.get("enabled"))
    merged["rules"] = body.get("rules") or []
    db.kv_set(KV, merged)
    return _public(_load())


@router.get("/log")
def get_log(request: Request) -> dict:
    return {"log": db.kv_get(LOGKV) or []}


@router.post("/test")
def test(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    cfg = _load()
    channel = body.get("channel") or ""
    ok, info = dispatch(cfg, channel, "EEM test alert", "This is a test from EasyElementManager alerting.")
    _log({"rule": "(test)", "channel": channel, "ok": ok, "info": info, "subject": "EEM test alert"})
    if not ok:
        raise HTTPException(400, info)
    return {"ok": True}
