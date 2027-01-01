import React from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAsync, StatusChip, Spinner, ErrorBox } from '../components/ui'
import '../styles/fleet.css'

type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'info' | 'neutral'
type Agg = {
  alarms: Record<string, number>
  sync: { tone: Tone; status: string }
  cells: { total: number; up: number }
  mos: number
  indexTs: number
  worst: Tone
}
type Dev = {
  id: string; name: string; host: string; group?: string; state: string; monitor?: boolean
  authorized: boolean; has_credentials: boolean; facts?: Record<string, any>; agg?: Agg
}
type FleetData = {
  devices: Dev[]
  summary: {
    total: number; online: number; monitored?: number; authorized: number; reporting?: number
    alarms: Record<string, number>
    cells?: { total: number; up: number }
    nodes_by_health?: Record<string, number>
  }
}

const STATE_TONE: Record<string, Tone> = {
  online: 'good', degraded: 'warning', error: 'critical', connecting: 'info', idle: 'neutral',
}
const SEVS = ['CRITICAL', 'MAJOR', 'MINOR', 'WARNING'] as const

// A big glanceable stat. `tone` colours the number; `muted` greys it when the value is zero/empty.
function Kpi({ label, value, sub, tone, big }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: Tone; big?: boolean }) {
  return (
    <div className={`fl-kpi ${tone ? `t-${tone}` : ''} ${big ? 'big' : ''}`}>
      <div className="fl-kpi-num">{value}</div>
      <div className="fl-kpi-label">{label}</div>
      {sub !== undefined && sub !== null && <div className="fl-kpi-sub">{sub}</div>}
    </div>
  )
}

function DeviceCard({ d }: { d: Dev }) {
  const a = d.agg
  return (
    <a className={`fleet-card t-${a?.worst || 'neutral'}`} href={`/d/${encodeURIComponent(d.id)}/`}>
      <div className="fleet-card-head">
        <div className="fleet-card-name">{d.name}</div>
        <StatusChip tone={STATE_TONE[d.state] || 'neutral'} label={d.state} />
      </div>
      <div className="faint mono small">{d.host}{d.group ? <span className="faint"> · {d.group}</span> : null}</div>
      {a ? (
        <>
          <div className="fleet-row" style={{ marginTop: 10 }}>
            <StatusChip tone={a.sync.tone} label={a.sync.status || 'Sync'} />
            <span className="fleet-cells">{a.cells.up}/{a.cells.total} cells up</span>
          </div>
          <div className="fleet-alarms">
            {SEVS.map((s) => (a.alarms[s] ? <span key={s} className={`sev ${s}`}>{a.alarms[s]} {s[0]}</span> : null))}
            {!SEVS.some((s) => a.alarms[s]) && <span className="faint small">No active alarms</span>}
          </div>
          {d.facts?.sw && <div className="faint small" style={{ marginTop: 6 }}>{d.facts.product ? `${d.facts.product} · ` : ''}{d.facts.sw}</div>}
        </>
      ) : (
        <div className="faint small" style={{ marginTop: 10 }}>
          {d.authorized ? 'Waiting for first index…' : d.has_credentials ? 'Not logged in — open to connect' : 'No credentials'}
        </div>
      )}
    </a>
  )
}

export default function Fleet({ wallboard = false }: { wallboard?: boolean }) {
  const f = useAsync<FleetData>(() => api.get('/api/fleet'), [], { interval: wallboard ? 15000 : 30000 })
  const d = f.data
  const s = d?.summary
  const crit = s?.alarms.CRITICAL || 0
  const major = s?.alarms.MAJOR || 0
  const minor = s?.alarms.MINOR || 0
  const warn = s?.alarms.WARNING || 0
  const cells = s?.cells || { total: 0, up: 0 }
  const attention = d ? d.devices.filter((x) => x.agg && (x.agg.worst === 'critical' || x.agg.worst === 'warning' || x.agg.worst === 'serious')).length : 0
  // overall fleet headline: worst wins
  const headline: { tone: Tone; text: string } =
    crit > 0 ? { tone: 'critical', text: `${crit} critical alarm${crit > 1 ? 's' : ''} across the fleet` }
      : attention > 0 || major > 0 ? { tone: 'warning', text: `${attention || major} node${(attention || major) > 1 ? 's' : ''} need attention` }
        : s && s.reporting ? { tone: 'good', text: 'All reporting nodes healthy' }
          : { tone: 'neutral', text: 'No live telemetry yet' }

  return (
    <div className={`page fleet ${wallboard ? 'fleet-wall' : ''}`}>
      <div className="page-head">
        <div>
          <h1>Fleet</h1>
          {!wallboard && <div className="sub">Live rollup of every node this manager is signed in to. Click a node to open it.</div>}
        </div>
        <div className="grow" />
        {!wallboard && <Link className="btn sm" to="/fleet/wall">Wallboard</Link>}
        {!wallboard && <Link className="btn sm" to="/">Devices</Link>}
      </div>

      {f.error && <ErrorBox error={f.error} onRetry={f.reload} />}
      {!d && !f.error && <Spinner label="Reading the fleet…" />}

      {d && s && (
        <>
          <div className={`fl-banner t-${headline.tone}`}>
            <span className="fl-dot" />
            <b>{headline.text}</b>
            <span className="grow" />
            <span className="faint small">{s.reporting ?? 0}/{s.total} reporting · updated live</span>
          </div>

          <div className="fl-kpis">
            <Kpi big label="Nodes online" value={<>{s.online}<span className="fl-of">/{s.total}</span></>}
              tone={s.online === s.total ? 'good' : s.online ? 'warning' : 'critical'}
              sub={`${s.monitored ?? 0} monitored`} />
            <Kpi big label="Cells up" value={cells.total ? <>{cells.up}<span className="fl-of">/{cells.total}</span></> : '—'}
              tone={!cells.total ? 'neutral' : cells.up === cells.total ? 'good' : cells.up ? 'warning' : 'critical'}
              sub={cells.total ? `${Math.round((cells.up / cells.total) * 100)}% radiating` : 'no cell data'} />
            <Kpi big label="Critical alarms" value={crit} tone={crit ? 'critical' : 'good'} sub={crit ? 'needs action' : 'clear'} />
            <Kpi big label="Major alarms" value={major} tone={major ? 'warning' : 'good'} sub={minor || warn ? `${minor} minor · ${warn} warning` : 'clear'} />
          </div>

          <div className="fl-section-h">Nodes {attention > 0 && <span className="faint small">· {attention} need attention</span>}</div>
          <div className="fleet-grid">
            {d.devices.map((dev) => <DeviceCard key={dev.id} d={dev} />)}
            {d.devices.length === 0 && <div className="empty" style={{ padding: 40 }}>No nodes yet. Add one on the <Link to="/">Devices</Link> page.</div>}
          </div>
        </>
      )}
    </div>
  )
}
