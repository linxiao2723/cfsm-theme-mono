import { isCrossOrigin, isSecureCredentialUrl, isTrustedApiBase, resolveTrustedApiBase } from './config.js'
import { normalizeTimestamp } from './format.js'
import { getJwtToken } from './http.js'

const MAX_RETRIES = 8
const BASE_DELAY_MS = 1500
const MAX_DELAY_MS = 30000
const MAX_SUBSCRIPTION_IDS = 500
const VALID_SERVER_ID = /^[A-Za-z0-9._:-]{1,64}$/

function toWsOrigin(apiBase) {
  return apiBase.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
}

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

export class CFSMWebSocketClient {
  constructor({ apiBase, scope, ids = [], timeoutMinutes = 0, onBatchUpdate, onStatusChange, onTimeoutPrompt }) {
    this.apiBase = resolveTrustedApiBase(apiBase)
    this.scope = scope // 'all' or serverId
    this.ids = scope === 'all' && Array.isArray(ids)
      ? ids.filter((id) => typeof id === 'string' && VALID_SERVER_ID.test(id)).slice(0, MAX_SUBSCRIPTION_IDS)
      : []
    this.timeoutMinutes = Number(timeoutMinutes || 0)
    this.onBatchUpdate = onBatchUpdate
    this.onStatusChange = onStatusChange
    this.onTimeoutPrompt = onTimeoutPrompt

    this.ws = null
    this.retryCount = 0
    this.retryTimer = null
    this.timeoutTimer = null
    this.closedByUser = false
    this.timedOut = false
  }

  connect() {
    if (this.ws || this.timedOut) return
    this.closedByUser = false
    this.retryCount = 0
    this._clearTimers()
    this._open()
  }

  _armSessionTimeout() {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
    if (this.timeoutMinutes > 0) {
      this.timeoutTimer = setTimeout(() => {
        this.timedOut = true
        this.disconnect(true)
        this.onStatusChange?.('timeout')
        this.onTimeoutPrompt?.()
      }, this.timeoutMinutes * 60 * 1000)
    }
  }

  resumeAfterTimeout() {
    this.timedOut = false
    this.connect()
  }

  _open() {
    if (this.closedByUser || this.timedOut || this.ws) return

    const wsBase = toWsOrigin(this.apiBase).replace(/\/+$/, '')
    if (!isSecureCredentialUrl(wsBase)) {
      this.onStatusChange?.('failed')
      return
    }
    const params = new URLSearchParams()
    params.set('subscribe', this.scope)

    // Same-origin uses the cfsm_auth cookie.
    if (isCrossOrigin(this.apiBase) && isTrustedApiBase(this.apiBase)) {
      const jwt = getJwtToken()
      if (jwt) params.set('token', jwt)
    }

    const url = `${wsBase}/api/ws?${params.toString()}`
    this.onStatusChange?.('connecting')

    let socket
    try {
      socket = new WebSocket(url)
      this.ws = socket
    } catch {
      this._scheduleReconnect()
      return
    }

    socket.onopen = () => {
      if (this.ws !== socket) return
      this.retryCount = 0
      this._armSessionTimeout()
      this.onStatusChange?.('connected')
      if (this.scope === 'all') {
        try {
          socket.send(JSON.stringify({
            type: 'subscribe',
            scope: 'all',
            ids: this.ids
          }))
        } catch {}
      }
    }

    socket.onmessage = (event) => {
      if (this.ws !== socket) return
      try {
        const msg = JSON.parse(event.data)
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'ping') {
          socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }))
        } else if (msg.type === 'batchUpdate' && Array.isArray(msg.updates)) {
          this.onBatchUpdate?.(msg.updates, msg.ts || Date.now())
        }
      } catch {
        // Ignore malformed frames
      }
    }

    socket.onclose = (event) => {
      if (this.ws !== socket) return
      this.ws = null
      this._clearTimers()
      if (event?.code === 1008) {
        this.onStatusChange?.('failed')
        return
      }
      if (!this.closedByUser && !this.timedOut) {
        this.onStatusChange?.('disconnected')
        this._scheduleReconnect()
      }
    }

    socket.onerror = () => {
      // onclose handles backoff reconnect
    }
  }

  _scheduleReconnect() {
    if (this.closedByUser || this.timedOut) return
    if (this.retryCount >= MAX_RETRIES) {
      this.onStatusChange?.('failed')
      return
    }
    const delay = Math.min(BASE_DELAY_MS * Math.pow(2, this.retryCount), MAX_DELAY_MS)
    this.retryCount += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this._open()
    }, delay)
  }

  _clearTimers() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
  }

  disconnect(keepTimedOutFlag = false) {
    this.closedByUser = true
    if (!keepTimedOutFlag) this.timedOut = false
    this._clearTimers()
    if (this.ws) {
      try {
        this.ws.onclose = null
        this.ws.close()
      } catch {}
      this.ws = null
    }
    if (!keepTimedOutFlag) {
      this.onStatusChange?.('paused')
    }
  }
}
