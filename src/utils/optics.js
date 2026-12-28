/*!
 * Bevel profile adapted from Glisse (src/internal/optics.ts).
 * MIT License
 * Copyright (c) 2026 Kelvin Zhang
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export const MAX_FILTER_CACHE = 16

const NEUTRAL_U32 = new Uint32Array(new Uint8ClampedArray([128, 128, 0, 255]).buffer)[0]
const SCRATCH_U8 = new Uint8ClampedArray(4)
const SCRATCH_U32 = new Uint32Array(SCRATCH_U8.buffer)

function packRgba(r, g, b, a) {
  SCRATCH_U8[0] = r
  SCRATCH_U8[1] = g
  SCRATCH_U8[2] = b
  SCRATCH_U8[3] = a
  return SCRATCH_U32[0]
}

export function displacement(t) {
  return 1 - Math.sqrt(t * (2 - t))
}

// The red/green channels encode inward X/Y deflections along a rounded box.
// Bulk-fills neutral [128, 128, 0, 255] first, then computes only the top-left
// radius x radius bevel quadrant + straight edge strips and mirrors 4 ways.
// Mathematically identical to the full-pixel loop with ~99% less math on large boxes.
export function drawMap(pixels, w, h, radius) {
  const total = w * h
  if (total <= 0) return

  const aligned = (pixels.byteOffset & 3) === 0
  const u32 = aligned ? new Uint32Array(pixels.buffer, pixels.byteOffset, total) : null
  if (u32) {
    u32.fill(NEUTRAL_U32)
  } else {
    for (let i = 0; i < total * 4; i += 4) {
      pixels[i] = 128
      pixels[i + 1] = 128
      pixels[i + 2] = 0
      pixels[i + 3] = 255
    }
  }

  const depth = Math.min(13, h * 0.31, radius)
  if (depth <= 0) return

  const halfW = w / 2
  const halfH = h / 2
  const maxHalfX = Math.ceil(halfW)
  const maxHalfY = Math.ceil(halfH)
  const cornerW = Math.min(Math.ceil(radius), maxHalfX)
  const cornerH = Math.min(Math.ceil(radius), maxHalfY)

  // 1. Top-left corner quadrant (dx >= 0, dy >= 0) mirrored into all 4 corners.
  for (let y = 0; y < cornerH; y++) {
    const dy = Math.max(0, Math.abs(y + 0.5 - halfH) - halfH + radius)
    const y2 = h - 1 - y
    const yTopLess = y < halfH
    const yBotLess = y2 < halfH
    const rowTop = y * w
    const rowBot = y2 * w

    for (let x = 0; x < cornerW; x++) {
      const dx = Math.max(0, Math.abs(x + 0.5 - halfW) - halfW + radius)
      const d = Math.sqrt(dx * dx + dy * dy)
      const edge = radius - d
      if (!(d > 0 && edge >= 0 && edge < depth)) continue

      const pull = 127 * displacement(edge / depth) / d
      const px = dx * pull
      const py = dy * pull
      const x2 = w - 1 - x
      const rLeft = 128 + (x < halfW ? px : -px)
      const rRight = 128 + (x2 < halfW ? px : -px)
      const gTop = 128 + (yTopLess ? py : -py)
      const gBot = 128 + (yBotLess ? py : -py)

      if (u32) {
        u32[rowTop + x] = packRgba(rLeft, gTop, 0, 255)
        u32[rowTop + x2] = packRgba(rRight, gTop, 0, 255)
        u32[rowBot + x] = packRgba(rLeft, gBot, 0, 255)
        u32[rowBot + x2] = packRgba(rRight, gBot, 0, 255)
      } else {
        let o = (rowTop + x) * 4
        pixels[o] = rLeft; pixels[o + 1] = gTop; pixels[o + 3] = 255
        o = (rowTop + x2) * 4
        pixels[o] = rRight; pixels[o + 1] = gTop; pixels[o + 3] = 255
        o = (rowBot + x) * 4
        pixels[o] = rLeft; pixels[o + 1] = gBot; pixels[o + 3] = 255
        o = (rowBot + x2) * 4
        pixels[o] = rRight; pixels[o + 1] = gBot; pixels[o + 3] = 255
      }
    }
  }

  // 2. Top & bottom straight edges (dx === 0, x in [cornerW, w - cornerW)).
  const straightXStart = cornerW
  const straightXEnd = w - cornerW
  if (straightXStart < straightXEnd) {
    const bandY = Math.min(Math.ceil(depth), cornerH)
    for (let y = 0; y < bandY; y++) {
      const dy = Math.max(0, Math.abs(y + 0.5 - halfH) - halfH + radius)
      const edge = radius - dy
      if (!(dy > 0 && edge >= 0 && edge < depth)) continue
      const py = 127 * displacement(edge / depth)
      const y2 = h - 1 - y
      const gTop = 128 + (y < halfH ? py : -py)
      const gBot = 128 + (y2 < halfH ? py : -py)
      const rowTop = y * w
      const rowBot = y2 * w

      if (u32) {
        u32.fill(packRgba(128, gTop, 0, 255), rowTop + straightXStart, rowTop + straightXEnd)
        u32.fill(packRgba(128, gBot, 0, 255), rowBot + straightXStart, rowBot + straightXEnd)
      } else {
        for (let x = straightXStart; x < straightXEnd; x++) {
          let o = (rowTop + x) * 4
          pixels[o] = 128; pixels[o + 1] = gTop; pixels[o + 3] = 255
          o = (rowBot + x) * 4
          pixels[o] = 128; pixels[o + 1] = gBot; pixels[o + 3] = 255
        }
      }
    }
  }

  // 3. Left & right straight edges (dy === 0, y in [cornerH, h - cornerH)).
  const straightYStart = cornerH
  const straightYEnd = h - cornerH
  if (straightYStart < straightYEnd) {
    const bandX = Math.min(Math.ceil(depth), cornerW)
    for (let x = 0; x < bandX; x++) {
      const dx = Math.max(0, Math.abs(x + 0.5 - halfW) - halfW + radius)
      const edge = radius - dx
      if (!(dx > 0 && edge >= 0 && edge < depth)) continue
      const px = 127 * displacement(edge / depth)
      const x2 = w - 1 - x
      const rLeft = 128 + (x < halfW ? px : -px)
      const rRight = 128 + (x2 < halfW ? px : -px)

      if (u32) {
        const leftVal = packRgba(rLeft, 128, 0, 255)
        const rightVal = packRgba(rRight, 128, 0, 255)
        for (let y = straightYStart; y < straightYEnd; y++) {
          const row = y * w
          u32[row + x] = leftVal
          u32[row + x2] = rightVal
        }
      } else {
        for (let y = straightYStart; y < straightYEnd; y++) {
          const row = y * w
          let o = (row + x) * 4
          pixels[o] = rLeft; pixels[o + 1] = 128; pixels[o + 3] = 255
          o = (row + x2) * 4
          pixels[o] = rRight; pixels[o + 1] = 128; pixels[o + 3] = 255
        }
      }
    }
  }
}

let nextId = 0
const filters = new Map()

function svg(name, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
  return node
}

function buildFilter(w, h, radius, split) {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const map = ctx.createImageData(w, h)
  drawMap(map.data, w, h, radius)
  ctx.putImageData(map, 0, 0)
  const id = `mono-lens-${++nextId}`
  const root = svg('svg', { width: 0, height: 0, 'aria-hidden': 'true' })
  root.style.position = 'absolute'
  const filter = svg('filter', {
    id, x: 0, y: 0, width: '100%', height: '100%', 'color-interpolation-filters': 'sRGB',
  })
  filter.append(svg('feImage', {
    href: canvas.toDataURL(), preserveAspectRatio: 'none', x: 0, y: 0, width: '100%', height: '100%', result: 'map'
  }))
  const strength = Math.min(26, h * 0.72)
  const bend = factor => svg('feDisplacementMap', {
    in: 'SourceGraphic', in2: 'map', scale: strength * factor, xChannelSelector: 'R', yChannelSelector: 'G'
  })
  if (split) {
    // Separate only along the beveled rim; do not tint the labels above it.
    for (const [i, factor] of [1.14, 1, 0.86].entries()) {
      const matrix = new Array(20).fill(0)
      matrix[i * 6] = 1
      matrix[18] = 1
      filter.append(bend(factor), svg('feColorMatrix', { type: 'matrix', values: matrix.join(' '), result: `c${i}` }))
    }
    filter.append(svg('feBlend', { in: 'c0', in2: 'c1', mode: 'screen', result: 'rg' }))
    filter.append(svg('feBlend', { in: 'rg', in2: 'c2', mode: 'screen' }))
  } else {
    filter.append(bend(1))
  }
  root.append(filter)
  document.body.append(root)
  return { root, id, users: 0 }
}

function touchLru(key, entry) {
  filters.delete(key)
  filters.set(key, entry)
}

function evictOverflowLru() {
  if (filters.size <= MAX_FILTER_CACHE) return
  for (const [key, entry] of filters) {
    if (filters.size <= MAX_FILTER_CACHE) break
    if (entry.users <= 0) {
      entry.root?.remove?.()
      filters.delete(key)
    }
  }
}

export function purgeIdleFilters() {
  for (const [key, entry] of filters) {
    if (entry.users <= 0) {
      entry.root?.remove?.()
      filters.delete(key)
    }
  }
}

export function getFilterCacheSize() {
  return filters.size
}

export function acquireFilter(el, split, builder = buildFilter) {
  const w = el.offsetWidth
  const h = el.offsetHeight
  if (!w || !h || w * h > 120000) return
  const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius), h / 2, w / 2)
  if (!r) return
  const key = [w, h, r, split].join(':')
  let filter = filters.get(key)
  if (filter) {
    filter.users++
    touchLru(key, filter)
  } else {
    filter = builder(w, h, r, split)
    if (!filter) return
    // Mark active (users = 1) BEFORE LRU eviction so a newly acquired 17th
    // active filter can never evict itself while all entries are in use.
    filter.users = 1
    filters.set(key, filter)
    evictOverflowLru()
  }
  el.style.setProperty('--mono-lens', `url("#${filter.id}")`)
  let released = false
  return () => {
    if (released) return
    released = true
    el.style.removeProperty('--mono-lens')
    filter.users = Math.max(0, filter.users - 1)
    if (filter.users === 0) {
      evictOverflowLru()
    }
  }
}
