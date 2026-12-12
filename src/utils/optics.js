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

export function displacement(t) {
  return 1 - Math.sqrt(t * (2 - t))
}

// The red/green channels encode inward X/Y deflections along a rounded box.
// Only the bevel has a slope. The flat centre stays neutral.
export function drawMap(pixels, w, h, radius) {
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

export function acquireFilter(el, split) {
  const w = el.offsetWidth
  const h = el.offsetHeight
  if (!w || !h || w * h > 120000) return
  const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius), h / 2, w / 2)
  if (!r) return
  const key = [w, h, r, split].join(':')
  const filter = filters.get(key) || buildFilter(w, h, r, split)
  if (!filter) return
  filters.set(key, filter)
  filter.users++
  el.style.setProperty('--mono-lens', `url("#${filter.id}")`)
  return () => {
    el.style.removeProperty('--mono-lens')
    if (--filter.users === 0) {
      filter.root.remove()
      filters.delete(key)
    }
  }
}
