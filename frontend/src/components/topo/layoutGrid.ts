// Grid layout: a strict, spreadsheet-tidy diagram. Every lane is a column of one fixed width, every card in it
// has that width, and cards stack from one common top line with one gap. One vertical rhythm (P) runs through the
// whole canvas: card headers are whole pitches, rows are one pitch each, so every row centre, header anchor and
// channel sits on a shared horizontal grid line. Cards never move to straighten a link; links adapt instead:
// horizontal out of the source row, a vertical track of their own in the gutter, horizontal into the target row.
// Links that skip lanes run in reserved channels (on a grid line in the gap between two cards, above the first
// card or below the last one), never through a card. Order inside lanes comes from the same crossing
// minimisation as Classic (barycentre sweeps, local moves, repair kicks).
import type { GNode, Graph, View } from './model'
import { uniq, ROW_RANK } from './model'
import { headNeed, HEAD, SIDE, PAD_Y, DUMMY_H, type Box, type Seg, type Lay, extraH } from './geom'
import '../../styles/topo-grid.css'

const P = 40                     // the one vertical rhythm: header units, rows and channels all sit on it
const GAP = P - 6                // gap between stacked cards: a card ends 6 px below its last row
const OFF = 1 + P / 2            // a slot's centre line, from a card's outer top (1 px border + half a pitch)
const RM = 6                     // row margin inside the card, left and right
const ROW_IN = 2                 // a row is a pitch tall less 2 px above and below (room for its hover fill)
const STUB = 12                  // room between a card edge and the first / last track in a gutter
const TRACK = 8                  // track pitch used to size a gutter; tracks spread evenly up to TRACK_MAX
const TRACK_MAX = 16
const PORT_PITCH = 8             // links that share a row each get their own port dot, this far apart
const NEAR = 12                  // stubs closer than this (vertically) in one gutter must not overlap in x

type ASeg = { from: string; to: string; fa: string; ta: string; link: string }

// ---------------------------------------------------------------- ordering (shared with Classic's approach)
function orderGrid(R: number, ranks: string[][], boxes: Map<string, Box>, asegs: ASeg[], straight: { begin: (rowOrder: Map<string, string[]>) => void; local: (r: number, rowOrder: Map<string, string[]>) => number }): { rowOrder: Map<string, string[]>; crossings: number } {
  const B = (id: string) => boxes.get(id)!
  // ---- ordering: crossing minimisation over card order in every column AND row order inside every card.
  // Only the order matters for crossings: two link pieces in one gutter cross exactly when their end orders
  // disagree (the track order in orderTracks adds none). Stacking keeps every order, so the count here is the count
  // on screen.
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
  const groupOf = new Map<string, number>()
  boxes.forEach((b) => b.rows.forEach((x) => groupOf.set(x.n.id, ROW_RANK[x.n.kind] ?? 1)))
  // Grid only: cards never move, so a link is straight only when both ends land on the same grid line. With the
  // crossings fixed, take single moves (a card in its lane, a row in its card) that make more links straight
  // without adding a crossing; the natural order breaks ties.
  // (straightness is counted in the two gutters next to the lane that moves; the rest of the diagram is unchanged)
  for (let pass = 0; pass < 3; pass++) {
    let any = false
    for (let r = 0; r < R; r++) {
      straight.begin(rowOrder)
      // rows of a card without any linked row cannot move a line end: skip them
      for (const m of movesIn(r, true).filter((mv) => !mv.card || rowOrder.get(mv.card)!.some((x) => linked.has(x)))) {
        const xs = m.get(), i = xs.indexOf(m.x)
        const sem = m.card ? semRow : semCard
        // crossings that involve the moved item's links (no other pair changes order)
        const anchors = m.card ? [m.x] : [m.x, ...(rowOrder.get(m.x) || [])]
        const Xl = r > 0 ? anchors.flatMap((x) => segIn.get(x) || []) : []
        const Xr = r < R - 1 ? anchors.flatMap((x) => segOut.get(x) || []) : []
        const cr = () => crossWith(r, Xl, r > 0 ? gapS[r - 1] : []) + crossWith(r, Xr, r < R - 1 ? gapS[r] : [])
        posRank(r)
        const c0 = cr()
        let best = { c: c0, st: straight.local(r, rowOrder), s: inv(xs, sem) }, bestXs: string[] | null = null
        // a row stays inside the run of rows of its own kind (RI ports together, RAN functions together...)
        let lo = 0, hi = xs.length - 1
        if (m.card) {
          const k = groupOf.get(m.x)
          lo = i; while (lo > 0 && groupOf.get(xs[lo - 1]) === k) lo--
          hi = i; while (hi < xs.length - 1 && groupOf.get(xs[hi + 1]) === k) hi++
        }
        for (let j = lo; j <= hi; j++) {
          if (j === i) continue
          const ys = moved(xs, m.x, j)
          m.set(ys)
          posRank(r)
          const c = cr()
          if (c > c0) continue
          const sc = { c, st: straight.local(r, rowOrder), s: inv(ys, sem) }
          if (sc.c < best.c || (sc.c === best.c && (sc.st > best.st || (sc.st === best.st && sc.s < best.s)))) { best = sc; bestXs = ys }
        }
        m.set(bestXs || xs)
        posRank(r)
        if (bestXs) any = true
      }
    }
    if (!any) break
  }
  const crossCount = totals().c
  return { rowOrder, crossings: crossCount }
}

// ---------------------------------------------------------------- tracks in one gutter
// Every bending link piece in a gutter gets a vertical track of its own. Order (left to right) so that no crossing is
// drawn that the end orders do not force: among pieces going down the lower one turns first (further left), among
// pieces going up the upper one turns first; a piece whose left stub sits on (or next to) the line where another
// piece's right stub sits turns before that one, so the two stubs never overlap. Pieces free of constraints
// interleave by their place in their own direction's order, which spreads them evenly. When the two pieces of such
// a touching pair end up side by side, an empty track goes between them, so the two stubs on one line read as two
// links and not as one line with a jog. Returns the number of track slots (pieces get .slot).
type SX = { a: ASeg; y1: number; y2: number; slot?: number; tx?: number }
function orderTracks(G: SX[]): number {
  if (G.length < 2) { G.forEach((g) => { g.slot = 0 }); return G.length }
  const downs = G.filter((g) => g.y2 > g.y1).sort((p, q) => q.y1 - p.y1 || q.y2 - p.y2)
  const ups = G.filter((g) => g.y2 < g.y1).sort((p, q) => p.y1 - q.y1 || p.y2 - q.y2)
  const pref = new Map<SX, number>()
  downs.forEach((g, i) => pref.set(g, (i + 0.5) / downs.length))
  ups.forEach((g, i) => pref.set(g, (i + 0.5) / ups.length + 1e-6))
  const lo = (g: SX) => Math.min(g.y1, g.y2), hi = (g: SX) => Math.max(g.y1, g.y2)
  const meets = (p: SX, q: SX) => lo(p) <= hi(q) && lo(q) <= hi(p)
  const nested = (p: SX, q: SX) => (lo(p) <= lo(q) && hi(q) <= hi(p)) || (lo(q) <= lo(p) && hi(p) <= hi(q))
  // edges p -> q: p's track left of q's. Hard: a crossing the order would add, or two stubs on the very same line
  // (they would overlap). Soft: stubs a few px apart (they would run side by side). A cycle drops soft edges first.
  const after = new Map<SX, Map<SX, boolean>>(G.map((g) => [g, new Map<SX, boolean>()]))
  const hardIn = new Map<SX, number>(G.map((g) => [g, 0])), softIn = new Map<SX, number>(G.map((g) => [g, 0]))
  const add = (p: SX, q: SX, hard: boolean) => {
    const e = after.get(p)!
    if (e.has(q)) { if (!hard || e.get(q)) return; e.set(q, true); softIn.set(q, softIn.get(q)! - 1); hardIn.set(q, hardIn.get(q)! + 1); return }
    e.set(q, hard)
    if (hard) hardIn.set(q, hardIn.get(q)! + 1); else softIn.set(q, softIn.get(q)! + 1)
  }
  for (const L of [downs, ups]) for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
    if (meets(L[i], L[j]) && !nested(L[i], L[j])) add(L[i], L[j], true)
  }
  for (const p of G) for (const q of G) if (p !== q) { const d = Math.abs(p.y1 - q.y2); if (d < NEAR) add(p, q, d < 1) }
  const out: SX[] = []
  const left = new Set(G)
  const best = (ok: (g: SX) => boolean) => { let pick: SX | null = null; for (const g of left) if (ok(g) && (!pick || pref.get(g)! < pref.get(pick)!)) pick = g; return pick }
  while (left.size) {
    const pick = best((g) => hardIn.get(g)! === 0 && softIn.get(g)! === 0) || best((g) => hardIn.get(g)! === 0) || best(() => true)!
    left.delete(pick)
    out.push(pick)
    after.get(pick)!.forEach((hard, q) => { if (hard) hardIn.set(q, hardIn.get(q)! - 1); else softIn.set(q, softIn.get(q)! - 1) })
  }
  let slot = 0
  out.forEach((g, i) => {
    if (i > 0 && Math.abs(out[i - 1].y1 - g.y2) < NEAR) slot++
    g.slot = slot++
  })
  return slot
}

// ---------------------------------------------------------------- layout
export function layoutGrid(g: Graph, v: View, width: number): Lay {
  const layerOf = (id: string) => v.byId.get(v.unit(id))?.layer ?? 0
  // ranks (columns): layer offset + longest path among in-layer links (radio -> sector in Expanded)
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

  // ---- lane widths: one width per lane, the widest natural card in it; every card in the lane takes it
  const W = Math.max(width, 320)
  const avail = W - 2 * SIDE
  const k = W < 1150 || (R > 5 && W < 1400) ? 0.92 : 1
  const natural = (c: GNode) => {
    const base = Math.round(k * (c.kind === 'baseband' ? 236 : (v.rows.get(c.id) || []).length ? 212 : 186))
    return c.layer === 4 && !(v.rows.get(c.id) || []).length ? Math.max(base, Math.min(248, Math.ceil(headNeed(c)))) : base
  }
  let colW = Array.from({ length: R }, (_, r) => Math.max(150, ...v.cards.filter((c) => rankOf(c) === r).map(natural)))

  // ---- cards on the rhythm: header = 2 pitches (3 with the baseband faceplate), one pitch per row, one more for
  // the gap below. A card of u units is u*P - GAP tall, so the next card starts exactly u pitches lower.
  const boxes = new Map<string, Box>()
  const ranks: string[][] = Array.from({ length: R }, () => [])
  const units = new Map<string, number>(), headU = new Map<string, number>()
  for (const c of v.cards) {
    const r = rankOf(c)
    const rows = v.rows.get(c.id) || []
    const ports = c.kind === 'baseband' ? (v.allRows.get(c.id) || []).filter((x) => ['tnport', 'riport', 'syncport'].includes(x.kind)) : undefined
    const hu = (ports?.length ? 3 : 2) + (extraH(c) ? 1 : 0)
    const u = hu + rows.length + 1
    const h = u * P - GAP
    const headH = rows.length ? hu * P - 4 : h - 2
    const rb = rows.map((n, i) => ({ n, y: (hu + i) * P + ROW_IN, h: P - 2 * ROW_IN }))
    boxes.set(c.id, { id: c.id, node: c, rows: rb, rank: r, layer: c.layer, w: colW[r], h, x: 0, y: 0, ports, headH })
    units.set(c.id, u)
    headU.set(c.id, hu)
    ranks[r].push(c.id)
  }
  // link pieces, with a dummy item in every lane a link skips (it becomes a channel on a grid line)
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

  // ---- vertical placement: stack every lane from the common top line. A slot is one pitch; line j is the centre
  // line of slot j. Channels: the first dummy in a gap takes the gap's own line (the card's last unit), every
  // further one adds a slot; dummies above a lane's first card take lines above the top line (all lanes then start
  // that much lower, so the top line stays common); dummies below the last card continue their link's line.
  // A pure function of the order, so the ordering step can ask how many links come out straight.
  const prevOf = new Map<string, ASeg>(), lastOf = new Map<string, ASeg>()
  for (const s of asegs) { if (B(s.to).dummy) prevOf.set(s.to, s); else lastOf.set(s.link, s) }
  type Place = { slot: Map<string, number>; dLine: Map<string, number>; line: (bid: string, a: string) => number }
  const lineIn = (bid: string, a: string, slot: Map<string, number>, dLine: Map<string, number>, rowOrder: Map<string, string[]>) => {
    if (B(bid).dummy) return dLine.get(bid)!
    const i = a === bid ? -1 : (rowOrder.get(bid) || []).indexOf(a)
    return slot.get(bid)! + (i >= 0 ? headU.get(bid)! + i : 0)
  }
  // one lane: cards and in-gap / top dummies; trailing dummies continue their link from the lane before (srcLine)
  const placeLane = (r: number, slot: Map<string, number>, dLine: Map<string, number>, srcLine: (s: ASeg) => number, dstLine: (s: ASeg) => number | null) => {
    const ids = ranks[r]
    let fc = -1, lc = -1
    ids.forEach((id, i) => { if (!B(id).dummy) { if (fc < 0) fc = i; lc = i } })
    let s = 0, free = 0
    if (fc >= 0) {
      for (let i = 0; i < fc; i++) dLine.set(ids[i], i - fc)
      for (let i = fc; i <= lc; i++) {
        const id = ids[i]
        if (B(id).dummy) { dLine.set(id, free); free++; continue }
        s = Math.max(s, free)
        slot.set(id, s)
        s += units.get(id)!
        free = s - 1
      }
    }
    for (let i = lc + 1; i < ids.length; i++) {
      const p = prevOf.get(ids[i])!
      const src = srcLine(p)
      const dst = dstLine(p) ?? free
      const L = src >= free ? src : dst >= free ? dst : free
      dLine.set(ids[i], L)
      free = L + 1
    }
  }
  const place = (rowOrder: Map<string, string[]>): Place & { mTop: number } => {
    const slot = new Map<string, number>(), dLine = new Map<string, number>()
    const line = (bid: string, a: string) => lineIn(bid, a, slot, dLine, rowOrder)
    // cards first in every lane (trailing dummies may look at the target card of their link)
    const cardsOnly = new Map<string, number>()
    for (let r = 0; r < R; r++) placeLane(r, cardsOnly, new Map(), () => 0, () => null)
    for (let r = 0; r < R; r++) {
      placeLane(r, slot, dLine, (p) => line(p.from, p.fa), (p) => {
        const last = lastOf.get(p.link)
        return last ? lineIn(last.to, last.ta, cardsOnly, dLine, rowOrder) : null
      })
    }
    const firstCard = ranks.map((ids) => ids.findIndex((id) => !B(id).dummy))
    return { mTop: Math.max(0, ...firstCard), slot, dLine, line }
  }
  // straight pieces in the gutters either side of lane r, with lane r re-stacked for the order being tried and the
  // other lanes as they were when the lane's turn began (a port shared by several links keeps one of them straight)
  let base: Place | null = null
  const gutSegs: (ASeg & { fk: string; tk: string })[][] = Array.from({ length: R + 1 }, () => [])
  for (const s of asegs) gutSegs[B(s.from).rank + 1].push({ ...s, fk: s.from + '|' + s.fa, tk: s.to + '|' + s.ta })
  const straight = {
    begin: (rowOrder: Map<string, string[]>) => { base = place(rowOrder) },
    local: (r: number, rowOrder: Map<string, string[]>) => {
      const bs = base!
      const slot = new Map<string, number>(), dLine = new Map<string, number>()
      placeLane(r, slot, dLine, (p) => bs.line(p.from, p.fa), (p) => { const last = lastOf.get(p.link); return last ? bs.line(last.to, last.ta) : null })
      const at = (bid: string, a: string) => (B(bid).rank === r ? lineIn(bid, a, slot, dLine, rowOrder) : bs.line(bid, a))
      const used = new Set<string>()
      let n = 0
      for (const S of [gutSegs[r], gutSegs[r + 1]]) for (const s of S) {
        if (used.has(s.fk) || used.has(s.tk) || at(s.from, s.fa) !== at(s.to, s.ta)) continue
        used.add(s.fk); used.add(s.tk); n++
      }
      return n
    },
  }

  // ---- order cards in every lane and rows in every card (crossings first, then straight links, then the natural order)
  const { rowOrder, crossings } = orderGrid(R, ranks, boxes, asegs, straight)
  for (const [id, ro] of rowOrder) {
    const b = B(id)
    const hu = headU.get(id)!
    const byId = new Map(b.rows.map((x) => [x.n.id, x]))
    b.rows = ro.map((rid, i) => ({ ...byId.get(rid)!, y: (hu + i) * P + ROW_IN }))
  }
  const pl = place(rowOrder)
  const T0 = HEAD + PAD_Y + pl.mTop * P
  const lineY = (j: number) => T0 + OFF + j * P
  pl.slot.forEach((s, id) => { B(id).y = T0 + s * P })
  pl.dLine.forEach((L, id) => { B(id).y = lineY(L) - DUMMY_H / 2 })

  // ---- link pieces in canvas coordinates. Links sharing a port each get a dot of their own, ordered by where their
  // other end is; when one of them would run straight, it keeps the row centre and the others step aside.
  const sx: SX[] = asegs.map((a) => ({ a, y1: lineY(pl.line(a.from, a.fa)), y2: lineY(pl.line(a.to, a.ta)) }))
  {
    const roomOf = (bid: string, anchor: string) => {
      const b = B(bid)
      return b.dummy ? P : b.rows.find((x) => x.n.id === anchor)?.h ?? P
    }
    const spread = (key: (s: SX) => string, mine: (s: SX) => number, other: (s: SX) => number, set: (s: SX, d: number) => void, room: (s: SX) => number) => {
      const groups = new Map<string, SX[]>()
      for (const s of sx) { const kk = key(s); if (!groups.has(kk)) groups.set(kk, []); groups.get(kk)!.push(s) }
      groups.forEach((Gs) => {
        if (Gs.length < 2) return
        Gs.sort((p, q) => other(p) - other(q))
        const rm = room(Gs[0])
        const pitch = Math.max(4, Math.min(PORT_PITCH, (rm - 12) / (Gs.length - 1)))
        const i0 = Gs.findIndex((s) => Math.abs(other(s) - mine(s)) < 0.5)
        const lim = rm / 2 - 5
        const keep = i0 >= 0 && i0 * pitch <= lim && (Gs.length - 1 - i0) * pitch <= lim
        Gs.forEach((s, i) => set(s, Math.round((keep ? i - i0 : i - (Gs.length - 1) / 2) * pitch)))
      })
    }
    spread((s) => s.a.to + '|' + s.a.ta, (s) => s.y2, (s) => s.y1, (s, d) => { s.y2 += d }, (s) => roomOf(s.a.to, s.a.ta))
    spread((s) => s.a.from + '|' + s.a.fa, (s) => s.y1, (s) => s.y2, (s, d) => { s.y1 += d }, (s) => roomOf(s.a.from, s.a.fa))
  }

  // ---- tracks: one per bending piece, ordered per gutter; gutters as wide as their tracks need
  const gut: SX[][] = Array.from({ length: Math.max(R - 1, 0) }, () => [])
  for (const s of sx) if (Math.abs(s.y1 - s.y2) > 0.5) gut[B(s.a.from).rank].push(s)
  const slots = gut.map(orderTracks)
  const need = slots.map((n) => (n ? 2 * STUB + (n - 1) * TRACK : 0))

  // ---- widths: fixed lane widths, gutters wide enough for their tracks, a little growth when there is room;
  // scale the whole canvas only when it cannot fit (below the minimum scale the stage scrolls inside the card)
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
  const total = sumW + gaps.reduce((a, b) => a + b, 0)
  const scale = total > avail ? Math.max(0.7, avail / total) : 1
  const colX: number[] = []
  let xx = Math.round(SIDE + (total < avail ? (avail - total) / 2 : 0))
  for (let r = 0; r < R; r++) { colX.push(xx); xx += colW[r] + (gaps[r] || 0) }
  boxes.forEach((b) => {
    b.x = colX[b.rank]
    b.w = colW[b.rank]
    // rows: full width less equal margins, centred in the card's inner box (1 px border each side)
    b.rows = b.rows.map((r) => ({ ...r, x: RM, w: b.w - 2 - 2 * RM }))
  })
  gut.forEach((G, r) => {
    const n = slots[r]
    if (!n) return
    const xL = colX[r] + colW[r], gw = gaps[r]
    const sp = n > 1 ? Math.min(TRACK_MAX, (gw - 2 * STUB) / (n - 1)) : 0
    const t0 = xL + (gw - (n - 1) * sp) / 2
    G.forEach((s) => { s.tx = Math.round(t0 + s.slot! * sp) })
  })

  // ---- link paths: H out of the source row, V on the link's own track, H into the target row
  const byLink = new Map<string, SX[]>()
  for (const s of sx) { if (!byLink.has(s.a.link)) byLink.set(s.a.link, []); byLink.get(s.a.link)!.push(s) }
  const paths: Lay['paths'] = []
  let straightN = 0
  for (const l of v.links) {
    const ss = byLink.get(l.id)
    if (!ss) continue
    let d = '', a: [number, number] = [0, 0], b: [number, number] = [0, 0]
    let mid: [number, number] = [0, 0], gapw = 0, bent = false
    const piece = (x1: number, x2: number, y: number) => { if (x2 - x1 > gapw) { gapw = x2 - x1; mid = [(x1 + x2) / 2, y] } }
    ss.forEach((s, i) => {
      const fb = B(s.a.from), tb = B(s.a.to)
      const x1 = fb.x + fb.w, x2 = tb.x
      if (i === 0) { d = `M${x1},${s.y1}`; a = [x1, s.y1] } else d += ` H${x1}`
      if (s.tx === undefined) { d += ` H${x2}`; piece(x1, x2, s.y1) }
      else { d += ` H${s.tx} V${s.y2} H${x2}`; piece(x1, s.tx, s.y1); piece(s.tx, x2, s.y2); bent = true }
      b = [x2, s.y2]
    })
    if (!bent) straightN++
    paths.push({ link: l, d, a, b, mid, gap: gapw })
  }
  const segs: Seg[] = sx.map((s) => ({ from: s.a.from, to: s.a.to, fy: s.y1 - B(s.a.from).y, ty: s.y2 - B(s.a.to).y, link: s.a.link, fk: s.a.from + '|' + s.a.fa, tk: s.a.to + '|' + s.a.ta }))

  let maxY = T0
  boxes.forEach((bx) => { maxY = Math.max(maxY, bx.dummy ? bx.y + bx.h + 12 : bx.y + bx.h) })
  const height = Math.round(maxY + PAD_Y + 8)
  const layers = present.map((L) => {
    const rs = ranks.map((_, r) => r).filter((r) => v.cards.some((c) => c.layer === L && rankOf(c) === r))
    const x = colX[rs[0]], x2 = colX[rs[rs.length - 1]] + colW[rs[rs.length - 1]]
    return { id: L, label: g.layers.find((y) => y.id === L)?.label || `Layer ${L}`, x, w: x2 - x, count: v.cards.filter((c) => c.layer === L && c.kind !== 'placeholder').reduce((a, c) => a + (c.size || 1), 0) }
  })
  return { boxes, ranks, segs, paths, width: scale < 1 ? Math.ceil(total + 2 * SIDE) : W, height, layers, scale, crossings, straight: straightN }
}
