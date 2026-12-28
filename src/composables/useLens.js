import { watch } from 'vue'
import { activeGlass } from './useTheme.js'

const cleanup = new WeakMap()

// Only desktop/Android Chromium samples SVG-filtered HTML backdrops reliably.
// Explicitly exclude iOS/iPadOS WebKit browsers (CriOS/FxiOS/EdgiOS/etc.) where
// backdrop-filter: url(#...) is unsupported or causes backdrop blur loss.
export function isOpticalBackdropSupported(
  win = globalThis.window,
  nav = globalThis.navigator,
  css = globalThis.CSS
) {
  if (!win || !win.chrome || typeof win.ResizeObserver !== 'function') return false
  if (!css || typeof css.supports !== 'function' || !css.supports('backdrop-filter', 'url("#lens")')) return false
  const ua = String(nav?.userAgent || '')
  if (/CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|iPhone|iPad|iPod/i.test(ua)) return false
  if (nav?.platform === 'MacIntel' && Number(nav?.maxTouchPoints || 0) > 1) return false
  return true
}

let opticsModulePromise = null
function loadOptics() {
  opticsModulePromise ??= import('../utils/optics.js').catch((err) => {
    opticsModulePromise = null
    throw err
  })
  return opticsModulePromise
}

export const lens = {
  mounted(el, { modifiers }) {
    if (!isOpticalBackdropSupported()) return
    const flat = matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)')
    const small = matchMedia('(max-width: 640px), (pointer: coarse)')
    let release
    let version = 0
    let rafId = 0

    const cancelRaf = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const clear = () => {
      cancelRaf()
      version++
      release?.()
      release = null
    }

    const fit = async () => {
      const current = ++version
      try {
        const { acquireFilter } = await loadOptics()
        if (current !== version || !el.isConnected) return
        release?.()
        release = acquireFilter(el, !small.matches && !modifiers.light)
      } catch {
        // A blocked canvas or missing optional chunk must leave normal blur usable.
        clear()
      }
    }

    const scheduleFit = () => {
      if (rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        fit()
      })
    }

    const observer = new ResizeObserver(scheduleFit)
    const sync = () => {
      observer.disconnect()
      clear()
      if (activeGlass.value === 'enhanced' && !flat.matches && !(small.matches && modifiers.light)) {
        observer.observe(el)
      } else if (opticsModulePromise) {
        opticsModulePromise.then(({ purgeIdleFilters }) => purgeIdleFilters()).catch(() => {})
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
