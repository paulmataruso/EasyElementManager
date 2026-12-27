import React, { useContext, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, q, TypeDef } from '../api'
import { I } from '../icons'
import { shortDn, useMom } from '../store'
import { MoPicker, RefContext } from './MoPicker'
import { AttrName, summary } from './Doc'
import { isPowerUnit, PowerSlider } from './Power'

// =================================================================== viewing
export function ValueView({ value, type, compact }: { value: any; type?: TypeDef; compact?: boolean }) {
  return <span className="val"><V value={value} type={type} compact={compact} depth={0} /></span>
}

type Member = { name: string; type: TypeDef; description?: string }

/** Struct members in model order (then any extra keys the value has), with their types and descriptions. */
function membersOf(mom: ReturnType<typeof useMom>, t: TypeDef | undefined, keys: string[]): Member[] {
  const sd = t?.kind === 'struct' ? mom.structDef(t) : undefined
  const known: Member[] = sd ? (sd.members as any[]).filter((m) => keys.includes(m.name)) : []
  const seen = new Set(known.map((m) => m.name))
  return [...known, ...keys.filter((k) => !seen.has(k)).map((k) => ({ name: k, type: undefined as any }))]
}

/** A field that holds several items, as a small table: a struct (member | value), a sequence of structs (one row per
 *  item, one column per member) or a sequence of plain values (# | value). */
function MiniTable({ value, type, depth }: { value: any; type?: TypeDef; depth: number }) {
  const mom = useMom()
  const [open, setOpen] = useState(false)
  if (!Array.isArray(value)) {
    const ms = membersOf(mom, type, Object.keys(value))
    return (
      <span className="mini-wrap"><table className="mini-t mini-kv"><tbody>
        {ms.map((m) => (
          <tr key={m.name}>
            <th scope="row" title={m.description ? summary(m.description, 300) : undefined}>{m.name}</th>
            <td><V value={value[m.name]} type={m.type} depth={depth + 1} /></td>
          </tr>
        ))}
      </tbody></table></span>
    )
  }
  const inner = type?.kind === 'sequence' ? type.of : type
  const limit = 25
  const shown = open ? value : value.slice(0, limit)
  const more = value.length > shown.length && <a onClick={() => setOpen(true)}>show all {value.length}</a>
  if (value.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
    const keys: string[] = []
    value.forEach((x) => Object.keys(x).forEach((k) => { if (!keys.includes(k)) keys.push(k) }))
    const ms = membersOf(mom, inner, keys)
    return (
      <span className="mini-wrap"><table className="mini-t">
        <thead><tr><th className="num">#</th>{ms.map((m) => <th key={m.name} title={m.description ? summary(m.description, 300) : undefined}>{m.name}</th>)}</tr></thead>
        <tbody>{shown.map((x, i) => (
          <tr key={i}><td className="num faint">{i + 1}</td>{ms.map((m) => <td key={m.name}><V value={x[m.name]} type={m.type} depth={depth + 1} /></td>)}</tr>
        ))}</tbody>
      </table>{more}</span>
    )
  }
  return (
    <span className="mini-wrap"><table className="mini-t">
      <tbody>{shown.map((x, i) => (
        <tr key={i}><td className="num faint">{i + 1}</td><td><V value={x} type={inner} depth={depth + 1} /></td></tr>
      ))}</tbody>
    </table>{more}</span>
  )
}

function V({ value, type, compact, depth }: { value: any; type?: TypeDef; compact?: boolean; depth: number }) {
  const nav = useNavigate()
  const [open, setOpen] = useState(false)
  const kind = type?.kind
  if (value === null || value === undefined) return <span className="null">unset</span>
  if (kind === 'password') return <span className="faint">••••••••</span>
  // full views (an MO's attributes): every field with several items is a small table; compact views keep one line
  if (!compact && typeof value === 'object' && (Array.isArray(value) ? value.length > 1 || (value.length === 1 && value[0] && typeof value[0] === 'object') : Object.keys(value).length > 0)) {
    return <MiniTable value={value} type={type} depth={depth} />
  }
  if (Array.isArray(value)) {
    if (!value.length) return <span className="null">empty</span>
    const inner = type?.kind === 'sequence' ? type.of : type
    const limit = compact ? 3 : 12
    const shown = open ? value : value.slice(0, limit)
    const scalar = value.every((x) => typeof x !== 'object' || x === null)
    if (scalar && !(inner?.kind === 'moRef') && value.length > 1 && value.every((x) => typeof x === 'number' || typeof x === 'boolean')) {
      return (
        <span>
          [{shown.map((x) => String(x)).join(', ')}{value.length > shown.length && <>, … <a onClick={() => setOpen(true)}>+{value.length - shown.length}</a></>}]
        </span>
      )
    }
    return (
      <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {shown.map((x, i) => (
          <span key={i} className="row nowrap" style={{ alignItems: 'flex-start', gap: 6 }}>
            <span className="faint">{i + 1}.</span>
            <V value={x} type={inner} compact={compact} depth={depth + 1} />
          </span>
        ))}
        {value.length > shown.length && <a onClick={() => setOpen(true)}>show all {value.length}</a>}
      </span>
    )
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    if (compact && depth === 0 && entries.length > 4) {
      return <span>{'{'}{entries.slice(0, 3).map(([k, v]) => `${k}=${typeof v === 'object' ? '…' : v}`).join(', ')}, …{'}'}</span>
    }
    return (
      <span className="struct-v">
        {entries.map(([k, v]) => (
          <React.Fragment key={k}>
            <span>{k}</span>
            <span><V value={v} compact={compact} depth={depth + 1} /></span>
          </React.Fragment>
        ))}
      </span>
    )
  }
  if (typeof value === 'boolean') return <span className={value ? 'bool-true' : 'bool-false'}>{String(value)}</span>
  if (typeof value === 'number') return <span className="numv">{value}{type?.unit ? <span className="faint"> {type.unit}</span> : null}</span>
  const s = String(value)
  if (kind === 'moRef' || /^ManagedElement=1(,|$)/.test(s)) {
    return <span className="ref" title={s} onClick={(e) => { e.stopPropagation(); nav(`/config?dn=${encodeURIComponent(s)}`) }}>{shortDn(s) || s}</span>
  }
  if (kind === 'enum') return <span className="enum">{s}</span>
  const iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s)
  if (iso) {
    const off = !iso[4] || iso[4] === 'Z' || /^\+00:?00$/.test(iso[4]) ? (iso[4] ? ' UTC' : '') : ` ${iso[4]}`
    return <span className="str nowrap" title={s}>{iso[1]} {iso[2]}<span className="faint">{off}</span></span>
  }
  if (s === '') return <span className="null">""</span>
  return <span className="str">{s}</span>
}

// =================================================================== helpers
export function typeLabel(t?: TypeDef): string {
  if (!t) return ''
  switch (t.kind) {
    case 'sequence': return `${typeLabel(t.of)}[]`
    case 'enum': return t.ref || 'enum'
    case 'struct': return t.ref || 'struct'
    case 'moRef': return `ref ${t.ref || ''}`
    case 'int': return `${t.base || 'int'}${t.ranges ? ' ' + t.ranges.map(([a, b]) => `${a ?? ''}..${b ?? ''}`).join(',') : ''}`
    default: return t.kind
  }
}

export function defaultFor(t: TypeDef | undefined, mom: ReturnType<typeof useMom>): any {
  if (!t) return ''
  if (t.default !== undefined && t.default !== null) {
    if (t.kind === 'int' || t.kind === 'float') return Number(t.default)
    if (t.kind === 'boolean') return t.default === 'true'
    return t.default
  }
  switch (t.kind) {
    case 'int': return t.ranges?.[0]?.[0] ?? 0
    case 'float': return 0
    case 'boolean': return false
    case 'enum': return mom.enumDef(t)?.members?.[0]?.name ?? ''
    case 'sequence': return []
    case 'struct': {
      const sd = mom.structDef(t)
      const o: Record<string, any> = {}
      for (const m of sd?.members || []) o[m.name] = m.type.kind === 'sequence' ? [] : m.mandatory ? defaultFor(m.type, mom) : null
      return o
    }
    case 'password': return { password: '', cleartext: true }
    case 'empty': return true
    default: return ''
  }
}

export function validate(t: TypeDef | undefined, v: any, nillable = true): string | null {
  if (!t) return null
  if (v === null || v === undefined) return nillable ? null : 'value required'
  switch (t.kind) {
    case 'int': {
      if (typeof v !== 'number' || !Number.isInteger(v)) return 'integer expected'
      // a non-numeric bound (the model's '*') is an open bound
      if (t.ranges && t.ranges.length && !t.ranges.some(([a, b]) => (typeof a !== 'number' || v >= a) && (typeof b !== 'number' || v <= b)))
        return `out of range ${t.ranges.map(([a, b]) => `${a}..${b}`).join(', ')}`
      return null
    }
    case 'float':
      return typeof v === 'number' && isFinite(v) ? null : 'number expected'
    case 'string': {
      if (typeof v !== 'string') return 'text expected'
      if (t.length) {
        const [a, b] = t.length
        if (a !== null && v.length < a) return `min length ${a}`
        if (b !== null && v.length > b) return `max length ${b}`
      }
      const re = t.pattern ? patternRe(t.pattern) : null
      if (re && v !== '' && !re.test(v)) return `not in the expected format: ${patternHint(t.pattern!).text}`
      return null
    }
    case 'sequence': {
      if (!Array.isArray(v)) return 'list expected'
      if (t.minLength !== undefined && v.length < t.minLength) return `at least ${t.minLength} items`
      if (t.maxLength !== undefined && v.length > t.maxLength) return `at most ${t.maxLength} items`
      for (const x of v) {
        const e = validate(t.of, x, false)
        if (e) return `item: ${e}`
      }
      return null
    }
    default:
      return null
  }
}

// =================================================================== editing
type EdProps = { type: TypeDef; value: any; onChange: (v: any) => void; nillable?: boolean; autoFocus?: boolean }

export function ValueEditor(p: EdProps) {
  const t = p.type
  switch (t.kind) {
    case 'enum': return <EnumEd {...p} />
    case 'boolean': return <BoolEd {...p} />
    case 'int':
    case 'float': return <NumEd {...p} />
    case 'moRef': return <RefEd {...p} />
    case 'struct': return <StructEd {...p} />
    case 'sequence': return <SeqEd {...p} />
    case 'password': return <PwEd {...p} />
    case 'empty':
      return (
        <label className="row"><input type="checkbox" checked={!!p.value} onChange={(e) => p.onChange(e.target.checked)} /> present</label>
      )
    default: return <StrEd {...p} />
  }
}

function UnsetToggle({ value, onChange, def }: { value: any; onChange: (v: any) => void; def: () => any }) {
  const unset = value === null || value === undefined
  return (
    <label className="row nowrap small muted" style={{ gap: 4 }} title="Unset the attribute (no value)">
      <input type="checkbox" checked={unset} onChange={(e) => onChange(e.target.checked ? null : def())} /> unset
    </label>
  )
}

function EnumEd({ type, value, onChange, nillable, autoFocus }: EdProps) {
  const mom = useMom()
  const e = mom.enumDef(type)
  const members = e?.members || []
  const cur = members.find((m) => m.name === value)
  return (
    <div className="stack" style={{ gap: 4 }}>
      <select value={value ?? ''} autoFocus={autoFocus} onChange={(ev) => onChange(ev.target.value === '' ? null : ev.target.value)} style={{ minWidth: 200 }}>
        {(nillable || value === null || value === undefined) && <option value="">(unset)</option>}
        {members.map((m) => (
          <option key={m.name} value={m.name} title={m.description || undefined}>{m.name}{m.deprecated ? ' (deprecated)' : ''}</option>
        ))}
        {value && !cur && <option value={value}>{value}</option>}
      </select>
      {cur && <span className="hint small faint" style={{ maxWidth: 520 }}><b className="mono" style={{ fontWeight: 500 }}>{cur.name}</b>: {cur.description ? summary(cur.description, 300) : 'no description in the model'}</span>}
    </div>
  )
}

function BoolEd({ value, onChange, nillable, autoFocus }: EdProps) {
  return (
    <select value={value === null || value === undefined ? '' : String(value)} autoFocus={autoFocus}
      onChange={(e) => onChange(e.target.value === '' ? null : e.target.value === 'true')}>
      {(nillable || value === null || value === undefined) && <option value="">(unset)</option>}
      <option value="true">true</option>
      <option value="false">false</option>
    </select>
  )
}

function NumEd({ type, value, onChange, nillable, autoFocus }: EdProps) {
  const [txt, setTxt] = useState(value === null || value === undefined ? '' : String(value))
  useEffect(() => {
    setTxt(value === null || value === undefined ? '' : String(value))
  }, [value])
  const err = validate(type, value, true)
  const range = type.ranges?.map(([a, b]) => `${a ?? '−∞'} … ${b ?? '∞'}`).join(', ')
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="row nowrap">
        <input className={`mono ${err ? 'invalid' : ''}`} style={{ width: 180 }} value={txt} autoFocus={autoFocus} inputMode="numeric"
          onChange={(e) => {
            setTxt(e.target.value)
            const s = e.target.value.trim()
            if (s === '') onChange(nillable ? null : 0)
            else if (!isNaN(Number(s))) onChange(type.kind === 'int' ? Math.trunc(Number(s)) === Number(s) ? Number(s) : Number(s) : Number(s))
          }} />
        {type.unit && <span className="muted small">{type.unit}</span>}
      </div>
      {(err || range) && <span className={err ? 'err small' : 'hint small faint'} style={{ color: err ? '#ff8b8b' : undefined }}>{err || `range ${range}`}</span>}
      {type.kind === 'int' && isPowerUnit(type.unit) && (
        <PowerSlider value={typeof value === 'number' ? value : null} unit={type.unit} min={type.ranges?.[0]?.[0] ?? null} onChange={onChange} />
      )}
    </div>
  )
}

/** The model's pattern as a JS RegExp matching the whole value; null when it uses XML-Schema-only syntax we can't
 *  reproduce exactly (then the node checks it). */
const reCache = new Map<string, RegExp | null>()
export function patternRe(p: string): RegExp | null {
  if (reCache.has(p)) return reCache.get(p)!
  let r: RegExp | null = null
  // skipped: XML-Schema escapes (\i \c \p{..}), class subtraction and POSIX classes ([:cntrl:]); JS reads those differently
  if (!/\\[ic]|\\p\{|-\[|\[:[a-z]+:\]/.test(p)) { try { r = new RegExp(`^(?:${p})$`) } catch { r = null } }
  reCache.set(p, r)
  return r
}

/** A readable hint for a model string pattern: the long address regexes become "IPv4 address, e.g. ..." */
export function patternHint(p: string): { text: string; title?: string } {
  const v4 = p.includes('25[0-5]'), v6 = /\[0-9a-fA-F\]\{1,4\}|\[0-9A-Fa-f\]\{1,4\}/.test(p), pre = v4 && /\\\/|\//.test(p)
  if (v4 && v6) return { text: 'IPv4 or IPv6 address', title: p }
  if (pre) return { text: 'IPv4 address with prefix length, e.g. 192.0.2.10/24', title: p }
  if (v4) return { text: 'IPv4 address, e.g. 192.0.2.1', title: p }
  if (v6) return { text: 'IPv6 address', title: p }
  if (p.length > 48) return { text: 'Format checked against the model (hover to see the pattern)', title: p }
  return { text: `pattern: ${p}` }
}

function StrEd({ type, value, onChange, autoFocus }: EdProps) {
  const err = validate(type, value, true)
  const long = typeof value === 'string' && value.length > 60
  return (
    <div className="stack" style={{ gap: 4 }}>
      {long ? (
        <textarea className="mono" rows={3} value={value ?? ''} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} style={{ width: '100%', minWidth: 320 }} />
      ) : (
        <input className={`mono ${err ? 'invalid' : ''}`} value={value ?? ''} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} style={{ width: '100%', minWidth: 240 }} />
      )}
      {err ? <span className="hint small faint" style={{ color: '#ff8b8b' }}>{err}</span>
        : type.pattern ? (() => { const h = patternHint(type.pattern); return <span className="hint small faint" title={h.title}>{h.text}</span> })() : null}
    </div>
  )
}

function PwEd({ value, onChange }: EdProps) {
  const pw = value && typeof value === 'object' ? value.password : value || ''
  return (
    <input type="password" autoComplete="new-password" className="mono" placeholder="new password (cleartext)" value={pw && !String(pw).startsWith('1:') ? pw : ''}
      onChange={(e) => onChange({ password: e.target.value, cleartext: true })} style={{ minWidth: 240 }} />
  )
}

const instCache: Record<string, Promise<string[]>> = {}
function useInstances(ref?: string) {
  const [list, setList] = useState<string[]>([])
  useEffect(() => {
    if (!ref || ref === 'ManagedObject') return
    instCache[ref] = instCache[ref] || api.get<string[]>(`/api/instances?${q({ cls: ref })}`).catch(() => [])
    instCache[ref].then(setList)
  }, [ref])
  return list
}

/** Where a reference is being edited (owner MO, attribute, its model description): lets the picker work out the target classes. */
export const RefCtx = React.createContext<RefContext | null>(null)

/** Where reference choices come from. Default: the connected node. The site generator supplies the MOs of the new
 *  node it writes instead (and the picker of the connected node's MOs is hidden). */
export const InstancesCtx = React.createContext<((ref?: string) => string[]) | null>(null)

function RefEd({ type, value, onChange, autoFocus, nillable }: EdProps) {
  const src = useContext(InstancesCtx)
  const live = useInstances(src ? undefined : type.ref)
  const list = src ? src(type.ref) : live
  const ctx = useContext(RefCtx)
  const [picking, setPicking] = useState(false)
  const id = useMemo(() => `dl-${Math.random().toString(36).slice(2)}`, [])
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="row nowrap" style={{ gap: 6 }}>
        <input className="mono" list={id} value={value ?? ''} autoFocus={autoFocus} placeholder={`ManagedElement=1,… (${type.ref || 'MO'})`}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)} style={{ width: '100%', minWidth: 300 }} />
        {!src && <button type="button" className="btn sm" onClick={() => setPicking(true)} title="Choose the MO visually"><I.layers /> Pick…</button>}
      </div>
      <datalist id={id}>{list.map((d) => <option key={d} value={d} />)}</datalist>
      {list.length > 0 && <span className="hint small faint">{list.length} {type.ref} instance(s) {src ? 'on the new node' : 'available'}</span>}
      {src && list.length === 0 && <span className="hint small faint">The new node has no {type.ref === 'ManagedObject' ? 'MO' : type.ref} to point at yet: add one, or type the path.</span>}
      {picking && <MoPicker refCls={type.ref} value={value ?? null} ctx={ctx} nillable={nillable} onPick={(dn) => onChange(dn)} onClose={() => setPicking(false)} />}
    </div>
  )
}

function StructEd({ type, value, onChange }: EdProps) {
  const mom = useMom()
  const ctx = useContext(RefCtx)
  const sd = mom.structDef(type)
  const v: Record<string, any> = value && typeof value === 'object' ? value : {}
  if (!sd) return <JsonEd value={value} onChange={onChange} />
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '8px 12px', alignItems: 'start', padding: 10, border: '1px solid var(--hairline)', borderRadius: 6, background: 'var(--surface-1)' }}>
      {sd.members.map((m) => (
        <React.Fragment key={m.name}>
          <div style={{ paddingTop: 6, maxWidth: 320 }}>
            <AttrName a={m as any}><span className="attr-name">{m.name}</span></AttrName>{m.mandatory && <span className="flags"><span className="flag m">M</span></span>}
            {m.description && <div className="attr-desc">{summary(m.description, 160)}</div>}
          </div>
          <div className="row" style={{ alignItems: 'flex-start' }}>
            <RefCtx.Provider value={ctx ? { ...ctx, desc: m.description || ctx.desc } : null}>
              <ValueEditor type={m.type} value={v[m.name] ?? null} nillable={!m.mandatory}
                onChange={(nv) => onChange({ ...v, [m.name]: nv })} />
            </RefCtx.Provider>
            {!m.mandatory && m.type.kind !== 'sequence' && m.type.kind !== 'enum' && m.type.kind !== 'boolean' && (
              <UnsetToggle value={v[m.name]} onChange={(nv) => onChange({ ...v, [m.name]: nv })} def={() => defaultFor(m.type, mom)} />
            )}
          </div>
        </React.Fragment>
      ))}
    </div>
  )
}

function SeqEd({ type, value, onChange }: EdProps) {
  const mom = useMom()
  const items: any[] = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]
  const inner = type.of || { kind: 'string' }
  const simple = ['int', 'float', 'string', 'boolean', 'enum', 'moRef'].includes(inner.kind)
  const [asText, setAsText] = useState(false)
  const [txt, setTxt] = useState('')
  const err = validate(type, items, true)
  const toText = () => items.map((x) => String(x)).join('\n')
  const parseText = (s: string) =>
    s.split(/[\n,]+/).map((x) => x.trim()).filter((x) => x !== '').map((x) =>
      inner.kind === 'int' || inner.kind === 'float' ? Number(x) : inner.kind === 'boolean' ? x === 'true' : x)
  return (
    <div className="stack" style={{ gap: 6, width: '100%' }}>
      <div className="row small muted">
        <span>{items.length} item(s){type.maxLength !== undefined ? ` · max ${type.maxLength}` : ''}{type.minLength ? ` · min ${type.minLength}` : ''}</span>
        {simple && (
          <button className="btn ghost sm" onClick={() => { if (!asText) setTxt(toText()); else onChange(parseText(txt)); setAsText(!asText) }}>
            {asText ? 'Edit as list' : 'Edit as text'}
          </button>
        )}
      </div>
      {asText ? (
        <textarea className="mono" rows={Math.min(14, Math.max(3, items.length + 1))} value={txt}
          onChange={(e) => { setTxt(e.target.value); onChange(parseText(e.target.value)) }} placeholder="one value per line" />
      ) : (
        <>
          {items.map((it, i) => (
            <div key={i} className="row nowrap" style={{ alignItems: 'flex-start' }}>
              <span className="faint small" style={{ width: 22, paddingTop: 7, textAlign: 'right' }}>{i + 1}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <ValueEditor type={inner} value={it} nillable={false} onChange={(nv) => onChange(items.map((x, j) => (j === i ? nv : x)))} />
              </div>
              <button className="btn ghost sm icon" title="Move up" disabled={i === 0} onClick={() => { const n = [...items]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; onChange(n) }}>↑</button>
              <button className="btn ghost sm icon" title="Remove item" aria-label="Remove item" onClick={() => onChange(items.filter((_, j) => j !== i))}><I.trash /></button>
            </div>
          ))}
          <div>
            <button className="btn sm" disabled={type.maxLength !== undefined && items.length >= type.maxLength}
              onClick={() => onChange([...items, defaultFor(inner, mom)])}><I.plus /> Add item</button>
          </div>
        </>
      )}
      {err && <span className="small" style={{ color: '#ff8b8b' }}>{err}</span>}
    </div>
  )
}

function JsonEd({ value, onChange }: { value: any; onChange: (v: any) => void }) {
  const [txt, setTxt] = useState(JSON.stringify(value, null, 2))
  const [err, setErr] = useState<string | null>(null)
  return (
    <div className="stack" style={{ gap: 4 }}>
      <textarea className="mono" rows={6} value={txt} onChange={(e) => {
        setTxt(e.target.value)
        try { onChange(JSON.parse(e.target.value)); setErr(null) } catch (x: any) { setErr(x.message) }
      }} />
      {err && <span className="small" style={{ color: '#ff8b8b' }}>{err}</span>}
    </div>
  )
}
