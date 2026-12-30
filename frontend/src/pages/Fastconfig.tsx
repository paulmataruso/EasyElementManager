import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { Card, ErrorBox, Field, Spinner } from '../components/ui'
import { I } from '../icons'
import { errText, useChangeset, useToast } from '../store'

// ------------------------------------------------------------------ types (mirror /api/fastconfig)
type BandRef = {
  band: number; duplex: 'FDD' | 'TDD'; name: string
  dlEarfcnRange: [number, number]; ulEarfcnRange: [number, number] | null
  defaultEarfcn: number; bandwidthsMHz: number[]; maxBwMHz: number
  qam256Dl: boolean; qam256Ul: boolean; cellsPerRadioTypical: number
  subframeAssignment?: number; specialSubframePattern?: number
}
type Cell = {
  cell: string | null; sectorCarrier: string; type: string | null
  band: number | null; duplex: string | null
  current: { earfcn?: number; pci?: number; tac?: number; bwMHz?: number; dl256QamEnabled?: boolean; dl256QamStatus?: string; configuredMaxTxPower?: number; administrativeState?: string }
  recommend: { earfcn: number; bwMHz: number; qam256: boolean } | null
}
type Radio = {
  sef: string; name: string; supportedBands: number[]; availableHwOutputPowerMw?: number
  operationalState?: string; cellsPerRadio: number; cells: Cell[]
}
type Overview = {
  node: { eNBId?: number; plmn?: any }
  transport: { ip?: string; addressDn?: string; ethernetPorts: { dn: string; administrativeState?: string; operationalState?: string }[]; tnPorts: { id: string; ethernetPort?: string | null; configured: boolean; link?: string | null; enabled?: boolean | null; speed?: string | null }[]; router?: string }
  mme: { dn?: string; ipAddress1?: string; mmeName?: string }
  radios: Radio[]
  defaults: { tac: number; lowPowerMw: number; leaveUnlocked: boolean; autoCa: boolean }
  bandReference: BandRef[]
}
type Plan = {
  ok: boolean; refuse: string[]; validationError: string | null
  preview: string[] | string | null; changes: any[]; notes?: string[]; summary?: any; comment?: string
}
type RadioForm = { cell: string; label: string; band: number | null; duplex: string | null; bwOptions: number[]; hwMax?: number; status?: string; pci: string; earfcn: string; bwMHz: string; qam256: boolean; powerMw: string; enable: boolean }

/** Shows a planned changeset's preview and stages it into the changeset drawer (never auto-applies). */
function PreviewStage({ plan, onStaged }: { plan: Plan | null; onStaged?: () => void }) {
  const cs = useChangeset()
  const toast = useToast()
  if (!plan) return null
  if (plan.refuse?.length) return <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">{plan.refuse.join(' ')}</div></div>
  if (plan.validationError) return <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="small">The node rejected the change: {plan.validationError}</div></div>
  const lines = Array.isArray(plan.preview) ? plan.preview : plan.preview ? [plan.preview] : []
  const stage = () => {
    plan.changes.forEach((c) => cs.add(c))
    toast.push('ok', `Staged ${plan.changes.length} change${plan.changes.length === 1 ? '' : 's'} — review and commit in the drawer`)
    cs.setOpen(true)
    onStaged?.()
  }
  return (
    <div className="stack" style={{ gap: 10 }}>
      {plan.notes && plan.notes.length > 0 && (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{plan.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
      )}
      {lines.length > 0 && <pre className="out" style={{ maxHeight: 260 }}>{lines.join('\n')}</pre>}
      <div className="row">
        <button className="btn primary" onClick={stage}><I.check /> Stage {plan.changes.length} change{plan.changes.length === 1 ? '' : 's'}</button>
        <span className="small muted">Staged only — review the XML in the changeset drawer, then commit there.</span>
      </div>
    </div>
  )
}

export default function Fastconfig() {
  const [ov, setOv] = useState<Overview | null>(null)
  const [ovErr, setOvErr] = useState<string | null>(null)
  const reload = () => api.get<Overview>('/api/fastconfig').then(setOv).catch((e) => setOvErr(errText(e)))
  useEffect(() => { reload() }, [])

  // node-level inputs
  const [tnPort, setTnPort] = useState('')
  const [ip, setIp] = useState('')
  const [gateway, setGateway] = useState('')
  const [mme, setMme] = useState('')
  const [tac, setTac] = useState('')
  const [lowPower, setLowPower] = useState('100')
  const [leaveUnlocked, setLeaveUnlocked] = useState(true)
  const [autoCa, setAutoCa] = useState(false)
  const [radios, setRadios] = useState<RadioForm[]>([])
  const [showTable, setShowTable] = useState(false)

  const bandMap = useMemo(() => {
    const m: Record<number, BandRef> = {}
    ov?.bandReference.forEach((b) => { m[b.band] = b })
    return m
  }, [ov])

  // prefill the form from the live overview (once loaded)
  useEffect(() => {
    if (!ov) return
    const tps = ov.transport.tnPorts || []
    const up = tps.find((p) => p.enabled && p.configured) || tps.find((p) => p.configured) || tps[0]
    setTnPort((up?.ethernetPort || up?.id || ov.transport.ethernetPorts[0]?.dn) || '')
    setIp(ov.transport.ip || '')
    setMme(ov.mme.ipAddress1 || '')
    setTac(String(ov.defaults.tac ?? 1))
    setLowPower(String(ov.defaults.lowPowerMw ?? 100))
    setLeaveUnlocked(ov.defaults.leaveUnlocked)
    setAutoCa(ov.defaults.autoCa)
    const rows: RadioForm[] = []
    ov.radios.forEach((r) => r.cells.forEach((c) => {
      if (!c.cell) return
      const ref = c.band != null ? bandMap[c.band] : undefined
      const rec = c.recommend
      rows.push({
        cell: c.cell, label: `${r.name} — ${c.type?.replace('EUtranCell', '')} ${c.band ? 'B' + c.band : ''}`.trim(),
        band: c.band, duplex: c.duplex, bwOptions: ref?.bandwidthsMHz || [5, 10, 15, 20], hwMax: r.availableHwOutputPowerMw, status: c.current.dl256QamStatus,
        pci: String(c.current.pci ?? 0),
        earfcn: String(c.current.earfcn ?? rec?.earfcn ?? ref?.defaultEarfcn ?? ''),
        bwMHz: String(c.current.bwMHz ?? rec?.bwMHz ?? ref?.maxBwMHz ?? 20),
        qam256: c.current.dl256QamStatus === 'NOT_SUPPORTED' ? false : (rec?.qam256 ?? true),
        powerMw: String(c.current.configuredMaxTxPower ?? ov.defaults.lowPowerMw ?? 100),
        enable: true,
      })
    }))
    setRadios(rows)
  }, [ov, bandMap])

  const [plan, setPlan] = useState<Plan | null>(null)
  const [busy, setBusy] = useState(false)
  const [planErr, setPlanErr] = useState<string | null>(null)
  const runPlan = async () => {
    setBusy(true); setPlanErr(null); setPlan(null)
    try {
      const body = {
        tnPort, ip: ip.trim(), gateway: gateway.trim(), mme: mme.trim(),
        tac: tac === '' ? null : Number(tac), lowPowerMw: Number(lowPower) || 100,
        leaveUnlocked, autoCa,
        radios: radios.map((r) => ({
          cell: r.cell, pci: Number(r.pci), earfcn: Number(r.earfcn), bwMHz: Number(r.bwMHz),
          qam256: r.qam256, powerMw: Number(r.powerMw), enable: r.enable,
        })),
      }
      setPlan(await api.post<Plan>('/api/fastconfig/plan', body))
    } catch (e) { setPlanErr(errText(e)) } finally { setBusy(false) }
  }

  const setRadio = (i: number, patch: Partial<RadioForm>) => { setRadios((rs) => rs.map((r, j) => j === i ? { ...r, ...patch } : r)); setPlan(null) }
  const enabledCount = radios.filter((r) => r.enable).length

  if (ovErr) return <ErrorBox error={ovErr} onRetry={reload} />
  if (!ov) return <Spinner label="Reading the node, detecting radios…" />

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Fast Lab</h1><div className="sub">One-shot bring-up: node IP, S1/MME, every detected radio at its best settings, optional carrier aggregation — staged as one reviewable changeset.</div></div>
      </div>

      <div className="stack" style={{ gap: 14 }}>
        <div className="callout"><I.info /><div className="small">Nothing is written to the node here. The wizard reads the node, applies sane defaults per band, and stages one changeset for you to review and commit in the drawer. Built for lab bring-up — it locks each cell only while it changes restricted settings, then unlocks it.</div></div>

        <Card title="Node" meta={ov.node.eNBId != null ? `eNB ${ov.node.eNBId}` : undefined}>
          <div className="grid cols-3" style={{ gap: 12 }}>
            <Field label="TN port" hint="every physical TN port — configured or not">
              <select value={tnPort} onChange={(e) => { setTnPort(e.target.value); setPlan(null) }}>
                {(ov.transport.tnPorts || []).map((p) => {
                  const status = !p.configured ? 'not configured' : p.enabled ? `up${p.speed ? ' · ' + p.speed : ''}` : (p.link ? p.link.toLowerCase() : 'configured')
                  return <option key={p.id} value={p.ethernetPort || p.id}>{p.id} — {status}</option>
                })}
              </select>
            </Field>
            <Field label="Node IP address" hint="CIDR, e.g. 10.0.2.55/24">
              <input className="mono" value={ip} placeholder="10.0.2.55/24" onChange={(e) => { setIp(e.target.value); setPlan(null) }} />
            </Field>
            <Field label="Default gateway" hint="optional — for reaching the MME off-subnet">
              <input className="mono" value={gateway} placeholder="10.0.2.1" onChange={(e) => { setGateway(e.target.value); setPlan(null) }} />
            </Field>
            <Field label="MME IP address" hint="S1-MME peer (TermPointToMme)">
              <input className="mono" value={mme} placeholder="10.0.51.30" onChange={(e) => { setMme(e.target.value); setPlan(null) }} />
            </Field>
            <Field label="TAC" hint="tracking area code, applied to every cell">
              <input className="mono" value={tac} placeholder="1" onChange={(e) => { setTac(e.target.value); setPlan(null) }} />
            </Field>
            <Field label="Low power (mW)" hint="per-sector configuredMaxTxPower, capped by HW">
              <input className="mono" value={lowPower} onChange={(e) => { setLowPower(e.target.value); setPlan(null) }} />
            </Field>
          </div>
        </Card>

        <Card title="Detected radios & cells" meta={`${enabledCount}/${radios.length} selected`}>
          {radios.length === 0 ? <div className="muted small">No radios with cells were detected on this node.</div> : (
            <div className="stack" style={{ gap: 12 }}>
              {radios.map((r, i) => {
                const ref = r.band != null ? bandMap[r.band] : undefined
                const earNum = Number(r.earfcn)
                const outOfRange = ref && (earNum < ref.dlEarfcnRange[0] || earNum > ref.dlEarfcnRange[1])
                return (
                  <div key={r.cell} className="stack" style={{ gap: 8, opacity: r.enable ? 1 : 0.55, borderLeft: '3px solid var(--border)', paddingLeft: 12 }}>
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <label className="row" style={{ gap: 8, fontWeight: 600 }}>
                        <input type="checkbox" checked={r.enable} onChange={(e) => setRadio(i, { enable: e.target.checked })} />
                        {r.label} <span className="badge blue">{r.duplex}</span>
                        {r.hwMax != null && <span className="small muted">HW max {r.hwMax} mW</span>}
                      </label>
                    </div>
                    <div className="grid cols-4" style={{ gap: 10 }}>
                      <Field label="PCI" hint="0–503" error={Number(r.pci) < 0 || Number(r.pci) > 503 ? 'out of range' : null}>
                        <input className="mono" value={r.pci} onChange={(e) => setRadio(i, { pci: e.target.value })} disabled={!r.enable} />
                      </Field>
                      <Field label="EARFCN" hint={ref ? `B${r.band}: ${ref.dlEarfcnRange[0]}–${ref.dlEarfcnRange[1]}` : 'downlink EARFCN'} error={outOfRange ? 'outside band' : null}>
                        <input className="mono" value={r.earfcn} onChange={(e) => setRadio(i, { earfcn: e.target.value })} disabled={!r.enable} />
                      </Field>
                      <Field label="Bandwidth" hint="widest the band allows">
                        <select value={r.bwMHz} onChange={(e) => setRadio(i, { bwMHz: e.target.value })} disabled={!r.enable}>
                          {r.bwOptions.map((b) => <option key={b} value={b}>{b} MHz</option>)}
                        </select>
                      </Field>
                      <Field label="Tx power (mW)" hint={r.hwMax != null ? `≤ ${r.hwMax}` : 'configuredMaxTxPower'}>
                        <input className="mono" value={r.powerMw} onChange={(e) => setRadio(i, { powerMw: e.target.value })} disabled={!r.enable} />
                      </Field>
                    </div>
                    <label className="row small" style={{ gap: 8 }}>
                      <input type="checkbox" checked={r.qam256} disabled={!r.enable || r.status === 'NOT_SUPPORTED'} onChange={(e) => setRadio(i, { qam256: e.target.checked })} />
                      256QAM (DL + UL)
                      {r.status === 'NOT_SUPPORTED' && <span className="muted">— not supported by this radio</span>}
                    </label>
                  </div>
                )
              })}
            </div>
          )}
        </Card>

        <Card title="Options">
          <div className="stack" style={{ gap: 8 }}>
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={autoCa} onChange={(e) => { setAutoCa(e.target.checked); setPlan(null) }} />
              <span><strong>Auto-configure carrier aggregation</strong> <span className="small muted">— anchor (PCell) = the lowest-band FDD cell for coverage; the rest become SCells (auto mode). Needs ≥ 2 cells.</span></span>
            </label>
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={leaveUnlocked} onChange={(e) => { setLeaveUnlocked(e.target.checked); setPlan(null) }} />
              <span>Leave cells unlocked (in service) after applying <span className="small muted">— uncheck to leave them locked for further setup</span></span>
            </label>
          </div>
        </Card>

        <div className="row">
          <button className="btn primary" disabled={busy || enabledCount === 0} onClick={runPlan}>{busy ? <span className="spinner" /> : <I.play />} Plan full config ({enabledCount} radio{enabledCount === 1 ? '' : 's'})</button>
          <button className="btn ghost sm" onClick={() => setShowTable((s) => !s)}><I.chevron style={{ transform: showTable ? 'rotate(90deg)' : 'none' }} /> Band reference table</button>
        </div>

        {planErr && <ErrorBox error={planErr} />}
        {plan && <Card title="Planned changeset" meta={plan.summary?.changeCount != null ? `${plan.summary.changeCount} changes` : undefined}><PreviewStage plan={plan} onStaged={() => setTimeout(reload, 400)} /></Card>}

        {showTable && (
          <Card title="Band reference" meta="what each band gets — any radio, by band / bandwidth">
            <div className="small muted" style={{ marginBottom: 8 }}>Default EARFCN, allowed channel bandwidths and 256QAM support the wizard applies per detected band. The widest allowed bandwidth is used by default; cells-per-radio follows the detected sector carriers.</div>
            <div style={{ overflowX: 'auto' }}>
              <table className="t compact">
                <thead><tr><th>Band</th><th>Duplex</th><th>DL EARFCN</th><th>Default</th><th>Bandwidths (MHz)</th><th>Max</th><th>256QAM</th></tr></thead>
                <tbody>
                  {ov.bandReference.map((b) => (
                    <tr key={b.band}>
                      <td className="mono">B{b.band}</td><td>{b.duplex}</td>
                      <td className="mono">{b.dlEarfcnRange[0]}–{b.dlEarfcnRange[1]}</td>
                      <td className="mono">{b.defaultEarfcn}</td>
                      <td className="mono small">{b.bandwidthsMHz.join(', ')}</td>
                      <td className="mono">{b.maxBwMHz}</td>
                      <td>{b.qam256Dl ? 'DL+UL' : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </div>
    </div>
  )
}
