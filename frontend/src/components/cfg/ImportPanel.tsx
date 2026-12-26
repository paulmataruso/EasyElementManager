import { useCallback, useMemo, useRef, useState } from 'react'
import { api, Change, getDevice, withDevice } from '../../api'
import { I } from '../../icons'
import { errText, useChangeset, useToast } from '../../store'
import { fmtBytes, SearchBox } from '../ui'
import { CountLine, Filter, hasProblem, Review } from './Review'
import { SiteValues } from './SiteValues'
import { ImpChange, Report, Sub, subKey } from './types'

// Import: upload a file or a .zip, review what it would change, substitute site values, stage the selection.
// Nothing reaches the node from here: staged changes go to Pending changes, where they are previewed and committed.

const ACCEPT = '.xml,.zip,.txt,.netconf,.csv,application/xml,text/xml,application/zip'
const MAX = 16 * 1024 * 1024

export function ImportPanel() {
  const cs = useChangeset()
  const toast = useToast()
  const fileRef = useRef<HTMLInputElement>(null)
  const [rep, setRep] = useState<Report | null>(null)
  const [up, setUp] = useState<{ name: string; pct: number } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const [appliedVals, setAppliedVals] = useState<Record<string, string>>({})
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [filter, setFilter] = useState<Filter>('all')
  const [text, setText] = useState('')

  const subs = (vals: Record<string, string>): Sub[] =>
    Object.entries(vals)
      .filter(([, v]) => v.trim() !== '')
      .map(([k, v]) => { const [kind, old] = k.split('\u0000'); return { kind, old, new: v.trim() } })

  const send = (f: File) => {
    setErr(null)
    if (f.size > MAX) { setErr(`${f.name} is ${fmtBytes(f.size)}; this page reads files up to ${fmtBytes(MAX)}.`); return }
    if (rep) api.del(`/api/cfgfiles/import/${rep.id}`).catch(() => {})
    setRep(null)
    setUp({ name: f.name, pct: 0 })
    const x = new XMLHttpRequest()
    x.open('POST', withDevice(`/api/cfgfiles/import?name=${encodeURIComponent(f.name)}`))
    const dev = getDevice()
    if (dev) x.setRequestHeader('X-Device', dev)
    x.setRequestHeader('Content-Type', 'application/octet-stream')
    x.upload.onprogress = (e) => e.lengthComputable && setUp({ name: f.name, pct: Math.round((e.loaded / e.total) * 100) })
    x.onload = () => {
      setUp(null)
      let r: any = null
      try { r = JSON.parse(x.responseText) } catch { r = null }
      if (x.status >= 400 || !r) { setErr((r && (r.error || r.detail)) || `The import failed (HTTP ${x.status}).`); return }
      setRep(r)
      setValues({})
      setAppliedVals({})
      setPicked({})
      setFilter('all')
      setText('')
    }
    x.onerror = () => { setUp(null); setErr('The upload failed: the connection to the server dropped.') }
    x.send(f)
  }

  const byId = useMemo(() => new Map((rep?.changes || []).map((c) => [c.id, c])), [rep])
  const dependents = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const c of rep?.changes || []) for (const n of c.needs) m.set(n, [...(m.get(n) || []), c.id])
    return m
  }, [rep])
  const isSel = useCallback((c: ImpChange) => !c.blocked && c.status !== 'unchanged' && (picked[c.id] ?? c.default), [picked])

  // selecting a change selects what it needs; clearing one clears what needs it
  const toggle = (ids: string[], on: boolean) => {
    const next = { ...picked }
    const seen = new Set<string>()
    let extra = 0
    const walk = (id: string, first: boolean) => {
      if (seen.has(id)) return
      seen.add(id)
      const c = byId.get(id)
      if (!c || c.blocked || c.status === 'unchanged') return
      if (!first && isSel(c) !== on) extra++
      next[id] = on
      for (const n of on ? c.needs : dependents.get(id) || []) walk(n, false)
    }
    ids.forEach((id) => walk(id, true))
    setPicked(next)
    if (extra > 0 && ids.length === 1)
      toast.push('info', on ? `Also selected ${extra} change${extra > 1 ? 's' : ''} this one needs.` : `Also cleared ${extra} change${extra > 1 ? 's' : ''} that need this one.`)
  }

  const analyse = async (vals: Record<string, string>) => {
    if (!rep) return
    setBusy(true)
    setErr(null)
    try {
      const r = await api.post<Report>(`/api/cfgfiles/import/${rep.id}/analyse`, { subs: subs(vals), site: rep.site })
      setRep(r)
      setAppliedVals(vals)
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  const chooseSite = async (site: string) => {
    if (!rep) return
    setBusy(true)
    try {
      const r = await api.post<Report>(`/api/cfgfiles/import/${rep.id}/analyse`, { subs: subs(appliedVals), site })
      setRep(r)
      setPicked({})
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }

  const selected = (rep?.changes || []).filter(isSel)
  const dirty = JSON.stringify(subs(values)) !== JSON.stringify(subs(appliedVals))
  const stage = async () => {
    if (!rep || !selected.length) return
    if (dirty) { setErr('Apply the site values first, so the review shows what would be staged.'); return }
    setBusy(true)
    setErr(null)
    try {
      const r = await api.post<{ changes: Change[]; count: number; file: string }>(`/api/cfgfiles/import/${rep.id}/stage`, {
        subs: subs(appliedVals), site: rep.site, select: selected.map((c) => c.id),
      })
      for (const c of r.changes) cs.add(c)
      toast.push('ok', `${rep.name}: ${r.count} change${r.count === 1 ? '' : 's'} staged. Review the XML in Pending changes, then commit.`)
      cs.setOpen(true)
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  const discard = () => {
    if (rep) api.del(`/api/cfgfiles/import/${rep.id}`).catch(() => {})
    setRep(null)
    setErr(null)
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setOver(false)
    const f = e.dataTransfer.files?.[0]
    if (f) send(f)
  }

  const blockedN = rep ? rep.changes.filter((c) => c.blocked).length : 0
  const problemsN = rep ? rep.changes.filter((c) => c.blocked || hasProblem(c)).length : 0
  const openVars = rep ? rep.site_values.filter((r) => r.kind === 'var' && !(appliedVals[subKey(r.kind, r.old)] || '').trim()).length : 0

  return (
    <div className="stack">
      <input ref={fileRef} type="file" hidden accept={ACCEPT}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) send(f); e.target.value = '' }} />
      {!rep && (
        <div className={`cfg-drop ${over ? 'over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true) }}
          onDragLeave={() => setOver(false)} onDrop={onDrop}>
          <I.upload className="cfg-drop-ic" />
          <div className="cfg-drop-t">
            {up ? <>Reading {up.name} <span className="muted">{up.pct}%</span></> : <>Drop a configuration file or a .zip here</>}
          </div>
          <div className="small muted cfg-drop-sub">
            NETCONF session scripts (hello, edit-config, close-session), a plain &lt;config&gt;, 3GPP Bulk CM, or a .zip of these
            with NodeInfo.xml. Up to 16 MiB. The file is checked against this node; nothing is written to it.
          </div>
          <button className="btn primary" disabled={!!up} onClick={() => fileRef.current?.click()}>
            {up ? <span className="spinner" /> : <I.file />} Choose file
          </button>
        </div>
      )}
      {err && (
        <div className="callout danger" role="alert">
          <I.alertOct />
          <div className="cfg-grow">{err}</div>
          <button className="btn sm ghost icon" onClick={() => setErr(null)} aria-label="Dismiss"><I.x /></button>
        </div>
      )}
      {rep && (
        <>
          <section className="card cfg-sum">
            <div className="card-head">
              <h2 className="cfg-fname"><span className="mono">{rep.name}</span></h2>
              <span className="meta">{fmtBytes(rep.size)} · {rep.files.length} file{rep.files.length === 1 ? '' : 's'} · checked against {rep.node.name}{rep.node.simulation ? ' (simulation)' : ''}</span>
              <button className="btn sm" onClick={() => fileRef.current?.click()}><I.upload /> Another file</button>
              <button className="btn sm ghost" onClick={discard}><I.x /> Close</button>
            </div>
            <div className="card-body stack cfg-sum-body">
              <div className="cfg-tiles">
                <Tile k="create" v={rep.counts.create} label="MOs to create" />
                <Tile k="set" v={rep.counts.set} label="MOs to change" />
                <Tile k="delete" v={rep.counts.delete} label="MOs to delete" />
                <Tile k="unchanged" v={rep.counts.unchanged} label="Same as on the node" />
                <Tile k="errors" v={rep.counts.errors} label="Blocked by errors" />
                <Tile k="warnings" v={rep.counts.warnings} label="With warnings" />
              </div>
              {rep.sites.length > 1 && (
                <div className="row">
                  <label htmlFor="cfg-site" className="small muted">Site in the archive</label>
                  <select id="cfg-site" value={rep.site || ''} onChange={(e) => chooseSite(e.target.value)} disabled={busy}>
                    {rep.sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
              )}
              {rep.counts.total === 0 && (
                <div className="callout info"><I.info /><div>Nothing in {rep.name} can be imported: see the notes of each file below.</div></div>
              )}
              {openVars > 0 && (
                <div className="callout warn"><I.alertTri /><div>{openVars} placeholder{openVars > 1 ? 's have' : ' has'} no value. Fill {openVars > 1 ? 'them' : 'it'} in under Site values, then apply.</div></div>
              )}
            </div>
          </section>

          <SiteValues rows={rep.site_values} values={values} applied={rep.applied.length} busy={busy} dirty={dirty}
            setValue={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))}
            onApply={() => analyse(values)} onReset={() => { setValues({}); if (Object.keys(appliedVals).length) analyse({}) }} />

          {rep.counts.total > 0 && (
            <div className="cfg-bar">
              <div className="btn-group" role="group" aria-label="Show">
                {([['all', 'All'], ['changes', 'Changes'], ['problems', `Problems${problemsN ? ` (${problemsN})` : ''}`], ['selected', 'Selected']] as [Filter, string][]).map(([id, l]) => (
                  <button key={id} className={`btn ${filter === id ? 'on' : ''}`} onClick={() => setFilter(id)}>{l}</button>
                ))}
              </div>
              <div className="cfg-search"><SearchBox value={text} onChange={setText} placeholder="Filter by MO or attribute" /></div>
            </div>
          )}

          <Review rep={rep} isSel={isSel} toggle={toggle} filter={filter} text={text} />

          {rep.counts.total > 0 && (
            <div className="cfg-stagebar">
              <div className="cfg-grow small">
                <span className="cfg-stage-counts"><CountLine c={{ ...rep.counts, total: rep.changes.length }} /></span>
                <div>
                  <b>{selected.length}</b> of {rep.changes.filter((c) => !c.blocked && c.status !== 'unchanged').length} selected
                  {blockedN > 0 && <span className="muted"> · {blockedN} blocked by errors</span>}
                  {dirty && <span className="cfg-warn-t"> · site values not applied</span>}
                </div>
              </div>
              <button className="btn primary" disabled={busy || !selected.length || dirty} onClick={stage}
                title="Adds the selected changes to Pending changes. Nothing is sent to the node until you commit there.">
                {busy ? <span className="spinner" /> : <I.layers />} Stage {selected.length} change{selected.length === 1 ? '' : 's'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function Tile({ k, v, label }: { k: string; v: number; label: string }) {
  return (
    <div className={`cfg-tile ${k} ${v ? '' : 'zero'}`}>
      <div className="cfg-tile-v">{v}</div>
      <div className="cfg-tile-l">{label}</div>
    </div>
  )
}
