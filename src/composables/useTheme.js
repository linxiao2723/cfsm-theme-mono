import { computed, reactive, ref, watch } from 'vue'
import { glassMode } from '../utils/glass.js'
import { getMetaBackground, getMetaTitle, getPrimaryApiBase, normalizeApiBase } from '../utils/config.js'
import { saveThemeOptions } from '../utils/api.js'
import { onSiteConfigUpdated } from '../utils/http.js'

const LOCAL_THEME_KEY = 'cfsm_mono_appearance'
const LOCAL_LANG_KEY = 'cfsm_mono_lang'
const LOCAL_OPTS_KEY = 'cfsm_mono_theme_options'

const BOOL_RUNTIME_KEYS = ['show_price', 'show_expire', 'show_tf']
const NAME_RUNTIME_KEYS = [
  'custom_ct_name',
  'custom_cu_name',
  'custom_cm_name',
  'custom_bd_name',
  'node_1_name',
  'node_2_name',
  'node_3_name',
  'node_4_name'
]

const DEFAULT_LINE_NAMES = {
  custom_ct_name: '电信',
  custom_cu_name: '联通',
  custom_cm_name: '移动',
  custom_bd_name: 'BGP',
  node_1_name: 'Node 1',
  node_2_name: 'Node 2',
  node_3_name: 'Node 3',
  node_4_name: 'Node 4'
}

const DEFAULT_THEME_OPTIONS = {
  viewMode: 'grid',       // 'grid' | 'table'
  gridColumns: 4,         // 4 | 3
  showSummary: true,
  showThreeNetOnCard: true,
  showPriceAndExpiry: true,
  cardDensity: 'comfortable', // 'comfortable' | 'compact'
  blurOfflineCards: true,
  chartShowStats: true,
  chartAreaFill: true,
  liquidGlass: true,
  glassMode: 'enhanced'
}

export const sysConfig = reactive({
  loaded: false,
  version: '',
  site_title: (typeof document !== 'undefined' ? (document.title || '').trim() : ''),
  is_public: true,
  authorization: false,
  turnstile_enabled: false,
  turnstile_site_key: '',
  preferred_theme: 'auto',
  default_language: 'auto',
  show_three_net_details: false,
  show_price: true,
  show_expire: true,
  show_tf: true,
  custom_bg: '',
  ...DEFAULT_LINE_NAMES,
  last_workers_version: null,
  last_agent_version: null,
  latency_window: { points: 20, hours: 2 },
  long_history_points: null,
  frontend_ws_timeout_minutes: 0,
  theme_options: {}
})

export const siteSysConfigs = reactive({})
export const themeOptions = reactive({ ...DEFAULT_THEME_OPTIONS })
export const glassPreview = ref(null)
export const activeGlass = computed(() => glassPreview.value ?? themeOptions.glassMode)
export const isDark = ref(false)
export const lang = ref('zh')
export const wsLiveState = reactive({
  status: 'idle',
  updatedAt: 0
})

export function setWsLiveState(status, updatedAt) {
  wsLiveState.status = status || 'idle'
  if (wsLiveState.status === 'idle' || updatedAt === 0) {
    wsLiveState.updatedAt = 0
  } else if (typeof updatedAt === 'number' && updatedAt > 0) {
    wsLiveState.updatedAt = updatedAt
  }
}

let bgListenersBound = false
let colorSchemeListenerBound = false

function normalizeSiteKey(apiBase) {
  if (!apiBase) return ''
  return normalizeApiBase(apiBase) || String(apiBase).trim().replace(/\/+$/, '')
}

function parseBoolFlag(val) {
  if (typeof val === 'boolean') return val
  if (typeof val === 'string') {
    const normalized = val.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1') return true
    if (normalized === 'false' || normalized === '0') return false
  }
  return undefined
}

function extractNormalizedRuntimeSysConfig(partial) {
  const out = {}
  if (!partial || typeof partial !== 'object') return out

  for (const key of BOOL_RUNTIME_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(partial, key)) continue
    const parsed = parseBoolFlag(partial[key])
    if (parsed !== undefined) {
      out[key] = parsed
    }
  }

  // Strict boolean check: only boolean `true` enables three-net details.
  if (Object.prototype.hasOwnProperty.call(partial, 'show_three_net_details')) {
    out.show_three_net_details = partial.show_three_net_details === true
  }

  for (const key of NAME_RUNTIME_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(partial, key)) continue
    const val = partial[key]
    if (typeof val === 'string' && val.trim() !== '') {
      out[key] = val.trim()
    }
  }

  if (partial.latency_window && typeof partial.latency_window === 'object' && !Array.isArray(partial.latency_window)) {
    out.latency_window = { ...partial.latency_window }
  }

  if (
    Object.prototype.hasOwnProperty.call(partial, 'long_history_points') &&
    partial.long_history_points !== undefined &&
    partial.long_history_points !== null
  ) {
    out.long_history_points = partial.long_history_points
  }

  return out
}

// Mirror secondary /api/config runtime fields (e.g. custom_ct_name, node_1_name,
// show_three_net_details) into per-base reactive siteSysConfigs without leaking
// across bases.
onSiteConfigUpdated((base, config) => {
  const key = normalizeSiteKey(base)
  if (!key) return
  const normalized = extractNormalizedRuntimeSysConfig(config)
  if (Object.keys(normalized).length === 0) return
  const prev = siteSysConfigs[key] || {}
  siteSysConfigs[key] = {
    ...prev,
    ...normalized,
    ...(normalized.latency_window
      ? { latency_window: { ...(prev.latency_window || {}), ...normalized.latency_window } }
      : {})
  }
})

function hasUrlBackgroundImage(val) {
  if (typeof val !== 'string') return false
  const trimmed = val.trim()
  return trimmed !== '' && trimmed.toLowerCase() !== 'none' && /url\(/i.test(trimmed)
}

function getSavedAppearance() {
  try {
    return localStorage.getItem(LOCAL_THEME_KEY) || ''
  } catch {
    return ''
  }
}

function applyDarkClass(dark) {
  isDark.value = Boolean(dark)
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('dark', isDark.value)
  }
}

function getSavedThemeOptions() {
  try {
    const raw = localStorage.getItem(LOCAL_OPTS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {}
  } catch {
    return {}
  }
}

export function serializeThemeOptions(source = themeOptions) {
  const s = source || DEFAULT_THEME_OPTIONS
  const mode = glassMode(s)
  return {
    viewMode: s.viewMode,
    gridColumns: s.gridColumns,
    showSummary: Boolean(s.showSummary),
    showThreeNetOnCard: Boolean(s.showThreeNetOnCard),
    showPriceAndExpiry: Boolean(s.showPriceAndExpiry),
    cardDensity: s.cardDensity === 'compact' ? 'compact' : 'comfortable',
    blurOfflineCards: Boolean(s.blurOfflineCards),
    chartShowStats: Boolean(s.chartShowStats),
    chartAreaFill: Boolean(s.chartAreaFill),
    liquidGlass: mode !== 'off',
    glassMode: mode
  }
}

let siteDefaultOptions = serializeThemeOptions(DEFAULT_THEME_OPTIONS)

export function getSiteDefaultThemeOptions() {
  return serializeThemeOptions(siteDefaultOptions)
}

export function computeThemeOptionsDiff(nextOpts, baseOpts = siteDefaultOptions) {
  const next = serializeThemeOptions(nextOpts)
  const base = serializeThemeOptions(baseOpts)
  const diff = {}
  for (const key of Object.keys(next)) {
    if (next[key] !== base[key]) {
      diff[key] = next[key]
    }
  }
  return diff
}

function applyMergedThemeOptions(backendOpts = {}, localOpts = {}) {
  const base = { ...DEFAULT_THEME_OPTIONS, ...backendOpts }
  base.glassMode = glassMode(backendOpts)
  base.liquidGlass = base.glassMode !== 'off'
  siteDefaultOptions = serializeThemeOptions(base)

  Object.assign(themeOptions, siteDefaultOptions, localOpts)
  themeOptions.glassMode = glassMode(backendOpts, localOpts)
  themeOptions.liquidGlass = themeOptions.glassMode !== 'off'
}

export function applyThemePreview(draft) {
  const plain = serializeThemeOptions(draft)
  Object.assign(themeOptions, plain)
  glassPreview.value = plain.glassMode
}

export function restoreThemeSnapshot(snapshot) {
  if (snapshot && typeof snapshot === 'object') {
    Object.assign(themeOptions, serializeThemeOptions(snapshot))
  }
  glassPreview.value = null
}

function resolvePreferredDark(pref) {
  if (pref === 'dark') return true
  if (pref === 'light') return false
  return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
}

function getSavedLang() {
  try {
    return localStorage.getItem(LOCAL_LANG_KEY) || ''
  } catch {
    return ''
  }
}

function resolvePreferredLang(pref) {
  if (pref === 'zh' || pref === 'zh-CN' || pref === 'zh-TW') return 'zh'
  if (pref === 'en') return 'en'
  return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

if (typeof window !== 'undefined') {
  applyDarkClass(resolvePreferredDark(getSavedAppearance() || 'auto'))
  lang.value = resolvePreferredLang(getSavedLang() || 'auto')
  applyMergedThemeOptions({}, getSavedThemeOptions())
  watch(activeGlass, mode => {
    document.documentElement.dataset.glass = mode
    document.documentElement.classList.toggle('liquid-glass', mode !== 'off')
  }, { immediate: true, flush: 'sync' })
  ensureColorSchemeListener()
}

function ensureColorSchemeListener() {
  if (colorSchemeListenerBound || typeof window === 'undefined' || !window.matchMedia) return
  colorSchemeListenerBound = true
  const mq = window.matchMedia('(prefers-color-scheme: dark)')
  const handleChange = (e) => {
    const savedAppearance = getSavedAppearance()
    if (!savedAppearance && (sysConfig.preferred_theme || 'auto') === 'auto') {
      applyDarkClass(e.matches)
    }
  }
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', handleChange)
  } else if (typeof mq.addListener === 'function') {
    mq.addListener(handleChange)
  }
}

function ensureCustomBgListeners() {
  if (bgListenersBound || typeof window === 'undefined') return
  bgListenersBound = true
  window.addEventListener('resize', syncCustomBackgroundClass, { passive: true })
  const mobileMq = window.matchMedia && window.matchMedia('(max-width: 767px)')
  if (mobileMq) {
    if (typeof mobileMq.addEventListener === 'function') {
      mobileMq.addEventListener('change', syncCustomBackgroundClass)
    } else if (typeof mobileMq.addListener === 'function') {
      mobileMq.addListener(syncCustomBackgroundClass)
    }
  }
}

export function syncCustomBackgroundClass() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return false
  ensureCustomBgListeners()

  const explicitBg = String(sysConfig.custom_bg || getMetaBackground() || '').trim()
  if (explicitBg) {
    document.body.style.backgroundImage = `url("${explicitBg.replace(/["\\]/g, '\\$&')}")`
  }

  const bodyBg = window.getComputedStyle(document.body).backgroundImage || ''
  const afterBg = window.getComputedStyle(document.body, '::after').backgroundImage || ''
  const hasCustomBg = Boolean(explicitBg) || hasUrlBackgroundImage(bodyBg) || hasUrlBackgroundImage(afterBg)
  document.body.classList.toggle('has-custom-bg', hasCustomBg)
  return hasCustomBg
}

export function mergeRuntimeSysConfig(partial) {
  const normalized = extractNormalizedRuntimeSysConfig(partial)
  for (const [key, value] of Object.entries(normalized)) {
    if (key === 'latency_window') {
      sysConfig.latency_window = {
        ...sysConfig.latency_window,
        ...value
      }
    } else {
      sysConfig[key] = value
    }
  }
}

export function setSiteSysConfigs(byBaseMap) {
  if (!byBaseMap || typeof byBaseMap !== 'object') return
  for (const [apiBase, partial] of Object.entries(byBaseMap)) {
    const key = normalizeSiteKey(apiBase)
    if (!key) continue
    const normalized = extractNormalizedRuntimeSysConfig(partial)
    const prev = siteSysConfigs[key] || {}
    siteSysConfigs[key] = {
      ...prev,
      ...normalized,
      ...(normalized.latency_window
        ? { latency_window: { ...(prev.latency_window || {}), ...normalized.latency_window } }
        : {})
    }
  }
}

export function getRuntimeSysConfig(apiBase) {
  const key = normalizeSiteKey(apiBase)
  const primaryKey = normalizeSiteKey(getPrimaryApiBase())
  const siteCfg = key ? siteSysConfigs[key] : null

  if (!key || key === primaryKey) {
    const merged = siteCfg
      ? {
          ...sysConfig,
          ...siteCfg,
          latency_window: siteCfg.latency_window
            ? { ...sysConfig.latency_window, ...siteCfg.latency_window }
            : sysConfig.latency_window
        }
      : { ...sysConfig }
    merged.show_three_net_details = merged.show_three_net_details === true
    return merged
  }

  // Secondary sites are strictly isolated by full normalized apiBase:
  // never inherit primary site's show_three_net_details or custom line names.
  const secondaryBase = {
    show_three_net_details: false,
    show_price: true,
    show_expire: true,
    show_tf: true,
    ...DEFAULT_LINE_NAMES,
    latency_window: { points: 20, hours: 2 },
    long_history_points: null
  }
  const merged = siteCfg
    ? {
        ...secondaryBase,
        ...siteCfg,
        latency_window: siteCfg.latency_window
          ? { ...secondaryBase.latency_window, ...siteCfg.latency_window }
          : secondaryBase.latency_window
      }
    : secondaryBase
  merged.show_three_net_details = merged.show_three_net_details === true
  return merged
}

export function initThemeFromConfig(cfg) {
  if (cfg && typeof cfg === 'object') {
    for (const [key, value] of Object.entries(cfg)) {
      if (value !== undefined) {
        sysConfig[key] = value
      }
    }
  }
  sysConfig.loaded = true

  for (const key of BOOL_RUNTIME_KEYS) {
    const parsed = parseBoolFlag(sysConfig[key])
    if (parsed !== undefined) {
      sysConfig[key] = parsed
    }
  }
  // Strict boolean check for show_three_net_details
  sysConfig.show_three_net_details = sysConfig.show_three_net_details === true

  // Site title: preserve Workers-injected <title> when cfg.site_title and meta site-title are empty
  const configuredTitle = String(cfg?.site_title || '').trim() || getMetaTitle()
  if (configuredTitle) {
    sysConfig.site_title = configuredTitle
    document.title = configuredTitle
  } else {
    const existingTitle = (document.title || '').trim()
    sysConfig.site_title = existingTitle || 'Server Monitor'
  }

  // Background image (supports explicit config/meta and Workers-injected desktop/mobile styles)
  syncCustomBackgroundClass()

  // Dark / Light mode
  const savedAppearance = getSavedAppearance()
  applyDarkClass(resolvePreferredDark(savedAppearance || cfg?.preferred_theme || 'auto'))
  ensureColorSchemeListener()

  // Language
  const savedLang = getSavedLang()
  lang.value = resolvePreferredLang(savedLang || cfg?.default_language || 'auto')

  // Merge theme_options: defaults <- backend /api/config theme_options <- visitor local overrides
  const backendOpts = (cfg?.theme_options && typeof cfg.theme_options === 'object' && !Array.isArray(cfg.theme_options))
    ? cfg.theme_options
    : {}
  applyMergedThemeOptions(backendOpts, getSavedThemeOptions())
}

export function toggleDarkMode() {
  const next = !isDark.value
  applyDarkClass(next)
  try { localStorage.setItem(LOCAL_THEME_KEY, next ? 'dark' : 'light') } catch {}
}

export function toggleLanguage() {
  lang.value = lang.value === 'zh' ? 'en' : 'zh'
  try { localStorage.setItem(LOCAL_LANG_KEY, lang.value) } catch {}
}

export async function updateThemeOptions(patch, syncToBackend = false) {
  const mode = glassMode(themeOptions, patch)
  Object.assign(themeOptions, patch)
  themeOptions.glassMode = mode
  const plain = serializeThemeOptions(themeOptions)
  themeOptions.liquidGlass = plain.liquidGlass
  if (syncToBackend && sysConfig.authorization) {
    try {
      const res = await saveThemeOptions(plain, sysConfig)
      const savedOpts = res?.data?.theme_options || res?.theme_options
      const normalizedServer = (savedOpts && typeof savedOpts === 'object' && !Array.isArray(savedOpts))
        ? { ...savedOpts }
        : { ...plain }
      sysConfig.theme_options = normalizedServer
      siteDefaultOptions = serializeThemeOptions({
        ...DEFAULT_THEME_OPTIONS,
        ...normalizedServer,
        glassMode: glassMode(normalizedServer)
      })
      // Server defaults now hold the admin's saved settings: clear local visitor overrides.
      try { localStorage.removeItem(LOCAL_OPTS_KEY) } catch {}
    } catch (err) {
      if (err?.status === 401) {
        sysConfig.authorization = false
      }
      throw err
    }
  } else {
    // Store ONLY sparse diff against site defaults so future admin updates
    // to untouched keys are never shadowed by stale local snapshots.
    const diff = computeThemeOptionsDiff(plain, siteDefaultOptions)
    try {
      if (Object.keys(diff).length === 0) localStorage.removeItem(LOCAL_OPTS_KEY)
      else localStorage.setItem(LOCAL_OPTS_KEY, JSON.stringify(diff))
    } catch {}
  }
  return plain
}

export function resetLocalThemeOptions() {
  try { localStorage.removeItem(LOCAL_OPTS_KEY) } catch {}
  const backendOpts = (sysConfig.theme_options && typeof sysConfig.theme_options === 'object' && !Array.isArray(sysConfig.theme_options))
    ? sysConfig.theme_options
    : {}
  applyMergedThemeOptions(backendOpts)
}
