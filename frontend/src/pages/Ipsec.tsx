import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Card, ErrorBox, Spinner } from '../components/ui'
import { I } from '../icons'
import { errText, shortDn, useChangeset, useToast } from '../store'

type Plan = {
  ok: boolean; refuse: string[]; validationError: string | null; warn?: string | null
  preview: string[] | string | null; changes: any[]; summary?: any; comment?: string
}
type IdDn = { dn: string; id: string }
type Router = {
  dn: string
  addresses: { dn: string; address: string | null }[]
  peers: IdDn[]
  tunnels: { dn: string; id: string; operationalState: string | null }[]
}
type Over = {
  transport: string | null; routers: Router[]
  proposalProfiles: IdDn[]; policyProfiles: IdDn[]
  credentials: IdDn[]; trustCategories: IdDn[]; certsReady: boolean
  enums: Record<string, string[]>
  defaults: Record<string, string>
}

function PreviewStage({ plan, onStaged }: { plan: Plan | null; onStaged?: () => void }) {
  const cs = useChangeset()
  const toast = useToast()
  if (!plan) return null
  if (plan.refuse?.length) return <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">{plan.refuse.join(' ')}</div></div>
  if (plan.validationError) return <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div className="small">The node rejected the change: {plan.validationError}</div></div>
  const lines = Array.isArray(plan.preview) ? plan.preview : plan.preview ? [plan.preview] : []
  const stage = () => {
    plan.changes.forEach((c) => cs.add(c))
    toast.push('ok', `Staged ${plan.changes.length} change${plan.changes.length === 1 ? '' : 's'} — review and commit in the drawer`)
    cs.setOpen(true)
    onStaged?.()
  }
  return (
    <div className="stack" style={{ gap: 10 }}>
      {plan.warn && <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">{plan.warn}</div></div>}
      {lines.length > 0 && <pre className="out" style={{ maxHeight: 240 }}>{lines.join('\n')}</pre>}
      <div className="row">
        <button className="btn primary" onClick={stage}><I.check /> Stage {plan.changes.length} change{plan.changes.length === 1 ? '' : 's'}</button>
        <span className="small muted">Staged only — review the XML in the changeset drawer, then commit there.</span>
      </div>
    </div>
  )
}

function Sel({ label, value, onChange, children }: { label: string; value: string; onChange: (v: string) => void; children: React.ReactNode }) {
  return <div className="field"><label>{label}</label><select value={value} onChange={(e) => onChange(e.target.value)}>{children}</select></div>
}

type CertOver = {
  certm: string | null; keyInfo: string[]
  credentials: { dn: string; id: string; subjectName: string | null; state: any }[]
  trustCategories: { dn: string; id: string; trustedCertificates: string[] }[]
  trustedCertificates: { dn: string; id: string; subject: string | null }[]
}

/** Simple certificate card: install a CA cert and a node credential from a URI, and wire up a trust category. */
function CertCard({ onChange }: { onChange?: () => void }) {
  const cs = useChangeset()
  const toast = useToast()
  const [c, setC] = useState<CertOver | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const reload = () => api.get<CertOver>('/api/ipsec/certs').then(setC).catch((e) => setErr(errText(e)))
  useEffect(() => { reload() }, [])

  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState<{ tone: string; text: string } | null>(null)
  const act = async (key: string, path: string, body: any, okMsg: string) => {
    setBusy(key); setMsg(null)
    try { await api.post(path, body); setMsg({ tone: 'ok', text: okMsg }); setTimeout(reload, 600); onChange?.() }
    catch (e) { setMsg({ tone: 'err', text: errText(e) }) } finally { setBusy('') }
  }
  const stagePlan = async (body: any) => {
    setBusy('plan'); setMsg(null)
    try {
      const p = await api.post<any>('/api/ipsec/certs/plan', body)
      if (!p.ok) { setMsg({ tone: 'err', text: (p.refuse || []).join(' ') || p.validationError || 'Could not plan.' }); return }
      p.changes.forEach((ch: any) => cs.add(ch)); cs.setOpen(true)
      toast.push('ok', `Staged ${p.changes.length} change(s) — review and commit in the drawer`)
    } catch (e) { setMsg({ tone: 'err', text: errText(e) }) } finally { setBusy('') }
  }

  // trusted CA
  const [tUri, setTUri] = useState(''); const [tPwd, setTPwd] = useState(''); const [tFp, setTFp] = useState('')
  const [tcName, setTcName] = useState('EEM_TRUST'); const [tcSel, setTcSel] = useState<string[]>([])
  // node credential
  const [ncName, setNcName] = useState('EEM_CRED'); const [subj, setSubj] = useState(''); const [san, setSan] = useState(''); const [keyInfo, setKeyInfo] = useState('')
  // credential install / enrol
  const [icCred, setIcCred] = useState(''); const [icUri, setIcUri] = useState(''); const [icUPwd, setIcUPwd] = useState(''); const [icCPwd, setIcCPwd] = useState('')
  const [enChal, setEnChal] = useState('')

  useEffect(() => { if (c?.keyInfo?.length && !keyInfo) setKeyInfo(c.keyInfo.includes('RSA_2048') ? 'RSA_2048' : c.keyInfo[0]) }, [c])
  useEffect(() => { if (c?.credentials?.length && !icCred) setIcCred(c.credentials[0].dn) }, [c])

  if (err) return <Card title="Certificates"><ErrorBox error={err} onRetry={reload} /></Card>
  if (!c) return <Card title="Certificates"><Spinner label="Reading certificates…" /></Card>

  return (
    <Card title="Certificates" meta={`${c.credentials.length} credential(s) · ${c.trustedCertificates.length} trusted cert(s)`}>
      <div className="stack" style={{ gap: 14 }}>
        <div className="small muted">RadioNode IPsec authenticates with certificates. The simplest path is to install both from a file URI the node can reach (SFTP/FTP). Node credential and trust category are staged for review; the installs run on the node.</div>

        {/* Step 1 — trusted CA */}
        <div className="stack" style={{ gap: 8 }}>
          <div className="small" style={{ fontWeight: 600 }}>1 · Install the CA / trusted certificate</div>
          <div className="cols-2" style={{ gap: 12 }}>
            <div className="field"><label>Certificate URI</label><input className="mono" value={tUri} onChange={(e) => setTUri(e.target.value)} placeholder="sftp://user@host/certs/ca.pem" /></div>
            <div className="field"><label>URI password</label><input type="password" value={tPwd} onChange={(e) => setTPwd(e.target.value)} /></div>
            <div className="field"><label>Fingerprint (optional, verifies the file)</label><input className="mono" value={tFp} onChange={(e) => setTFp(e.target.value)} placeholder="sha256 fingerprint" /></div>
          </div>
          <div><button className="btn sm" disabled={!tUri || busy === 'trust'} onClick={() => act('trust', '/api/ipsec/certs/install-trust', { uri: tUri.trim(), uriPassword: tPwd, fingerprint: tFp.trim() }, 'CA certificate install requested on the node.')}>{busy === 'trust' ? <span className="spinner" /> : <I.download />} Install CA cert</button></div>
          {c.trustedCertificates.length > 0 && (
            <div className="stack" style={{ gap: 6 }}>
              <div className="small muted">Installed trusted certificates — pick which belong in the trust category:</div>
              {c.trustedCertificates.map((t) => (
                <label key={t.dn} className="row nowrap" style={{ gap: 8, cursor: 'pointer' }}>
                  <input type="checkbox" checked={tcSel.includes(t.dn)} onChange={(e) => setTcSel((s) => e.target.checked ? [...s, t.dn] : s.filter((x) => x !== t.dn))} />
                  <span className="mono small">{t.id}</span><span className="small muted">{t.subject || ''}</span>
                </label>
              ))}
              <div className="row nowrap" style={{ gap: 8 }}>
                <input style={{ maxWidth: 180 }} value={tcName} onChange={(e) => setTcName(e.target.value)} placeholder="trust category name" />
                <button className="btn sm" disabled={!tcName || tcSel.length === 0 || busy === 'plan'} onClick={() => stagePlan({ trustCategoryName: tcName, trustedCertificates: tcSel })}><I.plus /> Stage trust category</button>
              </div>
            </div>
          )}
        </div>

        {/* Step 2 — node credential */}
        <div className="stack" style={{ gap: 8 }}>
          <div className="small" style={{ fontWeight: 600 }}>2 · Create the node credential</div>
          <div className="cols-2" style={{ gap: 12 }}>
            <div className="field"><label>Credential name</label><input value={ncName} onChange={(e) => setNcName(e.target.value)} /></div>
            <Sel label="Key type / length" value={keyInfo} onChange={setKeyInfo}>{c.keyInfo.map((k) => <option key={k} value={k}>{k}</option>)}</Sel>
            <div className="field"><label>Subject name (X.501 DN)</label><input className="mono" value={subj} onChange={(e) => setSubj(e.target.value)} placeholder="CN=node1,O=Operator" /></div>
            <div className="field"><label>Subject alt name (IP/FQDN, optional)</label><input className="mono" value={san} onChange={(e) => setSan(e.target.value)} /></div>
          </div>
          <div><button className="btn sm" disabled={!ncName || busy === 'plan'} onClick={() => stagePlan({ credentialName: ncName, subjectName: subj, subjectAltName: san, keyInfo })}><I.plus /> Stage node credential</button></div>
        </div>

        {/* Step 3 — install / enrol the credential */}
        <div className="stack" style={{ gap: 8 }}>
          <div className="small" style={{ fontWeight: 600 }}>3 · Load key material into the credential</div>
          {c.credentials.length === 0
            ? <div className="small muted">Create and commit a node credential first (step 2), then install its key material here.</div>
            : <>
                <Sel label="Credential" value={icCred} onChange={setIcCred}>{c.credentials.map((x) => <option key={x.dn} value={x.dn}>{x.id}{x.subjectName ? ` · ${x.subjectName}` : ''}</option>)}</Sel>
                <div className="cols-2" style={{ gap: 12 }}>
                  <div className="field"><label>Credential URI (PKCS#12 / .p12)</label><input className="mono" value={icUri} onChange={(e) => setIcUri(e.target.value)} placeholder="sftp://user@host/certs/node.p12" /></div>
                  <div className="field"><label>URI password</label><input type="password" value={icUPwd} onChange={(e) => setIcUPwd(e.target.value)} /></div>
                  <div className="field"><label>Credential (PKCS#12) password</label><input type="password" value={icCPwd} onChange={(e) => setIcCPwd(e.target.value)} /></div>
                </div>
                <div className="row nowrap" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn sm" disabled={!icUri || busy === 'install'} onClick={() => act('install', '/api/ipsec/certs/install-credential', { credential: icCred, uri: icUri.trim(), uriPassword: icUPwd, credentialPassword: icCPwd }, 'Credential install requested on the node.')}>{busy === 'install' ? <span className="spinner" /> : <I.download />} Install from URI (offline)</button>
                  <span className="small muted">or online CMPv2:</span>
                  <input style={{ maxWidth: 180 }} type="password" value={enChal} onChange={(e) => setEnChal(e.target.value)} placeholder="challenge password" />
                  <button className="btn sm" disabled={busy === 'enroll'} onClick={() => act('enroll', '/api/ipsec/certs/enroll', { credential: icCred, challengePassword: enChal }, 'Online enrollment started on the node.')}>{busy === 'enroll' ? <span className="spinner" /> : <I.play />} Start online enrollment</button>
                </div>
                <div className="small muted">Online enrollment needs an EnrollmentServerGroup/Authority referenced on the credential's IKE policy profile.</div>
              </>}
        </div>

        {msg && <div className={`callout ${msg.tone === 'ok' ? '' : 'danger'}`}><I.info /><div className="small">{msg.text}</div></div>}
      </div>
    </Card>
  )
}

export default function Ipsec() {
  const [over, setOver] = useState<Over | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const reload = () => api.get<Over>('/api/ipsec').then(setOver).catch((e) => setErr(errText(e)))
  useEffect(() => { reload() }, [])

  const [name, setName] = useState('EEM_IPSEC')
  const [router, setRouter] = useState('')
  const [localAddr, setLocalAddr] = useState('')
  const [peerIp, setPeerIp] = useState('')
  const [localSub, setLocalSub] = useState('')
  const [remoteSub, setRemoteSub] = useState('')
  const [cred, setCred] = useState('')
  const [trust, setTrust] = useState('')
  const [adv, setAdv] = useState(false)
  const [crypto, setCrypto] = useState<Record<string, string>>({})

  const [plan, setPlan] = useState<Plan | null>(null)
  const [busy, setBusy] = useState(false)
  const [planErr, setPlanErr] = useState<string | null>(null)
  const clearPlan = () => { setPlan(null); setPlanErr(null) }

  useEffect(() => {
    if (!over?.routers.length || router) return
    const r = over.routers[0]
    setRouter(r.dn)
    if (r.addresses[0]) setLocalAddr(r.addresses[0].dn)
  }, [over])

  const run = async () => {
    setBusy(true); clearPlan()
    try {
      setPlan(await api.post<Plan>('/api/ipsec/plan', {
        name, router, localAddress: localAddr, peerGatewayIp: peerIp,
        localSubnet: localSub, remoteSubnet: remoteSub,
        credential: cred || undefined, trustCategory: trust || undefined,
        crypto: Object.keys(crypto).length ? crypto : undefined,
      }))
    } catch (e) { setPlanErr(errText(e)) } finally { setBusy(false) }
  }

  if (err) return <ErrorBox error={err} onRetry={reload} />
  if (!over) return <Spinner label="Reading IPsec configuration…" />

  const rt = over.routers.find((r) => r.dn === router) || over.routers[0]
  const d = over.defaults
  const set = (k: string, def: string) => (v: string) => { setCrypto((c) => ({ ...c, [k]: v })); clearPlan(); void def }
  const cv = (k: string) => crypto[k] ?? ''
  const existingTunnels = over.routers.flatMap((r) => r.tunnels)

  return (
    <div className="page stack" style={{ gap: 16 }}>
      <div>
        <h1 style={{ margin: 0 }}>IPsec</h1>
        <div className="muted">Build a site-to-site IPsec / IKEv2 tunnel from a few fields — the full object tree is staged for review.</div>
      </div>

      {!over.certsReady && (
        <div className="callout warn"><I.alertTri style={{ color: 'var(--warning)' }} /><div className="small">
          <b>Certificate prerequisite:</b> this node has {over.credentials.length === 0 ? 'no NodeCredential' : 'a NodeCredential'} and {over.trustCategories.length === 0 ? 'no TrustCategory' : 'a TrustCategory'} enrolled. You can still build and stage the tunnel, but it will not come UP until a credential and trust category are enrolled (under <span className="mono">SystemFunctions=1,SecM=1,CertM=1</span>) and referenced below.
        </div></div>
      )}

      <CertCard onChange={reload} />

      <Card title="IPsec on this node" meta={`${existingTunnels.length} tunnel(s) · ${over.policyProfiles.length} IKE profile(s)`}>
        {existingTunnels.length === 0
          ? <div className="muted small">No IPsec tunnels configured yet.</div>
          : <table className="t compact">
              <thead><tr><th>Tunnel</th><th>Operational state</th></tr></thead>
              <tbody>{existingTunnels.map((t) => <tr key={t.dn}><td className="mono">{shortDn(t.dn)}</td><td>{t.operationalState || '—'}</td></tr>)}</tbody>
            </table>}
      </Card>

      <Card title="New IPsec tunnel">
        <div className="stack" style={{ gap: 12 }}>
          <div className="cols-2" style={{ gap: 12 }}>
            <div className="field"><label>Name</label><input value={name} onChange={(e) => { setName(e.target.value); clearPlan() }} placeholder="EEM_IPSEC" /></div>
            <Sel label="Virtual router" value={router} onChange={(v) => { setRouter(v); clearPlan() }}>
              {over.routers.map((r) => <option key={r.dn} value={r.dn}>{shortDn(r.dn)}</option>)}
            </Sel>
          </div>

          <div className="cols-2" style={{ gap: 12 }}>
            <Sel label="Local tunnel address (outer)" value={localAddr} onChange={(v) => { setLocalAddr(v); clearPlan() }}>
              {(rt?.addresses || []).map((a) => <option key={a.dn} value={a.dn}>{a.address || shortDn(a.dn)}</option>)}
            </Sel>
            <div className="field"><label>Remote security gateway IP</label><input className="mono" value={peerIp} onChange={(e) => { setPeerIp(e.target.value); clearPlan() }} placeholder="198.51.100.1" /></div>
          </div>

          <div className="cols-2" style={{ gap: 12 }}>
            <div className="field"><label>Local protected subnet</label><input className="mono" value={localSub} onChange={(e) => { setLocalSub(e.target.value); clearPlan() }} placeholder="10.0.2.0/24" /></div>
            <div className="field"><label>Remote protected subnet</label><input className="mono" value={remoteSub} onChange={(e) => { setRemoteSub(e.target.value); clearPlan() }} placeholder="10.9.0.0/16" /></div>
          </div>

          <div className="cols-2" style={{ gap: 12 }}>
            <Sel label="Certificate (NodeCredential)" value={cred} onChange={(v) => { setCred(v); clearPlan() }}>
              <option value="">(none selected)</option>
              {over.credentials.map((c) => <option key={c.dn} value={c.dn}>{c.id}</option>)}
            </Sel>
            <Sel label="Trust category" value={trust} onChange={(v) => { setTrust(v); clearPlan() }}>
              <option value="">(none selected)</option>
              {over.trustCategories.map((c) => <option key={c.dn} value={c.dn}>{c.id}</option>)}
            </Sel>
          </div>

          <button className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => setAdv((v) => !v)}>
            <I.chevron style={{ transform: adv ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} /> Advanced crypto — defaults are a modern AES-256 / SHA2-256 suite
          </button>
          {adv && (
            <div className="cols-2" style={{ gap: 12 }}>
              <Sel label={`IKE encryption (default ${d.ikeEncryption})`} value={cv('ikeEncryption')} onChange={set('ikeEncryption', d.ikeEncryption)}>
                <option value="">(default)</option>{(over.enums.IkeEncryptionAlgorithm || []).map((v) => <option key={v} value={v}>{v}</option>)}
              </Sel>
              <Sel label={`IKE integrity (default ${d.ikeIntegrity})`} value={cv('ikeIntegrity')} onChange={set('ikeIntegrity', d.ikeIntegrity)}>
                <option value="">(default)</option>{(over.enums.IkeIntegrityAlgorithm || []).map((v) => <option key={v} value={v}>{v}</option>)}
              </Sel>
              <Sel label={`Diffie-Hellman group (default ${d.ikeDh})`} value={cv('ikeDh')} onChange={set('ikeDh', d.ikeDh)}>
                <option value="">(default)</option>{(over.enums.DiffieHellmanGroup || []).map((v) => <option key={v} value={v}>{v}</option>)}
              </Sel>
              <Sel label={`IKE PRF (default ${d.ikePrf})`} value={cv('ikePrf')} onChange={set('ikePrf', d.ikePrf)}>
                <option value="">(default)</option>{(over.enums.PseudoRandomFunction || []).map((v) => <option key={v} value={v}>{v}</option>)}
              </Sel>
              <Sel label={`ESP encryption (default ${d.childEncryption})`} value={cv('childEncryption')} onChange={set('childEncryption', d.childEncryption)}>
                <option value="">(default)</option>{(over.enums.ChildSaEncryptionAlgorithm || []).map((v) => <option key={v} value={v}>{v}</option>)}
              </Sel>
              <Sel label={`ESP integrity (default ${d.childIntegrity})`} value={cv('childIntegrity')} onChange={set('childIntegrity', d.childIntegrity)}>
                <option value="">(default)</option>{(over.enums.ChildSaIntegrityAlgorithm || []).map((v) => <option key={v} value={v}>{v}</option>)}
              </Sel>
            </div>
          )}

          <div className="row">
            <button className="btn primary" disabled={busy || !peerIp || !localSub || !remoteSub} onClick={run}>{busy ? <span className="spinner" /> : <I.play />} Plan tunnel</button>
          </div>
          {planErr && <ErrorBox error={planErr} />}
          <PreviewStage plan={plan} onStaged={() => setTimeout(reload, 300)} />
        </div>
      </Card>
    </div>
  )
}
