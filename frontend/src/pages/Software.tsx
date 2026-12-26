import React, { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Row } from '../api'
import { ActionDialog, MoTable, ProgressView } from '../components/Mo'
import { TransferBrowser, Uploader } from '../components/Transfer'
import { State } from '../components/ui'
import { ValueView } from '../components/Value'
import { I } from '../icons'

const SWM = 'ManagedElement=1,SystemFunctions=1,SwM=1'
const adm = (v: any) => {
  const a = Array.isArray(v) ? v[0] : v
  return a ? <span className="small">{a.productName} <span className="mono muted">{a.productNumber} {a.productRevision}</span>{a.description && <div className="faint">{a.description}</div>}</span> : '—'
}

const NEXT: Record<string, string[]> = {
  INITIALIZED: ['prepare', 'cancel'],
  PREPARE_IN_PROGRESS: ['cancel'],
  PREPARE_COMPLETED: ['verify', 'activate', 'cancel'],
  ACTIVATION_IN_PROGRESS: ['cancel'],
  ACTIVATION_STEP_COMPLETED: ['activate', 'cancel'],
  WAITING_FOR_COMMIT: ['confirm', 'cancel'],
  COMMIT_COMPLETED: [],
  DEACTIVATION_IN_PROGRESS: [],
}

export default function Software() {
  const [act, setAct] = useState<{ dn: string; action: string; preset?: any } | null>(null)
  const [key, setKey] = useState(0)
  const nav = useNavigate()
  const upgrade = (target: string) => nav(`/tasks?task=sw-upgrade&target=${encodeURIComponent(target)}`)
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Software</h1><div className="sub">Installed software versions and upgrade packages. Upgrades follow create → prepare → verify → activate → confirm.</div></div>
        <button className="btn primary" onClick={() => nav('/tasks?task=sw-upgrade')}><I.wand /> Upgrade the node…</button>
      </div>
      <div className="stack">
        <MoTable key={`swv${key}`} cls="SwVersion" title="Software versions" cols={[
          { attr: 'administrativeData', label: 'Product', render: adm }, { attr: 'timeOfInstallation', label: 'Installed' }, { attr: 'timeOfActivation', label: 'Activated' }, { attr: 'timeOfDeactivation', label: 'Deactivated' },
        ]} rowActions={(r) => <button className="btn sm danger" onClick={() => setAct({ dn: SWM, action: 'removeSoftwareVersion', preset: { swVersion: r.dn } })}><I.trash /> Remove</button>} />

        <MoTable key={`up${key}`} cls="UpgradePackage" title="Upgrade packages" cols={[
          { attr: 'state', render: (v) => <State v={v} /> }, { attr: 'administrativeData', label: 'Product', render: adm }, { attr: 'created' }, { attr: 'activationStep', label: 'Step' },
          { attr: 'reportProgress', label: 'Progress', render: (v) => v ? <span className="small">{v.actionName}: {v.state} {v.result && `(${v.result})`} {v.progressPercentage ? `${v.progressPercentage}%` : ''}</span> : '—' },
          { attr: 'uri', label: 'Source', render: (v) => <span className="mono small faint">{v}</span> },
        ]} rowActions={(r: Row) => (
          <span className="row nowrap" style={{ justifyContent: 'flex-end' }}>
            {r.attributes.state && r.attributes.state !== 'COMMIT_COMPLETED' && (
              <button className="btn sm primary" title="Continue this upgrade with the guided task" onClick={() => upgrade(r.dn)}><I.wand /> Continue…</button>
            )}
            {(NEXT[r.attributes.state] || ['prepare', 'verify', 'activate', 'confirm', 'cancel']).map((a) => (
              <button key={a} className={`btn sm ${a === 'activate' || a === 'confirm' ? 'primary' : ''}`} onClick={() => setAct({ dn: r.dn, action: a })}>{a}</button>
            ))}
            <button className="btn sm danger" title="Remove upgrade package" onClick={() => setAct({ dn: SWM, action: 'removeUpgradePackage', preset: { upgradePackage: r.dn } })}><I.trash /></button>
          </span>
        )} toolbar={() => <button className="btn sm" onClick={() => setAct({ dn: SWM, action: 'createUpgradePackage' })}><I.plus /> Create from URI…</button>} />

        <TransferBrowser sub="upgrade" title="Upgrade packages on this manager's file server" pickLabel="Upgrade…"
          onPick={(p) => upgrade(p)}
          extra={<Uploader sub="upgrade" extract accept=".zip" label="Upload UP (.zip)" onDone={() => setKey(key + 1)} />} />
        <div className="callout"><I.info /><div className="small">Upload an upgrade package zip: it is unpacked on this manager's <Link to="/fileserver">file server</Link>, where the node downloads it over SFTP.
          Click <b>Upgrade…</b> on the package folder for the guided upgrade (prepare, verify, activate, confirm; a backup is taken before the activation).
          Activation restarts the node. The buttons on each package run single steps; <b>Create from URI…</b> creates a package from any other server.</div></div>
      </div>
      {act && <ActionDialog dn={act.dn} action={act.action} presetParams={act.preset} onClose={() => setAct(null)} onDone={() => setKey(key + 1)} />}
    </div>
  )
}
