<template>
  <div v-if="open" class="modal-backdrop" @click.self="$emit('close')">
    <div class="modal-box" role="dialog" aria-modal="true" aria-labelledby="preferences-title">
      <div class="modal-head">
        <div>
          <strong id="preferences-title" class="modal-title">{{ lang === 'zh' ? '主题偏好设置' : 'Theme Preferences' }}</strong>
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

      <section class="opt-row">
        <span>{{ lang === 'zh' ? '液态玻璃' : 'Liquid Glass' }}</span>
        <GlassSegments class="opt-seg glass-mode" :model-value="draft.glassMode" @update:model-value="previewMode"
          :label="lang === 'zh' ? '液态玻璃' : 'Liquid Glass'" :options="[
            { value: 'off', label: lang === 'zh' ? '关闭' : 'Off' },
            { value: 'standard', label: lang === 'zh' ? '标准' : 'Standard' },
            { value: 'enhanced', label: lang === 'zh' ? '增强' : 'Enhanced' }
          ]" />
      </section>

      <div class="opt-row">
        <span>{{ lang === 'zh' ? '首页视图模式' : 'Dashboard View' }}</span>
        <GlassSegments class="opt-seg" v-model="draft.viewMode" :label="lang === 'zh' ? '首页视图模式' : 'Dashboard View'"
          :options="[{ value: 'grid', label: lang === 'zh' ? '卡片' : 'Cards' }, { value: 'table', label: lang === 'zh' ? '列表' : 'Table' }]" />
      </div>

      <div class="opt-row">
        <span>{{ lang === 'zh' ? '桌面端卡片列数' : 'Desktop Columns' }}</span>
        <GlassSegments class="opt-seg" v-model="draft.gridColumns" :label="lang === 'zh' ? '桌面端卡片列数' : 'Desktop Columns'"
          :options="[{ value: 4, label: '4' }, { value: 3, label: '3' }]" />
      </div>

      <!-- First checkbox MUST remain showSummary -->
      <label class="opt-row">
        <span>{{ lang === 'zh' ? '显示顶部 4 列统计概览' : 'Show Summary Strip' }}</span>
        <GlassSwitch v-model="draft.showSummary" />
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '卡片内显示三网延迟（需后台开启）' : 'Show Three-Net on Card' }}</span>
        <GlassSwitch v-model="draft.showThreeNetOnCard" />
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '卡片内显示价格与到期时间' : 'Show Price & Expiry' }}</span>
        <GlassSwitch v-model="draft.showPriceAndExpiry" />
      </label>

      <!-- Extended Display & Chart options -->
      <div class="opt-section-title">
        {{ lang === 'zh' ? '展示与图表' : 'Display & Charts' }}
      </div>

      <div class="opt-row">
        <span>{{ lang === 'zh' ? '卡片间距密度' : 'Card Density' }}</span>
        <GlassSegments class="opt-seg" v-model="draft.cardDensity" :label="lang === 'zh' ? '卡片间距密度' : 'Card Density'"
          :options="[{ value: 'comfortable', label: lang === 'zh' ? '舒适' : 'Comfortable' }, { value: 'compact', label: lang === 'zh' ? '紧凑' : 'Compact' }]" />
      </div>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '离线节点指标柔焦' : 'Blur Offline Metrics' }}</span>
        <GlassSwitch v-model="draft.blurOfflineCards" />
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '详情图显示 Min / Avg / Max 统计' : 'Show Chart Min / Avg / Max' }}</span>
        <GlassSwitch v-model="draft.chartShowStats" />
      </label>

      <label class="opt-row">
        <span>{{ lang === 'zh' ? '详情图单色面积填充' : 'Chart Area Fill' }}</span>
        <GlassSwitch v-model="draft.chartAreaFill" />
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
import { glassPreview, resetLocalThemeOptions, serializeThemeOptions, sysConfig, themeOptions, updateThemeOptions } from '../composables/useTheme.js'
import GlassSegments from './GlassSegments.vue'
import GlassSwitch from './GlassSwitch.vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  lang: { type: String, default: 'zh' }
})
const emit = defineEmits(['close'])

const draft = reactive({ ...themeOptions })
const saving = ref(false)
const statusMsg = ref('')
const statusError = ref(false)

function previewMode(mode) {
  draft.glassMode = mode
  glassPreview.value = mode
}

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
      glassPreview.value = null
      window.removeEventListener('keydown', handleKeydown)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  glassPreview.value = null
  window.removeEventListener('keydown', handleKeydown)
})

async function handleSave() {
  saving.value = true
  statusMsg.value = ''
  statusError.value = false
  try {
    await updateThemeOptions(draft, Boolean(sysConfig.authorization))
    glassPreview.value = null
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
  glassPreview.value = null
  Object.assign(draft, themeOptions)
  statusError.value = false
  statusMsg.value = props.lang === 'zh' ? '已恢复为站点默认配置。' : 'Restored site defaults.'
}

async function copyJson() {
  const txt = JSON.stringify(serializeThemeOptions(draft), null, 2)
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
  flex: none;
}
@media (max-width: 420px) {
  .opt-row:has(.opt-seg) {
    flex-wrap: wrap;
    gap: 6px;
  }
  .opt-seg {
    margin-left: auto;
  }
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
