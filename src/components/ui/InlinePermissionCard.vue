<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PermissionDecisionValue, PermissionRequestView } from '#shared/types/permission.ts'
import { t } from '#src/i18n.ts'
import { useAgentStore } from '#src/stores/agentStore.ts'
import { alsoAnswerableKey, permissionSourceName } from '#src/utils/permission-source.ts'
import { formatClockDuration } from '#src/utils/intl-format.ts'
import Button from '#src/components/ui/Button.vue'
import Icon from '#src/components/ui/Icon.vue'
import PermissionRiskBadge from '#src/components/permission/PermissionRiskBadge.vue'
import PermissionDetails from '#src/components/permission/PermissionDetails.vue'
import PermissionCountdown from '#src/components/permission/PermissionCountdown.vue'
import { usePermissionClickGuard } from '#src/components/permission/usePermissionClickGuard.ts'
import { useNow } from '#src/composables/useNow.ts'

const props = defineProps<{
  request: PermissionRequestView
}>()

const emit = defineEmits<{
  decide: [decision: PermissionDecisionValue]
}>()

const store = useAgentStore()
const now = useNow()
const deciding = ref<PermissionDecisionValue | null>(null)

const title = computed(() => `${permissionSourceName(props.request.agentId)} · ${t('permissionInlineTitle')}`)
const waited = computed(() => formatClockDuration(now.value - props.request.receivedAt))
const alsoAnswerKey = computed(() => alsoAnswerableKey(props.request.agentId))

const decideError = computed(() => {
  const outcome = store.permissionOutcome
  if (!outcome || outcome.requestId !== props.request.requestId) return null
  const key = outcome.kind === 'delivery_failed' ? 'permission.outcomeDeliveryFailed' : 'permission.outcomeError'
  return t(key, { source: permissionSourceName(props.request.agentId) })
})

watch(() => store.permissionOutcome, (outcome) => {
  if (outcome?.requestId === props.request.requestId) deciding.value = null
})

const { armed, arm } = usePermissionClickGuard()
watch(() => props.request.requestId, () => {
  deciding.value = null
  arm()
}, { immediate: true })

const canAllow = () => props.request.allowedDecisions.includes('allow_once')
const canDeny = () => props.request.allowedDecisions.includes('deny')

function decide(decision: PermissionDecisionValue): void {
  if (props.request.status !== 'pending' || deciding.value || !armed.value) return
  if (decision === 'allow_once' && !canAllow()) return
  if (decision === 'deny' && !canDeny()) return
  deciding.value = decision
  emit('decide', decision)
}
</script>

<template>
  <section
    class="inline-permission-card"
    aria-labelledby="inline-permission-title"
    aria-describedby="inline-permission-context inline-permission-description"
  >
    <div class="inline-permission-heading">
      <Icon name="warning" :size="18" />
      <div class="inline-permission-copy">
        <strong id="inline-permission-title">{{ title }}</strong>
        <span id="inline-permission-context">
          {{ request.projectId || t('projectUnknown') }} · {{ t('permission.waited', { time: waited }) }} · <code>{{ request.action }}</code>
        </span>
      </div>
    </div>
    <PermissionRiskBadge class="inline-permission-risk" :risk="request.risk" :network="request.network" />
    <PermissionDetails class="inline-permission-details" :request="request" id-prefix="inline-permission" />
    <PermissionCountdown class="inline-permission-countdown" :request="request" :now="now" />
    <p v-if="!canAllow()" class="inline-permission-hint">{{ t('permission.allowNeedsFullView', { source: permissionSourceName(request.agentId) }) }}</p>
    <p v-if="alsoAnswerKey" class="inline-permission-hint">{{ t(alsoAnswerKey, { source: permissionSourceName(request.agentId) }) }}</p>
    <p v-if="decideError" class="inline-permission-warning" role="alert">{{ decideError }}</p>
    <div class="inline-permission-actions">
      <Button
        v-if="canAllow()"
        variant="primary"
        class="permission-button permission-allow"
        :disabled="request.status !== 'pending' || deciding !== null || !armed"
        @click="decide('allow_once')"
      >
        {{ deciding === 'allow_once' ? t('sending') : t('permissionAllowOnce') }}
      </Button>
      <Button
        v-if="canDeny()"
        variant="secondary"
        class="permission-button permission-deny"
        :disabled="request.status !== 'pending' || deciding !== null || !armed"
        @click="decide('deny')"
      >
        {{ deciding === 'deny' ? t('sending') : t('permissionDeny') }}
      </Button>
    </div>
  </section>
</template>

<style scoped>
.inline-permission-card {
  display: flex;
  flex-direction: column;
  gap: var(--organic-space-3, var(--space-3));
  padding: var(--list-card-padding-y) var(--organic-space-4, var(--space-4));
  border: 2px solid var(--accent);
  border-radius: var(--organic-radius-md, var(--radius-md));
  /* 強調色只做外框，文字放在驗證器保證 >= 4.5:1 的浮層表面上。 */
  background: var(--surface-overlay);
  color: var(--text-primary);
  box-shadow: var(--shadow-hero, var(--shadow-panel));
}

.inline-permission-heading {
  display: flex;
  align-items: flex-start;
  gap: var(--organic-space-2, var(--space-2));
}

.inline-permission-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.inline-permission-copy strong {
  overflow: hidden;
  font-family: var(--font-heading, var(--font-ui));
  font-size: var(--font-heading-sm, var(--font-md));
  line-height: var(--leading-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.inline-permission-copy span {
  font-size: var(--font-body-sm, var(--font-sm));
  line-height: 1.45;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.inline-permission-copy code {
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

.inline-permission-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-body-sm, var(--font-sm));
  line-height: 1.45;
}

.inline-permission-warning {
  margin: 0;
  color: var(--text-danger);
  font-size: var(--font-body-sm, var(--font-sm));
  font-weight: var(--weight-medium);
  line-height: 1.45;
}

.inline-permission-risk {
  align-self: flex-start;
  padding: 1px var(--space-2);
  border: 1px solid currentColor;
  border-radius: var(--radius-pill);
  background: var(--surface-overlay);
}

.inline-permission-details {
  /* 視窗矮時先縮指令區，允許與拒絕才不會掉到畫面外。 */
  max-height: clamp(4.5em, 40vh - 120px, 12em);
  overflow-y: auto;
  overscroll-behavior: contain;
}

.inline-permission-countdown {
  margin: 0;
}

.inline-permission-actions {
  display: flex;
  gap: var(--organic-space-2, var(--space-2));
}

.permission-button {
  flex: 1;
}

.permission-allow {
  border-color: var(--accent-hover);
  background: var(--accent-hover);
  color: var(--accent-on);
}

.permission-allow:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent-hover) 88%, var(--text-primary));
  background: color-mix(in srgb, var(--accent-hover) 88%, var(--text-primary));
}

.permission-deny {
  border-color: var(--border-strong);
  background: transparent;
  color: var(--text-primary);
}

.permission-deny:hover:not(:disabled) {
  border-color: var(--text-primary);
  background: var(--surface-raised-hover);
  color: var(--text-primary);
}
</style>
