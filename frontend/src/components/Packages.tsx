import React, { useEffect, useRef, useState } from 'react'
import { api, q, withDevice } from '../api'
import { I } from '../icons'
import { errText, useToast } from '../store'
import { ago, Card, Empty, ErrorBox, fmtBytes, fmtTime, Spinner, StatusChip, useAsync, useConfirm } from './ui'
import '../styles/packages.css'

/** Upgrade packages on this manager's file server, with release, format, md5 and hardware checks.
 *  Adding a package (upload, or unpacking a zip already here) runs as a job: it is unwrapped if signed, checked and
 *  unpacked with md5 verification, and only a package that passes lands where the node can see it. */

type Unit = { id: string; name: string; number: string; revision: string; status: string; why: string; required: boolean; baseband: boolean }
type Pkg = {
  name: string; path: string; kind: 'dir' | 'zip'; number?: string; revision?: string; release?: string; description?: string
  files: number; size: number; mtime: number; signed: boolean; running: boolean; unpacked_as?: string | null
  on_node?: { id: string; state: string } | null
  format: { ok: boolean | null; problems: string[]; unpack?: boolean; note?: string; listed?: number; missing?: number }
  hardware: { ok: boolean; units: Unit[]; problems: string[]; baseline: boolean } | null
  md5: { state: 'verified' | 'unverified' | 'failed'; bad?: string[]; ts?: number; checked?: number } | null
}
type Job = { id: string; kind: string; title: string; state: 'running' | 'done' | 'failed'; step: string; done: number; total: number; problems: string[]; notes: string[]; result: any; started: number; ended?: number }

const pct = (j: Job) => (j.total ? Math.min(100, Math.round((j.done / j.total) * 100)) : 0)

function checks(p: Pkg): { tone: any; label: string }[] {
  const out: { tone: any; label: string }[] = []
  if (p.format.unpack) out.push({ tone: 'warning', label: p.signed ? 'Signed zip: unpack first' : 'Zip: unpack first' })
  else if (p.format.ok) out.push({ tone: 'good', label: `Complete · ${p.format.listed ?? p.files} files` })
  else out.push({ tone: 'critical', label: p.format.problems.length === 1 ? 'Format problem' : `${p.format.problems.length} format problems` })
  if (p.md5?.state === 'verified') out.push({ tone: 'good', label: 'MD5 verified' })
  else if (p.md5?.state === 'failed') out.push({ tone: 'critical', label: 'Damaged files' })
  else if (p.md5?.state === 'unverified') out.push({ tone: 'neutral', label: 'MD5 not verified' })
  if (p.hardware) out.push(p.hardware.ok ? { tone: 'good', label: 'Supports this node' } : { tone: 'critical', label: 'Not for this hardware' })
  return out
}

const usable = (p: Pkg) => p.kind === 'dir' && p.format.ok && p.hardware?.ok && p.md5?.state !== 'failed'

export function PackageList({ title = 'Upgrade packages on this server', onPick, pickLabel = 'Upgrade…' }: { title?: string; onPick?: (path: string) => void; pickLabel?: string }) {
  const [job, setJob] = useState<Job | null>(null)
  const [failed, setFailed] = useState<Job | null>(null)
  const { data, error, loading, reload } = useAsync<any>(() => api.get('/api/fileserver/packages'), [], { interval: job ? 0 : 30000 })
  const [open, setOpen] = useState<string | null>(null)
  const confirm = useConfirm()
  const toast = useToast()
  const pkgs: Pkg[] = data?.packages || []
  const running: Job | undefined = (data?.jobs || []).find((j: Job) => j.state === 'running')

  // follow the job this page started, or one already running (another tab, another user)
  const follow = job || running || null
  useEffect(() => {
    if (!follow || follow.state !== 'running') return
    const t = setInterval(async () => {
      try {
        const j: Job = await api.get(`/api/fileserver/packages/jobs/${follow.id}`)
        setJob(j)
        if (j.state !== 'running') {
          clearInterval(t)
          setJob(null)
          if (j.state === 'done') {
            toast.push('ok', j.kind === 'verify' ? `All ${j.result?.checked} files match their md5sum` : `Added ${j.result?.path}${j.result?.release ? ` (${j.result.release})` : ''}: complete, md5sums verified, supports this node`)
            setFailed(null)
          } else setFailed(j)
          reload()
        }
      } catch (e) { clearInterval(t); setJob(null); toast.push('error', errText(e)) }
    }, 1000)
    return () => clearInterval(t)
  }, [follow?.id, follow?.state])

  const start = async (url: string, path: string) => {
    try { const r = await api.post(url, { path }); setJob(r.job) } catch (e) { toast.push('error', errText(e)) }
  }

  return (
    <Card title={title} flush className="pk-card" actions={<div className="row nowrap">
      <PackageUploader disabled={!!follow} onJob={(j) => { setFailed(null); setJob(j) }} />
      <button className="btn ghost sm icon" aria-label="Refresh" onClick={reload}><I.refresh /></button>
    </div>}>
      {follow && <JobBar j={job && job.id === follow.id ? job : follow} />}
      {failed && (
        <div className="pk-failed" role="alert">
          <div className="row"><I.alertOct /><b>{failed.kind === 'verify' ? 'Checksum problems' : `Not added: ${failed.title.replace(/^Add /, '')}`}</b>
            <button className="btn ghost sm icon" style={{ marginLeft: 'auto' }} aria-label="Dismiss" onClick={() => setFailed(null)}><I.x /></button></div>
          <ul>{failed.problems.map((x, i) => <li key={i}>{x}</li>)}</ul>
          {failed.kind === 'add' && <div className="small muted">Nothing was put on the file server. Only packages that are complete, intact and support this node's hardware are added.</div>}
        </div>
      )}
      {error && <ErrorBox error={error} onRetry={reload} />}
      {loading && !data && <Spinner />}
      {data && !pkgs.length && <Empty>No packages yet: upload one (the .zip as Ericsson delivers it)</Empty>}
      {pkgs.length > 0 && (
        <div className="pk-wrap">
          <table className="t compact pk-table">
            <thead><tr><th>Package</th><th>Release</th><th className="num pk-size">Size</th><th>Checks</th><th /></tr></thead>
            <tbody>
              {pkgs.map((p) => {
                const isOpen = open === p.path
                return (
                  <React.Fragment key={p.path}>
                    <tr className="clickable" onClick={() => setOpen(isOpen ? null : p.path)} aria-expanded={isOpen}>
                      <td>
                        <div className="mono small pk-name">{p.kind === 'dir' ? <I.folder size={13} /> : <I.package size={13} />} {p.name}{p.kind === 'dir' ? '/' : ''}</div>
                        {p.number && <div className="faint small mono">{p.number} {p.revision}</div>}
                        <div className="pk-state">
                          {p.running && <StatusChip tone="good" label="Running now" />}
                          {!p.running && p.on_node && <StatusChip tone="info" label={`On the node · ${String(p.on_node.state || '').toLowerCase().replace(/_/g, ' ')}`} />}
                          {p.unpacked_as && <StatusChip tone="neutral" label={`Unpacked: ${p.unpacked_as}`} />}
                        </div>
                      </td>
                      <td>{p.release ? <span className="pk-rel">{p.release}</span> : <span className="faint">—</span>}</td>
                      <td className="num small pk-size">{fmtBytes(p.size)}</td>
                      <td><div className="pk-checks">{checks(p).map((c, i) => <StatusChip key={i} tone={c.tone} label={c.label} />)}</div></td>
                      <td className="right nowrap" onClick={(e) => e.stopPropagation()}>
                        {onPick && usable(p) && !p.running && <button className="btn sm primary" onClick={() => onPick(p.path)}>{pickLabel}</button>}
                        {p.format.unpack && !p.unpacked_as && <button className="btn sm" disabled={!!follow} title="Check it and unpack it into a package folder" onClick={() => start('/api/fileserver/packages/unpack', p.path)}>Unpack</button>}
                        {p.kind === 'dir' && p.format.ok && p.md5?.state !== 'verified' && <button className="btn sm" disabled={!!follow} title="Check every file against the md5sum in the package description" onClick={() => start('/api/fileserver/packages/verify', p.path)}>Verify</button>}
                        <button className="btn ghost sm icon" title="Delete" aria-label={`Delete ${p.name}`} disabled={p.running} onClick={async () => {
                          if (await confirm({ title: `Delete ${p.name}?`, danger: true, confirm: 'Delete', body: `Deletes it from this manager's file server (${fmtBytes(p.size)}), not from the node.` })) {
                            try { await api.del(`/api/transfer?${q({ path: p.path })}`); reload() } catch (e) { toast.push('error', errText(e)) }
                          }
                        }}><I.trash /></button>
                      </td>
                    </tr>
                    {isOpen && <tr className="pk-detail"><td colSpan={5}><Detail p={p} baseline={data.baseline} /></td></tr>}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {data && <div className="pk-foot small muted">
        {data.running ? <>The node runs <span className="mono">{data.running}</span>. </> : null}
        Hardware is checked against the node's {data.units?.length || 0} units{data.baseline ? <>, and against what the running software supports (<span className="mono">{data.baseline}</span>)</> : ''}.
        {data.free != null && <> {fmtBytes(data.free)} free on this manager.</>}
      </div>}
    </Card>
  )
}

function JobBar({ j }: { j: Job }) {
  return (
    <div className="pk-job" role="status">
      <div className="row small"><span className="spinner" /><b>{j.title}</b><span className="muted">· {j.step}</span><span className="pk-pct">{pct(j)}%</span></div>
      <div className="pk-bar"><span style={{ width: `${pct(j)}%` }} /></div>
      <div className="faint small">{fmtBytes(j.done)} of {fmtBytes(j.total)} · started {ago(j.started)}</div>
    </div>
  )
}

function Detail({ p, baseline }: { p: Pkg; baseline?: string | null }) {
  const probs = [...p.format.problems, ...(p.hardware?.problems || [])]
  return (
    <div className="pk-det">
      {p.description && <div className="small">{p.description}</div>}
      {p.format.note && <div className="small muted">{p.format.note}: <b>Unpack</b> checks it and puts the package in its own folder.</div>}
      {probs.length > 0 && <ul className="pk-probs">{probs.map((x, i) => <li key={i}>{x}</li>)}</ul>}
      {p.md5?.state === 'verified' && <div className="small muted">All {p.md5.checked} listed files match their md5sum (checked {fmtTime((p.md5.ts || 0) * 1000)}).</div>}
      {p.md5?.state === 'failed' && <div className="small fs-warn">Files that do not match their md5sum: {(p.md5.bad || []).join(', ')}</div>}
      {p.hardware && (
        <div className="pk-hw-wrap">
          <table className="t compact pk-hw">
            <thead><tr><th>Unit</th><th>Product</th><th>Support</th></tr></thead>
            <tbody>{p.hardware.units.map((u) => (
              <tr key={u.id}>
                <td className="small">{u.name}<div className="faint">{u.id}</div></td>
                <td className="mono small">{u.number} {u.revision}</td>
                <td className="small">
                  <StatusChip tone={u.status === 'supported' ? 'good' : u.required ? 'critical' : 'neutral'} label={u.status === 'supported' ? 'Supported' : u.status === 'unsupported' ? 'Not this revision' : 'Not listed'} />
                  <div className="faint">{u.why}</div>
                </td>
              </tr>
            ))}</tbody>
          </table>
          {!p.hardware.baseline && <div className="faint small">The running software's package is not on this server, so units are only required when this package lists them.</div>}
        </div>
      )}
    </div>
  )
}

function PackageUploader({ disabled, onJob }: { disabled?: boolean; onJob: (j: Job) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const [pctUp, setPct] = useState<number | null>(null)
  const toast = useToast()
  const upload = (f: File) => {
    setPct(0)
    const fd = new FormData()
    fd.append('file', f)
    const xhr = new XMLHttpRequest()
    xhr.open('POST', withDevice('/api/fileserver/packages'))
    xhr.upload.onprogress = (e) => e.lengthComputable && setPct(Math.round((e.loaded / e.total) * 100))
    xhr.onload = () => {
      setPct(null)
      try {
        const r = JSON.parse(xhr.responseText)
        if (xhr.status >= 400) throw new Error(r.error || r.detail || xhr.statusText)
        onJob(r.job)
      } catch (e) { toast.push('error', `Upload failed: ${errText(e)}`) }
    }
    xhr.onerror = () => { setPct(null); toast.push('error', 'Upload failed') }
    xhr.send(fd)
  }
  return (
    <>
      <input ref={ref} type="file" hidden accept=".zip" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = '' }} />
      <button className="btn sm" onClick={() => ref.current?.click()} disabled={disabled || pctUp !== null} title="The .zip as Ericsson delivers it (plain or signed)">
        {pctUp !== null ? <><span className="spinner" /> Uploading {pctUp}%</> : <><I.upload /> Add package (.zip)</>}
      </button>
    </>
  )
}
