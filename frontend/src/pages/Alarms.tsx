import React, { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, Row } from '../api'
import { RefreshButton, Card, Empty, ErrorBox, fmtTime, KV, Sev, Spinner, StatusChip, Tabs, useAsync, SearchBox, download } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useEvents, useToast } from '../store'

export default function Alarms() {
  const [tab, setTab] = useState<'active' | 'history' | 'events'>('active')
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Alarms</h1>
          <div className="sub">Active alarm list (FmAlarm), the node's alarm log and live alarm notifications</div>
        </div>
      </div>
      <Card flush>
        <Tabs value={tab} onChange={setTab} tabs={[
          { id: 'active', label: 'Active alarms' },
          { id: 'history', label: 'Alarm history (AlarmLog)' },
          { id: 'events', label: 'Alarm notifications' },
        ]} />
        {tab === 'active' && <Active />}
        {tab === 'history' && <History />}
        {tab === 'events' && <AlarmEvents />}
      </Card>
    </div>
  )
}

function Active() {
  const nav = useNavigate()
  const { data, error, loading, reload, updated } = useAsync(() => api.get('/api/alarms'), [], { interval: 30000 })
  const [sel, setSel] = useState<Row | null>(null)
  useEvents((ev) => { if (ev.type === 'event' && /FmAlarm|alarm/i.test((ev.event?.dn || '') + ev.event?.type)) reload() })
  const s = data?.summary || {}
  return (
    <div>
      <div className="row" style={{ padding: 12, gap: 8 }}>
        {[['CRITICAL', s.sumCritical], ['MAJOR', s.sumMajor], ['MINOR', s.sumMinor], ['WARNING', s.sumWarning]].map(([k, n]) => (
          <span key={k} className={`sevcount ${!n ? 'zero' : ''}`}><Sev sev={k as string} /><span className="n">{n ?? 0}</span></span>
        ))}
        <span className="muted small" style={{ marginLeft: 8 }}>Last change {fmtTime(s.lastChanged)} · sequence #{s.lastSequenceNo ?? '—'}</span>
        <span style={{ flex: 1 }} />
        <RefreshButton className="btn sm" onClick={reload} loading={loading} updated={updated} />
      </div>
      {error && <div style={{ padding: 12 }}><ErrorBox error={error} onRetry={reload} /></div>}
      {!data && loading && <div style={{ padding: 16 }}><Spinner label="Reading alarm list…" /></div>}
      {data && !data.alarms.length && <Empty><StatusChip tone="good" label="No active alarms" /></Empty>}
      {data?.alarms?.length > 0 && (
        <div className="table-wrap">
          <table className="t">
            <thead><tr><th>Severity</th><th>Specific problem</th><th>Source</th><th>Additional text</th><th>Probable cause</th><th>Event type</th><th>Raised</th><th>Last event</th></tr></thead>
            <tbody>
              {data.alarms.map((r: Row) => {
                const a = r.attributes
                return (
                  <tr key={r.dn} className={`clickable ${sel?.dn === r.dn ? 'selected' : ''}`} onClick={() => setSel(r)}>
                    <td><Sev sev={a.activeSeverity} /></td>
                    <td><b style={{ fontWeight: 550 }}>{a.specificProblem}</b></td>
                    <td className="mono small"><a onClick={(e) => { e.stopPropagation(); nav(`/config?dn=${encodeURIComponent(a.source)}`) }}>{shortDn(a.source || '')}</a></td>
                    <td className="small" style={{ maxWidth: 360 }}>{a.additionalText}</td>
                    <td className="small muted">{a.probableCause}</td>
                    <td className="small muted">{a.eventType}</td>
                    <td className="small nowrap">{fmtTime(a.originalEventTime)}</td>
                    <td className="small nowrap">{fmtTime(a.lastEventTime)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {sel && (
        <div style={{ padding: 14, borderTop: '1px solid var(--hairline)' }}>
          <div className="row" style={{ marginBottom: 10 }}>
            <h3 style={{ flex: 1 }}>Alarm detail</h3>
            {sel.attributes.source && (
              <button className="btn sm" onClick={() => nav(`/diagnostics?dn=${encodeURIComponent(sel.attributes.source)}`)}>Why is this red?</button>
            )}
            <button className="btn ghost sm icon" aria-label="Close detail" onClick={() => setSel(null)}><I.x /></button>
          </div>
          <KV items={Object.entries(sel.attributes).map(([k, v]) => [k, typeof v === 'object' && v !== null ? <pre className="out wrap" style={{ padding: 6 }}>{JSON.stringify(v, null, 1)}</pre> : String(v ?? '—')])} />
        </div>
      )}
    </div>
  )
}

function History() {
  const toast = useToast()
  const cached = useAsync(() => api.get('/api/logs/AlarmLog').catch((e) => (e.status === 404 ? null : Promise.reject(e))), [])
  const [busy, setBusy] = useState(false)
  const [filter, setFilter] = useState('')
  const [sev, setSev] = useState('')
  const fetchNow = async () => {
    setBusy(true)
    try {
      const r = await api.post('/api/logs/AlarmLog/fetch')
      cached.setData(r)
      toast.push('ok', `AlarmLog fetched: ${r.entries.length} records`)
    } catch (e) {
      toast.push('error', errText(e))
    } finally {
      setBusy(false)
    }
  }
  const entries = useMemo(() => {
    const e = [...(cached.data?.entries || [])].reverse()
    const rx = filter ? new RegExp(filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null
    return e.filter((x: any) => (!sev || x.severity === sev) && (!rx || rx.test(JSON.stringify(x))))
  }, [cached.data, filter, sev])
  return (
    <div>
      <div className="row" style={{ padding: 12 }}>
        <div style={{ width: 300 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter alarm history" /></div>
        <select value={sev} onChange={(e) => setSev(e.target.value)} aria-label="Severity filter">
          <option value="">All severities</option>
          {['CRITICAL', 'MAJOR', 'MINOR', 'WARNING', 'CLEARED'].map((s) => <option key={s}>{s}</option>)}
        </select>
        <span className="muted small">{cached.data ? `fetched ${cached.data.fetched} · ${entries.length} of ${cached.data.entries.length} records` : 'not fetched yet'}</span>
        <span style={{ flex: 1 }} />
        {cached.data && <button className="btn sm" onClick={() => download(`/api/transfer/download?path=${encodeURIComponent(cached.data.path)}`)}><I.download /> Raw files</button>}
        <button className="btn sm primary" onClick={fetchNow} disabled={busy}>{busy ? <span className="spinner" /> : <I.download />} Fetch from node</button>
      </div>
      {cached.error && <div style={{ padding: 12 }}><ErrorBox error={cached.error} /></div>}
      {!cached.data && !cached.loading && <Empty>The alarm log is exported from the node over SFTP. Click <b>Fetch from node</b>.</Empty>}
      {entries.length > 0 && (
        <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 280px)' }}>
          <table className="t">
            <thead><tr><th>Time</th><th>Severity</th><th>Specific problem</th><th>Source</th><th>Additional text</th><th>State</th></tr></thead>
            <tbody>
              {entries.map((e: any, i: number) => (
                <tr key={i}>
                  <td className="mono small nowrap">{e.time}</td>
                  <td>{e.severity ? <Sev sev={e.severity} /> : <span className="faint">—</span>}</td>
                  <td>{e.specificProblem || e.text}</td>
                  <td className="mono small" style={{ maxWidth: 340, overflowWrap: 'anywhere' }}>{shortDn(e.source || '')}</td>
                  <td className="small" style={{ maxWidth: 360 }}>{e.additionalText}{e.additionalInfo && <div className="faint">{e.additionalInfo}</div>}</td>
                  <td className="small muted">{e.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function AlarmEvents() {
  const { data, error, reload } = useAsync(() => api.get('/api/events?limit=1000'), [])
  useEvents((ev) => { if (ev.type === 'event') reload() })
  const rows = (data || []).filter((e: any) => /alarm/i.test(e.type) || /FmAlarm/.test(e.dn || ''))
  if (error) return <div style={{ padding: 12 }}><ErrorBox error={error} /></div>
  if (!data) return <div style={{ padding: 16 }}><Spinner /></div>
  if (!rows.length) return <Empty>No alarm notifications received since the manager started. Notifications arrive live over the NETCONF subscription.</Empty>
  return (
    <div className="table-wrap">
      <table className="t">
        <thead><tr><th>Received</th><th>Type</th><th>MO</th><th>Summary</th></tr></thead>
        <tbody>
          {rows.map((e: any) => (
            <tr key={e.id}><td className="small nowrap">{fmtTime(e.ts)}</td><td className="small">{e.type}</td><td className="mono small">{shortDn(e.dn || '')}</td><td className="small">{e.summary}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
