import React from 'react'
import { Link } from 'react-router-dom'
import { StatusChip } from './ui'
import { shortDn } from '../store'
import '../styles/sync.css'

export type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'info' | 'neutral'
export type Ev = { kind: string; source: string; detail: string; value: any }
export type ModelRef = { cls: string; attr: string; value?: any; text?: string }
export type Fix = { kind: 'task' | 'advice'; task?: string; target?: string; text?: string }
export type Finding = {
  id: string; severity: Tone; cause: string; explanation?: string; mo?: string | null
  evidence: Ev[]; modelRefs: ModelRef[]; fix?: Fix | null
}
export type Step = { title: string; status: Tone; detail?: string; evidence: Ev[] }

export function evText(ev: Ev[]): string {
  return ev.map((e) => {
    if (e.kind === 'coli') return `$ ${e.source}\n${e.value}`
    const v = typeof e.value === 'object' ? JSON.stringify(e.value) : String(e.value)
    return `[${e.kind}] ${e.source}${e.detail ? ` · ${e.detail}` : ''} = ${v}`
  }).join('\n')
}

function FixLink({ fix }: { fix?: Fix | null }) {
  if (!fix) return null
  if (fix.kind === 'task' && fix.task) {
    return (
      <Link
        className="btn primary sm"
        to={`/tasks?task=${encodeURIComponent(fix.task)}${fix.target ? `&target=${encodeURIComponent(fix.target)}` : ''}`}
      >
        {fix.text || 'Fix…'}
      </Link>
    )
  }
  if (fix.kind === 'advice' && fix.text) return <span className="sync-advice">→ {fix.text}</span>
  return null
}

export function FindingCard({ f }: { f: Finding }) {
  const [open, setOpen] = React.useState(false)
  return (
    <div className={`sync-finding t-${f.severity}`}>
      <div className="sync-finding-head"><StatusChip tone={f.severity} label={f.cause} /></div>
      {f.explanation && <p className="sync-finding-expl">{f.explanation}</p>}
      {f.mo && <div className="faint mono sync-finding-mo">{shortDn(f.mo)}</div>}
      <div className="sync-finding-actions">
        <FixLink fix={f.fix} />
        {(f.evidence.length > 0 || f.modelRefs.length > 0) && (
          <button className="btn sm ghost" onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide evidence' : 'Show evidence'}
          </button>
        )}
      </div>
      {open && (
        <div className="sync-evidence">
          {f.modelRefs.length > 0 && (
            <div className="sync-modelrefs">
              {f.modelRefs.map((m, i) => (
                <div key={i} className="sync-modelref">
                  <span className="mono faint">{m.cls}.{m.attr}{m.value != null ? `=${m.value}` : ''}</span>
                  {m.text && <span className="sync-modelref-text"> — {m.text}</span>}
                </div>
              ))}
            </div>
          )}
          {f.evidence.length > 0 && <pre className="out sync-raw">{evText(f.evidence)}</pre>}
        </div>
      )}
    </div>
  )
}

export function StepRow({ s }: { s: Step }) {
  const [open, setOpen] = React.useState(false)
  return (
    <div className={`diag-step t-${s.status}`}>
      <div className="diag-step-head">
        <StatusChip tone={s.status} label={s.title} />
        {s.detail && <span className="faint diag-step-detail">{s.detail}</span>}
        {s.evidence.length > 0 && (
          <button className="btn sm ghost" onClick={() => setOpen((o) => !o)}>{open ? 'Hide' : 'Evidence'}</button>
        )}
      </div>
      {open && s.evidence.length > 0 && <pre className="out sync-raw">{evText(s.evidence)}</pre>}
    </div>
  )
}

export function Verdict({ v }: { v: { tone: Tone; headline: string } }) {
  return (
    <div className={`callout sync-summary t-${v.tone}`}>
      <StatusChip tone={v.tone} label={v.headline} />
    </div>
  )
}
