// Site report: the whole site in one printable document, read fresh from the node when the page opens.
// Each section comes from /api/report/<section> (read-only). Print / Save as PDF uses the browser; Download HTML
// writes one self-contained file (inline CSS, no scripts, no external requests).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { fmtBytes, fmtTime } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useAuth, useStatus, useToast } from '../store'
import '../styles/report.css'
// @ts-ignore Vite ?raw import: the stylesheet's text, inlined into the downloaded file
import reportCss from '../styles/report.css?raw'

type SecId = 'cover' | 'summary' | 'hardware' | 'software' | 'licenses' | 'radio' | 'transport' | 'alarms' | 'backups' | 'changes'
const SECTIONS: { id: SecId; title: string }[] = [
  { id: 'cover', title: 'Cover' },
  { id: 'summary', title: 'Summary' },
  { id: 'hardware', title: 'Hardware' },
  { id: 'software', title: 'Software' },
  { id: 'licenses', title: 'Licenses' },
  { id: 'radio', title: 'Radio' },
  { id: 'transport', title: 'Transport' },
  { id: 'alarms', title: 'Alarms' },
  { id: 'backups', title: 'Backups' },
  { id: 'changes', title: 'Recent changes' },
]
const OFF_KEY = 'bbu.report.off'
const OPT_KEY = 'bbu.report.opts'
const PARALLEL = 3

type SecState = { state: 'idle' | 'loading' | 'ok' | 'error'; data?: any; error?: string; ms?: number }
type Opts = { inactive: boolean }

function readJson<T>(key: string, dflt: T): T {
  try {
    const v = localStorage.getItem(key)
    return v ? { ...dflt, ...JSON.parse(v) } : dflt
  } catch {
    return dflt
  }
}

// ================================================================== value formatting
const NA = () => <span className="rpt-na">not available</span>
const isNa = (v: any) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.filter((x) => x !== null && x !== undefined && x !== '').length === 0)

function txt(v: any): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v.startsWith('ManagedElement=1,') ? shortDn(v) : v.trim()
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  if (Array.isArray(v)) return v.map(txt).filter(Boolean).join(', ')
  if (typeof v === 'object') {
    if ('mcc' in v && 'mnc' in v) return plmn(v)
    return Object.entries(v).filter(([, x]) => !isNa(x)).map(([k, x]) => `${k}: ${txt(x)}`).join(', ')
  }
  return String(v)
}
/** Line-break opportunities after , / _ @ in long tokens (DNs, URIs, backup names), so table columns stay narrow
 * without breaking short words; <wbr> copies as nothing. */
function brk(s: string): React.ReactNode {
  if (s.length < 16 || !/[,/_@]/.test(s)) return s
  const parts = s.split(/(?<=[,/_@])/)
  return parts.map((x, i) => <React.Fragment key={i}>{x}{i < parts.length - 1 && <wbr />}</React.Fragment>)
}
/** A value as the node returned it ("not available" when missing). */
const val = (v: any): React.ReactNode => (isNa(v) ? <NA /> : brk(txt(v)))
const mono = (v: any): React.ReactNode => (isNa(v) ? <NA /> : <span className="rpt-mono">{brk(txt(v))}</span>)
function plmn(p: any): string {
  if (!p || typeof p !== 'object') return txt(p)
  const n = Number(p.mncLength) || String(p.mnc ?? '').length || 2
  return `${String(p.mcc).padStart(3, '0')}-${String(p.mnc).padStart(n, '0')}`
}
/** Unit label for a column header: '1 mW' -> 'mW'; '0.1 Gbps' -> '× 0.1 Gbps'. */
function unitLabel(u?: string | null): string | null {
  if (!u) return null
  const m = u.match(/^(\d+(?:\.\d+)?)\s*(.+)$/)
  if (m) return Number(m[1]) === 1 ? m[2] : `× ${m[1]} ${m[2]}`
  return u
}
const withUnit = (v: any, u?: string | null): React.ReactNode => (isNa(v) ? <NA /> : `${txt(v)}${u ? ' ' + unitLabel(u) : ''}`)
const id = (dn?: string | null) => (dn ? dn.split(',').slice(-1)[0] : '')
const tz = (() => {
  const o = -new Date().getTimezoneOffset()
  const p = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0')
  return `UTC${o >= 0 ? '+' : '-'}${p(o / 60)}:${p(o % 60)}`
})()
/** A manager timestamp (epoch seconds), in this browser's time zone. */
const when = (ts?: number | null) => (ts ? `${fmtTime(ts)} (${tz})` : null)
/** Age of a manager timestamp at the time the report was generated: '11 h', '3 d'. */
function age(ts: number, ref?: number | null): string {
  const s = Math.max(0, (ref || Date.now() / 1000) - ts)
  return s < 60 ? `${Math.floor(s)} s` : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`
}
const dbm = (mw: any) => (typeof mw === 'number' && mw > 0 ? ` (${(10 * Math.log10(mw)).toFixed(1)} dBm)` : '')

const TONE: Record<string, string> = {
  ENABLED: 'good', UNLOCKED: 'good', ESTABLISHED: 'good', NORMAL: 'good', ACTIVATED: 'good', OPERABLE: 'good', UP: 'good',
  BRM_BACKUP_COMPLETE: 'good', NO_FAULT: 'good', RNT_TIME_LOCKED: 'good', LOCKED_MODE: 'good', COMMIT_COMPLETED: 'good',
  DISABLED: 'bad', LOCKED: 'warn', DOWN: 'bad', INOPERABLE: 'warn', DEACTIVATED: 'warn', CRITICAL: 'bad', MAJOR: 'bad',
  MINOR: 'warn', WARNING: 'warn', SHUTTINGDOWN: 'warn', BRM_BACKUP_INCOMPLETE: 'bad', BRM_BACKUP_CORRUPTED: 'bad',
}
const St = ({ v }: { v: any }) => (isNa(v) ? <NA /> : <span className={`rpt-st ${TONE[String(v)] || ''}`}>{txt(v)}</span>)

function bands(list: { band: number; support: string }[] | undefined, prefix: string): React.ReactNode {
  if (!list?.length) return <NA />
  const full = list.filter((b) => b.support === 'full').map((b) => prefix + b.band)
  const part = list.filter((b) => b.support !== 'full').map((b) => prefix + b.band)
  return <>{full.join(', ') || '—'}{part.length > 0 && <div className="sub">partial: {part.join(', ')}</div>}</>
}

// ================================================================== building blocks
type Col<T> = { h: React.ReactNode; u?: string | null; c: (r: T) => React.ReactNode; num?: boolean; nw?: boolean }
function Tbl<T>({ cols, rows, empty, dense }: { cols: Col<T>[]; rows: T[] | undefined; empty: string; dense?: boolean }) {
  if (!rows?.length) return <p className="rpt-empty">{empty}</p>
  return (
    <div className="rpt-tw">
      <table className={`rpt-t${dense ? ' dense' : ''}`}>
        <thead>
          <tr>{cols.map((c, i) => <th key={i} className={c.num ? 'num' : undefined}>{c.h}{c.u ? <span className="rpt-u"> ({unitLabel(c.u)})</span> : null}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => <tr key={i}>{cols.map((c, j) => <td key={j} className={[c.num && 'num', c.nw && 'nw'].filter(Boolean).join(' ') || undefined}>{c.c(r)}</td>)}</tr>)}
        </tbody>
      </table>
    </div>
  )
}
function KV({ items, one }: { items: [React.ReactNode, React.ReactNode][]; one?: boolean }) {
  return (
    <dl className={`rpt-kv${one ? ' one' : ''}`}>
      {items.map(([k, v], i) => <div key={i}><dt>{k}</dt><dd>{v}</dd></div>)}
    </dl>
  )
}
const H3 = ({ children, n }: { children: React.ReactNode; n?: number }) => <h3>{children}{n !== undefined && <span className="rpt-count">{n}</span>}</h3>
const a = (r: any) => r.a || {}

// ================================================================== sections
function Cover({ d }: { d: any }) {
  const me = d.me || {}
  const bb = d.baseband || {}
  const sw = d.software || {}
  return (
    <>
      <h1 className="rpt-title">{d.name}</h1>
      <div className="rpt-subtitle">{bb.name || 'Baseband'} · {me.managedElementType || 'RadioNode'} · {d.host}</div>
      <KV items={[
        ['Node name', d.name],
        ['ManagedElement', `ManagedElement=${me.managedElementId ?? '1'}`],
        ['User label', val(me.userLabel)],
        ['Network ME id', val(me.networkManagedElementId)],
        ['Site location', val(me.siteLocation)],
        ['Location name', val(me.locationName)],
        ['Product', bb.name ? <>{bb.name} <span className="rpt-mono">{bb.number} {bb.revision}</span></> : <NA />],
        ['Serial number', mono(bb.serial)],
        ['Production date', val(bb.date)],
        ['Vendor', val(me.vendorName)],
        ['Running software', sw.number ? <><span className="rpt-mono">{sw.number} {sw.revision}</span>{sw.name ? ` (${sw.name})` : ''}</> : <NA />],
        ['Release', val(sw.release)],
        ['Software state', <St v={sw.state} />],
        ['Functions', val(me.managedElementTypeList)],
        ...(d.enb ? [['eNB id / PLMN', `${txt(d.enb.id)} · ${plmn(d.enb.plmn)}`] as [string, React.ReactNode]] : []),
        ...(d.gnb ? [['gNB id', `${txt(d.gnb.id)} (${txt(d.gnb.length)} bits)`] as [string, React.ReactNode]] : []),
        ['Node time', me.localDateTime ? `${me.localDateTime} ${me.timeZone || ''}`.trim() : <NA />],
        ['Manager', <>EasyElementManager {d.manager_version ? <span className="rpt-mono">{d.manager_version}</span> : <span className="rpt-na">version not available</span>}</>],
        ['Generated', when(d.generated)],
        ['Generated by', val(d.user)],
      ]} />
    </>
  )
}

function Summary({ d }: { d: any }) {
  const al = d.alarms
  const lte = d.cells?.lte, nr = d.cells?.nr
  const tn = d.tn_ports
  const tiles: { k: string; v: React.ReactNode; f?: React.ReactNode; tone?: string }[] = [
    al ? { k: 'Active alarms', v: al.totalActive ?? '—', tone: al.sumCritical || al.sumMajor ? 'bad' : al.sumMinor || al.sumWarning ? 'warn' : 'good',
      f: `${al.sumCritical ?? 0} critical · ${al.sumMajor ?? 0} major · ${al.sumMinor ?? 0} minor · ${al.sumWarning ?? 0} warning` }
      : { k: 'Active alarms', v: <NA /> },
    { k: 'LTE cells enabled', v: <>{lte?.enabled ?? 0}<small>of {lte?.total ?? 0}</small></>, tone: lte?.total ? (lte.disabled || lte.other ? 'warn' : 'good') : undefined,
      f: lte?.total ? `${lte.disabled} disabled${lte.other ? ` · ${lte.other} other` : ''}` : 'no LTE cells' },
    ...(nr?.total ? [{ k: 'NR cells enabled', v: <>{nr.enabled}<small>of {nr.total}</small></>, tone: nr.disabled ? 'warn' : 'good', f: `${nr.disabled} disabled` }] : []),
    { k: 'TN ports up', v: <>{tn?.enabled ?? 0}<small>of {tn?.total ?? 0} EthernetPort</small></>, tone: tn?.total ? (tn.enabled === tn.total ? 'good' : 'warn') : undefined,
      f: (tn?.ports || []).map((p: any) => `${p.id} ${p.speed || ''}`.trim()).join(' · ') || 'no EthernetPort MOs' },
    { k: 'Hardware units enabled', v: <>{d.units?.enabled ?? 0}<small>of {d.units?.total ?? 0}</small></>, tone: d.units?.total ? (d.units.enabled === d.units.total ? 'good' : 'warn') : undefined },
    { k: 'Core network', v: d.core?.mme?.total ? <>{d.core.mme.enabled}<small>of {d.core.mme.total} MME</small></> : <NA />,
      tone: d.core?.mme?.total ? (d.core.mme.enabled === d.core.mme.total ? 'good' : 'bad') : undefined,
      f: d.core?.amf?.total ? `AMF ${d.core.amf.enabled} of ${d.core.amf.total} enabled` : undefined },
    { k: 'Synchronization', v: d.sync?.state ? <span style={{ fontSize: '0.75em' }}>{d.sync.state}</span> : <NA />,
      tone: d.sync?.state ? (/LOCKED/.test(d.sync.state) && !/UNLOCKED/.test(d.sync.state) ? 'good' : 'warn') : undefined,
      f: d.sync?.quality ? `clock quality ${d.sync.quality}` : undefined },
    { k: 'NTP', v: d.ntp?.length ? <>{d.ntp.length}<small>server{d.ntp.length > 1 ? 's' : ''}</small></> : <NA />,
      tone: d.ntp?.length ? (d.ntp.every((s: any) => s.admin.every((x: string) => x === 'UNLOCKED')) ? 'good' : 'warn') : 'warn',
      f: (d.ntp || []).map((s: any) => `${s.address} ${Array.from(new Set(s.admin)).join('/')}`).join(' · ') || 'no NtpServer MO' },
    { k: 'Last node backup, age', v: d.node_backup?.ts ? age(d.node_backup.ts, d.ts) : <NA />, tone: d.node_backup ? (Date.now() / 1000 - d.node_backup.ts < 7 * 86400 ? 'good' : 'warn') : 'warn',
      f: d.node_backup ? `${d.node_backup.name} · ${d.node_backup.time} · ${d.node_backup.count} on the node` : d.node_backup_error || 'no node backup' },
    { k: 'Last vault copy, age', v: d.vault?.ts ? age(d.vault.ts, d.ts) : <NA />, tone: d.vault ? (Date.now() / 1000 - d.vault.ts < 7 * 86400 ? 'good' : 'warn') : 'warn',
      f: d.vault ? `${d.vault.name} · ${fmtTime(d.vault.ts)} · ${d.vault.count} in the vault` : 'nothing in the vault' },
    { k: 'License manager', v: d.license?.state ? <span style={{ fontSize: '0.8em' }}>{d.license.state}</span> : <NA />, tone: d.license?.state === 'NORMAL' ? 'good' : 'warn',
      f: d.license ? `${d.license.active} of ${d.license.features} features active` : undefined },
  ]
  return (
    <div className="rpt-glance">
      {tiles.map((t) => (
        <div key={t.k} className={`rpt-tile ${t.tone || ''}`}>
          <div className="k">{t.k}</div>
          <div className="v">{t.v}</div>
          {t.f && <div className="f">{t.f}</div>}
        </div>
      ))}
    </div>
  )
}

function Hardware({ d }: { d: any }) {
  const src = d.tn_source
  return (
    <>
      <H3 n={d.units?.length}>Units</H3>
      <Tbl rows={d.units} empty="No FieldReplaceableUnit on the node." cols={[
        { h: 'Unit', c: (r: any) => <><span className="rpt-mono">{r.id}</span>{r.userLabel && <div className="sub">{r.userLabel}</div>}</> },
        { h: 'Product', c: (r: any) => val(r.name) },
        { h: 'Product number', c: (r: any) => mono(r.number) },
        { h: 'Revision', c: (r: any) => mono(r.revision) },
        { h: 'Serial', c: (r: any) => mono(r.serial) },
        { h: 'Production date', c: (r: any) => val(r.date) },
        { h: 'Position', c: (r: any) => val(r.position) },
        { h: 'State', c: (r: any) => <><St v={r.oper} /><div className="sub">{txt(r.admin)}</div></> },
      ]} />

      <H3 n={d.tn?.length}>TN ports and their SFPs</H3>
      <Tbl rows={d.tn} empty="No TN port found." cols={[
        { h: 'Port', c: (r: any) => <><b>{r.port}</b>{r.type && <div className="sub">{r.type}</div>}</> },
        { h: 'Link', c: (r: any) => r.link ? <><St v={r.link} /><div className="sub">{r.enabled === false ? 'port not enabled' : r.enabled ? 'enabled' : ''}</div></> : <St v={r.state} /> },
        { h: 'Speed', c: (r: any) => <>{val(r.speed)}{r.cfg_speed && <div className="sub">set: {r.cfg_speed}</div>}</> },
        { h: 'Auto-neg', c: (r: any) => val(r.autoneg) },
        { h: 'SFP vendor', c: (r: any) => r.sfp ? val(r.sfp.vendor) : r.sfp_present === false ? <span className="rpt-na">no SFP</span> : <NA /> },
        { h: 'SFP part', c: (r: any) => r.sfp ? <>{mono(r.sfp.part)}{r.sfp.rev && <div className="sub">rev {r.sfp.rev}</div>}</> : '—' },
        { h: 'SFP speed', c: (r: any) => r.sfp ? <>{val(r.sfp.speed)}{r.sfp.compliance?.length ? <div className="sub">{txt(r.sfp.compliance)}</div> : null}{r.sfp.nominal && <div className="sub">nominal {r.sfp.nominal}</div>}</> : '—' },
        { h: 'SFP serial', c: (r: any) => r.sfp ? mono(r.sfp.serial) : '—' },
        { h: 'MO', c: (r: any) => r.ethernet_port ? mono(id(r.ethernet_port)) : <span className="rpt-na">no EthernetPort</span> },
      ]} />
      <p className="rpt-note">{src?.ok ? `Connector facts from the node's ECLI (${src.cmd}), read ${when(src.ts)}.`
        : `The node's ECLI could not be read${src?.error ? ` (${src.error})` : ''}: modelled TN ports only.`}</p>

      <H3 n={d.radios?.length}>Radios</H3>
      <Tbl rows={d.radios} empty="No radio unit on the node." cols={[
        { h: 'Unit', c: (r: any) => <span className="rpt-mono">{r.id}</span> },
        { h: 'Product', c: (r: any) => <>{val(r.name)}<div className="sub rpt-mono">{txt(r.number)} {txt(r.revision)}</div></> },
        { h: 'Serial', c: (r: any) => mono(r.serial) },
        { h: 'Sector', c: (r: any) => r.sectors?.length ? r.sectors.map((s: any) => s.label || `SectorEquipmentFunction=${s.id}`).join(', ') : <span className="rpt-na">no sector</span> },
        { h: 'LTE bands', c: (r: any) => bands(r.lte_bands, 'B') },
        { h: 'NR bands', c: (r: any) => bands(r.nr_bands, 'n') },
        { h: 'DL range', c: (r: any) => val(r.dl) },
        { h: 'UL range', c: (r: any) => val(r.ul) },
        { h: 'State', c: (r: any) => <St v={r.oper} /> },
      ]} />
      <p className="rpt-note">Bands from SectorEquipmentFunction eUtranFqBands / nRFqBands of the sector each radio serves; ranges from its RfPort or Transceiver.</p>

      <H3 n={d.sfps?.length}>SFP modules</H3>
      <Tbl rows={d.sfps} empty="No SfpModule on the node." dense cols={[
        { h: 'Unit / slot', c: (r: any) => <><span className="rpt-mono">{r.unit}/{r.id}</span>{r.unit_name && <div className="sub">{r.unit_name}</div>}</> },
        { h: 'Used by', c: (r: any) => val(r.used_by) },
        { h: 'Vendor', c: (r: any) => (sfpEmpty(r) ? <span className="rpt-na">no module data</span> : val(r.vendor)) },
        { h: 'Part', c: (r: any) => (sfpEmpty(r) ? '—' : mono(r.part)) },
        { h: 'Product number', c: (r: any) => (sfpEmpty(r) ? '—' : <>{mono(r.number)}{r.revision && <div className="sub">{r.revision}</div>}</>) },
        { h: 'Max rate', u: d.sfp_rate_unit, num: true, c: (r: any) => (sfpEmpty(r) && isNa(r.rate) ? '—' : val(r.rate)) },
        { h: 'Serial', c: (r: any) => (sfpEmpty(r) ? '—' : mono(r.serial)) },
        { h: 'Production date', c: (r: any) => (sfpEmpty(r) ? '—' : val(r.date)) },
        { h: 'State', c: (r: any) => <St v={r.oper} /> },
      ]} />

      <H3 n={d.ri_links?.length}>RI links</H3>
      <Tbl rows={d.ri_links} empty="No RiLink on the node." cols={[
        { h: 'Link', c: (r: any) => <span className="rpt-mono">{r.id}</span> },
        { h: 'Port 1', c: (r: any) => val(r.a) },
        { h: 'Port 2', c: (r: any) => val(r.b) },
        { h: 'Rate', u: d.ri_units?.linkRate, num: true, c: (r: any) => val(r.rate) },
        { h: 'State', c: (r: any) => <St v={r.oper} /> },
      ]} />

      <H3 n={d.inventory?.length}>Hardware inventory</H3>
      <Tbl rows={d.inventory} empty="The node's HwInventory is empty." dense cols={[
        { h: 'Type', c: (r: any) => val(r.type) },
        { h: 'Name', c: (r: any) => <>{val(r.name)}{r.model && r.model !== r.name && <div className="sub">{r.model}</div>}</> },
        { h: 'Vendor', c: (r: any) => val(r.vendor) },
        { h: 'Product number', c: (r: any) => mono(r.number) },
        { h: 'Revision', c: (r: any) => mono(r.revision) },
        { h: 'Serial', c: (r: any) => mono(r.serial) },
        { h: 'Manufactured', c: (r: any) => val(r.date) },
        { h: 'Equipment', c: (r: any) => val(r.equipment) },
      ]} />
    </>
  )
}

/** An SFP cage whose module reports no product data at all (empty cage, or a module without data). */
const sfpEmpty = (r: any) => [r.vendor, r.part, r.number, r.serial].every(isNa)

function Software({ d }: { d: any }) {
  const run = d.running
  const node = [...(d.packages || []), ...(d.versions || [])]
  return (
    <>
      <KV items={[
        ['Running', run ? <><span className="rpt-mono">{run.number} {run.revision}</span>{run.name ? ` (${run.name})` : ''}</> : <NA />],
        ['Release', val(d.release || run?.release)],
        ['Description', val(run?.description)],
        ['Package date', val(run?.date)],
        ['Default URI (SwM)', mono(d.swm?.defaultUri)],
        // the model states this unit only in the description ("interval in seconds")
        ['Fallback timer', withUnit(d.swm?.fallbackTimer, d.swm_units?.fallbackTimer || 's')],
      ]} />
      <H3 n={node.length}>Software on the node</H3>
      <Tbl rows={node} empty="No UpgradePackage or SwVersion on the node." cols={[
        { h: 'MO', c: (r: any) => <>{r.kind}<div className="sub rpt-mono">{r.id}</div></> },
        { h: 'Product', c: (r: any) => <>{val(r.name)}<div className="sub rpt-mono">{txt(r.number)} {txt(r.revision)}</div></> },
        { h: 'Release', c: (r: any) => val(r.release) },
        { h: 'State', c: (r: any) => r.kind === 'UpgradePackage' ? <St v={r.state} /> : r.running ? <span className="rpt-st good">running</span> : '—' },
        { h: 'Created / installed', c: (r: any) => val(r.created || r.installed) },
        { h: 'Activated', c: (r: any) => r.kind === 'UpgradePackage' ? '—' : val(r.activated) },
        { h: 'Source', c: (r: any) => r.kind === 'UpgradePackage' ? mono(r.uri) : '—' },
      ]} />
      <H3 n={d.server?.length}>Packages on this manager's file server</H3>
      {d.server_error && <p className="rpt-err">Cannot list the packages: {d.server_error}</p>}
      <Tbl rows={d.server} empty="No upgrade package on this manager's file server." cols={[
        { h: 'Package', c: (r: any) => <><span className="rpt-mono">{r.name}</span><div className="sub">{r.kind === 'zip' ? 'zip' : 'folder'}</div></> },
        { h: 'Product', c: (r: any) => r.number ? <><span className="rpt-mono">{r.number} {r.revision}</span>{r.product && <div className="sub">{r.product}</div>}</> : <NA /> },
        { h: 'Release', c: (r: any) => val(r.release) },
        { h: 'Description', c: (r: any) => <>{val(r.description)}{r.problem && <div className="sub rpt-err">{r.problem}</div>}</> },
        { h: 'Size', num: true, nw: true, c: (r: any) => (r.size ? fmtBytes(r.size) : <NA />) },
        { h: 'Files', num: true, c: (r: any) => val(r.files) },
      ]} />
    </>
  )
}

function Licenses({ d, opts, filter }: { d: any; opts: Opts; filter: string }) {
  const lm = d.lm || {}
  const kf = d.key_file || {}
  const c = d.counts || {}
  const f = filter.trim().toLowerCase()
  const match = (x: any) => !f || `${x.keyId} ${x.id} ${x.description}`.toLowerCase().includes(f)
  const feats = (d.features || []).filter(match)
  const activeOn = feats.filter((x: any) => x.feature === 'ACTIVATED' && x.license === 'ENABLED')
  const licensedOff = feats.filter((x: any) => x.feature !== 'ACTIVATED' && x.license === 'ENABLED')
  const unlicensed = feats.filter((x: any) => x.license !== 'ENABLED')
  const featCols = [
    { h: 'Key id', c: (r: any) => mono(r.keyId || r.id) },
    { h: 'Description', c: (r: any) => val(r.description) },
    { h: 'Feature', c: (r: any) => <St v={r.feature} /> },
    { h: 'License', c: (r: any) => <St v={r.license} /> },
    { h: 'Service', c: (r: any) => <St v={r.service} /> },
  ]
  return (
    <>
      <KV items={[
        ['License manager state', <St v={lm.lmState} />],
        ['Fingerprint', mono(lm.fingerprint)],
        ['Key file sequence number', val(kf.sequenceNumber)],
        ['Key file installed', val(kf.installationTime)],
        ['Key file product type', val(kf.productType)],
        ['Locatable', val(kf.locatable)],
        ['Last inventory change', val(lm.lastInventoryChange)],
        ['Last inventory refresh', val(lm.lastLicenseInventoryRefresh)],
        ['License server', val(lm.referenceToLicenseServer)],
        ['Feature keys installed', val(c.keys)],
        ['Features', `${c.active ?? 0} active · ${c.licensed_inactive ?? 0} licensed, not active · ${c.unlicensed ?? 0} not licensed`],
        ['First key expiry', c.first_expiry ? c.first_expiry : c.keys ? 'no key with an expiry date' : <NA />],
      ]} />
      {f && <p className="rpt-note">Feature lists filtered by “{filter.trim()}”.</p>}
      <H3 n={activeOn.length}>Active &amp; enabled licenses</H3>
      <p className="rpt-note">Features that are licensed (<span className="rpt-mono">licenseState=ENABLED</span>) and switched on (<span className="rpt-mono">featureState=ACTIVATED</span>).</p>
      <Tbl rows={activeOn} empty={f ? 'No active, enabled feature matches the filter.' : 'No feature is active and enabled.'} dense cols={featCols} />

      <H3 n={licensedOff.length}>Licensed, not active</H3>
      <p className="rpt-note">Licensed (<span className="rpt-mono">licenseState=ENABLED</span>) but not switched on — these can be activated without installing a new key.</p>
      {!opts.inactive ? <p className="rpt-empty">List left out (switch on “List inactive features” to include it).</p>
        : <Tbl rows={licensedOff} empty={f ? 'No licensed, inactive feature matches the filter.' : 'No licensed feature is inactive.'} dense cols={featCols} />}

      <H3 n={unlicensed.length}>Not licensed</H3>
      <p className="rpt-note">No enabling license on the node (<span className="rpt-mono">licenseState</span> not ENABLED) — a feature key would be required to use these.</p>
      {!opts.inactive ? <p className="rpt-empty">List left out (switch on “List inactive features” to include it).</p>
        : <Tbl rows={unlicensed} empty={f ? 'No unlicensed feature matches the filter.' : 'Every feature is licensed.'} dense cols={featCols} />}
      <H3 n={d.capacities?.length}>Capacities</H3>
      <Tbl rows={d.capacities} empty="No CapacityState on the node." dense cols={[
        { h: 'Key id', c: (r: any) => mono(r.keyId || r.id) },
        { h: 'Description', c: (r: any) => val(r.description) },
        { h: 'Current limit', num: true, c: (r: any) => r.currentCapacityLimit?.noLimit ? 'no limit' : val(r.currentCapacityLimit?.value) },
        { h: 'Granted', num: true, c: (r: any) => val(r.grantedCapacityLevel) },
        { h: 'Unit', c: (r: any) => val(r.capacityUnit) },
        { h: 'License', c: (r: any) => <St v={r.licenseState} /> },
        { h: 'Service', c: (r: any) => <St v={r.serviceState} /> },
        { h: 'Limit reached', c: (r: any) => val(r.licensedCapacityLimitReached) },
      ]} />
    </>
  )
}

function Radio({ d }: { d: any }) {
  const u = d.units || {}
  const sector = (s: any) => s ? <>{s.label || `SectorEquipmentFunction=${s.id}`}{s.radios?.length ? <div className="sub">{s.radios.join(', ')}</div> : null}</> : <NA />
  return (
    <>
      {d.enb && <KV items={[['eNB id', val(d.enb.eNBId)], ['eNB PLMN', d.enb.eNodeBPlmnId ? plmn(d.enb.eNodeBPlmnId) : <NA />]]} />}
      <H3 n={d.lte?.length}>LTE cells</H3>
      <Tbl rows={d.lte} empty="No LTE cell on the node." cols={[
        { h: 'Cell', c: (r: any) => <><span className="rpt-mono">{r.cls}={r.id}</span>{r.label && <div className="sub">{r.label}</div>}</> },
        { h: 'State', c: (r: any) => <><St v={r.oper} /><div className="sub">{txt(r.admin)}{!isNa(r.availability) ? ` · ${txt(r.availability)}` : ''}</div></> },
        { h: 'EARFCN', num: true, c: (r: any) => <>{val(r.earfcn_dl)}{r.earfcn_ul !== null && r.earfcn_ul !== undefined && <div className="sub">UL {r.earfcn_ul}</div>}</> },
        { h: 'Band', c: (r: any) => <>{r.band ? `B${r.band} ${r.duplex}` : <NA />}{r.dl_mhz && <div className="sub">{r.dl_mhz} MHz</div>}</> },
        { h: 'Bandwidth', u: u.lte_fdd?.dlChannelBandwidth || u.lte_tdd?.channelBandwidth, num: true,
          c: (r: any) => <>{val(r.bw_dl)}{r.bw_ul && r.bw_ul !== r.bw_dl && <div className="sub">UL {r.bw_ul}</div>}</> },
        { h: 'PCI', num: true, c: (r: any) => val(r.pci) },
        { h: 'TAC', num: true, c: (r: any) => val(r.tac) },
        { h: 'Cell id', num: true, c: (r: any) => val(r.cellId) },
        { h: 'Sector / radio', c: (r: any) => r.carriers?.length ? r.carriers.map((c: any, i: number) => <div key={i}>{sector(c.sector)}</div>) : <NA /> },
        { h: 'Power', u: u.sc?.configuredMaxTxPower, num: true, c: (r: any) => r.carriers?.length ? r.carriers.map((c: any, i: number) => <div key={i}>{val(c.power_mw)}<span className="sub">{dbm(c.power_mw)}</span><div className="sub">{c.tx}T{c.rx}R</div></div>) : <NA /> },
      ]} />
      {d.lte?.some((r: any) => r.tdd) && <p className="rpt-note">TDD: {d.lte.filter((r: any) => r.tdd).map((r: any) => `cell ${r.id} subframe assignment ${txt(r.tdd.sa)}, special subframe pattern ${txt(r.tdd.ssp)}`).join('; ')}.
        PLMNs: {d.lte.map((r: any) => `cell ${r.id} ${txt(r.plmns) || 'not available'}`).join('; ')}.</p>}
      <H3 n={d.nr?.length}>NR cells</H3>
      <Tbl rows={d.nr} empty="No NR cell on this node." cols={[
        { h: 'Cell', c: (r: any) => <><span className="rpt-mono">NRCellDU={r.id}</span>{r.label && <div className="sub">{r.label}</div>}</> },
        { h: 'State', c: (r: any) => <><St v={r.oper} /><div className="sub">{txt(r.admin)}</div></> },
        { h: 'ARFCN', num: true, c: (r: any) => r.carriers?.length ? r.carriers.map((c: any, i: number) => <div key={i}>{val(c.arfcn_dl)}</div>) : val(r.ssb) },
        { h: 'Bandwidth', u: u.nrsc?.bSChannelBwDL, num: true, c: (r: any) => r.carriers?.length ? r.carriers.map((c: any, i: number) => <div key={i}>{val(c.bw_dl)}</div>) : <NA /> },
        { h: 'PCI', num: true, c: (r: any) => val(r.pci) },
        { h: 'TAC', num: true, c: (r: any) => val(r.tac) },
        { h: 'Cell local id', num: true, c: (r: any) => val(r.cellLocalId) },
        { h: 'Sector / radio', c: (r: any) => r.carriers?.length ? r.carriers.map((c: any, i: number) => <div key={i}>{sector(c.sector)}</div>) : <NA /> },
        { h: 'Power', u: u.nrsc?.configuredMaxTxPower, num: true, c: (r: any) => r.carriers?.length ? r.carriers.map((c: any, i: number) => <div key={i}>{val(c.power_mw)}</div>) : <NA /> },
      ]} />
      <H3 n={d.sectors?.length}>Sectors</H3>
      <Tbl rows={d.sectors} empty="No SectorEquipmentFunction on the node." cols={[
        { h: 'Sector', c: (r: any) => <><span className="rpt-mono">SectorEquipmentFunction={r.id}</span>{r.label && <div className="sub">{r.label}</div>}</> },
        { h: 'State', c: (r: any) => <><St v={r.oper} /><div className="sub">{txt(r.admin)}</div></> },
        { h: 'Radios', c: (r: any) => r.radios?.length ? r.radios.map((x: any) => `${x.name || ''} (${x.id})`.trim()).join(', ') : <NA /> },
        { h: 'LTE bands', c: (r: any) => bands(r.lte_bands, 'B') },
        { h: 'NR bands', c: (r: any) => bands(r.nr_bands, 'n') },
        { h: 'HW output power', u: u.sef?.availableHwOutputPower, num: true, c: (r: any) => val(r.hw_power_mw) },
        { h: 'Used by', c: (r: any) => val(r.used_by) },
      ]} />
    </>
  )
}

function Transport({ d }: { d: any }) {
  const rows = (c: string) => d[c]?.rows || []
  const un = (c: string) => d[c]?.units || {}
  const ifOf = (dn: string) => dn.split(',').slice(0, -1).join(',')
  const ifs = Object.fromEntries([...rows('InterfaceIPv4'), ...rows('InterfaceIPv6')].map((r: any) => [r.dn, r.a]))
  const addrs = [...rows('AddressIPv4'), ...rows('AddressIPv6')]
  const hops = rows('NextHop')
  const routes = rows('Dst').flatMap((r: any) => {
    const hs = hops.filter((h: any) => h.dn.startsWith(r.dn + ','))
    return (hs.length ? hs : [null]).map((h: any) => ({ dst: r, hop: h }))
  })
  const routerOf = (dn: string) => (dn.match(/Router=([^,]+)/) || [])[1]
  return (
    <>
      <H3 n={rows('EthernetPort').length}>TN ports (EthernetPort)</H3>
      <Tbl rows={rows('EthernetPort')} empty="No EthernetPort on the node." cols={[
        { h: 'Port', c: (r: any) => <><span className="rpt-mono">{r.id}</span>{a(r).userLabel && <div className="sub">{a(r).userLabel}</div>}</> },
        { h: 'State', c: (r: any) => <><St v={a(r).operationalState} /><div className="sub">{txt(a(r).administrativeState)}</div></> },
        { h: 'Configured mode', c: (r: any) => val(a(r).admOperatingMode) },
        { h: 'Actual mode', c: (r: any) => val(a(r).operOperatingMode) },
        { h: 'Auto-neg', c: (r: any) => val(a(r).autoNegEnable) },
        { h: 'MTU', u: un('EthernetPort').mtu, num: true, c: (r: any) => val(a(r).mtu) },
        { h: 'MAC', c: (r: any) => mono(a(r).macAddress) },
        { h: 'On', c: (r: any) => val(a(r).encapsulation) },
      ]} />
      <H3 n={rows('VlanPort').length}>VLANs</H3>
      <Tbl rows={rows('VlanPort')} empty="No VlanPort on the node." cols={[
        { h: 'VLAN port', c: (r: any) => <span className="rpt-mono">{r.id}</span> },
        { h: 'VLAN id', num: true, c: (r: any) => val(a(r).vlanId) },
        { h: 'Tagged', c: (r: any) => val(a(r).isTagged) },
        { h: 'On', c: (r: any) => val(a(r).encapsulation) },
        { h: 'Used by', c: (r: any) => val(a(r).reservedBy) },
      ]} />
      {rows('Bridge').length > 0 && <>
        <H3 n={rows('Bridge').length}>Bridges</H3>
        <Tbl rows={rows('Bridge')} empty="" cols={[{ h: 'Bridge', c: (r: any) => mono(r.id) }, { h: 'Ports', c: (r: any) => val(a(r).port) }]} />
      </>}
      <H3 n={addrs.length}>IP addresses</H3>
      <Tbl rows={addrs} empty="No IP address on the node." cols={[
        { h: 'Router', c: (r: any) => mono(routerOf(r.dn)) },
        { h: 'Interface', c: (r: any) => mono(id(ifOf(r.dn))) },
        { h: 'Address', c: (r: any) => mono(a(r).address) },
        { h: 'In use', c: (r: any) => mono(a(r).usedAddress) },
        { h: 'Mode', c: (r: any) => val(a(r).configurationMode) },
        { h: 'Interface on', c: (r: any) => val(ifs[ifOf(r.dn)]?.encapsulation) },
        { h: 'MTU', u: un('InterfaceIPv4').mtu, num: true, c: (r: any) => val(ifs[ifOf(r.dn)]?.mtu) },
        { h: 'State', c: (r: any) => <St v={ifs[ifOf(r.dn)]?.operationalState} /> },
        { h: 'Used by', c: (r: any) => val(a(r).reservedBy) },
      ]} />
      <H3 n={rows('Router').length}>Routers</H3>
      <Tbl rows={rows('Router')} empty="No Router on the node." cols={[
        { h: 'Router', c: (r: any) => mono(r.id) },
        { h: 'TTL', num: true, c: (r: any) => val(a(r).ttl) },
        { h: 'Hop limit', num: true, c: (r: any) => val(a(r).hopLimit) },
        { h: 'User label', c: (r: any) => val(a(r).userLabel) },
      ]} />
      <H3 n={routes.length}>Static routes</H3>
      <Tbl rows={routes} empty="No static route on the node." cols={[
        { h: 'Router', c: (r: any) => mono(routerOf(r.dst.dn)) },
        { h: 'Destination', c: (r: any) => <>{mono(a(r.dst).dst)}<div className="sub">Dst={r.dst.id}</div></> },
        { h: 'Next hop', c: (r: any) => (r.hop ? mono(a(r.hop).address || a(r.hop).reference) : <NA />) },
        { h: 'Admin distance', num: true, c: (r: any) => (r.hop ? val(a(r.hop).adminDistance) : '—') },
        { h: 'BFD', c: (r: any) => (r.hop ? val(a(r.hop).bfdMonitoring) : '—') },
        { h: 'State', c: (r: any) => (r.hop ? <St v={a(r.hop).nextHopState} /> : '—') },
      ]} />
      <H3 n={rows('SctpEndpoint').length}>SCTP endpoints</H3>
      <Tbl rows={rows('SctpEndpoint')} empty="No SctpEndpoint on the node." cols={[
        { h: 'Endpoint', c: (r: any) => mono(r.id) },
        { h: 'Local address', c: (r: any) => val(a(r).localIpAddress) },
        { h: 'Port', num: true, c: (r: any) => val(a(r).portNumber) },
        { h: 'State', c: (r: any) => <St v={a(r).operationalState} /> },
        { h: 'Used by', c: (r: any) => val(a(r).reservedBy) },
      ]} />
      <Tbl rows={rows('SctpAssociation')} empty="No SCTP association." cols={[
        { h: 'Association', c: (r: any) => <>{mono(r.id)}<div className="sub">{id(ifOf(r.dn))}</div></> },
        { h: 'State', c: (r: any) => <St v={a(r).associationState} /> },
        { h: 'Local', c: (r: any) => `${txt(a(r).localIpAddress)}:${txt(a(r).localPortNumber)}` },
        { h: 'Remote', c: (r: any) => `${txt(a(r).remoteIpAddress)}:${txt(a(r).remotePortNumber)}` },
      ]} />
      <H3 n={rows('TermPointToMme').length + rows('TermPointToAmf').length}>Core network links (MME / AMF)</H3>
      <Tbl rows={[...rows('TermPointToMme').map((r: any) => ({ ...r, k: 'MME' })), ...rows('TermPointToAmf').map((r: any) => ({ ...r, k: 'AMF' }))]}
        empty="No TermPointToMme or TermPointToAmf on the node." cols={[
          { h: 'Link', c: (r: any) => <>{r.k} <span className="rpt-mono">{r.id}</span></> },
          { h: 'Name', c: (r: any) => val(a(r).mmeName || a(r).amfName) },
          { h: 'Address', c: (r: any) => mono([a(r).ipAddress1 || a(r).ipv4Address1, a(r).ipAddress2 || a(r).ipv4Address2].filter((x) => x && x !== '0.0.0.0')) },
          { h: 'In use', c: (r: any) => mono(a(r).usedIpAddress) },
          { h: 'State', c: (r: any) => <><St v={a(r).operationalState} /><div className="sub">{txt(a(r).administrativeState)}{!isNa(a(r).availabilityStatus) ? ` · ${txt(a(r).availabilityStatus)}` : ''}</div></> },
        ]} />
      <H3 n={rows('NtpServer').length}>NTP servers</H3>
      <Tbl rows={rows('NtpServer')} empty="No NtpServer on the node." cols={[
        { h: 'Server', c: (r: any) => mono(a(r).serverAddress) },
        { h: 'Admin', c: (r: any) => <St v={a(r).administrativeState} /> },
        { h: 'MO', c: (r: any) => val(r.dn) },
        { h: 'User label', c: (r: any) => val(a(r).userLabel) },
      ]} />
      {rows('DnsClient').length > 0 && <>
        <H3 n={rows('DnsClient').length}>DNS client</H3>
        <Tbl rows={rows('DnsClient')} empty="" cols={[{ h: 'Router', c: (r: any) => mono(routerOf(r.dn)) }, { h: 'Servers', c: (r: any) => mono(a(r).serverAddress) },
          { h: 'Domain', c: (r: any) => val(a(r).localDomainName) }, { h: 'Mode', c: (r: any) => val(a(r).configurationMode) }]} />
      </>}
      <H3>Synchronization</H3>
      <Tbl rows={rows('RadioEquipmentClock')} empty="No RadioEquipmentClock on the node." cols={[
        { h: 'Clock', c: (r: any) => mono(r.id) },
        { h: 'State', c: (r: any) => <St v={a(r).radioClockState} /> },
        { h: 'Quality', c: (r: any) => val(a(r).clockOperQuality) },
        { h: 'Settled quality', c: (r: any) => val(a(r).clockSettledQuality) },
        { h: 'Current reference', c: (r: any) => val(id(a(r).currentRadioClockReference)) },
      ]} />
      <Tbl rows={rows('RadioEquipmentClockReference')} empty="No clock reference." cols={[
        { h: 'Reference', c: (r: any) => mono(r.id) },
        { h: 'Type', c: (r: any) => val(a(r).syncRefType) },
        { h: 'Priority', num: true, c: (r: any) => val(a(r).priority) },
        { h: 'Status', c: (r: any) => <><St v={a(r).referenceStatus} /><div className="sub">{txt(a(r).operationalState)} · {txt(a(r).administrativeState)}</div></> },
        { h: 'Quality level', c: (r: any) => val(a(r).operQualityLevel) },
        { h: 'Source', c: (r: any) => val(a(r).encapsulation) },
      ]} />
    </>
  )
}

function Alarms({ d }: { d: any }) {
  const s = d.summary || {}
  return (
    <>
      <p className="rpt-note">Fm: {txt(s.totalActive ?? 0)} active ({txt(s.sumCritical ?? 0)} critical, {txt(s.sumMajor ?? 0)} major, {txt(s.sumMinor ?? 0)} minor, {txt(s.sumWarning ?? 0)} warning); last change {txt(s.lastChanged) || 'not available'}.</p>
      <Tbl rows={d.alarms} empty="No active alarms." cols={[
        { h: 'Severity', c: (r: any) => <St v={a(r).activeSeverity} /> },
        { h: 'Specific problem', c: (r: any) => <>{val(a(r).specificProblem)}{a(r).additionalText && <div className="sub">{txt(a(r).additionalText)}</div>}</> },
        { h: 'Source', c: (r: any) => val(a(r).source) },
        { h: 'Event type / cause', c: (r: any) => <>{val(a(r).eventType)}<div className="sub">{txt(a(r).probableCause)}</div></> },
        { h: 'Raised', c: (r: any) => val(a(r).originalEventTime || a(r).eventTime) },
        { h: 'Last event', c: (r: any) => val(a(r).lastEventTime) },
      ]} />
    </>
  )
}

function Backups({ d }: { d: any }) {
  const n = d.node
  return (
    <>
      {d.error && <p className="rpt-err">The node's backup state could not be read: {d.error}</p>}
      {n && <KV items={[
        ['Scheduler', <St v={n.scheduler?.adminState} />],
        ['Next scheduled backup', val(n.scheduler?.nextScheduledTime)],
        ['Scheduled backups kept', val(n.scheduler?.maxStoredScheduledBackups)],
        ['Manual backups kept', val(n.housekeeping?.maxStoredManualBackups)],
        ['Housekeeping auto delete', val(n.housekeeping?.autoDelete)],
        ['Auto export', val(n.scheduler?.autoExport)],
        ['Last created', val(n.labels?.lastCreatedBackup)],
        ['Last exported', val(n.labels?.lastExportedBackup)],
        ['Last restored', val(n.labels?.lastRestoredBackup)],
        ['Last imported', val(n.labels?.lastImportedBackup)],
      ]} />}
      <H3 n={n?.backups?.length}>Node backups</H3>
      <Tbl rows={n?.backups} empty="No backup on the node." cols={[
        { h: 'Id', num: true, c: (r: any) => val(r.id) },
        { h: 'Name', c: (r: any) => mono(r.name) },
        { h: 'Created', nw: true, c: (r: any) => val(r.time) },
        { h: 'Type', c: (r: any) => val(r.type) },
        { h: 'Software', c: (r: any) => mono(r.sw) },
        { h: 'Status', c: (r: any) => <St v={r.status} /> },
        { h: 'Created by', c: (r: any) => (r.by ? `this manager (${r.by})` : <span className="rpt-na">not by this manager</span>) },
      ]} />
      <H3 n={d.vault?.length}>Vault (copies on this manager)</H3>
      <Tbl rows={d.vault} empty="Nothing in the vault." cols={[
        { h: 'Name', c: (r: any) => <>{mono(r.name)}{r.note && <div className="sub">{r.note}</div>}</> },
        { h: 'Copied', u: tz, nw: true, c: (r: any) => val(r.ts ? fmtTime(r.ts) : null) },
        { h: 'Node backup', nw: true, c: (r: any) => <>{val(r.creation_time)}{r.node_backup_id && <div className="sub">BrmBackup={r.node_backup_id}</div>}</> },
        { h: 'Software', c: (r: any) => mono(r.sw_version) },
        { h: 'Size', num: true, nw: true, c: (r: any) => (r.size ? fmtBytes(r.size) : <NA />) },
        { h: 'SHA-256', c: (r: any) => (r.sha256 ? <span className="rpt-mono" title={r.sha256}>{String(r.sha256).slice(0, 16)}…</span> : <NA />) },
        { h: 'By', c: (r: any) => <>{val(r.user)}<div className="sub">{txt(r.source)}{r.pinned ? ' · pinned' : ''}</div></> },
        { h: 'File', c: (r: any) => (r.present ? 'present' : <span className="rpt-err">missing</span>) },
      ]} />
    </>
  )
}

function Changes({ d }: { d: any }) {
  return (
    <>
      <p className="rpt-note">The last {d.entries?.length ?? 0} of {d.total ?? 0} journal entries: everything done through this manager.</p>
      <Tbl rows={d.entries} empty="The journal is empty." dense cols={[
        { h: '#', num: true, c: (r: any) => val(r.id) },
        { h: 'Time', u: tz, nw: true, c: (r: any) => val(fmtTime(r.ts)) },
        { h: 'User', c: (r: any) => val(r.user) },
        { h: 'Kind', c: (r: any) => <>{val(r.kind)}{r.undo_of ? <div className="sub">undo of #{r.undo_of}</div> : null}</> },
        { h: 'Summary', c: (r: any) => <>{val(r.summary)}{r.comment && <div className="sub">{r.comment}</div>}</> },
        { h: 'Result', c: (r: any) => (r.ok ? <span className="rpt-st good">ok</span> : <><span className="rpt-st bad">failed</span>{r.error && <div className="sub">{r.error}</div>}</>) },
      ]} />
    </>
  )
}

// ================================================================== the page
const cssString = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ').replace(/</g, '\\3C ') + '"'
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))

export default function Report() {
  const { status } = useStatus()
  const { user } = useAuth()
  const toast = useToast()
  const [off, setOff] = useState<Set<SecId>>(() => new Set(readJson<{ off: SecId[] }>(OFF_KEY, { off: [] }).off))
  const [opts, setOpts] = useState<Opts>(() => readJson<Opts>(OPT_KEY, { inactive: true }))
  const [filter, setFilter] = useState('')
  const [st, setSt] = useState<Partial<Record<SecId, SecState>>>({})
  const gen = useRef<Partial<Record<SecId, number>>>({})
  const docRef = useRef<HTMLElement>(null)

  // the report's print style applies only while this page is mounted
  useEffect(() => {
    document.documentElement.classList.add('rpt-on')
    return () => document.documentElement.classList.remove('rpt-on')
  }, [])

  const load = useCallback(async (ids: SecId[]) => {
    const queue = [...ids]
    const mine: Partial<Record<SecId, number>> = {}
    for (const s of ids) mine[s] = gen.current[s] = (gen.current[s] || 0) + 1
    setSt((p) => { const n = { ...p }; for (const s of ids) n[s] = { ...(p[s] || {}), state: 'loading', error: undefined }; return n })
    const worker = async () => {
      while (queue.length) {
        const s = queue.shift() as SecId
        const t0 = performance.now()
        try {
          const d = await api.get(`/api/report/${s}`)
          if (gen.current[s] === mine[s]) setSt((p) => ({ ...p, [s]: { state: 'ok', data: d, ms: performance.now() - t0 } }))
        } catch (e) {
          if (gen.current[s] === mine[s]) setSt((p) => ({ ...p, [s]: { ...(p[s] || {}), state: 'error', error: errText(e), ms: performance.now() - t0 } }))
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, ids.length) }, worker))
  }, [])

  const visible = SECTIONS.filter((s) => !off.has(s.id))
  useEffect(() => { load(visible.map((s) => s.id)) }, [])   // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (sid: SecId) => {
    const n = new Set(off)
    if (n.has(sid)) {
      n.delete(sid)
      if (!st[sid] || st[sid]?.state === 'error') load([sid])
    } else n.add(sid)
    setOff(n)
    localStorage.setItem(OFF_KEY, JSON.stringify({ off: Array.from(n) }))
  }
  const setOpt = (o: Partial<Opts>) => { const n = { ...opts, ...o }; setOpts(n); localStorage.setItem(OPT_KEY, JSON.stringify(n)) }

  const cover = st.cover?.data
  const nodeName: string = cover?.name || status?.node?.name || 'node'
  const generated = cover?.generated || null
  const busy = visible.some((s) => st[s.id]?.state === 'loading')
  const failed = visible.filter((s) => st[s.id]?.state === 'error')
  const pageCss = useMemo(() => `@page { size: auto; margin: 15mm 12mm 14mm;
  @top-left { content: ${cssString(`Site report · ${nodeName}`)}; font: 8pt "Fira Sans", Arial, sans-serif; color: #4b5563; }
  @top-right { content: ${cssString(generated ? `Generated ${fmtTime(generated)} (${tz})` : '')}; font: 8pt "Fira Sans", Arial, sans-serif; color: #4b5563; }
  @bottom-left { content: ${cssString(`EasyElementManager · ${nodeName}`)}; font: 8pt "Fira Sans", Arial, sans-serif; color: #4b5563; }
  @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8pt "Fira Sans", Arial, sans-serif; color: #4b5563; }
}`, [nodeName, generated])

  const downloadHtml = () => {
    const el = docRef.current
    if (!el) return
    const clone = el.cloneNode(true) as HTMLElement
    // screen-only parts, and anything that could load something, stay out of the file
    clone.querySelectorAll('.rpt-noprint, script, link, iframe, object, embed, video, audio, button, input').forEach((x) => x.remove())
    clone.querySelectorAll('img').forEach((x) => { if (!(x.getAttribute('src') || '').startsWith('data:')) x.remove() })
    clone.querySelectorAll('*').forEach((x) => {
      for (const at of Array.from(x.attributes)) {
        if (/^on/i.test(at.name) || ((at.name === 'href' || at.name === 'src' || at.name === 'xlink:href') && !at.value.startsWith('#') && !at.value.startsWith('data:'))
          || (at.name === 'style' && /url\(/i.test(at.value))) x.removeAttribute(at.name)
      }
    })
    const title = `Site report ${nodeName}${generated ? ' ' + fmtTime(generated) : ''}`
    const html = `<!DOCTYPE html>
<html lang="en" class="rpt-on rpt-file">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${esc(title)}</title>
<style>
${String(reportCss)}
${pageCss}
</style>
</head>
<body><main class="rpt-file-main">${clone.outerHTML}</main></body>
</html>
`
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    const stamp = generated ? fmtTime(generated).replace(/[-: ]/g, '').replace(/^(\d{8})(\d{4}).*$/, '$1-$2') : 'now'
    link.href = url
    link.download = `site-report_${nodeName.replace(/[^\w.-]+/g, '_')}_${stamp}.html`
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
    toast.push('info', `Saved ${link.download}`)
  }

  const body = (sid: SecId, d: any) => {
    switch (sid) {
      case 'cover': return <Cover d={d} />
      case 'summary': return <Summary d={d} />
      case 'hardware': return <Hardware d={d} />
      case 'software': return <Software d={d} />
      case 'licenses': return <Licenses d={d} opts={opts} filter={filter} />
      case 'radio': return <Radio d={d} />
      case 'transport': return <Transport d={d} />
      case 'alarms': return <Alarms d={d} />
      case 'backups': return <Backups d={d} />
      case 'changes': return <Changes d={d} />
    }
  }

  return (
    <div className="page rpt-page">
      <style>{pageCss}</style>
      <div className="card rpt-controls rpt-noprint">
        <div className="rpt-bar">
          <div style={{ minWidth: 0 }}>
            <h1 style={{ fontSize: 18 }}>Site report</h1>
            <div className="small muted">Read fresh from the node when opened. Print it, save it as PDF, or download one HTML file.</div>
          </div>
          <span className="grow" />
          <button className="btn" onClick={() => load(visible.map((s) => s.id))} disabled={busy}>
            {busy ? <span className="spinner" /> : <I.refresh />} {busy ? 'Reading…' : 'Refresh'}
          </button>
          <button className="btn primary" onClick={() => window.print()} disabled={busy || !visible.length}
            title={busy ? 'Wait until every section is read' : 'Print, or choose "Save as PDF" as the printer'}>
            <PrintIcon /> Print / Save as PDF
          </button>
          <button className="btn" onClick={downloadHtml} disabled={busy || !visible.length}
            title={busy ? 'Wait until every section is read' : 'One self-contained HTML file: opens offline, no scripts'}>
            <I.download /> Download HTML
          </button>
        </div>
        <div className="rpt-secs" role="group" aria-label="Sections in the report">
          {SECTIONS.map((s) => {
            const x = st[s.id]
            const on = !off.has(s.id)
            return (
              <label key={s.id} className={`rpt-chip ${on ? '' : 'off'}`} title={x?.error || undefined}>
                <input type="checkbox" checked={on} onChange={() => toggle(s.id)} /> {s.title}
                {on && x?.state === 'loading' && <span className="rpt-cs"><span className="spinner" style={{ width: 11, height: 11 }} /> reading</span>}
                {on && x?.state === 'ok' && <span className="rpt-cs ok"><I.check /> {((x.ms || 0) / 1000).toFixed(1)} s</span>}
                {on && x?.state === 'error' && <span className="rpt-cs err"><I.alertTri /> failed <button onClick={(e) => { e.preventDefault(); load([s.id]) }}>retry</button></span>}
              </label>
            )
          })}
        </div>
        <div className="rpt-opts">
          <label><input type="checkbox" checked={opts.inactive} onChange={(e) => setOpt({ inactive: e.target.checked })} /> List inactive features (licensed-not-active &amp; not-licensed)</label>
          <label>Filter features <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="key id or description" aria-label="Filter features" /></label>
          {failed.length > 0 && <span className="rpt-err" style={{ color: 'var(--critical-ink)' }}>{failed.length} section{failed.length > 1 ? 's' : ''} could not be read: {failed.map((s) => s.title).join(', ')}</span>}
        </div>
      </div>

      <article className="rpt-doc" ref={docRef} aria-label="Site report">
        <div className="rpt-head">
          <span><b>SITE REPORT</b> · {nodeName}{cover?.host ? ` · ${cover.host}` : ''}</span>
          <span>{generated ? `Generated ${fmtTime(generated)} (${tz})${user ? ` by ${user}` : ''}` : 'Reading…'}</span>
        </div>
        {!visible.length && <p className="rpt-empty">Every section is switched off.</p>}
        {visible.map((s, i) => {
          const x = st[s.id]
          const cls = i === 0 ? 'rpt-first' : s.id === 'summary' && visible[i - 1]?.id === 'cover' ? 'rpt-cont' : ''
          return (
            <section key={s.id} className={`rpt-sec ${cls}`} id={`rpt-${s.id}`} aria-busy={x?.state === 'loading'}>
              {s.id !== 'cover' && (
                <h2>{s.id === 'summary' ? 'Summary at a glance' : s.title}
                  {x?.data?.ts && <span className="rpt-when">read {fmtTime(x.data.ts)}</span>}
                </h2>
              )}
              {x?.data ? body(s.id, x.data) : null}
              {x?.state === 'loading' && !x.data && <div className="rpt-loading rpt-noprint"><span className="spinner" /> Reading {s.title.toLowerCase()} from the node…</div>}
              {x?.state === 'error' && <p className="rpt-err">This section could not be read: {x.error}</p>}
            </section>
          )
        })}
      </article>
    </div>
  )
}

const PrintIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 9V3h10v6" /><rect x="3" y="9" width="18" height="8" rx="2" /><path d="M7 14h10v7H7z" />
  </svg>
)
