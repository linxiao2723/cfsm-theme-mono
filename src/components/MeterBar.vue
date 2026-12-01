<template>
  <div class="meter-block">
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
  sub: { type: String, default: '' }
})

const clampedPct = computed(() => {
  if (props.value === null || props.value === undefined || !Number.isFinite(props.value)) return 0
  return Math.max(0, Math.min(100, props.value))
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
.meter-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
}
.meter-label {
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.meter-val {
  font-weight: 600;
  color: var(--foreground);
  flex-shrink: 0;
}
.meter-sub {
  font-size: 11px;
  color: var(--muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
