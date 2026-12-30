import React, { useMemo, useState } from 'react'
import { Tabs } from './ui'
import '../styles/rename.css'

type Sub = { old: string; new: string; cls: string; create: boolean; cascade?: boolean }
export type RenamePlan = {
  oldDn: string
  newDn: string
  subtree: Sub[]
  cascadeMembers?: Sub[]
  cascade?: { dn: string; cls: string; via: string }[]
  repoints?: { dn: string; attrs: string[] }[]
  nodeMaintained?: { dn: string; attr: string }[]
}

const leaf = (dn: string) => dn.split(',').pop() || dn
const val = (dn: string) => {
  const l = leaf(dn)
  const i = l.indexOf('=')
  return i >= 0 ? l.slice(i + 1) : l
}
const cls = (dn: string) => leaf(dn).split('=')[0]
const parentOf = (dn: string) => dn.slice(0, dn.lastIndexOf(','))

export function RenameViz({ plan }: { plan: RenamePlan }) {
  const [view, setView] = useState<'tree' | 'graph'>('tree')
  return (
    <div className="stack">
      <Tabs value={view} onChange={setView} tabs={[{ id: 'tree', label: 'Tree' }, { id: 'graph', label: 'Graph' }]} />
      {view === 'tree' ? <RenameTree plan={plan} /> : <RenameGraph plan={plan} />}
    </div>
  )
}

/* ----------------------------------------------------------------- nav-tree view */
function subtreeRows(members: Sub[], root: string, side: 'del' | 'add' | 'same') {
  const kidsOf = (oldDn: string) => members.filter((s) => parentOf(s.old) === oldDn)
  const rootSub = members.find((s) => s.old === root) || members[0]
  const node = (s: Sub, depth: number): React.ReactNode => {
    const dn = side === 'del' ? s.old : s.new
    const dotColor = side === 'del' ? 'var(--critical)' : side === 'same' ? 'var(--warning)' : 'var(--good)'
    return (
      <React.Fragment key={s.old}>
        <div className="tree-node" style={{ paddingLeft: depth * 16 + 6, cursor: 'default' }} title={dn}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', flex: '0 0 auto', background: dotColor }} />
          <span className="cls">{s.cls}</span>
          <span className="id">={val(dn)}</span>
          {side !== 'del' && !s.create && <span className="badge" title="Rebuilt automatically by the node">auto</span>}
        </div>
        {kidsOf(s.old).map((k) => node(k, depth + 1))}
      </React.Fragment>
    )
  }
  return rootSub ? node(rootSub, 0) : null
}

function RenameTree({ plan }: { plan: RenamePlan }) {
  const cascade = plan.cascade || []
  const cascadeMembers = plan.cascadeMembers || []
  const repoints = plan.repoints || []
  const nodeMaintained = plan.nodeMaintained || []
  return (
    <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start' }}>
      <div className="rename-col">
        <div className="rename-col-head"><span className="dot-del" /> Deleting <span className="muted">(current)</span></div>
        {subtreeRows(plan.subtree, plan.oldDn, 'del')}
      </div>
      <div style={{ alignSelf: 'center', color: 'var(--ink-3)', fontSize: 22 }}>→</div>
      <div className="rename-col">
        <div className="rename-col-head"><span className="dot-add" /> Creating <span className="muted">(new name)</span></div>
        {subtreeRows(plan.subtree, plan.oldDn, 'add')}
      </div>

      {cascade.length > 0 && (
        <div className="rename-col" style={{ minWidth: 240 }}>
          <div className="rename-col-head"><span className="dot-warn" /> Recreated in place <span className="muted">({cascade.length})</span></div>
          {cascade.map((c) => (
            <div key={c.dn}>
              {subtreeRows(cascadeMembers.filter((m) => m.old === c.dn || m.old.startsWith(c.dn + ',')), c.dn, 'same')}
              <div className="muted" style={{ fontSize: 11, paddingLeft: 20, marginBottom: 4 }}>via create-only {c.via}</div>
            </div>
          ))}
        </div>
      )}

      {(repoints.length > 0 || nodeMaintained.length > 0) && (
        <div className="rename-col" style={{ minWidth: 220 }}>
          {repoints.length > 0 && <>
            <div className="rename-col-head">References repointed <span className="muted">({repoints.length})</span></div>
            {repoints.map((r) => (
              <div key={r.dn} className="tree-node" style={{ cursor: 'default', paddingLeft: 6 }} title={r.dn}>
                <span className="cls">{cls(r.dn)}</span><span className="id">={val(r.dn)}</span>
                <span className="muted" style={{ fontSize: 11, marginLeft: 4 }}>· {r.attrs.join(', ')}</span>
              </div>
            ))}
          </>}
          {nodeMaintained.length > 0 && <>
            <div className="rename-col-head" style={{ marginTop: repoints.length ? 10 : 0 }}>Node-maintained <span className="muted">(auto, {nodeMaintained.length})</span></div>
            {nodeMaintained.map((n, i) => (
              <div key={i} className="tree-node faint" style={{ cursor: 'default', paddingLeft: 6 }} title={n.dn}>
                <span className="cls">{cls(n.dn)}</span><span className="id">={val(n.dn)}</span>
                <span className="muted" style={{ fontSize: 11, marginLeft: 4 }}>· {n.attr}</span>
              </div>
            ))}
          </>}
        </div>
      )}
    </div>
  )
}

/* ----------------------------------------------------------------- graph view */
type RefRow = { dn: string; label: string; kind: 'cascade' | 'repoint' | 'auto' }

function RenameGraph({ plan }: { plan: RenamePlan }) {
  const [after, setAfter] = useState(true)
  const COL = 200, ROW = 54, W = 168, H = 36

  const refs: RefRow[] = useMemo(() => [
    ...(plan.cascade || []).map((c) => ({ dn: c.dn, label: `${cls(c.dn)}=${val(c.dn)}  ·  ${c.via}`, kind: 'cascade' as const })),
    ...(plan.repoints || []).map((r) => ({ dn: r.dn, label: `${cls(r.dn)}=${val(r.dn)}  ·  ${r.attrs.join(', ')}`, kind: 'repoint' as const })),
    ...(plan.nodeMaintained || []).map((n) => ({ dn: n.dn, label: `${cls(n.dn)}=${val(n.dn)}  ·  ${n.attr}`, kind: 'auto' as const })),
  ], [plan])

  const { pos, rows, maxDepth } = useMemo(() => {
    const kidsOf = (oldDn: string) => plan.subtree.filter((s) => parentOf(s.old) === oldDn)
    const pos: Record<string, { x: number; y: number }> = {}
    let yc = 0
    const place = (oldDn: string, depth: number): number => {
      const kids = kidsOf(oldDn)
      let y: number
      if (!kids.length) y = yc++
      else { const ys = kids.map((k) => place(k.old, depth + 1)); y = (ys[0] + ys[ys.length - 1]) / 2 }
      pos[oldDn] = { x: depth, y }
      return y
    }
    place(plan.oldDn, 0)
    const maxDepth = Math.max(0, ...plan.subtree.map((s) => pos[s.old]?.x ?? 0))
    return { pos, rows: yc, maxDepth }
  }, [plan])

  const refCol = refs.length > 0 ? 1 : 0
  const bx = (depth: number) => (depth + refCol) * COL + 12
  const by = (row: number) => row * ROW + 30
  const totalW = bx(maxDepth) + W + 16
  const totalH = Math.max(rows, refs.length) * ROW + 44
  const color = after ? 'var(--good)' : 'var(--critical)'
  const refColor = (k: RefRow['kind']) => k === 'cascade' ? 'var(--warning)' : k === 'auto' ? 'var(--ink-4)' : 'var(--info)'

  const box = (x: number, y: number, title: string, sub: string, stroke: string, dash?: boolean) => (
    <g>
      <rect x={x} y={y} width={W} height={H} rx={8} style={{ fill: 'var(--surface-2)', stroke, strokeDasharray: dash ? '4 3' : undefined }} strokeWidth={1.5} />
      <text x={x + 9} y={y + 15} style={{ fill: 'var(--ink)', fontSize: 11.5, fontWeight: 600 }}>{title}</text>
      <text x={x + 9} y={y + 28} style={{ fill: 'var(--ink-2)', fontFamily: 'var(--mono)', fontSize: 10.5 }}>{sub}</text>
    </g>
  )

  return (
    <div className="stack">
      <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <div className="seg">
          <button className={!after ? 'on' : ''} onClick={() => setAfter(false)}>Before (delete)</button>
          <button className={after ? 'on' : ''} onClick={() => setAfter(true)}>After (create)</button>
        </div>
        <span className="muted" style={{ fontSize: 12 }}>
          <b style={{ color: 'var(--info)' }}>repoint</b> · <b style={{ color: 'var(--warning)' }}>recreated in place</b> · <span style={{ color: 'var(--ink-4)' }}>node-maintained (auto)</span>
        </span>
      </div>
      <div style={{ overflow: 'auto', border: '1px solid var(--hairline)', borderRadius: 10, background: 'var(--surface-1)' }}>
        <svg width={totalW} height={totalH} style={{ display: 'block', minWidth: '100%' }}>
          <defs>
            <marker id="rv-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
              <path d="M0,0 L8,4 L0,8 z" style={{ fill: 'var(--ink-3)' }} />
            </marker>
          </defs>
          {plan.subtree.map((s) => {
            if (s.old === plan.oldDn) return null
            const p = pos[parentOf(s.old)], c = pos[s.old]
            if (!p || !c) return null
            const x1 = bx(p.x) + W, y1 = by(p.y) + H / 2, x2 = bx(c.x), y2 = by(c.y) + H / 2, mx = (x1 + x2) / 2
            return <path key={'e' + s.old} d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} style={{ fill: 'none', stroke: 'var(--ink-4)' }} strokeWidth={1.25} />
          })}
          {refs.map((r, i) => {
            const root = pos[plan.oldDn]
            const x1 = bx(-refCol) + W, y1 = by(i) + H / 2, x2 = bx(root.x), y2 = by(root.y) + H / 2, mx = (x1 + x2) / 2
            return <path key={'r' + i} d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} markerEnd="url(#rv-arrow)" style={{ fill: 'none', stroke: refColor(r.kind) }} strokeWidth={1.25} strokeDasharray="4 3" />
          })}
          {refs.map((r, i) => <g key={'rb' + i}>{box(bx(-refCol), by(i), cls(r.dn) + '=' + val(r.dn), r.label.split('·')[1]?.trim() || '', refColor(r.kind), r.kind !== 'cascade')}</g>)}
          {plan.subtree.map((s) => {
            const p = pos[s.old]
            const dn = after ? s.new : s.old
            return <g key={'b' + s.old}>{box(bx(p.x), by(p.y), s.cls, '=' + val(dn), color)}</g>
          })}
        </svg>
      </div>
    </div>
  )
}
