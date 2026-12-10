<template>
  <main class="container">
    <div v-if="errorMsg" class="banner error">
      <span>{{ errorMsg }}</span>
      <button class="btn" @click="reloadAll">{{ lang === 'zh' ? '重试' : 'Retry' }}</button>
    </div>

    <div v-if="partialWarning" class="banner">
      <span>{{ partialWarning }}</span>
      <button class="btn" @click="partialWarning = ''">{{ lang === 'zh' ? '关闭' : 'Dismiss' }}</button>
    </div>

    <div v-if="wsTimedOut" class="banner">
      <span>{{ lang === 'zh' ? '实时连接已达到站点配置的超时时长，已暂停推送以节省额度。是否继续实时刷新？' : 'Live WebSocket timed out per site settings. Resume real-time updates?' }}</span>
      <button class="btn btn-primary" @click="resumeWs">{{ lang === 'zh' ? '继续实时刷新' : 'Resume Live' }}</button>
    </div>

    <SummaryStrip
      v-if="themeOptions.showSummary"
      :servers="servers"
      :stats="stats"
      :speed-history="speedHistory"
      :now="nowTick"
      :lang="lang"
    />

    <!-- Filter Toolbar -->
    <div class="toolbar">
      <div class="filter-pills">
        <button
          class="filter-pill"
          :class="{ active: selectedGroup === '__all__' }"
          @click="selectedGroup = '__all__'"
        >
          {{ lang === 'zh' ? '全部' : 'All' }} ({{ servers.length }})
        </button>
        <button
          v-for="g in groups"
          :key="g"
          class="filter-pill"
          :class="{ active: selectedGroup === g }"
          @click="selectedGroup = g"
        >
          {{ g }}
        </button>
      </div>

      <div class="toolbar-right" style="display: flex; align-items: center; gap: 8px;">
        <input
          v-model.trim="searchQuery"
          type="search"
          class="search-input"
          :placeholder="lang === 'zh' ? '筛选节点名称 / 地区...' : 'Filter nodes...'"
        />
        <button
          class="btn"
          style="height: 30px; font-size: 12px;"
          @click="toggleViewMode"
        >
          {{ themeOptions.viewMode === 'grid' ? (lang === 'zh' ? '列表视图' : 'Table') : (lang === 'zh' ? '卡片视图' : 'Cards') }}
        </button>
      </div>
    </div>

    <!-- Loading Skeleton -->
    <div v-if="loading && servers.length === 0" class="cards-grid">
      <div v-for="i in 4" :key="i" class="card" style="min-height: 210px; opacity: 0.5;">
        <div style="height: 16px; width: 55%; background: var(--muted); border-radius: 4px;"></div>
        <div style="height: 12px; width: 40%; background: var(--muted); border-radius: 4px;"></div>
        <div style="height: 80px; background: var(--muted); border-radius: 6px; margin-top: 8px;"></div>
      </div>
    </div>

    <!-- Grid View -->
    <div
      v-else-if="themeOptions.viewMode === 'grid'"
      class="cards-grid"
      :class="{
        'density-3': themeOptions.gridColumns === 3,
        'is-compact': themeOptions.cardDensity === 'compact'
      }"
    >
      <ServerCard
        v-for="srv in filteredServers"
        :key="serverKey(srv._apiBase, srv.id)"
        :server="srv"
        :sys-config="getCardSysConfig(srv)"
        :show-three-net-on-card="themeOptions.showThreeNetOnCard"
        :show-price-and-expiry="themeOptions.showPriceAndExpiry"
        :blur-offline-cards="themeOptions.blurOfflineCards"
        :compact="themeOptions.cardDensity === 'compact'"
        :now="nowTick"
        :lang="lang"
        @select="goDetail"
      />
    </div>

    <!-- Compact Table View -->
    <div v-else class="table-wrap">
      <table class="nodes-table tnum">
        <thead>
          <tr>
            <th>{{ lang === 'zh' ? '节点' : 'Node' }}</th>
            <th>{{ lang === 'zh' ? '状态' : 'Status' }}</th>
            <th>CPU</th>
            <th>{{ lang === 'zh' ? '内存' : 'RAM' }}</th>
            <th>{{ lang === 'zh' ? '硬盘' : 'Disk' }}</th>
            <th>{{ lang === 'zh' ? '实时网速' : 'Speed' }}</th>
            <th v-if="showTrafficColumn">{{ lang === 'zh' ? '累计流量' : 'Traffic' }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="srv in filteredServers"
            :key="serverKey(srv._apiBase, srv.id)"
            :class="{ 'is-offline': !isServerOnline(srv, nowTick) }"
            @click="goDetail(srv)"
          >
            <td style="font-weight: 600;">
              <span>{{ srv.name || srv.id }}</span>
              <span v-if="String(srv.is_hidden) === '1'" class="pill hidden-pill">{{ lang === 'zh' ? '隐藏' : 'Hidden' }}</span>
            </td>
            <td>
              <span class="pill">
                <span class="status-dot" :class="isServerOnline(srv, nowTick) ? 'online' : 'offline'"></span>
                <span>{{ isServerOnline(srv, nowTick) ? formatUptime(srv.boot_time, lang) : (lang === 'zh' ? '离线' : 'Offline') }}</span>
              </span>
            </td>
            <td>{{ toNum(srv.cpu, 0).toFixed(1) }}%</td>
            <td>{{ formatPct(srv.ram_used, srv.ram_total) }}</td>
            <td>{{ formatPct(srv.disk_used, srv.disk_total) }}</td>
            <td>↓ {{ formatSpeed(isServerOnline(srv, nowTick) ? srv.net_in_speed : 0) }} / ↑ {{ formatSpeed(isServerOnline(srv, nowTick) ? srv.net_out_speed : 0) }}</td>
            <td v-if="showTrafficColumn" style="color: var(--muted-foreground);">
              <template v-if="getCardSysConfig(srv).show_tf !== false">
                ↓ {{ formatBytes(srv.net_rx) }} / ↑ {{ formatBytes(srv.net_tx) }}
              </template>
              <template v-else>-</template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </main>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import SummaryStrip from '../components/SummaryStrip.vue'
import ServerCard from '../components/ServerCard.vue'
import { fetchServers, getSiteConfig, loadConfigOnce, loadServersSnapshot, loadSiteConfigOnce, saveServersSnapshot } from '../utils/api.js'
import { preloadServerDetail } from '../router/index.js'
import { extractSampleMetrics, mergeServerMetrics } from '../utils/metrics.js'
import { formatBytes, formatSpeed, formatUptime, isServerOnline, normalizeTimestamp, pct, toNum } from '../utils/format.js'
import {
  getRuntimeSysConfig,
  lang,
  mergeRuntimeSysConfig,
  setSiteSysConfigs,
  setWsLiveState,
  sysConfig,
  themeOptions,
  updateThemeOptions
} from '../composables/useTheme.js'

const router = useRouter()
const loading = ref(true)
const errorMsg = ref('')
const partialWarning = ref('')
const servers = ref([])
const stats = ref(null)
const selectedGroup = ref('__all__')
const searchQuery = ref('')
const wsTimedOut = ref(false)
const speedHistory = ref([])
const nowTick = ref(Date.now())

let wsClients = []
const wsStatusByClient = new Map()
let pendingSiteConfigCount = 0
// 1-second batching buffer (Rule 10: Dashboard renders at most once per second)
const pendingBuffer = new Map()
let appliedFieldTs = new Map()
let flushTimer = null
let clockTimer = null
let isUnmounted = false
let loadVersion = 0
let wsConnectVersion = 0
let inFlightReload = null
let lastByBaseIds = null
let hiddenWhileTimedOut = false
let baselineStats = null
let baselineOnlineMap = new Map()
let cumulativeRxDelta = 0
let cumulativeTxDelta = 0

function getServerBaseTimestamp(server) {
  return Math.max(
    normalizeTimestamp(server?.sample_timestamp),
    normalizeTimestamp(server?.last_updated),
    normalizeTimestamp(server?.report_timestamp),
    normalizeTimestamp(server?.updated_at),
    normalizeTimestamp(server?.timestamp)
  )
}

function initAppliedFieldTimestamps(serverList) {
  const nextMap = new Map()
  for (const s of serverList) {
    const key = serverKey(s._apiBase, s.id)
    const baseTs = getServerBaseTimestamp(s)
    const fieldMap = new Map()
    if (baseTs > 0) {
      for (const [k, v] of Object.entries(s)) {
        if (v !== undefined && !k.startsWith('_')) {
          fieldMap.set(k, baseTs)
        }
      }
    }
    nextMap.set(key, fieldMap)
  }
  appliedFieldTs = nextMap
}

function serverKey(apiBase, id) {
  return `${apiBase || ''}::${String(id ?? '')}`
}

function getCardSysConfig(srv) {
  const baseCfg = getRuntimeSysConfig(srv?._apiBase)
  if (!srv?._siteSysConfig || typeof srv._siteSysConfig !== 'object') return baseCfg
  const merged = { ...baseCfg, ...srv._siteSysConfig }
  for (const key of ['show_price', 'show_expire', 'show_tf', 'show_three_net_details']) {
    const val = merged[key]
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase()
      if (normalized === 'true' || normalized === '1') merged[key] = true
      else if (normalized === 'false' || normalized === '0') merged[key] = false
    }
  }
  return merged
}

function formatPct(used, total) {
  const p = pct(used, total)
  return p === null ? '-' : `${p.toFixed(1)}%`
}

const groups = computed(() => {
  const set = new Set()
  for (const s of servers.value) {
    const g = (s.server_group || s.group || '').trim()
    if (g) set.add(g)
  }
  return Array.from(set)
})

const filteredServers = computed(() => {
  const q = searchQuery.value.toLowerCase()
  return servers.value.filter((s) => {
    if (selectedGroup.value !== '__all__') {
      const g = (s.server_group || s.group || '').trim()
      if (g !== selectedGroup.value) return false
    }
    if (q) {
      const tagsText = Array.isArray(s.tags) ? s.tags.join(' ') : (s.tags || '')
      const hay = `${s.name || ''} ${s.region || ''} ${s.country_code || ''} ${s.country || ''} ${s.os || ''} ${s.server_group || s.group || ''} ${tagsText}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
})

const showTrafficColumn = computed(() => {
  if (filteredServers.value.length === 0) {
    return sysConfig.show_tf !== false && sysConfig.show_tf !== 'false'
  }
  return filteredServers.value.some((srv) => getCardSysConfig(srv).show_tf !== false)
})

function reconcileStats(now = nowTick.value) {
  if (!baselineStats) return

  const total = toNum(baselineStats.total, servers.value.length)
  let nextOnline
  if (total === servers.value.length) {
    nextOnline = servers.value.filter((s) => isServerOnline(s, now)).length
  } else {
    let onlineDelta = 0
    for (const s of servers.value) {
      const key = serverKey(s._apiBase, s.id)
      const baseOnline = baselineOnlineMap.get(key)
      if (baseOnline === undefined) continue
      const currOnline = isServerOnline(s, now)
      if (currOnline !== baseOnline) {
        onlineDelta += currOnline ? 1 : -1
      }
    }
    nextOnline = Math.max(0, Math.min(total, toNum(baselineStats.online, 0) + onlineDelta))
  }

  const nextOffline = Math.max(0, total - nextOnline)
  const baseRx = toNum(baselineStats.globalNetRx, 0)
  const baseTx = toNum(baselineStats.globalNetTx, 0)
  const nextRx = baseRx > 0 ? Math.max(0, baseRx + cumulativeRxDelta) : baseRx
  const nextTx = baseTx > 0 ? Math.max(0, baseTx + cumulativeTxDelta) : baseTx

  const prev = stats.value
  if (
    !prev ||
    prev.online !== nextOnline ||
    prev.offline !== nextOffline ||
    prev.globalNetRx !== nextRx ||
    prev.globalNetTx !== nextTx
  ) {
    stats.value = {
      ...baselineStats,
      online: nextOnline,
      offline: nextOffline,
      globalNetRx: nextRx,
      globalNetTx: nextTx
    }
  }
}

function startClock() {
  if (clockTimer || isUnmounted || document.hidden) return
  // Pure local 30s clock for offline threshold expiry without any network/REST polling
  clockTimer = setInterval(() => {
    if (isUnmounted || document.hidden) {
      stopClock()
      return
    }
    nowTick.value = Date.now()
    reconcileStats(nowTick.value)
  }, 30000)
}

function stopClock() {
  if (clockTimer) {
    clearInterval(clockTimer)
    clockTimer = null
  }
}

function recordSpeedPoint(now = nowTick.value) {
  let rx = 0
  let tx = 0
  for (const s of servers.value) {
    if (isServerOnline(s, now)) {
      rx += toNum(s.net_in_speed, 0)
      tx += toNum(s.net_out_speed, 0)
    }
  }
  const next = speedHistory.value.concat([{ rx, tx }])
  speedHistory.value = next.slice(-24)
}

function flushBufferedUpdates() {
  flushTimer = null
  if (isUnmounted || document.hidden || pendingBuffer.size === 0) return

  const indexMap = new Map()
  servers.value.forEach((s, idx) => indexMap.set(serverKey(s._apiBase, s.id), idx))

  const nextList = servers.value.slice()
  const now = Date.now()
  let changed = false

  for (const [compositeKey, entry] of pendingBuffer.entries()) {
    const idx = indexMap.get(compositeKey)
    if (idx !== undefined) {
      const prev = nextList[idx]
      let appliedMap = appliedFieldTs.get(compositeKey)
      if (!appliedMap) {
        appliedMap = new Map()
        appliedFieldTs.set(compositeKey, appliedMap)
      }

      const acceptedMetrics = {}
      let acceptedCount = 0
      let maxAcceptedTs = 0

      for (const [k, v] of Object.entries(entry.metrics)) {
        if (v === undefined) continue
        const fTs = entry.fieldTs.get(k) || 0
        const appliedTs = appliedMap.get(k)
        if (fTs > 0 && appliedTs !== undefined && fTs < appliedTs) {
          continue
        }
        acceptedMetrics[k] = v
        acceptedCount += 1
        if (fTs > 0) {
          appliedMap.set(k, Math.max(appliedTs ?? 0, fTs))
          if (fTs > maxAcceptedTs) maxAcceptedTs = fTs
        }
      }

      if (acceptedCount > 0) {
        const next = mergeServerMetrics(prev, acceptedMetrics, maxAcceptedTs || entry.ts)
        if (acceptedMetrics.net_rx !== undefined) {
          cumulativeRxDelta += toNum(next.net_rx, 0) - toNum(prev.net_rx, 0)
        }
        if (acceptedMetrics.net_tx !== undefined) {
          cumulativeTxDelta += toNum(next.net_tx, 0) - toNum(prev.net_tx, 0)
        }
        nextList[idx] = next
        changed = true
      }
    }
  }
  pendingBuffer.clear()

  if (changed) {
    nowTick.value = now
    servers.value = nextList
    reconcileStats(now)
    recordSpeedPoint(now)
    syncDashboardWsLiveState(now)
  }
}

function handleBatchUpdate(apiBase, updates, msgTs) {
  if (isUnmounted || document.hidden) return
  const normalizedMsgTs = normalizeTimestamp(msgTs)

  for (const item of updates) {
    const rawId = item.serverId ?? item.id
    if (rawId === undefined || rawId === null || rawId === '' || !Array.isArray(item.samples) || item.samples.length === 0) continue
    const key = serverKey(apiBase, rawId)

    const normalizedSamples = item.samples
      .map((sample, order) => {
        const metrics = extractSampleMetrics(sample)
        if (!metrics) return null
        const ts = normalizeTimestamp(
          sample.ts ?? sample.timestamp ?? metrics.report_timestamp ?? metrics.last_updated ?? metrics.updated_at ?? metrics.timestamp ?? normalizedMsgTs
        )
        return { metrics, ts, order }
      })
      .filter(Boolean)
      .sort((a, b) => (a.ts - b.ts) || (a.order - b.order))

    if (normalizedSamples.length === 0) continue

    const existing = pendingBuffer.get(key)
    const entry = existing
      ? { metrics: { ...existing.metrics }, fieldTs: new Map(existing.fieldTs), ts: existing.ts }
      : { metrics: {}, fieldTs: new Map(), ts: 0 }
    const appliedMap = appliedFieldTs.get(key)

    for (const { metrics, ts: sampleTs } of normalizedSamples) {
      if (sampleTs === 0) {
        for (const [k, v] of Object.entries(metrics)) {
          if (v !== undefined) entry.metrics[k] = v
        }
        continue
      }

      let wroteAny = false
      for (const [k, v] of Object.entries(metrics)) {
        if (v === undefined) continue
        const bufferedTs = entry.fieldTs.get(k) ?? -Infinity
        const appliedTs = appliedMap?.get(k) ?? -Infinity
        if (sampleTs >= bufferedTs && sampleTs >= appliedTs) {
          entry.metrics[k] = v
          entry.fieldTs.set(k, sampleTs)
          wroteAny = true
        }
      }
      if (wroteAny && sampleTs > entry.ts) {
        entry.ts = sampleTs
      }
    }

    if (Object.keys(entry.metrics).length > 0) {
      pendingBuffer.set(key, entry)
    }
  }

  if (!flushTimer && pendingBuffer.size > 0) {
    flushTimer = setTimeout(flushBufferedUpdates, 1000)
  }
}

function syncDashboardWsLiveState(updatedAt) {
  if (isUnmounted) {
    setWsLiveState('idle', 0)
    return
  }
  const statuses = Array.from(wsStatusByClient.values())
  const hasConnected = statuses.includes('connected')
  const hasNonConnected = pendingSiteConfigCount > 0 || statuses.some((s) => s !== 'connected')
  if (hasConnected && hasNonConnected) {
    setWsLiveState('partial', updatedAt)
  } else if (hasConnected) {
    setWsLiveState('connected', updatedAt)
  } else if (pendingSiteConfigCount > 0 || statuses.includes('connecting')) {
    setWsLiveState('connecting', updatedAt)
  } else if (statuses.includes('disconnected')) {
    setWsLiveState('disconnected', updatedAt)
  } else if (wsTimedOut.value || statuses.includes('timeout')) {
    setWsLiveState('timeout')
  } else if (statuses.includes('failed')) {
    setWsLiveState('failed')
  } else if (statuses.includes('paused') || document.hidden) {
    setWsLiveState('paused')
  } else {
    setWsLiveState('idle', 0)
  }
}

function clearPendingWsUpdates() {
  pendingBuffer.clear()
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

function disconnectAllWs() {
  wsConnectVersion += 1
  pendingSiteConfigCount = 0
  clearPendingWsUpdates()
  wsClients.forEach((c) => c.disconnect())
  wsClients = []
  wsStatusByClient.clear()
  if (!isUnmounted) {
    if (wsTimedOut.value) {
      setWsLiveState('timeout')
    } else if (document.hidden) {
      setWsLiveState('paused')
    } else {
      setWsLiveState('idle', 0)
    }
  }
}

// The WebSocket client is loaded on demand: it is only needed after the
// first list render, so it stays out of the first-paint bundle.
let wsClientCtor = null
let wsClientCtorPromise = null
function loadWsClientCtor() {
  if (wsClientCtor) return Promise.resolve(wsClientCtor)
  wsClientCtorPromise ??= import('../utils/ws.js')
    .then((mod) => {
      wsClientCtor = mod.CFSMWebSocketClient
      return wsClientCtor
    })
    .catch((error) => {
      wsClientCtorPromise = null
      throw error
    })
  return wsClientCtorPromise
}

function connectAllWs(byBaseIds) {
  disconnectAllWs()
  const connectToken = wsConnectVersion
  wsTimedOut.value = false
  hiddenWhileTimedOut = false
  if (isUnmounted || document.hidden || !byBaseIds) return

  const openClientForBase = async (apiBase, ids, siteCfg) => {
    if (isUnmounted || document.hidden || wsTimedOut.value || connectToken !== wsConnectVersion) return
    const timeoutMinutes = Number(
      siteCfg?.frontend_ws_timeout_minutes ?? sysConfig.frontend_ws_timeout_minutes ?? 0
    )
    let CFSMWebSocketClient
    try {
      CFSMWebSocketClient = await loadWsClientCtor()
    } catch {
      return
    }
    if (isUnmounted || document.hidden || wsTimedOut.value || connectToken !== wsConnectVersion) return
    const client = new CFSMWebSocketClient({
      apiBase,
      scope: 'all',
      ids,
      timeoutMinutes,
      onBatchUpdate: (updates, msgTs) => handleBatchUpdate(apiBase, updates, msgTs),
      onStatusChange: (status) => {
        if (isUnmounted || !wsClients.includes(client)) return
        wsStatusByClient.set(client, status)
        syncDashboardWsLiveState(status === 'connected' ? Date.now() : undefined)
      },
      onTimeoutPrompt: () => {
        if (isUnmounted || !wsClients.includes(client)) return
        wsTimedOut.value = true
        wsStatusByClient.set(client, 'timeout')
        syncDashboardWsLiveState()
      }
    })
    wsClients.push(client)
    wsStatusByClient.set(client, 'connecting')
    syncDashboardWsLiveState()
    client.connect()
  }

  for (const [apiBase, ids] of Object.entries(byBaseIds)) {
    const cachedSiteCfg = typeof getSiteConfig === 'function' ? getSiteConfig(apiBase) : null
    if (cachedSiteCfg || typeof loadSiteConfigOnce !== 'function') {
      openClientForBase(apiBase, ids, cachedSiteCfg)
    } else {
      pendingSiteConfigCount += 1
      syncDashboardWsLiveState()
      Promise.resolve()
        .then(() => loadSiteConfigOnce(apiBase))
        .catch(() => null)
        .then((loadedCfg) => {
          if (connectToken !== wsConnectVersion) return
          pendingSiteConfigCount = Math.max(0, pendingSiteConfigCount - 1)
          if (isUnmounted || document.hidden || wsTimedOut.value) {
            syncDashboardWsLiveState()
            return
          }
          const resolvedCfg = (typeof getSiteConfig === 'function' ? getSiteConfig(apiBase) : null) || loadedCfg
          openClientForBase(apiBase, ids, resolvedCfg)
        })
    }
  }
}

function applyServersResult(res, { connectWs = true } = {}) {
  mergeRuntimeSysConfig(res.sysConfig)
  if (res.sysConfigByBase) {
    setSiteSysConfigs(res.sysConfigByBase)
  }
  const snapNow = Date.now()
  nowTick.value = snapNow
  servers.value = res.servers
  initAppliedFieldTimestamps(res.servers)
  lastByBaseIds = res.byBaseIds || null
  baselineStats = res.stats ? { ...res.stats } : null
  baselineOnlineMap = new Map(
    res.servers.map((s) => [serverKey(s._apiBase, s.id), isServerOnline(s, snapNow)])
  )
  cumulativeRxDelta = 0
  cumulativeTxDelta = 0
  stats.value = res.stats ? { ...res.stats } : null
  reconcileStats(snapNow)
  recordSpeedPoint(snapNow)
  if (connectWs && !document.hidden && !wsTimedOut.value) {
    connectAllWs(res.byBaseIds)
    startClock()
  }
}

let detailPreloadScheduled = false
function scheduleDetailPreload() {
  if (detailPreloadScheduled || isUnmounted) return
  detailPreloadScheduled = true
  const preload = () => {
    if (!isUnmounted) preloadServerDetail().catch(() => {})
  }
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    window.requestIdleCallback(preload, { timeout: 3000 })
  } else {
    setTimeout(preload, 1500)
  }
}

function reloadAll() {
  if (isUnmounted) return Promise.resolve()
  if (inFlightReload) return inFlightReload

  const myVersion = ++loadVersion
  loading.value = true
  errorMsg.value = ''
  partialWarning.value = ''

  // Paint the last known node list immediately on a cold open; the fresh
  // fetch below replaces it and only then connects WebSocket.
  if (servers.value.length === 0) {
    const snapshot = loadServersSnapshot()
    if (snapshot) {
      applyServersResult(snapshot, { connectWs: false })
    }
  }

  const task = (async () => {
    try {
      // Config still resolves first (private/Turnstile ordering), but both
      // requests were already started by the boot script in index.html, so
      // fetchServers usually just consumes the early servers result.
      const cfg = await loadConfigOnce()
      if (isUnmounted || myVersion !== loadVersion) return
      const res = await fetchServers(cfg)
      if (isUnmounted || myVersion !== loadVersion) return

      applyServersResult(res)
      saveServersSnapshot(res, cfg)

      if (Array.isArray(res.errors) && res.errors.length > 0) {
        partialWarning.value = lang.value === 'zh'
          ? `部分站点数据加载失败（${res.errors.length} 个），已展示其余可用节点。`
          : `Failed to load ${res.errors.length} site(s); showing available nodes.`
      }
      scheduleDetailPreload()
    } catch (err) {
      if (isUnmounted || myVersion !== loadVersion || err?.redirecting) return
      errorMsg.value = err?.message || (lang.value === 'zh' ? '加载节点列表失败' : 'Failed to load servers')
    } finally {
      if (inFlightReload === task) inFlightReload = null
      if (!isUnmounted && myVersion === loadVersion) {
        loading.value = false
      }
    }
  })()

  inFlightReload = task
  return task
}

function resumeWs() {
  wsTimedOut.value = false
  if (wsClients.length > 0 && !hiddenWhileTimedOut) {
    wsClients.forEach((c) => c.resumeAfterTimeout())
    return
  }
  hiddenWhileTimedOut = false
  if (lastByBaseIds && Object.keys(lastByBaseIds).length > 0) {
    connectAllWs(lastByBaseIds)
  } else {
    reloadAll()
  }
}

function handleVisibilityChange() {
  if (document.hidden) {
    // Rule 6: Close WS when page hidden, discard queued WS frames, preserve static last data and timeout state
    stopClock()
    if (wsTimedOut.value) {
      hiddenWhileTimedOut = true
    }
    disconnectAllWs()
  } else {
    nowTick.value = Date.now()
    reconcileStats(nowTick.value)
    startClock()
    if (!wsTimedOut.value) {
      // Rule 6: Re-sync once via REST then reconnect WS
      reloadAll()
    }
  }
}

function toggleViewMode() {
  const next = themeOptions.viewMode === 'grid' ? 'table' : 'grid'
  updateThemeOptions({ viewMode: next }, false)
}

function goDetail(srv) {
  router.push({ path: `/server/${encodeURIComponent(srv.id)}`, query: srv._apiBase ? { base: srv._apiBase } : {} })
}

onMounted(() => {
  reloadAll()
  if (!document.hidden) {
    startClock()
  }
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onBeforeUnmount(() => {
  isUnmounted = true
  loadVersion += 1
  inFlightReload = null
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  stopClock()
  disconnectAllWs()
  setWsLiveState('idle', 0)
})
</script>

<style scoped>
.hidden-pill {
  margin-left: 6px;
  font-size: 10px;
  height: 18px;
  padding: 0 6px;
}
</style>
