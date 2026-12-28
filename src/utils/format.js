const ONLINE_WINDOW_MS = 5 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

function reportTimestamp(server) {
  const lastUpdated = normalizeTimestamp(server?.last_updated)
  if (lastUpdated > 0) return lastUpdated
  const reportTs = normalizeTimestamp(server?.report_timestamp)
  if (reportTs > 0) return reportTs
  return normalizeTimestamp(server?.updated_at)
}

export function normalizeTimestamp(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0
  const ts = Number(value)
  if (!Number.isFinite(ts) || ts <= 0) return 0
  return ts < 1e12 ? ts * 1000 : ts
}

export function isServerOnline(server, now = Date.now()) {
  const ts = reportTimestamp(server)
  return ts ? (now - ts) < ONLINE_WINDOW_MS : server?.is_online === true
}

export function hasEverReported(server) {
  return reportTimestamp(server) > 0
}

export function getServerLastSeenTs(server) {
  return reportTimestamp(server)
}

export function formatRelativeAgo(ts, now = Date.now(), lang = 'zh') {
  const ms = normalizeTimestamp(ts)
  if (!ms) return ''
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000))
  const mins = Math.floor(diffSec / 60)
  const hours = Math.floor(mins / 60)
  const days = Math.floor(hours / 24)
  if (lang === 'zh') {
    if (days > 0) return `${days} 天前`
    if (hours > 0) return `${hours} 小时前`
    if (mins > 0) return `${mins} 分钟前`
    return '刚刚'
  }
  if (days > 0) return `${days}d ago`
  if (hours > 0) return `${hours}h ago`
  if (mins > 0) return `${mins}m ago`
  return 'just now'
}

export function toNum(val, fallback = 0) {
  const n = Number(val)
  return Number.isFinite(n) ? n : fallback
}

export function pct(used, total) {
  const u = toNum(used, 0)
  const t = toNum(total, 0)
  if (t <= 0) return null
  return (u / t) * 100
}

export function formatBytes(bytes, decimals = 2) {
  const b = toNum(bytes, 0)
  if (b <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const i = Math.max(0, Math.min(Math.floor(Math.log(b) / Math.log(1024)), units.length - 1))
  const val = b / Math.pow(1024, i)
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(decimals)} ${units[i]}`
}

export function formatSpeed(bps) {
  return `${formatBytes(bps, 1)}/s`
}

export function formatMB(mb) {
  const v = toNum(mb, 0)
  if (v <= 0) return '0 MB'
  if (v >= 1048576) return `${(v / 1048576).toFixed(2)} TB`
  if (v >= 1024) return `${(v / 1024).toFixed(v >= 10240 ? 1 : 2)} GB`
  return `${Math.round(v)} MB`
}

export function formatCompactNumber(val) {
  const n = typeof val === 'string' && val.trim() ? Number(val) : val
  if (!Number.isFinite(n)) return '-'
  const magnitude = Math.abs(n)
  if (magnitude >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (magnitude < 1e3) return String(Number(n.toFixed(1)))

  const isMillions = magnitude >= 1e6
  const divisor = isMillions ? 1e6 : 1e3
  const rounded = (n / divisor).toFixed(1)
  if (Math.abs(Number(rounded)) >= 1000) {
    return `${(n / (divisor * 1000)).toFixed(1)}${isMillions ? 'B' : 'M'}`
  }
  return `${rounded}${isMillions ? 'M' : 'K'}`
}

export function formatUptime(bootTime, lang = 'zh') {
  const bootMs = typeof bootTime === 'string' && Number.isNaN(Number(bootTime))
    ? Date.parse(bootTime)
    : normalizeTimestamp(bootTime)
  if (!Number.isFinite(bootMs) || !bootMs) return lang === 'zh' ? '在线' : 'Online'
  const diffSec = Math.max(0, Math.floor((Date.now() - bootMs) / 1000))
  const days = Math.floor(diffSec / 86400)
  const hours = Math.floor((diffSec % 86400) / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  if (lang === 'zh') {
    if (days > 0) return `在线 ${days} 天 ${hours} 小时`
    if (hours > 0) return `在线 ${hours} 小时 ${mins} 分`
    return `在线 ${mins} 分钟`
  }
  if (days > 0) return `Up ${days}d ${hours}h`
  if (hours > 0) return `Up ${hours}h ${mins}m`
  return `Up ${mins}m`
}

const BILLING_CYCLES = [
  { months: 1, zh: '月', en: 'M', aliases: /^(?:m|mo|monthly|months?|1_?(?:m|mo|months?)|月|每月)$/ },
  { months: 3, zh: '季', en: 'Q', aliases: /^(?:q|quarterly|quarters?|3_?(?:m|mo|months?)|季|季度)$/ },
  { months: 6, zh: '半年', en: 'HY', aliases: /^(?:hy|half_?year(?:ly)?|semi_?annual(?:ly)?|6_?(?:m|mo|months?)|半年)$/ },
  { months: 12, zh: '年', en: 'Y', aliases: /^(?:y|yr|years?|yearly|annual(?:ly)?|1_?(?:y|yr|years?)|12_?(?:m|mo|months?)|年|一年)$/ },
  { months: 24, zh: '2年', en: '2Y', aliases: /^(?:(?:2|two)_?(?:y|yrs?|years?|年)|biennial|两年|二年)$/ },
  { months: 36, zh: '3年', en: '3Y', aliases: /^(?:(?:3|three)_?(?:y|yrs?|years?|年)|三年)$/ },
  { months: 48, zh: '4年', en: '4Y', aliases: /^(?:(?:4|four)_?(?:y|yrs?|years?|年)|四年)$/ },
  { months: 60, zh: '5年', en: '5Y', aliases: /^(?:(?:5|five)_?(?:y|yrs?|years?|年)|五年)$/ }
]

function findBillingCycle(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/^\//, '').replace(/[\s-]+/g, '_')
  return BILLING_CYCLES.find(({ aliases }) => aliases.test(key))
}

function parseDateOnly(value) {
  if (!DATE_ONLY.test(value)) return null
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null
}

function utcCalendarDay(value) {
  const date = new Date(value)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

export function renewExpireDateIfNeeded(expireDate, billingCycle, autoRenewal, now = Date.now()) {
  const original = String(expireDate ?? '').trim()
  const date = parseDateOnly(original)
  const cycle = findBillingCycle(billingCycle) ?? BILLING_CYCLES[0]
  const todayUtc = utcCalendarDay(now)
  const shouldRenew = ['1', 1, true, 'true'].includes(autoRenewal)
  if (!date || !shouldRenew || !Number.isFinite(todayUtc) || date.getTime() > todayUtc) {
    return { expire_date: original, renewed: false }
  }

  // Advance by calendar months and clamp dates like January 31 to the next month's end.
  while (date.getTime() <= todayUtc) {
    const day = date.getUTCDate()
    date.setUTCMonth(date.getUTCMonth() + cycle.months, 1)
    const endOfMonth = new Date(date)
    endOfMonth.setUTCMonth(endOfMonth.getUTCMonth() + 1, 0)
    date.setUTCDate(Math.min(day, endOfMonth.getUTCDate()))
  }
  return { expire_date: date.toISOString().slice(0, 10), renewed: true }
}

export function formatExpiry(expireVal, lang = 'zh', billingCycle = '', autoRenewal = '0') {
  if (!expireVal) return ''
  const now = Date.now()
  const raw = String(expireVal).trim()
  if (!raw) return ''
  let diffDays
  if (DATE_ONLY.test(raw)) {
    const { expire_date } = renewExpireDateIfNeeded(raw, billingCycle, autoRenewal, now)
    const date = parseDateOnly(expire_date)
    if (!date) return ''
    diffDays = (date.getTime() - utcCalendarDay(now)) / DAY_MS
  } else {
    const timestamp = new Date(expireVal).getTime()
    if (!Number.isFinite(timestamp)) return ''
    diffDays = Math.ceil((timestamp - now) / DAY_MS)
  }
  if (diffDays < 0) return lang === 'zh' ? '已到期' : 'Expired'
  if (diffDays === 0) return lang === 'zh' ? '今日到期' : 'Expires today'
  return lang === 'zh' ? `${diffDays} 天后到期` : `${diffDays}d left`
}

export function formatPrice(price, cycle = '', lang = 'zh', currency = '') {
  const amount = String(price ?? '').trim().replace(/￥/g, '¥')
  if (!amount) return ''
  const numeric = Number(amount)
  if (numeric === 0 || numeric === -1) return lang === 'zh' ? '免费' : 'Free'

  const prefix = String(currency ?? '').trim().replace(/￥/g, '¥')
  const hasCurrency = /\p{Sc}/u.test(amount) || /^-?\p{L}{1,3}\s*\d|\d\s*\p{L}{1,3}$/u.test(amount)
  const label = hasCurrency ? amount : `${prefix}${amount}`
  const billing = findBillingCycle(cycle)
  const cycleLabel = billing ? billing[lang === 'zh' ? 'zh' : 'en'] : String(cycle ?? '').trim()
  return cycleLabel ? `${label}/${cycleLabel}` : label
}

export function formatBillingPrice(server, lang = 'zh') {
  return formatPrice(server?.price, server?.billing_cycle, lang, server?.currency)
}

export function parseTrafficLimitBytes(limitVal) {
  if (typeof limitVal !== 'number' && typeof limitVal !== 'string') return 0
  const match = String(limitVal).trim().match(/^(\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(b|[kmgpt](?:i?b)?)?$/i)
  if (!match) return 0
  const [, amount, unit] = match
  const exponent = unit ? 'BKMGTP'.indexOf(unit[0].toUpperCase()) : 3
  const bytes = Number(amount) * 1024 ** exponent
  return Number.isFinite(bytes) && bytes > 0 ? bytes : 0
}

export function getTrafficUsageBytes(server) {
  const rx = toNum(server?.net_rx_monthly)
  const tx = toNum(server?.net_tx_monthly)
  switch (String(server?.traffic_calc_type ?? '').trim().toLowerCase()) {
    case 'dl':
    case 'in':
      return rx
    case 'ul':
    case 'out':
      return tx
    case 'max':
      return Math.max(rx, tx)
    case 'min':
      return Math.min(rx, tx)
    default:
      return rx + tx
  }
}

export function formatTrafficCalcType(calcType, lang = 'zh') {
  const mode = typeof calcType === 'string' ? calcType.trim().toLowerCase() : ''
  const zh = lang === 'zh'
  switch (mode) {
    case 'dl':
    case 'in':
      return zh ? '仅下载' : 'Inbound'
    case 'ul':
    case 'out':
      return zh ? '仅上传' : 'Outbound'
    case 'max':
      return zh ? '单向取大' : 'Max Dir'
    case 'min':
      return zh ? '单向取小' : 'Min Dir'
    default:
      return zh ? '双向总计' : 'Total'
  }
}

/**
 * 3-state Ping / Loss formatter:
 * false / undefined -> null (hidden, not configured)
 * null -> { state: 'timeout', text: '超时' / 'Timeout' }
 * 0 or number -> { state: 'ok', value: number, text: 'XX ms' / '0%' }
 */
export function parseProbeMetric(val, unit = 'ms', lang = 'zh') {
  if (val === null) {
    return { state: 'timeout', value: null, text: lang === 'zh' ? '超时' : 'Timeout' }
  }
  if (typeof val === 'string') val = val.trim()
  if ((typeof val !== 'number' && typeof val !== 'string') || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n)) return null
  if (unit === '%') {
    return { state: 'ok', value: n, text: `${n % 1 === 0 ? n : n.toFixed(1)}%` }
  }
  return { state: 'ok', value: n, text: `${Math.round(n)} ms` }
}

export function parseServerTags(tags) {
  const items = typeof tags === 'string' ? tags.split(',') : tags
  if (!Array.isArray(items)) return []
  return [...new Set(items.map((tag) => typeof tag === 'string' ? tag.trim() : '').filter(Boolean))]
}

export function getCountryCode(server) {
  for (const value of [server?.region, server?.country_code, server?.country]) {
    const code = String(value ?? '').trim().toLowerCase()
    if (/^[a-z]{2}$/.test(code)) return code === 'tw' ? 'cn' : code
  }
  return ''
}

const OS_ICONS = [
  [/alma/, 'os-alma.svg'],
  [/alpine/, 'os-alpine.webp'],
  [/cent\s*os/, 'os-centos.svg'],
  [/mac\s*os|darwin|os x/, 'os-macos.svg'],
  [/windows|\bwin(?:32|64|10|11| server)?\b|microsoft/, 'os-windows.svg'],
  [/\b(?:kali|kail)\b/, 'os-kail.svg'],
  [/istore/, 'os-istore.png'],
  [/open[\s-]?wrt|immortal|emmortal|qwrt|kwrt/, 'os-openwrt.svg'],
  [/\bnix\s?(?:os)?\b/, 'os-nix.svg'],
  [/rocky/, 'os-rocky.svg'],
  [/fedora/, 'os-fedora.svg'],
  [/suse/, 'os-openSUSE.svg'],
  [/gentoo/, 'os-gentoo.svg'],
  [/red\s*hat|rhel/, 'os-redhat.svg'],
  [/\bmint\b/, 'os-mint.svg'],
  [/manjaro/, 'os-manjaro-.svg'],
  [/armbian|armbox/, 'os-armbian.png'],
  [/synology|\bdsm\b/, 'os-synology.ico'],
  [/proxmox|\bpve\b/, 'os-proxmox.ico'],
  [/alibaba|aliyun|alinux|anolis|阿里|龙蜥/, 'os-alibaba.svg'],
  [/open\s*cloud/, 'os-opencloud.svg'],
  [/oracle/, 'os-oracle.svg'],
  [/debian|\bdeb\b/, 'os-debian.svg'],
  [/ubuntu|elementary/, 'os-ubuntu.svg'],
  [/\barch(?:linux)?\b/, 'os-arch.svg']
]

export function getOsIconFile(osName) {
  const name = String(osName ?? '').toLowerCase()
  return OS_ICONS.find(([pattern]) => pattern.test(name))?.[1] || 'os-unknown.svg'
}

export function getPingChannels(cfg, server) {
  const list = [
    { key: 'ct', pingKey: 'ping_ct', lossKey: 'loss_ct', label: cfg?.custom_ct_name || '电信' },
    { key: 'cu', pingKey: 'ping_cu', lossKey: 'loss_cu', label: cfg?.custom_cu_name || '联通' },
    { key: 'cm', pingKey: 'ping_cm', lossKey: 'loss_cm', label: cfg?.custom_cm_name || '移动' },
    { key: 'bd', pingKey: 'ping_bd', lossKey: 'loss_bd', label: cfg?.custom_bd_name || 'BGP' },
    { key: 'node_1', pingKey: 'ping_node_1', lossKey: 'loss_node_1', label: cfg?.node_1_name || server?.node_1_name || 'Node 1' },
    { key: 'node_2', pingKey: 'ping_node_2', lossKey: 'loss_node_2', label: cfg?.node_2_name || server?.node_2_name || 'Node 2' },
    { key: 'node_3', pingKey: 'ping_node_3', lossKey: 'loss_node_3', label: cfg?.node_3_name || server?.node_3_name || 'Node 3' },
    { key: 'node_4', pingKey: 'ping_node_4', lossKey: 'loss_node_4', label: cfg?.node_4_name || server?.node_4_name || 'Node 4' }
  ]
  return list
}

const VERSION_PATTERN = /^v?(\d+(?:\.\d+)*)(?:(?:\s+|[.-])?(alpha|beta|rc)(?:(?:\s+|[.-])?(\d+(?:\.\d+)*))?)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i
const VERSION_STAGES = ['alpha', 'beta', 'rc', '']

function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = VERSION_PATTERN.exec(value.trim())
  if (!match) return null
  const [, core, stage = '', revision] = match
  return {
    core: core.split('.').map(BigInt),
    stage: VERSION_STAGES.indexOf(stage.toLowerCase()),
    revision: revision ? revision.split('.').map(BigInt) : []
  }
}

function compareVersionParts(left, right, missing = 0n) {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const a = left[i] ?? missing
    const b = right[i] ?? missing
    if (a < b) return -1
    if (a > b) return 1
  }
  return 0
}

export function isNewerVersion(latest, current) {
  if (latest === current) return false
  const next = parseVersion(latest)
  const installed = parseVersion(current)
  if (!next || !installed) return false

  const coreOrder = compareVersionParts(next.core, installed.core)
  if (coreOrder !== 0) return coreOrder > 0
  if (next.stage !== installed.stage) return next.stage > installed.stage
  return compareVersionParts(next.revision, installed.revision, -1n) > 0
}
