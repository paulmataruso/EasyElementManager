// Layout variants for the live topology, chosen with the Layout switcher in the diagram header.
// Each variant is a pure function (graph, view, available width) -> Lay (see geom.ts); the renderer is shared.
import type { Graph, View } from './model'
import type { Lay } from './geom'
import { layoutClassic } from './layoutClassic'
import { layoutGrid } from './layoutGrid'
import { layoutChains } from './layoutChains'
import { layoutBackplane } from './layoutBackplane'
import { layoutSymmetric } from './layoutSymmetric'
import { layoutTopdown } from './layoutTopdown'

export type LayoutVariant = {
  id: string
  name: string            // short label in the switcher
  blurb: string           // one line: what this layout optimises for
  layout: (g: Graph, v: View, width: number) => Lay
}

export const VARIANTS: LayoutVariant[] = [
  { id: 'grid', name: 'Grid', blurb: 'Fixed lanes on one row rhythm; links bend in gutters, cards never move.', layout: layoutGrid },
  { id: 'chains', name: 'Chains', blurb: 'One band per radio chain, read left to right like a table row.', layout: layoutChains },
  { id: 'topdown', name: 'Top-down', blurb: 'Layers as bands from top to bottom; rows as chips; links drop between bands.', layout: layoutTopdown },
  { id: 'backplane', name: 'Backplane', blurb: 'Cards stand still in neat columns; links run in cable trays between them.', layout: layoutBackplane },
  { id: 'symmetric', name: 'Symmetric', blurb: 'Baseband at the centre; every lane centred on one midline, radio chains straight across.', layout: layoutSymmetric },
  { id: 'classic', name: 'Classic', blurb: 'Columns by layer; cards float to keep links straight.', layout: layoutClassic },
]

// the layout a browser shows until someone picks another one in the switcher
export const DEFAULT_VARIANT = 'symmetric'

export const variantById = (id: string | null | undefined): LayoutVariant =>
  VARIANTS.find((v) => v.id === id) || VARIANTS.find((v) => v.id === DEFAULT_VARIANT) || VARIANTS[0]
