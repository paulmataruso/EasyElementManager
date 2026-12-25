import React, { useEffect, useMemo, useState } from 'react'
import { api, getDevice, q } from '../api'
import { LineChart, SERIES, Series } from '../components/Chart'
import { ago, Card, Empty, ErrorBox, fmtBytes, fmtNum, fmtTime, SearchBox, Spinner, Tabs, useAsync } from '../components/ui'
import { I } from '../icons'
import { errText, useEvents, useToast } from '../store'

const RANGES = [
  { id: '6h', label: '6 h', s: 6 * 3600 },
  { id: '24h', label: '24 h', s: 86400 },
  { id: '3d', label: '3 d', s: 3 * 86400 },
  { id: '7d', label: '7 d', s: 7 * 86400 },
  { id: '30d', label: '30 d', s: 30 * 86400 },
]

const shortLdn = (l: string) => l.replace(/^ManagedElement=[^,]*,/, '').replace(/^(ENodeBFunction|Equipment|Transport|NodeSupport)=1,/, '')

function useRange() {
  const [range, setRange] = useState(() => localStorage.getItem('bbu.range') || '24h')
  useEffect(() => localStorage.setItem('bbu.range', range), [range])
  const r = RANGES.find((x) => x.id === range) || RANGES[1]
  return { range, setRange, seconds: r.s }
}

function RangePicker({ range, setRange }: { range: string; setRange: (r: string) => void }) {
  return (
    <div className="btn-group" role="group" aria-label="Time range">
      {RANGES.map((r) => <button key={r.id} className={`btn sm ${range === r.id ? 'on' : ''}`} onClick={() => setRange(r.id)}>{r.label}</button>)}
    </div>
  )
}

type Observability = { grafana_url: string | null; grafana_port: number; dashboards: Record<string, string> }

/** "Open in Grafana": the provisioned dashboard for this device and time range (Grafana has its own login). */
function GrafanaLink({ board, seconds }: { board: string; seconds: number }) {
  const obs = useAsync<Observability>(() => api.get('/api/observability'), [])
  const o = obs.data
  if (!o) return null
  const base = o.grafana_url || `http://${window.location.hostname}:${o.grafana_port}`
  const dev = getDevice()
  const qs = new URLSearchParams({ from: `now-${Math.round(seconds / 3600)}h`, to: 'now' })
  if (dev) qs.set('var-device', dev)
  const href = `${base}${o.dashboards[board] || o.dashboards.overview}?${qs}`
  return <a className="btn" href={href} target="_blank" rel="noopener noreferrer" title="Open these statistics in Grafana (separate login)"><I.external /> Open in Grafana</a>
}

export default function Stats() {
  const [tab, setTab] = useState<'kpi' | 'explore' | 'latest' | 'files'>('kpi')
  const rg = useRange()
  const status = useAsync(() => api.get('/api/pm/status'), [], { interval: 60000 })
  const toast = useToast()
  const [syncing, setSyncing] = useState(false)
  useEvents((ev) => { if (ev.type === 'pm') status.reload() })
  const sync = async () => {
    setSyncing(true)
    try {
      const r = await api.post('/api/pm/sync')
      toast.push('ok', r.status === 'busy' ? 'A sync is already running' : `Fetched ${r.fetched} new ROP file(s) (${r.on_node} on node)`)
      status.reload()
    } catch (e) { toast.push('error', errText(e)) } finally { setSyncing(false) }
  }
  const st = status.data
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Statistics</h1>
          <div className="sub">PM counters from the node's 15-minute ROP files{st ? ` · ${st.n} files stored · ${st.first ? fmtTime(st.first) : '—'} → ${st.last ? fmtTime(st.last) : '—'} · last sync ${ago(st.last_sync)}` : ''}</div>
        </div>
        <div className="grow" />
        {tab !== 'files' && tab !== 'latest' && <RangePicker {...rg} />}
        <GrafanaLink board={tab === 'kpi' ? 'lte' : tab === 'explore' ? 'pm' : 'overview'} seconds={rg.seconds} />
        <button className="btn" onClick={sync} disabled={syncing}>{syncing ? <span className="spinner" /> : <I.download />} Sync ROP files</button>
      </div>
      {st?.error && <div style={{ marginBottom: 12 }}><ErrorBox error={`PM collector: ${st.error}`} /></div>}
      <Card flush style={{ marginBottom: 14 }}>
        <Tabs value={tab} onChange={setTab} tabs={[
          { id: 'kpi', label: 'KPIs' }, { id: 'explore', label: 'Counter explorer' }, { id: 'latest', label: 'Latest ROP' }, { id: 'files', label: 'ROP files' },
        ]} />
      </Card>
      {tab === 'kpi' && <Kpis seconds={rg.seconds} />}
      {tab === 'explore' && <Explorer seconds={rg.seconds} />}
      {tab === 'latest' && <Latest />}
      {tab === 'files' && <Files />}
    </div>
  )
}

// ------------------------------------------------------------------ KPIs
function Kpis({ seconds }: { seconds: number }) {
  const list = useAsync<any[]>(() => api.get('/api/pm/kpis'), [])
  const [per, setPer] = useState<'mo' | 'total'>('mo')
  const [showEmpty, setShowEmpty] = useState(false)
  if (list.error) return <ErrorBox error={list.error} />
  if (!list.data) return <Spinner label="Loading KPI definitions…" />
  // KPIs whose PM groups this node never reported (e.g. NR on an LTE-only node) are folded away
  const withData = list.data.filter((k) => k.has_data !== false)
  const empty = list.data.filter((k) => k.has_data === false)
  return (
    <div className="stack">
      <div className="row">
        <span className="muted small">Show</span>
        <div className="btn-group">
          <button className={`btn sm ${per === 'mo' ? 'on' : ''}`} onClick={() => setPer('mo')}>Per object</button>
          <button className={`btn sm ${per === 'total' ? 'on' : ''}`} onClick={() => setPer('total')}>Node total</button>
        </div>
      </div>
      <div className="grid cols-2">
        {withData.map((k) => <KpiCard key={k.id} k={k} seconds={seconds} per={per} />)}
      </div>
      {empty.length > 0 && (
        <div className="callout info">
          <I.info />
          <div className="grow">
            {empty.length} KPI{empty.length > 1 ? 's' : ''} hidden: this node has never reported their PM groups
            ({[...new Set(empty.flatMap((k) => k.groups))].slice(0, 4).join(', ')}{[...new Set(empty.flatMap((k) => k.groups))].length > 4 ? '…' : ''}).
          </div>
          <button className="btn sm" onClick={() => setShowEmpty(!showEmpty)}>{showEmpty ? 'Hide them' : `Show ${empty.length} more`}</button>
        </div>
      )}
      {showEmpty && empty.length > 0 && (
        <div className="grid cols-2">
          {empty.map((k) => <KpiCard key={k.id} k={k} seconds={seconds} per={per} />)}
        </div>
      )}
    </div>
  )
}

function KpiCard({ k, seconds, per }: { k: any; seconds: number; per: string }) {
  const { data, error, loading } = useAsync(() => {
    const t1 = Date.now() / 1000
    return api.get(`/api/pm/kpi/${k.id}?${q({ t0: t1 - seconds, t1, per })}`)
  }, [k.id, seconds, per])
  const series: Series[] = useMemo(() => Object.entries((data?.series || {}) as Record<string, [number, number | null][]>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, points]) => ({ name: shortLdn(name), points })), [data])
  // colour follows the entity: slot from the sorted full list, not from the visible subset
  const colorOf = (_: string, i: number) => SERIES[i % 8]
  const latest = series.map((s) => [...s.points].reverse().find((p) => p[1] !== null)?.[1]).filter((v) => v !== undefined) as number[]
  return (
    <Card title={k.title} meta={<>{k.unit}{latest.length === 1 ? <> · latest <b style={{ color: 'var(--ink)' }}>{fmtNum(latest[0])}</b></> : null}</>}>
      {error && <ErrorBox error={error} />}
      {loading && !data ? <div style={{ height: 200 }}><Spinner /></div> : (
        <LineChart series={series} unit={k.unit} height={190} colorOf={colorOf} yMin={k.unit === '%' ? undefined : 0}
          emptyText={`No data — counters ${k.counters.slice(0, 3).join(', ')}${k.counters.length > 3 ? '…' : ''} not reported in this range`} />
      )}
      <div className="small faint" style={{ marginTop: 6 }}>{k.counters.join(' · ')}</div>
    </Card>
  )
}

// ------------------------------------------------------------------ explorer
function Explorer({ seconds }: { seconds: number }) {
  const cat = useAsync<any[]>(() => api.get('/api/pm/catalog'), [])
  const [grp, setGrp] = useState('')
  const [filter, setFilter] = useState('')
  const [sel, setSel] = useState<string[]>([])
  const [obj, setObj] = useState('')
  const groups = useMemo(() => {
    const m: Record<string, any[]> = {}
    for (const r of cat.data || []) (m[r.grp] = m[r.grp] || []).push(r)
    return m
  }, [cat.data])
  useEffect(() => { if (!grp && Object.keys(groups).length) setGrp(Object.keys(groups).sort()[0]) }, [groups])
  const objs = useAsync<string[]>(() => (grp ? api.get(`/api/pm/objects?${q({ grp })}`) : Promise.resolve([])), [grp])
  useEffect(() => { setSel([]); setObj('') }, [grp])
  const counters = (groups[grp] || []).filter((c) => !filter || c.counter.toLowerCase().includes(filter.toLowerCase()))
  const series = useAsync(() => {
    if (!sel.length) return Promise.resolve(null)
    const t1 = Date.now() / 1000
    return api.get(`/api/pm/series?${q({ counters: sel.join(','), grp, ldn: obj || undefined, t0: t1 - seconds, t1 })}`)
  }, [sel.join(','), grp, obj, seconds])

  if (cat.error) return <ErrorBox error={cat.error} />
  if (!cat.data) return <Spinner label="Loading counter catalog…" />
  if (!cat.data.length) return <Empty>No PM data stored yet. Use <b>Sync ROP files</b>.</Empty>
  return (
    <div className="grid split-explorer">
      <Card title="Counters" flush>
        <div className="stack" style={{ padding: 10, gap: 8 }}>
          <select value={grp} onChange={(e) => setGrp(e.target.value)} aria-label="Measurement group">
            {Object.keys(groups).sort().map((g) => <option key={g} value={g}>{g} ({groups[g].length})</option>)}
          </select>
          <SearchBox value={filter} onChange={setFilter} placeholder="Filter counters" />
        </div>
        <div style={{ maxHeight: 'calc(100vh - 360px)', overflow: 'auto', borderTop: '1px solid var(--hairline)' }}>
          {counters.map((c) => {
            const on = sel.includes(c.counter)
            return (
              <label key={c.counter} className="row nowrap" style={{ padding: '5px 12px', cursor: 'pointer', background: on ? 'var(--accent-wash)' : undefined }}>
                <input type="checkbox" checked={on} onChange={() => setSel(on ? sel.filter((x) => x !== c.counter) : [...sel, c.counter].slice(-8))} />
                <span className="mono small ellipsis" style={{ flex: 1 }} title={c.counter}>{c.counter}</span>
                <span className="faint small">{c.mos}</span>
              </label>
            )
          })}
        </div>
      </Card>
      <div className="stack">
        <Card title={sel.length ? sel.join(', ') : 'Select counters'} actions={
          <select value={obj} onChange={(e) => setObj(e.target.value)} aria-label="Object filter" style={{ maxWidth: 360 }}>
            <option value="">All objects ({objs.data?.length ?? 0})</option>
            {(objs.data || []).map((o) => <option key={o} value={o}>{shortLdn(o)}</option>)}
          </select>
        }>
          {!sel.length && <Empty>Pick up to 8 counters on the left. Each counter is drawn as its own chart; lines are measured objects.</Empty>}
          {series.error && <ErrorBox error={series.error} />}
          {series.loading && sel.length > 0 && !series.data && <Spinner />}
          {series.data && (
            <div className="stack" style={{ gap: 18 }}>
              {sel.map((c) => {
                const per = (series.data as any)[c] || {}
                const names = Object.keys(per).sort()
                const ser = names.map((n) => ({ name: shortLdn(n), points: per[n].map((p: any) => [p[0], p[1]] as [number, number | null]) }))
                const compound = names.some((n) => per[n].some((p: any) => p[2] !== null && p[2] !== undefined))
                return (
                  <div key={c}>
                    <div className="row" style={{ marginBottom: 4 }}><b className="mono">{c}</b>{compound && <span className="small faint">compound counter — histogram bins are summed, sampled gauges are averaged</span>}</div>
                    <LineChart series={ser} height={200} />
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ latest
function Latest() {
  const cat = useAsync<any[]>(() => api.get('/api/pm/catalog'), [])
  const groups = useMemo(() => [...new Set((cat.data || []).map((r) => r.grp))].sort(), [cat.data])
  const [grp, setGrp] = useState('')
  const [filter, setFilter] = useState('')
  useEffect(() => { if (!grp && groups.length) setGrp(groups.includes('EUtranCellTDD') ? 'EUtranCellTDD' : groups[0]) }, [groups])
  const data = useAsync(() => (grp ? api.get(`/api/pm/latest?${q({ grp })}`) : Promise.resolve(null)), [grp])
  const rows: any[] = data.data?.rows || []
  const counters = useMemo(() => [...new Set(rows.flatMap((r) => Object.keys(r.values)))].sort().filter((c) => !filter || c.toLowerCase().includes(filter.toLowerCase())), [rows, filter])
  return (
    <Card title="Latest ROP values" meta={data.data?.ts ? `period ending ${fmtTime(data.data.ts)}` : undefined}
      actions={<div className="row nowrap">
        <div style={{ width: 220 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter counters" /></div>
        <select value={grp} onChange={(e) => setGrp(e.target.value)} aria-label="Measurement group">{groups.map((g) => <option key={g}>{g}</option>)}</select>
      </div>} flush>
      {data.error && <div style={{ padding: 12 }}><ErrorBox error={data.error} /></div>}
      {data.loading && <div style={{ padding: 14 }}><Spinner /></div>}
      {rows.length > 0 && (
        <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 300px)' }}>
          <table className="t compact">
            <thead><tr><th>Counter</th>{rows.map((r) => <th key={r.ldn} className="num" title={r.ldn}>{shortLdn(r.ldn)}</th>)}</tr></thead>
            <tbody>
              {counters.map((c) => (
                <tr key={c}>
                  <td className="mono small">{c}</td>
                  {rows.map((r) => {
                    const v = r.values[c]
                    const raw: string | undefined = r.raw?.[c]
                    const n = raw ? raw.split(',').length : 0
                    return (
                      <td key={r.ldn} className="num small mono" title={raw ? `${n} values: ${raw.length > 600 ? raw.slice(0, 600) + '…' : raw}` : undefined}>
                        {v === undefined ? '' : fmtNum(v)}{raw && <span className="faint"> [{n}]</span>}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

// ------------------------------------------------------------------ files
function Files() {
  const { data, error, loading } = useAsync<any[]>(() => api.get('/api/pm/files'), [])
  if (error) return <ErrorBox error={error} />
  if (loading && !data) return <Spinner />
  return (
    <Card title="ROP files" meta={`${data?.length || 0} files`} flush>
      <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 280px)' }}>
        <table className="t compact">
          <thead><tr><th>File</th><th>Begin</th><th>End</th><th className="num">Size</th><th>Fetched</th></tr></thead>
          <tbody>
            {(data || []).map((f) => (
              <tr key={f.name}><td className="mono small">{f.name}</td><td className="small">{fmtTime(f.begin_ts)}</td><td className="small">{fmtTime(f.end_ts)}</td><td className="num small">{fmtBytes(f.size)}</td><td className="small muted">{fmtTime(f.fetched)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}
