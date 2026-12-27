// Chains layout: the Radio and Cells lanes form a table with one horizontal band per radio chain
// (RI port → radio unit → sector / carriers → cells); Core, Transport and Baseband form a block of stacks that all
// start on one top line. Cards never move to suit the links: every card in a column has the column's width, the
// cards of a band share the band's top line, bands are ordered like the RI ports that feed them. The links adapt:
// a port slides along its row (or card header) when that makes the link one straight line, otherwise the link
// jogs once in the gutter on a track of its own (ordered so tracks do not cross).
import { uniq } from './model'
import type { GNode, Graph, VLink, View } from './model'
import { headNeed, HEAD, SIDE, PAD_Y, CARD_H, CARD_H_DENSE, PORTS_H, ROW_H, ROWS_PAD, GAP_Y, DENSE_AT, extraH } from './geom'
import type { Box, Lay } from './geom'
import '../../styles/topo-chains.css'

const SPLIT = 3              // layers from here on (Radio, Cells) are laid out in bands
const BAND_GAP = 32          // between two bands; the divider runs through the middle
const STUB = 12, TRACK = 8, PORT_PITCH = 8
const CLEAR = 10             // a link passing a column keeps this far from its cards
const SLIDE_ROW = 11         // how far a port may leave its row centre to make a link straight
const SLIDE_HEAD = 22        // ... or its card header centre

type End = { box: string; anchor: string; side: 'L' | 'R'; c: number; y: number; s: number; pitch: number; grp: End[]; other?: End }
type NL = { link: VLink; a: string; b: string; fa: string; ta: string; ra: number; rb: number; A: End; B: End; band: number; cor: number | null; loop: boolean }
type Piece = { n: NL; g: number; y1: number; y2: number; key: string; track: number; x: number }

// keyed items take the keyed slots in key order; items without a key stay where they are
function permuteKeyed(xs: string[], key: (x: string) => number | undefined) {
  const slots: number[] = [], keyed: { x: string; k: number; i: number }[] = []
  xs.forEach((x, i) => { const k = key(x); if (k !== undefined) { slots.push(i); keyed.push({ x, k, i }) } })
  keyed.sort((p, q) => p.k - q.k || p.i - q.i)
  const out = [...xs]
  slots.forEach((s, j) => { out[s] = keyed[j].x })
  return out
}
const inversions = (xs: string[], sem: Map<string, number>) => {
  let c = 0
  const ks = xs.filter((x) => sem.has(x)).map((x) => sem.get(x)!)
  for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) if (ks[i] > ks[j]) c++
  return c
}

export function layoutChains(g: Graph, v: View, width: number): Lay {
  // ---- columns: layer, then the longest chain of in-layer links inside it (radio → sector in Expanded)
  const cardIds = new Set(v.cards.map((c) => c.id))
  const layerOf = (id: string) => v.byId.get(v.unit(id))?.layer ?? 0
  const sub = new Map<string, number>(v.cards.map((c) => [c.id, 0]))
  const inLayer0 = v.links.map((l) => [v.unit(l.from), v.unit(l.to)]).filter(([a, b]) => a !== b && cardIds.has(a) && cardIds.has(b) && layerOf(a) === layerOf(b))
  // drop the links that close a cycle (a radio chained back to itself must not add columns)
  const outs = new Map<string, string[]>()
  for (const [a, b] of inLayer0) { if (!outs.has(a)) outs.set(a, []); outs.get(a)!.push(b) }
  const state = new Map<string, number>(), back = new Set<string>()
  const dfs = (a: string) => {
    state.set(a, 1)
    for (const b of outs.get(a) || []) {
      if (state.get(b) === 1) back.add(a + '\n' + b)
      else if (!state.has(b)) dfs(b)
    }
    state.set(a, 2)
  }
  for (const c of v.cards) if (!state.has(c.id)) dfs(c.id)
  const inLayer = inLayer0.filter(([a, b]) => !back.has(a + '\n' + b))
  for (let it = 0; it < v.cards.length; it++) {
    let changed = false
    for (const [a, b] of inLayer) if (sub.get(b)! < sub.get(a)! + 1 && sub.get(a)! < 6) { sub.set(b, sub.get(a)! + 1); changed = true }
    if (!changed) break
  }
  const present = uniq(v.cards.map((c) => c.layer)).sort((a, b) => a - b)
  const offset = new Map<number, number>()
  let acc = 0
  for (const L of present) { offset.set(L, acc); acc += Math.max(...v.cards.filter((c) => c.layer === L).map((c) => sub.get(c.id)!)) + 1 }
  const R = Math.max(acc, 1)
  const rankOf = (c: GNode) => offset.get(c.layer)! + sub.get(c.id)!
  const firstRight = present.find((L) => L >= SPLIT)
  const FR = firstRight === undefined ? R : offset.get(firstRight)!     // first column of the band table

  // ---- boxes: natural sizes, one width per column
  const W = Math.max(width, 200)
  const avail = W - 2 * SIDE
  const k = W < 1150 || (R > 5 && W < 1400) ? 0.92 : 1
  const natural = (c: GNode) => {
    const base = Math.round(k * (c.kind === 'baseband' ? 236 : (v.rows.get(c.id) || []).length ? 212 : 186))
    return c.layer === 4 && !(v.rows.get(c.id) || []).length ? Math.max(base, Math.min(248, Math.ceil(headNeed(c)))) : base
  }
  const perRank = new Map<number, number>()
  for (const c of v.cards) perRank.set(rankOf(c), (perRank.get(rankOf(c)) || 0) + 1)
  const boxes = new Map<string, Box>()
  const cols: string[][] = Array.from({ length: R }, () => [])
  for (const c of v.cards) {
    const r = rankOf(c)
    const rows = v.rows.get(c.id) || []
    const ports = c.kind === 'baseband' ? (v.allRows.get(c.id) || []).filter((x) => ['tnport', 'riport', 'syncport'].includes(x.kind)) : undefined
    const dense = !rows.length && r < FR && (perRank.get(r) || 0) > DENSE_AT
    const headH = (dense ? CARD_H_DENSE : CARD_H) + (ports?.length ? PORTS_H : 0) + extraH(c, dense)
    const rb = rows.map((n, i) => ({ n, y: headH + ROWS_PAD - 2 + i * ROW_H, h: ROW_H }))
    const h = rows.length ? headH + ROWS_PAD - 2 + rows.length * ROW_H + ROWS_PAD : headH
    boxes.set(c.id, { id: c.id, node: c, rows: rb, rank: r, layer: c.layer, w: 0, h, x: 0, y: 0, dense, ports, headH })
    cols[r].push(c.id)
  }
  const B = (id: string) => boxes.get(id)!
  let colW = cols.map((ids) => Math.max(150, ...ids.map((id) => natural(B(id).node!))))

  // ---- links, left to right; each end is a row id or the card id (its header)
  const rowsOf = new Map<string, string[]>()
  boxes.forEach((b) => { if (b.rows.length) rowsOf.set(b.id, b.rows.map((x) => x.n.id)) })
  const hasRow = (bid: string, id: string) => (rowsOf.get(bid) || []).includes(id)
  const NLs: NL[] = []
  for (const l of v.links) {
    let a = v.unit(l.from), b = v.unit(l.to), fa = l.from, ta = l.to
    if (!boxes.has(a) || !boxes.has(b)) continue
    if (B(a).rank > B(b).rank) { [a, b] = [b, a]; [fa, ta] = [ta, fa] }
    fa = hasRow(a, fa) ? fa : a
    ta = hasRow(b, ta) ? ta : b
    const ra = B(a).rank, rb = B(b).rank
    const blank = (): End => ({ box: '', anchor: '', side: 'L', c: 0, y: 0, s: 0, pitch: 0, grp: [] })
    NLs.push({ link: l, a, b, fa, ta, ra, rb, A: blank(), B: blank(), band: -1, cor: null, loop: ra === rb })
  }

  // ---- order of the left block: cards in every column and rows in every card, fewest crossings first, then
  // the natural order. Links that pass a column run below its stack, so their stand-ins sit at the end.
  const pos = new Map<string, number>()
  const dum: string[][] = Array.from({ length: R }, () => [])
  const lg: { fa: string; ta: string }[][] = Array.from({ length: R }, () => [])
  for (const n of NLs) {
    if (n.ra >= FR || n.loop) continue
    const chain = [n.fa]
    const last = n.rb < FR ? n.rb : FR - 1
    for (let r = n.ra + 1; r <= last; r++) {
      if (r === n.rb) chain.push(n.ta)
      else { const d = `d:${n.link.id}:${r}`; dum[r].push(d); chain.push(d) }
    }
    for (let i = 0; i + 1 < chain.length; i++) lg[n.ra + i].push({ fa: chain[i], ta: chain[i + 1] })
  }
  const posCol = (r: number) => {
    let i = 0
    for (const id of cols[r]) { pos.set(id, i++); for (const x of rowsOf.get(id) || []) pos.set(x, i++) }
    for (const d of dum[r]) pos.set(d, i++)
  }
  for (let r = 0; r < R; r++) posCol(r)
  const semC = new Map<string, number>(), semR = new Map<string, number>()
  cols.forEach((ids) => ids.forEach((id, i) => semC.set(id, i)))
  rowsOf.forEach((ro) => ro.forEach((x, i) => semR.set(x, i)))
  const linkedL = new Set(lg.flat().flatMap((p) => [p.fa, p.ta]))
  const crossL = (r: number) => {
    const S = lg[r]
    let c = 0
    for (let i = 0; i < S.length; i++) for (let j = i + 1; j < S.length; j++) {
      const p = S[i], q = S[j]
      if (p.fa === q.fa || p.ta === q.ta) continue
      if ((pos.get(p.fa)! - pos.get(q.fa)!) * (pos.get(p.ta)! - pos.get(q.ta)!) < 0) c++
    }
    return c
  }
  const scoreL = () => {
    let c = 0, s = 0
    for (let r = 0; r + 1 < FR; r++) c += crossL(r)
    for (let r = 0; r < FR; r++) { s += inversions(cols[r], semC); for (const id of cols[r]) s += inversions(rowsOf.get(id) || [], semR) }
    return { c, s }
  }
  const better = (a: { c: number; s: number }, b: { c: number; s: number }) => a.c < b.c || (a.c === b.c && a.s < b.s)
  if (FR > 1) {
    const snap = () => ({ cols: cols.map((x) => [...x]), dum: dum.map((x) => [...x]), rows: new Map(Array.from(rowsOf, ([kk, x]) => [kk, [...x]] as [string, string[]])) })
    const restore = (st: ReturnType<typeof snap>) => {
      st.cols.forEach((x, r) => { cols[r] = [...x] })
      st.dum.forEach((x, r) => { dum[r] = [...x] })
      st.rows.forEach((x, kk) => rowsOf.set(kk, [...x]))
      for (let r = 0; r < R; r++) posCol(r)
    }
    const sweep = (r: number, down: boolean) => {
      const S = down ? lg[r - 1] : lg[r]
      const sum = new Map<string, number>(), cnt = new Map<string, number>()
      for (const p of S) {
        const mine = down ? p.ta : p.fa, other = down ? p.fa : p.ta
        sum.set(mine, (sum.get(mine) || 0) + pos.get(other)!)
        cnt.set(mine, (cnt.get(mine) || 0) + 1)
      }
      const key = (x: string) => (cnt.get(x) ? sum.get(x)! / cnt.get(x)! : undefined)
      for (const id of cols[r]) { const ro = rowsOf.get(id); if (ro && ro.length > 1) rowsOf.set(id, permuteKeyed(ro, key)) }
      cols[r] = permuteKeyed(cols[r], (id) => {
        let s = 0, n = 0
        for (const a of [id, ...(rowsOf.get(id) || [])]) if (cnt.get(a)) { s += sum.get(a)!; n += cnt.get(a)! }
        return n ? s / n : undefined
      })
      dum[r] = permuteKeyed(dum[r], key)
      posCol(r)
    }
    let best = snap(), bestT = scoreL()
    const consider = () => { const t = scoreL(); if (better(t, bestT)) { bestT = t; best = snap() } }
    const sweeps = (n: number) => {
      for (let it = 0; it < n; it++) {
        if (it % 2 === 0) for (let r = 1; r < FR; r++) sweep(r, true)
        else for (let r = FR - 2; r >= 0; r--) sweep(r, false)
        consider()
      }
    }
    sweeps(8)
    restore(best)
    // single moves: one card, row or stand-in to another slot while that strictly improves the score
    const local = (all: boolean) => {
      for (let pass = 0; pass < 10; pass++) {
        let any = false
        for (let r = 0; r < FR; r++) {
          // a move inside column r only changes the crossings next to r and the order of the list it is in
          const lists: { get: () => string[]; set: (xs: string[]) => void; sem: Map<string, number> | null }[] = [
            { get: () => cols[r], set: (xs) => { cols[r] = xs }, sem: semC },
            { get: () => dum[r], set: (xs) => { dum[r] = xs }, sem: null },
          ]
          for (const id of cols[r]) if ((rowsOf.get(id)?.length || 0) > 1) lists.push({ get: () => rowsOf.get(id)!, set: (xs) => rowsOf.set(id, xs), sem: semR })
          const part = (xs: string[], sem: Map<string, number> | null) => ({ c: (r > 0 ? crossL(r - 1) : 0) + crossL(r), s: sem ? inversions(xs, sem) : 0 })
          for (const L of lists) {
            for (const x of [...L.get()]) {
              const useful = linkedL.has(x) || (rowsOf.get(x) || []).some((y) => linkedL.has(y))
              if (!all && !useful) continue
              const xs = L.get()
              const i = xs.indexOf(x)
              let bs = part(xs, L.sem), bx: string[] | null = null
              for (let j = 0; j < xs.length; j++) {
                if (j === i) continue
                const ys = xs.filter((y) => y !== x)
                ys.splice(j, 0, x)
                L.set(ys); posCol(r)
                const sc = part(ys, L.sem)
                if (better(sc, bs)) { bs = sc; bx = ys }
              }
              L.set(bx || xs); posCol(r)
              if (bx) any = true
            }
          }
        }
        if (!any) break
      }
    }
    local(false)
    consider()
    // move + repair: move one row / card that owns an end of a crossing link to any slot, let the other columns
    // re-sort around it, keep the result when it has fewer crossings (finds the coordinated moves single moves miss)
    const kick = (steps: number) => {
      for (let st = 0; st < steps && bestT.c > 0; st++) {
        restore(best)
        const involved = new Set<string>()
        for (let r = 0; r + 1 < FR; r++) {
          const S = lg[r]
          for (let i = 0; i < S.length; i++) for (let j = i + 1; j < S.length; j++) {
            const p = S[i], q = S[j]
            if (p.fa === q.fa || p.ta === q.ta || (pos.get(p.fa)! - pos.get(q.fa)!) * (pos.get(p.ta)! - pos.get(q.ta)!) >= 0) continue
            for (const x of [p.fa, p.ta, q.fa, q.ta]) involved.add(x)
          }
        }
        const base = snap()
        let found = false
        search: for (let r = 0; r < FR; r++) {
          const lists: { get: () => string[]; set: (xs: string[]) => void; x: string }[] = []
          for (const id of cols[r]) {
            if (involved.has(id)) lists.push({ get: () => cols[r], set: (xs) => { cols[r] = xs }, x: id })
            for (const x of rowsOf.get(id) || []) if (involved.has(x)) lists.push({ get: () => rowsOf.get(id)!, set: (xs) => rowsOf.set(id, xs), x })
          }
          for (const m of lists) {
            const n = m.get().length
            for (let j = 0; j < n; j++) {
              restore(base)
              const xs = m.get()
              if (xs.indexOf(m.x) === j) continue
              const ys = xs.filter((y) => y !== m.x)
              ys.splice(j, 0, m.x)
              m.set(ys)
              posCol(r)
              for (let rr = r - 1; rr >= 0; rr--) sweep(rr, false)
              for (let rr = r + 1; rr < FR; rr++) sweep(rr, true)
              if (scoreL().c < bestT.c) { local(false); consider(); found = true; break search }
            }
          }
        }
        if (!found) break
      }
      restore(best)
    }
    kick(8)
    // last resort: deterministic restarts from shuffled orders
    let seed = 0x2545f491
    const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296 }
    for (let t = 0; t < 4 && bestT.c > 0; t++) {
      for (let r = 0; r < FR; r++) {
        cols[r] = permuteKeyed(cols[r], () => rnd())
        for (const id of cols[r]) { const ro = rowsOf.get(id); if (ro && ro.length > 1) rowsOf.set(id, permuteKeyed(ro, (x) => (linkedL.has(x) ? rnd() : undefined))) }
        posCol(r)
      }
      sweeps(4)
      local(false)
      consider()
      kick(3)
    }
    restore(best)
    local(true)
  }

  // ---- bands: the Radio / Cells cards that are linked to each other form one chain
  const rightIds = v.cards.filter((c) => rankOf(c) >= FR).map((c) => c.id)
  const uf = new Map(rightIds.map((id) => [id, id]))
  const root = (x: string): string => { const p = uf.get(x)!; if (p === x) return x; const r = root(p); uf.set(x, r); return r }
  for (const n of NLs) if (n.ra >= FR) { const a = root(n.a), b = root(n.b); if (a !== b) uf.set(b, a) }
  type Band = { ids: string[]; first: number; feed: number; top: number; h: number; cols: string[][]; feeds: string[] }
  const bandBy = new Map<string, Band>()
  const bands: Band[] = []
  rightIds.forEach((id, i) => {
    const r = root(id)
    if (!bandBy.has(r)) { const bd: Band = { ids: [], first: i, feed: Infinity, top: 0, h: 0, cols: [], feeds: [] }; bandBy.set(r, bd); bands.push(bd) }
    bandBy.get(r)!.ids.push(id)
  })
  const bandOf = (id: string) => bandBy.get(root(id))!
  // fed from the column next to the bands first (links from further left pass below that column's stack)
  const feedKey = (n: NL) => (FR - 1 - n.ra) * 10000 + pos.get(n.fa)!
  for (const n of NLs) if (n.ra < FR && n.rb >= FR) {
    const bd = bandOf(n.b)
    bd.feed = Math.min(bd.feed, feedKey(n))
    if (!bd.feeds.includes(n.fa)) bd.feeds.push(n.fa)
  }
  bands.sort((p, q) => p.feed - q.feed || p.first - q.first)
  // the "No cells configured" note joins the first chain when that chain has nothing in its column
  const ph = bands.findIndex((bd) => bd.ids.length === 1 && B(bd.ids[0]).node!.kind === 'placeholder')
  if (ph > 0 && !bands[0].ids.some((id) => B(id).rank === B(bands[ph].ids[0]).rank)) {
    bands[0].ids.push(...bands[ph].ids)
    bands.splice(ph, 1)
  }
  const bandIx = new Map<string, number>()
  bands.forEach((bd, i) => bd.ids.forEach((id) => bandIx.set(id, i)))
  for (const n of NLs) n.band = n.rb >= FR ? bandIx.get(n.b)! : -1
  // rows that feed the bands (RI ports) follow the band order, so the fan of links into the bands never crosses
  for (let r = 0; r < FR; r++) for (const id of cols[r]) {
    const ro = rowsOf.get(id)
    if (!ro || ro.length < 2) continue
    const key = new Map<string, number>()
    for (const n of NLs) if (n.a === id && n.rb >= FR && n.fa !== id && !linkedL.has(n.fa)) {
      const kk = n.band * 1000 + v.cards.findIndex((c) => c.id === n.b) / 1000
      key.set(n.fa, Math.min(key.get(n.fa) ?? Infinity, kk))
    }
    if (key.size > 1) rowsOf.set(id, permuteKeyed(ro, (x) => key.get(x)))
    posCol(r)
  }
  // cards inside a band: each column follows the order of what feeds it
  const idxInBand = new Map<string, number>()
  const srcKey = (n: NL) => {
    if (n.ra < FR) return feedKey(n) / 10000
    const i = idxInBand.get(n.a) ?? 0
    const ro = rowsOf.get(n.a) || []
    return i + (n.fa === n.a ? 0 : (ro.indexOf(n.fa) + 1) / (ro.length + 1))
  }
  for (const bd of bands) {
    bd.cols = Array.from({ length: R }, () => [])
    for (const id of bd.ids) bd.cols[B(id).rank].push(id)
    for (let r = FR; r < R; r++) {
      const sum = new Map<string, number>(), cnt = new Map<string, number>()
      for (const n of NLs) if (B(n.b).rank === r && bandIx.get(n.b) === bandIx.get(bd.ids[0]) && !n.loop) {
        sum.set(n.b, (sum.get(n.b) || 0) + srcKey(n))
        cnt.set(n.b, (cnt.get(n.b) || 0) + 1)
      }
      bd.cols[r] = permuteKeyed(bd.cols[r], (id) => (cnt.get(id) ? sum.get(id)! / cnt.get(id)! : undefined))
      bd.cols[r].forEach((id, i) => idxInBand.set(id, i))
    }
  }
  // final rows in their order
  for (const [id, ro] of rowsOf) {
    const b = B(id)
    const byId = new Map(b.rows.map((x) => [x.n.id, x]))
    b.rows = ro.map((rid, i) => ({ ...byId.get(rid)!, y: b.headH + ROWS_PAD - 2 + i * ROW_H }))
  }

  // ---- vertical: every left column stacks from the top line; bands follow each other from the same line
  const y0 = HEAD + PAD_Y
  for (let r = 0; r < FR; r++) { let y = y0; for (const id of cols[r]) { B(id).y = y; y += B(id).h + GAP_Y } }
  let Y = y0
  for (const bd of bands) {
    bd.top = Y
    let hmax = 0
    for (let r = FR; r < R; r++) {
      let y = Y
      for (const id of bd.cols[r]) { B(id).y = y; y += B(id).h + GAP_Y }
      if (bd.cols[r].length) hmax = Math.max(hmax, y - GAP_Y - Y)
    }
    bd.h = hmax
    Y += hmax + BAND_GAP
  }
  for (let r = FR; r < R; r++) cols[r] = bands.flatMap((bd) => bd.cols[r])

  // ---- ports: the centre of the row / header; a port may slide along its row / header when that makes a link (or
  // one side of it) a straight line. Several links on one port spread along it in the order of their next turn.
  const headC = (b: Box) => ((b.dense ? CARD_H_DENSE : CARD_H) + extraH(b.node, b.dense)) / 2
  const groups = new Map<string, End[]>()
  const mkEnd = (bid: string, anchor: string, side: 'L' | 'R'): End => {
    const b = B(bid)
    const row = b.rows.find((x) => x.n.id === anchor)
    const c = row ? b.y + row.y + row.h / 2 : b.y + headC(b)
    const s = row ? SLIDE_ROW : Math.min(SLIDE_HEAD, headC(b) - 12)
    const e: End = { box: bid, anchor, side, c, y: c, s, pitch: PORT_PITCH, grp: [] }
    const key = `${bid}|${anchor}|${side}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(e)
    e.grp = groups.get(key)!
    return e
  }
  const linkOf = new Map<End, NL>()
  for (const n of NLs) {
    n.A = mkEnd(n.a, n.fa, 'R')
    n.B = mkEnd(n.b, n.ta, n.loop ? 'R' : 'L')
    n.A.other = n.B
    n.B.other = n.A
    linkOf.set(n.A, n); linkOf.set(n.B, n)
  }
  // corridors first: where a long link passes the columns between its ends (clear of their cards, TRACK apart from
  // each other), preferably at a height both ends can slide to, so the whole link is one straight line
  const corUsed: number[][] = Array.from({ length: R }, () => [])
  const freeAt = (n: NL, y: number) => {
    if (y < y0 - 6) return false
    for (let r = n.ra + 1; r < n.rb; r++) {
      for (const id of cols[r]) { const b = B(id); if (y > b.y - CLEAR && y < b.y + b.h + CLEAR) return false }
      for (const c of corUsed[r]) if (Math.abs(c - y) < TRACK) return false
    }
    return true
  }
  const longs = NLs.filter((n) => !n.loop && n.rb - n.ra > 1).sort((p, q) => Math.abs(p.A.c - p.B.c) - Math.abs(q.A.c - q.B.c))
  for (const n of longs) {
    const { A, B: Bn } = n
    const cands = [A.c, Bn.c, A.c - A.s, A.c + A.s, Bn.c - Bn.s, Bn.c + Bn.s]
    const lo = Math.max(A.c - A.s, Bn.c - Bn.s), hi = Math.min(A.c + A.s, Bn.c + Bn.s)
    if (lo <= hi) cands.push(Math.round((lo + hi) / 2))
    let bottom = y0
    for (let r = n.ra + 1; r < n.rb; r++) for (const id of cols[r]) {
      const b = B(id)
      cands.push(b.y - CLEAR - 1, b.y + b.h + CLEAR + 1)
      bottom = Math.max(bottom, b.y + b.h + CLEAR + 1)
    }
    for (let r = n.ra + 1; r < n.rb; r++) for (const c of corUsed[r]) cands.push(c - TRACK, c + TRACK)
    const out = (e: End, y: number) => (Math.abs(y - e.c) <= e.s ? 0 : 1)
    let y: number | null = null, cost = Infinity
    for (const c0 of cands) {
      const c = Math.round(c0)
      if (!freeAt(n, c)) continue
      // ties go to the upstream side: the link runs level from its source and turns once, next to its target
      const cc = (out(A, c) + out(Bn, c)) * 1000 + Math.abs(c - A.c) * 1.01 + Math.abs(c - Bn.c)
      if (cc < cost) { cost = cc; y = c }
    }
    if (y === null) { y = bottom; while (!freeAt(n, y)) y += TRACK }
    n.cor = y
    for (let r = n.ra + 1; r < n.rb; r++) corUsed[r].push(y)
  }
  // spread shared ports in the order of where each link turns next (its corridor, else its other end)
  const hop = (e: End) => { const n = linkOf.get(e)!; return n.cor ?? e.other!.c }
  groups.forEach((G) => {
    if (G.length < 2) return
    G.sort((p, q) => hop(p) - hop(q) || B(p.other!.box).rank - B(q.other!.box).rank || p.other!.c - q.other!.c)
    const room = G[0].anchor === G[0].box ? 2 * headC(B(G[0].box)) : ROW_H
    const pitch = Math.max(4, Math.min(PORT_PITCH, (room - 10) / (G.length - 1)))
    G.forEach((e, i) => { e.pitch = pitch; e.y = e.c + Math.round((i - (G.length - 1) / 2) * pitch) })
  })
  const rangeOf = (e: End): [number, number] => {
    let lo = e.c - e.s, hi = e.c + e.s
    const i = e.grp.indexOf(e)
    if (i > 0) lo = Math.max(lo, e.grp[i - 1].y + e.pitch)
    if (i + 1 < e.grp.length) hi = Math.min(hi, e.grp[i + 1].y - e.pitch)
    return [Math.ceil(lo), Math.floor(hi)]
  }
  // straighten: a link between neighbouring columns becomes one line when both ports can slide to one height; a
  // long link's port slides to its corridor when it can (that side then needs no turn)
  const order = NLs.filter((n) => !n.loop).sort((p, q) => Math.abs((p.cor ?? p.A.y) - p.B.y) - Math.abs((q.cor ?? q.A.y) - q.B.y))
  for (const n of order) {
    if (n.cor !== null) {
      for (const e of [n.A, n.B]) { const [lo, hi] = rangeOf(e); if (n.cor >= lo && n.cor <= hi) e.y = n.cor }
      continue
    }
    const [l1, h1] = rangeOf(n.A), [l2, h2] = rangeOf(n.B)
    const lo = Math.max(l1, l2), hi = Math.min(h1, h2)
    if (lo > hi) continue
    const y = Math.round(Math.min(hi, Math.max(lo, (n.A.y + n.B.y) / 2)))
    n.A.y = y
    n.B.y = y
  }

  // ---- pieces of every link in every gutter it crosses, and a track for each one that changes height
  const pieces: Piece[] = []
  const pieceOf = new Map<NL, Piece[]>()
  for (const n of NLs) {
    const ps: Piece[] = []
    if (n.loop) {
      ps.push({ n, g: n.ra, y1: n.A.y, y2: n.B.y, key: n.ra >= FR ? `b${n.band}` : 'all', track: 0, x: 0 })
    } else {
      const ys = [n.A.y]
      for (let r = n.ra + 1; r < n.rb; r++) ys.push(n.cor!)
      ys.push(n.B.y)
      for (let i = 0; i + 1 < ys.length; i++) {
        const gg = n.ra + i
        ps.push({ n, g: gg, y1: ys[i], y2: ys[i + 1], key: gg >= FR ? `b${n.band}` : 'all', track: 0, x: 0 })
      }
    }
    pieceOf.set(n, ps)
    pieces.push(...ps)
  }
  // tracks: among links going down the upper one turns further right, among links going up the upper one turns
  // further left; every bent link in a gutter has a track of its own (bands are apart, so each band counts alone)
  const tracks = new Map<string, Piece[]>()
  for (const p of pieces) if (p.y1 !== p.y2) {
    const kk = `${p.g}|${p.key}`
    if (!tracks.has(kk)) tracks.set(kk, [])
    tracks.get(kk)!.push(p)
  }
  const need = Array.from({ length: Math.max(R - 1, 0) }, () => 0)
  const nTracks = new Map<string, number>()
  tracks.forEach((G, kk) => {
    const downs = G.filter((p) => p.y2 > p.y1).sort((p, q) => q.y1 - p.y1 || q.y2 - p.y2)
    const ups = G.filter((p) => p.y2 < p.y1).sort((p, q) => p.y1 - q.y1 || p.y2 - q.y2)
    downs.forEach((p, i) => { p.track = i })
    ups.forEach((p, i) => { p.track = downs.length + i })
    nTracks.set(kk, G.length)
    const gg = G[0].g
    if (gg < R - 1) need[gg] = Math.max(need[gg], 2 * STUB + (G.length - 1) * TRACK)
  })

  // ---- widths: natural card widths, gutters wide enough for their tracks, a little growth when there is room;
  // the canvas scales down to fit narrow screens (never wider than the page)
  let sumW = colW.reduce((a, b) => a + b, 0)
  const minGap = k < 1 ? 36 : 44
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
  const scale = total > avail ? avail / total : 1
  const colX: number[] = []
  let xx = Math.round(SIDE + (total < avail ? (avail - total) / 2 : 0))
  for (let r = 0; r < R; r++) { colX.push(xx); xx += colW[r] + (gaps[r] || 0) }
  boxes.forEach((b) => { b.x = colX[b.rank]; b.w = colW[b.rank] })
  // track x: the tracks of one group sit centred in their gutter
  tracks.forEach((G, kk) => {
    const n = nTracks.get(kk)!, gg = G[0].g
    const xL = colX[gg] + colW[gg], gw = gg < R - 1 ? gaps[gg] : 2 * STUB + (n - 1) * TRACK
    const sp = n > 1 ? Math.min(12, (gw - 2 * STUB) / (n - 1)) : 0
    const t0 = xL + (gw - (n - 1) * sp) / 2
    for (const p of G) p.x = Math.round(t0 + p.track * sp)
  })

  // ---- paths: only H and V moves
  const paths: Lay['paths'] = []
  const polys: [number, number][][] = []
  let straightN = 0
  for (const n of NLs) {
    const ps = pieceOf.get(n)!
    const pts: [number, number][] = [[colX[n.ra] + colW[n.ra], n.A.y]]
    if (n.loop) {
      const p = ps[0]
      const x = p.y1 === p.y2 ? colX[n.ra] + colW[n.ra] + STUB : p.x
      pts.push([x, p.y1], [x, p.y2], [colX[n.ra] + colW[n.ra], p.y2])
    } else {
      for (const p of ps) {
        if (p.y1 !== p.y2) pts.push([p.x, p.y1], [p.x, p.y2])
        pts.push([colX[p.g + 1], p.y2])
        if (p.g + 1 < n.rb) pts.push([colX[p.g + 1] + colW[p.g + 1], p.y2])
      }
    }
    const q: [number, number][] = []
    for (const pt of pts) {
      const last = q[q.length - 1]
      if (last && last[0] === pt[0] && last[1] === pt[1]) continue
      if (q.length >= 2) {
        const pr = q[q.length - 2]
        if ((pr[0] === last[0] && last[0] === pt[0]) || (pr[1] === last[1] && last[1] === pt[1])) q.pop()
      }
      q.push(pt)
    }
    let d = `M${q[0][0]},${q[0][1]}`
    let mid: [number, number] = q[0], gapw = 0, bent = false
    for (let i = 1; i < q.length; i++) {
      const [x1, y1] = q[i - 1], [x2, y2] = q[i]
      if (y1 === y2) { d += ` H${x2}`; if (Math.abs(x2 - x1) > gapw) { gapw = Math.abs(x2 - x1); mid = [(x1 + x2) / 2, y1] } }
      else { d += ` V${y2}`; bent = true }
    }
    if (!bent) straightN++
    polys.push(q)
    paths.push({ link: n.link, d, a: q[0], b: q[q.length - 1], mid, gap: gapw })
  }
  // crossings left on screen: a horizontal piece of one link through a vertical piece of another
  let crossings = 0
  const segsOf = (q: [number, number][]) => {
    const hs: [number, number, number][] = [], vs: [number, number, number][] = []
    for (let i = 1; i < q.length; i++) {
      const [x1, y1] = q[i - 1], [x2, y2] = q[i]
      if (y1 === y2) hs.push([Math.min(x1, x2), Math.max(x1, x2), y1])
      else vs.push([Math.min(y1, y2), Math.max(y1, y2), x1])
    }
    return { hs, vs }
  }
  const sg = polys.map(segsOf)
  for (let i = 0; i < sg.length; i++) for (let j = 0; j < sg.length; j++) {
    if (i === j) continue
    for (const [x1, x2, y] of sg[i].hs) for (const [y1, y2, x] of sg[j].vs) if (x > x1 && x < x2 && y > y1 && y < y2) crossings++
  }

  // ---- lanes, band dividers, canvas size
  let maxY = y0
  boxes.forEach((b) => { maxY = Math.max(maxY, b.y + b.h) })
  for (const q of polys) for (const [, y] of q) maxY = Math.max(maxY, y + 6)
  const height = Math.round(maxY + PAD_Y + 8)
  const layers: Lay['layers'] = present.map((L) => {
    const rs = Array.from({ length: R }, (_, r) => r).filter((r) => v.cards.some((c) => c.layer === L && rankOf(c) === r))
    const x = colX[rs[0]], x2 = colX[rs[rs.length - 1]] + colW[rs[rs.length - 1]]
    return { id: L, label: g.layers.find((y) => y.id === L)?.label || `Layer ${L}`, x, w: x2 - x, count: v.cards.filter((c) => c.layer === L && c.kind !== 'placeholder').reduce((a, c) => a + (c.size || 1), 0) }
  })
  if (FR < R) {
    const bx = colX[FR] - 12, bw = colX[R - 1] + colW[R - 1] + 12 - bx
    bands.forEach((bd, i) => {
      if (i === 0) return
      const cells = bd.ids.filter((id) => B(id).layer === 4 && B(id).node!.kind !== 'placeholder').reduce((a, id) => a + (B(id).node!.size || 1), 0)
      const feeds = bd.feeds.map((f) => v.byId.get(f)).filter((x): x is GNode => !!x && x.kind === 'riport').map((x) => x.label)
      layers.push({ id: 1000 + i, label: feeds.length ? `RI ${feeds.join(' · ')}` : '', x: bx, w: bw, y: Math.round(bd.top - BAND_GAP / 2), h: 1, count: cells })
    })
  }
  return {
    boxes, ranks: cols, segs: [], paths, width: scale < 1 ? Math.ceil(total + 2 * SIDE) : W, height, layers, scale,
    crossings, straight: straightN,
  }
}
