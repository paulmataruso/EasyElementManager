// Radio page, "NR neighbours": each own NR cell with its NR and LTE relations, the neighbour gNodeBs and eNodeBs with
// their cells, and the NR relations of the LTE cells (owned by nr-b).
import React from 'react'
import { Row } from '../../api'
import { I } from '../../icons'
import { Card, ErrorBox, Spinner, State } from '../ui'
import { NCol, NTable } from './NTable'
import { byDn, dash, firstRef, MoLink, parentOf, plmnTxt, rid, Spec, Tables, TaskLink, under, useNrTables } from './nrdata'
import '../../styles/nr-net.css'

const SPEC: Spec = {
  du: ['GNBDU:NRCellDU', ['cellLocalId', 'nRPCI', 'nRTAC', 'userLabel']],
  cu: ['GNBCUCP:NRCellCU', ['cellLocalId', 'nRTAC', 'nRFrequencyRef']],
  cucp: ['GNBCUCP:GNBCUCPFunction', ['gNBId', 'gNBIdLength', 'pLMNId']],
  nrf: ['GNBCUCP:NRFrequency', ['arfcnValueNRDl', 'smtcScs']],
  nrfr: ['GNBCUCP:NRFreqRelation', ['nRFrequencyRef', 'cellReselectionPriority']],
  nrcr: ['GNBCUCP:NRCellRelation', ['nRCellRef', 'nRFreqRelationRef', 'isHoAllowed', 'sCellCandidate']],
  xg: ['GNBCUCP:ExternalGNBCUCPFunction', ['gNBId', 'gNBIdLength', 'pLMNId']],
  xc: ['GNBCUCP:ExternalNRCellCU', ['cellLocalId', 'nRPCI', 'nRTAC', 'nRFrequencyRef']],
  xn: ['GNBCUCP:TermPointToGNodeB', ['ipv4Address', 'administrativeState', 'operationalState']],
  euf: ['GNBCUCP:EUtranFrequency', ['arfcnValueEUtranDl']],
  eufr: ['GNBCUCP:EUtranFreqRelation', ['eUtranFrequencyRef', 'cellReselectionPriority']],
  eucr: ['GNBCUCP:EUtranCellRelation', ['neighborCellRef', 'isHoAllowed']],
  xe: ['GNBCUCP:ExternalENodeBFunction', ['eNodeBId', 'pLMNId']],
  xec: ['GNBCUCP:ExternalEUtranCell', ['cellLocalId', 'physicalLayerCellId', 'tac', 'eUtranFrequencyRef']],
  x2: ['GNBCUCP:TermPointToENodeB', ['administrativeState', 'operationalState']],
  enb: ['Lrat:ENodeBFunction', ['eNBId']],
  ltf: ['Lrat:EUtranCellFDD', ['cellId', 'userLabel']],
  ltt: ['Lrat:EUtranCellTDD', ['cellId', 'userLabel']],
  gsf: ['Lrat:GUtranSyncSignalFrequency', ['arfcn', 'smtcScs']],
  gfr: ['Lrat:GUtranFreqRelation', ['gUtranSyncSignalFrequencyRef', 'cellReselectionPriority']],
  gcr: ['Lrat:GUtranCellRelation', ['neighborCellRef']],
  xgl: ['Lrat:ExternalGNodeBFunction', ['gNodeBId', 'gNodeBPlmnId']],
  xgc: ['Lrat:ExternalGUtranCell', ['localCellId', 'physicalLayerCellIdGroup', 'physicalLayerSubCellId', 'gUtranSyncSignalFrequencyRef', 'nRTAC']],
}

const yesNo = (v: any) => (v === true ? 'yes' : v === false ? <span className="muted">no</span> : dash(null))

/** Everything the view needs, joined once. */
function model(t: Tables) {
  const dn = Object.fromEntries(Object.entries(t).map(([k, rows]) => [k, byDn(rows)]))
  const du = Object.fromEntries((t.du || []).map((r) => [String(r.attributes.cellLocalId), r]))
  const ownGnb = t.cucp?.[0]?.attributes.gNBId
  const ownEnb = t.enb?.[0]?.attributes.eNBId
  const nrFreq = (d?: string | null) => {
    const f = d ? dn.nrf[d] : null
    return f ? `${f.attributes.arfcnValueNRDl} · ${f.attributes.smtcScs} kHz` : d ? rid(d) : '—'
  }
  const earfcn = (d?: string | null) => (d ? dn.euf[d]?.attributes.arfcnValueEUtranDl ?? rid(d) : '—')
  const ownCell = (cu: Row) => ({ cu, du: du[String(cu.attributes.cellLocalId)] as Row | undefined })
  /** An NR cell a relation points at: one of ours, or an external one. */
  const nrTarget = (d: string) => {
    const x = dn.xc[d]
    if (x) {
      const g = dn.xg[parentOf(d)]
      return { label: `gNB ${g?.attributes.gNBId ?? rid(parentOf(d))} · cell ${x.attributes.cellLocalId ?? rid(d)}`, pci: x.attributes.nRPCI, tac: x.attributes.nRTAC, freq: nrFreq(x.attributes.nRFrequencyRef), own: false }
    }
    const cu = dn.cu[d]
    if (cu) {
      const o = ownCell(cu)
      return { label: `this gNodeB · cell ${cu.attributes.cellLocalId ?? rid(d)}`, pci: o.du?.attributes.nRPCI, tac: cu.attributes.nRTAC ?? o.du?.attributes.nRTAC, freq: nrFreq(cu.attributes.nRFrequencyRef), own: true }
    }
    return { label: rid(d) || '?', pci: null, tac: null, freq: '—', own: false, missing: true }
  }
  const lteTarget = (d: string) => {
    const x = dn.xec[d]
    const e = dn.xe[parentOf(d)]
    return x
      ? { label: `eNB ${e?.attributes.eNodeBId ?? rid(parentOf(d))} · cell ${x.attributes.cellLocalId ?? rid(d)}`, pci: x.attributes.physicalLayerCellId, tac: x.attributes.tac, earfcn: earfcn(x.attributes.eUtranFrequencyRef) }
      : { label: rid(d) || '?', pci: null, tac: null, earfcn: '—', missing: true }
  }
  /** Own NR cells with relations pointing at a given external cell. */
  const relatedFrom = (cellDn: string, rels: Row[], attr: string) =>
    Array.from(new Set(rels.filter((r) => firstRef(r.attributes[attr]) === cellDn)   // NRCellRelation / EUtranCellRelation are children of NRCellCU
      .map((r) => String(dn.cu[parentOf(r.dn)]?.attributes.cellLocalId ?? rid(parentOf(r.dn))))))
  return { dn, ownGnb, ownEnb, nrFreq, earfcn, ownCell, nrTarget, lteTarget, relatedFrom }
}

export default function NrNeighbours() {
  const r = useNrTables(SPEC)
  if (r.error) return <ErrorBox error={r.error} onRetry={r.reload} />
  if (!r.data) return <Spinner label="Reading the NR neighbour relations…" />
  const t = r.data.t
  const m = model(t)
  const cells = [...(t.cu || [])].sort((a, b) => (a.attributes.cellLocalId ?? 0) - (b.attributes.cellLocalId ?? 0))
  const lteCells = [...(t.ltf || []), ...(t.ltt || [])]
  return (
    <div className="stack nrn">
      {r.data.failed.length > 0 && <div className="callout warn"><I.alertTri /><div>Could not read {r.data.failed.join(', ')}: those parts are left out.</div></div>}
      <div className="nrn-bar">
        <span className="muted small grow">
          {cells.length} NR cell{cells.length === 1 ? '' : 's'} · {(t.nrcr || []).length} NR and {(t.eucr || []).length} LTE relations ·{' '}
          {(t.xg || []).length} neighbour gNodeB{(t.xg || []).length === 1 ? '' : 's'} · {(t.xe || []).length} neighbour eNodeB{(t.xe || []).length === 1 ? '' : 's'}
        </span>
        <TaskLink task="xn-neighbour" primary><I.plus /> Neighbour gNodeB…</TaskLink>
        <TaskLink task="nr-lte-neighbour"><I.plus /> LTE neighbours…</TaskLink>
      </div>

      <Head title="Own NR cells" hint="The relations each NR cell measures and hands over to" />
      {!cells.length && <div className="nrn-none">No NR cells (NRCellCU) on this node.</div>}
      <div className="nrn-grid">
        {cells.map((cu) => <OwnCell key={cu.dn} cu={cu} t={t} m={m} />)}
      </div>

      <Head title="Neighbour gNodeBs" hint="Xn neighbours of the CU-CP and the NR cells they serve" />
      {!(t.xg || []).length && <div className="nrn-none">No neighbour gNodeBs (ExternalGNBCUCPFunction). <TaskLink task="xn-neighbour">Add one…</TaskLink></div>}
      {(t.xg || []).map((g) => <ExtGnb key={g.dn} g={g} t={t} m={m} />)}

      <Head title="LTE neighbours of the NR cells" hint="eNodeBs and LTE cells the NR cells know (CU-CP EUtraNetwork)" />
      {!(t.xe || []).length && <div className="nrn-none">No LTE neighbours (CU-CP ExternalENodeBFunction). <TaskLink task="nr-lte-neighbour">Add them…</TaskLink></div>}
      {(t.xe || []).map((e) => <ExtEnb key={e.dn} e={e} t={t} m={m} />)}

      <Head title="NR relations of the LTE cells" hint="EN-DC and idle-mode NR neighbours of each LTE cell (GUtranCellRelation)" />
      <LteToNr t={t} m={m} lteCells={lteCells} />
    </div>
  )
}

const Head = ({ title, hint }: { title: string; hint?: string }) => (
  <div className="nr-section-head"><h3>{title}</h3>{hint && <span className="faint small">{hint}</span>}</div>
)

type M = ReturnType<typeof model>

function OwnCell({ cu, t, m }: { cu: Row; t: Tables; m: M }) {
  const o = m.ownCell(cu)
  const nr = under(t.nrcr, cu.dn)
  const lte = under(t.eucr, cu.dn)
  const nrCols: NCol<Row>[] = [
    { key: 'n', label: 'Neighbour', render: (r) => { const x = m.nrTarget(firstRef(r.attributes.nRCellRef) || ''); return <MoLink dn={r.dn}>{x.label}{x.missing && <span className="faint"> (missing)</span>}</MoLink> } },
    { key: 'pci', label: 'PCI', num: true, render: (r) => dash(m.nrTarget(firstRef(r.attributes.nRCellRef) || '').pci) },
    { key: 'tac', label: 'TAC', num: true, render: (r) => dash(m.nrTarget(firstRef(r.attributes.nRCellRef) || '').tac) },
    { key: 'f', label: 'SSB · SCS', render: (r) => m.nrTarget(firstRef(r.attributes.nRCellRef) || '').freq },
    { key: 'ho', label: 'Handover', render: (r) => yesNo(r.attributes.isHoAllowed) },
    { key: 'sc', label: 'SCell', render: (r) => dash(r.attributes.sCellCandidate) },
  ]
  const lteCols: NCol<Row>[] = [
    { key: 'n', label: 'Neighbour', render: (r) => { const x = m.lteTarget(firstRef(r.attributes.neighborCellRef) || ''); return <MoLink dn={r.dn}>{x.label}{x.missing && <span className="faint"> (missing)</span>}</MoLink> } },
    { key: 'pci', label: 'PCI', num: true, render: (r) => dash(m.lteTarget(firstRef(r.attributes.neighborCellRef) || '').pci) },
    { key: 'tac', label: 'TAC', num: true, render: (r) => dash(m.lteTarget(firstRef(r.attributes.neighborCellRef) || '').tac) },
    { key: 'e', label: 'EARFCN', num: true, render: (r) => m.lteTarget(firstRef(r.attributes.neighborCellRef) || '').earfcn },
    { key: 'ho', label: 'Handover', render: (r) => yesNo(r.attributes.isHoAllowed) },
  ]
  const freqs = [
    ...under(t.nrfr, cu.dn).map((f) => ({ dn: f.dn, txt: `NR ${m.nrFreq(firstRef(f.attributes.nRFrequencyRef))}`, prio: f.attributes.cellReselectionPriority })),
    ...under(t.eufr, cu.dn).map((f) => ({ dn: f.dn, txt: `LTE ${m.earfcn(firstRef(f.attributes.eUtranFrequencyRef))}`, prio: f.attributes.cellReselectionPriority })),
  ]
  return (
    <Card flush className="nrn-cell"
      title={<MoLink dn={cu.dn}>NR cell {cu.attributes.cellLocalId ?? rid(cu.dn)}</MoLink>}
      meta={<span className="nrn-meta">
        {o.du?.attributes.userLabel && <span>{o.du.attributes.userLabel}</span>}
        <span>PCI {dash(o.du?.attributes.nRPCI)}</span><span>TAC {dash(cu.attributes.nRTAC ?? o.du?.attributes.nRTAC)}</span>
        <span>SSB {m.nrFreq(firstRef(cu.attributes.nRFrequencyRef))}</span>
      </span>}>
      <div className="nrn-freqs">
        <span className="faint small">Frequencies</span>
        {freqs.length ? freqs.map((f) => <span key={f.dn} className="pill" title={f.dn}>{f.txt}{f.prio !== null && f.prio !== undefined && <span className="faint">prio {f.prio}</span>}</span>)
          : <span className="faint small">none</span>}
      </div>
      <div className="nrn-sub">NR neighbours <span className="faint">{nr.length}</span></div>
      <NTable label="NR neighbours" cols={nrCols} rows={nr} rowKey={(r) => r.dn} empty="No NR relations." />
      <div className="nrn-sub">LTE neighbours <span className="faint">{lte.length}</span></div>
      <NTable label="LTE neighbours" cols={lteCols} rows={lte} rowKey={(r) => r.dn} empty="No LTE relations." />
    </Card>
  )
}

function ExtGnb({ g, t, m }: { g: Row; t: Tables; m: M }) {
  const tp = under(t.xn, g.dn)
  const cells = under(t.xc, g.dn)
  const cols: NCol<Row>[] = [
    { key: 'c', label: 'Cell', render: (r) => <MoLink dn={r.dn}>cell {r.attributes.cellLocalId ?? rid(r.dn)}</MoLink> },
    { key: 'pci', label: 'PCI', num: true, render: (r) => dash(r.attributes.nRPCI) },
    { key: 'tac', label: 'TAC', num: true, render: (r) => (r.attributes.nRTAC === null || r.attributes.nRTAC === undefined
      ? <span className="faint" title="The model: 'If empty, Stand Alone is not supported.'">none (no SA)</span> : r.attributes.nRTAC) },
    { key: 'f', label: 'SSB · SCS', render: (r) => m.nrFreq(firstRef(r.attributes.nRFrequencyRef)) },
    { key: 'from', label: 'Neighbour of', render: (r) => { const l = m.relatedFrom(r.dn, t.nrcr || [], 'nRCellRef'); return l.length ? `NR cell ${l.join(', ')}` : <span className="faint">no relation</span> } },
  ]
  return (
    <Card flush
      title={<MoLink dn={g.dn}>gNB {g.attributes.gNBId ?? rid(g.dn)}</MoLink>}
      meta={<span className="nrn-meta"><span>PLMN {plmnTxt(g.attributes.pLMNId)}</span><span>{g.attributes.gNBIdLength ?? '?'}-bit ID</span></span>}
      actions={<TaskLink task="gnb-neighbour-remove" target={g.dn}><I.trash /> Remove…</TaskLink>}>
      <div className="nrn-link">
        <span className="faint small">Xn</span>
        {tp.length ? tp.map((x) => <span key={x.dn} className="row nowrap" style={{ gap: 6 }}>
          <MoLink dn={x.dn}>{x.attributes.ipv4Address || 'no address'}</MoLink><State v={x.attributes.administrativeState} /><State v={x.attributes.operationalState} />
        </span>) : <span className="faint small">no TermPointToGNodeB: no Xn link</span>}
      </div>
      <NTable label={`Cells of gNB ${g.attributes.gNBId}`} cols={cols} rows={cells} rowKey={(r) => r.dn} empty="No NR cells of this gNodeB are defined." />
    </Card>
  )
}

function ExtEnb({ e, t, m }: { e: Row; t: Tables; m: M }) {
  const tp = under(t.x2, e.dn)
  const cells = under(t.xec, e.dn)
  const own = m.ownEnb !== undefined && e.attributes.eNodeBId === m.ownEnb
  const cols: NCol<Row>[] = [
    { key: 'c', label: 'Cell', render: (r) => <MoLink dn={r.dn}>cell {r.attributes.cellLocalId ?? rid(r.dn)}</MoLink> },
    { key: 'pci', label: 'PCI', num: true, render: (r) => dash(r.attributes.physicalLayerCellId) },
    { key: 'tac', label: 'TAC', num: true, render: (r) => dash(r.attributes.tac) },
    { key: 'e', label: 'EARFCN', num: true, render: (r) => m.earfcn(firstRef(r.attributes.eUtranFrequencyRef)) },
    { key: 'from', label: 'Neighbour of', render: (r) => { const l = m.relatedFrom(r.dn, t.eucr || [], 'neighborCellRef'); return l.length ? `NR cell ${l.join(', ')}` : <span className="faint">no relation</span> } },
  ]
  return (
    <Card flush
      title={<MoLink dn={e.dn}>eNB {e.attributes.eNodeBId ?? rid(e.dn)}</MoLink>}
      meta={<span className="nrn-meta">{own && <span className="pill">this node's eNodeB</span>}<span>PLMN {e.attributes.pLMNId ? plmnTxt(e.attributes.pLMNId) : 'not set'}</span></span>}
      actions={<TaskLink task="nr-lte-neighbour-remove" target={e.dn}><I.trash /> Remove…</TaskLink>}>
      <div className="nrn-link">
        <span className="faint small">X2</span>
        {tp.length ? tp.map((x) => <span key={x.dn} className="row nowrap" style={{ gap: 6 }}>
          <MoLink dn={x.dn}>{rid(x.dn)}</MoLink><State v={x.attributes.administrativeState} /><State v={x.attributes.operationalState} />
        </span>) : <span className="faint small">no TermPointToENodeB: relations only</span>}
      </div>
      <NTable label={`Cells of eNB ${e.attributes.eNodeBId}`} cols={cols} rows={cells} rowKey={(r) => r.dn} empty="No LTE cells of this eNodeB are defined." />
    </Card>
  )
}

function LteToNr({ t, m, lteCells }: { t: Tables; m: M; lteCells: Row[] }) {
  const cell = byDn(lteCells)
  const gsf = byDn(t.gsf)
  const gfr = byDn(t.gfr)
  const xgc = byDn(t.xgc)
  const xgl = byDn(t.xgl)
  const rows = (t.gcr || []).map((r) => {
    const fr = gfr[parentOf(r.dn)]
    const lte = cell[parentOf(parentOf(r.dn))]
    const nDn = firstRef(r.attributes.neighborCellRef) || ''
    const n = xgc[nDn]
    const g = xgl[parentOf(nDn)]
    const f = gsf[firstRef(n?.attributes.gUtranSyncSignalFrequencyRef || fr?.attributes.gUtranSyncSignalFrequencyRef) || '']
    const pci = n && n.attributes.physicalLayerCellIdGroup !== null && n.attributes.physicalLayerCellIdGroup !== undefined
      ? n.attributes.physicalLayerCellIdGroup * 3 + (n.attributes.physicalLayerSubCellId || 0) : null
    return { r, fr, lte, n, g, f, pci, own: g && m.ownGnb !== undefined && g.attributes.gNodeBId === m.ownGnb }
  })
  type X = (typeof rows)[number]
  const cols: NCol<X>[] = [
    { key: 'l', label: 'LTE cell', render: (x) => <MoLink dn={parentOf(parentOf(x.r.dn))}>{rid(parentOf(parentOf(x.r.dn)))}{x.lte?.attributes.userLabel ? <span className="faint"> · {x.lte.attributes.userLabel}</span> : null}</MoLink> },
    { key: 'n', label: 'NR cell', render: (x) => <MoLink dn={x.r.dn}>gNB {x.g?.attributes.gNodeBId ?? '?'} · cell {x.n?.attributes.localCellId ?? rid(firstRef(x.r.attributes.neighborCellRef))}{x.own && <span className="faint"> (this node)</span>}</MoLink> },
    { key: 'pci', label: 'PCI', num: true, render: (x) => dash(x.pci) },
    { key: 'tac', label: 'TAC', num: true, render: (x) => dash(x.n?.attributes.nRTAC) },
    { key: 'f', label: 'SSB · SCS', render: (x) => (x.f ? `${x.f.attributes.arfcn} · ${x.f.attributes.smtcScs} kHz` : dash(null)) },
    { key: 'p', label: 'Resel. prio', num: true, render: (x) => dash(x.fr?.attributes.cellReselectionPriority) },
  ]
  return (
    <Card flush title="LTE cell → NR cell" meta={`${rows.length} relation${rows.length === 1 ? '' : 's'}`}
      actions={<TaskLink task="lte-nr-relations"><I.plus /> NR relations…</TaskLink>}>
      <NTable label="NR relations of the LTE cells" cols={cols} rows={rows} rowKey={(x) => x.r.dn}
        empty={<>No LTE cell has an NR relation. EN-DC creates them (<TaskLink task="endc">Set up EN-DC…</TaskLink>).</>} />
    </Card>
  )
}
