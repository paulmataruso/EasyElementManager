// Topology icons, one per graph node kind (shared by the diagram and its context menu).
import React from 'react'

// ---------------------------------------------------------------- icons (topology only)
const ic = (d: React.ReactNode) => ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
)
const TI: Record<string, (p: { size?: number }) => React.ReactElement> = {
  core: ic(<><path d="M7 18.5a4.5 4.5 0 0 1-.7-8.95 6 6 0 0 1 11.5-1.3A4.2 4.2 0 0 1 17.2 18.5z" /><path d="M9.5 14.5h5" /></>),
  tower: ic(<><path d="M12 11v10M8.5 21L12 11l3.5 10M9.7 17.5h4.6" /><circle cx="12" cy="8" r="1.5" /><path d="M8.6 4.6a4.8 4.8 0 0 0 0 6.8M15.4 4.6a4.8 4.8 0 0 1 0 6.8" /></>),
  clock: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>),
  satellite: ic(<><path d="M10.5 6.5l7 7-3 3-7-7z" /><path d="M12.5 4.5l2-2 3 3-2 2M6.5 10.5l-2 2 3 3 2-2" /><path d="M14.5 19a4.5 4.5 0 0 0 4.5-4.5M14.5 22A7.5 7.5 0 0 0 22 14.5" /></>),
  router: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M9.5 9.5L7 7m0 0v2.4M7 7h2.4M14.5 14.5L17 17m0 0v-2.4m0 2.4h-2.4M14.5 9.5L17 7m0 0h-2.4M17 7v2.4M9.5 14.5L7 17m0 0h2.4M7 17v-2.4" /></>),
  link: ic(<><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>),
  globe: ic(<><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.4 2.6 3.5 5.4 3.5 8.5s-1.1 5.9-3.5 8.5C9.6 17.9 8.5 15.1 8.5 12s1.1-5.9 3.5-8.5z" /></>),
  route: ic(<><path d="M12 3v18M12 5h6l2 2.5-2 2.5h-6M12 12H6l-2 2.5L6 17h6" /></>),
  iface: ic(<><rect x="4" y="6" width="16" height="12" rx="2" /><path d="M8 10v4M12 10v4M16 10v4" /></>),
  tag: ic(<><path d="M3.5 12.5V4.5h8l9 9-8 8z" /><circle cx="7.8" cy="8.8" r="1.2" /></>),
  bbu: ic(<><rect x="2.5" y="6" width="19" height="12" rx="2" /><path d="M6 10h5M6 14h3" /><circle cx="15" cy="12" r=".9" /><circle cx="18" cy="12" r=".9" /></>),
  cpu: ic(<><rect x="6" y="6" width="12" height="12" rx="2" /><rect x="9.5" y="9.5" width="5" height="5" rx="1" /><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" /></>),
  pulse: ic(<path d="M3 12h4l2-5.5 4 11 2-5.5h6" />),
  eth: ic(<><path d="M5 4.5h14v10.5h-3V19H8v-4H5z" /><path d="M9 8v2.5M12 8v2.5M15 8v2.5" /></>),
  fiber: ic(<><circle cx="6.5" cy="12" r="3" /><circle cx="17.5" cy="12" r="3" /><path d="M9.5 12h5" /></>),
  radio: ic(<><rect x="7.5" y="9" width="9" height="12" rx="1.5" /><path d="M10.5 13h3M10.5 16h3" /><path d="M9 6a4.5 4.5 0 0 1 6 0M6.5 3.5a8 8 0 0 1 11 0" /></>),
  hub: ic(<><rect x="3" y="7" width="18" height="7" rx="1.5" /><path d="M7 10.5h.01M10 10.5h.01" /><path d="M7 14v3.5M12 14v3.5M17 14v3.5" /><circle cx="7" cy="19.5" r="1.3" /><circle cx="12" cy="19.5" r="1.3" /><circle cx="17" cy="19.5" r="1.3" /></>),
  dot: ic(<><circle cx="12" cy="12" r="3" /><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4" /></>),
  sector: ic(<><path d="M12 13L5.6 6.6a9 9 0 0 1 12.8 0z" /><path d="M12 13v8" /></>),
  wave: ic(<path d="M2.5 12c1.6-4 3.2-4 4.8 0s3.2 4 4.8 0 3.2-4 4.8 0 3.2 4 4.6 0" />),
  hex: ic(<><path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" /><circle cx="12" cy="12" r="2.2" /></>),
  hexnr: ic(<><path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" /><path d="M12 7.5l3.9 2.25v4.5L12 16.5l-3.9-2.25v-4.5z" /></>),
}
const KIND_ICON: Record<string, string> = {
  mme: 'core', amf: 'core', x2: 'tower', x2nr: 'tower', xn: 'tower', ntp: 'clock', sync: 'satellite',
  router: 'router', sctp: 'link', ipv4: 'globe', ipv6: 'globe', route: 'route', interface: 'iface', vlan: 'tag', lagport: 'tag', bridge: 'tag',
  baseband: 'bbu', enodeb: 'cpu', gnbdu: 'cpu', gnbcucp: 'cpu', gnbcuup: 'cpu', nodeb: 'cpu', bts: 'cpu', clock: 'pulse',
  tnport: 'eth', syncport: 'pulse', riport: 'fiber', radio: 'radio', iru: 'hub', radiodot: 'dot', sector: 'sector',
  carrier: 'wave', nrcarrier: 'wave', lte: 'hex', nr: 'hexnr', cellgroup: 'hex', placeholder: 'hex', sfp: 'fiber', rilink: 'link',
}
export const KindIcon = ({ kind, size }: { kind: string; size?: number }) => {
  const C = TI[KIND_ICON[kind] || 'cpu']
  return <C size={size} />
}

