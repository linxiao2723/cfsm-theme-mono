<template>
  <div class="panel chart-panel">
    <div class="chart-head">
      <div class="chart-head-left">
        <div class="chart-title">{{ title }}</div>
        <slot name="header-extra"></slot>
      </div>
      <div class="chart-legend tnum">
        <span
          v-for="(s, idx) in series"
          :key="s.key"
          class="legend-item"
          :class="{ 'is-hidden': isSeriesHidden(s.key), 'is-focused': focusedKey === s.key }"
          role="button"
          tabindex="0"
          :aria-pressed="!isSeriesHidden(s.key)"
          :title="lang === 'zh' ? '点击显示或隐藏该曲线' : 'Click to toggle series'"
          @click="toggleSeries(s.key)"
          @mouseenter="setFocus(s.key)"
          @mouseleave="clearFocus(s.key)"
          @focus="setFocus(s.key)"
          @blur="clearFocus(s.key)"
          @keydown.enter.prevent="toggleSeries(s.key)"
          @keydown.space.prevent="toggleSeries(s.key)"
        >
          <span class="legend-line" :style="legendStyle(idx)"></span>
          <span>{{ s.label }}</span>
          <strong v-if="latestLabel(s)">{{ latestLabel(s) }}</strong>
        </span>
      </div>
    </div>

    <slot name="sub-header"></slot>

    <div v-if="!hasAnyData" class="chart-empty">
      {{ emptyText }}
    </div>
    <div v-else class="chart-box">
      <div class="chart-body">
        <!-- Crisp HTML Y-axis labels (never stretched by SVG aspect ratio) -->
        <div class="y-axis-col tnum" :style="{ height: `${H}px` }" aria-hidden="true">
          <span
            v-for="g in gridYs"
            :key="`yl-${g.ratio}`"
            class="y-tick"
            :style="{ top: `${g.topPct}%` }"
          >{{ g.label }}</span>
        </div>

        <div
          ref="plotWrap"
          class="chart-stage"
          :style="{ height: `${H}px` }"
          tabindex="0"
          role="img"
          :aria-label="title"
          @mousemove="onPointerMove"
          @mouseleave="onPointerLeave"
          @blur="clearHover"
          @keydown="onStageKeydown"
          @touchstart.passive="onTouchStart"
          @touchmove.passive="onTouchMove"
          @touchend="onTouchEnd"
        >
          <svg :viewBox="`0 0 ${stageW} ${H}`" preserveAspectRatio="none" class="chart-svg">
            <defs>
              <linearGradient :id="areaGradId" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--chart-1)" stop-opacity="0.14" />
                <stop offset="100%" stop-color="var(--chart-1)" stop-opacity="0" />
              </linearGradient>
            </defs>

            <!-- Horizontal grid lines -->
            <line
              v-for="g in gridYs"
              :key="`gl-${g.ratio}`"
              :x1="PAD_L"
              :x2="stageW - PAD_R"
              :y1="g.y"
              :y2="g.y"
              stroke="var(--border)"
              stroke-width="1"
              :stroke-dasharray="g.ratio === 0 ? 'none' : '3 3'"
            />

            <!-- Subtle monochrome area fill under primary visible series (uses <path>, never <polyline>) -->
            <g v-if="areaFill && primaryAreaPaths.length > 0">
              <path
                v-for="(d, aIdx) in primaryAreaPaths"
                :key="aIdx"
                :d="d"
                :fill="`url(#${areaGradId})`"
              />
            </g>

            <!-- Subtle bottom ticks indicating timeout samples -->
            <g v-if="timeoutTicks.length > 0">
              <line
                v-for="tick in timeoutTicks"
                :key="tick.idx"
                class="timeout-tick"
                :x1="tick.x"
                :x2="tick.x"
                :y1="H - PAD_B - 6"
                :y2="H - PAD_B"
                stroke="var(--down)"
                stroke-width="1.5"
                stroke-linecap="round"
                opacity="0.72"
              />
            </g>

            <!-- Hover crosshair vertical line -->
            <line
              v-if="hoverIdx !== null && hoverXSvg !== null"
              :x1="hoverXSvg"
              :x2="hoverXSvg"
              :y1="PAD_T"
              :y2="H - PAD_B"
              stroke="var(--muted-foreground)"
              stroke-width="1"
              stroke-dasharray="3 3"
              opacity="0.7"
            />

            <!-- Precomputed series polylines (0 coordinate recalculation during hover) -->
            <g
              v-for="entry in polylinesBySeries"
              :key="entry.key"
              class="series-group"
              :style="{ opacity: seriesOpacity(entry.key) }"
            >
              <polyline
                v-for="(seg, sIdx) in entry.segments"
                :key="sIdx"
                :points="seg"
                fill="none"
                :stroke="entry.stroke"
                :stroke-width="seriesStrokeWidth(entry.key, entry.strokeWidth)"
                :stroke-dasharray="entry.dash"
                stroke-linejoin="round"
                stroke-linecap="round"
              />
            </g>
          </svg>

          <!-- Perfectly circular hover dots (HTML overlay) -->
          <template v-if="hoverIdx !== null">
            <span
              v-for="dot in hoverDots"
              :key="dot.key"
              class="hover-dot"
              :style="{ left: `${dot.leftPct}%`, top: `${dot.topPct}%`, backgroundColor: dot.color }"
            ></span>

            <!-- Floating Tooltip (clamped to stage bounds for narrow viewports) -->
            <div ref="tooltipEl" class="chart-tooltip tnum" :style="tooltipStyle">
              <div class="tooltip-time">{{ hoverTimeText }}</div>
              <div v-for="row in hoverRows" :key="row.key" class="tooltip-row">
                <span class="tooltip-name">
                  <span class="legend-line" :style="legendStyle(row.idx)"></span>
                  <span>{{ row.label }}</span>
                </span>
                <strong class="tooltip-val" :class="{ 'is-timeout': row.isTimeout }">{{ row.text }}</strong>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div v-if="xAxisTicks.length > 0" class="chart-x-axis tnum">
        <div class="x-axis-track">
          <span
            v-for="tick in xAxisTicks"
            :key="tick.key"
            class="x-tick"
            :class="`align-${tick.align}`"
            :style="{ left: `${tick.leftPct}%` }"
          >{{ tick.label }}</span>
        </div>
      </div>

      <!-- Compact Min / Avg / Max Stats Strip -->
      <div v-if="showStats && seriesStats.length > 0" class="chart-stats tnum">
        <div v-for="st in seriesStats" :key="st.key" class="stat-item">
          <span class="stat-label">
            <span class="legend-line" :style="legendStyle(st.idx)"></span>
            <span>{{ st.label }}</span>
          </span>
          <span v-if="st.hasNumeric" class="stat-vals">
            <span>{{ lang === 'zh' ? '低' : 'Min' }} <b>{{ st.minText }}</b></span>
            <span>{{ lang === 'zh' ? '均' : 'Avg' }} <b>{{ st.avgText }}</b></span>
            <span>{{ lang === 'zh' ? '高' : 'Max' }} <b>{{ st.maxText }}</b></span>
            <span v-if="st.timeoutPct > 0" class="stat-timeout">
              {{ lang === 'zh' ? '超时' : 'TO' }} {{ st.timeoutPct }}%
            </span>
          </span>
          <span v-else class="stat-vals stat-timeout">
            {{ nullLabel || '-' }} (100%)
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import { formatCompactNumber, formatSpeed, normalizeTimestamp } from '../utils/format.js'

const H = 196
const PAD_L = 4
const PAD_R = 6
const PAD_T = 12
const PAD_B = 14

// 8 distinct monochrome channel styles (coprime/non-repeating dash + stroke + width)
const COLORS = [
  'var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)',
  'var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)'
]
const DASHES = [
  'none', '6 3', '2 2', '8 3 2 3', '12 3',
  '4 2 1.5 2', '10 2 2 2 2 2', '1.5 3'
]
const WIDTHS = [1.9, 1.8, 1.8, 1.8, 1.6, 1.7, 1.7, 2.0]

const props = defineProps({
  title: { type: String, required: true },
  timestamps: { type: Array, default: () => [] },
  series: { type: Array, default: () => [] }, // [{ key, label, values: (number|null|undefined)[], latestText? }]
  latestMap: { type: Object, default: null }, // Optional decoupled live readings keyed by series.key
  unit: { type: String, default: '%' },
  unitMode: { type: String, default: 'auto' }, // 'auto' | 'percent' | 'bytesSpeed' | 'ms' | 'iops' | 'number'
  fixedMax: { type: Number, default: null },
  nullLabel: { type: String, default: null },
  emptyText: { type: String, default: '暂无历史数据' },
  showStats: { type: Boolean, default: true },
  areaFill: { type: Boolean, default: true },
  lang: { type: String, default: 'zh' }
})

const areaGradId = `cfsm-area-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
const plotWrap = ref(null)
const tooltipEl = ref(null)
const tooltipWidth = ref(180)
const stageW = ref(600)
const hoverIdx = ref(null)
const hiddenKeys = ref(new Set())
const focusedKey = ref(null)
let touchPinned = false
let touchState = null

const MAX_DATE_MS = 8.64e15

function toValidTsMs(ts) {
  const ms = normalizeTimestamp(ts)
  if (!ms || Math.abs(ms) > MAX_DATE_MS) return 0
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? 0 : ms
}

let resizeObserver = null
let resizeFallbackBound = false

function updateStageWidth(el) {
  if (!el) return
  const w = Math.round(el.getBoundingClientRect().width)
  if (w > 0) stageW.value = Math.max(180, w)
}

function handleWindowResize() {
  updateStageWidth(plotWrap.value)
}

function teardownResizeWatchers() {
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
  if (resizeFallbackBound && typeof window !== 'undefined') {
    window.removeEventListener('resize', handleWindowResize)
    resizeFallbackBound = false
  }
}

watch(
  plotWrap,
  (el) => {
    teardownResizeWatchers()
    if (!el) return
    updateStageWidth(el)
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        const w = Math.round(entries[0]?.contentRect?.width || 0)
        if (w > 0) stageW.value = Math.max(180, w)
      })
      resizeObserver.observe(el)
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', handleWindowResize, { passive: true })
      resizeFallbackBound = true
    }
  },
  { flush: 'post' }
)

function onDocumentPointerDown(e) {
  if (!touchPinned) return
  if (plotWrap.value && plotWrap.value.contains(e.target)) return
  clearHover()
}

if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', onDocumentPointerDown, { passive: true })
}

onBeforeUnmount(() => {
  teardownResizeWatchers()
  if (typeof document !== 'undefined') {
    document.removeEventListener('pointerdown', onDocumentPointerDown)
  }
})

watch(
  () => props.series.map((s) => s.key).join('|'),
  () => {
    const valid = new Set(props.series.map((s) => s.key))
    const next = new Set([...hiddenKeys.value].filter((k) => valid.has(k)))
    if (next.size >= props.series.length) next.clear()
    hiddenKeys.value = next
    if (focusedKey.value && (!valid.has(focusedKey.value) || next.has(focusedKey.value))) {
      focusedKey.value = null
    }
  }
)

function isSeriesHidden(key) {
  return hiddenKeys.value.has(key)
}

function toggleSeries(key) {
  if (props.series.length <= 1) return
  const next = new Set(hiddenKeys.value)
  if (next.has(key)) {
    next.delete(key)
  } else {
    next.add(key)
    if (next.size >= props.series.length) {
      next.clear()
    }
  }
  hiddenKeys.value = next
  if (focusedKey.value && next.has(focusedKey.value)) {
    focusedKey.value = null
  }
}

function latestLabel(s) {
  if (props.latestMap && Object.prototype.hasOwnProperty.call(props.latestMap, s.key)) {
    return props.latestMap[s.key] || ''
  }
  return s.latestText || ''
}

function setFocus(key) {
  if (!isSeriesHidden(key)) focusedKey.value = key
}

function clearFocus(key) {
  if (focusedKey.value === key) focusedKey.value = null
}

function seriesOpacity(key) {
  if (!focusedKey.value) return 1
  return focusedKey.value === key ? 1 : 0.22
}

function seriesStrokeWidth(key, baseWidth) {
  return focusedKey.value === key ? Number((baseWidth + 0.8).toFixed(1)) : baseWidth
}

function legendStyle(idx) {
  const dash = DASHES[idx % DASHES.length]
  const style = dash === 'none' ? 'solid' : (dash.startsWith('2 ') || dash.startsWith('1.5 ') ? 'dotted' : 'dashed')
  return {
    borderTop: `2px ${style} ${COLORS[idx % COLORS.length]}`
  }
}

const resolvedUnitMode = computed(() => {
  if (props.unitMode && props.unitMode !== 'auto') return props.unitMode
  const u = props.unit.trim()
  if (u === '%') return 'percent'
  if (u === 'ms') return 'ms'
  if (u === 'B/s') return 'bytesSpeed'
  if (u === 'IOPS') return 'iops'
  if (u === 'KB/s') return 'kbSpeed'
  return 'number'
})

function formatMetric(val, compactAxis = false) {
  if (!Number.isFinite(val)) return '-'
  const mode = resolvedUnitMode.value
  if (mode === 'bytesSpeed') {
    if (val <= 0) return compactAxis ? '0' : '0 B/s'
    return formatSpeed(val)
  }
  if (mode === 'kbSpeed') {
    if (val >= 1048576) return `${(val / 1048576).toFixed(compactAxis ? 1 : 2)} GB/s`
    if (val >= 1024) return `${(val / 1024).toFixed(compactAxis ? 1 : 2)} MB/s`
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} KB/s`
  }
  if (mode === 'iops') {
    if (val <= 0) return compactAxis ? '0' : '0 IOPS'
    return compactAxis ? formatCompactNumber(val) : `${formatCompactNumber(val)} IOPS`
  }
  if (mode === 'ms') {
    if (val === 0) return compactAxis ? '0ms' : '0 ms'
    if (val < 10) return compactAxis ? `${val.toFixed(1)}ms` : `${val.toFixed(1)} ms`
    if (compactAxis) return `${Math.round(val)}ms`
    return `${val % 1 === 0 ? Math.round(val) : val.toFixed(1)} ms`
  }
  if (mode === 'percent') {
    if (compactAxis) return `${Math.round(val)}%`
    return `${val % 1 === 0 ? Math.round(val) : val.toFixed(1)}%`
  }
  const numText = val >= 100 || val % 1 === 0 ? Math.round(val) : val.toFixed(1)
  return `${numText}${props.unit}`
}

const rawPointCount = computed(() => {
  let n = props.timestamps.length
  for (const s of props.series) {
    if (s.values.length > n) n = s.values.length
  }
  return n
})

// Unified sample ordering: keeps timestamps and all series aligned on one N-point coordinate space
const orderedIndices = computed(() => {
  const n = rawPointCount.value
  if (n === 0) return []
  const normTs = new Array(n)
  let prevValid = 0
  let needsSort = false
  for (let i = 0; i < n; i++) {
    const t = toValidTsMs(props.timestamps[i])
    normTs[i] = t
    if (t > 0) {
      if (prevValid > 0 && t < prevValid) needsSort = true
      prevValid = t
    }
  }
  if (!needsSort) {
    return Array.from({ length: n }, (_, i) => i)
  }
  const valid = []
  const invalid = []
  for (let i = 0; i < n; i++) {
    if (normTs[i] > 0) valid.push({ i, ts: normTs[i] })
    else invalid.push(i)
  }
  valid.sort((a, b) => (a.ts - b.ts) || (a.i - b.i))
  return [...valid.map((v) => v.i), ...invalid]
})

const pointCount = computed(() => orderedIndices.value.length)

const orderedTimestamps = computed(() => {
  return orderedIndices.value.map((origIdx) => props.timestamps[origIdx])
})

const orderedSeries = computed(() => {
  const indices = orderedIndices.value
  return props.series.map((s) => ({
    ...s,
    values: indices.map((origIdx) => s.values[origIdx])
  }))
})

function isTimeoutValue(v) {
  return v === null && props.nullLabel !== null
}

const hasAnyData = computed(() => {
  return orderedSeries.value.some((s) => s.values.some((v) => Number.isFinite(v) || isTimeoutValue(v)))
})

const visibleSeriesEntries = computed(() => {
  const list = orderedSeries.value
  const entries = list
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => !hiddenKeys.value.has(s.key))
  return entries.length > 0 ? entries : list.map((s, idx) => ({ s, idx }))
})

const yMax = computed(() => {
  if (props.fixedMax !== null) return props.fixedMax
  let m = 0
  for (const { s } of visibleSeriesEntries.value) {
    for (const v of s.values) {
      if (typeof v === 'number' && Number.isFinite(v) && v > m) m = v
    }
  }
  return m > 0 ? m * 1.15 : 10
})

const gridYs = computed(() => {
  const steps = props.fixedMax === 100 ? [0, 0.5, 1] : [0, 1 / 3, 2 / 3, 1]
  return steps.map((ratio) => {
    const y = PAD_T + (1 - ratio) * (H - PAD_T - PAD_B)
    const val = yMax.value * ratio
    return {
      ratio,
      y,
      topPct: (y / H) * 100,
      label: formatMetric(val, true)
    }
  })
})

function xForIndex(i, n) {
  const plotW = Math.max(1, stageW.value - PAD_L - PAD_R)
  return PAD_L + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
}

function getPointCoords(values) {
  const n = pointCount.value
  if (n === 0) return []
  const plotH = H - PAD_T - PAD_B
  const segments = []
  let current = []

  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (typeof v === 'number' && Number.isFinite(v)) {
      const x = xForIndex(i, n)
      const ratio = Math.max(0, Math.min(1, v / yMax.value))
      const y = PAD_T + (1 - ratio) * plotH
      current.push([x, y])
    } else if (current.length) {
      segments.push(current)
      current = []
    }
  }
  if (current.length) segments.push(current)
  return segments
}

function buildSegments(values) {
  return getPointCoords(values).map((seg) =>
    seg.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  )
}

const polylinesBySeries = computed(() => {
  return visibleSeriesEntries.value.map(({ s, idx }) => ({
    key: s.key,
    idx,
    stroke: COLORS[idx % COLORS.length],
    dash: DASHES[idx % DASHES.length],
    strokeWidth: WIDTHS[idx % WIDTHS.length],
    segments: buildSegments(s.values)
  }))
})

const primaryAreaPaths = computed(() => {
  if (!props.areaFill || visibleSeriesEntries.value.length === 0) return []
  const primary = visibleSeriesEntries.value[0].s
  const baseY = (H - PAD_B).toFixed(1)
  return getPointCoords(primary.values)
    .filter((seg) => seg.length >= 2)
    .map((seg) => {
      const firstX = seg[0][0].toFixed(1)
      const lastX = seg[seg.length - 1][0].toFixed(1)
      const line = seg.map(([x, y]) => `L${x.toFixed(1)} ${y.toFixed(1)}`).join(' ')
      return `M${firstX} ${baseY} ${line} L${lastX} ${baseY} Z`
    })
})

const timeoutTicks = computed(() => {
  if (props.nullLabel === null) return []
  const n = pointCount.value
  if (n === 0) return []
  const seen = new Set()
  for (const { s } of visibleSeriesEntries.value) {
    for (let i = 0; i < n; i++) {
      if (isTimeoutValue(s.values[i])) seen.add(i)
    }
  }
  if (seen.size === 0) return []
  const sorted = [...seen].sort((a, b) => a - b)
  const stride = sorted.length > 60 ? Math.ceil(sorted.length / 60) : 1
  const out = []
  for (let k = 0; k < sorted.length; k += stride) {
    const idx = sorted[k]
    out.push({ idx, x: Number(xForIndex(idx, n).toFixed(1)) })
  }
  return out
})

function updateHoverFromClientX(clientX) {
  const el = plotWrap.value
  const n = pointCount.value
  if (!el || n === 0) return
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return

  const relX = clientX - rect.left
  const plotLeftPx = (PAD_L / stageW.value) * rect.width
  const plotRightPx = ((stageW.value - PAD_R) / stageW.value) * rect.width
  const plotWidthPx = Math.max(1, plotRightPx - plotLeftPx)
  const ratio = Math.max(0, Math.min(1, (relX - plotLeftPx) / plotWidthPx))
  hoverIdx.value = n === 1 ? 0 : Math.round(ratio * (n - 1))
}

function onPointerMove(e) {
  touchPinned = false
  updateHoverFromClientX(e.clientX)
}

function onPointerLeave() {
  if (!touchPinned) clearHover()
}

function onTouchStart(e) {
  if (!e.touches || e.touches.length !== 1) return
  const t = e.touches[0]
  touchState = { x: t.clientX, y: t.clientY, mode: null, hadHover: hoverIdx.value !== null }
}

function onTouchMove(e) {
  if (!touchState || !e.touches || e.touches.length !== 1) return
  const t = e.touches[0]
  const dx = Math.abs(t.clientX - touchState.x)
  const dy = Math.abs(t.clientY - touchState.y)
  if (!touchState.mode) {
    if (dx < 4 && dy < 4) return
    touchState.mode = dx > dy ? 'horizontal' : 'vertical'
  }
  if (touchState.mode === 'horizontal') {
    touchPinned = true
    updateHoverFromClientX(t.clientX)
  }
}

function onTouchEnd() {
  if (!touchState) return
  const state = touchState
  touchState = null
  if (!state.mode) {
    if (touchPinned && state.hadHover) {
      clearHover()
    } else {
      touchPinned = true
      updateHoverFromClientX(state.x)
    }
  }
}

function onStageKeydown(e) {
  const n = pointCount.value
  if (n === 0) return
  if (e.key === 'ArrowRight') {
    e.preventDefault()
    hoverIdx.value = hoverIdx.value === null ? 0 : Math.min(n - 1, hoverIdx.value + 1)
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    hoverIdx.value = hoverIdx.value === null ? n - 1 : Math.max(0, hoverIdx.value - 1)
  } else if (e.key === 'Home') {
    e.preventDefault()
    hoverIdx.value = 0
  } else if (e.key === 'End') {
    e.preventDefault()
    hoverIdx.value = n - 1
  } else if (e.key === 'Escape') {
    e.preventDefault()
    clearHover()
  }
}

function clearHover() {
  touchPinned = false
  hoverIdx.value = null
}

watch(pointCount, () => {
  clearHover()
})

const hoverXSvg = computed(() => {
  const n = pointCount.value
  if (hoverIdx.value === null || n === 0) return null
  return xForIndex(hoverIdx.value, n)
})

const tooltipStyle = computed(() => {
  if (hoverXSvg.value === null) return {}
  const w = stageW.value
  const margin = 8
  const gap = 12
  const maxAllowed = Math.max(120, Math.min(220, w - margin * 2))
  const measuredW = tooltipEl.value?.offsetWidth || tooltipWidth.value || 180
  const tipW = Math.min(maxAllowed, measuredW)
  const preferLeftSide = hoverXSvg.value + gap + tipW > w - margin && hoverXSvg.value > w * 0.5
  const rawLeft = preferLeftSide ? hoverXSvg.value - gap - tipW : hoverXSvg.value + gap
  const clampedLeft = Math.max(margin, Math.min(Math.max(margin, w - tipW - margin), rawLeft))
  return {
    left: `${clampedLeft.toFixed(1)}px`
  }
})

function formatHoverValue(val) {
  if (!Number.isFinite(val)) return isTimeoutValue(val) ? props.nullLabel : '-'
  return formatMetric(val, false)
}

const hoverDots = computed(() => {
  if (hoverIdx.value === null || hoverXSvg.value === null) return []
  const plotH = H - PAD_T - PAD_B
  const dots = []
  visibleSeriesEntries.value.forEach(({ s, idx }) => {
    const v = s.values[hoverIdx.value]
    if (typeof v === 'number' && Number.isFinite(v)) {
      const ratio = Math.max(0, Math.min(1, v / yMax.value))
      const ySvg = PAD_T + (1 - ratio) * plotH
      dots.push({
        key: s.key,
        leftPct: (hoverXSvg.value / stageW.value) * 100,
        topPct: (ySvg / H) * 100,
        color: COLORS[idx % COLORS.length]
      })
    }
  })
  return dots
})

const hoverRows = computed(() => {
  if (hoverIdx.value === null) return []
  return visibleSeriesEntries.value.flatMap(({ s, idx }) => {
    const v = s.values[hoverIdx.value]
    const isTimeout = isTimeoutValue(v)
    if (props.nullLabel !== null && !Number.isFinite(v) && !isTimeout) return []
    return [{
      key: s.key,
      idx,
      label: s.label,
      isTimeout,
      text: formatHoverValue(v)
    }]
  })
})

function fmtTs(ts, mode = 'time') {
  const ms = toValidTsMs(ts)
  if (!ms) return ''
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  if (mode === 'full') return `${mm}-${dd} ${hh}:${mi}:${ss}`
  if (mode === 'dateTime') return `${mm}-${dd} ${hh}:${mi}`
  return `${hh}:${mi}`
}

watch(
  [hoverIdx, hoverRows, stageW],
  () => {
    const w = tooltipEl.value?.offsetWidth
    if (w && w > 0) tooltipWidth.value = w
  },
  { flush: 'post' }
)

const hoverTimeText = computed(() => {
  if (hoverIdx.value === null) return ''
  return fmtTs(orderedTimestamps.value[hoverIdx.value], 'full')
})

const isLongSpan = computed(() => {
  const tsList = orderedTimestamps.value
  let firstValid = 0
  let lastValid = 0
  for (let i = 0; i < tsList.length; i++) {
    const ms = toValidTsMs(tsList[i])
    if (ms > 0) {
      if (!firstValid) firstValid = ms
      lastValid = ms
    }
  }
  if (!firstValid || !lastValid || firstValid === lastValid) return false
  if (Math.abs(lastValid - firstValid) >= 20 * 3600 * 1000) return true
  const d1 = new Date(firstValid)
  const d2 = new Date(lastValid)
  return d1.getFullYear() !== d2.getFullYear() || d1.getMonth() !== d2.getMonth() || d1.getDate() !== d2.getDate()
})

const xAxisTicks = computed(() => {
  const tsList = orderedTimestamps.value
  const n = pointCount.value
  if (n === 0) return []
  const mode = isLongSpan.value ? 'dateTime' : 'time'

  let candidateIndices
  if (n === 1) {
    candidateIndices = [0]
  } else if (n === 2) {
    candidateIndices = [0, 1]
  } else {
    const maxTicks = stageW.value < 360 ? 3 : 4
    const seen = new Set()
    candidateIndices = []
    for (let i = 0; i < maxTicks; i++) {
      const idx = Math.round((i / (maxTicks - 1)) * (n - 1))
      if (!seen.has(idx)) {
        seen.add(idx)
        candidateIndices.push(idx)
      }
    }
  }

  const ticks = []
  let prevLabel = ''
  for (const idx of candidateIndices) {
    const label = fmtTs(tsList[idx], mode)
    if (!label) continue
    if (n === 2 && label === prevLabel) continue
    prevLabel = label
    const leftPct = (xForIndex(idx, n) / stageW.value) * 100
    const align = leftPct <= 10 ? 'left' : (leftPct >= 90 ? 'right' : 'center')
    ticks.push({
      key: `${idx}-${label}`,
      label,
      leftPct: Number(leftPct.toFixed(2)),
      align
    })
  }
  return ticks
})

const seriesStats = computed(() => {
  if (!props.showStats || !hasAnyData.value) return []
  const out = []
  for (const { s, idx } of visibleSeriesEntries.value) {
    let min = Infinity
    let max = -Infinity
    let sum = 0
    let numCount = 0
    let timeoutCount = 0
    for (const v of s.values) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (v < min) min = v
        if (v > max) max = v
        sum += v
        numCount += 1
      } else if (isTimeoutValue(v)) {
        timeoutCount += 1
      }
    }
    const totalValid = numCount + timeoutCount
    if (totalValid === 0) continue
    out.push({
      key: s.key,
      idx,
      label: s.label,
      hasNumeric: numCount > 0,
      minText: numCount > 0 ? formatMetric(min, false) : '',
      avgText: numCount > 0 ? formatMetric(sum / numCount, false) : '',
      maxText: numCount > 0 ? formatMetric(max, false) : '',
      timeoutPct: timeoutCount > 0 ? Math.round((timeoutCount / totalValid) * 100) : 0
    })
  }
  return out
})
</script>

<style scoped>
.chart-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.chart-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.chart-head-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.chart-title {
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  font-size: 11.5px;
  color: var(--muted-foreground);
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 6px;
  margin: -2px -4px;
  border-radius: calc(var(--radius) - 4px);
  cursor: pointer;
  user-select: none;
  transition: background-color 0.14s ease, opacity 0.14s ease;
}
.legend-item:hover {
  background: var(--surface-subtle);
  color: var(--foreground);
}
.legend-item.is-hidden {
  opacity: 0.42;
  text-decoration: line-through;
}
.legend-item.is-focused {
  background: var(--surface-subtle);
  color: var(--foreground);
}
.series-group {
  transition: opacity 0.14s ease;
}
.legend-item strong {
  color: var(--foreground);
  font-weight: 600;
}
.legend-line {
  width: 13px;
  height: 0;
  display: inline-block;
  flex-shrink: 0;
}
.chart-box {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.chart-body {
  display: flex;
  align-items: stretch;
  gap: 6px;
  width: 100%;
}
.y-axis-col {
  position: relative;
  width: 52px;
  flex-shrink: 0;
  font-size: 10px;
  color: var(--muted-foreground);
  user-select: none;
}
.y-tick {
  position: absolute;
  right: 0;
  transform: translateY(-50%);
  white-space: nowrap;
  line-height: 1;
}
.chart-stage {
  position: relative;
  flex: 1;
  min-width: 0;
  cursor: crosshair;
  touch-action: pan-y;
  border-radius: calc(var(--radius) - 4px);
}
.chart-stage:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
.chart-svg {
  width: 100%;
  height: 100%;
  display: block;
}
.hover-dot {
  position: absolute;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  border: 1.5px solid var(--card);
  box-shadow: 0 0 0 1px color-mix(in oklch, var(--foreground) 25%, transparent);
  pointer-events: none;
  z-index: 2;
}
.chart-tooltip {
  position: absolute;
  top: 8px;
  min-width: 146px;
  max-width: min(220px, calc(100% - 16px));
  padding: 8px 10px;
  border-radius: calc(var(--radius) - 2px);
  border: 1px solid var(--border);
  background: color-mix(in oklch, var(--card) 94%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-shadow: var(--shadow-md);
  pointer-events: none;
  z-index: 5;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
}
.tooltip-time {
  font-size: 11px;
  color: var(--muted-foreground);
  padding-bottom: 4px;
  margin-bottom: 1px;
  border-bottom: 1px solid var(--border);
}
.tooltip-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.tooltip-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--muted-foreground);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tooltip-val {
  color: var(--foreground);
  font-weight: 600;
  flex-shrink: 0;
}
.tooltip-val.is-timeout {
  color: var(--down);
}
.chart-x-axis {
  padding-left: 58px;
  font-size: 10.5px;
  color: var(--muted-foreground);
}
.x-axis-track {
  position: relative;
  width: 100%;
  height: 16px;
}
.x-tick {
  position: absolute;
  top: 0;
  white-space: nowrap;
  line-height: 16px;
}
.x-tick.align-left {
  transform: translateX(0);
}
.x-tick.align-center {
  transform: translateX(-50%);
}
.x-tick.align-right {
  transform: translateX(-100%);
}
.chart-stats {
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 11px;
  color: var(--muted-foreground);
}
.stat-item {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.stat-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--foreground);
  font-weight: 500;
}
.stat-vals {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.stat-vals b {
  color: var(--foreground);
  font-weight: 600;
}
.stat-timeout {
  color: var(--down);
  font-weight: 500;
}
.chart-empty {
  height: 156px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12.5px;
  color: var(--muted-foreground);
  border: 1px dashed var(--border);
  border-radius: calc(var(--radius) - 2px);
  background: var(--surface-subtle);
}
</style>
