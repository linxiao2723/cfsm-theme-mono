import { reactive } from 'vue'
import { getPrimaryApiBase, isCrossOrigin, isSecureCredentialUrl, isTrustedApiBase, normalizeApiBase } from './config.js'

const JWT_KEY = 'jwt_token'
const TURNSTILE_VERIFIED_KEY = 'cfsm_turnstile_verified'

export const authState = reactive({
  turnstileRequired: false,
  turnstileSiteKey: '',
  pendingTurnstileToken: '',
  lastError: ''
})

export const siteConfigsByBase = new Map()

const siteConfigListeners = new Set()
const authInvalidationListeners = new Set()
const baseAccessRevokedListeners = new Set()
const turnstileVerifiedMemory = new Map()
const turnstileMemoryOnlyKeys = new Set()
const inFlightVerifications = new Map()
const verificationRevisions = new Map()
let verificationQueue = Promise.resolve()
let activeChallenge = null
let redirectingToAdmin = false
let authGeneration = 0

export function getAuthGeneration() {
  return authGeneration
}

export function onAuthInvalidated(listener) {
  if (typeof listener !== 'function') return () => {}
  authInvalidationListeners.add(listener)
  return () => authInvalidationListeners.delete(listener)
}

export function bumpAuthGeneration(reason = '') {
  authGeneration += 1
  for (const listener of authInvalidationListeners) {
    try { listener({ generation: authGeneration, reason }) } catch {}
  }
  return authGeneration
}

export function onBaseAccessRevoked(listener) {
  if (typeof listener !== 'function') return () => {}
  baseAccessRevokedListeners.add(listener)
  return () => baseAccessRevokedListeners.delete(listener)
}

export function notifyBaseAccessRevoked(apiBase, reason = '') {
  const base = getApiBaseKey(apiBase)
  if (!base) return
  for (const listener of baseAccessRevokedListeners) {
    try { listener(base, reason) } catch {}
  }
}

export function onSiteConfigUpdated(listener) {
  if (typeof listener !== 'function') return () => {}
  siteConfigListeners.add(listener)
  return () => siteConfigListeners.delete(listener)
}

export function notifySiteConfigUpdated(apiBase, config) {
  const base = getApiBaseKey(apiBase)
  if (!base || !config || typeof config !== 'object' || Array.isArray(config)) return
  for (const listener of siteConfigListeners) {
    try {
      listener(base, config)
    } catch {}
  }
}

export function isTurnstileEnabled(config) {
  return config?.turnstile_enabled === true
}

export function getApiBaseKey(apiBase) {
  return normalizeApiBase(apiBase) || (typeof apiBase === 'string' ? apiBase.replace(/\/+$/, '') : '')
}

function verifiedStorageKey(apiBase) {
  const base = getApiBaseKey(apiBase || getPrimaryApiBase())
  if (!base) return TURNSTILE_VERIFIED_KEY
  const sameRootOrigin = globalThis.window?.location?.origin?.replace(/\/+$/, '') === base
  return sameRootOrigin
    ? TURNSTILE_VERIFIED_KEY
    : `${TURNSTILE_VERIFIED_KEY}::${base}`
}

export function shouldSendJwt(apiBase, siteConfig = null) {
  const base = getApiBaseKey(apiBase)
  if (!base || !isTrustedApiBase(base) || !isSecureCredentialUrl(base)) return false
  if (base === getPrimaryApiBase() || !isCrossOrigin(base)) return true
  const cfg = siteConfig || siteConfigsByBase.get(base)
  return cfg?.is_public === false || cfg?.is_public === 'false'
}

export function getJwtToken() {
  try {
    return localStorage.getItem(JWT_KEY) || ''
  } catch {
    return ''
  }
}

export function clearJwtToken() {
  try {
    localStorage.removeItem(JWT_KEY)
  } catch {}
  bumpAuthGeneration('jwt-cleared')
}

export function getTurnstileVerified(apiBase) {
  const key = verifiedStorageKey(apiBase)
  try {
    const stored = localStorage.getItem(key)
    if (stored) {
      turnstileVerifiedMemory.set(key, stored)
      turnstileMemoryOnlyKeys.delete(key)
      return stored
    }
    if (turnstileMemoryOnlyKeys.has(key)) {
      return turnstileVerifiedMemory.get(key) || ''
    }
    turnstileVerifiedMemory.delete(key)
    return ''
  } catch {
    return turnstileVerifiedMemory.get(key) || ''
  }
}

export function setTurnstileVerified(val, apiBase) {
  const key = verifiedStorageKey(apiBase)
  if (!val) {
    turnstileVerifiedMemory.delete(key)
    turnstileMemoryOnlyKeys.delete(key)
    try {
      localStorage.removeItem(key)
    } catch {}
    return
  }
  const str = String(val)
  turnstileVerifiedMemory.set(key, str)
  try {
    localStorage.setItem(key, str)
    if (localStorage.getItem(key) === str) {
      turnstileMemoryOnlyKeys.delete(key)
    } else {
      turnstileMemoryOnlyKeys.add(key)
    }
  } catch {
    turnstileMemoryOnlyKeys.add(key)
  }
}

export function resetTurnstileMemory() {
  turnstileVerifiedMemory.clear()
  turnstileMemoryOnlyKeys.clear()
}

export function resolveTurnstileToken(token) {
  if (!activeChallenge) return
  if (!token) {
    rejectTurnstileChallenge(new Error('Missing Turnstile token'))
    return
  }
  const { resolve } = activeChallenge
  activeChallenge = null
  authState.pendingTurnstileToken = token
  authState.turnstileRequired = false
  resolve(token)
}

export function rejectTurnstileChallenge(err) {
  const error = err instanceof Error ? err : new Error(err || 'Turnstile challenge failed')
  const challenge = activeChallenge
  activeChallenge = null
  authState.pendingTurnstileToken = ''
  authState.turnstileRequired = false
  authState.lastError = error.message
  challenge?.reject(error)
}

export function requestTurnstileChallenge(siteKey) {
  if (activeChallenge) return activeChallenge.promise
  if (!siteKey) return Promise.reject(new Error('Missing Turnstile site key'))

  const challenge = {}
  challenge.promise = new Promise((resolve, reject) => {
    Object.assign(challenge, { resolve, reject })
  })
  activeChallenge = challenge
  authState.turnstileSiteKey = siteKey
  authState.pendingTurnstileToken = ''
  authState.lastError = ''
  authState.turnstileRequired = true
  return challenge.promise
}

export async function exchangeTurnstileToken(apiBase, token) {
  try {
    if (!token) throw new Error('Missing Turnstile token')
    const base = getApiBaseKey(apiBase)
    const res = await apiFetch(base, '/api/config', {
      turnstileToken: token,
      redirectOn401: false,
      clearJwtOn401: base === getPrimaryApiBase()
    })
    const config = res?.data ?? res
    if (!config?.turnstile_verified && config?.verified !== true) {
      throw new Error('Turnstile verification was not accepted')
    }
    setTurnstileVerified(config.turnstile_verified, base)
    verificationRevisions.set(base, (verificationRevisions.get(base) ?? 0) + 1)
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      const merged = { ...siteConfigsByBase.get(base), ...config }
      siteConfigsByBase.set(base, merged)
      notifySiteConfigUpdated(base, merged)
    }
    return config
  } finally {
    authState.pendingTurnstileToken = ''
  }
}

export function ensureTurnstileVerified(apiBase, siteKey, { discover = false } = {}) {
  const base = getApiBaseKey(apiBase || getPrimaryApiBase())
  if (inFlightVerifications.has(base)) return inFlightVerifications.get(base)

  // Each Worker needs its own one-time token, even when the site keys match.
  const verification = verificationQueue.then(async () => {
    const cachedCfg = siteConfigsByBase.get(base)
    let resolvedSiteKey = siteKey || (isTurnstileEnabled(cachedCfg) ? cachedCfg?.turnstile_site_key : '')
    if (!resolvedSiteKey && (discover || !cachedCfg)) {
      const res = await apiFetch(base, '/api/config', {
        redirectOn401: false,
        clearJwtOn401: false,
        sendTurnstileVerified: false
      })
      const config = res?.data ?? res
      if (discover && !isTurnstileEnabled(config)) return null
      if (isTurnstileEnabled(config)) {
        resolvedSiteKey = config?.turnstile_site_key
      }
    } else if (discover && cachedCfg && !isTurnstileEnabled(cachedCfg)) {
      return null
    }
    const token = await requestTurnstileChallenge(resolvedSiteKey)
    return exchangeTurnstileToken(base, token)
  }).finally(() => inFlightVerifications.delete(base))

  inFlightVerifications.set(base, verification)
  verificationQueue = verification.catch((err) => {
    authState.lastError = err.message
  })
  return verification
}

export function redirectToAdminLogin() {
  if (redirectingToAdmin || window.location.pathname === '/admin') return
  redirectingToAdmin = true
  window.location.href = '/admin#/admin'
}

export function resetAuthRedirectGuard() {
  redirectingToAdmin = false
}

function on401Enabled(option) {
  return typeof option === 'function' ? option() : option
}

export async function apiFetch(apiBase, path, options = {}) {
  const {
    method = 'GET',
    body = null,
    headers: requestHeaders,
    includeJwt = undefined,
    turnstileEnabled = false,
    discoverTurnstileOn403 = false,
    challengeFirst = false,
    turnstileSiteKey = '',
    turnstileToken = '',
    sendTurnstileVerified = true,
    redirectOn401 = true,
    clearJwtOn401 = true,
    _retried403 = false
  } = options

  const base = normalizeApiBase(apiBase)
  if (!base || typeof path !== 'string' || !path.startsWith('/')) throw new TypeError('Invalid API base or path')

  const headers = new Headers(requestHeaders ?? {})
  const trustedBase = isTrustedApiBase(base)
  const sendCredentials = trustedBase && isSecureCredentialUrl(base)
  const allowJwt = sendCredentials && (includeJwt === undefined ? shouldSendJwt(base) : Boolean(includeJwt))
  const jwt = allowJwt ? getJwtToken() : ''
  headers.delete('Authorization')
  if (jwt) {
    headers.set('Authorization', `Bearer ${jwt}`)
  }

  headers.delete('X-Turnstile-Token')
  headers.delete('X-Turnstile-Verified')
  const verificationBase = sendCredentials && (turnstileEnabled || discoverTurnstileOn403) && !_retried403 && !turnstileToken
    ? base
    : null
  const sentRevision = verificationRevisions.get(verificationBase)
  let sentVerified = sendCredentials && !turnstileToken && turnstileEnabled && sendTurnstileVerified
    ? getTurnstileVerified(base)
    : ''
  if (challengeFirst && verificationBase !== null && !turnstileToken && !sentVerified) {
    const config = await ensureTurnstileVerified(base, turnstileSiteKey, { discover: !turnstileEnabled })
    if (config && sendTurnstileVerified) sentVerified = getTurnstileVerified(base)
  }
  if (sendCredentials && turnstileToken) {
    headers.set('X-Turnstile-Token', turnstileToken)
  } else if (sentVerified) {
    headers.set('X-Turnstile-Verified', sentVerified)
  }

  if (body !== null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  const url = `${base}${path}`
  const res = await fetch(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
    credentials: sendCredentials ? 'include' : 'omit'
  })

  if (res.status === 401) {
    const isPrimary = base === getPrimaryApiBase()
    if (jwt && on401Enabled(clearJwtOn401)) {
      clearJwtToken()
    } else if (isPrimary && on401Enabled(redirectOn401)) {
      bumpAuthGeneration('primary-401')
    }
    if (!isPrimary) {
      // Secondary 401: revoke that secondary's cached/painted data without harming primary login.
      notifyBaseAccessRevoked(base, 'secondary-401')
    } else if (on401Enabled(redirectOn401)) {
      notifyBaseAccessRevoked(base, 'primary-401')
      redirectToAdminLogin()
    }
  }

  const text = await res.text()
  let data = null
  let parseError = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch (e) {
      parseError = e
      data = text
    }
  }

  if (!res.ok) {
    const msg = (data && typeof data === 'object' && (data.error || data.message)) || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.data = data
    err.messageKey = (data && typeof data === 'object' && data.message) || ''

    if (err.status === 403 && _retried403 && sendCredentials && !turnstileToken) {
      // Verification retry still failed with 403: drop the rejected credential,
      // stop retrying automatically, and surface a clear error.
      if (sentVerified && getTurnstileVerified(base) === sentVerified) {
        setTurnstileVerified('', base)
      }
      throw err
    }

    if (err.status === 403 && verificationBase !== null) {
      const cachedVerified = getTurnstileVerified(base)
      // A late 403 might have been sent before another request refreshed the credential.
      const refreshed = verificationRevisions.get(verificationBase) !== sentRevision
      const inFlight = inFlightVerifications.get(verificationBase)
      const needsVerification = !refreshed &&
        (!turnstileEnabled || !sendTurnstileVerified || !cachedVerified || cachedVerified === sentVerified)
      if (inFlight || needsVerification) {
        if (!inFlight && cachedVerified) setTurnstileVerified('', base)
        let config
        try {
          config = await (inFlight || ensureTurnstileVerified(base, turnstileSiteKey, { discover: !turnstileEnabled }))
        } catch (cause) {
          if (cause?.status) throw cause
          err.cause = cause
          throw err
        }
        if (!config) throw err
      }
      return apiFetch(base, path, { ...options, turnstileEnabled: true, _retried403: true })
    }
    throw err
  }

  if (parseError || data === null || typeof data !== 'object') {
    const err = new Error('Invalid JSON response from API')
    err.status = res.status
    err.code = 'INVALID_JSON'
    err.data = data
    throw err
  }

  if (trustedBase && method === 'GET' && path === '/api/config') {
    const config = data?.data ?? data
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      if (sendCredentials && Object.prototype.hasOwnProperty.call(config, 'turnstile_enabled') && !isTurnstileEnabled(config) && getTurnstileVerified(base)) {
        setTurnstileVerified('', base)
      }
      if (base !== getPrimaryApiBase()) {
        const merged = { ...siteConfigsByBase.get(base), ...config }
        siteConfigsByBase.set(base, merged)
        notifySiteConfigUpdated(base, merged)
      }
    }
  }
  return data
}

const wsTimedOutBases = new Set()
const wsHiddenWhileTimedOutBases = new Set()

export function isWsTimedOut(apiBase) {
  const key = getApiBaseKey(apiBase)
  return Boolean(key) && wsTimedOutBases.has(key)
}

export function markWsTimedOut(apiBase) {
  const key = getApiBaseKey(apiBase)
  if (key) wsTimedOutBases.add(key)
}

export function clearWsTimedOut(apiBase) {
  const key = getApiBaseKey(apiBase)
  if (!key) return
  wsTimedOutBases.delete(key)
  wsHiddenWhileTimedOutBases.delete(key)
}

export function markWsHiddenWhileTimedOut(apiBase) {
  const key = getApiBaseKey(apiBase)
  if (key && wsTimedOutBases.has(key)) {
    wsHiddenWhileTimedOutBases.add(key)
  }
}

export function wasWsHiddenWhileTimedOut(apiBase) {
  const key = getApiBaseKey(apiBase)
  return Boolean(key) && wsHiddenWhileTimedOutBases.has(key)
}

export function resetWsTimeoutState() {
  wsTimedOutBases.clear()
  wsHiddenWhileTimedOutBases.clear()
}
