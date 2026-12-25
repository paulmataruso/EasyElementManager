// Time-series line chart (SVG) following the dataviz method:
// 2px lines, recessive grid, crosshair + tooltip, legend for >= 2 series,
// end labels for <= 4 series, a table view, fixed categorical slot order.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { fmtNum, fmtTime } from './ui'

export const SERIES = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)', 'var(--s7)', 'var(--s8)']
export type Series = { name: string; points: [number, number | null][] }

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(600)
  useLayoutEffect(() => {
    if (!ref.current) return
    // measure before the first paint, so a chart never flashes at the default width
    setW(Math.max(200, Math.floor(ref.current.clientWidth)))
    const ro = new ResizeObserver((e) => setW(Math.max(200, Math.floor(e[0].contentRect.width))))
    ro.observe(ref.current)
    return () => ro.disconnect()
  }, [])
  return [ref, w] as const
}

function niceTicks(min: number, max: number, n = 5) {
  if (min === max) {
    const d = Math.abs(min) || 1
    min -= d * 0.5
    max += d * 0.5
  }
  const span = max - min
  const step0 = span / n
  const mag = Math.pow(10, Math.floor(Math.log10(step0)))
  const err = step0 / mag
  const step = (err >= 7.5 ? 10 : err >= 3 ? 5 : err >= 1.5 ? 2 : 1) * mag
  const lo = Math.floor(min / step) * step
  const hi = Math.ceil(max / step) * step
  const ticks: number[] = []
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : v)
  return { lo, hi, ticks }
}

function timeTicks(t0: number, t1: number, width: number) {
  const span = t1 - t0
  const target = Math.max(2, Math.floor(width / 110))
  const steps = [300, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800]
  const step = steps.find((s) => span / s <= target) || 604800
  const tzOff = new Date().getTimezoneOffset() * 60
  const out: number[] = []
  let t = Math.ceil((t0 - tzOff) / step) * step + tzOff
  for (; t <= t1; t += step) out.push(t)
  return { ticks: out, step }
}

function fmtTick(t: number, step: number) {
  const d = new Date(t * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  if (step >= 86400) return `${d.getMonth() + 1}/${d.getDate()}`
  if (d.getHours() === 0 && d.getMinutes() === 0) return `${d.getMonth() + 1}/${d.getDate()}`
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

export function LineChart({ series, unit, height = 220, yMin, yMax, colorOf, showTableToggle = true, emptyText = 'No data in this time range' }: {
  series: Series[]; unit?: string; height?: number; yMin?: number; yMax?: number
  colorOf?: (name: string, i: number) => string; showTableToggle?: boolean; emptyText?: string
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const [table, setTable] = useState(false)
  const shown = series.slice(0, 8)
  const color = (s: Series, i: number) => (colorOf ? colorOf(s.name, i) : SERIES[i % 8])

  const all = useMemo(() => {
    const ts = new Set<number>()
    for (const s of shown) for (const [t] of s.points) ts.add(t)
    return [...ts].sort((a, b) => a - b)
  }, [shown])
  const vals = shown.flatMap((s) => s.points.map((p) => p[1]).filter((v): v is number => v !== null && isFinite(v)))

  const endLabels = shown.length >= 2 && shown.length <= 4
  const labelText = (n: string) => (n.length > 22 ? '…' + n.slice(-21) : n)
  const longest = endLabels ? Math.max(...shown.map((s) => labelText(s.name).length)) : 0
  const padL = 46, padR = endLabels ? Math.min(170, 24 + longest * 6.4) : 14, padT = unit ? 22 : 10, padB = 24
  const W = width, H = height
  const iw = Math.max(10, W - padL - padR), ih = H - padT - padB

  if (!vals.length || !all.length) {
    return <div ref={ref} className="chart"><div className="empty" style={{ height, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{emptyText}</div></div>
  }

  let lo = Math.min(...vals), hi = Math.max(...vals)
  if (yMin !== undefined) lo = Math.min(lo, yMin)
  if (yMax !== undefined) hi = Math.max(hi, yMax)
  if (unit === '%' && hi <= 100 && lo >= 0) { if (hi - lo < 2) lo = Math.max(0, hi - 5) }
  // a flat line sitting on the floor (e.g. all-zero counts) gets headroom above, never a negative axis
  if (hi === lo && yMin !== undefined && lo === yMin) hi = lo + (unit === '%' ? 5 : 1)
  const yt = niceTicks(lo, hi, Math.max(3, Math.floor(ih / 45)))
  const t0 = all[0], t1 = all[all.length - 1] === all[0] ? all[0] + 900 : all[all.length - 1]
  const x = (t: number) => padL + ((t - t0) / (t1 - t0)) * iw
  const y = (v: number) => padT + ih - ((v - yt.lo) / (yt.hi - yt.lo)) * ih
  const xt = timeTicks(t0, t1, iw)

  const paths = shown.map((s) => {
    let d = ''
    let pen = false
    const pts = [...s.points].sort((a, b) => a[0] - b[0])
    for (let i = 0; i < pts.length; i++) {
      const [t, v] = pts[i]
      const gap = i > 0 && t - pts[i - 1][0] > 2.5 * 900
      if (v === null || !isFinite(v)) { pen = false; continue }
      d += `${pen && !gap ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`
      pen = true
    }
    return d
  })
  const singles = shown.map((s) => s.points.filter(([, v], i, arr) => v !== null && (arr[i - 1]?.[1] ?? null) === null && (arr[i + 1]?.[1] ?? null) === null))

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
    const px = e.clientX - r.left
    let best = 0, bd = Infinity
    for (let i = 0; i < all.length; i++) {
      const d = Math.abs(x(all[i]) - px)
      if (d < bd) { bd = d; best = i }
    }
    setHover(best)
  }
  const ht = hover !== null ? all[hover] : null
  const fmtV = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${fmtNum(v, Math.abs(v) < 10 ? 2 : 1)}${unit ? ` ${unit}` : ''}`)

  // end labels: last non-null value per series, de-collided vertically
  let labels: { i: number; y: number; v: number }[] = []
  if (endLabels) {
    labels = shown.map((s, i) => {
      const last = [...s.points].reverse().find((p) => p[1] !== null)
      return last ? { i, y: y(last[1] as number), v: last[1] as number } : null
    }).filter(Boolean) as any
    labels.sort((a, b) => a.y - b.y)
    for (let k = 1; k < labels.length; k++) if (labels[k].y - labels[k - 1].y < 13) labels[k].y = labels[k - 1].y + 13
  }

  return (
    <div className="chart" ref={ref}>
      {(shown.length >= 2 || showTableToggle) && (
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          {shown.length >= 2 ? (
            <div className="legend">
              {shown.map((s, i) => <span key={s.name}><i style={{ background: color(s, i) }} />{s.name}</span>)}
              {series.length > 8 && <span className="faint">+{series.length - 8} more not shown</span>}
            </div>
          ) : <span />}
          {showTableToggle && (
            <button className="btn ghost sm" onClick={() => setTable(!table)} aria-pressed={table}>{table ? 'Chart' : 'Table'}</button>
          )}
        </div>
      )}
      {table ? (
        <div className="table-wrap" style={{ maxHeight: height + 40 }}>
          <table className="t compact">
            <thead><tr><th>Time</th>{shown.map((s) => <th key={s.name} className="num">{s.name}</th>)}</tr></thead>
            <tbody>
              {[...all].reverse().map((t) => (
                <tr key={t}><td className="mono nowrap">{fmtTime(t)}</td>
                  {shown.map((s) => { const p = s.points.find((q) => q[0] === t); return <td key={s.name} className="num">{fmtV(p ? p[1] : null)}</td> })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <svg width={W} height={H} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img"
          aria-label={`Line chart of ${shown.map((s) => s.name).join(', ')}`}>
          {yt.ticks.map((v) => (
            <g key={v}>
              <line x1={padL} x2={padL + iw} y1={y(v)} y2={y(v)} stroke="var(--grid)" strokeWidth={1} />
              <text x={padL - 6} y={y(v) + 3.5} textAnchor="end">{fmtNum(v, 2)}</text>
            </g>
          ))}
          <line x1={padL} x2={padL + iw} y1={padT + ih} y2={padT + ih} stroke="var(--axis)" />
          {xt.ticks.map((t) => (
            <text key={t} x={x(t)} y={H - 6} textAnchor="middle">{fmtTick(t, xt.step)}</text>
          ))}
          {unit && <text x={padL - 6} y={11} textAnchor="end" style={{ fill: 'var(--ink-3)' }}>{unit}</text>}
          {paths.map((d, i) => <path key={i} d={d} fill="none" stroke={color(shown[i], i)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />)}
          {singles.map((pts, i) => pts.map(([t, v]) => <circle key={`${i}-${t}`} cx={x(t)} cy={y(v as number)} r={3} fill={color(shown[i], i)} />))}
          {labels.map((l) => (
            <g key={l.i}>
              <circle cx={padL + iw + 8} cy={l.y} r={3.5} fill={color(shown[l.i], l.i)} />
              <text x={padL + iw + 15} y={l.y + 3.5} style={{ fill: 'var(--ink-2)' }}>{labelText(shown[l.i].name)}</text>
            </g>
          ))}
          {ht !== null && (
            <g pointerEvents="none">
              <line x1={x(ht)} x2={x(ht)} y1={padT} y2={padT + ih} stroke="var(--ink-4)" strokeDasharray="3 3" />
              {shown.map((s, i) => {
                const p = s.points.find((q) => q[0] === ht)
                return p && p[1] !== null ? <circle key={i} cx={x(ht)} cy={y(p[1])} r={4.5} fill={color(s, i)} stroke="var(--surface-2)" strokeWidth={2} /> : null
              })}
            </g>
          )}
        </svg>
      )}
      {!table && ht !== null && (
        <div className="tip" style={{ left: Math.min(Math.max(0, x(ht) + 12), W - 220), top: 30 }}>
          <div className="t">{fmtTime(ht)}</div>
          {shown.map((s, i) => {
            const p = s.points.find((q) => q[0] === ht)
            return (
              <div className="r" key={s.name}>
                {shown.length > 1 && <span className="swatch" style={{ background: color(s, i) }} />}
                <span className="ellipsis" style={{ maxWidth: 220 }}>{s.name}</span>
                <b>{fmtV(p ? p[1] : null)}</b>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function Sparkline({ points, width = 120, height = 28 }: { points: [number, number | null][]; width?: number; height?: number }) {
  const v = points.map((p) => p[1]).filter((x): x is number => x !== null)
  if (v.length < 2) return null
  const lo = Math.min(...v), hi = Math.max(...v)
  const t0 = points[0][0], t1 = points[points.length - 1][0]
  const X = (t: number) => ((t - t0) / (t1 - t0 || 1)) * (width - 4) + 2
  const Y = (x: number) => height - 3 - ((x - lo) / (hi - lo || 1)) * (height - 6)
  let d = ''
  let pen = false
  for (const [t, x] of points) {
    if (x === null) { pen = false; continue }
    d += `${pen ? 'L' : 'M'}${X(t).toFixed(1)},${Y(x).toFixed(1)}`
    pen = true
  }
  return <svg width={width} height={height} aria-hidden="true"><path d={d} fill="none" stroke="var(--s1)" strokeWidth={1.5} strokeLinejoin="round" /></svg>
}

export function Meter({ value, max = 100, label, tone }: { value: number; max?: number; label?: React.ReactNode; tone?: 'good' | 'warning' | 'critical' }) {
  const pct = Math.max(0, Math.min(100, (value / (max || 1)) * 100))
  const c = tone === 'critical' ? 'var(--critical)' : tone === 'warning' ? 'var(--warning)' : 'var(--s1)'
  return (
    <div className="stack" style={{ gap: 4 }}>
      {label && <div className="row small" style={{ justifyContent: 'space-between' }}>{label}</div>}
      <div className="progress" style={{ height: 8 }}><div style={{ width: `${pct}%`, background: c }} /></div>
    </div>
  )
}
