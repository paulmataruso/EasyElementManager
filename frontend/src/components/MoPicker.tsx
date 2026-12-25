// Visual picker for moRef values: which classes fit (from the model and the running config),
// their instances grouped by parent, and a preview of the link that would be made.
// Besides the MOs on the node it lists MOs staged in the changeset ("pending") and physical
// hardware that has no MO yet ("not created", from /api/hardware), each with a Create button that
// opens the shared create dialog (which resolves that MO's own prerequisites) and then selects it.
import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { hardwareFor, HwItem, HwStep, useHardware } from '../hardware'
import { I } from '../icons'
import { parentDn, shortDn, useChangeset, useMom } from '../store'
import { CreateMoDialog, CreateSeed } from './CreateMo'
import { ClassName, summary } from './Doc'
import { ErrorBox, Modal, SearchBox, Spinner } from './ui'
import '../styles/mopicker.css'

export type RefContext = { ownerDn?: string; ownerCls?: string; attr?: string; desc?: string }

type Item = {
  dn: string; id: string; parent: string; userLabel?: string
  administrativeState?: string; operationalState?: string; availabilityStatus?: any
  reservedBy: string[]; reservedByCount: number
}
type CreateInfo = { q: string | null; canCreate: boolean; systemCreated: boolean; parentClasses: string[]; parents: { dn: string; cls: string; count: number; max: number | null; full: boolean }[] }
type Group = { cls: string; reasons: string[]; count: number; items: Item[]; create?: CreateInfo }
/** A list row: an MO on the node, one staged in the changeset, or hardware with no MO yet. */
type Row = Item & { pending?: boolean; deleting?: boolean; hw?: { item: HwItem; step: HwStep; direct: boolean } }
type Resp = { groups: Group[]; classes: { cls: string; count: number }[] }

const tone = (it: Item) => {
  if (it.operationalState === 'DISABLED') return 'critical'
  if (it.administrativeState === 'LOCKED' || it.administrativeState === 'SHUTTINGDOWN') return 'warning'
  if (it.operationalState === 'ENABLED') return 'good'
  return ''
}
const stateText = (it: Item) => [it.administrativeState, it.operationalState].filter(Boolean).join(' · ')
const rdn = (dn: string) => dn.split(',').pop() || dn
/** "TN_A", "TN_A and TN_B", "TN_A, TN_B and TN_C" */
const andList = (xs: string[]) => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`

export function MoPicker({ refCls, value, ctx, nillable, onPick, onClose }: {
  refCls?: string; value: string | null; ctx?: RefContext | null; nillable?: boolean
  onPick: (dn: string | null) => void; onClose: () => void
}) {
  const [resp, setResp] = useState<Resp | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [cls, setCls] = useState<string | null>(null)        // selected candidate class
  const [browse, setBrowse] = useState<string | null>(null)  // "any class" browsing
  const [filter, setFilter] = useState('')
  const [sel, setSel] = useState<string | null>(value)
  const [preview, setPreview] = useState<Record<string, any> | null>(null)
  const mom = useMom()

  const load = (explicit?: string) => {
    setResp(null); setErr(null)
    api.post<Resp>('/api/refpicker', {
      ref: refCls, owner: ctx?.ownerCls, attr: ctx?.attr, desc: ctx?.desc, dn: ctx?.ownerDn,
      current: value ? [value] : [], cls: explicit || null,
    }).then((r) => {
      setResp(r)
      setCls(r.groups[0]?.cls || null)
    }).catch((e) => setErr(String(e?.message || e)))
  }
  useEffect(() => { load(browse || undefined) }, [browse])

  const cs = useChangeset()
  const { hw, loading: hwLoading, refresh: hwRefresh } = useHardware()
  const [creating, setCreating] = useState<CreateSeed | null>(null)
  const simpleOf = (dn: string) => mom.classOfDn(dn)?.split(':').pop() || rdn(dn).split('=')[0]
  const staged = useMemo(() => cs.changes.filter((c) => c.op === 'create').map((c) => ({ dn: c.dn, cls: simpleOf(c.dn), attrs: c.attrs || {} })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cs.changes, mom.mom])
  const deleted = useMemo(() => new Set(cs.changes.filter((c) => c.op === 'delete').map((c) => c.dn)), [cs.changes])
  const rowsOf = (g: Group | null): Row[] => {
    if (!g) return []
    const base: Row[] = g.items.map((i) => ({ ...i, deleting: [...deleted].some((d) => i.dn === d || i.dn.startsWith(d + ',')) }))
    const have = new Set(base.map((i) => i.dn))
    const pend: Row[] = staged.filter((x) => x.cls === g.cls && !have.has(x.dn)).map((x) => ({
      dn: x.dn, id: x.dn.split('=').pop() || '', parent: parentDn(x.dn), reservedBy: [], reservedByCount: 0, pending: true,
      userLabel: typeof x.attrs.userLabel === 'string' ? x.attrs.userLabel : undefined,
    }))
    const known = new Set([...have, ...pend.map((x) => x.dn)])
    const hwr: Row[] = hardwareFor(hw, g.cls, (dn) => known.has(dn)).map((h) => ({
      dn: h.step.dn!, id: h.step.id || '', parent: h.step.parent || '', reservedBy: [], reservedByCount: 0, hw: h,
    }))
    return [...base, ...pend, ...hwr]
  }
  const group = resp?.groups.find((g) => g.cls === cls) || null
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => rowsOf(group), [group, staged, deleted, hw])
  const items = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return rows.filter((it) => !f || it.dn.toLowerCase().includes(f) || (it.userLabel || '').toLowerCase().includes(f) || (it.hw?.item.summary || '').toLowerCase().includes(f))
  }, [rows, filter])
  // instances grouped by parent, so the tree position is visible
  const byParent = useMemo(() => {
    const m = new Map<string, Row[]>()
    for (const it of items) m.set(it.parent, [...(m.get(it.parent) || []), it])
    return [...m.entries()]
  }, [items])
  const allRows = useMemo(() => (resp?.groups || []).flatMap((g) => rowsOf(g)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [resp, staged, deleted, hw])
  const selItem = allRows.find((x) => x.dn === sel) || null
  const selStaged = staged.find((x) => x.dn === sel)

  useEffect(() => {
    setPreview(null)
    if (!sel) return
    if (selStaged) { setPreview(selStaged.attrs); return }
    if (selItem?.hw) { setPreview(selItem.hw.step.attrs || {}); return }
    api.get<any>(`/api/mo/cached?dn=${encodeURIComponent(sel)}`).then((r) => setPreview(r.attributes)).catch(() => setPreview({}))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, !!selStaged])

  const choose = (dn: string | null) => { onPick(dn); onClose() }
  const attrLabel = ctx?.attr || 'reference'
  const noCandidates = resp && resp.groups.length === 0
  const forWhat = ctx?.ownerCls ? `Needed by ${ctx.ownerCls.split(':').pop()}${ctx.attr ? `.${ctx.attr}` : ''}` : undefined
  const createHw = (r: Row) => {
    const st = r.hw!.step
    if (!st.parent) return
    setCreating({ parentDn: st.parent, cls: st.cls, id: st.id, attrs: st.attrs, why: <>{r.hw!.item.label}: {[r.hw!.item.summary, r.hw!.item.state.text].filter(Boolean).join(' · ')}{forWhat ? ` · ${forWhat}` : ''}</> })
  }
  // where a new MO of the selected class can go: parents on the node (fewest hops first) plus staged ones
  const newSeed = (g: Group): CreateSeed | null => {
    const ci = g.create
    if (!ci?.canCreate) return null
    const pcs = new Set(ci.parentClasses)
    const fromNode = ci.parents.filter((x) => !x.full && !deleted.has(x.dn)).sort((a, b) => (b.count > 0 ? 1 : 0) - (a.count > 0 ? 1 : 0)).map((x) => x.dn)
    const fromCs = staged.filter((x) => pcs.has(x.cls)).map((x) => x.dn)
    const parents = [...new Set([...fromCs, ...fromNode])]
    if (!parents.length) return null
    return { parentDn: parents[0], parents: parents.length > 1 ? parents : undefined, cls: ci.q || g.cls, why: forWhat }
  }
  const hwCount = (g: Group) => rowsOf(g).filter((r) => r.hw).length
  const pendCount = (g: Group) => rowsOf(g).filter((r) => r.pending).length

  return (
    <Modal wide title={<span className="row" style={{ gap: '2px 8px', minWidth: 0 }}><I.layers /> Choose {attrLabel}{ctx?.ownerDn ? <span className="muted mono small ellipsis" style={{ fontWeight: 400, maxWidth: '100%' }} title={ctx.ownerDn}>on {shortDn(ctx.ownerDn)}</span> : null}</span>}
      onClose={onClose}
      footer={<>
        {nillable && <button className="btn ghost" onClick={() => choose(null)}>Unset</button>}
        <span className="spacer" />
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!sel || sel === value || !!selItem?.hw} onClick={() => choose(sel)}><I.check /> Use this MO</button>
      </>}>
      {ctx?.desc && <div className="mp-desc"><I.info /><span>{ctx.desc}</span></div>}
      {err && <ErrorBox error={err} />}
      {!resp && !err && <Spinner label="Reading the MO index…" />}
      {resp && (
        <div className="mp">
          <aside className="mp-classes" aria-label="Candidate classes">
            <div className="mp-h">{browse ? 'Browsing' : 'Fits this reference'}</div>
            {resp.groups.map((g) => (
              <button key={g.cls} className={`mp-cls ${cls === g.cls ? 'on' : ''}`} onClick={() => { setCls(g.cls); setFilter('') }}>
                <span className="row nowrap" style={{ gap: 6 }}><I.layers /><b>{g.cls}</b><span className="badge">{g.count}</span></span>
                {(pendCount(g) > 0 || hwCount(g) > 0) && (
                  <span className="mp-hwcount">{[pendCount(g) > 0 ? `${pendCount(g)} pending` : '', hwCount(g) > 0 ? `${hwCount(g)} not created yet` : ''].filter(Boolean).join(' · ')}</span>
                )}
                {mom.cls(g.cls)?.description && <span className="mp-cdesc">{summary(mom.cls(g.cls)?.description, 110)}</span>}
                <span className="mp-why">{g.reasons.join(' · ')}</span>
              </button>
            ))}
            {noCandidates && <div className="small muted" style={{ padding: '4px 2px 10px' }}>The model does not say which class this reference points to. Pick a class to browse.</div>}
            <div className="mp-h" style={{ marginTop: 10 }}>Any class</div>
            <select value={browse || ''} onChange={(e) => setBrowse(e.target.value || null)} aria-label="Browse any class">
              <option value="">Choose a class…</option>
              {resp.classes.map((c) => <option key={c.cls} value={c.cls}>{c.cls} ({c.count})</option>)}
            </select>
          </aside>

          <section className="mp-list">
            <div className="mp-tools">
              <div style={{ flex: 1, minWidth: 0 }}><SearchBox value={filter} onChange={setFilter} placeholder={group ? `Filter ${group.count} ${group.cls}…` : 'Filter…'} /></div>
              {group && newSeed(group) && <button type="button" className="btn" onClick={() => setCreating(newSeed(group))} title={`Create a new ${group.cls} and select it`}><I.plus /> New {group.cls}…</button>}
            </div>
            {group && rows.some((r) => r.hw) && (
              <div className="mp-hwnote small"><I.info /><span>{andList(rows.filter((r) => r.hw).map((r) => r.hw!.item.label))} {rows.filter((r) => r.hw).length > 1 ? 'are' : 'is'} on the hardware with no {group.cls} yet. Create one here: it is staged in the changeset and selected.</span></div>
            )}
            {group && !rows.some((r) => r.hw) && hwLoading && !hw && <div className="mp-hwnote small"><span className="spinner" /> <span>Reading the hardware for connectors with no MO yet…</span></div>}
            <div className="mp-items" role="listbox" aria-label="Instances">
              {group && items.length === 0 && <div className="empty">{rows.length ? 'Nothing matches the filter.' : `There is no ${group.cls} on this node.`}{group.create?.canCreate && !rows.length ? ` Use New ${group.cls} to create one.` : ''}</div>}
              {byParent.map(([parent, list]) => (
                <div key={parent} className="mp-pgroup">
                  <div className="mp-parent mono" title={parent}>{shortDn(parent) || 'ManagedElement=1'}</div>
                  {list.map((it) => it.hw ? (
                    <div key={it.dn} role="option" aria-selected={false} className="mp-item hw" onDoubleClick={() => createHw(it)}>
                      <span className={`dot ${it.hw.item.state.tone === 'neutral' ? '' : it.hw.item.state.tone}`} aria-hidden="true" />
                      <span className="mp-rdn mono">{rdn(it.dn)}</span>
                      <span className="mp-label ellipsis" title={(it.hw.item.notes || []).join('\n') || undefined}>{[it.hw.item.summary, it.hw.item.state.text].filter(Boolean).join(' · ')}{!it.hw.direct ? ` · on ${it.hw.item.label}` : ''}</span>
                      <span className="spacer" />
                      <span className="badge mp-nc">Not created</span>
                      <button type="button" className="btn sm" onClick={() => createHw(it)}><I.plus /> Create…</button>
                    </div>
                  ) : (
                    <button key={it.dn} role="option" aria-selected={sel === it.dn} className={`mp-item ${sel === it.dn ? 'on' : ''} ${it.deleting ? 'deleting' : ''}`}
                      onClick={() => setSel(it.dn)} onDoubleClick={() => choose(it.dn)}>
                      <span className={`dot ${tone(it)}`} aria-hidden="true" />
                      <span className="mp-rdn mono">{rdn(it.dn)}</span>
                      {it.userLabel && <span className="mp-label ellipsis">{it.userLabel}</span>}
                      <span className="spacer" />
                      {stateText(it) && <span className="mp-state small">{stateText(it)}</span>}
                      {it.reservedByCount > 0 && <span className="badge" title={`Reserved by:\n${it.reservedBy.join('\n')}`}>Reserved by {it.reservedByCount}</span>}
                      {it.pending && <span className="badge blue" title="Staged in the changeset, not on the node yet">Pending</span>}
                      {it.deleting && <span className="badge" title="Staged for deletion">Pending delete</span>}
                      {it.dn === value && <span className="badge blue">Current</span>}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </section>

          <aside className="mp-preview" aria-label="Preview">
            <div className="mp-h">The link</div>
            <div className="mp-link">
              <div className="mp-node owner"><span className="mp-k">{ctx?.ownerCls?.split(':').pop() || 'MO'}</span><span className="mono">{ctx?.ownerDn ? rdn(ctx.ownerDn) : 'this MO'}</span></div>
              <div className="mp-edge"><span>{attrLabel}</span></div>
              <div className={`mp-node target ${sel ? '' : 'empty'}`}>
                {sel ? <><span className="mp-k"><ClassName q={(selItem ? cls : rdn(sel).split('=')[0]) || ''} /></span><span className="mono">{rdn(sel)}</span>
                  {selItem && stateText(selItem) && <span className={`st ${tone(selItem) || 'neutral'}`}>{stateText(selItem)}</span>}</> : <span className="muted small">Pick an instance</span>}
              </div>
              {value && sel !== value && <div className="mp-replaces small">Replaces <span className="mono">{rdn(value)}</span></div>}
              {selStaged && <div className="mp-replaces small">Staged in the changeset: created together with this change</div>}
              {selItem && selItem.reservedByCount > 0 && (
                <div className="mp-rb">
                  <div className="small muted">already reserved by</div>
                  {selItem.reservedBy.map((r) => <div key={r} className="mp-rbi mono" title={r}>{shortDn(r)}</div>)}
                  {selItem.reservedByCount > selItem.reservedBy.length && <div className="small faint">+{selItem.reservedByCount - selItem.reservedBy.length} more</div>}
                </div>
              )}
            </div>
            {sel && (
              <>
                <div className="mp-h" style={{ marginTop: 14 }}>Attributes</div>
                {!preview ? <Spinner /> : (
                  <dl className="kv mp-kv">
                    {Object.entries(preview).filter(([, v]) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length) && typeof v !== 'object').slice(0, 14).map(([k, v]) => (
                      <React.Fragment key={k}><dt className="mono" title={summary(mom.cls(selItem ? cls : rdn(sel).split('=')[0])?.attributes.find((a) => a.name === k)?.description, 300) || undefined}>{k}</dt><dd className="mono">{String(v)}</dd></React.Fragment>
                    ))}
                  </dl>
                )}
                <div className="small faint mono" style={{ marginTop: 8, overflowWrap: 'anywhere' }}>{sel}</div>
              </>
            )}
          </aside>
        </div>
      )}
      {creating && (
        <CreateMoDialog parentDn={creating.parentDn} parents={creating.parents} initial={creating.cls} lockClass
          initialId={creating.id} initialAttrs={creating.attrs} why={creating.why}
          onClose={() => setCreating(null)}
          onStaged={(dn) => { setCreating(null); setSel(dn); hwRefresh() }} />
      )}
    </Modal>
  )
}
