// Live topology of the node's active configuration: Core → Transport → Baseband → Radio → Cells.
// The graph comes from GET /api/topology/graph (built from the MO index). Layout is computed here:
// layered columns, barycentre ordering, isotonic (PAV) vertical alignment, dummy lanes for long links.
// Cards are HTML (crisp text, focusable); links are SVG beneath them.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { I } from '../icons'
import { useEvents } from '../store'
import { ago, ErrorBox, Spinner, StatusChip, useAsync } from './ui'
import '../styles/topology.css'

import { Tone, Alarms, GNode, GEdge, Graph, RANK, worst, uniq, KIND, VLink, View, ROW_RANK, buildView, GROUP_AT, GROUP_MIN, GROUP_SHOW, groupCells } from './topo/model'
import { measureCtx, measured, textW, cardTag, headNeed, HEAD, SIDE, PAD_Y, CARD_H, CARD_H_DENSE, PORTS_H, ROW_H, ROWS_PAD, GAP_Y, DUMMY_H, DENSE_AT, Box, Seg, Lay, anchorOf, pav } from './topo/geom'
import { VARIANTS, variantById, type LayoutVariant } from './topo/variants'

// the layout a user picked (saved only on an explicit pick, so a new default reaches everyone else)
const LAYOUT_KEY = 'topo.layout'
export type { Tone, GNode, GEdge, Graph } from './topo/model'
export { buildView } from './topo/model'

// ---------------------------------------------------------------- icons (topology only)
const ic = (d: React.ReactNode) => ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
)
const TI: Record<string, (p: { size?: number }) => React.ReactElement> = {
  core: ic(<><path d="M7 18.5a4.5 4.5 0 0 1-.7-8.95 6 6 0 0 1 11.5-1.3A4.2 4.2 0 0 1 17.2 18.5z" /><path d="M9.5 14.5h5" /></>),
  tower: ic(<><path d="M12 11v10M8.5 21L12 11l3.5 10M9.7 17.5h4.6" /><circle cx="12" cy="8" r="1.5" /><path d="M8.6 4.6a4.8 4.8 0 0 0 0 6.8M15.4 4.6a4.8 4.8 0 0 1 0 6.8" /></>),
  clock: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>),
  satellite: ic(<><path d="M10.5 6.5l7 7-3 3-7-7z" /><path d="M12.5 4.5l2-2 3 3-2 2M6.5 10.5l-2 2 3 3 2-2" /><path d="M14.5 19a4.5 4.5 0 0 0 4.5-4.5M14.5 22A7.5 7.5 0 0 0 22 14.5" /></>),
  router: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M9.5 9.5L7 7m0 0v2.4M7 7h2.4M14.5 14.5L17 17m0 0v-2.4m0 2.4h-2.4M14.5 9.5L17 7m0 0h-2.4M17 7v2.4M9.5 14.5L7 17m0 0h2.4M7 17v-2.4" /></>),
  link: ic(<><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>),
  globe: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.4 2.6 3.5 5.4 3.5 8.5s-1.1 5.9-3.5 8.5C9.6 17.9 8.5 15.1 8.5 12s1.1-5.9 3.5-8.5z" /></>),
  route: ic(<><path d="M12 3v18M12 5h6l2 2.5-2 2.5h-6M12 12H6l-2 2.5L6 17h6" /></>),
  iface: ic(<><rect x="4" y="6" width="16" height="12" rx="2" /><path d="M8 10v4M12 10v4M16 10v4" /></>),
  tag: ic(<><path d="M3.5 12.5V4.5h8l9 9-8 8z" /><circle cx="7.8" cy="8.8" r="1.2" /></>),
  bbu: ic(<><rect x="2.5" y="6" width="19" height="12" rx="2" /><path d="M6 10h5M6 14h3" /><circle cx="15" cy="12" r=".9" /><circle cx="18" cy="12" r=".9" /></>),
  cpu: ic(<><rect x="6" y="6" width="12" height="12" rx="2" /><rect x="9.5" y="9.5" width="5" height="5" rx="1" /><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" /></>),
  pulse: ic(<path d="M3 12h4l2-5.5 4 11 2-5.5h6" />),
  eth: ic(<><path d="M5 4.5h14v10.5h-3V19H8v-4H5z" /><path d="M9 8v2.5M12 8v2.5M15 8v2.5" /></>),
  fiber: ic(<><circle cx="6.5" cy="12" r="3" /><circle cx="17.5" cy="12" r="3" /><path d="M9.5 12h5" /></>),
  radio: ic(<><rect x="7.5" y="9" width="9" height="12" rx="1.5" /><path d="M10.5 13h3M10.5 16h3" /><path d="M9 6a4.5 4.5 0 0 1 6 0M6.5 3.5a8 8 0 0 1 11 0" /></>),
  hub: ic(<><rect x="3" y="7" width="18" height="7" rx="1.5" /><path d="M7 10.5h.01M10 10.5h.01" /><path d="M7 14v3.5M12 14v3.5M17 14v3.5" /><circle cx="7" cy="19.5" r="1.3" /><circle cx="12" cy="19.5" r="1.3" /><circle cx="17" cy="19.5" r="1.3" /></>),
  dot: ic(<><circle cx="12" cy="12" r="3" /><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4" /></>),
  sector: ic(<><path d="M12 13L5.6 6.6a9 9 0 0 1 12.8 0z" /><path d="M12 13v8" /></>),
  wave: ic(<path d="M2.5 12c1.6-4 3.2-4 4.8 0s3.2 4 4.8 0 3.2-4 4.8 0 3.2 4 4.6 0" />),
  hex: ic(<><path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" /><circle cx="12" cy="12" r="2.2" /></>),
  hexnr: ic(<><path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" /><path d="M12 7.5l3.9 2.25v4.5L12 16.5l-3.9-2.25v-4.5z" /></>),
}
const KIND_ICON: Record<string, string> = {
  mme: 'core', amf: 'core', x2: 'tower', x2nr: 'tower', xn: 'tower', ntp: 'clock', sync: 'satellite',
  router: 'router', sctp: 'link', ipv4: 'globe', ipv6: 'globe', route: 'route', interface: 'iface', vlan: 'tag', lagport: 'tag', bridge: 'tag',
  baseband: 'bbu', enodeb: 'cpu', gnbdu: 'cpu', gnbcucp: 'cpu', gnbcuup: 'cpu', nodeb: 'cpu', bts: 'cpu', clock: 'pulse',
  tnport: 'eth', syncport: 'pulse', riport: 'fiber', radio: 'radio', iru: 'hub', radiodot: 'dot', sector: 'sector',
  carrier: 'wave', nrcarrier: 'wave', lte: 'hex', nr: 'hexnr', cellgroup: 'hex', placeholder: 'hex',
}
const KindIcon = ({ kind, size }: { kind: string; size?: number }) => {
  const C = TI[KIND_ICON[kind] || 'cpu']
  return <C size={size} />
}

const toneWord = (t: Tone) => (t === 'good' ? 'OK' : t === 'warning' ? 'Warning' : t === 'critical' ? 'Fault' : 'Configured')
function ToneIcon({ tone, status }: { tone: Tone; status?: string }) {
  if (status === 'Locked' || status === 'Cell locked') return <I.lock />
  if (tone === 'good') return <I.checkCircle />
  if (tone === 'critical') return <I.alertOct />
  if (tone === 'warning') return <I.alertTri />
  return <I.minusCircle />
}
/** Status pip: colour + icon + text, always together. */
const SHORT: Record<string, string> = { Enabled: 'Up', Disabled: 'Down', 'Dependency locked': 'Dep. locked', 'Dependency failed': 'Dep. failed' }
function Pip({ n, className, short }: { n: GNode; className?: string; short?: boolean }) {
  const text = n.status || toneWord(n.tone)
  return (
    <span className={`tp-pip t-${n.tone} ${className || ''}`} title={short && SHORT[text] ? text : undefined}>
      <ToneIcon tone={n.tone} status={n.status} />
      <span className="tp-pip-t">{(short && SHORT[text]) || text}</span>
    </span>
  )
}
const sevTone = (s?: string | null): Tone => (s === 'CRITICAL' || s === 'MAJOR' ? 'critical' : s ? 'warning' : 'neutral')

// ---------------------------------------------------------------- highlight path
function pathOf(v: View, start: string) {
  const nodes = new Set<string>([start, v.unit(start)])
  const links = new Set<string>()
  const outBy = new Map<string, VLink[]>(), inBy = new Map<string, VLink[]>()
  for (const l of v.links) {
    const a = v.unit(l.from), b = v.unit(l.to)
    if (!outBy.has(a)) outBy.set(a, [])
    outBy.get(a)!.push(l)
    if (!inBy.has(b)) inBy.set(b, [])
    inBy.get(b)!.push(l)
  }
  const isRow = start !== v.unit(start)
  const card = v.unit(start)
  const walk = (first: VLink[], dir: 'down' | 'up') => {
    const q = [...first]
    const seen = new Set<string>()
    while (q.length) {
      const l = q.shift()!
      if (seen.has(l.id)) continue
      seen.add(l.id)
      links.add(l.id)
      const nx = dir === 'down' ? l.to : l.from
      for (const e of [l.from, l.to]) { nodes.add(e); nodes.add(v.unit(e)) }
      q.push(...((dir === 'down' ? outBy : inBy).get(v.unit(nx)) || []))
    }
  }
  const own = (dir: 'down' | 'up') => ((dir === 'down' ? outBy : inBy).get(card) || []).filter((l) => !isRow || (dir === 'down' ? l.from : l.to) === start || (dir === 'down' ? l.from : l.to) === card)
  walk(own('down'), 'down')
  walk(own('up'), 'up')
  // a cell group reached as a whole lights all its cells (unless the trace started on one of them)
  for (const id of Array.from(nodes)) {
    if (v.byId.get(id)?.kind !== 'cellgroup' || (isRow && id === card)) continue
    for (const r of v.rows.get(id) || []) nodes.add(r.id)
  }
  return { nodes, links }
}

// ---------------------------------------------------------------- component
export default function Topology() {
  const nav = useNavigate()
  const [expanded, setExpanded] = useState(() => localStorage.getItem('topo.expanded') === '1')
  const [table, setTable] = useState(false)
  const g = useAsync(() => api.get<Graph>('/api/topology/graph'), [], { interval: 60000 })
  const timer = useRef<number | undefined>(undefined)
  useEvents((ev) => {
    if (ev.type !== 'index' && ev.type !== 'journal' && ev.type !== 'event' && ev.type !== 'mo') return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => g.reload(), 1000)
  })
  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => { localStorage.setItem('topo.expanded', expanded ? '1' : '0') }, [expanded])
  const [variantId, setVariantId] = useState(() => variantById(localStorage.getItem(LAYOUT_KEY)).id)
  const pickVariant = (id: string) => { setVariantId(id); localStorage.setItem(LAYOUT_KEY, id) }
  useEffect(() => { localStorage.removeItem('topo.variant') }, [])  // the old key was saved on every visit
  const variant = variantById(variantId)
  const [, tick] = useState(0)
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 15000); return () => clearInterval(t) }, [])

  const data = g.data
  const counts = data?.meta?.counts
  return (
    <section className="card tp-wrap" aria-labelledby="tp-title">
      <div className="card-head tp-head">
        <h2 id="tp-title">Live topology</h2>
        <span className="meta">
          {data ? <>
            {counts?.cells ?? 0} cell{counts?.cells === 1 ? '' : 's'} · {counts?.cellsEnabled ?? 0} enabled · updated {ago(data.meta?.ts)}
            {g.loading && <span className="tp-sync" aria-hidden="true" />}
          </> : 'reading the MO index…'}
        </span>
        {VARIANTS.length > 1 && !table && (
          <label className="tp-variant" title={variant.blurb}>
            <span>Layout</span>
            <select value={variantId} onChange={(e) => pickVariant(e.target.value)} aria-label="Diagram layout">
              {VARIANTS.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
        )}
        <div className="btn-group" role="group" aria-label="Detail level">
          <button className={`btn sm ${!expanded ? 'on' : ''}`} aria-pressed={!expanded} onClick={() => setExpanded(false)}>Compact</button>
          <button className={`btn sm ${expanded ? 'on' : ''}`} aria-pressed={expanded} onClick={() => setExpanded(true)}>Expanded</button>
        </div>
        <div className="btn-group" role="group" aria-label="Presentation">
          <button className={`btn sm ${!table ? 'on' : ''}`} aria-pressed={!table} onClick={() => setTable(false)}>Diagram</button>
          <button className={`btn sm ${table ? 'on' : ''}`} aria-pressed={table} onClick={() => setTable(true)}>Table view</button>
        </div>
        <button className="btn sm ghost icon" title="Refresh topology" aria-label="Refresh topology" onClick={() => g.reload()}><I.refresh /></button>
      </div>
      <div className="card-body flush">
        {g.error && !data && <div style={{ padding: 14 }}><ErrorBox error={g.error} onRetry={g.reload} /></div>}
        {!data && !g.error && <div className="tp-loading"><Spinner label="Building topology…" /></div>}
        {data && !data.nodes.length && <div className="tp-loading muted">The MO index is not ready yet; the topology appears once the node has been read.</div>}
        {data && data.nodes.length > 0 && (
          table
            ? <TopologyTable g={data} expanded={expanded} onOpen={(dn) => nav(`/config?dn=${encodeURIComponent(dn)}`)} />
            : <Diagram g={data} expanded={expanded} variant={variant} onOpen={(dn) => nav(`/config?dn=${encodeURIComponent(dn)}`)} />
        )}
      </div>
    </section>
  )
}

function Diagram({ g, expanded, variant, onOpen }: { g: Graph; expanded: boolean; variant: LayoutVariant; onOpen: (dn: string) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setWidth(el.clientWidth)
    let raf = 0
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => setWidth(el.clientWidth))
    })
    ro.observe(el)
    return () => { ro.disconnect(); cancelAnimationFrame(raf) }
  }, [])
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set())
  const toggle = (id: string) => setOpenGroups((o) => { const x = new Set(o); if (x.has(id)) x.delete(id); else x.add(id); return x })
  const view = useMemo(() => buildView(g, expanded, openGroups), [g, expanded, openGroups])
  // label widths are measured on a canvas: re-measure once the web fonts have loaded
  const [fontGen, setFontGen] = useState(0)
  useEffect(() => {
    let off = false
    const redo = () => { if (!off) { measured.clear(); setFontGen((x) => x + 1) } }
    document.fonts?.ready.then(redo)
    document.fonts?.addEventListener?.('loadingdone', redo)
    return () => { off = true; document.fonts?.removeEventListener?.('loadingdone', redo) }
  }, [])
  const lay = useMemo(() => (width ? variant.layout(g, view, width - 2) : null), [g, view, width, fontGen, variant])
  const [hover, setHover] = useState<string | null>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const active = hover ?? focus
  const hl = useMemo(() => (active && view.byId.has(active) ? pathOf(view, active) : null), [active, view])

  // briefly pulse nodes whose state changed since the previous fetch
  const prev = useRef<Map<string, string> | null>(null)
  const [changed, setChanged] = useState<Set<string>>(new Set())
  useEffect(() => {
    const now = new Map(g.nodes.map((n) => [n.id, `${n.tone}|${n.status}|${n.alarms?.count || 0}`]))
    if (prev.current) {
      const ch = new Set<string>()
      now.forEach((v, k) => { if (prev.current!.get(k) !== v) ch.add(k) })
      if (ch.size) {
        setChanged(ch)
        const t = setTimeout(() => setChanged(new Set()), 2600)
        prev.current = now
        return () => clearTimeout(t)
      }
    }
    prev.current = now
  }, [g])

  const open = (n: GNode) => n.dn && onOpen(n.dn)
  const key = (n: GNode) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); open(n) }
    if (e.key === 'Escape') (e.currentTarget as HTMLElement).blur()
  }
  const dimmed = (id: string) => !!hl && !hl.nodes.has(id)

  return (
    <div className="tp-diagram">
      <div className="tp-stage-wrap" ref={ref}>
        {lay && (
          <div className="tp-stage" style={{ width: lay.width * lay.scale, height: lay.height * lay.scale }}>
            <div className={`tp-canvas v-${variant.id} ${lay.cls || ''} ${hl ? 'has-hl' : ''}`} data-variant={variant.id}
              style={{ width: lay.width, height: lay.height, transform: lay.scale !== 1 ? `scale(${lay.scale})` : undefined }}>
              {lay.layers.map((L) => (
                <div key={L.id} className={`tp-lane ${L.y != null ? 'band' : ''}`} aria-hidden="true"
                  style={L.y != null ? { left: L.x, top: L.y, width: L.w, height: L.h } : { left: L.x - 12, width: L.w + 24, height: lay.height - 12 }}>
                  <div className="tp-lane-head"><span>{L.label}</span><b>{L.count}</b></div>
                </div>
              ))}
              <svg className="tp-edges" width={lay.width} height={lay.height} aria-hidden="true" data-crossings={lay.crossings} data-straight={lay.straight}>
                {lay.paths.map((p) => {
                  const on = hl?.links.has(p.link.id)
                  const cls = `t-${p.link.tone} ${hl ? (on ? 'on' : 'dim') : ''}`
                  return (
                    <g key={p.link.id} className={`tp-link ${cls}`} data-link={p.link.id}>
                      <path className="tp-glow" d={p.d} />
                      <path className="tp-line" d={p.d} />
                      {p.link.tone === 'good' && <path className="tp-flow" d={p.d} />}
                      <circle className="tp-port" cx={p.a[0]} cy={p.a[1]} r={3} />
                      <circle className="tp-port" cx={p.b[0]} cy={p.b[1]} r={3} />
                    </g>
                  )
                })}
              </svg>
              {hl && lay.paths.filter((p) => hl.links.has(p.link.id) && p.link.label && p.gap >= 96).map((p) => (
                <div key={p.link.id} className={`tp-elabel t-${p.link.tone}`} style={{ left: p.mid[0], top: p.mid[1], maxWidth: p.gap - 12 }} aria-hidden="true">{p.link.label}</div>
              ))}
              {Array.from(lay.boxes.values()).filter((b) => !b.dummy && b.node).map((b) => (
                <CardBox key={b.id} b={b} active={active} dimmed={dimmed} changed={changed}
                  onHover={setHover} onFocus={setFocus} onOpen={open} onKey={key} onToggle={toggle} />
              ))}
            </div>
          </div>
        )}
      </div>
      {active && lay && <Tip view={view} id={active} />}
      <Legend />
      <SrSummary g={g} view={view} />
    </div>
  )
}

function CardBox({ b, active, dimmed, changed, onHover, onFocus, onOpen, onKey, onToggle }: {
  b: Box; active: string | null; dimmed: (id: string) => boolean; changed: Set<string>
  onHover: (id: string | null) => void; onFocus: (id: string | null) => void; onOpen: (n: GNode) => void; onKey: (n: GNode) => (e: React.KeyboardEvent) => void
  onToggle: (groupId: string) => void
}) {
  const n = b.node!
  const isCellish = n.layer === 4
  const tag = cardTag(n)
  const tagInHead = !!tag && (b.dense || headNeed(n) <= b.w)
  const aria = (x: GNode) => `${x.label}, ${KIND[x.kind] || x.kind}, ${x.status || toneWord(x.tone)}${x.sub ? ', ' + x.sub : ''}${x.alarms ? `, ${x.alarms.count} active alarm${x.alarms.count > 1 ? 's' : ''}` : ''}`
  const cellInfo = isCellish ? [n.pci != null ? `PCI ${n.pci}` : '', n.tac != null ? `TAC ${n.tac}` : ''].filter(Boolean).join(' · ') : ''
  if (n.kind === 'placeholder') {
    return (
      <div className="tp-card k-placeholder t-neutral" style={{ transform: `translate(${b.x}px, ${b.y}px)`, width: b.w, height: b.h }} role="note" aria-label={`${n.label}. ${n.sub}`}>
        <div className="tp-hit">
          <div className="tp-l1"><span className="tp-ic"><KindIcon kind="lte" size={15} /></span><span className="tp-label">{n.label}</span></div>
          <div className="tp-sub">{n.sub}</div>
        </div>
      </div>
    )
  }
  return (
    <div className={`tp-card k-${n.kind} t-${n.tone} ${b.dense ? 'dense' : ''} ${b.rows.length ? 'has-rows' : ''} ${dimmed(n.id) ? 'dim' : ''} ${active === n.id ? 'active' : ''} ${changed.has(n.id) ? 'pulse' : ''}`}
      style={{ transform: `translate(${b.x}px, ${b.y}px)`, width: b.w, height: b.h }}
      onPointerEnter={() => onHover(n.id)} onPointerLeave={() => onHover(null)}>
      <div className="tp-hit" data-tp={n.id} role="button" tabIndex={0} aria-label={aria(n)} onClick={() => onOpen(n)} onKeyDown={onKey(n)}
        onFocus={() => onFocus(n.id)} onBlur={() => onFocus(null)} style={{ height: b.headH }}>
        <div className="tp-l1">
          <span className="tp-ic"><KindIcon kind={n.kind} size={15} /></span>
          <span className="tp-label">{n.label}</span>
          {tagInHead && <span className="tp-tag">{tag}</span>}
        </div>
        {b.dense ? (
          <div className="tp-l2"><span className="tp-sub">{n.sub}</span><Pip n={n} short /></div>
        ) : (
          <>
            {tag && !tagInHead
              ? <div className="tp-l2 tp-subtag"><span className="tp-sub">{n.sub}</span><span className="tp-tag">{tag}</span></div>
              : <div className="tp-sub">{n.sub || KIND[n.kind]}</div>}
            <div className="tp-l3"><Pip n={n} />{cellInfo && <span className="tp-aux">{cellInfo}</span>}</div>
          </>
        )}
        {b.ports && b.ports.length > 0 && (
          <div className="tp-ports" aria-hidden="true">
            {([['TN', 'tnport'], ['SYNC', 'syncport'], ['RI', 'riport']] as const).map(([gname, k]) => {
              const ps = b.ports!.filter((p) => p.kind === k)
              return ps.length ? (
                <span key={k} className="tp-pgrp">
                  <b>{gname}</b>
                  {ps.map((p) => (
                    <span key={p.id} className={`tp-portled t-${p.tone} ${p.status === 'Unused' ? 'unused' : ''}`} title={`${p.meta} ${p.label}: ${p.status}`}>
                      <i />{k === 'syncport' ? '' : p.label.replace(/^TN_?/, '')}
                    </span>
                  ))}
                </span>
              ) : null
            })}
          </div>
        )}
      </div>
      {n.alarms && (
        <span className={`tp-alarm t-${sevTone(n.alarms.severity)}`} title={`${n.alarms.count} active alarm(s), highest ${n.alarms.severity}`}>
          {sevTone(n.alarms.severity) === 'critical' ? <I.alertOct /> : <I.alertTri />}{n.alarms.count}
        </span>
      )}
      {b.rows.length > 0 && (
        <div className={`tp-rows ${b.rows.some((r) => r.x != null) ? 'placed' : ''}`} style={{ top: b.headH }}>
          {b.rows.map((r) => {
            // a variant that places rows itself gives x / w; y is from the card top, the rows box starts at headH
            const place: React.CSSProperties = r.x != null ? { position: 'absolute', left: r.x, top: r.y - b.headH, width: r.w } : {}
            const x = r.n
            if (x.kind === 'more') {
              const less = x.label === 'Show fewer'
              return (
                <button key={x.id} type="button" className="tp-more" style={{ height: r.h, ...place }} aria-expanded={less}
                  onClick={(e) => { e.stopPropagation(); onToggle(n.id) }} onPointerEnter={() => onHover(n.id)}>
                  <I.down style={less ? { transform: 'rotate(180deg)' } : undefined} />{x.label}
                </button>
              )
            }
            const cell = x.layer === 4
            const meta = cell ? (x.meta || '').split(' ').slice(-1)[0] : x.meta
            const tags = cell ? [String(x.tags[0] || '').split(' ')[0]].filter((t) => /^[Bn]\d/.test(t)) : x.tags
            const sub = cell ? [x.sub.split(' · ')[0], x.pci != null ? `PCI ${x.pci}` : ''].filter(Boolean).join(' · ') : x.sub
            // tags sit next to the name when they fit, else at the start of the sub line
            const pipText = (SHORT[x.status] || x.status || toneWord(x.tone))
            const room = (r.w ?? b.w) - 24 - 34 - 14 - Math.min(86, 16 + textW(pipText, 500, 10.5, 'sans'))
            const need = textW(x.label, 500, 12, 'sans') + tags.reduce((a, t) => a + 5 + 8 + textW(t, 600, 8.5, 'mono') + t.length * 0.35, 0)
            const inline = need <= room
            return (
              <div key={x.id} data-tp={x.id} className={`tp-row k-${x.kind} t-${x.tone} ${dimmed(x.id) ? 'dim' : ''} ${active === x.id ? 'active' : ''} ${changed.has(x.id) ? 'pulse' : ''}`}
                style={{ height: r.h, ...place }} role="button" tabIndex={0} aria-label={aria(x)}
                onClick={(e) => { e.stopPropagation(); onOpen(x) }} onKeyDown={onKey(x)}
                onPointerEnter={() => onHover(x.id)} onPointerLeave={() => onHover(n.id)}
                onFocus={() => onFocus(x.id)} onBlur={() => onFocus(null)}>
                <span className="tp-rmeta">{meta}</span>
                <span className="tp-rlabel"><span className="tp-rname">{x.label}</span>{inline && tags.map((t) => <span key={t} className="tp-rtag">{t}</span>)}</span>
                <Pip n={x} className="sm" short />
                <span className="tp-rsub">{!inline && tags.map((t) => <span key={t} className="tp-rtag">{t}</span>)}<span className="tp-rsubt">{sub}</span></span>
                {x.alarms && <span className={`tp-ralarm t-${sevTone(x.alarms.severity)}`} title={`${x.alarms.count} active alarm(s)`}><I.alertTri />{x.alarms.count}</span>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function Tip({ view, id }: { view: View; id: string }) {
  const n = view.byId.get(id)
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const TW = 300
  useLayoutEffect(() => {
    const place = () => {
      const el = document.querySelector(`[data-tp="${CSS.escape(id)}"]`) as HTMLElement | null
      const tip = ref.current
      if (!el || !tip) return
      const r = el.getBoundingClientRect()
      const card = el.closest('.tp-card')?.getBoundingClientRect() || r
      const h = tip.offsetHeight
      const vw = window.innerWidth, vh = window.innerHeight
      let left = card.right + 12
      let top = Math.max(8, Math.min(r.top, vh - h - 8))
      if (left + TW > vw - 8) {
        // no room on the right (last column): go below or above the card, so the traced path to the left stays visible
        const l2 = Math.max(8, Math.min(card.right - TW, vw - TW - 8))
        if (card.bottom + 10 + h <= vh - 8) { left = l2; top = card.bottom + 10 }
        else if (card.top - 10 - h >= 8) { left = l2; top = card.top - 10 - h }
        else left = card.left - TW - 12
      }
      left = Math.max(8, left)
      setPos({ left, top })
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place) }
  }, [id])
  if (!n) return null
  const row = n.parent && view.byId.has(n.parent)
  const links = view.links.filter((l) => l.from === id || l.to === id || (!row && (view.unit(l.from) === id || view.unit(l.to) === id))).slice(0, 5)
  const st = n.state
  const kv: [string, any][] = [
    ...(st.admin ? [['Admin', st.admin] as [string, any]] : []),
    ...(st.oper ? [['Operational', st.oper] as [string, any]] : []),
    ...(st.avail?.length ? [['Availability', st.avail.join(', ')] as [string, any]] : []),
  ]
  // details may repeat a state field (e.g. cells carry "Availability"): keep the first, keys must be unique
  const seenK = new Set(kv.map(([k]) => k.toLowerCase()))
  for (const [k, x] of Object.entries(n.details || {})) {
    if (seenK.has(k.toLowerCase())) continue
    seenK.add(k.toLowerCase())
    kv.push([k, x])
    if (kv.length >= 12) break
  }
  const fmt = (x: any) => (typeof x === 'boolean' ? (x ? 'yes' : 'no') : typeof x === 'string' ? x.replace(/^ManagedElement=1,/, '') : String(x))
  return (
    // portalled to <body>: glass panels use backdrop-filter, which would make them the containing
    // block of a position:fixed tooltip (and their overflow would clip it)
    createPortal(
      <div className="tp-tip" ref={ref} style={{ left: pos?.left ?? -9999, top: pos?.top ?? 0, width: TW, visibility: pos ? 'visible' : 'hidden' }} role="tooltip">
        <div className="tp-tip-k"><KindIcon kind={n.kind} size={13} />{KIND[n.kind] || n.kind}{n.cls && <span className="mono">{n.cls}</span>}</div>
        <div className="tp-tip-h">{n.label}</div>
        {n.sub && <div className="tp-tip-sub">{n.sub}</div>}
        <div style={{ margin: '6px 0 8px' }}><StatusChip tone={n.tone} label={n.status || toneWord(n.tone)} /></div>
        {kv.length > 0 && (
          <dl className="tp-tip-kv">
            {kv.map(([k, x]) => <React.Fragment key={k}><dt>{k}</dt><dd>{fmt(x)}</dd></React.Fragment>)}
          </dl>
        )}
        {links.length > 0 && (
          <div className="tp-tip-links">
            {links.map((l) => {
              const other = view.byId.get(l.from === id || view.unit(l.from) === id ? l.to : l.from)
              const outward = l.from === id || view.unit(l.from) === id
              return (
                <div key={l.id} className={`t-${l.tone}`}>
                  <i />{outward ? '→' : '←'} {other?.label}{l.label && <span className="muted"> · {l.label}</span>}
                </div>
              )
            })}
          </div>
        )}
        {n.alarms && (
          <div className="tp-tip-alarms">
            {n.alarms.items.map((a, i) => (
              <div key={i} className={`t-${sevTone(a.severity)}`}>
                <I.alertTri /><span><b>{a.severity}</b> {a.problem}<span className="muted mono"> {a.source.replace(/^ManagedElement=1,/, '')}</span></span>
              </div>
            ))}
          </div>
        )}
        {n.dn && <div className="tp-tip-foot">Click or press Enter to open in Configuration</div>}
      </div>,
      document.body,
    )
  )
}

function Legend() {
  const item = (tone: Tone, label: string) => (
    <span className={`tp-lg t-${tone}`}>
      <svg width="26" height="10" aria-hidden="true"><path d="M1 5h24" className="tp-lg-line" /></svg>
      <ToneIcon tone={tone} />{label}
    </span>
  )
  return (
    <div className="tp-legend" aria-label="Legend">
      {item('good', 'Healthy (live traffic path)')}
      {item('warning', 'Locked or degraded')}
      {item('critical', 'Disabled or failed')}
      {item('neutral', 'Configured, no live state')}
      <span className="tp-lg"><span className="tp-alarm static t-warning"><I.alertTri />1</span>Active alarms on the object</span>
      <span className="tp-lg faint">Hover to trace a path · click to open in Configuration</span>
    </div>
  )
}

/** Screen-reader alternative: the main paths in words. */
function SrSummary({ g, view }: { g: Graph; view: View }) {
  const inBy = new Map<string, VLink[]>()
  for (const l of view.links) {
    const b = view.unit(l.to)
    if (!inBy.has(b)) inBy.set(b, [])
    inBy.get(b)!.push(l)
  }
  const name = (id: string) => { const n = view.byId.get(id)!; return `${n.label} (${n.status || toneWord(n.tone)})` }
  const trace = (id: string) => {
    const out = [name(id)]
    const seen = new Set([view.unit(id)])
    let cur = view.unit(id)
    for (let i = 0; i < 12; i++) {
      const l = (inBy.get(cur) || []).sort((a, b) => (view.byId.get(view.unit(a.from))!.layer - view.byId.get(view.unit(b.from))!.layer))[0]
      if (!l || seen.has(view.unit(l.from))) break
      out.unshift(name(l.from))
      cur = view.unit(l.from)
      seen.add(cur)
    }
    return out.join(' → ')
  }
  const cells = view.cards.filter((c) => c.layer === 4)
  const issues = g.nodes.filter((n) => n.tone === 'critical' || n.tone === 'warning')
  return (
    <div className="tp-sr">
      <h3>Topology summary</h3>
      <p>{g.meta?.counts?.cells ?? 0} cells, {g.meta?.counts?.cellsEnabled ?? 0} enabled; {g.meta?.counts?.alarms ?? 0} active alarms.</p>
      <ul>{cells.map((c) => <li key={c.id}>{trace(c.id)}</li>)}</ul>
      {issues.length > 0 && <><h3>Objects needing attention</h3><ul>{issues.map((n) => <li key={n.id}>{KIND[n.kind] || n.kind} {n.label}: {n.status || toneWord(n.tone)}</li>)}</ul></>}
    </div>
  )
}

function TopologyTable({ g, expanded, onOpen }: { g: Graph; expanded: boolean; onOpen: (dn: string) => void }) {
  const view = useMemo(() => buildView(g, expanded, new Set(), false), [g, expanded])
  const layer = (n: GNode) => g.layers.find((l) => l.id === n.layer)?.label || ''
  // layer by layer, each card followed by its rows
  const shown = [...view.cards].filter((c) => c.kind !== 'placeholder').sort((a, b) => a.layer - b.layer)
    .flatMap((c) => [c, ...(view.rows.get(c.id) || [])])
  const name = (id: string) => view.byId.get(id)?.label || id
  return (
    <div className="tp-table">
      <div className="table-wrap">
        <table className="t">
          <caption className="tp-cap">Objects ({shown.length})</caption>
          <thead><tr><th>Layer</th><th>Object</th><th>Type</th><th>Detail</th><th>Status</th><th>Alarms</th></tr></thead>
          <tbody>
            {shown.map((n) => (
              <tr key={n.id} className={n.dn ? 'clickable' : ''} onClick={() => n.dn && onOpen(n.dn)}>
                <td className="muted small">{layer(n)}</td>
                <td>
                  {n.parent && <span className="faint">{name(n.parent)} › </span>}
                  {n.dn ? <a href="#" onClick={(e) => { e.preventDefault(); e.stopPropagation(); onOpen(n.dn!) }}>{n.label}</a> : n.label}
                </td>
                <td className="muted small">{KIND[n.kind] || n.kind}</td>
                <td className="small">{n.sub}</td>
                <td><StatusChip tone={n.tone} label={n.status || toneWord(n.tone)} /></td>
                <td>{n.alarms ? <StatusChip tone={sevTone(n.alarms.severity)} label={`${n.alarms.count} ${n.alarms.severity.toLowerCase()}`} /> : <span className="faint">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table className="t">
          <caption className="tp-cap">Links ({view.links.length})</caption>
          <thead><tr><th>From</th><th>To</th><th>Link</th><th>Status</th></tr></thead>
          <tbody>
            {view.links.map((l) => (
              <tr key={l.id}>
                <td>{name(l.from)}</td>
                <td>{name(l.to)}</td>
                <td className="small">{l.label || l.kind}</td>
                <td><StatusChip tone={l.tone} label={toneWord(l.tone)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

