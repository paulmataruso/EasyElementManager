// Top-down layout: the layers become horizontal bands stacked top to bottom (Core & peers, Transport, Baseband,
// Radio, Cells). Inside a band the cards sit in centred rows (equal gaps, one height per tier, widths consistent
// per kind) and wrap onto more lines when they do not fit; rows become equal-width chips in a centred grid.
// Links leave a card's bottom edge under their chip and enter the target's top edge, bending at right angles on
// a track of their own in the channel between two lines; lines they skip are passed in reserved corridors.
// On a phone the cards stack in one centred column and the links run down side corridors into their rows.
import type { GNode, Graph, View, VLink } from './model'
import { uniq } from './model'
import { textW, headNeed, CARD_H, PORTS_H, ROW_H, Box, Lay, extraH } from './geom'
import '../../styles/topo-topdown.css'

const INSET = 2          // canvas edge to band edge
const LBL_W = 112        // label column on the left of each band (wide screens)
const LBL_S = 26         // rotated label strip (medium screens)
const PAD_X = 14         // label column / band edge to the cards region
const PB = 14            // band edge to its first / last line
const BAND_GAP = 12      // least room between two bands
const LINE_GAP = 22      // least room between two lines of one band
const GAP = 24           // between two cards in a line
const GAP_MIN = 14       // ... when the line is tight
const CORR = 12          // card edge to a corridor track
const TRACK = 8          // track pitch (channels and corridors)
const STUB = 10          // line edge to the first channel track
const CH = 54            // chip height
const CGAP = 6           // between chips
const CPAD = 10          // card edge to the chip grid (sides, bottom)
const CTOP = 8           // header to the chip grid
const PITCH = 8          // ports sharing a spot on an edge
const STACK_AT = 430     // narrower cards region than this: one column (phone)
const MIN_SCALE = 0.6

const SHORT: Record<string, string> = { Enabled: 'Up', Disabled: 'Down', 'Dependency locked': 'Dep. locked', 'Dependency failed': 'Dep. failed' }
const toneWord = (t: string) => (t === 'good' ? 'OK' : t === 'warning' ? 'Warning' : t === 'critical' ? 'Fault' : 'Configured')
const pipText = (x: GNode) => SHORT[x.status] || x.status || toneWord(x.tone)

type LK = { link: VLink; a: string; b: string; fa: string; ta: string }   // a above b; fa / ta: row id or card id
type Hop = { fa: string; ta: string; link: string }
type Pt = [number, number]

// ---------------------------------------------------------------- shared
function tiersOf(v: View) {
  const layerOf = (id: string) => v.byId.get(v.unit(id))?.layer ?? 0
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
  return { R: Math.max(acc, 1), present, rankOf: (c: GNode) => offset.get(c.layer)! + sub.get(c.id)! }
}

const portsOf = (v: View, c: GNode) => (c.kind === 'baseband' ? (v.allRows.get(c.id) || []).filter((x) => ['tnport', 'riport', 'syncport'].includes(x.kind)) : undefined)

// keyed items take the keyed slots in key order; items without a key stay where they are
function permuteKeyed(xs: string[], key: (x: string) => number | undefined) {
  const slots: number[] = [], keyed: { x: string; k: number; i: number }[] = []
  xs.forEach((x, i) => { const k = key(x); if (k !== undefined) { slots.push(i); keyed.push({ x, k, i }) } })
  keyed.sort((p, q) => p.k - q.k || p.i - q.i)
  const out = [...xs]
  slots.forEach((s, j) => { out[s] = keyed[j].x })
  return out
}
const moved = (xs: string[], x: string, j: number) => { const ys = xs.filter((y) => y !== x); ys.splice(j, 0, x); return ys }
let invBuf = new Float64Array(64)
const inv = (xs: string[], sem: Map<string, number>) => {
  if (invBuf.length < xs.length) invBuf = new Float64Array(xs.length * 2)
  let n = 0, c = 0
  for (const x of xs) { const k = sem.get(x); if (k !== undefined) invBuf[n++] = k }
  for (let i = 0; i < n; i++) { const a = invBuf[i]; for (let j = i + 1; j < n; j++) if (a > invBuf[j]) c++ }
  return c
}

// path from corner points: drop repeats and collinear middles, then M/H/V only
function pathOf(pts: Pt[]) {
  const p: Pt[] = []
  for (const q of pts) {
    const r = [Math.round(q[0] * 2) / 2, Math.round(q[1] * 2) / 2] as Pt
    const last = p[p.length - 1]
    if (last && last[0] === r[0] && last[1] === r[1]) continue
    if (p.length >= 2) {
      const a = p[p.length - 2], b = last
      if ((a[0] === b[0] && b[0] === r[0]) || (a[1] === b[1] && b[1] === r[1])) p.pop()
    }
    p.push(r)
  }
  let d = `M${p[0][0]},${p[0][1]}`
  for (let i = 1; i < p.length; i++) d += p[i][0] === p[i - 1][0] ? ` V${p[i][1]}` : ` H${p[i][0]}`
  return { d, p }
}

// honest crossing count on the drawn paths: a horizontal piece of one link through a vertical piece of another
function countCrossings(polys: Pt[][]) {
  type S = { a: number; b: number; c: number }
  const H: S[][] = [], V: S[][] = []
  for (const p of polys) {
    const h: S[] = [], vv: S[] = []
    for (let i = 1; i < p.length; i++) {
      const [x1, y1] = p[i - 1], [x2, y2] = p[i]
      if (y1 === y2) h.push({ a: Math.min(x1, x2), b: Math.max(x1, x2), c: y1 })
      else vv.push({ a: Math.min(y1, y2), b: Math.max(y1, y2), c: x1 })
    }
    H.push(h); V.push(vv)
  }
  let n = 0
  for (let i = 0; i < polys.length; i++) for (let j = 0; j < polys.length; j++) {
    if (i === j) continue
    for (const h of H[i]) for (const s of V[j]) if (s.c > h.a + 0.5 && s.c < h.b - 0.5 && h.c > s.a + 0.5 && h.c < s.b - 0.5) n++
  }
  return n
}

// label spot: the longest horizontal piece, else a long vertical one (the label sits on the line)
function labelSpot(p: Pt[]): { mid: Pt; gap: number } {
  let mid: Pt = p[0], gap = 0, vMid: Pt = p[0], vLen = 0
  for (let i = 1; i < p.length; i++) {
    const [x1, y1] = p[i - 1], [x2, y2] = p[i]
    if (y1 === y2 && Math.abs(x2 - x1) > gap) { gap = Math.abs(x2 - x1); mid = [(x1 + x2) / 2, y1] }
    if (x1 === x2 && Math.abs(y2 - y1) > vLen) { vLen = Math.abs(y2 - y1); vMid = [x1, (y1 + y2) / 2] }
  }
  if (gap >= 96) return { mid, gap }
  if (vLen >= 30) return { mid: vMid, gap: 150 }
  return { mid, gap }
}

const layerLabel = (g: Graph, L: number) => g.layers.find((y) => y.id === L)?.label || `Layer ${L}`
const layerCount = (v: View, L: number) => v.cards.filter((c) => c.layer === L && c.kind !== 'placeholder').reduce((a, c) => a + (c.size || 1), 0)

// ---------------------------------------------------------------- ordering (crossing minimisation)
// Lines are ranks; an item is a card or a corridor slot (dummy) of a link passing the line; cards also order their
// chips. place(r, pos) writes the x of every item and anchor of line r for the current order, so the crossing
// count follows the real port order (a chip's port sits under its grid column). Two hops between the same two
// lines cross exactly when their end orders disagree. Barycentre sweeps, then single moves, a move + repair
// search and seeded restarts (as in the Classic layout); the natural order breaks ties.
function orderLines(ranks: string[][], rowOrder: Map<string, string[]>, gapS: Hop[][], place: (r: number, pos: Map<string, number>) => void,
  semCard: Map<string, number>, semRow: Map<string, number>, blocks: Map<string, number> = new Map(), quick = false): number {
  const R = ranks.length
  // a card in `blocks` keeps its chips in two blocks (top lines / bottom lines): chips move inside their block
  const inBlock = (card: string, ro: string[], from: number, to: number) => {
    const b = blocks.get(card)
    return b === undefined || (from < b) === (to < b)
  }
  const perBlock = (card: string, ro: string[], f: (xs: string[]) => string[]) => {
    const b = blocks.get(card)
    return b === undefined ? f(ro) : [...f(ro.slice(0, b)), ...f(ro.slice(b))]
  }
  const pos = new Map<string, number>()
  const posRank = (r: number) => place(r, pos)
  const linked = new Set<string>()
  gapS.forEach((S) => S.forEach((s) => { linked.add(s.fa); linked.add(s.ta) }))
  // hop end positions of a gap, read once per count (the counts below are O(n^2) over plain numbers)
  const hopIdx = new Map<Hop, number>()
  gapS.forEach((S) => S.forEach((h, i) => hopIdx.set(h, i)))
  let P1 = new Float64Array(64), P2 = new Float64Array(64)
  const loadGap = (S: Hop[]) => {
    if (P1.length < S.length) { P1 = new Float64Array(S.length * 2); P2 = new Float64Array(S.length * 2) }
    for (let i = 0; i < S.length; i++) { P1[i] = pos.get(S[i].fa)!; P2[i] = pos.get(S[i].ta)! }
  }
  const crossGap = (r: number) => {
    if (r < 0 || r >= R - 1) return 0
    const S = gapS[r], n = S.length
    if (n < 2) return 0
    loadGap(S)
    let c = 0
    for (let i = 0; i < n; i++) {
      const a1 = P1[i], a2 = P2[i]
      for (let j = i + 1; j < n; j++) if ((a1 - P1[j]) * (a2 - P2[j]) < 0) c++
    }
    return c
  }
  // rows have a meaningful order (RI A..F, carriers by number), the cards of a line less so: rows weigh more
  const invRank = (r: number) => inv(ranks[r], semCard) + 4 * ranks[r].reduce((a, id) => a + inv(rowOrder.get(id) || [], semRow), 0)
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
      if (ro && ro.length > 1) rowOrder.set(id, perBlock(id, ro, (xs) => permuteKeyed(xs, (x) => (cnt.get(x) ? sum.get(x)! / cnt.get(x)! : undefined))))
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
  const segIn = new Map<string, Hop[]>(), segOut = new Map<string, Hop[]>()
  gapS.forEach((S) => S.forEach((sg) => {
    if (!segIn.has(sg.ta)) segIn.set(sg.ta, [])
    segIn.get(sg.ta)!.push(sg)
    if (!segOut.has(sg.fa)) segOut.set(sg.fa, [])
    segOut.get(sg.fa)!.push(sg)
  }))
  let mark = new Uint8Array(64)
  const crossWith = (X: Hop[], S: Hop[], xi: number[] = X.map((h) => hopIdx.get(h)!)) => {
    if (!X.length || S.length < 2) return 0
    loadGap(S)
    if (mark.length < S.length) mark = new Uint8Array(S.length * 2)
    mark.fill(0, 0, S.length)
    for (const i of xi) mark[i] = 1
    let c = 0
    for (const i of xi) {
      const a1 = P1[i], a2 = P2[i]
      for (let j = 0; j < S.length; j++) if (!mark[j] && (a1 - P1[j]) * (a2 - P2[j]) < 0) c++
    }
    return c
  }
  // a chip moved inside a card shifts the ports of the other chips too: score the whole card's hops then
  const local = (all = false, crossOnly = false) => {
    const gain = (p: { c: number; s: number }, q: { c: number; s: number }) => (crossOnly ? p.c < q.c : better(p, q))
    for (let pass = 0; pass < 10; pass++) {
      let any = false
      for (let r = 0; r < R; r++) {
        for (const m of movesIn(r, all)) {
          const anchors = m.card ? [m.card, ...(rowOrder.get(m.card) || [])] : [m.x, ...(rowOrder.get(m.x) || [])]
          const Xl = r > 0 ? anchors.flatMap((x) => segIn.get(x) || []) : []
          const Xr = r < R - 1 ? anchors.flatMap((x) => segOut.get(x) || []) : []
          const il = Xl.map((h) => hopIdx.get(h)!), ir = Xr.map((h) => hopIdx.get(h)!)
          const gl = r > 0 ? gapS[r - 1] : [], gr = r < R - 1 ? gapS[r] : []
          const score = () => {
            posRank(r)
            return {
              c: crossWith(Xl, gl, il) + crossWith(Xr, gr, ir) + (m.card ? selfCross(Xl) + selfCross(Xr) : 0),
              s: m.card ? 4 * inv(rowOrder.get(m.card)!, semRow) : inv(ranks[r], semCard),
            }
          }
          const xs = m.get()
          const i = xs.indexOf(m.x)
          let best = score(), bestXs: string[] | null = null
          // an unlinked chip of a card whose hops cross nothing and whose chips read in order has nothing to win
          if (m.card && !linked.has(m.x) && !best.c && !best.s) continue
          for (let j = 0; j < xs.length; j++) {
            if (j === i || (m.card && !inBlock(m.card, xs, i, j))) continue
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
  // crossings among the hops of one card (crossWith skips pairs that are both "mine")
  const selfCross = (X: Hop[]) => {
    if (X.length < 2) return 0
    const a = X.map((h) => pos.get(h.fa)!), b = X.map((h) => pos.get(h.ta)!)
    let c = 0
    for (let i = 0; i < X.length; i++) for (let j = i + 1; j < X.length; j++) if ((a[i] - a[j]) * (b[i] - b[j]) < 0) c++
    return c
  }
  for (let r = 0; r < R; r++) posRank(r)
  let bestSt = snap(), bestT = totals()
  const consider = () => { const t = totals(); if (better(t, bestT)) { bestT = t; bestSt = snap() } }
  const sweeps = (n: number) => {
    for (let it = 0; it < n; it++) {
      if (it % 2 === 0) for (let r = 1; r < R; r++) sweep(r, true)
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
            if (xs.indexOf(m.x) === j || (m.card && !inBlock(m.card, xs, xs.indexOf(m.x), j))) continue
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
  sweeps(8)
  restore(bestSt)
  local()
  consider()
  // quick: only an order to split wrapping tiers by (the lines are ordered again in full)
  if (quick) { restore(bestSt); return bestT.c }
  if (bestT.c > 0) kick(6)
  let seed = 0x9e3779b9
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const shuffleLinked = (xs: string[]) => permuteKeyed(xs, (x) => (linked.has(x) ? rnd() : undefined))
  for (let t = 0, idle = 0; t < 4 && idle < 2 && bestT.c > 0; t++) {
    const before = bestT.c
    restore(bestSt)
    for (let r = 0; r < R; r++) {
      if (rnd() < 0.5) ranks[r] = permuteKeyed(ranks[r], () => rnd())
      for (const id of ranks[r]) { const ro = rowOrder.get(id); if (ro && ro.length > 1 && rnd() < 0.5) rowOrder.set(id, perBlock(id, ro, shuffleLinked)) }
      posRank(r)
    }
    sweeps(6)
    local()
    consider()
    if (bestT.c > 0) kick(4)
    idle = bestT.c < before ? 0 : idle + 1
  }
  restore(bestSt)
  local(true)
  consider()
  // polish: put one chip block / one line back in its natural order, let the lines below (and above) re-sort
  // around it, keep it when no crossing comes back and the whole reads more naturally (restarts can leave a
  // tidy-looking but scrambled order that single moves cannot undo)
  const bySem = (sem: Map<string, number>) => (xs: string[]) => permuteKeyed(xs, (x) => sem.get(x))
  for (let pass = 0; pass < 3; pass++) {
    let any = false
    for (let r = 0; r < R; r++) {
      const cands: (() => void)[] = []
      for (const id of bestSt.ranks[r]) {
        const ro = bestSt.rows.get(id)
        if (!ro || ro.length < 2) continue
        const b = blocks.get(id)
        cands.push(() => rowOrder.set(id, perBlock(id, rowOrder.get(id)!, bySem(semRow))))
        if (b !== undefined) {
          cands.push(() => { const xs = rowOrder.get(id)!; rowOrder.set(id, [...bySem(semRow)(xs.slice(0, b)), ...xs.slice(b)]) })
          cands.push(() => { const xs = rowOrder.get(id)!; rowOrder.set(id, [...xs.slice(0, b), ...bySem(semRow)(xs.slice(b))]) })
        }
      }
      if (bestSt.ranks[r].length > 1) cands.push(() => { ranks[r] = bySem(semCard)(ranks[r]) })
      const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
      for (const apply of cands) for (const both of [false, true]) {
        restore(bestSt)
        apply()
        // already in that order: nothing to try
        if (same(ranks[r], bestSt.ranks[r]) && ranks[r].every((id) => !rowOrder.has(id) || same(rowOrder.get(id)!, bestSt.rows.get(id)!))) break
        posRank(r)
        for (let rr = r + 1; rr < R; rr++) sweep(rr, true)
        if (both) for (let rr = r - 1; rr >= 0; rr--) sweep(rr, false)
        const t = totals()
        if (t.c <= bestT.c && t.s < bestT.s) { bestT = t; bestSt = snap(); any = true }
      }
    }
    if (!any) break
  }
  restore(bestSt)
  local(true)
  consider()
  restore(bestSt)
  return bestT.c
}

// split cards (in order) into the fewest contiguous lines that fit when squeezed (floors, GAP_MIN), balanced:
// among those splits the one whose widest line (natural widths, GAP) is smallest
function breakLines(items: { w: number; floor: number }[], maxW: number): number[] {
  const n = items.length
  if (!n) return []
  const pf = [0], pw = [0]
  for (const it of items) { pf.push(pf[pf.length - 1] + it.floor); pw.push(pw[pw.length - 1] + it.w) }
  const fits = (i: number, j: number) => j === i + 1 || pf[j] - pf[i] + (j - i - 1) * GAP_MIN <= maxW
  let L = 0
  for (let i = 0; i < n;) { let j = i + 1; while (j < n && fits(i, j + 1)) j++; L++; i = j }
  if (L === 1) return [n]
  const f = Array.from({ length: L + 1 }, () => new Array<number>(n + 1).fill(Infinity))
  const cut = Array.from({ length: L + 1 }, () => new Array<number>(n + 1).fill(0))
  f[0][0] = 0
  for (let k = 1; k <= L; k++) for (let j = k; j <= n; j++) for (let i = k - 1; i < j; i++) {
    if (!fits(i, j)) continue
    const val = Math.max(f[k - 1][i], pw[j] - pw[i] + (j - i - 1) * GAP)
    if (val < f[k][j]) { f[k][j] = val; cut[k][j] = i }
  }
  const counts: number[] = []
  let j = n
  for (let k = L; k >= 1; k--) { const i = cut[k][j]; counts.unshift(j - i); j = i }
  return counts
}

// ---------------------------------------------------------------- entry
export function layoutTopdown(g: Graph, v: View, width: number): Lay {
  // the real width: anything wider than this would scroll inside the card, so overflow is handled with scale
  const W = Math.max(Math.floor(width), 200)
  const T = tiersOf(v)
  const cardById = new Map(v.cards.map((c) => [c.id, c]))
  const rowsOf = (id: string) => v.rows.get(id) || []
  const links: LK[] = []
  for (const l of v.links) {
    let a = v.unit(l.from), b = v.unit(l.to), fa = l.from, ta = l.to
    if (!cardById.has(a) || !cardById.has(b)) continue
    const ra = T.rankOf(cardById.get(a)!), rb = T.rankOf(cardById.get(b)!)
    if (ra === rb) continue
    if (ra > rb) { [a, b] = [b, a]; [fa, ta] = [ta, fa] }
    const anc = (card: string, id: string) => (rowsOf(card).some((r) => r.id === id) ? id : card)
    links.push({ link: l, a, b, fa: anc(a, fa), ta: anc(b, ta) })
  }
  const avail = W - 2 * INSET
  if (avail - LBL_S - 2 * PAD_X < STACK_AT) return stackLayout(g, v, W, T, links)
  return gridLayout(g, v, W, T, links, avail >= 900)
}

// ---------------------------------------------------------------- grid (bands of centred card rows)
type Sz = { w: number; floor: number; h: number; nat: number; cols: number; lines: number[]; headH: number; n: number; nt: number }

function gridLayout(g: Graph, v: View, W0: number, T: ReturnType<typeof tiersOf>, links: LK[], wideOK: boolean): Lay {
  const { R, rankOf } = T
  const rowsOf = (id: string) => v.rows.get(id) || []
  const cardById = new Map(v.cards.map((c) => [c.id, c]))

  // chip width: wide enough for "META  ✓ status" and the name on its own line (the detail line may truncate)
  let CW = 116
  for (const rs of v.rows.values()) for (const x of rs) {
    if (x.kind === 'more') { CW = Math.max(CW, 18 + 19 + textW(x.label, 500, 11.5, 'sans')); continue }
    CW = Math.max(CW, 18 + 34 + 8 + 16 + Math.min(86, textW(pipText(x), 500, 10.5, 'sans')), 18 + textW(x.label, 600, 12, 'sans'))
  }
  CW = Math.ceil(Math.min(156, CW))
  const PCH = CW + CGAP

  // chips fed from above sit in the top lines of the grid, chips that feed the tier below in the bottom lines
  // (a row kind that only links downwards, e.g. the RI ports), so every port sits by its own chip
  const fromAbove = new Set(links.map((k) => k.ta)), toBelow = new Set(links.map((k) => k.fa))
  const bottomOf = new Map<string, Set<string>>()
  for (const c of v.cards) {
    const rs = rowsOf(c.id)
    const outK = new Set(rs.filter((r) => toBelow.has(r.id)).map((r) => r.kind))
    for (const r of rs) if (fromAbove.has(r.id)) outK.delete(r.kind)
    bottomOf.set(c.id, new Set(rs.filter((r) => outK.has(r.kind)).map((r) => r.id)))
  }

  // card sizes: rowless cards as wide as their header needs, cards with rows as wide as their chip grid; one width
  // per kind in a tier, one height per tier; a floor each card may shrink to before its tier wraps
  const kindClass = (c: GNode) => (c.layer === 4 ? (c.kind === 'cellgroup' ? 'grp' : c.kind === 'placeholder' ? 'ph' : 'cell') : c.kind)
  const headMin = (c: GNode) => {
    if (c.kind === 'baseband') return 240
    const need = Math.max(headNeed(c), 13 + 12 + textW(c.sub || '', 400, 11.5, 'sans') + 4)
    return Math.max(rowsOf(c.id).length ? 172 : 168, Math.min(268, Math.ceil(need)))
  }
  const split = (m: number, cap: number) => {
    if (!m) return []
    const L = Math.ceil(m / cap), base = Math.floor(m / L), extra = m % L
    return Array.from({ length: L }, (_, i) => base + (i < extra ? 1 : 0))
  }
  const sizeCards = (cards: GNode[], cMax: number) => {
    const m = new Map<string, Sz>()
    for (const c of cards) {
      const n = rowsOf(c.id).length
      const headH = CARD_H + (portsOf(v, c)?.length ? PORTS_H : 0) + extraH(c)
      const hm = headMin(c)
      if (!n) { m.set(c.id, { w: hm, floor: c.kind === 'placeholder' ? hm : Math.min(hm, 168), h: headH, nat: headH, cols: 0, lines: [], headH, n, nt: 0 }); continue }
      const nb = bottomOf.get(c.id)!.size, nt = n - nb
      const lines = n <= cMax ? [n] : nt && nb ? [...split(nt, cMax), ...split(nb, cMax)] : split(n, cMax)
      const cols = Math.max(...lines)
      const gw = cols * CW + (cols - 1) * CGAP
      const h = headH + CTOP + lines.length * CH + (lines.length - 1) * CGAP + CPAD
      const w = Math.max(hm, gw + 2 * CPAD)
      m.set(c.id, { w, floor: c.kind === 'baseband' ? w : Math.max(gw + 2 * CPAD, Math.min(w, 172)), h, nat: h, cols, lines, headH, n, nt: lines.length > 1 && nb ? nt : n })
    }
    const byK = new Map<string, [number, number]>()
    let H = 0
    for (const c of cards) {
      const s = m.get(c.id)!, k = byK.get(kindClass(c)) || [0, 0]
      byK.set(kindClass(c), [Math.max(k[0], s.w), Math.max(k[1], s.floor)])
      H = Math.max(H, s.h)
    }
    for (const c of cards) { const s = m.get(c.id)!, k = byK.get(kindClass(c))!; s.w = k[0]; s.floor = k[1]; s.h = H }
    return m
  }
  const tierCards: GNode[][] = Array.from({ length: R }, () => [])
  for (const c of v.cards) tierCards[rankOf(c)].push(c)
  // one plan per label style: chip columns per tier for the shortest tier (wrapping costs a corridor channel;
  // a rowless card stretched to a taller tier costs a little)
  const plan = (lblW: number) => {
    const regionW = W0 - 2 * INSET - lblW - 2 * PAD_X
    const size = new Map<string, Sz>()
    const tierH: number[] = []
    let lines = 0
    const cfit = Math.max(1, Math.floor((regionW - 2 * CPAD + CGAP) / PCH))
    for (let r = 0; r < R; r++) {
      const cards = tierCards[r]
      const maxN = Math.max(0, ...cards.map((c) => rowsOf(c.id).length))
      let best: { cost: number; sz: Map<string, Sz>; L: number } | null = null
      for (let c = Math.max(1, Math.min(maxN, cfit, 8)); c >= 1; c--) {
        const sz = sizeCards(cards, c)
        const L = breakLines(cards.map((x) => sz.get(x.id)!), regionW - 16).length
        const H = sz.get(cards[0].id)!.h
        let slack = 0, wsum = 0
        for (const x of cards) { const s = sz.get(x.id)!; slack += (H - s.nat) * s.w; wsum += s.w }
        const cost = L * H + (L - 1) * 60 + 0.4 * slack / wsum
        if (!best || cost < best.cost - 0.5) best = { cost, sz, L }
      }
      best!.sz.forEach((s, id) => size.set(id, s))
      tierH.push(size.get(cards[0].id)!.h)
      lines += best!.L
    }
    return { regionW, size, tierH, lines }
  }
  const pS = plan(LBL_S), pW = wideOK ? plan(LBL_W) : null
  const wide = !!pW && pW.lines <= pS.lines
  const P = wide ? pW! : pS
  const { regionW, size, tierH } = P
  const lblW = wide ? LBL_W : LBL_S
  const regionOf = (w: number) => w - 2 * INSET - lblW - 2 * PAD_X

  // chip i of a card (in its current order): its line, and x from the card's left edge for card width w
  const chipAt = (s: Sz, w: number, i: number) => {
    let line = 0, k = i
    while (line < s.lines.length - 1 && k >= s.lines[line]) { k -= s.lines[line]; line++ }
    const gw = s.cols * CW + (s.cols - 1) * CGAP
    return { x: (w - gw) / 2 + (s.cols - s.lines[line]) * PCH / 2 + k * PCH, y: s.headH + CTOP + line * (CH + CGAP), line, k }
  }

  // ---- ordering: first per tier (one long line each) to learn the order, then per wrapped line
  const isDummy = (id: string) => id.startsWith('d:')
  const semCard = new Map<string, number>(), semRow = new Map<string, number>()
  v.cards.forEach((c, i) => semCard.set(c.id, i))
  for (const c of v.cards) rowsOf(c.id).forEach((x, i) => semRow.set(x.id, i))
  const rowOrder = new Map<string, string[]>(), blocks = new Map<string, number>()
  for (const c of v.cards) {
    const rs = rowsOf(c.id)
    if (!rs.length) continue
    const s = size.get(c.id)!, bot = bottomOf.get(c.id)!
    const split2 = s.nt < s.n
    rowOrder.set(c.id, split2 ? [...rs.filter((r) => !bot.has(r.id)), ...rs.filter((r) => bot.has(r.id))].map((r) => r.id) : rs.map((r) => r.id))
    if (split2) blocks.set(c.id, s.nt)
  }
  // chip centres per slot, from the card's left edge (fixed while ordering: the natural widths)
  const slotX = new Map<string, number[]>()
  const slotsOf = (id: string) => {
    let xs = slotX.get(id)
    if (!xs) { const s = size.get(id)!; xs = Array.from({ length: s.n }, (_, i) => chipAt(s, s.w, i).x + CW / 2); slotX.set(id, xs) }
    return xs
  }
  const place = (lines: string[][]) => (r: number, pos: Map<string, number>) => {
    let x = 0, prev: boolean | null = null
    for (const id of lines[r]) {
      const d = isDummy(id)
      if (prev !== null) x += d && prev ? TRACK : d || prev ? CORR : GAP
      if (d) pos.set(id, x)
      else {
        const s = size.get(id)!
        pos.set(id, x + s.w / 2)
        const ro = rowOrder.get(id)
        if (ro) { const sx = slotsOf(id); for (let i = 0; i < ro.length; i++) pos.set(ro[i], x + sx[i]) }
        x += s.w
      }
      prev = d
    }
  }
  // lines: global list; lineOf: card -> line index; hops per gap with corridor slots for the lines in between
  const build = (lines: string[][]) => {
    const lineOf = new Map<string, number>()
    lines.forEach((ids, i) => ids.forEach((id) => { if (!isDummy(id)) lineOf.set(id, i) }))
    const L = lines.map((ids) => ids.filter((id) => !isDummy(id)))
    const gapS: Hop[][] = Array.from({ length: Math.max(lines.length - 1, 0) }, () => [])
    const chains = new Map<string, string[]>()
    for (const k of links) {
      const la = lineOf.get(k.a), lb = lineOf.get(k.b)
      if (la === undefined || lb === undefined || la >= lb) continue
      const chain = [k.fa]
      for (let r = la + 1; r < lb; r++) { const id = `d:${k.link.id}:${r}`; L[r].push(id); chain.push(id) }
      chain.push(k.ta)
      chains.set(k.link.id, chain)
      for (let i = 0; i < chain.length - 1; i++) gapS[la + i].push({ fa: chain[i], ta: chain[i + 1], link: k.link.id })
    }
    return { lines: L, gapS, chains, lineOf }
  }
  const S0 = build(tierCards.map((cs) => cs.map((c) => c.id)))
  const tierDummies = S0.lines.map((ids) => ids.filter(isDummy).length)
  const outside = (k: number) => (k ? CORR + (k - 1) * TRACK : 0)
  const reserve0 = tierCards.map((_, r) => (tierDummies[r] ? outside(tierDummies[r]) + CORR : 0) + 16)

  // ---- a line: cards with equal gaps; a run of k corridor slots between two cards needs 2 CORR + (k-1) TRACK,
  // slots before the first / after the last card sit CORR outside it. Too wide: the gaps close to GAP_MIN, then
  // the cards shrink towards their floor (same kind, same width); still too wide: the tier wraps
  const runs = (ids: string[]) => {
    const at = ids.map((id, i) => (isDummy(id) ? -1 : i)).filter((i) => i >= 0)
    return { lead: at[0] ?? ids.length, tail: at.length ? ids.length - 1 - at[at.length - 1] : 0, mid: at.slice(1).map((c, j) => c - at[j] - 1) }
  }
  const fitLine = (ids: string[], room: number) => {
    const cards = ids.filter((id) => !isDummy(id))
    const ru = runs(ids)
    const need = (k: number, g: number) => (k ? Math.max(g, 2 * CORR + (k - 1) * TRACK) : g)
    const total = (ws: number[], g: number, even: boolean) => {
      const G = Math.max(g, ...ru.mid.map((k) => need(k, g)))
      return ws.reduce((a, b) => a + b, 0) + ru.mid.reduce((a, k) => a + (even ? G : need(k, g)), 0) + outside(ru.lead) + outside(ru.tail)
    }
    let ws = cards.map((id) => size.get(id)!.w)
    let g = GAP
    if (total(ws, g, false) > room && ru.mid.length) g = Math.max(GAP_MIN, g - (total(ws, g, false) - room) / ru.mid.length)
    let t = total(ws, g, false)
    if (t > room) {
      const fl = cards.map((id) => size.get(id)!.floor)
      const slack = ws.reduce((a, w, i) => a + w - fl[i], 0)
      const a = slack > 0 ? Math.max(0, 1 - (t - room) / slack) : 0
      ws = ws.map((w, i) => Math.floor(fl[i] + (w - fl[i]) * a))
      t = total(ws, g, false)
    }
    const even = total(ws, g, true) <= room
    return { ws, g, even, w: total(ws, g, even), ru }
  }
  // ---- order, then wrap the tiers that do not fit and order the lines again (cards stay on their line). A tier
  // that is going to wrap only needs a quick order to be split by; if that ends with crossings, the full one runs too
  const willWrap = tierCards.some((cs, r) => breakLines(cs.map((c) => size.get(c.id)!), regionW - reserve0[r]).length > 1)
  const rows0 = new Map(Array.from(rowOrder, ([k, x]) => [k, [...x]] as [string, string[]]))
  const arrange = (quick: boolean) => {
    rows0.forEach((x, k) => rowOrder.set(k, [...x]))
    let S = build(tierCards.map((cs) => cs.map((c) => c.id)))
    let c = orderLines(S.lines, rowOrder, S.gapS, place(S.lines), semCard, semRow, blocks, quick)
    const tierOrder = S.lines.map((ids) => ids.filter((id) => !isDummy(id)))
    const reserve = [...reserve0]
    let lines: string[][] = S.lines, lineTier: number[] = S.lines.map((_, r) => r)
    for (let attempt = 0; attempt < 4; attempt++) {
      const L: string[][] = [], LT: number[] = []
      for (let r = 0; r < R; r++) {
        const ids = tierOrder[r]
        const counts = breakLines(ids.map((id) => size.get(id)!), regionW - reserve[r])
        let i = 0
        for (const n of counts) { L.push(ids.slice(i, i + n)); LT.push(r); i += n }
      }
      if (L.length > lines.length || attempt > 0 || quick) {
        S = build(L)
        c = orderLines(S.lines, rowOrder, S.gapS, place(S.lines), semCard, semRow, blocks)
        lines = S.lines
        lineTier = LT
      }
      // corridors may not fit: widen the reserve of the tiers that overflow and wrap again
      let over = false
      lines.forEach((ids, i) => {
        const f = fitLine(ids, regionW)
        if (f.w > regionW + 0.5 && ids.filter((id) => !isDummy(id)).length > 1) { reserve[lineTier[i]] += f.w - regionW + 8; over = true }
      })
      if (!over) break
    }
    return { S, lines, lineTier, c, rows: new Map(Array.from(rowOrder, ([k, x]) => [k, [...x]] as [string, string[]])) }
  }
  let best = arrange(willWrap)
  if (willWrap && best.c > 0) { const full = arrange(false); if (full.c < best.c) best = full }
  best.rows.forEach((x, k) => rowOrder.set(k, x))
  const { S, lines, lineTier } = best

  // ---- x: centre every line in the cards region (the logical width grows when a line cannot fit: then scale)
  const fits = lines.map((ids) => fitLine(ids, regionW))
  const maxLine = Math.max(0, ...fits.map((f) => f.w))
  const W = Math.max(W0, Math.ceil(maxLine + 2 * INSET + lblW + 2 * PAD_X))
  const scale = W > W0 ? Math.max(MIN_SCALE, W0 / W) : 1
  const rx0 = INSET + lblW + PAD_X, rW = regionOf(W)
  const bx = new Map<string, number>()   // left x of every card, x of every corridor slot
  const bw = new Map<string, number>()   // card width on its line
  lines.forEach((ids, li) => {
    const f = fits[li]
    const G = f.even ? Math.max(f.g, ...f.ru.mid.map((k) => (k ? Math.max(f.g, 2 * CORR + (k - 1) * TRACK) : f.g))) : 0
    let x = rx0 + Math.round((rW - f.w) / 2)
    let i = 0, ci = 0, m = 0
    for (let t = 0; t < f.ru.lead; t++, i++) bx.set(ids[i], x + t * TRACK)
    x += outside(f.ru.lead)
    while (i < ids.length) {
      const id = ids[i++]
      if (isDummy(id)) continue
      bx.set(id, Math.round(x))
      bw.set(id, f.ws[ci])
      x += f.ws[ci++]
      if (m < f.ru.mid.length) {
        const k = f.ru.mid[m++]
        const gg = G || (k ? Math.max(f.g, 2 * CORR + (k - 1) * TRACK) : f.g)
        const s0 = x + (gg - (k ? (k - 1) * TRACK : 0)) / 2
        for (let t = 0; t < k; t++, i++) bx.set(ids[i], Math.round(s0 + t * TRACK))
        x += gg
      } else for (let t = 0; t < f.ru.tail; t++, i++) bx.set(ids[i], Math.round(x + CORR + t * TRACK))
    }
  })

  // ---- boxes (x now, y once the channels are sized)
  const boxes = new Map<string, Box>()
  const chipCX = new Map<string, number>()        // row id -> chip centre x (absolute)
  for (const c of v.cards) {
    const s = size.get(c.id)!
    const x = bx.get(c.id)!, w = bw.get(c.id)!
    const ro = rowOrder.get(c.id) || []
    const byId = new Map(rowsOf(c.id).map((n) => [n.id, n]))
    const rows = ro.map((rid, i) => {
      const p = chipAt(s, w, i)
      chipCX.set(rid, x + p.x + CW / 2)
      return { n: byId.get(rid)!, y: p.y, h: CH, x: Math.round(p.x), w: CW }
    })
    // a rowless card in a taller tier: the header fills the card and centres its content (see the CSS)
    const headH = rows.length ? s.headH : s.h
    boxes.set(c.id, { id: c.id, node: c, rows, rank: rankOf(c), layer: c.layer, w, h: s.h, x, y: 0, ports: portsOf(v, c), headH })
  }

  // ---- ports: on the bottom edge of the upper card and the top edge of the lower card, over / under the chip; a
  // card-level end takes a gap between two chips (or the margin beside the grid) clear of the chip ports. Ports
  // sharing a spot spread PITCH apart, ordered by where the other end goes (so they cannot cross each other).
  type Port = { hop: Hop; up: boolean; x: number; nominal: number; other: number; card: string | null }
  const nominal = (anchor: string): number => (isDummy(anchor) ? bx.get(anchor)! : chipCX.get(anchor) ?? (bx.get(anchor)! + bw.get(anchor)! / 2))
  const cardEnd = (card: string, bottom: boolean, used: number[], other: number, crossAt: (x: number) => number) => {
    const s = size.get(card)!, x0 = bx.get(card)!, w = bw.get(card)!, c = x0 + w / 2
    if (!s.n) return c
    const line = bottom ? s.lines.length - 1 : 0
    const first = s.lines.slice(0, line).reduce((a, b) => a + b, 0)
    const cand: number[] = []
    for (let k = 0; k < s.lines[line] - 1; k++) cand.push(x0 + chipAt(s, w, first + k).x + CW + CGAP / 2)
    const left = x0 + chipAt(s, w, first).x, right = left + s.lines[line] * PCH - CGAP
    if (left - x0 >= 26) cand.push(x0 + Math.max(14, (left - x0) / 2), x0 + w - Math.max(14, (left - x0) / 2))
    if (right < x0 + w && !cand.length) cand.push(c)
    // fewest crossings with the other hops of the channel first, then nearest the centre
    const cx = new Map(cand.map((x) => [x, crossAt(x)]))
    cand.sort((p, q) => cx.get(p)! - cx.get(q)! || Math.abs(p - c) - Math.abs(q - c) || Math.abs(p - other) - Math.abs(q - other))
    const free = cand.filter((x) => used.every((e) => Math.abs(e - x) >= 2 * PITCH))
    if (free.length && (!cand.length || cx.get(free[0])! <= cx.get(cand[0])!)) return free[0]
    return cand[0] ?? c
  }
  const portX = new Map<string, number>()   // `${link}|${gap}|u` / `|l`
  const gapS = S.gapS
  gapS.forEach((H, r) => {
    const ports: Port[] = []
    const cardOf = (a: string) => (isDummy(a) ? null : cardById.has(a) ? a : v.unit(a))
    for (const h of H) {
      ports.push({ hop: h, up: true, x: 0, nominal: nominal(h.fa), other: nominal(h.ta), card: cardOf(h.fa) })
      ports.push({ hop: h, up: false, x: 0, nominal: nominal(h.ta), other: nominal(h.fa), card: cardOf(h.ta) })
    }
    for (const p of ports) {
      const a = p.up ? p.hop.fa : p.hop.ta
      if (!p.card || a !== p.card) continue
      const used = ports.filter((q) => q.up === p.up && q.card === p.card && (q.up ? q.hop.fa : q.hop.ta) !== p.card).map((q) => q.nominal)
      const crossAt = (x: number) => {
        let n = 0
        for (const h of H) {
          if (h === p.hop) continue
          const a = ports.find((q) => q.hop === h && q.up)!.nominal, b = ports.find((q) => q.hop === h && !q.up)!.nominal
          if ((p.up ? (x - a) * (p.other - b) : (p.other - a) * (x - b)) < 0) n++
        }
        return n
      }
      p.nominal = cardEnd(p.card, p.up, used, p.other, crossAt)
    }
    // straighten: a port alone at its chip (or alone on a rowless card's edge, or a card-level port where no chip
    // of that edge is linked) may slide inside its chip / card; when the two ends' ranges meet, the link drops
    // straight. A slide that would pass another hop's end (chips of one column on two chip lines share a range)
    // is not taken, so the crossings stay as ordered.
    const anchorOf = (p: Port) => (p.up ? p.hop.fa : p.hop.ta)
    const nAt = new Map<string, number>(), nCard = new Map<string, number>()
    for (const p of ports) {
      const k = `${p.up}|${anchorOf(p)}`
      nAt.set(k, (nAt.get(k) || 0) + 1)
      if (p.card) nCard.set(`${p.up}|${p.card}`, (nCard.get(`${p.up}|${p.card}`) || 0) + 1)
    }
    const range = (p: Port): [number, number] => {
      const a = anchorOf(p)
      if (!p.card || nAt.get(`${p.up}|${a}`)! > 1) return [p.nominal, p.nominal]
      if (a !== p.card) { const sl = CW / 2 - 16; return [p.nominal - sl, p.nominal + sl] }
      if (nCard.get(`${p.up}|${p.card}`)! > 1) return [p.nominal, p.nominal]
      const x0 = bx.get(p.card)!, w = bw.get(p.card)!
      if (size.get(p.card)!.n) {
        // a card with chips: only where no chip of this edge is linked, and clear of the header's tone bar
        return [x0 + 22, x0 + w - 22]
      }
      return [x0 + 20, x0 + w - 20]
    }
    for (const h of H) {
      const u = ports.find((p) => p.hop === h && p.up)!, l = ports.find((p) => p.hop === h && !p.up)!
      const [u0, u1] = range(u), [l0, l1] = range(l)
      const lo = Math.max(u0, l0), hi = Math.min(u1, l1)
      if (lo > hi + 0.01) continue
      const x = u.nominal >= l0 && u.nominal <= l1 ? u.nominal : l.nominal >= u0 && l.nominal <= u1 ? l.nominal : (lo + hi) / 2
      const crossN = (a: number, b: number) => {
        let n = 0
        for (const h2 of H) {
          if (h2 === h) continue
          const a2 = ports.find((q) => q.hop === h2 && q.up)!.nominal, b2 = ports.find((q) => q.hop === h2 && !q.up)!.nominal
          if ((a - a2) * (b - b2) < 0 || ((a - a2) * (b - b2) === 0 && a !== a2 && (b - a2) * (a - a2) < 0)) n++
        }
        return n
      }
      if (crossN(x, x) > crossN(u.nominal, l.nominal)) continue
      u.nominal = l.nominal = x
      u.other = l.other = x
    }
    for (const up of [true, false]) {
      const side = ports.filter((p) => p.up === up).sort((p, q) => p.nominal - q.nominal || p.other - q.other)
      let i = 0
      while (i < side.length) {
        let j = i + 1
        while (j < side.length && side[i].card && side[j].card === side[i].card && side[j].nominal - side[j - 1].nominal < PITCH) j++
        const cl = side.slice(i, j).sort((p, q) => p.other - q.other)
        const c = cl.reduce((a, p) => a + p.nominal, 0) / cl.length
        cl.forEach((p, k) => { p.x = Math.round(c + (k - (cl.length - 1) / 2) * PITCH) })
        i = j
      }
    }
    // an upper and a lower port of two links at the same x would read as one line through the channel: nudge a
    // card port aside (a corridor slot only when both are slots; the next channel then starts from the new x)
    const near = (a: number, b: number, d: number) => Math.abs(a - b) < d
    const clash = (p: Port, x: number) => ports.some((q) => q !== p && q.hop.link !== p.hop.link && near(q.x, x, q.up === p.up ? 4 : 3))
    // a nudge never passes the next port on its edge (that would swap two links: a crossing)
    const between = (t: Port, x: number) => ports.every((o) => o === t || o.up !== t.up || (o.x < t.x ? o.x < x : o.x > t.x ? o.x > x : true))
    const nudge = (t: Port) => {
      for (const dx of [5, -5, 9, -9, 13, -13]) {
        if (clash(t, t.x + dx) || !between(t, t.x + dx)) continue
        t.x += dx
        if (!t.card) bx.set(t.up ? t.hop.fa : t.hop.ta, t.x)
        return true
      }
      return false
    }
    for (const p of ports) {
      if (p.up) continue
      const q = ports.find((u) => u.up && u.hop.link !== p.hop.link && near(u.x, p.x, 3))
      if (!q) continue
      const first = p.card || !q.card ? p : q
      // a corridor slot on the upper edge was placed by the channel above: only lower ports and card ports move
      const second = first === p ? (q.card ? q : null) : p
      if (!nudge(first) && second) nudge(second)
    }
    for (const p of ports) portX.set(`${p.hop.link}|${r}|${p.up ? 'u' : 'l'}`, p.x)
  })

  // ---- tracks per channel: a link that changes x runs down, across on its own track, then down again. Among
  // links going right the one starting further right turns first (upper track); going left, mirrored. Links
  // whose spans do not meet may share a track.
  type GS = { link: string; x1: number; x2: number; track: number }
  const chan: GS[][] = gapS.map((H, r) => H.map((h) => ({ link: h.link, x1: portX.get(`${h.link}|${r}|u`)!, x2: portX.get(`${h.link}|${r}|l`)!, track: -1 })))
  const nTracks = chan.map((G) => {
    const bent = G.filter((s) => Math.abs(s.x1 - s.x2) >= 0.5)
    const meets = (p: GS, q: GS) => Math.min(p.x1, p.x2) - 2 <= Math.max(q.x1, q.x2) && Math.min(q.x1, q.x2) - 2 <= Math.max(p.x1, p.x2)
    const level = (xs: GS[]) => {
      xs.forEach((s, i) => { let t = 0; for (let j = 0; j < i; j++) if (meets(xs[j], s)) t = Math.max(t, xs[j].track + 1); s.track = t })
      return xs.reduce((m, s) => Math.max(m, s.track + 1), 0)
    }
    const rights = bent.filter((s) => s.x2 > s.x1).sort((p, q) => q.x1 - p.x1 || q.x2 - p.x2)
    const lefts = bent.filter((s) => s.x2 < s.x1).sort((p, q) => p.x1 - q.x1 || p.x2 - q.x2)
    const nr = level(rights), nl = level(lefts)
    if (rights.some((p) => lefts.some((q) => meets(p, q)))) { for (const q of lefts) q.track += nr; return nr + nl }
    return Math.max(nr, nl)
  })

  // ---- y: bands top to bottom; channels as tall as their tracks need
  const lineLayer = lines.map((ids) => cardById.get(ids.find((id) => !isDummy(id))!)!.layer)
  const chanH = nTracks.map((n, r) => {
    const need = n ? 2 * STUB + (n - 1) * TRACK : 0
    return lineLayer[r] === lineLayer[r + 1] ? Math.max(LINE_GAP, need) : Math.max(2 * PB + BAND_GAP, need)
  })
  const lineH = lines.map((_, i) => tierH[lineTier[i]])
  // bands: runs of lines of one layer; a band is at least as tall as its label needs
  const groups: { L: number; li: number; lj: number; extra: number }[] = []
  for (let li = 0; li < lines.length;) {
    let lj = li
    while (lj + 1 < lines.length && lineLayer[lj + 1] === lineLayer[li]) lj++
    let content = 0
    for (let k = li; k <= lj; k++) content += lineH[k] + (k < lj ? chanH[k] : 0)
    const minH = wide ? 72 : Math.ceil(textW(layerLabel(g, lineLayer[li]), 600, 11, 'sans') + 46)
    groups.push({ L: lineLayer[li], li, lj, extra: Math.max(0, minH - content - 2 * PB) })
    li = lj + 1
  }
  const lineY: number[] = []
  const bands: Lay['layers'] = []
  let height = INSET
  {
    let top = INSET
    groups.forEach((G, gi) => {
      let yy = top + PB + Math.floor(G.extra / 2)
      for (let k = G.li; k <= G.lj; k++) { lineY[k] = yy; yy += lineH[k] + (k < G.lj ? chanH[k] : 0) }
      const bottom = yy + PB + Math.ceil(G.extra / 2)
      bands.push({ id: G.L, label: layerLabel(g, G.L), x: INSET, w: W - 2 * INSET, y: top, h: bottom - top, count: layerCount(v, G.L) })
      height = bottom
      const nx = groups[gi + 1]
      // the channel to the next band spans this band's bottom padding, the gap and the next band's top padding
      if (nx) top = Math.max(bottom + BAND_GAP, yy + chanH[G.lj] - PB - Math.floor(nx.extra / 2))
    })
    height += INSET + 2
  }
  boxes.forEach((b) => { b.y = lineY[S.lineOf.get(b.id)!] })

  // ---- paths
  const trackY = (r: number, t: number) => {
    const top = lineY[r] + lineH[r], bot = lineY[r + 1]
    return Math.round(top + (bot - top - (nTracks[r] - 1) * TRACK) / 2 + t * TRACK)
  }
  const chanOf = new Map<string, GS>()
  chan.forEach((G, r) => G.forEach((s) => chanOf.set(`${s.link}|${r}`, s)))
  const paths: Lay['paths'] = []
  const polys: Pt[][] = []
  let straight = 0
  for (const k of links) {
    const chain = S.chains.get(k.link.id)
    if (!chain) continue
    const la = S.lineOf.get(k.a)!
    const pts: Pt[] = []
    let bent = false
    for (let i = 0; i < chain.length - 1; i++) {
      const r = la + i
      const s = chanOf.get(`${k.link.id}|${r}`)!
      pts.push([s.x1, lineY[r] + lineH[r]])
      if (Math.abs(s.x1 - s.x2) >= 0.5) {
        const ty = trackY(r, s.track)
        pts.push([s.x1, ty], [s.x2, ty])
        bent = true
      }
      pts.push([s.x2, lineY[r + 1]])
      if (i < chain.length - 2) pts.push([s.x2, lineY[r + 1] + lineH[r + 1]])   // down the corridor of the next line
    }
    const { d, p } = pathOf(pts)
    if (!bent) straight++
    polys.push(p)
    const { mid, gap } = labelSpot(p)
    paths.push({ link: k.link, d, a: p[0], b: p[p.length - 1], mid, gap })
  }
  return {
    boxes, ranks: lines.map((ids) => ids.filter((id) => !isDummy(id))), segs: [], paths,
    width: W, height, layers: bands, scale, crossings: countCrossings(polys), straight, cls: `td-grid ${wide ? 'td-lc' : 'td-ls'}`,
  }
}

// ---------------------------------------------------------------- stack (phone): one centred column
const S_HEAD = 30        // band header strip (label centred)
const S_GAP = 14         // between two cards
const S_PB = 10          // band bottom padding
const S_BAND_GAP = 10
const S_TRACK = 6
const S_STUB = 8
const S_MINW = 176
const S_MAXW = 380

function stackLayout(g: Graph, v: View, W0: number, T: ReturnType<typeof tiersOf>, links: LK[]): Lay {
  const { R, present, rankOf } = T
  const rowsOf = (id: string) => v.rows.get(id) || []
  const cardById = new Map(v.cards.map((c) => [c.id, c]))
  const order: string[][] = Array.from({ length: R }, () => [])
  for (const c of v.cards) order[rankOf(c)].push(c.id)
  const rowOrder = new Map<string, string[]>()
  for (const c of v.cards) if (rowsOf(c.id).length) rowOrder.set(c.id, rowsOf(c.id).map((x) => x.id))
  const semCard = new Map<string, number>(), semRow = new Map<string, number>()
  v.cards.forEach((c, i) => semCard.set(c.id, i))
  for (const c of v.cards) rowsOf(c.id).forEach((x, i) => semRow.set(x.id, i))
  const HH = new Map<string, number>(), HC = new Map<string, number>()
  for (const c of v.cards) {
    const hh = CARD_H + (portsOf(v, c)?.length ? PORTS_H : 0) + extraH(c), n = rowsOf(c.id).length
    HH.set(c.id, hh)
    HC.set(c.id, n ? hh + 5 + n * ROW_H + 7 : hh)
  }
  const headHOf = (c: GNode) => HH.get(c.id)!
  const hOf = (c: GNode) => HC.get(c.id)!
  // bands: one per layer present (its tiers stacked)
  const layerOfTier = (r: number) => (order[r][0] ? cardById.get(order[r][0])!.layer : -1)

  // y of every card and anchor for the current order
  const placeY = () => {
    const cy = new Map<string, number>(), ay = new Map<string, number>()
    let y = INSET
    let prevLayer = -2
    for (let r = 0; r < R; r++) {
      if (!order[r].length) continue
      const L = layerOfTier(r)
      if (L !== prevLayer) { if (prevLayer !== -2) y += S_PB - S_GAP + S_BAND_GAP; y += S_HEAD; prevLayer = L }
      for (const id of order[r]) {
        const c = cardById.get(id)!
        cy.set(id, y)
        const ro = rowOrder.get(id) || []
        const hh = headHOf(c)
        ay.set(id, y + (ro.length ? hh / 2 + 2 : hOf(c) / 2))
        ro.forEach((rid, i) => ay.set(rid, y + hh + 5 + i * ROW_H + ROW_H / 2))
        y += hOf(c) + S_GAP
      }
    }
    return { cy, ay, end: y - S_GAP + S_PB }
  }
  // intervals on the column's sides: same side + overlapping but not nested = one crossing
  type IV = { k: LK; lo: number; hi: number; side: 0 | 1; track: number }
  const shared: { ins: number[]; outs: number[]; pitch: number }[] = []
  {
    const at = new Map<string, { ins: number[]; outs: number[] }>()
    const get = (id: string) => { if (!at.has(id)) at.set(id, { ins: [], outs: [] }); return at.get(id)! }
    links.forEach((k, i) => { get(k.fa).outs.push(i); get(k.ta).ins.push(i) })
    at.forEach((gr, id) => {
      const m = gr.ins.length + gr.outs.length
      if (m < 2) return
      const room = cardById.has(id) && !rowOrder.has(id) ? 40 : 26
      shared.push({ ...gr, pitch: Math.min(8, room / (m - 1)) })
    })
  }
  // all on typed arrays: this runs for every candidate order
  const nL = links.length
  const LO = new Float64Array(nL), HI = new Float64Array(nL), SIDE = new Int8Array(nL), TRK = new Int16Array(nL)
  const DONE = new Uint8Array(nL), XN = new Int32Array(nL), XA = new Int32Array(Math.max(1, nL * nL))
  const ID = Array.from({ length: nL }, (_, i) => i)
  const near = (i: number, j: number) => LO[i] - 10 < HI[j] && LO[j] - 10 < HI[i]
  const route = (full = false) => {
    const { ay } = placeY()
    for (let i = 0; i < nL; i++) { LO[i] = ay.get(links[i].fa)!; HI[i] = ay.get(links[i].ta)! }
    // ends sharing an anchor spread apart so the shorter link nests inside the longer one
    for (const gr of shared) {
      const ins = gr.ins.length > 1 ? [...gr.ins].sort((p, q) => LO[q] - LO[p]) : gr.ins
      const outs = gr.outs.length > 1 ? [...gr.outs].sort((p, q) => HI[q] - HI[p]) : gr.outs
      const m = ins.length + outs.length
      for (let i = 0; i < ins.length; i++) HI[ins[i]] += Math.round((i - (m - 1) / 2) * gr.pitch)
      for (let i = 0; i < outs.length; i++) LO[outs[i]] += Math.round((ins.length + i - (m - 1) / 2) * gr.pitch)
    }
    // same side + overlapping but not nested = one crossing
    XN.fill(0)
    for (let i = 0; i < nL; i++) {
      const li = LO[i], hi = HI[i]
      for (let j = i + 1; j < nL; j++) {
        const lj = LO[j], hj = HI[j]
        if (li < hj && lj < hi && !((li <= lj && hj <= hi) || (lj <= li && hi <= hj))) { XA[i * nL + XN[i]++] = j; XA[j * nL + XN[j]++] = i }
      }
    }
    // sides: longest first to the side with fewer crossings (then the emptier side), then single flips while
    // they remove crossings (each flip is judged on the link's own crossing partners)
    DONE.fill(0)
    const byLen = ID.slice().sort((p, q) => (HI[q] - LO[q]) - (HI[p] - LO[p]))
    for (const i of byLen) {
      let c0 = 0, c1 = 0, n0 = 0, n1 = 0
      for (let k = 0; k < XN[i]; k++) { const j = XA[i * nL + k]; if (DONE[j]) { if (SIDE[j]) c1++; else c0++ } }
      for (let j = 0; j < nL; j++) if (DONE[j] && near(j, i)) { if (SIDE[j]) n1++; else n0++ }
      SIDE[i] = c0 * 100 + n0 <= c1 * 100 + n1 ? 0 : 1
      DONE[i] = 1
    }
    let cur = 0
    for (let i = 0; i < nL; i++) for (let k = 0; k < XN[i]; k++) { const j = XA[i * nL + k]; if (j > i && SIDE[i] === SIDE[j]) cur++ }
    for (let pass = 0; pass < 6 && cur > 0; pass++) {
      let any = false
      for (let i = 0; i < nL; i++) {
        let same = 0, other = 0
        for (let k = 0; k < XN[i]; k++) { if (SIDE[XA[i * nL + k]] === SIDE[i]) same++; else other++ }
        if (other < same) { SIDE[i] = 1 - SIDE[i]; cur += other - same; any = true }
      }
      if (!any) break
    }
    // tracks: shorter links inside (closer to the cards); links that meet never share a track
    const nT = [0, 0]
    const byShort = byLen.slice().reverse()
    for (const s of [0, 1]) {
      const xs = byShort.filter((i) => SIDE[i] === s)
      for (let a = 0; a < xs.length; a++) {
        let t = 0
        for (let b = 0; b < a; b++) if (near(xs[b], xs[a])) t = Math.max(t, TRK[xs[b]] + 1)
        TRK[xs[a]] = t
        nT[s] = Math.max(nT[s], t + 1)
      }
    }
    const ivs: IV[] = full ? links.map((k, i) => ({ k, lo: LO[i], hi: HI[i], side: SIDE[i] as 0 | 1, track: TRK[i] })) : []
    return { ivs, crossings: cur, nT }
  }
  // order: start from the best of a few tidy orders per tier (by its links reversed: links between two groups only
  // avoid each other in side corridors when they nest; by its links; natural; reversed natural), and from plain
  // barycentre sweeps; then single moves of cards and of linked rows under a fixed budget. Best = fewest crossings,
  // then the narrowest corridors, then the most natural order (rows A..F weigh most; a line reads as well reversed).
  const linkedRows = new Set(links.flatMap((k) => [k.fa, k.ta]))
  const cost = () => {
    const r = route()
    let s = 0
    for (const ids of order) s += Math.min(inv(ids, semCard), inv([...ids].reverse(), semCard))
    rowOrder.forEach((ro) => { s += 4 * inv(ro, semRow) })
    return { c: r.crossings, t: Math.max(r.nT[0], r.nT[1]), s }
  }
  type C3 = { c: number; t: number; s: number }
  const lt = (a: C3, b: C3) => a.c < b.c || (a.c === b.c && (a.t < b.t || (a.t === b.t && a.s < b.s)))
  const snap = () => ({ o: order.map((x) => [...x]), r: new Map([...rowOrder].map(([k, x]) => [k, [...x]])) })
  const restore = (st: ReturnType<typeof snap>) => {
    st.o.forEach((x, i) => { order[i] = [...x] })
    st.r.forEach((x, k) => rowOrder.set(k, [...x]))
  }
  const bary = (r: number, down: boolean, rev = false) => {
    const { ay } = placeY()
    const key = (id: string) => {
      let s = 0, n = 0
      for (const k of links) {
        if (k.b === id && (down || r === R - 1)) { s += ay.get(k.fa)!; n++ }
        else if (k.a === id && (!down || r === 0)) { s += ay.get(k.ta)!; n++ }
      }
      return n ? (rev ? -s / n : s / n) : undefined
    }
    return permuteKeyed(order[r], key)
  }
  const start = snap()
  let best = cost()
  for (let pass = 0; pass < 2; pass++) {
    for (let r = 0; r < R; r++) {
      if (order[r].length < 2) continue
      const nat = [...order[r]].sort((p, q) => semCard.get(p)! - semCard.get(q)!)
      const cands = [bary(r, true, true), bary(r, true), nat, [...nat].reverse()]
      let pick = order[r]
      for (const cand of cands) {
        order[r] = cand
        const c = cost()
        if (lt(c, best)) { best = c; pick = cand }
      }
      order[r] = pick
    }
  }
  let bestSt = snap()
  if (best.c > 0) {
    restore(start)
    for (let it = 0; it < 4; it++) for (let r = 0; r < R; r++) order[r] = bary(r, it % 2 === 0)
    const c = cost()
    if (lt(c, best)) { best = c; bestSt = snap() }
  }
  restore(bestSt)
  // budget: up to 700 candidates while crossings are left, at most 120 more once there are none
  let budget = best.c > 0 ? 700 : 120
  const spend = () => { budget--; if (best.c === 0 && budget > 120) budget = 120 }
  for (let pass = 0; pass < 4 && budget > 0; pass++) {
    let any = false
    const tryList = (get: () => string[], set: (xs: string[]) => void, only?: Set<string>) => {
      for (const x of [...get()]) {
        if (budget <= 0) return
        if (only && !only.has(x)) continue
        const xs = get()
        const i = xs.indexOf(x)
        let bestXs: string[] | null = null
        for (let j = 0; j < xs.length && budget > 0; j++) {
          if (j === i) continue
          set(moved(xs, x, j))
          spend()
          const c = cost()
          if (lt(c, best)) { best = c; bestXs = get() }
        }
        set(bestXs || xs)
        if (bestXs) any = true
      }
    }
    for (let r = 0; r < R; r++) if (order[r].length > 1) tryList(() => order[r], (xs) => { order[r] = xs })
    if (best.c > 0 || pass > 0) for (const id of rowOrder.keys()) if (rowOrder.get(id)!.length > 1) tryList(() => rowOrder.get(id)!, (xs) => rowOrder.set(id, xs), linkedRows)
    if (!any) break
  }

  // geometry: the column as wide as the corridors leave
  const inner = W0 - 2 * INSET
  const column = () => {
    const rt = route(true)
    const pitch = Math.max(rt.nT[0], rt.nT[1]) > 4 ? S_TRACK - 1 : S_TRACK
    const corr = (n: number) => (n ? S_STUB + (n - 1) * pitch + 6 : 8)
    const side = Math.max(corr(rt.nT[0]), corr(rt.nT[1]))
    return { rt, pitch, side, cardW: Math.min(S_MAXW, inner - 2 * side) }
  }
  let col = column()
  // a baseband faceplate too wide for the column wraps onto two lines: its header grows by one line
  const P2 = 16
  const plateW = (c: GNode) => {
    const ps = portsOf(v, c) || []
    let w = 16
    for (const [gname, k] of [['TN', 'tnport'], ['SYNC', 'syncport'], ['RI', 'riport']] as const) {
      const xs = ps.filter((p) => p.kind === k)
      if (!xs.length) continue
      w += textW(gname, 600, 8.5, 'mono') + gname.length * 0.5 + 6
      for (const p of xs) w += 4 + 8 + (k === 'syncport' ? 0 : textW(p.label.replace(/^TN_?/, ''), 600, 9, 'mono'))
    }
    return w
  }
  const plated = v.cards.filter((c) => portsOf(v, c)?.length)
  const plate2 = plated.some((c) => plateW(c) > Math.max(col.cardW, S_MINW) - 24)
  if (plate2) {
    for (const c of plated) { HH.set(c.id, HH.get(c.id)! + P2); HC.set(c.id, HC.get(c.id)! + P2) }
    col = column()
  }
  const { cy, end } = placeY()
  const { rt, pitch, side } = col
  let cardW = col.cardW
  let W = W0
  if (cardW < S_MINW) { cardW = S_MINW; W = Math.ceil(S_MINW + 2 * side + 2 * INSET) }
  const scale = W > W0 ? Math.max(MIN_SCALE, W0 / W) : 1
  const x0 = Math.round((W - cardW) / 2)
  const boxes = new Map<string, Box>()
  for (const c of v.cards) {
    const ro = rowOrder.get(c.id) || []
    const byId = new Map(rowsOf(c.id).map((n) => [n.id, n]))
    const hh = headHOf(c)
    const rows = ro.map((rid, i) => ({ n: byId.get(rid)!, y: hh + 5 + i * ROW_H, h: ROW_H }))
    boxes.set(c.id, { id: c.id, node: c, rows, rank: rankOf(c), layer: c.layer, w: cardW, h: hOf(c), x: x0, y: cy.get(c.id)!, ports: portsOf(v, c), headH: hh })
  }
  const paths: Lay['paths'] = []
  const polys: Pt[][] = []
  for (const iv of rt.ivs) {
    const xe = iv.side === 0 ? x0 : x0 + cardW
    const tx = iv.side === 0 ? x0 - S_STUB - iv.track * pitch : x0 + cardW + S_STUB + iv.track * pitch
    const { d, p } = pathOf([[xe, iv.lo], [tx, iv.lo], [tx, iv.hi], [xe, iv.hi]])
    polys.push(p)
    const { mid, gap } = labelSpot(p)
    paths.push({ link: iv.k.link, d, a: p[0], b: p[p.length - 1], mid, gap })
  }
  // bands
  const bands: Lay['layers'] = []
  for (const L of present) {
    const ids = v.cards.filter((c) => c.layer === L).map((c) => c.id)
    const top = Math.min(...ids.map((id) => cy.get(id)!)) - S_HEAD
    const bot = Math.max(...ids.map((id) => cy.get(id)! + boxes.get(id)!.h)) + S_PB
    bands.push({ id: L, label: layerLabel(g, L), x: INSET, w: W - 2 * INSET, y: top, h: bot - top, count: layerCount(v, L) })
  }
  return {
    boxes, ranks: order, segs: [], paths, width: W, height: Math.ceil(end + INSET + 2), layers: bands, scale,
    crossings: countCrossings(polys), straight: 0, cls: plate2 ? 'td-stack td-p2' : 'td-stack',
  }
}
