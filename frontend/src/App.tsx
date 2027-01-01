import React, { lazy, Suspense, useEffect, useState } from 'react'
import { NavLink, Navigate, Route, Routes } from 'react-router-dom'
import { ActionDialog, ChangesetDrawer } from './components/Mo'
import { ConfirmProvider, Spinner, ago, useConfirm } from './components/ui'
import { I } from './icons'
import { BrandMark, BrandName } from './components/Brand'
import { LANDING, api } from './api'
import { AuthProvider, ChangesetProvider, MomProvider, StatusProvider, ToastProvider, errText, useAuth, useChangeset, useSocketState, useStatus, useToast } from './store'
import Login from './pages/Login'

const Dashboard = lazy(() => import('./pages/Dashboard'))
const Alarms = lazy(() => import('./pages/Alarms'))
const Config = lazy(() => import('./pages/Config'))
const Radio = lazy(() => import('./pages/Radio'))
const Fastconfig = lazy(() => import('./pages/Fastconfig'))
const Capture = lazy(() => import('./pages/Capture'))
const Equipment = lazy(() => import('./pages/Equipment'))
const Transport = lazy(() => import('./pages/Transport'))
const Scell = lazy(() => import('./pages/Scell'))
const Ipsec = lazy(() => import('./pages/Ipsec'))
const Rftune = lazy(() => import('./pages/Rftune'))
const Ues = lazy(() => import('./pages/Ues'))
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
const Sync = lazy(() => import('./pages/Sync'))
const SyncE = lazy(() => import('./pages/SyncE'))
const Ospf = lazy(() => import('./pages/Ospf'))
const Diagnostics = lazy(() => import('./pages/Diagnostics'))
const Health = lazy(() => import('./pages/Health'))
const Alerting = lazy(() => import('./pages/Alerting'))
const Rename = lazy(() => import('./pages/Rename'))
const Compliance = lazy(() => import('./pages/Compliance'))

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
    { to: '/diagnostics', label: 'Diagnostics', icon: 'search' },
    { to: '/health', label: 'Self-test', icon: 'check' },
    { to: '/stats', label: 'Statistics', icon: 'chart' },
    { to: '/ues', label: 'Connected UEs', icon: 'users' },
    { to: '/logs', label: 'Logs & diagnostics', icon: 'log' },
    { to: '/report', label: 'Site report', icon: 'file' },
  ] },
  { group: 'Configure', items: [
    { to: '/fastconfig', label: 'Fast Lab', icon: 'zap' },
    { to: '/radio', label: 'Radio & cells', icon: 'radio' },
    { to: '/scell', label: 'Carrier aggregation', icon: 'layers' },
    { to: '/rftune', label: 'RF tuning advisor', icon: 'wand' },
    { to: '/equipment', label: 'Equipment & sync', icon: 'chip' },
    { to: '/sync', label: 'Synchronization', icon: 'clock' },
    { to: '/synce', label: 'SyncE', icon: 'power' },
    { to: '/transport', label: 'Transport', icon: 'network' },
    { to: '/ospf', label: 'OSPF', icon: 'model' },
    { to: '/ipsec', label: 'IPsec', icon: 'lock' },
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
    { to: '/compliance', label: 'Compliance', icon: 'check' },
  ] },
  { group: 'Tools', items: [
    { to: '/capture', label: 'Packet capture', icon: 'search' },
    { to: '/terminals', label: 'Terminals', icon: 'terminal' },
    { to: '/files', label: 'Files', icon: 'folder' },
    { to: '/fileserver', label: 'File server', icon: 'server' },
    { to: '/coverage', label: 'Model coverage', icon: 'model' },
    { to: '/alerting', label: 'Alerting', icon: 'zap' },
    { to: '/settings', label: 'Settings', icon: 'settings' },
  ] },
]

/** Emergency RF cut: locks every cell (reversible). Flashes red while RF is blocked. */
function BlockRanButton() {
  const confirm = useConfirm()
  const toast = useToast()
  const [st, setSt] = useState<{ blocked: boolean; total: number; locked: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const load = () => api.get<any>('/api/ran/rf-state').then(setSt).catch(() => {})
  useEffect(() => { load(); const t = setInterval(load, 10000); return () => clearInterval(t) }, [])
  const blocked = !!st?.blocked
  const toggle = async () => {
    if (blocked) {
      if (!(await confirm({ title: 'Unblock RAN and restore RF?', confirm: 'Unblock RAN', body: 'This UNLOCKS all cells and restores radio transmission.' }))) return
      setBusy(true)
      try { await api.post('/api/ran/unblock', {}); toast.push('ok', 'RAN unblocked — all cells unlocked') } catch (e) { toast.push('error', errText(e)) } finally { setBusy(false); load() }
    } else {
      if (!(await confirm({ title: 'Block RAN — cut all RF?', danger: true, confirm: 'Block RAN', typeToConfirm: 'BLOCK', body: 'This LOCKS every cell and immediately stops all radio transmission. Active traffic will drop.' }))) return
      setBusy(true)
      try { await api.post('/api/ran/block', {}); toast.push('ok', 'RAN blocked — all cells locked') } catch (e) { toast.push('error', errText(e)) } finally { setBusy(false); load() }
    }
  }
  if (!st || st.total === 0) return null
  return (
    <button className={`btn sm block-ran ${blocked ? 'active' : ''}`} onClick={toggle} disabled={busy}
      title={blocked ? `RAN blocked — ${st.locked}/${st.total} cells locked. Click to restore.` : 'Cut all RF (lock every cell)'}>
      {busy ? <span className="spinner" /> : <I.alertOct />} <span className="tb-label">{blocked ? 'RAN blocked' : 'Block RAN'}</span>
    </button>
  )
}

type Unit = { dn: string; label: string }
/** Reboot the whole node (restart the baseband FRU) or just the radio units. Each restart is a typed-confirm
 *  restartUnit action through the shared ActionDialog; radios are rebooted one dialog at a time. */
function RebootButtons() {
  const [baseband, setBaseband] = useState<Unit | null>(null)
  const [radios, setRadios] = useState<Unit[]>([])
  const [dlg, setDlg] = useState<Unit | null>(null)
  const [rest, setRest] = useState<Unit[]>([])
  useEffect(() => {
    let off = false
    api.get<any>('/api/topology/graph').then((g) => {
      if (off) return
      const nodes: any[] = g.nodes || g.graph?.nodes || []
      const isFru = (n: any) => typeof n.dn === 'string' && n.dn.includes('FieldReplaceableUnit')
      const bb = nodes.find((n) => n.kind === 'baseband' && isFru(n))
      setBaseband(bb ? { dn: bb.dn, label: bb.label || 'the baseband' } : null)
      setRadios(nodes.filter((n) => (n.kind === 'radio' || n.kind === 'radiodot') && isFru(n)).map((n) => ({ dn: n.dn, label: n.label || 'radio' })))
    }).catch(() => {})
    return () => { off = true }
  }, [])
  const closeDlg = () => setRest((r) => { if (r.length) { setDlg(r[0]); return r.slice(1) } setDlg(null); return [] })
  if (!baseband) return null
  return (
    <>
      <button className="btn sm" onClick={() => { setRest([]); setDlg({ dn: baseband.dn, label: 'the whole node' }) }}
        title="Restart the baseband — reboots the whole node; every cell and radio is down for several minutes and this manager loses the node until it returns">
        <I.power /> <span className="tb-label">Reboot BBU</span>
      </button>
      {radios.length > 0 && (
        <button className="btn sm" onClick={() => { setRest(radios.slice(1)); setDlg(radios[0]) }}
          title={`Restart ${radios.length} radio unit${radios.length > 1 ? 's' : ''} only — cells carried by them drop while they come back; the baseband stays up`}>
          <I.radio /> <span className="tb-label">Reboot radios</span>
        </button>
      )}
      {dlg && <ActionDialog dn={dlg.dn} action="restartUnit" presetParams={{ restartInfo: `Reboot ${dlg.label} from the toolbar` }}
        onClose={closeDlg} />}
    </>
  )
}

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
  const confirm = useConfirm()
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
        <RebootButtons />
        <BlockRanButton />
        <span className="sep" />
        <button className={`btn ${cs.changes.length ? 'primary' : ''}`} onClick={() => cs.setOpen(!cs.open)}
          title={cs.changes.length ? `${cs.changes.length} pending change${cs.changes.length > 1 ? 's' : ''}` : 'No pending changes'}>
          <I.edit /> <span className="tb-label">{cs.changes.length ? `${cs.changes.length} pending change${cs.changes.length > 1 ? 's' : ''}` : 'No pending changes'}</span>
          {cs.changes.length > 0 && <span className="tb-count">{cs.changes.length}</span>}
        </button>
        {cs.changes.length > 0 && (
          <button className="btn ghost sm" title="Discard all pending changes"
            onClick={async () => { if (await confirm({ title: 'Discard all pending changes?', danger: true, confirm: 'Discard pending' })) cs.clear() }}>
            <I.trash /> <span className="tb-label">Cancel pending</span>
          </button>
        )}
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
            <Route path="/fastconfig" element={<Fastconfig />} />
            <Route path="/capture" element={<Capture />} />
            <Route path="/equipment" element={<Equipment />} />
            <Route path="/sync" element={<Sync />} />
            <Route path="/synce" element={<SyncE />} />
            <Route path="/ospf" element={<Ospf />} />
            <Route path="/diagnostics" element={<Diagnostics />} />
            <Route path="/health" element={<Health />} />
            <Route path="/alerting" element={<Alerting />} />
            <Route path="/rename" element={<Rename />} />
            <Route path="/compliance" element={<Compliance />} />
            <Route path="/transport" element={<Transport />} />
            <Route path="/scell" element={<Scell />} />
            <Route path="/ipsec" element={<Ipsec />} />
            <Route path="/rftune" element={<Rftune />} />
            <Route path="/ues" element={<Ues />} />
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

