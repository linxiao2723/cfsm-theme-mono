<template>
  <div class="meter-block" :class="{ 'is-high': isHigh, 'is-compact': compact }">
    <div class="meter-head">
      <span class="meter-label">{{ label }}</span>
      <span class="meter-val tnum">{{ displayPct }}</span>
    </div>
    <div class="meter-track" role="progressbar" :aria-valuenow="clampedPct" aria-valuemin="0" aria-valuemax="100">
      <div class="meter-fill" :style="{ transform: `translateX(-${100 - clampedPct}%)` }"></div>
    </div>
    <div v-if="sub" class="meter-sub tnum">{{ sub }}</div>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  label: { type: String, required: true },
  value: { type: Number, default: null }, // percentage 0..100+ or null
  placeholder: { type: String, default: '-' },
  sub: { type: String, default: '' },
  compact: { type: Boolean, default: false }
})

const clampedPct = computed(() => {
  if (props.value === null || props.value === undefined || !Number.isFinite(props.value)) return 0
  return Math.max(0, Math.min(100, props.value))
})

const isHigh = computed(() => {
  return typeof props.value === 'number' && Number.isFinite(props.value) && props.value >= 85
})

const displayPct = computed(() => {
  if (props.value === null || props.value === undefined || !Number.isFinite(props.value)) {
    return props.placeholder
  }
  return `${props.value.toFixed(1)}%`
})
</script>

<style scoped>
.meter-block {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.meter-block.is-compact {
  gap: 3px;
}
.meter-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
}
.meter-label {
  color: var(--muted-foreground);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.meter-val {
  font-weight: 600;
  color: var(--foreground);
  letter-spacing: -0.01em;
  flex-shrink: 0;
}
.meter-block.is-high .meter-val {
  font-weight: 750;
  text-decoration: underline;
  text-decoration-thickness: 1.5px;
  text-underline-offset: 2px;
}
.meter-block.is-high .meter-track {
  background: color-mix(in oklch, var(--muted) 72%, var(--foreground) 14%);
}
.meter-sub {
  font-size: 10.5px;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.meter-block.is-compact .meter-sub {
  font-size: 10px;
}
</style>
