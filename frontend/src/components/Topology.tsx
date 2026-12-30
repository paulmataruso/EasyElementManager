// Live topology of the node's active configuration: Core → Transport → Baseband → Radio → Cells.
// The graph comes from GET /api/topology/graph (built from the MO index). Layout is computed here:
// layered columns, barycentre ordering, isotonic (PAV) vertical alignment, dummy lanes for long links.
// Cards are HTML (crisp text, focusable); links are SVG beneath them.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { api } from '../api'
import { I } from '../icons'
import { useEvents, useChangeset, useToast } from '../store'
import { ago, ErrorBox, Spinner, StatusChip, useAsync } from './ui'
import '../styles/topology.css'

import { Tone, Alarms, GNode, GEdge, Graph, RANK, worst, uniq, KIND, VLink, View, ROW_RANK, buildView, GROUP_AT, GROUP_MIN, GROUP_SHOW, groupCells, toneWord } from './topo/model'
import { KindIcon } from './topo/icons'
import { MenuHow, MenuLink, MenuReq, TopoMenuHost, taskCatalog } from './topo/ContextMenu'
import { EditCardDialog, editable } from './topo/EditCard'
import { measureCtx, measured, textW, cardTag, headNeed, HEAD, SIDE, PAD_Y, CARD_H, CARD_H_DENSE, PORTS_H, ROW_H, ROWS_PAD, GAP_Y, DUMMY_H, DENSE_AT, Box, Seg, Lay, anchorOf, pav } from './topo/geom'
import { VARIANTS, variantById, type LayoutVariant } from './topo/variants'

// the layout a user picked (saved only on an explicit pick, so a new default reaches everyone else)
const LAYOUT_KEY = 'topo.layout'
// screen readers: how to reach an element's context menu
const MENU_HINT = 'Shift+F10 or the Context Menu key for actions'
export type { Tone, GNode, GEdge, Graph } from './topo/model'
export { buildView } from './topo/model'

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
  // the context menu (right-click, long press, Context Menu key): one at a time, its dialogs outlive it
  const [menu, setMenu] = useState<MenuReq | null>(null)
  const closeMenu = (restore: boolean) => { const r = menu; setMenu(null); if (restore) r?.restore?.() }
  // the Edit form of one card (the card's Edit button, E on a focused card, or the menu)
  const [editing, setEditing] = useState<GNode | null>(null)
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
            ? <TopologyTable g={data} expanded={expanded} onOpen={(dn) => nav(`/config?dn=${encodeURIComponent(dn)}`)} onMenu={setMenu} />
            : <Diagram g={data} expanded={expanded} variant={variant} onOpen={(dn) => nav(`/config?dn=${encodeURIComponent(dn)}`)} menuId={menu?.id ?? null} onMenu={setMenu} onEdit={setEditing} covered={!!editing} />
        )}
      </div>
      <TopoMenuHost req={menu} onClose={closeMenu} reload={g.reload} onEdit={setEditing} />
      {editing && <EditCardDialog node={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); setTimeout(g.reload, 800) }} />}
    </section>
  )
}

function Diagram({ g, expanded, variant, onOpen, menuId, onMenu, onEdit, covered }: {
  g: Graph; expanded: boolean; variant: LayoutVariant; onOpen: (dn: string) => void
  menuId: string | null; onMenu: (r: MenuReq) => void; onEdit: (n: GNode) => void; covered: boolean
}) {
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
  // carrier-aggregation groups: a labelled box around the cells that aggregate together (from node.ca)
  const cs = useChangeset()
  const toast = useToast()
  const [caBusy, setCaBusy] = useState(false)
  const breakCa = async (pcell: string) => {
    setCaBusy(true)
    try {
      const plan = await api.post<{ ok: boolean; changes: any[]; refuse?: string[] }>('/api/scell/break', { pcell })
      if (!plan.ok || !plan.changes?.length) { toast.push('error', plan.refuse?.[0] || 'Nothing to break on this cell.'); return }
      plan.changes.forEach((c) => cs.add(c))
      toast.push('ok', `Staged ${plan.changes.length} change${plan.changes.length === 1 ? '' : 's'} to break CA — review and commit in the drawer`)
      cs.setOpen(true)
    } catch (e: any) { toast.push('error', e?.message || 'Could not plan the CA teardown.') }
    finally { setCaBusy(false) }
  }
  type CaBox = { group: string; name: string; pcell: string | null; x0: number; y0: number; x1: number; y1: number }
  const caBoxes = useMemo(() => {
    if (!lay) return [] as CaBox[]
    const by = new Map<string, CaBox>()
    for (const b of lay.boxes.values()) {
      const ca = b.node?.ca
      if (!ca || b.dummy || !b.node) continue
      const g2 = by.get(ca.group) || { group: ca.group, name: ca.name, pcell: null, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
      g2.x0 = Math.min(g2.x0, b.x); g2.y0 = Math.min(g2.y0, b.y)
      g2.x1 = Math.max(g2.x1, b.x + b.w); g2.y1 = Math.max(g2.y1, b.y + b.h)
      if (ca.role === 'P') g2.pcell = b.node.dn
      by.set(ca.group, g2)
    }
    return Array.from(by.values())
  }, [lay])
  const [hover, setHover] = useState<string | null>(null)
  const [focus, setFocus] = useState<string | null>(null)
  // a keyboard-opened menu gives focus back to its element: that element shows no tooltip until focus or the
  // pointer moves on (tooltips always close when a menu opens)
  const quiet = useRef<string | null>(null)
  const onHover = (id: string | null) => { setHover(id); if (id && id !== quiet.current) quiet.current = null }
  const onFocusId = (id: string | null) => { setFocus(id); if (id !== quiet.current) quiet.current = null }
  const active = hover ?? focus
  // while a menu is open its element's path stays lit; no tooltip
  const hlId = menuId && view.byId.has(menuId) ? menuId : active
  const hl = useMemo(() => (hlId && view.byId.has(hlId) ? pathOf(view, hlId) : null), [hlId, view])
  // no tooltip while a menu or the Edit form is open
  const tipId = !menuId && !covered && active && active !== quiet.current ? active : null
  const edit = onEdit

  // ---- context menu: right-click, long press (touch / pen) and the Context Menu key / Shift+F10, delegated from
  // the canvas to whatever carries data-tpm (card heads, rows, baseband port LEDs, "+N more", link lines)
  const canvas = useRef<HTMLDivElement>(null)
  const lastOpen = useRef<{ id: string; t: number; how: MenuHow }>({ id: '', t: 0, how: 'mouse' })
  const press = useRef<{ x: number; y: number; timer: number; fired?: boolean } | null>(null)
  const noClickUntil = useRef(0)
  useEffect(() => () => { if (press.current) clearTimeout(press.current.timer) }, [])
  const linksOf = (id: string): MenuLink[] => {
    const n = view.byId.get(id)
    if (!n) return []
    const row = !!n.parent && view.byId.has(n.parent)
    return view.links.filter((l) => l.from === id || l.to === id || (!row && (view.unit(l.from) === id || view.unit(l.to) === id)))
      .map((l) => ({ link: l, from: view.byId.get(l.from)!, to: view.byId.get(l.to)! })).filter((x) => x.from && x.to)
  }
  const openMenu = (t: HTMLElement | SVGElement, how: MenuHow, x?: number, y?: number) => {
    const id = t.dataset.tpm
    if (!id) return
    lastOpen.current = { id, t: Date.now(), how }
    const r = t.getBoundingClientRect()
    const at = how === 'keyboard' || x == null || y == null ? { x: r.left + Math.min(28, r.width / 2), y: r.bottom + 4 } : { x, y }
    setHover(null)
    const restore = () => {
      quiet.current = id
      canvas.current?.querySelector<HTMLElement>(`[data-tpm="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
    }
    if (id.startsWith('L:')) {
      const l = view.links.find((k) => k.id === id.slice(2))
      const from = l && view.byId.get(l.from), to = l && view.byId.get(l.to)
      if (l && from && to) onMenu({ id, how, ...at, link: { link: l, from, to } })
      return
    }
    const n = view.byId.get(id)
    if (!n) return
    const group = n.kind === 'cellgroup' ? { open: openGroups.has(n.id), toggle: () => toggle(n.id) } : undefined
    onMenu({ id, how, ...at, node: n, links: linksOf(id), group, restore })
  }
  // the menu's task list takes the server a few seconds: start reading it when the pointer or focus reaches the diagram
  const warmed = useRef(false)
  const warm = () => { if (!warmed.current) { warmed.current = true; taskCatalog() } }
  const menuTarget = (e: { target: EventTarget | null }) => (e.target as Element | null)?.closest?.('[data-tpm]') as HTMLElement | SVGElement | null
  const onCtx = (e: React.MouseEvent) => {
    const t = menuTarget(e)
    if (!t) return
    e.preventDefault()
    const r = t.getBoundingClientRect()
    // a contextmenu from the keyboard (Context Menu key, Shift+F10) has no pointer position on the element
    const kb = (e.clientX === 0 && e.clientY === 0) || e.clientX < r.left - 10 || e.clientX > r.right + 10 || e.clientY < r.top - 10 || e.clientY > r.bottom + 10
    // the same gesture already opened it: a long press and the Context Menu key / Shift+F10 also fire contextmenu
    const last = lastOpen.current
    if (last.id === t.dataset.tpm && last.how !== 'mouse' && Date.now() - last.t < 1500) return
    // the browser's own long-press contextmenu came before our timer: that press has opened the menu now, so the
    // timer must not open it again and the lift must not count as a tap
    const p = press.current
    if (p && !p.fired) { clearTimeout(p.timer); p.fired = true; noClickUntil.current = Date.now() + 5000 }
    openMenu(t, kb ? 'keyboard' : (e.nativeEvent as PointerEvent).pointerType === 'touch' ? 'touch' : 'mouse', e.clientX, e.clientY)
  }
  const cancelPress = () => {
    const p = press.current
    if (!p) return
    clearTimeout(p.timer)
    // the finger lifts after a long press: the tap that follows must not also open the element
    if (p.fired) noClickUntil.current = Date.now() + 600
    press.current = null
  }
  const onPressStart = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' || !e.isPrimary) return
    // touch adjustment can hand the press to a neighbour (a card's row box next to where a line starts): fall back
    // to what is exactly under the finger
    const t = menuTarget(e) || menuTarget({ target: document.elementFromPoint(e.clientX, e.clientY) })
    cancelPress()
    if (!t) return
    const x = e.clientX, y = e.clientY
    const p = { x, y, fired: false, timer: 0 }
    p.timer = window.setTimeout(() => { p.fired = true; noClickUntil.current = Date.now() + 5000; openMenu(t, 'touch', x, y) }, 500)
    press.current = p
  }
  const onPressMove = (e: React.PointerEvent) => { const p = press.current; if (p && !p.fired && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) { clearTimeout(p.timer); press.current = null } }
  // the tap that ends a long press must not also open the element
  const onClickCapture = (e: React.MouseEvent) => { if (Date.now() < noClickUntil.current) { e.preventDefault(); e.stopPropagation(); noClickUntil.current = 0 } }
  // a right-click (or Ctrl+click on a Mac) must not focus the element: focusing a card that is partly outside the
  // scrolled stage scrolls it into view, and that scroll would close the menu it is opening
  const onMouseDown = (e: React.MouseEvent) => { if ((e.button === 2 || e.ctrlKey) && menuTarget(e)) e.preventDefault() }
  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return
    const t = menuTarget(e)
    if (!t) return
    e.preventDefault()
    e.stopPropagation()
    openMenu(t, 'keyboard')
  }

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
    if ((e.key === 'e' || e.key === 'E') && !e.ctrlKey && !e.metaKey && !e.altKey && editable(n)) { e.preventDefault(); e.stopPropagation(); edit(n) }
    if (e.key === 'Escape') (e.currentTarget as HTMLElement).blur()
  }
  const dimmed = (id: string) => !!hl && !hl.nodes.has(id)

  return (
    <div className="tp-diagram">
      <div className="tp-stage-wrap" ref={ref}>
        {lay && (
          <div className="tp-stage" style={{ width: lay.width * lay.scale, height: lay.height * lay.scale }}>
            <div ref={canvas} className={`tp-canvas v-${variant.id} ${lay.cls || ''} ${hl ? 'has-hl' : ''}`} data-variant={variant.id}
              style={{ width: lay.width, height: lay.height, transform: lay.scale !== 1 ? `scale(${lay.scale})` : undefined, ...({ '--tp-scale': lay.scale } as React.CSSProperties) }}
              onContextMenu={onCtx} onKeyDown={onMenuKey} onClickCapture={onClickCapture} onMouseDown={onMouseDown}
              onPointerDown={onPressStart} onPointerMove={onPressMove} onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress}
              onPointerEnter={warm} onFocus={warm}>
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
                      <path className="tp-hitline" d={p.d} data-tpm={`L:${p.link.id}`} />
                    </g>
                  )
                })}
              </svg>
              {hl && lay.paths.filter((p) => hl.links.has(p.link.id) && p.link.label && p.gap >= 96).map((p) => (
                <div key={p.link.id} className={`tp-elabel t-${p.link.tone}`} style={{ left: p.mid[0], top: p.mid[1], maxWidth: p.gap - 12 }} aria-hidden="true">{p.link.label}</div>
              ))}
              {Array.from(lay.boxes.values()).filter((b) => !b.dummy && b.node).map((b) => (
                <CardBox key={b.id} b={b} active={hlId} dimmed={dimmed} changed={changed}
                  onHover={onHover} onFocus={onFocusId} onOpen={open} onKey={key} onToggle={toggle} onEdit={edit} />
              ))}
              {caBoxes.map((c) => {
                const M = 10
                return (
                  <div key={c.group} className="tp-ca-box" style={{ left: c.x0 - M, top: c.y0 - M, width: c.x1 - c.x0 + 2 * M, height: c.y1 - c.y0 + 2 * M }} aria-hidden="true">
                    <div className="tp-ca-tab">
                      <span className="tp-ca-name" title="Carrier aggregation configuration (3GPP band combination)">{c.name}</span>
                      {c.pcell && (
                        <button type="button" className="tp-ca-break" disabled={caBusy} onClick={() => breakCa(c.pcell!)}
                          title="Stage removal of carrier aggregation on these cells — review and commit in the changeset">Break CA</button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
      {tipId && lay && <Tip view={view} id={tipId} />}
      <Legend />
      <SrSummary g={g} view={view} />
    </div>
  )
}

function CardBox({ b, active, dimmed, changed, onHover, onFocus, onOpen, onKey, onToggle, onEdit }: {
  b: Box; active: string | null; dimmed: (id: string) => boolean; changed: Set<string>
  onHover: (id: string | null) => void; onFocus: (id: string | null) => void; onOpen: (n: GNode) => void; onKey: (n: GNode) => (e: React.KeyboardEvent) => void
  onToggle: (groupId: string) => void; onEdit: (n: GNode) => void
}) {
  const n = b.node!
  const isCellish = n.layer === 4
  const tag = cardTag(n)
  const tagInHead = !!tag && (b.dense || headNeed(n) <= b.w)
  const aria = (x: GNode) => `${x.label}, ${KIND[x.kind] || x.kind}, ${x.status || toneWord(x.tone)}${x.sub ? ', ' + x.sub : ''}${x.qam ? `, downlink up to ${x.qam.dl}-QAM, uplink up to ${x.qam.ul}-QAM` : ''}${x.ue != null ? `, ${ueLabel(x.ue)} connected UEs on average` : ''}${x.alarms ? `, ${x.alarms.count} active alarm${x.alarms.count > 1 ? 's' : ''}` : ''}`
  const cellInfo = isCellish ? [n.pci != null ? `PCI ${n.pci}` : '', n.tac != null ? `TAC ${n.tac}` : ''].filter(Boolean).join(' · ') : ''
  if (n.kind === 'placeholder') {
    return (
      <div className="tp-card k-placeholder t-neutral" style={{ transform: `translate(${b.x}px, ${b.y}px)`, width: b.w, height: b.h }} role="note" aria-label={`${n.label}. ${n.sub}`}>
        <div className="tp-hit" data-tpm={n.id}>
          <div className="tp-l1"><span className="tp-ic"><KindIcon kind="lte" size={15} /></span><span className="tp-label">{n.label}</span></div>
          <div className="tp-sub">{n.sub}</div>
        </div>
      </div>
    )
  }
  return (
    <div className={`tp-card k-${n.kind} t-${n.tone} ${b.dense ? 'dense' : ''} ${b.rows.length ? 'has-rows' : ''} ${dimmed(n.id) ? 'dim' : ''} ${active === n.id ? 'active' : ''} ${changed.has(n.id) ? 'pulse' : ''} ${n.ca ? 'ca-cell' : ''}`}
      style={{ transform: `translate(${b.x}px, ${b.y}px)`, width: b.w, height: b.h }}
      onPointerEnter={() => onHover(n.id)} onPointerLeave={() => onHover(null)}>
      <div className="tp-hit" data-tp={n.id} data-tpm={n.id} role="button" tabIndex={0} aria-label={aria(n)} aria-description={MENU_HINT} onClick={() => onOpen(n)} onKeyDown={onKey(n)}
        onFocus={() => onFocus(n.id)} onBlur={() => onFocus(null)} style={{ height: b.headH }}>
        <div className="tp-l1">
          <span className="tp-ic"><KindIcon kind={n.kind} size={15} /></span>
          <span className="tp-label">{n.label}</span>
          {tagInHead && <span className="tp-tag">{tag}</span>}
        </div>
        {b.dense ? (
          <div className="tp-l2"><span className="tp-sub">{n.sub}</span>{isCellish && n.ue != null && <UeChip ue={n.ue} short />}<Pip n={n} short /></div>
        ) : (
          <>
            {tag && !tagInHead
              ? <div className="tp-l2 tp-subtag"><span className="tp-sub">{n.sub}</span><span className="tp-tag">{tag}</span></div>
              : <div className="tp-sub">{n.sub || KIND[n.kind]}</div>}
            <div className="tp-l3"><Pip n={n} /><span className="tp-l3r">{isCellish && n.ue != null && <UeChip ue={n.ue} short={b.w < 184} />}{cellInfo && <span className="tp-aux">{cellInfo}</span>}</span></div>
            {isCellish && n.qam && <QamLine q={n.qam} short={b.w < 184} />}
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
                    <span key={p.id} data-tpm={p.id} className={`tp-portled t-${p.tone} ${p.status === 'Unused' ? 'unused' : ''}`} title={`${p.meta} ${p.label}: ${p.status}`}>
                      <i />{k === 'syncport' ? '' : p.label.replace(/^TN_?/, '')}
                    </span>
                  ))}
                </span>
              ) : null
            })}
          </div>
        )}
      </div>
      {editable(n) && (
        <button type="button" className={`tp-edit ${n.alarms ? 'with-alarm' : ''}`} aria-label={`Edit ${n.label}`} title={`Edit ${n.label} (E)`}
          onClick={(e) => { e.stopPropagation(); onEdit(n) }} onPointerDown={(e) => e.stopPropagation()} onFocus={() => onFocus(n.id)} onBlur={() => onFocus(null)}>
          <I.edit />Edit
        </button>
      )}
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
                <button key={x.id} type="button" className="tp-more" data-tpm={n.id} style={{ height: r.h, ...place }} aria-expanded={less}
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
              <div key={x.id} data-tp={x.id} data-tpm={x.id} className={`tp-row k-${x.kind} t-${x.tone} ${dimmed(x.id) ? 'dim' : ''} ${active === x.id ? 'active' : ''} ${changed.has(x.id) ? 'pulse' : ''}`}
                style={{ height: r.h, ...place }} role="button" tabIndex={0} aria-label={aria(x)} aria-description={MENU_HINT}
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

/** Cell cards: the highest modulation per direction the cell runs; tinted when its setting asks for more (licence, feature). */
function QamLine({ q, short }: { q: NonNullable<GNode['qam']>; short?: boolean }) {
  const chip = (d: 'dl' | 'ul') => {
    const eff = q[d], set = d === 'dl' ? q.dlSet : q.ulSet, why = d === 'dl' ? q.dlWhy : q.ulWhy
    const lim = eff !== set
    const name = d === 'dl' ? 'Downlink' : 'Uplink'
    return (
      <span className={`tp-qchip q${eff} ${lim ? 'lim' : ''}`} title={`${name}: up to ${eff}-QAM${lim ? `, though the cell is set to ${set}-QAM` : ''}. ${why}`}>
        <b>{d.toUpperCase()}</b>{eff}{!short && '-QAM'}{lim && <I.alertTri aria-hidden="true" />}
      </span>
    )
  }
  return <div className="tp-qam" aria-hidden="true">{chip('dl')}{chip('ul')}</div>
}

// Average RRC-connected UEs over the latest 15-min PM ROP, derived from pmSessionTimeUe.
function ueLabel(ue: number): string {
  if (ue >= 9.5) return String(Math.round(ue))
  if (ue >= 1) return ue.toFixed(1)
  return ue > 0 ? '<1' : '0'
}
function ueTitle(ue: number): string {
  return `${ue.toFixed(2)} connected UEs on average over the last 15-minute PM period (RRC-connected session time ÷ ROP length — the node reports no real-time per-cell count).`
}
function UeChip({ ue, short }: { ue: number; short?: boolean }) {
  return (
    <span className="tp-ue" title={ueTitle(ue)}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.4" /><path d="M5.5 20a6.5 6.5 0 0 1 13 0" /></svg>
      <span>{ueLabel(ue)}{!short && ' UE'}</span>
    </span>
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
        {n.dn && <div className="tp-tip-foot">Click or Enter: open in Configuration{editable(n) ? ' · E or the Edit button: edit' : ''} · right-click, Shift+F10 or long press: actions</div>}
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
      <span className="tp-lg faint">Hover to trace a path · click to open in Configuration · right-click or long press for actions</span>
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

function TopologyTable({ g, expanded, onOpen, onMenu }: { g: Graph; expanded: boolean; onOpen: (dn: string) => void; onMenu: (r: MenuReq) => void }) {
  const view = useMemo(() => buildView(g, expanded, new Set(), false), [g, expanded])
  // the same context menu as the diagram, on the object rows (right-click, Context Menu key / Shift+F10 on the name)
  const last = useRef({ id: '', t: 0 })
  const menuFor = (n: GNode, tr: HTMLElement, how: MenuHow, x?: number, y?: number) => {
    if (last.current.id === n.id && Date.now() - last.current.t < 900) return
    last.current = { id: n.id, t: Date.now() }
    const r = tr.getBoundingClientRect()
    const links: MenuLink[] = view.links.filter((l) => l.from === n.id || l.to === n.id)
      .map((l) => ({ link: l, from: view.byId.get(l.from)!, to: view.byId.get(l.to)! })).filter((l) => l.from && l.to)
    onMenu({ id: n.id, how, x: x ?? r.left + 24, y: y ?? r.bottom, node: n, links, restore: () => tr.querySelector<HTMLElement>('a')?.focus() })
  }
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
              <tr key={n.id} className={n.dn ? 'clickable' : ''} onClick={() => n.dn && onOpen(n.dn)}
                onMouseDown={(e) => { if (e.button === 2 || e.ctrlKey) e.preventDefault() }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  const kb = e.clientX === 0 && e.clientY === 0
                  menuFor(n, e.currentTarget, kb ? 'keyboard' : 'mouse', kb ? undefined : e.clientX, kb ? undefined : e.clientY)
                }}
                onKeyDown={(e) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); menuFor(n, e.currentTarget, 'keyboard') } }}>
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

