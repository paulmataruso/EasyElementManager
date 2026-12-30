"""EasyElementManager - web element manager for Ericsson Baseband (BBU) units running RadioNode software."""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.sessions import SessionMiddleware

from . import api, devices, ws
from . import backups, coverage, metrics, mograph, topology  # feature routers
from . import hardware, prereq  # hardware discovery + prerequisite resolver
from . import tasks  # guided configuration tasks (wizards)
from . import cfgfiles  # configuration files: import to the changeset, export
from . import fileserver  # the embedded SFTP server and the node's software paths
from . import gear  # hardware photos the user puts on this installation
from . import changes  # configuration change reports and change detection
from . import report  # site report (read-only aggregation for the printable report page)
from . import sitegen  # site generator: integration files for a new node (nothing is sent to a node)
from . import sync  # Sync Doctor: the timing chain read + interpreted (diag.py engine)
from . import diagnostics  # root-cause explainer (#2) + guided runbooks (#6)
from . import health  # node self-test: run the node's HealthCheckM / HcRules (#3)
from . import fleet  # fleet layer: above-device read-only aggregation (#4)
from . import alerting  # outbound alerting: email / webhook / Slack on events + KPI breaches (#5)
from . import rename  # rename a create-only MO: delete/recreate/repoint atomically (#8)
from . import compliance  # golden-config / drift compliance: baseline vs live, reviewed remediation (#7)
from . import transport  # transport: virtual routers, IPv6 addressing, OSPF, SyncE (guided, staged)
from . import scell  # carrier aggregation / SDL: PCell + (DL-only) SCell setup (guided, staged)
from . import ipsec  # IPsec/IKEv2 transport-security tunnel builder (guided, staged)
from . import ran  # Block RAN: emergency RF cut (lock all cells) + restore
from . import rftune  # RF tuning advisor: KPI-driven mobility/idle/DRX recommendations
from . import ues  # connected-UE inspector: live per-UE status over COLI
from . import fastconfig  # Fast lab config: one-shot BBU provisioning (transport+S1+cells+CA, staged)
from . import capture  # Packet capture: node ip-dump → SFTP store → parsed packet viewer
from .config import secret_key
from .devices import DeviceManager
from .sftp_server import SftpServer

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"),
                    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s")
for noisy in ("ncclient", "paramiko", "asyncssh"):
    logging.getLogger(noisy).setLevel(logging.WARNING)
log = logging.getLogger("main")

STATIC = Path(os.environ.get("STATIC_DIR", Path(__file__).resolve().parent.parent / "static"))

app = FastAPI(title="EasyElementManager", docs_url="/api/docs", openapi_url="/api/openapi.json")
app.add_middleware(GZipMiddleware, minimum_size=2048)
app.add_middleware(SessionMiddleware, secret_key=secret_key(), session_cookie="bbu_session",
                   max_age=devices.SESSION_HOURS * 3600, same_site="lax", https_only=False)
app.include_router(devices.router)      # public: device list, per-device login
app.include_router(fleet.router)        # above-device: /api/fleet (read-only aggregation)
app.include_router(metrics.router)      # /metrics for Prometheus (bearer token)
app.include_router(topology.router)     # device scoped
app.include_router(backups.router)      # device scoped
app.include_router(coverage.router)     # device scoped
app.include_router(mograph.router)      # device scoped
app.include_router(hardware.router)     # device scoped: /api/hardware
app.include_router(prereq.router)       # device scoped: /api/prereq
app.include_router(tasks.router)        # device scoped: /api/tasks
app.include_router(cfgfiles.router)     # device scoped: /api/cfgfiles
app.include_router(fileserver.router)   # device scoped: /api/fileserver
app.include_router(gear.router)         # device scoped (login): /api/gear-images
app.include_router(changes.router)      # device scoped: /api/changes
app.include_router(report.router)       # device scoped: /api/report/<section>
app.include_router(sitegen.router)      # device scoped: /api/sitegen
app.include_router(sync.router)         # device scoped: /api/sync (Sync Doctor)
app.include_router(diagnostics.router)  # device scoped: /api/diag (root-cause + runbooks)
app.include_router(health.router)       # device scoped: /api/health (node self-test)
app.include_router(alerting.router)     # device scoped: /api/alerting (outbound notifications)
app.include_router(rename.router)       # device scoped: /api/rename (rename a create-only MO)
app.include_router(compliance.router)   # device scoped: /api/compliance (golden-config drift)
app.include_router(transport.router)    # device scoped: /api/transport (routers, IPv6, OSPF, SyncE)
app.include_router(scell.router)        # device scoped: /api/scell (carrier aggregation / SDL)
app.include_router(ipsec.router)        # device scoped: /api/ipsec (IPsec tunnel builder)
app.include_router(ran.router)          # device scoped: /api/ran (Block RAN emergency RF cut)
app.include_router(rftune.router)       # device scoped: /api/rftune (RF tuning advisor)
app.include_router(ues.router)          # device scoped: /api/ues (connected-UE inspector)
app.include_router(fastconfig.router)   # device scoped: /api/fastconfig (one-shot lab provisioning)
app.include_router(capture.router)      # device scoped: /api/capture (packet capture + viewer)
app.include_router(api.router)          # device scoped
app.include_router(ws.router)

_stop = threading.Event()


def _auto_snapshots() -> None:
    """Refresh each device's MO index (= take a snapshot) every auto_snapshot_minutes."""
    while not _stop.wait(60):
        if os.environ.get("BBU_LIGHT") == "1":
            continue
        m = devices.MGR
        if not m:
            continue
        mins = max(5, int(m.globals.auto_snapshot_minutes or 60))
        for rt in list(m.runtimes.values()):
            node = rt.node
            if not rt.started or not node.ready.is_set() or not node.index.ts:
                continue
            if time.time() - node.index.ts < mins * 60:
                continue
            try:
                rt.bind()
                r = node.refresh_index("auto")
            except Exception as e:
                log.warning("auto snapshot for %s failed: %s", rt.id, e)
                continue
            changes.after_auto_snapshot(rt, r.get("snapshot"))   # change detection: never raises


@app.on_event("startup")
async def startup():
    loop = asyncio.get_running_loop()
    sftpd = None
    from .config import load_settings
    _s = load_settings()
    sftpd = SftpServer(_s.sftp_server_port, _s.sftp_server_host)
    await sftpd.start()
    mgr = DeviceManager(sftpd, loop)
    devices.MGR = mgr
    app.state.mgr = mgr
    mgr.start_all()
    threading.Thread(target=_auto_snapshots, daemon=True, name="auto-snapshot").start()
    threading.Thread(target=devices.facts_loop, args=(_stop,), daemon=True, name="device-facts").start()
    for hook in (backups.start, coverage.start, metrics.start, mograph.start, topology.start, alerting.start):
        try:
            hook(mgr)
        except Exception as e:
            log.warning("feature start hook failed: %s", e)
    log.info("EasyElementManager started: %d device(s): %s", len(mgr.devices),
             ", ".join(f"{d['name']} ({d['host']})" for d in mgr.devices.values()) or "none yet")


@app.on_event("shutdown")
async def shutdown():
    _stop.set()
    mgr = devices.MGR
    if mgr:
        mgr.stop_all()
        await mgr.sftpd.stop()


@app.get("/healthz")
def healthz():
    return {"ok": True}


# ----------------------------------------------------------------- SPA
if STATIC.exists():
    app.mount("/assets", StaticFiles(directory=STATIC / "assets"), name="assets")


@app.get("/{path:path}")
def spa(path: str):
    if path.startswith(("api/", "ws/")):
        return JSONResponse({"error": "not found"}, status_code=404)
    f = STATIC / path
    if path and f.is_file() and STATIC in f.resolve().parents:
        return FileResponse(f)
    index = STATIC / "index.html"
    if index.exists():
        return FileResponse(index, headers={"Cache-Control": "no-cache"})
    return JSONResponse({"error": "frontend not built"}, status_code=404)
