<script setup lang="ts">
import { onErrorCaptured, ref } from 'vue'
import { backend } from '#src/backend.ts'
import { t } from '#src/i18n.ts'
import Button from '#src/components/ui/Button.vue'
import Icon from '#src/components/ui/Icon.vue'

const failed = ref(false)

onErrorCaptured(() => {
  // 不回傳 false：錯誤要繼續傳到 app.config.errorHandler 才會回報給主程序。
  failed.value = true
})

function reload() {
  const api = backend()
  if (api) api.reloadRenderer()
  else window.location.reload()
}
</script>

<template>
  <div v-if="failed" class="renderer-error" role="alert">
    <Icon name="warning" :size="18" />
    <span>{{ t('reliability.renderer.errorMessage') }}</span>
    <Button size="sm" variant="primary" @click="reload">{{ t('reliability.renderer.reload') }}</Button>
  </div>
  <slot v-else />
</template>

<style scoped>
.renderer-error {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-md);
  background: var(--surface-overlay);
  color: var(--text-primary);
  font-size: var(--font-sm);
  pointer-events: auto;
}
</style>
