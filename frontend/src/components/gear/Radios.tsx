// The radio units behind each cell and sector (GET /api/cell-radios), shown as small pictures with their names.
import React, { useEffect, useState } from 'react'
import { api } from '../../api'
import { GearPic } from './Gear'

export type RadioUnit = { dn: string; id: string; product?: string | null; number?: string | null }
type RadioMap = { cells: Record<string, RadioUnit[]>; sectors: Record<string, RadioUnit[]> }

// one request per device and minute, shared by every picture on the page
const cache = new Map<string, { ts: number; p: Promise<RadioMap> }>()
const deviceKey = () => window.location.pathname.split('/')[2] || ''

function load(): Promise<RadioMap> {
  const k = deviceKey()
  const hit = cache.get(k)
  if (hit && Date.now() - hit.ts < 60000) return hit.p
  const p = api.get<RadioMap>('/api/cell-radios').catch(() => ({ cells: {}, sectors: {} }))
  cache.set(k, { ts: Date.now(), p })
  return p
}

export function useRadioMap(): RadioMap | null {
  const [d, setD] = useState<RadioMap | null>(null)
  useEffect(() => { let on = true; load().then((v) => on && setD(v)); return () => { on = false } }, [])
  return d
}

/** Pictures + names of the radios behind a cell or a sector. */
export function RadioPics({ units, names = true }: { units?: RadioUnit[] | null; names?: boolean }) {
  if (!units) return <span className="faint">…</span>
  if (!units.length) return <span className="faint">no radio found</span>
  return (
    <span className="radio-pics">
      {units.map((u) => (
        <span key={u.dn} className="radio-pic" title={`${u.product || u.id} (FieldReplaceableUnit=${u.id})`}>
          <GearPic name={u.product} number={u.number} cls="FieldReplaceableUnit" />
          {names && <span className="small">{u.product || u.id}</span>}
        </span>
      ))}
    </span>
  )
}

/** For a table cell: the radios behind the sector or cell with this DN. */
export function RadiosOf({ dn, kind }: { dn: string; kind: 'cell' | 'sector' }) {
  const m = useRadioMap()
  return <RadioPics units={m ? (kind === 'cell' ? m.cells[dn] : m.sectors[dn]) || [] : null} />
}
