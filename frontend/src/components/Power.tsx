// Output power slider. The stops are round power values (…, 5, 10, 20, 40 W, …) spaced evenly in dB, so the
// low end is as easy to pick as the high end; the scale is labelled in W above and dBm below, and the readout
// gives W, dBm and mW. It ends at the radio's hardware limit when that is known (availableHwOutputPower); the
// number field next to it still takes any value. Used by the model's value editor for every writable attribute
// in mW or W (configuredMaxTxPower and the like), by the task forms and by the site generator.
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import '../styles/power.css'

const NICE_W = [0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 15, 16, 20, 25, 30, 40, 50, 60,
  80, 100, 120, 140, 160, 200, 240, 320, 400, 500]
const MAJOR_W = new Set([0.01, 0.1, 0.5, 1, 2, 5, 10, 20, 40, 80, 160, 320])
const THUMB = 16
const LABEL_GAP = 58   // px between scale labels ("500 mW" is ~44 px wide)

/** The radio's hardware limit for the power being edited, in mW (provided by forms that know the radio). */
export const PowerMaxCtx = createContext<{ mw: number; what: string } | null>(null)

export const dbmOf = (mw: number) => 10 * Math.log10(mw)
const trim = (x: number, d: number) => String(+x.toFixed(d))
export const fmtW = (w: number) => (w < 1 ? `${trim(w * 1000, 0)} mW` : `${trim(w, 2)} W`)
export const fmtDbm = (mw: number) => `${trim(dbmOf(mw), 1)} dBm`
/** "10 W · 40 dBm · 10 000 mW" */
export const powerText = (mw: number) =>
  `${trim(mw / 1000, 3)} W · ${fmtDbm(mw)} · ${mw.toLocaleString(undefined, { maximumFractionDigits: 0 }).replace(/,/g, ' ')} mW`

/** Is this a writable output power the slider applies to? (the model gives these in mW, one in W) */
export const isPowerUnit = (unit?: string) => unit === 'mW' || unit === 'W'

type Props = {
  value: number | null | undefined     // in the attribute's unit
  unit?: string                         // 'mW' (default) or 'W'
  onChange: (v: number) => void
  max?: number | null                   // the radio's hardware limit, in the attribute's unit
  maxWhat?: string                      // what the limit is, e.g. "the radio's hardware power"
  min?: number | null                   // the model minimum, in the attribute's unit
  label?: string
  disabled?: boolean
}

export function PowerSlider({ value, unit = 'mW', onChange, max, maxWhat, min, label = 'Output power', disabled }: Props) {
  const ctx = useContext(PowerMaxCtx)
  const inW = unit === 'W'
  const toW = (v: number) => (inW ? v : v / 1000)
  const fromW = (w: number) => (inW ? Math.round(w) : Math.round(w * 1000))
  const hwMax = max ?? (ctx ? (inW ? ctx.mw / 1000 : ctx.mw) : null)
  const what = maxWhat || ctx?.what || "the radio's hardware power"
  const cur = typeof value === 'number' && isFinite(value) && value > 0 ? toW(value) : null

  const { stops, hi } = useMemo(() => {
    const hiW = hwMax && hwMax > 0 ? toW(hwMax) : Math.max(80, NICE_W.find((w) => w >= (cur ?? 0) * 1.5) ?? 500)
    const loW = Math.max(inW ? 1 : 0.1, min && min > 0 ? toW(min) : 0, 0)
    const lo = cur !== null ? Math.min(loW, cur) : loW
    let s = NICE_W.filter((w) => w >= lo && w <= hiW && (!inW || Number.isInteger(w)))
    s.push(hiW)
    if (cur !== null) s.push(cur)
    s = Array.from(new Set(s.map((w) => +w.toFixed(4)))).sort((a, b) => a - b)
    return { stops: s, hi: hiW }
  }, [hwMax, cur, min, inW])

  const n = stops.length
  const idx = cur === null ? -1 : stops.reduce((b, w, i) => (Math.abs(Math.log(w / cur)) < Math.abs(Math.log(stops[b] / cur)) ? i : b), 0)
  const pos = (i: number) => `calc(${THUMB / 2}px + (100% - ${THUMB}px) * ${n > 1 ? i / (n - 1) : 0})`
  const pct = n > 1 && idx >= 0 ? (idx / (n - 1)) * 100 : 0
  // labels: the ends, the limit and the round values, never closer than LABEL_GAP px (the track's real width)
  const track = useRef<HTMLDivElement>(null)
  const [tw, setTw] = useState(520)
  useEffect(() => {
    const el = track.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setTw(el.clientWidth || 520))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const labels = useMemo(() => {
    const want = stops.map((w, i) => ({ i, w, k: i === 0 || i === n - 1 || w === hi ? 2 : MAJOR_W.has(w) ? 1 : 0 })).filter((x) => x.k)
    const px = (i: number, j: number) => (Math.abs(i - j) / Math.max(1, n - 1)) * Math.max(1, tw - THUMB)
    // the first and last labels hang inward from the ends (not centred), so they need half a label more
    const end = (i: number) => i === 0 || i === n - 1
    const out: number[] = []
    for (const x of [...want].sort((a, b) => b.k - a.k || a.i - b.i)) {
      if (out.every((j) => px(j, x.i) >= LABEL_GAP + (end(j) || end(x.i) ? 24 : 0))) out.push(x.i)
    }
    return out.sort((a, b) => a - b)
  }, [stops, n, hi, tw])
  const over = cur !== null && hwMax != null && hwMax > 0 && cur > toW(hwMax) + 1e-9
  const mwOf = (w: number) => w * 1000

  return (
    <div className={`pw ${disabled ? 'disabled' : ''} ${over ? 'over' : ''}`}>
      <div className="pw-read" aria-live="polite">
        {cur !== null
          ? <><b>{fmtW(cur)}</b><span>{fmtDbm(mwOf(cur))}</span>{cur >= 1 && <span className="mono">{(cur * 1000).toLocaleString(undefined, { maximumFractionDigits: 0 }).replace(/,/g, ' ')} mW</span>}</>
          : <span className="muted">Not set: drag to choose a power</span>}
        {over && <span className="pw-warn">above {what} ({fmtW(toW(hwMax!))})</span>}
      </div>
      <div className="pw-track" ref={track}>
        <input type="range" min={0} max={Math.max(0, n - 1)} step={1} value={Math.max(0, idx)} disabled={disabled}
          aria-label={label} aria-valuetext={cur !== null ? `${fmtW(cur)}, ${fmtDbm(mwOf(cur))}` : 'not set'}
          style={{ '--pct': `${pct}%` } as React.CSSProperties}
          onChange={(e) => onChange(fromW(stops[Number(e.target.value)]))} />
        <div className="pw-scale" aria-hidden="true">
          {stops.map((w, i) => <i key={i} className={`pw-tick ${MAJOR_W.has(w) || labels.includes(i) ? 'major' : ''} ${hwMax && w > toW(hwMax) + 1e-9 ? 'over' : ''}`} style={{ left: pos(i) }} />)}
          {labels.map((i) => (
            <span key={i} className={`pw-lab ${i === 0 ? 'first' : i === n - 1 ? 'last' : ''}`} style={{ left: pos(i) }}>
              <b>{fmtW(stops[i])}</b><em>{fmtDbm(mwOf(stops[i]))}</em>
            </span>
          ))}
        </div>
      </div>
      <div className="pw-foot">
        {hwMax && hwMax > 0 ? <>Scale ends at {what}: {fmtW(hi)} ({fmtDbm(mwOf(hi))})</> : <>Radio limit unknown here: the scale ends at {fmtW(hi)}</>}
        {' '}· the number field takes any value
      </div>
    </div>
  )
}
