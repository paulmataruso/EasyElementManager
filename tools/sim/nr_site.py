#!/usr/bin/env python3
"""Write a simulated NR (5G) site as a JSON overlay for simulation mode (backend/app/node.py, EEM_SIMULATE).

Development and tests only: lets the NR tasks, the configuration-file import and the NR views be exercised on a node
that has no gNodeB, without writing anything to it. The overlay follows what the app's own NR wizard creates (the
same classes, DN naming and attributes) and adds neighbours so the neighbour and removal tasks have something to act
on. When the backend loads it, every MO is checked against the node's model (class path, attribute names, mandatory
attributes, value encoding); problems are listed under /api/status -> simulation.errors.

Usage:  python3 tools/sim/nr_site.py OUT.json [--plmn 315-010] [--sef-a ...] [--sef-b ...]
Defaults fit the lab Baseband 5216: an n2 FDD cell on SectorEquipmentFunction=2 (Radio Dot) and an n48 TDD cell on
SectorEquipmentFunction=1 (Radio 2208 B48), transport on Router=UP AddressIPv4=1, EN-DC anchored on EUtranCellTDD=1.
The gNodeB's X2 endpoint gets an address of its own (AddressIPv4=NR, --x2-ip): the eNodeB dials a gNodeB on X2AP port
36422, which its own endpoint already binds on the node's address.
"""
from __future__ import annotations

import argparse
import json

ME = "ManagedElement=1"


# NRFrequency SMTC (model defaults). They are part of its RDN: arfcn-scs-periodicity-offset-duration, because
# NRNetwork.simpleNRFreqSmtc is false on a new site.
SMTC = {"smtcPeriodicity": 20, "smtcOffset": 0, "smtcDuration": 5}
# The LTE side's GUtranSyncSignalFrequency with its model defaults (window at subframes 18-22 of a 20 ms period, so it
# catches an SSB burst at the start of the frame), named arfcn-scs like the app's tasks and wizard name it.
LTE_SMTC = {"smtcPeriodicity": 20, "smtcOffset": 18, "smtcDuration": 5}


def site(plmn: str, sef_a: str, sef_b: str, addr: str, sctp_profile: str, enb: str, anchor: str, enb_id: int,
         node_ip: str, x2_ip: str = "10.0.2.56/24") -> dict:
    mcc, mnc = plmn.split("-")
    gnb, glen = 1001, 24
    p_gnb = {"mcc": mcc, "mnc": mnc}                                   # GNBDU / GNBCUCP / GNBCUUP PLMNId
    p_lte = {"mcc": int(mcc), "mnc": int(mnc), "mncLength": len(mnc)}  # Lrat PLMN
    T = f"{ME},Transport=1"
    du, cucp, cuup = f"{ME},GNBDUFunction=1", f"{ME},GNBCUCPFunction=1", f"{ME},GNBCUUPFunction=1"
    du_er, cu_er, up_er = f"{du},EndpointResource=1", f"{cucp},EndpointResource=1", f"{cuup},EndpointResource=1"
    net = f"{cucp},NRNetwork=1"
    # cells: (id, sef, band, arfcnDL, arfcnUL, bw, scs, ssb arfcn, pci, tac, duplex)
    cells = [("1", sef_a, 2, 388000, 372000, 20, 15, 388090, 101, 1, "FDD"),
             ("2", sef_b, 48, 640000, 640000, 20, 30, 639936, 102, 1, "TDD")]
    mos: dict[str, dict] = {}

    def add(dn: str, **a):
        mos[dn] = a

    # transport: SCTP endpoints for F1 (the CU-CP listens on 38472, the DU dials from 38473), NG, Xn, and the gNodeB's
    # X2 on its own address at the X2AP port
    x2_addr = f"{addr.rsplit(',', 1)[0]},AddressIPv4=NR"
    add(x2_addr, address=x2_ip, userLabel="gNodeB X2 (simulated)")
    for name, port, at in (("F1_NRDU", 38473, addr), ("F1_NRCUCP", 38472, addr), ("NG", 38412, addr),
                           ("X2_GNB", 36422, x2_addr), ("XN", 38422, addr)):
        add(f"{T},SctpEndpoint={name}", localIpAddress=[at], portNumber=port, sctpProfile=sctp_profile)
    # gNodeB-DU
    add(du, gNBId=gnb, gNBIdLength=glen, gNBDUId=1, gNBDUName=f"gNB{gnb}-DU", endpointResourceRef=du_er,
        userLabel="Simulated gNodeB")
    add(du_er)
    add(f"{du_er},LocalSctpEndpoint=F1", interfaceUsed="F1", sctpEndpointRef=f"{T},SctpEndpoint=F1_NRDU")
    add(f"{du_er},LocalIpEndpoint=F1", addressRef=[addr], interfaceList=["F1"])
    add(f"{du},TermPointToGNBCUCP=1", ipv4Address=node_ip, administrativeState="UNLOCKED",
        operationalState="ENABLED")
    for cid, sef, band, dl, ul, bw, scs, ssb, pci, tac, dup in cells:
        sc = f"{du},NRSectorCarrier={cid}"
        add(sc, arfcnDL=dl, arfcnUL=ul, bSChannelBwDL=bw, bSChannelBwUL=bw, configuredMaxTxPower=100 if band == 2 else 20000,
            txDirection="DL_AND_UL", sectorEquipmentFunctionRef=sef, administrativeState="UNLOCKED",
            operationalState="ENABLED")
        add(f"{du},NRCellDU={cid}", administrativeState="UNLOCKED", operationalState="ENABLED", cellState="ACTIVE",
            serviceState="IN_SERVICE", cellLocalId=int(cid), nRPCI=pci, nRTAC=tac, pLMNIdList=[p_gnb],
            nRSectorCarrierRef=[sc], ssbFrequency=ssb, subCarrierSpacing=scs, ssbSubCarrierSpacing=scs,
            ssbPeriodicity=20, secondaryCellOnly=False, userLabel=f"Simulated n{band} cell", bandList=[band])
    # gNodeB-CU-CP
    add(cucp, gNBId=gnb, gNBIdLength=glen, pLMNId=p_gnb, gNBCUName=f"gNB{gnb}-CU", endpointResourceRef=cu_er,
        userLabel="Simulated gNodeB")
    add(cu_er)
    for iface, sctp in (("F1", "F1_NRCUCP"), ("NG", "NG"), ("X2", "X2_GNB"), ("XN", "XN")):
        add(f"{cu_er},LocalSctpEndpoint={iface}", interfaceUsed=iface, sctpEndpointRef=f"{T},SctpEndpoint={sctp}")
    add(f"{cucp},TermPointToAmf=1", ipv4Address1="10.0.51.40", defaultAmf=True, administrativeState="UNLOCKED",
        operationalState="ENABLED")
    add(net)
    freqs = {}
    for cid, sef, band, dl, ul, bw, scs, ssb, pci, tac, dup in cells:
        f = f"{net},NRFrequency={ssb}-{scs}-{SMTC['smtcPeriodicity']}-{SMTC['smtcOffset']}-{SMTC['smtcDuration']}"
        freqs[cid] = f
        add(f, arfcnValueNRDl=ssb, smtcScs=scs, **SMTC)
        add(f"{cucp},NRCellCU={cid}", cellLocalId=int(cid), nRFrequencyRef=f, userLabel=f"Simulated n{band} cell")
    # a neighbour gNodeB over Xn with one cell, and NR-NR relations (each own cell to the other and to the neighbour)
    ext = f"{net},ExternalGNBCUCPFunction={mcc}{mnc}-2002"
    add(ext, gNBId=2002, gNBIdLength=glen, pLMNId=p_gnb)
    add(f"{ext},TermPointToGNodeB=1", ipv4Address="10.0.2.60", administrativeState="UNLOCKED")
    add(f"{ext},ExternalNRCellCU=2002-1", cellLocalId=1, nRFrequencyRef=freqs["1"], nRPCI=201, nRTAC=1, plmnIdList=[p_gnb])
    for cid in ("1", "2"):
        cu = f"{cucp},NRCellCU={cid}"
        for oid in ("1", "2"):
            fr = f"{cu},NRFreqRelation={oid}"
            if fr not in mos:
                add(fr, nRFrequencyRef=freqs[oid])
        other = "2" if cid == "1" else "1"
        add(f"{cu},NRCellRelation={other}", nRCellRef=f"{cucp},NRCellCU={other}", nRFreqRelationRef=f"{cu},NRFreqRelation={other}")
    add(f"{cucp},NRCellCU=1,NRCellRelation=2002-1", nRCellRef=f"{ext},ExternalNRCellCU=2002-1",
        nRFreqRelationRef=f"{cucp},NRCellCU=1,NRFreqRelation=1")
    # NR -> LTE: the co-sited eNodeB modelled under EUtraNetwork, and a relation from the n48 cell to its LTE cell
    eu = f"{cucp},EUtraNetwork=1"
    add(eu)
    add(f"{eu},EUtranFrequency=55990", arfcnValueEUtranDl=55990)
    xe = f"{eu},ExternalENodeBFunction={mcc}{mnc}-{enb_id}"
    add(xe, eNodeBId=enb_id)
    add(f"{xe},TermPointToENodeB=1", administrativeState="UNLOCKED")
    add(f"{xe},ExternalEUtranCell={enb_id}-1", eUtranFrequencyRef=f"{eu},EUtranFrequency=55990")
    add(f"{cucp},NRCellCU=2,EUtranFreqRelation=55990", eUtranFrequencyRef=f"{eu},EUtranFrequency=55990")
    add(f"{cucp},NRCellCU=2,EUtranCellRelation={enb_id}-1", neighborCellRef=f"{xe},ExternalEUtranCell={enb_id}-1")
    # gNodeB-CU-UP
    add(cuup, gNBId=gnb, gNBIdLength=glen, pLMNIdList=[p_gnb], endpointResourceRef=up_er, userLabel="Simulated gNodeB")
    add(up_er)
    add(f"{up_er},LocalIpEndpoint=1", addressRef=[addr], interfaceList=["NG", "S1", "X2", "F1"])
    # EN-DC, LTE side: the anchor eNodeB knows the gNodeB and its n48 cell
    gnet = f"{enb},GUtraNetwork=1"
    ssf = f"{gnet},GUtranSyncSignalFrequency=639936-30"
    xg = f"{gnet},ExternalGNodeBFunction={mcc}{mnc}-{gnb}"
    add(gnet)
    add(ssf, arfcn=639936, smtcScs=30, band=48, **LTE_SMTC)
    add(xg, gNodeBId=gnb, gNodeBIdLength=glen, gNodeBPlmnId=p_lte)
    add(f"{xg},TermPointToGNB=1", ipAddress=x2_ip.split("/")[0], administrativeState="UNLOCKED")
    xc = f"{xg},ExternalGUtranCell={gnb}-2"
    add(xc, localCellId=2, physicalLayerCellIdGroup=102 // 3, physicalLayerSubCellId=102 % 3, gUtranSyncSignalFrequencyRef=ssf,
        nRTAC=1, plmnIdList=[p_lte])
    rel = f"{anchor},GUtranFreqRelation=639936-30"
    add(rel, gUtranSyncSignalFrequencyRef=ssf)
    add(f"{rel},GUtranCellRelation={gnb}-2", neighborCellRef=xc)
    return {"note": "Simulated NR site (tools/sim/nr_site.py): development and tests only", "mos": mos}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("out")
    ap.add_argument("--plmn", default="315-010")
    ap.add_argument("--sef-a", default=f"{ME},NodeSupport=1,SectorEquipmentFunction=2")
    ap.add_argument("--sef-b", default=f"{ME},NodeSupport=1,SectorEquipmentFunction=1")
    ap.add_argument("--addr", default=f"{ME},Transport=1,Router=UP,InterfaceIPv4=1,AddressIPv4=1")
    ap.add_argument("--sctp-profile", default=f"{ME},Transport=1,SctpProfile=LTE")
    ap.add_argument("--enb", default=f"{ME},ENodeBFunction=1")
    ap.add_argument("--anchor", default=f"{ME},ENodeBFunction=1,EUtranCellTDD=1")
    ap.add_argument("--enb-id", type=int, default=666)
    ap.add_argument("--node-ip", default="10.0.2.55", help="the node's own address (F1 terminates on it)")
    ap.add_argument("--x2-ip", default="10.0.2.56/24", help="address/prefix created for the gNodeB's X2 endpoint")
    a = ap.parse_args()
    data = site(a.plmn, a.sef_a, a.sef_b, a.addr, a.sctp_profile, a.enb, a.anchor, a.enb_id, a.node_ip, a.x2_ip)
    with open(a.out, "w") as f:
        json.dump(data, f, indent=1)
    print(f"{len(data['mos'])} simulated MOs -> {a.out}")


if __name__ == "__main__":
    main()
