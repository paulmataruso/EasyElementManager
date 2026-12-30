import React from 'react'
import { useSearchParams, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { Card, Tiles, Spinner, ErrorBox, Empty, Field } from '../components/ui'
import { RenameViz } from '../components/RenameViz'
import { useToast, shortDn } from '../store'

type Sub = { old: string; new: string; cls: string; create: boolean; cascade?: boolean }
type Plan = {
  ok: boolean; oldDn: string; newDn: string
  subtree: Sub[]
  cascade: { dn: string; cls: string; via: string }[]
  cascadeMembers: Sub[]
  repoints: { dn: string; attrs: string[] }[]
  nodeMaintained: { dn: string; attr: string }[]
  blockers: { dn: string; attr: string; reason: string }[]
  changes: { op: string; dn: string; attrs?: any }[]
  refuse: string[]; validationError?: string | null; preview?: string | null
  analysis: { descendants: number; cascaded: number; repointed: number; nodeMaintained: number; mandatoryReferrers: number; systemCreatedChildren: number; cardinalityMax: number | null; singleton: boolean }
}

function Tile({ label, value }: { label: string; value: React.ReactNode }) {
  return <div className="tile"><div className="label">{label}</div><div className="value">{value}</div></div>
}

export default function Rename() {
  const [sp] = useSearchParams()
  const nav = useNavigate()
  const toast = useToast()
  const dn = sp.get('dn') || ''
  const [name, setName] = React.useState('')
  const [plan, setPlan] = React.useState<Plan | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [err, setErr] = React.useState<string | null>(null)
  const [confirmText, setConfirmText] = React.useState('')

  if (!dn) return <div className="page"><Empty>Open this page from an MO (there is a “Rename…” action on create-only objects).</Empty></div>

  const analyze = async () => {
    setBusy(true); setErr(null); setPlan(null); setConfirmText('')
    try { setPlan(await api.get<Plan>(`/api/rename/plan?dn=${encodeURIComponent(dn)}&name=${encodeURIComponent(name)}`)) }
    catch (e: any) { setErr(e?.message || String(e)) }
    finally { setBusy(false) }
  }
  const apply = async () => {
    setBusy(true); setErr(null)
    try {
      const r = await api.post<{ newDn: string }>('/api/rename/apply', { dn, name })
      toast.push('ok', 'Renamed — applied as one transaction, undoable from History')
      nav(`/config?dn=${encodeURIComponent(r.newDn)}`)
    } catch (e: any) { setErr(e?.message || String(e)) }
    finally { setBusy(false) }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Rename a create-only MO</h1>
          <div className="sub mono">{shortDn(dn)}</div>
        </div>
      </div>

      <Card title="New name">
        <div className="row" style={{ gap: 8, alignItems: 'flex-end' }}>
          <Field label={`New ${dn.split(',').slice(-1)[0].split('=')[0]} name`}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. RadioBranch-S1" />
          </Field>
          <button className="btn primary" onClick={analyze} disabled={busy || !name}>Analyze</button>
        </div>
        <div className="callout warn" style={{ marginTop: 10 }}>
          A create-only MO cannot be renamed in place. This deletes it and its subtree, recreates them under the
          new name, and repoints every reference — applied as <b>one atomic transaction</b> (rollback-on-error)
          and undoable from History. It refuses rather than half-applying if any reference cannot be repointed.
        </div>
      </Card>

      {err && <ErrorBox error={err} />}
      {busy && !plan && <Spinner label="Analyzing blast radius…" />}

      {plan && (
        <>
          <Tiles style={{ marginBottom: 16 }}>
            <Tile label="Subtree MOs" value={plan.analysis.descendants + 1} />
            <Tile label="Recreated in place" value={plan.analysis.cascaded} />
            <Tile label="Refs repointed" value={plan.analysis.repointed} />
            <Tile label="Auto (node-kept)" value={plan.analysis.nodeMaintained} />
          </Tiles>

          {(plan.refuse.length > 0 || plan.validationError) && (
            <Card title="Cannot rename">
              {plan.refuse.map((r, i) => <div key={i} className="callout danger" style={{ marginBottom: 6 }}>{r}</div>)}
              {plan.validationError && <div className="callout danger">The node model rejected the plan: {plan.validationError}</div>}
              {plan.blockers.length > 0 && (
                <div className="table-wrap"><table className="t">
                  <thead><tr><th>Referrer</th><th>Attribute</th><th>Why</th></tr></thead>
                  <tbody>{plan.blockers.map((b, i) => <tr key={i}><td className="mono small">{shortDn(b.dn)}</td><td className="small">{b.attr}</td><td className="small">{b.reason}</td></tr>)}</tbody>
                </table></div>
              )}
            </Card>
          )}

          <Card title={`Rename to ${plan.newDn.split(',').slice(-1)[0]}`} meta={`${plan.oldDn.split(',').slice(-1)[0]} → ${plan.newDn.split(',').slice(-1)[0]}`}>
            <div className="stack">
              <RenameViz plan={plan} />
              {plan.preview && (
                <details>
                  <summary>Preview ({plan.changes.length} operations)</summary>
                  <pre className="out" style={{ maxHeight: 280, overflow: 'auto' }}>{plan.preview}</pre>
                </details>
              )}
            </div>
          </Card>

          {plan.ok && (
            <Card title="Apply">
              <p className="muted">Type the new name <b>{name}</b> to confirm this service-affecting change.</p>
              <div className="row" style={{ gap: 8 }}>
                <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder={name} />
                <button className="btn danger" onClick={apply} disabled={busy || confirmText !== name}>Rename now</button>
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
