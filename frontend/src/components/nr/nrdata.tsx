// Shared reads and helpers for the NR neighbour and link views on the Radio page (owned by nr-b).
import React from 'react'
import { Link } from 'react-router-dom'
import { api, q, Row } from '../../api'
import { useEvents, useStatus } from '../../store'
import { useAsync } from '../ui'

export type Spec = Record<string, [cls: string, attrs: string[]]>
export type Tables = Record<string, Row[]>

/** Whether reads go to the node. In simulation mode the simulated MOs exist only in the index, so it is read instead. */
export function useLive(): boolean | null {
  const { status } = useStatus()
  return status ? !status.simulation : null
}

/** Several classes at once, each filtered to its own MIM (the backend falls back to the simple class name). */
export function useNrTables(spec: Spec) {
  const live = useLive()
  const r = useAsync<{ t: Tables; failed: string[] } | null>(async () => {
    if (live === null) return null
    const keys = Object.keys(spec)
    const failed: string[] = []
    const lists = await Promise.all(keys.map(async (k) => {
      const [cls, attrs] = spec[k]
      try {
        const rows = await api.get<Row[]>(`/api/table?${q({ cls, attrs: attrs.join(','), live })}`)
        return rows.filter((x) => !(x as any).q || (x as any).q === cls)
      } catch {
        failed.push(cls)
        return [] as Row[]
      }
    }))
    if (failed.length === keys.length) throw new Error(`Could not read ${failed.length} classes from the node.`)
    return { t: Object.fromEntries(keys.map((k, i) => [k, lists[i]])), failed }
  }, [live])
  useEvents((ev) => { if (ev.type === 'index') r.reload() })
  return r
}

// ------------------------------------------------------------------ DN helpers
export const rid = (dn?: string | null) => (dn ? dn.slice(dn.lastIndexOf('=') + 1) : '')
export const parentOf = (dn: string) => dn.slice(0, dn.lastIndexOf(','))
export const firstRef = (v: any): string | null => (Array.isArray(v) ? v[0] ?? null : v || null)
export const byDn = (rows: Row[] = []) => Object.fromEntries(rows.map((r) => [r.dn, r]))
export const under = (rows: Row[] = [], parent: string) => rows.filter((r) => r.dn.startsWith(parent + ','))

// ------------------------------------------------------------------ value formatting
export const plmnTxt = (v: any) => {
  if (!v || typeof v !== 'object') return '—'
  const mnc = v.mncLength ? String(v.mnc).padStart(v.mncLength, '0') : String(v.mnc)
  return `${v.mcc}-${mnc}`
}
export const dash = (v: any) => (v === null || v === undefined || v === '' ? <span className="faint">—</span> : v)
/** "10.0.2.55/24" -> "10.0.2.55" */
export const bareIp = (v: any) => (typeof v === 'string' ? v.split('/')[0] : '')

export const MoLink = ({ dn, children }: { dn: string; children: React.ReactNode }) => (
  <Link className="nrn-mo" to={`/config?dn=${encodeURIComponent(dn)}`} title={dn}>{children}</Link>
)

export const TaskLink = ({ task, target, children, primary }: { task: string; target?: string; children: React.ReactNode; primary?: boolean }) => (
  <Link className={`btn sm ${primary ? 'primary' : ''}`} to={`/tasks?${q(target ? { task, target } : { task })}`}>{children}</Link>
)

/** The local address and port of an SCTP endpoint: "10.0.2.55:38412". */
export function sctpText(t: Tables, sctpDn: string | null | undefined): string {
  if (!sctpDn) return ''
  const s = byDn(t.sctp)[sctpDn]
  if (!s) return rid(sctpDn)
  const addrs = (Array.isArray(s.attributes.localIpAddress) ? s.attributes.localIpAddress : [s.attributes.localIpAddress]).filter(Boolean)
  const ips = addrs.map((a: string) => bareIp(byDn(t.addr)[a]?.attributes.address) || rid(a))
  return `${ips.join(', ') || '?'}:${s.attributes.portNumber ?? '?'}`
}
