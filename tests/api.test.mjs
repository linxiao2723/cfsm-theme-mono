import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  clearServersSnapshot, fetchServerDetail, fetchServerHistory, fetchServers, getCachedConfig, getSiteConfig,
  loadConfigOnce, loadServersSnapshot, resetConfigCache, saveThemeOptions
} from '../src/utils/api.js'
import { apiFetch, exchangeTurnstileToken, resetAuthRedirectGuard } from '../src/utils/http.js'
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

test('fetchServers merges sites by configured precedence, honors sort order, and tolerates one failure', async (t) => {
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
  assert.deepEqual(result.sysConfig, { show_tf: false, custom_ct_name: 'Primary', show_three_net_details: true })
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
  assert.deepEqual(secondary.trace.map(({ path }) => path), ['/api/servers'])
  assert.deepEqual(failed.trace.map(({ path }) => path), ['/api/servers'])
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

test('history hours whitelist and fallback are reflected in real requests; GPU data normalizes', async (t) => {
  const site = await mockSite(t)
  installApi(t, [site], { jwt_token: jwt })
  const cfg = await loadConfigOnce()
  const values = [0.167, 0.5, '1', 6, 12, 24, 48, 96, 168, 0, 2, 25, 'invalid', undefined]
  const rows = await Promise.all(values.map((hours) => fetchServerHistory('edge-1', hours, cfg)))
  assert.deepEqual(site.trace.slice(1).map(({ query }) => query.hours).sort(),
    ['0.167', '0.5', '1', '6', '12', '24', '48', '96', '168', '0.167', '0.167', '0.167', '0.167', '0.167'].sort())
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

test('a 401 from an unprobed public secondary cannot sign out a private primary session', async (t) => {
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
    ['/api/servers', 401, `Bearer ${jwt}`],
    ['/api/server', 401, `Bearer ${jwt}`],
    ['/api/history/all', 401, `Bearer ${jwt}`]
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
    ['/api/config', 200, `Bearer ${jwt}`], ['/api/secondary/api/history/all', 401, `Bearer ${jwt}`],
    ['/api/secondary/api/config', 401, `Bearer ${jwt}`], ['/api/history/all', 200, `Bearer ${jwt}`]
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

test('early boot results are consumed once for config and servers without extra requests', async (t) => {
  const site = await mockSite(t)
  installApi(t, [site])
  const node = makeNode({ id: 'early-node' })
  window.__cfsmEarlyBoot = {
    startedAt: Date.now(),
    bases: [site.origin],
    requests: {
      [`${site.origin}/api/config`]: Promise.resolve({
        status: 200,
        data: { data: { is_public: true, authorization: false, turnstile_enabled: false, verified: true, site_title: 'Early' } }
      }),
      [`${site.origin}/api/servers`]: Promise.resolve({
        status: 200,
        data: { data: { servers: [node], stats: { total: 1, online: 1 }, regionStats: {}, latestReportUpdates: [], sysConfig: {} } }
      })
    }
  }

  const cfg = await loadConfigOnce()
  assert.equal(cfg.site_title, 'Early')
  const result = await fetchServers(cfg)
  assert.deepEqual(result.servers.map(({ id }) => id), ['early-node'])
  assert.deepEqual(site.trace, [], 'early results must not trigger network requests')

  await fetchServers(cfg)
  assert.deepEqual(site.trace.map(({ path }) => path), ['/api/servers'], 'an early result is consumed at most once')
})

test('failed early boot results fall back to the normal request flow', async (t) => {
  const site = await mockSite(t)
  installApi(t, [site])
  window.__cfsmEarlyBoot = {
    startedAt: Date.now(),
    bases: [site.origin],
    requests: {
      [`${site.origin}/api/config`]: Promise.resolve({ status: 403, data: { error: 'Verification required' } }),
      [`${site.origin}/api/servers`]: Promise.resolve({ status: 0, data: null })
    }
  }

  const cfg = await loadConfigOnce()
  assert.equal(cfg.site_title, 'QA Monitor')
  const result = await fetchServers(cfg)
  assert.equal(result.servers.length, 1)
  assert.deepEqual(site.trace.map(({ path }) => path), ['/api/config', '/api/servers'])
})

test('servers snapshot round-trips and private snapshots require a stored login', async (t) => {
  const site = await mockSite(t)
  const { storage } = installApi(t, [site])
  const cfg = await loadConfigOnce()
  await fetchServers(cfg)

  const snapshot = loadServersSnapshot()
  assert.ok(snapshot, 'a complete fetch saves a snapshot')
  assert.equal(snapshot.servers.length, 1)
  assert.equal(snapshot.isPublic, true)

  const key = 'cfsm_mono_servers_snapshot_v1'
  storage.set(key, JSON.stringify({ ...snapshot, isPublic: false }))
  assert.equal(loadServersSnapshot(), null, 'private snapshot without a login token is not painted')
  assert.equal(storage.has(key), false, 'the unusable private snapshot is cleared')

  storage.set('jwt_token', jwt)
  storage.set(key, JSON.stringify({ ...snapshot, isPublic: false }))
  assert.ok(loadServersSnapshot(), 'private snapshot paints while a login token is stored')

  clearServersSnapshot()
  assert.equal(loadServersSnapshot(), null)
})
