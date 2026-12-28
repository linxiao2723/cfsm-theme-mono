import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  getApiBases, getMetaBackground, getMetaTitle, getPrimaryApiBase, isCrossOrigin, isSecureCredentialUrl,
  isTrustedApiBase, normalizeApiBase, resolveTrustedApiBase
} from '../src/utils/config.js'
import {
  formatBillingPrice, formatCompactNumber, formatRelativeAgo, formatExpiry, formatPrice, formatTrafficCalcType, getCountryCode,
  getOsIconFile, getTrafficUsageBytes, hasEverReported, isNewerVersion, isServerOnline, normalizeTimestamp,
  parseProbeMetric, parseServerTags, parseTrafficLimitBytes, renewExpireDateIfNeeded
} from '../src/utils/format.js'
import { createIncrementalMetricsMerger, extractSampleMetrics, isValidDiskIo, mergeServerMetrics, replayReportSamples } from '../src/utils/metrics.js'
import { browserGlobals, upstreamPublic } from './helpers/fixtures.mjs'

test('server tags are trimmed, unique and in first-seen order for strings and arrays', () => {
  assert.deepEqual(parseServerTags(' edge, ,gpu, edge, east coast '), ['edge', 'gpu', 'east coast'])
  assert.deepEqual(parseServerTags([' gpu ', null, false, 12, 'edge', 'gpu', '  ']), ['gpu', 'edge'])
  for (const value of [null, undefined, {}, 16, ' , ']) assert.deepEqual(parseServerTags(value), [])
})

test('traffic calculation labels cover direction aliases, case, and total fallback in both languages', () => {
  for (const [raw, en, zh] of [
    [' DL ', 'Inbound', '\u4ec5\u4e0b\u8f7d'], ['in', 'Inbound', '\u4ec5\u4e0b\u8f7d'],
    ['ul', 'Outbound', '\u4ec5\u4e0a\u4f20'], ['OUT', 'Outbound', '\u4ec5\u4e0a\u4f20'],
    ['max', 'Max Dir', '\u5355\u5411\u53d6\u5927'], ['min', 'Min Dir', '\u5355\u5411\u53d6\u5c0f'],
    ['total', 'Total', '\u53cc\u5411\u603b\u8ba1'], ['invalid', 'Total', '\u53cc\u5411\u603b\u8ba1'],
    [undefined, 'Total', '\u53cc\u5411\u603b\u8ba1']
  ]) {
    assert.equal(formatTrafficCalcType(raw, 'en'), en)
    assert.equal(formatTrafficCalcType(raw, 'zh'), zh)
  }
})

test('compact numbers keep zero and signs and switch to decimal K/M/B units', () => {
  for (const [input, expected] of [
    [0, '0'], [12.34, '12.3'], [999, '999'], [1000, '1.0K'], [' 1250 ', '1.3K'],
    [999950, '1.0M'], [999950000, '1.0B'],
    [-2500000, '-2.5M'], [1000000000, '1.0B'], ['', '-'], [null, '-'],
    [false, '-'], [Infinity, '-'], ['invalid', '-']
  ]) assert.equal(formatCompactNumber(input), expected, String(input))
})

test('upgrade versions compare numeric releases, prerelease stages and prefixes without accepting invalid inputs', () => {
  for (const [latest, current, newer] of [
    ['2.7.13', '2.7.12 Beta', true], ['2.7.12', '2.7.12 Beta', true],
    ['v1.3.3', '1.3.2', true], ['2.10.0', '2.9.9', true],
    ['2.7.12 RC.10', '2.7.12 RC.2', true], ['2.7.12 Beta', '2.7.12 Alpha', true],
    ['2.7.12', '2.7.12', false], ['v2.7.12+build.2', '2.7.12+build.1', false],
    ['2.7.12 Beta', '2.7.12', false], ['2.7.11', '2.7.12 Beta', false],
    ['invalid', '2.7.12', false], ['2.7.12', 'invalid', false], ['2.7.12', null, false]
  ]) assert.equal(isNewerVersion(latest, current), newer, `${latest} > ${current}`)
})

test('apiBase takes priority, splits sites, removes trailing slashes and ignores placeholders', (t) => {
  browserGlobals(t, { origin: 'http://localhost:8787', metas: {
    apiBase: ' http://localhost:8787///, __CFSM_API_BASE__, https://us.example.test/monitor//, , ',
    'api-base': 'https://legacy.example.test'
  } })
  assert.deepEqual(getApiBases(), ['http://localhost:8787', 'https://us.example.test/monitor'])
  assert.equal(getPrimaryApiBase(), 'http://localhost:8787')
  assert.equal(isCrossOrigin(getPrimaryApiBase()), false)
  assert.equal(isCrossOrigin('https://us.example.test/monitor'), true)
  assert.equal(isCrossOrigin('http://localhost:8788'), true)
})

test('legacy api-base works when apiBase is a placeholder; otherwise fall back to location.origin', (t) => {
  const metas = { apiBase: ' __CFSM_API_BASE__ ', 'api-base': 'https://legacy.test/ , https://backup.test//' }
  browserGlobals(t, { origin: 'http://localhost:8787/', metas })
  assert.deepEqual(getApiBases(), ['https://legacy.test', 'https://backup.test'])
  metas['api-base'] = '__CFSM_API_BASE__'
  assert.deepEqual(getApiBases(), ['http://localhost:8787'])
  delete metas.apiBase
  delete metas['api-base']
  assert.deepEqual(getApiBases(), ['http://localhost:8787'])
})

test('apiBase only accepts configured origins and resolves to configured paths', (t) => {
  const metas = { apiBase: 'https://PRIMARY.example:443/monitor///, http://localhost:8788/nodes/' }
  browserGlobals(t, { metas })
  assert.deepEqual(getApiBases(), ['https://primary.example/monitor', 'http://localhost:8788/nodes'])
  assert.equal(isTrustedApiBase('http://localhost:8788/'), true)
  assert.equal(resolveTrustedApiBase('http://localhost:8788/other-path'), 'http://localhost:8788/nodes')
  for (const rejected of [
    'https://untrusted.example', 'https://primary.example:444/monitor', 'http://primary.example/monitor',
    'http://localhost:8789', 'https://primary.example.invalid/monitor', 'https://primary.example/monitor?alt=1'
  ]) {
    assert.equal(isTrustedApiBase(rejected), false, rejected)
    assert.equal(resolveTrustedApiBase(rejected), 'https://primary.example/monitor', rejected)
  }
  for (const invalid of [
    '', 'not a URL', '//primary.example/monitor', '/monitor', 'ftp://primary.example', 'wss://primary.example',
    'https://primary.example/?x=1', 'https://primary.example/#route', 'https://user:pass@primary.example/monitor'
  ]) assert.equal(normalizeApiBase(invalid), '', invalid)
})

test('secure credential URLs allow HTTPS/WSS and loopback or same-origin HTTP/WS only', (t) => {
  browserGlobals(t, { origin: 'http://dashboard.example:8787' })
  for (const secure of [
    'https://remote.example/api', 'wss://remote.example/api/ws', new URL('https://remote.example'),
    'http://dashboard.example:8787/api', 'ws://dashboard.example:8787/api/ws',
    'http://localhost:8080', 'ws://127.0.0.1:8080', 'http://[::1]:8080', 'ws://localhost:8080'
  ]) assert.equal(isSecureCredentialUrl(secure), true, String(secure))
  for (const insecure of [
    'http://remote.example', 'ws://remote.example', 'http://dashboard.example:8788',
    'ws://localhost.example', 'file:///tmp/monitor', 'javascript:void(0)', 'http://[broken', '', undefined
  ]) assert.equal(isSecureCredentialUrl(insecure), false, String(insecure))
})

test('site metadata trims real values and does not render unresolved __CFSM_ placeholders', (t) => {
  const metas = { 'site-title': ' QA Status ', 'background-image': ' https://assets.test/background.webp ' }
  browserGlobals(t, { metas })
  assert.equal(getMetaTitle(), 'QA Status')
  assert.equal(getMetaBackground(), 'https://assets.test/background.webp')
  metas['site-title'] = '__CFSM_TITLE__'
  metas['background-image'] = '__CFSM_BACKGROUND_IMAGE__'
  assert.equal(getMetaTitle(), '')
  assert.equal(getMetaBackground(), '')
})

const icons = [
  ['AlmaLinux 9', 'os-alma.svg'], ['Alpine Linux', 'os-alpine.webp'], ['CentOS Stream 9', 'os-centos.svg'],
  ['Darwin 24', 'os-macos.svg'], ['Microsoft Windows 11', 'os-windows.svg'], ['Kali Linux', 'os-kail.svg'],
  ['iStoreOS (OpenWrt)', 'os-istore.png'], ['ImmortalWrt', 'os-openwrt.svg'], ['NixOS', 'os-nix.svg'],
  ['Rocky Linux', 'os-rocky.svg'], ['Fedora', 'os-fedora.svg'], ['openSUSE Leap', 'os-openSUSE.svg'],
  ['Gentoo', 'os-gentoo.svg'], ['RHEL 9', 'os-redhat.svg'], ['Linux Mint', 'os-mint.svg'],
  ['Manjaro Linux', 'os-manjaro-.svg'], ['Armbian', 'os-armbian.png'], ['Synology DSM', 'os-synology.ico'],
  ['Proxmox VE (Debian)', 'os-proxmox.ico'], ['Anolis OS', 'os-alibaba.svg'], ['OpenCloud OS', 'os-opencloud.svg'],
  ['Oracle Linux', 'os-oracle.svg'], ['Debian 12', 'os-debian.svg'], ['Ubuntu 24.04', 'os-ubuntu.svg'],
  ['ArchLinux', 'os-arch.svg'], ['Unrecognized system', 'os-unknown.svg']
]

test('all 26 OS icon mappings reference actual nonempty files, with exact casing', async () => {
  const dir = join(upstreamPublic, 'os-icons')
  const filenames = await readdir(dir, { withFileTypes: true })
  const realNames = new Set(filenames.filter((entry) => entry.isFile()).map(({ name }) => name))
  for (const [os, expected] of icons) {
    const actual = getOsIconFile(os)
    assert.equal(actual, expected, os)
    assert.ok(realNames.has(actual), `${actual} must be a real asset with the same exact spelling`)
    assert.ok((await readFile(join(dir, actual))).length > 0, `${actual} must not be empty`)
  }
  assert.equal(getOsIconFile(), 'os-unknown.svg')
})

test('getCountryCode normalizes valid codes, rejects malformed values, and maps TW to the real cn flag', async () => {
  const cases = [
    [{ region: ' TW ', country_code: 'jp' }, 'cn'], [{ country_code: 'tw' }, 'cn'], [{ country: 'TW' }, 'cn'],
    [{ region: 'USA', country_code: ' Us ' }, 'us'], [{ region: '<>', country_code: '56', country: 'JP' }, 'jp'],
    [{ region: 'HK' }, 'hk'], [{ region: '../cn', country: 'u1' }, ''], [{ country: ' \u5317\u4eac ' }, ''], [null, '']
  ]
  for (const [input, output] of cases) assert.equal(getCountryCode(input), output, JSON.stringify(input))
  for (const code of ['cn', 'us', 'jp', 'hk']) {
    assert.match(await readFile(join(upstreamPublic, 'flags', `${code}.svg`), 'utf8'), /<svg\b/, code)
  }
})

test('traffic limits use binary bytes and default bare numbers to GiB', () => {
  for (const [value, bytes] of [
    ['1000', 1073741824000], ['1TB', 1099511627776], ['500 GB', 536870912000],
    ['2048MB', 2147483648], ['512 b', 512], ['1.5 GiB', 1610612736],
    [0, 0], ['', 0], ['garbage', 0], ['1000GB junk', 0], ['-2GB', 0], ['1e999 TB', 0], [null, 0], [false, 0]
  ]) assert.equal(parseTrafficLimitBytes(value), bytes, String(value))
})

test('traffic accounting independently chooses total, download, upload, max or min', () => {
  for (const [mode, bytes] of [['total', 208], ['dl', 33], ['ul', 175], ['max', 175], ['min', 33], ['', 208]]) {
    assert.equal(getTrafficUsageBytes({ net_rx_monthly: '33', net_tx_monthly: 175, traffic_calc_type: mode }), bytes, mode)
  }
  assert.equal(getTrafficUsageBytes({ net_rx_monthly: 400, net_tx_monthly: 50, traffic_calc_type: 'max' }), 400)
})

test('billing prices mark all free forms, honor currency, and do not duplicate existing currencies', () => {
  for (const amount of ['0', '0.00', '-1']) {
    assert.equal(formatPrice(amount, 'monthly', 'en', '$'), 'Free')
    assert.equal(formatBillingPrice({ price: amount, currency: 'USD', billing_cycle: 'year' }, 'zh'), '\u514d\u8d39')
  }
  assert.equal(formatPrice(undefined, 'month', 'en', '$'), '')
  assert.equal(formatPrice('5.50', 'month', 'en', '\uffe5'), '\u00a55.50/M')
  assert.equal(formatPrice('\uffe55.50', 'month', 'en', '$'), '\u00a55.50/M')
  assert.equal(formatPrice('$5.50', 'monthly', 'en', '$'), '$5.50/M')
  assert.equal(formatPrice('USD 5.50', '', 'en', '$'), 'USD 5.50')
  assert.equal(formatPrice('5.50 EUR', '', 'en', '\u20ac'), '5.50 EUR')
  assert.equal(formatBillingPrice({ price: '80', currency: '\u20ac', billing_cycle: 'annual' }, 'en'), '\u20ac80/Y')
})

test('all eight billing cycles display their English and Chinese labels', () => {
  for (const [cycle, en, zh] of [
    ['monthly', 'M', '\u6708'], ['quarterly', 'Q', '\u5b63'], ['half-yearly', 'HY', '\u534a\u5e74'],
    ['annual', 'Y', '\u5e74'], ['biennial', '2Y', '2\u5e74'], ['3 years', '3Y', '3\u5e74'],
    ['4 years', '4Y', '4\u5e74'], ['5 years', '5Y', '5\u5e74']
  ]) {
    assert.equal(formatPrice('12', cycle, 'en', '$'), `$12/${en}`, cycle)
    assert.equal(formatPrice('12', cycle, 'zh', '$'), `$12/${zh}`, cycle)
  }
})

test('date-only display and auto-renewal change at UTC midnight, not local midnight', (t) => {
  const previous = process.env.TZ
  process.env.TZ = 'America/Los_Angeles'
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous })
  let now = Date.parse('2024-02-28T23:59:59.999Z')
  t.mock.method(Date, 'now', () => now)
  assert.equal(formatExpiry('2024-02-29', 'en', 'month', '1'), '1d left')
  now += 1
  assert.equal(new Date(Date.now()).getDate(), 28, 'fixture really is still February 28 locally')
  assert.equal(formatExpiry('2024-02-28', 'en'), 'Expired')
  assert.equal(formatExpiry('2024-02-29', 'en'), 'Expires today')
  assert.equal(formatExpiry('2024-03-01', 'en'), '1d left')
  assert.equal(formatExpiry('2024-02-30', 'en'), '')
  assert.equal(formatExpiry('2024-02-29', 'en', 'month', '1'), '29d left')
  assert.deepEqual(renewExpireDateIfNeeded('2024-02-29', 'month', true, now),
    { expire_date: '2024-03-29', renewed: true })
})

test('automatic renewal clamps January 31 at leap, non-leap and other month ends', () => {
  for (const [date, cycle, auto, today, expected, renewed] of [
    ['2024-01-31', 'month', '1', '2024-02-01', '2024-02-29', true],
    ['2023-01-31', 'month', true, '2023-02-01', '2023-02-28', true],
    ['2024-03-31', 'monthly', 'true', '2024-04-01', '2024-04-30', true],
    ['2024-01-31', 'quarterly', 1, '2024-02-01', '2024-04-30', true],
    ['2024-02-29', 'annual', 1, '2025-01-01', '2025-02-28', true],
    ['2023-11-15', 'monthly', 1, '2024-02-12', '2024-02-15', true],
    ['2024-01-31', 'month', 0, '2024-02-01', '2024-01-31', false],
    ['2024-01-31', 'month', '1', '2024-01-31', '2024-02-29', true],
    ['2024-01-31', 'month', '1', '2024-01-30', '2024-01-31', false],
    ['2024-01-31', 'month', '1', '2024-02-29', '2024-03-29', true],
    ['2024-02-30', 'month', '1', '2024-03-01', '2024-02-30', false]
  ]) {
    const now = Date.parse(`${today}T12:00:00Z`)
    assert.deepEqual(renewExpireDateIfNeeded(date, cycle, auto, now), { expire_date: expected, renewed }, `${date}/${today}/${cycle}`)
  }
})

test('automatic renewal defaults empty and unknown billing cycles to monthly', (t) => {
  const now = Date.parse('2024-02-29T00:00:00Z')
  t.mock.method(Date, 'now', () => now)
  for (const cycle of [undefined, null, '', ' ', 'unrecognized-cycle']) {
    assert.deepEqual(renewExpireDateIfNeeded('2024-01-31', cycle, '1', now),
      { expire_date: '2024-03-29', renewed: true }, String(cycle))
    assert.equal(formatExpiry('2024-01-31', 'en', cycle, '1'), '29d left', String(cycle))
    assert.deepEqual(renewExpireDateIfNeeded('2024-01-31', cycle, '0', now),
      { expire_date: '2024-01-31', renewed: false }, String(cycle))
  }
})

test('probe metrics distinguish disabled, timeout, and measured zero in both units', () => {
  for (const unit of ['ms', '%']) {
    for (const off of [false, 'false', undefined, '', '  ']) assert.equal(parseProbeMetric(off, unit, 'en'), null)
    assert.deepEqual(parseProbeMetric(null, unit, 'en'), { state: 'timeout', value: null, text: 'Timeout' })
    assert.deepEqual(parseProbeMetric(null, unit, 'zh'), { state: 'timeout', value: null, text: '\u8d85\u65f6' })
  }
  assert.deepEqual(parseProbeMetric(0, 'ms', 'en'), { state: 'ok', value: 0, text: '0 ms' })
  assert.deepEqual(parseProbeMetric(0, '%', 'en'), { state: 'ok', value: 0, text: '0%' })
  assert.deepEqual(parseProbeMetric('2.25', '%', 'en'), { state: 'ok', value: 2.25, text: '2.3%' })
})

test('WS CPU-only samples keep a node online beyond the first report window without erasing sparse metrics', () => {
  const start = 1770000000000
  const original = {
    report_timestamp: start / 1000, disk: { read_bps: 800 }, gpu_info: [{ id: 0, name: 'GPU', info: 33 }],
    ping_ct: null, ping_cu: 0, loss_cu: 0, cpu: 2
  }
  assert.equal(isServerOnline(original, start + 299999), true)
  assert.equal(isServerOnline(original, start + 300000), false)
  assert.equal(hasEverReported(original), true)
  assert.equal(isServerOnline({ is_online: true }, start), true)
  assert.equal(isServerOnline({ is_online: false }, start), false)
  assert.equal(normalizeTimestamp('1770000000'), start)
  let updated = original
  for (let second = 10; second <= 360; second += 10) {
    const time = start + second * 1000
    updated = mergeServerMetrics(updated, {
      cpu: second / 10, disk: undefined, gpu_info: undefined, ping_ct: undefined, ping_cu: undefined, loss_cu: undefined
    }, time / 1000)
    assert.equal(isServerOnline(updated, time + 1000), true, `sample at ${second}s`)
  }
  assert.deepEqual(updated, {
    ...original, cpu: 36, last_updated: start + 360000, report_timestamp: start + 360000, sample_timestamp: start + 360000
  })
  assert.equal(original.cpu, 2, 'input object is not mutated')
  assert.equal(isServerOnline(updated, start + 660000), false, 'eventually goes offline without a new sample')
  const parsed = mergeServerMetrics(updated, { gpu_info: '[{"id":2,"name":"New GPU","info":10}]' })
  assert.deepEqual(parsed.gpu_info, [{ id: 2, name: 'New GPU', info: 10 }])
  assert.deepEqual(mergeServerMetrics(parsed, { gpu_info: 'not JSON' }).gpu_info, parsed.gpu_info)
  assert.deepEqual(extractSampleMetrics({ ts: 1, payload: { cpu: 9 } }), { cpu: 9 })
  assert.equal(extractSampleMetrics({ data: [] }), null)
})

test('out-of-order WS samples record their actual timestamp without rolling back freshness or online status', () => {
  const time = 1770000600000
  const first = mergeServerMetrics({ cpu: 8 }, { last_updated: time - 1000, report_timestamp: time - 2000 }, time)
  const older = mergeServerMetrics(first, {
    cpu: 11, last_updated: (time - 360000) / 1000, report_timestamp: String((time - 420000) / 1000)
  }, (time - 400000) / 1000)
  assert.deepEqual(older, {
    cpu: 11, last_updated: time, report_timestamp: time, sample_timestamp: time - 400000
  })
  assert.equal(isServerOnline(older, time + 30000), true, 'late historical packets must not take a live node offline')
  const next = mergeServerMetrics(older, {
    last_updated: time + 30000, report_timestamp: time + 40000
  }, time + 10000)
  assert.equal(next.last_updated, time + 30000)
  assert.equal(next.report_timestamp, time + 40000)
  assert.equal(next.sample_timestamp, time + 10000)
  assert.equal(first.sample_timestamp, time, 'the original snapshot remains untouched')
})

test('isServerOnline strictly prioritizes last_updated (< 5m) and ignores timestamp', () => {
  const now = 1770000600000
  // Fresh last_updated stays online even with stale timestamp
  assert.equal(isServerOnline({ last_updated: now - 60000, timestamp: now - 900000 }, now), true)
  // Stale last_updated is offline even if timestamp is fresh
  assert.equal(isServerOnline({ last_updated: now - 360000, timestamp: now - 1000 }, now), false)
  // timestamp alone does not mark a server online
  assert.equal(isServerOnline({ timestamp: now - 1000 }, now), false)
})

test('createIncrementalMetricsMerger prevents out-of-order field rollbacks, filters unknown keys, and validates disk', () => {
  const t0 = 1770000000000
  const base = { id: 'n1', cpu: 10, ram_used: 100, last_updated: t0, disk: { read_bps: 500, write_bps: 0 } }
  const merger = createIncrementalMetricsMerger()
  merger.seed('n1', base)

  // Newer CPU + unknown/injected keys + all-zero disk
  const r1 = merger.mergeSamples('n1', base, [
    { ts: t0 + 5000, data: { cpu: 80, evil_key: 'x', note: 'secret', id: 'hijack', disk: { read_bps: 0, write_bps: 0 } } }
  ])
  assert.equal(r1.changed, true)
  assert.equal(r1.server.cpu, 80)
  assert.equal(r1.server.id, 'n1')
  assert.equal('evil_key' in r1.server, false)
  assert.equal('note' in r1.server, false)
  assert.deepEqual(r1.server.disk, { read_bps: 500, write_bps: 0 }, 'all-zero disk must not overwrite valid disk')

  // Out-of-order sample: older CPU (t0 + 2000) must be rejected, but newer-than-t0 ram_used (t0 + 2000) is accepted
  const r2 = merger.mergeSamples('n1', r1.server, [
    { ts: t0 + 2000, data: { cpu: 15, ram_used: 256 } }
  ])
  assert.equal(r2.changed, true)
  assert.equal(r2.server.cpu, 80, 'older CPU must not overwrite newer CPU')
  assert.equal(r2.server.ram_used, 256, 'newer per-field ram_used still applies')

  // REST replay uses per-field timestamp protection against older replay packets
  const replayed = replayReportSamples(r2.server, [
    { serverId: 'n1', reportTs: t0 + 1000, samples: [{ ts: t0 + 1000, data: { cpu: 5, ram_used: 50 } }] },
    { serverId: 'n1', reportTs: t0 + 8000, samples: [{ ts: t0 + 8000, data: { cpu: 65 } }] }
  ], 'n1')
  assert.equal(replayed.cpu, 65)
  assert.equal(replayed.ram_used, 256)
  assert.equal(isValidDiskIo({ read_bps: 0, write_bps: 0, util: 0 }), false)
  assert.equal(isValidDiskIo({ read_bps: 128 }), true)
})

test('mergeServerMetrics refreshes _searchHay and _group when searchable fields update via WS', () => {
  const t0 = 1770000000000
  const initial = {
    id: 'n1', name: 'Old Node', region: 'US', os: 'Ubuntu 22', server_group: 'Prod',
    _group: 'Prod', _searchHay: 'old node us ubuntu 22 prod'
  }
  const updated = mergeServerMetrics(initial, { name: 'Tokyo Edge', region: 'JP', os: 'Debian 12', server_group: 'Asia' }, t0)
  assert.equal(updated._group, 'Asia')
  assert.ok(updated._searchHay.includes('tokyo edge'))
  assert.ok(updated._searchHay.includes('jp'))
  assert.ok(updated._searchHay.includes('debian 12'))
  assert.ok(updated._searchHay.includes('asia'))

  // Pure CPU update keeps _searchHay untouched without breaking it
  const cpuOnly = mergeServerMetrics(updated, { cpu: 55 }, t0 + 5000)
  assert.equal(cpuOnly._searchHay, updated._searchHay)
})

test('mergeServerMetrics tracks independent _probeFieldTs only for probe keys present in incoming sample', () => {
  const t0 = 1770000000000
  const base = { id: 'n1', cpu: 10, ping_ct: false }
  // Pure CPU WS frame must NOT stamp _probeFieldTs.ping_ct
  const afterCpu = mergeServerMetrics(base, { cpu: 45 }, t0 + 5000)
  assert.equal(afterCpu._probeFieldTs, undefined, 'CPU-only sample must not stamp _probeFieldTs')

  // Probe WS frame stamps only the keys actually present in the sample
  const afterPing = mergeServerMetrics(afterCpu, { ping_ct: 24, loss_cu: 1 }, t0 + 8000)
  assert.deepEqual(afterPing._probeFieldTs, { ping_ct: t0 + 8000, loss_cu: t0 + 8000 })

  // Later CPU-only sample keeps existing _probeFieldTs without advancing probe timestamps
  const afterCpu2 = mergeServerMetrics(afterPing, { cpu: 70 }, t0 + 20000)
  assert.deepEqual(afterCpu2._probeFieldTs, { ping_ct: t0 + 8000, loss_cu: t0 + 8000 })

  // Batch merger records each probe field's OWN sample timestamp (not batch maxAcceptedTs)
  const merger = createIncrementalMetricsMerger()
  merger.seed('n1', { id: 'n1', cpu: 10, last_updated: t0 })
  merger.bufferSamples('n1', [
    { ts: t0 + 1000, data: { ping_ct: false } },
    { ts: t0 + 9000, data: { cpu: 88 } }
  ])
  const flushed = merger.flushKey('n1', { id: 'n1', cpu: 10, last_updated: t0 })
  assert.equal(flushed.server.cpu, 88)
  assert.equal(flushed.server.ping_ct, false)
  assert.equal(flushed.server._probeFieldTs.ping_ct, t0 + 1000, 'uses probe field actual sample ts, not batch maxAcceptedTs')
})

test('formatRelativeAgo renders relative offline durations in Chinese and English', () => {
  const now = 1770000600000
  assert.equal(formatRelativeAgo(now - 20_000, now, 'zh'), '刚刚')
  assert.equal(formatRelativeAgo(now - 20_000, now, 'en'), 'just now')
  assert.equal(formatRelativeAgo(now - 18 * 60_000, now, 'zh'), '18 分钟前')
  assert.equal(formatRelativeAgo(now - 18 * 60_000, now, 'en'), '18m ago')
  assert.equal(formatRelativeAgo(now - 2 * 3600_000, now, 'zh'), '2 小时前')
  assert.equal(formatRelativeAgo(now - 2 * 3600_000, now, 'en'), '2h ago')
  assert.equal(formatRelativeAgo(now - 3 * 86400_000, now, 'zh'), '3 天前')
  assert.equal(formatRelativeAgo(now - 3 * 86400_000, now, 'en'), '3d ago')
})
