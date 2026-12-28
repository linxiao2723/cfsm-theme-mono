<template>
  <div
    ref="track" class="segments" role="group" :aria-label="label"
    :class="{ 'is-dragging': dragging, 'is-overflowing': overflow }"
    @pointerdown="start" @pointermove="move" @pointerup="end"
    @pointercancel="cancel" @lostpointercapture="cancel" @keydown="key"
  >
    <span v-if="enhanced" ref="lens" v-lens class="segment-lens" aria-hidden="true"></span>
    <button
      v-for="(option, i) in options" :key="option.value" type="button" :class="[buttonClass, { active: modelValue === option.value }]"
      :aria-pressed="modelValue === option.value" :title="option.label" @click="pick(i, $event)"
    >{{ option.label }}</button>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { activeGlass } from '../composables/useTheme.js'

const props = defineProps({
  modelValue: { type: [String, Number], required: true },
  options: { type: Array, required: true },
  label: { type: String, required: true },
  buttonClass: { type: String, default: 'filter-pill' }
})
const emit = defineEmits(['update:modelValue'])
const enhanced = computed(() => activeGlass.value === 'enhanced')
const track = ref(null)
const lens = ref(null)
const dragging = ref(false)
const overflow = ref(false)
const buttons = () => [...track.value.querySelectorAll('button')]
let pointer
let ignoreClick = false
let observer
let animation
let positioned = false

// Animate only the transform, keeping the lens raster at its final size.
function syncOverflow() {
  const host = track.value
  if (host) overflow.value = host.scrollWidth > host.clientWidth + 1
}

function place(animated = false) {
  const host = track.value
  syncOverflow()
  const glass = lens.value
  if (!host || !glass || dragging.value) return
  const target = host.querySelector('button.active')
  glass.hidden = !target
  if (!target) return
  const left = target.offsetLeft
  const width = target.offsetWidth
  const before = glass.getBoundingClientRect()
  const shift = before.left - target.getBoundingClientRect().left
  animation?.cancel()
  glass.style.width = `${width}px`
  glass.style.transform = `translateX(${left}px)`
  if (animated && positioned && width && Math.abs(shift) > 0.5 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const frames = []
    for (let i = 0; i <= 24; i++) {
      const t = i / 24
      const rest = i === 24 ? 0 : Math.exp(-6.6 * t) * (Math.cos(9 * t) + 6.6 / 9 * Math.sin(9 * t))
      const stretch = 0.18 * Math.sin(Math.PI * t) * Math.exp(-2 * t)
      const scale = 1 + (before.width / width - 1) * rest + stretch
      const x = left + shift * rest - width * stretch / 2
      frames.push({ transform: `translateX(${x}px) scale(${scale}, ${1 - stretch * 0.6})` })
    }
    animation = glass.animate(frames, { duration: 405 })
  }
  positioned = true
  if (left < host.scrollLeft || left + width > host.scrollLeft + host.clientWidth) {
    host.scrollLeft = left + (width - host.clientWidth) / 2
  }
}

function observe() {
  observer?.disconnect()
  positioned = false
  if (!track.value) return
  observer?.observe(track.value)
  for (const button of buttons()) observer?.observe(button)
  place()
}

function select(i) {
  const next = props.options[i]
  if (next && next.value !== props.modelValue) emit('update:modelValue', next.value)
  else place(true)
}

function pick(i, e) {
  if (!ignoreClick || e.detail === 0) select(i)
  ignoreClick = false
}

function key(e) {
  const list = buttons()
  const i = list.indexOf(e.target)
  if (i < 0) return
  const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: list.length - 1 }[e.key]
  if (next === undefined) return
  e.preventDefault()
  const index = (next + list.length) % list.length
  list[index].focus({ preventScroll: true })
  select(index)
}

function start(e) {
  ignoreClick = false
  if (!enhanced.value || !e.isPrimary || e.button !== 0 || !e.target.matches('button')) return
  if (overflow.value && e.pointerType === 'touch' && !e.target.classList.contains('active')) return
  pointer = { id: e.pointerId, x: e.clientX }
  e.target.setPointerCapture(e.pointerId)
}

function move(e) {
  if (pointer?.id !== e.pointerId || !lens.value) return
  if (!dragging.value && Math.abs(e.clientX - pointer.x) < 4) return
  animation?.cancel()
  dragging.value = true
  const host = track.value
  const x = e.clientX - host.getBoundingClientRect().left + host.scrollLeft - host.clientLeft
  const list = buttons()
  const index = list.findIndex(b => x < b.offsetLeft + b.offsetWidth)
  pointer.index = index < 0 ? list.length - 1 : index
  const width = list[pointer.index].offsetWidth
  const left = Math.max(0, Math.min(host.scrollWidth - width, x - width / 2))
  lens.value.style.width = `${width}px`
  lens.value.style.transform = `translateX(${left}px)`
}

function end(e) {
  if (pointer?.id !== e.pointerId) return
  const index = pointer.index
  pointer = null
  if (!dragging.value) return
  dragging.value = false
  ignoreClick = true
  select(index)
}

function cancel(e) {
  if (pointer?.id !== e.pointerId) return
  pointer = null
  dragging.value = false
  place(true)
}

onMounted(() => {
  if (window.ResizeObserver) observer = new ResizeObserver(() => place())
  observe()
})
watch([enhanced, () => props.options.length], observe, { flush: 'post' })
watch(() => props.modelValue, () => place(true), { flush: 'post' })
onBeforeUnmount(() => {
  observer?.disconnect()
  animation?.cancel()
})
</script>
