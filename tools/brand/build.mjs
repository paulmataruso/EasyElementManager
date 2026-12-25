// Builds the EasyElementManager brand assets.
//
//   cd tools && npm install          # opentype.js + playwright-core
//   node brand/build.mjs             # SVG masters -> docs/brand, favicons -> frontend/public
//
// The wordmark is converted to outlines from the Fira Sans files of the frontend's @fontsource
// packages (run `npm ci` in frontend/ first), so the SVGs do not depend on installed fonts.
// PNGs are rendered with headless Chromium (CHROME_PATH, or the browser bundled with Playwright).
// docs/brand/social-preview.png is rendered from docs/brand/social-card.html when present.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import opentype from 'opentype.js'
import { chromium } from 'playwright-core'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const BRAND = path.join(ROOT, 'docs/brand')
const PUBLIC = path.join(ROOT, 'frontend/public')
const FONTS = path.join(ROOT, 'frontend/node_modules/@fontsource/fira-sans/files')

const loadFont = (w) => {
  const b = fs.readFileSync(path.join(FONTS, `fira-sans-latin-${w}-normal.woff`))
  return opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
}
const regular = loadFont(400)
const semibold = loadFont(600)

// ---------------------------------------------------------------- mark
// 32-unit grid. A glass tile with an element tree: the managed element (root) and two managed
// units on a tree spine, the upper unit lit with the "live" cyan LED. Legible down to 16 px.
const markBody = (p, square = false) => `
  <defs>
    <linearGradient id="${p}t" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#245bd0"/><stop offset="1" stop-color="#0a1a42"/></linearGradient>
    <linearGradient id="${p}g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <radialGradient id="${p}l" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#38bdf8" stop-opacity=".75"/><stop offset="1" stop-color="#38bdf8" stop-opacity="0"/></radialGradient>
  </defs>
${square ? `
  <rect width="32" height="32" fill="url(#${p}t)"/>
  <rect width="32" height="32" fill="url(#${p}g)"/>` : `
  <rect x="1" y="1" width="30" height="30" rx="7.5" fill="url(#${p}t)"/>
  <rect x="1" y="1" width="30" height="30" rx="7.5" fill="url(#${p}g)"/>
  <rect x="1.5" y="1.5" width="29" height="29" rx="7" fill="none" stroke="#93c5fd" stroke-opacity=".55"/>`}
  <path d="M9.5 9.5v13.5M9.5 16h6M9.5 23h6" fill="none" stroke="#93c5fd" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="6" y="6" width="7" height="7" rx="2" fill="#e8eef8"/>
  <rect x="15" y="13" width="11" height="6" rx="2" fill="#e8eef8"/>
  <rect x="15" y="20" width="11" height="6" rx="2" fill="#e8eef8"/>
  <circle cx="22.8" cy="16" r="4" fill="url(#${p}l)"/>
  <circle cx="22.8" cy="16" r="1.5" fill="#0ea5e9"/>
  <circle cx="22.8" cy="23" r="1.5" fill="#1e3a8a"/>`

const markSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="EasyElementManager">
  <title>EasyElementManager</title>${markBody('eem-')}
</svg>
`

// Full-bleed variant for iOS home screens (iOS applies its own corner mask; no transparent corners).
const markSquareSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${markBody('sq-', true)}
</svg>
`

// One colour (currentColor): tile with the tree cut out, LEDs left solid.
const markMonoSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="EasyElementManager">
  <title>EasyElementManager (monochrome)</title>
  <path fill="currentColor" fill-rule="evenodd" d="M8.5 1h15A7.5 7.5 0 0 1 31 8.5v15a7.5 7.5 0 0 1-7.5 7.5h-15A7.5 7.5 0 0 1 1 23.5v-15A7.5 7.5 0 0 1 8.5 1Z
    M8 6a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h.2v10a1.3 1.3 0 0 0 1.3 1.3H15V26h9a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v-.3h-4.2v-4.4H15V17a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v-.3h-4.2V13h.2a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2Z
    M21.3 16a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z M21.3 23a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z"/>
</svg>
`

// ---------------------------------------------------------------- wordmark + lockup
// "Easy" regular in the accent colour, "ElementManager" semibold in ink: one word, two weights.
function wordmark(size, x, baseline, easyFill, restFill) {
  const advEasy = regular.getAdvanceWidth('Easy', size)
  const kern = size * 0.01
  const d1 = regular.getPath('Easy', x, baseline, size).toPathData(2)
  const d2 = semibold.getPath('ElementManager', x + advEasy + kern, baseline, size).toPathData(2)
  return { svg: `<path fill="${easyFill}" d="${d1}"/>\n  <path fill="${restFill}" d="${d2}"/>`, width: advEasy + kern + semibold.getAdvanceWidth('ElementManager', size) }
}

function lockupSvg(theme) {
  const H = 64, size = 34, gap = 16
  const capH = (semibold.tables.os2.sCapHeight / semibold.unitsPerEm) * size
  const ink = theme === 'dark' ? '#e8eef8' : '#0b1a36'
  const easy = theme === 'dark' ? '#7cb8ff' : '#2563eb'
  const w = wordmark(size, H + gap, H / 2 + capH / 2, easy, ink)
  const W = Math.ceil(H + gap + w.width + 2)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="EasyElementManager">
  <title>EasyElementManager</title>
  <svg x="0" y="0" width="${H}" height="${H}" viewBox="0 0 32 32">${markBody(`eem-${theme}-`)}
  </svg>
  ${w.svg}
</svg>
`
}

// ---------------------------------------------------------------- write
fs.mkdirSync(BRAND, { recursive: true })
fs.mkdirSync(PUBLIC, { recursive: true })
const files = {
  'eem-mark.svg': markSvg(),
  'favicon.svg': markSvg(),
  'eem-mark-square.svg': markSquareSvg(),
  'eem-mark-mono.svg': markMonoSvg(),
  'eem-lockup-dark.svg': lockupSvg('dark'),
  'eem-lockup-light.svg': lockupSvg('light'),
}
for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(BRAND, name), body)
fs.writeFileSync(path.join(PUBLIC, 'favicon.svg'), markSvg())

// ---------------------------------------------------------------- PNGs
const exe = process.env.CHROME_PATH || undefined
const browser = await chromium.launch(exe ? { executablePath: exe } : {})
async function png(svgFile, out, size) {
  const page = await browser.newPage({ viewport: { width: size, height: size } })
  const svg = fs.readFileSync(svgFile, 'utf8')
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`)
  await page.screenshot({ path: out, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } })
  await page.close()
  console.log('png', path.relative(ROOT, out))
}
const mark = path.join(BRAND, 'eem-mark.svg'), square = path.join(BRAND, 'eem-mark-square.svg')
for (const [dir, list] of [[PUBLIC, [['favicon-32.png', mark, 32], ['apple-touch-icon.png', square, 180], ['icon-192.png', mark, 192], ['icon-512.png', mark, 512]]],
                           [BRAND, [['eem-mark-512.png', mark, 512], ['eem-mark-1024.png', mark, 1024]]]]) {
  for (const [name, src, size] of list) await png(src, path.join(dir, name), size)
}
const card = path.join(BRAND, 'social-card.html')
if (fs.existsSync(card)) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 640 } })
  await page.goto('file://' + card)
  await page.waitForTimeout(500)
  await page.screenshot({ path: path.join(BRAND, 'social-preview.png') })
  console.log('png docs/brand/social-preview.png')
}
await browser.close()
