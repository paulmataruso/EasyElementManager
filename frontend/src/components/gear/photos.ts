// Bundled photos, one per hardware family. Only freely licensed photos (Wikimedia Commons, CC BY / CC BY-SA)
// are bundled; each is cropped to the unit and resized. Full credits: ./CREDITS.md. A photo with `models` is only
// used for that model; any other unit shows its silhouette unless the user put a photo on the installation (Gear.tsx).
import type { GearFamily } from './Gear'
import radio from './img/radio.webp'

export type BundledPhoto = {
  src: string
  /** what the photo shows, e.g. "Ericsson Radio 4479" */
  shows: string
  /** only units whose product-name slug matches get it (a photo of another model would mislead); none: whole family */
  models?: RegExp
  author: string
  license: string
  licenseUrl: string
  source: string
}

export const BUNDLED: Partial<Record<GearFamily, BundledPhoto>> = {
  radio: {
    src: radio,
    shows: 'Ericsson Radio 4479',
    models: /^radio-4479(-|$)/,
    author: 'Cepice',
    license: 'CC BY-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
    source: 'https://commons.wikimedia.org/wiki/File:Triband_r%C3%A1dio,_Z%C3%A1kladov%C3%A1_BTS_stanice_na_Jo%C5%A1tov%C4%9B_v_Brn%C4%9B_sd%C3%ADlen%C3%A1_lokace_mezi_O2_a_T-Mobile.jpg',
  },
}

/** "Cepice, CC BY-SA 4.0, via Wikimedia Commons (cropped)" */
export const creditText = (p: BundledPhoto) => `${p.author}, ${p.license}, via Wikimedia Commons (cropped)`
