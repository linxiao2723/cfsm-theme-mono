import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { startBrowser } from './helpers/browser.mjs'
import { jwt, makeNode, mockSite, traceRequests, until, verifiedKey } from './helpers/mock-site.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const bearer = `Bearer ${jwt}`
const http = (site) => site.trace.filter(({ kind }) => kind === 'http')
const ws = (site) => site.trace.filter(({ kind }) => kind === 'ws')
const records = (entries) => entries.map(({ path, status, token, credential }) => [path, status, token, credential])
const text = (selector) => `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim()`
const storage = (key) => `localStorage.getItem(${JSON.stringify(key)})`
const dom = (browser, selector, expected) => browser.wait(`${text(selector)} === ${JSON.stringify(expected)}`, `${selector} = ${expected}`)

async function setHidden(browser, hidden) {
  await browser.run(`(() => {
    Object.defineProperty(document, 'hidden', { value: ${hidden}, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  })()`)
}

async function idleClockTicks(browser) {
  const ticks = await browser.run('window.qaIntervalTicks')
  await browser.wait(`window.qaIntervalTicks >= ${ticks + 3}`, 'three idle clock ticks')
}

// Hold the dashboard throttle deadline without changing native sockets or Vue's render queue.
async function holdDashboardFlush(browser) {
  await browser.run(`(() => {
    const schedule = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    const callbacks = new Map();
    let next = -1;
    window.setTimeout = (callback, ms, ...args) => {
      if (ms !== 1000) return schedule(callback, ms, ...args);
      const id = next--;
      callbacks.set(id, () => callback(...args));
      return id;
    };
    window.clearTimeout = (id) => {
      if (!callbacks.delete(id)) cancel(id);
    };
    window.qaDashboardFlush = {
      get pending() { return callbacks.size; },
      run() {
        const batch = [...callbacks.values()];
        callbacks.clear();
        for (const callback of batch) callback();
      }
    };
  })()`)
}

function sendSample(session, ts, data) {
  session.send({ type: 'batchUpdate', ts, updates: [
    { serverId: 'edge-1', samples: [{ ts, data }] }
  ] })
}

const heldDashboardFlush = 'window.qaDashboardFlush.pending'
const dashboardCpu = (cpu) => `document.querySelector("article.card")?.textContent.includes("${cpu}%")`

async function build(t, script, apiBase = '') {
  const temp = await mkdtemp(join(tmpdir(), 'cfsm-build-'))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 70 }))
  const dist = join(temp, 'dist')
  const args = ['run', script, '--', '--outDir', dist]
  const opts = {
    cwd: root, windowsHide: true, timeout: 30000,
    env: { ...process.env, API_BASE: apiBase, TITLE: '', BACKGROUND_IMAGE: '', CSP_API: '', CSP_STATIC: '' }
  }
  const npmCli = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const { stdout, stderr } = process.platform === 'win32' || process.env.npm_execpath
    ? await exec(process.execPath, [npmCli, ...args], opts)
    : await exec('npm', args, opts)
  t.diagnostic(`npm run ${script} -- --outDir <temp>/dist\n${(stdout + stderr).trim()}`)
  const entries = await readdir(dist, { withFileTypes: true })
  assert.deepEqual(entries.map(({ name }) => name).sort(), ['assets', 'index.html'])
  assert.ok(entries.find(({ name }) => name === 'assets').isDirectory())
  assert.ok(entries.find(({ name }) => name === 'index.html').isFile())
  const html = await readFile(join(dist, 'index.html'), 'utf8')
  assert.match(html, /<meta name="apiBase"\s+content="[^"]*"\s*\/?>/)
  assert.ok(html.includes(`content="${apiBase.replaceAll('&', '&amp;')}"`))
  assert.doesNotMatch(html, /__CFSM_/)
  assert.ok(Buffer.byteLength(html, 'utf8') < 14000, `index.html must stay lean (~8-12KB), got ${Buffer.byteLength(html, 'utf8')}`)
  assert.match(html, /<link[^>]+rel="stylesheet"[^>]+href="\.\/assets\/index-[\w-]+\.css"/)
  const assetFiles = await readdir(join(dist, 'assets'))
  assert.ok(assetFiles.some((file) => /^index-[\w-]+\.css$/.test(file)), 'entry CSS must be emitted in assets/ for long-term caching')
  const scripts = assetFiles.filter((file) => file.endsWith('.js'))
  assert.ok(scripts.length, 'bundled JavaScript exists')
  const bundle = (await Promise.all(scripts.map((file) => readFile(join(dist, 'assets', file), 'utf8')))).join('\n')
  assert.match(bundle, /Powered by CF Server Monitor/)
  assert.doesNotMatch(bundle, /\/admin\/api\b|\/updateDatabase\b|\/clearHistory\b|\/save_settings\b/)
  return dist
}

async function buildChartFixture(t) {
  const [{ build: viteBuild }, { default: vue }] = await Promise.all([import('vite'), import('@vitejs/plugin-vue')])
  const temp = await mkdtemp(join(tmpdir(), 'cfsm-chart-'))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 70 }))
  const outDir = join(temp, 'dist')
  await viteBuild({ configFile: false, root: join(root, 'tests', 'fixtures'), plugins: [vue()],
    logLevel: 'error', build: { outDir } })
  return outDir
}

async function opened(t, browser, site, options, ...extraSites) {
  const firstException = browser.exceptions.length
  t.after(() => traceRequests(t, t.name, site, ...extraSites))
  const blank = await browser.open(site, options)
  t.after(async () => {
    await blank()
    assert.deepEqual(browser.exceptions.slice(firstException), [], 'no uncaught app exceptions')
  })
}

async function dashboard(browser, site, ids = ['edge-1']) {
  await dom(browser, '.card-name', 'QA Edge')
  const session = await until(() => site.sessions.find(({ entry }) => entry.query.subscribe === 'all'), 'dashboard WS')
  await until(() => session.messages.length, 'dashboard subscription frame')
  assert.deepEqual(session.messages[0], { type: 'subscribe', scope: 'all', ids })
  return session
}

async function detail(browser, site) {
  await browser.click('article.card')
  await dom(browser, 'h1', 'QA Edge')
  await until(() => site.sessions.find(({ entry }) => entry.query.subscribe === 'edge-1'), 'detail WS')
}

async function chartPanel(browser, title) {
  const index = await browser.wait(`[...document.querySelectorAll('.charts-grid > .chart-panel')].findIndex(
    panel => panel.querySelector('.chart-title')?.textContent.trim() === ${JSON.stringify(title)}) + 1`, title)
  return `.charts-grid > .chart-panel:nth-child(${index})`
}

async function challenge(browser, count, expectedCache = null, siteKey = 'qa-site-key') {
  await browser.wait('!!document.querySelector("#qa-turnstile")', 'Turnstile dialog')
  assert.deepEqual(await browser.run('window.qaChallenges'), Array(count).fill(siteKey))
  assert.equal(await browser.run(storage(verifiedKey)), expectedCache)
  await browser.click('#qa-turnstile')
}

async function admin(browser, site) {
  await browser.wait('location.pathname + location.hash === "/admin#/admin" && !!document.querySelector("#qa-admin")', 'admin redirect')
  await delay(150)
  assert.equal(site.trace.filter(({ kind }) => kind === 'navigation').length, 1)
}

test('GitHub Pages build has the same portable structure and injects apiBase', { timeout: 45000 }, async (t) => {
  await build(t, 'build:github-page', 'https://first.test/alpha&beta, https://second.test/')
})

test('production build in Chromium against real loopback HTTP and WebSocket', { timeout: 90000 }, async (t) => {
  const assets = await build(t, 'build')
  const browser = await startBrowser(t)

  await t.test('1: public, Turnstile off: REST, subscribe, heartbeat and incremental dashboard update', async (t) => {
    const site = await mockSite(t, { assets })
    await opened(t, browser, site, { intervalMaxMs: 100 })
    const session = await dashboard(browser, site)
    await browser.wait('document.querySelector("footer")?.textContent.includes("Powered by CF Server Monitor")', 'attribution')
    await browser.wait('document.querySelector("article.card").textContent.includes("12.0%")', 'initial CPU')
    session.send({ type: 'ping', ts: 17 })
    const pong = await until(() => session.messages.find(({ type }) => type === 'pong'), 'application pong')
    assert.equal(typeof pong.ts, 'number')
    const ts = Date.now()
    session.send({ type: 'batchUpdate', ts, updates: [
      { serverId: 'edge-1', samples: [{ ts, data: { cpu: 86.5 } }] }
    ] })
    await browser.wait('document.querySelector("article.card").textContent.includes("86.5%")', 'live CPU')
    assert.equal(await browser.run('!!document.querySelector(".card .status-dot.online")'), true)
    await idleClockTicks(browser)
    assert.deepEqual(records(http(site)), [
      ['/api/config', 200, null, null], ['/api/servers', 200, null, null]
    ], 'dashboard clock must not poll REST')
    assert.deepEqual(ws(site).map(({ query, status }) => [query, status]), [[{ subscribe: 'all' }, 101]])
    assert.ok(site.trace.every(({ authorization, token, credential }) => !authorization && !token && !credential))
    assert.deepEqual(await browser.run('window.qaChallenges'), [])
  })

  await t.test('2: public, Turnstile on: exchange, reload, one reverify including a late concurrent 403', async (t) => {
    let expired = false
    let releaseLate
    const late403 = new Promise((resolve) => { releaseLate = resolve })
    const site = await mockSite(t, {
      assets, turnstile: true,
      async route({ entry, json }) {
        if (!expired) return false
        if (entry.path === '/api/server' && entry.credential === 'qa-verified-2') releaseLate()
        if (entry.path === '/api/history/all' && entry.credential === 'qa-verified-1') {
          await late403
          json(403, { error: 'Expired verification (delayed)' })
          return true
        }
        return false
      }
    })
    t.after(releaseLate)
    await opened(t, browser, site)
    await challenge(browser, 1)
    await dashboard(browser, site)
    assert.equal(await browser.run(storage(verifiedKey)), 'qa-verified-1')
    await detail(browser, site)
    assert.deepEqual(records(http(site)), [
      ['/api/config', 200, null, null],
      ['/api/config', 200, 'qa-challenge-1', null],
      ['/api/servers', 200, null, 'qa-verified-1'],
      ['/api/server', 200, null, 'qa-verified-1'],
      ['/api/history/all', 200, null, 'qa-verified-1']
    ], 'zero speculative /api/servers 403 before Turnstile exchange')
    const beforeReturn = http(site).length
    await browser.click('.brand-btn')
    await dom(browser, '.card-name', 'QA Edge')
    await until(() => site.sessions.filter(({ entry }) => entry.query.subscribe === 'all').length === 2, 'reconnected dashboard WS on return')
    assert.equal(http(site).length, beforeReturn, 'route round-trip reuses in-memory list with 0 extra /api/servers')
    const beforeReload = http(site).length
    const previousTimeOrigin = await browser.run('performance.timeOrigin')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait(`performance.timeOrigin !== ${previousTimeOrigin} && !!document.querySelector(".card-name")`, 'fresh JS context after reload')
    assert.deepEqual(records(http(site).slice(beforeReload)), [
      ['/api/config', 200, null, null], ['/api/servers', 200, null, 'qa-verified-1']
    ], 'initial /api/config omits X-Turnstile-Verified and /api/servers reuses cached credential')
    assert.deepEqual(await browser.run('window.qaChallenges'), [])
    assert.equal(await browser.run(storage(verifiedKey)), 'qa-verified-1')

    const beforeExpiry = http(site).length
    site.expire()
    expired = true
    await browser.click('article.card')
    await until(() => http(site).slice(beforeExpiry).filter(({ credential }) => credential === 'qa-verified-1').length === 2, 'concurrent stale requests')
    await challenge(browser, 1)
    await dom(browser, 'h1', 'QA Edge')
    await until(() => http(site).slice(beforeExpiry).filter(({ status, credential }) => status === 200 && credential === 'qa-verified-2').length === 2,
      'both retried detail and history requests complete')
    const sinceExpiry = http(site).slice(beforeExpiry)
    assert.deepEqual(records(sinceExpiry), [
      ['/api/server', 403, null, 'qa-verified-1'],
      ['/api/history/all', 403, null, 'qa-verified-1'],
      ['/api/config', 200, 'qa-challenge-2', null],
      ['/api/server', 200, null, 'qa-verified-2'],
      ['/api/history/all', 200, null, 'qa-verified-2']
    ])
    assert.deepEqual(await browser.run('window.qaChallenges'), ['qa-site-key'])
    assert.equal(await browser.run(storage(verifiedKey)), 'qa-verified-2')
    assert.ok(http(site).every(({ authorization }) => authorization === null))
    assert.deepEqual(site.trace.filter(({ kind }) => kind === 'navigation'), [])
  })

  for (const turnstile of [false, true]) {
    await t.test(`${turnstile ? 4 : 3}: private, Turnstile ${turnstile ? 'on' : 'off'}: anonymous redirects; speculative list request is refused without data`, async (t) => {
      const site = await mockSite(t, { assets, isPublic: false, turnstile })
      await opened(t, browser, site)
      await admin(browser, site)
      assert.equal(await browser.run('sessionStorage.getItem("qa-challenge-renders")'), null)
      // Boot script only prefetches /api/config; never fires speculative /api/servers 401.
      assert.deepEqual(records(http(site)), [
        ['/api/config', 200, null, null]
      ])
      assert.deepEqual(ws(site), [])
    })
  }

  await t.test('3: private, Turnstile off: Bearer REST, cookie WS, cross-origin token and visible hidden node', async (t) => {
    const remote = await mockSite(t, {
      isPublic: false, hostname: 'localhost', hiddenNode: null,
      node: makeNode({ id: 'east', name: 'QA Remote', sort_order: 30 })
    })
    const site = await mockSite(t, { assets, isPublic: false })
    await opened(t, browser, site, { login: true, bases: [site.origin, remote.origin] }, remote)
    const localSession = await dashboard(browser, site, ['edge-1', 'hidden-2'])
    const remoteSession = await until(() => remote.sessions[0]?.messages.length && remote.sessions[0], 'cross-origin subscribe frame')
    assert.deepEqual(remoteSession.messages[0], { type: 'subscribe', scope: 'all', ids: ['east'] })
    assert.deepEqual(localSession.entry.query, { subscribe: 'all' })
    assert.equal(localSession.entry.cookie, true)
    assert.deepEqual(remoteSession.entry.query, { subscribe: 'all', token: jwt })
    assert.equal(remoteSession.entry.cookie, false)
    const ts = Date.now()
    remoteSession.send({ type: 'batchUpdate', ts, updates: [{ serverId: 'east', samples: [{ ts, data: { cpu: 42 } }] }] })
    await browser.wait(`[...document.querySelectorAll('article.card')].some(el =>
      el.querySelector('.card-name')?.textContent === 'QA Remote' && el.textContent.includes('42.0%'))`, 'cross-origin live update')
    assert.equal(await browser.run(`[...document.querySelectorAll('article.card')].some(el =>
      el.querySelector('.card-name')?.textContent === 'QA Hidden' &&
      [...el.querySelectorAll('.region-pill')].some(pill => pill.textContent === 'Hidden'))`), true)
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
    assert.deepEqual(http(remote).map(({ path, authorization, status }) => [path, authorization, status]), [
      ['/api/config', null, 200],
      ['/api/servers', bearer, 200]
    ])
    assert.ok(http(site).every(({ authorization, token, credential, status }) =>
      authorization === bearer && token === null && credential === null && status === 200))
    assert.deepEqual(await browser.run('window.qaChallenges'), [])
  })

  await t.test('an untrusted detail base falls back to the configured worker without an outbound HTTP or WS attempt', async (t) => {
    const site = await mockSite(t, { assets, isPublic: false })
    const foreign = 'https://untrusted.example'
    const start = browser.network.length
    await opened(t, browser, site, { login: true, hash: `#/server/edge-1?base=${encodeURIComponent(foreign)}` })
    await dom(browser, 'h1', 'QA Edge')
    await until(() => site.sessions.length === 1, 'trusted detail WS')
    assert.equal(await browser.run(storage('jwt_token')), jwt)
    assert.equal(await browser.run('new URLSearchParams(location.hash.split("?")[1]).get("base")'), foreign)
    assert.deepEqual(http(site).map(({ path }) => path).sort(), ['/api/config', '/api/history/all', '/api/server'])
    assert.ok(http(site).every(({ authorization, status }) => authorization === bearer && status === 200))
    assert.deepEqual(ws(site).map(({ query, cookie, status }) => [query, cookie, status]), [
      [{ subscribe: 'edge-1' }, true, 101]
    ])
    const attempts = browser.network.slice(start)
    assert.ok(attempts.some(({ kind, url }) => kind === 'http' && url === `${site.origin}/api/server?id=edge-1`))
    assert.ok(attempts.some(({ kind, url }) => kind === 'ws' && url === `${site.origin.replace(/^http:/, 'ws:')}/api/ws?subscribe=edge-1`))
    assert.deepEqual(attempts.filter(({ url }) => new URL(url).hostname === 'untrusted.example'), [],
      'DevTools must not observe even an attempted HTTP request or WS with a credential')
  })

  await t.test('a Turnstile-off primary challenges for the Turnstile-on secondary after its 403', async (t) => {
    const remote = await mockSite(t, {
      turnstile: true, hostname: 'localhost', config: { turnstile_site_key: 'secondary-qa-key' },
      node: makeNode({ id: 'east', name: 'QA Remote', sort_order: 30 })
    })
    const site = await mockSite(t, { assets })
    await opened(t, browser, site, { bases: [site.origin, remote.origin] }, remote)
    await browser.wait('!!document.querySelector("#qa-turnstile")', 'secondary Turnstile prompt')
    // Secondary /api/config reveals turnstile_enabled=true before any /api/servers request is sent.
    assert.deepEqual(records(http(remote)), [
      ['/api/config', 200, null, null]
    ])
    assert.equal(http(remote)[0].verified, false)
    const secondaryCache = `${verifiedKey}::${remote.origin}`
    assert.equal(await browser.run(storage(secondaryCache)), null)
    await challenge(browser, 1, null, 'secondary-qa-key')
    await dashboard(browser, site)
    await browser.wait(`[...document.querySelectorAll('.card-name')].some(el => el.textContent === 'QA Remote')`, 'secondary card')
    assert.equal(await browser.run(storage(verifiedKey)), null)
    assert.equal(await browser.run(storage(secondaryCache)), 'qa-verified-1')
    await browser.run(`[...document.querySelectorAll('article.card')]
      .find(el => el.querySelector('.card-name')?.textContent === 'QA Remote').click()`)
    await dom(browser, 'h1', 'QA Remote')
    await until(() => remote.sessions.some(({ entry }) => entry.query.subscribe === 'east'), 'secondary detail WS')
    assert.deepEqual(records(http(site)), [['/api/config', 200, null, null], ['/api/servers', 200, null, null]])
    const remoteHttp = http(remote)
    assert.deepEqual(records(remoteHttp.slice(1, 3)), [
      ['/api/config', 200, 'qa-challenge-1', null], ['/api/servers', 200, null, 'qa-verified-1']
    ])
    assert.deepEqual(records(remoteHttp.slice(3)).sort(), [
      ['/api/history/all', 200, null, 'qa-verified-1'], ['/api/server', 200, null, 'qa-verified-1']
    ])
    assert.deepEqual(await browser.run('window.qaChallenges'), ['secondary-qa-key'])
  })

  await t.test('4: private, Turnstile on: JWT + verification, theme POST, bounded 403 and 401 handling', async (t) => {
    const site = await mockSite(t, {
      assets, isPublic: false, turnstile: true,
      route({ entry, json }) {
        if (entry.path === '/api/history/all' && entry.query.hours === '0.5') {
          json(403, { error: 'Still forbidden after verification' })
          return true
        }
        if (entry.path === '/api/history/all' && entry.query.hours === '1') {
          json(401, { error: 'Login expired' })
          return true
        }
        return false
      }
    })
    await opened(t, browser, site, { login: true })
    await challenge(browser, 1)
    await dashboard(browser, site, ['edge-1', 'hidden-2'])
    await detail(browser, site)
    await browser.click('button[title="Theme Settings"]')
    await browser.wait('!!document.querySelector(".modal-box button")', 'settings modal chunk loaded')
    await browser.click('.modal-box button', '3')
    await browser.click('.modal-box button', 'Save to Server')
    await browser.wait('document.querySelector(".modal-box")?.textContent.includes("Saved to server theme_options.")', 'theme save acknowledgement')
    await browser.click('.modal-box button[aria-label="Close"]')
    assert.deepEqual(records(http(site)), [
      ['/api/config', 200, null, null],
      ['/api/config', 200, 'qa-challenge-1', null],
      ['/api/servers', 200, null, 'qa-verified-1'], ['/api/server', 200, null, 'qa-verified-1'],
      ['/api/history/all', 200, null, 'qa-verified-1'], ['/api/theme_options', 200, null, 'qa-verified-1']
    ])
    assert.deepEqual(http(site).find(({ method }) => method === 'POST').body, { theme_options: {
      viewMode: 'grid', gridColumns: 3, showSummary: true, showThreeNetOnCard: true, showPriceAndExpiry: true,
      cardDensity: 'comfortable', blurOfflineCards: true, chartShowStats: true, chartAreaFill: true, liquidGlass: true, glassMode: 'enhanced'
    } })
    assert.deepEqual(ws(site).map(({ status, query, cookie }) => [status, query, cookie]), [
      [101, { subscribe: 'all' }, true], [101, { subscribe: 'edge-1' }, true]
    ])
    const beforeErrors = http(site).length
    const pageTime = await browser.run('performance.timeOrigin')
    await browser.click('.filter-pill', '30m')
    await challenge(browser, 2)
    await dom(browser, '.banner.error span', 'Still forbidden after verification')
    assert.equal(await browser.run(storage(verifiedKey)), null, 'failed _retried403 must clear the rejected credential')
    assert.equal(await browser.run('performance.timeOrigin'), pageTime)
    assert.deepEqual(await browser.run('window.qaChallenges'), ['qa-site-key', 'qa-site-key'])
    await browser.click('.filter-pill', '1h')
    await admin(browser, site)
    assert.equal(await browser.run(storage('jwt_token')), null)
    assert.deepEqual(records(http(site).slice(beforeErrors)), [
      ['/api/history/all', 403, null, 'qa-verified-1'],
      ['/api/config', 200, 'qa-challenge-2', null],
      ['/api/history/all', 403, null, 'qa-verified-2'],
      ['/api/history/all', 401, null, null]
    ])
    assert.ok(http(site).every(({ authorization }) => authorization === bearer))
  })

  await t.test('Turnstile takes pointer priority during settings save; reset uses the new server defaults immediately', async (t) => {
    const site = await mockSite(t, {
      assets, isPublic: false, turnstile: true,
      config: { theme_options: { viewMode: 'grid', gridColumns: 4, showSummary: true } },
      normalizeThemeOptions: (options) => ({ ...options, showSummary: false })
    })
    await opened(t, browser, site, { login: true })
    await challenge(browser, 1)
    await dashboard(browser, site, ['edge-1', 'hidden-2'])
    await browser.click('button[title="Theme Settings"]')
    const settings = '.modal-backdrop:not(.turnstile-backdrop) .modal-box'
    await browser.wait(`!!document.querySelector(${JSON.stringify(settings)})`, 'settings modal chunk loaded')
    const columns = `${settings} .opt-row:nth-of-type(3) .filter-pill.active`
    const summary = `${settings} input[type="checkbox"]`
    assert.equal(await browser.run(text(columns)), '4')
    assert.equal(await browser.run(`document.querySelector(${JSON.stringify(summary)}).checked`), true)
    await browser.click(`${settings} button`, '3')
    site.expire()
    await browser.click(`${settings} button`, 'Save to Server')
    await browser.wait('!!document.querySelector("#qa-turnstile")', 'verification above the open settings dialog')
    const layers = await browser.run(`(() => {
      const challenge = document.querySelector('#qa-turnstile');
      const preferences = document.querySelector(${JSON.stringify(settings)});
      const rect = challenge.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      return { x, y, pointerReachesChallenge: challenge.contains(document.elementFromPoint(x, y)),
        verification: Number(getComputedStyle(challenge.closest('.modal-backdrop')).zIndex),
        settings: Number(getComputedStyle(preferences.closest('.modal-backdrop')).zIndex) };
    })()`)
    assert.ok(layers.verification > layers.settings, 'both dialogs are open and the challenge is on top')
    assert.equal(layers.pointerReachesChallenge, true)
    const pointer = { x: layers.x, y: layers.y, button: 'left', clickCount: 1 }
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pointer })
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pointer })
    await browser.wait(`${text(settings)}?.includes("Saved to server theme_options.")`, 'server acknowledges the retry')
    assert.equal(await browser.run(`document.querySelector(${JSON.stringify(summary)}).checked`), true, 'draft is still the submitted choice')
    await browser.click(`${settings} button`, 'Reset Default')
    await browser.wait(`${text(settings)}?.includes("Restored site defaults.")`, 'reset acknowledgement')
    assert.equal(await browser.run(text(columns)), '3', 'reset must not restore the stale startup default of four columns')
    assert.equal(await browser.run(`document.querySelector(${JSON.stringify(summary)}).checked`), false, 'reset uses the acknowledged server normalization')
    assert.equal(await browser.run(storage('cfsm_mono_theme_options')), null)
    // Boot phase records: config, challenge exchange, servers (200) — save flow starts after those three.
    assert.deepEqual(records(http(site).slice(3)), [
      ['/api/theme_options', 403, null, 'qa-verified-1'],
      ['/api/config', 200, 'qa-challenge-2', null],
      ['/api/theme_options', 200, null, 'qa-verified-2']
    ])
    assert.deepEqual(await browser.run('window.qaChallenges'), ['qa-site-key', 'qa-site-key'])
  })

  for (const login of [true, false]) {
    await t.test(`Workers and Agent upgrade pills are ${login ? 'visible when signed in' : 'absent for visitors'}`, async (t) => {
      const site = await mockSite(t, {
        assets, node: makeNode({ agent_version: '1.3.2' }),
        config: { version: '2.7.12 Beta', last_workers_version: '2.7.12', last_agent_version: 'v1.3.3' }
      })
      await opened(t, browser, site, { login, hash: '#/server/edge-1' })
      await dom(browser, 'h1', 'QA Edge')
      await dom(browser, '.header-actions a[href="/admin#/admin"]', login ? 'Admin' : 'Sign In')
      const worker = 'footer .update-pill'
      const agent = '.detail-hero .agent-update-pill'
      assert.equal(await browser.run('document.querySelector("footer a").title'), 'CF Server Monitor 2.7.12 Beta')
      assert.equal(await browser.run(`Array.from(document.querySelectorAll('.hero-badges .pill'), el =>
        el.textContent.trim()).includes('Agent 1.3.2')`), true)
      if (login) {
        await dom(browser, worker, 'Update 2.7.12')
        await dom(browser, agent, 'Update v1.3.3')
      } else {
        assert.equal(await browser.run(`document.querySelectorAll('${worker}, ${agent}').length`), 0)
      }
    })
  }

  await t.test('display and chart settings apply immediately and reload from the saved server defaults', async (t) => {
    const node = makeNode({ report_timestamp: Date.now() - 360000 })
    const site = await mockSite(t, { assets, node, hiddenNode: null })
    await opened(t, browser, site, { login: true })
    await dashboard(browser, site)
    const card = 'article.card'
    const cardAppearance = () => browser.run(`(() => {
      const card = document.querySelector('${card}');
      const metrics = card.querySelector('.card-metrics-wrap');
      return [card.classList.contains('is-compact'), card.classList.contains('is-offline'),
        metrics.classList.contains('blurred'), getComputedStyle(metrics).filter,
        document.documentElement.classList.contains('liquid-glass'),
        !!document.querySelector('.liquid-ambient'),
        getComputedStyle(card).backdropFilter];
    })()`)
    const original = await cardAppearance()
    assert.deepEqual(original.slice(0, 3), [false, true, true])
    assert.match(original[3], /blur\(/)
    assert.deepEqual(original.slice(4, 6), [true, true])
    assert.match(original[6], /blur\(/)

    await browser.click('button[title="Theme Settings"]')
    await browser.wait('!!document.querySelector(".modal-box .opt-row button")', 'settings modal chunk loaded')
    await browser.click('.modal-box .opt-row button', 'Compact')
    await browser.click('.modal-box button', 'Off')
    for (const label of ['Blur Offline Metrics', 'Show Chart Min / Avg / Max', 'Chart Area Fill']) {
      assert.deepEqual(await browser.run(`(() => {
        const row = [...document.querySelectorAll('.modal-box label.opt-row')]
          .find(el => el.firstElementChild.textContent.trim() === ${JSON.stringify(label)});
        const input = row.querySelector('input');
        const before = input.checked; input.click(); return [before, input.checked];
      })()`), [true, false], label)
    }
    await browser.click('.modal-box button', 'Save to Server')
    await dom(browser, '.modal-box .status-msg', 'Saved to server theme_options.')
    const post = http(site).filter(({ method }) => method === 'POST')
    assert.deepEqual(post.map(({ path, status, authorization, body }) => [path, status, authorization, body]), [
      ['/api/theme_options', 200, bearer, { theme_options: {
        viewMode: 'grid', gridColumns: 4, showSummary: true, showThreeNetOnCard: true, showPriceAndExpiry: true,
        cardDensity: 'compact', blurOfflineCards: false, chartShowStats: false, chartAreaFill: false, liquidGlass: false, glassMode: 'off'
      } }]
    ])
    assert.deepEqual(await cardAppearance(), [true, true, false, 'none', false, false, 'none'])

    const pageTime = await browser.run('performance.timeOrigin')
    await browser.run('localStorage.removeItem("cfsm_mono_theme_options")')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait(`performance.timeOrigin !== ${pageTime} && !!document.querySelector('article.card.is-compact')`,
      'reloaded dashboard uses server-saved compact density')
    assert.deepEqual(await cardAppearance(), [true, true, false, 'none', false, false, 'none'])
    await browser.click(card)
    const cpuChart = await chartPanel(browser, 'CPU & Memory History')
    assert.ok(await browser.run(`document.querySelectorAll('${cpuChart} .chart-svg polyline').length > 0`))
    assert.equal(await browser.run(`document.querySelectorAll('${cpuChart} .chart-stats, ${cpuChart} .chart-svg path[fill^="url("]').length`), 0,
      'chart keeps its lines but not its stats or gradient fill')
  })

  await t.test('glass modes preview, cancel, save locally and reset to the legacy site preference', async (t) => {
    const site = await mockSite(t, { assets, config: { theme_options: { liquidGlass: false } } })
    await opened(t, browser, site)
    await dashboard(browser, site)
    const mode = 'document.documentElement.dataset.glass'
    assert.equal(await browser.run(mode), 'off')
    const open = async () => {
      await browser.click('button[title="Theme Settings"]')
      await browser.wait('!!document.querySelector(".modal-box .opt-row button")', 'preferences')
    }
    await open()
    await browser.click('.modal-box button', 'Enhanced')
    await browser.wait('getComputedStyle(document.querySelector(".header-inner")).backdropFilter.includes("url(")', 'optical backdrop')
    const knob = await browser.run(`(async () => {
      const box = document.querySelector('.modal-box')
      await Promise.all(box.getAnimations().map(animation => animation.finished))
      const input = box.querySelector('.switch input')
      input.scrollIntoView({ block: 'center' })
      const r = input.getBoundingClientRect()
      return { left: r.left + 8, right: r.right - 8, y: r.top + r.height / 2 }
    })()`)
    for (const [type, x] of [['mousePressed', knob.right], ['mouseMoved', knob.left], ['mouseReleased', knob.left]]) {
      await browser.send('Input.dispatchMouseEvent', {
        type, x, y: knob.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1
      })
    }
    assert.equal(await browser.run(`document.querySelector('.switch input').checked`), false)
    await browser.click('.modal-box [aria-label="Close"]')
    assert.equal(await browser.run(mode), 'off')
    assert.equal(await browser.run(`document.querySelectorAll('filter[id^="mono-lens-"]').length`), 0)
    await open()
    assert.equal(await browser.run(`document.querySelector('.switch input').checked`), true)
    await browser.click('.modal-box button', 'Standard')
    await browser.click('.modal-box button', 'Apply Locally')
    await browser.click('.modal-box [aria-label="Close"]')
    assert.equal(await browser.run(mode), 'standard')
    assert.equal(await browser.run(`JSON.parse(${storage('cfsm_mono_theme_options')}).glassMode`), 'standard')
    await open()
    await browser.click('.modal-box button', 'Reset Default')
    assert.equal(await browser.run(mode), 'off')
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
  })

  await t.test('dragging the time lens requests only the committed range', async (t) => {
    const site = await mockSite(t, { assets })
    await opened(t, browser, site)
    await dashboard(browser, site)
    await detail(browser, site)
    const [start, middle, end] = await browser.run(`Array.from(document.querySelectorAll('.range-scroll button'), el => {
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })`)
    const mouse = (type, pos) => browser.send('Input.dispatchMouseEvent', {
      type, ...pos, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1
    })
    await mouse('mousePressed', start)
    await mouse('mouseMoved', middle)
    await mouse('mouseMoved', end)
    await mouse('mouseReleased', end)
    await dom(browser, '.range-scroll .active', '1h')
    await until(() => http(site).filter(({ path }) => path === '/api/history/all').length === 2, 'history loaded')
    assert.deepEqual(http(site).filter(({ path }) => path === '/api/history/all').map(r => r.query.hours), ['0.167', '1'])
  })

  await t.test('liquid glass enables ambient light field, pointer specular glint, and dark mode toggle', async (t) => {
    await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    t.after(() => browser.send('Emulation.setEmulatedMedia', { features: [] }))
    const site = await mockSite(t, { assets })
    await opened(t, browser, site)
    await dashboard(browser, site)
    const initial = await browser.run(`(() => {
      const card = document.querySelector('article.card');
      const ambient = document.querySelector('.liquid-ambient');
      return {
        liquidClass: document.documentElement.classList.contains('liquid-glass'),
        isDark: document.documentElement.classList.contains('dark'),
        ambientDisplay: ambient ? getComputedStyle(ambient).display : null,
        cardBackdrop: getComputedStyle(card).backdropFilter
      };
    })()`)
    assert.equal(initial.liquidClass, true)
    assert.equal(initial.ambientDisplay, 'block')
    assert.match(initial.cardBackdrop, /blur\(/)

    const rect = await browser.run(`(() => {
      const card = document.querySelector('article.card');
      card.scrollIntoView({ block: 'center' });
      const r = card.getBoundingClientRect();
      return { x: r.left + r.width * 0.75, y: r.top + r.height * 0.25 };
    })()`)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x - 4, y: rect.y, pointerType: 'mouse' })
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, pointerType: 'mouse' })
    await browser.wait(`!!document.querySelector('article.card').style.getPropertyValue('--glass-mx')`, 'pointer glint CSS vars updated')

    await browser.click('button[aria-label="Toggle theme"]')
    assert.deepEqual(await browser.run(`[document.documentElement.classList.contains('dark'), document.documentElement.classList.contains('liquid-glass')]`), [
      !initial.isDark, true
    ])
  })

  await t.test('liquid glass hides ambient orbs when custom_bg is active while preserving glass blur', async (t) => {
    const bgSvg = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%228%22%20height%3D%228%22%3E%3Crect%20width%3D%228%22%20height%3D%228%22%20fill%3D%22black%22%2F%3E%3C%2Fsvg%3E'
    const bgSite = await mockSite(t, { assets, config: { custom_bg: bgSvg } })
    await opened(t, browser, bgSite)
    await dashboard(browser, bgSite)
    const customBgState = await browser.run(`(() => {
      const ambient = document.querySelector('.liquid-ambient');
      const card = document.querySelector('article.card');
      return {
        hasCustomBg: document.body.classList.contains('has-custom-bg'),
        ambientDisplay: ambient ? getComputedStyle(ambient).display : null,
        cardBackdrop: getComputedStyle(card).backdropFilter
      };
    })()`)
    assert.equal(customBgState.hasCustomBg, true)
    assert.equal(customBgState.ambientDisplay, 'none')
    assert.match(customBgState.cardBackdrop, /blur\(/)
  })

  await t.test('card runtime switches and detail charts preserve disabled, timeout and measured zero', async (t) => {
    const site = await mockSite(t, {
      assets, config: { show_tf: false, show_three_net_details: false },
      runtime: { show_tf: 'true', show_three_net_details: true, custom_ct_name: 'Timeout ISP',
        custom_cu_name: 'Zero ISP', custom_cm_name: 'Disabled ISP' }
    })
    await opened(t, browser, site)
    await dashboard(browser, site)
    const card = await browser.run(`({
      values: Array.from(document.querySelectorAll('.ping-item'), el => Array.from(el.children, part => part.textContent.trim())),
      traffic: document.querySelector('article.card').textContent.includes('Traffic'),
      totals: !!document.querySelector('.net-bar .net-group.muted'),
      flag: document.querySelector('.flag-icon')?.getAttribute('src')
    })`)
    assert.deepEqual(card, { values: [['Timeout ISP', 'Timeout', 'Timeout'], ['Zero ISP', '0 ms', '0%']],
      traffic: true, totals: true, flag: '/flags/cn.svg' })
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
    await detail(browser, site)
    const selectedCharts = await browser.run(`[...document.querySelectorAll('.chart-panel')].filter(panel =>
      /Latency History|Packet Loss/.test(panel.querySelector('.chart-title').textContent)).map(panel => ({
        title: panel.querySelector('.chart-title').textContent.trim(),
        legend: [...panel.querySelectorAll('.legend-item')].map(el => [el.children[1].textContent, el.children[2]?.textContent]),
        lines: panel.querySelectorAll('polyline').length
      }))`)
    assert.deepEqual(selectedCharts, [
      { title: 'Latency History (ms)', legend: [['Timeout ISP', 'Timeout'], ['Zero ISP', '0 ms']], lines: 1 },
      { title: 'Packet Loss (%)', legend: [['Timeout ISP', 'Timeout'], ['Zero ISP', '0%']], lines: 1 }
    ])
    assert.deepEqual(http(site).slice(2).map(({ path, query }) => [path, query]), [
      ['/api/server', { id: 'edge-1' }], ['/api/history/all', { id: 'edge-1', hours: '0.167' }]
    ])
  })

  await t.test('card ping and loss windows are evaluated independently of each other and of live loss flags', async (t) => {
    const node = makeNode({
      ping_ct: null, loss_ct: false, loss_cu: 'false', loss_cm: false, loss_bd: 25,
      ping: [{ ct: 23, cu: 0, cm: false, bd: false }],
      loss: [{ ct: false, cu: 0, cm: null, bd: 'false' }]
    })
    const site = await mockSite(t, { assets, node, runtime: {
      show_three_net_details: true, custom_ct_name: 'Ping only', custom_cu_name: 'Zero', custom_cm_name: 'Loss only'
    } })
    await opened(t, browser, site)
    await dashboard(browser, site)
    assert.deepEqual(await browser.run(`Array.from(document.querySelectorAll('.ping-item'), el => [
      el.querySelector('.ping-name').textContent.trim(),
      el.querySelector('.ping-val').textContent.trim(),
      el.querySelector('.ping-loss')?.textContent.trim() ?? null
    ])`), [['Ping only', '23 ms', null], ['Zero', '0 ms', '0%'], ['Loss only', '-', 'Timeout']])
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
  })

  await t.test('disabled card switches hide traffic and three-net; an entirely timed-out chart still hovers', async (t) => {
    const node = makeNode({ ping_cu: false, loss_cu: false })
    const site = await mockSite(t, {
      assets, node, config: { show_tf: true, show_three_net_details: true },
      runtime: { show_tf: 'false', show_three_net_details: 'false', custom_ct_name: 'Timeout ISP' },
      history: [1, 2].map((i) => ({ timestamp: Date.now() - i * 60000, cpu: 0, ping_ct: null, ping_cu: false }))
    })
    await opened(t, browser, site)
    await dashboard(browser, site)
    assert.equal(await browser.run(`!!document.querySelector('.ping-strip, .net-bar .net-group.muted')`), false)
    assert.equal(await browser.run(`document.querySelector('article.card').textContent.includes('Swap')`), true)
    await browser.click('button', 'Table')
    assert.equal(await browser.run(`Array.from(document.querySelectorAll('th'), el => el.textContent.trim()).includes('Traffic')`), false)
    await browser.click('button', 'Cards')
    await detail(browser, site)
    assert.equal(await browser.run('!!document.querySelector(".traffic-breakdown")'), false, 'show_tf false also hides monthly quota on detail')
    const point = await browser.run(`(() => {
      const panel = [...document.querySelectorAll('.chart-panel')].find(el => el.textContent.includes('Latency History'));
      const stage = panel?.querySelector('.chart-stage');
      if (!stage) return null;
      stage.scrollIntoView({ block: 'center' });
      const { left, top, width, height } = stage.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2, polylines: stage.querySelectorAll('polyline').length };
    })()`)
    assert.ok(point, 'all-timeout chart has a hoverable stage')
    assert.equal(point.polylines, 0, 'timeouts are never drawn as zero')
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
    await dom(browser, '.tooltip-val.is-timeout', 'Timeout')
    assert.equal(await browser.run(`document.querySelector('.chart-tooltip .tooltip-name').textContent.trim()`), 'Timeout ISP')
    assert.equal(await browser.run(`document.querySelectorAll('.hover-dot').length`), 0)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
    await browser.wait('!document.querySelector(".chart-tooltip")', 'tooltip dismissed on mouseleave')
  })

  await t.test('chart uses HTML axis ticks, adaptive speed units, long dates and interactive series statistics', async (t) => {
    const mib = 1024 ** 2
    const history = [2, 4, 6].map((speed, i) => ({
      timestamp: Date.UTC(2026, 0, 3, i * 11), net_in_speed: speed * mib, net_out_speed: (i + 1) * 512 * 1024
    }))
    const midnightHistory = [9e15, Date.UTC(2026, 0, 3, 23, 40), Date.UTC(2026, 0, 4, 0, 10)]
      .map((timestamp, i) => ({ ...history[i], timestamp }))
    const site = await mockSite(t, { assets, route({ entry, json }) {
      if (entry.path !== '/api/history/all' || !['24', '1'].includes(entry.query.hours)) return false
      json(200, { data: { history: entry.query.hours === '24' ? history : midnightHistory } })
      return true
    } })
    await browser.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' })
    t.after(() => browser.send('Emulation.setTimezoneOverride', { timezoneId: '' }))
    await opened(t, browser, site, { hash: '#/server/edge-1' })
    await dom(browser, 'h1', 'QA Edge')
    await browser.click('.range-scroll .filter-pill', '24h')
    const panel = await chartPanel(browser, 'Network Speed History')
    await browser.wait(`document.querySelectorAll('${panel} .chart-svg polyline').length === 2`, 'both long-range series')
    const chart = await browser.run(`(() => {
      const panel = document.querySelector('${panel}');
      const axis = panel.querySelector('.y-axis-col');
      return {
        htmlAxis: axis instanceof HTMLElement,
        ticks: [...axis.querySelectorAll('.y-tick')].map(el => el.textContent.trim()),
        svgText: panel.querySelectorAll('svg text').length,
        dates: [...panel.querySelectorAll('.chart-x-axis span')].map(el => el.textContent.trim()),
        marks: [...panel.querySelectorAll('.stat-item:first-child .stat-vals > span')].map(el => el.textContent.trim()),
        filled: !!panel.querySelector('.chart-svg path[fill^="url("]')
      };
    })()`)
    assert.equal(chart.htmlAxis, true)
    assert.ok(chart.ticks.some((tick) => tick.endsWith('MB/s')))
    assert.equal(chart.svgText, 0)
    assert.ok(new Set(chart.dates).size >= 2)
    assert.ok(chart.dates.every((date) => /^\d{2}-\d{2} \d{2}:\d{2}$/.test(date)), chart.dates.join(', '))
    assert.deepEqual(chart.marks, ['Min 2.0 MB/s', 'Avg 4.0 MB/s', 'Max 6.0 MB/s'])
    assert.equal(chart.filled, true)

    const legend = `${panel} .legend-item:first-child`
    await browser.click(legend)
    assert.equal(await browser.run(`document.querySelector('${legend}').getAttribute('aria-pressed')`), 'false')
    assert.equal(await browser.run(`document.querySelectorAll('${panel} .chart-svg polyline').length`), 1)
    await dom(browser, `${panel} .stat-item .stat-label`, 'TX')
    await browser.click(legend)
    assert.equal(await browser.run(`document.querySelector('${legend}').getAttribute('aria-pressed')`), 'true')
    assert.equal(await browser.run(`document.querySelectorAll('${panel} .chart-svg polyline, ${panel} .stat-item').length`), 4)

    await browser.click('.range-scroll .filter-pill', '1h')
    const axisTicks = `${panel} .chart-x-axis span`
    await dom(browser, `${axisTicks}:first-child`, '01-03 23:40')
    const midnightTicks = await browser.run(`Array.from(document.querySelectorAll('${axisTicks}'), el =>
      ({ label: el.textContent.trim(), left: parseFloat(el.style.left) }))`)
    assert.deepEqual(midnightTicks.map(({ label }) => label), ['01-03 23:40', '01-04 00:10'],
      'the out-of-range timestamp does not render a tick or NaN label')
    assert.ok(Math.abs(midnightTicks[0].left - 50) < 1, 'the missing first timestamp does not shift the middle tick')
    assert.deepEqual(http(site).filter(({ path }) => path === '/api/history/all').map(({ query }) => query.hours), ['0.167', '24', '1'])
  })

  await t.test('LineChart sorts timestamps with their values and uses shared coordinates for unequal series lengths', async (t) => {
    const site = await mockSite(t, { assets: await buildChartFixture(t) })
    await browser.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' })
    t.after(() => browser.send('Emulation.setTimezoneOverride', { timezoneId: '' }))
    await opened(t, browser, site)
    await browser.wait('!!document.querySelector("#mixed .chart-svg polyline")', 'chart fixture mounted')
    const chart = await browser.run(`(() => {
      const ticks = id => Array.from(document.querySelectorAll('#' + id + ' .chart-x-axis span'), el => el.textContent);
      const points = Array.from(document.querySelectorAll('#mixed polyline'), el =>
        el.getAttribute('points').split(' ').map(pair => pair.split(',').map(Number)));
      return { mixed: ticks('mixed'), one: ticks('one'), two: ticks('two'), sameMinute: ticks('same-minute'), points };
    })()`)
    assert.deepEqual(chart.mixed, ['12:00', '12:10', '12:20'])
    assert.deepEqual(chart.one, ['12:00'])
    assert.deepEqual(chart.two, ['12:00', '12:10'])
    assert.deepEqual(chart.sameMinute, ['12:00'], 'two samples in the same minute must not duplicate the label')
    const [full, start, end] = chart.points
    assert.deepEqual(chart.points.map((line) => line.length), [3, 1, 1], 'missing middle sample splits the shorter series')
    assert.ok(full[0][0] < full[1][0] && full[1][0] < full[2][0])
    assert.ok(full[0][1] > full[1][1] && full[1][1] > full[2][1])
    assert.deepEqual([start[0][0], end[0][0]], [full[0][0], full[2][0]], 'both series use the same X positions')

    await browser.run('document.querySelector("#mixed .chart-stage").focus()')
    for (const [key, time, values] of [
      ['Home', '01-03 12:00:00', ['20%', '40%']],
      ['ArrowRight', '01-03 12:10:00', ['50%']],
      ['End', '01-03 12:20:00', ['80%', '60%']]
    ]) {
      await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key })
      await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key })
      await dom(browser, '#mixed .tooltip-time', time)
      assert.deepEqual(await browser.run(`Array.from(document.querySelectorAll('#mixed .tooltip-val'), el => el.textContent.trim())`), values)
      assert.equal(await browser.run('document.querySelectorAll("#mixed .hover-dot").length'), values.length)
    }
  })

  await t.test('detail renders quota, named three-state probes, tags, six disk metrics and GPU history', async (t) => {
    const gib = 1024 ** 3
    const mib = 1024 ** 2
    const disk = { read_bps: 2 * mib, write_bps: 4 * mib, read_iops: 1500, write_iops: 600, await_ms: 2.5, util: 63 }
    const node = makeNode({
      traffic_limit: '4GB', net_rx_monthly: gib, net_tx_monthly: 2 * gib, traffic_calc_type: 'max', reset_day: '17',
      tags: ' edge, gpu , edge,  ', ping_node_1: 0, loss_node_1: 0,
      ping_bd: false, loss_bd: 12,
      gpu_info: [null, { id: 0, name: 'QA GPU', info: null }, { id: 1, name: 'Idle GPU', info: 0 }],
      disk
    })
    const history = [1, 2].map((i) => ({
      timestamp: Date.now() - (3 - i) * 60000,
      disk: Object.fromEntries(Object.entries(disk).map(([key, value]) => [key, value / i])),
      gpu_info: JSON.stringify([{ id: 0, name: 'QA GPU', info: 20 * i }])
    }))
    const site = await mockSite(t, {
      assets, node, history,
      runtime: { show_tf: true, custom_ct_name: 'Timeout ISP', custom_cu_name: 'Zero ISP',
        custom_cm_name: 'Disabled ISP', custom_bd_name: 'Loss Only', node_1_name: 'QA Custom Probe' }
    })
    await opened(t, browser, site, { hash: '#/server/edge-1' })
    await dom(browser, 'h1', 'QA Edge')
    const output = await browser.run(`(() => {
      const monthly = document.querySelector('.traffic-breakdown').closest('section');
      const texts = (scope, selector) => [...scope.querySelectorAll(selector)].map(el => el.textContent.trim());
      const gpu = [...document.querySelectorAll('section.section-block')]
        .find(el => el.querySelector('.section-title')?.textContent.trim() === 'GPU');
      const lossOnly = [...document.querySelectorAll('.probe-card')]
        .find(el => el.querySelector('.probe-label').textContent === 'Loss Only');
      return {
        quota: texts(monthly, '.section-title, .section-title-group .pill, .meter-val, .meter-sub'),
        tags: texts(document, '.hero-identity .tag-pill'),
        probes: [...document.querySelectorAll('.probe-card')].map(el => texts(el, '.probe-label, .probe-ping, .probe-loss')),
        lossOnly: lossOnly.querySelector('.probe-metrics').textContent.trim(),
        gpu: [...gpu.querySelectorAll('.meter-block')].map(el => texts(el, '.meter-label, .meter-val')),
        disk: [...document.querySelectorAll('.disk-chip')].map(el => texts(el, 'span, b'))
      };
    })()`)
    assert.deepEqual(output.quota, ['Monthly Traffic', 'Max Dir', 'Resets day 17', '50.0%', '2.00 GB / 4.00 GB'])
    assert.deepEqual(output.tags, ['edge', 'gpu'])
    assert.deepEqual(output.probes, [
      ['Timeout ISP', 'Timeout', 'Timeout'], ['Zero ISP', '0 ms', '0%'], ['Loss Only', '12%'], ['QA Custom Probe', '0 ms', '0%']
    ])
    assert.equal(output.lossOnly, '12%', 'a loss-only probe must not show a placeholder for disabled latency')
    assert.deepEqual(output.gpu, [['QA GPU', '-'], ['Idle GPU', '0.0%']], 'unknown GPU usage is distinct from measured zero')
    assert.deepEqual(output.disk, [
      ['Read', '2.0 MB/s'], ['Write', '4.0 MB/s'], ['Read IOPS', '1.5K'],
      ['Write IOPS', '600'], ['Await', '2.5 ms'], ['Util', '63%']
    ])
    const diskChart = await chartPanel(browser, 'Disk IO Throughput')
    for (const [tab, title, series, min] of [
      ['Throughput', 'Disk IO Throughput', ['Read', 'Write'], '1.0 MB/s'],
      ['IOPS', 'Disk IOPS', ['Read IOPS', 'Write IOPS'], '750 IOPS'],
      ['Util', 'Disk Utilization (%)', ['Util'], '31.5%'],
      ['Await', 'Disk Await Latency (ms)', ['Await'], '1.3 ms']
    ]) {
      await browser.click(`${diskChart} .disk-tab`, tab)
      await dom(browser, `${diskChart} .chart-title`, title)
      await dom(browser, `${diskChart} .disk-tab.active`, tab)
      assert.deepEqual(await browser.run(`Array.from(document.querySelectorAll('${diskChart} .legend-item > span:nth-child(2)'),
        el => el.textContent.trim())`), series)
      assert.equal(await browser.run(`document.querySelectorAll('${diskChart} .chart-svg polyline').length`), series.length)
      await dom(browser, `${diskChart} .stat-item:first-child .stat-vals span:first-child b`, min)
      if (tab === 'Util') {
        assert.deepEqual(await browser.run(`Array.from(document.querySelectorAll('${diskChart} .y-tick'),
          el => el.textContent.trim())`), ['0%', '50%', '100%'])
      }
    }
    const gpu = await chartPanel(browser, 'GPU Utilization History (%)')
    await dom(browser, `${gpu} .legend-item > span:nth-child(2)`, 'QA GPU')
    assert.equal(await browser.run(`document.querySelectorAll('${gpu} .chart-svg polyline').length`), 1)

    const session = await until(() => site.sessions[0], 'detail WebSocket')
    sendSample(session, Date.now(), { ping_node_1: 27, loss_node_1: null, disk: { ...disk, util: 72 } })
    await dom(browser, '.probe-card:last-child .probe-ping', '27 ms')
    await dom(browser, '.probe-card:last-child .probe-loss', 'Timeout')
    await dom(browser, '.disk-chip:last-child b', '72%')
    assert.deepEqual(http(site).map(({ path }) => path).sort(), ['/api/config', '/api/history/all', '/api/server'])
  })

  await t.test('configured WS deadline disconnects without background reconnect; explicit Resume opens a new session', async (t) => {
    const site = await mockSite(t, { assets, config: { frontend_ws_timeout_minutes: 0.02 } })
    await opened(t, browser, site)
    const session = await dashboard(browser, site)
    await dom(browser, '.ws-pill .ws-pill-text', 'Live')
    await browser.wait('document.querySelector(".banner .btn-primary")?.textContent.trim() === "Resume Live"', 'dashboard timeout prompt')
    await dom(browser, '.ws-pill .ws-pill-text', 'Paused')
    await until(() => session.closed, 'timed-out WS closed')
    await delay(1600)
    assert.equal(site.sessions.length, 1)
    assert.equal(session.closed, true)
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
    await browser.click('.banner .btn-primary', 'Resume Live')
    await until(() => site.sessions[1]?.messages.length, 'manual reconnect')
    await dom(browser, '.ws-pill .ws-pill-text', 'Live')
    assert.deepEqual(site.sessions[1].messages, [{ type: 'subscribe', scope: 'all', ids: ['edge-1'] }])
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
  })

  await t.test('a failed detail route does not retain the previous node WS timeout or timestamp', async (t) => {
    const gate = Promise.withResolvers()
    t.after(gate.resolve)
    const site = await mockSite(t, { assets, config: { frontend_ws_timeout_minutes: 0.02 },
      async route({ entry, json }) {
        if (entry.path !== '/api/server' || entry.query.id !== 'missing-b') return false
        await gate.promise
        json(503, { error: 'Node B is unavailable' })
        return true
      } })
    await opened(t, browser, site, { hash: '#/server/edge-1' })
    await dom(browser, 'h1', 'QA Edge')
    const session = await until(() => site.sessions[0], 'node A WebSocket')
    await dom(browser, '.ws-pill .ws-pill-text', 'Paused')
    await until(() => session.closed, 'node A socket closed on timeout')
    assert.match(await browser.run('document.querySelector(".ws-pill").title'), /^Paused .*Updated \d{2}:\d{2}:\d{2}$/)
    const pageTime = await browser.run('performance.timeOrigin')

    await browser.run('location.hash = "#/server/missing-b"')
    const pending = await until(() => http(site).find(({ path, query }) => path === '/api/server' && query.id === 'missing-b'),
      'node B request reaches the server')
    assert.equal(pending.status, null)
    assert.equal(await browser.run('!!document.querySelector(".ws-pill")'), false, 'previous badge and tooltip are removed while B loads')
    gate.resolve()
    await dom(browser, '.banner.error span', 'Node B is unavailable')
    assert.equal(pending.status, 503)
    assert.equal(await browser.run('!!document.querySelector(".ws-pill, main h1, .banner .btn-primary")'), false)
    assert.equal(await browser.run('performance.timeOrigin'), pageTime, 'node switch is in the same document')
    assert.deepEqual(ws(site).map(({ query }) => query.subscribe), ['edge-1'])
  })

  await t.test('secondary WS waits for its own config and honors its deadline, which detail reuses', async (t) => {
    const gate = Promise.withResolvers()
    t.after(gate.resolve)
    const remote = await mockSite(t, {
      node: makeNode({ id: 'east', name: 'QA Remote', sort_order: 30 }),
      config: { frontend_ws_timeout_minutes: 0.02 },
      async route({ entry }) {
        if (entry.path === '/api/config') await gate.promise
        return false
      }
    })
    const site = await mockSite(t, { assets, config: { frontend_ws_timeout_minutes: 0 } })
    await opened(t, browser, site, { bases: [site.origin, remote.origin] }, remote)
    const primary = await dashboard(browser, site)
    const config = await until(() => http(remote).find(({ path }) => path === '/api/config'), 'secondary config probe')
    assert.equal(config.status, null)
    assert.deepEqual(ws(remote), [], 'secondary must not open a socket with fallback settings while config is pending')
    await dom(browser, '.ws-pill .ws-pill-text', 'Partial')

    gate.resolve()
    const remoteDash = await until(() => remote.sessions[0]?.messages.length && remote.sessions[0], 'secondary WS subscription')
    assert.deepEqual(remoteDash.messages, [{ type: 'subscribe', scope: 'all', ids: ['east'] }])
    await dom(browser, '.ws-pill .ws-pill-text', 'Live')
    await until(() => remoteDash.closed, 'secondary dashboard deadline closes its socket')
    assert.equal(primary.closed, false, 'primary has no deadline')
    await dom(browser, '.ws-pill .ws-pill-text', 'Partial')
    assert.match(await browser.run('document.querySelector(".ws-pill").title'), /^Partial live \(some sites timed out or offline\)/)

    await browser.run(`[...document.querySelectorAll('article.card')]
      .find(el => el.querySelector('.card-name')?.textContent === 'QA Remote').click()`)
    await dom(browser, 'h1', 'QA Remote')
    // Per P1-4, route transition must NOT silently clear timeout or auto-reconnect.
    await dom(browser, '.banner .btn-primary', 'Resume')
    await delay(150)
    assert.equal(remote.sessions.length, 1, 'navigating to detail must not silently reconnect a timed-out base')
    await browser.click('.banner .btn-primary', 'Resume')
    const remoteDetail = await until(() => remote.sessions[1], 'secondary detail WS after explicit Resume')
    assert.deepEqual(remoteDetail.entry.query, { subscribe: 'east' })
    await until(() => remoteDetail.closed, 'secondary detail also times out')
    assert.deepEqual(http(remote).filter(({ path }) => path === '/api/config').map(({ status }) => status), [200],
      'switching to detail reuses the one successful secondary config read')
  })

  await t.test('dashboard-resume: only explicit Resume reconnects and subscribes after timeout and hide/show', async (t) => {
    const site = await mockSite(t, { assets, config: { frontend_ws_timeout_minutes: 0.02 } })
    await opened(t, browser, site)
    const session = await dashboard(browser, site)
    await dom(browser, '.banner .btn-primary', 'Resume Live')
    await until(() => session.closed, 'timed-out WS closed')
    await setHidden(browser, true)
    await setHidden(browser, false)
    await dom(browser, '.banner .btn-primary', 'Resume Live')
    await delay(1600)
    assert.equal(ws(site).length, 1, 'visibility change alone must never reconnect')
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
    await browser.click('.banner .btn-primary', 'Resume Live')
    await browser.wait('!document.querySelector(".banner .btn-primary")', 'resume click handled')
    const resumed = await until(() => site.sessions[1]?.messages.length && site.sessions[1], 'explicit resume subscription')
    assert.deepEqual(resumed.entry.query, { subscribe: 'all' })
    assert.equal(resumed.entry.status, 101)
    assert.deepEqual(resumed.messages, [{ type: 'subscribe', scope: 'all', ids: ['edge-1'] }])
    assert.equal(ws(site).length, 2)
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers', '/api/servers'],
      'Resume after hidden->visible while timed out must sync 1 REST /api/servers before reconnecting WS')
  })

  await t.test('dashboard hide cancels a queued WS flush and discards its samples before reconnect', async (t) => {
    const site = await mockSite(t, { assets })
    await opened(t, browser, site)
    const session = await dashboard(browser, site)
    await holdDashboardFlush(browser)
    const now = Date.now()
    sendSample(session, now + 2000, { cpu: 92 })
    await browser.wait(`${heldDashboardFlush} === 1`, 'WS frame received and flush pending')
    assert.equal(await browser.run(dashboardCpu('12.0')), true, 'queued sample has not rendered yet')

    await setHidden(browser, true)
    await until(() => session.closed, 'hidden dashboard closes its WebSocket')
    assert.equal(await browser.run(heldDashboardFlush), 0, 'hiding cancels the pending deadline')
    assert.equal(await browser.run(dashboardCpu('12.0')), true)
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])

    await setHidden(browser, false)
    const resumed = await until(() => site.sessions[1]?.messages.length && site.sessions[1], 'foreground dashboard subscription')
    assert.deepEqual(resumed.messages, [{ type: 'subscribe', scope: 'all', ids: ['edge-1'] }])
    // The queued frame had a later timestamp, so it would beat this frame if its payload survived hiding.
    sendSample(resumed, now + 1000, { cpu: 37 })
    await browser.wait(`${heldDashboardFlush} === 1`, 'post-reconnect WS flush pending')
    await browser.run('window.qaDashboardFlush.run()')
    await browser.wait(dashboardCpu('37.0'), 'only the post-reconnect sample renders')
    assert.equal(await browser.run(dashboardCpu('92.0')), false)
    assert.deepEqual(http(site).map(({ path, status }) => [path, status]), [
      ['/api/config', 200], ['/api/servers', 200], ['/api/servers', 200]
    ])
  })

  await t.test('dashboard retains newer same-second WS samples and reconciles complete-list summary with card status', async (t) => {
    const second = Math.floor(Date.now() / 1000) * 1000
    const site = await mockSite(t, {
      assets, isPublic: false, node: makeNode({ report_timestamp: second - 5000 }),
      hiddenNode: makeNode({ id: 'hidden-2', name: 'QA Hidden', is_hidden: '1', report_timestamp: second - 360000 })
    })
    await opened(t, browser, site, { login: true, intervalMaxMs: 100 })
    const session = await dashboard(browser, site, ['edge-1', 'hidden-2'])
    await holdDashboardFlush(browser)
    await browser.run(`window.qaNow = ${second + 950}; Date.now = () => window.qaNow;`)
    const summary = '.summary-card:first-child .summary-value'
    const cardStates = () => browser.run(`Array.from(document.querySelectorAll('article.card'), card => [
      card.querySelector('.card-name').textContent, !!card.querySelector('.status-dot.online')
    ])`)
    // The mock advertises both nodes as online; the complete list itself contains one stale node.
    await dom(browser, summary, '1 / 2')
    assert.deepEqual(await cardStates(), [['QA Edge', true], ['QA Hidden', false]])

    sendSample(session, second + 900, { cpu: 79 })
    sendSample(session, second + 100, { cpu: 21 })
    // The pong confirms both frames arrived before releasing their shared throttle timer.
    session.send({ type: 'ping' })
    await until(() => session.messages.some(({ type }) => type === 'pong'), 'both same-second frames delivered')
    assert.equal(await browser.run(heldDashboardFlush), 1)
    await browser.run('window.qaDashboardFlush.run()')
    await browser.wait(dashboardCpu('79.0'), 'newer CPU sample in the shared batch')

    sendSample(session, second + 200, { cpu: 33 })
    sendSample(session, second + 975, { ram_used: 768 })
    session.send({ type: 'ping' })
    await until(() => session.messages.filter(({ type }) => type === 'pong').length === 2, 'late CPU and newer RAM delivered together')
    assert.equal(await browser.run(heldDashboardFlush), 1)
    await browser.run('window.qaDashboardFlush.run()')
    await dom(browser, 'article.card .meter-block:nth-child(2) .meter-val', '75.0%')
    assert.equal(await browser.run(dashboardCpu('79.0')), true, 'new RAM cannot make an older CPU sample eligible')

    // The earlier CPU samples have expired, but the RAM-only sample still keeps the card online.
    await browser.run(`window.qaNow = ${second + 300950};`)
    await idleClockTicks(browser)
    assert.deepEqual(await cardStates(), [['QA Edge', true], ['QA Hidden', false]])
    await dom(browser, summary, '1 / 2')
    await browser.run(`window.qaNow = ${second + 300975};`)
    await dom(browser, summary, '0 / 2')
    assert.deepEqual(await cardStates(), [['QA Edge', false], ['QA Hidden', false]])
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
  })

  await t.test('detail visibility recovery refreshes the live snapshot and WS, never history or idle polling', async (t) => {
    const node = makeNode()
    const site = await mockSite(t, { assets, node })
    await opened(t, browser, site, { hash: '#/server/edge-1', intervalMaxMs: 100 })
    await dom(browser, 'h1', 'QA Edge')
    const session = await until(() => site.sessions[0], 'initial detail handshake')
    const chartLine = 'document.querySelector(".charts-grid .chart-panel polyline")?.getAttribute("points")'
    const initialHistory = await browser.wait(chartLine, 'rendered initial history')
    assert.deepEqual(http(site).map(({ path }) => path).sort(), ['/api/config', '/api/history/all', '/api/server'])
    assert.deepEqual(http(site).find(({ path }) => path === '/api/history/all').query, { id: 'edge-1', hours: '0.167' })
    await idleClockTicks(browser)
    assert.equal(http(site).length, 3, 'detail idle clock must not poll REST')
    await setHidden(browser, true)
    await until(() => session.closed, 'hidden detail closes the WS')
    assert.equal(http(site).length, 3)
    assert.equal(ws(site).length, 1)
    node.cpu = 75
    await setHidden(browser, false)
    const reopened = await until(() => site.sessions[1], 'reopened detail WS')
    await browser.wait('document.querySelector("main .summary-grid")?.textContent.includes("75.0%")', 'fresh detail metrics')
    await idleClockTicks(browser)
    assert.equal(await browser.run(chartLine), initialHistory, 'existing chart remains intact without reloading history')
    assert.deepEqual(http(site).slice(3).map(({ path, status, query }) => [path, status, query]), [
      ['/api/server', 200, { id: 'edge-1' }]
    ])
    assert.deepEqual(reopened.entry.query, { subscribe: 'edge-1' })
    assert.equal(reopened.entry.status, 101)
    assert.equal(ws(site).length, 2)
  })

  await t.test('detail visibility refresh preserves the in-flight 1h history result', async (t) => {
    const gate = Promise.withResolvers()
    t.after(gate.resolve)
    const node = makeNode()
    const now = Date.now()
    const site = await mockSite(t, { assets, node, async route({ entry, json }) {
      if (entry.path !== '/api/history/all' || entry.query.hours !== '1') return false
      await gate.promise
      json(200, { data: { history: [
        { timestamp: now - 2400000, cpu: 70 },
        { timestamp: now - 30000, cpu: 95 }
      ] } })
      return true
    } })
    await opened(t, browser, site, { hash: '#/server/edge-1' })
    const chartLine = 'document.querySelector(".charts-grid .chart-panel polyline")?.getAttribute("points")'
    const initialHistory = await browser.wait(chartLine, 'initial CPU history')
    const session = await until(() => site.sessions[0], 'initial detail WS')
    await browser.click('.filter-pill', '1h')
    const pending = await until(() => http(site).find(({ path, query }) => path === '/api/history/all' && query.hours === '1'),
      '1h history request held by the server')
    assert.equal(pending.status, null)

    await setHidden(browser, true)
    await until(() => session.closed, 'hidden detail closes its WebSocket')
    node.cpu = 64
    await setHidden(browser, false)
    const resumed = await until(() => site.sessions[1], 'detail WebSocket reopens while history is pending')
    await browser.wait('document.querySelector("main .summary-grid")?.textContent.includes("64.0%")', 'live detail refreshed first')
    assert.deepEqual(resumed.entry.query, { subscribe: 'edge-1' })
    assert.equal(resumed.entry.status, 101)
    assert.equal(pending.status, null)
    assert.equal(await browser.run(chartLine), initialHistory)

    gate.resolve()
    await browser.wait(`${chartLine} && ${chartLine} !== ${JSON.stringify(initialHistory)}`, 'held 1h data replaces the CPU chart')
    await dom(browser, '.filter-pill.active', '1h')
    assert.equal(await browser.run('!!document.querySelector(".banner.error")'), false)
    assert.deepEqual(http(site).slice(3).map(({ path, status, query }) => [path, status, query]), [
      ['/api/history/all', 200, { id: 'edge-1', hours: '1' }],
      ['/api/server', 200, { id: 'edge-1' }]
    ])
  })

  await t.test('cold start with stale Turnstile credential when Turnstile is disabled succeeds with zero 400s and clears stale token', async (t) => {
    const site = await mockSite(t, { assets, isPublic: true, turnstile: false })
    const firstException = browser.exceptions.length
    t.after(() => traceRequests(t, t.name, site))
    const blank = await browser.open(site)
    t.after(async () => {
      await blank()
      assert.deepEqual(browser.exceptions.slice(firstException), [], 'no uncaught app exceptions')
    })
    await dashboard(browser, site)
    await browser.run(`localStorage.setItem(${JSON.stringify(verifiedKey)}, "stale-token-from-past")`)
    const beforeReload = http(site).length
    const prevTimeOrigin = await browser.run('performance.timeOrigin')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait(`performance.timeOrigin !== ${prevTimeOrigin} && !!document.querySelector(".card-name")`, 'reloaded cleanly without 400')
    assert.deepEqual(records(http(site).slice(beforeReload)), [
      ['/api/config', 200, null, null],
      ['/api/servers', 200, null, null]
    ])
    assert.equal(await browser.run(storage(verifiedKey)), null, 'stale credential deleted once Turnstile is off')
  })

  await t.test('0ms public sanitized snapshot renders before /api/config resolves and immediately purges when Turnstile turns on or site turns private', async (t) => {
    let configGate = null
    let mode = 'public'
    const site = await mockSite(t, {
      assets,
      async route({ entry, json }) {
        if (entry.path !== '/api/config') return false
        if (configGate) await configGate.promise
        if (mode === 'turnstile') {
          json(200, { data: {
            is_public: true, authorization: false, turnstile_enabled: true,
            turnstile_site_key: 'qa-site-key', verified: false, default_language: 'en', site_title: 'QA Monitor'
          } })
          return true
        }
        if (mode === 'private') {
          json(200, { data: {
            is_public: false, authorization: false, turnstile_enabled: false,
            turnstile_site_key: '', verified: true, default_language: 'en', site_title: 'QA Monitor'
          } })
          return true
        }
        return false
      }
    })
    t.after(() => configGate?.resolve())
    await opened(t, browser, site)
    await dashboard(browser, site)
    const snapRaw = await browser.run(storage('cfsm_mono_servers_snapshot_v1'))
    assert.ok(snapRaw && JSON.parse(snapRaw).isPublic === true, 'public anonymous visit saves sanitized snapshot')

    // Switch backend to Turnstile-on and hold /api/config to observe 0ms snapshot render followed by immediate purge.
    mode = 'turnstile'
    configGate = Promise.withResolvers()
    const prevOrigin1 = await browser.run('performance.timeOrigin')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait(`performance.timeOrigin !== ${prevOrigin1} && document.querySelector(".card-name")?.textContent === "QA Edge"`,
      '0ms snapshot painted while /api/config is still pending')
    assert.equal(await browser.run('document.querySelector("main")?.dataset.snapshot'), '1')

    // Release /api/config (turnstile_enabled: true): snapshot UI & storage must purge immediately before challenge completes.
    configGate.resolve()
    configGate = null
    await browser.wait('!!document.querySelector("#qa-turnstile")', 'Turnstile modal opened')
    assert.equal(await browser.run('document.querySelectorAll("article.card").length'), 0, 'snapshot cards purged immediately')
    assert.equal(await browser.run(storage('cfsm_mono_servers_snapshot_v1')), null, 'snapshot removed from localStorage')

    // Also verify switching to private site purges snapshot and redirects to /admin#/admin.
    await browser.run(`localStorage.setItem("cfsm_mono_servers_snapshot_v1", ${JSON.stringify(snapRaw)})`)
    mode = 'private'
    const prevOrigin2 = await browser.run('performance.timeOrigin')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait(`performance.timeOrigin !== ${prevOrigin2}`, 'reloaded into private mode')
    await admin(browser, site)
    assert.equal(await browser.run(storage('cfsm_mono_servers_snapshot_v1')), null, 'private redirect deleted snapshot')
  })

  await t.test('detail init merges range switch before /api/config resolves and selective Retry only retries failed endpoint', async (t) => {
    const configGate = Promise.withResolvers()
    t.after(configGate.resolve)
    let failHistoryOnce = true
    const site = await mockSite(t, {
      assets,
      async route({ entry, json }) {
        if (entry.path === '/api/config') {
          await configGate.promise
          return false
        }
        if (entry.path === '/api/history/all' && failHistoryOnce) {
          failHistoryOnce = false
          json(500, { error: 'History temporarily failed' })
          return true
        }
        return false
      }
    })
    await opened(t, browser, site, { hash: '#/server/edge-1' })
    await browser.wait('!!document.querySelector(".range-scroll .filter-pill")', 'range toolbar mounted')
    // User switches range to 1h BEFORE /api/config finishes resolving.
    await browser.click('.range-scroll .filter-pill', '1h')
    await dom(browser, '.range-scroll .filter-pill.active', '1h')
    assert.equal(http(site).filter(({ path }) => path === '/api/history/all').length, 0, 'no history request before config resolves')

    configGate.resolve()
    await dom(browser, 'h1', 'QA Edge')
    await dom(browser, '.banner.error span', 'History temporarily failed')
    assert.deepEqual(
      http(site).filter(({ path }) => path === '/api/history/all').map(({ query, status }) => [query.hours, status]),
      [['1', 500]],
      'only the merged 1h range was requested (no redundant 0.167 query)'
    )

    // Clicking Retry must ONLY retry /api/history/all and must NOT re-query /api/server.
    const serverCallsBeforeRetry = http(site).filter(({ path }) => path === '/api/server').length
    await browser.click('.banner.error button', 'Retry')
    await browser.wait('!document.querySelector(".banner.error")', 'history retry succeeded')
    assert.equal(http(site).filter(({ path }) => path === '/api/server').length, serverCallsBeforeRetry,
      'selective Retry must not re-request already succeeded /api/server')
    assert.deepEqual(
      http(site).filter(({ path }) => path === '/api/history/all').map(({ query, status }) => [query.hours, status]),
      [['1', 500], ['1', 200]]
    )
  })

  await t.test('strict show_three_net_details === true, multi-site line name isolation, and zero JWT leak to cross-origin public secondary', async (t) => {
    const secondary = await mockSite(t, {
      isPublic: true, hostname: 'localhost', hiddenNode: null,
      config: { custom_ct_name: 'Secondary CT', custom_cu_name: 'Secondary CU' },
      runtime: { show_three_net_details: 'true' }, // string "true" must be rejected!
      node: makeNode({ id: 'sec-1', name: 'QA Secondary', sort_order: 30 })
    })
    const primary = await mockSite(t, {
      assets, isPublic: false, hiddenNode: null,
      config: { custom_ct_name: 'Primary CT', custom_cu_name: 'Primary CU' },
      runtime: { show_three_net_details: true }
    })
    await opened(t, browser, primary, { login: true, bases: [primary.origin, secondary.origin] }, secondary)
    await dashboard(browser, primary, ['edge-1'])
    await until(() => secondary.sessions[0]?.messages.length, 'secondary WS connected')
    await browser.wait(`[...document.querySelectorAll(".card-name")].some(el => el.textContent === "QA Secondary")`, 'secondary card rendered')

    const cardThreeNet = await browser.run(`Array.from(document.querySelectorAll("article.card"), card => ({
      name: card.querySelector(".card-name")?.textContent.trim(),
      hasThreeNet: !!card.querySelector(".ping-strip"),
      labels: [...card.querySelectorAll(".ping-name")].map(el => el.textContent.trim())
    }))`)
    const priCard = cardThreeNet.find((c) => c.name === 'QA Edge')
    const secCard = cardThreeNet.find((c) => c.name === 'QA Secondary')
    assert.equal(priCard.hasThreeNet, true)
    assert.deepEqual(priCard.labels, ['Primary CT', 'Primary CU'])
    assert.equal(secCard.hasThreeNet, false, 'string "true" and primary switch must not enable three-net on secondary')

    // Cross-origin public secondary must never receive primary JWT in HTTP or WS
    assert.ok(http(secondary).every(({ authorization }) => authorization === null), 'no JWT header leaked to public secondary')
    assert.equal(secondary.sessions[0].entry.query.token, undefined, 'no JWT token query leaked to public secondary WS')

    // Navigate to secondary detail: probe labels must use secondary config names, never primary names!
    await browser.run(`[...document.querySelectorAll("article.card")].find(el => el.querySelector(".card-name")?.textContent === "QA Secondary").click()`)
    await dom(browser, 'h1', 'QA Secondary')
    const probeLabels = await browser.run(`[...document.querySelectorAll(".probe-label")].map(el => el.textContent.trim())`)
    assert.deepEqual(probeLabels, ['Secondary CT', 'Secondary CU'])
  })

  await t.test('disk history empty state hides disk chart and missing live disk never fakes live bar from history', async (t) => {
    // Part A: live disk exists, history has NO disk -> disk history chart must NOT render.
    const siteNoHistDisk = await mockSite(t, { assets, node: makeNode({ disk: { read_bps: 4096, write_bps: 2048 } }) })
    await opened(t, browser, siteNoHistDisk, { hash: '#/server/edge-1' })
    await dom(browser, 'h1', 'QA Edge')
    await browser.wait('document.querySelectorAll(".charts-grid > .chart-panel").length >= 2', 'base charts mounted')
    const hasDiskChartA = await browser.run(`[...document.querySelectorAll(".chart-title")].some(el => /Disk/.test(el.textContent))`)
    assert.equal(hasDiskChartA, false, 'no Disk IO history chart when history rows lack valid disk')

    // Part B: live disk missing, history HAS disk -> chart renders, but live .disk-metrics-bar must NOT render.
    const siteHistOnlyDisk = await mockSite(t, {
      assets,
      node: makeNode({ disk: undefined }),
      history: [1, 2].map((i) => ({
        timestamp: Date.now() - (3 - i) * 60000,
        cpu: 10 * i,
        disk: { read_bps: 1024 * i, write_bps: 2048 * i, read_iops: 10, write_iops: 5, await_ms: 1.2, util: 5 }
      }))
    })
    await opened(t, browser, siteHistOnlyDisk, { hash: '#/server/edge-1' })
    await dom(browser, 'h1', 'QA Edge')
    await chartPanel(browser, 'Disk IO Throughput')
    assert.equal(await browser.run('!!document.querySelector(".disk-metrics-bar")'), false,
      'history disk must never masquerade as live disk metrics bar')
  })

  await t.test('HTTP 200 HTML non-JSON error page surfaces explicit error banner with Retry instead of empty dashboard', async (t) => {
    let returnHtml = true
    const htmlProxySite = await mockSite(t, {
      assets,
      route({ entry, res }) {
        if (entry.path !== '/api/servers' || !returnHtml) return false
        returnHtml = false
        entry.status = 200
        res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>502 Bad Gateway</body></html>')
        return true
      }
    })
    await opened(t, browser, htmlProxySite)
    await browser.wait('!!document.querySelector(".banner.error")', 'error banner shown on HTTP 200 HTML proxy page')
    assert.equal(await browser.run('!!document.querySelector(".banner.error button")'), true, 'Retry button visible')
    await browser.click('.banner.error button', 'Retry')
    await dom(browser, '.card-name', 'QA Edge')
  })

  await t.test('dashboard preserves backend stats.online baseline and ignores stale timestamp when last_updated is fresh', async (t) => {
    const now = Date.now()
    const site = await mockSite(t, {
      assets,
      route({ entry, json }) {
        if (entry.path !== '/api/servers') return false
        json(200, { data: {
          servers: [
            makeNode({ id: 'edge-1', name: 'QA Edge', last_updated: now - 10000, report_timestamp: undefined, timestamp: now - 900000 }),
            makeNode({ id: 'edge-2', name: 'QA Two', last_updated: now - 600000, report_timestamp: undefined, timestamp: now - 1000 })
          ],
          stats: { total: 2, online: 2, offline: 0 },
          regionStats: { cn: 2 },
          latestReportUpdates: [],
          sysConfig: {}
        } })
        return true
      }
    })
    await opened(t, browser, site)
    await dashboard(browser, site, ['edge-1', 'edge-2'])
    // Backend reported stats.online=2; Dashboard must preserve baseline 2 / 2 rather than overwriting it on load.
    await dom(browser, '.summary-card:first-child .summary-value', '2 / 2')
    // Card online dots still strictly follow last_updated (< 5m) and ignore timestamp.
    const dots = await browser.run(`Array.from(document.querySelectorAll("article.card"), card => [
      card.querySelector(".card-name").textContent.trim(), !!card.querySelector(".status-dot.online")
    ])`)
    assert.deepEqual(dots, [['QA Edge', true], ['QA Two', false]])
  })

  await t.test('theme_options incremental diff storage never shadows untouched server updates; settings full live preview rolls back on cancel and handles 401', async (t) => {
    let serverTheme = { viewMode: 'grid', gridColumns: 4, cardDensity: 'comfortable' }
    let reject401 = false
    const site = await mockSite(t, {
      assets,
      route({ entry, json }) {
        if (entry.path === '/api/config') {
          json(200, { data: {
            is_public: true, authorization: entry.authorization === bearer, turnstile_enabled: false,
            turnstile_site_key: '', verified: true, default_language: 'en', site_title: 'QA Monitor',
            theme_options: serverTheme
          } })
          return true
        }
        if (entry.path === '/api/theme_options' && reject401) {
          json(401, { error: 'Session expired' })
          return true
        }
        return false
      }
    })
    await opened(t, browser, site)
    await dashboard(browser, site)

    // Visitor toggles Table view on Dashboard: localStorage MUST store ONLY the sparse diff {"viewMode":"table"}.
    await browser.click('.view-segments button', 'Table')
    await browser.wait('!!document.querySelector(".nodes-table")', 'table view active')
    assert.deepEqual(JSON.parse(await browser.run(storage('cfsm_mono_theme_options'))), { viewMode: 'table' },
      'localStorage stores only visitor-changed diff keys')

    // Admin updates server defaults to compact density & 3 columns -> visitor reload MUST inherit them while keeping viewMode=table.
    serverTheme = { viewMode: 'grid', gridColumns: 3, cardDensity: 'compact' }
    const prevOrigin = await browser.run('performance.timeOrigin')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait(`performance.timeOrigin !== ${prevOrigin} && !!document.querySelector(".nodes-table")`, 'reloaded with sparse override')
    await browser.click('.view-segments button', 'Cards')
    await browser.wait('!!document.querySelector(".cards-grid.density-3.is-compact")', 'visitor inherited server compact & 3-col defaults')
    assert.equal(await browser.run(storage('cfsm_mono_theme_options')), null, 'matching site defaults removes empty local diff')

    // Full live preview in ThemeSettingsModal: toggling Show Summary & Compact previews immediately and reverts on Close without Save.
    await browser.click('button[title="Theme Settings"]')
    await browser.wait('!!document.querySelector(".modal-box .opt-row button")', 'settings opened')
    await browser.click('.modal-box .opt-row button', 'Comfortable')
    await browser.run('document.querySelector(".modal-box label.opt-row input[type=checkbox]").click()')
    await browser.wait('!document.querySelector(".summary-grid") && !document.querySelector(".cards-grid.is-compact")',
      'all options live-previewed immediately before saving')
    await browser.click('.modal-box button[aria-label="Close"]')
    await browser.wait('!!document.querySelector(".summary-grid") && !!document.querySelector(".cards-grid.is-compact")',
      'closing without save rolled back all live previews')

    // Logged-in admin receiving 401 on Save to Server updates authorization=false and shows /admin#/admin link.
    const adminSite = await mockSite(t, {
      assets,
      route({ entry, json }) {
        if (entry.path === '/api/theme_options') {
          json(401, { error: 'Session expired' })
          return true
        }
        return false
      }
    })
    await opened(t, browser, adminSite, { login: true })
    await dashboard(browser, adminSite, ['edge-1', 'hidden-2'])
    await browser.click('button[title="Theme Settings"]')
    await browser.wait('!!document.querySelector(".modal-box button")', 'admin settings opened')
    await browser.click('.modal-box button', 'Save to Server')
    await browser.wait(`document.querySelector(".modal-box .relogin-link")?.getAttribute("href") === "/admin#/admin"`, '401 relogin prompt shown')
    await dom(browser, '.header-actions a[href="/admin#/admin"]', 'Sign In')
  })

  await t.test('card three-net WS fusion, 48x12 mini sparkline, and offline relative duration tooltip', async (t) => {
    const now = Date.now()
    const onlineNode = makeNode({
      id: 'edge-1', name: 'QA Edge', last_updated: now - 5000, report_timestamp: undefined,
      ping_ct: false, loss_ct: false,
      ping: [
        { ts: now - 120000, ct: 20, cu: 15 },
        { ts: now - 60000, ct: null, cu: 18 },
        { ts: now - 10000, ct: 25, cu: 22 }
      ],
      loss: [
        { ts: now - 120000, ct: 0, cu: 0 },
        { ts: now - 60000, ct: null, cu: 0 },
        { ts: now - 10000, ct: 0, cu: 0 }
      ]
    })
    const offlineNode = makeNode({
      id: 'edge-off', name: 'QA Offline', sort_order: 30,
      last_updated: now - 18 * 60 * 1000, report_timestamp: undefined,
      ping: [], loss: []
    })
    const site = await mockSite(t, {
      assets,
      route({ entry, json }) {
        if (entry.path !== '/api/servers') return false
        json(200, { data: {
          servers: [onlineNode, offlineNode],
          stats: { total: 2, online: 1, offline: 1 },
          regionStats: { cn: 2 },
          latestReportUpdates: [],
          sysConfig: { show_three_net_details: true, custom_ct_name: 'CT', custom_cu_name: 'CU' }
        } })
        return true
      }
    })
    await opened(t, browser, site)
    const session = await dashboard(browser, site, ['edge-1', 'edge-off'])

    const initialSpark = await browser.run(`(() => {
      const card = document.querySelector('article.card');
      const spark = card.querySelector('.ping-spark');
      const offPill = [...document.querySelectorAll('article.card')][1].querySelector('.status-pill');
      return {
        hasThreeNetClass: card.classList.contains('has-three-net'),
        sparkW: spark?.getAttribute('width'),
        sparkH: spark?.getAttribute('height'),
        polylines: card.querySelectorAll('.ping-spark polyline').length,
        timeoutDots: card.querySelectorAll('.ping-spark circle').length,
        ctText: card.querySelector('.ping-item .ping-val')?.textContent.trim(),
        offTitle: offPill?.getAttribute('title') || ''
      };
    })()`)
    assert.equal(initialSpark.hasThreeNetClass, true)
    assert.equal(initialSpark.sparkW, '48')
    assert.equal(initialSpark.sparkH, '12')
    assert.ok(initialSpark.polylines >= 1, 'mini sparkline polyline rendered')
    assert.equal(initialSpark.timeoutDots, 1, 'null timeout point renders micro dot on sparkline')
    assert.equal(initialSpark.ctText, '25 ms')
    assert.match(initialSpark.offTitle, /^Offline .*Last seen 18m ago$/)

    const sparkPointsBefore = await browser.run('Array.from(document.querySelectorAll("article.card .ping-spark polyline"), el => el.getAttribute("points"))')

    // P1: Pure CPU WS update at now + 2000 must NOT promote stale REST ping_ct: false over the newer 25 ms window!
    sendSample(session, now + 2000, { cpu: 73 })
    await browser.wait('document.querySelector("article.card")?.textContent.includes("73.0%")', 'CPU-only WS applied')
    await dom(browser, 'article.card .ping-item .ping-val', '25 ms')

    // Live WS pushes newer ping_ct=48 & loss_ct=5 -> card fuses live text reading ONLY; sparkline MUST NOT fabricate points from WS.
    sendSample(session, now + 5000, { ping_ct: 48, loss_ct: 5 })
    await browser.wait('document.querySelector("article.card .ping-item .ping-val")?.textContent.trim() === "48 ms"', 'WS fused live ping_ct')
    await dom(browser, 'article.card .ping-item .ping-loss', '5%')
    const sparkPointsAfter = await browser.run('Array.from(document.querySelectorAll("article.card .ping-spark polyline"), el => el.getAttribute("points"))')
    assert.deepEqual(sparkPointsAfter, sparkPointsBefore, 'sparkline strictly reflects /api/servers window with zero fabricated WS points')

    // Live WS disables CT channel via ping_ct: false, loss_ct: false -> CT channel hides immediately (never falls back to old window value).
    sendSample(session, now + 10000, { ping_ct: false, loss_ct: false })
    await browser.wait('!Array.from(document.querySelectorAll("article.card .ping-label-text"), el => el.textContent.trim()).includes("CT")', 'CT channel hidden immediately on WS false')
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
  })

  await t.test('empty state reset, in-memory multi-dimensional sorting, and SummaryStrip quick-filter & busiest jump', async (t) => {
    const now = Date.now()
    const nodes = [
      makeNode({ id: 'alpha', name: 'Alpha', sort_order: 1, cpu: 20, last_updated: now - 5000, report_timestamp: undefined }),
      makeNode({ id: 'beta', name: 'Beta', sort_order: 2, cpu: 85, last_updated: now - 5000, report_timestamp: undefined }),
      makeNode({ id: 'gamma', name: 'Gamma', sort_order: 3, cpu: 10, last_updated: now - 600000, report_timestamp: undefined })
    ]
    const site = await mockSite(t, {
      assets,
      route({ entry, json }) {
        if (entry.path === '/api/servers') {
          json(200, { data: { servers: nodes, stats: { total: 3, online: 2, offline: 1 }, regionStats: { cn: 3 }, latestReportUpdates: [], sysConfig: {} } })
          return true
        }
        if (entry.path === '/api/server') {
          const hit = nodes.find((n) => n.id === entry.query.id)
          if (hit) { json(200, { data: { server: hit, latestReportUpdates: [], sysConfig: {} } }); return true }
        }
        if (entry.path === '/api/history/all') {
          json(200, { data: { history: [{ timestamp: now - 60000, cpu: 85 }] } })
          return true
        }
        return false
      }
    })
    await opened(t, browser, site)
    await dom(browser, '.card-name', 'Alpha')
    await until(() => site.sessions[0]?.messages.length, 'dashboard WS subscribed')

    const cardNames = () => browser.run('Array.from(document.querySelectorAll(".card-name"), el => el.textContent.trim())')
    assert.deepEqual(await cardNames(), ['Alpha', 'Beta', 'Gamma'])

    // Empty state + Reset Filters
    await browser.run(`(() => {
      const input = document.querySelector('.search-input');
      input.value = 'no-such-node-xyz';
      input.dispatchEvent(new Event('input'));
    })()`)
    await dom(browser, '.empty-state .empty-title', 'No matching nodes')
    await browser.click('.empty-state button', 'Reset Filters')
    await browser.wait('document.querySelectorAll("article.card").length === 3', 'filters reset')

    // In-memory sorting by CPU descending -> ascending
    await browser.run(`(() => {
      const sel = document.querySelector('.sort-select');
      sel.value = 'cpu';
      sel.dispatchEvent(new Event('change'));
    })()`)
    await browser.wait('document.querySelector(".card-name")?.textContent.trim() === "Beta"', 'sorted by CPU desc')
    assert.deepEqual(await cardNames(), ['Beta', 'Alpha', 'Gamma'])
    await browser.click('.sort-dir-btn')
    await browser.wait('document.querySelector(".card-name")?.textContent.trim() === "Gamma"', 'sorted by CPU asc')
    assert.deepEqual(await cardNames(), ['Gamma', 'Alpha', 'Beta'])

    // SummaryStrip Nodes card quick-filters offline nodes
    await browser.click('.summary-card:first-child')
    await browser.wait('document.querySelectorAll("article.card").length === 1', 'offline quick-filter active')
    assert.deepEqual(await cardNames(), ['Gamma'])
    await browser.click('.summary-card:first-child')
    await browser.wait('document.querySelectorAll("article.card").length === 3', 'offline quick-filter cleared')

    // SummaryStrip Busiest Node card jumps directly to Beta detail
    await browser.click('.summary-card:nth-child(2)')
    await dom(browser, 'h1', 'Beta')
    assert.deepEqual(http(site).filter(({ path }) => path === '/api/servers').length, 1, 'sorting and filtering emit zero REST requests')
  })

  await t.test('8-channel latency chart renders 8 unique styles and legend hover focuses a single curve', async (t) => {
    const now = Date.now()
    const node = makeNode({
      ping_ct: 10, ping_cu: 20, ping_cm: 30, ping_bd: 40,
      ping_node_1: 50, ping_node_2: 60, ping_node_3: 70, ping_node_4: 80
    })
    const history = [1, 2, 3].map((i) => ({
      timestamp: now - (4 - i) * 60000,
      cpu: 10 * i,
      ping_ct: 10 + i, ping_cu: 20 + i, ping_cm: 30 + i, ping_bd: 40 + i,
      ping_node_1: 50 + i, ping_node_2: 60 + i, ping_node_3: 70 + i, ping_node_4: 80 + i
    }))
    const site = await mockSite(t, { assets, node, history })
    await opened(t, browser, site, { hash: '#/server/edge-1' })
    await dom(browser, 'h1', 'QA Edge')
    const latencyPanel = await chartPanel(browser, 'Latency History (ms)')
    const styles = await browser.run(`Array.from(document.querySelectorAll('${latencyPanel} .series-group polyline'), el =>
      [el.getAttribute('stroke'), el.getAttribute('stroke-dasharray'), el.getAttribute('stroke-width')].join('|'))`)
    assert.equal(styles.length, 8)
    assert.equal(new Set(styles).size, 8, 'all 8 channels must have unique visual styles')

    // Hovering first legend item focuses first series and dims the remaining 7 to opacity 0.22.
    const legendPos = await browser.run(`(() => {
      const el = document.querySelector('${latencyPanel} .legend-item:first-child');
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: legendPos.x, y: legendPos.y })
    await browser.wait(`document.querySelector('${latencyPanel} .legend-item:first-child').classList.contains('is-focused')`, 'legend focused')
    const opacities = await browser.run(`Array.from(document.querySelectorAll('${latencyPanel} .series-group'), el => el.style.opacity)`)
    assert.equal(opacities[0], '1')
    assert.ok(opacities.slice(1).every((o) => o === '0.22'), 'unfocused series dimmed to 0.22')

    // P2-12: Clicking (hiding) the currently focused legend item immediately resets focusedKey so remaining series return to opacity 1.
    await browser.run(`document.querySelector('${latencyPanel} .legend-item:first-child').click()`)
    await browser.wait(`Array.from(document.querySelectorAll('${latencyPanel} .series-group'), el => el.style.opacity).every(o => o === '1')`,
      'hiding focused legend clears dimmed opacity on remaining curves')
  })

  await t.test('P0-1: multi-site snapshot revokes secondary on Turnstile enable; detail prefill clears on 401', async (t) => {
    let secondaryTurnstile = false
    let detail401 = false
    const primary = await mockSite(t, {
      assets,
      node: makeNode({ id: 'pri-1', name: 'Primary Node' }),
      route({ entry, json }) {
        if (entry.path === '/api/server' && detail401) {
          json(401, { error: 'Unauthorized' })
          return true
        }
        return false
      }
    })
    const secondary = await mockSite(t, {
      hostname: 'localhost',
      node: makeNode({ id: 'sec-1', name: 'Secondary Public', sort_order: 30 }),
      route({ entry, json }) {
        if (entry.path === '/api/config' && secondaryTurnstile) {
          json(200, { data: { is_public: true, turnstile_enabled: true, turnstile_site_key: 'sec-key', verified: false } })
          return true
        }
        return false
      }
    })
    await opened(t, browser, primary, { bases: [primary.origin, secondary.origin] }, secondary)
    await browser.wait('document.querySelectorAll("article.card").length === 2', 'both sites rendered and snapshotted')
    assert.ok(await browser.run(storage('cfsm_mono_servers_snapshot_v1')), 'multi-site public snapshot persisted')

    // Secondary switches to Turnstile -> on reload, secondary snapshot card & localStorage snapshot are immediately revoked.
    secondaryTurnstile = true
    const prevOrigin = await browser.run('performance.timeOrigin')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait('performance.timeOrigin !== ' + prevOrigin + ' && !!document.querySelector("#qa-turnstile")', 'Turnstile prompted for secondary')
    assert.equal(await browser.run(storage('cfsm_mono_servers_snapshot_v1')), null, 'snapshot containing newly Turnstile-gated secondary is cleared')
    assert.equal(await browser.run('Array.from(document.querySelectorAll(".card-name"), el => el.textContent.trim()).includes("Secondary Public")'), false,
      'revoked secondary card is immediately removed from DOM')

    // Detail prefill from memory cache clears immediately when /api/server returns 401.
    secondaryTurnstile = false
    await opened(t, browser, primary)
    await dom(browser, '.card-name', 'Primary Node')
    await until(() => primary.sessions.find(({ entry }) => entry.query.subscribe === 'all')?.messages.length, 'primary WS subscribed')
    detail401 = true
    await browser.click('article.card')
    await browser.wait('!document.querySelector("h1") && !!document.querySelector(".banner.error")',
      'prefilled detail server immediately cleared on 401')
  })

  await t.test('P0-4: multi-site visibility recovery & Resume refresh only the needed site without duplicate /api/servers', async (t) => {
    const primary = await mockSite(t, {
      assets,
      node: makeNode({ id: 'pri-1', name: 'Primary Fast' }),
      config: { frontend_ws_timeout_minutes: 0 }
    })
    const secondary = await mockSite(t, {
      hostname: 'localhost',
      node: makeNode({ id: 'sec-1', name: 'Secondary Timeout', sort_order: 30 }),
      config: { frontend_ws_timeout_minutes: 0.02 }
    })
    await opened(t, browser, primary, { bases: [primary.origin, secondary.origin] }, secondary)
    await browser.wait('document.querySelectorAll("article.card").length === 2', 'both sites mounted')
    await until(() => primary.sessions[0]?.messages.length && secondary.sessions[0]?.messages.length, 'both WS subscribed')

    // Wait for secondary WS to time out while primary stays connected.
    await browser.wait('document.body.textContent.includes("Resume Live")', 'secondary timeout banner visible')
    assert.equal(http(primary).filter(({ path }) => path === '/api/servers').length, 1)
    assert.equal(http(secondary).filter(({ path }) => path === '/api/servers').length, 1)

    // Hide then restore visibility: ONLY healthy primary refreshes /api/servers (timed-out secondary stays untouched).
    await setHidden(browser, true)
    await until(() => primary.sessions[0].closed, 'primary closed on hide')
    await setHidden(browser, false)
    await until(() => primary.sessions.length >= 2 && primary.sessions[1].messages.length, 'primary reconnected on visible')
    assert.equal(http(primary).filter(({ path }) => path === '/api/servers').length, 2, 'healthy primary refreshed once')
    assert.equal(http(secondary).filter(({ path }) => path === '/api/servers').length, 1, 'timed-out secondary NOT refreshed on visible')

    // Click Resume Live: ONLY timed-out secondary refreshes /api/servers (0 duplicate /api/servers on primary!).
    await browser.click('.banner button', 'Resume Live')
    await until(() => secondary.sessions.length >= 2 && secondary.sessions[1].messages.length, 'secondary resumed')
    assert.equal(http(secondary).filter(({ path }) => path === '/api/servers').length, 2, 'timed-out secondary synced REST once on Resume')
    assert.equal(http(primary).filter(({ path }) => path === '/api/servers').length, 2, 'healthy primary received ZERO duplicate /api/servers on Resume')
  })

  await t.test('Severe P1: concurrent visibility recovery on primary and Resume on secondary do not cancel each other WS reconnect', async (t) => {
    let holdPrimarySecondServers = false
    let releasePrimaryServers = null
    const primary = await mockSite(t, {
      assets,
      node: makeNode({ id: 'pri-1', name: 'Primary Concurrent' }),
      config: { frontend_ws_timeout_minutes: 0 },
      route({ entry, json }) {
        if (entry.path === '/api/servers' && holdPrimarySecondServers) {
          holdPrimarySecondServers = false
          new Promise((r) => { releasePrimaryServers = r }).then(() => {
            json(200, { data: {
              servers: [makeNode({ id: 'pri-1', name: 'Primary Concurrent' })],
              stats: { total: 1, online: 1, offline: 0 },
              regionStats: { cn: 1 },
              latestReportUpdates: [],
              sysConfig: {}
            } })
          })
          return true
        }
        return false
      }
    })
    const secondary = await mockSite(t, {
      hostname: 'localhost',
      node: makeNode({ id: 'sec-1', name: 'Secondary Concurrent', sort_order: 30 }),
      config: { frontend_ws_timeout_minutes: 0.02 }
    })
    await opened(t, browser, primary, { bases: [primary.origin, secondary.origin] }, secondary)
    await browser.wait('document.querySelectorAll("article.card").length === 2', 'both sites mounted')
    await until(() => primary.sessions[0]?.messages.length && secondary.sessions[0]?.messages.length, 'both WS connected')
    await browser.wait('document.body.textContent.includes("Resume Live")', 'secondary timed out')

    // Hide then restore visibility while holding primary /api/servers in flight.
    await setHidden(browser, true)
    await until(() => primary.sessions[0].closed, 'primary closed on hide')
    holdPrimarySecondServers = true
    await setHidden(browser, false)
    await until(() => typeof releasePrimaryServers === 'function', 'primary recovery /api/servers in flight')

    // While primary recovery is STILL in flight, click Resume Live for secondary!
    await browser.click('.banner button', 'Resume Live')
    await until(() => secondary.sessions.length >= 2 && secondary.sessions[1].messages.length, 'secondary WS resumed while primary in flight')

    // Now release primary recovery -> primary MUST STILL complete and reconnect its WS without being cancelled!
    releasePrimaryServers()
    await until(() => primary.sessions.length >= 2 && primary.sessions[1].messages.length,
      'primary WS reconnected cleanly without being cancelled by concurrent secondary Resume')
  })

  await t.test('P1-2: offline->online WS transition persists in SummaryStrip after Detail round-trip', async (t) => {
    const now = Date.now()
    const nodes = [
      makeNode({ id: 'edge-1', name: 'QA Edge', last_updated: now - 5000, report_timestamp: undefined }),
      makeNode({ id: 'edge-2', name: 'Recovering Node', sort_order: 20, last_updated: now - 600_000, report_timestamp: undefined })
    ]
    const site = await mockSite(t, {
      assets,
      route({ entry, json }) {
        if (entry.path === '/api/servers') {
          json(200, { data: { servers: nodes, stats: { total: 2, online: 1, offline: 1 }, regionStats: { cn: 2 }, latestReportUpdates: [], sysConfig: {} } })
          return true
        }
        if (entry.path === '/api/server') {
          const hit = nodes.find((n) => n.id === entry.query.id)
          if (hit) { json(200, { data: { server: hit, latestReportUpdates: [], sysConfig: {} } }); return true }
        }
        if (entry.path === '/api/history/all') {
          json(200, { data: { history: [{ timestamp: now - 60000, cpu: 15 }] } })
          return true
        }
        return false
      }
    })
    await opened(t, browser, site)
    const session = await dashboard(browser, site, ['edge-1', 'edge-2'])
    await browser.wait('document.querySelector(".summary-card:first-child")?.textContent.includes("1 / 2")', 'SummaryStrip starts at 1 / 2')

    // Recovering Node transitions offline -> online via WS.
    session.send({ type: 'batchUpdate', ts: now + 1000, updates: [
      { serverId: 'edge-2', samples: [{ ts: now + 1000, data: { cpu: 22 } }] }
    ] })
    await browser.wait('document.querySelector(".summary-card:first-child")?.textContent.includes("2 / 2")', 'SummaryStrip updated to 2 / 2')

    // Navigate to Detail and back to Dashboard -> SummaryStrip MUST retain 2 / 2 without re-querying /api/servers.
    await browser.click('article.card')
    await dom(browser, 'h1', 'QA Edge')
    await browser.click('.back-btn')
    await browser.wait('document.querySelector(".summary-card:first-child")?.textContent.includes("2 / 2")', 'SummaryStrip preserved 2 / 2 after round-trip')
    assert.equal(http(site).filter(({ path }) => path === '/api/servers').length, 1, 'round-trip reused memory cache with updated stats')
  })

  await t.test('P1-5: ThemeSettingsModal syncs late /api/config defaults and locks controls during in-flight save', async (t) => {
    let releaseConfig
    const configGate = new Promise((r) => { releaseConfig = r })
    let releaseSave
    const saveGate = new Promise((r) => { releaseSave = r })
    let gatedConfig = true

    const site = await mockSite(t, {
      assets,
      config: { theme_options: { viewMode: 'grid', gridColumns: 3, showSummary: false } },
      route({ entry, json }) {
        if (entry.path === '/api/config' && gatedConfig) {
          gatedConfig = false
          configGate.then(() => {
            json(200, { data: {
              is_public: true, authorization: true, turnstile_enabled: false, default_language: 'en',
              theme_options: { viewMode: 'grid', gridColumns: 4, showSummary: false }
            } })
          })
          return true
        }
        if (entry.path === '/api/theme_options') {
          saveGate.then(() => {
            json(200, { data: { theme_options: entry.body.theme_options } })
          })
          return true
        }
        return false
      }
    })

    // Open page with delayed /api/config and open ThemeSettingsModal BEFORE /api/config resolves.
    await opened(t, browser, site, { login: true })
    await browser.wait("!!document.querySelector('.header-actions button.header-btn')", 'header mounted before /api/config resolved')
    await browser.click('.header-actions button.header-btn')
    const settings = '.modal-backdrop:not(.turnstile-backdrop) .modal-box'
    await browser.wait('!!document.querySelector(' + JSON.stringify(settings) + ')', 'modal opened before /api/config resolved')

    // User edits desktop columns to 3 BEFORE /api/config resolves; server will return gridColumns: 4, showSummary: false.
    await browser.click(settings + ' button', '3')
    assert.equal(await browser.run(text(settings + ' .opt-row:nth-of-type(3) .filter-pill.active')), '3')

    // Now release /api/config -> modal keeps user's edited gridColumns: 3 while syncing untouched showSummary: false into draft!
    releaseConfig()
    await browser.wait('document.querySelector(' + JSON.stringify(settings + ' input[type="checkbox"]') + ').checked === false', 'modal synced untouched late /api/config defaults')
    assert.equal(await browser.run(text(settings + ' .opt-row:nth-of-type(3) .filter-pill.active')), '3', 'user edited key preserved when late /api/config arrives')

    // Closing modal rolls back to the NEW server baseline (showSummary: false, gridColumns: 4 -> no .density-3)!
    await browser.click(settings + ' button[aria-label="Close"]')
    await browser.wait('!document.querySelector(' + JSON.stringify(settings) + ')', 'modal closed')
    assert.equal(await browser.run('!!document.querySelector(".summary-grid")'), false, 'late server baseline showSummary: false preserved on cancel')
    assert.equal(await browser.run('!!document.querySelector(".cards-grid.density-3")'), false, 'cancelled user edit rolled back to late server baseline gridColumns: 4')

    // Reopen and trigger in-flight save -> close, reset, and option rows are locked while saving.
    await browser.click('button[title="Theme Settings"]')
    await browser.wait('!!document.querySelector(' + JSON.stringify(settings) + ')', 'modal reopened')
    await browser.click(settings + ' button', 'Save to Server')
    await browser.wait('document.querySelector(' + JSON.stringify(settings) + ').classList.contains("is-saving")', 'modal entered saving state')
    const locked = await browser.run('(() => {' +
      'const box = document.querySelector(' + JSON.stringify(settings) + ');' +
      'return {' +
      '  closeDisabled: box.querySelector("button[aria-label=Close]").disabled,' +
      '  resetDisabled: [...box.querySelectorAll("button")].find(b => b.textContent.trim() === "Reset Default").disabled,' +
      '  rowInert: box.querySelector(".opt-row").hasAttribute("inert")' +
      '};' +
      '})()')
    assert.deepEqual(locked, { closeDisabled: true, resetDisabled: true, rowInert: true })

    releaseSave()
    await browser.wait(text(settings) + '?.includes("Saved to server theme_options.")', 'save finished cleanly')
  })

  await t.test('P0-1: private secondary detail returning hidden node + history 401 never paints node or opens WS', async (t) => {
    const primary = await mockSite(t, { assets, isPublic: false, hiddenNode: null, node: makeNode({ id: 'pri-1', name: 'Primary Private' }) })
    const secondary = await mockSite(t, {
      hostname: 'localhost',
      isPublic: false,
      hiddenNode: null,
      route({ entry, json }) {
        if (entry.path === '/api/server') {
          json(200, { data: {
            server: makeNode({ id: 'sec-hid', name: 'Secret Secondary', is_hidden: '1' }),
            latestReportUpdates: [],
            sysConfig: {}
          } })
          return true
        }
        if (entry.path === '/api/history/all') {
          json(401, { error: 'Secondary unauthorized' })
          return true
        }
        return false
      }
    })
    await opened(
      t,
      browser,
      primary,
      { login: true, bases: [primary.origin, secondary.origin], hash: '#/server/sec-hid?base=' + encodeURIComponent(secondary.origin) },
      secondary
    )
    await browser.wait('!!document.querySelector(".banner.error")', 'secondary 401 error surfaced')
    assert.equal(await browser.run('document.body.textContent.includes("Secret Secondary")'), false,
      'hidden secondary node must NOT be painted after history 401 revoked base access')
    assert.equal(await browser.run('!!document.querySelector("h1")'), false)
    assert.deepEqual(ws(secondary), [], 'no WS connection may be opened to revoked secondary')
  })
})
