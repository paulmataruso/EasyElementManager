// MO graph layout (pure functions, no React): a top-down tree with straight orthogonal connectors,
// and an orthogonal router for reference / reservedBy links. Every line is made of horizontal and
// vertical segments only, with square corners.
//
// Tree: the root at the top, children below their parent. Each subtree owns a vertical strip
// (Reingold-Tilford style widths, a parent centred over its children), so connectors of different
// families can never cross. Wide fan-outs fold their leaf children (children with nothing below
// them in the current view) into a stack: one or more columns of cards hanging off a spine on their
// left, like a file tree. A parent switches to a stack when it has more than STACK_ROWS leaves, or
// when the tree is wider than the room available (greedy: the switch that narrows the tree most first).
// Expandable / branching children always stay side by side.
//
// Links: routed on a sparse grid of channel lines (just outside every card side, plus every port
// row) with A*: length + bends + crossings with links already routed + crossings with containment
// lines + sharing a channel. Cards are obstacles, so a link never passes behind a card. After the
// first pass every link is ripped up and re-routed against all the others (a few passes); each result
// is drawn and its real crossings counted, and the best one is kept. Runs that would lie on top of
// another run get their own track (a few px aside), and the ports on a card side are re-ordered so
// the lines leaving it do not cross each other.
import { DGraph, DLink, DNode, DRow, XRow } from './MoGraphModel'

export const CW = 208            // card width
export const CW_FOCUS = 280      // the focused MO's card (it lists its link ends)
export const CARD_H = 76
export const DENSE_H = 52
export const ROW_H = 28          // instance row (open multi-instance group)
export const XROW_H = 24         // link-end row ("encapsulation → TnPort=TN_C")
export const SEC_PAD = 4
export const PAD = 32            // canvas margin
const GX = 24, GX_LINKS = 40     // gap between sibling strips (wider when links are drawn: room for channels)
const VG = 48, VG_LINKS = 64     // parent bottom -> children top
const SG = 12                    // gap between stacked cards
const IND = 24                   // stack indent (the spine runs at +SPINE)
const SPINE = 12
const STACK_ROWS = 7             // leaves per stack column before it wraps into another column

export type Seg = [number, number, number, number]
export type Box = {
  id: string; n: DNode; x: number; y: number; w: number; h: number; headH: number
  rowsTop: number; xTop: number; rows: DRow[]; xrows: XRow[]; stacked: boolean
}
export type Fam = { id: string; parent: string; kids: string[]; d: string }
export type Route = { l: DLink; d: string; pts: [number, number][]; mid: [number, number]; horiz: boolean; routed: boolean }
export type Lay = { boxes: Map<string, Box>; fams: Fam[]; routes: Route[]; width: number; height: number; root: string | null; ms: number }

const KIND_ORDER: Record<string, number> = { group: 0, mo: 0, missing: 1, fold: 2, more: 3 }
const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' })

function sizes(n: DNode) {
  const head = n.dense ? DENSE_H : CARD_H
  const rows = n.rows?.length || (n.rowsLoading ? 1 : 0)
  const xr = n.xrows?.length || 0
  const rowsH = rows ? SEC_PAD * 2 + rows * ROW_H : 0
  const xH = xr ? SEC_PAD * 2 + xr * XROW_H : 0
  return { head, rowsH, xH, h: head + rowsH + xH }
}
const colsFor = (n: number) => (n <= STACK_ROWS ? 1 : Math.min(4, Math.ceil(n / STACK_ROWS)))

type Plan = { branch: string[]; cols: string[][]; blockW: number; span: number; stackOnly: boolean }

export function layout(g: DGraph, budgetW: number): Lay {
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
  const cross = g.links.filter((l) => l.kind !== 'contain' && l.from !== l.to && byId.has(l.from) && byId.has(l.to))
  const gx = cross.length ? GX_LINKS : GX
  const vg = cross.length ? VG_LINKS : VG
  const isLeaf = (id: string) => !(kids.get(id)?.length)
  const cw = (id: string) => (byId.get(id)!.role === 'focus' ? CW_FOCUS : CW)

  // ---------------------------------------------------------------- widths
  const stackMode = new Set<string>()
  const plan = new Map<string, Plan>()
  const wOf = new Map<string, number>()
  const measure = (id: string): number => {
    const ks = kids.get(id) || []
    if (!ks.length) { wOf.set(id, cw(id)); return cw(id) }
    const stacked = stackMode.has(id)
    const leaves = stacked ? ks.filter(isLeaf) : []
    const branch = stacked ? ks.filter((k) => !isLeaf(k)) : ks
    const cols: string[][] = []
    let blockW = 0
    if (leaves.length) {
      const c = colsFor(leaves.length)
      const per = Math.ceil(leaves.length / c)
      for (let i = 0; i < c; i++) { const col = leaves.slice(i * per, (i + 1) * per); if (col.length) cols.push(col) }
      blockW = cols.reduce((a, col) => a + IND + Math.max(...col.map(cw)), 0) + (cols.length - 1) * gx
    }
    let span = blockW
    for (const b of branch) { const w = measure(b); span += (span ? gx : 0) + w }
    const w = Math.max(cw(id), span)
    plan.set(id, { branch, cols, blockW, span, stackOnly: leaves.length > 0 && branch.length === 0 })
    wOf.set(id, w)
    return w
  }
  const measureAll = () => { plan.clear(); wOf.clear(); let t = 0; roots.forEach((r, i) => { t += (i ? gx * 2 : 0) + measure(r) }); return t }
  kids.forEach((ks, id) => { if (ks.filter(isLeaf).length > STACK_ROWS) stackMode.add(id) })
  const budget = Math.max(600, budgetW - 2 * PAD)
  let total = measureAll()
  for (let guard = 0; total > budget && guard < 80; guard++) {
    let best: string | null = null, bestW = total
    kids.forEach((ks, id) => {
      if (stackMode.has(id) || ks.filter(isLeaf).length < 2) return
      stackMode.add(id)
      const t = measureAll()
      stackMode.delete(id)
      if (t < bestW - 1) { bestW = t; best = id }
    })
    if (!best) break
    stackMode.add(best)
    total = measureAll()
  }

  // ---------------------------------------------------------------- positions
  const pos = new Map<string, { x: number; y: number }>()
  const stacked = new Set<string>()
  const famSegs = new Map<string, Seg[]>()
  const place = (id: string, left: number, top: number) => {
    const ks = kids.get(id) || []
    const w = wOf.get(id)!
    const h = S.get(id)!.h
    const myW = cw(id)
    if (!ks.length) { pos.set(id, { x: left + (w - myW) / 2, y: top }); return }
    const p = plan.get(id)!
    const bottom = top + h
    const segs: Seg[] = []
    const stackCol = (col: string[], x0: number, colTop: number, spineFrom: number) => {
      const sx = x0 + SPINE
      let yy = colTop, last = colTop
      for (const k of col) {
        pos.set(k, { x: x0 + IND, y: yy })
        stacked.add(k)
        const mid = yy + Math.round(S.get(k)!.head / 2)
        segs.push([sx, mid, x0 + IND, mid])
        last = mid
        yy += S.get(k)!.h + SG
      }
      segs.push([sx, spineFrom, sx, last])
      return sx
    }
    const colX = (x0: number) => { const out: number[] = []; let x = x0; for (const col of p.cols) { out.push(x); x += IND + Math.max(...col.map(cw)) + gx } return out }
    if (p.stackOnly) {
      // a file-tree stack: the spine leaves the parent's bottom edge near its left corner
      pos.set(id, { x: left, y: top })
      const multi = p.cols.length > 1
      const busY = bottom + 12
      const colTop = bottom + (multi ? 24 : 16)
      const xs0 = colX(left)
      const spines = p.cols.map((col, ci) => stackCol(col, xs0[ci], colTop, ci === 0 ? bottom : busY))
      if (multi) segs.push([spines[0], busY, spines[spines.length - 1], busY])
      famSegs.set(id, segs)
      return
    }
    const childTop = bottom + vg
    const busY = bottom + Math.round(vg / 2)
    let sx = left + (w - p.span) / 2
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
    const x = Math.max(left, Math.min(left + w - myW, (a0 + a1) / 2 - myW / 2))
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
    pos.clear(); stacked.clear(); famSegs.clear()
    let x = PAD
    for (const r of roots) { place(r, x, PAD); x += wOf.get(r)! + gx * 2 }
  }
  placeAll()

  // sibling order: pull children towards the cards their links reach (two passes)
  if (cross.length) {
    const partners = new Map<string, string[]>()
    for (const l of cross) {
      if (!partners.has(l.from)) partners.set(l.from, [])
      if (!partners.has(l.to)) partners.set(l.to, [])
      partners.get(l.from)!.push(l.to)
      partners.get(l.to)!.push(l.from)
    }
    for (let it = 0; it < 2; it++) {
      const cxOf = (id: string) => pos.get(id)!.x + cw(id) / 2
      const cyOf = (id: string) => pos.get(id)!.y + S.get(id)!.head / 2
      const memo = new Map<string, { members: Set<string>; sx: number; sy: number; n: number }>()
      const sub = (id: string) => {
        const hit = memo.get(id)
        if (hit) return hit
        const members = new Set<string>([id])
        for (const k of kids.get(id) || []) sub(k).members.forEach((m) => members.add(m))
        let sx = 0, sy = 0, n = 0
        for (const m of members) for (const q of partners.get(m) || []) if (!members.has(q)) { sx += cxOf(q); sy += cyOf(q); n++ }
        const r = { members, sx, sy, n }
        memo.set(id, r)
        return r
      }
      kids.forEach((ks, pid) => {
        if (ks.length < 2) return
        const vertical = stackMode.has(pid)
        const key = new Map<string, number>()
        for (const k of ks) {
          const s = sub(k)
          const tail = (KIND_ORDER[byId.get(k)!.kind] ?? 0) >= 2
          const own = vertical && isLeaf(k) ? cyOf(k) : cxOf(k)
          const bary = vertical && isLeaf(k) ? s.sy / (s.n || 1) : s.sx / (s.n || 1)
          key.set(k, tail ? 1e9 + own : s.n ? 0.7 * bary + 0.3 * own : own)
        }
        ks.sort((a, b) => key.get(a)! - key.get(b)! || order(a, b))
      })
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
      id: n.id, n, x: Math.round(p.x), y: Math.round(p.y), w: cw(n.id), h: s.h, headH: s.head, rowsTop: s.head, xTop: s.head + s.rowsH,
      rows: n.rows || [], xrows: n.xrows || [], stacked: stacked.has(n.id),
    }
    boxes.set(n.id, b)
    maxX = Math.max(maxX, b.x + b.w)
    maxY = Math.max(maxY, b.y + b.h)
  }
  const R = (v: number) => Math.round(v)
  const fams: Fam[] = []
  const allSegs: Seg[] = []
  if (g.links.some((l) => l.kind === 'contain')) {
    famSegs.forEach((segs, pid) => {
      const rs = segs.map(([a, b, c, d]) => [R(a), R(b), R(c), R(d)] as Seg)
      allSegs.push(...rs)
      const d = rs.map(([a, b, c, dd]) => (a === c ? `M${a},${b}V${dd}` : `M${a},${b}H${c}`)).join('')
      fams.push({ id: `fam:${pid}`, parent: pid, kids: kids.get(pid) || [], d })
    })
  }
  const width = Math.ceil(maxX + PAD + (cross.length ? 24 : 0))
  const height = Math.ceil(maxY + PAD + (cross.length ? 24 : 0))
  const routes = cross.length ? routeLinks(cross, boxes, allSegs, width, height) : []
  const root = roots[0] ?? null
  return { boxes, fams, routes, width, height, root, ms: Math.round(performance.now() - t0) }
}

// ---------------------------------------------------------------- router
const INF = 6                 // obstacle margin around cards
const OUT = 14                // first channel line outside a card side
const BEND = 36, XC = 260, CC = 110, SHARE = 60, ON_CONT = 400, FULL = 4000
const PASSES = 4               // rip-up-and-re-route passes (the best drawn result is kept)
const LANES = [0, 9, 18, 27, 36]   // channel lines per card side (px beyond the first one); tracks stay within ±TRACK of a line
const TRACK = 3               // px between parallel tracks in one channel (offsets 0, ±TRACK; lanes are 9 px apart)

function lowerBound(a: number[], v: number) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m } return lo }
function dedupe(v: number[], tol: number) {
  v.sort((a, b) => a - b)
  const out: number[] = []
  for (const x of v) if (!out.length || x - out[out.length - 1] > tol) out.push(x)
  return out
}

type Run = { dir: 0 | 1; at: number; edges: number[]; slot: number; pin: boolean }   // dir 0 = horizontal (at = row y), 1 = vertical (at = column x)

function routeLinks(cross: DLink[], boxes: Map<string, Box>, contain: Seg[], W: number, H: number): Route[] {
  // ---- sides and ports
  type Side = 'L' | 'R'
  const sides = new Map<string, [Side, Side]>()
  const ends = new Map<string, { id: string; start: boolean; other: number; kind: string }[]>()
  const cy = (b: Box) => b.y + b.headH / 2
  for (const l of cross) {
    const A = boxes.get(l.from)!, B = boxes.get(l.to)!
    const s: [Side, Side] = B.x >= A.x + A.w + 8 ? ['R', 'L'] : B.x + B.w <= A.x - 8 ? ['L', 'R'] : ['R', 'R']
    sides.set(l.id, s)
    const k1 = `${A.id}\u0000${s[0]}`, k2 = `${B.id}\u0000${s[1]}`
    if (!ends.has(k1)) ends.set(k1, [])
    if (!ends.has(k2)) ends.set(k2, [])
    ends.get(k1)!.push({ id: l.id, start: true, other: cy(B), kind: l.kind })
    ends.get(k2)!.push({ id: l.id, start: false, other: cy(A), kind: l.kind })
  }
  const portY = new Map<string, number>()      // `${linkId}|s` / `${linkId}|e`
  ends.forEach((es, key) => {
    const [id, side] = key.split('\u0000') as [string, Side]
    const b = boxes.get(id)!
    es.sort((p, q) => p.other - q.other || (p.kind === q.kind ? 0 : p.kind === 'ref' ? -1 : 1))
    const top = b.y + 12, bot = b.y + b.headH - 12, mid = b.y + Math.round(b.headH / 2)
    const avoidMid = side === 'L' && b.stacked           // the stack tick enters there
    const n = es.length
    es.forEach((e, i) => {
      let y = n === 1 && !avoidMid ? mid : top + ((i + 0.5) / n) * (bot - top)
      if (avoidMid && Math.abs(y - mid) < 8) y = y < mid ? mid - 8 : mid + 8
      portY.set(`${e.id}|${e.start ? 's' : 'e'}`, Math.round(y))
    })
  })
  // a lone link between facing sides whose header bands overlap: one straight line
  for (const l of cross) {
    const [sa, sb] = sides.get(l.id)!
    if (sa === sb) continue
    const A = boxes.get(l.from)!, B = boxes.get(l.to)!
    if ((ends.get(`${A.id}\u0000${sa}`) || []).length !== 1 || (ends.get(`${B.id}\u0000${sb}`) || []).length !== 1) continue
    const lo = Math.max(A.y, B.y) + 12, hi = Math.min(A.y + A.headH, B.y + B.headH) - 12
    if (hi >= lo) { const y = Math.round((lo + hi) / 2); portY.set(`${l.id}|s`, y); portY.set(`${l.id}|e`, y) }
  }
  // more links between two facing cards: move an end to the other end's row when its side has room there
  const usedY = new Map<string, number[]>()
  ends.forEach((es, key) => usedY.set(key, es.map((e) => portY.get(`${e.id}|${e.start ? 's' : 'e'}`)!)))
  for (const l of cross) {
    const [sa, sb] = sides.get(l.id)!
    if (sa === sb) continue
    const A = boxes.get(l.from)!, B = boxes.get(l.to)!
    const kA = `${A.id}\u0000${sa}`, kB = `${B.id}\u0000${sb}`
    const ya = portY.get(`${l.id}|s`)!, yb = portY.get(`${l.id}|e`)!
    if (ya === yb) continue
    const can = (key: string, b: Box, own: number, to: number) =>
      to >= b.y + 12 && to <= b.y + b.headH - 12 && usedY.get(key)!.every((y) => y === own || Math.abs(y - to) >= 6)
    const move = (key: string, own: number, to: number, end: 's' | 'e') => {
      const arr = usedY.get(key)!
      arr[arr.indexOf(own)] = to
      portY.set(`${l.id}|${end}`, to)
    }
    const nA = usedY.get(kA)!.length, nB = usedY.get(kB)!.length
    if (nA <= nB && can(kA, A, ya, yb)) move(kA, ya, yb, 's')
    else if (can(kB, B, yb, ya)) move(kB, yb, ya, 'e')
    else if (can(kA, A, ya, yb)) move(kA, ya, yb, 's')
  }

  // ---- channel grid
  const xr: number[] = [PAD / 2, W - PAD / 2], yr: number[] = [PAD / 2, H - PAD / 2]
  // several channel lines beside every card side (blocked where another card sits), so routes can
  // nest instead of sharing one line; a stacked card's left channels run outside its spine
  for (const b of boxes.values()) {
    const l0 = b.stacked ? b.x - IND + SPINE - 8 : b.x - OUT
    for (const d of LANES) { xr.push(l0 - d, b.x + b.w + OUT + d) }
    for (const d of LANES) { yr.push(b.y - 12 - d, b.y + b.h + 12 + d) }
  }
  portY.forEach((y) => yr.push(y))
  const xs = dedupe(xr, 2), ys = dedupe(yr, 1)
  const NX = xs.length, NY = ys.length, N = NX * NY
  const snapY = (y: number) => { const i = lowerBound(ys, y); return i >= NY ? NY - 1 : i > 0 && y - ys[i - 1] < ys[i] - y ? i - 1 : i }
  const nodeBlk = new Uint8Array(N), hBlk = new Uint8Array(N), vBlk = new Uint8Array(N)
  for (const b of boxes.values()) {
    const l = b.x - INF, r = b.x + b.w + INF, t = b.y - INF, bt = b.y + b.h + INF
    const i0 = lowerBound(xs, l), i1 = lowerBound(xs, r)            // xs[i0..i1-1] in [l, r)
    const j0 = lowerBound(ys, t), j1 = lowerBound(ys, bt)
    for (let i = i0; i < i1; i++) for (let j = j0; j < j1; j++) nodeBlk[i * NY + j] = 1
    // horizontal edges inside the vertical band that overlap [l, r]
    for (let j = j0; j < j1; j++) for (let i = Math.max(0, i0 - 1); i < Math.min(NX - 1, i1); i++) if (xs[i] < r && xs[i + 1] > l) hBlk[i * NY + j] = 1
    for (let i = i0; i < i1; i++) for (let j = Math.max(0, j0 - 1); j < Math.min(NY - 1, j1); j++) if (ys[j] < bt && ys[j + 1] > t) vBlk[i * NY + j] = 1
  }
  // containment lines crossed by each grid edge
  const hCont = new Uint8Array(N), vCont = new Uint8Array(N)
  const onCont = new Uint8Array(N * 2)        // grid edges lying on a containment line (would overlap it)
  for (const [x1, y1, x2, y2] of contain) {
    if (x1 === x2) {
      for (let i = lowerBound(xs, x1 - 6); i < NX && xs[i] <= x1 + 6; i++) {
        const a = Math.min(y1, y2), c = Math.max(y1, y2)
        for (let j = Math.max(0, lowerBound(ys, a) - 1); j < NY - 1 && ys[j] < c; j++) if (ys[j + 1] > a) onCont[(i * NY + j) * 2 + 1] = 1
      }
    } else {
      for (let j = lowerBound(ys, y1 - 6); j < NY && ys[j] <= y1 + 6; j++) {
        const a = Math.min(x1, x2), c = Math.max(x1, x2)
        for (let i = Math.max(0, lowerBound(xs, a) - 1); i < NX - 1 && xs[i] < c; i++) if (xs[i + 1] > a) onCont[(i * NY + j) * 2] = 1
      }
    }
  }
  for (const [x1, y1, x2, y2] of contain) {
    if (x1 === x2) {
      const i = lowerBound(xs, x1) - 1
      if (i < 0 || i >= NX - 1 || xs[i] === x1) continue
      const a = Math.min(y1, y2), c = Math.max(y1, y2)
      for (let j = lowerBound(ys, a + 0.01); j < NY && ys[j] < c; j++) hCont[i * NY + j]++
    } else {
      const j = lowerBound(ys, y1) - 1
      if (j < 0 || j >= NY - 1 || ys[j] === y1) continue
      const a = Math.min(x1, x2), c = Math.max(x1, x2)
      for (let i = lowerBound(xs, a + 0.01); i < NX && xs[i] < c; i++) vCont[i * NY + j]++
    }
  }
  const hThru = new Uint8Array(N), vThru = new Uint8Array(N), hUsed = new Uint8Array(N), vUsed = new Uint8Array(N)

  // ---- A* over (node, direction)
  const gS = new Float64Array(N * 2), seen = new Int32Array(N * 2), done = new Int32Array(N * 2), prev = new Int32Array(N * 2)
  let gen = 0
  const heapF: number[] = [], heapS: number[] = []
  const push = (f: number, s: number) => {
    heapF.push(f); heapS.push(s)
    let i = heapF.length - 1
    while (i > 0) { const p = (i - 1) >> 1; if (heapF[p] <= heapF[i]) break; [heapF[p], heapF[i]] = [heapF[i], heapF[p]]; [heapS[p], heapS[i]] = [heapS[i], heapS[p]]; i = p }
  }
  const pop = () => {
    const s = heapS[0]
    const lf = heapF.pop()!, ls = heapS.pop()!
    if (heapF.length) {
      heapF[0] = lf; heapS[0] = ls
      let i = 0
      for (;;) {
        const a = 2 * i + 1, b = a + 1
        let m = i
        if (a < heapF.length && heapF[a] < heapF[m]) m = a
        if (b < heapF.length && heapF[b] < heapF[m]) m = b
        if (m === i) break
        ;[heapF[m], heapF[i]] = [heapF[i], heapF[m]]; [heapS[m], heapS[i]] = [heapS[i], heapS[m]]; i = m
      }
    }
    return s
  }
  const search = (si: number, sj: number, ti: number, tj: number, g0: number): number[] | null => {
    gen++
    heapF.length = 0; heapS.length = 0
    const s0 = (si * NY + sj) * 2       // leave the card horizontally
    gS[s0] = g0; seen[s0] = gen; prev[s0] = -1
    push(g0 + Math.abs(xs[ti] - xs[si]) + Math.abs(ys[tj] - ys[sj]), s0)
    const goal = ti * NY + tj
    let expansions = 0
    while (heapF.length) {
      const s = pop()
      if (done[s] === gen) continue
      done[s] = gen
      const node = s >> 1, dir = s & 1
      if (node === goal) {
        if (dir === 0) return trace(s)
        // must enter the target card horizontally: one more bend
        const sh = node * 2
        const cost = gS[s] + BEND
        if (seen[sh] !== gen || cost < gS[sh]) { gS[sh] = cost; seen[sh] = gen; prev[sh] = s; push(cost, sh) }
        continue
      }
      if (++expansions > 120000) return null
      const i = (node / NY) | 0, j = node - i * NY
      const g = gS[s]
      // 4 neighbours
      for (let k = 0; k < 4; k++) {
        let ni = i, nj = j, nd: 0 | 1, edge: number
        if (k === 0) { if (i + 1 >= NX) continue; ni = i + 1; nd = 0; edge = i * NY + j; if (hBlk[edge]) continue }
        else if (k === 1) { if (i - 1 < 0) continue; ni = i - 1; nd = 0; edge = ni * NY + j; if (hBlk[edge]) continue }
        else if (k === 2) { if (j + 1 >= NY) continue; nj = j + 1; nd = 1; edge = i * NY + j; if (vBlk[edge]) continue }
        else { if (j - 1 < 0) continue; nj = j - 1; nd = 1; edge = i * NY + nj; if (vBlk[edge]) continue }
        const nn = ni * NY + nj
        if (nodeBlk[nn] && nn !== goal) continue
        const len = nd === 0 ? Math.abs(xs[ni] - xs[i]) : Math.abs(ys[nj] - ys[j])
        let c = g + len + (nd !== dir ? BEND : 0)
        const used = nd === 0 ? hUsed[edge] : vUsed[edge]
        c += nd === 0 ? CC * hCont[edge] + XC * vThru[nn] : CC * vCont[edge] + XC * hThru[nn]
        if (used) c += used >= 3 ? FULL : SHARE * used        // a channel edge holds 3 tracks; never stack lines on top of each other
        if (onCont[edge * 2 + nd]) c += ON_CONT
        const ns = nn * 2 + nd
        if (done[ns] === gen) continue
        if (seen[ns] !== gen || c < gS[ns]) {
          gS[ns] = c; seen[ns] = gen; prev[ns] = s
          push(c + Math.abs(xs[ti] - xs[ni]) + Math.abs(ys[tj] - ys[nj]), ns)
        }
      }
    }
    return null
  }
  const trace = (s: number) => { const out: number[] = []; let c = s; while (c >= 0) { out.push(c >> 1); c = prev[c] } return out.reverse() }

  // ---- route, shortest first
  type Done = { l: DLink; a: [number, number]; b: [number, number]; runs: Run[] | null; sa: Side; sb: Side }
  const work: Done[] = cross.map((l) => {
    const A = boxes.get(l.from)!, B = boxes.get(l.to)!
    const [sa, sb] = sides.get(l.id)!
    const a: [number, number] = [sa === 'R' ? A.x + A.w : A.x, portY.get(`${l.id}|s`)!]
    const b: [number, number] = [sb === 'R' ? B.x + B.w : B.x, portY.get(`${l.id}|e`)!]
    return { l, a, b, runs: null, sa, sb }
  })
  work.sort((p, q) => (Math.abs(p.a[0] - p.b[0]) + Math.abs(p.a[1] - p.b[1])) - (Math.abs(q.a[0] - q.b[0]) + Math.abs(q.a[1] - q.b[1])))
  // the first channel line outside the card on that side (a stacked card's left line sits beyond its spine)
  const colNear = (x: number, side: Side) => {
    if (side === 'R') return Math.min(NX - 1, lowerBound(xs, x + OUT - 0.5))
    return Math.max(0, lowerBound(xs, x - OUT + 0.5) - 1)
  }
  // route every link, then rip up and re-route each one against all the others (a later link's
  // crossings are only known once it is routed)
  const paths = new Map<Done, number[] | null>()
  const snapA = new Map<Done, [number, number]>()
  const mark = (path: number[], k: 1 | -1) => {
    for (let i = 1; i < path.length - 1; i++) {
      const p = path[i - 1], q = path[i], r = path[i + 1]
      const hor = (x: number, y: number) => ((x / NY) | 0) !== ((y / NY) | 0)
      if (hor(p, q) && hor(q, r)) hThru[q] += k
      else if (!hor(p, q) && !hor(q, r)) vThru[q] += k
    }
    for (let i = 1; i < path.length; i++) {
      const p = path[i - 1], q = path[i]
      const pi = (p / NY) | 0, pj = p - pi * NY, qi = (q / NY) | 0, qj = q - qi * NY
      if (pi !== qi) hUsed[Math.min(pi, qi) * NY + pj] += k
      else vUsed[pi * NY + Math.min(pj, qj)] += k
    }
  }
  const routeOne = (w: Done) => {
    const s0 = snapA.get(w)
    if (s0) { w.a[1] = s0[0]; w.b[1] = s0[1] }          // a build may have moved the ports: start from the snapped rows
    const si = colNear(w.a[0], w.sa), ti = colNear(w.b[0], w.sb)
    const sj = snapY(w.a[1]), tj = snapY(w.b[1])
    w.a[1] = ys[sj]; w.b[1] = ys[tj]
    const path = nodeBlk[si * NY + sj] ? null : search(si, sj, ti, tj, Math.abs(xs[si] - w.a[0]))
    paths.set(w, path)
    if (path) mark(path, 1)
  }
  // one pass's paths -> drawn routes (runs, tracks, port order, geometry)
  const build = (): Route[] => {
    for (const w of work) { const s0 = snapA.get(w); if (s0) { w.a[1] = s0[0]; w.b[1] = s0[1] } w.runs = null }
    for (const w of work) {
      const path = paths.get(w)
      if (!path) continue
      // grid path -> runs (maximal straight pieces)
      const runs: Run[] = []
      for (let k = 1; k < path.length; k++) {
        const p = path[k - 1], q = path[k]
        const pi = (p / NY) | 0, pj = p - pi * NY, qi = (q / NY) | 0, qj = q - qi * NY
        const dir: 0 | 1 = pj === qj ? 0 : 1
        const edge = dir === 0 ? Math.min(pi, qi) * NY + pj : pi * NY + Math.min(pj, qj)
        const at = dir === 0 ? ys[pj] : xs[pi]
        const last = runs[runs.length - 1]
        if (last && last.dir === dir && last.at === at) last.edges.push(edge)
        else runs.push({ dir, at, edges: [edge], slot: 0, pin: false })
      }
      // the stubs to and from the ports are horizontal and pinned to the port rows
      const first: Run = { dir: 0, at: w.a[1], edges: [], slot: 0, pin: true }
      const lastR: Run = { dir: 0, at: w.b[1], edges: [], slot: 0, pin: true }
      if (runs.length && runs[0].dir === 0 && runs[0].at === first.at) runs[0].pin = true; else runs.unshift(first)
      if (runs[runs.length - 1].dir === 0 && runs[runs.length - 1].at === lastR.at) runs[runs.length - 1].pin = true; else runs.push(lastR)
      w.runs = runs
    }
    const OFF = [0, TRACK, -TRACK]
    const atOf = (r: Run) => r.at + (r.pin ? 0 : OFF[r.slot] ?? 0)
    // ---- port order: on each card side, the ends whose line turns into a channel right away are
    // re-ordered so their stubs and first verticals never cross each other: lines heading up take the
    // top rows (the nearest channel topmost), lines heading down the bottom rows (the farthest topmost)
    // (run once on the channel lines, and again once the tracks are known)
    type PEnd = { w: Done; start: boolean; dir: number; dist: number }
    const reorder = () => {
      const sideEnds = new Map<string, PEnd[]>()
      for (const w of work) {
        const R = w.runs
        if (!R || R.length < 3) continue
        const n = R.length
        for (const start of [true, false]) {
          const v = start ? R[1] : R[n - 2], nxt = start ? R[2] : R[n - 3]
          if (v.dir !== 1) continue                                     // straight on
          const y = start ? w.a[1] : w.b[1]
          const ex = start ? w.a[0] : w.b[0]
          const box = start ? w.l.from : w.l.to, side = start ? w.sa : w.sb
          const key = `${box}\u0000${side}`
          if (!sideEnds.has(key)) sideEnds.set(key, [])
          const dist = Math.abs(atOf(v) - ex)
          if (dist > OUT + LANES[LANES.length - 1] + 2 * TRACK + 1) continue   // the stub runs past the card's own channels: keep its row
          sideEnds.get(key)!.push({ w, start, dir: Math.sign(atOf(nxt) - y), dist })
        }
      }
      sideEnds.forEach((es) => {
        if (es.length < 2) return
        const pool = es.map((e) => (e.start ? e.w.a[1] : e.w.b[1])).sort((a, b) => a - b)
        const ups = es.filter((e) => e.dir < 0).sort((a, b) => a.dist - b.dist)
        const downs = es.filter((e) => e.dir >= 0).sort((a, b) => b.dist - a.dist)
        ;[...ups, ...downs].forEach((e, i) => {
          const y = pool[i]
          const R = e.w.runs!
          if (e.start) { e.w.a[1] = y; R[0].at = y } else { e.w.b[1] = y; R[R.length - 1].at = y }
        })
      })
    }
    reorder()

    // ---- tracks: a run sits on its channel line or one track to either side, wherever no other
    // run already lies along the same coordinate (neighbouring lines are only a few px apart)
    const span = (r: Run): [number, number] => {
      let lo = Infinity, hi = -Infinity
      for (const e of r.edges) {
        const i = (e / NY) | 0, j = e - i * NY
        if (r.dir === 0) { lo = Math.min(lo, xs[i]); hi = Math.max(hi, xs[i + 1]) } else { lo = Math.min(lo, ys[j]); hi = Math.max(hi, ys[j + 1]) }
      }
      return [lo, hi]
    }
    const taken: [number, number, number][][] = [[], []]           // per direction: [coordinate, from, to]
    const clash = (dir: 0 | 1, c: number, lo: number, hi: number) => {
      let n = 0
      for (const [f, a, b] of taken[dir]) if (Math.abs(f - c) < 2.5 && Math.min(b, hi) - Math.max(a, lo) > 0.5) n++
      return n
    }
    // the runs pinned to a port row keep their row; book them first, then give the others free tracks
    for (const w of work) for (const r of w.runs || []) if (r.pin && r.edges.length) { r.slot = 0; const [lo, hi] = span(r); taken[r.dir].push([r.at, lo, hi]) }
    for (const w of work) {
      const R = w.runs
      if (!R || R.length < 2) continue
      const s0 = R[0], s1 = R[R.length - 1]
      if (!s0.edges.length) { const x = R[1].at; taken[0].push([s0.at, Math.min(w.a[0], x) - TRACK, Math.max(w.a[0], x) + TRACK]) }
      if (!s1.edges.length) { const x = R[R.length - 2].at; taken[0].push([s1.at, Math.min(w.b[0], x) - TRACK, Math.max(w.b[0], x) + TRACK]) }
    }
    for (const w of work) {
      for (const r of w.runs || []) {
        if (r.pin || !r.edges.length) continue
        const [lo, hi] = span(r)
        let bestS = 0, bestN = Infinity
        for (let k = 0; k < OFF.length && bestN > 0; k++) { const n = clash(r.dir, r.at + OFF[k], lo, hi); if (n < bestN) { bestN = n; bestS = k } }
        r.slot = bestS
        taken[r.dir].push([r.at + OFF[bestS], lo, hi])
      }
    }
    reorder()
    // ---- geometry
    const out: Route[] = []
    for (const w of work) {
      let pts: [number, number][]
      if (w.runs) {
        const at = atOf
        pts = [[w.a[0], w.a[1]]]
        for (let k = 1; k < w.runs.length; k++) {
          const p = w.runs[k - 1], q = w.runs[k]
          if (p.dir === q.dir) continue
          pts.push(p.dir === 0 ? [at(q), at(p)] : [at(p), at(q)])
        }
        pts.push([w.b[0], w.b[1]])
      } else {
        // no free path: a plain three-piece elbow (still horizontal and vertical only)
        const xm = w.sa === w.sb ? Math.max(w.a[0], w.b[0]) + OUT : Math.round((w.a[0] + w.b[0]) / 2)
        pts = [[w.a[0], w.a[1]], [xm, w.a[1]], [xm, w.b[1]], [w.b[0], w.b[1]]]
      }
      pts = pts.map(([x, y]) => [Math.round(x), Math.round(y)] as [number, number])
      // safety net: never a slanted piece (a corner goes in where both coordinates change)
      for (let k = 1; k < pts.length; k++) if (pts[k][0] !== pts[k - 1][0] && pts[k][1] !== pts[k - 1][1]) pts.splice(k, 0, [pts[k - 1][0], pts[k][1]])
      // drop zero-length and collinear points
      const clean: [number, number][] = []
      for (const p of pts) {
        const n = clean.length
        if (n && clean[n - 1][0] === p[0] && clean[n - 1][1] === p[1]) continue
        if (n >= 2) {
          const a = clean[n - 2], b = clean[n - 1]
          if ((a[0] === b[0] && b[0] === p[0]) || (a[1] === b[1] && b[1] === p[1])) { clean[n - 1] = p; continue }
        }
        clean.push(p)
      }
      let d = `M${clean[0][0]},${clean[0][1]}`
      let best = -1, mid: [number, number] = clean[0], horiz = true
      for (let k = 1; k < clean.length; k++) {
        const [x0, y0] = clean[k - 1], [x1, y1] = clean[k]
        d += x0 === x1 ? `V${y1}` : `H${x1}`
        const len = Math.abs(x1 - x0) + Math.abs(y1 - y0)
        if (len > best) { best = len; mid = [(x0 + x1) / 2, (y0 + y1) / 2]; horiz = y0 === y1 }
      }
      out.push({ l: w.l, d, pts: clean, mid, horiz, routed: !!w.runs })
    }
    return out
  }
  for (const w of work) routeOne(w)
  for (const w of work) snapA.set(w, [w.a[1], w.b[1]])
  // drawn crossings of a result (with each other and with containment): the cost model above only
  // sees crossings at grid nodes, so every pass is measured and the best one kept
  const contH = contain.filter((c) => c[1] === c[3]), contV = contain.filter((c) => c[0] === c[2])
  const crossings = (rs: Route[]) => {
    const H: [number, number, number, number][] = [], V: [number, number, number, number][] = []   // [fixed, a, b, owner]
    rs.forEach((r, o) => { for (let k = 1; k < r.pts.length; k++) { const [x0, y0] = r.pts[k - 1], [x1, y1] = r.pts[k]; if (y0 === y1) H.push([y0, Math.min(x0, x1), Math.max(x0, x1), o]); else V.push([x0, Math.min(y0, y1), Math.max(y0, y1), o]) } })
    for (const c of contH) H.push([c[1], Math.min(c[0], c[2]), Math.max(c[0], c[2]), -1])
    for (const c of contV) V.push([c[0], Math.min(c[1], c[3]), Math.max(c[1], c[3]), -1])
    let n = 0
    for (const h of H) for (const v of V) {
      if (h[3] === v[3] || (h[3] < 0 && v[3] < 0)) continue
      if (v[0] > h[1] + 0.5 && v[0] < h[2] - 0.5 && h[0] > v[1] + 0.5 && h[0] < v[2] - 0.5) n++
    }
    return n
  }
  let best = build(), bestN = crossings(best)
  for (let pass = 0; pass < PASSES && work.length > 1 && bestN > 0; pass++) {
    for (const w of work) {
      const old = paths.get(w)
      if (!old) continue
      mark(old, -1)
      routeOne(w)
    }
    const rs = build(), n = crossings(rs)
    if (n < bestN) { best = rs; bestN = n }
  }
  return best
}
