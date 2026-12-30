import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { AddBtn, AttrEdit, DeleteBtn, EditInBrowser } from '../components/MoEdit'
import { Card, Empty, ErrorBox, Spinner } from '../components/ui'
import { errText, shortDn } from '../store'

type Input = {
  dn: string; encapsulation?: string; operationalState?: string; syncEthStatus?: string
  syncEthPhysical?: string; receivedSsmCode?: string; syncEMasterId?: string; partialChain?: boolean
}
type Clock = {
  dn: string; selectionProcessMode?: string; freqDeviationThreshold?: number; bfnOffset?: number
  radioClockState?: string; clockOperQuality?: string; clockSettledQuality?: string
  currentRadioClockReference?: string; timeSyncAssistanceState?: string
}
type State = {
  sync: { dn: string; telecomStandard?: string; fixedPosition?: boolean } | null
  inputs: Input[]; clocks: Clock[]
  ethernetPorts: { dn: string; used: boolean; operationalState?: string }[]
}

export default function SyncE() {
  const [st, setSt] = useState<State | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const load = () => api.get<State>('/api/transport/synce').then(setSt).catch((e) => setErr(errText(e)))
  useEffect(() => { load() }, [])

  if (err) return <ErrorBox error={err} onRetry={load} />
  if (!st) return <Spinner label="Reading synchronization…" />

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>SyncE</h1><div className="sub">Synchronous Ethernet: the Synchronization profile, frequency inputs and the radio equipment (EEC) clock. Every change stages into the changeset for review.</div></div>
      </div>

      <div className="stack" style={{ gap: 14 }}>
        {st.sync ? (
          <Card title="Synchronization profile" meta={shortDn(st.sync.dn)} actions={<EditInBrowser dn={st.sync.dn} />}>
            <div className="grid cols-3" style={{ gap: 12 }}>
              <AttrEdit dn={st.sync.dn} cls="Synchronization" attr="telecomStandard" value={st.sync.telecomStandard} label="Telecom standard" hint="SSM quality-level scheme" />
              <AttrEdit dn={st.sync.dn} cls="Synchronization" attr="fixedPosition" value={st.sync.fixedPosition} label="Fixed position" />
            </div>
          </Card>
        ) : <Card title="Synchronization profile"><Empty>No Synchronization MO on this node.</Empty></Card>}

        <Card title="SyncE frequency inputs" meta={`${st.inputs.length} input${st.inputs.length === 1 ? '' : 's'}`}
          actions={st.sync ? <AddBtn parentDn={st.sync.dn} cls="SyncEthInput" label="Add input" onAdded={load} /> : undefined}>
          {st.inputs.length === 0 ? <Empty>No SyncEth inputs. Add one on an Ethernet port to use it as a frequency source.</Empty> : (
            <table className="t">
              <thead><tr><th>Input</th><th>Source port</th><th>Status</th><th>Phys</th><th>Received SSM</th><th>Master ID</th><th /></tr></thead>
              <tbody>
                {st.inputs.map((i) => (
                  <tr key={i.dn}>
                    <td className="mono small">{shortDn(i.dn)}</td>
                    <td className="mono small">{i.encapsulation ? shortDn(i.encapsulation) : '—'}</td>
                    <td className="small">{i.syncEthStatus || i.operationalState || '—'}{i.partialChain ? ' · partial' : ''}</td>
                    <td className="small muted">{i.syncEthPhysical || '—'}</td>
                    <td className="mono small">{i.receivedSsmCode || '—'}</td>
                    <td className="mono small">{i.syncEMasterId || '—'}</td>
                    <td><div className="row nowrap" style={{ gap: 6, justifyContent: 'flex-end' }}><EditInBrowser dn={i.dn} /><DeleteBtn dn={i.dn} /></div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        {st.clocks.map((c) => (
          <Card key={c.dn} title="Radio equipment clock (EEC)" meta={c.radioClockState} actions={<EditInBrowser dn={c.dn} />}>
            <div className="grid cols-3" style={{ gap: 12 }}>
              <AttrEdit dn={c.dn} cls="RadioEquipmentClock" attr="selectionProcessMode" value={c.selectionProcessMode} label="Selection process mode" />
              <AttrEdit dn={c.dn} cls="RadioEquipmentClock" attr="freqDeviationThreshold" value={c.freqDeviationThreshold} label="Freq deviation threshold" hint="ppb" />
              <AttrEdit dn={c.dn} cls="RadioEquipmentClock" attr="bfnOffset" value={c.bfnOffset} label="BFN offset" />
            </div>
            <div className="row" style={{ gap: 18, marginTop: 10, flexWrap: 'wrap' }}>
              <span className="small muted">State <b className="mono" style={{ color: 'var(--ink)' }}>{c.radioClockState || '—'}</b></span>
              <span className="small muted">Oper quality <b className="mono" style={{ color: 'var(--ink)' }}>{c.clockOperQuality || '—'}</b></span>
              <span className="small muted">Settled quality <b className="mono" style={{ color: 'var(--ink)' }}>{c.clockSettledQuality || '—'}</b></span>
              <span className="small muted">Time sync <b className="mono" style={{ color: 'var(--ink)' }}>{c.timeSyncAssistanceState || '—'}</b></span>
            </div>
          </Card>
        ))}
      </div>
    </div>
  )
}
