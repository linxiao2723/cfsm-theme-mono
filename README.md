# CFSM Mono — CF-Server-Monitor 极简单色仪表盘主题

一款为 [CF-Server-Monitor](https://github.com/huilang-me/CF-Server-Monitor) 开发的 Vue 3 + Vite 第三方主题，视觉风格参考 [monitor-probe/monitor-theme-default](https://github.com/monitor-probe/monitor-theme-default) 的黑白灰极简仪表盘设计。

## 特性概览

- **极简黑白灰单色设计（OKLCH）**：圆角卡片、1px 细边框、等宽数字（`tabular-nums`），仅在在线绿点与离线微红遮罩上使用语义色，支持深浅色自动/手动切换。
- **液态玻璃 V2**：主题设置可预览关闭、标准、增强三档。增强模式支持拖动分组、视图、时间范围、磁盘指标和设置开关。时间范围松手后才加载；图表与节点文字不经过折射滤镜。
- **零轮询 & D1 额度友好**：主站配置在页面生命周期内缓存；列表按站点加载，实时数据走 WebSocket `batchUpdate`。页面隐藏时断开，回到前台后按当前视图补数据。支持 `frontend_ws_timeout_minutes` 限制单次连接。
- **视口外冻结优化**：使用 `IntersectionObserver` 暂停屏幕外卡片的响应式更新，节点多时依然丝滑。
- **公开与私有站点鉴权**：私有站未登录时先跳转 `/admin#/admin`；开启 Turnstile 时用一次性 token 换取可复用凭证，并按 Worker 分开缓存。公开站查询长历史收到 `401` 时不会清除登录状态或跳转。
- **服务端主题配置**：支持通过 `POST /api/theme_options` 保存视图模式、列数、统计概览、三网卡片展示等偏好，访客可本地调节或一键复制 JSON。

## 本地开发与构建

```bash
npm install
npm run dev
npm run build
# 或使用静态部署构建别名
npm run build:github-page
```

构建产物仅包含 `dist/index.html` 与 `dist/assets/`。

## 运行时配置

`glassMode` 可选 `off`（经典单色）、`standard`（原版毛玻璃）、`enhanced`（默认）。兼容旧的 `liquidGlass` 布尔值，关闭过玻璃的访客会保留原偏好。系统减少动态效果时禁用弹性动画；减少透明度时关闭折射。支持的 Chromium 浏览器按需加载光学滤镜，其他浏览器保留基础材质和拖动交互。折射曲线改编自 [Glisse](https://github.com/0kzh/glisse)（MIT，Kelvin Zhang），许可见 `src/utils/optics.js`。

同源部署不必设置 `API_BASE`。静态站可在 `.env` 中设置 `API_BASE`；构建会将其写入标准 `<meta name="apiBase" ...>`。多个 Worker origin 用英文逗号分隔，第一个为主站，旧版 `api-base` 标签仍可读取。也可通过 `.env` 设置 `TITLE`、`BACKGROUND_IMAGE`、`CSP_API` 和 `CSP_STATIC`。

跨域部署时，每个 Worker 都需要设置 `CORS_ALLOWED_ORIGINS`，填入静态站或开发环境的 origin，用英文逗号分隔，不带路径或结尾斜杠。已登录 WebSocket 同源使用 `cfsm_auth` Cookie；跨域会在 URL 中携带 JWT，请使用 HTTPS。

## GitHub Actions 自动构建与部署（`dist` 分支）

仓库已内置 `.github/workflows/build-dist.yml`：

1. 推送 `main`/`master` 或手动触发时自动构建并向 `dist` 分支**追加提交**，保留触发源码提交的完整说明，不使用 force push。
2. 在仓库 **Settings -> Actions -> General -> Workflow permissions** 中开启 **Read and write permissions**（`contents: write`）。
3. 在仓库 **Settings -> Pages** 中选择 `dist` 分支作为托管源。
4. 在 **Settings -> Secrets and variables -> Actions** 中配置 `API_BASE`、`TITLE`、`BACKGROUND_IMAGE`、`CSP_API`、`CSP_STATIC`。它们会写入公开的 HTML，不应包含登录凭证。

默认 Actions `GITHUB_TOKEN` 可以更新 `dist`，但不会自动触发分支模式的 Pages 重建。如需每次构建都更新 Pages，请另外配置 Pages 部署工作流。直接在 CF-Server-Monitor 使用 `dist` 分支地址不受此限制。

## 在 CF-Server-Monitor 后台启用主题

本预览版在后台 **外观设置 -> 自定义主题 URL** 填入 `https://github.com/linxiao2723/cfsm-theme-mono/tree/dist-liquid-glass-v2`，预览后点击「应用自定义」。源码分支 `feat/liquid-glass-v2` 与预览产物分支独立发布，不会触发上面的 `dist` 自动更新。
