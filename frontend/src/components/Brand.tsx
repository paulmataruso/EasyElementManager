import React from 'react'

/** EasyElementManager mark: a glass tile with an element tree (the managed element and two
 *  managed units), the upper unit lit with the "live" LED. Master: docs/brand/eem-mark.svg. */
export function BrandMark({ size = 28 }: { size?: number }) {
  const id = 'bm' + React.useId().replace(/[^a-zA-Z0-9]/g, '')
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}t`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#245bd0" /><stop offset="1" stopColor="#0a1a42" />
        </linearGradient>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity=".16" /><stop offset=".55" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={`${id}l`} cx=".5" cy=".5" r=".5">
          <stop offset="0" stopColor="#38bdf8" stopOpacity=".75" /><stop offset="1" stopColor="#38bdf8" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="7.5" fill={`url(#${id}t)`} />
      <rect x="1" y="1" width="30" height="30" rx="7.5" fill={`url(#${id}g)`} />
      <rect x="1.5" y="1.5" width="29" height="29" rx="7" fill="none" stroke="#93c5fd" strokeOpacity=".55" />
      <path d="M9.5 9.5v13.5M9.5 16h6M9.5 23h6" fill="none" stroke="#93c5fd" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="6" y="6" width="7" height="7" rx="2" fill="#e8eef8" />
      <rect x="15" y="13" width="11" height="6" rx="2" fill="#e8eef8" />
      <rect x="15" y="20" width="11" height="6" rx="2" fill="#e8eef8" />
      <circle cx="22.8" cy="16" r="4" fill={`url(#${id}l)`} />
      <circle cx="22.8" cy="16" r="1.5" fill="#0ea5e9" />
      <circle cx="22.8" cy="23" r="1.5" fill="#1e3a8a" />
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
