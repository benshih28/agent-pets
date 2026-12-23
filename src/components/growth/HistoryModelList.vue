<script setup lang="ts">
import { t } from '#src/i18n.ts'
import { useHistoryFormat } from '#src/composables/useHistoryFormat.ts'
import type { HistoryModelStat } from '#shared/types/history.ts'
import { agentDisplayName } from '#src/utils/agent-label.ts'
import Card from '#src/components/ui/Card.vue'
import ProgressTrack from '#src/components/ui/ProgressTrack.vue'

const props = defineProps<{ models: HistoryModelStat[]; totalTokens: number }>()
const { tokens } = useHistoryFormat()

function modelLabel(stat: HistoryModelStat): string {
  return `${agentDisplayName(stat.adapterId)} · ${stat.model || t('growth.modelUnknown')}`
}

function modelShare(stat: HistoryModelStat): number {
  return props.totalTokens > 0 ? Math.round(((stat.tokenInput + stat.tokenOutput) / props.totalTokens) * 100) : 0
}
</script>

<template>
  <Card class="history-agent-card">
    <p class="history-muted history-models-hint">{{ t('growth.modelsHint') }}</p>
    <div class="history-agent-list">
      <div v-for="stat in models" :key="`${stat.adapterId}/${stat.model}`" class="history-agent-row">
        <div class="history-agent-heading history-model-heading">
          <span class="history-model-name" :title="modelLabel(stat)">{{ modelLabel(stat) }}</span>
          <strong>{{ tokens(stat.tokenInput + stat.tokenOutput) }} · {{ modelShare(stat) }}%</strong>
        </div>
        <ProgressTrack :value="modelShare(stat)" tone="accent" decorative />
        <div class="history-muted">
          {{ tokens(stat.tokenInput, 'full') }} {{ t('historyTokenIn') }} · {{ tokens(stat.tokenOutput, 'full') }} {{ t('historyTokenOut') }}<template v-if="stat.tokenCacheRead + stat.tokenCacheWrite > 0"> · {{ t('growth.cacheNote', { value: tokens(stat.tokenCacheRead + stat.tokenCacheWrite) }) }}</template>
        </div>
      </div>
    </div>
  </Card>
</template>

<style scoped>
.history-model-heading {
  gap: var(--space-2);
}

.history-model-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-model-heading strong {
  flex-shrink: 0;
}

.history-models-hint {
  margin: 0 0 var(--space-3);
}
</style>
