<template>
  <section class="summary-grid" aria-label="Cluster Summary">
    <!-- 1. Nodes (uses /api/servers stats directly) -->
    <div class="summary-card">
      <div class="summary-label">
        <span>{{ lang === 'zh' ? '节点' : 'Nodes' }}</span>
        <span class="status-dot" :class="offlineCount === 0 ? 'online' : 'offline'"></span>
      </div>
      <div class="summary-value tnum">{{ onlineCount }} / {{ totalCount }}</div>
      <div class="summary-sub">
        <template v-if="offlineCount === 0">{{ lang === 'zh' ? '全部在线' : 'All online' }}</template>
        <template v-else>{{ lang === 'zh' ? `${offlineCount} 台离线` : `${offlineCount} offline` }}</template>
      </div>
    </div>

    <!-- 2. Busiest Node -->
    <div class="summary-card">
      <div class="summary-label">
        <span>{{ lang === 'zh' ? '最忙节点' : 'Busiest Node' }}</span>
      </div>
      <div class="summary-value tnum">{{ busiest ? `${busiest.cpu.toFixed(1)}%` : '-' }}</div>
      <div class="summary-sub">{{ busiest ? busiest.name : (lang === 'zh' ? '暂无在线节点' : 'No active node') }}</div>
    </div>

    <!-- 3. Total Traffic -->
    <div class="summary-card">
      <div class="summary-label">
        <span>{{ lang === 'zh' ? '累计流量' : 'Total Traffic' }}</span>
      </div>
      <div class="summary-value tnum" style="font-size: 16px;">
        <div>↓ {{ formatBytes(totalRx) }}</div>
        <div style="color: var(--muted-foreground); font-size: 14px; font-weight: 500;">↑ {{ formatBytes(totalTx) }}</div>
      </div>
    </div>

    <!-- 4. Live Network Speed + Sparkline -->
    <div class="summary-card">
      <div class="summary-label">
        <span>{{ lang === 'zh' ? '实时网速' : 'Live Network' }}</span>
        <span class="tnum" style="font-size: 11px;">↓ {{ formatSpeed(totalInSpeed) }} · ↑ {{ formatSpeed(totalOutSpeed) }}</span>
      </div>
      <div class="sparkline-wrap">
        <svg viewBox="0 0 220 42" preserveAspectRatio="none" class="sparkline-svg">
          <polyline v-if="rxPoints" :points="rxPoints" fill="none" stroke="var(--chart-1)" stroke-width="1.6" />
          <polyline v-if="txPoints" :points="txPoints" fill="none" stroke="var(--chart-4)" stroke-width="1.3" stroke-dasharray="3 2" />
        </svg>
      </div>
    </div>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { formatBytes, formatSpeed, isServerOnline, toNum } from '../utils/format.js'

const props = defineProps({
  servers: { type: Array, default: () => [] },
  stats: { type: Object, default: null },
  speedHistory: { type: Array, default: () => [] },
  now: { type: Number, default: 0 },
  lang: { type: String, default: 'zh' }
})

const effectiveNow = computed(() => props.now || Date.now())

const totalCount = computed(() => props.stats ? toNum(props.stats.total, props.servers.length) : props.servers.length)
const onlineCount = computed(() => props.stats ? toNum(props.stats.online, 0) : props.servers.filter((s) => isServerOnline(s, effectiveNow.value)).length)
const offlineCount = computed(() => props.stats ? toNum(props.stats.offline, Math.max(0, totalCount.value - onlineCount.value)) : Math.max(0, totalCount.value - onlineCount.value))

const busiest = computed(() => {
  let maxNode = null
  for (const s of props.servers) {
    if (!isServerOnline(s, effectiveNow.value)) continue
    const c = toNum(s.cpu, 0)
    if (!maxNode || c > maxNode.cpu) {
      maxNode = { name: s.name || s.id, cpu: c }
    }
  }
  return maxNode
})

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

function buildPoints(series, maxVal) {
  if (series.length < 2) return ''
  const w = 220
  const h = 38
  const safeMax = Math.max(maxVal, 1024)
  return series
    .map((v, i) => {
      const x = (i / (series.length - 1)) * w
      const y = h - Math.min(1, v / safeMax) * (h - 4) + 2
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

const maxHist = computed(() => {
  let m = 1024
  for (const p of props.speedHistory) {
    if (p.rx > m) m = p.rx
    if (p.tx > m) m = p.tx
  }
  return m
})

const rxPoints = computed(() => buildPoints(props.speedHistory.map((p) => p.rx), maxHist.value))
const txPoints = computed(() => buildPoints(props.speedHistory.map((p) => p.tx), maxHist.value))
</script>

<style scoped>
.sparkline-wrap {
  margin-top: 8px;
  height: 42px;
  width: 100%;
}
.sparkline-svg {
  width: 100%;
  height: 100%;
  display: block;
}
</style>
