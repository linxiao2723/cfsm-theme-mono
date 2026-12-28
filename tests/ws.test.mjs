import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CFSMWebSocketClient } from '../src/utils/ws.js'
import { browserGlobals } from './helpers/fixtures.mjs'
import { jwt, mockSite, until } from './helpers/mock-site.mjs'

test('configured non-loopback cleartext cross-origin WS reports failed without opening a socket', (t) => {
  const origin = 'http://example.com'
  const otherPort = 'http://example.com:8080'
  browserGlobals(t, { origin, metas: { apiBase: `${origin},${otherPort}` }, seed: { jwt_token: jwt } })
  const attempts = []
  function ObservedSocket(url) {
    attempts.push(url)
    return { close() {} }
  }
  t.mock.method(globalThis, 'WebSocket', ObservedSocket)
  const statuses = []
  const client = new CFSMWebSocketClient({
    apiBase: otherPort, scope: 'edge-1', onStatusChange: (status) => statuses.push(status)
  })
  client.connect()
  assert.deepEqual(statuses, ['failed'])
  assert.deepEqual(attempts, [], 'do not even construct a cross-origin cleartext socket')

  const sameOrigin = new CFSMWebSocketClient({ apiBase: origin, scope: 'edge-1' })
  t.after(() => sameOrigin.disconnect())
  sameOrigin.connect()
  assert.deepEqual(attempts, ['ws://example.com/api/ws?subscribe=edge-1'], 'same-origin cleartext still works without a query token')
})

test('WS sends at most 500 valid string IDs in subscribe and pongs without closing', async (t) => {
  const site = await mockSite(t)
  browserGlobals(t, { origin: site.origin })
  const accepted = ['A._:-9', 'x'.repeat(64), ...Array.from({ length: 498 }, (_, index) => `id-${index}`)]
  const ids = [undefined, ' ', '', 'bad/id', 'bad id', 'x'.repeat(65), 55, 'a?b', ...accepted, '501st-id']
  const client = new CFSMWebSocketClient({ apiBase: site.origin, scope: 'all', ids })
  t.after(() => client.disconnect())
  client.connect()
  const session = await until(() => site.sessions[0]?.messages.length && site.sessions[0], 'subscribe frame on native WS')
  assert.deepEqual(session.entry.query, { subscribe: 'all' })
  assert.deepEqual(session.messages, [{ type: 'subscribe', scope: 'all', ids: accepted }])
  assert.equal(client.truncatedIdsCount, 1, 'records count of truncated IDs beyond 500')
  session.send({ type: 'ping', ts: 1 })
  const pong = await until(() => session.messages.find(({ type }) => type === 'pong'), 'pong')
  assert.ok(pong.ts > 1_000_000_000_000)
  assert.equal(session.closed, false)
})

test('a real server close with code 1008 stops retrying', async (t) => {
  const site = await mockSite(t)
  browserGlobals(t, { origin: site.origin })
  const statuses = []
  const client = new CFSMWebSocketClient({
    apiBase: site.origin, scope: 'edge-1', onStatusChange: (status) => statuses.push(status)
  })
  t.after(() => client.disconnect())
  client.connect()
  const session = await until(() => statuses.at(-1) === 'connected' && site.sessions[0], 'connected detail WebSocket')
  assert.deepEqual(session.entry.query, { subscribe: 'edge-1' })
  session.close(1008)
  await until(() => statuses.at(-1) === 'failed' && session.closed, 'policy-close termination')
  await delay(1600)
  assert.equal(site.trace.length, 1)
  assert.deepEqual(session.messages, [], 'detail subscriptions never send an all-scope frame')
  assert.deepEqual(statuses, ['connecting', 'connected', 'failed'])
})

test('failed WS handshakes back off exponentially, cap at 30 seconds and stop after eight retries', (t) => {
  const base = 'http://127.0.0.1:8787'
  browserGlobals(t, { origin: base })
  const attempts = []
  const timers = new Map()
  let time = 0
  let id = 0
  function FailedHandshake(uri) {
    const socket = {}
    attempts.push({ uri, time, socket })
    return socket
  }
  t.mock.method(globalThis, 'WebSocket', FailedHandshake)
  t.mock.method(globalThis, 'setTimeout', (run, ms) => {
    timers.set(++id, { run, at: time + ms })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', (timer) => timers.delete(timer))
  const statuses = []
  const client = new CFSMWebSocketClient({ apiBase: base, scope: 'edge-1',
    onStatusChange: (status) => statuses.push(status) })
  client.connect()
  for (const [index, wait] of [1500, 3000, 6000, 12000, 24000, 30000, 30000, 30000].entries()) {
    assert.equal(attempts.length, index + 1)
    const deadline = time + wait
    attempts.at(-1).socket.onclose({ code: 1006 })
    assert.equal(timers.size, 1)
    const [current, { run, at }] = [...timers][0]
    assert.equal(at, deadline)
    timers.delete(current)
    time = deadline
    run()
  }
  assert.equal(attempts.length, 9)
  assert.deepEqual(attempts.map((attempt) => attempt.uri), Array(9).fill('ws://127.0.0.1:8787/api/ws?subscribe=edge-1'))
  attempts.at(-1).socket.onclose({ code: 1006 })
  assert.equal(timers.size, 0)
  assert.equal(statuses.at(-1), 'failed')
  assert.equal(statuses.filter((status) => status === 'disconnected').length, 9)
})

test('short-lived open->close(1006) flaps under 5s without business/heartbeat frames still stop after 8 retries', (t) => {
  const base = 'http://127.0.0.1:8787'
  browserGlobals(t, { origin: base })
  const attempts = []
  const timers = new Map()
  let time = 0
  let id = 0
  function FlappingSocket(uri) {
    const socket = { send() {}, close() {} }
    attempts.push({ uri, time, socket })
    return socket
  }
  t.mock.method(globalThis, 'WebSocket', FlappingSocket)
  t.mock.method(globalThis, 'setTimeout', (run, ms) => {
    timers.set(++id, { run, at: time + ms, ms })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', (timer) => timers.delete(timer))

  const statuses = []
  const client = new CFSMWebSocketClient({
    apiBase: base, scope: 'edge-1', onStatusChange: (status) => statuses.push(status)
  })
  client.connect()

  // Each socket opens and immediately closes after 100ms without batchUpdate/subscribed/pong.
  // retryCount must NOT reset on onopen, so exponential backoff caps at 8 retries.
  for (const [index, wait] of [1500, 3000, 6000, 12000, 24000, 30000, 30000, 30000].entries()) {
    assert.equal(attempts.length, index + 1)
    const sock = attempts.at(-1).socket
    sock.onopen()
    // Stable timer (5000ms) is armed, not fired yet
    assert.equal(timers.size, 1)
    assert.equal([...timers.values()][0].ms, 5000)
    time += 100
    sock.onclose({ code: 1006 })
    // Stable timer cleared, backoff timer scheduled
    assert.equal(timers.size, 1)
    const [timerId, entry] = [...timers][0]
    assert.equal(entry.ms, wait, `retry ${index + 1} backoff must be ${wait}ms`)
    timers.delete(timerId)
    time = entry.at
    entry.run()
  }
  assert.equal(attempts.length, 9)
  attempts.at(-1).socket.onopen()
  time += 100
  attempts.at(-1).socket.onclose({ code: 1006 })
  assert.equal(timers.size, 0, 'no further retries after 8 flapping reconnects')
  assert.equal(statuses.at(-1), 'failed')
})

test('WS does NOT reset retryCount on short-lived subscribed/pong/batchUpdate; only >= 5s stability resets backoff', (t) => {
  const base = 'http://127.0.0.1:8787'
  browserGlobals(t, { origin: base })
  const sockets = []
  const timers = new Map()
  let id = 0
  t.mock.method(globalThis, 'WebSocket', function MockSocket() {
    const s = { send() {}, close() {} }
    sockets.push(s)
    return s
  })
  t.mock.method(globalThis, 'setTimeout', (run, ms) => {
    timers.set(++id, { run, ms })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', (timer) => timers.delete(timer))

  const statuses = []
  const client = new CFSMWebSocketClient({
    apiBase: base, scope: 'all', ids: ['edge-1'], onStatusChange: (st) => statuses.push(st)
  })
  client.connect()

  // Short-lived connections that receive subscribed/pong/batchUpdate and flap before 5s
  // MUST keep backing off exponentially and stop after 8 retries.
  const frames = [
    { type: 'subscribed', count: 1 },
    { type: 'pong', ts: 1 },
    { type: 'batchUpdate', ts: 2, updates: [{ serverId: 'edge-1', samples: [{ ts: 2, data: { cpu: 10 } }] }] }
  ]
  for (const [index, wait] of [1500, 3000, 6000, 12000, 24000, 30000, 30000, 30000].entries()) {
    const sock = sockets.at(-1)
    sock.onopen()
    sock.onmessage({ data: JSON.stringify(frames[index % frames.length]) })
    sock.onclose({ code: 1006 })
    const [[tid, entry]] = [...timers]
    assert.equal(entry.ms, wait, `retry ${index + 1} must back off to ${wait}ms despite early frame`)
    timers.delete(tid)
    entry.run()
  }
  sockets.at(-1).onopen()
  sockets.at(-1).onmessage({ data: JSON.stringify(frames[0]) })
  sockets.at(-1).onclose({ code: 1006 })
  assert.equal(timers.size, 0, 'stops after 8 retries when flapping < 5s even after subscribed/pong/batchUpdate')
  assert.equal(statuses.at(-1), 'failed')

  // Fresh client: staying continuously open >= 5000ms DOES reset retryCount back to 0.
  const client2 = new CFSMWebSocketClient({ apiBase: base, scope: 'all', ids: ['edge-1'] })
  client2.connect()
  sockets.at(-1).onopen()
  sockets.at(-1).onclose({ code: 1006 }) // retry 1 -> 1500ms
  let [[tid, entry]] = [...timers]
  assert.equal(entry.ms, 1500)
  timers.delete(tid)
  entry.run()

  sockets.at(-1).onopen()
  ;[[tid, entry]] = [...timers]
  assert.equal(entry.ms, 5000, '5s stability timer armed')
  timers.delete(tid)
  entry.run() // >= 5s uptime elapsed -> resets retryCount to 0

  sockets.at(-1).onclose({ code: 1006 })
  ;[[tid, entry]] = [...timers]
  assert.equal(entry.ms, 1500, 'retryCount reset to 0 after 5s continuous open')
  client2.disconnect()
})

test('cross-origin public secondary WS omits primary JWT while private secondary WS attaches it', (t) => {
  const primary = 'https://primary.example'
  const pubSecondary = 'https://public-sec.example'
  const privSecondary = 'https://private-sec.example'
  browserGlobals(t, {
    origin: primary,
    metas: { apiBase: `${primary},${pubSecondary},${privSecondary}` },
    seed: { jwt_token: jwt }
  })
  const urls = []
  t.mock.method(globalThis, 'WebSocket', function MockSocket(url) {
    urls.push(url)
    return { close() {} }
  })

  const pubClient = new CFSMWebSocketClient({ apiBase: pubSecondary, scope: 'all', siteConfig: { is_public: true } })
  const privClient = new CFSMWebSocketClient({ apiBase: privSecondary, scope: 'all', siteConfig: { is_public: false } })
  t.after(() => { pubClient.disconnect(); privClient.disconnect() })
  pubClient.connect()
  privClient.connect()

  assert.deepEqual(urls, [
    'wss://public-sec.example/api/ws?subscribe=all',
    `wss://private-sec.example/api/ws?subscribe=all&token=${jwt}`
  ])
})
