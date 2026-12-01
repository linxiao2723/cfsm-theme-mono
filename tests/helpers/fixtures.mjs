import { fileURLToPath } from 'node:url'

export const upstreamPublic = process.env.CFSM_UPSTREAM_PUBLIC
  || fileURLToPath(new URL('../../../CF-Server-Monitor/public/', import.meta.url))

export function browserGlobals(t, { origin = 'http://127.0.0.1', metas = {}, seed = {} } = {}) {
  const writes = []
  const storage = new Map(Object.entries(seed))
  const location = {
    origin,
    pathname: '/',
    get href() { return writes.at(-1) || `${origin}/` },
    set href(value) { writes.push(value) },
    reload() { writes.push('reload') }
  }
  const globals = {
    document: {
      querySelector(selector) {
        const name = /^meta\[name="([^"]+)"\]$/.exec(selector)?.[1]
        return Object.hasOwn(metas, name) ? { getAttribute: () => metas[name] } : null
      }
    },
    window: { location },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key)
    }
  }
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    })
  }
  return { location, writes, storage }
}
