<template>
  <article
    ref="cardEl"
    class="card"
    :class="{
      'is-offline': !online && reported,
      'is-compact': compact,
      'has-three-net': showThreeNet && threeNetItems.length > 0
    }"
    tabindex="0"
    @click="$emit('select', displayServer)"
    @keydown.enter.prevent="$emit('select', displayServer)"
    @keydown.space.prevent="$emit('select', displayServer)"
  >
    <!-- Header -->
    <div class="card-head">
      <div class="card-title-wrap">
        <img
          v-if="countryCode && !flagBroken"
          :src="`/flags/${countryCode}.svg`"
          :alt="countryCode"
          class="flag-icon"
          loading="lazy"
          decoding="async"
          fetchpriority="low"
          @error="flagBroken = true"
        />
        <span class="card-name" :title="displayServer.name">{{ displayServer.name || displayServer.id }}</span>
        <span v-if="countryCode" class="pill region-pill">{{ countryCode.toUpperCase() }}</span>
        <span v-if="String(displayServer.is_hidden) === '1'" class="pill region-pill">{{ lang === 'zh' ? '隐藏' : 'Hidden' }}</span>
      </div>
      <span class="pill status-pill tnum" :title="statusTitle">
        <span class="status-dot" :class="online ? 'online' : 'offline'"></span>
        <span>{{ online ? uptimeText : (reported ? (lang === 'zh' ? '离线' : 'Offline') : (lang === 'zh' ? '待上报' : 'Pending')) }}</span>
      </span>
    </div>

    <!-- Sub Info Row -->
    <div class="card-sub-row">
      <div class="os-wrap">
        <img
          v-if="!osBroken"
          :src="`/os-icons/${osIcon}`"
          alt=""
          class="os-icon"
          loading="lazy"
          decoding="async"
          fetchpriority="low"
          @error="osBroken = true"
        />
        <span class="os-text">{{ osSummary }}</span>
      </div>
      <div v-if="showPriceAndExpiry && (expiryText || priceText)" class="meta-right tnum">
        <span v-if="priceText">{{ priceText }}</span>
        <span v-if="priceText && expiryText"> · </span>
        <span v-if="expiryText">{{ expiryText }}</span>
      </div>
    </div>

    <!-- Pending first report -->
    <div v-if="!reported" class="pending-box">
      {{ lang === 'zh' ? '等待节点首次上报指标...' : 'Waiting for first agent report...' }}
    </div>

    <!-- 2x2 Metrics Grid (keep direct MeterBar children so .meter-block:nth-child(n) stays stable) -->
    <template v-else>
      <div class="card-metrics-wrap" :class="{ blurred: !online && blurOfflineCards }">
        <div class="metrics-2x2 metrics-well">
          <MeterBar
            :label="`CPU${cpuCores ? ` ${cpuCores}${lang === 'zh' ? '核' : 'C'}` : ''}`"
            :value="toNum(displayServer.cpu, 0)"
            :sub="displayServer.load_avg || '0.00 0.00 0.00'"
            :compact="compact"
          />
          <MeterBar
            :label="lang === 'zh' ? '内存' : 'RAM'"
            :value="ramPct"
            :sub="`${formatMB(displayServer.ram_used)} / ${formatMB(displayServer.ram_total)}`"
            :compact="compact"
          />
          <MeterBar
            :label="lang === 'zh' ? '硬盘' : 'Disk'"
            :value="diskPct"
            :sub="`${formatMB(displayServer.disk_used)} / ${formatMB(displayServer.disk_total)}`"
            :compact="compact"
          />
          <MeterBar
            :label="trafficMetric.label"
            :value="trafficMetric.pct"
            :placeholder="trafficMetric.placeholder"
            :sub="trafficMetric.sub"
            :compact="compact"
          />
        </div>

        <!-- Optional Three-Net Mini Strip: sparkline strictly reads /api/servers ping window; current reading fuses live WS scalars -->
        <div v-if="showThreeNet && threeNetItems.length > 0" class="ping-strip tnum">
          <div v-for="item in threeNetItems" :key="item.key" class="ping-item">
            <span class="ping-name">
              <span class="ping-label-text">{{ item.label }}</span>
              <svg
                v-if="item.spark"
                class="ping-spark"
                viewBox="0 0 48 12"
                width="48"
                height="12"
                aria-hidden="true"
              >
                <polyline
                  v-for="(pts, pIdx) in item.spark.segments"
                  :key="pIdx"
                  :points="pts"
                  fill="none"
                  stroke="var(--chart-2)"
                  stroke-width="1.2"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                />
                <circle
                  v-for="(tx, tIdx) in item.spark.timeouts"
                  :key="`t-${tIdx}`"
                  :cx="tx"
                  cy="10.5"
                  r="1.3"
                  fill="var(--down)"
                />
              </svg>
            </span>
            <span class="ping-val" :class="{ timeout: item.ping?.state === 'timeout' }">
              {{ item.ping ? item.ping.text : '-' }}
            </span>
            <span v-if="item.loss" class="ping-loss" :class="{ timeout: item.loss.state === 'timeout' }">{{ item.loss.text }}</span>
          </div>
        </div>
      </div>

      <div class="card-divider"></div>

      <!-- Bottom Network Bar -->
      <div class="net-bar tnum">
        <div class="net-group live-net">
          <span>↓ {{ formatSpeed(online ? displayServer.net_in_speed : 0) }}</span>
          <span>↑ {{ formatSpeed(online ? displayServer.net_out_speed : 0) }}</span>
        </div>
        <div v-if="showTraffic" class="net-group muted">
          <span>↓ {{ formatBytes(displayServer.net_rx) }}</span>
          <span>↑ {{ formatBytes(displayServer.net_tx) }}</span>
        </div>
      </div>
    </template>
  </article>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import MeterBar from './MeterBar.vue'
import {
  formatBillingPrice,
  formatBytes,
  formatExpiry,
  formatMB,
  formatRelativeAgo,
  formatSpeed,
  formatUptime,
  getCountryCode,
  getOsIconFile,
  getServerLastSeenTs,
  getTrafficUsageBytes,
  hasEverReported,
  isServerOnline,
  normalizeTimestamp,
  parseProbeMetric,
  parseTrafficLimitBytes,
  pct,
  toNum
} from '../utils/format.js'

const props = defineProps({
  server: { type: Object, required: true },
  sysConfig: { type: Object, required: true },
  showThreeNetOnCard: { type: Boolean, default: true },
  showPriceAndExpiry: { type: Boolean, default: true },
  blurOfflineCards: { type: Boolean, default: true },
  compact: { type: Boolean, default: false },
  now: { type: Number, default: 0 },
  lang: { type: String, default: 'zh' }
})

defineEmits(['select'])

const cardEl = ref(null)
const isVisible = ref(true)
const frozenServer = ref(props.server)
const frozenNow = ref(props.now || Date.now())
const flagBroken = ref(false)
const osBroken = ref(false)
let observer = null

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)
}

function getLatestWindowTs(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return 0
  return normalizeTimestamp(arr[arr.length - 1]?.ts)
}

watch(
  () => props.server,
  (val) => {
    if (isVisible.value) {
      frozenServer.value = val
    }
  },
  { immediate: true }
)

watch(
  () => props.now,
  (val) => {
    if (isVisible.value && val) {
      frozenNow.value = val
    }
  },
  { immediate: true }
)

onMounted(() => {
  if ('IntersectionObserver' in window && cardEl.value) {
    observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        isVisible.value = Boolean(entry && entry.isIntersecting)
        if (isVisible.value) {
          frozenServer.value = props.server
          frozenNow.value = props.now || Date.now()
        }
      },
      { rootMargin: '50% 0px' }
    )
    observer.observe(cardEl.value)
  }
})

onBeforeUnmount(() => {
  if (observer) {
    observer.disconnect()
    observer = null
  }
})

const displayServer = computed(() => frozenServer.value || props.server)
const effectiveNow = computed(() => frozenNow.value || props.now || Date.now())
const online = computed(() => isServerOnline(displayServer.value, effectiveNow.value))
const reported = computed(() => hasEverReported(displayServer.value))
const countryCode = computed(() => getCountryCode(displayServer.value))
const osIcon = computed(() => getOsIconFile(displayServer.value.os))
const cpuCores = computed(() => toNum(displayServer.value.cpu_cores, 0))

watch(countryCode, () => {
  flagBroken.value = false
})

watch(osIcon, () => {
  osBroken.value = false
})

const osSummary = computed(() => {
  const parts = [
    displayServer.value.os,
    displayServer.value.virtualization,
    displayServer.value.arch
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : (props.lang === 'zh' ? '未知系统' : 'Unknown OS')
})

const uptimeText = computed(() => {
  void effectiveNow.value
  return formatUptime(displayServer.value.boot_time, props.lang)
})

const statusTitle = computed(() => {
  if (online.value) return uptimeText.value
  if (!reported.value) return props.lang === 'zh' ? '等待节点首次上报' : 'Waiting for first report'
  const lastTs = getServerLastSeenTs(displayServer.value)
  const rel = formatRelativeAgo(lastTs, effectiveNow.value, props.lang)
  if (!rel) return props.lang === 'zh' ? '离线' : 'Offline'
  return props.lang === 'zh' ? `离线 · 最后上报 ${rel}` : `Offline · Last seen ${rel}`
})

const expiryText = computed(() => {
  if (props.sysConfig?.show_expire === false || props.sysConfig?.show_expire === 'false') return ''
  return formatExpiry(
    displayServer.value.expire_date || displayServer.value.expiry_date,
    props.lang,
    displayServer.value.billing_cycle,
    displayServer.value.auto_renewal
  )
})
const priceText = computed(() => {
  if (props.sysConfig?.show_price === false || props.sysConfig?.show_price === 'false') return ''
  return formatBillingPrice(displayServer.value, props.lang)
})

const showTraffic = computed(() => {
  return props.sysConfig?.show_tf !== false && props.sysConfig?.show_tf !== 'false'
})

const ramPct = computed(() => pct(displayServer.value.ram_used, displayServer.value.ram_total))
const diskPct = computed(() => pct(displayServer.value.disk_used, displayServer.value.disk_total))

const trafficMetric = computed(() => {
  const s = displayServer.value
  const swapFallback = {
    label: 'Swap',
    pct: pct(s.swap_used, s.swap_total),
    placeholder: '-',
    sub: toNum(s.swap_total, 0) > 0
      ? `${formatMB(s.swap_used)} / ${formatMB(s.swap_total)}`
      : (props.lang === 'zh' ? '未启用' : 'Disabled')
  }

  if (!showTraffic.value) return swapFallback

  const limitBytes = toNum(s.traffic_limit_bytes, 0) || parseTrafficLimitBytes(s.traffic_limit)
  const monthlyUsed = getTrafficUsageBytes(s)

  if (limitBytes > 0) {
    return {
      label: props.lang === 'zh' ? '月流量' : 'Traffic',
      pct: pct(monthlyUsed, limitBytes),
      placeholder: '-',
      sub: `${formatBytes(monthlyUsed)} / ${formatBytes(limitBytes)}`
    }
  }
  if (monthlyUsed > 0) {
    return {
      label: props.lang === 'zh' ? '月流量' : 'Traffic',
      pct: null,
      placeholder: '∞',
      sub: `${formatBytes(monthlyUsed)} / ∞`
    }
  }
  return swapFallback
})

function buildMiniSpark(pingArr, key) {
  if (!Array.isArray(pingArr) || pingArr.length < 2) return null
  const values = []
  let maxVal = 0
  let numCount = 0
  let timeoutCount = 0

  for (let i = 0; i < pingArr.length; i++) {
    const pt = pingArr[i]
    const raw = hasOwn(pt, key) ? pt[key] : undefined
    if (raw === null) {
      values.push(null)
      timeoutCount++
    } else if (raw !== false && raw !== 'false' && raw !== '' && raw !== undefined) {
      const n = Number(raw)
      if (Number.isFinite(n)) {
        values.push(n)
        if (n > maxVal) maxVal = n
        numCount++
      }
    }
  }
  if (numCount < 2 && timeoutCount === 0) return null
  if (values.length < 2) return null

  const w = 46
  const h = 9
  const safeMax = Math.max(maxVal, 1)
  const segments = []
  const timeouts = []
  let current = []

  for (let i = 0; i < values.length; i++) {
    const x = 1 + (i / (values.length - 1)) * w
    const v = values[i]
    if (v === null) {
      if (current.length >= 2) segments.push(current.join(' '))
      current = []
      timeouts.push(Number(x.toFixed(1)))
    } else {
      const y = 1 + (1 - Math.max(0, Math.min(1, v / safeMax))) * h
      current.push(`${x.toFixed(1)},${y.toFixed(1)}`)
    }
  }
  if (current.length >= 2) segments.push(current.join(' '))
  if (segments.length === 0 && timeouts.length === 0) return null
  return { segments, timeouts }
}

const showThreeNet = computed(() => {
  if (!props.showThreeNetOnCard) return false
  if (props.sysConfig?.show_three_net_details !== true) return false
  const s = displayServer.value
  return (Array.isArray(s.ping) && s.ping.length > 0) || (Array.isArray(s.loss) && s.loss.length > 0)
})

const threeNetItems = computed(() => {
  if (!showThreeNet.value) return []
  const s = displayServer.value
  // Strictly use /api/servers original ping/loss windows for sparklines (never fabricate points from WS).
  const pingArr = Array.isArray(s.ping) ? s.ping : []
  const lossArr = Array.isArray(s.loss) ? s.loss : []
  const latestPingObj = pingArr.length ? pingArr[pingArr.length - 1] : null
  const latestLossObj = lossArr.length ? lossArr[lossArr.length - 1] : null

  const latestPingTs = getLatestWindowTs(pingArr)
  const latestLossTs = getLatestWindowTs(lossArr)
  const probeFieldTs = s._probeFieldTs && typeof s._probeFieldTs === 'object' ? s._probeFieldTs : null

  const defs = [
    { key: 'ct', label: props.sysConfig?.custom_ct_name || '电信' },
    { key: 'cu', label: props.sysConfig?.custom_cu_name || '联通' },
    { key: 'cm', label: props.sysConfig?.custom_cm_name || '移动' },
    { key: 'bd', label: props.sysConfig?.custom_bd_name || 'BGP' }
  ]

  const items = []
  for (const d of defs) {
    const wsPingKey = `ping_${d.key}`
    const wsLossKey = `loss_${d.key}`
    const wsPingTs = normalizeTimestamp(probeFieldTs?.[wsPingKey])
    const wsLossTs = normalizeTimestamp(probeFieldTs?.[wsLossKey])

    // Only fuse a live WS probe scalar when that exact field arrived in WS
    // with a timestamp strictly newer than the REST window tail (pure CPU
    // WS frames never promote a stale REST ping_*: false over newer window data).
    const rawPing = (wsPingTs > 0 && wsPingTs > latestPingTs && hasOwn(s, wsPingKey) && s[wsPingKey] !== undefined)
      ? s[wsPingKey]
      : (hasOwn(latestPingObj, d.key) ? latestPingObj[d.key] : undefined)
    const rawLoss = (wsLossTs > 0 && wsLossTs > latestLossTs && hasOwn(s, wsLossKey) && s[wsLossKey] !== undefined)
      ? s[wsLossKey]
      : (hasOwn(latestLossObj, d.key) ? latestLossObj[d.key] : undefined)

    const ping = parseProbeMetric(rawPing, 'ms', props.lang)
    const loss = parseProbeMetric(rawLoss, '%', props.lang)
    if (ping !== null || loss !== null) {
      items.push({
        key: d.key,
        label: d.label,
        ping,
        loss,
        spark: ping !== null ? buildMiniSpark(pingArr, d.key) : null
      })
    }
  }
  return items
})
</script>

<style scoped>
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.card-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.flag-icon {
  width: 16px;
  height: 12px;
  object-fit: cover;
  border-radius: 2px;
  flex-shrink: 0;
  box-shadow: 0 0 0 1px var(--border);
}
.card-name {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.015em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.region-pill {
  font-size: 10px;
  height: 18px;
  padding: 0 6px;
}
.status-pill {
  flex-shrink: 0;
  min-width: 72px;
  justify-content: center;
  background: var(--surface-subtle);
}
.card-sub-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--muted-foreground);
  margin-top: -2px;
}
.os-wrap {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.os-icon {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  opacity: 0.85;
}
.os-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.meta-right {
  flex-shrink: 0;
  font-size: 11px;
}
.pending-box {
  padding: 28px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--muted-foreground);
  border: 1px dashed var(--border);
  border-radius: calc(var(--radius) - 2px);
  background: var(--surface-subtle);
}
.metrics-well {
  padding: 10px;
  border-radius: calc(var(--radius) - 2px);
  background: var(--surface-subtle);
  border: 1px solid color-mix(in oklch, var(--border) 65%, transparent);
}
.card.is-compact .metrics-well {
  padding: 8px;
  gap: 7px 10px;
}
.ping-strip {
  margin-top: 9px;
  padding: 7px 9px;
  border-radius: calc(var(--radius) - 3px);
  border: 1px dashed var(--border);
  background: color-mix(in oklch, var(--surface-subtle) 60%, transparent);
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(56px, 1fr));
  gap: 6px;
  font-size: 11px;
}
.ping-item {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.ping-name {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  color: var(--muted-foreground);
  font-size: 10px;
  min-height: 14px;
}
.ping-label-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ping-spark {
  width: 48px;
  height: 12px;
  flex-shrink: 0;
  display: block;
}
.ping-val {
  font-weight: 600;
}
.ping-val.timeout {
  color: var(--down);
}
.ping-loss {
  font-size: 10px;
  color: var(--muted-foreground);
}
.ping-loss.timeout {
  color: var(--down);
}
.net-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
}
.net-group {
  display: flex;
  align-items: center;
  gap: 8px;
}
.net-group.live-net {
  font-weight: 550;
  color: var(--foreground);
}
.net-group.muted {
  color: var(--muted-foreground);
  font-size: 11px;
}
</style>
