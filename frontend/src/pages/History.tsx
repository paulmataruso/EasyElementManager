import React, { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, q } from '../api'
import { Card, CopyBtn, download, Empty, ErrorBox, fmtBytes, fmtTime, Modal, SearchBox, Spinner, StatusChip, Tabs, useAsync, useConfirm } from '../components/ui'
import { ValueView } from '../components/Value'
import { I } from '../icons'
import { errText, shortDn, useEvents, useToast } from '../store'

export default function History() {
  const [tab, setTab] = useState<'journal' | 'events' | 'snapshots'>(() => (new URLSearchParams(location.search).get('tab') as any) || 'journal')
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>History</h1><div className="sub">Every change and action made through this manager, every notification from the node, and full configuration snapshots</div></div>
      </div>
      <Card flush style={{ marginBottom: 14 }}>
        <Tabs value={tab} onChange={setTab} tabs={[{ id: 'journal', label: 'Change journal' }, { id: 'events', label: 'Node events' }, { id: 'snapshots', label: 'Snapshots & diff' }]} />
      </Card>
      {tab === 'journal' && <Journal />}
      {tab === 'events' && <Events />}
      {tab === 'snapshots' && <Snapshots />}
    </div>
  )
}

// ------------------------------------------------------------------ journal
function Journal() {
  const [kind, setKind] = useState('')
  const [text, setText] = useState('')
  const [qq, setQq] = useState('')
  useEffect(() => { const t = setTimeout(() => setQq(text), 300); return () => clearTimeout(t) }, [text])
  const { data, error, loading, reload } = useAsync<any[]>(() => api.get(`/api/journal?${q({ kind, q: qq, limit: 500 })}`), [kind, qq])
  const [sel, setSel] = useState<number | null>(null)
  const confirm = useConfirm()
  const toast = useToast()
  useEvents((ev) => { if (ev.type === 'journal') reload() })
  const undone = useMemo(() => new Set((data || []).filter((j) => j.undo_of && j.ok).map((j) => j.undo_of)), [data])
  const undo = async (j: any) => {
    const ok = await confirm({ title: `Undo change #${j.id}?`, confirm: 'Undo', danger: true, body: <div className="stack"><div className="mono small">{j.summary}</div><div>Restores the values recorded before this change, as a new journaled transaction.</div></div> })
    if (!ok) return
    try {
      const r = await api.post(`/api/journal/${j.id}/undo`)
      toast.push('ok', `Undone (journal #${r.journal})`)
      reload()
    } catch (e) { toast.push('error', errText(e)) }
  }
  return (
    <Card flush title="Change journal" meta={data ? `${data.length} entries` : undefined} actions={<div className="row nowrap">
      <div style={{ width: 260 }}><SearchBox value={text} onChange={setText} placeholder="Search summary / comment" /></div>
      <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
        <option value="">All kinds</option><option value="edit">Config edits</option><option value="action">Actions</option><option value="rpc">Raw RPC</option><option value="cli">CLI</option>
      </select>
      <button className="btn ghost sm icon" aria-label="Refresh" onClick={reload}>{loading ? <span className="spinner" /> : <I.refresh />}</button>
    </div>}>
      {error && <div style={{ padding: 12 }}><ErrorBox error={error} /></div>}
      {data && !data.length && <Empty>Nothing recorded yet</Empty>}
      {data && data.length > 0 && (
        <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 290px)' }}>
          <table className="t">
            <thead><tr><th className="num">#</th><th>Time</th><th>User</th><th>Kind</th><th>Summary</th><th>Result</th><th /></tr></thead>
            <tbody>
              {data.map((j) => (
                <tr key={j.id} className="clickable" onClick={() => setSel(j.id)}>
                  <td className="num faint">{j.id}</td>
                  <td className="small nowrap">{fmtTime(j.ts)}</td>
                  <td className="small">{j.user}</td>
                  <td><span className="badge">{j.kind}</span></td>
                  <td className="small mono" style={{ overflowWrap: 'anywhere', maxWidth: 620 }}>
                    {j.summary}
                    {j.comment && <div className="faint" style={{ fontFamily: 'var(--sans)' }}>“{j.comment}”</div>}
                    {j.undo_of && <div className="faint" style={{ fontFamily: 'var(--sans)' }}>undo of #{j.undo_of}</div>}
                  </td>
                  <td>{j.ok ? <StatusChip tone="good" label="OK" /> : <span title={j.error}><StatusChip tone="critical" label="Failed" /></span>}</td>
                  <td className="right" onClick={(e) => e.stopPropagation()}>
                    {j.kind === 'edit' && j.ok ? (undone.has(j.id) ? <span className="small faint">undone</span> : <button className="btn sm" onClick={() => undo(j)}><I.undo /> Undo</button>) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {sel !== null && <JournalEntry id={sel} onClose={() => setSel(null)} />}
    </Card>
  )
}

function JournalEntry({ id, onClose }: { id: number; onClose: () => void }) {
  const { data, error } = useAsync(() => api.get(`/api/journal/${id}`), [id])
  return (
    <Modal title={`Journal #${id}`} onClose={onClose} wide>
      {error && <ErrorBox error={error} />}
      {!data && !error && <Spinner />}
      {data && (
        <div className="stack">
          <div className="kv">
            <dt>Time</dt><dd>{fmtTime(data.ts)}</dd>
            <dt>User</dt><dd>{data.user}</dd>
            <dt>Kind</dt><dd>{data.kind}</dd>
            <dt>Summary</dt><dd className="mono">{data.summary}</dd>
            {data.comment && <><dt>Comment</dt><dd>{data.comment}</dd></>}
            <dt>Result</dt><dd>{data.ok ? 'OK' : <span style={{ color: '#ff8b8b' }}>{data.error}</span>}</dd>
          </div>
          {Array.isArray(data.request) && data.kind === 'edit' && (
            <>
              <h3>Changes</h3>
              <table className="t compact">
                <thead><tr><th>Op</th><th>MO</th><th>Attribute</th><th>Before</th><th>After</th></tr></thead>
                <tbody>
                  {data.request.flatMap((c: any, i: number) => {
                    const b = (data.before || [])[i]?.attrs || {}
                    const keys = Object.keys(c.attrs || {})
                    if (!keys.length) return [<tr key={i}><td>{c.op}</td><td className="mono small">{shortDn(c.dn)}</td><td colSpan={3} /></tr>]
                    return keys.map((k) => (
                      <tr key={`${i}-${k}`}><td>{c.op}</td><td className="mono small">{shortDn(c.dn)}</td><td className="attr-name">{k}</td><td><ValueView value={b[k]} compact /></td><td><ValueView value={c.attrs[k]} compact /></td></tr>
                    ))
                  })}
                </tbody>
              </table>
            </>
          )}
          {data.kind !== 'edit' && data.request && <><h3>Request</h3><pre className="out wrap">{JSON.stringify(data.request, null, 2)}</pre></>}
          {data.xml && <><div className="row"><h3 style={{ flex: 1 }}>NETCONF payload</h3><CopyBtn text={data.xml} /></div><pre className="out" style={{ maxHeight: 300 }}>{data.xml}</pre></>}
          {data.result && <><h3>Reply</h3><pre className="out" style={{ maxHeight: 300 }}>{typeof data.result === 'string' ? data.result : JSON.stringify(data.result, null, 2)}</pre></>}
        </div>
      )}
    </Modal>
  )
}

// ------------------------------------------------------------------ events
function Events() {
  const [type, setType] = useState('')
  const [dn, setDn] = useState('')
  const [dq, setDq] = useState('')
  useEffect(() => { const t = setTimeout(() => setDq(dn), 300); return () => clearTimeout(t) }, [dn])
  const { data, error, reload } = useAsync<any[]>(() => api.get(`/api/events?${q({ type, dn: dq, limit: 1000 })}`), [type, dq])
  const [raw, setRaw] = useState<{ id: number; xml: string } | null>(null)
  const nav = useNavigate()
  useEvents((ev) => { if (ev.type === 'event') reload() })
  const showRaw = async (id: number) => {
    const r = await fetch(`/api/events/${id}/raw`, { credentials: 'same-origin' })
    setRaw({ id, xml: await r.text() })
  }
  return (
    <Card flush title="NETCONF notifications" meta={data ? `${data.length} shown` : undefined} actions={<div className="row nowrap">
      <div style={{ width: 280 }}><SearchBox value={dn} onChange={setDn} placeholder="Filter by MO" /></div>
      <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Event type">
        <option value="">All types</option><option value="AVC">Attribute change</option><option value="objectCreated">Created</option><option value="objectDeleted">Deleted</option><option value="alarm">Alarm</option>
      </select>
    </div>}>
      {error && <div style={{ padding: 12 }}><ErrorBox error={error} /></div>}
      {data && !data.length && <Empty>No events yet. The manager subscribes to the node's NETCONF notification stream and records attribute changes, MO creation and deletion, and alarms.</Empty>}
      {data && data.length > 0 && (
        <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 290px)' }}>
          <table className="t compact">
            <thead><tr><th>Node time</th><th>Type</th><th>MO</th><th>Change</th><th /></tr></thead>
            <tbody>
              {data.map((e) => (
                <tr key={e.id}>
                  <td className="small nowrap">{fmtTime(e.event_time || e.ts)}</td>
                  <td><span className="badge">{e.type}</span></td>
                  <td className="mono small" style={{ maxWidth: 380, overflowWrap: 'anywhere' }}>{e.dn ? <a onClick={() => nav(`/config?dn=${encodeURIComponent(e.dn)}`)}>{shortDn(e.dn)}</a> : '—'}</td>
                  <td className="small" style={{ overflowWrap: 'anywhere' }}>
                    {e.data && typeof e.data === 'object' ? Object.entries(e.data).slice(0, 4).map(([k, v]) => <div key={k}><span className="attr-name">{k}</span> = <ValueView value={v} compact /></div>) : e.summary}
                  </td>
                  <td className="right"><button className="btn ghost sm" onClick={() => showRaw(e.id)}><I.code /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {raw && <Modal title={`Event #${raw.id} raw XML`} onClose={() => setRaw(null)} wide><pre className="out">{raw.xml}</pre></Modal>}
    </Card>
  )
}

// ------------------------------------------------------------------ snapshots
function Snapshots() {
  const { data, error, reload } = useAsync<any[]>(() => api.get('/api/snapshots'), [])
  const [a, setA] = useState('')
  const [b, setB] = useState('live')
  const [cfgOnly, setCfgOnly] = useState(true)
  const [diff, setDiff] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()
  useEvents((ev) => { if (ev.type === 'index') reload() })
  useEffect(() => { if (!a && data && data.length > 1) setA(data[1].id) ; else if (!a && data?.length) setA(data[0].id) }, [data])
  const run = async () => {
    setBusy(true)
    setErr(null)
    try { setDiff(await api.get(`/api/snapshots/diff?${q({ a, b, config_only: cfgOnly })}`)) } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  const take = async () => {
    try { await api.post('/api/index/refresh'); toast.push('info', 'Reading the full configuration from the node (about 30 s)…') } catch (e) { toast.push('error', errText(e)) }
  }
  const pin = async (s: any) => {
    const label = s.pinned ? undefined : prompt('Label for this snapshot (optional)', s.label || '') ?? undefined
    await api.post(`/api/snapshots/${s.id}/pin`, { pinned: !s.pinned, label })
    reload()
  }
  const label = (s: any) => `${fmtTime(s.ts)}${s.label ? ` — ${s.label}` : ''} (${s.reason})`
  return (
    <div className="stack">
      <Card title="Configuration snapshots" meta="full MO tree, taken on start, on schedule and after changes" flush actions={<button className="btn sm primary" onClick={take}><I.plus /> Take snapshot now</button>}>
        {error && <div style={{ padding: 12 }}><ErrorBox error={error} /></div>}
        {data && !data.length && <Empty>No snapshots yet</Empty>}
        {data && data.length > 0 && (
          <div className="table-wrap" style={{ maxHeight: 340 }}>
            <table className="t compact">
              <thead><tr><th>Taken</th><th>Reason</th><th>Label</th><th className="num">MOs</th><th className="num">Size</th><th /></tr></thead>
              <tbody>
                {data.map((s) => (
                  <tr key={s.id}>
                    <td className="small nowrap">{fmtTime(s.ts)}</td>
                    <td className="small">{s.reason}</td>
                    <td className="small">{s.pinned && <I.pin size={12} />} {s.label}</td>
                    <td className="num small">{s.count?.toLocaleString()}</td>
                    <td className="num small">{fmtBytes(s.size)}</td>
                    <td className="right nowrap">
                      <button className="btn ghost sm" title={s.pinned ? 'Unpin' : 'Pin (keep forever)'} onClick={() => pin(s)}><I.pin /></button>
                      <button className="btn ghost sm" onClick={() => download(`/api/snapshots/${s.id}/export?fmt=json`)}>JSON</button>
                      <button className="btn ghost sm" title="Configuration as moshell set commands" onClick={() => download(`/api/snapshots/${s.id}/export?fmt=mos`)}>.mos</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Compare" actions={<div className="row nowrap">
        <select value={a} onChange={(e) => setA(e.target.value)} aria-label="Older snapshot" style={{ maxWidth: 320 }}>{(data || []).map((s) => <option key={s.id} value={s.id}>{label(s)}</option>)}</select>
        <span className="muted">→</span>
        <select value={b} onChange={(e) => setB(e.target.value)} aria-label="Newer snapshot" style={{ maxWidth: 320 }}><option value="live">Live index (now)</option>{(data || []).map((s) => <option key={s.id} value={s.id}>{label(s)}</option>)}</select>
        <label className="row small muted nowrap"><input type="checkbox" checked={cfgOnly} onChange={(e) => setCfgOnly(e.target.checked)} /> configuration only</label>
        <button className="btn sm primary" onClick={run} disabled={!a || busy}>{busy ? <span className="spinner" /> : <I.diff />} Diff</button>
      </div>}>
        {err && <ErrorBox error={err} />}
        {!diff && !err && <div className="muted">Choose two points in time. “Configuration only” ignores read-only state attributes (counters, operational states).</div>}
        {diff && <DiffView d={diff} />}
      </Card>
    </div>
  )
}

function DiffView({ d }: { d: any }) {
  const nav = useNavigate()
  const n = d.added.length + d.removed.length + d.changed.length
  if (!n) return <StatusChip tone="good" label="No differences" />
  return (
    <div className="stack">
      <div className="row small">
        <span className="badge" style={{ color: 'var(--good-ink)' }}>+{d.added.length} added</span>
        <span className="badge" style={{ color: '#ff8b8b' }}>−{d.removed.length} removed</span>
        <span className="badge" style={{ color: 'var(--warning)' }}>~{d.changed.length} changed</span>
      </div>
      {d.added.length > 0 && <div><h3>Added MOs</h3>{d.added.map((x: string) => <div key={x} className="mono small" style={{ color: 'var(--good-ink)' }}>+ {shortDn(x)}</div>)}</div>}
      {d.removed.length > 0 && <div><h3>Removed MOs</h3>{d.removed.map((x: string) => <div key={x} className="mono small" style={{ color: '#ff8b8b' }}>− {shortDn(x)}</div>)}</div>}
      {d.changed.length > 0 && (
        <table className="t compact">
          <thead><tr><th>MO</th><th>Attribute</th><th>Before</th><th>After</th></tr></thead>
          <tbody>
            {d.changed.flatMap((c: any) => c.changes.map((x: any, i: number) => (
              <tr key={`${c.dn}-${x.attr}`}>
                <td className="mono small">{i === 0 && <a onClick={() => nav(`/config?dn=${encodeURIComponent(c.dn)}`)}>{shortDn(c.dn)}</a>}</td>
                <td className="attr-name">{x.attr}</td>
                <td style={{ color: '#ff9a9a' }}><ValueView value={x.old} compact /></td>
                <td style={{ color: 'var(--good-ink)' }}><ValueView value={x.new} compact /></td>
              </tr>
            )))}
          </tbody>
        </table>
      )}
    </div>
  )
}
