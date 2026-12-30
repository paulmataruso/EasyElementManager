import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { api, AttrDef, Change, ClassDef, MoData, q, TypeDef } from '../api'
import { ActionDialog } from '../components/Mo'
import { Card, CopyBtn, Empty, ErrorBox, SearchBox, Spinner, State, Tabs, fmtTime, useAsync, useConfirm } from '../components/ui'
import { RefCtx, typeLabel, validate, ValueEditor, ValueView } from '../components/Value'
import { MoPicker } from '../components/MoPicker'
import { CreateMoDialog, Desc, Flags, openBounds } from '../components/CreateMo'
import { AttrDocCard, AttrName, ClassDocCard, ClassName, DocText, rulesFor, StatusChips, summary } from '../components/Doc'
import { I } from '../icons'
import { errText, parentDn, shortDn, splitDn, useChangeset, useMom, useToast } from '../store'
import '../styles/coverage.css'

type TreeKid = { dn: string; class: string; id: string; q: string | null; hasChildren: boolean; nchildren: number; state: Record<string, any>; ghost?: boolean }
const ROOT = 'ManagedElement=1'

export default function Config() {
  const [sp, setSp] = useSearchParams()
  const dn = sp.get('dn') || ROOT
  // ?create=Class[,Child,...]: open "Create child" for that class (the rest of the chain follows)
  const createChain = (sp.get('create') || '').split(',').filter(Boolean)
  const select = useCallback((d: string) => setSp({ dn: d }), [setSp])
  const onStaged = useCallback((d: string, rest: string[]) => setSp(rest.length ? { dn: d, create: rest.join(',') } : { dn: d }), [setSp])
  // the tree pane can be collapsed to a rail (remembered); it stays mounted so open folders survive
  const [treeOpen, setTreeOpen] = useState(() => localStorage.getItem('bbu.moTree') !== 'c')
  const setTree = (o: boolean) => { localStorage.setItem('bbu.moTree', o ? '' : 'c'); setTreeOpen(o) }
  return (
    <div className="page full">
      <div className="page-head">
        <div>
          <h1>Configuration</h1>
          <div className="sub">Browse and edit every managed object. Edits are staged in the changeset and committed in one transaction.</div>
        </div>
      </div>
      <div className={`browser ${treeOpen ? '' : 'tree-collapsed'}`}>
        {!treeOpen && (
          <div className="card tree-rail">
            <button className="btn ghost sm icon" onClick={() => setTree(true)} title="Show the MO tree" aria-label="Show the MO tree" aria-expanded={false}>
              <I.chevron />
            </button>
            <span className="tree-rail-label">MO tree</span>
            <span className="tree-rail-dn mono" title={dn}>{dn.split(',').pop()}</span>
          </div>
        )}
        <TreePane selected={dn} onSelect={select} hidden={!treeOpen} onCollapse={() => setTree(false)} />
        <MoPane dn={dn} onSelect={select} createChain={createChain} onStaged={onStaged} />
      </div>
    </div>
  )
}

// =================================================================== tree
function TreePane({ selected, onSelect, hidden, onCollapse }: { selected: string; onSelect: (dn: string) => void; hidden?: boolean; onCollapse?: () => void }) {
  const [kids, setKids] = useState<Record<string, TreeKid[]>>({})
  const [open, setOpen] = useState<Set<string>>(new Set([ROOT]))
  const [loadingDn, setLoadingDn] = useState<string | null>(null)
  const [expanding, setExpanding] = useState(false)
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<'dn' | 'attr' | 'value'>('dn')
  const [results, setResults] = useState<any[] | null>(null)
  const [searching, setSearching] = useState(false)
  const mom = useMom()
  // the class description on hover, so every node in the tree explains itself
  const treeDoc = (simple: string) => { const d = summary(mom.cls(simple)?.description, 220); return d ? `\n\n${simple}: ${d}` : '' }
  const cs = useChangeset()
  const treeRef = useRef<HTMLDivElement>(null)
  // MOs staged for creation are shown in the tree (italic, "new") so their children can be created too
  const staged = useMemo(() => new Set(cs.changes.filter((c) => c.op === 'create').map((c) => c.dn)), [cs.changes])
  // scroll only the tree container so the selected row is visible (never the page)
  const reveal = useCallback(() => {
    const box = treeRef.current
    const el = box?.querySelector<HTMLElement>('.tree-node.sel')
    if (!box || !el) return
    const top = el.offsetTop
    const bottom = top + el.offsetHeight
    // out of view: bring it to the middle of the tree; already visible: leave the scroll alone
    if (top < box.scrollTop + 4 || bottom > box.scrollTop + box.clientHeight - 4) box.scrollTop = Math.max(0, top - box.clientHeight / 2 + el.offsetHeight)
    const left = el.offsetLeft + (parseInt(el.style.paddingLeft || '0', 10) || 0)
    if (left < box.scrollLeft || left > box.scrollLeft + box.clientWidth - 120) box.scrollLeft = Math.max(0, left - 40)
  }, [])

  const load = useCallback(async (dn: string, force = false) => {
    if (!force && kids[dn]) return kids[dn]
    setLoadingDn(dn)
    try {
      const r = await api.get<TreeKid[]>(`/api/mo/children?${q({ dn })}`)
      setKids((k) => ({ ...k, [dn]: r }))
      return r
    } finally {
      setLoadingDn(null)
    }
  }, [kids])

  // expand ancestors of the selection
  useEffect(() => {
    const parts = splitDn(selected)
    const anc: string[] = []
    for (let i = 1; i < parts.length; i++) anc.push(parts.slice(0, i).map(([c, v]) => `${c}=${v}`).join(','))
    ;(async () => {
      for (const a of anc) if (!staged.has(a)) await load(a).catch(() => null)
      setOpen((o) => new Set([...o, ...anc]))
      setTimeout(reveal, 60)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])
  useEffect(() => { load(ROOT).catch(() => null) }, [])

  useEffect(() => {
    if (!search.trim()) { setResults(null); return }
    const t = setTimeout(async () => {
      setSearching(true)
      try { setResults(await api.get(`/api/search?${q({ q: search, mode, limit: 500 })}`)) } catch { setResults([]) } finally { setSearching(false) }
    }, 300)
    return () => clearTimeout(t)
  }, [search, mode])

  const toggle = async (dn: string) => {
    const o = new Set(open)
    if (o.has(dn)) o.delete(dn)
    else {
      if (!staged.has(dn)) await load(dn).catch(() => null)
      o.add(dn)
    }
    setOpen(o)
  }

  // expand all: one request returns every parent's children from the index, then every parent is opened
  const expandAll = async () => {
    setExpanding(true)
    try {
      const r = await api.get<{ kids: Record<string, TreeKid[]>; truncated: boolean }>(`/api/mo/subtree?${q({ dn: ROOT })}`)
      setKids((k) => ({ ...k, ...r.kids }))
      setOpen(new Set([ROOT, ...Object.keys(r.kids), ...[...staged].map(parentDn)]))
    } finally {
      setExpanding(false)
    }
  }
  const collapseAll = () => setOpen(new Set([ROOT]))

  const ghostsOf = (dn: string): TreeKid[] => {
    const real = new Set((kids[dn] || []).map((k) => k.dn))
    return [...staged].filter((d) => parentDn(d) === dn && !real.has(d)).map((d) => {
      const [c, v] = splitDn(d)[splitDn(d).length - 1]
      const n = [...staged].filter((x) => parentDn(x) === d).length
      return { dn: d, class: c, id: v, q: null, hasChildren: n > 0, nchildren: n, state: {}, ghost: true } as TreeKid
    })
  }

  const render = (dn: string, depth: number): React.ReactNode => {
    const ghosts = ghostsOf(dn)
    const list = [...(kids[dn] || []), ...ghosts]
    if (!kids[dn] && !ghosts.length) return null
    return list.map((k) => {
      const isOpen = open.has(k.dn)
      // an arrow only when there is something below: real children on the node, or children staged for creation
      const expandable = k.hasChildren || ghostsOf(k.dn).length > 0
      const st = k.state || {}
      const tone = st.operationalState === 'DISABLED' ? 'critical' : st.administrativeState === 'LOCKED' ? 'warning' : st.operationalState === 'ENABLED' ? 'good' : ''
      return (
        <React.Fragment key={k.dn}>
          <div className={`tree-node ${selected === k.dn ? 'sel' : ''} ${k.ghost ? 'ghost' : ''}`} style={{ paddingLeft: depth * 14 + 2 }} onClick={() => { if (!window.getSelection()?.toString()) onSelect(k.dn) }} title={(k.ghost ? `${k.dn}\n(staged for creation, not on the node yet)` : k.dn) + treeDoc(k.class)}>
            <span className={`tw ${isOpen ? 'open' : ''}`} onClick={(e) => { e.stopPropagation(); if (expandable) toggle(k.dn) }}>
              {loadingDn === k.dn ? <span className="spinner" style={{ width: 10, height: 10 }} /> : expandable ? <I.chevron /> : null}
            </span>
            <span className="cls">{k.class}</span>=<span className="id">{k.id}</span>
            {tone && <span className={`dot ${tone}`} title={Object.entries(st).map(([a, b]) => `${a}: ${b}`).join('\n')} />}
            {k.nchildren > 0 && <span className="cnt">{k.nchildren}</span>}
            {k.ghost && <span className="new">new</span>}
          </div>
          {isOpen && render(k.dn, depth + 1)}
        </React.Fragment>
      )
    })
  }

  return (
    <Card className="tree-pane" flush style={{ display: hidden ? 'none' : 'flex', flexDirection: 'column', minHeight: 0 }}>
      <div style={{ padding: 10, borderBottom: '1px solid var(--hairline)' }} className="stack">
        <div className="row nowrap" style={{ gap: 6 }}>
          <div className="grow"><SearchBox value={search} onChange={setSearch} placeholder={mode === 'dn' ? 'Search MOs by DN (regex)' : mode === 'attr' ? 'Search attribute names' : 'Search attribute values'} /></div>
          <button className="btn ghost sm icon" onClick={expandAll} disabled={expanding} title="Expand all: open every MO in the tree" aria-label="Expand all">
            {expanding ? <span className="spinner" style={{ width: 12, height: 12 }} /> : <I.expandAll />}
          </button>
          <button className="btn ghost sm icon" onClick={collapseAll} disabled={open.size <= 1} title="Collapse all" aria-label="Collapse all"><I.collapseAll /></button>
          {onCollapse && <button className="btn ghost sm icon" onClick={onCollapse} title="Collapse the MO tree" aria-label="Collapse the MO tree" aria-expanded={true}><I.chevron style={{ transform: 'rotate(180deg)' }} /></button>}
        </div>
        <div className="btn-group">
          {(['dn', 'attr', 'value'] as const).map((m) => (
            <button key={m} className={`btn sm ${mode === m ? 'on' : ''}`} onClick={() => setMode(m)}>{m === 'dn' ? 'MO name' : m === 'attr' ? 'Attribute' : 'Value'}</button>
          ))}
        </div>
      </div>
      <div className="tree" ref={treeRef}>
        {results ? (
          <>
            <div className="small muted" style={{ padding: '4px 8px' }}>{searching ? 'Searching…' : `${results.length}${results.length >= 500 ? '+' : ''} match(es)`}</div>
            {results.map((r, i) => (
              <div key={i} className={`tree-node ${selected === r.dn ? 'sel' : ''}`} style={{ height: 'auto', padding: '4px 8px', display: 'block', whiteSpace: 'normal' }} onClick={() => onSelect(r.dn)}>
                <div className="mono small" style={{ overflowWrap: 'anywhere' }}>{shortDn(r.dn) || r.dn}</div>
                {r.attr && <div className="small"><span className="attr-name">{r.attr}</span> = <ValueView value={r.value} compact /></div>}
              </div>
            ))}
          </>
        ) : (
          <>
            <div className={`tree-node ${selected === ROOT ? 'sel' : ''}`} onClick={() => onSelect(ROOT)}>
              <span className="tw open"><I.chevron /></span><span className="cls">ManagedElement</span>=<span className="id">1</span>
            </div>
            {render(ROOT, 1)}
            {!kids[ROOT] && <div style={{ padding: 10 }}><Spinner label="Loading tree…" /></div>}
          </>
        )}
      </div>
    </Card>
  )
}

// =================================================================== MO detail
function MoPane({ dn, onSelect, createChain, onStaged }: { dn: string; onSelect: (dn: string) => void; createChain: string[]; onStaged: (dn: string, rest: string[]) => void }) {
  const mom = useMom()
  const cs = useChangeset()
  const confirm = useConfirm()
  const nav = useNavigate()
  const pendingCreate = cs.changes.find((c) => c.op === 'create' && c.dn === dn)
  const { data, error, loading, reload } = useAsync<MoData | null>(() => (pendingCreate ? Promise.resolve(null) : api.get(`/api/mo?${q({ dn })}`)), [dn, !!pendingCreate])
  const [tab, setTab] = useState<'attrs' | 'children' | 'actions' | 'model'>('attrs')
  const [create, setCreate] = useState<string | null>(null)
  const cls = mom.cls(data?.q || mom.classOfDn(dn))
  const parentQ = mom.classOfDn(parentDn(dn))
  const rel = mom.childRels(parentQ).find((r) => r.class === cls?.id)
  const pendingDelete = cs.changes.some((c) => c.op === 'delete' && c.dn === dn)
  const createRels = mom.childRels(cls?.id).filter((r) => r.canCreate)
  // ?create=Class,...: open the create dialog for the first class of the chain
  const want = createChain[0]
  useEffect(() => {
    if (want && cls && createRels.some((r) => r.name === want || r.class === want)) setCreate(want)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want, cls?.id, dn])

  const crumbs = splitDn(dn)
  return (
    <div className="detail-pane">
      <Card flush style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--hairline)' }} className="stack">
          <div className="dn-crumbs">
            {crumbs.map(([c, v], i) => {
              const d = crumbs.slice(0, i + 1).map(([a, b]) => `${a}=${b}`).join(',')
              return (
                <React.Fragment key={i}>
                  {i > 0 && <span className="c">,</span>}
                  <a onClick={() => onSelect(d)}>{c}={v}</a>
                </React.Fragment>
              )
            })}
            <CopyBtn text={dn} />
          </div>
          <div className="row">
            <h2 style={{ fontSize: 17 }}>{cls?.name || crumbs[crumbs.length - 1]?.[0]}</h2>
            {cls && <span className="badge">{cls.mim}</span>}
            {cls?.systemCreated && <span className="badge" title="Created by the system; cannot be created or deleted by an operator">system created</span>}
            {pendingDelete && <span className="badge" style={{ color: 'var(--critical)' }}>Pending delete</span>}
            {pendingCreate && <span className="badge" style={{ color: 'var(--good-ink)' }}>Pending create</span>}
            {data && <span className="small muted">read {fmtTime(data.ts, false)}</span>}
            <span style={{ flex: 1 }} />
            {!pendingCreate && <button className="btn sm" onClick={reload}>{loading ? <span className="spinner" /> : <I.refresh />} Re-read</button>}
            {createRels.length > 0 && <button className="btn sm" onClick={() => setCreate('')}><I.plus /> Create child</button>}
            {pendingCreate && (
              <button className="btn sm danger" onClick={() => {
                // drop this staged create and everything staged below it
                const doomed = cs.changes.map((c, i) => (c.dn === dn || c.dn.startsWith(dn + ',') ? i : -1)).filter((i) => i >= 0)
                for (const i of doomed.reverse()) cs.remove(i)
                onSelect(parentDn(dn))
              }}><I.x /> Unstage create</button>
            )}
            {!pendingCreate && !pendingDelete && rel?.canCreate && rel?.canDelete && dn !== ROOT && (
              <button className="btn sm" title="Rename this create-only MO: recreate it under a new name and repoint every reference, as one atomic change" onClick={() => nav(`/rename?dn=${encodeURIComponent(dn)}`)}><I.edit /> Rename…</button>
            )}
            {!pendingCreate && rel?.canDelete && dn !== ROOT && (
              <button className="btn sm danger" disabled={pendingDelete} onClick={async () => {
                const ok = await confirm({ title: 'Stage MO deletion?', danger: true, confirm: 'Stage delete', body: <div>Stage deletion of <span className="mono">{shortDn(dn)}</span> and everything below it. Nothing changes on the node until you commit the changeset.</div> })
                if (ok) { cs.add({ op: 'delete', dn }); cs.setOpen(true) }
              }}><I.trash /> Delete</button>
            )}
          </div>
          {cls && (cls.deprecated || cls.preliminary || cls.obsolete) && <div className="row" style={{ gap: 6 }}><StatusChips x={cls} />{cls.statusInformation && <span className="small muted">{cls.statusInformation}</span>}</div>}
          {cls?.description ? <Desc text={cls.description} /> : cls && <div className="small doc-none">No description in the model.</div>}
        </div>
        <Tabs value={tab} onChange={setTab} tabs={[
          { id: 'attrs', label: <>Attributes {cls && <span className="badge">{cls.attributes.length}</span>}</> },
          { id: 'children', label: <>Children {data && <span className="badge">{data.children.length}</span>}</> },
          { id: 'actions', label: <>Actions {cls && <span className="badge">{cls.actions.length}</span>}</> },
          { id: 'model', label: 'Model' },
        ]} />
        <div className="detail-scroll">
          {error && !pendingCreate && <div style={{ padding: 14 }}><ErrorBox error={error} onRetry={reload} /></div>}
          {!data && loading && !pendingCreate && <div style={{ padding: 16 }}><Spinner label="Reading MO from node…" /></div>}
          {!cls && mom.loading && <div style={{ padding: 16 }}><Spinner label="Loading model…" /></div>}
          {pendingCreate && cls && tab !== 'model' && <PendingCreate c={pendingCreate} cls={cls} onSelect={onSelect} />}
          {data && cls && tab === 'attrs' && <AttrTable dn={dn} cls={cls} mo={data} />}
          {data && tab === 'children' && <Children mo={data} onSelect={onSelect} />}
          {data && cls && tab === 'actions' && <Actions dn={dn} cls={cls} onDone={reload} />}
          {cls && tab === 'model' && <ModelView cls={cls} />}
        </div>
      </Card>
      {create !== null && cls && (
        <CreateMoDialog parentDn={dn} initial={create || undefined}
          onClose={() => { setCreate(null); if (want) onStaged(dn, []) }}
          onStaged={(newDn) => { setCreate(null); onStaged(newDn, want ? createChain.slice(1) : []) }} />
      )}
    </div>
  )
}

function PendingCreate({ c, cls, onSelect }: { c: Change; cls: ClassDef; onSelect: (dn: string) => void }) {
  const cs = useChangeset()
  const below = cs.changes.filter((x) => x.op === 'create' && x.dn.startsWith(c.dn + ','))
  return (
    <div className="card-body stack">
      <div className="callout"><I.info /><div className="small">This MO is <b>staged for creation</b> and does not exist on the node yet. You can create children under it now; the whole changeset is sent as one NETCONF transaction, parents nested before children.</div></div>
      <h3>Staged attributes</h3>
      {Object.keys(c.attrs || {}).length ? (
        <table className="t compact attr-table">
          <tbody>{Object.entries(c.attrs || {}).map(([k, v]) => {
            const a = cls.attributes.find((x) => x.name === k)
            return <tr key={k}><td className="attr-name" style={{ width: '35%' }}>{k}</td><td className="pending-val"><ValueView value={v} type={a?.type} /></td></tr>
          })}</tbody>
        </table>
      ) : <div className="small muted">Only the key ({cls.key}); every other attribute takes its default.</div>}
      {below.length > 0 && (
        <>
          <h3>Staged below</h3>
          <div className="stack" style={{ gap: 4 }}>{below.map((x) => <a key={x.dn} className="mono small" onClick={() => onSelect(x.dn)}>{x.dn.slice(c.dn.length + 1)}</a>)}</div>
        </>
      )}
    </div>
  )
}

const same = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
// edited right in the cell; structs, sequences and MO references open the full editor in the row
const isInlineKind = (t: TypeDef) => !['struct', 'sequence', 'moRef'].includes(t.kind)
// picking from a list stages at once
const COMMIT_ON_CHANGE = new Set(['enum', 'boolean', 'empty'])
// editors that print their own range / pattern / error line
const OWN_HINT = new Set(['int', 'float', 'string'])

function AttrTable({ dn, cls, mo }: { dn: string; cls: ClassDef; mo: MoData }) {
  const cs = useChangeset()
  const [filter, setFilter] = useState('')
  const [show, setShow] = useState<'all' | 'config' | 'state' | 'set' | 'refs'>('all')
  const [refsUnset, setRefsUnset] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<any>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [picking, setPicking] = useState<AttrDef | null>(null)
  const [showDesc, setShowDescRaw] = useState(() => localStorage.getItem('bbu.attrDesc') !== '0')
  const setShowDesc = (v: boolean) => { localStorage.setItem('bbu.attrDesc', v ? '1' : '0'); setShowDescRaw(v) }
  const [, setSp] = useSearchParams()
  const goTo = (target: string) => setSp({ dn: target })
  const mom = useMom()
  const pending = cs.pending(dn) || {}
  const rx = filter ? new RegExp(filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null
  // attributes that point at other MOs: ref X, ref X[], or a struct with a ref member
  const isRef = (t: TypeDef): boolean => {
    if (t.kind === 'moRef') return true
    if (t.kind === 'sequence' && t.of) return isRef(t.of)
    if (t.kind === 'struct') return !!mom.structDef(t)?.members.some((m) => m.type.kind === 'moRef' || (m.type.kind === 'sequence' && m.type.of?.kind === 'moRef'))
    return false
  }
  const refAttrs = cls.attributes.filter((a) => isRef(a.type) && !a.readOnly && a.name !== 'reservedBy')
  const unsetOf = (a: AttrDef) => { const v = a.name in pending ? pending[a.name] : mo.attributes[a.name]; return v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length) }
  const refUnsetCount = refAttrs.filter(unsetOf).length
  const attrs = cls.attributes.filter((a) => {
    if (rx && !rx.test(a.name) && !(showDesc && rx.test(a.description || ''))) return false
    const v = mo.attributes[a.name]
    if (show === 'refs') return refAttrs.includes(a) && (!refsUnset || unsetOf(a))
    if (show === 'config') return !a.readOnly
    if (show === 'state') return !!a.readOnly
    if (show === 'set') return v !== null && v !== undefined && !(Array.isArray(v) && !v.length)
    return true
  })
  const editableOf = (a: AttrDef) => !a.readOnly && !a.key && !a.restricted
  const editable = attrs.filter(editableOf)
  const startEdit = (a: AttrDef) => {
    // a single MO reference is chosen in the visual picker
    if (a.type.kind === 'moRef') { setPicking(a); return }
    setEditing(a.name)
    const cur = a.name in pending ? pending[a.name] : mo.attributes[a.name]
    setDraft(cur === undefined ? null : JSON.parse(JSON.stringify(cur)))
  }
  // stage `v` for `a` (or drop the staged change when it equals the node's value); false when invalid
  const commit = (a: AttrDef, v: any): boolean => {
    if (validate(openBounds(a.type), v, a.isNillable !== false && !a.mandatory)) return false
    if (same(v, mo.attributes[a.name])) cs.removeAttr(dn, a.name)
    else if (!same(v, pending[a.name])) cs.setAttr(dn, a.name, v)
    setEditing(null)
    return true
  }
  const stage = (a: AttrDef) => { commit(a, draft) }
  const refocus = (name: string) => requestAnimationFrame(() => (document.querySelector(`[data-attr-cell="${CSS.escape(name)}"]`) as HTMLElement | null)?.focus())
  const move = (a: AttrDef, dir: 1 | -1) => {
    const i = editable.findIndex((x) => x.name === a.name)
    const nx = editable[i + dir]
    if (nx) startEdit(nx)
    else refocus(a.name)
  }
  const cancel = (a: AttrDef) => { setEditing(null); refocus(a.name) }
  const nPending = Object.keys(pending).length
  return (
    <div>
      <div className="row" style={{ padding: '10px 14px', position: 'sticky', top: 0, background: 'var(--surface-2)', zIndex: 2, borderBottom: '1px solid var(--hairline)' }}>
        <div style={{ width: 260 }}><SearchBox value={filter} onChange={setFilter} placeholder="Filter attributes" /></div>
        <div className="btn-group">
          {(['all', 'config', 'state', 'set', 'refs'] as const).map((s) => (
            <button key={s} className={`btn sm ${show === s ? 'on' : ''}`} onClick={() => setShow(s)} aria-pressed={show === s}
              title={s === 'refs' ? 'Settings that point at another MO (ref ManagedObject and other references)' : undefined}>
              {s === 'all' ? 'All' : s === 'config' ? 'Configurable' : s === 'state' ? 'Read-only' : s === 'set' ? 'Has value' : <>References <span className="badge">{refAttrs.length}</span></>}
            </button>
          ))}
        </div>
        {show === 'refs' && (
          <label className="row nowrap small" style={{ gap: 6, color: 'var(--ink-2)', cursor: 'pointer' }}>
            <input type="checkbox" checked={refsUnset} onChange={(e) => setRefsUnset(e.target.checked)} /> Unassigned only{refUnsetCount > 0 && <span className="muted">({refUnsetCount})</span>}
          </label>
        )}
        {nPending > 0 && <span className="small" style={{ color: 'var(--warning)' }}>{nPending} staged change{nPending > 1 ? 's' : ''} on this MO</span>}
        <span className="spacer" />
        <label className="row nowrap small" style={{ gap: 6, color: 'var(--ink-2)', cursor: 'pointer' }} title="Show each attribute's model description under its name (hover a name for the full documentation)">
          <input type="checkbox" checked={showDesc} onChange={(e) => setShowDesc(e.target.checked)} /> Descriptions
        </label>
      </div>
      {picking && (
        <MoPicker refCls={picking.type.ref} ctx={{ ownerDn: dn, ownerCls: cls.id, attr: picking.name, desc: picking.description }}
          value={(picking.name in pending ? pending[picking.name] : mo.attributes[picking.name]) ?? null}
          nillable={!picking.mandatory}
          onPick={(v) => commit(picking, v)}
          onClose={() => { const n = picking.name; setPicking(null); refocus(n) }} />
      )}
      <table className="t attr-table">
        <colgroup><col className="c-name" /><col /><col className="c-type" /><col className="c-flags" /></colgroup>
        <thead><tr><th>Attribute</th><th>Value</th><th className="type-td">Type</th><th className="flags-td" /></tr></thead>
        <tbody>
          {attrs.map((a) => {
            const v = mo.attributes[a.name]
            const isPending = a.name in pending
            const canEdit = editableOf(a)
            const isEditing = editing === a.name
            const inline = isInlineKind(a.type)
            const err = isEditing ? validate(openBounds(a.type), draft, a.isNillable !== false && !a.mandatory) : null
            return (
              <React.Fragment key={a.name}>
                <tr className={`${isPending ? 'changed-row' : ''}${showDesc ? ' has-desc' : ''}`}>
                  <td>
                    <AttrName a={a} cls={cls} value={isPending ? pending[a.name] : v}>
                      <a className={`attr-name ${a.readOnly ? 'ro' : ''}`} style={{ cursor: 'pointer', color: undefined }} aria-expanded={expanded === a.name}
                        onClick={() => setExpanded(expanded === a.name ? null : a.name)}>{a.name}</a>
                    </AttrName>
                    <Flags a={a} />
                    <StatusChips x={a} />
                    {rulesFor(cls, a.name).length > 0 && <span className="rule-mark" title={rulesFor(cls, a.name).map((r) => '• ' + r.text).join('\n')}><I.lock />{rulesFor(cls, a.name).length}</span>}
                  </td>
                  <td className={`val-cell ${canEdit && !isEditing ? 'editable' : ''} ${isEditing ? 'is-editing' : ''}`} colSpan={isEditing ? 2 : 1}
                    data-attr-cell={a.name}
                    tabIndex={canEdit && !isEditing ? 0 : undefined}
                    role={canEdit && !isEditing ? 'button' : undefined}
                    aria-label={canEdit && !isEditing ? `Edit ${a.name}` : undefined}
                    title={canEdit && !isEditing ? 'Click to edit' : undefined}
                    onClickCapture={canEdit && !isEditing ? (e) => {
                      // in an editable cell a click on a referenced DN edits the value (the arrow button navigates)
                      const t = e.target as HTMLElement
                      if (t.closest('button')) return
                      if (t.closest('.ref')) { e.stopPropagation(); e.preventDefault(); startEdit(a) }
                    } : undefined}
                    onClick={canEdit && !isEditing ? (e) => {
                      // selecting text to copy does not open the editor
                      if ((e.target as HTMLElement).closest('a, button')) return
                      if (window.getSelection()?.toString()) return
                      startEdit(a)
                    } : undefined}
                    onKeyDown={canEdit && !isEditing ? (e) => { if (e.key === 'Enter' || e.key === 'F2' || e.key === ' ') { e.preventDefault(); startEdit(a) } } : undefined}>
                    <div className="val-box">
                    {isEditing && inline ? (
                      <div className="inline-ed"
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(a) }
                          else if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement && e.shiftKey)) { e.preventDefault(); commit(a, draft) }
                          else if (e.key === 'Tab') { e.preventDefault(); if (commit(a, draft)) move(a, e.shiftKey ? -1 : 1) }
                        }}
                        onBlur={(e) => {
                          // leaving the editor stages a valid change; an invalid draft is dropped (nothing is staged)
                          if (e.currentTarget.contains(e.relatedTarget as Node)) return
                          if (!commit(a, draft)) setEditing(null)
                        }}>
                        <ValueEditor type={openBounds(a.type)} value={draft} autoFocus nillable={!a.mandatory}
                          onChange={(v) => { setDraft(v); if (COMMIT_ON_CHANGE.has(a.type.kind)) commit(a, v) }} />
                        <div className="inline-ed-hint">
                          {err && !OWN_HINT.has(a.type.kind) ? <span className="err">{err}</span> : <span><kbd>Enter</kbd> stage · <kbd>Esc</kbd> cancel · <kbd>Tab</kbd> next</span>}
                          {!a.mandatory && draft !== null && draft !== undefined && (
                            <button className="btn ghost sm" onMouseDown={(e) => e.preventDefault()} onClick={() => commit(a, null)}>Unset</button>
                          )}
                        </div>
                      </div>
                    ) : isEditing ? (
                      <div className="stack" style={{ gap: 8 }} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(a) } }}>
                        <RefCtx.Provider value={{ ownerDn: dn, ownerCls: cls.id, attr: a.name, desc: a.description }}>
                          <ValueEditor type={openBounds(a.type)} value={draft} autoFocus nillable={!a.mandatory} onChange={setDraft} />
                        </RefCtx.Provider>
                        <div className="row">
                          <button className="btn sm primary" disabled={!!err} onClick={() => stage(a)}><I.check /> Stage</button>
                          {!a.mandatory && a.type.kind !== 'sequence' && <button className="btn sm" onClick={() => setDraft(null)}>Set unset</button>}
                          {a.type.kind === 'sequence' && <button className="btn sm" onClick={() => setDraft([])}>Clear list</button>}
                          <button className="btn sm ghost" onClick={() => cancel(a)}>Cancel</button>
                          {err && <span className="small" style={{ color: 'var(--critical-ink)' }}>{err}</span>}
                        </div>
                      </div>
                    ) : isPending ? (
                      <div className="stack" style={{ gap: 2 }}>
                        <div className="pending-val"><ValueView value={pending[a.name]} type={a.type} /></div>
                        <div className="small faint" style={{ textDecoration: 'line-through' }}><ValueView value={v} type={a.type} compact /></div>
                      </div>
                    ) : (
                      ['administrativeState', 'operationalState', 'availabilityStatus'].includes(a.name) ? <State v={v} /> : <ValueView value={v} type={a.type} />
                    )}
                    {a.type.kind === 'moRef' && !isEditing && typeof (isPending ? pending[a.name] : v) === 'string' && (
                      <button className="btn ghost sm icon ref-go" title="Go to the referenced MO" aria-label={`Go to ${isPending ? pending[a.name] : v}`}
                        onClick={(e) => { e.stopPropagation(); goTo(isPending ? pending[a.name] : v) }}><I.external /></button>
                    )}
                    {canEdit && !isEditing && <I.edit className="ed-affordance" aria-hidden="true" />}
                    </div>
                  </td>
                  {!isEditing && <td className="small muted mono type-td"><span className="type-cell" title={`${typeLabel(a.type)}${a.type.unit ? ` (${a.type.unit})` : ''}${a.type.derived ? `\n${a.type.derived}` : ''}`}>{typeLabel(a.type)}{a.type.unit ? ` (${a.type.unit})` : ''}</span></td>}
                  <td className="right nowrap flags-td">
                    {isPending && !isEditing && <button className="btn ghost sm icon" title="Revert staged change" aria-label={`Revert ${a.name}`} onClick={() => cs.removeAttr(dn, a.name)}><I.undo /></button>}
                    {a.restricted && !a.readOnly && <span className="faint small create-only" title="Restricted attributes can only be given at creation">create-only</span>}
                  </td>
                </tr>
                {showDesc && expanded !== a.name && (
                  <tr className={`attr-desc-row${isPending ? ' changed-row' : ''}`}>
                    <td colSpan={4}>
                      {a.description ? <DocText text={a.description} /> : <span className="doc-none">No description in the model.</span>}
                    </td>
                  </tr>
                )}
                {expanded === a.name && (
                  <tr>
                    <td colSpan={4} style={{ background: 'var(--surface-1)' }}>
                      <AttrDocCard a={a} cls={cls} value={isPending ? pending[a.name] : v} />
                    </td>
                  </tr>
                )}
              </React.Fragment>
            )
          })}
        </tbody>
      </table>
      {!attrs.length && <Empty>No attributes match</Empty>}
    </div>
  )
}

function Children({ mo, onSelect }: { mo: MoData; onSelect: (dn: string) => void }) {
  const mom = useMom()
  if (!mo.children.length) return <Empty>No child MOs</Empty>
  return (
    <table className="t">
      <thead><tr><th>Class</th><th>Id</th><th>What it is</th></tr></thead>
      <tbody>
        {mo.children.map((c) => {
          const d = `${mo.dn},${c.class}=${c.id}`
          const cd = mom.cls(mom.classOfDn(d) || c.class)
          return <tr key={d} className="clickable" onClick={() => onSelect(d)}>
            <td><ClassName q={cd?.id || c.class}>{c.class}</ClassName></td>
            <td className="mono" style={{ color: 'var(--accent-ink)' }}>{c.id}</td>
            <td className="small muted" style={{ maxWidth: 620 }}>{summary(cd?.description, 200)}</td>
          </tr>
        })}
      </tbody>
    </table>
  )
}

function Actions({ dn, cls, onDone }: { dn: string; cls: ClassDef; onDone: () => void }) {
  const [open, setOpen] = useState<string | null>(null)
  if (!cls.actions.length) return <Empty>This class has no actions</Empty>
  return (
    <div>
      <table className="t">
        <thead><tr><th>Action</th><th>Parameters</th><th>Description</th><th /></tr></thead>
        <tbody>
          {cls.actions.map((a) => (
            <tr key={a.name}>
              <td className="attr-name">{a.name} <StatusChips x={a} /></td>
              <td className="small mono">{a.params.map((p) => `${p.name}: ${typeLabel(p.type)}`).join(', ') || '—'}</td>
              <td className="small" style={{ maxWidth: 560 }}><DocText text={a.description} clamp={220} />{a.disturbances && <div style={{ color: 'var(--warning)' }}><I.alertTri style={{ width: 12, height: 12, verticalAlign: -2 }} /> {summary(a.disturbances, 200)}</div>}</td>
              <td className="right"><button className="btn sm" onClick={() => setOpen(a.name)}><I.zap /> Run…</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && <ActionDialog dn={dn} cls={cls.id} action={open} onClose={() => setOpen(null)} onDone={onDone} />}
    </div>
  )
}

function ModelView({ cls }: { cls: ClassDef }) {
  const mom = useMom()
  const kids = mom.childRels(cls.id)
  const parents = mom.mom?.parents[cls.id] || []
  return (
    <div className="card-body stack">
      <div className="kv">
        <dt>Class</dt><dd className="mono">{cls.id}</dd>
        <dt>MIM</dt><dd>{cls.mim} {mom.mom?.mims[cls.mim] && <span className="muted">v{mom.mom.mims[cls.mim].version}.{mom.mom.mims[cls.mim].release}.{mom.mom.mims[cls.mim].correction}</span>}</dd>
        <dt>Key attribute</dt><dd className="mono">{cls.key}</dd>
        <dt>Parents</dt><dd className="mono">{parents.join(', ') || '—'}</dd>
        <dt>Coverage</dt><dd><Link to={`/coverage?cls=${encodeURIComponent(cls.id)}`}>Class documentation, containment paths and where to create it</Link></dd>
      </div>
      <div className="model-doc"><ClassDocCard cls={cls} /></div>
      <h3>Contained classes</h3>
      {kids.length ? (
        <table className="t compact">
          <thead><tr><th>Class</th><th>What it is</th><th className="num">Min</th><th className="num">Max</th><th>Create</th><th>Delete</th></tr></thead>
          <tbody>{kids.map((k) => <tr key={k.class}><td className="mono"><ClassName q={k.class}>{k.name}</ClassName></td><td className="small muted">{summary(mom.cls(k.class)?.description, 160)}</td><td className="num">{k.min}</td><td className="num">{k.max ?? '∞'}</td><td>{k.canCreate ? 'yes' : 'no'}</td><td>{k.canDelete ? 'yes' : 'no'}</td></tr>)}</tbody>
        </table>
      ) : <div className="muted small">none</div>}
    </div>
  )
}
