// MO graph: the device's whole MO tree with containment, reference and reservedBy links.
// Three levels of detail: Overview (the tree folded by class, aggregated links, expand in place),
// Focus (one MO, its ancestors, children and 1-3 hops of links) and Problems (integrity checks).
// State lives in the URL (?view=&dn=&hops=&cls=&pr=&table=) so every view can be linked to. The link
// kinds drawn (containment on; references and reservedBy off on first use) are remembered in
// localStorage; a ?kinds= in the URL wins.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { api, q } from '../api'
import { I } from '../icons'
import { useEvents } from '../store'
import { ago, ErrorBox, Spinner } from '../components/ui'
import MoGraphDiagram, { Actions, KindIcon } from '../components/MoGraphDiagram'
import { GraphTable, MembersModal, ProblemSummary, ProblemsTable } from '../components/MoGraphTable'
import {
  DGraph, DNode, DRow, FocusGraph, InstancesResp, LinkKind, Overview, ProblemsResp, fmtN, iconKey, indexOverview,
  projectFocus, projectOverview, rdnOf, shortDn, ROWS_SHOWN,
} from '../components/MoGraphModel'
import '../styles/mograph.css'

type View = 'overview' | 'focus' | 'problems'
const ALL_KINDS: LinkKind[] = ['contain', 'ref', 'rb']
const OPEN_KEY = 'mograph.open'
const KINDS_KEY = 'mograph.kinds'
const DEFAULT_KINDS = 'contain'
const storedKinds = () => { try { return localStorage.getItem(KINDS_KEY) || DEFAULT_KINDS } catch { return DEFAULT_KINDS } }

function loadOpen(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(OPEN_KEY) || 'null')
    if (Array.isArray(v) && v.length) return new Set(v)
  } catch { /* ignore */ }
  return new Set(['ManagedElement'])
}

export default function MoGraph() {
  const nav = useNavigate()
  const [sp, setSp] = useSearchParams()
  const dn = sp.get('dn') || ''
  const view: View = (sp.get('view') as View) || (dn ? 'focus' : 'overview')
  const hops = Math.min(3, Math.max(1, Number(sp.get('hops') || 1) || 1))
  const [kindsLs, setKindsLs] = useState(storedKinds)
  const kindsRaw = sp.get('kinds') || kindsLs
  const kinds = useMemo(() => {
    const k = new Set(kindsRaw.split(',').filter((x): x is LinkKind => (ALL_KINDS as string[]).includes(x)))
    if (!k.size) k.add('contain')
    return k
  }, [kindsRaw])
  const kindsParam = ALL_KINDS.filter((k) => kinds.has(k)).join(',')
  const follows = kinds.has('ref') || kinds.has('rb')
  const problemsOnly = sp.get('pr') === '1'
  const cls = sp.get('cls') || ''
  const table = sp.get('table') === '1'
  const pkind = sp.get('pk') || ''
  const setParam = (patch: Record<string, string | null>, push = false) => {
    const n = new URLSearchParams(sp)
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === '') n.delete(k); else n.set(k, v) }
    setSp(n, { replace: !push })
  }

  // ------------------------------------------------ data
  const [tick, setTick] = useState(0)
  const timer = useRef<number | undefined>(undefined)
  useEvents((ev) => {
    if (ev.type !== 'index' && ev.type !== 'journal' && ev.type !== 'event') return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setTick((t) => t + 1), 2500)
  })
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const [ov, setOv] = useState<{ data: Overview | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true })
  useEffect(() => {
    let off = false
    setOv((s) => ({ ...s, loading: true }))
    api.get<Overview>('/api/mograph/overview')
      .then((d) => { if (!off) setOv({ data: d, error: null, loading: false }) })
      .catch((e) => { if (!off) setOv((s) => ({ ...s, error: String(e?.message || e), loading: false })) })
    return () => { off = true }
  }, [tick])
  const ix = useMemo(() => (ov.data ? indexOverview(ov.data) : null), [ov.data])
  const meta = ov.data?.meta

  // overview state
  const [open, setOpen] = useState<Set<string>>(loadOpen)
  const [showAll, setShowAll] = useState<Set<string>>(new Set())
  const [rows, setRows] = useState<Map<string, InstancesResp | 'loading'>>(new Map())
  useEffect(() => { localStorage.setItem(OPEN_KEY, JSON.stringify(Array.from(open))) }, [open])
  useEffect(() => { setRows(new Map()) }, [tick])
  useEffect(() => {
    if (!ix) return
    for (const id of open) {
      const g = ix.byId.get(id)
      if (!g || g.count <= 1 || rows.has(id)) continue
      setRows((m) => new Map(m).set(id, 'loading'))
      api.get<InstancesResp>(`/api/mograph/instances?${q({ group: id, limit: ROWS_SHOWN })}`)
        .then((r) => setRows((m) => new Map(m).set(id, r)))
        .catch(() => setRows((m) => { const x = new Map(m); x.delete(id); return x }))
    }
  }, [open, ix, rows])

  // focus state
  const [focusOpen, setFocusOpen] = useState('')
  useEffect(() => { setFocusOpen('') }, [dn])
  const [fg, setFg] = useState<{ data: FocusGraph | null; error: string | null; loading: boolean; key: string }>({ data: null, error: null, loading: false, key: '' })
  const fkey = view === 'focus' && dn ? q({ dn, hops: follows ? hops : 1, kinds: kindsParam, cls, problems: problemsOnly ? 1 : '', open: focusOpen }) : ''
  useEffect(() => {
    if (!fkey) return
    let off = false
    setFg((s) => ({ ...s, loading: true, error: null }))
    api.get<FocusGraph>(`/api/mograph/focus?${fkey}`)
      .then((d) => { if (!off) setFg({ data: d, error: null, loading: false, key: fkey }) })
      .catch((e) => { if (!off) setFg((s) => ({ ...s, error: String(e?.message || e), loading: false })) })
    return () => { off = true }
  }, [fkey, tick])

  const [pr, setPr] = useState<{ data: ProblemsResp | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: false })
  useEffect(() => {
    if (view !== 'problems') return
    let off = false
    setPr((s) => ({ ...s, loading: true }))
    api.get<ProblemsResp>('/api/mograph/problems')
      .then((d) => { if (!off) setPr({ data: d, error: null, loading: false }) })
      .catch((e) => { if (!off) setPr((s) => ({ ...s, error: String(e?.message || e), loading: false })) })
    return () => { off = true }
  }, [view, tick])

  // ------------------------------------------------ graph for the current view
  const graph: DGraph | null = useMemo(() => {
    if (view === 'overview' && ov.data && ix) return projectOverview(ov.data, ix, { open, showAll, kinds, problemsOnly, cls, rows })
    if (view === 'focus' && fg.data && dn) return projectFocus(fg.data, 'focus', { kinds, problemsOnly })
    if (view === 'problems' && pr.data) {
      const items = pkind ? pr.data.items.filter((p) => p.kind === pkind) : pr.data.items
      const keep = new Set(items.flatMap((p) => [p.from, p.to]))
      const g = projectFocus({ nodes: pr.data.nodes, links: pr.data.links, focus: null }, 'problems', { kinds: new Set(ALL_KINDS), problemsOnly: false })
      if (!pkind) return g
      // only the problems of the chosen kind (plus their containment context)
      const used = new Set<string>()
      for (const n of g.nodes) if (keep.has(n.id)) { let c: string | null = n.id; while (c && !used.has(c)) { used.add(c); c = g.nodes.find((x) => x.id === c)?.parent ?? null } }
      return { ...g, nodes: g.nodes.filter((n) => used.has(n.id)), links: g.links.filter((l) => used.has(l.from) && used.has(l.to)) }
    }
    return null
  }, [view, ov.data, ix, open, showAll, kinds, problemsOnly, cls, rows, fg.data, dn, pr.data, pkind])

  // ------------------------------------------------ actions
  const [list, setList] = useState<{ title: string; members?: string[]; group?: string } | null>(null)
  const focusOn = (d: string) => { setList(null); setParam({ view: 'focus', dn: d }, true) }
  const openCfg = (d: string) => nav(`/config?dn=${encodeURIComponent(d)}`)
  const toggle = (n: DNode) => setOpen((o) => {
    const x = new Set(o)
    if (x.has(n.id)) { x.delete(n.id); for (const k of Array.from(x)) if (k.startsWith(n.id + ',')) x.delete(k) } else x.add(n.id)
    return x
  })
  const act: Actions = {
    primary: (n) => {
      if (n.kind === 'fold') {
        if (view === 'overview' && n.foldOf) { setShowAll((s) => new Set(s).add(n.foldOf!)); return }
        if (n.cls === '*') { setFocusOpen((o) => (o ? o + ';*' : '*')); return }
        if (n.openable) { setFocusOpen((o) => (o ? `${o};${n.cls}` : n.cls)); return }
        setList({ title: n.label, members: n.members }); return
      }
      if (n.kind === 'more') { setList({ title: `${n.label} (${n.sub})`, members: n.members }); return }
      if (n.kind === 'missing') return
      if (view === 'overview') {
        if (n.expandable) toggle(n)
        else if (n.dn) focusOn(n.dn)
        return
      }
      if (n.role === 'focus' && n.dn) openCfg(n.dn)
      else if (n.dn) focusOn(n.dn)
    },
    focus: focusOn,
    open: openCfg,
    row: (n: DNode, r: DRow) => (r.more ? setList({ title: `${n.cls} instances`, group: n.id }) : focusOn(r.dn)),
    toggle,
    list: (title: string, members: string[]) => setList({ title, members }),
  }
  const setView = (v: View) => setParam({ view: v, pk: null }, true)
  const toggleKind = (k: LinkKind) => {
    const x = new Set(kinds)
    if (x.has(k)) x.delete(k); else x.add(k)
    if (!x.size) return
    const v = ALL_KINDS.filter((y) => x.has(y)).join(',')
    try { localStorage.setItem(KINDS_KEY, v) } catch { /* ignore */ }
    setKindsLs(v)
    if (sp.get('kinds')) setParam({ kinds: null })
  }
  const classes = useMemo(() => {
    if (!ov.data) return [] as { cls: string; count: number }[]
    const m = new Map<string, number>()
    for (const g of ov.data.groups) if (g.count) m.set(g.cls, (m.get(g.cls) || 0) + g.count)
    return Array.from(m.entries()).map(([c, n]) => ({ cls: c, count: n })).sort((a, b) => a.cls.localeCompare(b.cls))
  }, [ov.data])

  const loading = ov.loading || (view === 'focus' && fg.loading) || (view === 'problems' && pr.loading)
  const err = view === 'focus' ? fg.error : view === 'problems' ? pr.error : null
  const probTotal = meta?.problems.total ?? 0
  const probTone = meta?.problems.critical ? 'critical' : probTotal ? 'warning' : 'good'

  return (
    <div className="page mg-page">
      <div className="page-head">
        <div>
          <h1>MO graph</h1>
          <div className="sub">
            {meta && meta.mos ? <>The whole MO tree: {meta.mos.toLocaleString('en-US')} MOs in {meta.classes} classes, {meta.links.ref.toLocaleString('en-US')} references and {meta.links.rb.toLocaleString('en-US')} reservedBy entries.</>
              : 'The whole MO tree with its containment, reference and reservedBy links.'}
          </div>
        </div>
        <div className="grow" />
        {meta && meta.mos > 0 && (
          <button type="button" className={`mg-integrity t-${probTone}`} onClick={() => setView('problems')} title="Show the integrity problems">
            {probTone === 'good' ? <I.checkCircle /> : probTone === 'critical' ? <I.alertOct /> : <I.alertTri />}
            <span>{probTotal ? <><b>{probTotal}</b> integrity problem{probTotal === 1 ? '' : 's'}</> : 'All links consistent'}</span>
            {probTotal > 0 && <span className="muted">{meta.problems.critical} critical · {meta.problems.warning} warning</span>}
          </button>
        )}
      </div>

      <section className="card mg-wrap" aria-labelledby="mg-title">
        <div className="card-head mg-head">
          <h2 id="mg-title" className="mg-sr">MO graph</h2>
          <div className="btn-group" role="group" aria-label="View">
            <button className={`btn sm ${view === 'overview' ? 'on' : ''}`} aria-pressed={view === 'overview'} onClick={() => setView('overview')}><I.layers />Overview</button>
            <button className={`btn sm ${view === 'focus' ? 'on' : ''}`} aria-pressed={view === 'focus'} onClick={() => setParam({ view: 'focus', dn: dn || 'ManagedElement=1' }, true)}><KindIcon k="target" size={13} />Focus</button>
            <button className={`btn sm ${view === 'problems' ? 'on' : ''}`} aria-pressed={view === 'problems'} onClick={() => setView('problems')}>
              {probTone === 'good' ? <I.checkCircle /> : <I.alertTri />}Problems{probTotal ? <span className={`mg-count t-${probTone}`}>{probTotal}</span> : null}
            </button>
          </div>
          <MoSearch onFocus={focusOn} onClass={(c, n, only) => (n === 1 && only ? focusOn(only) : setParam({ view: 'overview', cls: c }, true))} />
          {view === 'focus' && (
            <div className="btn-group" role="group" aria-label="Link hops" title={follows ? 'How many reference / reservedBy hops to follow from the focused MO' : 'Turn on References or reservedBy to follow links from the focused MO'}>
              {[1, 2, 3].map((h) => <button key={h} className={`btn sm ${follows && hops === h ? 'on' : ''}`} aria-pressed={follows && hops === h} disabled={!follows} onClick={() => setParam({ hops: h === 1 ? null : String(h) })}>{h} hop{h > 1 ? 's' : ''}</button>)}
            </div>
          )}
          <div className="btn-group" role="group" aria-label="Presentation">
            <button className={`btn sm ${!table ? 'on' : ''}`} aria-pressed={!table} onClick={() => setParam({ table: null })}>Diagram</button>
            <button className={`btn sm ${table ? 'on' : ''}`} aria-pressed={table} onClick={() => setParam({ table: '1' })}>Table view</button>
          </div>
          <button className="btn sm ghost icon" title="Refresh" aria-label="Refresh" onClick={() => setTick((t) => t + 1)}><I.refresh /></button>
        </div>

        {view !== 'problems' && (
          <div className="mg-filters">
            <span className="mg-flabel">Links</span>
            {([['contain', 'Containment'], ['ref', 'References'], ['rb', 'reservedBy']] as [LinkKind, string][]).map(([k, label]) => (
              <button key={k} type="button" className={`mg-chip k-${k} ${kinds.has(k) ? 'on' : ''}`} aria-pressed={kinds.has(k)} onClick={() => toggleKind(k)}>
                <span className={`mg-sw k-${k}`} />{label}
              </button>
            ))}
            <button type="button" className={`mg-chip k-prob ${problemsOnly ? 'on' : ''}`} aria-pressed={problemsOnly} onClick={() => setParam({ pr: problemsOnly ? null : '1' })}>
              <I.alertTri />Problems only
            </button>
            <span className="mg-fsep" />
            <ClassFilter value={cls} classes={classes} onChange={(c) => setParam({ cls: c || null })} />
            {view === 'overview' && ix && (
              <button type="button" className="btn sm ghost" title="Open every group that has child groups, and show folded siblings"
                disabled={Array.from(ix.kids.keys()).every((id) => open.has(id)) && Array.from(ix.kids.keys()).every((id) => showAll.has(id))}
                onClick={() => { const all = Array.from(ix.kids.keys()); setOpen(new Set(all)); setShowAll(new Set(all)) }}>Expand all</button>
            )}
            {view === 'overview' && (open.size > 1 || showAll.size > 0) && (
              <button type="button" className="btn sm ghost" onClick={() => { setOpen(new Set(['ManagedElement'])); setShowAll(new Set()) }}>Collapse all</button>
            )}
            <span className="grow" />
            <span className="mg-meta muted">
              {loading && <span className="mg-sync">Updating ·</span>}
              {meta ? <>index {meta.indexTs ? ago(meta.indexTs) : '—'} · graph built in {Math.round(meta.buildMs)} ms</> : 'reading the MO index…'}
            </span>
          </div>
        )}

        {view === 'focus' && fg.data && (
          <nav className="mg-crumbs" aria-label="Focused MO">
            {fg.data.crumbs.map((c) => (
              <React.Fragment key={c.dn}>
                <button type="button" className="mg-crumb" onClick={() => focusOn(c.dn)}>{c.label}</button><span className="faint">›</span>
              </React.Fragment>
            ))}
            <b className="mg-crumb cur">{rdnOf(fg.data.focus)}</b>
            <span className="grow" />
            {fg.data.truncated && <span className="mg-note t-warning"><I.alertTri />More links than shown: the view stops at 140 MOs</span>}
            <button className="btn sm" onClick={() => openCfg(fg.data!.focus)}><I.external />Open in Configuration</button>
          </nav>
        )}
        {view === 'overview' && cls && (
          <div className="mg-crumbs"><span className="muted small">Class filter: groups of <b className="mono">{cls}</b>, the groups they link to, and their ancestors.</span><span className="grow" /><button className="btn sm ghost" onClick={() => setParam({ cls: null })}><I.x />Clear</button></div>
        )}

        <div className="card-body flush">
          {ov.error && !ov.data && <div style={{ padding: 14 }}><ErrorBox error={ov.error} onRetry={() => setTick((t) => t + 1)} /></div>}
          {err && <div style={{ padding: 14 }}><ErrorBox error={err} onRetry={() => setTick((t) => t + 1)} /></div>}
          {!ov.data && !ov.error && <div className="mg-loading"><Spinner label="Building the MO graph…" /></div>}
          {ov.data && !meta?.mos && <div className="mg-loading muted">The MO index is not ready yet; the graph appears once the node has been read.</div>}
          {view === 'focus' && !dn && <div className="mg-loading muted">Search for an MO above to focus on it.</div>}
          {view === 'problems' && pr.data && (
            <div className="mg-problems">
              <ProblemSummary byKind={pr.data.meta.problems?.byKind || {}} active={pkind} onPick={(k) => setParam({ pk: k || null })} />
              {!table && graph && graph.nodes.length > 0 && (
                <MoGraphDiagram g={graph} act={act} height="auto" />
              )}
              <ProblemsTable items={pr.data.items} kind={pkind} onFocus={focusOn} onOpen={openCfg} />
            </div>
          )}
          {view !== 'problems' && graph && meta?.mos ? (
            table ? <GraphTable g={graph} act={act} /> : <MoGraphDiagram g={graph} act={act} />
          ) : null}
        </div>
      </section>
      {list && <MembersModal title={list.title} members={list.members} group={list.group} onClose={() => setList(null)} onFocus={focusOn} onOpen={openCfg} />}
    </div>
  )
}

// ---------------------------------------------------------------- search (DN / class / id)
type SearchResp = { mos: { dn: string; cls: string; id: string; q: string | null; counts: any }[]; classes: { cls: string; q: string | null; count: number; groups: string[] }[]; total: number }

function MoSearch({ onFocus, onClass }: { onFocus: (dn: string) => void; onClass: (cls: string, count: number, only?: string) => void }) {
  const [text, setText] = useState('')
  const [res, setRes] = useState<SearchResp | null>(null)
  const [openList, setOpenList] = useState(false)
  const [sel, setSel] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const [rect, setRect] = useState<DOMRect | null>(null)
  useEffect(() => {
    const s = text.trim()
    if (!s) { setRes(null); return }
    let off = false
    const t = setTimeout(() => {
      api.get<SearchResp>(`/api/mograph/search?${q({ q: s, limit: 12 })}`).then((r) => { if (!off) { setRes(r); setSel(0) } }).catch(() => {})
    }, 180)
    return () => { off = true; clearTimeout(t) }
  }, [text])
  useLayoutEffect(() => {
    if (!openList) return
    const place = () => box.current && setRect(box.current.getBoundingClientRect())
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place) }
  }, [openList, res])
  type Opt = { key: string; kind: 'class' | 'mo'; label: string; sub: string; run: () => void; icon: string }
  const opts: Opt[] = []
  for (const c of res?.classes || []) {
    opts.push({ key: `c:${c.cls}`, kind: 'class', label: c.cls, sub: `${fmtN(c.count)} instance${c.count === 1 ? '' : 's'} · class filter`, icon: iconKey(c.cls, 'group'),
      run: () => onClass(c.cls, c.count, c.count === 1 ? (res?.mos.find((m) => m.cls === c.cls)?.dn) : undefined) })
  }
  for (const m of res?.mos || []) {
    opts.push({ key: m.dn, kind: 'mo', label: rdnOf(m.dn), sub: shortDn(m.dn.slice(0, m.dn.lastIndexOf(','))) || 'root', icon: iconKey(m.cls, 'mo'), run: () => onFocus(m.dn) })
  }
  const choose = (o?: Opt) => {
    if (!o) return
    o.run()
    setOpenList(false)
    setText('')
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpenList(true); setSel((s) => Math.min(opts.length - 1, s + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); const s = text.trim(); if (/^ManagedElement=/.test(s) && !opts.length) { onFocus(s); setText('') } else choose(opts[sel]) }
    else if (e.key === 'Escape') { setOpenList(false); (e.target as HTMLInputElement).blur() }
  }
  const showList = openList && text.trim() && res
  return (
    <div className="mg-search search" ref={box}>
      <I.search />
      <input value={text} placeholder="Find an MO: DN, class or id (e.g. TN_C, EUtranCellFDD=2)" aria-label="Find an MO by DN, class or id"
        role="combobox" aria-expanded={!!showList} aria-controls="mg-search-list" aria-autocomplete="list"
        aria-activedescendant={showList && opts[sel] ? `mg-opt-${sel}` : undefined}
        onChange={(e) => { setText(e.target.value); setOpenList(true) }} onFocus={() => setOpenList(true)}
        onBlur={() => setTimeout(() => setOpenList(false), 150)} onKeyDown={onKey} />
      {showList && rect && createPortal(
        <div className="mg-sdrop" id="mg-search-list" role="listbox" style={{ left: rect.left, top: rect.bottom + 6, width: Math.max(rect.width, 420) }}>
          {!opts.length && <div className="mg-sempty muted">No MO matches “{text.trim()}”.</div>}
          {opts.map((o, i) => (
            <div key={o.key} id={`mg-opt-${i}`} role="option" aria-selected={i === sel} className={`mg-sopt ${i === sel ? 'sel' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); choose(o) }} onMouseEnter={() => setSel(i)}>
              <span className="mg-ic sm"><KindIcon k={o.icon} size={13} /></span>
              <span className="mg-slabel">{o.label}</span>
              <span className="mg-ssub">{o.sub}</span>
              <span className="mg-skind">{o.kind === 'class' ? 'Class' : 'Focus'}</span>
            </div>
          ))}
          {res && res.total > res.mos.length && <div className="mg-sempty faint">{fmtN(res.total)} matches; refine to narrow down.</div>}
        </div>,
        document.body,
      )}
    </div>
  )
}

function ClassFilter({ value, classes, onChange }: { value: string; classes: { cls: string; count: number }[]; onChange: (c: string) => void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const commit = (v: string) => {
    const s = v.trim()
    if (!s) { onChange(''); return }
    const hit = classes.find((c) => c.cls.toLowerCase() === s.toLowerCase())
    if (hit) onChange(hit.cls)
  }
  return (
    <label className="mg-cfilter">
      <span className="mg-flabel">Class</span>
      <input className="input-sm mono" list="mg-classes" value={text} placeholder="any class" aria-label="Class filter"
        onChange={(e) => { setText(e.target.value); if (classes.some((c) => c.cls === e.target.value)) onChange(e.target.value) }}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(text); if (e.key === 'Escape') { setText(''); onChange('') } }}
        onBlur={() => commit(text)} />
      <datalist id="mg-classes">{classes.map((c) => <option key={c.cls} value={c.cls}>{`${c.count} MO${c.count === 1 ? '' : 's'}`}</option>)}</datalist>
      {value && <button type="button" className="btn sm ghost icon" aria-label="Clear the class filter" onClick={() => onChange('')}><I.x /></button>}
    </label>
  )
}
