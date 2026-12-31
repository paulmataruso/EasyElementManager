import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Card, Empty, ErrorBox, RefreshButton, Spinner, ago } from '../components/ui'
import { I } from '../icons'
import { errText } from '../store'

type Bearer = { kind: 'DRB' | 'SRB' | '?'; id: string | null; qci: string | null; arp: string | null; service: string | null; gbrDl: string | null; gbrUl: string | null; rohc: boolean }
type Ue = {
  cellId: string; racUeRef: string; bbUeRef: string; crnti: string; stmsi: string
  s1apEnbUeId: string; s1apMmeUeId: string; mmeRef: string; spid: string; plmnIndex: string
  endc: boolean; endcRaw: string; scells: string[]; ttiBundling: boolean
  plmn: { mcc: string; mnc: string; text: string } | null; bearers: Bearer[]
}
type CellSum = { cellId: string; ues: string; bearers: string }
type UeList = {
  ts: number; ues: Ue[]; cells: CellSum[]
  counts: { ues: number; bearers: number; endc: number; withCa: number }
  raw: { identities: string; bearers: string; admitted: string }
}
type Detail = { cellId: string; racUeRef: string; active: boolean; meas: { label: string; value: string }[]; capText: string; raw: { meas: string; cap: string } }

const key = (u: Ue) => `${u.cellId}/${u.racUeRef}`

export default function Ues() {
  const [data, setData] = useState<UeList | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [detail, setDetail] = useState<Record<string, Detail>>({})
  const [detailBusy, setDetailBusy] = useState<string | null>(null)
  const [detailErr, setDetailErr] = useState<Record<string, string>>({})
  const [showRaw, setShowRaw] = useState(false)

  const load = () => {
    setBusy(true); setErr(null)
    api.get<UeList>('/api/ues').then(setData).catch((e) => setErr(errText(e))).finally(() => setBusy(false))
  }
  useEffect(() => { load() }, [])

  const toggle = (u: Ue) => {
    const k = key(u)
    setOpen(open === k ? null : k)
  }
  const loadDetail = (u: Ue) => {
    const k = key(u)
    setDetailBusy(k); setDetailErr((e) => ({ ...e, [k]: '' }))
    api.get<Detail>(`/api/ues/${u.cellId}/${u.racUeRef}`)
      .then((d) => setDetail((m) => ({ ...m, [k]: d })))
      .catch((e) => setDetailErr((m) => ({ ...m, [k]: errText(e) })))
      .finally(() => setDetailBusy(null))
  }

  if (err) return <ErrorBox error={err} onRetry={load} />
  if (!data) return <Spinner label="Reading connected UEs from the node…" />

  const c = data.counts
  return (
    <div className="page stack" style={{ gap: 16 }}>
      <div className="row nowrap" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <h1 style={{ margin: 0 }}>Connected UEs</h1>
          <div className="muted">Live per-UE status read from the node over COLI (<span className="mono">ue print</span> / <span className="mono">ue meas</span>).</div>
        </div>
        <RefreshButton onClick={load} loading={busy} updated={data.ts * 1000} />
      </div>

      <div className="callout"><I.info /><div className="small">
        The eNodeB holds no subscriber <b>IMSI</b> — that is kept by the core (MME). A connected UE is identified here by its
        <b> S-TMSI</b>, <b>C-RNTI</b> and the <b>MME UE-S1AP IDs</b>, with its PLMN (MCC-MNC) and SPID. Expand a UE to pull its
        live radio measurements (RSRP/RSRQ/CQI/timing advance) and capabilities.
      </div></div>

      <div className="tiles">
        <div className="tile"><div className="label">Connected UEs</div><div className="value">{c.ues}</div></div>
        <div className="tile"><div className="label">Data bearers</div><div className="value">{c.bearers}</div></div>
        <div className="tile"><div className="label">EN-DC capable</div><div className="value">{c.endc}</div></div>
        <div className="tile"><div className="label">With carrier agg.</div><div className="value">{c.withCa}</div></div>
        {data.cells.map((cs) => (
          <div className="tile" key={cs.cellId}><div className="label">Cell {cs.cellId}</div>
            <div className="value" style={{ fontSize: 20 }}>{cs.ues} <span className="small muted">UE</span> · {cs.bearers} <span className="small muted">brr</span></div></div>
        ))}
      </div>

      <Card title="Active UEs" meta={`${c.ues} connected${c.ues ? ' · click a row for radio detail' : ''}`}>
        {data.ues.length === 0
          ? <Empty>No UEs are connected right now. This reads the node live — the list fills as UEs attach to a cell.</Empty>
          : <table className="t compact">
              <thead><tr>
                <th></th><th>Cell</th><th>C-RNTI</th><th>S-TMSI</th><th>PLMN</th><th>MME UE id</th>
                <th>SPID</th><th>EN-DC</th><th>SCells</th><th>Bearers</th>
              </tr></thead>
              <tbody>
                {data.ues.map((u) => {
                  const k = key(u); const isOpen = open === k; const d = detail[k]
                  return (
                    <React.Fragment key={k}>
                      <tr style={{ cursor: 'pointer' }} onClick={() => toggle(u)}>
                        <td><I.chevron style={{ transform: isOpen ? 'rotate(90deg)' : 'none', transition: 'transform .15s', opacity: 0.6 }} /></td>
                        <td className="mono">{u.cellId}</td>
                        <td className="mono">{u.crnti || '—'}</td>
                        <td className="mono">{u.stmsi || '—'}</td>
                        <td className="mono">{u.plmn?.text || '—'}</td>
                        <td className="mono">{u.s1apMmeUeId || '—'}</td>
                        <td className="mono">{u.spid || '—'}</td>
                        <td>{u.endc ? <span className="badge blue">EN-DC</span> : <span className="muted small">no</span>}</td>
                        <td className="mono">{u.scells.length ? u.scells.join(', ') : '—'}</td>
                        <td className="mono">{u.bearers.filter((b) => b.kind === 'DRB').length}</td>
                      </tr>
                      {isOpen && (
                        <tr className="expand-row"><td colSpan={10} style={{ background: 'var(--surface-2, rgba(127,127,127,0.05))' }}>
                          <div className="stack" style={{ gap: 12, padding: '10px 6px' }}>
                            <div className="row" style={{ gap: 20, flexWrap: 'wrap' }}>
                              <span className="small"><span className="muted">BB UE ref</span> <b className="mono">{u.bbUeRef || '—'}</b></span>
                              <span className="small"><span className="muted">RAC UE ref</span> <b className="mono">{u.racUeRef}</b></span>
                              <span className="small"><span className="muted">eNB S1AP id</span> <b className="mono">{u.s1apEnbUeId || '—'}</b></span>
                              <span className="small"><span className="muted">MME ref</span> <b className="mono">{u.mmeRef || '—'}</b></span>
                              <span className="small"><span className="muted">TTI bundling</span> <b className="mono">{u.ttiBundling ? 'on' : 'off'}</b></span>
                            </div>

                            <div>
                              <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>Radio bearers <span className="muted" style={{ fontWeight: 400 }}>(DRB = data, SRB = signalling)</span></div>
                              {u.bearers.length === 0
                                ? <div className="small muted">No bearers listed for this UE.</div>
                                : <table className="t compact" style={{ margin: 0 }}>
                                    <thead><tr><th>Type</th><th>Id</th><th>QCI</th><th>ARP</th><th>Service</th><th>GBR DL</th><th>GBR UL</th><th>ROHC</th></tr></thead>
                                    <tbody>{u.bearers.map((b, i) => (
                                      <tr key={i}>
                                        <td>{b.kind === 'DRB' ? <span className="badge blue">DRB</span> : <span className="muted small">{b.kind === 'SRB' ? 'SRB' : '—'}</span>}</td>
                                        <td className="mono">{b.id || '—'}</td>
                                        <td className="mono">{b.qci || '—'}</td><td className="mono">{b.arp || '—'}</td><td>{b.service || '—'}</td>
                                        <td className="mono">{b.gbrDl || '—'}</td><td className="mono">{b.gbrUl || '—'}</td><td>{b.rohc ? 'yes' : 'no'}</td></tr>
                                    ))}</tbody>
                                  </table>}
                            </div>

                            <div>
                              <div className="row nowrap" style={{ gap: 10, alignItems: 'center', marginBottom: 4 }}>
                                <div className="small" style={{ fontWeight: 600 }}>Radio measurements &amp; capabilities</div>
                                <button className="btn sm" onClick={(e) => { e.stopPropagation(); loadDetail(u) }} disabled={detailBusy === k}>
                                  {detailBusy === k ? <span className="spinner" /> : <I.radio />} {d ? 'Reload' : 'Load radio detail'}
                                </button>
                              </div>
                              {detailErr[k] && <div className="small" style={{ color: 'var(--critical)' }}>{detailErr[k]}</div>}
                              {d && !d.active && <div className="small muted">The node reports this UE is no longer active — it may have released since the list was read.</div>}
                              {d && d.active && (
                                <div className="stack" style={{ gap: 8 }}>
                                  {d.meas.length > 0
                                    ? <div className="kv-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '2px 16px' }}>
                                        {d.meas.map((m, i) => (
                                          <div key={i} className="row nowrap small" style={{ justifyContent: 'space-between', gap: 10, borderBottom: '1px solid var(--hairline)', padding: '2px 0' }}>
                                            <span className="muted" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.label}</span>
                                            <span className="mono" style={{ textAlign: 'right' }}>{m.value}</span>
                                          </div>
                                        ))}
                                      </div>
                                    : <div className="small muted">No labelled measurement fields parsed — see raw output below.</div>}
                                  <details><summary className="small muted" style={{ cursor: 'pointer' }}>Raw <span className="mono">ue meas</span> / <span className="mono">ue cap</span> output</summary>
                                    <pre className="mono" style={{ fontSize: 11, whiteSpace: 'pre-wrap', margin: '6px 0 0', maxHeight: 360, overflow: 'auto' }}>{d.raw.meas}{'\n\n--- capabilities ---\n'}{d.raw.cap}</pre>
                                  </details>
                                </div>
                              )}
                            </div>
                          </div>
                        </td></tr>
                      )}
                    </React.Fragment>
                  )
                })}
              </tbody>
            </table>}
      </Card>

      <div>
        <button className="btn sm ghost" onClick={() => setShowRaw((s) => !s)}>
          <I.terminal /> {showRaw ? 'Hide' : 'Show'} raw COLI output
        </button>
        {showRaw && (
          <Card title="Raw COLI output" meta={`read ${ago(data.ts * 1000)}`} style={{ marginTop: 8 }}>
            <div className="stack" style={{ gap: 10 }}>
              {([['ue print -ue -allcell -v', data.raw.identities], ['ue print -bearer -allcell', data.raw.bearers], ['ue print -admitted', data.raw.admitted]] as const).map(([cmd, out]) => (
                <div key={cmd}>
                  <div className="small mono muted" style={{ marginBottom: 2 }}>/lrat/{cmd}</div>
                  <pre className="mono" style={{ fontSize: 11, whiteSpace: 'pre', margin: 0, maxHeight: 240, overflow: 'auto', background: 'var(--surface-2, rgba(127,127,127,0.05))', padding: 8, borderRadius: 6 }}>{out || '(no output)'}</pre>
                </div>
              ))}
            </div>
          </Card>
        )}
      </div>
    </div>
  )
}
