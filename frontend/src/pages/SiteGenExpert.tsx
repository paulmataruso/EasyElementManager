// Site generator, expert mode: settings added one block at a time on top of the advanced wizard, and the
// explanation of every MO the files write.
//
// "Add setting" opens the whole model: a tree of every class the node's model has (following what contains what)
// with search, and the ready-made blocks. Any class becomes a form: where it goes (a parent on the new node, with
// the parent added first when there is none), its required settings and every optional one, each typed and
// described by the model. Ready-made blocks (from /api/sitegen/meta 'blocks') do one whole job each and draw their
// form from the field list the backend sends. References offer the MOs the NEW node will have
// (/api/sitegen/generate 'instances'), never the connected node's.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { AttrDef, ChildRel, ClassDef } from '../api'
import { Desc, Flags } from '../components/CreateMo'
import { InstancesCtx, ValueEditor, ValueView, defaultFor, typeLabel, validate } from '../components/Value'
import { Modal } from '../components/ui'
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

type Ctx = { site: boolean; cells: number; nodeName: string; planMos: PlanMo[]; instances: Record<string, string[]>; stepName: string }
const nameOf = (q?: string | null) => (q || '').split(':').pop() || ''
const writable = (c?: ClassDef) => (c?.attributes || []).filter((a) => !a.readOnly && !a.key)
let justAdded = ''      // the block to scroll to once it is drawn
const errAt = (problems: Problem[], prefix: string) =>
  problems.filter((p) => p.field && (p.field === prefix || p.field.startsWith(prefix + '.')))

// ======================================================================= the section on each step
export function ExpertAdds({ step, adds, specs, setAdds, problems, ctx }: {
  step: number; adds: Add[]; specs: BlockSpec[]; setAdds: (fn: (a: Add[]) => void) => void; problems: Problem[]; ctx: Ctx
}) {
  const mom = useMom()
  const [adding, setAdding] = useState(false)
  const mine = adds.filter((a) => a.step === step)
  const byId = useMemo(() => Object.fromEntries(specs.map((b) => [b.id, b])), [specs])
  const newKey = () => (justAdded = Math.random().toString(36).slice(2, 9))
  const addBlock = (b: BlockSpec) => setAdds((l) => { l.push({ key: newKey(), type: b.id, step, values: initValues(b) }) })
  /** A form for any class; before: put it ahead of that block (a parent added for it). */
  const addClass = (q: string, before?: string) => {
    const c = mom.cls(q)
    const attrs: Record<string, any> = {}
    if (c && !c.systemCreated) for (const a of writable(c)) if (a.mandatory && a.type.default === undefined) attrs[a.name] = defaultFor(a.type, mom)
    const item: Add = { key: newKey(), type: 'mo', step, values: { cls: q, mode: c?.systemCreated ? 'existing' : 'new', parent: '', id: '1', dn: '', attrs } }
    setAdds((l) => { const i = before ? l.findIndex((x) => x.key === before) : -1; if (i >= 0) l.splice(i, 0, item); else l.push(item) })
  }
  const addPath = () => setAdds((l) => { l.push({ key: newKey(), type: 'mo', step, values: { dn: '', attrs: {} } }) })
  // references offer the new node's MOs: the class asked for, or (any class) every MO the files write
  const src = useMemo(() => (ref?: string) => (ref && ref !== 'ManagedObject' ? ctx.instances[ref] || [] : ctx.instances.ManagedObject || ctx.planMos.map((m) => m.dn)), [ctx.instances, ctx.planMos])
  return (
    <InstancesCtx.Provider value={src}>
      <section className="sg-sec sg-adds" aria-label="Added settings">
        <div className="sg-sec-head">
          <h3>Added settings{mine.length ? ` (${mine.length})` : ''}</h3>
          <button className="btn sm primary" onClick={() => setAdding(true)}><I.plus /> Add setting</button>
        </div>
        {mine.length === 0 && (
          <div className="faint small">Nothing added on this step. <b>Add setting</b> opens every class of the node's model as a tree you can browse or search; pick one and it becomes a form here.</div>
        )}
        {mine.map((a) => {
          const spec = byId[a.type]
          if (!spec) return <div key={a.key} className="nrw-issue warn">'{a.type}' is not available with this node's model. <button className="btn ghost sm" onClick={() => setAdds((l) => { l.splice(l.findIndex((x) => x.key === a.key), 1) })}>Remove</button></div>
          const set = (fn: (v: Record<string, any>) => void) => setAdds((l) => { const x = l.find((y) => y.key === a.key); if (x) fn(x.values) })
          const remove = () => setAdds((l) => { l.splice(l.findIndex((x) => x.key === a.key), 1) })
          return <BlockCard key={a.key} add={a} spec={spec} set={set} remove={remove} problems={errAt(problems, `blocks.${a.key}`)} ctx={ctx} onAddClass={addClass} />
        })}
      </section>
      {adding && (
        <AddDialog step={step} specs={specs} adds={adds} ctx={ctx} onClose={() => setAdding(false)}
          onBlock={(b) => { addBlock(b); setAdding(false) }} onClass={(q) => { addClass(q); setAdding(false) }} onPath={() => { addPath(); setAdding(false) }} />
      )}
    </InstancesCtx.Provider>
  )
}

// ---------------------------------------------------------------- Add setting: the model browser and the ready-made blocks
function AddDialog({ step, specs, adds, ctx, onBlock, onClass, onPath, onClose }: {
  step: number; specs: BlockSpec[]; adds: Add[]; ctx: Ctx; onBlock: (b: BlockSpec) => void; onClass: (q: string) => void; onPath: () => void; onClose: () => void
}) {
  const mom = useMom()
  const ready = specs.filter((b) => b.step === step && !b.special || (b.special === 'cells' && step === 4))
  const [tab, setTab] = useState<'model' | 'ready'>('model')
  const n = mom.mom ? Object.keys(mom.mom.classes).length : 0
  return (
    <Modal title={`Add a setting · ${ctx.stepName}`} onClose={onClose} wide>
      <div className="modal-body sg-addbody">
        <div className="btn-group sg-addtabs" role="tablist" aria-label="What to add">
          <button role="tab" aria-selected={tab === 'model'} className={`btn ${tab === 'model' ? 'on' : ''}`} onClick={() => setTab('model')}><I.layers /> Any MO in the model{n ? ` (${n} classes)` : ''}</button>
          <button role="tab" aria-selected={tab === 'ready'} className={`btn ${tab === 'ready' ? 'on' : ''}`} onClick={() => setTab('ready')}><I.zap /> Ready-made for this step ({ready.length})</button>
        </div>
        {tab === 'model' ? <ModelBrowser step={step} onPick={onClass} onPath={onPath} /> : (
          <div className="sg-ready">
            {ready.length === 0 && <div className="faint small">No ready-made settings for this step: browse the model instead.</div>}
            {ready.map((b) => {
              const why = blocked(b, adds, ctx)
              return (
                <button key={b.id} className="sg-additem sg-readycard" disabled={!!why} onClick={() => onBlock(b)}>
                  <span className="sg-additem-t"><I.plus /> {b.title}{why && <span className="faint small"> · {why}</span>}</span>
                  <span className="small muted">{b.summary}</span>
                  <span className="small faint mono">{b.writes.map((w) => w.mo.split(',').pop()).join(' · ')}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </Modal>
  )
}

const STEP_AREAS: Record<number, string[]> = { 1: ['SystemFunctions'], 2: ['Transport'], 3: ['Equipment', 'NodeSupport'], 4: ['ENodeBFunction'] }

/** Every class of the model: a tree from ManagedElement following what contains what, and search over names and
 *  descriptions. Each class shows what it is, who creates it, and how many settings it has. */
function ModelBrowser({ step, onPick, onPath }: { step: number; onPick: (q: string) => void; onPath: () => void }) {
  const mom = useMom()
  const m = mom.mom
  const idx = useMemo(() => {
    if (!m) return null
    const root = m.classes['ComTop:ManagedElement'] ? 'ComTop:ManagedElement' : (m.by_name.ManagedElement || [])[0]
    const path = new Map<string, string[]>([[root, ['ManagedElement']]])
    const queue: string[] = [root]
    while (queue.length) {
      const q = queue.shift()!
      for (const r of m.children[q] || []) {
        if (path.has(r.class)) continue
        path.set(r.class, [...path.get(q)!, r.name])
        queue.push(r.class)
      }
    }
    return { root, path }
  }, [m])
  const [open, setOpen] = useState<Set<string>>(() => new Set((STEP_AREAS[step] || []).map((a) => `ManagedElement/${a}`)))
  const [q, setQ] = useState('')
  const toggle = (k: string) => setOpen((o) => { const n = new Set(o); if (n.has(k)) n.delete(k); else n.add(k); return n })
  if (!m || !idx) return <div className="faint small">Reading the model…</div>
  const ql = q.trim().toLowerCase()
  const hits = ql ? Object.entries(m.classes)
    .map(([cq, c]) => {
      const nm = c.name.toLowerCase()
      const score = nm === ql ? 0 : nm.startsWith(ql) ? 1 : nm.includes(ql) ? 2 : (c.description || '').toLowerCase().includes(ql) ? 3 : 9
      return { cq, c, score }
    }).filter((x) => x.score < 9).sort((a, b) => a.score - b.score || a.c.name.localeCompare(b.c.name)).slice(0, 120) : []
  return (
    <div className="stack" style={{ gap: 8 }}>
      <input autoFocus placeholder="Search every class by name or by what it does, e.g. snmp, vlan, neighbour, power" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the model" />
      {ql ? (
        <div className="sg-tree" role="list">
          {hits.length === 0 && <div className="faint small" style={{ padding: 8 }}>No class matches.</div>}
          {hits.map(({ cq, c }) => (
            <ClassRow key={cq} q={cq} c={c} depth={0} path={(idx.path.get(cq) || [c.name]).join(' › ')} onPick={onPick} />
          ))}
        </div>
      ) : (
        <div className="sg-tree" role="tree" aria-label="The model, from ManagedElement">
          <div className="faint small" style={{ padding: '2px 6px 6px' }}>ManagedElement: everything below it, as the node contains it. Open an area, then <b>Add</b> (a new MO) or <b>Change</b> (one the node creates itself).</div>
          {(m.children[idx.root] || []).map((r) => (
            <TreeNode key={r.class + r.name} rel={r} depth={0} pkey="ManagedElement" open={open} toggle={toggle} onPick={onPick} />
          ))}
        </div>
      )}
      <div className="faint small">Know the exact path? <button className="btn ghost sm" onClick={onPath}>Type an MO path instead</button></div>
    </div>
  )
}

function TreeNode({ rel, depth, pkey, open, toggle, onPick }: {
  rel: ChildRel; depth: number; pkey: string; open: Set<string>; toggle: (k: string) => void; onPick: (q: string) => void
}) {
  const mom = useMom()
  const kids = mom.childRels(rel.class)
  const k = `${pkey}/${rel.name}`
  const isOpen = open.has(k)
  const c = mom.cls(rel.class)
  if (!c) return null
  return (
    <>
      <ClassRow q={rel.class} c={c} depth={depth} rel={rel} kids={kids.length} isOpen={isOpen} onToggle={() => toggle(k)} onPick={onPick} />
      {isOpen && kids.map((r) => <TreeNode key={r.class + r.name} rel={r} depth={depth + 1} pkey={k} open={open} toggle={toggle} onPick={onPick} />)}
    </>
  )
}

function ClassRow({ q, c, depth, rel, kids = 0, isOpen, onToggle, onPick, path }: {
  q: string; c: ClassDef; depth: number; rel?: ChildRel; kids?: number; isOpen?: boolean; onToggle?: () => void; onPick: (q: string) => void; path?: string
}) {
  const n = writable(c).length
  const can = c.systemCreated ? n > 0 : true
  const mand = writable(c).filter((a) => a.mandatory).length
  return (
    <div className="sg-tree-row" role="treeitem" aria-expanded={kids ? !!isOpen : undefined} style={{ '--d': depth } as React.CSSProperties}>
      {onToggle ? (
        <button className={`sg-tree-tog ${isOpen ? 'open' : ''}`} disabled={!kids} onClick={onToggle} aria-label={kids ? `${isOpen ? 'Close' : 'Open'} ${c.name}` : undefined} tabIndex={kids ? 0 : -1}>
          {kids ? <I.chevron /> : <span className="sg-tree-dot" />}
        </button>
      ) : <span className="sg-tree-tog" />}
      <div className="sg-tree-main" onClick={kids && onToggle ? onToggle : undefined}>
        <div className="sg-tree-name">
          <span className="mono">{c.name}</span>
          {c.systemCreated ? <span className="badge" title="The node creates it itself; its settings can be changed">node creates</span>
            : <span className="badge blue" title="An MO you create">you create{rel && rel.max === 1 ? ', one' : ''}</span>}
          {rel && rel.min > 0 && !c.systemCreated && <span className="badge" title="The model requires at least one">required</span>}
          <span className="faint small">{n} setting{n === 1 ? '' : 's'}{mand ? `, ${mand} required` : ''}{kids ? ` · ${kids} below` : ''}</span>
          {(c.deprecated || c.obsolete) && <span className="badge" title={c.statusInformation || 'Deprecated'}>deprecated</span>}
        </div>
        {path && <div className="faint small mono sg-tree-path">{path}</div>}
        <div className="small muted sg-tree-desc">{firstSentence(c.description)}</div>
      </div>
      {can ? <button className="btn sm" onClick={() => onPick(q)} title={c.systemCreated ? `Change the ${c.name} the node creates` : `Add a ${c.name}`}>{c.systemCreated ? 'Change' : <><I.plus /> Add</>}</button>
        : <span className="faint small sg-tree-none" title="Nothing to set: it only holds what is below it">container</span>}
    </div>
  )
}

// ---------------------------------------------------------------- one block
function BlockCard({ add, spec, set, remove, problems, ctx, onAddClass }: {
  add: Add; spec: BlockSpec; set: (fn: (v: Record<string, any>) => void) => void; remove: () => void; problems: Problem[]; ctx: Ctx
  onAddClass: (q: string, before?: string) => void
}) {
  const v = add.values
  const own = problems.filter((p) => p.field === `blocks.${add.key}`)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { if (justAdded === add.key) { justAdded = ''; ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }) } }, [])
  const title = spec.special === 'mo' && v.cls ? `${nameOf(v.cls)}` : spec.title
  return (
    <div className="sg-block" ref={ref}>
      <div className="sg-block-head">
        <b className="grow">{title}{spec.special === 'mo' && v.cls && <span className="faint small"> · {v.mode === 'new' ? 'new MO' : 'change'}</span>}</b>
        <button className="btn ghost sm icon" aria-label={`Remove ${spec.title}`} title="Remove" onClick={remove}><I.trash /></button>
      </div>
      {!(spec.special === 'mo' && v.cls) && <div className="small muted">{spec.summary}</div>}
      {!(spec.special === 'mo') && <details className="sg-writes">
        <summary className="small">Writes {spec.writes.map((w) => w.mo.split(',').pop()!.replace(/=<[^>]*>$/, '')).join(', ')} <span className="faint">(what each is for)</span></summary>
        <ul>{spec.writes.map((w) => <li key={w.mo}><code>{w.mo}</code><span className="small muted"> {w.what}</span></li>)}</ul>
      </details>}
      {own.map((p, i) => <div key={i} className={`small ${p.level === 'error' ? 'sg-err' : 'sg-warn'}`}>{p.text}</div>)}
      {spec.special === 'mo' && (v.cls
        ? <ClassMo add={add} set={set} problems={problems} prefix={`blocks.${add.key}`} ctx={ctx} onAddClass={onAddClass} />
        : <PathMo v={v} set={set} problems={problems} prefix={`blocks.${add.key}`} ctx={ctx} />)}
      {spec.special === 'cells' && <CellsBlock v={v} set={set} problems={problems} prefix={`blocks.${add.key}.attrs`} />}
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

// ---------------------------------------------------------------- every setting of a class, typed and described by the model
/** Required settings first (when the MO is created), then every other writable attribute: tick one to set it.
 *  Each shows its type and the model's description. classes: one class, or several sharing attributes (cells). */
function AttrForm({ classes, attrs, set, creating, problems, prefix }: {
  classes: ClassDef[]; attrs: Record<string, any>; set: (fn: (a: Record<string, any>) => void) => void
  creating: boolean; problems: Problem[]; prefix: string
}) {
  const mom = useMom()
  const [q, setQ] = useState('')
  const [onlySet, setOnlySet] = useState(false)
  const [all, setAll] = useState(false)
  const merged = useMemo(() => {
    const by = new Map<string, { a: AttrDef; in: string[] }>()
    for (const c of classes) for (const a of writable(c)) {
      const x = by.get(a.name)
      if (x) x.in.push(c.name)
      else by.set(a.name, { a, in: [c.name] })
    }
    return [...by.values()].sort((x, y) => x.a.name.localeCompare(y.a.name))
  }, [classes])
  const required = creating ? merged.filter((x) => x.a.mandatory) : []
  const rest = merged.filter((x) => !required.includes(x))
  const ql = q.trim().toLowerCase()
  const shown = rest.filter((x) => (!onlySet || x.a.name in attrs) && (!ql || x.a.name.toLowerCase().includes(ql) || (x.a.description || '').toLowerCase().includes(ql)))
  const LIMIT = 80
  const visible = all || ql || onlySet ? shown : shown.slice(0, LIMIT)
  const nSet = rest.filter((x) => x.a.name in attrs).length
  const note = (x: { in: string[] }) => (classes.length > 1 && x.in.length < classes.length ? `${x.in.join(', ')} only` : null)
  const row = (x: { a: AttrDef; in: string[] }, req: boolean) => (
    <AttrRow key={x.a.name} a={x.a} note={note(x)} required={req} isSet={req || x.a.name in attrs} value={attrs[x.a.name]} creating={creating}
      err={problems.find((p) => p.field === `${prefix}.${x.a.name}` && p.level === 'error')?.text}
      onToggle={(on) => set((y) => { if (on) y[x.a.name] = defaultFor(x.a.type, mom); else delete y[x.a.name] })}
      onChange={(v) => set((y) => { y[x.a.name] = v })} />
  )
  return (
    <div className="stack" style={{ gap: 8 }}>
      {required.length > 0 && (
        <>
          <div className="sg-sub">Required when it is created ({required.length})</div>
          {required.map((x) => row(x, true))}
        </>
      )}
      <div className="sg-sub">{required.length ? 'Optional settings' : 'Settings'} ({rest.length}){nSet ? ` · ${nSet} set` : ''}</div>
      {rest.length === 0 ? <div className="faint small">Nothing else can be set on it.</div> : (
        <>
          <div className="row wrap" style={{ gap: 8 }}>
            <input placeholder={`Filter ${rest.length} settings by name or description`} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter settings" style={{ flex: '1 1 240px' }} />
            <label className="row small"><input type="checkbox" checked={onlySet} onChange={(e) => setOnlySet(e.target.checked)} /> Only the ones set</label>
          </div>
          <div className="sg-attrs">
            {visible.map((x) => row(x, false))}
            {visible.length === 0 && <div className="faint small" style={{ padding: 6 }}>No setting matches.</div>}
          </div>
          {visible.length < shown.length && <button className="btn sm ghost" onClick={() => setAll(true)}>Show all {shown.length} settings</button>}
        </>
      )}
    </div>
  )
}

function AttrRow({ a, note, required, isSet, value, creating, err, onToggle, onChange }: {
  a: AttrDef; note: string | null; required: boolean; isSet: boolean; value: any; creating: boolean; err?: string
  onToggle: (on: boolean) => void; onChange: (v: any) => void
}) {
  const e = isSet ? validate(a.type, value, !required && a.isNillable !== false) : null
  return (
    <div className={`sg-arow ${isSet ? 'on' : ''}`}>
      <label className="sg-arow-head">
        {required ? <span className="sg-req" title="Required">*</span> : <input type="checkbox" checked={isSet} onChange={(ev) => onToggle(ev.target.checked)} aria-label={`Set ${a.name}`} />}
        <code>{a.name}</code><Flags a={a} />
        <span className="faint small mono">{typeLabel(a.type)}{a.type.unit || a.unit ? ` ${a.type.unit || a.unit}` : ''}</span>
        {note && <span className="faint small">{note}</span>}
        {!isSet && <span className="small muted sg-arow-desc">{firstSentence(a.description)}</span>}
      </label>
      {isSet && (
        <div className="sg-arow-body">
          <ValueEditor type={a.type} value={value} onChange={onChange} nillable={!required && a.isNillable !== false} />
          {(err || e) && <span className="err small">{err || e}</span>}
          {a.description && <Desc text={a.description} />}
          {a.type.default !== undefined && <span className="faint small">Model default: {String(a.type.default)}</span>}
          {a.restricted && !creating && <span className="faint small">Can only be set when the MO is created: on an MO the node already has, it needs the MO deleted and created again.</span>}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- any class of the model, as a form
function ClassMo({ add, set, problems, prefix, ctx, onAddClass }: {
  add: Add; set: (fn: (v: Record<string, any>) => void) => void; problems: Problem[]; prefix: string; ctx: Ctx; onAddClass: (q: string, before?: string) => void
}) {
  const mom = useMom()
  const v = add.values
  const c = mom.cls(v.cls)
  const name = c?.name || nameOf(v.cls)
  const inst = ctx.instances[name] || []
  const parentQs = mom.mom?.parents[v.cls] || []
  const parentOpts = parentQs.flatMap((pq) => ctx.instances[nameOf(pq)] || [])
  const instKey = inst.join('|')
  const parKey = parentOpts.join('|')
  // one choice only: take it
  // one choice only: take it, also when the one taken before is gone (its parent block renamed it, say)
  useEffect(() => { if (v.mode === 'new' && parentOpts.length === 1 && v.parent !== parentOpts[0] && (!v.parent || !parentOpts.includes(v.parent))) set((x) => { x.parent = parentOpts[0] }) }, [parKey, v.mode])
  useEffect(() => { if (v.mode === 'existing' && inst.length === 1 && v.dn !== inst[0] && (!v.dn || !inst.includes(v.dn))) set((x) => { x.dn = inst[0] }) }, [instKey, v.mode])
  const path = useMemo(() => {
    // the containment path from ManagedElement, for orientation
    const m = mom.mom
    if (!m || !v.cls) return ''
    const out: string[] = [name]
    let cur = v.cls as string
    for (let i = 0; i < 12; i++) {
      const p = (m.parents[cur] || [])[0]
      if (!p) break
      out.unshift(nameOf(p))
      cur = p
    }
    return out.join(' › ')
  }, [mom.mom, v.cls])
  if (!c) return <div className="sg-err small">{String(v.cls)} is not a class of this model.</div>
  const creatable = !c.systemCreated
  const err = (k: string) => problems.find((p) => p.field === `${prefix}.${k}` && p.level === 'error')?.text
  const target = v.mode === 'new' ? (v.parent && String(v.id || '').trim() ? `${full(v.parent)},${name}=${String(v.id).trim()}` : '') : v.dn
  const missingParents = parentQs.filter((pq) => !(ctx.instances[nameOf(pq)] || []).length)
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="sg-classinfo">
        <div className="row wrap" style={{ gap: 6 }}>
          <b>{name}</b><span className="faint small mono">{c.mim}</span>
          {c.systemCreated ? <span className="badge">node creates</span> : <span className="badge blue">you create</span>}
          {(c.deprecated || c.obsolete) && <span className="badge" title={c.statusInformation}>deprecated</span>}
        </div>
        <div className="faint small mono">{path}</div>
        {c.description && <Desc text={c.description} />}
      </div>
      <div className="sg-where">
        <div className="sg-sub">Where</div>
        {creatable && (
          <div className="btn-group" role="radiogroup" aria-label="New or existing">
            <button role="radio" aria-checked={v.mode === 'new'} className={`btn sm ${v.mode === 'new' ? 'on' : ''}`} onClick={() => set((x) => { x.mode = 'new' })}>Create a new one</button>
            <button role="radio" aria-checked={v.mode === 'existing'} className={`btn sm ${v.mode === 'existing' ? 'on' : ''}`} disabled={!inst.length} onClick={() => set((x) => { x.mode = 'existing' })}
              title={inst.length ? undefined : `The files do not create a ${name} yet`}>Change one the new node has ({inst.length})</button>
          </div>
        )}
        {v.mode === 'existing' ? (
          <div className="field">
            <label>Which {name}</label>
            {inst.length ? (
              <select className={err('dn') ? 'bad' : ''} value={v.dn || ''} onChange={(e) => set((x) => { x.dn = e.target.value })}>
                <option value="">Choose…</option>
                {v.dn && !inst.includes(v.dn) && <option value={v.dn}>{short(v.dn)} (not on the new node)</option>}
                {inst.map((d) => <option key={d} value={d}>{short(d)}</option>)}
              </select>
            ) : <span className="faint small">The new node has no {name} yet{creatable ? ': create one instead.' : ': the node creates it under its parent, so add that first.'}</span>}
            {err('dn') ? <span className="err">{err('dn')}</span> : <span className="hint">The {name} MOs the new node will have: the ones it creates itself and the ones these files create.</span>}
            {!creatable && !inst.length && missingParents.length > 0 && (
              <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>
                {missingParents.filter((pq) => !mom.cls(pq)?.systemCreated).map((pq) => (
                  <button key={pq} className="btn sm" onClick={() => onAddClass(pq, add.key)}><I.plus /> Add a {nameOf(pq)} first</button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="form-grid">
            <div className="field">
              <label>Goes under</label>
              <select className={err('parent') ? 'bad' : ''} value={v.parent || ''} onChange={(e) => set((x) => { x.parent = e.target.value })}>
                <option value="">{parentOpts.length ? 'Choose the parent…' : 'Nothing to put it under yet'}</option>
                {v.parent && !parentOpts.includes(v.parent) && <option value={v.parent}>{short(v.parent)} (not on the new node)</option>}
                {parentOpts.map((d) => <option key={d} value={d}>{short(d)}</option>)}
              </select>
              {err('parent') ? <span className="err">{err('parent')}</span> : <span className="hint">Its parent on the new node: a {parentQs.map(nameOf).join(' or ')}.</span>}
              {missingParents.length > 0 && (
                <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>
                  {missingParents.filter((pq) => !mom.cls(pq)?.systemCreated).map((pq) => (
                    <button key={pq} className="btn sm" onClick={() => onAddClass(pq, add.key)} title={`A form for a new ${nameOf(pq)} appears above this one`}><I.plus /> Add a {nameOf(pq)} first</button>
                  ))}
                </div>
              )}
            </div>
            <div className="field">
              <label>Id</label>
              <input className={err('id') ? 'bad' : ''} value={v.id ?? ''} onChange={(e) => set((x) => { x.id = e.target.value })} />
              {err('id') ? <span className="err">{err('id')}</span> : <span className="hint">Its name in the tree: {name}=&lt;id&gt;, unique under the parent.</span>}
            </div>
          </div>
        )}
        {target && <div className="small"><span className="faint">Writes </span><code>{short(target)}</code></div>}
      </div>
      <AttrForm classes={[c]} attrs={v.attrs || {}} creating={v.mode === 'new'} problems={problems} prefix={`${prefix}.attrs`}
        set={(fn) => set((x) => { x.attrs = x.attrs || {}; fn(x.attrs) })} />
    </div>
  )
}

/** An MO by its path (typed, or one the files write), when the path is known. */
function PathMo({ v, set, problems, prefix, ctx }: { v: Record<string, any>; set: (fn: (v: Record<string, any>) => void) => void; problems: Problem[]; prefix: string; ctx: Ctx }) {
  const mom = useMom()
  const dn = (v.dn || '') as string
  const cls = mom.cls(dn ? mom.classOfDn(full(dn)) : undefined)
  const err = problems.find((p) => p.field === `${prefix}.dn` && p.level === 'error')?.text
  const listId = useMemo(() => `sgmo-${Math.random().toString(36).slice(2)}`, [])
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="field">
        <label>MO path</label>
        <input className={`mono ${err ? 'bad' : ''}`} list={listId} placeholder="Transport=1,Router=OAM,…" value={dn} onChange={(e) => set((x) => { x.dn = e.target.value.trim() })} />
        <datalist id={listId}>{ctx.planMos.map((m) => <option key={m.dn} value={short(m.dn)}>{m.file}</option>)}</datalist>
        {err ? <span className="err">{err}</span> : <span className="hint">Without ManagedElement=1. The list has every MO the files write; a new path creates that MO.</span>}
      </div>
      {cls && (
        <div className="sg-classinfo"><b>{cls.name}</b>{cls.description && <Desc text={cls.description} />}</div>
      )}
      {cls && <AttrForm classes={[cls]} attrs={v.attrs || {}} creating={false} problems={problems} prefix={`${prefix}.attrs`} set={(fn) => set((x) => { x.attrs = x.attrs || {}; fn(x.attrs) })} />}
    </div>
  )
}

// ---------------------------------------------------------------- every cell
function CellsBlock({ v, set, problems, prefix }: { v: Record<string, any>; set: (fn: (v: Record<string, any>) => void) => void; problems: Problem[]; prefix: string }) {
  const mom = useMom()
  const classes = ['EUtranCellFDD', 'EUtranCellTDD'].map((n) => mom.cls(n)).filter(Boolean) as ClassDef[]
  if (mom.loading || !mom.mom) return <div className="faint small">Reading the model…</div>
  if (!classes.length) return <div className="faint small">This model has no LTE cell classes.</div>
  return (
    <div className="stack" style={{ gap: 10 }}>
      {classes.map((c) => c.description && <div key={c.name} className="sg-classinfo"><b>{c.name}</b><Desc text={c.description} /></div>)}
      <AttrForm classes={classes} attrs={v.attrs || {}} creating={false} problems={problems} prefix={prefix} set={(fn) => set((y) => { y.attrs = y.attrs || {}; fn(y.attrs) })} />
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
