<template>
  <span class="switch" :class="{ 'is-dragging': position !== null }">
    <input
      type="checkbox" :checked="modelValue"
      @change="emit('update:modelValue', $event.target.checked)"
      @pointerdown="start" @pointermove="move" @pointerup="end"
      @pointercancel="cancel" @lostpointercapture="cancel" @click="click"
    />
    <span class="switch-slider">
      <span v-if="activeGlass === 'enhanced'" v-lens class="switch-knob"
        :style="position === null ? null : { '--knob-x': `${position * 100}%` }"></span>
    </span>
  </span>
</template>

<script setup>
import { ref } from 'vue'
import { activeGlass } from '../composables/useTheme.js'

const props = defineProps({ modelValue: Boolean })
const emit = defineEmits(['update:modelValue'])
const position = ref(null)
let pointer
let dragged = false

function start(e) {
  dragged = false
  if (activeGlass.value !== 'enhanced' || !e.isPrimary || e.button !== 0) return
  pointer = { id: e.pointerId, start: e.clientX, box: e.target.getBoundingClientRect() }
  e.target.setPointerCapture(e.pointerId)
}

function move(e) {
  if (pointer?.id !== e.pointerId || (position.value === null && Math.abs(e.clientX - pointer.start) < 4)) return
  const { left, width } = pointer.box
  position.value = Math.min(1, Math.max(0, (e.clientX - left) / width * 2 - 0.5))
}

function cancel(e) {
  if (pointer?.id !== e.pointerId) return
  pointer = null
  position.value = null
}

function end(e) {
  if (pointer?.id !== e.pointerId) return
  if (position.value !== null) {
    dragged = true
    emit('update:modelValue', position.value >= 0.5)
  }
  cancel(e)
}

function click(e) {
  // The native checkbox would otherwise toggle again after a drag commits.
  if (dragged && e.detail) {
    e.preventDefault()
    queueMicrotask(() => { e.target.checked = props.modelValue })
  }
  dragged = false
}
</script>
