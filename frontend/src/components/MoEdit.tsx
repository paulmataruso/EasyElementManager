// Small building blocks for the focused config pages (SyncE, OSPF): edit one MO attribute inline,
// add/delete child MOs, or jump to the full MO browser. Every change stages into the changeset
// drawer (never auto-applied) — the same model the Configuration page uses.
import React, { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { I } from '../icons'
import { useChangeset, useMom } from '../store'
import { CreateMoDialog, openBounds } from './CreateMo'
import { validate, ValueEditor, ValueView } from './Value'

/** One attribute of one MO, typed/validated by the node's model, staged on change. Read-only attrs show their value. */
export function AttrEdit({ dn, cls, attr, value, label, hint, wide }: {
  dn: string; cls: string; attr: string; value: any; label?: React.ReactNode; hint?: React.ReactNode; wide?: boolean
}) {
  const mom = useMom()
  const cs = useChangeset()
  const def = useMemo(() => mom.cls(cls)?.attributes.find((a) => a.name === attr), [mom, cls, attr])
  const pend = cs.pending(dn)
  const isStaged = !!pend && attr in pend
  const [draft, setDraft] = useState<any>(isStaged ? pend![attr] : value)
  useEffect(() => { if (!isStaged) setDraft(value) }, [value, isStaged])
  if (!def) return null

  const t = openBounds(def.type)
  const nillable = def.isNillable !== false && !def.mandatory
  const err = def.readOnly ? null : validate(t, draft, nillable)
  const onChange = (v: any) => { setDraft(v); if (!validate(t, v, nillable)) cs.setAttr(dn, attr, v) }

  return (
    <div className={`field ${wide ? 'field-wide' : ''}`}>
      <label>{label || attr}{def.readOnly && <span className="flag d" style={{ marginLeft: 6 }}>read-only</span>}</label>
      {def.readOnly
        ? <div className="val" style={{ padding: '5px 0' }}><ValueView value={value} type={def.type} /></div>
        : <ValueEditor type={t} value={draft} nillable={nillable} onChange={onChange} />}
      {err ? <span className="err">{err}</span>
        : isStaged ? <span className="hint" style={{ color: 'var(--warning)' }}>staged · <a className="linkish" onClick={() => { cs.removeAttr(dn, attr); setDraft(value) }}>revert</a></span>
        : hint ? <span className="hint">{hint}</span> : null}
    </div>
  )
}

/** Open the full MO browser focused on this DN (every attribute, children, model). */
export function EditInBrowser({ dn, label }: { dn: string; label?: string }) {
  return <Link className="btn ghost sm" to={`/config?dn=${encodeURIComponent(dn)}`} title="Open in the MO browser for every attribute"><I.external /> {label || 'MO browser'}</Link>
}

/** Stage a delete of this MO (toggles — click again to undo before committing). */
export function DeleteBtn({ dn, label }: { dn: string; label?: string }) {
  const cs = useChangeset()
  const idx = cs.changes.findIndex((c) => c.op === 'delete' && c.dn === dn)
  const staged = idx >= 0
  return (
    <button className="btn ghost sm" title={staged ? 'Undo staged delete' : 'Delete (staged, commit in the drawer)'}
      style={staged ? { color: 'var(--warning)' } : undefined}
      onClick={() => { if (staged) cs.remove(idx); else { cs.add({ op: 'delete', dn }); cs.setOpen(true) } }}>
      {staged ? <><I.undo /> undo delete</> : <><I.trash /> {label || 'Delete'}</>}
    </button>
  )
}

/** Create a child MO of a class under a parent, via the shared create dialog (stages the create). */
export function AddBtn({ parentDn, cls, label, onAdded, small }: {
  parentDn: string; cls: string; label: string; onAdded?: () => void; small?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button className={`btn ${small ? 'ghost sm' : 'sm'}`} onClick={() => setOpen(true)}><I.plus /> {label}</button>
      {open && <CreateMoDialog parentDn={parentDn} initial={cls} lockClass onClose={() => setOpen(false)} onStaged={() => { setOpen(false); onAdded?.() }} />}
    </>
  )
}
