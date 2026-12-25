"""Websocket endpoints: live events and interactive terminals."""
from __future__ import annotations

import asyncio
import codecs
import fcntl
import json
import logging
import os
import pty
import signal
import struct
import termios
import threading
import time

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from . import db
from .devices import ws_device
from .ssh import ShellBridge

log = logging.getLogger("ws")
router = APIRouter()


@router.websocket("/ws/events")
async def ws_events(ws: WebSocket):
    ctx = ws_device(ws)
    if not ctx:
        await ws.close(code=4401)
        return
    await ws.accept()
    hub = ctx[0].hub
    q = hub.subscribe()
    try:
        await ws.send_json({"type": "hello", "ts": time.time()})
        while True:
            try:
                ev = await asyncio.wait_for(q.get(), timeout=25)
                await ws.send_json(ev)
            except asyncio.TimeoutError:
                await ws.send_json({"type": "ping", "ts": time.time()})
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        hub.unsubscribe(q)


# ----------------------------------------------------------------- terminals
class PtyProcess:
    """A local process (moshell) on a pseudo terminal."""

    def __init__(self, argv: list[str], env: dict, cwd: str, cols: int, rows: int):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:  # child
            try:
                os.chdir(cwd)
                os.execvpe(argv[0], argv, env)
            finally:
                os._exit(127)
        self.resize(cols, rows)
        fl = fcntl.fcntl(self.fd, fcntl.F_GETFL)
        fcntl.fcntl(self.fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)

    def resize(self, cols: int, rows: int) -> None:
        try:
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        except OSError:
            pass

    def write(self, data: bytes) -> None:
        os.write(self.fd, data)

    def alive(self) -> bool:
        try:
            pid, _ = os.waitpid(self.pid, os.WNOHANG)
            return pid == 0
        except ChildProcessError:
            return False

    def close(self) -> None:
        try:
            os.killpg(os.getpgid(self.pid), signal.SIGTERM)
        except Exception:
            try:
                os.kill(self.pid, signal.SIGTERM)
            except Exception:
                pass
        try:
            os.close(self.fd)
        except OSError:
            pass
        try:
            os.waitpid(self.pid, os.WNOHANG)
        except ChildProcessError:
            pass


@router.websocket("/ws/term/{kind}")
async def ws_term(ws: WebSocket, kind: str):
    ctx = ws_device(ws)
    if not ctx:
        await ws.close(code=4401)
        return
    st, user = ctx
    await ws.accept()
    n = st.node.settings.node
    cols = int(ws.query_params.get("cols", 160))
    rows = int(ws.query_params.get("rows", 45))
    loop = asyncio.get_running_loop()
    out_q: asyncio.Queue = asyncio.Queue()
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    db.journal_add("cli", f"opened {kind} terminal", user=user, ok=True)

    proc = None
    bridge = None
    stop = threading.Event()
    try:
        if kind == "moshell":
            path = st.node.settings.moshell_path
            if not os.path.exists(path):
                await ws.send_text(f"\r\n\x1b[31mmoshell not found at {path}.\x1b[0m\r\n"
                                   "Mount your moshell installation into the container at /opt/moshell.\r\n")
                await ws.close()
                return
            env = st.moshell_env()
            proc = PtyProcess([path, "-v", st.moshell_uv(), n.host], env, env["HOME"], cols, rows)

            def on_readable():
                try:
                    data = os.read(proc.fd, 65536)
                except BlockingIOError:
                    return
                except OSError:
                    data = b""
                if not data:
                    loop.remove_reader(proc.fd)
                    out_q.put_nowait(None)
                    return
                out_q.put_nowait(data)

            loop.add_reader(proc.fd, on_readable)
        elif kind in ("ecli", "coli", "netconf"):
            port = {"ecli": n.cli_port, "coli": n.coli_port, "netconf": n.netconf_port}[kind]
            await ws.send_text(f"\x1b[2mconnecting to {kind.upper()} on {n.host}:{port} ...\x1b[0m\r\n")
            bridge = await loop.run_in_executor(
                None, lambda: ShellBridge(n.host, port, n.username, n.password, cols, rows,
                                          subsystem="netconf" if kind == "netconf" else None))

            def reader():
                while not stop.is_set():
                    data = bridge.read()
                    if data:
                        loop.call_soon_threadsafe(out_q.put_nowait, data)
                    elif bridge.closed:
                        loop.call_soon_threadsafe(out_q.put_nowait, None)
                        return
                    else:
                        time.sleep(0.02)

            threading.Thread(target=reader, daemon=True).start()
        else:
            await ws.send_text("unknown terminal type\r\n")
            await ws.close()
            return

        async def pump_out():
            while True:
                data = await out_q.get()
                if data is None:
                    await ws.send_text("\r\n\x1b[2m[session closed]\x1b[0m\r\n")
                    await ws.close()
                    return
                text = decoder.decode(data)
                if text:
                    await ws.send_text(text)

        async def pump_in():
            while True:
                msg = await ws.receive_text()
                try:
                    m = json.loads(msg)
                except ValueError:
                    m = {"type": "input", "data": msg}
                if m.get("type") == "input":
                    b = m.get("data", "").encode()
                    if proc:
                        proc.write(b)
                    elif bridge:
                        await loop.run_in_executor(None, bridge.write, b)
                elif m.get("type") == "resize":
                    c, r = int(m.get("cols", 160)), int(m.get("rows", 45))
                    if proc:
                        proc.resize(c, r)
                    elif bridge:
                        bridge.resize(c, r)

        t1 = asyncio.create_task(pump_out())
        t2 = asyncio.create_task(pump_in())
        done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
    except WebSocketDisconnect:
        pass
    except Exception as e:
        log.warning("terminal %s error: %s", kind, e)
        try:
            await ws.send_text(f"\r\n\x1b[31merror: {e}\x1b[0m\r\n")
            await ws.close()
        except Exception:
            pass
    finally:
        stop.set()
        if proc:
            try:
                loop.remove_reader(proc.fd)
            except Exception:
                pass
            proc.close()
        if bridge:
            bridge.close()
