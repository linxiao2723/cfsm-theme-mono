import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clearServersMemoryCache, clearServersSnapshot, clearSiteConfigError, fetchServerDetail, fetchServerHistory, fetchServers,
  getCachedConfig, getCachedServerById, getCachedServers, getSiteConfig, getSiteConfigError, loadConfigOnce,
  loadServersSnapshot, loadSiteConfigOnce, resetConfigCache, revokedBaseEvent, saveThemeOptions,
  snapshotInvalidationVersion, syncCachedOnlineStats, syncCachedServer, syncCachedServersBatch
} from '../src/utils/api.js'
import {
  apiFetch, clearJwtToken, exchangeTurnstileToken, getTurnstileVerified, resetAuthRedirectGuard, setTurnstileVerified
} from '../src/utils/http.js'
import { mergeServerMetrics } from '../src/utils/metrics.js'
import { browserGlobals } from './helpers/fixtures.mjs'
import { jwt, makeNode, mockSite, traceRequests, verifiedKey } from './helpers/mock-site.mjs'

function installApi(t, sites, seed) {
  resetConfigCache()
  resetAuthRedirectGuard()
  t.after(() => {
    resetConfigCache()
    resetAuthRedirectGuard()
  })
  return browserGlobals(t, { origin: sites[0].origin, metas: { apiBase: sites.map(({ origin }) => origin).join(',') }, seed })
}

test('apiFetch omits cookies, Authorization and Turnstile credentials on cleartext cross-origin ports without retrying 403', async (t) => {
  const origin = 'http://example.com'
  const otherPort = 'http://example.com:8080'
  const cacheKey = `${verifiedKey}::${otherPort}`
  const { storage } = installApi(t, [{ origin }, { origin: otherPort }], {
    jwt_token: jwt, [cacheKey]: 'qa-cached-verification'
  })
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, { credentials, headers }) => {
    requests.push([url, credentials, headers.get('Authorization'),
      headers.get('X-Turnstile-Token'), headers.get('X-Turnstile-Verified')])
    return url === `${otherPort}/api/servers`
      ? Response.json({ error: 'Verification required' }, { status: 403 })
      : Response.json({ ok: true })
  })

  const injected = {
    Authorization: 'Bearer qa-explicit-header',
    'X-Turnstile-Token': 'qa-injected-token',
    'X-Turnstile-Verified': 'qa-injected-verification'
  }
  assert.deepEqual(await apiFetch(origin, '/api/servers'), { ok: true })
  assert.deepEqual(await apiFetch(otherPort, '/api/config', {
    headers: injected, turnstileToken: 'qa-one-time-token'
  }), { ok: true })
  await assert.rejects(apiFetch(otherPort, '/api/servers', {
    headers: injected, turnstileEnabled: true, discoverTurnstileOn403: true
  }), { status: 403, message: 'Verification required' })
  assert.equal(storage.get(cacheKey), 'qa-cached-verification', 'a cleartext 403 cannot start re-verification')
  assert.deepEqual(requests, [
    ['http://example.com/api/servers', 'include', `Bearer ${jwt}`, null, null],
    ['http://example.com:8080/api/config', 'omit', null, null, null],
    ['http://example.com:8080/api/servers', 'omit', null, null, null]
  ], 'no automatic config probe, exchange or retry')
})

test('fetchServers isolates per-base sysConfig without leaking secondary switches, honors sort order, and tolerates one failure', async (t) => {
  const time = 1770000000000
  const source = makeNode({ id: 'first', sort_order: '20', report_timestamp: time, cpu: 5 })
  const later = makeNode({ id: 'other', sort_order: '-5' })
  function serversRoute(payload, status = 200) {
    return ({ entry, json }) => {
      if (entry.path !== '/api/servers') return false
      json(status, payload)
      return true
    }
  }
  const primary = await mockSite(t, { route: serversRoute({ data: {
    servers: [source], sysConfig: { show_tf: false, custom_ct_name: 'Primary' },
    stats: { total: 1, online: 1, globalSpeedIn: '30', globalNetRx: 40 }, regionStats: { cn: '1' },
    latestReportUpdates: [
      { serverId: 'first', reportTs: time + 10000, samples: [
        { ts: (time + 10000) / 1000, data: { disk: { read_bps: 99, write_bps: 12 }, gpu_info: '[{"id":1,"info":10}]' } },
        { ts: (time + 20000) / 1000, data: { cpu: 73 } }
      ] },
      { serverId: 'not-from-site', reportTs: time + 10000, samples: [{ data: { cpu: 999 } }] }
    ]
  } }) })
  const failed = await mockSite(t, { route: serversRoute({ message: 'site temporarily unavailable' }, 503) })
  const secondary = await mockSite(t, { route: serversRoute({
    servers: [later], sysConfig: { show_tf: true, show_three_net_details: true, custom_ct_name: 'Secondary' },
    stats: { total: 1, offline: 1, globalSpeedIn: 14, globalSpeedOut: 10, globalNetTx: 25 }, regionStats: { cn: 2, jp: '4' }
  }) })
  t.after(() => traceRequests(t, 'multisite REST', primary, failed, secondary))
  installApi(t, [primary, failed, secondary, primary])
  const result = await fetchServers(await loadConfigOnce())
  assert.deepEqual(result.servers.map(({ id, _apiBase }) => [id, _apiBase]), [['other', secondary.origin], ['first', primary.origin]])
  assert.deepEqual(result.sysConfig, { show_tf: false, custom_ct_name: 'Primary' }, 'secondary show_three_net_details must not leak into primary sysConfig')
  assert.deepEqual(result.sysConfigByBase, {
    [primary.origin]: { show_tf: false, custom_ct_name: 'Primary' },
    [secondary.origin]: { show_tf: true, show_three_net_details: true, custom_ct_name: 'Secondary' }
  })
  assert.deepEqual(result.servers.map(({ _siteSysConfig }) => _siteSysConfig), [
    { show_tf: true, show_three_net_details: true, custom_ct_name: 'Secondary' },
    { show_tf: false, custom_ct_name: 'Primary' }
  ])
  assert.deepEqual(result.stats, { total: 2, online: 1, offline: 1, globalSpeedIn: 44, globalSpeedOut: 10, globalNetRx: 40, globalNetTx: 25 })
  assert.deepEqual(result.regionStats, { cn: 3, jp: 4 })
  assert.deepEqual(result.byBaseIds, { [primary.origin]: ['first'], [secondary.origin]: ['other'] })
  const replay = result.servers[1]
  assert.equal(replay.cpu, 73)
  assert.equal(replay.report_timestamp, time + 20000)
  assert.equal(replay.last_updated, time + 20000)
  assert.equal(replay.sample_timestamp, time + 20000)
  assert.deepEqual(replay.disk, { read_bps: 99, write_bps: 12 })
  assert.deepEqual(replay.gpu_info, [{ id: 1, info: 10 }])
  assert.equal(replay.ping_ct, null)
  assert.equal(replay.ping_cu, 0)
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].apiBase, failed.origin)
  assert.equal(result.errors[0].error.status, 503)
  assert.deepEqual(primary.trace.map(({ path }) => path), ['/api/config', '/api/servers'])
  assert.deepEqual(secondary.trace.map(({ path }) => path), ['/api/config', '/api/servers'])
  assert.deepEqual(failed.trace.map(({ path }) => path), ['/api/config', '/api/servers'])
})

test('fetchServers rejects instead of returning a silent empty dashboard if all sites fail', async (t) => {
  const site = await mockSite(t, { route({ entry, json }) {
    if (entry.path !== '/api/servers') return false
    json(502, { error: 'Fixture upstream failed' })
    return true
  } })
  installApi(t, [site])
  await assert.rejects(fetchServers(await loadConfigOnce()), { status: 502, message: 'Fixture upstream failed' })
})

test('fetchServerDetail replays only the requested server and exposes runtime sysConfig', async (t) => {
  const encodedId = 'edge/1 + ?'
  const ts = 1770000000000
  const site = await mockSite(t, { route({ entry, json }) {
    if (entry.path !== '/api/server') return false
    json(200, { data: { server: { id: encodedId, cpu: 1, report_timestamp: ts - 5000 },
      sysConfig: { show_tf: false }, latestReportUpdates: [
        { serverId: encodedId, reportTs: ts, samples: [{ data: { cpu: 9, loss_bd: 0 } }] },
        { serverId: 'another', reportTs: ts + 1000, samples: [{ data: { cpu: 100, loss_bd: 100 } }] }
      ] } })
    return true
  } })
  installApi(t, [site])
  const result = await fetchServerDetail(encodedId, await loadConfigOnce())
  assert.deepEqual(site.trace[1].query, { id: encodedId })
  assert.deepEqual(result, { id: encodedId, cpu: 9, loss_bd: 0, report_timestamp: ts, last_updated: ts, sample_timestamp: ts,
    sysConfig: { show_tf: false }, _apiBase: site.origin })
})

test('history hours whitelist, fallback, in-flight dedup per (base, id, hours), and GPU normalization', async (t) => {
  const site = await mockSite(t)
  installApi(t, [site], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  // Concurrent calls for invalid/default hours all map to 0.167 and deduplicate into a single HTTP request.
  const values = [0.167, 0.5, '1', 6, 12, 24, 48, 96, 168, 0, 2, 25, 'invalid', undefined]
  const rows = await Promise.all(values.map((hours) => fetchServerHistory('edge-1', hours, cfg)))
  assert.deepEqual(site.trace.slice(1).map(({ query }) => query.hours).sort(),
    ['0.167', '0.5', '1', '6', '12', '24', '48', '96', '168'].sort())
  assert.ok(rows.every((result) => result.length === 2))
  assert.deepEqual(rows[0].map(({ gpu_info }) => gpu_info), [[{ id: 0, name: 'QA GPU', info: 25 }], null])
  assert.deepEqual(rows[0].map(({ ping_ct, ping_cu, ping_cm }) => [ping_ct, ping_cu, ping_cm]), [[null, 0, false], [null, 0, '']])
})

test('public history over 24 hours returns 401 without redirect or JWT removal; 409 keeps messageKey', async (t) => {
  const site = await mockSite(t, { route({ entry, json }) {
    if (entry.path !== '/api/history/all') return false
    if (Number(entry.query.hours) > 24) json(401, { error: 'Sign in for longer history' })
    else json(409, { message: 'databaseUpgradeRequired', error: 'History schema unavailable' })
    return true
  } })
  const { writes, storage } = installApi(t, [site], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  await assert.rejects(fetchServerHistory('edge-1', 48, cfg), { status: 401, message: 'Sign in for longer history' })
  await assert.rejects(fetchServerHistory('edge-1', 24, cfg), { status: 409, messageKey: 'databaseUpgradeRequired', message: 'History schema unavailable' })
  assert.equal(storage.get('jwt_token'), jwt)
  assert.deepEqual(writes, [])
  assert.deepEqual(site.trace.slice(1).map(({ status, query }) => [status, query.hours]), [[401, '48'], [409, '24']])
})

test('cross-origin public secondary never receives primary JWT and its 401 cannot sign out primary', async (t) => {
  const primary = await mockSite(t, { isPublic: false })
  const secondary = await mockSite(t, { isPublic: true, route({ entry, json }) {
    if (entry.path === '/api/config') return false
    json(401, { error: 'Rejected by secondary' })
    return true
  } })
  t.after(() => traceRequests(t, 'secondary 401 isolation', primary, secondary))
  const { location, writes, storage } = installApi(t, [primary, secondary], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  assert.equal(cfg.is_public, false)
  assert.equal(cfg.authorization, true)
  assert.equal(getSiteConfig(secondary.origin), null)

  const stillSignedIn = () => {
    assert.equal(storage.get('jwt_token'), jwt)
    assert.equal(location.href, `${primary.origin}/`)
    assert.deepEqual(writes, [])
  }
  const list = await fetchServers(cfg)
  assert.ok(list.servers.length > 0 && list.servers.every(({ _apiBase }) => _apiBase === primary.origin))
  assert.deepEqual(list.errors.map(({ apiBase, error }) => [apiBase, error.status]), [[secondary.origin, 401]])
  stillSignedIn()
  await assert.rejects(fetchServerDetail('edge-1', cfg, secondary.origin), { status: 401, message: 'Rejected by secondary' })
  stillSignedIn()
  await assert.rejects(fetchServerHistory('edge-1', 1, cfg, secondary.origin), { status: 401, message: 'Rejected by secondary' })
  stillSignedIn()
  assert.equal((await fetchServerDetail('edge-1', cfg, primary.origin)).id, 'edge-1')
  assert.deepEqual(secondary.trace.map(({ path, status, authorization }) => [path, status, authorization]), [
    ['/api/config', 200, null],
    ['/api/servers', 401, null],
    ['/api/server', 401, null],
    ['/api/history/all', 401, null]
  ])
  assert.deepEqual(primary.trace.map(({ path, status, authorization }) => [path, status, authorization]), [
    ['/api/config', 200, `Bearer ${jwt}`],
    ['/api/servers', 200, `Bearer ${jwt}`],
    ['/api/server', 200, `Bearer ${jwt}`]
  ])
})

test('a 401 from a same-origin secondary with its own base path preserves the primary JWT', async (t) => {
  const site = await mockSite(t, { isPublic: false, route({ entry, json }) {
    if (!entry.path.startsWith('/api/secondary/')) return false
    json(401, { error: 'Secondary only' })
    return true
  } })
  const secondary = `${site.origin}/api/secondary`
  const { storage, writes } = installApi(t, [site, { origin: secondary }], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  assert.equal(cfg.authorization, true)
  await assert.rejects(fetchServerHistory('edge-1', 1, cfg, secondary), { status: 401, message: 'Secondary only' })
  assert.equal(storage.get('jwt_token'), jwt)
  await assert.rejects(exchangeTurnstileToken(secondary, 'qa-secondary-challenge'), { status: 401, message: 'Secondary only' })
  assert.equal(storage.get('jwt_token'), jwt)
  assert.deepEqual(writes, [])
  assert.ok((await fetchServerHistory('edge-1', 1, cfg)).length > 0)
  assert.deepEqual(site.trace.map(({ path, status, authorization }) => [path, status, authorization]), [
    ['/api/config', 200, `Bearer ${jwt}`],
    ['/api/secondary/api/config', 401, `Bearer ${jwt}`],
    ['/api/secondary/api/history/all', 401, `Bearer ${jwt}`],
    ['/api/secondary/api/config', 401, `Bearer ${jwt}`],
    ['/api/history/all', 200, `Bearer ${jwt}`]
  ])
})

test('saveThemeOptions rejects non-plain objects without HTTP and POSTs plain objects, updating cached config', async (t) => {
  const site = await mockSite(t)
  installApi(t, [site], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  class Theme {}
  for (const bad of [undefined, null, [], 'json', 7, new Date(), new Theme(), () => ({})]) {
    await assert.rejects(saveThemeOptions(bad, cfg), /non-array plain object/)
  }
  assert.deepEqual(site.trace.map(({ path }) => path), ['/api/config'])
  const plain = { viewMode: 'table' }
  await saveThemeOptions(plain, cfg)
  assert.deepEqual(getCachedConfig().theme_options, plain)
  const nullProto = Object.assign(Object.create(null), { gridColumns: 3 })
  await saveThemeOptions(nullProto, cfg)
  for (const [index, expected] of [[1, plain], [2, { gridColumns: 3 }]]) {
    const { method, path, authorization, body, contentType, status } = site.trace[index]
    assert.deepEqual({ method, path, authorization, body, contentType, status }, {
      method: 'POST', path: '/api/theme_options', authorization: `Bearer ${jwt}`, body: { theme_options: expected },
      contentType: 'application/json', status: 200
    })
  }
  assert.deepEqual(getCachedConfig().theme_options, { gridColumns: 3 })
})

test('early boot consumes /api/config only (never /api/servers) and in-memory servers cache reuses without extra HTTP', async (t) => {
  const site = await mockSite(t)
  installApi(t, [site])
  window.__cfsmEarlyBoot = {
    startedAt: Date.now(),
    bases: [site.origin],
    requests: {
      [`${site.origin}/api/config`]: Promise.resolve({
        status: 200,
        parseFailed: false,
        data: { data: { is_public: true, authorization: false, turnstile_enabled: false, verified: true, site_title: 'Early' } }
      })
    }
  }

  const cfg = await loadConfigOnce()
  assert.equal(cfg.site_title, 'Early')
  assert.deepEqual(site.trace, [], 'early /api/config must not trigger duplicate network request')

  const first = await fetchServers(cfg)
  assert.deepEqual(first.servers.map(({ id }) => id), ['edge-1'])
  assert.deepEqual(site.trace.map(({ path }) => path), ['/api/servers'])

  // Live WS metric sync updates in-memory cache; route round-trip reuses cache with 0 HTTP.
  syncCachedServer(site.origin, { id: 'edge-1', cpu: 88.5 })
  const cached = await fetchServers(cfg)
  assert.equal(cached.fromMemoryCache, true)
  assert.equal(cached.servers[0].cpu, 88.5)
  assert.equal(getCachedServers().servers[0].cpu, 88.5)
  assert.deepEqual(site.trace.map(({ path }) => path), ['/api/servers'], 'non-forced fetchServers must reuse memory cache')

  // Forced refresh (visibilitychange / manual retry) hits network once.
  await fetchServers(cfg, { force: true })
  assert.deepEqual(site.trace.map(({ path }) => path), ['/api/servers', '/api/servers'])
  clearServersMemoryCache()
  assert.equal(getCachedServers(), null)
})

test('failed early boot /api/config falls back cleanly to normal request flow', async (t) => {
  const site = await mockSite(t)
  installApi(t, [site])
  window.__cfsmEarlyBoot = {
    startedAt: Date.now(),
    bases: [site.origin],
    requests: {
      [`${site.origin}/api/config`]: Promise.resolve({ status: 0, data: null, parseFailed: false })
    }
  }

  const cfg = await loadConfigOnce()
  assert.equal(cfg.site_title, 'QA Monitor')
  const result = await fetchServers(cfg)
  assert.equal(result.servers.length, 1)
  assert.deepEqual(site.trace.map(({ path }) => path), ['/api/config', '/api/servers'])
})

test('initial /api/config does not send stale X-Turnstile-Verified and clears it when Turnstile is disabled', async (t) => {
  const site = await mockSite(t, { isPublic: true, turnstile: false })
  const { storage } = installApi(t, [site], { [verifiedKey]: 'stale-old-credential' })

  const cfg = await loadConfigOnce()
  assert.equal(cfg.turnstile_enabled, false)
  assert.equal(storage.get(verifiedKey), undefined, 'stale Turnstile credential cleared once turnstile_enabled !== true')
  const res = await fetchServers(cfg)
  assert.equal(res.servers.length, 1)
  assert.deepEqual(site.trace.map(({ path, status, credential }) => [path, status, credential]), [
    ['/api/config', 200, null],
    ['/api/servers', 200, null]
  ])
})

test('Turnstile verified credential falls back to memory when localStorage.setItem throws', async (t) => {
  const site = await mockSite(t, { isPublic: true, turnstile: true })
  installApi(t, [site])
  const brokenStorage = {
    getItem() { return null },
    setItem() { throw new Error('QuotaExceededError') },
    removeItem() {}
  }
  t.mock.property(globalThis, 'localStorage', brokenStorage)

  setTurnstileVerified('mem-verified-token', site.origin)
  assert.equal(getTurnstileVerified(site.origin), 'mem-verified-token')
  setTurnstileVerified('', site.origin)
  assert.equal(getTurnstileVerified(site.origin), '')
})

test('_retried403 still returning 403 drops the failed Turnstile credential and stops retrying', async (t) => {
  const site = await mockSite(t, {
    isPublic: true, turnstile: true,
    route({ entry, json }) {
      if (entry.path === '/api/servers') {
        json(403, { error: 'Rejected after retry' })
        return true
      }
      return false
    }
  })
  const { storage } = installApi(t, [site], { [verifiedKey]: 'bad-retried-cred' })

  await assert.rejects(
    apiFetch(site.origin, '/api/servers', { turnstileEnabled: true, _retried403: true }),
    { status: 403, message: 'Rejected after retry' }
  )
  assert.equal(storage.get(verifiedKey), undefined, 'rejected credential cleared after failed _retried403')
  assert.equal(getTurnstileVerified(site.origin), '')
  assert.deepEqual(site.trace.map(({ path, status, credential }) => [path, status, credential]), [
    ['/api/servers', 403, 'bad-retried-cred']
  ])
})

test('HTTP 200 returning non-JSON HTML error page throws explicit INVALID_JSON error instead of silent empty array', async (t) => {
  const origin = 'http://127.0.0.1:8787'
  installApi(t, [{ origin }])
  t.mock.method(globalThis, 'fetch', async () => new Response('<html><body>502 Bad Gateway</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html' }
  }))

  await assert.rejects(apiFetch(origin, '/api/servers'), { code: 'INVALID_JSON', status: 200 })
})

test('public sanitized snapshot persists only anonymous non-Turnstile public nodes and strips hidden/private data', async (t) => {
  const site = await mockSite(t, { isPublic: true, turnstile: false })
  const { storage } = installApi(t, [site])
  const cfg = await loadConfigOnce()
  await fetchServers(cfg)

  const snapshot = loadServersSnapshot()
  assert.ok(snapshot, 'anonymous public non-Turnstile fetch persists snapshot')
  assert.equal(snapshot.servers.length, 1)
  assert.equal(snapshot.isPublic, true)
  assert.equal(snapshot.turnstileEnabled, false)

  // Snapshot must never load when a local JWT is present.
  storage.set('jwt_token', jwt)
  assert.equal(loadServersSnapshot(), null, 'logged-in session must not paint anonymous snapshot')
  storage.delete('jwt_token')

  // Hidden nodes or Turnstile/private snapshots must never be returned.
  const key = 'cfsm_mono_servers_snapshot_v1'
  storage.set(key, JSON.stringify({ ...snapshot, isPublic: false }))
  assert.equal(loadServersSnapshot(), null)
  assert.equal(storage.has(key), false)

  storage.set(key, JSON.stringify({ ...snapshot, turnstileEnabled: true }))
  assert.equal(loadServersSnapshot(), null)
  assert.equal(storage.has(key), false)

  storage.set(key, JSON.stringify({
    ...snapshot,
    servers: [makeNode({ id: 'pub-1', is_hidden: '0' }), makeNode({ id: 'hid-1', is_hidden: '1' })]
  }))
  const loaded = loadServersSnapshot()
  assert.deepEqual(loaded.servers.map((s) => s.id), ['pub-1'], 'hidden nodes are strictly excluded')

  const revBefore = snapshotInvalidationVersion.value
  clearServersSnapshot()
  assert.equal(snapshotInvalidationVersion.value, revBefore + 1)
  assert.equal(loadServersSnapshot(), null)
})

test('P0-1 & P1-1: authGeneration invalidation purges hidden nodes, blocks stale in-flight write, and private unauth clears expired JWT', async (t) => {
  let releaseServers
  const serversGate = new Promise((r) => { releaseServers = r })
  const site = await mockSite(t, {
    isPublic: false,
    route({ entry, json }) {
      if (entry.path === '/api/servers') {
        serversGate.then(() => {
          json(200, { data: {
            servers: [makeNode({ id: 'pub-1', is_hidden: '0' }), makeNode({ id: 'hid-1', is_hidden: '1' })],
            stats: { total: 2, online: 2, offline: 0 },
            regionStats: { cn: 2 },
            latestReportUpdates: [],
            sysConfig: {}
          } })
        })
        return true
      }
      return false
    }
  })
  installApi(t, [site], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  assert.equal(cfg.authorization, true)

  // Start /api/servers while logged in, then clear JWT before it resolves.
  const progressCalls = []
  const inflight = fetchServers(cfg, { onSiteLoaded: (p) => progressCalls.push(p) })
  const seqBefore = revokedBaseEvent.value.seq
  clearJwtToken()
  assert.ok(revokedBaseEvent.value.seq > seqBefore, 'clearing JWT emits revokedBaseEvent')
  assert.equal(revokedBaseEvent.value.all, true)

  releaseServers()
  // P0-1: late response after auth invalidation MUST reject with staleAuth: true (never returning hid-1 or firing onSiteLoaded).
  await assert.rejects(() => inflight, (err) => err?.staleAuth === true)
  assert.deepEqual(progressCalls, [], 'onSiteLoaded must not fire after auth invalidation')
  assert.equal(getCachedServers(), null, 'stale pre-invalidation response must not repopulate memory cache')
  assert.equal(getCachedServerById('hid-1'), null, 'hidden node must not survive in memory cache')

  // Primary private site with expired JWT: /api/config returns is_public=false, authorization=false -> clears JWT & redirects
  const privSite = await mockSite(t, {
    isPublic: false,
    route({ entry, json }) {
      if (entry.path === '/api/config') {
        json(200, { data: { is_public: false, authorization: false, turnstile_enabled: false } })
        return true
      }
      return false
    }
  })
  const { storage: privStorage } = installApi(t, [privSite], { jwt_token: 'expired-jwt' })
  await assert.rejects(() => loadConfigOnce(), (err) => err.status === 401 && err.redirecting === true)
  assert.equal(privStorage.get('jwt_token'), undefined, 'expired JWT must be cleared on private unauthorized config')
  assert.equal(globalThis.window.location.href, '/admin#/admin')
})

test('P0-4: early boot /api/config survives >60s and fetchServers({ forceBases }) refreshes only the targeted site', async (t) => {
  const siteA = await mockSite(t, { node: makeNode({ id: 'a-1', name: 'Site A' }) })
  const siteB = await mockSite(t, { node: makeNode({ id: 'b-1', name: 'Site B' }) })
  installApi(t, [siteA, siteB])

  // Simulate a slow network where early boot started 120s ago (exceeds old 60s cap)
  globalThis.window.__cfsmEarlyBoot = {
    startedAt: Date.now() - 120_000,
    requests: {
      [siteA.origin + '/api/config']: Promise.resolve({
        status: 200,
        parseFailed: false,
        data: { data: { is_public: true, turnstile_enabled: false, site_title: 'Slow Boot' } }
      })
    }
  }
  const cfg = await loadConfigOnce()
  assert.equal(cfg.site_title, 'Slow Boot')
  assert.equal(siteA.trace.filter((r) => r.path === '/api/config').length, 0, 'aged early boot /api/config reused with 0 duplicate HTTP')

  // Load both sites once into memory cache
  await fetchServers(cfg)
  assert.equal(siteA.trace.filter((r) => r.path === '/api/servers').length, 1)
  assert.equal(siteB.trace.filter((r) => r.path === '/api/servers').length, 1)

  // Targeted refresh of siteB ONLY -> siteA must receive ZERO extra /api/servers requests
  const refreshed = await fetchServers(cfg, { forceBases: [siteB.origin] })
  assert.equal(refreshed.servers.length, 2, 'merged result still includes cached siteA and refreshed siteB')
  assert.equal(siteA.trace.filter((r) => r.path === '/api/servers').length, 1, 'healthy siteA untouched')
  assert.equal(siteB.trace.filter((r) => r.path === '/api/servers').length, 2, 'targeted siteB refreshed')
})

test('P1-2: syncCachedServer and syncCachedOnlineStats persist online transitions & traffic deltas in memory cache', async (t) => {
  const now = Date.now()
  const site = await mockSite(t, {
    route({ entry, json }) {
      if (entry.path === '/api/servers') {
        json(200, { data: {
          servers: [
            makeNode({ id: 'n1', last_updated: now - 5000, report_timestamp: undefined, net_rx: 1000, net_tx: 500 }),
            makeNode({ id: 'n2', last_updated: now - 600_000, report_timestamp: undefined, net_rx: 200, net_tx: 100 })
          ],
          stats: { total: 2, online: 1, offline: 1, globalNetRx: 5000, globalNetTx: 2000 },
          regionStats: { cn: 2 },
          latestReportUpdates: [],
          sysConfig: {}
        } })
        return true
      }
      return false
    }
  })
  installApi(t, [site])
  const cfg = await loadConfigOnce()
  await fetchServers(cfg)
  assert.equal(getCachedServers().stats.online, 1)

  // n2 comes online via WS with new traffic counters
  syncCachedServer(site.origin, { id: 'n2', last_updated: now, net_rx: 700, net_tx: 400 })
  syncCachedOnlineStats(now)
  const cached = getCachedServers()
  assert.equal(cached.stats.online, 2, 'online count persisted in memory cache')
  assert.equal(cached.stats.offline, 0)
  assert.equal(cached.stats.globalNetRx, 5500, 'rx delta persisted in memory cache')
  assert.equal(cached.stats.globalNetTx, 2300, 'tx delta persisted in memory cache')
})

test('P1-3: failed secondary /api/config records error without caching null so retry succeeds', async (t) => {
  let failSecondary = true
  const primary = await mockSite(t, { node: makeNode({ id: 'p-1' }) })
  const secondary = await mockSite(t, {
    node: makeNode({ id: 's-1' }),
    route({ entry, json }) {
      if (entry.path === '/api/config' && failSecondary) {
        json(503, { error: 'Secondary unavailable' })
        return true
      }
      return false
    }
  })
  installApi(t, [primary, secondary])
  await loadConfigOnce()

  const first = await loadSiteConfigOnce(secondary.origin)
  assert.equal(first, null)
  assert.equal(getSiteConfigError(secondary.origin)?.status, 503, 'records secondary config failure')
  assert.equal(getSiteConfig(secondary.origin), null)

  // Calling loadSiteConfigOnce again BEFORE explicit clearSiteConfigError must NOT re-probe /api/config
  const secondProbe = await loadSiteConfigOnce(secondary.origin)
  assert.equal(secondProbe, null)
  assert.equal(secondary.trace.filter((r) => r.path === '/api/config').length, 1, 'no duplicate /api/config probe on 503')

  // Retry after secondary recovers -> succeeds cleanly because null was NOT permanently cached
  failSecondary = false
  clearSiteConfigError(secondary.origin)
  const recovered = await loadSiteConfigOnce(secondary.origin)
  assert.equal(recovered?.is_public, true)
  assert.equal(getSiteConfigError(secondary.origin), null)
})

test('P0-2: private secondary in-flight /api/servers deduplicates to 1 request; 503 secondary config sends 1 /api/config and 0 /api/servers', async (t) => {
  // (a) Private secondary in-flight /api/servers shared cleanly across concurrent fetchServers calls
  let releasePrivateServers
  const privateGate = new Promise((r) => { releasePrivateServers = r })
  const primary = await mockSite(t, { isPublic: false, hiddenNode: null, node: makeNode({ id: 'p-1' }) })
  const privateSec = await mockSite(t, {
    isPublic: false,
    node: makeNode({ id: 'priv-sec-1' }),
    route({ entry, json }) {
      if (entry.path === '/api/servers') {
        privateGate.then(() => {
          json(200, { data: {
            servers: [makeNode({ id: 'priv-sec-1' })],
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
  installApi(t, [primary, privateSec], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  const p1 = fetchServers(cfg)
  const p2 = fetchServers(cfg)
  releasePrivateServers()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.servers.length, 2)
  assert.equal(r2.servers.length, 2)
  assert.equal(privateSec.trace.filter((r) => r.path === '/api/servers').length, 1,
    'private secondary must receive strictly 1 /api/servers despite concurrent fetchServers')

  // (b) Secondary /api/config 503 -> 1 /api/config, 0 /api/servers, and subsequent loadSiteConfigOnce does not re-probe
  const primary2 = await mockSite(t, { node: makeNode({ id: 'p-2' }) })
  const brokenSec = await mockSite(t, {
    node: makeNode({ id: 'bad-sec-1' }),
    route({ entry, json }) {
      if (entry.path === '/api/config') {
        json(503, { error: 'Unavailable' })
        return true
      }
      return false
    }
  })
  installApi(t, [primary2, brokenSec])
  const cfg2 = await loadConfigOnce()
  const res2 = await fetchServers(cfg2)
  assert.equal(res2.servers.map((s) => s.id).join(','), 'p-2')
  assert.equal(res2.errors.length, 1)
  // Calling loadSiteConfigOnce (like connectAllWs would) must NOT fire a 2nd /api/config
  assert.equal(await loadSiteConfigOnce(brokenSec.origin), null)
  assert.equal(brokenSec.trace.filter((r) => r.path === '/api/config').length, 1, 'strictly 1 /api/config on 503')
  assert.equal(brokenSec.trace.filter((r) => r.path === '/api/servers').length, 0, 'strictly 0 /api/servers when secondary /api/config fails')
})

test('P2-b: syncCachedServersBatch updates multiple servers via O(1) index map and recomputes stats once per base', async (t) => {
  const now = Date.now()
  const site = await mockSite(t, {
    route({ entry, json }) {
      if (entry.path === '/api/servers') {
        json(200, { data: {
          servers: [
            makeNode({ id: 'n1', last_updated: now - 600_000, report_timestamp: undefined, cpu: 10, net_rx: 100, net_tx: 50 }),
            makeNode({ id: 'n2', last_updated: now - 600_000, report_timestamp: undefined, cpu: 20, net_rx: 200, net_tx: 80 })
          ],
          stats: { total: 2, online: 0, offline: 2, globalNetRx: 1000, globalNetTx: 500 },
          regionStats: { cn: 2 },
          latestReportUpdates: [],
          sysConfig: {}
        } })
        return true
      }
      return false
    }
  })
  installApi(t, [site])
  const cfg = await loadConfigOnce()
  await fetchServers(cfg)
  syncCachedServersBatch([
    { _apiBase: site.origin, id: 'n1', last_updated: now, cpu: 55, net_rx: 300, net_tx: 150 },
    { _apiBase: site.origin, id: 'n2', last_updated: now, cpu: 66, net_rx: 500, net_tx: 180 }
  ], now)
  const cached = getCachedServers()
  assert.equal(cached.stats.online, 2)
  assert.equal(cached.stats.offline, 0)
  assert.equal(cached.stats.globalNetRx, 1500)
  assert.equal(cached.stats.globalNetTx, 700)
  assert.equal(getCachedServerById('n2', site.origin).cpu, 66)
})

test('P0-2 (early boot): secondary 503 from __cfsmEarlyBoot records failure with zero fallback /api/config and zero /api/servers', async (t) => {
  const primary = await mockSite(t, { node: makeNode({ id: 'p-1' }) })
  const brokenSec = await mockSite(t, {
    node: makeNode({ id: 's-1' }),
    route({ entry, json }) {
      if (entry.path === '/api/config') {
        json(503, { error: 'Secondary down' })
        return true
      }
      return false
    }
  })
  installApi(t, [primary, brokenSec])

  // Simulate index.html boot prefetch that already received 503 from brokenSec/api/config.
  let earlySecCalls = 0
  globalThis.window.__cfsmEarlyBoot = {
    startedAt: Date.now(),
    bases: [primary.origin, brokenSec.origin],
    requests: {
      [primary.origin + '/api/config']: Promise.resolve({
        status: 200,
        parseFailed: false,
        data: { data: { is_public: true, turnstile_enabled: false, site_title: 'Primary Early' } }
      }),
      [brokenSec.origin + '/api/config']: (earlySecCalls += 1, Promise.resolve({
        status: 503,
        parseFailed: false,
        data: { error: 'Secondary down' }
      }))
    }
  }

  const cfg = await loadConfigOnce()
  const res = await fetchServers(cfg)
  assert.equal(res.servers.map((s) => s.id).join(','), 'p-1')
  assert.equal(res.errors.length, 1)
  assert.equal(getSiteConfigError(brokenSec.origin)?.status, 503)
  assert.equal(earlySecCalls + brokenSec.trace.filter((r) => r.path === '/api/config').length, 1,
    'total /api/config attempts for 503 secondary must be strictly 1 (no fallback re-probe)')
  assert.equal(brokenSec.trace.filter((r) => r.path === '/api/servers').length, 0,
    'zero /api/servers when early boot secondary /api/config returned 503')
})

test('P1: syncCachedServersBatch preserves non-enumerable _probeFieldTs across cache write and readback', async (t) => {
  const now = Date.now()
  const site = await mockSite(t, {
    node: makeNode({ id: 'edge-1', last_updated: now - 5000, report_timestamp: undefined, ping: [{ ts: now - 5000, ct: 12 }] })
  })
  installApi(t, [site])
  const cfg = await loadConfigOnce()
  const initial = await fetchServers(cfg)
  const merged = mergeServerMetrics(initial.servers[0], { ping_ct: false, loss_ct: false }, now + 5000)
  assert.equal(merged._probeFieldTs.ping_ct, now + 5000)

  syncCachedServersBatch([merged], now + 5000)

  const cachedAll = getCachedServers()
  const fromList = cachedAll.servers.find((s) => s.id === 'edge-1')
  const fromById = getCachedServerById('edge-1', site.origin)
  assert.equal(fromList.ping_ct, false)
  assert.deepEqual(fromList._probeFieldTs, { ping_ct: now + 5000, loss_ct: now + 5000 })
  assert.deepEqual(fromById._probeFieldTs, { ping_ct: now + 5000, loss_ct: now + 5000 })
  assert.equal(Object.keys(fromList).includes('_probeFieldTs'), false, '_probeFieldTs remains non-enumerable')
})
