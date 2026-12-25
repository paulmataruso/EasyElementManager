import React, { useState } from 'react'
import { api } from '../api'
import { ActionDialog, MoTable } from '../components/Mo'
import { nodeUri, TransferBrowser, Uploader } from '../components/Transfer'
import { useQuickCommit } from '../components/Quick'
import { Card, KV, SearchBox, State, useAsync } from '../components/ui'
import { I } from '../icons'

const LM = 'ManagedElement=1,SystemFunctions=1,Lm=1'

export default function Licenses() {
  const [act, setAct] = useState<{ dn: string; action: string; preset?: any } | null>(null)
  const [key, setKey] = useState(0)
  const [filter, setFilter] = useState('')
  const [onlyOn, setOnlyOn] = useState(false)
  const commit = useQuickCommit()
  const lm = useAsync(() => api.get(`/api/mo?dn=${LM}`), [key])
  const a = lm.data?.attributes || {}
  const f = filter.toLowerCase()
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Licenses</h1><div className="sub">License manager, feature states, capacities and key files</div></div>
        <div className="grow" />
        <button className="btn" onClick={() => setAct({ dn: LM, action: 'refreshLicenseInventory' })}><I.refresh /> Refresh inventory</button>
      </div>
      <div className="stack">
        <Card title="License manager">
          <KV items={[['State', <State v={a.lmState} />], ['Fingerprint', <span className="mono">{a.fingerprint}</span>], ['Last inventory change', a.lastInventoryChange], ['Last refresh', a.lastLicenseInventoryRefresh], ['License server', a.referenceToLicenseServer]]} />
        </Card>
        <div className="row">
          <div style={{ width: 320 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter features by id or description" /></div>
          <label className="row small muted"><input type="checkbox" checked={onlyOn} onChange={(e) => setOnlyOn(e.target.checked)} /> Activated only</label>
        </div>
        <MoTable key={`fs${key}`} cls="FeatureState" title="Features" idLabel="Feature"
          filter={(r) => (!onlyOn || r.attributes.featureState === 'ACTIVATED') && (!f || r.dn.toLowerCase().includes(f) || String(r.attributes.description || '').toLowerCase().includes(f) || String(r.attributes.keyId || '').toLowerCase().includes(f))}
          cols={[{ attr: 'description' }, { attr: 'keyId', label: 'Key id' }, { attr: 'featureState', label: 'Feature' }, { attr: 'licenseState', label: 'License' }, { attr: 'serviceState', label: 'Service' }]}
          rowActions={(r, reload) => (
            <button className="btn sm" onClick={async () => {
              const to = r.attributes.featureState === 'ACTIVATED' ? 'DEACTIVATED' : 'ACTIVATED'
              if (await commit([{ op: 'set', dn: r.dn, attrs: { featureState: to } }], `${to === 'ACTIVATED' ? 'Activate' : 'Deactivate'} ${r.dn.split('=').pop()}`, <div>{r.attributes.description}</div>, to === 'DEACTIVATED')) setTimeout(reload, 800)
            }}>{r.attributes.featureState === 'ACTIVATED' ? 'Deactivate' : 'Activate'}</button>
          )} />
        <MoTable key={`cs${key}`} cls="CapacityState" title="Capacities" idLabel="Capacity"
          filter={(r) => !f || r.dn.toLowerCase().includes(f) || String(r.attributes.description || '').toLowerCase().includes(f)}
          cols={[{ attr: 'description' }, { attr: 'keyId', label: 'Key id' }, { attr: 'currentCapacityLimit', label: 'Current limit' }, { attr: 'grantedCapacityLevel', label: 'Granted', num: true }, { attr: 'capacityUnit', label: 'Unit' }, { attr: 'licenseState', label: 'License' }, { attr: 'serviceState', label: 'Service' }]} />
        <MoTable key={`fk${key}`} cls="FeatureKey" title="Installed feature keys" cols={[{ attr: 'name' }, { attr: 'keyId', label: 'Key id' }, { attr: 'state' }, { attr: 'validFrom' }, { attr: 'expiration' }, { attr: 'productType' }]} />
        <TransferBrowser sub="uploads" title="License key files" pickLabel="Install key file"
          onPick={async (p) => { const { uri, password } = await nodeUri(p); setAct({ dn: `${LM},KeyFileManagement=1`, action: 'installKeyFile', preset: { uri, password } }) }}
          extra={<Uploader sub="uploads" label="Upload key file" accept=".xml" onDone={() => setKey(key + 1)} />} />
      </div>
      {act && <ActionDialog dn={act.dn} action={act.action} presetParams={act.preset} onClose={() => setAct(null)} onDone={() => setKey(key + 1)} />}
    </div>
  )
}
