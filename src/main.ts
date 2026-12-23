import { createApp, h } from 'vue'
import { createPinia } from 'pinia'
import '#shared/styles/tokens.css'
import '#src/styles/base.css'
import { backend, installWindowBackend } from '#src/backend.ts'
import App from '#src/App.vue'
import RendererErrorBoundary from '#src/components/RendererErrorBoundary.vue'
import { initTheme } from '#src/composables/useTheme.ts'

installWindowBackend()
initTheme(window.location.hash === '#panel' ? 'panel' : 'pet')
if (import.meta.env.MODE === 'gpu-safe') document.documentElement.dataset.gpuSafe = ''

type ErrorKind = 'vue' | 'unhandledrejection' | 'error'

function reportError(kind: ErrorKind, error: unknown): void {
  try {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? error.stack : undefined
    backend()?.reportRendererError({ kind, message, stack })
  } catch {
    // Reporting must never throw back into the failing code path.
  }
}

const app = createApp({ render: () => h(RendererErrorBoundary, null, { default: () => h(App) }) })
app.config.errorHandler = (error) => reportError('vue', error)
window.addEventListener('unhandledrejection', event => reportError('unhandledrejection', event.reason))
window.addEventListener('error', event => reportError('error', event.error ?? event.message))
app.use(createPinia())
app.mount('#app')
