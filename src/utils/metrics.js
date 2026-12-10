import { normalizeTimestamp } from './format.js'

export function extractSampleMetrics(sample) {
  if (!sample || typeof sample !== 'object') return null
  const raw = sample.data || sample.payload || sample.metrics || sample
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return raw
}

/**
 * Incremental merge: overwrites only defined keys so report-level fields
 * (disk, gpu_info, ping/loss, processes, etc.) are NEVER wiped to undefined
 * by high-frequency CPU/RAM/Net samples.
 */
export function mergeServerMetrics(target, incoming, ts) {
  if (!target || !incoming) return target
  const next = { ...target }
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || k === '__proto__' || k === 'last_updated' || k === 'report_timestamp') continue
    if (k === 'gpu_info' && typeof v === 'string') {
      try {
        const gpu = JSON.parse(v)
        if (Array.isArray(gpu)) next.gpu_info = gpu
      } catch {
        // Keep previous valid gpu_info.
      }
    } else if (k === 'updated_at' || k === 'timestamp') {
      next[k] = normalizeTimestamp(v) || v
    } else {
      next[k] = v
    }
  }
  const sampleTime = normalizeTimestamp(ts ?? incoming.report_timestamp ?? incoming.last_updated ?? incoming.updated_at ?? incoming.timestamp)
  for (const key of ['last_updated', 'report_timestamp']) {
    const value = incoming[key]
    if (value !== undefined || (sampleTime > 0 && (key === 'last_updated' || next[key] !== undefined))) {
      next[key] = Math.max(normalizeTimestamp(next[key]), normalizeTimestamp(value), sampleTime) || value
    }
  }
  if (sampleTime > 0) next.sample_timestamp = sampleTime
  return next
}
