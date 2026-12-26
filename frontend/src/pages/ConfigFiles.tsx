// Configuration files: import Ericsson NETCONF integration scripts / Bulk CM files into the changeset,
// export parts of the live configuration as files.
import { useSearchParams } from 'react-router-dom'
import { ExportPanel } from '../components/cfg/ExportPanel'
import { ImportPanel } from '../components/cfg/ImportPanel'
import { Tabs } from '../components/ui'
import { useStatus } from '../store'
import '../styles/cfgfiles.css'

type Tab = 'import' | 'export'

export default function ConfigFiles() {
  const [sp, setSp] = useSearchParams()
  const tab: Tab = sp.get('tab') === 'export' ? 'export' : 'import'
  const { status } = useStatus() as any
  const sim = !!status?.simulation
  return (
    <div className="page cfg-page">
      <div className="page-head">
        <div className="cfg-grow">
          <h1>Configuration files</h1>
          <div className="sub">
            {tab === 'import'
              ? 'Check an Ericsson NETCONF script or Bulk CM file against this node and stage what it changes into Pending changes.'
              : 'Save part of this node\u2019s configuration as a NETCONF session script or a Bulk CM file.'}
            {sim && ' Simulation mode: commits stay in memory.'}
          </div>
        </div>
      </div>
      <div className="cfg-tabs">
        <Tabs<Tab> tabs={[{ id: 'import', label: 'Import' }, { id: 'export', label: 'Export' }]} value={tab}
          onChange={(t) => setSp(t === 'import' ? {} : { tab: t }, { replace: true })} />
      </div>
      {/* both stay mounted so an import under review survives a look at Export */}
      <div hidden={tab !== 'import'}><ImportPanel /></div>
      {tab === 'export' && <ExportPanel />}
    </div>
  )
}
