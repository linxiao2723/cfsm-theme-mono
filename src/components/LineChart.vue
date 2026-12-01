<template>
  <div class="panel chart-panel">
    <div class="chart-head">
      <div class="chart-title">{{ title }}</div>
      <div class="chart-legend tnum">
        <span v-for="(s, idx) in series" :key="s.key" class="legend-item">
          <span class="legend-line" :style="legendStyle(idx)"></span>
          <span>{{ s.label }}</span>
          <strong v-if="s.latestText">{{ s.latestText }}</strong>
        </span>
      </div>
    </div>

    <div v-if="!hasAnyData" class="chart-empty">
      {{ emptyText }}
    </div>
    <div v-else class="chart-box">
      <div
        ref="plotWrap"
        class="chart-stage"
        @mousemove="onPointerMove"
        @mouseleave="clearHover"
        @touchstart.passive="onTouchMove"
        @touchmove.passive="onTouchMove"
        @touchend="clearHover"
      >
        <svg :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" class="chart-svg">
          <!-- Horizontal grid lines -->
          <line v-for="g in gridYs" :key="g.y" :x1="PAD_L" :x2="W - PAD_R" :y1="g.y" :y2="g.y" stroke="var(--border)" stroke-width="1" />
          <text
            v-for="g in gridYs"
            :key="`t-${g.y}`"
            :x="PAD_L - 6"
            :y="g.y + 3"
            text-anchor="end"
            fill="var(--muted-foreground)"
            font-size="10"
          >{{ g.label }}</text>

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

          <!-- Series polylines (splits on null so timeout gaps are visible, never drawn as 0) -->
          <g v-for="(s, idx) in series" :key="s.key">
            <polyline
              v-for="(seg, sIdx) in buildSegments(s.values)"
              :key="sIdx"
              :points="seg"
              fill="none"
              :stroke="COLORS[idx % COLORS.length]"
              stroke-width="1.8"
              :stroke-dasharray="DASHES[idx % DASHES.length]"
              stroke-linejoin="round"
              stroke-linecap="round"
            />
          </g>
        </svg>

        <!-- Perfectly circular hover dots (HTML overlay avoids SVG stretch) -->
        <template v-if="hoverIdx !== null">
          <span
            v-for="dot in hoverDots"
            :key="dot.key"
            class="hover-dot"
            :style="{ left: `${dot.leftPct}%`, top: `${dot.topPct}%`, backgroundColor: dot.color }"
          ></span>

          <!-- Floating Tooltip -->
          <div
            class="chart-tooltip tnum"
            :class="{ 'flip-left': hoverLeftPct > 58 }"
            :style="{ left: `${hoverLeftPct}%` }"
          >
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

      <div class="chart-x-axis tnum">
        <span>{{ firstTime }}</span>
        <span>{{ midTime }}</span>
        <span>{{ lastTime }}</span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'

const W = 680
const H = 190
const PAD_L = 46
const PAD_R = 10
const PAD_T = 12
const PAD_B = 14

const COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)']
const DASHES = ['none', '5 3', '2 2', '8 3 2 3', '1 2']

const props = defineProps({
  title: { type: String, required: true },
  timestamps: { type: Array, default: () => [] },
  series: { type: Array, default: () => [] }, // [{ key, label, values: (number|null|undefined)[], latestText }]
  unit: { type: String, default: '%' },
  fixedMax: { type: Number, default: null },
  nullLabel: { type: String, default: null },
  emptyText: { type: String, default: '暂无历史数据' }
})

const plotWrap = ref(null)
const hoverIdx = ref(null)

function legendStyle(idx) {
  return {
    borderTop: `2px ${idx === 0 ? 'solid' : 'dashed'} ${COLORS[idx % COLORS.length]}`
  }
}

const pointCount = computed(() => {
  let n = props.timestamps.length
  for (const s of props.series) {
    if (s.values.length > n) n = s.values.length
  }
  return n
})

function isTimeoutValue(v) {
  return v === null && props.nullLabel !== null
}

const hasAnyData = computed(() => {
  return props.series.some((s) => s.values.some((v) => Number.isFinite(v) || isTimeoutValue(v)))
})

const yMax = computed(() => {
  if (props.fixedMax !== null) return props.fixedMax
  let m = 0
  for (const s of props.series) {
    for (const v of s.values) {
      if (typeof v === 'number' && Number.isFinite(v) && v > m) m = v
    }
  }
  return m > 0 ? m * 1.15 : 10
})

const gridYs = computed(() => {
  const steps = [0, 0.5, 1]
  return steps.map((ratio) => {
    const y = PAD_T + (1 - ratio) * (H - PAD_T - PAD_B)
    const val = yMax.value * ratio
    const label = props.unit === '%' ? `${Math.round(val)}%` : `${val >= 100 ? Math.round(val) : val.toFixed(1)}${props.unit}`
    return { y, label }
  })
})

function buildSegments(values) {
  const n = values.length
  if (n === 0) return []
  const plotW = W - PAD_L - PAD_R
  const plotH = H - PAD_T - PAD_B
  const segments = []
  let current = []

  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (typeof v === 'number' && Number.isFinite(v)) {
      const x = PAD_L + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW)
      const ratio = Math.max(0, Math.min(1, v / yMax.value))
      const y = PAD_T + (1 - ratio) * plotH
      current.push(`${x.toFixed(1)},${y.toFixed(1)}`)
    } else if (current.length) {
      segments.push(current.join(' '))
      current = []
    }
  }
  if (current.length) segments.push(current.join(' '))
  return segments
}

function updateHoverFromClientX(clientX) {
  const el = plotWrap.value
  const n = pointCount.value
  if (!el || n === 0) return
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return

  const relX = clientX - rect.left
  const plotLeftPx = (PAD_L / W) * rect.width
  const plotRightPx = ((W - PAD_R) / W) * rect.width
  const plotWidthPx = Math.max(1, plotRightPx - plotLeftPx)
  const ratio = Math.max(0, Math.min(1, (relX - plotLeftPx) / plotWidthPx))
  hoverIdx.value = n === 1 ? 0 : Math.round(ratio * (n - 1))
}

function onPointerMove(e) {
  updateHoverFromClientX(e.clientX)
}

function onTouchMove(e) {
  if (e.touches && e.touches.length > 0) {
    updateHoverFromClientX(e.touches[0].clientX)
  }
}

function clearHover() {
  hoverIdx.value = null
}

watch(pointCount, () => {
  clearHover()
})

const hoverXSvg = computed(() => {
  const n = pointCount.value
  if (hoverIdx.value === null || n === 0) return null
  const plotW = W - PAD_L - PAD_R
  return PAD_L + (n === 1 ? plotW / 2 : (hoverIdx.value / (n - 1)) * plotW)
})

const hoverLeftPct = computed(() => {
  if (hoverXSvg.value === null) return 0
  return (hoverXSvg.value / W) * 100
})

function formatHoverValue(val) {
  if (!Number.isFinite(val)) return isTimeoutValue(val) ? props.nullLabel : '-'
  const u = props.unit
  if (u === ' KB/s') {
    if (val >= 1048576) return `${(val / 1048576).toFixed(2)} GB/s`
    if (val >= 1024) return `${(val / 1024).toFixed(2)} MB/s`
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} KB/s`
  }
  if (u === 'ms') {
    return `${val % 1 === 0 ? Math.round(val) : val.toFixed(1)} ms`
  }
  if (u === '%') {
    return `${val % 1 === 0 ? val : val.toFixed(1)}%`
  }
  return `${val.toFixed(1)}${u}`
}

const hoverDots = computed(() => {
  if (hoverIdx.value === null || hoverXSvg.value === null) return []
  const plotH = H - PAD_T - PAD_B
  const dots = []
  props.series.forEach((s, idx) => {
    const v = s.values[hoverIdx.value]
    if (typeof v === 'number' && Number.isFinite(v)) {
      const ratio = Math.max(0, Math.min(1, v / yMax.value))
      const ySvg = PAD_T + (1 - ratio) * plotH
      dots.push({
        key: s.key,
        leftPct: (hoverXSvg.value / W) * 100,
        topPct: (ySvg / H) * 100,
        color: COLORS[idx % COLORS.length]
      })
    }
  })
  return dots
})

const hoverRows = computed(() => {
  if (hoverIdx.value === null) return []
  return props.series.flatMap((s, idx) => {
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

function fmtTs(ts, withDateAndSec = false) {
  if (!ts) return ''
  const d = new Date(ts < 1e12 ? ts * 1000 : ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return withDateAndSec ? `${mm}-${dd} ${hh}:${mi}:${ss}` : `${hh}:${mi}`
}

const hoverTimeText = computed(() => {
  if (hoverIdx.value === null) return ''
  return fmtTs(props.timestamps[hoverIdx.value], true)
})

const firstTime = computed(() => fmtTs(props.timestamps[0]))
const midTime = computed(() => fmtTs(props.timestamps[Math.floor(props.timestamps.length / 2)]))
const lastTime = computed(() => fmtTs(props.timestamps[props.timestamps.length - 1]))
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
.chart-title {
  font-size: 13.5px;
  font-weight: 600;
}
.chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11.5px;
  color: var(--muted-foreground);
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.legend-item strong {
  color: var(--foreground);
  font-weight: 600;
}
.legend-line {
  width: 14px;
  height: 0;
  display: inline-block;
  flex-shrink: 0;
}
.chart-box {
  width: 100%;
}
.chart-stage {
  position: relative;
  width: 100%;
  height: 190px;
  cursor: crosshair;
  touch-action: pan-y;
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
  pointer-events: none;
  z-index: 2;
}
.chart-tooltip {
  position: absolute;
  top: 8px;
  transform: translateX(12px);
  min-width: 148px;
  max-width: 220px;
  padding: 8px 10px;
  border-radius: calc(var(--radius) - 2px);
  border: 1px solid var(--border);
  background: color-mix(in oklch, var(--card) 94%, transparent);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.12);
  pointer-events: none;
  z-index: 5;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
}
.chart-tooltip.flip-left {
  transform: translateX(calc(-100% - 12px));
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
  display: flex;
  justify-content: space-between;
  padding-left: 46px;
  font-size: 10.5px;
  color: var(--muted-foreground);
}
.chart-empty {
  height: 140px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12.5px;
  color: var(--muted-foreground);
  border: 1px dashed var(--border);
  border-radius: calc(var(--radius) - 2px);
}
</style>
