import { withDevice } from '../api'
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { I, SevIcon } from '../icons'
import { errText } from '../store'

// ------------------------------------------------------------------ formatting
export function fmtTime(v: any, withDate = true): string {
  if (v === null || v === undefined || v === '') return '—'
  const d = typeof v === 'number' ? new Date(v * 1000) : new Date(v)
  if (isNaN(d.getTime())) return String(v)
  const p = (n: number) => String(n).padStart(2, '0')
  const t = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  return withDate ? `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${t}` : t
}
export function ago(ts?: number | null): string {
  if (!ts) return 'never'
  const s = Math.max(0, Date.now() / 1000 - ts)
  if (s < 60) return `${Math.floor(s)}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}
export function fmtBytes(n?: number | null): string {
  if (n === null || n === undefined) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}
export function fmtNum(v: any, digits = 2): string {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  if (!isFinite(n)) return String(v)
  if (Math.abs(n) >= 1e6) return n.toLocaleString(undefined, { maximumFractionDigits: 0 })
  return n.toLocaleString(undefined, { maximumFractionDigits: digits })
}

// ------------------------------------------------------------------ async helper
export function useAsync<T>(fn: () => Promise<T>, deps: any[] = [], opts: { interval?: number } = {}) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [updated, setUpdated] = useState<number | null>(null)
  const seq = useRef(0)
  const run = useCallback(async () => {
    const my = ++seq.current
    setLoading(true)
    try {
      const r = await fn()
      if (my === seq.current) {
        setData(r)
        setError(null)
        setUpdated(Date.now())
      }
    } catch (e) {
      if (my === seq.current) setError(errText(e))
    } finally {
      if (my === seq.current) setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(() => {
    run()
    if (opts.interval) {
      const t = setInterval(run, opts.interval)
      return () => clearInterval(t)
    }
  }, [run, opts.interval])
  return { data, error, loading, reload: run, setData, updated }
}

/** Refresh button with feedback: spins while reading, then says when the data was read (so a refresh that finds
 * nothing new is visibly done, not mistaken for a dead button). */
export function RefreshButton({ onClick, loading, updated, label = 'Refresh', className = 'btn' }: {
  onClick: () => void; loading: boolean; updated?: number | null; label?: string; className?: string
}) {
  const [asked, setAsked] = useState(false)
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (asked && !loading) {
      setAsked(false)
      setDone(true)
      const t = setTimeout(() => setDone(false), 2500)
      return () => clearTimeout(t)
    }
  }, [asked, loading])
  const when = updated ? new Date(updated).toLocaleTimeString() : null
  return (
    <button className={className} disabled={asked && loading} aria-live="polite"
      title={when ? `Read from the node at ${when}` : undefined}
      onClick={() => { setDone(false); setAsked(true); onClick() }}>
      {asked && loading ? <span className="spinner" /> : done ? <I.check /> : <I.refresh />}
      {asked && loading ? 'Reading…' : done && when ? `Updated ${when}` : label}
    </button>
  )
}

// ------------------------------------------------------------------ small pieces
export const Spinner = ({ label }: { label?: string }) => (
  <span className="row nowrap muted" style={{ gap: 8 }}><span className="spinner" />{label}</span>
)

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="empty">{children}</div>
}

export function ErrorBox({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <div className="callout danger" role="alert">
      <I.alertOct style={{ color: 'var(--critical)' }} />
      <div style={{ flex: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{error}</div>
      {onRetry && <button className="btn sm" onClick={onRetry}>Retry</button>}
    </div>
  )
}

export function Card({ title, meta, actions, children, flush, className, style }: {
  title?: React.ReactNode; meta?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode
  flush?: boolean; className?: string; style?: React.CSSProperties
}) {
  return (
    <section className={`card ${className || ''}`} style={style}>
      {(title || actions) && (
        <div className="card-head">
          <h2>{title}</h2>
          {meta && <span className="meta">{meta}</span>}
          {actions}
        </div>
      )}
      <div className={`card-body ${flush ? 'flush' : ''}`}>{children}</div>
    </section>
  )
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { id: T; label: React.ReactNode }[]; value: T; onChange: (t: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={value === t.id} className={value === t.id ? 'on' : ''} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  )
}

export function KV({ items }: { items: [React.ReactNode, React.ReactNode][] }) {
  return (
    <dl className="kv">
      {items.map(([k, v], i) => (
        <React.Fragment key={i}>
          <dt>{k}</dt>
          <dd>{v ?? '—'}</dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

/**
 * Copy text to the clipboard. navigator.clipboard only exists on HTTPS or localhost, and the app is usually
 * opened over plain http on the lab network, so fall back to a selected off-screen textarea + execCommand.
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true } catch { /* fall back below */ }
  }
  const prev = document.activeElement as HTMLElement | null
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  ta.setSelectionRange(0, text.length)
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  ta.remove()
  prev?.focus?.({ preventScroll: true })
  return ok
}

export function CopyBtn({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [res, setRes] = useState<'' | 'ok' | 'fail'>('')
  return (
    <button className={`btn ghost sm icon ${res === 'fail' ? 'copy-fail' : ''}`}
      title={res === 'ok' ? 'Copied' : res === 'fail' ? 'The browser blocked copying: select the text and press Ctrl+C' : `${label}: ${text.length > 80 ? text.slice(0, 80) + '…' : text}`}
      aria-label={res === 'ok' ? 'Copied' : label}
      onClick={async (e) => {
        e.stopPropagation()
        const ok = await copyText(text)
        setRes(ok ? 'ok' : 'fail')
        setTimeout(() => setRes(''), ok ? 1200 : 4000)
      }}>
      {res === 'ok' ? <I.check /> : <I.copy />}
    </button>
  )
}

// ------------------------------------------------------------------ status chips
type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'info' | 'neutral'
const toneIcon = (t: Tone) =>
  t === 'good' ? <I.checkCircle /> : t === 'critical' ? <I.alertOct /> : t === 'serious' || t === 'warning' ? <I.alertTri /> : t === 'info' ? <I.info /> : <I.minusCircle />

export function StatusChip({ tone, label }: { tone: Tone; label: React.ReactNode }) {
  return <span className={`st ${tone}`}>{toneIcon(tone)}{label}</span>
}

export function opTone(v: any): Tone {
  const s = String(v ?? '').toUpperCase()
  if (['ENABLED', 'UNLOCKED', 'NO_FAULT', 'ACTIVATED', 'OPERABLE', 'NORMAL', 'COMMIT_COMPLETED', 'BRM_BACKUP_COMPLETE', 'SUCCESS', 'FINISHED', 'ACTIVE', 'STEADY_ON', 'RNT_TIME_LOCKED', 'TIME_LOCKED', 'LOCKED_MODE', 'ENABLE', 'UP'].includes(s)) return 'good'
  if (['DISABLED', 'FAILURE', 'FAILED', 'BRM_BACKUP_INCOMPLETE', 'BRM_BACKUP_CORRUPTED', 'INOPERABLE', 'DOWN', 'FAULT', 'DEPENDENCY_FAILED', 'NOT_OK', 'LOSS_OF_SIGNAL', 'OUT_OF_SERVICE'].includes(s)) return 'critical'
  if (['DEPENDENCY_LOCKED', 'DEPENDENCY_SHUTTINGDOWN', 'POWER_OFF', 'NOT_INSTALLED', 'LOG_FULL', 'DEGRADED', 'IN_TEST', 'NOT_LOCKED', 'RNT_FREQ_LOCKED', 'NOT_SYNCHRONIZED'].includes(s)) return 'warning'
  if (['LOCKED', 'SHUTTINGDOWN', 'SHUTTING_DOWN', 'DEACTIVATED', 'NOT_AVAILABLE', 'NOT_ACTIVATED', 'HOLDOVER', 'FREE_RUNNING', 'STOPPED', 'SUSPENDED', 'OFF_LINE', 'DEGRADED', 'DEPENDENCY', 'GRACE_PERIOD', 'EMERGENCY_UNLOCK', 'INTEGRATION_UNLOCK'].includes(s)) return 'warning'
  if (['RUNNING', 'PREPARE_IN_PROGRESS', 'ACTIVATION_IN_PROGRESS', 'WAITING_FOR_COMMIT', 'PREPARE_COMPLETED', 'INITIALIZED', 'BRM_BACKUP_INCOMPLETE'].includes(s)) return 'info'
  return 'neutral'
}

export function State({ v }: { v: any }) {
  if (v === null || v === undefined || v === '') return <span className="faint">—</span>
  if (Array.isArray(v)) {
    if (!v.length) return <span className="faint">—</span>
    return <span className="row" style={{ gap: 6 }}>{v.map((x, i) => <State key={i} v={x} />)}</span>
  }
  return <StatusChip tone={opTone(v)} label={String(v)} />
}

export function Sev({ sev }: { sev: string }) {
  const s = (sev || 'INDETERMINATE').toUpperCase()
  return <span className={`sev ${s}`}><SevIcon sev={s} />{s}</span>
}

// ------------------------------------------------------------------ modal + confirm
// open modals, oldest first: Escape closes only the topmost one (a create dialog opened from a picker...)
const modalStack: number[] = []
let modalSeq = 0

export function Modal({ title, onClose, children, footer, wide }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; wide?: boolean }) {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const id = ++modalSeq
    modalStack.push(id)
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || modalStack[modalStack.length - 1] !== id) return
      e.stopPropagation()
      close.current()
    }
    window.addEventListener('keydown', h)
    return () => {
      window.removeEventListener('keydown', h)
      const i = modalStack.indexOf(id)
      if (i >= 0) modalStack.splice(i, 1)
    }
  }, [])
  // portalled to <body>: a glass ancestor (backdrop-filter) would otherwise contain and clip the fixed overlay
  return createPortal(
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost icon" aria-label="Close" onClick={onClose}><I.x /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}

type ConfirmOpts = { title: string; body?: React.ReactNode; confirm?: string; danger?: boolean; typeToConfirm?: string }
const ConfirmCtx = createContext<(o: ConfirmOpts) => Promise<boolean>>(async () => false)
export const useConfirm = () => useContext(ConfirmCtx)

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [st, setSt] = useState<(ConfirmOpts & { resolve: (b: boolean) => void }) | null>(null)
  const [typed, setTyped] = useState('')
  const ask = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => {
    setTyped('')
    setSt({ ...o, resolve })
  }), [])
  const done = (b: boolean) => {
    st?.resolve(b)
    setSt(null)
  }
  const blocked = !!st?.typeToConfirm && typed !== st.typeToConfirm
  return (
    <ConfirmCtx.Provider value={ask}>
      {children}
      {st && (
        <Modal title={st.title} onClose={() => done(false)}
          footer={<>
            <button className="btn" onClick={() => done(false)}>Cancel</button>
            <button className={`btn ${st.danger ? 'danger' : 'primary'}`} disabled={blocked} onClick={() => done(true)} autoFocus={!st.typeToConfirm}>
              {st.confirm || 'Confirm'}
            </button>
          </>}>
          <div className="stack">
            {st.body && <div>{st.body}</div>}
            {st.typeToConfirm && (
              <div className="field">
                <label>Type <b className="mono">{st.typeToConfirm}</b> to confirm</label>
                <input className="mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus
                  onKeyDown={(e) => e.key === 'Enter' && !blocked && done(true)} />
              </div>
            )}
          </div>
        </Modal>
      )}
    </ConfirmCtx.Provider>
  )
}

export function Field({ label, hint, error, children, wide }: { label: React.ReactNode; hint?: React.ReactNode; error?: string | null; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={`field ${wide ? 'field-wide' : ''}`}>
      <label>{label}</label>
      {children}
      {error ? <span className="err">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
    </div>
  )
}

export function SearchBox({ value, onChange, placeholder, autoFocus }: { value: string; onChange: (v: string) => void; placeholder?: string; autoFocus?: boolean }) {
  return (
    <div className="search">
      <I.search />
      <input value={value} placeholder={placeholder} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} aria-label={placeholder || 'Search'} />
    </div>
  )
}

export function download(url: string) {
  const a = document.createElement('a')
  a.href = withDevice(url)
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

// =================================================================== tile rows
/**
 * A row of stat tiles that always fills the available width: it picks a balanced column count for
 * the current size (7 tiles: one row when they fit, else 4 + 3, …) and the last row stretches too.
 */
export function Tiles({ min = 168, gap = 12, className = 'tiles', style, children }: {
  min?: number; gap?: number; className?: string; style?: React.CSSProperties; children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const n = React.Children.toArray(children).filter(Boolean).length
  const [cols, setCols] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = () => {
      const w = el.clientWidth
      const maxCols = Math.max(1, Math.floor((w + gap) / (min + gap)))
      const rows = Math.ceil(n / maxCols)
      setCols(Math.max(1, Math.ceil(n / Math.max(1, rows))))
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [n, min, gap])
  const basis = cols ? `calc((100% - ${(cols - 1) * gap}px) / ${cols})` : `${min}px`
  return <div ref={ref} className={className} style={{ ...style, gap, ['--tile-basis' as any]: basis }}>{children}</div>
}
