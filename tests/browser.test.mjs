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
  const scripts = (await readdir(join(dist, 'assets'))).filter((file) => file.endsWith('.js'))
  assert.ok(scripts.length, 'bundled JavaScript exists')
  const bundle = (await Promise.all(scripts.map((file) => readFile(join(dist, 'assets', file), 'utf8')))).join('\n')
  assert.match(bundle, /Powered by CF-Server-Monitor/)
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
    await browser.wait('document.querySelector("footer")?.textContent.includes("Powered by CF-Server-Monitor")', 'attribution')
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
      // Speculative boot list request, refused (403, no data) before the
      // config-driven challenge exchange completes.
      ['/api/servers', 403, null, null],
      ['/api/config', 200, 'qa-challenge-1', null],
      ['/api/servers', 200, null, 'qa-verified-1'],
      ['/api/server', 200, null, 'qa-verified-1'],
      ['/api/history/all', 200, null, 'qa-verified-1']
    ])
    await browser.click('.brand-btn')
    await dom(browser, '.card-name', 'QA Edge')
    await until(() => http(site).length === 7 && http(site).at(-1).status === 200, 'return to dashboard')
    const beforeReload = http(site).length
    const previousTimeOrigin = await browser.run('performance.timeOrigin')
    await browser.send('Page.reload', { ignoreCache: true })
    await browser.wait(`performance.timeOrigin !== ${previousTimeOrigin} && !!document.querySelector(".card-name")`, 'fresh JS context after reload')
    assert.deepEqual(records(http(site).slice(beforeReload)), [
      ['/api/config', 200, null, 'qa-verified-1'], ['/api/servers', 200, null, 'qa-verified-1']
    ])
    assert.equal(http(site)[beforeReload].verified, true)
    assert.deepEqual(await browser.run('window.qaChallenges'), [])
    assert.equal(await browser.run(storage(verifiedKey)), 'qa-verified-1')

    const beforeExpiry = http(site).length
    site.expire()
    expired = true
    await browser.click('article.card')
    await until(() => http(site).slice(beforeExpiry).filter(({ credential }) => credential === 'qa-verified-1').length === 2, 'concurrent stale requests')
    await challenge(browser, 1)
    await dom(browser, 'h1', 'QA Edge')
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
      // The boot script speculatively requests the list in parallel with
      // config; the Worker refuses it (401, no data) and the config flow
      // still redirects before anything is rendered or challenged.
      assert.deepEqual(records(http(site)), [
        ['/api/config', 200, null, null],
        ['/api/servers', 401, null, null]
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
    // The boot script prefetches each base's config and server list in parallel.
    assert.deepEqual(http(remote).map(({ path }) => path), ['/api/config', '/api/servers'])
    assert.ok([...http(site), ...http(remote)].every(({ authorization, token, credential, status }) =>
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
    // The speculative boot list request gets a 403; the boot config
    // prefetch already learned the secondary Turnstile site key, so the
    // app challenges first instead of probing the list again.
    assert.deepEqual(records(http(remote)), [
      ['/api/config', 200, null, null], ['/api/servers', 403, null, null]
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
    assert.deepEqual(records(remoteHttp.slice(2, 4)), [
      ['/api/config', 200, 'qa-challenge-1', null], ['/api/servers', 200, null, 'qa-verified-1']
    ])
    assert.deepEqual(records(remoteHttp.slice(4)).sort(), [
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
      // Speculative boot list request, refused (403, no data) before the
      // config-driven challenge exchange completes.
      ['/api/servers', 403, null, null],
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
    assert.equal(await browser.run('performance.timeOrigin'), pageTime)
    assert.deepEqual(await browser.run('window.qaChallenges'), ['qa-site-key', 'qa-site-key'])
    await browser.click('.filter-pill', '1h')
    await admin(browser, site)
    assert.equal(await browser.run(storage('jwt_token')), null)
    assert.deepEqual(records(http(site).slice(beforeErrors)), [
      ['/api/history/all', 403, null, 'qa-verified-1'],
      ['/api/config', 200, 'qa-challenge-2', null],
      ['/api/history/all', 403, null, 'qa-verified-2'],
      ['/api/history/all', 401, null, 'qa-verified-2']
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
    // Boot phase records: config, speculative servers (403), challenge
    // exchange, servers (200) — the save flow starts after those four.
    assert.deepEqual(records(http(site).slice(4)), [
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
      assert.equal(await browser.run('document.querySelector("footer a").title'), 'CF-Server-Monitor 2.7.12 Beta')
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
      const r = document.querySelector('article.card').getBoundingClientRect();
      return { x: r.left + r.width * 0.75, y: r.top + r.height * 0.25 };
    })()`)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y })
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
      runtime: { show_tf: 'true', show_three_net_details: 'true', custom_ct_name: 'Timeout ISP',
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
    const remoteDetail = await until(() => remote.sessions[1], 'secondary detail WS')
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
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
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
})
