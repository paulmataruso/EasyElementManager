// Context menu for the live topology: right-click, a long press on touch (500 ms), or the Context Menu key /
// Shift+F10 on a focused element. What it offers comes from the node's model and the guided tasks it allows:
//   - actions and administrativeState of the element's class (GET /api/mom/class), current state from the MO index
//   - guided tasks that take this element as their target (GET /api/tasks for what this node allows)
// Writes reuse the app's paths: useQuickCommit (lock / unlock: confirmation, journaled, undoable from History) and
// ActionDialog (MO actions, typed confirmation for restart / restore / reset / delete / activate).
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { api, ActionDef, AttrDef, q as qs } from '../../api'
import { I } from '../../icons'
import { errText, lastRdn, parentDn, shortDn, useToast } from '../../store'
import { ActionDialog } from '../Mo'
import { PowerSlider, fmtDbm, fmtW } from '../Power'
import { useQuickCommit } from '../Quick'
import { editable } from './EditCard'
import { copyText, Empty, ErrorBox, fmtTime, Modal, Sev, Spinner, StatusChip, useAsync, useConfirm } from '../ui'
import { GNode, KIND, Tone, VLink, toneWord } from './model'
import { KindIcon } from './icons'
import '../../styles/topo-menu.css'

// ---------------------------------------------------------------- request (from the diagram or the table)
export type MenuHow = 'mouse' | 'keyboard' | 'touch'
export type MenuLink = { link: VLink; from: GNode; to: GNode }
export type MenuReq = {
  id: string                    // diagram id of the element, or "L:<link id>"
  x: number; y: number          // viewport point the menu opens at
  how: MenuHow
  node?: GNode
  link?: MenuLink
  links?: MenuLink[]            // links touching the element: their other ends are listed under "Connected"
  group?: { open: boolean; toggle: () => void }   // a cell group card
  restore?: () => void          // give focus back to the element (keyboard-opened menus)
}

// ---------------------------------------------------------------- data (class and task catalog are cached)
type ClassInfo = { id: string; name: string; actions: ActionDef[]; adm: AttrDef | null }
type TaskInfo = { id: string; title: string; purpose: string; applicable: boolean; why: string | null; disruption: string }
type Cached = { q: string | null; attrs: Record<string, any> }

const classCache = new Map<string, Promise<ClassInfo | null>>()
function classInfo(q: string): Promise<ClassInfo | null> {
  let p = classCache.get(q)
  if (!p) {
    p = api.get<any>(`/api/mom/class?${qs({ q })}`)
      .then((c) => ({ id: c.id, name: c.name, actions: c.actions || [], adm: (c.attributes || []).find((a: AttrDef) => a.name === 'administrativeState') || null }))
      .catch(() => { classCache.delete(q); return null })
    classCache.set(q, p)
  }
  return p
}
// the catalog takes a few seconds on the server (every task checks the node): read it at most every 5 minutes
let catalog: { t: number; p: Promise<Map<string, TaskInfo> | null> } | null = null
export function taskCatalog() {
  if (!catalog || Date.now() - catalog.t > 300_000) {
    const p = api.get<any>('/api/tasks')
      .then((r) => new Map<string, TaskInfo>((r.tasks || []).map((t: TaskInfo) => [t.id, t])))
      .catch(() => { catalog = null; return null })
    catalog = { t: Date.now(), p }
  }
  return catalog.p
}
const readCached = (dn: string): Promise<Cached | null> =>
  api.get<any>(`/api/mo/cached?${qs({ dn })}`).then((r) => ({ q: r.q || null, attrs: r.attributes || {} })).catch(() => null)
const childDns = (dn: string): Promise<string[]> =>
  api.get<any[]>(`/api/mo/children?${qs({ dn })}`).then((r) => r.map((k) => k.dn as string)).catch(() => [])

const refs = (v: any): string[] => (Array.isArray(v) ? v : v ? [v] : []).filter((x: any) => typeof x === 'string' && x.startsWith('ManagedElement'))
const simpleOf = (q?: string | null) => (q || '').split(':').pop() || ''
const clsOfDn = (dn: string) => lastRdn(dn)[0]
const idOfDn = (dn: string) => lastRdn(dn)[1]

// ---------------------------------------------------------------- what each kind of element offers
// lock / unlock is expected on these kinds: when their class has no administrativeState it is shown disabled
const LOCK_KINDS = new Set(['radio', 'iru', 'radiodot', 'baseband', 'tnport', 'riport', 'lte', 'nr', 'sector', 'carrier', 'nrcarrier', 'mme', 'amf', 'ntp', 'sync', 'x2', 'x2nr', 'xn', 'sfp'])
// soft lock (SHUTTINGDOWN: traffic drains, then the cell locks) where an AdmState with SHUTTINGDOWN makes sense
const SOFT_LOCK = new Set(['EUtranCellFDD', 'EUtranCellTDD', 'NRCellDU'])
// same words as ActionDialog's confirmation rule (Mo.tsx): drawn as service-affecting in the menu
const DANGER_ACTION = /restart|restore|activate|confirm|delete|reset|cancel|lock|install|import|changeFrequency|update/i

type TaskRef = { id: string; label: string; danger?: boolean; target?: (dn: string, d: ElData) => string | null | undefined }
const T = (id: string, label: string, o: Partial<TaskRef> = {}): TaskRef => ({ id, label, ...o })
const NONE = () => null                                    // the task has no target: the wizard starts at its values
const PARENT = (dn: string) => parentDn(dn)                // the task targets the external function above a termination point
const NEXT_HOP = (_: string, d: ElData) => d.hops?.[0]     // route tasks target the route's next hop
const LTE_CELL = [T('pci', 'Change PCI'), T('earfcn', 'Change EARFCN'), T('tac', 'Change TAC'), T('bandwidth', 'Change bandwidth'),
  T('cell-range', 'Change cell range'), T('cell-name', 'Rename cell')]
// guided tasks (Tasks page) by the class of their target, in menu order
const TASKS_FOR: Record<string, TaskRef[]> = {
  EUtranCellFDD: LTE_CELL,
  EUtranCellTDD: LTE_CELL,
  NRCellDU: [T('nr-pci', 'Change PCI'), T('nr-tac', 'Change TAC'), T('nr-cell-range', 'Change cell range'), T('nr-ssb', 'Change SSB settings'),
    T('nr-scs', 'Change subcarrier spacing'), T('nr-tdd', 'Change TDD pattern'), T('nr-qam', 'Change 256-QAM'), T('nr-cell-id', 'Change cell ID'),
    T('nr-cell-plmn', 'Change PLMNs'), T('nr-cell-name', 'Rename cell'), T('nr-cell-remove', 'Remove NR cell', { danger: true })],
  EthernetPort: [T('eth-mode', 'Change speed and duplex'), T('eth-mtu', 'Change MTU'), T('vlan-trunk', 'Bridge VLANs / daisy-chain')],
  VlanPort: [T('vlan-id', 'Change VLAN ID'), T('vlan-move', 'Move to another Ethernet port')],
  InterfaceIPv4: [T('interface-move', 'Move to another VLAN or port'), T('mtu', 'Change MTU')],
  AddressIPv4: [T('ip-address', 'Change IP address')],
  Router: [T('route-add', 'Add a static route'), T('dns', 'Set the DNS servers')],
  Dst: [T('gateway', 'Change next hop', { target: NEXT_HOP }), T('route-delete', 'Remove route', { target: NEXT_HOP, danger: true })],
  TermPointToMme: [T('mme-address', 'Change MME address')],
  TermPointToAmf: [T('amf-change', 'Change AMF addresses'), T('amf-remove', 'Remove AMF', { danger: true })],
  TermPointToENB: [T('x2-neighbour-remove', 'Remove neighbour eNodeB', { target: PARENT, danger: true })],
  TermPointToGNB: [T('gnb-neighbour-remove', 'Remove neighbour gNodeB', { target: PARENT, danger: true })],
  TermPointToGNodeB: [T('gnb-neighbour-remove', 'Remove neighbour gNodeB', { target: PARENT, danger: true })],
  NtpServer: [T('ntp', 'Change NTP server')],
  RadioEquipmentClockReference: [T('sync-priority', 'Change priority')],
  NRSectorCarrier: [T('nr-arfcn', 'Change ARFCN'), T('nr-bandwidth', 'Change bandwidth'),
    T('nr-carrier-move', 'Move to another radio')],
  SectorEquipmentFunction: [T('nr-cell-add', 'Add an NR cell on this sector')],
  ENodeBFunction: [T('enb-id', 'Change eNodeB ID', { target: NONE }), T('plmn', 'Change PLMN', { target: NONE }),
    T('ran-addresses', 'Choose S1/X2 addresses', { target: NONE }), T('mme-add', 'Add an MME', { target: NONE })],
  GNBDUFunction: [T('gnb-id', 'Change gNodeB ID', { target: NONE }), T('nr-cell-add', 'Add an NR cell', { target: NONE })],
  GNBCUCPFunction: [T('nr-gnb-plmn', 'Change gNodeB PLMN', { target: NONE }), T('amf-add', 'Add an AMF', { target: NONE }),
    T('ng-address', 'Choose NG addresses', { target: NONE }), T('xn-neighbour', 'Add a neighbour gNodeB (Xn)', { target: NONE })],
  GNBCUUPFunction: [T('nr-addresses', "Choose the gNodeB's addresses", { target: NONE })],
}
const TASKS_SHOWN = 4   // more than this: the first few, the rest behind "More tasks"

// app pages that list the element's class (tab ids of the Equipment, Transport and Radio pages)
const PAGE_OF: Record<string, [string, string]> = (() => {
  const m: Record<string, [string, string]> = {}
  const put = (classes: string, to: string, label: string) => classes.split(' ').forEach((c) => { m[c] = [to, label] })
  put('FieldReplaceableUnit', '/equipment?tab=hw', 'Equipment: hardware units')
  put('RiPort RiLink SfpModule', '/equipment?tab=ri', 'Equipment: radio interfaces')
  put('SyncPort RadioEquipmentClock RadioEquipmentClockReference NtpServer Ntp', '/equipment?tab=sync', 'Equipment: synchronization')
  put('EthernetPort VlanPort Bridge LagPort TnPort', '/transport?tab=l2', 'Transport: Ethernet & VLAN')
  put('Router InterfaceIPv4 AddressIPv4 InterfaceIPv6 AddressIPv6 Dst NextHop', '/transport?tab=ip', 'Transport: IP')
  put('SctpEndpoint SctpAssociation', '/transport?tab=sctp', 'Transport: SCTP')
  put('EUtranCellFDD EUtranCellTDD NRCellDU NRCellCU', '/radio?tab=cells', 'Radio & cells: cells')
  put('SectorEquipmentFunction SectorCarrier NRSectorCarrier', '/radio?tab=carriers', 'Radio & cells: carriers')
  put('ENodeBFunction TermPointToMme', '/radio?tab=enb', 'Radio & cells: eNodeB')
  put('GNBDUFunction GNBCUCPFunction GNBCUUPFunction TermPointToAmf', '/radio?tab=gnb', 'Radio & cells: gNodeB')
  put('TermPointToENB ExternalENodeBFunction EUtraNetwork', '/radio?tab=nbr', 'Radio & cells: LTE neighbours')
  put('TermPointToGNB ExternalGNodeBFunction GUtraNetwork', '/radio?tab=endc', 'Radio & cells: EN-DC')
  put('TermPointToGNodeB ExternalGNBCUCPFunction NRNetwork', '/radio?tab=nrlinks', 'Radio & cells: NR links')
  return m
})()
const PAGE_OF_KIND: Record<string, [string, string]> = {
  cellgroup: PAGE_OF.EUtranCellFDD, placeholder: PAGE_OF.EUtranCellFDD,
}
// kind of a related MO (opened from another element's menu)
const KIND_OF_CLASS: Record<string, string> = {
  SfpModule: 'sfp', RiLink: 'rilink', TnPort: 'tnport', RiPort: 'riport', EthernetPort: 'tnport', FieldReplaceableUnit: 'radio',
}
const noun = (kind: string) => (['radio', 'iru', 'radiodot', 'baseband', 'sfp'].includes(kind) ? 'unit'
  : ['lte', 'nr'].includes(kind) ? 'cell' : ['tnport', 'riport', 'syncport'].includes(kind) ? 'port' : 'object')

// ---------------------------------------------------------------- menu model
type El = { dn: string | null; label: string; kind: string; node?: GNode; links?: MenuLink[]; group?: MenuReq['group'] }
// tasks: undefined while the catalog is read, null when it could not be read (tasks are then offered unchecked)
type ElData = { q: string | null; attrs: Record<string, any> | null; cls: ClassInfo | null; tasks?: Map<string, TaskInfo> | null; tn?: Record<string, any> | null; hops?: string[] }
type Page =
  | { key: string; type: 'el'; el: El }
  | { key: string; type: 'link'; link: MenuLink }
  | { key: string; type: 'list'; title: string; sub?: string; groups: MGroup[] }
  | { key: string; type: 'power'; dn: string; label: string; taskId: string }
type MItem = {
  key: string; label: React.ReactNode; text: string; icon?: React.ReactNode
  hint?: string; title?: string; danger?: boolean
  disabled?: string             // why it cannot be used (shown in the row and as its tooltip)
  why?: string                  // a longer reason for the tooltip
  run?: () => void              // closes the menu, then runs
  open?: Page                   // opens a sub-page in the menu
  restore?: boolean             // give focus back to the element after running (no dialog, no navigation)
  keep?: boolean                // runs inside the menu (Back)
  busy?: boolean
}
type MGroup = { key: string; label?: string; items: MItem[] }
type Ctx = {
  nav: (to: string) => void
  setAdm: (el: El, v: 'LOCKED' | 'UNLOCKED' | 'SHUTTINGDOWN') => void
  action: (dn: string, q: string | null, action: string, opts?: { preset?: Record<string, any>; node?: boolean; label?: string }) => void
  setPower: (dn: string, taskId: string, mw: number, summary: string) => Promise<boolean>
  alarms: (el: El) => void
  copy: (text: string, what: string) => void
  edit?: (n: GNode) => void
}

const elOfNode = (n: GNode, links?: MenuLink[], group?: MenuReq['group']): El => ({ dn: n.dn, label: n.label, kind: n.kind, node: n, links, group })
const elOfDn = (dn: string, label?: string): El => ({ dn, label: label || `${KIND[KIND_OF_CLASS[clsOfDn(dn)]] || clsOfDn(dn)} ${idOfDn(dn)}`, kind: KIND_OF_CLASS[clsOfDn(dn)] || 'mo' })
const elPage = (el: El): Page => ({ key: `el:${el.dn || el.label}`, type: 'el', el })

function useElData(el: El): ElData | null {
  const [d, setD] = useState<ElData | null>(null)
  const [tasks, setTasks] = useState<Map<string, TaskInfo> | null | undefined>(undefined)
  useEffect(() => {
    let off = false
    setD(null)
    taskCatalog().then((t) => { if (!off) setTasks(t) })
    ;(async () => {
      const c = el.dn ? await readCached(el.dn) : null
      const q = c?.q || el.node?.cls || (el.dn ? clsOfDn(el.dn) : null)
      const simple = simpleOf(q)
      const [cls, tn, hops] = await Promise.all([
        q && el.dn ? classInfo(q) : Promise.resolve(null),
        simple === 'EthernetPort' && refs(c?.attrs.encapsulation)[0] ? readCached(refs(c!.attrs.encapsulation)[0]).then((x) => x?.attrs ?? null) : Promise.resolve(undefined),
        simple === 'Dst' && el.dn ? childDns(el.dn).then((xs) => xs.filter((x) => clsOfDn(x) === 'NextHop')) : Promise.resolve(undefined),
      ])
      if (!off) setD({ q, attrs: c?.attrs ?? null, cls, tn, hops })
    })()
    return () => { off = true }
  }, [el.dn, el.label])
  return useMemo(() => (d ? { ...d, tasks } : null), [d, tasks])
}

/** State of an element for the menu header: the graph's when it is a diagram element, else from its attributes. */
function stateOf(el: El, d: ElData | null): { tone: Tone; label: string } | null {
  if (el.node && el.node.kind !== 'placeholder') return { tone: el.node.tone, label: el.node.status || toneWord(el.node.tone) }
  const a = d?.attrs
  if (!a) return null
  const adm = a.administrativeState, op = a.operationalState
  if (adm === 'LOCKED') return { tone: 'warning', label: 'Locked' }
  if (adm === 'SHUTTINGDOWN') return { tone: 'warning', label: 'Shutting down' }
  if (op === 'ENABLED') return { tone: 'good', label: 'Enabled' }
  if (op === 'DISABLED') return { tone: 'critical', label: 'Disabled' }
  return { tone: 'neutral', label: adm === 'UNLOCKED' ? 'Unlocked' : 'Configured' }
}

/** Put the dangerous items of a group last (they are drawn after a divider). */
const dangerLast = (items: MItem[]) => [...items.filter((i) => !i.danger), ...items.filter((i) => i.danger)]

function elementGroups(el: El, d: ElData | null, x: Ctx): MGroup[] {
  const groups: MGroup[] = []
  const n = el.node
  const simple = simpleOf(d?.q || n?.cls || (el.dn ? clsOfDn(el.dn) : ''))
  const actions: MItem[] = []
  const tasks: MItem[] = []

  // ---- actions
  if (el.group) {
    actions.push({ key: 'group', label: el.group.open ? 'Show fewer cells' : `Show all ${n?.size ?? ''} cells`, text: 'show cells', icon: <I.layers />, restore: true, run: el.group.toggle })
  }
  if (el.dn && !d) {
    actions.push({ key: 'loading', label: 'Reading the model…', text: 'reading', icon: <span className="spinner" />, disabled: 'reading the class from the model', busy: true })
  }
  if (el.node && x.edit && editable(el.node)) {
    const node = el.node
    actions.push({ key: 'edit', label: 'Edit settings…', text: 'edit', icon: <I.edit />, hint: 'E', run: () => x.edit!(node) })
  }
  if (el.dn && d) {
    const adm = d.cls?.adm
    const cur: string | null = d.attrs?.administrativeState ?? n?.state.admin ?? null
    if (adm && !adm.readOnly) {
      actions.push({ key: 'unlock', label: 'Unlock', text: 'unlock', icon: <I.unlock />, disabled: cur === 'UNLOCKED' ? 'already unlocked' : undefined, run: () => x.setAdm(el, 'UNLOCKED') })
      actions.push({ key: 'lock', label: el.kind === 'baseband' ? 'Lock baseband' : 'Lock', text: 'lock', icon: <I.lock />, danger: true,
        hint: el.kind === 'baseband' ? 'whole node' : undefined, disabled: cur === 'LOCKED' ? 'already locked' : undefined, run: () => x.setAdm(el, 'LOCKED') })
      if (SOFT_LOCK.has(simple) && adm.type.ref === 'AdmState') {
        actions.push({ key: 'soft', label: 'Soft-lock', text: 'soft-lock', icon: <I.lock />, danger: true, title: 'administrativeState SHUTTINGDOWN: traffic moves away, then the cell locks',
          disabled: cur === 'SHUTTINGDOWN' ? 'already shutting down' : cur === 'LOCKED' ? 'already locked' : undefined, run: () => x.setAdm(el, 'SHUTTINGDOWN') })
      }
    } else if (LOCK_KINDS.has(el.kind) && d.cls) {
      actions.push({ key: 'lock-na', label: 'Lock / unlock', text: 'lock', icon: <I.lock />,
        disabled: adm?.readOnly ? 'read-only' : "not in this node's model",
        why: adm?.readOnly ? `administrativeState is read-only on ${simple}` : `not in this node's model: ${simple} has no administrativeState` })
    }
    // restart: restartUnit on a field replaceable unit; on the baseband it restarts the whole node
    const acts = d.cls?.actions || []
    const restart = acts.find((a) => a.name === 'restartUnit')
    if (simple === 'FieldReplaceableUnit') {
      const node = el.kind === 'baseband'
      actions.push({
        key: 'restart', label: node ? 'Restart node…' : 'Restart unit…', text: 'restart', icon: <I.power />, danger: true,
        hint: node ? 'whole node' : undefined, title: restart?.disturbances || restart?.description?.split('\n')[0],
        disabled: restart ? undefined : "not in this node's model",
        run: () => x.action(el.dn!, d.q, 'restartUnit', { node, label: el.label, preset: { restartInfo: `Restart of ${el.label} from the topology diagram` } }),
      })
    }
    if (n) {
      const al = n.alarms
      actions.push({ key: 'alarms', label: al ? `Show alarms (${al.count})` : 'Show alarms', text: 'show alarms', icon: <I.alarm />,
        disabled: al ? undefined : 'no active alarms', why: `no active alarms on this ${noun(el.kind)}`, run: () => x.alarms(el) })
    }
    const other = acts.filter((a) => !(simple === 'FieldReplaceableUnit' && a.name === 'restartUnit'))
    if (other.length) {
      actions.push({
        key: 'more-actions', label: `Other actions (${other.length})`, text: 'other actions', icon: <I.zap />,
        open: { key: `acts:${el.dn}`, type: 'list', title: 'Other actions', sub: el.label, groups: [{ key: 'acts', label: `Actions of ${simple} in the model`, items: dangerLast(other.map((a) => ({
          key: a.name, label: <span className="mono">{a.name}</span>, text: a.name, icon: <I.zap />, title: a.description?.split('\n')[0],
          danger: DANGER_ACTION.test(a.name) || !!a.disturbances, hint: a.params.length ? `${a.params.length} parameter${a.params.length > 1 ? 's' : ''}` : undefined,
          run: () => x.action(el.dn!, d.q, a.name, { label: el.label }),
        }))) }] },
      })
    }

    // ---- tasks
    const refsT = TASKS_FOR[simple] || []
    if (refsT.length && d.tasks === undefined) {
      tasks.push({ key: 'tasks-loading', label: 'Reading the task list…', text: 'reading', icon: <span className="spinner" />, disabled: 'reading which tasks this node allows', busy: true })
    }
    for (const t of d.tasks === undefined ? [] : refsT) {
      const info = d.tasks?.get(t.id)
      if (d.tasks && !info) continue      // not a task of this build
      const target = t.target ? t.target(el.dn, d) : el.dn
      const url = `/tasks?task=${encodeURIComponent(t.id)}${target ? `&target=${encodeURIComponent(target)}` : ''}`
      tasks.push({ key: `task:${t.id}`, label: t.label, text: t.label, icon: <I.wand />, danger: t.danger, title: info ? `${info.title}. ${info.purpose}` : undefined,
        disabled: info && !info.applicable ? (info.why || 'not possible on this node') : undefined, run: () => x.nav(url) })
    }
    // inline output-power slider: on a radio carrier, or on a cell (resolved to its sector carrier).
    // Reuses the tx-power / nr-power task, which locks the cell for the change, backs up first and is undoable.
    {
      let pwrDn: string | null = null, taskId = ''
      if (simple === 'SectorCarrier') { pwrDn = el.dn; taskId = 'tx-power' }
      else if (simple === 'NRSectorCarrier') { pwrDn = el.dn; taskId = 'nr-power' }
      else if ((simple === 'EUtranCellFDD' || simple === 'EUtranCellTDD') && d.attrs) { pwrDn = refs(d.attrs.sectorCarrierRef)[0] || null; taskId = 'tx-power' }
      else if (simple === 'NRCellDU' && d.attrs) { pwrDn = refs(d.attrs.nRSectorCarrierRef)[0] || null; taskId = 'nr-power' }
      if (pwrDn && taskId) {
        const pinfo = d.tasks?.get(taskId)
        if (d.tasks === undefined || pinfo) {
          tasks.unshift({
            key: 'output-power', label: 'Output power…', text: 'output power slider raise lower', icon: <I.zap />,
            title: 'Raise or lower the carrier output power on a visual slider',
            disabled: pinfo && !pinfo.applicable ? (pinfo.why || 'not possible on this node') : undefined,
            open: { key: `pwr:${pwrDn}`, type: 'power', dn: pwrDn, label: el.label, taskId },
          })
        }
      }
    }
  }
  if (actions.length) groups.push({ key: 'actions', label: 'Actions', items: dangerLast(actions) })
  if (tasks.length) {
    const shown = tasks.length > TASKS_SHOWN + 1 ? tasks.filter((t) => !t.danger).slice(0, TASKS_SHOWN - 1) : tasks
    const items = dangerLast(shown)
    if (shown.length < tasks.length) {
      items.splice(shown.filter((t) => !t.danger).length, 0, {
        key: 'more-tasks', label: `More tasks (${tasks.length - shown.length})`, text: 'more tasks', icon: <I.wand />,
        open: { key: `tasks:${el.dn}`, type: 'list', title: 'Tasks', sub: el.label, groups: [{ key: 'tasks', label: 'Guided tasks', items: dangerLast(tasks) }] },
      })
    }
    groups.push({ key: 'tasks', label: 'Tasks', items })
  }

  // ---- go to
  const go: MItem[] = []
  if (el.dn && (n?.tone === 'warning' || n?.tone === 'critical')) go.push({ key: 'why', label: 'Why is this red?', text: 'why is this red', icon: <I.search />, run: () => x.nav(`/diagnostics?dn=${encodeURIComponent(el.dn!)}`) })
  if (el.dn) go.push({ key: 'config', label: 'Open in Configuration', text: 'open in configuration', icon: <I.tree />, hint: n ? 'Enter' : undefined, run: () => x.nav(`/config?dn=${encodeURIComponent(el.dn!)}`) })
  if (el.dn) go.push({ key: 'rename', label: 'Rename…', text: 'rename', icon: <I.edit />, run: () => x.nav(`/rename?dn=${encodeURIComponent(el.dn!)}`) })
  const page = PAGE_OF[simple] || PAGE_OF_KIND[el.kind]
  if (page) go.push({ key: 'page', label: page[1], text: page[1], icon: <I.external />, run: () => x.nav(page[0]) })
  if (d?.attrs) {
    const a = d.attrs
    const sub = (dn: string | undefined, key: string, label?: string) => { if (dn) go.push({ key, label: label || elOfDn(dn).label, text: label || elOfDn(dn).label, icon: <KindIcon kind={KIND_OF_CLASS[clsOfDn(dn)] || 'cpu'} size={15} />, open: elPage(elOfDn(dn, label)) }) }
    if (simple === 'RiPort') {
      sub(refs(a.reservedBy).find((r) => clsOfDn(r) === 'RiLink'), 'rilink')
      sub(refs(a.sfpModuleRef)[0], 'sfp')
    }
    if (simple === 'EthernetPort') {
      sub(refs(a.encapsulation)[0], 'tn')
      sub(refs(d.tn?.sfpModuleRef)[0], 'sfp')
    }
    if (simple === 'TnPort') sub(refs(a.sfpModuleRef)[0], 'sfp')
    if (simple === 'RiLink') {
      // "Radio-S1-1 · RI port DATA_1"; a unit with a bare number as its name (the baseband is FieldReplaceableUnit=1) reads "Unit 1"
      const unit = (r: string) => { const u = idOfDn(parentDn(r)); return /^\d+$/.test(u) ? `Unit ${u}` : u }
      const port = (r?: string) => (r ? `${unit(r)} · RI port ${idOfDn(r)}` : undefined)
      sub(refs(a.riPortRef1)[0], 'p1', port(refs(a.riPortRef1)[0]))
      sub(refs(a.riPortRef2)[0], 'p2', port(refs(a.riPortRef2)[0]))
    }
  }
  if (el.links?.length) {
    go.push({ key: 'connected', label: `Connected (${el.links.length})`, text: 'connected', icon: <I.network />, open: connectedPage(el) })
  }
  if (go.length) groups.push({ key: 'go', label: 'Go to', items: go })

  // ---- copy
  const copy: MItem[] = []
  if (el.dn) copy.push({ key: 'copy-dn', label: 'Copy DN', text: 'copy dn', icon: <I.copy />, restore: true, run: () => x.copy(el.dn!, 'DN') })
  copy.push({ key: 'copy-name', label: 'Copy name', text: 'copy name', icon: <I.copy />, restore: true, run: () => x.copy(el.label, 'Name') })
  groups.push({ key: 'copy', label: 'Copy', items: copy })
  return groups
}

function connectedPage(el: El): Page {
  const items: MItem[] = (el.links || []).map((l) => {
    const out = l.from.id === el.node?.id || l.from.parent === el.node?.id
    const other = out ? l.to : l.from
    const what = [l.link.label, KIND[other.kind] || other.kind].filter(Boolean).join(' · ')
    return { key: l.link.id, label: <span className="tpm-two"><span>{out ? '→' : '←'} {other.label}</span><small>{what}</small></span>, text: other.label,
      icon: <KindIcon kind={other.kind} size={15} />, open: other.dn ? elPage(elOfNode(other)) : undefined, disabled: other.dn ? undefined : 'no MO behind this element' }
  })
  return { key: `conn:${el.node?.id}`, type: 'list', title: 'Connected', sub: el.label, groups: [{ key: 'conn', label: 'Links to and from this element', items }] }
}

function linkGroups(ml: MenuLink, riLink: string | undefined, x: Ctx): MGroup[] {
  const end = (n: GNode, dir: string): MItem => ({
    key: `${dir}:${n.id}`, label: <span className="tpm-two"><span>{n.label}</span><small>{dir} · {KIND[n.kind] || n.kind}</small></span>, text: n.label,
    icon: <KindIcon kind={n.kind} size={15} />, open: n.dn ? elPage(elOfNode(n)) : undefined, disabled: n.dn ? undefined : 'no MO behind this element',
  })
  const go: MItem[] = [end(ml.from, 'From'), end(ml.to, 'To')]
  if (riLink) go.push({ key: 'rilink', label: `RI link ${idOfDn(riLink)}`, text: 'ri link', icon: <KindIcon kind="rilink" size={15} />, open: elPage(elOfDn(riLink)) })
  const text = ml.link.label || `${ml.from.label} → ${ml.to.label}`
  return [
    { key: 'go', label: 'Ends of this link', items: go },
    { key: 'copy', label: 'Copy', items: [{ key: 'copy-link', label: 'Copy link name', text: 'copy', icon: <I.copy />, restore: true, run: () => x.copy(text, 'Link name') }] },
  ]
}

// ---------------------------------------------------------------- host: the menu and the dialogs it opens
type Dialog =
  | { type: 'action'; dn: string; q: string | null; action: string; preset?: Record<string, any> }
  | { type: 'alarms'; el: El }

/** Renders the open menu and keeps the dialogs it starts (they outlive the menu). Mount it once, above the diagram. */
export function TopoMenuHost({ req, onClose, reload, onEdit }: { req: MenuReq | null; onClose: (restore: boolean) => void; reload: () => void; onEdit?: (n: GNode) => void }) {
  const navigate = useNavigate()
  const toast = useToast()
  const commit = useQuickCommit()
  const confirm = useConfirm()
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const later = () => setTimeout(reload, 800)

  const ctx: Ctx = {
    nav: (to) => navigate(to),
    setAdm: async (el, v) => {
      const verb = v === 'LOCKED' ? 'Lock' : v === 'SHUTTINGDOWN' ? 'Soft-lock' : 'Unlock'
      const warn = el.kind === 'baseband'
        ? 'Locking the baseband takes the whole node out of service: every radio and cell stops carrying traffic.'
        : v === 'SHUTTINGDOWN'
          ? 'The cell stops taking new traffic and locks once it is idle (or when the shutdown timer runs out).'
          : 'Locking takes this resource out of service. Traffic carried by it is dropped.'
      const ok = await commit([{ op: 'set', dn: el.dn!, attrs: { administrativeState: v } }], `${verb} ${shortDn(el.dn!)}`,
        v !== 'UNLOCKED' ? <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div>{warn}</div></div> : undefined, v !== 'UNLOCKED')
      if (ok) later()
    },
    action: async (dn, q, action, o = {}) => {
      if (o.node) {
        const ok = await confirm({
          title: 'Restart the whole node?', danger: true, confirm: 'Continue',
          body: <div className="stack">
            <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div>
              <b>restartUnit</b> on the baseband (<span className="mono">{shortDn(dn)}</span>) restarts the <b>whole node</b>: every radio and cell
              is down and the manager loses the node until it is back, usually several minutes.
            </div></div>
            <div className="small muted">Next you choose the restart rank and reason, then type <span className="mono">restartUnit</span> to confirm.</div>
          </div>,
        })
        if (!ok) return
      }
      setDialog({ type: 'action', dn, q, action, preset: o.preset })
    },
    setPower: async (dn, taskId, mw, summary) => {
      const ok = await confirm({
        title: 'Change output power?', confirm: 'Apply',
        body: <div className="stack" style={{ gap: 8 }}>
          <div>{summary}</div>
          <div className="muted small">The cell is locked while the power is set, then unlocked — traffic on it is briefly interrupted. A backup is taken first and the change can be undone from the Tasks page.</div>
        </div>,
      })
      if (!ok) return false
      try {
        const plan: any = await api.post(`/api/tasks/${taskId}/plan`, { target: dn, values: { mw } })
        if (plan.errors?.length) { toast.push('error', plan.errors[0].text); return false }
        await api.post(`/api/tasks/${taskId}/run`, { target: dn, values: { mw }, dry: false, signature: plan.signature })
        toast.push('ok', 'Output-power change started — follow or undo it from the Tasks page.')
        later()
        return true
      } catch (e) { toast.push('error', errText(e)); return false }
    },
    alarms: (el) => setDialog({ type: 'alarms', el }),
    edit: onEdit,
    copy: async (text, what) => {
      const ok = await copyText(text)
      toast.push(ok ? 'ok' : 'error', ok ? `${what} copied: ${text.length > 70 ? text.slice(0, 70) + '…' : text}` : 'The browser blocked copying')
    },
  }

  return (
    <>
      {req && <Menu key={`${req.id}|${req.x}|${req.y}`} req={req} ctx={ctx} onClose={onClose} />}
      {dialog?.type === 'action' && (
        <ActionDialog dn={dialog.dn} cls={dialog.q || undefined} action={dialog.action} presetParams={dialog.preset}
          onClose={() => setDialog(null)} onDone={later} />
      )}
      {dialog?.type === 'alarms' && <AlarmsDialog el={dialog.el} onClose={() => setDialog(null)} />}
    </>
  )
}

// ---------------------------------------------------------------- the menu
function Menu({ req, ctx, onClose }: { req: MenuReq; ctx: Ctx; onClose: (restore: boolean) => void }) {
  const root: Page = req.link ? { key: `link:${req.link.link.id}`, type: 'link', link: req.link } : elPage(elOfNode(req.node!, req.links, req.group))
  const [stack, setStack] = useState<Page[]>([root])
  const [kbd, setKbd] = useState(req.how === 'keyboard')   // once the keyboard is used, every page focuses its first item
  // opened by a long press: the click the browser makes when the finger lifts may land on the menu; items only take
  // clicks after a new press inside the menu
  const armed = useRef(req.how !== 'touch')
  const top = stack[stack.length - 1]
  const box = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxH?: number } | null>(null)
  const posNow = useRef(pos)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  // close on a press outside, on scroll (except inside the menu), on resize and when the window loses focus
  useEffect(() => {
    const inside = (t: EventTarget | null) => !!box.current && t instanceof Node && box.current.contains(t)
    const down = (e: PointerEvent) => { if (!inside(e.target)) closeRef.current(false) }
    // scroll positions under the menu's point when it opened: a scroll event that arrives late for a scroll from
    // before the menu opened (nothing has moved since) must not close it
    const se = document.scrollingElement
    const was = new Map<EventTarget, [number, number]>()
    if (se) was.set(document, [se.scrollLeft, se.scrollTop])
    const under = document.elementsFromPoint(req.x, req.y).find((e) => !inside(e))
    for (let e: Element | null = under || null; e; e = e.parentElement) was.set(e, [e.scrollLeft, e.scrollTop])
    const scroll = (e: Event) => {
      if (!e.target || inside(e.target)) return
      const w = was.get(e.target), el = e.target === document ? se : e.target instanceof Element ? e.target : null
      if (w && el && Math.abs(el.scrollLeft - w[0]) < 2 && Math.abs(el.scrollTop - w[1]) < 2) return
      closeRef.current(false)
    }
    const gone = () => closeRef.current(false)
    // Escape while focus is outside the item list (after a click on the header, say); the list handles its own
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); closeRef.current(req.how === 'keyboard') } }
    document.addEventListener('keydown', esc)
    document.addEventListener('pointerdown', down, true)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', gone)
    window.addEventListener('blur', gone)
    return () => {
      document.removeEventListener('keydown', esc)
      document.removeEventListener('pointerdown', down, true)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', gone)
      window.removeEventListener('blur', gone)
    }
  }, [])

  // keep the menu inside the viewport: open right / down from the point, flip near the edges, scroll if too tall
  const place = () => {
    const el = box.current
    if (!el) return
    const M = 8, vw = window.innerWidth, vh = window.innerHeight
    const w = el.offsetWidth, h = Math.min(el.scrollHeight, vh - 2 * M)
    let left = req.x, topY = req.y
    if (left + w > vw - M) left = req.how === 'keyboard' ? vw - M - w : req.x - w
    left = Math.round(Math.max(M, Math.min(left, vw - M - w)))
    if (topY + h > vh - M) topY = req.y - h >= M ? req.y - h : vh - M - h
    topY = Math.round(Math.max(M, topY))
    // whole pixels and a 1 px dead band, and no state update at all when nothing moved: place runs after every
    // render, and even a same-value update can make React render the menu again (and run place again)
    const maxH = vh - 2 * M, p = posNow.current
    if (p && Math.abs(p.left - left) <= 1 && Math.abs(p.top - topY) <= 1 && p.maxH === maxH) return
    posNow.current = { left, top: topY, maxH }
    setPos(posNow.current)
  }
  useLayoutEffect(place)
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => place())
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const push = (p: Page) => setStack((s) => [...s, p])
  const pop = () => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s))
  const pick = (it: MItem) => {
    if (it.disabled || it.busy) return
    if (it.keep) { it.run?.(); return }
    if (it.open) { push(it.open); return }
    onClose(!!it.restore && req.how === 'keyboard')
    it.run?.()
  }

  return createPortal(
    <div ref={box} className={`tpm how-${req.how}`} style={{ left: pos?.left ?? -9999, top: pos?.top ?? 0, maxHeight: pos?.maxH, visibility: pos ? 'visible' : 'hidden' }}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation() }} data-tpmenu=""
      onKeyDownCapture={() => { if (!kbd) setKbd(true) }}
      onMouseDown={(e) => { const t = e.target as Element; if (!t.closest('button') && !t.closest('input, .tpm-power')) e.preventDefault() }}
      onPointerDown={() => { armed.current = true }}>
      <PageView key={top.key} page={top} depth={stack.length} ready={!!pos} onLayout={place} parentTitle={stack.length > 1 ? titleOf(stack[stack.length - 2]) : ''} ctx={ctx}
        focusFirst={kbd || stack.length > 1} onPick={pick} onClickItem={(it) => { if (armed.current) pick(it) }} onBack={pop} onClose={() => onClose(req.how === 'keyboard')} />
    </div>,
    document.body,
  )
}

const titleOf = (p: Page) => (p.type === 'el' ? p.el.label : p.type === 'link' ? (p.link.link.label || 'Link') : p.type === 'power' ? 'Output power' : p.title)

function PageView({ page, depth, ready, onLayout, parentTitle, ctx, focusFirst, onPick, onClickItem, onBack, onClose }: {
  page: Page; depth: number; ready: boolean; onLayout: () => void; parentTitle: string; ctx: Ctx; focusFirst: boolean
  onPick: (it: MItem) => void; onClickItem: (it: MItem) => void; onBack: () => void; onClose: () => void
}) {
  const el = page.type === 'el' ? page.el : null
  const d = useElData(el || { dn: null, label: '', kind: '' })
  const riPort = page.type === 'link' && page.link.from.kind === 'riport' ? page.link.from : page.type === 'link' && page.link.to.kind === 'riport' ? page.link.to : null
  const ri = useRiLink(riPort?.dn || null)
  const groups: MGroup[] = useMemo(() => {
    const g = page.type === 'el' ? elementGroups(page.el, d, ctx)
      : page.type === 'link' ? linkGroups(page.link, ri, ctx)
      : page.type === 'power' ? []
      : page.groups
    if (depth <= 1) return g
    const back: MItem = { key: 'back', label: `Back to ${parentTitle}`, text: 'back', icon: <I.chevron style={{ transform: 'rotate(180deg)' }} />, keep: true, run: onBack }
    return [{ key: 'back', items: [back] }, ...g]
    // ctx closures are rebuilt every render of the host; the menu content only depends on the data
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, d, ri, depth, parentTitle])
  const flat = groups.flatMap((g) => g.items)
  const list = useRef<HTMLDivElement>(null)
  const moved = useRef(false)
  const [cur, setCur] = useState<string | null>(null)
  // first focus: the first usable item that is not service-affecting (Enter right away must never start a lock or restart)
  const usable = (i: MItem) => !i.disabled && !i.busy && i.key !== 'back'
  const firstOk = flat.find((i) => usable(i) && !i.danger) || flat.find(usable) || flat.find((i) => !i.busy) || flat[0]

  const focusKey = (k: string | null | undefined) => {
    if (!k) return
    setCur(k)
    const b = list.current?.querySelector<HTMLElement>(`[data-k="${CSS.escape(k)}"]`)
    b?.focus({ preventScroll: false })
  }
  // first focus: the first usable item when opened from the keyboard (or on a sub-page), else the menu itself;
  // until the user moves, follow the first usable item as the model data arrives
  // (only once the menu is placed: a hidden element cannot take focus). New content can change the menu's height:
  // place it again before the browser paints.
  useLayoutEffect(() => {
    onLayout()
    if (!ready) return
    if (focusFirst) { if (!moved.current || !flat.some((i) => i.key === cur)) focusKey(firstOk?.key) }
    else if (!moved.current) list.current?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, ready])

  const step = (dir: 1 | -1) => {
    moved.current = true
    if (!flat.length) return
    const i = flat.findIndex((x) => x.key === cur)
    const next = flat[(i < 0 ? (dir > 0 ? 0 : flat.length - 1) : (i + dir + flat.length) % flat.length)]
    focusKey(next.key)
  }
  const onKey = (e: React.KeyboardEvent) => {
    const it = flat.find((x) => x.key === cur)
    switch (e.key) {
      case 'ArrowDown': step(1); break
      case 'ArrowUp': step(-1); break
      case 'Home': moved.current = true; focusKey(flat[0]?.key); break
      case 'End': moved.current = true; focusKey(flat[flat.length - 1]?.key); break
      case 'Enter': case ' ': if (it) onPick(it); break
      case 'ArrowRight': if (it?.open && !it.disabled) onPick(it); else return; break
      case 'ArrowLeft': case 'Backspace': if (depth > 1) onBack(); else return; break
      case 'Escape': onClose(); break
      case 'Tab': onClose(); break
      default: {
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return
        // type-ahead: the next item whose text starts with the letter
        const ch = e.key.toLowerCase()
        const i = flat.findIndex((x) => x.key === cur)
        const order = [...flat.slice(i + 1), ...flat.slice(0, i + 1)]
        const hit = order.find((x) => x.text.toLowerCase().startsWith(ch))
        if (!hit) return
        moved.current = true
        focusKey(hit.key)
      }
    }
    e.preventDefault()
    e.stopPropagation()
  }

  const head = page.type === 'el' ? <ElHead el={page.el} d={d} />
    : page.type === 'link' ? <LinkHead l={page.link} />
    : page.type === 'power' ? (
      <div className="tpm-head"><div className="tpm-kind"><I.zap size={13} />Output power</div><div className="tpm-title">{page.label}</div></div>
    ) : (
      <div className="tpm-head"><div className="tpm-kind"><I.layers size={13} />{page.title}</div><div className="tpm-title">{page.sub}</div></div>
    )
  const headId = `tpm-h-${depth}`
  return (
    <>
      <div id={headId}>{head}</div>
      <div ref={list} className="tpm-list" role="menu" aria-labelledby={headId} tabIndex={-1} onKeyDown={onKey}>
        {groups.map((g) => {
          const firstDanger = g.items.findIndex((i) => i.danger)
          return (
            <div key={g.key} role="group" aria-label={g.label} className={`tpm-group g-${g.key}`}>
              {g.label && <div className="tpm-glabel" aria-hidden="true">{g.label}</div>}
              {g.items.map((it, i) => (
                <React.Fragment key={it.key}>
                  {i === firstDanger && i > 0 && <div className="tpm-sep" role="separator" />}
                  <button type="button" role="menuitem" tabIndex={-1} data-k={it.key}
                    className={`tpm-item ${it.danger ? 'danger' : ''} ${cur === it.key ? 'cur' : ''}`}
                    aria-disabled={it.disabled || it.busy ? true : undefined} aria-haspopup={it.open ? 'menu' : undefined}
                    aria-description={it.disabled ? it.why || it.disabled : undefined} title={it.disabled ? `Not available: ${it.why || it.disabled}` : it.title}
                    onMouseMove={() => { if (cur !== it.key) { moved.current = true; focusKey(it.key) } }}
                    onClick={() => onClickItem(it)}>
                    <span className="tpm-ic">{it.icon}</span>
                    <span className="tpm-l">{it.label}</span>
                    {(it.disabled || it.hint) && !it.busy && <span className={`tpm-hint ${it.disabled ? 'why' : ''}`}>{it.disabled || it.hint}</span>}
                    {it.open && <I.chevron className="tpm-more" />}
                  </button>
                </React.Fragment>
              ))}
            </div>
          )
        })}
      </div>
      {page.type === 'power' && <PowerPanel dn={page.dn} taskId={page.taskId} ctx={ctx} onClose={onClose} onLayout={onLayout} />}
    </>
  )
}

/** Inline output-power slider shown as a menu sub-page. Reads the carrier's power from the task form,
 *  then applies the chosen value through the tx-power / nr-power task (which locks the cell, backs up and is undoable). */
function PowerPanel({ dn, taskId, ctx, onClose, onLayout }: {
  dn: string; taskId: string; ctx: Ctx; onClose: () => void; onLayout: () => void
}) {
  const [field, setField] = useState<any | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [mw, setMw] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let off = false
    api.get<any>(`/api/tasks/${taskId}/form?${qs({ target: dn })}`)
      .then((f) => {
        if (off) return
        const fld = (f.fields || []).find((x: any) => x.power) || (f.fields || []).find((x: any) => x.key === 'mw')
        if (!fld) { setErr('This carrier has no adjustable output power.'); return }
        setField(fld); setMw(Number(fld.value ?? fld.current))
      })
      .catch((e) => { if (!off) setErr(errText(e)) })
    return () => { off = true }
  }, [dn, taskId])
  useLayoutEffect(onLayout, [field, err])
  const inW = field?.unit === 'W'
  const watts = (v: number) => (inW ? v : v / 1000)   // the field's value to watts, for fmtW
  const milliW = (v: number) => (inW ? v * 1000 : v)  // to mW, for fmtDbm
  const cur = field && field.current != null ? Number(field.current) : null
  const apply = async () => {
    if (mw == null || !field) return
    setBusy(true)
    const summary = `Set ${(field.label || 'output power').toLowerCase()} to ${fmtW(watts(mw))} (${fmtDbm(milliW(mw))}).`
    const ok = await ctx.setPower(dn, taskId, mw, summary)
    setBusy(false)
    if (ok) onClose()
  }
  return (
    <div className="tpm-power">
      {err && <div className="tpm-power-err"><I.alertTri /> {err}</div>}
      {!field && !err && <div className="tpm-power-load"><span className="spinner" /> Reading current power…</div>}
      {field && mw != null && (
        <>
          <PowerSlider value={mw} min={field.min} max={field.hw_max} maxWhat={field.hw_what} unit={field.unit || 'mW'} onChange={setMw} disabled={busy} />
          {cur != null && <div className="tpm-power-cur">Now <b>{fmtW(watts(cur))}</b> <span className="mono">{fmtDbm(milliW(cur))}</span></div>}
          <button type="button" className="btn primary tpm-power-apply" disabled={busy || mw === cur} onClick={apply}>
            {busy ? 'Applying…' : mw === cur ? 'No change' : `Set ${fmtW(watts(mw))}`}
          </button>
          <div className="tpm-power-note">Locks the cell briefly while the power is set, then unlocks it. A backup is taken first; undoable from Tasks.</div>
        </>
      )}
    </div>
  )
}

/** The RI link behind an RI port (its reservedBy), for the menu of an RI link line. */
function useRiLink(port: string | null) {
  const [dn, setDn] = useState<string | undefined>()
  useEffect(() => {
    let off = false
    if (port) readCached(port).then((c) => { if (!off) setDn(refs(c?.attrs.reservedBy).find((r) => clsOfDn(r) === 'RiLink')) })
    return () => { off = true }
  }, [port])
  return dn
}

function ElHead({ el, d }: { el: El; d: ElData | null }) {
  const st = stateOf(el, d)
  const n = el.node
  const cls = simpleOf(d?.q || n?.cls || (el.dn ? clsOfDn(el.dn) : ''))
  const adm = d?.attrs?.administrativeState
  return (
    <div className="tpm-head">
      <div className="tpm-kind"><KindIcon kind={el.kind} size={13} />{KIND[el.kind] || cls || 'Object'}{cls && <span className="mono">{cls}</span>}</div>
      <div className="tpm-title">{el.label}</div>
      <div className="tpm-state">
        {st && <StatusChip tone={st.tone} label={st.label} />}
        {adm && st?.label !== 'Locked' && <span className="tpm-adm mono">{String(adm).toLowerCase()}</span>}
        {n?.alarms && <span className={`tpm-al ${n.alarms.severity === 'CRITICAL' || n.alarms.severity === 'MAJOR' ? 'crit' : ''}`}><I.alertTri />{n.alarms.count} alarm{n.alarms.count > 1 ? 's' : ''}</span>}
      </div>
      {el.dn && <div className="tpm-dn mono" title={el.dn}>{shortDn(el.dn)}</div>}
    </div>
  )
}

// link kinds of the topology graph (backend topology.py), as the header names them
const LINK_KIND: Record<string, string> = {
  stack: 'IP stack', eth: 'Ethernet', s1: 'S1', up: 'User plane', ng: 'NG', x2: 'X2', x2nr: 'X2 to gNodeB', xn: 'Xn',
  ntp: 'NTP', sync: 'Sync', ri: 'RI', rf: 'RF', carrier: 'Carrier',
}

function LinkHead({ l }: { l: MenuLink }) {
  const k = l.link.kind
  return (
    <div className="tpm-head">
      <div className="tpm-kind"><I.network size={13} />{k ? `${LINK_KIND[k] || k.toUpperCase()} link` : 'Link'}</div>
      <div className="tpm-title">{l.from.label} → {l.to.label}</div>
      <div className="tpm-state"><StatusChip tone={l.link.tone} label={toneWord(l.link.tone)} />{l.link.label && <span className="tpm-adm">{l.link.label}</span>}</div>
    </div>
  )
}

// ---------------------------------------------------------------- alarms of one element
function AlarmsDialog({ el, onClose }: { el: El; onClose: () => void }) {
  const navigate = useNavigate()
  const r = useAsync(() => api.get<any>('/api/alarms'), [])
  const dn = el.dn || ''
  const own = new Set((el.node?.alarms?.items || []).map((i) => i.dn).filter(Boolean))
  const norm = (s: string) => (s.startsWith('ManagedElement') ? s : `ManagedElement=1,${s}`)
  const items = (r.data?.alarms || []).filter((a: any) => {
    const src = norm(String(a.attributes?.source || ''))
    return own.has(a.dn) || (dn && (src === dn || src.startsWith(dn + ',')))
  })
  return (
    <Modal title={<span>Alarms on {el.label}</span>} onClose={onClose}
      footer={<>
        <button className="btn" onClick={() => { onClose(); navigate('/alarms') }}><I.alarm /> Alarms page</button>
        <button className="btn primary" onClick={onClose}>Close</button>
      </>}>
      {r.error && <ErrorBox error={r.error} onRetry={r.reload} />}
      {!r.data && r.loading && <Spinner label="Reading the active alarm list…" />}
      {r.data && !items.length && <Empty>No active alarms on {el.label} now.</Empty>}
      {items.length > 0 && (
        <div className="tpm-alarms">
          {items.map((a: any) => {
            const x = a.attributes || {}
            return (
              <div key={a.dn} className="tpm-alarm">
                <Sev sev={x.activeSeverity} />
                <div>
                  <div><b>{x.specificProblem}</b></div>
                  {x.additionalText && <div className="small">{x.additionalText}</div>}
                  <div className="small muted mono">{shortDn(norm(String(x.source || '')))}</div>
                  <div className="small faint">{[x.eventType, x.probableCause].filter(Boolean).join(' · ')}{x.lastEventTime ? ` · last event ${fmtTime(x.lastEventTime)}` : ''}</div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Modal>
  )
}
