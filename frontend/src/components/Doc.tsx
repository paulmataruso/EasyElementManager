// Model documentation everywhere: descriptions, constraints, rules and status for every MO class,
// attribute, struct member, enum value and action, as inline excerpts and hover cards.
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AttrDef, ClassDef, RuleDef, TypeDef } from '../api'
import { I } from '../icons'
import { useMom } from '../store'
import '../styles/doc.css'

/** First sentence (or first line) of a model description, for one-line contexts. */
export function summary(text?: string | null, max = 180): string {
  const t = (text || '').trim()
  if (!t) return ''
  const line = t.split('\n')[0].trim()
  const m = line.match(/^(.+?[.!?])(\s|$)/)
  const s = m && m[1].length >= 24 ? m[1] : line
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s
}

/** A model description rendered as paragraphs (the model uses blank lines and indented lists). */
export function DocText({ text, clamp }: { text?: string | null; clamp?: number }) {
  const [more, setMore] = useState(false)
  const t = (text || '').trim()
  if (!t) return <span className="doc-none">No description in the model.</span>
  const paras = t.split(/\n\s*\n/)
  const long = clamp !== undefined && (t.length > clamp || paras.length > 1)
  if (long && !more) {
    return <span className="doc-text">{summary(t, clamp)} <button type="button" className="linkish" onClick={(e) => { e.stopPropagation(); setMore(true) }}>more</button></span>
  }
  return (
    <span className="doc-text">
      {paras.map((p, i) => <span key={i} className="doc-p">{p}</span>)}
      {long && <button type="button" className="linkish" onClick={(e) => { e.stopPropagation(); setMore(false) }}>less</button>}
    </span>
  )
}

type Lifecycle = { deprecated?: boolean; preliminary?: boolean; obsolete?: boolean; statusInformation?: string }
/** Deprecated / preliminary / obsolete chips (with the model's status note). */
export function StatusChips({ x }: { x: Lifecycle }) {
  const tip = x.statusInformation || undefined
  return (
    <>
      {x.obsolete && <span className="doc-chip critical" title={tip}>obsolete</span>}
      {x.deprecated && <span className="doc-chip warning" title={tip}>deprecated</span>}
      {x.preliminary && <span className="doc-chip info" title={tip}>preliminary</span>}
    </>
  )
}

const rangeText = (t: TypeDef) => {
  const parts: string[] = []
  if (t.ranges?.length) parts.push(t.ranges.map(([a, b]) => (a === b ? `${a}` : `${a ?? '…'}..${b ?? '…'}`)).join(', '))
  if (t.length) parts.push(`length ${t.length[0] ?? 0}..${t.length[1] ?? '∞'}`)
  if (t.minLength !== undefined || t.maxLength !== undefined) parts.push(`${t.minLength ?? 0}..${t.maxLength ?? '∞'} items`)
  return parts.join(' · ')
}

/** Rules of a class that test a given attribute (or all rules). */
export function rulesFor(cls: ClassDef | undefined, attr?: string): RuleDef[] {
  const rs = cls?.rules || []
  return attr ? rs.filter((r) => r.attrs?.includes(attr)) : rs
}

function Rules({ rules }: { rules: RuleDef[] }) {
  if (!rules.length) return null
  return (
    <div className="doc-sec">
      <div className="doc-h"><I.lock /> Validation rules <span className="badge">{rules.length}</span></div>
      <ul className="doc-rules">{rules.map((r, i) => <li key={i}>{r.text}</li>)}</ul>
    </div>
  )
}

/** Everything the model says about one attribute (or struct member / action parameter). */
export function AttrDocCard({ a, cls, value, compact }: { a: AttrDef; cls?: ClassDef; value?: any; compact?: boolean }) {
  const mom = useMom()
  const t = a.type
  const inner = t.kind === 'sequence' && t.of ? t.of : t
  const e = inner.kind === 'enum' ? mom.enumDef(inner) : undefined
  const s = inner.kind === 'struct' ? mom.structDef(inner) : undefined
  const rules = rulesFor(cls, a.name)
  const cur = new Set((Array.isArray(value) ? value : [value]).filter((x) => typeof x === 'string'))
  const facts: [string, React.ReactNode, string?][] = []
  if (rangeText(t)) facts.push(['Range', <span className="mono">{rangeText(t)}</span>])
  if (inner !== t && rangeText(inner)) facts.push(['Item range', <span className="mono">{rangeText(inner)}</span>])
  if (t.unit || inner.unit) facts.push(['Unit', t.unit || inner.unit])
  if (t.default !== undefined) facts.push(['Default', <span className="mono">{String(t.default)}</span>])
  if (inner.pattern) facts.push(['Format', <>{inner.patternText && <span>{inner.patternText} </span>}<span className="mono doc-pattern">{inner.pattern}</span></>])
  if (inner.kind === 'moRef' && inner.ref) facts.push(['Refers to', <span className="mono">{inner.ref === 'ManagedObject' ? 'any MO (see description)' : inner.ref}</span>])
  if (inner.typeDescription) facts.push(['Type', <><span className="mono">{inner.derived}</span> · {summary(inner.typeDescription, 240)}</>])
  if (a.takesEffect) facts.push(['Takes effect', a.takesEffect])
  if (a.precondition) facts.push(['Precondition', a.precondition])
  if (a.dependencies) facts.push(['Dependencies', a.dependencies])
  if (a.sideEffects) facts.push(['Side effects', a.sideEffects])
  if (a.disturbances) facts.push(['Disturbances', a.disturbances, 'warn'])
  if (a.statusInformation) facts.push(['Status', a.statusInformation])
  if (a.specification) facts.push(['Specification', a.specification])

  return (
    <div className={`doc-card-body ${compact ? 'compact' : ''}`}>
      <div className="doc-title">
        <span className="mono">{a.name}</span>
        <span className="doc-type mono">{typeShort(t)}</span>
        {a.key && <span className="doc-chip">key</span>}
        {a.mandatory && <span className="doc-chip">mandatory</span>}
        {a.readOnly ? <span className="doc-chip">read-only</span> : a.restricted ? <span className="doc-chip" title="Can only be set when the MO is created">create-only</span> : null}
        <StatusChips x={a} />
      </div>
      <div className="doc-desc"><DocText text={a.description} clamp={compact ? 420 : undefined} /></div>
      {facts.length > 0 && (
        <dl className="doc-facts">
          {facts.map(([k, v, cls2]) => <React.Fragment key={k}><dt>{k}</dt><dd className={cls2 === 'warn' ? 'warn' : ''}>{v}</dd></React.Fragment>)}
        </dl>
      )}
      {e && (
        <div className="doc-sec">
          <div className="doc-h"><I.menu /> Values of <span className="mono">{e.name}</span></div>
          {e.description && !compact && <div className="doc-sub">{summary(e.description, 300)}</div>}
          <dl className="doc-enum">
            {e.members.map((m) => (
              <React.Fragment key={m.name}>
                <dt className={`mono ${cur.has(m.name) ? 'on' : ''}`}>{m.name}{cur.has(m.name) && <span className="doc-cur">current</span>}</dt>
                <dd>{m.description ? (compact ? summary(m.description, 200) : m.description) : <span className="doc-none">{m.specification ? `See ${m.specification}` : 'No description in the model.'}</span>} <StatusChips x={m} /></dd>
              </React.Fragment>
            ))}
          </dl>
        </div>
      )}
      {s && (
        <div className="doc-sec">
          <div className="doc-h"><I.layers /> Members of <span className="mono">{s.name}</span></div>
          <dl className="doc-enum">
            {s.members.map((m) => (
              <React.Fragment key={m.name}>
                <dt className="mono">{m.name}{m.mandatory && <span className="doc-cur">mandatory</span>}</dt>
                <dd><span className="doc-type mono">{typeShort(m.type)}</span> {compact ? summary(m.description, 200) : m.description}</dd>
              </React.Fragment>
            ))}
          </dl>
        </div>
      )}
      <Rules rules={rules} />
    </div>
  )
}

/** Everything the model says about an MO class. */
export function ClassDocCard({ cls, compact }: { cls: ClassDef; compact?: boolean }) {
  const mom = useMom()
  const kids = mom.childRels(cls.id)
  return (
    <div className={`doc-card-body ${compact ? 'compact' : ''}`}>
      <div className="doc-title">
        <span>{cls.name}</span>
        <span className="doc-type mono">{cls.mim}</span>
        {cls.systemCreated && <span className="doc-chip" title="Created by the node, not by operators">system-created</span>}
        <StatusChips x={cls} />
      </div>
      <div className="doc-desc"><DocText text={cls.description} clamp={compact ? 420 : undefined} /></div>
      <dl className="doc-facts">
        <dt>Attributes</dt><dd>{cls.attributes.length} ({cls.attributes.filter((a) => !a.readOnly).length} configurable)</dd>
        {cls.actions.length > 0 && <><dt>Actions</dt><dd className="mono">{cls.actions.map((a) => a.name).join(', ')}</dd></>}
        {kids.length > 0 && <><dt>Children</dt><dd className="mono">{kids.slice(0, 12).map((k) => k.name).join(', ')}{kids.length > 12 ? ` +${kids.length - 12}` : ''}</dd></>}
        {cls.specification && <><dt>Specification</dt><dd>{cls.specification}</dd></>}
        {cls.statusInformation && <><dt>Status</dt><dd>{cls.statusInformation}</dd></>}
      </dl>
      {!compact && <Rules rules={cls.rules || []} />}
      {compact && (cls.rules?.length || 0) > 0 && <div className="doc-sub"><I.lock /> {cls.rules!.length} validation rule{cls.rules!.length > 1 ? 's' : ''} (see the Model tab)</div>}
    </div>
  )
}

export function typeShort(t: TypeDef): string {
  if (t.kind === 'sequence') return `${t.of ? typeShort(t.of) : '?'}[]`
  if (t.kind === 'enum' || t.kind === 'struct') return t.ref || t.kind
  if (t.kind === 'moRef') return `ref ${t.ref || 'MO'}`
  if (t.derived) return t.derived.replace(/^.*_/, '')
  return t.base || t.kind
}

// ----------------------------------------------------------------------------- hover card
/** Wrap a name: hovering (or focusing) it shows the documentation card. */
export function DocHover({ doc, children, className, as = 'span', delay = 500 }: {
  doc: () => React.ReactNode; children: React.ReactNode; className?: string; as?: 'span' | 'div'; delay?: number
}) {
  const ref = useRef<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const timer = useRef<number>()
  const id = useId()
  const quiet = useRef(false)   // a click on the name (which usually expands the full doc) dismisses the card until the pointer leaves
  const show = (d = delay) => { if (quiet.current) return; window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setOpen(true), d) }
  const hide = (d = 140) => { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setOpen(false), d) }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => {
    if (!open) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    const sc = (e: Event) => { if (!(e.target as HTMLElement)?.closest?.('.doc-pop')) setOpen(false) }
    window.addEventListener('keydown', k); window.addEventListener('scroll', sc, true)
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('scroll', sc, true) }
  }, [open])
  const Tag = as as any
  return (
    <>
      <Tag ref={ref} className={`doc-anchor ${className || ''}`} aria-describedby={open ? id : undefined}
        onMouseEnter={() => show()} onMouseLeave={() => { quiet.current = false; hide() }}
        onMouseDown={() => { quiet.current = true; window.clearTimeout(timer.current); setOpen(false) }}
        onFocus={(e: React.FocusEvent<HTMLElement>) => { if (e.currentTarget.matches(':focus-visible') || (e.target as HTMLElement).matches(':focus-visible')) show(0) }} onBlur={() => hide(0)}>
        {children}
      </Tag>
      {open && ref.current && <Pop id={id} anchor={ref.current} onEnter={() => show(0)} onLeave={() => hide()}>{doc()}</Pop>}
    </>
  )
}

function Pop({ id, anchor, children, onEnter, onLeave }: { id: string; anchor: HTMLElement; children: React.ReactNode; onEnter: () => void; onLeave: () => void }) {
  const el = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect(), c = el.current!.getBoundingClientRect()
    const vw = window.innerWidth, vh = window.innerHeight, gap = 6
    let top = r.bottom + gap
    if (top + c.height > vh - 8 && r.top - gap - c.height > 8) top = r.top - gap - c.height
    top = Math.max(8, Math.min(top, vh - c.height - 8))
    const left = Math.max(8, Math.min(r.left, vw - c.width - 8))
    setPos({ left, top })
  }, [anchor])
  // portalled to <body>: glass panels (backdrop-filter) would otherwise clip a fixed card
  return createPortal(
    <div ref={el} id={id} role="tooltip" className="doc-pop" onMouseEnter={onEnter} onMouseLeave={onLeave}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999 }}>
      {children}
    </div>,
    document.body,
  )
}

/** Hover card for an attribute name. */
export function AttrName({ a, cls, value, children, className }: { a: AttrDef; cls?: ClassDef; value?: any; children?: React.ReactNode; className?: string }) {
  return <DocHover className={className} doc={() => <AttrDocCard a={a} cls={cls} value={value} compact />}>{children ?? <span className="mono">{a.name}</span>}</DocHover>
}

/** Hover card for an MO class name (by qualified id or simple name). */
export function ClassName({ q, children, className }: { q: string; children?: React.ReactNode; className?: string }) {
  const mom = useMom()
  const c = mom.cls(q)
  if (!c) return <>{children ?? q}</>
  return <DocHover className={className} doc={() => <ClassDocCard cls={c} compact />}>{children ?? c.name}</DocHover>
}
