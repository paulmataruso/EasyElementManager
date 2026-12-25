// Backups: node backups (RcsBrM), the off-node vault on this manager, schedules, safety nets
// (failsafe, rollback at restore) and the manager's own backup. Backend: /api/backups.
import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, ApiError, Change, withDevice } from '../api'
import { ProgressView } from '../components/Mo'
import { validate, ValueEditor, ValueView } from '../components/Value'
import { ago, Card, CopyBtn, download, Empty, ErrorBox, Field, fmtBytes, fmtTime, KV, Modal, Spinner, State, StatusChip, Tabs, Tiles, useAsync, useConfirm } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useChangeset, useEvents, useMom, useToast } from '../store'
import '../styles/backups.css'

const API = '/api/backups'

// ======================================================================= types
type Step = { key: string; label: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; info?: string | null }
type Job = {
  id: string; kind: string; title: string; user?: string; state: 'running' | 'done' | 'failed'; steps: Step[]
  progress?: any; result?: any; error?: string | null; started: number; finished?: number | null
}
type NodeBackup = {
  id: string; dn: string; name: string; creationTime?: string; ts?: number | null; status?: string; creationType?: string
  sw?: string | null; userLabel?: string | null; progress?: any; secured?: boolean; by?: string | null; vault?: string[]
}
type VaultEntry = {
  id: string; ts: number; name: string; node_backup_id?: string; dn?: string; creation_time?: string; sw_version?: string
  creation_type?: string; source: string; folder: string; main: string; files: { name: string; size: number; sha256: string }[]
  size: number; sha256: string; pinned: boolean; note?: string | null; policy: boolean; user?: string | null
  verified_ts?: number | null; verify_ok?: boolean | null; present: boolean
}
type DryResult = { dry: true; lock: boolean; steps: string[]; warnings: string[]; actions: { dn: string; action: string; params: any; xml: string }[]; [k: string]: any }
type TabId = 'overview' | 'node' | 'vault' | 'schedules' | 'safety' | 'manager'

const TABS: { id: TabId; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'node', label: 'Node backups' },
  { id: 'vault', label: 'Vault' },
  { id: 'schedules', label: 'Schedules' },
  { id: 'safety', label: 'Safety' },
  { id: 'manager', label: 'Manager backup' },
]
const SOURCE_LABEL: Record<string, string> = {
  export: 'Exported', upload: 'Uploaded', schedule: 'Policy', safety: 'Safety copy', 'node-auto': 'Node auto-export', adopted: 'Adopted',
}
const BY_LABEL: Record<string, string> = { policy: 'policy', manager: 'this manager', safety: 'safety copy' }
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', 'T')

// ======================================================================= page context
type Ctx = {
  status: any
  rev: number
  reload: () => void
  track: (j: Job) => void
  preview: (d: DryResult, title?: string) => void
  open: (node: React.ReactNode) => void
  close: () => void
  go: (t: TabId) => void
}
const BkCtx = createContext<Ctx>(null as any)
const useBk = () => useContext(BkCtx)

/** POST an action endpoint: a dry answer (dry-run lock or preview) opens the plan, a job is tracked. */
function useRun() {
  const bk = useBk()
  const toast = useToast()
  return async (url: string, body: any, title: string): Promise<any> => {
    try {
      const r = await api.post(url, body)
      if (r?.dry) {
        bk.preview(r, `${title}: preview only`)
        if (r.lock) toast.push('info', 'Dry-run lock is active: nothing was sent to the node')
      } else if (r?.job) {
        bk.track(r.job)
        toast.push('ok', `${title}: started`)
      }
      return r
    } catch (e) {
      toast.push('error', `${title}: ${errText(e)}`)
      throw e
    }
  }
}

// ======================================================================= main
export default function Backups() {
  const [sp, setSp] = useSearchParams()
  const tab = (TABS.find((t) => t.id === sp.get('tab'))?.id || 'overview') as TabId
  const go = (t: TabId) => setSp((p) => { const n = new URLSearchParams(p); n.set('tab', t); return n }, { replace: true })
  const [rev, setRev] = useState(0)
  const reload = () => setRev((r) => r + 1)
  const [jobs, setJobs] = useState<Record<string, Job>>({})
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const [dlg, setDlg] = useState<React.ReactNode>(null)
  const [prev, setPrev] = useState<{ d: DryResult; title?: string } | null>(null)
  const toast = useToast()
  const seen = useRef<Record<string, string>>({})
  const anyRunning = Object.values(jobs).some((j) => j.state === 'running')
  const [fast, setFast] = useState(false)
  const status = useAsync(() => api.get(`${API}/status`), [rev], { interval: fast || anyRunning ? 5000 : 30000 })
  const s = status.data

  const upsert = (j: Job) => setJobs((cur) => ({ ...cur, [j.id]: { ...(cur[j.id] || {}), ...j } }))
  useEffect(() => {
    setFast(String(s?.failsafe?.usageState || '').toUpperCase() === 'BUSY' || !!s?.rollback?.timeRemainingBeforeRollback || !!s?.running)
    if (s?.running && !jobs[s.running.id]) {
      seen.current[s.running.id] = 'running'
      upsert(s.running)
    }
  }, [s])
  useEffect(() => {
    for (const j of Object.values(jobs)) {
      if (seen.current[j.id] === 'running' && j.state !== 'running') {
        toast.push(j.state === 'done' ? 'ok' : 'error', `${j.title}: ${j.state === 'done' ? 'finished' : j.error || 'failed'}`)
        reload()
      }
      seen.current[j.id] = j.state
    }
  }, [jobs])
  useEvents((ev: any) => {
    if (ev?.type !== 'backup') return
    if (ev.job && (jobs[ev.job.id] || ev.job.state === 'running')) {
      if (!seen.current[ev.job.id]) seen.current[ev.job.id] = 'running'
      upsert(ev.job)
    }
    if (ev.policy) reload()
  })
  // poll running jobs as well (the websocket may be down)
  useEffect(() => {
    if (!anyRunning) return
    const t = setInterval(() => {
      for (const j of Object.values(jobs)) {
        if (j.state === 'running') api.get(`${API}/jobs/${j.id}`).then(upsert).catch(() => {})
      }
    }, 2500)
    return () => clearInterval(t)
  }, [anyRunning, jobs])

  const ctx: Ctx = {
    status: s, rev, reload, go,
    track: (j) => { seen.current[j.id] = 'running'; upsert(j) },
    preview: (d, title) => setPrev({ d, title }),
    open: (n) => setDlg(n),
    close: () => setDlg(null),
  }
  const shown = Object.values(jobs).filter((j) => !hidden.has(j.id)).sort((a, b) => b.started - a.started)
  const busy = !!s?.running || anyRunning

  return (
    <BkCtx.Provider value={ctx}>
      <div className="page">
        <div className="page-head">
          <div>
            <h1>Backups</h1>
            <div className="sub">Node backups, an off-node vault on this manager, schedules, safety nets and the manager's own backup</div>
          </div>
          <div className="grow" />
          <button className="btn ghost" onClick={reload} aria-label="Refresh">{status.loading ? <span className="spinner" /> : <I.refresh />} Refresh</button>
          <button className="btn primary" disabled={busy} onClick={() => setDlg(<CreateDialog />)}><I.plus /> Create backup</button>
        </div>
        <div className="stack">
          {s?.dry_lock && (
            <div className="callout"><I.lock style={{ color: 'var(--info)' }} /><div className="small">
              <b>Dry-run lock is active</b> on this manager ({'backups-dry-run'} file in the data folder): node actions on this page show their plan and NETCONF XML but are not executed. Exporting to the vault still works.
            </div></div>
          )}
          {status.error && !s && <ErrorBox error={status.error} onRetry={status.reload} />}
          {shown.length > 0 && (
            <div className="bk-jobs">
              {shown.slice(0, 4).map((j) => <JobCard key={j.id} j={j} onDismiss={j.state !== 'running' ? () => setHidden(new Set([...hidden, j.id])) : undefined} />)}
            </div>
          )}
          <Card flush>
            <Tabs value={tab} onChange={go} tabs={TABS.map((t) => ({
              id: t.id,
              label: t.id === 'overview' && s?.warnings?.some((w: any) => w.level !== 'info')
                ? <>{t.label} <span className="badge">{s.warnings.filter((w: any) => w.level !== 'info').length}</span></>
                : t.label,
            }))} />
          </Card>
          {!s && status.loading && <Spinner label="Reading the node's backup state…" />}
          {s && tab === 'overview' && <Overview />}
          {tab === 'node' && <NodeTab />}
          {tab === 'vault' && <VaultTab />}
          {tab === 'schedules' && <SchedulesTab />}
          {tab === 'safety' && <SafetyTab />}
          {tab === 'manager' && <ManagerTab />}
        </div>
      </div>
      {dlg}
      {prev && <PreviewModal d={prev.d} title={prev.title} onClose={() => setPrev(null)} />}
    </BkCtx.Provider>
  )
}

// ======================================================================= jobs
function StepIcon({ s }: { s: Step['state'] }) {
  if (s === 'running') return <span className="spinner" />
  if (s === 'done') return <I.checkCircle />
  if (s === 'failed') return <I.alertOct />
  if (s === 'skipped') return <I.minusCircle />
  return <I.circle />
}

function Steps({ steps }: { steps: Step[] }) {
  return (
    <ul className="bk-steps">
      {steps.map((s) => (
        <li key={s.key} className={s.state}>
          <span className="ic" aria-label={s.state}><StepIcon s={s.state} /></span>
          <div><div className="lbl">{s.label}</div>{s.info && <div className="info">{s.info}</div>}</div>
        </li>
      ))}
    </ul>
  )
}

function JobCard({ j, onDismiss }: { j: Job; onDismiss?: () => void }) {
  const tone = j.state === 'done' ? 'good' : j.state === 'failed' ? 'critical' : 'info'
  return (
    <div className={`bk-job ${j.state}`} role="status" aria-live="polite">
      <div className="bk-job-head">
        <b title={j.title}>{j.title}</b>
        <StatusChip tone={tone} label={j.state === 'running' ? 'running' : j.state === 'done' ? 'done' : 'failed'} />
        {onDismiss && <button className="btn ghost sm icon" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}><I.x /></button>}
      </div>
      <Steps steps={j.steps} />
      {j.state === 'running' && j.progress && <ProgressView p={j.progress} />}
      {j.error && <div className="small" style={{ color: 'var(--critical)', overflowWrap: 'anywhere' }}>{j.error}</div>}
      <div className="bk-sub">Started {fmtTime(j.started)} by {j.user || '—'}{j.finished ? ` · took ${Math.max(1, Math.round(j.finished - j.started))} s` : ''}</div>
    </div>
  )
}

// ======================================================================= preview & plan dialogs
function PlanView({ d, skipWarn }: { d: DryResult; skipWarn?: RegExp }) {
  return (
    <div className="bk-plan">
      {d.steps?.length > 0 && (
        <div>
          <h3 style={{ margin: '0 0 6px' }}>What happens</h3>
          <ol>{d.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
        </div>
      )}
      {d.warnings?.filter((w) => !skipWarn || !skipWarn.test(w)).map((w, i) => (
        <div key={i} className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">{w}</div></div>
      ))}
      {d.actions?.length > 0 && (
        <details className="bk-xml">
          <summary>NETCONF ({d.actions.length} action{d.actions.length > 1 ? 's' : ''}, passwords masked)</summary>
          <div className="stack" style={{ gap: 8, marginTop: 6 }}>
            {d.actions.map((a, i) => (
              <div key={i}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="mono">{a.action} on {shortDn(a.dn)}</span>
                  <CopyBtn text={a.xml} />
                </div>
                <pre className="out">{a.xml}</pre>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

function PreviewModal({ d, title, onClose }: { d: DryResult; title?: string; onClose: () => void }) {
  return (
    <Modal title={title || 'Preview'} onClose={onClose} wide footer={<button className="btn" onClick={onClose}>Close</button>}>
      <div className="stack">
        <div className="callout"><I.info /><div className="small">
          Preview only: nothing was sent to the node.{d.lock ? ' The dry-run lock of this manager is active, so this action cannot run here.' : ''}
        </div></div>
        <PlanView d={d} />
      </div>
    </Modal>
  )
}

/**
 * A dialog that asks the backend for the plan (dry run), shows it, and runs the action on
 * confirmation. `typeName` makes the user type that text (useConfirm typeToConfirm).
 */
function PlanDialog({ title, url, body, intro, children, confirmLabel, danger, typeName, confirmBody, canRun = true, onClose, onStarted, wide = true, skipWarn }: {
  title: React.ReactNode; url: string; body: any; intro?: React.ReactNode; children?: React.ReactNode; confirmLabel: string; danger?: boolean
  typeName?: string; confirmBody?: React.ReactNode; canRun?: boolean; onClose: () => void; onStarted?: (r: any) => void; wide?: boolean
  skipWarn?: RegExp
}) {
  const run = useRun()
  const confirm = useConfirm()
  const [plan, setPlan] = useState<DryResult | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const key = JSON.stringify(body)
  useEffect(() => {
    let live = true
    setErr(null)
    const t = setTimeout(() => {
      api.post(url, { ...body, dry: true }).then((r) => live && setPlan(r)).catch((e) => live && (setPlan(null), setErr(errText(e))))
    }, 300)
    return () => { live = false; clearTimeout(t) }
  }, [url, key])
  const go = async () => {
    if (typeName !== undefined || danger) {
      const ok = await confirm({ title: typeof title === 'string' ? `${title}?` : 'Confirm', danger, confirm: confirmLabel, typeToConfirm: typeName, body: confirmBody })
      if (!ok) return
    }
    setBusy(true)
    try {
      const r = await run(url, { ...body, confirm: typeName }, typeof title === 'string' ? title : confirmLabel)
      onStarted?.(r)
      if (!r?.dry) onClose()
    } catch (e) {
      const ae = e as ApiError
      setErr(errText(e) + (ae?.details?.needs === 'allow_autodelete' ? ' Tick the housekeeping box above to accept it.' : ''))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={title} onClose={onClose} wide={wide}
      footer={<>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy || !canRun || !plan || !!plan.blocked} onClick={go}>
          {busy ? <span className="spinner" /> : danger ? <I.alertTri /> : <I.play />} {confirmLabel}
        </button>
      </>}>
      <div className="stack">
        {intro}
        {children}
        {err && <ErrorBox error={err} />}
        {!plan && !err && <Spinner label="Preparing the plan…" />}
        {plan && <PlanView d={plan} skipWarn={skipWarn} />}
      </div>
    </Modal>
  )
}

function Option({ checked, onChange, title, children }: { checked: boolean; onChange: (b: boolean) => void; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <label className={`bk-option ${checked ? 'on' : ''}`}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <div><div className="t1">{title}</div>{children && <div className="t2">{children}</div>}</div>
    </label>
  )
}

// ----------------------------------------------------------------------- create / export / restore / delete
function CreateDialog() {
  const bk = useBk()
  const [name, setName] = useState(`bbumgr-${stamp()}`)
  const [exp, setExp] = useState(true)
  const [note, setNote] = useState('')
  const [allow, setAllow] = useState(false)
  const room = bk.status?.node?.room
  const valid = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(name)
  return (
    <PlanDialog title="Create a backup on the node" url={`${API}/node/create`} confirmLabel="Create backup" onClose={bk.close}
      canRun={valid} body={{ name, export: exp, note: note || undefined, allow_autodelete: allow }}
      intro={<div className="bk-explain"><p>The node saves its complete current configuration as a new backup. This does not disturb traffic.</p></div>}>
      <div className="form-grid">
        <Field label="Backup name" error={valid ? null : "letters, digits, '_', '.', '-'"} hint="Must be unique on the node">
          <input className="mono" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <Field label="Note (vault)" hint="Stored with the vault copy">
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="optional" />
        </Field>
      </div>
      <Option checked={exp} onChange={setExp} title="Also export it to the vault">
        Keeps an off-node copy on this manager (with sha256), so the backup survives a node failure.
      </Option>
      {room?.full && String(room.autoDelete).toUpperCase() === 'ENABLED' && (
        <Option checked={allow} onChange={setAllow} title={`Accept node housekeeping: the node deletes '${room.oldest}'`}>
          The node keeps at most {room.max} manual backups ({room.manual} stored). Creating one more makes it delete its oldest manual backup.
        </Option>
      )}
    </PlanDialog>
  )
}

function ExportDialog({ b }: { b: NodeBackup }) {
  const bk = useBk()
  const [note, setNote] = useState('')
  const [pin, setPin] = useState(false)
  return (
    <PlanDialog title={`Export '${b.name}' to the vault`} url={`${API}/node/${b.id}/export`} confirmLabel="Export to vault" onClose={bk.close}
      body={{ note: note || undefined, pin }}
      intro={<div className="bk-explain"><p>The node pushes a copy of this backup over SFTP to this manager. The backup stays on the node; traffic is not affected. The file is hashed (sha256) and recorded in the vault.</p></div>}>
      <div className="form-grid">
        <Field label="Note" hint="Shown in the vault"><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="optional" autoFocus /></Field>
      </div>
      <Option checked={pin} onChange={setPin} title="Pin in the vault">Pinned copies are never removed by the backup policy and cannot be deleted until unpinned.</Option>
    </PlanDialog>
  )
}

function RestoreDialog({ b, rollback }: { b: NodeBackup; rollback?: any }) {
  const bk = useBk()
  const [safety, setSafety] = useState(true)
  const [allow, setAllow] = useState(false)
  const room = bk.status?.node?.room
  const needsAllow = safety && room?.full && String(room.autoDelete).toUpperCase() === 'ENABLED'
  return (
    <PlanDialog title={`Restore '${b.name}'`} url={`${API}/node/${b.id}/restore`} confirmLabel="Restore the node" danger typeName={b.name}
      onClose={bk.close} body={{ safety_copy: safety, allow_autodelete: allow }} skipWarn={/^The node restarts: all traffic/}
      confirmBody={<div className="stack">
        <div>The node <b>restarts</b> and its <b>whole configuration is replaced</b> by <span className="mono">{b.name}</span>. Traffic is down until it is back.</div>
        <div className="small muted">{safety ? 'A safety copy of the current configuration is taken and exported to the vault first; the restore only starts if that succeeds.' : 'No safety copy will be taken.'}</div>
      </div>}
      intro={<div className="bk-danger">
        <h3><I.alertOct /> This is the most disruptive operation on the node</h3>
        <div className="bk-explain">
          <ul>
            <li>The node <b>restarts</b>: all cells and traffic are down until it is back (usually several minutes).</li>
            <li>The node's <b>entire configuration is replaced</b> by the backup. Changes made since <b>{fmtTime(b.creationTime)}</b> are lost.</li>
            <li>Backup software: <span className="mono">{b.sw || '—'}</span> · type {b.creationType || '—'} · status {b.status || '—'}.</li>
            {rollback?.timeAllowedBeforeRollback
              ? <li>Rollback at restore is set: confirm the restore within <b>{rollback.timeAllowedBeforeRollback} s</b> (Safety tab) or the node rolls back.</li>
              : <li>Rollback at restore is not set (Safety tab): the restore is final once it starts.</li>}
          </ul>
        </div>
      </div>}>
      <Option checked={safety} onChange={setSafety} title="First take a safety copy of the current configuration (recommended)">
        Creates a fresh backup now and exports it to the vault (pinned). If that fails, the restore does not start.
      </Option>
      {needsAllow && (
        <Option checked={allow} onChange={setAllow} title={`Accept node housekeeping: the node deletes '${room.oldest}'`}>
          The node is at its manual backup limit ({room.manual}/{room.max}); the safety copy makes it delete its oldest manual backup.
        </Option>
      )}
    </PlanDialog>
  )
}

function DeleteDialog({ b }: { b: NodeBackup }) {
  const bk = useBk()
  return (
    <PlanDialog title={`Delete '${b.name}' from the node`} url={`${API}/node/delete`} confirmLabel="Delete backup" danger typeName={b.name}
      onClose={bk.close} body={{ name: b.name }} wide={false}
      confirmBody={<div>The backup is removed from the node. {b.vault?.length ? 'Its vault copy is kept.' : <b>It has no copy in the vault.</b>}</div>}
      intro={<div className="bk-explain"><p>Removes the backup from the node's storage. Vault copies on this manager are not affected.</p></div>} />
  )
}

// ======================================================================= overview
function Tile({ tone, icon, label, value, foot, onClick, children }: { tone?: string; icon?: React.ReactNode; label: string; value: React.ReactNode; foot?: React.ReactNode; onClick?: () => void; children?: React.ReactNode }) {
  const inner = <>
    <div className="label">{icon}{label}</div>
    <div className="value" title={typeof value === 'string' ? value : undefined}>{value}</div>
    {children}
    {foot && <div className="foot">{foot}</div>}
  </>
  return onClick
    ? <button className={`bk-tile ${tone || ''}`} onClick={onClick}>{inner}</button>
    : <div className={`bk-tile ${tone || ''}`}>{inner}</div>
}

function Meter({ value, max }: { value: number; max: number }) {
  const pct = max ? Math.min(100, (value / max) * 100) : 0
  return <div className={`bk-meter ${pct >= 100 ? 'critical' : pct >= 85 ? 'warning' : ''}`} role="meter" aria-valuenow={value} aria-valuemax={max}><div style={{ width: `${pct}%` }} /></div>
}

function Overview() {
  const bk = useBk()
  const s = bk.status
  const warnings = (s.warnings || []).filter((w: any) => w.code !== 'dry-lock')
  const n = s.node || {}
  const latest: NodeBackup | null = n.latest || null
  const v = s.vault || {}
  const p = s.policy || {}
  const room = n.room || {}
  const fsBusy = String(s.failsafe?.usageState || '').toUpperCase() === 'BUSY'
  const rbLeft = s.rollback?.timeRemainingBeforeRollback
  const ageDays = latest?.ts ? (Date.now() / 1000 - latest.ts) / 86400 : null
  const jobs = useAsync(() => api.get(`${API}/jobs`), [bk.rev])
  const fix = (w: any) => {
    if (['no-backup', 'old-backup'].includes(w.code)) return bk.open(<CreateDialog />)
    if (w.code === 'latest-not-in-vault' && latest) return bk.open(<ExportDialog b={latest} />)
    if (w.tab) bk.go(w.tab)
  }
  return (
    <div className="stack">
      <Tiles min={210} className="bk-tiles">
        <Tile tone={!latest ? 'critical' : ageDays !== null && ageDays > 7 ? 'warning' : 'good'} icon={<I.backup />} label="Newest node backup"
          value={latest ? latest.name : 'none'} foot={latest ? `${ago(latest.ts)} · ${latest.creationType || ''} · ${n.count} on the node` : 'Create one now'}
          onClick={() => bk.go('node')} />
        <Tile tone={!v.count ? 'warning' : v.failed?.length ? 'critical' : 'good'} icon={<I.folder />} label="Vault (off-node copies)"
          value={<>{v.count || 0}<small>{v.count === 1 ? 'copy' : 'copies'}</small></>}
          foot={v.latest ? `newest ${ago(v.latest.ts)} · ${fmtBytes(v.size)}` : 'Export a backup to start'} onClick={() => bk.go('vault')} />
        <Tile tone={p.enabled ? (['failed', 'skipped'].includes(p.last_result) ? 'warning' : 'good') : undefined} icon={<I.clock />} label="Backup policy"
          value={p.enabled ? 'Enabled' : 'Disabled'}
          foot={p.enabled ? `next ${p.next_run ? fmtTime(p.next_run) : '—'}${p.last_result ? ` · last ${p.last_result}` : ''}` : (s.scheduler?.events ? `node scheduler: ${s.scheduler.events} event(s)` : 'No automatic backups')}
          onClick={() => bk.go('schedules')} />
        <Tile tone={room.full ? (String(room.autoDelete).toUpperCase() === 'ENABLED' ? 'warning' : 'critical') : undefined} icon={<I.layers />} label="Node storage (manual)"
          value={<>{room.manual ?? '—'}<small>/ {room.max ?? '∞'}</small></>} foot={`autoDelete ${room.autoDelete || '—'}`} onClick={() => bk.go('node')}>
          {room.max ? <Meter value={room.manual} max={room.max} /> : null}
        </Tile>
        <Tile tone={fsBusy || rbLeft ? 'critical' : undefined} icon={<I.key />} label="Safety nets"
          value={fsBusy ? 'Failsafe ACTIVE' : rbLeft ? 'Confirm restore' : 'Idle'}
          foot={fsBusy ? `restores in ${s.failsafe.timeRemaining} s` : rbLeft ? `rolls back in ${rbLeft} s` : `rollback timer ${s.rollback?.timeAllowedBeforeRollback ? s.rollback.timeAllowedBeforeRollback + ' s' : 'off'}`}
          onClick={() => bk.go('safety')} />
        <Tile icon={<I.undo />} label="Last restore" value={n.labels?.lastRestoredBackup || s.last_restore?.name || 'none'}
          foot={s.last_restore ? `${s.last_restore.state} · ${fmtTime(s.last_restore.ts)} by ${s.last_restore.user}` : 'No restore recorded by this manager'} />
      </Tiles>

      <Card title="Health" meta={warnings.length ? `${warnings.length} item${warnings.length > 1 ? 's' : ''}` : undefined}>
        {!warnings.length ? (
          <div className="callout"><I.checkCircle style={{ color: 'var(--good)' }} /><div className="small">Everything looks good: a recent node backup, an off-node copy and a schedule.</div></div>
        ) : (
          <div className="bk-warns">
            {warnings.map((w: any, i: number) => (
              <div key={i} className={`callout ${w.level === 'critical' ? 'danger' : w.level === 'warning' ? 'warn' : ''}`}>
                {w.level === 'critical' ? <I.alertOct style={{ color: 'var(--critical)' }} /> : w.level === 'warning' ? <I.alertTri style={{ color: 'var(--warning)' }} /> : <I.info style={{ color: 'var(--info)' }} />}
                <div className="small">{w.text}</div>
                {(w.fix || w.tab) && <button className="btn sm" onClick={() => fix(w)}>{w.fix || 'Open'}</button>}
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="grid cols-2">
        <Card title="Recent backup activity" flush>
          {!jobs.data?.jobs?.length ? <Empty>No backup operations yet</Empty> : (
            <table className="t compact">
              <thead><tr><th>Operation</th><th>Result</th><th>When</th></tr></thead>
              <tbody>
                {jobs.data.jobs.slice(0, 8).map((j: Job) => (
                  <tr key={j.id}>
                    <td><div>{j.title}</div>{j.error && <div className="bk-sub" style={{ color: 'var(--critical)' }}>{j.error}</div>}</td>
                    <td><StatusChip tone={j.state === 'done' ? 'good' : j.state === 'failed' ? 'critical' : 'info'} label={j.state} /></td>
                    <td className="small muted nowrap">{ago(j.started)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="How backups work here">
          <div className="bk-explain">
            <p><b>Node backups</b> live on the node (RcsBrM). They protect against configuration mistakes, not against losing the node.</p>
            <p><b>The vault</b> keeps off-node copies on this manager, each with a sha256 you can re-verify. The node pushes exports to, and pulls imports from, this manager's built-in SFTP server.</p>
            <p><b>Schedules</b>: the manager policy creates, exports and rotates backups (it only ever deletes backups it created); the node's own scheduler can auto-export to the vault too.</p>
            <p><b>Safety</b>: a failsafe backup or a rollback timer protects risky changes and restores.</p>
          </div>
        </Card>
      </div>
    </div>
  )
}

// ======================================================================= node backups
function NodeTab() {
  const bk = useBk()
  const st = useAsync<any>(() => api.get(`${API}/node`), [bk.rev], { interval: 15000 })
  const d = st.data
  const run = useRun()
  const confirm = useConfirm()
  const running = !!bk.status?.running
  const cancel = async (b: NodeBackup) => {
    if (await confirm({ title: `Cancel the running action on '${b.name}'?`, confirm: 'Cancel action', danger: true })) {
      run(`${API}/node/cancel`, { dn: b.dn }, 'Cancel').then(st.reload).catch(() => {})
    }
  }
  return (
    <div className="stack">
      {d?.stale && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">Showing cached data: {d.stale}</div></div>}
      {d?.busy && <div className="callout"><span className="spinner" /><div className="small">Node busy: {d.busy}</div></div>}
      <Card title="Backups on the node" flush meta={d ? `${d.backups.length} backup${d.backups.length === 1 ? '' : 's'}` : undefined}
        actions={<div className="row nowrap">
          <button className="btn sm primary" disabled={running} onClick={() => bk.open(<CreateDialog />)}><I.plus /> Create backup</button>
          <button className="btn ghost sm icon" aria-label="Refresh" onClick={st.reload}>{st.loading ? <span className="spinner" /> : <I.refresh />}</button>
        </div>}>
        {st.error && <div style={{ padding: 12 }}><ErrorBox error={st.error} onRetry={st.reload} /></div>}
        {!d && st.loading && <div style={{ padding: 16 }}><Spinner label="Reading from the node…" /></div>}
        {d && !d.backups.length && <Empty>No backups on the node yet.</Empty>}
        {d?.backups?.length > 0 && (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Backup</th><th>Created</th><th>Type</th><th>Status</th><th>Software</th><th>Last action</th><th className="right">Actions</th></tr></thead>
              <tbody>
                {[...d.backups].reverse().map((b: NodeBackup) => {
                  const act = b.progress && typeof b.progress === 'object' ? b.progress : null
                  const actRunning = act && !['FINISHED', 'CANCELLED'].includes(String(act.state).toUpperCase())
                  return (
                    <tr key={b.dn}>
                      <td>
                        <div className="bk-name">{b.name}</div>
                        <div className="bk-tags">
                          <span className="badge" title={b.dn}>BrmBackup={b.id}</span>
                          {b.by && <span className="badge blue">by {BY_LABEL[b.by] || b.by}</span>}
                          {b.vault?.length ? <span className="badge blue" title={`${b.vault.length} vault cop${b.vault.length > 1 ? 'ies' : 'y'}`}><I.check size={11} /> in vault</span> : null}
                          {b.secured && <span className="badge"><I.lock size={11} /> secured</span>}
                          {d.labels?.restoreEscalationList?.includes(b.name) && <span className="badge" title="In the node's restore escalation list">escalation</span>}
                        </div>
                      </td>
                      <td className="nowrap"><div className="small">{fmtTime(b.creationTime)}</div><div className="bk-sub">{ago(b.ts)}</div></td>
                      <td className="small">{b.creationType || '—'}</td>
                      <td><State v={b.status} /></td>
                      <td className="mono small nowrap">{b.sw || '—'}</td>
                      <td className="small">{act ? <>{act.actionName}: {actRunning ? `${act.progressPercentage ?? 0}%` : act.result}<div className="bk-sub">{ago(Date.parse(act.timeOfLastStatusUpdate || act.timeActionStarted) / 1000)}</div></> : '—'}</td>
                      <td className="right">
                        <span className="bk-actions">
                          {actRunning && <button className="btn sm" onClick={() => cancel(b)}><I.x /> Cancel</button>}
                          <button className="btn sm" disabled={running} onClick={() => bk.open(<ExportDialog b={b} />)} title="Copy this backup to the vault on this manager"><I.download /> To vault</button>
                          <button className="btn sm danger" disabled={running} onClick={() => bk.open(<RestoreDialog b={b} rollback={d.rollback} />)} title="Restore the node from this backup"><I.undo /> Restore</button>
                          <button className="btn sm danger icon" disabled={running} aria-label={`Delete ${b.name}`} title="Delete from the node" onClick={() => bk.open(<DeleteDialog b={b} />)}><I.trash /></button>
                        </span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {d && (
        <div className="grid cols-2">
          <Card title="Housekeeping" meta="BrmBackupHousekeeping">
            <div className="stack">
              <div>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="small muted">Manual backups stored</span>
                  <b className="small">{d.room.manual} / {d.room.max ?? '∞'}</b>
                </div>
                {d.room.max ? <Meter value={d.room.manual} max={d.room.max} /> : null}
              </div>
              <div className="bk-explain small">
                With <span className="mono">autoDelete=ENABLED</span> the node deletes its <b>oldest manual backup</b> when the limit is reached; with DISABLED, creating a backup fails instead. This manager warns before that happens, and its policy never lets it delete a user backup.
              </div>
              <AttrStager dn={d.housekeeping.dn} values={d.housekeeping} attrs={['maxStoredManualBackups', 'autoDelete']} />
            </div>
          </Card>
          <Card title="Backup labels" meta="BrmBackupLabelStore">
            <div className="stack">
              <KV items={[
                ['Last created', d.labels.lastCreatedBackup], ['Last restored', d.labels.lastRestoredBackup],
                ['Last exported', d.labels.lastExportedBackup], ['Last imported', d.labels.lastImportedBackup],
                ['Restore escalation list', d.labels.restoreEscalationList?.length ? d.labels.restoreEscalationList.join(', ') : '—'],
              ]} />
              <div className="bk-explain small">The restore escalation list holds backups the node falls back to by itself if it cannot start with its current configuration.</div>
            </div>
          </Card>
        </div>
      )}
    </div>
  )
}

/** Edit a few attributes of one MO and stage them into the changeset. */
function AttrStager({ dn, values, attrs, hint }: { dn: string; values: Record<string, any>; attrs: string[]; hint?: React.ReactNode }) {
  const mom = useMom()
  const cs = useChangeset()
  const toast = useToast()
  const c = mom.cls(mom.classOfDn(dn))
  const [ed, setEd] = useState<Record<string, any>>({})
  const defs = attrs.map((a) => c?.attributes.find((x) => x.name === a)).filter(Boolean) as NonNullable<typeof c>['attributes']
  const changed = Object.keys(ed).filter((k) => JSON.stringify(ed[k]) !== JSON.stringify(values[k]))
  const errs = Object.fromEntries(changed.map((k) => [k, validate(defs.find((x) => x.name === k)?.type, ed[k])]))
  if (!c) return mom.loading ? <Spinner label="Loading model…" /> : null
  const stage = () => {
    const a: Record<string, any> = {}
    for (const k of changed) a[k] = ed[k]
    cs.add({ op: 'set', dn, attrs: a })
    cs.setOpen(true)
    setEd({})
    toast.push('info', `Staged ${changed.length} change${changed.length > 1 ? 's' : ''}: review and commit in the changeset`)
  }
  return (
    <div className="stack" style={{ gap: 8 }}>
      <table className="t compact bk-attrs">
        <tbody>
          {defs.map((a) => {
            const isCh = changed.includes(a.name)
            return (
              <tr key={a.name} className={isCh ? 'changed' : ''}>
                <td><span className={`attr-name ${a.readOnly ? 'ro' : ''}`} title={a.description}>{a.name}</span></td>
                <td className="cur"><ValueView value={values[a.name]} type={a.type} compact /></td>
                <td className="ed">
                  {a.readOnly ? <span className="faint small">read-only</span> : (
                    <>
                      <ValueEditor type={a.type} value={a.name in ed ? ed[a.name] : values[a.name] ?? null} nillable={!a.mandatory}
                        onChange={(v) => setEd({ ...ed, [a.name]: v })} />
                      {errs[a.name] && <div className="small" style={{ color: 'var(--critical)' }}>{errs[a.name]}</div>}
                    </>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="small muted">{hint || 'Changes go to the changeset; nothing is written until you commit it.'}</span>
        <span className="row nowrap">
          {changed.length > 0 && <button className="btn sm ghost" onClick={() => setEd({})}>Reset</button>}
          <button className="btn sm" disabled={!changed.length || Object.values(errs).some(Boolean)} onClick={stage}><I.edit /> Stage {changed.length || ''} change{changed.length === 1 ? '' : 's'}</button>
        </span>
      </div>
    </div>
  )
}

// ======================================================================= vault
function VaultUpload({ onDone }: { onDone: () => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [pct, setPct] = useState(0)
  const toast = useToast()
  const send = (f: File) => {
    setBusy(true)
    setPct(0)
    const fd = new FormData()
    fd.append('file', f)
    const x = new XMLHttpRequest()
    x.open('POST', withDevice(`${API}/vault/upload`))
    x.upload.onprogress = (e) => e.lengthComputable && setPct(Math.round((e.loaded / e.total) * 100))
    x.onload = () => {
      setBusy(false)
      try {
        const r = JSON.parse(x.responseText)
        if (x.status >= 400) throw new Error(r.error || r.detail || x.statusText)
        toast.push('ok', `Uploaded ${r.name} (${fmtBytes(r.size)}) into the vault`)
        onDone()
      } catch (e) { toast.push('error', `Upload failed: ${errText(e)}`) }
    }
    x.onerror = () => { setBusy(false); toast.push('error', 'Upload failed') }
    x.send(fd)
  }
  return (
    <>
      <input ref={ref} type="file" hidden accept=".zip,.gz,.tgz,.tar,.bup,application/zip" onChange={(e) => { const f = e.target.files?.[0]; if (f) send(f); e.target.value = '' }} />
      <button className="btn sm" disabled={busy} onClick={() => ref.current?.click()}>{busy ? <><span className="spinner" /> {pct}%</> : <><I.upload /> Upload backup</>}</button>
    </>
  )
}

function NoteDialog({ e, onSaved }: { e: VaultEntry; onSaved: () => void }) {
  const bk = useBk()
  const toast = useToast()
  const [note, setNote] = useState(e.note || '')
  const save = async () => {
    try {
      await api.patch(`${API}/vault/${e.id}`, { note })
      onSaved()
      bk.close()
    } catch (err) { toast.push('error', errText(err)) }
  }
  return (
    <Modal title={`Note for '${e.name}'`} onClose={bk.close} footer={<><button className="btn" onClick={bk.close}>Cancel</button><button className="btn primary" onClick={save}><I.check /> Save</button></>}>
      <Field label="Note" hint="Free text kept with this vault entry">
        <textarea rows={4} value={note} onChange={(ev) => setNote(ev.target.value)} autoFocus style={{ width: '100%', padding: 8 }} />
      </Field>
    </Modal>
  )
}

function ImportDialog({ e }: { e: VaultEntry }) {
  const bk = useBk()
  return (
    <PlanDialog title={`Import '${e.name}' to the node`} url={`${API}/vault/${e.id}/import`} confirmLabel="Import to node" danger typeName={e.name}
      onClose={bk.close} body={{ file: e.main }}
      confirmBody={<div>The node pulls <span className="mono">{e.main}</span> from this manager and adds it to its backups. Nothing is restored.</div>}
      intro={<div className="bk-explain">
        <p>The node downloads this file over SFTP and adds it to its list of backups. <b>This does not restore anything</b>: restore it afterwards from Node backups if you want to.</p>
        <p className="small muted">sha256 <span className="bk-hash">{e.sha256}</span>{e.verify_ok === false ? ' (last verification FAILED)' : ''}</p>
      </div>} />
  )
}

function VaultTab() {
  const bk = useBk()
  const v = useAsync<any>(() => api.get(`${API}/vault`), [bk.rev])
  const toast = useToast()
  const confirm = useConfirm()
  const [busyId, setBusyId] = useState<string | null>(null)
  const items: VaultEntry[] = v.data?.items || []
  const act = async (id: string, fn: () => Promise<any>) => {
    setBusyId(id)
    try { await fn() } catch (e) { toast.push('error', errText(e)) } finally { setBusyId(null) }
  }
  const verify = (e: VaultEntry) => act(e.id, async () => {
    const r = await api.post(`${API}/vault/${e.id}/verify`)
    toast.push(r.ok ? 'ok' : 'error', r.ok ? `${e.name}: sha256 verified` : `${e.name}: verification FAILED`)
    v.reload()
  })
  const pin = (e: VaultEntry) => act(e.id, async () => { await api.patch(`${API}/vault/${e.id}`, { pinned: !e.pinned }); v.reload() })
  const del = async (e: VaultEntry) => {
    if (!await confirm({ title: `Delete the vault copy of '${e.name}'?`, danger: true, confirm: 'Delete copy', typeToConfirm: e.name,
      body: <div>Deletes <span className="mono">{e.main}</span> ({fmtBytes(e.size)}) from this manager. Backups on the node are not affected.</div> })) return
    act(e.id, async () => { await api.del(`${API}/vault/${e.id}`); toast.push('ok', 'Vault copy deleted'); bk.reload() })
  }
  const rescan = () => act('rescan', async () => {
    const r = await api.post(`${API}/vault/rescan`)
    toast.push('ok', r.count ? `Adopted ${r.count} file${r.count > 1 ? 's' : ''} into the vault` : 'Nothing new to adopt')
    bk.reload()
  })
  return (
    <div className="stack">
      <Card title="Vault: off-node copies on this manager" flush meta={v.data ? `${items.length} entr${items.length === 1 ? 'y' : 'ies'} · ${fmtBytes(v.data.size)}` : undefined}
        actions={<div className="row nowrap">
          <VaultUpload onDone={bk.reload} />
          <button className="btn sm" onClick={rescan} disabled={busyId === 'rescan'} title="Adopt files the node auto-exported, and loose files in the backups folder">{busyId === 'rescan' ? <span className="spinner" /> : <I.search />} Rescan</button>
          <button className="btn ghost sm icon" aria-label="Refresh" onClick={v.reload}>{v.loading ? <span className="spinner" /> : <I.refresh />}</button>
        </div>}>
        {v.error && <div style={{ padding: 12 }}><ErrorBox error={v.error} onRetry={v.reload} /></div>}
        {v.data && !items.length && (
          <Empty>The vault is empty. Export a node backup (Node backups → To vault) or upload a backup file.</Empty>
        )}
        {items.length > 0 && (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Backup</th><th>Stored</th><th>Source</th><th>Node backup</th><th className="num">Size</th><th>sha256</th><th>Integrity</th><th className="right">Actions</th></tr></thead>
              <tbody>
                {items.map((e) => (
                  <tr key={e.id}>
                    <td style={{ maxWidth: 300 }}>
                      <div className="bk-name">{e.pinned && <I.pin size={12} style={{ color: 'var(--accent-ink)', marginRight: 4 }} />}{e.name}</div>
                      <div className="bk-sub mono" title={e.folder}>{e.main}</div>
                      {e.note && <div className="bk-sub">{e.note}</div>}
                    </td>
                    <td className="nowrap"><div className="small">{fmtTime(e.ts)}</div><div className="bk-sub">{ago(e.ts)}{e.user ? ` · ${e.user}` : ''}</div></td>
                    <td><span className={`badge ${e.policy ? 'blue' : ''}`}>{SOURCE_LABEL[e.source] || e.source}</span></td>
                    <td className="small nowrap">
                      {e.creation_time ? <div>{fmtTime(e.creation_time)}</div> : '—'}
                      <div className="bk-sub">{[e.creation_type, e.sw_version, e.node_backup_id ? `#${e.node_backup_id}` : null].filter(Boolean).join(' · ')}</div>
                    </td>
                    <td className="num small nowrap">{fmtBytes(e.size)}</td>
                    <td className="nowrap"><span className="bk-hash" title={e.sha256}>{e.sha256.slice(0, 12)}…</span> <CopyBtn text={e.sha256} /></td>
                    <td className="nowrap">
                      {!e.present ? <StatusChip tone="critical" label="file missing" />
                        : e.verify_ok === false ? <StatusChip tone="critical" label="mismatch" />
                          : <StatusChip tone="good" label="verified" />}
                      <div className="bk-sub">{e.verified_ts ? ago(e.verified_ts) : ''}</div>
                    </td>
                    <td className="right">
                      <span className="bk-actions">
                        <button className="btn ghost sm icon" title="Download the backup file" aria-label="Download" disabled={!e.present} onClick={() => download(`${API}/vault/${e.id}/download`)}><I.download /></button>
                        <button className="btn ghost sm icon" title="Download the folder as zip (with metadata)" aria-label="Download zip" onClick={() => download(`${API}/vault/${e.id}/download?zip=true`)}><I.package /></button>
                        <button className="btn ghost sm icon" title="Verify: recompute the sha256" aria-label="Verify" disabled={busyId === e.id} onClick={() => verify(e)}>{busyId === e.id ? <span className="spinner" /> : <I.checkCircle />}</button>
                        <button className="btn ghost sm icon" title={e.pinned ? 'Unpin' : 'Pin (protect from deletion and policy pruning)'} aria-label={e.pinned ? 'Unpin' : 'Pin'} aria-pressed={e.pinned} onClick={() => pin(e)}><I.pin style={e.pinned ? { color: 'var(--accent-ink)' } : undefined} /></button>
                        <button className="btn ghost sm icon" title="Edit note" aria-label="Edit note" onClick={() => bk.open(<NoteDialog e={e} onSaved={v.reload} />)}><I.edit /></button>
                        <button className="btn sm" disabled={!e.present || !!bk.status?.running} title="Copy this file back onto the node (does not restore)" onClick={() => bk.open(<ImportDialog e={e} />)}><I.upload /> Import</button>
                        <button className="btn ghost sm icon" title={e.pinned ? 'Unpin to delete' : 'Delete from the vault'} aria-label="Delete" disabled={e.pinned} onClick={() => del(e)}><I.trash /></button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <div className="callout"><I.info /><div className="small">
        Vault files are stored in this manager's transfer area under <span className="mono">backups/vault/</span>; the node reaches them through the built-in SFTP server{v.data ? '' : ''}. Files the node auto-exports to <span className="mono">backups/auto/</span> are adopted automatically within a few minutes.
        A downloaded vault copy can be uploaded again later, here or on another manager.
      </div></div>
    </div>
  )
}

// ======================================================================= schedules
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

function PolicyCard() {
  const bk = useBk()
  const toast = useToast()
  const confirm = useConfirm()
  const run = useRun()
  const g = useAsync<any>(() => api.get(`${API}/policy`), [bk.rev])
  const [f, setF] = useState<any>(null)
  const [plan, setPlan] = useState<any>(null)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => { if (g.data && !f) setF(g.data.policy) }, [g.data])
  if (!g.data || !f) return <Card title="Manager backup policy">{g.error ? <ErrorBox error={g.error} /> : <Spinner label="Loading…" />}</Card>
  const dirty = JSON.stringify(f) !== JSON.stringify(g.data.policy)
  const set = (k: string, v: any) => setF({ ...f, [k]: v })
  const save = async () => {
    setSaving(true)
    setErr(null)
    try {
      const r = await api.put(`${API}/policy`, f)
      setF(r.policy)
      toast.push('ok', `Policy saved: ${r.policy.enabled ? 'enabled' : 'disabled'}`)
      g.reload()
      bk.reload()
    } catch (e) { setErr(errText(e)) } finally { setSaving(false) }
  }
  const preview = async () => {
    try { setPlan((await api.get(`${API}/policy/plan`)).plan) } catch (e) { setErr(errText(e)) }
  }
  const runNow = async () => {
    if (!await confirm({ title: 'Run the backup policy now?', confirm: 'Run now', body: <div>Creates a backup on the node now{g.data.policy.export ? ', exports it to the vault' : ''} and applies the retention rules (only to backups this policy created).</div> })) return
    run(`${API}/policy/run`, {}, 'Backup policy').catch(() => {})
  }
  const st = g.data.state || {}
  return (
    <Card title="Manager backup policy" meta={g.data.policy.enabled ? 'enabled' : 'disabled'}
      actions={<div className="row nowrap">
        <button className="btn sm" onClick={preview}><I.diff /> Preview next run</button>
        <button className="btn sm" onClick={runNow} disabled={!!bk.status?.running}><I.play /> Run now</button>
      </div>}>
      <div className="stack">
        <div className="bk-explain">
          <p>This manager creates a backup on the node on a schedule, exports it to the vault and rotates old copies. Rotation only touches backups <b>this policy created</b>: user and system backups are never deleted, and the node's manual-backup limit is never exceeded (so the node's own housekeeping never removes a user backup). If the node is busy, the run is retried every 5 minutes for an hour.</p>
        </div>
        <label className="bk-toggle"><input type="checkbox" checked={!!f.enabled} onChange={(e) => set('enabled', e.target.checked)} /> <b>Enabled</b></label>
        <div className="bk-form">
          <Field label="Interval">
            <select value={f.interval} onChange={(e) => set('interval', e.target.value)}>
              <option value="hourly">Every hour</option>
              <option value="every">Every N hours</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
            </select>
          </Field>
          {f.interval === 'every' && <Field label="Every (hours)"><input type="number" min={1} max={168} value={f.every_hours} onChange={(e) => set('every_hours', Number(e.target.value))} /></Field>}
          {f.interval === 'weekly' && (
            <Field label="Day"><select value={f.weekday} onChange={(e) => set('weekday', Number(e.target.value))}>{DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></Field>
          )}
          <Field label={f.interval === 'hourly' ? 'At minute (HH:MM, hour ignored)' : f.interval === 'every' ? 'Starting at' : 'Time of day'} hint={`server time (${bk.status?.tz || 'local'})`}>
            <input type="time" value={f.time} onChange={(e) => set('time', e.target.value)} />
          </Field>
          <Field label="Name prefix" hint={`${f.prefix}-YYYYMMDDTHHMMSS`}><input className="mono" value={f.prefix} onChange={(e) => set('prefix', e.target.value)} /></Field>
          <Field label="Keep on the node" hint="policy backups (0-10)"><input type="number" min={0} max={10} value={f.keep_node} onChange={(e) => set('keep_node', Number(e.target.value))} /></Field>
          <Field label="Keep in the vault" hint="policy copies; pinned never pruned"><input type="number" min={1} max={365} value={f.keep_vault} onChange={(e) => set('keep_vault', Number(e.target.value))} disabled={!f.export} /></Field>
        </div>
        <label className="bk-toggle"><input type="checkbox" checked={!!f.export} onChange={(e) => set('export', e.target.checked)} /> Always export each backup to the vault</label>
        {err && <ErrorBox error={err} />}
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <span className="small muted">{g.data.summary}</span>
          <span className="row nowrap">
            {dirty && <button className="btn sm ghost" onClick={() => setF(g.data.policy)}>Reset</button>}
            <button className="btn primary sm" disabled={!dirty || saving} onClick={save}>{saving ? <span className="spinner" /> : <I.check />} Save policy</button>
          </span>
        </div>
        {g.data.paused && g.data.policy.enabled && <div className="callout"><I.info /><div className="small">This instance does not run the policy (light/dev mode or dry-run lock).</div></div>}
        <KV items={[
          ['Next run', g.data.next_run ? `${fmtTime(g.data.next_run)}${st.retry_at ? ' (retry)' : ''}` : '—'],
          ['Last run', st.last_run ? `${fmtTime(st.last_run)} · ${st.last_result}` : 'never'],
          ['Last message', st.last_message || '—'],
          ['Policy backups on record', `${(g.data.created || []).length}`],
        ]} />
        {plan && (
          <div className="bk-muted-box">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}><b className="small">If the policy ran now</b><button className="btn ghost sm icon" aria-label="Close preview" onClick={() => setPlan(null)}><I.x /></button></div>
            {plan.blocked ? <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="small">It would not run: {plan.blocked}</div></div> : (
              <div className="bk-plan"><ol>
                {plan.busy && <li>The node is busy ({plan.busy}): it would retry in 5 minutes.</li>}
                {plan.pre_delete.map((n: string) => <li key={n}>Make room: delete older policy backup <span className="mono">{n}</span></li>)}
                <li>Create <span className="mono">{plan.name}</span> on the node ({plan.room.manual}/{plan.room.max ?? '∞'} manual backups stored)</li>
                {plan.export && <li>Export it to the vault and record its sha256</li>}
                {plan.post_delete.map((n: string) => <li key={n}>Delete older policy backup <span className="mono">{n}</span> from the node</li>)}
                {plan.vault_prune.map((x: any) => <li key={x.id}>Prune vault copy <span className="mono">{x.name}</span></li>)}
                {!plan.pre_delete.length && !plan.post_delete.length && !plan.vault_prune.length && <li>Nothing to rotate yet.</li>}
              </ol></div>
            )}
          </div>
        )}
        {st.history?.length > 0 && (
          <table className="t compact">
            <thead><tr><th>Run</th><th>Result</th><th>Message</th></tr></thead>
            <tbody>{st.history.slice(0, 6).map((h: any, i: number) => (
              <tr key={i}><td className="small nowrap">{fmtTime(h.ts)}</td><td><StatusChip tone={h.result === 'ok' ? 'good' : h.result === 'busy' ? 'info' : 'warning'} label={h.result} /></td><td className="small">{h.message}</td></tr>
            ))}</tbody>
          </table>
        )}
      </div>
    </Card>
  )
}

function describeEvent(e: any): string {
  const a = e.attributes || {}
  if (e.class === 'BrmSingleEvent') return `once at ${a.scheduledTime || '?'}`
  if (e.class === 'BrmPeriodicEvent') {
    const parts = [['w', a.weeks], ['d', a.days], ['h', a.hours], ['m', a.minutes]].filter(([, v]) => Number(v)).map(([u, v]) => `${v}${u}`)
    return `every ${parts.join(' ') || '?'}${a.startTime ? ` from ${a.startTime}` : ''}${a.stopTime ? ` until ${a.stopTime}` : ''}`
  }
  const bits = [`at ${a.time || '?'}`]
  if (a.dayOfWeek && a.dayOfWeek !== 'ALL') bits.push(`${a.dayOfWeekOccurrence && a.dayOfWeekOccurrence !== 'ALL' ? a.dayOfWeekOccurrence.toLowerCase() + ' ' : ''}${a.dayOfWeek}`)
  if (Number(a.dayOfMonth)) bits.push(`day ${a.dayOfMonth}`)
  if (Number(a.month)) bits.push(`month ${a.month}`)
  if (bits.length === 1) bits.push('every day')
  return bits.join(', ')
}

const EVENT_TYPES = [
  { cls: 'BrmCalendarBasedPeriodicEvent', label: 'Calendar (e.g. daily at 02:00)', attrs: ['time', 'dayOfWeek', 'dayOfWeekOccurrence', 'dayOfMonth', 'month', 'startTime', 'stopTime'], preset: { time: '02:00:00' } },
  { cls: 'BrmPeriodicEvent', label: 'Periodic (every N hours/days)', attrs: ['hours', 'days', 'weeks', 'minutes', 'startTime', 'stopTime'], preset: { hours: 24 } },
  { cls: 'BrmSingleEvent', label: 'Single (once)', attrs: ['scheduledTime'], preset: { scheduledTime: '' } },
]

function EventCreator({ schedDn, existing, onClose }: { schedDn: string; existing: string[]; onClose: () => void }) {
  const mom = useMom()
  const cs = useChangeset()
  const [t, setT] = useState(0)
  const spec = EVENT_TYPES[t]
  const c = mom.cls(`RcsBrM:${spec.cls}`) || mom.cls(mom.classOfDn(`${schedDn},${spec.cls}=1`))
  const [id, setId] = useState('1')
  const [vals, setVals] = useState<Record<string, any>>({ ...spec.preset })
  useEffect(() => { setVals({ ...EVENT_TYPES[t].preset }) }, [t])
  const defs = spec.attrs.map((a) => c?.attributes.find((x) => x.name === a)).filter(Boolean) as any[]
  const dn = `${schedDn},${spec.cls}=${id}`
  const clash = existing.includes(dn)
  const errs = defs.map((d) => [d.name, validate(d.type, vals[d.name] ?? null, !d.mandatory) || (d.mandatory && (vals[d.name] === '' || vals[d.name] === undefined) ? 'required' : null)])
  const bad = errs.some(([, e]) => e) || !id || clash
  const stage = () => {
    const attrs: Record<string, any> = {}
    for (const d of defs) if (vals[d.name] !== undefined && vals[d.name] !== null && vals[d.name] !== '') attrs[d.name] = vals[d.name]
    cs.add({ op: 'create', dn, attrs } as Change)
    cs.setOpen(true)
    onClose()
  }
  return (
    <Modal title="Add a node scheduler event" onClose={onClose} wide
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={bad} onClick={stage}><I.plus /> Stage event</button></>}>
      <div className="stack">
        <div className="bk-explain"><p>Events tell the node's own scheduler (BrmBackupScheduler) when to create a scheduled backup. Times are the node's local time. The event is staged in the changeset; nothing is written until you commit.</p></div>
        <div className="form-grid">
          <Field label="Event type"><select value={t} onChange={(e) => setT(Number(e.target.value))}>{EVENT_TYPES.map((x, i) => <option key={x.cls} value={i}>{x.label}</option>)}</select></Field>
          <Field label="Id" error={clash ? 'already exists' : null}><input className="mono" value={id} onChange={(e) => setId(e.target.value.replace(/[^A-Za-z0-9_-]/g, ''))} /></Field>
        </div>
        {!c ? <Spinner label="Loading model…" /> : (
          <div className="form-grid">
            {defs.map((d) => {
              const e = errs.find(([n]) => n === d.name)?.[1]
              return (
                <Field key={d.name} label={<span><span className="attr-name">{d.name}</span>{d.mandatory ? ' *' : ''}</span>} error={e as string | null} hint={(d.description || '').split('\n')[0].slice(0, 90)}>
                  <ValueEditor type={d.type} value={vals[d.name] ?? null} nillable={!d.mandatory} onChange={(v) => setVals({ ...vals, [d.name]: v })} />
                </Field>
              )
            })}
          </div>
        )}
        <div className="small muted mono">{shortDn(dn)}</div>
      </div>
    </Modal>
  )
}

function NodeSchedulerCard() {
  const bk = useBk()
  const cs = useChangeset()
  const toast = useToast()
  const g = useAsync<any>(() => api.get(`${API}/scheduler`), [bk.rev])
  const [manual, setManual] = useState(false)
  const [adding, setAdding] = useState(false)
  const d = g.data
  const stageAutoExport = async () => {
    try {
      const r = await api.get(`${API}/scheduler/auto-export?manual=${manual}`)
      for (const c of r.changes) cs.add({ op: c.op, dn: c.dn, attrs: c.attrs, note: c.note })
      cs.setOpen(true)
      toast.push('info', 'Auto-export staged: review the NETCONF preview in the changeset, then commit')
    } catch (e) { toast.push('error', errText(e)) }
  }
  if (!d) return <Card title="Node backup scheduler">{g.error ? <ErrorBox error={g.error} onRetry={g.reload} /> : <Spinner label="Reading from the node…" />}</Card>
  const s = d.scheduler
  return (
    <Card title="Node backup scheduler" meta="BrmBackupScheduler (runs on the node)">
      <div className="stack">
        <div className="bk-explain"><p>The node can create scheduled backups by itself, even when this manager is down. It keeps at most <span className="mono">maxStoredScheduledBackups</span> of them (separately from manual backups) and can push each one to an SFTP server.</p></div>
        <KV items={[
          ['State', <State v={s.adminState} />],
          ['Next scheduled backup', s.nextScheduledTime ? fmtTime(s.nextScheduledTime) : '—'],
          ['Most recent scheduled backup', s.mostRecentlyCreatedAutoBackup || '—'],
          ['Auto-export', <span className="row" style={{ gap: 6 }}>
            <StatusChip tone={s.autoExport === 'ENABLED' ? 'good' : 'neutral'} label={s.autoExport === 'ENABLED' ? 'enabled' : 'disabled'} />
            {d.points_here && <StatusChip tone="good" label="to this vault" />}
            {s.autoExport === 'ENABLED' && !d.points_here && s.autoExportUri && <span className="small muted mono">{s.autoExportUri}</span>}
          </span>],
          ['Encryption', s.enableEncryption ? `enabled (${s.encryptionMethod})` : 'disabled'],
        ]} />
        <div className={`callout ${d.points_here ? '' : 'warn'}`}>
          {d.points_here ? <I.checkCircle style={{ color: 'var(--good)' }} /> : <I.info style={{ color: 'var(--warning)' }} />}
          <div className="small" style={{ flex: 1 }}>
            {d.points_here
              ? <>Scheduled backups are auto-exported to this manager (<span className="mono">{d.vault_uri}</span>) and adopted into the vault.</>
              : <>Make the node push every scheduled backup to this manager's vault: sets <span className="mono">autoExport=ENABLED</span>, <span className="mono">autoExportUri</span> = <span className="mono">{d.vault_uri}</span> and the SFTP password. Staged as a changeset for review.</>}
            <label className="bk-toggle" style={{ marginTop: 6 }}><input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} /> also manual backups (BrmBackupManager auto-export{d.manager_points_here ? ', already set' : ''})</label>
          </div>
          <button className="btn sm" onClick={stageAutoExport}><I.zap /> {d.points_here ? 'Stage again' : 'Stage auto-export'}</button>
        </div>
        <AttrStager dn={s.dn} values={s} attrs={['adminState', 'scheduledBackupName', 'maxStoredScheduledBackups', 'housekeepingStrategy', 'autoExport', 'autoExportUri']} />
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>Events</h3>
          <button className="btn sm" onClick={() => setAdding(true)}><I.plus /> Add event</button>
        </div>
        {!d.events.length ? <div className="bk-muted-box small muted">No events: the node scheduler creates no backups.</div> : (
          <table className="t compact">
            <thead><tr><th>Event</th><th>When</th><th className="right" /></tr></thead>
            <tbody>
              {d.events.map((e: any) => (
                <tr key={e.dn}>
                  <td className="mono small">{e.class.replace('Brm', '')}={e.id}</td>
                  <td className="small">{describeEvent(e)}</td>
                  <td className="right"><button className="btn ghost sm icon" aria-label="Delete event" title="Stage deletion" onClick={() => { cs.add({ op: 'delete', dn: e.dn }); cs.setOpen(true) }}><I.trash /></button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {adding && <EventCreator schedDn={s.dn} existing={d.events.map((e: any) => e.dn)} onClose={() => setAdding(false)} />}
    </Card>
  )
}

function SchedulesTab() {
  return (
    <div className="grid cols-2" style={{ alignItems: 'start' }}>
      <PolicyCard />
      <NodeSchedulerCard />
    </div>
  )
}

// ======================================================================= safety
function SafetyTab() {
  const bk = useBk()
  const st = useAsync<any>(() => api.get(`${API}/node`), [bk.rev])
  const s = bk.status
  const fs = st.data?.failsafe || s?.failsafe || {}
  const rb = st.data?.rollback || s?.rollback || {}
  const active = String(fs.usageState || '').toUpperCase() === 'BUSY'
  const [post, setPost] = useState('NOP')
  const left = s?.failsafe?.timeRemaining ?? fs.timeRemaining
  const rbLeft = s?.rollback?.timeRemainingBeforeRollback ?? rb.timeRemainingBeforeRollback
  const activate = () => bk.open(
    <PlanDialog title="Activate the failsafe backup" url={`${API}/failsafe/activate`} confirmLabel="Activate failsafe" danger typeName="activate" onClose={bk.close} body={{}}
      confirmBody={<div>The countdown starts now ({fs.timeoutLength ?? '?'} s). If you do not deactivate it in time, the node <b>restores the failsafe backup and restarts</b>.</div>}
      intro={<div className="bk-danger"><h3><I.alertTri /> A countdown starts</h3><div className="bk-explain">
        The node creates a failsafe backup now and starts a <b>{fs.timeoutLength ?? '?'} second</b> countdown. Make your risky change, check that the node is still reachable and healthy, then <b>deactivate</b>. If the countdown ends first, the node restores the failsafe backup (restart, configuration replaced).
      </div></div>} />,
  )
  const deactivate = () => bk.open(
    <PlanDialog title="Deactivate the failsafe backup" url={`${API}/failsafe/deactivate`} confirmLabel="Deactivate" onClose={bk.close} body={{ postAction: post }}
      intro={<div className="bk-explain"><p>Stops the countdown and removes the failsafe backup: your change is kept. Post action: <b>{post}</b>.</p></div>} />,
  )
  const confirmRestore = () => bk.open(
    <PlanDialog title="Confirm the restore" url={`${API}/rollback/confirm`} confirmLabel="Confirm restore" onClose={bk.close} body={{}}
      intro={<div className="bk-explain"><p>Accepts the restored configuration and stops the rollback countdown. Without confirmation the node rolls back to the configuration it had before the restore.</p></div>} />,
  )
  return (
    <div className="stack">
      <div className="grid cols-2" style={{ alignItems: 'start' }}>
        <Card title="Failsafe backup" meta="BrmFailsafeBackup">
          <div className="stack">
            <div className="bk-explain">
              <p>Use it around a risky change (transport, IP, security): <b>activate</b> before the change, <b>deactivate</b> once you have checked that the node is still reachable. If the change cuts you off, the node restores itself automatically when the countdown ends.</p>
            </div>
            {active ? (
              <div className="bk-danger">
                <h3><I.alertOct /> Failsafe is active</h3>
                <div className="bk-countdown">{left ?? '—'} s</div>
                <div className="small muted">until the node restores <span className="mono">{fs.backupName || 'the failsafe backup'}</span> and restarts</div>
              </div>
            ) : <KV items={[['State', <State v={fs.usageState} />], ['Countdown length', `${fs.timeoutLength ?? '—'} s`], ['Failsafe backup', fs.backupName || '—']]} />}
            {fs.progressReport && <ProgressView p={fs.progressReport} />}
            <div className="row">
              {!active && <button className="btn danger" disabled={!!s?.running} onClick={activate}><I.zap /> Activate failsafe…</button>}
              {active && (
                <>
                  <select value={post} onChange={(e) => setPost(e.target.value)} aria-label="Post action" style={{ width: 'auto' }}>
                    <option value="NOP">Keep the restore escalation list (NOP)</option>
                    <option value="CLEAR_LIST">Clear the restore escalation list</option>
                    <option value="ADD_BACKUP_TO_LIST">Put the failsafe backup in the escalation list</option>
                  </select>
                  <button className="btn primary" onClick={deactivate}><I.check /> Deactivate…</button>
                </>
              )}
            </div>
            {st.data && <AttrStager dn={fs.dn} values={fs} attrs={['timeoutLength']} hint="Seconds before the failsafe restores (1-86400)." />}
          </div>
        </Card>
        <Card title="Rollback at restore" meta="BrmRollbackAtRestore">
          <div className="stack">
            <div className="bk-explain">
              <p>When <span className="mono">timeAllowedBeforeRollback</span> is set, every restore must be <b>confirmed</b> within that many seconds. Without confirmation the node rolls back to the configuration it had before the restore, which protects against a backup that leaves the node unreachable. Empty means off.</p>
            </div>
            {rbLeft ? (
              <div className="bk-danger">
                <h3><I.alertOct /> Restore not confirmed</h3>
                <div className="bk-countdown">{rbLeft} s</div>
                <div className="small muted">until the node rolls back to the configuration before the restore</div>
                <div style={{ marginTop: 10 }}><button className="btn primary" onClick={confirmRestore}><I.check /> Confirm restore…</button></div>
              </div>
            ) : <KV items={[['Rollback timer', rb.timeAllowedBeforeRollback ? `${rb.timeAllowedBeforeRollback} s` : 'off'], ['Pending confirmation', 'none']]} />}
            {st.data && <AttrStager dn={rb.dn} values={rb} attrs={['timeAllowedBeforeRollback']} hint="Seconds to confirm a restore; empty disables the rollback." />}
          </div>
        </Card>
      </div>
      <Card title="Restore history">
        <KV items={[
          ['Last restored (node)', st.data?.labels?.lastRestoredBackup || '—'],
          ['Last restore by this manager', s?.last_restore ? `${s.last_restore.name}: ${s.last_restore.state}${s.last_restore.resultInfo ? ` (${s.last_restore.resultInfo})` : ''} · ${fmtTime(s.last_restore.ts)} by ${s.last_restore.user}` : '—'],
          ['Restore escalation list', st.data?.labels?.restoreEscalationList?.join(', ') || '—'],
        ]} />
      </Card>
    </div>
  )
}

// ======================================================================= manager backup
function ManagerTab() {
  const info = useAsync<any>(() => api.get(`${API}/manager-archive/info`), [])
  const [vault, setVault] = useState(false)
  const toast = useToast()
  const d = info.data
  const get = () => {
    download(`${API}/manager-archive?vault=${vault}`)
    toast.push('info', 'Building the archive; the download starts when it is ready')
  }
  return (
    <div className="grid cols-2" style={{ alignItems: 'start' }}>
      <Card title="Download a backup of this manager">
        <div className="stack">
          <div className="bk-danger">
            <h3><I.key /> Sensitive file</h3>
            <div className="bk-explain">The archive contains the key that decrypts the stored node passwords (<span className="mono">.devkey</span>) together with the encrypted passwords, the session signing secret and the SFTP password. Anyone holding it can recover the node credentials: keep it offline or encrypted.</div>
          </div>
          <div className="bk-check">
            {['Device registry and manager settings', 'Keys and secrets (.devkey, .secret, .sftp, SFTP host key)', 'Each device database: change journal, events, PM samples, vault index (consistent SQLite copy)', 'Configuration snapshots', 'Vault metadata (and optionally the backup files)', 'README with the restore procedure, MANIFEST with sha256 of every file'].map((t) => (
              <React.Fragment key={t}><I.check /><span>{t}</span></React.Fragment>
            ))}
          </div>
          {d && (
            <KV items={[
              ['Devices included', d.included.map((x: string) => d.names?.[x] ? `${d.names[x]} (${x})` : x).join(', ') || 'none'],
              ['Databases', fmtBytes(d.sizes.db)], ['Snapshots', fmtBytes(d.sizes.snapshots)], ['Vault files', fmtBytes(d.sizes.vault)],
            ]} />
          )}
          {d?.partial && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">You are not logged in to every device: only the devices of this session are included ({d.included.length} of {d.devices.length}). Log in to the others for a full backup.</div></div>}
          <label className="bk-toggle"><input type="checkbox" checked={vault} onChange={(e) => setVault(e.target.checked)} /> Include the vault backup files{d ? ` (${fmtBytes(d.sizes.vault)})` : ''}</label>
          <div><button className="btn primary" onClick={get}><I.download /> Download manager backup (.tar.gz)</button></div>
        </div>
      </Card>
      <Card title="Restoring the manager">
        <div className="bk-explain">
          <p>A manual procedure (also in <span className="mono">README.txt</span> inside the archive):</p>
          <ol>
            <li>Stop the manager: <span className="mono">docker stop easyelementmanager</span></li>
            <li>Move the current data aside: <span className="mono">mv data data.before-restore</span></li>
            <li>Extract and put the data in place: <span className="mono">tar -xzf easyelementmanager-backup-*.tar.gz && mv easyelementmanager-backup/data ./data</span></li>
            <li>Permissions: <span className="mono">chmod 600 data/.devkey data/.secret data/.sftp data/devices.json</span></li>
            <li>Start it again: <span className="mono">docker compose up -d</span>, then log in to each device.</li>
            <li>Without vault files, copy them back into <span className="mono">data/transfer/&lt;device&gt;/backups/vault/</span> and use Vault → Rescan, then Verify.</li>
          </ol>
          <p className="small muted">The MOM model cache, raw PM files and log exports are not included; they are fetched from the node again.</p>
        </div>
      </Card>
    </div>
  )
}
