// Topology data model: graph types from GET /api/topology/graph and the compact / expanded view built from it.
// Shared by every layout variant (see variants.ts) and the renderer (Topology.tsx).

// ---------------------------------------------------------------- data
export type Tone = 'good' | 'warning' | 'critical' | 'neutral'
export type Alarms = { count: number; severity: string; items: { severity: string; problem: string; source: string; time?: string; dn?: string }[] }
export type GNode = {
  id: string; kind: string; layer: number; label: string; sub: string; meta: string; dn: string | null; cls: string | null
  parent: string | null; detail: boolean; state: { admin?: string | null; oper?: string | null; avail: string[] }
  tone: Tone; status: string; details: Record<string, any>; tags: string[]; alarms: Alarms | null
  pci?: number | null; tac?: number | null
  ue?: number | null      // cells: average RRC-connected UEs over the latest 15-min PM ROP
  // cells: highest modulation the cell runs (its setting as far as the licensed, active features allow) and the setting
  qam?: { dl: string; ul: string; dlSet: string; ulSet: string; dlWhy: string; ulWhy: string } | null
  ca?: { name: string; group: string; role: 'P' | 'S' } | null   // carrier aggregation: CA config name + group
  size?: number           // client-side cell groups: number of cells folded in
}
export type GEdge = { id: string; from: string; to: string; kind: string; tone: Tone; label: string; details?: Record<string, any> }
export type Graph = { nodes: GNode[]; edges: GEdge[]; layers: { id: number; key: string; label: string }[]; meta: any }

export const RANK: Record<Tone, number> = { good: 0, neutral: 1, warning: 2, critical: 3 }
export const worst = (a: Tone, b: Tone): Tone => (RANK[a] >= RANK[b] ? a : b)
export const uniq = <T,>(xs: T[]) => Array.from(new Set(xs))
export const toneWord = (t: Tone) => (t === 'good' ? 'OK' : t === 'warning' ? 'Warning' : t === 'critical' ? 'Fault' : 'Configured')

export const KIND: Record<string, string> = {
  mme: 'MME', amf: 'AMF', x2: 'X2 peer', x2nr: 'EN-DC peer', xn: 'Xn peer', ntp: 'NTP server', sync: 'Sync reference',
  router: 'Router', sctp: 'SCTP endpoint', ipv4: 'IPv4 address', ipv6: 'IPv6 address', route: 'Static route', interface: 'IP interface',
  vlan: 'VLAN port', lagport: 'LAG port', bridge: 'Bridge', baseband: 'Baseband unit', enodeb: 'eNodeB function', gnbdu: 'gNB-DU function',
  gnbcucp: 'gNB-CU-CP function', gnbcuup: 'gNB-CU-UP function', nodeb: 'NodeB function', bts: 'BTS function', clock: 'Radio equipment clock',
  tnport: 'TN port', syncport: 'Sync port', riport: 'RI port', radio: 'Radio unit', iru: 'Indoor radio unit', radiodot: 'Radio Dot',
  sector: 'Sector equipment', carrier: 'Sector carrier', nrcarrier: 'NR sector carrier', lte: 'LTE cell', nr: 'NR cell',
  cellgroup: 'Cell group', placeholder: 'Cells', more: 'More cells', sfp: 'SFP module', rilink: 'RI link',
}


// ---------------------------------------------------------------- view (compact / expanded)
export type VLink = { id: string; from: string; to: string; tone: Tone; label: string; kind: string; via: string[] }
export type View = { byId: Map<string, GNode>; cards: GNode[]; rows: Map<string, GNode[]>; allRows: Map<string, GNode[]>; links: VLink[]; unit: (id: string) => string }

export const ROW_RANK: Record<string, number> = {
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
export const GROUP_AT = 10     // more cell cards than this start grouping
export const GROUP_MIN = 3     // smallest group
export const GROUP_SHOW = 5    // rows shown before "+N more" (3 once there are many cells)
export function groupCells(byId: Map<string, GNode>, cards: GNode[], rows: Map<string, GNode[]>, links: VLink[], unit: (id: string) => string, open: Set<string>) {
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

