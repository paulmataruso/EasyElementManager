import React, { useEffect, useState } from 'react'
import { LANDING, api } from '../api'
import { ErrorBox } from '../components/ui'
import { I } from '../icons'
import { BrandMark, Faceplate } from '../components/Brand'
import { errText, useAuth } from '../store'

/** Login to one device, with an account of that device (checked by the node itself). */
export default function Login() {
  const { login, device } = useAuth()
  const [dev, setDev] = useState<any>(null)
  const [missing, setMissing] = useState(false)
  const [u, setU] = useState('')
  const [p, setP] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api.get<any[]>('/api/devices').then((list) => {
      const d = list.find((x) => x.id === device)
      if (!d) setMissing(true)
      setDev(d || null)
      if (d?.last_user) setU(d.last_user)
    }).catch(() => {})
  }, [device])
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      await login(u, p)
    } catch (x) {
      setErr(errText(x))
    } finally {
      setBusy(false)
    }
  }
  if (missing) {
    return (
      <div className="login">
        <div className="card"><div className="card-body stack" style={{ padding: 24 }}>
          <h1>Unknown device</h1>
          <div className="muted">There is no device <span className="mono">{device}</span> in this manager.</div>
          <a className="btn primary" href={LANDING}><I.grid /> All devices</a>
        </div></div>
      </div>
    )
  }
  return (
    <div className="login">
      <form className="card" onSubmit={submit}>
        <div className="card-body stack" style={{ padding: 24, gap: 16 }}>
          <a className="small muted row" href={LANDING} style={{ gap: 6 }}><I.chevron style={{ transform: 'rotate(180deg)' }} /> All devices</a>
          <div className="row nowrap" style={{ gap: 14 }}>
            <BrandMark size={40} />
            <div style={{ minWidth: 0 }}>
              <div className="small muted" style={{ letterSpacing: '0.08em', textTransform: 'uppercase', fontWeight: 600, fontSize: 10.5 }}>Sign in to device</div>
              <h1 className="ellipsis">{dev?.name || device}</h1>
            </div>
          </div>
          <Faceplate name={dev?.facts?.product || 'Baseband'} sub={dev?.host || device}
            leds={[{ label: 'Node', tone: dev?.state === 'online' ? 'good' : dev?.state === 'error' ? 'critical' : dev?.state ? 'warning' : '', value: dev ? ({ online: 'online', degraded: 'degraded', connecting: 'connecting', error: 'unreachable', idle: 'idle' } as any)[dev.state] || dev.state : '…' }]} />
          <div className="muted small">Sign in with an account of this node (the same one you use for moshell or the Element Manager).</div>
          <div className="field">
            <label htmlFor="u">Username</label>
            <input id="u" autoFocus={!u} autoComplete="username" value={u} onChange={(e) => setU(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="p">Password</label>
            <input id="p" type="password" autoFocus={!!u} autoComplete="current-password" value={p} onChange={(e) => setP(e.target.value)} />
          </div>
          {err && <ErrorBox error={err} />}
          <button className="btn primary lg" disabled={busy || !u}>{busy ? <span className="spinner" /> : 'Sign in'}</button>
        </div>
      </form>
    </div>
  )
}
