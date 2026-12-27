// Site generator: integration files for a NEW node (Site Basic, Site Installation, Site Equipment, LTE radio
// network, cell unlock, and the same as a moshell script), written and checked against the selected node's model.
// Backend: /api/sitegen (backend/app/sitegen*.py). Nothing here talks to a node: the files are for the new one.
//
// Three ways in:
//   Remote management: one short form, Site Basic only: enough for the new node to be reachable for moshell.
//   Simple:   a guided wizard for a whole site (node, transport, radios and sectors, LTE) with sensible defaults.
//   Advanced: the same wizard with every option: several ports, routers, interfaces, static routes, DHCP,
//             IDs, RF ports, carriers, the NETCONF style and session layout, custom MO attributes.
//   Expert:   Advanced plus 'Add setting' on each step: blocks that each do one job (SNMP, sync, features, X2...)
//             and any attribute of any MO, typed and explained by the node's model (SiteGenExpert.tsx).
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { api, getDevice } from '../api'
import { CopyBtn, ErrorBox, Field, Spinner, useAsync, useConfirm } from '../components/ui'
import { PowerSlider } from '../components/Power'
import { I } from '../icons'
import { errText, useToast } from '../store'
import '../styles/nr.css'
import '../styles/sitegen.css'
import { Add, BlockSpec, ExpertAdds, Explain, PlanMo } from './SiteGenExpert'

const API = '/api/sitegen'

// ======================================================================= types (mirror backend pydantic models)
type Port = { id: string; autoneg: boolean; mode: string | null }
type Address = { id: string; ip: string; prefix: number }
type Iface = { id: string; port: string; vlan: number | null; ipv: 'v4' | 'v6'; addresses: Address[]; mtu?: number | null }
type Route = { id: string; dst: string; next_hops: string[] }
type Router = { id: string; method: 'MANUAL' | 'DYNAMIC'; interfaces: Iface[]; gateway: string | null; routes: Route[]; dns: string[] }
type CustomAttr = { dn: string; attrs: Record<string, any> }
type Basic = {
  node_name: string; bb_fru: string; create_bb: boolean; ports: Port[]; routers: Router[]; oam: string; ntp: string[]
  timezone: string | null; user: { name: string; password: string; subject?: string | null }; fingerprint: string | null
  features: string[]; dscp_map: boolean; user_label: string | null; site_location: string | null; custom: CustomAttr[]
}
type Sector = {
  id: string; kind: 'radio' | 'iru'; label: string | null; bb_port: string; aug: string | null; radio_fru: string | null
  data_port: string; rf_ports: string[]; iru_fru: string | null; dots: number[]; dot_branches: 2 | 4 | 8; iru_fan_alarm: boolean
}
type Cell = {
  id: string; duplex: 'FDD' | 'TDD'; sector: string; earfcn: number | null; earfcn_dl: number | null; earfcn_ul: number | null
  bandwidth: number; tx: number; rx: number; cell_id: number; pci: number; tac: number; rach_root: number | null
  max_tx_power: number | null; subframe_assignment: number; special_subframe: number | null; carrier_id: string | null
}
type Mme = { id: string; ip1: string; ip2: string | null }
type Lte = { enb_id: number; mcc: string; mnc: string; router: string; mmes: Mme[]; cells: Cell[]; unlock_file: boolean }
type Layout = { sessions: 'guide' | 'ect'; ebase: string; site_installation: boolean }
type Mode = 'quick' | 'simple' | 'advanced' | 'expert'
const isAdv = (m: Mode) => m === 'advanced' || m === 'expert'
type State = {
  mode: Mode; scope: 'remote' | 'site'; basic: Basic; equipment: { sectors: Sector[] }; lte: Lte; layout: Layout
  style: 'ecim' | 'ect'; moshell: boolean; adds: Add[]
}
type Problem = { level: string; field?: string; file?: string; dn?: string; text: string }
type GenFile = { name: string; role: string; title: string; kind: string; text: string }
type Result = {
  files: GenFile[]; input: Problem[]; check: { problems: Problem[]; counts: Record<string, number> | null; errors: number; warnings: number }
  variables: { name: string; value: string; description: string }[]; model: { classes: number; comtop: string | null }
  mos?: PlanMo[]; instances?: Record<string, string[]>
}
type Meta = {
  model: { classes: number; version: string; comtop: string | null }; node: { name: string; oam_ip: string | null }
  port_modes: string[]; tn_ports: string[]; defaults: Basic; layout: Layout; prefill: Partial<Basic>
  prefill_site: { equipment: { sectors: Partial<Sector>[] } | null; lte: Partial<Lte> | null }
  equipment_defaults: { sectors: Sector[] }; lte_defaults: Lte; cell_defaults: Cell; sector_defaults: Sector
  transport_features: Record<string, string>; has_timezone: boolean; has_lte: boolean
  tdd: { subframe: number[]; ssp: number[]; ssp_default: string | null }; max_tx_power_default: string | null
  blocks?: BlockSpec[]
}

// ======================================================================= LTE bands (3GPP TS 36.101: EARFCN ranges, DL low edge, UL offset)
type Band = { b: number; d: 'FDD' | 'TDD'; lo: number; hi: number; f: number; ul?: number }
const BANDS: Band[] = [
  { b: 1, d: 'FDD', lo: 0, hi: 599, f: 2110, ul: 18000 }, { b: 2, d: 'FDD', lo: 600, hi: 1199, f: 1930, ul: 18000 },
  { b: 3, d: 'FDD', lo: 1200, hi: 1949, f: 1805, ul: 18000 }, { b: 4, d: 'FDD', lo: 1950, hi: 2399, f: 2110, ul: 18000 },
  { b: 5, d: 'FDD', lo: 2400, hi: 2649, f: 869, ul: 18000 }, { b: 7, d: 'FDD', lo: 2750, hi: 3449, f: 2620, ul: 18000 },
  { b: 12, d: 'FDD', lo: 5010, hi: 5179, f: 729, ul: 18000 }, { b: 13, d: 'FDD', lo: 5180, hi: 5279, f: 746, ul: 18000 },
  { b: 14, d: 'FDD', lo: 5280, hi: 5379, f: 758, ul: 18000 }, { b: 25, d: 'FDD', lo: 8040, hi: 8689, f: 1930, ul: 18000 },
  { b: 26, d: 'FDD', lo: 8690, hi: 9039, f: 859, ul: 18000 }, { b: 30, d: 'FDD', lo: 9770, hi: 9869, f: 2350, ul: 17890 },
  { b: 66, d: 'FDD', lo: 66436, hi: 67335, f: 2110, ul: 65536 }, { b: 71, d: 'FDD', lo: 68586, hi: 68935, f: 617, ul: 64536 },
  { b: 38, d: 'TDD', lo: 37750, hi: 38249, f: 2570 }, { b: 40, d: 'TDD', lo: 38650, hi: 39649, f: 2300 },
  { b: 41, d: 'TDD', lo: 39650, hi: 41589, f: 2496 }, { b: 42, d: 'TDD', lo: 41590, hi: 43589, f: 3400 },
  { b: 43, d: 'TDD', lo: 43590, hi: 45589, f: 3600 }, { b: 48, d: 'TDD', lo: 55240, hi: 56739, f: 3550 },
]
const bandOf = (e: number | null | undefined) => (e == null ? undefined : BANDS.find((x) => e >= x.lo && e <= x.hi))
const mhz = (e: number | null | undefined) => {
  const b = bandOf(e)
  return b && e != null ? (b.f + 0.1 * (e - b.lo)).toFixed(1) : null
}
const cellEarfcn = (c: Cell) => (c.duplex === 'TDD' ? c.earfcn : c.earfcn_dl)
const BWS = [1.4, 3, 5, 10, 15, 20]
const BB_PORTS = ['A', 'B', 'C', 'D', 'E', 'F']

// ======================================================================= state helpers
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v))
const numOrNull = (v: string) => (v.trim() === '' || isNaN(Number(v)) ? null : Number(v))
const list = (v: string) => v.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean)
const storeKey = () => `eem.sitegen.${getDevice() || 'node'}`

function blank(meta: Meta): State {
  const b = clone(meta.defaults)
  b.bb_fru = 'BB-1'
  return {
    mode: 'quick', scope: 'remote', basic: b, equipment: { sectors: [] }, lte: { ...clone(meta.lte_defaults), cells: [] },
    layout: clone(meta.layout), style: 'ecim', moshell: true, adds: [],
  }
}

/** Normalise a (possibly older, stored or prefilled) state so every form can rely on its shape. */
function normalise(s: State, meta: Meta): State {
  const d = meta.defaults
  const b: Basic = { ...clone(d), ...s.basic, user: { ...d.user, ...(s.basic?.user || {}) } }
  if (!b.ports?.length) b.ports = clone(d.ports)
  if (!b.routers?.length) b.routers = clone(d.routers)
  b.routers = b.routers.map((r) => ({
    ...r, routes: r.routes || [], dns: r.dns || [],
    interfaces: (r.interfaces?.length ? r.interfaces : clone(d.routers[0].interfaces)).map((i) => ({ ...i, addresses: i.addresses?.length ? i.addresses : [{ id: '1', ip: '', prefix: 24 }] })),
  }))
  const sectors = (s.equipment?.sectors || []).map((x) => ({ ...clone(meta.sector_defaults), ...x })) as Sector[]
  const lte: Lte = { ...clone(meta.lte_defaults), ...(s.lte || {}) }
  lte.cells = (lte.cells || []).map((c) => ({ ...clone(meta.cell_defaults), ...c }))
  lte.mmes = lte.mmes?.length ? lte.mmes : clone(meta.lte_defaults.mmes)
  return { ...s, basic: b, equipment: { sectors }, lte, layout: { ...meta.layout, ...(s.layout || {}) }, adds: s.adds || [] }
}

function toBody(s: State) {
  const scope = s.mode === 'quick' ? 'remote' : s.mode === 'simple' ? 'site' : s.scope
  const adv = isAdv(s.mode)
  // expert blocks on the steps this scope shows (3 and 4 are the site's); 0: any-MO blocks follow their step
  const blocks = s.mode === 'expert' ? s.adds.filter((a) => a.step <= 2 || scope === 'site').map(({ key, type, values }) => ({ key, type, values })) : []
  return {
    blocks,
    scope, basic: s.basic, equipment: scope === 'site' ? s.equipment : null, lte: scope === 'site' && s.lte.cells.length + s.lte.mmes.length ? s.lte : null,
    layout: adv ? s.layout : { ...s.layout, sessions: 'guide', ebase: '1.1.0' }, style: adv ? s.style : 'ecim', moshell: adv ? s.moshell : true,
  }
}

const STEPS = ['Node & access', 'Transport', 'Radios & sectors', 'LTE', 'Files & format'] as const
function stepOf(p: Problem, adds: Add[] = []): number {
  const f = p.field || ''
  if (f.startsWith('blocks.')) return adds.find((a) => a.key === f.split('.')[1])?.step || 1
  if (f.startsWith('ports') || f.startsWith('routers') || f === 'oam') return 2
  if (f.startsWith('sectors')) return 3
  if (f.startsWith('lte')) return 4
  if (f) return 1
  if (p.file === 'SiteEquipment.xml') return 3
  if (p.file === 'LteRadioNetwork.xml' || p.file === 'LteCellUnlock.xml') return 4
  return 2
}

// ======================================================================= page
export default function SiteGen() {
  const meta = useAsync<Meta>(() => api.get(`${API}/meta`), [])
  const [s, setS] = useState<State | null>(null)
  const [step, setStep] = useState(1)
  const confirm = useConfirm()
  const toast = useToast()

  // first load: the stored form (without its password), else a blank one
  useEffect(() => {
    if (!meta.data || s) return
    let init = blank(meta.data)
    try {
      const raw = localStorage.getItem(storeKey())
      if (raw) init = { ...init, ...JSON.parse(raw) }
    } catch { /* a broken store starts blank */ }
    setS(normalise(init, meta.data))
  }, [meta.data])
  // keep the form between visits; never the password
  useEffect(() => {
    if (!s) return
    const t = setTimeout(() => {
      const keep = clone(s)
      keep.basic.user.password = ''
      localStorage.setItem(storeKey(), JSON.stringify(keep))
    }, 400)
    return () => clearTimeout(t)
  }, [s])

  const upd = (fn: (d: State) => void) => setS((prev) => {
    if (!prev) return prev
    const d = clone(prev)
    fn(d)
    return d
  })

  // ---- live generation (debounced; stale answers are dropped)
  const [res, setRes] = useState<Result | null>(null)
  const [genErr, setGenErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)
  const body = useMemo(() => (s ? toBody(s) : null), [s])
  const bodyKey = useMemo(() => JSON.stringify(body), [body])
  useEffect(() => {
    if (!body) return
    const n = ++seq.current
    const t = setTimeout(async () => {
      setBusy(true)
      try {
        const r = await api.post<Result>(`${API}/generate`, body)
        if (n === seq.current) { setRes(r); setGenErr(null) }
      } catch (e) {
        if (n === seq.current) setGenErr(errText(e))
      } finally {
        if (n === seq.current) setBusy(false)
      }
    }, 450)
    return () => clearTimeout(t)
  }, [bodyKey])

  if (meta.error) return <div className="page"><ErrorBox error={meta.error} onRetry={meta.reload} /></div>
  if (!meta.data || !s) return <div className="page"><Spinner label="Reading the node's model…" /></div>
  const m = meta.data

  const startFromNode = async () => {
    const ok = await confirm({
      title: `Start from ${m.node.name}?`,
      body: <>The form takes this node's own setup: OAM port, VLAN, router, gateway, NTP, maintenance user name{m.prefill_site.equipment ? ', sectors, eNodeB, MMEs and cells' : ''}. Passwords are never read. Change the node name, addresses and ids for the new node.</>,
      confirm: 'Fill the form',
    })
    if (!ok) return
    upd((d) => {
      d.basic = { ...d.basic, ...clone(m.prefill) } as Basic
      d.basic.user = { ...d.basic.user, ...(m.prefill.user || {}), password: '' }
      if (m.prefill_site.equipment) d.equipment = clone(m.prefill_site.equipment) as { sectors: Sector[] }
      if (m.prefill_site.lte) d.lte = { ...d.lte, ...clone(m.prefill_site.lte) } as Lte
      Object.assign(d, normalise(d, m))
    })
    toast.push('ok', `Filled from ${m.node.name}: change the name and addresses for the new node`)
  }
  const reset = async () => {
    if (!(await confirm({ title: 'Clear the form?', body: 'Every field goes back to its default.', confirm: 'Clear', danger: true }))) return
    const b = blank(m)
    b.mode = s.mode
    setS(normalise(b, m))
    setStep(1)
  }
  const setMode = (mode: Mode) => upd((d) => {
    d.mode = mode
    if (mode === 'simple') d.scope = 'site'
    if (!isAdv(mode) && d.basic.routers.length > 0) d.basic.oam = d.basic.routers[0].id
  })

  const problems = [...(res?.input || []), ...(res?.check.problems || [])]
  const props: StepProps = { s, upd, meta: m, adv: isAdv(s.mode), problems }
  const siteScope = s.mode === 'simple' || (isAdv(s.mode) && s.scope === 'site')
  const steps = STEPS.map((t, i) => ({ n: i + 1, t })).filter((x) => (x.n === 3 || x.n === 4 ? siteScope : x.n === 5 ? isAdv(s.mode) : true))
  const xctx = { site: siteScope, cells: s.lte.cells.length, nodeName: m.node.name, planMos: res?.mos || [], instances: res?.instances || {}, stepName: STEPS[step - 1] }

  return (
    <div className="page sg">
      <div className="page-head">
        <div>
          <h1>Site generator</h1>
          <div className="sub">Integration files for a new node, checked against the model of {m.node.name} (ComTop {m.model.comtop}, {m.model.classes} classes). Nothing is sent to a node.</div>
        </div>
        <div className="grow" />
        <div className="sg-head-actions">
        <div className="btn-group" role="tablist" aria-label="Mode">
          {([['quick', 'Remote management', 'Just enough to reach the new node: Site Basic only'], ['simple', 'Simple', 'A guided wizard for a whole site, with sensible defaults'],
            ['advanced', 'Advanced', 'The same wizard with every option of each step'], ['expert', 'Expert', 'Advanced, plus Add setting on each step: SNMP, sync, features, X2, any MO attribute']] as [Mode, string, string][]).map(([k, l, t]) => (
            <button key={k} role="tab" aria-selected={s.mode === k} className={`btn ${s.mode === k ? 'on' : ''}`} onClick={() => setMode(k)} title={t}>{l}</button>
          ))}
        </div>
        <button className="btn" onClick={startFromNode} title={`Fill the form from ${m.node.name}'s own setup`}><I.download /> Start from {m.node.name}</button>
        <button className="btn ghost" onClick={reset} title="Clear the form"><I.undo /> Clear</button>
        </div>
      </div>

      <div className="sg-body">
        <div className="sg-form card">
          {s.mode === 'quick' ? (
            <>
              <div className="sg-intro">
                <I.zap />
                <div><b>Just enough to reach the node.</b> A maintenance user, time, the OAM port, VLAN, address and route, and the node name. Do the rest in moshell or here once it answers.</div>
              </div>
              <QuickForm {...props} />
            </>
          ) : (
            <>
              <nav className="sg-steps" aria-label="Wizard steps">
                {steps.map(({ n, t }) => {
                  const e = problems.filter((p) => stepOf(p, s.adds) === n && p.level === 'error').length
                  const w = problems.filter((p) => stepOf(p, s.adds) === n && p.level !== 'error' && p.level !== 'info').length
                  return (
                    <button key={n} className={`nrw-step ${step === n ? 'on' : ''}`} onClick={() => setStep(n)} aria-current={step === n ? 'step' : undefined}>
                      <span className="nrw-num">{n}</span><span className="grow">{t}</span>
                      {e > 0 ? <span className="nrw-cnt err" title={`${e} blocking`}>{e}</span> : w > 0 ? <span className="nrw-cnt warn" title={`${w} warnings`}>{w}</span> : null}
                    </button>
                  )
                })}
              </nav>
              {isAdv(s.mode) && (
                <div className="sg-scope">
                  <span className="faint small">Files for</span>
                  <div className="btn-group">
                    <button className={`btn ${s.scope === 'remote' ? 'on' : ''}`} onClick={() => upd((d) => { d.scope = 'remote' })}>Site Basic only</button>
                    <button className={`btn ${s.scope === 'site' ? 'on' : ''}`} onClick={() => upd((d) => { d.scope = 'site' })}>The whole site</button>
                  </div>
                </div>
              )}
              <div className="sg-step">
                {step === 1 && <StepNode {...props} />}
                {step === 2 && <StepTransport {...props} />}
                {step === 3 && siteScope && <StepRadios {...props} />}
                {step === 4 && siteScope && <StepLte {...props} />}
                {step === 5 && isAdv(s.mode) && <StepFiles {...props} />}
                {((step === 3 || step === 4) && !siteScope) || (step === 5 && !isAdv(s.mode)) ? <div className="muted">This step is not part of the current mode.</div> : null}
                {s.mode === 'expert' && step <= 4 && (step <= 2 || siteScope) && (
                  <ExpertAdds step={step} adds={s.adds} specs={m.blocks || []} problems={problems} ctx={xctx}
                    setAdds={(fn) => upd((d) => { fn(d.adds) })} />
                )}
              </div>
              <div className="sg-nav">
                <button className="btn" disabled={step === steps[0].n} onClick={() => setStep(steps[Math.max(0, steps.findIndex((x) => x.n === step) - 1)].n)}>Back</button>
                <span className="grow" />
                {steps.findIndex((x) => x.n === step) < steps.length - 1 && (
                  <button className="btn primary" onClick={() => setStep(steps[steps.findIndex((x) => x.n === step) + 1].n)}>Next: {steps[steps.findIndex((x) => x.n === step) + 1].t}</button>
                )}
              </div>
            </>
          )}
        </div>
        <Output s={s} body={body} res={res} err={genErr} busy={busy} meta={m} onStep={(n) => { if (s.mode !== 'quick') setStep(n) }} />
      </div>
    </div>
  )
}

type StepProps = { s: State; upd: (fn: (d: State) => void) => void; meta: Meta; adv: boolean; problems: Problem[] }

function fieldErr(problems: Problem[], ...prefixes: string[]) {
  const p = problems.find((x) => x.field && x.level === 'error' && prefixes.some((pre) => x.field === pre || x.field!.startsWith(pre + '.')))
  return p ? p.text : null
}

// ======================================================================= quick form (remote management)
function QuickForm(p: StepProps) {
  return (
    <div className="stack">
      <Section title="Node">
        <NodeFields {...p} />
      </Section>
      <Section title="OAM transport">
        <OamFields {...p} />
      </Section>
      <Section title="Time">
        <TimeFields {...p} />
      </Section>
      <Section title="Files">
        <label className="row small"><input type="checkbox" checked={p.s.layout.site_installation} onChange={(e) => p.upd((d) => { d.layout.site_installation = e.target.checked })} /> Also a Site Installation file (the LMT integration pair: node name, port, VLAN, address)</label>
      </Section>
    </div>
  )
}

function Section({ title, children, actions }: { title: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <section className="sg-sec">
      <div className="sg-sec-head"><h3>{title}</h3>{actions}</div>
      {children}
    </section>
  )
}

function NodeFields({ s, upd, meta, problems, adv }: StepProps) {
  const b = s.basic
  const [show, setShow] = useState(false)
  const sameName = b.node_name && b.node_name === meta.node.name
  return (
    <div className="form-grid">
      <Field label="Node name" hint={sameName ? `This is ${meta.node.name}'s own name: the new node needs its own.` : 'networkManagedElementId: how the node is known to the management system'} error={fieldErr(problems, 'node_name')}>
        <input value={b.node_name} placeholder="e.g. SITE0002" onChange={(e) => upd((d) => { d.basic.node_name = e.target.value })} />
      </Field>
      <Field label="Maintenance user" hint="Created during integration only; cannot be added later" error={fieldErr(problems, 'user.name')}>
        <input value={b.user.name} autoComplete="off" placeholder="e.g. rbs" onChange={(e) => upd((d) => { d.basic.user.name = e.target.value })} />
      </Field>
      <Field label="Password" hint="Written in clear text into the files; the node stores only a hash. Not kept by this page." error={fieldErr(problems, 'user.password')}>
        <div className="row nowrap">
          <input className="grow" type={show ? 'text' : 'password'} autoComplete="new-password" value={b.user.password} onChange={(e) => upd((d) => { d.basic.user.password = e.target.value })} />
          <button className="btn ghost sm icon" type="button" aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow(!show)}>{show ? <I.lock /> : <I.unlock />}</button>
        </div>
      </Field>
      {adv && (
        <Field label="Certificate subject (optional)" hint="subjectName: lets this user log in with a certificate">
          <input value={b.user.subject || ''} onChange={(e) => upd((d) => { d.basic.user.subject = e.target.value || null })} />
        </Field>
      )}
      <Field label="Licence fingerprint" hint={b.fingerprint === null ? 'Not set: install the key file later' : 'Set first, in its own session, so the licence key file installs'}>
        <div className="row nowrap">
          <select value={b.fingerprint === null ? 'none' : b.fingerprint === '' ? 'name' : 'custom'} onChange={(e) => upd((d) => { d.basic.fingerprint = e.target.value === 'none' ? null : e.target.value === 'name' ? '' : (d.basic.fingerprint || d.basic.node_name || '') })}>
            <option value="none">Do not set</option>
            <option value="name">The node name</option>
            <option value="custom">Another value</option>
          </select>
          {b.fingerprint !== null && b.fingerprint !== '' && <input className="grow" value={b.fingerprint} onChange={(e) => upd((d) => { d.basic.fingerprint = e.target.value })} />}
        </div>
      </Field>
    </div>
  )
}

function TimeFields({ s, upd, meta, problems }: StepProps) {
  const zones = useMemo(() => {
    try { return (Intl as any).supportedValuesOf('timeZone') as string[] } catch { return [] as string[] }
  }, [])
  return (
    <div className="form-grid">
      <Field label="NTP servers" hint="1 to 5 addresses, comma separated" error={fieldErr(problems, 'ntp')}>
        <input value={s.basic.ntp.join(', ')} placeholder="e.g. 192.0.2.123" onChange={(e) => upd((d) => { d.basic.ntp = list(e.target.value).slice(0, 5) })} />
      </Field>
      {meta.has_timezone && (
        <Field label="Time zone" hint="DateAndTime timeZone, e.g. Europe/Stockholm; empty leaves the node's default">
          <input list="sg-tz" value={s.basic.timezone || ''} onChange={(e) => upd((d) => { d.basic.timezone = e.target.value || null })} />
          <datalist id="sg-tz">{zones.map((z) => <option key={z} value={z} />)}</datalist>
        </Field>
      )}
    </div>
  )
}

/** The one-port, one-router OAM setup the quick form and the simple wizard use. */
function OamFields({ s, upd, meta, problems }: StepProps) {
  const b = s.basic
  const r = b.routers[0]
  const i = r.interfaces[0]
  const a = i.addresses[0]
  const port = b.ports.find((x) => x.id === i.port) || b.ports[0]
  const own = a.ip && a.ip === meta.node.oam_ip
  const setIface = (fn: (i: Iface, r: Router, d: State) => void) => upd((d) => { const rr = d.basic.routers[0]; fn(rr.interfaces[0], rr, d) })
  const speed = port.autoneg && !port.mode ? 'auto' : (port.mode || 'auto')
  return (
    <div className="form-grid">
      <Field label="OAM port" hint="The baseband's TN port cabled to the OAM network">
        <select value={i.port} onChange={(e) => upd((d) => {
          const v = e.target.value
          d.basic.ports[0] = { ...d.basic.ports[0], id: v }
          d.basic.ports = d.basic.ports.slice(0, 1)
          d.basic.routers[0].interfaces[0].port = v
        })}>
          {meta.tn_ports.map((p) => <option key={p} value={p}>{p.replace('_', ' ')}</option>)}
        </select>
      </Field>
      <Field label="Speed" hint={speed === 'auto' ? 'Auto-negotiate' : 'Fixed speed, auto-negotiation off'} error={fieldErr(problems, 'ports')}>
        <select value={speed} onChange={(e) => upd((d) => {
          const v = e.target.value
          const pp = d.basic.ports.find((x) => x.id === i.port) || d.basic.ports[0]
          if (v === 'auto') { pp.autoneg = true; pp.mode = null } else { pp.autoneg = false; pp.mode = v }
        })}>
          <option value="auto">Auto-negotiate</option>
          {meta.port_modes.filter((x) => x !== 'ANY').map((x) => <option key={x} value={x}>{x.replace('_', ' ')}</option>)}
        </select>
      </Field>
      <Field label="VLAN" hint={i.vlan == null ? 'Untagged' : 'Tagged with this VLAN id'} error={fieldErr(problems, `routers.${r.id}`)}>
        <div className="row nowrap">
          <label className="row nowrap small"><input type="checkbox" checked={i.vlan != null} onChange={(e) => setIface((ii) => { ii.vlan = e.target.checked ? (ii.vlan ?? 100) : null })} /> Tagged</label>
          {i.vlan != null && <input className="grow" type="number" min={1} max={4094} value={i.vlan} onChange={(e) => setIface((ii) => { ii.vlan = numOrNull(e.target.value) ?? 1 })} />}
        </div>
      </Field>
      <Field label="IP address" hint={own ? `This is ${meta.node.name}'s own address: the new node needs another.` : `IP${i.ipv === 'v4' ? 'v4' : 'v6'} address of the OAM interface`}>
        <input value={a.ip} placeholder={i.ipv === 'v4' ? 'e.g. 192.0.2.10' : 'e.g. 2001:db8::10'} onChange={(e) => setIface((ii) => {
          ii.addresses[0].ip = e.target.value.trim()
          ii.ipv = e.target.value.includes(':') ? 'v6' : 'v4'
        })} />
      </Field>
      <Field label="Prefix length" hint={i.ipv === 'v4' && a.prefix >= 1 && a.prefix <= 32 ? maskOf(a.prefix) : undefined}>
        <input type="number" min={1} max={i.ipv === 'v4' ? 31 : 127} value={a.prefix} onChange={(e) => setIface((ii) => { ii.addresses[0].prefix = numOrNull(e.target.value) ?? 24 })} />
      </Field>
      <Field label="Default gateway" hint="The next router towards your network; the node's default route (0.0.0.0/0) goes through it.">
        <input value={r.gateway || ''} placeholder="e.g. 192.0.2.1" onChange={(e) => setIface((_ii, rr) => { rr.gateway = e.target.value.trim() || null })} />
      </Field>
      <Field label="DNS servers (optional)" hint="Up to 3, comma separated">
        <input value={r.dns.join(', ')} onChange={(e) => setIface((_ii, rr) => { rr.dns = list(e.target.value).slice(0, 3) })} />
      </Field>
      <Field label="Router name" hint="The transport router holding the OAM address (integration files use OAM)">
        <input value={r.id} maxLength={20} onChange={(e) => upd((d) => {
          const old = d.basic.routers[0].id
          d.basic.routers[0].id = e.target.value
          if (d.basic.oam === old || !d.basic.oam) d.basic.oam = e.target.value
        })} />
      </Field>
      <Field label="Baseband unit id" hint="FieldReplaceableUnit id of the baseband (integration files use BB-1)">
        <input value={s.basic.bb_fru} onChange={(e) => upd((d) => { d.basic.bb_fru = e.target.value })} />
      </Field>
    </div>
  )
}

function maskOf(prefix: number) {
  const m = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return [24, 16, 8, 0].map((sh) => (m >>> sh) & 255).join('.')
}

// ======================================================================= wizard steps
function StepNode(p: StepProps) {
  const { s, upd, adv } = p
  return (
    <div className="stack">
      <Section title="Node"><NodeFields {...p} /></Section>
      <Section title="Time"><TimeFields {...p} /></Section>
      {adv && (
        <Section title="Identity on the node (optional)">
          <div className="form-grid">
            <Field label="User label" hint="ManagedElement userLabel">
              <input value={s.basic.user_label || ''} onChange={(e) => upd((d) => { d.basic.user_label = e.target.value || null })} />
            </Field>
            <Field label="Site location" hint="ManagedElement siteLocation">
              <input value={s.basic.site_location || ''} onChange={(e) => upd((d) => { d.basic.site_location = e.target.value || null })} />
            </Field>
          </div>
        </Section>
      )}
    </div>
  )
}

function StepTransport(p: StepProps) {
  if (!p.adv) return <div className="stack"><Section title="OAM transport"><OamFields {...p} /></Section></div>
  return <TransportAdvanced {...p} />
}

function TransportAdvanced({ s, upd, meta, problems }: StepProps) {
  const b = s.basic
  const oamChoices = b.routers.flatMap((r) => [r.id, ...r.interfaces.flatMap((i) => i.addresses.map((a) => `${r.id}/${i.id}/${a.id}`))])
  return (
    <div className="stack">
      <Section title="Ethernet ports" actions={<button className="btn sm" onClick={() => upd((d) => { const free = meta.tn_ports.find((t) => !d.basic.ports.some((x) => x.id === t)) || 'TN_B'; d.basic.ports.push({ id: free, autoneg: true, mode: null }) })}><I.plus /> Port</button>}>
        <table className="sg-table">
          <thead><tr><th>TN port</th><th>Auto-negotiation</th><th>Operating mode</th><th /></tr></thead>
          <tbody>
            {b.ports.map((pt, k) => (
              <tr key={k}>
                <td><select value={pt.id} onChange={(e) => upd((d) => { const old = d.basic.ports[k].id; d.basic.ports[k].id = e.target.value; d.basic.routers.forEach((r) => r.interfaces.forEach((i) => { if (i.port === old) i.port = e.target.value })) })}>{meta.tn_ports.map((t) => <option key={t}>{t}</option>)}</select></td>
                <td><input type="checkbox" checked={pt.autoneg} onChange={(e) => upd((d) => { d.basic.ports[k].autoneg = e.target.checked })} aria-label="Auto-negotiation" /></td>
                <td><select value={pt.mode || ''} onChange={(e) => upd((d) => { d.basic.ports[k].mode = e.target.value || null })}>
                  <option value="">{pt.autoneg ? 'ANY (negotiate)' : 'not set'}</option>
                  {meta.port_modes.map((x) => <option key={x} value={x}>{x}</option>)}
                </select></td>
                <td className="right">{b.ports.length > 1 && <button className="btn ghost sm icon" aria-label="Remove port" onClick={() => upd((d) => { d.basic.ports.splice(k, 1) })}><I.trash /></button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {fieldErr(problems, 'ports') && <div className="err small">{fieldErr(problems, 'ports')}</div>}
      </Section>

      {b.routers.map((r, ri) => (
        <Section key={ri} title={`Router ${r.id || '?'}`} actions={b.routers.length > 1 ? <button className="btn ghost sm" onClick={() => upd((d) => { d.basic.routers.splice(ri, 1) })}><I.trash /> Remove</button> : undefined}>
          <div className="form-grid">
            <Field label="Router name" hint="The Router MO id: a virtual router with its own interfaces, addresses and routes." error={fieldErr(problems, `routers.${r.id}`)}><input value={r.id} maxLength={20} onChange={(e) => upd((d) => { const old = d.basic.routers[ri].id; d.basic.routers[ri].id = e.target.value; if (d.basic.oam.split('/')[0] === old) d.basic.oam = [e.target.value, ...d.basic.oam.split('/').slice(1)].join('/') })} /></Field>
            <Field label="Addressing" hint={r.method === 'DYNAMIC' ? 'DHCP: address, route and DNS from the network' : 'Fixed addresses'}>
              <select value={r.method} onChange={(e) => upd((d) => { d.basic.routers[ri].method = e.target.value as Router['method'] })}><option value="MANUAL">Manual</option><option value="DYNAMIC">DHCP</option></select>
            </Field>
            {r.method === 'MANUAL' && <Field label="Default gateway" hint="The next router for this router's default route."><input value={r.gateway || ''} onChange={(e) => upd((d) => { d.basic.routers[ri].gateway = e.target.value.trim() || null })} /></Field>}
            <Field label="DNS servers" hint="Up to 3"><input value={r.dns.join(', ')} onChange={(e) => upd((d) => { d.basic.routers[ri].dns = list(e.target.value).slice(0, 3) })} /></Field>
          </div>
          <table className="sg-table">
            <thead><tr><th>Interface</th><th>Port</th><th>VLAN</th><th>IP</th><th>Addresses (id ip/prefix)</th><th>MTU</th><th /></tr></thead>
            <tbody>
              {r.interfaces.map((i, ii) => (
                <tr key={ii}>
                  <td><input className="input-sm" value={i.id} onChange={(e) => upd((d) => { d.basic.routers[ri].interfaces[ii].id = e.target.value })} aria-label="Interface id" /></td>
                  <td><select value={i.port} onChange={(e) => upd((d) => { d.basic.routers[ri].interfaces[ii].port = e.target.value })}>{b.ports.map((pt) => <option key={pt.id}>{pt.id}</option>)}</select></td>
                  <td><input className="input-sm" placeholder="untagged" value={i.vlan ?? ''} onChange={(e) => upd((d) => { d.basic.routers[ri].interfaces[ii].vlan = numOrNull(e.target.value) })} aria-label="VLAN id" /></td>
                  <td><select value={i.ipv} onChange={(e) => upd((d) => { d.basic.routers[ri].interfaces[ii].ipv = e.target.value as 'v4' | 'v6' })}><option value="v4">IPv4</option><option value="v6">IPv6</option></select></td>
                  <td>
                    {r.method === 'DYNAMIC' ? <span className="faint small">DHCP</span> : i.addresses.map((a, ai) => (
                      <div key={ai} className="row nowrap sg-addr">
                        <input className="input-sm sg-id" value={a.id} onChange={(e) => upd((d) => { d.basic.routers[ri].interfaces[ii].addresses[ai].id = e.target.value })} aria-label="Address id" />
                        <input className="input-sm" value={a.ip ? `${a.ip}/${a.prefix}` : ''} placeholder="ip/prefix" onChange={(e) => upd((d) => {
                          const [ip, pf] = e.target.value.split('/')
                          const ad = d.basic.routers[ri].interfaces[ii].addresses[ai]
                          ad.ip = (ip || '').trim()
                          ad.prefix = numOrNull(pf || '') ?? ad.prefix
                        })} aria-label="Address" />
                        {i.addresses.length > 1 && <button className="btn ghost sm icon" aria-label="Remove address" onClick={() => upd((d) => { d.basic.routers[ri].interfaces[ii].addresses.splice(ai, 1) })}><I.x /></button>}
                      </div>
                    ))}
                    {r.method === 'MANUAL' && i.addresses.length < 4 && <button className="btn ghost sm" onClick={() => upd((d) => { const al = d.basic.routers[ri].interfaces[ii].addresses; al.push({ id: String(al.length + 1), ip: '', prefix: 24 }) })}><I.plus /> address</button>}
                  </td>
                  <td><input className="input-sm" value={i.mtu ?? ''} placeholder="default" onChange={(e) => upd((d) => { d.basic.routers[ri].interfaces[ii].mtu = numOrNull(e.target.value) })} aria-label="MTU" /></td>
                  <td className="right">{r.interfaces.length > 1 && <button className="btn ghost sm icon" aria-label="Remove interface" onClick={() => upd((d) => { d.basic.routers[ri].interfaces.splice(ii, 1) })}><I.trash /></button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row">
            <button className="btn ghost sm" onClick={() => upd((d) => { const il = d.basic.routers[ri].interfaces; il.push({ id: String(il.length + 1), port: d.basic.ports[0].id, vlan: null, ipv: 'v4', addresses: [{ id: '1', ip: '', prefix: 24 }] }) })}><I.plus /> Interface</button>
            {r.method === 'MANUAL' && <button className="btn ghost sm" onClick={() => upd((d) => { d.basic.routers[ri].routes.push({ id: '', dst: '', next_hops: [] }) })}><I.plus /> Static route</button>}
          </div>
          {r.routes.length > 0 && (
            <table className="sg-table">
              <thead><tr><th>Destination network</th><th>Next hops</th><th>Id</th><th /></tr></thead>
              <tbody>{r.routes.map((rt, k) => (
                <tr key={k}>
                  <td><input className="input-sm" value={rt.dst} placeholder="198.51.100.0/24" onChange={(e) => upd((d) => { d.basic.routers[ri].routes[k].dst = e.target.value.trim() })} aria-label="Destination" /></td>
                  <td><input className="input-sm" value={rt.next_hops.join(', ')} onChange={(e) => upd((d) => { d.basic.routers[ri].routes[k].next_hops = list(e.target.value) })} aria-label="Next hops" /></td>
                  <td><input className="input-sm sg-id" value={rt.id} placeholder={`route${k + 1}`} onChange={(e) => upd((d) => { d.basic.routers[ri].routes[k].id = e.target.value })} aria-label="Route id" /></td>
                  <td className="right"><button className="btn ghost sm icon" aria-label="Remove route" onClick={() => upd((d) => { d.basic.routers[ri].routes.splice(k, 1) })}><I.trash /></button></td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </Section>
      ))}
      <div className="row">
        <button className="btn sm" onClick={() => upd((d) => { d.basic.routers.push({ id: `R${d.basic.routers.length + 1}`, method: 'MANUAL', gateway: null, dns: [], routes: [], interfaces: [{ id: '1', port: d.basic.ports[0].id, vlan: null, ipv: 'v4', addresses: [{ id: '1', ip: '', prefix: 24 }] }] }) })}><I.plus /> Router</button>
      </div>

      <Section title="OAM access and transport options">
        <div className="form-grid">
          <Field label="OAM address" hint="The router (interface/address) the node is managed on" error={fieldErr(problems, 'oam')}>
            <select value={b.oam} onChange={(e) => upd((d) => { d.basic.oam = e.target.value })}>{oamChoices.map((c) => <option key={c}>{c}</option>)}</select>
          </Field>
          <Field label="Baseband unit id" hint="FieldReplaceableUnit id (integration files use BB-1)">
            <input value={b.bb_fru} onChange={(e) => upd((d) => { d.basic.bb_fru = e.target.value })} />
          </Field>
          <Field label="QoS marking" hint="The default DSCP to PCP map, on every interface">
            <label className="row small"><input type="checkbox" checked={b.dscp_map} onChange={(e) => upd((d) => { d.basic.dscp_map = e.target.checked })} /> Create defaultDscpToPcpMapping</label>
          </Field>
          {s.scope === 'remote' && (
            <Field label="Baseband unit MO" hint="Without a Site Equipment file, Site Basic creates and unlocks it">
              <label className="row small"><input type="checkbox" checked={b.create_bb} onChange={(e) => upd((d) => { d.basic.create_bb = e.target.checked })} /> Create the baseband unit</label>
            </Field>
          )}
        </div>
        <div className="sg-features">
          <div className="small muted">Transport licences to activate (they need a key file that includes them):</div>
          {Object.entries(meta.transport_features).map(([cxc, why]) => (
            <label key={cxc} className="row small nowrap"><input type="checkbox" checked={b.features.includes(cxc)} onChange={(e) => upd((d) => { d.basic.features = e.target.checked ? [...d.basic.features, cxc] : d.basic.features.filter((x) => x !== cxc) })} /> <span className="mono">{cxc}</span> <span className="faint">{why}</span></label>
          ))}
        </div>
      </Section>
    </div>
  )
}

// ---------------------------------------------------------------- radios
function StepRadios({ s, upd, meta, adv, problems }: StepProps) {
  const sectors = s.equipment.sectors
  const used = new Set(sectors.map((x) => x.bb_port))
  const nextId = () => String(Math.max(0, ...sectors.map((x) => Number(x.id) || 0)) + 1)
  const add = (kind: 'radio' | 'iru', n = 2) => upd((d) => {
    const id = nextId()
    const port = BB_PORTS.find((x) => !used.has(x)) || 'A'
    d.equipment.sectors.push({ ...clone(meta.sector_defaults), id, kind, bb_port: port, rf_ports: n === 4 ? ['A', 'B', 'C', 'D'] : ['A', 'B'], label: null })
  })
  return (
    <div className="stack">
      <div className="sg-intro"><I.radio /><div>One sector per radio (or per IRU with its Radio Dots). The site's baseband id is <b className="mono">{s.basic.bb_fru}</b>; it and its RI ports are created here, unlocked.</div></div>
      {sectors.length === 0 && <div className="muted">No sectors yet.</div>}
      {sectors.map((x, k) => {
        const setX = (fn: (x: Sector) => void) => upd((d) => fn(d.equipment.sectors[k]))
        const err = fieldErr(problems, `sectors.${x.id}`)
        return (
          <div key={k} className="sg-card">
            <div className="sg-card-head">
              {x.kind === 'radio' ? <I.radio /> : <I.chip />}
              <b>Sector {x.id}</b>
              <span className="faint small">{x.kind === 'radio' ? `Radio, ${x.rf_ports.length} branches` : `IRU, ${x.dots.length} Radio Dot${x.dots.length > 1 ? 's' : ''} (${x.dot_branches} branch)`}</span>
              <span className="grow" />
              <button className="btn ghost sm icon" aria-label={`Remove sector ${x.id}`} onClick={() => upd((d) => { d.equipment.sectors.splice(k, 1) })}><I.trash /></button>
            </div>
            <div className="form-grid">
              <Field label="Sector id" hint="SectorEquipmentFunction id"><input value={x.id} onChange={(e) => setX((y) => { y.id = e.target.value })} /></Field>
              <Field label="Baseband RI port" hint="The baseband port the fibre goes to" error={err}>
                <select value={x.bb_port} onChange={(e) => setX((y) => { y.bb_port = e.target.value })}>{BB_PORTS.map((pt) => <option key={pt} value={pt}>{pt}{used.has(pt) && pt !== x.bb_port ? ' (in use)' : ''}</option>)}</select>
              </Field>
              {x.kind === 'radio' ? (
                <Field label="Antenna branches" hint="2: one cross-polar antenna (2T2R); 4: two (4T4R)">
                  <select value={x.rf_ports.length} onChange={(e) => setX((y) => { y.rf_ports = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].slice(0, Number(e.target.value)) })}>
                    {[1, 2, 4, 8].map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </Field>
              ) : (
                <>
                  <Field label="Radio Dots on RDI ports" hint="The IRU ports that have a Dot">
                    <div className="sg-dots">{[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                      <label key={n} className={`sg-dot ${x.dots.includes(n) ? 'on' : ''}`}><input type="checkbox" checked={x.dots.includes(n)} onChange={(e) => setX((y) => { y.dots = e.target.checked ? [...y.dots, n].sort((a, b) => a - b) : y.dots.filter((v) => v !== n) })} />{n}</label>
                    ))}</div>
                  </Field>
                  <Field label="Dot type" hint="Antenna branches in each radio dot."><select value={x.dot_branches} onChange={(e) => setX((y) => { y.dot_branches = Number(e.target.value) as 2 | 4 | 8 })}><option value={2}>2 branch</option><option value={4}>4 branch</option><option value={8}>8 branch</option></select></Field>
                </>
              )}
              <Field label="Label (optional)" hint="SectorEquipmentFunction userLabel"><input value={x.label || ''} onChange={(e) => setX((y) => { y.label = e.target.value || null })} /></Field>
              {adv && x.kind === 'radio' && (
                <>
                  <Field label="Radio unit id" hint="Default Radio-S<sector>-1"><input value={x.radio_fru || ''} placeholder={`Radio-S${x.id}-1`} onChange={(e) => setX((y) => { y.radio_fru = e.target.value || null })} /></Field>
                  <Field label="RF ports used" hint="In branch order, e.g. A B"><input value={x.rf_ports.join(' ')} onChange={(e) => setX((y) => { y.rf_ports = list(e.target.value).map((v) => v.toUpperCase()) })} /></Field>
                </>
              )}
              {adv && x.kind === 'iru' && (
                <>
                  <Field label="IRU id" hint="Default IRU-S<sector>"><input value={x.iru_fru || ''} placeholder={`IRU-S${x.id}`} onChange={(e) => setX((y) => { y.iru_fru = e.target.value || null })} /></Field>
                  <Field label="IRU fan alarm port" hint="An alarm input on the IRU that reports a failed fan."><label className="row small"><input type="checkbox" checked={x.iru_fan_alarm} onChange={(e) => setX((y) => { y.iru_fan_alarm = e.target.checked })} /> AlarmPort=1 "Fan_failure"</label></Field>
                </>
              )}
              {adv && (
                <>
                  <Field label="Unit data port" hint="The radio's or IRU's RI port"><input value={x.data_port} onChange={(e) => setX((y) => { y.data_port = e.target.value })} /></Field>
                  <Field label="Antenna unit group id" hint="Default: the sector id"><input value={x.aug || ''} placeholder={x.id} onChange={(e) => setX((y) => { y.aug = e.target.value || null })} /></Field>
                </>
              )}
            </div>
          </div>
        )
      })}
      <div className="row">
        <button className="btn" onClick={() => add('radio', 2)}><I.plus /> Radio, 2 branches</button>
        <button className="btn" onClick={() => add('radio', 4)}><I.plus /> Radio, 4 branches</button>
        <button className="btn" onClick={() => add('iru')}><I.plus /> IRU with Radio Dots</button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- LTE
function StepLte({ s, upd, meta, adv, problems }: StepProps) {
  const l = s.lte
  const sectors = s.equipment.sectors
  const addCell = () => upd((d) => {
    const n = d.lte.cells.length + 1
    const sec = sectors[Math.min(n - 1, Math.max(0, sectors.length - 1))]
    d.lte.cells.push({ ...clone(meta.cell_defaults), id: String(n), sector: sec ? sec.id : '1', cell_id: n, pci: n - 1, earfcn: 55990, duplex: 'TDD', special_subframe: meta.tdd.ssp_default ? Number(meta.tdd.ssp_default) : null, subframe_assignment: meta.tdd.subframe.includes(2) ? 2 : meta.tdd.subframe[0] })
  })
  const routerChoices = s.basic.routers.flatMap((r) => r.interfaces.flatMap((i) => i.addresses.map((a) => `${r.id}/${i.id}/${a.id}`)))
  return (
    <div className="stack">
      <Section title="eNodeB">
        <div className="form-grid">
          <Field label="eNB id" hint="0 to 1048575; unique in the network" error={fieldErr(problems, 'lte.enb_id')}><input type="number" value={l.enb_id} onChange={(e) => upd((d) => { d.lte.enb_id = numOrNull(e.target.value) ?? 0 })} /></Field>
          <Field label="MCC" hint="Mobile country code of the network (3 digits)." error={fieldErr(problems, 'lte.mcc')}><input value={l.mcc} maxLength={3} onChange={(e) => upd((d) => { d.lte.mcc = e.target.value.replace(/\D/g, '') })} /></Field>
          <Field label="MNC" hint="2 or 3 digits, as the network uses it (010 is not 10)" error={fieldErr(problems, 'lte.mnc')}><input value={l.mnc} maxLength={3} onChange={(e) => upd((d) => { d.lte.mnc = e.target.value.replace(/\D/g, '') })} /></Field>
          {adv && (
            <Field label="S1 / X2 address" hint="Default: the OAM address" error={fieldErr(problems, 'lte.router')}>
              <select value={l.router} onChange={(e) => upd((d) => { d.lte.router = e.target.value })}><option value="">The OAM address ({s.basic.oam})</option>{routerChoices.map((c) => <option key={c}>{c}</option>)}</select>
            </Field>
          )}
        </div>
      </Section>
      <Section title="MMEs" actions={adv ? <button className="btn sm" onClick={() => upd((d) => { d.lte.mmes.push({ id: String(d.lte.mmes.length + 1), ip1: '', ip2: null }) })}><I.plus /> MME</button> : undefined}>
        {l.mmes.map((mm, k) => (
          <div key={k} className="form-grid">
            {adv && <Field label="Id" hint="TermPointToMme id"><input value={mm.id} onChange={(e) => upd((d) => { d.lte.mmes[k].id = e.target.value })} /></Field>}
            <Field label={`MME${l.mmes.length > 1 ? ` ${k + 1}` : ''} address`} hint="S1 address of the MME (TermPointToMme): where the eNodeB connects to the core." error={fieldErr(problems, `lte.mmes.${mm.id}`)}><input value={mm.ip1} placeholder="e.g. 198.51.100.30" onChange={(e) => upd((d) => { d.lte.mmes[k].ip1 = e.target.value.trim() })} /></Field>
            <Field label="Second address (optional)" hint="SCTP multi-homing"><input value={mm.ip2 || ''} onChange={(e) => upd((d) => { d.lte.mmes[k].ip2 = e.target.value.trim() || null })} /></Field>
            {adv && l.mmes.length > 1 && <div className="sg-rm"><button className="btn ghost sm" onClick={() => upd((d) => { d.lte.mmes.splice(k, 1) })}><I.trash /> Remove</button></div>}
          </div>
        ))}
      </Section>
      <Section title="Cells" actions={<button className="btn sm" onClick={addCell} disabled={!sectors.length} title={!sectors.length ? 'Add a sector first' : undefined}><I.plus /> Cell</button>}>
        {l.cells.length === 0 && <div className="muted">No cells. The radio network file then has only the eNodeB, S1 and MMEs.</div>}
        {l.cells.map((c, k) => {
          const setC = (fn: (c: Cell) => void) => upd((d) => fn(d.lte.cells[k]))
          const e = cellEarfcn(c)
          const band = bandOf(e)
          const err = fieldErr(problems, `lte.cells.${c.id}`)
          const sec = sectors.find((x) => x.id === c.sector)
          const nb = sec ? (sec.kind === 'radio' ? sec.rf_ports.length : ({ 2: 1, 4: 2, 8: 4 }[sec.dot_branches] || 1) * 2) : 2
          return (
            <div key={k} className="sg-card">
              <div className="sg-card-head">
                <I.radio /><b>Cell {c.id}</b>
                <span className="faint small">{band ? `Band ${band.b} ${band.d}` : c.duplex}{mhz(e) ? `, ${mhz(e)} MHz` : ''}, {c.bandwidth} MHz wide, PCI {c.pci}</span>
                <span className="grow" />
                <button className="btn ghost sm icon" aria-label={`Remove cell ${c.id}`} onClick={() => upd((d) => { d.lte.cells.splice(k, 1) })}><I.trash /></button>
              </div>
              {err && <div className="err small" style={{ marginBottom: 8 }}>{err}</div>}
              <div className="form-grid">
                <Field label="Cell name" hint={`${c.duplex === 'TDD' ? 'EUtranCellTDD' : 'EUtranCellFDD'} id`}><input value={c.id} onChange={(ev) => setC((y) => { y.id = ev.target.value })} /></Field>
                <Field label="Sector" hint="The sector (radio and antenna branches) the cell transmits on."><select value={c.sector} onChange={(ev) => setC((y) => { y.sector = ev.target.value })}>{sectors.map((x) => <option key={x.id} value={x.id}>Sector {x.id}{x.label ? ` (${x.label})` : ''}</option>)}</select></Field>
                <Field label="Band" hint="Sets FDD or TDD and the EARFCN range">
                  <select value={band?.b ?? ''} onChange={(ev) => setC((y) => {
                    const b = BANDS.find((x) => x.b === Number(ev.target.value))
                    if (!b) return
                    const mid = b.lo + Math.round((b.hi - b.lo) / 2)
                    y.duplex = b.d
                    if (b.d === 'TDD') { y.earfcn = mid; y.earfcn_dl = null; y.earfcn_ul = null } else { y.earfcn = null; y.earfcn_dl = mid; y.earfcn_ul = mid + (b.ul || 18000) }
                  })}>
                    <option value="" disabled>Choose…</option>
                    {BANDS.map((b) => <option key={b.b} value={b.b}>Band {b.b} ({b.d}, {b.f} MHz)</option>)}
                  </select>
                </Field>
                <Field label={c.duplex === 'TDD' ? 'EARFCN' : 'Downlink EARFCN'} hint={mhz(e) ? `${mhz(e)} MHz${band ? ` (band ${band.b}: ${band.lo} to ${band.hi})` : ''}` : 'Not in a known band'}>
                  <input type="number" value={e ?? ''} onChange={(ev) => setC((y) => {
                    const v = numOrNull(ev.target.value)
                    if (y.duplex === 'TDD') y.earfcn = v
                    else {
                      y.earfcn_dl = v
                      const b = bandOf(v)
                      if (b && !adv && v != null) y.earfcn_ul = v + (b.ul || 18000)
                    }
                  })} />
                </Field>
                {c.duplex === 'FDD' && adv && <Field label="Uplink EARFCN" hint="0: downlink only"><input type="number" value={c.earfcn_ul ?? ''} onChange={(ev) => setC((y) => { y.earfcn_ul = numOrNull(ev.target.value) })} /></Field>}
                <Field label="Bandwidth" hint="Channel width of the carrier."><select value={c.bandwidth} onChange={(ev) => setC((y) => { y.bandwidth = Number(ev.target.value) })}>{BWS.filter((b) => c.duplex === 'FDD' || b >= 5).map((b) => <option key={b} value={b}>{b} MHz</option>)}</select></Field>
                <Field label="PCI" hint={`0 to 503 (group ${Math.floor(c.pci / 3)}, sub ${c.pci % 3})`}><input type="number" min={0} max={503} value={c.pci} onChange={(ev) => setC((y) => { y.pci = numOrNull(ev.target.value) ?? 0 })} /></Field>
                <Field label="Cell id" hint="cellId 0 to 255, unique in this eNodeB"><input type="number" min={0} max={255} value={c.cell_id} onChange={(ev) => setC((y) => { y.cell_id = numOrNull(ev.target.value) ?? 0 })} /></Field>
                <Field label="TAC" hint="Tracking area code: the area the core pages idle UEs in."><input type="number" min={0} max={65535} value={c.tac} onChange={(ev) => setC((y) => { y.tac = numOrNull(ev.target.value) ?? 0 })} /></Field>
                <Field label="Antennas" hint={`TX x RX; the sector has ${nb} branches`}>
                  <select value={`${c.tx}x${c.rx}`} onChange={(ev) => setC((y) => { const [t, r] = ev.target.value.split('x').map(Number); y.tx = t; y.rx = r })}>
                    {[[1, 1], [1, 2], [2, 2], [2, 4], [4, 4], [8, 8]].filter(([t, r]) => t <= nb && r <= nb || (t === c.tx && r === c.rx)).map(([t, r]) => <option key={`${t}x${r}`} value={`${t}x${r}`}>{t}T{r}R</option>)}
                  </select>
                </Field>
                <Field wide label="Max TX power (mW)" hint={`configuredMaxTxPower; empty: node default${meta.max_tx_power_default ? ` (${meta.max_tx_power_default})` : ''}`}>
                  <div className="row" style={{ alignItems: 'flex-start', gap: 14 }}>
                    <input type="number" style={{ width: 130 }} value={c.max_tx_power ?? ''} onChange={(ev) => setC((y) => { y.max_tx_power = numOrNull(ev.target.value) })} />
                    <PowerSlider value={c.max_tx_power} label="Max TX power" min={1} onChange={(v) => setC((y) => { y.max_tx_power = v })} />
                  </div>
                </Field>
                {c.duplex === 'TDD' && (
                  <>
                    <Field label="Subframe assignment" hint="UL/DL configuration; this release allows these"><select value={c.subframe_assignment} onChange={(ev) => setC((y) => { y.subframe_assignment = Number(ev.target.value) })}>{meta.tdd.subframe.map((v) => <option key={v} value={v}>SA{v}</option>)}</select></Field>
                    <Field label="Special subframe pattern" hint="Same for all TDD cells in the band"><select value={c.special_subframe ?? ''} onChange={(ev) => setC((y) => { y.special_subframe = numOrNull(ev.target.value) })}><option value="">Node default{meta.tdd.ssp_default ? ` (${meta.tdd.ssp_default})` : ''}</option>{meta.tdd.ssp.map((v) => <option key={v} value={v}>SSP{v}</option>)}</select></Field>
                  </>
                )}
                {adv && (
                  <>
                    <Field label="RACH root sequence" hint="0 to 837; empty: node default"><input type="number" value={c.rach_root ?? ''} onChange={(ev) => setC((y) => { y.rach_root = numOrNull(ev.target.value) })} /></Field>
                    <Field label="Sector carrier id" hint={`Default ${c.id}_S:${c.sector} (the usual form)`}><input value={c.carrier_id || ''} placeholder={`${c.id}_S:${c.sector}`} onChange={(ev) => setC((y) => { y.carrier_id = ev.target.value || null })} /></Field>
                  </>
                )}
              </div>
            </div>
          )
        })}
        <label className="row small"><input type="checkbox" checked={l.unlock_file} onChange={(e) => upd((d) => { d.lte.unlock_file = e.target.checked })} /> Cells are created locked; also write a separate file that unlocks them</label>
      </Section>
    </div>
  )
}

// ---------------------------------------------------------------- files & format (advanced)
function StepFiles({ s, upd }: StepProps) {
  const [dn, setDn] = useState('')
  const [attr, setAttr] = useState('')
  const [val, setVal] = useState('')
  const parse = (v: string): any => {
    const t = v.trim()
    if (/^-?\d+$/.test(t)) return Number(t)
    if (t === 'true' || t === 'false') return t === 'true'
    if (t.includes(';')) return t.split(';').map((x) => parse(x))
    return t
  }
  return (
    <div className="stack">
      <Section title="NETCONF files">
        <div className="form-grid">
          <Field label="Element style" hint={s.style === 'ecim' ? 'Each MO in its model namespace: what any NETCONF client sends' : 'Bare element names, exactly like ECT writes them'}>
            <select value={s.style} onChange={(e) => upd((d) => { d.style = e.target.value as State['style'] })}><option value="ecim">ECIM namespaces</option><option value="ect">ECT style (no namespaces)</option></select>
          </Field>
          <Field label="Sessions in Site Basic" hint={s.layout.sessions === 'guide' ? "Fingerprint alone first, then everything, then the node name (Ericsson's integration guide)" : 'Two sessions, ebase 2.0.0 then 1.2.0, as ECT writes them'}>
            <select value={s.layout.sessions} onChange={(e) => upd((d) => { d.layout.sessions = e.target.value as Layout['sessions'] })}><option value="guide">As the integration guide says</option><option value="ect">As ECT writes them</option></select>
          </Field>
          {s.layout.sessions === 'guide' && (
            <Field label="ebase version" hint="1.1.0: commit per edit; 2.0.0 is not known to every release">
              <select value={s.layout.ebase} onChange={(e) => upd((d) => { d.layout.ebase = e.target.value })}>{['1.1.0', '1.2.0', '2.0.0', '0.1.0'].map((v) => <option key={v}>{v}</option>)}</select>
            </Field>
          )}
          <Field label="Other files" hint="Site Installation: the LMT integration file with the OAM address. moshell: the same changes as commands.">
            <label className="row small"><input type="checkbox" checked={s.layout.site_installation} onChange={(e) => upd((d) => { d.layout.site_installation = e.target.checked })} /> Site Installation (LMT)</label>
            <label className="row small"><input type="checkbox" checked={s.moshell} onChange={(e) => upd((d) => { d.moshell = e.target.checked })} /> moshell command file</label>
          </Field>
        </div>
      </Section>
      <Section title="Custom MO attributes" actions={<span className="faint small">Written last in Site Basic, checked against the model</span>}>
        {s.basic.custom.length > 0 && (
          <table className="sg-table">
            <thead><tr><th>MO</th><th>Attribute</th><th>Value</th><th /></tr></thead>
            <tbody>{s.basic.custom.flatMap((c, ci) => Object.entries(c.attrs).map(([k, v]) => (
              <tr key={`${ci}.${k}`}>
                <td className="mono small">{c.dn}</td><td className="mono small">{k}</td><td className="mono small">{JSON.stringify(v)}</td>
                <td className="right"><button className="btn ghost sm icon" aria-label="Remove" onClick={() => upd((d) => { delete d.basic.custom[ci].attrs[k]; if (!Object.keys(d.basic.custom[ci].attrs).length) d.basic.custom.splice(ci, 1) })}><I.trash /></button></td>
              </tr>
            )))}</tbody>
          </table>
        )}
        <div className="sg-custom">
          <input className="grow mono" value={dn} placeholder="MO, e.g. SystemFunctions=1,SysM=1,NetconfTls=1" onChange={(e) => setDn(e.target.value)} aria-label="MO" />
          <input className="mono" value={attr} placeholder="attribute" onChange={(e) => setAttr(e.target.value)} aria-label="Attribute" />
          <input className="mono" value={val} placeholder="value (a;b for a list)" onChange={(e) => setVal(e.target.value)} aria-label="Value" />
          <button className="btn" disabled={!dn.trim() || !attr.trim()} onClick={() => {
            upd((d) => {
              const key = dn.trim()
              let c = d.basic.custom.find((x) => x.dn === key)
              if (!c) { c = { dn: key, attrs: {} }; d.basic.custom.push(c) }
              c.attrs[attr.trim()] = parse(val)
            })
            setAttr(''); setVal('')
          }}><I.plus /> Add</button>
        </div>
      </Section>
    </div>
  )
}

// ======================================================================= output
function Output({ s, body, res, err, busy, meta, onStep }: { s: State; body: any; res: Result | null; err: string | null; busy: boolean; meta: Meta; onStep: (n: number) => void }) {
  const [tab, setTab] = useState<string>('')
  const [dl, setDl] = useState(false)
  const toast = useToast()
  const files = res?.files || []
  const explain = tab === '__explain'
  const cur = explain ? undefined : files.find((f) => f.name === tab) || files[0]
  const problems = [...(res?.input || []), ...(res?.check.problems || [])]
  const errors = problems.filter((p) => p.level === 'error')
  const warns = problems.filter((p) => p.level !== 'error' && p.level !== 'info')
  const counts = res?.check.counts
  const download = async () => {
    setDl(true)
    try {
      const r = await fetch(`${API}/zip`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Device': getDevice() || '' }, body: JSON.stringify(body),
      })
      if (!r.ok) {
        const t = await r.text()
        let msg = t
        try { msg = JSON.parse(t).detail || t } catch { /* plain text */ }
        throw new Error(msg)
      }
      const blob = await r.blob()
      const name = (r.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'integration.zip'
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch (e) {
      toast.push('error', errText(e))
    } finally {
      setDl(false)
    }
  }
  return (
    <aside className="sg-out card" aria-label="Generated files">
      <div className="sg-out-head">
        <div>
          <b>Files</b>
          <div className="faint small">
            {busy ? 'Checking…' : res ? `${files.length} files${counts ? `, ${counts.create} MOs created, ${counts.set} set` : ''}` : 'Fill in the form'}
          </div>
        </div>
        <span className="grow" />
        <button className="btn primary" disabled={!res || errors.length > 0 || dl} onClick={download} title={errors.length ? 'Fix the errors first' : 'All files as a zip, with a README and the CIQ variables'}>
          {dl ? <span className="spinner sm" /> : <I.download />} Download zip
        </button>
      </div>
      {err && <ErrorBox error={err} />}
      <div className="sg-checks">
        {res && errors.length === 0 && warns.length === 0 && (
          <div className="sg-ok"><I.checkCircle /> Checked against {meta.node.name}'s model: no problems</div>
        )}
        {[...errors, ...warns].map((p, k) => (
          <button key={k} className={`nrw-issue ${p.level === 'error' ? 'error' : 'warn'} sg-issue`} onClick={() => onStep(stepOf(p, s.adds))} title={s.mode !== 'quick' ? 'Go to the step' : undefined}>
            {p.level === 'error' ? <I.alertOct /> : <I.alertTri />}
            <div>{p.file && <span className="faint">{p.file}{p.dn ? ` ${p.dn.replace('ManagedElement=1,', '')}` : ''}: </span>}{p.text}</div>
          </button>
        ))}
      </div>
      {files.length > 0 && (
        <>
          <div className="sg-tabs" role="tablist">
            {files.map((f) => (
              <button key={f.name} role="tab" aria-selected={cur?.name === f.name} className={cur?.name === f.name ? 'on' : ''} onClick={() => setTab(f.name)} title={f.title}>{f.name}</button>
            ))}
            {res?.mos && <button role="tab" aria-selected={explain} className={explain ? 'on' : ''} onClick={() => setTab('__explain')} title="What every MO and attribute in these files does"><I.info /> Explain</button>}
          </div>
          {explain && res?.mos && <Explain mos={res.mos} />}
          {cur && (
            <div className="sg-file">
              <div className="sg-file-head"><span className="small muted grow">{cur.title}</span><CopyBtn text={cur.text} /></div>
              <pre className="out sg-pre">{cur.text}</pre>
            </div>
          )}
        </>
      )}
      <div className="sg-note faint small"><I.lock /> The files carry the maintenance user's password in clear text, as integration files do. This page does not keep it.</div>
    </aside>
  )
}
