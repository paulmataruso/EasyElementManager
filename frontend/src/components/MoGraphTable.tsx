// MO graph: the accessible table alternatives (objects + links of the current graph, the problem
// list) and the members list dialog used by "+N more" cards and rows.
import React, { useEffect, useMemo, useState } from 'react'
import { api, q } from '../api'
import { I } from '../icons'
import { Modal, SearchBox, Spinner, StatusChip } from './ui'
import { Actions, KindIcon } from './MoGraphDiagram'
import {
  DGraph, DNode, InstancesResp, KIND_WORD, Problem, STATUS_WORD, Tone, fmtN, iconKey, linkStatusWord, rdnOf, shortDn,
} from './MoGraphModel'

const probN = (p: { critical: number; warning: number }) => p.critical + p.warning
const probTone = (p: { critical: number; warning: number }): Tone => (p.critical ? 'critical' : p.warning ? 'warning' : 'good')

export function GraphTable({ g, act }: { g: DGraph; act: Actions }) {
  const byId = useMemo(() => new Map(g.nodes.map((n) => [n.id, n])), [g])
  const [filter, setFilter] = useState('')
  const f = filter.toLowerCase()
  const nodes = useMemo(() => {
    // tree order: depth-first from the roots
    const kids = new Map<string, DNode[]>()
    const roots: DNode[] = []
    for (const n of g.nodes) {
      if (n.parent && byId.has(n.parent)) { if (!kids.has(n.parent)) kids.set(n.parent, []); kids.get(n.parent)!.push(n) } else roots.push(n)
    }
    const out: { n: DNode; level: number }[] = []
    const walk = (n: DNode, level: number) => {
      out.push({ n, level })
      for (const k of (kids.get(n.id) || []).sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }))) walk(k, level + 1)
    }
    roots.forEach((r) => walk(r, 0))
    return out
  }, [g, byId])
  const links = g.links.filter((l) => l.kind !== 'contain')
    .sort((a, b) => (b.critical + b.warning) - (a.critical + a.warning) || a.kind.localeCompare(b.kind) || b.count - a.count)
  const name = (id: string) => byId.get(id)?.label || id
  const match = (s: string) => !f || s.toLowerCase().includes(f)
  const shownNodes = nodes.filter(({ n }) => match(`${n.label} ${n.cls} ${n.dn || ''} ${n.sub}`))
  const shownLinks = links.filter((l) => match(`${name(l.from)} ${name(l.to)} ${l.label} ${KIND_WORD[l.kind]}`))
  return (
    <div className="mg-table">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div style={{ width: 320 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter objects and links" /></div>
        <span className="muted small">{shownNodes.length} objects · {shownLinks.length} reference and reservedBy links{g.mode === 'overview' ? ' (aggregated per group)' : ''}</span>
      </div>
      <div className="table-wrap">
        <table className="t compact">
          <caption className="mg-cap">Objects ({shownNodes.length})</caption>
          <thead><tr><th>Object</th><th>Class</th><th>{g.mode === 'overview' ? 'Instances' : 'Role'}</th><th>Detail</th><th>Status</th><th className="num">Refs out</th><th className="num">Refs in</th><th className="num">reservedBy</th><th>Problems</th></tr></thead>
          <tbody>
            {shownNodes.map(({ n, level }) => (
              <tr key={n.id} className="clickable" onClick={() => act.primary(n)}>
                <td>
                  <span className="mg-tlabel" style={{ paddingLeft: level * 16 }}>
                    <span className="mg-tic"><KindIcon k={iconKey(n.cls, n.kind)} size={13} /></span>
                    <a href="#" onClick={(e) => { e.preventDefault(); e.stopPropagation(); act.primary(n) }}>{n.label}</a>
                    {n.tag && <span className={`mg-tag ${n.tag === 'Focus' ? 'focus' : ''}`}>{n.tag}</span>}
                  </span>
                </td>
                <td className="mono small">{n.kind === 'fold' || n.kind === 'more' ? '—' : n.cls}</td>
                <td className="small muted">{g.mode === 'overview' ? (n.count != null ? fmtN(n.count) : n.total) : n.role}</td>
                <td className="small">{n.sub}</td>
                <td>{n.status ? <StatusChip tone={n.tone} label={n.status} /> : <span className="faint">—</span>}</td>
                <td className="num">{n.counts.refsOut || ''}</td>
                <td className="num">{n.counts.refsIn || ''}</td>
                <td className="num">{n.counts.rbOut || ''}</td>
                <td>{probN(n.problems) ? <StatusChip tone={probTone(n.problems)} label={`${probN(n.problems)}`} /> : <span className="faint">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table className="t compact">
          <caption className="mg-cap">Links ({shownLinks.length})</caption>
          <thead><tr><th>From</th><th>Attribute</th><th>To</th><th>Kind</th><th className="num">Count</th><th>Status</th></tr></thead>
          <tbody>
            {shownLinks.map((l) => {
              const A = byId.get(l.from), B = byId.get(l.to)
              const tone: Tone = l.critical ? 'critical' : l.warning ? 'warning' : 'good'
              return (
                <tr key={l.id}>
                  <td>{A?.dn ? <a href="#" onClick={(e) => { e.preventDefault(); act.primary(A) }}>{A.label}</a> : A?.label || l.from}</td>
                  <td className="mono small">{l.kind === 'rb' ? 'reservedBy' : l.label}</td>
                  <td>{B?.dn ? <a href="#" onClick={(e) => { e.preventDefault(); act.primary(B) }}>{B.label}</a> : B?.label || l.to}</td>
                  <td className="small"><span className={`mg-sw k-${l.kind}`} />{KIND_WORD[l.kind]}</td>
                  <td className="num">{fmtN(l.count)}</td>
                  <td><StatusChip tone={tone} label={linkStatusWord(l)} /></td>
                </tr>
              )
            })}
            {!shownLinks.length && <tr><td colSpan={6} className="muted">No reference or reservedBy links in this view.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export const PROBLEM_KINDS: { kind: string; tone: Tone; label: string; help: string }[] = [
  { kind: 'dangling', tone: 'critical', label: 'Dangling references', help: 'A reference attribute names a DN that is not in the MO index.' },
  { kind: 'rb-dangling', tone: 'critical', label: 'reservedBy naming a missing MO', help: 'A reservedBy entry names a DN that is not in the MO index.' },
  { kind: 'rb-orphan', tone: 'warning', label: 'reservedBy without a reference', help: 'The reserving MO has no reference back to the reserved MO in the index.' },
  { kind: 'unacked', tone: 'warning', label: 'References missing from reservedBy', help: 'The target does not list the referring MO, although the same attribute is listed elsewhere.' },
  { kind: 'wrong-class', tone: 'warning', label: 'References to the wrong class', help: 'The target’s class differs from the class the MOM declares for the attribute.' },
]

export function ProblemSummary({ byKind, active, onPick }: { byKind: Record<string, number>; active: string; onPick: (k: string) => void }) {
  return (
    <div className="mg-psum" role="group" aria-label="Problems by kind">
      {PROBLEM_KINDS.map((p) => {
        const n = byKind[p.kind] || 0
        const tone: Tone = n ? p.tone : 'good'
        return (
          <button key={p.kind} type="button" className={`mg-pchip t-${tone} ${active === p.kind ? 'on' : ''} ${n ? '' : 'zero'}`} title={p.help}
            aria-pressed={active === p.kind} onClick={() => onPick(active === p.kind ? '' : p.kind)}>
            {tone === 'critical' ? <I.alertOct /> : tone === 'warning' ? <I.alertTri /> : <I.checkCircle />}
            <b>{fmtN(n)}</b><span>{p.label}</span>
          </button>
        )
      })}
    </div>
  )
}

export function ProblemsTable({ items, kind, onFocus, onOpen }: { items: Problem[]; kind: string; onFocus: (dn: string) => void; onOpen: (dn: string) => void }) {
  const [filter, setFilter] = useState('')
  const f = filter.toLowerCase()
  const shown = items.filter((p) => (!kind || p.kind === kind) && (!f || `${p.from} ${p.to} ${p.attr} ${p.detail}`.toLowerCase().includes(f)))
  const cell = (dn: string, exists: boolean) => exists
    ? <a href="#" className="mono" onClick={(e) => { e.preventDefault(); onFocus(dn) }} title={dn}>{shortDn(dn)}</a>
    : <span className="mono mg-missing" title={`${dn} is not in the MO index`}>{shortDn(dn)}</span>
  return (
    <div className="mg-table">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div style={{ width: 320 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter problems" /></div>
        <span className="muted small">{shown.length} of {items.length} problem{items.length === 1 ? '' : 's'}</span>
      </div>
      <div className="table-wrap">
        <table className="t">
          <caption className="mg-cap">Integrity problems ({shown.length})</caption>
          <thead><tr><th>Status</th><th>Problem</th><th>Referring / reserving MO</th><th>Attribute</th><th>Target / reserved MO</th><th>Detail</th><th /></tr></thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id}>
                <td><StatusChip tone={p.tone} label={p.tone === 'critical' ? 'Critical' : 'Warning'} /></td>
                <td className="small">{p.label}</td>
                <td>{cell(p.from, p.fromExists)}</td>
                <td className="mono small">{p.attr}</td>
                <td>{cell(p.to, p.toExists)}</td>
                <td className="small muted" style={{ maxWidth: 380 }}>{p.detail}</td>
                <td className="nowrap">
                  {p.fromExists && <button className="btn sm ghost icon" onClick={() => onFocus(p.from)} title="Focus on this MO" aria-label={`Focus on ${shortDn(p.from)}`}><KindIcon k="target" size={13} /></button>}
                  {p.fromExists && <button className="btn sm ghost icon" onClick={() => onOpen(p.from)} title="Open in Configuration" aria-label={`Open ${shortDn(p.from)} in Configuration`}><I.external /></button>}
                </td>
              </tr>
            ))}
            {!shown.length && (
              <tr><td colSpan={7}><div className="mg-allgood"><I.checkCircle />{items.length ? 'No problem of this kind.' : 'No integrity problems: every reference resolves and every reservedBy entry matches a reference.'}</div></td></tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="faint small" style={{ margin: 0 }}>
        References whose attribute never appears in a reservedBy list are normal (not every reference reserves its target) and are not listed here.
      </p>
    </div>
  )
}

/** List of MOs behind a "+N more" card or row: static DNs, or one class group read page by page. */
export function MembersModal({ title, members, group, onClose, onFocus, onOpen }: {
  title: string; members?: string[]; group?: string; onClose: () => void; onFocus: (dn: string) => void; onOpen: (dn: string) => void
}) {
  const [filter, setFilter] = useState('')
  const [data, setData] = useState<InstancesResp | null>(null)
  const [busy, setBusy] = useState(false)
  const [limit, setLimit] = useState(100)
  useEffect(() => {
    if (!group) return
    let off = false
    setBusy(true)
    const t = setTimeout(() => {
      api.get<InstancesResp>(`/api/mograph/instances?${q({ group, limit, q: filter })}`)
        .then((r) => { if (!off) setData(r) }).catch(() => {}).finally(() => { if (!off) setBusy(false) })
    }, filter ? 220 : 0)
    return () => { off = true; clearTimeout(t) }
  }, [group, filter, limit])
  const f = filter.toLowerCase()
  const rows = group
    ? (data?.items || []).map((x) => ({ dn: x.dn, label: x.label, sub: shortDn(x.parent || ''), status: x.status, tone: x.tone, counts: x.counts }))
    : (members || []).filter((d) => !f || d.toLowerCase().includes(f)).slice(0, limit).map((dn) => ({ dn, label: rdnOf(dn), sub: shortDn(dn.slice(0, dn.lastIndexOf(','))), status: '', tone: 'neutral' as Tone, counts: null as any }))
  const total = group ? data?.total ?? 0 : (members || []).filter((d) => !f || d.toLowerCase().includes(f)).length
  return (
    <Modal title={title} onClose={onClose} wide>
      <div className="stack" style={{ gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div style={{ width: 340 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter by DN" autoFocus /></div>
          <span className="muted small">{busy ? <Spinner label="Reading…" /> : `${fmtN(rows.length)} of ${fmtN(total)}`}</span>
        </div>
        <div className="table-wrap" style={{ maxHeight: '60vh' }}>
          <table className="t compact">
            <thead><tr><th>MO</th><th>Parent</th><th>Status</th><th className="num">Refs out</th><th className="num">Refs in</th><th /></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.dn}>
                  <td><a href="#" onClick={(e) => { e.preventDefault(); onFocus(r.dn) }}>{r.label}</a></td>
                  <td className="mono small muted">{r.sub}</td>
                  <td>{r.status ? <StatusChip tone={r.tone} label={r.status} /> : <span className="faint">—</span>}</td>
                  <td className="num">{r.counts ? r.counts.refsOut || '' : ''}</td>
                  <td className="num">{r.counts ? r.counts.refsIn || '' : ''}</td>
                  <td className="nowrap right">
                    <button className="btn sm ghost" onClick={() => onFocus(r.dn)}><KindIcon k="target" size={13} />Focus</button>
                    <button className="btn sm ghost icon" title="Open in Configuration" aria-label={`Open ${r.label} in Configuration`} onClick={() => onOpen(r.dn)}><I.external /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length < total && <div><button className="btn sm" onClick={() => setLimit((l) => l + 200)}>Show more</button></div>}
      </div>
    </Modal>
  )
}

export { STATUS_WORD }
