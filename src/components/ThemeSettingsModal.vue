<template>
  <div v-if="open" class="modal-backdrop" @click.self="$emit('close')">
    <div class="modal-box">
      <div style="display: flex; align-items: center; justify-content: space-between;">
        <strong style="font-size: 15px;">{{ lang === 'zh' ? '主题偏好设置' : 'Theme Preferences' }}</strong>
        <button class="btn btn-icon" @click="$emit('close')" aria-label="Close">✕</button>
      </div>

      <div class="opt-row">
        <span>{{ lang === 'zh' ? '首页视图模式' : 'Dashboard View' }}</span>
        <div class="opt-seg">
          <button class="filter-pill" :class="{ active: draft.viewMode === 'grid' }" @click="draft.viewMode = 'grid'">
            {{ lang === 'zh' ? '卡片' : 'Cards' }}
          </button>
          <button class="filter-pill" :class="{ active: draft.viewMode === 'table' }" @click="draft.viewMode = 'table'">
            {{ lang === 'zh' ? '列表' : 'Table' }}
          </button>
        </div>
      </div>

      <div class="opt-row">
        <span>{{ lang === 'zh' ? '桌面端卡片列数' : 'Desktop Columns' }}</span>
        <div class="opt-seg">
          <button class="filter-pill" :class="{ active: draft.gridColumns === 4 }" @click="draft.gridColumns = 4">4</button>
          <button class="filter-pill" :class="{ active: draft.gridColumns === 3 }" @click="draft.gridColumns = 3">3</button>
        </div>
      </div>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '显示顶部 4 列统计概览' : 'Show Summary Strip' }}</span>
        <input type="checkbox" v-model="draft.showSummary" />
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '卡片内显示三网延迟（需后台开启）' : 'Show Three-Net on Card' }}</span>
        <input type="checkbox" v-model="draft.showThreeNetOnCard" />
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '卡片内显示价格与到期时间' : 'Show Price & Expiry' }}</span>
        <input type="checkbox" v-model="draft.showPriceAndExpiry" />
      </label>

      <div v-if="statusMsg" :style="{ fontSize: '12px', color: statusError ? 'var(--down)' : 'var(--muted-foreground)' }">{{ statusMsg }}</div>

      <div style="display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 4px;">
        <button class="btn" @click="handleReset">{{ lang === 'zh' ? '恢复站点默认' : 'Reset Default' }}</button>
        <button class="btn" @click="copyJson">{{ lang === 'zh' ? '复制 JSON' : 'Copy JSON' }}</button>
        <button class="btn btn-primary" :disabled="saving" @click="handleSave">
          {{ saving ? '...' : (sysConfig.authorization ? (lang === 'zh' ? '保存到服务端' : 'Save to Server') : (lang === 'zh' ? '应用到本地' : 'Apply Locally')) }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { onBeforeUnmount, reactive, ref, watch } from 'vue'
import { resetLocalThemeOptions, sysConfig, themeOptions, updateThemeOptions } from '../composables/useTheme.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  lang: { type: String, default: 'zh' }
})
const emit = defineEmits(['close'])

const draft = reactive({ ...themeOptions })
const saving = ref(false)
const statusMsg = ref('')
const statusError = ref(false)

function handleKeydown(e) {
  if (e.key === 'Escape' && props.open) {
    emit('close')
  }
}

watch(
  () => props.open,
  (v) => {
    if (v) {
      Object.assign(draft, themeOptions)
      statusMsg.value = ''
      statusError.value = false
      window.addEventListener('keydown', handleKeydown)
    } else {
      window.removeEventListener('keydown', handleKeydown)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
})

async function handleSave() {
  saving.value = true
  statusMsg.value = ''
  statusError.value = false
  try {
    await updateThemeOptions(draft, Boolean(sysConfig.authorization))
    statusMsg.value = sysConfig.authorization
      ? (props.lang === 'zh' ? '已同步保存到服务端 theme_options。' : 'Saved to server theme_options.')
      : (props.lang === 'zh' ? '已保存到当前浏览器（登录站长后可同步全站默认）。' : 'Saved locally (sign in as admin to sync site defaults).')
  } catch (err) {
    statusError.value = true
    statusMsg.value = err?.message || (props.lang === 'zh' ? '保存主题设置失败，请稍后重试。' : 'Failed to save theme settings.')
  } finally {
    saving.value = false
  }
}

function handleReset() {
  resetLocalThemeOptions()
  Object.assign(draft, themeOptions)
  statusError.value = false
  statusMsg.value = props.lang === 'zh' ? '已恢复为站点默认配置。' : 'Restored site defaults.'
}

async function copyJson() {
  const txt = JSON.stringify({
    viewMode: draft.viewMode,
    gridColumns: draft.gridColumns,
    showSummary: draft.showSummary,
    showThreeNetOnCard: draft.showThreeNetOnCard,
    showPriceAndExpiry: draft.showPriceAndExpiry
  }, null, 2)
  statusError.value = false
  try {
    await navigator.clipboard.writeText(txt)
    statusMsg.value = props.lang === 'zh' ? '已复制主题配置 JSON。' : 'Theme JSON copied.'
  } catch {
    statusMsg.value = txt
  }
}
</script>

<style scoped>
.opt-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
}
.opt-seg {
  display: flex;
  gap: 6px;
}
</style>
