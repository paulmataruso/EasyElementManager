import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { ErrorBox, Field, Modal, SearchBox, Spinner, ago } from '../components/ui'
import { I } from '../icons'
import { BrandMark, BrandName, Faceplate } from '../components/Brand'
import { errText } from '../store'

type Device = {
  id: string; name: string; host: string; group: string; state: string; authorized: boolean
  last_login: number | null; last_user: string | null; last_seen: number | null; added: number; monitor: boolean
  has_credentials: boolean; facts: Record<string, any>; error?: string | null; ports?: Record<string, number>
}

type Folder = { name: string; path: string; folders: Folder[]; devices: Device[] }

const STATE_TONE: Record<string, string> = { online: 'good', degraded: 'warning', connecting: 'warning', error: 'critical', idle: 'neutral' }
const STATE_LABEL: Record<string, string> = { online: 'Online', degraded: 'Degraded', connecting: 'Connecting', error: 'Unreachable', idle: 'Not monitored' }

const open = (d: Device) => { location.href = `/d/${encodeURIComponent(d.id)}/` }

function buildTree(devs: Device[]): Folder {
  const root: Folder = { name: '', path: '', folders: [], devices: [] }
  for (const d of devs) {
    const parts = (d.group || '').split('/').map((x) => x.trim()).filter(Boolean)
    let f = root
    let path = ''
    for (const p of parts) {
      path = path ? `${path}/${p}` : p
      let nx = f.folders.find((x) => x.name === p)
      if (!nx) {
        nx = { name: p, path, folders: [], devices: [] }
        f.folders.push(nx)
      }
      f = nx
    }
    f.devices.push(d)
  }
  const sort = (f: Folder) => {
    f.folders.sort((a, b) => a.name.localeCompare(b.name))
    f.devices.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    f.folders.forEach(sort)
  }
  sort(root)
  return root
}

const countDevices = (f: Folder): number => f.devices.length + f.folders.reduce((n, x) => n + countDevices(x), 0)

export default function Landing() {
  const [devs, setDevs] = useState<Device[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [sel, setSel] = useState<string | null>(() => localStorage.getItem('bbu.lastDevice'))
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<Device | null>(null)
  const [closed, setClosed] = useState<Record<string, boolean>>(() => JSON.parse(localStorage.getItem('bbu.treeClosed') || '{}'))
  const [notice, setNotice] = useState<string | null>(null)

  const load = () => api.get<Device[]>('/api/devices').then((d) => { setDevs(d); setErr(null) }).catch((e) => setErr(errText(e)))

  useEffect(() => {
    // Old single-device links (/config?dn=...) continue in the last used device
    const legacy = location.pathname !== '/' ? location.pathname + location.search : null
    api.get('/api/auth/me').then((me) => {
      const last = me.last || localStorage.getItem('bbu.lastDevice')
      if (legacy && last && me.devices?.[last]) {
        location.replace(`/d/${encodeURIComponent(last)}${legacy}`)
        return
      }
      if (legacy) {
        history.replaceState(null, '', '/')
        setNotice('Choose the device to open that link on.')
      }
      load()
    }).catch(() => load())
    const t = setInterval(load, 15000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => localStorage.setItem('bbu.treeClosed', JSON.stringify(closed)), [closed])

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return (devs || []).filter((d) => !f || [d.name, d.host, d.group, d.facts?.site, d.facts?.product].some((x) => String(x || '').toLowerCase().includes(f)))
  }, [devs, filter])
  const tree = useMemo(() => buildTree(shown), [shown])
  const cur = (devs || []).find((d) => d.id === sel) || null
  const groups = useMemo(() => Array.from(new Set((devs || []).map((d) => d.group).filter(Boolean))).sort(), [devs])

  const renderFolder = (f: Folder, depth: number): React.ReactNode => (
    <>
      {f.folders.map((sub) => {
        const isClosed = closed[sub.path] && !filter
        return (
          <div key={sub.path} role="group">
            <button className="dtree-row folder" style={{ paddingLeft: 10 + depth * 16 }} aria-expanded={!isClosed}
              onClick={() => setClosed({ ...closed, [sub.path]: !closed[sub.path] })}>
              <I.chevron className="tw" style={{ transform: isClosed ? 'none' : 'rotate(90deg)' }} />
              {isClosed ? <I.folder /> : <I.folderOpen />}
              <span className="grow ellipsis">{sub.name}</span>
              <span className="cnt">{countDevices(sub)}</span>
            </button>
            {!isClosed && renderFolder(sub, depth + 1)}
          </div>
        )
      })}
      {f.devices.map((d) => (
        <button key={d.id} className={`dtree-row device ${sel === d.id ? 'active' : ''}`} style={{ paddingLeft: 10 + depth * 16 + (depth ? 0 : 0) }}
          onClick={() => setSel(d.id)} onDoubleClick={() => open(d)} title={`${d.name} – ${d.host}`}>
          <span className={`dot ${STATE_TONE[d.state] || 'neutral'}`} aria-hidden="true" />
          <I.server />
          <span className="grow ellipsis">{d.name}</span>
          <span className="mono small faint">{d.host}</span>
        </button>
      ))}
    </>
  )

  return (
    <div className="landing">
      <header className="landing-head">
        <div className="brand">
          <BrandMark size={32} />
          <div><BrandName /><small>Ericsson Baseband manager</small></div>
        </div>
        <span className="spacer" />
        <a className="btn" href="/fleet"><I.grid /> Fleet view</a>
        <button className="btn primary" onClick={() => setAdding(true)}><I.plus /> Add device</button>
      </header>
      <div className="landing-body">
        <aside className="card dtree-card">
          <div className="card-head"><h2>Devices</h2><span className="meta">{devs ? `${devs.length}` : ''}</span></div>
          <div style={{ padding: '10px 12px 6px' }}><SearchBox value={filter} onChange={setFilter} placeholder="Search name, IP, site…" autoFocus /></div>
          <div className="dtree" role="tree" aria-label="Devices">
            {!devs && !err && <Spinner label="Loading devices…" />}
            {err && <ErrorBox error={err} />}
            {devs && devs.length === 0 && <div className="empty">No devices yet. Add your first BBU by IP address.</div>}
            {devs && devs.length > 0 && shown.length === 0 && <div className="empty">No device matches “{filter}”.</div>}
            {renderFolder(tree, 0)}
          </div>
        </aside>
        <section className="landing-main">
          {notice && <div className="callout info"><I.info /> {notice}</div>}
          {cur ? <DeviceDetail d={cur} onEdit={() => setEditing(cur)} onChanged={load} /> : (
            <div className="card"><div className="empty" style={{ padding: 48 }}>
              {devs?.length ? 'Select a device in the tree to see its details and connect.' : 'Add a device to get started.'}
            </div></div>
          )}
        </section>
      </div>
      {adding && <AddDevice groups={groups} onClose={() => setAdding(false)} />}
      {editing && <EditDevice d={editing} groups={groups} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load() }} />}
    </div>
  )
}

function DeviceDetail({ d, onEdit, onChanged }: { d: Device; onEdit: () => void; onChanged: () => void }) {
  const f = d.facts || {}
  const tone = STATE_TONE[d.state] || 'neutral'
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const remove = async () => {
    const purge = confirm(`Remove ${d.name} (${d.host}) from this manager?\n\nOK = remove and delete its stored history (journal, PM, snapshots).\nCancel = keep everything.`)
    if (!purge) return
    setBusy(true)
    try {
      await api.del(`/api/devices/${encodeURIComponent(d.id)}?purge=true`)
      onChanged()
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  return (
    <div className="card device-card">
      <div className="device-hero">
        <div className="device-glyph lg" aria-hidden="true"><I.server size={24} /></div>
        <div className="grow">
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <h1 style={{ margin: 0 }}>{d.name}</h1>
          </div>
          <div className="mono muted" style={{ marginTop: 4 }}>{d.host}{d.group ? <span className="faint"> · {d.group}</span> : null}</div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" onClick={onEdit}><I.edit /> Edit</button>
          <button className="btn primary lg" onClick={() => open(d)}>{d.authorized ? <>Open <I.chevron /></> : <><I.lock /> Connect</>}</button>
        </div>
      </div>
      <div style={{ padding: '16px 22px 0' }}>
        <Faceplate
          name={f.product || 'Baseband'}
          sub={<>{d.host}{f.sw || f.release ? ` · ${f.sw || f.release}` : ''}</>}
          leds={[
            { label: 'Node', tone: tone === 'good' ? 'good' : tone === 'warning' ? 'warning' : tone === 'critical' ? 'critical' : '', value: STATE_LABEL[d.state] || d.state, title: 'Reachability seen by the manager' },
            ...(f.cells != null ? [{ label: 'Cells', tone: (f.cells ? 'good' : '') as any, value: `${f.cells}${f.rats?.length ? ` ${f.rats.join('+')}` : ''}` }] : []),
            { label: 'Session', tone: d.authorized ? 'live' : '', value: d.authorized ? 'signed in' : 'locked', title: d.authorized ? 'You have a session on this device' : 'Sign in to manage this device' },
          ]}
        />
      </div>
      <div className="card-body">
        <dl className="kv">
          <dt>Product</dt><dd>{f.product || '—'}</dd>
          <dt>Software</dt><dd className="mono">{f.sw || f.release || '—'}</dd>
          <dt>Site</dt><dd>{f.site || '—'}</dd>
          <dt>Cells</dt><dd>{f.cells != null ? `${f.cells}${f.rats?.length ? ` (${f.rats.join(' + ')})` : ''}` : '—'}</dd>
          <dt>Model</dt><dd className="mono small">{f.model_version || '—'}</dd>
          <dt>Last login</dt><dd>{d.last_login ? <>{ago(d.last_login)}{d.last_user ? <span className="muted"> as {d.last_user}</span> : null}</> : '—'}</dd>
          <dt>Last seen online</dt><dd>{d.last_seen ? ago(d.last_seen) : '—'}</dd>
          <dt>Background monitoring</dt><dd>{d.monitor ? 'On (PM, alarms, snapshots)' : 'Off'}</dd>
        </dl>
        {d.authorized && d.error && <div style={{ marginTop: 12 }}><ErrorBox error={d.error} /></div>}
        {err && <div style={{ marginTop: 12 }}><ErrorBox error={err} /></div>}
        {d.authorized && <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn ghost sm danger" disabled={busy} onClick={remove}><I.trash /> Remove from manager</button>
        </div>}
      </div>
    </div>
  )
}

function AddDevice({ groups, onClose }: { groups: string[]; onClose: () => void }) {
  const [v, setV] = useState({ host: '', name: '', group: '', username: 'rbs', password: '', netconf_port: '830', cli_port: '2023', coli_port: '4192', sftp_port: '2024', https_port: '443' })
  const [adv, setAdv] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value })
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      const body: any = { host: v.host.trim(), name: v.name.trim() || undefined, group: v.group.trim() || undefined, username: v.username, password: v.password }
      if (adv) for (const k of ['netconf_port', 'cli_port', 'coli_port', 'sftp_port', 'https_port'] as const) body[k] = parseInt(v[k], 10) || undefined
      const r = await api.post('/api/devices', body)
      localStorage.setItem('bbu.lastDevice', r.device.id)
      location.href = `/d/${encodeURIComponent(r.device.id)}/`
    } catch (x) { setErr(errText(x)) } finally { setBusy(false) }
  }
  return (
    <Modal title="Add a device" onClose={onClose} footer={<>
      <button className="btn" type="button" onClick={onClose}>Cancel</button>
      <button className="btn primary" form="add-dev" disabled={busy || !v.host || !v.username}>{busy ? <span className="spinner" /> : 'Connect & add'}</button>
    </>}>
      <form id="add-dev" className="stack" onSubmit={submit} style={{ gap: 12 }}>
        <div className="muted small">The manager logs in to the node's NETCONF service with this account to check it, then keeps monitoring the node in the background.</div>
        <div className="form-grid">
          <Field label="IP address or host name"><input autoFocus required value={v.host} onChange={set('host')} placeholder="10.0.2.55" /></Field>
          <Field label="Display name" hint="Defaults to the address"><input value={v.name} onChange={set('name')} placeholder="BBU5216 Lab" /></Field>
          <Field label="Folder" hint="Use / for sub-folders, e.g. Lab/Rack 1">
            <input list="dev-groups" value={v.group} onChange={set('group')} placeholder="Lab" />
            <datalist id="dev-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
          </Field>
          <span />
          <Field label="Node username"><input required autoComplete="username" value={v.username} onChange={set('username')} /></Field>
          <Field label="Node password"><input type="password" autoComplete="current-password" value={v.password} onChange={set('password')} /></Field>
        </div>
        <button type="button" className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => setAdv(!adv)}>
          <I.chevron style={{ transform: adv ? 'rotate(90deg)' : 'none' }} /> Ports
        </button>
        {adv && <div className="form-grid">
          <Field label="NETCONF"><input value={v.netconf_port} onChange={set('netconf_port')} inputMode="numeric" /></Field>
          <Field label="ECLI (SSH)"><input value={v.cli_port} onChange={set('cli_port')} inputMode="numeric" /></Field>
          <Field label="COLI (SSH)"><input value={v.coli_port} onChange={set('coli_port')} inputMode="numeric" /></Field>
          <Field label="SFTP"><input value={v.sftp_port} onChange={set('sftp_port')} inputMode="numeric" /></Field>
          <Field label="HTTPS (model files)"><input value={v.https_port} onChange={set('https_port')} inputMode="numeric" /></Field>
        </div>}
        {err && <ErrorBox error={err} />}
      </form>
    </Modal>
  )
}

function EditDevice({ d, groups, onClose, onSaved }: { d: Device; groups: string[]; onClose: () => void; onSaved: () => void }) {
  const P = d.ports || {}
  const [v, setV] = useState({
    name: d.name, group: d.group || '', host: d.host, username: d.last_user || '', password: '',
    netconf_port: String(P.netconf_port ?? 830), cli_port: String(P.cli_port ?? 2023), coli_port: String(P.coli_port ?? 4192),
    sftp_port: String(P.sftp_port ?? 2024), https_port: String(P.https_port ?? 443),
  })
  const [monitor, setMonitor] = useState(d.monitor)
  const [adv, setAdv] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setV({ ...v, [k]: e.target.value })
  const connChanged = v.host.trim() !== d.host || !!v.password
    || (!!v.username && v.username !== (d.last_user || ''))
    || (['netconf_port', 'cli_port', 'coli_port', 'sftp_port', 'https_port'] as const).some((k) => parseInt(v[k], 10) !== (P as any)[k])
  const save = async () => {
    setBusy(true)
    try {
      const body: any = { name: v.name, group: v.group, monitor }
      if (v.host.trim() && v.host.trim() !== d.host) body.host = v.host.trim()
      if (v.username && v.username !== (d.last_user || '')) body.username = v.username
      if (v.password) body.password = v.password
      for (const k of ['netconf_port', 'cli_port', 'coli_port', 'sftp_port', 'https_port'] as const) {
        const n = parseInt(v[k], 10)
        if (!isNaN(n) && n !== (P as any)[k]) body[k] = n
      }
      await api.patch(`/api/devices/${encodeURIComponent(d.id)}`, body)
      onSaved()
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  return (
    <Modal title={`Edit ${d.name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !v.host.trim()} onClick={save}>{busy ? <span className="spinner" /> : connChanged ? 'Save & reconnect' : 'Save'}</button>
    </>}>
      <div className="stack" style={{ gap: 12 }}>
        <Field label="Display name"><input value={v.name} onChange={set('name')} /></Field>
        <Field label="Folder" hint="Use / for sub-folders">
          <input list="dev-groups2" value={v.group} onChange={set('group')} />
          <datalist id="dev-groups2">{groups.map((g) => <option key={g} value={g} />)}</datalist>
        </Field>
        <Field label="IP address or host name" hint={connChanged ? 'Changing the connection reconnects the node' : undefined}>
          <input className="mono" value={v.host} onChange={set('host')} placeholder="10.0.2.55" />
        </Field>
        <div className="row" style={{ gap: 12 }}>
          <Field label="Node username"><input autoComplete="username" value={v.username} onChange={set('username')} placeholder={d.last_user || 'rbs'} /></Field>
          <Field label="Node password" hint="Leave blank to keep current"><input type="password" autoComplete="current-password" value={v.password} onChange={set('password')} placeholder="unchanged" /></Field>
        </div>
        <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={monitor} onChange={(e) => setMonitor(e.target.checked)} /> Monitor in the background (PM collection, alarms, snapshots)</label>
        <button type="button" className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => setAdv(!adv)}>
          <I.settings /> {adv ? 'Hide' : 'Show'} service ports
        </button>
        {adv && (
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <Field label="NETCONF"><input className="mono" value={v.netconf_port} onChange={set('netconf_port')} inputMode="numeric" /></Field>
            <Field label="ECLI (SSH)"><input className="mono" value={v.cli_port} onChange={set('cli_port')} inputMode="numeric" /></Field>
            <Field label="COLI (SSH)"><input className="mono" value={v.coli_port} onChange={set('coli_port')} inputMode="numeric" /></Field>
            <Field label="SFTP"><input className="mono" value={v.sftp_port} onChange={set('sftp_port')} inputMode="numeric" /></Field>
            <Field label="HTTPS (model files)"><input className="mono" value={v.https_port} onChange={set('https_port')} inputMode="numeric" /></Field>
          </div>
        )}
        {!d.authorized && <div className="muted small">Editing the connection requires a session on this node; if it won't connect, you may need to remove and re-add it.</div>}
        {err && <ErrorBox error={err} />}
      </div>
    </Modal>
  )
}
