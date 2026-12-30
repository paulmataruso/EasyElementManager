import React from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useAsync, Card, Tiles, Spinner, ErrorBox, Empty, Field, fmtTime } from '../components/ui'
import { useToast, useChangeset, shortDn } from '../store'

type Violation = { dn: string; kind: 'missing' | 'unexpected' | 'changed'; attr?: string; expected?: any; actual?: any; severity: string }
type Baseline = { name: string; snapshotId: string; created: number; by: string } | null
type CheckResult = { baseline: Baseline; violations: Violation[]; summary: { total: number; missing: number; unexpected: number; changed: number } }

function Tile({ label, value, tone }: { label: string; value: React.ReactNode; tone?: string }) {
  return <div className="tile"><div className="label">{label}</div><div className={`value ${tone || ''}`}>{value}</div></div>
}

export default function Compliance() {
  const toast = useToast()
  const nav = useNavigate()
  const cs = useChangeset()
  const status = useAsync<{ baseline: Baseline; last: any }>(() => api.get('/api/compliance'), [])
  const [name, setName] = React.useState('')
  const [result, setResult] = React.useState<CheckResult | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [err, setErr] = React.useState<string | null>(null)

  const baseline = status.data?.baseline || null

  const setBaseline = async () => {
    setBusy('baseline'); setErr(null)
    try { await api.post('/api/compliance/baseline', { source: 'live', name: name || 'baseline' }); toast.push('ok', 'Baseline captured from this node'); status.reload() }
    catch (e: any) { setErr(e?.message || String(e)) } finally { setBusy(null) }
  }
  const clearBaseline = async () => {
    setBusy('baseline'); setErr(null)
    try { await api.del('/api/compliance/baseline'); setResult(null); toast.push('ok', 'Baseline cleared'); status.reload() }
    catch (e: any) { setErr(e?.message || String(e)) } finally { setBusy(null) }
  }
  const check = async () => {
    setBusy('check'); setErr(null)
    try { setResult(await api.get<CheckResult>('/api/compliance/check')); status.reload() }
    catch (e: any) { setErr(e?.message || String(e)) } finally { setBusy(null) }
  }
  const remediate = async () => {
    setBusy('remediate'); setErr(null)
    try {
      const r = await api.post<{ changes: any[]; count: number }>('/api/compliance/remediate', {})
      if (!r.count) { toast.push('ok', 'Already compliant — nothing to stage'); return }
      r.changes.forEach((c) => cs.add(c))
      cs.setOpen(true)
      toast.push('ok', `Staged ${r.count} correction(s) — review and commit in the changeset`)
      nav('/changes')
    } catch (e: any) { setErr(e?.message || String(e)) } finally { setBusy(null) }
  }

  const sev = (v: Violation) => (v.severity === 'critical' ? 'critical' : 'warning')

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Compliance</h1>
          <div className="sub">Compare this node against a golden baseline and stage the corrections for review.</div>
        </div>
      </div>

      {err && <ErrorBox error={err} />}

      <Card title="Baseline">
        {status.loading && !status.data ? <Spinner /> : baseline ? (
          <div className="row" style={{ gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <div><b>{baseline.name}</b> <span className="muted">· snapshot {baseline.snapshotId} · set {fmtTime(baseline.created * 1000)} by {baseline.by}</span></div>
            <div className="grow" />
            <button className="btn primary" onClick={check} disabled={busy === 'check'}>{busy === 'check' ? 'Checking…' : 'Check drift'}</button>
            <button className="btn ghost" onClick={clearBaseline} disabled={busy === 'baseline'}>Clear</button>
          </div>
        ) : (
          <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
            <Field label="Baseline name" hint="Captures this node's current config as the golden reference (a pinned snapshot).">
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. site-golden-v1" />
            </Field>
            <button className="btn primary" onClick={setBaseline} disabled={busy === 'baseline'}>{busy === 'baseline' ? 'Capturing…' : 'Set baseline from this node'}</button>
          </div>
        )}
      </Card>

      {result && (
        <>
          <Tiles style={{ marginBottom: 16 }}>
            <Tile label="Total drift" value={result.summary.total} tone={result.summary.total ? 'warning' : 'good'} />
            <Tile label="Missing" value={result.summary.missing} tone={result.summary.missing ? 'critical' : ''} />
            <Tile label="Unexpected" value={result.summary.unexpected} tone={result.summary.unexpected ? 'warning' : ''} />
            <Tile label="Changed" value={result.summary.changed} tone={result.summary.changed ? 'warning' : ''} />
          </Tiles>

          <Card title="Drift" actions={result.summary.total > 0 ? <button className="btn primary" onClick={remediate} disabled={busy === 'remediate'}>Stage remediation</button> : undefined}>
            {result.violations.length === 0 ? <Empty>In compliance — no drift from the baseline.</Empty> : (
              <div className="table-wrap"><table className="t">
                <thead><tr><th>MO</th><th>Drift</th><th>Attribute</th><th>Baseline</th><th>Live</th></tr></thead>
                <tbody>{result.violations.map((v, i) => (
                  <tr key={i}>
                    <td className="mono small">{shortDn(v.dn)}</td>
                    <td><span className={`st ${sev(v)}`}>{v.kind}</span></td>
                    <td className="small">{v.attr || '—'}</td>
                    <td className="small mono">{v.kind === 'changed' ? String(v.expected ?? '') : v.kind === 'missing' ? 'present' : '—'}</td>
                    <td className="small mono">{v.kind === 'changed' ? String(v.actual ?? '') : v.kind === 'unexpected' ? 'present' : 'absent'}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </Card>
        </>
      )}
    </div>
  )
}
