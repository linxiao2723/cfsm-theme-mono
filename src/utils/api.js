import { ref } from 'vue'
import {
  apiFetch,
  clearJwtToken,
  ensureTurnstileVerified,
  getApiBaseKey,
  getAuthGeneration,
  getJwtToken,
  getTurnstileVerified,
  isTurnstileEnabled,
  notifySiteConfigUpdated,
  onAuthInvalidated,
  onBaseAccessRevoked,
  redirectToAdminLogin,
  resetTurnstileMemory,
  resetWsTimeoutState,
  setTurnstileVerified,
  shouldSendJwt,
  siteConfigsByBase
} from './http.js'
import { getApiBases, getPrimaryApiBase, resolveTrustedApiBase } from './config.js'
import { isServerOnline, toNum } from './format.js'
import { replayReportSamples } from './metrics.js'

export const ALLOWED_HISTORY_HOURS = [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168]
const STAT_FIELDS = ['total', 'online', 'offline', 'globalSpeedIn', 'globalSpeedOut', 'globalNetRx', 'globalNetTx']

let cachedConfigPromise = null
let cachedConfigData = null
const siteConfigPromisesByBase = new Map()
const siteConfigErrorsByBase = new Map()
const baseRevocationGen = new Map()

// Page-lifecycle in-memory server list cache & per-base in-flight request tables.
const serversCacheByBase = new Map()
const serversInFlightByBase = new Map()
const detailInFlight = new Map()
const historyInFlight = new Map()

// Reactive invalidation signals so Dashboard / ServerDetail immediately purge
// painted snapshots or revoked site data on private/Turnstile/401 transitions.
export const snapshotInvalidationVersion = ref(0)
export const revokedBaseEvent = ref({ seq: 0, apiBase: '', all: false, reason: '', snapshotOnly: false })

function unwrap(res) {
  return res?.data && typeof res.data === 'object' ? res.data : res
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
}

function createStaleAuthError(reason = 'stale-auth') {
  const err = new Error('Request cancelled due to authentication state change')
  err.staleAuth = true
  err.reason = reason
  return err
}

export function getBaseRevocationGen(apiBase) {
  const base = getApiBaseKey(apiBase)
  return base ? (baseRevocationGen.get(base) || 0) : 0
}

function bumpBaseRevocationGen(apiBase) {
  const base = getApiBaseKey(apiBase)
  if (!base) return 0
  const next = (baseRevocationGen.get(base) || 0) + 1
  baseRevocationGen.set(base, next)
  return next
}

// --- Early boot config prefetch ------------------------------------------
// index.html ONLY prefetches /api/config (without X-Turnstile-Verified and
// without speculative /api/servers). Share the exact in-flight Promise for the
// entire page lifecycle (no artificial age expiry) so slow networks never fire
// a duplicate /api/config request.
async function takeEarlyConfig(apiBase, { preserveFailure = false } = {}) {
  const early = globalThis.window?.__cfsmEarlyBoot
  if (!early || typeof early !== 'object') return null
  const base = getApiBaseKey(apiBase)
  const key = `${base}/api/config`
  const entry = early.requests?.[key]
  if (!entry) return null
  delete early.requests[key]
  const result = await entry
  if (!result || result.status !== 200) {
    if (preserveFailure) {
      const status = Number(result?.status) || 0
      const msg = (result?.data && typeof result.data === 'object' && (result.data.error || result.data.message)) ||
        (status > 0 ? `HTTP ${status}` : 'Early /api/config request failed')
      const err = new Error(msg)
      err.status = status
      err.data = result?.data ?? null
      throw err
    }
    return null
  }
  if (result.parseFailed || !isPlainObject(result.data)) {
    const err = new Error('Invalid JSON response from API')
    err.status = 200
    err.code = 'INVALID_JSON'
    err.data = result.data
    throw err
  }
  return result.data
}

// --- 0ms Public Sanitized Persistent Snapshot ----------------------------
const SERVERS_SNAPSHOT_KEY = 'cfsm_mono_servers_snapshot_v1'
const SERVERS_SNAPSHOT_VERSION = 2
const SERVERS_SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000
const SERVERS_SNAPSHOT_MAX_BYTES = 900_000

function snapshotBasesMatch(bases) {
  if (!Array.isArray(bases) || bases.length === 0) return false
  const current = [...new Set(getApiBases().map((base) => getApiBaseKey(base)))]
  const saved = [...new Set(bases.map((base) => getApiBaseKey(base)))]
  return saved.every((base) => current.includes(base))
}

function snapshotContainsBase(apiBase) {
  const target = getApiBaseKey(apiBase)
  if (!target) return false
  try {
    const raw = localStorage.getItem(SERVERS_SNAPSHOT_KEY)
    if (!raw) return false
    const snapshot = JSON.parse(raw)
    if (!snapshot || typeof snapshot !== 'object') return false
    if (Array.isArray(snapshot.bases) && snapshot.bases.some((b) => getApiBaseKey(b) === target)) {
      return true
    }
    const primaryBase = getPrimaryApiBase()
    if (Array.isArray(snapshot.servers) && snapshot.servers.some((s) => getApiBaseKey(s?._apiBase || primaryBase) === target)) {
      return true
    }
  } catch {}
  return false
}

function isBaseSnapshotEligible(apiBase, primaryCfg) {
  if (getJwtToken()) return false
  const base = getApiBaseKey(apiBase)
  const siteCfg = isPrimaryApiBase(base) ? primaryCfg : getSiteConfig(base)
  if (!siteCfg || typeof siteCfg !== 'object') return false
  const isPublic = siteCfg.is_public === true
  const turnstileOn = isTurnstileEnabled(siteCfg)
  const authorized = siteCfg.authorization === true
  return isPublic && !turnstileOn && !authorized
}

function cloneServer(source, overrides = null, extraProbeTs = null) {
  const copy = overrides ? { ...source, ...overrides } : { ...source }
  const srcTs = source?._probeFieldTs
  const ovrTs = overrides?._probeFieldTs
  if (srcTs || ovrTs || extraProbeTs) {
    const mergedProbeTs = {
      ...(srcTs && typeof srcTs === 'object' ? srcTs : {}),
      ...(ovrTs && typeof ovrTs === 'object' ? ovrTs : {}),
      ...(extraProbeTs && typeof extraProbeTs === 'object' ? extraProbeTs : {})
    }
    if (Object.keys(mergedProbeTs).length > 0) {
      Object.defineProperty(copy, '_probeFieldTs', {
        value: mergedProbeTs,
        enumerable: false,
        configurable: true,
        writable: true
      })
    }
  }
  return copy
}

export function enrichServerMeta(server) {
  if (!server || typeof server !== 'object') return server
  const group = String(server.server_group || server.group || '').trim()
  const tagsText = Array.isArray(server.tags) ? server.tags.join(' ') : (server.tags || '')
  server._group = group
  server._searchHay = `${server.name || ''} ${server.region || ''} ${server.country_code || ''} ${server.country || ''} ${server.os || ''} ${group} ${tagsText}`.toLowerCase()
  return server
}

function sanitizePublicServer(server) {
  if (!server || typeof server !== 'object') return null
  if (String(server.is_hidden) === '1') return null
  const copy = { ...server }
  delete copy.note
  delete copy._group
  delete copy._searchHay
  delete copy._probeFieldTs
  return copy
}

export function clearServersSnapshot() {
  try {
    localStorage.removeItem(SERVERS_SNAPSHOT_KEY)
  } catch {}
  snapshotInvalidationVersion.value += 1
}

function emitBaseRevoked(apiBase, all, reason, { snapshotOnly = false } = {}) {
  revokedBaseEvent.value = {
    seq: revokedBaseEvent.value.seq + 1,
    apiBase: all ? '' : getApiBaseKey(apiBase),
    all: Boolean(all),
    reason: reason || '',
    snapshotOnly: Boolean(snapshotOnly)
  }
}

/**
 * Strip a restricted/private/Turnstile site ONLY from the public localStorage
 * snapshot (and painted anonymous snapshot DOM) WITHOUT cancelling active
 * in-flight requests or evicting authenticated in-memory cache entries.
 */
export function stripBaseFromPublicSnapshot(apiBase, reason = '') {
  const base = getApiBaseKey(apiBase)
  if (!base) return
  if (snapshotContainsBase(base)) {
    clearServersSnapshot()
    emitBaseRevoked(base, false, reason || 'snapshot-stripped', { snapshotOnly: true })
  }
}

/**
 * Full access revocation (401/403/auth loss): clears cached data, in-flight
 * tracking, bumps per-base revocation generation, and notifies views to purge
 * rendered nodes and disconnect WS.
 */
export function revokeBaseData(apiBase, reason = '') {
  const base = getApiBaseKey(apiBase)
  const isAll = !base || isPrimaryApiBase(base)
  if (isAll) {
    for (const b of getApiBases()) bumpBaseRevocationGen(b)
    if (base) bumpBaseRevocationGen(base)
    clearServersMemoryCache()
    clearServersSnapshot()
  } else {
    bumpBaseRevocationGen(base)
    serversCacheByBase.delete(base)
    serversInFlightByBase.delete(base)
    if (snapshotContainsBase(base)) {
      clearServersSnapshot()
    }
  }
  emitBaseRevoked(base, isAll, reason, { snapshotOnly: false })
}

onAuthInvalidated(({ reason }) => {
  for (const b of getApiBases()) bumpBaseRevocationGen(b)
  clearServersMemoryCache()
  clearServersSnapshot()
  emitBaseRevoked('', true, reason || 'auth-invalidated', { snapshotOnly: false })
})

onBaseAccessRevoked((base, reason) => {
  revokeBaseData(base, reason || 'access-revoked')
})

export function saveServersSnapshot(result, cfg) {
  try {
    const primaryBase = getPrimaryApiBase()
    if (!result || !Array.isArray(result.servers) || !isBaseSnapshotEligible(primaryBase, cfg)) {
      clearServersSnapshot()
      return
    }
    const allBases = [...new Set(getApiBases())]
    const eligibleBases = allBases.filter((base) => isBaseSnapshotEligible(base, cfg))
    if (eligibleBases.length === 0) {
      clearServersSnapshot()
      return
    }
    const eligibleSet = new Set(eligibleBases)
    let strippedAny = eligibleBases.length !== allBases.length
    const publicServers = []
    for (const s of result.servers) {
      const sBase = getApiBaseKey(s?._apiBase || primaryBase)
      if (!eligibleSet.has(sBase)) {
        strippedAny = true
        continue
      }
      const clean = sanitizePublicServer(s)
      if (!clean) {
        strippedAny = true
        continue
      }
      publicServers.push(clean)
    }
    if (publicServers.length === 0) {
      clearServersSnapshot()
      return
    }

    const byBaseIds = {}
    const sysConfigByBase = {}
    for (const base of eligibleBases) {
      if (result.sysConfigByBase?.[base]) sysConfigByBase[base] = result.sysConfigByBase[base]
      byBaseIds[base] = publicServers
        .filter((s) => getApiBaseKey(s._apiBase || primaryBase) === base)
        .map((s) => s.id)
    }

    const snapshot = {
      v: SERVERS_SNAPSHOT_VERSION,
      savedAt: Date.now(),
      bases: eligibleBases,
      isPublic: true,
      turnstileEnabled: false,
      servers: publicServers,
      stats: strippedAny ? null : (result.stats ?? null),
      regionStats: strippedAny ? {} : (result.regionStats ?? {}),
      sysConfig: result.sysConfig ?? {},
      sysConfigByBase,
      byBaseIds
    }
    const text = JSON.stringify(snapshot)
    if (text.length > SERVERS_SNAPSHOT_MAX_BYTES) return
    localStorage.setItem(SERVERS_SNAPSHOT_KEY, text)
  } catch {}
}

export function loadServersSnapshot() {
  try {
    // Never paint an anonymous public snapshot when a JWT is present locally.
    if (getJwtToken()) return null
    const raw = localStorage.getItem(SERVERS_SNAPSHOT_KEY)
    if (!raw) return null
    const snapshot = JSON.parse(raw)
    if (
      !snapshot ||
      snapshot.v !== SERVERS_SNAPSHOT_VERSION ||
      snapshot.isPublic !== true ||
      snapshot.turnstileEnabled !== false ||
      !Array.isArray(snapshot.servers)
    ) {
      clearServersSnapshot()
      return null
    }
    if (!snapshot.savedAt || Date.now() - snapshot.savedAt > SERVERS_SNAPSHOT_MAX_AGE_MS) {
      clearServersSnapshot()
      return null
    }
    if (!snapshotBasesMatch(snapshot.bases)) {
      clearServersSnapshot()
      return null
    }
    const cleanServers = snapshot.servers.map(sanitizePublicServer).filter(Boolean).map(enrichServerMeta)
    if (cleanServers.length === 0) {
      clearServersSnapshot()
      return null
    }
    return { ...snapshot, servers: cleanServers, fromSnapshot: true }
  } catch {
    return null
  }
}

function isPrimaryApiBase(apiBase) {
  return getApiBaseKey(apiBase) === getPrimaryApiBase()
}

function isCacheEntryValid(entry) {
  if (!entry) return false
  return (
    entry.authGeneration === getAuthGeneration() &&
    entry.hadJwt === Boolean(getJwtToken()) &&
    entry.baseRevocationGen === getBaseRevocationGen(entry.apiBase)
  )
}

function authOptions(cfg, apiBase, { preservePublicJwt = false } = {}) {
  if (!isPrimaryApiBase(apiBase)) return { redirectOn401: false, clearJwtOn401: false }

  const isPublic = cachedConfigData?.is_public ?? cfg?.is_public
  if (isPublic === undefined) return { redirectOn401: false, clearJwtOn401: false }
  const requiresLogin = isPublic !== true && isPublic !== 'true'
  return {
    redirectOn401: requiresLogin,
    clearJwtOn401: requiresLogin || !preservePublicJwt
  }
}

function turnstileOptions(cfg, apiBase) {
  const isPrimary = isPrimaryApiBase(apiBase)
  const siteConfig = getSiteConfig(apiBase) ?? (isPrimary ? cfg : null)
  return {
    turnstileEnabled: siteConfig ? isTurnstileEnabled(siteConfig) : false,
    turnstileSiteKey: siteConfig?.turnstile_site_key || '',
    discoverTurnstileOn403: !siteConfig && !isPrimary
  }
}

async function loadPrimaryConfig(primaryBase) {
  // Never attach historical X-Turnstile-Verified on the initial /api/config
  // probe so turning Turnstile off server-side never triggers HTTP 400.
  let res = await takeEarlyConfig(primaryBase)
  if (!res) {
    res = await apiFetch(primaryBase, '/api/config', {
      turnstileEnabled: false,
      sendTurnstileVerified: false,
      _retried403: true
    })
  }

  const cfg = unwrap(res)
  if (!isPlainObject(cfg)) {
    throw Object.assign(new Error('Invalid /api/config response'), { status: 200, code: 'INVALID_JSON' })
  }

  if ((cfg.is_public === false || cfg.is_public === 'false') && cfg.authorization !== true) {
    if (getJwtToken()) clearJwtToken()
    revokeBaseData(primaryBase, 'private-unauth')
    redirectToAdminLogin()
    throw Object.assign(new Error('Sign-in required'), { status: 401, redirecting: true })
  }

  // Immediately revoke any painted public snapshot if site is private,
  // Turnstile-gated, or authenticated.
  if (cfg.is_public !== true || isTurnstileEnabled(cfg) || cfg.authorization === true || Boolean(getJwtToken())) {
    clearServersSnapshot()
  }

  if (!isTurnstileEnabled(cfg)) {
    if (getTurnstileVerified(primaryBase)) setTurnstileVerified('', primaryBase)
    return cfg
  }

  // Turnstile is enabled: reuse cached verified credential directly on
  // subsequent business requests (403 handler refreshes once if expired);
  // only challenge now if no cached credential exists yet.
  if (cfg.verified !== true && !getTurnstileVerified(primaryBase)) {
    if (!cfg.turnstile_site_key) throw new Error('Missing Turnstile site key')
    siteConfigsByBase.set(primaryBase, { ...siteConfigsByBase.get(primaryBase), ...cfg })
    const verifiedConfig = await ensureTurnstileVerified(primaryBase, cfg.turnstile_site_key)
    return { ...cfg, ...verifiedConfig }
  }
  return cfg
}

/** Load and verify the site configuration once per page lifecycle. */
export function loadConfigOnce() {
  if (cachedConfigData) return Promise.resolve(cachedConfigData)
  if (cachedConfigPromise) return cachedConfigPromise

  const base = getPrimaryApiBase()
  const pending = loadPrimaryConfig(base).then((cfg) => {
    if (cachedConfigPromise === pending) {
      cachedConfigData = cfg
      siteConfigsByBase.set(base, cfg)
      notifySiteConfigUpdated(base, cfg)
    }
    return cfg
  }).catch((err) => {
    if (!err?.redirecting && cachedConfigPromise === pending) cachedConfigPromise = null
    throw err
  })
  cachedConfigPromise = pending
  return pending
}

export function getCachedConfig() {
  return cachedConfigData
}

export function getSiteConfig(apiBase) {
  if (isPrimaryApiBase(apiBase)) return cachedConfigData
  return siteConfigsByBase.get(getApiBaseKey(apiBase)) ?? null
}

export function getSiteConfigError(apiBase) {
  return siteConfigErrorsByBase.get(getApiBaseKey(apiBase)) ?? null
}

export function clearSiteConfigError(apiBase) {
  siteConfigErrorsByBase.delete(getApiBaseKey(apiBase))
}

export function loadSiteConfigOnce(apiBase, { retryFailed = false } = {}) {
  const base = getApiBaseKey(apiBase)
  if (isPrimaryApiBase(base)) return loadConfigOnce()
  if (!getApiBases().includes(base)) return Promise.resolve(null)
  const cached = siteConfigsByBase.get(base)
  if (cached && typeof cached === 'object') return Promise.resolve(cached)
  // Do NOT repeatedly re-probe a failed secondary /api/config (e.g. 503) until
  // explicitly cleared via clearSiteConfigError(base) or retryFailed: true.
  if (!retryFailed && siteConfigErrorsByBase.has(base)) return Promise.resolve(null)
  if (siteConfigPromisesByBase.has(base)) return siteConfigPromisesByBase.get(base)

  if (retryFailed) siteConfigErrorsByBase.delete(base)

  const pending = (async () => {
    try {
      let res = await takeEarlyConfig(base, { preserveFailure: true })
      if (!res) {
        res = await apiFetch(base, '/api/config', {
          redirectOn401: false,
          clearJwtOn401: false,
          turnstileEnabled: false,
          sendTurnstileVerified: false,
          _retried403: true
        })
      }
      const cfg = unwrap(res)
      if (!isPlainObject(cfg)) {
        const err = Object.assign(new Error('Invalid /api/config response'), { status: 200, code: 'INVALID_JSON' })
        siteConfigErrorsByBase.set(base, err)
        return null
      }
      siteConfigErrorsByBase.delete(base)
      if (!isTurnstileEnabled(cfg) && getTurnstileVerified(base)) {
        setTurnstileVerified('', base)
      }
      const merged = { ...siteConfigsByBase.get(base), ...cfg }
      siteConfigsByBase.set(base, merged)
      notifySiteConfigUpdated(base, merged)

      // Strip from public localStorage snapshot ONLY — never cancel in-flight
      // authenticated/Turnstile requests for this secondary!
      const snapshotEligible = merged.is_public === true && !isTurnstileEnabled(merged) && merged.authorization !== true
      if (!snapshotEligible) {
        stripBaseFromPublicSnapshot(base, isTurnstileEnabled(merged) ? 'secondary-turnstile' : 'secondary-restricted')
      }
      return merged
    } catch (err) {
      siteConfigErrorsByBase.set(base, err)
      if (err?.status === 401 || err?.status === 403) {
        revokeBaseData(base, `secondary-config-${err.status}`)
      } else if (snapshotContainsBase(base)) {
        stripBaseFromPublicSnapshot(base, 'secondary-config-error')
      }
      return null
    }
  })().finally(() => {
    if (siteConfigPromisesByBase.get(base) !== pending) return
    siteConfigPromisesByBase.delete(base)
  })
  siteConfigPromisesByBase.set(base, pending)
  return pending
}

export function clearServersMemoryCache() {
  serversCacheByBase.clear()
  serversInFlightByBase.clear()
}

export function resetConfigCache() {
  cachedConfigData = null
  cachedConfigPromise = null
  siteConfigsByBase.clear()
  siteConfigPromisesByBase.clear()
  siteConfigErrorsByBase.clear()
  baseRevocationGen.clear()
  serversCacheByBase.clear()
  serversInFlightByBase.clear()
  detailInFlight.clear()
  historyInFlight.clear()
  resetTurnstileMemory()
  resetWsTimeoutState()
}

function replayLatestReports(servers, updates) {
  if (!Array.isArray(updates) || !updates.length) return servers

  const indexById = new Map(servers.map((server, index) => [String(server.id), index]))
  for (const update of updates) {
    if (update?.serverId == null) continue
    const index = indexById.get(String(update.serverId))
    if (index !== undefined) {
      servers[index] = replayReportSamples(servers[index], [update])
    }
  }
  return servers
}

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function recomputeEntryStats(entry, now = Date.now()) {
  if (!entry || !entry.baseStats) return
  const total = toNum(entry.baseStats.total, entry.servers.length)
  let onlineDelta = 0
  if (entry.baseOnlineById) {
    for (const s of entry.servers) {
      const baseOnline = entry.baseOnlineById.get(String(s.id))
      if (baseOnline === undefined) continue
      const currOnline = isServerOnline(s, now)
      if (currOnline !== baseOnline) {
        onlineDelta += currOnline ? 1 : -1
      }
    }
  }
  const nextOnline = Math.max(0, Math.min(total, toNum(entry.baseStats.online, 0) + onlineDelta))
  const nextOffline = Math.max(0, total - nextOnline)
  const baseRx = toNum(entry.baseStats.globalNetRx, 0)
  const baseTx = toNum(entry.baseStats.globalNetTx, 0)
  const nextRx = baseRx > 0 ? Math.max(0, baseRx + (entry.rxDelta || 0)) : baseRx
  const nextTx = baseTx > 0 ? Math.max(0, baseTx + (entry.txDelta || 0)) : baseTx
  entry.stats = {
    ...entry.baseStats,
    online: nextOnline,
    offline: nextOffline,
    globalNetRx: nextRx,
    globalNetTx: nextTx
  }
}

function aggregateSiteEntries(bases, entriesByBase, errors = []) {
  const servers = []
  const byBaseIds = {}
  const sysConfigByBase = {}
  const regions = new Map()
  let stats = null
  let sysConfig = {}
  const primaryBase = getPrimaryApiBase()
  const now = Date.now()

  for (const apiBase of bases) {
    const entry = entriesByBase.get(apiBase)
    if (!entry) continue
    recomputeEntryStats(entry, now)
    sysConfigByBase[apiBase] = entry.sysConfig || {}
    byBaseIds[apiBase] = entry.ids.slice()
    for (const server of entry.servers) {
      servers.push(cloneServer(server))
    }
    if (entry.stats) {
      stats ??= {}
      for (const key of STAT_FIELDS) {
        stats[key] = (stats[key] ?? 0) + finiteNumber(entry.stats[key])
      }
    }
    for (const [code, count] of Object.entries(entry.regionStats || {})) {
      regions.set(code, (regions.get(code) ?? 0) + finiteNumber(count))
    }
    // Never let secondary site sysConfig (e.g. show_three_net_details or custom
    // line names) leak into primary top-level sysConfig.
    if (apiBase === primaryBase && entry.sysConfig) {
      sysConfig = { ...entry.sysConfig }
    }
  }

  servers.sort((a, b) => finiteNumber(a.sort_order) - finiteNumber(b.sort_order))
  return {
    servers,
    stats,
    regionStats: Object.fromEntries(regions),
    sysConfig,
    sysConfigByBase,
    byBaseIds,
    errors
  }
}

/** Return the merged in-memory server list if every configured base is cached for the current auth generation. */
export function getCachedServers(basesOverride = null) {
  const bases = basesOverride ? [...new Set(basesOverride)] : [...new Set(getApiBases())]
  if (bases.length === 0) return null
  for (const base of bases) {
    const entry = serversCacheByBase.get(base)
    if (!isCacheEntryValid(entry)) {
      if (entry) serversCacheByBase.delete(base)
      return null
    }
  }
  return {
    ...aggregateSiteEntries(bases, serversCacheByBase, []),
    fromMemoryCache: true
  }
}

/** Look up a single server from the same-session memory cache for 0ms detail prefill (O(1) per base). */
export function getCachedServerById(id, apiBase = null) {
  if (id === undefined || id === null || id === '') return null
  const targetId = String(id)
  if (apiBase) {
    const base = getApiBaseKey(resolveTrustedApiBase(apiBase))
    const entry = serversCacheByBase.get(base)
    if (!isCacheEntryValid(entry)) {
      if (entry) serversCacheByBase.delete(base)
      return null
    }
    const idx = entry.serverIndexById?.get(targetId)
    const hit = idx !== undefined ? entry.servers[idx] : entry.servers?.find((s) => String(s.id) === targetId)
    return hit ? cloneServer(hit) : null
  }
  for (const [base, entry] of serversCacheByBase.entries()) {
    if (!isCacheEntryValid(entry)) {
      serversCacheByBase.delete(base)
      continue
    }
    const idx = entry.serverIndexById?.get(targetId)
    const hit = idx !== undefined ? entry.servers[idx] : entry.servers?.find((s) => String(s.id) === targetId)
    if (hit) return cloneServer(hit)
  }
  return null
}

function applyServerUpdateToEntry(entry, base, updatedServer, now) {
  const targetId = String(updatedServer.id)
  const idx = entry.serverIndexById?.get(targetId)
  if (idx === undefined) return false
  const existing = entry.servers[idx]
  if (!existing) return false
  if (updatedServer.net_rx !== undefined && existing.net_rx !== undefined) {
    entry.rxDelta = (entry.rxDelta || 0) + (toNum(updatedServer.net_rx, 0) - toNum(existing.net_rx, 0))
  }
  if (updatedServer.net_tx !== undefined && existing.net_tx !== undefined) {
    entry.txDelta = (entry.txDelta || 0) + (toNum(updatedServer.net_tx, 0) - toNum(existing.net_tx, 0))
  }
  entry.servers[idx] = enrichServerMeta(cloneServer(existing, {
    ...updatedServer,
    _apiBase: base,
    _siteSysConfig: existing._siteSysConfig ?? updatedServer._siteSysConfig ?? entry.sysConfig
  }, updatedServer._probeFieldTs))
  entry.updatedAt = now
  return true
}

/** Sync a single live WS / detail server update back into the memory cache (O(1) lookup). */
export function syncCachedServer(apiBase, updatedServer) {
  if (!updatedServer || updatedServer.id == null) return
  const base = getApiBaseKey(apiBase || updatedServer._apiBase || getPrimaryApiBase())
  const entry = serversCacheByBase.get(base)
  if (!isCacheEntryValid(entry) || !Array.isArray(entry.servers)) return
  const now = Date.now()
  if (applyServerUpdateToEntry(entry, base, updatedServer, now)) {
    recomputeEntryStats(entry, now)
  }
}

/** Batch-sync multiple WS server updates in O(K + N_touched) instead of O(K * N). */
export function syncCachedServersBatch(updatedServers, now = Date.now()) {
  if (!Array.isArray(updatedServers) || updatedServers.length === 0) return
  const primary = getPrimaryApiBase()
  const touchedEntries = new Set()
  for (const item of updatedServers) {
    const srv = item?.server ?? item
    if (!srv || srv.id == null) continue
    const base = getApiBaseKey(item?.apiBase || srv._apiBase || primary)
    const entry = serversCacheByBase.get(base)
    if (!isCacheEntryValid(entry) || !Array.isArray(entry.servers)) continue
    if (applyServerUpdateToEntry(entry, base, srv, now)) {
      touchedEntries.add(entry)
    }
  }
  for (const entry of touchedEntries) {
    recomputeEntryStats(entry, now)
  }
}

/** Recompute cached online/offline stats for every valid base entry (e.g. on 20s clock tick). */
export function syncCachedOnlineStats(now = Date.now()) {
  for (const [base, entry] of serversCacheByBase.entries()) {
    if (!isCacheEntryValid(entry)) {
      serversCacheByBase.delete(base)
      continue
    }
    recomputeEntryStats(entry, now)
  }
}

export function syncCachedStats(apiBase, partialStats) {
  if (!partialStats || typeof partialStats !== 'object') return
  const bases = [...new Set(getApiBases())]
  if (bases.length !== 1) return
  const base = getApiBaseKey(apiBase || bases[0])
  const entry = serversCacheByBase.get(base)
  if (!isCacheEntryValid(entry) || !entry.stats) return
  entry.stats = { ...entry.stats, ...partialStats }
}

async function fetchSiteServers(base, primaryCfg, { force = false } = {}) {
  const startAuthGen = getAuthGeneration()
  const startHadJwt = Boolean(getJwtToken())
  const startBaseRev = getBaseRevocationGen(base)
  const isStale = () => (
    getAuthGeneration() !== startAuthGen ||
    Boolean(getJwtToken()) !== startHadJwt ||
    getBaseRevocationGen(base) !== startBaseRev
  )

  const cached = serversCacheByBase.get(base)
  if (!force && isCacheEntryValid(cached)) {
    return cached
  }
  if (cached && !isCacheEntryValid(cached)) {
    serversCacheByBase.delete(base)
  }
  if (serversInFlightByBase.has(base)) {
    const entry = await serversInFlightByBase.get(base)
    if (isStale()) throw createStaleAuthError('site-servers-shared-stale')
    return entry
  }

  const pending = (async () => {
    const isPrimary = isPrimaryApiBase(base)
    const siteCfg = isPrimary ? primaryCfg : await loadSiteConfigOnce(base)
    if (isStale()) throw createStaleAuthError('site-servers-stale-after-config')

    // Secondary /api/config failed (e.g. 503): do NOT send /api/servers blindly.
    if (!isPrimary && !siteCfg) {
      throw getSiteConfigError(base) || Object.assign(new Error('Failed to load site config'), { code: 'SITE_CONFIG_FAILED' })
    }

    // For a Turnstile-enabled secondary with no cached credential yet,
    // verify before sending /api/servers so we never emit a speculative 403.
    if (!isPrimary && siteCfg && isTurnstileEnabled(siteCfg) && siteCfg.verified !== true && !getTurnstileVerified(base)) {
      if (!siteCfg.turnstile_site_key) throw new Error('Missing Turnstile site key')
      await ensureTurnstileVerified(base, siteCfg.turnstile_site_key)
      if (isStale()) throw createStaleAuthError('site-servers-stale-after-turnstile')
    }

    const effectiveCfg = siteCfg || primaryCfg
    const rawRes = await apiFetch(base, '/api/servers', {
      ...turnstileOptions(effectiveCfg, base),
      ...authOptions(effectiveCfg, base),
      includeJwt: shouldSendJwt(base, siteCfg)
    })
    if (isStale()) throw createStaleAuthError('site-servers-stale-after-fetch')

    const payload = unwrap(rawRes)
    if (!isPlainObject(payload) || !Array.isArray(payload.servers)) {
      throw Object.assign(new Error('Invalid /api/servers response'), { status: 200, code: 'INVALID_JSON' })
    }

    const snapNow = Date.now()
    const siteServers = replayLatestReports(payload.servers.slice(), payload.latestReportUpdates)
    const siteSysConfig = isPlainObject(payload.sysConfig) ? { ...payload.sysConfig } : null
    const enriched = siteServers.map((server) => enrichServerMeta(cloneServer(server, {
      _apiBase: base,
      _siteSysConfig: siteSysConfig
    })))
    const serverIndexById = new Map(enriched.map((s, idx) => [String(s.id), idx]))
    const baseOnlineById = new Map(enriched.map((s) => [String(s.id), isServerOnline(s, snapNow)]))
    const baseStats = isPlainObject(payload.stats) ? { ...payload.stats } : null

    const entry = {
      apiBase: base,
      authGeneration: startAuthGen,
      hadJwt: startHadJwt,
      baseRevocationGen: startBaseRev,
      servers: enriched,
      serverIndexById,
      ids: payload.servers.map((server) => server.id),
      baseStats,
      baseOnlineById,
      rxDelta: 0,
      txDelta: 0,
      stats: baseStats ? { ...baseStats } : null,
      regionStats: isPlainObject(payload.regionStats) ? { ...payload.regionStats } : {},
      sysConfig: siteSysConfig,
      updatedAt: snapNow
    }
    if (isStale()) throw createStaleAuthError('site-servers-stale-before-commit')
    serversCacheByBase.set(base, entry)
    return entry
  })().finally(() => {
    if (serversInFlightByBase.get(base) === pending) {
      serversInFlightByBase.delete(base)
    }
  })

  serversInFlightByBase.set(base, pending)
  return pending
}

/**
 * GET /api/servers - Called once on Dashboard first mount (or on visibility recovery / retry).
 * Reuses same-session memory cache on route round-trips unless force=true or forceBases targets specific bases.
 * Supports progressive multi-site delivery via optional onSiteLoaded(partialAggregate, apiBase, entry).
 */
export async function fetchServers(cfg, { force = false, forceBases = null, onSiteLoaded = null } = {}) {
  const startAuthGen = getAuthGeneration()
  const startHadJwt = Boolean(getJwtToken())
  const isCallStale = () => (
    getAuthGeneration() !== startAuthGen ||
    Boolean(getJwtToken()) !== startHadJwt
  )

  const bases = [...new Set(getApiBases())]
  const forceSet = forceBases
    ? new Set(Array.from(forceBases, (b) => getApiBaseKey(b)).filter(Boolean))
    : null

  if (!force && !forceSet) {
    const cached = getCachedServers(bases)
    if (cached) return cached
  }

  const settledEntries = new Map()
  const errors = []
  let attemptedCount = 0
  let sawStaleAuth = false

  // Pre-seed settledEntries with valid cached entries for non-forced bases when
  // doing targeted per-base refresh so progressive callbacks keep existing sites visible.
  if (forceSet && !force) {
    for (const base of bases) {
      if (forceSet.has(base)) continue
      const cached = serversCacheByBase.get(base)
      if (isCacheEntryValid(cached)) {
        settledEntries.set(base, cached)
      }
    }
  }

  await Promise.all(bases.map(async (base) => {
    if (forceSet && !force && !forceSet.has(base)) {
      return
    }
    attemptedCount += 1
    try {
      const entry = await fetchSiteServers(base, cfg, { force: force || Boolean(forceSet?.has(base)) })
      if (isCallStale()) {
        sawStaleAuth = true
        return
      }
      settledEntries.set(base, entry)
      if (typeof onSiteLoaded === 'function' && bases.length > 1 && !isCallStale()) {
        onSiteLoaded(aggregateSiteEntries(bases, settledEntries, errors.slice()), base, entry)
      }
    } catch (error) {
      if (error?.staleAuth) {
        sawStaleAuth = true
        return
      }
      errors.push({ apiBase: base, error })
      if (error?.status === 401 || error?.status === 403) {
        revokeBaseData(base, `servers-${error.status}`)
      } else if (snapshotContainsBase(base)) {
        stripBaseFromPublicSnapshot(base, 'servers-error')
      }
    }
  }))

  // Discard stale responses completely when auth invalidated while in flight.
  if (isCallStale() || (sawStaleAuth && settledEntries.size === 0)) {
    throw createStaleAuthError('fetch-servers-stale')
  }

  // Re-read the freshest valid cache entries for non-forced bases so concurrent
  // targeted refreshes never overwrite another base's newer data.
  if (forceSet && !force) {
    for (const base of bases) {
      if (forceSet.has(base)) continue
      const freshest = serversCacheByBase.get(base)
      if (isCacheEntryValid(freshest)) {
        settledEntries.set(base, freshest)
      } else {
        settledEntries.delete(base)
      }
    }
  }

  if (attemptedCount > 0 && errors.length === attemptedCount && settledEntries.size === 0) {
    if (errors.some(({ error }) => error?.status === 401)) clearServersSnapshot()
    throw errors[0].error
  }

  const result = aggregateSiteEntries(bases, settledEntries, errors)
  if (errors.length === 0 && settledEntries.size === bases.length) {
    saveServersSnapshot(result, cfg)
  }
  return result
}

/**
 * GET /api/server?id=<id> - Single server detail metrics.
 */
export async function fetchServerDetail(id, cfg, apiBase) {
  const base = resolveTrustedApiBase(apiBase)
  const key = `${base}::${String(id)}`
  const startAuthGen = getAuthGeneration()
  const startHadJwt = Boolean(getJwtToken())
  const startBaseRev = getBaseRevocationGen(base)
  const isStale = () => (
    getAuthGeneration() !== startAuthGen ||
    Boolean(getJwtToken()) !== startHadJwt ||
    getBaseRevocationGen(base) !== startBaseRev
  )

  if (detailInFlight.has(key)) {
    const shared = await detailInFlight.get(key)
    if (isStale()) throw createStaleAuthError('detail-shared-stale')
    return shared
  }

  const pending = (async () => {
    const isPrimary = isPrimaryApiBase(base)
    const siteCfg = isPrimary ? cfg : (getSiteConfig(base) || await loadSiteConfigOnce(base))
    if (isStale()) throw createStaleAuthError('detail-stale-after-config')
    if (!isPrimary && siteCfg && isTurnstileEnabled(siteCfg) && siteCfg.verified !== true && !getTurnstileVerified(base)) {
      if (!siteCfg.turnstile_site_key) throw new Error('Missing Turnstile site key')
      await ensureTurnstileVerified(base, siteCfg.turnstile_site_key)
      if (isStale()) throw createStaleAuthError('detail-stale-after-turnstile')
    }
    const effectiveCfg = siteCfg || cfg
    const res = await apiFetch(base, `/api/server?id=${encodeURIComponent(id)}`, {
      ...turnstileOptions(effectiveCfg, base),
      ...authOptions(effectiveCfg, base),
      includeJwt: shouldSendJwt(base, siteCfg)
    })
    if (isStale()) throw createStaleAuthError('detail-stale-after-fetch')
    const payload = unwrap(res)
    const server = payload?.server || payload
    if (!isPlainObject(server)) {
      throw Object.assign(new Error('Invalid /api/server response'), { status: 200, code: 'INVALID_JSON' })
    }
    const updates = payload?.latestReportUpdates ?? server.latestReportUpdates ?? res?.latestReportUpdates
    const sysConfig = server.sysConfig ?? payload?.sysConfig ?? res?.sysConfig
    let detail = { ...server }
    if (Array.isArray(updates)) {
      detail = replayReportSamples(detail, updates, id)
    }
    if (sysConfig !== undefined) detail.sysConfig = sysConfig
    detail._apiBase = base
    syncCachedServer(base, detail)
    return detail
  })().finally(() => {
    if (detailInFlight.get(key) === pending) detailInFlight.delete(key)
  })

  detailInFlight.set(key, pending)
  return pending
}

/**
 * GET /api/history/all?id=<id>&hours=<hours>
 * hours restricted to 0.167 / 0.5 / 1 / 6 / 12 / 24 / 48 / 96 / 168.
 * Deduplicates concurrent in-flight requests per (base, id, hours).
 */
export async function fetchServerHistory(id, hours = 0.167, cfg, apiBase) {
  const safeHours = ALLOWED_HISTORY_HOURS.includes(Number(hours)) ? Number(hours) : 0.167
  const base = resolveTrustedApiBase(apiBase)
  const key = `${base}::${String(id)}::${safeHours}`
  if (historyInFlight.has(key)) return historyInFlight.get(key)

  const pending = (async () => {
    const isPrimary = isPrimaryApiBase(base)
    const siteCfg = isPrimary ? cfg : (getSiteConfig(base) || await loadSiteConfigOnce(base))
    if (!isPrimary && siteCfg && isTurnstileEnabled(siteCfg) && siteCfg.verified !== true && !getTurnstileVerified(base)) {
      if (!siteCfg.turnstile_site_key) throw new Error('Missing Turnstile site key')
      await ensureTurnstileVerified(base, siteCfg.turnstile_site_key)
    }
    const effectiveCfg = siteCfg || cfg
    const res = await apiFetch(
      base,
      `/api/history/all?id=${encodeURIComponent(id)}&hours=${safeHours}`,
      {
        ...turnstileOptions(effectiveCfg, base),
        ...authOptions(effectiveCfg, base, { preservePublicJwt: true }),
        includeJwt: shouldSendJwt(base, siteCfg)
      }
    )
    const payload = unwrap(res)
    let rows = null
    if (Array.isArray(payload)) rows = payload
    else if (Array.isArray(payload?.history)) rows = payload.history
    if (!rows) {
      throw Object.assign(new Error('Invalid /api/history/all response'), { status: 200, code: 'INVALID_JSON' })
    }
    return rows.map((row) => {
      let gpu = row.gpu_info
      if (typeof gpu === 'string') {
        try {
          gpu = JSON.parse(gpu)
        } catch {
          gpu = null
        }
      }
      return { ...row, gpu_info: Array.isArray(gpu) ? gpu : null }
    })
  })().finally(() => {
    if (historyInFlight.get(key) === pending) historyInFlight.delete(key)
  })

  historyInFlight.set(key, pending)
  return pending
}

/**
 * POST /api/theme_options - Persist theme-specific JSON object to backend.
 */
export async function saveThemeOptions(themeOptions, cfg) {
  const proto = themeOptions && typeof themeOptions === 'object' ? Object.getPrototypeOf(themeOptions) : undefined
  if (Array.isArray(themeOptions) || (proto !== Object.prototype && proto !== null)) {
    throw new Error('theme_options must be a non-array plain object')
  }
  const base = getPrimaryApiBase()
  const res = await apiFetch(base, '/api/theme_options', {
    method: 'POST',
    body: { theme_options: themeOptions },
    ...turnstileOptions(cfg, base),
    redirectOn401: false
  })
  if (cachedConfigData) {
    cachedConfigData.theme_options = unwrap(res)?.theme_options || themeOptions
  }
  return res
}
