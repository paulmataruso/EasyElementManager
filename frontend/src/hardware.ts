// Hardware discovery (/api/hardware) and the prerequisite resolver (/api/prereq): types and hooks
// shared by the MO picker, the create dialog and the wizards.
import { useCallback, useEffect, useState } from 'react'
import { api, Change, getDevice } from './api'

/** A create the backend suggests: where (parent), the id, and the attributes it already knows. */
export type HwStep = {
  cls: string; q?: string; parent: string | null; id: string | null; dn: string | null
  attrs: Record<string, any>; why?: string; incomplete?: string[]
}
export type HwItem = {
  key: string; kind: string; label: string; name: string; where: string; fru: string | null
  state: { text: string; tone: 'good' | 'warning' | 'critical' | 'neutral'; [k: string]: any }
  summary: string; detail: any; modelled: boolean
  mos: { role: string; cls: string; dn: string | null; exists: boolean }[]
  create: HwStep | null; next: HwStep[]; notes: string[]; source: string
}
export type Hardware = {
  items: HwItem[]; baseband?: string; basebandName?: string; error?: string
  summary: { total: number; unmodelled: number; byKind: Record<string, number> }
  cli: { ts: number | null; age: number | null; refreshing: boolean; sources: { id: string; cmd: string; via: string; ok: boolean; error: string | null }[] }
}

const TTL = 20_000
const cache = new Map<string, { at: number; p: Promise<Hardware> }>()

/** The hardware list, shared by every picker on the page (re-read after TTL or on force). */
export function loadHardware(force = false): Promise<Hardware> {
  const key = getDevice() || ''
  const c = cache.get(key)
  if (!force && c && Date.now() - c.at < TTL) return c.p
  const p = api.get<Hardware>(`/api/hardware${force ? '?refresh=1' : ''}`)
  cache.set(key, { at: Date.now(), p })
  p.catch(() => cache.delete(key))
  return p
}

export function useHardware() {
  const [hw, setHw] = useState<Hardware | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const run = useCallback((force = false) => {
    setLoading(true)
    loadHardware(force).then((h) => {
      setHw(h); setError(null)
      // a collection is running on the server (first read, expired, or the config changed): this answer is the
      // previous one, so ask again shortly for the fresh facts
      if (h.cli?.refreshing) setTimeout(() => loadHardware(true).then(setHw).catch(() => {}), h.cli.ts ? 6000 : 4000)
    }).catch((e) => setError(String(e?.message || e))).finally(() => setLoading(false))
  }, [])
  useEffect(() => { run(false) }, [run])
  return { hw, error, loading, refresh: () => run(true) }
}

/** Steps (own create or follow-up) of unmodelled hardware that would produce an MO of `cls`. */
export function hardwareFor(hw: Hardware | null, cls: string, exists: (dn: string) => boolean) {
  const out: { item: HwItem; step: HwStep; direct: boolean }[] = []
  for (const it of hw?.items || []) {
    const steps = [it.create, ...(it.next || [])].filter(Boolean) as HwStep[]
    for (const st of steps) {
      if (st.cls !== cls || !st.dn || exists(st.dn)) continue
      out.push({ item: it, step: st, direct: st === it.create })
    }
  }
  return out
}

// ------------------------------------------------------------------ prerequisite resolver
export type PrereqCandidate = { dn: string; cls: string; where: 'node' | 'staged' | 'planned' | 'missing'; free: boolean; usedBy: string[]; operationalState?: string; administrativeState?: string; userLabel?: string }
export type PrereqCreate = HwStep & {
  parents?: { dn: string; cls: string; count: number; max: number | null; full: boolean; where?: string }[]
  max?: number | null; count?: number; full?: boolean; source?: string; complete?: boolean | null
  physical?: boolean; note?: string | null; hw?: string | null
  needs?: PrereqNeed[]
}
export type PrereqNeed = {
  kind: 'parent' | 'ref' | 'context' | 'link'; key: string; attr?: string | null; dn?: string; cls?: string
  owner?: string; ownerCls?: string; level: 'required' | 'needed'; why: string; multi?: boolean; exclusive?: boolean
  classes?: { cls: string; reasons: string[]; count: number; canCreate?: boolean; systemCreated?: boolean }[]
  status: 'ok' | 'choose' | 'missing' | 'broken'
  value?: any; valueWhere?: Record<string, string>
  existing?: PrereqCandidate[]
  hardware?: { key: string; kind: string; label: string; name: string; summary: string; state: HwItem['state']; notes: string[]; create: HwStep; direct: boolean }[]
  create?: PrereqCreate[]
  pick?: { type: 'existing' | 'create'; dn: string; source?: string } | null
  pickCreate?: PrereqCreate | null
  description?: string
}
export type PrereqStep = { op: 'create' | 'set'; dn: string; cls: string; attrs: Record<string, any>; why?: string; source?: string; hw?: string | null; incomplete: string[]; full?: boolean; truncated?: boolean }
export type PrereqTarget = {
  op: string; dn: string; cls: string; q: string | null; error?: string
  needs: PrereqNeed[]; plan: PrereqStep[]; set: Record<string, any>
  complete: boolean; blocking: number; planComplete: boolean
  notes: { text: string; attrs: string[] }[]
  hardware: { key: string; label: string; name: string; summary: string; state: HwItem['state']; notes: string[]; create: HwStep; direct: boolean }[]
}
export type PrereqResp = { targets: PrereqTarget[]; hardware: { ts: number | null; age: number | null; refreshing: boolean; items: number } }

export function prereq(changes: Change[], target: { op: string; dn: string; attrs?: Record<string, any> } | null) {
  return api.post<PrereqResp>('/api/prereq', { changes, target })
}
