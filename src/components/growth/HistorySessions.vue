<script setup lang="ts">
import { computed } from 'vue'
import { t, tPlural } from '#src/i18n.ts'
import { useHistorySessions } from '#src/composables/useHistorySessions.ts'
import { useHistoryFormat } from '#src/composables/useHistoryFormat.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { AGENT_ADAPTER_REGISTRY } from '#shared/types/agent-adapter.ts'
import {
  HISTORY_SESSION_OUTCOMES,
  type HistorySessionListItem,
  type HistorySessionOutcome,
} from '#shared/types/history.ts'
import { HISTORY_OUTCOME_LABEL_KEYS } from '#src/utils/history-outcome.ts'
import { agentDisplayName } from '#src/utils/agent-label.ts'
import { formatDateTime } from '#src/utils/intl-format.ts'
import GrowthEmptyState from '#src/components/growth/GrowthEmptyState.vue'
import HistorySessionDetail from '#src/components/growth/HistorySessionDetail.vue'
import Badge from '#src/components/ui/Badge.vue'
import Button from '#src/components/ui/Button.vue'
import Input from '#src/components/ui/Input.vue'
import Select from '#src/components/ui/Select.vue'
import TextField from '#src/components/ui/TextField.vue'

const props = defineProps<{ active: boolean; rangeDays: number; projectId: string }>()
const store = useAgentStore()
const { tokens, duration } = useHistoryFormat()


const OUTCOME_TONES: Record<HistorySessionOutcome, 'success' | 'danger' | 'neutral' | 'accent' | 'warn'> = {
  success: 'success',
  error: 'danger',
  cancelled: 'neutral',
  active: 'accent',
  incomplete: 'warn',
}

const adapterOptions = AGENT_ADAPTER_REGISTRY.map(entry => ({ id: entry.id, label: entry.displayName }))

const {
  adapterFilter, outcomeFilter, search, customRange, fromDate, toDate, onSearchInput,
  items, nextCursor, loading, loadingMore, error, loaded, loadMoreFailed, reload, loadMore,
  selected, closeDetail,
} = useHistorySessions(props)

const projectNames = computed(() => new Map(store.projectPets.map(project => [project.projectId, project.displayName])))

function projectName(item: HistorySessionListItem): string {
  return projectNames.value.get(item.projectId) || item.projectLabel || t('growth.sessionsNoProject')
}

function outcomeLabel(outcome: HistorySessionOutcome): string {
  return t(HISTORY_OUTCOME_LABEL_KEYS[outcome])
}

function metaLine(item: HistorySessionListItem): string {
  const parts = [duration(item.durationMs)]
  if (item.tracked) {
    parts.push(tPlural('growth.sessionsTools', item.toolRuns))
    if (item.permissionWaits > 0) parts.push(tPlural('growth.sessionsPermissionWaits', item.permissionWaits))
  } else {
    parts.push(t('growth.sessionsCountsUnknown'))
  }
  if (item.tokenInput + item.tokenOutput > 0) parts.push(t('growth.sessionsTokens', { value: tokens(item.tokenInput + item.tokenOutput) }))
  if (item.topModel) parts.push(item.topModel)
  return parts.join(' · ')
}
</script>

<template>
  <section class="sessions" :aria-busy="loading ? 'true' : undefined">
    <p class="sessions-privacy">{{ t('growth.sessionsPrivacy') }}</p>
    <div class="sessions-filters">
      <TextField
        :model-value="search"
        size="sm"
        search
        class="sessions-search"
        :aria-label="t('growth.sessionsSearch')"
        :placeholder="t('growth.sessionsSearch')"
        :clear-label="t('growth.sessionsClearSearch')"
        @update:model-value="onSearchInput"
      />
      <Select v-model="adapterFilter" size="sm" :aria-label="t('growth.sessionsFilterAgent')">
        <option value="">{{ t('growth.sessionsAllAgents') }}</option>
        <option v-for="adapter in adapterOptions" :key="adapter.id" :value="adapter.id">{{ adapter.label }}</option>
      </Select>
      <Select v-model="outcomeFilter" size="sm" :aria-label="t('growth.sessionsFilterOutcome')">
        <option value="">{{ t('growth.sessionsAllOutcomes') }}</option>
        <option v-for="outcome in HISTORY_SESSION_OUTCOMES" :key="outcome" :value="outcome">{{ outcomeLabel(outcome) }}</option>
      </Select>
      <Button size="sm" :active="customRange" :aria-pressed="customRange ? 'true' : 'false'" @click="customRange = !customRange">
        {{ t('growth.sessionsCustomRange') }}
      </Button>
    </div>
    <div v-if="customRange" class="sessions-dates">
      <Input v-model="fromDate" type="date" size="sm" :label="t('growth.sessionsFrom')" />
      <Input v-model="toDate" type="date" size="sm" :label="t('growth.sessionsTo')" />
    </div>

    <GrowthEmptyState v-if="loading && !loaded" :title="t('checking')" busy />
    <GrowthEmptyState v-else-if="error && items.length === 0" tone="error" icon="warning" :title="t('growth.sessionsError')">
      <Button variant="secondary" size="sm" @click="reload">{{ t('growth.retry') }}</Button>
    </GrowthEmptyState>
    <GrowthEmptyState
      v-else-if="loaded && items.length === 0"
      :title="t('growth.sessionsEmptyTitle')"
      :description="t('growth.sessionsEmptyBody')"
    />
    <template v-else>
      <ul class="sessions-list">
        <li v-for="item in items" :key="item.id" class="sessions-item">
          <!-- raw-control: 整列可點的清單列，內含徽章與多欄文字，不是動作按鈕 -->
          <button
            type="button"
            class="sessions-row"
            :aria-label="t('growth.sessionsOpenDetail', { name: projectName(item) })"
            @click="selected = item"
          >
            <span class="sessions-row-head">
              <Badge :tone="OUTCOME_TONES[item.outcome]" dot>{{ outcomeLabel(item.outcome) }}</Badge>
              <span class="sessions-title" :title="`${agentDisplayName(item.adapterId)} · ${projectName(item)}`">
                {{ agentDisplayName(item.adapterId) }} · {{ projectName(item) }}
              </span>
              <time class="sessions-time" :datetime="new Date(item.lastSeenAt).toISOString()">{{ formatDateTime(item.lastSeenAt) }}</time>
            </span>
            <span class="sessions-meta" :title="metaLine(item)">{{ metaLine(item) }}</span>
          </button>
        </li>
      </ul>
      <div class="sessions-footer">
        <span class="sessions-count" role="status">{{ t('growth.sessionsShown', { count: items.length }) }}</span>
        <span v-if="loadMoreFailed" class="sessions-load-error" role="alert">{{ t('growth.sessionsLoadMoreFailed') }}</span>
        <Button v-if="nextCursor" variant="secondary" size="sm" :loading="loadingMore" @click="loadMore">
          {{ loadMoreFailed ? t('growth.retry') : t('growth.sessionsLoadMore') }}
        </Button>
      </div>
    </template>

    <HistorySessionDetail
      :session="selected"
      :project-name="selected ? projectName(selected) : ''"
      @close="closeDetail"
    />
  </section>
</template>

<style scoped>
.sessions {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--space-3);
}

.sessions-privacy,
.sessions-count {
  margin: 0;
  color: var(--text-muted);
  font-size: var(--font-xs);
}

.sessions-filters,
.sessions-dates {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--space-2);
}

.sessions-search {
  flex: 1 1 160px;
  min-width: 0;
}

.sessions-dates > * {
  flex: 1 1 120px;
}

.sessions-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.sessions-item {
  content-visibility: auto;
  contain-intrinsic-size: auto 56px;
}

.sessions-row {
  display: flex;
  width: 100%;
  min-width: 0;
  min-height: var(--hit-min);
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--surface-raised);
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast);
}

.sessions-row:hover {
  border-color: var(--border-strong);
  background: var(--surface-raised-hover);
}

/* content-visibility clips paint to the item's box, so the ring is drawn inside. */
.sessions-list .sessions-row:focus-visible {
  outline: var(--focus-ring-width) solid var(--focus-ring-color);
  outline-offset: calc(var(--focus-ring-width) * -1);
}

.sessions-row-head {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--space-2);
}

.sessions-row-head > :first-child,
.sessions-time {
  flex-shrink: 0;
}

.sessions-title,
.sessions-meta {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sessions-title {
  flex: 1 1 auto;
  font-size: var(--font-sm);
  font-weight: var(--weight-medium);
}

.sessions-time,
.sessions-meta {
  color: var(--text-muted);
  font-size: var(--font-xs);
}

.sessions-load-error {
  margin-left: auto;
  color: var(--text-danger);
  font-size: var(--font-xs);
}

.sessions-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

@media (prefers-reduced-motion: reduce) {
  .sessions-row {
    transition: none;
  }
}
</style>
