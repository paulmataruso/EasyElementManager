import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Card, ErrorBox, Spinner } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useChangeset, useToast } from '../store'

type Plan = {
  ok: boolean; refuse: string[]; validationError: string | null
  preview: string[] | string | null; changes: any[]; notes?: string[]; summary?: any; comment?: string
}
type Cell = { dn: string; type: string; id: string; earfcn: number | null; isDlOnly: boolean | null }
type Freq = { dn: string; id: string; arfcnValueEUtranDl: number | null; freqBand: number | null }
type Rel = {
  dn: string; under: string; eutranFrequencyRef: string | null
  cellRelations: { dn: string; neighborCellRef: string | null; sCellCandidate: string | null; asmSCellDlOnlyAllowed: string | null }[]
}
type Over = {
  cells: Cell[]; frequencies: Freq[]; freqRelations: Rel[]
  ca: { dn: string; dlOnlySCellPriorityEnabled: boolean | null; fddTddSCellPriority: string | null } | null
  enums: { sCellCandidate: string[]; asmSCellDlOnlyAllowed: string[]; fddTddSCellPriority: string[] }
}
type ScellSpec = { dn: string; mode: string }

const band = (c: Cell) => (c.type === 'EUtranCellFDD' ? 'FDD' : 'TDD')
const MODES = [
  { id: 'full', label: 'Full CA (DL + UL)', hint: 'Normal aggregation — the SCell carries downlink and uplink.' },
  { id: 'dl_only', label: 'DL-only (SDL)', hint: 'Supplementary downlink — extra downlink capacity, no uplink on this carrier.' },
  { id: 'auto', label: 'Auto', hint: 'The node decides DL-only vs DL+UL per UE (sCellCandidate = AUTO).' },
]
const modeLabel = (id: string) => MODES.find((m) => m.id === id)?.label || id

/** Shows a planned changeset's preview and stages it into the changeset drawer (never auto-applies). */
function PreviewStage({ plan, onStaged }: { plan: Plan | null; onStaged?: () => void }) {
  const cs = useChangeset()
  const toast = useToast()
  if (!plan) return null
  if (plan.refuse?.length) return <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">{plan.refuse.join(' ')}</div></div>
  if (plan.validationError) return <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="small">The node rejected the change: {plan.validationError}</div></div>
  const lines = Array.isArray(plan.preview) ? plan.preview : plan.preview ? [plan.preview] : []
  const stage = () => {
    plan.changes.forEach((c) => cs.add(c))
    toast.push('ok', `Staged ${plan.changes.length} change${plan.changes.length === 1 ? '' : 's'} — review and commit in the drawer`)
    cs.setOpen(true)
    onStaged?.()
  }
  return (
    <div className="stack" style={{ gap: 10 }}>
      {plan.notes?.length ? <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>{plan.notes.map((n, i) => <li key={i}>{n}</li>)}</ul> : null}
      {lines.length > 0 && <pre className="out" style={{ maxHeight: 240 }}>{lines.join('\n')}</pre>}
      <div className="row">
        <button className="btn primary" onClick={stage}><I.check /> Stage {plan.changes.length} change{plan.changes.length === 1 ? '' : 's'}</button>
        <span className="small muted">Staged only — review the XML in the changeset drawer, then commit there.</span>
      </div>
    </div>
  )
}

export default function Scell() {
  const [over, setOver] = useState<Over | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const reload = () => api.get<Over>('/api/scell').then(setOver).catch((e) => setErr(errText(e)))
  useEffect(() => { reload() }, [])

  const [pcell, setPcell] = useState('')
  const [scells, setScells] = useState<ScellSpec[]>([])
  const [prioritize, setPrioritize] = useState(true)

  const [plan, setPlan] = useState<Plan | null>(null)
  const [busy, setBusy] = useState(false)
  const [planErr, setPlanErr] = useState<string | null>(null)
  const clearPlan = () => { setPlan(null); setPlanErr(null) }

  const cells = over?.cells || []
  // default: TDD anchor + the first other cell as a full-CA SCell (the node's worked example)
  useEffect(() => {
    if (!cells.length || pcell) return
    const tdd = cells.find((c) => c.type === 'EUtranCellTDD')
    const p = tdd || cells[0]
    setPcell(p.dn)
    const first = cells.find((c) => c.dn !== p.dn)
    if (first) setScells([{ dn: first.dn, mode: 'full' }])
  }, [over])

  const avail = cells.filter((c) => c.dn !== pcell && !scells.some((s) => s.dn === c.dn))
  const addScell = () => { if (avail[0]) { setScells((s) => [...s, { dn: avail[0].dn, mode: 'full' }]); clearPlan() } }
  const setScell = (i: number, patch: Partial<ScellSpec>) => { setScells((s) => s.map((x, j) => (j === i ? { ...x, ...patch } : x))); clearPlan() }
  const removeScell = (i: number) => { setScells((s) => s.filter((_, j) => j !== i)); clearPlan() }

  const runPlan = async () => {
    setBusy(true); clearPlan()
    try { setPlan(await api.post<Plan>('/api/scell/plan', { pcell, scells, prioritize })) }
    catch (e) { setPlanErr(errText(e)) } finally { setBusy(false) }
  }

  const existingRels = (over?.freqRelations || []).filter((r) => r.cellRelations.some((cr) => cr.sCellCandidate && cr.sCellCandidate !== 'NOT_ALLOWED'))

  if (err) return <ErrorBox error={err} onRetry={reload} />
  if (!over) return <Spinner label="Reading carrier-aggregation configuration…" />

  const cellOpt = (c: Cell) => `${shortDn(c.dn)} · ${band(c)} · ARFCN ${c.earfcn ?? '?'}${c.isDlOnly ? ' · DL-only' : ''}`
  const pc = cells.find((c) => c.dn === pcell)

  return (
    <div className="page stack" style={{ gap: 16 }}>
      <div>
        <h1 style={{ margin: 0 }}>Carrier aggregation</h1>
        <div className="muted">Make one cell the Primary (anchor) and add one or more Secondary cells — full DL+UL aggregation, downlink-only (SDL), or auto.</div>
      </div>

      <div className="callout"><I.info /><div className="small">
        The <b>PCell</b> keeps the uplink and control; each <b>SCell</b> adds capacity. Pick a mode per SCell:
        <b> Full CA</b> (DL+UL), <b>DL-only / SDL</b> (downlink carrier only), or <b>Auto</b>. This wizard stages, under the PCell,
        a frequency object and <span className="mono">EUtranFreqRelation</span> for each SCell carrier, an <span className="mono">EUtranCellRelation</span> with the right
        <span className="mono"> sCellCandidate</span>/<span className="mono">asmSCellDlOnlyAllowed</span> flags, sets <span className="mono">isDlOnly</span> to match the mode, and tunes
        <span className="mono"> CarrierAggregationFunction</span>. Nothing is written to the node — it lands in the changeset for review. A UE must support the band combination.
      </div></div>

      {/* ---------------------------------------------------------------- current state */}
      <Card title="Cells on this node" meta={`${cells.length} cell(s) · ${over.frequencies.length} frequenc${over.frequencies.length === 1 ? 'y' : 'ies'}`}>
        <table className="t compact">
          <thead><tr><th>Cell</th><th>Band type</th><th>DL ARFCN</th><th>Downlink-only</th></tr></thead>
          <tbody>
            {cells.map((c) => (
              <tr key={c.dn}>
                <td className="mono">{shortDn(c.dn)}</td>
                <td>{band(c)}</td>
                <td className="mono">{c.earfcn ?? '—'}</td>
                <td>{c.isDlOnly ? <span className="badge blue">DL-only</span> : <span className="muted">no</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Card title="Secondary-cell relations" meta={over.ca ? `CA priority: ${over.ca.dlOnlySCellPriorityEnabled ? 'DL-only on' : 'off'} · ${over.ca.fddTddSCellPriority || 'NONE'}` : 'no CarrierAggregationFunction'}>
        {existingRels.length === 0
          ? <div className="muted small">No SCell candidate relations configured yet.</div>
          : <table className="t compact">
              <thead><tr><th>PCell (anchor)</th><th>SCell (neighbor)</th><th>Candidate</th><th>DL/UL</th></tr></thead>
              <tbody>
                {existingRels.flatMap((r) => r.cellRelations.filter((cr) => cr.sCellCandidate && cr.sCellCandidate !== 'NOT_ALLOWED').map((cr) => (
                  <tr key={cr.dn}>
                    <td className="mono">{shortDn(r.under)}</td>
                    <td className="mono">{cr.neighborCellRef ? shortDn(cr.neighborCellRef) : '—'}</td>
                    <td>{cr.sCellCandidate}</td>
                    <td>{cr.asmSCellDlOnlyAllowed}</td>
                  </tr>
                )))}
              </tbody>
            </table>}
      </Card>

      {/* ---------------------------------------------------------------- guided setup */}
      <Card title="Set up carrier aggregation">
        <div className="stack" style={{ gap: 12 }}>
          <div className="field" style={{ maxWidth: 520 }}>
            <label>PCell (anchor — keeps uplink & control)</label>
            <select value={pcell} onChange={(e) => { setPcell(e.target.value); setScells((s) => s.filter((x) => x.dn !== e.target.value)); clearPlan() }}>
              {cells.map((c) => <option key={c.dn} value={c.dn}>{cellOpt(c)}</option>)}
            </select>
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <label className="small" style={{ fontWeight: 600 }}>Secondary cells</label>
            {scells.length === 0 && <div className="muted small">No SCells added yet.</div>}
            {scells.map((s, i) => (
              <div key={i} className="row nowrap" style={{ gap: 8, alignItems: 'flex-end' }}>
                <div className="field" style={{ flex: 2, margin: 0 }}>
                  <select value={s.dn} onChange={(e) => setScell(i, { dn: e.target.value })}>
                    {cells.filter((c) => c.dn !== pcell && (c.dn === s.dn || !scells.some((x) => x.dn === c.dn))).map((c) => <option key={c.dn} value={c.dn}>{cellOpt(c)}</option>)}
                  </select>
                </div>
                <div className="field" style={{ flex: 1, margin: 0 }}>
                  <select value={s.mode} onChange={(e) => setScell(i, { mode: e.target.value })} title={MODES.find((m) => m.id === s.mode)?.hint}>
                    {MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                  </select>
                </div>
                <button className="btn ghost sm" title="Remove this SCell" onClick={() => removeScell(i)}><I.trash /></button>
              </div>
            ))}
            <div className="small muted">{MODES.find((m) => scells.some((s) => s.mode === m.id)) ? MODES.filter((m) => scells.some((s) => s.mode === m.id)).map((m) => `${m.label}: ${m.hint}`).join('  ·  ') : ''}</div>
            <button className="btn ghost sm" style={{ alignSelf: 'flex-start' }} disabled={avail.length === 0} onClick={addScell}><I.plus /> Add SCell</button>
          </div>

          <label className="row nowrap" style={{ gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={prioritize} onChange={(e) => { setPrioritize(e.target.checked); clearPlan() }} />
            <span>Tune <span className="mono">CarrierAggregationFunction</span> (DL-only priority + FDD/TDD SCell priority to match)</span>
          </label>

          {pc && scells.length > 0 && (
            <div className="small muted">
              Plan: <b>{scells.length}</b> SCell{scells.length === 1 ? '' : 's'} on <b>{shortDn(pc.dn)}</b> ({band(pc)}) — {scells.map((s) => `${shortDn(s.dn)} (${modeLabel(s.mode)})`).join(', ')}.
            </div>
          )}

          <div className="row">
            <button className="btn primary" disabled={!pcell || scells.length === 0 || busy} onClick={runPlan}>{busy ? <span className="spinner" /> : <I.play />} Plan carrier aggregation</button>
          </div>
          {planErr && <ErrorBox error={planErr} />}
          <PreviewStage plan={plan} onStaged={() => setTimeout(reload, 300)} />
        </div>
      </Card>
    </div>
  )
}
