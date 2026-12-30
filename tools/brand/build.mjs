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
// 32-unit grid. The Easy house ring badge (shared with EasyRMM / EasyDNS / EasyPatch) carrying one
// manager — the baseband unit (green) — reaching four managed elements (aqua). Legible down to 16 px.
const markBody = (p, square = false) => `
  <defs>
    <linearGradient id="${p}a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#35f2ed"/><stop offset="1" stop-color="#00a9d6"/></linearGradient>
    <linearGradient id="${p}n" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b4ff43"/><stop offset="1" stop-color="#00c985"/></linearGradient>
  </defs>
${square ? `
  <rect width="32" height="32" fill="#102b39"/>` : `
  <circle cx="16" cy="16" r="14.2" fill="#102b39" stroke="#1c5667" stroke-width="1.6"/>`}
  <path d="M16 16V8M16 16v8M16 16H8M16 16h8" fill="none" stroke="url(#${p}a)" stroke-width="1.7" stroke-linecap="round"/>
  <g fill="url(#${p}a)"><circle cx="16" cy="8" r="2.1"/><circle cx="16" cy="24" r="2.1"/><circle cx="8" cy="16" r="2.1"/><circle cx="24" cy="16" r="2.1"/></g>
  <rect x="12.7" y="12.7" width="6.6" height="6.6" rx="1.7" fill="url(#${p}n)"/>
  <g fill="#102b39"><rect x="14" y="14.5" width="4" height="0.85" rx="0.4"/><rect x="14" y="16.65" width="4" height="0.85" rx="0.4"/></g>`

const markSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="EasyElementManager">
  <title>EasyElementManager</title>${markBody('eem-')}
</svg>
`

// Full-bleed variant for iOS home screens (iOS applies its own corner mask; no transparent corners).
const markSquareSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${markBody('sq-', true)}
</svg>
`

// One colour (currentColor): the ring, spokes and elements as outlines, the hub left open.
const markMonoSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="EasyElementManager">
  <title>EasyElementManager (monochrome)</title>
  <circle cx="16" cy="16" r="14.2" fill="none" stroke="currentColor" stroke-width="1.6"/>
  <path d="M16 16V8M16 16v8M16 16H8M16 16h8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
  <g fill="currentColor"><circle cx="16" cy="8" r="2.1"/><circle cx="16" cy="24" r="2.1"/><circle cx="8" cy="16" r="2.1"/><circle cx="24" cy="16" r="2.1"/></g>
  <rect x="12.7" y="12.7" width="6.6" height="6.6" rx="1.7" fill="none" stroke="currentColor" stroke-width="1.6"/>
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
