// NR deployment wizard: builds every MO a basic NR cell needs and STAGES the changes (never commits).
// Mandatory / restricted attributes, types and ranges come from the node's model (useMom).
import React, { useEffect, useMemo, useState } from 'react'
import { api, AttrDef, Change, q, Row, TypeDef } from '../api'
import { I } from '../icons'
import { errText, parentDn, shortDn, useChangeset, useMom, useToast } from '../store'
import { CopyBtn, ErrorBox, Spinner, State, useAsync } from './ui'
import { defaultFor, RefCtx, typeLabel, validate, ValueEditor, ValueView } from './Value'
import { PowerMaxCtx } from './Power'
import '../styles/nr.css'

const ME = 'ManagedElement=1'
type Mom = ReturnType<typeof useMom>

// ===================================================================== NR radio maths (3GPP TS 38.104 / 36.101)
type Band = { n: number; duplex: 'FDD' | 'TDD'; dl: [number, number]; ul?: [number, number] }
const BANDS: Band[] = [
  { n: 1, duplex: 'FDD', dl: [2110, 2170], ul: [1920, 1980] }, { n: 2, duplex: 'FDD', dl: [1930, 1990], ul: [1850, 1910] },
  { n: 3, duplex: 'FDD', dl: [1805, 1880], ul: [1710, 1785] }, { n: 5, duplex: 'FDD', dl: [869, 894], ul: [824, 849] },
  { n: 7, duplex: 'FDD', dl: [2620, 2690], ul: [2500, 2570] }, { n: 8, duplex: 'FDD', dl: [925, 960], ul: [880, 915] },
  { n: 12, duplex: 'FDD', dl: [729, 746], ul: [699, 716] }, { n: 14, duplex: 'FDD', dl: [758, 768], ul: [788, 798] },
  { n: 20, duplex: 'FDD', dl: [791, 821], ul: [832, 862] }, { n: 25, duplex: 'FDD', dl: [1930, 1995], ul: [1850, 1915] },
  { n: 26, duplex: 'FDD', dl: [859, 894], ul: [814, 849] }, { n: 28, duplex: 'FDD', dl: [758, 803], ul: [703, 748] },
  { n: 30, duplex: 'FDD', dl: [2350, 2360], ul: [2305, 2315] }, { n: 66, duplex: 'FDD', dl: [2110, 2200], ul: [1710, 1780] },
  { n: 70, duplex: 'FDD', dl: [1995, 2020], ul: [1695, 1710] }, { n: 71, duplex: 'FDD', dl: [617, 652], ul: [663, 698] },
  { n: 34, duplex: 'TDD', dl: [2010, 2025] }, { n: 38, duplex: 'TDD', dl: [2570, 2620] }, { n: 39, duplex: 'TDD', dl: [1880, 1920] },
  { n: 40, duplex: 'TDD', dl: [2300, 2400] }, { n: 41, duplex: 'TDD', dl: [2496, 2690] }, { n: 48, duplex: 'TDD', dl: [3550, 3700] },
  { n: 50, duplex: 'TDD', dl: [1432, 1517] }, { n: 77, duplex: 'TDD', dl: [3300, 4200] }, { n: 78, duplex: 'TDD', dl: [3300, 3800] },
  { n: 79, duplex: 'TDD', dl: [4400, 5000] }, { n: 257, duplex: 'TDD', dl: [26500, 29500] }, { n: 258, duplex: 'TDD', dl: [24250, 27500] },
  { n: 260, duplex: 'TDD', dl: [37000, 40000] }, { n: 261, duplex: 'TDD', dl: [27500, 28350] },
]
// LTE DL: [band, F_DL_low MHz, N_offs_DL, width MHz]
const LTE_BANDS: [number, number, number, number][] = [
  [1, 2110, 0, 60], [2, 1930, 600, 60], [3, 1805, 1200, 75], [4, 2110, 1950, 45], [5, 869, 2400, 25], [7, 2620, 2750, 70], [8, 925, 3450, 35],
  [12, 729, 5010, 17], [13, 746, 5180, 10], [14, 758, 5280, 10], [17, 734, 5730, 12], [20, 791, 6150, 30], [25, 1930, 8040, 65], [26, 859, 8690, 35],
  [28, 758, 9210, 45], [30, 2350, 9770, 10], [38, 2570, 37750, 50], [39, 1880, 38250, 40], [40, 2300, 38650, 100], [41, 2496, 39650, 194],
  [42, 3400, 41590, 200], [43, 3600, 43590, 200], [48, 3550, 55240, 150], [66, 2110, 66436, 90], [71, 617, 68586, 35],
]
export function arfcnToMHz(n: number): number {
  if (n < 600000) return n * 0.005
  if (n < 2016667) return 3000 + (n - 600000) * 0.015
  return 24250.08 + (n - 2016667) * 0.06
}
export function mhzToArfcn(f: number): number {
  if (f < 3000) return Math.round(f / 0.005)
  if (f < 24250) return 600000 + Math.round((f - 3000) / 0.015)
  return 2016667 + Math.round((f - 24250.08) / 0.06)
}
const lteMHz = (earfcn: number) => {
  const b = LTE_BANDS.find(([, , o, w]) => earfcn >= o && earfcn < o + w * 10)
  return b ? { band: b[0], f: b[1] + 0.1 * (earfcn - b[2]) } : null
}
const r3 = (x: number) => Math.round(x * 1000) / 1000
function bandsAt(arfcn: number | null, bw: number | null): Band[] {
  if (arfcn === null) return []
  const f = arfcnToMHz(arfcn)
  const h = (bw || 0) / 2
  return BANDS.filter((b) => f - h >= b.dl[0] - 1e-6 && f + h <= b.dl[1] + 1e-6)
}
/** The model's arfcnDL/arfcnUL raster rules (see NRSectorCarrier.arfcnDL description). */
function arfcnRule(n: number, bands: Band[]): string | null {
  if (n < 600000) {
    if (bands.some((b) => b.n === 41) ? n % 6 !== 0 && n % 20 !== 0 : n % 20 !== 0) return 'below 3 GHz the NR-ARFCN must be a multiple of 20 (n41: multiple of 6)'
  } else if (n < 2016667) {
    if (n % 2 !== 0) return 'between 600000 and 2016666 the NR-ARFCN must be even'
  } else if (n % 2 === 0) return 'above 2016666 the NR-ARFCN must be odd'
  return null
}
type BandClass = 'Low-Band' | 'Mid-Band' | 'High-Band'
const bandClass = (b: Band): BandClass => (b.n >= 257 ? 'High-Band' : b.duplex === 'FDD' ? 'Low-Band' : 'Mid-Band')
const SCS_OF: Record<BandClass, number> = { 'Low-Band': 15, 'Mid-Band': 30, 'High-Band': 120 }
function ulFor(arfcnDL: number, b?: Band): number | null {
  if (!b) return null
  if (b.duplex === 'TDD' || !b.ul) return arfcnDL
  return mhzToArfcn(arfcnToMHz(arfcnDL) - (b.dl[0] - b.ul[0]))
}
/** SSB position on the sync raster (TS 38.104 5.4.3) closest to the carrier centre, fully inside the channel. */
export function suggestSsb(arfcnDL: number, bw: number, scs: number): number | null {
  const fc = arfcnToMHz(arfcnDL)
  const room = bw / 2 - (240 * scs) / 2000 - 0.5
  if (room < 0) return null
  let best: { a: number; d: number } | null = null
  if (fc >= 3000 && fc < 24250) {
    const n0 = Math.round((fc - 3000) / 1.44)
    for (let k = -60; k <= 60; k++) {
      const n = n0 + k
      const d = Math.abs(3000 + 1.44 * n - fc)
      const a = 600000 + 96 * n
      if (n >= 0 && d <= room && (arfcnDL - a) % 2 === 0 && (!best || d < best.d)) best = { a, d }
    }
  } else if (fc < 3000) {
    const mod = scs === 15 ? 3 : 6
    const n0 = Math.round(fc / 1.2)
    for (let k = -40; k <= 40; k++) for (const m of [3, 1, 5]) {
      const n = n0 + k
      const d = Math.abs(n * 1.2 + m * 0.05 - fc)
      const a = 240 * n + 10 * m
      if (n >= 1 && d <= room && (((arfcnDL - a) % mod) + mod) % mod === 0 && (!best || d < best.d)) best = { a, d }
    }
  }
  return best ? best.a : null
}
const gscnOf = (ssb: number) => {
  const f = arfcnToMHz(ssb)
  if (f >= 3000 && f < 24250) return 7499 + Math.round((f - 3000) / 1.44)
  if (f < 3000) { const n = Math.floor(f / 1.2); const m = Math.round((f - n * 1.2) / 0.05); return 3 * n + (m - 3) / 2 }
  return null
}
/** "Band48: full on all    " -> {n: 48, full: true} */
const sefNrBands = (sef?: Row) => ((sef?.attributes.nRFqBands || []) as string[])
  .map((s) => /^Band\s*(\d+):\s*(\w+)/i.exec(String(s).trim())).filter(Boolean).map((m) => ({ n: Number(m![1]), full: m![2].toLowerCase() === 'full' }))
const LTE_SSF_TO_NR: Record<number, string> = { 7: 'TDD_SPECIAL_SLOT_PATTERN_03', 6: 'TDD_SPECIAL_SLOT_PATTERN_04', 5: 'TDD_SPECIAL_SLOT_PATTERN_05' }

// ===================================================================== licences (read-only)
const NR_RX = /\bNR\b|5G|EN-DC|ENDC|gNodeB|\bgNB\b|New Radio|Intelligent Connectivity|Mixed Mode/
type Lic = { dn: string; key: string; desc: string; kind: 'feature' | 'capacity'; featureState?: string; licenseState?: string; serviceState?: string; limit?: any; cat: string }
const catOf = (d: string) => (/EN-DC|Intelligent Connectivity/.test(d) ? 'EN-DC (LTE anchor)' : /Mixed Mode/.test(d) ? 'Radio sharing with LTE' : 'NR related')
let licPromise: Promise<Lic[]> | null = null
function loadLicences(): Promise<Lic[]> {
  licPromise = licPromise || Promise.all([
    api.get<Row[]>(`/api/table?${q({ cls: 'RcsLM:FeatureState', attrs: 'keyId,description,featureState,licenseState,serviceState', live: false })}`),
    api.get<Row[]>(`/api/table?${q({ cls: 'RcsLM:CapacityState', attrs: 'keyId,description,licenseState,serviceState,currentCapacityLimit', live: false })}`),
  ]).then(([fs, cs]) => [
    ...fs.filter((r) => NR_RX.test(r.attributes.description || '')).map((r) => ({ dn: r.dn, key: r.attributes.keyId, desc: r.attributes.description, kind: 'feature' as const, featureState: r.attributes.featureState, licenseState: r.attributes.licenseState, serviceState: r.attributes.serviceState, cat: catOf(r.attributes.description) })),
    ...cs.filter((r) => NR_RX.test(r.attributes.description || '')).map((r) => ({ dn: r.dn, key: r.attributes.keyId, desc: r.attributes.description, kind: 'capacity' as const, licenseState: r.attributes.licenseState, serviceState: r.attributes.serviceState, limit: r.attributes.currentCapacityLimit, cat: 'NR capacity' })),
  ]).catch((e) => { licPromise = null; throw e })
  return licPromise
}
const active = (l: Lic) => l.kind === 'capacity' ? l.licenseState === 'ENABLED' : l.featureState === 'ACTIVATED' && l.serviceState === 'OPERABLE'

export function NrLicencePanel({ compact, mode }: { compact?: boolean; mode?: string }) {
  const { data, error } = useAsync(loadLicences, [])
  const [open, setOpen] = useState(!compact)
  if (error) return <ErrorBox error={error} />
  if (!data) return <Spinner label="Checking licences…" />
  const feats = data.filter((l) => l.kind === 'feature')
  const caps = data.filter((l) => l.kind === 'capacity')
  const endc = feats.find((l) => /Intelligent Connectivity/.test(l.desc))
  const mixed = feats.filter((l) => /Mixed Mode Radio/.test(l.desc))
  const nOn = feats.filter(active).length
  const verdicts: [string, React.ReactNode][] = [
    [caps.length ? 'good' : 'warning', caps.length ? `${caps.length} NR capacity key(s) in the licence file` : 'No NR capacity keys in the licence file'],
    [nOn ? 'good' : 'warning', `${feats.length} NR-related feature(s), ${nOn} activated`],
  ]
  if (endc && mode !== 'SA') verdicts.push([active(endc) ? 'good' : 'warning', `EN-DC anchor (${endc.key}) ${endc.featureState?.toLowerCase()}`])
  return (
    <div className="nr-lic">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="row">
          <I.key style={{ width: 15, height: 15, color: 'var(--ink-3)' }} />
          <b>Licences &amp; features</b>
          <span className="faint small">read-only check of FeatureState / CapacityState under Lm=1</span>
        </div>
        {compact && <button className="btn ghost sm" onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Details'}</button>}
      </div>
      <div className="row" style={{ gap: 14 }}>
        {verdicts.map(([tone, t], i) => <span key={i} className={`st ${tone}`}>{tone === 'good' ? <I.checkCircle /> : <I.alertTri />}{t}</span>)}
      </div>
      {open && (
        <>
          <div className="small muted nr-prose">
            <p>An NR cell needs licences at two levels. <b>The gNodeB itself:</b> the licence key file (LKF) must hold the NR keys,
              meaning the NR features plus the capacity keys for NR channel bandwidth, output power and connected users. Installed keys appear here
              as FeatureState and CapacityState MOs. Without them the MOs can be created, but the cell does not come into service.</p>
            <p><b>The LTE side:</b> EN-DC (NSA) needs “Basic Intelligent Connectivity” ACTIVATED on the anchor eNodeB. An NR carrier on
              a radio that LTE already uses needs the mixed-mode features (“Mixed Mode Radio”, “Mixed Mode Baseband”).
              You activate features on the Licences page (FeatureState.featureState).</p>
          </div>
          {!caps.length && (
            <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">
              No CapacityState mentions NR, 5G or gNodeB, so this LKF carries no NR capacity. Install an LKF with NR keys before you unlock NR cells.
            </div></div>
          )}
          {mixed.length > 0 && mixed.every((l) => !active(l)) && (
            <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">
              {mixed.map((l) => `${l.desc} (${l.key})`).join(', ')}: {mixed[0].licenseState === 'ENABLED' ? 'licensed but not activated' : 'not licensed'}. You need it to share a radio between LTE and NR.
            </div></div>
          )}
          <div className="table-wrap nr-lic-table">
            <table className="t compact">
              <thead><tr><th>Key</th><th>Description</th><th>Group</th><th>Feature</th><th>Licence</th><th>Service</th></tr></thead>
              <tbody>
                {data.map((l) => (
                  <tr key={l.dn}>
                    <td className="mono nowrap">{l.key}</td><td>{l.desc}</td><td className="muted nowrap">{l.cat}</td>
                    <td>{l.kind === 'feature' ? <State v={l.featureState} /> : <span className="faint">capacity {l.limit?.noLimit ? '∞' : l.limit?.value}</span>}</td>
                    <td><State v={l.licenseState} /></td><td><State v={l.serviceState} /></td>
                  </tr>
                ))}
                {!data.length && <tr><td colSpan={6} className="muted">No NR-related FeatureState or CapacityState on this node.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}

// ===================================================================== node facts (all reads)
type Facts = {
  sctp: Row[]; addr: Row[]; ifs: Row[]; profiles: Row[]; sef: Row[]; lteSc: Row[]; enb: Row | null
  lteCells: Row[]; mme: Row[]; nrFuncs: Row[]; existing: Set<string>; lic: Lic[]
  nrNets: Row[]; nrFreqs: Row[]
}
const tbl = (cls: string, attrs: string, live = true) => api.get<Row[]>(`/api/table?${q({ cls, attrs, live })}`)
async function loadFacts(): Promise<Facts> {
  const [sctp, addr, ifs, profiles, sef, lteSc, enb, fdd, tdd, mme, du, cucp, cuup, found, lic, nrNets, nrFreqs] = await Promise.all([
    tbl('RtnSctp:SctpEndpoint', 'localIpAddress,portNumber,sctpProfile,reservedBy,operationalState'),
    tbl('RtnL3InterfaceIPv4:AddressIPv4', 'address,usedAddress,reservedBy'),
    tbl('RtnL3InterfaceIPv4:InterfaceIPv4', 'encapsulation,mtu,operationalState,userLabel', false),
    tbl('RtnSctpProfile:SctpProfile', 'userLabel', false),
    tbl('RmeSectorEquipmentFunction:SectorEquipmentFunction', 'administrativeState,operationalState,userLabel,nRFqBands,eUtranFqBands,availableHwOutputPower,configuredOutputPower,mixedModeRadio,reservedBy'),
    tbl('Lrat:SectorCarrier', 'sectorFunctionRef,configuredMaxTxPower,reservedBy'),
    tbl('Lrat:ENodeBFunction', 'eNBId,eNodeBPlmnId,sctpRef,upIpAddressRef,sctpEndcX2Ref,upEndcX2IpAddressRef'),
    tbl('Lrat:EUtranCellFDD', 'cellId,tac,earfcndl,dlChannelBandwidth,sectorCarrierRef,administrativeState,operationalState,physicalLayerCellIdGroup,physicalLayerSubCellId', false),
    tbl('Lrat:EUtranCellTDD', 'cellId,tac,earfcn,channelBandwidth,sectorCarrierRef,subframeAssignment,specialSubframePattern,administrativeState,operationalState,physicalLayerCellIdGroup,physicalLayerSubCellId', false),
    tbl('Lrat:TermPointToMme', 'ipAddress1,mmeName', false),
    tbl('GNBDU:GNBDUFunction', 'gNBId,gNBIdLength,gNBDUId,gNBDUName,endpointResourceRef', false),
    tbl('GNBCUCP:GNBCUCPFunction', 'gNBId,gNBIdLength,gNBCUName,pLMNId,endpointResourceRef', false),
    tbl('GNBCUUP:GNBCUUPFunction', 'gNBId,gNBIdLength,endpointResourceRef', false),
    api.get<{ dn: string }[]>(`/api/search?${q({ q: 'GNBDUFunction=|GNBCUCPFunction=|GNBCUUPFunction=|GUtraNetwork=|Transport=1,Sctp|AddressIPv4=|SectorEquipmentFunction=|^ManagedElement=1,ENodeBFunction=[^,]+(,EUtranCell(FDD|TDD)=[^,]+)?$', mode: 'dn', limit: 5000 })}`),
    loadLicences().catch(() => [] as Lic[]),
    tbl('GNBCUCP:NRNetwork', 'simpleNRFreqSmtc', false),
    tbl('GNBCUCP:NRFrequency', 'arfcnValueNRDl,smtcScs', false),
  ])
  const keep = (cls: string) => (r: Row) => !(r as any).q || (r as any).q === cls
  const nrFuncs = [...du.filter(keep('GNBDU:GNBDUFunction')), ...cucp.filter(keep('GNBCUCP:GNBCUCPFunction')), ...cuup.filter(keep('GNBCUUP:GNBCUUPFunction'))]
  return {
    sctp, addr, ifs, profiles, sef, lteSc, enb: enb[0] || null, lteCells: [...fdd, ...tdd], mme, nrFuncs, lic,
    nrNets: nrNets.filter(keep('GNBCUCP:NRNetwork')), nrFreqs: nrFreqs.filter(keep('GNBCUCP:NRFrequency')),
    // every found DN plus all its ancestors, so parent checks see Transport=1, NodeSupport=1, ...
    existing: new Set(found.flatMap((x) => { const p = x.dn.split(','); return p.map((_, i) => p.slice(0, i + 1).join(',')) })),
  }
}

// ===================================================================== wizard state
type Mode = 'SA' | 'NSA' | 'SA_NSA'
type IfKey = 'duF1' | 'cuF1' | 'ng' | 'x2' | 'xn'
type SctpPick = { mode: 'existing' | 'new'; dn: string; name: string; addr: string; port: number | null; profile: string }
type S = {
  mode: Mode
  gNBId: number | null; gNBIdLength: number | null; mcc: string; mnc: string
  duMo: string; cucpMo: string; cuupMo: string; gNBDUId: number | null; gNBDUName: string; gNBCUName: string; userLabel: string
  sctp: Record<IfKey, SctpPick>; xnOn: boolean; cuIp: string
  newAddr: NewAddr
  upAddr: string; upIfs: string[]; duUpOn: boolean; duUpAddr: string
  amfIp1: string; amfIp2: string; amfDefault: boolean
  endcStage: boolean; anchors: string[]; x2Ip: string; endcFeature: boolean
  sef: string; scMo: string; arfcnDL: number | null; arfcnUL: number | null; ulAuto: boolean; bw: number | null; power: number | null; txDir: string
  cellMo: string; cellLocalId: number | null; pci: number | null; tac: number | null; plmnList: any[]
  ssbAuto: boolean; ssb: number | null; scs: number | null; ssbPeriodicity: number | null
  tddPattern: string | null; tddSpecial: string | null; coexist: boolean
  extra: Record<string, Record<string, any>>
}
// listen: peers dial this endpoint on the standard port (no port is modelled on their side), so it cannot move to another port
const IFACES: { k: IfKey; label: string; side: 'DU' | 'CU-CP'; iface: string; port: number; name: string; hint: string; listen: boolean }[] = [
  { k: 'duF1', label: 'F1-C (DU side)', side: 'DU', iface: 'F1', port: 38473, name: 'NR_F1_DU', hint: 'The DU is the SCTP client towards the CU-CP; any free local port works.', listen: false },
  { k: 'cuF1', label: 'F1-C (CU-CP side)', side: 'CU-CP', iface: 'F1', port: 38472, name: 'NR_F1_CUCP', hint: 'The CU-CP listens on the F1AP port 38472.', listen: true },
  { k: 'ng', label: 'NG-C (to AMF)', side: 'CU-CP', iface: 'NG', port: 38412, name: 'NR_NG', hint: 'NGAP towards the AMF (AMF port 38412).', listen: false },
  { k: 'x2', label: 'X2-C (EN-DC, to eNodeB)', side: 'CU-CP', iface: 'X2', port: 36422, name: 'NR_X2', hint: 'The eNodeB connects to the gNodeB on X2AP port 36422.', listen: true },
  { k: 'xn', label: 'Xn-C (to other gNodeBs)', side: 'CU-CP', iface: 'XN', port: 38422, name: 'NR_XN', hint: 'XnAP port 38422. Optional.', listen: true },
]
const needNG = (m: Mode) => m !== 'NSA'
const needX2 = (m: Mode) => m !== 'SA'
const ifaceOn = (s: S, k: IfKey) => k === 'ng' ? needNG(s.mode) : k === 'x2' ? needX2(s.mode) : k === 'xn' ? s.xnOn : true
const upIfsFor = (m: Mode, xn: boolean) => [...(needNG(m) ? ['NG'] : []), ...(needX2(m) ? ['S1', 'X2'] : []), ...(xn ? ['XN'] : []), 'F1']
/** An AddressIPv4 the wizard creates (for example the gNodeB's own X2 address next to the eNodeB's). */
type NewAddr = { on: boolean; ifDn: string; id: string; cidr: string }
const NEW_ADDR = '__new'
const newAddrDn = (n: NewAddr) => `${n.ifDn},AddressIPv4=${n.id}`
/** The node's facts plus the planned address, so every address picker and check treats it like an existing one. */
function withNewAddr(f: Facts, s: S | null): Facts {
  const n = s?.newAddr
  if (!n?.on || !n.ifDn || !n.id) return f
  return { ...f, addr: [...f.addr, { dn: newAddrDn(n), attributes: { address: n.cidr, reservedBy: [], planned: true } }] }
}
/** Point every reference to one address at another (the planned address was renamed, moved or removed). */
function moveAddr(s: S, from: string, to: string): Partial<S> {
  const sctp = Object.fromEntries(Object.entries(s.sctp).map(([k, p]) => [k, p.mode === 'new' && p.addr === from ? { ...p, addr: to } : p])) as Record<IfKey, SctpPick>
  return { sctp, upAddr: s.upAddr === from ? to : s.upAddr, duUpAddr: s.duUpAddr === from ? to : s.duUpAddr }
}
const ipOf = (f: Facts | null, addrDn: string) => String(f?.addr.find((a) => a.dn === addrDn)?.attributes.address || '').split('/')[0]
const idOf = (dn: string) => dn.slice(dn.lastIndexOf('=') + 1)
const ip4 = (a: string) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0)
/** True when two address/prefix values are in the same subnet (the first one's prefix). */
function sameNet(a: string, b: string): boolean {
  const [ia, pa] = a.split('/'), [ib] = b.split('/')
  const bits = Number(pa ?? 32)
  if (!ia || !ib || !(bits >= 0 && bits <= 32)) return true
  const m = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return ((ip4(ia) & m) >>> 0) === ((ip4(ib) & m) >>> 0)
}
const nextId = (f: Facts, prefix: string) => { let i = 1; while (f.existing.has(`${prefix}=${i}`)) i++; return String(i) }
let saved: S | null = null

function defaults(f: Facts): S {
  const enb = f.enb?.attributes || {}
  const p = enb.eNodeBPlmnId || {}
  const mcc = p.mcc !== undefined ? String(p.mcc).padStart(3, '0') : '001'
  const mnc = p.mnc !== undefined ? String(p.mnc).padStart(p.mncLength || 2, '0') : '01'
  const du = f.nrFuncs.find((r) => r.dn.includes('GNBDUFunction='))
  const cucp = f.nrFuncs.find((r) => r.dn.includes('GNBCUCPFunction='))
  const cuup = f.nrFuncs.find((r) => r.dn.includes('GNBCUUPFunction='))
  const gNBId = du?.attributes.gNBId ?? cucp?.attributes.gNBId ?? (enb.eNBId ?? 1)
  const addr = enb.upIpAddressRef || f.addr[0]?.dn || ''
  const profile = f.profiles[0]?.dn || ''
  const sctp = Object.fromEntries(IFACES.map((x) => [x.k, { mode: 'new', dn: '', name: x.name, addr, port: x.port, profile }])) as Record<IfKey, SctpPick>
  // radio: first SEF with a fully supported NR band, then a free 20 MHz block at the top of that band
  const sef = f.sef.find((r) => sefNrBands(r).some((b) => b.full)) || f.sef[0]
  const s: S = {
    mode: 'SA', gNBId, gNBIdLength: du?.attributes.gNBIdLength ?? 22, mcc, mnc,
    duMo: du ? idOf(du.dn) : '1', cucpMo: cucp ? idOf(cucp.dn) : '1', cuupMo: cuup ? idOf(cuup.dn) : '1',
    gNBDUId: du?.attributes.gNBDUId ?? 1, gNBDUName: du?.attributes.gNBDUName || `gNB${gNBId}-DU`, gNBCUName: cucp?.attributes.gNBCUName || `gNB${gNBId}-CU`, userLabel: '',
    sctp, xnOn: false, cuIp: ipOf(f, addr), newAddr: { on: false, ifDn: parentDn(addr) || f.ifs[0]?.dn || '', id: 'NR', cidr: '' },
    upAddr: addr, upIfs: upIfsFor('SA', false), duUpOn: true, duUpAddr: addr,
    amfIp1: '', amfIp2: '', amfDefault: true,
    endcStage: true, anchors: [], x2Ip: ipOf(f, addr), endcFeature: false,
    sef: sef?.dn || '', scMo: nextId(f, `${ME},GNBDUFunction=${du ? idOf(du.dn) : '1'},NRSectorCarrier`), arfcnDL: null, arfcnUL: null, ulAuto: true, bw: 20, power: null, txDir: 'DL_AND_UL',
    cellMo: nextId(f, `${ME},GNBDUFunction=${du ? idOf(du.dn) : '1'},NRCellDU`), cellLocalId: 1, pci: 1, tac: f.lteCells[0]?.attributes.tac ?? 1, plmnList: [{ mcc, mnc }],
    ssbAuto: false, ssb: null, scs: 30, ssbPeriodicity: 20, tddPattern: null, tddSpecial: null, coexist: false, extra: {},
  }
  return { ...s, ...radioDefaults(s, f) }
}

/** LTE carriers on a sector equipment function, with their DL frequency range. */
function lteOnSef(f: Facts, sefDn: string) {
  return f.lteSc.filter((sc) => sc.attributes.sectorFunctionRef === sefDn).flatMap((sc) => {
    const cells = f.lteCells.filter((c) => (c.attributes.sectorCarrierRef || []).includes(sc.dn))
    return cells.map((c) => {
      const a = c.attributes
      const e = a.earfcndl ?? a.earfcn
      const m = e !== undefined && e !== null ? lteMHz(e) : null
      const bwM = (a.dlChannelBandwidth ?? a.channelBandwidth ?? 0) / 1000
      return { sc, cell: c, tdd: c.dn.includes('EUtranCellTDD'), f: m?.f ?? null, band: m?.band ?? null, bw: bwM, power: sc.attributes.configuredMaxTxPower ?? 0 }
    })
  })
}

function radioDefaults(s: S, f: Facts): Partial<S> {
  const sef = f.sef.find((r) => r.dn === s.sef)
  const bw = s.bw || 20
  const lte = lteOnSef(f, s.sef)
  const nb = sefNrBands(sef)
  const out: Partial<S> = {}
  for (const cand of [...nb.filter((b) => b.full), ...nb.filter((b) => !b.full)]) {
    const band = BANDS.find((b) => b.n === cand.n)
    if (!band) continue
    // top of the band first (furthest from LTE in the CBRS/C-band case), then bottom, then middle; on a round-MHz grid
    const grid = (x: number) => (x >= 3000 ? 3000 + Math.floor((x - 3000) / 3) * 3 : Math.floor(x * 10) / 10)
    const tries = [grid(band.dl[1] - bw / 2), grid(band.dl[0] + bw / 2 + 3), grid((band.dl[0] + band.dl[1]) / 2)]
    for (const fc0 of tries) {
      let a = mhzToArfcn(fc0)
      if (a < 600000) a -= a % 20
      else if (a < 2016667) a -= a % 2
      else if (a % 2 === 0) a -= 1
      const fc = arfcnToMHz(a)
      if (lte.some((l) => l.f !== null && Math.abs(l.f - fc) < (l.bw + bw) / 2)) continue
      const cls = bandClass(band)
      const scs = SCS_OF[cls]
      out.arfcnDL = a
      out.arfcnUL = ulFor(a, band)
      out.scs = scs
      out.ssb = suggestSsb(a, bw, scs)
      // align NR TDD with an LTE TDD carrier on the same radio
      const lt = lte.find((l) => l.tdd)
      if (band.duplex === 'TDD' && lt && lt.cell.attributes.subframeAssignment === 2 && LTE_SSF_TO_NR[lt.cell.attributes.specialSubframePattern]) {
        out.tddPattern = 'TDD_ULDL_PATTERN_01'
        out.tddSpecial = LTE_SSF_TO_NR[lt.cell.attributes.specialSubframePattern]
        out.coexist = true
      } else {
        out.tddPattern = null
        out.tddSpecial = null
        out.coexist = false
      }
      out.power = lte[0]?.power || null
      return out
    }
  }
  return out
}

// ===================================================================== plan
type Item = { key: string; step: number; title: string; op: 'create' | 'set'; dn: string; q: string; attrs: Record<string, any>; skip?: string; why?: string }
const clean = (a: Record<string, any>) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)))

function sctpDn(p: SctpPick) { return p.mode === 'existing' ? p.dn : `${ME},Transport=1,SctpEndpoint=${p.name}` }

type Smtc = { per: number; off: number; dur: number }
/** NRFrequency SMTC defaults from the model (periodicity / offset / duration): they are part of the frequency's RDN. */
function smtcDefaults(mom: Mom): Smtc {
  const d = (n: string, fb: number) => { const v = mom.cls('GNBCUCP:NRFrequency')?.attributes.find((a) => a.name === n)?.type.default; return v === undefined || v === null ? fb : Number(v) }
  return { per: d('smtcPeriodicity', 20), off: d('smtcOffset', 0), dur: d('smtcDuration', 5) }
}

/** The NRFrequency for an SSB: an existing one with the same SSB and SCS, else a new one named as the model requires:
 *  arfcnValueNRDl-smtcScs-smtcPeriodicity-smtcOffset-smtcDuration, or arfcnValueNRDl-smtcScs when NRNetwork.simpleNRFreqSmtc is true. */
function nrFrequency(f: Facts, nrNet: string, ssb: number | null, scs: number | null, smtc: Smtc): { dn: string; attrs: Record<string, any>; reuse: boolean } | null {
  if (ssb === null || !scs) return null
  const have = f.nrFreqs.find((r) => r.dn.startsWith(nrNet + ',') && Number(r.attributes.arfcnValueNRDl) === ssb && Number(r.attributes.smtcScs) === scs)
  if (have) return { dn: have.dn, attrs: {}, reuse: true }
  const simple = f.nrNets.find((r) => r.dn === nrNet)?.attributes.simpleNRFreqSmtc === true
  return simple
    ? { dn: `${nrNet},NRFrequency=${ssb}-${scs}`, attrs: { arfcnValueNRDl: ssb, smtcScs: scs }, reuse: false }
    : { dn: `${nrNet},NRFrequency=${ssb}-${scs}-${smtc.per}-${smtc.off}-${smtc.dur}`, reuse: false,
        attrs: { arfcnValueNRDl: ssb, smtcScs: scs, smtcPeriodicity: smtc.per, smtcOffset: smtc.off, smtcDuration: smtc.dur } }
}

function buildPlan(s: S, f: Facts, smtc: Smtc): Item[] {
  const items: Item[] = []
  const ex = (dn: string) => f.existing.has(dn)
  const add = (it: Item) => {
    const extra = s.extra[it.key] || {}
    items.push({ ...it, attrs: clean({ ...it.attrs, ...extra }), skip: it.skip ?? (it.op === 'create' && ex(it.dn) ? 'exists on the node: reused' : undefined) })
  }
  const du = `${ME},GNBDUFunction=${s.duMo}`
  const cucp = `${ME},GNBCUCPFunction=${s.cucpMo}`
  const cuup = `${ME},GNBCUUPFunction=${s.cuupMo}`
  const plmn = { mcc: s.mcc, mnc: s.mnc }
  const scs = s.scs
  const ssb = s.ssbAuto ? null : s.ssb
  const tdd = bandsAt(s.arfcnDL, s.bw).some((b) => b.duplex === 'TDD')

  // 2 · transport: a new address and new SCTP endpoints first (they are referenced below)
  if (s.newAddr?.on && s.newAddr.ifDn && s.newAddr.id)
    add({ key: 'addr', step: 2, title: 'New IPv4 address', op: 'create', dn: newAddrDn(s.newAddr), q: 'RtnL3InterfaceIPv4:AddressIPv4', attrs: { address: s.newAddr.cidr } })
  for (const x of IFACES) {
    const p = s.sctp[x.k]
    if (!ifaceOn(s, x.k) || p.mode !== 'new') continue
    add({ key: `sctp.${x.k}`, step: 2, title: `SCTP endpoint for ${x.label}`, op: 'create', dn: sctpDn(p), q: 'RtnSctp:SctpEndpoint',
      attrs: { localIpAddress: p.addr ? [p.addr] : [], portNumber: p.port, sctpProfile: p.profile } })
  }
  // 1 · gNodeB-DU
  const duEr = `${du},EndpointResource=1`
  add({ key: 'du', step: 1, title: 'gNodeB-DU function', op: 'create', dn: du, q: 'GNBDU:GNBDUFunction',
    attrs: { gNBId: s.gNBId, gNBIdLength: s.gNBIdLength, gNBDUId: s.gNBDUId, gNBDUName: s.gNBDUName, endpointResourceRef: duEr, userLabel: s.userLabel } })
  add({ key: 'du.er', step: 2, title: 'DU endpoint resource', op: 'create', dn: duEr, q: 'GNBDU:EndpointResource', attrs: {} })
  add({ key: 'du.lse', step: 2, title: 'DU F1-C local SCTP endpoint', op: 'create', dn: `${duEr},LocalSctpEndpoint=F1`, q: 'GNBDU:LocalSctpEndpoint',
    attrs: { interfaceUsed: 'F1', sctpEndpointRef: sctpDn(s.sctp.duF1) } })
  if (s.duUpOn) add({ key: 'du.lie', step: 2, title: 'DU F1-U local IP endpoint', op: 'create', dn: `${duEr},LocalIpEndpoint=F1`, q: 'GNBDU:LocalIpEndpoint',
    attrs: { addressRef: s.duUpAddr ? [s.duUpAddr] : [], interfaceList: ['F1'] } })
  add({ key: 'du.tp', step: 2, title: 'F1 termination point to the CU-CP', op: 'create', dn: `${du},TermPointToGNBCUCP=1`, q: 'GNBDU:TermPointToGNBCUCP',
    attrs: { ipv4Address: s.cuIp, administrativeState: 'LOCKED' } })
  // 4 · NR sector carrier
  const sc = `${du},NRSectorCarrier=${s.scMo}`
  add({ key: 'du.sc', step: 4, title: 'NR sector carrier', op: 'create', dn: sc, q: 'GNBDU:NRSectorCarrier',
    attrs: { arfcnDL: s.arfcnDL, arfcnUL: s.arfcnUL, bSChannelBwDL: s.bw, bSChannelBwUL: s.bw, configuredMaxTxPower: s.power, txDirection: s.txDir,
      sectorEquipmentFunctionRef: s.sef, administrativeState: 'LOCKED' } })
  // 5 · NR cell (DU)
  add({ key: 'du.cell', step: 5, title: 'NR cell (DU)', op: 'create', dn: `${du},NRCellDU=${s.cellMo}`, q: 'GNBDU:NRCellDU',
    attrs: { administrativeState: 'LOCKED', cellLocalId: s.cellLocalId, nRPCI: s.pci, nRTAC: s.tac, pLMNIdList: s.plmnList, nRSectorCarrierRef: [sc],
      ssbFrequency: s.ssbAuto ? 0 : s.ssb, subCarrierSpacing: scs, ssbSubCarrierSpacing: scs, ssbPeriodicity: s.ssbPeriodicity,
      secondaryCellOnly: s.mode === 'NSA',
      ...(tdd ? { tddUlDlPattern: s.tddPattern, tddSpecialSlotPattern: s.tddSpecial, nrLteCoexistence: s.coexist } : {}),
      userLabel: s.userLabel } })
  // 1 · gNodeB-CU-CP
  const cuEr = `${cucp},EndpointResource=1`
  add({ key: 'cucp', step: 1, title: 'gNodeB-CU-CP function', op: 'create', dn: cucp, q: 'GNBCUCP:GNBCUCPFunction',
    attrs: { gNBId: s.gNBId, gNBIdLength: s.gNBIdLength, pLMNId: plmn, gNBCUName: s.gNBCUName, endpointResourceRef: cuEr, userLabel: s.userLabel } })
  add({ key: 'cucp.er', step: 2, title: 'CU-CP endpoint resource', op: 'create', dn: cuEr, q: 'GNBCUCP:EndpointResource', attrs: {} })
  for (const x of IFACES.filter((i) => i.side === 'CU-CP' && ifaceOn(s, i.k))) {
    add({ key: `cucp.lse.${x.k}`, step: 2, title: `CU-CP ${x.label} local SCTP endpoint`, op: 'create', dn: `${cuEr},LocalSctpEndpoint=${x.iface}`, q: 'GNBCUCP:LocalSctpEndpoint',
      attrs: { interfaceUsed: x.iface, sctpEndpointRef: sctpDn(s.sctp[x.k]) } })
  }
  // 3 · core
  if (needNG(s.mode)) add({ key: 'cucp.amf', step: 3, title: 'NG termination point to the AMF', op: 'create', dn: `${cucp},TermPointToAmf=1`, q: 'GNBCUCP:TermPointToAmf',
    attrs: { ipv4Address1: s.amfIp1, ipv4Address2: s.amfIp2, defaultAmf: s.amfDefault, administrativeState: 'LOCKED' } })
  // 5 · NR frequency + NR cell (CU)
  const nrNet = `${cucp},NRNetwork=1`
  const fq = nrFrequency(f, nrNet, ssb, scs, smtc)
  const nrFreq = fq?.dn ?? null
  if (fq) {
    add({ key: 'cucp.net', step: 5, title: 'NR network', op: 'create', dn: nrNet, q: 'GNBCUCP:NRNetwork', attrs: {} })
    add({ key: 'cucp.freq', step: 5, title: 'NR frequency of the cell SSB', op: 'create', dn: fq.dn, q: 'GNBCUCP:NRFrequency', attrs: fq.attrs,
      ...(fq.reuse ? { skip: 'an NRFrequency with this SSB and SCS exists: reused' } : {}) })
  }
  add({ key: 'cucp.cell', step: 5, title: 'NR cell (CU-CP)', op: 'create', dn: `${cucp},NRCellCU=${s.cellMo}`, q: 'GNBCUCP:NRCellCU',
    attrs: { cellLocalId: s.cellLocalId, nRFrequencyRef: nrFreq, userLabel: s.userLabel } })
  // 1/2 · gNodeB-CU-UP
  const upEr = `${cuup},EndpointResource=1`
  add({ key: 'cuup', step: 1, title: 'gNodeB-CU-UP function', op: 'create', dn: cuup, q: 'GNBCUUP:GNBCUUPFunction',
    attrs: { gNBId: s.gNBId, gNBIdLength: s.gNBIdLength, pLMNIdList: [plmn], endpointResourceRef: upEr, userLabel: s.userLabel } })
  add({ key: 'cuup.er', step: 2, title: 'CU-UP endpoint resource', op: 'create', dn: upEr, q: 'GNBCUUP:EndpointResource', attrs: {} })
  add({ key: 'cuup.lie', step: 2, title: 'CU-UP local IP endpoint (user plane)', op: 'create', dn: `${upEr},LocalIpEndpoint=1`, q: 'GNBCUUP:LocalIpEndpoint',
    attrs: { addressRef: s.upAddr ? [s.upAddr] : [], interfaceList: s.upIfs } })
  // 3 · EN-DC, LTE side: the anchor eNodeB learns the gNodeB and its cell
  if (needX2(s.mode) && s.endcStage && f.enb && ssb !== null && scs) {
    const enb = f.enb.dn
    const gnet = `${enb},GUtraNetwork=1`
    const ssf = `${gnet},GUtranSyncSignalFrequency=${ssb}-${scs}`
    const band = bandsAt(s.arfcnDL, s.bw)[0]
    const ext = `${gnet},ExternalGNodeBFunction=${s.mcc}${s.mnc}-${s.gNBId}`
    const extCell = `${ext},ExternalGUtranCell=${s.gNBId}-${s.cellLocalId}`
    add({ key: 'lte.net', step: 3, title: 'G-UTRA network (LTE side)', op: 'create', dn: gnet, q: 'Lrat:GUtraNetwork', attrs: {} })
    add({ key: 'lte.ssf', step: 3, title: 'NR SSB frequency (LTE side)', op: 'create', dn: ssf, q: 'Lrat:GUtranSyncSignalFrequency',
      attrs: { arfcn: ssb, smtcScs: scs, band: band?.n } })
    add({ key: 'lte.ext', step: 3, title: 'External gNodeB (LTE side)', op: 'create', dn: ext, q: 'Lrat:ExternalGNodeBFunction',
      attrs: { gNodeBId: s.gNBId, gNodeBIdLength: s.gNBIdLength, gNodeBPlmnId: { mcc: Number(s.mcc), mnc: Number(s.mnc), mncLength: s.mnc.length } } })
    add({ key: 'lte.tp', step: 3, title: 'X2 termination point to the gNodeB', op: 'create', dn: `${ext},TermPointToGNB=1`, q: 'Lrat:TermPointToGNB',
      attrs: { ipAddress: s.x2Ip, administrativeState: 'LOCKED' } })
    add({ key: 'lte.cell', step: 3, title: 'External NR cell (LTE side)', op: 'create', dn: extCell, q: 'Lrat:ExternalGUtranCell',
      attrs: { localCellId: s.cellLocalId, physicalLayerCellIdGroup: s.pci === null ? null : Math.floor(s.pci / 3), physicalLayerSubCellId: s.pci === null ? null : s.pci % 3,
        gUtranSyncSignalFrequencyRef: ssf, nRTAC: s.tac, plmnIdList: [{ mcc: Number(s.mcc), mnc: Number(s.mnc), mncLength: s.mnc.length }] } })
    for (const cell of s.anchors) {
      const rel = `${cell},GUtranFreqRelation=${ssb}-${scs}`
      add({ key: `lte.rel.${cell}`, step: 3, title: `NR frequency relation of ${shortDn(cell).split(',').pop()}`, op: 'create', dn: rel, q: 'Lrat:GUtranFreqRelation', attrs: { gUtranSyncSignalFrequencyRef: ssf } })
      add({ key: `lte.crel.${cell}`, step: 3, title: `NR cell relation of ${shortDn(cell).split(',').pop()}`, op: 'create', dn: `${rel},GUtranCellRelation=${s.gNBId}-${s.cellLocalId}`, q: 'Lrat:GUtranCellRelation', attrs: { neighborCellRef: extCell } })
    }
  }
  const icf = f.lic.find((l) => /Intelligent Connectivity/.test(l.desc))
  if (needX2(s.mode) && s.endcFeature && icf && icf.featureState !== 'ACTIVATED') {
    add({ key: 'lte.feat', step: 3, title: 'Activate Basic Intelligent Connectivity (EN-DC)', op: 'set', dn: icf.dn, q: 'RcsLM:FeatureState', attrs: { featureState: 'ACTIVATED' } })
  }
  return items
}

// ===================================================================== checks
type Issue = { step: number; level: 'error' | 'warn' | 'info'; text: React.ReactNode; fix?: { label: string; step: number; patch: Partial<S> } }
function deepValidate(t: TypeDef | undefined, v: any, nillable: boolean, mom: Mom): string | null {
  if (!t) return null
  const e = validate(t, v, nillable)
  if (e || v === null || v === undefined) return e
  if (t.kind === 'struct' && typeof v === 'object') {
    for (const m of mom.structDef(t)?.members || []) {
      const e2 = deepValidate(m.type, v[m.name] ?? null, !m.mandatory, mom)
      if (e2) return `${m.name}: ${e2}`
    }
  }
  if (t.kind === 'sequence' && Array.isArray(v) && t.of) {
    for (let i = 0; i < v.length; i++) {
      const e2 = deepValidate(t.of, v[i], false, mom)
      if (e2) return `item ${i + 1}: ${e2}`
    }
  }
  return null
}
const refsOf = (t: TypeDef | undefined, v: any): string[] =>
  !t || v === null || v === undefined ? [] : t.kind === 'moRef' ? [String(v)] : t.kind === 'sequence' && t.of?.kind === 'moRef' && Array.isArray(v) ? v.map(String) : []

/** Model-driven checks of one plan item: mandatory, read-only, restricted, types/ranges. */
function checkItem(it: Item, mom: Mom) {
  const c = mom.cls(it.q)
  const errors: string[] = []
  if (!c) return { errors: [`class ${it.q} is not in the model`], mandatory: [] as AttrDef[], restricted: [] as AttrDef[] }
  const writable = c.attributes.filter((a) => !a.key && !a.readOnly)
  const mandatory = writable.filter((a) => a.mandatory)
  const restricted = writable.filter((a) => a.restricted)
  if (it.op === 'create') {
    for (const a of mandatory) {
      const v = it.attrs[a.name]
      if ((v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) && a.type.default === undefined) errors.push(`${a.name} is mandatory`)
    }
  }
  for (const [k, v] of Object.entries(it.attrs)) {
    const a = c.attributes.find((x) => x.name === k)
    if (!a) { errors.push(`${c.name} has no attribute ${k}`); continue }
    if (a.readOnly) errors.push(`${k} is read-only`)
    if (it.op === 'set' && a.restricted) errors.push(`${k} is restricted (only settable at creation)`)
    const e = deepValidate(a.type, v, !a.mandatory, mom)
    if (e) errors.push(`${k}: ${e}`)
  }
  return { errors, mandatory, restricted }
}

function computeIssues(s: S, f: Facts, plan: Item[], mom: Mom): Issue[] {
  const out: Issue[] = []
  const err = (step: number, text: React.ReactNode) => out.push({ step, level: 'error', text })
  const warn = (step: number, text: React.ReactNode) => out.push({ step, level: 'warn', text })
  const info = (step: number, text: React.ReactNode) => out.push({ step, level: 'info', text })
  const fixable = (level: Issue['level'], step: number, text: React.ReactNode, fix: Issue['fix']) => out.push({ step, level, text, fix })
  // An own address for the gNodeB: turn the planned address on and move these interfaces' new endpoints to it
  const ownAddr = (keys: IfKey[]): Issue['fix'] => {  // keys: the interfaces whose new endpoints move to it
    const n = { ...s.newAddr, on: true, ifDn: s.newAddr?.ifDn || parentDn(s.sctp.x2.addr) || f.ifs[0]?.dn || '', id: s.newAddr?.id || 'NR' }
    const dn = newAddrDn(n)
    const sctp = { ...s.sctp }
    for (const k of keys) sctp[k] = { ...sctp[k], mode: 'new', addr: dn }
    return { label: 'Give the gNodeB its own address', step: 2, patch: { newAddr: n, sctp, ...(keys.includes('x2') ? { x2Ip: n.cidr.split('/')[0] } : {}) } }
  }
  const live = plan.filter((i) => !i.skip)
  // model checks per item
  for (const it of live) for (const e of checkItem(it, mom).errors) err(it.step, <><span className="mono">{shortDn(it.dn)}</span>: {e}</>)
  // parent before child, and every reference resolvable
  const created = new Set<string>()
  for (const it of plan) {
    if (it.op === 'create') {
      const p = parentDn(it.dn)
      if (!it.skip && p !== ME && !f.existing.has(p) && !created.has(p)) err(it.step, <>Parent <span className="mono">{shortDn(p)}</span> of {shortDn(it.dn)} is neither on the node nor created earlier</>)
      created.add(it.dn)
    }
  }
  const known = (dn: string) => f.existing.has(dn) || created.has(dn) || f.sef.some((r) => r.dn === dn) || f.addr.some((r) => r.dn === dn) || f.sctp.some((r) => r.dn === dn) || f.profiles.some((r) => r.dn === dn) || f.lteCells.some((r) => r.dn === dn)
  for (const it of live) {
    const c = mom.cls(it.q)
    for (const [k, v] of Object.entries(it.attrs)) {
      const a = c?.attributes.find((x) => x.name === k)
      for (const r of refsOf(a?.type, v)) if (!known(r)) err(it.step, <><span className="mono">{shortDn(it.dn)}.{k}</span> refers to <span className="mono">{shortDn(r)}</span>, which does not exist</>)
    }
  }
  // 1 · identity
  if (s.gNBId !== null && s.gNBIdLength !== null && s.gNBId >= 2 ** s.gNBIdLength) err(1, `gNBId ${s.gNBId} does not fit in ${s.gNBIdLength} bits (max ${2 ** s.gNBIdLength - 1})`)
  if (!/^\d{3}$/.test(s.mcc)) err(1, 'MCC must be 3 digits')
  if (!/^\d{2,3}$/.test(s.mnc)) err(1, 'MNC must be 2 or 3 digits')
  for (const r of f.nrFuncs) info(1, <><span className="mono">{shortDn(r.dn)}</span> already exists: the wizard reuses it.</>)
  // 2 · transport
  const picks = IFACES.filter((x) => ifaceOn(s, x.k)).map((x) => ({ x, p: s.sctp[x.k], dn: sctpDn(s.sctp[x.k]) }))
  const cuPicks = picks.filter((p) => p.x.side === 'CU-CP')
  for (let i = 0; i < cuPicks.length; i++) for (let j = i + 1; j < cuPicks.length; j++) if (cuPicks[i].dn === cuPicks[j].dn)
    err(2, `${cuPicks[i].x.label} and ${cuPicks[j].x.label} use the same SCTP endpoint: each CU-CP interface needs its own (model: x2SctpEndPointRef/LocalSctpEndpoint dependencies)`)
  const duP = picks.find((p) => p.x.k === 'duF1'), cuP = picks.find((p) => p.x.k === 'cuF1')
  if (duP && cuP && duP.dn === cuP.dn) err(2, 'DU and CU-CP F1 use the same SCTP endpoint: give each side its own')
  const bound: { addr: string; port: number; who: string }[] = f.sctp.map((r) => ({ addr: (r.attributes.localIpAddress || [])[0], port: r.attributes.portNumber, who: shortDn(r.dn) }))
  for (const { x, p, dn } of picks) {
    if (p.mode === 'existing') {
      if (!p.dn) { err(2, `${x.label}: pick an SCTP endpoint`); continue }
      const r = f.sctp.find((y) => y.dn === p.dn)
      const used = (r?.attributes.reservedBy || []) as string[]
      if (used.length) warn(2, <>{x.label}: <span className="mono">{shortDn(p.dn)}</span> is already used by {used.map(shortDn).join(', ')}. Sharing an SCTP endpoint between the eNodeB and the gNodeB is not a supported setup.</>)
    } else {
      if (!/^[A-Za-z0-9_\-.]+$/.test(p.name)) err(2, `${x.label}: invalid SCTP endpoint name`)
      if (p.mode === 'new' && f.existing.has(dn)) err(2, `${x.label}: ${shortDn(dn)} already exists. Pick it as existing or choose another name`)
      const clash = bound.find((b) => b.addr === p.addr && b.port === p.port)
      if (clash) {
        const text = <>{x.label}: port {p.port} on <span className="mono">{ipOf(f, p.addr)}</span> is already bound by <span className="mono">{clash.who}</span></>
        if (x.listen && p.port === x.port) fixable('error', 2, <>{text}. Peers reach this endpoint on port {x.port}, so it needs another address.</>, ownAddr([x.k]))
        else {
          let free = (p.port ?? x.port) + 1
          while (bound.some((b) => b.addr === p.addr && b.port === free)) free++
          fixable('error', 2, text, { label: `Use port ${free}`, step: 2, patch: { sctp: { ...s.sctp, [x.k]: { ...p, port: free } } } })
        }
      }
      bound.push({ addr: p.addr, port: p.port ?? -1, who: `new ${p.name}` })
    }
  }
  const newNames = picks.filter((p) => p.p.mode === 'new').map((p) => p.p.name)
  if (new Set(newNames).size !== newNames.length) err(2, 'Two new SCTP endpoints have the same name')
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s.cuIp)) err(2, 'F1: CU-CP IPv4 address is not a valid address')
  else if (cuP && s.cuIp !== ipOf(f, cuP.p.mode === 'new' ? cuP.p.addr : (f.sctp.find((r) => r.dn === cuP.p.dn)?.attributes.localIpAddress || [])[0]))
    warn(2, 'F1: the CU-CP address the DU connects to differs from the address of the CU-CP F1 SCTP endpoint')
  if (!s.upIfs.length) err(2, 'CU-UP: choose at least one user-plane interface')
  const na = s.newAddr
  if (na?.on) {
    const ip = na.cidr.split('/')[0]
    const others = f.addr.filter((r) => !r.attributes.planned)
    if (!/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(na.cidr) || ip.split('.').some((o) => Number(o) > 255) || Number(na.cidr.split('/')[1]) > 32)
      err(2, 'New address: enter it as address/prefix length, for example 10.0.2.56/24')
    else if (others.some((r) => String(r.attributes.address || r.attributes.usedAddress || '').split('/')[0] === ip))
      err(2, <>New address: <span className="mono">{ip}</span> is already configured on the node</>)
    else {
      const sib = others.find((r) => parentDn(r.dn) === na.ifDn)
      if (sib && !sameNet(String(sib.attributes.address || ''), na.cidr))
        warn(2, <>New address: <span className="mono">{na.cidr}</span> is outside the subnet of <span className="mono">{String(sib.attributes.address)}</span> on the same interface. The router needs a route for it.</>)
    }
    if (!/^[A-Za-z0-9_\-.]+$/.test(na.id)) err(2, 'New address: invalid AddressIPv4 id')
    else if (f.existing.has(newAddrDn(na))) err(2, <>New address: <span className="mono">{shortDn(newAddrDn(na))}</span> already exists</>)
    if (!f.ifs.some((r) => r.dn === na.ifDn)) err(2, 'New address: pick the interface it goes on')
    const users = [...IFACES.filter((x) => ifaceOn(s, x.k) && s.sctp[x.k].mode === 'new' && s.sctp[x.k].addr === newAddrDn(na)).map((x) => x.label),
      ...(s.upAddr === newAddrDn(na) ? ['CU-UP'] : []), ...(s.duUpOn && s.duUpAddr === newAddrDn(na) ? ['DU F1-U'] : [])]
    if (!users.length) warn(2, 'New address: nothing uses it yet. Pick it as the local address of an endpoint, or remove it.')
  }
  if (f.addr.length === 1) info(2, <>Only one IPv4 address exists (<span className="mono">{ipOf(f, f.addr[0].dn)}</span>, also used by {((f.addr[0].attributes.reservedBy || []) as string[]).map((d) => shortDn(d).split(',').pop()).join(', ')}). NR endpoints on it need ports that LTE does not use; X2 for EN-DC needs its own address (New address… in the address list).</>)
  // 3 · core / EN-DC
  if (needNG(s.mode) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(s.amfIp1)) err(3, 'AMF: primary IPv4 address required (SA needs an AMF)')
  if (needX2(s.mode)) {
    const x2 = picks.find((p) => p.x.k === 'x2')
    const enbSctp = f.enb?.attributes.sctpRef
    const enbAddr = (f.sctp.find((r) => r.dn === enbSctp)?.attributes.localIpAddress || [])[0]
    const x2Addr = x2 ? (x2.p.mode === 'new' ? x2.p.addr : (f.sctp.find((r) => r.dn === x2.p.dn)?.attributes.localIpAddress || [])[0]) : null
    // TermPointToGNB has an address but no port: the eNodeB always dials X2AP port 36422
    const x2Port = x2 ? (x2.p.mode === 'new' ? x2.p.port : f.sctp.find((r) => r.dn === x2.p.dn)?.attributes.portNumber) : null
    if (x2 && x2Addr && x2Port !== 36422) {
      const taken = f.sctp.some((r) => (r.attributes.localIpAddress || [])[0] === x2Addr && r.attributes.portNumber === 36422)
      const why = <>EN-DC X2: the gNodeB X2 endpoint listens on port {x2Port ?? '?'}, but an eNodeB reaches a gNodeB on X2AP port 36422 (TermPointToGNB has no port), so EN-DC will not set up.</>
      if (taken || x2.p.mode !== 'new') fixable('warn', 3, <>{why} {taken ? <>Port 36422 on <span className="mono">{ipOf(f, x2Addr)}</span> is taken{x2Addr === enbAddr ? ' by the eNodeB' : ''}: give the gNodeB its own address.</> : null}</>, ownAddr(['x2']))
      else fixable('warn', 3, why, { label: 'Use port 36422', step: 2, patch: { sctp: { ...s.sctp, x2: { ...x2.p, port: 36422 } } } })
    }
    if (s.endcStage && s.ssbAuto) warn(3, 'EN-DC LTE-side MOs need the SSB frequency: they are skipped while the SSB is auto-selected. Set them later from ssbFrequencyAutoSelected.')
    if (s.endcStage && !s.anchors.length) warn(3, 'EN-DC: no LTE anchor cell selected, so no GUtranFreqRelation will be created')
    if (s.endcStage && !/^\d{1,3}(\.\d{1,3}){3}$/.test(s.x2Ip)) err(3, 'EN-DC: gNodeB X2 IPv4 address required')
    const icf = f.lic.find((l) => /Intelligent Connectivity/.test(l.desc))
    if (icf && icf.featureState !== 'ACTIVATED' && !s.endcFeature) warn(3, `EN-DC needs Basic Intelligent Connectivity (${icf.key}) activated on the eNodeB. It is ${icf.featureState}.`)
    if (!icf) warn(3, 'Basic Intelligent Connectivity (EN-DC) is not in the licence file')
  }
  // 4 · radio
  const sef = f.sef.find((r) => r.dn === s.sef)
  const bandsHere = bandsAt(s.arfcnDL, s.bw)
  if (!sef) err(4, 'Pick a sector equipment function (radio)')
  if (s.arfcnDL !== null) {
    const rule = arfcnRule(s.arfcnDL, bandsHere)
    if (rule) err(4, `ARFCN DL ${s.arfcnDL}: ${rule}`)
    if (s.arfcnUL !== null) { const r2 = arfcnRule(s.arfcnUL, bandsHere); if (r2) err(4, `ARFCN UL ${s.arfcnUL}: ${r2}`) }
    if (!bandsHere.length) warn(4, `${r3(arfcnToMHz(s.arfcnDL))} MHz ± ${(s.bw || 0) / 2} MHz is not inside a known NR band`)
    const sefB = sefNrBands(sef)
    const ok = bandsHere.filter((b) => sefB.some((x) => x.n === b.n))
    if (sef && bandsHere.length && !ok.length) err(4, `The radio of ${shortDn(s.sef)} supports ${sefB.map((b) => 'n' + b.n).join(', ') || 'no NR band'}, not ${bandsHere.map((b) => 'n' + b.n).join('/')}`)
    else if (ok.length && ok.every((b) => !sefB.find((x) => x.n === b.n)?.full)) warn(4, `The radio supports ${ok.map((b) => 'n' + b.n).join('/')} only partially: check the frequency range of the radio unit`)
    const lte = lteOnSef(f, s.sef)
    const fc = arfcnToMHz(s.arfcnDL)
    for (const l of lte) if (l.f !== null && Math.abs(l.f - fc) < (l.bw + (s.bw || 0)) / 2) err(4, `The NR carrier (${r3(fc - (s.bw || 0) / 2)}–${r3(fc + (s.bw || 0) / 2)} MHz) overlaps the LTE carrier of ${shortDn(l.cell.dn).split(',').pop()} (${r3(l.f - l.bw / 2)}–${r3(l.f + l.bw / 2)} MHz) on the same radio`)
    if (bandsHere[0] && s.scs !== SCS_OF[bandClass(bandsHere[0])]) err(5, `subCarrierSpacing must be ${SCS_OF[bandClass(bandsHere[0])]} kHz for a ${bandClass(bandsHere[0])} cell (model dependency)`)
    if (s.scs === 15 && (s.bw || 0) > 50) err(4, 'With 15 kHz SCS the channel bandwidth is at most 50 MHz')
  }
  if (sef) {
    const lte = lteOnSef(f, s.sef)
    if (lte.length) {
      const mm = f.lic.filter((l) => /Mixed Mode Radio/.test(l.desc))
      warn(4, <>Mixed mode: this radio already carries LTE ({lte.map((l) => shortDn(l.cell.dn).split(',').pop()).join(', ')}). An NR carrier on the same
        radio needs the mixed-mode features{mm.length ? <> (now {mm.map((l) => `${l.key} ${l.featureState?.toLowerCase()}`).join(', ')})</> : null}. Do not set
        <span className="mono"> mixedModeRadio</span>: that attribute is for a radio shared between two nodes.</>)
      const used = lte.reduce((a, l) => a + (l.power || 0), 0)
      const hw = sef.attributes.availableHwOutputPower
      if (hw && s.power !== null && used + s.power > hw) err(4, `Power budget: LTE ${used / 1000} W + NR ${s.power / 1000} W exceeds the ${hw / 1000} W available on the radio`)
    }
    if (sef.attributes.operationalState !== 'ENABLED') warn(4, `${shortDn(s.sef)} is ${sef.attributes.operationalState}`)
  }
  // 5 · cell
  if (s.gNBIdLength !== null && s.cellLocalId !== null && s.cellLocalId >= 2 ** (36 - s.gNBIdLength)) err(5, `cellLocalId must be below ${2 ** (36 - s.gNBIdLength)} with a ${s.gNBIdLength}-bit gNBId`)
  if (!s.ssbAuto && s.ssb !== null && s.arfcnDL !== null) {
    const fc = arfcnToMHz(s.arfcnDL)
    const mod = fc >= 3000 ? 2 : s.scs === 15 ? 3 : 6
    if ((((s.arfcnDL - s.ssb) % mod) + mod) % mod !== 0) err(5, `(arfcnDL − ssbFrequency) mod ${mod} must be 0 (model dependency)`)
    const half = (240 * (s.scs || 30)) / 2000
    if (Math.abs(arfcnToMHz(s.ssb) - fc) + half > (s.bw || 0) / 2) err(5, 'The SSB does not fit inside the channel bandwidth')
  }
  if (!s.ssbAuto && s.ssb === null) err(5, 'SSB frequency required (or choose automatic)')
  if (s.ssbAuto) warn(5, 'SSB automatic: the NRFrequency (and NRCellCU.nRFrequencyRef) is not created, because it must match the SSB the node selects')
  if (bandsHere.some((b) => b.duplex === 'TDD')) {
    const p = s.tddPattern || 'TDD_ULDL_PATTERN_00', sp = s.tddSpecial || 'TDD_SPECIAL_SLOT_PATTERN_00'
    const allowed: Record<string, string[]> = {
      TDD_ULDL_PATTERN_00: ['00', '01', '02'], TDD_ULDL_PATTERN_01: ['01', '03', '04', '05'], TDD_ULDL_PATTERN_02: ['00', '01', '02'], TDD_ULDL_PATTERN_03: ['00', '01', '02'], TDD_ULDL_PATTERN_04: ['03'],
    }
    if (allowed[p] && !allowed[p].includes(sp.slice(-2))) err(5, `${p} does not allow ${sp} (model dependency)`)
    if (s.coexist && !((p === 'TDD_ULDL_PATTERN_01' && ['01', '03', '04', '05'].includes(sp.slice(-2))) || (p === 'TDD_ULDL_PATTERN_04' && sp.endsWith('03'))))
      err(5, 'nrLteCoexistence=true needs TDD_ULDL_PATTERN_01 (special 01/03/04/05) or TDD_ULDL_PATTERN_04 (special 03)')
    const lt = lteOnSef(f, s.sef).find((l) => l.tdd)
    if (lt && !s.coexist) warn(5, `The LTE TDD cell ${shortDn(lt.cell.dn).split(',').pop()} shares this radio: NR TDD must be frame-aligned with it (pattern 01 + special matching SSF ${lt.cell.attributes.specialSubframePattern}, nrLteCoexistence=true)`)
  }
  if (!s.plmnList.length) err(5, 'The cell needs at least one PLMN')
  // licences
  if (!f.lic.some((l) => l.kind === 'capacity')) warn(6, 'No NR capacity keys in the licence file: the cell will not come into service until NR licences are installed')
  return out
}

// ===================================================================== small UI pieces
const firstLine = (d?: string) => (d || '').split('\n')[0].replace(/\s+/g, ' ').slice(0, 160)
function AttrField({ q: cq, attr, value, onChange, label, hint, disabled, error }: {
  q: string; attr: string; value: any; onChange: (v: any) => void; label?: React.ReactNode; hint?: React.ReactNode; disabled?: boolean; error?: string | null
}) {
  const mom = useMom()
  const def = mom.cls(cq)?.attributes.find((a) => a.name === attr)
  const t = def?.type
  const singles = t?.kind === 'int' && !!t.ranges?.length && t.ranges.every(([a, b]) => a !== null && a === b) && t.ranges.length <= 24
  // NumEd/StrEd show their own range errors; structs and sequences are checked here
  const own = t && (t.kind === 'struct' || t.kind === 'sequence' || (def?.mandatory && (value === null || value === undefined || value === ''))) ? deepValidate(t, value, !def?.mandatory, mom) : null
  const e = error || own
  return (
    <div className={`field nrw-field ${e ? 'bad' : ''}`}>
      <label title={def?.description}>
        <span>{label || attr}</span>
        {label && <span className="attr-name faint" style={{ marginLeft: 6 }}>{attr}</span>}
        {def && <span className="flags">{def.mandatory && <span className="flag m" title="mandatory">M</span>}{def.restricted && <span className="flag r" title="restricted: only settable when the MO is created">R</span>}</span>}
      </label>
      {!t ? <span className="faint small">not in the model</span> : disabled ? (
        <div className="nrw-ro"><ValueView value={value} type={t} /></div>
      ) : singles ? (
        <select value={value ?? ''} onChange={(ev) => onChange(ev.target.value === '' ? null : Number(ev.target.value))} style={{ width: 180 }}>
          {(!def?.mandatory || value === null || value === undefined) && <option value="">{t.default !== undefined ? `default (${t.default})` : '(unset)'}</option>}
          {t.ranges!.map(([a]) => <option key={a!} value={a!}>{a}{t.unit ? ` ${t.unit}` : ''}</option>)}
        </select>
      ) : (
        <RefCtx.Provider value={{ ownerCls: cq, attr, desc: def?.description }}>
          <ValueEditor type={t} value={value ?? null} nillable={!def?.mandatory} onChange={onChange} />
        </RefCtx.Provider>
      )}
      {e ? <span className="err">{e}</span> : <span className="hint">{hint ?? firstLine(def?.description)}{t && !hint && !['int', 'float', 'enum'].includes(t.kind) ? <span className="faint"> · {typeLabel(t)}{t.default !== undefined ? ` · default ${t.default}` : ''}</span> : null}</span>}
    </div>
  )
}

function Plain({ label, value, onChange, hint, error, placeholder, mono = true, width }: { label: React.ReactNode; value: string; onChange: (v: string) => void; hint?: React.ReactNode; error?: string | null; placeholder?: string; mono?: boolean; width?: number }) {
  return (
    <div className={`field nrw-field ${error ? 'bad' : ''}`}>
      <label>{label}</label>
      <input className={`${mono ? 'mono' : ''} ${error ? 'invalid' : ''}`} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} style={width ? { width } : undefined} />
      {error ? <span className="err">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
    </div>
  )
}

function Choice<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: { v: T; title: string; sub: React.ReactNode }[] }) {
  return (
    <div className="nrw-choices" role="radiogroup">
      {options.map((o) => (
        <button key={o.v} type="button" role="radio" aria-checked={value === o.v} className={`nrw-choice ${value === o.v ? 'on' : ''}`} onClick={() => onChange(o.v)}>
          <span className="nrw-radio" aria-hidden="true" />
          <span className="stack" style={{ gap: 2 }}><b>{o.title}</b><span className="small muted">{o.sub}</span></span>
        </button>
      ))}
    </div>
  )
}

/** Model view of the MOs a step creates: mandatory / restricted attributes and extra attributes via ValueEditor. */
function ModelPanel({ items, s, set }: { items: Item[]; s: S; set: (p: Partial<S>) => void }) {
  const mom = useMom()
  const [open, setOpen] = useState<string | null>(null)
  if (!items.length) return null
  return (
    <div className="nrw-model">
      <div className="nrw-model-head"><I.model /> <b>Model view</b> <span className="faint small">mandatory (M) and restricted (R) attributes of the MOs this step creates. Add any other attribute here.</span></div>
      {items.map((it) => {
        const c = mom.cls(it.q)
        const chk = checkItem(it, mom)
        const extra = s.extra[it.key] || {}
        const setExtra = (e: Record<string, any>) => set({ extra: { ...s.extra, [it.key]: e } })
        const addable = (c?.attributes || []).filter((a) => !a.key && !a.readOnly && !a.deprecated && !(a.name in it.attrs) && !(a.name in extra))
        const isOpen = open === it.key
        return (
          <div key={it.key} className={`nrw-mo ${it.skip ? 'skip' : ''}`}>
            <button type="button" className="nrw-mo-head" onClick={() => setOpen(isOpen ? null : it.key)} aria-expanded={isOpen}>
              <I.chevron className={`nrw-chev ${isOpen ? 'open' : ''}`} />
              <span className="badge">{it.op}</span>
              <span className="mono small grow ellipsis" title={it.dn}>{shortDn(it.dn)}</span>
              {it.skip ? <span className="faint small">{it.skip}</span> : chk.errors.length ? <span className="st critical"><I.alertOct />{chk.errors.length}</span> : <span className="st good"><I.checkCircle />model OK</span>}
            </button>
            {isOpen && (
              <div className="nrw-mo-body">
                <div className="small muted">{c?.name} <span className="faint">({it.q})</span>: {firstLine(c?.description)}</div>
                <div className="nrw-attr-groups">
                  <div><div className="faint small">Mandatory</div>{chk.mandatory.length ? chk.mandatory.map((a) => (
                    <div key={a.name} className="row nowrap small"><span className={`st ${it.attrs[a.name] !== undefined || a.type.default !== undefined ? 'good' : 'critical'}`}>{it.attrs[a.name] !== undefined || a.type.default !== undefined ? <I.check /> : <I.x />}</span><span className="attr-name">{a.name}</span>
                      <span className="faint">{it.attrs[a.name] !== undefined ? <ValueView value={it.attrs[a.name]} compact /> : a.type.default !== undefined ? `default ${a.type.default}` : 'missing'}</span></div>
                  )) : <span className="faint small">none</span>}</div>
                  <div><div className="faint small">Restricted (only settable now)</div>{chk.restricted.length ? chk.restricted.map((a) => (
                    <div key={a.name} className="row nowrap small"><span className="flag r">R</span><span className="attr-name">{a.name}</span>
                      <span className="faint">{it.attrs[a.name] !== undefined ? <ValueView value={it.attrs[a.name]} compact /> : a.type.default !== undefined ? `default ${a.type.default}` : 'unset'}</span></div>
                  )) : <span className="faint small">none</span>}</div>
                </div>
                {chk.errors.length > 0 && <div className="nrw-errs">{chk.errors.map((e, i) => <div key={i} className="small" style={{ color: 'var(--critical)' }}>{e}</div>)}</div>}
                {Object.entries(extra).map(([k, v]) => {
                  const a = c?.attributes.find((x) => x.name === k)
                  return (
                    <div key={k} className="nrw-extra">
                      <div className="row nowrap" style={{ justifyContent: 'space-between' }}>
                        <span className="attr-name">{k}{a?.restricted && <span className="flags"><span className="flag r">R</span></span>}</span>
                        <button className="btn ghost sm icon" aria-label={`Remove ${k}`} title="Remove" onClick={() => { const n = { ...extra }; delete n[k]; setExtra(n) }}><I.trash /></button>
                      </div>
                      {a && (
                        <RefCtx.Provider value={{ ownerCls: it.q, ownerDn: it.dn, attr: k, desc: a.description }}>
                          <ValueEditor type={a.type} value={v} nillable={!a.mandatory} onChange={(nv) => setExtra({ ...extra, [k]: nv })} />
                        </RefCtx.Provider>
                      )}
                      {a?.description && <span className="hint small faint">{firstLine(a.description)}</span>}
                    </div>
                  )
                })}
                {!it.skip && addable.length > 0 && (
                  <select className="input-sm" value="" aria-label="Add attribute" style={{ width: 'auto', alignSelf: 'flex-start' }}
                    onChange={(e) => { const a = c!.attributes.find((x) => x.name === e.target.value); if (a) setExtra({ ...extra, [a.name]: defaultFor(a.type, mom) }) }}>
                    <option value="">+ Add attribute… ({addable.length})</option>
                    {addable.map((a) => <option key={a.name} value={a.name}>{a.name}{a.restricted ? ' (R)' : ''} · {typeLabel(a.type)}</option>)}
                  </select>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

const pickLabel = (r: Row, f: Facts) => {
  const a = r.attributes
  const ip = ipOf(f, (a.localIpAddress || [])[0])
  const used = (a.reservedBy || []).length
  return `${idOf(r.dn)} · ${ip || '?'}:${a.portNumber}${used ? ` · used by ${(a.reservedBy as string[]).map((d) => idOf(d)).join(', ')}` : ''}`
}
const addrLabel = (r: Row, f: Facts) => {
  const ifDn = parentDn(r.dn)
  const itf = f.ifs.find((x) => x.dn === ifDn)?.attributes
  return `${r.attributes.planned ? `new: ${r.attributes.address || 'address not set'}` : r.attributes.address || r.attributes.usedAddress || '?'} · ${shortDn(ifDn).replace('Transport=1,', '').replace('Router=', '').replace(',InterfaceIPv4=', ' / if ')}${itf?.encapsulation ? ` · ${shortDn(itf.encapsulation).split(',').pop()}` : ''}`
}

// ===================================================================== steps
const STEPS = ['gNodeB identity', 'Transport', 'Core & EN-DC', 'Radio', 'Cell', 'Review']

type StepProps = { s: S; set: (p: Partial<S>) => void; f: Facts; plan: Item[]; issues: Issue[] }

function StepIdentity({ s, set, f, plan }: StepProps) {
  const existing = (k: string) => f.nrFuncs.find((r) => r.dn.includes(k))
  return (
    <div className="stack">
      <Choice<Mode> value={s.mode} onChange={(m) => set({ mode: m, upIfs: upIfsFor(m, s.xnOn) })} options={[
        { v: 'SA', title: 'Standalone (SA)', sub: 'NR cell with its own 5G core (AMF over NG). UEs camp on NR.' },
        { v: 'NSA', title: 'Non-standalone (EN-DC)', sub: 'An LTE cell anchors the UE, NR adds capacity over X2. The NR cell is secondary only.' },
        { v: 'SA_NSA', title: 'SA + EN-DC', sub: 'Both: NG to the AMF and X2 to the LTE anchor.' },
      ]} />
      <div className="form-grid">
        <AttrField q="GNBDU:GNBDUFunction" attr="gNBId" label="gNodeB id" value={s.gNBId} onChange={(v) => set({ gNBId: v })} disabled={!!existing('GNBDUFunction=')} hint={f.enb ? `Default: the eNodeB id (${f.enb.attributes.eNBId}). Used by DU, CU-CP and CU-UP.` : undefined} />
        <AttrField q="GNBDU:GNBDUFunction" attr="gNBIdLength" label="gNodeB id length" value={s.gNBIdLength} onChange={(v) => set({ gNBIdLength: v })} disabled={!!existing('GNBDUFunction=')}
          hint={s.gNBIdLength ? `NCI = gNBId · 2^${36 - s.gNBIdLength} + cellLocalId` : undefined} />
        <Plain label="PLMN MCC" value={s.mcc} onChange={(v) => set({ mcc: v.trim(), plmnList: s.plmnList.map((p, i) => (i === 0 ? { ...p, mcc: v.trim() } : p)) })} error={/^\d{3}$/.test(s.mcc) ? null : '3 digits'} hint="PLMNId.mcc (string, 3 digits)" width={120} />
        <Plain label="PLMN MNC" value={s.mnc} onChange={(v) => set({ mnc: v.trim(), plmnList: s.plmnList.map((p, i) => (i === 0 ? { ...p, mnc: v.trim() } : p)) })} error={/^\d{2,3}$/.test(s.mnc) ? null : '2 or 3 digits'} hint={f.enb ? `eNodeB PLMN: ${f.enb.attributes.eNodeBPlmnId?.mcc}-${String(f.enb.attributes.eNodeBPlmnId?.mnc).padStart(f.enb.attributes.eNodeBPlmnId?.mncLength || 2, '0')}` : 'PLMNId.mnc'} width={120} />
      </div>
      <h3 className="nrw-h">gNodeB-DU</h3>
      <div className="form-grid">
        <Plain label="GNBDUFunction id (RDN)" value={s.duMo} onChange={(v) => set({ duMo: v })} hint={existing('GNBDUFunction=') ? 'existing: reused' : 'value of the RDN'} width={120} />
        <AttrField q="GNBDU:GNBDUFunction" attr="gNBDUId" label="DU id" value={s.gNBDUId} onChange={(v) => set({ gNBDUId: v })} disabled={!!existing('GNBDUFunction=')} />
        <AttrField q="GNBDU:GNBDUFunction" attr="gNBDUName" label="DU name" value={s.gNBDUName} onChange={(v) => set({ gNBDUName: v })} />
      </div>
      <h3 className="nrw-h">gNodeB-CU-CP and CU-UP</h3>
      <div className="form-grid">
        <Plain label="GNBCUCPFunction id" value={s.cucpMo} onChange={(v) => set({ cucpMo: v })} width={120} />
        <Plain label="GNBCUUPFunction id" value={s.cuupMo} onChange={(v) => set({ cuupMo: v })} width={120} />
        <AttrField q="GNBCUCP:GNBCUCPFunction" attr="gNBCUName" label="CU name" value={s.gNBCUName} onChange={(v) => set({ gNBCUName: v })} />
        <AttrField q="GNBDU:GNBDUFunction" attr="userLabel" label="User label (all new MOs)" value={s.userLabel || null} onChange={(v) => set({ userLabel: v || '' })} />
      </div>
      <ModelPanel items={plan.filter((i) => i.step === 1)} s={s} set={set} />
      <NrLicencePanel compact mode={s.mode} />
    </div>
  )
}

/** Address picker: the node's addresses, the planned one, and "New address…" to plan one. */
function AddrSelect({ value, onPick, s, set, f, label }: { value: string; onPick: (dn: string) => void; s: S; set: (p: Partial<S>) => void; f: Facts; label?: string }) {
  const pick = (v: string) => {
    if (v !== NEW_ADDR) return onPick(v)
    const n = { ...s.newAddr, on: true, ifDn: s.newAddr.ifDn || parentDn(value) || f.ifs[0]?.dn || '', id: s.newAddr.id || 'NR' }
    set({ newAddr: n })
    onPick(newAddrDn(n))
  }
  return (
    <select value={value} onChange={(e) => pick(e.target.value)} aria-label={label}>
      {f.addr.map((r) => <option key={r.dn} value={r.dn}>{addrLabel(r, f)}</option>)}
      {!s.newAddr.on && <option value={NEW_ADDR}>New address on an interface…</option>}
    </select>
  )
}

/** The AddressIPv4 the wizard creates: interface, address/prefix and id. Renaming or moving it re-points its users. */
function NewAddrEditor({ s, set, f }: { s: S; set: (p: Partial<S>) => void; f: Facts }) {
  const n = s.newAddr
  const dn = newAddrDn(n)
  const ipFor = (k: IfKey, cidr: string, at: string) => (s.sctp[k].mode === 'new' && s.sctp[k].addr === at ? cidr.split('/')[0] : null)
  const upd = (p: Partial<NewAddr>) => {
    const nn = { ...n, ...p }
    const to = newAddrDn(nn)
    const moved = to !== dn ? moveAddr(s, dn, to) : {}
    const cuIp = ipFor('cuF1', nn.cidr, dn), x2Ip = ipFor('x2', nn.cidr, dn)
    set({ newAddr: nn, ...moved, ...(cuIp !== null ? { cuIp } : {}), ...(x2Ip !== null ? { x2Ip } : {}) })
  }
  const remove = () => {
    const back = f.addr.find((r) => !r.attributes.planned)?.dn || ''
    const ip = ipOf(f, back)
    set({ newAddr: { ...n, on: false }, ...moveAddr(s, dn, back), ...(ipFor('cuF1', '', dn) !== null ? { cuIp: ip } : {}), ...(ipFor('x2', '', dn) !== null ? { x2Ip: ip } : {}) })
  }
  // suggestion: the next free address in the subnet of an existing address on the same interface
  const sib = f.addr.find((r) => !r.attributes.planned && parentDn(r.dn) === n.ifDn && r.attributes.address)
  let hint = 'address/prefix length. It must be free on the network, and the next hop must reach it.'
  if (sib && !n.cidr) {
    const [ip, len] = String(sib.attributes.address).split('/')
    const used = new Set(f.addr.map((r) => String(r.attributes.address || r.attributes.usedAddress || '').split('/')[0]))
    const o = ip.split('.').map(Number)
    for (let i = o[3] + 1; i < 255; i++) { const c = `${o[0]}.${o[1]}.${o[2]}.${i}`; if (!used.has(c)) { hint = `For example ${c}/${len}, in the subnet of ${sib.attributes.address}. It must be free on the network.`; break } }
  }
  return (
    <div className="nrw-if" style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--hairline))' }}>
      <div className="nrw-if-head">
        <div className="stack" style={{ gap: 1 }}><b>New IPv4 address</b><span className="faint small">AddressIPv4, created with the rest of the deployment. Endpoints that pick it in the lists below use it.</span></div>
        <button className="btn sm ghost" onClick={remove}><I.x /> Remove</button>
      </div>
      <div className="nrw-if-grid">
        <div className="field nrw-field">
          <label>Interface <span className="attr-name faint">InterfaceIPv4</span></label>
          <select value={n.ifDn} onChange={(e) => upd({ ifDn: e.target.value })}>
            {f.ifs.map((r) => <option key={r.dn} value={r.dn}>{shortDn(r.dn).replace('Transport=1,', '').replace('Router=', '').replace(',InterfaceIPv4=', ' / if ')}{r.attributes.encapsulation ? ` · ${shortDn(r.attributes.encapsulation).split(',').pop()}` : ''}</option>)}
          </select>
        </div>
        <Plain label={<>Address <span className="attr-name faint">address</span></>} value={n.cidr} onChange={(v) => upd({ cidr: v.trim() })} placeholder="10.0.2.56/24" hint={hint} width={170} />
        <Plain label={<>Id <span className="attr-name faint">addressIPv4Id</span></>} value={n.id} onChange={(v) => upd({ id: v.trim() })} width={110} />
      </div>
    </div>
  )
}

function SctpRow({ x, s, set, f }: { x: (typeof IFACES)[number]; s: S; set: (p: Partial<S>) => void; f: Facts }) {
  const p = s.sctp[x.k]
  const upd = (n: Partial<SctpPick>) => {
    const np = { ...p, ...n }
    const patch: Partial<S> = { sctp: { ...s.sctp, [x.k]: np } }
    const addr = np.mode === 'new' ? np.addr : (f.sctp.find((r) => r.dn === np.dn)?.attributes.localIpAddress || [])[0]
    if (x.k === 'cuF1' && addr) patch.cuIp = ipOf(f, addr)
    if (x.k === 'x2' && addr) patch.x2Ip = ipOf(f, addr)
    set(patch)
  }
  return (
    <div className="nrw-if">
      <div className="nrw-if-head">
        <div className="stack" style={{ gap: 1 }}><b>{x.label}</b><span className="faint small">{x.hint}</span></div>
        <div className="btn-group">
          <button className={`btn sm ${p.mode === 'new' ? 'on' : ''}`} onClick={() => upd({ mode: 'new' })}>New endpoint</button>
          <button className={`btn sm ${p.mode === 'existing' ? 'on' : ''}`} onClick={() => upd({ mode: 'existing', dn: p.dn || f.sctp[0]?.dn || '' })} disabled={!f.sctp.length}>Existing</button>
        </div>
      </div>
      {p.mode === 'existing' ? (
        <select value={p.dn} onChange={(e) => upd({ dn: e.target.value })} aria-label={`${x.label} SCTP endpoint`}>
          <option value="">Pick a Transport SctpEndpoint…</option>
          {f.sctp.map((r) => <option key={r.dn} value={r.dn}>{pickLabel(r, f)}</option>)}
        </select>
      ) : (
        <div className="nrw-if-grid">
          <Plain label="SctpEndpoint id" value={p.name} onChange={(v) => upd({ name: v })} width={160} />
          <div className="field nrw-field">
            <label>Local address <span className="attr-name faint">localIpAddress</span></label>
            <AddrSelect value={p.addr} onPick={(dn) => upd({ addr: dn })} s={s} set={set} f={f} label={`${x.label} local address`} />
          </div>
          <AttrField q="RtnSctp:SctpEndpoint" attr="portNumber" label="Port" value={p.port} onChange={(v) => upd({ port: v })} hint={`suggested ${x.port}`} />
          <div className="field nrw-field">
            <label>SCTP profile <span className="attr-name faint">sctpProfile</span></label>
            <select value={p.profile} onChange={(e) => upd({ profile: e.target.value })}>
              {f.profiles.map((r) => <option key={r.dn} value={r.dn}>{shortDn(r.dn)}</option>)}
            </select>
          </div>
        </div>
      )}
    </div>
  )
}

function StepTransport({ s, set, f, plan }: StepProps) {
  const toggleIf = (i: string) => set({ upIfs: s.upIfs.includes(i) ? s.upIfs.filter((x) => x !== i) : [...s.upIfs, i] })
  return (
    <div className="stack">
      <div className="small muted">Control plane: each NR interface gets a LocalSctpEndpoint that points to a Transport <span className="mono">SctpEndpoint</span>.
        Pick an existing one or let the wizard create one, on an existing <span className="mono">AddressIPv4</span> or on a new one (New address… in the address list).</div>
      {s.newAddr.on && <NewAddrEditor s={s} set={set} f={f} />}
      {IFACES.filter((x) => ifaceOn(s, x.k) || x.k === 'xn').map((x) => x.k === 'xn' && !s.xnOn ? (
        <label key={x.k} className="nrw-check small"><input type="checkbox" checked={s.xnOn} onChange={(e) => set({ xnOn: e.target.checked, upIfs: upIfsFor(s.mode, e.target.checked) })} /> Also configure Xn (to other gNodeBs)</label>
      ) : (
        <React.Fragment key={x.k}>
          <SctpRow x={x} s={s} set={set} f={f} />
          {x.k === 'xn' && <label className="nrw-check small"><input type="checkbox" checked={s.xnOn} onChange={(e) => set({ xnOn: e.target.checked, upIfs: upIfsFor(s.mode, e.target.checked) })} /> Configure Xn</label>}
        </React.Fragment>
      ))}
      <div className="form-grid">
        <AttrField q="GNBDU:TermPointToGNBCUCP" attr="ipv4Address" label="CU-CP address the DU connects to" value={s.cuIp} onChange={(v) => set({ cuIp: v || '' })} hint="TermPointToGNBCUCP=1: by default the address of the CU-CP F1 endpoint" />
      </div>
      <h3 className="nrw-h">User plane</h3>
      <div className="nrw-if">
        <div className="nrw-if-head"><div className="stack" style={{ gap: 1 }}><b>CU-UP local IP endpoint</b><span className="faint small">GNBCUUP LocalIpEndpoint: the address and the user-plane interfaces that use it</span></div></div>
        <div className="nrw-if-grid">
          <div className="field nrw-field">
            <label>Address <span className="attr-name faint">addressRef</span></label>
            <AddrSelect value={s.upAddr} onPick={(dn) => set({ upAddr: dn })} s={s} set={set} f={f} label="CU-UP address" />
          </div>
          <div className="field nrw-field">
            <label>Interfaces <span className="attr-name faint">interfaceList</span></label>
            <div className="row">{['NG', 'S1', 'X2', 'XN', 'F1', 'E1'].map((i) => (
              <label key={i} className="row nowrap small" style={{ gap: 4 }}><input type="checkbox" checked={s.upIfs.includes(i)} onChange={() => toggleIf(i)} />{i}</label>
            ))}</div>
            <span className="hint">NG-U (SA), S1-U and X2-U (EN-DC), Xn-U, and F1-U towards the DU on this baseband</span>
          </div>
        </div>
      </div>
      <div className="nrw-if">
        <div className="nrw-if-head">
          <div className="stack" style={{ gap: 1 }}><b>DU local IP endpoint (F1-U)</b><span className="faint small">GNBDU LocalIpEndpoint with interface F1</span></div>
          <label className="row nowrap small"><input type="checkbox" checked={s.duUpOn} onChange={(e) => set({ duUpOn: e.target.checked })} /> create</label>
        </div>
        {s.duUpOn && <AddrSelect value={s.duUpAddr} onPick={(dn) => set({ duUpAddr: dn })} s={s} set={set} f={f} label="DU F1-U address" />}
      </div>
      <ModelPanel items={plan.filter((i) => i.step === 2)} s={s} set={set} />
    </div>
  )
}

function StepCore({ s, set, f, plan }: StepProps) {
  const icf = f.lic.find((l) => /Intelligent Connectivity/.test(l.desc))
  return (
    <div className="stack">
      {needNG(s.mode) ? (
        <>
          <h3 className="nrw-h">5G core: AMF (NG-C)</h3>
          <div className="form-grid">
            <AttrField q="GNBCUCP:TermPointToAmf" attr="ipv4Address1" label="AMF address" value={s.amfIp1 || null} onChange={(v) => set({ amfIp1: v || '' })}
              hint={f.mme[0] ? `For reference, the LTE MME ${f.mme[0].attributes.mmeName || ''} is at ${f.mme[0].attributes.ipAddress1}.` : undefined} />
            <AttrField q="GNBCUCP:TermPointToAmf" attr="ipv4Address2" label="Secondary AMF address" value={s.amfIp2 || null} onChange={(v) => set({ amfIp2: v || '' })} />
            <AttrField q="GNBCUCP:TermPointToAmf" attr="defaultAmf" label="Default AMF" value={s.amfDefault} onChange={(v) => set({ amfDefault: v !== false })} />
          </div>
          <div className="small muted">The AMF must serve PLMN {s.mcc}-{s.mnc} and TAC {s.tac ?? '—'} (the cell TAC): configure the same TAI on the core.</div>
        </>
      ) : <div className="callout"><I.info /><div className="small">EN-DC (NSA) uses the LTE core through the anchor eNodeB, so no AMF is needed.</div></div>}
      {needX2(s.mode) && (
        <>
          <h3 className="nrw-h">EN-DC: LTE anchor side</h3>
          <label className="nrw-check small"><input type="checkbox" checked={s.endcStage} onChange={(e) => set({ endcStage: e.target.checked })} />
            Also stage the LTE-side MOs: GUtraNetwork, GUtranSyncSignalFrequency, ExternalGNodeBFunction, TermPointToGNB, ExternalGUtranCell and the GUtranFreqRelation and GUtranCellRelation of each anchor cell</label>
          {s.endcStage && (
            <>
              <div className="form-grid">
                <AttrField q="Lrat:TermPointToGNB" attr="ipAddress" label="gNodeB X2 address (for the eNodeB)" value={s.x2Ip || null} onChange={(v) => set({ x2Ip: v || '' })} hint="Default: the address of the CU-CP X2 endpoint" />
              </div>
              <div className="field nrw-field">
                <label>LTE anchor cells</label>
                <div className="nrw-anchors">
                  {f.lteCells.map((c) => {
                    const a = c.attributes
                    const e = a.earfcndl ?? a.earfcn
                    const m = e !== undefined ? lteMHz(e) : null
                    return (
                      <label key={c.dn} className="nrw-anchor">
                        <input type="checkbox" checked={s.anchors.includes(c.dn)} onChange={(ev) => set({ anchors: ev.target.checked ? [...s.anchors, c.dn] : s.anchors.filter((x) => x !== c.dn) })} />
                        <span className="mono">{shortDn(c.dn).split(',').pop()}</span>
                        <span className="faint small">{m ? `B${m.band} · ${r3(m.f)} MHz` : `EARFCN ${e}`}</span>
                        <State v={a.operationalState} />
                      </label>
                    )
                  })}
                  {!f.lteCells.length && <span className="faint small">No LTE cells on this node.</span>}
                </div>
              </div>
            </>
          )}
          {icf && (
            <label className="nrw-check small"><input type="checkbox" checked={s.endcFeature} disabled={icf.featureState === 'ACTIVATED'} onChange={(e) => set({ endcFeature: e.target.checked })} />
              Stage activation of <b>{icf.desc}</b> ({icf.key}, now <State v={icf.featureState} />)</label>
          )}
        </>
      )}
      <ModelPanel items={plan.filter((i) => i.step === 3)} s={s} set={set} />
    </div>
  )
}

function StepRadio({ s, set, f, plan }: StepProps) {
  const sef = f.sef.find((r) => r.dn === s.sef)
  const bandsHere = bandsAt(s.arfcnDL, s.bw)
  const band = bandsHere[0]
  const lte = lteOnSef(f, s.sef)
  const used = lte.reduce((a, l) => a + (l.power || 0), 0)
  const hw = sef?.attributes.availableHwOutputPower || 0
  const [fTxt, setFTxt] = useState(s.arfcnDL !== null ? String(r3(arfcnToMHz(s.arfcnDL))) : '')
  useEffect(() => { if (s.arfcnDL !== null && Math.abs(Number(fTxt) - arfcnToMHz(s.arfcnDL)) > 0.0151) setFTxt(String(r3(arfcnToMHz(s.arfcnDL)))) }, [s.arfcnDL])
  const setDl = (a: number | null, extra: Partial<S> = {}) => {
    const b = bandsAt(a, s.bw)[0]
    const patch: Partial<S> = { arfcnDL: a, ...extra }
    if (a !== null && s.ulAuto) patch.arfcnUL = ulFor(a, b)
    if (b) patch.scs = SCS_OF[bandClass(b)]
    if (a !== null && b && !s.ssbAuto) patch.ssb = suggestSsb(a, s.bw || 20, SCS_OF[bandClass(b)])
    set(patch)
  }
  return (
    <div className="stack">
      <h3 className="nrw-h">Radio (SectorEquipmentFunction)</h3>
      <div className="nrw-sefs" role="radiogroup">
        {f.sef.map((r) => {
          const a = r.attributes
          const l = lteOnSef(f, r.dn)
          const nb = sefNrBands(r)
          return (
            <button key={r.dn} type="button" role="radio" aria-checked={s.sef === r.dn} className={`nrw-choice nrw-sef ${s.sef === r.dn ? 'on' : ''}`}
              onClick={() => set({ sef: r.dn, ...radioDefaults({ ...s, sef: r.dn }, f) })}>
              <span className="nrw-radio" aria-hidden="true" />
              <span className="stack" style={{ gap: 4, minWidth: 0 }}>
                <span className="row nowrap"><b>{idOf(r.dn)}</b><span className="muted ellipsis">{a.userLabel}</span><State v={a.operationalState} /></span>
                <span className="nr-bands">{nb.length ? nb.map((b) => <span key={b.n} className={`nr-band ${b.full ? '' : 'partial'}`}>n{b.n}{b.full ? '' : ' partial'}</span>) : <span className="faint small">no NR band</span>}</span>
                <span className="small muted">{(a.availableHwOutputPower ?? 0) / 1000} W radio · {l.length ? `LTE: ${l.map((x) => `${shortDn(x.cell.dn).split(',').pop()} ${x.power / 1000} W`).join(', ')}` : 'not used by LTE'}</span>
              </span>
            </button>
          )
        })}
      </div>
      <h3 className="nrw-h">NR sector carrier</h3>
      <div className="form-grid">
        <div className="field nrw-field">
          <label>DL centre frequency (MHz)</label>
          <input className="mono" value={fTxt} onChange={(e) => { setFTxt(e.target.value); const v = Number(e.target.value); if (e.target.value.trim() && isFinite(v) && v > 0) setDl(mhzToArfcn(v)) }} style={{ width: 160 }} />
          <span className="hint">Converted to NR-ARFCN (TS 38.104 global raster)</span>
        </div>
        <AttrField q="GNBDU:NRSectorCarrier" attr="arfcnDL" label="NR-ARFCN DL" value={s.arfcnDL} onChange={(v) => setDl(v)}
          hint={s.arfcnDL !== null ? <>{r3(arfcnToMHz(s.arfcnDL))} MHz · {bandsHere.length ? bandsHere.map((b) => `n${b.n} ${b.duplex}`).join(', ') : 'no band'}{band ? ` · ${bandClass(band)}` : ''}</> : undefined} />
        <AttrField q="GNBDU:NRSectorCarrier" attr="arfcnUL" label="NR-ARFCN UL" value={s.arfcnUL} onChange={(v) => set({ arfcnUL: v, ulAuto: false })} disabled={s.ulAuto}
          hint={<label className="row nowrap" style={{ gap: 4 }}><input type="checkbox" checked={s.ulAuto} onChange={(e) => set({ ulAuto: e.target.checked, ...(e.target.checked && s.arfcnDL !== null ? { arfcnUL: ulFor(s.arfcnDL, band) } : {}) })} /> derive from DL ({band?.duplex === 'FDD' ? 'band duplex spacing' : 'TDD: same as DL'})</label>} />
        <AttrField q="GNBDU:NRSectorCarrier" attr="bSChannelBwDL" label="Channel bandwidth (DL = UL)" value={s.bw} onChange={(v) => {
          const patch: Partial<S> = { bw: v }
          if (s.arfcnDL !== null && v && !s.ssbAuto && s.scs) patch.ssb = suggestSsb(s.arfcnDL, v, s.scs)
          set(patch)
        }} />
        <PowerMaxCtx.Provider value={hw ? { mw: hw, what: "the radio's hardware power (availableHwOutputPower)" } : null}>
          <AttrField q="GNBDU:NRSectorCarrier" attr="configuredMaxTxPower" label="Max Tx power" value={s.power} onChange={(v) => set({ power: v })}
            hint={s.power !== null ? `${s.power / 1000} W` : 'default 20 W'} />
        </PowerMaxCtx.Provider>
        <AttrField q="GNBDU:NRSectorCarrier" attr="txDirection" label="Direction" value={s.txDir} onChange={(v) => set({ txDir: v || 'DL_AND_UL' })} />
        <Plain label="NRSectorCarrier id" value={s.scMo} onChange={(v) => set({ scMo: v })} width={120} />
      </div>
      {sef && hw > 0 && (
        <div className="nrw-power" aria-label="Radio power budget">
          <div className="row small" style={{ justifyContent: 'space-between' }}><span className="muted">Radio power budget</span><span className="mono">{(used + (s.power || 0)) / 1000} / {hw / 1000} W</span></div>
          <div className="nrw-bar">
            <span className="lte" style={{ width: `${Math.min(100, (100 * used) / hw)}%` }} title={`LTE ${used / 1000} W`} />
            <span className={`nr ${used + (s.power || 0) > hw ? 'over' : ''}`} style={{ width: `${Math.max(0, Math.min(100 - (100 * used) / hw, (100 * (s.power || 0)) / hw))}%` }} title={`NR ${(s.power || 0) / 1000} W`} />
          </div>
          <div className="row small"><span className="nrw-key lte" /> LTE {used / 1000} W <span className="nrw-key nr" /> NR {(s.power || 0) / 1000} W</div>
        </div>
      )}
      {lte.length > 0 && (
        <div className="small muted">LTE on this radio: {lte.map((l) => `${shortDn(l.cell.dn).split(',').pop()} ${l.band ? 'B' + l.band : ''} ${l.f !== null ? `${r3(l.f - l.bw / 2)}–${r3(l.f + l.bw / 2)} MHz` : ''}`).join('; ')}.
          The NR carrier must not overlap it.</div>
      )}
      <ModelPanel items={plan.filter((i) => i.step === 4)} s={s} set={set} />
    </div>
  )
}

function StepCell({ s, set, f, plan }: StepProps) {
  const bandsHere = bandsAt(s.arfcnDL, s.bw)
  const tdd = bandsHere.some((b) => b.duplex === 'TDD')
  const lt = lteOnSef(f, s.sef).find((l) => l.tdd)
  const nci = s.gNBId !== null && s.gNBIdLength !== null && s.cellLocalId !== null ? s.gNBId * 2 ** (36 - s.gNBIdLength) + s.cellLocalId : null
  const sugg = s.arfcnDL !== null && s.bw && s.scs ? suggestSsb(s.arfcnDL, s.bw, s.scs) : null
  return (
    <div className="stack">
      <h3 className="nrw-h">NR cell (NRCellDU and NRCellCU)</h3>
      <div className="form-grid">
        <Plain label="NRCellDU / NRCellCU id" value={s.cellMo} onChange={(v) => set({ cellMo: v })} width={120} />
        <AttrField q="GNBDU:NRCellDU" attr="cellLocalId" label="Cell local id" value={s.cellLocalId} onChange={(v) => set({ cellLocalId: v })} hint={nci !== null ? `NCI ${nci} (0x${nci.toString(16)}); NRCellCU uses the same cellLocalId` : undefined} />
        <AttrField q="GNBDU:NRCellDU" attr="nRPCI" label="PCI" value={s.pci} onChange={(v) => set({ pci: v })} />
        <AttrField q="GNBDU:NRCellDU" attr="nRTAC" label="TAC" value={s.tac} onChange={(v) => set({ tac: v })} />
      </div>
      <AttrField q="GNBDU:NRCellDU" attr="pLMNIdList" label="PLMNs served by the cell" value={s.plmnList} onChange={(v) => set({ plmnList: v || [] })} />
      <h3 className="nrw-h">SSB and numerology</h3>
      <div className="form-grid">
        <div className="field nrw-field">
          <label>SSB frequency <span className="attr-name faint">ssbFrequency</span></label>
          <div className="btn-group" style={{ marginBottom: 4 }}>
            <button className={`btn sm ${!s.ssbAuto ? 'on' : ''}`} onClick={() => set({ ssbAuto: false, ssb: s.ssb ?? sugg })}>Explicit</button>
            <button className={`btn sm ${s.ssbAuto ? 'on' : ''}`} onClick={() => set({ ssbAuto: true })}>Automatic (0)</button>
          </div>
          {!s.ssbAuto && (
            <div className="row nowrap">
              <input className="mono" style={{ width: 140 }} value={s.ssb ?? ''} onChange={(e) => set({ ssb: e.target.value.trim() === '' ? null : Math.trunc(Number(e.target.value)) || null })} />
              <button className="btn sm" disabled={sugg === null} onClick={() => set({ ssb: sugg })} title="Sync raster point nearest the carrier centre">Suggest{sugg !== null ? ` ${sugg}` : ''}</button>
            </div>
          )}
          <span className="hint">{s.ssbAuto ? 'The node picks the SSB position (ssbFrequencyAutoSelected).' : s.ssb !== null ? `${r3(arfcnToMHz(s.ssb))} MHz · GSCN ${gscnOf(s.ssb) ?? '—'} · NRFrequency=${s.ssb}-${s.scs}` : 'NR-ARFCN on the sync raster'}</span>
        </div>
        <AttrField q="GNBDU:NRCellDU" attr="subCarrierSpacing" label="Sub-carrier spacing (cell and SSB)" value={s.scs} onChange={(v) => set({ scs: v })}
          hint={bandsHere[0] ? `${bandClass(bandsHere[0])}: the model requires ${SCS_OF[bandClass(bandsHere[0])]} kHz` : undefined} />
        <AttrField q="GNBDU:NRCellDU" attr="ssbPeriodicity" label="SSB periodicity" value={s.ssbPeriodicity} onChange={(v) => set({ ssbPeriodicity: v })} />
        <div className="field nrw-field">
          <label>Cell type <span className="attr-name faint">secondaryCellOnly</span></label>
          <div className="nrw-ro">{s.mode === 'NSA' ? <>true: EN-DC secondary cell only</> : <>false: UEs can camp (SA)</>}</div>
          <span className="hint">From the deployment mode in step 1</span>
        </div>
      </div>
      {tdd && (
        <>
          <h3 className="nrw-h">TDD pattern</h3>
          {lt && (
            <div className="callout">
              <I.info />
              <div className="grow small">The LTE TDD cell <span className="mono">{shortDn(lt.cell.dn).split(',').pop()}</span> on this radio uses UL/DL configuration {lt.cell.attributes.subframeAssignment} and
                special subframe {lt.cell.attributes.specialSubframePattern}. NR must be frame-aligned with it.</div>
              {lt.cell.attributes.subframeAssignment === 2 && LTE_SSF_TO_NR[lt.cell.attributes.specialSubframePattern] && (
                <button className="btn sm" onClick={() => set({ tddPattern: 'TDD_ULDL_PATTERN_01', tddSpecial: LTE_SSF_TO_NR[lt.cell.attributes.specialSubframePattern], coexist: true })}>Align with LTE</button>
              )}
            </div>
          )}
          <div className="form-grid">
            <AttrField q="GNBDU:NRCellDU" attr="tddUlDlPattern" label="UL/DL pattern" value={s.tddPattern} onChange={(v) => set({ tddPattern: v })} />
            <AttrField q="GNBDU:NRCellDU" attr="tddSpecialSlotPattern" label="Special slot" value={s.tddSpecial} onChange={(v) => set({ tddSpecial: v })} />
            <AttrField q="GNBDU:NRCellDU" attr="nrLteCoexistence" label="LTE coexistence" value={s.coexist} onChange={(v) => set({ coexist: v === true })} />
          </div>
        </>
      )}
      <div className="small muted">
        New cells are created with <span className="mono">administrativeState=LOCKED</span>. NRCellCU gets <span className="mono">nRFrequencyRef</span> to
        {s.ssbAuto ? ' no NRFrequency (automatic SSB)' : <> <span className="mono">{shortDn(plan.find((i) => i.key === 'cucp.freq')?.dn || '').split(',').slice(-2).join(',')}</span>, {plan.find((i) => i.key === 'cucp.freq')?.skip ? 'reused' : 'created with it'}</>}.
      </div>
      <ModelPanel items={plan.filter((i) => i.step === 5)} s={s} set={set} />
    </div>
  )
}

function StepReview({ plan, issues, preview, onPreview, s }: StepProps & { preview: { busy: boolean; xml?: string; moshell?: string[]; error?: string | null }; onPreview: () => void }) {
  const mom = useMom()
  const [open, setOpen] = useState<string | null>(null)
  const [view, setView] = useState<'xml' | 'mos'>('xml')
  const live = plan.filter((i) => !i.skip)
  const errs = issues.filter((i) => i.level === 'error')
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="small muted">{live.length} change{live.length === 1 ? '' : 's'} in parent-before-child order{plan.length > live.length ? `, ${plan.length - live.length} reused` : ''}. Staging adds them to the pending changeset; you commit from the changeset drawer.</div>
        {errs.length ? <span className="st critical"><I.alertOct />{errs.length} blocking issue{errs.length === 1 ? '' : 's'}</span> : <span className="st good"><I.checkCircle />ready to stage</span>}
      </div>
      <div className="table-wrap nrw-review">
        <table className="t compact">
          <thead><tr><th>#</th><th>Op</th><th>MO</th><th className="num">Attrs</th><th>Model check</th></tr></thead>
          <tbody>
            {plan.map((it, i) => {
              const chk = checkItem(it, mom)
              return (
                <React.Fragment key={it.key}>
                  <tr className={`clickable ${it.skip ? 'nrw-skip' : ''}`} onClick={() => setOpen(open === it.key ? null : it.key)}>
                    <td className="faint">{i + 1}</td>
                    <td><span className="badge">{it.skip ? 'reuse' : it.op}</span></td>
                    <td className="nrw-mo-cell" title={it.dn}><span className="mono small">{shortDn(it.dn)}</span><span className="faint small">{it.title} · {it.q}</span></td>
                    <td className="num">{Object.keys(it.attrs).length}</td>
                    <td className="nrw-chk">{it.skip ? <span className="faint small">{it.skip}</span> : chk.errors.length ? <span className="st critical"><I.alertOct />{chk.errors[0]}{chk.errors.length > 1 ? ` (+${chk.errors.length - 1})` : ''}</span> : <span className="st good"><I.check />OK</span>}</td>
                  </tr>
                  {open === it.key && (
                    <tr><td /><td colSpan={4}>
                      <table className="t compact"><tbody>
                        {Object.entries(it.attrs).map(([k, v]) => <tr key={k}><td className="attr-name" style={{ width: '32%' }}>{k}</td><td><ValueView value={v} /></td></tr>)}
                        {!Object.keys(it.attrs).length && <tr><td className="faint">no attributes (key only)</td></tr>}
                      </tbody></table>
                    </td></tr>
                  )}
                </React.Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="nrw-preview">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="row"><b>Preview</b><span className="faint small">POST /api/config/preview: builds the NETCONF XML only, nothing is sent to the node</span></div>
          <div className="row">
            {preview.xml && (
              <div className="btn-group">
                <button className={`btn sm ${view === 'xml' ? 'on' : ''}`} onClick={() => setView('xml')}>NETCONF XML</button>
                <button className={`btn sm ${view === 'mos' ? 'on' : ''}`} onClick={() => setView('mos')}>moshell</button>
              </div>
            )}
            {preview.xml && <CopyBtn text={view === 'xml' ? preview.xml : (preview.moshell || []).join('\n')} />}
            <button className="btn sm" onClick={onPreview} disabled={preview.busy}>{preview.busy ? <span className="spinner" /> : <I.refresh />} Validate &amp; preview</button>
          </div>
        </div>
        {preview.error && <ErrorBox error={`Encoding / validation error: ${preview.error}`} />}
        {preview.busy && !preview.xml && <Spinner label="Building XML…" />}
        {preview.xml && <pre className="out nrw-xml">{view === 'xml' ? preview.xml : (preview.moshell || []).join('\n')}</pre>}
      </div>
      <div className="nrw-after">
        <b>After you commit</b>
        <ol className="small muted">
          <li>Install NR licences if the licence check above warns, and activate the NR features.</li>
          <li>Unlock in this order: <span className="mono">TermPointToGNBCUCP=1</span> (F1){needNG(s.mode) && <>, <span className="mono">TermPointToAmf=1</span> (NG)</>}{needX2(s.mode) && s.endcStage && <>, the LTE-side <span className="mono">TermPointToGNB=1</span> (X2)</>},
            then <span className="mono">NRSectorCarrier={s.scMo}</span>, then <span className="mono">NRCellDU={s.cellMo}</span>. The lock buttons are on the Radio page.</li>
          <li>Check that <span className="mono">cellState</span> is ACTIVE and <span className="mono">serviceState</span> is IN_SERVICE. The NR KPIs on the Stats page fill from the next 15-minute ROP (the predefined NR PM jobs are active).</li>
        </ol>
      </div>
    </div>
  )
}

// ===================================================================== wizard shell
export default function NrWizard({ onClose }: { onClose: () => void }) {
  const mom = useMom()
  const cs = useChangeset()
  const toast = useToast()
  const facts = useAsync(loadFacts, [])
  const [s, setS] = useState<S | null>(saved)
  const [step, setStep] = useState(1)
  const [preview, setPreview] = useState<{ busy: boolean; xml?: string; moshell?: string[]; error?: string | null }>({ busy: false })
  useEffect(() => { if (facts.data && !s) setS(defaults(facts.data)) }, [facts.data])
  useEffect(() => { saved = s }, [s])
  const set = (p: Partial<S>) => setS((cur) => (cur ? { ...cur, ...p } : cur))
  const f = useMemo(() => (facts.data ? withNewAddr(facts.data, s) : null), [facts.data, s?.newAddr])
  const smtc = useMemo(() => smtcDefaults(mom), [mom.mom])
  const plan = useMemo(() => (s && f ? buildPlan(s, f, smtc) : []), [s, f, smtc])
  const issues = useMemo(() => (s && f && mom.mom ? computeIssues(s, f, plan, mom) : []), [s, f, plan, mom.mom])
  const changes: Change[] = useMemo(() => plan.filter((i) => !i.skip).map((i) => ({ op: i.op, dn: i.dn, attrs: i.attrs })), [plan])
  const errors = issues.filter((i) => i.level === 'error')
  const runPreview = async () => {
    setPreview({ busy: true })
    try {
      const r = await api.post('/api/config/preview', { changes })
      setPreview({ busy: false, xml: r.xml, moshell: r.moshell, error: null })
    } catch (e) {
      setPreview({ busy: false, error: errText(e) })
    }
  }
  useEffect(() => { setPreview({ busy: false }) }, [changes])
  useEffect(() => { if (step === 6 && changes.length && !preview.xml && !preview.busy && !preview.error) runPreview() }, [step, changes])
  const stage = () => {
    for (const c of changes) cs.add(c)
    toast.push('ok', `NR deployment: ${changes.length} changes staged. Review the XML in Pending changes, then commit.`)
    cs.setOpen(true)
    saved = null
    onClose()
  }
  const reset = () => { if (facts.data) { setS(defaults(facts.data)); setStep(1) } }
  const stepIssues = (n: number) => issues.filter((i) => i.step === n)
  const props = s && f ? { s, set, f, plan, issues } : null
  const cur = stepIssues(step)
  return (
    <div className="overlay nrw-overlay">
      <div className="modal nrw" role="dialog" aria-modal="true" aria-label="NR deployment wizard">
        <div className="modal-head">
          <I.wand style={{ width: 18, height: 18, color: 'var(--accent-ink)' }} />
          <h2>Deploy NR <span className="faint small" style={{ fontWeight: 400 }}>stages changes for review, never commits</span></h2>
          {s && <button className="btn ghost sm" onClick={reset} title="Start again from the node defaults"><I.undo /> Reset</button>}
          <button className="btn ghost icon" aria-label="Close" onClick={onClose}><I.x /></button>
        </div>
        <div className="nrw-body">
          <nav className="nrw-steps" aria-label="Wizard steps">
            {STEPS.map((t, i) => {
              const n = i + 1
              const e = stepIssues(n).filter((x) => x.level === 'error').length
              const w = stepIssues(n).filter((x) => x.level === 'warn').length
              return (
                <button key={t} className={`nrw-step ${step === n ? 'on' : ''} ${n < step && !e ? 'done' : ''}`} onClick={() => setStep(n)} aria-current={step === n ? 'step' : undefined}>
                  <span className="nrw-num">{n < step && !e ? <I.check /> : n}</span>
                  <span className="grow">{t}</span>
                  {e > 0 ? <span className="nrw-cnt err" title={`${e} blocking`}>{e}</span> : w > 0 ? <span className="nrw-cnt warn" title={`${w} warnings`}>{w}</span> : null}
                </button>
              )
            })}
            <div className="nrw-steps-foot small faint">{changes.length} MOs planned<br />{cs.changes.length ? `${cs.changes.length} change(s) already pending` : 'changeset empty'}</div>
          </nav>
          <div className="nrw-main">
            {facts.error && <ErrorBox error={facts.error} onRetry={facts.reload} />}
            {(!props || !mom.mom) && !facts.error && <Spinner label="Reading transport, radios, cells and licences from the node…" />}
            {props && mom.mom && (
              <>
                <div className="nrw-title"><span className="faint small">Step {step} of {STEPS.length}</span><h2>{STEPS[step - 1]}</h2></div>
                {step === 1 && <StepIdentity {...props} />}
                {step === 2 && <StepTransport {...props} />}
                {step === 3 && <StepCore {...props} />}
                {step === 4 && <StepRadio {...props} />}
                {step === 5 && <StepCell {...props} />}
                {step === 6 && <StepReview {...props} preview={preview} onPreview={runPreview} />}
              </>
            )}
          </div>
          <aside className="nrw-side" aria-label="Checks">
            <div className="nrw-side-head"><b>Checks</b><span className="faint small">{step === 6 ? 'all steps' : `step ${step}`}</span></div>
            {(step === 6 ? issues : cur).length === 0 && <div className="small muted row nowrap"><I.checkCircle style={{ color: 'var(--good-ink)', width: 14, height: 14 }} /> Nothing to report</div>}
            {(['error', 'warn', 'info'] as const).map((lv) => (step === 6 ? issues : cur).filter((i) => i.level === lv).map((i, k) => (
              <div key={lv + k} className={`nrw-issue ${lv}`}>
                {lv === 'error' ? <I.alertOct /> : lv === 'warn' ? <I.alertTri /> : <I.info />}
                <div>{step === 6 && <span className="faint">{STEPS[i.step - 1]}: </span>}{i.text}
                  {i.fix && <div><button className="btn sm" style={{ marginTop: 6 }} onClick={() => { set(i.fix!.patch); setStep(i.fix!.step) }}>{i.fix.label}</button></div>}</div>
              </div>
            )))}
          </aside>
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onClose}>Close</button>
          <span className="grow" />
          <button className="btn" disabled={step === 1} onClick={() => setStep(step - 1)}>Back</button>
          {step < STEPS.length ? (
            <button className="btn primary" disabled={!props} onClick={() => setStep(step + 1)}>Next: {STEPS[step]}</button>
          ) : (
            <button className="btn primary" disabled={!props || errors.length > 0 || !changes.length || !!preview.error} onClick={stage}
              title={errors.length ? 'Resolve the blocking issues first' : preview.error ? 'The preview failed' : undefined}>
              <I.layers /> Stage {changes.length} changes
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
