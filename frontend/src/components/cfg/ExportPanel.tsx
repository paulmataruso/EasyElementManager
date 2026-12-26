import React, { useEffect, useMemo, useRef, useState } from 'react'
import { api, q } from '../../api'
import { I } from '../../icons'
import { errText, shortDn, useToast } from '../../store'
import { CopyBtn, ErrorBox, fmtBytes, Spinner, useAsync } from '../ui'
import { ExportResult, Presets } from './types'

// Export: part of this node's configuration as a NETCONF session script (Ericsson's format: hello, one
// edit-config per group in dependency order, close-session) or as 3GPP Bulk CM. Read-only attributes and
// passwords are left out, so the file can be imported into another node (or this one) as it is.

const PREVIEW_LINES = 400

export function ExportPanel() {
  const toast = useToast()
  const pre = useAsync(() => api.get<Presets>('/api/cfgfiles/presets'), [])
  const [preset, setPreset] = useState('nr-site')
  const [dns, setDns] = useState<string[]>([])
  const [fmt, setFmt] = useState<'netconf' | 'bulkcm'>('netconf')
  const [sctp, setSctp] = useState(true)
  const [endcRel, setEndcRel] = useState(true)
  const [createOp, setCreateOp] = useState(false)
  const [noDefaults, setNoDefaults] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [res, setRes] = useState<ExportResult | null>(null)
  const [full, setFull] = useState(false)

  useEffect(() => {
    // first visit: pick the first preset the node has
    const ps = pre.data?.presets
    if (ps && preset === 'nr-site' && ps.find((p) => p.id === 'nr-site')?.unavailable) setPreset(ps.find((p) => !p.unavailable)?.id || 'subtree')
  }, [pre.data])
  useEffect(() => { setRes(null) }, [preset, dns, fmt, sctp, endcRel, createOp, noDefaults])

  const build = async () => {
    setBusy(true)
    setErr(null)
    try {
      const r = await api.post<ExportResult>('/api/cfgfiles/export', {
        preset, dns: preset === 'subtree' ? dns : [], fmt, sctp, endc_rel: endcRel, create_op: createOp, no_defaults: noDefaults,
      })
      setRes(r)
      setFull(false)
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  const save = () => {
    if (!res) return
    const url = URL.createObjectURL(new Blob([res.text], { type: 'application/xml' }))
    const a = document.createElement('a')
    a.href = url
    a.download = res.filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
    toast.push('ok', `Saved ${res.filename} (${fmtBytes(res.size)})`)
  }

  const lines = useMemo(() => (res ? res.text.split('\n') : []), [res])
  const cur = pre.data?.presets.find((p) => p.id === preset)
  const canBuild = !busy && !(preset === 'subtree' ? !dns.length : cur?.unavailable)

  if (pre.error) return <ErrorBox error={pre.error} onRetry={pre.reload} />
  if (!pre.data) return <Spinner label="Reading the presets" />
  return (
    <div className="cfg-exp">
      <section className="card">
        <div className="card-head"><h2>What to export</h2><span className="meta">from {pre.data.node}{pre.data.simulation ? ' (simulation: simulated MOs come from the overlay)' : ''}</span></div>
        <div className="card-body stack">
          <div className="cfg-presets" role="radiogroup" aria-label="Preset">
            {pre.data.presets.map((p) => (
              <label key={p.id} className={`cfg-preset ${preset === p.id ? 'on' : ''} ${p.unavailable ? 'off' : ''}`}>
                <input type="radio" name="cfg-preset" checked={preset === p.id} disabled={!!p.unavailable} onChange={() => setPreset(p.id)} />
                <span className="cfg-preset-t">
                  <span className="cfg-preset-l">{p.label}</span>
                  {p.about && <span className="small cfg-preset-a">{p.about}</span>}
                  <span className="small muted">
                    {p.unavailable ? p.unavailable : p.count !== null ? `${p.count} MOs` : 'Pick the MOs below'}
                    {p.roots.length > 0 && !p.unavailable && <> · {p.roots.map((r) => shortDn(r).split(',').slice(-1)[0]).slice(0, 4).join(', ')}{p.roots.length > 4 ? ` and ${p.roots.length - 4} more` : ''}</>}
                  </span>
                </span>
              </label>
            ))}
          </div>
          {preset === 'subtree' && <DnPicker dns={dns} setDns={setDns} />}
          <div className="cfg-opts">
            <label className="cfg-opt"><input type="checkbox" checked={sctp} onChange={(e) => setSctp(e.target.checked)} />
              <span>Add the SctpEndpoints these MOs point at<span className="small faint"> (so the file creates them first)</span></span></label>
            {preset === 'nr-site' && (
              <label className="cfg-opt"><input type="checkbox" checked={endcRel} onChange={(e) => setEndcRel(e.target.checked)} />
                <span>Add the GUtranFreqRelations on the LTE cells<span className="small faint"> (the EN-DC side of each cell)</span></span></label>
            )}
            <label className="cfg-opt"><input type="checkbox" checked={noDefaults} onChange={(e) => setNoDefaults(e.target.checked)} />
              <span>Leave out values equal to the model default<span className="small faint"> (shorter file; the node fills them in)</span></span></label>
            {fmt === 'netconf' && (
              <label className="cfg-opt"><input type="checkbox" checked={createOp} onChange={(e) => setCreateOp(e.target.checked)} />
                <span>Mark new MOs operation="create"<span className="small faint"> (the node then refuses an MO that already exists; without it, existing MOs are updated)</span></span></label>
            )}
          </div>
          <div className="row cfg-fmt">
            <span className="small muted">Format</span>
            <div className="btn-group" role="group" aria-label="Format">
              <button className={`btn ${fmt === 'netconf' ? 'on' : ''}`} onClick={() => setFmt('netconf')}>NETCONF session</button>
              <button className={`btn ${fmt === 'bulkcm' ? 'on' : ''}`} onClick={() => setFmt('bulkcm')}>Bulk CM</button>
            </div>
            {fmt === 'bulkcm' && <span className="small faint">Each MO with attributes is written modifier="create"; the others modifier="update".</span>}
            <span className="cfg-grow" />
            <button className="btn primary" onClick={build} disabled={!canBuild}>
              {busy ? <span className="spinner" /> : <I.file />} Build file
            </button>
          </div>
          {err && <ErrorBox error={err} />}
        </div>
      </section>

      {res && (
        <section className="card">
          <div className="card-head">
            <h2 className="cfg-fname"><span className="mono">{res.filename}</span></h2>
            <span className="meta">{fmtBytes(res.size)}</span>
            <CopyBtn text={res.text} />
            <button className="btn sm primary" onClick={save}><I.download /> Download</button>
          </div>
          <div className="card-body stack">
            <Summary r={res} />
            <div>
              <pre className="out cfg-pre" aria-label="File preview">{(full ? lines : lines.slice(0, PREVIEW_LINES)).join('\n')}</pre>
              {lines.length > PREVIEW_LINES && (
                <button className="btn sm ghost" onClick={() => setFull(!full)}>
                  {full ? `Show the first ${PREVIEW_LINES} lines` : `Show all ${lines.length} lines`}
                </button>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  )
}

function Summary({ r }: { r: ExportResult }) {
  const s = r.summary
  const classes = Object.entries(s.classes).sort((a, b) => b[1] - a[1])
  const missing = s.external_refs.filter((x) => !x.on_node)
  // "DN: read live from the node" / "DN: from the simulated copy (simulation mode)" -> grouped by how
  const sources = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const x of s.source) {
      const i = x.indexOf(': ')
      const how = i > 0 ? x.slice(i + 2) : 'read'
      const label = /live/.test(how) ? 'Read live' : /simulated/.test(how) ? 'From the simulation' : how.charAt(0).toUpperCase() + how.slice(1)
      m.set(label, [...(m.get(label) || []), i > 0 ? x.slice(0, i) : x])
    }
    return [...m.entries()]
  }, [s.source])
  return (
    <div className="stack cfg-xsum">
      <dl className="cfg-info">
        <dt>MOs</dt><dd>{s.mos}{r.format === 'netconf' ? ` in ${s.rpcs} edit-config${s.rpcs === 1 ? '' : 's'}` : ''} · {s.create} with their attributes{s.merge_only ? `, ${s.merge_only} only on the path` : ''}</dd>
        <dt>Classes</dt><dd>{classes.slice(0, 12).map(([c, n]) => `${c} ${n}`).join(', ')}{classes.length > 12 ? ` and ${classes.length - 12} more` : ''}</dd>
        {s.sctp_added.length > 0 && <><dt>SCTP added</dt><dd className="mono">{s.sctp_added.map((d) => shortDn(d)).join(', ')}</dd></>}
        <dt>Left out</dt><dd>read-only attributes{s.secrets_left_out ? `, ${s.secrets_left_out} password value${s.secrets_left_out === 1 ? '' : 's'}` : ''}{s.defaults_left_out ? `, ${s.defaults_left_out} default values` : ''}</dd>
        {sources.map(([how, dns]) => (
          <React.Fragment key={how}><dt>{how}</dt><dd className="small mono">{dns.slice(0, 8).map((x) => shortDn(x).split(',').slice(-1)[0]).join(', ')}{dns.length > 8 ? ` and ${dns.length - 8} more` : ''}</dd></React.Fragment>
        ))}
      </dl>
      {s.external_refs.length > 0 && (
        <div className="callout info">
          <I.info />
          <div className="cfg-grow">
            The file points at {s.external_refs.length} MO{s.external_refs.length === 1 ? '' : 's'} it does not create. The node you import it into must have them
            {missing.length > 0 ? `; ${missing.length} of them are missing on this node too` : ''}:
            <ul className="cfg-refs">
              {s.external_refs.map((x) => <li key={x.dn} className="mono">{shortDn(x.dn)}{x.count > 1 ? <span className="faint"> ×{x.count}</span> : null}{!x.on_node && <span className="cfg-warn-t"> not on this node</span>}</li>)}
            </ul>
          </div>
        </div>
      )}
    </div>
  )
}

function DnPicker({ dns, setDns }: { dns: string[]; setDns: (d: string[]) => void }) {
  const [text, setText] = useState('')
  const [hits, setHits] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  const seq = useRef(0)
  useEffect(() => {
    const t = text.trim()
    if (t.length < 2) { setHits([]); return }
    const n = ++seq.current
    const h = setTimeout(async () => {
      try {
        const r = await api.get<{ dn: string }[]>(`/api/search?${q({ q: t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), mode: 'dn', limit: 30 })}`)
        if (n === seq.current) setHits(r.map((x) => x.dn))
      } catch { if (n === seq.current) setHits([]) }
    }, 200)
    return () => clearTimeout(h)
  }, [text])
  const add = (d: string) => {
    const dn = d.trim().replace(/^ManagedElement=1,?/, '')
    const full = dn ? `ManagedElement=1,${dn}` : 'ManagedElement=1'
    if (!dns.includes(full)) setDns([...dns, full])
    setText('')
    setOpen(false)
  }
  return (
    <div className="field cfg-dnpick">
      <label htmlFor="cfg-dn">MO subtrees</label>
      <div className="cfg-dn-in">
        <input id="cfg-dn" className="mono" value={text} placeholder="Type part of a DN, for example Transport=1,Router=UP" spellCheck={false}
          onChange={(e) => { setText(e.target.value); setOpen(true) }} onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={(e) => { if (e.key === 'Enter' && text.trim()) { e.preventDefault(); add(hits[0] || text) } }} />
        {open && hits.length > 0 && (
          <div className="cfg-pop" role="listbox">
            {hits.map((h) => (
              <button key={h} role="option" aria-selected={false} className="cfg-pop-o mono" onMouseDown={(e) => { e.preventDefault(); add(h) }}>{shortDn(h)}</button>
            ))}
          </div>
        )}
      </div>
      <span className="hint">Each MO is exported with everything below it.</span>
      {dns.length > 0 && (
        <div className="cfg-chips">
          {dns.map((d) => (
            <span key={d} className="pill mono">{shortDn(d) || d}
              <button className="btn sm ghost icon" onClick={() => setDns(dns.filter((x) => x !== d))} aria-label={`Remove ${d}`}><I.x /></button>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
