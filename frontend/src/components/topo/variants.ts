// Layout variants for the live topology, chosen with the Layout switcher in the diagram header.
// Each variant is a pure function (graph, view, available width) -> Lay (see geom.ts); the renderer is shared.
import type { Graph, View } from './model'
import type { Lay } from './geom'
import { layoutClassic } from './layoutClassic'

export type LayoutVariant = {
  id: string
  name: string            // short label in the switcher
  blurb: string           // one line: what this layout optimises for
  layout: (g: Graph, v: View, width: number) => Lay
}

export const VARIANTS: LayoutVariant[] = [
  { id: 'classic', name: 'Classic', blurb: 'Columns by layer; cards float to keep links straight.', layout: layoutClassic },
]

export const variantById = (id: string | null | undefined): LayoutVariant => VARIANTS.find((v) => v.id === id) || VARIANTS[0]
