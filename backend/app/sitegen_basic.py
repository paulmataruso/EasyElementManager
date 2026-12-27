"""Site Basic and Site Installation: what a new node needs to become reachable for remote management.

Writes the Site Basic file in the layout of Ericsson's integration files (as made by its ECT tool), with the same
RPC message-ids, MO ids and order, so the files read like the ones field engineers know:

  * maintenance user and time-of-day NTP servers (and, here, the time zone)
  * the licence fingerprint
  * key transport licences, when asked for
  * the transport: TnPorts under the baseband unit, the default DSCP-to-PCP map, Ethernet ports, VLAN ports
    <Router>.IF<n>_v4|_v6, routers with their interfaces, addresses, default and static routes and DNS client
  * the OAM access point
  * the node name (networkManagedElementId) in its own last session

Choices of ours: the fingerprint gets its own first session (the rule in Ericsson's integration guide); sessions
default to ebase 1.1.0/1.2.0 (the file has no actions, and older releases may not know 2.0.0); the time zone can be
set (DateAndTime.timeZone); a standalone file can create the baseband unit MO itself (normally the Site Equipment
file does); an untagged OAM port gives no vlanId in the Site Installation file. Never written: Integration Unlock,
Emergency Unlock, Instantaneous Licensing.

Values are written directly (one node). ``variables()`` lists them under the CIQ variable names Ericsson's
integration files use, for the CIQ export.
"""
from __future__ import annotations

import ipaddress
from typing import Literal

from lxml import etree
from pydantic import BaseModel, Field

from .sitegen_core import GenFile, Session

# The default DSCP to PCP mapping Ericsson's integration files add on every interface (pcp1 not set)
DSCP_PCP_DEFAULT = {"defaultPcp": 0, "pcp0": [0], "pcp2": [10, 12, 14], "pcp3": [18, 20, 22], "pcp4": [8, 16, 26, 28],
                    "pcp5": [34, 36, 38, 46], "pcp6": [32, 40, 48], "pcp7": [51, 54]}
DSCP_MAP = "Transport=1,QosProfiles=1,DscpPcpMap=defaultDscpToPcpMapping"

MID_USERS = "Configure Maintenance user, time of day NTP servers, https, cli tls"
MID_FINGERPRINT = "Setting of the License Manager Fingerprint, which triggers installation of the License Key File"
MID_FEATURES = ("Activation of key transport licensed features needed for connectivity with the OSS. "
                "Remaining licenses should be activated in a later stage")
MID_TRANSPORT = ("Create Transport configuration. This includes all the MOs contained under the Transport MO and the "
                 "TnPort under Equipment")
MID_OAM = "Configure OAM Access Point"
MID_CUSTOM = "Customize attributes"
MID_NAME = "Configure networkManagedElementId"

# Transport licences that connectivity can depend on (activated only when chosen; they need the key file)
TRANSPORT_FEATURES = {
    "CXC4011823": "Virtual Router (more than one router, up to 23.Q4)",
    "CXC4040006": "IPv6 (up to 23.Q3, when an IPv6 interface exists)",
    "CXC4040004": "IPsec",
    "CXC4011915": "Multiple Ethernet ports (non-G3 basebands)",
    "CXC4011838": "10 Gbps Ethernet (non-G3 basebands)",
}


# ================================================================================================ input
class Port(BaseModel):
    id: str = "TN_A"
    autoneg: bool = True
    mode: str | None = None                 # admOperatingMode, e.g. 1G_FULL; None: ANY with autoneg, else left out


class Address(BaseModel):
    id: str = "1"
    ip: str = ""
    prefix: int = 24


class Interface(BaseModel):
    id: str = "1"
    port: str = "TN_A"
    vlan: int | None = None                 # None: untagged (vlanId 1, isTagged false)
    ipv: Literal["v4", "v6"] = "v4"
    addresses: list[Address] = Field(default_factory=lambda: [Address()])
    mtu: int | None = None


class Route(BaseModel):
    id: str = ""
    dst: str = ""                           # network/prefix
    next_hops: list[str] = Field(default_factory=list)


class Router(BaseModel):
    id: str = "OAM"
    method: Literal["MANUAL", "DYNAMIC"] = "MANUAL"
    interfaces: list[Interface] = Field(default_factory=lambda: [Interface()])
    gateway: str | None = None              # default route next hop
    routes: list[Route] = Field(default_factory=list)
    dns: list[str] = Field(default_factory=list)


class User(BaseModel):
    name: str = ""
    password: str = ""
    subject: str | None = None              # certificate subject for TLS login


class CustomAttr(BaseModel):
    dn: str
    attrs: dict = Field(default_factory=dict)


class SiteBasicIn(BaseModel):
    node_name: str = ""
    bb_fru: str = "1"
    create_bb: bool = True                  # create/unlock the baseband FRU here (no Site Equipment file)
    ports: list[Port] = Field(default_factory=lambda: [Port()])
    routers: list[Router] = Field(default_factory=lambda: [Router()])
    oam: str = "OAM"                        # Router[/Interface[/Address]] that carries OAM
    ntp: list[str] = Field(default_factory=list)
    timezone: str | None = None
    user: User = Field(default_factory=User)
    fingerprint: str | None = None          # None: not set; "": the node name (the usual choice)
    features: list[str] = Field(default_factory=list)
    dscp_map: bool = True
    user_label: str | None = None
    site_location: str | None = None
    custom: list[CustomAttr] = Field(default_factory=list)


class Layout(BaseModel):
    sessions: Literal["guide", "ect"] = "guide"     # guide: fingerprint / main / name; ect: main(2.0.0) / name
    ebase: Literal["1.1.0", "1.2.0", "2.0.0", "0.1.0"] = "1.1.0"
    site_installation: bool = True


# ================================================================================================ helpers
def vlan_port_id(r: Router, i: Interface) -> str:
    """The VLAN port id integration files use for a router interface: <Router>.IF<Interface>_v4|_v6."""
    return f"{r.id}.IF{i.id}_{i.ipv}"


def oam_target(s: SiteBasicIn) -> tuple[Router, Interface, Address] | None:
    """Router_used_for_OAM_traffic 'Router[/Interface[/Address]]' (optionally prefixed v4:/v6:) -> objects."""
    spec = (s.oam or "").strip()
    want_v = None
    if spec[:3] in ("v4:", "v6:"):
        want_v, spec = spec[:2], spec[3:]
    parts = spec.split("/")
    r = next((x for x in s.routers if x.id == parts[0]), None)
    if r is None:
        return None
    ifs = [i for i in r.interfaces if (want_v is None or i.ipv == want_v)]
    i = next((x for x in ifs if len(parts) > 1 and x.id == parts[1]), ifs[0] if ifs else None)
    if i is None or not i.addresses:
        return None
    a = next((x for x in i.addresses if len(parts) > 2 and x.id == parts[2]), i.addresses[0])
    return r, i, a


def address_dn(s: SiteBasicIn, spec: str | None = None) -> str | None:
    """The full DN of the address a Router[/Interface[/Address]] spec names (default: the OAM address)."""
    t = oam_target(s.model_copy(update={"oam": spec})) if spec else oam_target(s)
    return f"ManagedElement=1,{_dn_addr(*t)}" if t else None


def _dn_if(r: Router, i: Interface) -> str:
    return f"Transport=1,Router={r.id},Interface{'IPv4' if i.ipv == 'v4' else 'IPv6'}={i.id}"


def _dn_addr(r: Router, i: Interface, a: Address) -> str:
    return f"{_dn_if(r, i)},Address{'IPv4' if i.ipv == 'v4' else 'IPv6'}={a.id}"


def mask_of(prefix: int) -> str:
    return str(ipaddress.IPv4Network(f"0.0.0.0/{prefix}").netmask)


# ================================================================================================ checks of the input
def problems(s: SiteBasicIn, valid_modes: set[str] | None = None) -> list[dict]:
    """Checks of the form input: ranges, names, references between ports and interfaces, addressing sanity."""
    out = []

    def err(where, text, level="error"):
        out.append({"level": level, "field": where, "text": text})
    if not s.node_name.strip():
        err("node_name", "The node name is required (it becomes networkManagedElementId).")
    elif len(s.node_name) > 150:
        err("node_name", "At most 150 characters.")
    if not s.user.name.strip():
        err("user.name", "A maintenance user is required: it can only be created during integration.")
    if s.user.name and not s.user.password and not s.user.subject:
        err("user.password", "Without a password (or a certificate subject) this user cannot log in over SSH.",
            "warning")
    port_ids = [p.id for p in s.ports]
    if len(set(port_ids)) != len(port_ids):
        err("ports", "A port is listed twice.")
    for p in s.ports:
        if valid_modes is not None and p.mode and p.mode not in valid_modes:
            err(f"ports.{p.id}", f"{p.mode} is not an operating mode of this release.")
    rids = [r.id for r in s.routers]
    if len(set(rids)) != len(rids):
        err("routers", "A router name is used twice.")
    for r in s.routers:
        if not r.id or len(r.id) > 20:
            err(f"routers.{r.id}", "Router names are 1 to 20 characters.")
        for i in r.interfaces:
            where = f"routers.{r.id}.{i.id}"
            if i.port not in port_ids:
                err(where, f"Interface {i.id} uses port {i.port}, which is not in the port list.")
            if i.vlan is not None and not 1 <= i.vlan <= 4094:
                err(where, "VLAN ids are 1 to 4094.")
            if r.method == "MANUAL":
                for a in i.addresses:
                    try:
                        ip = ipaddress.ip_address(a.ip)
                    except ValueError:
                        err(where, f"'{a.ip}' is not an IP address.")
                        continue
                    if (ip.version == 4) != (i.ipv == "v4"):
                        err(where, f"{a.ip} is not an IP{i.ipv} address.")
                    hi = 31 if i.ipv == "v4" else 127
                    if not 1 <= a.prefix <= hi:
                        err(where, f"Prefix length 1 to {hi}.")
                    elif r.gateway and i is r.interfaces[0]:
                        try:
                            net = ipaddress.ip_network(f"{a.ip}/{a.prefix}", strict=False)
                            if ipaddress.ip_address(r.gateway) not in net:
                                err(where, f"Gateway {r.gateway} is not in {net}.", "warning")
                        except ValueError:
                            pass
        if r.gateway:
            try:
                ipaddress.ip_address(r.gateway)
            except ValueError:
                err(f"routers.{r.id}", f"Gateway '{r.gateway}' is not an IP address.")
        for rt in r.routes:
            try:
                ipaddress.ip_network(rt.dst, strict=False)
            except ValueError:
                err(f"routers.{r.id}", f"Route destination '{rt.dst}' is not network/prefix.")
            if not rt.next_hops:
                err(f"routers.{r.id}", f"Route {rt.dst} has no next hop.")
    if oam_target(s) is None:
        err("oam", f"The OAM router '{s.oam}' (Router[/Interface[/Address]]) is not defined, or has no address.")
    if not s.ntp:
        err("ntp", "No NTP server: the node keeps no time of day (certificates and logs need it).", "warning")
    return out


# ================================================================================================ the plan
def build(s: SiteBasicIn, lay: Layout) -> list[GenFile]:
    sb = GenFile("SiteBasic.xml", "siteBasic", "Site Basic: maintenance user, time, transport and OAM access")
    ect = lay.sessions == "ect"
    main_ebase = "2.0.0" if ect else lay.ebase
    fp = (s.fingerprint if s.fingerprint else s.node_name) if s.fingerprint is not None else None

    if fp and not ect:   # user guide 6.3.3: the fingerprint alone, in the first session
        sb.session(lay.ebase).rpc(MID_FINGERPRINT).mo("SystemFunctions=1,Lm=1", fingerprint=fp)
    main: Session = sb.session(main_ebase)

    # ---- maintenance user, NTP, time zone
    r = main.rpc(MID_USERS)
    pw = {"cleartext": True, "password": s.user.password} if s.user.password else None
    r.mo("SystemFunctions=1,SecM=1,UserManagement=1,UserIdentity=1,MaintenanceUser=1",
         comment="At least the first maintenance user should be defined during integration: it cannot be added later.",
         userName=s.user.name or None, password=pw, subjectName=s.user.subject or None)
    for n, addr in enumerate(s.ntp, 1):
        r.mo(f"SystemFunctions=1,SysM=1,TimeM=1,Ntp=1,NtpServer={n}", serverAddress=addr,
             administrativeState="UNLOCKED")
    if s.timezone:
        r.mo("SystemFunctions=1,SysM=1,TimeM=1,DateAndTime=1", timeZone=s.timezone)

    if fp and ect:
        main.rpc(MID_FINGERPRINT).mo("SystemFunctions=1,Lm=1", fingerprint=fp)
    if s.features:
        fr = main.rpc(MID_FEATURES)
        for cxc in s.features:
            fr.mo(f"SystemFunctions=1,Lm=1,FeatureState={cxc.replace(' ', '')}", featureState="ACTIVATED")

    # ---- transport
    t = main.rpc(MID_TRANSPORT)
    bb = f"Equipment=1,FieldReplaceableUnit={s.bb_fru}"
    if s.create_bb:
        t.mo(bb, comment="The baseband unit (normally created by the Site Equipment file)", administrativeState="UNLOCKED")
    else:
        t.stub(bb)
    for p in s.ports:
        t.mo(f"{bb},TnPort={p.id}", comment="Create TnPort" if p is s.ports[0] else None)
    if s.dscp_map:
        t.mo(DSCP_MAP, comment="Configure Transport Profiles", **DSCP_PCP_DEFAULT)
    for p in s.ports:
        mode = p.mode or ("ANY" if p.autoneg else None)
        t.mo(f"Transport=1,EthernetPort={p.id}", comment=f"Ethernet port for {p.id}", administrativeState="UNLOCKED",
             encapsulation=f"ManagedElement=1,{bb},TnPort={p.id}",
             autoNegEnable=(False if not p.autoneg else None), admOperatingMode=mode)
    for rt in s.routers:
        for i in rt.interfaces:
            vp = vlan_port_id(rt, i)
            if i.vlan is not None:
                t.mo(f"Transport=1,VlanPort={vp}", comment=f"VlanPort towards port {i.port} used by Router: {rt.id}",
                     encapsulation=f"ManagedElement=1,Transport=1,EthernetPort={i.port}", vlanId=i.vlan, isTagged=True)
            else:
                t.mo(f"Transport=1,VlanPort={vp}", comment=f"VlanPort towards port {i.port} used by Router: {rt.id}",
                     encapsulation=f"ManagedElement=1,Transport=1,EthernetPort={i.port}", vlanId=1, isTagged=False)
        t.mo(f"Transport=1,Router={rt.id}", comment=f"Router {rt.id} and all its contained objects")
        for i in rt.interfaces:
            t.mo(_dn_if(rt, i), encapsulation=f"ManagedElement=1,Transport=1,VlanPort={vlan_port_id(rt, i)}",
                 egressQosMarking=(f"ManagedElement=1,{DSCP_MAP}" if s.dscp_map else None), mtu=i.mtu)
            for a in i.addresses:
                if rt.method == "DYNAMIC":
                    t.mo(_dn_addr(rt, i, a), configurationMode="DHCP")
                else:
                    t.mo(_dn_addr(rt, i, a), address=f"{a.ip}/{a.prefix}")
        v6 = any(i.ipv == "v6" for i in rt.interfaces)
        table = f"Transport=1,Router={rt.id},RouteTableIPv{'6' if v6 else '4'}Static=1"
        if rt.method == "MANUAL" and rt.gateway:
            t.mo(f"{table},Dst=default,NextHop=1", address=rt.gateway)
            t.mo(f"{table},Dst=default", dst="::/0" if v6 else "0.0.0.0/0")
        for k, route in enumerate(rt.routes, 1):
            did = route.id or f"route{k}"
            t.mo(f"{table},Dst={did}", dst=route.dst)
            for n, nh in enumerate(route.next_hops, 1):
                t.mo(f"{table},Dst={did},NextHop={n}", address=nh)
        if rt.dns or rt.method == "DYNAMIC":
            t.mo(f"Transport=1,Router={rt.id},DnsClient=1", serverAddress=(rt.dns or None),
                 configurationMode=("AUTOMATIC" if rt.method == "DYNAMIC" else None))

    # ---- OAM access point
    oam = oam_target(s)
    if oam:
        ro, io, ao = oam
        main.rpc(MID_OAM).mo("SystemFunctions=1,SysM=1,OamAccessPoint=1",
                             accessPoint=f"ManagedElement=1,{_dn_addr(ro, io, ao)}")

    # ---- custom MO attributes (any attribute the model has, checked like the rest)
    if s.user_label or s.site_location or s.custom:
        c = main.rpc(MID_CUSTOM)
        if s.user_label or s.site_location:
            c.mo("ManagedElement=1", userLabel=s.user_label or None, siteLocation=s.site_location or None)
        for ca in s.custom:
            c.mo(ca.dn, **ca.attrs)

    # ---- the node name: its own last session (user guide 6.3.3)
    sb.session("1.2.0").rpc(MID_NAME).mo("ManagedElement=1", networkManagedElementId=s.node_name)
    files = [sb]
    if lay.site_installation:
        files.append(site_installation(s))
    return files


def site_installation(s: SiteBasicIn) -> GenFile:
    """SiteInstallation.xml for LMT integration: node name, OAM port, VLAN and address (no temporary transport)."""
    root = etree.Element("RbsSiteInstallationFile", nsmap={"xsi": "http://www.w3.org/2001/XMLSchema-instance"})
    root.set("{http://www.w3.org/2001/XMLSchema-instance}noNamespaceSchemaLocation", "SiteInstallation.xsd")
    etree.SubElement(root, "Format", revision="K")
    inst = etree.SubElement(root, "InstallationData", logicalName=s.node_name)
    oam = oam_target(s)
    if oam:
        r, i, a = oam
        inst.set("tnPort", i.port)
        if i.vlan is not None:
            inst.set("vlanId", str(i.vlan))
        if r.method == "MANUAL":
            ipc = etree.SubElement(inst, "OamIpConfigurationData")
            if r.gateway:
                ipc.set("defaultRouter0", r.gateway)
            ipc.set("ipAddress", a.ip)
            if i.ipv == "v4":
                ipc.set("subnetMask", mask_of(a.prefix))
            else:
                ipc.set("networkPrefixLength", str(a.prefix))
    etree.SubElement(inst, "SmrsData")
    etree.indent(root, space="    ")
    text = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            + etree.tostring(root, encoding="unicode") + "\n")
    return GenFile("SiteInstallation.xml", "siteInstallation",
                   "Site Installation (LMT integration): node name, OAM port, VLAN and address", text=text)


def variables(s: SiteBasicIn) -> list[dict]:
    """The site values under the CIQ variable names integration files use."""
    out = [{"name": "node_logical_name", "value": s.node_name, "description": "Node name (networkManagedElementId)."},
           {"name": "username_maint_user", "value": s.user.name, "description": "Maintenance user name."},
           {"name": "password_maint_user", "value": "********" if s.user.password else "", "description": "Maintenance user password (not exported)."}]
    for n, a in enumerate(s.ntp, 1):
        out.append({"name": f"Time_of_day_NTP_server_address_{n}", "value": a,
                    "description": f"NTP server {n}."})
    for r in s.routers:
        one = len(r.interfaces) == 1 and len(r.interfaces[0].addresses) == 1
        for i in r.interfaces:
            for a in i.addresses:
                sfx = "" if one else f"/{i.id}/{a.id}"
                out.append({"name": f"address_{i.ipv}_router:{r.id}{sfx}", "value": a.ip,
                            "description": f"Address on router {r.id}."})
                out.append({"name": f"network_prefix_length_{i.ipv}:{r.id}{sfx}", "value": str(a.prefix),
                            "description": f"Prefix length on router {r.id}."})
            if i.vlan is not None:
                out.append({"name": f"vlan_id_if_1_{i.ipv}_router:{r.id}{'' if one else '/' + i.id}", "value": str(i.vlan),
                            "description": f"VLAN id on router {r.id}."})
        if r.gateway:
            v = r.interfaces[0].ipv if r.interfaces else "v4"
            out.append({"name": f"default_route_{v}_router:{r.id}", "value": r.gateway,
                        "description": f"Default gateway of router {r.id}."})
        for n, d in enumerate(r.dns, 1):
            out.append({"name": f"dnsserveraddress_{n}_router:{r.id}", "value": d, "description": f"DNS server {n}."})
    return out
