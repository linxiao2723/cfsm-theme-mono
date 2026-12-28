<template>
  <div v-if="open" class="modal-backdrop" @click.self="!saving && $emit('close')">
    <div class="modal-box" :class="{ 'is-saving': saving }" role="dialog" aria-modal="true" aria-labelledby="preferences-title">
      <div class="modal-head">
        <div>
          <strong id="preferences-title" class="modal-title">{{ lang === 'zh' ? '主题偏好设置' : 'Theme Preferences' }}</strong>
          <div class="modal-sub">
            {{ lang === 'zh' ? '所有选项实时预览，取消将自动回滚；站长登录可同步全站默认' : 'All options live-preview immediately and revert on close unless saved' }}
          </div>
        </div>
        <button class="btn btn-icon" :disabled="saving" @click="!saving && $emit('close')" aria-label="Close">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <section class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '液态玻璃' : 'Liquid Glass' }}</span>
        <GlassSegments class="opt-seg glass-mode" v-model="draft.glassMode"
          :label="lang === 'zh' ? '液态玻璃' : 'Liquid Glass'" :options="[
            { value: 'off', label: lang === 'zh' ? '关闭' : 'Off' },
            { value: 'standard', label: lang === 'zh' ? '标准' : 'Standard' },
            { value: 'enhanced', label: lang === 'zh' ? '增强' : 'Enhanced' }
          ]" />
      </section>

      <div class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '首页视图模式' : 'Dashboard View' }}</span>
        <GlassSegments class="opt-seg" v-model="draft.viewMode" :label="lang === 'zh' ? '首页视图模式' : 'Dashboard View'"
          :options="[{ value: 'grid', label: lang === 'zh' ? '卡片' : 'Cards' }, { value: 'table', label: lang === 'zh' ? '列表' : 'Table' }]" />
      </div>

      <div class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '桌面端卡片列数' : 'Desktop Columns' }}</span>
        <GlassSegments class="opt-seg" v-model="draft.gridColumns" :label="lang === 'zh' ? '桌面端卡片列数' : 'Desktop Columns'"
          :options="[{ value: 4, label: '4' }, { value: 3, label: '3' }]" />
      </div>

      <!-- First checkbox MUST remain showSummary -->
      <label class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '显示顶部 4 列统计概览' : 'Show Summary Strip' }}</span>
        <GlassSwitch v-model="draft.showSummary" />
      </label>

      <label class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '卡片内显示三网延迟（需后台开启）' : 'Show Three-Net on Card' }}</span>
        <GlassSwitch v-model="draft.showThreeNetOnCard" />
      </label>

      <label class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '卡片内显示价格与到期时间' : 'Show Price & Expiry' }}</span>
        <GlassSwitch v-model="draft.showPriceAndExpiry" />
      </label>

      <!-- Extended Display & Chart options -->
      <div class="opt-section-title">
        {{ lang === 'zh' ? '展示与图表' : 'Display & Charts' }}
      </div>

      <div class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '卡片间距密度' : 'Card Density' }}</span>
        <GlassSegments class="opt-seg" v-model="draft.cardDensity" :label="lang === 'zh' ? '卡片间距密度' : 'Card Density'"
          :options="[{ value: 'comfortable', label: lang === 'zh' ? '舒适' : 'Comfortable' }, { value: 'compact', label: lang === 'zh' ? '紧凑' : 'Compact' }]" />
      </div>

      <label class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '离线节点指标柔焦' : 'Blur Offline Metrics' }}</span>
        <GlassSwitch v-model="draft.blurOfflineCards" />
      </label>

      <label class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '详情图显示 Min / Avg / Max 统计' : 'Show Chart Min / Avg / Max' }}</span>
        <GlassSwitch v-model="draft.chartShowStats" />
      </label>

      <label class="opt-row" :inert="saving || undefined">
        <span>{{ lang === 'zh' ? '详情图单色面积填充' : 'Chart Area Fill' }}</span>
        <GlassSwitch v-model="draft.chartAreaFill" />
      </label>

      <div v-if="statusMsg" class="status-msg" :class="{ 'is-error': statusError }">
        <span>{{ statusMsg }}</span>
        <a v-if="authExpired" href="/admin#/admin" class="relogin-link">
          {{ lang === 'zh' ? '前往登录 →' : 'Sign in →' }}
        </a>
      </div>

      <div class="modal-footer">
        <button class="btn" :disabled="saving" @click="handleReset">{{ lang === 'zh' ? '恢复站点默认' : 'Reset Default' }}</button>
        <button class="btn" :disabled="saving" @click="copyJson">{{ lang === 'zh' ? '复制 JSON' : 'Copy JSON' }}</button>
        <button v-if="sysConfig.authorization" class="btn" :disabled="saving" @click="handleSave(false)">
          {{ lang === 'zh' ? '仅本地应用' : 'Apply Locally' }}
        </button>
        <button class="btn btn-primary" :disabled="saving" @click="handleSave(Boolean(sysConfig.authorization))">
          {{ saving ? '...' : (sysConfig.authorization ? (lang === 'zh' ? '保存到服务端' : 'Save to Server') : (lang === 'zh' ? '应用到本地' : 'Apply Locally')) }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { onBeforeUnmount, reactive, ref, watch } from 'vue'
import {
  applyThemePreview,
  getSiteDefaultThemeOptions,
  glassPreview,
  resetLocalThemeOptions,
  restoreThemeSnapshot,
  serializeThemeOptions,
  sysConfig,
  themeOptions,
  updateThemeOptions
} from '../composables/useTheme.js'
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
const authExpired = ref(false)

let committedSnapshot = null
let prevDraftSnapshot = null
let syncingDraft = false
const editedKeys = new Set()

function handleKeydown(e) {
  if (e.key === 'Escape' && props.open && !saving.value) {
    emit('close')
  }
}

watch(
  draft,
  () => {
    if (!props.open || syncingDraft || saving.value) return
    draft.liquidGlass = draft.glassMode !== 'off'
    const current = serializeThemeOptions(draft)
    if (prevDraftSnapshot) {
      for (const key of Object.keys(current)) {
        if (current[key] !== prevDraftSnapshot[key]) {
          editedKeys.add(key)
          if (key === 'glassMode') editedKeys.add('liquidGlass')
        }
      }
    }
    prevDraftSnapshot = current
    applyThemePreview(draft)
  },
  { deep: true }
)

// If modal was opened before /api/config resolved, always refresh the baseline
// committedSnapshot once backend defaults arrive, syncing only unedited keys
// into draft so user edits are preserved while cancel rolls back to new defaults.
watch(
  () => sysConfig.loaded,
  (loaded) => {
    if (!loaded || !props.open || saving.value) return
    const nextBaseline = serializeThemeOptions(themeOptions)
    committedSnapshot = nextBaseline
    syncingDraft = true
    for (const key of Object.keys(nextBaseline)) {
      if (!editedKeys.has(key)) {
        draft[key] = nextBaseline[key]
      }
    }
    draft.liquidGlass = draft.glassMode !== 'off'
    prevDraftSnapshot = serializeThemeOptions(draft)
    syncingDraft = false
    if (editedKeys.size > 0) {
      applyThemePreview(draft)
    }
  }
)

watch(
  () => props.open,
  (v) => {
    if (v) {
      editedKeys.clear()
      committedSnapshot = serializeThemeOptions(themeOptions)
      prevDraftSnapshot = { ...committedSnapshot }
      syncingDraft = true
      Object.assign(draft, committedSnapshot)
      syncingDraft = false
      statusMsg.value = ''
      statusError.value = false
      authExpired.value = false
      window.addEventListener('keydown', handleKeydown)
    } else {
      editedKeys.clear()
      prevDraftSnapshot = null
      if (committedSnapshot) {
        restoreThemeSnapshot(committedSnapshot)
        committedSnapshot = null
      } else {
        glassPreview.value = null
      }
      window.removeEventListener('keydown', handleKeydown)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  if (committedSnapshot) {
    restoreThemeSnapshot(committedSnapshot)
    committedSnapshot = null
  } else {
    glassPreview.value = null
  }
  window.removeEventListener('keydown', handleKeydown)
})

async function handleSave(syncToServer) {
  saving.value = true
  statusMsg.value = ''
  statusError.value = false
  authExpired.value = false
  try {
    const saved = await updateThemeOptions(draft, Boolean(syncToServer))
    committedSnapshot = syncToServer ? getSiteDefaultThemeOptions() : serializeThemeOptions(saved)
    editedKeys.clear()
    prevDraftSnapshot = serializeThemeOptions(draft)
    glassPreview.value = null
    statusMsg.value = syncToServer
      ? (props.lang === 'zh' ? '已同步保存到服务端 theme_options。' : 'Saved to server theme_options.')
      : (props.lang === 'zh' ? '已保存到当前浏览器（登录站长后可同步全站默认）。' : 'Saved locally (sign in as admin to sync site defaults).')
  } catch (err) {
    statusError.value = true
    if (err?.status === 401) {
      authExpired.value = true
      statusMsg.value = props.lang === 'zh'
        ? '管理员登录已失效，请前往后台重新登录后再保存到服务端。'
        : 'Admin session expired. Please sign in at /admin#/admin to save server defaults.'
    } else {
      statusMsg.value = err?.message || (props.lang === 'zh' ? '保存主题设置失败，请稍后重试。' : 'Failed to save theme settings.')
    }
  } finally {
    saving.value = false
  }
}

function handleReset() {
  if (saving.value) return
  editedKeys.clear()
  resetLocalThemeOptions()
  committedSnapshot = serializeThemeOptions(themeOptions)
  prevDraftSnapshot = { ...committedSnapshot }
  glassPreview.value = null
  syncingDraft = true
  Object.assign(draft, committedSnapshot)
  syncingDraft = false
  statusError.value = false
  authExpired.value = false
  statusMsg.value = props.lang === 'zh' ? '已恢复为站点默认配置。' : 'Restored site defaults.'
}

async function copyJson() {
  const txt = JSON.stringify(serializeThemeOptions(draft), null, 2)
  statusError.value = false
  authExpired.value = false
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
.modal-box.is-saving .opt-row {
  opacity: 0.72;
  pointer-events: none;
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
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.status-msg.is-error {
  color: var(--down);
  background: var(--down-bg);
}
.relogin-link {
  font-weight: 600;
  text-decoration: underline;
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
