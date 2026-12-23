<script setup lang="ts">
import { computed } from 'vue'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { t } from '#src/i18n.ts'
import { permissionSourceName } from '#src/utils/permission-source.ts'
import { PERMISSION_OUTCOME_LABEL_KEYS } from '#src/utils/permission-view.ts'
import Button from '#src/components/ui/Button.vue'
import Icon from '#src/components/ui/Icon.vue'

const store = useAgentStore()
const outcome = computed(() => store.permissionOutcome)

</script>

<template>
  <div v-if="outcome" class="permission-outcome-notice" role="status" aria-live="polite">
    <Icon name="warning" :size="18" />
    <span class="permission-outcome-notice-text">
      {{ t(PERMISSION_OUTCOME_LABEL_KEYS[outcome.kind], { source: permissionSourceName(outcome.agentId) }) }}
    </span>
    <Button variant="ghost" size="sm" @click="store.dismissPermissionOutcome()">{{ t('permission.dismiss') }}</Button>
  </div>
</template>

<style scoped>
.permission-outcome-notice {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--state-warn);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
  color: var(--text-primary);
  font-size: var(--font-sm);
  line-height: var(--leading-normal);
}

.permission-outcome-notice-text {
  min-width: 0;
  flex: 1;
}
</style>
