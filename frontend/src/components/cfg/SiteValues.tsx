import { useMemo, useState } from 'react'
import { I } from '../../icons'
import { shortDn } from '../../store'
import { KIND_LABEL, SiteValue, subKey } from './types'

// Site values: like a CIQ sheet. Each value the file carries (placeholders, PLMN, gNodeB ID, NR-ARFCN, sector,
// IP addresses, names of new MOs) can be given a new value; the backend replaces it in values and DNs.

const HINT: Record<string, string> = {
  nodename: 'Replaced inside MO names and text values.',
  plmn: 'Written as MCC-MNC, for example 315-010. MNC keeps the digits you type.',
  gnbid: 'Replaced in gNodeB ID attributes and in MO names that contain it.',
  enbid: 'Replaced in eNodeB ID attributes and in MO names that contain it.',
  nrarfcn: 'Replaced in arfcnDL, arfcnUL, ssbFrequency and in MO names that contain it.',
  earfcn: 'Replaced in EARFCN attributes and in MO names that contain it.',
  sector: 'The SectorEquipmentFunction the NR carrier uses on this node.',
  ip: 'Replaced wherever the file has this address.',
  rdn: 'The new MO gets this name; references to it follow.',
}

export function SiteValues({ rows, values, setValue, dirty, busy, onApply, onReset, applied }: {
  rows: SiteValue[]
  values: Record<string, string>
  setValue: (k: string, v: string) => void
  dirty: boolean
  busy: boolean
  onApply: () => void
  onReset: () => void
  applied: number
}) {
  const [showRdn, setShowRdn] = useState(false)
  const main = rows.filter((r) => r.kind !== 'rdn')
  const rdns = rows.filter((r) => r.kind === 'rdn')
  const open = main.filter((r) => r.kind === 'var' && !(values[subKey(r.kind, r.old)] || '').trim())
  const suggestions = useMemo(() => rows.filter((r) => r.suggest && !values[subKey(r.kind, r.old)]), [rows, values])
  const fillAll = () => suggestions.forEach((r) => setValue(subKey(r.kind, r.old), r.suggest!))
  if (!rows.length) return null
  return (
    <section className="card cfg-site">
      <div className="card-head">
        <h2>Site values</h2>
        <span className="meta">
          {applied ? `${applied} replaced` : 'nothing replaced yet'}
          {open.length > 0 && ` · ${open.length} placeholder${open.length > 1 ? 's' : ''} without a value`}
        </span>
        {suggestions.length > 0 && (
          <button className="btn sm" onClick={fillAll} title="Fill the empty fields with the values from the CIQ sheet or this node">
            <I.wand /> Use {suggestions.length} suggestion{suggestions.length > 1 ? 's' : ''}
          </button>
        )}
        <button className="btn sm ghost" onClick={onReset} disabled={busy}>Clear</button>
        <button className="btn sm primary" onClick={onApply} disabled={busy || !dirty}>
          {busy ? <span className="spinner" /> : <I.refresh />} Apply and check again
        </button>
      </div>
      <div className="card-body">
        <p className="muted small cfg-lead">
          Values found in the file. Leave a field empty to keep the file's value. Nothing changes until you apply.
        </p>
        <div className="cfg-sv">
          {main.map((r) => <Row key={subKey(r.kind, r.old)} r={r} values={values} setValue={setValue} />)}
        </div>
        {rdns.length > 0 && (
          <div className="cfg-sv-more">
            <button className="btn sm ghost" onClick={() => setShowRdn(!showRdn)} aria-expanded={showRdn}>
              <I.chevron className={showRdn ? 'cfg-rot' : ''} /> Names of new MOs ({rdns.length})
            </button>
            {showRdn && (
              <div className="cfg-sv">
                {rdns.map((r) => <Row key={subKey(r.kind, r.old)} r={r} values={values} setValue={setValue} />)}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
}

function Row({ r, values, setValue }: { r: SiteValue; values: Record<string, string>; setValue: (k: string, v: string) => void }) {
  const k = subKey(r.kind, r.old)
  const v = values[k] ?? ''
  const id = `sv-${r.kind}-${r.old}`.replace(/[^a-zA-Z0-9_-]/g, '_')
  const listId = r.options?.length && r.kind !== 'sector' ? `${id}-list` : undefined
  const where = r.where.slice(0, 3).join(', ') + (r.where.length > 3 ? ` and ${r.where.length - 3} more` : '')
  const placeholder = r.kind === 'var' ? (r.suggest ? `CIQ: ${r.suggest}` : 'no value') : r.kind === 'rdn' ? r.old.split('=').pop() : 'keep'
  const missing = r.kind === 'var' && !v.trim()
  return (
    <div className={`cfg-sv-row ${missing ? 'missing' : ''}`}>
      <div className="cfg-sv-what">
        <label htmlFor={id} className="cfg-sv-kind">
          {r.kind === 'var' ? <>Placeholder <code>%{r.old}%</code></> : KIND_LABEL[r.kind] || r.kind}
        </label>
        {r.kind !== 'var' && (
          <div className="cfg-sv-old mono" title={r.old}>{r.kind === 'rdn' ? shortDn(r.old) : r.kind === 'sector' ? shortDn(r.old) : r.old}</div>
        )}
        <div className="cfg-sv-where small faint">
          {r.description ? <span className="muted">{r.description} </span> : null}
          {where && <>In {where}{r.count > 1 ? ` (${r.count} places)` : ''}</>}
          {r.in_dns ? <> · in {r.in_dns} MO name{r.in_dns > 1 ? 's' : ''}</> : null}
          {r.kind === 'sector' && r.exists === false && <span className="cfg-warn-t"> · not on this node</span>}
        </div>
      </div>
      <div className="cfg-sv-new">
        {r.kind === 'sector' && r.options?.length ? (
          <select id={id} value={v} onChange={(e) => setValue(k, e.target.value)}>
            <option value="">{r.exists ? 'keep (on this node)' : 'keep'}</option>
            {r.options.map((o) => (
              <option key={o.value} value={o.value}>{o.label}{o.sub ? ` · ${o.sub}` : ''}</option>
            ))}
          </select>
        ) : (
          <input id={id} className="mono" value={v} placeholder={placeholder} list={listId} spellCheck={false}
            onChange={(e) => setValue(k, e.target.value)} />
        )}
        {listId && <datalist id={listId}>{r.options!.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</datalist>}
        {r.suggest && v !== r.suggest && (
          <button className="btn sm ghost cfg-sugg" onClick={() => setValue(k, r.suggest!)} title={`Suggested from ${r.suggest_from}`}>
            Use {r.suggest} <span className="faint">({r.suggest_from})</span>
          </button>
        )}
        {!r.suggest && HINT[r.kind] && <div className="small faint">{HINT[r.kind]}</div>}
      </div>
    </div>
  )
}
