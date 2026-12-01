import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { until, jwt } from './mock-site.mjs'

async function findChrome() {
  const candidates = [
    process.env.CFSM_CHROME,
    ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter(Boolean).flatMap((base) => [
        join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      ]),
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean)
  for (const path of candidates) {
    try {
      await access(path)
      return path
    } catch {}
  }
  assert.fail('Chrome/Chromium/Edge is required for browser tests. Set CFSM_CHROME to its executable.')
}

export async function startBrowser(t) {
  assert.equal(typeof WebSocket, 'function', 'Use Node.js 22+ with the native WebSocket client')
  const executable = await findChrome()
  const profile = await mkdtemp(join(tmpdir(), 'cfsm-browser-'))
  let child
  let stopped
  let ws
  let send
  const pending = new Map()
  t.after(async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      if (ws?.readyState === WebSocket.OPEN) {
        // Closing the browser can close the CDP connection before the reply is sent.
        void send('Browser.close').catch(() => {})
        await Promise.race([stopped, delay(1000, null, { ref: false })])
      }
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await stopped
    }
    ws?.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  child = spawn(executable, [
    '--headless=new', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank'
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-3000) })
  stopped = once(child, 'exit').catch(() => {})
  let spawnError
  child.on('error', (error) => { spawnError = error })
  const port = await until(async () => {
    if (spawnError) throw spawnError
    if (child.exitCode !== null) assert.fail(`Browser stopped: ${stderr}`)
    const data = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
    return Number(data.split('\n')[0]) || false
  }, 'Chromium DevTools port')
  const target = await until(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`)
    return (await res.json()).find(({ type }) => type === 'page')
  }, 'browser page target')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    const call = pending.get(message.id)
    if (call) {
      pending.delete(message.id)
      clearTimeout(call.timer)
      if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`))
      else call.resolve(message.result)
    }
  })
  ws.addEventListener('close', () => {
    for (const call of pending.values()) {
      clearTimeout(call.timer)
      call.reject(new Error(`CDP closed during ${call.method}`))
    }
    pending.clear()
  })
  await until(() => ws.readyState === WebSocket.OPEN, 'CDP connection')
  let id = 0
  send = (method, params = {}) => new Promise((resolve, reject) => {
    const messageId = ++id
    const timer = setTimeout(() => {
      pending.delete(messageId)
      reject(new Error(`Timed out calling ${method}`))
    }, 7000)
    pending.set(messageId, { method, resolve, reject, timer })
    try {
      ws.send(JSON.stringify({ id: messageId, method, params }))
    } catch (error) {
      clearTimeout(timer)
      pending.delete(messageId)
      reject(error)
    }
  })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Network.enable')
  const exceptions = []
  const network = []
  ws.addEventListener('message', ({ data }) => {
    const { method, params } = JSON.parse(data)
    if (method === 'Runtime.exceptionThrown') exceptions.push(params.exceptionDetails)
    if (method === 'Network.requestWillBeSent') network.push({ kind: 'http', url: params.request.url })
    if (method === 'Network.webSocketCreated') network.push({ kind: 'ws', url: params.url })
  })
  async function run(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }
  const browser = {
    send, run, exceptions, network,
    async navigate(url) {
      const { errorText } = await send('Page.navigate', { url })
      assert.equal(errorText, undefined, `navigation to ${url}`)
    },
    async wait(expression, label) {
      return until(async () => {
        try {
          return await run(expression)
        } catch (err) {
          if (!/context.*(?:destroyed|cannot find)|cannot find.*context|navigat/i.test(err.message)) throw err
          return false
        }
      }, label)
    },
    async click(selector, text) {
      await run(`(() => {
        const target = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .find(el => ${text === undefined ? 'true' : `el.textContent.trim() === ${JSON.stringify(text)}`});
        if (!target) throw new Error('Click target not found');
        target.click();
      })()`)
    },
    async open(site, { bases = [], login = false, hash = '', intervalMaxMs = 0 } = {}) {
      await send('Network.clearBrowserCookies')
      if (login) {
        const cookie = await send('Network.setCookie', { name: 'cfsm_auth', value: jwt, url: site.origin, httpOnly: true })
        assert.equal(cookie.success, true)
      }
      const source = `(() => {
        if (location.origin !== ${JSON.stringify(site.origin)} || location.pathname !== '/') return;
        const bases = ${JSON.stringify(bases)};
        if (${login} && !sessionStorage.getItem('qa-login-seeded')) {
          localStorage.setItem('jwt_token', ${JSON.stringify(jwt)});
          sessionStorage.setItem('qa-login-seeded', '1');
        }
        if (${intervalMaxMs} > 0) {
          const setInterval = window.setInterval.bind(window);
          window.qaIntervalTicks = 0;
          window.setInterval = (callback, ms, ...args) => setInterval(function (...parameters) {
            window.qaIntervalTicks++;
            return callback.apply(this, parameters);
          }, Math.min(ms, ${intervalMaxMs}), ...args);
        }
        if (bases.length) {
          const applyBases = () => {
            const element = document.querySelector('meta[name="apiBase"]');
            if (!element) return false;
            element.content = bases.join(',');
            return true;
          };
          const observer = new MutationObserver(() => {
            if (applyBases()) observer.disconnect();
          });
          observer.observe(document, { childList: true, subtree: true });
        }
        window.qaChallenges = [];
        window.turnstile = {
          render(container, options) {
            window.qaChallenges.push(options.sitekey);
            const renders = Number(sessionStorage.getItem('qa-challenge-renders') || 0);
            sessionStorage.setItem('qa-challenge-renders', renders + 1);
            const button = document.createElement('button');
            button.id = 'qa-turnstile';
            button.textContent = 'Complete test challenge';
            button.onclick = () => {
              const sequence = Number(sessionStorage.getItem('qa-token-sequence') || 0) + 1;
              sessionStorage.setItem('qa-token-sequence', sequence);
              options.callback('qa-challenge-' + sequence);
            };
            container.append(button);
            return button.id;
          },
          remove(id) { document.getElementById(id)?.remove(); }
        };
      })()`
      const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source })
      await browser.navigate(`${site.origin}/${hash}`)
      return async () => {
        await browser.navigate('about:blank')
        await browser.wait('location.href === "about:blank"', 'blank page')
        await send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
      }
    }
  }
  return browser
}
