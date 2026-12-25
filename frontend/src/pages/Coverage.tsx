import React, { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, AttrDef, q, TypeDef } from '../api'
import { Card, Empty, ErrorBox, fmtNum, fmtTime, ago, SearchBox, Spinner, Tiles as TileRow, useAsync } from '../components/ui'
import { typeLabel } from '../components/Value'
import { I } from '../icons'
import { AttrDocCard, DocHover, DocText, StatusChips } from '../components/Doc'
import { errText, shortDn, useToast } from '../store'
import '../styles/coverage.css'

// =================================================================== types
type ClassRow = {
  q: string; name: string; mim: string; instances: number; first: string | null; creatable: boolean; deletable: boolean
  systemCreated: boolean; deprecated: boolean; attrs: number; writable: number; restricted: number; readOnly: number
  mandatory: number; actions: number; actionNames: string[]; children: number; parents: string[]; desc: string
}
type MimRow = { name: string; version: string; namespace: string; classes: number; instantiated: number; instances: number; creatable: number; actions: number; attrs: number }
type Summary = {
  model: {
    version: string; mims: number; classes: number; systemCreated: number; creatableClasses: number; creatableRelations: number
    deletableClasses: number; containment: number; attrs: number; writable: number; restricted: number; readOnly: number; key: number
    mandatory: number; actions: number; actionParams: number; attrKinds: Record<string, number>; enums: number; structs: number
  }
  node: { mos: number; classesInstantiated: number; unknownClasses: Record<string, number>; unknownAttrs: Record<string, number>; creatableInstantiated: number; indexTs: number | null }
  mims: MimRow[]
  classes: ClassRow[]
  audit: null | { ts: number; mos: number; configValues: number; roundtripOk: number; mismatchValues: number; pathsChecked: number; pathsFailed: number }
}
type AuditState = { status: 'never' | 'running' | 'done' | 'error'; phase?: string; done?: number; total?: number; started?: number; error?: string; source?: string; result?: any }

const cfgLink = (dn: string) => `/config?dn=${encodeURIComponent(dn)}`
const docLink = (q: string) => `/coverage?cls=${encodeURIComponent(q)}`

export default function Coverage() {
  const [sp] = useSearchParams()
  const cls = sp.get('cls')
  return cls ? <ClassDoc q={cls} /> : <Overview />
}

// =================================================================== overview
function Overview() {
  const { data, error, loading, reload } = useAsync<Summary>(() => api.get('/api/coverage/summary'), [])
  return (
    <div className="page cov">
      <div className="page-head">
        <div className="grow">
          <h1>Model coverage</h1>
          <div className="sub">What this manager can read, create, change, delete and run on this node, counted from the node's own model (MOM) and proven against its running configuration</div>
        </div>
        <button className="btn" onClick={reload}>{loading ? <span className="spinner" /> : <I.refresh />} Refresh</button>
      </div>
      {error && <ErrorBox error={error} onRetry={reload} />}
      {!data && loading && <Spinner label="Counting the model…" />}
      {data && (
        <div className="stack">
          <Tiles s={data} />
          <AuditCard onDone={reload} />
          <div className="grid cols-2 cov-two">
            <Parity />
            <Gaps s={data} />
          </div>
          <ClassTable s={data} />
        </div>
      )}
    </div>
  )
}

function Tiles({ s }: { s: Summary }) {
  const m = s.model
  const n = s.node
  const unknownC = Object.values(n.unknownClasses).reduce((a, b) => a + b, 0)
  const unknownA = Object.values(n.unknownAttrs).reduce((a, b) => a + b, 0)
  const parts = [
    { label: 'writable', v: m.writable, c: 'var(--s1)' },
    { label: 'create-only', v: m.restricted, c: 'var(--s2)' },
    { label: 'key (naming)', v: m.key, c: 'var(--s3)' },
    { label: 'read-only', v: m.readOnly, c: 'var(--s4)' },
  ]
  return (
    <>
      <TileRow min={150}>
        <div className="tile"><span className="label">Classes in the model</span><span className="value">{fmtNum(m.classes)}</span><span className="foot">{m.mims} MIMs ({s.mims.length} with classes) · {fmtNum(m.containment)} containment relations</span></div>
        <div className="tile"><span className="label">Instantiated on this node</span><span className="value">{fmtNum(n.classesInstantiated)}<small>classes</small></span><span className="foot">{fmtNum(n.mos)} MOs indexed{n.indexTs ? ` · ${ago(n.indexTs)}` : ''}</span></div>
        <div className="tile"><span className="label">Creatable classes</span><span className="value">{fmtNum(m.creatableClasses)}</span><span className="foot">{m.creatableRelations} parent→child relations · {m.systemCreated} system-created</span></div>
        <div className="tile"><span className="label">Attributes</span><span className="value">{fmtNum(m.attrs)}</span><span className="foot">{fmtNum(m.writable)} writable · {m.restricted} create-only · {fmtNum(m.readOnly)} read-only</span></div>
        <div className="tile"><span className="label">Actions</span><span className="value">{m.actions}</span><span className="foot">{m.actionParams} parameters, all runnable from the Actions tab</span></div>
        <div className="tile"><span className="label">Decoded from the node</span><span className="value">{unknownC + unknownA === 0 ? '100%' : `${unknownC + unknownA}`}<small>{unknownC + unknownA === 0 ? 'known' : 'unknown'}</small></span><span className="foot">{unknownC} unknown classes · {unknownA} unknown attributes</span></div>
      </TileRow>
      <Card title="Attributes by access" meta={`${fmtNum(m.attrs)} attributes in ${fmtNum(m.classes)} classes`}>
        <div className="cov-bar" role="img" aria-label={parts.map((p) => `${p.label} ${p.v}`).join(', ')}>
          {parts.map((p) => <span key={p.label} style={{ width: `${(100 * p.v) / m.attrs}%`, background: p.c }} title={`${p.label}: ${fmtNum(p.v)}`} />)}
        </div>
        <div className="legend" style={{ marginTop: 8 }}>
          {parts.map((p) => <span key={p.label}><i style={{ background: p.c }} />{p.label} <b className="mono">{fmtNum(p.v)}</b></span>)}
        </div>
        <div className="small muted" style={{ marginTop: 6 }}>
          Writable attributes are edited in Configuration or Bulk edit; create-only (restricted) and mandatory ones are offered in Create child; keys name the MO; read-only attributes are shown everywhere and in the state tables.
        </div>
      </Card>
    </>
  )
}

// =================================================================== audit
const CHECKS: Record<string, [string, string]> = {
  create: ['Create', 'every creatable class under a real (or synthetic) parent, with every mandatory and create-only attribute'],
  create_all_attrs: ['Create, all attributes', 'the same create carrying every writable attribute of the class'],
  create_with_unset_values: ['Create with empty values', 'unset values and empty lists inside a create are left out, never sent as deletes'],
  create_chain_parent_first: ['Create parent + child', 'one transaction, parent staged first: the child is nested inside the created parent'],
  create_chain_child_first: ['Create child + parent', 'one transaction, child staged first: still one parent element, no duplicate'],
  delete: ['Delete', 'every deletable class'],
  set_value: ['Set a value', 'every writable attribute of every class'],
  set_unset: ['Unset', 'every writable attribute set to no value (operation="delete")'],
  set_clear_list: ['Clear a list', 'every sequence attribute emptied'],
  set_sparse_struct: ['Partial struct', 'struct values with only some members given: the others are omitted'],
  merged_changeset: ['Merged changeset', 'sets on many MOs in one edit-config share their path elements'],
  action_params: ['Action parameters', 'every parameter of every action encodes for its type'],
}

function AuditCard({ onDone }: { onDone: () => void }) {
  const toast = useToast()
  const [st, setSt] = useState<AuditState | null>(null)
  const [source, setSource] = useState<'config' | 'full'>('full')
  const [err, setErr] = useState<string | null>(null)
  const poll = async () => {
    try {
      const r = await api.get<AuditState>('/api/coverage/audit')
      setSt(r)
      return r
    } catch (e) {
      setErr(errText(e))
      return null
    }
  }
  useEffect(() => { poll() }, [])
  useEffect(() => {
    if (st?.status !== 'running') return
    const t = setInterval(async () => {
      const r = await poll()
      if (r && r.status !== 'running') {
        if (r.status === 'done') { toast.push('ok', 'Coverage audit finished'); onDone() }
        else toast.push('error', `Coverage audit failed: ${r.error}`)
      }
    }, 1500)
    return () => clearInterval(t)
  }, [st?.status])
  const run = async () => {
    setErr(null)
    try { setSt(await api.post(`/api/coverage/audit?${q({ source })}`)) } catch (e) { setErr(errText(e)) }
  }
  const res = st?.result
  const running = st?.status === 'running'
  const pct = running && st?.total ? Math.round((100 * (st.done || 0)) / st.total) : 0
  return (
    <Card title="Round-trip and encoder audit" meta={res ? `last run ${fmtTime(res.ts)} · ${res.seconds}s` : 'never run on this node'}
      actions={<div className="row">
        <select className="input-sm" value={source} onChange={(e) => setSource(e.target.value as any)} disabled={running} aria-label="Configuration source" style={{ width: 'auto', maxWidth: '100%' }}>
          <option value="full">every MO (full get, ~1 min)</option>
          <option value="config">running config only (get-config, faster)</option>
        </select>
        <button className="btn primary sm" onClick={run} disabled={running}>{running ? <span className="spinner" /> : <I.play />} Run round-trip audit</button>
      </div>}>
      <div className="stack">
        <div className="small muted">
          Reads the configuration from the node (read-only), decodes every MO and re-encodes every configurable value exactly as a commit would, then compares the XML with what the node sent, namespaces included.
          It also builds an edit-config for every create, set, unset and delete the model allows, and every action, and validates each one structurally and by decoding it back. Nothing is written to the node.
        </div>
        {err && <ErrorBox error={err} />}
        {running && (
          <div className="stack" style={{ gap: 6 }}>
            <div className="row small"><span className="spinner" /><b>{st?.phase}</b>{st?.total ? <span className="muted mono">{fmtNum(st.done)} / {fmtNum(st.total)}</span> : null}</div>
            <div className="progress"><div style={{ width: `${st?.total ? pct : 4}%` }} /></div>
          </div>
        )}
        {st?.status === 'error' && <ErrorBox error={`Audit failed: ${st.error}`} />}
        {res && <AuditResult r={res} />}
      </div>
    </Card>
  )
}

function Verdict({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return <span className={`st ${ok ? 'good' : 'critical'}`}>{ok ? <I.checkCircle /> : <I.alertOct />}{children}</span>
}

function AuditResult({ r }: { r: any }) {
  const [open, setOpen] = useState<string | null>(null)
  const rt = r.roundtrip || {}
  const p = r.paths || {}
  const rtOk = rt.mismatchValues === 0 && rt.namespaceMismatches === 0 && !Object.keys(rt.unknownAttrs || {}).length && !Object.keys(rt.unknownClasses || {}).length
  const pOk = p.failed === 0
  return (
    <div className="stack">
      <div className="cov-verdicts">
        <div className="cov-verdict">
          <Verdict ok={rtOk}>{rtOk ? 'Round trip identical' : 'Round-trip differences'}</Verdict>
          <div className="cov-big mono">{fmtNum(rt.roundtripOk)} / {fmtNum(rt.configValues)}</div>
          <div className="small muted">configurable values in {fmtNum(rt.mos)} MOs ({fmtNum(rt.values)} values read, {r.source === 'full' ? 'full get' : 'get-config'}) re-encode to the node's own XML · {rt.classesSeen} classes · {rt.namespaceMismatches} namespace mismatches · {Object.keys(rt.unknownAttrs || {}).length} unknown attributes</div>
        </div>
        <div className="cov-verdict">
          <Verdict ok={pOk}>{pOk ? 'Every edit path valid' : `${p.failed} invalid edit paths`}</Verdict>
          <div className="cov-big mono">{fmtNum((p.checked || 0) - (p.failed || 0))} / {fmtNum(p.checked)}</div>
          <div className="small muted">edit-configs built and validated: {p.creatableClasses} creatable classes ({p.creatableRelations} relations), {fmtNum(p.writableAttrs)} writable attributes, {p.deletableRelations} deletes, {p.actions} actions</div>
        </div>
      </div>
      {Object.keys(rt.mismatches || {}).length > 0 && (
        <table className="t compact">
          <thead><tr><th>Attribute</th><th>MO</th><th>Node XML</th><th>Re-encoded</th></tr></thead>
          <tbody>{Object.entries(rt.mismatches).flatMap(([k, v]: any) => v.map((x: any, i: number) => (
            <tr key={k + i}><td className="mono">{k}</td><td className="mono small">{shortDn(x.dn)}</td><td className="mono small">{x.node || x.error}</td><td className="mono small">{x.app}</td></tr>
          )))}</tbody>
        </table>
      )}
      <table className="t compact cov-checks">
        <thead><tr><th>Check</th><th>What is proven</th><th className="num">Checked</th><th className="num">Valid</th><th className="num">Failed</th></tr></thead>
        <tbody>
          {Object.entries(p.results || {}).map(([k, v]: any) => (
            <React.Fragment key={k}>
              <tr className={v.failed ? 'clickable' : ''} onClick={() => v.failed && setOpen(open === k ? null : k)}>
                <td className="nowrap">{(CHECKS[k] || [k])[0]}</td>
                <td className="small muted">{(CHECKS[k] || [k, ''])[1]}{v.changes ? ` (${v.changes} MOs)` : ''}</td>
                <td className="num mono">{fmtNum(v.checked)}</td>
                <td className="num mono">{fmtNum(v.ok)}</td>
                <td className="num"><Verdict ok={!v.failed}>{v.failed}</Verdict></td>
              </tr>
              {open === k && (p.failures?.[k] || []).map((f: any, i: number) => (
                <tr key={i}><td colSpan={5} className="mono small"><b>{shortDn(f.dn)}</b>: {f.errors.join(' · ')}</td></tr>
              ))}
            </React.Fragment>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// =================================================================== parity
const C = (dn: string) => cfgLink(dn)
const PARITY: { tool: string; cmd: string; here: string; links: [string, string][] }[] = [
  { tool: 'moshell', cmd: 'get / lget / hget / pr', here: 'Configuration browser (tree, DN / attribute / value search) and the class tables on Radio, Equipment and Transport', links: [['/config', 'Configuration'], ['/radio', 'Radio']] },
  { tool: 'moshell', cmd: 'set / lset', here: 'Edit any writable attribute in Configuration; set one attribute on many MOs with Bulk edit. Changes are staged and committed as one transaction', links: [['/config', 'Configuration'], ['/bulk', 'Bulk edit']] },
  { tool: 'moshell', cmd: 'cr / del / rdel', here: 'Create child (every creatable class, mandatory and create-only attributes, nested parents in one transaction) and Delete (removes the subtree)', links: [['/config', 'Configuration'], ['/bulk', 'Bulk delete']] },
  { tool: 'moshell', cmd: 'acc', here: 'Actions tab of any MO (all 176 actions, typed parameters, progress); Bulk edit runs one action on many MOs', links: [['/config', 'Actions'], ['/bulk', 'Bulk action']] },
  { tool: 'moshell', cmd: 'st / lst', here: 'State columns of Radio & cells, Equipment & sync and Transport; state dots in the tree', links: [['/radio', 'Radio'], ['/equipment', 'Equipment'], ['/transport', 'Transport']] },
  { tool: 'moshell', cmd: 'alt / lga', here: 'Active alarms, alarm history (AlarmLog) and live alarm notifications', links: [['/alarms', 'Alarms']] },
  { tool: 'moshell', cmd: 'lg* / te log', here: 'Node logs exported over SFTP, diagnostic COLI commands, ESI support bundle', links: [['/logs', 'Logs']] },
  { tool: 'moshell', cmd: 'pmr / pmx', here: 'PM counters from the 15-minute ROP files: KPIs, counter explorer, latest ROP', links: [['/stats', 'Statistics']] },
  { tool: 'moshell', cmd: 'cvls / cvmk / cvrs', here: 'Backups: list, create, restore, export and import', links: [['/backups', 'Backups']] },
  { tool: 'moshell', cmd: 'inv / hwlog', here: 'Hardware units and products in Equipment; hardware and node logs in Logs', links: [['/equipment', 'Equipment'], ['/logs', 'Logs']] },
  { tool: 'moshell', cmd: 'diff', here: 'Configuration snapshots (full MO dumps) and their diffs, change journal with undo', links: [['/history', 'History']] },
  { tool: 'moshell', cmd: 'run <script>', here: 'moshell batch (paste a command file) or the interactive moshell terminal', links: [['/terminals', 'Terminals']] },
  { tool: 'Element Manager', cmd: 'Software management', here: 'Upgrade packages: create, prepare, verify, activate, confirm', links: [['/software', 'Software']] },
  { tool: 'Element Manager', cmd: 'License management', here: 'License manager, feature states, capacities, key file install', links: [['/licenses', 'Licenses']] },
  { tool: 'Element Manager', cmd: 'User management, LDAP, certificates', here: 'UserManagement, LocalAuthorizationMethod (roles, rules), Ldap and CertM in Configuration; their actions (e.g. certificate install, key file install) take a file from this manager', links: [[C('ManagedElement=1,SystemFunctions=1,SecM=1,UserManagement=1'), 'UserManagement'], [C('ManagedElement=1,SystemFunctions=1,SecM=1,UserManagement=1,LocalAuthorizationMethod=1'), 'Local authorization'], [C('ManagedElement=1,SystemFunctions=1,SecM=1,UserManagement=1,LdapAuthenticationMethod=1,Ldap=1'), 'Ldap'], [C('ManagedElement=1,SystemFunctions=1,SecM=1,CertM=1'), 'CertM']] },
  { tool: 'Element Manager', cmd: 'MO browser / properties', here: 'Configuration browser with model documentation (Model tab, class pages here)', links: [['/config', 'Configuration']] },
  { tool: 'Anything else', cmd: 'shell, COLI, ECLI, raw NETCONF', here: 'Embedded moshell, ECLI, COLI and NETCONF terminals, plus a raw NETCONF RPC console', links: [['/terminals', 'Terminals'], ['/files', 'Files']] },
]

function Parity() {
  return (
    <Card title="How to do it here" meta="moshell and Element Manager tasks" flush>
      <div className="table-wrap">
        <table className="t compact cov-parity">
          <thead><tr><th>Task</th><th>In this manager</th></tr></thead>
          <tbody>
            {PARITY.map((p, i) => (
              <tr key={i}>
                <td className="nowrap"><div className="faint small">{p.tool}</div><span className="mono">{p.cmd}</span></td>
                <td>
                  <div className="small">{p.here}</div>
                  <div className="row" style={{ gap: 10, marginTop: 2 }}>{p.links.map(([to, l]) => <Link key={to + l} to={to} className="small">{l} →</Link>)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  )
}

function Gaps({ s }: { s: Summary }) {
  return (
    <Card title="Limits, stated plainly">
      <ul className="cov-gaps small">
        <li><b>Element Manager wizards</b> (guided integration, site installation and other multi-step GUI flows) are not reproduced as wizards. Every MO, attribute and action they set is reachable here, one step at a time.</li>
        <li><b>moshell report commands</b> that compute printouts (for example the predefined KPI formulas of <span className="mono">pmr</span>, the <span className="mono">lst</span> dependency graph, or cell-status summaries) are not one-to-one. Raw counters, states and alarms are all here, and the moshell terminal runs the originals.</li>
        <li><b>Commands outside the model</b> (COLI board commands, file-system operations, trace and debug) go through the COLI/ECLI/moshell terminals and the Files page, not through forms.</li>
        <li><b>The node has the last word.</b> The audit proves the XML for every create, set, unset, delete and action matches the model and the node's own encoding. It cannot prove that the node accepts a given value: dependencies between attributes, licences and operational state are checked by the node at commit (with rollback-on-error).</li>
        <li><b>Model rules apply here too.</b> {s.model.systemCreated} system-created classes cannot be created or deleted by anyone, and {s.model.restricted} create-only attributes can only be given when the MO is created (delete and re-create to change them), exactly as in moshell and Element Manager.</li>
        <li><b>Not yet exercised on this node:</b> classes with no instance here (for example the NR classes) are covered by the model and the offline checks, but have not been committed to this node.</li>
      </ul>
    </Card>
  )
}

// =================================================================== class table
function ClassTable({ s }: { s: Summary }) {
  const [find, setFind] = useState('')
  const [mim, setMim] = useState('')
  const [inst, setInst] = useState(false)
  const [creat, setCreat] = useState(false)
  const [acts, setActs] = useState(false)
  const rows = useMemo(() => {
    const t = find.trim().toLowerCase()
    return s.classes.filter((r) =>
      (!mim || r.mim === mim) && (!inst || r.instances > 0) && (!creat || r.creatable) && (!acts || r.actions > 0) &&
      (!t || r.name.toLowerCase().includes(t) || r.mim.toLowerCase().includes(t) || r.q.toLowerCase().includes(t) ||
        r.desc.toLowerCase().includes(t) || r.actionNames.some((a) => a.toLowerCase().includes(t))))
  }, [s, find, mim, inst, creat, acts])
  const mims = useMemo(() => Object.fromEntries(s.mims.map((m) => [m.name, m])), [s])
  const shownMims = new Set(rows.map((r) => r.mim)).size
  let lastMim = ''
  return (
    <Card title="Classes by MIM" meta={`${rows.length} of ${s.classes.length} classes · ${shownMims} MIMs`} flush>
      <div className="row cov-filters">
        <div style={{ width: 280 }}><SearchBox value={find} onChange={setFind} placeholder="Search class, MIM, description, action" /></div>
        <select value={mim} onChange={(e) => setMim(e.target.value)} aria-label="MIM" style={{ width: 'auto' }}>
          <option value="">All MIMs ({s.mims.length})</option>
          {s.mims.map((m) => <option key={m.name} value={m.name}>{m.name} ({m.classes})</option>)}
        </select>
        <label className="row nowrap small"><input type="checkbox" checked={inst} onChange={(e) => setInst(e.target.checked)} /> instantiated only</label>
        <label className="row nowrap small"><input type="checkbox" checked={creat} onChange={(e) => setCreat(e.target.checked)} /> creatable only</label>
        <label className="row nowrap small"><input type="checkbox" checked={acts} onChange={(e) => setActs(e.target.checked)} /> has actions</label>
      </div>
      {!rows.length ? <Empty>No class matches</Empty> : (
        <div className="table-wrap cov-classes">
          <table className="t compact">
            <thead>
              <tr>
                <th>Class</th>
                <th className="num">Instances</th>
                <th>Create / delete</th>
                <th className="num" title="writable / create-only / read-only (+ key)">Attributes w / c / ro</th>
                <th className="num">Mandatory</th>
                <th>Actions</th>
                <th className="right">Open</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const head = r.mim !== lastMim
                lastMim = r.mim
                const m = mims[r.mim]
                return (
                  <React.Fragment key={r.q}>
                    {head && (
                      <tr className="cov-mim">
                        <td colSpan={7}>
                          <span className="mono">{r.mim}</span> <span className="faint">v{m?.version}</span>
                          <span className="muted small"> · {m?.classes} classes · {m?.instantiated} instantiated · {fmtNum(m?.instances)} MOs · {m?.creatable} creatable · {m?.actions} actions</span>
                        </td>
                      </tr>
                    )}
                    <tr>
                      <td>
                        <Link to={docLink(r.q)} className="mono" title={r.desc}>{r.name}</Link>
                        {r.systemCreated && <span className="badge cov-badge" title="Created by the node; cannot be created or deleted">system</span>}
                        {r.deprecated && <span className="badge cov-badge">deprecated</span>}
                      </td>
                      <td className="num mono">{r.instances || <span className="faint">0</span>}</td>
                      <td className="small">{r.creatable ? 'create' : <span className="faint">—</span>}{r.deletable ? ' · delete' : ''}</td>
                      <td className="num mono small">{r.writable} / {r.restricted} / {r.readOnly}</td>
                      <td className="num mono small">{r.mandatory || <span className="faint">0</span>}</td>
                      <td className="small mono cov-actions" title={r.actionNames.join(', ')}>{r.actions ? r.actionNames.join(', ') : <span className="faint">—</span>}</td>
                      <td className="right nowrap">
                        {r.first ? <Link className="btn sm" to={cfgLink(r.first)}>Configure</Link> : <Link className="btn sm ghost" to={docLink(r.q)}>Docs</Link>}
                      </td>
                    </tr>
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

// =================================================================== class documentation
type ClassDocData = {
  id: string; name: string; mim: string; description: string; systemCreated?: boolean; deprecated?: boolean; key: string
  attributes: AttrDef[]; actions: { name: string; description: string; params: { name: string; type: TypeDef; optional?: boolean; description?: string }[]; disturbances?: string }[]
  children: { class: string; name: string; min: number; max: number | null; canCreate: boolean; canDelete: boolean }[]
  parents: string[]; instances: string[]; instanceCount: number
  paths: { classes: string[]; names: string[]; anchor: string; missing: { q: string; name: string; canCreate: boolean }[]; creatable: boolean }[]
}

function ClassDoc({ q: cq }: { q: string }) {
  const { data, error, loading } = useAsync<ClassDocData>(() => api.get(`/api/coverage/class?${q({ q: cq })}`), [cq])
  const [more, setMore] = useState(false)
  const [find, setFind] = useState('')
  if (error) return <div className="page"><Back /><ErrorBox error={error} /></div>
  if (!data) return <div className="page"><Back />{loading && <Spinner label="Loading class…" />}</div>
  const c = data
  const desc = c.description || ''
  const attrs = c.attributes.filter((a) => !find || a.name.toLowerCase().includes(find.toLowerCase()))
  return (
    <div className="page cov">
      <Back />
      <div className="page-head">
        <div className="grow">
          <h1 className="row">{c.name} <span className="badge">{c.mim}</span>{c.systemCreated && <span className="badge">system created</span>}{c.deprecated && <span className="badge">deprecated</span>}</h1>
          <div className="sub mono">{c.id} · key {c.key}</div>
        </div>
        {c.instances[0] && <Link className="btn primary" to={cfgLink(c.instances[0])}><I.tree /> Open {c.instanceCount > 1 ? 'first instance' : 'instance'}</Link>}
      </div>
      <div className="stack">
        {desc && (
          <div className="small cov-desc">
            {more || desc.length < 600 ? desc : desc.slice(0, 600) + '…'} {desc.length >= 600 && <a onClick={() => setMore(!more)}>{more ? 'less' : 'more'}</a>}
          </div>
        )}
        <div className="grid cols-2 cov-two">
          <Card title="Where it lives" meta={`${c.paths.length} containment path${c.paths.length === 1 ? '' : 's'}`} flush>
            <table className="t compact">
              <thead><tr><th>Path from ManagedElement</th><th className="right">Create</th></tr></thead>
              <tbody>
                {c.paths.map((p, i) => {
                  const chain = p.missing.map((m) => m.name).join(',')
                  return (
                    <tr key={i}>
                      <td className="mono small cov-path">
                        {p.names.join(' › ')}
                        <div className="faint">nearest existing parent: <Link to={cfgLink(p.anchor)}>{shortDn(p.anchor) || p.anchor}</Link>{p.missing.length > 1 && <> · creates {p.missing.map((m) => m.name).join(' › ')}</>}</div>
                      </td>
                      <td className="right nowrap">
                        {p.creatable
                          ? <Link className="btn sm" to={`/config?${q({ dn: p.anchor, create: chain })}`} title={`Opens Create child under ${p.anchor}${p.missing.length > 1 ? `, then ${p.missing.slice(1).map((m) => m.name).join(', ')} under it, in one changeset` : ''}`}><I.plus /> Create here…</Link>
                          : <span className="small faint">{c.systemCreated ? 'system created' : 'not creatable on this path'}</span>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </Card>
          <Card title="Instances on this node" meta={`${c.instanceCount}`} flush>
            {!c.instances.length ? <Empty>No instance of {c.name} on this node</Empty> : (
              <div className="cov-inst">
                {c.instances.map((d) => <Link key={d} to={cfgLink(d)} className="mono small">{shortDn(d) || d}</Link>)}
                {c.instanceCount > c.instances.length && <span className="small muted">… and {c.instanceCount - c.instances.length} more</span>}
              </div>
            )}
          </Card>
        </div>
        <Card title="Attributes" meta={`${c.attributes.length}`} flush actions={<div style={{ width: 240 }}><SearchBox value={find} onChange={setFind} placeholder="Filter attributes" /></div>}>
          <div className="table-wrap">
            <table className="t compact cov-attrs">
              <colgroup><col style={{ width: '24%' }} /><col style={{ width: 120 }} /><col style={{ width: '20%' }} /><col /></colgroup>
              <thead><tr><th>Attribute</th><th>Access</th><th>Type</th><th>Description</th></tr></thead>
              <tbody>
                {attrs.map((a) => (
                  <tr key={a.name}>
                    <td className="mono"><DocHover doc={() => <AttrDocCard a={a} compact />}>{a.name}</DocHover> <StatusChips x={a} /></td>
                    <td className="small">{access(a)}</td>
                    <td className="mono small"><span className="cov-type" title={typeLabel(a.type)}>{typeLabel(a.type)}{a.type.unit ? ` (${a.type.unit})` : ''}</span>{a.type.default !== undefined && <div className="faint">default {String(a.type.default)}</div>}</td>
                    <td className="small muted"><DocText text={a.description} clamp={200} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <div className="grid cols-2 cov-two">
          <Card title="Actions" meta={`${c.actions.length}`} flush>
            {!c.actions.length ? <Empty>No actions</Empty> : (
              <table className="t compact">
                <thead><tr><th>Action</th><th>Parameters</th></tr></thead>
                <tbody>{c.actions.map((a) => (
                  <tr key={a.name}>
                    <td><span className="mono">{a.name}</span><div className="small muted"><DocText text={a.description} clamp={200} /></div></td>
                    <td className="mono small">{a.params.map((p) => `${p.name}${p.optional ? '?' : ''}: ${typeLabel(p.type)}`).join(', ') || '—'}</td>
                  </tr>
                ))}</tbody>
              </table>
            )}
          </Card>
          <Card title="Contained classes" meta={`${c.children.length}`} flush>
            {!c.children.length ? <Empty>No child classes</Empty> : (
              <table className="t compact">
                <thead><tr><th>Class</th><th className="num">Min</th><th className="num">Max</th><th>Create</th><th>Delete</th></tr></thead>
                <tbody>{c.children.map((k) => (
                  <tr key={k.class}><td><Link className="mono" to={docLink(k.class)}>{k.name}</Link></td><td className="num">{k.min}</td><td className="num">{k.max ?? '∞'}</td><td>{k.canCreate ? 'yes' : 'no'}</td><td>{k.canDelete ? 'yes' : 'no'}</td></tr>
                ))}</tbody>
              </table>
            )}
            {c.parents.length > 0 && <div className="card-body small">Parents: {c.parents.map((p, i) => <React.Fragment key={p}>{i > 0 && ', '}<Link className="mono" to={docLink(p)}>{p}</Link></React.Fragment>)}</div>}
          </Card>
        </div>
      </div>
    </div>
  )
}

function access(a: AttrDef): string {
  const f: string[] = []
  if (a.key) f.push('key')
  else if (a.readOnly) f.push('read-only')
  else if (a.restricted) f.push('create-only')
  else f.push('writable')
  if (a.mandatory) f.push('mandatory')
  if (a.deprecated || a.obsolete) f.push('deprecated')
  return f.join(', ')
}

function Back() {
  return <div style={{ marginBottom: 10 }}><Link to="/coverage" className="small">← All classes</Link></div>
}
