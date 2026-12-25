// MO graph layout (pure functions, no React): a top-down containment tree with straight orthogonal
// connectors; reference and reservedBy links are routed by MoGraphRoute.ts. Every line is made of
// horizontal and vertical segments only, with square corners.
//
// Everything sits on an 8 px lattice (card positions, sizes, containment lines), so the link router
// can use the lattice as its lanes: parallel lines are at least 8 px apart and never on top of each
// other or of a containment line.
//
// Tree: the root at the top, children below their parent. Each subtree owns a strip (Reingold-Tilford
// style widths, a parent centred over its children), so connectors of different families never
// cross. A parent lays its children out in one of two ways:
//   side by side   children next to each other under a bus; its leaf children (nothing below them in
//                  this view) may fold into a stack: columns of cards on a spine, like a file tree;
//   one below the other  every child subtree in one column under a spine on the parent's left (an
//                  indented tree), for parents whose subtrees would make the drawing too wide.
// The choice is greedy: starting from side by side (stacks for long leaf lists), the switch that
// brings the drawing closest to the shape of the window is made, until it fits or nothing helps.
// When links are drawn, the gaps between strips and rows are wider (room for lanes), and sibling
// order pulls children towards the cards their links reach.
import { DGraph, DLink, DNode, DRow, XRow } from './MoGraphModel'
import { P, RBox, RRoute, RStats, routeAll } from './MoGraphRoute'

export const CW = 208            // card width (a multiple of 16: the card centre is on the lattice)
export const CW_FOCUS = 288      // the focused MO's card (it lists its link ends)
export const CARD_H = 76
export const DENSE_H = 52
export const ROW_H = 28          // instance row (open multi-instance group)
export const XROW_H = 24         // link-end row ("encapsulation → TnPort=TN_C")
export const SEC_PAD = 4
export const PAD = 32            // canvas margin (more when links are drawn: room to go around)
const PAD_LINKS = 96
const STACK_ROWS = 7             // leaves per stack column before it wraps into another column
const IND = 32                   // stack / indented column: the cards start here, the spine runs at SPINE
const SPINE = 16

type Gaps = { gx: number; vg: number; sg: number; vgap: number }
const GAPS: Gaps = { gx: 32, vg: 64, sg: 16, vgap: 24 }          // containment only
const GAPS_LINKS: Gaps = { gx: 72, vg: 96, sg: 16, vgap: 40 }    // links drawn: 5-6 lanes between strips, 8 between rows

export type Seg = [number, number, number, number]
export type Box = {
  id: string; n: DNode; x: number; y: number; w: number; h: number; headH: number
  rowsTop: number; xTop: number; rows: DRow[]; xrows: XRow[]; stacked: boolean
}
export type Fam = { id: string; parent: string; kids: string[]; d: string }
export type Route = { l: DLink; d: string; pts: [number, number][]; mid: [number, number]; horiz: boolean; routed: boolean; twin?: DLink }
export type Lay = { boxes: Map<string, Box>; fams: Fam[]; routes: Route[]; width: number; height: number; root: string | null; ms: number; routeMs: number; iters: number; stats?: RStats }
export type View = { w: number; h: number }

const KIND_ORDER: Record<string, number> = { group: 0, mo: 0, missing: 1, fold: 2, more: 3 }
const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })
const up8 = (v: number) => Math.ceil(v / P) * P
const snap = (v: number) => Math.round(v / P) * P

function sizes(n: DNode) {
  const head = n.dense ? DENSE_H : CARD_H
  const rows = n.rows?.length || (n.rowsLoading ? 1 : 0)
  const xr = n.xrows?.length || 0
  const rowsH = rows ? SEC_PAD * 2 + rows * ROW_H : 0
  const xH = xr ? SEC_PAD * 2 + xr * XROW_H : 0
  return { head, rowsH, xH, h: up8(head + rowsH + xH) }
}
const tickOf = (head: number) => snap(head / 2)       // where a spine tick meets the card (header middle, on the lattice)
const colsFor = (n: number) => (n <= STACK_ROWS ? 1 : Math.min(4, Math.ceil(n / STACK_ROWS)))

type Plan = { vert: boolean; rows?: string[][]; branch: string[]; cols: string[][]; blockW: number; blockH: number; span: number; stackOnly: boolean }

export function place(g: DGraph, view: View): Placed {
  const t0 = performance.now()
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  const kids = new Map<string, string[]>()
  const roots: string[] = []
  for (const n of g.nodes) {
    if (n.parent && byId.has(n.parent) && n.parent !== n.id) {
      if (!kids.has(n.parent)) kids.set(n.parent, [])
      kids.get(n.parent)!.push(n.id)
    } else roots.push(n.id)
  }
  const order = (a: string, b: string) => {
    const A = byId.get(a)!, B = byId.get(b)!
    return (KIND_ORDER[A.kind] ?? 0) - (KIND_ORDER[B.kind] ?? 0) || natural(A.label, B.label)
  }
  kids.forEach((ks) => ks.sort(order))
  roots.sort((a, b) => byId.get(a)!.depth - byId.get(b)!.depth || natural(a, b))
  const S = new Map(g.nodes.map((n) => [n.id, sizes(n)]))
  // A reservedBy that mirrors a drawn reference (B lists A, A refers to B, neither with a problem) rides on
  // that reference's line instead of being a second line along the same way: it is the same fact seen
  // from the other end, and two lines per relation would cross every other relation twice.
  const refOf = new Map<string, DLink>()
  for (const l of g.links) if (l.kind === 'ref' && !l.critical && !l.warning) refOf.set(`${l.from}\n${l.to}`, l)
  const twinOf = new Map<string, DLink>()
  const cross = g.links.filter((l) => {
    if (l.kind === 'contain' || l.from === l.to || !byId.has(l.from) || !byId.has(l.to)) return false
    if (l.kind === 'rb' && !l.critical && !l.warning) {
      const r = refOf.get(`${l.to}\n${l.from}`)
      if (r && !twinOf.has(r.id)) { twinOf.set(r.id, l); return false }
    }
    return true
  })
  // every link end gets a port of its own on the card's sides (one per lattice row): a card with many
  // links grows tall enough for half of them on each side, plus slack
  {
    const deg = new Map<string, number>()
    for (const l of cross) { deg.set(l.from, (deg.get(l.from) || 0) + 1); deg.set(l.to, (deg.get(l.to) || 0) + 1) }
    deg.forEach((d, id) => {
      const s0 = S.get(id)!
      const rows = Math.ceil(d / 2) + 2
      const need = up8(4 * P + (rows - 1) * P)
      if (need > s0.h) S.set(id, { ...s0, h: need })
    })
  }
  // links drawn: wider channels, the more links per card the wider (every line needs a lane of its own)
  const dens = cross.length ? cross.length / Math.sqrt(g.nodes.length) : 0
  const widen = cross.length ? Math.min(160, Math.ceil((dens * 4) / (2 * P)) * 2 * P) : 0      // 16 px steps: half gaps stay on the lattice
  const { gx, vg, sg, vgap } = cross.length ? { ...GAPS_LINKS, gx: GAPS_LINKS.gx + widen, vg: GAPS_LINKS.vg + widen, vgap: GAPS_LINKS.vgap + widen } : GAPS
  const pad = cross.length ? PAD_LINKS : PAD
  const isLeaf = (id: string) => !(kids.get(id)?.length)
  const cw = (id: string) => (byId.get(id)!.role === 'focus' ? CW_FOCUS : CW)
  const hOf = (id: string) => S.get(id)!.h

  // ---------------------------------------------------------------- sizes of every subtree
  const stackMode = new Set<string>()          // side by side, leaves folded into stack columns
  const vertMode = new Set<string>()           // children one below the other
  const wrapMode = new Map<string, number>()   // children in rows of at most this width
  // rows of a wrapped parent: fill left to right, a new row when the next child would pass the width
  const fillRows = (ks: string[], W: number, w: (k: string) => number) => {
    const rows: string[][] = []
    let row: string[] = [], rw = 0
    for (const k of ks) {
      const kw = w(k)
      if (row.length && rw + gx + kw > W) { rows.push(row); row = []; rw = 0 }
      rw += (row.length ? gx : 0) + kw
      row.push(k)
    }
    if (row.length) rows.push(row)
    return rows
  }
  const plan = new Map<string, Plan>()
  const wOf = new Map<string, number>()
  const hTree = new Map<string, number>()
  const measure = (id: string): number => {
    const ks = kids.get(id) || []
    const myH = hOf(id)
    if (!ks.length) { wOf.set(id, cw(id)); hTree.set(id, myH); return cw(id) }
    if (vertMode.has(id)) {
      let w = 0, h = 0
      ks.forEach((k, i) => { w = Math.max(w, measure(k)); h += (i ? vgap : 0) + hTree.get(k)! })
      plan.set(id, { vert: true, branch: ks, cols: [], blockW: 0, blockH: 0, span: 0, stackOnly: false })
      wOf.set(id, Math.max(cw(id), IND + w))
      hTree.set(id, myH + 2 * P + h)
      return wOf.get(id)!
    }
    if (wrapMode.has(id)) {
      ks.forEach(measure)
      const rows = fillRows(ks, wrapMode.get(id)!, (k) => wOf.get(k)!)
      let w = 0, h = 0
      for (const r of rows) {
        w = Math.max(w, r.reduce((a, k, i) => a + (i ? gx : 0) + wOf.get(k)!, 0))
        h += vg + Math.max(...r.map((k) => hTree.get(k)!))
      }
      plan.set(id, { vert: false, rows, branch: ks, cols: [], blockW: 0, blockH: 0, span: 0, stackOnly: false })
      wOf.set(id, Math.max(cw(id), IND + w))
      hTree.set(id, myH + h)
      return wOf.get(id)!
    }
    const stacked = stackMode.has(id)
    const leaves = stacked ? ks.filter(isLeaf) : []
    const branch = stacked ? ks.filter((k) => !isLeaf(k)) : ks
    const cols: string[][] = []
    let blockW = 0, blockH = 0
    if (leaves.length) {
      const c = colsFor(leaves.length)
      const per = Math.ceil(leaves.length / c)
      for (let i = 0; i < c; i++) { const col = leaves.slice(i * per, (i + 1) * per); if (col.length) cols.push(col) }
      blockW = cols.reduce((a, col) => a + IND + Math.max(...col.map(cw)), 0) + (cols.length - 1) * gx
      blockH = Math.max(...cols.map((col) => col.reduce((a, k, i) => a + (i ? sg : 0) + hOf(k), 0)))
      for (const k of leaves) { wOf.set(k, cw(k)); hTree.set(k, hOf(k)) }
    }
    let span = blockW, below = blockH
    for (const b of branch) { const w = measure(b); span += (span ? gx : 0) + w; below = Math.max(below, hTree.get(b)!) }
    const stackOnly = leaves.length > 0 && branch.length === 0
    const w = Math.max(cw(id), span)
    plan.set(id, { vert: false, branch, cols, blockW, blockH, span, stackOnly })
    wOf.set(id, w)
    hTree.set(id, myH + (stackOnly ? (cols.length > 1 ? 4 * P : 2 * P) : vg) + below)
    return w
  }
  const measureAll = (): [number, number] => {
    plan.clear(); wOf.clear(); hTree.clear()
    let w = 0, h = 0
    roots.forEach((r, i) => { w += (i ? gx * 2 : 0) + measure(r); h = Math.max(h, hTree.get(r)!) })
    return [w + 2 * pad, h + 2 * pad]
  }
  kids.forEach((ks, id) => { if (ks.filter(isLeaf).length > STACK_ROWS) stackMode.add(id) })
  // fit the window: the zoom the drawing needs to be seen whole, vs the zoom it may need
  const vw = Math.max(320, view.w || 1200), vh = Math.max(320, view.h || 700)
  const need = ([w, h]: [number, number]) => Math.max(w / vw, h / vh)
  const enough = cross.length ? 1.3 : 1.15
  // a column (stack or indented list) makes the links of its cards run along its side, across each
  // other's ends: columns of linked cards are chosen only when they save clearly more room
  const CB = 0.05
  const linkedIds = new Set<string>()
  for (const l of cross) { linkedIds.add(l.from); linkedIds.add(l.to) }
  const subL = new Map<string, boolean>()
  const subLinked = (id: string): boolean => {
    let v = subL.get(id)
    if (v === undefined) { v = linkedIds.has(id) || (kids.get(id) || []).some(subLinked); subL.set(id, v) }
    return v
  }
  let cur = need(measureAll())
  for (let guard = 0; cur > enough && guard < 120; guard++) {
    let best: { on: () => void } | null = null
    let bestN = cur
    const tryIt = (on: () => void, off: () => void, bias: number) => {
      on()
      const n = need(measureAll()) * bias
      off()
      if (n < bestN - 1e-3) { bestN = n; best = { on } }
    }
    kids.forEach((ks, id) => {
      if (!stackMode.has(id) && !vertMode.has(id) && ks.filter(isLeaf).length >= 2) tryIt(() => stackMode.add(id), () => stackMode.delete(id), 1 + CB * ks.filter((k) => isLeaf(k) && linkedIds.has(k)).length)
      // the indented column only for parents with child subtrees (a leaf list stacks instead)
      if (!vertMode.has(id) && !wrapMode.has(id) && ks.length >= 2 && ks.some((k) => !isLeaf(k))) tryIt(() => vertMode.add(id), () => vertMode.delete(id), 1.02 + CB * ks.filter((k) => subLinked(k)).length)
      // rows: for parents with three or more children, some of them subtrees, a few row counts
      if (!stackMode.has(id) && ks.length >= 3 && ks.some((k) => !isLeaf(k))) {
        const total = ks.reduce((a, k, i) => a + (i ? gx : 0) + wOf.get(k)!, 0)
        const widest = Math.max(...ks.map((k) => wOf.get(k)!))
        const was = wrapMode.get(id), wasV = vertMode.has(id)
        for (let r = 2; r <= Math.min(ks.length - 1, 8); r++) {
          const W = Math.max(widest, Math.ceil(total / r))
          if (W === was) continue
          tryIt(() => { vertMode.delete(id); wrapMode.set(id, W) }, () => { if (was === undefined) wrapMode.delete(id); else wrapMode.set(id, was); if (wasV) vertMode.add(id) }, 1.01)
        }
      }
    })
    const pick = best as { on: () => void } | null
    if (!pick) break
    pick.on()
    cur = need(measureAll())
  }
  measureAll()      // the plan of the modes chosen (the last trial may have been undone)

  // ---------------------------------------------------------------- positions and containment lines
  const pos = new Map<string, { x: number; y: number }>()
  const stacked = new Set<string>()
  const famSegs = new Map<string, Seg[]>()
  const origin = new Map<string, { x: number; y: number }>()     // the top left corner of every subtree's strip
  const place = (id: string, left: number, top: number) => {
    origin.set(id, { x: left, y: top })
    const ks = kids.get(id) || []
    const w = wOf.get(id)!
    const h = hOf(id)
    const myW = cw(id)
    if (!ks.length) { pos.set(id, { x: left + snap((w - myW) / 2), y: top }); return }
    const p = plan.get(id)!
    const bottom = top + h
    const segs: Seg[] = []
    if (p.vert) {
      // indented column: the spine leaves the parent's bottom edge near its left corner
      pos.set(id, { x: left, y: top })
      const sx = left + SPINE
      let yy = bottom + 2 * P, last = bottom
      for (const k of p.branch) {
        place(k, left + IND, yy)
        const b = pos.get(k)!
        const ty = b.y + tickOf(S.get(k)!.head)
        segs.push([sx, ty, b.x, ty])
        if (b.x === left + IND) stacked.add(k)
        last = ty
        yy += hTree.get(k)! + vgap
      }
      segs.push([sx, bottom, sx, last])
      famSegs.set(id, segs)
      return
    }
    if (p.rows) {
      // rows: a spine down the left; every row hangs from its own bus, every child from a drop
      pos.set(id, { x: left, y: top })
      const sx = left + SPINE
      let rowTop = bottom + vg, lastBus = bottom
      for (const row of p.rows) {
        const busY = rowTop - vg / 2
        let xx = left + IND, right = sx
        for (const k of row) {
          place(k, xx, rowTop)
          const cx = pos.get(k)!.x + cw(k) / 2
          segs.push([cx, busY, cx, rowTop])
          right = Math.max(right, cx)
          xx += wOf.get(k)! + gx
        }
        segs.push([sx, busY, right, busY])
        lastBus = busY
        rowTop += vg + Math.max(...row.map((k) => hTree.get(k)!))
      }
      segs.push([sx, bottom, sx, lastBus])
      famSegs.set(id, segs)
      return
    }
    const stackCol = (col: string[], x0: number, colTop: number, spineFrom: number) => {
      const sx = x0 + SPINE
      let yy = colTop, last = colTop
      for (const k of col) {
        pos.set(k, { x: x0 + IND, y: yy })
        stacked.add(k)
        const ty = yy + tickOf(S.get(k)!.head)
        segs.push([sx, ty, x0 + IND, ty])
        last = ty
        yy += hOf(k) + sg
      }
      segs.push([sx, spineFrom, sx, last])
      return sx
    }
    const colX = (x0: number) => { const out: number[] = []; let x = x0; for (const col of p.cols) { out.push(x); x += IND + Math.max(...col.map(cw)) + gx } return out }
    if (p.stackOnly) {
      pos.set(id, { x: left, y: top })
      const multi = p.cols.length > 1
      const busY = bottom + 2 * P
      const colTop = bottom + (multi ? 4 * P : 2 * P)
      const xs0 = colX(left)
      const spines = p.cols.map((col, ci) => stackCol(col, xs0[ci], colTop, ci === 0 ? bottom : busY))
      if (multi) segs.push([spines[0], busY, spines[spines.length - 1], busY])
      famSegs.set(id, segs)
      return
    }
    const childTop = bottom + vg
    const busY = bottom + vg / 2
    let sx = left + snap((w - p.span) / 2)
    const anchors: number[] = []
    const xs1 = colX(sx)
    p.cols.forEach((col, ci) => anchors.push(stackCol(col, xs1[ci], childTop, busY)))
    if (p.cols.length) sx += p.blockW + gx
    const drops: Seg[] = []
    for (const b of p.branch) {
      place(b, sx, childTop)
      const bx = pos.get(b)!.x + cw(b) / 2
      anchors.push(bx)
      drops.push([bx, busY, bx, childTop])
      sx += wOf.get(b)! + gx
    }
    const a0 = Math.min(...anchors), a1 = Math.max(...anchors)
    const x = Math.max(left, Math.min(left + w - myW, snap((a0 + a1) / 2 - myW / 2)))
    const cx = x + myW / 2
    pos.set(id, { x, y: top })
    if (anchors.length === 1 && Math.abs(anchors[0] - cx) < 0.5 && !p.cols.length) {
      segs.push([cx, bottom, cx, childTop])          // one child straight below: a single line
    } else {
      segs.push([cx, bottom, cx, busY])
      segs.push([Math.min(a0, cx), busY, Math.max(a1, cx), busY])
      segs.push(...drops)
    }
    famSegs.set(id, segs)
  }
  const placeAll = () => {
    pos.clear(); stacked.clear(); famSegs.clear(); origin.clear()
    let x = pad
    for (const r of roots) { place(r, x, pad); x += wOf.get(r)! + gx * 2 }
  }
  placeAll()

  // sibling order: the order that makes the links shortest, so lines stay local and do not cross.
  // For every parent (top down, a few rounds): the cost of an order is the sum over the links of the
  // distance between the strips holding their ends (and, for links leaving the parent's subtree, the
  // distance from the strip to where the other end is now). Up to 7 children: every order; more:
  // barycentre order, then swaps and moves while they help. Leaves in a stack follow their partners.
  if (cross.length) orderSiblings()
  function orderSiblings() {
    const partners = new Map<string, string[]>()
    for (const l of cross) {
      if (!partners.has(l.from)) partners.set(l.from, [])
      if (!partners.has(l.to)) partners.set(l.to, [])
      partners.get(l.from)!.push(l.to)
      partners.get(l.to)!.push(l.from)
    }
    const parentOf = new Map<string, string>()
    kids.forEach((ks, p) => ks.forEach((k) => parentOf.set(k, p)))
    // the child of `anc` whose subtree holds `id` (null when id is not below anc)
    const under = (id: string, anc: string): string | null => {
      let c: string | undefined = id
      while (c) { const p = parentOf.get(c); if (p === anc) return c; c = p }
      return null
    }
    const linked = new Set(partners.keys())
    const hasLinks = new Map<string, boolean>()
    const subHas = (id: string): boolean => {
      const h = hasLinks.get(id)
      if (h !== undefined) return h
      const v = linked.has(id) || (kids.get(id) || []).some(subHas)
      hasLinks.set(id, v)
      return v
    }
    for (let round = 0; round < 3; round++) {
      const cxOf = (id: string) => pos.get(id)!.x + cw(id) / 2
      const cyOf = (id: string) => pos.get(id)!.y + S.get(id)!.head / 2
      let changed = false
      // parents top down (by depth)
      const parents = Array.from(kids.keys()).filter((p) => kids.get(p)!.length > 1 && subHas(p))
      parents.sort((a, b) => byId.get(a)!.depth - byId.get(b)!.depth)
      for (const pid of parents) {
        const ks = kids.get(pid)!
        const vertical = vertMode.has(pid)
        const stacked = stackMode.has(pid)
        // stacked leaves: by the barycentre of their partners (vertical position), quiet ones keep their place
        if (stacked && !vertical) {
          const leaves = ks.filter(isLeaf)
          const key = new Map<string, number>()
          leaves.forEach((k, i) => {
            const ps = partners.get(k) || []
            key.set(k, ps.length ? ps.reduce((a, q) => a + cyOf(q), 0) / ps.length : 1e9 + i)
          })
          const sorted = [...leaves].sort((a, b) => key.get(a)! - key.get(b)! || order(a, b))
          const branch = ks.filter((k) => !isLeaf(k))
          const next = [...sorted, ...branch]
          if (next.some((k, i) => k !== ks[i])) { ks.splice(0, ks.length, ...next); changed = true }
          if (branch.length < 2) continue
        }
        const items = stacked && !vertical ? ks.filter((k) => !isLeaf(k)) : ks.slice()
        const tails = items.filter((k) => (KIND_ORDER[byId.get(k)!.kind] ?? 0) >= 2)
        const mov = items.filter((k) => !tails.includes(k))
        if (mov.length < 2) continue
        const n = mov.length
        const idx = new Map(mov.map((k, i) => [k, i]))
        const wrapW = wrapMode.get(pid)
        const subMembers = (k: string) => { const out: string[] = []; const st = [k]; while (st.length) { const c = st.pop()!; out.push(c); for (const x of kids.get(c) || []) st.push(x) } return out }
        const members = mov.map(subMembers)
        // every card's place inside its child's strip (the strip moves as a whole), in 2D
        const ox = mov.map((k) => origin.get(k)!.x), oy = mov.map((k) => origin.get(k)!.y)
        const inner: number[][] = []      // [i, dx in i, dy in i, j, dx in j, dy in j]
        const outer: number[][] = []      // [i, dx, dy, x of the far end, y of the far end]
        mov.forEach((k, i) => {
          for (const m of members[i]) for (const q of partners.get(m) || []) {
            const j = under(q, pid)
            const dx = cxOf(m) - ox[i], dy = cyOf(m) - oy[i]
            if (j !== null && idx.has(j)) { const jj = idx.get(j)!; if (jj > i) inner.push([i, dx, dy, jj, cxOf(q) - ox[jj], cyOf(q) - oy[jj]]) }
            else if (j === null) outer.push([i, dx, dy, cxOf(q), cyOf(q)])
          }
        })
        if (!inner.length && !outer.length) continue
        const bx = Math.min(...ox), by = Math.min(...oy)
        const ww = mov.map((k) => wOf.get(k)!), hh = mov.map((k) => hTree.get(k)!)
        const ax = new Array<number>(n), ay = new Array<number>(n)
        const cost = (perm: number[]) => {
          if (vertical) { let y = by; for (const i of perm) { ax[i] = bx; ay[i] = y; y += hh[i] + vgap } }
          else if (wrapW !== undefined) {
            let x = bx, y = by, rowH = 0, first = true
            for (const i of perm) {
              if (!first && x - bx + ww[i] > wrapW) { x = bx; y += rowH + vg; rowH = 0 }
              ax[i] = x; ay[i] = y; x += ww[i] + gx; rowH = Math.max(rowH, hh[i]); first = false
            }
          } else { let x = bx; for (const i of perm) { ax[i] = x; ay[i] = by; x += ww[i] + gx } }
          let t = 0
          for (const e of inner) t += Math.abs(ax[e[0]] + e[1] - ax[e[3]] - e[4]) + Math.abs(ay[e[0]] + e[2] - ay[e[3]] - e[5])
          for (const e of outer) t += Math.abs(ax[e[0]] + e[1] - e[3]) + Math.abs(ay[e[0]] + e[2] - e[4])
          return t
        }
        const cur = mov.map((_, i) => i)
        let best = cur.slice(), bestC = cost(cur)
        if (n <= 7) {
          const perm = cur.slice()
          const rec = (k: number) => {
            if (k === n) { const c = cost(perm); if (c < bestC - 1e-6) { bestC = c; best = perm.slice() } return }
            for (let i = k; i < n; i++) { [perm[k], perm[i]] = [perm[i], perm[k]]; rec(k + 1); [perm[k], perm[i]] = [perm[i], perm[k]] }
          }
          rec(0)
        } else {
          // barycentre start, then moves while they help
          const bary = (i: number) => { let s2 = 0, w = 0; for (const e of outer) if (e[0] === i) { s2 += vertical ? e[4] : e[3]; w++ } return w ? s2 / w : vertical ? oy[i] : ox[i] }
          const start = cur.slice().sort((a, b) => bary(a) - bary(b))
          const cs = cost(start)
          if (cs < bestC) { best = start; bestC = cs }
          for (let pass = 0; pass < 6; pass++) {
            let improved = false
            for (let a2 = 0; a2 < n; a2++) for (let b2 = 0; b2 < n; b2++) {
              if (a2 === b2) continue
              const t = best.slice()
              const [x] = t.splice(a2, 1)
              t.splice(b2, 0, x)
              const c = cost(t)
              if (c < bestC - 1e-6) { bestC = c; best = t; improved = true }
            }
            if (!improved) break
          }
        }
        if (best.some((v, i) => v !== i)) {
          const ordered = best.map((i) => mov[i])
          const rest = ks.filter((k) => !items.includes(k))
          ks.splice(0, ks.length, ...rest, ...ordered, ...tails)
          changed = true
          measureAll()
          placeAll()
        }
      }
      if (!changed) break
      measureAll()
      placeAll()
    }
  }

  // ---------------------------------------------------------------- boxes and containment paths
  const boxes = new Map<string, Box>()
  let maxX = 0, maxY = 0
  for (const n of g.nodes) {
    const p = pos.get(n.id)
    if (!p) continue
    const s = S.get(n.id)!
    const b: Box = {
      id: n.id, n, x: p.x, y: p.y, w: cw(n.id), h: s.h, headH: s.head, rowsTop: s.head, xTop: s.head + s.rowsH,
      rows: n.rows || [], xrows: n.xrows || [], stacked: stacked.has(n.id),
    }
    boxes.set(n.id, b)
    maxX = Math.max(maxX, b.x + b.w)
    maxY = Math.max(maxY, b.y + b.h)
  }
  const allSegs: Seg[] = []
  famSegs.forEach((segs) => allSegs.push(...segs))
  const width0 = up8(maxX + pad)
  const height0 = up8(maxY + pad)
  const tPlace = performance.now()
  const drawContain = g.links.some((l) => l.kind === 'contain')
  const root = roots[0] ?? null
  // the finished drawing, moved by (ex, ey) when links go round its top or left edge
  const assemble = (ex: number, ey: number, width: number, height: number, routes: Route[], stats: RStats | undefined, routeMs: number): Lay => {
    const bx = new Map<string, Box>()
    boxes.forEach((b, id) => bx.set(id, ex || ey ? { ...b, x: b.x + ex, y: b.y + ey } : b))
    const fams: Fam[] = []
    if (drawContain) famSegs.forEach((segs, pid) => {
      const d = segs.map(([a1, b1, c1, d1]) => (a1 === c1 ? `M${a1 + ex},${b1 + ey}V${d1 + ey}` : `M${a1 + ex},${b1 + ey}H${c1 + ex}`)).join('')
      fams.push({ id: `fam:${pid}`, parent: pid, kids: kids.get(pid) || [], d })
    })
    return { boxes: bx, fams, routes, width, height, root, ms: Math.round(tPlace - t0) + routeMs, routeMs, iters: stats?.iters ?? 0, stats }
  }
  if (!cross.length) return { lay: assemble(0, 0, width0, height0, [], undefined, 0), job: null, finish: () => assemble(0, 0, width0, height0, [], undefined, 0) }
  // containment lines are obstacles for the links even when they are not drawn (the tree keeps its shape).
  // The links may also leave the drawing: they are routed with a margin M all round, and the canvas then
  // grows only as far as they go.
  const M = 20 * P, EDGE = 3 * P
  const job: RouteJob = {
    links: cross,
    boxes: Array.from(boxes, ([id, b]) => [id, { id, x: b.x + M, y: b.y + M, w: b.w, h: b.h, headH: b.headH, stacked: b.stacked }]),
    contain: (drawContain ? allSegs : []).map(([a1, b1, c1, d1]) => [a1 + M, b1 + M, c1 + M, d1 + M] as Seg),
    W: width0 + 2 * M, H: height0 + 2 * M,
    // bigger drawings get more time to take crossings out (the router runs off the main thread in the page)
    budget: Math.min(2400, 600 + 25 * cross.length),
  }
  const byLink = new Map(cross.map((l) => [l.id, l]))
  const finish = (res: RouteResult): Lay => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const r of res.routes) for (const [x, y] of r.pts) { x0 = Math.min(x0, x - M); y0 = Math.min(y0, y - M); x1 = Math.max(x1, x - M); y1 = Math.max(y1, y - M) }
    const ex = Math.max(0, up8(EDGE - x0)), ey = Math.max(0, up8(EDGE - y0))
    const width = up8(Math.max(width0, x1 + EDGE) + ex)
    const height = up8(Math.max(height0, y1 + EDGE) + ey)
    const routes = res.routes.map((r) => {
      const l = byLink.get(r.l.id) || r.l           // the router may have worked on a copy (a worker)
      return { ...toRoute(l, r.pts.map(([x, y]) => [x - M + ex, y - M + ey] as [number, number]), r.routed), twin: twinOf.get(l.id) }
    })
    return assemble(ex, ey, width, height, routes, res.stats, res.stats.ms)
  }
  return { lay: assemble(0, 0, width0, height0, [], undefined, 0), job, finish }
}

/** Everything but the links' routes: the drawing to show at once, the routing job, and how to finish it. */
export type Placed = { lay: Lay; job: RouteJob | null; finish: (res: RouteResult) => Lay }
export type RouteJob = { links: DLink[]; boxes: [string, RBox][]; contain: Seg[]; W: number; H: number; budget: number }
export type RouteResult = { routes: RRoute[]; stats: RStats }
export const runJob = (j: RouteJob): RouteResult => routeAll(j.links, new Map(j.boxes), j.contain, j.W, j.H, j.budget)

/** Placement and routing in one go (tests, and pages without workers). */
export function layout(g: DGraph, view: View): Lay {
  const p = place(g, view)
  return p.job ? p.finish(runJob(p.job)) : p.lay
}

function toRoute(l: DLink, pts: [number, number][], routed: boolean): Route {
  let d = `M${pts[0][0]},${pts[0][1]}`
  let best = -1, mid: [number, number] = pts[0], horiz = true
  for (let k = 1; k < pts.length; k++) {
    const [x0, y0] = pts[k - 1], [x1, y1] = pts[k]
    d += x0 === x1 ? `V${y1}` : `H${x1}`
    const len = Math.abs(x1 - x0) + Math.abs(y1 - y0)
    if (len > best) { best = len; mid = [(x0 + x1) / 2, (y0 + y1) / 2]; horiz = y0 === y1 }
  }
  return { l, d, pts, mid, horiz, routed }
}
