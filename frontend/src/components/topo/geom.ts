// Shared geometry for the topology layouts: text measurement, card sizes, and the Lay contract every layout
// variant returns. The renderer (Topology.tsx) draws a Lay; a variant only decides where things go.
import { Tone, Alarms, GNode, GEdge, Graph, RANK, worst, uniq, KIND, VLink, View, ROW_RANK, buildView, GROUP_AT, GROUP_MIN, GROUP_SHOW, groupCells } from './model'

// ---------------------------------------------------------------- layout
// Text measurement for the card header (label + tag), so cell cards can ask for the width they need.
export let measureCtx: CanvasRenderingContext2D | null | undefined
export const measured = new Map<string, number>()
export function textW(text: string, weight: number, px: number, family: 'sans' | 'mono'): number {
  const key = `${weight}|${px}|${family}|${text}`
  const hit = measured.get(key)
  if (hit != null) return hit
  if (measureCtx === undefined) {
    try { measureCtx = document.createElement('canvas').getContext('2d') } catch { measureCtx = null }
  }
  let w = text.length * px * (family === 'mono' ? 0.62 : 0.56)
  if (measureCtx) {
    const fam = getComputedStyle(document.documentElement).getPropertyValue(`--${family}`).trim() || (family === 'mono' ? 'monospace' : 'sans-serif')
    measureCtx.font = `${weight} ${px}px ${fam}`
    w = measureCtx.measureText(text).width
  }
  measured.set(key, w)
  return w
}
export const cardTag = (n: GNode) => (n.layer === 4 && n.kind !== 'placeholder' ? n.tags[0] || n.meta || '' : '')
// width the header line needs: padding 13+12, icon 22, gaps 7, tag padding/border 12, letter-spacing on the tag
export function headNeed(n: GNode): number {
  const tag = cardTag(n)
  return 13 + 22 + 7 + textW(n.label, 600, 13, 'sans') + (tag ? 7 + textW(tag, 600, 9.5, 'mono') + tag.length * 0.4 + 12 : 0) + 12 + (n.alarms ? 30 : 0) + 2
}
export const HEAD = 46          // column header band
export const SIDE = 16          // room for the lanes left and right
export const PAD_Y = 14
export const CARD_H = 76
export const CARD_H_DENSE = 52
export const PORTS_H = 30       // faceplate strip on the baseband card
export const ROW_H = 38
export const ROWS_PAD = 8
export const GAP_Y = 14
export const DUMMY_H = 10
export const DENSE_AT = 9       // cards in one column before they switch to the two-line form
export const QAM_H = 22         // cell cards: the modulation line (DL / UL QAM) under the state line
/** Extra header height a card needs for its modulation line (cells with QAM data, not in the two-line form). */
export const extraH = (n: GNode | undefined, dense = false) => (n && !dense && n.layer === 4 && n.qam ? QAM_H : 0)

export type Box = {
  // rows: y is from the card's top edge (header included). A variant may also give x / w (from the card's left
  // edge) to place rows itself, e.g. side by side; without them rows stack full width under the header.
  id: string; node?: GNode; rows: { n: GNode; y: number; h: number; x?: number; w?: number }[]; rank: number; layer: number
  w: number; h: number; x: number; y: number; dummy?: boolean; dense?: boolean; ports?: GNode[]; headH: number
}
export type Seg = { from: string; to: string; fy: number; ty: number; link: string; fk: string; tk: string }
export type Lay = {
  boxes: Map<string, Box>; ranks: string[][]; segs: Seg[]
  paths: { link: VLink; d: string; a: [number, number]; b: [number, number]; mid: [number, number]; gap: number }[]
  // layers: lane bands with their header. Vertical lanes use x / w (full height); a variant may give y / h as well
  // (e.g. horizontal bands for a top-down layout), then the lane is drawn at x, y, w, h.
  width: number; height: number; layers: { id: number; label: string; x: number; w: number; count: number; y?: number; h?: number }[]; scale: number
  cls?: string            // extra class on .tp-canvas, for variant-specific CSS (scope it as .tp-canvas.<cls>)
  crossings: number       // link crossings left after ordering (0 unless the graph forces one)
  straight: number        // links drawn as one horizontal line (the rest bend at right angles)
}

export function anchorOf(b: Box, id: string): number {
  if (b.dummy) return b.h / 2
  const r = b.rows.find((x) => x.n.id === id)
  if (r) return r.y + r.h / 2
  return b.rows.length ? b.headH / 2 + 2 : b.h / 2
}

export function pav(items: Box[], desired: number[], weights: number[]) {
  // minimise Σ w (y - d)² subject to y[i+1] >= y[i] + h[i] + GAP_Y (pool adjacent violators)
  const c: number[] = []
  let acc = 0
  for (const it of items) { c.push(acc); acc += it.h + GAP_Y }
  const blocks: { v: number; w: number; n: number }[] = []
  desired.forEach((d, i) => {
    blocks.push({ v: d - c[i], w: weights[i], n: 1 })
    while (blocks.length > 1 && blocks[blocks.length - 2].v > blocks[blocks.length - 1].v) {
      const b = blocks.pop()!, a = blocks.pop()!
      const w = a.w + b.w
      blocks.push({ v: (a.v * a.w + b.v * b.w) / w, w, n: a.n + b.n })
    }
  })
  let i = 0
  for (const b of blocks) for (let k = 0; k < b.n; k++, i++) items[i].y = b.v + c[i]
}

