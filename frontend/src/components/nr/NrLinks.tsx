// Radio page, "NR links": every NR control-plane link (NG, F1, E1, Xn, X2 both ways) with its peer, the remote and local
// addresses and its states (owned by nr-b).
import React from 'react'
import { Row } from '../../api'
import { I } from '../../icons'
import { LockButtons } from '../Quick'
import { Card, ErrorBox, Spinner, State } from '../ui'
import { NCol, NTable } from './NTable'
import { byDn, dash, firstRef, MoLink, parentOf, rid, sctpText, Spec, Tables, TaskLink, useNrTables } from './nrdata'
import '../../styles/nr-net.css'

const ST = ['administrativeState', 'operationalState', 'availabilityStatus']
const SPEC: Spec = {
  amf: ['GNBCUCP:TermPointToAmf', ['amfName', 'ipv4Address1', 'ipv4Address2', 'domainName', 'usedIpAddress', 'defaultAmf', ...ST]],
  f1du: ['GNBDU:TermPointToGNBCUCP', ['ipv4Address', 'gNBCUName', 'usedIpAddress', ...ST]],
  f1cu: ['GNBCUCP:TermPointToGNBDU', ['gNBDUId', 'gNBDUName', 'usedIpAddress', 'operationalState', 'availabilityStatus']],
  e1: ['GNBCUCP:TermPointToGNBCUUP', ['gNBCUUPId', 'gNBCUUPName', 'usedIpAddress', 'operationalState', 'availabilityStatus']],
  xn: ['GNBCUCP:TermPointToGNodeB', ['ipv4Address', 'usedIpAddress', ...ST]],
  x2cu: ['GNBCUCP:TermPointToENodeB', ['upIpAddress', ...ST]],
  x2lte: ['Lrat:TermPointToGNB', ['ipAddress', 'domainName', 'usedIpAddress', ...ST]],
  xg: ['GNBCUCP:ExternalGNBCUCPFunction', ['gNBId']],
  xe: ['GNBCUCP:ExternalENodeBFunction', ['eNodeBId']],
  xgl: ['Lrat:ExternalGNodeBFunction', ['gNodeBId']],
  cucp: ['GNBCUCP:GNBCUCPFunction', ['gNBId']],
  lse: ['GNBCUCP:LocalSctpEndpoint', ['interfaceUsed', 'sctpEndpointRef']],
  dulse: ['GNBDU:LocalSctpEndpoint', ['interfaceUsed', 'sctpEndpointRef']],
  enb: ['Lrat:ENodeBFunction', ['eNBId', 'sctpRef', 'sctpEndcX2Ref']],
  sctp: ['RtnSctp:SctpEndpoint', ['localIpAddress', 'portNumber']],
  addr: ['RtnL3InterfaceIPv4:AddressIPv4', ['address']],
}

type L = { iface: string; side: string; row: Row; peer: React.ReactNode; remote: React.ReactNode; local: string; task?: [string, string] }

const ips = (...v: any[]) => {
  const l = v.flat().filter((x) => x !== null && x !== undefined && x !== '')
  return l.length ? <span className="stack" style={{ gap: 1 }}>{l.map((x) => <span key={String(x)} className="mono small">{String(x)}</span>)}</span> : null
}

function links(t: Tables): { rows: L[]; lse: Record<string, string> } {
  const lse: Record<string, string> = {}
  for (const x of t.lse || []) lse[String(x.attributes.interfaceUsed)] = sctpText(t, firstRef(x.attributes.sctpEndpointRef))
  const duF1 = (t.dulse || []).find((x) => x.attributes.interfaceUsed === 'F1')
  const enb = t.enb?.[0]
  const xg = byDn(t.xg), xe = byDn(t.xe), xgl = byDn(t.xgl)
  const ownGnb = t.cucp?.[0]?.attributes.gNBId
  const rows: L[] = []
  for (const r of t.amf || []) {
    const a = r.attributes
    rows.push({ iface: 'NG', side: 'CU-CP → AMF', row: r, local: lse.NG || '', task: ['amf-change', 'Change…'],
      peer: <>{a.amfName || `AMF ${rid(r.dn)}`}{a.defaultAmf && <span className="pill nrn-pill">default</span>}</>,
      remote: ips(a.ipv4Address1, a.ipv4Address2, a.domainName) })
  }
  for (const r of t.f1du || []) rows.push({ iface: 'F1', side: 'DU → CU-CP', row: r, local: duF1 ? sctpText(t, firstRef(duF1.attributes.sctpEndpointRef)) : '',
    peer: r.attributes.gNBCUName || 'CU-CP', remote: ips(r.attributes.ipv4Address) })
  for (const r of t.f1cu || []) rows.push({ iface: 'F1', side: 'CU-CP → DU', row: r, local: lse.F1 || '',
    peer: r.attributes.gNBDUName || `DU ${r.attributes.gNBDUId ?? rid(r.dn)}`, remote: ips(r.attributes.usedIpAddress) })
  for (const r of t.e1 || []) rows.push({ iface: 'E1', side: 'CU-CP → CU-UP', row: r, local: lse.E1 || '',
    peer: r.attributes.gNBCUUPName || `CU-UP ${r.attributes.gNBCUUPId ?? rid(r.dn)}`, remote: ips(r.attributes.usedIpAddress) })
  for (const r of t.xn || []) rows.push({ iface: 'Xn', side: 'CU-CP → gNodeB', row: r, local: lse.XN || '', task: ['gnb-neighbour-remove', 'Remove…'],
    peer: `gNB ${xg[parentOf(r.dn)]?.attributes.gNBId ?? rid(parentOf(r.dn))}`, remote: ips(r.attributes.ipv4Address) })
  for (const r of t.x2cu || []) rows.push({ iface: 'X2', side: 'CU-CP → eNodeB', row: r, local: lse.X2 || '', task: ['nr-lte-neighbour-remove', 'Remove…'],
    peer: `eNB ${xe[parentOf(r.dn)]?.attributes.eNodeBId ?? rid(parentOf(r.dn))}`,
    remote: <span className="faint small" title="TermPointToENodeB has no address attribute: the eNodeB sets the link up.">set up by the eNodeB</span> })
  for (const r of t.x2lte || []) {
    const g = xgl[parentOf(r.dn)]?.attributes.gNodeBId
    rows.push({ iface: 'X2', side: 'eNodeB → gNodeB', row: r, local: enb ? sctpText(t, firstRef(enb.attributes.sctpEndcX2Ref) || firstRef(enb.attributes.sctpRef)) : '',
      task: ['gnb-neighbour-remove', 'Remove…'],
      peer: <>gNB {g ?? rid(parentOf(r.dn))}{ownGnb !== undefined && g === ownGnb && <span className="pill nrn-pill">this node (EN-DC)</span>}</>,
      remote: ips(r.attributes.ipAddress, r.attributes.domainName) })
  }
  return { rows, lse }
}

const IFACES: [string, string, string][] = [['NG', 'NG', 'AMF'], ['F1', 'F1', 'DU / CU-CP'], ['XN', 'Xn', 'gNodeB'], ['X2', 'X2', 'eNodeB']]

export default function NrLinks() {
  const r = useNrTables(SPEC)
  if (r.error) return <ErrorBox error={r.error} onRetry={r.reload} />
  if (!r.data) return <Spinner label="Reading the NR links…" />
  const t = r.data.t
  const { rows, lse } = links(t)
  const has = (i: string) => rows.some((x) => x.iface === i)
  const cols: NCol<L>[] = [
    { key: 'i', label: 'Interface', render: (x) => <span className="nrn-if"><b>{x.iface}</b><span className="faint small">{x.side}</span></span> },
    { key: 'p', label: 'Peer', render: (x) => <MoLink dn={x.row.dn}>{x.peer}</MoLink> },
    { key: 'r', label: 'Remote', render: (x) => dash(x.remote) },
    { key: 'l', label: 'Local endpoint', render: (x) => (x.local ? <span className="mono small">{x.local}</span> : <span className="faint small">none</span>) },
    { key: 'a', label: 'Admin', render: (x) => <State v={x.row.attributes.administrativeState} /> },
    { key: 'o', label: 'Operational', render: (x) => <State v={x.row.attributes.operationalState} /> },
    { key: 'v', label: 'Availability', render: (x) => <State v={x.row.attributes.availabilityStatus} /> },
    { key: 'x', label: 'Actions', right: true, render: (x) => (
      <span className="row nowrap nrn-acts">
        {x.task && <TaskLink task={x.task[0]} target={x.row.dn}>{x.task[1]}</TaskLink>}
        <LockButtons row={x.row} reload={r.reload} />
      </span>
    ) },
  ]
  return (
    <div className="stack nrn">
      {r.data.failed.length > 0 && <div className="callout warn"><I.alertTri /><div>Could not read {r.data.failed.join(', ')}: those links are left out.</div></div>}
      <div className="nrn-bar">
        <span className="muted small grow">{rows.length} link{rows.length === 1 ? '' : 's'} · admin and operational state per termination point</span>
        <TaskLink task="amf-add" primary><I.plus /> AMF…</TaskLink>
        <TaskLink task="ng-address">NG local address…</TaskLink>
      </div>
      <Card flush title="NR links" meta={`${rows.length}`}>
        <NTable label="NR links" cols={cols} rows={rows} rowKey={(x) => x.row.dn} empty="No NR termination points on this node." />
      </Card>
      <Card title={<span title="GNBCUCP EndpointResource / LocalSctpEndpoint, by interfaceUsed">CU-CP local endpoints</span>}>
        <div className="nrn-eps">
          {IFACES.map(([k, label, peer]) => (
            <div key={k} className="nrn-ep">
              <span className="nrn-if"><b>{label}</b><span className="faint small">towards {peer}</span></span>
              {lse[k] ? <span className="mono small">{lse[k]}</span> : <span className="faint small">no local endpoint</span>}
              {!has(label) && <span className="faint small">no link</span>}
            </div>
          ))}
        </div>
        {!has('NG') && <div className="callout nrn-gap"><I.info /><div className="grow">NG: no AMF is configured, so the gNodeB has no core network for SA.</div><TaskLink task="amf-add">Add an AMF…</TaskLink></div>}
      </Card>
    </div>
  )
}
