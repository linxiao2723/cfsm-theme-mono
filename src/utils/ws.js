import { isCrossOrigin, isSecureCredentialUrl, isTrustedApiBase, resolveTrustedApiBase } from './config.js'
import { clearWsTimedOut, getJwtToken, isWsTimedOut, markWsHiddenWhileTimedOut, markWsTimedOut, resetWsTimeoutState, shouldSendJwt, wasWsHiddenWhileTimedOut } from './http.js'

const MAX_RETRIES = 8
const BASE_DELAY_MS = 1500
const MAX_DELAY_MS = 30000
const STABLE_CONNECTION_MS = 5000
export const MAX_SUBSCRIPTION_IDS = 500
const VALID_SERVER_ID = /^[A-Za-z0-9._:-]{1,64}$/

export { clearWsTimedOut, isWsTimedOut, markWsHiddenWhileTimedOut, markWsTimedOut, resetWsTimeoutState, wasWsHiddenWhileTimedOut }

function toWsOrigin(apiBase) {
  return apiBase.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
}

export class CFSMWebSocketClient {
  constructor({ apiBase, scope, ids = [], timeoutMinutes = 0, siteConfig = null, onBatchUpdate, onStatusChange, onTimeoutPrompt }) {
    this.apiBase = resolveTrustedApiBase(apiBase)
    this.scope = scope // 'all' or serverId
    const validIds = scope === 'all' && Array.isArray(ids)
      ? ids.filter((id) => typeof id === 'string' && VALID_SERVER_ID.test(id))
      : []
    this.ids = validIds.slice(0, MAX_SUBSCRIPTION_IDS)
    this.truncatedIdsCount = Math.max(0, validIds.length - this.ids.length)
    this.timeoutMinutes = Number(timeoutMinutes || 0)
    this.siteConfig = siteConfig
    this.onBatchUpdate = onBatchUpdate
    this.onStatusChange = onStatusChange
    this.onTimeoutPrompt = onTimeoutPrompt

    this.ws = null
    this.retryCount = 0
    this.retryTimer = null
    this.timeoutTimer = null
    this.stableTimer = null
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

  _markMessageReceived() {
    this.hasReceivedMessage = true
  }

  _armSessionTimeout() {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
    if (this.timeoutMinutes > 0) {
      this.timeoutTimer = setTimeout(() => {
        this.timedOut = true
        markWsTimedOut(this.apiBase)
        this.disconnect(true)
        this.onStatusChange?.('timeout')
        this.onTimeoutPrompt?.()
      }, this.timeoutMinutes * 60 * 1000)
    }
  }

  resumeAfterTimeout() {
    clearWsTimedOut(this.apiBase)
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

    // Same-origin uses the cfsm_auth cookie; cross-origin only attaches JWT for
    // primary or confirmed-private secondary sites (never cross-origin public secondaries).
    if (isCrossOrigin(this.apiBase) && isTrustedApiBase(this.apiBase) && shouldSendJwt(this.apiBase, this.siteConfig)) {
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
      // Do not clear retryCount on open or single messages; require continuous
      // >= 5s connection stability so flapping open->subscribed->close(1006)
      // loops cannot bypass the 8-retry exponential backoff cap.
      if (this.stableTimer) clearTimeout(this.stableTimer)
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null
        if (this.ws === socket) this.retryCount = 0
      }, STABLE_CONNECTION_MS)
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
          this._markMessageReceived()
          socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }))
        } else if (msg.type === 'pong' || msg.type === 'subscribed') {
          this._markMessageReceived()
        } else if (msg.type === 'batchUpdate' && Array.isArray(msg.updates)) {
          this._markMessageReceived()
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
    if (this.stableTimer) {
      clearTimeout(this.stableTimer)
      this.stableTimer = null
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
