import React from 'react'
import { api } from '../api'
import { useAsync, Card, Field, Spinner, ErrorBox, Empty, fmtTime } from '../components/ui'
import { useToast } from '../store'

const MASK = '••••••••'
const SEVS = ['CRITICAL', 'MAJOR', 'MINOR', 'WARNING']
let _nid = 0
const newId = () => `r${Date.now()}_${_nid++}`

type Rule = {
  id: string; name: string; enabled: boolean; type: 'alarm' | 'kpi'; channel: string
  minSeverity?: string; kpi?: string; op?: '<' | '>'; threshold?: number; cell?: string; debounce?: number
}
type Config = { enabled: boolean; channels: Record<string, any>; rules: Rule[] }

export default function Alerting() {
  const toast = useToast()
  const cfg = useAsync<Config>(() => api.get('/api/alerting'), [])
  const logw = useAsync<{ log: any[] }>(() => api.get('/api/alerting/log'), [], { interval: 20000 })
  const [form, setForm] = React.useState<Config | null>(null)
  const [saving, setSaving] = React.useState(false)
  React.useEffect(() => { if (cfg.data) setForm(JSON.parse(JSON.stringify(cfg.data))) }, [cfg.data])

  if (!form) return cfg.error ? <ErrorBox error={cfg.error} onRetry={cfg.reload} /> : <Spinner label="Loading alerting…" />

  const ch = (name: string, k: string, v: any) =>
    setForm({ ...form, channels: { ...form.channels, [name]: { ...(form.channels[name] || {}), [k]: v } } })
  const cv = (name: string, k: string, d = '') => (form.channels[name]?.[k] ?? d)
  const setRule = (i: number, patch: Partial<Rule>) =>
    setForm({ ...form, rules: form.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) })
  const addRule = (type: 'alarm' | 'kpi') =>
    setForm({ ...form, rules: [...form.rules, { id: newId(), name: type === 'alarm' ? 'New alarm rule' : 'New KPI rule', enabled: true, type, channel: 'email', minSeverity: 'MAJOR', op: '<', threshold: 0, debounce: 300 }] })
  const delRule = (i: number) => setForm({ ...form, rules: form.rules.filter((_, j) => j !== i) })

  const save = async () => {
    setSaving(true)
    try { const r = await api.put<Config>('/api/alerting', form); cfg.setData(r); setForm(JSON.parse(JSON.stringify(r))); toast.push('ok', 'Alerting saved') }
    catch (e: any) { toast.push('error', e?.message || String(e)) }
    finally { setSaving(false) }
  }
  const test = async (channel: string) => {
    try { await api.post('/api/alerting/test', { channel }); toast.push('ok', `Test sent to ${channel}`) }
    catch (e: any) { toast.push('error', e?.message || String(e)) }
  }

  const pw = (name: string) => form.channels[name]?.hasPassword ? MASK : ''

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Alerting</h1>
          <div className="sub">Outbound notifications on alarms and KPI breaches. Off by default; destinations leave this system.</div>
        </div>
        <div className="grow" />
        <label className="row"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> <span>Enabled</span></label>
        <button className="btn primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>

      <div className="grid cols-3">
        <Card title="Email (SMTP)" actions={<button className="btn sm" onClick={() => test('email')}>Test</button>}>
          <Field label="To"><input value={cv('email', 'to')} onChange={(e) => ch('email', 'to', e.target.value)} /></Field>
          <Field label="SMTP host"><input value={cv('email', 'smtpHost')} onChange={(e) => ch('email', 'smtpHost', e.target.value)} /></Field>
          <Field label="SMTP port"><input value={cv('email', 'smtpPort', '25')} onChange={(e) => ch('email', 'smtpPort', e.target.value)} /></Field>
          <Field label="From"><input value={cv('email', 'from')} onChange={(e) => ch('email', 'from', e.target.value)} /></Field>
          <Field label="User"><input value={cv('email', 'user')} onChange={(e) => ch('email', 'user', e.target.value)} /></Field>
          <Field label="Password"><input type="password" defaultValue={pw('email')} onChange={(e) => ch('email', 'password', e.target.value)} /></Field>
          <label className="row"><input type="checkbox" checked={!!form.channels.email?.useTls} onChange={(e) => ch('email', 'useTls', e.target.checked)} /> <span>STARTTLS</span></label>
        </Card>
        <Card title="Slack" actions={<button className="btn sm" onClick={() => test('slack')}>Test</button>}>
          <Field label="Incoming webhook URL" hint="Slack app incoming-webhook endpoint"><input value={cv('slack', 'url')} onChange={(e) => ch('slack', 'url', e.target.value)} /></Field>
        </Card>
        <Card title="Webhook" actions={<button className="btn sm" onClick={() => test('webhook')}>Test</button>}>
          <Field label="POST URL" hint="JSON { subject, body } is posted here"><input value={cv('webhook', 'url')} onChange={(e) => ch('webhook', 'url', e.target.value)} /></Field>
        </Card>
      </div>

      <Card title="Rules" actions={<><button className="btn sm" onClick={() => addRule('alarm')}>+ Alarm rule</button> <button className="btn sm" onClick={() => addRule('kpi')}>+ KPI rule</button></>}>
        {form.rules.length === 0 && <Empty>No rules yet.</Empty>}
        {form.rules.map((r, i) => (
          <div key={r.id} className="row" style={{ gap: 8, flexWrap: 'wrap', padding: '8px 0', borderBottom: '1px solid var(--hairline)' }}>
            <input type="checkbox" checked={r.enabled} onChange={(e) => setRule(i, { enabled: e.target.checked })} />
            <input style={{ width: 160 }} value={r.name} onChange={(e) => setRule(i, { name: e.target.value })} />
            <span className="badge">{r.type}</span>
            {r.type === 'alarm' ? (
              <label className="row">≥ <select value={r.minSeverity} onChange={(e) => setRule(i, { minSeverity: e.target.value })}>{SEVS.map((s) => <option key={s}>{s}</option>)}</select></label>
            ) : (
              <>
                <input style={{ width: 120 }} placeholder="kpi id" value={r.kpi || ''} onChange={(e) => setRule(i, { kpi: e.target.value })} />
                <select value={r.op} onChange={(e) => setRule(i, { op: e.target.value as any })}><option value="<">&lt;</option><option value=">">&gt;</option></select>
                <input style={{ width: 80 }} type="number" value={r.threshold ?? 0} onChange={(e) => setRule(i, { threshold: Number(e.target.value) })} />
                <input style={{ width: 120 }} placeholder="cell (opt)" value={r.cell || ''} onChange={(e) => setRule(i, { cell: e.target.value })} />
              </>
            )}
            <label className="row">→ <select value={r.channel} onChange={(e) => setRule(i, { channel: e.target.value })}><option>email</option><option>slack</option><option>webhook</option></select></label>
            <button className="btn sm ghost" onClick={() => delRule(i)}>Remove</button>
          </div>
        ))}
      </Card>

      <Card title="Outbound log" flush>
        {logw.data && !logw.data.log.length && <Empty>Nothing sent yet.</Empty>}
        {logw.data && logw.data.log.length > 0 && (
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>When</th><th>Rule</th><th>Channel</th><th>Result</th><th>Subject</th></tr></thead>
              <tbody>
                {logw.data.log.map((e: any, i: number) => (
                  <tr key={i}>
                    <td className="small nowrap">{fmtTime(e.ts * 1000)}</td>
                    <td className="small">{e.rule}</td>
                    <td className="small">{e.channel}</td>
                    <td className="small">{e.ok ? <span className="st good">sent</span> : <span className="st critical">{e.info}</span>}</td>
                    <td className="small">{e.subject}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}
