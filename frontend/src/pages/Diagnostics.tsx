import React from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { api } from '../api'
import { useAsync, Card, StatusChip, Spinner, ErrorBox, Empty } from '../components/ui'
import { useToast, shortDn } from '../store'
import {
  FindingCard, StepRow, Verdict, evText,
  type Tone, type Ev, type Finding, type Step,
} from '../components/Diag'
import '../styles/sync.css'

type RB = { id: string; title: string; fault: string; keywords: string; applicable: boolean; why?: string | null }
type RunResult = {
  runbook: { id: string; title: string; fault: string }
  steps: Step[]; findings: Finding[]; verdict: { tone: Tone; headline: string }; evidence: Ev[]
}
type Hop = { dn: string; cls: string; tone: Tone; status: string; via?: string | null }
type RC = {
  symptom: Hop; chain: Hop[]; root: Hop; sameAsSymptom: boolean
  alarm: { dn: string; attributes: Record<string, any> } | null
  finding: Finding; evidence: Ev[]
}

// ───────────────────────────────────────────── root cause (#2)
function RootCause({ dn }: { dn: string }) {
  const toast = useToast()
  const rc = useAsync<RC>(() => api.get<RC>(`/api/diag/root-cause?dn=${encodeURIComponent(dn)}`), [dn])
  const d = rc.data
  const copy = async () => {
    if (!d) return
    try { await navigator.clipboard.writeText(evText(d.evidence)); toast.push('ok', 'Evidence copied') }
    catch { toast.push('error', 'Could not copy') }
  }
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Why is this red?</h1>
          <div className="sub mono">{shortDn(dn)}</div>
        </div>
        <div className="grow" />
        {d && <button className="btn sm" onClick={copy}>Copy evidence</button>}
        <Link className="btn sm" to="/diagnostics">Runbooks</Link>
      </div>

      {rc.error && <ErrorBox error={rc.error} onRetry={rc.reload} />}
      {!d && !rc.error && <Spinner label="Walking the dependency chain…" />}

      {d && (
        <>
          <Verdict v={{ tone: d.finding.severity, headline: d.finding.cause }} />

          <Card title={d.sameAsSymptom ? 'This MO is the root cause' : 'Symptom → root cause'}>
            <div className="diag-chain">
              {d.chain.map((h, i) => (
                <div key={h.dn} className={`diag-hop t-${h.tone} ${i === d.chain.length - 1 ? 'root' : ''}`} title={h.dn}>
                  {h.via && <div className="diag-hop-via">via {h.via}</div>}
                  <div className="diag-hop-cls">{h.cls} <span className="faint mono">{h.dn.split(',').slice(-1)[0]}</span></div>
                  <StatusChip tone={h.tone} label={h.status || '—'} />
                </div>
              ))}
            </div>
          </Card>

          {d.alarm && (
            <Card title="Governing alarm">
              <div className="sync-src">
                <StatusChip tone="critical" label={String(d.alarm.attributes.specificProblem || d.alarm.attributes.probableCause || 'Alarm')} />
                <div className="faint mono">{shortDn(d.alarm.attributes.source || d.alarm.dn)}</div>
                {d.alarm.attributes.additionalText && <div className="faint">{String(d.alarm.attributes.additionalText)}</div>}
              </div>
            </Card>
          )}

          <Card title="Diagnosis" flush>
            <div className="sync-findings"><FindingCard f={d.finding} /></div>
          </Card>
        </>
      )}
    </div>
  )
}

// ───────────────────────────────────────────── runbooks (#6)
function Runbooks() {
  const toast = useToast()
  const list = useAsync<{ runbooks: RB[] }>(() => api.get('/api/diag/runbooks'), [])
  const [sel, setSel] = React.useState<RB | null>(null)
  const [targets, setTargets] = React.useState<{ dn: string; label: string }[] | null>(null)
  const [target, setTarget] = React.useState('')
  const [result, setResult] = React.useState<RunResult | null>(null)
  const [running, setRunning] = React.useState(false)
  const [err, setErr] = React.useState<string | null>(null)

  const pick = async (rb: RB) => {
    setSel(rb); setResult(null); setErr(null); setTarget(''); setTargets(null)
    try {
      const t = await api.get<{ targets: { dn: string; label: string }[] }>(`/api/diag/runbooks/${rb.id}/targets`)
      setTargets(t.targets)
    } catch { setTargets([]) }
  }
  const run = async () => {
    if (!sel) return
    setRunning(true); setErr(null)
    try {
      const url = `/api/diag/runbooks/${sel.id}/run${target ? `?target=${encodeURIComponent(target)}` : ''}`
      setResult(await api.post<RunResult>(url))
    } catch (e: any) { setErr(e?.message || String(e)) }
    finally { setRunning(false) }
  }
  const copy = async () => {
    if (!result) return
    try { await navigator.clipboard.writeText(evText(result.evidence)); toast.push('ok', 'Evidence copied') }
    catch { toast.push('error', 'Could not copy') }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Diagnostics</h1>
          <div className="sub">Guided runbooks — read the evidence, test the theory, reach a verdict.</div>
        </div>
      </div>

      {list.error && <ErrorBox error={list.error} onRetry={list.reload} />}
      {!list.data && !list.error && <Spinner label="Loading runbooks…" />}

      {list.data && (
        <div className="grid cols-2">
          <Card title="Runbooks">
            <div className="diag-runbooks">
              {list.data.runbooks.map((rb) => (
                <div key={rb.id} className="diag-rb">
                  <div className="diag-rb-body">
                    <div className="diag-rb-title">{rb.title}</div>
                    <div className="diag-rb-fault">{rb.fault}</div>
                    {!rb.applicable && rb.why && <div className="faint">{rb.why}</div>}
                  </div>
                  <button className={`btn sm ${sel?.id === rb.id ? 'on' : ''}`} onClick={() => pick(rb)}>Select</button>
                </div>
              ))}
            </div>
          </Card>

          <Card title={sel ? sel.title : 'Run'} meta={sel?.fault}>
            {!sel && <Empty>Select a runbook to run it.</Empty>}
            {sel && (
              <div className="stack">
                {targets && targets.length > 0 && (
                  <label className="row">
                    <span className="muted">Target</span>
                    <select value={target} onChange={(e) => setTarget(e.target.value)}>
                      <option value="">All</option>
                      {targets.map((t) => <option key={t.dn} value={t.dn}>{t.label}</option>)}
                    </select>
                  </label>
                )}
                <div className="row">
                  <button className="btn primary" onClick={run} disabled={running}>{running ? 'Running…' : 'Run'}</button>
                  {result && <button className="btn sm" onClick={copy}>Copy evidence</button>}
                </div>
                {err && <ErrorBox error={err} />}
                {result && (
                  <div className="stack">
                    <Verdict v={result.verdict} />
                    {result.steps.length > 0 && (
                      <div className="diag-steps">{result.steps.map((s, i) => <StepRow key={i} s={s} />)}</div>
                    )}
                    {result.findings.length > 0 && (
                      <div className="sync-findings">{result.findings.map((f) => <FindingCard key={f.id} f={f} />)}</div>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  )
}

export default function Diagnostics() {
  const [sp] = useSearchParams()
  const dn = sp.get('dn')
  return dn ? <RootCause dn={dn} /> : <Runbooks />
}
