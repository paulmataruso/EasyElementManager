import React, { useState } from 'react'
import { api, q } from '../api'
import { TransferBrowser, Uploader } from '../components/Transfer'
import { Card, download, Empty, ErrorBox, fmtBytes, fmtTime, Spinner, Tabs, useAsync } from '../components/ui'
import { I } from '../icons'

export default function Files() {
  const [tab, setTab] = useState<'node' | 'transfer'>('node')
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Files</h1><div className="sub">Browse the node's file system over SFTP, and this manager's transfer area used for log, backup and software exchange</div></div>
      </div>
      <Card flush style={{ marginBottom: 14 }}>
        <Tabs value={tab} onChange={setTab} tabs={[{ id: 'node', label: 'Node file system' }, { id: 'transfer', label: 'Transfer area' }]} />
      </Card>
      {tab === 'node' ? <NodeFiles /> : (
        <div className="stack">
          {['uploads', 'logs', 'backups', 'esi', 'upgrade', 'misc'].map((s) => (
            <TransferBrowser key={s} sub={s} extra={s === 'uploads' || s === 'misc' ? <Uploader sub={s} /> : undefined} />
          ))}
        </div>
      )}
    </div>
  )
}

function NodeFiles() {
  const [path, setPath] = useState('/')
  const { data, error, loading, reload } = useAsync(() => api.get(`/api/files?${q({ path })}`), [path])
  const parts = path.split('/').filter(Boolean)
  const go = (p: string) => setPath(p || '/')
  return (
    <Card flush title={
      <span className="dn-crumbs">
        <a onClick={() => go('/')}>/</a>
        {parts.map((p, i) => <React.Fragment key={i}><a onClick={() => go('/' + parts.slice(0, i + 1).join('/'))}>{p}</a><span className="c">/</span></React.Fragment>)}
      </span>
    } actions={<button className="btn ghost sm icon" aria-label="Refresh" onClick={reload}>{loading ? <span className="spinner" /> : <I.refresh />}</button>}>
      {error && <div style={{ padding: 12 }}><ErrorBox error={error} onRetry={reload} /></div>}
      {!data && loading && <div style={{ padding: 14 }}><Spinner label="Listing…" /></div>}
      {data && !data.entries.length && <Empty>Empty directory</Empty>}
      {data?.entries?.length > 0 && (
        <table className="t compact">
          <thead><tr><th>Name</th><th>Mode</th><th className="num">Size</th><th>Modified</th><th /></tr></thead>
          <tbody>
            {path !== '/' && <tr className="clickable" onClick={() => go('/' + parts.slice(0, -1).join('/'))}><td className="mono">..</td><td colSpan={4} /></tr>}
            {data.entries.map((f: any) => {
              const full = (path.endsWith('/') ? path : path + '/') + f.name
              return (
                <tr key={f.name} className={f.dir ? 'clickable' : ''} onClick={() => f.dir && go(full)}>
                  <td className="mono small">{f.dir ? <><I.folder size={13} /> {f.name}/</> : f.name}</td>
                  <td className="mono small faint">{f.mode}</td>
                  <td className="num small">{f.dir ? '' : fmtBytes(f.size)}</td>
                  <td className="small muted">{fmtTime(f.mtime)}</td>
                  <td className="right">{!f.dir && <button className="btn ghost sm icon" title="Download" aria-label={`Download ${f.name}`} onClick={() => download(`/api/files/download?${q({ path: full })}`)}><I.download /></button>}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </Card>
  )
}
