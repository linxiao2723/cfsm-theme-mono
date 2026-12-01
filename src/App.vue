<template>
  <div class="app-shell">
    <header class="sticky-header">
      <div class="container header-inner">
        <button class="brand-btn" @click="$router.push('/')">
          <span class="status-dot online"></span>
          <span>{{ sysConfig.site_title || 'Server Monitor' }}</span>
        </button>

        <div class="header-actions">
          <button
            class="btn"
            @click="settingsOpen = true"
            :title="lang === 'zh' ? '主题设置' : 'Theme Settings'"
          >
            {{ lang === 'zh' ? '主题设置' : 'Settings' }}
          </button>

          <button class="btn" @click="toggleLanguage" :title="lang === 'zh' ? '切换语言' : 'Switch Language'">
            {{ lang === 'zh' ? 'EN' : '中文' }}
          </button>

          <button class="btn btn-icon" @click="toggleDarkMode" :title="isDark ? 'Light Mode' : 'Dark Mode'" aria-label="Toggle theme">
            <span v-if="isDark">☀</span>
            <span v-else>☾</span>
          </button>

          <!-- Rule: Admin entry MUST link directly to /admin#/admin -->
          <a href="/admin#/admin" class="btn">
            {{ sysConfig.authorization ? (lang === 'zh' ? '进入后台' : 'Admin') : (lang === 'zh' ? '登录' : 'Sign In') }}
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
      <div>
        <a
          href="https://github.com/huilang-me/CF-Server-Monitor/"
          target="_blank"
          rel="noopener noreferrer"
          :title="sysConfig.version ? `CF-Server-Monitor ${sysConfig.version}` : 'CF-Server-Monitor'"
        >
          Powered by CF-Server-Monitor
        </a>
      </div>
      <div class="tnum">Theme: CFSM Mono</div>
    </footer>

    <TurnstileModal :lang="lang" :is-dark="isDark" />
    <ThemeSettingsModal :open="settingsOpen" :lang="lang" @close="settingsOpen = false" />
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import TurnstileModal from './components/TurnstileModal.vue'
import ThemeSettingsModal from './components/ThemeSettingsModal.vue'
import { loadConfigOnce } from './utils/api.js'
import {
  initThemeFromConfig,
  isDark,
  lang,
  syncCustomBackgroundClass,
  sysConfig,
  toggleDarkMode,
  toggleLanguage
} from './composables/useTheme.js'

const settingsOpen = ref(false)
const configError = ref('')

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
  syncCustomBackgroundClass()
  loadSiteConfig()
})
</script>

<style scoped>
.app-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: transparent;
}
.app-body {
  flex: 1;
}
</style>
