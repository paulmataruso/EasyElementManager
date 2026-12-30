// Minimal stroke icon set (24px grid, 1.8 stroke).
import React from 'react'

type P = React.SVGProps<SVGSVGElement> & { size?: number }
const mk = (d: React.ReactNode) => ({ size = 16, ...p }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}>{d}</svg>
)

export const I = {
  server: mk(<><rect x="3" y="4" width="18" height="7" rx="1.5" /><rect x="3" y="13" width="18" height="7" rx="1.5" /><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6" /></>),
  users: mk(<><circle cx="9" cy="8" r="3.2" /><path d="M3.5 20a5.5 5.5 0 0 1 11 0" /><path d="M16 5.2a3.2 3.2 0 0 1 0 5.9M17.5 20a5.5 5.5 0 0 0-3-4.9" /></>),
  grid: mk(<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>),
  folderOpen: mk(<><path d="M3 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1H7.5a2 2 0 0 0-1.9 1.4L3 19z" /><path d="M3 19l2.6-7.6A2 2 0 0 1 7.5 10H21l-2.7 7.7A2 2 0 0 1 16.4 19z" /></>),
  bulk: mk(<><path d="M4 6h10M4 12h10M4 18h10" /><path d="M17 8l3-3-3-3M17 14l3-3-3-3" transform="translate(0 4)" /></>),
  model: mk(<><circle cx="12" cy="5" r="2.2" /><circle cx="5" cy="19" r="2.2" /><circle cx="19" cy="19" r="2.2" /><path d="M12 7.2v4.3M12 11.5l-5.5 5.6M12 11.5l5.5 5.6" /></>),
  wand: mk(<><path d="M4 20L15 9" /><path d="M14 4v3M12.5 5.5h3M19 9v3M17.5 10.5h3M18 3v2M17 4h2" /></>),
  overview: mk(<><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>),
  alarm: mk(<><path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4z" /><path d="M10 21h4" /></>),
  tree: mk(<><rect x="3" y="3" width="6" height="5" rx="1" /><rect x="15" y="9" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M6 8v10.5h9M6 11.5h9" /></>),
  radio: mk(<><path d="M12 13v8" /><circle cx="12" cy="11" r="2" /><path d="M7.8 6.8a6 6 0 0 0 0 8.4M16.2 6.8a6 6 0 0 1 0 8.4M5 4a10 10 0 0 0 0 14M19 4a10 10 0 0 1 0 14" /></>),
  chip: mk(<><rect x="5" y="5" width="14" height="14" rx="2" /><rect x="9" y="9" width="6" height="6" rx="1" /><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" /></>),
  network: mk(<><rect x="9" y="2" width="6" height="5" rx="1" /><rect x="2" y="17" width="6" height="5" rx="1" /><rect x="16" y="17" width="6" height="5" rx="1" /><path d="M12 7v5M5 17v-3h14v3" /></>),
  chart: mk(<><path d="M3 3v18h18" /><path d="M7 15l4-5 3 3 5-7" /></>),
  log: mk(<><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6M8 13h8M8 17h6" /></>),
  package: mk(<><path d="M21 8l-9-5-9 5 9 5z" /><path d="M3 8v8l9 5 9-5V8M12 13v8" /></>),
  backup: mk(<><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" /></>),
  key: mk(<><circle cx="8" cy="15" r="4" /><path d="M11 12l9-9M17 6l3 3M15 8l2 2" /></>),
  terminal: mk(<><rect x="2" y="4" width="20" height="16" rx="2" /><path d="M6 9l3 3-3 3M12 15h5" /></>),
  history: mk(<><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 2" /></>),
  expandAll: mk(<path d="M7 15l5 5 5-5M7 9l5-5 5 5" />),
  collapseAll: mk(<path d="M7 20l5-5 5 5M7 4l5 5 5-5" />),
  folder: mk(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />),
  file: mk(<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h6" /></>),
  settings: mk(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>),
  search: mk(<><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></>),
  chevron: mk(<path d="M9 6l6 6-6 6" />),
  down: mk(<path d="M6 9l6 6 6-6" />),
  x: mk(<path d="M18 6L6 18M6 6l12 12" />),
  plus: mk(<path d="M12 5v14M5 12h14" />),
  trash: mk(<><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" /></>),
  edit: mk(<><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M14 6l4 4" /></>),
  refresh: mk(<><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5M3 21v-5h5" /></>),
  play: mk(<path d="M7 4l13 8-13 8z" />),
  zap: mk(<path d="M13 2L4 14h7l-1 8 9-12h-7z" />),
  lock: mk(<><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>),
  unlock: mk(<><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 7.8-1.2" /></>),
  download: mk(<><path d="M12 3v12M7 10l5 5 5-5" /><path d="M5 21h14" /></>),
  upload: mk(<><path d="M12 21V9M7 14l5-5 5 5" /><path d="M5 3h14" /></>),
  undo: mk(<><path d="M9 14L4 9l5-5" /><path d="M4 9h11a5 5 0 0 1 0 10h-3" /></>),
  check: mk(<path d="M5 12l5 5L20 7" />),
  checkCircle: mk(<><circle cx="12" cy="12" r="9" /><path d="M8 12l3 3 5-6" /></>),
  alertTri: mk(<><path d="M12 3l10 18H2z" /><path d="M12 10v4M12 17.5v.01" /></>),
  alertOct: mk(<><path d="M8 2h8l6 6v8l-6 6H8l-6-6V8z" /><path d="M12 8v5M12 16.5v.01" /></>),
  info: mk(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8v.01" /></>),
  minusCircle: mk(<><circle cx="12" cy="12" r="9" /><path d="M8 12h8" /></>),
  circle: mk(<circle cx="12" cy="12" r="8" />),
  logout: mk(<><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="M16 17l5-5-5-5M21 12H9" /></>),
  menu: mk(<path d="M4 6h16M4 12h16M4 18h16" />),
  code: mk(<path d="M8 6l-6 6 6 6M16 6l6 6-6 6" />),
  copy: mk(<><rect x="8" y="8" width="13" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>),
  layers: mk(<><path d="M12 2l10 6-10 6L2 8z" /><path d="M2 14l10 6 10-6" /></>),
  external: mk(<><path d="M14 3h7v7M10 14L21 3" /><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" /></>),
  pin: mk(<><path d="M12 17v5M9 3h6l-1 6 4 4H6l4-4z" /></>),
  diff: mk(<><path d="M6 3v12M3 6h6M15 18h6" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /></>),
  power: mk(<><path d="M12 2v10" /><path d="M5.6 6.6a9 9 0 1 0 12.8 0" /></>),
  clock: mk(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>),
}

export const SevIcon = ({ sev, size = 14 }: { sev: string; size?: number }) => {
  const s = (sev || '').toUpperCase()
  if (s === 'CRITICAL') return <I.alertOct size={size} />
  if (s === 'MAJOR') return <I.alertTri size={size} />
  if (s === 'MINOR') return <I.alertTri size={size} />
  if (s === 'CLEARED') return <I.checkCircle size={size} />
  return <I.info size={size} />
}
