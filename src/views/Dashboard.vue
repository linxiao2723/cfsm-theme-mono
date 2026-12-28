<template>
  <main class="container" :data-snapshot="isShowingSnapshot ? '1' : null">
    <div v-if="errorMsg" class="banner error">
      <span>{{ errorMsg }}</span>
      <button class="btn" @click="reloadAll({ force: true })">{{ lang === 'zh' ? '重试' : 'Retry' }}</button>
    </div>

    <div v-if="wsModuleError" class="banner error">
      <span>{{ wsModuleError }}</span>
      <button class="btn" @click="retryWsModuleLoad">{{ lang === 'zh' ? '重试实时连接' : 'Retry Live' }}</button>
    </div>

    <div v-if="secondaryConfigWarning" class="banner">
      <span>{{ secondaryConfigWarning }}</span>
      <button class="btn" @click="retrySecondaryConfigs">{{ lang === 'zh' ? '重试副站配置' : 'Retry Site Config' }}</button>
    </div>

    <div v-if="partialWarning" class="banner">
      <span>{{ partialWarning }}</span>
      <button class="btn" @click="partialWarning = ''">{{ lang === 'zh' ? '关闭' : 'Dismiss' }}</button>
    </div>

    <div v-if="truncatedSubWarning" class="banner">
      <span>{{ truncatedSubWarning }}</span>
      <button class="btn" @click="truncatedNoticeDismissed = true">{{ lang === 'zh' ? '知道了' : 'Dismiss' }}</button>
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
      :filtering-offline="statusFilter === 'offline'"
      :now="nowTick"
      :lang="lang"
      @filter-offline="toggleOfflineFilter"
      @select-busiest="goDetail"
    />

    <!-- Filter & Sort Toolbar -->
    <div class="toolbar">
      <GlassSegments v-model="selectedGroup" class="filter-pills" :options="groupOptions"
        :label="lang === 'zh' ? '节点分组' : 'Node groups'" />

      <div class="toolbar-right">
        <input
          v-model.trim="searchQuery"
          type="search"
          class="search-input"
          :placeholder="lang === 'zh' ? '筛选节点名称 / 地区...' : 'Filter nodes...'"
        />
        <div class="sort-control">
          <select
            v-model="sortBy"
            class="sort-select"
            :aria-label="lang === 'zh' ? '排序字段' : 'Sort nodes by'"
          >
            <option value="default">{{ lang === 'zh' ? '默认排序' : 'Default' }}</option>
            <option value="status">{{ lang === 'zh' ? '按状态' : 'Status' }}</option>
            <option value="cpu">CPU</option>
            <option value="ram">{{ lang === 'zh' ? '按内存' : 'RAM' }}</option>
            <option value="disk">{{ lang === 'zh' ? '按硬盘' : 'Disk' }}</option>
            <option value="speed">{{ lang === 'zh' ? '按网速' : 'Speed' }}</option>
            <option value="traffic">{{ lang === 'zh' ? '按流量' : 'Traffic' }}</option>
          </select>
          <button
            v-if="sortBy !== 'default'"
            type="button"
            class="btn sort-dir-btn"
            :aria-label="sortDir === 'desc' ? (lang === 'zh' ? '当前降序，点击切换升序' : 'Descending, switch to ascending') : (lang === 'zh' ? '当前升序，点击切换降序' : 'Ascending, switch to descending')"
            :title="sortDir === 'desc' ? (lang === 'zh' ? '降序' : 'Descending') : (lang === 'zh' ? '升序' : 'Ascending')"
            @click="sortDir = sortDir === 'desc' ? 'asc' : 'desc'"
          >
            {{ sortDir === 'desc' ? '↓' : '↑' }}
          </button>
        </div>
        <GlassSegments class="view-segments" :model-value="themeOptions.viewMode"
          :label="lang === 'zh' ? '首页视图模式' : 'Dashboard View'"
          :options="[{ value: 'grid', label: lang === 'zh' ? '卡片' : 'Cards' }, { value: 'table', label: lang === 'zh' ? '列表' : 'Table' }]"
          @update:model-value="viewMode => updateThemeOptions({ viewMode }, false)" />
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

    <!-- Empty State -->
    <section v-else-if="sortedServers.length === 0" class="panel empty-state">
      <div class="empty-title">
        <template v-if="servers.length > 0 && hasActiveFilters">
          {{ lang === 'zh' ? '没有匹配的节点' : 'No matching nodes' }}
        </template>
        <template v-else>
          {{ lang === 'zh' ? '暂无可用节点' : 'No nodes available' }}
        </template>
      </div>
      <div class="empty-sub">
        <template v-if="servers.length > 0 && hasActiveFilters">
          {{ lang === 'zh' ? '请调整筛选条件或重置筛选查看全部节点。' : 'Try adjusting your filters or reset to view all nodes.' }}
        </template>
        <template v-else>
          {{ lang === 'zh' ? '当前站点尚未返回节点数据。' : 'This site has not reported any nodes yet.' }}
        </template>
      </div>
      <button v-if="servers.length > 0 && hasActiveFilters" type="button" class="btn btn-primary" @click="resetFilters">
        {{ lang === 'zh' ? '重置筛选' : 'Reset Filters' }}
      </button>
    </section>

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
        v-for="srv in sortedServers"
        :key="serverKey(srv._apiBase, srv.id)"
        :server="srv"
        :sys-config="cardSysConfigByBase[srv._apiBase || ''] || defaultCardSysConfig"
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
            <th class="sortable-th" @click="toggleColumnSort('status')">
              {{ lang === 'zh' ? '状态' : 'Status' }}<span v-if="sortBy === 'status'" class="sort-arrow">{{ sortDir === 'desc' ? ' ↓' : ' ↑' }}</span>
            </th>
            <th class="sortable-th" @click="toggleColumnSort('cpu')">
              CPU<span v-if="sortBy === 'cpu'" class="sort-arrow">{{ sortDir === 'desc' ? ' ↓' : ' ↑' }}</span>
            </th>
            <th class="sortable-th" @click="toggleColumnSort('ram')">
              {{ lang === 'zh' ? '内存' : 'RAM' }}<span v-if="sortBy === 'ram'" class="sort-arrow">{{ sortDir === 'desc' ? ' ↓' : ' ↑' }}</span>
            </th>
            <th class="sortable-th" @click="toggleColumnSort('disk')">
              {{ lang === 'zh' ? '硬盘' : 'Disk' }}<span v-if="sortBy === 'disk'" class="sort-arrow">{{ sortDir === 'desc' ? ' ↓' : ' ↑' }}</span>
            </th>
            <th class="sortable-th" @click="toggleColumnSort('speed')">
              {{ lang === 'zh' ? '实时网速' : 'Speed' }}<span v-if="sortBy === 'speed'" class="sort-arrow">{{ sortDir === 'desc' ? ' ↓' : ' ↑' }}</span>
            </th>
            <th v-if="showTrafficColumn" class="sortable-th" @click="toggleColumnSort('traffic')">
              {{ lang === 'zh' ? '累计流量' : 'Traffic' }}<span v-if="sortBy === 'traffic'" class="sort-arrow">{{ sortDir === 'desc' ? ' ↓' : ' ↑' }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in tableRows"
            :key="row.key"
            :class="{ 'is-offline': !row.online }"
            @click="goDetail(row.srv)"
          >
            <td style="font-weight: 600;">
              <span>{{ row.name }}</span>
              <span v-if="row.isHidden" class="pill hidden-pill">{{ lang === 'zh' ? '隐藏' : 'Hidden' }}</span>
            </td>
            <td class="col-status">
              <span class="pill table-status-pill">
                <span class="status-dot" :class="row.online ? 'online' : 'offline'"></span>
                <span>{{ row.statusText }}</span>
              </span>
            </td>
            <td class="col-num">{{ row.cpuText }}</td>
            <td class="col-num">{{ row.ramText }}</td>
            <td class="col-num">{{ row.diskText }}</td>
            <td class="col-speed">↓ {{ row.speedInText }} / ↑ {{ row.speedOutText }}</td>
            <td v-if="showTrafficColumn" class="col-traffic" style="color: var(--muted-foreground);">
              <template v-if="row.showTf">
                ↓ {{ row.rxText }} / ↑ {{ row.txText }}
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
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import SummaryStrip from '../components/SummaryStrip.vue'
import GlassSegments from '../components/GlassSegments.vue'
import ServerCard from '../components/ServerCard.vue'
import {
  clearServersSnapshot,
  clearSiteConfigError,
  fetchServers,
  getCachedServers,
  getSiteConfig,
  getSiteConfigError,
  loadConfigOnce,
  loadServersSnapshot,
  loadSiteConfigOnce,
  revokedBaseEvent,
  snapshotInvalidationVersion,
  syncCachedOnlineStats,
  syncCachedServersBatch
} from '../utils/api.js'
import { getApiBases, getPrimaryApiBase } from '../utils/config.js'
import {
  clearWsTimedOut,
  getApiBaseKey,
  getAuthGeneration,
  getJwtToken,
  isWsTimedOut,
  markWsHiddenWhileTimedOut,
  wasWsHiddenWhileTimedOut
} from '../utils/http.js'
import { preloadServerDetail } from '../router/index.js'
import { createIncrementalMetricsMerger } from '../utils/metrics.js'
import { formatBytes, formatSpeed, formatUptime, isServerOnline, pct, toNum } from '../utils/format.js'
import {
  getRuntimeSysConfig,
  lang,
  mergeRuntimeSysConfig,
  setSiteSysConfigs,
  setWsLiveState,
  siteSysConfigs,
  sysConfig,
  themeOptions,
  updateThemeOptions
} from '../composables/useTheme.js'

const MAX_WS_SUBSCRIPTION_IDS = 500

const router = useRouter()
const loading = ref(true)
const errorMsg = ref('')
const wsModuleError = ref('')
const partialWarning = ref('')
const failedConfigBases = ref([])
const truncatedSubCount = ref(0)
const truncatedNoticeDismissed = ref(false)
const servers = ref([])
const stats = ref(null)
const selectedGroup = ref('__all__')
const searchQuery = ref('')
const statusFilter = ref('all') // 'all' | 'offline'
const sortBy = ref('default') // 'default' | 'status' | 'cpu' | 'ram' | 'disk' | 'speed' | 'traffic'
const sortDir = ref('desc') // 'asc' | 'desc'
const timedOutBasesList = ref([])
const wsTimedOut = computed(() => timedOutBasesList.value.length > 0)
const isShowingSnapshot = ref(false)
const speedHistory = ref([])
const nowTick = ref(Date.now())

// Decoupled per-base sysConfig snapshot updated ONLY on REST / cache loads (never on WS ticks).
const siteSysConfigsFromServers = ref(Object.create(null))

const wsClientsByBase = new Map()
const wsStatusByBase = new Map()
const metricsMerger = createIncrementalMetricsMerger()
let pendingSiteLoadCount = 0
let flushTimer = null
let clockTimer = null
let isUnmounted = false
const loadVersionByBase = new Map()
const wsConnectVersionByBase = new Map()
let activeReloadCount = 0
let inFlightFullReload = null

function bumpLoadVersions(bases) {
  const tokens = new Map()
  for (const b of bases) {
    const key = getApiBaseKey(b)
    if (!key) continue
    const next = (loadVersionByBase.get(key) || 0) + 1
    loadVersionByBase.set(key, next)
    tokens.set(key, next)
  }
  return tokens
}

function isBaseLoadCurrent(base, tokens) {
  const key = getApiBaseKey(base)
  return Boolean(key) && tokens.has(key) && loadVersionByBase.get(key) === tokens.get(key)
}

function hasAnyCurrentBase(tokens) {
  for (const [key, ver] of tokens.entries()) {
    if (loadVersionByBase.get(key) === ver) return true
  }
  return false
}

function bumpWsConnectVersion(base) {
  const key = getApiBaseKey(base)
  const next = (wsConnectVersionByBase.get(key) || 0) + 1
  wsConnectVersionByBase.set(key, next)
  return next
}

function getWsConnectVersion(base) {
  return wsConnectVersionByBase.get(getApiBaseKey(base)) || 0
}
let lastByBaseIds = null
let baselineStats = null
let baselineOnlineMap = new Map()
let cumulativeRxDelta = 0
let cumulativeTxDelta = 0

function serverKey(apiBase, id) {
  return `${apiBase || ''}::${String(id ?? '')}`
}

function isPrimaryBase(apiBase) {
  return getApiBaseKey(apiBase) === getPrimaryApiBase()
}

function updateTruncatedSubCount() {
  if (!lastByBaseIds) {
    truncatedSubCount.value = 0
    return
  }
  let extra = 0
  for (const ids of Object.values(lastByBaseIds)) {
    if (Array.isArray(ids) && ids.length > MAX_WS_SUBSCRIPTION_IDS) {
      extra += ids.length - MAX_WS_SUBSCRIPTION_IDS
    }
  }
  truncatedSubCount.value = extra
}

const truncatedSubWarning = computed(() => {
  if (truncatedNoticeDismissed.value || truncatedSubCount.value <= 0) return ''
  return lang.value === 'zh'
    ? `单站节点数超过 ${MAX_WS_SUBSCRIPTION_IDS} 台，实时推送仅订阅每站前 ${MAX_WS_SUBSCRIPTION_IDS} 台（其余 ${truncatedSubCount.value} 台将以列表快照展示）。`
    : `More than ${MAX_WS_SUBSCRIPTION_IDS} nodes on a site; live WebSocket subscribes to the first ${MAX_WS_SUBSCRIPTION_IDS} per site (${truncatedSubCount.value} omitted from live push).`
})

const secondaryConfigWarning = computed(() => {
  const count = failedConfigBases.value.length
  if (count === 0) return ''
  return lang.value === 'zh'
    ? `${count} 个副站的 /api/config 加载失败，已暂停建立该副站实时连接。`
    : `Failed to load /api/config for ${count} secondary site(s); live WebSocket paused for those site(s).`
})

function clearSnapshotDisplay() {
  isShowingSnapshot.value = false
  servers.value = []
  stats.value = null
  speedHistory.value = []
  baselineStats = null
  baselineOnlineMap.clear()
  lastByBaseIds = null
  truncatedSubCount.value = 0
  siteSysConfigsFromServers.value = Object.create(null)
  metricsMerger.reset()
}

watch(
  snapshotInvalidationVersion,
  () => {
    if (isShowingSnapshot.value) {
      clearSnapshotDisplay()
    }
  },
  { flush: 'sync' }
)

watch(
  revokedBaseEvent,
  (ev) => {
    if (!ev || !ev.seq) return
    if (ev.snapshotOnly && !isShowingSnapshot.value) return
    if (ev.all) {
      clearSnapshotDisplay()
      disconnectAllWs()
      return
    }
    const target = getApiBaseKey(ev.apiBase)
    if (!target) return
    const client = wsClientsByBase.get(target)
    if (client) {
      client.disconnect(isWsTimedOut(target))
      wsClientsByBase.delete(target)
    }
    wsStatusByBase.delete(target)
    failedConfigBases.value = failedConfigBases.value.filter((b) => b !== target)
    if (lastByBaseIds && Object.prototype.hasOwnProperty.call(lastByBaseIds, target)) {
      const nextIds = { ...lastByBaseIds }
      delete nextIds[target]
      lastByBaseIds = nextIds
      updateTruncatedSubCount()
    }
    if (servers.value.length > 0) {
      const primary = getPrimaryApiBase()
      const remaining = servers.value.filter((s) => getApiBaseKey(s._apiBase || primary) !== target)
      if (remaining.length !== servers.value.length) {
        servers.value = remaining
        for (const key of Array.from(baselineOnlineMap.keys())) {
          if (key.startsWith(`${target}::`)) {
            baselineOnlineMap.delete(key)
            metricsMerger.clearKey(key)
          }
        }
        if (remaining.length === 0) {
          isShowingSnapshot.value = false
          stats.value = null
          baselineStats = null
        }
      }
    }
    syncDashboardWsLiveState()
  },
  { flush: 'sync' }
)

function normalizeCardSysConfig(runtimeCfg, siteSysConfig) {
  const merged = siteSysConfig && typeof siteSysConfig === 'object'
    ? { ...runtimeCfg, ...siteSysConfig }
    : { ...runtimeCfg }
  for (const key of ['show_price', 'show_expire', 'show_tf']) {
    const val = merged[key]
    if (typeof val === 'string') {
      const normalized = val.trim().toLowerCase()
      if (normalized === 'true' || normalized === '1') merged[key] = true
      else if (normalized === 'false' || normalized === '0') merged[key] = false
    }
  }
  merged.show_three_net_details = merged.show_three_net_details === true
  return merged
}

// Stable per-apiBase config map derived strictly from site configs & sysConfig
// (never depends on servers.value so WS CPU/RAM pushes never rebuild card :sys-config refs).
const defaultCardSysConfig = computed(() => normalizeCardSysConfig(getRuntimeSysConfig(''), null))

const cardSysConfigByBase = computed(() => {
  const map = Object.create(null)
  const bases = new Set([
    ...getApiBases(),
    ...Object.keys(siteSysConfigs),
    ...Object.keys(siteSysConfigsFromServers.value)
  ])
  for (const base of bases) {
    map[base] = normalizeCardSysConfig(
      getRuntimeSysConfig(base),
      siteSysConfigsFromServers.value[base] || null
    )
  }
  return map
})

function formatPct(used, total) {
  const p = pct(used, total)
  return p === null ? '-' : `${p.toFixed(1)}%`
}

const hasActiveFilters = computed(() => {
  return selectedGroup.value !== '__all__' || searchQuery.value !== '' || statusFilter.value !== 'all'
})

function resetFilters() {
  selectedGroup.value = '__all__'
  searchQuery.value = ''
  statusFilter.value = 'all'
}

function toggleOfflineFilter() {
  statusFilter.value = statusFilter.value === 'offline' ? 'all' : 'offline'
}

function toggleColumnSort(column) {
  if (sortBy.value === column) {
    if (sortDir.value === 'desc') {
      sortDir.value = 'asc'
    } else {
      sortBy.value = 'default'
      sortDir.value = 'desc'
    }
  } else {
    sortBy.value = column
    sortDir.value = 'desc'
  }
}

const groupOptions = computed(() => {
  const set = new Set()
  for (const s of servers.value) {
    const g = s._group !== undefined ? s._group : String(s.server_group || s.group || '').trim()
    if (g) set.add(g)
  }
  return [
    { value: '__all__', label: `${lang.value === 'zh' ? '全部' : 'All'} (${servers.value.length})` },
    ...Array.from(set, value => ({ value, label: value }))
  ]
})

const filteredServers = computed(() => {
  const q = searchQuery.value.toLowerCase()
  const group = selectedGroup.value
  const offlineOnly = statusFilter.value === 'offline'
  const now = nowTick.value
  return servers.value.filter((s) => {
    if (group !== '__all__') {
      const g = s._group !== undefined ? s._group : String(s.server_group || s.group || '').trim()
      if (g !== group) return false
    }
    if (offlineOnly && isServerOnline(s, now)) return false
    if (q) {
      let hay = s._searchHay
      if (hay === undefined) {
        const tagsText = Array.isArray(s.tags) ? s.tags.join(' ') : (s.tags || '')
        hay = `${s.name || ''} ${s.region || ''} ${s.country_code || ''} ${s.country || ''} ${s.os || ''} ${s.server_group || s.group || ''} ${tagsText}`.toLowerCase()
      }
      if (!hay.includes(q)) return false
    }
    return true
  })
})

function sortMetricValue(s, field, now) {
  switch (field) {
    case 'status':
      return isServerOnline(s, now) ? 1 : 0
    case 'cpu':
      return toNum(s.cpu, -1)
    case 'ram':
      return pct(s.ram_used, s.ram_total) ?? -1
    case 'disk':
      return pct(s.disk_used, s.disk_total) ?? -1
    case 'speed':
      return isServerOnline(s, now) ? (toNum(s.net_in_speed, 0) + toNum(s.net_out_speed, 0)) : -1
    case 'traffic':
      return toNum(s.net_rx, 0) + toNum(s.net_tx, 0)
    default:
      return 0
  }
}

const sortedServers = computed(() => {
  const list = filteredServers.value
  if (sortBy.value === 'default' || list.length <= 1) return list
  const field = sortBy.value
  const dir = sortDir.value === 'asc' ? 1 : -1
  const now = nowTick.value
  return list.slice().sort((a, b) => {
    const va = sortMetricValue(a, field, now)
    const vb = sortMetricValue(b, field, now)
    if (va !== vb) return (va - vb) * dir
    return toNum(a.sort_order, 0) - toNum(b.sort_order, 0)
  })
})

const showTrafficColumn = computed(() => {
  const cfgMap = cardSysConfigByBase.value
  if (sortedServers.value.length === 0) {
    return sysConfig.show_tf !== false && sysConfig.show_tf !== 'false'
  }
  return sortedServers.value.some((srv) => (cfgMap[srv._apiBase || ''] || defaultCardSysConfig.value).show_tf !== false)
})

// Precompute table rows with a single isServerOnline evaluation per row.
const tableRows = computed(() => {
  const now = nowTick.value
  const currentLang = lang.value
  const cfgMap = cardSysConfigByBase.value
  const fallbackCfg = defaultCardSysConfig.value
  return sortedServers.value.map((srv) => {
    const online = isServerOnline(srv, now)
    const cfg = cfgMap[srv._apiBase || ''] || fallbackCfg
    return {
      srv,
      key: serverKey(srv._apiBase, srv.id),
      name: srv.name || srv.id,
      isHidden: String(srv.is_hidden) === '1',
      online,
      statusText: online ? formatUptime(srv.boot_time, currentLang) : (currentLang === 'zh' ? '离线' : 'Offline'),
      cpuText: `${toNum(srv.cpu, 0).toFixed(1)}%`,
      ramText: formatPct(srv.ram_used, srv.ram_total),
      diskText: formatPct(srv.disk_used, srv.disk_total),
      speedInText: formatSpeed(online ? srv.net_in_speed : 0),
      speedOutText: formatSpeed(online ? srv.net_out_speed : 0),
      showTf: cfg.show_tf !== false,
      rxText: formatBytes(srv.net_rx),
      txText: formatBytes(srv.net_tx)
    }
  })
})

function reconcileStats(now = nowTick.value) {
  if (!baselineStats) return

  // Preserve backend stats.online baseline; adjust strictly by observed
  // online<->offline transitions from the initial REST baseline.
  const total = toNum(baselineStats.total, servers.value.length)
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
  const nextOnline = Math.max(0, Math.min(total, toNum(baselineStats.online, 0) + onlineDelta))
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
  // Pure local 20s clock for offline threshold expiry without any network/REST polling.
  clockTimer = setInterval(() => {
    if (isUnmounted || document.hidden) {
      stopClock()
      return
    }
    nowTick.value = Date.now()
    reconcileStats(nowTick.value)
    syncCachedOnlineStats(nowTick.value)
  }, 20000)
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
  if (isUnmounted || document.hidden || !metricsMerger.hasPending()) return

  const indexMap = new Map()
  servers.value.forEach((s, idx) => indexMap.set(serverKey(s._apiBase, s.id), idx))

  const nextList = servers.value.slice()
  const now = Date.now()
  const changedServers = []

  for (const compositeKey of metricsMerger.pendingKeys()) {
    const idx = indexMap.get(compositeKey)
    if (idx === undefined) {
      metricsMerger.clearKey(compositeKey)
      continue
    }
    const prev = nextList[idx]
    const result = metricsMerger.flushKey(compositeKey, prev)
    if (result.changed) {
      if (result.acceptedMetrics.net_rx !== undefined) {
        cumulativeRxDelta += toNum(result.server.net_rx, 0) - toNum(prev.net_rx, 0)
      }
      if (result.acceptedMetrics.net_tx !== undefined) {
        cumulativeTxDelta += toNum(result.server.net_tx, 0) - toNum(prev.net_tx, 0)
      }
      nextList[idx] = result.server
      changedServers.push(result.server)
    }
  }
  metricsMerger.clearPending()

  if (changedServers.length > 0) {
    // Do NOT mutate nowTick here: keeps unchanged & off-screen cards from re-rendering every second.
    servers.value = nextList
    syncCachedServersBatch(changedServers, now)
    reconcileStats(now)
    recordSpeedPoint(now)
    syncDashboardWsLiveState(now)
  }
}

function handleBatchUpdate(apiBase, updates, msgTs) {
  if (isUnmounted || document.hidden) return

  for (const item of updates) {
    const rawId = item.serverId ?? item.id
    if (rawId === undefined || rawId === null || rawId === '' || !Array.isArray(item.samples) || item.samples.length === 0) continue
    const key = serverKey(apiBase, rawId)
    metricsMerger.bufferSamples(key, item.samples, msgTs)
  }

  if (!flushTimer && metricsMerger.hasPending()) {
    flushTimer = setTimeout(flushBufferedUpdates, 1000)
  }
}

function refreshTimedOutList() {
  const activeBases = lastByBaseIds ? Object.keys(lastByBaseIds) : []
  timedOutBasesList.value = activeBases.filter((base) => isWsTimedOut(base))
}

function syncDashboardWsLiveState(updatedAt) {
  if (isUnmounted) {
    setWsLiveState('idle', 0)
    return
  }
  refreshTimedOutList()
  const statuses = Array.from(wsStatusByBase.values())
  const hasConnected = statuses.includes('connected')
  const hasNonConnected = pendingSiteLoadCount > 0 || statuses.some((s) => s !== 'connected')
  if (hasConnected && hasNonConnected) {
    setWsLiveState('partial', updatedAt)
  } else if (hasConnected) {
    setWsLiveState('connected', updatedAt)
  } else if (pendingSiteLoadCount > 0 || statuses.includes('connecting')) {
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
  metricsMerger.clearPending()
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

function disconnectAllWs() {
  const allKnownBases = new Set([
    ...getApiBases(),
    ...wsClientsByBase.keys(),
    ...wsStatusByBase.keys(),
    ...wsConnectVersionByBase.keys()
  ])
  for (const base of allKnownBases) {
    bumpWsConnectVersion(base)
  }
  clearPendingWsUpdates()
  for (const client of wsClientsByBase.values()) {
    client.disconnect(isWsTimedOut(client.apiBase))
  }
  wsClientsByBase.clear()
  wsStatusByBase.clear()
  refreshTimedOutList()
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

async function openClientForBase(apiBase, ids, connectToken = null, startAuthGen = getAuthGeneration()) {
  const baseKey = getApiBaseKey(apiBase)
  const myToken = connectToken ?? bumpWsConnectVersion(baseKey)
  if (
    isUnmounted ||
    document.hidden ||
    myToken !== getWsConnectVersion(baseKey) ||
    getAuthGeneration() !== startAuthGen
  ) {
    return
  }
  if (isWsTimedOut(baseKey)) {
    wsStatusByBase.set(baseKey, 'timeout')
    syncDashboardWsLiveState()
    return
  }

  // Secondary /api/config already failed (e.g. 503): stop immediately without re-probing /api/config.
  if (!isPrimaryBase(baseKey) && getSiteConfigError(baseKey)) {
    wsStatusByBase.set(baseKey, 'failed')
    if (!failedConfigBases.value.includes(baseKey)) {
      failedConfigBases.value = [...failedConfigBases.value, baseKey]
    }
    syncDashboardWsLiveState()
    return
  }

  let siteCfg = typeof getSiteConfig === 'function' ? getSiteConfig(baseKey) : null
  if (!siteCfg && typeof loadSiteConfigOnce === 'function') {
    wsStatusByBase.set(baseKey, 'connecting')
    syncDashboardWsLiveState()
    try {
      siteCfg = await loadSiteConfigOnce(baseKey)
    } catch {
      siteCfg = null
    }
    if (
      isUnmounted ||
      document.hidden ||
      myToken !== getWsConnectVersion(baseKey) ||
      getAuthGeneration() !== startAuthGen ||
      isWsTimedOut(baseKey)
    ) {
      syncDashboardWsLiveState()
      return
    }
    siteCfg = (typeof getSiteConfig === 'function' ? getSiteConfig(baseKey) : null) || siteCfg
  }

  // Secondary /api/config failed: do NOT fall back to primary's WS timeout or open WS blindly.
  if (!isPrimaryBase(baseKey) && !siteCfg) {
    wsStatusByBase.set(baseKey, 'failed')
    if (!failedConfigBases.value.includes(baseKey)) {
      failedConfigBases.value = [...failedConfigBases.value, baseKey]
    }
    syncDashboardWsLiveState()
    return
  }
  if (failedConfigBases.value.includes(baseKey)) {
    failedConfigBases.value = failedConfigBases.value.filter((b) => b !== baseKey)
  }

  const timeoutMinutes = Number(
    isPrimaryBase(baseKey)
      ? (siteCfg?.frontend_ws_timeout_minutes ?? sysConfig.frontend_ws_timeout_minutes ?? 0)
      : (siteCfg?.frontend_ws_timeout_minutes ?? 0)
  )
  let CFSMWebSocketClient
  try {
    CFSMWebSocketClient = await loadWsClientCtor()
  } catch (err) {
    if (isUnmounted || myToken !== getWsConnectVersion(baseKey) || getAuthGeneration() !== startAuthGen) return
    wsStatusByBase.set(baseKey, 'failed')
    wsModuleError.value = err?.message
      ? (lang.value === 'zh' ? `实时模块加载失败：${err.message}` : `Failed to load live WebSocket module: ${err.message}`)
      : (lang.value === 'zh' ? '实时模块加载失败，请重试' : 'Failed to load live WebSocket module. Please retry.')
    syncDashboardWsLiveState()
    return
  }
  if (
    isUnmounted ||
    document.hidden ||
    myToken !== getWsConnectVersion(baseKey) ||
    getAuthGeneration() !== startAuthGen ||
    isWsTimedOut(baseKey)
  ) {
    return
  }
  wsModuleError.value = ''

  const prevClient = wsClientsByBase.get(baseKey)
  if (prevClient) {
    prevClient.disconnect()
    wsClientsByBase.delete(baseKey)
  }

  const client = new CFSMWebSocketClient({
    apiBase: baseKey,
    scope: 'all',
    ids,
    timeoutMinutes,
    siteConfig: siteCfg,
    onBatchUpdate: (updates, msgTs) => handleBatchUpdate(baseKey, updates, msgTs),
    onStatusChange: (status) => {
      if (isUnmounted || wsClientsByBase.get(baseKey) !== client) return
      wsStatusByBase.set(baseKey, status)
      syncDashboardWsLiveState(status === 'connected' ? Date.now() : undefined)
    },
    onTimeoutPrompt: () => {
      if (isUnmounted || wsClientsByBase.get(baseKey) !== client) return
      wsStatusByBase.set(baseKey, 'timeout')
      syncDashboardWsLiveState()
    }
  })
  wsClientsByBase.set(baseKey, client)
  wsStatusByBase.set(baseKey, 'connecting')
  syncDashboardWsLiveState()
  client.connect()
}

function retryWsModuleLoad() {
  wsModuleError.value = ''
  if (!lastByBaseIds || document.hidden) return
  const authGen = getAuthGeneration()
  for (const [apiBase, ids] of Object.entries(lastByBaseIds)) {
    const st = wsStatusByBase.get(apiBase)
    if (!wsClientsByBase.has(apiBase) || st === 'failed') {
      openClientForBase(apiBase, ids, bumpWsConnectVersion(apiBase), authGen)
    }
  }
}

function retrySecondaryConfigs() {
  const targets = failedConfigBases.value.slice()
  failedConfigBases.value = []
  if (targets.length === 0 || document.hidden) return
  const needsRest = []
  const wsOnly = []
  for (const base of targets) {
    clearSiteConfigError(base)
    if (lastByBaseIds?.[base]) wsOnly.push(base)
    else needsRest.push(base)
  }
  if (needsRest.length > 0) {
    reloadAll({ forceBases: needsRest, reconnectOnlyBases: targets })
    return
  }
  const authGen = getAuthGeneration()
  for (const base of wsOnly) {
    openClientForBase(base, lastByBaseIds[base], bumpWsConnectVersion(base), authGen)
  }
}

function connectAllWs(byBaseIds, startAuthGen = getAuthGeneration()) {
  disconnectAllWs()
  if (isUnmounted || document.hidden || !byBaseIds || getAuthGeneration() !== startAuthGen) return
  for (const [apiBase, ids] of Object.entries(byBaseIds)) {
    openClientForBase(apiBase, ids, bumpWsConnectVersion(apiBase), startAuthGen)
  }
}

function applyServersResult(res, { connectWs = true, incrementalBase = null, connectToken = null, startAuthGen = null } = {}) {
  if (startAuthGen !== null && getAuthGeneration() !== startAuthGen) return
  mergeRuntimeSysConfig(res.sysConfig)
  if (res.sysConfigByBase) {
    setSiteSysConfigs(res.sysConfigByBase)
  }

  const nextSiteCfgs = Object.create(null)
  if (res.sysConfigByBase && typeof res.sysConfigByBase === 'object') {
    for (const [b, c] of Object.entries(res.sysConfigByBase)) {
      nextSiteCfgs[b] = c || null
    }
  }
  for (const s of res.servers) {
    const b = s._apiBase || ''
    if (!(b in nextSiteCfgs)) nextSiteCfgs[b] = s._siteSysConfig || null
  }
  siteSysConfigsFromServers.value = nextSiteCfgs

  const snapNow = Date.now()
  nowTick.value = snapNow
  servers.value = res.servers
  metricsMerger.seedMany(res.servers.map((s) => [serverKey(s._apiBase, s.id), s]))
  lastByBaseIds = res.byBaseIds || null
  updateTruncatedSubCount()
  baselineStats = res.stats ? { ...res.stats } : null
  baselineOnlineMap = new Map(
    res.servers.map((s) => [serverKey(s._apiBase, s.id), isServerOnline(s, snapNow)])
  )
  cumulativeRxDelta = 0
  cumulativeTxDelta = 0
  stats.value = res.stats ? { ...res.stats } : null
  reconcileStats(snapNow)
  recordSpeedPoint(snapNow)
  refreshTimedOutList()

  if (connectWs && !document.hidden) {
    const authGen = startAuthGen ?? getAuthGeneration()
    if (incrementalBase && res.byBaseIds?.[incrementalBase]) {
      openClientForBase(incrementalBase, res.byBaseIds[incrementalBase], connectToken ?? bumpWsConnectVersion(incrementalBase), authGen)
    } else if (res.byBaseIds) {
      connectAllWs(res.byBaseIds, authGen)
    }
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

function reloadAll({ force = false, forceBases = null, reconnectOnlyBases = null } = {}) {
  if (isUnmounted) return Promise.resolve()
  const isTargeted = Array.isArray(forceBases) && forceBases.length > 0
  if (inFlightFullReload && !force && !isTargeted) return inFlightFullReload

  const startAuthGen = getAuthGeneration()
  const configuredBases = [...new Set(getApiBases())]

  // Same-session route round-trip: 0ms reuse of in-memory server list + WS reconnect,
  // zero duplicate /api/servers REST requests.
  if (!force && !isTargeted) {
    const memCached = getCachedServers()
    if (memCached) {
      isShowingSnapshot.value = false
      errorMsg.value = ''
      partialWarning.value = ''
      loading.value = false
      applyServersResult(memCached, { connectWs: true, startAuthGen })
      scheduleDetailPreload()
      return Promise.resolve()
    }
  }

  // Per-base load versioning so concurrent targeted recoveries (e.g. primary
  // visibility recovery + clicking Resume on secondary) never cancel each other.
  const targetBases = isTargeted
    ? [...new Set(forceBases.map((b) => getApiBaseKey(b)).filter(Boolean))]
    : configuredBases
  const myTokens = bumpLoadVersions(targetBases)
  activeReloadCount += 1
  if (!isTargeted || servers.value.length === 0) {
    loading.value = true
  }
  errorMsg.value = ''
  if (!isTargeted) partialWarning.value = ''

  // Cold open: 0ms paint of sanitized public snapshot when anonymous (no JWT).
  // Any private / Turnstile / auth failure synchronously purges this display.
  if (!force && !isTargeted && servers.value.length === 0 && !getJwtToken()) {
    const snapshot = loadServersSnapshot()
    if (snapshot) {
      isShowingSnapshot.value = true
      applyServersResult(snapshot, { connectWs: false, startAuthGen })
    }
  }

  const task = (async () => {
    const multiSite = configuredBases.length > 1
    const useProgressive = multiSite && !isTargeted
    const progressiveWsTokens = new Map()
    const connectedInProgressive = new Set()

    try {
      const cfg = await loadConfigOnce()
      if (isUnmounted || !hasAnyCurrentBase(myTokens) || getAuthGeneration() !== startAuthGen) return

      if (useProgressive) {
        disconnectAllWs()
        for (const b of configuredBases) {
          progressiveWsTokens.set(b, bumpWsConnectVersion(b))
        }
        pendingSiteLoadCount = configuredBases.length
      }

      const res = await fetchServers(cfg, {
        force,
        forceBases: isTargeted ? targetBases : null,
        onSiteLoaded: useProgressive
          ? (partialRes, loadedBase) => {
              if (
                isUnmounted ||
                !isBaseLoadCurrent(loadedBase, myTokens) ||
                getAuthGeneration() !== startAuthGen
              ) {
                return
              }
              isShowingSnapshot.value = false
              pendingSiteLoadCount = Math.max(0, pendingSiteLoadCount - 1)
              connectedInProgressive.add(loadedBase)
              applyServersResult(partialRes, {
                connectWs: true,
                incrementalBase: loadedBase,
                connectToken: progressiveWsTokens.get(loadedBase),
                startAuthGen
              })
            }
          : null
      })
      if (isUnmounted || !hasAnyCurrentBase(myTokens) || getAuthGeneration() !== startAuthGen) return

      isShowingSnapshot.value = false
      if (useProgressive) pendingSiteLoadCount = 0

      if (isTargeted) {
        // Targeted per-base refresh (e.g. visibility recovery with partial timeout,
        // or resuming one timed-out secondary): keep healthy sites' WS untouched
        // and reconnect ONLY this call's current bases.
        applyServersResult(res, { connectWs: false, startAuthGen })
        const targets = Array.isArray(reconnectOnlyBases) && reconnectOnlyBases.length > 0
          ? reconnectOnlyBases
          : targetBases
        if (!document.hidden && res.byBaseIds) {
          for (const targetBase of targets) {
            const key = getApiBaseKey(targetBase)
            const ids = res.byBaseIds[key]
            if (ids && (!myTokens.has(key) || isBaseLoadCurrent(key, myTokens))) {
              openClientForBase(key, ids, bumpWsConnectVersion(key), startAuthGen)
            }
          }
          startClock()
        }
        syncDashboardWsLiveState()
      } else if (useProgressive && connectedInProgressive.size > 0) {
        // Keep already-connected progressive WS sockets; connect any remaining bases.
        applyServersResult(res, { connectWs: false, startAuthGen })
        if (!document.hidden && res.byBaseIds) {
          for (const [apiBase, ids] of Object.entries(res.byBaseIds)) {
            if (!connectedInProgressive.has(apiBase) && isBaseLoadCurrent(apiBase, myTokens)) {
              openClientForBase(apiBase, ids, progressiveWsTokens.get(apiBase) ?? bumpWsConnectVersion(apiBase), startAuthGen)
            }
          }
          startClock()
        }
        syncDashboardWsLiveState()
      } else {
        applyServersResult(res, { connectWs: true, startAuthGen })
      }

      if (Array.isArray(res.errors) && res.errors.length > 0) {
        const cfgFailed = res.errors
          .map(({ apiBase }) => getApiBaseKey(apiBase))
          .filter((b) => b && !isPrimaryBase(b) && Boolean(getSiteConfigError(b)))
        if (cfgFailed.length > 0) {
          failedConfigBases.value = [...new Set([...failedConfigBases.value, ...cfgFailed])]
        }
        partialWarning.value = lang.value === 'zh'
          ? `部分站点数据加载失败（${res.errors.length} 个），已展示其余可用节点。`
          : `Failed to load ${res.errors.length} site(s); showing available nodes.`
      }
      scheduleDetailPreload()
    } catch (err) {
      if (useProgressive) pendingSiteLoadCount = 0
      if (err?.staleAuth) return
      if (err?.redirecting || err?.status === 401 || err?.status === 403) {
        if (isShowingSnapshot.value) clearSnapshotDisplay()
        clearServersSnapshot()
      }
      if (isUnmounted || !hasAnyCurrentBase(myTokens) || err?.redirecting) return
      errorMsg.value = err?.message || (lang.value === 'zh' ? '加载节点列表失败' : 'Failed to load servers')
    } finally {
      activeReloadCount = Math.max(0, activeReloadCount - 1)
      if (inFlightFullReload === task) inFlightFullReload = null
      if (!isUnmounted && activeReloadCount === 0) {
        loading.value = false
      }
    }
  })()

  if (!isTargeted) inFlightFullReload = task
  return task
}

function resumeWs() {
  const basesToResume = timedOutBasesList.value.slice()
  if (basesToResume.length === 0) {
    reloadAll({ force: true })
    return
  }
  const basesNeedingRest = basesToResume.filter((base) => wasWsHiddenWhileTimedOut(base))
  basesToResume.forEach((base) => clearWsTimedOut(base))
  refreshTimedOutList()

  if (basesNeedingRest.length > 0) {
    // Only refresh REST for the timed-out site(s) that were hidden while paused,
    // leaving all other healthy sites' REST and WS untouched.
    reloadAll({ forceBases: basesNeedingRest, reconnectOnlyBases: basesToResume })
    return
  }

  const authGen = getAuthGeneration()
  for (const base of basesToResume) {
    const existing = wsClientsByBase.get(base)
    if (existing) {
      existing.resumeAfterTimeout()
    } else if (lastByBaseIds?.[base]) {
      openClientForBase(base, lastByBaseIds[base], bumpWsConnectVersion(base), authGen)
    }
  }
  syncDashboardWsLiveState()
}

function handleVisibilityChange() {
  if (document.hidden) {
    // Rule 6: Close WS when page hidden, discard queued WS frames, preserve static last data and timeout state
    stopClock()
    if (lastByBaseIds) {
      for (const base of Object.keys(lastByBaseIds)) {
        if (isWsTimedOut(base)) markWsHiddenWhileTimedOut(base)
      }
    }
    disconnectAllWs()
  } else {
    nowTick.value = Date.now()
    reconcileStats(nowTick.value)
    syncCachedOnlineStats(nowTick.value)
    startClock()
    const activeBases = lastByBaseIds ? Object.keys(lastByBaseIds) : [...new Set(getApiBases())]
    const nonTimedOutBases = activeBases.filter((base) => !isWsTimedOut(base))
    if (nonTimedOutBases.length > 0) {
      // Rule 6: Re-sync REST once ONLY for non-timed-out bases, then reconnect their WS
      reloadAll({ forceBases: nonTimedOutBases, reconnectOnlyBases: nonTimedOutBases })
    }
  }
}

function goDetail(srv) {
  router.push({ path: `/server/${encodeURIComponent(srv.id)}`, query: srv._apiBase ? { base: srv._apiBase } : {} })
}

onMounted(() => {
  reloadAll({ force: false })
  if (!document.hidden) {
    startClock()
  }
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onBeforeUnmount(() => {
  isUnmounted = true
  bumpLoadVersions([...getApiBases(), ...loadVersionByBase.keys()])
  inFlightFullReload = null
  pendingSiteLoadCount = 0
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  stopClock()
  disconnectAllWs()
  setWsLiveState('idle', 0)
})
</script>

<style scoped>
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: nowrap;
}
.sort-control {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.sort-select {
  height: 30px;
  padding: 0 8px;
  font-size: 12px;
  font-weight: 500;
  border-radius: calc(var(--radius) - 2px);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  box-shadow: var(--shadow-sm);
  cursor: pointer;
}
.sort-dir-btn {
  height: 30px;
  width: 28px;
  padding: 0;
  font-size: 12px;
}
.sortable-th {
  cursor: pointer;
  user-select: none;
}
.sortable-th:hover {
  color: var(--foreground);
}
.sort-arrow {
  font-size: 10.5px;
  opacity: 0.85;
}
.col-status {
  min-width: 112px;
}
.table-status-pill {
  min-width: 72px;
  justify-content: center;
}
.col-num {
  min-width: 68px;
}
.col-speed {
  min-width: 170px;
}
.col-traffic {
  min-width: 150px;
}
.hidden-pill {
  margin-left: 6px;
  font-size: 10px;
  height: 18px;
  padding: 0 6px;
}
.empty-state {
  padding: 40px 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.empty-title {
  font-size: 15px;
  font-weight: 600;
}
.empty-sub {
  font-size: 12.5px;
  color: var(--muted-foreground);
  margin-bottom: 4px;
}
@media (max-width: 640px) {
  .toolbar-right {
    flex-wrap: wrap;
  }
}
</style>
