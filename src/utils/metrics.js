import { normalizeTimestamp } from './format.js'

const DISK_IO_KEYS = ['read_bps', 'write_bps', 'read_iops', 'write_iops', 'await_ms', 'util']

export const KNOWN_METRIC_KEYS = new Set([
  'cpu', 'load_avg',
  'net_in_speed', 'net_out_speed', 'net_rx', 'net_tx', 'net_rx_monthly', 'net_tx_monthly',
  'processes', 'tcp_conn', 'udp_conn',
  'ram_total', 'ram_used', 'swap_total', 'swap_used', 'disk_total', 'disk_used', 'disk',
  'cpu_cores', 'cpu_info', 'gpu_info', 'arch', 'os', 'kernel_version', 'virtualization',
  'name', 'server_group', 'group', 'tags', 'region', 'country_code', 'country', 'ip_v4', 'ip_v6', 'boot_time', 'agent_version', 'is_online',
  'ping_ct', 'ping_cu', 'ping_cm', 'ping_bd',
  'ping_node_1', 'ping_node_2', 'ping_node_3', 'ping_node_4',
  'loss_ct', 'loss_cu', 'loss_cm', 'loss_bd',
  'loss_node_1', 'loss_node_2', 'loss_node_3', 'loss_node_4',
  'node_1_name', 'node_2_name', 'node_3_name', 'node_4_name',
  'ping', 'loss',
  'last_updated', 'report_timestamp', 'updated_at', 'timestamp'
])

const FRESHNESS_ONLY_KEYS = new Set(['last_updated', 'report_timestamp'])
const SEARCHABLE_METRIC_KEYS = new Set(['name', 'region', 'country_code', 'country', 'os', 'server_group', 'group', 'tags'])
const PROBE_FIELD_KEYS = new Set([
  'ping_ct', 'ping_cu', 'ping_cm', 'ping_bd',
  'ping_node_1', 'ping_node_2', 'ping_node_3', 'ping_node_4',
  'loss_ct', 'loss_cu', 'loss_cm', 'loss_bd',
  'loss_node_1', 'loss_node_2', 'loss_node_3', 'loss_node_4'
])

export function isValidDiskIo(disk) {
  if (!disk || typeof disk !== 'object' || Array.isArray(disk)) return false
  for (const key of DISK_IO_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(disk, key)) continue
    const n = Number(disk[key])
    if (Number.isFinite(n) && n > 0) return true
  }
  return false
}

export function extractSampleMetrics(sample) {
  if (!sample || typeof sample !== 'object') return null
  const raw = sample.data || sample.payload || sample.metrics || sample
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return raw
}

function normalizeMetricField(key, value) {
  if (value === undefined || !KNOWN_METRIC_KEYS.has(key)) return { valid: false }
  if (key === 'disk') {
    if (!isValidDiskIo(value)) return { valid: false }
    return { valid: true, value: { ...value } }
  }
  if (key === 'gpu_info') {
    if (Array.isArray(value)) return { valid: true, value }
    if (typeof value === 'string') {
      try {
        const gpu = JSON.parse(value)
        if (Array.isArray(gpu)) return { valid: true, value: gpu }
      } catch {
        // Keep previous valid gpu_info.
      }
    }
    return { valid: false }
  }
  if (key === 'updated_at' || key === 'timestamp') {
    return { valid: true, value: normalizeTimestamp(value) || value }
  }
  return { valid: true, value }
}

export function getServerMetricTimestamp(server) {
  return Math.max(
    normalizeTimestamp(server?.sample_timestamp),
    normalizeTimestamp(server?.last_updated),
    normalizeTimestamp(server?.report_timestamp),
    normalizeTimestamp(server?.updated_at)
  )
}

/**
 * Incremental merge: overwrites only defined known keys so report-level fields
 * (disk, gpu_info, ping/loss, processes, etc.) are NEVER wiped to undefined
 * by high-frequency CPU/RAM/Net samples.
 */
export function mergeServerMetrics(target, incoming, ts, fieldTsMap = null) {
  if (!target || !incoming) return target
  const next = { ...target }
  const sampleTime = normalizeTimestamp(ts ?? incoming.last_updated ?? incoming.report_timestamp ?? incoming.updated_at ?? incoming.timestamp)
  let searchableChanged = false
  let probeFieldTs = null
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || FRESHNESS_ONLY_KEYS.has(k)) continue
    const normalized = normalizeMetricField(k, v)
    if (normalized.valid) {
      if (SEARCHABLE_METRIC_KEYS.has(k) && next[k] !== normalized.value) {
        searchableChanged = true
      }
      if (PROBE_FIELD_KEYS.has(k)) {
        const rawFieldTs = fieldTsMap instanceof Map ? fieldTsMap.get(k) : fieldTsMap?.[k]
        const actualFieldTs = normalizeTimestamp(rawFieldTs) || sampleTime
        if (actualFieldTs > 0) {
          probeFieldTs ??= { ...(target._probeFieldTs || {}) }
          probeFieldTs[k] = Math.max(probeFieldTs[k] || 0, actualFieldTs)
        }
      }
      next[k] = normalized.value
    }
  }
  const finalProbeFieldTs = probeFieldTs || (target._probeFieldTs ? { ...target._probeFieldTs } : null)
  if (finalProbeFieldTs) {
    Object.defineProperty(next, '_probeFieldTs', {
      value: finalProbeFieldTs,
      enumerable: false,
      configurable: true,
      writable: true
    })
  }
  if (searchableChanged && (next._searchHay !== undefined || next._group !== undefined)) {
    const group = String(next.server_group || next.group || '').trim()
    const tagsText = Array.isArray(next.tags) ? next.tags.join(' ') : (next.tags || '')
    next._group = group
    next._searchHay = `${next.name || ''} ${next.region || ''} ${next.country_code || ''} ${next.country || ''} ${next.os || ''} ${group} ${tagsText}`.toLowerCase()
  }
  for (const key of ['last_updated', 'report_timestamp']) {
    const value = incoming[key]
    if (value !== undefined || (sampleTime > 0 && (key === 'last_updated' || next[key] !== undefined))) {
      next[key] = Math.max(normalizeTimestamp(next[key]), normalizeTimestamp(value), sampleTime) || value
    }
  }
  if (sampleTime > 0) next.sample_timestamp = sampleTime
  return next
}

function normalizeSampleList(samples, fallbackTs) {
  if (!Array.isArray(samples) || samples.length === 0) return []
  const normalizedFallback = normalizeTimestamp(fallbackTs)
  // Fast path for single-sample frames: skip array map/filter/sort allocations.
  if (samples.length === 1) {
    const sample = samples[0]
    const metrics = extractSampleMetrics(sample)
    if (!metrics) return []
    const ts = normalizeTimestamp(
      sample.ts ?? sample.timestamp ?? metrics.last_updated ?? metrics.report_timestamp ?? metrics.updated_at ?? metrics.timestamp ?? normalizedFallback
    )
    return [{ metrics, ts, order: 0 }]
  }
  const list = []
  let prevTs = -Infinity
  let needsSort = false
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]
    const metrics = extractSampleMetrics(sample)
    if (!metrics) continue
    const ts = normalizeTimestamp(
      sample.ts ?? sample.timestamp ?? metrics.last_updated ?? metrics.report_timestamp ?? metrics.updated_at ?? metrics.timestamp ?? normalizedFallback
    )
    if (ts < prevTs) needsSort = true
    prevTs = ts
    list.push({ metrics, ts, order: i })
  }
  if (needsSort) list.sort((a, b) => (a.ts - b.ts) || (a.order - b.order))
  return list
}

function createFieldMapFromServer(server) {
  const fieldMap = new Map()
  const baseTs = getServerMetricTimestamp(server)
  if (baseTs > 0 && server && typeof server === 'object') {
    for (const [k, v] of Object.entries(server)) {
      if (v !== undefined && KNOWN_METRIC_KEYS.has(k)) {
        fieldMap.set(k, baseTs)
      }
    }
  }
  return fieldMap
}

/**
 * Reusable per-field timestamp incremental merger shared by Dashboard (1s buffered),
 * ServerDetail (live WS), and REST latestReportUpdates replay.
 * Prevents out-of-order samples from overwriting newer field values and drops unknown keys.
 */
export function createIncrementalMetricsMerger() {
  const appliedFieldTs = new Map()
  const pendingBuffer = new Map()

  function ensureAppliedMap(key, server) {
    let map = appliedFieldTs.get(key)
    if (!map) {
      map = createFieldMapFromServer(server)
      appliedFieldTs.set(key, map)
    }
    return map
  }

  function seed(key, server) {
    appliedFieldTs.set(key, createFieldMapFromServer(server))
  }

  function seedMany(entries) {
    appliedFieldTs.clear()
    for (const [key, server] of entries) {
      appliedFieldTs.set(key, createFieldMapFromServer(server))
    }
  }

  function bufferSamples(key, samples, fallbackTs) {
    const normalizedSamples = normalizeSampleList(samples, fallbackTs)
    if (normalizedSamples.length === 0) return false

    let entry = pendingBuffer.get(key)
    if (!entry) {
      entry = { metrics: {}, fieldTs: new Map(), ts: 0 }
    }
    const appliedMap = appliedFieldTs.get(key)

    let wroteAnySample = false
    for (const { metrics, ts: sampleTs } of normalizedSamples) {
      let wroteAny = false
      for (const [k, rawVal] of Object.entries(metrics)) {
        if (rawVal === undefined || !KNOWN_METRIC_KEYS.has(k)) continue
        if (!FRESHNESS_ONLY_KEYS.has(k) && !normalizeMetricField(k, rawVal).valid) continue

        if (sampleTs === 0) {
          entry.metrics[k] = rawVal
          wroteAny = true
          continue
        }
        const bufferedTs = entry.fieldTs.get(k) ?? -Infinity
        const appliedTs = appliedMap?.get(k) ?? -Infinity
        if (sampleTs >= bufferedTs && sampleTs >= appliedTs) {
          entry.metrics[k] = rawVal
          entry.fieldTs.set(k, sampleTs)
          wroteAny = true
        }
      }
      if (wroteAny) {
        wroteAnySample = true
        if (sampleTs > entry.ts) entry.ts = sampleTs
      }
    }

    if (Object.keys(entry.metrics).length > 0) {
      pendingBuffer.set(key, entry)
    }
    return wroteAnySample
  }

  function flushKey(key, server) {
    const entry = pendingBuffer.get(key)
    if (!entry || !server) return { server, changed: false, acceptedMetrics: {} }
    pendingBuffer.delete(key)

    const appliedMap = ensureAppliedMap(key, server)
    const acceptedMetrics = {}
    const acceptedFieldTs = new Map()
    let acceptedCount = 0
    let maxAcceptedTs = 0

    for (const [k, v] of Object.entries(entry.metrics)) {
      if (v === undefined || !KNOWN_METRIC_KEYS.has(k)) continue
      const fTs = entry.fieldTs.get(k) || 0
      const appliedTs = appliedMap.get(k)
      if (fTs > 0 && appliedTs !== undefined && fTs < appliedTs) {
        continue
      }
      acceptedMetrics[k] = v
      acceptedCount += 1
      if (fTs > 0) {
        acceptedFieldTs.set(k, fTs)
        appliedMap.set(k, Math.max(appliedTs ?? 0, fTs))
        if (fTs > maxAcceptedTs) maxAcceptedTs = fTs
      }
    }

    if (acceptedCount === 0) return { server, changed: false, acceptedMetrics: {} }
    const next = mergeServerMetrics(server, acceptedMetrics, maxAcceptedTs || entry.ts, acceptedFieldTs)
    return { server: next, changed: true, acceptedMetrics }
  }

  function mergeSamples(key, server, samples, fallbackTs) {
    if (!server) return { server, changed: false, acceptedMetrics: {} }
    const normalizedSamples = normalizeSampleList(samples, fallbackTs)
    if (normalizedSamples.length === 0) return { server, changed: false, acceptedMetrics: {} }

    const appliedMap = ensureAppliedMap(key, server)
    const acceptedMetrics = {}
    const acceptedFieldTs = new Map()
    let acceptedCount = 0
    let maxAcceptedTs = 0

    for (const { metrics, ts: sampleTs } of normalizedSamples) {
      for (const [k, rawVal] of Object.entries(metrics)) {
        if (rawVal === undefined || !KNOWN_METRIC_KEYS.has(k)) continue
        if (!FRESHNESS_ONLY_KEYS.has(k) && !normalizeMetricField(k, rawVal).valid) continue

        const appliedTs = appliedMap.get(k)
        if (sampleTs > 0 && appliedTs !== undefined && sampleTs < appliedTs) {
          continue
        }
        acceptedMetrics[k] = rawVal
        acceptedCount += 1
        if (sampleTs > 0) {
          acceptedFieldTs.set(k, Math.max(acceptedFieldTs.get(k) ?? 0, sampleTs))
          appliedMap.set(k, Math.max(appliedTs ?? 0, sampleTs))
          if (sampleTs > maxAcceptedTs) maxAcceptedTs = sampleTs
        }
      }
    }

    if (acceptedCount === 0) return { server, changed: false, acceptedMetrics: {} }
    const next = mergeServerMetrics(server, acceptedMetrics, maxAcceptedTs || normalizeTimestamp(fallbackTs), acceptedFieldTs)
    return { server: next, changed: true, acceptedMetrics }
  }

  return {
    seed,
    seedMany,
    bufferSamples,
    flushKey,
    mergeSamples,
    pendingKeys: () => Array.from(pendingBuffer.keys()),
    hasPending: () => pendingBuffer.size > 0,
    clearPending: () => pendingBuffer.clear(),
    clearKey: (key) => {
      appliedFieldTs.delete(key)
      pendingBuffer.delete(key)
    },
    reset: () => {
      appliedFieldTs.clear()
      pendingBuffer.clear()
    }
  }
}

export function replayReportSamples(server, updates, targetServerId = null) {
  if (!server || !Array.isArray(updates) || updates.length === 0) return server
  const merger = createIncrementalMetricsMerger()
  const key = 'replay'
  merger.seed(key, server)
  let next = server
  for (const update of updates) {
    if (!update || !Array.isArray(update.samples)) continue
    if (targetServerId !== null && String(update.serverId ?? '') !== String(targetServerId)) continue
    const result = merger.mergeSamples(key, next, update.samples, update.reportTs)
    if (result.changed) next = result.server
  }
  return next
}
