import React from 'react'
import { api } from '../api'
import { useAsync, Card, Tiles, StatusChip, Spinner, ErrorBox, Empty, RefreshButton } from '../components/ui'
import { useToast, shortDn } from '../store'
import '../styles/sync.css'

type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'info' | 'neutral'
type Rule = { dn: string; name: string; severity?: string; recommendedAction?: string; attributes: Record<string, any>; tone: Tone; status: string; detail?: string }
type Job = { dn?: string; state?: string | null; running?: boolean; lastRunTime?: string; status?: string | null; report?: string | null; failedRules?: string[] }
type HealthData = {
  available: boolean
  reason?: string
  framework?: { dn: string; jobClass?: boolean; runAction: string | null }
  job?: Job | null
  rules?: Rule[]
  summary?: { total: number; passed: number; failed: number; warning: number; notRun?: number }
  ran?: { action: string; journal?: any }
}

function Tile({ label, value, tone }: { label: string; value: React.ReactNode; tone?: Tone }) {
  return (
    <div className="tile">
      <div className="label">{label}</div>
      <div className="value">{tone && Number(value) > 0 && <span className={`dot ${tone}`} />} {value}</div>
    </div>
  )
}

export default function Health() {
  const toast = useToast()
  const h = useAsync<HealthData>(() => api.get('/api/health'), [])
  const [running, setRunning] = React.useState(false)
  const d = h.data

  const run = async () => {
    setRunning(true)
    try {
      const r = await api.post<HealthData>('/api/health/run')
      h.setData(r)
      toast.push('ok', 'Health check complete')
    } catch (e: any) {
      toast.push('error', e?.message || String(e))
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Node self-test</h1>
          <div className="sub">Run the node's own health-check rules and read the verdict per rule.</div>
        </div>
        <div className="grow" />
        {d?.available && <button className="btn primary" onClick={run} disabled={running}>{running ? 'Running…' : 'Run health check'}</button>}
        <RefreshButton onClick={h.reload} loading={h.loading} updated={h.updated} />
      </div>

      {h.error && <ErrorBox error={h.error} onRetry={h.reload} />}
      {!d && !h.error && <Spinner label="Reading health-check framework…" />}
      {d && !d.available && <div className="callout warn">{d.reason}</div>}

      {d && d.available && (
        <>
          {d.summary && (
            <Tiles style={{ marginBottom: 16 }}>
              <Tile label="Rules" value={d.summary.total} />
              <Tile label="Passed" value={d.summary.passed} tone="good" />
              <Tile label="Failed" value={d.summary.failed} tone="critical" />
              <Tile label="Not run" value={d.summary.notRun ?? (d.summary.total - d.summary.passed - d.summary.failed)} />
            </Tiles>
          )}

          {d.job && d.job.running && <div className="callout info" style={{ marginBottom: 12 }}>A health-check job is running on the node…</div>}
          {d.job && d.job.lastRunTime && !d.job.running && (
            <div className={`callout ${d.summary && d.summary.failed ? 'warn' : 'info'}`} style={{ marginBottom: 12 }}>
              Last run {d.job.lastRunTime}{d.job.status ? ` · ${d.job.status}` : ''}
              {d.summary && d.summary.failed > 0 ? ` · ${d.summary.failed} rule(s) failed` : ' · all checks passed'}
              {d.job.report ? ` · report: ${d.job.report}` : ''}
            </div>
          )}

          <Card title="Health check rules" meta={d.framework?.runAction ? `action: ${d.framework.runAction}` : undefined} flush>
            {(!d.rules || !d.rules.length) && <Empty>No health-check rules found on this node.</Empty>}
            {d.rules && d.rules.length > 0 && (
              <div className="table-wrap">
                <table className="t">
                  <thead><tr><th>Rule</th><th>Severity</th><th>Result</th><th>Detail</th></tr></thead>
                  <tbody>
                    {d.rules.map((r) => (
                      <tr key={r.dn}>
                        <td><b>{r.name}</b><div className="faint mono small">{shortDn(r.dn)}</div></td>
                        <td className="small">{r.severity || '—'}</td>
                        <td><StatusChip tone={r.tone} label={r.status || '—'} /></td>
                        <td className="small">{r.tone === 'critical' && r.recommendedAction ? r.recommendedAction : r.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  )
}
