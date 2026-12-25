// Captures the documentation screenshots (docs/screenshots/*.png, 1600x1000) from a running
// EasyElementManager. Read-only: it signs in through the real login page and only navigates.
//
//   cd tools && npm install
//   EEM_BASE=http://127.0.0.1:8090 EEM_DEVICE=<device id> \
//   EEM_USERNAME=<node account> EEM_PASSWORD=<password> node screenshots/capture.mjs
//
// Environment:
//   EEM_BASE        manager URL (default http://127.0.0.1:8090)
//   EEM_DEVICE      device id as shown in the URL /d/<id>/ (default: the first device)
//   EEM_USERNAME    node account used to sign in (required)
//   EEM_PASSWORD    its password (required). Never put credentials in this file.
//   EEM_OUT         output directory (default docs/screenshots)
//   EEM_ONLY        comma-separated subset of shot names, e.g. "overview,config"
//   EEM_CONFIG_DN   MO shown on the configuration shot (default: the first cell, else the root)
//   EEM_GRAFANA     Grafana URL; when set (with EEM_GRAFANA_USER/EEM_GRAFANA_PASSWORD) a Grafana
//                   overview shot is added
//   EEM_WAIT_SCALE  multiplies every settle delay (default 1; raise it on slow links)
//   CHROME_PATH     Chromium/Chrome executable (default: the browser installed by Playwright)
//
// The shots show whatever the node reports: node name, addresses, user names. Review them
// before publishing.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const env = process.env
const BASE = (env.EEM_BASE || 'http://127.0.0.1:8090').replace(/\/$/, '')
const OUT = path.resolve(env.EEM_OUT || path.join(ROOT, 'docs/screenshots'))
const ONLY = (env.EEM_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean)
const SCALE = Number(env.EEM_WAIT_SCALE || 1)
const W = 1600, H = 1000
if (!env.EEM_USERNAME || !env.EEM_PASSWORD) {
  console.error('Set EEM_USERNAME and EEM_PASSWORD (a node account) in the environment.')
  process.exit(2)
}
fs.mkdirSync(OUT, { recursive: true })

const browser = await chromium.launch(env.CHROME_PATH ? { executablePath: env.CHROME_PATH } : {})
const errors = []
const watch = (page) => {
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error' && !/\b401\b/.test(m.text())) errors.push(`console: ${m.text()}`) })
}
const settle = (page, ms) => page.waitForTimeout(ms * SCALE)
const want = (name) => !ONLY.length || ONLY.includes(name)
async function shot(page, name) {
  const file = path.join(OUT, `${name}.png`)
  await page.screenshot({ path: file })
  console.log('shot', path.relative(ROOT, file))
}
// wait until no spinner is visible (or give up after `max` ms)
async function idle(page, max = 15000) {
  await page.waitForFunction(() => !document.querySelector('.spinner'), null, { timeout: max * SCALE }).catch(() => {})
}

// ---------------------------------------------------------------- signed out: landing + login
const anon = await browser.newContext({ viewport: { width: W, height: H } })
const ap = await anon.newPage(); watch(ap)
await ap.goto(`${BASE}/`)
await ap.waitForSelector('.landing', { timeout: 20000 })
await idle(ap)
const device = env.EEM_DEVICE || await ap.evaluate(async () => (await (await fetch('/api/devices')).json())[0]?.id)
if (!device) { console.error('No device found; add one first or set EEM_DEVICE.'); process.exit(2) }
const D = `${BASE}/d/${encodeURIComponent(device)}`
if (want('landing')) {
  // select the device in the tree so the detail pane is filled
  const item = await ap.$('.dtree-row.device')
  if (item) await item.click().catch(() => {})
  await settle(ap, 1500)
  await shot(ap, 'landing')
}
if (want('login')) {
  await ap.goto(`${D}/`)
  await ap.waitForSelector('#p', { timeout: 20000 })
  await settle(ap, 1200)
  await shot(ap, 'login')
}
await anon.close()

// ---------------------------------------------------------------- signed in
const ctx = await browser.newContext({ viewport: { width: W, height: H } })
const page = await ctx.newPage(); watch(page)
await page.goto(`${D}/`)
await page.waitForSelector('#p, .sidebar', { timeout: 20000 })
if (await page.$('#p')) {
  await page.fill('#u', env.EEM_USERNAME)
  await page.fill('#p', env.EEM_PASSWORD)
  await page.click('button.primary')
  await page.waitForSelector('.sidebar', { timeout: 30000 })
}

async function configDn() {
  if (env.EEM_CONFIG_DN) return env.EEM_CONFIG_DN
  return page.evaluate(async (dev) => {
    for (const cls of ['NRCellDU', 'EUtranCellFDD', 'EUtranCellTDD']) {
      try {
        const r = await fetch(`/api/instances?cls=${cls}`, { headers: { 'X-Device': dev } })
        const l = r.ok ? await r.json() : []
        if (l.length) return l[0]
      } catch { /* next */ }
    }
    return ''
  }, device)
}

// open a tab of the page by its label (read-only: tabs only switch views)
const tab = (label) => async () => {
  await page.getByRole('tab', { name: label, exact: true }).first().click().catch(() => {})
}
// [name, path, settle ms, optional step before the settle delay]
// The terminals shot uses the ECLI tab: the moshell banner is third-party text.
const SHOTS = [
  ['overview', '/', 9000],
  ['config', null, 6000],
  ['statistics', '/stats', 7000],
  ['alarms', '/alarms', 4000],
  ['radio', '/radio', 5000],
  ['backups', '/backups', 5000],
  ['terminals', '/terminals', 7000, tab('ECLI')],
  ['coverage', '/coverage', 6000],
  ['mograph', '/mograph', 8000],
  ['tasks', '/tasks', 4000],
]
for (const [name, p, wait, step] of SHOTS) {
  if (!want(name)) continue
  let url = p
  if (name === 'config') { const dn = await configDn(); url = dn ? `/config?dn=${encodeURIComponent(dn)}` : '/config' }
  await page.goto(`${D}${url}`)
  await page.waitForSelector('.sidebar', { timeout: 20000 })
  await idle(page)
  if (step) { await settle(page, 1500); await step() }
  await settle(page, wait)
  await shot(page, name)
}

// ---------------------------------------------------------------- Grafana (optional)
if (env.EEM_GRAFANA && want('grafana')) {
  const g = await browser.newContext({ viewport: { width: W, height: H } })
  const gp = await g.newPage()
  const GB = env.EEM_GRAFANA.replace(/\/$/, '')
  await gp.goto(`${GB}/login`)
  const form = await gp.waitForSelector('input[name="user"]', { timeout: 15000 }).catch(() => null)
  if (form) {
    await gp.fill('input[name="user"]', env.EEM_GRAFANA_USER || 'admin')
    await gp.fill('input[name="password"]', env.EEM_GRAFANA_PASSWORD || '')
    await gp.click('button[type="submit"]')
    await gp.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }).catch(() => {})
  }
  await gp.goto(`${GB}/d/bbu-overview?orgId=1&kiosk`)
  await settle(gp, 9000)
  if (new URL(gp.url()).pathname.startsWith('/login')) {
    console.error('grafana: sign-in failed (check EEM_GRAFANA_USER / EEM_GRAFANA_PASSWORD); shot skipped')
  } else {
    await gp.screenshot({ path: path.join(OUT, 'grafana.png') })
    console.log('shot', path.relative(ROOT, path.join(OUT, 'grafana.png')))
  }
  await g.close()
}

console.log(errors.length ? `${errors.length} console error(s):\n` + errors.join('\n') : 'no console errors')
await browser.close()
