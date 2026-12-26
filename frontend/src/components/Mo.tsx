// Reusable MO-level building blocks: class tables, action runner, changeset drawer.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ActionDef, api, Change, q, Row } from '../api'
import { I } from '../icons'
import { errText, shortDn, useChangeset, useMom, useToast } from '../store'
import { Card, CopyBtn, Empty, ErrorBox, Modal, Spinner, State, useAsync, useConfirm } from './ui'
import { defaultFor, RefCtx, ValueEditor, ValueView } from './Value'
import { nodeUri, TransferBrowser, Uploader } from './Transfer'

// =================================================================== class table
export type Col = { attr: string; label?: string; render?: (v: any, row: Row) => React.ReactNode; num?: boolean; width?: number }

const STATE_ATTRS = new Set(['administrativeState', 'operationalState', 'availabilityStatus', 'state', 'status', 'featureState', 'licenseState', 'serviceState', 'associationState', 'radioClockState', 'referenceStatus'])

export function useClassRows(cls: string, attrs: string[], live = true, interval?: number) {
  return useAsync<Row[]>(() => api.get(`/api/table?${q({ cls, attrs: attrs.join(','), live })}`), [cls, attrs.join(','), live], { interval })
}

export function MoTable({ cls, cols, title, rowActions, live = true, idLabel, filter, interval, empty, toolbar, onRows }: {
  cls: string; cols: Col[]; title?: React.ReactNode; rowActions?: (r: Row, reload: () => void) => React.ReactNode
  live?: boolean; idLabel?: string; filter?: (r: Row) => boolean; interval?: number; empty?: string
  toolbar?: (reload: () => void, rows: Row[]) => React.ReactNode; onRows?: (rows: Row[]) => void
}) {
  const nav = useNavigate()
  const name = cls.split(':').pop() || cls   // "GNBCUCP:EUtranFreqRelation" -> "EUtranFreqRelation"
  const attrs = cols.map((c) => c.attr).filter((a) => !a.startsWith('_'))
  const { data, error, loading, reload } = useClassRows(cls, attrs, live, interval)
  useEffect(() => { if (data) onRows?.(data) }, [data])
  const rows = (data || []).filter((r) => (filter ? filter(r) : true))
  // show the bare id when it is unique in this table, the parent context otherwise
  const lastIds = (data || []).map((r) => r.dn.slice(r.dn.lastIndexOf('=') + 1))
  const uniqueIds = new Set(lastIds).size === lastIds.length
  return (
    <Card title={title ?? name} flush meta={data ? `${rows.length} MO${rows.length === 1 ? '' : 's'}` : undefined}
      actions={<div className="row nowrap">
        {toolbar?.(reload, rows)}
        <button className="btn ghost sm icon" onClick={reload} title="Refresh" aria-label="Refresh">{loading ? <span className="spinner" /> : <I.refresh />}</button>
      </div>}>
      {error && <div style={{ padding: 12 }}><ErrorBox error={error} onRetry={reload} /></div>}
      {!data && loading && <div style={{ padding: 16 }}><Spinner label="Reading from node…" /></div>}
      {data && !rows.length && <Empty>{empty || `No ${name} instances on this node`}</Empty>}
      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="t">
            <thead>
              <tr>
                <th>{idLabel || name}</th>
                {cols.map((c) => <th key={c.attr} className={c.num ? 'num' : ''} style={c.width ? { width: c.width } : undefined}>{c.label || c.attr}</th>)}
                {rowActions && <th className="right">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.dn} className="clickable" onClick={() => nav(`/config?dn=${encodeURIComponent(r.dn)}`)}>
                  <td className="mono nowrap" title={r.dn}><span style={{ color: 'var(--accent-ink)' }}>{uniqueIds ? r.dn.slice(r.dn.lastIndexOf('=') + 1) : idFromDn(r.dn, name)}</span></td>
                  {cols.map((c) => {
                    const v = r.attributes[c.attr]
                    return (
                      <td key={c.attr} className={c.num ? 'num' : ''}>
                        {c.render ? c.render(v, r) : STATE_ATTRS.has(c.attr) ? <State v={v} /> : <ValueView value={v} compact />}
                      </td>
                    )
                  })}
                  {rowActions && <td className="right nowrap" onClick={(e) => e.stopPropagation()}>{rowActions(r, reload)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

export function idFromDn(dn: string, cls?: string) {
  const s = shortDn(dn)
  if (!cls) return s
  // show the path from the class's parent context, e.g. "FieldReplaceableUnit=RD-S2-1,RiPort=A"
  const parts = s.split(/,(?=[A-Za-z][A-Za-z0-9_]*=)/)
  const i = parts.findIndex((p) => p.startsWith(`${cls}=`))
  if (i < 0) return s
  const ctx = parts.slice(Math.max(0, i - 1), i + 1)
  if (i >= 1 && /^(ManagedElement|SystemFunctions|Equipment|Transport|NodeSupport|ENodeBFunction|GNBDUFunction|GNBCUCPFunction)=/.test(ctx[0])) return parts[i].split('=')[1]
  return ctx.join(',')
}

// =================================================================== action runner
const DANGEROUS = /restart|restore|activate|confirm|delete|reset|cancel|lock|install|import|changeFrequency|update/i

// ---- URI parameters: let the node reach a file (or folder) in this manager's transfer area over SFTP
type ParamDef = ActionDef['params'][number]
export const isUriParam = (p: ParamDef) => /uri$/i.test(p.name) && p.type.kind === 'string'

/** The password parameter that goes with a URI parameter: `<uri>Password`, `<prefix>Password` (exportUri -> exportPassword), then `password`. */
export function passwordParamFor(params: ParamDef[], uriName: string): ParamDef | undefined {
  const prefix = uriName.replace(/uri$/i, '')
  const want = [`${uriName}Password`, prefix ? `${prefix}Password` : 'password', 'password'].map((s) => s.toLowerCase())
  for (const w of want) {
    const p = params.find((x) => x.name.toLowerCase() === w)
    if (p) return p
  }
  return undefined
}

/** Fill a URI parameter (and its sibling password parameter, when the action has one). */
export function fillUri(params: ParamDef[], uriName: string, r: { uri: string; password: string }, cur: Record<string, any>) {
  const next = { ...cur, [uriName]: r.uri }
  const pw = passwordParamFor(params, uriName)
  if (pw) next[pw.name] = pw.type.kind === 'password' ? { password: r.password, cleartext: true } : r.password
  return next
}

const TRANSFER_DIRS = ['uploads', 'backups', 'upgrade', 'logs', 'esi', 'misc']
const dirForAction = (action: string) =>
  /backup/i.test(action) ? 'backups' : /upgrade/i.test(action) ? 'upgrade' : /esi/i.test(action) ? 'esi' : /^export/i.test(action) ? 'logs' : 'uploads'

export function UriPickButton({ action, onPicked }: { action: string; onPicked: (r: { uri: string; password: string; path: string }) => void }) {
  const [open, setOpen] = useState(false)
  const [dir, setDir] = useState(() => dirForAction(action))
  const [rev, setRev] = useState(0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const pick = async (path: string) => {
    setBusy(true)
    setErr(null)
    try {
      const r = await nodeUri(path)
      onPicked({ ...r, path })
      setPicked(path)
      setOpen(false)
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row">
        <button type="button" className={`btn sm ${open ? 'on' : ''}`} aria-expanded={open} onClick={() => setOpen(!open)}><I.folder /> Use a file from this manager…</button>
        {picked && !open && <span className="small muted">using <span className="mono">{picked}</span> from this manager</span>}
      </div>
      {open && (
        <div className="stack" style={{ gap: 8 }}>
          <div className="callout"><I.info /><div className="small">
            The node reaches this manager over SFTP: it pulls the chosen file from here (installs, imports) or pushes into the chosen
            folder (exports). The URI and a password for this manager&rsquo;s SFTP server are filled in for you.
          </div></div>
          <div className="btn-group" aria-label="Transfer folder">
            {TRANSFER_DIRS.map((d) => <button key={d} type="button" className={`btn sm ${dir === d ? 'on' : ''}`} onClick={() => setDir(d)}>{d}</button>)}
          </div>
          {err && <ErrorBox error={err} />}
          {busy && <Spinner label="Getting the node URI…" />}
          <TransferBrowser key={`${dir}-${rev}`} sub={dir} title={`Transfer area: ${dir}/`} pickLabel="Use" onPick={(p) => pick(p)}
            extra={<>
              <button type="button" className="btn sm" onClick={() => pick(dir)} title="Use the folder itself, e.g. as an export target">Use this folder</button>
              <Uploader sub={dir} label="Upload" onDone={() => setRev((x) => x + 1)} />
            </>} />
        </div>
      )}
    </div>
  )
}

export function ActionDialog({ dn, cls, action, onClose, onDone, presetParams }: {
  dn: string; cls?: string; action: string; onClose: () => void; onDone?: (r: any) => void; presetParams?: Record<string, any>
}) {
  const mom = useMom()
  const toast = useToast()
  const confirm = useConfirm()
  const q0 = cls || mom.classOfDn(dn)
  const c = mom.cls(q0)
  const def: ActionDef | undefined = c?.actions.find((a) => a.name === action)
  const [params, setParams] = useState<Record<string, any>>({})
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<any>(null)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<any>(null)
  const stop = useRef(false)

  useEffect(() => {
    if (!def) return
    const p: Record<string, any> = {}
    for (const x of def.params) p[x.name] = presetParams?.[x.name] ?? (x.optional ? null : defaultFor(x.type, mom))
    setParams(p)
  }, [def?.name, mom.mom])
  useEffect(() => () => { stop.current = true }, [])

  const hasProgress = !!c?.attributes.some((a) => a.name === 'progressReport' || a.name === 'reportProgress')
  const pollFor = async (actionId: any) => {
    const t0 = Date.now()
    while (!stop.current && Date.now() - t0 < 3600_000) {
      try {
        const r = await api.get(`/api/mo/progress?${q({ dn })}`)
        const reps: any[] = []
        for (const v of Object.values(r.progress || {})) {
          if (Array.isArray(v)) reps.push(...v.filter((x) => x && typeof x === 'object'))
          else if (v && typeof v === 'object') reps.push(v)
        }
        const m = reps.find((x) => actionId !== undefined && actionId !== null && String(x.actionId) === String(actionId))
          || reps.find((x) => String(x.actionName || '').toLowerCase() === action.toLowerCase())
        if (m) {
          setProgress(m)
          if (['FINISHED', 'CANCELLED'].includes(String(m.state).toUpperCase())) return m
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 2000))
    }
  }

  const run = async () => {
    const danger = DANGEROUS.test(action) || !!def?.disturbances
    if (danger) {
      const ok = await confirm({
        title: `Run ${action}?`, danger: true, confirm: `Run ${action}`,
        body: <div className="stack">
          <div>This invokes <b className="mono">{action}</b> on <span className="mono">{shortDn(dn)}</span> on the live node.</div>
          {def?.disturbances && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div>{def.disturbances}</div></div>}
        </div>,
        typeToConfirm: /restart|restore|reset|delete|activate|confirm/i.test(action) ? action : undefined,
      })
      if (!ok) return
    }
    setRunning(true)
    setError(null)
    setResult(null)
    setProgress(null)
    try {
      const clean: Record<string, any> = {}
      for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') clean[k] = v
      const r = await api.post('/api/mo/action', { dn, action, params: clean })
      setResult(r.result)
      toast.push('ok', `${action} invoked (journal #${r.journal})`)
      if (hasProgress) {
        const rv = r.result && typeof r.result === 'object' ? r.result.returnValue : undefined
        const fin = await pollFor(typeof rv === 'number' || /^\d+$/.test(String(rv)) ? rv : undefined)
        if (fin) toast.push(String(fin.result).toUpperCase() === 'SUCCESS' ? 'ok' : 'error', `${action}: ${fin.result}${fin.resultInfo ? ' — ' + fin.resultInfo : ''}`)
      }
      onDone?.(r)
    } catch (e) {
      setError(errText(e))
    } finally {
      setRunning(false)
    }
  }

  return (
    <Modal title={<span>Action <span className="mono">{action}</span></span>} onClose={onClose} wide
      footer={<>
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn primary" onClick={run} disabled={running || !def}>{running ? <span className="spinner" /> : <I.play />} Run</button>
      </>}>
      {!def ? (mom.loading ? <Spinner label="Loading model…" /> : <ErrorBox error={`Unknown action ${action} on ${shortDn(dn)}`} />) : (
        <div className="stack">
          <div className="mono small muted">{dn}</div>
          {def.description && <div className="small" style={{ whiteSpace: 'pre-wrap', color: 'var(--ink-2)', maxHeight: 160, overflow: 'auto' }}>{def.description}</div>}
          {def.precondition && <div className="callout"><I.info /><div className="small"><b>Precondition:</b> {def.precondition}</div></div>}
          {def.params.length > 0 && (
            <div className="stack" style={{ gap: 12 }}>
              {def.params.map((p) => (
                <div key={p.name} className="field">
                  <label><span className="attr-name">{p.name}</span> {p.optional && <span className="faint">(optional)</span>}</label>
                  <RefCtx.Provider value={{ ownerDn: dn, ownerCls: q0 || undefined, attr: p.name, desc: p.description }}>
                    <ValueEditor type={p.type} value={params[p.name] ?? null} nillable={!!p.optional} onChange={(v) => setParams((cur) => ({ ...cur, [p.name]: v }))} />
                  </RefCtx.Provider>
                  {isUriParam(p) && (
                    <div><UriPickButton action={action} onPicked={(r) => setParams((cur) => fillUri(def.params, p.name, r, cur))} /></div>
                  )}
                  {p.description && <span className="hint">{p.description.split('\n')[0]}</span>}
                </div>
              ))}
            </div>
          )}
          {error && <ErrorBox error={error} />}
          {result !== null && result !== undefined && (
            <div className="stack" style={{ gap: 6 }}>
              <h3>Result</h3>
              <div className="card" style={{ padding: 10 }}><ValueView value={typeof result === 'object' && 'returnValue' in result ? result.returnValue : result} type={def.returns} /></div>
            </div>
          )}
          {progress && <ProgressView p={progress} />}
        </div>
      )}
    </Modal>
  )
}

export function ProgressView({ p }: { p: any }) {
  if (!p) return null
  const pct = Number(p.progressPercentage ?? 0)
  const done = String(p.state).toUpperCase() === 'FINISHED'
  const ok = String(p.result).toUpperCase() === 'SUCCESS'
  return (
    <div className="card" style={{ padding: 12 }}>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
        <b>{p.actionName} <span className="faint mono">#{p.actionId}</span></b>
        <span className="row">
          <State v={p.state} />
          {done && <State v={p.result} />}
        </span>
      </div>
      <div className="progress"><div style={{ width: `${done ? 100 : pct}%`, background: done && !ok ? 'var(--critical)' : undefined }} /></div>
      <div className="small muted" style={{ marginTop: 6 }}>{p.progressInfo}</div>
      {p.resultInfo && <div className="small" style={{ marginTop: 4 }}>{p.resultInfo}</div>}
      {Array.isArray(p.additionalInfo) && p.additionalInfo.length > 0 && (
        <pre className="out wrap" style={{ marginTop: 8, maxHeight: 160 }}>{p.additionalInfo.join('\n')}</pre>
      )}
    </div>
  )
}

export function ActionButtons({ dn, cls, only, exclude, small = true, onDone }: { dn: string; cls?: string; only?: string[]; exclude?: string[]; small?: boolean; onDone?: () => void }) {
  const mom = useMom()
  const c = mom.cls(cls || mom.classOfDn(dn))
  const [open, setOpen] = useState<string | null>(null)
  const acts = (c?.actions || []).filter((a) => (!only || only.includes(a.name)) && !(exclude || []).includes(a.name))
  if (!acts.length) return null
  return (
    <>
      {acts.length === 1 ? (
        <button className={`btn ${small ? 'sm' : ''}`} onClick={() => setOpen(acts[0].name)} title={acts[0].description?.split('\n')[0]}>
          <I.zap /> {acts[0].name}
        </button>
      ) : (
        <select className={small ? 'input-sm' : ''} value="" aria-label="Run action" onChange={(e) => e.target.value && setOpen(e.target.value)} style={{ width: 'auto' }}>
          <option value="">Actions…</option>
          {acts.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
        </select>
      )}
      {open && <ActionDialog dn={dn} cls={c?.id} action={open} onClose={() => setOpen(null)} onDone={onDone} />}
    </>
  )
}

// =================================================================== changeset drawer
export function ChangesetDrawer() {
  const cs = useChangeset()
  const toast = useToast()
  const confirm = useConfirm()
  const [comment, setComment] = useState('')
  const [preview, setPreview] = useState<{ xml: string; moshell: string[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null)
  const [view, setView] = useState<'list' | 'xml' | 'mos'>('list')

  useEffect(() => { setPreview(null); setError(null) }, [cs.changes])
  if (!cs.open) return null

  const doPreview = async () => {
    setBusy('preview')
    setError(null)
    try {
      const r = await api.post('/api/config/preview', { changes: cs.changes })
      setPreview(r)
      setView('xml')
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(null)
    }
  }
  const commit = async () => {
    const deletes = cs.changes.filter((c) => c.op === 'delete').length
    const ok = await confirm({
      title: 'Commit changes to the node?', danger: deletes > 0, confirm: `Commit ${cs.changes.length} change${cs.changes.length > 1 ? 's' : ''}`,
      body: <div className="stack">
        <div>The changeset is sent as one NETCONF <span className="mono">edit-config</span> with <span className="mono">rollback-on-error</span>: either every change applies or none does.</div>
        {deletes > 0 && <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div>{deletes} MO deletion{deletes > 1 ? 's' : ''} included. Deleting MOs can take services down.</div></div>}
        <div className="small muted">Every commit is journaled and can be undone from History.</div>
      </div>,
    })
    if (!ok) return
    setBusy('commit')
    setError(null)
    try {
      const r = await api.post('/api/config/commit', { changes: cs.changes, comment: comment || undefined })
      if (r.warning) toast.push('error', `Committed (journal #${r.journal}), but: ${r.warning}`)
      else toast.push('ok', `Committed (journal #${r.journal})`)
      cs.clear()
      setComment('')
      cs.setOpen(false)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="drawer" role="dialog" aria-label="Pending changes">
      <div className="modal-head">
        <h2>Pending changes <span className="badge blue" style={{ marginLeft: 6 }}>{cs.changes.length}</span></h2>
        <button className="btn ghost icon" aria-label="Close" onClick={() => cs.setOpen(false)}><I.x /></button>
      </div>
      <div className="tabs">
        <button className={view === 'list' ? 'on' : ''} onClick={() => setView('list')}>Changes</button>
        <button className={view === 'xml' ? 'on' : ''} onClick={() => (preview ? setView('xml') : doPreview())}>NETCONF XML</button>
        <button className={view === 'mos' ? 'on' : ''} onClick={() => (preview ? setView('mos') : doPreview().then(() => setView('mos')))}>moshell equivalent</button>
      </div>
      <div className="modal-body" style={{ flex: 1 }}>
        {!cs.changes.length && <Empty>No pending changes. Edit attributes in the configuration browser to stage changes here.</Empty>}
        {view === 'list' && cs.changes.map((c, i) => <ChangeItem key={i} c={c} onRemove={() => cs.remove(i)} />)}
        {view !== 'list' && preview && (
          <div className="stack">
            <div className="row" style={{ justifyContent: 'flex-end' }}><CopyBtn text={view === 'xml' ? preview.xml : preview.moshell.join('\n')} /></div>
            <pre className="out">{view === 'xml' ? preview.xml : preview.moshell.join('\n')}</pre>
          </div>
        )}
        {busy === 'preview' && <Spinner label="Validating…" />}
        {error && <div style={{ marginTop: 12 }}><ErrorBox error={error} /></div>}
      </div>
      <div className="modal-foot" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
        <input placeholder="Comment for the journal (optional)" value={comment} onChange={(e) => setComment(e.target.value)} />
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <button className="btn danger" disabled={!cs.changes.length} onClick={async () => { if (await confirm({ title: 'Discard all pending changes?', danger: true, confirm: 'Discard' })) cs.clear() }}>Discard all</button>
          <div className="row">
            <button className="btn" disabled={!cs.changes.length || !!busy} onClick={doPreview}>Validate &amp; preview</button>
            <button className="btn primary" disabled={!cs.changes.length || !!busy} onClick={commit}>{busy === 'commit' ? <span className="spinner" /> : <I.check />} Commit to node</button>
          </div>
        </div>
      </div>
    </div>
  )
}

function ChangeItem({ c, onRemove }: { c: Change; onRemove: () => void }) {
  const mom = useMom()
  const cls = mom.cls(mom.classOfDn(c.dn))
  const opColor = c.op === 'delete' ? 'var(--critical)' : c.op === 'create' ? 'var(--good-ink)' : 'var(--warning)'
  return (
    <div className="card" style={{ padding: 10, marginBottom: 8 }}>
      <div className="row nowrap" style={{ alignItems: 'flex-start' }}>
        <span className="badge" style={{ color: opColor, textTransform: 'uppercase' }}>{c.op}</span>
        <span className="mono small" style={{ flex: 1, overflowWrap: 'anywhere' }}>{shortDn(c.dn)}</span>
        <button className="btn ghost sm icon" aria-label="Remove change" title="Remove from changeset" onClick={onRemove}><I.x /></button>
      </div>
      {c.attrs && Object.keys(c.attrs).length > 0 && (
        <table className="t compact" style={{ marginTop: 6 }}>
          <tbody>
            {Object.entries(c.attrs).map(([k, v]) => {
              const ad = cls?.attributes.find((a) => a.name === k)
              return (
                <tr key={k}>
                  <td className="attr-name" style={{ width: '35%' }}>{k}</td>
                  <td className="pending-val"><ValueView value={v} type={ad?.type} /></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}
