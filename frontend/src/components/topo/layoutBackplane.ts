// Backplane layout: the cards stand still in neat columns and the wiring lives in cable trays.
// Every column is a stack of equal-width cards from one common top line with one uniform gap; rows are full
// width. Each gutter holds a tray: a link leaves its row horizontally, runs vertically inside the tray on a
// track of its own (parallel tracks PITCH apart, nested so they never cross) and enters the target row
// horizontally. A link that skips columns drops into a horizontal tray just under the columns it passes (or
// one above every card), runs along it on its own track and climbs out in the tray before its target.
// Only the order of cards and rows is optimised (crossings first, then the natural order); no card moves to
// straighten a link.
import '../../styles/topo-backplane.css'
import type { GNode, Graph, VLink, View } from './model'
import { uniq } from './model'
import { headNeed, HEAD, SIDE, PAD_Y, CARD_H, ROW_H, DENSE_AT, type Box, type Seg, type Lay, extraH } from './geom'

// Every anchor (row centre or card port) sits on one 19 px lattice counted from the common top line, so a link is
// either perfectly straight or bends by at least 19 px (no 2 px jogs), and rows of neighbouring cards share lines.
// Mod 19: every card height + GAP is 0, and the card port (PORT_Y) has the phase of the row centres.
const LATTICE = 19
const GAP = 19            // the one gap between stacked cards
const HEAD_ROWS = 81      // header of a card with rows (CARD_H + 5)
const PORTS_BB = 38       // baseband faceplate strip (two lattice steps)
const DENSE_H = 57        // two-line cards in a crowded column
const ROW_TOP = 6         // first row from the header line: card border 1 + rule 1 + padding 4 (topology.css .tp-rows)
const ROW_BOTTOM = 8      // under the last row, card border included
const PORT_Y = 30         // card port: at the tone bar's centre, just under the title (rows: 81 + 6 + 19 = 106 ≡ 30)
const PITCH = 6           // track spacing inside a tray
const TRAY_PAD = 6        // tray edge to its outer track
const AIR = 7             // lane band edge to tray edge
const LANE_PAD = 10       // lane band beyond its cards
const BUS_GAP = 16        // lowest card above a horizontal tray to that tray
const LEVEL_CLEAR = 10    // a skipping link may run level with its own row when that passes this far under the cards
const PORT_PITCH = 6      // port dots of one row, when several links leave it on one side
const TOUCH = 3           // two vertical runs closer than this (end to end) never share a track

type Side = 'top' | 'bottom'
type Chain = { link: VLink; ra: number; rb: number; a: string; b: string; i: number }
type ASeg = { r: number; fa: string; ta: string; link: string }
// loop: both ends of a link inside one column (never seen so far): out = both on the right edge, in = left edge
type SX = ASeg & { chain: Chain; y1: number; y2: number; track: number; loop?: 'o' | 'i' }

export function layoutBackplane(g: Graph, v: View, width: number): Lay {
  const W = Math.max(width, 320)
  if (!v.cards.length) return { boxes: new Map(), ranks: [], segs: [], paths: [], width: W, height: 120, layers: [], scale: 1, crossings: 0, straight: 0 }
  const layerOf = (id: string) => v.byId.get(v.unit(id))?.layer ?? 0

  // ---- columns: one per layer, plus one per step of in-layer links (radio unit → sector equipment)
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
  const rankLayer: number[] = Array.from({ length: R }, () => -1)
  for (const c of v.cards) rankLayer[rankOf(c)] = c.layer

  // ---- cards: one width per column, rows full width at one height
  const narrow = W < 1150 || (R > 5 && W < 1400)
  const k = narrow ? 0.92 : 1
  const natural = (c: GNode) => {
    const base = Math.round(k * (c.kind === 'baseband' ? 236 : (v.rows.get(c.id) || []).length ? 212 : 186))
    return c.layer === 4 && !(v.rows.get(c.id) || []).length ? Math.max(base, Math.min(248, Math.ceil(headNeed(c)))) : base
  }
  let colW = Array.from({ length: R }, (_, r) => Math.max(150, ...v.cards.filter((c) => rankOf(c) === r).map(natural)))
  const boxes = new Map<string, Box>()
  const ranks: string[][] = Array.from({ length: R }, () => [])
  const perRank = new Map<number, number>()
  for (const c of v.cards) perRank.set(rankOf(c), (perRank.get(rankOf(c)) || 0) + 1)
  const boxOf = new Map<string, string>()      // anchor (card or row id) -> card id
  for (const c of v.cards) {
    const r = rankOf(c)
    const rows = v.rows.get(c.id) || []
    const ports = c.kind === 'baseband' ? (v.allRows.get(c.id) || []).filter((x) => ['tnport', 'riport', 'syncport'].includes(x.kind)) : undefined
    const dense = !rows.length && (perRank.get(r) || 0) > DENSE_AT
    const headH = dense ? DENSE_H : (rows.length ? HEAD_ROWS : CARD_H) + (ports?.length ? PORTS_BB : 0) + extraH(c)
    const rb = rows.map((n, i) => ({ n, y: headH + ROW_TOP + i * ROW_H, h: ROW_H }))
    const h = rows.length ? headH + ROW_TOP + rows.length * ROW_H + ROW_BOTTOM : headH
    boxes.set(c.id, { id: c.id, node: c, rows: rb, rank: r, layer: c.layer, w: colW[r], h, x: 0, y: 0, dense, ports, headH })
    ranks[r].push(c.id)
    boxOf.set(c.id, c.id)
    for (const x of rows) boxOf.set(x.id, c.id)
  }
  const B = (id: string) => boxes.get(id)!

  // ---- links as chains over the columns; a link that skips columns gets a virtual stop in every column it
  // passes, pinned above (top tray) or below (bottom tray) all cards of that column
  const chains: Chain[] = []
  const anchorKey = (bid: string, id: string) => (B(bid).rows.some((r) => r.n.id === id) ? id : bid)
  for (const l of v.links) {
    let a = v.unit(l.from), b = v.unit(l.to), fromId = l.from, toId = l.to
    if (!boxes.has(a) || !boxes.has(b)) continue
    if (B(a).rank > B(b).rank) { [a, b] = [b, a]; [fromId, toId] = [toId, fromId] }
    chains.push({ link: l, ra: B(a).rank, rb: B(b).rank, a: anchorKey(a, fromId), b: anchorKey(b, toId), i: chains.length })
  }
  const stopId = (c: Chain, kk: number) => `s:${c.i}:${kk}`
  const skips = chains.filter((c) => c.rb - c.ra > 1)
  const spanOrder = [...skips].sort((p, q) => p.rb - p.ra - (q.rb - q.ra) || p.i - q.i)
  const segsFor = (c: Chain): ASeg[] => {
    const out: ASeg[] = []
    for (let r = c.ra; r < c.rb; r++) out.push({ r, fa: r === c.ra ? c.a : stopId(c, r), ta: r === c.rb - 1 ? c.b : stopId(c, r + 1), link: c.link.id })
    return out
  }
  const aSegs = chains.flatMap(segsFor)
  const nSlots = ranks.map((ids) => ids.reduce((a, id) => a + 1 + B(id).rows.length, 0))
  const fixedFor = (side: Map<number, Side>) => {
    const f = new Map<string, number>()
    spanOrder.forEach((c, i) => {
      for (let kk = c.ra + 1; kk < c.rb; kk++) f.set(stopId(c, kk), side.get(c.i) === 'top' ? -0.5 - i * 0.01 : nSlots[kk] + 0.5 + i * 0.01)
    })
    return f
  }

  // ---- order cards and rows (crossings first); pick the top or bottom tray per skipping link
  const rows0 = new Map<string, string[]>()
  boxes.forEach((b) => { if (b.rows.length) rows0.set(b.id, b.rows.map((x) => x.n.id)) })
  const run = (side: Map<number, Side>) => {
    const rk = ranks.map((x) => [...x])
    const ro = new Map(Array.from(rows0, ([kk, x]) => [kk, [...x]] as [string, string[]]))
    const c = orderAll(R, rk, ro, aSegs, fixedFor(side))
    return { rk, ro, c, side }
  }
  const topLineFor = (side: Map<number, Side>) => {
    const n = trackCount(skips.filter((c) => side.get(c.i) === 'top'))
    return HEAD + PAD_Y + (n ? 2 * TRAY_PAD + (n - 1) * PITCH + BUS_GAP : 0)
  }
  // card y and row order from an ordering; returns each column's bottom
  const apply = (o: ReturnType<typeof run>) => {
    for (let r = 0; r < R; r++) ranks[r] = [...o.rk[r]]
    for (const [id, ro] of o.ro) {
      const b = B(id)
      const byId = new Map(b.rows.map((x) => [x.n.id, x]))
      b.rows = ro.map((rid, i) => ({ ...byId.get(rid)!, y: b.headH + ROW_TOP + i * ROW_H }))
    }
    const top = topLineFor(o.side)
    return ranks.map((ids) => { let y = top; for (const id of ids) { B(id).y = y; y += B(id).h + GAP } return ids.length ? y - GAP : top })
  }
  const anchorY = (anchor: string) => {
    const b = B(boxOf.get(anchor)!)
    if (anchor === b.id) return b.y + PORT_Y
    const r = b.rows.find((x) => x.n.id === anchor)!
    return b.y + r.y + r.h / 2
  }
  const passBottom = (c: Chain, bottoms: number[]) => Math.max(...bottoms.slice(c.ra + 1, c.rb))
  let side = new Map<number, Side>(skips.map((c) => [c.i, 'bottom' as Side]))
  let best = run(side)
  if (skips.length) {
    const bottoms = apply(best)
    const flip = new Map(side)
    let any = false
    for (const c of skips) {
      const ys = anchorY(c.a), yt = anchorY(c.b)
      const yb = passBottom(c, bottoms) + BUS_GAP, ytop = HEAD + PAD_Y
      if (Math.abs(ys - ytop) + Math.abs(yt - ytop) + 60 < Math.abs(ys - yb) + Math.abs(yt - yb)) { flip.set(c.i, 'top'); any = true }
    }
    if (any) {
      const alt = run(flip)
      if (alt.c <= best.c) { best = alt; side = flip }
    }
  }
  const bottoms = apply(best)
  const topLine = topLineFor(side)
  const lattice = (y: number) => topLine + PORT_Y + Math.ceil((y - topLine - PORT_Y) / LATTICE) * LATTICE

  // ---- horizontal trays for skipping links: tracks by span (shorter spans nearer the cards)
  const busY = new Map<number, number>()
  type HTray = { r0: number; r1: number; y0: number; y1: number }
  const hTrays: HTray[] = []
  {
    const tops = skips.filter((c) => side.get(c.i) === 'top')
    if (tops.length) {
      const t = assignTracks(tops)
      const n = Math.max(...t.values()) + 1
      const y0 = HEAD + PAD_Y, y1 = y0 + 2 * TRAY_PAD + (n - 1) * PITCH
      for (const c of tops) busY.set(c.i, y1 - TRAY_PAD - t.get(c.i)! * PITCH)
      hTrays.push({ r0: Math.min(...tops.map((c) => c.ra)), r1: Math.max(...tops.map((c) => c.rb - 1)), y0, y1 })
    }
    // bottom trays: one per cluster of overlapping spans, just under the lowest card those links pass
    const bots = skips.filter((c) => side.get(c.i) !== 'top')
    const seen = new Set<number>()
    for (const c0 of bots) {
      if (seen.has(c0.i)) continue
      const cl: Chain[] = [c0]
      seen.add(c0.i)
      for (let j = 0; j < cl.length; j++) for (const d of bots) if (!seen.has(d.i) && overlaps(cl[j], d)) { seen.add(d.i); cl.push(d) }
      const t = assignTracks(cl)
      const n = Math.max(...t.values()) + 1
      // first track on the lattice; a lone link whose own row is already below that line runs level with it
      let first = lattice(Math.max(...cl.map((c) => passBottom(c, bottoms))) + BUS_GAP + TRAY_PAD)
      if (cl.length === 1) {
        const clear = Math.max(...cl.map((c) => passBottom(c, bottoms))) + LEVEL_CLEAR
        const level = [anchorY(cl[0].a), anchorY(cl[0].b)].filter((y) => y >= clear)
        if (level.length) first = Math.min(...level)
      }
      for (const c of cl) busY.set(c.i, first + t.get(c.i)! * PITCH)
      hTrays.push({ r0: Math.min(...cl.map((c) => c.ra)), r1: Math.max(...cl.map((c) => c.rb - 1)), y0: first - TRAY_PAD, y1: first + TRAY_PAD + (n - 1) * PITCH })
    }
  }

  // ---- end points: row centres on the card edges; several links on one side of a row get their own port
  // dots, PORT_PITCH apart, ordered by where the other end goes (so they cannot cross)
  const sx: SX[] = chains.flatMap((c) => segsFor(c).map((s) => {
    const y1 = s.fa.startsWith('s:') ? busY.get(c.i)! : anchorY(s.fa)
    const y2 = s.ta.startsWith('s:') ? busY.get(c.i)! : anchorY(s.ta)
    return { ...s, chain: c, y1: Math.round(y1), y2: Math.round(y2), track: 0 }
  }))
  for (const c of chains) {
    if (c.ra !== c.rb || R < 2) continue
    const out = c.ra < R - 1
    sx.push({ r: out ? c.ra : c.ra - 1, fa: c.a, ta: c.b, link: c.link.id, chain: c, y1: Math.round(anchorY(c.a)), y2: Math.round(anchorY(c.b)), track: 0, loop: out ? 'o' : 'i' })
  }
  {
    // end 0 = y1 (the fa end), end 1 = y2 (the ta end); grouped per anchor and card edge
    type End = { s: SX; end: 0 | 1 }
    const groups = new Map<string, End[]>()
    const add = (key: string, s: SX, end: 0 | 1) => { if (!groups.has(key)) groups.set(key, []); groups.get(key)!.push({ s, end }) }
    for (const s of sx) {
      if (!s.fa.startsWith('s:')) add(s.fa + (s.loop === 'i' ? '|i' : '|o'), s, 0)
      if (!s.ta.startsWith('s:')) add(s.ta + (s.loop === 'o' ? '|o' : '|i'), s, 1)
    }
    const raw = new Map(sx.map((s) => [s, [s.y1, s.y2] as [number, number]]))
    groups.forEach((G, key) => {
      if (G.length < 2) return
      const own = (e: End) => raw.get(e.s)![e.end]
      const other = (e: End) => raw.get(e.s)![1 - e.end]
      G.sort((p, q) => other(p) - other(q) || p.s.chain.i - q.s.chain.i)
      const anchor = key.slice(0, -2), b = B(boxOf.get(anchor)!)
      const room = anchor === b.id ? 2 * PORT_Y : ROW_H
      const n = G.length, pitch = Math.max(3, Math.min(PORT_PITCH, (room - 12) / (n - 1)))
      const c = own(G[0])
      // keep a link straight when its other end is level with this row: that link takes the centre dot
      const i0 = G.findIndex((e) => other(e) === c)
      const lim = room / 2 - 6
      const centred = i0 >= 0 && Math.max(i0, n - 1 - i0) * pitch <= lim
      G.forEach((e, i) => {
        const y = Math.round(c + (centred ? i - i0 : i - (n - 1) / 2) * pitch)
        if (e.end === 0) e.s.y1 = y; else e.s.y2 = y
      })
    })
  }

  // ---- tracks in every vertical tray. Going down, the link that starts higher turns further right; going up,
  // the link that starts higher turns further left. Runs whose spans do not meet may share a track.
  const gapSegs: SX[][] = Array.from({ length: Math.max(R - 1, 0) }, () => [])
  for (const s of sx) if (s.y1 !== s.y2 && !s.loop) gapSegs[s.r].push(s)
  const lo = (s: SX) => Math.min(s.y1, s.y2), hi = (s: SX) => Math.max(s.y1, s.y2)
  const meets = (p: SX, q: SX) => lo(p) <= hi(q) + TOUCH && lo(q) <= hi(p) + TOUCH
  const levelOf = (xs: SX[]) => {
    xs.forEach((s, i) => { let t = 0; for (let j = 0; j < i; j++) if (meets(xs[j], s)) t = Math.max(t, xs[j].track + 1); s.track = t })
    return xs.reduce((m, s) => Math.max(m, s.track + 1), 0)
  }
  const levels = gapSegs.map((G) => {
    const downs = G.filter((s) => s.y2 > s.y1).sort((p, q) => q.y1 - p.y1 || q.y2 - p.y2)
    const ups = G.filter((s) => s.y2 < s.y1).sort((p, q) => p.y1 - q.y1 || p.y2 - q.y2)
    const nd = levelOf(downs), nu = levelOf(ups)
    if (downs.some((d) => ups.some((u) => meets(d, u)))) { for (const u of ups) u.track += nd; return nd + nu }
    return Math.max(nd, nu)
  })
  // loops take tracks of their own beside the card edge they return to, the shorter loop nearer that edge
  for (let r = 0; r < levels.length; r++) {
    const span = (s: SX) => hi(s) - lo(s)
    const outs = sx.filter((s) => s.loop === 'o' && s.r === r).sort((p, q) => span(p) - span(q))
    const ins = sx.filter((s) => s.loop === 'i' && s.r === r).sort((p, q) => span(p) - span(q))
    if (outs.length) { for (const s of sx) if (s.r === r && !s.loop) s.track += outs.length; outs.forEach((s, i) => { s.track = i }) }
    const n = levels[r] + outs.length
    ins.forEach((s, i) => { s.track = n + ins.length - 1 - i })
    levels[r] = n + ins.length
  }

  // ---- widths: cards, then gutters wide enough for their tray; spare room widens cards a little, then the
  // gutters. Too wide for the screen: scale the whole canvas (never scroll sideways).
  const trayW = (n: number) => 2 * TRAY_PAD + Math.max(0, n - 1) * PITCH
  const crossL = levels.map((_, r) => rankLayer[r] !== rankLayer[r + 1])
  const need = levels.map((n, r) => trayW(n) + 2 * AIR + (crossL[r] ? 2 * LANE_PAD : 0))
  const minG = narrow ? 40 : 48
  let G = need.map((n) => Math.max(n, minG))
  const avail = W - 2 * SIDE
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
  let total = sum(colW) + sum(G)
  if (total < avail) {
    const grow = Math.min(28, ((avail - total) * 0.45) / R)
    colW = colW.map((w) => Math.floor(w + grow))
    total = sum(colW) + sum(G)
    if (R > 1 && total < avail) {
      const cap = narrow ? 72 : 104
      const add = (avail - total) / (R - 1)
      G = G.map((x) => Math.floor(Math.max(x, Math.min(cap, x + add))))
      total = sum(colW) + sum(G)
    }
  }
  const canvasW = total + 2 * SIDE
  const fitW = Math.max(width, 160)     // the real room: below 320 px the canvas is laid out for 320 and scaled
  const scale = canvasW > fitW ? Math.floor((fitW / canvasW) * 1000) / 1000 : 1
  const colX: number[] = []
  let xx = Math.round(SIDE + (scale === 1 ? Math.max(0, avail - total) / 2 : 0))
  for (let r = 0; r < R; r++) { colX.push(xx); xx += colW[r] + (G[r] || 0) }
  boxes.forEach((b) => { b.x = colX[b.rank]; b.w = colW[b.rank] })
  const trayX = levels.map((n, r) => Math.round(colX[r] + colW[r] + (G[r] - trayW(n)) / 2))
  const trackX = (s: SX) => trayX[s.r] + TRAY_PAD + s.track * PITCH

  // ---- paths: right edge of the source row → tray → (horizontal tray) → tray → left edge of the target row
  const paths: Lay['paths'] = []
  const segs: Seg[] = []
  let straight = 0
  const bySeg = new Map<Chain, SX[]>()
  for (const s of sx) { if (!bySeg.has(s.chain)) bySeg.set(s.chain, []); bySeg.get(s.chain)!.push(s) }
  const pieces: { link: number; h: boolean; c: number; p: number; q: number }[] = []   // for the crossing count
  for (const c of chains) {
    const ss = (bySeg.get(c) || []).sort((p, q) => p.r - q.r)
    if (!ss.length) continue
    if (ss[0].loop) {
      const s = ss[0], xe = s.loop === 'o' ? colX[c.ra] + colW[c.ra] : colX[c.ra], tx = trackX(s)
      const top = Math.min(s.y1, s.y2), bot = Math.max(s.y1, s.y2)
      pieces.push({ link: c.i, h: true, c: s.y1, p: Math.min(xe, tx), q: Math.max(xe, tx) }, { link: c.i, h: true, c: s.y2, p: Math.min(xe, tx), q: Math.max(xe, tx) },
        { link: c.i, h: false, c: tx, p: top, q: bot })
      paths.push({ link: c.link, d: `M${xe},${s.y1} H${tx} V${s.y2} H${xe}`, a: [xe, s.y1], b: [xe, s.y2], mid: [(xe + tx) / 2, s.y1], gap: Math.abs(tx - xe) })
      continue
    }
    const x0 = colX[c.ra] + colW[c.ra], x1 = colX[c.rb]
    let px = x0, py = ss[0].y1, d = `M${x0},${py}`, mid: [number, number] = [x0, py], gap = 0, bent = false
    const hor = (to: number) => {
      if (to - px > gap) { gap = to - px; mid = [(px + to) / 2, py] }
      pieces.push({ link: c.i, h: true, c: py, p: Math.min(px, to), q: Math.max(px, to) })
      px = to
    }
    for (const s of ss) {
      if (s.y1 === s.y2) continue
      const tx = trackX(s)
      hor(tx)
      pieces.push({ link: c.i, h: false, c: tx, p: Math.min(py, s.y2), q: Math.max(py, s.y2) })
      d += ` H${tx} V${s.y2}`
      py = s.y2
      bent = true
    }
    hor(x1)
    d += ` H${x1}`
    if (!bent) straight++
    paths.push({ link: c.link, d, a: [x0, ss[0].y1], b: [x1, py], mid, gap })
    for (const s of ss) segs.push({ from: boxOf.get(s.fa) || s.fa, to: boxOf.get(s.ta) || s.ta, fy: s.y1, ty: s.y2, link: c.link.id, fk: s.fa, tk: s.ta })
  }
  // crossings left, counted on the drawn lines (a horizontal piece through the inside of a vertical one)
  let crossings = 0
  const hs = pieces.filter((p) => p.h), vs = pieces.filter((p) => !p.h)
  for (const h of hs) for (const w of vs) if (h.link !== w.link && w.c > h.p && w.c < h.q && h.c > w.p && h.c < w.q) crossings++

  // ---- height, lanes, trays (a tray is a lane entry without a label; topo-backplane.css draws it)
  const contentBottom = Math.max(...bottoms, ...hTrays.map((t) => t.y1))
  const height = Math.round(contentBottom + PAD_Y + 12)
  const layers: Lay['layers'] = present.map((L) => {
    const rs = ranks.map((_, r) => r).filter((r) => rankLayer[r] === L)
    const x = colX[rs[0]] - LANE_PAD, x2 = colX[rs[rs.length - 1]] + colW[rs[rs.length - 1]] + LANE_PAD
    return {
      id: L, label: g.layers.find((y) => y.id === L)?.label || `Layer ${L}`, x, w: x2 - x, y: 4, h: height - 12,
      count: v.cards.filter((c) => c.layer === L && c.kind !== 'placeholder').reduce((a, c) => a + (c.size || 1), 0),
    }
  })
  const trayTop = HEAD - 2, trayBot = height - 14
  levels.forEach((n, r) => layers.push({ id: 1000 + r, label: '', count: 0, x: trayX[r], w: trayW(n), y: trayTop, h: trayBot - trayTop }))
  hTrays.forEach((t, i) => {
    // from the inner edge of the first vertical tray to the inner edge of the last (1 px over each: a T-junction)
    const x = trayX[t.r0] + trayW(levels[t.r0]) - 1, x2 = trayX[t.r1] + 1
    layers.push({ id: 2000 + i, label: '', count: 0, x, w: x2 - x, y: t.y0, h: t.y1 - t.y0 })
  })
  return { boxes, ranks, segs, paths, width: scale < 1 ? canvasW : Math.min(W, fitW), height, layers, scale, crossings, straight }
}

// two skipping links whose horizontal runs share a tray (they would meet on one track)
const overlaps = (p: Chain, q: Chain) => p.ra <= q.rb - 1 && q.ra <= p.rb - 1
// tracks of a horizontal tray: shorter spans first (nearest the cards), lowest free track
function assignTracks(list: Chain[]) {
  const t = new Map<number, number>()
  const sorted = [...list].sort((p, q) => p.rb - p.ra - (q.rb - q.ra) || p.i - q.i)
  for (const c of sorted) {
    const used = new Set(sorted.filter((d) => t.has(d.i) && overlaps(c, d)).map((d) => t.get(d.i)!))
    let kk = 0
    while (used.has(kk)) kk++
    t.set(c.i, kk)
  }
  return t
}
function trackCount(list: Chain[]) {
  if (!list.length) return 0
  return Math.max(...assignTracks(list).values()) + 1
}

// ---- crossing minimisation over card order in every column and row order inside every card (Classic's search:
// barycentre sweeps, best single moves, move + repair, seeded restarts, then a tidy pass towards the natural
// order). Two links between neighbouring columns cross exactly when their end orders disagree; the tray routing
// keeps every order, so the count here is the count on screen. Virtual stops (`fixed`) never move.
function orderAll(R: number, ranks: string[][], rowOrder: Map<string, string[]>, segs: ASeg[], fixed: Map<string, number>): number {
  const pos = new Map<string, number>(fixed)
  const posRank = (r: number) => {
    let i = 0
    for (const id of ranks[r]) { pos.set(id, i++); for (const x of rowOrder.get(id) || []) pos.set(x, i++) }
  }
  const gapS: ASeg[][] = Array.from({ length: R }, () => [])
  for (const s of segs) gapS[s.r].push(s)
  const linked = new Set(segs.flatMap((s) => [s.fa, s.ta]))
  const semRow = new Map<string, number>(), semCard = new Map<string, number>()
  rowOrder.forEach((ro) => ro.forEach((x, i) => semRow.set(x, i)))
  ranks.forEach((rk) => rk.forEach((x, i) => semCard.set(x, i)))
  const crossGap = (r: number) => {
    if (r < 0 || r >= R - 1) return 0
    const S = gapS[r], n = S.length
    if (n < 2) return 0
    const P = S.map((s) => [pos.get(s.fa)!, pos.get(s.ta)!])
    P.sort((p, q) => p[0] - q[0] || p[1] - q[1])
    const zs = Array.from(new Set(P.map((p) => p[1]))).sort((a, b) => a - b)
    const zi = new Map(zs.map((z, i) => [z, i]))
    const bit = new Int32Array(zs.length + 2)
    let c = 0, seen = 0
    for (const p of P) {
      const z = zi.get(p[1])!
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
  const invRank = (r: number) => inv(ranks[r], semCard) + ranks[r].reduce((a, id) => a + inv(rowOrder.get(id) || [], semRow), 0)
  const totals = () => {
    let c = 0, s = 0
    for (let r = 0; r < R - 1; r++) c += crossGap(r)
    for (let r = 0; r < R; r++) s += invRank(r)
    return { c, s }
  }
  const snap = () => ({ ranks: ranks.map((x) => [...x]), rows: new Map(Array.from(rowOrder, ([kk, x]) => [kk, [...x]] as [string, string[]])) })
  const restore = (st: ReturnType<typeof snap>) => {
    st.ranks.forEach((x, r) => { ranks[r] = [...x] })
    st.rows.forEach((x, kk) => rowOrder.set(kk, [...x]))
    for (let r = 0; r < R; r++) posRank(r)
  }
  const better = (a: { c: number; s: number }, b: { c: number; s: number }) => a.c < b.c || (a.c === b.c && a.s < b.s)
  const permuteKeyed = (xs: string[], key: (x: string) => number | undefined) => {
    const slots: number[] = [], keyed: { x: string; k: number; i: number }[] = []
    xs.forEach((x, i) => { const kk = key(x); if (kk !== undefined) { slots.push(i); keyed.push({ x, k: kk, i }) } })
    keyed.sort((p, q) => p.k - q.k || p.i - q.i)
    const out = [...xs]
    slots.forEach((s, j) => { out[s] = keyed[j].x })
    return out
  }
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
  const segIn = new Map<string, ASeg[]>(), segOut = new Map<string, ASeg[]>()
  for (const sg of segs) {
    if (!segIn.has(sg.ta)) segIn.set(sg.ta, [])
    segIn.get(sg.ta)!.push(sg)
    if (!segOut.has(sg.fa)) segOut.set(sg.fa, [])
    segOut.get(sg.fa)!.push(sg)
  }
  const crossWith = (X: ASeg[], S: ASeg[]) => {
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
              s: m.card ? inv(rowOrder.get(m.card)!, semRow) : inv(ranks[r], semCard),
            }
          }
          const xs = m.get()
          const i = xs.indexOf(m.x)
          let bestS = score(), bestXs: string[] | null = null
          for (let j = 0; j < xs.length; j++) {
            if (j === i) continue
            const ys = moved(xs, m.x, j)
            m.set(ys)
            const sc = score()
            if (gain(sc, bestS)) { bestS = sc; bestXs = ys }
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
  return bestT.c
}
