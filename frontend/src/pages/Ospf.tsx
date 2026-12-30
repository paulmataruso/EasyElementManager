import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { AddBtn, AttrEdit, DeleteBtn, EditInBrowser } from '../components/MoEdit'
import { Card, Empty, ErrorBox, Spinner } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn } from '../store'

type Child = { dn: string; id: string }
type Area = { dn: string; areaId?: number; ospfAreaId?: string; userLabel?: string; interfaces: Child[]; stubs: Child[]; nssas: Child[] }
type Redist = { dn: string; redistributeId?: string; routeType?: string; metric?: number; metricType?: string; userLabel?: string }
type Inst = {
  dn: string; instanceId?: number; ospfv2Id?: string; routerId?: string; referenceBandwidth?: number
  adminDistanceIntra?: number; adminDistanceInter?: number; adminDistanceExternal?: number
  minHoldTime?: number; maxHoldTime?: number; userLabel?: string; areas: Area[]; redistributes: Redist[]
}
type State = { instances: Inst[]; routers: { dn: string; hasOspf: boolean }[]; ospfv3Supported: boolean }

/** A compact add/delete list for an area's leaf children (interfaces, stub, NSSA). */
function ChildList({ title, parentDn, cls, items, onReload }: { title: string; parentDn: string; cls: string; items: Child[]; onReload: () => void }) {
  return (
    <div className="stack" style={{ gap: 5 }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="small" style={{ fontWeight: 600 }}>{title} <span className="muted">({items.length})</span></span>
        <AddBtn parentDn={parentDn} cls={cls} label="Add" onAdded={onReload} small />
      </div>
      {items.length > 0 && (
        <div className="stack" style={{ gap: 3 }}>
          {items.map((it) => (
            <div key={it.dn} className="row" style={{ justifyContent: 'space-between', padding: '3px 8px', background: 'var(--surface-1)', borderRadius: 6 }}>
              <span className="mono small">{cls}={it.id}</span>
              <div className="row nowrap" style={{ gap: 6 }}><EditInBrowser dn={it.dn} /><DeleteBtn dn={it.dn} /></div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function AreaBlock({ area, onReload }: { area: Area; onReload: () => void }) {
  return (
    <div className="stack" style={{ gap: 10, border: '1px solid var(--hairline)', borderRadius: 8, padding: 12 }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span style={{ fontWeight: 600 }}>Area <span className="mono">{area.ospfAreaId || area.areaId}</span></span>
        <div className="row nowrap" style={{ gap: 6 }}><EditInBrowser dn={area.dn} /><DeleteBtn dn={area.dn} label="Delete area" /></div>
      </div>
      <div className="grid cols-3" style={{ gap: 12 }}>
        <AttrEdit dn={area.dn} cls="Area" attr="ospfAreaId" value={area.ospfAreaId} label="Area ID" hint="dotted, e.g. 0.0.0.0" />
        <AttrEdit dn={area.dn} cls="Area" attr="userLabel" value={area.userLabel} label="Name" />
      </div>
      <div className="grid cols-3" style={{ gap: 14 }}>
        <ChildList title="Interfaces" parentDn={area.dn} cls="Interface" items={area.interfaces} onReload={onReload} />
        <ChildList title="Stub" parentDn={area.dn} cls="Stub" items={area.stubs} onReload={onReload} />
        <ChildList title="NSSA" parentDn={area.dn} cls="Nssa" items={area.nssas} onReload={onReload} />
      </div>
    </div>
  )
}

function Instance({ inst, onReload }: { inst: Inst; onReload: () => void }) {
  return (
    <Card title={`OSPFv2 instance ${inst.instanceId ?? ''}`} meta={inst.routerId ? `router-id ${inst.routerId}` : shortDn(inst.dn)}
      actions={<div className="row nowrap" style={{ gap: 6 }}><EditInBrowser dn={inst.dn} /><DeleteBtn dn={inst.dn} label="Delete instance" /></div>}>
      <div className="stack" style={{ gap: 16 }}>
        <div className="grid cols-4" style={{ gap: 12 }}>
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="routerId" value={inst.routerId} label="Router ID" hint="dotted, e.g. 10.0.2.55" />
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="referenceBandwidth" value={inst.referenceBandwidth} label="Reference bandwidth" hint="Mbps" />
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="minHoldTime" value={inst.minHoldTime} label="Min hold time" hint="ms" />
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="maxHoldTime" value={inst.maxHoldTime} label="Max hold time" hint="ms" />
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="adminDistanceIntra" value={inst.adminDistanceIntra} label="Admin distance · intra" />
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="adminDistanceInter" value={inst.adminDistanceInter} label="Admin distance · inter" />
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="adminDistanceExternal" value={inst.adminDistanceExternal} label="Admin distance · external" />
          <AttrEdit dn={inst.dn} cls="Ospfv2" attr="userLabel" value={inst.userLabel} label="Name" />
        </div>

        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0, fontSize: 14 }}>Areas <span className="muted small">({inst.areas.length})</span></h3>
            <AddBtn parentDn={inst.dn} cls="Area" label="Add area" onAdded={onReload} />
          </div>
          {inst.areas.length === 0 ? <Empty>No areas. Add at least the backbone area (0.0.0.0).</Empty>
            : inst.areas.map((a) => <AreaBlock key={a.dn} area={a} onReload={onReload} />)}
        </div>

        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0, fontSize: 14 }}>Route redistribution <span className="muted small">({inst.redistributes.length})</span></h3>
            <AddBtn parentDn={inst.dn} cls="Redistribute" label="Add redistribution" onAdded={onReload} />
          </div>
          {inst.redistributes.length > 0 && (
            <table className="t">
              <thead><tr><th>Id</th><th>Route type</th><th>Metric</th><th>Metric type</th><th>Name</th><th /></tr></thead>
              <tbody>
                {inst.redistributes.map((r) => (
                  <tr key={r.dn}>
                    <td className="mono small">{r.redistributeId}</td>
                    <td className="small">{r.routeType || '—'}</td>
                    <td className="mono small">{r.metric ?? '—'}</td>
                    <td className="small">{r.metricType || '—'}</td>
                    <td className="small">{r.userLabel || '—'}</td>
                    <td><div className="row nowrap" style={{ gap: 6, justifyContent: 'flex-end' }}><EditInBrowser dn={r.dn} /><DeleteBtn dn={r.dn} /></div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Card>
  )
}

export default function Ospf() {
  const [st, setSt] = useState<State | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const load = () => api.get<State>('/api/transport/ospf').then(setSt).catch((e) => setErr(errText(e)))
  useEffect(() => { load() }, [])

  if (err) return <ErrorBox error={err} onRetry={load} />
  if (!st) return <Spinner label="Reading OSPF configuration…" />

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>OSPF</h1><div className="sub">OSPFv2 routing on the virtual routers: instances, areas, area interfaces and route redistribution. Every change stages into the changeset for review.</div></div>
      </div>

      <div className="stack" style={{ gap: 14 }}>
        <div className="callout"><I.info /><div className="small">This node's model has no OSPFv3, so OSPF is IPv4-only here. Create an instance on a router, then add the backbone area and its interfaces.</div></div>

        {st.instances.length === 0 && (
          <Card title="OSPFv2 instances" meta="none yet">
            <div className="stack" style={{ gap: 10 }}>
              <Empty>No OSPF instances. Create one on a router to begin.</Empty>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {st.routers.map((r) => <AddBtn key={r.dn} parentDn={r.dn} cls="Ospfv2" label={`Add instance on ${shortDn(r.dn)}`} onAdded={load} />)}
              </div>
            </div>
          </Card>
        )}

        {st.instances.map((inst) => <Instance key={inst.dn} inst={inst} onReload={load} />)}

        {st.instances.length > 0 && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {st.routers.filter((r) => !r.hasOspf).map((r) => <AddBtn key={r.dn} parentDn={r.dn} cls="Ospfv2" label={`Add instance on ${shortDn(r.dn)}`} onAdded={load} />)}
          </div>
        )}
      </div>
    </div>
  )
}
