<template>
  <section class="summary-grid" aria-label="Cluster Summary">
    <!-- 1. Nodes (uses /api/servers stats directly; click to quick-filter offline nodes) -->
    <div
      v-lens.light
      class="summary-card"
      :class="{ 'is-interactive': canFilterOffline, 'is-active-filter': filteringOffline }"
      :role="canFilterOffline ? 'button' : undefined"
      :tabindex="canFilterOffline ? 0 : undefined"
      :aria-pressed="canFilterOffline ? filteringOffline : undefined"
      :title="canFilterOffline ? (filteringOffline ? (lang === 'zh' ? '点击显示全部节点' : 'Click to show all nodes') : (lang === 'zh' ? '点击仅筛选离线节点' : 'Click to filter offline nodes')) : undefined"
      @click="onNodesClick"
      @keydown.enter.prevent="onNodesClick"
      @keydown.space.prevent="onNodesClick"
    >
      <div class="summary-label">
        <span class="label-with-icon">
          <svg class="sum-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="6" rx="1.5" />
            <rect x="3" y="14" width="18" height="6" rx="1.5" />
            <circle cx="7" cy="7" r="0.8" fill="currentColor" />
            <circle cx="7" cy="17" r="0.8" fill="currentColor" />
          </svg>
          <span>{{ lang === 'zh' ? '节点' : 'Nodes' }}</span>
        </span>
        <span class="status-dot" :class="offlineCount === 0 && totalCount > 0 ? 'online' : 'offline'"></span>
      </div>
      <div class="summary-value tnum">{{ onlineCount }} / {{ totalCount }}</div>
      <div class="summary-sub">
        <template v-if="filteringOffline">{{ lang === 'zh' ? `正在筛选离线 (${offlineCount})` : `Filtering offline (${offlineCount})` }}</template>
        <template v-else-if="offlineCount === 0">{{ lang === 'zh' ? '全部在线' : 'All online' }}</template>
        <template v-else>{{ lang === 'zh' ? `${offlineCount} 台离线` : `${offlineCount} offline` }}</template>
      </div>
    </div>

    <!-- 2. Busiest Node (click to jump directly to node detail) -->
    <div
      v-lens.light
      class="summary-card"
      :class="{ 'is-interactive': Boolean(busiest) }"
      :role="busiest ? 'button' : undefined"
      :tabindex="busiest ? 0 : undefined"
      :title="busiest ? (lang === 'zh' ? `点击查看 ${busiest.name} 详情` : `Inspect ${busiest.name}`) : undefined"
      @click="onBusiestClick"
      @keydown.enter.prevent="onBusiestClick"
      @keydown.space.prevent="onBusiestClick"
    >
      <div class="summary-label">
        <span class="label-with-icon">
          <svg class="sum-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="7" y="7" width="10" height="10" rx="1.5" />
            <path d="M9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4" />
          </svg>
          <span>{{ lang === 'zh' ? '最忙节点' : 'Busiest Node' }}</span>
        </span>
        <span v-if="busiest && busiest.ramPct !== null" class="summary-badge tnum">
          RAM {{ busiest.ramPct.toFixed(0) }}%
        </span>
      </div>
      <div class="summary-value tnum">{{ busiest ? `${busiest.cpu.toFixed(1)}%` : '-' }}</div>
      <div class="summary-sub tnum">
        <template v-if="busiest">
          {{ busiest.name }}<template v-if="busiest.load"> · {{ busiest.load }}</template>
        </template>
        <template v-else>{{ lang === 'zh' ? '暂无在线节点' : 'No active node' }}</template>
      </div>
    </div>

    <!-- 3. Total Traffic -->
    <div v-lens.light class="summary-card">
      <div class="summary-label">
        <span class="label-with-icon">
          <svg class="sum-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3v18M7 16l5 5 5-5M7 8l5-5 5 5" />
          </svg>
          <span>{{ lang === 'zh' ? '累计流量' : 'Total Traffic' }}</span>
        </span>
      </div>
      <div class="summary-traffic tnum">
        <div class="traffic-primary">↓ {{ formatBytes(totalRx) }}</div>
        <div class="traffic-secondary">↑ {{ formatBytes(totalTx) }}</div>
      </div>
    </div>

    <!-- 4. Live Network Speed + Sparkline -->
    <div v-lens.light class="summary-card">
      <div class="summary-label">
        <span class="label-with-icon">
          <svg class="sum-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="2 13 6 13 9 5 14 19 17 13 22 13" />
          </svg>
          <span>{{ lang === 'zh' ? '实时网速' : 'Live Network' }}</span>
        </span>
        <div class="live-speed-pair tnum">
          <span>↓ {{ formatSpeed(totalInSpeed) }}</span>
          <span class="muted-speed">↑ {{ formatSpeed(totalOutSpeed) }}</span>
        </div>
      </div>
      <div class="sparkline-wrap">
        <svg viewBox="0 0 220 42" preserveAspectRatio="none" class="sparkline-svg">
          <defs>
            <linearGradient :id="sparkGradId" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--chart-1)" stop-opacity="0.16" />
              <stop offset="100%" stop-color="var(--chart-1)" stop-opacity="0" />
            </linearGradient>
          </defs>
          <path v-if="rxAreaPath" :d="rxAreaPath" :fill="`url(#${sparkGradId})`" />
          <polyline v-if="rxPoints" :points="rxPoints" fill="none" stroke="var(--chart-1)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" />
          <polyline v-if="txPoints" :points="txPoints" fill="none" stroke="var(--chart-4)" stroke-width="1.25" stroke-dasharray="3 2" stroke-linejoin="round" stroke-linecap="round" />
        </svg>
      </div>
    </div>
  </section>
</template>

<script setup>
import { computed, useId } from 'vue'
import { formatBytes, formatSpeed, isServerOnline, pct, toNum } from '../utils/format.js'

const props = defineProps({
  servers: { type: Array, default: () => [] },
  stats: { type: Object, default: null },
  speedHistory: { type: Array, default: () => [] },
  filteringOffline: { type: Boolean, default: false },
  now: { type: Number, default: 0 },
  lang: { type: String, default: 'zh' }
})

const emit = defineEmits(['filter-offline', 'select-busiest'])

const sparkGradId = `cfsm-spark-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
const effectiveNow = computed(() => props.now || Date.now())

const totalCount = computed(() => props.stats ? toNum(props.stats.total, props.servers.length) : props.servers.length)
const onlineCount = computed(() => props.stats ? toNum(props.stats.online, 0) : props.servers.filter((s) => isServerOnline(s, effectiveNow.value)).length)
const offlineCount = computed(() => props.stats ? toNum(props.stats.offline, Math.max(0, totalCount.value - onlineCount.value)) : Math.max(0, totalCount.value - onlineCount.value))
const canFilterOffline = computed(() => offlineCount.value > 0 || props.filteringOffline)

function onNodesClick() {
  if (canFilterOffline.value) emit('filter-offline')
}

const busiest = computed(() => {
  let maxNode = null
  for (const s of props.servers) {
    if (!isServerOnline(s, effectiveNow.value)) continue
    const c = toNum(s.cpu, 0)
    if (!maxNode || c > maxNode.cpu) {
      const firstLoad = String(s.load_avg || '').trim().split(/\s+/)[0] || ''
      maxNode = {
        server: s,
        name: s.name || s.id,
        cpu: c,
        ramPct: pct(s.ram_used, s.ram_total),
        load: firstLoad
      }
    }
  }
  return maxNode
})

function onBusiestClick() {
  if (busiest.value?.server) emit('select-busiest', busiest.value.server)
}

const serversRx = computed(() => props.servers.reduce((acc, s) => acc + toNum(s.net_rx, 0), 0))
const serversTx = computed(() => props.servers.reduce((acc, s) => acc + toNum(s.net_tx, 0), 0))
const totalRx = computed(() => {
  const statRx = toNum(props.stats?.globalNetRx, 0)
  if (props.servers.length === 0) return statRx
  return statRx > 0 ? Math.max(serversRx.value, statRx) : serversRx.value
})
const totalTx = computed(() => {
  const statTx = toNum(props.stats?.globalNetTx, 0)
  if (props.servers.length === 0) return statTx
  return statTx > 0 ? Math.max(serversTx.value, statTx) : serversTx.value
})
const totalInSpeed = computed(() => {
  if (props.servers.length === 0) return toNum(props.stats?.globalSpeedIn, 0)
  return props.servers.reduce((acc, s) => acc + (isServerOnline(s, effectiveNow.value) ? toNum(s.net_in_speed, 0) : 0), 0)
})
const totalOutSpeed = computed(() => {
  if (props.servers.length === 0) return toNum(props.stats?.globalSpeedOut, 0)
  return props.servers.reduce((acc, s) => acc + (isServerOnline(s, effectiveNow.value) ? toNum(s.net_out_speed, 0) : 0), 0)
})

function buildCoords(series, maxVal) {
  if (series.length < 2) return []
  const w = 220
  const h = 38
  const safeMax = Math.max(maxVal, 1024)
  return series.map((v, i) => {
    const x = (i / (series.length - 1)) * w
    const y = h - Math.min(1, v / safeMax) * (h - 4) + 2
    return [x, y]
  })
}

const maxHist = computed(() => {
  let m = 1024
  for (const p of props.speedHistory) {
    if (p.rx > m) m = p.rx
    if (p.tx > m) m = p.tx
  }
  return m
})

const rxCoords = computed(() => buildCoords(props.speedHistory.map((p) => p.rx), maxHist.value))
const txCoords = computed(() => buildCoords(props.speedHistory.map((p) => p.tx), maxHist.value))

const rxPoints = computed(() => rxCoords.value.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '))
const txPoints = computed(() => txCoords.value.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '))

const rxAreaPath = computed(() => {
  const coords = rxCoords.value
  if (coords.length < 2) return ''
  const first = coords[0]
  const last = coords[coords.length - 1]
  const line = coords.map(([x, y]) => `L${x.toFixed(1)} ${y.toFixed(1)}`).join(' ')
  return `M${first[0].toFixed(1)} 42 ${line} L${last[0].toFixed(1)} 42 Z`
})
</script>

<style scoped>
.summary-card.is-interactive {
  cursor: pointer;
}
.summary-card.is-active-filter {
  border-color: var(--down-border);
  box-shadow: inset 0 0 0 1px var(--down-border), var(--shadow-sm);
}
.label-with-icon {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.sum-icon {
  width: 13px;
  height: 13px;
  opacity: 0.72;
  flex-shrink: 0;
}
.summary-badge {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--muted-foreground);
}
.summary-traffic {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.traffic-primary {
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.25;
}
.traffic-secondary {
  font-size: 13px;
  font-weight: 500;
  color: var(--muted-foreground);
  line-height: 1.25;
}
.live-speed-pair {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--foreground);
}
.muted-speed {
  font-weight: 500;
  color: var(--muted-foreground);
}
.sparkline-wrap {
  margin-top: 6px;
  height: 40px;
  width: 100%;
}
.sparkline-svg {
  width: 100%;
  height: 100%;
  display: block;
}
</style>
