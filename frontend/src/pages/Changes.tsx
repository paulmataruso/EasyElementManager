import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, q } from '../api'
import { Card, download, Empty, ErrorBox, Field, fmtBytes, fmtTime, Modal, SearchBox, Spinner, StatusChip, Tabs, Tiles, useAsync, useConfirm } from '../components/ui'
import { ValueView } from '../components/Value'
import { I } from '../icons'
import '../styles/changes.css'
import { errText, shortDn, useEvents, useToast } from '../store'

/** Configuration change reports (A vs B: running now, saved configurations, snapshots, node backups, imports), who
 * made each change (journal), and change detection: configuration changes made outside this manager. */

type Kind = 'saved' | 'auto' | 'backup' | 'imported'
type Src = {
  id: string; ts: number; reason: string; kind: Kind; label?: string; note?: string; count?: number; size?: number
  pinned?: boolean; backup?: string; read_s?: number; file?: string; config_only?: boolean; hold?: boolean; title?: string
}
type Who = { by: 'manager' | 'console' | 'outside'; entries: number[]; console?: number[]; related?: number[]; note?: string }
type Row = {
  n: number; kind: 'set' | 'added' | 'removed'; dn: string; cls: string; attr?: string | null; before?: any; after?: any
  attrs?: Record<string, any>; detail?: { path: string; before?: any; after?: any; note?: string }[]; state?: boolean
  secret?: boolean; hidden?: string; desc?: string; area: string; who: Who
}
type JEntry = { id: number; ts: number; user: string; kind: string; summary: string; comment?: string; ok: number; undo_of?: number }
type Report = {
  a: Src; b: Src; reversed: boolean; include_state: boolean; partial_state: boolean; window: [number, number]
  areas: { key: string; label: string; count: number }[]
  summary: { total: number; by_who: Record<string, number>; hidden: number; added: number; removed: number; changed: number; journal_in_window: number }
  rows: Row[]; journal: Record<string, JEntry>
}
type Job = { id: string; purpose: string; state: 'idle' | 'waiting' | 'running' | 'done' | 'error'; started?: number; elapsed?: number; expected?: number; status?: string; sid?: string; error?: string; joined?: boolean; save?: any }

const KIND_LABEL: Record<Kind, string> = { saved: 'Saved', auto: 'Automatic', backup: 'Node backup', imported: 'Imported' }
const WHO: Record<Who['by'], string> = {
  manager: 'Through this manager',
  console: 'Possibly a console command',
  outside: 'Not made through this manager (moshell, Element Manager, ENM or the node itself)',
}
const NOW = 'now'

function srcName(s: Src): string {
  if (s.kind === 'saved') return s.label || 'Saved configuration'
  if (s.kind === 'backup') return s.label || `Node backup ${s.backup || ''}`
  if (s.kind === 'imported') return s.label || s.file || 'Imported file'
  return s.reason === 'report' ? 'Running configuration read for a report' : `Snapshot (${s.reason})`
}
const optLabel = (s: Src) => s.kind === 'auto' ? `${fmtTime(s.ts)} · ${s.reason}` : `${srcName(s)} · ${s.kind === 'imported' ? 'taken ' : ''}${fmtTime(s.ts)}`

// ------------------------------------------------------------------ the running-configuration read (one at a time)
function useRead(onDone: (j: Job) => void) {
  const [job, setJob] = useState<Job | null>(null)
  const done = useRef(onDone)
  done.current = onDone
  const seen = useRef<string | null>(null)
  const poll = async () => {
    try {
      const j: Job = await api.get('/api/changes/read')
      setJob(j.state === 'idle' ? null : j)
      if ((j.state === 'done' || j.state === 'error') && seen.current === j.id) {
        seen.current = null
        done.current(j)
      }
    } catch { /* next poll */ }
  }
  useEffect(() => { poll() }, [])
  const active = job?.state === 'waiting' || job?.state === 'running'
  useEffect(() => {
    if (!active) return
    const t = setInterval(poll, 1500)
    return () => clearInterval(t)
  }, [active])
  useEvents((ev) => { if (ev.type === 'changes_read') poll() })
  const start = async (purpose: 'report' | 'save', label?: string, note?: string) => {
    const j: Job = await api.post('/api/changes/read', { purpose, label, note })
    seen.current = j.id
    setJob(j)
    return j
  }
  return { job, active, start }
}

function ReadProgress({ job }: { job: Job }) {
  const exp = Math.max(10, job.expected || 60)
  const pct = Math.min(96, Math.round(((job.elapsed || 0) / exp) * 100))
  return (
    <div className="chg-read" role="status">
      <div className="row nowrap" style={{ justifyContent: 'space-between' }}>
        <span className="row nowrap" style={{ gap: 8 }}><span className="spinner" />
          {job.purpose === 'save' ? 'Saving the running configuration' : job.purpose === 'backup' ? 'Reading the configuration for a node backup' : 'Reading the running configuration'}
          <span className="muted small">{job.status}</span>
        </span>
        <span className="small muted nowrap">{Math.round(job.elapsed || 0)} s of about {Math.round(exp)} s</span>
      </div>
      <div className="progress"><div style={{ width: `${pct}%` }} /></div>
    </div>
  )
}

// ================================================================== page
export default function Changes() {
  const [params, setParams] = useSearchParams()
  const [tab, setTab] = useState<'compare' | 'configs' | 'detected'>(() => (params.get('tab') as any) || 'compare')
  const src = useAsync<{ sources: Src[]; light: boolean }>(() => api.get('/api/changes/sources'), [])
  const det = useAsync<any>(() => api.get('/api/changes/detected'), [])
  useEvents((ev) => {
    if (ev.type === 'index') src.reload()
    if (ev.type === 'config_changes') det.reload()
  })
  const sources = src.data?.sources || []
  const [pick, setPick] = useState<{ a: string; b: string; state: boolean; run: number } | null>(() => {
    const a = params.get('a'), b = params.get('b')
    return a && b ? { a, b, state: params.get('state') === '1', run: 1 } : null
  })
  const toast = useToast()
  const pending = useRef<'a' | 'b' | null>(null)
  const read = useRead((j) => {
    src.reload()
    if (j.state === 'error') { toast.push('error', `Reading the configuration failed: ${j.error}`); pending.current = null; return }
    if (j.purpose === 'save' || j.save) toast.push('ok', `Saved configuration “${j.save?.label || ''}”`)
    const side = pending.current
    pending.current = null
    if (side && j.sid && pick) setPick({ ...pick, [side]: j.sid, run: pick.run + 1 })
  })
  const compare = (a: string, b: string, state?: boolean) => {
    setTab('compare')
    setPick((p) => ({ a, b, state: state ?? p?.state ?? false, run: (p?.run || 0) + 1 }))
  }
  // keep the URL on the report (reproducible link) and on the tab
  useEffect(() => {
    const next: Record<string, string> = {}
    if (tab !== 'compare') next.tab = tab
    if (pick && pick.a !== NOW && pick.b !== NOW && pick.run) { next.a = pick.a; next.b = pick.b; if (pick.state) next.state = '1' }
    setParams(next, { replace: true })
  }, [tab, pick?.a, pick?.b, pick?.state])
  const open = det.data?.open || 0
  return (
    <div className="page chg-page">
      <div className="page-head">
        <div><h1>Changes</h1><div className="sub">Compare the running configuration, saved configurations, snapshots, node backups and imported exports, see who made each change, and find changes made outside this manager</div></div>
      </div>
      <Card flush style={{ marginBottom: 14 }}>
        <Tabs value={tab} onChange={setTab} tabs={[
          { id: 'compare', label: 'Compare' },
          { id: 'configs', label: <>Configurations <span className="badge">{sources.length}</span></> },
          { id: 'detected', label: <>Outside changes {open > 0 && <span className="badge chg-badge-warn">{det.data?.changes}</span>}</> },
        ]} />
      </Card>
      {src.error && <ErrorBox error={src.error} onRetry={src.reload} />}
      {read.active && read.job && tab !== 'compare' && <div style={{ marginBottom: 14 }}><ReadProgress job={read.job} /></div>}
      {tab === 'compare' && <Compare sources={sources} loading={src.loading && !src.data} pick={pick} setPick={setPick} read={read} pending={pending} />}
      {tab === 'configs' && <Configs sources={sources} light={!!src.data?.light} reload={src.reload} read={read} compare={compare} />}
      {tab === 'detected' && <Detected det={det} compare={compare} />}
    </div>
  )
}

// ================================================================== compare
function SourceSelect({ value, onChange, sources, label, other }: { value: string; onChange: (v: string) => void; sources: Src[]; label: string; other: string }) {
  const groups: [Kind, string][] = [['saved', 'Saved configurations'], ['backup', 'Node backups'], ['imported', 'Imported'], ['auto', 'Automatic snapshots']]
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} className="chg-select">
      <option value={NOW} disabled={other === NOW}>Running now (read the node, 30-90 s)</option>
      {groups.map(([k, g]) => {
        const list = sources.filter((s) => s.kind === k)
        return list.length ? <optgroup key={k} label={g}>{list.map((s) => <option key={s.id} value={s.id} disabled={s.id === other}>{optLabel(s)}</option>)}</optgroup> : null
      })}
    </select>
  )
}

function Compare({ sources, loading, pick, setPick, read, pending }: {
  sources: Src[]; loading: boolean; pick: { a: string; b: string; state: boolean; run: number } | null
  setPick: (p: any) => void; read: ReturnType<typeof useRead>; pending: React.MutableRefObject<'a' | 'b' | null>
}) {
  const toast = useToast()
  // default: newest saved configuration vs running now (no saved one: the newest snapshot)
  useEffect(() => {
    if (pick || !sources.length) return
    const saved = sources.find((s) => s.kind === 'saved') || sources.find((s) => s.kind !== 'imported') || sources[0]
    setPick({ a: saved.id, b: NOW, state: false, run: 0 })
  }, [sources.length])
  const [rep, setRep] = useState<Report | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (p = pick) => {
    if (!p) return
    if (p.a === NOW || p.b === NOW) {
      try {
        pending.current = p.a === NOW ? 'a' : 'b'
        await read.start('report')
      } catch (e) { pending.current = null; toast.push('error', errText(e)) }
      return
    }
    setBusy(true)
    setErr(null)
    try { setRep(await api.get(`/api/changes/report?${q({ a: p.a, b: p.b, state: p.state })}`)) } catch (e) { setErr(errText(e)); setRep(null) } finally { setBusy(false) }
  }
  useEffect(() => { if (pick?.run) run(pick) }, [pick?.run])
  if (loading) return <Spinner label="Reading the list of configurations…" />
  if (!pick) return <Empty>No configurations yet: the manager takes a snapshot when it starts.</Empty>
  const set = (k: 'a' | 'b', v: string) => setPick({ ...pick, [k]: v })
  const reading = read.active && pending.current
  return (
    <div className="stack">
      <Card title="Compare two configurations">
        <div className="chg-pick">
          <Field label="A (before)"><SourceSelect value={pick.a} onChange={(v) => set('a', v)} sources={sources} label="A, before" other={pick.b} /></Field>
          <button className="btn ghost icon chg-swap" title="Swap A and B" aria-label="Swap A and B" onClick={() => setPick({ ...pick, a: pick.b, b: pick.a })}><I.refresh /></button>
          <Field label="B (after)"><SourceSelect value={pick.b} onChange={(v) => set('b', v)} sources={sources} label="B, after" other={pick.a} /></Field>
          <div className="chg-pick-go">
            <label className="row nowrap small" title="Also compare read-only state attributes (operational states, counters, measurements)">
              <input type="checkbox" checked={pick.state} onChange={(e) => setPick({ ...pick, state: e.target.checked, run: rep ? pick.run + 1 : pick.run })} /> Include state
            </label>
            <button className="btn primary" disabled={busy || !!reading || pick.a === pick.b} onClick={() => setPick({ ...pick, run: pick.run + 1 })}>
              {busy || reading ? <span className="spinner" /> : <I.diff />} Compare
            </button>
          </div>
        </div>
        {(pick.a === NOW || pick.b === NOW) && !read.active && <div className="small muted" style={{ marginTop: 8 }}>“Running now” reads the whole configuration from the node first (30-90 s) and keeps it as a snapshot, so the report can be opened again.</div>}
        {read.active && read.job && <div style={{ marginTop: 10 }}><ReadProgress job={read.job} /></div>}
      </Card>
      {err && <ErrorBox error={err} onRetry={() => run()} />}
      {busy && !rep && <Spinner label="Comparing…" />}
      {rep && <ReportView rep={rep} pick={pick} />}
    </div>
  )
}

// ------------------------------------------------------------------ the report
function ReportView({ rep, pick }: { rep: Report; pick: { a: string; b: string; state: boolean } }) {
  const [text, setText] = useState('')
  const [area, setArea] = useState('')
  const [who, setWho] = useState('')
  const [kind, setKind] = useState('')
  const [hidden, setHidden] = useState(false)
  const [limit, setLimit] = useState(300)
  const [jsel, setJsel] = useState<number | null>(null)
  useEffect(() => { setArea(''); setWho(''); setKind(''); setLimit(300) }, [rep])
  const s = rep.summary
  const rows = useMemo(() => {
    const t = text.trim().toLowerCase()
    return rep.rows.filter((r) => {
      if (r.hidden && !hidden) return false
      if (area && r.area !== area) return false
      if (who && r.who.by !== who) return false
      if (kind && r.kind !== kind) return false
      if (!t) return true
      const hay = `${r.dn} ${r.cls} ${r.attr || ''} ${JSON.stringify(r.before ?? '')} ${JSON.stringify(r.after ?? '')} ${r.attrs ? JSON.stringify(r.attrs) : ''} ${r.who.entries.map((i) => `#${i} ${rep.journal[i]?.user || ''}`).join(' ')}`.toLowerCase()
      return hay.includes(t)
    })
  }, [rep, text, area, who, kind, hidden])
  const order = rep.areas.map((a) => a.key)
  const groups = useMemo(() => {
    const g: Record<string, Row[]> = {}
    let n = 0
    for (const k of order) {
      for (const r of rows) {
        if (r.area !== k) continue
        if (n++ >= limit) break
        ;(g[k] = g[k] || []).push(r)
      }
    }
    return g
  }, [rows, limit])
  const exp = (fmt: string) => download(`/api/changes/report/export?${q({ a: pick.a, b: pick.b, state: pick.state, fmt, hidden: hidden || undefined })}`)
  const filtered = !!(text || area || who || kind)
  return (
    <div className="stack">
      <Card title="Report" actions={<div className="row nowrap chg-exports">
        <span className="small muted">Export</span>
        <button className="btn sm" onClick={() => exp('html')} title="Standalone page for printing or Print → PDF"><I.download /> HTML</button>
        <button className="btn sm" onClick={() => exp('csv')}><I.download /> CSV</button>
        <button className="btn sm" onClick={() => exp('json')}><I.download /> JSON</button>
      </div>}>
        <div className="chg-ab">
          <div><span className="chg-tag">A</span><div><div>{rep.a.title}</div>{rep.a.note && <div className="small muted">{rep.a.note}</div>}</div></div>
          <div><span className="chg-tag">B</span><div><div>{rep.b.title}</div>{rep.b.note && <div className="small muted">{rep.b.note}</div>}</div></div>
        </div>
        <div className="small muted chg-notes">
          <span>{rep.include_state ? 'Configuration and state attributes' : 'Configuration attributes only (read-only state left out)'}</span>
          <span>Journal entries between the two reads: {s.journal_in_window} ({fmtTime(rep.window[0])} to {fmtTime(rep.window[1])})</span>
          {rep.reversed && <span className="chg-warn-ink">B is older than A: the report shows the way back from A to B</span>}
          {rep.partial_state && <span>An imported side has no state attributes: state is compared only where both sides have it</span>}
          {[rep.a, rep.b].some((x) => x.kind === 'backup') && <span>A node-backup snapshot is this manager's full read right after it created the backup, not the backup file's contents</span>}
        </div>
      </Card>

      <Tiles min={150}>
        <button className={`tile ${!who ? 'on' : ''}`} onClick={() => setWho('')}><div className="label">Changes</div><div className="value">{s.total}</div><div className="foot">{s.changed} value{s.changed === 1 ? '' : 's'} · {s.added} MO{s.added === 1 ? '' : 's'} added · {s.removed} removed</div></button>
        <button className={`tile ${who === 'manager' ? 'on' : ''}`} onClick={() => setWho(who === 'manager' ? '' : 'manager')}><div className="label">Through this manager</div><div className="value">{s.by_who.manager}</div><div className="foot">matched to the journal</div></button>
        <button className={`tile ${who === 'console' ? 'on' : ''}`} onClick={() => setWho(who === 'console' ? '' : 'console')}><div className="label">Possibly console commands</div><div className="value">{s.by_who.console}</div><div className="foot">a terminal or command was journaled</div></button>
        <button className={`tile ${who === 'outside' ? 'on' : ''}`} onClick={() => setWho(who === 'outside' ? '' : 'outside')}><div className="label">Outside this manager</div><div className={`value ${s.by_who.outside ? 'chg-warn-ink' : ''}`}>{s.by_who.outside}</div><div className="foot">no journal entry explains them</div></button>
      </Tiles>

      <Card flush title="Changes by area" meta={filtered ? `${rows.length} of ${s.total + (hidden ? s.hidden : 0)} shown` : undefined} actions={<div className="row chg-filters">
        <div className="chg-search"><SearchBox value={text} onChange={setText} placeholder="Search MO, attribute, value, user" /></div>
        <select value={area} onChange={(e) => setArea(e.target.value)} aria-label="Area">
          <option value="">All areas</option>
          {rep.areas.filter((a) => a.count).map((a) => <option key={a.key} value={a.key}>{a.label} ({a.count})</option>)}
        </select>
        <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind of change">
          <option value="">Values, added and removed MOs</option><option value="set">Changed values</option><option value="added">Added MOs</option><option value="removed">Removed MOs</option>
        </select>
        <select value={who} onChange={(e) => setWho(e.target.value)} aria-label="Made by">
          <option value="">Anyone</option><option value="manager">Through this manager</option><option value="console">Possibly console commands</option><option value="outside">Outside this manager</option>
        </select>
      </div>}>
        <div className="chg-areas">
          {rep.areas.filter((a) => a.count).map((a) => (
            <button key={a.key} className={`chg-area ${area === a.key ? 'on' : ''}`} onClick={() => setArea(area === a.key ? '' : a.key)}>{a.label} <b>{a.count}</b></button>
          ))}
          {s.hidden > 0 && (
            <span className="small muted chg-hidden">Hidden: {s.hidden} value{s.hidden === 1 ? '' : 's'} the node updates by itself
              {' '}<a onClick={() => setHidden(!hidden)}>{hidden ? 'hide them' : 'show them'}</a></span>
          )}
        </div>
        {!s.total && !hidden && <Empty>No differences{rep.include_state ? '' : ' in the configuration'}.</Empty>}
        {s.total > 0 && !rows.length && <Empty>Nothing matches the filters.</Empty>}
        {order.filter((k) => groups[k]?.length).map((k) => (
          <section key={k} className="chg-group">
            <h3 className="chg-group-h">{rep.areas.find((a) => a.key === k)?.label} <span className="badge">{rows.filter((r) => r.area === k).length}</span></h3>
            <div className="chg-row chg-head" aria-hidden="true"><span>MO</span><span>Attribute</span><span>Before (A)</span><span>After (B)</span><span>Made by</span></div>
            {groups[k].map((r) => <ChangeRow key={r.n} r={r} rep={rep} openJ={setJsel} />)}
          </section>
        ))}
        {rows.length > limit && <div className="chg-more"><button className="btn sm" onClick={() => setLimit(limit + 500)}>Show {Math.min(500, rows.length - limit)} more of {rows.length - limit}</button></div>}
      </Card>
      {jsel !== null && rep.journal[jsel] && <JournalModal e={rep.journal[jsel]} onClose={() => setJsel(null)} />}
    </div>
  )
}

function AttrList({ attrs }: { attrs?: Record<string, any> }) {
  const [all, setAll] = useState(false)
  const e = Object.entries(attrs || {})
  if (!e.length) return <span className="faint small">no configuration attributes</span>
  const shown = all ? e : e.slice(0, 6)
  return (
    <div className="chg-attrs">
      {shown.map(([k, v]) => <div key={k}><span className="attr-name">{k}</span> <ValueView value={v} compact /></div>)}
      {e.length > shown.length && <a className="small" onClick={() => setAll(true)}>show all {e.length}</a>}
    </div>
  )
}

function Val({ v, secret }: { v: any; secret?: boolean }) {
  if (secret) return <span className="faint">{v === null || v === undefined ? 'unset' : '•••••••• (secret)'}</span>
  return <ValueView value={v} />
}

function ChangeRow({ r, rep, openJ }: { r: Row; rep: Report; openJ: (id: number) => void }) {
  const mo = (
    <span className="c-mo">
      <Link className="mono small chg-dn" to={`/config?dn=${encodeURIComponent(r.dn)}`} title={r.dn}>{shortDn(r.dn) || r.dn}</Link>
      <span className="faint small"> {r.cls}</span>
    </span>
  )
  if (r.kind !== 'set') {
    const added = r.kind === 'added'
    return (
      <div className={`chg-row ${r.hidden ? 'is-hidden' : ''}`}>
        {mo}
        <span className="c-attr" title={r.desc}><span className={`chg-op ${added ? 'add' : 'del'}`}>{added ? 'MO added' : 'MO removed'}</span></span>
        <span className="c-before" data-l="Before">{added ? <span className="faint">—</span> : <AttrList attrs={r.attrs} />}</span>
        <span className="c-after" data-l="After">{added ? <AttrList attrs={r.attrs} /> : <span className="faint">—</span>}</span>
        <WhoCell r={r} rep={rep} openJ={openJ} />
      </div>
    )
  }
  return (
    <div className={`chg-row ${r.hidden ? 'is-hidden' : ''}`}>
      {mo}
      <span className="c-attr" title={r.desc || undefined}>
        <span className="chg-attrline"><span className="attr-name">{r.attr}</span>{r.state && <span className="badge chg-state">state</span>}</span>
        {r.desc && <span className="chg-desc small faint">{r.desc}</span>}
      </span>
      <span className="c-before chg-old" data-l="Before"><Val v={r.before} secret={r.secret} /></span>
      <span className="c-after chg-new" data-l="After">
        <Val v={r.after} secret={r.secret} />
        {r.detail && r.detail.length > 0 && (
          <span className="chg-detail small">
            {r.detail.map((d, i) => (
              <span key={i}><span className="mono">{d.path}</span>: {d.note ? d.note : <><ValueView value={d.before} compact /> → <ValueView value={d.after} compact /></>}</span>
            ))}
          </span>
        )}
      </span>
      <WhoCell r={r} rep={rep} openJ={openJ} />
    </div>
  )
}

function WhoCell({ r, rep, openJ }: { r: Row; rep: Report; openJ: (id: number) => void }) {
  const w = r.who
  const ref = (id: number) => {
    const e = rep.journal[id]
    return (
      <a key={id} className="chg-jref" onClick={() => openJ(id)} title={e?.summary}>
        journal #{id}{e ? <> · {e.user} · {fmtTime(e.ts)}</> : null}
        {e && <span className="chg-jsum">{e.summary}</span>}
      </a>
    )
  }
  return (
    <span className="c-who" data-l="Made by">
      {r.hidden && <span className="small faint">Updated by the node ({r.hidden})</span>}
      {!r.hidden && w.by === 'manager' && <>{w.entries.slice(0, 3).map(ref)}{w.entries.length > 3 && <span className="small faint">and {w.entries.length - 3} more</span>}</>}
      {!r.hidden && w.by === 'console' && (
        <>
          <span className="chg-who console"><I.terminal /> Possibly console command {(w.console || []).slice(0, 3).map((i) => <a key={i} onClick={() => openJ(i)}>#{i}</a>).reduce((acc: any[], x, i) => i ? [...acc, ', ', x] : [x], [])}{(w.console || []).length > 3 && ` +${(w.console || []).length - 3}`}</span>
          <span className="small faint">no edit in the journal matches; a terminal or command was journaled in the window</span>
        </>
      )}
      {!r.hidden && w.by === 'outside' && <span className="chg-who outside"><I.alertTri /> {WHO.outside}</span>}
      {w.note && <span className="small chg-warn-ink">{w.note}</span>}
      {w.by !== 'manager' && w.entries.length > 0 && <span className="small faint">journal {w.entries.map((i) => `#${i}`).join(', ')} touched it earlier</span>}
      {w.related && w.related.length > 0 && <span className="small faint">journal {w.related.map((i) => `#${i}`).join(', ')} changed other attributes of this MO</span>}
    </span>
  )
}

function JournalModal({ e, onClose }: { e: JEntry; onClose: () => void }) {
  return (
    <Modal title={`Journal #${e.id}`} onClose={onClose} footer={<Link className="btn" to="/history" onClick={onClose}><I.history /> Open the journal in History</Link>}>
      <dl className="kv">
        <dt>Time</dt><dd>{fmtTime(e.ts)}</dd>
        <dt>User</dt><dd>{e.user}</dd>
        <dt>Kind</dt><dd>{e.kind}</dd>
        <dt>Summary</dt><dd className="mono small" style={{ overflowWrap: 'anywhere' }}>{e.summary}</dd>
        {e.comment && <><dt>Comment</dt><dd>{e.comment}</dd></>}
        {e.undo_of && <><dt>Undo of</dt><dd>#{e.undo_of}</dd></>}
        <dt>Result</dt><dd>{e.ok ? <StatusChip tone="good" label="OK" /> : <StatusChip tone="critical" label="Failed" />}</dd>
      </dl>
    </Modal>
  )
}

// ================================================================== configurations
function Configs({ sources, light, reload, read, compare }: {
  sources: Src[]; light: boolean; reload: () => void; read: ReturnType<typeof useRead>; compare: (a: string, b: string) => void
}) {
  const [kind, setKind] = useState<'' | Kind>('')
  const [text, setText] = useState('')
  const [edit, setEdit] = useState<Src | null>(null)
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const toast = useToast()
  const confirm = useConfirm()
  const counts = useMemo(() => sources.reduce((m: Record<string, number>, s) => ({ ...m, [s.kind]: (m[s.kind] || 0) + 1 }), {}), [sources])
  const list = useMemo(() => {
    const t = text.trim().toLowerCase()
    return sources.filter((s) => (!kind || s.kind === kind) && (!t || `${srcName(s)} ${s.note || ''} ${s.reason} ${s.id} ${fmtTime(s.ts)}`.toLowerCase().includes(t)))
  }, [sources, kind, text])
  const upload = async (f: File) => {
    setImporting(true)
    const form = new FormData()
    form.append('file', f)
    try {
      const m = await api.upload('/api/changes/import', form)
      toast.push('ok', `Imported ${m.label}: ${m.count?.toLocaleString()} MOs, taken ${fmtTime(m.ts)}`)
      reload()
    } catch (e) { toast.push('error', errText(e)) } finally { setImporting(false) }
  }
  const del = async (s: Src) => {
    const ok = await confirm({
      title: `Delete ${KIND_LABEL[s.kind].toLowerCase()} configuration?`, confirm: 'Delete', danger: true,
      typeToConfirm: s.kind === 'saved' ? (s.label || 'delete') : undefined,
      body: <div className="stack"><div>{srcName(s)} · {fmtTime(s.ts)}</div><div className="small muted">Removes this manager's copy only. Nothing on the node changes.</div></div>,
    })
    if (!ok) return
    try { await api.del(`/api/changes/sources/${s.id}`); toast.push('ok', 'Deleted'); reload() } catch (e) { toast.push('error', errText(e)) }
  }
  const newest = sources.find((s) => s.kind !== 'imported')
  return (
    <div className="stack">
      <div className="grid cols-2">
        <Card title="Save the running configuration">
          <div className="stack">
            <div className="small muted">Reads the whole configuration from the node (30-90 s) and keeps it under a name, for example before a change window. Automatic housekeeping never removes it.</div>
            <div><button className="btn primary" disabled={read.active} onClick={() => setSaving(true)}><I.plus /> Save running configuration…</button></div>
          </div>
        </Card>
        <Card title="Import a configuration export">
          <div className="stack">
            <div className="small muted">A file from <b>JSON</b> in the list below (or from another installation): <span className="mono">{'{"ts": …, "mos": {DN: {"q": class, "a": attributes}}}'}</span>, .json or .json.gz. It is compared like any other configuration; its time is the time of the original read.</div>
            <div>
              <input ref={fileRef} type="file" hidden accept=".json,.gz,application/json" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = '' }} />
              <button className="btn" disabled={importing} onClick={() => fileRef.current?.click()}>{importing ? <span className="spinner" /> : <I.upload />} Import JSON…</button>
            </div>
          </div>
        </Card>
      </div>

      <Card flush title="Configurations" meta={`${list.length} of ${sources.length}`} actions={<div className="row chg-filters">
        <div className="btn-group" role="group" aria-label="Kind">
          {([['', 'All'], ['saved', 'Saved'], ['auto', 'Automatic'], ['backup', 'Node backups'], ['imported', 'Imported']] as [string, string][]).map(([k, l]) => (
            <button key={k} className={`btn ${kind === k ? 'on' : ''}`} onClick={() => setKind(k as any)}>{l}{k && counts[k] ? ` ${counts[k]}` : ''}</button>
          ))}
        </div>
        <div className="chg-search"><SearchBox value={text} onChange={setText} placeholder="Search name, note, reason" /></div>
      </div>}>
        {light && <div className="callout" style={{ margin: 12 }}><I.info /><div className="small">Automatic snapshots are off on this instance (light mode): only startup, saved and on-demand reads appear.</div></div>}
        {(kind === 'backup' || (!kind && counts.backup)) && <div className="small muted chg-note">Node-backup snapshots are this manager's full read right after it created the backup. They are not the backup file's contents.</div>}
        {!list.length && <Empty>{sources.length ? 'Nothing matches.' : 'No configurations yet.'}</Empty>}
        {list.length > 0 && (
          <div className="chg-src-list">
            <div className="chg-src chg-head" aria-hidden="true"><span>Taken</span><span>Configuration</span><span>MOs</span><span /></div>
            {list.map((s) => (
              <div key={s.id} className="chg-src">
                <span className="c-when"><span className="nowrap">{fmtTime(s.ts)}</span><span className={`chg-kind k-${s.kind}`}>{KIND_LABEL[s.kind]}</span></span>
                <span className="c-name">
                  <span>{srcName(s)}{s.hold && <span className="badge chg-badge-warn" title="Kept while a detected outside change refers to it">kept for detection</span>}</span>
                  {s.note && <span className="small muted">{s.note}</span>}
                  {s.kind === 'imported' && <span className="small faint">{s.file} · imported {fmtTime((s as any).imported_ts)}{s.config_only ? ' · configuration only' : ''}</span>}
                  {s.kind === 'backup' && <span className="small faint">read right after the node backup {s.backup} was created</span>}
                </span>
                <span className="c-count small muted">{s.count?.toLocaleString()} · {fmtBytes(s.size)}</span>
                <span className="c-act">
                  <button className="btn sm" title="Compare this (A) with the running configuration (B)" onClick={() => compare(s.id, NOW)}><I.diff /> vs now</button>
                  {newest && newest.id !== s.id && <button className="btn sm ghost" title={`Compare with the newest snapshot (${fmtTime(newest.ts)})`} onClick={() => compare(s.id, newest.id)}>vs newest</button>}
                  <button className="btn sm ghost icon" title={s.kind === 'auto' ? 'Keep as a saved configuration' : 'Rename / note'} aria-label="Edit" onClick={() => setEdit(s)}>{s.kind === 'auto' ? <I.pin /> : <I.edit />}</button>
                  {s.kind !== 'imported' && <button className="btn sm ghost" title="Export as JSON (configuration only)" onClick={() => download(`/api/snapshots/${s.id}/export?fmt=json`)}>JSON</button>}
                  {s.kind !== 'imported' && <button className="btn sm ghost" title="Configuration as moshell set commands" onClick={() => download(`/api/snapshots/${s.id}/export?fmt=mos`)}>.mos</button>}
                  <button className="btn sm ghost danger icon" title="Delete this manager's copy" aria-label="Delete" onClick={() => del(s)}><I.trash /></button>
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>
      {saving && <SaveModal onClose={() => setSaving(false)} onSave={async (label, note) => {
        try { await read.start('save', label, note); setSaving(false); toast.push('info', 'Reading the running configuration (30-90 s)…') } catch (e) { toast.push('error', errText(e)) }
      }} />}
      {edit && <EditModal s={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); reload() }} />}
    </div>
  )
}

function SaveModal({ onClose, onSave }: { onClose: () => void; onSave: (label: string, note: string) => void }) {
  const [label, setLabel] = useState('')
  const [note, setNote] = useState('')
  return (
    <Modal title="Save the running configuration" onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={!label.trim()} onClick={() => onSave(label.trim(), note.trim())}><I.download /> Read and save</button>
    </>}>
      <div className="stack">
        <Field label="Name" hint="for example: before the TN port change"><input value={label} onChange={(e) => setLabel(e.target.value)} autoFocus maxLength={120} onKeyDown={(e) => e.key === 'Enter' && label.trim() && onSave(label.trim(), note.trim())} /></Field>
        <Field label="Note (optional)"><textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} /></Field>
        <div className="small muted">Reads the whole configuration from the node (reads only). Kept until you delete it.</div>
      </div>
    </Modal>
  )
}

function EditModal({ s, onClose, onDone }: { s: Src; onClose: () => void; onDone: () => void }) {
  const [label, setLabel] = useState(s.label || (s.kind === 'auto' ? '' : srcName(s)))
  const [note, setNote] = useState(s.note || '')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const save = async (extra: any = {}) => {
    setBusy(true)
    try { await api.patch(`/api/changes/sources/${s.id}`, { label, note, ...extra }); onDone() } catch (e) { toast.push('error', errText(e)) } finally { setBusy(false) }
  }
  const auto = s.kind === 'auto' || s.kind === 'backup'
  return (
    <Modal title={s.kind === 'auto' ? 'Keep as a saved configuration' : `Edit ${KIND_LABEL[s.kind].toLowerCase()} configuration`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      {s.kind === 'saved' && <button className="btn" disabled={busy} title="Housekeeping may remove it later" onClick={() => save({ saved: false })}>Make automatic</button>}
      {s.kind === 'backup' && <button className="btn" disabled={busy} onClick={() => save()}>Save name and note</button>}
      {auto
        ? <button className="btn primary" disabled={busy || !label.trim()} onClick={() => save({ saved: true })}><I.pin /> Keep as saved</button>
        : <button className="btn primary" disabled={busy} onClick={() => save()}>Save</button>}
    </>}>
      <div className="stack">
        <div className="small muted">{fmtTime(s.ts)} · {s.count?.toLocaleString()} MOs</div>
        <Field label="Name"><input value={label} onChange={(e) => setLabel(e.target.value)} autoFocus maxLength={120} /></Field>
        <Field label="Note"><textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} /></Field>
        {auto && <div className="small muted">A saved configuration is never removed by housekeeping.</div>}
      </div>
    </Modal>
  )
}

// ================================================================== detection
function Detected({ det, compare }: { det: { data: any; reload: () => void }; compare: (a: string, b: string) => void }) {
  const [all, setAll] = useState(false)
  const [busy, setBusy] = useState(false)
  const recs = useAsync<any>(() => api.get(`/api/changes/detected?${q({ all: all || undefined })}`), [all])
  const toast = useToast()
  const d = recs.data || det.data
  useEvents((ev) => { if (ev.type === 'config_changes') recs.reload() })
  const reloadAll = () => { recs.reload(); det.reload() }
  const toggle = async () => {
    try { await api.post('/api/changes/detect/settings', { enabled: !d?.enabled }); reloadAll() } catch (e) { toast.push('error', errText(e)) }
  }
  const check = async () => {
    setBusy(true)
    try {
      const r = await api.post('/api/changes/detect/check', {})
      toast.push(r.count ? 'error' : 'ok', r.note ? r.note : r.count ? `${r.count} change${r.count === 1 ? '' : 's'} not made through this manager` : `No outside changes between ${fmtTime(r.ts_a)} and ${fmtTime(r.ts_b)}`)
      reloadAll()
    } catch (e) { toast.push('error', errText(e)) } finally { setBusy(false) }
  }
  const ack = async (ids?: number[]) => {
    try { await api.post('/api/changes/detected/ack', { ids }); reloadAll() } catch (e) { toast.push('error', errText(e)) }
  }
  if (!d) return recs.error ? <ErrorBox error={recs.error} onRetry={recs.reload} /> : <Spinner label="Reading…" />
  const open = (d.records || []).filter((r: any) => !r.acked_ts)
  return (
    <div className="stack">
      <Card title="Change detection" meta={d.enabled ? 'on' : 'off'} actions={<div className="row nowrap">
        <button className="btn sm" disabled={busy} onClick={check} title="Compare the newest snapshot with the last one checked. No node read.">{busy ? <span className="spinner" /> : <I.refresh />} Check now</button>
        <label className="chg-switch"><input type="checkbox" checked={!!d.enabled} onChange={toggle} /> Detect outside changes</label>
      </div>}>
        <div className="stack small">
          <div className="muted">After each automatic snapshot (every {d.interval_min} min) the manager compares it with the last snapshot it checked and lists the configuration changes no journal entry explains: changes made with moshell, Element Manager, ENM or by the node itself. It needs no node reads of its own.</div>
          <div className="row">
            <span>Last checked: {d.last_checked ? (d.last_checked_ts ? `snapshot of ${fmtTime(d.last_checked_ts)}` : d.last_checked) : 'not yet'}</span>
            {d.light && <span className="chg-warn-ink">Automatic snapshots are off on this instance (light mode): use Check now.</span>}
          </div>
        </div>
      </Card>
      <Card flush title={all ? 'All detected changes' : 'Not acknowledged'} meta={`${(d.records || []).length} record${(d.records || []).length === 1 ? '' : 's'}${d.acked ? ` · ${d.acked} acknowledged` : ''}`} actions={<div className="row nowrap">
        <label className="row nowrap small"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show acknowledged</label>
        {open.length > 1 && <button className="btn sm" onClick={() => ack()}><I.check /> Acknowledge all</button>}
      </div>}>
        {!(d.records || []).length && <Empty>{all ? 'Nothing detected yet.' : 'No unacknowledged changes made outside this manager.'}</Empty>}
        {(d.records || []).map((r: any) => <DetRecord key={r.id} r={r} compare={compare} ack={() => ack([r.id])} />)}
      </Card>
    </div>
  )
}

function DetRecord({ r, compare, ack }: { r: any; compare: (a: string, b: string) => void; ack: () => void }) {
  const [open, setOpen] = useState(!r.acked_ts)
  const [text, setText] = useState('')
  const items: any[] = r.items || []
  const t = text.trim().toLowerCase()
  const shown = t ? items.filter((x) => `${x.dn} ${x.attr || ''} ${JSON.stringify(x.before ?? '')} ${JSON.stringify(x.after ?? '')}`.toLowerCase().includes(t)) : items
  return (
    <div className={`chg-det ${r.acked_ts ? 'acked' : ''}`}>
      <div className="chg-det-h">
        <button className="btn ghost sm icon" aria-label={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)}>{open ? <I.down /> : <I.chevron />}</button>
        <div className="grow">
          <div><b>{r.count} change{r.count === 1 ? '' : 's'}</b> between {fmtTime(r.ts_a)} and {fmtTime(r.ts_b)}</div>
          <div className="small muted">
            {Object.entries(r.areas || {}).map(([k, n]: any) => `${AREA[k] || k} ${n}`).join(' · ')} · detected {fmtTime(r.ts)}
            {r.acked_ts && <> · acknowledged by {r.acked_by} {fmtTime(r.acked_ts)}</>}
          </div>
        </div>
        <div className="row nowrap">
          <button className="btn sm" onClick={() => compare(r.snap_a, r.snap_b)}><I.diff /> Report</button>
          {!r.acked_ts && <button className="btn sm primary" onClick={ack}><I.check /> Acknowledge</button>}
        </div>
      </div>
      {open && (
        <div className="chg-det-body">
          {items.length > 8 && <div style={{ maxWidth: 360, marginBottom: 8 }}><SearchBox value={text} onChange={setText} placeholder="Search MO, attribute, value" /></div>}
          {shown.slice(0, 200).map((x, i) => (
            <div key={i} className="chg-det-item">
              <Link className="mono small chg-dn" to={`/config?dn=${encodeURIComponent(x.dn)}`}>{shortDn(x.dn)}</Link>
              <span className="small">
                {x.kind === 'set' ? <><span className="attr-name">{x.attr}</span>: <Val v={x.before} secret={x.secret} /> → <Val v={x.after} secret={x.secret} /></>
                  : <span className={`chg-op ${x.kind === 'added' ? 'add' : 'del'}`}>{x.kind === 'added' ? 'MO added' : 'MO removed'}</span>}
              </span>
              <span className="small faint">{x.who?.by === 'console' ? `possibly console command #${(x.who.console || []).join(', #')}` : 'not made through this manager'}</span>
            </div>
          ))}
          {shown.length > 200 && <div className="small muted">{shown.length - 200} more in the report</div>}
          {r.count > items.length && <div className="small muted">{r.count - items.length} more in the report</div>}
        </div>
      )}
    </div>
  )
}

const AREA: Record<string, string> = {
  sync: 'Synchronization & time', security: 'Security & users', software: 'Software & licences', nr: 'NR', lte: 'LTE radio',
  hardware: 'Hardware & equipment', transport: 'Transport', system: 'System', other: 'Other',
}
