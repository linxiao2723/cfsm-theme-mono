import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'

const META_ENV_KEYS = ['API_BASE', 'TITLE', 'BACKGROUND_IMAGE', 'CSP_API', 'CSP_STATIC']
const META_PLACEHOLDER = new RegExp(`__CFSM_(${META_ENV_KEYS.join('|')})__`, 'g')

function escapeHtmlAttribute(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function injectEnvMeta(env) {
  return {
    name: 'inject-cfsm-env-meta',
    transformIndexHtml(html) {
      return html.replace(META_PLACEHOLDER, (_, key) => escapeHtmlAttribute(env[key] ?? ''))
    }
  }
}

export default defineConfig(({ mode }) => ({
  base: './',
  publicDir: false,
  plugins: [vue(), injectEnvMeta(loadEnv(mode, process.cwd(), META_ENV_KEYS))],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    emptyOutDir: true,
    sourcemap: false,
    // Native modulepreload is widely supported; skip the polyfill payload.
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
        // Keep the framework in its own long-lived chunk so theme updates
        // only invalidate the much smaller app chunk in browser caches.
        manualChunks: {
          vendor: ['vue', 'vue-router']
        }
      }
    }
  }
}))
