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

// ---------------------------------------------------------------- data
export type Tone = 'good' | 'warning' | 'critical' | 'neutral'
type Alarms = { count: number; severity: string; items: { severity: string; problem: string; source: string; time?: string; dn?: string }[] }
export type GNode = {
  id: string; kind: string; layer: number; label: string; sub: string; meta: string; dn: string | null; cls: string | null
  parent: string | null; detail: boolean; state: { admin?: string | null; oper?: string | null; avail: string[] }
  tone: Tone; status: string; details: Record<string, any>; tags: string[]; alarms: Alarms | null
  pci?: number | null; tac?: number | null
  size?: number           // client-side cell groups: number of cells folded in
}
export type GEdge = { id: string; from: string; to: string; kind: string; tone: Tone; label: string; details?: Record<string, any> }
export type Graph = { nodes: GNode[]; edges: GEdge[]; layers: { id: number; key: string; label: string }[]; meta: any }

const RANK: Record<Tone, number> = { good: 0, neutral: 1, warning: 2, critical: 3 }
const worst = (a: Tone, b: Tone): Tone => (RANK[a] >= RANK[b] ? a : b)
const uniq = <T,>(xs: T[]) => Array.from(new Set(xs))

const KIND: Record<string, string> = {
  mme: 'MME', amf: 'AMF', x2: 'X2 peer', x2nr: 'EN-DC peer', xn: 'Xn peer', ntp: 'NTP server', sync: 'Sync reference',
  router: 'Router', sctp: 'SCTP endpoint', ipv4: 'IPv4 address', ipv6: 'IPv6 address', route: 'Static route', interface: 'IP interface',
  vlan: 'VLAN port', lagport: 'LAG port', bridge: 'Bridge', baseband: 'Baseband unit', enodeb: 'eNodeB function', gnbdu: 'gNB-DU function',
  gnbcucp: 'gNB-CU-CP function', gnbcuup: 'gNB-CU-UP function', nodeb: 'NodeB function', bts: 'BTS function', clock: 'Radio equipment clock',
  tnport: 'TN port', syncport: 'Sync port', riport: 'RI port', radio: 'Radio unit', iru: 'Indoor radio unit', radiodot: 'Radio Dot',
  sector: 'Sector equipment', carrier: 'Sector carrier', nrcarrier: 'NR sector carrier', lte: 'LTE cell', nr: 'NR cell',
  cellgroup: 'Cell group', placeholder: 'Cells', more: 'More cells',
}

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

// ---------------------------------------------------------------- view (compact / expanded)
type VLink = { id: string; from: string; to: string; tone: Tone; label: string; kind: string; via: string[] }
type View = { byId: Map<string, GNode>; cards: GNode[]; rows: Map<string, GNode[]>; allRows: Map<string, GNode[]>; links: VLink[]; unit: (id: string) => string }

const ROW_RANK: Record<string, number> = {
  route: 0, tnport: 0, enodeb: 1, gnbdu: 1, gnbcucp: 1, gnbcuup: 1, nodeb: 1, bts: 1, clock: 2, syncport: 3, riport: 4,
}

export function buildView(g: Graph, expanded: boolean, open: Set<string> = new Set(), group = true): View {
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  const order = new Map(g.nodes.map((n, i) => [n.id, i]))
  const parentOf = (n: GNode) => (n.parent && byId.has(n.parent) ? byId.get(n.parent)! : null)
  const vis = (n: GNode): boolean => (!n.detail || expanded) && (!parentOf(n) || vis(parentOf(n)!))
  const unit = (id: string) => {
    const n = byId.get(id)
    return n && parentOf(n) ? n.parent! : id
  }
  const mapEnd = (id: string): string => {
    const n = byId.get(id)!
    if (vis(n)) return n.id
    const p = parentOf(n)
    if (p && vis(p)) return p.id
    return 'H:' + unit(id)
  }
  type W = { from: string; to: string; tone: Tone; labels: string[]; kind: string; via: string[] }
  let work: W[] = []
  for (const e of g.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue
    const a = mapEnd(e.from), b = mapEnd(e.to)
    if (a === b) continue
    work.push({ from: a, to: b, tone: e.tone, labels: e.label ? [e.label] : [], kind: e.kind, via: [] })
  }
  // contract edges through folded-away nodes (worst tone along the path)
  const hidden = uniq(work.flatMap((w) => [w.from, w.to]).filter((x) => x.startsWith('H:')))
  for (const h of hidden) {
    const ins = work.filter((w) => w.to === h && w.from !== h), outs = work.filter((w) => w.from === h && w.to !== h)
    const rest = work.filter((w) => w.to !== h && w.from !== h)
    for (const i of ins) for (const o of outs) {
      if (i.from !== o.to) rest.push({ from: i.from, to: o.to, tone: worst(i.tone, o.tone), labels: [...i.labels, ...o.labels], kind: o.kind, via: [...i.via, h.slice(2), ...o.via] })
    }
    work = rest
  }
  const m = new Map<string, VLink>()
  for (const w of work) {
    if (w.from.startsWith('H:') || w.to.startsWith('H:') || unit(w.from) === unit(w.to)) continue
    const k = `${w.from}→${w.to}`
    const label = uniq(w.labels.filter((l) => l && l !== 'RF')).join(' · ')
    const cur = m.get(k)
    if (cur) {
      cur.tone = worst(cur.tone, w.tone)
      cur.label = uniq([...cur.label.split(' · '), ...label.split(' · ')].filter(Boolean)).join(' · ')
    } else m.set(k, { id: k, from: w.from, to: w.to, tone: w.tone, label, kind: w.kind, via: w.via })
  }
  const cards = g.nodes.filter((n) => !parentOf(n) && vis(n))
  const rows = new Map<string, GNode[]>(), allRows = new Map<string, GNode[]>()
  const sortRows = (xs: GNode[]) => xs.sort((a, b) => (ROW_RANK[a.kind] ?? 1) - (ROW_RANK[b.kind] ?? 1) || order.get(a.id)! - order.get(b.id)!)
  for (const n of g.nodes) {
    const p = parentOf(n)
    if (!p) continue
    if (!allRows.has(p.id)) allRows.set(p.id, [])
    allRows.get(p.id)!.push(n)
    if (vis(n)) {
      if (!rows.has(p.id)) rows.set(p.id, [])
      rows.get(p.id)!.push(n)
    }
  }
  rows.forEach(sortRows)
  allRows.forEach(sortRows)
  let links = Array.from(m.values())
  let cardList = cards
  let unitFn = unit
  if (group) ({ cards: cardList, links, unit: unitFn } = groupCells(byId, cardList, rows, links, unit, open))
  if (!cardList.some((c) => c.layer === 4) && cardList.some((c) => c.layer === 3)) {
    const ph: GNode = { id: 'ph:cells', kind: 'placeholder', layer: 4, label: 'No cells configured', sub: 'Add one in Radio & cells', meta: '', dn: null, cls: null,
      parent: null, detail: false, state: { avail: [] }, tone: 'neutral', status: 'None', details: {}, tags: [], alarms: null }
    byId.set(ph.id, ph)
    cardList = [...cardList, ph]
  }
  return { byId, cards: cardList, rows, allRows, links, unit: unitFn }
}

// Many cells: fold the cells behind one radio into a group card (one row per cell, the rest behind "+N more").
const GROUP_AT = 10     // more cell cards than this start grouping
const GROUP_MIN = 3     // smallest group
const GROUP_SHOW = 5    // rows shown before "+N more" (3 once there are many cells)
function groupCells(byId: Map<string, GNode>, cards: GNode[], rows: Map<string, GNode[]>, links: VLink[], unit: (id: string) => string, open: Set<string>) {
  const cells = cards.filter((c) => c.layer === 4)
  if (cells.length <= GROUP_AT) return { cards, links, unit }
  const src = new Map<string, string>()
  for (const l of links) if (byId.get(l.to)?.layer === 4 && !byId.get(l.to)!.parent && !src.has(l.to)) src.set(l.to, unit(l.from))
  const bySrc = new Map<string, GNode[]>()
  for (const c of cells) {
    const k = src.get(c.id) || '-'
    if (!bySrc.has(k)) bySrc.set(k, [])
    bySrc.get(k)!.push(c)
  }
  const groupOf = new Map<string, string>()
  const shownIn = new Map<string, boolean>()
  const groups = new Map<string, GNode>()
  for (const [s, cs] of bySrc) {
    if (cs.length < GROUP_MIN) continue
    const gid = `grp:${s}`
    const up = cs.filter((c) => c.state.oper === 'ENABLED').length
    const tone: Tone = up === cs.length ? 'good' : up ? 'warning' : 'critical'
    const tech = uniq(cs.map((c) => (c.kind === 'nr' ? 'NR' : 'LTE'))).join(' + ')
    const al = cs.filter((c) => c.alarms)
    const gnode: GNode = {
      id: gid, kind: 'cellgroup', layer: 4, label: `${cs.length} cells`, sub: s === '-' ? 'not connected to a radio' : `on ${byId.get(s)?.label || s}`, meta: tech,
      dn: null, cls: null, parent: null, detail: false, state: { avail: [] }, tone, status: `${up}/${cs.length} enabled`, tags: [tech],
      details: { Enabled: up, 'Not enabled': cs.length - up, Technology: tech }, size: cs.length,
      alarms: al.length ? { count: al.reduce((a, c) => a + c.alarms!.count, 0), severity: al.map((c) => c.alarms!.severity).sort()[0], items: al.flatMap((c) => c.alarms!.items).slice(0, 5) } : null,
    }
    byId.set(gid, gnode)
    groups.set(gid, gnode)
    const isOpen = open.has(gid)
    const rs: GNode[] = []
    cs.forEach((c, i) => {
      const clone = { ...c, parent: gid }
      byId.set(c.id, clone)
      groupOf.set(c.id, gid)
      const show = cells.length > 24 ? 3 : GROUP_SHOW
      const shown = isOpen || i < show || cs.length === show + 1
      shownIn.set(c.id, shown)
      if (shown) rs.push(clone)
    })
    if (rs.length < cs.length || isOpen) {
      const more: GNode = { id: `more:${gid}`, kind: 'more', layer: 4, label: isOpen ? 'Show fewer' : `+${cs.length - rs.length} more cells`, sub: '', meta: '', dn: null, cls: null,
        parent: gid, detail: false, state: { avail: [] }, tone: 'neutral', status: '', details: {}, tags: [], alarms: null }
      byId.set(more.id, more)
      rs.push(more)
    }
    rows.set(gid, rs)
  }
  if (!groups.size) return { cards, links, unit }
  const out: GNode[] = []
  for (const c of cards) {
    const gid = groupOf.get(c.id)
    if (!gid) out.push(c)
    else if (groups.has(gid)) { out.push(groups.get(gid)!); groups.delete(gid) }
  }
  const unit2 = (id: string) => groupOf.get(id) || unit(id)
  // one link per group (into the card header): the rows list the cells, the link carries the summary tone.
  // Several rows of one card feeding the same group (sector carriers in Expanded) become a single link from
  // that card, so the group is fed by one straight line instead of a fan of bends into one port.
  const perCard = new Map<string, number>()
  for (const l of links) { const gid = groupOf.get(l.to); if (gid) { const k = `${unit(l.from)}→${gid}`; perCard.set(k, (perCard.get(k) || 0) + 1) } }
  const m = new Map<string, VLink & { members: Tone[] }>()
  for (const l0 of links) {
    const gid = groupOf.get(l0.to)
    const l = gid && perCard.get(`${unit(l0.from)}→${gid}`)! > 1 ? { ...l0, from: unit(l0.from) } : l0
    const to = gid || l.to
    const k = `${l.from}→${to}`
    const cur = m.get(k)
    if (cur) { cur.members.push(l.tone); if (cur.label !== l.label) cur.label = '' }
    else m.set(k, { ...l, id: k, to, members: [l.tone] })
  }
  const merged = Array.from(m.values()).map(({ members, ...l }) => {
    const gn = byId.get(l.to)
    if (gn?.kind !== 'cellgroup') return l
    return { ...l, tone: members.every((t) => t === 'critical') ? 'critical' as Tone : gn.tone, label: members.length > 1 ? '' : l.label }
  })
  void shownIn
  return { cards: out, links: merged, unit: unit2 }
}

// ---------------------------------------------------------------- layout
// Text measurement for the card header (label + tag), so cell cards can ask for the width they need.
let measureCtx: CanvasRenderingContext2D | null | undefined
const measured = new Map<string, number>()
function textW(text: string, weight: number, px: number, family: 'sans' | 'mono'): number {
  const key = `${weight}|${px}|${family}|${text}`
  const hit = measured.get(key)
  if (hit != null) return hit
  if (measureCtx === undefined) {
    try { measureCtx = document.createElement('canvas').getContext('2d') } catch { measureCtx = null }
  }
  let w = text.length * px * (family === 'mono' ? 0.62 : 0.56)
  if (measureCtx) {
    const fam = getComputedStyle(document.documentElement).getPropertyValue(`--${family}`).trim() || (family === 'mono' ? 'monospace' : 'sans-serif')
    measureCtx.font = `${weight} ${px}px ${fam}`
    w = measureCtx.measureText(text).width
  }
  measured.set(key, w)
  return w
}
const cardTag = (n: GNode) => (n.layer === 4 && n.kind !== 'placeholder' ? n.tags[0] || n.meta || '' : '')
// width the header line needs: padding 13+12, icon 22, gaps 7, tag padding/border 12, letter-spacing on the tag
function headNeed(n: GNode): number {
  const tag = cardTag(n)
  return 13 + 22 + 7 + textW(n.label, 600, 13, 'sans') + (tag ? 7 + textW(tag, 600, 9.5, 'mono') + tag.length * 0.4 + 12 : 0) + 12 + (n.alarms ? 30 : 0) + 2
}
const HEAD = 46          // column header band
const SIDE = 16          // room for the lanes left and right
const PAD_Y = 14
const CARD_H = 76
const CARD_H_DENSE = 52
const PORTS_H = 30       // faceplate strip on the baseband card
const ROW_H = 38
const ROWS_PAD = 8
const GAP_Y = 14
const DUMMY_H = 10
const DENSE_AT = 9       // cards in one column before they switch to the two-line form

type Box = {
  id: string; node?: GNode; rows: { n: GNode; y: number; h: number }[]; rank: number; layer: number
  w: number; h: number; x: number; y: number; dummy?: boolean; dense?: boolean; ports?: GNode[]; headH: number
}
type Seg = { from: string; to: string; fy: number; ty: number; link: string; fk: string; tk: string }
export type Lay = {
  boxes: Map<string, Box>; ranks: string[][]; segs: Seg[]
  paths: { link: VLink; d: string; a: [number, number]; b: [number, number]; mid: [number, number]; gap: number }[]
  width: number; height: number; layers: { id: number; label: string; x: number; w: number; count: number }[]; scale: number
  crossings: number       // link crossings left after ordering (0 unless the graph forces one)
  straight: number        // links drawn as one horizontal line (the rest bend at right angles)
}

function anchorOf(b: Box, id: string): number {
  if (b.dummy) return b.h / 2
  const r = b.rows.find((x) => x.n.id === id)
  if (r) return r.y + r.h / 2
  return b.rows.length ? b.headH / 2 + 2 : b.h / 2
}

function pav(items: Box[], desired: number[], weights: number[]) {
  // minimise Σ w (y - d)² subject to y[i+1] >= y[i] + h[i] + GAP_Y (pool adjacent violators)
  const c: number[] = []
  let acc = 0
  for (const it of items) { c.push(acc); acc += it.h + GAP_Y }
  const blocks: { v: number; w: number; n: number }[] = []
  desired.forEach((d, i) => {
    blocks.push({ v: d - c[i], w: weights[i], n: 1 })
    while (blocks.length > 1 && blocks[blocks.length - 2].v > blocks[blocks.length - 1].v) {
      const b = blocks.pop()!, a = blocks.pop()!
      const w = a.w + b.w
      blocks.push({ v: (a.v * a.w + b.v * b.w) / w, w, n: a.n + b.n })
    }
  })
  let i = 0
  for (const b of blocks) for (let k = 0; k < b.n; k++, i++) items[i].y = b.v + c[i]
}

export function layout(g: Graph, v: View, width: number): Lay {
  const layerOf = (id: string) => v.byId.get(v.unit(id))?.layer ?? 0
  // ranks: layer offset + longest path among in-layer links
  const sub = new Map<string, number>(v.cards.map((c) => [c.id, 0]))
  const inLayer = v.links.map((l) => [v.unit(l.from), v.unit(l.to)]).filter(([a, b]) => layerOf(a) === layerOf(b) && a !== b && sub.has(a) && sub.has(b))
  for (let it = 0; it < v.cards.length; it++) {
    let changed = false
    for (const [a, b] of inLayer) if (sub.get(b)! < sub.get(a)! + 1 && sub.get(a)! < 6) { sub.set(b, sub.get(a)! + 1); changed = true }
    if (!changed) break
  }
  const present = uniq(v.cards.map((c) => c.layer)).sort((a, b) => a - b)
  const offset = new Map<number, number>()
  let acc = 0
  for (const L of present) {
    offset.set(L, acc)
    acc += Math.max(...v.cards.filter((c) => c.layer === L).map((c) => sub.get(c.id)!)) + 1
  }
  const R = Math.max(acc, 1)
  const rankOf = (c: GNode) => offset.get(c.layer)! + sub.get(c.id)!

  // widths: natural card widths per column, fluid gaps, a little growth when there is room;
  // scale the whole canvas only when it cannot fit (then scroll below the minimum scale)
  const W = Math.max(width, 320)
  const avail = W - 2 * SIDE
  const k = W < 1150 || (R > 5 && W < 1400) ? 0.92 : 1
  const natural = (c: GNode) => {
    const base = Math.round(k * (c.kind === 'baseband' ? 236 : (v.rows.get(c.id) || []).length ? 212 : 186))
    return c.layer === 4 && !(v.rows.get(c.id) || []).length ? Math.max(base, Math.min(248, Math.ceil(headNeed(c)))) : base
  }
  let colW = Array.from({ length: R }, (_, r) => Math.max(150, ...v.cards.filter((c) => rankOf(c) === r).map(natural)))
  // boxes
  const boxes = new Map<string, Box>()
  const ranks: string[][] = Array.from({ length: R }, () => [])
  const perRank = new Map<number, number>()
  for (const c of v.cards) perRank.set(rankOf(c), (perRank.get(rankOf(c)) || 0) + 1)
  for (const c of v.cards) {
    const r = rankOf(c)
    const rows = v.rows.get(c.id) || []
    const ports = c.kind === 'baseband' ? (v.allRows.get(c.id) || []).filter((x) => ['tnport', 'riport', 'syncport'].includes(x.kind)) : undefined
    const dense = !rows.length && (perRank.get(r) || 0) > DENSE_AT
    const headH = (dense ? CARD_H_DENSE : CARD_H) + (ports?.length ? PORTS_H : 0)
    let y = headH + (rows.length ? ROWS_PAD - 2 : 0)
    const rb = rows.map((n) => { const o = { n, y, h: ROW_H }; y += ROW_H; return o })
    const h = rows.length ? y + ROWS_PAD : headH
    boxes.set(c.id, { id: c.id, node: c, rows: rb, rank: r, layer: c.layer, w: colW[r], h, x: 0, y: 0, dense, ports, headH })
    ranks[r].push(c.id)
  }
  // segments (with dummy lanes for links that skip columns). Each end is an anchor: a row id, or the box id for
  // the card header (or the card itself when it has no rows). Anchor y is resolved once rows are ordered.
  const asegs: { from: string; to: string; fa: string; ta: string; link: string }[] = []
  const chains = new Map<string, string[]>()
  const anchorKey = (bid: string, id: string) => (boxes.get(bid)!.rows.some((r) => r.n.id === id) ? id : bid)
  for (const l of v.links) {
    let a = v.unit(l.from), b = v.unit(l.to)
    let fromId = l.from, toId = l.to
    if (!boxes.has(a) || !boxes.has(b)) continue
    if (boxes.get(a)!.rank > boxes.get(b)!.rank) { [a, b] = [b, a]; [fromId, toId] = [toId, fromId] }
    const ra = boxes.get(a)!.rank, rb = boxes.get(b)!.rank
    if (ra === rb) continue
    const chain = [a]
    for (let r = ra + 1; r < rb; r++) {
      const id = `d:${l.id}:${r}`
      boxes.set(id, { id, rows: [], rank: r, layer: -1, w: colW[r], h: DUMMY_H, x: 0, y: 0, dummy: true, headH: 0 })
      ranks[r].push(id)
      chain.push(id)
    }
    chain.push(b)
    chains.set(l.id, chain)
    for (let i = 0; i < chain.length - 1; i++) {
      asegs.push({ from: chain[i], to: chain[i + 1], fa: i === 0 ? anchorKey(a, fromId) : chain[i], ta: i === chain.length - 2 ? anchorKey(b, toId) : chain[i + 1], link: l.id })
    }
  }
  const B = (id: string) => boxes.get(id)!

  // ---- ordering: crossing minimisation over card order in every column AND row order inside every card.
  // Only the order matters for crossings: all links between two columns span the same x range with the same
  // curve shape, so two links cross exactly when their end orders disagree. The later vertical alignment
  // keeps every order, so the count here is the count on screen.
  const rowOrder = new Map<string, string[]>()
  for (const id of boxes.keys()) { const b = B(id); if (b.rows.length) rowOrder.set(id, b.rows.map((x) => x.n.id)) }
  const gapS: { fa: string; ta: string }[][] = Array.from({ length: R }, () => [])
  for (const s of asegs) gapS[B(s.from).rank].push(s)
  const linked = new Set(asegs.flatMap((s) => [s.fa, s.ta]))
  // semantic order, used as the tie-break: fewest inversions against the natural row order and card order
  const semRow = new Map<string, number>(), semCard = new Map<string, number>()
  rowOrder.forEach((ro) => ro.forEach((x, i) => semRow.set(x, i)))
  ranks.forEach((rk) => rk.forEach((x, i) => { if (!B(x).dummy) semCard.set(x, i) }))
  const pos = new Map<string, number>()
  const posRank = (r: number) => {
    let i = 0
    for (const id of ranks[r]) { pos.set(id, i++); for (const x of rowOrder.get(id) || []) pos.set(x, i++) }
  }
  // pairs (i, j) with a_i < a_j and z_i > z_j: sort by (a, z), then count strict inversions of z (Fenwick tree);
  // links that share an end never count
  const crossGap = (r: number) => {
    if (r < 0 || r >= R - 1) return 0
    const S = gapS[r], n = S.length
    if (n < 2) return 0
    const P = S.map((s) => [pos.get(s.fa)!, pos.get(s.ta)!])
    P.sort((p, q) => p[0] - q[0] || p[1] - q[1])
    let maxZ = 0
    for (const p of P) if (p[1] > maxZ) maxZ = p[1]
    const bit = new Int32Array(maxZ + 2)
    let c = 0, seen = 0
    for (const [, z] of P) {
      let le = 0
      for (let i = z + 1; i > 0; i -= i & -i) le += bit[i]   // earlier links ending at or above z
      c += seen - le
      for (let i = z + 1; i < bit.length; i += i & -i) bit[i]++
      seen++
    }
    return c
  }
  const inv = (xs: string[], sem: Map<string, number>) => {
    let c = 0
    const ks = xs.filter((x) => sem.has(x)).map((x) => sem.get(x)!)
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) if (ks[i] > ks[j]) c++
    return c
  }
  const invRank = (r: number) => inv(ranks[r], semCard) + ranks[r].reduce((a, id) => a + inv(rowOrder.get(id) || [], semRow), 0)
  const totals = () => {
    let c = 0, s = 0
    for (let r = 0; r < R - 1; r++) c += crossGap(r)
    for (let r = 0; r < R; r++) s += invRank(r)
    return { c, s }
  }
  const snap = () => ({ ranks: ranks.map((x) => [...x]), rows: new Map(Array.from(rowOrder, ([k, x]) => [k, [...x]] as [string, string[]])) })
  const restore = (st: ReturnType<typeof snap>) => {
    st.ranks.forEach((x, r) => { ranks[r] = [...x] })
    st.rows.forEach((x, k) => rowOrder.set(k, [...x]))
    for (let r = 0; r < R; r++) posRank(r)
  }
  const better = (a: { c: number; s: number }, b: { c: number; s: number }) => a.c < b.c || (a.c === b.c && a.s < b.s)
  // keyed items take the keyed slots in key order; items without a key stay where they are
  const permuteKeyed = (xs: string[], key: (x: string) => number | undefined) => {
    const slots: number[] = [], keyed: { x: string; k: number; i: number }[] = []
    xs.forEach((x, i) => { const k = key(x); if (k !== undefined) { slots.push(i); keyed.push({ x, k, i }) } })
    keyed.sort((p, q) => p.k - q.k || p.i - q.i)
    const out = [...xs]
    slots.forEach((s, j) => { out[s] = keyed[j].x })
    return out
  }
  // one barycentre step on column r, looking at the column before (down) or after (up)
  const sweep = (r: number, down: boolean) => {
    const S = down ? gapS[r - 1] : gapS[r]
    const sum = new Map<string, number>(), cnt = new Map<string, number>()
    for (const s of S) {
      const mine = down ? s.ta : s.fa, other = down ? s.fa : s.ta
      sum.set(mine, (sum.get(mine) || 0) + pos.get(other)!)
      cnt.set(mine, (cnt.get(mine) || 0) + 1)
    }
    for (const id of ranks[r]) {
      const ro = rowOrder.get(id)
      if (ro && ro.length > 1) rowOrder.set(id, permuteKeyed(ro, (x) => (cnt.get(x) ? sum.get(x)! / cnt.get(x)! : undefined)))
    }
    ranks[r] = permuteKeyed(ranks[r], (id) => {
      let s = 0, n = 0
      for (const a of [id, ...(rowOrder.get(id) || [])]) if (cnt.get(a)) { s += sum.get(a)!; n += cnt.get(a)! }
      return n ? s / n : undefined
    })
    posRank(r)
  }
  // all single moves in column r: one card to another slot, or one row to another slot inside its card
  // (rows without links only when `all`: they never change crossings, only the tidy order)
  type Move = { get: () => string[]; set: (xs: string[]) => void; x: string; card: string | null }
  const movesIn = (r: number, all: boolean) => {
    const out: Move[] = []
    if (ranks[r].length > 1) for (const x of ranks[r]) out.push({ get: () => ranks[r], set: (xs) => { ranks[r] = xs }, x, card: null })
    for (const id of ranks[r]) {
      const ro = rowOrder.get(id)
      if (ro && ro.length > 1) for (const x of ro) if (all || linked.has(x)) out.push({ get: () => rowOrder.get(id)!, set: (xs) => rowOrder.set(id, xs), x, card: id })
    }
    return out
  }
  const moved = (xs: string[], x: string, j: number) => { const ys = xs.filter((y) => y !== x); ys.splice(j, 0, x); return ys }
  const segIn = new Map<string, { fa: string; ta: string }[]>(), segOut = new Map<string, { fa: string; ta: string }[]>()
  gapS.forEach((S) => S.forEach((sg) => {
    if (!segIn.has(sg.ta)) segIn.set(sg.ta, [])
    segIn.get(sg.ta)!.push(sg)
    if (!segOut.has(sg.fa)) segOut.set(sg.fa, [])
    segOut.get(sg.fa)!.push(sg)
  }))
  // crossings that involve the moved item's links (all other pairs keep their order, so they cannot change)
  const crossWith = (r: number, X: { fa: string; ta: string }[], S: { fa: string; ta: string }[]) => {
    if (!X.length || S.length < 2) return 0
    const mine = new Set(X)
    let c = 0
    for (const a of X) {
      const a1 = pos.get(a.fa)!, a2 = pos.get(a.ta)!
      for (const t of S) if (!mine.has(t) && (a1 - pos.get(t.fa)!) * (a2 - pos.get(t.ta)!) < 0) c++
    }
    return c
  }
  // local search: take the best single move while it strictly lowers (crossings, inversions) - or only
  // crossings (crossOnly), so a sideways step of the repair search is not undone just to win back tidy order
  const local = (all = false, crossOnly = false) => {
    const gain = (p: { c: number; s: number }, q: { c: number; s: number }) => (crossOnly ? p.c < q.c : better(p, q))
    for (let pass = 0; pass < 12; pass++) {
      let any = false
      for (let r = 0; r < R; r++) {
        for (const m of movesIn(r, all)) {
          const anchors = m.card ? [m.x] : [m.x, ...(rowOrder.get(m.x) || [])]
          const Xl = r > 0 ? anchors.flatMap((x) => segIn.get(x) || []) : []
          const Xr = r < R - 1 ? anchors.flatMap((x) => segOut.get(x) || []) : []
          const score = () => {
            posRank(r)
            return {
              c: crossWith(r, Xl, r > 0 ? gapS[r - 1] : []) + crossWith(r, Xr, r < R - 1 ? gapS[r] : []),
              s: m.card ? inv(rowOrder.get(m.card)!, semRow) : inv(ranks[r], semCard),
            }
          }
          const xs = m.get()
          const i = xs.indexOf(m.x)
          let best = score(), bestXs: string[] | null = null
          for (let j = 0; j < xs.length; j++) {
            if (j === i) continue
            const ys = moved(xs, m.x, j)
            m.set(ys)
            const sc = score()
            if (gain(sc, best)) { best = sc; bestXs = ys }
          }
          m.set(bestXs || xs)
          posRank(r)
          if (bestXs) any = true
        }
      }
      if (!any) break
    }
  }
  for (let r = 0; r < R; r++) posRank(r)
  let bestSt = snap(), bestT = totals()
  const consider = () => { const t = totals(); if (better(t, bestT)) { bestT = t; bestSt = snap() } }
  const sweeps = (n: number) => {
    for (let it = 0; it < n; it++) {
      const down = it % 2 === 0
      if (down) for (let r = 1; r < R; r++) sweep(r, true)
      else for (let r = R - 2; r >= 0; r--) sweep(r, false)
      consider()
    }
  }
  // move + repair: when single moves are exhausted but links still cross, move one row/card that owns an end of
  // a crossing link anywhere in its column/card, let every other column re-sort around it (barycentre sweeps
  // outward), and keep the result if the total got better. This finds the coordinated changes single moves
  // cannot (e.g. SCTP NR to the top of the router card, CU-CP to the top of the baseband, AMF to the top of core).
  const kick = (steps: number) => {
    for (let st = 0; st < steps && bestT.c > 0; st++) {
      restore(bestSt)
      const hot = new Set<number>(), involved = new Set<string>()
      for (let r = 0; r < R - 1; r++) {
        const S = gapS[r]
        for (let i = 0; i < S.length; i++) for (let j = i + 1; j < S.length; j++) {
          if ((pos.get(S[i].fa)! - pos.get(S[j].fa)!) * (pos.get(S[i].ta)! - pos.get(S[j].ta)!) >= 0) continue
          hot.add(r); hot.add(r + 1)
          for (const x of [S[i].fa, S[i].ta, S[j].fa, S[j].ta]) involved.add(x)
        }
      }
      let found = false
      const base = snap()
      search: for (const r of hot) {
        for (const m of movesIn(r, false)) {
          if (!involved.has(m.x)) continue
          const n = m.get().length
          for (let j = 0; j < n; j++) {
            restore(base)
            const xs = m.get()
            if (xs.indexOf(m.x) === j) continue
            m.set(moved(xs, m.x, j))
            posRank(r)
            for (let rr = r - 1; rr >= 0; rr--) sweep(rr, false)
            for (let rr = r + 1; rr < R; rr++) sweep(rr, true)
            const t = totals()
            if (t.c < bestT.c) { local(false, true); consider(); found = true; break search }
          }
        }
      }
      if (!found) break
    }
  }
  sweeps(10)
  restore(bestSt)
  local()
  consider()
  if (bestT.c > 0) kick(12)
  // last resort: deterministic restarts that shuffle linked rows and cards (never the rows without links)
  let seed = 0x9e3779b9
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const shuffleLinked = (xs: string[]) => permuteKeyed(xs, (x) => (linked.has(x) ? rnd() : undefined))
  for (let t = 0; t < 6 && bestT.c > 0; t++) {
    restore(bestSt)
    for (let r = 0; r < R; r++) {
      if (rnd() < 0.5) ranks[r] = permuteKeyed(ranks[r], () => rnd())
      for (const id of ranks[r]) { const ro = rowOrder.get(id); if (ro && ro.length > 1 && rnd() < 0.5) rowOrder.set(id, shuffleLinked(ro)) }
      posRank(r)
    }
    sweeps(6)
    local()
    consider()
    if (bestT.c > 0) kick(6)
  }
  // tidy: with crossings fixed, bring rows and cards back towards their natural order
  restore(bestSt)
  local(true)
  consider()
  restore(bestSt)
  const crossCount = bestT.c

  // rows in their final order, then resolve anchors to y offsets
  for (const [id, ro] of rowOrder) {
    const b = B(id)
    const byId = new Map(b.rows.map((x) => [x.n.id, x]))
    let y = b.headH + ROWS_PAD - 2
    b.rows = ro.map((rid) => { const o = { ...byId.get(rid)!, y }; y += o.h; return o })
  }
  const segs: Seg[] = asegs.map((s) => ({ from: s.from, to: s.to, fy: anchorOf(B(s.from), s.fa), ty: anchorOf(B(s.to), s.ta), link: s.link, fk: s.from + '|' + s.fa, tk: s.to + '|' + s.ta }))
  // links that share a port never share a line: each gets its own slot on the row, PORT_PITCH apart, ordered by
  // where its other end sits (upper neighbour → upper slot), so the separate lines cannot cross each other
  {
    const PORT_PITCH = 8
    const pos = new Map<string, number>()
    ranks.forEach((ids) => ids.forEach((id, i) => pos.set(id, i)))
    const spread = (key: (sg: Seg) => string, other: (sg: Seg) => [number, number], set: (sg: Seg, d: number) => void, room: (sg: Seg) => number) => {
      const groups = new Map<string, Seg[]>()
      for (const sg of segs) { const k = key(sg); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(sg) }
      groups.forEach((G) => {
        if (G.length < 2) return
        G.sort((p, q) => { const [a1, a2] = other(p), [b1, b2] = other(q); return a1 - b1 || a2 - b2 })
        const pitch = Math.max(4, Math.min(PORT_PITCH, (room(G[0]) - 10) / (G.length - 1)))
        G.forEach((sg, i) => set(sg, Math.round((i - (G.length - 1) / 2) * pitch)))
      })
    }
    const roomOf = (b: Box, anchor: string) => b.dummy ? b.h : b.rows.find((x) => x.n.id === anchor)?.h ?? (b.rows.length ? b.headH : b.h)
    spread((sg) => sg.tk, (sg) => [pos.get(sg.from)!, sg.fy], (sg, d) => { sg.ty += d }, (sg) => roomOf(B(sg.to), sg.tk.slice(sg.to.length + 1)))
    spread((sg) => sg.fk, (sg) => [pos.get(sg.to)!, sg.ty], (sg, d) => { sg.fy += d }, (sg) => roomOf(B(sg.from), sg.fk.slice(sg.from.length + 1)))
  }
  const segTo = new Map<string, Seg[]>(), segFrom = new Map<string, Seg[]>()
  for (const s of segs) {
    if (!segTo.has(s.to)) segTo.set(s.to, [])
    segTo.get(s.to)!.push(s)
    if (!segFrom.has(s.from)) segFrom.set(s.from, [])
    segFrom.get(s.from)!.push(s)
  }
  const stack = (r: number) => { let y = 0; for (const id of ranks[r]) { B(id).y = y; y += B(id).h + GAP_Y } }
  for (let r = 0; r < R; r++) stack(r)
  // vertical alignment: pull every item towards its neighbours' anchors, keep order and spacing
  for (let it = 0; it < 12; it++) {
    const seq = it % 2 === 0 ? Array.from({ length: R }, (_, i) => i) : Array.from({ length: R }, (_, i) => R - 1 - i)
    for (const r of seq) {
      const items = ranks[r].map(B)
      const desired: number[] = [], weights: number[] = []
      for (const b of items) {
        // upstream neighbours lead (keeps the diagram anchored at the top when one column is very tall)
        const ins = segTo.get(b.id) || [], outs = segFrom.get(b.id) || []
        const wr = ins.length ? 0.35 : 1
        let sum = 0, wsum = 0
        for (const s of ins) { sum += B(s.from).y + s.fy - s.ty; wsum += 1 }
        for (const s of outs) { sum += (B(s.to).y + s.ty - s.fy) * wr; wsum += wr }
        desired.push(wsum ? sum / wsum : b.y)
        weights.push(wsum ? (b.dummy ? 0.6 : 1 + wsum * 0.2) : 0.05)
      }
      pav(items, desired, weights)
    }
  }
  // ---- straightening: make as many links as possible one horizontal line. A link is straight when its two ports
  // share a y. Aligned boxes form rigid blocks (union-find with offsets); a link is only aligned if the column
  // order and spacing can still be met, i.e. the block constraints y_lower - y_upper >= h + gap have no positive
  // cycle. Links are taken in priority order: 1:1 links first, then the ones already closest to level.
  const ids = Array.from(boxes.keys())
  const ix = new Map(ids.map((id, i) => [id, i]))
  const N = ids.length
  const colCons: [number, number, number][] = []
  for (let r = 0; r < R; r++) for (let i = 0; i + 1 < ranks[r].length; i++) {
    const p = B(ranks[r][i])
    colCons.push([ix.get(p.id)!, ix.get(ranks[r][i + 1])!, p.h + GAP_Y])
  }
  let par = Int32Array.from(ids.map((_, i) => i)), off = new Float64Array(N)
  const find = (i: number): number => {
    const p = par[i]
    if (p === i) return i
    const r = find(p)
    off[i] += off[p]
    par[i] = r
    return r
  }
  const blockEdges = () => {
    const E: [number, number, number][] = []
    for (const [a, b, w] of colCons) {
      const ra = find(a), rb = find(b)
      const ww = w + off[a] - off[b]           // Y_rb - Y_ra >= ww
      if (ra === rb) { if (ww > 0.5) return null; continue }
      E.push([ra, rb, ww])
    }
    return E
  }
  const feasible = () => {
    const E = blockEdges()
    if (!E) return false
    const dist = new Map<number, number>()
    for (const [a, b] of E) { dist.set(a, 0); dist.set(b, 0) }
    for (let it = 0; it <= dist.size; it++) {
      let ch = false
      for (const [a, b, w] of E) { const nd = dist.get(a)! + w; if (nd > dist.get(b)! + 1e-6) { dist.set(b, nd); ch = true } }
      if (!ch) return true
    }
    return false
  }
  const align = (a: number, fa: number, b: number, tb: number) => {
    // y_a + fa = y_b + tb  ->  Y_rb - Y_ra = fa - tb + off_a - off_b
    const ra = find(a), rb = find(b)
    const d = fa - tb + off[a] - off[b]
    if (ra === rb) return Math.abs(d) < 0.5
    const p0 = par.slice(), o0 = off.slice()
    par[rb] = ra
    off[rb] = d
    if (feasible()) return true
    par = p0
    off = o0
    return false
  }
  const fanOut = new Map<string, number>(), fanIn = new Map<string, number>()
  for (const sg of segs) {
    const ko = sg.fk, ki = sg.tk
    fanOut.set(ko, (fanOut.get(ko) || 0) + 1)
    fanIn.set(ki, (fanIn.get(ki) || 0) + 1)
  }
  // importance: the traffic path first (core link, transport, baseband ports, radio, carrier, cell), then
  // neighbour peers, then support links (time, sync)
  const imp = new Map(v.links.map((l) => [l.id, /x2|xn|peer/i.test(l.kind) ? 1 : /ntp|sync|gnss|time|oam/i.test(l.kind) ? 2 : 0]))
  const cand = segs.map((sg) => ({
    sg,
    imp: imp.get(sg.link) ?? 0,
    fan: (fanOut.get(sg.fk)! > 1 ? 1 : 0) + (fanIn.get(sg.tk)! > 1 ? 1 : 0),
    dy: Math.abs(B(sg.from).y + sg.fy - B(sg.to).y - sg.ty),
  })).sort((p, q) => p.imp - q.imp || p.fan - q.fan || p.dy - q.dy)
  for (const c of cand) align(ix.get(c.sg.from)!, c.sg.fy, ix.get(c.sg.to)!, c.sg.ty)
  // place the rigid blocks: start from the balanced positions above, push apart where the spacing is violated,
  // then a final pass that only pushes down until every column constraint holds
  {
    const E = blockEdges() || []
    const Y = new Map<number, number>(), Wt = new Map<number, number>()
    for (let i = 0; i < N; i++) {
      const r = find(i)
      Y.set(r, (Y.get(r) || 0) + (B(ids[i]).y - off[i]))
      Wt.set(r, (Wt.get(r) || 0) + 1)
    }
    Y.forEach((y, r) => Y.set(r, y / Wt.get(r)!))
    for (let it = 0; it < 80; it++) {
      let worstV = 0
      for (const [a, b, w] of E) {
        const viol = w - (Y.get(b)! - Y.get(a)!)
        if (viol <= 0) continue
        worstV = Math.max(worstV, viol)
        const wa = Wt.get(a)!, wb = Wt.get(b)!
        Y.set(a, Y.get(a)! - viol * wb / (wa + wb))
        Y.set(b, Y.get(b)! + viol * wa / (wa + wb))
      }
      if (worstV < 0.5) break
    }
    for (let it = 0; it <= Y.size + 1; it++) {
      let ch = false
      for (const [a, b, w] of E) if (Y.get(b)! < Y.get(a)! + w - 1e-6) { Y.set(b, Y.get(a)! + w); ch = true }
      if (!ch) break
    }
    for (let i = 0; i < N; i++) B(ids[i]).y = Math.round(Y.get(find(i))!) + Math.round(off[i])
  }
  let minY = Infinity, maxY = -Infinity
  boxes.forEach((b) => { minY = Math.min(minY, b.y); maxY = Math.max(maxY, b.y + b.h) })
  if (!isFinite(minY)) { minY = 0; maxY = 0 }
  boxes.forEach((b) => { b.y = Math.round(b.y - minY + HEAD + PAD_Y) })
  const height = Math.round(maxY - minY + HEAD + PAD_Y * 2 + 8)

  // ---- orthogonal routing. A link that changes height goes horizontal -> vertical -> horizontal with its vertical
  // in the gutter between the two columns, on a track of its own. Order of tracks (no crossings): among links going
  // down, the upper one turns further right; among links going up, the upper one turns further left. Tracks are
  // levels of a longest path over overlapping spans, so links whose spans do not meet can share a track.
  type GS = { s: Seg; y1: number; y2: number; track: number }
  const gut: GS[][] = Array.from({ length: Math.max(R - 1, 0) }, () => [])
  for (const sg of segs) {
    const y1 = B(sg.from).y + sg.fy, y2 = B(sg.to).y + sg.ty
    if (y1 !== y2) gut[B(sg.from).rank].push({ s: sg, y1, y2, track: 0 })
  }
  const meets = (p: GS, q: GS) => Math.min(p.y1, p.y2) <= Math.max(q.y1, q.y2) && Math.min(q.y1, q.y2) <= Math.max(p.y1, p.y2)
  const levelOf = (xs: GS[]) => {
    xs.forEach((g, i) => { let t = 0; for (let j = 0; j < i; j++) if (meets(xs[j], g)) t = Math.max(t, xs[j].track + 1); g.track = t })
    return xs.reduce((m, g) => Math.max(m, g.track + 1), 0)
  }
  const levels = gut.map((G) => {
    const downs = G.filter((g) => g.y2 > g.y1).sort((p, q) => q.y1 - p.y1 || q.y2 - p.y2)
    const ups = G.filter((g) => g.y2 < g.y1).sort((p, q) => p.y1 - q.y1 || p.y2 - q.y2)
    const nd = levelOf(downs), nu = levelOf(ups)
    // a down link and an up link never overlap, but they may touch at a shared port: then keep their tracks apart
    if (downs.some((d) => ups.some((u) => meets(d, u)))) { for (const u of ups) u.track += nd; return nd + nu }
    return Math.max(nd, nu)
  })

  // ---- widths: natural card widths, gutters wide enough for their tracks, a little growth when there is room;
  // scale the whole canvas only when it cannot fit (then the card scrolls sideways below the minimum scale)
  const STUB = 12, TRACK = 8
  const need = levels.map((n) => (n ? 2 * STUB + (n - 1) * TRACK : 0))
  let sumW = colW.reduce((a, b) => a + b, 0)
  const minGap = k < 1 ? (R > 5 ? Math.max(28, Math.min(40, (avail / 0.75 - sumW) / (R - 1))) : 36) : 44
  const clampGap = (sw: number) => (R > 1 ? Math.min(112, Math.max(minGap, (avail - sw) / (R - 1))) : 0)
  const gapsFor = (g0: number) => need.map((nd) => Math.max(g0, nd))
  const totalFor = (g0: number) => sumW + gapsFor(g0).reduce((a, b) => a + b, 0)
  let gap = clampGap(sumW)
  if (totalFor(gap) < avail) {
    const extra = Math.min(28, (avail - totalFor(gap)) / R)
    colW = colW.map((w) => Math.round(w + extra))
    sumW = colW.reduce((a, b) => a + b, 0)
    gap = clampGap(sumW)
  }
  while (gap > minGap && totalFor(gap) > avail) gap = Math.max(minGap, gap - 2)
  const gaps = gapsFor(gap).map((x) => Math.round(x))
  const total = totalFor(gap)
  const scale = total > avail ? Math.max(0.7, avail / total) : 1
  const colX: number[] = []
  let xx = Math.round(SIDE + (total < avail ? (avail - total) / 2 : 0))
  for (let r = 0; r < R; r++) { colX.push(xx); xx += colW[r] + (gaps[r] || 0) }
  boxes.forEach((b) => { b.x = colX[b.rank]; b.w = colW[b.rank] })

  // ---- link paths: only H and V moves, sharp corners
  const trackX = new Map<Seg, number>()
  gut.forEach((G, r) => {
    const n = levels[r]
    if (!n) return
    const xL = colX[r] + colW[r], gw = gaps[r]
    const sp = n > 1 ? Math.min(12, (gw - 2 * STUB) / (n - 1)) : 0
    const t0 = xL + (gw - (n - 1) * sp) / 2
    for (const g of G) trackX.set(g.s, Math.round(t0 + g.track * sp))
  })
  const paths: Lay['paths'] = []
  let straightN = 0
  for (const l of v.links) {
    if (!chains.get(l.id)) continue
    const ss = segs.filter((sg) => sg.link === l.id)
    let d = '', a: [number, number] = [0, 0], b: [number, number] = [0, 0]
    let mid: [number, number] = [0, 0], gapw = 0, bent = false
    const piece = (x1: number, x2: number, y: number) => { if (x2 - x1 > gapw) { gapw = x2 - x1; mid = [(x1 + x2) / 2, y] } }
    ss.forEach((sg, i) => {
      const fb = B(sg.from), tb = B(sg.to)
      const x1 = fb.x + fb.w, y1 = fb.y + sg.fy, x2 = tb.x, y2 = tb.y + sg.ty
      if (i === 0) { d = `M${x1},${y1}`; a = [x1, y1] } else d += ` H${x1}`
      const tx = trackX.get(sg)
      if (tx === undefined) { d += ` H${x2}`; piece(x1, x2, y1) }
      else { d += ` H${tx} V${y2} H${x2}`; piece(x1, tx, y1); piece(tx, x2, y2); bent = true }
      b = [x2, y2]
    })
    if (!bent) straightN++
    paths.push({ link: l, d, a, b, mid, gap: gapw })
  }
  const layers = present.map((L) => {
    const rs = ranks.map((_, r) => r).filter((r) => v.cards.some((c) => c.layer === L && rankOf(c) === r))
    const x = colX[rs[0]], x2 = colX[rs[rs.length - 1]] + colW[rs[rs.length - 1]]
    return { id: L, label: g.layers.find((y) => y.id === L)?.label || `Layer ${L}`, x, w: x2 - x, count: v.cards.filter((c) => c.layer === L && c.kind !== 'placeholder').reduce((a, c) => a + (c.size || 1), 0) }
  })
  return { boxes, ranks, segs, paths, width: scale < 1 ? Math.ceil(total + 2 * SIDE) : W, height, layers, scale, crossings: crossCount, straight: straightN }
}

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
            : <Diagram g={data} expanded={expanded} onOpen={(dn) => nav(`/config?dn=${encodeURIComponent(dn)}`)} />
        )}
      </div>
    </section>
  )
}

function Diagram({ g, expanded, onOpen }: { g: Graph; expanded: boolean; onOpen: (dn: string) => void }) {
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
  const lay = useMemo(() => (width ? layout(g, view, width - 2) : null), [g, view, width, fontGen])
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
            <div className={`tp-canvas ${hl ? 'has-hl' : ''}`} style={{ width: lay.width, height: lay.height, transform: lay.scale !== 1 ? `scale(${lay.scale})` : undefined }}>
              {lay.layers.map((L) => (
                <div key={L.id} className="tp-lane" style={{ left: L.x - 12, width: L.w + 24, height: lay.height - 12 }} aria-hidden="true">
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
        <div className="tp-rows" style={{ top: b.headH }}>
          {b.rows.map((r) => {
            const x = r.n
            if (x.kind === 'more') {
              const less = x.label === 'Show fewer'
              return (
                <button key={x.id} type="button" className="tp-more" style={{ height: r.h }} aria-expanded={less}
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
            const room = b.w - 24 - 34 - 14 - Math.min(86, 16 + textW(pipText, 500, 10.5, 'sans'))
            const need = textW(x.label, 500, 12, 'sans') + tags.reduce((a, t) => a + 5 + 8 + textW(t, 600, 8.5, 'mono') + t.length * 0.35, 0)
            const inline = need <= room
            return (
              <div key={x.id} data-tp={x.id} className={`tp-row k-${x.kind} t-${x.tone} ${dimmed(x.id) ? 'dim' : ''} ${active === x.id ? 'active' : ''} ${changed.has(x.id) ? 'pulse' : ''}`}
                style={{ height: r.h }} role="button" tabIndex={0} aria-label={aria(x)}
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

