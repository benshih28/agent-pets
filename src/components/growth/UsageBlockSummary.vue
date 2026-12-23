<script setup lang="ts">
import { computed } from 'vue'
import { t } from '#src/i18n.ts'
import { useHistoryFormat } from '#src/composables/useHistoryFormat.ts'
import { useQuotaFormat } from '#src/composables/useQuotaFormat.ts'
import type { HistoryUsageBlock } from '#shared/types/history.ts'
import { agentDisplayName } from '#src/utils/agent-label.ts'
import { USAGE_BLOCK_MS, usageBlockView } from '#shared/utils/usage-blocks.ts'
import ProgressTrack from '#src/components/ui/ProgressTrack.vue'

const props = defineProps<{ block: HistoryUsageBlock; nowTick: number; showAgent?: boolean }>()
const { tokens, duration } = useHistoryFormat()
const { formatClock } = useQuotaFormat(() => props.nowTick)

const view = computed(() => usageBlockView(props.block, props.nowTick))
const elapsedPercent = computed(() => Math.round((view.value.elapsedMs / USAGE_BLOCK_MS) * 100))
const elapsedText = computed(() => t('growth.blockElapsed', {
  elapsed: duration(view.value.elapsedMs),
  remaining: duration(view.value.remainingMs),
}))
</script>

<template>
  <div class="usage-block">
    <div class="quota-copy">
      <span class="quota-label usage-block-title">
        {{ t('growth.blockTitle') }}<template v-if="showAgent"> · {{ agentDisplayName(block.adapterId) }}</template>
      </span>
      <span class="quota-value" :title="tokens(view.tokens, 'full')">{{ t('growth.blockTokens', { tokens: tokens(view.tokens) }) }}</span>
    </div>
    <ProgressTrack
      size="sm"
      :value="elapsedPercent"
      :value-text="elapsedText"
      :aria-label="t('growth.blockProgressAria', { agent: agentDisplayName(block.adapterId) })"
    />
    <div class="quota-reset usage-block-meta">
      <span>{{ elapsedText }}</span>
      <span>{{ t('growth.blockBurn', { rate: tokens(view.burnRatePerMinute) }) }}</span>
    </div>
    <div class="usage-block-source" :title="t('growth.blockHint')">
      {{ t('growth.blockSource') }} · {{ t('growth.blockStarted', { time: formatClock(block.startAt) }) }}
    </div>
  </div>
</template>

<style scoped>
.usage-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-top: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}

.usage-block-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.usage-block-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--space-2);
}

.usage-block-source {
  color: var(--text-muted);
  font-size: var(--font-xs);
}
</style>
