// Bundled photos, one per hardware family. Only freely licensed photos (Wikimedia Commons, CC BY / CC BY-SA)
// are bundled; each is cropped to the unit and resized. Full credits: ./CREDITS.md. A family without an entry
// shows its silhouette unless the user put a photo on the installation (see Gear.tsx).
import type { GearFamily } from './Gear'
import radio from './img/radio.webp'
import air from './img/air.webp'

export type BundledPhoto = {
  src: string
  /** what the photo shows, e.g. "Radio 4479 shown for the Radio family" */
  shows: string
  author: string
  license: string
  licenseUrl: string
  source: string
}

export const BUNDLED: Partial<Record<GearFamily, BundledPhoto>> = {
  radio: {
    src: radio,
    shows: 'Ericsson Radio 4479 shown for the Radio family',
    author: 'Cepice',
    license: 'CC BY-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
    source: 'https://commons.wikimedia.org/wiki/File:Triband_r%C3%A1dio,_Z%C3%A1kladov%C3%A1_BTS_stanice_na_Jo%C5%A1tov%C4%9B_v_Brn%C4%9B_sd%C3%ADlen%C3%A1_lokace_mezi_O2_a_T-Mobile.jpg',
  },
  air: {
    src: air,
    shows: 'Ericsson AIR (5G active antenna) shown for the AIR family',
    author: 'SimplySacha',
    license: 'CC BY-SA 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
    source: 'https://commons.wikimedia.org/wiki/File:Antennes_actives_5G_Ericsson.jpg',
  },
}

/** "Cepice, CC BY-SA 4.0, via Wikimedia Commons (cropped)" */
export const creditText = (p: BundledPhoto) => `${p.author}, ${p.license}, via Wikimedia Commons (cropped)`
