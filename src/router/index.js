import { createRouter, createWebHashHistory } from 'vue-router'
import Dashboard from '../views/Dashboard.vue'

// ServerDetail (with LineChart) is only needed after opening a node, so it
// ships as a separate chunk instead of inflating the first-paint bundle.
export function preloadServerDetail() {
  return import('../views/ServerDetail.vue')
}

export default createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', name: 'dashboard', component: Dashboard },
    { path: '/server/:id', name: 'server-detail', component: preloadServerDetail },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})
