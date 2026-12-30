import React, { useEffect, useMemo, useState } from 'react'
import { api, withDevice } from '../api'
import { Card, ErrorBox, Field, SearchBox, Spinner, ago, fmtBytes } from '../components/ui'
import { I } from '../icons'
import { errText, useToast } from '../store'

type Packet = {
  n: number; time: string | null; protocol: string | null
  src: string | null; dst: string | null; sport: number | null; dport: number | null
  ethertype: string | null; length: number | null; flags: string | null; info: string; raw: string
}
type Iface = { ldn: string; name: string; family: string; router: string; addresses: string[]; operationalState?: string }
type Saved = { name: string; size: number; modified: number }
type Overview = { interfaces: Iface[]; filtersV4: string[]; filtersV6: string[]; maxSeconds: number; saved: Saved[] }
type Result = {
  ok: boolean; command: string; ldn: string; seconds: number; elapsed: number
  packetCount: number; packets: Packet[]; stats: Record<string, number>; raw: string; file: string; note?: string | null
}
type FieldNode = { name: string; value: string; offset: number; length: number }
type LayerNode = { name: string; fields: FieldNode[] }
type HexRow = { offset: number; hex: string; ascii: string }
type Detail = { n: number; summary: any; layers: LayerNode[]; hex: HexRow[]; note?: string }

const PCOLOR: Record<string, string> = {
  SCTP: '#7c3aed', TCP: '#2563eb', UDP: '#0891b2', ICMP: '#d97706', ICMPv6: '#ea580c',
  ARP: '#65a30d', OSPF: '#db2777', NTP: '#0d9488', DNS: '#ca8a04', IKE: '#dc2626',
  PTP: '#0891b2', DHCP: '#9333ea', IGMP: '#4d7c0f', GTP: '#4f46e5', L2TP: '#7c3aed',
}
const pcolor = (p: string | null) => (p && PCOLOR[p]) || 'var(--ink-3)'
const endpoint = (ip: string | null, port: number | null) => (ip ? ip + (port != null ? `:${port}` : '') : '—')

function Proto({ p }: { p: string | null }) {
  return (
    <span className="row" style={{ gap: 6, whiteSpace: 'nowrap' }}>
      <span style={{ width: 8, height: 8, borderRadius: 2, background: pcolor(p), flex: '0 0 auto' }} />
      <span style={{ color: pcolor(p), fontWeight: 600 }}>{p || '—'}</span>
    </span>
  )
}

/** Wireshark-style collapsible layer with clickable fields that highlight their bytes. */
function Layer({ layer, field, onField }: { layer: LayerNode; field: FieldNode | null; onField: (f: FieldNode | null) => void }) {
  const [open, setOpen] = useState(true)
  return (
    <div className="cap-layer">
      <button className="cap-layer-head" onClick={() => setOpen((o) => !o)}>
        <I.chevron style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .12s' }} />
        <span style={{ fontWeight: 600 }}>{layer.name}</span>
      </button>
      {open && (
        <div className="cap-fields">
          {layer.fields.map((f, i) => {
            const sel = field === f
            const clickable = f.offset >= 0 && f.length > 0
            return (
              <div key={i} className={'cap-field' + (sel ? ' sel' : '') + (clickable ? ' clk' : '')}
                onClick={() => clickable && onField(sel ? null : f)}>
                <span className="cap-field-k">{f.name}</span>
                <span className="cap-field-v mono">{f.value}</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** Hex + ASCII pane with the selected field's bytes highlighted. */
function HexView({ rows, field }: { rows: HexRow[]; field: FieldNode | null }) {
  const lo = field ? field.offset : -1
  const hi = field ? field.offset + field.length : -1
  const hot = (abs: number) => abs >= lo && abs < hi
  return (
    <pre className="cap-hex">
      {rows.map((r) => {
        const bytes = r.hex ? r.hex.split(' ') : []
        return (
          <div key={r.offset} className="cap-hex-row">
            <span className="cap-hex-off">{r.offset.toString(16).padStart(4, '0')}</span>
            <span className="cap-hex-bytes">
              {bytes.map((b, i) => <span key={i} className={hot(r.offset + i) ? 'hot' : undefined}>{b} </span>)}
              {Array.from({ length: Math.max(0, 16 - bytes.length) }).map((_, i) => <span key={'p' + i}>{'   '}</span>)}
            </span>
            <span className="cap-hex-ascii">
              {r.ascii.split('').map((c, i) => <span key={i} className={hot(r.offset + i) ? 'hot' : undefined}>{c}</span>)}
            </span>
          </div>
        )
      })}
    </pre>
  )
}

export default function Capture() {
  const toast = useToast()
  const [ov, setOv] = useState<Overview | null>(null)
  const [ovErr, setOvErr] = useState<string | null>(null)
  const load = () => api.get<Overview>('/api/capture').then(setOv).catch((e) => setOvErr(errText(e)))
  useEffect(() => { load() }, [])

  const [ldn, setLdn] = useState('')
  const [seconds, setSeconds] = useState('15')
  const [filters, setFilters] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [res, setRes] = useState<Result | null>(null)

  const [sel, setSel] = useState<number | null>(null)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [detailBusy, setDetailBusy] = useState(false)
  const [field, setField] = useState<FieldNode | null>(null)
  const [only, setOnly] = useState<string | null>(null)
  const [q, setQ] = useState('')

  useEffect(() => { if (ov && !ldn) setLdn(ov.interfaces.find((i) => i.operationalState === 'ENABLED')?.ldn || ov.interfaces[0]?.ldn || '') }, [ov])

  const curIface = ov?.interfaces.find((i) => i.ldn === ldn)
  const availFilters = curIface?.family === 'IPv6' ? (ov?.filtersV6 || []) : (ov?.filtersV4 || [])
  const toggleFilter = (f: string) => setFilters((fs) => fs.includes(f) ? fs.filter((x) => x !== f) : [...fs, f])

  const reset = () => { setSel(null); setDetail(null); setField(null); setOnly(null); setQ('') }

  const run = async () => {
    setBusy(true); setErr(null); setRes(null); reset()
    try {
      const r = await api.post<Result>('/api/capture/run', { ldn, filters, seconds: Number(seconds) })
      setRes(r)
      if (r.packetCount) toast.push('ok', `Captured ${r.packetCount} packets → saved to ${r.file}`)
      load()
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }

  const viewSaved = async (name: string) => {
    setBusy(true); setErr(null); reset()
    try {
      const r = await api.get<{ name: string; text: string; packets: Packet[] }>(`/api/capture/file?name=${encodeURIComponent(name)}`)
      const stats: Record<string, number> = {}
      r.packets.forEach((p) => { const k = p.protocol || 'OTHER'; stats[k] = (stats[k] || 0) + 1 })
      setRes({ ok: true, command: '', ldn: '', seconds: 0, elapsed: 0, packetCount: r.packets.length, packets: r.packets, stats, raw: r.text, file: name })
    } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }

  const selectPacket = async (n: number) => {
    if (!res?.file) return
    setSel(n); setField(null); setDetail(null); setDetailBusy(true)
    try {
      const d = await api.get<Detail>(`/api/capture/packet?name=${encodeURIComponent(res.file)}&n=${n}`)
      setDetail(d)
    } catch (e) { toast.push('error', errText(e)) } finally { setDetailBusy(false) }
  }

  const del = async (name: string) => {
    try { await api.del(`/api/capture/file?name=${encodeURIComponent(name)}`); load(); if (res?.file === name) { setRes(null); reset() } }
    catch (e) { toast.push('error', errText(e)) }
  }

  const shown = useMemo(() => {
    if (!res) return []
    const ql = q.trim().toLowerCase()
    return res.packets.filter((p) => (!only || (p.protocol || 'OTHER') === only) && (!ql || p.raw.toLowerCase().includes(ql)))
  }, [res, only, q])

  if (ovErr) return <ErrorBox error={ovErr} onRetry={load} />
  if (!ov) return <Spinner label="Reading capturable interfaces…" />
  const protoOrder = res ? Object.keys(res.stats).sort((a, b) => res.stats[b] - res.stats[a]) : []

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Packet capture</h1><div className="sub">Run the node's transport capture, inspect packets Wireshark-style, and export a .pcap or the raw text.</div></div>
      </div>

      <div className="stack" style={{ gap: 14 }}>
        <Card title="New capture">
          <div className="stack" style={{ gap: 12 }}>
            <div className="grid cols-2" style={{ gap: 12 }}>
              <Field label="Interface" hint="transport interface to sniff">
                <select value={ldn} onChange={(e) => { setLdn(e.target.value); setFilters([]) }}>
                  {ov.interfaces.map((i) => <option key={i.ldn} value={i.ldn}>{i.name} · {i.family}{i.addresses[0] ? ` · ${i.addresses[0]}` : ''}</option>)}
                </select>
              </Field>
              <Field label="Duration (seconds)" hint={`1–${ov.maxSeconds}; the node captures for this long`}>
                <input className="mono" value={seconds} onChange={(e) => setSeconds(e.target.value.replace(/[^0-9]/g, ''))} />
              </Field>
            </div>
            <Field label="Protocol filter" hint="none = capture everything; pick one or more to narrow at the node">
              <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                {availFilters.map((f) => (
                  <button key={f} type="button" className={'chip' + (filters.includes(f) ? ' on' : '')} onClick={() => toggleFilter(f)}
                    style={filters.includes(f) ? { borderColor: pcolor(f.toUpperCase()), color: pcolor(f.toUpperCase()) } : undefined}>{f}</button>
                ))}
                {filters.length > 0 && <button type="button" className="btn ghost sm" onClick={() => setFilters([])}><I.x /> clear</button>}
              </div>
            </Field>
            <div className="row">
              <button className="btn primary" disabled={busy || !ldn} onClick={run}>{busy ? <span className="spinner" /> : <I.play />} {busy ? `Capturing ${seconds}s on the node…` : 'Start capture'}</button>
              <span className="small muted">Runs <span className="mono">/tn/ip-dump</span> on the node, stops after the window, and saves the result to the SFTP store.</span>
            </div>
            {err && <ErrorBox error={err} />}
          </div>
        </Card>

        {res && (
          <Card title={res.file ? `Capture · ${res.file}` : 'Capture'} meta={`${res.packetCount} packets`}
            actions={res.file ? (
              <div className="row" style={{ gap: 6 }}>
                <a className="btn sm" href={withDevice(`/api/capture/file?name=${encodeURIComponent(res.file)}&format=pcap&download=true`)}><I.download /> .pcap</a>
                <a className="btn ghost sm" href={withDevice(`/api/capture/file?name=${encodeURIComponent(res.file)}&format=txt&download=true`)}>.txt</a>
              </div>
            ) : undefined}>
            <div className="stack" style={{ gap: 10 }}>
              {res.note && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">{res.note}</div></div>}

              <div className="row" style={{ flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <button className={'chip' + (only === null ? ' on' : '')} onClick={() => setOnly(null)}>all {res.packetCount}</button>
                {protoOrder.map((p) => (
                  <button key={p} className={'chip' + (only === p ? ' on' : '')} onClick={() => setOnly(only === p ? null : p)}
                    style={only === p ? { borderColor: pcolor(p), color: pcolor(p) } : undefined}>
                    <span style={{ width: 7, height: 7, borderRadius: 2, background: pcolor(p), display: 'inline-block', marginRight: 5 }} />{p} {res.stats[p]}
                  </button>
                ))}
                <div style={{ flex: 1 }} />
                <SearchBox value={q} onChange={setQ} placeholder="filter text…" />
              </div>

              {/* packet list */}
              <div className="cap-list">
                <table className="t compact">
                  <thead><tr><th style={{ width: 44 }}>#</th><th style={{ width: 108 }}>Time</th><th style={{ width: 84 }}>Protocol</th><th>Source</th><th>Destination</th><th style={{ width: 52 }}>Len</th><th>Info</th></tr></thead>
                  <tbody>
                    {shown.map((p) => (
                      <tr key={p.n} className={'clickable' + (sel === p.n ? ' selected' : '')} onClick={() => selectPacket(p.n)}>
                        <td className="mono muted">{p.n}</td>
                        <td className="mono small">{p.time || '—'}</td>
                        <td><Proto p={p.protocol} /></td>
                        <td className="mono small">{endpoint(p.src, p.sport)}</td>
                        <td className="mono small">{endpoint(p.dst, p.dport)}</td>
                        <td className="mono muted">{p.length ?? '—'}</td>
                        <td className="small cap-info">{p.flags ? `[${p.flags}] ` : ''}{p.info}</td>
                      </tr>
                    ))}
                    {shown.length === 0 && <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 18 }}>No packets match the filter.</td></tr>}
                  </tbody>
                </table>
              </div>

              {/* detail: nav-tree + hex */}
              {sel != null && (
                <div className="cap-detail">
                  <div className="cap-tree">
                    {detailBusy && <Spinner label="Decoding packet…" />}
                    {detail && detail.layers.map((L, i) => <Layer key={i} layer={L} field={field} onField={setField} />)}
                  </div>
                  <div className="cap-hexwrap">
                    {detail && <HexView rows={detail.hex} field={field} />}
                    {detail?.note && <div className="small muted" style={{ marginTop: 8 }}>{detail.note}</div>}
                  </div>
                </div>
              )}
            </div>
          </Card>
        )}

        <Card title="Saved captures" meta={`${ov.saved.length} on the SFTP server`}>
          {ov.saved.length === 0 ? <div className="muted small">No captures yet. Run one above — each is written to the device's SFTP transfer store (<span className="mono">captures/</span>).</div> : (
            <table className="t compact">
              <thead><tr><th>File</th><th style={{ width: 90 }}>Size</th><th style={{ width: 150 }}>Captured</th><th style={{ width: 200 }} /></tr></thead>
              <tbody>
                {ov.saved.map((s) => (
                  <tr key={s.name}>
                    <td className="mono small">{s.name}</td>
                    <td className="mono muted">{fmtBytes(s.size)}</td>
                    <td className="small muted">{ago(s.modified)}</td>
                    <td>
                      <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        <button className="btn ghost sm" onClick={() => viewSaved(s.name)}><I.search /> View</button>
                        <a className="btn ghost sm" href={withDevice(`/api/capture/file?name=${encodeURIComponent(s.name)}&format=pcap&download=true`)}><I.download /> .pcap</a>
                        <button className="btn ghost sm" onClick={() => del(s.name)}><I.trash /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  )
}
