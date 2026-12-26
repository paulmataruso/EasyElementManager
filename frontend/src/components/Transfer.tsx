import React, { useRef, useState } from 'react'
import { api, q, withDevice } from '../api'
import { I } from '../icons'
import { errText, useToast } from '../store'
import { Card, download, Empty, fmtBytes, fmtTime, useAsync, useConfirm } from './ui'
import '../styles/packages.css'

/** sftp:// URI (and password) the node can use to reach a path in this manager's transfer area. */
export async function nodeUri(path: string): Promise<{ uri: string; password: string }> {
  return api.post('/api/transfer/uri', { path })
}

export function Uploader({ sub, extract, accept, label = 'Upload file', onDone }: { sub: string; extract?: boolean; accept?: string; label?: string; onDone?: (r: any) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [pct, setPct] = useState(0)
  const toast = useToast()
  const pick = () => ref.current?.click()
  const upload = (f: File) => {
    setBusy(true)
    setPct(0)
    const fd = new FormData()
    fd.append('file', f)
    const xhr = new XMLHttpRequest()
    xhr.open('POST', withDevice(`/api/transfer/upload?${q({ sub, extract: extract ? 'true' : undefined })}`))
    xhr.upload.onprogress = (e) => e.lengthComputable && setPct(Math.round((e.loaded / e.total) * 100))
    xhr.onload = () => {
      setBusy(false)
      try {
        const r = JSON.parse(xhr.responseText)
        if (xhr.status >= 400) throw new Error(r.error || r.detail || xhr.statusText)
        toast.push('ok', `Uploaded ${r.path} (${fmtBytes(r.size)})${r.extracted ? `, extracted to ${r.extracted}` : ''}`)
        onDone?.(r)
      } catch (e) { toast.push('error', `Upload failed: ${errText(e)}`) }
    }
    xhr.onerror = () => { setBusy(false); toast.push('error', 'Upload failed') }
    xhr.send(fd)
  }
  return (
    <>
      <input ref={ref} type="file" hidden accept={accept} onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = '' }} />
      <button className="btn" onClick={pick} disabled={busy}>{busy ? <><span className="spinner" /> {pct}%</> : <><I.upload /> {label}</>}</button>
    </>
  )
}

export function TransferBrowser({ sub, title, onPick, pickLabel, extra }: { sub: string; title?: string; onPick?: (path: string, isDir: boolean) => void; pickLabel?: string; extra?: React.ReactNode }) {
  const [cur, setCur] = useState(sub)
  const { data, reload } = useAsync(() => api.get(`/api/transfer?${q({ sub: cur })}`), [cur])
  const confirm = useConfirm()
  const toast = useToast()
  const up = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : null
  return (
    <Card title={title || `Transfer area: ${cur}/`} flush actions={<div className="row nowrap">{extra}<button className="btn ghost sm icon" aria-label="Refresh" onClick={reload}><I.refresh /></button></div>}>
      {up !== null && cur !== sub && <div className="tree-node" style={{ padding: '0 12px' }} onClick={() => setCur(up)}>↑ ..</div>}
      {!data?.entries?.length ? <Empty>Empty</Empty> : (
        <table className="t compact">
          <thead><tr><th>Name</th><th className="num">Size</th><th>Modified</th><th /></tr></thead>
          <tbody>
            {data.entries.map((f: any) => (
              <tr key={f.path} className={f.dir ? 'clickable' : ''} onClick={() => f.dir && setCur(f.path)}>
                <td className="mono small">{f.dir ? <><I.folder size={13} /> {f.name}/</> : f.name}{f.release && <span className="pk-rel sm" title="System release, from the package description">{f.release}</span>}</td>
                <td className="num small">{f.dir ? '' : fmtBytes(f.size)}</td>
                <td className="small muted">{fmtTime(f.mtime)}</td>
                <td className="right nowrap" onClick={(e) => e.stopPropagation()}>
                  {onPick && <button className="btn sm primary" onClick={() => onPick(f.path, f.dir)}>{pickLabel || 'Use'}</button>}
                  <button className="btn ghost sm icon" title="Download" aria-label="Download" onClick={() => download(`/api/transfer/download?path=${encodeURIComponent(f.path)}`)}><I.download /></button>
                  <button className="btn ghost sm icon" title="Delete" aria-label="Delete" onClick={async () => {
                    if (await confirm({ title: `Delete ${f.name}?`, danger: true, confirm: 'Delete', body: 'Deletes it from this manager\u2019s transfer area (not from the node).' })) {
                      try { await api.del(`/api/transfer?${q({ path: f.path })}`); reload() } catch (e) { toast.push('error', errText(e)) }
                    }
                  }}><I.trash /></button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  )
}
