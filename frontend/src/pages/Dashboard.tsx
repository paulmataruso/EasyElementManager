import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api, q, Row } from '../api'
import { LineChart } from '../components/Chart'
import { RefreshButton, ago, Card, Empty, ErrorBox, fmtNum, fmtTime, KV, Sev, Spinner, State, StatusChip, Tiles, useAsync } from '../components/ui'
import { ValueView } from '../components/Value'
import Topology from '../components/Topology'
import { GearPic } from '../components/gear/Gear'
import { fmtW, fmtDbm, powerText } from '../components/Power'
import { RadioPics, useRadioMap } from '../components/gear/Radios'
import { I } from '../icons'
import { shortDn, useEvents, useStatus } from '../store'

const T = (cls: string, attrs: string) => api.get<Row[]>(`/api/table?${q({ cls, attrs })}`).catch(() => [] as Row[])
const DAY = 86400

export default function Dashboard() {
  const { status, alarmSummary } = useStatus()
  const nav = useNavigate()
  const me = useAsync(() => api.get('/api/mo/cached?dn=ManagedElement=1').catch(() => api.get('/api/mo?dn=ManagedElement=1')), [])
  const live = useAsync(async () => {
    const [fdd, tdd, nr, fru, mme, clk, ref, up, sctp, clim, em, nrsc, ltesc] = await Promise.all([
      T('EUtranCellFDD', 'administrativeState,operationalState,availabilityStatus,cellId,earfcndl,dlChannelBandwidth,physicalLayerCellIdGroup,physicalLayerSubCellId,sectorCarrierRef'),
      T('EUtranCellTDD', 'administrativeState,operationalState,availabilityStatus,cellId,earfcn,channelBandwidth,physicalLayerCellIdGroup,physicalLayerSubCellId,sectorCarrierRef'),
      T('NRCellDU', 'administrativeState,operationalState,availabilityStatus,cellLocalId,nRPCI,nRTAC,ssbFrequency,nRSectorCarrierRef'),
      T('FieldReplaceableUnit', 'administrativeState,operationalState,availabilityStatus,productData'),
      T('TermPointToMme', 'mmeName,ipAddress1,operationalState,administrativeState,availabilityStatus'),
      T('RadioEquipmentClock', 'radioClockState,clockOperQuality,currentRadioClockReference'),
      T('RadioEquipmentClockReference', 'operationalState,referenceStatus,syncRefType,priority,operQualityLevel'),
      T('UpgradePackage', 'state,administrativeData,created'),
      T('SctpAssociation', 'associationState,remoteIpAddress,remotePortNumber'),
      T('Climate', 'operationalState,cabinetTemperature'),
      T('EnergyMeter', 'operationalState,unitPowerConsumption,inputVoltage,powerLoad'),
      T('NRSectorCarrier', 'arfcnDL,bSChannelBwDL,configuredMaxTxPower'),
      T('SectorCarrier', 'configuredMaxTxPower'),
    ])
    return { fdd, tdd, nr, fru, mme, clk, ref, up, sctp, clim, em, nrsc, ltesc }
  }, [], { interval: 60000 })
  const alarms = useAsync(() => api.get('/api/alarms'), [], { interval: 30000 })
  const radios = useRadioMap()
  useEvents((ev) => { if (ev.type === 'event' && /FmAlarm/.test(ev.event?.dn || '')) alarms.reload() })

  const a = me.data?.attributes || {}
  const L = live.data
  const lteCarrier = (r: Row) => (L?.ltesc || []).find((x) => [].concat(r.attributes.sectorCarrierRef || []).includes(x.dn as never))?.attributes
  const cells = [
    ...(L?.fdd || []).map((r) => ({ ...r, kind: 'LTE FDD', earfcn: r.attributes.earfcndl, bw: r.attributes.dlChannelBandwidth, power: lteCarrier(r)?.configuredMaxTxPower ?? null })),
    ...(L?.tdd || []).map((r) => ({ ...r, kind: 'LTE TDD', earfcn: r.attributes.earfcn, bw: r.attributes.channelBandwidth, power: lteCarrier(r)?.configuredMaxTxPower ?? null })),
    ...(L?.nr || []).map((r) => {
      // NR: ARFCN, bandwidth (MHz) and output power live on the referenced NRSectorCarrier
      const sc = (L?.nrsc || []).find((x) => [].concat(r.attributes.nRSectorCarrierRef || []).includes(x.dn as never))?.attributes
      return { ...r, kind: 'NR', earfcn: sc?.arfcnDL ?? r.attributes.ssbFrequency ?? null, bw: sc?.bSChannelBwDL ? sc.bSChannelBwDL * 1000 : null, power: sc?.configuredMaxTxPower ?? null }
    }),
  ]
  const cellsUp = cells.filter((c) => c.attributes.operationalState === 'ENABLED').length
  const frusUp = (L?.fru || []).filter((f) => f.attributes.operationalState === 'ENABLED').length
  const mmeUp = (L?.mme || []).filter((m) => m.attributes.operationalState === 'ENABLED').length
  const clk = L?.clk?.[0]?.attributes
  const activeUp = (L?.up || []).find((u) => u.attributes.state === 'COMMIT_COMPLETED')
  const temp = L?.clim?.map((c) => c.attributes.cabinetTemperature).find((x) => x !== null && x !== undefined)
  const power = L?.em?.map((e) => e.attributes.unitPowerConsumption).find((x) => x !== null && x !== undefined)

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{a.networkManagedElementId && a.networkManagedElementId !== '1' ? a.networkManagedElementId : status?.node?.name || 'RadioNode'}</h1>
          <div className="sub">
            {a.managedElementType || 'RadioNode'} · {a.vendorName || 'Ericsson'} · release {a.release || '—'} · {status?.node?.host}
          </div>
        </div>
        <div className="grow" />
        <RefreshButton onClick={() => { live.reload(); alarms.reload(); me.reload() }} loading={live.loading || alarms.loading || me.loading}
          updated={Math.min(live.updated || 0, alarms.updated || 0, me.updated || 0) || null} />
      </div>

      {status?.node?.error && <div style={{ marginBottom: 14 }}><ErrorBox error={`Node connection: ${status.node.error}`} /></div>}
      <OutsideChanges />

      <Topology />

      <Tiles style={{ marginBottom: 16 }}>
        <Tile label="Active alarms" to="/alarms"
          value={alarmSummary ? alarmSummary.total : '—'}
          foot={alarmSummary ? <SevSummary s={alarmSummary} /> : 'reading…'} />
        <Tile label="Cells in service" to="/radio" value={L ? <>{cellsUp}<small>/ {cells.length}</small></> : '—'}
          foot={L ? cells.map((c) => `${c.kind} ${idOf(c.dn)}: ${c.attributes.operationalState === 'ENABLED' ? 'up' : 'down'}`).join(' · ') || 'no cells' : 'reading…'} />
        <Tile label="Hardware units enabled" to="/equipment" value={L ? <>{frusUp}<small>/ {L.fru.length}</small></> : '—'}
          foot={L ? `${L.fru.length - frusUp} unit(s) not enabled` : 'reading…'} />
        <Tile label="Core network (S1)" to="/transport" value={L ? <>{mmeUp}<small>/ {L.mme.length} MME</small></> : '—'}
          foot={L?.mme.map((m) => m.attributes.mmeName || m.attributes.ipAddress1).join(', ') || '—'} />
        <Tile label="Synchronization" to="/equipment?tab=sync" value={clk ? <span style={{ fontSize: 17 }}>{clk.radioClockState}</span> : '—'}
          foot={clk ? `quality ${clk.clockOperQuality ?? '—'}` : 'reading…'} />
        <Tile label="Software" to="/software" value={<span style={{ fontSize: 17 }}>{a.swVersion || '—'}</span>}
          foot={activeUp ? shortId(activeUp.dn) : 'active package'} />
        {temp !== undefined && <Tile label="Cabinet temperature" to="/equipment?tab=climate" value={<>{fmtNum(temp, 1)}<small>°C</small></>} foot="Climate control" />}
        {power !== undefined && <Tile label="Unit power" to="/equipment?tab=climate" value={<>{fmtNum(power, 0)}<small>W</small></>} foot="Energy meter" />}
      </Tiles>

      <div className="grid cols-2" style={{ marginBottom: 14 }}>
        <Card title="Active alarms" actions={<Link to="/alarms" className="small">All alarms →</Link>} flush>
          {alarms.error && <div style={{ padding: 12 }}><ErrorBox error={alarms.error} /></div>}
          {!alarms.data && !alarms.error && <div style={{ padding: 14 }}><Spinner label="Reading alarms…" /></div>}
          {alarms.data && !alarms.data.alarms.length && <Empty><StatusChip tone="good" label="No active alarms" /></Empty>}
          {alarms.data?.alarms?.length > 0 && (
            <table className="t">
              <tbody>
                {alarms.data.alarms.slice(0, 6).map((r: Row) => (
                  <tr key={r.dn} className="clickable" onClick={() => nav('/alarms')}>
                    <td style={{ width: 110 }}><Sev sev={r.attributes.activeSeverity} /></td>
                    <td style={{ minWidth: 0 }}>
                      <div>{r.attributes.specificProblem}</div>
                      <div className="small muted mono" style={{ overflowWrap: 'anywhere' }}>{shortDn(r.attributes.source || '')}</div>
                    </td>
                    <td className="small muted right" style={{ width: 92 }}>{fmtTime(r.attributes.lastEventTime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="Cells" actions={<Link to="/radio" className="small">Radio & cells →</Link>} flush>
          {!L && <div style={{ padding: 14 }}><Spinner label="Reading cells…" /></div>}
          {L && !cells.length && <Empty>No cells configured</Empty>}
          {cells.length > 0 && (
            <table className="t">
              <thead><tr><th>Cell</th><th>Radio</th><th className="cell-type">Type</th><th>Admin</th><th>Operational</th><th className="num">(E)ARFCN</th><th className="num">BW</th><th className="num">PCI</th><th className="num">Tx power</th></tr></thead>
              <tbody>
                {cells.map((c) => {
                  const at = c.attributes
                  const pci = at.physicalLayerCellIdGroup !== undefined && at.physicalLayerCellIdGroup !== null ? at.physicalLayerCellIdGroup * 3 + (at.physicalLayerSubCellId || 0) : at.nRPCI
                  return (
                    <tr key={c.dn} className="clickable" onClick={() => nav(`/config?dn=${encodeURIComponent(c.dn)}`)}>
                      <td className="mono">{idOf(c.dn)}</td>
                      <td><RadioPics units={radios ? radios.cells[c.dn] || [] : null} /></td>
                      <td className="muted cell-type">{c.kind}</td>
                      <td><State v={at.administrativeState} /></td>
                      <td><State v={at.operationalState} />{at.availabilityStatus?.length ? <div className="small muted">{[].concat(at.availabilityStatus).join(', ')}</div> : null}</td>
                      <td className="num">{c.earfcn ?? '—'}</td>
                      <td className="num">{c.bw ? `${c.bw / 1000} MHz` : '—'}</td>
                      <td className="num">{pci ?? '—'}</td>
                      <td className="num">{c.power ? <span title={powerText(c.power)}>{fmtW(c.power / 1000)} <span className="faint">{fmtDbm(c.power)}</span></span> : '—'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>

      <KpiRow />

      <div className="grid cols-3" style={{ marginTop: 14 }}>
        <Card title="Node identity">
          {me.error ? <ErrorBox error={me.error} /> : (
            <KV items={[
              ['Type', a.managedElementType],
              ['Functions', (a.managedElementTypeList || []).join(', ')],
              ['Release', a.release],
              ['SW version', a.swVersion],
              ['Site location', a.siteLocation],
              ['User label', a.userLabel ?? <span className="faint">unset</span>],
              ['Node time', a.localDateTime ? `${a.localDateTime} ${a.timeZone || ''}` : null],
              ['Index', status?.index?.ts ? `${status.index.count.toLocaleString()} MOs · ${ago(status.index.ts)}` : status?.index?.status],
            ]} />
          )}
        </Card>
        <Card title="Hardware" actions={<Link to="/equipment" className="small">Equipment →</Link>} flush>
          {!L ? <div style={{ padding: 14 }}><Spinner /></div> : (
            <table className="t compact">
              <tbody>
                {L.fru.map((f) => (
                  <tr key={f.dn} className="clickable gear-row" onClick={() => nav(`/config?dn=${encodeURIComponent(f.dn)}`)}>
                    <td className="gear-td"><GearPic name={f.attributes.productData?.productName} number={f.attributes.productData?.productNumber} cls="FieldReplaceableUnit" /></td>
                    <td className="mono">{idOf(f.dn)}<div className="gear-sub small muted">{f.attributes.productData?.productName}</div></td>
                    <td className="small muted gear-name">{f.attributes.productData?.productName}</td>
                    <td><State v={f.attributes.operationalState} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="Transport & sync" flush>
          {!L ? <div style={{ padding: 14 }}><Spinner /></div> : (
            <table className="t compact">
              <tbody>
                {L.mme.map((m) => (
                  <tr key={m.dn}><td>MME {m.attributes.mmeName || idOf(m.dn)}</td><td className="mono small">{m.attributes.ipAddress1}</td><td><State v={m.attributes.operationalState} /></td></tr>
                ))}
                {L.sctp.map((s) => (
                  <tr key={s.dn}><td>SCTP {idOf(s.dn)}</td><td className="mono small">{[].concat(s.attributes.remoteIpAddress || []).join(', ')}:{s.attributes.remotePortNumber}</td><td><State v={s.attributes.associationState} /></td></tr>
                ))}
                {L.ref.map((r) => (
                  <tr key={r.dn}><td>Sync ref {idOf(r.dn)} <span className="faint small">prio {r.attributes.priority}</span></td><td className="small muted">{r.attributes.syncRefType} · QL {r.attributes.operQualityLevel?.qualityLevelValueOptionI || r.attributes.operQualityLevel?.qualityLevelValueOptionII || '—'}</td><td><State v={r.attributes.referenceStatus || r.attributes.operationalState} /></td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  )
}

const idOf = (dn: string) => dn.split(',').slice(-1)[0].split('=')[1]
const shortId = (dn: string) => dn.split(',').slice(-1)[0]

/** Change detection (Changes page): configuration changes no journal entry explains, not yet acknowledged. */
function OutsideChanges() {
  const d = useAsync<any>(() => api.get('/api/changes/detected/summary').catch(() => null), [])
  useEvents((ev) => { if (ev.type === 'config_changes') d.reload() })
  const s = d.data
  if (!s?.open) return null
  return (
    <div className="callout warn" role="status" style={{ marginBottom: 14, alignItems: 'center', flexWrap: 'wrap' }}>
      <I.alertTri />
      <div style={{ flex: '1 1 240px' }}>Configuration changed outside this manager: {s.changes} change{s.changes === 1 ? '' : 's'} between {fmtTime(s.t1)} and {fmtTime(s.t2)}</div>
      <Link className="btn sm" to={`/changes?${q({ a: s.a, b: s.b })}`}>Show report</Link>
      <Link className="btn sm ghost" to="/changes?tab=detected">Review</Link>
    </div>
  )
}

function Tile({ label, value, foot, to }: { label: string; value: React.ReactNode; foot?: React.ReactNode; to?: string }) {
  const inner = (
    <>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {foot && <div className="foot ellipsis">{foot}</div>}
    </>
  )
  return to ? <Link to={to} className="tile" style={{ color: 'inherit', textDecoration: 'none' }}>{inner}</Link> : <div className="tile">{inner}</div>
}

function SevSummary({ s }: { s: any }) {
  const parts = [['CRITICAL', 'critical'], ['MAJOR', 'major'], ['MINOR', 'minor'], ['WARNING', 'warning']].filter(([k]) => s[k] > 0)
  if (!parts.length) return <span className="st good"><I.checkCircle /> clear</span>
  return <span>{parts.map(([k, l]) => `${s[k]} ${l}`).join(' · ')}</span>
}

const DASH_KPIS = [
  { id: 'cell_avail', per: 'total' },
  { id: 'rrc_sr', per: 'total' },
  { id: 'erab_drop', per: 'total' },
  { id: 'conn_users', per: 'total' },
  { id: 'dl_vol', per: 'total' },
  { id: 'power', per: 'total' },
]

function KpiRow() {
  const k = useAsync(async () => {
    const t1 = Date.now() / 1000
    const res = await Promise.all(DASH_KPIS.map((x) => api.get(`/api/pm/kpi/${x.id}?${q({ per: x.per, t0: t1 - DAY, t1 })}`).catch(() => null)))
    return res
  }, [], { interval: 300000 })
  const [sel, setSel] = React.useState(0)
  const data = k.data?.[sel]
  const ser = data ? Object.entries(data.series as Record<string, [number, number | null][]>).map(([name, points]) => ({ name, points })) : []
  return (
    <Card title="Performance — last 24 h" meta="15-minute ROP counters" actions={<Link to="/stats" className="small">Statistics →</Link>}>
      {!k.data && <Spinner label="Loading counters…" />}
      {k.data && (
        <div className="stack">
          <Tiles min={170}>
            {k.data.map((r: any, i: number) => {
              if (!r) return null
              const pts: [number, number | null][] = (Object.values(r.series)[0] as any) || []
              const last = [...pts].reverse().find((p) => p[1] !== null)
              const first = pts.find((p) => p[1] !== null)
              const delta = last && first && last !== first ? (last[1] as number) - (first[1] as number) : null
              return (
                <button key={i} className={`tile clickable ${sel === i ? 'on' : ''}`} onClick={() => setSel(i)} aria-pressed={sel === i}
                  style={{ textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit' }}>
                  <div className="label">{r.kpi.title}</div>
                  <div className="value" style={{ fontSize: 20 }}>{last ? fmtNum(last[1], 2) : '—'}<small>{r.kpi.unit}</small></div>
                  <div className="small muted mono">{delta === null ? 'no change data' : `${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${fmtNum(Math.abs(delta), 2)}${r.kpi.unit === '%' ? ' pp' : r.kpi.unit ? ` ${r.kpi.unit}` : ''} vs 24 h ago`}</div>
                </button>
              )
            })}
          </Tiles>
          {data && <LineChart series={ser} unit={data.kpi.unit} height={200} yMin={data.kpi.unit === '%' ? undefined : 0} />}
        </div>
      )}
    </Card>
  )
}
