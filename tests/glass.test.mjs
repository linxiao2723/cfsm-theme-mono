import assert from 'node:assert/strict'
import { test } from 'node:test'
import { glassMode } from '../src/utils/glass.js'
import { displacement, drawMap } from '../src/utils/optics.js'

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
