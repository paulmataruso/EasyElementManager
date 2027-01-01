// Tasks: common configuration changes as step-by-step wizards. Backend: /api/tasks (backend/app/tasks.py).
// Every run takes a backup first (unless its plan says why not: plan.skip_backup), applies the change in journaled transactions, verifies it and offers undo.
// The user picks targets and values from lists built from the node's model: nobody types a DN.
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, q } from '../api'
import { AttrDocCard, DocHover } from '../components/Doc'
import { ago, CopyBtn, Empty, ErrorBox, fmtTime, SearchBox, Spinner, StatusChip, useAsync, useConfirm } from '../components/ui'
import { I } from '../icons'
import { PowerSlider } from '../components/Power'
import { errText, shortDn, useEvents, useMom, useToast } from '../store'
import '../styles/backups.css'
import '../styles/tasks.css'

const API = '/api/tasks'

// ======================================================================= types
type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'info' | 'neutral'
type Disruption = 'none' | 'service' | 'connection'
type TaskMeta = {
  id: string; title: string; category: string; purpose: string; disruption: Disruption; target_label: string | null
  keywords: string; headline: boolean; applicable: boolean; why: string | null
}
type Opt = {
  value: any; label: string; sub?: string; state?: { text: string; tone: Tone }; tags?: string[]; disabled?: boolean; why?: string
  /** shown under the field while this option is selected (e.g. the fitted SFP module cannot run this speed) */
  hint?: string; hint_tone?: 'warn' | 'danger'
  hide_if?: { key: string; eq?: any }
}
type FieldDef = {
  key: string; label: string; kind: string; value: any; current?: any; min?: number; max?: number; ranges?: number[][]
  options?: Opt[]; required?: boolean; help?: string; notes?: string[]; doc?: { q: string; attr: string }; unit?: string
  maxlen?: number; placeholder?: string; pattern?: string; group?: string; role?: string; model_help?: string
  show_if?: ShowIf | ShowIf[]; power?: boolean; model_default?: any
  hw_max?: number | null; hw_what?: string     // power fields: the radio's hardware limit (mW) and what it is
  rows?: Opt[]; pairs?: Record<string, PairInfo>
}
type PairInfo = { disabled: string | null; now: string | null; rel: string | null; creates: string[] }
type FeatureRow = {
  key: string; name: string; why: string; required: boolean; state: string; tone: Tone; action: string; field: string
  offer: boolean; offer_default?: boolean; activate: boolean; licenses: boolean; usable: boolean
  licence?: string | null; feature?: string | null; service?: string | null
}
type Group = { key: string; title: string; sub?: string | null; advanced?: boolean }
type ShowIf = { key: string; eq?: any; ne?: any }
type Form = {
  task: TaskMeta; target: string | null; targets: { label: string; help?: string; options: Opt[] } | null
  fields: FieldDef[]; groups: Group[] | null; intro: { label: string; value: string }[]
  concept?: string[]
  dry_lock: boolean; mgmt_host?: string; stale?: string[]
}
type DiffAttr = { name: string; old: any; new: any }
type DiffItem = { dn: string; label: string; op: 'set' | 'create' | 'delete' | 'action'; phase: string; action?: string; attrs: DiffAttr[] }
type Phase = { key: string; title: string; kind: 'edit' | 'action' | 'check' | 'fixup'; role: string; changes?: any[]; cut?: boolean }
type Plan = {
  task: string; title: string; target: string | null; summary: string; phases: Phase[]; diff: DiffItem[]
  warnings: { level: 'warn' | 'danger'; text: string }[]; errors: { text: string; field: string | null }[]; notes: string[]
  locks: { dn: string; label: string; from: string; why: string }[]; disruption: Disruption; connection: boolean
  confirm_text: string | null; post: { device_host?: string; verify_host?: string }; layout: any; stale: string[]; signature: string
  derived?: { label: string; value: string; why: string }[]
  features?: FeatureRow[]
  /** typed confirmation of a disruptive change that does not move this manager's connection (a software activation) */
  confirm_box?: { title: string; text: string[] } | null
  preview?: { key: string; title: string; kind: string; xml?: string; moshell?: string[]; error?: string }[]
  backup: { name: string; label: string; dry_lock: boolean; room?: any; blocked?: string | null; autodelete?: string | null; busy?: string | null; error?: string; skip?: string }
  confirmed_commit: { supported: boolean; known: boolean; text: string }; order: string[]; mgmt_host: string
}
type Step = { key: string; label: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; info?: string | null }
type Job = { id: string; title: string; state: 'running' | 'done' | 'failed'; steps: Step[]; error?: string | null; result?: any; started: number; finished?: number | null; user?: string }
type Run = {
  id: string; task: string; title: string; target: string | null; dry: boolean; user?: string; summary: string; disruption: Disruption
  started: number; finished?: number; state: string; backup?: { name: string; id: string } | null; vault?: string | null
  journal: { jid: number; phase: string; role: string; ok: boolean }[]; error?: string | null; undoable?: boolean; undone_by?: string
  undo_of?: string; recorded?: { phase: string; title: string; xml: string }[] | null; post?: { device_host?: string }
  no_backup?: string | null
}
type Catalog = { tasks: TaskMeta[]; categories: string[]; dry_lock: boolean; confirmed_commit: Plan['confirmed_commit']; runs: Run[] }

const DISRUPTION: Record<Disruption, { label: string; tone: Tone; text: string }> = {
  none: { label: 'No traffic impact', tone: 'good', text: 'Does not affect traffic.' },
  service: { label: 'Affects service', tone: 'warning', text: 'Cells or traffic are affected while it is applied.' },
  connection: { label: 'May cut this connection', tone: 'critical', text: 'Can cut this manager off the node if a value is wrong.' },
}
const CAT_ICON: Record<string, keyof typeof I> = {
  'Network moves': 'network', 'Transport and IP': 'network', 'Core network (S1)': 'server', 'LTE cells': 'radio', 'NR cells': 'radio', System: 'settings',
  'Neighbours, CA and EN-DC': 'layers', 'NR core and neighbours': 'server', 'NR site': 'package',
}

// ======================================================================= helpers
function fmt(v: any): string {
  if (v === null || v === undefined || v === '') return 'unset'
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (Array.isArray(v)) return v.length ? v.map(fmt).join(', ') : 'empty'
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}=${fmt(x)}`).join(', ')
  return shortDn(String(v))
}
function visible(f: { show_if?: FieldDef['show_if'] }, vals: Record<string, any>): boolean {
  const s = f.show_if
  if (!s) return true
  if (Array.isArray(s)) return s.every((x) => visible({ show_if: x }, vals))
  const v = vals[s.key]
  if ('eq' in s) return v === s.eq
  if ('ne' in s) return v !== s.ne && v !== undefined && v !== null && v !== ''
  return true
}
function localError(f: FieldDef, v: any): string | null {
  const empty = v === null || v === undefined || v === ''
  if (empty) return f.required === false || f.kind === 'bool' || f.kind === 'list' ? null : null
  if (f.kind === 'int') {
    if (!/^-?\d+$/.test(String(v).trim())) return 'Must be a whole number.'
    const n = Number(v)
    if (f.ranges && f.ranges.length > 1 && !f.ranges.some((r) => n >= r[0] && n <= r[1])) return 'Allowed: ' + f.ranges.map((r) => r[0] === r[1] ? r[0] : `${r[0]}–${r[1]}`).join(', ')
    if (f.min !== undefined && n < f.min) return `At least ${f.min}.`
    if (f.max !== undefined && n > f.max) return `At most ${f.max}.`
  }
  if (f.kind === 'ip' && !/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(String(v).trim())) return 'Not an IPv4 address (like 10.0.2.55).'
  if (f.kind === 'cidr' && !/^\d+\.\d+\.\d+\.\d+(\/\d{1,2})?$/.test(String(v).trim())) return 'A network like 10.0.60.0/24.'
  if (f.maxlen && String(v).length > f.maxlen) return `At most ${f.maxlen} characters.`
  if (f.pattern && !new RegExp(f.pattern).test(String(v))) return 'Not in the expected format.'
  return null
}
function rangeHint(f: FieldDef): string | null {
  if (f.kind !== 'int') return null
  if (f.ranges && f.ranges.length > 1) return 'Allowed ' + f.ranges.map((r) => `${r[0]}–${r[1]}`).join(', ') + (f.unit ? ` ${f.unit}` : '')
  if (f.min !== undefined && f.max !== undefined) return `Range ${f.min}–${f.max}` + (f.unit ? ` ${f.unit}` : '')
  return null
}
function powerHint(v: any): string | null {
  const n = Number(v)
  if (!isFinite(n) || n <= 0) return null
  return `${(n / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} W · ${(10 * Math.log10(n)).toFixed(1)} dBm`
}
function jobTone(s: string): Tone { return s === 'done' ? 'good' : s === 'failed' ? 'critical' : 'info' }
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s)

// ======================================================================= page
export default function Tasks() {
  const [sp, setSp] = useSearchParams()
  const tid = sp.get('task')
  const open = (id: string | null, extra: Record<string, string> = {}) =>
    setSp(() => { const n = new URLSearchParams(); if (id) n.set('task', id); for (const [k, v] of Object.entries(extra)) n.set(k, v); return n })
  return tid ? <Wizard key={tid + (sp.get('run') || '')} tid={tid} runId={sp.get('run')} initialTarget={sp.get('target')} onClose={() => open(null)} />
    : <CatalogPage onOpen={(id) => open(id)} onRun={(r) => open(r.task, { run: r.id })} />
}

// ======================================================================= catalog
function CatalogPage({ onOpen, onRun }: { onOpen: (id: string) => void; onRun: (r: Run) => void }) {
  const cat = useAsync<Catalog>(() => api.get(API), [])
  const [s, setS] = useState('')
  const d = cat.data
  const words = s.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const match = (t: TaskMeta) => !words.length || words.every((w) => `${t.title} ${t.purpose} ${t.category} ${t.keywords}`.toLowerCase().includes(w))
  const tasks = (d?.tasks || []).filter(match)
  const groups = (d?.categories || []).map((c) => ({ c, items: tasks.filter((t) => t.category === c) })).filter((g) => g.items.length)
  return (
    <div className="page tsk-page">
      <div className="page-head">
        <div>
          <h1>Tasks</h1>
          <div className="sub">Common changes as guided steps. Every run backs up the node first, checks the result and can be undone.</div>
        </div>
        <div className="grow" />
        <div className="tsk-search"><SearchBox value={s} onChange={setS} placeholder="Search tasks" /></div>
      </div>
      <div className="stack">
        {d?.dry_lock && (
          <div className="callout"><I.lock style={{ color: 'var(--info)' }} /><div className="small">
            <b>Dry-run lock is active</b> on this manager (test mode): real task runs skip the backup step. Rehearsals work as usual.
          </div></div>
        )}
        {cat.error && <ErrorBox error={cat.error} onRetry={cat.reload} />}
        {!d && cat.loading && <Spinner label="Reading the node's configuration…" />}
        {groups.map((g) => <CategoryTable key={g.c} cat={g.c} items={g.items} onOpen={onOpen} />)}
        {d && !groups.length && <Empty>No task matches “{s}”.</Empty>}
        {d && <History runs={d.runs} onOpen={onRun} />}
      </div>
    </div>
  )
}

function CategoryTable({ cat, items, onOpen }: { cat: string; items: TaskMeta[]; onOpen: (id: string) => void }) {
  const avail = items.filter((t) => t.applicable).length
  return (
    <section className="tsk-group" aria-label={cat}>
      <h2 className="tsk-group-h">{React.createElement(I[CAT_ICON[cat] || 'wand'])}{cat}<span className="faint small">{avail} of {items.length} available</span></h2>
      <div className="tsk-table-wrap">
        <table className="tsk-table">
          <thead>
            <tr><th className="tsk-th-tog" aria-hidden="true" /><th>Task</th><th className="tsk-th-what">What it does</th><th className="tsk-th-impact">Impact</th></tr>
          </thead>
          <tbody>
            {items.map((t) => <TaskRow key={t.id} t={t} onOpen={() => onOpen(t.id)} />)}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function TaskRow({ t, onOpen }: { t: TaskMeta; onOpen: () => void }) {
  const [open, setOpen] = useState(false)
  const [concept, setConcept] = useState<string[] | null>(null)
  const [loading, setLoading] = useState(false)
  const dz = DISRUPTION[t.disruption]
  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next && concept === null && !loading) {
      setLoading(true)
      api.get(`${API}/${t.id}/form?${q({ target: null })}`)
        .then((f: Form) => setConcept(f.concept?.length ? f.concept : []))
        .catch(() => setConcept([]))
        .finally(() => setLoading(false))
    }
  }
  const launch = (e: React.MouseEvent) => { e.stopPropagation(); if (t.applicable) onOpen() }
  return (
    <>
      <tr className={`tsk-row ${open ? 'open' : ''} ${t.applicable ? '' : 'na'}`} onClick={toggle}
        aria-expanded={open} tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } }}>
        <td className="tsk-row-tog"><I.chevron className="tsk-chev" /></td>
        <td className="tsk-row-title"><b>{t.title}</b></td>
        <td className="tsk-row-what">{t.purpose}</td>
        <td className="tsk-row-impact">
          {t.applicable
            ? <StatusChip tone={dz.tone} label={dz.label} />
            : <span className="tsk-na-tag"><I.minusCircle /> Not applicable</span>}
        </td>
      </tr>
      {open && (
        <tr className="tsk-detail-row">
          <td aria-hidden="true" />
          <td colSpan={3}>
            <div className="tsk-detail">
              <p className="tsk-detail-purpose">{t.purpose}</p>
              {loading && <div className="tsk-detail-loading muted small"><Spinner label="Reading the node…" /></div>}
              {concept && concept.length > 0 && (
                <div className="tsk-detail-how">
                  <div className="tsk-detail-h"><I.info /> How this works</div>
                  {concept.map((p, i) => <p key={i}>{p}</p>)}
                </div>
              )}
              <dl className="tsk-detail-meta kv">
                <dt>Impact</dt><dd>{dz.text}</dd>
                <dt>Scope</dt><dd>{t.target_label ? `You choose what to change (${t.target_label.replace(/\?$/, '')})` : 'Applies to the whole node.'}</dd>
                {!t.applicable && t.why && (<><dt>Not available</dt><dd>{t.why}</dd></>)}
              </dl>
              <div className="tsk-detail-act">
                <button type="button" className="btn primary" disabled={!t.applicable} onClick={launch}>
                  Open this task <I.chevron className="tsk-fwd" />
                </button>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  )
}

function History({ runs, onOpen }: { runs: Run[]; onOpen: (r: Run) => void }) {
  if (!runs.length) return null
  return (
    <section className="card tsk-history">
      <div className="card-head"><h2>Recent task runs</h2><span className="meta">rehearsals and real runs on this device</span></div>
      <div className="card-body flush">
        <ul className="tsk-runs">
          {runs.map((r) => (
            <li key={r.id}>
              <button type="button" className="tsk-run" onClick={() => onOpen(r)}>
                <span className="tsk-run-main">
                  <b>{r.title}</b>
                  <span className="muted small">{r.summary}</span>
                </span>
                <span className="tsk-run-meta">
                  {r.dry ? <span className="pill">Rehearsal</span> : <span className="pill">Real run</span>}
                  <StatusChip tone={jobTone(r.state)} label={cap(r.state)} />
                  {r.undone_by && <span className="pill">Undone</span>}
                  <span className="faint small" title={fmtTime(r.started)}>{ago(r.started)}{r.user ? ` · ${r.user}` : ''}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

// ======================================================================= wizard
type WStep = 'target' | 'values' | 'review' | 'run' | 'result'
const STEP_LABEL: Record<WStep, string> = { target: 'Choose what to change', values: 'Enter the new values', review: 'Review', run: 'Run', result: 'Result' }

function Wizard({ tid, runId, initialTarget, onClose }: { tid: string; runId: string | null; initialTarget?: string | null; onClose: () => void }) {
  const toast = useToast()
  const confirm = useConfirm()
  const [target, setTarget] = useState<string | null>(null)
  const [form, setForm] = useState<Form | null>(null)
  const [formErr, setFormErr] = useState<string | null>(null)
  const [vals, setVals] = useState<Record<string, any>>({})
  const [step, setStep] = useState<WStep>('values')
  const [plan, setPlan] = useState<Plan | null>(null)
  const [planning, setPlanning] = useState(false)
  const [planErr, setPlanErr] = useState<string | null>(null)
  const [job, setJob] = useState<Job | null>(null)
  const [run, setRun] = useState<Run | null>(null)
  const [dryRun, setDryRun] = useState(true)
  const [touched, setTouched] = useState(false)
  const seq = useRef(0)

  // ---- load the form (and the targets)
  const loadForm = async (t: string | null, fallback = false) => {
    setFormErr(null)
    try {
      const f: Form = await api.get(`${API}/${tid}/form?${q({ target: t })}`)
      setForm(f)
      if (f.targets && !f.target) {
        setStep('target')
      } else {
        const v: Record<string, any> = {}
        for (const x of f.fields) v[x.key] = x.value ?? (x.kind === 'bool' ? false : '')
        setVals(v)
        setStep('values')
      }
    } catch (e) {
      // a deep link (?target=) to a target that is no longer valid: ask for the target instead
      if (fallback) { setTarget(null); return loadForm(null) }
      setFormErr(errText(e))
    }
  }
  useEffect(() => {
    if (runId) {
      api.get(`${API}/runs/${runId}`).then((r) => {
        setRun(r.run); setJob(r.job); setDryRun(!!r.run.dry); setTarget(r.run.target)
        setStep(r.job?.state === 'running' ? 'run' : 'result')
        api.get(`${API}/${tid}/form?${q({ target: r.run.target })}`).then(setForm).catch(() => {})
      }).catch((e) => setFormErr(errText(e)))
    } else if (initialTarget) {
      setTarget(initialTarget)
      loadForm(initialTarget, true)
    } else loadForm(null)
  }, [tid, runId])

  // ---- live check of the values (debounced plan call): inline validation from the server
  const check = async (v: Record<string, any>, quiet = true): Promise<Plan | null> => {
    const my = ++seq.current
    setPlanning(true)
    try {
      const p: Plan = await api.post(`${API}/${tid}/plan`, { target, values: v })
      if (my === seq.current) { setPlan(p); setPlanErr(null) }
      return p
    } catch (e) {
      if (my === seq.current) { setPlan(null); setPlanErr(errText(e)) }
      if (!quiet) toast.push('error', errText(e))
      return null
    } finally {
      if (my === seq.current) setPlanning(false)
    }
  }
  useEffect(() => {
    if (step !== 'values' || !form || !touched) return
    const t = setTimeout(() => check(vals), 700)
    return () => clearTimeout(t)
  }, [vals, step, touched])
  useEffect(() => {   // a first, quiet check when the values step opens: lists the licences and features up front
    if (step === 'values' && form && !touched && !runId) check(vals)
  }, [form, step])

  // ---- follow the job
  useEvents((ev: any) => {
    if (ev?.type === 'backup' && ev.job && job && ev.job.id === job.id) setJob(ev.job)
  })
  useEffect(() => {
    if (!job || job.state !== 'running') return
    const t = setInterval(() => {
      api.get(`${API}/runs/${job.id}`).then((r) => { if (r.job) setJob(r.job); setRun(r.run) }).catch(() => {})
    }, 1200)
    return () => clearInterval(t)
  }, [job?.id, job?.state])
  useEffect(() => {
    if (job && job.state !== 'running' && step === 'run') {
      api.get(`${API}/runs/${job.id}`).then((r) => { setRun(r.run); if (r.job) setJob(r.job) }).catch(() => {})
      setStep('result')
    }
  }, [job?.state])

  const meta = form?.task
  const hasTargets = !!form?.targets
  const steps: WStep[] = [...(hasTargets ? ['target' as WStep] : []), 'values', 'review', 'run', 'result']
  const idx = steps.indexOf(step)

  const chooseTarget = async (t: string) => {
    setTarget(t); setPlan(null); setTouched(false)
    try {
      const f: Form = await api.get(`${API}/${tid}/form?${q({ target: t })}`)
      setForm(f)
      const v: Record<string, any> = {}
      for (const x of f.fields) v[x.key] = x.value ?? (x.kind === 'bool' ? false : '')
      setVals(v)
      setStep('values')
    } catch (e) { toast.push('error', errText(e)) }
  }
  const toReview = async () => {
    const p = await check(vals, false)
    setTouched(true)
    if (p && !p.errors.length) setStep('review')
  }
  const start = async (dry: boolean, confirmText: string, allowAutodelete: boolean) => {
    if (!plan) return
    if (!dry && plan.disruption !== 'none') {
      const ok = await confirm({
        title: plan.connection ? 'Run a change that can cut this connection?' : 'Run this change on the node?',
        body: <div className="stack" style={{ gap: 8 }}><div>{plan.summary}</div><div className="muted small">{DISRUPTION[plan.disruption].text} {plan.backup.skip ? `No backup: ${plan.backup.skip}` : 'A backup is taken first.'}</div></div>,
        confirm: 'Run task', danger: plan.disruption === 'connection' || !!plan.confirm_box,
      })
      if (!ok) return
    }
    try {
      const r = await api.post(`${API}/${tid}/run`, { target, values: vals, dry, signature: plan.signature, confirm: confirmText, allow_autodelete: allowAutodelete })
      setJob(r.job); setRun(r.run); setDryRun(dry); setStep('run')
    } catch (e) { toast.push('error', errText(e)) }
  }
  const undo = async (dry: boolean) => {
    if (!run) return
    if (!dry) {
      const ok = await confirm({ title: 'Undo this task?', body: <div className="stack" style={{ gap: 8 }}><div>The previous values are put back in the same order, with locks where the change needed them. A backup is taken first.</div><div className="muted small">{run.summary}</div></div>, confirm: 'Undo', danger: true })
      if (!ok) return
    }
    try {
      const r = await api.post(`${API}/runs/${run.id}/undo`, { dry })
      setJob(r.job); setRun(r.run); setDryRun(dry); setStep('run')
    } catch (e) { toast.push('error', errText(e)) }
  }

  return (
    <div className="page tsk-page">
      <div className="page-head tsk-head">
        <button className="btn ghost" onClick={onClose}><I.chevron className="tsk-back" /> All tasks</button>
        <div className="tsk-head-title">
          <h1>{meta?.title || run?.title || 'Task'}</h1>
          {meta && <div className="sub">{meta.purpose}</div>}
        </div>
        <div className="grow" />
        {meta?.applicable && <StatusChip tone={DISRUPTION[plan?.disruption || meta.disruption].tone} label={DISRUPTION[plan?.disruption || meta.disruption].label} />}
      </div>
      {formErr && <ErrorBox error={formErr} onRetry={() => loadForm(target)} />}
      {meta && !meta.applicable && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div>Not applicable on this node: {meta.why}</div></div>}
      {!form && !formErr && !run && <Spinner label="Reading the current configuration…" />}
      {(form?.task.applicable || run) && (
        <div className="tsk-wiz">
          <nav className="tsk-rail" aria-label="Steps">
            {steps.map((s, i) => (
              <div key={s} className={`tsk-rail-step ${s === step ? 'on' : ''} ${i < idx ? 'done' : ''}`} aria-current={s === step ? 'step' : undefined}>
                <span className="tsk-num">{i < idx ? <I.check /> : i + 1}</span>
                <span>{STEP_LABEL[s]}</span>
              </div>
            ))}
          </nav>
          <div className="tsk-main">
            {step === 'target' && form?.targets && (
              <TargetStep t={form.targets} value={target} onPick={chooseTarget} />
            )}
            {step === 'values' && form && (
              <ValuesStep form={form} vals={vals} plan={touched ? plan : null} planErr={touched ? planErr : null} checking={planning}
                features={plan?.features || null} featErrs={plan?.errors || []}
                onChange={(k, v) => { setVals((cur) => ({ ...cur, [k]: v })); setTouched(true) }}
                onBack={hasTargets ? () => setStep('target') : undefined} onNext={toReview} />
            )}
            {step === 'review' && plan && (
              <ReviewStep plan={plan} dryLock={!!form?.dry_lock} onBack={() => setStep('values')} onStart={start} />
            )}
            {(step === 'run' || step === 'result') && job && (
              <RunStep job={job} run={run} dry={dryRun} plan={plan} done={step === 'result'}
                onAgain={plan ? () => setStep('review') : undefined} onUndo={undo} onClose={onClose} />
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ======================================================================= step 1: target
function TargetStep({ t, value, onPick }: { t: NonNullable<Form['targets']>; value: string | null; onPick: (v: string) => void }) {
  const [s, setS] = useState('')
  const words = s.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const opts = t.options.filter((o) => !words.length || words.every((w) => `${o.label} ${o.sub || ''} ${(o.tags || []).join(' ')}`.toLowerCase().includes(w)))
  return (
    <div className="stack">
      <div className="tsk-step-head"><h2>{t.label}</h2>{t.help && <span className="muted small">{t.help}</span>}</div>
      {t.options.length > 8 && <SearchBox value={s} onChange={setS} placeholder={`Filter ${t.options.length} items`} autoFocus />}
      {!t.options.length && <Empty>Nothing on this node can be changed with this task.</Empty>}
      <div className="tsk-choices" role="radiogroup" aria-label={t.label}>
        {opts.slice(0, 80).map((o) => <Choice key={String(o.value)} o={o} on={value === o.value} onPick={() => onPick(o.value)} />)}
      </div>
      {opts.length > 80 && <div className="muted small">{opts.length - 80} more: narrow the filter.</div>}
    </div>
  )
}

function Choice({ o, on, onPick, compact }: { o: Opt; on: boolean; onPick: () => void; compact?: boolean }) {
  return (
    <button type="button" role="radio" aria-checked={on} disabled={o.disabled} className={`tsk-choice ${on ? 'on' : ''} ${compact ? 'compact' : ''}`}
      onClick={onPick} title={o.disabled ? o.why : undefined}>
      <span className="tsk-radio" aria-hidden="true" />
      <span className="tsk-choice-body">
        <span className="tsk-choice-top"><b>{o.label}</b>{o.state && <StatusChip tone={o.state.tone} label={o.state.text} />}</span>
        {o.sub && <span className="tsk-choice-sub">{o.sub}</span>}
        {(o.tags?.length || o.disabled) && (
          <span className="tsk-tags">
            {o.tags?.map((x) => <span key={x} className="pill">{x}</span>)}
            {o.disabled && <span className="tsk-why">{o.why}</span>}
          </span>
        )}
      </span>
    </button>
  )
}

// ======================================================================= step 2: values
function ValuesStep({ form, vals, plan, planErr, checking, features, featErrs, onChange, onBack, onNext }: {
  form: Form; vals: Record<string, any>; plan: Plan | null; planErr: string | null; checking: boolean
  features: FeatureRow[] | null; featErrs: Plan['errors']
  onChange: (k: string, v: any) => void; onBack?: () => void; onNext: () => void
}) {
  const errs: Record<string, string> = {}
  const general: string[] = []
  for (const e of plan?.errors || []) {
    if (e.field?.startsWith('feat.') && features?.some((r) => r.field === e.field)) continue
    if (e.field && !errs[e.field]) errs[e.field] = e.text
    else if (!e.field) general.push(e.text)
  }
  const shown = form.fields.filter((f) => visible(f, vals))
  const local = Object.fromEntries(shown.map((f) => [f.key, localError(f, vals[f.key])]))
  const anyLocal = Object.values(local).some(Boolean)
  const groups = form.groups?.filter((g) => !g.advanced) || null
  const adv = form.groups?.filter((g) => g.advanced && shown.some((f) => f.group === g.key)) || []
  const advKeys = new Set(adv.map((g) => g.key))
  const advChanged = shown.filter((f) => f.group && advKeys.has(f.group) && String(vals[f.key] ?? '') !== String(f.value ?? '')).length
  const advErr = shown.some((f) => f.group && advKeys.has(f.group) && (local[f.key] || errs[f.key]))
  const [advOpen, setAdvOpen] = useState(false)
  useEffect(() => { if (advErr) setAdvOpen(true) }, [advErr])   // a problem in there opens it; fixing it does not close it
  const renderF = (f: FieldDef) => <FieldInput key={f.key} f={f} value={vals[f.key]} vals={vals} error={local[f.key] || errs[f.key] || null}
    adv={!!f.group && advKeys.has(f.group)} onChange={(v) => onChange(f.key, v)} />
  return (
    <div className="stack">
      {form.target && form.targets && (
        <div className="tsk-target-line muted small">Changing <b>{form.targets.options.find((o) => o.value === form.target)?.label || shortDn(form.target)}</b></div>
      )}
      {(form.concept?.length ?? 0) > 0 && (
        <aside className="tsk-concept" aria-label="How this works">
          <div className="tsk-concept-h"><I.info /> <b>How this works</b></div>
          {form.concept!.map((para, i) => <p key={i}>{para}</p>)}
        </aside>
      )}
      {form.intro?.length > 0 && (
        <div className="tsk-now">
          <div className="tsk-now-h">Now on the node</div>
          <dl className="kv">{form.intro.map((r, i) => <React.Fragment key={i}><dt>{r.label}</dt><dd>{r.value}</dd></React.Fragment>)}</dl>
        </div>
      )}
      {!!features?.length && <FeaturesPanel rows={features} vals={vals} errs={featErrs} onChange={onChange} />}
      {groups?.length ? (
        <>
          <div className="tsk-planes">
            {groups.filter((g) => shown.some((f) => f.group === g.key)).map((g) => (
              <section key={g.key} className="tsk-plane" aria-label={g.title}>
                <div className="tsk-plane-head"><b>{g.title}</b>{g.sub && <span className="muted small">{g.sub}</span>}</div>
                <div className="tsk-fields">{shown.filter((f) => f.group === g.key).map(renderF)}</div>
              </section>
            ))}
          </div>
          <div className="tsk-fields">{shown.filter((f) => !f.group).map(renderF)}</div>
        </>
      ) : (
        <div className="tsk-fields">{shown.filter((f) => !f.group || !advKeys.has(f.group)).map(renderF)}</div>
      )}
      {adv.length > 0 && (
        <details className="tsk-adv" open={advOpen} onToggle={(e) => setAdvOpen((e.currentTarget as HTMLDetailsElement).open)}>
          <summary>
            <I.settings /> <b>Advanced settings</b>
            <span className="muted small">{advChanged ? `${advChanged} changed` : 'the node\'s current values; only what you change is written'}</span>
          </summary>
          <div className="tsk-planes tsk-adv-body">
            {adv.map((g) => (
              <section key={g.key} className="tsk-plane" aria-label={g.title}>
                <div className="tsk-plane-head"><b>{g.title}</b>{g.sub && <span className="muted small">{g.sub}</span>}</div>
                <div className="tsk-fields">{shown.filter((f) => f.group === g.key).map(renderF)}</div>
              </section>
            ))}
          </div>
        </details>
      )}
      {planErr && <ErrorBox error={planErr} />}
      {general.map((g, i) => <div key={i} className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="small">{g}</div></div>)}
      {plan && !plan.errors.length && plan.summary && (
        <div className="callout"><I.info style={{ color: 'var(--info)' }} /><div className="small"><b>This will:</b> {plan.summary}</div></div>
      )}
      <div className="tsk-actions">
        {onBack && <button className="btn" onClick={onBack}>Back</button>}
        <div className="grow" />
        {checking && <Spinner label="Checking…" />}
        <button className="btn primary" onClick={onNext} disabled={anyLocal}>Review the change</button>
      </div>
    </div>
  )
}

function FieldInput({ f, value, vals, error, adv, onChange }: {
  f: FieldDef; value: any; vals: Record<string, any>; error: string | null; adv?: boolean; onChange: (v: any) => void
}) {
  const mom = useMom()
  const id = `tf-${f.key.replace(/[^a-z0-9]/gi, '-')}`
  const cls = f.doc ? mom.cls(f.doc.q) : undefined
  const ad = cls?.attributes.find((a) => a.name === f.doc?.attr)
  const label = ad
    ? <DocHover doc={() => <AttrDocCard a={ad} cls={cls} value={f.current} compact />}><span className="tsk-label-doc">{f.label}</span></DocHover>
    : <span>{f.label}</span>
  const hint = [rangeHint(f), f.power ? powerHint(value) : null].filter(Boolean).join(' · ')
  const changed = f.current !== undefined && f.current !== null && String(f.current) !== String(value ?? '')
  const opts = (f.options || []).filter((o) => !o.hide_if || vals[o.hide_if.key] !== o.hide_if.eq)
  // advanced settings: the model's description, its default and a way back to it
  const md = f.model_default
  const mdVal = f.kind === 'bool' ? md === true || md === 'true' : md
  const mdText = md === undefined || md === null || md === '' ? null : f.kind === 'enum' ? (opts.find((o) => String(o.value) === String(md))?.label || String(md)) : String(md)
  const advFoot = adv ? (
    <>
      {f.model_help && <span className="hint tsk-mhelp" title={f.model_help}>{f.model_help}</span>}
      {mdText !== null && (
        <span className="hint tsk-mdef">Model default <span className="mono">{mdText}{f.unit && f.kind === 'int' ? ` ${f.unit}` : ''}</span>
          {String(value ?? '') !== String(mdVal) && <button type="button" className="tsk-linkbtn" onClick={() => onChange(mdVal)}>Reset to model default</button>}
        </span>
      )}
      {f.notes?.map((n, i) => <span key={i} className="hint tsk-note"><I.info /> {n}</span>)}
    </>
  ) : null
  let input: React.ReactNode
  if (f.kind === 'pairs') return <PairsInput f={f} value={value} error={error} label={label} onChange={onChange} />
  if (f.kind === 'bool') {
    return (
      <div className={`tsk-field ${adv ? '' : 'wide'} ${error ? 'bad' : ''}`}>
        <label className="tsk-check"><input id={id} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} /> {label}</label>
        {f.help && <span className="hint">{f.help}</span>}
        {error && <span className="err">{error}</span>}
        {adv && f.current !== undefined && f.current !== null && (
          <span className={`tsk-cur ${String(!!f.current) !== String(!!value) ? 'changed' : ''}`}>Now: <span className="mono">{fmt(f.current)}</span></span>
        )}
        {advFoot}
      </div>
    )
  }
  if (f.kind === 'multi') {
    const sel: any[] = Array.isArray(value) ? value : value ? [value] : []
    const toggle = (val: any) => onChange(sel.includes(val) ? sel.filter((x) => x !== val) : [...sel, val])
    return (
      <div className={`tsk-field wide ${error ? 'bad' : ''}`}>
        <span className="tsk-flabel" id={id}>{label}</span>
        <div className="tsk-choices small-grid" role="group" aria-labelledby={id}>
          {opts.map((o) => (
            <label key={String(o.value)} className={`tsk-choice compact ${sel.includes(o.value) ? 'on' : ''} ${o.disabled ? 'off' : ''}`} title={o.disabled ? o.why : undefined}>
              <input type="checkbox" checked={sel.includes(o.value)} disabled={o.disabled} onChange={() => toggle(o.value)} />
              <span className="tsk-choice-body">
                <span className="tsk-choice-top"><b>{o.label}</b>{o.state && <StatusChip tone={o.state.tone} label={o.state.text} />}</span>
                {o.sub && <span className="tsk-choice-sub">{o.sub}</span>}
                {o.tags?.length ? <span className="tsk-tags">{o.tags.map((x) => <span key={x} className="pill">{x}</span>)}</span> : null}
              </span>
            </label>
          ))}
        </div>
        {f.help && <span className="hint">{f.help}</span>}
        {error && <span className="err">{error}</span>}
      </div>
    )
  }
  if (f.kind === 'choice') {
    return (
      <div className={`tsk-field wide ${error ? 'bad' : ''}`}>
        <span className="tsk-flabel" id={id}>{label}</span>
        <div className="tsk-choices small-grid" role="radiogroup" aria-labelledby={id}>
          {opts.map((o) => <Choice key={String(o.value)} o={o} on={value === o.value} compact onPick={() => onChange(o.value)} />)}
        </div>
        {f.help && <span className="hint">{f.help}</span>}
        {error && <span className="err">{error}</span>}
      </div>
    )
  }
  if (f.kind === 'enum') {
    const short = opts.length <= 4 && opts.every((o) => String(o.label).length <= 22)
    input = short ? (
      <div className="btn-group tsk-seg" role="radiogroup" aria-labelledby={id}>
        {opts.map((o) => (
          <button key={String(o.value)} type="button" role="radio" aria-checked={String(value) === String(o.value)}
            className={`btn ${String(value) === String(o.value) ? 'on' : ''}`} onClick={() => onChange(o.value)} disabled={o.disabled} title={o.disabled ? o.why : o.sub}>{o.label}</button>
        ))}
      </div>
    ) : (
      <select id={id} value={value ?? ''} onChange={(e) => {
        const o = opts.find((x) => String(x.value) === e.target.value)
        onChange(o ? o.value : e.target.value)
      }}>
        {(value === '' || value === null || value === undefined) && <option value="">Choose…</option>}
        {opts.map((o) => <option key={String(o.value)} value={String(o.value)} disabled={o.disabled} title={o.disabled ? o.why : undefined}>{o.label}{o.disabled && o.why ? ` (${o.why})` : ''}</option>)}
      </select>
    )
  } else {
    const mono = ['ip', 'cidr', 'list'].includes(f.kind)
    input = (
      <input id={id} className={`${mono ? 'mono' : ''} ${error ? 'invalid' : ''}`} value={value ?? ''} placeholder={f.placeholder}
        inputMode={f.kind === 'int' ? 'numeric' : undefined} maxLength={f.maxlen} aria-invalid={!!error}
        onChange={(e) => onChange(e.target.value)} />
    )
  }
  return (
    <div className={`tsk-field ${error ? 'bad' : ''} ${f.power ? 'wide' : ''}`}>
      <label htmlFor={id} className="tsk-flabel">{label}{f.unit && <span className="faint"> ({f.unit})</span>}</label>
      {input}
      {f.power && f.kind === 'int' && (
        <PowerSlider value={value === '' || value === null || value === undefined || isNaN(Number(value)) ? null : Number(value)} unit={f.unit || 'mW'}
          min={f.min} max={f.hw_max} maxWhat={f.hw_what} label={f.label} onChange={(v) => onChange(String(v))} />
      )}
      {error ? <span className="err">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
      {f.current !== undefined && f.current !== null && f.current !== '' && (
        <span className={`tsk-cur ${changed ? 'changed' : ''}`}>Now: <span className="mono">{fmt(f.current)}</span></span>
      )}
      {adv ? advFoot : <>
        {f.help ? <span className="hint tsk-help">{f.help}</span>
          : f.model_help && !f.group ? <span className="hint tsk-help" title={f.model_help}>{f.model_help}</span> : null}
        {f.notes?.map((n, i) => <span key={i} className="hint tsk-note"><I.info /> {n}</span>)}
      </>}
      {(() => {
        const o = f.kind === 'enum' ? opts.find((x) => String(x.value) === String(value)) : undefined
        return o?.hint ? (
          <span className={`tsk-opt-hint ${o.hint_tone === 'danger' ? 'danger' : 'warn'}`} role="status">
            {o.hint_tone === 'danger' ? <I.alertOct /> : <I.alertTri />} {o.hint}
          </span>
        ) : null
      })()}
    </div>
  )
}

// ---- licences and features the chosen options need: offer to activate a licensed one first
function FeaturesPanel({ rows, vals, errs, onChange }: {
  rows: FeatureRow[]; vals: Record<string, any>; errs: Plan['errors']; onChange: (k: string, v: any) => void
}) {
  return (
    <section className="tsk-box tsk-feats" aria-label="Licences and features">
      <h3>Licences and features</h3>
      <ul className="tsk-feat-list">
        {rows.map((r) => {
          const on = vals[r.field] === undefined ? r.offer_default !== false : !!vals[r.field]
          const err = errs.find((e) => e.field === r.field)?.text
          return (
            <li key={r.key} className="tsk-feat">
              <div className="tsk-feat-top">
                <StatusChip tone={r.offer ? (on ? 'info' : 'warning') : r.tone} label={r.offer ? (on ? 'licensed, activated first' : 'licensed, left off') : r.state} />
                <span className="tsk-feat-name"><b>{r.name}</b> <span className="faint mono">{r.key}</span></span>
              </div>
              <div className="muted small">Needed for {r.why}{r.required ? '' : ' (optional)'}.
                {r.licence !== undefined && <> Licence <span className="mono">{String(r.licence ?? 'unknown').toLowerCase()}</span>,
                  feature <span className="mono">{String(r.feature ?? 'unknown').toLowerCase()}</span>
                  {r.service ? <>, service <span className="mono">{String(r.service).toLowerCase()}</span></> : null}.</>}
              </div>
              {r.offer && (
                <label className="tsk-check small">
                  <input type="checkbox" checked={on} onChange={(e) => onChange(r.field, e.target.checked)} />
                  <span>Activate {r.name} first <span className="faint">(its own step, right after the backup)</span></span>
                </label>
              )}
              {r.offer && !on && (
                <div className="small tsk-stline warning"><I.alertTri /><span>The change does not take effect until {r.name} is active. It is still written, because the model accepts it without the feature.</span></div>
              )}
              {r.licenses && (
                <div className="small tsk-stline critical"><I.alertOct /><span>No licence on this node, so it cannot be enabled here. Install the licence key file on the <Link to="/licenses">Licenses page</Link>{r.required ? '; the parts that need it are blocked until then.' : '.'}</span></div>
              )}
              {err && !r.licenses && <span className="err small">{err}</span>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// ---- PCell / SCell choice: one card per cell that can be a PCell, one line per possible SCell
function pairEffect(info: PairInfo | undefined, mode: string, label: (m: string) => string): string {
  if (!info) return ''
  if (mode === 'NOT_ALLOWED') return !info.now ? 'no relation, nothing is created' : info.now === 'NOT_ALLOWED' ? 'no change' : `${label(info.now)} → not an SCell`
  if (!info.now) return 'creates ' + info.creates.join(' + ').replace('EUtranCellRelation', 'the relation')
  return info.now === mode ? 'no change' : `${label(info.now)} → ${label(mode)}`
}
function PairsInput({ f, value, error, label, onChange }: { f: FieldDef; value: any; error: string | null; label: React.ReactNode; onChange: (v: any) => void }) {
  const v = value && typeof value === 'object' ? value : { pcells: {}, pairs: {} }
  const rows = f.rows || []
  const opts = f.options || []
  const lab = (m: string) => opts.find((o) => o.value === m)?.label || m
  const set = (pcells: Record<string, boolean>, pairs: Record<string, string>) => onChange({ pcells, pairs })
  const valid = Object.entries(f.pairs || {}).filter(([, i]) => !i.disabled).map(([k]) => k)
  const bulk = (m: string) => set(v.pcells, { ...v.pairs, ...Object.fromEntries(valid.filter((k) => v.pcells[k.split('|')[0]]).map((k) => [k, m])) })
  return (
    <div className={`tsk-field wide ${error ? 'bad' : ''}`}>
      <span className="tsk-flabel">{label}</span>
      {f.help && <span className="hint">{f.help}</span>}
      <div className="tsk-pairs-bulk small">
        <span className="muted">Every possible pair on the ticked PCells:</span>
        {opts.filter((o) => !o.disabled).map((o) => <button key={o.value} type="button" className="btn sm" onClick={() => bulk(o.value)}>{o.label}</button>)}
      </div>
      <div className="tsk-pairs">
        {rows.map((p) => {
          const on = !!v.pcells[p.value]
          const others = rows.filter((s) => s.value !== p.value)
          return (
            <section key={p.value} className={`tsk-pcell ${on ? 'on' : ''}`} aria-label={`PCell ${p.label}`}>
              <label className="tsk-check tsk-pcell-head">
                <input type="checkbox" checked={on} onChange={(e) => set({ ...v.pcells, [p.value]: e.target.checked }, v.pairs)} />
                <span className="stack" style={{ gap: 2 }}>
                  <span><b>{p.label}</b> <span className="muted small">as PCell</span></span>
                  {p.sub && <span className="faint small">{p.sub}</span>}
                </span>
                {p.state && <StatusChip tone={p.state.tone} label={p.state.text} />}
              </label>
              {!on && <div className="faint small">Not used as a PCell by this task: its relations stay as they are.</div>}
              {on && others.map((s) => {
                const k = `${p.value}|${s.value}`
                const info = f.pairs?.[k]
                const mode = v.pairs[k] || 'NOT_ALLOWED'
                return (
                  <div key={k} className={`tsk-scell ${info?.disabled ? 'off' : ''}`}>
                    <div className="tsk-scell-name"><span className="faint small">SCell</span> <b>{s.label}</b> <span className="faint small">{s.sub}</span></div>
                    {info?.disabled ? (
                      <div className="small tsk-stline neutral"><I.info /><span>{info.disabled}</span></div>
                    ) : (
                      <>
                        <div className="btn-group tsk-seg" role="radiogroup" aria-label={`${p.label} → ${s.label}`}>
                          {opts.map((o) => (
                            <button key={o.value} type="button" role="radio" aria-checked={mode === o.value} disabled={!!o.disabled}
                              title={o.disabled ? o.why || 'Not available on this node' : o.sub} className={`btn sm ${mode === o.value ? 'on' : ''}`}
                              onClick={() => set(v.pcells, { ...v.pairs, [k]: o.value })}>{o.label}</button>
                          ))}
                        </div>
                        <div className="faint small">sCellCandidate <span className="mono">{mode}</span> · {pairEffect(info, mode, lab)}{info?.rel ? <> · relation <span className="mono">{info.rel}</span></> : null}</div>
                      </>
                    )}
                  </div>
                )
              })}
            </section>
          )
        })}
      </div>
      {error && <span className="err">{error}</span>}
    </div>
  )
}

// ======================================================================= step 3: review
function ReviewStep({ plan, dryLock, onBack, onStart }: { plan: Plan; dryLock: boolean; onBack: () => void; onStart: (dry: boolean, confirm: string, autodel: boolean) => void }) {
  const [ok, setOk] = useState(false)
  const [typed, setTyped] = useState('')
  const [autodel, setAutodel] = useState(false)
  const dz = DISRUPTION[plan.disruption]
  const b = plan.backup
  const needType = !!plan.confirm_text
  const blocked = !!b.blocked && !b.dry_lock
  const canRun = ok && (!needType || typed.trim() === plan.confirm_text) && !blocked && (!b.autodelete || autodel || b.dry_lock) && !b.busy
  const byPhase = useMemo(() => {
    const m: Record<string, DiffItem[]> = {}
    for (const d of plan.diff) (m[d.phase] = m[d.phase] || []).push(d)
    return m
  }, [plan])
  return (
    <div className="stack">
      <div className={`tsk-summary ${dz.tone}`}>
        <div className="tsk-summary-top"><StatusChip tone={dz.tone} label={dz.label} /></div>
        <div className="tsk-summary-text">{plan.summary}</div>
      </div>

      {plan.layout?.kind === 'planes' && <PlanesView layout={plan.layout} />}
      {plan.layout?.kind === 'move' && <MoveView layout={plan.layout} />}

      {plan.warnings.map((w, i) => (
        <div key={i} className={`callout ${w.level === 'danger' ? 'danger' : 'warn'}`}>
          {w.level === 'danger' ? <I.alertOct style={{ color: 'var(--critical)' }} /> : <I.alertTri style={{ color: 'var(--warning)' }} />}
          <div className="small tsk-wtext">{w.text}</div>
        </div>
      ))}

      {!!plan.features?.length && (
        <section className="tsk-box">
          <h3>Licences and features it relies on</h3>
          <ul className="tsk-list feats">
            {plan.features.map((x) => (
              <li key={x.key}><StatusChip tone={x.tone} label={x.state} /><span><b>{x.name}</b> <span className="faint mono">{x.key}</span> <span className="muted">for {x.why}{x.required ? '' : ' (optional)'}</span>
                {x.action === 'activate' && x.offer && <span className="small"> Activated in its own step right after the backup, before the main change.</span>}
                {x.offer && !x.activate && <span className="small"> Left off as you chose: the change does not take effect until it is active.</span>}
                {x.licenses && <span className="small"> No licence: install it on the <Link to="/licenses">Licenses page</Link>.</span>}</span></li>
            ))}
          </ul>
        </section>
      )}

      {!!plan.derived?.length && (
        <section className="tsk-box">
          <h3>Worked out for you</h3>
          <dl className="kv tsk-derived">
            {plan.derived.map((d, i) => (
              <React.Fragment key={i}><dt>{d.label}</dt><dd><span className="mono">{d.value}</span><span className="muted small">{d.why}</span></dd></React.Fragment>
            ))}
          </dl>
        </section>
      )}

      <section className="tsk-box">
        <h3>What changes, in order</h3>
        <ol className="tsk-phases">
          {plan.phases.map((ph) => (
            <li key={ph.key} className={`tsk-phase ${ph.kind}`}>
              <div className="tsk-phase-head">
                <b>{ph.title}</b>
                <span className="faint small">{ph.kind === 'edit' ? `one transaction · ${ph.changes?.length || 0} change${(ph.changes?.length || 0) === 1 ? '' : 's'}` : ph.kind === 'action' ? 'MO action' : ph.kind === 'check' ? 'check, nothing is changed' : 'only if needed'}</span>
                {ph.cut && <StatusChip tone="critical" label="May cut the session" />}
              </div>
              {(byPhase[ph.key] || []).map((d, i) => <DiffRow key={i} d={d} />)}
            </li>
          ))}
        </ol>
      </section>

      {plan.locks.length > 0 && (
        <section className="tsk-box">
          <h3>Locks the model requires</h3>
          <ul className="tsk-list">
            {plan.locks.map((l) => <li key={l.dn}><I.lock /> <span><b>{l.label}</b> is locked first and put back to <b>{l.from.toLowerCase()}</b> afterwards, also if the change fails. <span className="muted">{l.why}</span></span></li>)}
          </ul>
        </section>
      )}

      <section className="tsk-box">
        <h3>How it runs</h3>
        <ol className="tsk-order">{plan.order.map((o, i) => <li key={i}>{o}</li>)}</ol>
        {plan.notes.map((n, i) => <div key={i} className="tsk-noteline small"><I.info /> {n}</div>)}
      </section>

      {b.skip ? (
        <section className="tsk-box">
          <h3>No backup</h3>
          <div className="small">This run takes no backup: {b.skip}</div>
        </section>
      ) : <section className="tsk-box">
        <h3>Backup first</h3>
        <div className="small">A backup named <span className="mono">{b.name}</span> (“{b.label}”) is created on the node and copied to this manager's vault before anything is changed.</div>
        {b.dry_lock && <div className="small muted">Dry-run lock is active (test mode): a real run skips the backup.</div>}
        {b.blocked && !b.dry_lock && <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="small">{b.blocked} <Link to="/backups?tab=node">Open Backups</Link></div></div>}
        {b.busy && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">The node is busy: {b.busy}</div></div>}
        {b.autodelete && !b.dry_lock && (
          <label className="tsk-check small"><input type="checkbox" checked={autodel} onChange={(e) => setAutodel(e.target.checked)} /> {b.autodelete}</label>
        )}
        {b.error && <div className="small tsk-stline warning"><I.alertTri /><span>{b.error}</span></div>}
      </section>}

      {plan.connection && (
        <section className="tsk-box danger">
          <h3><I.alertOct /> This change can cut this manager off the node</h3>
          <div className="small">{plan.confirmed_commit.text}</div>
          {plan.post.device_host && <div className="small">After it is verified, EasyElementManager connects to the node at <span className="mono">{plan.post.device_host}</span>.</div>}
          <div className="small muted">If the node does not answer afterwards: check the cable and SFP, the switch port (VLAN tagging, speed) and the gateway. The backup taken first can be restored from the Backups page or on site.</div>
          <div className="field">
            <label htmlFor="tsk-type">Type <b className="mono">{plan.confirm_text}</b> to confirm</label>
            <input id="tsk-type" className="mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </div>
        </section>
      )}

      {!plan.connection && plan.confirm_box && plan.confirm_text && (
        <section className="tsk-box danger">
          <h3><I.alertOct /> {plan.confirm_box.title}</h3>
          {plan.confirm_box.text.map((t, i) => <div key={i} className="small">{t}</div>)}
          <div className="field">
            <label htmlFor="tsk-type">Type <b className="mono">{plan.confirm_text}</b> to confirm</label>
            <input id="tsk-type" className="mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </div>
        </section>
      )}

      <details className="tsk-xml">
        <summary><I.code /> NETCONF that will be sent ({plan.preview?.length || 0} step{(plan.preview?.length || 0) === 1 ? '' : 's'})</summary>
        <div className="stack" style={{ gap: 12, marginTop: 8 }}>
          {plan.preview?.map((p) => (
            <div key={p.key}>
              <div className="row tsk-xml-head"><span className="small"><b>{p.title}</b></span><div className="grow" />{p.xml && <CopyBtn text={p.xml} label="Copy XML" />}</div>
              {p.error && <div className="small tsk-stline critical"><I.alertOct /><span>{p.error}</span></div>}
              {p.xml ? <pre className="out">{p.xml}</pre> : <div className="faint small">Nothing is sent: a check on the node.</div>}
              {p.moshell && p.moshell.length > 0 && <div className="tsk-mosh mono">{p.moshell.join('\n')}</div>}
            </div>
          ))}
        </div>
      </details>

      <label className="tsk-check"><input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} /> I have reviewed the changes above{plan.disruption !== 'none' ? ` and accept: ${dz.text.toLowerCase()}` : ''}</label>

      <div className="tsk-actions">
        <button className="btn" onClick={onBack}>Back</button>
        <div className="grow" />
        <button className="btn" onClick={() => onStart(true, '', false)} title="Runs every step without sending anything to the node"><I.play /> Rehearse first</button>
        <button className={`btn ${plan.disruption === 'connection' || plan.confirm_box ? 'danger' : 'primary'}`} disabled={!canRun} onClick={() => onStart(false, typed.trim(), autodel)}>
          <I.zap /> Run task{dryLock ? ' (test mode)' : ''}
        </button>
      </div>
    </div>
  )
}

function DiffRow({ d }: { d: DiffItem }) {
  const opLabel = { set: 'Change', create: 'Create', delete: 'Delete', action: d.action || 'Action' }[d.op]
  return (
    <div className={`tsk-diff ${d.op}`}>
      <div className="tsk-diff-head"><span className={`tsk-op ${d.op}`}>{opLabel}</span><b>{d.label}</b><span className="faint mono tsk-dn">{shortDn(d.dn)}</span></div>
      {d.attrs.length > 0 && (
        <ul className="tsk-attrs">
          {d.attrs.map((a) => (
            <li key={a.name}>
              <span className="mono tsk-an">{a.name}</span>
              {d.op === 'create' ? <span className="mono tsk-new">{fmt(a.new)}</span> : (
                <span className="tsk-chg"><span className="mono tsk-old">{fmt(a.old)}</span><span className="faint" aria-label="becomes">→</span><span className="mono tsk-new">{fmt(a.new)}</span></span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function PlanesView({ layout }: { layout: any }) {
  const side = (x: any) => !x ? <span className="faint">Not configured</span> : (
    <dl className="tsk-pl">
      <dt>Address</dt><dd className="mono">{x.address || '—'}</dd>
      <dt>Router</dt><dd>{x.router}</dd>
      <dt>VLAN</dt><dd>{x.vlan ?? 'untagged'}</dd>
      <dt>Port</dt><dd>{x.port || '—'}</dd>
      <dt>Gateway</dt><dd className="mono">{x.gateway || '—'}</dd>
    </dl>
  )
  return (
    <section className="tsk-box">
      <h3>Before and after, per plane</h3>
      <div className="tsk-planes-ba">
        {layout.planes.map((p: any) => (
          <div key={p.key} className={`tsk-ba ${p.changed ? 'changed' : ''}`}>
            <div className="tsk-ba-head">
              <b>{p.title}</b>{p.changed ? <span className="pill">Changes</span> : <span className="faint small">Stays</span>}{p.after?.new && <span className="pill">New</span>}
              {p.shared_with && <span className="faint small tsk-ba-shared">After the change it shares the {p.shared_with === 'mgmt' ? 'management' : p.shared_with === 'up' ? 'user plane' : 'control plane'} address</span>}
            </div>
            <div className="tsk-ba-cols">
              <div><div className="faint small">Before</div>{side(p.before)}</div>
              <div><div className="faint small">After</div>{side(p.after)}</div>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

function MoveView({ layout }: { layout: any }) {
  return (
    <section className="tsk-box">
      <h3>Port move</h3>
      <div className="tsk-move">
        <span className="tsk-port">{String(layout.from).replace('_', ' ')}</span>
        <span className="faint" aria-label="to">→</span>
        <span className="tsk-port">{String(layout.to).replace('_', ' ')}</span>
        {layout.tn_new && <span className="pill">New TnPort</span>}
        {layout.eth_new && <span className="pill">New EthernetPort</span>}
      </div>
      <div className="small muted">Moves: {layout.moved.join(', ')}</div>
    </section>
  )
}

// ======================================================================= steps 4 and 5: run and result
function RunStep({ job, run, dry, plan, done, onAgain, onUndo, onClose }: {
  job: Job; run: Run | null; dry: boolean; plan: Plan | null; done: boolean; onAgain?: () => void; onUndo: (dry: boolean) => void; onClose: () => void
}) {
  const failed = job.state === 'failed'
  const rec = (job.result?.recorded || run?.recorded || []) as { phase: string; title: string; xml: string }[]
  const isUndo = !!run?.undo_of
  const journal = run?.journal?.filter((j) => j.ok) || []
  return (
    <div className="stack">
      {done && !failed && dry && (
        <div className="callout"><I.checkCircle style={{ color: 'var(--good)' }} /><div>
          <b>Rehearsal finished: nothing was sent to the node</b>
          <div className="small muted">Every step ran with the node writes simulated. The XML that would have been sent is below.</div>
        </div></div>
      )}
      {done && !failed && !dry && (
        <div className="callout"><I.checkCircle style={{ color: 'var(--good)' }} /><div>
          <b>{isUndo ? 'Undone and verified' : 'Done and verified on the node'}</b>
          <div className="small">{run?.summary}</div>
          {run?.post?.device_host && <div className="small">EasyElementManager now connects to the node at <span className="mono">{run.post.device_host}</span>.</div>}
        </div></div>
      )}
      {failed && (
        <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="stack" style={{ gap: 6 }}>
          <b>{dry ? 'The rehearsal stopped' : 'The task stopped'}: {job.error}</b>
          {!dry && run?.backup && <div className="small">The backup <span className="mono">{run.backup.name}</span> was taken before the change. To go back to it, restore it from the <Link to="/backups?tab=node">Backups page</Link> (this manager never restores a backup by itself).</div>}
          {!dry && journal.length > 0 && (journal.every((j) => j.role === 'action')
            ? <div className="small">Actions the node accepted: {journal.map((j) => `#${j.jid}`).join(', ')} (see History). The step above says where the node stands now.</div>
            : <div className="small">Changes that were applied: {journal.map((j) => `#${j.jid}`).join(', ')} (see History). Locks taken by this task were put back.</div>)}
          {!dry && !journal.length && <div className="small">Nothing was changed on the node.</div>}
        </div></div>
      )}
      <section className="tsk-box">
        <div className="row"><h3 style={{ flex: 1 }}>{job.title}</h3><StatusChip tone={jobTone(job.state)} label={cap(job.state)} /></div>
        <ul className="bk-steps">
          {job.steps.map((s) => (
            <li key={s.key} className={s.state}>
              <span className="ic" aria-label={s.state}>{s.state === 'running' ? <span className="spinner" /> : s.state === 'done' ? <I.checkCircle /> : s.state === 'failed' ? <I.alertOct /> : s.state === 'skipped' ? <I.minusCircle /> : <I.circle />}</span>
              <div><div className="lbl">{s.label}</div>{s.info && <div className="info">{s.info}</div>}</div>
            </li>
          ))}
        </ul>
        <div className="faint small">Started {fmtTime(job.started)}{job.user ? ` by ${job.user}` : ''}{job.finished ? ` · took ${Math.max(1, Math.round(job.finished - job.started))} s` : ''}</div>
      </section>
      {done && !dry && !failed && (
        <section className="tsk-box">
          <h3>Afterwards</h3>
          {journal.length > 0 && <div className="small">Journal entries: {journal.map((j) => `#${j.jid}`).join(', ')} (<Link to="/history">History</Link>).</div>}
          {run?.backup ? <div className="small">Backup before the change: <span className="mono">{run.backup.name}</span> (<Link to="/backups?tab=vault">vault</Link>).</div>
            : run?.no_backup ? <div className="small muted">No backup: {run.no_backup}</div>
            : <div className="small muted">No backup was taken (dry-run lock active).</div>}
        </section>
      )}
      {rec.length > 0 && (
        <details className="tsk-xml" open={dry && done}>
          <summary><I.code /> What {dry ? 'would have been' : 'was'} sent ({rec.length})</summary>
          <div className="stack" style={{ gap: 12, marginTop: 8 }}>
            {rec.map((r, i) => (
              <div key={i}>
                <div className="row tsk-xml-head"><span className="small"><b>{r.title}</b></span><div className="grow" /><CopyBtn text={r.xml} label="Copy XML" /></div>
                <pre className="out">{r.xml}</pre>
              </div>
            ))}
          </div>
        </details>
      )}
      {done && (
        <div className="tsk-actions">
          <button className="btn" onClick={onClose}>All tasks</button>
          <div className="grow" />
          {!dry && !failed && run?.undoable && !isUndo && <>
            <button className="btn" onClick={() => onUndo(true)}><I.play /> Rehearse the undo</button>
            <button className="btn danger" onClick={() => onUndo(false)}><I.undo /> Undo this task</button>
          </>}
          {dry && !failed && onAgain && plan && <button className="btn primary" onClick={onAgain}>Back to review</button>}
          {failed && onAgain && <button className="btn" onClick={onAgain}>Back to review</button>}
        </div>
      )}
    </div>
  )
}
