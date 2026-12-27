import React, { lazy, Suspense, useEffect, useState } from 'react'
import { NavLink, Navigate, Route, Routes } from 'react-router-dom'
import { ChangesetDrawer } from './components/Mo'
import { ConfirmProvider, Spinner, ago } from './components/ui'
import { I } from './icons'
import { BrandMark, BrandName } from './components/Brand'
import { LANDING } from './api'
import { AuthProvider, ChangesetProvider, MomProvider, StatusProvider, ToastProvider, useAuth, useChangeset, useSocketState, useStatus } from './store'
import Login from './pages/Login'

const Dashboard = lazy(() => import('./pages/Dashboard'))
const Alarms = lazy(() => import('./pages/Alarms'))
const Config = lazy(() => import('./pages/Config'))
const Radio = lazy(() => import('./pages/Radio'))
const Equipment = lazy(() => import('./pages/Equipment'))
const Transport = lazy(() => import('./pages/Transport'))
const Stats = lazy(() => import('./pages/Stats'))
const Logs = lazy(() => import('./pages/Logs'))
const Software = lazy(() => import('./pages/Software'))
const Backups = lazy(() => import('./pages/Backups'))
const Licenses = lazy(() => import('./pages/Licenses'))
const History = lazy(() => import('./pages/History'))
const Changes = lazy(() => import('./pages/Changes'))
const Terminals = lazy(() => import('./pages/Terminals'))
const Files = lazy(() => import('./pages/Files'))
const FileServer = lazy(() => import('./pages/FileServer'))
const Settings = lazy(() => import('./pages/Settings'))
const Coverage = lazy(() => import('./pages/Coverage'))
const Bulk = lazy(() => import('./pages/Bulk'))
const ConfigFiles = lazy(() => import('./pages/ConfigFiles'))
const MoGraph = lazy(() => import('./pages/MoGraph'))
const Tasks = lazy(() => import('./pages/Tasks'))
const Report = lazy(() => import('./pages/Report'))
const SiteGen = lazy(() => import('./pages/SiteGen'))

export default function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <Gate />
      </AuthProvider>
    </ToastProvider>
  )
}

function Gate() {
  const { user, ready } = useAuth()
  if (!ready) return <div className="login"><Spinner label="Loading…" /></div>
  if (!user) return <Login />
  return (
    <ConfirmProvider>
      <StatusProvider>
        <MomProvider>
          <ChangesetProvider>
            <Shell />
          </ChangesetProvider>
        </MomProvider>
      </StatusProvider>
    </ConfirmProvider>
  )
}

const NAV: { group: string; items: { to: string; label: string; icon: keyof typeof I }[] }[] = [
  { group: 'Monitor', items: [
    { to: '/', label: 'Overview', icon: 'overview' },
    { to: '/alarms', label: 'Alarms', icon: 'alarm' },
    { to: '/stats', label: 'Statistics', icon: 'chart' },
    { to: '/logs', label: 'Logs & diagnostics', icon: 'log' },
    { to: '/report', label: 'Site report', icon: 'file' },
  ] },
  { group: 'Configure', items: [
    { to: '/radio', label: 'Radio & cells', icon: 'radio' },
    { to: '/equipment', label: 'Equipment & sync', icon: 'chip' },
    { to: '/transport', label: 'Transport', icon: 'network' },
    { to: '/config', label: 'Configuration (MOs)', icon: 'tree' },
    { to: '/mograph', label: 'MO graph', icon: 'layers' },
    { to: '/bulk', label: 'Bulk edit', icon: 'bulk' },
    { to: '/cfgfiles', label: 'Config files', icon: 'file' },
    { to: '/tasks', label: 'Tasks', icon: 'wand' },
    { to: '/sitegen', label: 'Site generator', icon: 'package' },
  ] },
  { group: 'Maintain', items: [
    { to: '/software', label: 'Software', icon: 'package' },
    { to: '/backups', label: 'Backups', icon: 'backup' },
    { to: '/licenses', label: 'Licenses', icon: 'key' },
    { to: '/history', label: 'History', icon: 'history' },
    { to: '/changes', label: 'Changes', icon: 'diff' },
  ] },
  { group: 'Tools', items: [
    { to: '/terminals', label: 'Terminals', icon: 'terminal' },
    { to: '/files', label: 'Files', icon: 'folder' },
    { to: '/fileserver', label: 'File server', icon: 'server' },
    { to: '/coverage', label: 'Model coverage', icon: 'model' },
    { to: '/settings', label: 'Settings', icon: 'settings' },
  ] },
]

function Shell() {
  const [pinned, setPinned] = useState(() => localStorage.getItem('bbu.nav') === 'c')
  // narrow screens get the icon rail automatically; the menu button opens the full sidebar over the page
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 1100px)').matches)
  const [navOpen, setNavOpen] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1100px)')
    const on = () => { setNarrow(mq.matches); setNavOpen(false) }
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  const collapsed = narrow ? !navOpen : pinned
  const { status, alarmSummary } = useStatus()
  const { user, logout } = useAuth()
  const cs = useChangeset()
  const sock = useSocketState()
  const n = status?.node
  const idx = status?.index
  const connTone = !status ? 'neutral' : n?.ready && n?.netconf_session ? 'good' : n?.error || n?.netconf_error ? 'critical' : 'warning'
  const connLabel = !status ? 'Connecting…' : n?.ready && n?.netconf_session ? 'Connected' : n?.error || n?.netconf_error ? 'Disconnected' : 'Connecting…'
  const toggle = () => {
    if (narrow) { setNavOpen(!navOpen); return }
    localStorage.setItem('bbu.nav', pinned ? '' : 'c')
    setPinned(!pinned)
  }
  const sevMax = alarmSummary ? (alarmSummary.CRITICAL ? 'critical' : alarmSummary.MAJOR ? 'serious' : alarmSummary.MINOR ? 'warning' : alarmSummary.total ? 'info' : '') : ''
  return (
    <div className={`shell ${narrow ? 'narrow collapsed' : collapsed ? 'collapsed' : ''} ${narrow && navOpen ? 'nav-open' : ''}`}>
      {narrow && navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />}
      <aside className="sidebar">
        <div className="brand">
          <BrandMark />
          {!collapsed && <div><BrandName /><small>Ericsson Baseband manager</small></div>}
        </div>
        <nav className="nav" aria-label="Main">
          {NAV.map((g) => (
            <div key={g.group}>
              <div className="nav-group">{g.group}</div>
              {g.items.map((it) => {
                const Ico = I[it.icon]
                return (
                  <NavLink key={it.to} to={it.to} end={it.to === '/'} title={collapsed ? it.label : undefined} onClick={() => setNavOpen(false)}>
                    <Ico />
                    {!collapsed && <span>{it.label}</span>}
                    {!collapsed && it.to === '/alarms' && alarmSummary?.total > 0 && (
                      <span className="badge row nowrap" style={{ gap: 5 }}><span className={`dot ${sevMax}`} />{alarmSummary.total}</span>
                    )}
                  </NavLink>
                )
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <button className="btn ghost sm" style={{ width: '100%', justifyContent: collapsed ? 'center' : 'flex-start' }} onClick={toggle} aria-label="Toggle sidebar">
            <I.menu /> {!collapsed && (narrow ? 'Close' : 'Collapse')}
          </button>
        </div>
      </aside>
      <header className="topbar">
        <a className="btn ghost sm" href={LANDING} title="All devices"><I.grid /> <span className="tb-label">Devices</span></a>
        <span className="sep" />
        <div className="node">
          <span>{n?.name || 'node'}</span>
          <span className="mono tb-host">{n?.host}</span>
        </div>
        <div className="leds" role="group" aria-label="Node status">
          <span className={`led led-link ${connTone}`} title={n?.error || n?.netconf_error || 'NETCONF session to the node'}>
            <i aria-hidden="true" /><span className="led-k">Link</span> <b>{connLabel}</b>
          </span>
          <span className={`led led-idx ${idx?.status === 'running' ? 'live' : idx?.ts ? 'good' : ''}`} title="Full MO index of the node, refreshed on demand and by snapshots">
            <i aria-hidden="true" /><span className="led-k">Index</span> <b>{idx?.status === 'running' ? 'indexing…' : idx?.ts ? `${idx.count.toLocaleString()} MOs · ${ago(idx.ts)}` : 'pending'}</b>
          </span>
          <span className={`led led-ev ${sock.connected ? 'live' : 'warning'}`} title={sock.connected ? 'Live event stream connected' : 'Live event stream disconnected'}>
            <i aria-hidden="true" /><span className="led-k">Events</span> <b>{sock.connected ? 'live' : 'offline'}</b>
          </span>
          {status?.simulation && (
            <span className="led warning" role="status"
              title={`Simulation mode: ${status.simulation.mos} simulated MOs are mixed into the index, and changes are applied to an in-memory copy only. Nothing is sent to the node.${status.simulation.errors.length ? ' Problems: ' + status.simulation.errors.join('; ') : ''}`}>
              <i aria-hidden="true" /><span className="led-k">Simulation</span> <b>{status.simulation.mos} MOs · writes stay local</b>
            </span>
          )}
          {alarmSummary && (
            <NavLink to="/alarms" className={`led ${sevMax === 'critical' || sevMax === 'serious' ? 'critical' : sevMax === 'warning' ? 'warning' : sevMax === 'info' ? 'info' : 'good'}`} title="Active alarms" style={{ textDecoration: 'none' }}>
              <i aria-hidden="true" /><span className="led-k">Alarms</span> <b>{alarmSummary.total || 'none'}</b>
            </NavLink>
          )}
        </div>
        <span className="spacer" />
        <button className={`btn ${cs.changes.length ? 'primary' : ''}`} onClick={() => cs.setOpen(!cs.open)}
          title={cs.changes.length ? `${cs.changes.length} pending change${cs.changes.length > 1 ? 's' : ''}` : 'No pending changes'}>
          <I.edit /> <span className="tb-label">{cs.changes.length ? `${cs.changes.length} pending change${cs.changes.length > 1 ? 's' : ''}` : 'No pending changes'}</span>
          {cs.changes.length > 0 && <span className="tb-count">{cs.changes.length}</span>}
        </button>
        <span className="sep" />
        <span className="small muted tb-user">{user}</span>
        <button className="btn ghost sm icon" title="Sign out" aria-label="Sign out" onClick={logout}><I.logout /></button>
      </header>
      <main className="main">
        <Suspense fallback={<div className="page"><Spinner label="Loading…" /></div>}>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/alarms" element={<Alarms />} />
            <Route path="/config" element={<Config />} />
            <Route path="/radio" element={<Radio />} />
            <Route path="/equipment" element={<Equipment />} />
            <Route path="/transport" element={<Transport />} />
            <Route path="/stats" element={<Stats />} />
            <Route path="/logs" element={<Logs />} />
            <Route path="/software" element={<Software />} />
            <Route path="/backups" element={<Backups />} />
            <Route path="/licenses" element={<Licenses />} />
            <Route path="/history" element={<History />} />
            <Route path="/changes" element={<Changes />} />
            <Route path="/terminals" element={<Terminals />} />
            <Route path="/files" element={<Files />} />
            <Route path="/fileserver" element={<FileServer />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/coverage" element={<Coverage />} />
            <Route path="/bulk" element={<Bulk />} />
            <Route path="/cfgfiles" element={<ConfigFiles />} />
            <Route path="/mograph" element={<MoGraph />} />
            <Route path="/tasks" element={<Tasks />} />
            <Route path="/report" element={<Report />} />
            <Route path="/sitegen" element={<SiteGen />} />
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
        </Suspense>
      </main>
      <ChangesetDrawer />
    </div>
  )
}

