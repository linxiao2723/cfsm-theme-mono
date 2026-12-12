import { createApp } from 'vue'
import App from './App.vue'
import router from './router/index.js'
import './styles/tokens.css'
import './styles/glass.css'
import { lens } from './composables/useLens.js'

createApp(App).directive('lens', lens).use(router).mount('#app')

// The boot skeleton in index.html covers first paint until Vue mounts;
// drop it once the real shell has had a frame to render.
requestAnimationFrame(() => {
  document.getElementById('boot-skeleton')?.remove()
})
