import { reactive } from 'vue'
import { getPrimaryApiBase, isSecureCredentialUrl, isTrustedApiBase, normalizeApiBase } from './config.js'

const JWT_KEY = 'jwt_token'
const TURNSTILE_VERIFIED_KEY = 'cfsm_turnstile_verified'

export const authState = reactive({
  turnstileRequired: false,
  turnstileSiteKey: '',
  pendingTurnstileToken: '',
  lastError: ''
})

export const siteConfigsByBase = new Map()

const inFlightVerifications = new Map()
const verificationRevisions = new Map()
let verificationQueue = Promise.resolve()
let activeChallenge = null
let redirectingToAdmin = false

export function isTurnstileEnabled(config) {
  return config?.turnstile_enabled === true || config?.turnstile_enabled === 'true'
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
}

export function getTurnstileVerified(apiBase) {
  try {
    return localStorage.getItem(verifiedStorageKey(apiBase)) || ''
  } catch {
    return ''
  }
}

export function setTurnstileVerified(val, apiBase) {
  try {
    const key = verifiedStorageKey(apiBase)
    if (val) localStorage.setItem(key, val)
    else localStorage.removeItem(key)
  } catch {}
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
    let resolvedSiteKey = siteKey
    if (discover || !resolvedSiteKey) {
      const res = await apiFetch(base, '/api/config', { redirectOn401: false, clearJwtOn401: false })
      const config = res?.data ?? res
      if (discover && !isTurnstileEnabled(config)) return null
      if (config?.turnstile_enabled !== false && config?.turnstile_enabled !== 'false') {
        resolvedSiteKey = config?.turnstile_site_key
      }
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
  const jwt = sendCredentials ? getJwtToken() : ''
  if (!sendCredentials) headers.delete('Authorization')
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
    // Caller already knows this base refuses unverified requests (the
    // speculative boot request got a 403): verify first, then send once.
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
    if (jwt && on401Enabled(clearJwtOn401)) clearJwtToken()
    if (on401Enabled(redirectOn401)) redirectToAdminLogin()
  }

  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }

  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.data = data
    err.messageKey = data?.message || ''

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

  if (trustedBase && method === 'GET' && path === '/api/config') {
    const config = data?.data ?? data
    // loadConfigOnce stores the primary config after verification completes.
    if (base !== getPrimaryApiBase() && config && typeof config === 'object' && !Array.isArray(config)) {
      siteConfigsByBase.set(base, { ...siteConfigsByBase.get(base), ...config })
    }
  }
  return data
}
