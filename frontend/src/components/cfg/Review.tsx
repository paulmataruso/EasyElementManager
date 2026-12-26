import React, { useEffect, useMemo, useRef, useState } from 'react'
import { I } from '../../icons'
import { shortDn } from '../../store'
import { fmtBytes } from '../ui'
import { ValueView } from '../Value'
import { AttrRow, CfgFile, Counts, FILE_KIND, ImpChange, Problem, Report, Section } from './types'

// Review of an import: files in the order they would run, their sections (one per rpc), and the changes of
// each section with a checkbox. Values are shown as the node would get them (secrets masked).

export type Filter = 'all' | 'problems' | 'selected' | 'changes'
const FRAME = new Set(['hello', 'close-session'])
const PAGE = 80

const OP_LABEL: Record<string, string> = { create: 'create', set: 'set', delete: 'delete', unchanged: 'no change', refused: 'refused' }
const ROLE_LABEL: Record<string, string> = {
  siteBasic: 'siteBasic', siteEquipment: 'siteEquipment', optionalFeature: 'optionalFeature', siteInstallation: 'siteInstallation',
  nodeConfiguration: 'nodeConfiguration', remoteNodeConfiguration: 'remoteNodeConfiguration',
}

export function hasProblem(c: ImpChange, level?: 'error' | 'warn') {
  const all = [...c.problems, ...c.attrs.flatMap((a) => a.problems || [])]
  return level ? all.some((p) => p.level === level) : all.some((p) => p.level !== 'info')
}

export function Review({ rep, isSel, toggle, filter, text }: {
  rep: Report
  isSel: (c: ImpChange) => boolean
  toggle: (ids: string[], on: boolean) => void
  filter: Filter
  text: string
}) {
  const byId = useMemo(() => new Map(rep.changes.map((c) => [c.id, c])), [rep])
  const t = text.trim().toLowerCase()
  const shown = (c: ImpChange) =>
    (filter === 'all' || (filter === 'problems' && (c.blocked || hasProblem(c))) || (filter === 'selected' && isSel(c)) ||
      (filter === 'changes' && c.status !== 'unchanged')) &&
    (!t || c.dn.toLowerCase().includes(t) || c.attrs.some((a) => a.name.toLowerCase().includes(t)))
  return (
    <div className="cfg-files">
      {rep.files.map((f, i) => (
        <FileCard key={f.name} f={f} n={i + 1} byId={byId} isSel={isSel} toggle={toggle} shown={shown} filtered={filter !== 'all' || !!t} />
      ))}
      {rep.noops.length > 0 && (
        <section className="card">
          <div className="card-head"><h2>Nothing to do</h2><span className="meta">{rep.noops.length}</span></div>
          <div className="card-body cfg-noops">
            {rep.noops.map((n, i) => (
              <div key={i} className="small"><span className="mono">{shortDn(n.dn)}</span> <span className="muted">{n.why}</span></div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

function FileCard({ f, n, byId, isSel, toggle, shown, filtered }: {
  f: CfgFile; n: number; byId: Map<string, ImpChange>; isSel: (c: ImpChange) => boolean
  toggle: (ids: string[], on: boolean) => void; shown: (c: ImpChange) => boolean; filtered: boolean
}) {
  const ids = f.sections.flatMap((s) => s.changes)
  const selectable = ids.map((id) => byId.get(id)!).filter((c) => c && !c.blocked && c.status !== 'unchanged')
  const nSel = selectable.filter(isSel).length
  const [open, setOpen] = useState(true)
  const visibleSections = f.sections.filter((s) => s.changes.length > 0 || s.note || (!filtered && !FRAME.has(s.kind)))
  return (
    <section className={`card cfg-file ${f.status}`}>
      <div className="card-head">
        {selectable.length > 0 && <Tri n={nSel} of={selectable.length} onChange={(on) => toggle(selectable.map((c) => c.id), on)} label={`Select the changes of ${f.name}`} />}
        <h2 className="cfg-fname">
          <span className="faint">{n}.</span> <span className="mono">{f.name}</span>
        </h2>
        <span className="badge">{FILE_KIND[f.kind] || f.kind}</span>
        {f.role && <span className="badge blue" title="Role in NodeInfo.xml">{ROLE_LABEL[f.role] || f.role}</span>}
        {f.status !== 'imported' && <span className={`badge cfg-st-${f.status}`}>{f.status === 'info' ? 'read for information' : f.status}</span>}
        <span className="meta">{fmtBytes(f.size)}</span>
        {f.status === 'imported' && <CountLine c={f.counts} sel={nSel} />}
        {f.sections.length > 0 && (
          <button className="btn sm ghost icon" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'}>
            <I.chevron className={open ? 'cfg-rot' : ''} />
          </button>
        )}
      </div>
      {(f.note || f.problems.length > 0 || f.info) && (
        <div className="card-body cfg-fnote">
          {f.note && <div className={f.status === 'refused' ? 'cfg-err-t' : 'muted'}>{f.note}</div>}
          <Problems ps={f.problems} />
          {f.info && <Info info={f.info} />}
        </div>
      )}
      {open && visibleSections.length > 0 && (
        <div className="cfg-secs">
          {visibleSections.map((s) => (
            <SectionView key={s.index} s={s} byId={byId} isSel={isSel} toggle={toggle} shown={shown} />
          ))}
        </div>
      )}
    </section>
  )
}

function Info({ info }: { info: Record<string, any> }) {
  const flat: [string, string][] = []
  for (const [k, v] of Object.entries(info)) {
    if (v === null || v === undefined || v === '') continue
    if (k === 'users' && Array.isArray(v)) flat.push(['users', v.map((u: any) => `${u.name} (${u.type}, password ${u.password ? 'hidden' : 'none'})`).join(', ')])
    else if (k === 'artifacts' && Array.isArray(v)) flat.push(['artifacts', v.map((a: any) => `${a.role}: ${a.file}`).join(' · ')])
    else if (typeof v !== 'object') flat.push([k, String(v)])
  }
  if (!flat.length) return null
  return (
    <dl className="cfg-info">
      {flat.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd className="mono">{v}</dd></React.Fragment>)}
    </dl>
  )
}

function SectionView({ s, byId, isSel, toggle, shown }: {
  s: Section; byId: Map<string, ImpChange>; isSel: (c: ImpChange) => boolean
  toggle: (ids: string[], on: boolean) => void; shown: (c: ImpChange) => boolean
}) {
  const all = s.changes.map((id) => byId.get(id)!).filter(Boolean)
  const vis = all.filter(shown)
  const selectable = all.filter((c) => !c.blocked && c.status !== 'unchanged')
  const nSel = selectable.filter(isSel).length
  const [open, setOpen] = useState(all.length <= 40)
  const [limit, setLimit] = useState(PAGE)
  const kindLabel = s.kind === 'edit-config' ? null : s.kind
  if (!all.length) {
    return (
      <div className="cfg-sec quiet">
        <div className="cfg-sec-head">
          <span className="cfg-sec-name">{s.name || s.kind}</span>
          {kindLabel && kindLabel !== s.name && <span className="badge">{kindLabel}</span>}
          {s.line ? <span className="faint small">line {s.line}</span> : null}
        </div>
        {s.note && <div className="small muted cfg-sec-note">{s.note}</div>}
      </div>
    )
  }
  return (
    <div className="cfg-sec">
      <div className="cfg-sec-head">
        {selectable.length > 0 ? <Tri n={nSel} of={selectable.length} onChange={(on) => toggle(selectable.map((c) => c.id), on)} label={`Select the changes of ${s.name}`} /> : <span className="cfg-cb-sp" />}
        <button className="cfg-sec-name link" onClick={() => setOpen(!open)} aria-expanded={open}>
          <I.chevron className={open ? 'cfg-rot' : ''} /> {s.name || s.kind}
        </button>
        {s.line ? <span className="faint small">line {s.line}</span> : null}
        <CountLine c={s.counts} sel={nSel} />
      </div>
      {s.note && <div className="small muted cfg-sec-note">{s.note}</div>}
      {open && (
        <div className="cfg-chs">
          {vis.slice(0, limit).map((c) => <ChangeRow key={c.id} c={c} byId={byId} isSel={isSel} toggle={toggle} />)}
          {vis.length > limit && (
            <button className="btn sm ghost" onClick={() => setLimit(limit + PAGE * 4)}>Show {Math.min(PAGE * 4, vis.length - limit)} more of {vis.length - limit}</button>
          )}
          {!vis.length && <div className="small faint cfg-none">No change here matches the filter.</div>}
        </div>
      )}
    </div>
  )
}

function ChangeRow({ c, byId, isSel, toggle }: {
  c: ImpChange; byId: Map<string, ImpChange>; isSel: (c: ImpChange) => boolean; toggle: (ids: string[], on: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const sel = isSel(c)
  const can = !c.blocked && c.status !== 'unchanged'
  const err = c.blocked
  const warn = !err && hasProblem(c, 'warn')
  const shownAttrs = c.attrs.filter((a) => a.state !== 'same')
  const same = c.attrs.length - shownAttrs.length
  const needs = c.needs.map((id) => byId.get(id)).filter(Boolean) as ImpChange[]
  const errAttrs = c.attrs.filter((a) => (a.problems || []).some((p) => p.level !== 'info'))
  return (
    <div className={`cfg-ch ${err ? 'err' : warn ? 'warn' : ''} ${sel ? 'sel' : ''} ${c.status}`}>
      <div className="cfg-ch-head">
        <input type="checkbox" checked={sel} disabled={!can} onChange={(e) => toggle([c.id], e.target.checked)}
          aria-label={`${OP_LABEL[c.status]} ${c.dn}`} title={c.blocked ? 'Fix the errors first' : c.status === 'unchanged' ? 'Same as on the node' : undefined} />
        <span className={`cfg-op ${c.status}`}>{OP_LABEL[c.status]}</span>
        <button className="cfg-dn link" onClick={() => setOpen(!open)} aria-expanded={open} title={c.dn}>
          <span className="mono">{shortDn(c.dn)}</span>
        </button>
        <span className="cfg-ch-meta small faint">
          {c.op !== 'delete' && <>{shownAttrs.length} attribute{shownAttrs.length === 1 ? '' : 's'}{same ? `, ${same} same` : ''}</>}
          {c.line ? ` · line ${c.line}` : ''}
        </span>
        {err && <I.alertOct className="cfg-ic err" aria-label="error" />}
        {warn && <I.alertTri className="cfg-ic warn" aria-label="warning" />}
      </div>
      {(c.problems.length > 0 || (!open && errAttrs.length > 0)) && (
        <div className="cfg-ch-probs">
          <Problems ps={c.problems} />
          {!open && errAttrs.map((a) => <Problems key={a.name} ps={(a.problems || []).filter((p) => p.level !== 'info')} />)}
        </div>
      )}
      {needs.length > 0 && (
        <div className="cfg-ch-needs small muted">
          Needs {needs.map((n, i) => (
            <span key={n.id}>{i ? ', ' : ''}<span className="mono">{shortDn(n.dn).split(',').pop()}</span>{n.op === 'create' ? ' (created here)' : ''}{!isSel(n) && <span className="cfg-warn-t"> not selected</span>}</span>
          ))}
        </div>
      )}
      {c.also.length > 0 && <div className="small faint cfg-ch-needs">Also in {c.also.join('; ')}</div>}
      {open && (
        <div className="cfg-attrs">
          {c.attrs.length === 0 && <div className="small faint">{c.op === 'delete' ? 'Deletes the MO and everything below it.' : 'No attributes: the MO is created with its defaults.'}</div>}
          {c.attrs.map((a) => <AttrLine key={a.name} a={a} op={c.op} />)}
        </div>
      )}
    </div>
  )
}

function AttrLine({ a, op }: { a: AttrRow; op: string }) {
  const tone = (a.problems || []).some((p) => p.level === 'error') ? 'err' : (a.problems || []).some((p) => p.level === 'warn') ? 'warn' : ''
  return (
    <div className={`cfg-attr ${a.state} ${tone}`}>
      <span className="attr-name">{a.name}</span>
      <span className="cfg-av">
        {a.state === 'unset' ? <span className="muted small">unset (the attribute is removed)</span>
          : a.state === 'same' ? <ValueView value={a.value ?? a.live} compact />
            : a.state === 'dropped' ? <span className="muted small">left out</span>
              : <ValueView value={a.value} compact />}
      </span>
      {op === 'set' && a.state !== 'same' && a.state !== 'dropped' && (
        <span className="cfg-live small"><span className="faint">node </span><ValueView value={a.live} compact /></span>
      )}
      {a.state === 'same' && <span className="cfg-live small faint">same as on the node</span>}
      {a.note && a.state !== 'same' && <span className="cfg-live small faint">{a.note}</span>}
      {(a.problems || []).length > 0 && <div className="cfg-attr-probs"><Problems ps={a.problems!} /></div>}
    </div>
  )
}

export function Problems({ ps }: { ps: Problem[] }) {
  if (!ps.length) return null
  return (
    <>
      {ps.map((p, i) => (
        <div key={i} className={`cfg-prob ${p.level}`}>
          {p.level === 'error' ? <I.alertOct /> : p.level === 'warn' ? <I.alertTri /> : <I.info />}
          <span>{p.text}</span>
        </div>
      ))}
    </>
  )
}

export function CountLine({ c, sel }: { c: Counts; sel?: number }) {
  const parts: [string, number, string][] = [
    ['create', c.create, ''], ['set', c.set, ''], ['delete', c.delete, ''], ['no change', c.unchanged, 'faint'],
    [c.errors === 1 ? 'error' : 'errors', c.errors, 'cfg-err-t'], [c.warnings === 1 ? 'warning' : 'warnings', c.warnings, 'cfg-warn-t'],
  ]
  return (
    <span className="cfg-counts small">
      {parts.filter(([, n]) => n > 0).map(([k, n, cls]) => <span key={k} className={cls}>{n} {k}</span>)}
      {sel !== undefined && c.total > 0 && <span className="cfg-selc">{sel} selected</span>}
    </span>
  )
}

function Tri({ n, of, onChange, label }: { n: number; of: number; onChange: (on: boolean) => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => { if (ref.current) ref.current.indeterminate = n > 0 && n < of }, [n, of])
  return <input ref={ref} type="checkbox" checked={of > 0 && n === of} onChange={() => onChange(n < of)} aria-label={label} />
}
