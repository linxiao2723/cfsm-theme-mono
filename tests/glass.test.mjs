import assert from 'node:assert/strict'
import { test } from 'node:test'
import { glassMode } from '../src/utils/glass.js'
import {
  MAX_FILTER_CACHE, acquireFilter, displacement, drawMap, getFilterCacheSize, purgeIdleFilters
} from '../src/utils/optics.js'
import { isOpticalBackdropSupported } from '../src/composables/useLens.js'

function referenceDrawMap(pixels, w, h, radius) {
  const depth = Math.min(13, h * 0.31, radius)
  for (let y = 0; y < h; y++) {
    const dy = Math.max(0, Math.abs(y + 0.5 - h / 2) - h / 2 + radius)
    for (let x = 0; x < w; x++) {
      const dx = Math.max(0, Math.abs(x + 0.5 - w / 2) - w / 2 + radius)
      const d = Math.sqrt(dx * dx + dy * dy)
      const edge = radius - d
      const pull = d > 0 && edge >= 0 && edge < depth ? 127 * displacement(edge / depth) / d : 0
      const offset = (y * w + x) * 4
      pixels[offset] = 128 + (x < w / 2 ? dx : -dx) * pull
      pixels[offset + 1] = 128 + (y < h / 2 ? dy : -dy) * pull
      pixels[offset + 3] = 255
    }
  }
}

test('old glass flags, site defaults and visitor overrides retain their intent', () => {
  for (const flag of [false, '0', 0, 'false', ' FALSE ']) {
    assert.equal(glassMode({ liquidGlass: flag }), 'off')
  }
  assert.equal(glassMode({ liquidGlass: true }), 'enhanced')
  assert.equal(glassMode({ glassMode: 'standard', liquidGlass: true }), 'standard')
  assert.equal(glassMode({ glassMode: 'off' }, { liquidGlass: true }), 'enhanced')
  assert.equal(glassMode({ glassMode: 'standard' }, { viewMode: 'table' }), 'standard')
  assert.equal(glassMode({ liquidGlass: false }, { glassMode: 'invalid' }), 'off')
})

test('bevel pulls the backdrop inward symmetrically while preserving the centre', () => {
  assert.equal(displacement(0), 1)
  assert.equal(displacement(1), 0)
  assert.ok(displacement(0.1) > displacement(0.4))
  const pixels = new Uint8ClampedArray(100 * 32 * 4)
  drawMap(pixels, 100, 32, 16)
  const pixel = (x, y) => [...pixels.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 4)]
  assert.deepEqual(pixel(50, 16), [128, 128, 0, 255])
  assert.ok(pixel(1, 16)[0] > 150)
  assert.ok(pixel(98, 16)[0] < 106)
  assert.ok(pixel(50, 1)[1] > 150)
  assert.ok(pixel(50, 30)[1] < 106)
})

test('4-quadrant symmetric drawMap matches reference pixel-for-pixel across even, odd and degenerate sizes', () => {
  const cases = [
    [100, 32, 16],
    [101, 33, 14],
    [240, 56, 28],
    [32, 32, 16],
    [40, 40, 25],
    [15, 9, 4]
  ]
  for (const [w, h, r] of cases) {
    const fast = new Uint8ClampedArray(w * h * 4)
    const ref = new Uint8ClampedArray(w * h * 4)
    drawMap(fast, w, h, r)
    referenceDrawMap(ref, w, h, r)
    assert.deepEqual(fast, ref, `exact pixel equivalence for ${w}x${h} r=${r}`)
  }
})

test('LRU filter cache reuses idle entries without rebuilds and evicts LRU entries above capacity 16', (t) => {
  purgeIdleFilters()
  t.after(() => purgeIdleFilters())
  const originalGetComputedStyle = globalThis.getComputedStyle
  globalThis.getComputedStyle = () => ({ borderTopLeftRadius: '16px' })
  t.after(() => { globalThis.getComputedStyle = originalGetComputedStyle })

  let built = 0
  const removed = []
  const makeEl = (w, h) => ({
    offsetWidth: w,
    offsetHeight: h,
    style: {
      vars: {},
      setProperty(k, v) { this.vars[k] = v },
      removeProperty(k) { delete this.vars[k] }
    }
  })
  const builder = (w, h, r, split) => {
    const id = `test-lens-${++built}`
    return { id, users: 0, root: { remove() { removed.push(id) } } }
  }

  // Acquire & release same geometry: stays cached (users=0) and is reused with 0 extra builds.
  const elA = makeEl(120, 40)
  const rel1 = acquireFilter(elA, true, builder)
  assert.equal(built, 1)
  assert.equal(getFilterCacheSize(), 1)
  rel1()
  assert.equal(getFilterCacheSize(), 1, 'idle entry remains cached after refcount drops to 0')
  assert.deepEqual(removed, [])

  const rel2 = acquireFilter(elA, true, builder)
  assert.equal(built, 1, 'reacquired from LRU cache without rebuilding')
  rel2()

  // Fill past MAX_FILTER_CACHE (16) -> oldest idle entry is evicted.
  for (let i = 1; i <= MAX_FILTER_CACHE; i++) {
    const rel = acquireFilter(makeEl(120 + i * 2, 40), true, builder)
    rel()
  }
  assert.equal(getFilterCacheSize(), MAX_FILTER_CACHE)
  assert.deepEqual(removed, ['test-lens-1'], 'oldest idle LRU entry evicted when exceeding 16')

  purgeIdleFilters()
  assert.equal(getFilterCacheSize(), 0)
})

test('LRU cache increments active refcount before eviction so 17+ simultaneously active filters never self-evict', (t) => {
  purgeIdleFilters()
  t.after(() => purgeIdleFilters())
  const originalGetComputedStyle = globalThis.getComputedStyle
  globalThis.getComputedStyle = () => ({ borderTopLeftRadius: '16px' })
  t.after(() => { globalThis.getComputedStyle = originalGetComputedStyle })

  let built = 0
  const removed = []
  const makeEl = (w, h) => ({
    offsetWidth: w,
    offsetHeight: h,
    style: {
      vars: {},
      setProperty(k, v) { this.vars[k] = v },
      removeProperty(k) { delete this.vars[k] }
    }
  })
  const builder = () => {
    const id = `active-lens-${++built}`
    return { id, users: 0, root: { remove() { removed.push(id) } } }
  }

  // Acquire 17 distinct active filters simultaneously (all users === 1).
  const releases = []
  for (let i = 1; i <= MAX_FILTER_CACHE + 1; i++) {
    releases.push(acquireFilter(makeEl(100 + i * 2, 36), true, builder))
  }
  assert.equal(getFilterCacheSize(), MAX_FILTER_CACHE + 1, '17 simultaneously active filters stay alive')
  assert.deepEqual(removed, [], 'no active filter (including the 17th) may be evicted')

  // Releasing 2 filters leaves 15 active + 2 idle -> next release triggers LRU eviction back to 16.
  releases[0]()
  releases[1]()
  assert.equal(getFilterCacheSize(), MAX_FILTER_CACHE, 'evicts only idle entry once above capacity')
  assert.deepEqual(removed, ['active-lens-1'])

  for (let i = 2; i < releases.length; i++) releases[i]()
  purgeIdleFilters()
  assert.equal(getFilterCacheSize(), 0)
})

test('isOpticalBackdropSupported accepts desktop Chromium and excludes iOS/iPadOS WebKit and non-Chromium', () => {
  const css = { supports: (prop, val) => prop === 'backdrop-filter' && val === 'url("#lens")' }
  const chromeWin = { chrome: {}, ResizeObserver: class {} }

  assert.equal(isOpticalBackdropSupported(chromeWin, {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    platform: 'MacIntel', maxTouchPoints: 0
  }, css), true)

  for (const [label, nav] of [
    ['CriOS', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) CriOS/130.0.0.0 Mobile Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 }],
    ['FxiOS', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) FxiOS/130.0 Mobile Safari/605.1.15', platform: 'iPhone', maxTouchPoints: 5 }],
    ['EdgiOS', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) EdgiOS/130.0 Mobile Safari/605.1.15', platform: 'iPhone', maxTouchPoints: 5 }],
    ['iPadOS desktop UA', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 }]
  ]) {
    assert.equal(isOpticalBackdropSupported(chromeWin, nav, css), false, label)
  }

  assert.equal(isOpticalBackdropSupported({ ResizeObserver: class {} }, { userAgent: 'Firefox/131.0' }, css), false)
})
