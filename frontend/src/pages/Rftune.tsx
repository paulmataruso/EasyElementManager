import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Card, ErrorBox, Spinner } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useChangeset, useToast } from '../store'

type Change = { op: 'set' | 'create' | 'delete'; dn: string; attrs?: any }
type Rec = {
  cell: string; domain: string; severity: 'major' | 'minor' | 'info'; confidence: 'high' | 'medium' | 'low'
  title: string; rationale: string; metric: string | null
  change: Change | null; current: any; recommended: any
}
type CellRep = { cell: string; type: string; kpis: Record<string, number | null>; hasData: boolean; settings: any }
type Adv = {
  windowHours: number; hasPmData: boolean; cells: CellRep[]; recommendations: Rec[]
  counts: { total: number; stageable: number; major: number }
}

const sevTone: Record<string, string> = { major: 'critical', minor: 'warning', info: 'info' }
const KPI_LABEL: Record<string, string> = {
  accessibility: 'Accessibility', rrc_sr: 'RRC SR', erab_drop: 'E-RAB drop', ue_ctx_drop: 'UE ctx drop',
  ho_intra_sr: 'HO intra SR', ho_inter_sr: 'HO inter SR', dl_ue_thp: 'DL thp',
}

export default function Rftune() {
  const cs = useChangeset()
  const toast = useToast()
  const [adv, setAdv] = useState<Adv | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [hours, setHours] = useState(168)
  const [busy, setBusy] = useState(false)

  const load = (h = hours) => {
    setBusy(true); setErr(null)
    api.get<Adv>(`/api/rftune?window_hours=${h}`).then(setAdv).catch((e) => setErr(errText(e))).finally(() => setBusy(false))
  }
  useEffect(() => { load() }, [])

  const stage = (r: Rec) => {
    if (!r.change) return
    cs.add(r.change)
    toast.push('ok', `Staged: ${r.title}`)
    cs.setOpen(true)
  }
  const stageAll = () => {
    const ch = (adv?.recommendations || []).filter((r) => r.change)
    ch.forEach((r) => cs.add(r.change!))
    if (ch.length) { toast.push('ok', `Staged ${ch.length} recommendation${ch.length === 1 ? '' : 's'}`); cs.setOpen(true) }
  }

  if (err) return <ErrorBox error={err} onRetry={() => load()} />
  if (!adv) return <Spinner label="Analysing cell KPIs and mobility settings…" />

  return (
    <div className="page stack" style={{ gap: 16 }}>
      <div className="row nowrap" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <h1 style={{ margin: 0 }}>RF tuning advisor</h1>
          <div className="muted">Recommends mobility, access and DRX settings from each cell's recent KPIs and current configuration.</div>
        </div>
        <div className="row nowrap" style={{ gap: 8, alignItems: 'flex-end' }}>
          <div className="field" style={{ margin: 0 }}>
            <label>KPI window</label>
            <select value={hours} onChange={(e) => { const h = Number(e.target.value); setHours(h); load(h) }}>
              <option value={24}>Last 24 h</option>
              <option value={72}>Last 3 days</option>
              <option value={168}>Last 7 days</option>
              <option value={720}>Last 30 days</option>
            </select>
          </div>
          <button className="btn" onClick={() => load()} disabled={busy}>{busy ? <span className="spinner" /> : <I.refresh />} Re-analyse</button>
        </div>
      </div>

      {!adv.hasPmData && (
        <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">
          No performance (ROP) statistics are stored for this node yet, so the KPI-driven rules can't run — only
          configuration best-practice recommendations are shown. Enable PM/ROP collection to get the full analysis.
        </div></div>
      )}

      <div className="callout"><I.info /><div className="small">
        Recommendations are advisory and ranked by severity then confidence. Mobility tuning is coverage- and goal-specific,
        so each shows its rationale and a conservative, single-step value. Staging a recommendation adds it to the changeset
        for you to review and commit — nothing is applied automatically.
      </div></div>

      <Card title="Recommendations" meta={`${adv.counts.total} total · ${adv.counts.stageable} stageable${adv.counts.major ? ` · ${adv.counts.major} major` : ''}`}
        actions={adv.counts.stageable > 0 ? <button className="btn primary sm" onClick={stageAll}><I.check /> Stage all stageable</button> : undefined}>
        {adv.recommendations.length === 0
          ? <div className="muted small">No recommendations — current settings and KPIs look reasonable.</div>
          : <div className="stack" style={{ gap: 10 }}>
              {adv.recommendations.map((r, i) => (
                <div key={i} className="rec-row stack" style={{ gap: 6, padding: '10px 12px', border: '1px solid var(--hairline)', borderRadius: 'var(--radius)' }}>
                  <div className="row nowrap" style={{ gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                    <div className="row nowrap" style={{ gap: 8, alignItems: 'center', minWidth: 0 }}>
                      <span className={`badge ${sevTone[r.severity] === 'critical' ? '' : 'blue'}`} style={sevTone[r.severity] === 'critical' ? { background: 'var(--critical)', color: '#fff' } : undefined}>{r.severity}</span>
                      <span className="small muted">{r.confidence} confidence · {r.domain}</span>
                      <span className="mono small muted">{shortDn(r.cell)}</span>
                    </div>
                    {r.change
                      ? <button className="btn sm" onClick={() => stage(r)}><I.plus /> Stage</button>
                      : <span className="small muted">advisory</span>}
                  </div>
                  <div style={{ fontWeight: 600 }}>{r.title}</div>
                  <div className="small" style={{ color: 'var(--ink-2)', lineHeight: 1.5 }}>{r.rationale}</div>
                  <div className="row nowrap" style={{ gap: 14, flexWrap: 'wrap' }}>
                    {r.metric && <span className="small mono">{r.metric}</span>}
                    {r.change && <span className="small">→ <b className="mono">{Object.keys(r.change.attrs || {})[0]}</b>: <span className="mono">{String(r.current)}</span> → <span className="mono" style={{ color: 'var(--accent)' }}>{String(r.recommended)}</span></span>}
                  </div>
                </div>
              ))}
            </div>}
      </Card>

      <Card title="Per-cell KPIs (window)">
        <table className="t compact">
          <thead><tr><th>Cell</th><th>Data</th>{Object.values(KPI_LABEL).map((l) => <th key={l}>{l}</th>)}</tr></thead>
          <tbody>
            {adv.cells.map((c) => (
              <tr key={c.cell}>
                <td className="mono">{shortDn(c.cell)}</td>
                <td>{c.hasData ? <span className="badge blue">yes</span> : <span className="muted">none</span>}</td>
                {Object.keys(KPI_LABEL).map((k) => <td key={k} className="mono">{c.kpis[k] == null ? '—' : c.kpis[k]!.toFixed(1)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  )
}
