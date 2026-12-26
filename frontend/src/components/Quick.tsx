import React, { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, Change, Row } from '../api'
import { I } from '../icons'
import { errText, shortDn, useChangeset, useToast } from '../store'
import { Card, Tabs, useConfirm } from './ui'
import { ActionButtons, Col, MoTable } from './Mo'

/** Commit a small changeset immediately (with confirmation); journaled and undoable. */
export function useQuickCommit() {
  const confirm = useConfirm()
  const toast = useToast()
  return async (changes: Change[], title: string, body?: React.ReactNode, danger = true) => {
    const ok = await confirm({
      title, danger, confirm: 'Apply now',
      body: <div className="stack">{body}<div className="small muted">Applied immediately as one NETCONF transaction; journaled and undoable from History.</div></div>,
    })
    if (!ok) return false
    try {
      const r = await api.post('/api/config/commit', { changes, comment: title })
      if (r.warning) toast.push('error', `${title}: applied (journal #${r.journal}), but: ${r.warning}`)
      else toast.push('ok', `${title}: applied (journal #${r.journal})`)
      return true
    } catch (e) {
      toast.push('error', `${title}: ${errText(e)}`)
      return false
    }
  }
}

export function LockButtons({ row, reload }: { row: Row; reload: () => void }) {
  const commit = useQuickCommit()
  const adm = row.attributes.administrativeState
  if (adm === undefined) return null
  const set = async (v: string) => {
    const ok = await commit([{ op: 'set', dn: row.dn, attrs: { administrativeState: v } }], `${v === 'LOCKED' ? 'Lock' : v === 'SHUTTINGDOWN' ? 'Soft-lock' : 'Unlock'} ${shortDn(row.dn)}`,
      v !== 'UNLOCKED' ? <div className="callout danger"><I.alertOct style={{ color: 'var(--critical)' }} /><div>Locking takes this resource out of service. Traffic carried by it is dropped.</div></div> : undefined, v !== 'UNLOCKED')
    if (ok) setTimeout(reload, 800)
  }
  return (
    <span className="row nowrap" style={{ justifyContent: 'flex-end' }}>
      {adm !== 'LOCKED' && <button className="btn sm" onClick={() => set('LOCKED')}><I.lock /> Lock</button>}
      {adm !== 'UNLOCKED' && <button className="btn sm" onClick={() => set('UNLOCKED')}><I.unlock /> Unlock</button>}
    </span>
  )
}

export type TableSpec = { cls: string; title?: string; cols: Col[]; lock?: boolean; actions?: string[] | boolean; note?: React.ReactNode }

export function TablesPage({ title, sub, tabs }: { title: string; sub: string; tabs: { id: string; label: string; tables: TableSpec[]; extra?: React.ReactNode }[] }) {
  const [sp, setSp] = useSearchParams()
  const tab = sp.get('tab') || tabs[0].id
  const cur = tabs.find((t) => t.id === tab) || tabs[0]
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>{title}</h1><div className="sub">{sub}</div></div>
      </div>
      <Card flush style={{ marginBottom: 14 }}>
        <Tabs value={cur.id} onChange={(t) => setSp({ tab: t })} tabs={tabs.map((t) => ({ id: t.id, label: t.label }))} />
      </Card>
      <div className="stack">
        {cur.extra}
        {cur.tables.map((t) => (
          <div key={t.cls + (t.title || '')} className="stack" style={{ gap: 6 }}>
            {t.note}
            <MoTable cls={t.cls} title={t.title || t.cls} cols={t.cols}
              rowActions={t.lock || t.actions ? (r, reload) => (
                <span className="row nowrap" style={{ justifyContent: 'flex-end' }}>
                  {t.actions && <ActionButtons dn={r.dn} only={Array.isArray(t.actions) ? t.actions : undefined} onDone={reload} />}
                  {t.lock && <LockButtons row={r} reload={reload} />}
                </span>
              ) : undefined} />
          </div>
        ))}
      </div>
    </div>
  )
}

export function StageButton({ change, label }: { change: Change; label: string }) {
  const cs = useChangeset()
  return <button className="btn sm" onClick={() => { cs.add(change); cs.setOpen(true) }}>{label}</button>
}
