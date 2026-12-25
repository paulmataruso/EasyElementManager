// MO graph link router (pure functions, no React): reference and reservedBy links as straight
// horizontal / vertical lines on an 8 px lattice, around the cards, never on top of each other.
//
// Every card (plus a 12 px clearance) is an obstacle, so a line never passes behind a card. A lattice
// edge holds one line and a lattice node holds one line, except two lines crossing straight through
// it at right angles; so lines never run on top of each other, never touch, never share a port, and
// parallel lines are at least one lattice step (8 px) apart. Containment lines lie on the lattice
// too: a link may cross one at right angles (at a cost) but never run along it or touch a junction.
//
// Routing is negotiated (PathFinder style): every link is routed with A* (length + bends + crossings
// + a penalty for sharing a lattice edge or node with another link that is higher than any crossing),
// then the links that share anything or cross a blue line are ripped up and re-routed against all the
// others while time allows; history costs push links out of contested lanes. Crossing costs depend
// on the colours: a blue (reference) line crossing another blue line or a purple (reservedBy) one
// costs far more than a long detour, purple x purple less, crossing a containment line least. The
// best result (legal first, then fewest blue crossings, then fewest crossings, then shortest) is kept.
//
// Ports: a link may leave or enter a card on either side (L or R) at any free lattice row of the
// side (header rows first); the search starts from all of them at once and picks the best.
import type { DLink } from './MoGraphModel'

export const P = 8                // lattice step (px)
const CLEAR = 12                  // card clearance: lattice nodes nearer than this to a card are blocked
const STUB = 16                   // card side -> first lattice node outside the clearance
const BEND = 40
// crossing costs by colour class (0 blue reference, 1 purple reservedBy, 2 amber / red problem link)
// global level (48 px cells, decides the topology): the big costs
const X = [4000, 4000, 2600, 4000, 1600, 2600, 2600, 2600, 2600]   // [mine * 3 + theirs]
const GREY = [150, 120, 150]      // crossing a containment line
// detailed level (inside the corridor): small crossing costs, so the search never floods
const XD = [400, 400, 260, 400, 160, 260, 260, 260, 260]
const GREYD = [30, 24, 30]
const PF0 = 9000, PF_GROW = 1.5   // sharing a lane or node: dearer than any crossing from the start
const HF = 400                    // history cost per past conflict on a node / edge

export type RBox = { id: string; x: number; y: number; w: number; h: number; headH: number; stacked?: boolean }
export type RSeg = [number, number, number, number]
export type RRoute = { l: DLink; pts: [number, number][]; routed: boolean }
export type RStats = { iters: number; overuse: number; ms: number; crossBB: number; cross: number; exp: number; fails: number; grid: number; rerouted: number }

const colourOf = (l: DLink) => (l.critical || l.warning ? 2 : l.kind === 'rb' ? 1 : 0)

// reusable search buffers (layouts are synchronous; a bigger graph grows them)
let BUF: { n: number; gS: Float64Array; seen: Int32Array; done: Int32Array; prev: Int32Array; gen: number } | null = null
function buffers(states: number) {
  if (!BUF || BUF.n < states) {
    const n = Math.max(states, Math.ceil((BUF?.n || 0) * 1.5))
    BUF = { n, gS: new Float64Array(n), seen: new Int32Array(n), done: new Int32Array(n), prev: new Int32Array(n), gen: 0 }
  }
  if (BUF.gen > 2e9) { BUF.seen.fill(0); BUF.done.fill(0); BUF.gen = 0 }
  return BUF
}

export function routeAll(links: DLink[], boxes: Map<string, RBox>, contain: RSeg[], W: number, H: number, budgetMs = 600): { routes: RRoute[]; stats: RStats } {
  const t0 = performance.now()
  const NX = Math.floor(W / P) + 1, NY = Math.floor(H / P) + 1, N = NX * NY
  const SINK = N * 4
  const EPS = 1.4                                       // weighted A* (detailed level, inside a corridor)
  // ---- node types: 0 free, 1 blocked (card), 2 containment junction / end, 3 on a horizontal
  // containment line (crossable vertically), 4 on a vertical one (crossable horizontally)
  const T = new Uint8Array(N)
  for (const b of boxes.values()) {
    const i0 = Math.max(0, Math.ceil((b.x - CLEAR + 0.01) / P)), i1 = Math.min(NX - 1, Math.floor((b.x + b.w + CLEAR - 0.01) / P))
    const j0 = Math.max(0, Math.ceil((b.y - CLEAR + 0.01) / P)), j1 = Math.min(NY - 1, Math.floor((b.y + b.h + CLEAR - 0.01) / P))
    for (let j = j0; j <= j1; j++) T.fill(1, j * NX + i0, j * NX + i1 + 1)
  }
  const mark = (n: number, t: number) => {
    const c = T[n]
    if (c === 1 || c === 2) return
    T[n] = t === 2 || (c && c !== t) ? 2 : t
  }
  for (const [x1, y1, x2, y2] of contain) {
    const a = Math.round(Math.min(x1, x2) / P), b = Math.round(Math.max(x1, x2) / P)
    const c = Math.round(Math.min(y1, y2) / P), d = Math.round(Math.max(y1, y2) / P)
    if (c === d) {
      if (c < 0 || c >= NY) continue
      for (let i = Math.max(0, a); i <= Math.min(NX - 1, b); i++) mark(c * NX + i, i === a || i === b ? 2 : 3)
    } else if (a === b) {
      if (a < 0 || a >= NX) continue
      for (let j = Math.max(0, c); j <= Math.min(NY - 1, d); j++) mark(j * NX + a, j === c || j === d ? 2 : 4)
    }
  }
  // ---- occupancy by the routed links: straight horizontal / vertical passes per colour, turns and
  // ends; `occ` is their sum (fast path); edges (n, n+1) and (n, n+NX); history
  const oH0 = new Uint8Array(N), oH1 = new Uint8Array(N), oH2 = new Uint8Array(N)
  const oV0 = new Uint8Array(N), oV1 = new Uint8Array(N), oV2 = new Uint8Array(N)
  const oT = new Uint8Array(N), occ = new Uint8Array(N)
  const oH = [oH0, oH1, oH2], oV = [oV0, oV1, oV2]
  const uH = new Uint8Array(N), uV = new Uint8Array(N)
  const hH = new Float32Array(N), hV = new Float32Array(N), hN = new Float32Array(N)

  // ---- ports of every card side: lattice rows outside the clearance
  type Port = { n: number; d: number; x: number; y: number; cost: number }
  const portsOf = new Map<string, Port[]>()
  for (const b of boxes.values()) {
    const out: Port[] = []
    const mid = b.y + Math.round(b.headH / 2 / P) * P
    for (const side of [0, 1]) {            // 0 = right side (leaves east), 1 = left side (leaves west)
      const i = Math.round((side === 0 ? b.x + b.w + STUB : b.x - STUB) / P)
      if (i < 0 || i >= NX) continue
      for (let y = b.y + 2 * P; y <= b.y + b.h - 2 * P; y += P) {
        const j = Math.round(y / P)
        if (j < 0 || j >= NY) continue
        const n = j * NX + i
        if (T[n] === 1 || T[n] === 2) continue
        const below = y > b.y + b.headH - 12 ? (y - (b.y + b.headH - 12)) * 2 : 0
        out.push({ n, d: side, x: side === 0 ? b.x + b.w : b.x, y, cost: STUB + Math.abs(y - mid) * 0.25 + below })
      }
    }
    portsOf.set(b.id, out)
  }

  type Net = { l: DLink; col: number; A: RBox; B: RBox; path: Int32Array | null; dirs: Uint8Array | null; sp: Port | null; ep: Port | null; len: number }
  const nets: Net[] = links.map((l) => ({ l, col: colourOf(l), A: boxes.get(l.from)!, B: boxes.get(l.to)!, path: null, dirs: null, sp: null, ep: null, len: 0 }))
    .filter((n) => n.A && n.B)
  nets.sort((p, q) => (Math.abs(p.A.x - p.B.x) + Math.abs(p.A.y - p.B.y)) - (Math.abs(q.A.x - q.B.x) + Math.abs(q.A.y - q.B.y)))

  let pf = PF0
  let xd = XD                      // crossing costs of the detailed search (the full ones when refining)
  // ---- heap (typed, growable)
  let hk = new Float64Array(4096), hv = new Int32Array(4096), hn = 0
  const push = (f: number, s: number) => {
    if (hn === hk.length) { const k2 = new Float64Array(hn * 2); k2.set(hk); hk = k2; const v2 = new Int32Array(hn * 2); v2.set(hv); hv = v2 }
    let i = hn++
    while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= f) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p }
    hk[i] = f; hv[i] = s
  }
  const pop = () => {
    const s = hv[0]
    const lf = hk[--hn], ls = hv[hn]
    if (hn) {
      let i = 0
      for (;;) {
        const a = 2 * i + 1
        if (a >= hn) break
        const m = a + 1 < hn && hk[a + 1] < hk[a] ? a + 1 : a
        if (hk[m] >= lf) break
        hk[i] = hk[m]; hv[i] = hv[m]; i = m
      }
      hk[i] = lf; hv[i] = ls
    }
    return s
  }

  const buf = buffers(N * 4 + 1)
  const { gS, seen, done, prev } = buf
  const goalGen = new Int32Array(N), goalIdx = new Int32Array(N)
  let totExp = 0, fails = 0
  // cost of passing node n arriving in direction din and leaving in dout (Infinity when not allowed)
  const leave = (n: number, din: number, dout: number, col: number): number => {
    const t = T[n]
    const straight = din === dout, hz = dout < 2
    let c = 0
    if (t) {
      if (t === 3) { if (!straight || hz) return Infinity; c = GREYD[col] }
      else if (t === 4) { if (!straight || !hz) return Infinity; c = GREYD[col] }
      else return Infinity
    }
    if (!occ[n]) return straight ? c : c + BEND
    const ph = oH0[n] + oH1[n] + oH2[n], pv = oV0[n] + oV1[n] + oV2[n], pt = oT[n], x = col * 3
    if (straight && hz) c += (ph + pt) * pf + oV0[n] * xd[x] + oV1[n] * xd[x + 1] + oV2[n] * xd[x + 2]
    else if (straight) c += (pv + pt) * pf + oH0[n] * xd[x] + oH1[n] * xd[x + 1] + oH2[n] * xd[x + 2]
    else c += (ph + pv + pt) * pf + BEND
    return c + hN[n] * HF
  }
  // A* from all free ports of A to any free port of B (inside box when given)
  const search = (net: Net, box: [number, number, number, number] | null, limit: number, corr: number): boolean => {
    const gen = ++buf.gen
    hn = 0
    const col = net.col
    const gp = portsOf.get(net.B.id) || [], sp = portsOf.get(net.A.id) || []
    if (!gp.length || !sp.length) return false
    let gy0 = Infinity, gy1 = -Infinity, ga = -1, gb = -1
    gp.forEach((p, k) => {
      goalGen[p.n] = gen; goalIdx[p.n] = k
      const gi = p.n % NX
      if (ga < 0 || ga === gi) ga = gi; else gb = gi
      gy0 = Math.min(gy0, p.y); gy1 = Math.max(gy1, p.y)
    })
    if (gb < 0) gb = ga
    const j0 = gy0 / P, j1 = gy1 / P
    const E = EPS * P
    const hOf = (i: number, j: number) => E * (Math.min(Math.abs(i - ga), Math.abs(i - gb)) + (j < j0 ? j0 - j : j > j1 ? j - j1 : 0))
    for (const p of sp) {
      const s = p.n * 4 + p.d
      if (seen[s] !== gen || p.cost < gS[s]) { gS[s] = p.cost; seen[s] = gen; prev[s] = -1; push(p.cost + hOf(p.n % NX, (p.n / NX) | 0), s) }
    }
    let exp = 0
    let bi0 = 0, bi1 = NX - 1, bj0 = 0, bj1 = NY - 1
    if (box) { bi0 = Math.max(0, Math.floor(box[0] / P)); bi1 = Math.min(NX - 1, Math.ceil(box[2] / P)); bj0 = Math.max(0, Math.floor(box[1] / P)); bj1 = Math.min(NY - 1, Math.ceil(box[3] / P)) }
    seen[SINK] = gen; gS[SINK] = Infinity
    while (hn) {
      const s = pop()
      if (s === SINK) break
      if (done[s] === gen) continue
      done[s] = gen
      if (++exp > limit) { totExp += exp; fails++; return false }
      const n = s >> 2, din = s & 3
      const g = gS[s]
      if (goalGen[n] === gen) {
        const p = gp[goalIdx[n]]
        const into = p.d ^ 1
        if (din !== p.d) {
          const c = leave(n, din, into, col)
          if (c < Infinity) {
            const tot = g + c + p.cost
            if (tot < gS[SINK]) { gS[SINK] = tot; prev[SINK] = s; push(tot, SINK) }
          }
        }
      }
      const i = n % NX, j = (n - i) / NX
      for (let d = 0; d < 4; d++) {
        if (d === (din ^ 1)) continue
        let m: number, e: number, ni = i, nj = j
        if (d === 0) { if (i >= bi1) continue; m = n + 1; e = n; ni++ }
        else if (d === 1) { if (i <= bi0) continue; m = n - 1; e = m; ni-- }
        else if (d === 2) { if (j >= bj1) continue; m = n + NX; e = n; nj++ }
        else { if (j <= bj0) continue; m = n - NX; e = m; nj-- }
        const tm = T[m]
        if (tm === 1 || tm === 2) continue
        if (corr && corrGen[((nj / C) | 0) * CX + ((ni / C) | 0)] !== corr) continue
        const ns = m * 4 + d
        if (done[ns] === gen) continue
        let c = leave(n, din, d, col)
        if (c === Infinity) continue
        c += P + (d < 2 ? uH[e] * pf + hH[e] * HF : uV[e] * pf + hV[e] * HF)
        const ng = g + c
        if (seen[ns] !== gen || ng < gS[ns]) { gS[ns] = ng; seen[ns] = gen; prev[ns] = s; push(ng + hOf(ni, nj), ns) }
      }
    }
    totExp += exp
    if (gS[SINK] === Infinity) return false
    let len = 0
    for (let c = prev[SINK]; c >= 0; c = prev[c]) len++
    const path = new Int32Array(len), dirs = new Uint8Array(len)
    let k = len
    for (let c = prev[SINK]; c >= 0; c = prev[c]) { k--; path[k] = c >> 2; dirs[k] = c & 3 }
    net.sp = sp.find((p) => p.n === path[0] && p.d === dirs[0]) || null
    net.ep = gp[goalIdx[path[len - 1]]]
    net.path = path; net.dirs = dirs; net.len = gS[SINK]
    return true
  }

  // occupancy bookkeeping for one net's path (k = +1 commit, -1 rip up)
  const apply = (net: Net, k: 1 | -1) => {
    const path = net.path, dirs = net.dirs
    if (!path || !dirs || !net.ep) return
    const L = path.length, oh = oH[net.col], ov = oV[net.col]
    for (let a = 0; a < L; a++) {
      const n = path[a]
      const din = dirs[a]
      const dout = a + 1 < L ? dirs[a + 1] : net.ep.d ^ 1
      if (din === dout) { if (din < 2) oh[n] += k; else ov[n] += k } else oT[n] += k
      occ[n] += k
      if (a + 1 < L) {
        const m = path[a + 1]
        if (dirs[a + 1] < 2) uH[Math.min(n, m)] += k; else uV[Math.min(n, m)] += k
      }
    }
  }
  // ---- global routing on 48 px cells: picks the corridor (and so the topology) of every link,
  // with the capacity of each cell boundary, congestion, estimated crossings and containment lines
  const C = 6, CX = Math.ceil(NX / C), CY = Math.ceil(NY / C), NC = CX * CY
  const capR = new Uint16Array(NC), capD = new Uint16Array(NC)        // boundary c | c+1 and c / c+CX
  const demR = new Uint16Array(NC), demD = new Uint16Array(NC)
  const gH = new Uint8Array(NC), gV = new Uint8Array(NC)              // containment lines a straight pass must cross
  const cH = [new Uint8Array(NC), new Uint8Array(NC), new Uint8Array(NC)], cV = [new Uint8Array(NC), new Uint8Array(NC), new Uint8Array(NC)]
  const corrGen = new Int32Array(NC)
  const gHist = new Float32Array(NC)      // blue crossings seen in a cell (refinement)
  let corrG = 0
  {
    const okH = (t: number) => t === 0 || t === 4, okV = (t: number) => t === 0 || t === 3
    for (let cy = 0; cy < CY; cy++) for (let cx = 0; cx < CX; cx++) {
      const c = cy * CX + cx
      const ia = cx * C, ib = Math.min(NX, ia + C), ja = cy * C, jb = Math.min(NY, ja + C)
      if (ib < NX) { let k = 0; for (let j = ja; j < jb; j++) if (okH(T[j * NX + ib - 1]) && okH(T[j * NX + ib])) k++; capR[c] = k }
      if (jb < NY) { let k = 0; for (let i = ia; i < ib; i++) if (okV(T[(jb - 1) * NX + i]) && okV(T[jb * NX + i])) k++; capD[c] = k }
      let v = 0, h = 0
      for (let i = ia; i < ib; i++) { for (let j = ja; j < jb; j++) if (T[j * NX + i] === 4) { v++; break } }
      for (let j = ja; j < jb; j++) { for (let i = ia; i < ib; i++) if (T[j * NX + i] === 3) { h++; break } }
      gV[c] = v; gH[c] = h
    }
  }
  const cellOf = (n: number) => { const i = n % NX, j = (n - i) / NX; return ((j / C) | 0) * CX + ((i / C) | 0) }
  type GNet = { cells: Int32Array; dirs: Uint8Array } | null
  const gpath = new Map<Net, GNet | undefined>()
  const gk = new Float64Array(4096 * 4)
  const gSeen = new Int32Array(NC * 4 + 1), gDone = new Int32Array(NC * 4 + 1), gPrev = new Int32Array(NC * 4 + 1), gG = new Float64Array(NC * 4 + 1)
  let gGen = 0
  void gk
  const globalRoute = (net: Net): GNet => {
    const gen = ++gGen
    hn = 0
    const col = net.col, xb = col * 3
    const gp = portsOf.get(net.B.id) || [], sp = portsOf.get(net.A.id) || []
    if (!gp.length || !sp.length) return null
    const goal = new Set(gp.map((p) => cellOf(p.n)))
    let ga = Infinity, gb = -Infinity, gy0 = Infinity, gy1 = -Infinity
    for (const c of goal) { const x = c % CX, y = (c - x) / CX; ga = Math.min(ga, x); gb = Math.max(gb, x); gy0 = Math.min(gy0, y); gy1 = Math.max(gy1, y) }
    const E = 1.2 * C * P
    const hOf = (c: number) => { const x = c % CX, y = (c - x) / CX; return E * ((x < ga ? ga - x : x > gb ? x - gb : 0) + (y < gy0 ? gy0 - y : y > gy1 ? y - gy1 : 0)) }
    const SK = NC * 4
    for (const p of sp) {
      const s = cellOf(p.n) * 4 + p.d
      if (gSeen[s] !== gen) { gSeen[s] = gen; gG[s] = 0; gPrev[s] = -1; push(hOf(s >> 2), s) }
    }
    gSeen[SK] = gen; gG[SK] = Infinity
    let exp = 0
    while (hn) {
      const s = pop()
      if (s === SK) break
      if (gDone[s] === gen) continue
      gDone[s] = gen
      if (++exp > 60000) return null
      const c = s >> 2, din = s & 3, g = gG[s]
      if (goal.has(c)) { if (g < gG[SK]) { gG[SK] = g; gPrev[SK] = s; push(g, SK) } }
      const x = c % CX, y = (c - x) / CX
      for (let d = 0; d < 4; d++) {
        if (d === (din ^ 1)) continue
        let m: number, cap: number, dem: number
        if (d === 0) { if (x + 1 >= CX) continue; m = c + 1; cap = capR[c]; dem = demR[c] }
        else if (d === 1) { if (x <= 0) continue; m = c - 1; cap = capR[m]; dem = demR[m] }
        else if (d === 2) { if (y + 1 >= CY) continue; m = c + CX; cap = capD[c]; dem = demD[c] }
        else { if (y <= 0) continue; m = c - CX; cap = capD[m]; dem = demD[m] }
        if (!cap) continue
        const ns = m * 4 + d
        if (gDone[ns] === gen) continue
        let cost = C * P + (dem >= cap ? 2500 * (dem - cap + 1) : (dem * 60) / cap) + gHist[m] * 600
        if (d !== din) cost += BEND
        else if (d < 2) cost += gV[c] * GREY[col] + cV[0][c] * X[xb] * 0.6 + cV[1][c] * X[xb + 1] * 0.6 + cV[2][c] * X[xb + 2] * 0.6
        else cost += gH[c] * GREY[col] + cH[0][c] * X[xb] * 0.6 + cH[1][c] * X[xb + 1] * 0.6 + cH[2][c] * X[xb + 2] * 0.6
        const ng = g + cost
        if (gSeen[ns] !== gen || ng < gG[ns]) { gG[ns] = ng; gSeen[ns] = gen; gPrev[ns] = s; push(ng + hOf(m), ns) }
      }
    }
    if (gG[SK] === Infinity) return null
    let len = 0
    for (let c = gPrev[SK]; c >= 0; c = gPrev[c]) len++
    const cells = new Int32Array(len), dirs = new Uint8Array(len)
    let k = len
    for (let c = gPrev[SK]; c >= 0; c = gPrev[c]) { k--; cells[k] = c >> 2; dirs[k] = c & 3 }
    return { cells, dirs }
  }
  const applyG = (net: Net, k: 1 | -1) => {
    const gpth = gpath.get(net) || null
    if (!gpth) return
    const { cells, dirs } = gpth
    cH[net.col][cells[0]] += k
    if (cells.length > 1) cH[net.col][cells[cells.length - 1]] += k
    for (let a = 0; a < cells.length; a++) {
      const c = cells[a]
      if (a + 1 < cells.length) {
        const d = dirs[a + 1], m = cells[a + 1]
        if (d < 2) demR[Math.min(c, m)] += k; else demD[Math.min(c, m)] += k
        if (a > 0 && dirs[a] === d) { if (d < 2) cH[net.col][c] += k; else cV[net.col][c] += k }
      }
    }
  }
  let corrCells = 0
  const corridor = (g: GNet, r: number, ends: RBox[]) => {
    const gen = ++corrG
    corrCells = 0
    if (!g) return 0
    for (const b of ends) {
      const m = STUB + C * P
      const x0 = Math.max(0, Math.floor((b.x - m) / (C * P))), x1 = Math.min(CX - 1, Math.floor((b.x + b.w + m) / (C * P)))
      const y0 = Math.max(0, Math.floor((b.y - m) / (C * P))), y1 = Math.min(CY - 1, Math.floor((b.y + b.h + m) / (C * P)))
      for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) if (corrGen[yy * CX + xx] !== gen) { corrGen[yy * CX + xx] = gen; corrCells++ }
    }
    for (const c of g.cells) {
      const x = c % CX, y = (c - x) / CX
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx, yy = y + dy
        if (xx >= 0 && yy >= 0 && xx < CX && yy < CY && corrGen[yy * CX + xx] !== gen) { corrGen[yy * CX + xx] = gen; corrCells++ }
      }
    }
    return gen
  }
  const routeNet = (net: Net, wide = false) => {
    const g = globalRoute(net)
    gpath.set(net, g)
    applyG(net, 1)
    const A = net.A, B = net.B
    const M = 400
    const box: [number, number, number, number] = [Math.min(A.x, B.x) - M, Math.min(A.y, B.y) - M, Math.max(A.x + A.w, B.x + B.w) + M, Math.max(A.y + A.h, B.y + B.h) + M]
    let ok = false
    const ends = [A, B]
    if (g) { corridor(g, wide ? 2 : 1, ends); ok = search(net, null, corrCells * C * C * 4, corrG) }
    if (!ok && g) { corridor(g, 4, ends); ok = search(net, null, corrCells * C * C * 4, corrG) }
    ok = ok || search(net, box, 120000, 0) || search(net, null, 400000, 0)
    if (!ok) { net.path = null; net.dirs = null; return }
    apply(net, 1)
  }
  // ---- per net: does it share a node / edge with another link, or cross a blue one?
  const conflict = (n: number) => { const pt = oT[n], ph = oH0[n] + oH1[n] + oH2[n], pv = oV0[n] + oV1[n] + oV2[n]; return pt + ph + pv > 1 && (pt > 0 || ph > 1 || pv > 1) }
  const blueX = (n: number, col: number) => {
    if (col === 2) return false
    // crossings at n between this net and others: blue x blue or blue x purple
    const h = oH0[n] + oH1[n] + oH2[n], v = oV0[n] + oV1[n] + oV2[n]
    if (!h || !v) return false
    return col === 0 ? (oH0[n] + oH1[n] > 0 && oV0[n] + oV1[n] > 0) : (oH0[n] > 0 || oV0[n] > 0)
  }
  // purple x purple (the only crossings left when reservedBy is drawn alone): next in priority
  const purpleX = (n: number, col: number) => col === 1 && oH1[n] > 0 && oV1[n] > 0
  const keyX = (n: number, col: number) => blueX(n, col) || purpleX(n, col)
  const netState = (net: Net) => {
    let over = 0, bx = 0
    const p = net.path, d = net.dirs
    if (!p || !d) return { over: 100, bx: 0 }
    for (let a = 0; a < p.length; a++) {
      const n = p[a]
      if (conflict(n)) over++
      else if (keyX(n, net.col)) bx++
      if (a && (d[a] < 2 ? uH[Math.min(n, p[a - 1])] : uV[Math.min(n, p[a - 1])]) > 1) over++
    }
    return { over, bx }
  }
  const evaluate = () => {
    let over = 0, xBB = 0, xPP = 0, xAll = 0, len = 0
    for (const net of nets) {
      const st = netState(net)
      over += st.over
      if (!net.path) continue
      len += net.len
      for (let a = 0; a < net.path.length; a++) {
        const n = net.path[a]
        const h = oH0[n] + oH1[n] + oH2[n], v = oV0[n] + oV1[n] + oV2[n]
        if (h && v) { xAll += 0.5; if (blueX(n, net.col)) xBB += 0.5; else if (purpleX(n, net.col)) xPP += 0.5 }
        if (T[n] === 3 || T[n] === 4) xAll++
      }
    }
    return { over, xBB, xPP, xAll, len, score: over * 1e8 + xBB * 1e5 + xPP * 1e4 + xAll * 1e3 + len }
  }
  const bumpHistory = () => {
    for (const net of nets) {
      const p = net.path, d = net.dirs
      if (!p || !d) continue
      for (let a = 0; a < p.length; a++) {
        const n = p[a]
        if (conflict(n)) hN[n] += 1
        if (a) {
          const m = Math.min(n, p[a - 1])
          if (d[a] < 2) { if (uH[m] > 1) hH[m] += 1 } else if (uV[m] > 1) hV[m] += 1
        }
      }
    }
  }
  type Snap = { path: Int32Array | null; dirs: Uint8Array | null; sp: Port | null; ep: Port | null; len: number; g: GNet | undefined }[]
  const snapNow = (): Snap => nets.map((n) => ({ path: n.path, dirs: n.dirs, sp: n.sp, ep: n.ep, len: n.len, g: gpath.get(n) }))
  for (const net of nets) routeNet(net)
  let ev = evaluate()
  let best: Snap = snapNow(), bestEv = ev, iters = 1, rerouted = 0
  const restore = (sn: Snap) => {
    for (const net of nets) { apply(net, -1); applyG(net, -1) }
    nets.forEach((net, k) => { net.path = sn[k].path; net.dirs = sn[k].dirs; net.sp = sn[k].sp; net.ep = sn[k].ep; net.len = sn[k].len; gpath.set(net, sn[k].g) })
    for (const net of nets) { apply(net, 1); applyG(net, 1) }
  }
  while ((ev.over > 0 || ev.xBB > 0 || ev.xPP > 0) && performance.now() - t0 < budgetMs && iters < 40) {
    iters++
    bumpHistory()
    pf *= PF_GROW
    const refine = ev.over === 0
    // legal: refine the links in a blue crossing with the full crossing costs and a wider corridor
    xd = refine ? X : XD
    const todo = nets.filter((n) => { const s = netState(n); return s.over > 0 || s.bx > 0 })
    if (!todo.length) break
    if (refine) {
      // legal: one link at a time, every other link in place, so each sees what it would cross
      for (const net of todo) { const p = net.path; if (p) for (let a = 0; a < p.length; a++) if (keyX(p[a], net.col)) gHist[cellOf(p[a])] += 1 }
      const k0 = iters % todo.length
      for (let a = 0; a < todo.length; a++) {
        const net = todo[(k0 + a) % todo.length]
        if (netState(net).bx === 0) continue
        apply(net, -1); applyG(net, -1)
        routeNet(net, true); rerouted++
        if (performance.now() - t0 > budgetMs) break
      }
    } else {
      for (const net of todo) { apply(net, -1); applyG(net, -1) }
      for (const net of todo) { routeNet(net, false); rerouted++ }
    }
    xd = XD
    ev = evaluate()
    if (ev.score < bestEv.score) { best = snapNow(); bestEv = ev }
    else if (refine && iters % 3 === 0) { restore(best); ev = bestEv }
  }
  // ---- legalise: links still sharing a lattice edge or node with another one are routed again, one by
  // one, around everything already placed (sharing then costs more than any detour)
  if (bestEv.over > 0) {
    restore(best)
    const keepPf = pf
    pf = 1e7
    for (let pass = 0; pass < 3; pass++) {
      let moved = 0
      for (const net of nets) {
        if (netState(net).over === 0) continue
        apply(net, -1); applyG(net, -1)
        routeNet(net, true)
        moved++
      }
      if (!moved) break
    }
    pf = keepPf
    ev = evaluate()
    if (ev.over < bestEv.over || (ev.over === bestEv.over && ev.score < bestEv.score)) { best = snapNow(); bestEv = ev }
  }
  // ---- geometry of the best routing
  const routes: RRoute[] = []
  nets.forEach((net, k) => {
    const b = best[k]
    if (!b.path || !b.dirs || !b.sp || !b.ep) { routes.push({ l: net.l, pts: fallback(net.A, net.B), routed: false }); return }
    const xy = (n: number): [number, number] => [(n % NX) * P, ((n / NX) | 0) * P]
    const pts: [number, number][] = [[b.sp.x, b.sp.y], xy(b.path[0])]
    for (let a = 1; a < b.path.length; a++) if (b.dirs[a] !== b.dirs[a - 1]) pts.push(xy(b.path[a - 1]))
    pts.push(xy(b.path[b.path.length - 1]), [b.ep.x, b.ep.y])
    routes.push({ l: net.l, pts: clean(pts), routed: true })
  })
  return { routes, stats: { iters, overuse: bestEv.over, ms: Math.round(performance.now() - t0), crossBB: bestEv.xBB, cross: bestEv.xAll, exp: totExp, fails, grid: N, rerouted } }
}

function fallback(A: RBox, B: RBox): [number, number][] {
  const a: [number, number] = [A.x + A.w, A.y + Math.round(A.headH / 2)], b: [number, number] = [B.x, B.y + Math.round(B.headH / 2)]
  const xm = Math.round((a[0] + b[0]) / 2)
  return [a, [xm, a[1]], [xm, b[1]], b]
}

// drop repeated and collinear points; never a slanted piece
export function clean(pts: [number, number][]): [number, number][] {
  const p2: [number, number][] = []
  for (const p of pts) {
    const q = p2[p2.length - 1]
    if (q && q[0] !== p[0] && q[1] !== p[1]) p2.push([q[0], p[1]])
    p2.push(p)
  }
  const out: [number, number][] = []
  for (const p of p2) {
    const n = out.length
    if (n && out[n - 1][0] === p[0] && out[n - 1][1] === p[1]) continue
    if (n >= 2) {
      const a = out[n - 2], b = out[n - 1]
      if ((a[0] === b[0] && b[0] === p[0]) || (a[1] === b[1] && b[1] === p[1])) { out[n - 1] = p; continue }
    }
    out.push(p)
  }
  return out
}
