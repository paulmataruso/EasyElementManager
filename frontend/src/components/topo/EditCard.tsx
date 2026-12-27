// Edit form for one topology card: just the settings that belong to that card (a cell and its carrier, the MME link,
// the NTP server, the router's address, VLAN and gateway, the radio's ports, ...), read live from the node, typed and
// explained by the node's own model. Apply sends the changed values as one NETCONF transaction (/api/config/commit,
// journaled and undoable from History) after a confirmation that lists every change. No wizard: a change that needs
// the cell locked says so; the guided tasks (right-click > Tasks) do lock / change / unlock in one go.
import React, { useEffect, useMemo, useState } from 'react'
import { api, AttrDef, getDevice, q as qs } from '../../api'
import { I } from '../../icons'
import { shortDn, useMom } from '../../store'
import { Desc, Flags } from '../CreateMo'
import { PowerMaxCtx, powerText } from '../Power'
import { useQuickCommit } from '../Quick'
import { Modal, Spinner } from '../ui'
import { typeLabel, validate, ValueEditor, ValueView } from '../Value'
import type { GNode } from './model'
import '../../styles/editcard.css'
import { KIND } from './model'

type Mo = { dn: string; q: string | null; attributes: Record<string, any>; children: { class: string; id: string; q?: string }[] }
type Section = { key: string; title: string; mo: Mo; fields: string[]; note?: React.ReactNode; powerMax?: number | null }

const LABEL: Record<string, string> = {
  userLabel: 'Name (user label)', earfcndl: 'DL EARFCN', earfcnul: 'UL EARFCN', earfcn: 'EARFCN',
  dlChannelBandwidth: 'DL bandwidth', ulChannelBandwidth: 'UL bandwidth', channelBandwidth: 'Bandwidth',
  physicalLayerCellIdGroup: 'PCI group (0–167)', physicalLayerSubCellId: 'PCI sub-cell (0–2)', tac: 'Tracking area code (TAC)',
  cellId: 'Cell ID', dl256QamEnabled: 'Downlink 256-QAM', ul64qamEnabled: 'Uplink 64-QAM', ul256qamEnabled: 'Uplink 256-QAM',
  ul256QamEnabled: 'Uplink 256-QAM', qRxLevMin: 'Minimum RX level (qRxLevMin)', cellBarred: 'Cell barred',
  configuredMaxTxPower: 'Maximum output power', nRPCI: 'PCI', nRTAC: 'TAC', cellLocalId: 'Cell local ID', ssbFrequency: 'SSB frequency',
  arfcnDL: 'DL ARFCN', arfcnUL: 'UL ARFCN', bSChannelBwDL: 'DL bandwidth', bSChannelBwUL: 'UL bandwidth',
  ipAddress1: 'Address 1', ipAddress2: 'Address 2', ipv6Address1: 'IPv6 address 1', ipv6Address2: 'IPv6 address 2', domainName: 'Domain name',
  serverAddress: 'Server address', priority: 'Priority', adminQualityLevel: 'Quality level (admin)', syncServerNtpIpAddress: 'NTP server for frequency sync',
  address: 'Address', vlanId: 'VLAN ID', mtu: 'MTU', siteLocation: 'Site location', vswrSupervisionActive: 'VSWR supervision',
  ipAddress: 'Address', ipv6Address: 'IPv6 address', mixedModeRadio: 'Mixed mode radio', admOperatingMode: 'Speed / duplex', autoNegEnable: 'Auto-negotiation',
}
const ME = 'ManagedElement=1'
const refs = (v: any): string[] => (Array.isArray(v) ? v : v ? [v] : []).filter((x: any) => typeof x === 'string' && x.startsWith(ME))
const last = (dn: string) => { const r = dn.split(',').pop() || ''; const i = r.indexOf('='); return [r.slice(0, i), r.slice(i + 1)] as const }
const kids = (m: Mo, cls: string) => m.children.filter((c) => c.class === cls).map((c) => `${m.dn},${c.class}=${c.id}`)
const read = (dn: string) => api.get<Mo>(`/api/mo?${qs({ dn })}`)
const same = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Kinds of cards that get an Edit button (the diagram's main cards with an MO behind them). */
export const EDITABLE = new Set(['lte', 'nr', 'mme', 'amf', 'ntp', 'sync', 'router', 'baseband', 'radio', 'iru', 'radiodot',
  'x2', 'x2nr', 'xn', 'sector', 'carrier', 'nrcarrier', 'tnport'])
export const editable = (n: GNode) => !!n.dn && EDITABLE.has(n.kind)

/** The sections of the form for a card: which MOs, which of their settings. */
async function sectionsFor(n: GNode): Promise<Section[]> {
  const dn = n.dn!
  const out: Section[] = []
  const add = (key: string, title: string, mo: Mo, fields: string[], extra: Partial<Section> = {}) => out.push({ key, title, mo, fields, ...extra })
  const hwOf = async (sef?: string) => {
    if (!sef) return null
    const s = await read(sef).catch(() => null)
    const v = s?.attributes.availableHwOutputPower
    return typeof v === 'number' && v > 0 ? v : null
  }
  const mo = await read(dn)
  const a = mo.attributes
  const cls = last(dn)[0]
  switch (n.kind) {
    case 'lte': {
      const fdd = cls === 'EUtranCellFDD'
      add('cell', `Cell ${last(dn)[1]}`, mo, ['userLabel', ...(fdd ? ['earfcndl', 'earfcnul', 'dlChannelBandwidth', 'ulChannelBandwidth'] : ['earfcn', 'channelBandwidth']),
        'physicalLayerCellIdGroup', 'physicalLayerSubCellId', 'tac', 'cellId', 'dl256QamEnabled', 'ul64qamEnabled', 'ul256qamEnabled', 'qRxLevMin'])
      for (const sc of refs(a.sectorCarrierRef).slice(0, 2)) {
        const s = await read(sc)
        add(`sc:${sc}`, `Sector carrier ${last(sc)[1]}`, s, ['configuredMaxTxPower'], { powerMax: await hwOf(refs(s.attributes.sectorFunctionRef)[0]) })
      }
      break
    }
    case 'nr': {
      add('cell', `NR cell ${last(dn)[1]}`, mo, ['userLabel', 'nRPCI', 'nRTAC', 'cellLocalId', 'ssbFrequency', 'dl256QamEnabled', 'ul256QamEnabled'])
      for (const sc of refs(a.nRSectorCarrierRef).slice(0, 2)) {
        const s = await read(sc)
        add(`sc:${sc}`, `NR sector carrier ${last(sc)[1]}`, s, ['arfcnDL', 'arfcnUL', 'bSChannelBwDL', 'bSChannelBwUL', 'configuredMaxTxPower'],
          { powerMax: await hwOf(refs(s.attributes.sectorEquipmentFunctionRef)[0]) })
      }
      break
    }
    case 'carrier':
      add('sc', `Sector carrier ${last(dn)[1]}`, mo, ['configuredMaxTxPower'], { powerMax: await hwOf(refs(a.sectorFunctionRef)[0]) })
      break
    case 'nrcarrier':
      add('sc', `NR sector carrier ${last(dn)[1]}`, mo, ['arfcnDL', 'arfcnUL', 'bSChannelBwDL', 'bSChannelBwUL', 'configuredMaxTxPower'],
        { powerMax: await hwOf(refs(a.sectorEquipmentFunctionRef)[0]) })
      break
    case 'mme': case 'amf':
      add('tp', n.kind === 'mme' ? 'MME link' : 'AMF link', mo, ['ipAddress1', 'ipAddress2', 'ipv6Address1', 'ipv6Address2', 'domainName', 'userLabel', 'ipv4Address1', 'ipv4Address2'])
      break
    case 'x2': case 'x2nr': case 'xn':
      add('tp', KIND[n.kind] || 'Peer', mo, ['ipAddress', 'ipv6Address', 'domainName', 'ipv4Address', 'userLabel'])
      break
    case 'ntp':
      add('ntp', 'NTP server', mo, ['serverAddress', 'userLabel'])
      break
    case 'sync': {
      add('ref', 'Sync reference', mo, ['priority', 'adminQualityLevel'])
      const enc = refs(a.encapsulation)[0]
      if (enc && last(enc)[0] === 'NtpFrequencySync') add('nfs', 'NTP frequency sync', await read(enc), ['syncServerNtpIpAddress'])
      break
    }
    case 'router': {
      for (const ifc of kids(mo, 'InterfaceIPv4')) {
        const im = await read(ifc)
        add(`if:${ifc}`, `Interface ${last(ifc)[1]}`, im, ['mtu', 'userLabel'])
        for (const ad of kids(im, 'AddressIPv4')) add(`ad:${ad}`, `IPv4 address ${last(ad)[1]}`, await read(ad), ['address'])
        const vp = refs(im.attributes.encapsulation).find((r) => last(r)[0] === 'VlanPort')
        if (vp) add(`vl:${vp}`, `VLAN port ${last(vp)[1]}`, await read(vp), ['vlanId'])
      }
      for (const rt of kids(mo, 'RouteTableIPv4Static')) {
        const rm = await read(rt)
        for (const d of kids(rm, 'Dst')) {
          const dm = await read(d)
          const name = dm.attributes.dst === '0.0.0.0/0' ? 'Default gateway' : `Route to ${dm.attributes.dst}`
          for (const nh of kids(dm, 'NextHop')) add(`nh:${nh}`, `${name} (next hop ${last(nh)[1]})`, await read(nh), ['address'])
        }
      }
      break
    }
    case 'tnport': {
      const eth = refs(a.reservedBy).find((r) => last(r)[0] === 'EthernetPort')
      if (eth) add('eth', `Ethernet port ${last(eth)[1]}`, await read(eth), ['admOperatingMode', 'autoNegEnable', 'mtu', 'userLabel'])
      else add('tn', `TN port ${last(dn)[1]}`, mo, ['userLabel'])
      break
    }
    case 'baseband':
      add('fru', n.label, mo, ['userLabel'])
      add('me', 'Node', await read(ME), ['userLabel', 'siteLocation'])
      break
    case 'radio': case 'iru': case 'radiodot': {
      add('fru', n.label, mo, ['userLabel'])
      for (const p of kids(mo, 'RfPort')) add(`rf:${p}`, `RF port ${last(p)[1]}`, await read(p), ['vswrSupervisionActive'])
      break
    }
    case 'sector':
      add('sef', `Sector ${last(dn)[1]}`, mo, ['userLabel', 'mixedModeRadio'])
      break
    default:
      add('mo', n.label, mo, ['userLabel'])
  }
  return out
}

export function EditCardDialog({ node, onClose, onDone }: { node: GNode; onClose: () => void; onDone: () => void }) {
  const mom = useMom()
  const commit = useQuickCommit()
  const [secs, setSecs] = useState<Section[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [vals, setVals] = useState<Record<string, Record<string, any>>>({})   // dn -> attr -> new value
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let off = false
    sectionsFor(node).then((s) => { if (!off) setSecs(s) }).catch((e) => { if (!off) setErr(String(e?.message || e)) })
    return () => { off = true }
  }, [node.dn])

  const defOf = (s: Section, attr: string): AttrDef | undefined => mom.cls(s.mo.q)?.attributes.find((x) => x.name === attr)
  // fields the model has and lets us write
  const shown = useMemo(() => (secs || []).map((s) => ({ s, fields: s.fields.filter((f) => { const d = defOf(s, f); return d && !d.readOnly && !d.key }) }))
    .filter((x) => x.fields.length), [secs, mom.mom])
  const cur = (s: Section, f: string) => (vals[s.mo.dn] && f in vals[s.mo.dn] ? vals[s.mo.dn][f] : s.mo.attributes[f])
  const set = (s: Section, f: string, v: any) => setVals((x) => ({ ...x, [s.mo.dn]: { ...(x[s.mo.dn] || {}), [f]: v } }))
  const changes = shown.flatMap(({ s, fields }) => {
    const attrs: Record<string, any> = {}
    for (const f of fields) if (vals[s.mo.dn] && f in vals[s.mo.dn] && !same(vals[s.mo.dn][f], s.mo.attributes[f])) attrs[f] = vals[s.mo.dn][f]
    return Object.keys(attrs).length ? [{ s, attrs }] : []
  })
  const errors = changes.flatMap(({ s, attrs }) => Object.entries(attrs).map(([f, v]) => {
    const d = defOf(s, f)
    const e = d ? validate(d.type, v, d.isNillable !== false && !d.mandatory) : null
    return e ? `${LABEL[f] || f}: ${e}` : null
  }).filter(Boolean) as string[])
  const lockNotes = changes.flatMap(({ s, attrs }) => Object.keys(attrs).map((f) => {
    const d = defOf(s, f)
    const t = `${d?.precondition || ''} ${d?.takesEffect || ''}`
    return /lock/i.test(t) ? `${LABEL[f] || f}: ${(d?.precondition ? d.precondition : `takes effect at ${d?.takesEffect}`).trim().replace(/\.+$/, '')}` : null
  }).filter(Boolean) as string[])
  const n = changes.reduce((k, c) => k + Object.keys(c.attrs).length, 0)
  // a change to the address, VLAN or gateway the app reaches the node through can cut the app (and Undo) off
  const dev = getDevice() || ''
  const mgmt = node.kind === 'router' && changes.some(({ s, attrs }) => 'vlanId' in attrs || 'mtu' in attrs || ('address' in attrs && (
    String(s.mo.attributes.address || '').split('/')[0] === dev || /NextHop=/.test(s.mo.dn))))
  const pci = (s: Section) => {
    const g = cur(s, 'physicalLayerCellIdGroup'), sub = cur(s, 'physicalLayerSubCellId')
    return typeof g === 'number' && typeof sub === 'number' ? 3 * g + sub : null
  }

  const apply = async () => {
    setBusy(true)
    const list = changes.map(({ s, attrs }) => ({ op: 'set' as const, dn: s.mo.dn, attrs }))
    const body = (
      <div className="stack" style={{ gap: 8 }}>
        <ul className="ec-confirm">
          {changes.flatMap(({ s, attrs }) => Object.entries(attrs).map(([f, v]) => {
            const d = defOf(s, f)
            return (
              <li key={s.mo.dn + f}>
                <span className="mono small faint">{shortDn(s.mo.dn)}</span>
                <span><b>{LABEL[f] || f}</b> <span className="mono faint">{f}</span></span>
                <span className="ec-was"><ValueView value={s.mo.attributes[f]} type={d?.type} compact /> <I.chevron style={{ width: 11, height: 11 }} /> <ValueView value={v} type={d?.type} compact />
                  {d?.type.unit === 'mW' && typeof v === 'number' && v > 0 && <span className="faint small"> ({powerText(v)})</span>}</span>
              </li>
            )
          }))}
        </ul>
        {mgmt && (
          <div className="callout danger"><I.alertOct /><div><b>This is how the app reaches {dev || 'the node'}.</b> A wrong address, VLAN, MTU or gateway
            cuts management access, and Undo needs the node reachable. Have a way back (site visit, console, another path) before you apply.</div></div>
        )}
        {lockNotes.length > 0 && (
          <div className="callout warn"><I.alertTri /><div><b>Needs a lock to take effect.</b> {lockNotes.join(' · ')}. If the node refuses the change, lock it
            first (right-click the card, Lock), apply, then unlock; or use a guided task, which does all three.</div></div>
        )}
      </div>
    )
    const service = node.kind === 'lte' || node.kind === 'nr' || node.kind === 'router' || node.kind === 'tnport' || node.kind === 'sync'
    const ok = await commit(list, `Edit ${node.label}`, body, service)
    setBusy(false)
    if (ok) onDone()
  }

  return (
    <Modal wide title={<span className="row nowrap" style={{ gap: 8 }}><I.edit /> Edit {node.label} <span className="badge">{KIND[node.kind] || node.kind}</span></span>} onClose={onClose}
      footer={
        <>
          <span className="muted small grow">{errors.length ? <span style={{ color: 'var(--critical-ink)' }}>{errors[0]}</span>
            : n ? `${n} change${n > 1 ? 's' : ''} · applied as one transaction, undoable from History` : 'Change a value to apply it'}</span>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!n || !!errors.length || busy} onClick={apply}>{busy ? <Spinner /> : <I.check />} Apply{n ? ` ${n} change${n > 1 ? 's' : ''}` : ''}</button>
        </>
      }>
      <div className="ec">
        <p className="muted small" style={{ margin: 0 }}>Read live from the node just now. Only what you change is sent. Descriptions are the node's own model.</p>
        {err && <div className="callout danger"><I.alertOct /><div>Could not read the settings: {err}</div></div>}
        {!secs && !err && <Spinner label="Reading the settings from the node…" />}
        {secs && !mom.mom && <Spinner label="Reading the model…" />}
        {secs && mom.mom && !shown.length && <div className="muted">Nothing on this card can be changed here. Open it in Configuration for every setting.</div>}
        {mom.mom && shown.map(({ s, fields }) => (
          <section key={s.key} className="ec-sec">
            <div className="ec-sec-head">
              <b>{s.title}</b>
              <span className="mono faint small">{shortDn(s.mo.dn)}</span>
              {s.key === 'cell' && pci(s) !== null && <span className="badge blue">PCI {pci(s)}</span>}
            </div>
            <PowerMaxCtx.Provider value={s.powerMax ? { mw: s.powerMax, what: "the radio's hardware power (availableHwOutputPower)" } : null}>
              {fields.map((f) => {
                const d = defOf(s, f)!
                const v = cur(s, f)
                const ch = vals[s.mo.dn] && f in vals[s.mo.dn] && !same(v, s.mo.attributes[f])
                const notes = [d.precondition, d.takesEffect && `Takes effect: ${d.takesEffect}`].filter(Boolean) as string[]
                return (
                  <div key={f} className={`ec-row ${ch ? 'changed' : ''}`}>
                    <div className="ec-name">
                      <span className="ec-label">{LABEL[f] || f}</span>
                      <span className="mono faint small">{f}</span>
                      <Flags a={d} />
                      <span className="faint small mono">{typeLabel(d.type)}</span>
                    </div>
                    <div className="ec-edit">
                      {d.restricted
                        ? <div className="small muted"><ValueView value={v} type={d.type} /> · only set when the MO is created</div>
                        : <ValueEditor type={d.type} value={v} nillable={d.isNillable !== false && !d.mandatory} onChange={(x) => set(s, f, x)} />}
                      {ch && (
                        <div className="ec-was small">Now on the node: <ValueView value={s.mo.attributes[f]} type={d.type} compact />
                          <button type="button" className="btn sm ghost" onClick={() => setVals((x) => { const y = { ...(x[s.mo.dn] || {}) }; delete y[f]; return { ...x, [s.mo.dn]: y } })}>
                            <I.undo /> Keep</button>
                        </div>
                      )}
                      {d.description && <Desc text={d.description} />}
                      {notes.map((t, i) => <div key={i} className="small ec-note"><I.info /> {t}</div>)}
                    </div>
                  </div>
                )
              })}
            </PowerMaxCtx.Provider>
          </section>
        ))}
      </div>
    </Modal>
  )
}
