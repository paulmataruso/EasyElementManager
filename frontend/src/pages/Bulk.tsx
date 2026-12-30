import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ActionDef, api, ClassDef, q, TypeDef } from '../api'
import { fillUri, isUriParam, UriPickButton } from '../components/Mo'
import { Card, Empty, ErrorBox, Spinner, StatusChip, Tabs, fmtTime, useConfirm } from '../components/ui'
import { defaultFor, RefCtx, typeLabel, validate, ValueEditor, ValueView } from '../components/Value'
import { I } from '../icons'
import { AttrDocCard } from '../components/Doc'
import { errText, shortDn, useChangeset, useMom, useToast } from '../store'
import '../styles/coverage.css'

// Bulk edit: moshell set / lset / del / acc parity over many MOs.
// Sets and deletes go into the changeset (one atomic edit-config from the drawer);
// actions run one MO at a time and are journaled by the backend.

const BATCH = 500
const FETCH_LIMIT = 5000
const OPS: [string, string][] = [
  ['=', 'equals'], ['!=', 'not equal'], ['~', 'matches regex'], ['!~', 'no regex match'],
  ['<', '<'], ['<=', '≤'], ['>', '>'], ['>=', '≥'], ['set', 'has a value'], ['unset', 'is unset'],
]

type MatchRow = { dn: string; q: string | null; value?: any; fvalue?: any }
type Match = { total: number; truncated: boolean; classes: Record<string, number>; rows: MatchRow[] }
type Tab = 'set' | 'delete' | 'action'
type RunRow = { dn: string; status: 'queued' | 'running' | 'ok' | 'error' | 'skipped'; journal?: number; result?: any; error?: string }

const same = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const unsetLike = (v: any) => v === null || v === undefined || (Array.isArray(v) && v.length === 0)
const clone = (v: any) => (v === undefined ? null : JSON.parse(JSON.stringify(v)))
const validRegex = (s: string) => {
  try { new RegExp(s); return true } catch { return false }
}

/** The model writes an open bound as '*' (e.g. UserManagement.loginFailureDelay 1..*): validate() would
 *  compare numbers with '*' and reject every value, so treat non-numeric range bounds as unbounded. */
function openBounds(t: TypeDef): TypeDef {
  const fix = (x: TypeDef): TypeDef => ({
    ...x,
    ranges: x.ranges?.map(([a, b]) => [typeof a === 'number' ? a : null, typeof b === 'number' ? b : null] as [number | null, number | null]),
    of: x.of ? fix(x.of) : x.of,
  })
  return t.ranges?.some((r) => r.some((v) => v !== null && typeof v !== 'number')) || t.of?.ranges ? fix(t) : t
}

export default function Bulk() {
  const mom = useMom()
  const [sp, setSp] = useSearchParams()
  const p = (k: string, d = '') => sp.get(k) ?? d
  const upd = (patch: Record<string, string | null>) => {
    const n = new URLSearchParams(sp)
    for (const [k, v] of Object.entries(patch)) (v === null || v === '' ? n.delete(k) : n.set(k, v))
    setSp(n, { replace: true })
  }
  const clsParam = p('cls')
  const clsQ = clsParam ? mom.cls(clsParam)?.id || clsParam : ''
  const dnRx = p('dn')
  const fattr = p('fattr')
  const fop = p('fop', '=')
  const fval = p('fval')
  const tab = (p('tab', 'set') as Tab)
  const attrName = p('attr')

  // instance counts per class (one cheap call over the index)
  const [counts, setCounts] = useState<Record<string, number> | null>(null)
  useEffect(() => {
    api.get<Match>(`/api/coverage/match?${q({ dn: '.', limit: 1 })}`).then((r) => setCounts(r.classes || {})).catch(() => setCounts(null))
  }, [])

  // ---- matching MOs (from the index)
  const [live, setLive] = useState<{ ts: number; vals: Record<string, { value?: any; fvalue?: any }> } | null>(null)
  const [liveBusy, setLiveBusy] = useState(false)
  const [liveErr, setLiveErr] = useState<string | null>(null)
  const [match, setMatch] = useState<Match | null>(null)
  const [mErr, setMErr] = useState<string | null>(null)
  const [mLoading, setMLoading] = useState(false)
  const [tick, setTick] = useState(0)
  const seq = useRef(0)
  const dnOk = !dnRx || validRegex(dnRx)
  const needsVal = fattr && !['set', 'unset'].includes(fop)
  useEffect(() => {
    setLive(null)
    if ((!clsQ && !dnRx) || !dnOk) { setMatch(null); setMErr(dnOk ? null : 'DN pattern is not a valid regular expression'); return }
    const my = ++seq.current
    const t = setTimeout(async () => {
      setMLoading(true)
      try {
        const r = await api.get<Match>(`/api/coverage/match?${q({
          cls: clsQ || undefined, dn: dnRx || undefined,
          fattr: fattr || undefined, fop: fattr ? fop : undefined, fval: needsVal ? fval : undefined,
          attr: attrName || undefined, limit: FETCH_LIMIT,
        })}`)
        if (my === seq.current) { setMatch(r); setMErr(null) }
      } catch (e) {
        if (my === seq.current) { setMatch(null); setMErr(errText(e)) }
      } finally {
        if (my === seq.current) setMLoading(false)
      }
    }, 350)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clsQ, dnRx, fattr, fop, fval, attrName, tick])

  // the class the operation acts on: the chosen class, or the single class of all matches
  const matchClasses = Object.keys(match?.classes || {}).filter((k) => k && k !== 'null' && k !== 'None')
  const opQ = clsQ || (matchClasses.length === 1 ? matchClasses[0] : '')
  const opCls = mom.cls(opQ)
  const rows = match?.rows || []
  const nBatches = Math.max(1, Math.ceil(rows.length / BATCH))
  const [batch, setBatch] = useState(0)
  useEffect(() => setBatch(0), [match])
  const batchRows = rows.slice(batch * BATCH, (batch + 1) * BATCH)

  // ---- live re-read of the shown values (single class only)
  const reReadLive = async () => {
    if (!opQ) return
    setLiveBusy(true)
    setLiveErr(null)
    try {
      const attrs = [attrName, fattr].filter(Boolean)
      const r = await api.get<{ dn: string; attributes: Record<string, any> }[]>(`/api/table?${q({ cls: opQ, attrs: attrs.join(','), live: true })}`)
      const vals: Record<string, { value?: any; fvalue?: any }> = {}
      for (const x of r) vals[x.dn] = { value: attrName ? x.attributes[attrName] : undefined, fvalue: fattr ? x.attributes[fattr] : undefined }
      setLive({ ts: Date.now() / 1000, vals })
    } catch (e) {
      setLiveErr(errText(e))
    } finally {
      setLiveBusy(false)
    }
  }
  const curOf = (r: MatchRow) => (live && r.dn in live.vals ? live.vals[r.dn].value : r.value)
  const fcurOf = (r: MatchRow) => (live && r.dn in live.vals ? live.vals[r.dn].fvalue : r.fvalue)

  // ---- set value
  const setDef = opCls?.attributes.find((a) => a.name === attrName)
  const [val, setVal] = useState<any>(null)
  useEffect(() => {
    if (!setDef) return
    const first = rows.find((r) => r.value !== undefined && r.value !== null)
    setVal(first ? clone(first.value) : defaultFor(setDef.type, mom))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setDef?.name, opQ])

  const planOf = (r: MatchRow): 'stage' | 'equal' | 'unset' => {
    const cur = curOf(r)
    if (same(cur, val)) return 'equal'
    if (unsetLike(val) && unsetLike(cur)) return 'unset'
    return 'stage'
  }
  const showNew = tab === 'set' && !!setDef && !setDef.readOnly && !setDef.key && !setDef.restricted

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Bulk edit</h1>
          <div className="sub">moshell <span className="mono">set / lset / del / acc</span> over many MOs. Sets and deletes are staged in the changeset and committed as one transaction; actions run one MO at a time.</div>
        </div>
      </div>
      <div className="bulk-grid">
        <div className="stack">
          <Card title="1 · Select MOs"
            actions={(clsParam || dnRx || fattr) && (
              <button className="btn ghost sm" title="Clear the whole selection"
                onClick={() => upd({ cls: null, dn: null, attr: null, fattr: null, fop: null, fval: null, act: null })}>
                <I.x /> Clear
              </button>
            )}>
            <div className="stack" style={{ gap: 12 }}>
              <div className="field">
                <label>Class</label>
                <ClassPicker value={clsQ} counts={counts} onChange={(v) => upd({ cls: v || null, attr: null, fattr: null, fval: null, act: null })} />
              </div>
              <div className="field">
                <label>DN pattern (regular expression, optional)</label>
                <input className={`mono ${dnOk ? '' : 'invalid'}`} value={dnRx} placeholder="e.g. EUtranCellFDD=(1|2)$ or ENodeBFunction=1,.*Relation" onChange={(e) => upd({ dn: e.target.value })} />
              </div>
              <FilterRow cls={opCls} fattr={fattr} fop={fop} fval={fval} onChange={(f) => upd(f)} />

              {/* live scope readout + class disambiguation, right where the selection is made */}
              {(clsQ || dnRx) && dnOk && (
                <div className="bulk-scope small">
                  {mLoading ? <span className="muted"><span className="spinner" /> matching…</span>
                    : mErr ? <span style={{ color: 'var(--critical)' }}>{mErr}</span>
                    : match ? (
                      <div className="stack" style={{ gap: 8 }}>
                        <div><b>{match.total.toLocaleString()}</b> MO{match.total === 1 ? '' : 's'} match{match.truncated ? ` · first ${rows.length.toLocaleString()} listed` : ''}{matchClasses.length > 1 ? ` across ${matchClasses.length} classes` : opQ ? ` · ${(opQ.split(':')[1] || opQ)}` : ''}</div>
                        {matchClasses.length > 1 && !clsQ && (
                          <div className="stack" style={{ gap: 6 }}>
                            <span className="muted">Pick one class to act on:</span>
                            <div className="row bulk-classlist">
                              {[...matchClasses].sort((x, y) => match.classes[y] - match.classes[x] || x.localeCompare(y)).map((k) => (
                                <button key={k} className="btn sm" title={k} onClick={() => upd({ cls: k })}>{k.split(':')[1] || k} <span className="badge">{match.classes[k]}</span></button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : null}
                </div>
              )}
            </div>
          </Card>

          <Card title="2 · Operation" flush>
            <Tabs value={tab} onChange={(t) => upd({ tab: t })} tabs={[
              { id: 'set', label: 'Set attribute' },
              { id: 'delete', label: 'Delete MOs' },
              { id: 'action', label: 'Run action' },
            ]} />
            <div className="card-body">
              {!match ? <div className="muted small">Choose a class and/or a DN pattern under “Select MOs” to begin.</div>
                : !opQ ? <div className="muted small">These matches span {matchClasses.length} classes — pick one under “Select MOs” above to choose an operation.</div>
                : !opCls ? <Spinner label="Loading model…" />
                : (
                  <>
                    {rows.length > BATCH && (
                      <div className="callout warn" style={{ marginBottom: 12 }}>
                        <I.alertTri style={{ color: 'var(--warning)' }} />
                        <div className="small stack" style={{ gap: 6 }}>
                          <div><b>{match.total.toLocaleString()} MOs match{match.truncated ? ` (the first ${rows.length.toLocaleString()} are listed)` : ''}.</b> One batch is capped at {BATCH}: only the MOs of the selected batch are staged or run. Narrow the selection, or handle the batches one after the other.</div>
                          <div className="row">
                            <span>Batch</span>
                            <select className="input-sm" value={batch} onChange={(e) => setBatch(Number(e.target.value))} style={{ width: 'auto' }}>
                              {Array.from({ length: nBatches }, (_, i) => <option key={i} value={i}>{i * BATCH + 1}–{Math.min(rows.length, (i + 1) * BATCH)}</option>)}
                            </select>
                          </div>
                        </div>
                      </div>
                    )}
                    {tab === 'set' && <SetOp cls={opCls} attrName={attrName} onAttr={(a) => upd({ attr: a || null })} val={val} setVal={setVal}
                      batchRows={batchRows} planOf={planOf} pattern={dnRx || opCls.name} live={!!live} />}
                    {tab === 'delete' && <DeleteOp cls={opCls} batchRows={batchRows} pattern={dnRx || opCls.name} />}
                    {tab === 'action' && <ActionOp cls={opCls} actionName={p('act')} onAction={(a) => upd({ act: a || null })} batchRows={batchRows} pattern={dnRx || opCls.name} />}
                  </>
                )}
            </div>
          </Card>
        </div>

        <Card title="Matching MOs" flush
          meta={match ? `${match.total.toLocaleString()} match${match.total === 1 ? '' : 'es'}${match.truncated ? ` (first ${rows.length.toLocaleString()} listed)` : ''}` : undefined}
          actions={<div className="row nowrap">
            {opQ && (attrName || fattr) && (
              <button className="btn sm" onClick={reReadLive} disabled={liveBusy} title="Read the shown attribute values of this class from the node now">
                {liveBusy ? <span className="spinner" /> : <I.refresh />} Re-read live
              </button>
            )}
            <button className="btn ghost sm icon" aria-label="Refresh matches" title="Refresh matches from the index" onClick={() => setTick((x) => x + 1)}>{mLoading ? <span className="spinner" /> : <I.refresh />}</button>
          </div>}>
          <div className="bulk-note small muted">
            {live ? <>Values read live from the node at {fmtTime(live.ts, false)}. The match list itself comes from the MO index.</>
              : <>Matches and values come from the MO index, which can be slightly stale. Use <b>Re-read live</b> before staging.</>}
          </div>
          {mErr && <div style={{ padding: 12 }}><ErrorBox error={mErr} /></div>}
          {liveErr && <div style={{ padding: 12 }}><ErrorBox error={liveErr} /></div>}
          {!match && !mErr && (mLoading ? <div style={{ padding: 16 }}><Spinner label="Matching…" /></div> : <Empty>Choose a class and/or a DN pattern to list MOs</Empty>)}
          {match && !rows.length && <Empty>No MO matches</Empty>}
          {match && matchClasses.length > 1 && (
            <div className="bulk-note small row">
              <span className="muted">{matchClasses.length} classes{matchClasses.length > 12 ? ': pick one under Operation to act on it' : ':'}</span>
              {matchClasses.length <= 12 && [...matchClasses].sort().map((k) => <span key={k} className="badge" title={k}>{k.split(':')[1] || k} {match.classes[k]}</span>)}
            </div>
          )}
          {rows.length > 0 && (
            <div className="bulk-preview">
              <table className="t compact">
                <thead>
                  <tr>
                    <th className="num" style={{ width: 44 }}>#</th>
                    <th>MO</th>
                    {fattr && <th>{fattr}</th>}
                    {attrName && <th>{attrName}{showNew ? ' (current)' : ''}</th>}
                    {showNew && <th>New value</th>}
                  </tr>
                </thead>
                <tbody>
                  {batchRows.map((r, i) => {
                    const plan = showNew ? planOf(r) : null
                    return (
                      <tr key={r.dn} className={plan && plan !== 'stage' ? 'bulk-skip' : ''}>
                        <td className="num faint">{batch * BATCH + i + 1}</td>
                        <td className="mono bulk-dn"><Link to={`/config?dn=${encodeURIComponent(r.dn)}`} title={r.dn}><DnText dn={r.dn} /></Link></td>
                        {fattr && <td><ValueView value={fcurOf(r)} type={opCls?.attributes.find((a) => a.name === fattr)?.type} compact /></td>}
                        {attrName && <td><ValueView value={curOf(r)} type={setDef?.type} compact /></td>}
                        {showNew && (
                          <td>
                            {plan === 'stage' ? <span className="pending-val"><ValueView value={val} type={setDef?.type} compact /></span>
                              : <span className="small faint">{plan === 'equal' ? 'unchanged, skipped' : 'already unset, skipped'}</span>}
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  )
}

/** A DN that wraps at RDN boundaries (after each comma) instead of mid-name. */
function DnText({ dn }: { dn: string }) {
  const parts = (shortDn(dn) || dn).split(/,(?=[A-Za-z][A-Za-z0-9_]*=)/)
  return <>{parts.map((x, i) => <React.Fragment key={i}>{i > 0 && <>,<wbr /></>}{x}</React.Fragment>)}</>
}

// =================================================================== class picker
function ClassPicker({ value, onChange, counts }: { value: string; onChange: (q: string) => void; counts: Record<string, number> | null }) {
  const mom = useMom()
  const [txt, setTxt] = useState('')
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const [all, setAll] = useState(false)
  const cur = mom.cls(value)
  const list = useMemo(() => {
    if (!mom.mom) return []
    const t = txt.trim().toLowerCase()
    const has = (c: ClassDef) => (counts?.[c.id] || 0) > 0
    return Object.values(mom.mom.classes)
      .filter((c) => all || !counts || has(c))
      .filter((c) => !t || c.name.toLowerCase().includes(t) || c.id.toLowerCase().includes(t))
      .sort((a, b) => {
        if (!t) {
          // no search text: surface the classes actually present on the node, most instances first
          const ca = counts?.[a.id] || 0, cb = counts?.[b.id] || 0
          if (ca !== cb) return cb - ca
          return a.name.localeCompare(b.name)
        }
        const pa = a.name.toLowerCase().startsWith(t) ? 0 : 1
        const pb = b.name.toLowerCase().startsWith(t) ? 0 : 1
        return pa - pb || a.name.localeCompare(b.name) || a.mim.localeCompare(b.mim)
      })
      .slice(0, 100)
  }, [mom.mom, txt, all, counts])
  useEffect(() => setHi(0), [txt, all])
  const choose = (c: ClassDef) => {
    onChange(c.id)
    setOpen(false)
    setTxt('')
  }
  const total = mom.mom ? Object.keys(mom.mom.classes).length : 0
  const inst = counts ? Object.values(mom.mom?.classes || {}).filter((c) => (counts[c.id] || 0) > 0).length : null
  return (
    <div className="bulk-picker">
      <div className="row nowrap">
        <input className="mono bulk-input" role="combobox" aria-expanded={open} aria-label="Class"
          value={open ? txt : cur ? `${cur.name}  (${cur.mim})` : value}
          placeholder={mom.mom ? `Search ${inst ?? total} ${all || !counts ? '' : 'instantiated '}classes…` : 'Loading model…'}
          onFocus={() => { setOpen(true); setTxt('') }}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onChange={(e) => { setTxt(e.target.value); setOpen(true) }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(list.length - 1, h + 1)) }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)) }
            else if (e.key === 'Enter' && list[hi]) { e.preventDefault(); choose(list[hi]); (e.target as HTMLInputElement).blur() }
            else if (e.key === 'Escape') { setOpen(false); (e.target as HTMLInputElement).blur() }
          }} />
        {value && <button className="btn ghost sm icon" aria-label="Clear class" title="Clear class" onClick={() => onChange('')}><I.x /></button>}
      </div>
      {open && (
        <div className="bulk-pop" role="listbox">
          <label className="bulk-pop-head row nowrap small muted" onMouseDown={(e) => e.preventDefault()}>
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> include classes without instances on this node
          </label>
          {list.map((c, i) => (
            <div key={c.id} role="option" aria-selected={i === hi} className={`bulk-opt ${i === hi ? 'hi' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); choose(c) }} onMouseEnter={() => setHi(i)}>
              <span className="mono">{c.name}</span>
              <span className="faint small">{c.mim}</span>
              <span className="grow" />
              {counts && <span className={`badge ${counts[c.id] ? 'blue' : ''}`}>{counts[c.id] || 0}</span>}
            </div>
          ))}
          {!list.length && <div className="bulk-opt faint">No class matches</div>}
        </div>
      )}
    </div>
  )
}

// =================================================================== attribute filter
function FilterRow({ cls, fattr, fop, fval, onChange }: {
  cls?: ClassDef; fattr: string; fop: string; fval: string; onChange: (p: Record<string, string | null>) => void
}) {
  const mom = useMom()
  const def = cls?.attributes.find((a) => a.name === fattr)
  const t = def?.type.kind === 'sequence' ? def.type.of : def?.type
  const members = t?.kind === 'enum' ? mom.enumDef(t)?.members || [] : t?.kind === 'boolean' ? [{ name: 'true' }, { name: 'false' }] : null
  const needsVal = !['set', 'unset'].includes(fop)
  return (
    <div className="field">
      <label>Attribute filter (optional)</label>
      <div className="bulk-filter">
        {cls ? (
          <select value={fattr} aria-label="Filter attribute" onChange={(e) => onChange({ fattr: e.target.value || null, fval: null })}>
            <option value="">(no filter)</option>
            {cls.attributes.filter((a) => !a.key).map((a) => <option key={a.name} value={a.name}>{a.name}{a.readOnly ? ' (read-only)' : ''}</option>)}
          </select>
        ) : (
          <input className="mono" value={fattr} placeholder="attribute name" aria-label="Filter attribute" onChange={(e) => onChange({ fattr: e.target.value || null })} />
        )}
        <select value={fop} aria-label="Filter operator" disabled={!fattr} onChange={(e) => onChange({ fop: e.target.value })}>
          {OPS.map(([o, l]) => <option key={o} value={o}>{l}</option>)}
        </select>
        {needsVal && (members && ['=', '!='].includes(fop) ? (
          <select value={fval} aria-label="Filter value" disabled={!fattr} onChange={(e) => onChange({ fval: e.target.value })}>
            <option value="">(choose)</option>
            {members.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
          </select>
        ) : (
          <input className="mono" value={fval} aria-label="Filter value" disabled={!fattr} placeholder={fop.includes('~') ? 'regex' : 'value'} onChange={(e) => onChange({ fval: e.target.value })} />
        ))}
      </div>
      {!cls && <span className="hint">Pick a class to choose the attribute from a list.</span>}
    </div>
  )
}

// =================================================================== set
function SetOp({ cls, attrName, onAttr, val, setVal, batchRows, planOf, pattern, live }: {
  cls: ClassDef; attrName: string; onAttr: (a: string) => void; val: any; setVal: (v: any) => void
  batchRows: MatchRow[]; planOf: (r: MatchRow) => 'stage' | 'equal' | 'unset'; pattern: string; live: boolean
}) {
  const cs = useChangeset()
  const toast = useToast()
  const settable = cls.attributes.filter((a) => !a.readOnly && !a.key && !a.restricted)
  const restricted = cls.attributes.filter((a) => !a.readOnly && !a.key && a.restricted)
  const a = cls.attributes.find((x) => x.name === attrName)
  const usable = !!a && !a.readOnly && !a.key && !a.restricted
  const err = usable ? validate(openBounds(a!.type), val, !a!.mandatory) : null
  const plans = batchRows.map(planOf)
  const nStage = plans.filter((x) => x === 'stage').length
  const nEqual = plans.filter((x) => x === 'equal').length
  const nUnset = plans.filter((x) => x === 'unset').length
  const stage = () => {
    if (!a) return
    let n = 0
    batchRows.forEach((r, i) => {
      if (plans[i] !== 'stage') return
      cs.add({ op: 'set', dn: r.dn, attrs: { [a.name]: clone(val) } })
      n++
    })
    toast.push('ok', `Staged ${n} set${n === 1 ? '' : 's'} of ${a.name}${nEqual + nUnset ? `; skipped ${nEqual + nUnset}` : ''}`)
    cs.setOpen(true)
  }
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="field">
        <label>Attribute</label>
        <select value={attrName} onChange={(e) => onAttr(e.target.value)}>
          <option value="">(choose an attribute)</option>
          <optgroup label={`Writable (${settable.length})`}>
            {settable.map((x) => <option key={x.name} value={x.name}>{x.name} · {typeLabel(x.type)}</option>)}
          </optgroup>
          {restricted.length > 0 && (
            <optgroup label={`Create-only, cannot be set (${restricted.length})`}>
              {restricted.map((x) => <option key={x.name} value={x.name} disabled>{x.name} (restricted)</option>)}
            </optgroup>
          )}
        </select>
        {restricted.length > 0 && <span className="hint">Restricted (create-only) attributes can only be given when an MO is created. To change one, delete and re-create the MO.</span>}
      </div>
      {a && !usable && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">{a.name} is {a.readOnly ? 'read-only' : a.key ? 'the key' : 'restricted (create-only)'} and cannot be set. Use it as a filter instead.</div></div>}
      {usable && a && (
        <>
          <div className="field">
            <label>New value <span className="faint mono">{typeLabel(a.type)}{a.type.unit ? ` (${a.type.unit})` : ''}</span></label>
            <RefCtx.Provider value={{ ownerCls: cls.id, attr: a.name, desc: a.description, ownerDn: batchRows.length === 1 ? batchRows[0].dn : undefined }}>
              <ValueEditor type={openBounds(a.type)} value={val} nillable={!a.mandatory} onChange={setVal} />
            </RefCtx.Provider>
            <div className="row">
              {!a.mandatory && a.type.kind !== 'sequence' && <button className="btn sm" onClick={() => setVal(null)}>Set unset</button>}
              {a.type.kind === 'sequence' && <button className="btn sm" onClick={() => setVal([])}>Clear list</button>}
              {err && <span className="small" style={{ color: 'var(--critical)' }}>{err}</span>}
            </div>
            <div className="model-doc"><AttrDocCard a={a} cls={cls} /></div>
          </div>
          <div className="small muted">
            {nStage} to stage
            {nEqual > 0 && <> · {nEqual} already have this value</>}
            {nUnset > 0 && <> · {nUnset} already unset (an unset of an absent value would fail and roll back the whole commit)</>}
            {!live && <> · based on index values</>}
          </div>
          <div className="mono small faint">moshell: lset {pattern}$ {a.name} {fmtMos(val)}</div>
          <div className="row">
            <button className="btn primary" disabled={!!err || nStage === 0} onClick={stage}><I.check /> Stage {nStage} set{nStage === 1 ? '' : 's'}</button>
            <span className="small muted">Review the XML in the drawer, then commit there.</span>
          </div>
        </>
      )}
    </div>
  )
}

function fmtMos(v: any): string {
  if (v === null || v === undefined) return '""'
  if (Array.isArray(v)) return v.map(fmtMos).join(',')
  if (typeof v === 'object') return Object.entries(v).filter(([, x]) => x !== null && x !== undefined).map(([k, x]) => `${k}=${fmtMos(x)}`).join(',')
  return String(v)
}

// =================================================================== delete
function relOf(mom: ReturnType<typeof useMom>, cq: string) {
  for (const p of mom.mom?.parents[cq] || []) {
    const r = mom.childRels(p).find((x) => x.class === cq)
    if (r) return r
  }
  return undefined
}

function DeleteOp({ cls, batchRows, pattern }: { cls: ClassDef; batchRows: MatchRow[]; pattern: string }) {
  const mom = useMom()
  const cs = useChangeset()
  const toast = useToast()
  const confirm = useConfirm()
  const rel = relOf(mom, cls.id)
  const canDelete = !!rel?.canDelete && !cls.systemCreated
  // drop MOs that sit below another MO of the batch (deleting the ancestor removes them; a second delete would fail)
  const sorted = [...batchRows].sort((x, y) => x.dn.length - y.dn.length)
  const keep: string[] = []
  for (const r of sorted) if (!keep.some((k) => r.dn.startsWith(k + ','))) keep.push(r.dn)
  const nested = batchRows.length - keep.length
  const pendingAlready = keep.filter((d) => cs.changes.some((c) => c.op === 'delete' && c.dn === d)).length
  const n = keep.length - pendingAlready
  const go = async () => {
    const ok = await confirm({
      title: `Stage deletion of ${n} MO${n === 1 ? '' : 's'}?`, danger: true, confirm: `Stage ${n} delete${n === 1 ? '' : 's'}`,
      typeToConfirm: n > 10 ? `delete ${n}` : undefined,
      body: <div className="stack">
        <div>Each MO is deleted with everything below it. Nothing changes on the node until you commit the changeset.</div>
        <ul className="mono small" style={{ margin: 0, paddingLeft: 18 }}>
          {keep.slice(0, 10).map((d) => <li key={d}>{shortDn(d)}</li>)}
          {keep.length > 10 && <li className="faint">… and {keep.length - 10} more</li>}
        </ul>
      </div>,
    })
    if (!ok) return
    for (const d of keep) cs.add({ op: 'delete', dn: d })
    toast.push('ok', `Staged ${n} delete${n === 1 ? '' : 's'}`)
    cs.setOpen(true)
  }
  if (!canDelete) {
    return (
      <div className="callout"><I.info /><div className="small">
        {cls.name} MOs cannot be deleted by an operator ({cls.systemCreated ? 'system created' : 'not deletable in the containment model'}).
      </div></div>
    )
  }
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="small">
        Deleting MOs removes their configuration and every child MO, and can take services down. The deletes are staged; review them in the drawer before committing.
      </div></div>
      <div className="small muted">
        {n} MO{n === 1 ? '' : 's'} to delete
        {nested > 0 && <> · {nested} skipped (inside another MO of this batch)</>}
        {pendingAlready > 0 && <> · {pendingAlready} already staged</>}
      </div>
      <div className="mono small faint">moshell: rdel {pattern}$</div>
      <div><button className="btn danger" disabled={n === 0} onClick={go}><I.trash /> Stage delete of {n} MO{n === 1 ? '' : 's'}…</button></div>
    </div>
  )
}

// =================================================================== action
function ActionOp({ cls, actionName, onAction, batchRows, pattern }: {
  cls: ClassDef; actionName: string; onAction: (a: string) => void; batchRows: MatchRow[]; pattern: string
}) {
  const mom = useMom()
  const confirm = useConfirm()
  const toast = useToast()
  const def: ActionDef | undefined = cls.actions.find((a) => a.name === actionName)
  const [params, setParams] = useState<Record<string, any>>({})
  const [run, setRun] = useState<RunRow[] | null>(null)
  const [running, setRunning] = useState(false)
  const stop = useRef(false)
  useEffect(() => {
    const p: Record<string, any> = {}
    for (const x of def?.params || []) p[x.name] = x.optional ? null : defaultFor(x.type, mom)
    setParams(p)
    setRun(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [def?.name, cls.id])
  useEffect(() => () => { stop.current = true }, [])
  const errs = (def?.params || []).map((x) => validate(x.type, params[x.name], !!x.optional)).filter(Boolean)
  const n = batchRows.length

  const start = async () => {
    if (!def) return
    const ok = await confirm({
      title: `Run ${def.name} on ${n} MO${n === 1 ? '' : 's'}?`, danger: true, confirm: `Run on ${n} MO${n === 1 ? '' : 's'}`,
      typeToConfirm: def.name,
      body: <div className="stack">
        <div>This invokes <b className="mono">{def.name}</b> on the live node, one MO after the other ({n} in total). Each invocation is journaled.</div>
        {def.disturbances && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div>{def.disturbances}</div></div>}
        <ul className="mono small" style={{ margin: 0, paddingLeft: 18 }}>
          {batchRows.slice(0, 8).map((r) => <li key={r.dn}>{shortDn(r.dn)}</li>)}
          {n > 8 && <li className="faint">… and {n - 8} more</li>}
        </ul>
      </div>,
    })
    if (!ok) return
    const clean: Record<string, any> = {}
    for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') clean[k] = v
    const list: RunRow[] = batchRows.map((r) => ({ dn: r.dn, status: 'queued' }))
    setRun([...list])
    setRunning(true)
    stop.current = false
    let okN = 0
    let errN = 0
    for (let i = 0; i < list.length; i++) {
      if (stop.current) {
        for (let j = i; j < list.length; j++) list[j] = { ...list[j], status: 'skipped' }
        break
      }
      list[i] = { ...list[i], status: 'running' }
      setRun([...list])
      try {
        const r = await api.post('/api/mo/action', { dn: list[i].dn, action: def.name, params: clean })
        list[i] = { ...list[i], status: 'ok', journal: r.journal, result: r.result }
        okN++
      } catch (e: any) {
        list[i] = { ...list[i], status: 'error', error: errText(e), journal: e?.details?.journal }
        errN++
      }
      setRun([...list])
    }
    setRunning(false)
    toast.push(errN ? 'error' : 'ok', `${def.name}: ${okN} done, ${errN} failed${stop.current ? ', stopped' : ''}`)
  }

  if (!cls.actions.length) return <div className="muted small">{cls.name} has no actions.</div>
  const done = run ? run.filter((r) => r.status === 'ok' || r.status === 'error').length : 0
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="field">
        <label>Action</label>
        <select value={actionName} disabled={running} onChange={(e) => onAction(e.target.value)}>
          <option value="">(choose an action)</option>
          {cls.actions.map((a) => <option key={a.name} value={a.name}>{a.name}{a.params.length ? ` (${a.params.map((x) => x.name).join(', ')})` : ''}</option>)}
        </select>
      </div>
      {def && (
        <>
          {def.description && <div className="small bulk-desc">{def.description}</div>}
          {def.precondition && <div className="callout"><I.info /><div className="small"><b>Precondition:</b> {def.precondition}</div></div>}
          {def.params.map((x) => (
            <div key={x.name} className="field">
              <label><span className="attr-name">{x.name}</span> {x.optional && <span className="faint">(optional)</span>} <span className="faint mono">{typeLabel(x.type)}</span></label>
              <RefCtx.Provider value={{ ownerCls: cls.id, attr: x.name, desc: x.description }}>
                <ValueEditor type={x.type} value={params[x.name] ?? null} nillable={!!x.optional} onChange={(v) => setParams((cur) => ({ ...cur, [x.name]: v }))} />
              </RefCtx.Provider>
              {isUriParam(x) && <div><UriPickButton action={def.name} onPicked={(r) => setParams((cur) => fillUri(def.params, x.name, r, cur))} /></div>}
              {x.description && <span className="hint">{x.description.split('\n')[0]}</span>}
            </div>
          ))}
          <div className="mono small faint">moshell: acc {pattern}$ {def.name}</div>
          <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">
            Runs on the live node, sequentially, with the same parameters for every MO. Asynchronous actions report their progress on each MO afterwards.
          </div></div>
          <div className="row">
            <button className="btn danger" disabled={running || !!errs.length || n === 0} onClick={start}><I.zap /> Run on {n} MO{n === 1 ? '' : 's'}…</button>
            {running && <button className="btn" onClick={() => { stop.current = true }}><I.x /> Stop after current</button>}
            {errs.length > 0 && <span className="small" style={{ color: 'var(--critical)' }}>{errs[0]}</span>}
          </div>
        </>
      )}
      {run && (
        <div className="stack" style={{ gap: 6 }}>
          <div className="row small"><b>Progress</b><span className="muted">{done}/{run.length}</span></div>
          <div className="progress"><div style={{ width: `${run.length ? (done / run.length) * 100 : 0}%` }} /></div>
          <div className="bulk-runlist">
            <table className="t compact">
              <thead><tr><th>MO</th><th>Status</th><th>Result</th><th className="num">Journal</th></tr></thead>
              <tbody>
                {run.map((r) => (
                  <tr key={r.dn}>
                    <td className="mono bulk-dn" title={r.dn}><DnText dn={r.dn} /></td>
                    <td className="nowrap">
                      {r.status === 'ok' ? <StatusChip tone="good" label="done" /> : r.status === 'error' ? <StatusChip tone="critical" label="failed" />
                        : r.status === 'running' ? <StatusChip tone="info" label="running" /> : <StatusChip tone="neutral" label={r.status} />}
                    </td>
                    <td className="small">{r.error ? <span style={{ color: 'var(--critical)' }}>{r.error}</span>
                      : r.result !== undefined && r.result !== null ? <ValueView value={typeof r.result === 'object' && 'returnValue' in r.result ? r.result.returnValue : r.result} type={def?.returns} compact /> : ''}</td>
                    <td className="num">{r.journal ? <Link to="/history">#{r.journal}</Link> : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
