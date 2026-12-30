import React from 'react'
import { api } from '../api'
import { useAsync, Card, StatusChip, Spinner, ErrorBox, Empty, RefreshButton, KV } from '../components/ui'
import { useToast, shortDn } from '../store'
import { FindingCard, evText, type Tone, type Ev, type Finding } from '../components/Diag'
import '../styles/sync.css'

type MoNode = { dn: string; attributes: Record<string, any>; tone: Tone; status: string }
type Ref = MoNode & { type?: string; priority?: number; selected?: boolean }
type SyncData = {
  clock: MoNode | null
  references: Ref[]
  ntp: MoNode[]
  ptp: MoNode[]
  gnss: { present: boolean }
  coli: Record<string, string>
  findings: Finding[]
  evidence: Ev[]
  summary: { tone: Tone; headline: string; critical: number; warning: number }
  cli: { ts: number | null; ttl: number }
}

const refLabel = (r: Ref) => r.type ? String(r.type).replace(/_/g, ' ') : shortDn(r.dn)

function Chain({ data }: { data: SyncData }) {
  return (
    <div className="sync-chain">
      <div className="sync-refs">
        {data.references.length === 0 && <div className="faint">No sync references configured</div>}
        {data.references.map((r) => (
          <div key={r.dn} className={`sync-ref t-${r.tone} ${r.selected ? 'selected' : ''}`} title={r.dn}>
            <div className="sync-ref-type">{refLabel(r)}</div>
            <div className="sync-ref-meta">
              {typeof r.priority === 'number' && <span className="sync-prio">P{r.priority}</span>}
              <StatusChip tone={r.tone} label={r.status || '—'} />
            </div>
          </div>
        ))}
      </div>
      <div className="sync-arrow" aria-hidden>→</div>
      <div className={`sync-clock t-${data.clock?.tone || 'neutral'}`}>
        <div className="sync-clock-label">Radio equipment clock</div>
        <div className="sync-clock-state">
          <StatusChip tone={data.clock?.tone || 'neutral'} label={data.clock?.status || 'Unknown'} />
        </div>
        {data.clock?.attributes?.clockOperQuality != null && (
          <div className="faint sync-clock-q">QL {String(data.clock.attributes.clockOperQuality)}</div>
        )}
      </div>
    </div>
  )
}

export default function Sync() {
  const toast = useToast()
  const sd = useAsync<SyncData>(() => api.get<SyncData>('/api/sync'), [], { interval: 30000 })
  const d = sd.data

  const copyEvidence = async () => {
    if (!d) return
    try {
      await navigator.clipboard.writeText(evText(d.evidence))
      toast.push('ok', 'Evidence copied to clipboard')
    } catch {
      toast.push('error', 'Could not copy to clipboard')
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Synchronization</h1>
          <div className="sub">The timing chain — references, clock, NTP/PTP/GNSS — read and interpreted.</div>
        </div>
        <div className="grow" />
        {d && <button className="btn sm" onClick={copyEvidence}>Copy evidence</button>}
        <RefreshButton onClick={sd.reload} loading={sd.loading} updated={sd.updated} />
      </div>

      {sd.error && <ErrorBox error={sd.error} onRetry={sd.reload} />}
      {!d && !sd.error && <Spinner label="Reading the timing chain…" />}

      {d && (
        <>
          <div className={`callout sync-summary t-${d.summary.tone}`}>
            <StatusChip tone={d.summary.tone} label={d.summary.headline} />
            <span className="grow" />
            {d.summary.critical > 0 && <span className="badge">{d.summary.critical} critical</span>}
            {d.summary.warning > 0 && <span className="badge">{d.summary.warning} warning</span>}
          </div>

          <Card title="Reference priority chain">
            <Chain data={d} />
          </Card>

          <Card title="Findings" flush>
            {d.findings.length === 0 && <Empty><StatusChip tone="good" label="No synchronization faults found" /></Empty>}
            {d.findings.length > 0 && (
              <div className="sync-findings">
                {d.findings.map((f) => <FindingCard key={f.id} f={f} />)}
              </div>
            )}
          </Card>

          {(d.ntp.length > 0 || d.ptp.length > 0) && (
            <div className="grid cols-2">
              {d.ntp.length > 0 && (
                <Card title="NTP frequency sync">
                  {d.ntp.map((n) => (
                    <div key={n.dn} className="sync-src">
                      <StatusChip tone={n.tone} label={n.status || '—'} />
                      <KV items={[
                        ['Server', n.attributes.syncServerNtpIpAddress || n.attributes.addressIPv4Reference || '—'],
                        ['Status', String(n.attributes.ntpFrequencySyncStatus ?? '—')],
                      ]} />
                    </div>
                  ))}
                </Card>
              )}
              {d.ptp.length > 0 && (
                <Card title="PTP">
                  {d.ptp.map((p) => (
                    <div key={p.dn} className="sync-src">
                      <StatusChip tone={p.tone} label={p.status || '—'} />
                      <div className="faint mono">{shortDn(p.dn)}</div>
                    </div>
                  ))}
                </Card>
              )}
            </div>
          )}

          {Object.keys(d.coli).length > 0 && (
            <Card title="COLI detail" meta="Live stratum / offset / packet-delay the MOs do not expose">
              {Object.entries(d.coli).map(([cmd, text]) => (
                <div key={cmd} className="sync-coli">
                  <div className="mono faint sync-coli-cmd">{cmd}</div>
                  <pre className="out">{text}</pre>
                </div>
              ))}
            </Card>
          )}
        </>
      )}
    </div>
  )
}
