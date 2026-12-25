import React, { useMemo, useState } from 'react'
import { api, q } from '../api'
import { ProgressView } from '../components/Mo'
import { Card, download, Empty, ErrorBox, fmtBytes, fmtTime, SearchBox, Sev, Spinner, Tabs, useAsync, useConfirm } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useToast } from '../store'

export default function Logs() {
  const [tab, setTab] = useState<'logs' | 'coli' | 'esi'>('logs')
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Logs &amp; diagnostics</h1><div className="sub">Node logs exported over SFTP, live COLI diagnostics and support information (ESI)</div></div>
      </div>
      <Card flush style={{ marginBottom: 14 }}>
        <Tabs value={tab} onChange={setTab} tabs={[{ id: 'logs', label: 'Node logs' }, { id: 'coli', label: 'Diagnostic commands' }, { id: 'esi', label: 'Support bundle (ESI)' }]} />
      </Card>
      {tab === 'logs' && <NodeLogs />}
      {tab === 'coli' && <Coli />}
      {tab === 'esi' && <Esi />}
    </div>
  )
}

// ------------------------------------------------------------------ logs
function NodeLogs() {
  const list = useAsync<any[]>(() => api.get('/api/logs'), [])
  const [sel, setSel] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [log, setLog] = useState<any>(null)
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()
  const open = async (name: string, fetch = false) => {
    setSel(name)
    setErr(null)
    if (!fetch) {
      try {
        setLog(await api.get(`/api/logs/${encodeURIComponent(name)}`))
        return
      } catch (e: any) {
        if (e.status !== 404) { setErr(errText(e)); return }
        setLog(null)
        return
      }
    }
    setBusy(name)
    try {
      const r = await api.post(`/api/logs/${encodeURIComponent(name)}/fetch`)
      setLog(r)
      toast.push('ok', `${name}: ${r.entries.length} records`)
      list.reload()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(null)
    }
  }
  return (
    <div className="grid split-explorer" style={{ ['--split-a' as any]: 'minmax(280px, 360px)' }}>
      <Card title="Logs on the node" flush actions={<button className="btn ghost sm icon" aria-label="Refresh" onClick={list.reload}><I.refresh /></button>}>
        {list.error && <div style={{ padding: 12 }}><ErrorBox error={list.error} /></div>}
        {!list.data && !list.error && <div style={{ padding: 14 }}><Spinner /></div>}
        <table className="t">
          <tbody>
            {(list.data || []).map((l) => (
              <tr key={l.name} className={`clickable ${sel === l.name ? 'selected' : ''}`} onClick={() => open(l.name)}>
                <td>
                  <div className="mono">{l.name}</div>
                  <div className="small faint">{l.last_fetch ? `fetched ${fmtTime(l.last_fetch.ts)} · ${l.last_fetch.entries} rec · ${fmtBytes(l.last_fetch.size)}` : 'not fetched'}</div>
                </td>
                <td className="right" onClick={(e) => e.stopPropagation()}>
                  <button className="btn sm" disabled={!!busy} onClick={() => open(l.name, true)} title="Export from node">{busy === l.name ? <span className="spinner" /> : <I.download />}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <div>
        {!sel && <Card><Empty>Select a log. <b>Fetch</b> exports it from the node to this manager over SFTP and parses it.</Empty></Card>}
        {sel && <LogView name={sel} log={log} busy={busy === sel} err={err} onFetch={() => open(sel, true)} />}
      </div>
    </div>
  )
}

function LogView({ name, log, busy, err, onFetch }: { name: string; log: any; busy: boolean; err: string | null; onFetch: () => void }) {
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(1000)
  const entries = useMemo(() => {
    const e = [...(log?.entries || [])].reverse()
    if (!filter) return e
    const f = filter.toLowerCase()
    return e.filter((x: any) => JSON.stringify(x).toLowerCase().includes(f))
  }, [log, filter])
  const isAlarm = (log?.entries || []).some((e: any) => e.severity)
  return (
    <Card title={<span className="mono">{name}</span>} meta={log ? `fetched ${log.fetched} · ${entries.length} of ${log.entries.length}` : undefined} flush
      actions={<div className="row nowrap">
        <div style={{ width: 240 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter records" /></div>
        {log && <button className="btn sm" onClick={() => download(`/api/transfer/download?path=${encodeURIComponent(log.path)}`)}><I.download /> Raw</button>}
        <button className="btn sm primary" onClick={onFetch} disabled={busy}>{busy ? <span className="spinner" /> : <I.refresh />} Fetch latest</button>
      </div>}>
      {err && <div style={{ padding: 12 }}><ErrorBox error={err} /></div>}
      {busy && <div style={{ padding: 14 }}><Spinner label="Exporting log from node…" /></div>}
      {!log && !busy && <Empty>Not fetched yet.</Empty>}
      {entries.length > 0 && (
        <div className="table-wrap" style={{ maxHeight: 'calc(100vh - 300px)' }}>
          <table className="t compact">
            <thead><tr><th className="num">#</th><th>Time</th>{isAlarm && <th>Severity</th>}<th>Source</th><th>Message</th></tr></thead>
            <tbody>
              {entries.slice(0, limit).map((e: any, i: number) => (
                <tr key={i}>
                  <td className="num faint small">{e.rec ?? ''}</td>
                  <td className="mono small nowrap">{e.time}</td>
                  {isAlarm && <td>{e.severity && <Sev sev={e.severity} />}</td>}
                  <td className="mono small" style={{ maxWidth: 300, overflowWrap: 'anywhere' }}>{shortDn(e.source || '')}</td>
                  <td className="small" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{e.specificProblem ? <><b style={{ fontWeight: 550 }}>{e.specificProblem}</b>{e.additionalText ? ` — ${e.additionalText}` : ''}</> : e.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {entries.length > limit && <div style={{ padding: 10 }}><button className="btn sm" onClick={() => setLimit(limit + 2000)}>Show more ({entries.length - limit} remaining)</button></div>}
        </div>
      )}
    </Card>
  )
}

// ------------------------------------------------------------------ COLI
function Coli() {
  const cat = useAsync<any[]>(() => api.get('/api/coli/catalog'), [])
  const [out, setOut] = useState<{ cmd: string; output: string; seconds: number } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [custom, setCustom] = useState('')
  const confirm = useConfirm()
  const groups = useMemo(() => {
    const m: Record<string, any[]> = {}
    for (const c of cat.data || []) (m[c.group] = m[c.group] || []).push(c)
    return m
  }, [cat.data])
  const inCatalog = (cmd: string) => (cat.data || []).some((c) => c.cmd === cmd)
  const run = async (cmd: string) => {
    if (!inCatalog(cmd)) {
      const ok = await confirm({ title: 'Run a custom COLI command?', confirm: 'Run', danger: true, body: <div className="stack"><div className="mono">{cmd}</div><div>Custom COLI commands run with full privileges on the node and can change its state. The command is recorded in the journal.</div></div> })
      if (!ok) return
    }
    setBusy(cmd)
    setErr(null)
    try { setOut(await api.post('/api/coli/run', { cmd })) } catch (e) { setErr(errText(e)) } finally { setBusy(null) }
  }
  return (
    <div className="grid split-explorer">
      <Card title="Read-only diagnostics" flush>
        {cat.error && <ErrorBox error={cat.error} />}
        <div style={{ maxHeight: 'calc(100vh - 290px)', overflow: 'auto' }}>
          {Object.entries(groups).map(([g, items]) => (
            <div key={g}>
              <div className="nav-group" style={{ margin: '12px 12px 4px' }}>{g}</div>
              {items.map((c) => (
                <div key={c.cmd} className={`tree-node ${out?.cmd === c.cmd ? 'sel' : ''}`} style={{ padding: '0 12px', height: 28 }} onClick={() => run(c.cmd)}>
                  <span style={{ flex: 1 }}>{c.title}</span>
                  {busy === c.cmd ? <span className="spinner" /> : <span className="mono faint small">{c.cmd.split(' ')[0]}</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
      </Card>
      <div className="stack">
        <Card>
          <form className="row nowrap" onSubmit={(e) => { e.preventDefault(); if (custom.trim()) run(custom.trim()) }}>
            <span className="mono muted">coli&gt;</span>
            <input className="mono" style={{ flex: 1 }} value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="/os/uptime  — any COLI command" aria-label="COLI command" />
            <button className="btn primary" disabled={!custom.trim() || !!busy}><I.play /> Run</button>
          </form>
        </Card>
        {err && <ErrorBox error={err} />}
        <Card title={out ? <span className="mono">{out.cmd}</span> : 'Output'} meta={out ? `${out.seconds}s` : undefined} actions={out ? <button className="btn ghost sm" onClick={() => download(URL.createObjectURL(new Blob([out.output], { type: 'text/plain' })))}><I.download /></button> : undefined}>
          {busy && <Spinner label={`Running ${busy}…`} />}
          {out && !busy && <pre className="out" style={{ maxHeight: 'calc(100vh - 380px)' }}>{out.output || '(no output)'}</pre>}
          {!out && !busy && <div className="muted">Pick a command on the left or type one above.</div>}
        </Card>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ ESI
function Esi() {
  const files = useAsync(() => api.get(`/api/transfer?${q({ sub: 'esi' })}`), [])
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState<any>(null)
  const [prog, setProg] = useState<any>(null)
  const [err, setErr] = useState<string | null>(null)
  const toast = useToast()
  const start = async () => {
    setBusy(true)
    setErr(null)
    try {
      const r = await api.post('/api/esi')
      setRes(r)
      toast.push('info', 'ESI export started — this can take several minutes')
      const aid = r.result?.returnValue
      for (let i = 0; i < 900; i++) {
        await new Promise((x) => setTimeout(x, 3000))
        const p = await api.get(`/api/mo/progress?${q({ dn: 'ManagedElement=1,SystemFunctions=1,LogM=1' })}`)
        const reps = Object.values(p.progress || {}).flatMap((v: any) => (Array.isArray(v) ? v : v ? [v] : []))
        const m: any = reps.find((x: any) => String(x?.actionId) === String(aid)) || reps.find((x: any) => /esi/i.test(x?.actionName || ''))
        if (m) {
          setProg(m)
          if (String(m.state).toUpperCase() === 'FINISHED') break
        }
      }
      files.reload()
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  return (
    <div className="stack">
      <Card title="Export ESI support bundle">
        <div className="stack">
          <div className="muted">Collects Ericsson Support Information (logs, crash dumps, configuration) from the node. The node pushes the archive to this manager's SFTP server.</div>
          <div><button className="btn primary" onClick={start} disabled={busy}>{busy ? <span className="spinner" /> : <I.download />} Export ESI</button></div>
          {err && <ErrorBox error={err} />}
          {res && <div className="small muted">Destination: <span className="mono">{res.path}</span></div>}
          {prog && <ProgressView p={prog} />}
        </div>
      </Card>
      <TransferList sub="esi" data={files.data} reload={files.reload} />
    </div>
  )
}

export function TransferList({ sub, data, reload }: { sub: string; data: any; reload: () => void }) {
  return (
    <Card title={`Files in ${sub}/`} flush actions={<button className="btn ghost sm icon" aria-label="Refresh" onClick={reload}><I.refresh /></button>}>
      {!data?.entries?.length ? <Empty>No files</Empty> : (
        <table className="t compact">
          <thead><tr><th>Name</th><th className="num">Size</th><th>Modified</th><th /></tr></thead>
          <tbody>
            {data.entries.map((f: any) => (
              <tr key={f.path}>
                <td className="mono small">{f.path}</td>
                <td className="num small">{f.dir ? `${f.count ?? ''} files` : fmtBytes(f.size)}</td>
                <td className="small muted">{fmtTime(f.mtime)}</td>
                <td className="right"><button className="btn sm" onClick={() => download(`/api/transfer/download?path=${encodeURIComponent(f.path)}`)}><I.download /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  )
}
