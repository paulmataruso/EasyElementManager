"""SSH based services of the node.

* ColiRunner   - run a COLI (RCS troubleshooting shell, port 4192) command and capture output
* ShellBridge  - interactive SSH channel (COLI / ECLI) bridged to a websocket terminal
* NodeSftp     - SFTP client for the node file system (port 2024: /rop, /pm_data*)
"""
from __future__ import annotations

import logging
import re
import socket
import stat
import threading
import time

import paramiko

log = logging.getLogger("ssh")

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r")
COLI_PROMPT = re.compile(r"coli \[[^\]]*\]-> ?$")
ECLI_PROMPT = re.compile(r"(^|\n)[^\n]*>\s?$")


def _client(host: str, port: int, user: str, password: str, timeout: float = 20) -> paramiko.SSHClient:
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(host, port=port, username=user, password=password, timeout=timeout, banner_timeout=timeout,
              auth_timeout=timeout, look_for_keys=False, allow_agent=False)
    t = c.get_transport()
    if t is not None:
        t.set_keepalive(30)
    return c


def _kbd_interactive(transport: paramiko.Transport, user: str, password: str) -> None:
    def handler(title, instructions, prompts):
        return [password for _ in prompts]
    transport.auth_interactive(user, handler)


class ColiRunner:
    """Keeps one COLI shell open and runs commands sequentially."""

    def __init__(self, host: str, port: int, user: str, password: str):
        self.host, self.port, self.user, self.password = host, port, user, password
        self.client: paramiko.SSHClient | None = None
        self.chan = None
        self.lock = threading.Lock()
        self.banner = ""

    def _open(self) -> None:
        self.close()
        self.client = _client(self.host, self.port, self.user, self.password)
        self.chan = self.client.invoke_shell(term="dumb", width=250, height=1000)
        self.chan.settimeout(0.1)
        self.banner = self._read_until_prompt(30)

    def close(self) -> None:
        try:
            if self.chan is not None:
                self.chan.close()
            if self.client is not None:
                self.client.close()
        except Exception:
            pass
        self.chan = None
        self.client = None

    def _read_until_prompt(self, timeout: float, settle: float = 0.4) -> str:
        """Read until the buffer ends with a COLI prompt and nothing more arrives for `settle` s."""
        buf = ""
        t0 = time.time()
        prompt_at = None
        while time.time() - t0 < timeout:
            try:
                data = self.chan.recv(65536)
                if not data:
                    raise ConnectionError("COLI channel closed")
                buf += data.decode("utf-8", "replace")
                prompt_at = None
            except socket.timeout:
                pass
            clean = ANSI.sub("", buf)
            tail = clean.rstrip(" ")
            if tail.endswith("->") and COLI_PROMPT.search(tail + " "):
                if prompt_at is None:
                    prompt_at = time.time()
                elif time.time() - prompt_at >= settle:
                    return clean
        raise TimeoutError("timeout waiting for COLI prompt; partial output:\n" + ANSI.sub("", buf)[-4000:])

    def _drain(self) -> None:
        self.chan.settimeout(0.15)
        try:
            while True:
                if not self.chan.recv(65536):
                    break
        except socket.timeout:
            pass
        finally:
            self.chan.settimeout(0.1)

    def run(self, command: str, timeout: float = 120) -> str:
        command = command.strip()
        if not command or "\n" in command:
            raise ValueError("one single-line command expected")
        with self.lock:
            for attempt in range(2):
                try:
                    if self.chan is None or self.chan.closed:
                        self._open()
                    self._drain()
                    self.chan.send(command + "\n")
                    out = self._read_until_prompt(timeout)
                    head = out.lstrip("\n")
                    body = head[len(command):] if head.startswith(command) else out
                    lines = body.split("\n")
                    while lines and (not lines[-1].strip() or COLI_PROMPT.search(lines[-1].strip() + " ")):
                        lines.pop()
                    while lines and not lines[0].strip():
                        lines.pop(0)
                    return "\n".join(lines)
                except TimeoutError:
                    # interrupt the command so the shell stays usable
                    try:
                        self.chan.send("\x03")
                        self._read_until_prompt(10)
                    except Exception:
                        self.close()
                    raise
                except Exception:
                    self.close()
                    if attempt:
                        raise
        return ""

    def capture(self, command: str, duration: float) -> str:
        """Run a streaming command (e.g. ip-dump) for `duration` seconds, then stop it with
        Ctrl-C and return everything it printed. Unlike run(), it never waits for a prompt that
        a continuous command would never show, and it always returns what was captured."""
        command = command.strip()
        if not command or "\n" in command:
            raise ValueError("one single-line command expected")
        duration = max(1.0, min(float(duration), 300.0))
        with self.lock:
            if self.chan is None or self.chan.closed:
                self._open()
            self._drain()
            self.chan.send(command + "\n")
            buf = ""
            t0 = time.time()
            self.chan.settimeout(0.3)
            while time.time() - t0 < duration:
                try:
                    data = self.chan.recv(65536)
                    if not data:
                        break
                    buf += data.decode("utf-8", "replace")
                except socket.timeout:
                    pass
            # stop the stream and settle the shell — best-effort, never lose what we captured
            try:
                self.chan.send("\x03")
                buf += self._read_until_prompt(8)
            except Exception:
                self.close()
            clean = ANSI.sub("", buf)
            head = clean.lstrip("\n")
            body = head[len(command):] if head.startswith(command) else clean
            lines = body.split("\n")
            while lines and (not lines[-1].strip() or COLI_PROMPT.search(lines[-1].strip() + " ")
                             or lines[-1].strip() in ("^C", "\x03")):
                lines.pop()
            while lines and not lines[0].strip():
                lines.pop(0)
            return "\n".join(lines)


class ShellBridge:
    """An interactive SSH shell for a websocket terminal."""

    def __init__(self, host: str, port: int, user: str, password: str, cols: int = 160, rows: int = 45,
                 subsystem: str | None = None):
        self.client = _client(host, port, user, password)
        if subsystem:
            self.chan = self.client.get_transport().open_session()
            self.chan.get_pty(term="xterm-256color", width=cols, height=rows)
            self.chan.invoke_subsystem(subsystem)
        else:
            self.chan = self.client.invoke_shell(term="xterm-256color", width=cols, height=rows)
        self.chan.settimeout(0.0)

    def read(self) -> bytes:
        try:
            return self.chan.recv(65536)
        except socket.timeout:
            return b""
        except Exception:
            return b""

    def write(self, data: bytes) -> None:
        self.chan.sendall(data)

    def resize(self, cols: int, rows: int) -> None:
        try:
            self.chan.resize_pty(width=cols, height=rows)
        except Exception:
            pass

    @property
    def closed(self) -> bool:
        return self.chan.closed or self.chan.exit_status_ready()

    def close(self) -> None:
        try:
            self.chan.close()
            self.client.close()
        except Exception:
            pass


class NodeSftp:
    def __init__(self, host: str, port: int, user: str, password: str):
        self.host, self.port, self.user, self.password = host, port, user, password
        self.lock = threading.Lock()
        self._t: paramiko.Transport | None = None
        self._sftp: paramiko.SFTPClient | None = None

    def _connect(self) -> paramiko.SFTPClient:
        if self._sftp is not None and self._t is not None and self._t.is_active():
            return self._sftp
        sock = socket.create_connection((self.host, self.port), timeout=20)
        t = paramiko.Transport(sock)
        t.banner_timeout = 20
        t.start_client(timeout=20)
        try:
            t.auth_password(self.user, self.password)
        except paramiko.BadAuthenticationType:
            _kbd_interactive(t, self.user, self.password)
        except paramiko.AuthenticationException:
            _kbd_interactive(t, self.user, self.password)
        t.set_keepalive(30)
        self._t = t
        self._sftp = paramiko.SFTPClient.from_transport(t)
        return self._sftp

    def close(self) -> None:
        try:
            if self._sftp:
                self._sftp.close()
            if self._t:
                self._t.close()
        except Exception:
            pass
        self._sftp = None
        self._t = None

    def _call(self, fn):
        with self.lock:
            for attempt in range(2):
                try:
                    return fn(self._connect())
                except (OSError, EOFError, paramiko.SSHException) as e:
                    if isinstance(e, FileNotFoundError) or isinstance(e, PermissionError):
                        raise
                    self.close()
                    if attempt:
                        raise

    def listdir(self, path: str) -> list[dict]:
        def fn(s):
            out = []
            for a in s.listdir_attr(path):
                out.append({
                    "name": a.filename,
                    "size": a.st_size,
                    "mtime": a.st_mtime,
                    "dir": stat.S_ISDIR(a.st_mode or 0),
                    "mode": stat.filemode(a.st_mode) if a.st_mode else None,
                })
            out.sort(key=lambda x: (not x["dir"], x["name"]))
            return out
        return self._call(fn)

    def get(self, path: str, local: str) -> None:
        self._call(lambda s: s.get(path, local))

    def open_read(self, path: str) -> bytes:
        def fn(s):
            with s.open(path, "rb") as f:
                f.prefetch()
                return f.read()
        return self._call(fn)

    def put(self, local: str, path: str) -> None:
        self._call(lambda s: s.put(local, path))

    def remove(self, path: str) -> None:
        self._call(lambda s: s.remove(path))

    def mkdir(self, path: str) -> None:
        self._call(lambda s: s.mkdir(path))
