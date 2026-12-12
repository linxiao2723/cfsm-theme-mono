import { watch } from 'vue'
import { activeGlass } from './useTheme.js'

const cleanup = new WeakMap()

// Only Chromium samples SVG-filtered HTML backdrops reliably. Other engines
// keep the same controls, lighting and motion with a plain frosted backdrop.
export const lens = {
  mounted(el, { modifiers }) {
    if (!window.chrome || !window.ResizeObserver || !CSS.supports('backdrop-filter', 'url("#lens")')) return
    const flat = matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)')
    const small = matchMedia('(max-width: 640px), (pointer: coarse)')
    let release
    let version = 0
    const clear = () => {
      version++
      release?.()
      release = null
    }
    const fit = async () => {
      const current = ++version
      try {
        const { acquireFilter } = await import('../utils/optics.js')
        if (current !== version || !el.isConnected) return
        release?.()
        release = acquireFilter(el, !small.matches && !modifiers.light)
      } catch {
        // A blocked canvas or missing optional chunk must leave normal blur usable.
        clear()
      }
    }
    const observer = new ResizeObserver(fit)
    const sync = () => {
      observer.disconnect()
      clear()
      if (activeGlass.value === 'enhanced' && !flat.matches && !(small.matches && modifiers.light)) {
        observer.observe(el)
      }
    }
    flat.addEventListener('change', sync)
    small.addEventListener('change', sync)
    const stop = watch(activeGlass, sync, { immediate: true, flush: 'post' })
    cleanup.set(el, () => {
      stop()
      observer.disconnect()
      flat.removeEventListener('change', sync)
      small.removeEventListener('change', sync)
      clear()
    })
  },
  beforeUnmount(el) {
    cleanup.get(el)?.()
    cleanup.delete(el)
  }
}
