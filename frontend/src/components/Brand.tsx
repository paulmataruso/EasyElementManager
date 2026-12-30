import React from 'react'

/** EasyElementManager mark: the Easy house ring badge (shared with EasyRMM, EasyDNS, EasyPatch)
 *  carrying one manager — the baseband unit (green) — reaching its managed elements (aqua).
 *  Master: docs/brand/eem-mark.svg. */
export function BrandMark({ size = 28 }: { size?: number }) {
  const id = 'bm' + React.useId().replace(/[^a-zA-Z0-9]/g, '')
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}a`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#35f2ed" /><stop offset="1" stopColor="#00a9d6" />
        </linearGradient>
        <linearGradient id={`${id}n`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#b4ff43" /><stop offset="1" stopColor="#00c985" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="14.2" fill="#102b39" stroke="#1c5667" strokeWidth="1.6" />
      <path d="M16 16V8M16 16v8M16 16H8M16 16h8" fill="none" stroke={`url(#${id}a)`} strokeWidth="1.7" strokeLinecap="round" />
      <g fill={`url(#${id}a)`}>
        <circle cx="16" cy="8" r="2.1" /><circle cx="16" cy="24" r="2.1" />
        <circle cx="8" cy="16" r="2.1" /><circle cx="24" cy="16" r="2.1" />
      </g>
      <rect x="12.7" y="12.7" width="6.6" height="6.6" rx="1.7" fill={`url(#${id}n)`} />
      <g fill="#102b39">
        <rect x="14" y="14.5" width="4" height="0.85" rx="0.4" />
        <rect x="14" y="16.65" width="4" height="0.85" rx="0.4" />
      </g>
    </svg>
  )
}

/** Product name as a wordmark: "Easy" regular in the accent colour, "ElementManager" semibold. */
export function BrandName() {
  return <span className="brand-name"><span className="brand-easy">Easy</span>ElementManager</span>
}

export type Led = { label: string; tone: 'good' | 'warning' | 'critical' | 'info' | 'live' | ''; value?: React.ReactNode; title?: string }

/** A front-panel strip for one device: name plate, vent mesh, and LEDs that only show real state. */
export function Faceplate({ name, sub, leds, children }: { name: React.ReactNode; sub?: React.ReactNode; leds: Led[]; children?: React.ReactNode }) {
  return (
    <div className="faceplate">
      <div className="fp-row">
        <div style={{ minWidth: 0 }}>
          <div className="fp-name ellipsis">{name}</div>
          {sub && <div className="fp-sub ellipsis">{sub}</div>}
        </div>
        <span className="spacer" style={{ flex: 1 }} />
        <div className="leds" role="group" aria-label="Status">
          {leds.map((l) => (
            <span key={l.label} className={`led ${l.tone}`} title={l.title}><i aria-hidden="true" />{l.label}{l.value != null && <b>{l.value}</b>}</span>
          ))}
        </div>
        {children}
      </div>
    </div>
  )
}
