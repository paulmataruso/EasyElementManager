// MO graph: data types (server payloads from /api/mograph/*) and the projections into the generic
// diagram model (DGraph) that MoGraphDiagram lays out and draws.
//
// Overview: the server sends the containment tree folded by class path (≈300 groups) plus the
// reference / reservedBy edges aggregated per group pair. The client keeps it whole and projects
// it onto whatever is expanded: every group maps to its nearest visible ancestor (or to the fold
// card it sits in) and the edges are summed per visible pair, so expanding needs no round trip.

export type Tone = 'good' | 'warning' | 'critical' | 'neutral'
export type LinkKind = 'contain' | 'ref' | 'rb'
export type Probs = { critical: number; warning: number }
export type Counts = { refsOut: number; refsIn: number; rbOut: number; rbIn: number; children: number }

export type Meta = {
  ts: number; indexTs: number | null; buildMs: number; mos: number; classes: number; groups: number
  links: { contain: number; ref: number; rb: number }
  refStatus: Record<string, number>; rbStatus: Record<string, number>
  problems: { total: number; critical: number; warning: number; byKind: Record<string, number> }
  status?: string
}
export type OvGroup = {
  id: string; parent: string | null; cls: string; q: string | null; mim: string; depth: number; count: number; missing: number
  dn: string | null; label: string; subMos: number; subClasses: number; kids: number
  refsOut: number; refsIn: number; rbOut: number; rbIn: number; problems: Probs; ownProblems: Probs; tone: Tone; status: string
}
export type OvEdge = { kind: 'ref' | 'rb'; from: string; to: string; count: number; attrs: Record<string, number>; status: Record<string, number>; critical: number; warning: number }
export type Overview = { groups: OvGroup[]; edges: OvEdge[]; meta: Meta }

export type FNode = {
  id: string; kind: 'mo' | 'missing' | 'fold' | 'more'; dn: string | null; cls: string; q: string | null; label: string; sub?: string
  role: 'focus' | 'ancestor' | 'child' | 'linked' | 'context' | 'more'; hop: number | null; tone: Tone; status: string
  depth: number; parent: string | null; counts: Counts; problems: Probs; attrs: [string, string][]; mim: string
  members?: string[]; total?: number; openable?: boolean; anchor?: string; direction?: 'in' | 'out'; linkKind?: LinkKind; attr?: string
  xl?: XLinks
}
// the MO's own link ends (references out, reservedBy entries, references in), capped server side
export type XLinks = { out: [string, string, string][]; outN: number; rb: [string, string][]; rbN: number; inn: [string, string, string][]; innN: number }
export type FLink = {
  id: string; kind: LinkKind; from: string; to: string; attrs: string[]; label: string; status: string; tone: Tone; count: number
  problems: number[]; breakdown: Record<string, number>
}
export type FocusGraph = { nodes: FNode[]; links: FLink[]; focus: string; hops: number; truncated: boolean; meta: Meta; crumbs: { dn: string; label: string }[] }
export type Problem = {
  id: number; kind: string; tone: Tone; label: string; from: string; attr: string; to: string; detail: string
  fromExists: boolean; toExists: boolean; fromClass: string; toClass: string
}
export type ProblemsResp = { items: Problem[]; nodes: FNode[]; links: FLink[]; meta: Meta; truncated?: boolean }
export type Instance = { dn: string; id: string; label: string; parent: string; tone: Tone; status: string; counts: Counts; problems: Probs }
export type InstancesResp = { group: string; cls: string; q: string | null; total: number; offset: number; items: Instance[] }

// ---------------------------------------------------------------- generic diagram model
export type DRow = { id: string; dn: string; label: string; tone: Tone; status: string; counts: Counts; problems: Probs; more?: number }
// a link end listed on a card (focus / problems views): "encapsulation → TnPort=TN_C", "reserved by VlanPort=UP.IF1"
export type XRow = { key: string; kind: 'ref' | 'rb' | 'in' | 'more'; attr: string; dn: string; label: string; tone: Tone; more?: number; members?: string[]; gone?: boolean }
export type DNode = {
  id: string; parent: string | null; depth: number
  kind: 'group' | 'mo' | 'missing' | 'fold' | 'more'
  label: string; tag?: string; sub: string; cls: string; dn: string | null; q?: string | null; mim?: string
  tone: Tone; status: string; problems: Probs
  role?: FNode['role']; hop?: number | null
  counts: Counts
  attrs?: [string, string][]
  dense?: boolean
  // overview groups
  count?: number; subMos?: number; subClasses?: number; kids?: number
  expandable?: boolean; open?: boolean
  rows?: DRow[]; rowsTotal?: number; rowsLoading?: boolean
  xrows?: XRow[]
  internal?: { ref: number; rb: number }
  xlinks?: number                  // links crossing the subtree boundary (overview groups)
  // folds / more
  members?: string[]; total?: number; openable?: boolean; foldOf?: string
}
export type DLink = {
  id: string; kind: LinkKind; from: string; to: string; label: string; attrs: [string, number][]; count: number
  tone: Tone; status: string; critical: number; warning: number; breakdown?: Record<string, number>
}
export type DGraph = { mode: 'overview' | 'focus' | 'problems'; nodes: DNode[]; links: DLink[]; focus?: string | null }

export const KIND_WORD: Record<LinkKind, string> = { contain: 'Containment', ref: 'Reference', rb: 'reservedBy' }
export const STATUS_WORD: Record<string, string> = {
  ok: 'Consistent', reserved: 'Reserved (listed in reservedBy)', plain: 'Plain reference', dangling: 'Dangling: target not in index',
  'rb-dangling': 'reservedBy names a missing MO', 'rb-orphan': 'reservedBy without a reference', unacked: 'Missing from the target’s reservedBy',
  'wrong-class': 'Target has the wrong class',
}
export const linkStatusWord = (l: { tone: Tone; status: string; critical: number; warning: number; count: number; kind: LinkKind }) => {
  if (l.kind === 'contain') return 'Contains'
  if (l.critical || l.warning) {
    const n = l.critical + l.warning
    return l.count > 1 ? `${n} of ${l.count} inconsistent` : STATUS_WORD[l.status] || 'Inconsistent'
  }
  return l.kind === 'rb' ? 'Matches a reference' : l.status === 'reserved' ? 'Reserved' : 'OK'
}

const RANK: Record<Tone, number> = { good: 0, neutral: 1, warning: 2, critical: 3 }
export const worst = (a: Tone, b: Tone): Tone => (RANK[a] >= RANK[b] ? a : b)
export const fmtN = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString('en-US'))
export const shortDn = (dn: string) => (dn || '').replace(/^ManagedElement=1,/, '')
export const rdnOf = (dn: string) => dn.slice(dn.lastIndexOf(',') + 1)
export const clsOfDn = (dn: string) => rdnOf(dn).split('=')[0]
const ZERO: Counts = { refsOut: 0, refsIn: 0, rbOut: 0, rbIn: 0, children: 0 }

// ---------------------------------------------------------------- overview projection
export const FOLD_AT = 10        // a group opening onto more child classes than this folds the quiet ones
export const ROWS_SHOWN = 6      // instance rows inside an open multi-instance group

export type OvState = {
  open: Set<string>               // group ids whose children are shown
  showAll: Set<string>            // groups whose quiet children are not folded
  kinds: Set<LinkKind>
  problemsOnly: boolean
  cls: string                     // class filter ('' = none)
  rows: Map<string, InstancesResp | 'loading'>
}

export type OvIndex = {
  byId: Map<string, OvGroup>; kids: Map<string, string[]>
  sub: Map<string, { refs: number; rb: number }>   // links touching the subtree (either end)
  root: string | null
}

export function indexOverview(ov: Overview): OvIndex {
  const byId = new Map(ov.groups.map((g) => [g.id, g]))
  const kids = new Map<string, string[]>()
  for (const g of ov.groups) {
    if (!g.parent) continue
    if (!kids.has(g.parent)) kids.set(g.parent, [])
    kids.get(g.parent)!.push(g.id)
  }
  kids.forEach((v) => v.sort((a, b) => byId.get(a)!.cls.localeCompare(byId.get(b)!.cls)))
  // links touching a subtree from outside it (cross links), so quiet groups can be folded
  const sub = new Map<string, { refs: number; rb: number }>()
  const bump = (id: string, k: 'refs' | 'rb', n: number) => {
    if (!sub.has(id)) sub.set(id, { refs: 0, rb: 0 })
    sub.get(id)![k] += n
  }
  const chain = (id: string) => { const out: string[] = []; let c: string | null = id; while (c) { out.push(c); c = byId.get(c)?.parent ?? null } return out }
  for (const e of ov.edges) {
    const a = chain(e.from), b = new Set(chain(e.to))
    const k = e.kind === 'ref' ? 'refs' : 'rb'
    for (const x of a) if (!b.has(x)) bump(x, k, e.count)
    const aa = new Set(a)
    for (const x of b) if (!aa.has(x)) bump(x, k, e.count)
  }
  const root = ov.groups.find((g) => !g.parent)?.id ?? null
  return { byId, kids, sub, root }
}

export function projectOverview(ov: Overview, ix: OvIndex, st: OvState): DGraph {
  const { byId, kids } = ix
  const visible = new Set<string>()
  const foldOf = new Map<string, string>()       // hidden group -> fold card id
  const folds = new Map<string, { parent: string; members: string[] }>()
  const quiet = (id: string) => {
    const g = byId.get(id)!
    const s = ix.sub.get(id)
    return !g.kids && !(s && ((st.kinds.has('ref') && s.refs) || (st.kinds.has('rb') && s.rb))) && !g.problems.critical && !g.problems.warning && !g.missing
  }
  // class filter: the groups of that class, the groups they link to, and the ancestors of both
  let forced: Set<string> | null = null
  if (st.cls) {
    const target = new Set(ov.groups.filter((g) => g.cls === st.cls).map((g) => g.id))
    const keep = new Set(target)
    for (const e of ov.edges) {
      if (!st.kinds.has(e.kind)) continue
      if (st.problemsOnly && !(e.critical || e.warning)) continue
      if (target.has(e.from)) keep.add(e.to)
      if (target.has(e.to)) keep.add(e.from)
    }
    forced = new Set<string>()
    for (const id of keep) { let c: string | null = id; while (c) { forced.add(c); c = byId.get(c)?.parent ?? null } }
  }
  const walk = (id: string) => {
    visible.add(id)
    const ks = kids.get(id) || []
    if (forced) {
      // class filter: only the forced path, plus the children of a target group the user opened
      for (const k of ks) if (forced.has(k)) walk(k)
      if (!(byId.get(id)!.cls === st.cls && st.open.has(id))) return
    } else if (!st.open.has(id)) return
    const cand = forced ? ks.filter((k) => !forced!.has(k)) : ks
    if (cand.length > FOLD_AT && !st.showAll.has(id)) {
      const loud = cand.filter((k) => !quiet(k)), calm = cand.filter((k) => quiet(k))
      for (const k of loud) walk(k)
      if (calm.length > 1) {
        const fid = `fold:${id}`
        folds.set(fid, { parent: id, members: calm })
        for (const k of calm) foldOf.set(k, fid)
      } else for (const k of calm) walk(k)
    } else for (const k of cand) walk(k)
  }
  if (ix.root) walk(ix.root)
  const rep = (id: string): string | null => {
    let c: string | null = id
    while (c) {
      if (visible.has(c)) return c
      if (foldOf.has(c)) return foldOf.get(c)!
      c = byId.get(c)?.parent ?? null
    }
    return null
  }
  // edges
  const links = new Map<string, DLink & { attrMap: Map<string, number> }>()
  const internal = new Map<string, { ref: number; rb: number }>()
  for (const e of ov.edges) {
    if (!st.kinds.has(e.kind)) continue
    if (st.problemsOnly && !(e.critical || e.warning)) continue
    const a = rep(e.from), b = rep(e.to)
    if (!a || !b) continue
    if (a === b) {
      if (!internal.has(a)) internal.set(a, { ref: 0, rb: 0 })
      internal.get(a)![e.kind] += e.count
      continue
    }
    const id = `${e.kind}|${a}|${b}`
    let l = links.get(id)
    if (!l) {
      l = { id, kind: e.kind, from: a, to: b, label: '', attrs: [], count: 0, tone: 'neutral', status: 'ok', critical: 0, warning: 0, breakdown: {}, attrMap: new Map() }
      links.set(id, l)
    }
    l.count += e.count
    l.critical += e.critical
    l.warning += e.warning
    for (const [k, n] of Object.entries(e.attrs)) l.attrMap.set(k, (l.attrMap.get(k) || 0) + n)
    for (const [k, n] of Object.entries(e.status)) l.breakdown![k] = (l.breakdown![k] || 0) + n
  }
  const out: DLink[] = []
  for (const l of links.values()) {
    const { attrMap, ...rest } = l
    const attrs = Array.from(attrMap.entries()).sort((x, y) => y[1] - x[1])
    const tone: Tone = l.critical ? 'critical' : l.warning ? 'warning' : 'neutral'
    const status = l.critical ? (l.breakdown!.dangling ? 'dangling' : 'rb-dangling') : l.warning ? (Object.keys(l.breakdown!).find((k) => ['unacked', 'rb-orphan', 'wrong-class'].includes(k)) || 'ok') : (l.kind === 'ref' && l.breakdown!.reserved === l.count ? 'reserved' : 'ok')
    out.push({ ...rest, attrs, label: attrs.slice(0, 3).map(([k]) => k).join(' · ') + (attrs.length > 3 ? ` +${attrs.length - 3}` : ''), tone, status })
  }
  // nodes
  const nodes: DNode[] = []
  for (const id of visible) {
    const g = byId.get(id)!
    const open = st.open.has(id) || (!!forced && (kids.get(id) || []).some((k) => forced!.has(k)))
    const r = st.rows.get(id)
    let rows: DRow[] | undefined
    let rowsTotal: number | undefined
    if (open && g.count > 1 && r && r !== 'loading') {
      rows = r.items.slice(0, ROWS_SHOWN).map((x) => ({ id: x.dn, dn: x.dn, label: x.label, tone: x.tone, status: x.status, counts: x.counts, problems: x.problems }))
      rowsTotal = r.total
      if (r.total > ROWS_SHOWN) rows.push({ id: `more:${id}`, dn: '', label: `+${fmtN(r.total - ROWS_SHOWN)} more`, tone: 'neutral', status: '', counts: ZERO, problems: { critical: 0, warning: 0 }, more: r.total - ROWS_SHOWN })
    }
    // every group card stands for MOs the node has (a dangling reference is a problem of the group
    // holding it, counted in its problem badge; it never makes a card of its own)
    const probs = open ? g.ownProblems : g.problems
    nodes.push({
      id, parent: g.parent && visible.has(g.parent) ? g.parent : null, depth: g.depth, kind: 'group',
      label: g.label, tag: g.count > 1 ? `×${fmtN(g.count)}` : undefined,
      sub: g.kids && !open ? `${fmtN(g.subMos)} MOs · ${g.subClasses} class${g.subClasses === 1 ? '' : 'es'}`
        : g.count > 1 ? `${fmtN(g.count)} instances${g.kids ? ` · ${g.kids} child class${g.kids === 1 ? '' : 'es'}` : ''}`
        : g.kids ? `${g.kids} child class${g.kids === 1 ? '' : 'es'}` : g.mim || g.cls,
      cls: g.cls, dn: g.dn, q: g.q, mim: g.mim, tone: g.tone, status: g.status, problems: probs,
      counts: { refsOut: g.refsOut, refsIn: g.refsIn, rbOut: g.rbOut, rbIn: g.rbIn, children: g.kids },
      count: g.count, subMos: g.subMos, subClasses: g.subClasses, kids: g.kids,
      expandable: g.kids > 0 || g.count > 1, open, rows, rowsTotal, rowsLoading: open && g.count > 1 && r === 'loading',
      internal: internal.get(id), xlinks: (ix.sub.get(id)?.refs || 0) + (ix.sub.get(id)?.rb || 0),
    })
  }
  for (const [fid, f] of folds) {
    const ms = f.members.map((m) => byId.get(m)!)
    const mosN = ms.reduce((a, g) => a + g.subMos, 0)
    nodes.push({
      id: fid, parent: f.parent, depth: byId.get(f.parent)!.depth + 1, kind: 'fold', label: `+${ms.length} more classes`,
      sub: `${fmtN(mosN)} MO${mosN === 1 ? '' : 's'}${st.kinds.has('ref') || st.kinds.has('rb') ? ' without drawn links' : ''}`, cls: ms.slice(0, 3).map((g) => g.cls).join(', ') + (ms.length > 3 ? '…' : ''), dn: null,
      tone: 'neutral', status: '', problems: { critical: 0, warning: 0 }, counts: ZERO, members: ms.map((g) => g.id), total: ms.length, foldOf: f.parent, openable: true,
    })
  }
  if (st.kinds.has('contain')) {
    for (const n of nodes) if (n.parent) out.push({ id: `contain|${n.parent}|${n.id}`, kind: 'contain', from: n.parent, to: n.id, label: '', attrs: [], count: 1, tone: 'neutral', status: 'ok', critical: 0, warning: 0 })
  }
  return { mode: 'overview', nodes, links: out }
}

// ---------------------------------------------------------------- focus / problems projection
const plural = (n: number, w: string) => `${n} ${n === 1 ? w : w === 'child' ? 'children' : w + 's'}`

const LINK_TONE: Record<string, Tone> = { dangling: 'critical', 'rb-dangling': 'critical', unacked: 'warning', 'rb-orphan': 'warning', 'wrong-class': 'warning' }
// card rows for link ends the diagram does not draw (always on the focused MO)
function xrowsOf(n: FNode, kinds: Set<LinkKind>, isFocus: boolean): XRow[] | undefined {
  const x = n.xl
  if (!x || n.kind === 'fold' || n.kind === 'more') return undefined
  if (n.role === 'ancestor' || n.role === 'context') return undefined
  const rows: XRow[] = []
  const showRef = isFocus || !kinds.has('ref'), showRb = isFocus || !kinds.has('rb')
  const all: XRow[] = []
  // an end naming an MO the node does not have is never drawn as a card or line: it is always a row
  // here, on the MO that holds it, marked as not on the node
  let gone = 0
  for (const [attr, dn, stt] of x.out) {
    const g = stt === 'dangling'
    if (g) gone++
    if (showRef || g) all.push({ key: `o|${attr}|${dn}`, kind: 'ref', attr, dn, label: rdnOf(dn), tone: LINK_TONE[stt] || 'neutral', gone: g })
  }
  for (const [dn, stt] of x.rb) {
    const g = stt === 'rb-dangling'
    if (g) gone++
    if (showRb || g) all.push({ key: `b|${dn}`, kind: 'rb', attr: 'reservedBy', dn, label: rdnOf(dn), tone: LINK_TONE[stt] || 'neutral', gone: g })
  }
  if (isFocus) {
    const listed = new Set(all.filter((r) => r.kind === 'rb').map((r) => r.dn))
    for (const [attr, dn, stt] of x.inn) if (!listed.has(dn)) all.push({ key: `i|${attr}|${dn}`, kind: 'in', attr, dn, label: rdnOf(dn), tone: LINK_TONE[stt] || 'neutral' })
  }
  const total = (showRef ? x.outN : 0) + (showRb ? x.rbN : 0) + (isFocus ? Math.max(0, x.innN - all.filter((r) => r.kind === 'rb').length) : 0)
    + (!showRef ? all.filter((r) => r.gone && r.kind === 'ref').length : 0) + (!showRb ? all.filter((r) => r.gone && r.kind === 'rb').length : 0)
  const cap = Math.max(isFocus ? 6 : 2, Math.min(gone, 6))
  // problems first, then the order the node lists them in
  all.sort((a, b) => (a.gone ? 0 : a.tone === 'neutral' ? 2 : 1) - (b.gone ? 0 : b.tone === 'neutral' ? 2 : 1))
  rows.push(...all.slice(0, cap))
  const more = total - rows.length
  if (more > 0) rows.push({ key: 'more', kind: 'more', attr: '', dn: n.dn || '', label: `+${more} more link end${more === 1 ? '' : 's'}`, tone: 'neutral', more, members: Array.from(new Set(all.slice(cap).map((r) => r.dn))) })
  return rows.length ? rows : undefined
}

export function projectFocus(g: { nodes: FNode[]; links: FLink[]; focus?: string | null }, mode: 'focus' | 'problems', st: { kinds: Set<LinkKind>; problemsOnly: boolean }): DGraph {
  const focus = g.focus || null
  const ids = new Set(g.nodes.map((n) => n.id))
  // how each node is linked to the focus (for the sub line)
  const via = new Map<string, string[]>()
  for (const l of g.links) {
    if (l.kind === 'contain' || !focus) continue
    // rb links run reserved MO -> reserver; ref links run referring MO -> target
    if (l.from === focus) { const k = l.to; if (!via.has(k)) via.set(k, []); via.get(k)!.push(l.kind === 'rb' ? 'reserves the focus' : `${l.attrs.join(', ')} target`) }
    if (l.to === focus) { const k = l.from; if (!via.has(k)) via.set(k, []); via.get(k)!.push(l.kind === 'rb' ? 'reserved by the focus' : `refers via ${l.attrs.join(', ')}`) }
  }
  const nodes: DNode[] = g.nodes.map((n) => {
    const c = n.counts
    let sub = n.sub || ''
    if (!sub) {
      if (n.kind === 'missing') sub = 'Not in the MO index'
      else if (n.role === 'focus') sub = [c.refsOut && plural(c.refsOut, 'ref'), c.refsIn && `${c.refsIn} referrer${c.refsIn === 1 ? '' : 's'}`, c.rbOut && `reserved by ${c.rbOut}`, c.rbIn && `reserves ${c.rbIn}`].filter(Boolean).join(' · ') || 'No reference links'
      else if (via.has(n.id)) sub = via.get(n.id)!.join(' · ')
      else if (n.role === 'ancestor' || n.role === 'context') sub = plural(c.children, 'child')
      else sub = [c.refsOut && plural(c.refsOut, 'ref'), c.refsIn && `${c.refsIn} in`, c.rbOut && `reserved by ${c.rbOut}`, c.rbIn && `reserves ${c.rbIn}`, c.children && plural(c.children, 'child')].filter(Boolean).join(' · ') || 'No reference links'
    }
    return {
      id: n.id, parent: n.parent && ids.has(n.parent) ? n.parent : null, depth: n.depth ?? 0, kind: n.kind,
      label: n.label, tag: n.role === 'focus' ? 'Focus' : n.kind === 'mo' && n.hop ? `${n.hop} hop${n.hop > 1 ? 's' : ''}` : undefined,
      sub, cls: n.cls, dn: n.dn, q: n.q, mim: n.mim, tone: n.tone, status: n.status, problems: n.problems, role: n.role, hop: n.hop,
      counts: n.counts, attrs: n.attrs, dense: n.role === 'ancestor' || n.role === 'context',
      members: n.members, total: n.total, openable: n.openable,
      xrows: mode === 'focus' ? xrowsOf(n, st.kinds, n.role === 'focus') : undefined,
    }
  })
  const links: DLink[] = []
  for (const l of g.links) {
    if (!st.kinds.has(l.kind)) continue
    const crit = l.kind === 'contain' ? 0 : Object.entries(l.breakdown || {}).filter(([k]) => k === 'dangling' || k === 'rb-dangling').reduce((a, [, n]) => a + n, 0)
    const warn = l.kind === 'contain' ? 0 : Object.entries(l.breakdown || {}).filter(([k]) => ['unacked', 'rb-orphan', 'wrong-class'].includes(k)).reduce((a, [, n]) => a + n, 0)
    if (st.problemsOnly && l.kind !== 'contain' && !(crit || warn)) continue
    const attrCounts = new Map<string, number>()
    for (const a of l.attrs) attrCounts.set(a, (attrCounts.get(a) || 0) + 1)
    links.push({ id: l.id, kind: l.kind, from: l.from, to: l.to, label: l.label, attrs: Array.from(attrCounts.entries()), count: l.count, tone: l.tone, status: l.status, critical: crit, warning: warn, breakdown: l.breakdown })
  }
  return { mode, nodes, links, focus }
}

// ---------------------------------------------------------------- icons by class family
export function iconKey(cls: string, kind: DNode['kind']): string {
  if (kind === 'fold' || kind === 'more') return 'stack'
  if (kind === 'missing') return 'ghost'
  const c = cls || ''
  if (c === 'ManagedElement') return 'bbu'
  if (/^(ENodeBFunction|GNBDU|GNBCUCP|GNBCUUP|NodeBFunction|BtsFunction)/.test(c)) return 'cpu'
  if (/^(EUtranCell|NRCell|NbIotCell)/.test(c)) return 'hex'
  if (/(SectorCarrier|Frequency|FreqRelation|CellRelation|Carrier)/.test(c)) return 'wave'
  if (/^(SectorEquipmentFunction|AntennaUnit|AntennaSubunit|AuPort|RfBranch|RfPort|MulticastAntennaBranch)/.test(c)) return 'sector'
  if (/^(Transport|Router|InterfaceIPv[46]|AddressIPv[46]|RouteTableIPv[46]Static|Dst|NextHop)/.test(c)) return 'router'
  if (/^(EthernetPort|VlanPort|TnPort|Bridge|LagPort)/.test(c)) return 'eth'
  if (/^(Sctp|TermPoint|ExternalENodeB|ExternalGNodeB)/.test(c)) return 'link'
  if (/(Sync|Clock|Ntp|TimeSync|TimeSettings)/.test(c)) return 'clock'
  if (/^(Equipment|FieldReplaceableUnit|Cabinet|SupportUnit|EcBus|EnergyMeter|Climate|ExternalPower|PowerSupply|Fan)/.test(c)) return 'hub'
  if (/^(RiPort|RiLink|SfpModule|SfpChannel|Transceiver)/.test(c)) return 'fiber'
  if (/^(Pm|Measurement|PmGroup|PmJob|Event)/.test(c)) return 'chart'
  if (/^(SecM|CertM|Ldap|Tls|Ssh|UserManagement|LocalAuthorization|Role|Rule|Authentication|Authorization|TrustCategory|NodeCredential|VendorCredential|Cert)/.test(c)) return 'key'
  if (/^(Lm|Feature|Capacity|License)/.test(c)) return 'tag'
  if (/^(Sw|Brm|BrM|Backup|Upgrade)/.test(c)) return 'package'
  if (/^(Fm|Alarm|HealthCheck|HcRule|Log)/.test(c)) return 'bell'
  if (/^(SystemFunctions|SysM|NodeSupport|Schema|HwInventory|HwItem)/.test(c)) return 'gear'
  if (/(Profile|Table|Qci|Drx|Rlf)/.test(c)) return 'sliders'
  return 'cube'
}
