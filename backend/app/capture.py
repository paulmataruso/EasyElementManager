"""Packet capture — run the node's transport packet printer, keep the result on the SFTP
server, decode each packet into a Wireshark-style layer tree, and synthesize a .pcap.

RadioNode captures IP packets with the COLI command ``/tn/ip-dump`` (transport troubleshooting).
It prints a tcpdump-style *text* description of each packet on a chosen interface LDN — it has
NO binary-pcap output and NO self-stop, and it accepts only -f/-l (confirmed: -X/-x/-e/-v/-w/-c/-s
are all rejected). So we stream it for a chosen number of seconds (ssh.ColiRunner.capture), then
Ctrl-C it, and parse the text.

Because the node never gives raw wire bytes, the .pcap we offer is *reconstructed* from the
decoded fields: valid Ethernet/IP/TCP/UDP/SCTP/ARP/ICMP headers (so Wireshark opens it and shows
the real 5-tuple, protocol and sizes) but with no payload. The same synthesized frame drives the
in-app hex pane, so the hex and the decode tree always agree. This is stated in the UI.

ip-dump usage (BBU5216):  ip-dump [-f filter[,filter]...] -l <FULL MO LDN of InterfaceIPv4/IPv6>
  filters: IPv4 arp,icmp,igmp,dhcp,dns,ike,oam,ospf,abis,l2tp,ntp,ptp,sctp,tcp
           IPv6 icmpv6,dns,oamv6,ptp,sctp,tcp

The raw capture text is written to the device's SFTP transfer store (…/<device>/captures/).
"""
from __future__ import annotations

import re
import socket
import struct
import time
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, Response

from . import diag
from .devices import device_ctx
from .api import current_user

router = APIRouter(prefix="/api/capture", dependencies=[Depends(device_ctx)])

FILTERS_V4 = ["arp", "icmp", "igmp", "dhcp", "dns", "ike", "oam", "ospf", "abis", "l2tp", "ntp", "ptp", "sctp", "tcp"]
FILTERS_V6 = ["icmpv6", "dns", "oamv6", "ptp", "sctp", "tcp"]
ALL_FILTERS = set(FILTERS_V4) | set(FILTERS_V6)
MAX_SECONDS = 120
CAP_SUB = "captures"

IP_PROTO = {"TCP": 6, "UDP": 17, "SCTP": 132, "ICMP": 1, "ICMPv6": 58, "OSPF": 89, "IGMP": 2}


def _simple(dn: str) -> str:
    return dn.rsplit(",", 1)[-1].split("=", 1)[0]


def _read(node, dn: str) -> dict:
    try:
        m = node.get_mo(dn, children=False)
        return diag.attr_of(m) if m else {}
    except Exception:
        return {}


def _find(mos: dict, cls: str) -> list[str]:
    return sorted(d for d in mos if _simple(d) == cls)


# ------------------------------------------------------------------ capturable interfaces
def interfaces(rt) -> dict:
    node = rt.node
    node.require()
    with node.index.lock:
        mos = dict(node.index.mos)
    out = []
    for fam, addr_cls, ver in (("InterfaceIPv4", "AddressIPv4", 4), ("InterfaceIPv6", "AddressIPv6", 6)):
        for idn in _find(mos, fam):
            a = _read(node, idn)
            addrs = [(_read(node, d).get("address")) for d in _find(mos, addr_cls) if d.startswith(idn + ",")]
            router = idn.split(",InterfaceIP", 1)[0]
            out.append({
                "ldn": idn, "name": idn.replace("ManagedElement=1,", ""), "family": f"IPv{ver}",
                "router": _simple(router) + "=" + router.rsplit("=", 1)[-1] if "Router=" in router else router,
                "addresses": [x for x in addrs if x], "operationalState": a.get("operationalState"),
            })
    return {"interfaces": out, "filtersV4": FILTERS_V4, "filtersV6": FILTERS_V6, "maxSeconds": MAX_SECONDS}


# ------------------------------------------------------------------ parse ip-dump (tcpdump) text
_TIME = re.compile(r"^\s*(\d{1,2}:\d{2}:\d{2}(?:\.\d+)?)\b")
_MAC = re.compile(r"\b([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})\s*>\s*([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})")
_ETH = re.compile(r"ethertype\s+(\S+)\s+\(0x[0-9a-fA-F]+\),\s*length\s+(\d+)")
_L3 = re.compile(r"length\s+\d+:\s+([0-9a-fA-F:.]+?)(?:\.(\d{1,5}))?\s*>\s*([0-9a-fA-F:.]+?)(?:\.(\d{1,5}))?:\s*(.*)$")
_TCPFLAGS = re.compile(r"Flags\s+\[([^\]]*)\]")
_SEQ = re.compile(r"\bseq\s+(\d+)(?::(\d+))?")
_ACK = re.compile(r"\back\s+(\d+)")
_WIN = re.compile(r"\bwin\s+(\d+)")
_PAYLEN = re.compile(r"length\s+(\d+)\s*$")
_SCTP_CHUNKS = re.compile(r"\[(DATA|SACK|INIT|INIT ACK|COOKIE ECHO|COOKIE-ECHO|COOKIE ACK|HEARTBEAT|HEARTBEAT ACK|ABORT|SHUTDOWN|SHUTDOWN ACK|SHUTDOWN COMPLETE|ERROR)\]", re.I)
_SCTP_KV = re.compile(r"\[(cum ack|a_rwnd|#gap acks|#dup tsns|TSN|SID|SSEQ|PPID)\s+(\d+)\]", re.I)
_ARP = re.compile(r"(Request|Reply)\s+who-has\s+(\S+?)(?:\s+\((\S+?)\))?\s+tell\s+(\S+)|(Reply)\s+(\S+)\s+is-at\s+(\S+)", re.I)

FLAG_NAMES = {"S": "SYN", ".": "ACK", "P": "PSH", "F": "FIN", "R": "RST", "U": "URG", "W": "CWR", "E": "ECE"}


def _detect_proto(line: str, info: str) -> str | None:
    l, i = line.lower(), info.lower()
    if "ethertype arp" in l or "request who-has" in l or "is-at" in l or i.startswith("arp"):
        return "ARP"
    if "sctp" in i:
        return "SCTP"
    if i.startswith("flags [") or " seq " in i or (" ack " in i and " win " in i) or "tcp" in i:
        return "TCP"
    if i.startswith("udp") or ", udp" in l or " udp," in i:
        return "UDP"
    if "icmp6" in i or "icmpv6" in i:
        return "ICMPv6"
    if "icmp" in i:
        return "ICMP"
    for key, name in (("ospf", "OSPF"), ("isakmp", "IKE"), ("ike", "IKE"), ("ntp", "NTP"),
                      ("domain", "DNS"), ("dns", "DNS"), ("ptp", "PTP"), ("bootp", "DHCP"),
                      ("dhcp", "DHCP"), ("igmp", "IGMP"), ("l2tp", "L2TP"), ("gtp", "GTP")):
        if key in i:
            return name
    return None


def _parse_line(line: str) -> dict | None:
    s = line.strip()
    if not s or s.lower().startswith(("usage:", "error:", "no such", "ip-dump", "#")):
        return None
    tm = _TIME.search(s)
    mac = _MAC.search(s)
    eth = _ETH.search(s)
    l3 = _L3.search(s)
    src = dst = sport = dport = info = None
    if l3:
        src, sport, dst, dport, info = l3.group(1), l3.group(2), l3.group(3), l3.group(4), l3.group(5)
    info = info or (s.split(": ", 2)[-1] if ": " in s else "")
    proto = _detect_proto(s, info or "")
    if proto is None and src is None and tm is None:
        return None
    flags = _TCPFLAGS.search(s)
    return {
        "time": tm.group(1) if tm else None, "protocol": proto, "src": src, "dst": dst,
        "sport": int(sport) if sport else None, "dport": int(dport) if dport else None,
        "ethertype": eth.group(1) if eth else None,
        "length": int(eth.group(2)) if eth else None,
        "l2src": mac.group(1) if mac else None, "l2dst": mac.group(2) if mac else None,
        "flags": flags.group(1) if flags else None, "info": (info or "").strip(), "raw": s,
    }


def parse_ipdump(raw: str) -> list[dict]:
    out, n = [], 0
    for line in raw.splitlines():
        p = _parse_line(line)
        if p:
            n += 1
            p["n"] = n
            out.append(p)
    return out


# ------------------------------------------------------------------ frame synthesis (pcap + hex + tree)
def _mac_bytes(m: str | None) -> bytes:
    if not m:
        return b"\x00" * 6
    try:
        return bytes(int(x, 16) for x in m.split(":"))
    except Exception:
        return b"\x00" * 6


def _ip4(a: str | None) -> bytes:
    try:
        return socket.inet_aton(a) if a else b"\x00\x00\x00\x00"
    except Exception:
        return b"\x00\x00\x00\x00"


def _ip6(a: str | None) -> bytes:
    try:
        return socket.inet_pton(socket.AF_INET6, a) if a else b"\x00" * 16
    except Exception:
        return b"\x00" * 16


def _flag_byte(flags: str | None) -> int:
    if not flags:
        return 0
    bits = {"F": 0x01, "S": 0x02, "R": 0x04, "P": 0x08, ".": 0x10, "U": 0x20, "E": 0x40, "W": 0x80}
    return sum(bits.get(c, 0) for c in flags)


def _cksum(data: bytes) -> int:
    if len(data) % 2:
        data += b"\x00"
    s = sum(struct.unpack("!%dH" % (len(data) // 2), data))
    s = (s >> 16) + (s & 0xFFFF)
    s += s >> 16
    return (~s) & 0xFFFF


def build_frame(p: dict) -> tuple[bytes, list[dict]]:
    """Synthesize an Ethernet frame (headers only) from a parsed packet and return
    (bytes, layers) where layers is a Wireshark-style tree with byte offsets for highlighting."""
    buf = bytearray()
    layers: list[dict] = []

    def layer(name: str) -> dict:
        lay = {"name": name, "fields": []}
        layers.append(lay)
        return lay

    def add(lay: dict, name: str, value, data: bytes):
        off = len(buf)
        buf.extend(data)
        lay["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})

    proto = p.get("protocol")
    et = {"IPv4": 0x0800, "IPv6": 0x86DD, "ARP": 0x0806}.get(p.get("ethertype") or "", 0x0800)
    if proto == "ARP":
        et = 0x0806
    elif p.get("dst") and ":" in (p.get("dst") or "") and et == 0x0800:
        et = 0x86DD

    eth = layer("Ethernet II")
    add(eth, "Destination", p.get("l2dst") or "—", _mac_bytes(p.get("l2dst")))
    add(eth, "Source", p.get("l2src") or "—", _mac_bytes(p.get("l2src")))
    add(eth, "Type", f"{p.get('ethertype') or ('ARP' if et==0x0806 else 'IPv4')} (0x{et:04x})", struct.pack("!H", et))

    ipproto = IP_PROTO.get(proto or "", 0)
    l4 = bytearray()
    l4layer: dict | None = None

    def build_l4(base_off: int):
        nonlocal l4layer
        if proto in ("TCP",):
            lay = {"name": "Transmission Control Protocol", "fields": []}
            off = base_off
            def a(name, value, data):
                nonlocal off
                lay["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})
                off += len(data); l4.extend(data)
            a("Source Port", p.get("sport"), struct.pack("!H", p.get("sport") or 0))
            a("Destination Port", p.get("dport"), struct.pack("!H", p.get("dport") or 0))
            a("Sequence Number", p.get("seq") or 0, struct.pack("!I", (p.get("seq") or 0) & 0xFFFFFFFF))
            a("Acknowledgment Number", p.get("ack") or 0, struct.pack("!I", (p.get("ack") or 0) & 0xFFFFFFFF))
            a("Data Offset", "5 (20 bytes)", struct.pack("!B", 5 << 4))
            fl = _flag_byte(p.get("flags"))
            names = [FLAG_NAMES[c] for c in (p.get("flags") or "") if c in FLAG_NAMES]
            a("Flags", (", ".join(names) + f" (0x{fl:02x})") if names else f"0x{fl:02x}", struct.pack("!B", fl))
            a("Window", p.get("win") or 0, struct.pack("!H", (p.get("win") or 0) & 0xFFFF))
            a("Checksum", "0x0000 (reconstructed)", struct.pack("!H", 0))
            a("Urgent Pointer", 0, struct.pack("!H", 0))
            return lay
        if proto == "UDP":
            lay = {"name": "User Datagram Protocol", "fields": []}
            off = base_off
            def a(name, value, data):
                nonlocal off
                lay["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})
                off += len(data); l4.extend(data)
            a("Source Port", p.get("sport"), struct.pack("!H", p.get("sport") or 0))
            a("Destination Port", p.get("dport"), struct.pack("!H", p.get("dport") or 0))
            a("Length", 8, struct.pack("!H", 8))
            a("Checksum", "0x0000 (reconstructed)", struct.pack("!H", 0))
            return lay
        if proto == "SCTP":
            lay = {"name": "Stream Control Transmission Protocol", "fields": []}
            off = base_off
            def a(name, value, data):
                nonlocal off
                lay["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})
                off += len(data); l4.extend(data)
            a("Source Port", p.get("sport"), struct.pack("!H", p.get("sport") or 0))
            a("Destination Port", p.get("dport"), struct.pack("!H", p.get("dport") or 0))
            a("Verification Tag", "0x00000000", struct.pack("!I", 0))
            a("Checksum", "0x0000 (reconstructed)", struct.pack("!I", 0))
            if p.get("chunks"):
                lay["fields"].append({"name": "Chunks", "value": ", ".join(p["chunks"]), "offset": off, "length": 0})
            return lay
        if proto in ("ICMP", "ICMPv6"):
            lay = {"name": "ICMPv6" if proto == "ICMPv6" else "ICMP", "fields": []}
            off = base_off
            def a(name, value, data):
                nonlocal off
                lay["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})
                off += len(data); l4.extend(data)
            a("Type/Info", p.get("info") or "", struct.pack("!BBHI", 0, 0, 0, 0)[:4])
            return lay
        return None

    if et == 0x0800:
        ip = layer("Internet Protocol Version 4")
        l4layer = build_l4(14 + 20)
        total = 20 + len(l4)
        hdr = bytearray()
        def ipa(name, value, data):
            off = 14 + len(hdr)
            hdr.extend(data)
            ip["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})
        ipa("Version/IHL", "4 / 5", struct.pack("!B", 0x45))
        ipa("DSCP/ECN", 0, struct.pack("!B", 0))
        ipa("Total Length", total, struct.pack("!H", total))
        ipa("Identification", 0, struct.pack("!H", 0))
        ipa("Flags/Fragment", 0, struct.pack("!H", 0))
        ipa("Time to Live", 64, struct.pack("!B", 64))
        ipa("Protocol", f"{proto or '?'} ({ipproto})", struct.pack("!B", ipproto))
        chk_off = 14 + len(hdr)
        ipa("Header Checksum", "(computed)", struct.pack("!H", 0))
        ipa("Source", p.get("src") or "0.0.0.0", _ip4(p.get("src")))
        ipa("Destination", p.get("dst") or "0.0.0.0", _ip4(p.get("dst")))
        hdrb = bytes(hdr)
        ck = _cksum(hdrb)
        hdrb = hdrb[:10] + struct.pack("!H", ck) + hdrb[12:]
        for f in ip["fields"]:
            if f["name"] == "Header Checksum":
                f["value"] = f"0x{ck:04x}"
        buf.extend(hdrb)
        buf.extend(l4)
    elif et == 0x86DD:
        ip = layer("Internet Protocol Version 6")
        l4layer = build_l4(14 + 40)
        def ip6a(name, value, data):
            off = len(buf)
            buf.extend(data)
            ip["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})
        ip6a("Version/Class/Flow", "6", struct.pack("!I", 6 << 28))
        ip6a("Payload Length", len(l4), struct.pack("!H", len(l4)))
        ip6a("Next Header", f"{proto or '?'} ({ipproto})", struct.pack("!B", ipproto))
        ip6a("Hop Limit", 64, struct.pack("!B", 64))
        ip6a("Source", p.get("src") or "::", _ip6(p.get("src")))
        ip6a("Destination", p.get("dst") or "::", _ip6(p.get("dst")))
        buf.extend(l4)
    elif et == 0x0806:
        arp = layer("Address Resolution Protocol")
        oper = 2 if (p.get("info") or "").lower().startswith("reply") or "is-at" in (p.get("raw") or "").lower() else 1
        def arpa(name, value, data):
            off = len(buf)
            buf.extend(data)
            arp["fields"].append({"name": name, "value": str(value), "offset": off, "length": len(data)})
        arpa("Hardware Type", "Ethernet (1)", struct.pack("!H", 1))
        arpa("Protocol Type", "IPv4 (0x0800)", struct.pack("!H", 0x0800))
        arpa("HW/Proto size", "6 / 4", struct.pack("!BB", 6, 4))
        arpa("Opcode", "reply (2)" if oper == 2 else "request (1)", struct.pack("!H", oper))
        arpa("Sender MAC", p.get("l2src") or "—", _mac_bytes(p.get("l2src")))
        arpa("Sender IP", p.get("src") or "0.0.0.0", _ip4(p.get("src")))
        arpa("Target MAC", p.get("l2dst") or "—", _mac_bytes(p.get("l2dst")))
        arpa("Target IP", p.get("dst") or "0.0.0.0", _ip4(p.get("dst")))

    if l4layer and l4layer["fields"]:
        layers.append(l4layer)
    return bytes(buf), layers


def _hexdump(data: bytes) -> list[dict]:
    rows = []
    for i in range(0, len(data), 16):
        chunk = data[i:i + 16]
        hexs = " ".join(f"{b:02x}" for b in chunk)
        asc = "".join(chr(b) if 32 <= b < 127 else "." for b in chunk)
        rows.append({"offset": i, "hex": hexs, "ascii": asc})
    return rows


def _enrich(p: dict) -> dict:
    """Deep per-protocol fields from the raw tcpdump line (TCP seq/ack/win, SCTP chunks …)."""
    raw = p.get("raw") or ""
    if p.get("protocol") == "TCP":
        m = _SEQ.search(raw); p["seq"] = int(m.group(1)) if m else None
        m = _ACK.search(raw); p["ack"] = int(m.group(1)) if m else None
        m = _WIN.search(raw); p["win"] = int(m.group(1)) if m else None
    if p.get("protocol") == "SCTP":
        p["chunks"] = [c.upper() for c in _SCTP_CHUNKS.findall(raw)]
        p["sctpKv"] = {k.strip(): int(v) for k, v in _SCTP_KV.findall(raw)}
    m = _PAYLEN.search(raw)
    p["payloadLength"] = int(m.group(1)) if m else None
    return p


def decode_packet(raw_line: str, n: int) -> dict:
    p = _parse_line(raw_line) or {"raw": raw_line, "protocol": None}
    p["n"] = n
    _enrich(p)
    frame, layers = build_frame(p)
    # a Frame pseudo-layer at the top, like Wireshark
    frame_layer = {"name": "Frame", "fields": [
        {"name": "Packet number", "value": str(n), "offset": -1, "length": 0},
        {"name": "Arrival time", "value": p.get("time") or "—", "offset": -1, "length": 0},
        {"name": "Frame length (wire)", "value": f"{p.get('length')} bytes" if p.get("length") else "—", "offset": -1, "length": 0},
        {"name": "Protocols", "value": " / ".join(l["name"] for l in layers) or "—", "offset": -1, "length": 0},
    ]}
    return {
        "n": n, "summary": {k: p.get(k) for k in ("time", "protocol", "src", "dst", "sport", "dport", "length", "flags", "info")},
        "layers": [frame_layer] + layers, "hex": _hexdump(frame),
        "note": "Headers reconstructed from the node's text capture — no payload bytes are available from ip-dump.",
    }


# ------------------------------------------------------------------ pcap synthesis
def _epoch_for(day: str, t: str | None, idx: int) -> tuple[int, int]:
    """(sec, usec) for a pcap record. day = YYYYMMDD from the capture filename."""
    try:
        base = time.mktime(time.strptime(day, "%Y%m%d"))
    except Exception:
        base = time.time()
    if t:
        try:
            hms, _, frac = t.partition(".")
            h, m, s = (int(x) for x in hms.split(":"))
            usec = int((frac + "000000")[:6]) if frac else 0
            return int(base + h * 3600 + m * 60 + s), usec
        except Exception:
            pass
    return int(base) + idx, 0


def build_pcap(packets: list[dict], day: str) -> bytes:
    out = bytearray()
    out += struct.pack("!IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1)  # global header, Ethernet
    for i, p in enumerate(packets):
        _enrich(p)
        frame, _ = build_frame(p)
        sec, usec = _epoch_for(day, p.get("time"), i)
        orig = p.get("length") or len(frame)
        out += struct.pack("!IIII", sec, usec, len(frame), max(orig, len(frame)))
        out += frame
    return bytes(out)


# ------------------------------------------------------------------ run / store
def _safe_name(name: str) -> str:
    if not name or "/" in name or "\\" in name or ".." in name:
        raise HTTPException(400, "bad capture name")
    return name


def _day_of(name: str) -> str:
    m = re.search(r"cap_(\d{8})-", name)
    return m.group(1) if m else time.strftime("%Y%m%d")


def run_capture(rt, body: dict, user: str) -> dict:
    node = rt.node
    node.require()
    ldn = (body.get("ldn") or "").strip()
    filters = [f.strip().lower() for f in (body.get("filters") or []) if f.strip()]
    try:
        seconds = max(3, min(int(body.get("seconds", 15)), MAX_SECONDS))
    except Exception:
        seconds = 15
    if not ldn:
        raise HTTPException(400, "pick an interface to capture on")
    if _simple(ldn) not in ("InterfaceIPv4", "InterfaceIPv6"):
        raise HTTPException(400, "capture interface must be an InterfaceIPv4 or InterfaceIPv6")
    if not ldn.startswith("ManagedElement=1,"):
        ldn = "ManagedElement=1," + ldn
    with node.index.lock:
        known = ldn in node.index.mos
    if not known:
        raise HTTPException(404, f"{ldn} not found on this node")
    bad = [f for f in filters if f not in ALL_FILTERS]
    if bad:
        raise HTTPException(400, f"unknown filter(s): {', '.join(bad)}")

    cmd = "/tn/ip-dump " + (f"-f {','.join(filters)} " if filters else "") + f"-l {ldn}"
    t0 = time.time()
    raw = rt.coli().capture(cmd, seconds)
    elapsed = round(time.time() - t0, 1)
    packets = parse_ipdump(raw)
    stats: dict[str, int] = {}
    for p in packets:
        stats[p["protocol"] or "OTHER"] = stats.get(p["protocol"] or "OTHER", 0) + 1

    stamp = time.strftime("%Y%m%d-%H%M%S")
    iface = ldn.rsplit("=", 1)[-1].replace("/", "_")
    name = f"cap_{stamp}_{iface}.txt"
    cap_dir = Path(rt.troot) / CAP_SUB
    cap_dir.mkdir(parents=True, exist_ok=True)
    header = (f"# EasyElementManager packet capture\n# node={rt.id} interface={ldn}\n"
              f"# filters={','.join(filters) or 'all'} seconds={seconds} captured={stamp}\n"
              f"# command: {cmd}\n# packets={len(packets)}\n\n")
    (cap_dir / name).write_text(header + (raw or "(no packets captured in the window)\n"), encoding="utf-8")
    try:
        from . import db
        db.journal_add("cli", f"packet capture {iface} ({len(packets)} pkts)", user=user,
                       request={"cmd": cmd, "seconds": seconds}, result=f"saved {name}", ok=True)
    except Exception:
        pass
    return {"ok": True, "command": cmd, "ldn": ldn, "seconds": seconds, "elapsed": elapsed,
            "packetCount": len(packets), "packets": packets, "stats": stats, "raw": raw, "file": name,
            "note": None if packets else "No packets matched in the capture window — try a longer window, "
                                         "fewer filters, or a busier interface."}


def saved_list(rt) -> list[dict]:
    cap_dir = Path(rt.troot) / CAP_SUB
    if not cap_dir.exists():
        return []
    out = []
    for f in sorted(cap_dir.glob("cap_*.txt"), key=lambda p: p.stat().st_mtime, reverse=True):
        st = f.stat()
        out.append({"name": f.name, "size": st.st_size, "modified": st.st_mtime})
    return out


def _load(rt, name: str) -> str:
    p = Path(rt.troot) / CAP_SUB / _safe_name(name)
    if not p.exists():
        raise HTTPException(404, "capture not found")
    return p.read_text(encoding="utf-8", errors="replace")


# ------------------------------------------------------------------ endpoints
@router.get("")
def ep_overview(request: Request) -> dict:
    rt = request.state.rt
    return {**interfaces(rt), "saved": saved_list(rt)}


@router.post("/run")
def ep_run(request: Request, body: dict, user: str = Depends(current_user)) -> dict:
    return run_capture(request.state.rt, body or {}, user)


@router.get("/saved")
def ep_saved(request: Request) -> dict:
    return {"saved": saved_list(request.state.rt)}


@router.get("/file")
def ep_file(request: Request, name: str, format: str = "json", download: bool = False):
    rt = request.state.rt
    name = _safe_name(name)
    text = _load(rt, name)
    if format == "txt":
        if download:
            return FileResponse(str(Path(rt.troot) / CAP_SUB / name), media_type="text/plain", filename=name)
        return {"name": name, "text": text, "packets": parse_ipdump(text)}
    if format == "pcap":
        data = build_pcap(parse_ipdump(text), _day_of(name))
        fn = name.rsplit(".", 1)[0] + ".pcap"
        return Response(content=data, media_type="application/vnd.tcpdump.pcap",
                        headers={"Content-Disposition": f'attachment; filename="{fn}"'})
    return {"name": name, "text": text, "packets": parse_ipdump(text)}


@router.get("/packet")
def ep_packet(request: Request, name: str, n: int):
    rt = request.state.rt
    text = _load(rt, _safe_name(name))
    lines = [p["raw"] for p in parse_ipdump(text)]
    if n < 1 or n > len(lines):
        raise HTTPException(404, "packet out of range")
    return decode_packet(lines[n - 1], n)


@router.delete("/file")
def ep_delete(request: Request, name: str, user: str = Depends(current_user)) -> dict:
    p = Path(request.state.rt.troot) / CAP_SUB / _safe_name(name)
    if p.exists():
        p.unlink()
    return {"ok": True}
