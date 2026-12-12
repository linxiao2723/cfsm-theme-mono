// Resolve each layer separately: a legacy visitor preference can override a V2 site.
export function glassMode(...sources) {
  let mode = 'enhanced'
  for (const source of sources) {
    if (['off', 'standard', 'enhanced'].includes(source?.glassMode)) {
      mode = source.glassMode
    } else {
      const flag = String(source?.liquidGlass).trim().toLowerCase()
      if (flag === 'false' || flag === '0') mode = 'off'
      if (flag === 'true' || flag === '1') mode = 'enhanced'
    }
  }
  return mode
}
