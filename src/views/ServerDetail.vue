<template>
  <main class="container" style="padding-top: 18px;">
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px;">
      <button class="btn" @click="$router.push('/')">
        ← {{ lang === 'zh' ? '返回节点列表' : 'Back to Nodes' }}
      </button>
      <div class="filter-pills">
        <button
          v-for="opt in rangeOptions"
          :key="opt.hours"
          class="filter-pill tnum"
          :class="{ active: selectedHours === opt.hours }"
          @click="switchRange(opt.hours)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div v-if="errorMsg" class="banner error">
      <span>{{ errorMsg }}</span>
      <button class="btn" @click="loadInitial">{{ lang === 'zh' ? '重试' : 'Retry' }}</button>
    </div>

    <div v-if="wsTimedOut" class="banner">
      <span>{{ lang === 'zh' ? '详情页实时推送已超时暂停，是否继续？' : 'Real-time updates paused after timeout. Resume?' }}</span>
      <button class="btn btn-primary" @click="resumeWs">{{ lang === 'zh' ? '继续' : 'Resume' }}</button>
    </div>

    <template v-if="server">
      <!-- Node Header Card -->
      <section class="panel" style="margin-bottom: 14px;">
        <div style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;">
          <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 10px;">
            <img
              v-if="countryCode && !flagBroken"
              :src="`/flags/${countryCode}.svg`"
              alt=""
              style="width: 22px; height: 16px; border-radius: 2px; object-fit: cover;"
              @error="flagBroken = true"
            />
            <h1 style="margin: 0; font-size: 20px; font-weight: 600;">{{ server.name || server.id }}</h1>
            <span v-if="String(server.is_hidden) === '1'" class="pill">{{ lang === 'zh' ? '隐藏' : 'Hidden' }}</span>
            <span class="pill tnum">
              <span class="status-dot" :class="online ? 'online' : 'offline'"></span>
              <span>{{ online ? formatUptime(server.boot_time, lang) : (lang === 'zh' ? '离线' : 'Offline') }}</span>
            </span>
          </div>

          <div style="display: flex; flex-wrap: wrap; gap: 6px;">
            <span v-if="String(server.ip_v4) === '1'" class="pill">IPv4</span>
            <span v-if="String(server.ip_v6) === '1'" class="pill">IPv6</span>
            <span v-if="priceText" class="pill tnum">{{ priceText }}</span>
            <span v-if="expiryText" class="pill tnum">{{ expiryText }}</span>
            <span v-if="String(server.auto_renewal) === '1'" class="pill">{{ lang === 'zh' ? '自动续费' : 'Auto-Renew' }}</span>
          </div>
        </div>

        <div class="spec-grid tnum">
          <div><span class="spec-k">OS</span><span class="spec-v">{{ server.os || '-' }} ({{ server.arch || '-' }})</span></div>
          <div><span class="spec-k">Kernel</span><span class="spec-v">{{ server.kernel_version || '-' }}</span></div>
          <div><span class="spec-k">CPU</span><span class="spec-v">{{ server.cpu_info || '-' }} ({{ server.cpu_cores || '-' }}C)</span></div>
          <div><span class="spec-k">Load</span><span class="spec-v">{{ server.load_avg || '-' }}</span></div>
          <div><span class="spec-k">{{ lang === 'zh' ? '进程 / 连接' : 'Proc / Conn' }}</span><span class="spec-v">{{ server.processes ?? '-' }} / TCP {{ server.tcp_conn ?? '-' }} · UDP {{ server.udp_conn ?? '-' }}</span></div>
          <div><span class="spec-k">{{ lang === 'zh' ? '实时网速' : 'Live Net' }}</span><span class="spec-v">↓ {{ formatSpeed(online ? server.net_in_speed : 0) }} · ↑ {{ formatSpeed(online ? server.net_out_speed : 0) }}</span></div>
        </div>
      </section>

      <!-- Current Meters -->
      <section class="summary-grid" style="margin-top: 0;">
        <div class="panel">
          <MeterBar :label="'CPU'" :value="toNum(server.cpu, 0)" :sub="server.load_avg || ''" />
        </div>
        <div class="panel">
          <MeterBar :label="lang === 'zh' ? '内存' : 'RAM'" :value="pct(server.ram_used, server.ram_total)" :sub="`${formatMB(server.ram_used)} / ${formatMB(server.ram_total)}`" />
        </div>
        <div class="panel">
          <MeterBar :label="lang === 'zh' ? '硬盘' : 'Disk'" :value="pct(server.disk_used, server.disk_total)" :sub="`${formatMB(server.disk_used)} / ${formatMB(server.disk_total)}`" />
        </div>
        <div class="panel">
          <MeterBar :label="'Swap'" :value="pct(server.swap_used, server.swap_total)" :sub="`${formatMB(server.swap_used)} / ${formatMB(server.swap_total)}`" />
        </div>
      </section>

      <!-- GPU Cards (only when gpu_info is present) -->
      <section v-if="gpuList.length > 0" class="panel" style="margin-bottom: 14px;">
        <div style="font-size: 13.5px; font-weight: 600; margin-bottom: 10px;">GPU</div>
        <div class="metrics-2x2">
          <MeterBar
            v-for="g in gpuList"
            :key="g.id ?? g.name"
            :label="g.name || `GPU ${g.id}`"
            :value="typeof g.info === 'number' ? g.info : toNum(g.info, null)"
            :sub="`ID: ${g.id ?? 0}`"
          />
        </div>
      </section>

      <!-- History Charts (Reuses /api/history/all exclusively) -->
      <div class="charts-grid">
        <LineChart
          :title="lang === 'zh' ? 'CPU 与内存历史' : 'CPU & Memory History'"
          :timestamps="timestamps"
          :series="cpuRamSeries"
          unit="%"
          :fixed-max="100"
          :empty-text="historyLoading ? (lang === 'zh' ? '加载中...' : 'Loading...') : (lang === 'zh' ? '暂无历史数据' : 'No history data')"
        />

        <LineChart
          :title="lang === 'zh' ? '网络速率历史 (KB/s)' : 'Network Speed History (KB/s)'"
          :timestamps="timestamps"
          :series="netSeries"
          unit=" KB/s"
          :empty-text="historyLoading ? (lang === 'zh' ? '加载中...' : 'Loading...') : (lang === 'zh' ? '暂无网络历史' : 'No network history')"
        />

        <LineChart
          v-if="pingSeries.length > 0"
          :title="lang === 'zh' ? '延迟追踪 (ms)' : 'Latency History (ms)'"
          :timestamps="timestamps"
          :series="pingSeries"
          unit="ms"
          :null-label="lang === 'zh' ? '超时' : 'Timeout'"
          :empty-text="lang === 'zh' ? '暂无延迟数据' : 'No latency data'"
        />

        <LineChart
          v-if="lossSeries.length > 0"
          :title="lang === 'zh' ? '丢包率 (%)' : 'Packet Loss (%)'"
          :timestamps="timestamps"
          :series="lossSeries"
          unit="%"
          :fixed-max="100"
          :null-label="lang === 'zh' ? '超时' : 'Timeout'"
          :empty-text="lang === 'zh' ? '暂无丢包数据' : 'No loss data'"
        />

        <!-- Disk IO Chart: ONLY rendered when disk object exists -->
        <LineChart
          v-if="hasDiskIo"
          :title="lang === 'zh' ? '磁盘 IO (KB/s)' : 'Disk IO (KB/s)'"
          :timestamps="timestamps"
          :series="diskIoSeries"
          unit=" KB/s"
          :empty-text="lang === 'zh' ? '暂无磁盘 IO 数据' : 'No Disk IO data'"
        />
      </div>
    </template>
  </main>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import MeterBar from '../components/MeterBar.vue'
import LineChart from '../components/LineChart.vue'
import { fetchServerDetail, fetchServerHistory, getSiteConfig, loadConfigOnce, loadSiteConfigOnce } from '../utils/api.js'
import { getApiOrigin, getPrimaryApiBase, resolveTrustedApiBase } from '../utils/config.js'
import { CFSMWebSocketClient, extractSampleMetrics, mergeServerMetrics } from '../utils/ws.js'
import {
  formatBillingPrice,
  formatExpiry,
  formatMB,
  formatSpeed,
  formatUptime,
  getCountryCode,
  getPingChannels,
  isServerOnline,
  parseProbeMetric,
  pct,
  toNum
} from '../utils/format.js'
import { getRuntimeSysConfig, lang, mergeRuntimeSysConfig, setSiteSysConfigs, sysConfig } from '../composables/useTheme.js'

const route = useRoute()
const serverId = computed(() => String(route.params.id || ''))
const apiBase = computed(() => resolveTrustedApiBase(route.query.base))
const effectiveSysConfig = computed(() => getRuntimeSysConfig(apiBase.value))

const server = ref(null)
const historyRows = ref([])
const historyLoading = ref(false)
const errorMsg = ref('')
const selectedHours = ref(0.167) // Default 10 minutes per Rule 5
const wsTimedOut = ref(false)
const flagBroken = ref(false)
const nowTick = ref(Date.now())

let wsClient = null
let clockTimer = null
let isUnmounted = false
let routeVersion = 0
let detailVersion = 0
let historySeq = 0
let wsConnectVersion = 0
let inFlightInitial = null
let inFlightRefresh = null
let hiddenWhileTimedOut = false

const rangeOptions = [
  { hours: 0.167, label: '10m' },
  { hours: 0.5, label: '30m' },
  { hours: 1, label: '1h' },
  { hours: 6, label: '6h' },
  { hours: 12, label: '12h' },
  { hours: 24, label: '24h' },
  { hours: 48, label: '48h' },
  { hours: 96, label: '96h' },
  { hours: 168, label: '7d' }
]

const online = computed(() => isServerOnline(server.value, nowTick.value))
const countryCode = computed(() => getCountryCode(server.value))

watch(countryCode, () => {
  flagBroken.value = false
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

const gpuList = computed(() => {
  const g = server.value?.gpu_info
  if (Array.isArray(g)) return g
  if (typeof g === 'string' && g.trim()) {
    try {
      const parsed = JSON.parse(g)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
})

const timestamps = computed(() => historyRows.value.map((r) => r.timestamp || r.ts || 0))

const cpuRamSeries = computed(() => {
  const ramTotal = toNum(server.value?.ram_total, 0)
  const ramPctVal = pct(server.value?.ram_used, ramTotal)
  const cpuVals = historyRows.value.map((r) => (r.cpu !== undefined && r.cpu !== null ? toNum(r.cpu, null) : null))
  const ramVals = historyRows.value.map((r) => {
    if (r.ram_used === undefined || r.ram_used === null || ramTotal <= 0) return null
    return (toNum(r.ram_used, 0) / ramTotal) * 100
  })
  return [
    { key: 'cpu', label: 'CPU', values: cpuVals, latestText: server.value ? `${toNum(server.value.cpu, 0).toFixed(1)}%` : '' },
    { key: 'ram', label: lang.value === 'zh' ? '内存' : 'RAM', values: ramVals, latestText: ramPctVal !== null ? `${ramPctVal.toFixed(1)}%` : '' }
  ]
})

const netSeries = computed(() => {
  const rxVals = historyRows.value.map((r) => (r.net_in_speed !== undefined ? toNum(r.net_in_speed, 0) / 1024 : null))
  const txVals = historyRows.value.map((r) => (r.net_out_speed !== undefined ? toNum(r.net_out_speed, 0) / 1024 : null))
  return [
    { key: 'rx', label: lang.value === 'zh' ? '下载' : 'RX', values: rxVals, latestText: server.value ? formatSpeed(server.value.net_in_speed) : '' },
    { key: 'tx', label: lang.value === 'zh' ? '上传' : 'TX', values: txVals, latestText: server.value ? formatSpeed(server.value.net_out_speed) : '' }
  ]
})

// 3-state ping/loss series strictly from /api/history/all rows:
// undefined = unconfigured/disabled, null = explicit timeout, number = measured value (including 0)
const pingSeries = computed(() => {
  const channels = getPingChannels(effectiveSysConfig.value, server.value)
  const out = []
  for (const ch of channels) {
    let configured = false
    const vals = historyRows.value.map((r) => {
      const parsed = parseProbeMetric(r[ch.pingKey], 'ms', lang.value)
      if (parsed === null) return undefined
      configured = true
      return parsed.state === 'timeout' ? null : parsed.value
    })
    const live = parseProbeMetric(server.value?.[ch.pingKey], 'ms', lang.value)
    if (live !== null) configured = true
    if (configured) {
      out.push({
        key: ch.pingKey,
        label: ch.label,
        values: vals,
        latestText: live ? live.text : ''
      })
    }
  }
  return out
})

const lossSeries = computed(() => {
  const channels = getPingChannels(effectiveSysConfig.value, server.value)
  const out = []
  for (const ch of channels) {
    let configured = false
    const vals = historyRows.value.map((r) => {
      const parsed = parseProbeMetric(r[ch.lossKey], '%', lang.value)
      if (parsed === null) return undefined
      configured = true
      return parsed.state === 'timeout' ? null : parsed.value
    })
    const live = parseProbeMetric(server.value?.[ch.lossKey], '%', lang.value)
    if (live !== null) configured = true
    if (configured) {
      out.push({
        key: ch.lossKey,
        label: ch.label,
        values: vals,
        latestText: live ? live.text : ''
      })
    }
  }
  return out
})

const hasDiskIo = computed(() => {
  return Boolean(server.value?.disk) || historyRows.value.some((r) => r.disk && typeof r.disk === 'object')
})

const diskIoSeries = computed(() => {
  const readVals = historyRows.value.map((r) => (r.disk ? toNum(r.disk.read_bps, 0) / 1024 : null))
  const writeVals = historyRows.value.map((r) => (r.disk ? toNum(r.disk.write_bps, 0) / 1024 : null))
  return [
    { key: 'read', label: lang.value === 'zh' ? '读取' : 'Read', values: readVals, latestText: server.value?.disk ? formatSpeed(server.value.disk.read_bps) : '' },
    { key: 'write', label: lang.value === 'zh' ? '写入' : 'Write', values: writeVals, latestText: server.value?.disk ? formatSpeed(server.value.disk.write_bps) : '' }
  ]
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

function disconnectWs() {
  wsConnectVersion += 1
  if (wsClient) {
    wsClient.disconnect()
    wsClient = null
  }
}

function syncDetailSysConfig(base, detailSysConfig) {
  if (!detailSysConfig || typeof detailSysConfig !== 'object') return
  setSiteSysConfigs({ [base]: detailSysConfig })
  if (getApiOrigin(base) === getApiOrigin(getPrimaryApiBase())) {
    mergeRuntimeSysConfig(detailSysConfig)
  }
}

function openWsClient(targetBase, targetId, siteCfg, myRouteVersion, connectToken) {
  if (
    isUnmounted ||
    document.hidden ||
    wsTimedOut.value ||
    myRouteVersion !== routeVersion ||
    connectToken !== wsConnectVersion
  ) {
    return
  }
  const timeoutMinutes = Number(
    siteCfg?.frontend_ws_timeout_minutes ?? sysConfig.frontend_ws_timeout_minutes ?? 0
  )
  const client = new CFSMWebSocketClient({
    apiBase: targetBase,
    scope: targetId, // Rule 2: Detail page MUST use subscribe=<id>
    timeoutMinutes,
    onBatchUpdate: (updates, msgTs) => {
      if (isUnmounted || wsClient !== client) return
      for (const item of updates) {
        if (String(item.serverId ?? item.id ?? '') !== serverId.value) continue
        if (!Array.isArray(item.samples)) continue
        for (const sample of item.samples) {
          const m = extractSampleMetrics(sample)
          if (m && server.value) {
            server.value = mergeServerMetrics(server.value, m, sample.ts || msgTs)
            nowTick.value = Date.now()
          }
        }
      }
    },
    onTimeoutPrompt: () => {
      if (isUnmounted || wsClient !== client) return
      wsTimedOut.value = true
    }
  })
  wsClient = client
  client.connect()
}

async function connectWs() {
  disconnectWs()
  if (isUnmounted || document.hidden || !serverId.value) return
  wsTimedOut.value = false
  hiddenWhileTimedOut = false

  const targetBase = apiBase.value
  const targetId = serverId.value
  const myRouteVersion = routeVersion
  const connectToken = wsConnectVersion

  let siteCfg = typeof getSiteConfig === 'function' ? getSiteConfig(targetBase) : null
  if (!siteCfg && typeof loadSiteConfigOnce === 'function') {
    try {
      siteCfg = await loadSiteConfigOnce(targetBase)
    } catch {
      siteCfg = null
    }
    if (
      isUnmounted ||
      document.hidden ||
      wsTimedOut.value ||
      myRouteVersion !== routeVersion ||
      connectToken !== wsConnectVersion
    ) {
      return
    }
    siteCfg = (typeof getSiteConfig === 'function' ? getSiteConfig(targetBase) : null) || siteCfg
  }

  openWsClient(targetBase, targetId, siteCfg, myRouteVersion, connectToken)
}

async function loadHistory(hours) {
  if (isUnmounted) return
  const myRouteVersion = routeVersion
  const myHistorySeq = ++historySeq
  historyLoading.value = true
  try {
    const cfg = await loadConfigOnce()
    if (isUnmounted || myRouteVersion !== routeVersion || myHistorySeq !== historySeq) return
    const rows = await fetchServerHistory(serverId.value, hours, cfg, apiBase.value)
    if (isUnmounted || myRouteVersion !== routeVersion || myHistorySeq !== historySeq) return
    historyRows.value = rows
  } catch (err) {
    if (isUnmounted || myRouteVersion !== routeVersion || myHistorySeq !== historySeq || err?.redirecting) return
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
  await loadHistory(hours)
}

function loadInitial() {
  if (isUnmounted) return Promise.resolve()
  const myRouteVersion = ++routeVersion
  const myDetailVersion = ++detailVersion
  const myHistorySeq = ++historySeq
  const targetBase = apiBase.value
  errorMsg.value = ''
  historyLoading.value = true

  const task = (async () => {
    try {
      const cfg = await loadConfigOnce()
      if (isUnmounted || myRouteVersion !== routeVersion) return
      const [detailRes, histRes] = await Promise.allSettled([
        fetchServerDetail(serverId.value, cfg, targetBase),
        fetchServerHistory(serverId.value, selectedHours.value, cfg, targetBase)
      ])
      if (isUnmounted || myRouteVersion !== routeVersion) return

      if (detailRes.status === 'fulfilled' && myDetailVersion === detailVersion) {
        const detail = detailRes.value
        if (detail?.sysConfig) {
          syncDetailSysConfig(targetBase, detail.sysConfig)
        }
        nowTick.value = Date.now()
        server.value = detail
        if (!document.hidden && !wsTimedOut.value && detail) {
          connectWs()
          startClock()
        }
      }

      if (histRes.status === 'fulfilled' && myHistorySeq === historySeq) {
        historyRows.value = histRes.value
      }

      const detailErr = detailRes.status === 'rejected' && myDetailVersion === detailVersion ? detailRes.reason : null
      const histErr = histRes.status === 'rejected' && myHistorySeq === historySeq ? histRes.reason : null
      if (detailErr?.redirecting || histErr?.redirecting) return
      if (detailErr) {
        errorMsg.value = formatApiError(detailErr, selectedHours.value)
      } else if (histErr) {
        errorMsg.value = formatApiError(histErr, selectedHours.value)
      }
    } catch (err) {
      if (isUnmounted || myRouteVersion !== routeVersion || err?.redirecting) return
      errorMsg.value = formatApiError(err, selectedHours.value)
    } finally {
      if (inFlightInitial === task) inFlightInitial = null
      if (!isUnmounted && myRouteVersion === routeVersion && myHistorySeq === historySeq) {
        historyLoading.value = false
      }
    }
  })()

  inFlightInitial = task
  return task
}

function refreshDetailOnVisible() {
  if (isUnmounted || document.hidden || wsTimedOut.value) return Promise.resolve()
  if (inFlightInitial) return inFlightInitial
  if (inFlightRefresh) return inFlightRefresh

  const myRouteVersion = routeVersion
  const myDetailVersion = ++detailVersion
  const targetBase = apiBase.value
  const task = (async () => {
    try {
      const cfg = await loadConfigOnce()
      if (isUnmounted || myRouteVersion !== routeVersion || myDetailVersion !== detailVersion) return
      const detail = await fetchServerDetail(serverId.value, cfg, targetBase)
      if (isUnmounted || myRouteVersion !== routeVersion || myDetailVersion !== detailVersion) return
      if (detail?.sysConfig) {
        syncDetailSysConfig(targetBase, detail.sysConfig)
      }
      nowTick.value = Date.now()
      if (detail) {
        server.value = detail
      }
      if (!document.hidden && !wsTimedOut.value && server.value) {
        connectWs()
      }
    } catch (err) {
      if (isUnmounted || myRouteVersion !== routeVersion || myDetailVersion !== detailVersion || err?.redirecting) return
      errorMsg.value = formatApiError(err, selectedHours.value)
    } finally {
      if (inFlightRefresh === task) inFlightRefresh = null
    }
  })()

  inFlightRefresh = task
  return task
}

function resumeWs() {
  wsTimedOut.value = false
  if (wsClient && !hiddenWhileTimedOut) {
    wsClient.resumeAfterTimeout()
    return
  }
  hiddenWhileTimedOut = false
  connectWs()
}

function handleVisibilityChange() {
  if (document.hidden) {
    stopClock()
    if (wsTimedOut.value) {
      hiddenWhileTimedOut = true
    }
    disconnectWs()
  } else {
    nowTick.value = Date.now()
    startClock()
    if (!wsTimedOut.value) {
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
    inFlightInitial = null
    inFlightRefresh = null
    disconnectWs()
    wsTimedOut.value = false
    hiddenWhileTimedOut = false
    server.value = null
    historyRows.value = []
    errorMsg.value = ''
    selectedHours.value = 0.167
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
})
</script>

<style scoped>
.spec-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px 16px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 12.5px;
}
@media (max-width: 820px) {
  .spec-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 520px) {
  .spec-grid {
    grid-template-columns: 1fr;
  }
}
.spec-k {
  display: inline-block;
  color: var(--muted-foreground);
  margin-right: 8px;
}
.spec-v {
  color: var(--foreground);
}
.charts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 900px) {
  .charts-grid {
    grid-template-columns: 1fr;
  }
}
</style>
