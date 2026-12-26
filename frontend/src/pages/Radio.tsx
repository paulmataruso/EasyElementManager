import React, { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, q, Row } from '../api'
import { I } from '../icons'
import { useEvents, useStatus } from '../store'
import { Card, ErrorBox, Spinner, Tabs, useAsync } from '../components/ui'
import { ActionButtons, Col, MoTable } from '../components/Mo'
import { LockButtons } from '../components/Quick'
import { ValueView } from '../components/Value'
import NrWizard, { NrLicencePanel } from '../components/NrWizard'
import NrNeighbours from '../components/nr/NrNeighbours'
import NrLinks from '../components/nr/NrLinks'
import '../styles/nr.css'
import { RadiosOf } from '../components/gear/Radios'

// ------------------------------------------------------------------ renderers
const bw = (v: any) => (v ? `${v / 1000} MHz` : '—')
const mhz = (v: any) => (v === null || v === undefined ? '—' : `${v} MHz`)
const khzToMhz = (v: any) => (v === null || v === undefined ? '—' : `${(v / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} MHz`)
const mwToW = (v: any) => (v === null || v === undefined ? '—' : `${(v / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} W`)
const pci = (_: any, r: Row) => {
  const a = r.attributes
  return a.physicalLayerCellIdGroup === null || a.physicalLayerCellIdGroup === undefined ? '—' : a.physicalLayerCellIdGroup * 3 + (a.physicalLayerSubCellId || 0)
}
const plmn = (v: any) => (v && typeof v === 'object' ? `${v.mcc}-${v.mnc}` : '—')
const plmns = (v: any) => (Array.isArray(v) && v.length ? v.map(plmn).join(', ') : '—')
const lteMnc = (v: any) => (v ? `${v.mcc}-${String(v.mnc).padStart(v.mncLength || 2, '0')}` : '—')
const ssb = (v: any) => (v === 0 ? <span className="muted">auto</span> : v ?? '—')
const compact = (v: any) => <ValueView value={v} compact />
/** List of MO refs shown by their last n RDNs (full DN on hover). */
const refsShort = (n: number) => (v: any) => {
  const l = (Array.isArray(v) ? v : v ? [v] : []).map(String)
  if (!l.length) return <span className="faint">—</span>
  return <span className="stack" style={{ gap: 1 }}>{l.map((d) => <span key={d} className="mono small" title={d}>{d.split(',').slice(-n).join(',')}</span>)}</span>
}
/** "Band48: full on all    " -> chips "n48", "n77 partial" */
function bands(v: any, prefix: string) {
  const list = (Array.isArray(v) ? v : []).map((s: string) => String(s).trim()).filter(Boolean)
  if (!list.length) return <span className="faint">—</span>
  return (
    <span className="nr-bands">
      {list.map((s: string) => {
        const m = /^Band\s*([\w ]+?):\s*(\w+)/i.exec(s)
        return <span key={s} className={`nr-band ${m && m[2] !== 'full' ? 'partial' : ''}`} title={s}>{m ? `${prefix}${m[1]}${m[2] !== 'full' ? ' ' + m[2] : ''}` : s}</span>
      })}
    </span>
  )
}

const adm = { attr: 'administrativeState', label: 'Admin' }
const op = { attr: 'operationalState', label: 'Operational' }
const avail = { attr: 'availabilityStatus', label: 'Availability' }

// ------------------------------------------------------------------ table specs
type TSpec = { cls: string; title: string; cols: Col[]; lock?: boolean; actions?: boolean | string[]; note?: React.ReactNode }
type Section = { title?: string; hint?: string; nr?: boolean; tables: TSpec[] }
/** view: a summary component instead of class tables; count: the classes its tab badge counts */
type TabSpec = { id: string; label: string; nr?: boolean; sections: Section[]; view?: React.ComponentType; count?: string[] }

const LTE_FDD: TSpec = { cls: 'Lrat:EUtranCellFDD', title: 'LTE FDD cells', lock: true, actions: true, cols: [
  adm, op, avail,
  { attr: 'cellId', num: true }, { attr: 'tac', label: 'TAC', num: true }, { attr: 'physicalLayerCellIdGroup', label: 'PCI', num: true, render: pci }, { attr: 'physicalLayerSubCellId', label: 'Sub', num: true },
  { attr: 'earfcndl', label: 'EARFCN DL', num: true }, { attr: 'earfcnul', label: 'EARFCN UL', num: true },
  { attr: 'dlChannelBandwidth', label: 'DL BW', num: true, render: bw }, { attr: 'ulChannelBandwidth', label: 'UL BW', num: true, render: bw },
  { attr: 'cellRange', label: 'Range km', num: true }, { attr: 'userLabel' },
] }
const LTE_TDD: TSpec = { cls: 'Lrat:EUtranCellTDD', title: 'LTE TDD cells', lock: true, actions: true, cols: [
  adm, op, avail,
  { attr: 'cellId', num: true }, { attr: 'tac', label: 'TAC', num: true }, { attr: 'physicalLayerCellIdGroup', label: 'PCI', num: true, render: pci }, { attr: 'physicalLayerSubCellId', label: 'Sub', num: true },
  { attr: 'earfcn', label: 'EARFCN', num: true }, { attr: 'channelBandwidth', label: 'BW', num: true, render: bw },
  { attr: 'subframeAssignment', label: 'SF assign', num: true }, { attr: 'specialSubframePattern', label: 'SSF', num: true },
  { attr: 'cellRange', label: 'Range km', num: true }, { attr: 'userLabel' },
] }
const NR_DU_CELL: TSpec = { cls: 'GNBDU:NRCellDU', title: 'NR cells (DU)', lock: true, actions: true, cols: [
  adm, op, { attr: 'cellState', label: 'Cell state' }, { attr: 'serviceState', label: 'Service' },
  { attr: 'cellLocalId', label: 'Local id', num: true }, { attr: 'nRPCI', label: 'PCI', num: true }, { attr: 'nRTAC', label: 'TAC', num: true }, { attr: 'nCI', label: 'NCI', num: true },
  { attr: 'ssbFrequency', label: 'SSB ARFCN', num: true, render: ssb }, { attr: 'ssbFrequencyAutoSelected', label: 'SSB in use', num: true },
  { attr: 'bandList', label: 'Bands', render: (v) => (Array.isArray(v) && v.length ? v.map((b) => `n${b}`).join(', ') : '—') },
  { attr: 'subCarrierSpacing', label: 'SCS kHz', num: true }, { attr: 'secondaryCellOnly', label: 'NSA only' },
  { attr: 'pLMNIdList', label: 'PLMNs', render: plmns }, { attr: 'nRSectorCarrierRef', label: 'Carrier' }, { attr: 'userLabel' },
] }
const NR_CU_CELL: TSpec = { cls: 'GNBCUCP:NRCellCU', title: 'NR cells (CU-CP)', cols: [
  { attr: 'cellState', label: 'Cell state' }, { attr: 'serviceState', label: 'Service' }, { attr: 'cellLocalId', label: 'Local id', num: true }, { attr: 'nCI', label: 'NCI', num: true },
  { attr: 'nRTAC', label: 'TAC', num: true }, { attr: 'pLMNIdList', label: 'PLMNs', render: plmns }, { attr: 'nRFrequencyRef', label: 'NR frequency' },
  { attr: 'pSCellCapable', label: 'PSCell capable' }, { attr: 'userLabel' },
] }

const TABS: TabSpec[] = [
  { id: 'cells', label: 'Cells', sections: [
    { title: 'LTE', tables: [LTE_FDD, LTE_TDD] },
    { title: 'NR', nr: true, tables: [NR_DU_CELL, NR_CU_CELL] },
  ] },
  { id: 'carriers', label: 'Carriers & equipment', sections: [
    { tables: [
      { cls: 'Lrat:SectorCarrier', title: 'LTE sector carriers', cols: [
        op, { attr: 'availabilityStatus' }, { attr: 'configuredMaxTxPower', label: 'Max Tx (mW)', num: true }, { attr: 'maximumTransmissionPower', label: 'Max Tx (dBm)', num: true },
        { attr: 'noOfTxAntennas', label: 'Tx ant', num: true }, { attr: 'noOfRxAntennas', label: 'Rx ant', num: true }, { attr: 'sectorFunctionRef', label: 'Sector equipment' }, { attr: 'reservedBy', label: 'Used by' },
      ] },
      { cls: 'GNBDU:NRSectorCarrier', title: 'NR sector carriers', lock: true, cols: [
        adm, op, avail, { attr: 'arfcnDL', label: 'ARFCN DL', num: true }, { attr: 'arfcnUL', label: 'ARFCN UL', num: true },
        { attr: 'frequencyDL', label: 'Freq DL', num: true, render: khzToMhz }, { attr: 'bSChannelBwDL', label: 'BW DL', num: true, render: mhz }, { attr: 'bSChannelBwUL', label: 'BW UL', num: true, render: mhz },
        { attr: 'configuredMaxTxPower', label: 'Max Tx', num: true, render: mwToW }, { attr: 'maxTransmissionPower', label: 'Tx in use', num: true, render: mwToW },
        { attr: 'txDirection', label: 'Direction' }, { attr: 'sectorEquipmentFunctionRef', label: 'Sector equipment' }, { attr: 'reservedBy', label: 'Used by' },
      ] },
      { cls: 'RmeSectorEquipmentFunction:SectorEquipmentFunction', title: 'Sector equipment functions', lock: true, cols: [
        { attr: 'rfBranchRef', label: 'Radio', render: (_v, row) => <RadiosOf dn={row.dn} kind="sector" /> },
        adm, op, { attr: 'eUtranFqBands', label: 'LTE bands', render: (v) => bands(v, 'B') }, { attr: 'nRFqBands', label: 'NR bands', render: (v) => bands(v, 'n') },
        { attr: 'availableHwOutputPower', label: 'HW power', num: true, render: mwToW }, { attr: 'configuredOutputPower', label: 'Configured', num: true, render: mwToW },
        { attr: 'mixedModeRadio', label: 'Shared radio' }, { attr: 'rfBranchRef', label: 'RF branches', render: refsShort(2) }, { attr: 'reservedBy', label: 'Used by', render: refsShort(1) },
      ] },
    ] },
  ] },
  { id: 'enb', label: 'eNodeB', sections: [
    { tables: [
      { cls: 'Lrat:ENodeBFunction', title: 'eNodeB function', actions: true, cols: [
        { attr: 'eNBId', label: 'eNB Id', num: true }, { attr: 'eNodeBPlmnId', label: 'PLMN', render: lteMnc },
        { attr: 'sctpRef', label: 'SCTP' }, { attr: 'upIpAddressRef', label: 'User-plane IP' }, { attr: 'userLabel' },
      ] },
      { cls: 'Lrat:TermPointToMme', title: 'S1 — MME connections', lock: true, cols: [
        adm, op, { attr: 'availabilityStatus' }, { attr: 'mmeName', label: 'MME' },
        { attr: 'ipAddress1', label: 'IP 1' }, { attr: 'ipAddress2', label: 'IP 2' }, { attr: 'usedIpAddress', label: 'In use' }, { attr: 'servedPlmnListLTERelated', label: 'Served PLMNs', render: compact },
      ] },
      { cls: 'Lrat:TermPointToENB', title: 'X2 — neighbour eNodeBs', lock: true, cols: [adm, op, { attr: 'ipAddress' }, { attr: 'usedIpAddress', label: 'In use' }] },
    ] },
  ] },
  { id: 'gnb', label: 'gNodeB', nr: true, sections: [
    { tables: [
      { cls: 'GNBDU:GNBDUFunction', title: 'gNodeB-DU function', actions: true, cols: [
        { attr: 'gNBId', label: 'gNB Id', num: true }, { attr: 'gNBIdLength', label: 'Id bits', num: true }, { attr: 'gNBDUId', label: 'DU Id', num: true }, { attr: 'gNBDUName', label: 'Name' },
        { attr: 'dUpLMNId', label: 'PLMN', render: plmn }, { attr: 'activeF1Link', label: 'F1 link' }, { attr: 'endpointResourceRef', label: 'Endpoints' },
        { attr: 'dlBbCapacityNet', label: 'DL BB Mbps', num: true }, { attr: 'release', label: 'Release' }, { attr: 'userLabel' },
      ] },
      { cls: 'GNBCUCP:GNBCUCPFunction', title: 'gNodeB-CU-CP function', actions: true, cols: [
        { attr: 'gNBId', label: 'gNB Id', num: true }, { attr: 'gNBIdLength', label: 'Id bits', num: true }, { attr: 'gNBCUName', label: 'Name' }, { attr: 'pLMNId', label: 'PLMN', render: plmn },
        { attr: 'endpointResourceRef', label: 'Endpoints' }, { attr: 'noOfSupportedNRCellCU', label: 'Max cells', num: true }, { attr: 'release', label: 'Release' }, { attr: 'userLabel' },
      ] },
      { cls: 'GNBCUUP:GNBCUUPFunction', title: 'gNodeB-CU-UP function', actions: true, cols: [
        { attr: 'gNBId', label: 'gNB Id', num: true }, { attr: 'gNBIdLength', label: 'Id bits', num: true }, { attr: 'pLMNIdList', label: 'PLMNs', render: plmns },
        { attr: 'endpointResourceRef', label: 'Endpoints' }, { attr: 'release', label: 'Release' }, { attr: 'userLabel' },
      ] },
    ] },
  ] },
  { id: 'nrif', label: 'NR interfaces', nr: true, sections: [
    { title: 'gNodeB-DU', hint: 'F1 towards the CU-CP and the DU endpoints', tables: [
      { cls: 'GNBDU:TermPointToGNBCUCP', title: 'F1 — CU-CP connection', lock: true, cols: [adm, op, avail, { attr: 'ipv4Address', label: 'CU-CP IPv4' }, { attr: 'ipv6Address', label: 'CU-CP IPv6' }, { attr: 'gNBCUName', label: 'CU name' }, { attr: 'usedIpAddress', label: 'In use' }] },
      { cls: 'GNBDU:EndpointResource', title: 'DU endpoint resources', cols: [{ attr: 'userLabel' }, { attr: 'reservedBy', label: 'Used by' }] },
      { cls: 'GNBDU:LocalSctpEndpoint', title: 'DU local SCTP endpoints', cols: [{ attr: 'interfaceUsed', label: 'Interface' }, { attr: 'sctpEndpointRef', label: 'SCTP endpoint' }] },
      { cls: 'GNBDU:LocalIpEndpoint', title: 'DU local IP endpoints', cols: [{ attr: 'interfaceList', label: 'Interfaces' }, { attr: 'addressRef', label: 'Address' }] },
    ] },
    { title: 'gNodeB-CU-CP', hint: 'F1, NG (AMF), Xn (gNodeB) and X2 (eNodeB) control plane', tables: [
      { cls: 'GNBCUCP:TermPointToGNBDU', title: 'F1 — DU connections', lock: true, cols: [adm, op, avail, { attr: 'gNBDUId', label: 'DU Id', num: true }, { attr: 'gNBDUName', label: 'DU name' }, { attr: 'usedIpAddress', label: 'In use' }] },
      { cls: 'GNBCUCP:TermPointToGNBCUUP', title: 'E1 — CU-UP connections', cols: [op, avail, { attr: 'gNBCUUPId', label: 'CU-UP Id', num: true }, { attr: 'gNBCUUPName', label: 'CU-UP name' }, { attr: 'usedIpAddress', label: 'In use' }] },
      { cls: 'GNBCUCP:TermPointToAmf', title: 'NG — AMF connections', lock: true, cols: [
        adm, op, avail, { attr: 'amfName', label: 'AMF' }, { attr: 'ipv4Address1', label: 'IP 1' }, { attr: 'ipv4Address2', label: 'IP 2' }, { attr: 'domainName', label: 'Domain' },
        { attr: 'usedIpAddress', label: 'In use' }, { attr: 'defaultAmf', label: 'Default' }, { attr: 'pLMNIdList', label: 'PLMNs', render: plmns }, { attr: 'relativeCapacity', label: 'Capacity', num: true },
      ] },
      { cls: 'GNBCUCP:TermPointToGNodeB', title: 'Xn — neighbour gNodeBs', lock: true, cols: [adm, op, avail, { attr: 'ipv4Address', label: 'IPv4' }, { attr: 'ipv6Address', label: 'IPv6' }, { attr: 'upIpAddress', label: 'UP address' }, { attr: 'usedIpAddress', label: 'In use' }] },
      { cls: 'GNBCUCP:TermPointToENodeB', title: 'X2 — eNodeBs (EN-DC)', lock: true, cols: [adm, op, avail, { attr: 'upIpAddress', label: 'UP address' }, { attr: 'ipsecEpAddress', label: 'IPsec address' }] },
      { cls: 'GNBCUCP:EndpointResource', title: 'CU-CP endpoint resources', cols: [{ attr: 'userLabel' }, { attr: 'reservedBy', label: 'Used by' }] },
      { cls: 'GNBCUCP:LocalSctpEndpoint', title: 'CU-CP local SCTP endpoints', cols: [{ attr: 'interfaceUsed', label: 'Interface' }, { attr: 'sctpEndpointRef', label: 'SCTP endpoint' }] },
      { cls: 'GNBCUCP:LocalIpEndpoint', title: 'CU-CP local IP endpoints', cols: [{ attr: 'interfaceList', label: 'Interfaces' }, { attr: 'addressRef', label: 'Address' }] },
    ] },
    { title: 'gNodeB-CU-UP', hint: 'User plane: NG-U, Xn-U, S1-U and X2-U', tables: [
      { cls: 'GNBCUUP:EndpointResource', title: 'CU-UP endpoint resources', cols: [{ attr: 'userLabel' }, { attr: 'reservedBy', label: 'Used by' }] },
      { cls: 'GNBCUUP:LocalIpEndpoint', title: 'CU-UP local IP endpoints', cols: [{ attr: 'interfaceList', label: 'Interfaces' }, { attr: 'addressRef', label: 'Address' }] },
      { cls: 'GNBCUUP:EP_NgU', title: 'NG-U endpoints', cols: [{ attr: 'localEndPoint', label: 'Local' }, { attr: 'remoteEndPoint', label: 'Remote' }] },
      { cls: 'GNBCUUP:EP_XnU', title: 'Xn-U endpoints', cols: [{ attr: 'localEndPoint', label: 'Local' }, { attr: 'remoteEndPoint', label: 'Remote' }] },
      { cls: 'GNBCUUP:S1ULink', title: 'S1-U links', cols: [{ attr: 'localEndPoint', label: 'Local' }, { attr: 'remoteEndPoint', label: 'Remote' }, { attr: 'echoPeerStatus', label: 'Echo' }, { attr: 'monitoringStatus', label: 'Monitoring' }] },
      { cls: 'GNBCUUP:X2ULink', title: 'X2-U links', cols: [{ attr: 'localEndPoint', label: 'Local' }, { attr: 'remoteEndPoint', label: 'Remote' }, { attr: 'echoPeerStatus', label: 'Echo' }, { attr: 'monitoringStatus', label: 'Monitoring' }] },
    ] },
  ] },
  { id: 'nrmob', label: 'NR mobility', nr: true, sections: [
    { title: 'NR network', tables: [
      { cls: 'GNBCUCP:NRNetwork', title: 'NR networks', actions: true, cols: [{ attr: 'simpleNRFreqSmtc', label: 'Simple SMTC' }] },
      { cls: 'GNBCUCP:NRFrequency', title: 'NR frequencies', cols: [
        { attr: 'arfcnValueNRDl', label: 'SSB ARFCN', num: true }, { attr: 'smtcScs', label: 'SCS kHz', num: true }, { attr: 'gscn', label: 'GSCN', num: true },
        { attr: 'bandList', label: 'Bands', render: compact }, { attr: 'smtcPeriodicity', label: 'SMTC period', num: true }, { attr: 'smtcOffset', label: 'SMTC offset', num: true },
        { attr: 'smtcDuration', label: 'SMTC dur.', num: true }, { attr: 'reservedBy', label: 'Used by' },
      ] },
      { cls: 'GNBCUCP:ExternalGNBCUCPFunction', title: 'External gNodeBs', cols: [{ attr: 'gNBId', label: 'gNB Id', num: true }, { attr: 'gNBIdLength', label: 'Id bits', num: true }, { attr: 'pLMNId', label: 'PLMN', render: plmn }, { attr: 'createdBy' }] },
      { cls: 'GNBCUCP:ExternalNRCellCU', title: 'External NR cells', cols: [
        { attr: 'cellLocalId', label: 'Local id', num: true }, { attr: 'nRPCI', label: 'PCI', num: true }, { attr: 'nRTAC', label: 'TAC', num: true }, { attr: 'nRFrequencyRef', label: 'NR frequency' },
        { attr: 'plmnIdList', label: 'PLMNs', render: plmns }, { attr: 'serviceState', label: 'Service' }, { attr: 'createdBy' },
      ] },
    ] },
    { title: 'NR relations', tables: [
      { cls: 'GNBCUCP:NRFreqRelation', title: 'NR frequency relations', cols: [
        { attr: 'nRFrequencyRef', label: 'NR frequency' }, { attr: 'cellReselectionPriority', label: 'Resel. prio', num: true }, { attr: 'qRxLevMin', num: true },
        { attr: 'threshXHighP', num: true }, { attr: 'threshXLowP', num: true }, { attr: 'tReselectionNR', label: 'tResel s', num: true },
      ] },
      { cls: 'GNBCUCP:NRCellRelation', title: 'NR cell relations', cols: [
        { attr: 'nRCellRef', label: 'Neighbour cell' }, { attr: 'nRFreqRelationRef', label: 'Frequency relation' }, { attr: 'isHoAllowed', label: 'HO allowed' },
        { attr: 'sCellCandidate', label: 'SCell' }, { attr: 'cellIndividualOffsetNR', label: 'CIO', num: true }, { attr: 'createdBy' },
      ] },
    ] },
    { title: 'LTE neighbours of NR cells', hint: 'GNBCUCP model: same class names as the LTE ones, different MIM', tables: [
      { cls: 'GNBCUCP:EUtraNetwork', title: 'E-UTRA networks', cols: [{ attr: 'userLabel' }] },
      { cls: 'GNBCUCP:EUtranFrequency', title: 'E-UTRAN frequencies', cols: [{ attr: 'arfcnValueEUtranDl', label: 'EARFCN DL', num: true }, { attr: 'freqBandList', label: 'Bands', render: compact }, { attr: 'reservedBy', label: 'Used by' }] },
      { cls: 'GNBCUCP:EUtranFreqRelation', title: 'E-UTRAN frequency relations', cols: [
        { attr: 'eUtranFrequencyRef', label: 'Frequency' }, { attr: 'cellReselectionPriority', label: 'Resel. prio', num: true }, { attr: 'connectedModeMobilityPrio', label: 'Conn. prio', num: true },
        { attr: 'threshXHighP', num: true }, { attr: 'threshXLowP', num: true }, { attr: 'voicePrio', label: 'Voice prio', num: true },
      ] },
      { cls: 'GNBCUCP:EUtranCellRelation', title: 'E-UTRAN cell relations', cols: [{ attr: 'neighborCellRef', label: 'Neighbour cell' }, { attr: 'isHoAllowed', label: 'HO allowed' }, { attr: 'cellIndividualOffset', label: 'CIO', num: true }, { attr: 'createdBy' }] },
      { cls: 'GNBCUCP:ExternalENodeBFunction', title: 'External eNodeBs', cols: [{ attr: 'eNodeBId', label: 'eNB Id', num: true }, { attr: 'pLMNId', label: 'PLMN', render: plmn }, { attr: 'userLabel' }] },
      { cls: 'GNBCUCP:ExternalEUtranCell', title: 'External E-UTRAN cells', cols: [
        op, { attr: 'cellLocalId', label: 'Local id', num: true }, { attr: 'physicalLayerCellId', label: 'PCI', num: true }, { attr: 'tac', label: 'TAC', num: true },
        { attr: 'earfcndl', label: 'EARFCN DL', num: true }, { attr: 'dlChannelBandwidth', label: 'DL BW', num: true, render: bw }, { attr: 'eUtranFrequencyRef', label: 'Frequency' },
      ] },
    ] },
  ] },
  { id: 'nrnbr', label: 'NR neighbours', nr: true, sections: [], view: NrNeighbours,
    count: ['GNBCUCP:NRCellRelation', 'GNBCUCP:EUtranCellRelation', 'Lrat:GUtranCellRelation'] },
  { id: 'nrlinks', label: 'NR links', nr: true, sections: [], view: NrLinks,
    count: ['GNBCUCP:TermPointToAmf', 'GNBDU:TermPointToGNBCUCP', 'GNBCUCP:TermPointToGNodeB', 'GNBCUCP:TermPointToENodeB', 'Lrat:TermPointToGNB'] },
  { id: 'endc', label: 'EN-DC (LTE side)', sections: [
    { title: 'eNodeB EN-DC settings', hint: 'EN-DC (NSA): the LTE cell is the anchor, the NR cell adds capacity through X2', tables: [
      { cls: 'Lrat:ENodeBFunction', title: 'eNodeB EN-DC parameters', cols: [
        { attr: 'sctpEndcX2Ref', label: 'EN-DC X2 SCTP' }, { attr: 'upEndcX2IpAddressRef', label: 'EN-DC X2-U address' }, { attr: 'endcX2IpAddrViaS1Active', label: 'X2 IP via S1' },
        { attr: 'endcPowerOffsetLte', label: 'Power offset dB', num: true }, { attr: 'endcSplitAllowedMoVoice', label: 'Split w/ voice' }, { attr: 'endcSplitAllowedNonDynPwrShUe', label: 'Split non-DPS UE' },
        { attr: 'endcDataUsageReportEnabled', label: 'Usage report' }, { attr: 'endcS1OverlapMode', label: 'S1 overlap' }, { attr: 'timePhaseSynchStateNR', label: 'Phase sync NR' },
      ] },
      { cls: 'Lrat:EUtranCellFDD', title: 'LTE FDD anchor cells', cols: [
        { attr: 'primaryUpperLayerInd', label: '5G indicator' }, { attr: 'upperLayerAutoConfEnabled', label: 'Auto indicator' }, { attr: 'endcAllowedPlmnList', label: 'EN-DC PLMNs', render: compact },
        { attr: 'nRResCoordPattern', label: 'NR coord. pattern' }, { attr: 'extGUtranCellRef', label: 'Shared NR cell' },
      ] },
      { cls: 'Lrat:EUtranCellTDD', title: 'LTE TDD anchor cells', cols: [
        { attr: 'primaryUpperLayerInd', label: '5G indicator' }, { attr: 'upperLayerAutoConfEnabled', label: 'Auto indicator' }, { attr: 'endcAllowedPlmnList', label: 'EN-DC PLMNs', render: compact },
        { attr: 'nRResCoordPattern', label: 'NR coord. pattern' }, { attr: 'extGUtranCellRef', label: 'Shared NR cell' },
      ] },
    ] },
    { title: 'NR neighbours of LTE cells', tables: [
      { cls: 'Lrat:GUtraNetwork', title: 'G-UTRA networks', cols: [{ attr: 'userLabel' }] },
      { cls: 'Lrat:GUtranSyncSignalFrequency', title: 'NR SSB frequencies', cols: [
        { attr: 'arfcn', label: 'SSB ARFCN', num: true }, { attr: 'band', num: true }, { attr: 'gscn', label: 'GSCN', num: true }, { attr: 'smtcScs', label: 'SCS kHz', num: true },
        { attr: 'smtcPeriodicity', label: 'SMTC period', num: true }, { attr: 'smtcOffset', label: 'SMTC offset', num: true }, { attr: 'smtcDuration', label: 'SMTC dur.', num: true }, { attr: 'reservedBy', label: 'Used by' },
      ] },
      { cls: 'Lrat:ExternalGNodeBFunction', title: 'External gNodeBs', cols: [{ attr: 'gNodeBId', label: 'gNB Id', num: true }, { attr: 'gNodeBIdLength', label: 'Id bits', num: true }, { attr: 'gNodeBPlmnId', label: 'PLMN', render: lteMnc }, { attr: 'createdBy' }] },
      { cls: 'Lrat:TermPointToGNB', title: 'X2 — gNodeBs (EN-DC)', lock: true, cols: [adm, op, avail, { attr: 'ipAddress', label: 'IPv4' }, { attr: 'domainName', label: 'Domain' }, { attr: 'usedIpAddress', label: 'In use' }, { attr: 'createdBy' }] },
      { cls: 'Lrat:ExternalGUtranCell', title: 'External NR cells', cols: [
        { attr: 'localCellId', label: 'Local id', num: true }, { attr: 'physicalLayerCellIdGroup', label: 'PCI', num: true, render: pci }, { attr: 'physicalLayerSubCellId', label: 'Sub', num: true },
        { attr: 'gUtranSyncSignalFrequencyRef', label: 'SSB frequency' }, { attr: 'cellState', label: 'Cell state' }, { attr: 'serviceStatus', label: 'Service' }, { attr: 'nRTAC', label: 'TAC', num: true }, { attr: 'createdBy' },
      ] },
      { cls: 'Lrat:GUtranFreqRelation', title: 'NR frequency relations', cols: [
        { attr: 'gUtranSyncSignalFrequencyRef', label: 'SSB frequency' }, { attr: 'cellReselectionPriority', label: 'Resel. prio', num: true }, { attr: 'endcB1MeasPriority', label: 'B1 prio', num: true },
        { attr: 'b1ThrRsrpFreqOffset', label: 'B1 RSRP offs.', num: true }, { attr: 'anrMeasOn', label: 'ANR' },
      ] },
      { cls: 'Lrat:GUtranCellRelation', title: 'NR cell relations', cols: [{ attr: 'neighborCellRef', label: 'Neighbour cell' }, { attr: 'isRemoveAllowed', label: 'ANR remove' }, { attr: 'essEnabled', label: 'ESS' }, { attr: 'createdBy' }] },
    ] },
  ] },
  { id: 'nbr', label: 'LTE neighbours', sections: [
    { tables: [
      { cls: 'Lrat:EUtranFreqRelation', title: 'Frequency relations', cols: [{ attr: 'eutranFrequencyRef', label: 'Frequency' }, { attr: 'cellReselectionPriority', label: 'Resel. prio', num: true }, { attr: 'qRxLevMin', num: true }, { attr: 'threshXHigh', num: true }, { attr: 'threshXLow', num: true }] },
      { cls: 'Lrat:EUtranCellRelation', title: 'Cell relations', cols: [{ attr: 'neighborCellRef', label: 'Neighbour cell' }, { attr: 'isHoAllowed', label: 'HO allowed' }, { attr: 'isRemoveAllowed', label: 'ANR remove' }, { attr: 'cellIndividualOffsetEUtran', label: 'CIO', num: true }, { attr: 'createdBy' }] },
      { cls: 'Lrat:EUtranFrequency', title: 'E-UTRAN frequencies', cols: [{ attr: 'arfcnValueEUtranDl', label: 'EARFCN DL', num: true }, { attr: 'freqBand', num: true }, { attr: 'userLabel' }] },
      { cls: 'Lrat:ExternalENodeBFunction', title: 'External eNodeBs', cols: [{ attr: 'eNBId', num: true }, { attr: 'eNodeBPlmnId', label: 'PLMN', render: lteMnc }, { attr: 'createdBy' }] },
    ] },
  ] },
]

const GNB_FUNCS = ['GNBDU:GNBDUFunction', 'GNBCUCP:GNBCUCPFunction', 'GNBCUUP:GNBCUUPFunction']
const ALL_CLASSES = Array.from(new Set([...GNB_FUNCS, ...TABS.flatMap((t) => [...t.sections.flatMap((s) => s.tables.map((x) => x.cls)), ...(t.count || [])])]))
const simple = (cls: string) => cls.slice(cls.indexOf(':') + 1)

/** Instance counts per (qualified) class, from the MO index: no node access. */
function useCounts() {
  const r = useAsync<Record<string, number>>(async () => {
    const pairs = await Promise.all(ALL_CLASSES.map((c) => api.get<string[]>(`/api/instances?${q({ cls: c })}`).then((l) => [c, l.length] as const).catch(() => [c, -1] as const)))
    return Object.fromEntries(pairs)
  }, [])
  useEvents((ev) => { if (ev.type === 'index') r.reload() })
  return r
}

// ------------------------------------------------------------------ page
export default function Radio() {
  const [sp, setSp] = useSearchParams()
  const counts = useCounts()
  const [wizard, setWizard] = useState(false)
  const c = counts.data || {}
  const nrDeployed = GNB_FUNCS.some((k) => (c[k] || 0) > 0)
  const tabId = sp.get('tab') || TABS[0].id
  const cur = TABS.find((t) => t.id === tabId) || TABS[0]
  const tabCount = (t: TabSpec) => {
    const seen = new Set<string>()
    let n = 0
    for (const cls of [...t.sections.flatMap((s) => s.tables.map((x) => x.cls)), ...(t.count || [])]) if (!seen.has(cls)) { seen.add(cls); n += Math.max(0, c[cls] || 0) }
    return n
  }
  const openWizard = () => setWizard(true)
  return (
    <div className="page">
      <div className="page-head">
        <div className="grow"><h1>Radio &amp; cells</h1><div className="sub">LTE and NR cells, sector carriers, gNodeB functions, interfaces, mobility and EN-DC</div></div>
        <button className={`btn ${nrDeployed ? '' : 'primary'}`} onClick={openWizard} disabled={!counts.data}>
          {nrDeployed ? <><I.plus /> Add NR cell…</> : <><I.wand /> Deploy NR…</>}
        </button>
      </div>
      <Card flush style={{ marginBottom: 14 }}>
        <Tabs value={cur.id} onChange={(t) => setSp({ tab: t })} tabs={TABS.map((t) => ({
          id: t.id,
          label: <span className="nr-tab">{t.label}{counts.data && <span className={`nr-tab-n ${tabCount(t) ? '' : 'zero'}`}>{tabCount(t)}</span>}</span>,
        }))} />
      </Card>
      {counts.error && <ErrorBox error={counts.error} onRetry={counts.reload} />}
      {!counts.data && !counts.error && <Spinner label="Reading the MO index…" />}
      {counts.data && (cur.nr && !nrDeployed ? <NrEmpty tab={cur} onDeploy={openWizard} /> : cur.view ? <cur.view /> : (
        <div className="stack">
          {cur.sections.map((s, i) => (
            <SectionView key={i} s={s} counts={c} nrDeployed={nrDeployed} onDeploy={openWizard} />
          ))}
        </div>
      ))}
      {wizard && <NrWizard onClose={() => setWizard(false)} />}
    </div>
  )
}

function SectionView({ s, counts, nrDeployed, onDeploy }: { s: Section; counts: Record<string, number>; nrDeployed: boolean; onDeploy: () => void }) {
  if (s.nr && !nrDeployed) {
    return (
      <div className="stack" style={{ gap: 8 }}>
        {s.title && <SectionHead title={s.title} hint={s.hint} />}
        <div className="callout nr-banner">
          <I.radio style={{ color: 'var(--accent-ink)' }} />
          <div className="grow">
            <b>No NR cells.</b> <span className="muted">This node has no gNodeB function yet. The model supports NR (GNBDU, GNBCUCP, GNBCUUP).</span>
          </div>
          <button className="btn primary sm" onClick={onDeploy}><I.wand /> Deploy NR…</button>
        </div>
      </div>
    )
  }
  // a table is shown when the index holds instances (or the count is unknown); the rest are listed compactly
  const shown = s.tables.filter((t) => counts[t.cls] !== 0)
  const absent = s.tables.filter((t) => counts[t.cls] === 0)
  return (
    <div className="stack" style={{ gap: 10 }}>
      {s.title && <SectionHead title={s.title} hint={s.hint} />}
      {shown.map((t) => <ClassTable key={t.cls + t.title} t={t} />)}
      {absent.length > 0 && (
        <div className="nr-absent" aria-label="Classes without instances">
          <span className="muted small">{shown.length ? 'Also, not configured:' : 'Not configured on this node:'}</span>
          {absent.map((t) => <span key={t.cls + t.title} className="pill" title={`${t.cls}: no instances`}>{t.title} <span className="faint mono">{simple(t.cls)}</span></span>)}
        </div>
      )}
    </div>
  )
}

const SectionHead = ({ title, hint }: { title: string; hint?: string }) => (
  <div className="nr-section-head"><h3>{title}</h3>{hint && <span className="faint small">{hint}</span>}</div>
)

function ClassTable({ t }: { t: TSpec }) {
  const qualified = t.cls.includes(':')
  // in simulation mode the simulated MOs exist only in the index: a live read would ask the node, which has none of them
  const { status } = useStatus()
  return (
    <div className="stack" style={{ gap: 6 }}>
      {t.note}
      <MoTable cls={t.cls} title={t.title} cols={t.cols} idLabel={simple(t.cls)} empty={`No ${simple(t.cls)} instances on this node`} live={!status?.simulation}
        // the backend resolves a qualified class without instances by its simple name: keep only rows of this MIM
        filter={qualified ? (r) => !(r as any).q || (r as any).q === t.cls : undefined}
        rowActions={t.lock || t.actions ? (r, reload) => (
          <span className="row nowrap" style={{ justifyContent: 'flex-end' }}>
            {t.actions && <ActionButtons dn={r.dn} cls={t.cls} only={Array.isArray(t.actions) ? t.actions : undefined} onDone={reload} />}
            {t.lock && <LockButtons row={r} reload={reload} />}
          </span>
        ) : undefined} />
    </div>
  )
}

function NrEmpty({ tab, onDeploy }: { tab: TabSpec; onDeploy: () => void }) {
  const classes = tab.view ? (tab.count || []).map(simple) : tab.sections.flatMap((s) => s.tables.map((t) => t.title))
  return (
    <Card>
      <div className="nr-empty">
        <div className="nr-empty-icon"><I.radio /></div>
        <div className="stack" style={{ gap: 10, minWidth: 0 }}>
          <h2>No NR (5G) configured on this node</h2>
          <p className="muted" style={{ margin: 0, maxWidth: 760 }}>
            The node's model supports NR (gNodeB-DU, CU-CP and CU-UP), but no gNodeB function exists yet. The {classes.length} tables of this tab
            ({classes.slice(0, 3).join(', ')}{classes.length > 3 ? ', …' : ''}) would all be empty.
          </p>
          <p className="muted" style={{ margin: 0, maxWidth: 760 }}>
            The NR wizard builds every MO a basic NR cell needs and <b>stages</b> them as pending changes. You review the NETCONF XML in the
            changeset drawer and commit yourself: nothing is sent to the node before that, and new cells start LOCKED.
          </p>
          <div className="row"><button className="btn primary" onClick={onDeploy}><I.wand /> Deploy NR…</button></div>
          <NrLicencePanel compact />
        </div>
      </div>
    </Card>
  )
}
