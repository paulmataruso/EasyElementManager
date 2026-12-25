import React, { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { api, withDevice } from '../api'
import { Card, CopyBtn, ErrorBox, Spinner, Tabs, useConfirm } from '../components/ui'
import { I } from '../icons'
import { errText } from '../store'

type Kind = 'moshell' | 'ecli' | 'coli' | 'netconf'
const KINDS: { id: Kind; label: string; hint: string }[] = [
  { id: 'moshell', label: 'moshell', hint: 'Ericsson moshell/AMOS session (bind-mounted installation)' },
  { id: 'ecli', label: 'ECLI', hint: 'COM CLI on port 2023 (configure, show, …)' },
  { id: 'coli', label: 'COLI', hint: 'Node shell on port 4192 (/os, /board, /tn, …)' },
  { id: 'netconf', label: 'NETCONF', hint: 'Raw NETCONF subsystem over SSH (port 830)' },
]

export default function Terminals() {
  const [tab, setTab] = useState<Kind | 'rpc' | 'batch'>('moshell')
  // keep opened terminals alive while switching tabs
  const [opened, setOpened] = useState<Set<Kind>>(new Set(['moshell']))
  useEffect(() => { if (tab !== 'rpc' && tab !== 'batch') setOpened((o) => new Set([...o, tab])) }, [tab])
  return (
    <div className="page full">
      <div className="page-head">
        <div><h1>Terminals</h1><div className="sub">Interactive sessions to the node, raw NETCONF RPCs and batch moshell</div></div>
      </div>
      <Card flush style={{ marginBottom: 12 }}>
        <Tabs value={tab} onChange={setTab} tabs={[...KINDS.map((k) => ({ id: k.id, label: k.label })), { id: 'rpc' as const, label: 'NETCONF RPC' }, { id: 'batch' as const, label: 'moshell batch' }]} />
      </Card>
      {KINDS.map((k) => opened.has(k.id) && (
        <div key={k.id} style={{ display: tab === k.id ? 'flex' : 'none', flexDirection: 'column', flex: 1, minHeight: 0, gap: 8 }}>
          <div className="small muted">{k.hint}</div>
          <Term kind={k.id} visible={tab === k.id} />
        </div>
      ))}
      {tab === 'rpc' && <Rpc />}
      {tab === 'batch' && <Batch />}
    </div>
  )
}

function Term({ kind, visible }: { kind: Kind; visible: boolean }) {
  const el = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const [state, setState] = useState<'connecting' | 'open' | 'closed'>('connecting')
  const [gen, setGen] = useState(0)

  useEffect(() => {
    const term = new Terminal({
      fontFamily: '"Fira Code", ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace', fontSize: 13, cursorBlink: true, scrollback: 20000,
      theme: { background: '#03070f', foreground: '#d5deec', cursor: '#60a5fa', selectionBackground: '#1e3a6b', black: '#0b1220', brightBlack: '#5b6b85', blue: '#60a5fa', brightBlue: '#93c5fd', cyan: '#38bdf8', brightCyan: '#7dd3fc' }, convertEol: false,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el.current!)
    termRef.current = term
    fitRef.current = fit
    try { fit.fit() } catch {}
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${location.host}${withDevice(`/ws/term/${kind}?cols=${term.cols}&rows=${term.rows}`)}`)
    wsRef.current = ws
    setState('connecting')
    ws.onopen = () => { setState('open'); term.focus() }
    ws.onmessage = (m) => term.write(typeof m.data === 'string' ? m.data : '')
    ws.onclose = () => { setState('closed'); term.write('\r\n\x1b[2m[disconnected]\x1b[0m\r\n') }
    const d1 = term.onData((data) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'input', data })))
    const d2 = term.onResize(({ cols, rows }) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'resize', cols, rows })))
    const ro = new ResizeObserver(() => { try { fit.fit() } catch {} })
    ro.observe(el.current!)
    return () => {
      ro.disconnect()
      d1.dispose()
      d2.dispose()
      ws.close()
      term.dispose()
    }
  }, [kind, gen])
  useEffect(() => { if (visible) setTimeout(() => { try { fitRef.current?.fit(); termRef.current?.focus() } catch {} }, 30) }, [visible])

  return (
    <>
      <div className="row">
        <span className={`st ${state === 'open' ? 'good' : state === 'closed' ? 'neutral' : 'info'}`}>{state === 'open' ? <I.checkCircle /> : state === 'closed' ? <I.minusCircle /> : <span className="spinner" />}{state}</span>
        <span style={{ flex: 1 }} />
        <button className="btn sm" onClick={() => termRef.current?.clear()}>Clear</button>
        <button className="btn sm" onClick={() => setGen(gen + 1)}><I.refresh /> Reconnect</button>
      </div>
      <div className="term-wrap"><div ref={el} /></div>
    </>
  )
}

const RPC_EXAMPLES: Record<string, string> = {
  'get ManagedElement attributes': `<get>
  <filter type="subtree">
    <ManagedElement xmlns="urn:com:ericsson:ecim:ComTop">
      <managedElementId>1</managedElementId>
      <userLabel/>
      <swVersion/>
    </ManagedElement>
  </filter>
</get>`,
  'get active alarms': `<get>
  <filter type="subtree">
    <ManagedElement xmlns="urn:com:ericsson:ecim:ComTop">
      <managedElementId>1</managedElementId>
      <SystemFunctions><systemFunctionsId>1</systemFunctionsId>
        <Fm xmlns="urn:com:ericsson:ecim:RcsFm"><fmId>1</fmId><FmAlarm/></Fm>
      </SystemFunctions>
    </ManagedElement>
  </filter>
</get>`,
  'get-config (running)': `<get-config><source><running/></source></get-config>`,
}

function Rpc() {
  const [xml, setXml] = useState(RPC_EXAMPLES['get ManagedElement attributes'])
  const [reply, setReply] = useState<{ reply: string; seconds: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const confirm = useConfirm()
  const send = async () => {
    if (/<edit-config|<action|<delete-config|<copy-config|<kill-session/.test(xml)) {
      const ok = await confirm({ title: 'Send a modifying RPC?', danger: true, confirm: 'Send', body: 'This RPC changes the node. It is sent as-is (no validation, no undo record). Prefer the configuration browser for edits.' })
      if (!ok) return
    }
    setBusy(true)
    setErr(null)
    try { setReply(await api.post('/api/netconf/rpc', { xml })) } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  return (
    <div className="grid cols-2" style={{ flex: 1, minHeight: 0 }}>
      <Card title="Request" actions={<select onChange={(e) => e.target.value && setXml(RPC_EXAMPLES[e.target.value])} defaultValue="" aria-label="Examples"><option value="">Examples…</option>{Object.keys(RPC_EXAMPLES).map((k) => <option key={k}>{k}</option>)}</select>}>
        <div className="stack">
          <textarea className="mono" rows={22} value={xml} onChange={(e) => setXml(e.target.value)} spellCheck={false} aria-label="RPC XML" />
          <div className="row"><button className="btn primary" onClick={send} disabled={busy}>{busy ? <span className="spinner" /> : <I.play />} Send RPC</button><span className="small muted">The RPC body only — it is wrapped in &lt;rpc&gt; automatically.</span></div>
        </div>
      </Card>
      <Card title="Reply" meta={reply ? `${reply.seconds}s · ${(reply.reply.length / 1024).toFixed(1)} KB` : undefined} actions={reply ? <CopyBtn text={reply.reply} /> : undefined}>
        {err && <ErrorBox error={err} />}
        {busy && <Spinner label="Waiting for node…" />}
        {reply && <pre className="out" style={{ maxHeight: 'calc(100vh - 330px)' }}>{reply.reply}</pre>}
      </Card>
    </div>
  )
}

function Batch() {
  const [cmds, setCmds] = useState('lt all\nst cell\nalt')
  const [res, setRes] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const run = async () => {
    setBusy(true)
    setErr(null)
    try { setRes(await api.post('/api/moshell/run', { commands: cmds, timeout: 900 })) } catch (e) { setErr(errText(e)) } finally { setBusy(false) }
  }
  return (
    <div className="grid split-explorer" style={{ ['--split-a' as any]: 'minmax(300px, 420px)', flex: 1, minHeight: 0 }}>
      <Card title="moshell commands">
        <div className="stack">
          <textarea className="mono" rows={14} value={cmds} onChange={(e) => setCmds(e.target.value)} spellCheck={false} aria-label="moshell commands" />
          <div className="small muted">One command per line. Runs non-interactively: <span className="mono">moshell -v … node 'cmd1;cmd2'</span>. Modifying commands (set, cr, del, acc) run without a confirmation prompt.</div>
          <div><button className="btn primary" onClick={run} disabled={busy}>{busy ? <span className="spinner" /> : <I.play />} Run</button></div>
        </div>
      </Card>
      <Card title="Output" meta={res ? `rc ${res.rc} · ${res.seconds}s` : undefined} actions={res ? <CopyBtn text={res.output} /> : undefined}>
        {err && <ErrorBox error={err} />}
        {busy && <Spinner label="moshell is running (loading the MOM can take ~20 s)…" />}
        {res && <pre className="out" style={{ maxHeight: 'calc(100vh - 330px)' }}>{res.output}</pre>}
      </Card>
    </div>
  )
}
