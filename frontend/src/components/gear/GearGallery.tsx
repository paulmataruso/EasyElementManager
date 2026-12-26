// Equipment page: one card per field-replaceable unit with a larger picture, product data and state.
import React, { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, Row, withDevice } from '../../api'
import { errText, useToast } from '../../store'
import { Card, ErrorBox, Spinner, State, useAsync } from '../ui'
import { Gear, GearPic, gearFor, gearSource, refreshGearImages, useGearIndex } from './Gear'

const idOf = (dn: string) => dn.split(',').slice(-1)[0].split('=')[1]
const NO_FAIL = new Set<string>()

export default function GearGallery() {
  const frus = useAsync(() => api.get<Row[]>('/api/table?cls=FieldReplaceableUnit&attrs=operationalState,productData'), [])
  const index = useGearIndex()
  const rows = frus.data || []
  return (
    <Card title="Units" meta={frus.data ? `${rows.length} field-replaceable unit${rows.length === 1 ? '' : 's'}` : undefined}>
      {frus.error ? <ErrorBox error={String(frus.error)} onRetry={frus.reload} />
        : !frus.data ? <Spinner />
        : !rows.length ? <div className="faint small">No field-replaceable units</div>
        : (
          <div className="gear-gallery">
            {rows.map((f) => {
              const p = f.attributes.productData || {}
              const g = gearFor(p.productName, p.productNumber, 'FieldReplaceableUnit')
              const s = gearSource(g, index, NO_FAIL)
              return (
                <div key={f.dn} className="gear-card">
                  <Link to={`/config?dn=${encodeURIComponent(f.dn)}`} className="gc-main" title={`Open ${idOf(f.dn)} in Configuration`}>
                    <GearPic name={p.productName} number={p.productNumber} cls="FieldReplaceableUnit" size="lg" />
                    <span className="gc-text">
                      <span className="gc-id">{idOf(f.dn)}</span>
                      <span className="gc-name">{p.productName || <span className="faint">Unknown product</span>}</span>
                      <span className="gc-num">{[p.productNumber, p.productRevision].filter(Boolean).join(' ') || '—'}</span>
                    </span>
                    <State v={f.attributes.operationalState} />
                  </Link>
                  <PhotoControls g={g} name={p.productName} userKey={s.kind === 'user' ? s.key : null} />
                  <span className="gc-credit">
                    {index === null ? '\u00a0'
                      : s.kind === 'user' ? 'Your photo'
                      : s.kind === 'bundled' ? <>{s.photo.shows}. Photo {s.photo.author},{' '}
                          <a href={s.photo.licenseUrl} target="_blank" rel="noreferrer noopener">{s.photo.license}</a>,{' '}
                          <a href={s.photo.source} target="_blank" rel="noreferrer noopener">Wikimedia Commons</a></>
                      : `${g.label}: no photo yet`}
                  </span>
                </div>
              )
            })}
          </div>
        )}
    </Card>
  )
}

/** Put a photo of this product on this installation (stored in the data folder, not in the repository). */
function PhotoControls({ g, name, userKey }: { g: Gear; name?: string; userKey: string | null }) {
  const ref = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const key = g.keys[0]
  if (!key) return null
  const upload = async (f: File) => {
    setBusy(true)
    try {
      const fd = new FormData()
      fd.append('file', f)
      const r = await fetch(withDevice(`/api/gear-images/${encodeURIComponent(key)}`), { method: 'POST', body: fd, credentials: 'same-origin' })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.detail || j.error || r.statusText)
      refreshGearImages()
      toast.push('ok', `Photo saved for ${name || key}`)
    } catch (e) { toast.push('error', `Photo not saved: ${errText(e)}`) } finally { setBusy(false) }
  }
  const remove = async () => {
    if (!userKey) return
    setBusy(true)
    try { await api.del(`/api/gear-images/${encodeURIComponent(userKey)}`); refreshGearImages() }
    catch (e) { toast.push('error', errText(e)) } finally { setBusy(false) }
  }
  return (
    <span className="gc-photo">
      <input ref={ref} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = '' }} />
      <button className="btn ghost sm" disabled={busy} onClick={() => ref.current?.click()} title={`PNG, JPEG or WebP, up to 5 MB. Used for every ${name || key} on every device.`}>
        {busy ? <span className="spinner" /> : null}{userKey ? 'Replace photo' : 'Add photo'}
      </button>
      {userKey && <button className="btn ghost sm" disabled={busy} onClick={remove}>Remove</button>}
    </span>
  )
}
