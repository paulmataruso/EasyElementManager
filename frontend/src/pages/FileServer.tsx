import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { PackageList } from '../components/Packages'
import { ago, Card, CopyBtn, Empty, ErrorBox, Field, fmtBytes, fmtTime, KV, Modal, Spinner, State, StatusChip, useAsync } from '../components/ui'
import { I } from '../icons'
import '../styles/fileserver.css'
import { errText, useToast } from '../store'

/** This manager's SFTP server: where the node fetches software and licence files, and pushes logs, backups and ESI. */

type PathRow = {
  dn: string; kind: 'default' | 'package'; attr: string; label: string; id?: string; state?: string; product?: string
  revision?: string; description?: string; value?: string | null; status: string; target: string; folder: string
  folder_stats: { exists: boolean; files: number; size: number; dirs: number }
}

const STATUS: Record<string, [any, string]> = {
  here: ['good', 'This server'],
  'here-other-path': ['warning', 'This host, other port or folder'],
  placeholder: ['critical', 'Placeholder address'],
  elsewhere: ['info', 'Another server'],
  unset: ['warning', 'Not set'],
}

export default function FileServer() {
  const { data, error, loading, reload } = useAsync(() => api.get('/api/fileserver'), [], { interval: 15000 })
  const [point, setPoint] = useState<null | { changes: any[]; dns?: string[] }>(null)
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const s = data?.server
  const paths: PathRow[] = data?.paths || []
  const todo = paths.filter((p) => p.status !== 'here')

  const rehearse = async (dns?: string[]) => {
    setBusy(true)
    try {
      const r = await api.post('/api/fileserver/point', { dns, dry: true })
      if (!r.changes?.length) toast.push('info', r.message || 'Nothing to change')
      else setPoint({ changes: r.changes, dns })
    } catch (e) { toast.push('error', errText(e)) } finally { setBusy(false) }
  }
  const apply = async () => {
    if (!point) return
    setBusy(true)
    try {
      const r = await api.post('/api/fileserver/point', { dns: point.dns, dry: false })
      if (r.warning) toast.push('error', `Committed (journal #${r.journal}), but: ${r.warning}`)
      else toast.push('ok', `Software paths point at this server (journal #${r.journal})`)
      setPoint(null)
      reload()
    } catch (e) { toast.push('error', errText(e)) } finally { setBusy(false) }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>File server</h1><div className="sub">This manager's SFTP server. The node downloads upgrade packages, radio software and licence files from it, and uploads logs, backups and ESI to it.</div></div>
        <div className="row nowrap"><button className="btn ghost sm icon" aria-label="Refresh" onClick={reload}>{loading ? <span className="spinner" /> : <I.refresh />}</button></div>
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {!data && loading && <Spinner label="Reading…" />}
      {data && (
        <div className="stack">
          {data.alarms?.map((a: any) => <AlarmNote key={a.dn} a={a} paths={paths} missing={(s?.recent || []).filter((r: any) => r.event === 'not found').length} />)}
          <div className="grid cols-2">
            <ServerCard data={data} reload={reload} />
            <Card title="Login for other SFTP clients" meta="to copy packages here with scp, sftp or WinSCP">
              <LoginBox s={s} />
            </Card>
          </div>

          <Card title="Node's software paths" meta="where the node looks for software" flush
            actions={todo.length > 0 && <button className="btn sm primary" disabled={busy} onClick={() => rehearse()}><I.wand /> Point {todo.length === 1 ? 'it' : `all ${todo.length}`} here…</button>}>
            {data.paths_error && <div style={{ padding: 12 }}><ErrorBox error={data.paths_error} /></div>}
            {!paths.length && !data.paths_error && <Empty>No software management on this node</Empty>}
            {paths.length > 0 && (
              <div className="fs-table-wrap">
                <table className="t compact">
                  <thead><tr><th>What</th><th>Location now</th><th>Points to</th><th>Folder here</th><th /></tr></thead>
                  <tbody>
                    {paths.map((p) => {
                      const [tone, label] = STATUS[p.status] || ['neutral', p.status]
                      const fs = p.folder_stats
                      return (
                        <tr key={p.dn}>
                          <td>
                            <div>{p.kind === 'default' ? 'Default location (SwM)' : <>Package <span className="mono small">{p.id}</span></>}</div>
                            {p.kind === 'package' && <div className="small muted">{[p.product, p.revision].filter(Boolean).join(' ')} {p.state && <State v={p.state} />}</div>}
                          </td>
                          <td className="mono small fs-uri">{p.value || <span className="faint">unset</span>}</td>
                          <td><StatusChip tone={tone} label={label} /></td>
                          <td className="small">
                            <span className="mono">{p.folder}/</span>
                            {p.kind === 'package'
                              ? <div className={fs.files ? 'muted' : 'fs-warn'}>{fs.files ? `${fs.files} files · ${fmtBytes(fs.size)}` : 'empty: upload the package'}</div>
                              : <div className="muted">{fs.dirs} package folder{fs.dirs === 1 ? '' : 's'} · {fmtBytes(fs.size)}</div>}
                          </td>
                          <td className="right">{p.status !== 'here' && <button className="btn sm" disabled={busy} onClick={() => rehearse([p.dn])}>Point here…</button>}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <PackageList />
          <div className="callout"><I.info /><div className="small">
            Add a package as Ericsson delivers it: the .zip, plain or signed (join split <span className="mono">.zip.001/.002</span> parts or RAR volumes into the zip first).
            It is added only if it is complete, every file matches its md5sum (and a signed zip matches its SHA-256 manifest), and it supports this node's hardware.
            It goes into <span className="mono">upgrade/&lt;package id with / as _&gt;-&lt;revision&gt;</span>, the folder the node is pointed at above.
            Upgrades start on the <Link to="/software">Software</Link> page. Other folders (logs, backups, ESI): <Link to="/files">Files</Link>.
          </div></div>

          <Card title="Recent activity" meta="since this manager started" flush>
            {!s?.recent?.length ? <Empty>No connections yet</Empty> : (
              <div className="fs-table-wrap">
                <table className="t compact">
                  <thead><tr><th>When</th><th>From</th><th>Event</th><th>Detail</th></tr></thead>
                  <tbody>
                    {s.recent.map((r: any, i: number) => (
                      <tr key={i}>
                        <td className="small nowrap" title={fmtTime(r.ts * 1000)}>{ago(r.ts)}</td>
                        <td className="mono small">{r.peer}</td>
                        <td className="small">{r.event === 'login refused' ? <StatusChip tone="critical" label="login refused" /> : r.event === 'not found' ? <StatusChip tone="warning" label="not found here" /> : r.event}</td>
                        <td className="mono small fs-uri">{r.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}
      {point && (
        <Modal title="Point the node's software paths at this server" onClose={() => setPoint(null)} wide
          footer={<><button className="btn" onClick={() => setPoint(null)}>Cancel</button><button className="btn primary" disabled={busy} onClick={apply}>{busy ? <span className="spinner" /> : <I.check />} Apply</button></>}>
          <div className="stack">
            <table className="t compact">
              <thead><tr><th>What</th><th>From</th><th>To</th></tr></thead>
              <tbody>
                {point.changes.map((c) => (
                  <tr key={c.dn}><td className="small">{c.label}</td><td className="mono small fs-uri">{c.from || '—'}</td>
                    <td className="mono small fs-uri">{c.to}{c.password && <div className="faint">and the server's password</div>}</td></tr>
                ))}
              </tbody>
            </table>
            <div className="small muted">One configuration change, no restart and no traffic impact. It is journaled and can be undone from History.</div>
          </div>
        </Modal>
      )}
    </div>
  )
}

function AlarmNote({ a, paths, missing }: { a: any; paths: PathRow[]; missing: number }) {
  const up = paths.find((p) => a.source === p.dn)
  const empty = up && !up.folder_stats.files
  return (
    <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">
      <b>{a.problem}</b> <span className="muted">({a.severity?.toLowerCase()}, {a.source?.split(',').pop()}{a.text ? `: ${a.text}` : ''})</span>
      <div>
        The node raises this when it needs files from a package's location and cannot get them (it downloads parts of a package
        only when a unit needs them, for example after a radio restart). It clears when the node next reaches the location and finds the files.
        {up && up.status !== 'here' && <> This package still points to <span className="mono">{up.value || 'nothing'}</span>: point it here below.</>}
        {up && up.status === 'here' && empty && <> The package points here, but its folder <span className="mono">{up.folder}/</span> is empty: upload the package (below) so the node finds the files.</>}
        {missing > 0 && <> Recent activity lists {missing} file{missing === 1 ? '' : 's'} the node asked for and this server does not have.</>}
      </div>
    </div></div>
  )
}

function ServerCard({ data, reload }: { data: any; reload: () => void }) {
  const s = data.server
  const [edit, setEdit] = useState(false)
  const [host, setHost] = useState<string>(s.configured_host || '')
  const [port, setPort] = useState<string>(String(s.configured_port))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()
  const save = async () => {
    const p = Number(port)
    if (!Number.isInteger(p) || p < 1 || p > 65535) { setErr('Port: 1 to 65535'); return }
    setBusy(true); setErr(null)
    try {
      await api.put('/api/settings', { sftp_server_host: host, sftp_server_port: p })
      toast.push('ok', `SFTP server listening on ${host || 'every address'} port ${p}`)
      setEdit(false)
      reload()
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  const tone = s.error ? 'critical' : s.listening ? 'good' : 'warning'
  return (
    <Card title="Server" actions={!edit && <button className="btn sm" onClick={() => { setHost(s.configured_host || ''); setPort(String(s.configured_port)); setEdit(true) }}><I.edit /> Change</button>}>
      {!edit ? (
        <KV items={[
          ['State', <StatusChip tone={tone} label={s.error ? `Not running: ${s.error}` : s.listening ? 'Listening' : 'Stopped'} />],
          ['Listens on', <span className="mono">{s.host || 'every address'} : {s.port}</span>],
          ['Address given to the node', <span className="mono">{s.address_for_node}{s.callback_host ? <span className="faint"> (callback address setting)</span> : s.host ? '' : <span className="faint"> (route to the node)</span>}</span>],
          ['Host key', s.host_key ? <span className="mono small">{s.host_key}</span> : null],
          ['Connections', `${s.connections} since ${s.started ? ago(s.started) : 'start'}`],
          ['Disk', data.disk ? `${fmtBytes(data.disk.free)} free of ${fmtBytes(data.disk.total)} · this node's files ${fmtBytes(data.transfer?.size)}` : null],
        ]} />
      ) : (
        <div className="stack">
          <Field label="Listen address" hint="the node must reach this address; one address also becomes the address the node is given">
            <select value={host} onChange={(e) => setHost(e.target.value)}>
              <option value="">Every address (0.0.0.0)</option>
              {(data.addresses || []).map((a: any) => <option key={a.address} value={a.address}>{a.address} ({a.interface})</option>)}
              {host && !(data.addresses || []).some((a: any) => a.address === host) && <option value={host}>{host}</option>}
            </select>
          </Field>
          <Field label="Port"><input className="mono" value={port} inputMode="numeric" onChange={(e) => setPort(e.target.value)} /></Field>
          {err && <ErrorBox error={err} />}
          <div className="small muted">The server restarts on the new address; a transfer in progress is cut. Software paths already on the node keep the old address until you point them here again.</div>
          <div className="row nowrap" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={() => setEdit(false)}>Cancel</button>
            <button className="btn primary" disabled={busy} onClick={save}>{busy ? <span className="spinner" /> : <I.check />} Save</button>
          </div>
        </div>
      )}
    </Card>
  )
}

function LoginBox({ s }: { s: any }) {
  const [pw, setPw] = useState<string | null>(null)
  const toast = useToast()
  const reveal = async () => {
    try { setPw((await api.get('/api/fileserver/login')).password) } catch (e) { toast.push('error', errText(e)) }
  }
  return (
    <KV items={[
      ['Host', <span className="mono">{s.address_for_node} <span className="faint">port</span> {s.port}</span>],
      ['User', <span className="row nowrap" style={{ gap: 6 }}><span className="mono">{s.user}</span><CopyBtn text={s.user} /></span>],
      ['Password', pw ? <span className="row nowrap" style={{ gap: 6 }}><span className="mono fs-uri">{pw}</span><CopyBtn text={pw} /><button className="btn ghost sm" onClick={() => setPw(null)}>Hide</button></span>
        : <button className="btn sm" onClick={reveal}>Show</button>],
      ['Example', <span className="mono small fs-uri">sftp -P {s.port} {s.user}@{s.address_for_node}</span>],
    ]} />
  )
}
