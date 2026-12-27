// Site generator, expert mode: settings added one block at a time on top of the advanced wizard, and the
// explanation of every MO the files write.
//
// A block (from /api/sitegen/meta 'blocks') does one job and writes every MO it needs; its form is drawn from the
// field list the backend sends, and each field and each MO it writes carries its explanation. Two blocks are
// typed by the node's model here: 'mo' (any attribute of any MO) and 'cells' (the same attributes on every cell).
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { AttrDef, ClassDef } from '../api'
import { Desc, Flags } from '../components/CreateMo'
import { ValueEditor, ValueView, defaultFor, validate } from '../components/Value'
import { I } from '../icons'
import { useMom } from '../store'

// ======================================================================= types (mirror backend sitegen_expert.py)
type Opt = string | { v: string; l: string; on?: boolean; lic?: boolean }
export type FieldSpec = {
  k: string; label: string; kind: 'text' | 'ip' | 'int' | 'bool' | 'enum' | 'password' | 'textarea' | 'checklist' | 'rows'
  default?: any; req?: boolean; help?: string; placeholder?: string; min?: number; max?: number
  options?: Opt[]; cols?: FieldSpec[]; show?: { k: string; eq: any }
}
export type BlockSpec = {
  id: string; step: number; title: string; summary: string; fields: FieldSpec[]; writes: { mo: string; what: string }[]
  needs: 'site' | 'lte' | null; multi: boolean; special: 'mo' | 'cells' | null
}
export type Add = { key: string; type: string; step: number; values: Record<string, any> }
export type PlanMo = { dn: string; q: string | null; file: string; attrs: Record<string, any> }
type Problem = { level: string; field?: string; file?: string; dn?: string; text: string }

const ME = 'ManagedElement=1'
const short = (dn: string) => dn.replace(/^ManagedElement=1,?/, '') || ME
const full = (dn: string) => (dn.startsWith('ManagedElement=') ? dn : dn ? `${ME},${dn}` : ME)
const optV = (o: Opt) => (typeof o === 'string' ? o : o.v)
const optL = (o: Opt) => (typeof o === 'string' ? o : o.l)
const blankRow = (r: any) => !r || Object.values(r).every((x) => x === null || x === undefined || x === '' || x === false)
const firstSentence = (t?: string) => {
  const s = (t || '').trim().split('\n')[0]
  const m = s.match(/^(.{20,}?[.!?])(\s|$)/)
  return m ? m[1] : s
}

function rowInit(f: FieldSpec, r: any = {}) {
  const o: Record<string, any> = {}
  for (const c of f.cols || []) if (c.default !== undefined && c.default !== null) o[c.k] = c.default
  return { ...o, ...r }
}

export function initValues(b: BlockSpec): Record<string, any> {
  const v: Record<string, any> = {}
  for (const f of b.fields) {
    if (f.kind === 'rows') v[f.k] = (f.default || []).map((r: any) => rowInit(f, r))
    else if (f.default !== undefined && f.default !== null) v[f.k] = f.default
  }
  if (b.special === 'mo') { v.dn = ''; v.attrs = {} }
  if (b.special === 'cells') v.attrs = {}
  return v
}

/** Why a block cannot be added right now (null: it can). */
function blocked(b: BlockSpec, adds: Add[], ctx: Ctx): string | null {
  if (!b.multi && adds.some((a) => a.type === b.id)) return 'already added'
  if (b.needs === 'site' && !ctx.site) return 'needs the whole site (radios)'
  if (b.needs === 'lte' && !ctx.cells) return 'add an LTE cell first'
  return null
}

type Ctx = { site: boolean; cells: number; nodeName: string; planMos: PlanMo[] }
const errAt = (problems: Problem[], prefix: string) =>
  problems.filter((p) => p.field && (p.field === prefix || p.field.startsWith(prefix + '.')))

// ======================================================================= the section on each step
export function ExpertAdds({ step, adds, specs, setAdds, problems, ctx }: {
  step: number; adds: Add[]; specs: BlockSpec[]; setAdds: (fn: (a: Add[]) => void) => void; problems: Problem[]; ctx: Ctx
}) {
  const mine = adds.filter((a) => a.step === step)
  const byId = useMemo(() => Object.fromEntries(specs.map((b) => [b.id, b])), [specs])
  const add = (b: BlockSpec) => setAdds((l) => { l.push({ key: Math.random().toString(36).slice(2, 9), type: b.id, step, values: initValues(b) }) })
  return (
    <section className="sg-sec sg-adds" aria-label="Added settings">
      <div className="sg-sec-head">
        <h3>Added settings{mine.length ? ` (${mine.length})` : ''}</h3>
        <AddMenu step={step} specs={specs} adds={adds} ctx={ctx} onAdd={add} />
      </div>
      {mine.length === 0 && (
        <div className="faint small">Nothing added on this step. <b>Add setting</b> lists what the form above does not cover, each with what it does and which MOs it writes.</div>
      )}
      {mine.map((a) => {
        const spec = byId[a.type]
        if (!spec) return <div key={a.key} className="nrw-issue warn">'{a.type}' is not available with this node's model. <button className="btn ghost sm" onClick={() => setAdds((l) => { l.splice(l.findIndex((x) => x.key === a.key), 1) })}>Remove</button></div>
        const set = (fn: (v: Record<string, any>) => void) => setAdds((l) => { const x = l.find((y) => y.key === a.key); if (x) fn(x.values) })
        const remove = () => setAdds((l) => { l.splice(l.findIndex((x) => x.key === a.key), 1) })
        return <BlockCard key={a.key} add={a} spec={spec} set={set} remove={remove} problems={errAt(problems, `blocks.${a.key}`)} ctx={ctx} />
      })}
    </section>
  )
}

// ---------------------------------------------------------------- the + menu
function AddMenu({ step, specs, adds, ctx, onAdd }: { step: number; specs: BlockSpec[]; adds: Add[]; ctx: Ctx; onAdd: (b: BlockSpec) => void }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key) }
  }, [open])
  const ql = q.trim().toLowerCase()
  const list = specs.filter((b) => (b.step === step || b.step === 0))
    .filter((b) => !ql || `${b.title} ${b.summary} ${b.writes.map((w) => w.mo).join(' ')}`.toLowerCase().includes(ql))
    .sort((a, b) => (a.step === 0 ? 1 : 0) - (b.step === 0 ? 1 : 0))
  return (
    <div className="sg-addmenu" ref={ref}>
      <button className="btn sm primary" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}><I.plus /> Add setting</button>
      {open && (
        <div className="sg-addpop" role="menu">
          <input autoFocus placeholder="Search settings or MO classes" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search settings" />
          {list.length === 0 && <div className="faint small" style={{ padding: 8 }}>Nothing matches.</div>}
          {list.map((b) => {
            const why = blocked(b, adds, ctx)
            return (
              <button key={b.id} role="menuitem" className="sg-additem" disabled={!!why} onClick={() => { onAdd(b); setOpen(false); setQ('') }}>
                <span className="sg-additem-t">{b.special === 'mo' ? <I.layers /> : <I.plus />} {b.title}{why && <span className="faint small"> · {why}</span>}</span>
                <span className="small muted">{b.summary}</span>
                <span className="small faint mono">{b.writes.map((w) => w.mo.split(',').pop()).join(' · ')}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- one block
function BlockCard({ add, spec, set, remove, problems, ctx }: {
  add: Add; spec: BlockSpec; set: (fn: (v: Record<string, any>) => void) => void; remove: () => void; problems: Problem[]; ctx: Ctx
}) {
  const v = add.values
  const own = problems.filter((p) => p.field === `blocks.${add.key}`)
  return (
    <div className="sg-block">
      <div className="sg-block-head">
        <b className="grow">{spec.title}</b>
        <button className="btn ghost sm icon" aria-label={`Remove ${spec.title}`} title="Remove" onClick={remove}><I.trash /></button>
      </div>
      <div className="small muted">{spec.summary}</div>
      <details className="sg-writes">
        <summary className="small">Writes {spec.writes.map((w) => w.mo.split(',').pop()!.replace(/=<[^>]*>$/, '')).join(', ')} <span className="faint">(what each is for)</span></summary>
        <ul>{spec.writes.map((w) => <li key={w.mo}><code>{w.mo}</code><span className="small muted"> {w.what}</span></li>)}</ul>
      </details>
      {own.map((p, i) => <div key={i} className={`small ${p.level === 'error' ? 'sg-err' : 'sg-warn'}`}>{p.text}</div>)}
      {spec.special === 'mo' && <MoBlock v={v} set={set} problems={problems} prefix={`blocks.${add.key}`} ctx={ctx} />}
      {spec.special === 'cells' && <CellsBlock v={v} set={set} />}
      {spec.fields.length > 0 && (
        <div className="form-grid">
          {spec.fields.filter((f) => !f.show || (v[f.show.k] ?? spec.fields.find((x) => x.k === f.show!.k)?.default) === f.show.eq).map((f) => (
            <FieldInput key={f.k} f={f} v={v} set={set} problems={problems} prefix={`blocks.${add.key}.${f.k}`} ctx={ctx} />
          ))}
        </div>
      )}
    </div>
  )
}

function FieldInput({ f, v, set, problems, prefix, ctx }: {
  f: FieldSpec; v: Record<string, any>; set: (fn: (v: Record<string, any>) => void) => void; problems: Problem[]; prefix: string; ctx: Ctx
}) {
  const err = problems.find((p) => p.field === prefix && p.level === 'error')?.text
  const wide = f.kind === 'rows' || f.kind === 'checklist' || f.kind === 'textarea'
  const label = <>{f.label}{f.req && <span className="faint"> *</span>}</>
  let input: React.ReactNode
  if (f.kind === 'rows') input = <RowsInput f={f} rows={v[f.k] || []} set={(fn) => set((x) => { x[f.k] = x[f.k] || []; fn(x[f.k]) })} problems={problems} prefix={prefix} />
  else if (f.kind === 'checklist') input = <Checklist f={f} value={v[f.k] || []} onChange={(x) => set((y) => { y[f.k] = x })} nodeName={ctx.nodeName} />
  else input = <Scalar f={f} value={v[f.k]} onChange={(x) => set((y) => { y[f.k] = x })} bad={!!err} />
  return (
    <div className={`field ${wide ? 'sg-span' : ''}`}>
      {f.kind !== 'bool' && <label>{label}</label>}
      {input}
      {err ? <span className="err">{err}</span> : f.help ? <span className="hint">{f.help}</span> : null}
    </div>
  )
}

function Scalar({ f, value, onChange, bad, compact }: { f: FieldSpec; value: any; onChange: (v: any) => void; bad?: boolean; compact?: boolean }) {
  const cls = bad ? 'bad' : undefined
  switch (f.kind) {
    case 'int':
      return <input className={cls} type="number" min={f.min} max={f.max} placeholder={f.placeholder} value={value ?? ''} aria-label={f.label}
        onChange={(e) => onChange(e.target.value.trim() === '' || isNaN(Number(e.target.value)) ? null : Number(e.target.value))} />
    case 'bool':
      return <label className="row small"><input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} aria-label={f.label} />{compact ? null : f.label}</label>
    case 'enum':
      return (
        <select className={cls} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} aria-label={f.label}>
          {(!f.req || value == null) && <option value="">{f.default ? '' : '(node default)'}</option>}
          {(f.options || []).map((o) => <option key={optV(o)} value={optV(o)}>{optL(o)}</option>)}
        </select>
      )
    case 'password':
      return <input className={cls} type="password" autoComplete="new-password" placeholder={f.placeholder} value={value ?? ''} aria-label={f.label} onChange={(e) => onChange(e.target.value)} />
    case 'textarea':
      return <textarea className={cls} rows={4} placeholder={f.placeholder} value={value ?? ''} aria-label={f.label} onChange={(e) => onChange(e.target.value)} />
    default:
      return <input className={`${cls || ''} ${f.kind === 'ip' ? 'mono' : ''}`} placeholder={f.placeholder} value={value ?? ''} aria-label={f.label} onChange={(e) => onChange(e.target.value)} />
  }
}

function RowsInput({ f, rows, set, problems, prefix }: { f: FieldSpec; rows: any[]; set: (fn: (rows: any[]) => void) => void; problems: Problem[]; prefix: string }) {
  const cols = f.cols || []
  const rowErr = problems.filter((p) => p.field?.startsWith(prefix + '.') && p.level === 'error')
  return (
    <div className="stack" style={{ gap: 6 }}>
      {rows.length > 0 && (
        <div className="sg-scroll">
          <table className="sg-table">
            <thead><tr>{cols.map((c) => <th key={c.k} title={c.help}>{c.label}{c.req && <span className="faint"> *</span>}</th>)}<th /></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {cols.map((c) => (
                    <td key={c.k}><Scalar f={c} compact value={r?.[c.k]} bad={rowErr.some((p) => p.field === `${prefix}.${i}.${c.k}`)} onChange={(x) => set((l) => { l[i] = { ...(l[i] || {}), [c.k]: x } })} /></td>
                  ))}
                  <td className="right"><button className="btn ghost sm icon" aria-label={`Remove row ${i + 1}`} onClick={() => set((l) => { l.splice(i, 1) })}><I.trash /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div><button className="btn sm" onClick={() => set((l) => { l.push(rowInit(f)) })}><I.plus /> Add {rows.length ? 'another' : 'a row'}</button></div>
      {rowErr.map((p, k) => <span key={k} className="err">{p.text}</span>)}
      <dl className="sg-legend">{cols.map((c) => <React.Fragment key={c.k}><dt>{c.label}</dt><dd>{c.help}</dd></React.Fragment>)}</dl>
    </div>
  )
}

function Checklist({ f, value, onChange, nodeName }: { f: FieldSpec; value: string[]; onChange: (v: string[]) => void; nodeName: string }) {
  const [q, setQ] = useState('')
  const [onlySel, setOnlySel] = useState(false)
  const opts = (f.options || []).map((o) => (typeof o === 'string' ? { v: o, l: o } : o))
  const sel = new Set(value)
  const ql = q.trim().toLowerCase()
  const shown = opts.filter((o) => (!onlySel || sel.has(o.v)) && (!ql || `${o.l} ${o.v}`.toLowerCase().includes(ql)))
  const toggle = (id: string) => onChange(sel.has(id) ? value.filter((x) => x !== id) : [...value, id])
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row wrap" style={{ gap: 6 }}>
        <input placeholder="Search by name or CXC number" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search features" style={{ flex: '1 1 200px' }} />
        <button className="btn sm" onClick={() => onChange(opts.filter((o) => o.on).map((o) => o.v))} title={`Tick exactly the ones active on ${nodeName}`}>Same as {nodeName}</button>
        <button className="btn sm ghost" onClick={() => onChange([])} disabled={!value.length}>None</button>
        <label className="row small"><input type="checkbox" checked={onlySel} onChange={(e) => setOnlySel(e.target.checked)} /> Only ticked</label>
      </div>
      <div className="faint small">{value.length} of {opts.length} ticked</div>
      <div className="sg-checklist" role="group" aria-label={f.label}>
        {shown.slice(0, 400).map((o) => (
          <label key={o.v} className="sg-check">
            <input type="checkbox" checked={sel.has(o.v)} onChange={() => toggle(o.v)} />
            <span className="grow">{o.l}<span className="faint mono small"> {o.v}</span></span>
            {o.on && <span className="badge ok" title={`Active on ${nodeName}`}>on {nodeName}</span>}
            {o.lic && <span className="badge" title={`${nodeName}'s key file includes it`}>licensed</span>}
          </label>
        ))}
        {shown.length === 0 && <div className="faint small" style={{ padding: 6 }}>Nothing matches.</div>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- attribute rows typed by the model
function AttrRows({ cls, attrs, onSet, onRemove, note }: {
  cls: ClassDef | ClassDef[]; attrs: Record<string, any>; onSet: (k: string, v: any) => void; onRemove: (k: string) => void
  note?: (a: AttrDef) => string | null
}) {
  const classes = Array.isArray(cls) ? cls : [cls]
  const defOf = (k: string) => classes.map((c) => c.attributes.find((a) => a.name === k)).find(Boolean)
  return (
    <div className="stack" style={{ gap: 8 }}>
      {Object.entries(attrs).map(([k, v]) => {
        const a = defOf(k)
        if (!a) return <div key={k} className="err small">{k}: not an attribute of {classes.map((c) => c.name).join(' / ')}. <button className="btn ghost sm" onClick={() => onRemove(k)}>Remove</button></div>
        const e = validate(a.type, v, a.isNillable !== false)
        return (
          <div key={k} className="sg-attr">
            <div className="row" style={{ gap: 6 }}>
              <code className="grow">{k}</code><Flags a={a} />
              {note?.(a) && <span className="faint small">{note(a)}</span>}
              <button className="btn ghost sm icon" aria-label={`Remove ${k}`} onClick={() => onRemove(k)}><I.trash /></button>
            </div>
            <ValueEditor type={a.type} value={v} onChange={(x) => onSet(k, x)} nillable={a.isNillable !== false} />
            {e && <span className="err small">{e}</span>}
            {a.description && <Desc text={a.description} />}
            {a.restricted && <span className="faint small">Can only be set when the MO is created: on an MO the node already has, this needs the MO deleted and created again.</span>}
          </div>
        )
      })}
    </div>
  )
}

function AttrPicker({ cls, have, onPick, label }: { cls: ClassDef | ClassDef[]; have: Record<string, any>; onPick: (a: AttrDef) => void; label: string }) {
  const classes = Array.isArray(cls) ? cls : [cls]
  const seen = new Map<string, { a: AttrDef; in: string[] }>()
  for (const c of classes) for (const a of c.attributes) {
    if (a.readOnly || a.key || a.name in have) continue
    const x = seen.get(a.name)
    if (x) x.in.push(c.name)
    else seen.set(a.name, { a, in: [c.name] })
  }
  const list = [...seen.values()].sort((x, y) => x.a.name.localeCompare(y.a.name))
  const [q, setQ] = useState('')
  const ql = q.toLowerCase()
  const hits = list.filter((x) => !ql || x.a.name.toLowerCase().includes(ql) || (x.a.description || '').toLowerCase().includes(ql)).slice(0, 60)
  return (
    <div className="sg-attrpick">
      <input placeholder={`${label}: search ${list.length} writable attributes by name or description`} value={q} onChange={(e) => setQ(e.target.value)} aria-label={label} />
      {q && (
        <div className="sg-attrlist" role="listbox">
          {hits.map((x) => (
            <button key={x.a.name} role="option" aria-selected={false} className="sg-additem" onClick={() => { onPick(x.a); setQ('') }}>
              <span className="sg-additem-t"><code>{x.a.name}</code> <Flags a={x.a} />{classes.length > 1 && x.in.length < classes.length && <span className="faint small"> {x.in.join(', ')} only</span>}</span>
              <span className="small muted">{firstSentence(x.a.description)}</span>
            </button>
          ))}
          {hits.length === 0 && <div className="faint small" style={{ padding: 6 }}>No writable attribute matches.</div>}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- any MO
function MoBlock({ v, set, problems, prefix, ctx }: { v: Record<string, any>; set: (fn: (v: Record<string, any>) => void) => void; problems: Problem[]; prefix: string; ctx: Ctx }) {
  const mom = useMom()
  const [parent, setParent] = useState('')
  const [child, setChild] = useState('')
  const [childId, setChildId] = useState('1')
  const dn = (v.dn || '') as string
  const q = dn ? mom.classOfDn(full(dn)) : undefined
  const cls = mom.cls(q)
  const inPlan = ctx.planMos.find((m) => m.dn === full(dn))
  const pq = parent ? mom.classOfDn(full(parent)) : undefined
  const kids = mom.childRels(pq).filter((r) => r.canCreate !== false)
  const err = problems.find((p) => p.field === `${prefix}.dn` && p.level === 'error')?.text
  const listId = useMemo(() => `sgmo-${Math.random().toString(36).slice(2)}`, [])
  if (mom.loading || !mom.mom) return <div className="faint small">Reading the model…</div>
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="field">
        <label>MO</label>
        <input className={`mono ${err ? 'bad' : ''}`} list={listId} placeholder="Transport=1,Router=OAM,…  (pick one the files write, or type a path)" value={dn}
          onChange={(e) => set((x) => { x.dn = e.target.value.trim() })} />
        <datalist id={listId}>{ctx.planMos.map((m) => <option key={m.dn} value={short(m.dn)}>{m.file}</option>)}</datalist>
        {err ? <span className="err">{err}</span> : <span className="hint">The MO's path without ManagedElement=1. The list has every MO the files write; a new path creates that MO.</span>}
      </div>
      <details className="sg-writes">
        <summary className="small">Or build a new MO under one the files write</summary>
        <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>
          <select value={parent} onChange={(e) => { setParent(e.target.value); setChild('') }} aria-label="Parent MO">
            <option value="">Parent MO…</option>
            <option value={ME}>ManagedElement=1</option>
            {ctx.planMos.map((m) => <option key={m.dn} value={m.dn}>{short(m.dn)}</option>)}
          </select>
          <select value={child} onChange={(e) => setChild(e.target.value)} disabled={!parent} aria-label="Class">
            <option value="">Class…</option>
            {kids.map((r) => <option key={r.class} value={r.name}>{r.name}</option>)}
          </select>
          <input value={childId} onChange={(e) => setChildId(e.target.value)} placeholder="id" aria-label="New MO id" style={{ width: 90 }} />
          <button className="btn sm" disabled={!parent || !child || !childId.trim()} onClick={() => set((x) => { x.dn = short(`${full(parent)},${child}=${childId.trim()}`); x.attrs = {} })}>Use</button>
        </div>
        {child && <Desc text={mom.cls(kids.find((r) => r.name === child)?.class)?.description || ''} />}
      </details>
      {cls && (
        <div className="sg-classinfo">
          <div className="row" style={{ gap: 6 }}>
            <b>{cls.name}</b><span className="faint small mono">{cls.mim}</span>
            {cls.systemCreated && <span className="badge" title="The node creates it: only its attributes can be set">created by the node</span>}
            <span className="grow" />
            <span className="faint small">{inPlan ? `written in ${inPlan.file}` : cls.systemCreated ? 'set on the node\'s own MO' : 'created by these files'}</span>
          </div>
          {cls.description && <Desc text={cls.description} />}
          {inPlan && Object.keys(inPlan.attrs).length > 0 && (
            <div className="small muted">The files already set: {Object.entries(inPlan.attrs).map(([k, x]) => `${k}=${typeof x === 'object' ? JSON.stringify(x) : x}`).join(', ').slice(0, 300)}</div>
          )}
        </div>
      )}
      {cls && (
        <>
          <AttrRows cls={cls} attrs={v.attrs || {}} onSet={(k, x) => set((y) => { y.attrs = { ...(y.attrs || {}), [k]: x } })}
            onRemove={(k) => set((y) => { delete y.attrs[k] })} />
          <AttrPicker cls={cls} have={v.attrs || {}} label="Add attribute" onPick={(a) => set((y) => { y.attrs = { ...(y.attrs || {}), [a.name]: defaultFor(a.type, mom) } })} />
        </>
      )}
      {dn && !cls && <div className="faint small">Type a path the model knows to see its class and attributes.</div>}
    </div>
  )
}

// ---------------------------------------------------------------- every cell
function CellsBlock({ v, set }: { v: Record<string, any>; set: (fn: (v: Record<string, any>) => void) => void }) {
  const mom = useMom()
  const classes = ['EUtranCellFDD', 'EUtranCellTDD'].map((n) => mom.cls(n)).filter(Boolean) as ClassDef[]
  if (mom.loading || !mom.mom) return <div className="faint small">Reading the model…</div>
  if (!classes.length) return <div className="faint small">This model has no LTE cell classes.</div>
  const has = (a: AttrDef) => classes.filter((c) => c.attributes.some((x) => x.name === a.name)).map((c) => c.name.replace('EUtranCell', ''))
  return (
    <div className="stack" style={{ gap: 10 }}>
      {classes.map((c) => c.description && <div key={c.name} className="sg-classinfo"><b>{c.name}</b><Desc text={c.description} /></div>)}
      <AttrRows cls={classes} attrs={v.attrs || {}} note={(a) => (has(a).length < classes.length ? `${has(a).join('')} cells only` : null)}
        onSet={(k, x) => set((y) => { y.attrs = { ...(y.attrs || {}), [k]: x } })} onRemove={(k) => set((y) => { delete y.attrs[k] })} />
      <AttrPicker cls={classes} have={v.attrs || {}} label="Add cell attribute" onPick={(a) => set((y) => { y.attrs = { ...(y.attrs || {}), [a.name]: defaultFor(a.type, mom) } })} />
    </div>
  )
}

// ======================================================================= the explanation of every MO the files write
export function Explain({ mos }: { mos: PlanMo[] }) {
  const mom = useMom()
  const [q, setQ] = useState('')
  const ql = q.trim().toLowerCase()
  if (mom.loading || !mom.mom) return <div className="faint small" style={{ padding: 10 }}>Reading the model…</div>
  const files = [...new Set(mos.map((m) => m.file))]
  const hit = (m: PlanMo) => !ql || m.dn.toLowerCase().includes(ql) || Object.keys(m.attrs).some((k) => k.toLowerCase().includes(ql))
  return (
    <div className="sg-explain">
      <div className="faint small">Every MO the files write, with what the model says it is and what each attribute set does. Descriptions are the node's own.</div>
      <input placeholder="Filter by MO or attribute" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter MOs" />
      {files.map((f) => {
        const list = mos.filter((m) => m.file === f && hit(m))
        if (!list.length) return null
        return (
          <div key={f} className="stack" style={{ gap: 8 }}>
            <div className="sg-explain-file">{f} <span className="faint">· {list.length} MOs</span></div>
            {list.map((m) => {
              const c = mom.cls(m.q || undefined)
              return (
                <details key={m.dn} className="sg-explain-mo">
                  <summary>
                    <code>{short(m.dn)}</code>
                    <span className="small muted"> {c ? firstSentence(c.description) : m.q}</span>
                  </summary>
                  {c?.description && <Desc text={c.description} />}
                  {Object.keys(m.attrs).length === 0 && <div className="faint small">No attributes set: the MO is created with its defaults{c?.systemCreated ? ' (the node creates it; it is only named here as a parent)' : ''}.</div>}
                  {Object.entries(m.attrs).map(([k, val]) => {
                    const a = c?.attributes.find((x) => x.name === k)
                    return (
                      <div key={k} className="sg-explain-attr">
                        <div className="row" style={{ gap: 6 }}><code>{k}</code><span className="small">=</span><span className="small"><ValueView value={val} type={a?.type} compact /></span>{a && <Flags a={a} />}</div>
                        {a?.description && <Desc text={a.description} />}
                      </div>
                    )
                  })}
                </details>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
