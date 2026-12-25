import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, Change, ClassDef, Mom, TypeDef, getDevice, setUnauthorizedHandler, withDevice } from './api'
import { I } from './icons'

// =================================================================== toasts
type Toast = { id: number; kind: 'info' | 'ok' | 'error'; text: string }
const ToastCtx = createContext<{ push: (kind: Toast['kind'], text: string) => void }>({ push: () => {} })
export const useToast = () => useContext(ToastCtx)

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<Toast[]>([])
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.random()
    setItems((x) => [...x.slice(-4), { id, kind, text }])
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), kind === 'error' ? 12000 : 5000)
  }, [])
  return (
    <ToastCtx.Provider value={{ push }}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.kind === 'error' ? <I.alertOct className="ticon" /> : t.kind === 'ok' ? <I.checkCircle className="ticon" /> : <I.info className="ticon" />}
            <div className="msg">{t.text}</div>
            <button className="btn ghost sm icon" aria-label="Dismiss" onClick={() => setItems((x) => x.filter((y) => y.id !== t.id))}><I.x /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  )
}

export function errText(e: any): string {
  if (e instanceof ApiError) return e.message
  return e?.message || String(e)
}

// =================================================================== auth (per device)
type AuthValue = { user: string | null; ready: boolean; device: string; login: (u: string, p: string) => Promise<void>; logout: () => Promise<void>; devices: Record<string, string> }
const AuthCtx = createContext<AuthValue>(null as any)
export const useAuth = () => useContext(AuthCtx)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const device = getDevice() || ''
  const [user, setUser] = useState<string | null>(null)
  const [devices, setDevices] = useState<Record<string, string>>({})
  const [ready, setReady] = useState(false)
  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null))
    api.get('/api/auth/me')
      .then((r) => {
        setDevices(r.devices || {})
        setUser((r.devices || {})[device] || null)
        if ((r.devices || {})[device]) localStorage.setItem('bbu.lastDevice', device)
      })
      .catch(() => setUser(null))
      .finally(() => setReady(true))
  }, [device])
  const login = async (u: string, p: string) => {
    const r = await api.post(`/api/devices/${encodeURIComponent(device)}/login`, { username: u, password: p })
    localStorage.setItem('bbu.lastDevice', device)
    setUser(r.device ? u : null)
  }
  const logout = async () => {
    await api.post(`/api/devices/${encodeURIComponent(device)}/logout`)
    setUser(null)
  }
  return <AuthCtx.Provider value={{ user, ready, device, login, logout, devices }}>{children}</AuthCtx.Provider>
}

// =================================================================== status
export type Status = any
const StatusCtx = createContext<{ status: Status | null; refresh: () => void; alarmSummary: any; refreshAlarms: () => void }>(null as any)
export const useStatus = () => useContext(StatusCtx)

export function StatusProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [alarmSummary, setAlarmSummary] = useState<any>(null)
  const refresh = useCallback(() => {
    api.get('/api/status').then(setStatus).catch(() => {})
  }, [])
  const refreshAlarms = useCallback(() => {
    api.get('/api/alarms').then((r) => setAlarmSummary(summarize(r.alarms))).catch(() => {})
  }, [])
  useEffect(() => {
    refresh()
    const t = setInterval(refresh, 10000)
    return () => clearInterval(t)
  }, [refresh])
  useEffect(() => {
    const t0 = setTimeout(refreshAlarms, 1500)
    const t = setInterval(refreshAlarms, 30000)
    return () => {
      clearTimeout(t0)
      clearInterval(t)
    }
  }, [refreshAlarms])
  useEvents((ev) => {
    if (ev.type === 'event' && /alarm/i.test(ev.event?.type || '')) refreshAlarms()
    if (ev.type === 'event' && ev.event?.dn?.includes('FmAlarm')) refreshAlarms()
    if (ev.type === 'index') refresh()
  })
  return <StatusCtx.Provider value={{ status, refresh, alarmSummary, refreshAlarms }}>{children}</StatusCtx.Provider>
}

function summarize(alarms: any[]) {
  const s: Record<string, number> = { CRITICAL: 0, MAJOR: 0, MINOR: 0, WARNING: 0 }
  for (const a of alarms || []) {
    const v = a.attributes?.activeSeverity
    if (v in s) s[v]++
    else s.WARNING++
  }
  return { ...s, total: (alarms || []).length }
}

// =================================================================== live events (websocket)
type Listener = (ev: any) => void
const listeners = new Set<Listener>()
let socket: WebSocket | null = null
let socketState = { connected: false }
const stateListeners = new Set<() => void>()
const recent: any[] = []

function connectSocket() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const ws = new WebSocket(`${proto}://${location.host}${withDevice('/ws/events')}`)
  socket = ws
  ws.onopen = () => {
    socketState = { connected: true }
    stateListeners.forEach((f) => f())
  }
  ws.onmessage = (m) => {
    try {
      const ev = JSON.parse(m.data)
      if (ev.type === 'event') {
        recent.unshift(ev.event)
        if (recent.length > 500) recent.length = 500
      }
      listeners.forEach((f) => f(ev))
    } catch {}
  }
  ws.onclose = (e) => {
    socketState = { connected: false }
    stateListeners.forEach((f) => f())
    socket = null
    if (e.code !== 4401) setTimeout(connectSocket, 3000)
  }
}

export function useEvents(fn: Listener) {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    const l = (ev: any) => ref.current(ev)
    listeners.add(l)
    connectSocket()
    return () => {
      listeners.delete(l)
    }
  }, [])
}

export function useSocketState() {
  const [, force] = useState(0)
  useEffect(() => {
    const f = () => force((x) => x + 1)
    stateListeners.add(f)
    return () => {
      stateListeners.delete(f)
    }
  }, [])
  return socketState
}

export function recentEvents() {
  return recent
}

// =================================================================== changeset
type CsCtx = {
  changes: Change[]
  add: (c: Change) => void
  setAttr: (dn: string, attr: string, value: any) => void
  removeAttr: (dn: string, attr: string) => void
  remove: (i: number) => void
  clear: () => void
  pending: (dn: string) => Record<string, any> | null
  open: boolean
  setOpen: (b: boolean) => void
}
const ChangesetCtx = createContext<CsCtx>(null as any)
export const useChangeset = () => useContext(ChangesetCtx)

export function ChangesetProvider({ children }: { children: React.ReactNode }) {
  const [changes, setChanges] = useState<Change[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(`bbu.changeset.${getDevice()}`) || '[]')
    } catch {
      return []
    }
  })
  const [open, setOpen] = useState(false)
  useEffect(() => {
    localStorage.setItem(`bbu.changeset.${getDevice()}`, JSON.stringify(changes))
  }, [changes])

  const add = useCallback((c: Change) => {
    setChanges((cur) => {
      if (c.op === 'set') {
        const i = cur.findIndex((x) => x.op === 'set' && x.dn === c.dn)
        if (i >= 0) {
          const n = [...cur]
          n[i] = { ...n[i], attrs: { ...n[i].attrs, ...c.attrs } }
          return n
        }
      }
      if (c.op === 'delete' && cur.some((x) => x.op === 'delete' && x.dn === c.dn)) return cur
      return [...cur, c]
    })
  }, [])
  const setAttr = useCallback((dn: string, attr: string, value: any) => add({ op: 'set', dn, attrs: { [attr]: value } }), [add])
  const removeAttr = useCallback((dn: string, attr: string) => {
    setChanges((cur) =>
      cur
        .map((x) => {
          if (x.op === 'set' && x.dn === dn && x.attrs && attr in x.attrs) {
            const a = { ...x.attrs }
            delete a[attr]
            return { ...x, attrs: a }
          }
          return x
        })
        .filter((x) => x.op !== 'set' || Object.keys(x.attrs || {}).length > 0),
    )
  }, [])
  const remove = useCallback((i: number) => setChanges((cur) => cur.filter((_, j) => j !== i)), [])
  const clear = useCallback(() => setChanges([]), [])
  const pending = useCallback(
    (dn: string) => {
      const c = changes.find((x) => x.op === 'set' && x.dn === dn)
      return c ? c.attrs || {} : null
    },
    [changes],
  )
  return (
    <ChangesetCtx.Provider value={{ changes, add, setAttr, removeAttr, remove, clear, pending, open, setOpen }}>{children}</ChangesetCtx.Provider>
  )
}

// =================================================================== model (MOM)
type MomApi = {
  mom: Mom | null
  loading: boolean
  error: string | null
  load: () => void
  cls: (q?: string | null) => ClassDef | undefined
  classOfDn: (dn: string) => string | undefined
  childRels: (q?: string | null) => any[]
  enumDef: (t: TypeDef) => Mom['enums'][string] | undefined
  structDef: (t: TypeDef) => Mom['structs'][string] | undefined
}
const MomCtx = createContext<MomApi>(null as any)
export const useMom = () => {
  const m = useContext(MomCtx)
  useEffect(() => {
    if (!m.mom && !m.loading) m.load()
  }, [m.mom, m.loading])
  return m
}

let momPromise: Promise<Mom> | null = null

export function MomProvider({ children }: { children: React.ReactNode }) {
  const [mom, setMom] = useState<Mom | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(() => {
    if (mom || loading) return
    setLoading(true)
    momPromise = momPromise || api.get<Mom>('/api/mom/full')
    momPromise
      .then((m) => {
        setMom(m)
        setError(null)
      })
      .catch((e) => {
        momPromise = null
        setError(errText(e))
      })
      .finally(() => setLoading(false))
  }, [mom, loading])

  const value = useMemo<MomApi>(() => {
    const alias = (mim?: string) => (mim && mom?.mim_alias?.[mim]) || mim
    const cls = (q?: string | null) => {
      if (!q || !mom) return undefined
      if (mom.classes[q]) return mom.classes[q]
      const l = mom.by_name[q]
      return l ? mom.classes[l[0]] : undefined
    }
    const childRels = (q?: string | null) => (q && mom ? mom.children[q] || [] : [])
    const classOfDn = (dn: string) => {
      if (!mom) return undefined
      const parts = splitDn(dn)
      let cur: string | undefined
      for (let i = 0; i < parts.length; i++) {
        const name = parts[i][0]
        if (i === 0) {
          cur = mom.classes['ComTop:ManagedElement'] ? 'ComTop:ManagedElement' : mom.by_name[name]?.[0]
          continue
        }
        const rel = (mom.children[cur || ''] || []).find((r) => r.name === name)
        cur = rel ? rel.class : mom.by_name[name]?.[0]
      }
      return cur
    }
    const enumDef = (t: TypeDef) => (mom ? mom.enums[`${alias(t.mim)}:${t.ref}`] || Object.values(mom.enums).find((e) => e.name === t.ref) : undefined)
    const structDef = (t: TypeDef) => (mom ? mom.structs[`${alias(t.mim)}:${t.ref}`] || Object.values(mom.structs).find((e) => e.name === t.ref) : undefined)
    return { mom, loading, error, load, cls, classOfDn, childRels, enumDef, structDef }
  }, [mom, loading, error, load])
  return <MomCtx.Provider value={value}>{children}</MomCtx.Provider>
}

// =================================================================== DN helpers
export function splitDn(dn: string): [string, string][] {
  const parts = dn.split(/,(?=[A-Za-z][A-Za-z0-9_]*=)/)
  return parts.filter(Boolean).map((p) => {
    const i = p.indexOf('=')
    return [p.slice(0, i), p.slice(i + 1)] as [string, string]
  })
}
export const shortDn = (dn: string) => (dn || '').replace(/^ManagedElement=1,/, '')
export const lastRdn = (dn: string) => {
  const p = splitDn(dn)
  return p.length ? p[p.length - 1] : ['', '']
}
export const parentDn = (dn: string) => {
  const p = splitDn(dn)
  return p.slice(0, -1).map(([c, v]) => `${c}=${v}`).join(',')
}
