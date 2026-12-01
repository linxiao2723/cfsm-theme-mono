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
      ['/api/config', 200, 'qa-challenge-1', null],
      ['/api/servers', 200, null, 'qa-verified-1'],
      ['/api/server', 200, null, 'qa-verified-1'],
      ['/api/history/all', 200, null, 'qa-verified-1']
    ])
    await browser.click('.brand-btn')
    await dom(browser, '.card-name', 'QA Edge')
    await until(() => http(site).length === 6 && http(site).at(-1).status === 200, 'return to dashboard')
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
    await t.test(`${turnstile ? 4 : 3}: private, Turnstile ${turnstile ? 'on' : 'off'}: anonymous redirects before challenge or list`, async (t) => {
      const site = await mockSite(t, { assets, isPublic: false, turnstile })
      await opened(t, browser, site)
      await admin(browser, site)
      assert.equal(await browser.run('sessionStorage.getItem("qa-challenge-renders")'), null)
      assert.deepEqual(records(http(site)), [['/api/config', 200, null, null]])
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
    assert.deepEqual(http(remote).map(({ path }) => path), ['/api/servers', '/api/config'])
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

  await t.test('a Turnstile-off primary discovers the Turnstile-on secondary only after its 403', async (t) => {
    const remote = await mockSite(t, {
      turnstile: true, hostname: 'localhost', config: { turnstile_site_key: 'secondary-qa-key' },
      node: makeNode({ id: 'east', name: 'QA Remote', sort_order: 30 })
    })
    const site = await mockSite(t, { assets })
    await opened(t, browser, site, { bases: [site.origin, remote.origin] }, remote)
    await browser.wait('!!document.querySelector("#qa-turnstile")', 'secondary Turnstile prompt')
    assert.deepEqual(records(http(remote)), [
      ['/api/servers', 403, null, null], ['/api/config', 200, null, null]
    ])
    assert.equal(http(remote)[1].verified, false)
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
    await browser.click('.modal-box button', '3')
    await browser.click('.modal-box button', 'Save to Server')
    await browser.wait('document.querySelector(".modal-box")?.textContent.includes("Saved to server theme_options.")', 'theme save acknowledgement')
    await browser.click('.modal-box button[aria-label="Close"]')
    assert.deepEqual(records(http(site)), [
      ['/api/config', 200, null, null], ['/api/config', 200, 'qa-challenge-1', null],
      ['/api/servers', 200, null, 'qa-verified-1'], ['/api/server', 200, null, 'qa-verified-1'],
      ['/api/history/all', 200, null, 'qa-verified-1'], ['/api/theme_options', 200, null, 'qa-verified-1']
    ])
    assert.deepEqual(http(site).find(({ method }) => method === 'POST').body, { theme_options: {
      viewMode: 'grid', gridColumns: 3, showSummary: true, showThreeNetOnCard: true, showPriceAndExpiry: true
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
    assert.deepEqual(records(http(site).slice(3)), [
      ['/api/theme_options', 403, null, 'qa-verified-1'],
      ['/api/config', 200, 'qa-challenge-2', null],
      ['/api/theme_options', 200, null, 'qa-verified-2']
    ])
    assert.deepEqual(await browser.run('window.qaChallenges'), ['qa-site-key', 'qa-site-key'])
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

  await t.test('configured WS deadline disconnects without background reconnect; explicit Resume opens a new session', async (t) => {
    const site = await mockSite(t, { assets, config: { frontend_ws_timeout_minutes: 0.02 } })
    await opened(t, browser, site)
    const session = await dashboard(browser, site)
    await browser.wait('document.querySelector(".banner .btn-primary")?.textContent.trim() === "Resume Live"', 'dashboard timeout prompt')
    await until(() => session.closed, 'timed-out WS closed')
    await delay(1600)
    assert.equal(site.sessions.length, 1)
    assert.equal(session.closed, true)
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
    await browser.click('.banner .btn-primary', 'Resume Live')
    await until(() => site.sessions[1]?.messages.length, 'manual reconnect')
    assert.deepEqual(site.sessions[1].messages, [{ type: 'subscribe', scope: 'all', ids: ['edge-1'] }])
    assert.deepEqual(http(site).map(({ path }) => path), ['/api/config', '/api/servers'])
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

    gate.resolve()
    const remoteDash = await until(() => remote.sessions[0]?.messages.length && remote.sessions[0], 'secondary WS subscription')
    assert.deepEqual(remoteDash.messages, [{ type: 'subscribe', scope: 'all', ids: ['east'] }])
    await until(() => remoteDash.closed, 'secondary dashboard deadline closes its socket')
    assert.equal(primary.closed, false, 'primary has no deadline')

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
