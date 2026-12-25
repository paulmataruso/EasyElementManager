// MO graph diagram: a top-down containment tree (MoGraphLayout.tsx) with reference and reservedBy
// links routed as straight orthogonal lines between the cards. Cards are HTML (crisp, focusable),
// lines are SVG beneath them. Same visual family as the Overview "Live topology" (Topology.tsx).
//
// Canvas: one inner layer moved with a CSS transform (translate + scale), so panning and zooming
// never re-lay the tree. Drag empty canvas (or a card, past a 4 px threshold) to pan, wheel to zoom
// around the cursor, ctrl+wheel / pinch to zoom, two-finger scroll to pan, double-click to fit,
// +, -, 0 and F on the focused canvas.
//
// Tooltip: one state for the whole diagram, set from delegated pointer events on the canvas and
// cleared on leaving it, on any pointerdown, wheel, pan, zoom, Escape, scroll, graph change, and
// when the hovered element is no longer in the DOM. It is portalled to <body> (glass panels contain
// position: fixed elements).
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { I } from '../icons'
import { StatusChip } from './ui'
import {
  DGraph, DNode, DRow, KIND_WORD, LinkKind, STATUS_WORD, Tone, XRow, fmtN, iconKey, linkStatusWord, shortDn,
} from './MoGraphModel'
import { Box, Lay, Placed, ROW_H, SEC_PAD, XROW_H, place } from './MoGraphLayout'
import { route } from './MoGraphRouter'
import '../styles/mograph.css'

// ---------------------------------------------------------------- icons (MO graph only)
const ic = (d: React.ReactNode) => ({ size = 15 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
)
const MI: Record<string, (p: { size?: number }) => React.ReactElement> = {
  bbu: ic(<><rect x="2.5" y="6" width="19" height="12" rx="2" /><path d="M6 10h5M6 14h3" /><circle cx="15" cy="12" r=".9" /><circle cx="18" cy="12" r=".9" /></>),
  cpu: ic(<><rect x="6" y="6" width="12" height="12" rx="2" /><rect x="9.5" y="9.5" width="5" height="5" rx="1" /><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" /></>),
  hex: ic(<><path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" /><circle cx="12" cy="12" r="2.2" /></>),
  wave: ic(<path d="M2.5 12c1.6-4 3.2-4 4.8 0s3.2 4 4.8 0 3.2-4 4.8 0 3.2 4 4.6 0" />),
  sector: ic(<><path d="M12 13L5.6 6.6a9 9 0 0 1 12.8 0z" /><path d="M12 13v8" /></>),
  router: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M9.5 9.5L7 7m0 0v2.4M7 7h2.4M14.5 14.5L17 17m0 0v-2.4m0 2.4h-2.4M14.5 9.5L17 7m0 0h-2.4M17 7v2.4M9.5 14.5L7 17m0 0h2.4M7 17v-2.4" /></>),
  eth: ic(<><path d="M5 4.5h14v10.5h-3V19H8v-4H5z" /><path d="M9 8v2.5M12 8v2.5M15 8v2.5" /></>),
  link: ic(<><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>),
  clock: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>),
  hub: ic(<><rect x="3" y="7" width="18" height="7" rx="1.5" /><path d="M7 10.5h.01M10 10.5h.01" /><path d="M7 14v3.5M12 14v3.5M17 14v3.5" /><circle cx="7" cy="19.5" r="1.3" /><circle cx="12" cy="19.5" r="1.3" /><circle cx="17" cy="19.5" r="1.3" /></>),
  fiber: ic(<><circle cx="6.5" cy="12" r="3" /><circle cx="17.5" cy="12" r="3" /><path d="M9.5 12h5" /></>),
  chart: ic(<><path d="M4 20V10M10 20V4M16 20v-7M21 20H3" /></>),
  key: ic(<><circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M17 6l3 3M14.5 8.5l2 2" /></>),
  tag: ic(<><path d="M3.5 12.5V4.5h8l9 9-8 8z" /><circle cx="7.8" cy="8.8" r="1.2" /></>),
  package: ic(<><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M4 7.5l8 4.5 8-4.5M12 12v9" /></>),
  bell: ic(<><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></>),
  gear: ic(<><circle cx="12" cy="12" r="3" /><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7" /></>),
  sliders: ic(<><path d="M5 4v16M12 4v16M19 4v16" /><rect x="3" y="13" width="4" height="3" rx="1" /><rect x="10" y="7" width="4" height="3" rx="1" /><rect x="17" y="15" width="4" height="3" rx="1" /></>),
  cube: ic(<><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M4 7.5l8 4.5 8-4.5M12 12v9" /></>),
  stack: ic(<><rect x="4" y="4" width="16" height="5" rx="1.5" /><rect x="4" y="10.5" width="16" height="5" rx="1.5" /><path d="M6 19.5h12" /></>),
  ghost: ic(<><path d="M5 20V10a7 7 0 0 1 14 0v10l-2.4-1.6L14.3 20 12 18.4 9.7 20l-2.3-1.6z" /><path d="M9.5 10.5h.01M14.5 10.5h.01" /></>),
  target: ic(<><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3.5" /><path d="M12 1.5v3M12 19.5v3M1.5 12h3M19.5 12h3" /></>),
  tree: ic(<><rect x="3" y="4" width="6" height="5" rx="1.2" /><rect x="15" y="4" width="6" height="5" rx="1.2" /><rect x="15" y="15" width="6" height="5" rx="1.2" /><path d="M9 6.5h6M12 6.5v11h3" /></>),
  minus: ic(<path d="M5 12h14" />),
  fit: ic(<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />),
}
export const KindIcon = ({ k, size }: { k: string; size?: number }) => { const C = MI[k] || MI.cube; return <C size={size} /> }

function ToneIcon({ tone, status }: { tone: Tone; status?: string }) {
  if (status === 'Locked') return <I.lock />
  if (tone === 'good') return <I.checkCircle />
  if (tone === 'critical') return <I.alertOct />
  if (tone === 'warning') return <I.alertTri />
  return <I.minusCircle />
}
const SHORT: Record<string, string> = { Enabled: 'Up', Disabled: 'Down', 'Dependency locked': 'Dep. locked', 'Dependency failed': 'Dep. failed', 'Not in index': 'Missing' }
function Pip({ tone, status, short, className }: { tone: Tone; status: string; short?: boolean; className?: string }) {
  if (!status) return null
  return (
    <span className={`mg-pip t-${tone} ${className || ''}`} title={short && SHORT[status] ? status : undefined}>
      <ToneIcon tone={tone} status={status} /><span className="mg-pip-t">{(short && SHORT[status]) || status}</span>
    </span>
  )
}
const probTone = (p: { critical: number; warning: number }): Tone => (p.critical ? 'critical' : p.warning ? 'warning' : 'neutral')
const probN = (p: { critical: number; warning: number }) => p.critical + p.warning

// ---------------------------------------------------------------- highlight
type HL = { nodes: Set<string>; links: Set<string> } | null
function trace(g: DGraph, lay: Lay, id: string | null, linkId: string | null): HL {
  if (linkId) {
    const l = g.links.find((x) => x.id === linkId)
    return l ? { nodes: new Set([l.from, l.to]), links: new Set([l.id]) } : null
  }
  if (!id) return null
  const nodes = new Set<string>([id])
  const links = new Set<string>()
  for (const l of g.links) {
    if (l.kind !== 'contain' && (l.from === id || l.to === id)) { links.add(l.id); nodes.add(l.from); nodes.add(l.to) }
  }
  const parent = lay.boxes.get(id)?.n.parent
  for (const f of lay.fams) {
    if (f.parent === id) { links.add(f.id); f.kids.forEach((k) => nodes.add(k)) }
    else if (parent && f.parent === parent) nodes.add(parent)
  }
  return { nodes, links }
}

// ---------------------------------------------------------------- component
export type Actions = {
  primary: (n: DNode) => void
  focus: (dn: string) => void
  open: (dn: string) => void
  row: (n: DNode, r: DRow) => void
  toggle?: (n: DNode) => void
  list?: (title: string, members: string[]) => void
}
type TipT = { kind: 'n' | 'r' | 'l'; id: string; card?: string; cx: number; cy: number }
const KMIN = 0.2, KMAX = 3
const clampK = (k: number) => Math.min(KMAX, Math.max(KMIN, k))
const STEP = 1.2

export default function MoGraphDiagram({ g, act, height }: { g: DGraph; act: Actions; height?: 'auto' }) {
  const vp = useRef<HTMLDivElement>(null)
  const layer = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = vp.current
    if (!el) return
    const read = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }))
    read()
    let raf = 0
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(read) })
    ro.observe(el)
    return () => { ro.disconnect(); cancelAnimationFrame(raf) }
  }, [])
  // the tree is shaped to the window (in 50 px steps, so small resizes do not re-lay it)
  const vw = size.w ? Math.round(size.w / 50) * 50 : 0
  const vh = height === 'auto' ? 700 : size.h ? Math.round(size.h / 50) * 50 : 0   // an auto-height canvas follows the drawing, not the other way round
  // cards and containment at once; the links' routes come from a worker and are drawn when ready
  const placed = useMemo(() => (vw ? place(g, { w: vw, h: vh }) : null), [g, vw, vh])
  const [routed, setRouted] = useState<{ p: Placed; lay: Lay } | null>(null)
  useEffect(() => {
    if (!placed?.job) return
    let live = true
    route(placed.job).then((res) => { if (live) setRouted({ p: placed, lay: placed.finish(res) }) }, () => {})
    return () => { live = false }
  }, [placed])
  const routing = !!placed?.job && routed?.p !== placed
  const lay = !placed ? null : placed.job ? (routed?.p === placed ? routed.lay : placed.lay) : placed.lay

  // ------------------------------------------------ tooltip (one state for the whole diagram)
  const [tip, setTipState] = useState<TipT | null>(null)
  const tipRef = useRef<TipT | null>(null)
  const closeTip = useCallback(() => { if (tipRef.current) { tipRef.current = null; setTipState(null) } }, [])
  const openTip = useCallback((t: TipT) => {
    const c = tipRef.current
    if (c && c.kind === t.kind && c.id === t.id) return
    tipRef.current = t
    setTipState(t)
  }, [])
  useLayoutEffect(() => { closeTip() }, [g, closeTip])
  useLayoutEffect(() => {
    const t = tipRef.current
    if (t && !vp.current?.querySelector(`[data-tip="${CSS.escape(`${t.kind}:${t.id}`)}"]`)) closeTip()
  })
  useEffect(() => {
    const close = () => closeTip()
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') closeTip() }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', key, true)
    window.addEventListener('scroll', close, true)
    window.addEventListener('blur', close)
    window.addEventListener('popstate', close)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('popstate', close)
    }
  }, [closeTip])

  // ------------------------------------------------ view transform (pan / zoom)
  const view = useRef({ x: 0, y: 0, k: 1 })
  const [kShown, setKShown] = useState(1)
  const applyView = () => {
    const v = view.current
    if (layer.current) layer.current.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`
    setKShown(Math.round(v.k * 100) / 100)
  }
  const clampView = () => {
    const v = view.current, el = vp.current
    if (!el || !lay) return
    const vw = el.clientWidth, vh = el.clientHeight, m = 80
    v.x = Math.min(vw - m, Math.max(m - lay.width * v.k, v.x))
    v.y = Math.min(vh - m, Math.max(m - lay.height * v.k, v.y))
  }
  const zoomAt = (cx: number, cy: number, factor: number) => {
    const v = view.current
    const k2 = clampK(v.k * factor)
    closeTip()
    if (Math.abs(k2 - v.k) < 1e-4) return
    const f = k2 / v.k
    v.x = cx - (cx - v.x) * f
    v.y = cy - (cy - v.y) * f
    v.k = k2
    clampView(); applyView()
  }
  const panBy = (dx: number, dy: number) => { view.current.x += dx; view.current.y += dy; clampView(); applyView(); closeTip() }
  const mid = (): [number, number] => { const el = vp.current; return el ? [el.clientWidth / 2, el.clientHeight / 2] : [0, 0] }
  const fit = (auto: boolean, anchor?: string | null) => {
    const el = vp.current
    if (!el || !lay) return
    const vw = el.clientWidth, vh = el.clientHeight
    let k = Math.min((vw - 24) / lay.width, (vh - 24) / lay.height, 1)
    if (auto) k = Math.max(k, 0.6)              // the first view stays readable; Fit shows everything
    k = clampK(k)
    const v = view.current
    const cw = lay.width * k, ch = lay.height * k
    const b = anchor ? lay.boxes.get(anchor) : null
    v.k = k
    v.x = cw <= vw ? (vw - cw) / 2 : b ? Math.min(8, Math.max(vw - cw - 8, vw / 2 - (b.x + b.w / 2) * k)) : 8
    v.y = ch <= vh ? Math.max(0, Math.min(24, (vh - ch) / 2)) : b ? Math.min(8, Math.max(vh - ch - 8, vh * 0.32 - (b.y + b.headH / 2) * k)) : 8
    clampView(); applyView(); closeTip()
  }
  const reset = () => { const [cx, cy] = mid(); zoomAt(cx, cy, 1 / view.current.k) }
  const nav = useRef({ zoomAt, panBy })
  nav.current = { zoomAt, panBy }

  // first view, a new focus, a new view: fit; otherwise keep a reference card where it was on screen
  const prevLay = useRef<Lay | null>(null)
  const fitKey = `${g.mode}|${g.focus || ''}`
  const lastFit = useRef('')
  const anchorId = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!lay) return
    const old = prevLay.current
    prevLay.current = lay
    if (!old || lastFit.current !== fitKey) {
      lastFit.current = fitKey
      anchorId.current = null
      fit(true, g.focus || lay.root)
      return
    }
    const ref = [anchorId.current, g.focus, lay.root].find((id) => !!id && old.boxes.has(id) && lay.boxes.has(id))
    const clicked = !!anchorId.current && ref === anchorId.current
    anchorId.current = null
    if (ref) {
      const a = old.boxes.get(ref)!, b = lay.boxes.get(ref)!
      view.current.x += (a.x - b.x) * view.current.k
      view.current.y += (a.y - b.y) * view.current.k
    }
    // a clicked card stays under the cursor; after any other change (filters, link kinds, new data)
    // there is no empty band on one side while the graph runs off the other, and a graph that fits stays whole
    const el = vp.current
    if (el && !clicked) {
      const v = view.current, vw = el.clientWidth, vh = el.clientHeight, m = 16
      const cw = lay.width * v.k, ch = lay.height * v.k
      v.x = cw > vw - 2 * m ? Math.min(m, Math.max(vw - m - cw, v.x)) : Math.min(vw - m - cw, Math.max(m, v.x))
      v.y = ch > vh - 2 * m ? Math.min(m, Math.max(vh - m - ch, v.y)) : Math.min(vh - m - ch, Math.max(m, v.y))
    }
    clampView(); applyView()
  }, [lay])  // eslint-disable-line react-hooks/exhaustive-deps

  // wheel: zoom around the cursor (mouse wheel, ctrl+wheel = trackpad pinch); two-finger scroll pans
  useEffect(() => {
    const el = vp.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      const cx = e.clientX - r.left, cy = e.clientY - r.top
      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? el.clientHeight : 1
      const dx = e.deltaX * unit, dy = e.deltaY * unit
      const clip = (v: number) => Math.max(-300, Math.min(300, v))
      if (e.ctrlKey) nav.current.zoomAt(cx, cy, Math.exp(-clip(dy) * 0.01))
      else if (e.deltaMode !== 0 || (e.deltaX === 0 && Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50)) nav.current.zoomAt(cx, cy, Math.exp(-clip(dy) * 0.0015))
      else nav.current.panBy(-dx, -dy)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // drag to pan (mouse, pen, one finger), pinch to zoom (two fingers)
  const ptrs = useRef(new Map<number, { x: number; y: number }>())
  const drag = useRef<{ id: number; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null)
  const pinch = useRef<{ d0: number; k0: number; wx: number; wy: number } | null>(null)
  const suppress = useRef(false)
  const local = (cx: number, cy: number): [number, number] => { const r = vp.current!.getBoundingClientRect(); return [cx - r.left, cy - r.top] }
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    if ((e.target as Element).closest('button, a, input, select, textarea')) return
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (ptrs.current.size === 2) {
      const [p, q] = Array.from(ptrs.current.values())
      const [mx, my] = local((p.x + q.x) / 2, (p.y + q.y) / 2)
      const v = view.current
      pinch.current = { d0: Math.hypot(p.x - q.x, p.y - q.y) || 1, k0: v.k, wx: (mx - v.x) / v.k, wy: (my - v.y) / v.k }
      if (drag.current) drag.current.moved = true
      try { vp.current!.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    } else if (ptrs.current.size === 1) {
      drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, vx: view.current.x, vy: view.current.y, moved: false }
    }
  }
  // hover: only a real pointer movement opens a tooltip (browsers send synthetic moves under a still
  // cursor when the tree re-lays out after a click, which must not reopen one)
  const lastPt = useRef<{ x: number; y: number } | null>(null)
  const hoverAt = (e: React.PointerEvent) => {
    const el = (e.target as Element).closest('[data-tip]') as HTMLElement | null
    if (!el) { closeTip(); return }
    const raw = el.dataset.tip || ''
    const c = raw.indexOf(':')
    const kind = raw.slice(0, c) as TipT['kind']
    openTip({ kind, id: raw.slice(c + 1), card: kind === 'r' ? (el.closest('[data-card]') as HTMLElement | null)?.dataset.card : undefined, cx: e.clientX, cy: e.clientY })
  }
  const onPointerMove = (e: React.PointerEvent) => {
    const lp = lastPt.current
    const moved = !lp || lp.x !== e.clientX || lp.y !== e.clientY
    lastPt.current = { x: e.clientX, y: e.clientY }
    if (moved && !ptrs.current.size && e.pointerType !== 'touch') hoverAt(e)
    if (!ptrs.current.has(e.pointerId)) return
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const pc = pinch.current
    if (pc && ptrs.current.size >= 2) {
      const [p, q] = Array.from(ptrs.current.values())
      const [mx, my] = local((p.x + q.x) / 2, (p.y + q.y) / 2)
      const v = view.current
      v.k = clampK((pc.k0 * Math.hypot(p.x - q.x, p.y - q.y)) / pc.d0)
      v.x = mx - pc.wx * v.k
      v.y = my - pc.wy * v.k
      clampView(); applyView(); closeTip()
      return
    }
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 4) return
      d.moved = true
      try { vp.current!.setPointerCapture(e.pointerId) } catch { /* ignore */ }
      vp.current!.classList.add('panning')
      closeTip()
    }
    view.current.x = d.vx + dx
    view.current.y = d.vy + dy
    clampView(); applyView()
  }
  const onPointerUp = (e: React.PointerEvent) => {
    ptrs.current.delete(e.pointerId)
    try { vp.current?.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    if (ptrs.current.size < 2) pinch.current = null
    const d = drag.current
    if (d && (d.id === e.pointerId || !ptrs.current.size)) {
      if (d.moved) { suppress.current = true; window.setTimeout(() => { suppress.current = false }, 0) }
      drag.current = null
      vp.current?.classList.remove('panning')
    }
  }
  const onClickCapture = (e: React.MouseEvent) => {
    if (suppress.current) { e.stopPropagation(); e.preventDefault(); suppress.current = false }
  }
  const onDoubleClick = (e: React.MouseEvent) => {
    if ((e.target as Element).closest('.mg-card, button, a')) return
    fit(false, g.focus || lay?.root)
  }
  const onCanvasKey = (e: React.KeyboardEvent) => {
    if (e.target !== vp.current) return
    const [cx, cy] = mid()
    if (e.key === '+' || e.key === '=') zoomAt(cx, cy, STEP)
    else if (e.key === '-' || e.key === '_') zoomAt(cx, cy, 1 / STEP)
    else if (e.key === '0') reset()
    else if (e.key === 'f' || e.key === 'F') fit(false, g.focus || lay?.root)
    else if (e.key === 'ArrowLeft') panBy(60, 0)
    else if (e.key === 'ArrowRight') panBy(-60, 0)
    else if (e.key === 'ArrowUp') panBy(0, 60)
    else if (e.key === 'ArrowDown') panBy(0, -60)
    else if (e.key === 'Escape') closeTip()
    else return
    e.preventDefault()
  }

  // ------------------------------------------------ actions, highlight, labels
  const cardAct: Actions = useMemo(() => ({
    ...act,
    primary: (n: DNode) => { anchorId.current = n.kind === 'fold' ? n.parent : n.id; act.primary(n) },
    toggle: act.toggle ? (n: DNode) => { anchorId.current = n.id; act.toggle!(n) } : undefined,
  }), [act])
  const active = tip ? (tip.kind === 'n' ? tip.id : tip.kind === 'r' ? tip.card ?? null : null) : null
  const hoverLink = tip?.kind === 'l' ? tip.id : null
  const hl = useMemo(() => (lay ? trace(g, lay, active, hoverLink) : null), [g, lay, active, hoverLink])
  const labels = useMemo(() => (lay ? placeLabels(g, lay, hl) : []), [g, lay, hl])
  const onCardKey = (n: DNode) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); cardAct.primary(n) }
    else if ((e.key === 'f' || e.key === 'F') && n.dn) { e.preventDefault(); e.stopPropagation(); act.focus(n.dn) }
    else if ((e.key === 'o' || e.key === 'O') && n.dn) { e.preventDefault(); e.stopPropagation(); act.open(n.dn) }
    else if ((e.key === '+' || e.key === '-') && cardAct.toggle && n.expandable) { e.preventDefault(); e.stopPropagation(); cardAct.toggle(n) }
    else if (e.key === 'Escape') { closeTip(); (e.currentTarget as HTMLElement).blur() }
  }
  const onCardFocus = (id: string) => (e: React.FocusEvent) => {
    if ((e.currentTarget as HTMLElement).matches(':focus-visible')) openTip({ kind: 'n', id, cx: 0, cy: 0 })
  }
  const onCardBlur = (id: string) => () => { if (tipRef.current?.id === id) closeTip() }

  const content = useMemo(() => {
    if (!lay) return null
    return (
      <>
        <svg className="mg-edges" width={lay.width} height={lay.height} aria-hidden="true" data-route-ms={lay.ms} data-place-ms={lay.ms - lay.routeMs} data-links-ms={lay.routeMs}>
          <defs>
            {(['ref', 'rb', 'warning', 'critical'] as const).map((k) => (
              <marker key={k} id={`mg-ar-${k}`} className={`mg-ar mg-ar-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
                <path d={k === 'rb' ? 'M2 1.5 L9 5 L2 8.5' : 'M1 1 L9 5 L1 9 z'} />
              </marker>
            ))}
          </defs>
          {lay.fams.map((f) => (
            <g key={f.id} className={`mg-link k-contain ${hl ? (hl.links.has(f.id) ? 'on' : 'dim') : ''}`} data-fam={f.id}>
              <path className="mg-line" d={f.d} />
            </g>
          ))}
          {lay.routes.map((r) => {
            const l = r.l
            const tone = l.critical ? 'critical' : l.warning ? 'warning' : 'neutral'
            const lit = hl && (hl.links.has(l.id) || (r.twin && hl.links.has(r.twin.id)))
            // a reference with its mirrored reservedBy: one line, the reservedBy's open purple arrow at the reserver
            return (
              <g key={l.id} className={`mg-link k-${l.kind} p-${tone} ${r.twin ? 'twin' : ''} ${hl ? (lit ? 'on' : 'dim') : ''}`} data-link={l.id} data-twin={r.twin?.id} data-tip={`l:${l.id}`} data-routed={r.routed ? 'grid' : 'elbow'}>
                <path className="mg-hitline" d={r.d} />
                <path className="mg-line" d={r.d} markerEnd={`url(#mg-ar-${tone !== 'neutral' ? tone : l.kind})`} markerStart={r.twin ? 'url(#mg-ar-rb)' : undefined} />
                {!r.twin && <rect className="mg-port" x={r.pts[0][0] - 2.5} y={r.pts[0][1] - 2.5} width={5} height={5} />}
              </g>
            )
          })}
        </svg>
        {labels.map((x) => (
          <div key={x.id} className={`mg-elabel k-${x.kind} p-${x.tone} ${x.count ? 'count' : ''} ${hl && !hl.links.has(x.id) ? 'dim' : ''}`}
            style={{ left: x.x, top: x.y, maxWidth: x.max }} aria-hidden="true">
            {x.tone !== 'neutral' && (x.tone === 'critical' ? <I.alertOct /> : <I.alertTri />)}{x.text}
          </div>
        ))}
        {Array.from(lay.boxes.values()).map((b) => (
          <CardBox key={b.id} b={b} active={active} dim={!!hl && !hl.nodes.has(b.id)} act={cardAct}
            onKey={onCardKey(b.n)} onFocus={onCardFocus(b.id)} onBlur={onCardBlur(b.id)} />
        ))}
      </>
    )
  }, [lay, hl, labels, cardAct, active])  // eslint-disable-line react-hooks/exhaustive-deps

  const autoH = height === 'auto' && lay && size.w
    ? Math.round(Math.min(600, Math.max(220, lay.height * Math.max(0.6, Math.min(1, (size.w - 24) / lay.width)) + 16)))
    : undefined
  return (
    <div className="mg-diagram">
      <div className="mg-viewport" ref={vp} tabIndex={0} role="group" style={autoH ? { height: autoH } : undefined} data-routing={routing ? 'true' : undefined} aria-busy={routing || undefined}
        aria-label="MO graph canvas. Drag to pan, wheel to zoom, plus and minus keys zoom, 0 resets to 100%, F fits the graph."
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        onPointerLeave={() => { lastPt.current = null; closeTip() }} onClickCapture={onClickCapture} onDoubleClick={onDoubleClick} onKeyDown={onCanvasKey}>
        <div className={`mg-layer ${hl ? 'has-hl' : ''}`} ref={layer} style={lay ? { width: lay.width, height: lay.height } : undefined}>
          {content}
        </div>
      </div>
      {lay && tip && <Tip g={g} lay={lay} tip={tip} />}
      <div className="mg-foot">
        <Legend g={g} />
        <div className="mg-zoom" role="group" aria-label="Zoom">
          <button type="button" className="btn sm ghost icon" title="Zoom out (−)" aria-label="Zoom out" onClick={() => { const [cx, cy] = mid(); zoomAt(cx, cy, 1 / STEP) }}><KindIcon k="minus" size={14} /></button>
          <button type="button" className="btn sm ghost mg-zpct" title="Reset to 100% (0)" aria-label={`Zoom ${Math.round(kShown * 100)}%, reset to 100%`} onClick={reset}>{Math.round(kShown * 100)}%</button>
          <button type="button" className="btn sm ghost icon" title="Zoom in (+)" aria-label="Zoom in" onClick={() => { const [cx, cy] = mid(); zoomAt(cx, cy, STEP) }}><I.plus /></button>
          <button type="button" className="btn sm ghost" title="Fit the whole graph (F, or double-click the canvas)" onClick={() => fit(false, g.focus || lay?.root)}><KindIcon k="fit" size={14} />Fit</button>
        </div>
      </div>
      <SrSummary g={g} />
    </div>
  )
}

// ---------------------------------------------------------------- edge labels
type Lbl = { id: string; x: number; y: number; text: string; kind: LinkKind; tone: Tone; max: number; count: boolean }
function placeLabels(g: DGraph, lay: Lay, hl: HL): Lbl[] {
  const out: Lbl[] = []
  const taken: [number, number, number, number][] = []
  const fits = (x: number, y: number, w: number, h: number) => !taken.some(([a, b, c, d]) => x < c && x + w > a && y < d && y + h > b)
  const cards = Array.from(lay.boxes.values())
  const onCard = (x: number, y: number, w: number, h: number) => cards.some((b) => x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + h > b.y)
  const rank = (id: string, l: { critical: number; warning: number }) => (hl?.links.has(id) ? 0 : l.critical || l.warning ? 1 : 2)
  const rs = [...lay.routes].sort((a, b) => rank(a.l.id, a.l) - rank(b.l.id, b.l))
  for (const r of rs) {
    const l = r.l
    const tone: Tone = l.critical ? 'critical' : l.warning ? 'warning' : 'neutral'
    const lit = !!hl?.links.has(l.id)
    let text = ''
    let count = false
    if (g.mode === 'overview') { text = lit ? `${fmtN(l.count)} · ${l.label}` : fmtN(l.count); count = !lit }
    else if (lit || tone !== 'neutral' || (g.focus && (l.from === g.focus || l.to === g.focus))) text = l.kind === 'rb' ? 'reservedBy' : l.label
    if (!text) continue
    const max = lit ? 240 : g.mode === 'overview' ? 96 : 160
    const w = Math.min(max, text.length * 6.1 + (tone !== 'neutral' ? 28 : 16)), h = 20
    let ok = false
    let x = r.mid[0] - w / 2, y = r.mid[1] - h / 2
    const tries = r.horiz ? [[0, 0], [-w * 0.6, 0], [w * 0.6, 0], [0, -14], [0, 14]] : [[0, 0], [0, -h - 4], [0, h + 4], [-w / 2 - 6, 0], [w / 2 + 6, 0]]
    for (const [dx, dy] of tries) {
      if (fits(x + dx, y + dy, w, h) && (lit || !onCard(x + dx, y + dy, w, h))) { x += dx; y += dy; ok = true; break }
    }
    if (!ok && !lit) continue
    taken.push([x, y, x + w, y + h])
    out.push({ id: l.id, x: x + w / 2, y: y + h / 2, text, kind: l.kind, tone, max, count })
  }
  return out
}

// ---------------------------------------------------------------- card
function CardBox({ b, active, dim, act, onKey, onFocus, onBlur }: {
  b: Box; active: string | null; dim: boolean; act: Actions
  onKey: (e: React.KeyboardEvent) => void; onFocus: (e: React.FocusEvent) => void; onBlur: () => void
}) {
  const n = b.n
  const p = n.problems
  const pt = probTone(p)
  const isGroup = n.kind === 'group'
  const aria = `${n.label}${n.tag && n.tag !== 'Focus' ? ` ${n.tag}` : ''}, ${n.kind === 'group' ? 'class group' : n.kind === 'missing' ? 'missing MO' : n.kind === 'fold' ? 'folded' : n.kind === 'more' ? 'more links' : n.cls}`
    + `${n.role === 'focus' ? ', focused' : ''}${n.status ? `, ${n.status}` : ''}${n.sub ? `, ${n.sub}` : ''}${probN(p) ? `, ${probN(p)} integrity problem${probN(p) > 1 ? 's' : ''}` : ''}`
    + `${n.expandable ? (n.open ? ', expanded' : ', collapsed') : ''}`
  const lc = n.counts
  const linkInfo = isGroup
    ? (n.kids && !n.open && n.xlinks ? `${fmtN(n.xlinks)} links` : lc.refsOut || lc.refsIn ? `→${fmtN(lc.refsOut)} ←${fmtN(lc.refsIn)}` : '')
    : n.kind === 'mo' ? [lc.refsOut ? `→${lc.refsOut}` : '', lc.refsIn ? `←${lc.refsIn}` : '', lc.rbOut ? `rb ${lc.rbOut}` : ''].filter(Boolean).join(' ') : ''
  const linkTitle = isGroup && n.kids && !n.open && n.xlinks ? 'References and reservedBy entries crossing this subtree'
    : 'References out (→), references in (←), reservedBy entries (rb)'
  return (
    <div className={`mg-card k-${n.kind} t-${n.tone} ${n.role ? `r-${n.role}` : ''} ${n.dense ? 'dense' : ''} ${b.rows.length || n.rowsLoading ? 'has-rows' : ''} ${b.xrows.length ? 'has-x' : ''} ${b.stacked ? 'stacked' : ''} ${dim ? 'dim' : ''} ${active === n.id ? 'active' : ''}`}
      style={{ transform: `translate(${b.x}px, ${b.y}px)`, width: b.w, height: b.h }} data-tip={`n:${n.id}`} data-card={n.id}>
      <div className="mg-hit" data-mg={n.id} role="button" tabIndex={0} aria-label={aria} aria-expanded={n.expandable ? !!n.open : undefined}
        onClick={() => act.primary(n)} onKeyDown={onKey} onFocus={onFocus} onBlur={onBlur} style={{ height: b.headH }}>
        <div className="mg-l1">
          <span className="mg-ic"><KindIcon k={iconKey(n.cls, n.kind)} size={14} /></span>
          <span className="mg-label">{n.label}</span>
          {n.tag && <span className={`mg-tag ${n.tag === 'Focus' ? 'focus' : ''}`}>{n.tag}</span>}
        </div>
        {n.dense ? (
          <div className="mg-l2"><span className="mg-sub">{n.sub}</span><Pip tone={n.tone} status={n.status} short /></div>
        ) : (
          <>
            <div className="mg-sub">{n.sub}</div>
            <div className="mg-l3">
              {n.status ? <Pip tone={n.tone} status={n.status} /> : <span className="mg-mim">{n.kind === 'fold' || n.kind === 'more' ? (n.cls && n.cls !== '*' ? n.cls : 'several classes') : n.mim || ''}</span>}
              {linkInfo && <span className="mg-lc" title={linkTitle}>{linkInfo}</span>}
            </div>
          </>
        )}
      </div>
      {probN(p) > 0 && (
        <span className={`mg-prob t-${pt}`} title={`${probN(p)} integrity problem${probN(p) > 1 ? 's' : ''}`}>
          {pt === 'critical' ? <I.alertOct /> : <I.alertTri />}{probN(p)}
        </span>
      )}
      {n.dn && n.kind !== 'missing' && (
        <div className="mg-acts">
          {n.role !== 'focus' && <button type="button" className="mg-act" title="Focus on this MO (F)" aria-label={`Focus on ${n.label}`} tabIndex={-1}
            onClick={(e) => { e.stopPropagation(); act.focus(n.dn!) }}><KindIcon k="target" size={12} /></button>}
          <button type="button" className="mg-act" title="Open in Configuration (O)" aria-label={`Open ${n.label} in Configuration`} tabIndex={-1}
            onClick={(e) => { e.stopPropagation(); act.open(n.dn!) }}><I.external /></button>
        </div>
      )}
      {isGroup && n.expandable && act.toggle && (
        <button type="button" className={`mg-exp ${n.open ? 'open' : ''}`} tabIndex={-1} aria-hidden="true"
          title={n.open ? 'Collapse' : n.kids ? `Expand: ${n.kids} child class${n.kids === 1 ? '' : 'es'}` : 'List the instances'}
          style={{ top: b.headH - 10 }} onClick={(e) => { e.stopPropagation(); act.toggle!(n) }}>
          {n.open ? '−' : n.kids ? `+${n.kids}` : '+'}
        </button>
      )}
      {(b.rows.length > 0 || n.rowsLoading) && (
        <div className="mg-rows" style={{ top: b.rowsTop, padding: `${SEC_PAD}px ${SEC_PAD}px` }}>
          {n.rowsLoading && <div className="mg-row muted" style={{ height: ROW_H }}>Reading instances…</div>}
          {b.rows.map((r) => r.more ? (
            <button key={r.id} type="button" className="mg-more" style={{ height: ROW_H }} onClick={(e) => { e.stopPropagation(); act.row(n, r) }}>
              <I.search />{r.label}
            </button>
          ) : (
            <div key={r.id} data-mg={r.id} data-tip={`r:${r.id}`} className={`mg-row t-${r.tone} ${active === r.id ? 'active' : ''}`} style={{ height: ROW_H }} role="button" tabIndex={0}
              aria-label={`${r.label}${r.status ? `, ${r.status}` : ''}, focus`}
              onClick={(e) => { e.stopPropagation(); act.row(n, r) }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); act.row(n, r) } if (e.key === 'o' || e.key === 'O') act.open(r.dn) }}>
              <span className="mg-rname">{r.label}</span>
              {probN(r.problems) > 0 && <span className={`mg-rprob t-${probTone(r.problems)}`}><I.alertTri />{probN(r.problems)}</span>}
              {r.status ? <Pip tone={r.tone} status={r.status} short className="sm" />
                : <span className="mg-rlc">{[r.counts.refsOut ? `→${r.counts.refsOut}` : '', r.counts.refsIn ? `←${r.counts.refsIn}` : ''].filter(Boolean).join(' ')}</span>}
            </div>
          ))}
        </div>
      )}
      {b.xrows.length > 0 && (
        <div className="mg-xrows" style={{ top: b.xTop, padding: `${SEC_PAD}px ${SEC_PAD}px` }}>
          {b.xrows.map((r) => <XRowBtn key={r.key} r={r} n={n} act={act} />)}
        </div>
      )}
    </div>
  )
}

function XRowBtn({ r, n, act }: { r: XRow; n: DNode; act: Actions }) {
  if (r.kind === 'more') {
    return (
      <button type="button" className="mg-xrow k-more" style={{ height: XROW_H }} tabIndex={-1}
        onClick={(e) => { e.stopPropagation(); if (act.list && r.members?.length) act.list(`${n.label}: links`, r.members); else if (n.dn) act.focus(n.dn) }}>
        {r.label}
      </button>
    )
  }
  const word = r.kind === 'ref' ? `${r.attr} → ${r.label}` : r.kind === 'rb' ? `reserved by ${r.label}` : `referenced by ${r.label} (${r.attr})`
  if (r.gone) {
    // names an MO the node does not have: an issue of this card, nothing to focus on
    return (
      <div className={`mg-xrow k-${r.kind} t-${r.tone} gone`} style={{ height: XROW_H }} role="note" title={`${r.dn} is not on the node`}
        aria-label={`${word}: not on the node`}>
        <span className={`mg-sw k-${r.kind === 'rb' ? 'rb' : 'ref'}`} />
        {r.kind === 'ref' && <><span className="mg-xattr">{r.attr}</span><span className="mg-xar">→</span></>}
        {r.kind === 'rb' && <span className="mg-xattr">reserved by</span>}
        <span className="mg-xdn">{r.label}</span><span className="mg-xgone">not on node</span>
        <span className={`mg-xprob t-${r.tone}`}><I.alertOct /></span>
      </div>
    )
  }
  return (
    <button type="button" className={`mg-xrow k-${r.kind} t-${r.tone}`} style={{ height: XROW_H }} tabIndex={-1} aria-label={`${word}. Focus on ${r.label}`}
      onClick={(e) => { e.stopPropagation(); act.focus(r.dn) }}>
      <span className={`mg-sw k-${r.kind === 'rb' ? 'rb' : 'ref'}`} />
      {r.kind === 'ref' && <><span className="mg-xattr">{r.attr}</span><span className="mg-xar">→</span><span className="mg-xdn">{r.label}</span></>}
      {r.kind === 'rb' && <><span className="mg-xattr">reserved by</span><span className="mg-xdn">{r.label}</span></>}
      {r.kind === 'in' && <><span className="mg-xattr">referenced by</span><span className="mg-xdn">{r.label}</span></>}
      {r.tone !== 'neutral' && <span className={`mg-xprob t-${r.tone}`}>{r.tone === 'critical' ? <I.alertOct /> : <I.alertTri />}</span>}
    </button>
  )
}

// ---------------------------------------------------------------- tooltip (portalled: glass panels contain fixed elements)
function Tip({ g, lay, tip }: { g: DGraph; lay: Lay; tip: TipT }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const TW = 320
  const link = tip.kind === 'l' ? g.links.find((l) => l.id === tip.id) || null : null
  const twin = link ? lay.routes.find((r) => r.l.id === link.id)?.twin : undefined
  const box = tip.kind === 'n' ? lay.boxes.get(tip.id) : tip.kind === 'r' && tip.card ? lay.boxes.get(tip.card) : undefined
  const row = tip.kind === 'r' && box ? box.rows.find((r) => r.id === tip.id) || null : null
  useLayoutEffect(() => {
    const t = ref.current
    if (!t) return
    const h = t.offsetHeight, vw = window.innerWidth, vh = window.innerHeight
    let r: DOMRect
    if (tip.kind === 'l') r = new DOMRect(tip.cx - 4, tip.cy - 4, 8, 8)
    else {
      const el = document.querySelector(`[data-tip="${CSS.escape(`${tip.kind}:${tip.id}`)}"]`) as HTMLElement | null
      if (!el) return
      r = el.getBoundingClientRect()
    }
    let left = r.right + 12
    let top = Math.max(8, Math.min(r.top, vh - h - 8))
    if (left + TW > vw - 8) {
      const l2 = Math.max(8, Math.min(r.right - TW, vw - TW - 8))
      if (r.bottom + 10 + h <= vh - 8) { left = l2; top = r.bottom + 10 }
      else if (r.top - 10 - h >= 8) { left = l2; top = r.top - 10 - h }
      else left = Math.max(8, r.left - TW - 12)
    }
    setPos({ left: Math.max(8, left), top })
  }, [tip, lay])
  const nameOf = (x: string) => lay.boxes.get(x)?.n.label || shortDn(x)
  let body: React.ReactNode = null
  if (link) {
    const tone: Tone = link.critical ? 'critical' : link.warning ? 'warning' : 'good'
    body = (
      <>
        <div className="mg-tip-k"><span className={`mg-sw k-${link.kind}`} />{KIND_WORD[link.kind]}{link.count > 1 && <span className="mono">{fmtN(link.count)} links</span>}</div>
        <div className="mg-tip-h">{nameOf(link.from)} <span className="muted">→</span> {nameOf(link.to)}</div>
        {link.kind === 'rb' && <div className="mg-tip-sub">{nameOf(link.from)} lists {nameOf(link.to)} in its reservedBy</div>}
        {twin && <div className="mg-tip-sub"><span className="mg-sw k-rb" /> and {nameOf(twin.from)} lists {nameOf(twin.to)} in its reservedBy{twin.count > 1 ? ` (${fmtN(twin.count)})` : ''}: one line for both</div>}
        {link.kind === 'ref' && link.attrs.length > 0 && (
          <dl className="mg-tip-kv">
            {link.attrs.slice(0, 8).map(([a, c]) => <React.Fragment key={a}><dt className="mono">{a}</dt><dd>{c > 1 || link.count > 1 ? fmtN(c) : ''}</dd></React.Fragment>)}
          </dl>
        )}
        <div className="mg-tip-chip"><StatusChip tone={tone} label={linkStatusWord(link)} /></div>
        {link.breakdown && Object.keys(link.breakdown).length > 1 && (
          <div className="mg-tip-sub">{Object.entries(link.breakdown).map(([k, v]) => `${fmtN(v)} ${(STATUS_WORD[k] || k).toLowerCase()}`).join(' · ')}</div>
        )}
      </>
    )
  } else if (row && box) {
    body = (
      <>
        <div className="mg-tip-k"><KindIcon k={iconKey(box.n.cls, 'mo')} size={13} />MO<span className="mono">{box.n.q}</span></div>
        <div className="mg-tip-h">{row.label}</div>
        <div className="mg-tip-dn mono">{shortDn(row.dn)}</div>
        {row.status && <div className="mg-tip-chip"><StatusChip tone={row.tone} label={row.status} /></div>}
        <dl className="mg-tip-kv">
          <dt>References</dt><dd>{row.counts.refsOut} out · {row.counts.refsIn} in</dd>
          <dt>reservedBy</dt><dd>{row.counts.rbOut} entries · reserves {row.counts.rbIn}</dd>
          {row.counts.children > 0 && <><dt>Children</dt><dd>{row.counts.children}</dd></>}
          {probN(row.problems) > 0 && <><dt>Problems</dt><dd>{probN(row.problems)}</dd></>}
        </dl>
        <div className="mg-tip-foot">Click to focus · O opens in Configuration</div>
      </>
    )
  } else if (box) {
    const n = box.n
    const touching = g.links.filter((l) => l.kind !== 'contain' && (l.from === n.id || l.to === n.id)).slice(0, 6)
    const kindWord = n.kind === 'group' ? (n.count && n.count > 1 ? 'Class group' : 'MO') : n.kind === 'missing' ? 'Missing MO' : n.kind === 'fold' ? 'Folded' : n.kind === 'more' ? 'More links' : n.role === 'focus' ? 'Focused MO' : 'MO'
    const kv: [string, React.ReactNode][] = []
    const c = n.counts
    if (n.kind === 'group') {
      if (n.count && n.count > 1) kv.push(['Instances', fmtN(n.count)])
      if (n.kids) kv.push(['Subtree', `${fmtN(n.subMos || 0)} MOs · ${n.subClasses} classes`])
      kv.push(['References', `${fmtN(c.refsOut)} out · ${fmtN(c.refsIn)} in`])
      kv.push(['reservedBy', `${fmtN(c.rbOut)} entries · reserves ${fmtN(c.rbIn)}`])
      if (n.internal && (n.internal.ref || n.internal.rb)) kv.push(['Inside (folded)', `${fmtN(n.internal.ref)} refs · ${fmtN(n.internal.rb)} reservedBy`])
    } else if (n.kind === 'mo' || n.kind === 'missing') {
      for (const [k, v] of n.attrs || []) kv.push([k, v])
      kv.push(['References', `${c.refsOut} out · ${c.refsIn} in`])
      kv.push(['reservedBy', `${c.rbOut} entries · reserves ${c.rbIn}`])
      if (c.children) kv.push(['Children', c.children])
    } else if (n.members) {
      kv.push(['Members', `${fmtN(n.total || n.members.length)}`])
    }
    body = (
      <>
        <div className="mg-tip-k"><KindIcon k={iconKey(n.cls, n.kind)} size={13} />{kindWord}{n.q && <span className="mono">{n.q}</span>}</div>
        <div className="mg-tip-h">{n.label}{n.tag && n.tag !== 'Focus' ? <span className="muted"> {n.tag}</span> : null}</div>
        {n.dn ? <div className="mg-tip-dn mono">{shortDn(n.dn)}</div> : n.kind === 'group' ? <div className="mg-tip-dn mono">{n.id.split(',').slice(1).join(' › ') || n.id}</div> : <div className="mg-tip-sub">{n.sub}</div>}
        {n.status && <div className="mg-tip-chip"><StatusChip tone={n.tone} label={n.status} /></div>}
        {kv.length > 0 && <dl className="mg-tip-kv">{kv.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>}
        {touching.length > 0 && (
          <div className="mg-tip-links">
            {touching.map((l) => {
              const out = l.from === n.id
              return (
                <div key={l.id} className={`k-${l.kind} p-${l.critical ? 'critical' : l.warning ? 'warning' : 'neutral'}`}>
                  <i /><span className="muted">{l.kind === 'rb' ? (out ? 'reserved by' : 'reserves') : out ? 'refers to' : 'referenced by'}</span> {nameOf(out ? l.to : l.from)}
                  <span className="muted">{l.kind === 'ref' ? ` · ${l.label}` : ''}{l.count > 1 ? ` (${fmtN(l.count)})` : ''}</span>
                </div>
              )
            })}
          </div>
        )}
        {probN(n.problems) > 0 && (
          <div className={`mg-tip-prob t-${probTone(n.problems)}`}>{probTone(n.problems) === 'critical' ? <I.alertOct /> : <I.alertTri />}
            {n.problems.critical ? `${n.problems.critical} critical` : ''}{n.problems.critical && n.problems.warning ? ' · ' : ''}{n.problems.warning ? `${n.problems.warning} warning` : ''} integrity problem{probN(n.problems) > 1 ? 's' : ''}
          </div>
        )}
        <div className="mg-tip-foot">{hint(n)}</div>
      </>
    )
  }
  if (!body) return null
  return createPortal(
    <div className="mg-tip" ref={ref} role="tooltip" style={{ left: pos?.left ?? -9999, top: pos?.top ?? 0, width: TW, visibility: pos ? 'visible' : 'hidden' }}>{body}</div>,
    document.body,
  )
}
function hint(n: DNode) {
  if (n.kind === 'group') return n.expandable ? `Click to ${n.open ? 'collapse' : 'expand'}${n.dn ? ' · F focus · O open in Configuration' : ''}` : 'Click to focus · O opens in Configuration'
  if (n.kind === 'fold') return n.openable ? 'Click to show them' : 'Click to list them'
  if (n.kind === 'more') return 'Click to list them'
  if (n.kind === 'missing') return 'Not in the MO index: nothing to open'
  return n.role === 'focus' ? 'Click or O to open in Configuration' : 'Click to focus here · O opens in Configuration'
}

// ---------------------------------------------------------------- legend and screen-reader text
function Legend({ g }: { g: DGraph }) {
  const has = (k: LinkKind) => g.links.some((l) => l.kind === k)
  return (
    <div className="mg-legend" aria-label="Legend">
      <span className="mg-lg k-contain"><svg width="24" height="14" aria-hidden="true"><path d="M2 1V7H22V13" className="mg-lg-line" /></svg>Containment (parent › child)</span>
      {(has('ref') || g.mode !== 'overview') && <span className="mg-lg k-ref"><svg width="28" height="10" aria-hidden="true"><path d="M1 5H21" className="mg-lg-line" /><path d="M20 1L27 5 20 9z" className="mg-lg-ar" /></svg>Reference (attribute → target)</span>}
      {(has('rb') || g.mode !== 'overview') && <span className="mg-lg k-rb"><svg width="28" height="10" aria-hidden="true"><path d="M1 5H21" className="mg-lg-line" /><path d="M21 1.5L27 5 21 8.5" className="mg-lg-ar open" /></svg>reservedBy (reserved MO → reserver)</span>}
      {has('rb') && has('ref') && <span className="mg-lg k-twin"><svg width="34" height="10" aria-hidden="true"><path d="M7 1.5L1 5 7 8.5" className="mg-lg-ar rb" /><path d="M1 5H27" className="mg-lg-line" /><path d="M26 1L33 5 26 9z" className="mg-lg-ar" /></svg>Reference and its matching reservedBy (one line)</span>}
      <span className="mg-lg p-critical"><I.alertOct />Dangling: names an MO the node does not have (a row on the MO holding it)</span>
      <span className="mg-lg p-warning"><I.alertTri />Inconsistent with reservedBy</span>
      <span className="mg-lg faint">Drag to pan · wheel to zoom · {g.mode === 'overview' ? 'click a group to expand' : 'click a card to focus on it'}</span>
    </div>
  )
}

function SrSummary({ g }: { g: DGraph }) {
  const name = (id: string) => g.nodes.find((n) => n.id === id)?.label || id
  const cross = g.links.filter((l) => l.kind !== 'contain')
  const bad = cross.filter((l) => l.critical || l.warning)
  return (
    <div className="mg-sr">
      <h3>Graph summary</h3>
      <p>{g.nodes.length} objects, {cross.length} reference and reservedBy links drawn{bad.length ? `, ${bad.length} with integrity problems` : ''}.{g.focus ? ` Focused on ${name(g.focus)}.` : ''}</p>
      <ul>
        {cross.slice(0, 80).map((l) => (
          <li key={l.id}>{name(l.from)} {l.kind === 'rb' ? 'is reserved by' : `references (${l.label})`} {name(l.to)}{l.count > 1 ? `, ${l.count} links` : ''}{l.critical || l.warning ? `: ${linkStatusWord(l)}` : ''}</li>
        ))}
      </ul>
    </div>
  )
}
