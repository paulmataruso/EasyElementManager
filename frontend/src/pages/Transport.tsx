import React, { useState } from 'react'
import { api } from '../api'
import { TablesPage } from '../components/Quick'
import { Card, ErrorBox, Spinner } from '../components/ui'
import { I } from '../icons'
import { errText } from '../store'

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
    ]} />
  )
}
