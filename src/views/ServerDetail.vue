<template>
  <main class="container detail-page">
    <div class="detail-topbar">
      <button class="btn back-btn" @click="$router.push('/')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="19" y1="12" x2="5" y2="12" />
          <polyline points="12 19 5 12 12 5" />
        </svg>
        <span>{{ lang === 'zh' ? '返回节点列表' : 'Back to Nodes' }}</span>
      </button>

      <GlassSegments class="range-scroll tnum" :model-value="selectedHours" :options="rangeOptions"
        :label="lang === 'zh' ? '时间范围' : 'Time range'" @update:model-value="switchRange" />
    </div>

    <div v-if="errorMsg" class="banner error">
      <span>{{ errorMsg }}</span>
      <button class="btn" @click="retryFailed">{{ lang === 'zh' ? '重试' : 'Retry' }}</button>
    </div>

    <div v-if="wsConfigWarning" class="banner">
      <span>{{ wsConfigWarning }}</span>
      <button class="btn" @click="retrySecondaryWsConfig">{{ lang === 'zh' ? '重试副站配置' : 'Retry Site Config' }}</button>
    </div>

    <div v-if="wsTimedOut && server" class="banner">
      <span>{{ lang === 'zh' ? '详情页实时推送已超时暂停，是否继续？' : 'Real-time updates paused after timeout. Resume?' }}</span>
      <button class="btn btn-primary" @click="resumeWs">{{ lang === 'zh' ? '继续' : 'Resume' }}</button>
    </div>

    <template v-if="server">
      <!-- Node Header Card -->
      <section class="panel detail-hero">
        <div class="hero-top">
          <div class="hero-identity">
            <img
              v-if="countryCode && !flagBroken"
              :src="`/flags/${countryCode}.svg`"
              :alt="countryCode"
              class="hero-flag"
              @error="flagBroken = true"
            />
            <img
              v-if="!osBroken"
              :src="`/os-icons/${osIcon}`"
              alt=""
              class="hero-os-icon"
              @error="osBroken = true"
            />
            <h1 class="hero-title">{{ server.name || server.id }}</h1>
            <span v-if="String(server.is_hidden) === '1'" class="pill">{{ lang === 'zh' ? '隐藏' : 'Hidden' }}</span>
            <span class="pill tnum">
              <span class="status-dot" :class="online ? 'online' : 'offline'"></span>
              <span>{{ online ? formatUptime(server.boot_time, lang) : (lang === 'zh' ? '离线' : 'Offline') }}</span>
            </span>
            <span v-if="serverGroup" class="pill">{{ serverGroup }}</span>
            <span v-for="tag in serverTags" :key="tag" class="pill tag-pill">{{ tag }}</span>
          </div>

          <div class="hero-badges">
            <span v-if="String(server.ip_v4) === '1'" class="pill">IPv4</span>
            <span v-if="String(server.ip_v6) === '1'" class="pill">IPv6</span>
            <span v-if="priceText" class="pill tnum">{{ priceText }}</span>
            <span v-if="expiryText" class="pill tnum">{{ expiryText }}</span>
            <span v-if="String(server.auto_renewal) === '1'" class="pill">{{ lang === 'zh' ? '自动续费' : 'Auto-Renew' }}</span>
            <span v-if="server.agent_version" class="pill tnum">Agent {{ server.agent_version }}</span>
            <span
              v-if="hasAgentUpdate"
              class="pill agent-update-pill tnum"
              :title="lang === 'zh' ? `发现新版 Agent ${sysConfig.last_agent_version}` : `New Agent ${sysConfig.last_agent_version} available`"
            >
              {{ lang === 'zh' ? `可升级 ${sysConfig.last_agent_version}` : `Update ${sysConfig.last_agent_version}` }}
            </span>
          </div>
        </div>

        <div class="spec-grid tnum">
          <div class="spec-cell">
            <span class="spec-k">OS</span>
            <span class="spec-v">{{ server.os || '-' }} ({{ server.arch || '-' }})</span>
          </div>
          <div class="spec-cell">
            <span class="spec-k">Kernel</span>
            <span class="spec-v">{{ server.kernel_version || '-' }}</span>
          </div>
          <div class="spec-cell">
            <span class="spec-k">CPU</span>
            <span class="spec-v">{{ server.cpu_info || '-' }} ({{ server.cpu_cores || '-' }}C)</span>
          </div>
          <div class="spec-cell">
            <span class="spec-k">Load</span>
            <span class="spec-v">{{ server.load_avg || '-' }}</span>
          </div>
          <div class="spec-cell">
            <span class="spec-k">{{ lang === 'zh' ? '进程 / 连接' : 'Proc / Conn' }}</span>
            <span class="spec-v">{{ server.processes ?? '-' }} / TCP {{ server.tcp_conn ?? '-' }} · UDP {{ server.udp_conn ?? '-' }}</span>
          </div>
          <div class="spec-cell">
            <span class="spec-k">{{ lang === 'zh' ? '实时网速' : 'Live Net' }}</span>
            <span class="spec-v">↓ {{ formatSpeed(online ? server.net_in_speed : 0) }} · ↑ {{ formatSpeed(online ? server.net_out_speed : 0) }}</span>
          </div>
          <div v-if="showTraffic" class="spec-cell">
            <span class="spec-k">{{ lang === 'zh' ? '累计流量' : 'Total Traffic' }}</span>
            <span class="spec-v">↓ {{ formatBytes(server.net_rx) }} · ↑ {{ formatBytes(server.net_tx) }}</span>
          </div>
        </div>
      </section>

      <!-- Current Meters (Keep .summary-grid class for test compatibility) -->
      <section class="summary-grid detail-meters">
        <div class="panel meter-panel">
          <MeterBar :label="'CPU'" :value="toNum(server.cpu, 0)" :sub="server.load_avg || ''" />
        </div>
        <div class="panel meter-panel">
          <MeterBar :label="lang === 'zh' ? '内存' : 'RAM'" :value="pct(server.ram_used, server.ram_total)" :sub="`${formatMB(server.ram_used)} / ${formatMB(server.ram_total)}`" />
        </div>
        <div class="panel meter-panel">
          <MeterBar :label="lang === 'zh' ? '硬盘' : 'Disk'" :value="pct(server.disk_used, server.disk_total)" :sub="`${formatMB(server.disk_used)} / ${formatMB(server.disk_total)}`" />
        </div>
        <div class="panel meter-panel">
          <MeterBar :label="'Swap'" :value="pct(server.swap_used, server.swap_total)" :sub="`${formatMB(server.swap_used)} / ${formatMB(server.swap_total)}`" />
        </div>
      </section>

      <!-- Monthly Traffic Progress Panel (when show_tf enabled and quota/usage present) -->
      <section v-if="showTraffic && monthlyTrafficInfo" class="panel section-block">
        <div class="section-head">
          <div class="section-title-group">
            <span class="section-title">{{ lang === 'zh' ? '月度流量配额' : 'Monthly Traffic' }}</span>
            <span class="pill">{{ monthlyTrafficInfo.calcLabel }}</span>
            <span v-if="monthlyTrafficInfo.resetLabel" class="pill tnum">{{ monthlyTrafficInfo.resetLabel }}</span>
          </div>
          <div class="traffic-breakdown tnum">
            <span>↓ {{ formatBytes(server.net_rx_monthly) }}</span>
            <span>↑ {{ formatBytes(server.net_tx_monthly) }}</span>
          </div>
        </div>
        <MeterBar
          :label="lang === 'zh' ? '当月已用' : 'Monthly Usage'"
          :value="monthlyTrafficInfo.pct"
          :placeholder="monthlyTrafficInfo.placeholder"
          :sub="monthlyTrafficInfo.sub"
        />
      </section>

      <!-- GPU Real-Time Cards (only when gpu_info is present) -->
      <section v-if="gpuList.length > 0" class="panel section-block">
        <div class="section-head">
          <span class="section-title">GPU</span>
          <span class="pill tnum">{{ gpuList.length }} {{ lang === 'zh' ? '张设备' : (gpuList.length > 1 ? 'GPUs' : 'GPU') }}</span>
        </div>
        <div class="metrics-2x2">
          <MeterBar
            v-for="g in gpuList"
            :key="g.key"
            :label="g.name"
            :value="g.value"
            :sub="`ID: ${g.id}`"
          />
        </div>
      </section>

      <!-- Live Latency & Packet Loss Snapshot (zero extra API calls) -->
      <section v-if="liveProbeItems.length > 0" class="panel section-block">
        <div class="section-head">
          <span class="section-title">{{ lang === 'zh' ? '实时探针快照' : 'Live Probe Snapshot' }}</span>
          <span class="section-hint">{{ lang === 'zh' ? '随实时推送同步' : 'Synced via live WS' }}</span>
        </div>
        <div class="probe-grid tnum">
          <div v-for="item in liveProbeItems" :key="item.key" class="probe-card">
            <span class="probe-label">{{ item.label }}</span>
            <div class="probe-metrics">
              <strong v-if="item.ping" class="probe-ping" :class="{ timeout: item.ping.state === 'timeout' }">
                {{ item.ping.text }}
              </strong>
              <span v-if="item.loss" class="probe-loss" :class="{ timeout: item.loss.state === 'timeout' }">
                {{ item.loss.text }}
              </span>
            </div>
          </div>
        </div>
      </section>

      <!-- History Charts (Reuses /api/history/all exclusively; live values decoupled via :latest-map) -->
      <div class="charts-grid">
        <LineChart
          :title="lang === 'zh' ? 'CPU 与内存历史' : 'CPU & Memory History'"
          :timestamps="timestamps"
          :series="cpuRamSeries"
          :latest-map="cpuRamLatest"
          unit="%"
          unit-mode="percent"
          :fixed-max="100"
          :show-stats="themeOptions.chartShowStats"
          :area-fill="themeOptions.chartAreaFill"
          :lang="lang"
          :empty-text="historyLoading ? (lang === 'zh' ? '加载中...' : 'Loading...') : (lang === 'zh' ? '暂无历史数据' : 'No history data')"
        />

        <LineChart
          :title="lang === 'zh' ? '网络速率历史' : 'Network Speed History'"
          :timestamps="timestamps"
          :series="netSeries"
          :latest-map="netLatest"
          unit="B/s"
          unit-mode="bytesSpeed"
          :show-stats="themeOptions.chartShowStats"
          :area-fill="themeOptions.chartAreaFill"
          :lang="lang"
          :empty-text="historyLoading ? (lang === 'zh' ? '加载中...' : 'Loading...') : (lang === 'zh' ? '暂无网络历史' : 'No network history')"
        />

        <LineChart
          v-if="pingSeries.length > 0"
          :title="lang === 'zh' ? '延迟追踪 (ms)' : 'Latency History (ms)'"
          :timestamps="timestamps"
          :series="pingSeries"
          :latest-map="pingLatest"
          unit="ms"
          unit-mode="ms"
          :null-label="lang === 'zh' ? '超时' : 'Timeout'"
          :show-stats="themeOptions.chartShowStats"
          :area-fill="themeOptions.chartAreaFill"
          :lang="lang"
          :empty-text="lang === 'zh' ? '暂无延迟数据' : 'No latency data'"
        />

        <LineChart
          v-if="lossSeries.length > 0"
          :title="lang === 'zh' ? '丢包率 (%)' : 'Packet Loss (%)'"
          :timestamps="timestamps"
          :series="lossSeries"
          :latest-map="lossLatest"
          unit="%"
          unit-mode="percent"
          :fixed-max="100"
          :null-label="lang === 'zh' ? '超时' : 'Timeout'"
          :show-stats="themeOptions.chartShowStats"
          :area-fill="themeOptions.chartAreaFill"
          :lang="lang"
          :empty-text="lang === 'zh' ? '暂无丢包数据' : 'No loss data'"
        />

        <!-- Disk IO Chart with 6-metric bar & 4-mode independent unit toggle: ONLY rendered when history disk object exists -->
        <LineChart
          v-if="hasDiskIo"
          :title="diskChartTitle"
          :timestamps="timestamps"
          :series="diskIoSeries"
          :latest-map="diskLatest"
          :unit="diskChartUnit"
          :unit-mode="diskChartUnitMode"
          :fixed-max="diskChartFixedMax"
          :show-stats="themeOptions.chartShowStats"
          :area-fill="themeOptions.chartAreaFill"
          :lang="lang"
          :empty-text="lang === 'zh' ? '暂无磁盘 IO 数据' : 'No Disk IO data'"
        >
          <template #header-extra>
            <GlassSegments class="disk-mode-tabs" button-class="disk-tab" v-model="diskChartMode"
              :label="lang === 'zh' ? '磁盘指标' : 'Disk metric'" :options="[
                { value: 'throughput', label: lang === 'zh' ? '吞吐' : 'Throughput' },
                { value: 'iops', label: 'IOPS' },
                { value: 'util', label: lang === 'zh' ? '利用率' : 'Util' },
                { value: 'await', label: lang === 'zh' ? '延迟' : 'Await' }
              ]" />
          </template>
          <template v-if="liveDiskStats" #sub-header>
            <div class="disk-metrics-bar tnum">
              <div class="disk-chip">
                <span>Read</span>
                <b>{{ formatSpeed(liveDiskStats.read_bps) }}</b>
              </div>
              <div class="disk-chip">
                <span>Write</span>
                <b>{{ formatSpeed(liveDiskStats.write_bps) }}</b>
              </div>
              <div class="disk-chip">
                <span>Read IOPS</span>
                <b>{{ formatCompactNumber(liveDiskStats.read_iops) }}</b>
              </div>
              <div class="disk-chip">
                <span>Write IOPS</span>
                <b>{{ formatCompactNumber(liveDiskStats.write_iops) }}</b>
              </div>
              <div class="disk-chip">
                <span>Await</span>
                <b>{{ formatDiskMs(liveDiskStats.await_ms) }}</b>
              </div>
              <div class="disk-chip">
                <span>Util</span>
                <b>{{ formatDiskPct(liveDiskStats.util) }}</b>
              </div>
            </div>
          </template>
        </LineChart>

        <!-- GPU History Chart (auto-rendered when historyRows contain gpu_info) -->
        <LineChart
          v-if="gpuHistorySeries.length > 0"
          :title="lang === 'zh' ? 'GPU 利用率历史 (%)' : 'GPU Utilization History (%)'"
          :timestamps="timestamps"
          :series="gpuHistorySeries"
          :latest-map="gpuLatest"
          unit="%"
          unit-mode="percent"
          :fixed-max="100"
          :show-stats="themeOptions.chartShowStats"
          :area-fill="themeOptions.chartAreaFill"
          :lang="lang"
          :empty-text="lang === 'zh' ? '暂无 GPU 历史数据' : 'No GPU history data'"
        />
      </div>
    </template>

    <!-- Equal-height cold-start detail skeleton (zero blank jump) -->
    <template v-else-if="initialLoading && !errorMsg">
      <section class="panel detail-hero detail-skel" aria-hidden="true">
        <div class="skel-bar" style="height: 22px; width: 34%;"></div>
        <div class="skel-bar" style="height: 14px; width: 68%; margin-top: 16px;"></div>
        <div class="skel-bar" style="height: 14px; width: 52%; margin-top: 10px;"></div>
      </section>
      <section class="summary-grid detail-meters" aria-hidden="true">
        <div v-for="i in 4" :key="i" class="panel meter-panel detail-skel" style="min-height: 76px;"></div>
      </section>
      <div class="charts-grid" aria-hidden="true">
        <div v-for="i in 2" :key="i" class="panel detail-skel" style="min-height: 240px;"></div>
      </div>
    </template>
  </main>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import MeterBar from '../components/MeterBar.vue'
import LineChart from '../components/LineChart.vue'
import GlassSegments from '../components/GlassSegments.vue'
import { clearSiteConfigError, fetchServerDetail, fetchServerHistory, getBaseRevocationGen, getCachedServerById, getSiteConfig, loadConfigOnce, loadSiteConfigOnce, revokedBaseEvent, syncCachedServer } from '../utils/api.js'
import { getPrimaryApiBase, resolveTrustedApiBase } from '../utils/config.js'
import { clearWsTimedOut, getApiBaseKey, getAuthGeneration, isWsTimedOut, markWsHiddenWhileTimedOut, wasWsHiddenWhileTimedOut } from '../utils/http.js'
import { CFSMWebSocketClient } from '../utils/ws.js'
import { createIncrementalMetricsMerger, isValidDiskIo } from '../utils/metrics.js'
import {
  formatBillingPrice,
  formatBytes,
  formatCompactNumber,
  formatExpiry,
  formatMB,
  formatSpeed,
  formatTrafficCalcType,
  formatUptime,
  getCountryCode,
  getOsIconFile,
  getPingChannels,
  getTrafficUsageBytes,
  isNewerVersion,
  isServerOnline,
  parseProbeMetric,
  parseServerTags,
  parseTrafficLimitBytes,
  pct,
  toNum
} from '../utils/format.js'
import {
  getRuntimeSysConfig,
  lang,
  mergeRuntimeSysConfig,
  setSiteSysConfigs,
  setWsLiveState,
  sysConfig,
  themeOptions
} from '../composables/useTheme.js'

const route = useRoute()
const serverId = computed(() => String(route.params.id || ''))
const apiBase = computed(() => resolveTrustedApiBase(route.query.base))
const effectiveSysConfig = computed(() => getRuntimeSysConfig(apiBase.value))

const server = ref(null)
const initialLoading = ref(true)
const historyRows = ref([])
const historyLoading = ref(false)
const errorMsg = ref('')
const wsConfigWarning = ref('')
const selectedHours = ref(0.167) // Default 10 minutes per Rule 5
const wsTimedOut = ref(false)
const flagBroken = ref(false)
const osBroken = ref(false)
const nowTick = ref(Date.now())
const diskChartMode = ref('throughput') // 'throughput' | 'iops' | 'util' | 'await'

const configFailed = ref(false)
const detailFailed = ref(false)
const historyFailed = ref(false)
const metricsMerger = createIncrementalMetricsMerger()

let wsClient = null
let clockTimer = null
let wsCommitTimer = null
let pendingWsServer = null
let lastWsCommitAt = 0
const DETAIL_WS_THROTTLE_MS = 300
let isUnmounted = false
let routeVersion = 0
let detailVersion = 0
let historySeq = 0
let wsConnectVersion = 0
let configResolvedForRoute = false
let inFlightInitial = null
let inFlightRefresh = null

const rangeOptions = [
  { value: 0.167, label: '10m' },
  { value: 0.5, label: '30m' },
  { value: 1, label: '1h' },
  { value: 6, label: '6h' },
  { value: 12, label: '12h' },
  { value: 24, label: '24h' },
  { value: 48, label: '48h' },
  { value: 96, label: '96h' },
  { value: 168, label: '7d' }
]

const online = computed(() => isServerOnline(server.value, nowTick.value))
const countryCode = computed(() => getCountryCode(server.value))
const osIcon = computed(() => getOsIconFile(server.value?.os))
const serverGroup = computed(() => String(server.value?.server_group || server.value?.group || '').trim())
const serverTags = computed(() => parseServerTags(server.value?.tags))
const showTraffic = computed(() => effectiveSysConfig.value.show_tf !== false && effectiveSysConfig.value.show_tf !== 'false')

const hasAgentUpdate = computed(() => {
  return (
    sysConfig.authorization === true &&
    Boolean(server.value?.agent_version) &&
    isNewerVersion(sysConfig.last_agent_version, server.value?.agent_version)
  )
})

watch(countryCode, () => {
  flagBroken.value = false
})

watch(osIcon, () => {
  osBroken.value = false
})

const priceText = computed(() => {
  if (effectiveSysConfig.value.show_price === false || effectiveSysConfig.value.show_price === 'false') return ''
  return formatBillingPrice(server.value, lang.value)
})
const expiryText = computed(() => {
  if (effectiveSysConfig.value.show_expire === false || effectiveSysConfig.value.show_expire === 'false') return ''
  return formatExpiry(
    server.value?.expire_date || server.value?.expiry_date,
    lang.value,
    server.value?.billing_cycle,
    server.value?.auto_renewal
  )
})

const monthlyTrafficInfo = computed(() => {
  const s = server.value
  if (!s) return null
  const limitBytes = toNum(s.traffic_limit_bytes, 0) || parseTrafficLimitBytes(s.traffic_limit)
  const usedBytes = getTrafficUsageBytes(s)
  if (limitBytes <= 0 && usedBytes <= 0) return null

  const resetDayNum = toNum(s.reset_day, 0)
  const resetLabel = resetDayNum >= 1 && resetDayNum <= 31
    ? (lang.value === 'zh' ? `每月 ${Math.round(resetDayNum)} 日重置` : `Resets day ${Math.round(resetDayNum)}`)
    : ''

  return {
    pct: limitBytes > 0 ? pct(usedBytes, limitBytes) : null,
    placeholder: limitBytes > 0 ? '-' : '∞',
    sub: limitBytes > 0
      ? `${formatBytes(usedBytes)} / ${formatBytes(limitBytes)}`
      : `${formatBytes(usedBytes)} / ∞`,
    calcLabel: formatTrafficCalcType(s.traffic_calc_type, lang.value),
    resetLabel
  }
})

function parseOptionalFiniteNumber(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null
  const n = Number(typeof val === 'string' ? val.trim() : val)
  return Number.isFinite(n) ? n : null
}

const gpuList = computed(() => {
  const g = server.value?.gpu_info
  let raw = []
  if (Array.isArray(g)) {
    raw = g
  } else if (typeof g === 'string' && g.trim()) {
    try {
      const parsed = JSON.parse(g)
      raw = Array.isArray(parsed) ? parsed : []
    } catch {
      raw = []
    }
  }
  const normalized = []
  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return
    const id = item.id ?? idx
    normalized.push({
      key: `gpu-${id}-${idx}`,
      id,
      name: item.name || `GPU ${id}`,
      value: parseOptionalFiniteNumber(item.info)
    })
  })
  return normalized
})

const liveProbeItems = computed(() => {
  const s = server.value
  if (!s) return []
  const channels = getPingChannels(effectiveSysConfig.value, s)
  const items = []
  for (const ch of channels) {
    const ping = parseProbeMetric(s[ch.pingKey], 'ms', lang.value)
    const loss = parseProbeMetric(s[ch.lossKey], '%', lang.value)
    if (ping !== null || loss !== null) {
      items.push({
        key: ch.key,
        label: ch.label,
        ping,
        loss
      })
    }
  }
  return items
})

const timestamps = computed(() => historyRows.value.map((r) => r.timestamp || r.ts || 0))
const ramTotal = computed(() => toNum(server.value?.ram_total, 0))

const serverNodeNames = computed(() => {
  const s = server.value
  return JSON.stringify([s?.node_1_name || '', s?.node_2_name || '', s?.node_3_name || '', s?.node_4_name || ''])
})

const probeChannels = computed(() => {
  const [n1, n2, n3, n4] = JSON.parse(serverNodeNames.value)
  const hasAny = Boolean(n1 || n2 || n3 || n4)
  return getPingChannels(effectiveSysConfig.value, hasAny ? {
    node_1_name: n1,
    node_2_name: n2,
    node_3_name: n3,
    node_4_name: n4
  } : null)
})

const livePingConfiguredMask = computed(() => {
  const s = server.value
  if (!s) return ''
  return probeChannels.value
    .filter((ch) => parseProbeMetric(s[ch.pingKey], 'ms', lang.value) !== null)
    .map((ch) => ch.pingKey)
    .join(',')
})

const liveLossConfiguredMask = computed(() => {
  const s = server.value
  if (!s) return ''
  return probeChannels.value
    .filter((ch) => parseProbeMetric(s[ch.lossKey], '%', lang.value) !== null)
    .map((ch) => ch.lossKey)
    .join(',')
})

// History series depend ONLY on [historyRows, lang, effectiveSysConfig, ramTotal, diskChartMode]
// so live WS ticks never trigger history array/SVG recomputation.
const cpuRamSeries = computed(() => {
  const total = ramTotal.value
  const cpuVals = historyRows.value.map((r) => (r.cpu !== undefined && r.cpu !== null ? toNum(r.cpu, null) : null))
  const ramVals = historyRows.value.map((r) => {
    if (r.ram_used === undefined || r.ram_used === null || total <= 0) return null
    return (toNum(r.ram_used, 0) / total) * 100
  })
  return [
    { key: 'cpu', label: 'CPU', values: cpuVals },
    { key: 'ram', label: lang.value === 'zh' ? '内存' : 'RAM', values: ramVals }
  ]
})

const cpuRamLatest = computed(() => {
  const s = server.value
  if (!s) return {}
  const ramPctVal = pct(s.ram_used, ramTotal.value)
  return {
    cpu: `${toNum(s.cpu, 0).toFixed(1)}%`,
    ram: ramPctVal !== null ? `${ramPctVal.toFixed(1)}%` : ''
  }
})

const netSeries = computed(() => {
  const rxVals = historyRows.value.map((r) => (r.net_in_speed !== undefined && r.net_in_speed !== null ? toNum(r.net_in_speed, 0) : null))
  const txVals = historyRows.value.map((r) => (r.net_out_speed !== undefined && r.net_out_speed !== null ? toNum(r.net_out_speed, 0) : null))
  return [
    { key: 'rx', label: lang.value === 'zh' ? '下载' : 'RX', values: rxVals },
    { key: 'tx', label: lang.value === 'zh' ? '上传' : 'TX', values: txVals }
  ]
})

const netLatest = computed(() => {
  const s = server.value
  if (!s) return {}
  return {
    rx: formatSpeed(online.value ? s.net_in_speed : 0),
    tx: formatSpeed(online.value ? s.net_out_speed : 0)
  }
})

// 3-state ping/loss series strictly from /api/history/all rows:
// undefined = unconfigured/disabled, null = explicit timeout, number = measured value (including 0)
const pingSeries = computed(() => {
  const liveSet = new Set(livePingConfiguredMask.value ? livePingConfiguredMask.value.split(',') : [])
  const out = []
  for (const ch of probeChannels.value) {
    let configured = liveSet.has(ch.pingKey)
    const vals = historyRows.value.map((r) => {
      const parsed = parseProbeMetric(r[ch.pingKey], 'ms', lang.value)
      if (parsed === null) return undefined
      configured = true
      return parsed.state === 'timeout' ? null : parsed.value
    })
    if (configured) {
      out.push({ key: ch.pingKey, label: ch.label, values: vals })
    }
  }
  return out
})

const pingLatest = computed(() => {
  const s = server.value
  if (!s) return {}
  const map = {}
  for (const ch of probeChannels.value) {
    const live = parseProbeMetric(s[ch.pingKey], 'ms', lang.value)
    if (live) map[ch.pingKey] = live.text
  }
  return map
})

const lossSeries = computed(() => {
  const liveSet = new Set(liveLossConfiguredMask.value ? liveLossConfiguredMask.value.split(',') : [])
  const out = []
  for (const ch of probeChannels.value) {
    let configured = liveSet.has(ch.lossKey)
    const vals = historyRows.value.map((r) => {
      const parsed = parseProbeMetric(r[ch.lossKey], '%', lang.value)
      if (parsed === null) return undefined
      configured = true
      return parsed.state === 'timeout' ? null : parsed.value
    })
    if (configured) {
      out.push({ key: ch.lossKey, label: ch.label, values: vals })
    }
  }
  return out
})

const lossLatest = computed(() => {
  const s = server.value
  if (!s) return {}
  const map = {}
  for (const ch of probeChannels.value) {
    const live = parseProbeMetric(s[ch.lossKey], '%', lang.value)
    if (live) map[ch.lossKey] = live.text
  }
  return map
})

const hasDiskIo = computed(() => {
  return historyRows.value.some((r) => isValidDiskIo(r.disk))
})

const liveDiskStats = computed(() => {
  return isValidDiskIo(server.value?.disk) ? server.value.disk : null
})

function formatDiskMs(val) {
  const n = parseOptionalFiniteNumber(val)
  if (n === null) return '-'
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ms`
}

function formatDiskPct(val) {
  const n = parseOptionalFiniteNumber(val)
  if (n === null) return '-'
  return `${n % 1 === 0 ? Math.round(n) : n.toFixed(1)}%`
}

const diskChartTitle = computed(() => {
  const zh = lang.value === 'zh'
  if (diskChartMode.value === 'iops') return zh ? '磁盘 IOPS' : 'Disk IOPS'
  if (diskChartMode.value === 'util') return zh ? '磁盘利用率 (%)' : 'Disk Utilization (%)'
  if (diskChartMode.value === 'await') return zh ? '磁盘等待延迟 (ms)' : 'Disk Await Latency (ms)'
  return zh ? '磁盘 IO 吞吐' : 'Disk IO Throughput'
})

const diskChartUnit = computed(() => {
  if (diskChartMode.value === 'throughput') return 'B/s'
  if (diskChartMode.value === 'iops') return 'IOPS'
  if (diskChartMode.value === 'util') return '%'
  return 'ms'
})

const diskChartUnitMode = computed(() => {
  if (diskChartMode.value === 'throughput') return 'bytesSpeed'
  if (diskChartMode.value === 'iops') return 'iops'
  if (diskChartMode.value === 'util') return 'percent'
  return 'ms'
})

const diskChartFixedMax = computed(() => {
  return diskChartMode.value === 'util' ? 100 : null
})

const diskIoSeries = computed(() => {
  if (diskChartMode.value === 'iops') {
    const readIops = historyRows.value.map((r) => parseOptionalFiniteNumber(r.disk?.read_iops))
    const writeIops = historyRows.value.map((r) => parseOptionalFiniteNumber(r.disk?.write_iops))
    return [
      { key: 'read_iops', label: lang.value === 'zh' ? '读 IOPS' : 'Read IOPS', values: readIops },
      { key: 'write_iops', label: lang.value === 'zh' ? '写 IOPS' : 'Write IOPS', values: writeIops }
    ]
  }
  if (diskChartMode.value === 'util') {
    const utilVals = historyRows.value.map((r) => parseOptionalFiniteNumber(r.disk?.util))
    return [
      { key: 'util', label: lang.value === 'zh' ? '利用率' : 'Util', values: utilVals }
    ]
  }
  if (diskChartMode.value === 'await') {
    const awaitVals = historyRows.value.map((r) => parseOptionalFiniteNumber(r.disk?.await_ms))
    return [
      { key: 'await_ms', label: lang.value === 'zh' ? '等待延迟' : 'Await', values: awaitVals }
    ]
  }
  const readVals = historyRows.value.map((r) => parseOptionalFiniteNumber(r.disk?.read_bps))
  const writeVals = historyRows.value.map((r) => parseOptionalFiniteNumber(r.disk?.write_bps))
  return [
    { key: 'read', label: lang.value === 'zh' ? '读取' : 'Read', values: readVals },
    { key: 'write', label: lang.value === 'zh' ? '写入' : 'Write', values: writeVals }
  ]
})

const diskLatest = computed(() => {
  const liveDisk = liveDiskStats.value
  if (!liveDisk) return {}
  const liveRead = parseOptionalFiniteNumber(liveDisk.read_bps)
  const liveWrite = parseOptionalFiniteNumber(liveDisk.write_bps)
  const liveUtil = parseOptionalFiniteNumber(liveDisk.util)
  const liveAwait = parseOptionalFiniteNumber(liveDisk.await_ms)
  return {
    read: liveRead !== null ? formatSpeed(liveRead) : '',
    write: liveWrite !== null ? formatSpeed(liveWrite) : '',
    read_iops: formatCompactNumber(liveDisk.read_iops),
    write_iops: formatCompactNumber(liveDisk.write_iops),
    util: liveUtil !== null ? formatDiskPct(liveUtil) : '',
    await_ms: liveAwait !== null ? formatDiskMs(liveAwait) : ''
  }
})

const gpuHistorySeries = computed(() => {
  const gpuMap = new Map()
  historyRows.value.forEach((row) => {
    if (!Array.isArray(row.gpu_info)) return
    row.gpu_info.forEach((g, idx) => {
      if (!g || typeof g !== 'object' || Array.isArray(g)) return
      const key = `gpu-${g.id ?? idx}`
      if (!gpuMap.has(key)) {
        gpuMap.set(key, { key, id: g.id ?? idx, label: g.name || `GPU ${g.id ?? idx}` })
      }
    })
  })
  if (gpuMap.size === 0) return []

  const out = []
  for (const meta of gpuMap.values()) {
    const vals = historyRows.value.map((row) => {
      if (!Array.isArray(row.gpu_info)) return null
      const hit = row.gpu_info.find((g, idx) => g && typeof g === 'object' && !Array.isArray(g) && `gpu-${g.id ?? idx}` === meta.key)
      return parseOptionalFiniteNumber(hit?.info)
    })
    if (vals.some((v) => typeof v === 'number' && Number.isFinite(v))) {
      out.push({
        key: meta.key,
        label: meta.label,
        values: vals
      })
    }
  }
  return out
})

const gpuLatest = computed(() => {
  const map = {}
  for (const g of gpuList.value) {
    if (g.value !== null) {
      map[`gpu-${g.id}`] = `${g.value.toFixed(1)}%`
    }
  }
  return map
})

function formatApiError(err, hours = selectedHours.value) {
  if (!err || err.redirecting) return ''
  if (err.status === 409 && err.messageKey === 'databaseUpgradeRequired') {
    return lang.value === 'zh'
      ? '数据库需要升级，请管理员前往 /admin#/admin 执行数据库升级。'
      : 'Database upgrade required. Please sign in at /admin#/admin to upgrade the database.'
  }
  if (err.status === 409 && err.messageKey === 'historyPartitionNotAssigned') {
    return lang.value === 'zh'
      ? '该节点尚未分配历史数据分区，暂无法查询历史数据。'
      : 'History partition has not been assigned for this server yet.'
  }
  if (err.status === 401 && hours > 24) {
    return lang.value === 'zh'
      ? '查看超过 24 小时的历史数据需要登录管理员账号。'
      : 'Sign in as admin to view history beyond 24 hours.'
  }
  return err.message || (lang.value === 'zh' ? '加载节点详情失败' : 'Failed to load server detail')
}

function startClock() {
  if (clockTimer || isUnmounted || document.hidden) return
  clockTimer = setInterval(() => {
    if (isUnmounted || document.hidden) {
      stopClock()
      return
    }
    nowTick.value = Date.now()
  }, 30000)
}

function stopClock() {
  if (clockTimer) {
    clearInterval(clockTimer)
    clockTimer = null
  }
}

function detailMetricKey(base, id) {
  return `${base || ''}::${String(id ?? '')}`
}

function clearPendingDetailWs() {
  pendingWsServer = null
  if (wsCommitTimer) {
    clearTimeout(wsCommitTimer)
    wsCommitTimer = null
  }
}

function flushDetailWsCommit(targetBase) {
  wsCommitTimer = null
  if (isUnmounted || document.hidden || !pendingWsServer) {
    pendingWsServer = null
    return
  }
  const next = pendingWsServer
  pendingWsServer = null
  const now = Date.now()
  lastWsCommitAt = now
  server.value = next
  syncCachedServer(targetBase, next)
  nowTick.value = now
  setWsLiveState('connected', now)
}

function purgeDetailData() {
  server.value = null
  historyRows.value = []
  wsTimedOut.value = false
  wsConfigWarning.value = ''
  disconnectWs()
  metricsMerger.reset()
}

watch(
  revokedBaseEvent,
  (ev) => {
    if (!ev || !ev.seq) return
    if (ev.all || getApiBaseKey(ev.apiBase) === getApiBaseKey(apiBase.value)) {
      purgeDetailData()
    }
  },
  { flush: 'sync' }
)

function disconnectWs() {
  wsConnectVersion += 1
  clearPendingDetailWs()
  if (wsClient) {
    wsClient.disconnect(isWsTimedOut(wsClient.apiBase))
    wsClient = null
  }
  if (!isUnmounted) {
    if (wsTimedOut.value && server.value) {
      setWsLiveState('timeout')
    } else if (document.hidden && server.value) {
      setWsLiveState('paused')
    } else {
      setWsLiveState('idle', 0)
    }
  }
}

function syncDetailSysConfig(base, detailSysConfig) {
  if (!detailSysConfig || typeof detailSysConfig !== 'object') return
  setSiteSysConfigs({ [base]: detailSysConfig })
  if (getApiBaseKey(base) === getPrimaryApiBase()) {
    mergeRuntimeSysConfig(detailSysConfig)
  }
}

function openWsClient(targetBase, targetId, siteCfg, myRouteVersion, connectToken, startAuthGen = getAuthGeneration(), startBaseRevGen = getBaseRevocationGen(targetBase)) {
  if (
    isUnmounted ||
    document.hidden ||
    isWsTimedOut(targetBase) ||
    myRouteVersion !== routeVersion ||
    connectToken !== wsConnectVersion ||
    getAuthGeneration() !== startAuthGen ||
    getBaseRevocationGen(targetBase) !== startBaseRevGen
  ) {
    if (!isUnmounted && server.value && isWsTimedOut(targetBase)) {
      wsTimedOut.value = true
      setWsLiveState('timeout')
    }
    return
  }
  const isPrimary = getApiBaseKey(targetBase) === getPrimaryApiBase()
  const timeoutMinutes = Number(
    isPrimary
      ? (siteCfg?.frontend_ws_timeout_minutes ?? sysConfig.frontend_ws_timeout_minutes ?? 0)
      : (siteCfg?.frontend_ws_timeout_minutes ?? 0)
  )
  const key = detailMetricKey(targetBase, targetId)
  const client = new CFSMWebSocketClient({
    apiBase: targetBase,
    scope: targetId, // Rule 2: Detail page MUST use subscribe=<id>
    timeoutMinutes,
    siteConfig: siteCfg,
    onBatchUpdate: (updates, msgTs) => {
      if (isUnmounted || wsClient !== client || !server.value) return
      let current = pendingWsServer || server.value
      let updated = false
      for (const item of updates) {
        if (String(item.serverId ?? item.id ?? '') !== serverId.value) continue
        if (!Array.isArray(item.samples)) continue
        const result = metricsMerger.mergeSamples(key, current, item.samples, msgTs)
        if (result.changed) {
          current = result.server
          updated = true
        }
      }
      if (!updated) return
      pendingWsServer = current
      const elapsed = Date.now() - lastWsCommitAt
      if (elapsed >= DETAIL_WS_THROTTLE_MS && !wsCommitTimer) {
        flushDetailWsCommit(targetBase)
      } else if (!wsCommitTimer) {
        wsCommitTimer = setTimeout(() => flushDetailWsCommit(targetBase), Math.max(16, DETAIL_WS_THROTTLE_MS - elapsed))
      }
    },
    onStatusChange: (status) => {
      if (isUnmounted || wsClient !== client) return
      setWsLiveState(status, status === 'connected' ? Date.now() : undefined)
    },
    onTimeoutPrompt: () => {
      if (isUnmounted || wsClient !== client) return
      wsTimedOut.value = true
      setWsLiveState('timeout')
    }
  })
  wsClient = client
  setWsLiveState('connecting')
  client.connect()
}

async function connectWs() {
  disconnectWs()
  if (isUnmounted || document.hidden || !serverId.value) return

  const targetBase = apiBase.value
  const targetId = serverId.value
  const myRouteVersion = routeVersion
  const connectToken = wsConnectVersion
  const startAuthGen = getAuthGeneration()
  const startBaseRevGen = getBaseRevocationGen(targetBase)

  if (isWsTimedOut(targetBase)) {
    wsTimedOut.value = true
    if (server.value) setWsLiveState('timeout')
    return
  }
  wsTimedOut.value = false

  let siteCfg = typeof getSiteConfig === 'function' ? getSiteConfig(targetBase) : null
  if (!siteCfg && typeof loadSiteConfigOnce === 'function') {
    setWsLiveState('connecting')
    try {
      siteCfg = await loadSiteConfigOnce(targetBase)
    } catch {
      siteCfg = null
    }
    if (
      isUnmounted ||
      document.hidden ||
      isWsTimedOut(targetBase) ||
      myRouteVersion !== routeVersion ||
      connectToken !== wsConnectVersion ||
      getAuthGeneration() !== startAuthGen ||
      getBaseRevocationGen(targetBase) !== startBaseRevGen
    ) {
      return
    }
    siteCfg = (typeof getSiteConfig === 'function' ? getSiteConfig(targetBase) : null) || siteCfg
  }

  if (getApiBaseKey(targetBase) !== getPrimaryApiBase() && !siteCfg) {
    wsConfigWarning.value = lang.value === 'zh'
      ? '副站 /api/config 加载失败，已暂停建立实时连接。'
      : 'Failed to load secondary /api/config; live WebSocket paused.'
    setWsLiveState('failed')
    return
  }
  wsConfigWarning.value = ''

  openWsClient(targetBase, targetId, siteCfg, myRouteVersion, connectToken, startAuthGen, startBaseRevGen)
}

function retrySecondaryWsConfig() {
  wsConfigWarning.value = ''
  clearSiteConfigError(apiBase.value)
  connectWs()
}

async function loadHistory(hours) {
  if (isUnmounted) return
  const myRouteVersion = routeVersion
  const myHistorySeq = ++historySeq
  historyLoading.value = true
  historyFailed.value = false
  try {
    const cfg = await loadConfigOnce()
    if (isUnmounted || myRouteVersion !== routeVersion || myHistorySeq !== historySeq) return
    const rows = await fetchServerHistory(serverId.value, hours, cfg, apiBase.value)
    if (isUnmounted || myRouteVersion !== routeVersion || myHistorySeq !== historySeq) return
    historyRows.value = rows
    historyFailed.value = false
    if (!detailFailed.value && !configFailed.value) errorMsg.value = ''
  } catch (err) {
    if (isUnmounted || myRouteVersion !== routeVersion || myHistorySeq !== historySeq || err?.redirecting) return
    historyFailed.value = true
    errorMsg.value = formatApiError(err, hours)
  } finally {
    if (!isUnmounted && myRouteVersion === routeVersion && myHistorySeq === historySeq) {
      historyLoading.value = false
    }
  }
}

async function switchRange(hours) {
  if (selectedHours.value === hours) return
  selectedHours.value = hours
  errorMsg.value = ''
  // Before initial config finishes resolving, lock/merge range selection so
  // loadInitial fetches only the latest selected range once without duplicating /api/history/all.
  if (!configResolvedForRoute) return
  await loadHistory(hours)
}

function loadInitial() {
  if (isUnmounted) return Promise.resolve()
  const myRouteVersion = ++routeVersion
  const myDetailVersion = ++detailVersion
  const myHistorySeq = ++historySeq
  const targetBase = apiBase.value
  const targetId = serverId.value
  const startAuthGen = getAuthGeneration()
  const startBaseRevGen = getBaseRevocationGen(targetBase)
  const isAccessStale = () => (
    getAuthGeneration() !== startAuthGen ||
    getBaseRevocationGen(targetBase) !== startBaseRevGen
  )
  configResolvedForRoute = false
  configFailed.value = false
  detailFailed.value = false
  historyFailed.value = false
  errorMsg.value = ''
  historyLoading.value = true

  // 0ms prefill from same-session Dashboard memory cache when available;
  // full /api/server + /api/history/all still run concurrently below.
  const cachedNode = getCachedServerById(targetId, targetBase)
  if (cachedNode) {
    server.value = cachedNode
    metricsMerger.seed(detailMetricKey(targetBase, targetId), cachedNode)
    initialLoading.value = false
  } else {
    initialLoading.value = true
  }

  const task = (async () => {
    try {
      const cfg = await loadConfigOnce()
      if (isUnmounted || myRouteVersion !== routeVersion || isAccessStale()) return
      configResolvedForRoute = true
      const requestedHours = selectedHours.value
      const [detailRes, histRes] = await Promise.allSettled([
        fetchServerDetail(targetId, cfg, targetBase),
        fetchServerHistory(targetId, requestedHours, cfg, targetBase)
      ])
      if (isUnmounted || myRouteVersion !== routeVersion) return

      const detailErr = detailRes.status === 'rejected' && myDetailVersion === detailVersion ? detailRes.reason : null
      const histErr = histRes.status === 'rejected' && myHistorySeq === historySeq ? histRes.reason : null
      const isPublicLongHistory401 = (
        histErr?.status === 401 &&
        requestedHours > 24 &&
        getApiBaseKey(targetBase) === getPrimaryApiBase() &&
        cfg?.is_public === true
      )
      const accessRevoked = (
        isAccessStale() ||
        detailErr?.status === 401 ||
        detailErr?.redirecting ||
        detailErr?.staleAuth ||
        (histErr?.status === 401 && !isPublicLongHistory401)
      )
      if (accessRevoked) {
        purgeDetailData()
        if (detailErr) detailFailed.value = true
        if (histErr) historyFailed.value = true
        if (detailErr?.redirecting || detailErr?.staleAuth || histErr?.redirecting) return
        if (detailErr) errorMsg.value = formatApiError(detailErr, requestedHours)
        else if (histErr) errorMsg.value = formatApiError(histErr, requestedHours)
        return
      }

      if (detailRes.status === 'fulfilled' && myDetailVersion === detailVersion) {
        const detail = detailRes.value
        detailFailed.value = false
        if (detail?.sysConfig) {
          syncDetailSysConfig(targetBase, detail.sysConfig)
        }
        nowTick.value = Date.now()
        server.value = detail
        metricsMerger.seed(detailMetricKey(targetBase, targetId), detail)
        if (!document.hidden && detail) {
          connectWs()
          startClock()
        }
      }

      if (histRes.status === 'fulfilled' && myHistorySeq === historySeq) {
        historyFailed.value = false
        historyRows.value = histRes.value
      }

      if (detailErr) detailFailed.value = true
      if (histErr) historyFailed.value = true
      if (detailErr?.redirecting || histErr?.redirecting) return
      if (detailErr) {
        errorMsg.value = formatApiError(detailErr, requestedHours)
      } else if (histErr) {
        errorMsg.value = formatApiError(histErr, requestedHours)
      }
    } catch (err) {
      if (err?.status === 401 || err?.redirecting || err?.staleAuth) {
        purgeDetailData()
      }
      if (isUnmounted || myRouteVersion !== routeVersion || err?.redirecting || err?.staleAuth) return
      configFailed.value = true
      errorMsg.value = formatApiError(err, selectedHours.value)
    } finally {
      if (inFlightInitial === task) inFlightInitial = null
      if (!isUnmounted && myRouteVersion === routeVersion) {
        initialLoading.value = false
        if (myHistorySeq === historySeq) {
          historyLoading.value = false
        }
      }
    }
  })()

  inFlightInitial = task
  return task
}

function retryFailed() {
  if (isUnmounted) return Promise.resolve()
  errorMsg.value = ''
  if (configFailed.value || (detailFailed.value && historyFailed.value)) {
    return loadInitial()
  }
  if (detailFailed.value) {
    return refreshDetailOnVisible({ allowWhenTimedOut: true })
  }
  if (historyFailed.value) {
    return loadHistory(selectedHours.value)
  }
  return loadInitial()
}

function refreshDetailOnVisible({ allowWhenTimedOut = false } = {}) {
  if (isUnmounted || document.hidden) return Promise.resolve()
  if (!allowWhenTimedOut && isWsTimedOut(apiBase.value)) return Promise.resolve()
  if (inFlightInitial) return inFlightInitial
  if (inFlightRefresh) return inFlightRefresh

  const myRouteVersion = routeVersion
  const myDetailVersion = ++detailVersion
  const targetBase = apiBase.value
  const targetId = serverId.value
  const startAuthGen = getAuthGeneration()
  const startBaseRevGen = getBaseRevocationGen(targetBase)
  const isRefreshStale = () => (
    getAuthGeneration() !== startAuthGen ||
    getBaseRevocationGen(targetBase) !== startBaseRevGen
  )
  const task = (async () => {
    try {
      const cfg = await loadConfigOnce()
      if (isUnmounted || myRouteVersion !== routeVersion || myDetailVersion !== detailVersion || isRefreshStale()) return
      const detail = await fetchServerDetail(targetId, cfg, targetBase)
      if (isUnmounted || myRouteVersion !== routeVersion || myDetailVersion !== detailVersion || isRefreshStale()) {
        if (isRefreshStale()) purgeDetailData()
        return
      }
      detailFailed.value = false
      if (!historyFailed.value && !configFailed.value) errorMsg.value = ''
      if (detail?.sysConfig) {
        syncDetailSysConfig(targetBase, detail.sysConfig)
      }
      nowTick.value = Date.now()
      if (detail) {
        server.value = detail
        metricsMerger.seed(detailMetricKey(targetBase, targetId), detail)
      }
      if (!document.hidden && !isWsTimedOut(targetBase) && server.value) {
        connectWs()
      }
    } catch (err) {
      if (err?.status === 401 || err?.redirecting || err?.staleAuth) {
        purgeDetailData()
      }
      if (isUnmounted || myRouteVersion !== routeVersion || myDetailVersion !== detailVersion || err?.redirecting || err?.staleAuth) return
      detailFailed.value = true
      errorMsg.value = formatApiError(err, selectedHours.value)
    } finally {
      if (inFlightRefresh === task) inFlightRefresh = null
    }
  })()

  inFlightRefresh = task
  return task
}

function resumeWs() {
  const targetBase = apiBase.value
  const needsRestSync = wasWsHiddenWhileTimedOut(targetBase)
  clearWsTimedOut(targetBase)
  wsTimedOut.value = false
  if (needsRestSync) {
    // Experienced hidden -> visible while timed out: sync single-node REST once before reconnecting WS.
    refreshDetailOnVisible({ allowWhenTimedOut: true })
    return
  }
  if (wsClient) {
    wsClient.resumeAfterTimeout()
    return
  }
  connectWs()
}

function handleVisibilityChange() {
  const targetBase = apiBase.value
  if (document.hidden) {
    stopClock()
    if (isWsTimedOut(targetBase)) {
      markWsHiddenWhileTimedOut(targetBase)
    }
    disconnectWs()
  } else {
    nowTick.value = Date.now()
    startClock()
    if (!isWsTimedOut(targetBase)) {
      // Rule 5: Only refresh single-node detail & reconnect WS; never re-query /api/history/all
      refreshDetailOnVisible()
    }
  }
}

watch(
  () => [serverId.value, apiBase.value],
  ([nextId, nextBase], [prevId, prevBase]) => {
    if (nextId === prevId && nextBase === prevBase) return
    routeVersion += 1
    detailVersion += 1
    historySeq += 1
    configResolvedForRoute = false
    inFlightInitial = null
    inFlightRefresh = null
    wsTimedOut.value = false
    disconnectWs()
    setWsLiveState('idle', 0)
    metricsMerger.reset()
    server.value = null
    historyRows.value = []
    errorMsg.value = ''
    selectedHours.value = 0.167
    diskChartMode.value = 'throughput'
    loadInitial()
  }
)

onMounted(() => {
  loadInitial()
  if (!document.hidden) {
    startClock()
  }
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onBeforeUnmount(() => {
  isUnmounted = true
  routeVersion += 1
  detailVersion += 1
  historySeq += 1
  inFlightInitial = null
  inFlightRefresh = null
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  stopClock()
  disconnectWs()
  setWsLiveState('idle', 0)
})
</script>

<style scoped>
.detail-page {
  padding-top: 18px;
}
.detail-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}
.back-btn {
  flex-shrink: 0;
}
.detail-hero {
  margin-bottom: 14px;
}
.detail-skel {
  opacity: 0.65;
}
.skel-bar {
  border-radius: 4px;
  background: var(--muted);
}
.hero-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
}
.hero-identity {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.hero-flag {
  width: 22px;
  height: 16px;
  border-radius: 2px;
  object-fit: cover;
  box-shadow: 0 0 0 1px var(--border);
  flex-shrink: 0;
}
.hero-os-icon {
  width: 18px;
  height: 18px;
  object-fit: contain;
  flex-shrink: 0;
  opacity: 0.9;
}
.hero-title {
  margin: 0;
  font-size: 20px;
  font-weight: 650;
  letter-spacing: -0.02em;
}
.hero-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tag-pill {
  background: var(--card);
  color: var(--foreground);
}
.agent-update-pill {
  border-color: var(--border-strong);
  background: var(--card);
  color: var(--foreground);
}
.spec-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px 16px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 12.5px;
}
.spec-cell {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.spec-k {
  display: inline-block;
  color: var(--muted-foreground);
  margin-right: 8px;
}
.spec-v {
  color: var(--foreground);
}
.detail-meters {
  margin-top: 0;
  margin-bottom: 14px;
}
.meter-panel {
  padding: 14px 16px;
}
.section-block {
  margin-bottom: 14px;
}
.section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.section-title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.section-title {
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.section-hint {
  font-size: 11px;
  color: var(--muted-foreground);
}
.traffic-breakdown {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--muted-foreground);
}
.probe-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(136px, 1fr));
  gap: 8px;
}
.probe-card {
  padding: 9px 11px;
  border-radius: calc(var(--radius) - 2px);
  background: var(--surface-subtle);
  border: 1px solid color-mix(in oklch, var(--border) 75%, transparent);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.probe-label {
  font-size: 11px;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.probe-metrics {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.probe-ping {
  font-size: 14px;
  font-weight: 650;
  color: var(--foreground);
}
.probe-loss {
  font-size: 11px;
  color: var(--muted-foreground);
}
.probe-ping.timeout,
.probe-loss.timeout {
  color: var(--down);
}
.charts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.disk-mode-tabs {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 999px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  gap: 2px;
}
.disk-mode-tabs :deep(.disk-tab) {
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--muted-foreground);
  transition: background-color 0.14s ease, color 0.14s ease;
}
.disk-mode-tabs :deep(.disk-tab:hover) {
  color: var(--foreground);
}
.disk-mode-tabs :deep(.disk-tab.active) {
  background: var(--primary);
  color: var(--primary-foreground);
}
.disk-metrics-bar {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 6px;
  padding: 7px 9px;
  border-radius: calc(var(--radius) - 2px);
  background: var(--surface-subtle);
  border: 1px solid color-mix(in oklch, var(--border) 70%, transparent);
  font-size: 11px;
}
.disk-chip {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.disk-chip span {
  font-size: 10px;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.disk-chip b {
  font-weight: 600;
  color: var(--foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
@media (max-width: 900px) {
  .charts-grid {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 820px) {
  .spec-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .disk-metrics-bar {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@media (max-width: 640px) {
  .detail-topbar {
    flex-direction: column;
    align-items: stretch;
  }
  .back-btn {
    align-self: flex-start;
  }
}
@media (max-width: 520px) {
  .spec-grid {
    grid-template-columns: 1fr;
  }
  .disk-metrics-bar {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
