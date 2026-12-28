<template>
  <div class="app-shell" @pointermove.passive="handleGlassPointerMove" @pointerleave="clearActiveCardGlint">
    <div v-if="activeGlass !== 'off'" class="liquid-ambient" aria-hidden="true">
      <template v-if="activeGlass === 'standard'">
        <span class="liquid-orb liquid-orb-a"></span>
        <span class="liquid-orb liquid-orb-b"></span>
        <span class="liquid-orb liquid-orb-c"></span>
        <span class="liquid-arc"></span>
      </template>
    </div>
    <header class="sticky-header">
      <div v-lens.light class="container header-inner">
        <div class="brand-group">
          <button class="brand-btn" @click="$router.push('/')">
            <span class="status-dot online"></span>
            <span class="brand-title">{{ sysConfig.site_title || 'Server Monitor' }}</span>
          </button>

          <span
            v-if="wsLiveState.status !== 'idle'"
            class="pill ws-pill tnum"
            role="status"
            :title="wsStatusTitle"
            :aria-label="wsStatusTitle"
          >
            <span class="status-dot" :class="wsDotClass" aria-hidden="true"></span>
            <span class="ws-pill-text" aria-hidden="true">{{ wsStatusLabel }}</span>
            <span class="sr-only">{{ wsStatusTitle }}</span>
          </span>
        </div>

        <div class="header-actions">
          <button
            class="btn header-btn"
            @click="settingsOpen = true"
            @pointerenter="preloadSettings"
            @focus="preloadSettings"
            :title="lang === 'zh' ? '主题设置' : 'Theme Settings'"
          >
            <svg class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="4" y1="6" x2="20" y2="6" />
              <line x1="4" y1="12" x2="20" y2="12" />
              <line x1="4" y1="18" x2="20" y2="18" />
              <circle cx="9" cy="6" r="2" fill="var(--card)" />
              <circle cx="15" cy="12" r="2" fill="var(--card)" />
              <circle cx="11" cy="18" r="2" fill="var(--card)" />
            </svg>
            <span class="hide-on-mobile">{{ lang === 'zh' ? '主题设置' : 'Settings' }}</span>
          </button>

          <button class="btn header-btn" @click="toggleLanguage" :title="lang === 'zh' ? '切换语言' : 'Switch Language'">
            {{ lang === 'zh' ? 'EN' : '中文' }}
          </button>

          <button class="btn btn-icon" @click="toggleDarkMode" :title="isDark ? 'Light Mode' : 'Dark Mode'" aria-label="Toggle theme">
            <svg v-if="isDark" class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="4" />
              <line x1="12" y1="2" x2="12" y2="4.5" />
              <line x1="12" y1="19.5" x2="12" y2="22" />
              <line x1="4.93" y1="4.93" x2="6.7" y2="6.7" />
              <line x1="17.3" y1="17.3" x2="19.07" y2="19.07" />
              <line x1="2" y1="12" x2="4.5" y2="12" />
              <line x1="19.5" y1="12" x2="22" y2="12" />
              <line x1="4.93" y1="19.07" x2="6.7" y2="17.3" />
              <line x1="17.3" y1="6.7" x2="19.07" y2="4.93" />
            </svg>
            <svg v-else class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          </button>

          <!-- Rule: Admin entry MUST link directly to /admin#/admin -->
          <a href="/admin#/admin" class="btn header-btn"
            :title="sysConfig.authorization ? (lang === 'zh' ? '进入后台' : 'Admin') : (lang === 'zh' ? '登录' : 'Sign In')">
            <svg class="btn-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path v-if="sysConfig.authorization" d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
              <template v-else>
                <rect x="5" y="11" width="14" height="10" rx="2" />
                <path d="M8 11V7a4 4 0 0 1 8 0v4" />
              </template>
            </svg>
            <span>{{ sysConfig.authorization ? (lang === 'zh' ? '进入后台' : 'Admin') : (lang === 'zh' ? '登录' : 'Sign In') }}</span>
          </a>
        </div>
      </div>
    </header>

    <div class="app-body">
      <div v-if="configError" class="container">
        <div class="banner error">
          <span>{{ configError }}</span>
          <button class="btn" @click="loadSiteConfig">{{ lang === 'zh' ? '重试' : 'Retry' }}</button>
        </div>
      </div>
      <router-view />
    </div>

    <footer class="container site-footer">
      <div class="footer-brand">
        <a
          href="https://github.com/huilang-me/CF-Server-Monitor/"
          target="_blank"
          rel="noopener noreferrer"
          :title="sysConfig.version ? `CF Server Monitor ${sysConfig.version}` : 'CF Server Monitor'"
        >
          Powered by CF Server Monitor
        </a>
        <a
          v-if="hasWorkersUpdate"
          href="https://github.com/huilang-me/CF-Server-Monitor/releases"
          target="_blank"
          rel="noopener noreferrer"
          class="pill update-pill tnum"
          :title="lang === 'zh' ? `发现新版本 ${sysConfig.last_workers_version}` : `New Workers version ${sysConfig.last_workers_version} available`"
        >
          <span>{{ lang === 'zh' ? `可更新 ${sysConfig.last_workers_version}` : `Update ${sysConfig.last_workers_version}` }}</span>
        </a>
      </div>
      <div class="tnum">Theme: CFSM Mono</div>
    </footer>

    <TurnstileModal :lang="lang" :is-dark="isDark" />
    <ThemeSettingsModal v-if="settingsOpen" :open="settingsOpen" :lang="lang" @close="settingsOpen = false" />
  </div>
</template>

<script setup>
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import TurnstileModal from './components/TurnstileModal.vue'

// Settings are only opened on demand, so keep the modal out of the
// first-paint bundle and load its chunk on first open.
const ThemeSettingsModal = defineAsyncComponent(() => import('./components/ThemeSettingsModal.vue'))
import { loadConfigOnce } from './utils/api.js'
import { isNewerVersion } from './utils/format.js'
import {
  initThemeFromConfig,
  isDark,
  lang,
  syncCustomBackgroundClass,
  sysConfig,
  activeGlass,
  toggleDarkMode,
  toggleLanguage,
  wsLiveState
} from './composables/useTheme.js'

const route = useRoute()
const settingsOpen = ref(false)
const configError = ref('')

function preloadSettings() {
  import('./components/ThemeSettingsModal.vue').catch(() => {})
}
let pointerRafId = 0
let pendingPointer = null
let activeCard = null
let activeCardRect = null
let reducedMotionMq = null

function clearCardGlintStyle(card) {
  if (!card) return
  card.style.removeProperty('--glass-mx')
  card.style.removeProperty('--glass-my')
}

watch(() => route.fullPath, () => clearActiveCardGlint())

function clearActiveCardGlint() {
  pendingPointer = null
  if (pointerRafId) {
    cancelAnimationFrame(pointerRafId)
    pointerRafId = 0
  }
  clearCardGlintStyle(activeCard)
  activeCard = null
  activeCardRect = null
}

function invalidateActiveCardRect() {
  activeCardRect = null
}

function handleGlassPointerMove(e) {
  if (activeGlass.value === 'off' || e.pointerType === 'touch') return
  if (reducedMotionMq?.matches) return
  const card = e.target?.closest?.('.card, .summary-card')
  if (!card) {
    if (activeCard) clearActiveCardGlint()
    return
  }
  if (card !== activeCard) {
    clearCardGlintStyle(activeCard)
    activeCard = card
    activeCardRect = null
  }
  pendingPointer = { card, x: e.clientX, y: e.clientY }
  if (pointerRafId) return
  pointerRafId = requestAnimationFrame(() => {
    pointerRafId = 0
    const next = pendingPointer
    pendingPointer = null
    if (!next || !next.card.isConnected || next.card !== activeCard) return
    if (!activeCardRect) {
      activeCardRect = next.card.getBoundingClientRect()
    }
    const rect = activeCardRect
    if (rect.width <= 0 || rect.height <= 0) return
    const mx = Math.max(0, Math.min(100, ((next.x - rect.left) / rect.width) * 100))
    const my = Math.max(0, Math.min(100, ((next.y - rect.top) / rect.height) * 100))
    next.card.style.setProperty('--glass-mx', `${mx.toFixed(1)}%`)
    next.card.style.setProperty('--glass-my', `${my.toFixed(1)}%`)
  })
}

const hasWorkersUpdate = computed(() => {
  return sysConfig.authorization === true && isNewerVersion(sysConfig.last_workers_version, sysConfig.version)
})

const wsDotClass = computed(() => {
  switch (wsLiveState.status) {
    case 'connected':
      return 'online pulse'
    case 'partial':
      return 'partial'
    case 'connecting':
    case 'disconnected':
      return 'connecting'
    case 'failed':
      return 'failed'
    default:
      return 'offline'
  }
})

const wsStatusLabel = computed(() => {
  const zh = lang.value === 'zh'
  switch (wsLiveState.status) {
    case 'connected':
      return zh ? '实时' : 'Live'
    case 'partial':
      return zh ? '部分实时' : 'Partial'
    case 'connecting':
    case 'disconnected':
      return zh ? '连接中' : 'Syncing'
    case 'timeout':
    case 'paused':
      return zh ? '已暂停' : 'Paused'
    case 'failed':
      return zh ? '已断开' : 'Offline'
    default:
      return ''
  }
})

const wsStatusTitle = computed(() => {
  const zh = lang.value === 'zh'
  const base = wsLiveState.status === 'partial'
    ? (zh ? '部分实时（存在站点已超时或断开）' : 'Partial live (some sites timed out or offline)')
    : wsStatusLabel.value
  if (!wsLiveState.updatedAt) return base
  const d = new Date(wsLiveState.updatedAt)
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const timeStr = `${hh}:${mi}:${ss}`
  return zh ? `${base} · 最近更新 ${timeStr}` : `${base} · Updated ${timeStr}`
})

async function loadSiteConfig() {
  configError.value = ''
  try {
    const cfg = await loadConfigOnce()
    initThemeFromConfig(cfg)
  } catch (err) {
    if (err?.redirecting) return
    console.error('[CFSM Mono] Failed to load /api/config:', err)
    configError.value = err?.message || (lang.value === 'zh' ? '加载站点配置失败' : 'Failed to load site config')
  }
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    if (window.matchMedia) {
      reducedMotionMq = window.matchMedia('(prefers-reduced-motion: reduce)')
    }
    window.addEventListener('scroll', invalidateActiveCardRect, { passive: true })
    window.addEventListener('resize', invalidateActiveCardRect, { passive: true })
  }
  syncCustomBackgroundClass()
  loadSiteConfig()
})

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('scroll', invalidateActiveCardRect)
    window.removeEventListener('resize', invalidateActiveCardRect)
  }
  clearActiveCardGlint()
})
</script>

<style scoped>
.app-shell {
  position: relative;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: transparent;
}
.app-body {
  position: relative;
  z-index: 1;
  flex: 1;
}
.site-footer {
  position: relative;
  z-index: 1;
}
.brand-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.brand-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ws-pill {
  height: 22px;
  padding: 0 8px;
  font-size: 11px;
  background: var(--card);
  color: var(--muted-foreground);
  box-shadow: var(--shadow-sm);
}
.status-dot.partial {
  background: var(--online);
  box-shadow: 0 0 0 2px color-mix(in oklch, var(--down) 45%, transparent);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.btn-svg {
  width: 15px;
  height: 15px;
  flex-shrink: 0;
}
.footer-brand {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.update-pill {
  height: 20px;
  padding: 0 7px;
  font-size: 10.5px;
  color: var(--foreground);
  border-color: var(--border-strong);
  background: var(--card);
}
.update-pill:hover {
  background: var(--secondary);
  text-decoration: none;
}
@media (max-width: 640px) {
  .ws-pill {
    padding: 0 6px;
  }
  .ws-pill-text,
  .hide-on-mobile {
    display: none;
  }
  .header-btn {
    padding: 0 9px;
  }
}
</style>
