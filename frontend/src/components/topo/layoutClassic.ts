// Classic layout: layered columns, barycentre ordering, isotonic (PAV) vertical alignment, dummy lanes for
// long links, orthogonal routing. This is the layout the diagram had before the variant switcher.
import { Tone, Alarms, GNode, GEdge, Graph, RANK, worst, uniq, KIND, VLink, View, ROW_RANK, buildView, GROUP_AT, GROUP_MIN, GROUP_SHOW, groupCells } from './model'
import { measureCtx, measured, textW, cardTag, headNeed, HEAD, SIDE, PAD_Y, CARD_H, CARD_H_DENSE, PORTS_H, ROW_H, ROWS_PAD, GAP_Y, DUMMY_H, DENSE_AT, Box, Seg, Lay, anchorOf, pav, extraH } from './geom'

export function layoutClassic(g: Graph, v: View, width: number): Lay {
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
    const headH = (dense ? CARD_H_DENSE : CARD_H) + (ports?.length ? PORTS_H : 0) + extraH(c, dense)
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

