function readMeta(name) {
  const el = document.querySelector(`meta[name="${name}"]`)
  return el?.getAttribute('content')?.trim() || ''
}

function isConfigured(value) {
  return Boolean(value) && !value.startsWith('__CFSM_')
}

export function normalizeApiBase(value) {
  if (typeof value !== 'string') return ''
  const base = value.trim()
  if (!/^https?:\/\//i.test(base)) return ''
  try {
    const url = new URL(base)
    if (url.username || url.password || url.search || url.hash) return ''
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return ''
  }
}

export function getApiOrigin(value) {
  const base = normalizeApiBase(value)
  return base ? new URL(base).origin : ''
}

export function getApiBases() {
  for (const name of ['apiBase', 'api-base']) {
    const bases = readMeta(name)
      .split(',')
      .map(normalizeApiBase)
      .filter(Boolean)
    if (bases.length) return bases
  }
  return [window.location.origin.replace(/\/+$/, '')]
}

export function getPrimaryApiBase() {
  return getApiBases()[0]
}

function findTrustedApiBase(candidate, bases) {
  const base = normalizeApiBase(candidate)
  if (!base) return ''
  if (bases.includes(base)) return base
  const { origin } = new URL(base)
  return bases.find((configured) => getApiOrigin(configured) === origin) || ''
}

export function isTrustedApiBase(candidate) {
  return Boolean(findTrustedApiBase(candidate, getApiBases()))
}

export function resolveTrustedApiBase(candidate) {
  const bases = getApiBases()
  return findTrustedApiBase(candidate, bases) || bases[0]
}

export function isSecureCredentialUrl(urlOrBase) {
  if (!(urlOrBase instanceof URL) && (typeof urlOrBase !== 'string' || !urlOrBase.trim())) return false
  try {
    const origin = globalThis.window?.location?.origin
    const url = new URL(urlOrBase, origin)
    if (url.protocol === 'https:' || url.protocol === 'wss:') return true
    if (url.protocol !== 'http:' && url.protocol !== 'ws:') return false
    return `http://${url.host}` === origin ||
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

export function isCrossOrigin(apiBase) {
  try {
    const origin = window.location.origin
    return new URL(apiBase, origin).origin !== origin
  } catch {
    return false
  }
}

export function getMetaTitle() {
  const title = readMeta('site-title')
  return isConfigured(title) ? title : ''
}

export function getMetaBackground() {
  const background = readMeta('background-image')
  return isConfigured(background) ? background : ''
}
