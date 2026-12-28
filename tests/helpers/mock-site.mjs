import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { upstreamPublic } from './fixtures.mjs'

export const jwt = 'qa-admin.fixture.jwt'
export const verifiedKey = 'cfsm_turnstile_verified'

export async function until(probe, label, timeout = 7000) {
  const deadline = Date.now() + timeout
  do {
    const value = await probe()
    if (value) return value
    await delay(15)
  } while (Date.now() < deadline)
  assert.fail(`Timed out waiting for ${label}`)
}

function frame(socket, opcode, value) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value)
  assert.ok(body.length <= 65535)
  const header = body.length < 126
    ? Buffer.from([0x80 | opcode, body.length])
    : Buffer.from([0x80 | opcode, 126, body.length >>> 8, body.length & 0xff])
  if (!socket.destroyed) socket.write(Buffer.concat([header, body]))
}

// This fixture only needs whole, masked browser text/control frames.
function acceptSocket(socket, key, head, onMessage) {
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  let buffer = Buffer.alloc(0)
  function receive(chunk) {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f
      const shortLength = buffer[1] & 0x7f
      const offset = shortLength < 126 ? 2 : 4
      if (!(buffer[0] & 0x80) || !(buffer[1] & 0x80) || shortLength === 127) return socket.destroy()
      if (buffer.length < offset + 4) return
      const length = shortLength < 126 ? shortLength : buffer.readUInt16BE(2)
      if (buffer.length < offset + 4 + length) return
      const mask = buffer.subarray(offset, offset + 4)
      const body = buffer.subarray(offset + 4, offset + 4 + length)
      for (let i = 0; i < length; i++) body[i] ^= mask[i % 4]
      buffer = buffer.subarray(offset + 4 + length)
      if (opcode === 8) {
        frame(socket, 8, body)
        socket.end()
      } else if (opcode === 9) {
        frame(socket, 10, body)
      } else if (opcode === 1) {
        onMessage(JSON.parse(body.toString()))
      }
    }
  }
  socket.on('data', receive)
  if (head.length) receive(head)
}

export function makeNode(overrides = {}) {
  const now = Date.now()
  return {
    id: 'edge-1', name: 'QA Edge', sort_order: 20, is_hidden: '0', os: 'Debian 12', region: 'TW',
    arch: 'x86_64', cpu: 12, cpu_cores: 2, report_timestamp: now - 5000,
    ram_total: 1024, ram_used: 128, swap_total: 512, swap_used: 32,
    disk_total: 200, disk_used: 30, disk: { read_bps: 2048, write_bps: 4096 },
    net_in_speed: 1024, net_out_speed: 2048, net_rx: 4096, net_tx: 8192,
    traffic_limit: '1TB', net_rx_monthly: 1024, net_tx_monthly: 2048,
    gpu_info: [{ id: 0, name: 'QA GPU', info: 25 }],
    ping_ct: null, loss_ct: null, ping_cu: 0, loss_cu: 0, ping_cm: false, loss_cm: 'false',
    ping: [{ ts: now, ct: null, cu: 0, cm: false }],
    loss: [{ ts: now, ct: null, cu: 0, cm: 'false' }],
    ...overrides
  }
}

export async function mockSite(t, options = {}) {
  const { assets, isPublic = true, turnstile = false, node = makeNode(), config = {},
    runtime = {}, history, route, hostname = '127.0.0.1', normalizeThemeOptions = (options) => options,
    hiddenNode = makeNode({ id: 'hidden-2', name: 'QA Hidden', is_hidden: '1' }) } = options
  const trace = []
  const sessions = []
  const sockets = new Set()
  const errors = []
  const usedTokens = new Set()
  let now = 0
  let verified = null
  let themeOptions = config.theme_options ?? {}
  const rows = history ?? [
    { timestamp: Date.now() - 120000, cpu: 9, ram_used: 96, ping_ct: null, loss_ct: null,
      ping_cu: 0, loss_cu: 0, ping_cm: false, loss_cm: 'false', gpu_info: '[{"id":0,"name":"QA GPU","info":25}]' },
    { timestamp: Date.now() - 60000, cpu: 11, ram_used: 110, ping_ct: null, loss_ct: null,
      ping_cu: 0, loss_cu: 0, ping_cm: '', loss_cm: false, gpu_info: 'invalid' }
  ]
  const cors = { 'access-control-allow-headers': 'Authorization, Content-Type, X-Turnstile-Token, X-Turnstile-Verified',
    'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'GET, POST, OPTIONS' }
  function requestEntry(req, url, kind) {
    const { authorization = null, 'x-turnstile-token': token = null,
      'x-turnstile-verified': credential = null, cookie = '' } = req.headers
    return {
      kind, method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      authorization, token, credential, cookie: cookie.split(/;\s*/).includes(`cfsm_auth=${jwt}`),
      status: null
    }
  }
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    if (req.headers.origin) {
      for (const [name, value] of Object.entries(cors)) res.setHeader(name, value)
      res.setHeader('access-control-allow-origin', req.headers.origin)
      res.setHeader('vary', 'Origin')
    }
    if (req.method === 'OPTIONS') return res.writeHead(204).end()
    if (!url.pathname.startsWith('/api/')) {
      if (url.pathname === '/admin') {
        trace.push({ kind: 'navigation', path: '/admin', status: 200 })
        return res.writeHead(200, { 'content-type': 'text/html' }).end('<main id="qa-admin">Mock admin</main>')
      }
      if (!assets) return res.writeHead(404).end()
      const path = url.pathname
      if (/^\/(?:flags|os-icons)\/[\w.-]+\.(?:svg|png|webp|ico)$/.test(path)) {
        const file = await readFile(join(upstreamPublic, path.slice(1))).catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
        if (!file) return res.writeHead(404).end()
        const ext = path.split('.').at(-1)
        const type = { svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', ico: 'image/x-icon' }
        return res.writeHead(200, { 'content-type': type[ext] }).end(file)
      }
      const mime = path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css'
      if (path !== '/' && !/^\/assets\/[\w.-]+\.(?:js|css)$/.test(path)) return res.writeHead(404).end()
      const file = await readFile(join(assets, path === '/' ? 'index.html' : path.slice(1)))
      return res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' }).end(file)
    }

    const entry = requestEntry(req, url, 'http')
    trace.push(entry)
    const json = (status, payload) => {
      entry.status = status
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
    }
    if (req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      entry.body = JSON.parse(Buffer.concat(chunks).toString())
      entry.contentType = req.headers['content-type']
    }
    const authorized = entry.authorization === `Bearer ${jwt}`
    const fresh = verified && entry.credential === verified.token && now < verified.expiresAt
    if (route && await route({ entry, url, json, res, authorized, fresh })) return

    if (entry.token && entry.credential) return json(400, { error: 'Do not send both Turnstile headers' })
    if (!turnstile && (entry.token || entry.credential)) return json(400, { error: 'Turnstile is disabled' })
    if (url.pathname === '/api/config') {
      const cfg = {
        is_public: isPublic, authorization: authorized, turnstile_enabled: turnstile,
        turnstile_site_key: turnstile ? 'qa-site-key' : '', verified: !turnstile || Boolean(fresh),
        default_language: 'en', site_title: 'QA Monitor', ...config, theme_options: themeOptions
      }
      if (entry.token) {
        if (!/^qa-challenge-[1-9]\d*$/.test(entry.token) || usedTokens.has(entry.token)) {
          return json(403, { error: 'Invalid or reused challenge' })
        }
        usedTokens.add(entry.token)
        verified = { token: `qa-verified-${usedTokens.size}`, expiresAt: now + 3600000 }
        cfg.verified = true
        cfg.turnstile_verified = verified.token
      } else if (entry.credential && !fresh) {
        return json(403, { error: 'Expired verification' })
      }
      entry.verified = cfg.verified
      return json(200, { data: cfg })
    }
    if ((!isPublic || entry.path === '/api/theme_options') && !authorized) {
      return json(401, { error: 'Sign-in required' })
    }
    if (turnstile && (!fresh || entry.token)) return json(403, { error: 'Verification required' })
    if (entry.path === '/api/servers') {
      const servers = authorized && hiddenNode ? [node, hiddenNode] : [node]
      const online = servers.filter((s) => {
        const raw = Number(s.last_updated || s.report_timestamp || 0)
        const ts = raw > 0 && raw < 1e12 ? raw * 1000 : raw
        return ts ? (Date.now() - ts) < 300000 : s.is_online !== false
      }).length
      return json(200, { data: { servers, stats: { total: servers.length, online, offline: servers.length - online },
        regionStats: { cn: servers.length }, latestReportUpdates: [], sysConfig: runtime } })
    }
    if (entry.path === '/api/server' && entry.query.id === node.id) {
      const { ping, loss, ...detail } = node
      return json(200, { data: { server: detail, latestReportUpdates: [], sysConfig: runtime } })
    }
    if (entry.path === '/api/history/all' && entry.query.id === node.id) {
      if (!authorized && Number(entry.query.hours) > 24) return json(401, { error: 'Long history requires login' })
      return json(200, { data: { history: rows } })
    }
    if (entry.path === '/api/theme_options' && entry.method === 'POST') {
      themeOptions = normalizeThemeOptions(entry.body.theme_options)
      return json(200, { data: { theme_options: themeOptions } })
    }
    return json(404, { error: 'Unknown fixture route' })
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      errors.push(error)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('error', (error) => {
      if (error.code !== 'ECONNRESET') errors.push(error)
    })
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost')
    const entry = requestEntry(req, url, 'ws')
    trace.push(entry)
    const sameOrigin = req.headers.origin === `http://${req.headers.host}`
    const authorized = sameOrigin ? entry.cookie && !entry.query.token : entry.query.token === jwt
    if (entry.path !== '/api/ws' || (!isPublic && !authorized) || entry.authorization || entry.token || entry.credential) {
      entry.status = 401
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
    entry.status = 101
    const session = {
      entry, messages: [], sent: [], closed: false,
      send(value) {
        this.sent.push(value)
        frame(socket, 1, JSON.stringify(value))
      },
      close: (code) => {
        const payload = Buffer.alloc(2)
        payload.writeUInt16BE(code)
        frame(socket, 8, payload)
      }
    }
    sessions.push(session)
    socket.on('close', () => { session.closed = true })
    acceptSocket(socket, req.headers['sec-websocket-key'], head, (message) => session.messages.push(message))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
    assert.deepEqual(errors, [], 'mock server errors')
  })
  return {
    origin: `http://${hostname}:${server.address().port}`, trace, sessions,
    expire: () => { now += 3600000 }
  }
}

export function traceRequests(t, label, ...sites) {
  t.diagnostic(`${label}: ${JSON.stringify(sites.map(({ origin, trace, sessions }) => ({
    origin, requests: trace,
    frames: sessions.map(({ messages, sent }) => ({ serverToClient: sent, clientToServer: messages }))
  })))}`)
}
