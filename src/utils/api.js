import {
  apiFetch,
  ensureTurnstileVerified,
  getApiBaseKey,
  getJwtToken,
  getTurnstileVerified,
  isTurnstileEnabled,
  redirectToAdminLogin,
  setTurnstileVerified,
  siteConfigsByBase
} from './http.js'
import { getApiBases, getPrimaryApiBase, resolveTrustedApiBase } from './config.js'
import { extractSampleMetrics, mergeServerMetrics } from './metrics.js'

export const ALLOWED_HISTORY_HOURS = [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168]
const STAT_FIELDS = ['total', 'online', 'offline', 'globalSpeedIn', 'globalSpeedOut', 'globalNetRx', 'globalNetTx']

let cachedConfigPromise = null
let cachedConfigData = null
const siteConfigPromisesByBase = new Map()

function unwrap(res) {
  return res?.data && typeof res.data === 'object' ? res.data : res
}

// --- Early boot requests -------------------------------------------------
// index.html starts /api/config and /api/servers fetches while the JS bundle
// is still downloading, storing the promises on window.__cfsmEarlyBoot.
// Consume a result only when it succeeded (HTTP 200 with a JSON object);
// every other outcome falls back to the normal apiFetch flow so 401/403
// handling, JWT clearing and Turnstile verification stay unchanged.
const EARLY_MAX_AGE_MS = 60_000
const earlyStatuses = new Map()

export function peekEarlyStatus(apiBase, path) {
  return earlyStatuses.get(`${getApiBaseKey(apiBase)}${path}`) ?? null
}

export async function takeEarlyResult(apiBase, path, waitMs = Infinity, { peek = false } = {}) {
  const early = globalThis.window?.__cfsmEarlyBoot
  if (!early || typeof early !== 'object') return null
  if (!early.startedAt || Date.now() - early.startedAt > EARLY_MAX_AGE_MS) return null
  const base = getApiBaseKey(apiBase)
  const key = `${base}${path}`
  const entry = early.requests?.[key]
  if (!entry) return null
  // Each early response is consumed at most once.
  delete early.requests[key]
  try {
    let result
    if (Number.isFinite(waitMs)) {
      // Bounded wait: a slow secondary config must not hold up the server
      // list. On timeout, cancel the boot request so it does not duplicate
      // the fallback fetch below.
      const timedOut = Symbol('early-timeout')
      result = await Promise.race([
        entry,
        new Promise((resolve) => setTimeout(() => resolve(timedOut), waitMs))
      ])
      if (result === timedOut) {
        if (peek) {
          // Leave the boot request untouched for a later consumer.
          early.requests[key] = entry
          return null
        }
        early.cancelled = early.cancelled || {}
        early.cancelled[key] = true
        try { early.controllers?.[key]?.abort() } catch {}
        return null
      }
    } else {
      result = await entry
    }
    if (result && typeof result.status === 'number') earlyStatuses.set(key, result.status)
    if (!result || result.status !== 200) return null
    if (!result.data || typeof result.data !== 'object') return null
    return result.data
  } catch {
    return null
  }
}

async function consumeEarlySiteConfig(apiBase, waitMs = Infinity) {
  const base = getApiBaseKey(apiBase)
  const earlyData = await takeEarlyResult(base, '/api/config', waitMs, { peek: Number.isFinite(waitMs) })
  if (!earlyData) return null
  const config = unwrap(earlyData)
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    siteConfigsByBase.set(base, { ...siteConfigsByBase.get(base), ...config })
    return siteConfigsByBase.get(base) ?? null
  }
  return null
}

// --- Servers snapshot (stale-while-revalidate first paint) ---------------
const SERVERS_SNAPSHOT_KEY = 'cfsm_mono_servers_snapshot_v1'
const SERVERS_SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000
const SERVERS_SNAPSHOT_MAX_BYTES = 900_000

function snapshotBasesMatch(bases) {
  if (!Array.isArray(bases)) return false
  const current = [...new Set(getApiBases().map((base) => getApiBaseKey(base)))]
  const saved = [...new Set(bases.map((base) => getApiBaseKey(base)))]
  return current.length === saved.length && current.every((base) => saved.includes(base))
}

export function saveServersSnapshot(result, cfg) {
  try {
    if (!result || !Array.isArray(result.servers)) return
    const snapshot = {
      v: 1,
      savedAt: Date.now(),
      bases: [...new Set(getApiBases())],
      isPublic: cfg?.is_public === true || cfg?.is_public === 'true',
      servers: result.servers,
      stats: result.stats ?? null,
      regionStats: result.regionStats ?? {},
      sysConfig: result.sysConfig ?? {},
      sysConfigByBase: result.sysConfigByBase ?? {},
      byBaseIds: result.byBaseIds ?? {}
    }
    const text = JSON.stringify(snapshot)
    if (text.length > SERVERS_SNAPSHOT_MAX_BYTES) return
    localStorage.setItem(SERVERS_SNAPSHOT_KEY, text)
  } catch {}
}

export function loadServersSnapshot() {
  try {
    const raw = localStorage.getItem(SERVERS_SNAPSHOT_KEY)
    if (!raw) return null
    const snapshot = JSON.parse(raw)
    if (!snapshot || snapshot.v !== 1 || !Array.isArray(snapshot.servers)) return null
    if (!snapshot.savedAt || Date.now() - snapshot.savedAt > SERVERS_SNAPSHOT_MAX_AGE_MS) return null
    if (!snapshotBasesMatch(snapshot.bases)) return null
    // Private-site snapshots are only painted while a login token is still
    // present locally; the fresh fetch right after revalidates access.
    if (!snapshot.isPublic && !getJwtToken()) {
      clearServersSnapshot()
      return null
    }
    return snapshot
  } catch {
    return null
  }
}

export function clearServersSnapshot() {
  try {
    localStorage.removeItem(SERVERS_SNAPSHOT_KEY)
  } catch {}
}

function isPrimaryApiBase(apiBase) {
  return getApiBaseKey(apiBase) === getPrimaryApiBase()
}

function authOptions(cfg, apiBase, { preservePublicJwt = false } = {}) {
  if (!isPrimaryApiBase(apiBase)) return { redirectOn401: false, clearJwtOn401: false }

  const isPublic = cachedConfigData?.is_public ?? cfg?.is_public
  // Speculative first load: config is not known yet, so do not redirect or
  // clear credentials on 401 here; the post-config retry owns that handling.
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
    turnstileEnabled: siteConfig ? isTurnstileEnabled(siteConfig) : !isPrimary && Boolean(getTurnstileVerified(apiBase)),
    turnstileSiteKey: siteConfig?.turnstile_site_key || '',
    discoverTurnstileOn403: !isPrimary
  }
}

async function loadPrimaryConfig(primaryBase) {
  const hadVerified = Boolean(getTurnstileVerified(primaryBase))
  let res = await takeEarlyResult(primaryBase, '/api/config')
  if (!res) {
    try {
      res = await apiFetch(primaryBase, '/api/config', {
        turnstileEnabled: hadVerified,
        _retried403: true
      })
    } catch (err) {
      if (!hadVerified || err.status !== 403) throw err
      setTurnstileVerified('', primaryBase)
      res = await apiFetch(primaryBase, '/api/config', { sendTurnstileVerified: false })
    }
  }

  const cfg = unwrap(res) || {}
  if ((cfg.is_public === false || cfg.is_public === 'false') && cfg.authorization !== true) {
    clearServersSnapshot()
    redirectToAdminLogin()
    throw Object.assign(new Error('Sign-in required'), { status: 401, redirecting: true })
  }

  if (!isTurnstileEnabled(cfg)) {
    if (hadVerified) setTurnstileVerified('', primaryBase)
  } else if (cfg.verified !== true) {
    if (!cfg.turnstile_site_key) throw new Error('Missing Turnstile site key')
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
    }
    return cfg
  }).catch((err) => {
    // A redirecting failure means the page is leaving for /admin; keep the
    // settled rejection cached so late callers (e.g. a route mounting after
    // the fast boot config resolves) do not fire a second config request.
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

export function loadSiteConfigOnce(apiBase) {
  const base = getApiBaseKey(apiBase)
  if (isPrimaryApiBase(base)) return Promise.resolve(cachedConfigData)
  if (!getApiBases().includes(base)) return Promise.resolve(null)
  if (siteConfigsByBase.has(base)) return Promise.resolve(siteConfigsByBase.get(base))
  if (siteConfigPromisesByBase.has(base)) return siteConfigPromisesByBase.get(base)

  const pending = consumeEarlySiteConfig(base).then((earlyConfig) => {
    if (earlyConfig) return earlyConfig
    return apiFetch(base, '/api/config', {
      redirectOn401: false,
      clearJwtOn401: false,
      turnstileEnabled: false,
      sendTurnstileVerified: false,
      _retried403: true
    }).then(() => siteConfigsByBase.get(base) ?? null, () => null)
  }).finally(() => {
    if (siteConfigPromisesByBase.get(base) !== pending) return
    // apiFetch caches valid configs; remember a failed lookup as well.
    if (!siteConfigsByBase.has(base)) siteConfigsByBase.set(base, null)
    siteConfigPromisesByBase.delete(base)
  })
  siteConfigPromisesByBase.set(base, pending)
  return pending
}

export function resetConfigCache() {
  cachedConfigData = null
  cachedConfigPromise = null
  siteConfigsByBase.clear()
  siteConfigPromisesByBase.clear()
}

function mergeReportSamples(server, update) {
  if (!Array.isArray(update.samples)) return server
  let next = server
  for (const sample of update.samples) {
    const metrics = extractSampleMetrics(sample)
    if (metrics) {
      const ts = sample.ts ?? sample.timestamp ?? metrics.timestamp ?? update.reportTs
      next = mergeServerMetrics(next, metrics, ts)
    }
  }
  return next
}

function replayLatestReports(servers, updates) {
  if (!Array.isArray(updates) || !updates.length) return servers

  const indexById = new Map(servers.map((server, index) => [String(server.id), index]))
  for (const update of updates) {
    if (update?.serverId == null) continue
    const index = indexById.get(String(update.serverId))
    if (index !== undefined) servers[index] = mergeReportSamples(servers[index], update)
  }
  return servers
}

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

/**
 * GET /api/servers - Called once on Dashboard mount (or once on visibility recovery).
 * Supports single or multi-apiBase setups.
 */
function earlyServersWaitMs() {
  const startedAt = Number(globalThis.window?.__cfsmEarlyBoot?.startedAt) || 0
  if (!startedAt) return 800
  return Math.min(3000, Math.max(800, startedAt + 3000 - Date.now()))
}

export async function fetchServers(cfg) {
  const bases = [...new Set(getApiBases())]
  const results = await Promise.allSettled(bases.map(async (base) => {
    // Bounded wait for the boot request, which starts in parallel with
    // the config request: wait until 3s after boot (at least 800ms) so a
    // slow-but-progressing boot response is not thrown away, while a hung
    // one still falls back to a fresh fetch.
    const earlyData = await takeEarlyResult(base, '/api/servers', earlyServersWaitMs())
    if (earlyData) return earlyData
    // If the boot config for a secondary base already landed, consume it so
    // Turnstile options (enabled + site key) are known without a discovery
    // round-trip. Never probe the network for it here.
    if (!isPrimaryApiBase(base)) await consumeEarlySiteConfig(base, 0)
    return apiFetch(base, '/api/servers', {
      ...turnstileOptions(cfg, base),
      ...authOptions(cfg, base),
      // The speculative boot request already proved this base answers 403
      // without verification; challenge first instead of probing again.
      challengeFirst: peekEarlyStatus(base, '/api/servers') === 403
    })
  }))

  const servers = []
  const errors = []
  const byBaseIds = {}
  const sysConfigByBase = {}
  const regions = new Map()
  let stats = null
  let sysConfig = {}

  for (const [index, result] of results.entries()) {
    const apiBase = bases[index]
    if (result.status === 'rejected') {
      errors.push({ apiBase, error: result.reason })
      continue
    }
    const payload = unwrap(result.value) || {}
    const items = Array.isArray(payload.servers) ? payload.servers : []
    const siteServers = replayLatestReports(items.slice(), payload.latestReportUpdates)
    const siteSysConfig = payload.sysConfig || null
    sysConfigByBase[apiBase] = siteSysConfig || {}
    byBaseIds[apiBase] = items.map((server) => server.id)
    for (const server of siteServers) servers.push({ ...server, _apiBase: apiBase, _siteSysConfig: siteSysConfig })

    if (payload.stats) {
      stats ??= {}
      for (const key of STAT_FIELDS) {
        stats[key] = (stats[key] ?? 0) + finiteNumber(payload.stats[key])
      }
    }
    for (const [code, count] of Object.entries(payload.regionStats || {})) {
      regions.set(code, (regions.get(code) ?? 0) + finiteNumber(count))
    }
    // The first configured Worker that supplies a setting takes precedence.
    sysConfig = { ...siteSysConfig, ...sysConfig }
  }

  if (errors.length === results.length) {
    if (errors.some(({ error }) => error?.status === 401)) clearServersSnapshot()
    throw errors[0].error
  }
  servers.sort((a, b) => finiteNumber(a.sort_order) - finiteNumber(b.sort_order))
  const result = { servers, stats, regionStats: Object.fromEntries(regions), sysConfig, sysConfigByBase, byBaseIds, errors }
  // Only cache complete loads: a partial multi-site result would paint a
  // misleading node set on the next open.
  if (errors.length === 0) saveServersSnapshot(result, cfg)
  return result
}

/**
 * GET /api/server?id=<id> - Single server detail metrics.
 */
export async function fetchServerDetail(id, cfg, apiBase) {
  const base = resolveTrustedApiBase(apiBase)
  const res = await apiFetch(base, `/api/server?id=${encodeURIComponent(id)}`, {
    ...turnstileOptions(cfg, base),
    ...authOptions(cfg, base)
  })
  const payload = unwrap(res)
  const server = payload?.server || payload
  if (!server) return null
  const updates = payload?.latestReportUpdates ?? server.latestReportUpdates ?? res?.latestReportUpdates
  const sysConfig = server.sysConfig ?? payload?.sysConfig ?? res?.sysConfig
  let detail = { ...server }
  if (Array.isArray(updates)) {
    for (const update of updates) {
      if (update?.serverId != null && String(update.serverId) === String(id)) {
        detail = mergeReportSamples(detail, update)
      }
    }
  }
  if (sysConfig !== undefined) detail.sysConfig = sysConfig
  detail._apiBase = base
  return detail
}

/**
 * GET /api/history/all?id=<id>&hours=<hours>
 * hours restricted to 0.167 / 0.5 / 1 / 6 / 12 / 24 / 48 / 96 / 168.
 */
export async function fetchServerHistory(id, hours = 0.167, cfg, apiBase) {
  const safeHours = ALLOWED_HISTORY_HOURS.includes(Number(hours)) ? Number(hours) : 0.167
  const base = resolveTrustedApiBase(apiBase)
  const res = await apiFetch(
    base,
    `/api/history/all?id=${encodeURIComponent(id)}&hours=${safeHours}`,
    {
      ...turnstileOptions(cfg, base),
      ...authOptions(cfg, base, { preservePublicJwt: true })
    }
  )
  const payload = unwrap(res)
  const rows = Array.isArray(payload) ? payload : (Array.isArray(payload?.history) ? payload.history : [])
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
