<template>
  <div v-if="open" class="modal-backdrop" @click.self="$emit('close')">
    <div class="modal-box">
      <div class="modal-head">
        <div>
          <strong class="modal-title">{{ lang === 'zh' ? '主题偏好设置' : 'Theme Preferences' }}</strong>
          <div class="modal-sub">
            {{ lang === 'zh' ? '本地即时生效，站长登录可同步为全站默认' : 'Applies immediately; admins can sync site defaults' }}
          </div>
        </div>
        <button class="btn btn-icon" @click="$emit('close')" aria-label="Close">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <!-- Preserve exact div order for existing selector compatibility: .opt-row:nth-of-type(3) = Desktop Columns -->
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

      <!-- First checkbox MUST remain showSummary -->
      <label class="opt-row">
        <span>{{ lang === 'zh' ? '显示顶部 4 列统计概览' : 'Show Summary Strip' }}</span>
        <span class="switch">
          <input type="checkbox" v-model="draft.showSummary" />
          <span class="switch-slider"></span>
        </span>
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '卡片内显示三网延迟（需后台开启）' : 'Show Three-Net on Card' }}</span>
        <span class="switch">
          <input type="checkbox" v-model="draft.showThreeNetOnCard" />
          <span class="switch-slider"></span>
        </span>
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '卡片内显示价格与到期时间' : 'Show Price & Expiry' }}</span>
        <span class="switch">
          <input type="checkbox" v-model="draft.showPriceAndExpiry" />
          <span class="switch-slider"></span>
        </span>
      </label>

      <!-- Extended Display & Chart options -->
      <div class="opt-section-title">
        {{ lang === 'zh' ? '展示与图表' : 'Display & Charts' }}
      </div>

      <div class="opt-row">
        <span>{{ lang === 'zh' ? '卡片间距密度' : 'Card Density' }}</span>
        <div class="opt-seg">
          <button class="filter-pill" :class="{ active: draft.cardDensity !== 'compact' }" @click="draft.cardDensity = 'comfortable'">
            {{ lang === 'zh' ? '舒适' : 'Comfortable' }}
          </button>
          <button class="filter-pill" :class="{ active: draft.cardDensity === 'compact' }" @click="draft.cardDensity = 'compact'">
            {{ lang === 'zh' ? '紧凑' : 'Compact' }}
          </button>
        </div>
      </div>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '离线节点指标柔焦' : 'Blur Offline Metrics' }}</span>
        <span class="switch">
          <input type="checkbox" v-model="draft.blurOfflineCards" />
          <span class="switch-slider"></span>
        </span>
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '详情图显示 Min / Avg / Max 统计' : 'Show Chart Min / Avg / Max' }}</span>
        <span class="switch">
          <input type="checkbox" v-model="draft.chartShowStats" />
          <span class="switch-slider"></span>
        </span>
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '详情图单色面积填充' : 'Chart Area Fill' }}</span>
        <span class="switch">
          <input type="checkbox" v-model="draft.chartAreaFill" />
          <span class="switch-slider"></span>
        </span>
      </label>

      <div v-if="statusMsg" class="status-msg" :class="{ 'is-error': statusError }">{{ statusMsg }}</div>

      <div class="modal-footer">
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
    showSummary: Boolean(draft.showSummary),
    showThreeNetOnCard: Boolean(draft.showThreeNetOnCard),
    showPriceAndExpiry: Boolean(draft.showPriceAndExpiry),
    cardDensity: draft.cardDensity === 'compact' ? 'compact' : 'comfortable',
    blurOfflineCards: Boolean(draft.blurOfflineCards),
    chartShowStats: Boolean(draft.chartShowStats),
    chartAreaFill: Boolean(draft.chartAreaFill)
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
.modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}
.modal-title {
  font-size: 15px;
  font-weight: 600;
  display: block;
}
.modal-sub {
  font-size: 11.5px;
  color: var(--muted-foreground);
  margin-top: 2px;
}
.opt-section-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--muted-foreground);
  margin-top: 4px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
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
.status-msg {
  font-size: 12px;
  color: var(--muted-foreground);
  padding: 6px 10px;
  border-radius: calc(var(--radius) - 3px);
  background: var(--surface-subtle);
}
.status-msg.is-error {
  color: var(--down);
  background: var(--down-bg);
}
.modal-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
</style>
