import React, { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { ago, Card, ErrorBox, Field, fmtTime, KV, Spinner, State, useAsync, useConfirm } from '../components/ui'
import { I } from '../icons'
import { errText, useStatus, useToast } from '../store'

export default function Settings() {
  const { data, error, reload } = useAsync(() => api.get('/api/settings'), [])
  const { status, refresh } = useStatus()
  const [form, setForm] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const confirm = useConfirm()
  useEffect(() => { if (data) setForm(JSON.parse(JSON.stringify(data))) }, [data])
  const save = async () => {
    const nodeChanged = ['host', 'username', 'password', 'netconf_port', 'cli_port', 'coli_port', 'sftp_port', 'https_port'].some((k) => form.node[k] !== data.node[k] && !(k === 'password' && (!form.node.password || form.node.password === '********')))
    if (nodeChanged && !(await confirm({ title: 'Reconnect to the node?', confirm: 'Save & reconnect', body: 'Changing the node connection settings restarts all sessions to the node and rebuilds the MO index.' }))) return
    setBusy(true)
    try {
      const r = await api.put('/api/settings', form)
      toast.push('ok', r.reconnected ? 'Saved, reconnecting to node…' : 'Saved')
      reload()
      setTimeout(refresh, 1500)
    } catch (e) { toast.push('error', errText(e)) } finally { setBusy(false) }
  }
  const setN = (k: string, v: any) => setForm({ ...form, node: { ...form.node, [k]: v } })
  const set = (k: string, v: any) => setForm({ ...form, [k]: v })
  const num = (v: string) => (v === '' ? '' : Number(v))
  if (error) return <div className="page"><ErrorBox error={error} /></div>
  if (!form) return <div className="page"><Spinner /></div>
  const s = status
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Settings</h1><div className="sub">This device's connection, and manager-wide data collection and services</div></div>
        <div className="grow" />
        <button className="btn primary" onClick={save} disabled={busy}>{busy ? <span className="spinner" /> : <I.check />} Save</button>
      </div>
      <div className="grid cols-2">
        <Card title="Device connection" meta="this device only">
          <div className="form-grid">
            <Field label="Name"><input value={form.node.name} onChange={(e) => setN('name', e.target.value)} /></Field>
            <Field label="Folder" hint="groups the device on the landing page; use / for sub-folders"><input value={form.group || ''} onChange={(e) => set('group', e.target.value)} /></Field>
            <Field label="Host / IP"><input className="mono" value={form.node.host} onChange={(e) => setN('host', e.target.value)} /></Field>
            <Field label="Service account" hint="used for monitoring, PM, terminals"><input value={form.node.username} onChange={(e) => setN('username', e.target.value)} autoComplete="off" /></Field>
            <Field label="Service password" hint="stored encrypted; leave unchanged to keep"><input type="password" value={form.node.password} onChange={(e) => setN('password', e.target.value)} autoComplete="new-password" /></Field>
            <Field label="NETCONF port"><input value={form.node.netconf_port} onChange={(e) => setN('netconf_port', num(e.target.value))} /></Field>
            <Field label="ECLI port"><input value={form.node.cli_port} onChange={(e) => setN('cli_port', num(e.target.value))} /></Field>
            <Field label="COLI port"><input value={form.node.coli_port} onChange={(e) => setN('coli_port', num(e.target.value))} /></Field>
            <Field label="SFTP port"><input value={form.node.sftp_port} onChange={(e) => setN('sftp_port', num(e.target.value))} /></Field>
            <Field label="HTTPS port (MOM download)"><input value={form.node.https_port} onChange={(e) => setN('https_port', num(e.target.value))} /></Field>
          </div>
        </Card>
        <Card title="Manager services" meta="all devices">
          <div className="form-grid">
            <Field label="Embedded SFTP server port" hint="the node pushes logs, backups and ESI here"><input value={form.sftp_server_port} onChange={(e) => set('sftp_server_port', num(e.target.value))} /></Field>
            <Field label="SFTP server address" hint={<>address it listens on (blank = every address); see <Link to="/fileserver">File server</Link></>}><input className="mono" value={form.sftp_server_host || ''} placeholder="every address" onChange={(e) => set('sftp_server_host', e.target.value)} /></Field>
            <Field label="Callback address" hint="address the node uses to reach this manager (blank = auto)"><input className="mono" value={form.callback_host || ''} placeholder={s?.sftp_server?.callback_host} onChange={(e) => set('callback_host', e.target.value || null)} /></Field>
            <Field label="NETCONF sessions"><input value={form.netconf_pool_size} onChange={(e) => set('netconf_pool_size', num(e.target.value))} /></Field>
            <Field label="Auto snapshot every (min)" hint="0 = off"><input value={form.auto_snapshot_minutes} onChange={(e) => set('auto_snapshot_minutes', num(e.target.value))} /></Field>
            <Field label="Snapshots to keep"><input value={form.snapshot_keep} onChange={(e) => set('snapshot_keep', num(e.target.value))} /></Field>
            <Field label="PM poll every (min)"><input value={form.pm_poll_minutes} onChange={(e) => set('pm_poll_minutes', num(e.target.value))} /></Field>
            <Field label="Keep PM data (days)"><input value={form.pm_keep_days} onChange={(e) => set('pm_keep_days', num(e.target.value))} /></Field>
          </div>
          <div className="small muted" style={{ marginTop: 12 }}>SFTP user for the nodes: <span className="mono">{data.sftp_user}</span> · users sign in with their own account on each node (checked by the node).</div>
        </Card>
        <Card title="Service status">
          {!s ? <Spinner /> : (
            <KV items={[
              ['Node', <span className="row"><State v={s.node.ready ? 'ENABLED' : 'DISABLED'} />{s.node.error && <span className="small" style={{ color: '#ff8b8b' }}>{s.node.error}</span>}</span>],
              ['NETCONF', <span className="row"><State v={s.node.netconf_session ? 'UP' : 'DOWN'} />{s.node.netconf_error && <span className="small muted">{s.node.netconf_error}</span>}</span>],
              ['MOM', `${s.mom.status} · ${s.mom.classes} classes in ${s.mom.mims} MIMs`],
              ['MO index', `${s.index.status} · ${s.index.count?.toLocaleString()} MOs · ${s.index.duration ? s.index.duration.toFixed(1) + ' s' : ''} · ${ago(s.index.ts)}`],
              ['Notifications', `${s.notifications.status} · ${s.notifications.count} received${s.notifications.since ? ` · since ${fmtTime(s.notifications.since)}` : ''}`],
              ['SFTP server', `port ${s.sftp_server.port} · callback ${s.sftp_server.callback_host} · ${s.sftp_server.connections} connection(s)${s.sftp_server.error ? ' · ' + s.sftp_server.error : ''}`],
              ['PM collector', `${s.pm.status}${s.pm.error ? ' · ' + s.pm.error : ''} · last sync ${ago(s.pm.last_sync)}`],
            ]} />
          )}
        </Card>
        <Card title="Model & capabilities">
          {!s ? <Spinner /> : (
            <div className="stack">
              <div className="row">
                <span className="small muted">MOM version <span className="mono">{s.mom.version}</span></span>
                <span style={{ flex: 1 }} />
                <button className="btn sm" onClick={async () => { try { await api.post('/api/mom/reload'); toast.push('ok', 'Model reloaded from node'); refresh() } catch (e) { toast.push('error', errText(e)) } }}><I.refresh /> Reload model</button>
              </div>
              <div className="small muted">NETCONF capabilities</div>
              <pre className="out wrap" style={{ maxHeight: 220 }}>{(s.node.capabilities || []).join('\n')}</pre>
            </div>
          )}
        </Card>
      </div>
    </div>
  )
}
