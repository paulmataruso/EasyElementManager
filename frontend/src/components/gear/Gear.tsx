// Pictures of the node's hardware units (FieldReplaceableUnit, HwItem, SfpModule rows).
//
// Lookup order for one unit (first hit wins):
//   1. a photo the user put on this installation: GET /api/gear-images/<key>, for each key of gearFor(...).keys
//      in order (product-name slug, model slug, family). Which keys exist comes from one GET /api/gear-images
//      per page load (see useGearIndex); a missing endpoint simply means "no user photos".
//   2. the bundled, freely licensed photo of the unit's family (./photos.ts, credits in ./CREDITS.md)
//   3. a neutral silhouette of the family (clearly a symbol, not a photo)
// The picture is decorative (alt=""): the product name is always shown as text next to it.
import React, { useEffect, useReducer, useState } from 'react'
import { api, withDevice } from '../../api'
import { BUNDLED, BundledPhoto, creditText } from './photos'
import '../../styles/gear.css'

export type GearFamily =
  | 'baseband' | 'radio' | 'air' | 'iru' | 'dot' | 'sup' | 'power' | 'fan' | 'battery' | 'climate' | 'sfp' | 'cabinet' | 'unit'

export const FAMILY_LABEL: Record<GearFamily, string> = {
  baseband: 'Baseband', radio: 'Radio', air: 'AIR (antenna-integrated radio)', iru: 'Indoor radio unit', dot: 'Radio Dot',
  sup: 'Support unit', power: 'Power unit', fan: 'Fan unit', battery: 'Battery', climate: 'Climate unit', sfp: 'SFP module', cabinet: 'Cabinet / subrack', unit: 'Hardware unit',
}

// productName patterns, checked in order (Radio Dot and IRU before the generic "Radio ...")
const BY_NAME: [RegExp, GearFamily][] = [
  [/^(baseband|bb)\s*\d|^du[slw]\s*\d|^digital unit/i, 'baseband'],
  [/^air\s*\d/i, 'air'],
  [/^iru\b/i, 'iru'],
  [/^rd\s*\d|^radio dot\b|\bradio dot\b|^dot\b/i, 'dot'],
  [/^(radio|rrus?|rrul|mrrus|rus|ru|rrh|streetmacro)\s*\d|^radio\b|^remote radio/i, 'radio'],
  [/^(sup|scu|sau|sdu|aux|alarm)\b/i, 'sup'],
  [/^(psu|pdu|bfu|pcu|pfu|prm|power)\b|power supply/i, 'power'],
  [/^fan\b|^fu\s*\d|\bfan unit\b/i, 'fan'],
  [/^batt|\bbattery\b/i, 'battery'],
  [/^(climate|hex|heat exchanger|cooling)\b/i, 'climate'],
  [/sfp|qsfp|transceiver module/i, 'sfp'],
  [/^rbs\s?\d|^cabinet\b|^subrack\b/i, 'cabinet'],
]
// product-number prefixes (after stripping a leading "1/" and spaces): Ericsson's numbering by product type
const BY_NUMBER: [RegExp, GearFamily][] = [
  [/^KDU/i, 'baseband'],
  [/^KRD/i, 'air'],
  [/^KRY/i, 'dot'],
  [/^KRC/i, 'radio'],
  [/^BFL/i, 'sup'],
  [/^BML/i, 'power'],
  [/^RDH/i, 'sfp'],
]
const BY_CLASS: Record<string, GearFamily> = {
  SfpModule: 'sfp', Fan: 'fan', PowerSupply: 'power', Battery: 'battery', BatteryBackup: 'battery', Climate: 'climate', PowerDistribution: 'power', Cabinet: 'cabinet',
}

/** "Radio 2208 B48" -> "radio-2208-b48": the key a user photo of exactly this product is stored under. */
export function gearSlug(s: string) {
  return s.toLowerCase().replace(/\(.*?\)/g, ' ').normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}
const BAND = /^b\d+[a-z]?([/+]b?\d+[a-z]?)*$/i

export type Gear = {
  family: GearFamily
  /** user-photo keys, most specific first: product-name slug, model slug (band suffix dropped), family */
  keys: string[]
  label: string
}

/** Which kind of unit this is, and the keys its pictures are looked up under. */
export function gearFor(productName?: string | null, productNumber?: string | null, className?: string | null): Gear {
  const name = (productName || '').trim()
  const num = (productNumber || '').replace(/^\d+\//, '').replace(/\s+/g, '')
  const family: GearFamily =
    BY_NAME.find(([re]) => re.test(name))?.[1] ??
    (className ? BY_CLASS[className] : undefined) ??
    BY_NUMBER.find(([re]) => re.test(num))?.[1] ??
    'unit'
  const keys: string[] = []
  const full = gearSlug(name)
  if (full) keys.push(full)
  const words = name.replace(/\(.*?\)/g, ' ').trim().split(/\s+/)
  while (words.length > 1 && BAND.test(words[words.length - 1])) words.pop()
  const model = gearSlug(words.join(' '))
  if (model && !keys.includes(model)) keys.push(model)
  if (!keys.includes(family)) keys.push(family)
  return { family, keys, label: FAMILY_LABEL[family] }
}

// ------------------------------------------------------------------ user photos index (one request per page load)
type GearIndex = Record<string, string>
let indexValue: GearIndex | null = null
let indexPromise: Promise<GearIndex> | null = null
const listeners = new Set<() => void>()

/** Accepts ["radio", ...], {"radio": <version>, ...}, {images: {...}} or {keys: [...]} from GET /api/gear-images. */
function normalizeIndex(d: any): GearIndex {
  const src = d && typeof d === 'object' && !Array.isArray(d) ? (d.images ?? d.keys ?? d) : d
  const out: GearIndex = {}
  if (Array.isArray(src)) src.forEach((k) => { if (typeof k === 'string') out[k] = '' })
  else if (src && typeof src === 'object') Object.entries(src).forEach(([k, v]) => { out[k] = v == null || typeof v === 'object' ? '' : String(v) })
  return out
}

function loadIndex() {
  if (!indexPromise) {
    indexPromise = api.get<any>('/api/gear-images').then(normalizeIndex).catch(() => ({} as GearIndex)).then((v) => {
      indexValue = v
      listeners.forEach((f) => f())
      return v
    })
  }
  return indexPromise
}

/** Re-read the user photos index (call after an upload or delete); every mounted picture follows. */
export function refreshGearImages() {
  indexPromise = null
  return loadIndex()
}

/** The user photos index, or null while it loads. */
export function useGearIndex() {
  const [, tick] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    listeners.add(tick)
    loadIndex()
    return () => { listeners.delete(tick) }
  }, [])
  return indexValue
}

/** The picture a unit gets: a user photo, the bundled family photo, or none (silhouette). */
export function gearSource(g: Gear, index: GearIndex | null, failed: Set<string>):
  { kind: 'user'; src: string; key: string } | { kind: 'bundled'; src: string; photo: BundledPhoto } | { kind: 'none' } {
  if (index) {
    for (const k of g.keys) {
      if (!(k in index)) continue
      const src = withDevice(`/api/gear-images/${encodeURIComponent(k)}${index[k] ? `?v=${encodeURIComponent(index[k])}` : ''}`)
      if (!failed.has(src)) return { kind: 'user', src, key: k }
    }
  }
  const b = BUNDLED[g.family]
  if (b && (!b.models || b.models.test(g.keys[0] || '')) && !failed.has(b.src)) return { kind: 'bundled', src: b.src, photo: b }
  return { kind: 'none' }
}

// ------------------------------------------------------------------ the picture
export type GearPicProps = {
  name?: string | null
  number?: string | null
  cls?: string | null
  size?: 'sm' | 'lg'
  className?: string
}

export function GearPic({ name, number, cls, size = 'sm', className }: GearPicProps) {
  const g = gearFor(name, number, cls)
  const index = useGearIndex()
  const [failed, setFailed] = useState<Set<string>>(() => new Set())
  const s = gearSource(g, index, failed)
  const title = s.kind === 'user' ? `${name || g.label}: your photo`
    : s.kind === 'bundled' ? `${s.photo.shows}. Photo: ${creditText(s.photo)}`
    : g.label
  return (
    <span className={`gear gear-${size} gear-fam-${g.family} ${s.kind === 'none' ? 'is-symbol' : 'is-photo'} ${className || ''}`} title={index ? title : undefined}>
      {index === null ? null
        : s.kind === 'none' ? <GearSymbol family={g.family} />
        : <img key={s.src} src={s.src} alt="" loading="lazy" decoding="async" draggable={false}
            onError={() => setFailed((f) => new Set(f).add(s.src))} />}
    </span>
  )
}

/** Neutral silhouette of a family: the last resort, clearly a symbol (currentColor, no photo look). */
export function GearSymbol({ family }: { family: GearFamily }) {
  return (
    <svg viewBox="0 0 48 36" aria-hidden="true" focusable="false" className="gear-symbol">
      {SYMBOLS[family] ?? SYMBOLS.unit}
    </svg>
  )
}

const ports = (x: number, y: number, n: number, w: number, h: number, gap: number) =>
  Array.from({ length: n }, (_, i) => <rect key={i} className="d" x={x + i * (w + gap)} y={y} width={w} height={h} rx="0.6" />)

const SYMBOLS: Record<GearFamily, React.ReactNode> = {
  baseband: <>
    <rect className="b" x="3" y="12" width="42" height="12" rx="1.5" />
    {ports(7, 16, 6, 3.2, 3.2, 1.4)}
    <circle className="d" cx="38" cy="18" r="1" /><circle className="d" cx="41" cy="18" r="1" />
  </>,
  radio: <>
    <rect className="b" x="14" y="4" width="20" height="25" rx="2" />
    <path className="l" d="M18 8v17M22 8v17M26 8v17M30 8v17" />
    <path className="l" d="M18 29v3M22 29v3M26 29v3M30 29v3" />
  </>,
  air: <>
    <rect className="b" x="16" y="2" width="16" height="30" rx="2" />
    <path className="l" d="M20 6h8M20 28h8" />
    <path className="l" d="M21 32v2M27 32v2" />
  </>,
  iru: <>
    <rect className="b" x="3" y="11" width="42" height="14" rx="1.5" />
    {ports(6, 15.5, 7, 3, 3.6, 1.6)}
    <circle className="d" cx="41" cy="18" r="1" />
  </>,
  dot: <>
    <circle className="b" cx="24" cy="18" r="11" />
    <circle className="l" cx="24" cy="18" r="6.5" />
    <circle className="d" cx="24" cy="18" r="1.4" />
  </>,
  sup: <>
    <rect className="b" x="11" y="9" width="26" height="18" rx="2" />
    <path className="l" d="M15 14h10M15 18h10M15 22h10" />
    <circle className="d" cx="31" cy="14" r="1.2" /><circle className="d" cx="31" cy="18" r="1.2" />
  </>,
  power: <>
    <rect className="b" x="11" y="8" width="26" height="20" rx="2" />
    <path className="l" d="M25.5 11.5l-5 7h4.5l-2 6 5-7.5H23.5z" />
  </>,
  fan: <>
    <rect className="b" x="12" y="6" width="24" height="24" rx="3" />
    <circle className="l" cx="24" cy="18" r="8.5" />
    <path className="l" d="M24 18c0-4 2-6 4-6M24 18c3.5 2 4.5 4.6 3.5 6.3M24 18c-3.5 2-6.2 1.6-7.2-.2" />
  </>,
  battery: <>
    <rect className="b" x="9" y="11" width="27" height="14" rx="1.5" />
    <rect className="d" x="36" y="15" width="3" height="6" rx="0.6" />
    <path className="l" d="M14 18h5M16.5 15.5v5M27 18h5" />
  </>,
  climate: <>
    <rect className="b" x="11" y="8" width="26" height="20" rx="2" />
    <path className="l" d="M16 14c2-2 4 2 6 0s4 2 6 0 4 2 4 0M16 19c2-2 4 2 6 0s4 2 6 0 4 2 4 0M16 24c2-2 4 2 6 0s4 2 6 0" />
  </>,
  sfp: <>
    <rect className="b" x="7" y="14" width="28" height="8" rx="1" />
    <rect className="d" x="35" y="15.5" width="6" height="5" rx="0.6" />
    <path className="l" d="M11 18h14" />
  </>,
  cabinet: <>
    <rect className="b" x="12" y="3" width="24" height="30" rx="1.5" />
    <path className="l" d="M15 9h18M15 15h18M15 21h18M15 27h18" />
  </>,
  unit: <>
    <rect className="b" x="10" y="8" width="28" height="20" rx="2" />
    <circle className="d" cx="33" cy="13" r="1.2" />
    <path className="l" d="M15 23h12" />
  </>,
}
