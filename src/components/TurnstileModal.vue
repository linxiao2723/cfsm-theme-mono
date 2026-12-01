<template>
  <div v-if="authState.turnstileRequired" class="modal-backdrop turnstile-backdrop">
    <div class="modal-box">
      <div style="font-size: 15px; font-weight: 600;">
        {{ lang === 'zh' ? '请完成人机验证' : 'Human Verification Required' }}
      </div>
      <div style="font-size: 12.5px; color: var(--muted-foreground);">
        {{ lang === 'zh' ? '验证通过后将自动缓存凭证，刷新页面无需重复验证。' : 'Your verification token will be cached to avoid repeated prompts.' }}
      </div>
      <div ref="widgetContainer" class="turnstile-slot"></div>
      <div v-if="loadError" class="turnstile-error">
        <span>{{ loadError }}</span>
        <div class="turnstile-actions">
          <button class="btn" @click="handleDismiss">{{ lang === 'zh' ? '关闭' : 'Close' }}</button>
          <button class="btn btn-primary" :disabled="loadingScript" @click="handleRetry">
            {{ lang === 'zh' ? '重试' : 'Retry' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { authState, rejectTurnstileChallenge, resolveTurnstileToken } from '../utils/http.js'

const props = defineProps({
  lang: { type: String, default: 'zh' },
  isDark: { type: Boolean, default: false }
})

const widgetContainer = ref(null)
const loadError = ref('')
const loadingScript = ref(false)

let widgetId = null
let renderSeq = 0
let scriptPromise = null

function cleanupWidget() {
  if (widgetId !== null) {
    try {
      window.turnstile?.remove(widgetId)
    } catch {}
    widgetId = null
  }
  if (widgetContainer.value) {
    widgetContainer.value.innerHTML = ''
  }
}

function loadTurnstileScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (scriptPromise) return scriptPromise

  scriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-cfsm-turnstile]')
    if (existing) {
      existing.remove()
    }
    const script = document.createElement('script')
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    script.async = true
    script.defer = true
    script.dataset.cfsmTurnstile = '1'
    script.onload = () => {
      scriptPromise = null
      if (window.turnstile) {
        resolve(window.turnstile)
      } else {
        script.remove()
        reject(new Error('Cloudflare Turnstile did not initialize'))
      }
    }
    script.onerror = () => {
      scriptPromise = null
      script.remove()
      reject(new Error('Failed to load Cloudflare Turnstile'))
    }
    document.head.appendChild(script)
  })
  return scriptPromise
}

async function renderWidget() {
  const seq = ++renderSeq
  cleanupWidget()
  loadError.value = ''
  loadingScript.value = true
  await nextTick()
  if (seq !== renderSeq || !authState.turnstileRequired) {
    loadingScript.value = false
    return
  }

  try {
    const turnstile = await loadTurnstileScript()
    if (seq !== renderSeq || !authState.turnstileRequired || !widgetContainer.value) return
    if (!turnstile) {
      throw new Error(props.lang === 'zh' ? '人机验证组件不可用' : 'Turnstile widget unavailable')
    }
    widgetId = turnstile.render(widgetContainer.value, {
      sitekey: authState.turnstileSiteKey,
      theme: props.isDark ? 'dark' : 'light',
      callback: (token) => {
        cleanupWidget()
        resolveTurnstileToken(token)
      },
      'expired-callback': () => {
        if (widgetId !== null && window.turnstile?.reset) {
          try {
            window.turnstile.reset(widgetId)
          } catch {}
        }
      },
      'error-callback': () => {
        loadError.value = props.lang === 'zh'
          ? '人机验证加载失败，请点击重试。'
          : 'Turnstile verification failed. Please retry.'
      }
    })
  } catch (err) {
    if (seq !== renderSeq || !authState.turnstileRequired) return
    loadError.value = err?.message || (props.lang === 'zh' ? '人机验证加载失败，请点击重试。' : 'Failed to load Turnstile script.')
  } finally {
    if (seq === renderSeq) {
      loadingScript.value = false
    }
  }
}

function handleRetry() {
  renderWidget()
}

function handleDismiss() {
  renderSeq += 1
  cleanupWidget()
  const msg = loadError.value || (props.lang === 'zh' ? '已取消人机验证' : 'Turnstile verification cancelled')
  loadError.value = ''
  rejectTurnstileChallenge(new Error(msg))
}

watch(
  () => authState.turnstileRequired,
  (needed) => {
    if (needed) {
      renderWidget()
    } else {
      renderSeq += 1
      cleanupWidget()
      loadError.value = ''
      loadingScript.value = false
    }
  },
  { immediate: true }
)

watch(
  () => props.isDark,
  () => {
    if (authState.turnstileRequired && !loadingScript.value) {
      renderWidget()
    }
  }
)

onBeforeUnmount(() => {
  renderSeq += 1
  cleanupWidget()
  if (authState.turnstileRequired) {
    rejectTurnstileChallenge(new Error('Turnstile modal unmounted'))
  }
})
</script>

<style scoped>
.turnstile-slot {
  min-height: 68px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.turnstile-error {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 12px;
  color: var(--down);
}
.turnstile-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
