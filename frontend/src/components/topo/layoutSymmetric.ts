// Symmetric layout: the Baseband card is the centrepiece, at the horizontal centre of the canvas. The lanes to its
// left (Core & peers, Transport) and right (Radio, Cells) are balanced on one horizontal midline through the
// Baseband's centre: every lane is a stack of equal-width cards with one uniform gap, centred on that line. On the
// radio side each chain (radio unit -> sector -> cells) is a band, so the chain reads straight across, and the bands
// together are centred on the same midline. Links adapt to the cards, never the other way round: they leave and
// enter at row centres, bend in the gutters on tracks of their own, and a link that skips a lane runs through a
// reserved corridor between (or around) that lane's cards.
// Narrow screens get a stacked arrangement: lanes become sections one under the other, cards one column wide, and
// links run in channels on both sides of the column (each gutter alternates sides, so lines nest instead of cross).
import type { GNode, Graph, View, VLink } from './model'
import { uniq } from './model'
import { headNeed, HEAD, SIDE, PAD_Y, CARD_H, CARD_H_DENSE, PORTS_H, ROW_H, ROWS_PAD, DENSE_AT, extraH } from './geom'
import type { Box, Seg, Lay } from './geom'

const GAP = 20            // the one gap between cards in a lane
const CM = 10             // corridor: distance from a card edge to a line passing between / around cards
const CP = 8              // corridor pitch: lines side by side in one corridor
const STUB = 14           // shortest horizontal run out of a port before the first bend
const TRACK = 8           // closest two vertical tracks in a gutter may be
const TRACK_MAX = 14      // tracks spread at most this far apart
const PORT_PITCH = 8      // links sharing a row get ports this far apart
const GUT_MIN = 52, GUT_TIGHT = 34, GUT_MAX = 132, COL_GROW = 32
const STACK_AT = 0.62     // the wide layout scaled below this gives way to the stacked arrangement

// where a link meets a card: the row's centre, else the middle of the header (cards without rows: the card's
// middle). One rule for every card, so a 1:1 chain of cards lines up top to top when its links run straight.
const anchorOf = (b: Box, key: string) => {
  if (b.dummy) return 0
  const r = b.rows.find((x) => x.n.id === key)
  return r ? r.y + r.h / 2 : b.headH / 2
}
// keyed items take the keyed slots in key order; items without a key stay where they are
const permuteKeyed = (xs: string[], key: (x: string) => number | undefined) => {
  const slots: number[] = [], keyed: { x: string; k: number; i: number }[] = []
  xs.forEach((x, i) => { const k = key(x); if (k !== undefined) { slots.push(i); keyed.push({ x, k, i }) } })
  keyed.sort((p, q) => p.k - q.k || p.i - q.i)
  const out = [...xs]
  slots.forEach((s, j) => { out[s] = keyed[j].x })
  return out
}

type ASeg = { from: string; to: string; fa: string; ta: string; link: string; fOff: number; tOff: number }
type Pt = [number, number]
type Prep = {
  R: number; present: number[]; boxes: Map<string, Box>; ranks: string[][]; asegs: ASeg[]; chains: Map<string, string[]>
  natW: Map<string, (k: number) => number>; rowOrder: Map<string, string[]>
}

// ------------------------------------------------------------------ shared: ranks, boxes, dummies, ordering
function prepare(v: View): Prep {
  const layerOf = (id: string) => v.byId.get(v.unit(id))?.layer ?? 0
  // ranks: layer offset + longest path among in-layer links (radio unit -> sector in Expanded)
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
  const natW = new Map<string, (k: number) => number>()
  const boxes = new Map<string, Box>()
  const ranks: string[][] = Array.from({ length: R }, () => [])
  const perRank = new Map<number, number>()
  for (const c of v.cards) perRank.set(rankOf(c), (perRank.get(rankOf(c)) || 0) + 1)
  for (const c of v.cards) {
    const r = rankOf(c)
    const rows = v.rows.get(c.id) || []
    const ports = c.kind === 'baseband' ? (v.allRows.get(c.id) || []).filter((x) => ['tnport', 'riport', 'syncport'].includes(x.kind)) : undefined
    const dense = !rows.length && (perRank.get(r) || 0) > DENSE_AT
    const headH = (dense ? CARD_H_DENSE : CARD_H) + (ports?.length ? PORTS_H : 0) + extraH(c, dense)
    let y = headH + (rows.length ? ROWS_PAD - 2 : 0)
    const rb = rows.map((n) => { const o = { n, y, h: ROW_H }; y += ROW_H; return o })
    const h = rows.length ? y + ROWS_PAD : headH
    boxes.set(c.id, { id: c.id, node: c, rows: rb, rank: r, layer: c.layer, w: 0, h, x: 0, y: 0, dense, ports, headH })
    ranks[r].push(c.id)
    const need = c.layer === 4 && !rows.length ? Math.min(248, Math.ceil(headNeed(c))) : 0
    natW.set(c.id, (k) => Math.max(Math.round(k * (c.kind === 'baseband' ? 236 : rows.length ? 212 : 186)), need))
  }
  // segments between neighbouring columns; a link that skips columns gets a dummy (a corridor) in each one
  const asegs: ASeg[] = []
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
      boxes.set(id, { id, rows: [], rank: r, layer: -1, w: 0, h: 0, x: 0, y: 0, dummy: true, headH: 0 })
      ranks[r].push(id)
      chain.push(id)
    }
    chain.push(b)
    chains.set(l.id, chain)
    for (let i = 0; i < chain.length - 1; i++) {
      asegs.push({ from: chain[i], to: chain[i + 1], fa: i === 0 ? anchorKey(a, fromId) : chain[i], ta: i === chain.length - 2 ? anchorKey(b, toId) : chain[i + 1], link: l.id, fOff: 0, tOff: 0 })
    }
  }
  const rowOrder = orderAll(R, boxes, ranks, asegs)
  for (const [id, ro] of rowOrder) {
    const b = boxes.get(id)!
    const byId = new Map(b.rows.map((x) => [x.n.id, x]))
    let y = b.headH + ROWS_PAD - 2
    b.rows = ro.map((rid) => { const o = { ...byId.get(rid)!, y }; y += o.h; return o })
  }
  return { R, present, boxes, ranks, asegs, chains, natW, rowOrder }
}

// Crossing minimisation over card order in every column and row order inside every card (the Classic engine:
// barycentre sweeps, single moves, move + repair, seeded restarts, then a tidy pass back towards the natural order).
// Links between two columns cross exactly when their end orders disagree; the placement below keeps every order.
function orderAll(R: number, boxes: Map<string, Box>, ranks: string[][], asegs: ASeg[]): Map<string, string[]> {
  const B = (id: string) => boxes.get(id)!
  const rowOrder = new Map<string, string[]>()
  for (const id of boxes.keys()) { const b = B(id); if (b.rows.length) rowOrder.set(id, b.rows.map((x) => x.n.id)) }
  const gapS: { fa: string; ta: string }[][] = Array.from({ length: R }, () => [])
  for (const s of asegs) gapS[B(s.from).rank].push(s)
  const linked = new Set(asegs.flatMap((s) => [s.fa, s.ta]))
  const semRow = new Map<string, number>(), semCard = new Map<string, number>()
  rowOrder.forEach((ro) => ro.forEach((x, i) => semRow.set(x, i)))
  ranks.forEach((rk) => rk.forEach((x, i) => { if (!B(x).dummy) semCard.set(x, i) }))
  const pos = new Map<string, number>()
  const posRank = (r: number) => {
    let i = 0
    for (const id of ranks[r]) { pos.set(id, i++); for (const x of rowOrder.get(id) || []) pos.set(x, i++) }
  }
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
      for (let i = z + 1; i > 0; i -= i & -i) le += bit[i]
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
  // a corridor between two cards of a lane costs a little (it widens that lane's gap); around the stack is free
  const interior = (r: number) => {
    let c = 0, seenReal = false, pend = 0
    for (const id of ranks[r]) { if (B(id).dummy) { if (seenReal) pend++ } else { c += pend; pend = 0; seenReal = true } }
    return c
  }
  const invRank = (r: number) => inv(ranks[r], semCard) + ranks[r].reduce((a, id) => a + inv(rowOrder.get(id) || [], semRow), 0) + 2 * interior(r)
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
  const crossWith = (X: { fa: string; ta: string }[], S: { fa: string; ta: string }[]) => {
    if (!X.length || S.length < 2) return 0
    const mine = new Set(X)
    let c = 0
    for (const a of X) {
      const a1 = pos.get(a.fa)!, a2 = pos.get(a.ta)!
      for (const t of S) if (!mine.has(t) && (a1 - pos.get(t.fa)!) * (a2 - pos.get(t.ta)!) < 0) c++
    }
    return c
  }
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
              c: crossWith(Xl, r > 0 ? gapS[r - 1] : []) + crossWith(Xr, r < R - 1 ? gapS[r] : []),
              s: m.card ? inv(rowOrder.get(m.card)!, semRow) : inv(ranks[r], semCard) + 2 * interior(r),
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
  restore(bestSt)
  local(true)
  consider()
  restore(bestSt)
  return rowOrder
}

// ------------------------------------------------------------------ shared: paths
const toD = (pts: Pt[]) => {
  let d = `M${pts[0][0]},${pts[0][1]}`
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x, y] = pts[i]
    if (x === x0 && y === y0) continue
    d += y === y0 ? ` H${x}` : ` V${y}`
  }
  return d
}
// drop repeated points and merge collinear runs, so every piece is one H or V move
const clean = (pts: Pt[]) => {
  const out: Pt[] = []
  for (const p of pts) {
    const q = out[out.length - 1]
    if (q && q[0] === p[0] && q[1] === p[1]) continue
    const o = out[out.length - 2]
    if (o && q && ((o[0] === q[0] && q[0] === p[0]) || (o[1] === q[1] && q[1] === p[1]))) out[out.length - 1] = p
    else out.push(p)
  }
  return out
}
// link crossings drawn on screen: an H piece of one link through the inside of a V piece of another
function countCrossings(all: Pt[][]): number {
  type HS = { y: number; x1: number; x2: number; i: number }
  type VS = { x: number; y1: number; y2: number; i: number }
  const H: HS[] = [], V: VS[] = []
  all.forEach((pts, i) => {
    for (let j = 1; j < pts.length; j++) {
      const [ax, ay] = pts[j - 1], [bx, by] = pts[j]
      if (ay === by && ax !== bx) H.push({ y: ay, x1: Math.min(ax, bx), x2: Math.max(ax, bx), i })
      else if (ax === bx && ay !== by) V.push({ x: ax, y1: Math.min(ay, by), y2: Math.max(ay, by), i })
    }
  })
  let c = 0
  for (const h of H) for (const s of V) if (h.i !== s.i && s.x > h.x1 + 0.5 && s.x < h.x2 - 0.5 && h.y > s.y1 + 0.5 && h.y < s.y2 - 0.5) c++
  return c
}
const labelSpot = (pts: Pt[]) => {
  let gap = 0, mid: Pt = [0, 0]
  for (let j = 1; j < pts.length; j++) {
    const [ax, ay] = pts[j - 1], [bx, by] = pts[j]
    if (ay === by && Math.abs(bx - ax) > gap) { gap = Math.abs(bx - ax); mid = [(ax + bx) / 2, ay] }
  }
  return { mid, gap }
}
const laneCount = (v: View, L: number) => v.cards.filter((c) => c.layer === L && c.kind !== 'placeholder').reduce((a, c) => a + (c.size || 1), 0)
const laneLabel = (g: Graph, L: number) => g.layers.find((y) => y.id === L)?.label || `Layer ${L}`

// isotonic fit of points that must keep their order and stay `pitch` apart inside [lo, hi]
function fitOrdered(ideal: number[], lo: number, hi: number, pitch: number): number[] {
  const n = ideal.length
  const z = ideal.map((y, i) => y - i * pitch)
  const blocks: { v: number; n: number }[] = []
  for (const x of z) {
    blocks.push({ v: x, n: 1 })
    while (blocks.length > 1 && blocks[blocks.length - 2].v > blocks[blocks.length - 1].v) {
      const b = blocks.pop()!, a = blocks.pop()!
      blocks.push({ v: (a.v * a.n + b.v * b.n) / (a.n + b.n), n: a.n + b.n })
    }
  }
  const out: number[] = []
  const zHi = hi - (n - 1) * pitch
  for (const b of blocks) for (let k = 0; k < b.n; k++) out.push(Math.min(Math.max(b.v, lo), Math.max(lo, zHi)))
  return out.map((y, i) => Math.round(y + i * pitch))
}

// ------------------------------------------------------------------ entry
export function layoutSymmetric(g: Graph, v: View, width: number): Lay {
  const W = Math.max(width, 200)
  if (!v.cards.length) return { boxes: new Map(), ranks: [], segs: [], paths: [], width: W, height: 120, layers: [], scale: 1, crossings: 0, straight: 0 }
  const P = prepare(v)
  const wide = wideLayout(g, v, P, W)
  if (wide.scale >= STACK_AT) return wide
  return stackedLayout(g, v, P, W)
}

// ------------------------------------------------------------------ wide: baseband-centred, midline-balanced
function wideLayout(g: Graph, v: View, P: Prep, W: number): Lay {
  const { R, present, boxes, ranks, asegs, chains } = P
  const B = (id: string) => boxes.get(id)!
  const isReal = (id: string) => !B(id).dummy
  const colReal = (r: number) => ranks[r].filter(isReal)
  const bbNode = v.cards.find((c) => c.kind === 'baseband')
  const midLayerRanks = ranks.map((_, r) => r).filter((r) => colReal(r).some((id) => B(id).layer === 2))
  const bb = bbNode ? B(bbNode.id).rank : midLayerRanks.length ? midLayerRanks[0] : Math.floor((R - 1) / 2)

  // ports: links that share a row (same side) get their own port each, ordered by where the other end sits
  {
    const idx = new Map<string, number>()
    ranks.forEach((ids) => ids.forEach((id, i) => idx.set(id, i)))
    const inCard = (bid: string, key: string) => anchorOf(B(bid), key)
    const roomOf = (b: Box, key: string) => (b.dummy ? 0 : b.rows.find((x) => x.n.id === key)?.h ?? (b.rows.length ? b.headH : b.h))
    const spread = (key: (s: ASeg) => string, other: (s: ASeg) => [number, number], set: (s: ASeg, d: number) => void, room: (s: ASeg) => number) => {
      const groups = new Map<string, ASeg[]>()
      for (const s of asegs) { const k = key(s); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(s) }
      groups.forEach((G) => {
        if (G.length < 2) return
        G.sort((p, q) => { const [a1, a2] = other(p), [b1, b2] = other(q); return a1 - b1 || a2 - b2 })
        const pitch = Math.max(4, Math.min(PORT_PITCH, (room(G[0]) - 10) / (G.length - 1)))
        G.forEach((s, i) => set(s, Math.round((i - (G.length - 1) / 2) * pitch)))
      })
    }
    spread((s) => s.to + '|' + s.ta, (s) => [idx.get(s.from)!, inCard(s.from, s.fa)], (s, d) => { s.tOff = d }, (s) => roomOf(B(s.to), s.ta))
    spread((s) => s.from + '|' + s.fa, (s) => [idx.get(s.to)!, inCard(s.to, s.ta)], (s, d) => { s.fOff = d }, (s) => roomOf(B(s.from), s.fa))
  }
  const yIn = (s: ASeg, end: 'f' | 't') => (end === 'f' ? anchorOf(B(s.from), s.fa) + s.fOff : anchorOf(B(s.to), s.ta) + s.tOff)

  // the lane gap: one value per lane, wide enough for the corridors that pass between its cards
  const gapOf = ranks.map((ids) => {
    let most = 0, run = 0, seenReal = false
    for (const id of ids) {
      if (B(id).dummy) { if (seenReal) run++ } else { most = Math.max(most, run); run = 0; seenReal = true }
    }
    return Math.max(GAP, most ? 2 * CM + (most - 1) * CP : 0)
  })

  // ---- vertical: midline at y = 0
  const centred = (r: number) => {
    const cs = colReal(r)
    const H = cs.reduce((a, id) => a + B(id).h, 0) + Math.max(0, cs.length - 1) * gapOf[r]
    let y = Math.round(-H / 2)
    for (const id of cs) { B(id).y = y; y += B(id).h + gapOf[r] }
  }
  for (let r = 0; r <= bb; r++) centred(r)

  // radio side: chains as bands. Each card's parent is the card in the previous column that feeds it most; a
  // subtree is a tidy tree (children stacked with the lane gap, the parent level with them so 1:1 links run
  // straight, fans symmetric); subtrees and bands are packed by their per-column contours.
  const parent = new Map<string, string>(), kids = new Map<string, string[]>()
  const order = new Map<string, number>()
  ranks.forEach((ids) => ids.filter(isReal).forEach((id, i) => order.set(id, i)))
  for (let r = bb + 2; r < R; r++) for (const id of colReal(r)) {
    const cnt = new Map<string, number>()
    for (const s of asegs) if (s.to === id && isReal(s.from) && B(s.from).rank === r - 1) cnt.set(s.from, (cnt.get(s.from) || 0) + 1)
    let best: string | null = null
    cnt.forEach((n, p) => { if (!best || n > cnt.get(best)! || (n === cnt.get(best)! && order.get(p)! < order.get(best)!)) best = p })
    if (best) { parent.set(id, best); if (!kids.has(best)) kids.set(best, []); kids.get(best)!.push(id) }
  }
  kids.forEach((ks) => ks.sort((a, b) => order.get(a)! - order.get(b)!))
  const freeCol = new Set<number>()
  for (let r = bb + 2; r < R; r++) if (colReal(r).length && colReal(r).every((id) => !parent.has(id))) freeCol.add(r)
  type Ct = Map<number, [number, number]>
  const rel = new Map<string, number>()
  const mergeCt = (acc: Ct, ct: Ct, off: number) => ct.forEach(([t, b], r) => {
    const a = acc.get(r)
    acc.set(r, a ? [Math.min(a[0], t + off), Math.max(a[1], b + off)] : [t + off, b + off])
  })
  const packOff = (acc: Ct, ct: Ct) => {
    let off = -Infinity
    ct.forEach(([t], r) => { const a = acc.get(r); if (a) off = Math.max(off, a[1] + gapOf[r] - t) })
    return off
  }
  const place = (n: string): { ct: Ct; ids: string[] } => {
    const b = B(n)
    const ks = kids.get(n) || []
    if (!ks.length) { rel.set(n, 0); return { ct: new Map([[b.rank, [0, b.h]]]), ids: [n] } }
    const acc: Ct = new Map(), ids: string[] = []
    for (const k of ks) {
      const sub = place(k)
      let off = packOff(acc, sub.ct)
      if (!isFinite(off)) off = 0
      for (const id of sub.ids) rel.set(id, rel.get(id)! + off)
      mergeCt(acc, sub.ct, off)
      ids.push(...sub.ids)
    }
    const pa: number[] = [], ca: number[] = []
    for (const k of ks) for (const s of asegs) if (s.from === n && s.to === k) { pa.push(yIn(s, 'f')); ca.push(rel.get(k)! + yIn(s, 't')) }
    const mid = (xs: number[]) => (Math.min(...xs) + Math.max(...xs)) / 2
    const ny = pa.length ? Math.round(mid(ca) - mid(pa)) : 0
    rel.set(n, ny)
    mergeCt(acc, new Map([[b.rank, [ny, ny + b.h]]]), 0)
    ids.push(n)
    return { ct: acc, ids }
  }
  const roots: string[] = []
  for (let r = bb + 1; r < R; r++) if (!freeCol.has(r)) for (const id of colReal(r)) if (!parent.has(id)) roots.push(id)
  if (roots.length) {
    // band order: the mean position of a band's cards in their columns (the ordering engine already lined them up)
    const subtree = (n: string): string[] => [n, ...(kids.get(n) || []).flatMap(subtree)]
    const key = new Map(roots.map((rt) => {
      const ids = subtree(rt)
      return [rt, ids.reduce((a, id) => a + (order.get(id)! + 0.5) / colReal(B(id).rank).length, 0) / ids.length] as [string, number]
    }))
    roots.sort((a, b) => key.get(a)! - key.get(b)! || B(a).rank - B(b).rank)
    const acc: Ct = new Map()
    let prevTop = 0
    for (const rt of roots) {
      const sub = place(rt)
      let off = packOff(acc, sub.ct)
      if (!isFinite(off)) { let t = Infinity; sub.ct.forEach(([tp]) => { t = Math.min(t, tp) }); off = prevTop - t }
      for (const id of sub.ids) rel.set(id, rel.get(id)! + off)
      let t = Infinity
      sub.ct.forEach(([tp]) => { t = Math.min(t, tp + off) })
      prevTop = t
      mergeCt(acc, sub.ct, off)
    }
    let top = Infinity, bot = -Infinity
    acc.forEach(([t, b]) => { top = Math.min(top, t); bot = Math.max(bot, b) })
    const shift = Math.round(-(top + bot) / 2)
    rel.forEach((y, id) => { B(id).y = y + shift })
  }
  freeCol.forEach((r) => centred(r))

  // corridors: a dummy keeps its slot among the real cards of its lane (the order the crossing search chose); inside
  // the slot it sits level with the line it continues, or level with where it is going, else as close as it can
  const anchorAbs = (s: ASeg, end: 'f' | 't') => (end === 'f' ? B(s.from).y + yIn(s, 'f') : B(s.to).y + yIn(s, 't'))
  const segInto = new Map<string, ASeg>(), segOutOf = new Map<string, ASeg>()
  for (const s of asegs) { if (B(s.to).dummy) segInto.set(s.to, s); if (B(s.from).dummy) segOutOf.set(s.from, s) }
  for (let r = 0; r < R; r++) {
    const ds = ranks[r].filter((id) => B(id).dummy)
    if (!ds.length) continue
    const cs = colReal(r).sort((a, b) => B(a).y - B(b).y)
    const slots = new Map<number, string[]>()
    let k = 0
    for (const id of ranks[r]) { if (B(id).dummy) { if (!slots.has(k)) slots.set(k, []); slots.get(k)!.push(id) } else k++ }
    // a slot between two cards that is too tight for its corridors hands them to the nearer end of the stack
    const loOf = (k: number) => (k > 0 ? B(cs[k - 1]).y + B(cs[k - 1]).h + CM : -Infinity)
    const hiOf = (k: number) => (k < cs.length ? B(cs[k]).y - CM : Infinity)
    for (const [k, ids] of Array.from(slots)) {
      if (k === 0 || k === cs.length || hiOf(k) - loOf(k) >= (ids.length - 1) * CP) continue
      slots.delete(k)
      const to = k <= cs.length / 2 ? 0 : cs.length
      const cur = slots.get(to) || []
      slots.set(to, to === 0 ? [...cur, ...ids] : [...ids, ...cur])
    }
    slots.forEach((ids, k) => {
      const lo = loOf(k), hi = hiOf(k)
      const ideal = ids.map((id) => {
        const sIn = segInto.get(id)!, prev = anchorAbs(sIn, 'f')
        // the far end of this link
        let s = segOutOf.get(id)!
        while (B(s.to).dummy) s = segOutOf.get(s.to)!
        const end = anchorAbs(s, 't')
        if (prev >= lo && prev <= hi) return prev
        if (end >= lo && end <= hi) return end
        return Math.min(Math.max(prev, lo), hi)
      })
      const fit = ids.length > 1 ? fitOrdered(ideal, lo, hi, CP) : ideal.map(Math.round)
      ids.forEach((id, i) => { B(id).y = fit[i] })
    })
  }

  // ---- canvas top: the highest card or corridor sits under the lane header
  let minY = Infinity, maxY = -Infinity
  boxes.forEach((b) => { minY = Math.min(minY, b.y - (b.dummy ? 6 : 0)); maxY = Math.max(maxY, b.y + b.h + (b.dummy ? 6 : 0)) })
  const dy = HEAD + PAD_Y - minY
  boxes.forEach((b) => { b.y = Math.round(b.y + dy) })
  const height = Math.round(maxY - minY + HEAD + PAD_Y * 2 + 8)

  // ---- tracks: every bent link gets its own vertical track in the gutter. Order (no avoidable crossing): among
  // links going down the upper one turns further right, among links going up the upper one turns further left;
  // a link that ends level with where another starts turns right of it (so their horizontal runs never touch).
  type GS = { s: ASeg; y1: number; y2: number; x: number }
  const gut: GS[][] = Array.from({ length: Math.max(R - 1, 0) }, () => [])
  for (const s of asegs) {
    const y1 = anchorAbs(s, 'f'), y2 = anchorAbs(s, 't')
    if (Math.abs(y1 - y2) > 0.5) gut[B(s.from).rank].push({ s, y1, y2, x: 0 })
  }
  const ordered = gut.map((G) => {
    const downs = G.filter((q) => q.y2 > q.y1).sort((p, q) => q.y1 - p.y1 || q.y2 - p.y2)
    const ups = G.filter((q) => q.y2 < q.y1).sort((p, q) => p.y1 - q.y1 || p.y2 - q.y2)
    const base = [...downs, ...ups]
    const n = base.length
    const succ: number[][] = base.map(() => []), indeg = new Array(n).fill(0)
    const edge = (a: number, b: number) => { succ[a].push(b); indeg[b]++ }
    for (let i = 0; i + 1 < downs.length; i++) edge(i, i + 1)
    for (let i = 0; i + 1 < ups.length; i++) edge(downs.length + i, downs.length + i + 1)
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j && Math.abs(base[i].y2 - base[j].y1) < 1) edge(j, i)
    const out: GS[] = [], ready: number[] = []
    for (let i = 0; i < n; i++) if (!indeg[i]) ready.push(i)
    while (ready.length) {
      ready.sort((a, b) => a - b)
      const i = ready.shift()!
      out.push(base[i])
      for (const j of succ[i]) if (--indeg[j] === 0) ready.push(j)
    }
    return out.length === n ? out : base
  })
  const need = ordered.map((G) => (G.length ? 2 * STUB + (G.length - 1) * TRACK : 0))

  // ---- horizontal: the baseband column at the centre; each half packs its columns outwards from it
  const avail = W - 2 * SIDE
  const leftCols = Array.from({ length: bb }, (_, i) => i), rightCols = Array.from({ length: R - 1 - bb }, (_, i) => bb + 1 + i)
  const leftGuts = Array.from({ length: bb }, (_, i) => i), rightGuts = Array.from({ length: R - 1 - bb }, (_, i) => bb + i)
  const colWk = (k: number) => Array.from({ length: R }, (_, r) => Math.max(150, ...colReal(r).map((id) => P.natW.get(id)!(k))))
  const halfMin = (cw: number[], cols: number[], guts: number[], gmin: number) => cols.reduce((a, r) => a + cw[r], 0) + guts.reduce((a, i) => a + Math.max(gmin, need[i]), 0)
  let k = 1, gmin = GUT_MIN
  let colW = colWk(1)
  const totalMin = () => 2 * Math.max(halfMin(colW, leftCols, leftGuts, gmin), halfMin(colW, rightCols, rightGuts, gmin)) + colW[bb]
  if (totalMin() > avail) { gmin = 40; if (totalMin() > avail) { k = 0.92; colW = colWk(k); gmin = GUT_TIGHT } }
  const tmin = totalMin()
  const scale = tmin > avail ? avail / tmin : 1
  const gaps = new Array(Math.max(R - 1, 0)).fill(0)
  const half = tmin > avail ? (tmin - colW[bb]) / 2 : (avail - colW[bb]) / 2
  const fill = (cols: number[], guts: number[]) => {
    // grow cards a little, then the gutters, up to their caps; what is left becomes outer margin
    let slack = half - halfMin(colW, cols, guts, gmin)
    if (cols.length && slack > 0) {
      const e = Math.min(COL_GROW, (slack * 0.45) / cols.length)
      for (const r of cols) colW[r] = Math.round(colW[r] + e)
      slack -= e * cols.length
    }
    const room = half - cols.reduce((a, r) => a + colW[r], 0)
    let lo = gmin, hi = GUT_MAX
    const sumG = (g0: number) => guts.reduce((a, i) => a + Math.max(g0, need[i]), 0)
    if (sumG(hi) <= room) lo = hi
    else for (let it = 0; it < 30; it++) { const m = (lo + hi) / 2; if (sumG(m) <= room) lo = m; else hi = m }
    for (const i of guts) gaps[i] = Math.floor(Math.max(lo, need[i]))
  }
  fill(leftCols, leftGuts)
  fill(rightCols, rightGuts)
  const canvasW = scale < 1 ? Math.ceil(tmin + 2 * SIDE) : W
  const colX = new Array(R).fill(0)
  colX[bb] = Math.round(canvasW / 2 - colW[bb] / 2)
  for (let r = bb - 1; r >= 0; r--) colX[r] = colX[r + 1] - gaps[r] - colW[r]
  for (let r = bb + 1; r < R; r++) colX[r] = colX[r - 1] + colW[r - 1] + gaps[r - 1]
  boxes.forEach((b) => { b.x = colX[b.rank]; b.w = colW[b.rank] })

  // ---- link paths
  ordered.forEach((G, r) => {
    const n = G.length
    if (!n) return
    const xL = colX[r] + colW[r], gw = gaps[r]
    const sp = n > 1 ? Math.min(TRACK_MAX, (gw - 2 * STUB) / (n - 1)) : 0
    const t0 = xL + (gw - (n - 1) * sp) / 2
    G.forEach((q, i) => { q.x = Math.round(t0 + i * sp) })
  })
  const trackOf = new Map<ASeg, number>()
  ordered.forEach((G) => G.forEach((q) => trackOf.set(q.s, q.x)))
  const segsBy = new Map<string, ASeg[]>()
  for (const s of asegs) { if (!segsBy.has(s.link)) segsBy.set(s.link, []); segsBy.get(s.link)!.push(s) }
  const paths: Lay['paths'] = []
  const allPts: Pt[][] = []
  let straight = 0
  for (const l of v.links) {
    if (!chains.get(l.id)) continue
    const ss = segsBy.get(l.id) || []
    const pts: Pt[] = []
    ss.forEach((s, i) => {
      const fb = B(s.from), tb = B(s.to)
      const x1 = fb.x + fb.w, y1 = anchorAbs(s, 'f'), x2 = tb.x, y2 = anchorAbs(s, 't')
      if (i === 0) pts.push([x1, y1]); else pts.push([x1, y1])
      const tx = trackOf.get(s)
      if (tx !== undefined) { pts.push([tx, y1]); pts.push([tx, y2]) }
      pts.push([x2, y2])
    })
    const c = clean(pts)
    if (c.length === 2) straight++
    allPts.push(c)
    paths.push({ link: l, d: toD(c), a: c[0], b: c[c.length - 1], ...labelSpot(c) })
  }
  const segs: Seg[] = asegs.map((s) => ({ from: s.from, to: s.to, fy: yIn(s, 'f'), ty: yIn(s, 't'), link: s.link, fk: s.from + '|' + s.fa, tk: s.to + '|' + s.ta }))
  const layers = present.map((L) => {
    const rs = ranks.map((_, r) => r).filter((r) => colReal(r).some((id) => B(id).layer === L))
    const x = colX[rs[0]], x2 = colX[rs[rs.length - 1]] + colW[rs[rs.length - 1]]
    return { id: L, label: laneLabel(g, L), x, w: x2 - x, count: laneCount(v, L) }
  })
  return { boxes, ranks, segs, paths, width: canvasW, height, layers, scale, crossings: countCrossings(allPts), straight }
}

// ------------------------------------------------------------------ narrow: stacked sections, side channels
const S_SIDE = 8, S_STUB = 13, S_BAND = 6, S_TRACK = 6, S_CARD_MIN = 232, S_CARD_MAX = 400, S_HEAD = 34, S_PAD = 12, S_RANK_GAP = 28, S_LANE_GAP = 14

function stackedLayout(g: Graph, v: View, P: Prep, W: number): Lay {
  const { R, present, ranks, asegs, chains } = P
  const base = P.boxes
  // nest: links between two sections share one channel, so they must nest (the upper end of one inside the other)
  // rather than run parallel; each section is ordered against the one above it, upper partners -> lower items
  type Cfg = { nest: boolean; start: 0 | 1 }
  const cfgs: Cfg[] = [{ nest: true, start: 0 }, { nest: true, start: 1 }, { nest: false, start: 0 }, { nest: false, start: 1 }]
  const linkEnds = new Map<string, { a: string; b: string; fa: string; ta: string }>()
  for (const l of v.links) {
    const ch = chains.get(l.id)
    if (!ch) continue
    const ss = asegs.filter((s) => s.link === l.id)
    linkEnds.set(l.id, { a: ch[0], b: ch[ch.length - 1], fa: ss[0].fa, ta: ss[ss.length - 1].ta })
  }
  const fromAbove = new Map<string, string[]>()
  // (only links from the section right above: a long link picks its channel side afterwards)
  linkEnds.forEach((e) => {
    if (base.get(e.b)!.rank - base.get(e.a)!.rank !== 1) return
    if (!fromAbove.has(e.ta)) fromAbove.set(e.ta, [])
    fromAbove.get(e.ta)!.push(e.fa)
  })
  const run = (cfg: Cfg) => {
    const boxes = new Map<string, Box>()
    const pos = new Map<string, number>()
    const order: string[][] = []
    let seq = 0
    const key = (x: string) => { const ps = fromAbove.get(x); return ps && ps.length ? -ps.reduce((a, p) => a + (pos.get(p) ?? 0), 0) / ps.length : undefined }
    for (let r = 0; r < R; r++) {
      let cs = ranks[r].filter((id) => !base.get(id)!.dummy)
      const rowIds = new Map<string, string[]>()
      for (const id of cs) {
        const ro = base.get(id)!.rows.map((x) => x.n.id)
        rowIds.set(id, cfg.nest && r > 0 && ro.length > 1 ? permuteKeyed(ro, key) : ro)
      }
      if (cfg.nest && r > 0) cs = permuteKeyed(cs, (id) => {
        const ks = [id, ...rowIds.get(id)!].map(key).filter((k): k is number => k !== undefined)
        return ks.length ? ks.reduce((a, k) => a + k, 0) / ks.length : undefined
      })
      order.push(cs)
      for (const id of cs) {
        pos.set(id, seq++)
        for (const x of rowIds.get(id)!) pos.set(x, seq++)
        // the card, a copy with its rows in this arrangement's order
        const b0 = base.get(id)!
        const byId = new Map(b0.rows.map((x) => [x.n.id, x]))
        let y = b0.headH + (b0.rows.length ? ROWS_PAD - 2 : 0)
        const rows = rowIds.get(id)!.map((rid) => { const o = { ...byId.get(rid)!, y }; y += o.h; return o })
        boxes.set(id, { ...b0, rows })
      }
    }
    const B = (id: string) => boxes.get(id)!
    // vertical: sections in layer order, ranks inside a section, cards with the lane gap
    let y = 6
    const lanes: { id: number; y: number; h: number }[] = []
    for (const L of present) {
      const top = y
      y += S_HEAD + S_PAD
      let first = true
      for (let r = 0; r < R; r++) {
        const ids = order[r].filter((id) => B(id).layer === L)
        if (!ids.length) continue
        if (!first) y += S_RANK_GAP - GAP
        first = false
        for (const id of ids) { B(id).y = y; y += B(id).h + GAP }
      }
      y += S_PAD - GAP
      lanes.push({ id: L, y: top, h: y - top })
      y += S_LANE_GAP
    }
    const height = Math.round(y + 4)
    // links: each gutter has its side; a link that skips ranks tries both sides
    type CL = { l: VLink; side: 0 | 1; ya: number; yb: number; a: string; b: string; fa: string; ta: string; fo: number; to: number; level: number }
    const sideOf = (r: number) => ((r + cfg.start) % 2) as 0 | 1
    const cls: CL[] = []
    for (const l of v.links) {
      const e = linkEnds.get(l.id)
      if (!e) continue
      cls.push({ l, side: sideOf(B(e.a).rank), a: e.a, b: e.b, fa: e.fa, ta: e.ta, ya: 0, yb: 0, fo: 0, to: 0, level: 0 })
    }
    const skip = cls.filter((c) => B(c.b).rank - B(c.a).rank > 1)
    const ports = () => {
      // links sharing a port on one side: the one that travels further takes the outer port
      const groups = new Map<string, { c: CL; end: 'a' | 'b' }[]>()
      for (const c of cls) {
        c.fo = 0; c.to = 0
        for (const end of ['a', 'b'] as const) {
          const k = `${c.side}|${end === 'a' ? c.a + '|' + c.fa : c.b + '|' + c.ta}`
          if (!groups.has(k)) groups.set(k, [])
          groups.get(k)!.push({ c, end })
        }
      }
      groups.forEach((G) => {
        if (G.length < 2) return
        const here = (x: { c: CL; end: 'a' | 'b' }) => (x.end === 'a' ? B(x.c.a).y + anchorOf(B(x.c.a), x.c.fa) : B(x.c.b).y + anchorOf(B(x.c.b), x.c.ta))
        const there = (x: { c: CL; end: 'a' | 'b' }) => (x.end === 'a' ? B(x.c.b).y + anchorOf(B(x.c.b), x.c.ta) : B(x.c.a).y + anchorOf(B(x.c.a), x.c.fa))
        const y0 = here(G[0])
        // upward links first (nearest first), then downward links (farthest first)
        G.sort((p, q) => {
          const dp = there(p) - y0, dq = there(q) - y0
          if ((dp < 0) !== (dq < 0)) return dp < 0 ? -1 : 1
          return dp < 0 ? dq - dp : dq - dp
        })
        const bid = G[0].end === 'a' ? G[0].c.a : G[0].c.b, key = G[0].end === 'a' ? G[0].c.fa : G[0].c.ta
        const b = B(bid)
        const room = b.rows.find((x) => x.n.id === key)?.h ?? (b.rows.length ? b.headH : b.h)
        const pitch = Math.max(4, Math.min(PORT_PITCH, (room - 10) / (G.length - 1)))
        G.forEach((x, i) => { const d = Math.round((i - (G.length - 1) / 2) * pitch); if (x.end === 'a') x.c.fo = d; else x.c.to = d })
      })
      for (const c of cls) {
        c.ya = B(c.a).y + anchorOf(B(c.a), c.fa) + c.fo
        c.yb = B(c.b).y + anchorOf(B(c.b), c.ta) + c.to
      }
    }
    // tracks: nested spans go inside (shorter first; a span sits outside every span it overlaps that came before)
    const levels = () => {
      let most = [0, 0]
      for (const side of [0, 1] as const) {
        const xs = cls.filter((c) => c.side === side).sort((p, q) => Math.abs(p.yb - p.ya) - Math.abs(q.yb - q.ya))
        xs.forEach((c, i) => {
          const lo = Math.min(c.ya, c.yb), hi = Math.max(c.ya, c.yb)
          let t = 0
          for (let j = 0; j < i; j++) { const o = xs[j]; if (Math.min(o.ya, o.yb) <= hi + 2 && lo - 2 <= Math.max(o.ya, o.yb)) t = Math.max(t, o.level + 1) }
          c.level = t
          most[side] = Math.max(most[side], t + 1)
        })
      }
      return most
    }
    const geom = (cw: number, ch: number) => {
      const x0 = S_SIDE + ch
      const all: Pt[][] = cls.map((c) => {
        const edge = c.side === 0 ? x0 : x0 + cw
        const tx = c.side === 0 ? x0 - S_STUB - c.level * S_TRACK : x0 + cw + S_STUB + c.level * S_TRACK
        return clean([[edge, c.ya], [tx, c.ya], [tx, c.yb], [edge, c.yb]])
      })
      return { x0, all }
    }
    const chOf = (most: number[]) => Math.max(...most.map((m) => (m ? 2 * S_STUB + (m - 1) * S_TRACK : S_STUB)))
    ports()
    let most = levels()
    for (const c of skip) {
      let best: { side: 0 | 1; x: number } | null = null
      for (const side of [c.side, (1 - c.side) as 0 | 1]) {
        c.side = side
        ports()
        const m = levels()
        const x = countCrossings(geom(S_CARD_MIN, chOf(m)).all)
        if (!best || x < best.x) best = { side, x }
      }
      c.side = best!.side
      ports()
      most = levels()
    }
    const ch = chOf(most)
    const cw = Math.max(S_CARD_MIN, Math.min(S_CARD_MAX, W - 2 * S_SIDE - 2 * ch))
    const { x0, all } = geom(cw, ch)
    const canvasW = 2 * S_SIDE + 2 * ch + cw
    boxes.forEach((b) => { b.x = x0; b.w = cw })
    return { boxes, order, lanes, height, cls, all, canvasW, x0, cw, crossings: countCrossings(all) }
  }
  let best: ReturnType<typeof run> | null = null
  for (const cfg of cfgs) {
    const r = run(cfg)
    if (!best || r.crossings < best.crossings) best = r
    if (best.crossings === 0) break
  }
  const out = best!
  const paths: Lay['paths'] = out.cls.map((c, i) => {
    const pts = out.all[i]
    return { link: c.l, d: toD(pts), a: pts[0], b: pts[pts.length - 1], ...labelSpot(pts) }
  })
  const scale = Math.min(1, W / out.canvasW)
  const canvasW = out.canvasW
  // lane bands hug the card column; the link channels run outside them, clear of the lane labels
  const layers = out.lanes.map((L) => ({ id: L.id, label: laneLabel(g, L.id), x: out.x0 - S_BAND, w: out.cw + 2 * S_BAND, y: L.y, h: L.h, count: laneCount(v, L.id) }))
  const segs: Seg[] = out.cls.map((c) => ({ from: c.a, to: c.b, fy: c.ya - out.boxes.get(c.a)!.y, ty: c.yb - out.boxes.get(c.b)!.y, link: c.l.id, fk: c.a + '|' + c.fa, tk: c.b + '|' + c.ta }))
  return { boxes: out.boxes, ranks: out.order, segs, paths, width: canvasW, height: out.height, layers, scale, crossings: out.crossings, straight: 0, cls: 'sym-stacked' }
}
