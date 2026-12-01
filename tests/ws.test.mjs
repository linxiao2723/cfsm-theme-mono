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
