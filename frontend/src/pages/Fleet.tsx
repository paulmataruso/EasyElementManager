import React from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { useAsync, Card, Tiles, StatusChip, Spinner, ErrorBox } from '../components/ui'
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
  id: string; name: string; host: string; group?: string; state: string
  authorized: boolean; has_credentials: boolean; facts?: Record<string, any>; agg?: Agg
}
type FleetData = {
  devices: Dev[]
  summary: { total: number; online: number; authorized: number; alarms: Record<string, number> }
}

const STATE_TONE: Record<string, Tone> = {
  online: 'good', degraded: 'warning', error: 'critical', connecting: 'info', idle: 'neutral',
}

function Tile({ label, value, tone }: { label: string; value: React.ReactNode; tone?: Tone }) {
  return (
    <div className="tile">
      <div className="label">{label}</div>
      <div className="value">{tone && Number(value) > 0 && <span className={`dot ${tone}`} />} {value}</div>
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
      <div className="faint mono small">{d.host}</div>
      {!d.authorized && <div className="faint" style={{ marginTop: 8 }}>{d.has_credentials ? 'Not logged in' : 'No credentials'}</div>}
      {a && (
        <>
          <div className="fleet-row" style={{ marginTop: 8 }}>
            <StatusChip tone={a.sync.tone} label={a.sync.status || 'Sync'} />
            <span className="fleet-cells">{a.cells.up}/{a.cells.total} cells</span>
          </div>
          <div className="fleet-alarms">
            {(['CRITICAL', 'MAJOR', 'MINOR', 'WARNING'] as const).map((s) => (
              a.alarms[s] ? <span key={s} className={`sev ${s}`}>{a.alarms[s]}</span> : null
            ))}
            {!Object.values(a.alarms).some(Boolean) && <span className="faint">No alarms</span>}
          </div>
          {d.facts?.sw && <div className="faint small" style={{ marginTop: 6 }}>{d.facts.sw}</div>}
        </>
      )}
    </a>
  )
}

export default function Fleet({ wallboard = false }: { wallboard?: boolean }) {
  const f = useAsync<FleetData>(() => api.get('/api/fleet'), [], wallboard ? { interval: 15000 } : {})
  const d = f.data
  return (
    <div className={`page fleet ${wallboard ? 'fleet-wall' : ''}`}>
      <div className="page-head">
        <div>
          <h1>Fleet</h1>
          {!wallboard && <div className="sub">Every added node, aggregated from its cached model. Click a node to open it.</div>}
        </div>
        <div className="grow" />
        {!wallboard && <Link className="btn sm" to="/fleet/wall">Wallboard</Link>}
        {!wallboard && <Link className="btn sm" to="/">Devices</Link>}
      </div>

      {f.error && <ErrorBox error={f.error} onRetry={f.reload} />}
      {!d && !f.error && <Spinner label="Reading the fleet…" />}

      {d && (
        <>
          {!wallboard && (
            <Tiles style={{ marginBottom: 16 }}>
              <Tile label="Nodes" value={d.summary.total} />
              <Tile label="Online" value={d.summary.online} tone="good" />
              <Tile label="Critical alarms" value={d.summary.alarms.CRITICAL || 0} tone="critical" />
              <Tile label="Major alarms" value={d.summary.alarms.MAJOR || 0} tone="warning" />
            </Tiles>
          )}
          <div className="fleet-grid">
            {d.devices.map((dev) => <DeviceCard key={dev.id} d={dev} />)}
          </div>
        </>
      )}
    </div>
  )
}
