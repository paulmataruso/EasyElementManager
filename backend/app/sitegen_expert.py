"""Expert additions to the site generator: settings added one block at a time.

A block does one job and writes every MO that job needs: an SNMP manager is the agent plus its targets, a GPS
sync source is the sync port, the time sync input, the radio clock and its reference. Each block has a field list
the page renders as a form (catalog), and a builder that turns its values into MO writes (build). The writes join
the plan: an MO the plan already writes gets the extra attributes on that same write (so attributes that can only
be set at creation work), other MOs go into an RPC named after the block, in the file for their area.

Two blocks are open-ended and typed by the node's model on the page: 'cells' writes the same attributes on every
LTE cell, 'mo' writes any attribute of any MO.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Callable, Iterator

from pydantic import BaseModel, Field

from . import sitegen_basic as sb
from . import sitegen_core as core
from . import sitegen_ran as sr

ENB = "ENodeBFunction=1"
SYSM = "SystemFunctions=1,SysM=1"
SYNC = "Transport=1,Synchronization=1"


class BlockIn(BaseModel):
    key: str                                   # the page's id for this instance
    type: str
    values: dict = Field(default_factory=dict)


@dataclass
class Ctx:
    basic: sb.SiteBasicIn
    eq: sr.EquipmentIn | None
    lte: sr.LteIn | None
    plan: list
    mom: Any
    codec: Any


# ================================================================================================ model helpers
def _q(mom, name: str) -> str | None:
    """The qualified class for a class name, if the model has it."""
    for q in mom.classes:
        if q.split(":", 1)[-1] == name:
            return q
    return None


def _enum(mom, cls: str, attr: str) -> list[str]:
    q = _q(mom, cls)
    t = ((mom.attr(q, attr) or {}).get("type") or {}) if q else {}
    out = []
    for m in (mom.enum_def(t) or {}).get("members") or []:
        n = m.get("name") if isinstance(m, dict) else str(m)
        if n:
            out.append(n)
    return out


def _default(mom, cls: str, attr: str):
    q = _q(mom, cls)
    return (((mom.attr(q, attr) or {}).get("type") or {}).get("default")) if q else None


def F(k: str, label: str, kind: str = "text", **kw) -> dict:
    """A form field: kind is text | ip | int | bool | enum | password | textarea | checklist | rows."""
    return {"k": k, "label": label, "kind": kind, **kw}


def _a(mos: dict, dn: str) -> dict:
    return (mos.get(dn) or {}).get("a") or {}


# ================================================================================================ catalog
def catalog(mom, mos: dict, node_name: str) -> list[dict]:
    """The blocks this model supports, with their forms. Every field carries help, and every block lists each MO it
    writes and what that MO is for. Defaults come from the model, or from the selected node where that is the more
    useful start (its ports, its sync standard)."""
    me = core.ME
    out: list[dict] = []

    def add(id: str, step: int, title: str, summary: str, fields: list, writes: list, needs: str | None = None,
            multi: bool = False, special: str | None = None, classes: tuple = ()):
        if any(_q(mom, c) is None for c in classes):
            return
        out.append({"id": id, "step": step, "title": title, "summary": summary, "fields": fields,
                    "writes": [{"mo": m, "what": w} for m, w in writes], "needs": needs, "multi": multi,
                    "special": special})

    # ---- step 1: node & access
    add("users", 1, "More maintenance users",
        "Extra local accounts for SSH, NETCONF and moshell, besides the first maintenance user. Local users can only "
        "be added while the node is being integrated, so add any you will need now.",
        [F("rows", "Users", "rows", default=[{}], help="One row per account.", cols=[
            F("name", "User name", req=True, help="The login name."),
            F("password", "Password", "password", req=True,
              help="Written in clear text in the files; the node stores it hashed.")])],
        [("SecM=1,UserManagement=1,UserIdentity=1,MaintenanceUser=<n>",
          "A local maintenance account; numbered from 2 (1 is the first user, set in Node & access).")],
        classes=("MaintenanceUser",))

    notify = _enum(mom, "SnmpTargetV2C", "transportMethod") or ["TRAP", "INFORM"]
    add("snmp", 1, "SNMP",
        "Turns on the node's SNMP agent and tells it which managers get its alarms as traps (or informs). Use v2c for "
        "a simple community string, v3 for users with authentication and encryption.",
        [F("agent_port", "Agent port", "int", default=int(_a(mos, f"{me},{SYSM},Snmp=1").get("port") or 161),
           min=1, max=65535, help="UDP port the agent answers SNMP requests on. 161 is the standard."),
         F("agent_host", "Agent listens on", "ip", default="0.0.0.0",
           help="The node address the agent listens on. 0.0.0.0 means every address."),
         F("v2c", "SNMPv2c managers", "rows", default=[], help="Managers that use a community string.", cols=[
             F("address", "Address", "ip", req=True, help="IP address or DNS name of the manager."),
             F("community", "Community", req=True, help="The shared community string (works like a password)."),
             F("port", "Port", "int", default=162, help="UDP port the manager receives traps on. 162 is the standard."),
             F("notify", "Send", "enum", options=notify, default=notify[0],
               help="TRAP: sent once. INFORM: the manager must acknowledge it, or the node sends it again."),
             F("writable", "Can write", "bool", default=False,
               help="Also allow this community to change values through SNMP. Usually off.")]),
         F("v3", "SNMPv3 managers", "rows", default=[], help="Managers that use a v3 user.", cols=[
             F("address", "Address", "ip", req=True, help="IP address or DNS name of the manager."),
             F("user", "User", req=True, help="The SNMPv3 user name, the same as on the manager."),
             F("level", "Security", "enum", options=_enum(mom, "SnmpTargetV3", "snmpSecurityLevel"),
               default=_default(mom, "SnmpTargetV3", "snmpSecurityLevel"),
               help="NO_AUTH_NO_PRIV: neither. AUTH_NO_PRIV: authenticated. AUTH_PRIV: authenticated and encrypted."),
             F("auth", "Auth", "enum", options=_enum(mom, "SnmpTargetV3", "authProtocol"),
               default=_default(mom, "SnmpTargetV3", "authProtocol"), help="The authentication hash."),
             F("auth_key", "Auth key", "password", req=True, help="The authentication passphrase."),
             F("priv", "Privacy", "enum", options=_enum(mom, "SnmpTargetV3", "privProtocol"),
               default=_default(mom, "SnmpTargetV3", "privProtocol"), help="The encryption cipher."),
             F("priv_key", "Privacy key", "password", req=True, help="The encryption passphrase."),
             F("port", "Port", "int", default=162, help="UDP port the manager receives traps on."),
             F("notify", "Send", "enum", options=notify, default=notify[0],
               help="TRAP: sent once. INFORM: acknowledged by the manager.")])],
        [("SysM=1,Snmp=1", "The SNMP agent: unlocked, with its port and listen address."),
         ("SysM=1,Snmp=1,SnmpTargetV2C=<n>", "One v2c manager: where traps go and the community they carry."),
         ("SysM=1,Snmp=1,SnmpTargetV3=<n>", "One v3 manager: where traps go and the user and keys they use.")],
        classes=("Snmp", "SnmpTargetV2C"))

    cli = _a(mos, f"{me},{SYSM},CliSsh=1").get("port") or 2023
    nc = _a(mos, f"{me},{SYSM},NetconfSsh=1").get("port") or 830
    add("access", 1, "Management access",
        "The ports the node's command line and NETCONF listen on, and how its OAM traffic is marked for QoS. "
        f"The defaults are {node_name}'s.",
        [F("cli_port", "CLI over SSH port", "int", default=int(cli), min=1, max=65535,
           help="SSH port of the command line (moshell and the COM CLI use it). 2023 is the usual one."),
         F("netconf_port", "NETCONF over SSH port", "int", default=int(nc), min=1, max=65535,
           help="Port for NETCONF: management systems, integration files and this application. 830 is the standard."),
         F("dscp", "OAM DSCP", "int", default=0, min=0, max=63,
           help="DSCP value in the IP header of OAM traffic, so the network can prioritise it. 0 is best effort.")],
        [("SysM=1,CliSsh=1", "The command-line SSH service: its port."),
         ("SysM=1,NetconfSsh=1", "The NETCONF SSH service: its port."),
         ("SysM=1,OamAccessPoint=1", "Where the node is managed from: the same ports, and the DSCP of OAM traffic.")],
        classes=("CliSsh", "NetconfSsh", "OamAccessPoint"))

    add("banner", 1, "Login banner",
        "What users see before they log in, and how long the node waits after a wrong password.",
        [F("legal", "Legal notice", "textarea", placeholder=_default(mom, "UserManagement", "legalNotice") or "",
           help="Shown before login on SSH and NETCONF. Empty keeps the node's standard text (shown greyed)."),
         F("privacy", "Privacy notice", "textarea", placeholder=_default(mom, "UserManagement", "privacyNotice") or "",
           help="Shown before login, about handling personal data. Empty keeps the standard text."),
         F("delay", "Wait after a failed login (s)", "int", min=1, max=255,
           placeholder=str(_default(mom, "UserManagement", "loginFailureDelay") or ""),
           help="Seconds before the next try after a wrong password; slows password guessing.")],
        [("SecM=1,UserManagement=1", "Login settings for every user: the notices and the failed-login wait.")],
        classes=("UserManagement",))

    logs = sorted({dn.rsplit("Log=", 1)[1] for dn in mos if re.search(r",LogM=1,Log=[^,]+$", dn)}) or \
        ["AlarmLog", "AuditTrailLog", "SecurityLog"]
    add("logs", 1, "Log upload",
        "Sends node logs to a server (SFTP) as they are written, so they survive on a server of yours.",
        [F("rows", "Uploads", "rows", default=[{}], help="One row per log to send.", cols=[
            F("log", "Log", "enum", options=logs, default="AlarmLog" if "AlarmLog" in logs else logs[0], req=True,
              help="Which node log: AlarmLog (alarms), SecurityLog (logins), AuditTrailLog (configuration changes)..."),
            F("uri", "Server URI", req=True, placeholder="sftp://user@192.0.2.10/logs",
              help="Where to send it: sftp://user@host/directory."),
            F("password", "Password", "password", help="The server user's password."),
            F("transfer", "Transfer", "enum", options=_enum(mom, "LogPushTransfer", "transferType"),
              default=_default(mom, "LogPushTransfer", "transferType"),
              help="BULK: sent in files from time to time. STREAM: each entry sent as it is written.")])],
        [("LogM=1,Log=<log>,LogPushTransfer=<n>", "Sends that log to the server.")],
        classes=("LogPushTransfer",))

    # ---- step 2: transport
    std = _a(mos, f"{me},{SYNC}").get("telecomStandard") or _default(mom, "Synchronization", "telecomStandard")
    add("sync", 2, "Synchronization",
        "Where the radio clock takes its timing from. Radios must stay on frequency; TDD cells also need every site "
        "on the same phase, which only GPS gives here.",
        [F("source", "Source", "enum", default="gnss", options=[
            {"v": "gnss", "l": "GPS receiver on the SYNC port"}, {"v": "ntp", "l": "NTP server (frequency only)"}],
           help="GPS: a GPS receiver (GNSS) cabled to the baseband's SYNC port; gives frequency and phase. "
                "NTP: frequency from an NTP server over the transport network; FDD only."),
         F("ntp_server", "NTP server", "ip", req=True, show={"k": "source", "eq": "ntp"},
           help="The NTP server to take frequency from, reached from the OAM address."),
         F("standard", "Telecom standard", "enum", options=_enum(mom, "Synchronization", "telecomStandard"), default=std,
           help="Which family of clock quality levels the node uses. OPTION_I: SDH (Europe and most of the world). "
                "OPTION_II: SONET (North America)."),
         F("fixed_position", "Fixed position", "bool", default=True,
           help="The node does not move, so the GPS receiver can hold a fixed position and time better."),
         F("priority", "Priority", "int", default=1, min=1, max=8,
           help="Order among sync sources, 1 first. With one source, leave it at 1.")],
        [("Transport=1,Synchronization=1", "The node's sync settings: telecom standard and fixed position."),
         ("FieldReplaceableUnit=<baseband>,SyncPort=SYNC", "GPS: the baseband's SYNC connector."),
         ("Synchronization=1,TimeSyncIO=1", "GPS: the time input on that connector."),
         ("Transport=1,Ntp=1,NtpFrequencySync=1", "NTP: the NTP server and the address the node asks it from."),
         ("Synchronization=1,RadioEquipmentClock=1", "The clock the radios run on."),
         ("RadioEquipmentClock=1,RadioEquipmentClockReference=1",
          "The radio clock's timing source (the GPS input or the NTP server), unlocked, with its priority.")],
        classes=("Synchronization", "RadioEquipmentClock", "RadioEquipmentClockReference", "TimeSyncIO"))

    # ---- step 3: radios & sectors
    add("alarms", 3, "External alarm inputs",
        "Dry-contact inputs for site equipment (door switch, rectifier, climate, smoke): each raises an alarm with "
        "your text when its contact changes.",
        [F("unit", "Unit", placeholder="the baseband",
           help="The FieldReplaceableUnit id that has the inputs: an SAU (support alarm unit), an IRU, or the baseband. "
                "Empty: the baseband."),
         F("rows", "Inputs", "rows", default=[{"port": "1"}], help="One row per wired input.", cols=[
             F("port", "Input", req=True, help="The input's number on the unit."),
             F("slogan", "Alarm text", req=True, help="What the alarm says, e.g. 'Door open'."),
             F("severity", "Severity", "enum", options=_enum(mom, "AlarmPort", "perceivedSeverity"),
               default=_default(mom, "AlarmPort", "perceivedSeverity"), help="The alarm's severity."),
             F("normally_open", "Normally open", "bool", default=True,
               help="On: closing the contact raises the alarm. Off: opening it does."),
             F("filter", "Filter (s)", "int", default=0, min=0,
               help="Ignore changes shorter than this, against contact bounce. 0: report every change.")])],
        [("FieldReplaceableUnit=<unit>,AlarmPort=<n>", "One alarm input: its text, severity and contact sense.")],
        classes=("AlarmPort",))

    add("rfsup", 3, "RF port supervision",
        "Supervision on every RF port of the site's radios: VSWR (power reflected back from a bad feeder, "
        "connector or antenna) and the antenna line itself.",
        [F("vswr", "VSWR supervision", "bool", default=True,
           help="Alarm when too much power comes back from the antenna line. Works on transmitting ports."),
         F("sensitivity", "VSWR sensitivity (%)", "int", min=1, max=100, placeholder="radio default",
           help="Higher values alarm on less reflected power (catch smaller faults, more false alarms). "
                "Empty: the radio's default."),
         F("antenna", "Antenna supervision", "bool", default=False,
           help="Check the antenna line for faults (needs equipment that supports it, e.g. a TMA).")],
        [("FieldReplaceableUnit=<radio>,RfPort=<port>", "Each RF port the site's sectors use: the supervision settings.")],
        needs="site", classes=("RfPort",))

    # ---- step 4: LTE
    feats = []
    for dn, v in mos.items():
        if ",Lm=1,FeatureState=" in dn:
            a = v.get("a") or {}
            feats.append({"v": dn.rsplit("=", 1)[1], "l": (a.get("description") or "").strip() or dn.rsplit("=", 1)[1],
                          "on": a.get("featureState") == "ACTIVATED", "lic": a.get("licenseState") == "ENABLED"})
    feats.sort(key=lambda x: x["l"].lower())
    add("features", 4, "Activate features",
        "Optional features to switch on. A feature only works once the licence key file includes it; activating "
        f"it before then is allowed. The list and the marks come from {node_name}.",
        [F("ids", "Features", "checklist", options=feats, default=[],
           help=f"Tick a feature to activate it. 'on {node_name}' marks the ones active there; 'licensed' the ones its "
                "key file includes.")],
        [("Lm=1,FeatureState=<CXC number>", "One optional feature, set to ACTIVATED.")],
        classes=("FeatureState",))

    add("x2", 4, "X2 neighbour eNodeBs",
        "Other eNodeBs this one sets up X2 links with from the start. X2 carries handover and load information "
        "between eNodeBs. ANR can also find them on its own once UEs report them.",
        [F("rows", "eNodeBs", "rows", default=[{}], help="One row per neighbour eNodeB.", cols=[
            F("enb_id", "eNodeB id", "int", req=True, min=0, help="The neighbour's eNodeB id."),
            F("ip", "X2 address", "ip", req=True, help="The neighbour's X2 (S1/X2 user plane) IP address."),
            F("mcc", "MCC", placeholder="own", help="The neighbour's mobile country code. Empty: the same as this site."),
            F("mnc", "MNC", placeholder="own", help="The neighbour's network code (2 or 3 digits). Empty: the same."),
            F("name", "Name", placeholder="from the ids", help="The MO id. Empty: MCC, MNC and the eNodeB id.")])],
        [("EUtraNetwork=1,ExternalENodeBFunction=<name>", "The neighbour eNodeB: its id and network (PLMN)."),
         ("ExternalENodeBFunction=<name>,TermPointToENB=1", "The X2 link to it: its address, unlocked.")],
        needs="lte", classes=("ExternalENodeBFunction", "TermPointToENB"))

    add("nbrs", 4, "Neighbours between this site's cells",
        "Cell relations both ways between every pair of cells on the site, so UEs can hand over between them from "
        "the first day instead of waiting for ANR.",
        [F("ho", "Allow handover", "bool", default=True, help="Allow handover along these relations.")],
        [("<cell>,EUtranFreqRelation=<EARFCN>", "The other cell's carrier, as a frequency this cell measures "
                                                 "(already there when both cells share it)."),
         ("EUtranFreqRelation=<EARFCN>,EUtranCellRelation=<id>", "The neighbour cell itself, and whether handover to it is allowed.")],
        needs="lte", classes=("EUtranCellRelation",))

    add("cells", 4, "Same setting on every cell",
        "Any cell attribute the model has, written on every LTE cell of the site. Each attribute shows the model's "
        "own description.",
        [], [("ENodeBFunction=1,EUtranCellFDD / EUtranCellTDD=<id>", "Every cell: the attributes you add.")],
        needs="lte", special="cells")

    add("mo", 0, "Any MO in the model",
        "Any class of the model, as a form: where it goes, its required settings and every optional one, each with "
        "the model's description.",
        [], [("the MO you choose", "Created under the parent you pick, or changed if the new node already has it.")],
        multi=True, special="mo")
    return out


# ================================================================================================ build
@dataclass
class Item:
    dn: str
    attrs: dict
    role: str | None = None        # the file for its area; None: by the MO's place in the tree
    front: bool = False             # before the file's other RPCs


def _rows(v: dict, k: str) -> list[dict]:
    return [r for r in (v.get(k) or []) if isinstance(r, dict) and any(x not in (None, "", False) for x in r.values())]


def _pw(x):
    if isinstance(x, dict):
        return x if x.get("password") else None
    return {"cleartext": True, "password": x} if x else None


def _cells(c: Ctx) -> list:
    return list(c.lte.cells) if c.lte else []


def _cell_dn(cell) -> str:
    return f"{ENB},{sr.cell_class(cell)}={cell.id}"


def b_users(v, c: Ctx):
    for i, r in enumerate(_rows(v, "rows"), 2):
        yield Item(f"SystemFunctions=1,SecM=1,UserManagement=1,UserIdentity=1,MaintenanceUser={i}",
                   {"userName": r.get("name"), "password": _pw(r.get("password"))}, "siteBasic")


def b_snmp(v, c: Ctx):
    base = f"{SYSM},Snmp=1"
    port = v.get("agent_port") or 161
    yield Item(base, {"administrativeState": "UNLOCKED", "port": port,
                      "agentAddress": [{"host": v.get("agent_host") or "0.0.0.0", "port": port}]}, "siteBasic")
    for i, r in enumerate(_rows(v, "v2c"), 1):
        yield Item(f"{base},SnmpTargetV2C={i}", {
            "address": r.get("address"), "community": r.get("community"), "port": r.get("port"),
            "transportMethod": r.get("notify"), "isMibWritable": bool(r.get("writable")),
            "administrativeState": "UNLOCKED"}, "siteBasic")
    for i, r in enumerate(_rows(v, "v3"), 1):
        yield Item(f"{base},SnmpTargetV3={i}", {
            "address": r.get("address"), "user": r.get("user"), "snmpSecurityLevel": r.get("level"),
            "authProtocol": r.get("auth"), "authKey": _pw(r.get("auth_key")), "privProtocol": r.get("priv"),
            "privKey": _pw(r.get("priv_key")), "port": r.get("port"), "transportMethod": r.get("notify"),
            "administrativeState": "UNLOCKED"}, "siteBasic")


def b_access(v, c: Ctx):
    yield Item(f"{SYSM},CliSsh=1", {"port": v.get("cli_port")}, "siteBasic")
    yield Item(f"{SYSM},NetconfSsh=1", {"port": v.get("netconf_port")}, "siteBasic")
    yield Item(f"{SYSM},OamAccessPoint=1", {"sshPort": v.get("cli_port"), "netconfPort": v.get("netconf_port"),
                                            "dscp": v.get("dscp")}, "siteBasic")


def b_banner(v, c: Ctx):
    yield Item("SystemFunctions=1,SecM=1,UserManagement=1", {
        "legalNotice": v.get("legal") or None, "privacyNotice": v.get("privacy") or None,
        "loginFailureDelay": v.get("delay")}, "siteBasic")


def b_logs(v, c: Ctx):
    n: dict[str, int] = {}
    for r in _rows(v, "rows"):
        log = r.get("log") or "AlarmLog"
        n[log] = n.get(log, 0) + 1
        yield Item(f"SystemFunctions=1,LogM=1,Log={log},LogPushTransfer={n[log]}", {
            "uri": r.get("uri"), "password": _pw(r.get("password")), "transferType": r.get("transfer")}, "siteBasic")


def b_sync(v, c: Ctx):
    # all in Site Basic: it runs after Site Equipment (the sync port's unit) and creates the OAM address (NTP)
    yield Item(SYNC, {"telecomStandard": v.get("standard"), "fixedPosition": bool(v.get("fixed_position"))}, "siteBasic")
    if v.get("source") == "ntp":
        src = "Transport=1,Ntp=1,NtpFrequencySync=1"
        yield Item("Transport=1,Ntp=1", {}, "siteBasic")
        yield Item(src, {"syncServerNtpIpAddress": v.get("ntp_server"),
                         "addressIPv4Reference": sb.address_dn(c.basic)}, "siteBasic")
    else:
        port = f"Equipment=1,FieldReplaceableUnit={c.basic.bb_fru},SyncPort=SYNC"
        src = f"{SYNC},TimeSyncIO=1"
        yield Item(port, {}, "siteBasic")
        yield Item(src, {"encapsulation": core.full_dn(port)}, "siteBasic")
    yield Item(f"{SYNC},RadioEquipmentClock=1", {}, "siteBasic")
    yield Item(f"{SYNC},RadioEquipmentClock=1,RadioEquipmentClockReference=1", {
        "encapsulation": core.full_dn(src), "priority": v.get("priority") or 1, "administrativeState": "UNLOCKED"},
        "siteBasic")


def b_alarms(v, c: Ctx):
    unit = (v.get("unit") or "").strip() or c.basic.bb_fru
    for r in _rows(v, "rows"):
        yield Item(f"Equipment=1,FieldReplaceableUnit={unit},AlarmPort={r.get('port')}", {
            "alarmSlogan": r.get("slogan"), "perceivedSeverity": r.get("severity"),
            "normallyOpen": bool(r.get("normally_open")), "filterTime": r.get("filter"),
            "administrativeState": "UNLOCKED"}, "siteEquipment")


def b_rfsup(v, c: Ctx):
    attrs = {"vswrSupervisionActive": bool(v.get("vswr")), "vswrSupervisionSensitivity": v.get("sensitivity"),
             "antennaSupervisionActive": bool(v.get("antenna"))}
    for dn in _plan_dns(c, "RfPort"):
        yield Item(dn, attrs, "siteEquipment")


def b_features(v, c: Ctx):
    for cxc in v.get("ids") or []:
        yield Item(f"SystemFunctions=1,Lm=1,FeatureState={cxc}", {"featureState": "ACTIVATED"},
                   "nodeConfiguration", front=True)


def b_x2(v, c: Ctx):
    lte = c.lte
    for r in _rows(v, "rows"):
        mcc, mnc = str(r.get("mcc") or lte.mcc), str(r.get("mnc") or lte.mnc)
        name = (r.get("name") or "").strip() or f"{mcc}{mnc}-{r.get('enb_id')}"
        ext = f"{ENB},EUtraNetwork=1,ExternalENodeBFunction={name}"
        yield Item(ext, {"eNBId": r.get("enb_id"),
                         "eNodeBPlmnId": {"mcc": int(mcc), "mnc": int(mnc), "mncLength": len(mnc)}}, "nodeConfiguration")
        yield Item(f"{ext},TermPointToENB=1", {"ipAddress": r.get("ip"), "administrativeState": "UNLOCKED"},
                   "nodeConfiguration")


def b_nbrs(v, c: Ctx):
    lte = c.lte
    cells = [x for x in _cells(c) if sr.dl_earfcn(x) is not None]
    for a in cells:
        for b in cells:
            if a is b:
                continue
            e = sr.dl_earfcn(b)
            rel = f"{_cell_dn(a)},EUtranFreqRelation={e}"
            yield Item(rel, {"eutranFrequencyRef": f"{core.ME},{ENB},EUtraNetwork=1,EUtranFrequency={e}"},
                       "nodeConfiguration")
            yield Item(f"{rel},EUtranCellRelation={lte.mcc}{lte.mnc}-{lte.enb_id}-{b.cell_id}", {
                "neighborCellRef": f"{core.ME},{_cell_dn(b)}", "isHoAllowed": bool(v.get("ho"))}, "nodeConfiguration")


def b_cells(v, c: Ctx):
    attrs = v.get("attrs") or {}
    for cell in _cells(c):
        q = _q(c.mom, sr.cell_class(cell))
        own = {k: x for k, x in attrs.items() if q and c.mom.attr(q, k)}
        if own:
            yield Item(_cell_dn(cell), own, "nodeConfiguration")


def mo_target(v: dict) -> str:
    """The DN an 'mo' block writes: an MO the new node has (existing), or a new one under a parent (new)."""
    if v.get("cls") and v.get("mode") == "new":
        parent, rid = (v.get("parent") or "").strip(), str(v.get("id") or "").strip()
        return f"{core.full_dn(parent)},{v['cls'].split(':')[-1]}={rid}" if parent and rid else ""
    return (v.get("dn") or "").strip()


def b_mo(v, c: Ctx):
    dn = mo_target(v)
    if dn:
        yield Item(dn, v.get("attrs") or {}, None)


BUILDERS: dict[str, Callable[[dict, Ctx], Iterator[Item]]] = {
    "users": b_users, "snmp": b_snmp, "access": b_access, "banner": b_banner, "logs": b_logs, "sync": b_sync,
    "alarms": b_alarms, "rfsup": b_rfsup, "features": b_features, "x2": b_x2, "nbrs": b_nbrs, "cells": b_cells,
    "mo": b_mo,
}
TITLES = {"users": "More maintenance users", "snmp": "SNMP", "access": "Management access", "banner": "Login banner",
          "logs": "Log upload", "sync": "Synchronization", "alarms": "External alarm inputs",
          "rfsup": "RF port supervision", "features": "Activate features", "x2": "X2 neighbour eNodeBs",
          "nbrs": "Neighbours between this site's cells", "cells": "Settings on every cell", "mo": core.MID_EXTRA}


def _plan_dns(c: Ctx, cls: str) -> list[str]:
    out = []
    for f in c.plan:
        if not f.netconf:
            continue
        for s in f.sessions:
            for r in s.rpcs:
                for t in r.touches:
                    if t.stub or t.dn in out:
                        continue
                    try:
                        q = c.codec.class_of(t.dn)
                    except Exception:
                        q = None
                    if q and q.split(":")[-1] == cls:
                        out.append(t.dn)
    return out


# ================================================================================================ checks
def _empty(x) -> bool:
    if isinstance(x, dict):
        if "password" in x:
            return not x.get("password")
        return all(_empty(v) for v in x.values())
    return x is None or x == "" or (isinstance(x, list) and not x)


def _prune(x):
    """Drop unset struct members (a struct with none set is unset); passwords stay as they are."""
    if isinstance(x, dict) and "password" not in x:
        d = {k: _prune(v) for k, v in x.items()}
        d = {k: v for k, v in d.items() if v is not None and v != ""}
        return d or None
    if isinstance(x, list):
        return [y for y in (_prune(v) for v in x) if y is not None]
    return x


def _attr_problems(c: Ctx, field: str, dn: str, attrs: dict) -> list[dict]:
    out = []
    try:
        q = c.codec.class_of(core.full_dn(dn))
    except Exception:
        q = None
    if not q:
        return [{"level": "error", "field": field, "text": f"{dn or '(no MO)'}: not an MO this model knows "
                                                           "(check the class names and the path)."}]
    for k in attrs:
        a = c.mom.attr(q, k)
        if not a:
            out.append({"level": "error", "field": field, "text": f"{q.split(':')[-1]} has no attribute {k}."})
        elif a.get("readOnly"):
            out.append({"level": "error", "field": field, "text": f"{q.split(':')[-1]}.{k} is read-only."})
    return out


def _mo_problems(c: Ctx, pre: str, v: dict) -> list[dict]:
    q = v.get("cls")
    if q and not c.mom.cls(q):
        return [{"level": "error", "field": pre, "text": f"{q}: not a class of this model."}]
    name = q.split(":")[-1] if q else "the MO"
    if q and v.get("mode") == "new":
        out = []
        if (c.mom.cls(q) or {}).get("systemCreated"):
            out.append({"level": "error", "field": f"{pre}.mode", "text": f"The node creates {name} itself: change one it has."})
        if not (v.get("parent") or "").strip():
            out.append({"level": "error", "field": f"{pre}.parent", "text": f"{name}: choose where it goes (its parent)."})
        if not str(v.get("id") or "").strip():
            out.append({"level": "error", "field": f"{pre}.id", "text": f"{name}: give it an id."})
        elif not re.fullmatch(r"[^,=\s]+", str(v.get("id")).strip()):
            out.append({"level": "error", "field": f"{pre}.id", "text": f"{name}: the id cannot hold commas, '=' or spaces."})
        if out:
            return out
    dn = mo_target(v)
    if not dn:
        return [{"level": "error", "field": f"{pre}.dn", "text": f"{name}: choose which one to change."}]
    out = _attr_problems(c, f"{pre}.dn", dn, v.get("attrs") or {})
    if q and not out:
        try:
            got = c.codec.class_of(core.full_dn(dn))
        except Exception:
            got = None
        if got and got != q and got.split(":")[-1] != q.split(":")[-1]:
            out.append({"level": "error", "field": f"{pre}.dn", "text": f"{short(dn)} is a {got.split(':')[-1]}, not a {name}."})
    return out


def short(dn: str) -> str:
    return dn.replace(core.ME + ",", "")


def place_problems(blocks: list[BlockIn], have: dict[str, str | None], c: Ctx) -> list[dict]:
    """Checks that need the finished plan: the parent of a new MO and the MO being changed are on the new node,
    and a new MO has every mandatory attribute. have: every MO of the new node (factory skeleton and the files)."""
    out: list[dict] = []
    for b in blocks:
        v = b.values
        if b.type != "mo" or not v.get("cls"):
            continue
        pre, q = f"blocks.{b.key}", v["cls"]
        cls, name = c.mom.cls(q) or {}, q.split(":")[-1]
        dn = core.full_dn(mo_target(v)) if mo_target(v) else ""
        if not dn:
            continue
        if v.get("mode") == "new":
            parent = core.full_dn(v.get("parent") or "")
            if parent not in have:
                out.append({"level": "error", "field": f"{pre}.parent",
                            "text": f"{short(parent)} is not on the new node: add it first (or pick another parent)."})
            for a in cls.get("attributes") or []:
                if a.get("mandatory") and not a.get("key") and not a.get("readOnly") and \
                        _empty((v.get("attrs") or {}).get(a["name"])):
                    out.append({"level": "error", "field": f"{pre}.attrs.{a['name']}",
                                "text": f"{name}: {a['name']} is needed when the MO is created."})
        elif dn not in have:
            out.append({"level": "error", "field": f"{pre}.dn", "text": f"{short(dn)} is not on the new node."})
    return out


def wanted(blocks: list[BlockIn], mom) -> set[str]:
    """Class names whose instances on the new node the page needs: each MO block's class, its parent classes and
    the classes its references point at (and the cells block's references)."""
    want: set[str] = set()

    def refs_of(q: str):
        for a in (mom.cls(q) or {}).get("attributes") or []:
            t = a.get("type") or {}
            t = (t.get("of") or {}) if t.get("kind") == "sequence" else t
            if t.get("kind") == "moRef" and t.get("ref"):
                want.add(t["ref"])

    for b in blocks:
        q = b.values.get("cls") if b.type == "mo" else None
        if q and mom.cls(q):
            want.add(q.split(":")[-1])
            for p in mom.parents.get(q, []):
                want.add(p.split(":")[-1])
            refs_of(q)
        if b.type == "cells":
            for n in ("EUtranCellFDD", "EUtranCellTDD"):
                if _q(mom, n):
                    refs_of(_q(mom, n))
    return want


def instances(want: set[str], have: dict[str, str | None], made: set[str]) -> dict[str, list[str]]:
    """The new node's MOs of each wanted class; 'ManagedObject' (references to any class): the MOs the files write."""
    out: dict[str, list[str]] = {}
    for dn, q in have.items():
        n = (q or "").split(":")[-1]
        if n in want:
            out.setdefault(n, []).append(dn)
    if "ManagedObject" in want:
        out["ManagedObject"] = sorted(made)
    return out


def problems(blocks: list[BlockIn], specs: dict[str, dict], c: Ctx) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for b in blocks:
        spec = specs.get(b.type)
        pre = f"blocks.{b.key}"
        if not spec:
            out.append({"level": "error", "field": pre, "text": f"'{b.type}' is not a block this model supports."})
            continue
        if not spec["multi"] and b.type in seen:
            out.append({"level": "warning", "field": pre, "text": f"{spec['title']} is added twice; both are written."})
        seen.add(b.type)
        if spec["needs"] == "lte" and not _cells(c):
            out.append({"level": "warning", "field": pre, "text": f"{spec['title']}: there are no LTE cells yet, so it writes nothing."})
        if spec["needs"] == "site" and not c.eq:
            out.append({"level": "warning", "field": pre, "text": f"{spec['title']}: there are no radios yet, so it writes nothing."})
        v = b.values
        for fd in spec["fields"]:
            sh = fd.get("show")
            if sh and v.get(sh["k"], next((x.get("default") for x in spec["fields"] if x["k"] == sh["k"]), None)) != sh["eq"]:
                continue
            if fd["kind"] == "rows":
                for i, r in enumerate(v.get(fd["k"]) or []):
                    if not isinstance(r, dict) or all(x in (None, "", False) for x in r.values()):
                        continue
                    for col in fd["cols"]:
                        if col.get("req") and _empty(r.get(col["k"])):
                            out.append({"level": "error", "field": f"{pre}.{fd['k']}.{i}.{col['k']}",
                                        "text": f"{spec['title']}, row {i + 1}: {col['label']} is needed."})
            elif fd.get("req") and _empty(v.get(fd["k"])):
                out.append({"level": "error", "field": f"{pre}.{fd['k']}", "text": f"{spec['title']}: {fd['label']} is needed."})
        # what each block needs beyond its own fields
        if b.type == "sync":
            if v.get("source") == "ntp" and any(x.duplex == "TDD" for x in _cells(c)):
                out.append({"level": "warning", "field": f"{pre}.source",
                            "text": "TDD cells need phase sync; NTP gives frequency only. Use GPS for a TDD site."})
            if v.get("source") == "ntp" and not sb.address_dn(c.basic):
                out.append({"level": "error", "field": f"{pre}.source", "text": "NTP sync needs the OAM address set in Transport."})
        if b.type == "x2":
            for i, r in enumerate(v.get("rows") or []):
                for k in ("mcc", "mnc"):
                    x = str((r or {}).get(k) or "")
                    if x and not re.fullmatch(r"\d{2,3}", x):
                        out.append({"level": "error", "field": f"{pre}.rows.{i}.{k}", "text": f"X2 row {i + 1}: {k.upper()} is 2 or 3 digits."})
        if b.type == "nbrs" and len(_cells(c)) < 2:
            out.append({"level": "warning", "field": pre, "text": "Neighbours between cells need at least two cells."})
        if b.type == "rfsup" and c.eq and not _plan_dns(c, "RfPort"):
            out.append({"level": "warning", "field": pre, "text": "RF port supervision: the site has no RF ports yet."})
        if b.type == "mo":
            out += _mo_problems(c, pre, v)
        if b.type == "cells":
            for k in (v.get("attrs") or {}):
                if not any(c.mom.attr(_q(c.mom, n) or "", k) for n in ("EUtranCellFDD", "EUtranCellTDD")):
                    out.append({"level": "error", "field": pre, "text": f"No LTE cell class has an attribute {k}."})
    return out


def clean(items: list[dict], c: Ctx) -> list[dict]:
    """Drop what cannot be written: MOs the model does not know, attributes their class does not have or that are
    read-only. problems() reports each of them; the rest of the files still come out."""
    out = []
    for it in items:
        try:
            q = c.codec.class_of(core.full_dn(it.get("dn") or ""))
        except Exception:
            q = None
        if not q:
            continue
        attrs = {}
        for k, x in (it.get("attrs") or {}).items():
            a = c.mom.attr(q, k)
            x = _prune(x)
            if a and not a.get("readOnly") and x is not None:
                attrs[k] = x
        out.append({**it, "attrs": attrs})
    return out


def build(blocks: list[BlockIn], c: Ctx) -> list[dict]:
    """The MO writes of every block, ready for core.apply_items."""
    items: list[dict] = []
    for b in blocks:
        fn = BUILDERS.get(b.type)
        if not fn or (b.type in ("x2", "nbrs", "cells") and not c.lte):
            continue
        for it in fn(b.values, c):
            attrs = {k: x for k, x in it.attrs.items() if x is not None and x != ""}
            items.append({"dn": it.dn, "attrs": attrs, "role": it.role, "front": it.front,
                          "mid": TITLES.get(b.type, b.type)})
    return clean(items, c)
