"""Site Equipment and LTE radio network: radios, antenna branches, sectors, the eNodeB and its cells.

Writes the files in the layout of Ericsson's integration files (as made by its ECT tool) for the common cases, a
classic remote radio per sector or an IRU with Radio Dots, with the same file names, RPC message-ids, MO ids and
order:

  SiteEquipment.xml (ebase 1.1.0)
    * the baseband unit
    * the sector part of the FRUs: baseband RI ports, radios with RF and RI ports, IRUs with RDI ports, Radio Dots
      with transceivers
    * antenna unit groups: antenna units, subunits, AU ports and RF branches, or multicast antenna branches for Dots
    * RI links from the baseband to each radio or IRU
    * sector equipment functions, unlocked, with their RF branch references
  LteRadioNetwork.xml (ebase 1.2.0)
    * ENodeBFunction with PLMN and eNB id; SCTP profile and endpoint on the chosen router address; MMEs;
      EUtranFrequency per carrier frequency; sector carriers and cells, created LOCKED, with their own frequency
      relation
  LteCellUnlock.xml (ebase 1.1.0): the cells unlocked, as a separate step

Radios are described by what they use (RF ports, branches), not by a product catalogue: a sector radio has RF ports
A, B (C, D); branch n goes from RF port n to antenna subunit S<sector>-<(n+1)//2>, AU port 1/2: one cross-polar
antenna per two branches. Per-band attenuation and delay are left to the node's defaults. Values are written
directly; nothing here is a placeholder.
"""
from __future__ import annotations

import ipaddress
from typing import Literal

from pydantic import BaseModel, Field

from .sitegen_core import GenFile

MID_BASIC = "Configure Basic Equipment: BB, Cabinet, SSC and OPM"
MID_FRU = "Configure sector part of FieldReplaceableUnit"
MID_AUG = "Configure Antenna Unit Group with child MO's for all sectors"
MID_RILINK = "Configure Radio links for all sectors"
MID_SEF = "Configure SectorEquipmentFunction and rfBranchRef for all sectors"
MID_ENB = "Create ENodeBFunction and it's system created MO's"
MID_SCTP = "Create Sctp and transport relations"
MID_MME = "Create TermPointToMME"
MID_FREQ = "Create EUtranFrequency"
MID_CELLS = "Create cells and carriers"
MID_UNLOCK = "Unlock cells"

BANDWIDTHS = {1.4: 1400, 3: 3000, 5: 5000, 10: 10000, 15: 15000, 20: 20000}
BB_RI_PORTS = list("ABCDEF")          # BB5216 / BB5212
DOT_TRANSCEIVERS = {2: 1, 4: 2, 8: 4}


# ================================================================================================ input
class Sector(BaseModel):
    id: str = "1"
    kind: Literal["radio", "iru"] = "radio"
    label: str | None = None             # SectorEquipmentFunction userLabel
    bb_port: str = "A"                    # the baseband RI port the radio or IRU is cabled to
    aug: str | None = None                # AntennaUnitGroup id (default: the sector id)
    # classic radio
    radio_fru: str | None = None          # default Radio-S<id>-1
    data_port: str = "DATA_1"
    rf_ports: list[str] = Field(default_factory=lambda: ["A", "B"])
    # IRU and Radio Dots
    iru_fru: str | None = None            # default IRU-S<id>
    dots: list[int] = Field(default_factory=lambda: [1])      # the IRU's RDI ports that have a Dot
    dot_branches: Literal[2, 4, 8] = 2
    iru_fan_alarm: bool = True            # IRU AlarmPort=1 'Fan_failure', as integration files add it


class EquipmentIn(BaseModel):
    sectors: list[Sector] = Field(default_factory=lambda: [Sector()])


class Cell(BaseModel):
    id: str = "1"
    duplex: Literal["FDD", "TDD"] = "TDD"
    sector: str = "1"
    earfcn: int | None = None             # TDD
    earfcn_dl: int | None = None          # FDD
    earfcn_ul: int | None = None          # FDD (0: downlink only)
    bandwidth: float = 20
    tx: int = 2
    rx: int = 2
    cell_id: int = 1
    pci: int = 0
    tac: int = 1
    rach_root: int | None = None
    max_tx_power: int | None = None       # SectorCarrier.configuredMaxTxPower (mW)
    subframe_assignment: int = 2          # TDD
    special_subframe: int | None = None   # TDD; None: the node default
    carrier_id: str | None = None         # default <cell>_S:<sector>


class Mme(BaseModel):
    id: str = "1"
    ip1: str = ""
    ip2: str | None = None


class LteIn(BaseModel):
    enb_id: int = 0
    mcc: str = "001"
    mnc: str = "01"
    router: str = ""                      # Router[/Interface[/Address]] for S1/X2; empty: the OAM address
    mmes: list[Mme] = Field(default_factory=lambda: [Mme()])
    cells: list[Cell] = Field(default_factory=list)
    unlock_file: bool = True


# ================================================================================================ ids
def radio_fru(s: Sector) -> str:
    return s.radio_fru or f"Radio-S{s.id}-1"


def iru_fru(s: Sector) -> str:
    return s.iru_fru or f"IRU-S{s.id}"


def dot_fru(s: Sector, rdi: int) -> str:
    return f"RD-S{s.id}-{rdi}"


def aug_of(s: Sector) -> str:
    return s.aug or s.id


def branches(s: Sector) -> list[str]:
    """The sector's antenna branches, as the DNs a SectorCarrier or SectorEquipmentFunction references (1-based)."""
    base = f"ManagedElement=1,Equipment=1,AntennaUnitGroup={aug_of(s)}"
    if s.kind == "radio":
        return [f"{base},RfBranch=S{s.id}-{n}" for n in range(1, len(s.rf_ports) + 1)]
    n = DOT_TRANSCEIVERS[s.dot_branches] * 2
    return [f"{base},MulticastAntennaBranch=S{s.id}-{k}" for k in range(1, n + 1)]


def carrier_id(c: Cell) -> str:
    return c.carrier_id or f"{c.id}_S:{c.sector}"


def cell_class(c: Cell) -> str:
    return "EUtranCellTDD" if c.duplex == "TDD" else "EUtranCellFDD"


def dl_earfcn(c: Cell) -> int | None:
    return c.earfcn if c.duplex == "TDD" else c.earfcn_dl


# ================================================================================================ checks
def problems(eq: EquipmentIn | None, lte: LteIn | None) -> list[dict]:
    out = []

    def err(where, text, level="error"):
        out.append({"level": level, "field": where, "text": text})
    sectors = {s.id: s for s in (eq.sectors if eq else [])}
    if eq:
        if len(sectors) != len(eq.sectors):
            err("sectors", "A sector id is used twice.")
        ports = [s.bb_port for s in eq.sectors]
        for p in sorted({p for p in ports if ports.count(p) > 1}):
            err("sectors", f"Baseband RI port {p} is used by more than one sector.")
        for s in eq.sectors:
            w = f"sectors.{s.id}"
            if s.bb_port not in BB_RI_PORTS:
                err(w, f"Baseband RI port {s.bb_port}: the 5216 has A to F.")
            if s.kind == "radio":
                if len(s.rf_ports) not in (1, 2, 4, 8):
                    err(w, "A radio sector uses 1, 2, 4 or 8 RF ports.")
                if len(set(s.rf_ports)) != len(s.rf_ports):
                    err(w, "An RF port is listed twice.")
            else:
                if not s.dots:
                    err(w, "An IRU sector needs at least one Radio Dot.")
                if any(not 1 <= d <= 8 for d in s.dots) or len(set(s.dots)) != len(s.dots):
                    err(w, "Radio Dots sit on RDI ports 1 to 8 of the IRU, one Dot per port.")
    if lte:
        if not 0 <= lte.enb_id <= 1048575:
            err("lte.enb_id", "The eNB id is 0 to 1048575.")
        if not (lte.mcc.isdigit() and len(lte.mcc) == 3):
            err("lte.mcc", "The MCC is 3 digits.")
        if not (lte.mnc.isdigit() and len(lte.mnc) in (2, 3)):
            err("lte.mnc", "The MNC is 2 or 3 digits.")
        if not lte.mmes:
            err("lte.mmes", "No MME: the cells cannot reach the core.", "warning")
        for m in lte.mmes:
            for ip in (m.ip1, m.ip2):
                if ip:
                    try:
                        ipaddress.ip_address(ip)
                    except ValueError:
                        err(f"lte.mmes.{m.id}", f"'{ip}' is not an IP address.")
            if not m.ip1:
                err(f"lte.mmes.{m.id}", f"MME {m.id} has no address.")
        ids = [c.id for c in lte.cells]
        if len(set(ids)) != len(ids):
            err("lte.cells", "A cell id is used twice.")
        cids = [c.cell_id for c in lte.cells]
        if len(set(cids)) != len(cids):
            err("lte.cells", "Two cells have the same cell id (cellId must be unique in the eNodeB).")
        for c in lte.cells:
            w = f"lte.cells.{c.id}"
            if c.bandwidth not in BANDWIDTHS:
                err(w, "Bandwidth 1.4, 3, 5, 10, 15 or 20 MHz.")
            if c.duplex == "TDD":
                if c.earfcn is None or not 36000 <= c.earfcn <= 262143:
                    err(w, "A TDD EARFCN is 36000 to 262143.")
                if c.bandwidth == 1.4 or c.bandwidth == 3:
                    err(w, "TDD cells are 5, 10, 15 or 20 MHz.")
                if not 0 <= c.subframe_assignment <= 6:
                    err(w, "Subframe assignment 0 to 6.")
                if c.special_subframe is not None and not 0 <= c.special_subframe <= 9:
                    err(w, "Special subframe pattern 0 to 9.")
            else:
                if c.earfcn_dl is None or not (0 <= c.earfcn_dl <= 17999 or 46590 <= c.earfcn_dl <= 262143):
                    err(w, "An FDD downlink EARFCN is 0 to 17999 or 46590 to 262143.")
                if c.earfcn_ul is None or not (c.earfcn_ul == 0 or 18000 <= c.earfcn_ul <= 35999
                                               or 46590 <= c.earfcn_ul <= 262143):
                    err(w, "An FDD uplink EARFCN is 18000 to 35999 or 46590 to 262143 (0: downlink only).")
            if not 0 <= c.cell_id <= 255:
                err(w, "The cell id is 0 to 255.")
            if not 0 <= c.pci <= 503:
                err(w, "The PCI is 0 to 503.")
            if not 0 <= c.tac <= 65535:
                err(w, "The TAC is 0 to 65535.")
            if c.rach_root is not None and not 0 <= c.rach_root <= 837:
                err(w, "The RACH root sequence is 0 to 837.")
            s = sectors.get(c.sector)
            if eq and s is None:
                err(w, f"Cell {c.id} is on sector {c.sector}, which is not defined.")
            elif s is not None:
                nb = len(branches(s))
                if c.tx > nb or c.rx > nb:
                    err(w, f"Sector {s.id} has {nb} antenna branches; cell {c.id} wants {c.tx}T{c.rx}R.")
        pcis = [c.pci for c in lte.cells]
        for p in sorted({p for p in pcis if pcis.count(p) > 1}):
            err("lte.cells", f"PCI {p} is used by more than one cell.", "warning")
    return out


# ================================================================================================ plans
def build_equipment(eq: EquipmentIn, bb: str) -> GenFile:
    f = GenFile("SiteEquipment.xml", "siteEquipment", "Site Equipment: baseband, radios, antenna branches, sectors")
    s1 = f.session("1.1.0")
    bbdn = f"Equipment=1,FieldReplaceableUnit={bb}"
    s1.rpc(MID_BASIC).mo(bbdn, comment="The baseband unit", administrativeState="UNLOCKED")

    r = s1.rpc(MID_FRU)
    r.stub(bbdn)
    for s in eq.sectors:
        r.mo(f"{bbdn},RiPort={s.bb_port}")
    for s in eq.sectors:
        if s.kind == "radio":
            fru = f"Equipment=1,FieldReplaceableUnit={radio_fru(s)}"
            r.mo(fru, comment=f"Radio unit for sector {s.id} ({len(s.rf_ports)} RF ports)",
                 administrativeState="UNLOCKED", isSharedWithExternalMe=False)
            for p in sorted(s.rf_ports):
                r.mo(f"{fru},RfPort={p}", administrativeState="UNLOCKED")
            r.mo(f"{fru},RiPort={s.data_port}")
        else:
            iru = f"Equipment=1,FieldReplaceableUnit={iru_fru(s)}"
            r.mo(iru, comment=f"IRU and Radio Dots for sector {s.id}", administrativeState="UNLOCKED",
                 isSharedWithExternalMe=False)
            if s.iru_fan_alarm:
                r.mo(f"{iru},AlarmPort=1", alarmSlogan="Fan_failure", normallyOpen=False)
            r.mo(f"{iru},RiPort={s.data_port}")
            for d in s.dots:
                r.mo(f"{iru},RdiPort={d}",
                     remoteRdiPortRef=f"ManagedElement=1,Equipment=1,FieldReplaceableUnit={dot_fru(s, d)},RdiPort=1")
            for d in s.dots:
                dot = f"Equipment=1,FieldReplaceableUnit={dot_fru(s, d)}"
                r.mo(dot)
                r.mo(f"{dot},RdiPort=1", remoteRdiPortRef=f"ManagedElement=1,{iru},RdiPort={d}")
                for t in range(1, DOT_TRANSCEIVERS[s.dot_branches] + 1):
                    r.mo(f"{dot},Transceiver={t}")

    r = s1.rpc(MID_AUG)
    for s in eq.sectors:
        aug = f"Equipment=1,AntennaUnitGroup={aug_of(s)}"
        if s.kind == "radio":
            r.mo(aug, comment=f"Antenna unit group for sector {s.id}")
            n = len(s.rf_ports)
            for k in range(1, (n + 1) // 2 + 1):
                asu = f"{aug},AntennaUnit=1,AntennaSubunit=S{s.id}-{k}"
                for p in (1, 2) if n > 1 else (1,):
                    r.mo(f"{asu},AuPort={p}")
            for i, port in enumerate(s.rf_ports, 1):
                asu = f"{aug},AntennaUnit=1,AntennaSubunit=S{s.id}-{(i + 1) // 2}"
                r.mo(f"{aug},RfBranch=S{s.id}-{i}", auPortRef=[f"ManagedElement=1,{asu},AuPort={2 - i % 2}"],
                     rfPortRef=f"ManagedElement=1,Equipment=1,FieldReplaceableUnit={radio_fru(s)},RfPort={port}")
        else:
            r.mo(aug, comment=f"Antenna unit group for sector {s.id} (Radio Dots)")
            for k in range(1, DOT_TRANSCEIVERS[s.dot_branches] * 2 + 1):
                t = (k + 1) // 2
                r.mo(f"{aug},MulticastAntennaBranch=S{s.id}-{k}",
                     transceiverRef=[f"ManagedElement=1,Equipment=1,FieldReplaceableUnit={dot_fru(s, d)},Transceiver={t}"
                                     for d in s.dots])

    r = s1.rpc(MID_RILINK)
    for s in eq.sectors:
        far = radio_fru(s) if s.kind == "radio" else iru_fru(s)
        r.mo(f"Equipment=1,RiLink=S{s.id}-1",
             riPortRef1=f"ManagedElement=1,{bbdn},RiPort={s.bb_port}",
             riPortRef2=f"ManagedElement=1,Equipment=1,FieldReplaceableUnit={far},RiPort={s.data_port}")

    r = s1.rpc(MID_SEF)
    for s in eq.sectors:
        br = branches(s)
        if s.kind == "iru":      # odd branches first, the usual order for Dots
            br = br[0::2] + br[1::2]
        label = s.label or (f"Sector configured with {len(s.rf_ports)} branch radio" if s.kind == "radio"
                            else "Sector configured with IRU")
        r.mo(f"NodeSupport=1,SectorEquipmentFunction={s.id}", comment=f"Sector {s.id}",
             administrativeState="UNLOCKED", rfBranchRef=br, userLabel=label)
    return f


def build_lte(lte: LteIn, eq: EquipmentIn | None, address_dn: str | None) -> list[GenFile]:
    f = GenFile("LteRadioNetwork.xml", "nodeConfiguration", "LTE radio network: eNodeB, S1, MMEs, carriers and cells")
    s = f.session("1.2.0")
    enb = "ENodeBFunction=1"
    s.rpc(MID_ENB).mo(enb, eNodeBPlmnId={"mcc": int(lte.mcc), "mnc": int(lte.mnc), "mncLength": len(lte.mnc)},
                      eNBId=lte.enb_id)
    if address_dn:
        r = s.rpc(MID_SCTP)
        r.mo("Transport=1,SctpProfile=LTE")
        r.mo("Transport=1,SctpEndpoint=LTE", portNumber=36422, sctpProfile="ManagedElement=1,Transport=1,SctpProfile=LTE",
             localIpAddress=[address_dn])
        r.mo(enb, upIpAddressRef=address_dn, sctpRef="ManagedElement=1,Transport=1,SctpEndpoint=LTE")
    if lte.mmes:
        r = s.rpc(MID_MME)
        for m in lte.mmes:
            if not m.ip1:
                continue
            r.mo(f"{enb},TermPointToMme={m.id}", administrativeState="UNLOCKED", ipAddress1=m.ip1, ipAddress2=m.ip2 or None)
    freqs: dict[int, list[str]] = {}
    for c in lte.cells:
        e = dl_earfcn(c)
        if e is not None:
            freqs.setdefault(e, []).append(c.id)
    if freqs:
        r = s.rpc(MID_FREQ)
        for e, cells in freqs.items():
            r.mo(f"{enb},EUtraNetwork=1,EUtranFrequency={e}", arfcnValueEUtranDl=e)
    sectors = {x.id: x for x in (eq.sectors if eq else [])}
    if lte.cells:
        r = s.rpc(MID_CELLS)
        for c in lte.cells:
            sec = sectors.get(c.sector)
            br = branches(sec) if sec else []
            r.mo(f"{enb},SectorCarrier={carrier_id(c)}", comment="Create SectorCarrier" if c is lte.cells[0] else None,
                 sectorFunctionRef=f"ManagedElement=1,NodeSupport=1,SectorEquipmentFunction={c.sector}",
                 noOfTxAntennas=c.tx, noOfRxAntennas=c.rx,
                 rfBranchRxRef=br[:c.rx] or None, rfBranchTxRef=br[:c.tx] or None,
                 configuredMaxTxPower=c.max_tx_power)
        for c in lte.cells:
            bw = BANDWIDTHS.get(c.bandwidth, int(c.bandwidth * 1000))
            common = {"administrativeState": "LOCKED", "cellId": c.cell_id, "physicalLayerCellIdGroup": c.pci // 3,
                      "physicalLayerSubCellId": c.pci % 3, "tac": c.tac}
            dn = f"{enb},{cell_class(c)}={c.id}"
            ref = [f"ManagedElement=1,{enb},SectorCarrier={carrier_id(c)}"]
            if c.duplex == "TDD":
                r.mo(dn, comment="Create Cells" if c is lte.cells[0] else None, earfcn=c.earfcn, **common,
                     channelBandwidth=bw, sectorCarrierRef=ref, rachRootSequence=c.rach_root,
                     subframeAssignment=c.subframe_assignment, specialSubframePattern=c.special_subframe)
            else:
                extra = {"isDlOnly": True, "cellBarred": "BARRED"} if c.earfcn_ul == 0 else {}
                r.mo(dn, comment="Create Cells" if c is lte.cells[0] else None, earfcndl=c.earfcn_dl,
                     earfcnul=c.earfcn_ul, **common, ulChannelBandwidth=bw, dlChannelBandwidth=bw,
                     sectorCarrierRef=ref, rachRootSequence=c.rach_root, **extra)
            e = dl_earfcn(c)
            r.mo(f"{dn},EUtranFreqRelation={e}",
                 eutranFrequencyRef=f"ManagedElement=1,{enb},EUtraNetwork=1,EUtranFrequency={e}")
    out = [f]
    if lte.unlock_file and lte.cells:
        u = GenFile("LteCellUnlock.xml", "unlockCell", "Unlock the LTE cells (run when the site is ready to radiate)")
        r = u.session("1.1.0").rpc(MID_UNLOCK)
        for c in lte.cells:
            r.mo(f"{enb},{cell_class(c)}={c.id}", comment="Unlock Cells" if c is lte.cells[0] else None,
                 administrativeState="UNLOCKED")
        out.append(u)
    return out
