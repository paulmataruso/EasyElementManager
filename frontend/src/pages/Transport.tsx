import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { TablesPage } from '../components/Quick'
import { Card, ErrorBox, Spinner } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useChangeset, useToast } from '../store'

type Plan = {
  ok: boolean; refuse: string[]; validationError: string | null
  preview: string[] | string | null; changes: any[]; summary?: any; note?: string; comment?: string
}
type Topo = {
  routers: { dn: string; routerId: string; interfaces: { dn: string; family: string; encapsulation?: string; addresses: string[] }[] }[]
  l2: { ethernetPorts: { dn: string }[]; vlanPorts: any[]; bridges: string[] }
  sync: { dn: string; telecomStandard?: string; syncEthInputs: { dn: string }[]; ptp: string[]; ntp: string[] } | null
  ospf: { dn: string; instanceId?: number }[]
  ospfv3Supported: boolean
}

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
      {plan.note && <div className="small muted">{plan.note}</div>}
      {lines.length > 0 && <pre className="out" style={{ maxHeight: 220 }}>{lines.join('\n')}</pre>}
      <div className="row">
        <button className="btn primary" onClick={stage}><I.check /> Stage {plan.changes.length} change{plan.changes.length === 1 ? '' : 's'}</button>
        <span className="small muted">Staged only — review the XML in the changeset drawer, then commit there.</span>
      </div>
    </div>
  )
}

function usePlan(endpoint: string) {
  const [plan, setPlan] = useState<Plan | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const run = async (body: any) => {
    setBusy(true); setErr(null); setPlan(null)
    try { setPlan(await api.post<Plan>(endpoint, body)) } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  return { plan, busy, err, run, clear: () => setPlan(null) }
}

function TransportSetup() {
  const [topo, setTopo] = useState<Topo | null>(null)
  const [topoErr, setTopoErr] = useState<string | null>(null)
  const reloadTopo = () => api.get<Topo>('/api/transport').then(setTopo).catch((e) => setTopoErr(errText(e)))
  useEffect(() => { reloadTopo() }, [])

  const [addr, setAddr] = useState('')
  const ipv6 = usePlan('/api/transport/ipv6/plan')
  const synce = usePlan('/api/transport/synce/plan')
  const [sncPort, setSncPort] = useState('')
  const ospf = usePlan('/api/transport/ospf/plan')
  const onStaged = () => setTimeout(reloadTopo, 300)
  useEffect(() => { if (topo?.l2.ethernetPorts.length && !sncPort) setSncPort(topo.l2.ethernetPorts[0].dn) }, [topo])

  if (topoErr) return <ErrorBox error={topoErr} onRetry={reloadTopo} />
  if (!topo) return <Spinner label="Reading transport configuration…" />

  const hasV6 = topo.routers.some((r) => r.interfaces.some((i) => i.family === 'IPv6'))
  const ethPorts = topo.l2.ethernetPorts.map((p) => p.dn)

  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="callout"><I.info /><div className="small">Each wizard builds a change and stages it in the changeset for you to review and commit — nothing is written to the node here.</div></div>

      <Card title="IPv6 addressing" meta={hasV6 ? 'IPv6 already present' : 'no IPv6 yet'}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="small muted">Adds an IPv6 interface dual-stacked on the router's existing VLAN port, plus the address. Point OAM/NTP at it afterwards if you want management over IPv6.</div>
          <div className="field">
            <label>IPv6 address / prefix</label>
            <div className="row nowrap">
              <input className="mono" style={{ flex: 1 }} value={addr} placeholder="2001:db8:1::55/64" onChange={(e) => { setAddr(e.target.value); ipv6.clear() }} />
              <button className="btn" disabled={!addr || ipv6.busy} onClick={() => ipv6.run({ address: addr.trim() })}>{ipv6.busy ? <span className="spinner" /> : <I.play />} Plan</button>
            </div>
          </div>
          {ipv6.err && <ErrorBox error={ipv6.err} />}
          <PreviewStage plan={ipv6.plan} onStaged={onStaged} />
        </div>
      </Card>

      <Card title="SyncE (Synchronous Ethernet)" meta={topo.sync ? `${topo.sync.telecomStandard || ''} · ${topo.sync.syncEthInputs.length} input(s)` : 'no Synchronization MO'}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="small muted">Adds a SyncE frequency input on an Ethernet port under <span className="mono">Synchronization=1</span>.</div>
          <div className="field">
            <label>Frequency source (Ethernet port)</label>
            <div className="row nowrap">
              <select style={{ flex: 1 }} value={sncPort} onChange={(e) => { setSncPort(e.target.value); synce.clear() }}>
                {ethPorts.map((p) => <option key={p} value={p}>{shortDn(p)}</option>)}
              </select>
              <button className="btn" disabled={!sncPort || synce.busy} onClick={() => synce.run({ ethernetPort: sncPort })}>{synce.busy ? <span className="spinner" /> : <I.play />} Plan</button>
            </div>
          </div>
          {synce.err && <ErrorBox error={synce.err} />}
          <PreviewStage plan={synce.plan} onStaged={onStaged} />
        </div>
      </Card>

      <Card title="OSPF (virtual router routing)" meta={`${topo.ospf.length} instance(s)${topo.ospfv3Supported ? '' : ' · IPv4 only'}`}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="small muted">Creates an <span className="mono">Ospfv2</span> instance on the router. This MOM has no OSPFv3, so OSPF is IPv4-only here. Areas and interfaces are configured after the instance exists.</div>
          <div className="row">
            <button className="btn" disabled={ospf.busy} onClick={() => ospf.run({})}>{ospf.busy ? <span className="spinner" /> : <I.play />} Plan OSPFv2 instance</button>
          </div>
          {ospf.err && <ErrorBox error={ospf.err} />}
          <PreviewStage plan={ospf.plan} onStaged={onStaged} />
        </div>
      </Card>
    </div>
  )
}

function ColiBox({ cmd, title }: { cmd: string; title: string }) {
  const [out, setOut] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true)
    setErr(null)
    try { setOut((await api.post('/api/coli/run', { cmd })).output) } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  return (
    <Card title={title} meta={<span className="mono">{cmd}</span>} actions={<button className="btn sm" onClick={run} disabled={busy}>{busy ? <span className="spinner" /> : <I.play />} Run</button>}>
      {err && <ErrorBox error={err} />}
      {busy && !out && <Spinner label="Running on node…" />}
      {out !== null ? <pre className="out" style={{ maxHeight: 360 }}>{out || '(no output)'}</pre> : !busy && <div className="muted small">Live output from the node's COLI shell.</div>}
    </Card>
  )
}

export default function Transport() {
  return (
    <TablesPage title="Transport" sub="Ethernet, VLANs, routers, IP interfaces and addresses, routes, SCTP" tabs={[
      { id: 'l2', label: 'Ethernet & VLAN', tables: [
        { cls: 'EthernetPort', title: 'Ethernet ports', lock: true, cols: [{ attr: 'administrativeState', label: 'Admin' }, { attr: 'operationalState', label: 'Operational' }, { attr: 'availabilityStatus' }, { attr: 'macAddress', label: 'MAC' }, { attr: 'admOperatingMode', label: 'Configured mode' }, { attr: 'operOperatingMode', label: 'Actual mode' }, { attr: 'autoNegEnable', label: 'Auto-neg' }, { attr: 'mtu', num: true }, { attr: 'encapsulation' }, { attr: 'userLabel' }] },
        { cls: 'VlanPort', title: 'VLAN ports', cols: [{ attr: 'vlanId', label: 'VLAN', num: true }, { attr: 'isTagged', label: 'Tagged' }, { attr: 'encapsulation', label: 'On port' }, { attr: 'reservedBy', label: 'Used by' }, { attr: 'userLabel' }] },
        { cls: 'Bridge', title: 'Bridges', cols: [{ attr: 'port' }, { attr: 'userLabel' }] },
        { cls: 'LagPort', title: 'Link aggregation', lock: true, cols: [{ attr: 'administrativeState', label: 'Admin' }, { attr: 'operationalState', label: 'Operational' }, { attr: 'userLabel' }] },
      ] },
      { id: 'ip', label: 'IP', tables: [
        { cls: 'Router', title: 'Routers', cols: [{ attr: 'ttl', num: true }, { attr: 'hopLimit', num: true }, { attr: 'userLabel' }] },
        { cls: 'InterfaceIPv4', title: 'IPv4 interfaces', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'availabilityStatus' }, { attr: 'encapsulation', label: 'Encapsulation' }, { attr: 'mtu', num: true }, { attr: 'loopback' }, { attr: 'userLabel' }] },
        { cls: 'AddressIPv4', title: 'IPv4 addresses', cols: [{ attr: 'address' }, { attr: 'configurationMode', label: 'Mode' }, { attr: 'usedAddress', label: 'In use' }, { attr: 'reservedBy', label: 'Used by' }] },
        { cls: 'InterfaceIPv6', title: 'IPv6 interfaces', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'encapsulation' }, { attr: 'mtu', num: true }] },
        { cls: 'AddressIPv6', title: 'IPv6 addresses', cols: [{ attr: 'address' }, { attr: 'configurationMode', label: 'Mode' }, { attr: 'usedAddress', label: 'In use' }] },
        { cls: 'Dst', title: 'Static route destinations', cols: [{ attr: 'dst', label: 'Destination' }] },
        { cls: 'NextHop', title: 'Next hops', cols: [{ attr: 'address' }, { attr: 'adminDistance', num: true }, { attr: 'nextHopState', label: 'State' }, { attr: 'bfdMonitoring', label: 'BFD' }] },
        { cls: 'DnsClient', title: 'DNS client', cols: [{ attr: 'serverAddress', label: 'Servers' }, { attr: 'localDomainName', label: 'Domain' }, { attr: 'configurationMode', label: 'Mode' }] },
      ], extra: <ColiBox cmd="/tn/show-ip-route" title="Routing table" /> },
      { id: 'sctp', label: 'SCTP', tables: [
        { cls: 'SctpEndpoint', title: 'SCTP endpoints', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'localIpAddress', label: 'Local IP' }, { attr: 'portNumber', label: 'Port', num: true }, { attr: 'sctpProfile', label: 'Profile' }, { attr: 'reservedBy', label: 'Used by' }] },
        { cls: 'SctpAssociation', title: 'SCTP associations', cols: [{ attr: 'associationState', label: 'State' }, { attr: 'localIpAddress', label: 'Local IP' }, { attr: 'localPortNumber', label: 'Local port', num: true }, { attr: 'remoteIpAddress', label: 'Remote IP' }, { attr: 'remotePortNumber', label: 'Remote port', num: true }, { attr: 'pmtudSctpPduSize', label: 'PMTU', num: true }] },
        { cls: 'SctpProfile', title: 'SCTP profiles', cols: [{ attr: 'heartbeatInterval', label: 'HB interval', num: true }, { attr: 'maxRetransmissionAttempt', label: 'Max retrans', num: true }, { attr: 'initRto', label: 'Init RTO', num: true }, { attr: 'minRto', label: 'Min RTO', num: true }, { attr: 'maxRto', label: 'Max RTO', num: true }] },
      ] },
      { id: 'qos', label: 'QoS & security', tables: [
        { cls: 'DscpPcpMap', title: 'DSCP → PCP maps', cols: [{ attr: 'userLabel' }] },
        { cls: 'QueueSystem', title: 'Queue systems', cols: [{ attr: 'userLabel' }] },
        { cls: 'IpsecTunnel', title: 'IPsec tunnels', cols: [{ attr: 'operationalState', label: 'Operational' }, { attr: 'localAddress' }, { attr: 'remoteAddress' }] },
        { cls: 'AclIpv4', title: 'IPv4 ACLs', cols: [{ attr: 'userLabel' }] },
      ] },
      { id: 'setup', label: 'Guided setup', tables: [], extra: <TransportSetup /> },
    ]} />
  )
}
