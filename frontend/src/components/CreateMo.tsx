// The create-MO dialog shared by Configuration, the MO picker and the wizards.
// A "Needs first" panel at the top (fed by /api/prereq) lists what the new MO depends on: missing
// parents, references that must point somewhere, hardware that has no MO yet. Each missing piece can
// be created inline (a nested create dialog) or all at once from the resolver's plan, before the
// operator fills in the big form.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { api, AttrDef, ClassDef, q, TypeDef } from '../api'
import { I } from '../icons'
import { parentDn as parentOf, shortDn, useChangeset, useMom } from '../store'
import { prereq, PrereqCreate, PrereqNeed, PrereqTarget } from '../hardware'
import { AttrName, rulesFor, StatusChips, summary } from './Doc'
import { Modal, Spinner } from './ui'
import { defaultFor, RefCtx, typeLabel, validate, ValueEditor } from './Value'
import '../styles/createmo.css'

/** The model writes an open bound as '*' (e.g. UserManagement.loginFailureDelay 1..*): validate() would
 *  compare numbers with '*' and reject every value, so treat non-numeric range bounds as unbounded. */
export function openBounds(t: TypeDef): TypeDef {
  const fix = (x: TypeDef): TypeDef => ({
    ...x,
    ranges: x.ranges?.map(([a, b]) => [typeof a === 'number' ? a : null, typeof b === 'number' ? b : null] as [number | null, number | null]),
    of: x.of ? fix(x.of) : x.of,
  })
  return t.ranges?.some((r) => r.some((v) => v !== null && typeof v !== 'number')) || t.of?.ranges ? fix(t) : t
}

export const emptyVal = (v: any) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)

/** Mandatory struct members (also inside sequences of structs) that have no value. */
export function structGaps(t: TypeDef, v: any, mom: ReturnType<typeof useMom>): string[] {
  if (t.kind === 'sequence' && t.of?.kind === 'struct') return (Array.isArray(v) ? v : []).flatMap((x, i) => structGaps(t.of!, x, mom).map((m) => `[${i + 1}].${m}`))
  if (t.kind !== 'struct' || !v || typeof v !== 'object') return []
  const sd = mom.structDef(t)
  return (sd?.members || []).filter((m) => m.mandatory && emptyVal(v[m.name])).map((m) => m.name)
}

export function Desc({ text }: { text: string }) {
  const [more, setMore] = useState(false)
  const first = text.split('\n')[0]
  return (
    <div className="small" style={{ color: 'var(--ink-2)', whiteSpace: 'pre-wrap', maxWidth: 980 }}>
      {more ? text : first.length > 240 ? first.slice(0, 240) + '…' : first}
      {(text.length > first.length || first.length > 240) && <a style={{ marginLeft: 6 }} onClick={() => setMore(!more)}>{more ? 'less' : 'more'}</a>}
    </div>
  )
}

export function Flags({ a }: { a: AttrDef }) {
  return (
    <span className="flags">
      {a.key && <span className="flag k" title="Key (naming) attribute">KEY</span>}
      {a.readOnly && <span className="flag" title="Read-only">RO</span>}
      {a.mandatory && <span className="flag m" title="Mandatory">M</span>}
      {a.restricted && <span className="flag r" title="Restricted: can only be set when the MO is created">R</span>}
      {(a.deprecated || a.obsolete) && <span className="flag d" title={a.statusInformation || 'Deprecated'}>DEP</span>}
    </span>
  )
}

const rdn = (dn: string) => dn.split(',').pop() || dn
const clean = (vals: Record<string, any>) => {
  const o: Record<string, any> = {}
  for (const [k, v] of Object.entries(vals)) if (!emptyVal(v)) o[k] = v
  return o
}

/** What a nested create dialog is opened with. */
export type CreateSeed = {
  parentDn: string; parents?: string[]; cls: string; id?: string | null; attrs?: Record<string, any>; why?: React.ReactNode
}
/** Turn a resolver suggestion into a create-dialog seed. */
export function seedOf(c: PrereqCreate | { cls: string; parent: string | null; id: string | null; attrs?: Record<string, any>; why?: string; parents?: { dn: string; full: boolean }[] }): CreateSeed | null {
  const parents = (c.parents || []).filter((p) => !p.full).map((p) => p.dn)
  const parent = c.parent || parents[0]
  if (!parent) return null
  return { parentDn: parent, parents: parents.length > 1 ? parents : undefined, cls: c.cls, id: c.id, attrs: c.attrs, why: c.why }
}

export type CreateMoProps = {
  parentDn: string
  /** other parents the operator may choose from (shows a parent selector) */
  parents?: string[]
  /** child class to preselect (simple or qualified name) */
  initial?: string
  /** only this class (a create asked for by a picker / prerequisite) */
  lockClass?: boolean
  initialId?: string | null
  initialAttrs?: Record<string, any>
  title?: React.ReactNode
  /** why this MO is being created (shown under the title) */
  why?: React.ReactNode
  onClose: () => void
  onStaged: (dn: string) => void
}

export function CreateMoDialog(p: CreateMoProps) {
  const mom = useMom()
  const cs = useChangeset()
  const [parent, setParent] = useState(p.parentDn)
  const parentQ = mom.classOfDn(parent) || ''
  const rels = mom.childRels(parentQ).filter((r) => r.canCreate)
  const want = rels.find((r) => r.name === p.initial || r.class === p.initial || r.name === p.initial?.split(':').pop())
  const [relQ, setRelQ] = useState(want?.class || rels[0]?.class || '')
  const [find, setFind] = useState('')
  const [id, setId] = useState(p.initialId || '')
  const [vals, setVals] = useState<Record<string, any>>({})
  const [all, setAll] = useState(false)
  const [existing, setExisting] = useState<string[]>([])
  const seeded = useRef<string | null>(null)
  const c: ClassDef | undefined = mom.cls(relQ)
  const rel = rels.find((r) => r.class === relQ)
  // the chosen class may not exist under another parent: follow the parent change
  useEffect(() => {
    if (!rels.some((r) => r.class === relQ)) {
      const r = rels.find((x) => x.name === c?.name) || (p.lockClass ? undefined : rels[0])
      if (r) setRelQ(r.class)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parentQ])
  useEffect(() => {
    if (!c) return
    const v: Record<string, any> = {}
    for (const a of c.attributes) if (a.mandatory && !a.key && !a.readOnly && a.type.default === undefined) v[a.name] = defaultFor(a.type, mom)
    if (seeded.current === null && p.initialAttrs && (!want || want.class === relQ)) Object.assign(v, p.initialAttrs)
    seeded.current = relQ
    setVals(v)
    let live = true
    api.get<string[]>(`/api/instances?${q({ cls: c.id })}`).then((l) => live && setExisting(l)).catch(() => live && setExisting([]))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relQ])
  const shown = find ? rels.filter((r) => r.name.toLowerCase().includes(find.toLowerCase())) : rels
  useEffect(() => { if (shown.length && !shown.some((r) => r.class === relQ)) setRelQ(shown[0].class) }, [find])
  const editable = (c?.attributes || []).filter((a) => !a.readOnly && !a.key)
  const required = editable.filter((a) => a.mandatory || a.restricted)
  const optional = editable.filter((a) => !a.mandatory && !a.restricted)
  const errs = editable.map((a) => {
    if (!(a.name in vals)) return null
    const e = validate(openBounds(a.type), vals[a.name], !a.mandatory)
    if (e) return `${a.name}: ${e}`
    const gaps = structGaps(a.type, vals[a.name], mom)
    return gaps.length ? `${a.name}: mandatory member${gaps.length > 1 ? 's' : ''} ${gaps.join(', ')} missing` : null
  }).filter(Boolean) as string[]
  const missing = required.filter((a) => a.mandatory && a.type.default === undefined && emptyVal(vals[a.name]))
  const newDn = c ? `${parent},${c.name}=${id}` : ''
  const siblings = existing.filter((d) => parentOf(d) === parent).length + cs.changes.filter((x) => x.op === 'create' && !!c && parentOf(x.dn) === parent && x.dn.startsWith(`${parent},${c.name}=`)).length
  const idErr = !id ? null : /[,=]/.test(id) ? 'the id cannot contain "," or "="' : existing.includes(newDn) ? 'an MO with this id already exists' : cs.changes.some((x) => x.op === 'create' && x.dn === newDn) ? 'already staged for creation' : null
  const full = rel?.max !== null && rel?.max !== undefined && siblings >= rel.max
  const parentStaged = cs.changes.some((x) => x.op === 'create' && x.dn === parent)

  // ------------------------------------------------ prerequisites of the MO being built
  const [pre, setPre] = useState<PrereqTarget | null>(null)
  const [preErr, setPreErr] = useState<string | null>(null)
  const [preBusy, setPreBusy] = useState(false)
  const [nonce, setNonce] = useState(0)
  const probe = c ? `${parent},${c.name}=${id || 'new'}` : ''
  const sig = JSON.stringify([probe, clean(vals), cs.changes, nonce])
  useEffect(() => {
    if (!c) return
    let live = true
    setPreBusy(true)
    const t = setTimeout(() => {
      prereq(cs.changes, { op: 'create', dn: probe, attrs: clean(vals) })
        .then((r) => {
          if (!live) return
          setPre(r.targets[0] || null); setPreErr(null)
          // the first hardware read is still running on the server: ask again when it is in
          if (r.hardware?.refreshing && !r.hardware.ts) setTimeout(() => setNonce((n) => n + 1), 4000)
        })
        .catch((e) => live && setPreErr(String(e?.message || e)))
        .finally(() => live && setPreBusy(false))
    }, 350)
    return () => { live = false; clearTimeout(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig])

  const [inline, setInline] = useState<{ seed: CreateSeed; need: PrereqNeed | null } | null>(null)
  const apply = (need: PrereqNeed | null, dn: string) => {
    if (!need) return
    if (need.kind === 'ref' && need.attr) {
      const cur = vals[need.attr]
      setVals({ ...vals, [need.attr]: need.multi ? [...(Array.isArray(cur) ? cur : cur ? [cur] : []).filter((x) => x !== dn), dn] : dn })
    } else if (need.kind === 'context' && need.attr && need.owner) {
      cs.add({ op: 'set', dn: need.owner, attrs: { [need.attr]: need.multi ? [dn] : dn } })
    }
  }
  const stagePlan = () => {
    if (!pre) return
    for (const s of pre.plan) cs.add(s.op === 'set' ? { op: 'set', dn: s.dn, attrs: s.attrs } : { op: 'create', dn: s.dn, attrs: s.attrs })
    if (Object.keys(pre.set).length) setVals({ ...vals, ...pre.set })
  }

  const stage = () => {
    const attrs = clean(vals)
    cs.add({ op: 'create', dn: newDn, attrs })
    cs.setOpen(true)
    p.onStaged(newDn)
  }
  const row = (a: AttrDef) => (
    <div key={a.name} className="field">
      <label><AttrName a={a} cls={c}><span className="attr-name">{a.name}</span></AttrName><Flags a={a} /><StatusChips x={a} /> <span className="faint mono" style={{ fontSize: 11 }}>{typeLabel(a.type)}</span></label>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        {a.name in vals ? (
          <>
            <RefCtx.Provider value={{ ownerDn: id ? newDn : undefined, ownerCls: relQ, attr: a.name, desc: a.description }}>
              <ValueEditor type={openBounds(a.type)} value={vals[a.name]} nillable={!a.mandatory} onChange={(v) => setVals({ ...vals, [a.name]: v })} />
            </RefCtx.Provider>
            {!a.mandatory && <button className="btn ghost sm" onClick={() => { const n = { ...vals }; delete n[a.name]; setVals(n) }}>use default</button>}
          </>
        ) : (
          <button className="btn sm" onClick={() => setVals({ ...vals, [a.name]: defaultFor(a.type, mom) })}>Set value{a.type.default !== undefined ? ` (default ${a.type.default})` : ''}</button>
        )}
      </div>
      <span className="hint">{a.description ? summary(a.description, 260) : <span className="doc-none">No description in the model.</span>}{rulesFor(c, a.name).map((r, i) => <span key={i} className="rule-line"><I.lock /> {r.text}</span>)}</span>
    </div>
  )
  const kids = c ? mom.childRels(c.id).filter((r) => r.canCreate).length : 0
  const openNeeds = (pre?.needs || []).filter((n) => n.status !== 'ok')
  const blocking = openNeeds.some((n) => n.level === 'required' && n.kind !== 'link')
  const parents = useMemo(() => [...new Set([p.parentDn, ...(p.parents || [])])], [p.parentDn, p.parents])
  return (
    <Modal title={p.title || (p.lockClass && c ? `Create ${c.name}` : 'Create child MO')} onClose={p.onClose} wide
      footer={<>
        {openNeeds.length > 0
          ? <span className="small" style={{ marginRight: 'auto', color: 'var(--warning)' }}>{openNeeds.length} dependenc{openNeeds.length > 1 ? 'ies' : 'y'} still open ({openNeeds.map((n) => n.attr || rdn(n.dn || n.owner || '')).join(', ')}): {blocking ? 'the node will reject this' : 'it will stage, but will not work until sorted'}.</span>
          : <span className="small muted" style={{ marginRight: 'auto' }}>{kids > 0 ? `After staging you can create its ${kids} child class${kids > 1 ? 'es' : ''} in the same changeset.` : ''}</span>}
        <button className="btn" onClick={p.onClose}>Cancel</button>
        <button className="btn primary" disabled={!c || !id || !!idErr || errs.length > 0 || missing.length > 0} onClick={stage}><I.plus /> Stage create</button>
      </>}>
      <div className="stack">
        {p.why && <div className="cm-why small"><I.layers /> <span>{p.why}</span></div>}
        <div className="mono small muted" style={{ overflowWrap: 'anywhere' }}>{parent}</div>
        {parentStaged && <div className="chain-hint small">The parent is itself staged for creation: both are sent in one transaction, the child nested inside the parent.</div>}
        {c && <NeedsFirst pre={pre} busy={preBusy} error={preErr} cls={c.name} id={id}
          onUseId={(nid, par) => { setId(nid); if (par && par !== parent && (parents.includes(par) || mom.classOfDn(par) === parentQ)) setParent(par) }}
          onUse={(need, dn) => apply(need, dn)}
          onCreate={(need, seed) => setInline({ need, seed })}
          onStagePlan={stagePlan} />}
        <div className="form-grid">
          {parents.length > 1 && (
            <div className="field">
              <label>Parent</label>
              <select value={parent} onChange={(e) => setParent(e.target.value)}>
                {parents.map((d) => <option key={d} value={d}>{shortDn(d)}</option>)}
              </select>
            </div>
          )}
          <div className="field">
            <label>Class{p.lockClass ? '' : ` (${rels.length} creatable here)`}</label>
            {p.lockClass && c ? <div className="cm-cls"><b>{c.name}</b>{rel?.max ? <span className="faint small"> max {rel.max}</span> : null}</div> : (
              <>
                {rels.length > 12 && <input placeholder="Filter classes" value={find} onChange={(e) => setFind(e.target.value)} />}
                <select value={relQ} onChange={(e) => setRelQ(e.target.value)} size={rels.length > 12 ? Math.min(8, Math.max(2, shown.length)) : undefined} style={rels.length > 12 ? { height: 'auto', padding: 4 } : undefined}>
                  {shown.map((r) => <option key={r.class} value={r.class} title={summary(mom.cls(r.class)?.description, 300) || undefined}>{r.name}{r.max === 1 ? ' (max 1)' : r.max ? ` (max ${r.max})` : ''}</option>)}
                </select>
              </>
            )}
          </div>
          <div className="field">
            <label>Id ({c?.key})</label>
            <input className={`mono ${idErr ? 'invalid' : ''}`} value={id} onChange={(e) => setId(e.target.value)} placeholder="e.g. 1" autoFocus />
            {idErr && <span className="err">{idErr}</span>}
            {full && <span className="hint" style={{ color: 'var(--warning)' }}>{siblings} of max {rel?.max} {c?.name} already exist here; the node will probably reject another.</span>}
          </div>
        </div>
        {c?.description && <Desc text={c.description} />}
        {required.length > 0 && <><h3>Mandatory &amp; create-only attributes</h3><div className="stack">{required.map(row)}</div></>}
        {!required.length && c && <div className="small muted">{c.name} has no mandatory or create-only attributes.</div>}
        <div className="row"><h3 style={{ flex: 1 }}>Optional attributes</h3><button className="btn sm ghost" onClick={() => setAll(!all)}>{all ? 'Hide unset' : `Show all ${optional.length}`}</button></div>
        {/* optional attributes that carry a value (set by hand or by a prerequisite) stay visible */}
        {(all || optional.some((a) => a.name in vals)) && <div className="stack">{optional.filter((a) => all || a.name in vals).map(row)}</div>}
        {missing.length > 0 && <div className="small" style={{ color: 'var(--critical)' }}>Missing mandatory: {missing.map((m) => m.name).join(', ')}</div>}
        {errs.length > 0 && <div className="small" style={{ color: 'var(--critical)' }}>{errs.join(' · ')}</div>}
      </div>
      {inline && (
        <CreateMoDialog parentDn={inline.seed.parentDn} parents={inline.seed.parents} initial={inline.seed.cls} lockClass
          initialId={inline.seed.id} initialAttrs={inline.seed.attrs} why={inline.seed.why || (inline.need ? `Needed by ${c?.name}${inline.need.attr ? `.${inline.need.attr}` : ''}` : undefined)}
          onClose={() => setInline(null)}
          onStaged={(dn) => { apply(inline.need, dn); setInline(null) }} />
      )}
    </Modal>
  )
}

// =================================================================== "Needs first"
const STATUS: Record<PrereqNeed['status'], { label: string; tone: string; icon: React.ReactNode }> = {
  ok: { label: 'ready', tone: 'good', icon: <I.checkCircle /> },
  choose: { label: 'choose one', tone: 'info', icon: <I.info /> },
  missing: { label: 'missing', tone: 'warning', icon: <I.alertTri /> },
  broken: { label: 'does not exist', tone: 'critical', icon: <I.alertOct /> },
}

function needTitle(n: PrereqNeed) {
  if (n.kind === 'parent') return <>Parent <span className="mono">{rdn(n.dn || '')}</span></>
  if (n.kind === 'link') return <>Connection of <span className="mono">{rdn(n.owner || '')}</span> to the baseband</>
  const cls = (n.classes || []).slice(0, 3).map((c) => c.cls).join(' / ')
  return <><span className="mono">{n.kind === 'context' ? `${rdn(n.owner || '')}.` : ''}{n.attr}</span> <span className="muted">→ {cls || 'MO'}</span></>
}

/** The prerequisites panel: what this MO requires, what exists, what is missing, with inline creates. */
export function NeedsFirst({ pre, busy, error, cls, id, onUse, onCreate, onStagePlan, onUseId }: {
  pre: PrereqTarget | null; busy?: boolean; error?: string | null; cls: string; id?: string
  onUse: (need: PrereqNeed, dn: string) => void
  onCreate: (need: PrereqNeed | null, seed: CreateSeed) => void
  onStagePlan?: () => void
  onUseId?: (id: string, parent?: string | null) => void
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  if (error) return <div className="cm-needs"><div className="cm-needs-h"><I.alertTri /> <b>Needs first</b><span className="small muted">could not check the prerequisites: {error}</span></div></div>
  if (!pre) return <div className="cm-needs"><div className="cm-needs-h"><b>Needs first</b><Spinner label="Checking what this MO depends on…" /></div></div>
  const needs = pre.needs
  const todo = needs.filter((n) => n.status !== 'ok')
  const hwIds = pre.hardware.filter((h) => h.create?.id)
  const planCreates = pre.plan.filter((s) => s.op === 'create')
  const canStage = !!onStagePlan && pre.plan.length > 0 && pre.planComplete && pre.plan.every((s) => !s.incomplete?.length)
  return (
    <section className={`cm-needs ${todo.length ? 'todo' : 'done'}`} aria-label="Needs first">
      <div className="cm-needs-h">
        <b>Needs first</b>
        {busy && <span className="spinner" aria-label="checking" />}
        <span className="small muted">
          {!needs.length ? `${cls} does not depend on other MOs.` : !todo.length ? 'Everything this MO depends on exists or is staged.' : `${todo.length} of ${needs.length} dependenc${needs.length > 1 ? 'ies' : 'y'} to sort out before staging.`}
        </span>
      </div>
      {hwIds.length > 0 && (
        <div className="cm-hwids">
          <span className="small muted">Physical connectors without a {cls} yet:</span>
          {hwIds.map((h) => (
            <button key={h.key} type="button" className={`cm-chip ${id === h.create.id ? 'on' : ''}`} onClick={() => onUseId?.(h.create.id!, h.create.parent)} title={(h.notes || []).join('\n') || undefined}>
              <span className={`dot ${h.state?.tone === 'neutral' ? '' : h.state?.tone}`} aria-hidden="true" />
              <span className="mono">{h.label}</span><span className="faint">{h.summary}</span>
            </button>
          ))}
        </div>
      )}
      {needs.map((n) => {
        const st = STATUS[n.status]
        const free = (n.existing || []).filter((e) => e.free)
        const used = (n.existing || []).filter((e) => !e.free)
        const hw = n.hardware || []
        const gens = (n.create || []).filter((g) => !n.pickCreate || g.cls !== n.pickCreate.cls || !g.dn)
        const expanded = open[n.key] ?? n.status !== 'ok'
        return (
          <div key={n.key} className={`cm-need ${n.status}`}>
            <button type="button" className="cm-need-h" onClick={() => setOpen({ ...open, [n.key]: !expanded })} aria-expanded={expanded}>
              <span className={`st ${st.tone}`}>{st.icon}{st.label}</span>
              <span className="cm-need-t">{needTitle(n)}</span>
              <span className={`badge ${n.level === 'required' ? 'blue' : ''}`}>{n.level === 'required' ? 'mandatory' : 'needed to work'}</span>
              <I.chevron className={`cm-chev ${expanded ? 'open' : ''}`} />
            </button>
            {expanded && (
              <div className="cm-need-b">
                <div className="small muted">{n.why}{n.exclusive ? ' · one MO each' : ''}</div>
                {n.status === 'ok' && n.value && (
                  <div className="cm-line small">Uses {([] as string[]).concat(n.value).map((v) => <span key={v} className="mono cm-ref">{shortDn(v)}{n.valueWhere?.[v] === 'staged' ? <span className="badge">pending</span> : null}</span>)}</div>
                )}
                {n.status === 'broken' && <div className="cm-line small">Points to <span className="mono">{([] as string[]).concat(n.value || []).map(shortDn).join(', ')}</span>, which is not on the node and not staged.</div>}
                {free.length > 0 && n.kind !== 'parent' && n.kind !== 'link' && (
                  <div className="cm-opts">
                    <span className="cm-opts-h small">Exists{n.status === 'ok' ? '' : ', free to use'}</span>
                    {free.slice(0, 8).map((e) => (
                      <div key={e.dn} className="cm-opt">
                        <span className={`dot ${e.operationalState === 'ENABLED' ? 'good' : e.operationalState === 'DISABLED' ? 'critical' : ''}`} aria-hidden="true" />
                        <span className="mono ellipsis" title={e.dn}>{shortDn(e.dn)}</span>
                        {e.where === 'staged' && <span className="badge">pending</span>}
                        <span className="spacer" />
                        {n.status !== 'ok' && <button type="button" className="btn sm" onClick={() => onUse(n, e.dn)}><I.check /> Use</button>}
                      </div>
                    ))}
                  </div>
                )}
                {used.length > 0 && n.status !== 'ok' && (
                  <div className="cm-opts">
                    <span className="cm-opts-h small">Exists, already taken</span>
                    {used.slice(0, 4).map((e) => (
                      <div key={e.dn} className="cm-opt taken"><span className="mono ellipsis" title={e.dn}>{shortDn(e.dn)}</span><span className="faint small ellipsis">used by {e.usedBy.map(shortDn).join(', ')}</span></div>
                    ))}
                  </div>
                )}
                {hw.length > 0 && n.status !== 'ok' && (
                  <div className="cm-opts">
                    <span className="cm-opts-h small">Hardware not created yet</span>
                    {hw.map((h) => {
                      const seed = seedOf(h.create)
                      return (
                        <div key={h.key + h.create.cls} className="cm-opt hw">
                          <span className={`dot ${h.state?.tone === 'neutral' ? '' : h.state?.tone}`} aria-hidden="true" />
                          <span className="mono">{h.label}</span>
                          <span className="small muted ellipsis">{[h.summary, h.state?.text].filter(Boolean).join(' · ')}{h.direct ? '' : ` · new ${h.create.cls}`}</span>
                          <span className="spacer" />
                          {n.pick?.dn === h.create.dn && <span className="badge blue">plan</span>}
                          {seed && <button type="button" className="btn sm" onClick={() => onCreate(n, seed)}><I.plus /> Create {h.create.cls}</button>}
                        </div>
                      )
                    })}
                  </div>
                )}
                {n.status !== 'ok' && (n.pickCreate && n.pickCreate.source !== 'hardware' || gens.length > 0) && (
                  <div className="cm-opts">
                    <span className="cm-opts-h small">Create new</span>
                    {n.pickCreate && n.pickCreate.source !== 'hardware' && (() => {
                      const pc = n.pickCreate!
                      const seed = seedOf(pc)
                      return (
                        <div className="cm-opt">
                          <span className="mono ellipsis" title={pc.dn || ''}>{pc.dn ? shortDn(pc.dn) : pc.cls}</span>
                          <span className="badge blue">plan</span>
                          {pc.incomplete?.length ? <span className="small muted ellipsis">needs {pc.incomplete.join(', ')}</span> : null}
                          {pc.full && <span className="small" style={{ color: 'var(--warning)' }}>parent full</span>}
                          <span className="spacer" />
                          {seed && <button type="button" className="btn sm" onClick={() => onCreate(n, seed)}><I.plus /> Create inline</button>}
                        </div>
                      )
                    })()}
                    {gens.filter((g) => !g.dn).map((g) => {
                      const seed = seedOf(g)
                      return (
                        <div key={g.cls} className="cm-opt">
                          <span className="ellipsis">New <b>{g.cls}</b>{g.parents?.length ? <span className="faint small"> under {g.parents.length === 1 ? shortDn(g.parents[0].dn) : `${g.parents.length} possible parents`}</span> : null}</span>
                          {g.note && <span className="small muted ellipsis">{g.note}</span>}
                          <span className="spacer" />
                          {seed ? <button type="button" className="btn sm" onClick={() => onCreate(n, seed)}><I.plus /> New {g.cls}…</button> : <span className="small faint">no parent to create it under</span>}
                        </div>
                      )
                    })}
                  </div>
                )}
                {n.pickCreate?.needs?.filter((m) => m.status !== 'ok').map((m) => (
                  <div key={m.key} className="cm-sub small">
                    <I.chevron /> then <span className="mono">{n.pickCreate!.cls}</span> needs {m.kind === 'parent' ? <>its parent <span className="mono">{rdn(m.dn || '')}</span></> : <><span className="mono">{m.attr}</span> → {m.pick ? <span className="mono">{shortDn(m.pick.dn)}</span> : (m.classes || []).map((c) => c.cls).slice(0, 2).join(' / ')}</>}
                    {m.status === 'missing' && !m.pick ? <span style={{ color: 'var(--warning)' }}> (nothing to use: create one first)</span> : null}
                  </div>
                ))}
                {n.status !== 'ok' && !free.length && !hw.length && !n.pickCreate && !gens.length && (
                  <div className="small" style={{ color: 'var(--warning)' }}>Nothing on the node can satisfy this, and the model offers no place to create one.</div>
                )}
              </div>
            )}
          </div>
        )
      })}
      {pre.plan.length > 0 && (
        <div className="cm-plan">
          <div className="small"><b>Plan</b> <span className="muted">· staged in this order, sent with this {cls} in one transaction</span></div>
          <ol>
            {pre.plan.map((s) => (
              <li key={s.op + s.dn} className="small">
                <span className="mono">{s.op === 'set' ? 'set ' : ''}{shortDn(s.dn)}</span>
                {Object.keys(s.attrs).length > 0 && <span className="faint mono"> {Object.entries(s.attrs).map(([k, v]) => `${k}=${typeof v === 'string' ? rdn(v) : Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? rdn(x) : x)).join('+') : v}`).join(' ')}</span>}
                {s.incomplete?.length ? <span style={{ color: 'var(--warning)' }}> · needs {s.incomplete.join(', ')}: use Create inline</span> : null}
              </li>
            ))}
            <li className="small"><span className="mono">{cls}={id || '…'}</span>{Object.keys(pre.set).length > 0 && <span className="faint mono"> {Object.entries(pre.set).map(([k, v]) => `${k}=${typeof v === 'string' ? rdn(v) : Array.isArray(v) ? v.map(rdn).join('+') : v}`).join(' ')}</span>}</li>
          </ol>
          {onStagePlan && (
            <div className="row">
              <button type="button" className="btn sm primary" disabled={!canStage} onClick={onStagePlan}><I.plus /> Stage {planCreates.length} prerequisite{planCreates.length === 1 ? '' : 's'} and use {planCreates.length === 1 ? 'it' : 'them'}</button>
              {!canStage && <span className="small muted">Some steps need values first: create them inline.</span>}
            </div>
          )}
        </div>
      )}
      {pre.notes.length > 0 && (
        <details className="cm-notes small">
          <summary>{pre.notes.length} model rule{pre.notes.length > 1 ? 's' : ''} involving other classes</summary>
          {pre.notes.map((r, i) => <div key={i} className="rule-line"><I.lock /> {r.text}</div>)}
        </details>
      )}
    </section>
  )
}
